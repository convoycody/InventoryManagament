-- Core inventory schema.
-- Migrations 001-099 belong to the scaffold; integration modules use 100+.
--
-- GUESS (needs confirmation): the internal system is the system of record for
-- on-hand stock counts. Jetbuilt Stock / RentalWorks quantities are reconciled
-- against it, and differences land in reconciliation_issues for manual review
-- instead of being overwritten automatically.


CREATE TYPE item_tracking AS ENUM ('bulk', 'serialized');
CREATE TYPE location_kind AS ENUM ('warehouse', 'shelf', 'truck', 'jobsite', 'shop', 'other');
CREATE TYPE serial_status AS ENUM ('in_stock', 'checked_out', 'in_repair', 'lost', 'retired');
CREATE TYPE movement_kind AS ENUM ('receive', 'transfer', 'checkout', 'checkin', 'adjust', 'consume');
CREATE TYPE external_system AS ENUM ('jetbuilt', 'rentalworks');
CREATE TYPE posting_status AS ENUM ('pending', 'sending', 'sent', 'failed', 'cancelled');

-- Physical places stock can live. Nested (warehouse > shelf, etc.).
CREATE TABLE locations (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code        text NOT NULL UNIQUE,            -- short code printed on labels / scanned
  name        text NOT NULL,
  kind        location_kind NOT NULL DEFAULT 'warehouse',
  parent_id   uuid REFERENCES locations(id),
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Catalog of things we stock.
CREATE TABLE items (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sku             text NOT NULL UNIQUE,         -- internal SKU; mapping to Jetbuilt/RW codes lives in external_mappings
  name            text NOT NULL,
  description     text,
  manufacturer    text,
  model           text,                         -- manufacturer part / model number (useful for matching Jetbuilt products)
  category        text,
  unit            text NOT NULL DEFAULT 'ea',
  tracking        item_tracking NOT NULL DEFAULT 'bulk',
  barcode         text UNIQUE,
  reorder_point   numeric(12,3),
  unit_cost       numeric(12,2),
  active          boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- Projects cache, refreshed by the Jetbuilt and RentalWorks sync workers.
-- For RentalWorks, external_id is the OrderId (bill to the order, not the deal);
-- DealId, WarehouseId, ModifiedDateTime etc. stay in raw.
CREATE TABLE external_projects (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source               external_system NOT NULL,
  external_id          text NOT NULL,
  number               text,
  name                 text NOT NULL,
  client_name          text,
  status               text,
  is_billable          boolean NOT NULL DEFAULT true,
  raw                  jsonb NOT NULL DEFAULT '{}'::jsonb,
  external_updated_at  timestamptz,
  synced_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source, external_id)
);
CREATE INDEX external_projects_billable_idx ON external_projects (source, is_billable);

-- Individually tracked units (serialized items only).
CREATE TABLE serials (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id              uuid NOT NULL REFERENCES items(id),
  serial_number        text NOT NULL,
  barcode              text UNIQUE,
  status               serial_status NOT NULL DEFAULT 'in_stock',
  location_id          uuid REFERENCES locations(id),      -- null while checked out
  current_project_id   uuid REFERENCES external_projects(id),
  notes                text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (item_id, serial_number)
);

-- On-hand quantity per item per location. Maintained in the same transaction
-- as each movement; the movements table is the history that explains it.
CREATE TABLE stock_levels (
  item_id      uuid NOT NULL REFERENCES items(id),
  location_id  uuid NOT NULL REFERENCES locations(id),
  quantity     numeric(12,3) NOT NULL DEFAULT 0,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (item_id, location_id)
);

-- Every change in where stock is. Immutable: corrections are new movements.
--   receive : to_location only        (stock enters)
--   transfer: from and to             (moves between locations)
--   checkout: from_location + project (leaves for a project; billable)
--   checkin : to_location + project   (returns from a project)
--   consume : from_location           (used up, not billed)
--   adjust  : either side             (count correction)
CREATE TABLE movements (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind              movement_kind NOT NULL,
  item_id           uuid NOT NULL REFERENCES items(id),
  serial_id         uuid REFERENCES serials(id),
  quantity          numeric(12,3) NOT NULL CHECK (quantity > 0),
  from_location_id  uuid REFERENCES locations(id),
  to_location_id    uuid REFERENCES locations(id),
  project_id        uuid REFERENCES external_projects(id),
  batch_id          uuid,          -- groups lines scanned in one checkout session
  performed_by      text NOT NULL,
  note              text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CHECK (from_location_id IS NOT NULL OR to_location_id IS NOT NULL),
  CHECK (kind NOT IN ('checkout', 'checkin') OR project_id IS NOT NULL),
  CHECK (serial_id IS NULL OR quantity = 1)
);
CREATE INDEX movements_item_idx ON movements (item_id, created_at DESC);
CREATE INDEX movements_project_idx ON movements (project_id) WHERE project_id IS NOT NULL;

-- Links internal records to their ids in Jetbuilt / RentalWorks.
--   entity_type: item | serial | location | movement | project
--   external_type examples: 'product', 'stock_item', 'project_item', 'stock_location',
--                           'rental_inventory', 'order_item'
CREATE TABLE external_mappings (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_type    text NOT NULL,
  internal_id    uuid NOT NULL,
  system         external_system NOT NULL,
  external_type  text NOT NULL,
  external_id    text NOT NULL,
  meta           jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (system, external_type, external_id),
  UNIQUE (entity_type, internal_id, system, external_type)
);

-- Outbox of "bill this movement to that project" requests. Created in the
-- same transaction as the checkout; integration workers send them.
CREATE TABLE bill_postings (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  movement_id      uuid NOT NULL REFERENCES movements(id),
  project_id       uuid NOT NULL REFERENCES external_projects(id),
  system           external_system NOT NULL,
  batch_id         uuid,           -- postings from one checkout; RentalWorks contract mode sends a batch as one contract
  mode             text,           -- handler-specific, e.g. RentalWorks 'line_item' | 'contract'
  status           posting_status NOT NULL DEFAULT 'pending',
  request          jsonb,
  response         jsonb,
  external_ref     text,               -- e.g. Jetbuilt project_item id, RentalWorks order item id
  attempts         int NOT NULL DEFAULT 0,
  last_error       text,
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX bill_postings_queue_idx ON bill_postings (system, status, next_attempt_at);
CREATE INDEX bill_postings_batch_idx ON bill_postings (batch_id) WHERE batch_id IS NOT NULL;

-- One row per sync attempt against an external system.
CREATE TABLE sync_runs (
  id           bigserial PRIMARY KEY,
  source       external_system NOT NULL,
  kind         text NOT NULL DEFAULT 'projects',
  started_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  status       text NOT NULL DEFAULT 'running',   -- running | ok | error
  counts       jsonb NOT NULL DEFAULT '{}'::jsonb,
  error        text
);

-- Quantity mismatches between us and an external system, for manual review.
CREATE TABLE reconciliation_issues (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  system             external_system NOT NULL,
  item_id            uuid REFERENCES items(id),
  location_id        uuid REFERENCES locations(id),
  internal_quantity  numeric(12,3),
  external_quantity  numeric(12,3),
  detail             jsonb NOT NULL DEFAULT '{}'::jsonb,
  status             text NOT NULL DEFAULT 'open',   -- open | resolved | ignored
  resolved_by        text,
  resolved_at        timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now()
);

-- Append-only log of every user action and every outbound API call.
CREATE TABLE audit_log (
  id           bigserial PRIMARY KEY,
  at           timestamptz NOT NULL DEFAULT now(),
  actor        text NOT NULL,                 -- user name, or 'system:<worker>'
  action       text NOT NULL,                 -- e.g. movement.checkout, jetbuilt.project_item.create
  entity_type  text,
  entity_id    text,
  detail       jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX audit_log_entity_idx ON audit_log (entity_type, entity_id);
CREATE INDEX audit_log_at_idx ON audit_log (at DESC);

CREATE FUNCTION audit_log_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only';
END $$;
CREATE TRIGGER audit_log_no_update BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();
