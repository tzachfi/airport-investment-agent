import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '@server/agent/types';
import { parseEvents } from './agent-stream';

const thought: AgentEvent = { type: 'thought', step: 1, content: 'Zürich → SFO\n\nnext' };
const answer: AgentEvent = {
  type: 'final_answer',
  step: 2,
  content: 'Done',
  usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
};
const encode = (event: AgentEvent) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

async function parse(text: string, chunkSize: number): Promise<AgentEvent[]> {
  const bytes = new TextEncoder().encode(text);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += chunkSize) {
        controller.enqueue(bytes.slice(i, i + chunkSize));
      }
      controller.close();
    },
  });
  const events: AgentEvent[] = [];
  for await (const event of parseEvents(stream)) events.push(event);
  return events;
}

describe('parseEvents', () => {
  it.each([1, 7, 10_000])('reads events split into chunks of %i bytes', async (chunkSize) => {
    const text = `: ping\n\n${encode(thought)}: ping\n\n${encode(answer)}`;
    expect(await parse(text, chunkSize)).toEqual([thought, answer]);
  });

  it('ignores an incomplete final event', async () => {
    expect(await parse(`${encode(thought)}event: final_answer\ndata: {"ty`, 10_000)).toEqual([thought]);
  });
});
