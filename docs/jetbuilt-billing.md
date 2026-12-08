# Billing install checkouts to Jetbuilt

When someone checks out stock against a Jetbuilt (install) project, the checkout
endpoint records the movement and queues a `bill_postings` row. The Jetbuilt billing
worker (`src/workers/jetbuiltBilling.ts`) then adds the material to the project's BOM
as a Jetbuilt project item.

## Setup

| Env var | Meaning |
| --- | --- |
| `JETBUILT_API_KEY` | Jetbuilt API key (Settings → API). |
| `JETBUILT_BASE_URL` | `https://app.jetbuilt.com/api` (default) or `https://sandbox.jetbuilt.com/api`. |

In Jetbuilt, **API write access must be enabled** in company Integration Settings,
or every posting fails with a 403 and a message saying so.

Each internal item needs `manufacturer` and `model` (Jetbuilt requires both to create a
project item). Set `unit_price` to bill at a price; without it Jetbuilt defaults to 0.

## What happens per checkout

1. Claim one pending Jetbuilt posting (`FOR UPDATE SKIP LOCKED`), lock (project, item).
2. Read the project's items (`GET /projects/:id/items`, all pages).
3. Find *our* line for this item: the id in `external_mappings`, else a line whose
   `metadata.inventory.item_id` matches. Lines the designer added are never changed.
4. No line yet → `POST /projects/:id/items` with manufacturer, model, quantity, price,
   note "Pulled from stock", and `metadata.inventory` (item id, SKU, movement ids, serials).
   Line exists → `PATCH /projects/:id/items/:lineId` with the new `quantity_per_room`.
   Returns (`checkin`) subtract, never below 0.
5. Save mappings (item → line, movement → line), mark the posting `sent`.

If the movement id is already in the line's metadata, nothing is sent (safe retries).

## Failures

- 429 / 5xx / network: retried in the client, then the posting is rescheduled with
  backoff (1 min doubling, max 6 h), and marked `failed` after 8 attempts.
- 401/403/404/422 (bad key, write access off, project locked), missing manufacturer/model,
  or a non-Jetbuilt project: marked `failed` at once with the reason in `last_error`.
- Review queue: `GET /api/billing/jetbuilt/postings?status=failed`,
  retry with `POST /api/billing/jetbuilt/postings/:id/retry`.

## Audit log

- `jetbuilt.api_call`: every Jetbuilt request (method, path, status, duration, attempts,
  request and response bodies, error), linked to the `bill_posting`. Written on its own
  connection so it survives a rollback. The API key is never logged.
- `bill_posting.sent` / `bill_posting.retry_scheduled` / `bill_posting.failed` /
  `bill_posting.retry_requested`: one row per outcome, linked to the movement.

## Assumptions to confirm

- One Jetbuilt line per item per project, separate from the designed proposal lines.
- Lines go in the project's first room/system unless a placement is configured
  (`placement.roomName` / `systemName`). The line's room must have quantity 1.
- Jetbuilt Stock (`/stock/items`) is not decremented yet.
