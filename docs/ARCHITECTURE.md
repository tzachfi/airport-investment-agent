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
| `find_airports(region)` | Which airports are in New England? | `airport` |
| `rank_airports(codes, weights?)` | Which are strong candidates for terminal expansion? | `airport_year_metrics`, `capacity_constraint` |
| `compare_airports(codes, metric)` | How does congestion compare between LA and Santa Ana? | `airport_year_metrics` |
| `get_route_mix(code, long_haul_miles)` | What percentage of Anchorage flights are long haul? | `segment_month` |
| `estimate_unmet_demand(code)` | What is the unmet demand at SFO, and why? | `airport_year_metrics`, `demand_year`, `capacity_constraint` |
| `get_live_status(code)` | Is SFO delayed right now? | FAA live status API |

**Behavior**
- For regional questions the agent calls `find_airports` first, then passes the codes to `rank_airports`.
- "Congestion levels" means the long-term pattern, so use historical data. Live status may be added only as a labeled snapshot.
- "LA" defaults to LAX, and the answer states that assumption.
- Put today's date in the system prompt so relative dates such as "last week" resolve correctly.

**`get_live_status`**
- Description for the LLM: "Current delays, ground stops and closures at an airport. Use only for questions about conditions right now. Do not use for rankings, investment scoring or typical congestion."
- Cache for a few minutes and use a short timeout.
- If the airport is not in the feed, return "no active FAA delays reported", not "not congested".
- If the FAA is unreachable, return `status: "unavailable"`.

**Proposed changes, not on the whiteboard yet**
- Add an optional `period` to the four historical tools (`rank_airports`, `compare_airports`, `get_route_mix`, `estimate_unmet_demand`). Default: the latest 12 complete months.
- Stretch goal: `get_recent_flights(code, from, to)` using OpenSky. This shows flight activity, not demand. OpenSky is licensed for non-commercial use.

### Result shape (Proposed)

```json
{
  "status": "ok",
  "data": {},
  "sources": [
    { "name": "BTS T-100 Segment", "data_through": "YYYY-MM", "fetched_at": "YYYY-MM-DD" }
  ],
  "assumptions": [],
  "warnings": []
}
```

When the requested period is not covered:

```json
{
  "status": "period_not_available",
  "requested": { "from": "2026-12-08", "to": "2026-12-15" },
  "data_through": "YYYY-MM",
  "granularity": "month",
  "alternatives": ["latest 12 months", "same month last year"]
}
```

Code makes this check, not the LLM.

## 5. Data model

The schema is **Decided**. The SQL in `apps/server/db/migrations/` is the source of truth for columns and checks, and [DATABASE_PLAN.md](DATABASE_PLAN.md) explains the choices.

### Airport data (schema `aviation`)

| Table | One row per | Main columns |
|---|---|---|
| `ingest_run` | load of one source | `source`, `status`, `fetched_at`, `period_end` ("data through"), `row_count` |
| `airport` | airport, including foreign destinations | `iata` (key), `faa_code`, `name`, `country_code`, `state`, `region`, `metro_area` |
| `segment_month` | origin, destination, carrier, aircraft type, cabin type, service class, month | `seats`, `passengers`, `departures_scheduled`, `departures_performed`, `distance_miles` |
| `delay_month` | airport, month | `arrivals`, `arrivals_late_15`, late arrivals by cause |
| `demand_year` | airport, fiscal year (October to September) | `enplanements`, `operations`, `is_forecast` |
| `capacity_constraint` | airport | `binding_limit` (`terminal`, `runway` or `regulation`), `note`, `source_url`, `reviewed_at` |
| `airport_year_metrics` | US airport, calendar year (materialized view) | `passengers`, `load_factor`, `growth_3y`, `growth_5y`, `late_share`, `long_haul_share`, `traffic_months`, `delay_months` |

- Every fact row has an `ingest_run_id`, which gives its source, fetch date and data-through date.
- `region` is computed from `state`, using the 9 Census divisions plus "US Territories". It is null for foreign airports.
- `capacity_constraint` is researched by hand. It qualifies the score and explains "why", but does not feed the formula.
- Cabin type is the T-100 aircraft configuration code: 1 passenger, 2 cargo, 3 combined, 4 amphibious.
- `airport_year_metrics` counts traffic at the origin, so `passengers` means departing passengers. It ignores months after the last successful T-100 `period_end`. Growth is annualized, and null unless both years are complete.

**Proposed**
- `airport.icao`, only if the OpenSky stretch goal is built, because OpenSky uses ICAO codes (`KSFO`, `PANC`).

### Chat data (schema `chat`)

| Table | Columns |
|---|---|
| `chat_session` | `id` (random UUID), `title`, `created_at`, `updated_at` |
| `chat_message` | `id`, `session_id`, `seq`, `role` (`user`, `assistant` or `tool`), `content` (JSONB), `created_at` |

- Save tool calls and tool results, not only text. A reopened chat must show the original figures, even after a data refresh.
- Store everything, but send the LLM only recent messages in full. For older turns, drop bulky tool results.
- No user accounts in this version. Anyone with a session link can open that chat, so list this as a scope limit.

## 6. Metrics and scoring

| Metric | Definition | Status |
|---|---|---|
| Load factor | sum of passengers / sum of seats; null when seats are 0 | Decided |
| Late share | arrivals 15+ minutes late / arrivals | Decided |
| Long-haul share | departures at or above the threshold / all departures | Threshold proposed: 3,000 miles |
| Growth | annualized passenger growth; both 3 and 5 years are stored | Window for scoring open |

For long-haul share, exclude cargo-only flights by default, say so, and report the figure including cargo for Anchorage.

### Opportunity score (Proposed, weights are placeholders)

Each component is normalized to 0–100.

```
score = 0.35 * capacity_pressure
      + 0.30 * demand_growth
      + 0.20 * delays
      + 0.15 * revenue_potential
```

| Component | Candidate input |
|---|---|
| Capacity pressure | Load factor |
| Demand growth | Passenger growth |
| Delays | Late share |
| Revenue potential | Passenger volume or long-haul share |

- Normalize against a fixed national peer set, not the airports in the query. Otherwise an airport's score changes with the question.
- Rank only airports above a minimum passenger count, so tiny airports with volatile growth do not lead the list.
- If an input is missing, return a warning. Never invent a value.
- Return the component breakdown along with the total.

The score is a **proxy** for profitability. Real ROI would need construction costs, financing and airport fee data. Always state this.

### Unmet demand

It cannot be observed directly. Return an estimate with its assumptions and likely causes. Useful signals are high load factors, delays, forecast growth, and the binding constraint. The exact method is **Open**.

A larger terminal does not fix a runway or regulatory limit, so the answer must name the binding constraint.

## 7. Data sources

These were found through search and have **not been called yet**. Verify access, fields and coverage before building on them.

| Need | Source | Access |
|---|---|---|
| Route-level traffic, seats, distance | BTS T-100 Segment, all carriers | TranStats download |
| Monthly traffic by origin airport | BTS open data (T-100 summaries) | Socrata API |
| International airport pairs | US DOT International Air Passenger and Freight Statistics | Socrata API, data.transportation.gov |
| Annual airport totals (domestic, US carriers) | BTS T-100 Domestic Market and Segment | ArcGIS REST |
| Demand history and forecast | FAA Terminal Area Forecast | XLSX download |
| Historical delays | BTS on-time data | Download; no airport-level API found |
| Live status | `https://nasstatus.faa.gov/api/airport-status-information` | XML API |

Use APIs first and bulk files for the gaps.

**Known traps**
- T-100 is monthly and published about 10 weeks after the month ends. International data comes about 3 months after domestic.
- "Ingested on" is not "data through". Track both.
- Use one common end date for domestic and international data, or long-haul share will be understated.
- T-100 segment passengers and market passengers are different counts. Use segment data for load factor.
- Published T-100 figures can be revised.

## 8. Ingestion

**Build now**
- One `ingest` command that is safe to rerun. Upsert on the full row grain in section 5.
- Reload the last 12 months each time to pick up revisions.
- Sum T-100 rows that share the same key, because the raw file has extra dimensions.
- Set the T-100 `period_end` to the last month that has both domestic and international data.
- Commit the `running` row in `ingest_run` first. Then load the data, mark the run `succeeded` and refresh `airport_year_metrics` in one transaction.
- After reloading a month, delete its rows that still have an older `ingest_run_id`. BTS withdrew them, and an upsert would leave them behind.
- Return `data_through` in every answer.

**Describe in the design document only**
- Weekly scheduled run, staging tables, validation checks (row counts, missing months, large swings), and alerts. If a check fails, keep the previous data.

## 9. Build order

1. Database and schema (done).
2. Verify the data sources, then ingest.
3. Answer all four sample questions with plain SQL before writing agent code.
4. Build scoring, with unit tests.
5. Build the typed tools.
6. Build chat persistence (the agent loop is done).
7. Finish the chat UI (the basic version with SSE is done).
8. Write the design document.

### Acceptance checks

- The four sample questions work, and each answer states its sources, period and assumptions.
- The same ranking request twice returns identical scores and order.
- "Weight growth more" re-ranks without a new ingest.
- "Unmet demand at SFO last week" returns `period_not_available` with alternatives, and no invented figure.
- With the FAA API down, rankings still work.
- Reopening a chat shows the original figures.

## 10. Open questions: ask before building

1. Final score weights and the reason for each.
2. Minimum passenger count for ranking.
3. Growth window for scoring: 3 or 5 years. A 5-year window ending in 2025 starts in 2020, so COVID inflates it.
4. Method for estimating unmet demand.
5. How "congestion" combines late share, load factor and other inputs.
6. Whether to adopt the items still marked Proposed.
