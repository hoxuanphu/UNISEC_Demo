-- Normalize legacy road_assessments.observed_at timestamps (e.g. +07:00 or variable precision)
-- into canonical 27-character UTC ISO-8601 strings (YYYY-MM-DDTHH:MM:SS.ffffffZ) so lexicographical
-- ordering matches true chronological order across mixed timezones (BE-05-01).
UPDATE road_assessments
SET observed_at = strftime('%Y-%m-%dT%H:%M:%f', observed_at) || '000Z'
WHERE observed_at NOT GLOB '????-??-??T??:??:??.??????Z'
  AND strftime('%Y-%m-%dT%H:%M:%f', observed_at) IS NOT NULL;
