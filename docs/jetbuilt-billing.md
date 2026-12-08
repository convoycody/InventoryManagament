# Billing install checkouts to Jetbuilt

When someone checks out stock against a Jetbuilt (install) project, `POST /api/movements`
records the movement, moves stock and queues a `bill_postings` row in one transaction.
The billing outbox loop (`src/workers/billingOutbox.ts`) hands each Jetbuilt posting to
the Jetbuilt handler (`src/integrations/jetbuilt/billing.ts`), which adds the material
to the project's BOM as a Jetbuilt project item.

## Setup

| Env var | Meaning |
| --- | --- |
| `JETBUILT_API_KEY` | Jetbuilt API key (Settings → API). Billing is off without it. |
| `JETBUILT_BASE_URL` | `https://app.jetbuilt.com/api` (default) or `https://sandbox.jetbuilt.com/api`. |
| `JETBUILT_BILLING_ENABLED` | `true` (default). `false` queues postings without sending them. |
| `JETBUILT_CHECKOUT_ROOM` / `JETBUILT_CHECKOUT_SYSTEM` | Optional room/system name for new lines. Empty = the project's first room/system. |

In Jetbuilt, **API write access must be enabled** in company Integration Settings, or
every posting fails with a 403 and a message saying so.

Each item needs `manufacturer` and `model` (Jetbuilt requires both to create a project
item). Set `unitPrice` on the item (column `unit_price`) to bill at a price; without it
Jetbuilt bills the line at 0.

## Which Jetbuilt line a checkout changes

Confirmed with Cody (2026-12-08):

- **Serialized gear** (amps, speakers, rigging bars, mics) fulfils the quote. We find the
  designed line with the same manufacturer + model and mark it as pulled: serial numbers
  and a pulled count go in its `metadata.inventory`. Its quantity and price don't change.
  If every matching designed line is already fully pulled, or the model isn't on the
  quote, the unit goes on a stock-pull line (below) and is billed.
- **Misc / bulk items** go on a separate **stock-pull line**, one per item per project.
  Each checkout raises its quantity, so they're billed on the BOM.
  GUESS: bulk items always use a stock-pull line, even when the quote has the same model.
- Returns (`checkin` postings) reverse this: a returned serial is un-marked on the designed
  line, or subtracted from the stock-pull line (never below 0). The scaffold doesn't queue
  postings for check-ins yet.

## What happens per posting

1. The outbox claims the posting (`SKIP LOCKED`); the handler takes an advisory lock on the
   project so two postings can't race on one line.
2. Read the project's lines (`GET /projects/:id/items`, all pages) and plan the change
   (`src/billing/jetbuiltLine.ts`).
3. Designed line: `PATCH /projects/:id/items/:lineId` with metadata only.
   Stock-pull line: `POST /projects/:id/items` (manufacturer, model, quantity, price,
   "Pulled from stock" note) or `PATCH` its `quantity_per_room`.
4. The posting is marked `sent` with `external_ref` = the Jetbuilt line id.

If the movement id is already in any line's metadata, nothing is sent (safe retries).

## Failures

- 429 / 5xx / network: retried inside the client, then by the outbox with backoff, up to
  8 attempts.
- Bad key, write access off, project locked (401/403/404/422), missing manufacturer/model,
  or a non-Jetbuilt project: the posting's attempts are used up at once so it isn't retried.
- Review queue: `GET /api/billing/jetbuilt/postings` (postings out of retries; pass
  `?status=pending|sending|sent|failed|cancelled` for others). Retry one with
  `POST /api/billing/jetbuilt/postings/:id/retry`.

## Audit log

- `jetbuilt.api_call`: every Jetbuilt request (method, path, status, duration, attempts,
  request and response bodies, error), with `entity_type = 'bill_posting'`. Written on its own
  connection so it survives a rollback. The API key is never logged.
- `jetbuilt.project_item.created|updated|already_applied`: what changed, on the movement.
- `jetbuilt.bill.sent|failed` (outbox) and `jetbuilt.bill.retry_requested` (review queue).

## Assumptions to confirm

- Designed lines are matched on manufacturer + model (case-insensitive), physical items only.
- The line's room must have quantity 1 (otherwise per-room quantities multiply); a line in
  a multi-quantity room fails for review.
- Jetbuilt Stock (`/stock/items`) is not decremented yet.
