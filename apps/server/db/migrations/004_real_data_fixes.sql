-- Corrections found by loading real BTS files.

DROP MATERIALIZED VIEW aviation.airport_year_metrics;

-- BTS gives country names, not ISO codes. Dropping the column also drops the check that used it.
ALTER TABLE aviation.airport DROP COLUMN country_code;
ALTER TABLE aviation.airport ADD COLUMN country text NOT NULL;
ALTER TABLE aviation.airport ADD CHECK ((country = 'United States') = (state IS NOT NULL));

-- Release files behind each run, so a rerun can skip what is already loaded.
ALTER TABLE aviation.ingest_run ADD COLUMN files text[] NOT NULL DEFAULT '{}';

COMMENT ON COLUMN aviation.segment_month.departures_scheduled IS
  'Always 0 for foreign carriers, which do not report it. Do not derive cancellations from it.';
COMMENT ON COLUMN aviation.segment_month.service_class IS
  'F scheduled passenger, G scheduled all-cargo, L charter passenger, P charter all-cargo';

CREATE MATERIALIZED VIEW aviation.airport_year_metrics AS
WITH segments AS (
  SELECT s.*, extract(year FROM s.month)::int AS year,
    -- Both checks are needed: some passenger aircraft fly all-cargo services (G, P).
    s.cabin_type <> 2 AND s.service_class IN ('F', 'L') AS is_passenger_flight
  FROM aviation.segment_month s
  JOIN aviation.airport a ON a.iata = s.origin AND a.country = 'United States'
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
      FILTER (WHERE is_passenger_flight AND distance_miles >= 3000), 0)::numeric
      / nullif(sum(departures_performed) FILTER (WHERE is_passenger_flight), 0) AS long_haul_share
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
