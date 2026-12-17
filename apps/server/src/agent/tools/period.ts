import { z } from 'zod';
import { queryRows, type Db } from '../../ingest/db.js';
import type { ToolResult, ToolSource } from '../types.js';

/** First and last month, both included, as YYYY-MM. */
export interface Period {
  from: string;
  to: string;
}

const month = z.string().regex(/^(19|20)\d{2}-(0[1-9]|1[0-2])$/, 'Must be a month as YYYY-MM');

/** Optional month range for a tool's schema. Use it with `.superRefine(checkPeriod)`. */
export const periodFields = {
  from: month.optional().describe('First month, as YYYY-MM. Leave out for the latest 12 months.'),
  to: month.optional().describe('Last month, as YYYY-MM. Required with from.'),
};

export function checkPeriod({ from, to }: Partial<Period>, context: z.RefinementCtx): void {
  if ((from === undefined) !== (to === undefined)) {
    context.addIssue({ code: 'custom', message: 'Set both from and to, or neither.' });
  } else if (from && to && from > to) {
    context.addIssue({ code: 'custom', message: 'from must not be after to.' });
  }
}

const SOURCES = {
  bts_t100_segment: { name: 'BTS T-100 Segment', table: 'aviation.segment_month' },
  bts_on_time: { name: 'BTS on-time data', table: 'aviation.delay_month' },
} as const;

export type MonthlySource = keyof typeof SOURCES;

export type ResolvedPeriod =
  | {
      status: 'ok';
      period: Period;
      sources: ToolSource[];
      /** The months loaded without a gap, for each source. */
      coverage: Partial<Record<MonthlySource, Period>>;
      warnings: string[];
    }
  /** `result` is ready to return from a tool. */
  | { status: 'not_available'; result: ToolResult };

const DEFAULT_MONTHS = 12;

/**
 * Checks that every source covers the requested period. Without a request, gives the latest 12
 * months that all sources cover. Never replaces a requested period with another one.
 */
export async function resolvePeriod(
  db: Db,
  sourceIds: readonly MonthlySource[],
  requested?: Period,
): Promise<ResolvedPeriod> {
  const loaded = await Promise.all(sourceIds.map((id) => loadedRange(db, id)));
  const coverage: Partial<Record<MonthlySource, Period>> = {};
  const sources: ToolSource[] = [];
  for (const [i, range] of loaded.entries()) {
    if (!range) return { status: 'not_available', result: noData(SOURCES[sourceIds[i]!].name) };
    coverage[sourceIds[i]!] = range.period;
    sources.push(range.source);
  }

  // YYYY-MM sorts as text.
  const ranges = Object.values(coverage);
  const available: Period = {
    from: ranges.map((range) => range.from).sort().at(-1)!,
    to: ranges.map((range) => range.to).sort()[0]!,
  };
  if (available.from > available.to) {
    return { status: 'not_available', result: noData('A period covered by all sources') };
  }
  const latest = latestMonths(available);

  if (requested && !covers(available, requested)) {
    return {
      status: 'not_available',
      result: {
        ok: true,
        data: {
          status: 'period_not_available',
          requested,
          available,
          granularity: 'month',
          alternatives: alternatives(requested, available, latest),
        },
        sources,
        assumptions: [],
        warnings: ['The requested period is not fully covered, so no figures were returned.'],
      },
    };
  }

  const warnings: string[] = [];
  if (!requested && countMonths(latest) < DEFAULT_MONTHS) {
    warnings.push(`Only ${countMonths(latest)} months of data are available, not ${DEFAULT_MONTHS}.`);
  }
  return { status: 'ok', period: requested ?? latest, sources, coverage, warnings };
}

export function covers(outer: Period, inner: Period): boolean {
  return outer.from <= inner.from && inner.to <= outer.to;
}

export function countMonths({ from, to }: Period): number {
  return monthIndex(to) - monthIndex(from) + 1;
}

export function shiftMonths({ from, to }: Period, months: number): Period {
  return { from: fromIndex(monthIndex(from) + months), to: fromIndex(monthIndex(to) + months) };
}

/** The last 12 months of a range, or all of it if it is shorter. */
export function latestMonths(range: Period): Period {
  const from = fromIndex(monthIndex(range.to) - DEFAULT_MONTHS + 1);
  return { from: from > range.from ? from : range.from, to: range.to };
}

/** First day of the first and last month, for comparing with a `month` column. */
export function toDates({ from, to }: Period): [string, string] {
  return [`${from}-01`, `${to}-01`];
}

function alternatives(requested: Period, available: Period, latest: Period) {
  const list = [{ label: `latest ${countMonths(latest)} months`, ...latest }];
  // The most recent year in which the same calendar months are covered.
  const years = Math.ceil((monthIndex(requested.to) - monthIndex(available.to)) / 12);
  const sameMonths = shiftMonths(requested, -12 * years);
  if (covers(available, sameMonths) && sameMonths.from !== latest.from) {
    list.push({ label: 'same months in the latest covered year', ...sameMonths });
  }
  return list;
}

/** The unbroken run of loaded months that ends at the newest one. An older gap ends the run. */
async function loadedRange(
  db: Db,
  id: MonthlySource,
): Promise<{ period: Period; source: ToolSource } | undefined> {
  const { name, table } = SOURCES[id];
  const [run] = await queryRows<{ period_end: string; fetched_at: string }>(
    db,
    `SELECT to_char(period_end, 'YYYY-MM-DD') AS period_end,
            to_char(fetched_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS fetched_at
     FROM aviation.ingest_run
     WHERE source = $1 AND status = 'succeeded'
     ORDER BY period_end DESC, id DESC
     LIMIT 1`,
    [id],
  );
  if (!run) return undefined;

  const rows = await queryRows<{ month: string }>(
    db,
    // Looking up each month in the index is much faster than a DISTINCT over all rows.
    `SELECT to_char(m, 'YYYY-MM') AS month
     FROM generate_series(
       (SELECT min(month) FROM ${table})::timestamp, $1::date::timestamp, interval '1 month') AS m
     WHERE EXISTS (SELECT 1 FROM ${table} t WHERE t.month = m::date)
     ORDER BY m DESC`,
    [run.period_end],
  );
  const months = rows.map((row) => row.month);
  const to = months[0];
  if (!to) return undefined;
  let from = to;
  for (const month of months.slice(1)) {
    if (monthIndex(month) !== monthIndex(from) - 1) break;
    from = month;
  }
  return { period: { from, to }, source: { name, data_through: to, fetched_at: run.fetched_at } };
}

function noData(what: string): ToolResult {
  return {
    ok: false,
    error: {
      code: 'TOOL_ERROR',
      message: `${what} has not been loaded.`,
      hint: 'Do not retry. Tell the user the data is unavailable.',
    },
  };
}

function monthIndex(month: string): number {
  return Number(month.slice(0, 4)) * 12 + Number(month.slice(5)) - 1;
}

function fromIndex(index: number): string {
  return `${String(Math.floor(index / 12)).padStart(4, '0')}-${String((index % 12) + 1).padStart(2, '0')}`;
}
