import { createWriteStream } from 'node:fs';
import { mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import yauzl from 'yauzl';

const LIST_TIMEOUT_MS = 60_000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;

/** Finds the .zip links on a page. Returns file name to URL. */
export async function listRemote(pageUrl: string): Promise<Map<string, string>> {
  const response = await fetch(pageUrl, { signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${pageUrl}`);
  return zipLinks(await response.text(), pageUrl);
}

export function zipLinks(html: string, pageUrl: string): Map<string, string> {
  const links = new Map<string, string>();
  for (const [, href] of html.matchAll(/href="([^"]+\.zip)"/gi)) {
    const url = new URL(href!, pageUrl);
    links.set(decodeURIComponent(url.pathname.split('/').at(-1)!), url.href);
  }
  return links;
}

export async function listLocal(dir: string): Promise<string[]> {
  await mkdir(dir, { recursive: true });
  return readdir(dir);
}

/** Downloads to a temporary name first, so an interrupted download is never mistaken for a file. */
export async function download(url: string, target: string): Promise<void> {
  const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!response.ok || !response.body) throw new Error(`HTTP ${response.status} from ${url}`);
  const partial = `${target}.part`;
  try {
    await pipeline(Readable.fromWeb(response.body), createWriteStream(partial));
    // Error pages can arrive with status 200. Zip files start with "PK".
    const file = await open(partial);
    const { buffer } = await file.read(Buffer.alloc(2), 0, 2, 0).finally(() => file.close());
    if (buffer.toString('latin1') !== 'PK') throw new Error(`Not a zip file: ${url}`);
    await rename(partial, target);
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
}

/** When the file was downloaded, as far as the file system knows. */
export async function modifiedAt(dir: string, names: string[]): Promise<Date> {
  const times = await Promise.all(
    names.map(async (name) => (await stat(path.join(dir, name))).mtimeMs),
  );
  return new Date(Math.min(...times));
}

/** Streams the lines of the only data file in a BTS zip. */
export async function* zipLines(zipPath: string): AsyncGenerator<string> {
  const zip = await yauzl.openPromise(zipPath);
  try {
    for await (const entry of zip.eachEntry()) {
      if (!/\.asc$/i.test(entry.fileName)) continue;
      const stream = await zip.openReadStreamPromise(entry);
      stream.setEncoding('latin1');
      let failure: Error | undefined;
      stream.on('error', (error: Error) => (failure = error));
      yield* createInterface({ input: stream, crlfDelay: Infinity });
      // readline ends quietly when its input fails.
      if (failure) throw failure;
      return;
    }
    throw new Error(`No .asc file in ${zipPath}`);
  } finally {
    zip.close();
  }
}

/** Reads one entry of a zip, given as a path or as the zip's own bytes. */
export async function zipEntry(source: string | Buffer, name: string): Promise<Buffer> {
  const zip =
    typeof source === 'string'
      ? await yauzl.openPromise(source)
      : await yauzl.fromBufferPromise(source);
  try {
    for await (const entry of zip.eachEntry()) {
      if (entry.fileName !== name) continue;
      const chunks: Buffer[] = [];
      for await (const chunk of await zip.openReadStreamPromise(entry)) chunks.push(chunk as Buffer);
      return Buffer.concat(chunks);
    }
    throw new Error(`${name} not found in zip`);
  } finally {
    zip.close();
  }
}
