import type OpenAI from 'openai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { parseSuggestions, suggestQuestions } from '../agent/suggestions.js';
import type { AgentTool } from '../agent/types.js';

describe('reading the suggestions in a reply', () => {
  it('removes numbering, bullets and quotes', () => {
    expect(parseSuggestions('1. How busy is SFO?\n- "Is LAX delayed?"\n* **Rank Texas?**', [])).toEqual([
      'How busy is SFO?',
      'Is LAX delayed?',
      'Rank Texas?',
    ]);
  });

  it('keeps a number that belongs to the question', () => {
    expect(parseSuggestions('5 largest airports in Texas?', [])).toEqual(['5 largest airports in Texas?']);
  });

  it('leaves out other text, long lines, repeats and questions already asked', () => {
    const reply = [
      'Here are some ideas:',
      'How busy is SFO?',
      'how busy is SFO ?',
      'Compare BOS and PVD?',
      `${'Very '.repeat(30)}long?`,
      '?',
      'What limits ORD?',
    ].join('\n');
    expect(parseSuggestions(reply, ['Compare BOS and PVD'])).toEqual([
      'How busy is SFO?',
      'What limits ORD?',
    ]);
  });

  it('returns at most 3, and none for an unusable reply', () => {
    expect(parseSuggestions('A?\nB?\nC?\nD?', [])).toEqual(['A?', 'B?', 'C?']);
    expect(parseSuggestions('', [])).toEqual([]);
    expect(parseSuggestions('I cannot help with that.', [])).toEqual([]);
  });
});

describe('asking for suggestions', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sends the tools, the last 5 questions and the answer, without tool calling', async () => {
    const create = vi.fn(async (..._args: any[]) => ({ choices: [{ message: { content: 'Next?' } }] }));
    const client = { chat: { completions: { create } } } as unknown as OpenAI;
    const tool: AgentTool = {
      name: 'get_figure',
      description: 'Returns a figure.',
      schema: z.object({}),
      execute: async () => ({ ok: true, data: 1, sources: [], assumptions: [], warnings: [] }),
    };
    const questions = ['Q1?', 'Q2?', 'Q3?', 'Q4?', 'Q5?', 'Q6?'];
    const result = await suggestQuestions({ client, model: 'm', tools: [tool], questions, answer: 'It is 42.' });

    expect(result).toEqual(['Next?']);
    const [request, options] = create.mock.calls[0]!;
    expect(Object.keys(request)).toEqual(['model', 'messages']);
    const [system, user] = request.messages;
    expect(system.content).toContain('- get_figure: Returns a figure.');
    expect(user.content).toContain('It is 42.');
    expect(user.content).toContain('Q2?');
    expect(user.content).not.toContain('Q1?');
    expect(options).toMatchObject({ timeout: 30_000, maxRetries: 0 });
  });
});
