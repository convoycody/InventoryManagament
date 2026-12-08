import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit.js';
import { query, withTx } from '../db/pool.js';
import { actor, updateSet } from './util.js';

const ItemBody = z.object({
  sku: z.string().min(1),
  name: z.string().min(1),
  description: z.string().nullish(),
  manufacturer: z.string().nullish(),
  model: z.string().nullish(),
  category: z.string().nullish(),
  unit: z.string().default('ea'),
  tracking: z.enum(['bulk', 'serialized']).default('bulk'),
  barcode: z.string().nullish(),
  reorderPoint: z.number().nullish(),
  unitCost: z.number().nullish(),
  unitPrice: z.number().nullish(), // sell price sent to Jetbuilt on checkout
  active: z.boolean().optional(),
});

const COLUMNS = {
  sku: 'sku', name: 'name', description: 'description', manufacturer: 'manufacturer', model: 'model',
  category: 'category', unit: 'unit', tracking: 'tracking', barcode: 'barcode',
  reorderPoint: 'reorder_point', unitCost: 'unit_cost', unitPrice: 'unit_price', active: 'active',
};

export async function itemRoutes(app: FastifyInstance) {
  app.get<{ Querystring: { q?: string; lowStock?: string } }>('/api/items', async (req) => {
    const q = req.query.q ? `%${req.query.q}%` : null;
    return query(
      `SELECT i.*, COALESCE(SUM(s.quantity), 0)::numeric AS on_hand
         FROM items i LEFT JOIN stock_levels s ON s.item_id = i.id
        WHERE ($1::text IS NULL OR i.sku ILIKE $1 OR i.name ILIKE $1 OR i.model ILIKE $1 OR i.barcode = $2)
        GROUP BY i.id
       HAVING ($3::boolean IS NOT TRUE OR (i.reorder_point IS NOT NULL AND COALESCE(SUM(s.quantity), 0) <= i.reorder_point))
        ORDER BY i.sku LIMIT 500`,
      [q, req.query.q ?? null, req.query.lowStock === 'true'],
    );
  });

  app.get<{ Params: { id: string } }>('/api/items/:id', async (req, reply) => {
    const [item] = await query('SELECT * FROM items WHERE id = $1', [req.params.id]);
    if (!item) return reply.code(404).send({ error: 'not found' });
    const stock = await query(
      `SELECT s.location_id, l.code, l.name, s.quantity FROM stock_levels s JOIN locations l ON l.id = s.location_id
        WHERE s.item_id = $1 AND s.quantity <> 0 ORDER BY l.code`,
      [item.id],
    );
    const serials = await query('SELECT * FROM serials WHERE item_id = $1 ORDER BY serial_number', [item.id]);
    const mappings = await query(
      `SELECT * FROM external_mappings WHERE entity_type = 'item' AND internal_id = $1`,
      [item.id],
    );
    return { ...item, stock, serials, mappings };
  });

  app.post('/api/items', async (req, reply) => {
    const b = ItemBody.parse(req.body);
    const item = await withTx(async (c) => {
      const [row] = await query(
        `INSERT INTO items (sku, name, description, manufacturer, model, category, unit, tracking, barcode, reorder_point, unit_cost, unit_price)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
        [b.sku, b.name, b.description ?? null, b.manufacturer ?? null, b.model ?? null, b.category ?? null,
          b.unit, b.tracking, b.barcode || null, b.reorderPoint ?? null, b.unitCost ?? null, b.unitPrice ?? null],
        c,
      );
      await audit(c, { actor: actor(req), action: 'item.create', entityType: 'item', entityId: row.id, detail: b });
      return row;
    });
    return reply.code(201).send(item);
  });

  app.patch<{ Params: { id: string } }>('/api/items/:id', async (req, reply) => {
    const b = ItemBody.partial().parse(req.body);
    const { sets, values } = updateSet(b, COLUMNS);
    if (!sets.length) return reply.code(400).send({ error: 'nothing to update' });
    const item = await withTx(async (c) => {
      const [row] = await query(
        `UPDATE items SET ${sets.join(', ')}, updated_at = now() WHERE id = $1 RETURNING *`,
        [req.params.id, ...values],
        c,
      );
      if (row) await audit(c, { actor: actor(req), action: 'item.update', entityType: 'item', entityId: row.id, detail: b });
      return row;
    });
    if (!item) return reply.code(404).send({ error: 'not found' });
    return item;
  });

  // Register a new serial number. It enters stock via a 'receive' movement.
  app.post<{ Params: { id: string } }>('/api/items/:id/serials', async (req, reply) => {
    const b = z.object({ serialNumber: z.string().min(1), barcode: z.string().nullish(), notes: z.string().nullish() })
      .parse(req.body);
    const serial = await withTx(async (c) => {
      const [item] = await query('SELECT tracking FROM items WHERE id = $1', [req.params.id], c);
      if (!item) return null;
      if (item.tracking !== 'serialized') throw Object.assign(new Error('item is not serialized'), { statusCode: 400 });
      const [row] = await query(
        `INSERT INTO serials (item_id, serial_number, barcode, notes, status) VALUES ($1,$2,$3,$4,'in_stock') RETURNING *`,
        [req.params.id, b.serialNumber, b.barcode || null, b.notes ?? null],
        c,
      );
      await audit(c, { actor: actor(req), action: 'serial.create', entityType: 'serial', entityId: row.id, detail: b });
      return row;
    });
    if (!serial) return reply.code(404).send({ error: 'item not found' });
    return reply.code(201).send(serial);
  });
}
