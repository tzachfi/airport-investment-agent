# Plan: PostgreSQL infrastructure and data model

> **Later change:** loading real files led to `004_real_data_fixes.sql`. It replaces `country_code` with `country`, leaves cargo services out of `long_haul_share` and adds `ingest_run.files`. Ingest replaces whole months instead of upserting.

## Context

Only the agent loop, SSE server and empty tool registry exist. Ingest, scoring, tools and chat persistence all need somewhere to store data. This step creates the database and the full schema, so the model is approved before any ingest code is written.

**Decided with you:** plain SQL migrations with `pg`; add `ingest_run`; `airport_year_metrics` is a materialized view; create the chat tables now.
**Not building:** separate database users, `airport.icao`.
**Later steps:** ingest, seed dump, queries and row types, wiring the database into the server and tools.

## 1. Data model (please review)

Schema `aviation` holds airport data and schema `chat` holds conversations.

```
airport ─┬─< segment_month (origin, dest) >─┐
         ├─< delay_month                   >─┼── ingest_run (source, period, fetched_at)
         ├─< demand_year                   >─┘
         └── capacity_constraint (0..1, researched by hand)

segment_month + delay_month ──> airport_year_metrics (materialized view)

chat_session ──< chat_message
```

### `001_aviation.sql`

```sql
CREATE SCHEMA aviation;

-- One row per load of one source. Gives every answer its source and data_through.
CREATE TABLE aviation.ingest_run (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source      text NOT NULL CHECK (source IN ('bts_t100_segment', 'bts_on_time', 'faa_taf')),
  status      text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'succeeded', 'failed')),
  fetched_at  timestamptz NOT NULL DEFAULT now(),
  period_end  date,      -- last day with complete actual data ("data through")
  row_count   integer,
  CHECK (status <> 'succeeded' OR (period_end IS NOT NULL AND row_count IS NOT NULL))
);

-- US airports, plus the foreign airports that US routes connect to.
CREATE TABLE aviation.airport (
  iata          text PRIMARY KEY CHECK (iata ~ '^[A-Z0-9]{3}$'),
  faa_code      text UNIQUE,            -- joins to FAA forecast data
  name          text NOT NULL,
  country_code  text NOT NULL CHECK (country_code ~ '^[A-Z]{2}$'),
  state         text CHECK (state ~ '^[A-Z]{2}$'),
  region        text GENERATED ALWAYS AS (CASE
    WHEN state IN ('CT','MA','ME','NH','RI','VT')                then 'New England'
    WHEN state IN ('NJ','NY','PA')                               then 'Middle Atlantic'
    WHEN state IN ('IL','IN','MI','OH','WI')                     then 'East North Central'
    WHEN state IN ('IA','KS','MN','MO','ND','NE','SD')           then 'West North Central'
    WHEN state IN ('DC','DE','FL','GA','MD','NC','SC','VA','WV') then 'South Atlantic'
    WHEN state IN ('AL','KY','MS','TN')                          then 'East South Central'
    WHEN state IN ('AR','LA','OK','TX')                          then 'West South Central'
    WHEN state IN ('AZ','CO','ID','MT','NM','NV','UT','WY')      then 'Mountain'
    WHEN state IN ('AK','CA','HI','OR','WA')                     then 'Pacific'
    WHEN state IS NOT NULL                                       then 'US Territories'
  END) STORED,
  metro_area    text,                   -- groups LAX, SNA, BUR, LGB, ONT
  CHECK ((country_code = 'US') = (state IS NOT NULL))
);
CREATE INDEX ON aviation.airport (region);

-- BTS T-100 Segment
CREATE TABLE aviation.segment_month (
  origin                text NOT NULL REFERENCES aviation.airport,
  dest                  text NOT NULL REFERENCES aviation.airport,
  month                 date NOT NULL CHECK (extract(day FROM month) = 1),
  carrier               text NOT NULL,
  aircraft_type         text NOT NULL,
  cabin_type            smallint NOT NULL CHECK (cabin_type BETWEEN 1 AND 4),
                        -- 1 passenger, 2 cargo only, 3 combined, 4 amphibious
  service_class         text NOT NULL,
  departures_scheduled  integer NOT NULL CHECK (departures_scheduled >= 0),
  departures_performed  integer NOT NULL CHECK (departures_performed >= 0),
  seats                 integer NOT NULL CHECK (seats >= 0),
  passengers            integer NOT NULL CHECK (passengers >= 0),
  distance_miles        integer NOT NULL CHECK (distance_miles >= 0),
  ingest_run_id         integer NOT NULL REFERENCES aviation.ingest_run,
  PRIMARY KEY (origin, month, dest, carrier, aircraft_type, cabin_type, service_class)
);
CREATE INDEX ON aviation.segment_month (month);

-- BTS on-time data, all reporting carriers combined
CREATE TABLE aviation.delay_month (
  iata              text NOT NULL REFERENCES aviation.airport,
  month             date NOT NULL CHECK (extract(day FROM month) = 1),
  arrivals          integer NOT NULL CHECK (arrivals >= 0),
  arrivals_late_15  integer NOT NULL CHECK (arrivals_late_15 BETWEEN 0 AND arrivals),
  -- Late arrivals by cause. BTS splits one flight across causes, so these are fractional.
  late_carrier      numeric(10,2),
  late_weather      numeric(10,2),
  late_nas          numeric(10,2),      -- air traffic system: the closest congestion signal
  late_security     numeric(10,2),
  late_aircraft     numeric(10,2),
  ingest_run_id     integer NOT NULL REFERENCES aviation.ingest_run,
  PRIMARY KEY (iata, month)
);

-- FAA Terminal Area Forecast, latest edition only. Fiscal years run October to September.
CREATE TABLE aviation.demand_year (
  iata           text NOT NULL REFERENCES aviation.airport,
  fiscal_year    smallint NOT NULL,
  enplanements   integer NOT NULL CHECK (enplanements >= 0),
  operations     integer NOT NULL CHECK (operations >= 0),
  is_forecast    boolean NOT NULL,
  ingest_run_id  integer NOT NULL REFERENCES aviation.ingest_run,
  PRIMARY KEY (iata, fiscal_year)
);

-- Researched by hand. Explains "why"; never feeds the score.
CREATE TABLE aviation.capacity_constraint (
  iata           text PRIMARY KEY REFERENCES aviation.airport,
  binding_limit  text NOT NULL CHECK (binding_limit IN ('terminal', 'runway', 'regulation')),
  note           text NOT NULL,
  source_url     text NOT NULL,
  reviewed_at    date NOT NULL
);
```

### `002_airport_year_metrics.sql`

One row per US airport and calendar year. Traffic is counted at the origin, so `passengers` means departing passengers.

```sql
CREATE MATERIALIZED VIEW aviation.airport_year_metrics AS
WITH segments AS (
  SELECT s.*, extract(year FROM s.month)::int AS year
  FROM aviation.segment_month s
  JOIN aviation.airport a ON a.iata = s.origin AND a.country_code = 'US'
  -- Ignore months where international data is not published yet.
  WHERE s.month <= (SELECT max(period_end) FROM aviation.ingest_run
                    WHERE source = 'bts_t100_segment' AND status = 'succeeded')
), coverage AS (
  SELECT year, count(DISTINCT month)::int AS traffic_months FROM segments GROUP BY year
), traffic AS (
  SELECT origin AS iata, year, traffic_months,
    sum(passengers) AS passengers,
    sum(passengers)::numeric / nullif(sum(seats), 0) AS load_factor,
    coalesce(sum(departures_performed)
      FILTER (WHERE cabin_type <> 2 AND distance_miles >= 3000), 0)::numeric
      / nullif(sum(departures_performed) FILTER (WHERE cabin_type <> 2), 0) AS long_haul_share
  FROM segments JOIN coverage USING (year)
  GROUP BY origin, year, traffic_months
), delays AS (
  SELECT iata, extract(year FROM month)::int AS year, count(*)::int AS delay_months,
    sum(arrivals_late_15)::numeric / nullif(sum(arrivals), 0) AS late_share
  FROM aviation.delay_month GROUP BY 1, 2
)
SELECT t.iata, t.year, t.passengers, t.load_factor,
  power(t.passengers::numeric / nullif(y3.passengers, 0), 1.0/3) - 1 AS growth_3y,
  power(t.passengers::numeric / nullif(y5.passengers, 0), 1.0/5) - 1 AS growth_5y,
  d.late_share, t.long_haul_share,
  t.traffic_months, coalesce(d.delay_months, 0) AS delay_months
FROM traffic t
LEFT JOIN delays d  ON d.iata = t.iata AND d.year = t.year
-- Growth is null unless both years are complete.
LEFT JOIN traffic y3 ON y3.iata = t.iata AND y3.year = t.year - 3
                    AND y3.traffic_months = 12 AND t.traffic_months = 12
LEFT JOIN traffic y5 ON y5.iata = t.iata AND y5.year = t.year - 5
                    AND y5.traffic_months = 12 AND t.traffic_months = 12;
CREATE UNIQUE INDEX ON aviation.airport_year_metrics (iata, year);
```

### `003_chat.sql`

```sql
CREATE SCHEMA chat;

CREATE TABLE chat.chat_session (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE chat.chat_message (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  session_id  uuid NOT NULL REFERENCES chat.chat_session ON DELETE CASCADE,
  seq         integer NOT NULL CHECK (seq >= 0),
  role        text NOT NULL CHECK (role IN ('user', 'assistant', 'tool')),
  content     jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (session_id, seq)
);
```

| Role | `content` |
|---|---|
| `user` | `{ text }` |
| `assistant` | `{ provider, model, message }`, where `message` is exactly what the provider returned |
| `tool` | `{ toolCallId, tool, result }`, the full original result |

`message` is saved whole because providers add their own fields. Gemini puts a `thought_signature` in `extra_content`, and returns a 400 if a tool result is sent back without it. The types and the conversion back to model messages are in `apps/server/src/agent/history.ts`.

`005_chat_turns.sql` later added two columns, so that overlapping requests to one chat stay apart:

| Column | Purpose |
|---|---|
| `chat_session.next_seq` | The next free `seq`. Taking it locks the session row, so simultaneous writers get separate numbers. |
| `chat_message.turn` | `seq` of the question the message belongs to. Chats are read in `turn`, `seq` order. |

### What differs from ARCHITECTURE.md section 5

| Change | Reason |
|---|---|
| `airport` also holds foreign airports, with a new `country_code` | Anchorage and SFO have foreign destinations. This allows foreign keys on both ends of a route and gives those destinations names. |
| `region` is computed from `state`, using the 9 Census divisions | "New England" is one of them, and the value cannot be loaded wrong. |
| `growth` becomes `growth_3y` and `growth_5y` (both annualized) | The window is still Open. Storing both leaves the choice to scoring. A 5-year window ending in 2025 starts in 2020, so COVID would inflate it. |
| `data_coverage` becomes `traffic_months` and `delay_months` | Traffic and delay data are published on different schedules. |
| Fact rows have `ingest_run_id` instead of a source column | Source, fetch date and data-through come from one join. |

### Limits to know about

- Years are calendar years, so the latest complete one is probably 2025. "Latest 12 months" would be queried from the monthly tables.
- The 3,000-mile threshold is fixed in the view. `get_route_mix` can still use any threshold, and report Anchorage including cargo, from `segment_month`.
- The sources have not been called yet. If a real file contradicts a column or check, ingest starts with a small new migration.

### What the model requires from ingest

- Sum T-100 rows that share the same key, because the raw file has extra dimensions.
- Set T-100 `period_end` to the last month that has both domestic and international data.
- Commit the `running` row first. Then load the data, mark the run `succeeded` and refresh the view in one transaction.
- After reloading a month, delete its rows that still have an older `ingest_run_id`. These are rows BTS withdrew, which an upsert would leave behind.

## 2. Infrastructure

| File | Change |
|---|---|
| `db/migrations/*.sql` | The three files above. Kept outside `src` because `tsc` does not copy SQL. |
| `src/db/client.ts` | `createPool(url, timeouts)`. The server sets timeouts, ingest does not. Returns `date` as a `YYYY-MM-DD` string, avoiding timezone shifts, and `bigint`/`numeric` as numbers. |
| `src/db/migrate.ts` | Applies pending files in name order, one transaction each, recorded in `public.schema_migration`. Takes an advisory lock and exits non-zero on failure. Uses `fileURLToPath`, because the project path contains spaces. |
| `docker-compose.yml` | Add `db` (`postgres:17-alpine`, named volume, health check, published on `127.0.0.1` only) and a one-shot `migrate` service. `agent` waits for `migrate` to succeed. |
| `Dockerfile` | Copy `db/` into the final image. |
| `package.json` | Add `pg`, plus `@types/pg` and `@electric-sql/pglite` for development. Scripts: `db:up`, `db:migrate`, `db:reset` (deletes the local volume). |
| `.env.example`, `.env` | Add `DATABASE_URL`. In `.env`, only append this line. |
| `src/evals/schema.eval.ts` | Schema tests, described below. |
| `docs/ARCHITECTURE.md`, `CLAUDE.md`, `README.md` | Record the approved model, adopted items, new commands and build order. |

`src/api/server.ts` does not change. It gets a pool when the first tool needs one, so the server still starts without a database.

## 3. Verification

`npm test` runs the real migration files in PGlite (PostgreSQL inside the Node process), so it still needs no Docker or network. With a few hand-made rows, it checks that:

- All migrations apply to an empty database.
- `region` is correct for BOS, ANC, SJU and a foreign airport.
- Load factor, late share and long-haul share match hand-calculated values.
- Cargo-only flights do not affect long-haul share, and zero seats give a null load factor.
- Growth is null when either year is incomplete, and months after `period_end` are ignored.
- Duplicate keys, mid-month dates and unknown airports are rejected.

**With Docker** (Docker Desktop is currently stopped and must be started):

1. `npm run db:up && npm run db:migrate`, then migrate again and confirm nothing is applied.
2. Inspect the tables and view with `psql`.
3. `docker compose up --build`: `migrate` exits 0 and `/health` responds.

Finally, run `npm run build`.
