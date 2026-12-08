// Core stock logic: every change in stock goes through recordMovement().
import type pg from 'pg';
import { audit } from './audit.js';
import { query, withTx } from './db/pool.js';

export type MovementKind = 'receive' | 'transfer' | 'checkout' | 'checkin' | 'adjust' | 'consume';

export interface MovementInput {
  kind: MovementKind;
  itemId: string;
  serialId?: string | null;
  quantity: number;
  fromLocationId?: string | null;
  toLocationId?: string | null;
  projectId?: string | null;
  performedBy: string;
  note?: string | null;
  batchId?: string | null;
}

export class MovementError extends Error {
  statusCode = 400;
}

// Which side(s) each kind needs. 'adjust' needs exactly one side.
const RULES: Record<MovementKind, { from: boolean; to: boolean; project: boolean }> = {
  receive: { from: false, to: true, project: false },
  transfer: { from: true, to: true, project: false },
  checkout: { from: true, to: false, project: true },
  checkin: { from: false, to: true, project: true },
  consume: { from: true, to: false, project: false },
  adjust: { from: false, to: false, project: false },
};

function validateShape(m: MovementInput) {
  const r = RULES[m.kind];
  if (!r) throw new MovementError(`unknown movement kind ${m.kind}`);
  if (!(m.quantity > 0)) throw new MovementError('quantity must be greater than 0');
  if (r.from && !m.fromLocationId) throw new MovementError(`${m.kind} needs fromLocationId`);
  if (r.to && !m.toLocationId) throw new MovementError(`${m.kind} needs toLocationId`);
  if (!r.from && m.kind !== 'adjust' && m.fromLocationId) throw new MovementError(`${m.kind} takes no fromLocationId`);
  if (!r.to && m.kind !== 'adjust' && m.toLocationId) throw new MovementError(`${m.kind} takes no toLocationId`);
  if (m.kind === 'adjust' && !!m.fromLocationId === !!m.toLocationId)
    throw new MovementError('adjust needs exactly one of fromLocationId (decrease) or toLocationId (increase)');
  if (r.project && !m.projectId) throw new MovementError(`${m.kind} needs projectId`);
  if (m.fromLocationId && m.fromLocationId === m.toLocationId) throw new MovementError('from and to are the same location');
}

async function changeStock(c: pg.PoolClient, itemId: string, locationId: string, delta: number) {
  if (delta < 0) {
    const rows = await query<{ quantity: number }>(
      'SELECT quantity FROM stock_levels WHERE item_id = $1 AND location_id = $2 FOR UPDATE',
      [itemId, locationId],
      c,
    );
    const have = rows[0]?.quantity ?? 0;
    // GUESS: block negative stock. Could become a warning if counts are often behind reality.
    if (have + delta < 0) throw new MovementError(`only ${have} on hand at that location`);
  }
  await c.query(
    `INSERT INTO stock_levels (item_id, location_id, quantity) VALUES ($1, $2, $3)
     ON CONFLICT (item_id, location_id)
     DO UPDATE SET quantity = stock_levels.quantity + EXCLUDED.quantity, updated_at = now()`,
    [itemId, locationId, delta],
  );
}

export async function recordMovement(m: MovementInput) {
  return withTx((c) => recordMovementTx(c, m));
}

/**
 * Record several movements atomically (one scan session / one checkout).
 * They share a batch_id so billing can post them together.
 */
export async function recordBatch(lines: MovementInput[]) {
  if (!lines.length) throw new MovementError('no lines');
  return withTx(async (c) => {
    const [{ id: batchId }] = await query<{ id: string }>('SELECT gen_random_uuid() AS id', [], c);
    const results = [];
    for (const [i, line] of lines.entries()) {
      try {
        results.push(await recordMovementTx(c, { ...line, batchId }));
      } catch (err) {
        if (err instanceof MovementError) err.message = `line ${i + 1}: ${err.message}`;
        throw err;
      }
    }
    return { batchId, results };
  });
}

export async function recordMovementTx(c: pg.PoolClient, m: MovementInput) {
  validateShape(m);
  const [item] = await query('SELECT id, sku, tracking, active FROM items WHERE id = $1', [m.itemId], c);
  if (!item) throw new MovementError('item not found');

  let project: { id: string; source: 'jetbuilt' | 'rentalworks'; is_billable: boolean } | undefined;
  if (m.projectId) {
    [project] = await query('SELECT id, source, is_billable FROM external_projects WHERE id = $1', [m.projectId], c);
    if (!project) throw new MovementError('project not found');
    if (m.kind === 'checkout' && !project.is_billable) throw new MovementError('project is not billable');
  }

  if (item.tracking === 'serialized') {
    if (!m.serialId) throw new MovementError('serialized item needs serialId');
    if (m.quantity !== 1) throw new MovementError('serialized movements are quantity 1');
    const [serial] = await query(
      'SELECT id, item_id, status, location_id FROM serials WHERE id = $1 FOR UPDATE',
      [m.serialId],
      c,
    );
    if (!serial || serial.item_id !== m.itemId) throw new MovementError('serial not found for this item');
    if (m.fromLocationId && serial.location_id !== m.fromLocationId)
      throw new MovementError('serial is not at fromLocationId');
    if (m.kind === 'checkin' && serial.status !== 'checked_out') throw new MovementError('serial is not checked out');
    if (m.kind === 'receive' && serial.location_id) throw new MovementError('serial is already in stock');
    const next =
      m.kind === 'checkout'
        ? { status: 'checked_out', location: null, project: m.projectId }
        : m.kind === 'consume' || (m.kind === 'adjust' && m.fromLocationId)
          ? { status: 'lost', location: null, project: null }
          : { status: 'in_stock', location: m.toLocationId, project: null };
    await c.query(
      'UPDATE serials SET status = $2, location_id = $3, current_project_id = $4, updated_at = now() WHERE id = $1',
      [m.serialId, next.status, next.location, next.project],
    );
  } else if (m.serialId) {
    throw new MovementError('bulk item takes no serialId');
  }

  if (m.fromLocationId) await changeStock(c, m.itemId, m.fromLocationId, -m.quantity);
  if (m.toLocationId) await changeStock(c, m.itemId, m.toLocationId, m.quantity);

  const [movement] = await query(
    `INSERT INTO movements (kind, item_id, serial_id, quantity, from_location_id, to_location_id, project_id, performed_by, note, batch_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
    [m.kind, m.itemId, m.serialId ?? null, m.quantity, m.fromLocationId ?? null, m.toLocationId ?? null,
      m.projectId ?? null, m.performedBy, m.note ?? null, m.batchId ?? null],
    c,
  );

  // Checkouts queue a bill-to-project posting for the project's system.
  // GUESS: check-ins are recorded but do not yet credit the project; the
  // billing threads decide whether returns reduce Jetbuilt/RentalWorks quantities.
  let posting = null;
  if (m.kind === 'checkout' && project) {
    [posting] = await query(
      `INSERT INTO bill_postings (movement_id, project_id, system, batch_id) VALUES ($1, $2, $3, $4) RETURNING *`,
      [movement.id, project.id, project.source, m.batchId ?? null],
      c,
    );
  }

  await audit(c, {
    actor: m.performedBy,
    action: `movement.${m.kind}`,
    entityType: 'movement',
    entityId: movement.id,
    detail: { ...m, sku: item.sku, postingId: posting?.id ?? null },
  });
  return { movement, posting };
}
