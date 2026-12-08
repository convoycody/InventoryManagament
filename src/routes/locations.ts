import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit.js';
import { query, withTx } from '../db/pool.js';
import { actor } from './util.js';

const LocationBody = z.object({
  code: z.string().min(1),
  name: z.string().min(1),
  kind: z.enum(['warehouse', 'shelf', 'truck', 'jobsite', 'shop', 'other']).default('warehouse'),
  parentId: z.string().uuid().nullish(),
});

export async function locationRoutes(app: FastifyInstance) {
  app.get('/api/locations', async () =>
    query(`SELECT l.*, p.code AS parent_code FROM locations l LEFT JOIN locations p ON p.id = l.parent_id
            WHERE l.active ORDER BY l.code`),
  );

  app.get<{ Params: { id: string } }>('/api/locations/:id/stock', async (req) =>
    query(
      `SELECT i.id AS item_id, i.sku, i.name, i.tracking, s.quantity
         FROM stock_levels s JOIN items i ON i.id = s.item_id
        WHERE s.location_id = $1 AND s.quantity <> 0 ORDER BY i.sku`,
      [req.params.id],
    ),
  );

  app.post('/api/locations', async (req, reply) => {
    const b = LocationBody.parse(req.body);
    const row = await withTx(async (c) => {
      const [loc] = await query(
        'INSERT INTO locations (code, name, kind, parent_id) VALUES ($1,$2,$3,$4) RETURNING *',
        [b.code, b.name, b.kind, b.parentId ?? null],
        c,
      );
      await audit(c, { actor: actor(req), action: 'location.create', entityType: 'location', entityId: loc.id, detail: b });
      return loc;
    });
    return reply.code(201).send(row);
  });
}
