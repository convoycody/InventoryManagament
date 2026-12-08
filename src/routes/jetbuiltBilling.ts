/**
 * Review queue for Jetbuilt billing.
 *
 *   GET  /api/billing/jetbuilt/postings?status=failed   list postings (default: failed)
 *   POST /api/billing/jetbuilt/postings/:id/retry        put a failed posting back in the queue
 */
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { audit } from '../audit.js';

const STATUSES = new Set(['pending', 'sent', 'failed']);

export async function jetbuiltBillingRoutes(app: FastifyInstance, opts: { pool: pg.Pool }) {
  const { pool } = opts;

  app.get<{ Querystring: { status?: string; limit?: string } }>('/api/billing/jetbuilt/postings', async (req, reply) => {
    const status = req.query.status ?? 'failed';
    if (!STATUSES.has(status)) return reply.code(400).send({ error: `status must be one of ${[...STATUSES].join(', ')}` });
    const limit = Math.min(500, Math.max(1, Number(req.query.limit ?? 100) || 100));
    const { rows } = await pool.query(
      `SELECT bp.id, bp.status, bp.attempts, bp.last_error, bp.external_ref, bp.next_attempt_at,
              bp.created_at, bp.updated_at, bp.movement_id,
              m.kind AS movement_kind, m.qty, i.sku, i.name AS item_name,
              p.external_id AS project_external_id, p.number AS project_number, p.name AS project_name
         FROM bill_postings bp
         JOIN movements m ON m.id = bp.movement_id
         JOIN items i ON i.id = m.item_id
         JOIN external_projects p ON p.id = bp.project_id
        WHERE bp.system = 'jetbuilt' AND bp.status = $1
        ORDER BY bp.updated_at DESC
        LIMIT $2`,
      [status, limit],
    );
    return { postings: rows };
  });

  app.post<{ Params: { id: string } }>('/api/billing/jetbuilt/postings/:id/retry', async (req, reply) => {
    // GUESS: the scaffold's auth will provide the real user; fall back to a header for now.
    const actor = (req as { user?: { id?: string } }).user?.id ?? String(req.headers['x-actor'] ?? 'api');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `UPDATE bill_postings
            SET status = 'pending', attempts = 0, next_attempt_at = now(), updated_at = now()
          WHERE id = $1 AND system = 'jetbuilt' AND status = 'failed'
          RETURNING id, movement_id, last_error`,
        [req.params.id],
      );
      if (!rows[0]) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'No failed Jetbuilt posting with that id' });
      }
      await audit(client, {
        actor, action: 'bill_posting.retry_requested', entityType: 'movement', entityId: rows[0].movement_id,
        detail: { posting_id: rows[0].id, system: 'jetbuilt', previous_error: rows[0].last_error },
      });
      await client.query('COMMIT');
      return { id: rows[0].id, status: 'pending' };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  });
}
