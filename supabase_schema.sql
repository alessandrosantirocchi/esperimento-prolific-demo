-- Run once in the SQL editor of a dedicated Supabase project.
BEGIN;
CREATE SCHEMA IF NOT EXISTS instalab_private;
REVOKE ALL ON SCHEMA instalab_private FROM PUBLIC, anon, authenticated, service_role;
CREATE TABLE IF NOT EXISTS instalab_private.events (
    ingest_id bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
    session_id text NOT NULL,
    event_id text NOT NULL,
    participant_id text NOT NULL,
    event_type text NOT NULL,
    server_received_ts text NOT NULL,
    payload text NOT NULL,
    PRIMARY KEY (session_id, event_id)
);
CREATE TABLE IF NOT EXISTS instalab_private.deleted_sessions (
    session_id text PRIMARY KEY,
    deleted_at text NOT NULL
);
ALTER TABLE instalab_private.events ENABLE ROW LEVEL SECURITY;
ALTER TABLE instalab_private.deleted_sessions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ALL TABLES IN SCHEMA instalab_private FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA instalab_private FROM PUBLIC, anon, authenticated, service_role;
COMMIT;
-- Do not add instalab_private to the Data API exposed schemas.
-- Set up a dedicated least-privilege server login before deploying (see docs).
