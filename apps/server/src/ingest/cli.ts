import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { config } from 'dotenv';
import { createPool } from '../db/client.js';
import { ingest } from './run.js';

// The paths are the same depth from src/ingest and dist/ingest.
const ENV_FILE = fileURLToPath(new URL('../../../../.env', import.meta.url));
const DATA_DIR = fileURLToPath(new URL('../../../../data/raw', import.meta.url));
const CONSTRAINTS_FILE = fileURLToPath(
  new URL('../../db/capacity-constraints.json', import.meta.url),
);

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { offline: { type: 'boolean', default: false } } });
  config({ path: ENV_FILE, quiet: true });
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');

  const pool = createPool(url);
  try {
    const client = await pool.connect();
    try {
      const problems = await ingest({
        db: { query: (sql, params) => client.query(sql, params) },
        dir: DATA_DIR,
        offline: values.offline,
        constraintsFile: CONSTRAINTS_FILE,
      });
      if (problems.length > 0) {
        console.error(`\nFinished with problems:\n${problems.map((p) => `- ${p}`).join('\n')}`);
        // Lets cron report it. Anything that did load is kept.
        process.exitCode = 1;
      } else {
        console.log('\nDone');
      }
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
