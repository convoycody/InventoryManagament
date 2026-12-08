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

## What happens per posting

1. The outbox claims the posting (`SKIP LOCKED`); the handler takes an advisory lock on
   (project, item) so two postings can't race on one line.
2. Read the project's lines (`GET /projects/:id/items`, all pages).
3. Find *our* line for this item: the `external_ref` of the last sent posting for this item
   and project, else a line whose `metadata.inventory.item_id` matches. Lines the designer
   added are never changed.
4. No line yet: `POST /projects/:id/items` with manufacturer, model, quantity, price, a
   "Pulled from stock" note and `metadata.inventory` (item id, SKU, movement ids, serials).
   Line exists: `PATCH /projects/:id/items/:lineId` with the new `quantity_per_room`.
   Returns (`checkin` postings) subtract, never below 0. The scaffold doesn't queue
   postings for check-ins yet.
5. The posting is marked `sent` with `external_ref` = the Jetbuilt line id.

If the movement id is already in the line's metadata, nothing is sent (safe retries).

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

- One Jetbuilt line per item per project, separate from the designed proposal lines.
- The line's room must have quantity 1 (otherwise per-room quantities multiply); a line in
  a multi-quantity room fails for review.
- Jetbuilt Stock (`/stock/items`) is not decremented yet.
