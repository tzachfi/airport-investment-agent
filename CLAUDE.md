# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Goal and current state

The goal is a chat agent that helps investment analysts find US airports where renovation would be most profitable. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) is the spec. Read it before changing code, and follow its status labels: build **Decided** items as written, keep **Proposed** items easy to change, and ask the user before building anything **Open** (section 10).

The infrastructure exists: the agent loop, SSE server, tool registry, saved chats, the chat UI, the database and the ingest script. All tools in section 4 are built.

[docs/DESIGN.md](docs/DESIGN.md) is the one-page summary for reviewers. Update it when the scoring, the tradeoffs or the use of AI change.

The stack is decided: TypeScript throughout, Express and the `openai` SDK for the backend, Next.js for the UI.

## Commands

npm workspaces: `apps/server` (Express agent) and `apps/web` (Next.js chat UI). Requires Node 22+. Run from the repository root.

```bash
npm install
cp .env.example .env                        # set OPENAI_API_KEY; the server exits at startup without it or DATABASE_URL
npm run db:up                               # start PostgreSQL in Docker
npm run db:migrate                          # apply pending migrations
npm run db:reset                            # delete the local database and its data
npm run ingest                              # download and load new BTS and FAA files (first run: about 600 MB)
npm run ingest -- --offline                 # load only the files in data/raw
npm run dev                                 # both apps: UI on :3001, agent on :3000
npm run dev:server                          # agent only (also: dev:web)
npm run build                               # type-check and build both
npm run typecheck                           # type-check only
npm test                                    # all tests, no API key, network or Docker needed
npm test -w apps/server -- -t "stops at the step limit"   # one test by name
docker compose up --build
```

There is no linter or formatter.

Each app has its own `vitest.config.ts`. The server only collects `src/evals/**/*.eval.ts`, and the web app only `lib/**/*.test.ts`. Other test files are silently ignored unless you extend `include`.

The server, the migration script and ingest read `.env` from the repository root. Next.js does not: web settings go in `apps/web/.env.local`. The only one is `AGENT_URL`, default `http://localhost:3000`.

## How the code fits together

Paths in this section are relative to `apps/server` unless they start with `apps/web`.

`POST /api/agent/stream` (`src/api/app.ts`) validates the request, saves the question, and calls `runAgentLoop` (`src/agent/loop.ts`) with the chat's history. Every `AgentEvent` is written as one SSE event. `src/api/server.ts` only reads the environment, connects and listens. The event, tool and result types shared by all layers are in `src/agent/types.ts`.

- **Loop:** at most 6 model calls per run. Invalid arguments, unknown tools and thrown errors go back to the model as a `ToolResult` error with a `hint`; they do not end the run.
- **Adding a tool:** write a function in `src/agent/tools/` that takes the database and returns an `AgentTool` with a `.strict()` Zod schema, then add it to `createTools` in `registry.ts`. Successful results must include `sources`, `assumptions` and `warnings`. `resolvePeriod` in `period.ts` gives the period and its sources, and the ready `period_not_available` result if the months are not covered. `periodFields` and `checkPeriod` there add the month range to a schema. `places.ts` looks up airport codes, and `figures.ts` has the passenger-flight condition and rounding. `peers.ts` has the national reference group and percentiles. The JSON schema sent to the model and the tool list in the system prompt are derived from that list. Behavioral rules are hand-written in `prompts.ts`.
- **Scoring:** `src/scoring/score.ts` has the default weights and the formula, without database access. `rank-airports.ts` scores the whole national group, then picks the airports asked for. `metrics.ts` has the queries it shares with `compare-airports.ts`. `src/scoring/spill.ts` is the model behind `estimate-unmet-demand.ts`.
- **What limits an airport:** edit `db/capacity-constraints.json`, then run ingest. List an airport only if an official source names the limit. `constraints.ts` in `src/agent/tools` reads the table. It explains results and never changes a figure.
- **Live status:** `get-live-status.ts` is the only tool that uses the network. `faa-events.ts` fetches, checks and caches the FAA feed. Tests pass a fake `fetch` and clock.
- **Chats:** `src/db/chat-store.ts` holds the SQL. `src/agent/history.ts` defines the saved format, limits what the model sees, and rebuilds events for `GET /api/sessions/:id`. Only completed runs save more than the question, and questions without an answer are not sent to the model again. Each message has the `turn` of its question, so runs may overlap. `final_answer` is sent after the save. Assistant messages are saved exactly as the provider returned them, because Gemini needs its `extra_content` back; never send them to the UI.
- **Database:** `db/migrations/*.sql` holds the schema. Add a new numbered file for each change, because applied files are never run again. `src/db/migrate.ts` runs each file in one transaction. `createPool` (`src/db/client.ts`) returns dates as `YYYY-MM-DD` strings and `bigint`/`numeric` as numbers.
- **Ingest:** `src/ingest/run.ts` goes through the sources in order: T-100, on-time, FAA forecast, capacity limits. T-100 must be first because it provides the airports. `releases.ts` decides which files are needed, and `t100.ts`, `on-time.ts` and `taf.ts` each parse and load one format. `check.ts` compares the loaded T-100 totals with the BTS API and only warns. Everything takes one connection (`Db`), so tests can pass PGlite.
- **UI:** `apps/web/components/chat.tsx` holds the state: the open chat (its ID is in the URL as `?chat=`), its turns and the saved chat list. It calls `streamAgent` (`apps/web/lib/agent-stream.ts`) and `apps/web/lib/sessions.ts`. The route handlers in `apps/web/app/api` pass requests and the SSE stream through with `forwardToAgent` (`apps/web/lib/agent-proxy.ts`). Disconnects propagate, so Stop aborts the agent run.
- **Suggested questions:** `src/agent/suggestions.ts` makes a second model call after `final_answer` and parses its plain-text reply. A failure is only logged. In the UI a turn is done when its answer arrives, not when the stream ends, so never make the composer wait for `suggestions`.
- **Progress card:** `toSteps` (`apps/web/lib/steps.ts`) turns a turn's events into the rows shown by `progress.tsx`. A new tool needs no UI change.
- **Look:** plain CSS in `apps/web/app/globals.css`. The colors and sizes come from the Stitch project `4093890036179068538`. Its comments are only visible in a browser, not through the Stitch MCP. Fonts are downloaded by `next/font` at build time, so a build needs network access.
- **Shared types:** the UI imports `AgentEvent` through the `@server/*` path alias. Use `import type` only, so server code never reaches the browser bundle.
- **Database tests:** `schema`, `ingest`, `history`, `chat`, `find-airports`, `compare-airports`, `get-route-mix`, `get-live-status`, `rank-airports` and `estimate-unmet-demand` in `src/evals` run the real migrations in PGlite, which is PostgreSQL inside the Node process.
- **API tests:** `src/evals/chat.eval.ts` sends HTTP requests to `createApp` with a scripted model. Calls for suggestions have no tools, and go to a separate mock.
- **Agent tests:** `runScripted` in `src/evals/agent.eval.ts` replays scripted model turns through the real loop, with a stand-in `echo_code` tool. Use it for loop and tool behavior. It does not test how a real model picks tools.

## Gaps between the code and the spec

- Answers are shown as markdown only. The KPI cards, chart and sources box in the mockup wait for real tool results.
- SSE carries whole steps, and `final_answer` arrives in one piece. Model output is not streamed token by token.

## Constraints

- The LLM provider must stay swappable through `OPENAI_API_KEY`, `OPENAI_BASE_URL` and `OPENAI_MODEL`. Use only Chat Completions with function tools. Avoid the Responses API and other OpenAI-only features, which compatible providers may not support.
- ESM with `NodeNext`: relative imports need the `.js` extension, even from `.ts` files. This applies to `apps/server`; `apps/web` uses `Bundler` resolution and no extensions.
- Stay on Zod v3. `zod-to-json-schema` produces empty schemas from Zod v4.
- Give every array in a Zod schema a `.max()`, including airport `codes`. Zod v3 has a memory-exhaustion advisory for unbounded arrays (GHSA-mrhx-c7xc-m3w5).
