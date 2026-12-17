'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { streamAgent } from '@/lib/agent-stream';
import { chatTitle, listSessions, loadSession, type SessionSummary } from '@/lib/sessions';
import { Icon } from './icon';
import { Sidebar } from './sidebar';
import { findAnswer, TurnView, type Turn } from './turn';

const SAMPLE_QUESTIONS = [
  'Which airports in New England are strong candidates for terminal expansion?',
  'Compare LA and Santa Ana airport congestion levels.',
  'What is the percentage of long-haul flights out of Anchorage airport?',
  'What is the unmet flight demand at SFO, and why?',
];

/** Same limit as the server's request schema. */
const MAX_MESSAGE_LENGTH = 8_000;

/** Same width as in globals.css. Below it the sidebar covers the chat. */
const WIDE = '(min-width: 1024px)';

type Load = { status: 'ready' | 'loading' | 'missing' } | { status: 'failed'; message: string };

export function Chat({ initialChatId }: { initialChatId: string | null }) {
  const [chatId, setChatId] = useState(initialChatId);
  const [title, setTitle] = useState<string | null>(null);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [load, setLoad] = useState<Load>({ status: initialChatId ? 'loading' : 'ready' });
  const [draft, setDraft] = useState('');
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  /** `auto` shows the sidebar on wide screens only. */
  const [sidebar, setSidebar] = useState<'auto' | 'open' | 'closed'>('auto');

  const activeRun = useRef<AbortController | null>(null);
  /** A run that has answered, but may still send suggestions. */
  const answeredRun = useRef<AbortController | null>(null);
  const activeLoad = useRef<AbortController | null>(null);
  /** The chat on screen, for event handlers that must not see an old `chatId`. */
  const openChatId = useRef(initialChatId);
  const nextTurnId = useRef(0);
  const mainRef = useRef<HTMLElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const running = turns.at(-1)?.status === 'running';

  const refreshSessions = useCallback(async () => {
    try {
      setSessions(await listSessions());
      setSessionsError(null);
    } catch {
      setSessionsError('Saved chats could not be loaded.');
    }
  }, []);

  /** Shows a saved chat, or an empty new one. Stops whatever the current chat is doing. */
  const show = useCallback(async (id: string | null) => {
    activeRun.current?.abort();
    answeredRun.current?.abort();
    activeLoad.current?.abort();
    const request = new AbortController();
    activeLoad.current = request;

    openChatId.current = id;
    setChatId(id);
    setTitle(null);
    setTurns([]);
    setLoad({ status: id ? 'loading' : 'ready' });
    if (!id) return;

    try {
      const session = await loadSession(id, request.signal);
      if (request.signal.aborted) return;
      if (!session) {
        setLoad({ status: 'missing' });
        return;
      }
      setTitle(chatTitle(session.title));
      setTurns(
        session.turns.map((turn) => ({ ...turn, id: nextTurnId.current++, status: 'done' })),
      );
      setLoad({ status: 'ready' });
    } catch (error) {
      if (request.signal.aborted) return;
      const message = error instanceof Error ? error.message : 'Something went wrong.';
      setLoad({ status: 'failed', message });
    }
  }, []);

  useEffect(() => {
    void refreshSessions();
    if (initialChatId) void show(initialChatId);

    const onPopState = () => {
      const id = new URLSearchParams(location.search).get('chat');
      // Links within an answer, such as footnotes, also fire popstate.
      if (id === openChatId.current) return;
      if (activeRun.current && !confirm('Leave this chat? The answer in progress will be lost.')) {
        // The browser has already changed the URL.
        history.pushState(null, '', chatUrl(openChatId.current));
        return;
      }
      void show(id);
    };
    // Back can also leave the app, which stops the run as well.
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (activeRun.current) event.preventDefault();
    };
    window.addEventListener('popstate', onPopState);
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('popstate', onPopState);
      window.removeEventListener('beforeunload', onBeforeUnload);
      activeRun.current?.abort();
      answeredRun.current?.abort();
      activeLoad.current?.abort();
    };
    // Only the first ID matters. Later ones come from popstate and navigate().
  }, []);

  // Follow a run as it grows, but start reading an answer from the top of its question.
  useEffect(() => {
    const last = turns.at(-1);
    const element = mainRef.current?.querySelector('.turn:last-of-type');
    if (!last || !element) return;
    // The user may be reading by the time suggestions arrive. A saved turn has no timing.
    if (last.timing && last.events.at(-1)?.type === 'suggestions') return;
    element.scrollIntoView({ block: findAnswer(last) === undefined ? 'end' : 'start' });
  }, [turns]);

  function navigate(id: string | null) {
    setSidebar((state) => (matchMedia(WIDE).matches ? state : 'auto'));
    if (running) return;
    if (id !== chatId) {
      history.pushState(null, '', chatUrl(id));
      void show(id);
    } else if (!id) {
      void show(null); // clears a question that failed before it got a chat
    }
    if (!id) inputRef.current?.focus();
  }

  async function ask(text: string) {
    const question = text.trim();
    if (!question || running || load.status !== 'ready') return;

    answeredRun.current?.abort();
    const run = new AbortController();
    activeRun.current = run;
    const id = nextTurnId.current++;
    const startedAt = Date.now();
    const update = (change: (turn: Turn) => Turn) =>
      setTurns((all) => all.map((turn) => (turn.id === id ? change(turn) : turn)));

    // A clicked question must not delete what the user was typing.
    setDraft((current) => (current === text ? '' : current));
    setTurns((all) => [
      ...all,
      { id, question, events: [], status: 'running', timing: { startedAt, times: [] } },
    ]);

    let answered = false;
    try {
      let finished = false;
      const options = { sessionId: chatId ?? undefined, signal: run.signal };
      for await (const event of streamAgent(question, options)) {
        // An event may already be buffered when the user leaves this chat.
        if (run.signal.aborted) break;
        const time = Date.now();
        finished ||= event.type === 'final_answer' || event.type === 'error';
        if (event.type === 'session') {
          setTitle(chatTitle(event.title));
          if (!chatId) {
            openChatId.current = event.sessionId;
            setChatId(event.sessionId);
            // Not pushState: Back would return to the empty page and stop the run.
            history.replaceState(null, '', chatUrl(event.sessionId));
          }
          void refreshSessions();
        }
        if (event.type === 'final_answer') {
          // The chat is free again. Only suggestions can still follow.
          answered = true;
          activeRun.current = null;
          answeredRun.current = run;
          void refreshSessions();
        }
        update((turn) => ({
          ...turn,
          status: answered ? 'done' : turn.status,
          events: [...turn.events, event],
          timing: { startedAt, times: [...(turn.timing?.times ?? []), time] },
        }));
      }
      run.signal.throwIfAborted();
      if (!finished) throw new Error('The connection closed before an answer arrived.');
      if (!answered) update((turn) => ({ ...turn, status: 'done' }));
    } catch (error) {
      if (answered) return; // only the suggestions are missing
      if (run.signal.aborted) {
        update((turn) => ({ ...turn, status: 'stopped' }));
      } else {
        const failure = error instanceof Error ? error.message : 'Something went wrong.';
        update((turn) => ({ ...turn, status: 'done', failure }));
      }
    }
    if (answered) return;
    if (activeRun.current === run) activeRun.current = null;
    void refreshSessions();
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

  function toggleSidebar() {
    setSidebar((state) => {
      const visible = state === 'auto' ? matchMedia(WIDE).matches : state === 'open';
      return visible ? 'closed' : 'open';
    });
  }

  return (
    <div className="app" data-sidebar={sidebar}>
      <Sidebar
        sessions={sessions}
        error={sessionsError}
        currentId={chatId}
        locked={running}
        onNew={() => navigate(null)}
        onOpen={navigate}
        onRetry={() => void refreshSessions()}
      />
      <button
        type="button"
        className="backdrop"
        aria-label="Close chat list"
        onClick={() => setSidebar('auto')}
      />

      <div className="workspace">
        <header className="topbar">
          <button
            type="button"
            className="icon-button"
            aria-label="Toggle chat list"
            onClick={toggleSidebar}
          >
            <Icon name="sidebar" />
          </button>
          <h1>{title ?? (chatId ? 'Saved chat' : 'New analysis')}</h1>
        </header>

        <main ref={mainRef}>
          <div className="column">
            {load.status === 'loading' && (
              <p className="note" role="status">
                Loading chat…
              </p>
            )}
            {load.status === 'missing' && (
              <section className="empty">
                <h2>Chat not found</h2>
                <p>It may have been deleted, or the link is incomplete.</p>
                <button type="button" className="secondary" onClick={() => navigate(null)}>
                  Start a new analysis
                </button>
              </section>
            )}
            {load.status === 'failed' && (
              <section className="empty">
                <h2>This chat could not be loaded</h2>
                <p role="alert">{load.message}</p>
                <button type="button" className="secondary" onClick={() => void show(chatId)}>
                  Try again
                </button>
              </section>
            )}
            {load.status === 'ready' && turns.length === 0 && (
              <section className="empty">
                <h2>Where would renovation pay off?</h2>
                <p>Ask about US airport capacity, congestion, routes or demand.</p>
                <ul>
                  {SAMPLE_QUESTIONS.map((question) => (
                    <li key={question}>
                      <button type="button" className="secondary" onClick={() => void ask(question)}>
                        {question}
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            )}
            {turns.map((turn, index) => (
              <TurnView
                key={turn.id}
                turn={turn}
                onSuggestion={index === turns.length - 1 ? ask : undefined}
              />
            ))}
          </div>
        </main>

        <footer className="composer">
          <form className="column" onSubmit={onSubmit}>
            <textarea
              ref={inputRef}
              aria-label="Your question"
              placeholder={
                running
                  ? 'Type a follow-up while the agent works, or stop the run...'
                  : 'Ask about airport capacity, congestion, routes or demand...'
              }
              rows={2}
              maxLength={MAX_MESSAGE_LENGTH}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={onKeyDown}
            />
            {running ? (
              <button
                type="button"
                className="secondary"
                onClick={() => activeRun.current?.abort()}
              >
                <Icon name="stop" />
                Stop Generating
              </button>
            ) : (
              <button
                type="submit"
                className="primary"
                disabled={!draft.trim() || load.status !== 'ready'}
              >
                Send
              </button>
            )}
          </form>
        </footer>
      </div>
    </div>
  );
}

function chatUrl(id: string | null): string {
  return id ? `/?chat=${encodeURIComponent(id)}` : '/';
}
