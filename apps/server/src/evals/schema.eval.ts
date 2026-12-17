import { readFile } from 'node:fs/promises';
import { PGlite, types } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../db/migrate.js';

/** PostgreSQL inside this process, running the real migration files. */
let db: PGlite;
let firstRun: string[];

interface Segment {
  origin?: string;
  dest?: string;
  month: string;
  cabin?: number;
  departures?: number;
  seats?: number;
  passengers?: number;
  miles?: number;
  serviceClass?: string;
}

async function addSegment(s: Segment): Promise<void> {
  const departures = s.departures ?? 1;
  await db.query(
    `INSERT INTO aviation.segment_month VALUES
       ($1, $2, $3, 'AA', '612', $4, $9, $5, $5, $6, $7, $8, 1)`,
    [
      s.origin ?? 'BOS',
      s.dest ?? 'ANC',
      s.month,
      s.cabin ?? 1,
      departures,
      s.seats ?? 100,
      s.passengers ?? 0,
      s.miles ?? 500,
      s.serviceClass ?? 'F',
    ],
  );
}

async function addDelay(iata: string, month: string, arrivals: number, late: number) {
  await db.query(
    `INSERT INTO aviation.delay_month (iata, month, arrivals, arrivals_late_15, ingest_run_id)
     VALUES ($1, $2, $3, $4, 2)`,
    [iata, month, arrivals, late],
  );
}

async function metrics(iata: string, year: number): Promise<Record<string, number | null>> {
  const { rows } = await db.query<Record<string, number | null>>(
    'SELECT * FROM aviation.airport_year_metrics WHERE iata = $1 AND year = $2',
    [iata, year],
  );
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

const monthsOf = (year: number) =>
  Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, '0')}-01`);

beforeAll(async () => {
  db = new PGlite({ parsers: { [types.NUMERIC]: Number, [types.INT8]: Number } });
  firstRun = await migrate(db);

  // Traffic is complete through June 2025; rows after that must be ignored.
  await db.exec(`
    INSERT INTO aviation.ingest_run (source, status, period_end, row_count) VALUES
      ('bts_t100_segment', 'succeeded', '2025-06-30', 1),
      ('bts_on_time', 'succeeded', '2025-06-30', 1),
      ('bts_t100_segment', 'failed', '2025-12-31', 1);
    INSERT INTO aviation.airport (iata, name, country, state) VALUES
      ('BOS', 'Boston Logan', 'United States', 'MA'),
      ('ANC', 'Anchorage', 'United States', 'AK'),
      ('SJU', 'San Juan', 'United States', 'PR'),
      ('NRT', 'Tokyo Narita', 'Japan', NULL);
  `);

  // BOS passengers per year: 2018 and 2020 = 12,000; 2023 = 24,000; 2025 = 6 months only.
  for (const month of monthsOf(2018)) await addSegment({ month, passengers: 1_000, seats: 2_000 });
  for (const month of monthsOf(2020)) await addSegment({ month, passengers: 1_000, seats: 2_000 });
  for (const month of monthsOf(2023)) await addSegment({ month, passengers: 2_000, seats: 2_500 });
  for (const month of monthsOf(2025)) await addSegment({ month, passengers: 3_000, seats: 4_000 });

  // 2022 has one month. 2023 departures from ANC: 30 long haul, 10 short, plus cargo.
  await addSegment({ month: '2022-01-01', passengers: 500 });
  const anc = { origin: 'ANC', month: '2023-01-01' };
  await addSegment({ ...anc, dest: 'NRT', departures: 30, miles: 3_000, passengers: 90 });
  await addSegment({ ...anc, dest: 'BOS', departures: 10, miles: 2_999, passengers: 30 });
  await addSegment({ ...anc, dest: 'NRT', departures: 500, miles: 3_000, cabin: 2, seats: 0 });
  // A passenger aircraft flying an all-cargo service.
  await addSegment({ ...anc, dest: 'NRT', departures: 70, miles: 3_000, serviceClass: 'P', seats: 0 });
  // SJU has only cargo. NRT is foreign, so it must not get metrics.
  await addSegment({ origin: 'SJU', month: '2023-01-01', cabin: 2, seats: 0 });
  await addSegment({ origin: 'NRT', month: '2023-01-01', passengers: 90 });

  await addDelay('BOS', '2023-01-01', 100, 10);
  await addDelay('BOS', '2023-02-01', 300, 90);

  await db.exec('REFRESH MATERIALIZED VIEW aviation.airport_year_metrics');
}, 60_000);

afterAll(async () => {
  await db?.close();
});

describe('migrations', () => {
  it('apply in order to an empty database, and only once', async () => {
    expect(firstRun).toEqual([
      '001_aviation.sql',
      '002_airport_year_metrics.sql',
      '003_chat.sql',
      '004_real_data_fixes.sql',
      '005_chat_turns.sql',
      '006_departure_delays.sql',
    ]);
    expect(await migrate(db)).toEqual([]);
  });

  it('006 keeps on-time data, and marks it for loading again', async () => {
    const old = new PGlite();
    const apply = async (name: string) =>
      old.exec(await readFile(new URL(`../../db/migrations/${name}`, import.meta.url), 'utf8'));
    for (const name of firstRun.slice(0, 5)) await apply(name);
    await old.exec(`
      INSERT INTO aviation.ingest_run (source, status, period_end, row_count, files) VALUES
        ('bts_on_time', 'succeeded', '2026-06-30', 1, '{a.zip}'),
        ('bts_t100_segment', 'succeeded', '2026-06-30', 1, '{b.zip}');
      INSERT INTO aviation.airport (iata, name, country, state) VALUES ('BOS', 'B', 'United States', 'MA');
      INSERT INTO aviation.delay_month (iata, month, arrivals, arrivals_late_15, ingest_run_id)
        VALUES ('BOS', '2026-06-01', 10, 2, 1);`);
    await apply(firstRun[5]!);

    const runs = await old.query('SELECT source, files FROM aviation.ingest_run ORDER BY id');
    expect(runs.rows).toEqual([
      { source: 'bts_on_time', files: [] },
      { source: 'bts_t100_segment', files: ['b.zip'] },
    ]);
    const delays = await old.query('SELECT arrivals, departures FROM aviation.delay_month');
    expect(delays.rows).toEqual([{ arrivals: 10, departures: null }]);
    await old.close();
  }, 60_000);

  it('005 assigns turns to chats saved before it', async () => {
    const old = new PGlite();
    const apply = async (name: string) =>
      old.exec(await readFile(new URL(`../../db/migrations/${name}`, import.meta.url), 'utf8'));
    await apply('003_chat.sql');
    await old.exec(`
      INSERT INTO chat.chat_session (title) VALUES ('used'), ('empty');
      INSERT INTO chat.chat_message (session_id, seq, role, content)
      SELECT s.id, m.seq, m.role, '{}' FROM chat.chat_session s, (VALUES
        (0, 'user'), (1, 'assistant'), (2, 'user'), (3, 'user'), (4, 'tool'), (5, 'assistant')
      ) AS m (seq, role) WHERE s.title = 'used'`);
    await apply('005_chat_turns.sql');

    const turns = await old.query('SELECT turn FROM chat.chat_message ORDER BY seq');
    expect(turns.rows.map((row) => (row as { turn: number }).turn)).toEqual([0, 0, 2, 3, 3, 3]);
    const sessions = await old.query('SELECT title, next_seq FROM chat.chat_session ORDER BY title');
    expect(sessions.rows).toEqual([
      { title: 'empty', next_seq: 0 },
      { title: 'used', next_seq: 6 },
    ]);
    await old.close();
  }, 60_000);
});

describe('airport', () => {
  it('computes region from state', async () => {
    const { rows } = await db.query('SELECT iata, region FROM aviation.airport ORDER BY iata');
    expect(rows).toEqual([
      { iata: 'ANC', region: 'Pacific' },
      { iata: 'BOS', region: 'New England' },
      { iata: 'NRT', region: null },
      { iata: 'SJU', region: 'US Territories' },
    ]);
  });

  it('requires a state for US airports only', async () => {
    const insert = (country: string, state: string | null) =>
      db.query(`INSERT INTO aviation.airport (iata, name, country, state)
                VALUES ('XXX', 'Test', $1, $2)`, [country, state]);
    await expect(insert('United States', null)).rejects.toThrow(/check constraint/);
    await expect(insert('Canada', 'ON')).rejects.toThrow(/check constraint/);
  });
});

describe('airport_year_metrics', () => {
  it('matches hand-calculated load factor and late share', async () => {
    const bos = await metrics('BOS', 2023);
    expect(bos.passengers).toBe(24_000);
    expect(bos.load_factor).toBeCloseTo(0.8, 10); // 24,000 / 30,000
    expect(bos.late_share).toBeCloseTo(0.25, 10); // 100 / 400, not the mean of 10% and 30%
    expect(bos).toMatchObject({ traffic_months: 12, delay_months: 2 });
  });

  it('leaves cargo aircraft and cargo services out of long-haul share', async () => {
    const anc = await metrics('ANC', 2023);
    expect(anc.long_haul_share).toBeCloseTo(0.75, 10); // 30 / 40
    expect(anc).toMatchObject({ late_share: null, delay_months: 0 });
  });

  it('gives null ratios when there are no seats or passenger flights', async () => {
    expect(await metrics('SJU', 2023)).toMatchObject({ load_factor: null, long_haul_share: null });
  });

  it('annualizes growth between complete years', async () => {
    const bos = await metrics('BOS', 2023);
    expect(bos.growth_3y).toBeCloseTo(2 ** (1 / 3) - 1, 10);
    expect(bos.growth_5y).toBeCloseTo(2 ** (1 / 5) - 1, 10);
  });

  it('gives null growth when either year is incomplete', async () => {
    // 2025 is incomplete, although 2020 is complete.
    expect(await metrics('BOS', 2025)).toMatchObject({ growth_3y: null, growth_5y: null });

    // Here 2025 becomes complete, and its 3-year base (2022) is the incomplete one.
    await db.exec(`BEGIN;
      UPDATE aviation.ingest_run SET period_end = '2025-12-31' WHERE id = 1;
      REFRESH MATERIALIZED VIEW aviation.airport_year_metrics;`);
    try {
      const bos = await metrics('BOS', 2025);
      expect(bos.traffic_months).toBe(12);
      expect(bos.growth_3y).toBeNull();
      expect(bos.growth_5y).toBeCloseTo(3 ** (1 / 5) - 1, 10);
    } finally {
      await db.exec('ROLLBACK');
    }
  });

  it('ignores months after the last successful period_end', async () => {
    expect(await metrics('BOS', 2025)).toMatchObject({ passengers: 18_000, traffic_months: 6 });
  });

  it('covers US airports only', async () => {
    const { rows } = await db.query(
      `SELECT 1 FROM aviation.airport_year_metrics WHERE iata = 'NRT'`,
    );
    expect(rows).toEqual([]);
  });
});

describe('fact tables reject', () => {
  it('duplicate keys', async () => {
    await expect(addSegment({ month: '2023-01-01' })).rejects.toThrow(/duplicate key/);
    await expect(addDelay('BOS', '2023-01-01', 1, 0)).rejects.toThrow(/duplicate key/);
  });

  it('dates that are not the first of a month', async () => {
    await expect(addSegment({ month: '2024-01-15' })).rejects.toThrow(/check constraint/);
    await expect(addDelay('BOS', '2024-01-15', 1, 0)).rejects.toThrow(/check constraint/);
  });

  it('unknown airports', async () => {
    await expect(addSegment({ month: '2024-01-01', dest: 'ZZZ' })).rejects.toThrow(/foreign key/);
    await expect(addDelay('ZZZ', '2024-01-01', 1, 0)).rejects.toThrow(/foreign key/);
  });
});
