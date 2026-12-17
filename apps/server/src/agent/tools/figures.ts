/** Definitions and rounding shared by the tools, so the same figure is the same everywhere. */

/**
 * SQL condition on `segment_month` for a passenger flight. Both checks are needed, because some
 * passenger aircraft fly all-cargo services. All other flights count as cargo.
 */
export const IS_PASSENGER_FLIGHT = `cabin_type <> 2 AND service_class IN ('F', 'L')`;

/** Null if the part is unknown or there is nothing to divide by. */
export function ratio(part: number | null | undefined, whole: number | undefined): number | null {
  return part === null || part === undefined || !whole ? null : part / whole;
}

export function toPercent(share: number | null): number | null {
  return share === null ? null : round1(share * 100);
}

/** For estimates, so that they do not look more exact than they are. */
export function roundEstimate(value: number): number {
  return Number(value.toPrecision(2));
}

export function round1(value: number): number {
  return Math.round(value * 10) / 10;
}
