import type { SavedMessage } from '../agent/history.js';
import type { MigrationConnection } from './migrate.js';

/** A `pg` pool, or PGlite in tests. Every call is one statement, so a pool is safe. */
export type ChatDb = Pick<MigrationConnection, 'query'>;

export interface ChatSession {
  id: string;
  title: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const MAX_TITLE_LENGTH = 80;
const MAX_LISTED_SESSIONS = 50;

const SESSION_COLUMNS = 'id, title, created_at AS "createdAt", updated_at AS "updatedAt"';

/** Creates a chat titled after its first question, and saves the question as turn 0. */
export async function createSession(db: ChatDb, question: string): Promise<ChatSession> {
  // Spreading splits by code point, so the cut cannot break an emoji in half.
  const characters = [...question.replace(/\s+/g, ' ').trim()];
  const title =
    characters.length > MAX_TITLE_LENGTH
      ? `${characters.slice(0, MAX_TITLE_LENGTH - 1).join('')}…`
      : characters.join('');
  const { rows } = await db.query(
    // One statement, so a failure cannot leave an empty chat behind.
    `WITH session AS (
       INSERT INTO chat.chat_session (title, next_seq) VALUES ($1, 1) RETURNING *
     ), question AS (
       INSERT INTO chat.chat_message (session_id, seq, turn, role, content)
       SELECT id, 0, 0, 'user', $2::jsonb FROM session
     )
     SELECT ${SESSION_COLUMNS} FROM session`,
    [title, toJsonb({ text: question })],
  );
  return rows[0] as ChatSession;
}

export async function getSession(db: ChatDb, id: string): Promise<ChatSession | undefined> {
  const { rows } = await db.query(
    `SELECT ${SESSION_COLUMNS} FROM chat.chat_session WHERE id = $1`,
    [id],
  );
  return rows[0] as ChatSession | undefined;
}

/** The most recently updated chats, newest first. */
export async function listSessions(db: ChatDb): Promise<ChatSession[]> {
  const { rows } = await db.query(
    `SELECT ${SESSION_COLUMNS} FROM chat.chat_session ORDER BY updated_at DESC, id LIMIT $1`,
    [MAX_LISTED_SESSIONS],
  );
  return rows as ChatSession[];
}

/** A chat's messages, with each answer next to its question even if two runs overlapped. */
export async function loadMessages(db: ChatDb, sessionId: string): Promise<SavedMessage[]> {
  const { rows } = await db.query(
    'SELECT role, content FROM chat.chat_message WHERE session_id = $1 ORDER BY turn, seq',
    [sessionId],
  );
  return rows as SavedMessage[];
}

/** Saves a follow-up question and returns its turn, which its answer must be saved with. */
export async function appendQuestion(
  db: ChatDb,
  sessionId: string,
  question: string,
): Promise<number> {
  const turn = await append(db, sessionId, null, [{ role: 'user', content: { text: question } }]);
  if (turn === undefined) throw new Error(`Chat ${sessionId} no longer exists`);
  return turn;
}

/** Saves what a run added after the question of `turn`. Saves all of it or none. */
export async function appendAnswer(
  db: ChatDb,
  sessionId: string,
  turn: number,
  messages: readonly SavedMessage[],
): Promise<void> {
  const saved = await append(db, sessionId, turn, messages);
  if (saved === undefined) throw new Error(`Chat ${sessionId} no longer exists`);
}

/** Adds suggested questions to the answer of `turn`. */
export async function saveSuggestions(
  db: ChatDb,
  sessionId: string,
  turn: number,
  suggestions: readonly string[],
): Promise<void> {
  await db.query(
    `UPDATE chat.chat_message SET content = content || $3::jsonb
     WHERE session_id = $1 AND seq = (
       SELECT max(seq) FROM chat.chat_message
       WHERE session_id = $1 AND turn = $2 AND role = 'assistant')`,
    [sessionId, turn, toJsonb({ suggestions })],
  );
}

/** Without a `turn`, the first message starts a new one. Returns the turn. */
async function append(
  db: ChatDb,
  sessionId: string,
  turn: number | null,
  messages: readonly SavedMessage[],
): Promise<number | undefined> {
  const { rows } = await db.query(
    // The update locks the session row and then reads its latest next_seq, so simultaneous
    // writers get separate numbers. Computing max(seq) instead could read a stale value.
    `WITH session AS (
       UPDATE chat.chat_session
       SET updated_at = now(), next_seq = next_seq + $4::integer
       WHERE id = $1
       RETURNING id, next_seq - $4::integer AS first_seq
     )
     INSERT INTO chat.chat_message (session_id, seq, turn, role, content)
     SELECT session.id, (session.first_seq + item.position - 1)::integer,
            coalesce($3::integer, session.first_seq),
            item.message->>'role', item.message->'content'
     FROM session, jsonb_array_elements($2::jsonb) WITH ORDINALITY AS item (message, position)
     RETURNING turn`,
    [sessionId, toJsonb(messages), turn, messages.length],
  );
  return (rows[0] as { turn: number } | undefined)?.turn;
}

/** Serializes a value for a `jsonb` column, which rejects NUL characters and half emoji. */
function toJsonb(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    typeof item === 'string' ? cleanText(item) : item,
  );
}

/** Removes NUL characters and replaces lone UTF-16 surrogates, such as half of a cut emoji. */
export function cleanText(text: string): string {
  return text.replaceAll('\u0000', '').toWellFormed();
}
