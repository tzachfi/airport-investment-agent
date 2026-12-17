import { once } from 'node:events';
import type { Server } from 'node:http';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { PGlite } from '@electric-sql/pglite';
import type OpenAI from 'openai';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AgentEvent, AgentTool } from '../agent/types.js';
import { createApp } from '../api/app.js';
import { appendAnswer, appendQuestion, type ChatDb } from '../db/chat-store.js';
import { createPool } from '../db/client.js';
import { migrate } from '../db/migrate.js';

/** Real HTTP requests to the real app. Only the model is scripted. */
let pglite: PGlite;
let server: Server;
let baseUrl: string;

/** Set by a test to make matching statements fail. */
let failQuery: ((sql: string, params?: unknown[]) => boolean) | undefined;
/** What the tool returns. A test changes it, as a data refresh would. */
let figure = 42;

const db: ChatDb = {
  query(sql, params) {
    if (failQuery?.(sql, params)) return Promise.reject(new Error('database down'));
    return pglite.query(sql, params);
  },
};

const figureTool: AgentTool = {
  name: 'get_figure',
  description: 'Returns a figure.',
  schema: z.object({}).strict(),
  execute: async () => ({ ok: true, data: { figure }, sources: [], assumptions: [], warnings: [] }),
};

interface ModelRequest {
  tools?: unknown;
  messages: { role: string; content?: unknown }[];
}
type Reply = (signal: AbortSignal) => Promise<object>;
const create = vi.fn<(request: ModelRequest, options: { signal: AbortSignal }) => Promise<object>>();

/** Calls for suggested questions, which have no tools. By default they suggest nothing. */
const suggest = vi.fn<(request: ModelRequest) => Promise<string>>();

/** Queues model replies. */
function script(...replies: Reply[]) {
  for (const reply of replies) {
    create.mockImplementationOnce(async (_request, { signal }) => ({
      choices: [{ message: await reply(signal) }],
    }));
  }
}
const says =
  (content: string): Reply =>
  async () => ({ role: 'assistant', content, extra_content: { secret: 'signature' } });
const callsTool: Reply = async () => ({
  role: 'assistant',
  content: null,
  tool_calls: [
    { id: 'call_1', type: 'function', function: { name: 'get_figure', arguments: '{}' } },
  ],
});

function post(body: unknown, signal?: AbortSignal) {
  return fetch(`${baseUrl}/api/agent/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
}

async function ask(message: string, sessionId?: string) {
  const response = await post({ message, sessionId });
  expect(response.status).toBe(200);
  const events = (await response.text())
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice('data: '.length)) as AgentEvent);
  const first = events[0];
  if (first?.type !== 'session') throw new Error('The first event must be the session');
  return { sessionId: first.sessionId, title: first.title, events };
}

async function getJson(path: string) {
  const response = await fetch(baseUrl + path);
  return { status: response.status, body: (await response.json()) as any };
}

beforeAll(async () => {
  pglite = new PGlite();
  await migrate(pglite);
  const complete = async (request: ModelRequest, options: { signal: AbortSignal }) =>
    request.tools
      ? create(request, options)
      : { choices: [{ message: { role: 'assistant', content: await suggest(request) } }] };
  const client = { chat: { completions: { create: complete } } } as unknown as OpenAI;
  server = createApp({ client, model: 'scripted', provider: 'test', db, tools: [figureTool] }).listen(0);
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 60_000);

beforeEach(() => {
  suggest.mockResolvedValue('');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  create.mockReset();
  suggest.mockReset();
  failQuery = undefined;
  figure = 42;
});

afterAll(async () => {
  server?.closeAllConnections();
  server?.close();
  await pglite?.close();
});

describe('chat API', () => {
  it('gives the model the earlier turns of the same chat only', async () => {
    script(says('Noted.'), says('Boston.'), says('You have not said.'));
    const { sessionId } = await ask('I like Boston');
    const followUp = await ask('Which city?', sessionId);
    await ask('Which city?');

    expect(followUp.sessionId).toBe(sessionId);
    const sent = (call: number) =>
      create.mock.calls[call]![0].messages.slice(1).map(({ role, content }) => [role, content]);
    // The loop adds its reply to the array it sent, so look only at what came before it.
    expect(sent(1).slice(0, 3)).toEqual([
      ['user', 'I like Boston'],
      ['assistant', 'Noted.'],
      ['user', 'Which city?'],
    ]);
    expect(sent(2)[0]).toEqual(['user', 'Which city?']);
  });

  it('shows the original figures when a chat is reopened', async () => {
    script(callsTool, says('The figure is 42.'));
    const { sessionId, events } = await ask('What is the figure?');
    figure = 99;

    const { status, body } = await getJson(`/api/sessions/${sessionId}`);
    expect(status).toBe(200);
    expect(body).toMatchObject({ id: sessionId, title: 'What is the figure?' });
    // The same events as the live run, without the session event and token usage.
    const live = events.slice(1).map((event) => ({ ...event, usage: undefined }));
    expect(body.turns).toEqual([{ question: 'What is the figure?', events: live }]);
    expect(JSON.stringify(body)).toContain('"figure":42');
    expect(JSON.stringify(body)).not.toContain('signature');
  });

  it('saves only the question when a run fails, and the chat can continue', async () => {
    script(callsTool, async () => {
      throw new Error('provider down');
    });
    const { sessionId, events } = await ask('Fails');
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'LLM_ERROR' });

    script(says('Works now.'));
    await ask('Again', sessionId);
    const { body } = await getJson(`/api/sessions/${sessionId}`);
    expect(body.turns).toEqual([
      { question: 'Fails', events: [] },
      { question: 'Again', events: [{ type: 'final_answer', step: 1, content: 'Works now.' }] },
    ]);
  });

  it('saves only the question when the user stops', async () => {
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => (markStarted = resolve));
    let markAborted!: () => void;
    const aborted = new Promise<void>((resolve) => (markAborted = resolve));
    script(callsTool, (signal) => {
      markStarted();
      return new Promise((_, reject) =>
        signal.addEventListener('abort', () => {
          markAborted();
          reject(new Error('aborted'));
        }),
      );
    });

    const stop = new AbortController();
    const response = await post({ message: 'Stop me' }, stop.signal);
    const reading = response.text().catch(() => 'stopped');
    await started;
    stop.abort();
    expect(await reading).toBe('stopped');
    await aborted;

    await vi.waitFor(() =>
      expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"status":"aborted"')),
    );
    const list = await getJson('/api/sessions');
    const { body } = await getJson(`/api/sessions/${list.body.sessions[0].id}`);
    expect(body.turns).toEqual([{ question: 'Stop me', events: [] }]);
  });

  it('lists chats with the latest activity first, and shortens long titles', async () => {
    script(says('1'), says('2'), says('3'));
    const older = await ask('x '.repeat(100));
    const newer = await ask('Newer');
    await ask('Back to the older one', older.sessionId);

    const { body } = await getJson('/api/sessions');
    expect(body.sessions.slice(0, 2).map((session: { id: string }) => session.id)).toEqual([
      older.sessionId,
      newer.sessionId,
    ]);
    expect(older.title).toHaveLength(80);
  });

  it('rejects malformed and unknown chat IDs', async () => {
    const unknown = '00000000-0000-4000-8000-000000000000';
    expect((await getJson('/api/sessions/nope')).status).toBe(400);
    expect((await getJson(`/api/sessions/${unknown}`)).status).toBe(404);
    expect((await post({ message: 'Hi', sessionId: 'nope' })).status).toBe(400);
    expect((await post({ message: 'Hi', sessionId: unknown })).status).toBe(404);
    expect(create).not.toHaveBeenCalled();
  });

  it('keeps each answer with its question when two runs overlap', async () => {
    script(says('First.'));
    const { sessionId } = await ask('Start');

    const replies: ((message: object) => void)[] = [];
    const waits: Reply = () => new Promise((resolve) => replies.push(resolve));
    script(waits, waits);
    const one = ask('Q1', sessionId);
    await vi.waitFor(() => expect(replies).toHaveLength(1));
    const two = ask('Q2', sessionId);
    await vi.waitFor(() => expect(replies).toHaveLength(2));
    // The second run finishes first.
    replies[1]!({ role: 'assistant', content: 'A2' });
    await two;
    replies[0]!({ role: 'assistant', content: 'A1' });
    await one;

    const { body } = await getJson(`/api/sessions/${sessionId}`);
    const shown = body.turns.map((turn: any) => [
      turn.question,
      ...turn.events.map((event: any) => event.content),
    ]);
    expect(shown).toEqual([['Start', 'First.'], ['Q1', 'A1'], ['Q2', 'A2']]);
  });

  it('saves the answer before sending it', async () => {
    script(says('Saved.'));
    const response = await post({ message: 'Hi' });
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let text = '';
    while (!text.includes('event: final_answer')) {
      const { done, value } = await reader.read();
      if (done) throw new Error('The stream ended without an answer');
      text += value;
    }
    const { rows } = await pglite.query(
      `SELECT 1 FROM chat.chat_message WHERE role = 'assistant' AND content->'message'->>'content' = 'Saved.'`,
    );
    expect(rows).toHaveLength(1);
    await reader.cancel();
  });

  it('saves text that jsonb rejects', async () => {
    script(says('Bad \ud83d and \u0000.'));
    const { sessionId, events } = await ask('Cut emoji \ud83d');
    expect(events.map((event) => event.type)).toEqual(['session', 'final_answer']);
    const { body } = await getJson(`/api/sessions/${sessionId}`);
    expect(body.turns).toMatchObject([
      { question: 'Cut emoji \ufffd', events: [{ content: 'Bad \ufffd and .' }] },
    ]);
  });

  it('does not leave an empty chat when the first question cannot be saved', async () => {
    const count = async () =>
      (await pglite.query('SELECT 1 FROM chat.chat_session')).rows.length;
    const before = await count();
    failQuery = (sql) => sql.includes('INSERT INTO chat.chat_message');
    expect((await post({ message: 'Hi' })).status).toBe(503);
    expect(await count()).toBe(before);
  });

  it('refuses to save to a chat that no longer exists', async () => {
    const gone = '00000000-0000-4000-8000-000000000000';
    await expect(appendQuestion(db, gone, 'Hi')).rejects.toThrow(/no longer exists/);
    await expect(
      appendAnswer(db, gone, 0, [{ role: 'user', content: { text: 'Hi' } }]),
    ).rejects.toThrow(/no longer exists/);
  });

  it('gives up on a database that accepts connections but never answers', async () => {
    const sockets: Socket[] = [];
    const silent = createServer((socket) => sockets.push(socket)).listen(0, '127.0.0.1');
    await once(silent, 'listening');
    const { port } = silent.address() as AddressInfo;
    const pool = createPool(`postgres://user:pass@127.0.0.1:${port}/db`, {
      connectionTimeoutMillis: 100,
    });
    await expect(pool.query('SELECT 1')).rejects.toThrow(/timeout/i);
    sockets.forEach((socket) => socket.destroy());
    silent.close();
    await pool.end();
  });

  it('returns 503 without calling the model when the database is down', async () => {
    failQuery = () => true;
    expect((await getJson('/api/sessions')).status).toBe(503);
    expect((await post({ message: 'Hi' })).status).toBe(503);
    expect(create).not.toHaveBeenCalled();
  });

  it('still delivers the answer when saving it fails', async () => {
    failQuery = (_sql, params) => String(params?.[1]).includes('"assistant"');
    script(says('Unsaved.'));
    const { events } = await ask('Hi');
    expect(events.slice(1)).toMatchObject([
      { type: 'final_answer', content: 'Unsaved.' },
      { type: 'error', code: 'STORAGE_ERROR' },
    ]);
    expect(suggest).not.toHaveBeenCalled();
  });
});

describe('suggested questions', () => {
  it('come after the answer, and are shown when the chat is reopened', async () => {
    script(callsTool, says('The figure is 42.'));
    suggest.mockResolvedValue('Why 42?\nWhat about 43?');
    const { sessionId, events } = await ask('What is the figure?');
    expect(events.map(({ type }) => type)).toEqual([
      'session', 'tool_call', 'tool_result', 'final_answer', 'suggestions',
    ]);
    const suggestions = { type: 'suggestions', questions: ['Why 42?', 'What about 43?'] };
    expect(events.at(-1)).toEqual(suggestions);

    const { body } = await getJson(`/api/sessions/${sessionId}`);
    expect(body.turns[0].events.at(-1)).toEqual(suggestions);
    expect(body.turns[0].events.at(-2)).toMatchObject({ type: 'final_answer' });
  });

  it('know the earlier questions, but are never sent to the agent', async () => {
    script(says('One.'), says('Two.'));
    suggest.mockResolvedValue('Secret suggestion?');
    const { sessionId } = await ask('First question', undefined);
    await ask('Second question', sessionId);
    expect(JSON.stringify(suggest.mock.calls[1])).toContain('First question');
    expect(JSON.stringify(create.mock.calls[1]![0].messages)).not.toContain('Secret suggestion');
  });

  it('are left out when the call fails, without an error for the user', async () => {
    script(says('Fine.'));
    suggest.mockRejectedValue(new Error('provider down'));
    const { sessionId, events } = await ask('Hi');
    expect(events.map(({ type }) => type)).toEqual(['session', 'final_answer']);
    const { body } = await getJson(`/api/sessions/${sessionId}`);
    expect(body.turns[0].events).toEqual([{ type: 'final_answer', step: 1, content: 'Fine.' }]);
  });

  it('are not requested when the run fails', async () => {
    script(async () => {
      throw new Error('provider down');
    });
    await ask('Hi');
    expect(suggest).not.toHaveBeenCalled();
  });

  it('do not hold up the answer or the next question', async () => {
    script(says('Quick.'), says('Next answer.'));
    let release!: (text: string) => void;
    suggest.mockReturnValueOnce(new Promise((resolve) => (release = resolve)));
    const response = await post({ message: 'Hi' });
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let text = '';
    while (!text.includes('event: final_answer')) text += (await reader.read()).value;
    const sessionId = /"sessionId":"([^"]+)"/.exec(text)![1]!;

    const next = await ask('Next', sessionId);
    expect(next.events.at(-1)).toMatchObject({ content: 'Next answer.' });
    release('Late one?');
    while (!text.includes('event: suggestions')) text += (await reader.read()).value;
    await reader.read(); // the stream ends after saving
    const { body } = await getJson(`/api/sessions/${sessionId}`);
    expect(body.turns.map(({ events }: any) => events.map(({ type }: any) => type))).toEqual([
      ['final_answer', 'suggestions'],
      ['final_answer'],
    ]);
  });
});
