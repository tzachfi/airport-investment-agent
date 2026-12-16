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
