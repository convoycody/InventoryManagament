-- Test-only copy of the scaffold's tables this worker touches (columns as
-- described by the scaffold thread). Replace with the real migrations once the
-- scaffold branch lands.
CREATE TABLE IF NOT EXISTS external_projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source text NOT NULL CHECK (source IN ('jetbuilt','rentalworks')),
  external_id text NOT NULL,
  number text,
  name text NOT NULL,
  client_name text,
  status text,
  is_billable boolean NOT NULL DEFAULT false,
  raw jsonb,
  external_updated_at timestamptz,
  synced_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source, external_id)
);
CREATE TABLE IF NOT EXISTS sync_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  status text NOT NULL,
  counts jsonb,
  error text
);
CREATE TABLE IF NOT EXISTS audit_log (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  actor text, action text, entity_type text, entity_id text, detail jsonb
);
