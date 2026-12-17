import { storedCode } from './airport-codes.js';
import { type Db, insertRows, type LoadResult, queryRows } from './db.js';
import { firstDay, lastDay } from './releases.js';

/** Column positions. One line is one scheduled flight of a reporting carrier. */
const COL = {
  origin: 6,
  dest: 7,
  date: 8,
  departureDelay: 20, // minutes at the gate, negative when early
  arrivalDelay: 21, // minutes, negative when early
  cancellationCode: 29,
  firstCause: 30, // carrier, weather, NAS, security, late aircraft: minutes each
  diversions: 38,
} as const;
const COLUMN_COUNT = 71;
const CAUSES = 5;
const LATE_MINUTES = 15;

export interface AirportDelays {
  arrivals: number;
  late: number;
  /** Late arrivals by cause. A flight with several causes is split by their minutes. */
  causes: number[];
  departures: number;
  departuresLate: number;
  /** Early departures count as 0. */
  departureDelayMinutes: number;
}

/**
 * Arrivals by destination and departures by origin. Cancelled flights are left out. A diverted
 * flight departed but never arrived at its destination, so it only counts as a departure.
 */
export async function parseOnTime(
  lines: AsyncIterable<string>,
  month: string,
): Promise<Map<string, AirportDelays>> {
  const airports = new Map<string, AirportDelays>();
  const totals = (stored: string): AirportDelays => {
    const code = storedCode(stored);
    let airport = airports.get(code);
    if (!airport) {
      airport = {
        arrivals: 0,
        late: 0,
        causes: new Array<number>(CAUSES).fill(0),
        departures: 0,
        departuresLate: 0,
        departureDelayMinutes: 0,
      };
      airports.set(code, airport);
    }
    return airport;
  };
  for await (const line of lines) {
    if (!line) continue;
    const f = line.split('|');
    if (f.length !== COLUMN_COUNT) {
      throw new Error(`On-time: expected ${COLUMN_COUNT} columns, got ${f.length}: ${line}`);
    }
    if (!f[COL.date]!.startsWith(month)) {
      throw new Error(`On-time: date ${f[COL.date]} is outside ${month}`);
    }
    if (f[COL.cancellationCode]) continue;

    const departureDelay = Number(f[COL.departureDelay] || NaN);
    if (Number.isNaN(departureDelay)) throw new Error(`On-time: no departure delay: ${line}`);
    const origin = totals(f[COL.origin]!);
    origin.departures += 1;
    origin.departureDelayMinutes += Math.max(departureDelay, 0);
    if (departureDelay >= LATE_MINUTES) origin.departuresLate += 1;
    if (f[COL.diversions] !== '0') continue;

    const airport = totals(f[COL.dest]!);
    airport.arrivals += 1;

    const delay = Number(f[COL.arrivalDelay] || NaN);
    if (Number.isNaN(delay)) throw new Error(`On-time: no arrival delay: ${line}`);
    if (delay < LATE_MINUTES) continue;
    airport.late += 1;
    const minutes = f.slice(COL.firstCause, COL.firstCause + CAUSES).map(Number);
    const total = minutes.reduce((sum, value) => sum + value, 0);
    if (total > 0) minutes.forEach((value, i) => (airport.causes[i]! += value / total));
  }
  return airports;
}

export async function loadOnTime(
  db: Db,
  runId: number,
  month: string,
  delays: Map<string, AirportDelays>,
): Promise<LoadResult> {
  const known = new Set(
    (await queryRows<{ iata: string }>(db, 'SELECT iata FROM aviation.airport')).map((r) => r.iata),
  );
  const unknown = [...delays.keys()].filter((code) => !known.has(code));
  if (unknown.length > 0) {
    console.warn(`  skipped airports that are not in T-100: ${unknown.join(', ')}`);
  }
  const rows = [...delays]
    .filter(([code]) => known.has(code))
    .map(([code, d]) => [
      code,
      firstDay(month),
      d.arrivals,
      d.late,
      ...d.causes.map((cause) => cause.toFixed(2)),
      d.departures,
      d.departuresLate,
      d.departureDelayMinutes,
      runId,
    ]);
  if (rows.length === 0) throw new Error('On-time: no known airports. Load T-100 first.');

  await db.query('DELETE FROM aviation.delay_month WHERE month = $1::date', [firstDay(month)]);
  await insertRows(
    db,
    'aviation.delay_month',
    {
      iata: 'text',
      month: 'date',
      arrivals: 'integer',
      arrivals_late_15: 'integer',
      late_carrier: 'numeric',
      late_weather: 'numeric',
      late_nas: 'numeric',
      late_security: 'numeric',
      late_aircraft: 'numeric',
      departures: 'integer',
      departures_late_15: 'integer',
      departure_delay_minutes: 'bigint',
      ingest_run_id: 'integer',
    },
    rows,
  );
  return { periodEnd: lastDay(month), rowCount: rows.length };
}
