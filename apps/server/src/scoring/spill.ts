/**
 * The airline "spill" model. Demand for a flight varies around an average, and passengers above
 * the number of seats are turned away. From how full the flights were, it finds the average demand.
 *
 * Demand follows a normal distribution. Its standard deviation, as a share of average demand,
 * cannot be seen in traffic data, so a result is always a range over the typical values.
 * Source: P. Belobaba, MIT course 16.75J (0.20 to 0.40).
 */
export const DEMAND_VARIATION = { low: 0.2, high: 0.4 } as const;

/** Fuller flights count as this full. Near 100% a tiny difference changes the answer a lot. */
export const MAX_LOAD_FACTOR = 0.95;

const STEPS = 25;
/** Highest average demand to look for, as a multiple of the seats. At 95% full it stays below 1.8. */
const MAX_DEMAND = 2;

/** Share of seats filled when average demand is `demand` times the seats. */
export function expectedLoadFactor(demand: number, variation: number): number {
  if (demand <= 0) return 0;
  const deviation = variation * demand;
  const z = (1 - demand) / deviation;
  return demand - deviation * (density(z) - z * upperTail(z));
}

/** Passengers turned away, estimated from the passengers carried. */
export function turnedAway(passengers: number, seats: number, variation: number): number {
  if (seats <= 0 || passengers <= 0) return 0;
  const loadFactor = Math.min(passengers / seats, MAX_LOAD_FACTOR);
  let low = loadFactor;
  let high = MAX_DEMAND;
  for (let i = 0; i < STEPS; i++) {
    const middle = (low + high) / 2;
    if (expectedLoadFactor(middle, variation) < loadFactor) low = middle;
    else high = middle;
  }
  return seats * ((low + high) / 2 - loadFactor);
}

function density(z: number): number {
  return Math.exp((-z * z) / 2) / Math.sqrt(2 * Math.PI);
}

/** Probability that a standard normal value is above z. Accurate to about 1 part in 10 million. */
function upperTail(z: number): number {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + x / 2);
  // Complementary error function, from Numerical Recipes (erfcc).
  const coefficients = [
    -1.26551223, 1.00002368, 0.37409196, 0.09678418, -0.18628806, 0.27886807, -1.13520398,
    1.48851587, -0.82215223, 0.17087277,
  ];
  const sum = coefficients.reduceRight((total, coefficient) => total * t + coefficient, 0);
  const tail = (t * Math.exp(-x * x + sum)) / 2;
  return z >= 0 ? tail : 1 - tail;
}
