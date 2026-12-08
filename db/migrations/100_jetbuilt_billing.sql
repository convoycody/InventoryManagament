-- Jetbuilt checkout billing (thread "Bill checkouts to Jetbuilt project items").
--
-- Creating a Jetbuilt project item requires manufacturer_name + model, and the price
-- defaults to 0 unless sent. These columns hold what we send for each internal item.
ALTER TABLE items ADD COLUMN IF NOT EXISTS manufacturer text;
ALTER TABLE items ADD COLUMN IF NOT EXISTS model text;
ALTER TABLE items ADD COLUMN IF NOT EXISTS unit_price numeric(12, 2);

-- One Jetbuilt line per (internal item, Jetbuilt project): lets the worker find the
-- line it created before without scanning the project's items first.
CREATE UNIQUE INDEX IF NOT EXISTS external_mappings_jetbuilt_project_item_uq
  ON external_mappings (entity_type, internal_id, system, external_type, (meta ->> 'project_external_id'))
  WHERE system = 'jetbuilt' AND external_type = 'project_item';

-- The worker polls pending Jetbuilt postings by due time.
CREATE INDEX IF NOT EXISTS bill_postings_due_idx
  ON bill_postings (system, status, next_attempt_at);
