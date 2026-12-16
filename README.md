# Airport Investment Agent

A chat agent that helps investment analysts find US airports where renovation would be most profitable. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the design.

**Status:** only the infrastructure exists (agent loop, SSE server, tool registry, chat UI, empty database). No airport tools or data are connected yet, so it cannot answer airport questions.

## Layout

npm workspaces:

| Folder        | Contents                                    | Port |
| ------------- | ------------------------------------------- | ---- |
| `apps/server` | Express server: agent loop, tools, SSE API  | 3000 |
| `apps/web`    | Next.js chat UI, which forwards to the server | 3001 |

## Setup

Requires Node.js 22 or later.

```bash
npm install
cp .env.example .env    # then set OPENAI_API_KEY
npm run dev
```

Then open http://localhost:3001.

The app does not use the database yet. To create it (requires Docker):

```bash
npm run db:up
npm run db:migrate
```

These go in `.env` at the repository root:

| Variable          | Required | Default                     |
| ----------------- | -------- | --------------------------- |
| `OPENAI_API_KEY`  | yes      |                             |
| `OPENAI_BASE_URL` | no       | `https://api.openai.com/v1` |
| `OPENAI_MODEL`    | no       | `gpt-4.1-mini`              |
| `PORT`            | no       | `3000`                      |
| `DATABASE_URL`    | for `db:migrate` |                     |
| `DB_PORT`         | no       | `5432`                      |

If port 5432 is taken, set `DB_PORT` to another port and use the same port in `DATABASE_URL`.

If you change `PORT`, also set `AGENT_URL=http://localhost:<port>` in `apps/web/.env.local`. With Docker Compose this is not needed, and `WEB_PORT` sets the UI's port.

To use another provider with an OpenAI-compatible API, set all three `OPENAI_*` variables to that provider's key, base URL and model name. It must support Chat Completions with tool calling.

| Command         | Purpose                                         |
| --------------- | ----------------------------------------------- |
| `npm run dev`   | Run both apps with reload on change             |
| `npm run build` | Type-check and build both apps                  |
| `npm test`      | Run all tests (no API key or network used)      |
| `npm run db:up` | Start PostgreSQL in Docker                      |
| `npm run db:migrate` | Apply pending migrations                   |
| `npm run db:reset` | Delete the local database and its data       |

Add `-w apps/server` or `-w apps/web` to run `dev`, `build` or `test` for one app. After a build, `npm start -w <app>` runs it.

With Docker: `docker compose up --build`. This also starts the database and applies migrations.

## API

`POST /api/agent/stream` takes `{"message": "..."}` and streams Server-Sent Events: `thought`, `tool_call`, `tool_result`, then `final_answer` or `error`.

```bash
curl -N http://localhost:3000/api/agent/stream \
  -H 'Content-Type: application/json' \
  -d '{"message": "What can you help me with?"}'
```

The endpoint has no authentication or rate limiting.
