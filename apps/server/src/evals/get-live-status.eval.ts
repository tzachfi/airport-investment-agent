import { PGlite } from '@electric-sql/pglite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getLiveStatusTool } from '../agent/tools/get-live-status.js';
import { createTools, toOpenAITool } from '../agent/tools/registry.js';
import { migrate } from '../db/migrate.js';

let db: PGlite;
let now: Date;

const NO_EVENTS = {
  groundStop: null, groundDelay: null, airportClosure: null, freeForm: null,
  arrivalDelay: null, departureDelay: null, airportConfig: null, deicing: null,
};

/** Entries of the real feed on 2026-12-17, without fields we do not read. */
const REAL_FEED = [
  {
    ...NO_EVENTS,
    airportId: 'LAX',
    freeForm: {
      startTime: '2026-05-27T18:26:00Z', endTime: '2027-05-28T16:00:00Z', notamNumber: 277,
      text: 'TO NON SKED TRANSIENT GA ACFT EXC 24HR PPR CTC ATLANTIC AVIATION 310-258-9884 OR SIGNATURE AVIATION 310-410-9605',
    },
  },
  {
    ...NO_EVENTS,
    airportId: 'SNA',
    airportClosure: {
      startTime: '2026-12-16T07:30:00Z', endTime: '2026-12-18T14:15:00Z', notamNumber: 44,
      text: 'DLY 0730-1415',
    },
  },
];

const respond = (body: unknown, status = 200) =>
  vi.fn(async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));

const toolWith = (fetch: any) => getLiveStatusTool(db, { fetch, now: () => now });

async function status(code: string, events: unknown) {
  const body = Array.isArray(events) ? events : [{ ...NO_EVENTS, airportId: code, ...(events as object) }];
  const result = await toolWith(respond(body)).execute({ code });
  if (!result.ok) throw new Error(result.error.message);
  return { ...result, data: result.data as any };
}

beforeAll(async () => {
  db = new PGlite();
  await migrate(db);
  await db.exec(`
    INSERT INTO aviation.airport (iata, faa_code, name, country, state) VALUES
      ('LAX', 'LAX', 'Los Angeles International', 'United States', 'CA'),
      ('SNA', 'SNA', 'John Wayne', 'United States', 'CA'),
      ('SFO', 'SFO', 'San Francisco International', 'United States', 'CA'),
      ('SPN', 'GSN', 'Saipan International', 'United States', 'TT'),
      ('PBI', 'PBI', 'Palm Beach International', 'United States', 'FL'),
      ('CVG', NULL, 'Cincinnati, OH', 'United States', 'OH'),
      ('BLD', 'BVU', 'Boulder City Municipal', 'United States', 'NV'),
      ('BVU', NULL, 'Beluga, AK', 'United States', 'AK'),
      ('NRT', NULL, 'Tokyo Narita', 'Japan', NULL);`);
}, 60_000);

afterAll(async () => {
  await db?.close();
});

beforeEach(() => {
  now = new Date('2026-12-17T11:44:24Z');
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('get_live_status', () => {
  it('reports no active delays for an airport that is not in the feed', async () => {
    const result = await status('SFO', REAL_FEED);
    expect(result.data).toEqual({
      airport: expect.objectContaining({ iata: 'SFO' }),
      status: 'no_active_events',
      message: 'No active FAA delays reported.',
      checked_at: '2026-12-17 11:44 UTC',
    });
    expect(result.sources).toEqual([
      {
        name: 'FAA NAS Status (nasstatus.faa.gov)',
        data_through: '2026-12-17 11:44 UTC',
        fetched_at: '2026-12-17 11:44 UTC',
      },
    ]);
    expect(result.assumptions.join(' ')).toContain('snapshot');
  });

  it('does not show a notice for some aircraft as a closure', async () => {
    const { data } = await status('LAX', REAL_FEED);
    expect(data.status).toBe('no_active_events');
    expect(data).not.toHaveProperty('closures');
    expect(data.notices).toEqual([
      {
        text: expect.stringMatching(/^Closed TO NON SKED TRANSIENT GA/),
        start: '2026-05-27 18:26 UTC',
        end: '2027-05-28 16:00 UTC',
      },
    ]);
  });

  it('explains a closure that applies only at some hours of the day', async () => {
    const { data } = await status('SNA', REAL_FEED);
    expect(data).toMatchObject({ status: 'events_reported' });
    expect(data.closures).toEqual([
      {
        text: 'Closed DLY 0730-1415',
        start: '2026-12-16 07:30 UTC',
        end: '2026-12-18 14:15 UTC',
        closed_daily: '07:30 to 14:15 UTC, open at other times',
        active_now: true,
      },
    ]);
  });

  it('reports each type of delay', async () => {
    const times = { startTime: '2026-12-17T10:00:00Z', endTime: '2026-12-17T15:00:00Z' };
    const { data, warnings } = await status('SFO', {
      groundStop: { impactingCondition: 'low ceilings', probabilityOfExtension: 'MEDIUM', ...times },
      groundDelay: {
        impactingCondition: 'wind', avgDelay: 47.6, ...times, startTime: '2026-12-17T13:00:00Z',
      },
      arrivalDelay: { averageDelay: 30, trend: 'increasing', reason: 'volume' },
      departureDelay: { averageDelay: 15, trend: 'decreasing', reason: null },
      deicing: { eventTime: '2026-12-17T09:00:00Z' },
    });
    const shown = { start: '2026-12-17 10:00 UTC', end: '2026-12-17 15:00 UTC' };
    expect(data).toMatchObject({
      status: 'events_reported',
      ground_stop: { reason: 'low ceilings', probability_of_extension: 'MEDIUM', ...shown },
      ground_delay: { reason: 'wind', average_minutes: 48, start: '2026-12-17 13:00 UTC', upcoming: true },
      arrival_delay: { reason: 'volume', average_minutes: 30, trend: 'increasing' },
      departure_delay: { reason: null, average_minutes: 15, trend: 'decreasing' },
      deicing: true,
    });
    expect(data.ground_stop).not.toHaveProperty('upcoming');
    expect(data).not.toHaveProperty('message');
    expect(warnings).toEqual([]);
  });

  it('leaves out events that have ended', async () => {
    const times = { startTime: '2026-12-17T08:00:00Z', endTime: '2026-12-17T11:00:00Z' };
    const { data } = await status('SFO', {
      groundStop: { impactingCondition: 'wind', probabilityOfExtension: null, ...times },
      airportClosure: { text: '', ...times },
      freeForm: { text: 'TO V-22 VTOL', ...times },
    });
    expect(data.status).toBe('no_active_events');
    expect(data).not.toHaveProperty('notices');
  });

  it.each([
    ['inside the daily hours', 'DLY 0730-1415', '2026-12-17T11:44:00Z', true],
    ['at the first minute', 'DLY 0730-1415', '2026-12-17T07:30:00Z', true],
    ['at the last minute', 'DLY 0730-1415', '2026-12-17T14:15:00Z', false],
    ['outside the daily hours', 'DLY 0730-1415', '2026-12-17T20:00:00Z', false],
    ['before midnight', 'DLY 2200-0600', '2026-12-17T23:00:00Z', true],
    ['after midnight', 'DLY 2200-0600', '2026-12-17T05:00:00Z', true],
    ['in the day, if closed overnight', 'DLY 2200-0600', '2026-12-17T12:00:00Z', false],
    ['for the whole period', '', '2026-12-17T12:00:00Z', true],
    ['before it starts', '', '2026-12-15T12:00:00Z', false],
    ['with other limits', 'SAT SUN 0400-1000', '2026-12-17T12:00:00Z', null],
  ])('says whether a closure applies %s', async (_, text, time, expected) => {
    now = new Date(time);
    const closure = { text, startTime: '2026-12-16T07:30:00Z', endTime: '2026-12-18T14:15:00Z' };
    const { data, warnings } = await status('SNA', { airportClosure: closure });
    expect(data.closures).toHaveLength(1);
    expect(data.closures[0].active_now).toBe(expected);
    expect(warnings).toHaveLength(expected === null ? 1 : 0);
  });

  it('treats a notice that does not name flights as a possible closure', async () => {
    const { data } = await status('SNA', {
      freeForm: { text: 'DUE TO SNOW', startTime: '2026-12-17T08:00:00Z', endTime: null },
    });
    expect(data.closures).toEqual([
      { text: 'Closed DUE TO SNOW', start: '2026-12-17 08:00 UTC', end: null, active_now: null },
    ]);
  });

  it.each([
    ['a timeout', vi.fn(async () => { throw new DOMException('timed out', 'TimeoutError'); })],
    ['a server error', respond('Bad gateway', 502)],
    ['a page instead of JSON', respond('<html></html>')],
    ['another structure', respond({ events: [] })],
    ['a missing event field', respond([{ airportId: 'SFO' }])],
    ['a renamed delay field', respond([
      { ...NO_EVENTS, airportId: 'SFO', arrivalDelay: { delayMinutes: 30, trend: null, reason: null } },
    ])],
  ])('is unavailable, not free of delays, after %s', async (_, fetch) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const result: any = await toolWith(fetch).execute({ code: 'SFO' });
    expect(result).toMatchObject({ ok: true, data: { status: 'unavailable' }, sources: [] });
    expect(result.data).not.toHaveProperty('checked_at');
    expect(result.warnings[0]).toContain('Do not say that there are no delays');
  });

  it('shares one request for 2 minutes, also between simultaneous calls', async () => {
    const fetch = respond(REAL_FEED);
    const tool = toolWith(fetch);
    await Promise.all([tool.execute({ code: 'SFO' }), tool.execute({ code: 'LAX' })]);
    now = new Date(now.getTime() + 119_000);
    const cached: any = await tool.execute({ code: 'SNA' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(cached.data.checked_at).toBe('2026-12-17 11:44 UTC');

    now = new Date(now.getTime() + 1_000);
    const fresh: any = await tool.execute({ code: 'SNA' });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fresh.data.checked_at).toBe('2026-12-17 11:46 UTC');
  });

  it('tries again after a failure, and does not fall back to old data', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetch = respond(REAL_FEED);
    const tool = toolWith(fetch);
    await tool.execute({ code: 'SFO' });
    now = new Date(now.getTime() + 180_000);
    fetch.mockResolvedValueOnce(new Response('', { status: 500 }));
    expect(await tool.execute({ code: 'SFO' })).toMatchObject({ data: { status: 'unavailable' } });
    expect(await tool.execute({ code: 'SFO' })).toMatchObject({ data: { status: 'no_active_events' } });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('matches airports by their FAA code', async () => {
    const at = (airportId: string) => [{ ...NO_EVENTS, airportId, deicing: {} }];
    expect((await status('SPN', at('GSN'))).data.deicing).toBe(true);
    expect((await status('CVG', at('CVG'))).data.deicing).toBe(true);
    expect((await status('PBI', at('DJT'))).data.deicing).toBe(true);
    expect((await status('BLD', at('BVU'))).data.deicing).toBe(true);
    // BVU is the FAA code of Boulder City, so Beluga must not get its status.
    expect((await status('BVU', at('BVU'))).data.status).toBe('unavailable');
  });

  it('rejects unknown and foreign airports without calling the FAA', async () => {
    const fetch = respond(REAL_FEED);
    for (const code of ['ZZZ', 'NRT']) {
      expect(await toolWith(fetch).execute({ code })).toMatchObject({
        ok: false, error: { code: 'NOT_FOUND' },
      });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('is registered, with a schema the model can read', () => {
    const tool = createTools(db).find(({ name }) => name === 'get_live_status')!;
    expect(toOpenAITool(tool).function.parameters).toMatchObject({
      type: 'object', required: ['code'], properties: { code: { type: 'string' } },
    });
    for (const args of [{}, { code: 'Boston' }, { code: 'BOS', extra: 1 }]) {
      expect(tool.schema.safeParse(args).success).toBe(false);
    }
  });
});
