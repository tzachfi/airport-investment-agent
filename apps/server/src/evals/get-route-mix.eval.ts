import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getRouteMixTool } from '../agent/tools/get-route-mix.js';
import { createTools, toOpenAITool } from '../agent/tools/registry.js';
import type { AgentTool } from '../agent/types.js';
import { migrate } from '../db/migrate.js';

let db: PGlite;
let tool: AgentTool<any>;

/** Validates the arguments as the loop does, then runs the tool. */
async function routeMix(args: unknown) {
  const result = await tool.execute(tool.schema.parse(args));
  if (!result.ok) throw new Error(result.error.message);
  return { ...result, data: result.data as any };
}

beforeAll(async () => {
  db = new PGlite();
  await migrate(db);
  tool = getRouteMixTool(db);

  await db.exec(`
    INSERT INTO aviation.ingest_run (source, status, period_end, row_count, fetched_at)
      VALUES ('bts_t100_segment', 'succeeded', '2025-12-31', 1, '2026-02-10T12:00:00Z');
    INSERT INTO aviation.airport (iata, name, country, state, metro_area) VALUES
      ('ANC', 'Anchorage International', 'United States', 'AK', 'Anchorage, AK'),
      ('SEA', 'Seattle International', 'United States', 'WA', 'Seattle, WA'),
      ('CGO', 'Cargo Field', 'United States', 'OH', NULL),
      ('AAA', 'Airport A', 'United States', 'TX', NULL),
      ('BBB', 'Airport B', 'United States', 'TX', NULL),
      ('CCC', 'Airport C', 'United States', 'TX', NULL),
      ('DDD', 'Airport D', 'United States', 'TX', NULL),
      ('NRT', 'Tokyo Narita', 'Japan', NULL, NULL),
      ('ICN', 'Seoul Incheon', 'South Korea', NULL, NULL);

    -- One ANC flight a month from 2024-01, so that every month is loaded.
    INSERT INTO aviation.segment_month
    SELECT 'ANC', 'SEA', m::date, 'AS', '612', 1, 'F', 1, 1, 100, 80, 1448, 1
    FROM generate_series('2024-01-01'::timestamp, '2025-12-01', interval '1 month') m;

    -- origin, dest, month, carrier, aircraft, cabin, class, scheduled, performed, seats, passengers, miles, run
    INSERT INTO aviation.segment_month VALUES
      ('ANC', 'SEA', '2025-03-01', 'DL', '612', 1, 'F', 28, 28, 0, 0, 1448, 1),
      ('ANC', 'AAA', '2025-03-01', 'AA', '612', 1, 'F', 40, 40, 0, 0, 2999, 1),
      ('ANC', 'BBB', '2025-03-01', 'AA', '612', 1, 'F', 2, 2, 0, 0, 3000, 1),
      ('ANC', 'BBB', '2025-03-01', 'DL', '612', 1, 'L', 1, 1, 0, 0, 3000, 1),
      ('ANC', 'BBB', '2025-04-01', 'AA', '612', 1, 'F', 1, 1, 0, 0, 3000, 1),
      ('ANC', 'NRT', '2025-03-01', 'AA', '612', 1, 'F', 4, 4, 0, 0, 3433, 1),
      ('ANC', 'CCC', '2025-03-01', 'AA', '612', 1, 'F', 5, 5, 0, 0, 3100, 1),
      ('ANC', 'DDD', '2025-03-01', 'AA', '612', 1, 'F', 2, 2, 0, 0, 4000, 1),
      ('ANC', 'ICN', '2025-03-01', 'AA', '612', 1, 'F', 1, 1, 0, 0, 3799, 1),
      ('ANC', 'CGO', '2025-03-01', 'AA', '612', 1, 'F', 4, 4, 0, 0, 3200, 1),
      -- Cancelled, so not a route that was flown.
      ('ANC', 'CCC', '2025-05-01', 'DL', '612', 1, 'F', 9, 0, 0, 0, 3100, 1),
      -- A cargo aircraft, and a passenger aircraft flying a cargo service.
      ('ANC', 'ICN', '2025-03-01', 'FX', '700', 2, 'G', 90, 90, 0, 0, 3799, 1),
      ('ANC', 'NRT', '2025-03-01', 'AA', '612', 1, 'P', 10, 10, 0, 0, 3433, 1),
      -- SEA: 10% of 100 passenger flights, and 15% or 14.9% of all flights once cargo is added.
      ('SEA', 'NRT', '2025-03-01', 'AA', '612', 1, 'F', 10, 10, 0, 0, 4700, 1),
      ('SEA', 'ANC', '2025-03-01', 'AA', '612', 1, 'F', 90, 90, 0, 0, 1448, 1),
      ('SEA', 'NRT', '2025-03-01', 'FX', '700', 2, 'G', 110, 110, 0, 0, 4700, 1),
      ('SEA', 'ANC', '2025-03-01', 'FX', '700', 2, 'G', 590, 590, 0, 0, 1448, 1),
      ('SEA', 'NRT', '2025-04-01', 'AA', '612', 1, 'F', 10, 10, 0, 0, 4700, 1),
      ('SEA', 'ANC', '2025-04-01', 'AA', '612', 1, 'F', 90, 90, 0, 0, 1448, 1),
      ('SEA', 'NRT', '2025-04-01', 'FX', '700', 2, 'G', 109, 109, 0, 0, 4700, 1),
      ('SEA', 'ANC', '2025-04-01', 'FX', '700', 2, 'G', 591, 591, 0, 0, 1448, 1),
      ('CGO', 'NRT', '2025-03-01', 'FX', '700', 2, 'G', 5, 5, 0, 0, 6500, 1);`);
}, 60_000);

afterAll(async () => {
  await db?.close();
});

describe('get_route_mix', () => {
  it('keeps passenger and cargo flights apart, and warns that cargo changes the share', async () => {
    const result = await routeMix({ code: 'ANC' });
    expect(result.data).toMatchObject({
      airport: { iata: 'ANC', name: 'Anchorage International', state: 'AK' },
      period: { from: '2025-01', to: '2025-12' },
      long_haul_miles: 3000,
      // 3,000 miles counts, 2,999 does not: 4 + 4 + 5 + 2 + 1 + 4 of 12 + 28 + 40 + 20
      passenger_flights: { departures: 100, long_haul_departures: 20, long_haul_share_pct: 20 },
      cargo_flights: { departures: 100, long_haul_departures: 100, long_haul_share_pct: 100 },
      all_flights: { departures: 200, long_haul_departures: 120, long_haul_share_pct: 60 },
    });
    expect(result.warnings).toEqual([expect.stringMatching(/20% of passenger.*60% of all/)]);
    expect(result.sources).toEqual([
      { name: 'BTS T-100 Segment', data_through: '2025-12', fetched_at: '2026-02-10' },
    ]);
    expect(result.assumptions[0]).toContain('our definition');
  });

  it('splits all passenger flights over the distance bands', async () => {
    const { data } = await routeMix({ code: 'ANC' });
    expect(data.distance_bands).toEqual([
      { miles: 'under 500', departures: 0, share_pct: 0 },
      { miles: '500 to 1,499', departures: 40, share_pct: 40 },
      { miles: '1,500 to 2,499', departures: 0, share_pct: 0 },
      { miles: '2,500 to 2,999', departures: 40, share_pct: 40 },
      { miles: '3,000 to 3,999', departures: 18, share_pct: 18 },
      { miles: '4,000 or more', departures: 2, share_pct: 2 },
    ]);
  });

  it('lists the 5 busiest long-haul passenger routes over all carriers and months', async () => {
    const { data } = await routeMix({ code: 'ANC' });
    expect(data.top_long_haul_routes).toEqual([
      { destination: 'CCC', name: 'Airport C', country: 'United States', distance_miles: 3100, departures: 5 },
      { destination: 'BBB', name: 'Airport B', country: 'United States', distance_miles: 3000, departures: 4 },
      { destination: 'CGO', name: 'Cargo Field', country: 'United States', distance_miles: 3200, departures: 4 },
      { destination: 'NRT', name: 'Tokyo Narita', country: 'Japan', distance_miles: 3433, departures: 4 },
      { destination: 'DDD', name: 'Airport D', country: 'United States', distance_miles: 4000, departures: 2 },
    ]);
  });

  it('uses the distance that the user asks for, without changing the bands', async () => {
    const standard = await routeMix({ code: 'ANC' });
    const custom = await routeMix({ code: 'ANC', long_haul_miles: 2500 });
    expect(custom.data.long_haul_miles).toBe(2500);
    expect(custom.data.passenger_flights.long_haul_share_pct).toBe(60);
    expect(custom.data.top_long_haul_routes[0].destination).toBe('AAA');
    expect(custom.data.distance_bands).toEqual(standard.data.distance_bands);
    expect(custom.assumptions[0]).toBe('Long haul means 2,500 miles or more, as requested.');
  });

  it('warns about cargo only from a difference of 5 points', async () => {
    const march = await routeMix({ code: 'SEA', from: '2025-03', to: '2025-03' });
    expect(march.data.all_flights.long_haul_share_pct).toBe(15);
    expect(march.warnings).toHaveLength(1);
    const april = await routeMix({ code: 'SEA', from: '2025-04', to: '2025-04' });
    expect(april.data.all_flights.long_haul_share_pct).toBe(14.9);
    expect(april.warnings).toEqual([]);
  });

  it('gives an unknown share, not 0, without passenger flights', async () => {
    const { data, warnings } = await routeMix({ code: 'CGO' });
    expect(data.passenger_flights).toEqual({
      departures: 0, long_haul_departures: 0, long_haul_share_pct: null,
    });
    expect(data.cargo_flights.long_haul_share_pct).toBe(100);
    expect(data.top_long_haul_routes).toEqual([]);
    expect(warnings).toEqual([expect.stringContaining('no passenger departures')]);
  });

  it('gives no figures for a period that is not covered', async () => {
    const { data } = await routeMix({ code: 'ANC', from: '2025-12', to: '2026-01' });
    expect(data).toMatchObject({
      status: 'period_not_available',
      available: { from: '2024-01', to: '2025-12' },
    });
    expect(data).not.toHaveProperty('passenger_flights');
  });

  it('rejects unknown and foreign airports', async () => {
    for (const code of ['ZZZ', 'NRT']) {
      expect(await tool.execute({ code })).toMatchObject({
        ok: false,
        error: { code: 'NOT_FOUND', message: expect.stringContaining(code) },
      });
    }
  });

  it.each([
    [{}],
    [{ code: 'Anchorage' }],
    [{ code: 'ANC', long_haul_miles: 0 }],
    [{ code: 'ANC', long_haul_miles: 2500.5 }],
    [{ code: 'ANC', from: '2025-01' }],
    [{ code: 'ANC', from: '2025-03', to: '2025-01' }],
    [{ code: 'ANC', extra: true }],
  ])('rejects invalid arguments %j', (args) => {
    expect(tool.schema.safeParse(args).success).toBe(false);
  });

  it('is registered, with a schema the model can read', () => {
    const registered = createTools(db).find(({ name }) => name === 'get_route_mix')!;
    expect(toOpenAITool(registered).function.parameters).toMatchObject({
      type: 'object',
      required: ['code'],
      properties: { code: {}, long_haul_miles: { type: 'integer' }, from: {}, to: {} },
    });
  });
});
