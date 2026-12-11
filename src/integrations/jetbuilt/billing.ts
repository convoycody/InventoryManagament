/**
 * Jetbuilt BillingHandler: turns a checkout posting into a Jetbuilt project item (BOM line).
 *
 * The generic outbox loop (src/workers/billingOutbox.ts) claims postings with SKIP LOCKED,
 * marks them sent/failed, backs off and writes 'jetbuilt.bill.sent' / 'jetbuilt.bill.failed'.
 * This handler:
 *  1. locks the project with an advisory lock so two postings can't race on one line,
 *  2. reads the project's lines and plans the change (src/billing/jetbuiltLine.ts):
 *     serialized gear marks the matching designed (quoted) line as pulled without changing
 *     its quantity; misc items, and gear beyond the quote, go on a separate stock-pull line
 *     whose quantity is billed,
 *  3. PATCHes the designed line's metadata, or creates / PATCHes the stock-pull line,
 *  4. writes 'jetbuilt.project_item.created|updated|already_applied' to audit_log.
 * Every HTTP call is also audited by the client ('jetbuilt.api_call').
 *
 * Idempotent: the line's metadata lists the movement ids already applied, so a crash after
 * the Jetbuilt write but before the posting is marked sent does not double-bill.
 * Errors that a retry can't fix (bad key, write access off, project locked, missing
 * manufacturer/model) exhaust the posting's attempts so the loop stops retrying; they
 * show up in GET /api/billing/jetbuilt/postings?status=failed for review.
 */
import type pg from 'pg';
import { audit } from '../../audit.js';
import { config } from '../../config.js';
import {
  BillingConfigError, multiRoomError, neutralisedCreate, planLine, roomQuantity, type BillableItem, type BillableMovement, type LinePlacement,
} from '../../billing/jetbuiltLine.js';
import { MAX_POSTING_ATTEMPTS, type BillingHandler, type PostingJob, type PostingResult } from '../types.js';
import { JetbuiltApiError, type JetbuiltHttp } from './http.js';
import { getJetbuiltHttp } from './client.js';
import { createProjectItem, listProjectItems, updateProjectItem, type JetbuiltProjectItem } from './projectItems.js';

const ACTOR = 'system:jetbuilt-billing';

export interface JetbuiltBillingOptions {
  http: () => JetbuiltHttp;
  enabled: () => boolean;
  placement?: () => LinePlacement;
}

export function createJetbuiltBillingHandler(opts: JetbuiltBillingOptions): BillingHandler {
  return {
    system: 'jetbuilt',
    enabled: opts.enabled,
    async send(job, client) {
      const lockKey = `jetbuilt:${job.project.id}`;
      await client.query('SELECT pg_advisory_lock(hashtext($1))', [lockKey]);
      try {
        return await sendLocked(job, client, opts.http(), opts.placement?.() ?? {});
      } catch (err) {
        if (!isRetryable(err)) {
          // Stop the outbox loop from retrying something only a person can fix.
          await client.query('UPDATE bill_postings SET attempts = GREATEST(attempts, $2) WHERE id = $1',
            [job.posting.id, MAX_POSTING_ATTEMPTS]);
        }
        throw err;
      } finally {
        await client.query('SELECT pg_advisory_unlock(hashtext($1))', [lockKey]);
      }
    },
  };
}

function isRetryable(err: unknown): boolean {
  if (err instanceof BillingConfigError) return false;
  if (err instanceof JetbuiltApiError) return err.retryable;
  return true;
}

async function sendLocked(
  job: PostingJob, client: pg.PoolClient, http: JetbuiltHttp, placement: LinePlacement,
): Promise<PostingResult> {
  const ctx = { entityType: 'bill_posting', entityId: job.posting.id };
  const projectExt = job.project.external_id;

  // The line we billed this item to last time in this project, if any.
  const prev = await client.query<{ external_ref: string }>(
    `SELECT bp.external_ref FROM bill_postings bp JOIN movements m ON m.id = bp.movement_id
      WHERE bp.system = 'jetbuilt' AND bp.status = 'sent' AND bp.project_id = $1 AND m.item_id = $2
        AND bp.external_ref IS NOT NULL
      ORDER BY bp.updated_at DESC LIMIT 1`,
    [job.project.id, job.item.id],
  );
  const preferredId = prev.rows[0] ? Number(prev.rows[0].external_ref) : null;

  const lines = await listProjectItems(http, projectExt, ctx);

  const item: BillableItem = {
    id: job.item.id, sku: job.item.sku, name: job.item.name, tracking: job.item.tracking,
    manufacturer: job.item.manufacturer, model: job.item.model,
    unitPrice: job.item.unit_price ?? null,
  };
  const movement: BillableMovement = {
    id: job.movement.id, kind: job.movement.kind, qty: Number(job.movement.quantity),
    createdAt: job.movement.created_at, actor: job.movement.performed_by,
    fromLocationName: null, serial: job.serial?.serial_number ?? null,
  };
  const plan = planLine(item, movement, lines, { placement, preferredStockLineId: preferredId });

  let line: JetbuiltProjectItem;
  let request: unknown = null;
  if (plan.action === 'create') {
    request = { method: 'POST', path: `/projects/${projectExt}/items`, body: plan.body };
    line = await createProjectItem(http, projectExt, plan.body, ctx);
    if (roomQuantity(line) !== 1) {
      // Jetbuilt put it in a room with quantity > 1, which multiplies what we bill.
      // Zero it and un-apply the movement, then fail for review; after the line is moved
      // to a quantity-1 room, a retry finds it by its tag and adds the quantity.
      await updateProjectItem(http, projectExt, line.id, neutralisedCreate(line, job.movement.id), ctx);
      throw multiRoomError(`line ${line.id} in room "${line.room?.name}"`, roomQuantity(line));
    }
  } else if (plan.action === 'update') {
    request = { method: 'PATCH', path: `/projects/${projectExt}/items/${plan.lineId}`, body: plan.body };
    line = await updateProjectItem(http, projectExt, plan.lineId, plan.body, ctx);
  } else {
    line = lines.find((l) => l.id === plan.lineId)!;
  }

  await audit(client, {
    actor: ACTOR,
    action: plan.action === 'noop' ? 'jetbuilt.project_item.already_applied' : `jetbuilt.project_item.${plan.action}d`,
    entityType: 'movement',
    entityId: job.movement.id,
    detail: {
      posting_id: job.posting.id, line_role: plan.action === 'noop' ? undefined : plan.target,
      project_external_id: projectExt, project_item_id: line.id,
      quantity_per_room: line.quantity_per_room, sku: job.item.sku, movement_kind: job.movement.kind,
      quantity: Number(job.movement.quantity), requested_by: job.movement.performed_by,
    },
  });
  return { externalRef: String(line.id), request, response: line };
}

export const jetbuiltBilling: BillingHandler = createJetbuiltBillingHandler({
  http: getJetbuiltHttp,
  enabled: () => !!config.jetbuilt.apiKey && config.jetbuilt.billingEnabled,
  placement: () => ({ roomName: config.jetbuilt.checkoutRoom, systemName: config.jetbuilt.checkoutSystem }),
});
