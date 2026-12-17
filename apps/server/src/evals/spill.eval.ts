import { describe, expect, it } from 'vitest';
import { expectedLoadFactor, turnedAway } from '../scoring/spill.js';

describe('spill model', () => {
  // Calculated separately in Python, with its own error function.
  it.each([
    [500, 0, 0.4062],
    [800, 9.5317, 98.0853],
    [850, 24.1513, 179.3585],
    [900, 56.563, 343.4882],
    [950, 137.309, 815.7915],
  ])('estimates passengers turned away with %i of 1,000 seats filled', (passengers, low, high) => {
    expect(turnedAway(passengers, 1000, 0.2)).toBeCloseTo(low, 2);
    expect(turnedAway(passengers, 1000, 0.4)).toBeCloseTo(high, 2);
  });

  it('gives back the load factor it started from', () => {
    for (const loadFactor of [0.3, 0.6, 0.82, 0.94]) {
      const demand = loadFactor + turnedAway(loadFactor, 1, 0.3);
      expect(expectedLoadFactor(demand, 0.3)).toBeCloseTo(loadFactor, 6);
    }
  });

  it('grows with the load factor, up to 95% full', () => {
    const estimates = [600, 700, 800, 900, 950].map((p) => turnedAway(p, 1000, 0.3));
    expect([...estimates].sort((a, b) => a - b)).toEqual(estimates);
    for (const full of [951, 1000, 1100]) {
      expect(turnedAway(full, 1000, 0.3)).toBe(turnedAway(950, 1000, 0.3));
    }
  });

  it('gives 0 for empty flights or no seats', () => {
    expect(turnedAway(0, 1000, 0.2)).toBe(0);
    expect(turnedAway(0, 0, 0.2)).toBe(0);
  });
});
