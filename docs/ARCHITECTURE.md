# Airport Investment Agent: architecture

Context for coding assistants and contributors. Read this before changing code.

**Status labels**
- **Decided**: build it this way.
- **Proposed**: the current default. Not confirmed yet, so keep it easy to change.
- **Open**: ask before building.

## 1. Goal

A chat agent that helps analysts at an investment firm find US airports where renovation would be most profitable, based on increased flight and passenger capacity.

It is a take-home exercise scoped to about one day. Prefer clarity and sound reasoning over completeness or polish.

### It must answer

1. Which airports in New England are strong candidates for terminal expansion?
2. Compare LA and Santa Ana airport congestion levels.
3. What is the percentage of long-haul flights out of Anchorage airport?
4. What is the unmet flight demand at SFO, and why?

### Requirements from the brief

- Use public APIs to gather airport and aviation data.
- Rank or compare airports with deterministic logic, not only LLM output.
- Explain reasoning clearly, and state assumptions, uncertainty and scope.
- Support conversational follow-ups through a chat interface (voice is a bonus).
- Deliver source code and a short design document covering scoring methodology, key tradeoffs, and where and how AI is used.

## 2. Rules that must not be broken (Decided)

1. **The LLM never supplies or calculates figures.** It picks tools, passes typed arguments (airport codes, metric, weights) and explains results. Code computes every number.
2. **Same data and same arguments give the same ranking.** Break ties by IATA code.
3. **Live data never enters the investment score.**
4. **Scores are not stored.** Store metrics, and compute scores per request so weights can change.
5. **Every tool result carries its evidence**: source, period covered, and caveats.
6. **Never silently substitute another period.** If the requested period is not available, return that as a status with alternatives.
7. **Keep passenger and cargo flights distinguishable.** Anchorage is a major cargo hub, so mixing them changes its long-haul share.

## 3. Architecture (Decided)

```mermaid
flowchart LR
    UI["Chat UI"] <-->|"POST / SSE"| AGENT["Agent loop (backend)"]
    AGENT <--> LLM["LLM API: picks tools, explains"]
    AGENT <--> CHAT[("PostgreSQL: chat schema")]
    AGENT -->|"codes, weights"| TOOLS["Typed tools"]
    TOOLS <--> SCORE["Scoring: code, no LLM"]
    DB[("PostgreSQL: airport data")] --> SCORE
    TOOLS --> LIVE["FAA live status API"]
    SRC["BTS and FAA sources"] -->|"ingest script"| DB
```

- One backend service and one agent loop. No API gateway, and no routing between agents.
- One PostgreSQL instance. Airport data and chat data live in separate schemas.
- The agent loop streams the answer to the UI over SSE.
- Backend: TypeScript on Node.js with Express, in `apps/server`.
- Chat UI: Next.js (App Router), in `apps/web`. It holds no agent logic or API keys. A route handler forwards the chat request to the backend and streams the SSE response back, so the browser uses one origin.
- One repository with npm workspaces. The UI imports the backend's event types, as types only.
- LLM access: the `openai` SDK against any OpenAI-compatible Chat Completions API. API key, base URL and model come from environment variables, so the provider can be changed without code changes.
- Docker Compose starts the database, applies migrations, then starts the backend and UI.
- Migrations are plain SQL files, applied in name order by a small script that uses `pg`.

**Proposed**
- A committed seed dump makes the demo work without running the ingest.
- Two database users (not built; everything uses one user for now): tools get read-only access to airport data, and the backend can write only to `chat`. The ingest script uses its own credentials.

## 4. Tools

| Tool | Example question | Reads from |
|---|---|---|
| `find_airports(region \| states \| metro)` (built) | Which airports are in New England? | `airport`, `segment_month` |
| `rank_airports(codes?, weights?, limit?)` (built) | Which are strong candidates for terminal expansion? | `segment_month`, `delay_month`, `capacity_constraint` |
| `compare_airports(codes, metrics, from?, to?)` (built) | How does congestion compare between LA and Santa Ana? | `segment_month`, `delay_month` |
| `get_route_mix(code, long_haul_miles?, from?, to?)` (built) | What percentage of Anchorage flights are long haul? | `segment_month` |
| `estimate_unmet_demand(code, from?, to?)` (built) | What is the unmet demand at SFO, and why? | `segment_month`, `delay_month`, `demand_year`, `capacity_constraint` |
| `get_live_status(code)` (built) | Is SFO delayed right now? | FAA live status API |

**Behavior**
- For regional questions the agent calls `find_airports` first, then passes the codes to `rank_airports`.
- "Congestion levels" means the long-term pattern, so use historical data. Live status may be added only as a labeled snapshot.
- "LA" defaults to LAX, and the answer states that assumption.
- Put today's date in the system prompt so relative dates such as "last week" resolve correctly.

**`find_airports`** (Decided)
- Takes exactly one of `region` (a Census division or "US Territories"), `states` (2-letter codes, also for informal areas such as the West Coast) or `metro` (a city, with the state if ambiguous).
- `metro` finds the whole metro area, also when the city is not the main one: "Santa Ana" returns the Los Angeles airports and says so. Common spellings such as "Washington DC" and "Dallas-Fort Worth" work.
- BTS files Guam, American Samoa and the Northern Marianas under "TT". The tool accepts and returns their postal codes instead.
- Returns US airports with at least 10,000 departing passengers in the latest 12 months of T-100 data, largest first, and the number left out. At most 100 are listed, with a warning if there are more.
- This cutoff only removes airstrips. The minimum for ranking is 1,000,000.

**`rank_airports`** (Decided)
- Ranks the given airports, or the whole country without `codes`, by the score in section 6. Returns at most 25, 10 by default.
- Each airport has its rank in the list and nationally, its score, and the figure, percentile and points of each component.
- Always uses the latest 12 months that all sources cover. There is no period input, because delay data starts only in 2025.
- Shows what limits an airport if `capacity_constraint` has it, and warns if it has not been researched. This never changes the score.

**`estimate_unmet_demand`** (Decided)
- Takes one airport, and an optional range of months. Returns the estimate in section 6, always as a range, with a national percentile.
- Explains it with the 5 routes that add most, late arrivals by cause, and what limits the airport if `capacity_constraint` has it.
- Shows the FAA passenger forecast for 5 years later. This is future demand, so it is never added to the estimate.
- Shows the extra time that departure delays keep passengers in the terminal. This is separate from the estimate and from the ranking score.

**`compare_airports`** (Decided)
- Takes 2 to 10 codes and one or more of `congestion`, `traffic` and `growth`. Code returns the highest, the lowest and the difference for each figure.
- Congestion is three separate signals, with no combined score: late share, late share caused by the air traffic system (BTS "NAS"), and load factor. Each has a percentile among US airports with at least 1,000,000 departing passengers in the latest 12 months. The same group and minimum are used for ranking.
- Growth is annualized against the same months 3 and 5 years earlier, with a warning if those months fall in COVID (March 2020 to December 2021). `airport_year_metrics` is not used, because it only has calendar years.

**`get_route_mix`** (Decided)
- Takes one airport. Long haul is 3,000 miles or more, unless the user gives another distance (500 to 10,000).
- The answer is the share of passenger flights. The same figures for cargo flights and for all flights are always included, with a warning when cargo moves the share by 5 points or more, as at Anchorage.
- Also returns passenger flights per distance band, which do not change with the long-haul distance, and the 5 busiest long-haul passenger routes.
- To compare airports, the agent calls it once for each. Code does not calculate the difference.

**Periods** (Decided)
- The historical tools take optional `from` and `to` months. The default is the latest 12 months that all needed sources cover.
- Coverage is checked against the loaded months, and ends at the first gap. A requested period that is not fully covered returns `period_not_available` and no figures.

**`get_live_status`** (Decided)
- Description for the LLM: "Current delays, ground stops and closures at an airport. Use only for questions about conditions right now. Do not use for rankings, investment scoring or typical congestion."
- Reads the JSON feed behind the FAA's own status page. One request covers all airports, so it is cached for 2 minutes. The timeout is 5 seconds. Failures are not cached, and old data is never used in place of current data.
- The FAA does not document this feed. The fields are checked, and a change gives `unavailable`, never "no delays".
- Code decides whether a closure applies now: "DLY 0730-1415" means only at those hours, in UTC. If it cannot read the text, `active_now` is null and the agent quotes the text.
- A notice that only bars some flights, such as private aircraft at LAX, is listed under `notices` and does not count as a closure.
- If the airport is not in the feed, return "no active FAA delays reported", not "not congested".
- If the FAA is unreachable, return `status: "unavailable"`.

**Proposed changes, not on the whiteboard yet**
- Stretch goal: `get_recent_flights(code, from, to)` using OpenSky. This shows flight activity, not demand. OpenSky is licensed for non-commercial use.

### Result shape (Decided)

Every successful result has all of these fields:

```json
{
  "ok": true,
  "data": {},
  "sources": [
    { "name": "BTS T-100 Segment", "data_through": "YYYY-MM", "fetched_at": "YYYY-MM-DD" }
  ],
  "assumptions": [],
  "warnings": []
}
```

A failed call returns `{ "ok": false, "error": { "code", "message", "hint" } }`.

When the requested period is not covered, the call still succeeds, and `data` is:

```json
{
  "status": "period_not_available",
  "requested": { "from": "2026-12", "to": "2026-12" },
  "available": { "from": "2025-01", "to": "2026-09" },
  "granularity": "month",
  "alternatives": [
    { "label": "latest 12 months", "from": "2025-10", "to": "2026-09" },
    { "label": "same months in the latest covered year", "from": "2025-12", "to": "2025-12" }
  ]
}
```

Code makes this check, not the LLM.

## 5. Data model

The schema is **Decided**. The SQL in `apps/server/db/migrations/` is the source of truth for columns and checks, and [DATABASE_PLAN.md](DATABASE_PLAN.md) explains the choices.

### Airport data (schema `aviation`)

| Table | One row per | Main columns |
|---|---|---|
| `ingest_run` | load of one source | `source`, `status`, `fetched_at`, `period_end` ("data through"), `row_count`, `files` |
| `airport` | airport, including foreign destinations | `iata` (key), `faa_code`, `name`, `country`, `state`, `region`, `metro_area` |
| `segment_month` | origin, destination, carrier, aircraft type, cabin type, service class, month | `seats`, `passengers`, `departures_scheduled`, `departures_performed`, `distance_miles` |
| `delay_month` | airport, month | `arrivals`, `arrivals_late_15`, late arrivals by cause, `departures`, `departures_late_15`, `departure_delay_minutes` |
| `demand_year` | airport, fiscal year (October to September) | `enplanements`, `operations`, `is_forecast` |
| `capacity_constraint` | airport | `binding_limit` (`terminal`, `runway` or `regulation`), `note`, `source_url`, `reviewed_at` |
| `airport_year_metrics` | US airport, calendar year (materialized view) | `passengers`, `load_factor`, `growth_3y`, `growth_5y`, `late_share`, `long_haul_share`, `traffic_months`, `delay_months` |

- Every fact row has an `ingest_run_id`, which gives its source, fetch date and data-through date.
- `region` is computed from `state`, using the 9 Census divisions plus "US Territories". It is null for foreign airports.
- `capacity_constraint` is researched by hand, in `apps/server/db/capacity-constraints.json`. Every ingest replaces the table with that file. An airport is listed only if an official source names its limit. It qualifies the score and explains "why", but does not feed the formula.
- `metro_area` is the city of the busiest airport among those that share a BTS city code. LAX, SNA, BUR, LGB and ONT are all "Los Angeles, CA".
- Cabin type is the T-100 aircraft configuration code: 1 passenger, 2 cargo, 3 combined, 4 amphibious.
- `airport_year_metrics` counts traffic at the origin, so `passengers` means departing passengers. It ignores months after the last successful T-100 `period_end`. Growth is annualized, and null unless both years are complete.

**Proposed**
- `airport.icao`, only if the OpenSky stretch goal is built, because OpenSky uses ICAO codes (`KSFO`, `PANC`).

### Chat data (schema `chat`)

| Table | Columns |
|---|---|
| `chat_session` | `id` (random UUID), `title`, `next_seq`, `created_at`, `updated_at` |
| `chat_message` | `id`, `session_id`, `seq`, `turn` (`seq` of its question), `role` (`user`, `assistant` or `tool`), `content` (JSONB), `created_at` |

- Save tool calls and tool results, not only text. A reopened chat must show the original figures, even after a data refresh.
- Save each assistant message exactly as the provider returned it, with the provider (base URL host and path) and model name. Send it back unchanged to the same provider and model, except for an empty `tool_calls`, and with only the standard fields to a different one. Before saving any text, remove NUL characters and replace broken UTF-16, which `jsonb` rejects. Do not send the raw message to the UI.
- Store everything, but send the LLM only the last 20 turns: the latest 3 in full, the others as question and final answer. Drop tool calls and their results together, because providers reject one without the other.
- Save the question before the run, and the answer with its tool messages after it completes. A failed or stopped run keeps only the question, which is shown in the chat but not sent to the LLM again.
- Requests to one chat may overlap. Each answer is saved with its question's `turn`, and chats are read in `turn`, `seq` order. Send `final_answer` only after trying to save it, so an immediate follow-up has it in its history.
- No user accounts in this version. The server lists all chats, so anyone who can reach it can open every chat. List this as a scope limit.

**Endpoints**
- `POST /api/agent/stream` takes `message` and an optional `sessionId`. Without one it creates a chat. The first SSE event, `session`, gives the ID.
- `GET /api/sessions` returns the 50 most recently updated chats.
- `GET /api/sessions/:id` returns one chat as turns, with the same events as the live stream.

**Suggested questions** (Decided)
- After the answer is saved and sent, a second short model call writes up to 3 questions to ask next. They arrive as the `suggestions` event and are saved next to the answer.
- It gets the tool descriptions, the last 5 questions and the answer, and replies in plain text, which every provider supports. Code removes unusable lines, repeats and questions already asked.
- If it fails or takes more than 30 seconds, there are no suggestions, and the answer is not affected.
- Only the prompt limits them to what the tools can answer. The agent does not see them unless the user clicks one, which sends it as the next question.

## 6. Metrics and scoring

| Metric | Definition | Status |
|---|---|---|
| Load factor | sum of passengers / sum of seats; null when seats are 0 | Decided |
| Late share | arrivals 15+ minutes late / arrivals | Decided |
| Long-haul share | passenger departures of 3,000 miles or more / all passenger departures | Decided |
| Growth | annualized passenger growth; both 3 and 5 years are shown, and the score uses 3 | Decided |

For long-haul share, exclude cargo flights by default, say so, and also report the figure including cargo when it differs by 5 points or more, as at Anchorage. A passenger flight has cabin type other than 2 **and** service class F or L, because some passenger aircraft fly all-cargo services.

### Investment score (Decided)

Each component is a national percentile from 0 to 100. The score is their weighted average. Code: `src/scoring/score.ts`.

| Component | Default weight | Figure | Reason for the weight |
|---|---|---|---|
| `full_flights` | 35 | Load factor | The most direct sign that demand presses on supply |
| `growth` | 30 | Passenger growth per year over 3 years | Shows that the pressure will last |
| `delays` | 20 | Late share | A sign of strain, but airlines and weather also cause delays |
| `volume` | 15 | Departing passengers | More passengers to earn from. The lowest, so the list is not just the biggest airports |

- The weights are a judgment, not fitted to data. The user can change them in the chat, and code scales them to a total of 100.
- Percentiles compare with a fixed national group: the US airports with at least 1,000,000 departing passengers in the latest 12 months. An airport's score never depends on which airports are in the question.
- Only airports in that group are ranked, so tiny airports with volatile growth do not lead the list. Others are listed as excluded.
- Growth uses 3 years, because a 5-year window starts at the bottom of COVID and mostly measures recovery. Boston grew 2.3% a year over 3 years, but 19.3% over 5.
- The score uses the rounded percentiles that the user sees, so it can be checked by hand.
- If a figure is missing, the airport is listed as not scored. A value is never invented.
- Long-haul share is not used, because it mostly repeats volume.

The score is a **proxy** for profitability. Real ROI would need construction costs, financing and airport fee data. Always state this.

### Unmet demand

It cannot be observed directly, so it is an estimate of the passengers turned away from full flights, with its assumptions and likely causes. The method is **Decided**: the airline "spill" model (`src/scoring/spill.ts`).

- Demand for a flight varies around an average, and passengers above the number of seats are turned away. For each airline, route and month, code finds the average demand that explains how full the flights were. Demand minus passengers carried is the estimate.
- How much demand varies cannot be seen in our data. The result is a range for a standard deviation of 20% to 40% of average demand, the typical range in MIT's airline management course notes (16.75J).
- The range is wide: 960,000 to 6,500,000 passengers a year at SFO. Never show a midpoint. Comparing airports is more reliable than the figures themselves.
- Flights above 95% full count as 95%, because the model is unstable above that.
- Many turned-away passengers take another flight. People who never tried to book are not counted.

**Time in the terminal.** Departure delays give passengers more time to spend money. The tool reports the average delay and the extra passenger-hours, without a value in dollars, because there is no sales data. A 2024 study (Wu, Morlotti and Mantin) links 10% more time in the terminal to about 8% more food and beverage revenue, but considers an average delay of about 12 minutes too short for much extra spending.

A larger terminal does not fix a runway or regulatory limit, so the answer must name the binding constraint.

## 7. Data sources

The first three are verified: `ingest` downloads them and the loaded totals were checked. The open data API is only used for that check. Live status is read by `get_live_status`.

| Need | Source | Access |
|---|---|---|
| Route-level traffic, seats, distance | BTS T-100 Segment: Data Bank 28DS (domestic) and 28IS (international) | Zip per 12 months, linked from [bts.gov](https://www.bts.gov/airline-data-downloads) |
| Historical delays | BTS Airline Service Quality Performance 234 (on-time data) | Zip per month, one line per flight, same page |
| Demand history and forecast | FAA Terminal Area Forecast | Zip of XLSX files, [taf.faa.gov](https://taf.faa.gov/) |
| Live status | `https://nasstatus.faa.gov/api/airport-events` | JSON, no key, undocumented. The XML feed at `airport-status-information` lists notices as closures and leaves out the year. |
| Monthly totals by origin airport, to cross-check | BTS open data, `r495-tyji` | Socrata API, data.bts.gov |

TranStats has the same BTS data, but it dropped every connection when tried in December 2026.

**Known traps**
- T-100 is monthly and published about 10 weeks after the month ends. International data comes about 3 months after domestic.
- "Ingested on" is not "data through". Track both.
- Use one common end date for domestic and international data, or long-haul share will be understated.
- T-100 segment passengers and market passengers are different counts. Use segment data for load factor.
- Published T-100 figures can be revised.
- BTS and FAA use different codes for some airports, and BTS can rename one. The known cases are in `src/ingest/airport-codes.ts`.
- Foreign carriers do not report scheduled departures, so the column is 0 for them.
- FAA operations include private and military flights. Do not compare them with T-100 departures.

## 8. Ingestion

**Built** (`apps/server/src/ingest`)
- `npm run ingest` is one unattended command, meant for cron. It finds new release files, downloads them to `data/raw/`, loads them and exits non-zero if anything went wrong. Files already loaded are skipped, so it is safe to rerun.
- `--offline` uses only the files in `data/raw/`. Files can also be put there by hand.
- T-100: the newest 12-month file, which picks up revisions, plus December files back to 5 years before the last complete year. A newer file always wins for the months it covers.
- On-time data: every month since the start of the last complete year.
- A T-100 period is loaded only when both its domestic and international files exist, so both always end in the same month.
- T-100 rows that share a key are summed, because the raw file has extra dimensions.
- Each load replaces whole months, which also removes rows that BTS has withdrawn.
- The `running` row in `ingest_run` is committed first. The data, the `succeeded` status and the refreshed `airport_year_metrics` are then committed together. If a load fails, the previous data stays and the other files still load.
- The column count and months of every file are checked before its data is stored.
- Every online run compares T-100 passengers per US airport with the BTS open data API, over the months of our newest 12 that the API has. It warns about airports above 10,000 passengers that differ by more than 2%. The warning is only logged and does not change the exit code, because the API can be behind or down while our data is fine.

**Still to do in the tools**
- Return `data_through` in every answer.

**Describe in the design document only**
- The cron schedule (weekly), alerts on a non-zero exit, and checks for large swings against the previous data.

## 9. Build order

1. Database and schema (done).
2. Data sources and ingest (done).
3. Answer all four sample questions with plain SQL before writing agent code.
4. Build scoring, with unit tests (done).
5. Build the typed tools (done).
6. Build chat persistence (done on the server).
7. Finish the chat UI: follow-ups, and list and reopen chats (done; results are text and tables, without cards or charts).
8. Write the design document (done: [DESIGN.md](DESIGN.md)).

### Acceptance checks

- The four sample questions work, and each answer states its sources, period and assumptions.
- The same ranking request twice returns identical scores and order.
- "Weight growth more" re-ranks without a new ingest.
- "Unmet demand at SFO last week" returns `period_not_available` with alternatives, and no invented figure.
- With the FAA API down, rankings still work.
- Reopening a chat shows the original figures.

## 10. Open questions: ask before building

1. Whether to adopt the items still marked Proposed.
