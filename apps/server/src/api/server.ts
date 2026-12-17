import { fileURLToPath } from 'node:url';
import { config } from 'dotenv';
import OpenAI from 'openai';
import { z } from 'zod';
import { providerId } from '../agent/history.js';
import { createTools } from '../agent/tools/registry.js';
import { createPool } from '../db/client.js';
import { createApp } from './app.js';

// The .env file is at the repository root, but npm runs workspace scripts from apps/server.
// This path is the same depth from src/api and dist/api.
config({ path: fileURLToPath(new URL('../../../../.env', import.meta.url)), quiet: true });

const envResult = z
  .object({
    OPENAI_API_KEY: z.string().min(1),
    // Any OpenAI-compatible provider. Unset or blank means OpenAI itself.
    OPENAI_BASE_URL: z
      .union([z.literal('').transform(() => undefined), z.string().url()])
      .optional(),
    OPENAI_MODEL: z.string().min(1).default('gpt-4.1-mini'),
    DATABASE_URL: z.string().min(1),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  })
  .safeParse(process.env);

if (!envResult.success) {
  console.error('Invalid environment:', envResult.error.flatten().fieldErrors);
  process.exit(1);
}
const env = envResult.data;

const SHUTDOWN_GRACE_MS = 10_000;

const baseURL = env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1';
const client = new OpenAI({
  apiKey: env.OPENAI_API_KEY,
  baseURL,
  timeout: 60_000,
  maxRetries: 2,
});

// Report an unresponsive database as an error instead of hanging. Ingest sets no limits,
// because its statements can run for minutes.
const pool = createPool(env.DATABASE_URL, {
  connectionTimeoutMillis: 5_000,
  query_timeout: 10_000,
});
const app = createApp({
  client,
  model: env.OPENAI_MODEL,
  provider: providerId(baseURL),
  db: pool,
  tools: createTools(pool),
});

const server = app.listen(env.PORT, (error?: Error) => {
  if (error) {
    console.error('Failed to start server', error);
    process.exit(1);
  }
  console.log(`Agent service listening on http://localhost:${env.PORT}`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    server.close(() => void pool.end().finally(() => process.exit(0)));
    setTimeout(() => process.exit(1), SHUTDOWN_GRACE_MS).unref();
  });
}
