// Sends pending bill_postings to Jetbuilt / RentalWorks with retry and backoff.
import { audit } from '../audit.js';
import { pool, query } from '../db/pool.js';
import { billingHandlers } from '../integrations/index.js';
import { MAX_POSTING_ATTEMPTS as MAX_ATTEMPTS, type BillingHandler, type PostingJob } from '../integrations/types.js';

async function claimNext(system: string, onlyId: string | null) {
  // SKIP LOCKED lets several workers share the queue safely.
  const [row] = await query(
    `UPDATE bill_postings SET status = 'sending', attempts = attempts + 1, updated_at = now()
      WHERE id = (SELECT id FROM bill_postings
                   WHERE system = $1 AND status IN ('pending', 'failed') AND attempts < $2 AND next_attempt_at <= now()
                     AND ($3::uuid IS NULL OR id = $3)
                   ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1)
      RETURNING *`,
    [system, MAX_ATTEMPTS, onlyId],
  );
  return row;
}

async function loadJob(postingId: string): Promise<PostingJob> {
  const [r] = await query(
    `SELECT row_to_json(bp) AS posting, row_to_json(m) AS movement, row_to_json(p) AS project,
            row_to_json(i) AS item, row_to_json(s) AS serial
       FROM bill_postings bp JOIN movements m ON m.id = bp.movement_id
       JOIN external_projects p ON p.id = bp.project_id JOIN items i ON i.id = m.item_id
       LEFT JOIN serials s ON s.id = m.serial_id WHERE bp.id = $1`,
    [postingId],
  );
  return r;
}

/** Send the next due posting for this handler (or only `onlyId`, used by tests). */
export async function processOne(handler: BillingHandler, onlyId: string | null = null): Promise<boolean> {
  const posting = await claimNext(handler.system, onlyId);
  if (!posting) return false;
  const client = await pool.connect();
  const actor = `system:${handler.system}-billing`;
  try {
    const job = await loadJob(posting.id);
    const result = await handler.send(job, client);
    await client.query(
      `UPDATE bill_postings SET status = 'sent', external_ref = $2, request = $3, response = $4, last_error = NULL, updated_at = now()
        WHERE id = $1`,
      [posting.id, result.externalRef, JSON.stringify(result.request ?? null), JSON.stringify(result.response ?? null)],
    );
    await audit(client, { actor, action: `${handler.system}.bill.sent`, entityType: 'bill_posting', entityId: posting.id,
      detail: { externalRef: result.externalRef, movementId: posting.movement_id } });
  } catch (err) {
    const message = (err as Error).message;
    const delaySec = Math.min(2 ** posting.attempts * 30, 6 * 3600);
    await client.query(
      `UPDATE bill_postings SET status = 'failed', last_error = $2, next_attempt_at = now() + ($3 || ' seconds')::interval,
              updated_at = now() WHERE id = $1`,
      [posting.id, message, delaySec],
    );
    await audit(client, { actor, action: `${handler.system}.bill.failed`, entityType: 'bill_posting', entityId: posting.id,
      detail: { error: message, attempt: posting.attempts } });
  } finally {
    client.release();
  }
  return true;
}

export function startBillingLoop(log: (msg: string) => void, intervalMs = 15_000) {
  let running = false;
  return setInterval(async () => {
    if (running) return;
    running = true;
    try {
      for (const h of billingHandlers) {
        if (!h.enabled()) continue;
        while (await processOne(h)) { /* drain */ }
      }
    } catch (e) {
      log(`billing loop: ${String(e)}`);
    } finally {
      running = false;
    }
  }, intervalMs);
}
