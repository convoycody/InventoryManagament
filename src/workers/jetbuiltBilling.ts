/**
 * Jetbuilt billing worker.
 *
 * The scaffold's checkout endpoint records the movement, moves stock and inserts a
 * `bill_postings` row (status 'pending') in one transaction. This worker picks up
 * pending rows with system = 'jetbuilt' and creates or updates the matching Jetbuilt
 * project item (BOM line), then marks the posting 'sent' or 'failed'.
 *
 * Safety:
 *  - Each posting is claimed with FOR UPDATE SKIP LOCKED, so several workers are safe.
 *  - An advisory lock per (project, item) stops two postings racing on the same line.
 *  - Idempotent: the line's metadata keeps the movement ids already applied, so a crash
 *    after the Jetbuilt write but before our commit does not double-bill on retry.
 *  - Every Jetbuilt call is written to audit_log by the HTTP client (autocommit), plus a
 *    'bill_posting.sent' / 'bill_posting.failed' / 'bill_posting.retry_scheduled' row here.
 */
import type pg from 'pg';
import { audit } from '../audit.js';
import {
  BillingConfigError, findOurLine, planLine,
  type BillableItem, type BillableMovement, type LinePlacement,
} from '../billing/jetbuiltLine.js';
import { JetbuiltApiError, type JetbuiltHttp } from '../integrations/jetbuilt/http.js';
import {
  createProjectItem, listProjectItems, updateProjectItem, type JetbuiltProjectItem,
} from '../integrations/jetbuilt/projectItems.js';

export const MAX_ATTEMPTS = 8;
const ACTOR = 'system:jetbuilt-billing';

export interface JetbuiltBillingDeps {
  pool: pg.Pool;
  http: JetbuiltHttp;
  placement?: LinePlacement;
  now?: () => Date;
}

export type PostingOutcome =
  | { postingId: string; status: 'sent'; action: 'create' | 'update' | 'noop'; lineId: number }
  | { postingId: string; status: 'pending' | 'failed'; error: string };

interface PostingRow {
  id: string;
  movement_id: string;
  project_id: string;
  attempts: number;
  movement_kind: string;
  qty: string;
  movement_created_at: Date;
  movement_actor: string | null;
  from_location_name: string | null;
  serial: string | null;
  item_id: string;
  sku: string;
  item_name: string;
  manufacturer: string | null;
  model: string | null;
  unit_price: string | null;
  project_source: string;
  project_external_id: string;
}

const CLAIM_SQL = `
  SELECT bp.id, bp.movement_id, bp.project_id, bp.attempts,
         m.kind AS movement_kind, m.qty, m.created_at AS movement_created_at, m.actor AS movement_actor,
         fl.name AS from_location_name, s.serial,
         i.id AS item_id, i.sku, i.name AS item_name, i.manufacturer, i.model, i.unit_price,
         p.source AS project_source, p.external_id AS project_external_id
    FROM bill_postings bp
    JOIN movements m ON m.id = bp.movement_id
    JOIN items i ON i.id = m.item_id
    JOIN external_projects p ON p.id = bp.project_id
    LEFT JOIN locations fl ON fl.id = m.from_location_id
    LEFT JOIN serials s ON s.id = m.serial_id
   WHERE bp.system = 'jetbuilt' AND bp.status = 'pending' AND bp.next_attempt_at <= now()
   ORDER BY bp.next_attempt_at, bp.created_at
   LIMIT 1
   FOR UPDATE OF bp SKIP LOCKED`;

/** Process one due posting. Returns null when nothing is due. */
export async function processNextJetbuiltPosting(deps: JetbuiltBillingDeps): Promise<PostingOutcome | null> {
  const client = await deps.pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<PostingRow>(CLAIM_SQL);
    const row = rows[0];
    if (!row) { await client.query('COMMIT'); return null; }

    await client.query('SAVEPOINT work');
    let outcome: PostingOutcome;
    try {
      outcome = await bill(client, deps, row);
      await client.query('RELEASE SAVEPOINT work');
    } catch (err) {
      await client.query('ROLLBACK TO SAVEPOINT work');
      outcome = await recordFailure(client, deps, row, err);
    }
    await client.query('COMMIT');
    return outcome;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** Drain everything currently due. */
export async function runJetbuiltBillingOnce(deps: JetbuiltBillingDeps, max = 100): Promise<PostingOutcome[]> {
  const out: PostingOutcome[] = [];
  for (let i = 0; i < max; i++) {
    const r = await processNextJetbuiltPosting(deps);
    if (!r) break;
    out.push(r);
  }
  return out;
}

export function startJetbuiltBillingWorker(deps: JetbuiltBillingDeps, intervalMs = 15_000): () => void {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const tick = async () => {
    try { await runJetbuiltBillingOnce(deps); }
    catch (err) { console.error('[jetbuilt-billing] worker error', err); }
    if (!stopped) timer = setTimeout(tick, intervalMs);
  };
  timer = setTimeout(tick, 0);
  return () => { stopped = true; if (timer) clearTimeout(timer); };
}

async function bill(client: pg.PoolClient, deps: JetbuiltBillingDeps, row: PostingRow): Promise<PostingOutcome> {
  if (row.project_source !== 'jetbuilt') {
    throw new BillingConfigError(`Project ${row.project_id} is a ${row.project_source} project, not Jetbuilt`);
  }
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`jetbuilt:${row.project_id}:${row.item_id}`]);

  const ctx = { entityType: 'bill_posting', entityId: row.id };
  const projectExt = row.project_external_id;

  const mapped = await client.query<{ external_id: string }>(
    `SELECT external_id FROM external_mappings
      WHERE entity_type = 'item' AND internal_id = $1 AND system = 'jetbuilt'
        AND external_type = 'project_item' AND meta ->> 'project_external_id' = $2`,
    [row.item_id, projectExt],
  );
  const preferredId = mapped.rows[0] ? Number(mapped.rows[0].external_id) : null;

  const lines = await listProjectItems(deps.http, projectExt, ctx);
  const existing = findOurLine(lines, row.item_id, preferredId);

  const item: BillableItem = {
    id: row.item_id, sku: row.sku, name: row.item_name, manufacturer: row.manufacturer, model: row.model,
    unitPrice: row.unit_price == null ? null : Number(row.unit_price),
  };
  const movement: BillableMovement = {
    id: row.movement_id, kind: row.movement_kind, qty: Number(row.qty),
    createdAt: new Date(row.movement_created_at).toISOString(), actor: row.movement_actor,
    fromLocationName: row.from_location_name, serial: row.serial,
  };
  const plan = planLine(item, movement, existing, deps.placement);

  let line: JetbuiltProjectItem;
  let request: unknown = null;
  if (plan.action === 'create') {
    request = { method: 'POST', path: `/projects/${projectExt}/items`, body: plan.body };
    line = await createProjectItem(deps.http, projectExt, plan.body, ctx);
  } else if (plan.action === 'update') {
    request = { method: 'PATCH', path: `/projects/${projectExt}/items/${plan.lineId}`, body: plan.body };
    line = await updateProjectItem(deps.http, projectExt, plan.lineId, plan.body, ctx);
  } else {
    line = existing!;
  }

  await client.query(
    `INSERT INTO external_mappings (entity_type, internal_id, system, external_type, external_id, meta)
     VALUES ('item', $1, 'jetbuilt', 'project_item', $2, jsonb_build_object('project_external_id', $3::text))
     ON CONFLICT (entity_type, internal_id, system, external_type, (meta ->> 'project_external_id'))
       WHERE system = 'jetbuilt' AND external_type = 'project_item'
     DO UPDATE SET external_id = EXCLUDED.external_id`,
    [row.item_id, String(line.id), projectExt],
  );
  await client.query(
    `INSERT INTO external_mappings (entity_type, internal_id, system, external_type, external_id, meta)
     VALUES ('movement', $1, 'jetbuilt', 'project_item', $2, jsonb_build_object('project_external_id', $3::text))`,
    [row.movement_id, String(line.id), projectExt],
  );
  await client.query(
    `UPDATE bill_postings
        SET status = 'sent', request = $2, response = $3, external_ref = $4,
            attempts = attempts + 1, last_error = NULL, updated_at = now()
      WHERE id = $1`,
    [row.id, JSON.stringify(request), JSON.stringify(line), String(line.id)],
  );
  await audit(client, {
    actor: ACTOR,
    action: 'bill_posting.sent',
    entityType: 'movement',
    entityId: row.movement_id,
    detail: {
      posting_id: row.id, system: 'jetbuilt', action: plan.action, project_external_id: projectExt,
      project_item_id: line.id, quantity_per_room: line.quantity_per_room, sku: row.sku,
      movement_kind: row.movement_kind, qty: Number(row.qty), requested_by: row.movement_actor,
      ...(plan.action === 'noop' ? { reason: plan.reason } : {}),
    },
  });
  return { postingId: row.id, status: 'sent', action: plan.action, lineId: line.id };
}

async function recordFailure(
  client: pg.PoolClient, deps: JetbuiltBillingDeps, row: PostingRow, err: unknown,
): Promise<PostingOutcome> {
  const message = err instanceof Error ? err.message : String(err);
  const retryable = err instanceof JetbuiltApiError ? err.retryable : !(err instanceof BillingConfigError);
  const attempts = row.attempts + 1;
  const giveUp = !retryable || attempts >= MAX_ATTEMPTS;
  const now = deps.now?.() ?? new Date();
  const next = new Date(now.getTime() + Math.min(6 * 3600_000, 60_000 * 2 ** (attempts - 1)));
  const status = giveUp ? 'failed' : 'pending';

  await client.query(
    `UPDATE bill_postings
        SET status = $2, attempts = $3, last_error = $4, next_attempt_at = $5,
            response = $6, updated_at = now()
      WHERE id = $1`,
    [row.id, status, attempts, message, next,
      JSON.stringify(err instanceof JetbuiltApiError ? { status: err.status, body: err.body } : null)],
  );
  await audit(client, {
    actor: ACTOR,
    action: giveUp ? 'bill_posting.failed' : 'bill_posting.retry_scheduled',
    entityType: 'movement',
    entityId: row.movement_id,
    detail: {
      posting_id: row.id, system: 'jetbuilt', project_external_id: row.project_external_id, sku: row.sku,
      attempts, error: message, retryable, ...(giveUp ? {} : { next_attempt_at: next.toISOString() }),
    },
  });
  return { postingId: row.id, status, error: message };
}
