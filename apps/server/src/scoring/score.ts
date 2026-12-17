import { round1 } from '../agent/tools/figures.js';

/** The parts of the investment score. Each one is a national percentile from 0 to 100. */
export const COMPONENTS = ['full_flights', 'growth', 'delays', 'volume'] as const;
export type Component = (typeof COMPONENTS)[number];

export type Weights = Record<Component, number>;
export type Percentiles = Record<Component, number | null>;

/** The reasons for these weights are in docs/ARCHITECTURE.md, section 6. */
export const DEFAULT_WEIGHTS: Weights = { full_flights: 35, growth: 30, delays: 20, volume: 15 };

export type Scored =
  | { status: 'scored'; score: number; points: Record<Component, number> }
  /** A missing figure is never replaced, so there is no score. */
  | { status: 'missing'; missing: Component[] };

/**
 * The weighted average of the percentiles. Weights may have any total above 0. A component with
 * weight 0 does not count, so it may be missing.
 */
export function scoreAirport(percentiles: Percentiles, weights: Weights): Scored {
  const missing = COMPONENTS.filter((name) => weights[name] > 0 && percentiles[name] === null);
  if (missing.length > 0) return { status: 'missing', missing };
  const total = totalOf(weights);
  const weighted = byComponent((name) => weights[name] * (percentiles[name] ?? 0));
  return {
    status: 'scored',
    score: round1(totalOf(weighted) / total),
    points: byComponent((name) => round1(weighted[name] / total)),
  };
}

/** Scales the weights to a total of 100, for showing them. */
export function scaleWeights(weights: Weights): Weights {
  const total = totalOf(weights);
  return byComponent((name) => round1((100 * weights[name]) / total));
}

/** Highest score first. Equal scores are in IATA order. */
export function byScore(
  a: { iata: string; score: number },
  b: { iata: string; score: number },
): number {
  return b.score - a.score || (a.iata < b.iata ? -1 : 1);
}

export function byComponent<T>(value: (name: Component) => T): Record<Component, T> {
  return Object.fromEntries(COMPONENTS.map((name) => [name, value(name)])) as Record<Component, T>;
}

function totalOf(values: Weights): number {
  return COMPONENTS.reduce((sum, name) => sum + values[name], 0);
}
