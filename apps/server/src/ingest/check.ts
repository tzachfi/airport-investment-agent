import { z } from 'zod';
import { storedCode } from './airport-codes.js';
import { type Db, queryRows } from './db.js';

/** BTS open data: T-100 totals per origin airport and month. Often a month behind the files. */
const API = 'https://data.bts.gov/resource/r495-tyji.json';
const TIMEOUT_MS = 60_000;
/** About 4 times the rows that 12 months have now. */
const MAX_ROWS = 50_000;

const MAX_DIFFERENCE = 0.02;
/** Small airports differ by large percentages after tiny revisions. */
const MIN_PASSENGERS = 10_000;

const apiRows = z
  .array(
    z.object({
      origin_airport_code: z.string(),
      reporting_month: z.string().regex(/^\d{4}-\d{2}-01/),
      total_passengers: z.coerce.number().int().nonnegative(),
    }),
  )
  // Reaching the limit would mean that rows were cut off.
  .max(MAX_ROWS - 1);

export interface AirportMonth {
  iata: string;
  /** First day, as YYYY-MM-DD. */
  month: string;
  passengers: number;
}

export interface Check {
  months: string[];
  airports: number;
  differences: { iata: string; ours: number; bts: number }[];
}

export async function fetchBtsTotals(months: string[]): Promise<AirportMonth[]> {
  const url = new URL(API);
  url.searchParams.set('$select', 'origin_airport_code,reporting_month,total_passengers');
  url.searchParams.set(
    '$where',
    `reporting_month in (${months.map((month) => `'${month}T00:00:00.000'`).join(',')})`,
  );
  url.searchParams.set('$limit', String(MAX_ROWS));
  const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${API}`);
  return parseBtsTotals(await response.json());
}

export function parseBtsTotals(json: unknown): AirportMonth[] {
  return apiRows.parse(json).map((row) => ({
    iata: storedCode(row.origin_airport_code),
    month: row.reporting_month.slice(0, 10),
    passengers: row.total_passengers,
  }));
}

/** Compares passengers per airport with BTS, over the months of our newest 12 that BTS has too. */
export async function checkT100(
  db: Db,
  fetchTotals: (months: string[]) => Promise<AirportMonth[]> = fetchBtsTotals,
): Promise<Check | undefined> {
  const newest = await queryRows<{ month: string }>(
    db,
    `SELECT DISTINCT month::text AS month FROM aviation.segment_month ORDER BY month DESC LIMIT 12`,
  );
  if (newest.length === 0) return undefined;

  const bts = await fetchTotals(newest.map((row) => row.month));
  const months = [...new Set(bts.map((row) => row.month))].sort();
  if (months.length === 0) throw new Error('BTS open data has none of the newest 12 months');
  const ours = await queryRows<{ iata: string; passengers: number }>(
    db,
    `SELECT s.origin AS iata, sum(s.passengers) AS passengers
     FROM aviation.segment_month s
     JOIN aviation.airport a ON a.iata = s.origin AND a.country = 'United States'
     WHERE s.month = ANY($1::date[]) GROUP BY s.origin`,
    [months],
  );

  // An airport that only one side has counts as 0 on the other.
  const totals = new Map<string, { ours: number; bts: number }>();
  const total = (iata: string) => {
    if (!totals.has(iata)) totals.set(iata, { ours: 0, bts: 0 });
    return totals.get(iata)!;
  };
  for (const row of ours) total(row.iata).ours += row.passengers;
  for (const row of bts) total(row.iata).bts += row.passengers;

  const compared = [...totals]
    .map(([iata, t]) => ({ iata, ...t }))
    .filter((t) => Math.max(t.ours, t.bts) > MIN_PASSENGERS);
  return {
    months,
    airports: compared.length,
    differences: compared
      .filter((t) => Math.abs(t.ours - t.bts) > MAX_DIFFERENCE * t.bts)
      .sort((a, b) => Math.abs(b.ours - b.bts) - Math.abs(a.ours - a.bts)),
  };
}
