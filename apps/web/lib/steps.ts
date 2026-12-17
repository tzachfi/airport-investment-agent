import type { AgentEvent, ToolResult } from '@server/agent/types';

export type Step =
  | { kind: 'thought'; content: string }
  | {
      kind: 'tool';
      id: string;
      title: string;
      /** The arguments, or the error message if the call failed. */
      detail: string;
      status: 'running' | 'done' | 'error' | 'stopped';
      args: unknown;
      result?: ToolResult;
      /** Missing for saved chats, which have no event times. */
      durationMs?: number;
    };

/**
 * Turns the events of one run into the steps shown in the progress card. `times` holds when each
 * event arrived. `running` tells a call that is still in progress from one that was cut off.
 */
export function toSteps(
  events: readonly AgentEvent[],
  { times, running }: { times?: readonly number[]; running: boolean },
): Step[] {
  // Some providers reuse call IDs, so the nth call with an ID gets the nth result with that ID.
  const resultIndexes = new Map<string, number[]>();
  events.forEach((event, index) => {
    if (event.type !== 'tool_result') return;
    const indexes = resultIndexes.get(event.toolCallId);
    if (indexes) indexes.push(index);
    else resultIndexes.set(event.toolCallId, [index]);
  });

  return events.flatMap((event, index): Step[] => {
    if (event.type === 'thought') return [{ kind: 'thought', content: event.content }];
    if (event.type !== 'tool_call') return [];

    const resultIndex = resultIndexes.get(event.toolCallId)?.shift();
    const reply = resultIndex === undefined ? undefined : events[resultIndex];
    const result = reply?.type === 'tool_result' ? reply.result : undefined;
    const start = times?.[index];
    const end = resultIndex === undefined ? undefined : times?.[resultIndex];

    return [
      {
        kind: 'tool',
        id: `${index}-${event.toolCallId}`,
        title: toolTitle(event.tool),
        detail: result && !result.ok ? result.error.message : describeArgs(event.args),
        status: result ? (result.ok ? 'done' : 'error') : running ? 'running' : 'stopped',
        args: event.args,
        result,
        durationMs: start !== undefined && end !== undefined ? end - start : undefined,
      },
    ];
  });
}

/** `rank_airports` becomes "Rank airports". */
export function toolTitle(name: string): string {
  const words = name.replaceAll('_', ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function formatSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

/** For example "codes: BOS, BDL · weights: growth 0.5". */
function describeArgs(args: unknown): string {
  if (typeof args !== 'object' || args === null) return '';
  return Object.entries(args)
    .map(([key, value]) => `${key.replaceAll('_', ' ')}: ${describeValue(value)}`)
    .join(' · ');
}

function describeValue(value: unknown): string {
  if (Array.isArray(value)) return value.map(describeValue).join(', ');
  if (typeof value !== 'object' || value === null) return String(value);
  return Object.entries(value)
    .map(([key, item]) => `${key.replaceAll('_', ' ')} ${describeValue(item)}`)
    .join(', ');
}
