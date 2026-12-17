import { z } from 'zod';
import { queryRows, type Db } from '../../ingest/db.js';
import type { AgentTool, ToolResult } from '../types.js';
import { createFaaClient, type AirportEvents, type LiveOptions } from './faa-events.js';
import { airportCode, findUsAirports } from './places.js';

const STATUS_PAGE = 'nasstatus.faa.gov';

const input = z.object({ code: airportCode.describe('IATA code of one US airport.') }).strict();

type Input = z.infer<typeof input>;

interface Closure {
  text: string;
  start: string | null;
  end: string | null;
  /** Set if the airport closes only at these hours of each day in the period. */
  closed_daily?: string;
  /** Null if the text has a limit that the code cannot read. */
  active_now: boolean | null;
  upcoming?: true;
}

export function getLiveStatusTool(db: Db, options: LiveOptions = {}): AgentTool<Input> {
  const now = options.now ?? (() => new Date());
  const loadEvents = createFaaClient(options);

  return {
    name: 'get_live_status',
    description:
      'Current delays, ground stops and closures at one US airport, from the FAA. ' +
      'Use only for questions about conditions right now. ' +
      'Do not use for rankings, investment scoring or typical congestion. ' +
      'For several airports, call it once for each.',
    schema: input,
    async execute({ code }) {
      const found = await findUsAirports(db, [code]);
      if (!found.ok) return found;
      const airport = found.airports[0]!;

      const faaCode = await faaCodeOf(db, code);
      if (!faaCode) return unavailable(airport, `The FAA code of ${code} is not known.`);

      let events: AirportEvents | undefined;
      let checkedAt: string;
      try {
        const feed = await loadEvents();
        events = feed.at(faaCode);
        checkedAt = toUtc(feed.checkedAt.toISOString());
      } catch (error) {
        console.error('FAA live status failed', error);
        return unavailable(airport, 'The FAA live status could not be read.');
      }

      const { active, notices, warnings } = describe(events, now());
      const reported = Object.keys(active).length > 0;
      return {
        ok: true,
        data: {
          airport,
          status: reported ? 'events_reported' : 'no_active_events',
          ...(!reported && { message: 'No active FAA delays reported.' }),
          checked_at: checkedAt,
          ...active,
          ...(notices.length > 0 && { notices }),
        },
        sources: [
          { name: `FAA NAS Status (${STATUS_PAGE})`, data_through: checkedAt, fetched_at: checkedAt },
        ],
        assumptions: [
          'This is a snapshot of the moment it was checked, not the typical level of congestion. All times are UTC.',
          'The FAA lists only events reported to it. An airport without events can still be busy, and single flights can still be late.',
          ...(notices.length > 0
            ? ['Notices restrict only the flights they name. They do not close the airport.']
            : []),
        ],
        warnings,
      };
    },
  };
}

/** The airport's code in the FAA feed. Undefined if its IATA code is another airport's FAA code. */
async function faaCodeOf(db: Db, code: string): Promise<string | undefined> {
  const [row] = await queryRows<{ faa_code: string | null; taken: boolean }>(
    db,
    `SELECT faa_code,
            EXISTS (SELECT 1 FROM aviation.airport b WHERE b.faa_code = a.iata) AS taken
     FROM aviation.airport a WHERE iata = $1`,
    [code],
  );
  return row?.faa_code ?? (row?.taken ? undefined : code);
}

function describe(events: AirportEvents | undefined, now: Date) {
  const active: Record<string, unknown> = {};
  const notices: { text: string; start: string | null; end: string | null }[] = [];
  const warnings: string[] = [];
  if (!events) return { active, notices, warnings };

  const { groundStop, groundDelay, arrivalDelay, departureDelay, airportClosure, freeForm } = events;
  if (groundStop && !hasEnded(groundStop, now)) {
    active.ground_stop = {
      reason: groundStop.impactingCondition,
      ...period(groundStop, now),
      probability_of_extension: groundStop.probabilityOfExtension,
    };
  }
  if (groundDelay && !hasEnded(groundDelay, now)) {
    active.ground_delay = {
      reason: groundDelay.impactingCondition,
      average_minutes: Math.round(groundDelay.avgDelay),
      ...period(groundDelay, now),
    };
  }
  for (const [name, delay] of [
    ['arrival_delay', arrivalDelay],
    ['departure_delay', departureDelay],
  ] as const) {
    if (delay) {
      active[name] = {
        reason: delay.reason,
        average_minutes: Math.round(delay.averageDelay),
        trend: delay.trend,
      };
    }
  }
  if (events.deicing) active.deicing = true;

  // "TO ..." names the flights that are not allowed. Without it, the text may be a real closure.
  const isNotice = freeForm !== null && /^TO /i.test(freeForm.text.trim());
  if (isNotice && !hasEnded(freeForm, now)) {
    notices.push({ text: `Closed ${freeForm.text.trim()}`, ...period(freeForm, now) });
  }
  const closures = [airportClosure, isNotice ? null : freeForm].flatMap((closure): Closure[] =>
    closure && !hasEnded(closure, now)
      ? [
          {
            text: `Closed ${closure.text.trim()}`.trim(),
            ...period(closure, now),
            ...closedDaily(closure.text),
            active_now: isClosed(closure, now),
          },
        ]
      : [],
  );
  if (closures.length > 0) active.closures = closures;
  if (closures.some((closure) => closure.active_now === null)) {
    warnings.push(
      'The text of a closure has a limit that could not be read. Quote the text, and do not say whether the airport is closed now.',
    );
  }
  return { active, notices, warnings };
}

interface Times {
  startTime: string | null;
  endTime: string | null;
}

function hasEnded({ endTime }: Times, now: Date): boolean {
  return endTime !== null && new Date(endTime) <= now;
}

function isUpcoming({ startTime }: Times, now: Date): boolean {
  return startTime !== null && new Date(startTime) > now;
}

function period(times: Times, now: Date) {
  return {
    start: times.startTime && toUtc(times.startTime),
    end: times.endTime && toUtc(times.endTime),
    ...(isUpcoming(times, now) && { upcoming: true as const }),
  };
}

/** "DLY 0730-1415" closes the airport at these hours (UTC) of every day. */
function dailyHours(text: string): { from: string; to: string } | undefined {
  const [, from, to] = /^DLY ([0-2]\d[0-5]\d)-([0-2]\d[0-5]\d)$/i.exec(text.trim()) ?? [];
  return from && to ? { from: clock(from), to: clock(to) } : undefined;
}

function closedDaily(text: string) {
  const hours = dailyHours(text);
  return hours && { closed_daily: `${hours.from} to ${hours.to} UTC, open at other times` };
}

/** "0730" to "07:30" */
function clock(digits: string): string {
  return `${digits.slice(0, 2)}:${digits.slice(2)}`;
}

/** Closures can apply for the whole period, or only at some hours of each day. */
function isClosed(closure: Times & { text: string }, now: Date): boolean | null {
  if (isUpcoming(closure, now)) return false;
  if (closure.text.trim() === '') return true;
  const hours = dailyHours(closure.text);
  if (!hours) return null;
  const { from, to } = hours;
  const time = now.toISOString().slice(11, 16);
  // Hours such as 22:00 to 06:00 cross midnight.
  return from < to ? time >= from && time < to : time >= from || time < to;
}

/** "2026-12-16 07:30 UTC" */
function toUtc(iso: string): string {
  return `${new Date(iso).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function unavailable(airport: unknown, message: string): ToolResult {
  return {
    ok: true,
    data: { airport, status: 'unavailable', message },
    sources: [],
    assumptions: [],
    warnings: [
      `The current status is unknown. Do not say that there are no delays. The user can check ${STATUS_PAGE}.`,
    ],
  };
}
