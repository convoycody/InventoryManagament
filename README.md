# Inventory management

Self-hosted inventory for materials, serials, locations and movements. Pulls billable
projects from Jetbuilt (install) and RentalWorks (production), and bills checkouts to them.

Status: first scaffold. The Jetbuilt and RentalWorks clients are placeholders that other
work fills in (`src/integrations/*`).

## Run it

```sh
cp .env.example .env        # set POSTGRES_PASSWORD and API credentials
docker compose up -d --build
open http://localhost:3000
```

The app applies database migrations on start.

## Develop

Needs Node 22 and a Postgres 16 database.

```sh
npm install
export DATABASE_URL=postgres://inventory:inventory@localhost:5432/inventory
npm run migrate
npm run seed               # optional demo data
npm run dev                # API on :3000
npm run dev:web            # UI on :5173, proxies /api to :3000
npm test                   # integration tests; DATABASE_URL must be a throwaway database
```

## Layout

| Path | What |
|---|---|
| `db/migrations/NNN_*.sql` | Plain SQL migrations, applied in order. 001-099 core, 100+ integrations. |
| `src/db/` | `pool.ts` (`query`, `withTx`), `migrate.ts`, `seed.ts` |
| `src/movements.ts` | All stock changes: validates, updates `stock_levels` and serials, queues billing, writes the audit log, in one transaction |
| `src/routes/` | REST API under `/api` |
| `src/integrations/` | `ProjectSource` and `BillingHandler` contracts, plus Jetbuilt and RentalWorks modules |
| `src/workers/` | Project sync loop and the billing outbox worker |
| `web/` | React UI (Vite), served by the API from `web/dist` in production |

## Data model

- **items** (bulk or serialized), **serials**, **locations** (nested: warehouse, shelf, truck, job site).
- **stock_levels**: on-hand quantity per item per location, changed only by movements.
- **movements**: immutable history. Kinds: receive, transfer, checkout, checkin, consume, adjust.
  A batch (one scan session) shares a `batch_id`.
- **external_projects**: cache of Jetbuilt projects and RentalWorks orders, refreshed by sync.
  Projects that drop out of the source's list are marked not billable, not deleted.
- **bill_postings**: outbox. A checkout to a project inserts a pending posting in the same
  transaction; the worker for that system sends it and stores the external reference.
- **external_mappings**: internal item/serial/location/movement ids to Jetbuilt and RentalWorks ids.
- **sync_runs**, **reconciliation_issues**, and **audit_log** (append-only, enforced by a trigger).

## Main API

| Method | Path | |
|---|---|---|
| GET | `/api/projects?source=&q=` | Billable projects for the picker |
| POST | `/api/projects/sync` | Refresh projects now |
| GET/POST/PATCH | `/api/items`, `/api/items/:id` | Catalog, stock by location, serials, mappings |
| POST | `/api/items/:id/serials` | Register a serial |
| GET/POST | `/api/locations` | Locations |
| POST | `/api/movements` | One movement |
| POST | `/api/movements/batch` | Several movements, all or nothing |
| GET | `/api/lookup/:code` | Resolve a scanned barcode, serial, SKU or location code |
| GET | `/api/bill-postings`, `/api/audit`, `/api/sync-runs` | Status and history |

The operator's name is sent as the `X-User` header (no login yet).

## Assumptions to confirm

- **System of record:** this app owns on-hand counts. Jetbuilt Stock and RentalWorks are
  reconciled against it, and mismatches go to `reconciliation_issues` for review.
- **Negative stock** is blocked.
- **Check-ins** are recorded but don't yet reduce what was billed to the project.
- **Project sync** every 5 minutes (`PROJECT_SYNC_INTERVAL_MS`).
- **Users:** no login or roles yet; operator name is free text.
- **Barcodes:** any 1D/2D scanner that types like a keyboard works with the scan box.
