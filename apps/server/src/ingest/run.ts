import path from 'node:path';
import { checkT100 } from './check.js';
import { loadConstraints } from './constraints.js';
import { type Db, queryRows, recordRun, type Source } from './db.js';
import { download, listLocal, listRemote, modifiedAt, zipLines } from './files.js';
import { loadOnTime, parseOnTime } from './on-time.js';
import {
  groupReleases,
  parseOnTime as parseOnTimeName,
  parseT100 as parseT100Name,
  parseTaf as parseTafName,
  type Release,
  selectOnTimeMonths,
  selectT100Periods,
} from './releases.js';
import { loadT100, parseT100, type T100Data } from './t100.js';
import { loadTaf, readTaf } from './taf.js';

const BTS = 'https://www.bts.gov/browse-statistical-products-and-data/bts-publications';
const PAGES = {
  domestic: `${BTS}/data-bank-28ds-t-100-domestic-segment-data`,
  international: `${BTS}/data-bank-28is-t-100-and-t-100f-internationa-0`,
  onTime: `${BTS}/airline-service-quality-performance-234-time`,
  taf: 'https://taf.faa.gov/',
};

const LOCK_ID = 727_002;

export interface IngestOptions {
  db: Db;
  /** Downloads go here. Files put here by hand are used too. */
  dir: string;
  /** Use only the files in `dir`. */
  offline: boolean;
  /** What limits each airport, researched by hand. */
  constraintsFile: string;
}

/** Loads every source that has something new. Returns the problems; empty means success. */
export async function ingest(options: IngestOptions): Promise<string[]> {
  const { db } = options;
  const [lock] = await queryRows<{ locked: boolean }>(
    db,
    'SELECT pg_try_advisory_lock($1) AS locked',
    [LOCK_ID],
  );
  if (!lock!.locked) return ['Another ingest is already running'];
  try {
    // We hold the lock, so a run that is still "running" was interrupted.
    await db.query(`UPDATE aviation.ingest_run SET status = 'failed' WHERE status = 'running'`);
    const job = new Ingest(options);
    // T-100 first: it provides the airports that the others refer to.
    await job.source('T-100', () => job.t100());
    if (!options.offline) await job.check();
    await job.source('On-time', () => job.onTime());
    await job.source('FAA forecast', () => job.taf());
    await job.source('Capacity limits', () => job.constraints());
    return job.problems;
  } finally {
    await db.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]).catch(() => {});
  }
}

class Ingest {
  readonly problems: string[] = [];

  constructor(private readonly options: IngestOptions) {}

  /** One failing source must not stop the others. */
  async source(label: string, load: () => Promise<void>): Promise<void> {
    console.log(label);
    try {
      await load();
    } catch (error) {
      this.problem(`${label}: ${describe(error)}`);
    }
  }

  async t100(): Promise<void> {
    const files = await this.available([PAGES.domestic, PAGES.international], parseT100Name);
    // A period is usable only when both its domestic and international files exist.
    const domestic = [...files.releases].filter(([key]) => key.startsWith('DD.'));
    const usable = domestic
      .map(([, releases]) => releases[0]!)
      .filter((r) => files.releases.has(`FD.${r.start}.${r.end}`))
      .map(({ start, end }) => ({ start, end }));
    const { periods, missing } = selectT100Periods(usable);
    if (periods.length === 0) throw new Error('no files found');
    if (missing.length > 0) {
      console.warn(`  no file covers ${missing[0]} to ${missing.at(-1)} (${missing.length} months)`);
    }

    for (const period of periods) {
      const range = `${period.start}.${period.end}`;
      await this.load({
        source: 'bts_t100_segment',
        groups: [files.releases.get(`DD.${range}`)!, files.releases.get(`FD.${range}`)!],
        urls: files.urls,
        load: async (runId, paths) => {
          const data: T100Data = { airports: new Map(), segments: new Map() };
          for (const file of paths) await parseT100(zipLines(file), data);
          return loadT100(this.options.db, runId, period, data);
        },
      });
    }
  }

  /**
   * Compares T-100 with BTS open data. Only warns: the API can be behind or down while our data is
   * fine. Runs even when nothing was loaded, because the API gets the newest month after the files.
   */
  async check(): Promise<void> {
    try {
      const check = await checkT100(this.options.db);
      if (!check) return;
      const { months, airports, differences } = check;
      const range = `${months[0]!.slice(0, 7)} to ${months.at(-1)!.slice(0, 7)}`;
      if (differences.length === 0) {
        console.log(`  check: all ${airports} airports match BTS open data, ${range}`);
        return;
      }
      console.warn(
        `  WARNING: ${differences.length} of ${airports} airports differ from BTS open data, ${range}`,
      );
      for (const { iata, ours, bts } of differences.slice(0, 10)) {
        console.warn(`    ${iata}: ${ours} passengers loaded, ${bts} in BTS open data`);
      }
    } catch (error) {
      console.warn(`  WARNING: could not compare with BTS open data: ${describe(error)}`);
    }
  }

  async onTime(): Promise<void> {
    const files = await this.available([PAGES.onTime], parseOnTimeName);
    const { months, missing } = selectOnTimeMonths([...files.releases.keys()]);
    if (months.length === 0) throw new Error('no files found');
    if (missing.length > 0) console.warn(`  no file for ${missing.join(', ')}`);

    for (const month of months) {
      await this.load({
        source: 'bts_on_time',
        groups: [files.releases.get(month)!],
        urls: files.urls,
        load: async (runId, [file]) =>
          loadOnTime(this.options.db, runId, month, await parseOnTime(zipLines(file!), month)),
      });
    }
  }

  async taf(): Promise<void> {
    const files = await this.available([PAGES.taf], parseTafName);
    const releases = files.releases.get('TAF');
    if (!releases) throw new Error('no files found');
    await this.load({
      source: 'faa_taf',
      groups: [releases],
      urls: files.urls,
      load: async (runId, [file]) => loadTaf(this.options.db, runId, await readTaf(file!)),
    });
  }

  async constraints(): Promise<void> {
    const count = await loadConstraints(this.options.db, this.options.constraintsFile);
    console.log(`  ${count} airports`);
  }

  /** Release files on the given pages and in the local folder. */
  private async available(
    pages: string[],
    parse: (name: string) => Release | undefined,
  ): Promise<{ releases: Map<string, Release[]>; urls: Map<string, string> }> {
    const urls = new Map<string, string>();
    for (const page of this.options.offline ? [] : pages) {
      try {
        const links = [...(await listRemote(page))].filter(([name]) => parse(name));
        if (links.length === 0) throw new Error(`no known file names on ${page}`);
        for (const [name, url] of links) urls.set(name, url);
      } catch (error) {
        this.problem(`cannot check for new files: ${describe(error)}`);
      }
    }
    const names = new Set([...urls.keys(), ...(await listLocal(this.options.dir))]);
    const releases = [...names].map(parse).filter((release) => release !== undefined);
    return { releases: groupReleases(releases), urls };
  }

  /** Loads the newest release of each file group, unless it is loaded already. */
  private async load(job: {
    source: Source;
    groups: Release[][];
    urls: Map<string, string>;
    load: (
      runId: number,
      paths: string[],
    ) => Promise<{ periodEnd: string; rowCount: number }>;
  }): Promise<void> {
    const { db, dir } = this.options;
    const newest = job.groups.map((group) => group[0]!.name);
    if (await this.isLoaded(job.source, newest)) {
      console.log(`  ${newest.join(' + ')}: already loaded`);
      return;
    }
    try {
      const files: string[] = [];
      for (const group of job.groups) files.push(await this.obtain(group, job.urls));
      if (files.join() !== newest.join() && (await this.isLoaded(job.source, files))) return;

      const result = await recordRun(
        db,
        {
          source: job.source,
          files,
          fetchedAt: await modifiedAt(dir, files),
          refreshMetrics: job.source !== 'faa_taf',
        },
        (runId) => job.load(runId, files.map((file) => path.join(dir, file))),
      );
      console.log(`  ${files.join(' + ')}: ${result.rowCount} rows, data to ${result.periodEnd}`);
    } catch (error) {
      this.problem(`${newest.join(' + ')}: ${describe(error)}`);
    }
  }

  private async isLoaded(source: Source, files: string[]): Promise<boolean> {
    // The forecast covers the airports known when it was loaded, so it follows every T-100 load.
    const rows = await queryRows(
      this.options.db,
      `SELECT 1 FROM aviation.ingest_run
       WHERE source = $1 AND status = 'succeeded' AND files = $2::text[]
         AND (source <> 'faa_taf' OR id > (
           SELECT coalesce(max(id), 0) FROM aviation.ingest_run
           WHERE source = 'bts_t100_segment' AND status = 'succeeded'))`,
      [source, files],
    );
    return rows.length > 0;
  }

  /** Downloads the newest release. If that fails, falls back to one in the local folder. */
  private async obtain(releases: Release[], urls: Map<string, string>): Promise<string> {
    const local = new Set(await listLocal(this.options.dir));
    for (const { name } of releases) {
      if (local.has(name)) return name;
      const url = urls.get(name);
      if (!url) continue;
      try {
        console.log(`  downloading ${name}`);
        await download(url, path.join(this.options.dir, name));
        return name;
      } catch (error) {
        this.problem(`download failed: ${describe(error)}`);
      }
    }
    throw new Error('not available');
  }

  private problem(message: string): void {
    console.error(`  ${message}`);
    this.problems.push(message);
  }
}

function describe(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  // fetch hides the useful part, such as "socket hang up", in the cause.
  return error.cause instanceof Error ? `${error.message} (${error.cause.message})` : error.message;
}
