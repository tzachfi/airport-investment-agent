import { z } from 'zod';
import { queryRows, type Db } from '../../ingest/db.js';
import type { AgentTool } from '../types.js';
import { IS_PASSENGER_FLIGHT, ratio, round1, toPercent } from './figures.js';
import { checkPeriod, periodFields, resolvePeriod, toDates, type Period } from './period.js';
import { airportCode, findUsAirports } from './places.js';

/** Also used by the view aviation.airport_year_metrics. Change both together. */
const LONG_HAUL_MILES = 3000;
const MAX_ROUTES = 5;
/** Warn if counting cargo flights moves the long-haul share by this many percentage points. */
const CARGO_EFFECT_POINTS = 5;

/** First distance of each band. They do not depend on what counts as long haul. */
const BAND_STARTS = [0, 500, 1500, 2500, 3000, 4000] as const;

const input = z
  .object({
    code: airportCode.describe('IATA code of one US airport.'),
    long_haul_miles: z
      .number()
      .int()
      .min(500)
      .max(10_000)
      .optional()
      .describe(
        `Shortest distance that counts as long haul. Leave out for ${LONG_HAUL_MILES}, unless the user gives a distance.`,
      ),
    ...periodFields,
  })
  .strict()
  .superRefine(checkPeriod);

type Input = z.infer<typeof input>;

/** Departures to one destination, for either passenger or cargo flights. */
interface Route {
  destination: string;
  name: string;
  country: string;
  distance_miles: number;
  is_passenger: boolean;
  departures: number;
}

export function getRouteMixTool(db: Db): AgentTool<Input> {
  return {
    name: 'get_route_mix',
    description:
      'Shows how far the flights from one US airport go: the percentage that is long haul, ' +
      'the split over distance bands, and the busiest long-haul routes. ' +
      'Passenger and cargo flights are counted separately. ' +
      'Uses the latest 12 months unless from and to are set. Data is monthly. ' +
      'To compare airports, call it once for each.',
    schema: input,
    async execute({ code, long_haul_miles: requestedMiles, from, to }) {
      const longHaulMiles = requestedMiles ?? LONG_HAUL_MILES;

      const found = await findUsAirports(db, [code]);
      if (!found.ok) return found;
      const resolved = await resolvePeriod(
        db,
        ['bts_t100_segment'],
        from && to ? { from, to } : undefined,
      );
      if (resolved.status !== 'ok') return resolved.result;
      const { period, sources } = resolved;
      const warnings = [...resolved.warnings];

      const routes = await departuresByRoute(db, code, period);
      const passengerRoutes = routes.filter((route) => route.is_passenger);
      const isLongHaul = (route: Route) => route.distance_miles >= longHaulMiles;
      const summarize = (flights: Route[]) => {
        const departures = countDepartures(flights);
        const longHaul = countDepartures(flights.filter(isLongHaul));
        return {
          departures,
          long_haul_departures: longHaul,
          long_haul_share_pct: toPercent(ratio(longHaul, departures)),
        };
      };
      const passenger = summarize(passengerRoutes);
      const all = summarize(routes);

      if (passenger.long_haul_share_pct === null) {
        warnings.push(
          `${code} has no passenger departures in this period, so its long-haul share is unknown.`,
        );
      } else if (
        // The rounded values, so the warning agrees with the figures shown.
        Math.abs(round1(all.long_haul_share_pct! - passenger.long_haul_share_pct)) >=
        CARGO_EFFECT_POINTS
      ) {
        warnings.push(
          `Cargo flights change the answer at ${code}: the long-haul share is ` +
            `${passenger.long_haul_share_pct}% of passenger flights, but ` +
            `${all.long_haul_share_pct}% of all flights. Report both.`,
        );
      }

      return {
        ok: true,
        data: {
          airport: found.airports[0],
          period,
          long_haul_miles: longHaulMiles,
          passenger_flights: passenger,
          cargo_flights: summarize(routes.filter((route) => !route.is_passenger)),
          all_flights: all,
          distance_bands: BAND_STARTS.map((start, i) => {
            const end = BAND_STARTS[i + 1] ?? Infinity;
            const departures = countDepartures(
              passengerRoutes.filter(
                ({ distance_miles }) => distance_miles >= start && distance_miles < end,
              ),
            );
            return {
              miles: bandLabel(start, end),
              departures,
              share_pct: toPercent(ratio(departures, passenger.departures)),
            };
          }),
          top_long_haul_routes: passengerRoutes
            .filter(isLongHaul)
            .slice(0, MAX_ROUTES)
            .map(({ is_passenger: _, ...route }) => route),
        },
        sources,
        assumptions: [
          requestedMiles === undefined
            ? `Long haul means ${miles(longHaulMiles)} or more. This is our definition, not an official one.`
            : `Long haul means ${miles(longHaulMiles)} or more, as requested.`,
          'Shares count departing flights, not passengers. Distance bands and routes cover passenger flights only.',
          'Distance is measured between the airports of each nonstop flight. A trip with a stop counts as separate flights.',
        ],
        warnings,
      };
    },
  };
}

/** Busiest first. Ties are in IATA order. */
async function departuresByRoute(db: Db, code: string, period: Period): Promise<Route[]> {
  return queryRows<Route>(
    db,
    `SELECT s.dest AS destination, a.name, a.country, max(s.distance_miles) AS distance_miles,
            s.is_passenger, sum(s.departures_performed)::float8 AS departures
     FROM (SELECT *, ${IS_PASSENGER_FLIGHT} AS is_passenger
           FROM aviation.segment_month
           WHERE month BETWEEN $1::date AND $2::date AND origin = $3) s
     JOIN aviation.airport a ON a.iata = s.dest
     GROUP BY s.dest, a.name, a.country, s.is_passenger
     HAVING sum(s.departures_performed) > 0
     ORDER BY departures DESC, s.dest COLLATE "C"`,
    [...toDates(period), code],
  );
}

function countDepartures(routes: Route[]): number {
  return routes.reduce((sum, route) => sum + route.departures, 0);
}

function bandLabel(start: number, end: number): string {
  if (start === 0) return `under ${end.toLocaleString('en-US')}`;
  if (end === Infinity) return `${start.toLocaleString('en-US')} or more`;
  return `${start.toLocaleString('en-US')} to ${(end - 1).toLocaleString('en-US')}`;
}

function miles(value: number): string {
  return `${value.toLocaleString('en-US')} miles`;
}
