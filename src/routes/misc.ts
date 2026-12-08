import type { FastifyInstance } from 'fastify';
import { query } from '../db/pool.js';

export async function miscRoutes(app: FastifyInstance) {
  app.get('/api/health', async () => {
    await query('SELECT 1');
    return { ok: true };
  });

  // Barcode / QR scan resolution: what does this code refer to?
  app.get<{ Params: { code: string } }>('/api/lookup/:code', async (req, reply) => {
    const code = req.params.code.trim();
    const [serial] = await query(
      `SELECT s.*, i.sku, i.name AS item_name FROM serials s JOIN items i ON i.id = s.item_id
        WHERE s.barcode = $1 OR s.serial_number = $1 LIMIT 1`,
      [code],
    );
    if (serial) return { type: 'serial', serial };
    const [item] = await query('SELECT * FROM items WHERE barcode = $1 OR sku = $1 LIMIT 1', [code]);
    if (item) return { type: 'item', item };
    const [location] = await query('SELECT * FROM locations WHERE code = $1', [code]);
    if (location) return { type: 'location', location };
    return reply.code(404).send({ error: 'no match' });
  });

  app.get<{ Querystring: { entityType?: string; entityId?: string; limit?: string } }>('/api/audit', async (req) =>
    query(
      `SELECT * FROM audit_log
        WHERE ($1::text IS NULL OR entity_type = $1) AND ($2::text IS NULL OR entity_id = $2)
        ORDER BY id DESC LIMIT $3`,
      [req.query.entityType || null, req.query.entityId || null, Math.min(Number(req.query.limit) || 200, 1000)],
    ),
  );
}
