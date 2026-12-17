import { z } from 'zod';
import { queryRows, type Db } from '../../ingest/db.js';
import type { AgentTool } from '../types.js';
import { PEER_MINIMUM_PASSENGERS, peerCodes, percentile } from './peers.js';
import { countMonths, covers, resolvePeriod, shiftMonths, toDates, type Period } from './period.js';
import { withPostalState, type PlacedAirport } from './places.js';

const METRICS = ['congestion', 'traffic', 'growth'] as const;
type Metric = (typeof METRICS)[number];

const GROWTH_YEARS = [3, 5] as const;
/** Passenger numbers in these months were far below normal. */
const COVID: Period = { from: '2020-03', to: '2021-12' };

const month = z.string().regex(/^(19|20)\d{2}-(0[1-9]|1[0-2])$/, 'Must be a month as YYYY-MM');

const input = z
  .object({
    codes: z
      .array(z.string().regex(/^[A-Z0-9]{3}$/, 'Must be a 3-letter IATA code, e.g. LAX'))
      .min(2)
      .max(10)
      .refine((codes) => new Set(codes).size === codes.length, 'Codes must be different.')
      .describe('IATA codes of 2 to 10 US airports.'),
    metrics: z
      .array(z.enum(METRICS))
      .min(1)
      .max(METRICS.length)
      .describe(
        'congestion: late arrivals and how full flights are. ' +
          'traffic: passengers, seats and departures. ' +
          'growth: passenger growth per year over 3 and 5 years.',
      ),
    from: month.optional().describe('First month, as YYYY-MM. Leave out for the latest 12 months.'),
    to: month.optional().describe('Last month, as YYYY-MM. Required with from.'),
  })
  .strict()
  .refine((value) => (value.from === undefined) === (value.to === undefined), {
    message: 'Set both from and to, or neither.',
  })
  .refine((value) => !value.from || !value.to || value.from <= value.to, {
    message: 'from must not be after to.',
  });

type Input = z.infer<typeof input>;

interface Traffic {
  passengers: number;
  seats: number;
  passenger_departures: number;
  cargo_departures: number;
}

interface Delays {
  months: number;
  arrivals: number;
  late: number;
  /** Null if no cause was recorded. */
  late_air_traffic: number | null;
}

interface Ranked {
  value: number | null;
  percentile: number | null;
}

/** The fields of one metric for one airport. */
type Fields = Record<string, number | null | Ranked>;

export function compareAirportsTool(db: Db): AgentTool<Input> {
  return {
    name: 'compare_airports',
    description:
      'Compares 2 to 10 US airports on congestion, traffic or growth, using historical data. ' +
      'Says which airport is highest and lowest on each figure, and by how much. ' +
      'Uses the latest 12 months unless from and to are set. Data is monthly. ' +
      'Does not show current conditions and is not a ranking of investment potential.',
    schema: input,
    async execute({ codes, metrics: requestedMetrics, from, to }) {
      const metrics = METRICS.filter((metric) => requestedMetrics.includes(metric));

      const airports = (
        await queryRows<PlacedAirport>(
          db,
          `SELECT iata, name, state, metro_area FROM aviation.airport
           WHERE iata = ANY($1::text[]) AND country = 'United States'`,
          [codes],
        )
      ).map(withPostalState);
      const unknown = codes.filter((code) => !airports.some((airport) => airport.iata === code));
      if (unknown.length > 0) {
        return {
          ok: false,
          error: {
            code: 'NOT_FOUND',
            message: `Not a US airport in our data: ${unknown.join(', ')}.`,
            hint: 'Check the codes, or use find_airports to look them up.',
          },
        };
      }

      const congestion = metrics.includes('congestion');
      const resolved = await resolvePeriod(
        db,
        congestion ? ['bts_t100_segment', 'bts_on_time'] : ['bts_t100_segment'],
        from && to ? { from, to } : undefined,
      );
      if (resolved.status !== 'ok') return resolved.result;
      const { period, sources } = resolved;
      const trafficCoverage = resolved.coverage.bts_t100_segment!;
      const warnings = [...resolved.warnings];

      const peers = congestion ? await peerCodes(db, trafficCoverage) : [];
      const everyone = [...new Set([...codes, ...peers])];
      const traffic = await trafficTotals(db, period, everyone);
      const delays = congestion ? await delayTotals(db, period, everyone) : new Map<string, Delays>();
      const growth = metrics.includes('growth')
        ? await growthRates(db, codes, period, trafficCoverage, traffic, warnings)
        : new Map<string, Fields>();

      for (const code of codes) {
        if (!traffic.has(code)) warnings.push(`${code} has no departures in this period.`);
        if (congestion) {
          const months = delays.get(code)?.months ?? 0;
          if (months === 0) {
            warnings.push(`${code} has no on-time data in this period, so its late shares are unknown.`);
          } else if (months < countMonths(period)) {
            warnings.push(
              `On-time data for ${code} covers only ${months} of ${countMonths(period)} months.`,
            );
          }
        }
      }

      const ranked = (value: (code: string) => number | null) => {
        const peerValues = peers.map(value);
        return (code: string): Ranked => ({
          value: toPercent(value(code)),
          percentile: percentile(value(code), peerValues),
        });
      };
      const loadFactor = (code: string) => ratio(traffic.get(code)?.passengers, traffic.get(code)?.seats);
      const lateShare = ranked((code) => ratio(delays.get(code)?.late, delays.get(code)?.arrivals));
      const airTrafficShare = ranked((code) =>
        ratio(delays.get(code)?.late_air_traffic, delays.get(code)?.arrivals),
      );
      const rankedLoadFactor = ranked(loadFactor);

      const build: Record<Metric, (code: string) => Fields> = {
        congestion: (code) => ({
          late_share_pct: lateShare(code),
          late_air_traffic_share_pct: airTrafficShare(code),
          load_factor_pct: rankedLoadFactor(code),
          arrivals: delays.get(code)?.arrivals ?? null,
        }),
        traffic: (code) => {
          const totals = traffic.get(code);
          return {
            passengers: totals?.passengers ?? 0,
            seats: totals?.seats ?? 0,
            load_factor_pct: toPercent(loadFactor(code)),
            passenger_departures: totals?.passenger_departures ?? 0,
            cargo_departures: totals?.cargo_departures ?? 0,
          };
        },
        growth: (code) => growth.get(code)!,
      };

      const figures = metrics.map((metric) => {
        const perAirport = new Map(codes.map((code) => [code, build[metric](code)]));
        return { metric, perAirport };
      });

      return {
        ok: true,
        data: {
          period,
          airports: codes.map((code) => ({
            ...airports.find((airport) => airport.iata === code)!,
            ...Object.fromEntries(
              figures.map(({ metric, perAirport }) => [metric, perAirport.get(code)]),
            ),
          })),
          comparison: Object.fromEntries(
            figures.map(({ metric, perAirport }) => [metric, compareFields(perAirport)]),
          ),
          ...(congestion && {
            reference_group: {
              airports: peers.length,
              minimum_passengers: PEER_MINIMUM_PASSENGERS,
            },
          }),
        },
        sources,
        assumptions: assumptionsFor(metrics),
        warnings,
      };
    },
  };
}

async function trafficTotals(
  db: Db,
  period: Period,
  codes: readonly string[],
): Promise<Map<string, Traffic>> {
  const rows = await queryRows<Traffic & { iata: string }>(
    db,
    // Some passenger aircraft fly all-cargo services, so both checks are needed.
    `SELECT origin AS iata,
            sum(passengers)::float8 AS passengers,
            sum(seats)::float8 AS seats,
            coalesce(sum(departures_performed) FILTER (WHERE is_passenger), 0)::float8
              AS passenger_departures,
            coalesce(sum(departures_performed) FILTER (WHERE NOT is_passenger), 0)::float8
              AS cargo_departures
     FROM (SELECT *, cabin_type <> 2 AND service_class IN ('F', 'L') AS is_passenger
           FROM aviation.segment_month
           WHERE month BETWEEN $1::date AND $2::date AND origin = ANY($3::text[])) s
     GROUP BY origin`,
    [...toDates(period), codes],
  );
  return new Map(rows.map(({ iata, ...totals }) => [iata, totals]));
}

async function delayTotals(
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

/** Growth per year against the same months 3 and 5 years earlier. Adds to `warnings`. */
async function growthRates(
  db: Db,
  codes: readonly string[],
  period: Period,
  coverage: Period,
  current: Map<string, Traffic>,
  warnings: string[],
): Promise<Map<string, Fields>> {
  const growth = new Map<string, Fields>(codes.map((code) => [code, {}]));
  for (const years of GROWTH_YEARS) {
    const base = shiftMonths(period, -12 * years);
    const covered = covers(coverage, base);
    if (!covered) {
      warnings.push(
        `${years}-year growth is unknown, because ${base.from} to ${base.to} is not fully loaded.`,
      );
    } else if (base.from <= COVID.to && base.to >= COVID.from) {
      warnings.push(
        `${years}-year growth starts from ${base.from} to ${base.to}, when COVID had reduced traffic, so it overstates normal growth.`,
      );
    }
    const before = covered ? await trafficTotals(db, base, codes) : new Map<string, Traffic>();
    for (const code of codes) {
      const start = before.get(code)?.passengers ?? 0;
      const end = current.get(code)?.passengers ?? 0;
      if (covered && start === 0) {
        warnings.push(`${code} had no passengers ${years} years earlier, so its growth is unknown.`);
      }
      growth.get(code)![`growth_${years}y_pct`] =
        start > 0 ? toPercent((end / start) ** (1 / years) - 1) : null;
    }
  }
  return growth;
}

/** Uses the rounded values, so the result always agrees with the figures shown next to it. */
function compareFields(perAirport: Map<string, Fields>) {
  const [first] = perAirport.values();
  const fields = Object.keys(first!).filter((field) => field !== 'arrivals');
  return Object.fromEntries(
    fields.map((field) => {
      const values = [...perAirport].flatMap(([code, row]) => {
        const item = row[field]!;
        const value = item !== null && typeof item === 'object' ? item.value : item;
        return value === null ? [] : [{ code, value }];
      });
      if (values.length < 2) return [field, null];
      const high = Math.max(...values.map((item) => item.value));
      const low = Math.min(...values.map((item) => item.value));
      const at = (value: number) =>
        values.filter((item) => item.value === value).map((item) => item.code).sort();
      return [field, { highest: at(high), lowest: at(low), difference: round1(high - low) }];
    }),
  );
}

function assumptionsFor(metrics: readonly Metric[]): string[] {
  const assumptions = [
    'Passengers, seats and load factor count departing flights. Differences between percentages are in percentage points.',
  ];
  if (metrics.includes('congestion')) {
    assumptions.push(
      'There is no single congestion score. The signals are shown separately.',
      'A late arrival is 15 or more minutes late. Air traffic lateness is the part BTS attributes to the national air system.',
      'On-time data covers only flights of the airlines that report to BTS, not all arrivals.',
      'Load factor shows how full flights are, not how full the terminal or runways are.',
      `A percentile is the percentage of US airports with at least ${PEER_MINIMUM_PASSENGERS.toLocaleString('en-US')} departing passengers in the latest 12 months that have a lower value.`,
    );
  }
  if (metrics.includes('traffic')) {
    assumptions.push('Cargo flights are counted separately from passenger flights.');
  }
  if (metrics.includes('growth')) {
    assumptions.push('Growth is the average per year, compared with the same months 3 and 5 years earlier.');
  }
  return assumptions;
}

function ratio(part: number | null | undefined, whole: number | undefined): number | null {
  return part === null || part === undefined || !whole ? null : part / whole;
}

function toPercent(share: number | null): number | null {
  return share === null ? null : round1(share * 100);
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}
