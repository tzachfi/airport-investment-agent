import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { estimateUnmetDemandTool } from '../agent/tools/estimate-unmet-demand.js';
import { createTools, toOpenAITool } from '../agent/tools/registry.js';
import type { AgentTool } from '../agent/types.js';
import { migrate } from '../db/migrate.js';

let db: PGlite;
let tool: AgentTool<any>;

/** Validates the arguments as the loop does, then runs the tool. */
async function estimate(args: unknown) {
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
  tool = estimateUnmetDemandTool(db);

  await db.exec(`
    INSERT INTO aviation.ingest_run (source, status, period_end, row_count, fetched_at) VALUES
      ('bts_t100_segment', 'succeeded', '2025-12-31', 1, '2026-03-10T12:00:00Z'),
      ('bts_on_time', 'succeeded', '2025-12-31', 1, '2026-02-10T12:00:00Z'),
      ('faa_taf', 'succeeded', '2024-09-30', 1, '2026-02-11T12:00:00Z');
    INSERT INTO aviation.airport (iata, name, country, state) VALUES
      ('AAA', 'Airport A', 'United States', 'CA'),
      ('BBB', 'Airport B', 'United States', 'CA'),
      ('SML', 'Small Airport', 'United States', 'CA'),
      ('OFF', 'No Flights', 'United States', 'CA'),
      ('NRT', 'Tokyo Narita', 'Japan', NULL);

    -- Every month of 2025. AAA to NRT is 90% full, AAA to BBB 80%, BBB to NRT 80%.
    INSERT INTO aviation.segment_month
    SELECT r.origin, r.dest, m::date, r.carrier, '612', 1, 'F', 10, 10, r.seats, r.passengers, 900, 1
    FROM generate_series('2025-01-01'::timestamp, '2025-12-01', interval '1 month') m,
      (VALUES ('AAA', 'NRT', 'AA', 100000, 90000),
              ('AAA', 'BBB', 'AA', 50000, 40000),
              ('BBB', 'NRT', 'AA', 200000, 160000),
              ('SML', 'NRT', 'AA', 1000, 950)) AS r (origin, dest, carrier, seats, passengers);
    -- A cargo flight of a passenger aircraft must not count.
    INSERT INTO aviation.segment_month VALUES
      ('AAA', 'BBB', '2025-01-01', 'FX', '612', 1, 'P', 10, 10, 1000000, 0, 900, 1);

    INSERT INTO aviation.delay_month (iata, month, arrivals, arrivals_late_15, late_carrier, late_weather,
      late_nas, late_security, late_aircraft, ingest_run_id, departures, departures_late_15, departure_delay_minutes)
    SELECT 'AAA', m::date, 1000, 250, 50, 10, 120, 0, 70, 2, 1000, 300, 18000
    FROM generate_series('2025-01-01'::timestamp, '2025-12-01', interval '1 month') m;

    INSERT INTO aviation.demand_year VALUES
      ('AAA', 2025, 1000, 1, true, 3), ('AAA', 2026, 2000, 1, true, 3), ('AAA', 2030, 1100, 1, true, 3),
      ('AAA', 2031, 2500, 1, true, 3);`);
}, 60_000);

afterAll(async () => {
  await db?.close();
});

describe('estimate_unmet_demand', () => {
  it('estimates a range from how full each route is', async () => {
    const { data, sources } = await estimate({ code: 'AAA' });
    expect(data.period).toEqual({ from: '2025-01', to: '2025-12' });
    expect(data.traffic).toEqual({ passengers: 1_560_000, seats: 1_800_000, load_factor_pct: 86.7 });
    // Per 1,000 seats: 56.563 and 343.4882 at 90% full, 9.5317 and 98.0853 at 80% full.
    // Low: 1,200 * 56.563 + 600 * 9.5317 = 73,595. High: 1,200 * 343.4882 + 600 * 98.0853 = 471,037.
    expect(data.unmet_demand).toEqual({
      low: { passengers: 74_000, share_of_carried_pct: 4.7 },
      high: { passengers: 470_000, share_of_carried_pct: 30.2 },
      national_percentile: 50, // above BBB, out of AAA and BBB
    });
    expect(data.fullest_routes).toEqual([
      {
        destination: 'NRT', name: 'Tokyo Narita', passengers: 1_080_000, load_factor_pct: 90,
        turned_away_low: 68_000, turned_away_high: 410_000,
      },
      {
        destination: 'BBB', name: 'Airport B', passengers: 480_000, load_factor_pct: 80,
        turned_away_low: 5_700, turned_away_high: 59_000,
      },
    ]);
    expect(sources.map(({ name, data_through }) => [name, data_through])).toEqual([
      ['BTS T-100 Segment', '2025-12'],
      ['BTS on-time data', '2025-12'],
      ['FAA Terminal Area Forecast', '2024-09'],
    ]);
  });

  it('keeps airlines apart, because an empty flight does not help a full one', async () => {
    const before = await estimate({ code: 'AAA' });
    await withChange(
      `INSERT INTO aviation.segment_month VALUES
         ('AAA', 'NRT', '2025-06-01', 'ZZ', '612', 1, 'F', 10, 10, 100000, 1000, 900, 1)`,
      async () => {
        const { data } = await estimate({ code: 'AAA' });
        expect(data.traffic.load_factor_pct).toBeLessThan(before.data.traffic.load_factor_pct);
        expect(data.unmet_demand.low.passengers).toBe(before.data.unmet_demand.low.passengers);
      },
    );
  });

  it('shows the causes of delays and the extra time in the terminal', async () => {
    const { data } = await estimate({ code: 'AAA' });
    expect(data.likely_causes.late_arrivals).toEqual({
      late_share_pct: 25,
      by_cause_pct: {
        air_traffic_system: 12, airline: 5, late_previous_flight: 7, extreme_weather: 1, security: 0,
      },
    });
    // 1,560,000 passengers * 18 minutes = 468,000 hours.
    expect(data.departure_delays).toEqual({
      average_minutes: 18, late_share_pct: 30, extra_passenger_hours: 470_000,
    });
  });

  it('uses the FAA fiscal year in which the period ends', async () => {
    expect((await estimate({ code: 'AAA' })).data.faa_forecast).toEqual({
      from: { fiscal_year: 2026, passengers: 2000, is_forecast: true },
      to: { fiscal_year: 2031, passengers: 2500, is_forecast: true },
      growth_pct: 25,
    });
    const { data } = await estimate({ code: 'AAA', from: '2025-07', to: '2025-09' });
    expect(data.faa_forecast).toMatchObject({ from: { fiscal_year: 2025 }, growth_pct: 10 });
    expect(data.traffic.passengers).toBe(390_000);
  });

  it('says whether the limit of the airport is known', async () => {
    const before = await estimate({ code: 'AAA' });
    expect(before.data.likely_causes.known_limit).toBeNull();
    expect(before.warnings).toEqual([expect.stringMatching(/^Not researched yet/)]);
    await withChange(
      `INSERT INTO aviation.capacity_constraint
       VALUES ('AAA', 'runway', 'Too close together', 'https://example.com', '2026-01-05')`,
      async () => {
        const { data, warnings } = await estimate({ code: 'AAA' });
        expect(data.likely_causes.known_limit).toEqual({
          binding_limit: 'runway', note: 'Too close together',
          source_url: 'https://example.com', reviewed_at: '2026-01-05',
        });
        expect(data.unmet_demand).toEqual(before.data.unmet_demand);
        expect(warnings).toEqual([]);
      },
    );
  });

  it('reports missing data instead of guessing', async () => {
    const small = await estimate({ code: 'SML' });
    expect(small.data.unmet_demand.national_percentile).toBe(100);
    expect(small.data.departure_delays).toBeNull();
    expect(small.data.faa_forecast).toBeNull();
    expect(small.sources).toHaveLength(2);
    expect(small.warnings).toEqual([
      'SML has no on-time data in this period, so its delays are unknown.',
      expect.stringMatching(/^Not researched yet/),
      'The FAA forecast has no figures for SML.',
    ]);

    const none = await estimate({ code: 'OFF' });
    expect(none.data.unmet_demand).toBeUndefined();
    expect(none.data.fullest_routes).toEqual([]);
    expect(none.warnings[0]).toMatch(/no passenger flights/);

    await withChange(
      `UPDATE aviation.delay_month SET departures = NULL, departures_late_15 = NULL, departure_delay_minutes = NULL`,
      async () => {
        const { data, warnings } = await estimate({ code: 'AAA' });
        expect(data.departure_delays).toBeNull();
        expect(data.likely_causes.late_arrivals.late_share_pct).toBe(25);
        expect(warnings).toContain('Departure delays for AAA are loaded for only 0 of 12 months.');
      },
    );
  });

  it('gives no figures for a period that is not covered', async () => {
    const { data } = await estimate({ code: 'AAA', from: '2026-12', to: '2026-12' });
    expect(data).toMatchObject({ status: 'period_not_available' });
    expect(data).not.toHaveProperty('unmet_demand');
  });

  it('rejects unknown and foreign airports, and invalid arguments', async () => {
    for (const code of ['ZZZ', 'NRT']) {
      expect(await tool.execute({ code })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    }
    for (const args of [{}, { code: 'AAA', from: '2025-01' }, { code: 'AAA', codes: ['BBB'] }]) {
      expect(tool.schema.safeParse(args).success).toBe(false);
    }
  });

  it('is registered, with a schema the model can read', () => {
    const registered = createTools(db).find(({ name }) => name === 'estimate_unmet_demand')!;
    expect(toOpenAITool(registered).function.parameters).toMatchObject({
      type: 'object', required: ['code'],
    });
  });
});
