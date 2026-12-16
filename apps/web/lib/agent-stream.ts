import type { AgentEvent } from '@server/agent/types';

/** Sends one question and yields each agent event as it arrives. */
export async function* streamAgent(
  message: string,
  signal: AbortSignal,
): AsyncGenerator<AgentEvent> {
  const response = await fetch('/api/agent/stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message }),
    signal,
  });

  if (!response.ok || !response.body) {
    const body = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `Request failed (${response.status}).`);
  }
  yield* parseEvents(response.body);
}

/** Parses the server's SSE format. EventSource cannot be used because it only sends GET. */
export async function* parseEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<AgentEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });

      const blocks = buffer.split('\n\n');
      buffer = blocks.pop() ?? ''; // the last block may be incomplete
      for (const block of blocks) {
        // Heartbeats are comment lines, so they have no data line.
        const data = block.split('\n').find((line) => line.startsWith('data: '));
        if (data) yield JSON.parse(data.slice('data: '.length)) as AgentEvent;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
