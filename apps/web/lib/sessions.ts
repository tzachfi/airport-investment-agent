import type { ChatTurn } from '@server/agent/history';

/** A saved chat, as JSON. The server's own type has `Date` objects. */
export interface SessionSummary {
  id: string;
  title: string | null;
  updatedAt: string;
}

export interface SavedSession extends SessionSummary {
  turns: ChatTurn[];
}

export async function listSessions(signal?: AbortSignal): Promise<SessionSummary[]> {
  const response = await fetch('/api/sessions', { signal });
  if (!response.ok) throw new Error(await errorMessage(response));
  return ((await response.json()) as { sessions: SessionSummary[] }).sessions;
}

/** Returns `null` if there is no such chat. */
export async function loadSession(id: string, signal?: AbortSignal): Promise<SavedSession | null> {
  const response = await fetch(`/api/sessions/${encodeURIComponent(id)}`, { signal });
  // 400 means the ID in the URL is not a valid one.
  if (response.status === 404 || response.status === 400) return null;
  if (!response.ok) throw new Error(await errorMessage(response));
  return (await response.json()) as SavedSession;
}

export function chatTitle(title: string | null): string {
  return title || 'Untitled chat';
}

/** Keeps chats whose title contains every word of the query. */
export function filterSessions(
  sessions: readonly SessionSummary[],
  query: string,
): SessionSummary[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return sessions.filter((session) => {
    const title = chatTitle(session.title).toLowerCase();
    return words.every((word) => title.includes(word));
  });
}

export async function errorMessage(response: Response): Promise<string> {
  const body = (await response.json().catch(() => null)) as { error?: string } | null;
  return body?.error ?? `Request failed (${response.status}).`;
}
