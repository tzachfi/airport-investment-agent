import type { MigrationConnection } from '../db/migrate.js';

/** One database connection: a `pg` client, or PGlite in tests. */
export type Db = Pick<MigrationConnection, 'query'>;

export type Source = 'bts_t100_segment' | 'bts_on_time' | 'faa_taf';

export interface LoadResult {
  /** Last day with complete actual data, as YYYY-MM-DD. */
  periodEnd: string;
  rowCount: number;
}

const BATCH_SIZE = 20_000;

export async function queryRows<T>(db: Db, sql: string, params?: unknown[]): Promise<T[]> {
  return (await db.query(sql, params)).rows as T[];
}

/** Inserts rows in batches, sending one array per column. `columns` maps name to SQL type. */
export async function insertRows(
  db: Db,
  table: string,
  columns: Record<string, string>,
  rows: unknown[][],
  onConflict = '',
): Promise<void> {
  const arrays = Object.values(columns).map((type, i) => `$${i + 1}::${type}[]`);
  const sql = `INSERT INTO ${table} (${Object.keys(columns).join(', ')})
    SELECT * FROM unnest(${arrays.join(', ')}) ${onConflict}`;
  for (let start = 0; start < rows.length; start += BATCH_SIZE) {
    const batch = rows.slice(start, start + BATCH_SIZE);
    await db.query(sql, arrays.map((_, column) => batch.map((row) => row[column])));
  }
}

/**
 * Records one load in `ingest_run`. The data, the status and the refreshed metrics are committed
 * together. If anything fails, the previous data stays and the run is marked as failed.
 */
export async function recordRun(
  db: Db,
  run: { source: Source; files: string[]; fetchedAt: Date; refreshMetrics: boolean },
  load: (runId: number) => Promise<LoadResult>,
): Promise<LoadResult> {
  const [row] = await queryRows<{ id: number }>(
    db,
    'INSERT INTO aviation.ingest_run (source, files, fetched_at) VALUES ($1, $2, $3) RETURNING id',
    [run.source, run.files, run.fetchedAt.toISOString()],
  );
  const runId = row!.id;
  await db.query('BEGIN');
  try {
    const result = await load(runId);
    await db.query(
      `UPDATE aviation.ingest_run SET status = 'succeeded', period_end = $2, row_count = $3
       WHERE id = $1`,
      [runId, result.periodEnd, result.rowCount],
    );
    if (run.refreshMetrics) {
      await db.query('REFRESH MATERIALIZED VIEW aviation.airport_year_metrics');
    }
    await db.query('COMMIT');
    return result;
  } catch (error) {
    // If the connection is gone, these fail too. Report the original error.
    await db.query('ROLLBACK').catch(() => {});
    await db
      .query(`UPDATE aviation.ingest_run SET status = 'failed' WHERE id = $1`, [runId])
      .catch(() => {});
    throw error;
  }
}
