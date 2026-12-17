import { afterEach, describe, expect, it, vi } from 'vitest';
import { filterSessions, listSessions, loadSession, type SessionSummary } from './sessions';

const session = (id: string, title: string | null): SessionSummary => ({
  id,
  title,
  updatedAt: '2026-12-17T10:00:00.000Z',
});

describe('filterSessions', () => {
  const sessions = [session('1', 'Unmet demand at SFO'), session('2', 'New England'), session('3', null)];
  const ids = (query: string) => filterSessions(sessions, query).map(({ id }) => id);

  it('matches every word, in any order and case', () => {
    expect(ids('sfo DEMAND')).toEqual(['1']);
    expect(ids('sfo england')).toEqual([]);
  });

  it('keeps all chats for a blank query', () => {
    expect(ids('  ')).toEqual(['1', '2', '3']);
  });

  it('finds untitled chats by the title shown', () => {
    expect(ids('untitled')).toEqual(['3']);
  });
});

describe('requests', () => {
  afterEach(() => vi.unstubAllGlobals());
  const reply = (status: number, body: unknown) =>
    vi.stubGlobal('fetch', async () => Response.json(body, { status }));

  it.each([400, 404])('treats %i as a missing chat', async (status) => {
    reply(status, { error: 'nope' });
    expect(await loadSession('x')).toBeNull();
  });

  it('reports the server error', async () => {
    reply(503, { error: 'Chat storage is unavailable.' });
    await expect(loadSession('x')).rejects.toThrow('Chat storage is unavailable.');
    await expect(listSessions()).rejects.toThrow('Chat storage is unavailable.');
  });
});
