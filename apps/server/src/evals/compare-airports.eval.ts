import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compareAirportsTool } from '../agent/tools/compare-airports.js';
import { percentile } from '../agent/tools/peers.js';
import { createTools, toOpenAITool } from '../agent/tools/registry.js';
import type { AgentTool } from '../agent/types.js';
import { migrate } from '../db/migrate.js';

let db: PGlite;
let tool: AgentTool<any>;

/** Validates the arguments as the loop does, then runs the tool. */
async function compare(args: unknown) {
  const result = await tool.execute(tool.schema.parse(args));
  if (!result.ok) throw new Error(result.error.message);
  return { ...result, data: result.data as any };
}

/** Makes a change that only the given test sees. */
async function withChange(sql: string, test: () => Promise<void>) {
  await db.exec(`BEGIN; ${sql}`);
  try {
    await test();
  } finally {
    await db.exec('ROLLBACK');
  }
}

beforeAll(async () => {
  db = new PGlite();
  await migrate(db);
  tool = compareAirportsTool(db);

  // Traffic covers 2019-06 to 2025-09. Delays cover 2024-01 to 2025-10, one month longer.
  await db.exec(`
    INSERT INTO aviation.ingest_run (source, status, period_end, row_count, fetched_at) VALUES
      ('bts_t100_segment', 'succeeded', '2025-09-30', 1, '2025-12-10T12:00:00Z'),
      ('bts_on_time', 'succeeded', '2025-10-31', 1, '2025-12-11T12:00:00Z');
    INSERT INTO aviation.airport (iata, name, country, state, metro_area) VALUES
      ('LAX', 'Los Angeles International', 'United States', 'CA', 'Los Angeles, CA'),
      ('SNA', 'John Wayne', 'United States', 'CA', 'Los Angeles, CA'),
      ('SFO', 'San Francisco International', 'United States', 'CA', 'San Francisco, CA'),
      ('GUM', 'Guam International (Guam, GU)', 'United States', 'TT', 'Guam, TT'),
      ('NEW', 'New Airport', 'United States', 'NV', 'New, NV'),
      ('NRT', 'Tokyo Narita', 'Japan', NULL, NULL);

    -- Passengers per month: LAX 100,000 growing to 133,100 (10% a year for 3 years).
    -- SNA and SFO stay flat. GUM and NEW are below the reference group.
    INSERT INTO aviation.segment_month
    SELECT a.iata, 'NRT', m::date, 'AA', '612', 1, 'F', 10, 10, a.seats,
      CASE WHEN a.iata = 'LAX' AND m < '2024-10-01' THEN 100000 ELSE a.passengers END, 5000, 1
    FROM generate_series('2019-06-01'::timestamp, '2025-11-01', interval '1 month') m,
      (VALUES ('LAX', 166375, 133100), ('SNA', 125000, 90000), ('SFO', 125000, 100000),
              ('GUM', 2000, 1000)) AS a (iata, seats, passengers);
    INSERT INTO aviation.segment_month VALUES
      ('NEW', 'LAX', '2025-01-01', 'AA', '612', 1, 'F', 1, 1, 200, 100, 500, 1),
      -- A cargo aircraft, and a passenger aircraft flying a cargo service.
      ('LAX', 'NRT', '2025-01-01', 'FX', '700', 2, 'G', 7, 7, 0, 0, 5000, 1),
      ('LAX', 'NRT', '2025-01-01', 'AA', '612', 1, 'P', 4, 4, 0, 0, 5000, 1);

    INSERT INTO aviation.delay_month (iata, month, arrivals, arrivals_late_15, late_nas, ingest_run_id)
    SELECT a.iata, m::date, 100, a.late, a.nas, 2
    FROM generate_series('2024-01-01'::timestamp, '2025-10-01', interval '1 month') m,
      (VALUES ('LAX', 20, 5.5), ('SNA', 10, 5.5), ('SFO', 30, 20)) AS a (iata, late, nas);
    -- Many late flights in one busy month. The share must come from the sums.
    UPDATE aviation.delay_month SET arrivals = 1300, arrivals_late_15 = 1040
      WHERE iata = 'LAX' AND month = '2025-03-01';
    INSERT INTO aviation.delay_month (iata, month, arrivals, arrivals_late_15, ingest_run_id)
      VALUES ('GUM', '2025-01-01', 10, 1, 2);`);
}, 60_000);

afterAll(async () => {
  await db?.close();
});

describe('compare_airports', () => {
  it('compares congestion over the latest 12 months that both sources cover', async () => {
    const result = await compare({ codes: ['LAX', 'SNA'], metrics: ['congestion'] });
    expect(result.data.period).toEqual({ from: '2024-10', to: '2025-09' });
    expect(result.data.reference_group).toEqual({ airports: 3, minimum_passengers: 1_000_000 });
    expect(result.data.airports).toEqual([
      {
        iata: 'LAX',
        name: 'Los Angeles International',
        state: 'CA',
        metro_area: 'Los Angeles, CA',
        congestion: {
          // (11 * 20 + 1040) / (11 * 100 + 1300) = 1260 / 2400
          late_share_pct: { value: 52.5, percentile: 67 },
          late_air_traffic_share_pct: { value: 2.8, percentile: 0 }, // 66 / 2400
          load_factor_pct: { value: 80, percentile: 33 }, // 133,100 / 166,375
          arrivals: 2400,
        },
      },
      {
        iata: 'SNA',
        name: 'John Wayne',
        state: 'CA',
        metro_area: 'Los Angeles, CA',
        congestion: {
          late_share_pct: { value: 10, percentile: 0 },
          late_air_traffic_share_pct: { value: 5.5, percentile: 33 },
          load_factor_pct: { value: 72, percentile: 0 },
          arrivals: 1200,
        },
      },
    ]);
    expect(result.data.comparison).toEqual({
      congestion: {
        late_share_pct: { highest: ['LAX'], lowest: ['SNA'], difference: 42.5 },
        late_air_traffic_share_pct: { highest: ['SNA'], lowest: ['LAX'], difference: 2.7 },
        load_factor_pct: { highest: ['LAX'], lowest: ['SNA'], difference: 8 },
      },
    });
    expect(result.sources).toEqual([
      { name: 'BTS T-100 Segment', data_through: '2025-09', fetched_at: '2025-12-10' },
      { name: 'BTS on-time data', data_through: '2025-10', fetched_at: '2025-12-11' },
    ]);
    expect(result.warnings).toEqual([]);
  });

  it('gives an airport the same figures whatever it is compared with', async () => {
    const lax = async (codes: string[]) => {
      const { data } = await compare({ codes, metrics: ['congestion'] });
      return data.airports.find((airport: any) => airport.iata === 'LAX');
    };
    expect(await lax(['LAX', 'SNA'])).toEqual(await lax(['GUM', 'SFO', 'LAX']));
  });

  it('keeps cargo apart, shows ties, and leaves out sources it does not need', async () => {
    const result = await compare({ codes: ['LAX', 'SFO'], metrics: ['traffic'] });
    expect(result.data.airports[0].traffic).toEqual({
      passengers: 1_597_200,
      seats: 1_996_500,
      load_factor_pct: 80,
      passenger_departures: 120,
      cargo_departures: 11,
    });
    expect(result.data.comparison.traffic).toMatchObject({
      passengers: { highest: ['LAX'], lowest: ['SFO'], difference: 397_200 },
      load_factor_pct: { highest: ['LAX', 'SFO'], lowest: ['LAX', 'SFO'], difference: 0 },
    });
    expect(result.sources).toHaveLength(1);
    expect(result.data).not.toHaveProperty('reference_group');
  });

  it('annualizes growth and warns about COVID', async () => {
    const result = await compare({ codes: ['LAX', 'SNA'], metrics: ['growth'] });
    expect(result.data.airports[0].growth).toEqual({ growth_3y_pct: 10, growth_5y_pct: 5.9 });
    expect(result.data.airports[1].growth).toEqual({ growth_3y_pct: 0, growth_5y_pct: 0 });
    expect(result.data.comparison.growth.growth_3y_pct).toEqual({
      highest: ['LAX'],
      lowest: ['SNA'],
      difference: 10,
    });
    // The 3-year base, 2021-10 to 2022-09, also starts inside the COVID months.
    expect(result.warnings).toHaveLength(2);
    expect(result.warnings.join(' ')).toContain('COVID');

    const later = await compare({ codes: ['LAX', 'SNA'], metrics: ['growth'], from: '2025-01', to: '2025-09' });
    expect(later.warnings).toEqual([expect.stringMatching(/^5-year.*COVID/)]);
  });

  it('gives null growth when the earlier period or airport has no data', async () => {
    const result = await compare({
      codes: ['LAX', 'SNA'], metrics: ['growth'], from: '2024-01', to: '2024-06',
    });
    expect(result.data.airports[0].growth).toEqual({ growth_3y_pct: 0, growth_5y_pct: null });
    expect(result.data.comparison.growth.growth_5y_pct).toBeNull();
    expect(result.warnings).toContain(
      '5-year growth is unknown, because 2019-01 to 2019-06 is not fully loaded.',
    );

    const added = await compare({ codes: ['LAX', 'NEW'], metrics: ['growth'] });
    expect(added.data.airports[1].growth).toEqual({ growth_3y_pct: null, growth_5y_pct: null });
    expect(added.warnings).toContain('NEW had no passengers 3 years earlier, so its growth is unknown.');
  });

  it('warns about missing on-time data', async () => {
    const result = await compare({ codes: ['LAX', 'NEW', 'GUM'], metrics: ['congestion'] });
    expect(result.data.airports[1].congestion).toMatchObject({
      late_share_pct: { value: null, percentile: null },
      arrivals: null,
    });
    expect(result.data.airports[2]).toMatchObject({
      state: 'GU',
      congestion: {
        late_share_pct: { value: 10 },
        late_air_traffic_share_pct: { value: null, percentile: null },
      },
    });
    expect(result.warnings).toEqual([
      'NEW has no on-time data in this period, so its late shares are unknown.',
      'On-time data for GUM covers only 1 of 12 months.',
    ]);
  });

  it('uses the requested months', async () => {
    const args = { codes: ['LAX', 'SNA'], metrics: ['congestion'], from: '2025-03', to: '2025-03' };
    const result = await compare(args);
    expect(result.data.period).toEqual({ from: '2025-03', to: '2025-03' });
    expect(result.data.airports[0].congestion.late_share_pct.value).toBe(80);
  });

  it.each([
    ['in the future', '2026-03', '2026-04', { from: '2025-03', to: '2025-04' }],
    ['partly covered', '2025-08', '2025-10', { from: '2024-08', to: '2024-10' }],
    ['before the data', '2022-06', '2022-08', { from: '2025-06', to: '2025-08' }],
  ])('returns no figures for a period %s', async (_name, from, to, sameMonths) => {
    const result = await compare({ codes: ['LAX', 'SNA'], metrics: ['congestion'], from, to });
    expect(result.data).toEqual({
      status: 'period_not_available',
      requested: { from, to },
      available: { from: '2024-01', to: '2025-09' },
      granularity: 'month',
      alternatives: [
        { label: 'latest 12 months', from: '2024-10', to: '2025-09' },
        { label: 'same months in the latest covered year', ...sameMonths },
      ],
    });
    expect(result.sources).toHaveLength(2);
  });

  it('does not reach across a missing month', () =>
    withChange(`DELETE FROM aviation.delay_month WHERE month = '2025-02-01'`, async () => {
      const args = { codes: ['LAX', 'SNA'], metrics: ['congestion'] };
      const across = await compare({ ...args, from: '2025-01', to: '2025-04' });
      expect(across.data).toMatchObject({
        status: 'period_not_available',
        available: { from: '2025-03', to: '2025-09' },
      });
      const latest = await compare(args);
      expect(latest.data.period).toEqual({ from: '2025-03', to: '2025-09' });
      expect(latest.warnings).toContain('Only 7 months of data are available, not 12.');
    }));

  it('reports a source that was never loaded', () =>
    withChange(`UPDATE aviation.ingest_run SET status = 'failed' WHERE source = 'bts_on_time'`, async () => {
      expect(await tool.execute({ codes: ['LAX', 'SNA'], metrics: ['congestion'] })).toMatchObject({
        ok: false,
        error: { code: 'TOOL_ERROR', message: expect.stringContaining('on-time') },
      });
      await compare({ codes: ['LAX', 'SNA'], metrics: ['traffic'] });
    }));

  it('names unknown and foreign airports', async () => {
    expect(await tool.execute({ codes: ['LAX', 'ZZZ', 'NRT'], metrics: ['traffic'] })).toMatchObject({
      ok: false,
      error: { code: 'NOT_FOUND', message: expect.stringContaining('ZZZ, NRT') },
    });
  });

  it.each([
    { codes: ['LAX'], metrics: ['traffic'] },
    { codes: ['LAX', 'LAX'], metrics: ['traffic'] },
    { codes: ['LAX', 'lax'], metrics: ['traffic'] },
    { codes: ['LAX', 'SNA'], metrics: [] },
    { codes: ['LAX', 'SNA'], metrics: ['profit'] },
    { codes: ['LAX', 'SNA'], metrics: ['traffic'], from: '2025-01' },
    { codes: ['LAX', 'SNA'], metrics: ['traffic'], from: '2025-02', to: '2025-01' },
    { codes: ['LAX', 'SNA'], metrics: ['traffic'], from: '2025-13', to: '2025-13' },
  ])('rejects %j', (args) => {
    expect(tool.schema.safeParse(args).success).toBe(false);
  });

  it('is registered with a schema the model can read', () => {
    const registered = createTools(db).map(toOpenAITool);
    const item = registered.find((each) => each.function.name === 'compare_airports');
    expect(item?.function.parameters).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['codes', 'metrics'],
      properties: { codes: { type: 'array', maxItems: 10 }, metrics: { type: 'array', maxItems: 3 } },
    });
  });
});

describe('percentile', () => {
  it('counts lower values only, and ignores unknown ones', () => {
    expect(percentile(2, [1, 2, 2, 3])).toBe(25);
    expect(percentile(9, [1, null, 3])).toBe(100);
    expect(percentile(null, [1])).toBeNull();
    expect(percentile(1, [])).toBeNull();
  });
});
