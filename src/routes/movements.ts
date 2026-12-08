import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { query } from '../db/pool.js';
import { recordBatch, recordMovement } from '../movements.js';
import { actor } from './util.js';

const MovementBody = z.object({
  kind: z.enum(['receive', 'transfer', 'checkout', 'checkin', 'adjust', 'consume']),
  itemId: z.string().uuid(),
  serialId: z.string().uuid().nullish(),
  quantity: z.number().positive().default(1),
  fromLocationId: z.string().uuid().nullish(),
  toLocationId: z.string().uuid().nullish(),
  projectId: z.string().uuid().nullish(),
  note: z.string().nullish(),
});

export async function movementRoutes(app: FastifyInstance) {
  app.get<{ Querystring: { itemId?: string; projectId?: string; limit?: string } }>('/api/movements', async (req) =>
    query(
      `SELECT m.*, i.sku, i.name AS item_name, se.serial_number,
              fl.code AS from_code, tl.code AS to_code,
              p.source AS project_source, p.number AS project_number, p.name AS project_name,
              bp.status AS posting_status, bp.external_ref AS posting_ref
         FROM movements m
         JOIN items i ON i.id = m.item_id
         LEFT JOIN serials se ON se.id = m.serial_id
         LEFT JOIN locations fl ON fl.id = m.from_location_id
         LEFT JOIN locations tl ON tl.id = m.to_location_id
         LEFT JOIN external_projects p ON p.id = m.project_id
         LEFT JOIN bill_postings bp ON bp.movement_id = m.id
        WHERE ($1::uuid IS NULL OR m.item_id = $1) AND ($2::uuid IS NULL OR m.project_id = $2)
        ORDER BY m.created_at DESC LIMIT $3`,
      [req.query.itemId || null, req.query.projectId || null, Math.min(Number(req.query.limit) || 100, 1000)],
    ),
  );

  app.post('/api/movements', async (req, reply) => {
    const b = MovementBody.parse(req.body);
    const result = await recordMovement({ ...b, performedBy: actor(req) });
    return reply.code(201).send(result);
  });

  // Several lines in one transaction, e.g. everything scanned for one checkout.
  app.post('/api/movements/batch', async (req, reply) => {
    const b = z.object({ lines: z.array(MovementBody).min(1).max(500) }).parse(req.body);
    const by = actor(req);
    const result = await recordBatch(b.lines.map((l) => ({ ...l, performedBy: by })));
    return reply.code(201).send(result);
  });

  app.get<{ Querystring: { status?: string } }>('/api/bill-postings', async (req) =>
    query(
      `SELECT bp.*, p.number AS project_number, p.name AS project_name, i.sku, m.quantity
         FROM bill_postings bp JOIN external_projects p ON p.id = bp.project_id
         JOIN movements m ON m.id = bp.movement_id JOIN items i ON i.id = m.item_id
        WHERE ($1::posting_status IS NULL OR bp.status = $1)
        ORDER BY bp.created_at DESC LIMIT 200`,
      [req.query.status || null],
    ),
  );
}
