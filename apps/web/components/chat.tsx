'use client';

import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { streamAgent } from '@/lib/agent-stream';
import { TurnView, type Turn } from './turn';

const SAMPLE_QUESTIONS = [
  'Which airports in New England are strong candidates for terminal expansion?',
  'Compare LA and Santa Ana airport congestion levels.',
  'What is the percentage of long-haul flights out of Anchorage airport?',
  'What is the unmet flight demand at SFO, and why?',
];

/** Same limit as the server's request schema. */
const MAX_MESSAGE_LENGTH = 8_000;

export function Chat() {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [draft, setDraft] = useState('');
  const activeRun = useRef<AbortController | null>(null);
  const endRef = useRef<HTMLDivElement>(null);

  const running = turns.at(-1)?.status === 'running';

  useEffect(() => {
    if (turns.length > 0) endRef.current?.scrollIntoView({ block: 'end' });
  }, [turns]);

  useEffect(() => () => activeRun.current?.abort(), []);

  async function ask(text: string) {
    const question = text.trim();
    if (!question || running) return;

    const run = new AbortController();
    activeRun.current = run;
    const id = turns.length;
    const update = (change: (turn: Turn) => Turn) =>
      setTurns((all) => all.map((turn) => (turn.id === id ? change(turn) : turn)));

    setDraft('');
    setTurns((all) => [...all, { id, question, events: [], status: 'running' }]);

    try {
      let finished = false;
      for await (const event of streamAgent(question, run.signal)) {
        finished ||= event.type === 'final_answer' || event.type === 'error';
        update((turn) => ({ ...turn, events: [...turn.events, event] }));
      }
      if (!finished) throw new Error('The connection closed before an answer arrived.');
      update((turn) => ({ ...turn, status: 'done' }));
    } catch (error) {
      if (run.signal.aborted) {
        update((turn) => ({ ...turn, status: 'stopped' }));
        return;
      }
      const failure = error instanceof Error ? error.message : 'Something went wrong.';
      update((turn) => ({ ...turn, status: 'done', failure }));
    }
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    void ask(draft);
  }

  function onKeyDown(event: KeyboardEvent) {
    // isComposing: Enter is confirming an IME suggestion, not sending.
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void ask(draft);
    }
  }

  return (
    <div className="app">
      <header>
        <h1>Airport investment agent</h1>
        {turns.length > 0 && (
          <button type="button" disabled={running} onClick={() => setTurns([])}>
            New chat
          </button>
        )}
      </header>

      <main>
        {turns.length === 0 ? (
          <section className="empty">
            <h2>Where would renovation pay off?</h2>
            <p>Ask about US airport capacity, congestion, routes or demand.</p>
            <ul>
              {SAMPLE_QUESTIONS.map((question) => (
                <li key={question}>
                  <button type="button" onClick={() => void ask(question)}>
                    {question}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ) : (
          turns.map((turn) => <TurnView key={turn.id} turn={turn} />)
        )}
        <div ref={endRef} />
      </main>

      <footer>
        <form onSubmit={onSubmit}>
          <textarea
            aria-label="Your question"
            placeholder="Ask about an airport or region"
            rows={2}
            maxLength={MAX_MESSAGE_LENGTH}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={onKeyDown}
          />
          {running ? (
            <button type="button" onClick={() => activeRun.current?.abort()}>
              Stop
            </button>
          ) : (
            <button type="submit" className="primary" disabled={!draft.trim()}>
              Send
            </button>
          )}
        </form>
        {/* Remove once the UI sends sessionId. The server already supports it. */}
        <p>Each question is answered on its own. The agent does not see earlier messages yet.</p>
      </footer>
    </div>
  );
}
