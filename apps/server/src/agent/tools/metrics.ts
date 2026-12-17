/** Figures per airport, shared by the tools so that they always agree. */

import { queryRows, type Db } from '../../ingest/db.js';
import { IS_PASSENGER_FLIGHT } from './figures.js';
import { toDates, type Period } from './period.js';

/** Passenger numbers in these months were far below normal. */
const COVID: Period = { from: '2020-03', to: '2021-12' };

export interface Traffic {
  passengers: number;
  seats: number;
  passenger_departures: number;
  cargo_departures: number;
}

export interface Delays {
  months: number;
  arrivals: number;
  late: number;
  /** Null if no cause was recorded. */
  late_air_traffic: number | null;
}

export async function trafficTotals(
  db: Db,
  period: Period,
  codes: readonly string[],
): Promise<Map<string, Traffic>> {
  const rows = await queryRows<Traffic & { iata: string }>(
    db,
    `SELECT origin AS iata,
            sum(passengers)::float8 AS passengers,
            sum(seats)::float8 AS seats,
            coalesce(sum(departures_performed) FILTER (WHERE is_passenger), 0)::float8
              AS passenger_departures,
            coalesce(sum(departures_performed) FILTER (WHERE NOT is_passenger), 0)::float8
              AS cargo_departures
     FROM (SELECT *, ${IS_PASSENGER_FLIGHT} AS is_passenger
           FROM aviation.segment_month
           WHERE month BETWEEN $1::date AND $2::date AND origin = ANY($3::text[])) s
     GROUP BY origin`,
    [...toDates(period), codes],
  );
  return new Map(rows.map(({ iata, ...totals }) => [iata, totals]));
}

export async function delayTotals(
  db: Db,
  period: Period,
  codes: readonly string[],
): Promise<Map<string, Delays>> {
  const rows = await queryRows<Delays & { iata: string }>(
    db,
    `SELECT iata, count(*)::int AS months,
            sum(arrivals)::float8 AS arrivals,
            sum(arrivals_late_15)::float8 AS late,
            sum(late_nas)::float8 AS late_air_traffic
     FROM aviation.delay_month
     WHERE month BETWEEN $1::date AND $2::date AND iata = ANY($3::text[])
     GROUP BY iata`,
    [...toDates(period), codes],
  );
  return new Map(rows.map(({ iata, ...totals }) => [iata, totals]));
}

export function overlapsCovid({ from, to }: Period): boolean {
  return from <= COVID.to && to >= COVID.from;
}

/** Average growth per year, as a share. Null if there were no passengers at the start. */
export function yearlyGrowth(start: number, end: number, years: number): number | null {
  return start > 0 ? (end / start) ** (1 / years) - 1 : null;
}
