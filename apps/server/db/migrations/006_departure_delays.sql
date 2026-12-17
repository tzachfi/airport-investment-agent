-- Departure delays show how much longer passengers wait in the terminal.
-- Null means the month was loaded before these columns existed.
ALTER TABLE aviation.delay_month
  ADD COLUMN departures              integer CHECK (departures >= 0),
  ADD COLUMN departures_late_15      integer CHECK (departures_late_15 BETWEEN 0 AND departures),
  ADD COLUMN departure_delay_minutes bigint  CHECK (departure_delay_minutes >= 0);

COMMENT ON COLUMN aviation.delay_month.departure_delay_minutes IS
  'Total minutes late at the gate. Early departures count as 0.';

-- Without its file names a month counts as not loaded, so the next ingest loads it again.
UPDATE aviation.ingest_run SET files = '{}' WHERE source = 'bts_on_time';
