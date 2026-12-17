import { z } from 'zod';
import { queryRows, type Db } from '../../ingest/db.js';
import {
  byComponent,
  byScore,
  DEFAULT_WEIGHTS,
  scaleWeights,
  scoreAirport,
  type Component,
} from '../../scoring/score.js';
import type { AgentTool } from '../types.js';
import { ratio, toPercent } from './figures.js';
import { delayTotals, overlapsCovid, trafficTotals, yearlyGrowth } from './metrics.js';
import { PEER_MINIMUM_PASSENGERS, peerCodes, percentile } from './peers.js';
import { countMonths, covers, latestMonths, resolvePeriod, shiftMonths } from './period.js';
import { airportCode, findUsAirports } from './places.js';

const GROWTH_YEARS = 3;
const DEFAULT_LIMIT = 10;
const MINIMUM = PEER_MINIMUM_PASSENGERS.toLocaleString('en-US');

const weight = z.number().min(0).max(100);

const input = z
  .object({
    codes: z
      .array(airportCode)
      .min(1)
      .max(100)
      .refine((codes) => new Set(codes).size === codes.length, 'Codes must be different.')
      .optional()
      .describe('IATA codes of the US airports to rank. Leave out to rank the whole country.'),
    weights: z
      .object({ full_flights: weight, growth: weight, delays: weight, volume: weight })
      .strict()
      .refine((weights) => Object.values(weights).some((value) => value > 0), {
        message: 'At least one weight must be above 0.',
      })
      .optional()
      .describe(
        'Only if the user wants other weights. They are scaled to a total of 100. Default: ' +
          `${Object.entries(DEFAULT_WEIGHTS).map(([name, value]) => `${name} ${value}`).join(', ')}.`,
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(25)
      .optional()
      .describe(`Most airports to return. Leave out for ${DEFAULT_LIMIT}.`),
  })
  .strict();

type Input = z.infer<typeof input>;

interface KnownLimit {
  binding_limit: string;
  note: string;
  source_url: string;
  reviewed_at: string;
}

export function rankAirportsTool(db: Db): AgentTool<Input> {
  return {
    name: 'rank_airports',
    description:
      'Ranks US airports as candidates for renovation or terminal expansion, with a score from 0 to 100. ' +
      'The score combines how full flights are, passenger growth, late arrivals and passenger volume, ' +
      'each compared with all large US airports. ' +
      `Only ranks airports with at least ${MINIMUM} departing passengers in the latest 12 months. ` +
      'For a region, get the codes from find_airports first and pass all of them. ' +
      'Always uses the latest 12 months.',
    schema: input,
    async execute({ codes, weights: requestedWeights, limit = DEFAULT_LIMIT }) {
      const weights = requestedWeights ?? DEFAULT_WEIGHTS;
      if (codes) {
        const requested = await findUsAirports(db, codes);
        if (!requested.ok) return requested;
      }

      const resolved = await resolvePeriod(db, ['bts_t100_segment', 'bts_on_time']);
      if (resolved.status !== 'ok') return resolved.result;
      const { period, sources } = resolved;
      const coverage = resolved.coverage.bts_t100_segment!;
      const warnings = [...resolved.warnings];

      // Every large airport is scored, so a score does not depend on the airports in the question.
      const peers = await peerCodes(db, coverage);
      const base = shiftMonths(period, -12 * GROWTH_YEARS);
      const baseCovered = covers(coverage, base);
      const traffic = await trafficTotals(db, period, peers);
      const earlier = baseCovered ? await trafficTotals(db, base, peers) : new Map();
      const delays = await delayTotals(db, period, peers);
      if (!baseCovered) {
        warnings.push(`Growth is unknown, because ${base.from} to ${base.to} is not fully loaded.`);
      } else if (overlapsCovid(base)) {
        warnings.push(
          `Growth starts from ${base.from} to ${base.to}, when COVID had reduced traffic, so it overstates normal growth.`,
        );
      }

      const figures: Record<Component, (code: string) => number | null> = {
        full_flights: (code) => ratio(traffic.get(code)?.passengers, traffic.get(code)?.seats),
        growth: (code) =>
          yearlyGrowth(
            earlier.get(code)?.passengers ?? 0,
            traffic.get(code)?.passengers ?? 0,
            GROWTH_YEARS,
          ),
        delays: (code) => ratio(delays.get(code)?.late, delays.get(code)?.arrivals),
        volume: (code) => traffic.get(code)?.passengers ?? null,
      };
      const peerFigures = byComponent((name) => peers.map(figures[name]));

      const scored = [];
      const notScored: { iata: string; missing: Component[] }[] = [];
      for (const iata of peers) {
        const percentiles = byComponent((name) => percentile(figures[name](iata), peerFigures[name]));
        const result = scoreAirport(percentiles, weights);
        if (result.status === 'missing') notScored.push({ iata, missing: result.missing });
        else scored.push({ iata, score: result.score, points: result.points, percentiles });
      }
      const isRequested = ({ iata }: { iata: string }) => !codes || codes.includes(iata);
      const ranked = scored
        .sort(byScore)
        .map((airport, i) => ({ ...airport, national_rank: i + 1 }))
        .filter(isRequested);
      const shown = ranked.slice(0, limit);

      const shownCodes = shown.map(({ iata }) => iata);
      const details = await findUsAirports(db, shownCodes);
      if (!details.ok) return details;
      const limits = await knownLimits(db, shownCodes);

      const ranking = shown.map((airport, i) => {
        const { name, state } = details.airports.find(({ iata }) => iata === airport.iata)!;
        const { percentiles, points } = airport;
        const value = byComponent((component) => figures[component](airport.iata));
        const result = (component: Component) => ({
          percentile: percentiles[component],
          points: points[component],
        });
        return {
          rank: i + 1,
          national_rank: airport.national_rank,
          iata: airport.iata,
          name,
          state,
          score: airport.score,
          full_flights: { load_factor_pct: toPercent(value.full_flights), ...result('full_flights') },
          growth: { growth_3y_pct: toPercent(value.growth), ...result('growth') },
          delays: { late_share_pct: toPercent(value.delays), ...result('delays') },
          volume: { passengers: value.volume, ...result('volume') },
          known_limit: limits.get(airport.iata) ?? null,
        };
      });

      if (ranked.length === 0) {
        warnings.push(`None of these airports can be ranked. The minimum is ${MINIMUM} departing passengers.`);
      }
      for (const iata of shownCodes) {
        const months = delays.get(iata)?.months ?? 0;
        if (months > 0 && months < countMonths(period)) {
          warnings.push(`On-time data for ${iata} covers only ${months} of ${countMonths(period)} months.`);
        }
      }
      const unresearched = shownCodes.filter((iata) => !limits.has(iata));
      if (unresearched.length > 0) {
        warnings.push(
          `Not researched yet: whether the terminal, the runways or regulation limits ${unresearched.join(', ')}. ` +
            'A larger terminal does not fix a runway or regulatory limit, so say that this is unknown.',
        );
      }

      const excluded = codes?.filter((code) => !peers.includes(code)) ?? [];
      const sizes = await trafficTotals(db, latestMonths(coverage), excluded);
      const unscored = notScored.filter(isRequested);
      return {
        ok: true,
        data: {
          period,
          weights: scaleWeights(weights),
          weights_are_default: requestedWeights === undefined,
          airports_ranked_nationally: scored.length,
          ranking,
          not_shown: ranked.length - shown.length,
          ...(unscored.length > 0 && { not_scored: unscored }),
          ...(codes && {
            minimum_passengers: PEER_MINIMUM_PASSENGERS,
            excluded_below_minimum: excluded
              .map((iata) => ({ iata, passengers: sizes.get(iata)?.passengers ?? 0 }))
              .sort((a, b) => b.passengers - a.passengers || (a.iata < b.iata ? -1 : 1)),
          }),
        },
        sources,
        assumptions: [
          'The score is a proxy for how promising an airport is. It is not a return on investment, which also needs construction costs, financing and airport fees.',
          `Each percentile is the percentage of US airports with at least ${MINIMUM} departing passengers in the latest 12 months that have a lower value. The score is the weighted average of the percentiles, and points are what each component adds to it.`,
          `Growth is the average per year, compared with the same months ${GROWTH_YEARS} years earlier (${base.from} to ${base.to}).`,
          'A late arrival is 15 or more minutes late, for any reason, including airline problems and weather. On-time data covers only airlines that report to BTS.',
        ],
        warnings,
      };
    },
  };
}

/** What limits an airport, where it has been researched. It explains a result and never changes the score. */
async function knownLimits(db: Db, codes: readonly string[]): Promise<Map<string, KnownLimit>> {
  const rows = await queryRows<KnownLimit & { iata: string }>(
    db,
    `SELECT iata, binding_limit, note, source_url, to_char(reviewed_at, 'YYYY-MM-DD') AS reviewed_at
     FROM aviation.capacity_constraint WHERE iata = ANY($1::text[])`,
    [codes],
  );
  return new Map(rows.map(({ iata, ...limit }) => [iata, limit]));
}
