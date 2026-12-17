import { describe, expect, it } from 'vitest';
import type { AgentEvent, ToolResult } from '@server/agent/types';
import { toSteps } from './steps';

const call = (toolCallId: string, args: unknown = {}): AgentEvent => ({
  type: 'tool_call',
  step: 1,
  toolCallId,
  tool: 'rank_airports',
  args,
});
const result = (toolCallId: string, value: ToolResult): AgentEvent => ({
  type: 'tool_result',
  step: 1,
  toolCallId,
  tool: 'rank_airports',
  result: value,
});
const ok: ToolResult = { ok: true, data: 1, sources: [], assumptions: [], warnings: [] };

describe('toSteps', () => {
  it('joins a call with its result and time', () => {
    const events = [call('a', { codes: ['BOS', 'BDL'], weights: { demand_growth: 0.5 } }), result('a', ok)];
    expect(toSteps(events, { times: [1_000, 1_400], running: true })).toMatchObject([
      {
        title: 'Rank airports',
        detail: 'codes: BOS, BDL · weights: demand growth 0.5',
        status: 'done',
        durationMs: 400,
      },
    ]);
  });

  it('shows why a call failed', () => {
    const failed: ToolResult = { ok: false, error: { code: 'NOT_FOUND', message: 'No airport XXX' } };
    expect(toSteps([call('a'), result('a', failed)], { running: false })).toMatchObject([
      { status: 'error', detail: 'No airport XXX' },
    ]);
  });

  it('marks a call without a result as running or stopped', () => {
    expect(toSteps([call('a')], { running: true })).toMatchObject([{ status: 'running' }]);
    expect(toSteps([call('a')], { running: false })).toMatchObject([{ status: 'stopped' }]);
  });

  it('does not give a call the result of an earlier one with the same ID', () => {
    const steps = toSteps([call('a'), result('a', ok), call('a')], { running: true });
    expect(steps).toMatchObject([{ status: 'done' }, { status: 'running' }]);
  });

  it('pairs parallel calls that share an ID in order, as in a reopened chat', () => {
    const failed: ToolResult = { ok: false, error: { code: 'NOT_FOUND', message: 'No airport XXX' } };
    const events = [call('a'), call('a'), result('a', ok), result('a', failed)];
    expect(toSteps(events, { running: false })).toMatchObject([
      { status: 'done' },
      { status: 'error', detail: 'No airport XXX' },
    ]);
  });

  it('keeps thoughts and leaves out other events', () => {
    const events: AgentEvent[] = [
      { type: 'session', sessionId: 's', title: 't' },
      { type: 'thought', step: 1, content: 'Checking' },
      { type: 'final_answer', step: 2, content: 'Done' },
      { type: 'suggestions', questions: ['Next?'] },
    ];
    expect(toSteps(events, { running: false })).toEqual([{ kind: 'thought', content: 'Checking' }]);
  });
});
