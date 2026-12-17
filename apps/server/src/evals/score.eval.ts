import { describe, expect, it } from 'vitest';
import { byScore, DEFAULT_WEIGHTS, scaleWeights, scoreAirport } from '../scoring/score.js';

const BOSTON = { full_flights: 80, growth: 55, delays: 91, volume: 85 };

describe('score', () => {
  it('is the weighted average of the percentiles', () => {
    // (35 * 80 + 30 * 55 + 20 * 91 + 15 * 85) / 100 = 75.45
    expect(scoreAirport(BOSTON, DEFAULT_WEIGHTS)).toEqual({
      status: 'scored',
      score: 75.5,
      points: { full_flights: 28, growth: 16.5, delays: 18.2, volume: 12.8 },
    });
  });

  it('has default weights that add up to 100', () => {
    expect(scaleWeights(DEFAULT_WEIGHTS)).toEqual(DEFAULT_WEIGHTS);
    expect(Object.values(DEFAULT_WEIGHTS).reduce((sum, value) => sum + value)).toBe(100);
  });

  it('depends on the proportions of the weights, not on their total', () => {
    const small = { full_flights: 0.35, growth: 0.3, delays: 0.2, volume: 0.15 };
    expect(scoreAirport(BOSTON, small)).toEqual(scoreAirport(BOSTON, DEFAULT_WEIGHTS));
    expect(scaleWeights({ full_flights: 1, growth: 2, delays: 1, volume: 0 })).toEqual({
      full_flights: 25, growth: 50, delays: 25, volume: 0,
    });
  });

  it('stays between 0 and 100', () => {
    const all = (value: number) => ({
      full_flights: value, growth: value, delays: value, volume: value,
    });
    expect(scoreAirport(all(0), DEFAULT_WEIGHTS)).toMatchObject({ score: 0 });
    expect(scoreAirport(all(100), all(33.3))).toMatchObject({ score: 100 });
  });

  it('gives no score if a figure that counts is missing', () => {
    const percentiles = { ...BOSTON, delays: null };
    expect(scoreAirport(percentiles, DEFAULT_WEIGHTS)).toEqual({
      status: 'missing', missing: ['delays'],
    });
    const withoutDelays = { full_flights: 1, growth: 1, delays: 0, volume: 0 };
    expect(scoreAirport(percentiles, withoutDelays)).toMatchObject({ status: 'scored', score: 67.5 });
  });

  it('puts equal scores in IATA order', () => {
    const airports = [{ iata: 'SFO', score: 50 }, { iata: 'BOS', score: 50 }, { iata: 'ORD', score: 60 }];
    expect(airports.sort(byScore).map(({ iata }) => iata)).toEqual(['ORD', 'BOS', 'SFO']);
  });
});
