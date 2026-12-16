import { FAA_CODES } from './airport-codes.js';
import { type Db, insertRows, type LoadResult, queryRows } from './db.js';
import { zipEntry } from './files.js';
import { count } from './t100.js';

type SheetRow = Record<string, string>;

export interface TafData {
  airports: SheetRow[];
  enplanements: SheetRow[];
  operations: SheetRow[];
}

const ENPLANEMENT_COLUMNS = ['aac', 'aat', 'commuter', 'us_flag', 'frgn_flag'];
// Overflights (tot_overs) never use the airport, so they are left out.
const OPERATION_COLUMNS = ['itn_ac', 'itn_at', 'itn_ga', 'itn_mil', 'loc_ga', 'loc_mil'];
/** T-100 labels every Pacific territory "TT". */
const PACIFIC_TERRITORIES = ['AS', 'GU', 'MP'];

export async function readTaf(zipPath: string): Promise<TafData> {
  const sheet = async (name: string) => {
    const workbook = await zipEntry(zipPath, name);
    return parseSheet((await zipEntry(workbook, 'xl/worksheets/sheet1.xml')).toString('utf8'));
  };
  return {
    airports: await sheet('Airports.xlsx'),
    enplanements: await sheet('Enplanements.xlsx'),
    operations: await sheet('AirportsOperations.xlsx'),
  };
}

/** Reads the simple sheets the FAA publishes: inline text, no shared strings, header in row 1. */
export function parseSheet(xml: string): SheetRow[] {
  const rows: SheetRow[] = [];
  let header: Map<string, string> | undefined;
  for (const [, body] of xml.matchAll(/<(?:\w+:)?row\b[^>]*>(.*?)<\/(?:\w+:)?row>/gs)) {
    const cells = new Map<string, string>();
    for (const [, column, attributes, content] of body!.matchAll(
      /<(?:\w+:)?c r="([A-Z]+)\d+"([^>]*?)(?:\/>|>(.*?)<\/(?:\w+:)?c>)/gs,
    )) {
      if (attributes!.includes('t="s"')) throw new Error('TAF: shared strings are not supported');
      const text = /<(?:\w+:)?[tv]\b[^>]*>([^<]*)</.exec(content ?? '')?.[1] ?? '';
      cells.set(column!, unescapeXml(text).trim());
    }
    if (!header) {
      header = new Map([...cells].map(([column, name]) => [column, name.toLowerCase()]));
      continue;
    }
    const row: SheetRow = {};
    for (const [column, name] of header) row[name] = cells.get(column) ?? '';
    rows.push(row);
  }
  return rows;
}

function unescapeXml(text: string): string {
  return text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
}

/** Replaces the forecast with this edition, for airports that appear in T-100. */
export async function loadTaf(db: Db, runId: number, data: TafData): Promise<LoadResult> {
  const faaAirports = new Map(data.airports.map((row) => [row.locid!, row]));
  const airports = await queryRows<{ iata: string; state: string }>(
    db,
    'SELECT iata, state FROM aviation.airport WHERE state IS NOT NULL ORDER BY iata',
  );

  const iataByFaa = new Map<string, string>();
  for (const { iata } of airports) {
    const faa = FAA_CODES[iata];
    if (faa && faaAirports.has(faa)) iataByFaa.set(faa, iata);
  }
  for (const { iata, state } of airports) {
    const match = faaAirports.get(iata);
    if (FAA_CODES[iata] || !match || iataByFaa.has(iata)) continue;
    // The same code can mean a different airport in each source.
    const sameState =
      match.state === state || (state === 'TT' && PACIFIC_TERRITORIES.includes(match.state!));
    if (sameState) iataByFaa.set(iata, iata);
  }
  if (iataByFaa.size === 0) throw new Error('TAF: no known airports. Load T-100 first.');

  await db.query('UPDATE aviation.airport SET faa_code = NULL');
  await db.query(
    `UPDATE aviation.airport a SET faa_code = v.faa, name = v.name
     FROM unnest($1::text[], $2::text[], $3::text[]) AS v(iata, faa, name) WHERE a.iata = v.iata`,
    [
      [...iataByFaa.values()],
      [...iataByFaa.keys()],
      [...iataByFaa.keys()].map((faa) => airportName(faaAirports.get(faa)!)),
    ],
  );

  const operations = new Map(
    data.operations
      .filter((row) => iataByFaa.has(row.locid!))
      .map((row) => [`${row.locid}|${row.ayear}`, sum(row, OPERATION_COLUMNS)]),
  );
  const rows: unknown[][] = [];
  let lastActualYear = 0;
  for (const row of data.enplanements) {
    const iata = iataByFaa.get(row.locid!);
    // Operations start in 1990, enplanements in 1976. Keep the years that have both.
    const ops = operations.get(`${row.locid}|${row.ayear}`);
    if (!iata || ops === undefined) continue;
    if (row.scenario !== '0' && row.scenario !== '1') {
      throw new Error(`TAF: unknown scenario "${row.scenario}"`);
    }
    const year = count(row.ayear);
    const isForecast = row.scenario === '1';
    if (!isForecast) lastActualYear = Math.max(lastActualYear, year);
    rows.push([iata, year, sum(row, ENPLANEMENT_COLUMNS), ops, isForecast, runId]);
  }
  if (lastActualYear === 0) throw new Error('TAF: no actual years found');

  await db.query('DELETE FROM aviation.demand_year');
  await insertRows(
    db,
    'aviation.demand_year',
    {
      iata: 'text',
      fiscal_year: 'smallint',
      enplanements: 'integer',
      operations: 'integer',
      is_forecast: 'boolean',
      ingest_run_id: 'integer',
    },
    rows,
  );
  // Fiscal years end in September.
  return { periodEnd: `${lastActualYear}-09-30`, rowCount: rows.length };
}

function sum(row: SheetRow, columns: string[]): number {
  return columns.reduce((total, column) => total + count(row[column]), 0);
}

/** For example "John F Kennedy International (New York, NY)". */
function airportName(row: SheetRow): string {
  const name = row.aport_name!;
  return `${/[a-z]/.test(name) ? name : titleCase(name)} (${titleCase(row.city!)}, ${row.state})`;
}

function titleCase(text: string): string {
  return text.toLowerCase().replace(/(^|[^a-z'])[a-z]/g, (match) => match.toUpperCase());
}
