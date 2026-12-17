import { z } from 'zod';
import { queryRows, type Db } from '../../ingest/db.js';
import type { AgentTool } from '../types.js';
import { matchMetro, withPostalState, type PlacedAirport } from './places.js';
import { latestT100Window } from './t100.js';

export const MINIMUM_PASSENGERS = 10_000;
export const MAX_AIRPORTS = 100;

/** Must match the generated `region` column of `aviation.airport`. */
const REGIONS = [
  'New England',
  'Middle Atlantic',
  'East North Central',
  'West North Central',
  'South Atlantic',
  'East South Central',
  'West South Central',
  'Mountain',
  'Pacific',
  'US Territories',
] as const;

const input = z
  .object({
    region: z.enum(REGIONS).optional().describe('A US Census division, or US Territories.'),
    states: z
      .array(z.string().regex(/^[A-Z]{2}$/, 'Must be a 2-letter state code, e.g. TX'))
      .min(1)
      .max(60)
      .optional()
      .describe('2-letter state codes. Also use this for informal areas, e.g. CA, OR, WA for the West Coast.'),
    metro: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .optional()
      .describe('A city, with the state if ambiguous. Finds all airports in its metro area, e.g. "Los Angeles" or "Portland, OR".'),
  })
  .strict()
  .refine((value) => Object.values(value).filter((field) => field !== undefined).length === 1, {
    message: 'Set exactly one of region, states or metro.',
  });

type Input = z.infer<typeof input>;

interface Airport extends PlacedAirport {
  passengers: number;
}

export function findAirportsTool(db: Db): AgentTool<Input> {
  return {
    name: 'find_airports',
    description:
      'Finds US airports in a region, in one or more states, or in a metro area. ' +
      'Set exactly one of region, states or metro. ' +
      `Returns airports with at least ${MINIMUM_PASSENGERS.toLocaleString('en-US')} departing passengers in the latest 12 months of data, largest first. ` +
      'Passenger counts show size only. The order is not a ranking of investment potential.',
    schema: input,
    async execute(args) {
      const window = await latestT100Window(db);
      if (!window) {
        return {
          ok: false,
          error: {
            code: 'TOOL_ERROR',
            message: 'No airport traffic data has been loaded.',
            hint: 'Do not retry. Tell the user the data is unavailable.',
          },
        };
      }

      const { codes, viaOtherCity } = await findPlace(db, args);
      const rows = await queryRows<Airport>(
        db,
        // The cast makes every driver return a number instead of a bigint or string.
        `SELECT a.iata, a.name, a.state, a.metro_area,
                coalesce(sum(s.passengers), 0)::float8 AS passengers
         FROM aviation.airport a
         LEFT JOIN aviation.segment_month s
           ON s.origin = a.iata AND s.month BETWEEN $1::date AND $2::date
         WHERE a.iata = ANY($3::text[])
         GROUP BY a.iata
         ORDER BY passengers DESC, a.iata COLLATE "C"`,
        [`${window.period.from}-01`, `${window.period.to}-01`, codes],
      );
      const matches = rows.map(withPostalState);
      if (matches.length === 0) {
        return {
          ok: false,
          error: {
            code: 'NOT_FOUND',
            message: `No US airports found for ${args.metro ?? args.region ?? args.states?.join(', ')}.`,
            hint: args.metro
              ? 'Try a larger city nearby, or search by states.'
              : 'Check the state codes.',
          },
        };
      }

      const eligible = matches.filter((airport) => airport.passengers >= MINIMUM_PASSENGERS);
      const airports = eligible.slice(0, MAX_AIRPORTS);
      const assumptions = [
        `Passengers are departing passengers from ${window.period.from} to ${window.period.to}.`,
      ];
      if (args.region && args.region !== 'US Territories') {
        assumptions.push(`${args.region} means the US Census division of that name.`);
      }
      if (args.metro) assumptions.push('Metro areas follow the city groups used by BTS.');
      for (const area of viaOtherCity) {
        if (!airports.some((airport) => airport.metro_area === area)) continue;
        assumptions.push(`Covers the whole ${area} metro area, which has an airport in "${args.metro}".`);
      }

      return {
        ok: true,
        data: {
          period: window.period,
          airports,
          minimum_passengers: MINIMUM_PASSENGERS,
          excluded_below_minimum: matches.length - eligible.length,
        },
        sources: [window.source],
        assumptions,
        warnings: findWarnings(args, matches, eligible),
      };
    },
  };
}

/** The codes of all US airports in the place, whatever their size. */
async function findPlace(
  db: Db,
  { region, states, metro }: Input,
): Promise<{ codes: string[]; viaOtherCity: string[] }> {
  const rows = await queryRows<PlacedAirport & { region: string }>(
    db,
    `SELECT iata, name, state, region, metro_area
     FROM aviation.airport WHERE country = 'United States'`,
  );
  const airports = rows.map(withPostalState);
  const { airports: found, viaOtherCity } = metro
    ? matchMetro(airports, metro)
    : {
        airports: airports.filter((a) => (region ? a.region === region : states?.includes(a.state))),
        viaOtherCity: [],
      };
  return { codes: found.map((airport) => airport.iata), viaOtherCity };
}

function findWarnings(args: Input, matches: Airport[], eligible: Airport[]): string[] {
  const warnings: string[] = [];
  if (eligible.length === 0) {
    warnings.push(
      `None of the ${matches.length} airports found reaches ${MINIMUM_PASSENGERS.toLocaleString('en-US')} departing passengers.`,
    );
  }
  if (eligible.length > MAX_AIRPORTS) {
    warnings.push(
      `Only the ${MAX_AIRPORTS} largest of ${eligible.length} airports are listed. Search fewer states to see the rest.`,
    );
  }
  const missing = [...new Set(args.states)].filter(
    (state) => !matches.some((airport) => airport.state === state),
  );
  if (missing.length > 0) warnings.push(`No airports found for: ${missing.join(', ')}.`);

  const metros = new Set(eligible.map((airport) => airport.metro_area));
  if (args.metro && metros.size > 1) {
    warnings.push(`"${args.metro}" matches several metro areas: ${[...metros].join('; ')}.`);
  }
  return warnings;
}
