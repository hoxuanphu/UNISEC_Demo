-- Additive metadata columns for response_work_events so API mode preserves
-- client evidence signatures, bilingual task titles, target object IDs, and
-- display owner names across reloads without breaking older Stage 1 databases.

ALTER TABLE response_work_events ADD COLUMN signature TEXT;
ALTER TABLE response_work_events ADD COLUMN object_id TEXT;
ALTER TABLE response_work_events ADD COLUMN title_i18n TEXT;
ALTER TABLE response_work_events ADD COLUMN owner_name TEXT;

CREATE INDEX IF NOT EXISTS idx_response_work_events_incident_created
    ON response_work_events (incident_id, created_at);
