# Airport Investment Agent

A chat agent that helps investment analysts find US airports where renovation would be most profitable. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the design.

**Status:** in progress. The agent can list the airports in a region, state or metro area, rank airports as candidates for expansion, compare airports on congestion, traffic and growth, show the long-haul share of an airport's flights, estimate its unmet demand, and check its current FAA delays.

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
npm run db:up           # requires Docker
npm run db:migrate
npm run dev
```

Then open http://localhost:3001.

Chats are saved in the database and can be reopened from the sidebar. The agent's answers need the airport data. To load it:

```bash
npm run ingest
```

`ingest` downloads public BTS and FAA files to `data/raw/`, about 600 MB the first time. After that it only loads what is new, so it can run as a cron job. It exits with a non-zero code if any file could not be checked, downloaded or loaded; the previous data is kept. It also compares passenger totals with the BTS open data API and logs a warning if they differ. To load files without using the network, put them in `data/raw/` and run `npm run ingest -- --offline`.

What limits each airport (terminal, runway or regulation) is researched by hand in `apps/server/db/capacity-constraints.json`, with a source for each. `ingest` loads that file too.

These go in `.env` at the repository root:

| Variable          | Required | Default                     |
| ----------------- | -------- | --------------------------- |
| `OPENAI_API_KEY`  | yes      |                             |
| `OPENAI_BASE_URL` | no       | `https://api.openai.com/v1` |
| `OPENAI_MODEL`    | no       | `gpt-4.1-mini`              |
| `PORT`            | no       | `3000`                      |
| `DATABASE_URL`    | yes      |                             |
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
| `npm run ingest` | Download and load new airport data              |
| `npm run db:reset` | Delete the local database and its data       |

Add `-w apps/server` or `-w apps/web` to run `dev`, `build` or `test` for one app. After a build, `npm start -w <app>` runs it.

With Docker: `docker compose up --build`. This also starts the database and applies migrations.

## API

`POST /api/agent/stream` takes `{"message": "...", "sessionId": "..."}` and streams Server-Sent Events: `session`, then `thought`, `tool_call` and `tool_result`, then `final_answer` or `error`. If an answer could not be saved, an `error` follows the `final_answer`.

Leave out `sessionId` to start a new chat. The `session` event contains its ID; send that ID with the next message to ask a follow-up.

```bash
curl -N http://localhost:3000/api/agent/stream \
  -H 'Content-Type: application/json' \
  -d '{"message": "What can you help me with?"}'
```

| Endpoint | Returns |
| --- | --- |
| `GET /api/sessions` | The 50 most recently updated chats |
| `GET /api/sessions/:id` | One chat with its questions and events |

There is no authentication or rate limiting. Anyone who can reach the server can read every chat.
