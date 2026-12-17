import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { AgentEvent } from '@server/agent/types';
import { toSteps } from '@/lib/steps';
import { Icon } from './icon';
import { Dots, LiveProgress, ProgressSummary } from './progress';

export interface Turn {
  id: number;
  question: string;
  events: AgentEvent[];
  status: 'running' | 'done' | 'stopped';
  /** When the question was sent and when each event arrived. Missing for saved turns. */
  timing?: { startedAt: number; times: number[] };
  /** Set when the request itself failed, rather than the agent reporting an error. */
  failure?: string;
}

/** The server may still send an error after the answer, so it is not always the last event. */
export function findAnswer(turn: Turn): string | undefined {
  return turn.events.find((event) => event.type === 'final_answer')?.content;
}

const markdownComponents: Components = {
  // The wrapper scrolls, so a wide table does not widen the page.
  table: ({ children }) => (
    <div className="table">
      <table>{children}</table>
    </div>
  ),
};

interface TurnViewProps {
  turn: Turn;
  /** Called with a suggested question. Without it, suggestions are not shown. */
  onSuggestion?: (question: string) => void;
}

export function TurnView({ turn, onSuggestion }: TurnViewProps) {
  const { events, timing, status } = turn;
  const answer = findAnswer(turn);
  const last = events.at(-1);
  const error = turn.failure ?? (last?.type === 'error' ? last.message : undefined);
  const working = status === 'running' && answer === undefined && !error;
  const steps = toSteps(events, { times: timing?.times, running: working });
  const runningTool = steps.find((step) => step.kind === 'tool' && step.status === 'running');
  const suggestions = events.find((event) => event.type === 'suggestions')?.questions;
  // Suggestions can arrive later, so a run ends at its answer. Nothing arrives when a run is
  // stopped, so the last event time would be too early.
  const answerIndex = events.findIndex((event) => event.type === 'final_answer');
  const endedAt = status === 'stopped' ? undefined : timing?.times.at(answerIndex);

  return (
    <article className="turn">
      <p className="question">{turn.question}</p>
      <div className="reply">
        <header className="agent">
          <span className="agent-mark">
            <Icon name="chart" size={14} />
          </span>
          Runway Capital Agent
          {working && <Dots />}
          {working && <span className="badge mono">Step {steps.length + (runningTool ? 0 : 1)}</span>}
        </header>

        {/* Screen readers get the current step only, not the ticking clock in the card. */}
        <p className="sr-only" role="status">
          {working && (runningTool?.kind === 'tool' ? runningTool.title : 'Thinking')}
        </p>

        {working && timing ? (
          <LiveProgress steps={steps} startedAt={timing.startedAt} />
        ) : (
          <ProgressSummary
            steps={steps}
            durationMs={timing && endedAt !== undefined ? endedAt - timing.startedAt : undefined}
          />
        )}

        <div aria-live="polite">
          {answer !== undefined && (
            <div className="answer">
              <Markdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
                {answer}
              </Markdown>
            </div>
          )}
          {status === 'stopped' && <p className="note">Stopped.</p>}
          {status === 'done' && events.length === 0 && !error && (
            <p className="note">No answer was saved for this question. The run failed or was stopped.</p>
          )}
        </div>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        {onSuggestion && status === 'done' && suggestions && (
          <div className="suggestions" role="group" aria-label="Follow-up questions">
            {suggestions.map((question) => (
              <button
                key={question}
                type="button"
                className="pill"
                onClick={() => onSuggestion(question)}
              >
                {question}
              </button>
            ))}
          </div>
        )}
      </div>
    </article>
  );
}
