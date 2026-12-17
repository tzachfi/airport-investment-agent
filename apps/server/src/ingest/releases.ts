/** Which BTS and FAA release files exist, and which of them are needed. Months are 'YYYYMM'. */

export interface Release {
  name: string;
  /** Files with the same key cover the same data; the newest release replaces the others. */
  key: string;
  start: string;
  end: string;
  /** Sorts releases of the same key, newest last. */
  version: string;
}

export interface Period {
  start: string;
  end: string;
}

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

// e.g. DB28SEG.DD.WAC.202507.202606.REL01.03SEP2026.zip. DD is domestic, FD is international.
const T100 = /^DB28SEG\.(DD|FD)\.WAC\.(\d{6})\.(\d{6})\.REL(\d+)\.(\d{2})([A-Z]{3})(\d{4})\.zip$/i;
// e.g. ONTIME.TD.202606.REL01.06AUG2026.zip
const ON_TIME = /^ONTIME\.TD\.(\d{6})\.REL(\d+)\.(\d{2})([A-Z]{3})(\d{4})\.zip$/i;
// e.g. APO100_TAF_Final_2025.zip
const TAF = /^APO100_TAF_Final_(\d{4})\.zip$/i;

function version(rel: string, day: string, month: string, year: string): string {
  const monthNumber = String(MONTHS.indexOf(month.toUpperCase()) + 1).padStart(2, '0');
  return `${year}${monthNumber}${day}.${rel.padStart(3, '0')}`;
}

export function parseT100(name: string): Release | undefined {
  const m = T100.exec(name);
  if (!m) return undefined;
  const [, scope, start, end, rel, day, month, year] = m as unknown as string[];
  return {
    name,
    key: `${scope!.toUpperCase()}.${start}.${end}`,
    start: start!,
    end: end!,
    version: version(rel!, day!, month!, year!),
  };
}

export function parseOnTime(name: string): Release | undefined {
  const m = ON_TIME.exec(name);
  if (!m) return undefined;
  const [, start, rel, day, month, year] = m as unknown as string[];
  return { name, key: start!, start: start!, end: start!, version: version(rel!, day!, month!, year!) };
}

export function parseTaf(name: string): Release | undefined {
  const year = TAF.exec(name)?.[1];
  // All editions share one key, because only the latest is kept.
  return year ? { name, key: 'TAF', start: year, end: year, version: year } : undefined;
}

/** Groups files by key, newest release first. */
export function groupReleases(releases: Iterable<Release>): Map<string, Release[]> {
  const groups = new Map<string, Release[]>();
  for (const release of releases) {
    const group = groups.get(release.key);
    if (group) group.push(release);
    else groups.set(release.key, [release]);
  }
  for (const group of groups.values()) group.sort((a, b) => (a.version < b.version ? 1 : -1));
  return groups;
}

export function monthsBetween(start: string, end: string): string[] {
  const months: string[] = [];
  let year = Number(start.slice(0, 4));
  let month = Number(start.slice(4));
  for (;;) {
    const current = `${year}${String(month).padStart(2, '0')}`;
    if (current > end) return months;
    months.push(current);
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
}

/** The last calendar year that is complete once `newest` is loaded. */
function lastCompleteYear(newest: string): number {
  return Number(newest.slice(0, 4)) - (newest.endsWith('12') ? 0 : 1);
}

/**
 * Picks the 12-month T-100 files to load, newest first, and lists the months no file covers.
 * 5-year growth needs the last complete year and the 5 years before it. For those, December
 * files are preferred: that choice stays the same every month, so they are loaded only once.
 */
export function selectT100Periods(available: Period[]): { periods: Period[]; missing: string[] } {
  const newest = available.map((p) => p.end).sort().at(-1);
  if (!newest) return { periods: [], missing: [] };

  const periods: Period[] = [];
  const missing: string[] = [];
  const covers = (p: Period, month: string) => p.start <= month && month <= p.end;

  for (const month of monthsBetween(`${lastCompleteYear(newest) - 5}01`, newest).reverse()) {
    if (periods.some((p) => covers(p, month))) continue;
    const candidates = available
      .filter((p) => covers(p, month))
      .sort((a, b) => (a.end < b.end ? 1 : -1));
    const choice =
      month === newest
        ? candidates[0]
        : (candidates.find((p) => p.end === `${month.slice(0, 4)}12`) ?? candidates[0]);
    if (choice) periods.push(choice);
    else missing.push(month);
  }
  // Newest first, so that older files only fill the months that are left.
  periods.sort((a, b) => (a.end < b.end ? 1 : -1));
  return { periods, missing: missing.reverse() };
}

/** On-time months to load: the last complete year up to the newest month, newest first. */
export function selectOnTimeMonths(available: string[]): { months: string[]; missing: string[] } {
  const newest = [...available].sort().at(-1);
  if (!newest) return { months: [], missing: [] };
  const wanted = monthsBetween(`${lastCompleteYear(newest)}01`, newest);
  return {
    months: wanted.filter((month) => available.includes(month)).reverse(),
    missing: wanted.filter((month) => !available.includes(month)),
  };
}

/** '202606' to '2026-06-01'. */
export function firstDay(month: string): string {
  return `${month.slice(0, 4)}-${month.slice(4)}-01`;
}

/** '202606' to '2026-06-30'. */
export function lastDay(month: string): string {
  const date = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(4)), 0));
  return date.toISOString().slice(0, 10);
}
