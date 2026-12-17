/** Finds airports by code, and matches place names as people write them against the BTS names. */

import { z } from 'zod';
import { queryRows, type Db } from '../../ingest/db.js';
import type { ToolResult } from '../types.js';

export const airportCode = z
  .string()
  .regex(/^[A-Z0-9]{3}$/, 'Must be a 3-letter IATA code, e.g. LAX');

export interface PlacedAirport {
  iata: string;
  name: string;
  state: string;
  metro_area: string | null;
}

const STATES: Record<string, string> = {
  alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA', colorado: 'CO',
  connecticut: 'CT', delaware: 'DE', 'district of columbia': 'DC', florida: 'FL', georgia: 'GA',
  hawaii: 'HI', idaho: 'ID', illinois: 'IL', indiana: 'IN', iowa: 'IA', kansas: 'KS',
  kentucky: 'KY', louisiana: 'LA', maine: 'ME', maryland: 'MD', massachusetts: 'MA',
  michigan: 'MI', minnesota: 'MN', mississippi: 'MS', missouri: 'MO', montana: 'MT',
  nebraska: 'NE', nevada: 'NV', 'new hampshire': 'NH', 'new jersey': 'NJ', 'new mexico': 'NM',
  'new york': 'NY', 'north carolina': 'NC', 'north dakota': 'ND', ohio: 'OH', oklahoma: 'OK',
  oregon: 'OR', pennsylvania: 'PA', 'rhode island': 'RI', 'south carolina': 'SC',
  'south dakota': 'SD', tennessee: 'TN', texas: 'TX', utah: 'UT', vermont: 'VT', virginia: 'VA',
  washington: 'WA', 'west virginia': 'WV', wisconsin: 'WI', wyoming: 'WY',
  'american samoa': 'AS', guam: 'GU', 'northern mariana islands': 'MP', 'puerto rico': 'PR',
  'us virgin islands': 'VI', 'virgin islands': 'VI',
};

/** Longest first, so that "west virginia" is tried before "virginia". */
const STATE_SUFFIXES = [
  ...Object.entries(STATES),
  ...[...new Set(Object.values(STATES))].map((code) => [code.toLowerCase(), code] as const),
].sort(([a], [b]) => b.length - a.length);

const CITY_ALIASES: Record<string, string> = { 'new york city': 'new york', nyc: 'new york' };

/** BTS files all Pacific territories under "TT". Some names carry the postal code, these may not. */
const PACIFIC_STATES: Record<string, string> = {
  GUM: 'GU', UAM: 'GU',
  PPG: 'AS', FAQ: 'AS', OFU: 'AS',
  SPN: 'MP', TIQ: 'MP', ROP: 'MP',
  AWK: 'UM', MDY: 'UM',
};

/** Replaces the BTS code "TT" with the postal code of the territory. */
export function withPostalState<T extends PlacedAirport>(airport: T): T {
  if (airport.state !== 'TT') return airport;
  const state = PACIFIC_STATES[airport.iata] ?? ownPlace(airport.name)?.state ?? 'TT';
  return { ...airport, state, metro_area: airport.metro_area?.replace(/, TT$/, `, ${state}`) ?? null };
}

/** Looks up US airports. If any code is not one, gives the error to return from the tool. */
export async function findUsAirports(
  db: Db,
  codes: readonly string[],
): Promise<{ ok: true; airports: PlacedAirport[] } | Extract<ToolResult, { ok: false }>> {
  const rows = await queryRows<PlacedAirport>(
    db,
    `SELECT iata, name, state, metro_area FROM aviation.airport
     WHERE iata = ANY($1::text[]) AND country = 'United States'`,
    [codes],
  );
  const unknown = codes.filter((code) => !rows.some((row) => row.iata === code));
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
  return { ok: true, airports: rows.map(withPostalState) };
}

/**
 * Finds all airports of the metro areas that a place belongs to. The place may be the main
 * city, or the city of any airport in the area: "Santa Ana" finds the Los Angeles airports.
 * `viaOtherCity` lists the areas found only in the second way.
 */
export function matchMetro<T extends PlacedAirport>(
  airports: T[],
  text: string,
): { airports: T[]; viaOtherCity: string[] } {
  for (const query of interpretations(text)) {
    const main = new Set<string>();
    const other = new Set<string>();
    for (const airport of airports) {
      const area = airport.metro_area ?? airport.name;
      if (isPlace(parsePlace(area), query)) main.add(area);
      else if (isPlace(ownPlace(airport.name), query)) other.add(area);
    }
    const found = airports.filter((airport) => {
      const area = airport.metro_area ?? airport.name;
      return main.has(area) || other.has(area);
    });
    if (found.length > 0) {
      return { airports: found, viaOtherCity: [...other].filter((area) => !main.has(area)) };
    }
  }
  return { airports: [], viaOtherCity: [] };
}

interface Query {
  city: string;
  state?: string;
}

interface Place {
  /** The whole city, and its parts if it is a group such as "Dallas/Fort Worth". */
  cities: string[];
  state: string;
}

/** The ways to read a place name, most literal first. */
function interpretations(text: string): Query[] {
  const whole = normalize(text);
  const queries: Query[] = [{ city: whole }];
  const suffix = STATE_SUFFIXES.find(([name]) => whole.endsWith(` ${name}`));
  if (suffix) queries.push({ city: whole.slice(0, -suffix[0].length - 1), state: suffix[1] });

  // BTS may name only the first city of a group, as in "Minneapolis-St. Paul".
  const first = normalize(text.split(/[/-]/)[0]!);
  const { state } = queries.at(-1)!;
  if (first && first !== whole) queries.push({ city: first, state });
  return queries.map((query) => ({ ...query, city: CITY_ALIASES[query.city] ?? query.city }));
}

function isPlace(place: Place | undefined, query: Query): boolean {
  return (
    place !== undefined &&
    place.cities.includes(query.city) &&
    (query.state === undefined || query.state === place.state)
  );
}

/** The airport's own city: "John Wayne/Orange County (Santa Ana, CA)", or just "Homer, AK". */
function ownPlace(name: string): Place | undefined {
  return parsePlace(/\(([^()]+)\)$/.exec(name)?.[1] ?? name);
}

function parsePlace(text: string): Place | undefined {
  const [, city, state] = /^(.+), ([A-Z]{2})$/.exec(text) ?? [];
  if (!city || !state) return undefined;
  return { cities: [city, ...city.split('/')].map(normalize), state };
}

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[.'’]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/ ?\d+$/, '') // BTS has "Fairbanks1" and "Naknek-1"
    .replace(/\bsaint\b/g, 'st')
    .replace(/\bfort\b/g, 'ft')
    .replace(/\bmount\b/g, 'mt');
}
