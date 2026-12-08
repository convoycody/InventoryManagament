/**
 * Review queue for Jetbuilt billing.
 *
 *   GET  /api/billing/jetbuilt/postings?status=needs_review   (default) failed and out of retries
 *   GET  /api/billing/jetbuilt/postings?status=pending|sending|sent|failed|cancelled
 *   POST /api/billing/jetbuilt/postings/:id/retry              put a failed posting back in the queue
 */
import type { FastifyInstance } from 'fastify';
import { audit } from '../audit.js';
import { query, withTx } from '../db/pool.js';
import { MAX_POSTING_ATTEMPTS } from '../integrations/types.js';
import { actor } from './util.js';

const STATUSES = new Set(['needs_review', 'pending', 'sending', 'sent', 'failed', 'cancelled']);

export async function jetbuiltBillingRoutes(app: FastifyInstance) {
  app.get<{ Querystring: { status?: string; limit?: string } }>('/api/billing/jetbuilt/postings', async (req, reply) => {
    const status = req.query.status ?? 'needs_review';
    if (!STATUSES.has(status)) return reply.code(400).send({ error: `status must be one of ${[...STATUSES].join(', ')}` });
    const review = status === 'needs_review';
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
    const postings = await query(
      `SELECT bp.id, bp.status, bp.attempts, bp.last_error, bp.external_ref, bp.next_attempt_at,
              bp.created_at, bp.updated_at, bp.movement_id, bp.batch_id,
              m.kind AS movement_kind, m.quantity, m.performed_by, i.sku, i.name AS item_name,
              p.external_id AS project_external_id, p.number AS project_number, p.name AS project_name
         FROM bill_postings bp
         JOIN movements m ON m.id = bp.movement_id
         JOIN items i ON i.id = m.item_id
         JOIN external_projects p ON p.id = bp.project_id
        WHERE bp.system = 'jetbuilt'
          AND bp.status = $1::posting_status
          AND (NOT $2 OR bp.attempts >= $3)
        ORDER BY bp.updated_at DESC
        LIMIT $4`,
      [review ? 'failed' : status, review, MAX_POSTING_ATTEMPTS, limit],
    );
    return { postings };
  });

  app.post<{ Params: { id: string } }>('/api/billing/jetbuilt/postings/:id/retry', async (req, reply) => {
    const row = await withTx(async (c) => {
      const [r] = await query(
        `UPDATE bill_postings
            SET status = 'pending', attempts = 0, next_attempt_at = now(), updated_at = now()
          WHERE id = $1 AND system = 'jetbuilt' AND status = 'failed'
          RETURNING id, movement_id, last_error`,
        [req.params.id], c,
      );
      if (r) {
        await audit(c, {
          actor: actor(req), action: 'jetbuilt.bill.retry_requested', entityType: 'bill_posting', entityId: r.id,
          detail: { movementId: r.movement_id, previousError: r.last_error },
        });
      }
      return r;
    });
    if (!row) return reply.code(404).send({ error: 'No failed Jetbuilt posting with that id' });
    return { id: row.id, status: 'pending' };
  });
}
