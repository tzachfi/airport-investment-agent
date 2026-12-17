# Airport Investment Agent

A chat agent that helps investment analysts find US airports where renovation would be most profitable. Start with the one-page [design document](docs/DESIGN.md). [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) has the details.

The agent can list the airports in a region, state or metro area, rank airports as candidates for expansion, compare airports on congestion, traffic and growth, show the long-haul share of an airport's flights, estimate its unmet demand, and check its current FAA delays.

## Architecture

![Architecture and data model: the chat UI, agent loop, tools, scoring, data sources and database tables](docs/Airport%20investment%20agent%20architecture%20and%20data%20model.png)

Original design sketch. The tools now read the monthly tables instead of `airport_year_metrics`, and some of their inputs have changed. [ARCHITECTURE.md](docs/ARCHITECTURE.md) is up to date.

## Layout

npm workspaces:

| Folder        | Contents                                    | Port |
| ------------- | ------------------------------------------- | ---- |
| `apps/server` | Express server: agent loop, tools, SSE API  | 3000 |
| `apps/web`    | Next.js chat UI, which forwards to the server | 3001 |

## Setup

### What you need

- **Node.js 22 or later** (`node --version`)
- **Docker**, installed and running. It runs the PostgreSQL database.
- **An API key** for OpenAI, or for another provider with an OpenAI-compatible API
- About 600 MB of downloads for the airport data, and about 2 GB of free disk space in total

### Steps

Run everything from the repository root.

**1. Get the code and install the packages**

```bash
git clone https://github.com/tzachfi/airport-investment-agent.git
cd airport-investment-agent
npm install
```

**2. Add your API key**

```bash
cp .env.example .env
```

Open `.env` and replace `sk-your-key-here` with your key. The other values work as they are. If you don't use OpenAI, see [Using another AI provider](#using-another-ai-provider).

**3. Start the database and create the tables**

```bash
npm run db:up
npm run db:migrate
```

**4. Load the airport data** (once, about 12 minutes on a fast connection)

```bash
npm run ingest
```

This downloads public BTS and FAA files and loads them. Without it the app starts, but the agent has no data to answer with. If it stops halfway, run it again: it continues with what is missing.

**5. Start the app**

```bash
npm run dev
```

Open **http://localhost:3001** and ask, for example, "Which airports in New England are strong candidates for terminal expansion?"

Press Ctrl+C to stop. Next time, run only `npm run db:up` and `npm run dev`.

### If something goes wrong

| Problem | Solution |
| --- | --- |
| `Invalid environment` when the server starts | `.env` is missing, or `OPENAI_API_KEY` or `DATABASE_URL` is not set in it. |
| `Cannot connect to the Docker daemon` | Start Docker, then run the command again. |
| Port 5432 is already in use | In `.env`, add `DB_PORT=5433` and change the port in `DATABASE_URL` to 5433. |
| Port 3000 is already in use | Set another `PORT` in `.env`, and put `AGENT_URL=http://localhost:<that port>` in a new file, `apps/web/.env.local`. |
| The agent says it has no data | Run `npm run ingest` and check that it ends without errors. |
| You want to start over | `npm run db:reset` deletes the database, **including saved chats**. Then repeat steps 3 and 4. Downloaded files are kept. |

### Running everything in Docker

This replaces step 5, and also applies migrations. Do steps 1 to 4 first, because the data is loaded from your machine, not from a container. Stop `npm run dev` if it is running, because it uses the same ports.

```bash
docker compose up --build
```

Then open http://localhost:3001. Here a different `PORT` in `.env` needs no `AGENT_URL`, and `WEB_PORT` changes the port of the UI.

## Configuration

Settings go in `.env` at the repository root:

| Variable          | Required | Default                     | Purpose |
| ----------------- | -------- | --------------------------- | ------- |
| `OPENAI_API_KEY`  | yes      |                             | Key for the AI provider |
| `OPENAI_BASE_URL` | no       | `https://api.openai.com/v1` | Address of the AI provider |
| `OPENAI_MODEL`    | no       | `gpt-4.1-mini`              | Model name |
| `DATABASE_URL`    | yes      | set in `.env.example`       | Database connection |
| `DB_PORT`         | no       | `5432`                      | Port of the database on your machine |
| `PORT`            | no       | `3000`                      | Port of the agent server |

### Using another AI provider

The provider must support Chat Completions with tool calling. Set all three `OPENAI_*` variables. For example, for Google Gemini:

```bash
OPENAI_API_KEY=your-gemini-key
OPENAI_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai/
OPENAI_MODEL=the-model-name
```

## Commands

| Command              | Purpose                                                 |
| -------------------- | ------------------------------------------------------- |
| `npm run dev`        | Run both apps, and reload them on change                 |
| `npm test`           | Run all tests. Needs no API key, network or database     |
| `npm run build`      | Type-check and build both apps                           |
| `npm run ingest`     | Load new airport data                                    |
| `npm run db:up`      | Start the database                                       |
| `npm run db:migrate` | Create or update the tables                              |
| `npm run db:reset`   | Delete the database, including saved chats               |

Add `-w apps/server` or `-w apps/web` to run `dev`, `build` or `test` for one app. After a build, `npm start -w <app>` runs it.

## Airport data

- `npm run ingest` only loads what is new, so it can run on a schedule. It exits with a non-zero code if a file could not be checked, downloaded or loaded, and keeps the previous data.
- It also compares passenger totals with the BTS open data API, and logs a warning if they differ.
- To load files without using the network, put them in `data/raw/` and run `npm run ingest -- --offline`.
- What limits each airport (terminal, runway or regulation) is researched by hand in `apps/server/db/capacity-constraints.json`, with a source for each. `ingest` loads that file too.

## API

`POST /api/agent/stream` takes `{"message": "...", "sessionId": "..."}` and streams Server-Sent Events: `session`, then `thought`, `tool_call` and `tool_result`, then `final_answer` or `error`. After a `final_answer`, `suggestions` may follow with questions to ask next. If the answer could not be saved, an `error` follows instead.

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
