import { z } from 'zod';
import { queryRows, type Db } from '../../ingest/db.js';
import { DEMAND_VARIATION, MAX_LOAD_FACTOR, turnedAway } from '../../scoring/spill.js';
import type { AgentTool, ToolSource } from '../types.js';
import { knownLimits } from './constraints.js';
import { IS_PASSENGER_FLIGHT, ratio, round1, roundEstimate, toPercent } from './figures.js';
import { delayTotals } from './metrics.js';
import { PEER_MINIMUM_PASSENGERS, peerCodes, percentile } from './peers.js';
import { checkPeriod, countMonths, periodFields, resolvePeriod, toDates, type Period } from './period.js';
import { airportCode, findUsAirports } from './places.js';

const MAX_ROUTES = 5;
const FORECAST_YEARS = 5;
const DWELL_TIME_STUDY =
  'https://orbilu.uni.lu/bitstream/10993/63566/1/Airport_Dwell_Time%202024-05-07%20Resubmission%20R1.pdf';

const input = z
  .object({
    code: airportCode.describe('IATA code of one US airport.'),
    ...periodFields,
  })
  .strict()
  .superRefine(checkPeriod);

type Input = z.infer<typeof input>;

/** Passenger flights of one airline on one route in one month. */
interface Flights {
  origin: string;
  destination: string;
  passengers: number;
  seats: number;
}

interface Estimate {
  passengers: number;
  seats: number;
  low: number;
  high: number;
}

export function estimateUnmetDemandTool(db: Db): AgentTool<Input> {
  return {
    name: 'estimate_unmet_demand',
    description:
      'Estimates the unmet flight demand at one US airport: how many passengers were turned away ' +
      'from full flights, always as a range. Also gives what helps to explain it: the fullest routes, ' +
      'causes of delays, what limits the airport if known, and the FAA passenger forecast. ' +
      'Includes how much longer departure delays keep passengers in the terminal. ' +
      'Uses the latest 12 months unless from and to are set. Data is monthly.',
    schema: input,
    async execute({ code, from, to }) {
      const found = await findUsAirports(db, [code]);
      if (!found.ok) return found;
      const resolved = await resolvePeriod(
        db,
        ['bts_t100_segment', 'bts_on_time'],
        from && to ? { from, to } : undefined,
      );
      if (resolved.status !== 'ok') return resolved.result;
      const { period } = resolved;
      const sources = [...resolved.sources];
      const warnings = [...resolved.warnings];

      const peers = await peerCodes(db, resolved.coverage.bts_t100_segment!);
      const flights = await passengerFlights(db, period, [...new Set([...peers, code])]);
      const airports = estimateBy(flights, ({ origin }) => origin);
      const own = airports.get(code);
      const lowShare = (iata: string) => ratio(airports.get(iata)?.low, airports.get(iata)?.passengers);
      if (!own) {
        warnings.push(`${code} has no passenger flights in this period, so nothing can be estimated.`);
      }

      const delays = (await delayTotals(db, period, [code])).get(code);
      const months = countMonths(period);
      if (!delays) {
        warnings.push(`${code} has no on-time data in this period, so its delays are unknown.`);
      } else if (delays.months < months) {
        warnings.push(`On-time data for ${code} covers only ${delays.months} of ${months} months.`);
      }
      if (delays && delays.departure_months < delays.months) {
        warnings.push(
          `Departure delays for ${code} are loaded for only ${delays.departure_months} of ${months} months.`,
        );
      }

      const limit = (await knownLimits(db, [code])).get(code) ?? null;
      if (!limit) {
        warnings.push(
          `Not researched yet: whether the terminal, the runways or regulation limits ${code}. Say that this is unknown.`,
        );
      }

      const forecast = await passengerForecast(db, code, period);
      if (forecast) sources.push(forecast.source);
      else warnings.push(`The FAA forecast has no figures for ${code}.`);

      const averageDelay = ratio(delays?.departure_delay_minutes, delays?.departures ?? undefined);
      const causeShare = (late: number | null | undefined) => toPercent(ratio(late, delays?.arrivals));
      return {
        ok: true,
        data: {
          airport: found.airports[0],
          period,
          traffic: own && {
            passengers: own.passengers,
            seats: own.seats,
            load_factor_pct: toPercent(ratio(own.passengers, own.seats)),
          },
          unmet_demand: own && {
            low: describe(own.low, own.passengers),
            high: describe(own.high, own.passengers),
            national_percentile: percentile(lowShare(code), peers.map(lowShare)),
          },
          fullest_routes: await fullestRoutes(db, flights.filter(({ origin }) => origin === code)),
          likely_causes: {
            known_limit: limit,
            late_arrivals: delays && {
              late_share_pct: causeShare(delays.late),
              by_cause_pct: {
                air_traffic_system: causeShare(delays.late_air_traffic),
                airline: causeShare(delays.late_airline),
                late_previous_flight: causeShare(delays.late_previous_flight),
                extreme_weather: causeShare(delays.late_weather),
                security: causeShare(delays.late_security),
              },
            },
          },
          departure_delays:
            averageDelay === null
              ? null
              : {
                  average_minutes: round1(averageDelay),
                  late_share_pct: toPercent(
                    ratio(delays!.departures_late, delays!.departures ?? undefined),
                  ),
                  extra_passenger_hours: own && roundEstimate((own.passengers * averageDelay) / 60),
                },
          faa_forecast: forecast?.data ?? null,
        },
        sources,
        assumptions: [
          'Unmet demand cannot be measured. This estimates passengers turned away from full flights with the airline "spill" model, for each airline, route and month.',
          `The range comes from how much demand varies between flights, which this data does not show. It assumes a standard deviation of ${DEMAND_VARIATION.low * 100}% to ${DEMAND_VARIATION.high * 100}% of average demand, the typical range in MIT airline management course notes. Studies warn that estimating demand this way is imprecise.`,
          `Flights more than ${MAX_LOAD_FACTOR * 100}% full count as ${MAX_LOAD_FACTOR * 100}% full, because the model is unstable above that.`,
          'Many turned-away passengers take another flight, so they are not all lost to the airport. People who never tried to book, because of high fares or missing routes, are not counted.',
          `The national percentile compares the low estimate, as a share of passengers carried, with US airports of at least ${PEER_MINIMUM_PASSENGERS.toLocaleString('en-US')} departing passengers in the latest 12 months. Comparing airports is more reliable than the estimates themselves.`,
          'A larger terminal does not fix a runway or regulatory limit.',
          'A late flight is 15 or more minutes late. Each cause is a share of all arrivals. On-time data covers only airlines that report to BTS.',
          `Extra passenger-hours are the passengers times the average departure delay. This is an upper estimate, because some passengers wait at home or on the plane. It is not unmet demand. We have no sales data, so its value is unknown. A 2024 study of US airports linked 10% more time in the terminal to about 8% more food and beverage revenue and 6% more retail revenue, and found that departure delays add to that time. But its authors consider an average delay of about 12 minutes too short for much extra spending (${DWELL_TIME_STUDY}).`,
          'The FAA forecast is future demand. It is not part of the estimate.',
        ],
        warnings,
      };
    },
  };
}

function describe(estimate: number, carried: number) {
  return {
    passengers: roundEstimate(estimate),
    share_of_carried_pct: toPercent(ratio(estimate, carried)),
  };
}

async function passengerFlights(
  db: Db,
  period: Period,
  codes: readonly string[],
): Promise<Flights[]> {
  return queryRows<Flights>(
    db,
    `SELECT origin, dest AS destination,
            sum(passengers)::float8 AS passengers, sum(seats)::float8 AS seats
     FROM aviation.segment_month
     WHERE month BETWEEN $1::date AND $2::date AND origin = ANY($3::text[])
       AND ${IS_PASSENGER_FLIGHT}
     GROUP BY origin, dest, month, carrier
     HAVING sum(seats) > 0
     -- A fixed order, so that adding up gives the same result each time.
     ORDER BY origin COLLATE "C", dest COLLATE "C", month, carrier COLLATE "C"`,
    [...toDates(period), codes],
  );
}

function estimateBy(
  flights: readonly Flights[],
  key: (flights: Flights) => string,
): Map<string, Estimate> {
  const totals = new Map<string, Estimate>();
  for (const row of flights) {
    const total = totals.get(key(row)) ?? { passengers: 0, seats: 0, low: 0, high: 0 };
    total.passengers += row.passengers;
    total.seats += row.seats;
    total.low += turnedAway(row.passengers, row.seats, DEMAND_VARIATION.low);
    total.high += turnedAway(row.passengers, row.seats, DEMAND_VARIATION.high);
    totals.set(key(row), total);
  }
  return totals;
}

/** The routes that add most to the low estimate. Ties are in IATA order. */
async function fullestRoutes(db: Db, flights: readonly Flights[]) {
  const top = [...estimateBy(flights, ({ destination }) => destination)]
    .filter(([, { low }]) => low >= 0.5)
    .sort(([a, x], [b, y]) => y.low - x.low || (a < b ? -1 : 1))
    .slice(0, MAX_ROUTES);
  const names = await queryRows<{ iata: string; name: string }>(
    db,
    'SELECT iata, name FROM aviation.airport WHERE iata = ANY($1::text[])',
    [top.map(([iata]) => iata)],
  );
  return top.map(([destination, route]) => ({
    destination,
    name: names.find(({ iata }) => iata === destination)!.name,
    passengers: route.passengers,
    load_factor_pct: toPercent(ratio(route.passengers, route.seats)),
    turned_away_low: roundEstimate(route.low),
    turned_away_high: roundEstimate(route.high),
  }));
}

/** FAA passengers for the fiscal year in which the period ends, and some years later. */
async function passengerForecast(db: Db, code: string, period: Period) {
  const [year, month] = period.to.split('-').map(Number) as [number, number];
  // Fiscal years run from October to September.
  const start = month >= 10 ? year + 1 : year;
  const rows = await queryRows<{ fiscal_year: number; passengers: number; is_forecast: boolean }>(
    db,
    `SELECT fiscal_year, enplanements AS passengers, is_forecast FROM aviation.demand_year
     WHERE iata = $1 AND fiscal_year IN ($2, $3) ORDER BY fiscal_year`,
    [code, start, start + FORECAST_YEARS],
  );
  const [run] = await queryRows<Omit<ToolSource, 'name'>>(
    db,
    `SELECT to_char(period_end, 'YYYY-MM') AS data_through,
            to_char(fetched_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS fetched_at
     FROM aviation.ingest_run WHERE source = 'faa_taf' AND status = 'succeeded'
     ORDER BY id DESC LIMIT 1`,
  );
  const [now, later] = rows;
  if (!run || !now || !later) return undefined;
  return {
    data: {
      from: now,
      to: later,
      growth_pct: toPercent(now.passengers > 0 ? later.passengers / now.passengers - 1 : null),
    },
    source: { name: 'FAA Terminal Area Forecast', ...run } satisfies ToolSource,
  };
}
