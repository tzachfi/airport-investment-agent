import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import type OpenAI from 'openai';
import { z } from 'zod';
import { selectHistory, toModelMessages, toTurns, type SavedMessage } from '../agent/history.js';
import { runAgentLoop } from '../agent/loop.js';
import { suggestQuestions } from '../agent/suggestions.js';
import type { AgentEvent, AgentTool } from '../agent/types.js';
import {
  appendAnswer,
  appendQuestion,
  cleanText,
  createSession,
  getSession,
  listSessions,
  loadMessages,
  saveSuggestions,
  type ChatDb,
} from '../db/chat-store.js';

const HEARTBEAT_MS = 15_000;

const sessionId = z.string().uuid();
const requestBody = z.object({
  message: z
    .string()
    // Clean here too, so the model sees the same text that is saved.
    .transform(cleanText)
    .pipe(z.string().trim().min(1).max(8_000)),
  sessionId: sessionId.optional(),
});

export interface AppOptions {
  client: OpenAI;
  model: string;
  /** Identifies the API behind `client`. See `providerId`. */
  provider: string;
  db: ChatDb;
  tools: readonly AgentTool[];
}

/** A failed database call. Reported as a 503. */
class StorageError extends Error {}

async function storage<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (cause) {
    throw new StorageError('Chat storage failed', { cause });
  }
}

export function createApp({ client, model, provider, db, tools }: AppOptions): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '64kb' }));

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  app.get('/api/sessions', async (_req, res) => {
    res.json({ sessions: await storage(listSessions(db)) });
  });

  app.get('/api/sessions/:id', async (req, res) => {
    const id = sessionId.safeParse(req.params.id);
    if (!id.success) {
      res.status(400).json({ error: 'Invalid chat ID' });
      return;
    }
    const session = await storage(getSession(db, id.data));
    if (!session) {
      res.status(404).json({ error: 'Chat not found' });
      return;
    }
    res.json({ ...session, turns: toTurns(await storage(loadMessages(db, session.id))) });
  });

  app.post('/api/agent/stream', async (req, res) => {
    const body = requestBody.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: 'Invalid request body', issues: body.error.issues });
      return;
    }
    const { message } = body.data;

    // Stop spending tokens once nobody is listening.
    const abort = new AbortController();
    res.on('close', () => abort.abort());

    let saved: SavedMessage[] = [];
    let session;
    let turn = 0;
    if (body.data.sessionId) {
      session = await storage(getSession(db, body.data.sessionId));
      if (!session) {
        res.status(404).json({ error: 'Chat not found' });
        return;
      }
      saved = await storage(loadMessages(db, session.id));
      turn = await storage(appendQuestion(db, session.id, message));
    } else {
      session = await storage(createSession(db, message));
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
    const heartbeat = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) res.write(': ping\n\n');
    }, HEARTBEAT_MS);

    /** Suggestions are optional, so a failure is only logged. */
    const suggest = async (id: string, turn: number, questions: string[], answer: string) => {
      try {
        const { signal } = abort;
        const suggestions = await suggestQuestions({ client, model, tools, questions, answer, signal });
        if (suggestions.length === 0) return;
        send({ type: 'suggestions', questions: suggestions });
        await saveSuggestions(db, id, turn, suggestions);
      } catch (error) {
        if (!abort.signal.aborted) console.error('Suggesting questions failed', error);
      }
    };

    // Held back until the answer is saved, so an immediate follow-up has it in its history.
    let finalAnswer: Extract<AgentEvent, { type: 'final_answer' }> | undefined;

    try {
      send({ type: 'session', sessionId: session.id, title: session.title ?? '' });
      const result = await runAgentLoop({
        client,
        model,
        provider,
        userMessage: message,
        history: toModelMessages(selectHistory(saved), { provider, model }),
        onEvent: (event) => {
          if (event.type === 'final_answer') finalAnswer = event;
          else send(event);
        },
        signal: abort.signal,
        tools,
      });
      console.log(
        JSON.stringify({
          msg: 'agent_run',
          status: result.status,
          steps: result.steps,
          usage: result.usage,
        }),
      );
      // Failed and stopped runs keep only the question, so the history is always valid to resend.
      if (result.status === 'completed') {
        let saveFailed = false;
        try {
          await appendAnswer(db, session.id, turn, result.newMessages);
        } catch (error) {
          console.error('Saving the answer failed', error);
          saveFailed = true;
        }
        if (finalAnswer) send(finalAnswer);
        if (saveFailed) {
          send({
            type: 'error',
            code: 'STORAGE_ERROR',
            message: 'This answer could not be saved. It will be missing when you reopen the chat.',
          });
        } else if (finalAnswer) {
          const earlier = saved.flatMap((item) => (item.role === 'user' ? [item.content.text] : []));
          await suggest(session.id, turn, [...earlier, message], finalAnswer.content);
        }
      }
    } catch (error) {
      console.error('Agent run crashed', error);
      send({ type: 'error', code: 'INTERNAL_ERROR', message: 'An unexpected error occurred.' });
    } finally {
      clearInterval(heartbeat);
      res.end();
    }
  });

  // Four parameters are required for Express to treat this as an error handler.
  app.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    if (error instanceof StorageError) {
      console.error(error.message, error.cause);
      res.status(503).json({ error: 'Chat storage is unavailable. Please try again.' });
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

  return app;
}
