import { useState } from 'react';
import { chatTitle, filterSessions, type SessionSummary } from '@/lib/sessions';
import { Icon } from './icon';

interface SidebarProps {
  /** `null` until the first load. */
  sessions: SessionSummary[] | null;
  error: string | null;
  currentId: string | null;
  /** True during a run, because leaving the chat would stop it. */
  locked: boolean;
  onNew: () => void;
  onOpen: (id: string) => void;
  onRetry: () => void;
}

export function Sidebar({ sessions, error, currentId, locked, onNew, onOpen, onRetry }: SidebarProps) {
  const [query, setQuery] = useState('');
  const shown = filterSessions(sessions ?? [], query);
  const lockedHint = locked ? 'Stop the current run first' : undefined;

  return (
    <aside className="sidebar" aria-label="Saved chats">
      <div className="sidebar-top">
        <div className="brand">
          <span className="brand-mark">
            <Icon name="plane" />
          </span>
          <div>
            <strong>Runway Capital AI</strong>
            <span>Aviation Infrastructure</span>
          </div>
        </div>
        <button type="button" className="primary" disabled={locked} title={lockedHint} onClick={onNew}>
          <Icon name="plus" />
          New Analysis
        </button>
        <div className="search">
          <Icon name="search" />
          <input
            type="search"
            aria-label="Search chats"
            placeholder="Search chats..."
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
      </div>

      <nav aria-label="Chat history">
        <h2>Recent analyses</h2>
        {error && (
          <p className="note">
            {error}{' '}
            <button type="button" className="link" onClick={onRetry}>
              Try again
            </button>
          </p>
        )}
        {!error && sessions && shown.length === 0 && (
          <p className="note">{query.trim() ? 'No chats match your search.' : 'No chats yet.'}</p>
        )}
        <ul>
          {shown.map(({ id, title, updatedAt }) => (
            <li key={id}>
              <button
                type="button"
                className="chat-link"
                aria-current={id === currentId ? 'page' : undefined}
                disabled={locked && id !== currentId}
                title={id === currentId ? undefined : lockedHint}
                onClick={() => onOpen(id)}
              >
                <span className="chat-title">{chatTitle(title)}</span>
                <time dateTime={updatedAt}>{formatUpdated(updatedAt)}</time>
              </button>
            </li>
          ))}
        </ul>
      </nav>

      <div className="sources">
        <h2>Data sources</h2>
        <p>BTS T-100 · BTS on-time · FAA TAF</p>
      </div>
    </aside>
  );
}

/** The time for today, otherwise the date. */
function formatUpdated(iso: string): string {
  const date = new Date(iso);
  return date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
    : date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}
