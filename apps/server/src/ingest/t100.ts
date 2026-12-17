import { storedCode } from './airport-codes.js';
import { type Db, insertRows, type LoadResult, queryRows } from './db.js';
import { firstDay, lastDay, monthsBetween, type Period } from './releases.js';

/** Column positions, from the BTS "Data Bank 28 Segment Data" record description. */
const COL = {
  year: 0,
  month: 1,
  origin: 2,
  originCity: 3,
  originArea: 4,
  originName: 5,
  dest: 6,
  destCity: 7,
  destArea: 8,
  destName: 9,
  carrier: 10,
  distance: 13,
  serviceClass: 14,
  aircraftType: 16,
  cabinType: 17,
  performed: 18,
  scheduled: 19,
  seats: 21,
  passengers: 22,
} as const;
const COLUMN_COUNT = 29; // 28 fields, and every line ends with a separator

interface Airport {
  /** Shared by all airports that serve one metro area. */
  cityCode: string;
  /** "Boston, MA" or "Tokyo, Japan". BTS writes "NULL" when it has no name. */
  place: string;
  /** BTS world area code: one per US state or country. */
  area: number;
  passengers: number;
}

interface Segment {
  key: string[];
  month: string;
  scheduled: number;
  performed: number;
  seats: number;
  passengers: number;
  distance: number;
}

export interface T100Data {
  airports: Map<string, Airport>;
  segments: Map<string, Segment>;
}

export function count(value: string | undefined): number {
  if (!value || !/^\d+$/.test(value)) throw new Error(`Expected a whole number, got "${value}"`);
  return Number(value);
}

/** Adds the lines of one file. Rows that share a key are summed. */
export async function parseT100(lines: AsyncIterable<string>, data: T100Data): Promise<void> {
  for await (const line of lines) {
    if (!line) continue;
    const f = line.split('|');
    if (f.length !== COLUMN_COUNT) {
      throw new Error(`T-100: expected ${COLUMN_COUNT} columns, got ${f.length}: ${line}`);
    }
    const passengers = count(f[COL.passengers]);
    const origin = storedCode(f[COL.origin]!);
    const dest = storedCode(f[COL.dest]!);
    addAirport(data, origin, f[COL.originCity]!, f[COL.originArea], f[COL.originName]!, passengers);
    addAirport(data, dest, f[COL.destCity]!, f[COL.destArea], f[COL.destName]!, 0);

    const month = `${f[COL.year]}${f[COL.month]}`;
    const key = [
      origin,
      dest,
      f[COL.carrier]!,
      f[COL.aircraftType]!,
      f[COL.cabinType]!,
      f[COL.serviceClass]!,
    ];
    const id = `${month}|${key.join('|')}`;
    let segment = data.segments.get(id);
    if (!segment) {
      segment = {
        key,
        month,
        scheduled: 0,
        performed: 0,
        seats: 0,
        passengers: 0,
        distance: count(f[COL.distance]),
      };
      data.segments.set(id, segment);
    }
    segment.scheduled += count(f[COL.scheduled]);
    segment.performed += count(f[COL.performed]);
    segment.seats += count(f[COL.seats]);
    segment.passengers += passengers;
  }
}

function addAirport(
  data: T100Data,
  code: string,
  cityCode: string,
  worldArea: string | undefined,
  place: string,
  passengers: number,
): void {
  const airport = data.airports.get(code);
  if (airport) airport.passengers += passengers;
  else data.airports.set(code, { cityCode, place, area: count(worldArea), passengers });
}

/** Loads one 12-month period, except months that a newer period already provided. */
export async function loadT100(
  db: Db,
  runId: number,
  period: Period,
  data: T100Data,
): Promise<LoadResult> {
  const periodEnd = lastDay(period.end);
  const expected = monthsBetween(period.start, period.end);
  const found = new Set([...data.segments.values()].map((s) => s.month));
  if (found.size !== expected.length || !expected.every((month) => found.has(month))) {
    throw new Error(
      `T-100: expected months ${period.start} to ${period.end}, found ${[...found].sort().join(', ')}`,
    );
  }

  const newer = await queryRows<{ month: string }>(
    db,
    `SELECT DISTINCT to_char(s.month, 'YYYYMM') AS month
     FROM aviation.segment_month s JOIN aviation.ingest_run r ON r.id = s.ingest_run_id
     WHERE r.period_end > $1 AND s.month = ANY($2::date[])`,
    [periodEnd, expected.map(firstDay)],
  );
  const taken = new Set(newer.map((row) => row.month));
  const months = expected.filter((month) => !taken.has(month));

  // Older files must not overwrite what a newer one said about an airport.
  const [latest] = await queryRows<{ is_newest: boolean }>(
    db,
    `SELECT NOT EXISTS (SELECT 1 FROM aviation.ingest_run
       WHERE source = 'bts_t100_segment' AND status = 'succeeded' AND period_end > $1) AS is_newest`,
    [periodEnd],
  );
  await saveAirports(db, data.airports, latest!.is_newest);

  // Replacing whole months also removes rows that BTS has withdrawn.
  await db.query('DELETE FROM aviation.segment_month WHERE month = ANY($1::date[])', [
    months.map(firstDay),
  ]);
  const rows: unknown[][] = [];
  for (const s of data.segments.values()) {
    if (taken.has(s.month)) continue;
    rows.push([
      ...s.key,
      firstDay(s.month),
      s.scheduled,
      s.performed,
      s.seats,
      s.passengers,
      s.distance,
      runId,
    ]);
  }
  await insertRows(
    db,
    'aviation.segment_month',
    {
      origin: 'text',
      dest: 'text',
      carrier: 'text',
      aircraft_type: 'text',
      cabin_type: 'smallint',
      service_class: 'text',
      month: 'date',
      departures_scheduled: 'integer',
      departures_performed: 'integer',
      seats: 'integer',
      passengers: 'integer',
      distance_miles: 'integer',
      ingest_run_id: 'integer',
    },
    rows,
  );
  return { periodEnd, rowCount: rows.length };
}

/** The state or country: all that follows the first comma, as in "Saba, Bonaire, Sint Eustatius, and Saba". */
function suffix(place: string): string | undefined {
  const comma = place.indexOf(', ');
  return comma === -1 ? undefined : place.slice(comma + 2);
}

async function saveAirports(
  db: Db,
  airports: T100Data['airports'],
  updateExisting: boolean,
): Promise<void> {
  // Name each metro area after the city of its busiest airport.
  const busiest = new Map<string, Airport>();
  // Fills the gap for airports without a place name.
  const suffixByArea = new Map<number, string>();
  for (const airport of airports.values()) {
    const known = suffix(airport.place);
    if (!known) continue;
    suffixByArea.set(airport.area, known);
    const current = busiest.get(airport.cityCode);
    if (!current || airport.passengers > current.passengers) busiest.set(airport.cityCode, airport);
  }

  const existing = new Set(
    (await queryRows<{ iata: string }>(db, 'SELECT iata FROM aviation.airport')).map((r) => r.iata),
  );
  const rows: unknown[][] = [];
  for (const [code, airport] of airports) {
    // Without a place name there is nothing to add to an airport we already have.
    if (!suffix(airport.place) && existing.has(code)) continue;
    const region = suffix(airport.place) ?? suffixByArea.get(airport.area);
    if (!region) throw new Error(`T-100: no state or country for airport ${code}`);
    // World area codes below 100 are US states and territories.
    const isUs = airport.area < 100;
    rows.push([
      code,
      suffix(airport.place) ? airport.place : `${code}, ${region}`,
      isUs ? 'United States' : region,
      isUs ? region : null,
      isUs ? (busiest.get(airport.cityCode)?.place ?? null) : null,
    ]);
  }
  await insertRows(
    db,
    'aviation.airport',
    { iata: 'text', name: 'text', country: 'text', state: 'text', metro_area: 'text' },
    rows,
    // Keep the name: the FAA load replaces it with a better one.
    updateExisting
      ? `ON CONFLICT (iata) DO UPDATE SET
           country = excluded.country, state = excluded.state, metro_area = excluded.metro_area`
      : 'ON CONFLICT (iata) DO NOTHING',
  );
}
