import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from 'dotenv';
import pg from 'pg';

// Same depth from src/db and dist/db.
const MIGRATIONS_DIR = fileURLToPath(new URL('../../db/migrations', import.meta.url));
const ENV_FILE = fileURLToPath(new URL('../../../../.env', import.meta.url));

/** Any constant works, as long as every migration run uses the same one. */
const LOCK_ID = 727_001;

/** One database connection. Small enough that tests can pass PGlite instead of `pg`. */
export interface MigrationConnection {
  /** Runs SQL that may hold several statements. */
  exec(sql: string): Promise<unknown>;
  query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
}

/** Applies pending migrations in name order and returns the names of those applied. */
export async function migrate(db: MigrationConnection): Promise<string[]> {
  const files = (await readdir(MIGRATIONS_DIR)).filter((name) => name.endsWith('.sql')).sort();

  await db.query('SELECT pg_advisory_lock($1)', [LOCK_ID]);
  try {
    await db.exec(`CREATE TABLE IF NOT EXISTS public.schema_migration (
      name        text PRIMARY KEY,
      applied_at  timestamptz NOT NULL DEFAULT now()
    )`);
    const { rows } = await db.query('SELECT name FROM public.schema_migration');
    const done = new Set((rows as { name: string }[]).map((row) => row.name));

    const applied: string[] = [];
    for (const name of files) {
      if (done.has(name)) continue;
      const sql = await readFile(path.join(MIGRATIONS_DIR, name), 'utf8');
      await db.exec('BEGIN');
      try {
        await db.exec(sql);
        await db.query('INSERT INTO public.schema_migration (name) VALUES ($1)', [name]);
        await db.exec('COMMIT');
      } catch (error) {
        // If the connection is gone, the rollback fails too. Report the original error.
        await db.exec('ROLLBACK').catch(() => {});
        throw new Error(`Migration ${name} failed`, { cause: error });
      }
      applied.push(name);
    }
    return applied;
  } finally {
    // Closing the connection also releases the lock, so a failure here is harmless.
    await db.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]).catch(() => {});
  }
}

async function main(): Promise<void> {
  config({ path: ENV_FILE, quiet: true });
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL is not set');

  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    const applied = await migrate({
      exec: (sql) => client.query(sql),
      query: (sql, params) => client.query(sql, params),
    });
    console.log(applied.length > 0 ? `Applied: ${applied.join(', ')}` : 'Nothing to apply');
  } finally {
    await client.end();
  }
}

// Run only as a script, not when a test imports this file.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
