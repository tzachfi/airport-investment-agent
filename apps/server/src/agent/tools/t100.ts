import { queryRows, type Db } from '../../ingest/db.js';
import type { ToolSource } from '../types.js';

export interface T100Window {
  /** First and last month, as YYYY-MM. */
  period: { from: string; to: string };
  source: ToolSource;
}

/** The latest 12 months of T-100 data, or undefined if none is loaded. */
export async function latestT100Window(db: Db): Promise<T100Window | undefined> {
  const [row] = await queryRows<{ from: string; to: string; fetched_at: string }>(
    db,
    `SELECT to_char(date_trunc('month', period_end) - interval '11 months', 'YYYY-MM') AS "from",
            to_char(period_end, 'YYYY-MM') AS "to",
            to_char(fetched_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS fetched_at
     FROM aviation.ingest_run
     WHERE source = 'bts_t100_segment' AND status = 'succeeded'
     ORDER BY period_end DESC, id DESC
     LIMIT 1`,
  );
  if (!row) return undefined;
  return {
    period: { from: row.from, to: row.to },
    source: { name: 'BTS T-100 Segment', data_through: row.to, fetched_at: row.fetched_at },
  };
}
