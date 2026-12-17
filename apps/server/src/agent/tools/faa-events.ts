import { z } from 'zod';
import { storedCode } from '../../ingest/airport-codes.js';

/**
 * Active airport events, from the feed behind the FAA's own status page (nasstatus.faa.gov).
 * The FAA does not document this feed. Everything we read is checked, so that a change in it is
 * reported as "unavailable" and never as "no delays".
 */
const FEED_URL = 'https://nasstatus.faa.gov/api/airport-events';
const TIMEOUT_MS = 5_000;
const CACHE_MS = 2 * 60_000;

const text = z.string().nullable();
const time = z.string().datetime().nullable();
const minutes = z.number().nonnegative();

const restriction = z.object({ text: z.string(), startTime: time, endTime: time }).nullable();
const averageDelay = z
  .object({ averageDelay: minutes, trend: text, reason: text })
  .nullable();

/** Every event is null when it is not active. A missing one means that the feed has changed. */
const airportEvents = z.object({
  groundStop: z
    .object({
      impactingCondition: text,
      startTime: time,
      endTime: time,
      probabilityOfExtension: text,
    })
    .nullable(),
  groundDelay: z
    .object({ impactingCondition: text, avgDelay: minutes, startTime: time, endTime: time })
    .nullable(),
  arrivalDelay: averageDelay,
  departureDelay: averageDelay,
  airportClosure: restriction,
  /** In practice, closures that apply only to some aircraft. */
  freeForm: restriction,
  deicing: z.object({}).nullable(),
});

const feed = z.array(z.object({ airportId: z.string().min(1) }).passthrough()).max(5_000);

export type AirportEvents = z.infer<typeof airportEvents>;

export interface LiveOptions {
  fetch?: typeof fetch;
  now?: () => Date;
}

export interface FaaEvents {
  checkedAt: Date;
  /** Events at one airport by FAA code, or undefined if the feed does not list it. */
  at(faaCode: string): AirportEvents | undefined;
}

/**
 * Returns a function that loads the feed. Calls share one copy for 2 minutes. It throws if the
 * feed cannot be read, and so does `at` if the airport's events have an unknown form.
 */
export function createFaaClient({ fetch: fetchFeed = fetch, now = () => new Date() }: LiveOptions) {
  let cached: FaaEvents | undefined;
  let loading: Promise<FaaEvents> | undefined;

  const load = async (): Promise<FaaEvents> => {
    const response = await fetchFeed(FEED_URL, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) throw new Error(`FAA status feed returned HTTP ${response.status}`);
    const airports = feed.parse(await response.json());
    return {
      checkedAt: now(),
      at(faaCode) {
        const airport = airports.find(({ airportId }) => storedCode(airportId) === faaCode);
        return airport && airportEvents.parse(airport);
      },
    };
  };

  return async (): Promise<FaaEvents> => {
    if (cached && now().getTime() - cached.checkedAt.getTime() < CACHE_MS) return cached;
    loading ??= load().finally(() => {
      loading = undefined;
    });
    // Failures are not cached, and an old copy is not used in their place.
    cached = await loading;
    return cached;
  };
}
