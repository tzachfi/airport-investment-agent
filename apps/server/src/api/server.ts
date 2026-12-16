import { fileURLToPath } from 'node:url';
import { config } from 'dotenv';
import express, { type NextFunction, type Request, type Response } from 'express';
import OpenAI from 'openai';
import { z } from 'zod';
import { runAgentLoop } from '../agent/loop.js';
import type { AgentEvent } from '../agent/types.js';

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
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  })
  .safeParse(process.env);

if (!envResult.success) {
  console.error('Invalid environment:', envResult.error.flatten().fieldErrors);
  process.exit(1);
}
const env = envResult.data;

const HEARTBEAT_MS = 15_000;
const SHUTDOWN_GRACE_MS = 10_000;

const client = new OpenAI({
  apiKey: env.OPENAI_API_KEY,
  baseURL: env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
  timeout: 60_000,
  maxRetries: 2,
});

const requestBody = z.object({ message: z.string().trim().min(1).max(8_000) });

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '64kb' }));

app.get('/health', (_req, res) => {
  res.json({ status: 'ok' });
});

app.post('/api/agent/stream', async (req, res) => {
  const body = requestBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: 'Invalid request body', issues: body.error.issues });
    return;
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no', // stops nginx from buffering the stream
  });
  res.flushHeaders();

  const send = (event: AgentEvent) => {
    if (res.writableEnded || res.destroyed) return;
    res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  };

  // Stop spending tokens once nobody is listening.
  const abort = new AbortController();
  const heartbeat = setInterval(() => res.write(': ping\n\n'), HEARTBEAT_MS);
  res.on('close', () => {
    clearInterval(heartbeat);
    abort.abort();
  });

  try {
    const result = await runAgentLoop({
      client,
      model: env.OPENAI_MODEL,
      userMessage: body.data.message,
      onEvent: send,
      signal: abort.signal,
    });
    console.log(
      JSON.stringify({
        msg: 'agent_run',
        status: result.status,
        steps: result.steps,
        usage: result.usage,
      }),
    );
  } catch (error) {
    console.error('Agent run crashed', error);
    send({ type: 'error', code: 'INTERNAL_ERROR', message: 'An unexpected error occurred.' });
  } finally {
    res.end();
  }
});

// Four parameters are required for Express to treat this as an error handler.
app.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) {
    next(error);
    return;
  }
  // body-parser attaches a 4xx status to malformed or oversized bodies.
  const status = (error as { status?: number } | null)?.status;
  if (status && status >= 400 && status < 500) {
    res.status(status).json({ error: 'Malformed request' });
    return;
  }
  console.error('Unhandled request error', error);
  res.status(500).json({ error: 'Internal server error' });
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
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), SHUTDOWN_GRACE_MS).unref();
  });
}
