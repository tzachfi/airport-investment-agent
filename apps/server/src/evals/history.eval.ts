import { PGlite } from '@electric-sql/pglite';
import type { ChatCompletionMessage } from 'openai/resources/chat/completions';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  FULL_TURNS,
  MAX_TURNS,
  providerId,
  selectHistory,
  toModelMessages,
  toTurns,
  type SavedMessage,
} from '../agent/history.js';
import { migrate } from '../db/migrate.js';

const MODEL = 'gemini-test';
const PROVIDER = 'gemini.test/v1';
const CURRENT = { provider: PROVIDER, model: MODEL };

/**
 * Shaped like a real Gemini reply, which adds `extra_content` to calls and to messages.
 * The SDK types do not have that field, hence the casts.
 */
const toolCallMessage = {
  role: 'assistant',
  content: null,
  refusal: null,
  tool_calls: [
    {
      id: 'call_1',
      type: 'function',
      function: { name: 'echo_code', arguments: '{"code":"SFO"}' },
      extra_content: { google: { thought_signature: 'c2ln/bmF0+dXJl==' } },
    },
  ],
} as unknown as ChatCompletionMessage;

const answerMessage = {
  role: 'assistant',
  content: 'The code is SFO.',
  refusal: null,
  extra_content: { google: { thought_signature: 'YW5zd2Vy' } },
} as unknown as ChatCompletionMessage;

const conversation: SavedMessage[] = [
  { role: 'user', content: { text: 'Echo SFO' } },
  { role: 'assistant', content: { provider: PROVIDER, model: MODEL, message: toolCallMessage } },
  {
    role: 'tool',
    content: { toolCallId: 'call_1', tool: 'echo_code', result: { ok: true, data: { code: 'SFO' }, sources: [], assumptions: [], warnings: [] } },
  },
  { role: 'assistant', content: { provider: PROVIDER, model: MODEL, message: answerMessage } },
];

const userParam = { role: 'user', content: 'Echo SFO' };
const toolParam = {
  role: 'tool',
  tool_call_id: 'call_1',
  content: '{"ok":true,"data":{"code":"SFO"},"sources":[],"warnings":[],"assumptions":[]}',
};

let db: PGlite;
let loaded: SavedMessage[];

beforeAll(async () => {
  db = new PGlite();
  await migrate(db);
  const session = await db.query<{ id: string }>(
    'INSERT INTO chat.chat_session DEFAULT VALUES RETURNING id',
  );
  const sessionId = session.rows[0]!.id;
  for (const [seq, { role, content }] of conversation.entries()) {
    await db.query(
      'INSERT INTO chat.chat_message (session_id, seq, turn, role, content) VALUES ($1, $2, 0, $3, $4)',
      [sessionId, seq, role, content],
    );
  }
  const { rows } = await db.query<SavedMessage>(
    'SELECT role, content FROM chat.chat_message WHERE session_id = $1 ORDER BY seq',
    [sessionId],
  );
  loaded = rows;
}, 60_000);

afterAll(async () => {
  await db?.close();
});

describe('saved chat history', () => {
  it('returns provider data unchanged to the model that wrote it', () => {
    expect(toModelMessages(loaded, CURRENT)).toEqual([
      userParam,
      toolCallMessage,
      toolParam,
      answerMessage,
    ]);
  });

  it.each([
    ['model', { ...CURRENT, model: 'another-model' }],
    ['provider', { ...CURRENT, provider: 'another.test/v1' }],
  ])('sends only standard fields to a different %s', (_difference, current) => {
    expect(toModelMessages(loaded, current)).toEqual([
      userParam,
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'echo_code', arguments: '{"code":"SFO"}' },
          },
        ],
      },
      toolParam,
      { role: 'assistant', content: 'The code is SFO.' },
    ]);
  });

  it('returns provider data for messages saved before the provider was recorded', () => {
    const message: SavedMessage = {
      role: 'assistant',
      content: { model: MODEL, message: answerMessage },
    };
    expect(toModelMessages([message], CURRENT)).toEqual([answerMessage]);
  });

  it('does not send back an empty tool_calls', () => {
    const message = { ...answerMessage, tool_calls: [] };
    const [sent] = toModelMessages(
      [{ role: 'assistant', content: { ...CURRENT, message } }],
      CURRENT,
    );
    expect(sent).toStrictEqual(answerMessage);
  });

  it('identifies a provider by host and path, without credentials', () => {
    expect(providerId('https://user:key@api.test:8443/v1/')).toBe('api.test:8443/v1');
    expect(providerId('https://api.test')).toBe('api.test');
  });

  it('leaves unanswered questions out, and does not count them as turns', () => {
    const unanswered: SavedMessage = { role: 'user', content: { text: 'Stopped' } };
    const chat = [...conversation, ...Array.from({ length: MAX_TURNS }, () => unanswered)];
    expect(selectHistory(chat)).toEqual(conversation);
  });

  it('keeps tool calls and results only for the latest turns', () => {
    const chat = Array.from({ length: MAX_TURNS + 5 }, () => conversation).flat();
    const roles = selectHistory(chat).map((message) => message.role);
    expect(roles).toEqual([
      ...Array.from({ length: MAX_TURNS - FULL_TURNS }, () => ['user', 'assistant']).flat(),
      ...Array.from({ length: FULL_TURNS }, () => ['user', 'assistant', 'tool', 'assistant']).flat(),
    ]);
  });

  it('rebuilds events without provider data, and keeps unanswered questions', () => {
    const turns = toTurns([...loaded, { role: 'user', content: { text: 'Unanswered' } }]);
    expect(turns).toEqual([
      {
        question: 'Echo SFO',
        events: [
          {
            type: 'tool_call',
            step: 1,
            toolCallId: 'call_1',
            tool: 'echo_code',
            args: { code: 'SFO' },
          },
          {
            type: 'tool_result',
            step: 1,
            toolCallId: 'call_1',
            tool: 'echo_code',
            result: { ok: true, data: { code: 'SFO' }, sources: [], assumptions: [], warnings: [] },
          },
          { type: 'final_answer', step: 2, content: 'The code is SFO.' },
        ],
      },
      { question: 'Unanswered', events: [] },
    ]);
  });
});
