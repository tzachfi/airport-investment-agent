import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findAirportsTool, MAX_AIRPORTS } from '../agent/tools/find-airports.js';
import { createTools, toOpenAITool } from '../agent/tools/registry.js';
import type { AgentTool, ToolResult } from '../agent/types.js';
import { migrate } from '../db/migrate.js';

let db: PGlite;
let tool: AgentTool<any>;

interface FindData {
  period: { from: string; to: string };
  airports: { iata: string; passengers: number }[];
  minimum_passengers: number;
  excluded_below_minimum: number;
}

/** Validates the arguments as the loop does, then runs the tool. */
async function find(args: unknown) {
  const result = (await tool.execute(tool.schema.parse(args))) as ToolResult<FindData>;
  if (!result.ok) throw new Error(result.error.message);
  return { ...result, codes: result.data.airports.map((airport) => airport.iata) };
}

beforeAll(async () => {
  db = new PGlite();
  await migrate(db);
  tool = findAirportsTool(db);

  // The window is July 2024 to June 2025: the failed run must not move it.
  await db.exec(`
    INSERT INTO aviation.ingest_run (source, status, period_end, row_count, fetched_at) VALUES
      ('bts_t100_segment', 'succeeded', '2025-06-30', 1, '2025-09-10T12:00:00Z'),
      ('bts_t100_segment', 'succeeded', '2024-12-31', 1, '2025-09-11T12:00:00Z'),
      ('bts_t100_segment', 'failed', '2025-12-31', 1, '2025-09-12T12:00:00Z');
    INSERT INTO aviation.airport (iata, name, country, state, metro_area) VALUES
      ('BOS', 'Boston Logan', 'United States', 'MA', 'Boston, MA'),
      ('PVD', 'Providence', 'United States', 'RI', 'Boston, MA'),
      ('BDL', 'Bradley', 'United States', 'CT', 'Hartford, CT'),
      ('PWM', 'Portland Jetport', 'United States', 'ME', 'Portland, ME'),
      ('HYA', 'Cape Cod', 'United States', 'MA', 'Hyannis, MA'),
      ('OWD', 'Norwood', 'United States', 'MA', 'Norwood, MA'),
      ('PDX', 'Portland International', 'United States', 'OR', 'Portland, OR'),
      ('DFW', 'Dallas/Fort Worth', 'United States', 'TX', 'Dallas/Fort Worth, TX'),
      ('DAL', 'Love Field', 'United States', 'TX', 'Dallas/Fort Worth, TX'),
      ('ZZV', 'Zanesville', 'United States', 'OH', 'Zanesville, OH'),
      ('LAX', 'Los Angeles International (Los Angeles, CA)', 'United States', 'CA', 'Los Angeles, CA'),
      ('SNA', 'John Wayne/Orange County (Santa Ana, CA)', 'United States', 'CA', 'Los Angeles, CA'),
      ('JFK', 'John F Kennedy International (New York, NY)', 'United States', 'NY', 'New York, NY'),
      ('EWR', 'Newark Liberty International (Newark, NJ)', 'United States', 'NJ', 'New York, NY'),
      ('DCA', 'Ronald Reagan Washington Ntl (Washington, DC)', 'United States', 'DC', 'Washington, DC'),
      ('STL', 'St Louis Lambert International (St Louis, MO)', 'United States', 'MO', 'St. Louis, MO'),
      ('MSP', 'Minneapolis-St Paul International (Minneapolis, MN)', 'United States', 'MN', 'Minneapolis, MN'),
      ('SNP', 'St. Paul, AK', 'United States', 'AK', 'St. Paul, AK'),
      ('FAI', 'Fairbanks International (Fairbanks, AK)', 'United States', 'AK', 'Fairbanks1, AK'),
      ('CRW', 'Yeager (Charleston, WV)', 'United States', 'WV', 'Charleston/Dunbar, WV'),
      ('INT', 'Smith Reynolds (Winston-Salem, NC)', 'United States', 'NC', 'Winston-Salem, NC'),
      ('GUM', 'Guam International (Guam, GU)', 'United States', 'TT', 'Guam, TT'),
      ('PPG', 'Pago Pago International (Pago Pago, AS)', 'United States', 'TT', 'Pago Pago, TT'),
      ('ROP', 'Rota, TT', 'United States', 'TT', 'Rota, TT'),
      ('YHZ', 'Halifax', 'Canada', NULL, 'Boston, MA');
    INSERT INTO aviation.airport (iata, name, country, state, metro_area)
      SELECT 'F' || lpad(n::text, 2, '0'), 'Florida ' || n, 'United States', 'FL', 'Test, FL'
      FROM generate_series(0, 99) n;
    INSERT INTO aviation.airport (iata, name, country, state, metro_area)
      VALUES ('GAA', 'Georgia', 'United States', 'GA', 'Test, GA');
    INSERT INTO aviation.segment_month
    SELECT origin, 'ZZV', month::date, 'AA', '612', 1, 'F', 1, 1, 100000, passengers, 500, 1
    FROM (VALUES
      ('BOS', '2024-07-01', 30000), ('BOS', '2025-06-01', 20000),
      ('BOS', '2024-06-01', 70000), ('BOS', '2025-07-01', 70000),
      ('PVD', '2025-01-01', 12000), ('BDL', '2025-01-01', 12000),
      ('PWM', '2025-01-01', 10000), ('HYA', '2025-01-01', 9999),
      ('PDX', '2025-01-01', 40000), ('YHZ', '2025-01-01', 50000),
      ('DFW', '2025-01-01', 60000), ('DAL', '2025-01-01', 50000)
    ) AS v (origin, month, passengers)
    UNION ALL
    SELECT iata, 'ZZV', '2025-01-01', 'AA', '612', 1, 'F', 1, 1, 100000, 20000, 500, 1
    FROM aviation.airport WHERE state NOT IN ('MA', 'RI', 'CT', 'ME', 'OR', 'TX', 'OH')
    UNION ALL
    -- Every month is loaded, as in the real data.
    SELECT 'ZZV', 'BOS', month::date, 'AA', '612', 1, 'F', 1, 1, 10, 0, 500, 1
    FROM generate_series('2024-06-01'::timestamp, '2025-07-01', interval '1 month') AS month`);
}, 60_000);

afterAll(async () => {
  await db?.close();
});

describe('find_airports', () => {
  it('lists a region by size, then code, above the minimum, with its evidence', async () => {
    const result = await find({ region: 'New England' });
    // PWM is exactly at the minimum. HYA is one below it, and OWD has no traffic.
    expect(result.codes).toEqual(['BOS', 'BDL', 'PVD', 'PWM']);
    expect(result.data).toMatchObject({
      period: { from: '2024-07', to: '2025-06' },
      minimum_passengers: 10_000,
      excluded_below_minimum: 2,
    });
    // Only the two months inside the window count.
    expect(result.data.airports[0]).toEqual({
      iata: 'BOS',
      name: 'Boston Logan',
      state: 'MA',
      metro_area: 'Boston, MA',
      passengers: 50_000,
    });
    expect(result.sources).toEqual([
      { name: 'BTS T-100 Segment', data_through: '2025-06', fetched_at: '2025-09-10' },
    ]);
    expect(result.assumptions.join(' ')).toContain('Census division');
    expect(result.warnings).toEqual([]);
  });

  it('finds airports by state, and reports states without any', async () => {
    const result = await find({ states: ['OR', 'TX', 'QQ'] });
    expect(result.codes).toEqual(['DFW', 'DAL', 'PDX']);
    expect(result.warnings).toEqual(['No airports found for: QQ.']);
  });

  it.each([
    ['boston', ['BOS', 'PVD']], // not YHZ, which is foreign
    ['Dallas', ['DFW', 'DAL']],
    ['fort worth, tx', ['DFW', 'DAL']],
    ['Dallas/Fort Worth, TX', ['DFW', 'DAL']],
    ['Portland, OR', ['PDX']],
    ['Dallas-Fort Worth', ['DFW', 'DAL']],
    ['Dallas Ft. Worth', ['DFW', 'DAL']],
    ['Santa Ana, CA', ['LAX', 'SNA']],
    ['Newark', ['EWR', 'JFK']],
    ['Newark, NJ', ['EWR', 'JFK']],
    ['New York City', ['EWR', 'JFK']],
    ['New York, New York', ['EWR', 'JFK']],
    ['Los Angeles, California', ['LAX', 'SNA']],
    ['Washington DC', ['DCA']],
    ['Washington, D.C.', ['DCA']],
    ['St Louis', ['STL']],
    ['Saint Louis MO', ['STL']],
    ['Minneapolis-St. Paul', ['MSP']],
    ['Minneapolis-St. Paul, MN', ['MSP']],
    ['Fairbanks', ['FAI']],
    ['Charleston, West Virginia', ['CRW']],
    ['Winston-Salem', ['INT']],
    ['Guam', ['GUM']],
    ['Guam, GU', ['GUM']],
    ['Rota, MP', ['ROP']],
  ])('finds the metro area %s', async (metro, codes) => {
    const result = await find({ metro });
    expect(result.codes).toEqual(codes);
    expect(result.warnings).toEqual([]);
  });

  it('says when a city is only part of the metro area', async () => {
    expect((await find({ metro: 'Santa Ana' })).assumptions).toContain(
      'Covers the whole Los Angeles, CA metro area, which has an airport in "Santa Ana".',
    );
    expect((await find({ metro: 'Los Angeles' })).assumptions.join(' ')).not.toContain('Covers the whole');
  });

  it('finds Pacific territories by postal code', async () => {
    const result = await find({ states: ['GU', 'AS', 'MP'] });
    expect(result.codes).toEqual(['GUM', 'PPG', 'ROP']);
    expect(result.data.airports[0]).toMatchObject({ state: 'GU', metro_area: 'Guam, GU' });
    expect(result.warnings).toEqual([]);
    expect((await find({ region: 'US Territories' })).codes).toEqual(['GUM', 'PPG', 'ROP']);
  });

  it('warns when a city matches several metro areas', async () => {
    const result = await find({ metro: 'Portland' });
    expect(result.codes).toEqual(['PDX', 'PWM']);
    expect(result.warnings).toEqual([
      '"Portland" matches several metro areas: Portland, OR; Portland, ME.',
    ]);
  });

  it('warns when no airport reaches the minimum', async () => {
    const result = await find({ states: ['OH'] });
    expect(result.data).toMatchObject({ airports: [], excluded_below_minimum: 1 });
    expect(result.warnings).toHaveLength(1);
  });

  it('limits the list and says so', async () => {
    const result = await find({ states: ['FL', 'GA'] });
    expect(result.codes).toHaveLength(MAX_AIRPORTS);
    expect(result.data.excluded_below_minimum).toBe(0);
    expect(result.warnings[0]).toContain('100 largest of 101');
  });

  it.each([{ metro: 'Atlantis' }, { metro: '%' }, { metro: 'Salem' }, { metro: 'Newark, CA' }, { states: ['QQ'] }])(
    'returns NOT_FOUND for %j',
    async (args) => {
      expect(await tool.execute(args)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    },
  );

  it.each([
    {},
    { region: 'New England', metro: 'Boston' },
    { region: 'Midwest' },
    { states: [] },
    { states: ['Texas'] },
    { metro: ' ' },
  ])('rejects %j', (args) => {
    expect(tool.schema.safeParse(args).success).toBe(false);
  });

  it('is registered with a schema the model can read', () => {
    const registered = createTools(db).map(toOpenAITool);
    expect(registered.map((item) => item.function.name)).toContain('find_airports');
    expect(toOpenAITool(tool).function.parameters).toMatchObject({
      type: 'object',
      additionalProperties: false,
      properties: {
        region: { type: 'string', enum: expect.arrayContaining(['New England', 'US Territories']) },
        states: { type: 'array', maxItems: 60 },
        metro: { type: 'string' },
      },
    });
  });

  it('accepts exactly the regions in the database', async () => {
    const { rows } = await db.query<{ definition: string }>(
      `SELECT pg_get_expr(adbin, adrelid) AS definition FROM pg_attrdef
       WHERE adrelid = 'aviation.airport'::regclass`,
    );
    const stored = [...rows[0]!.definition.matchAll(/(?:THEN|ELSE) '([^']+)'/g)].map((m) => m[1]);
    const { properties } = toOpenAITool(tool).function.parameters as any;
    expect([...properties.region.enum].sort()).toEqual(stored.sort());
  });

  it('reports missing data as an error', async () => {
    await db.exec(`BEGIN; UPDATE aviation.ingest_run SET status = 'failed';`);
    try {
      expect(await tool.execute({ region: 'Pacific' })).toMatchObject({
        ok: false,
        error: { code: 'TOOL_ERROR', hint: expect.stringContaining('Do not retry') },
      });
    } finally {
      await db.exec('ROLLBACK');
    }
  });
});
