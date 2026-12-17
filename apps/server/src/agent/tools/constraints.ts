import { queryRows, type Db } from '../../ingest/db.js';

export interface KnownLimit {
  binding_limit: string;
  note: string;
  source_url: string;
  reviewed_at: string;
}

/** What limits an airport, where it has been researched. It explains a result and never changes a figure. */
export async function knownLimits(
  db: Db,
  codes: readonly string[],
): Promise<Map<string, KnownLimit>> {
  const rows = await queryRows<KnownLimit & { iata: string }>(
    db,
    `SELECT iata, binding_limit, note, source_url, to_char(reviewed_at, 'YYYY-MM-DD') AS reviewed_at
     FROM aviation.capacity_constraint WHERE iata = ANY($1::text[])`,
    [codes],
  );
  return new Map(rows.map(({ iata, ...limit }) => [iata, limit]));
}
