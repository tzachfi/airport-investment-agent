import type OpenAI from 'openai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { runAgentLoop, type RunAgentOptions } from '../agent/loop.js';
import { toOpenAITool } from '../agent/tools/registry.js';
import type { AgentEvent, AgentTool } from '../agent/types.js';

/** Stand-in tool, so these tests cover the loop and not any real tool. */
const echoInput = z
  .object({
    code: z.string().regex(/^[A-Z]{3}$/, 'Must be 3 capital letters, e.g. ABC'),
    verbose: z.boolean().default(false),
  })
  .strict();

const echoTool: AgentTool<z.infer<typeof echoInput>> = {
  name: 'echo_code',
  description: 'Returns the code it was given.',
  schema: echoInput,
  async execute({ code }) {
    return { ok: true, data: { code }, sources: [], assumptions: [], warnings: [] };
  },
};

interface ScriptedTurn {
  content?: string;
  calls?: { name: string; args: unknown }[];
}

/** Replays scripted model turns through the real loop. No network, no API key. */
async function runScripted(
  turns: ScriptedTurn[],
  overrides: Partial<Pick<RunAgentOptions, 'tools' | 'maxSteps' | 'history'>> = {},
) {
  let turnIndex = 0;
  const create = vi.fn(async (..._args: unknown[]) => {
    const turn = turns[turnIndex++];
    if (!turn) throw new Error('Script ran out of turns');
    return {
      choices: [
        {
          message: {
            role: 'assistant',
            content: turn.content ?? null,
            refusal: null,
            tool_calls: turn.calls?.map((call, i) => ({
              id: `call_${turnIndex}_${i}`,
              type: 'function',
              function: {
                name: call.name,
                arguments: typeof call.args === 'string' ? call.args : JSON.stringify(call.args),
              },
            })),
          },
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    };
  });

  const events: AgentEvent[] = [];
  const result = await runAgentLoop({
    client: { chat: { completions: { create } } } as unknown as OpenAI,
    model: 'scripted',
    provider: 'test',
    userMessage: 'test',
    onEvent: (event) => events.push(event),
    tools: [echoTool],
    ...overrides,
  });
  return { result, events, types: events.map((event) => event.type), create };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('agent loop', () => {
  it('exposes schema constraints to the model', () => {
    expect(toOpenAITool(echoTool).function.parameters).toMatchObject({
      type: 'object',
      required: ['code'],
      additionalProperties: false,
      properties: {
        code: { type: 'string', pattern: '^[A-Z]{3}$' },
        verbose: { type: 'boolean' },
      },
    });
  });

  it('omits the tools parameter when no tools are registered', async () => {
    const { result, create } = await runScripted([{ content: 'Hello.' }], { tools: [] });
    expect(create).toHaveBeenCalledWith(
      expect.not.objectContaining({ tools: expect.anything() }),
      expect.anything(),
    );
    expect(result.status).toBe('completed');
  });

  it('feeds validation errors back so the model can correct itself', async () => {
    const execute = vi.spyOn(echoTool, 'execute');
    const { result, events, types } = await runScripted([
      { calls: [{ name: 'echo_code', args: { code: 'abc' } }] },
      { content: 'Trying again.', calls: [{ name: 'echo_code', args: { code: 'ABC' } }] },
      { content: 'The code is ABC.' },
    ]);

    expect(types).toEqual([
      'tool_call',
      'tool_result',
      'thought',
      'tool_call',
      'tool_result',
      'final_answer',
    ]);
    expect(events[1]).toMatchObject({
      result: { ok: false, error: { code: 'VALIDATION_ERROR', issues: [{ path: 'code' }] } },
    });
    expect(events[4]).toMatchObject({ result: { ok: true, data: { code: 'ABC' } } });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith({ code: 'ABC', verbose: false });

    // The model must receive the error as a tool message tied to its own call.
    const observation = result.messages.find((message) => message.role === 'tool');
    expect(observation).toMatchObject({ tool_call_id: 'call_1_0' });
    expect(observation?.content).toContain('VALIDATION_ERROR');

    expect(result.status).toBe('completed');
    expect(result.usage).toEqual({ promptTokens: 30, completionTokens: 15, totalTokens: 45 });
  });

  it('recovers from malformed JSON, unknown tools, extra arguments, and tools that throw', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(echoTool, 'execute').mockRejectedValueOnce(new Error('db password leaked'));
    const { result, events } = await runScripted([
      {
        calls: [
          { name: 'echo_code', args: '{"code":' },
          { name: 'delete_everything', args: {} },
          { name: 'echo_code', args: { code: 'ABC', extra: 1 } },
          { name: 'echo_code', args: { code: 'ABC' } },
        ],
      },
      { content: 'Sorry, the data is unavailable.' },
    ]);

    const codes = events.flatMap((event) =>
      event.type === 'tool_result' && !event.result.ok ? [event.result.error.code] : [],
    );
    expect(codes).toEqual(['VALIDATION_ERROR', 'UNKNOWN_TOOL', 'VALIDATION_ERROR', 'TOOL_ERROR']);
    expect(JSON.stringify(events)).not.toContain('db password leaked');
    expect(result.status).toBe('completed');
  });

  it('puts history before the question and returns only the new messages', async () => {
    const history = [
      { role: 'user' as const, content: 'earlier question' },
      { role: 'assistant' as const, content: 'earlier answer' },
    ];
    const { result } = await runScripted(
      [{ calls: [{ name: 'echo_code', args: { code: 'ABC' } }] }, { content: 'done' }],
      { history },
    );

    expect(result.messages.map((message) => message.role)).toEqual([
      'system', 'user', 'assistant', 'user', 'assistant', 'tool', 'assistant',
    ]);
    expect(result.messages.slice(1, 3)).toEqual(history);
    expect(result.newMessages).toMatchObject([
      { role: 'assistant', content: { provider: 'test', model: 'scripted', message: { tool_calls: [{}] } } },
      {
        role: 'tool',
        content: {
          toolCallId: 'call_1_0',
          tool: 'echo_code',
          result: { ok: true, data: { code: 'ABC' } },
        },
      },
      { role: 'assistant', content: { provider: 'test', model: 'scripted', message: { content: 'done' } } },
    ]);
  });

  it('stops at the step limit', async () => {
    const turn = { calls: [{ name: 'echo_code', args: { code: 'ABC' } }] };
    const { result, events, create } = await runScripted(Array(10).fill(turn));

    expect(create).toHaveBeenCalledTimes(6);
    expect(result.status).toBe('failed');
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'MAX_STEPS_EXCEEDED' });
  });
});
