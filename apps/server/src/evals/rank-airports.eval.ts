import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compareAirportsTool } from '../agent/tools/compare-airports.js';
import { rankAirportsTool } from '../agent/tools/rank-airports.js';
import { createTools, toOpenAITool } from '../agent/tools/registry.js';
import type { AgentTool } from '../agent/types.js';
import { migrate } from '../db/migrate.js';

let db: PGlite;
let tool: AgentTool<any>;

/** Validates the arguments as the loop does, then runs the tool. */
async function rank(args: unknown = {}) {
  const result = await tool.execute(tool.schema.parse(args));
  if (!result.ok) throw new Error(result.error.message);
  return { ...result, data: result.data as any };
}

const order = (data: any) => data.ranking.map(({ iata }: any) => iata);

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
  tool = rankAirportsTool(db);

  // The latest 12 months are 2025. Growth is measured from 2022.
  await db.exec(`
    INSERT INTO aviation.ingest_run (source, status, period_end, row_count, fetched_at) VALUES
      ('bts_t100_segment', 'succeeded', '2025-12-31', 1, '2026-03-10T12:00:00Z'),
      ('bts_on_time', 'succeeded', '2025-12-31', 1, '2026-02-10T12:00:00Z');
    INSERT INTO aviation.airport (iata, name, country, state) VALUES
      ('AAA', 'Airport A', 'United States', 'MA'),
      ('BBB', 'Airport B', 'United States', 'CT'),
      ('CCC', 'Airport C', 'United States', 'TX'),
      ('DDD', 'Airport D', 'United States', 'TX'),
      ('MIN', 'Exactly Large Enough', 'United States', 'RI'),
      ('LOW', 'One Passenger Short', 'United States', 'ME'),
      ('NRT', 'Tokyo Narita', 'Japan', NULL);

    -- Passengers per month in 2022, and from 2023. 133.1 / 100 is 10% a year for 3 years.
    INSERT INTO aviation.segment_month
    SELECT a.iata, 'NRT', m::date, 'AA', '612', 1, 'F', 10, 10, a.seats,
      CASE WHEN m < '2023-01-01' THEN a.before ELSE a.after END, 5000, 1
    FROM generate_series('2022-01-01'::timestamp, '2025-12-01', interval '1 month') m,
      (VALUES ('AAA', 500000, 300000, 399300),
              ('BBB', 250000, 225000, 225000),
              ('CCC', 200000, 150000, 140000),
              ('DDD', 200000, 100000, 120000)) AS a (iata, seats, before, after);
    INSERT INTO aviation.segment_month VALUES
      ('MIN', 'NRT', '2022-06-01', 'AA', '612', 1, 'F', 10, 10, 2000000, 1000000, 5000, 1),
      ('MIN', 'NRT', '2025-06-01', 'AA', '612', 1, 'F', 10, 10, 2000000, 1000000, 5000, 1),
      ('LOW', 'NRT', '2025-06-01', 'AA', '612', 1, 'F', 10, 10, 1000000, 999999, 5000, 1);

    INSERT INTO aviation.delay_month (iata, month, arrivals, arrivals_late_15, late_nas, ingest_run_id)
    SELECT a.iata, m::date, 100, a.late, 5, 2
    FROM generate_series('2025-01-01'::timestamp, '2025-12-01', interval '1 month') m,
      (VALUES ('AAA', 20), ('BBB', 30), ('CCC', 10), ('DDD', 25), ('MIN', 5), ('LOW', 50))
        AS a (iata, late);`);
}, 60_000);

afterAll(async () => {
  await db?.close();
});

describe('rank_airports', () => {
  it('scores airports by their national percentiles', async () => {
    const { data, sources } = await rank();
    expect(data.period).toEqual({ from: '2025-01', to: '2025-12' });
    expect(data.weights).toEqual({ full_flights: 35, growth: 30, delays: 20, volume: 15 });
    expect(data.weights_are_default).toBe(true);
    expect(data.airports_ranked_nationally).toBe(5);
    // Load factor: AAA 79.9, BBB 90, CCC 70, DDD 60, MIN 50.
    // Growth: AAA 10, BBB 0, CCC -2.3, DDD 6.3, MIN 0.
    expect(data.ranking[0]).toEqual({
      rank: 1,
      national_rank: 1,
      iata: 'AAA',
      name: 'Airport A',
      state: 'MA',
      score: 65, // 35 * 60% + 30 * 80% + 20 * 40% + 15 * 80%
      full_flights: { load_factor_pct: 79.9, percentile: 60, points: 21 },
      growth: { growth_3y_pct: 10, percentile: 80, points: 24 },
      delays: { late_share_pct: 20, percentile: 40, points: 8 },
      volume: { passengers: 4_791_600, percentile: 80, points: 12 },
      known_limit: null,
    });
    expect(data.ranking.map(({ iata, score }: any) => [iata, score])).toEqual([
      ['AAA', 65],
      ['BBB', 59], // 80, 20, 80, 60
      ['DDD', 40], // 20, 60, 60, 20
      ['CCC', 24], // 40, 0, 20, 40
      ['MIN', 6], // 0, 20, 0, 0
    ]);
    expect(sources).toHaveLength(2);
  });

  it('gives the same result each time, whatever the order of the codes', async () => {
    const first = await rank({ codes: ['AAA', 'BBB', 'DDD'] });
    expect(await rank({ codes: ['AAA', 'BBB', 'DDD'] })).toEqual(first);
    expect(await rank({ codes: ['DDD', 'AAA', 'BBB'] })).toEqual(first);
  });

  it('scores an airport the same in a region as in the whole country', async () => {
    const national = (await rank()).data.ranking.find(({ iata }: any) => iata === 'DDD');
    const { data } = await rank({ codes: ['DDD', 'CCC'] });
    expect(data.ranking[0]).toEqual({ ...national, rank: 1, national_rank: 3 });
  });

  it('shows the same figures as compare_airports', async () => {
    const { data } = await rank({ codes: ['AAA', 'BBB'] });
    const compared: any = await compareAirportsTool(db).execute({
      codes: ['AAA', 'BBB'], metrics: ['congestion', 'growth'],
    });
    for (const airport of compared.data.airports) {
      const { full_flights, growth, delays } = data.ranking.find(({ iata }: any) => iata === airport.iata);
      expect(airport.congestion.load_factor_pct).toEqual({
        value: full_flights.load_factor_pct, percentile: full_flights.percentile,
      });
      expect(airport.congestion.late_share_pct).toEqual({
        value: delays.late_share_pct, percentile: delays.percentile,
      });
      expect(airport.growth.growth_3y_pct).toBe(growth.growth_3y_pct);
    }
  });

  it('changes the order with the weights, but not the percentiles', async () => {
    const standard = await rank();
    const { data } = await rank({ weights: { full_flights: 1, growth: 0, delays: 3, volume: 0 } });
    expect(data.weights).toEqual({ full_flights: 25, growth: 0, delays: 75, volume: 0 });
    expect(data.weights_are_default).toBe(false);
    expect(order(data)).toEqual(['BBB', 'DDD', 'AAA', 'CCC', 'MIN']);
    expect(data.ranking[0].growth.percentile).toBe(
      standard.data.ranking.find(({ iata }: any) => iata === 'BBB').growth.percentile,
    );
  });

  it('excludes airports below 1,000,000 passengers, and says which', async () => {
    const { data } = await rank({ codes: ['LOW', 'MIN'] });
    expect(order(data)).toEqual(['MIN']);
    expect(data.minimum_passengers).toBe(1_000_000);
    expect(data.excluded_below_minimum).toEqual([{ iata: 'LOW', passengers: 999_999 }]);

    const none = await rank({ codes: ['LOW'] });
    expect(none.data.ranking).toEqual([]);
    expect(none.warnings).toContainEqual(expect.stringContaining('None of these airports'));
  });

  it('does not score an airport with a missing figure', async () => {
    await withChange(`DELETE FROM aviation.delay_month WHERE iata = 'AAA'`, async () => {
      const { data } = await rank({ codes: ['AAA', 'BBB'] });
      expect(order(data)).toEqual(['BBB']);
      expect(data.not_scored).toEqual([{ iata: 'AAA', missing: ['delays'] }]);
    });
    await withChange(`DELETE FROM aviation.delay_month WHERE iata = 'AAA' AND month < '2025-04-01'`, async () => {
      const { warnings } = await rank({ codes: ['AAA'] });
      expect(warnings).toContain('On-time data for AAA covers only 9 of 12 months.');
    });
    await withChange(`DELETE FROM aviation.segment_month WHERE month < '2023-01-01'`, async () => {
      const { data, warnings } = await rank();
      expect(data.ranking).toEqual([]);
      expect(data.not_scored).toHaveLength(5);
      expect(warnings).toContainEqual(expect.stringMatching(/^Growth is unknown/));
    });
  });

  it('shows a known limit without changing the score', async () => {
    const before = await rank();
    expect(before.warnings).toEqual([expect.stringMatching(/Not researched.*AAA, BBB, DDD, CCC, MIN/)]);
    await withChange(
      `INSERT INTO aviation.capacity_constraint
       VALUES ('AAA', 'runway', 'Runways too close together', 'https://example.com', '2026-01-05')`,
      async () => {
        const { data, warnings } = await rank();
        expect(data.ranking[0]).toEqual({
          ...before.data.ranking[0],
          known_limit: {
            binding_limit: 'runway',
            note: 'Runways too close together',
            source_url: 'https://example.com',
            reviewed_at: '2026-01-05',
          },
        });
        expect(warnings[0]).not.toContain('AAA');
      },
    );
  });

  it('returns only as many airports as asked for', async () => {
    const { data } = await rank({ limit: 2 });
    expect(order(data)).toEqual(['AAA', 'BBB']);
    expect(data.not_shown).toBe(3);
  });

  it('rejects unknown and foreign airports', async () => {
    expect(await tool.execute({ codes: ['AAA', 'ZZZ', 'NRT'] })).toMatchObject({
      ok: false, error: { code: 'NOT_FOUND', message: expect.stringContaining('ZZZ, NRT') },
    });
  });

  it.each([
    [{ codes: [] }],
    [{ codes: ['AAA', 'AAA'] }],
    [{ weights: { growth: 50 } }],
    [{ weights: { full_flights: 0, growth: 0, delays: 0, volume: 0 } }],
    [{ weights: { full_flights: -1, growth: 1, delays: 1, volume: 1 } }],
    [{ limit: 0 }],
    [{ from: '2025-01' }],
  ])('rejects invalid arguments %j', (args) => {
    expect(tool.schema.safeParse(args).success).toBe(false);
  });

  it('is registered, with a schema the model can read', () => {
    const registered = createTools(db).find(({ name }) => name === 'rank_airports')!;
    expect(toOpenAITool(registered).function.parameters).toMatchObject({
      type: 'object',
      properties: {
        codes: { type: 'array', maxItems: 100 },
        weights: { required: ['full_flights', 'growth', 'delays', 'volume'] },
        limit: { type: 'integer' },
      },
    });
  });
});
