import { readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite, types } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../db/migrate.js';
import { checkT100, parseBtsTotals } from '../ingest/check.js';
import { loadConstraints } from '../ingest/constraints.js';
import { recordRun, type Source } from '../ingest/db.js';
import { zipLinks } from '../ingest/files.js';
import { loadOnTime, parseOnTime } from '../ingest/on-time.js';
import {
  groupReleases,
  lastDay,
  monthsBetween,
  parseOnTime as parseOnTimeName,
  parseT100 as parseT100Name,
  type Period,
  selectOnTimeMonths,
  selectT100Periods,
} from '../ingest/releases.js';
import { loadT100, parseT100, type T100Data } from '../ingest/t100.js';
import { loadTaf, parseSheet } from '../ingest/taf.js';

const endingIn = (end: string): Period => {
  const year = Number(end.slice(0, 4));
  return end.endsWith('12')
    ? { start: `${year}01`, end }
    : { start: `${year - 1}${String(Number(end.slice(4)) + 1).padStart(2, '0')}`, end };
};

describe('choosing release files', () => {
  it('uses the newest file, then December files back to the start of 5-year growth', () => {
    const ends = ['202609', '202608', '202512', '202511', '202412', '202312', '202212', '202112', '202012', '201912'];
    const { periods, missing } = selectT100Periods(ends.map(endingIn));
    expect(periods.map((p) => p.end)).toEqual([
      '202609', '202512', '202412', '202312', '202212', '202112', '202012',
    ]);
    expect(missing).toEqual([]);
  });

  it('uses other files when December is missing, and reports gaps', () => {
    const { periods, missing } = selectT100Periods(['202606', '202506'].map(endingIn));
    expect(periods.map((p) => p.end)).toEqual(['202606', '202506']);
    expect(missing).toEqual(monthsBetween('202001', '202406'));
  });

  it('loads on-time months from the last complete year', () => {
    expect(selectOnTimeMonths(['202412', '202501', '202601', '202602'])).toMatchObject({
      months: ['202602', '202601', '202501'],
    });
  });

  it('prefers the newest release of the same period', () => {
    const names = [
      'ONTIME.TD.202501.REL01.06FEB2025.zip',
      'ONTIME.TD.202501.REL03.17MAR2025.zip',
      'ONTIME.TD.202501.REL02.10MAR2025.zip',
    ];
    const groups = groupReleases(names.map((name) => parseOnTimeName(name)!));
    expect(groups.get('202501')![0]!.name).toBe(names[1]);
    expect(parseT100Name('DB28SEG.DD.WAC.202501.202512.REL01.03MAR2026 (1).zip')).toBeUndefined();
  });

  it('knows the last day of a month', () => {
    expect(['202402', '202512'].map(lastDay)).toEqual(['2024-02-29', '2025-12-31']);
  });

  it('finds zip links on a page', () => {
    const links = zipLinks('<a href="/files/A.zip">x</a> <a href="/b.pdf">y</a>', 'https://x.test/p');
    expect([...links]).toEqual([['A.zip', 'https://x.test/files/A.zip']]);
  });
});

describe('loading', () => {
  let db: PGlite;
  const PERIOD = endingIn('202512');

  beforeEach(async () => {
    db = new PGlite({ parsers: { [types.NUMERIC]: Number, [types.INT8]: Number } });
    await migrate(db);
  }, 60_000);
  afterEach(() => db.close());

  async function* lines(values: string[]): AsyncGenerator<string> {
    yield* values;
  }

  const places: Record<string, string> = {
    LAX: 'LAX|32575|91|Los Angeles, CA',
    SNA: 'SNA|32575|91|Santa Ana, CA',
    PBI: 'PBI|34027|33|West Palm Beach/Palm Beach, FL',
    DJT: 'DJT|34027|33|West Palm Beach/Palm Beach, FL',
    AZA: 'AZA|30466|81|Phoenix, AZ',
    NRT: 'NRT|33000|736|Tokyo, Japan',
    XXL: 'XXL|39999|91|NULL',
    BON: 'BON|33002|210|Kralendijk, Bonaire, Sint Eustatius, and Saba',
    DOH: 'DOH|33001|664|Doha, Qatar',
    DOH_UNNAMED: 'DOH|33001|664|NULL',
  };

  function segment(month: string, origin: string, dest: string, passengers: number): string {
    const date = `${month.slice(0, 4)}|${month.slice(4)}`;
    return `${date}|${places[origin]}|${places[dest]}|AA|01234|3|300|F|6|612|1|2|3|0|200|${passengers}|0|0|0|0|10|`;
  }

  const run = (source: Source, load: Parameters<typeof recordRun>[2]) =>
    recordRun(db, { source, files: ['f'], fetchedAt: new Date(), refreshMetrics: true }, load);

  async function loadSegments(period: Period, values: string[]) {
    const data: T100Data = { airports: new Map(), segments: new Map() };
    // Every month must be present, so fill them with a small route.
    const filler = monthsBetween(period.start, period.end).map((m) => segment(m, 'SNA', 'LAX', 1));
    await parseT100(lines([...filler, ...values]), data);
    return run('bts_t100_segment', (id) => loadT100(db, id, period, data));
  }

  const rows = async (sql: string) => (await db.query(sql)).rows;

  it('sums T-100 rows with the same key and describes airports', async () => {
    const result = await loadSegments(PERIOD, [
      segment('202501', 'LAX', 'NRT', 100),
      segment('202501', 'LAX', 'NRT', 50),
      segment('202501', 'XXL', 'DJT', 5),
    ]);
    expect(result).toEqual({ periodEnd: '2025-12-31', rowCount: 14 });
    expect(
      await rows(`SELECT departures_scheduled, departures_performed, seats, passengers
                  FROM aviation.segment_month WHERE dest = 'NRT'`),
    ).toEqual([{ departures_scheduled: 6, departures_performed: 4, seats: 400, passengers: 150 }]);
    expect(
      await rows('SELECT iata, name, country, state, metro_area FROM aviation.airport ORDER BY iata'),
    ).toEqual([
      { iata: 'LAX', name: 'Los Angeles, CA', country: 'United States', state: 'CA', metro_area: 'Los Angeles, CA' },
      { iata: 'NRT', name: 'Tokyo, Japan', country: 'Japan', state: null, metro_area: null },
      // Stored under its older code.
      { iata: 'PBI', name: 'West Palm Beach/Palm Beach, FL', country: 'United States', state: 'FL', metro_area: 'West Palm Beach/Palm Beach, FL' },
      { iata: 'SNA', name: 'Santa Ana, CA', country: 'United States', state: 'CA', metro_area: 'Los Angeles, CA' },
      // BTS had no name, so the state comes from the area code.
      { iata: 'XXL', name: 'XXL, CA', country: 'United States', state: 'CA', metro_area: null },
    ]);
  });

  it('lets an older file fill only the months a newer one does not cover', async () => {
    await loadSegments(endingIn('202606'), [segment('202507', 'LAX', 'SNA', 20)]);
    await loadSegments(PERIOD, [
      segment('202506', 'LAX', 'SNA', 10),
      segment('202507', 'LAX', 'SNA', 99),
    ]);
    expect(
      await rows(`SELECT month::text, passengers FROM aviation.segment_month
                  WHERE origin = 'LAX' ORDER BY month`),
    ).toEqual([
      { month: '2025-06-01', passengers: 10 },
      { month: '2025-07-01', passengers: 20 },
    ]);
  });

  it('handles country names that contain commas', async () => {
    await loadSegments(PERIOD, [segment('202501', 'LAX', 'BON', 1)]);
    expect(await rows(`SELECT country FROM aviation.airport WHERE iata = 'BON'`)).toEqual([
      { country: 'Bonaire, Sint Eustatius, and Saba' },
    ]);
  });

  it('keeps what it knows about an airport when an older file has no name for it', async () => {
    await loadSegments(endingIn('202606'), [segment('202601', 'LAX', 'DOH', 20)]);
    await loadSegments(PERIOD, [segment('202501', 'LAX', 'DOH_UNNAMED', 10)]);
    expect(
      await rows(`SELECT name, country FROM aviation.airport WHERE iata = 'DOH'`),
    ).toEqual([{ name: 'Doha, Qatar', country: 'Qatar' }]);
  });

  it('removes rows that a newer release no longer has', async () => {
    await loadSegments(PERIOD, [segment('202501', 'LAX', 'NRT', 100)]);
    await loadSegments(PERIOD, []);
    expect(await rows(`SELECT 1 FROM aviation.segment_month WHERE dest = 'NRT'`)).toEqual([]);
  });

  it('reports airports that differ from BTS open data by more than 2%', async () => {
    await loadSegments(PERIOD, [
      segment('202510', 'LAX', 'SNA', 100_000),
      segment('202511', 'PBI', 'LAX', 100_000),
      segment('202511', 'XXL', 'LAX', 100_000),
      segment('202511', 'AZA', 'LAX', 9_000), // too small to compare
      segment('202511', 'NRT', 'LAX', 100_000), // foreign airports are not in the API
      segment('202512', 'LAX', 'SNA', 100_000), // the API does not have this month yet
    ]);
    const bts = (code: string, month: string, passengers: string) => ({
      origin_airport_code: code,
      reporting_month: `${month}-01T00:00:00.000`,
      total_passengers: passengers,
    });
    let asked: string[] = [];
    const check = await checkT100(db, async (months) => {
      asked = months;
      return parseBtsTotals([
        bts('LAX', '2025-10', '101900'),
        bts('DJT', '2025-11', '103000'),
        bts('HNL', '2025-11', '50000'),
      ]);
    });
    expect(asked).toHaveLength(12);
    expect(check).toEqual({
      months: ['2025-10-01', '2025-11-01'],
      airports: 4,
      differences: [
        { iata: 'XXL', ours: 100_000, bts: 0 },
        { iata: 'HNL', ours: 0, bts: 50_000 },
        { iata: 'PBI', ours: 100_000, bts: 103_000 },
      ],
    });
  });

  it('does not treat missing or unknown BTS open data as a match', async () => {
    expect(await checkT100(db, async () => [])).toBeUndefined(); // nothing loaded
    await loadSegments(PERIOD, []);
    await expect(checkT100(db, async () => [])).rejects.toThrow(/none of the newest/);
    expect(() => parseBtsTotals([{ origin_airport_code: 'LAX' }])).toThrow();
  });

  it('keeps the previous data when a load fails', async () => {
    await loadSegments(PERIOD, []);
    const failing = run('bts_t100_segment', async () => {
      await db.query('DELETE FROM aviation.segment_month');
      throw new Error('broken file');
    });
    await expect(failing).rejects.toThrow('broken file');
    expect(await rows('SELECT count(*) AS n FROM aviation.segment_month')).toEqual([{ n: 12 }]);
    expect(await rows('SELECT status FROM aviation.ingest_run ORDER BY id')).toEqual([
      { status: 'succeeded' },
      { status: 'failed' },
    ]);
  });

  it('rejects files with another layout or missing months', async () => {
    const empty = (): T100Data => ({ airports: new Map(), segments: new Map() });
    await expect(parseT100(lines(['2025|01|LAX']), empty())).rejects.toThrow(/expected 29 columns/);
    const data = empty();
    await parseT100(lines([segment('202501', 'LAX', 'SNA', 1)]), data);
    await expect(
      run('bts_t100_segment', (id) => loadT100(db, id, PERIOD, data)),
    ).rejects.toThrow(/expected months/);
  });

  function flight(dest: string, delay: number, extra: Record<number, string> = {}): string {
    const f = new Array<string>(71).fill('0');
    Object.assign(f, { 6: 'SNA', 7: dest, 8: '20250103', 21: String(delay), 29: '' }, extra);
    return f.join('|');
  }

  it('counts late arrivals and splits them by cause', async () => {
    await loadSegments(PERIOD, []);
    const delays = await parseOnTime(
      lines([
        flight('LAX', -5),
        flight('LAX', 14),
        flight('LAX', 15, { 30: '15' }),
        flight('LAX', 40, { 30: '10', 32: '30' }),
        flight('LAX', 0, { 29: 'B' }), // cancelled
        flight('LAX', 0, { 38: '1' }), // diverted
      ]),
      '202501',
    );
    await run('bts_on_time', (id) => loadOnTime(db, id, '202501', delays));
    expect(
      await rows(`SELECT arrivals, arrivals_late_15, late_carrier, late_nas, late_weather
                  FROM aviation.delay_month WHERE iata = 'LAX'`),
    ).toEqual([
      { arrivals: 4, arrivals_late_15: 2, late_carrier: 1.25, late_nas: 0.75, late_weather: 0 },
    ]);
  });

  it('counts departure delays by origin', async () => {
    await loadSegments(PERIOD, []);
    const delays = await parseOnTime(
      lines([
        flight('LAX', 0, { 20: '-10' }), // early counts as 0
        flight('LAX', 0, { 20: '14' }),
        flight('LAX', 0, { 20: '15' }),
        flight('LAX', 0, { 20: '31', 38: '1' }), // diverted, but it did depart
        flight('LAX', 0, { 20: '', 29: 'B' }), // cancelled
      ]),
      '202501',
    );
    await run('bts_on_time', (id) => loadOnTime(db, id, '202501', delays));
    expect(
      await rows(`SELECT iata, arrivals, departures, departures_late_15, departure_delay_minutes
                  FROM aviation.delay_month ORDER BY iata`),
    ).toEqual([
      { iata: 'LAX', arrivals: 3, departures: 0, departures_late_15: 0, departure_delay_minutes: 0 },
      { iata: 'SNA', arrivals: 0, departures: 4, departures_late_15: 2, departure_delay_minutes: 60 },
    ]);
    await expect(parseOnTime(lines([flight('LAX', 0, { 20: '' })]), '202501')).rejects.toThrow(
      /no departure delay/,
    );
  });

  it('loads what limits each airport, and keeps the old rows if the file is wrong', async () => {
    await loadSegments(PERIOD, []);
    const file = path.join(tmpdir(), `constraints-${process.pid}.json`);
    const lax = {
      iata: 'LAX', binding_limit: 'runway', note: 'n', source_url: 'https://x.test', reviewed_at: '2026-01-05',
    };
    const load = async (value: unknown) => {
      await writeFile(file, JSON.stringify(value));
      return loadConstraints(db, file);
    };
    try {
      expect(await load([lax, { ...lax, iata: 'SNA' }])).toBe(2);
      expect(await load([lax])).toBe(1);
      await expect(load([{ ...lax, iata: 'ZZZ' }])).rejects.toThrow(/ZZZ/);
      await expect(load([lax, lax])).rejects.toThrow(/twice/);
      await expect(load([{ ...lax, binding_limit: 'parking' }])).rejects.toThrow();
      await expect(load([{ ...lax, source_url: '' }])).rejects.toThrow();
      expect(await rows('SELECT iata FROM aviation.capacity_constraint')).toEqual([{ iata: 'LAX' }]);
    } finally {
      await rm(file, { force: true });
    }
  });

  it('accepts the real file of limits', async () => {
    const file = fileURLToPath(new URL('../../db/capacity-constraints.json', import.meta.url));
    const codes = JSON.parse(await readFile(file, 'utf8')).map(({ iata }: any) => iata);
    for (const code of codes) {
      await db.query(
        `INSERT INTO aviation.airport (iata, name, country, state) VALUES ($1, $1, 'United States', 'CA')`,
        [code],
      );
    }
    expect(await loadConstraints(db, file)).toBe(codes.length);
  });

  it('loads the FAA forecast for T-100 airports, across different codes', async () => {
    await loadSegments(PERIOD, [segment('202501', 'AZA', 'LAX', 1)]);
    const airport = (locid: string, name: string, city: string, state: string) => ({
      locid, aport_name: name, city, state,
    });
    const year = (locid: string, ayear: string, scenario: string) => ({
      enplanements: { locid, ayear, scenario, aac: '1', aat: '2', commuter: '3', us_flag: '4', frgn_flag: '5' },
      operations: {
        locid, ayear, scenario, itn_ac: '1', itn_at: '1', itn_ga: '1', itn_mil: '1', loc_ga: '1', loc_mil: '1', tot_overs: '99',
      },
    });
    const years = [
      year('LAX', '2024', '0'),
      year('LAX', '2025', '1'),
      year('IWA', '2024', '0'),
      year('00F', '2024', '0'), // not in T-100
      year('SNA', '2024', '0'), // same code, other state
    ];
    const result = await run('faa_taf', (id) =>
      loadTaf(db, id, {
        airports: [
          airport('LAX', 'Los Angeles International', 'LOS ANGELES', 'CA'),
          airport('IWA', 'MESA GATEWAY', 'PHOENIX', 'AZ'),
          airport('00F', 'BROADUS', 'BROADUS', 'MT'),
          airport('SNA', 'ELSEWHERE', 'ELSEWHERE', 'TX'),
        ],
        enplanements: years.map((y) => y.enplanements),
        operations: years.map((y) => y.operations),
      }),
    );
    expect(result).toEqual({ periodEnd: '2024-09-30', rowCount: 3 });
    expect(
      await rows(`SELECT iata, fiscal_year, enplanements, operations, is_forecast
                  FROM aviation.demand_year ORDER BY iata, fiscal_year`),
    ).toEqual([
      { iata: 'AZA', fiscal_year: 2024, enplanements: 15, operations: 6, is_forecast: false },
      { iata: 'LAX', fiscal_year: 2024, enplanements: 15, operations: 6, is_forecast: false },
      { iata: 'LAX', fiscal_year: 2025, enplanements: 15, operations: 6, is_forecast: true },
    ]);
    expect(
      await rows(`SELECT iata, faa_code, name FROM aviation.airport WHERE iata <> 'SNA' ORDER BY iata`),
    ).toEqual([
      { iata: 'AZA', faa_code: 'IWA', name: 'Mesa Gateway (Phoenix, AZ)' },
      { iata: 'LAX', faa_code: 'LAX', name: 'Los Angeles International (Los Angeles, CA)' },
    ]);
  });
});

it('reads FAA sheets, including empty cells', () => {
  const cell = (ref: string, text: string) =>
    `<x:c r="${ref}" t="inlineStr"><x:is><x:t>${text}</x:t></x:is></x:c>`;
  const xml = `<x:row r="1">${cell('A1', 'LOCID')}${cell('B1', 'CITY')}${cell('C1', 'N')}</x:row>
    <x:row r="2">${cell('A2', 'A&amp;B ')}<x:c r="B2" /><x:c r="C2" t="n"><x:v>7</x:v></x:c></x:row>`;
  expect(parseSheet(xml)).toEqual([{ locid: 'A&B', city: '', n: '7' }]);
});
