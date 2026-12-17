import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { type Db, insertRows, queryRows } from './db.js';

const constraints = z
  .array(
    z
      .object({
        iata: z.string().regex(/^[A-Z0-9]{3}$/),
        binding_limit: z.enum(['terminal', 'runway', 'regulation']),
        note: z.string().min(1),
        source_url: z.string().url().startsWith('https://'),
        reviewed_at: z.string().date(),
      })
      .strict(),
  )
  .max(500)
  .refine((rows) => new Set(rows.map(({ iata }) => iata)).size === rows.length, {
    message: 'An airport is listed twice.',
  });

/** Replaces the researched limits with those in the file. If anything is wrong, the old ones stay. */
export async function loadConstraints(db: Db, file: string): Promise<number> {
  const rows = constraints.parse(JSON.parse(await readFile(file, 'utf8')));
  const known = new Set(
    (
      await queryRows<{ iata: string }>(
        db,
        `SELECT iata FROM aviation.airport WHERE country = 'United States'`,
      )
    ).map(({ iata }) => iata),
  );
  const unknown = rows.map(({ iata }) => iata).filter((iata) => !known.has(iata));
  if (unknown.length > 0) throw new Error(`not US airports in T-100: ${unknown.join(', ')}`);

  await db.query('BEGIN');
  try {
    await db.query('DELETE FROM aviation.capacity_constraint');
    await insertRows(
      db,
      'aviation.capacity_constraint',
      { iata: 'text', binding_limit: 'text', note: 'text', source_url: 'text', reviewed_at: 'date' },
      rows.map((row) => [row.iata, row.binding_limit, row.note, row.source_url, row.reviewed_at]),
    );
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    throw error;
  }
  return rows.length;
}
