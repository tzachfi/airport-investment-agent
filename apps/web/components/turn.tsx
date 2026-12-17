import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { AgentEvent } from '@server/agent/types';

export interface Turn {
  id: number;
  question: string;
  events: AgentEvent[];
  status: 'running' | 'done' | 'stopped';
  /** Set when the request itself failed, rather than the agent reporting an error. */
  failure?: string;
}

export function TurnView({ turn }: { turn: Turn }) {
  const last = turn.events.at(-1);
  const error = turn.failure ?? (last?.type === 'error' ? last.message : undefined);

  return (
    <article className="turn">
      <p className="question">{turn.question}</p>
      <div className="reply" aria-live="polite">
        {turn.events.map((event, index) => (
          <EventView key={index} event={event} events={turn.events} />
        ))}
        {turn.status === 'running' && last?.type !== 'final_answer' && (
          <p className="status">Working…</p>
        )}
        {turn.status === 'stopped' && <p className="status">Stopped.</p>}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
      </div>
    </article>
  );
}

function EventView({ event, events }: { event: AgentEvent; events: AgentEvent[] }) {
  switch (event.type) {
    case 'thought':
      return <p className="thought">{event.content}</p>;
    case 'tool_call': {
      const reply = events.find(
        (other) => other.type === 'tool_result' && other.toolCallId === event.toolCallId,
      );
      const result = reply?.type === 'tool_result' ? reply.result : undefined;
      return (
        <details className="tool">
          <summary>
            <code>{event.tool}</code> {result && (result.ok ? 'done' : 'returned an error')}
          </summary>
          <pre>{JSON.stringify({ arguments: event.args, result }, null, 2)}</pre>
        </details>
      );
    }
    case 'final_answer':
      return (
        <div className="answer">
          <Markdown remarkPlugins={[remarkGfm]}>{event.content}</Markdown>
        </div>
      );
    // Results are shown with their call, and errors by TurnView. The session event is not shown.
    case 'session':
    case 'tool_result':
    case 'error':
      return null;
  }
}
