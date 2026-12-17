import { queryRows, type Db } from '../../ingest/db.js';
import { latestMonths, toDates, type Period } from './period.js';

export const PEER_MINIMUM_PASSENGERS = 1_000_000;

/**
 * The fixed national group that airports are measured against, so a result does not depend on
 * which airports are in the question. `coverage` is the loaded range of the T-100 data.
 */
export async function peerCodes(db: Db, coverage: Period): Promise<string[]> {
  const rows = await queryRows<{ iata: string }>(
    db,
    `SELECT s.origin AS iata
     FROM aviation.segment_month s
     JOIN aviation.airport a ON a.iata = s.origin AND a.country = 'United States'
     WHERE s.month BETWEEN $1::date AND $2::date
     GROUP BY s.origin
     HAVING sum(s.passengers) >= $3
     ORDER BY s.origin COLLATE "C"`,
    [...toDates(latestMonths(coverage)), PEER_MINIMUM_PASSENGERS],
  );
  return rows.map((row) => row.iata);
}

/** Percentage of peers with a lower value, from 0 to 100. Null if there is nothing to compare. */
export function percentile(value: number | null, peers: readonly (number | null)[]): number | null {
  const known = peers.filter((peer) => peer !== null);
  if (value === null || known.length === 0) return null;
  return Math.round((100 * known.filter((peer) => peer < value).length) / known.length);
}
