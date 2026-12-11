/**
 * Pure decision logic: given a checkout (or return) and the project's Jetbuilt lines,
 * decide which line to change and how. No I/O here so it is easy to test.
 *
 * Rule (confirmed with Cody 2026-12-08):
 *  - Serialized gear (amps, speakers, rigging bars, mics) fulfils the DESIGNED line:
 *    we find the quoted line with the same manufacturer + model and mark it as pulled
 *    (serials, pulled quantity) without changing its quantity or price.
 *  - Misc / bulk items pulled outside the quote are ADDED to the BOM as a separate
 *    "stock pull" line per item, whose quantity rises with each checkout (this bills them).
 *  - Serialized gear beyond the designed quantity, or with no matching designed line,
 *    also goes on a stock-pull line.
 *  GUESS: bulk items always go on a stock-pull line, even if the quote has the same model.
 *
 * All our state lives in the line's `metadata.inventory`:
 *   designed line:   { role: 'designed', pulled_quantity, serials, movement_ids, item_ids }
 *   stock-pull line: { role: 'stock_pull', item_id, sku, serials, movement_ids }
 */
import type {
  CreateProjectItemInput, JetbuiltProjectItem, UpdateProjectItemInput,
} from '../integrations/jetbuilt/projectItems.js';

export const METADATA_KEY = 'inventory';

export interface BillableMovement {
  id: string;
  kind: string; // 'checkout' adds, 'checkin' subtracts
  qty: number;
  createdAt: string;
  actor: string | null;
  fromLocationName: string | null;
  serial: string | null;
}

export interface BillableItem {
  id: string;
  sku: string;
  name: string;
  tracking: 'bulk' | 'serialized';
  manufacturer: string | null;
  model: string | null;
  unitPrice: number | null;
}

export interface LinePlacement {
  roomName?: string;
  systemName?: string;
}

interface BaseMeta {
  pulled_from_stock: true;
  movement_ids: string[];
  serials?: string[];
  last_movement_at?: string;
}
export interface StockPullMeta extends BaseMeta { role?: 'stock_pull'; item_id: string; sku: string }
export interface DesignedMeta extends BaseMeta { role: 'designed'; pulled_quantity: number; item_ids: string[] }
export type InventoryMetadata = StockPullMeta | DesignedMeta;

export type LineTarget = 'designed' | 'stock_pull';
export type LinePlan =
  | { action: 'noop'; reason: string; lineId: number }
  | { action: 'create'; target: 'stock_pull'; body: CreateProjectItemInput }
  | { action: 'update'; target: LineTarget; lineId: number; body: UpdateProjectItemInput };

export class BillingConfigError extends Error {
  readonly retryable = false;
  constructor(message: string) { super(message); this.name = 'BillingConfigError'; }
}

export function signedQty(m: BillableMovement): number {
  if (m.kind === 'checkout') return m.qty;
  if (m.kind === 'checkin') return -m.qty;
  throw new BillingConfigError(`Movement kind "${m.kind}" cannot be billed to Jetbuilt`);
}

export function readInventoryMeta(line: JetbuiltProjectItem): InventoryMetadata | null {
  const meta = line.metadata?.[METADATA_KEY] as InventoryMetadata | undefined;
  return meta && typeof meta === 'object' && Array.isArray(meta.movement_ids) ? meta : null;
}

function stockPullMeta(line: JetbuiltProjectItem): StockPullMeta | null {
  const m = readInventoryMeta(line);
  return m && m.role !== 'designed' && typeof (m as StockPullMeta).item_id === 'string' ? (m as StockPullMeta) : null;
}

function designedMeta(line: JetbuiltProjectItem): DesignedMeta | null {
  const m = readInventoryMeta(line);
  return m?.role === 'designed' ? m : null;
}

/** Our stock-pull line for this item: the mapped id if it's still a stock-pull line, else by tag. */
export function findStockPullLine(lines: JetbuiltProjectItem[], itemId: string, preferredId?: number | null) {
  if (preferredId != null) {
    const byId = lines.find((l) => l.id === preferredId);
    if (byId && stockPullMeta(byId)?.item_id === itemId) return byId;
  }
  return lines.find((l) => stockPullMeta(l)?.item_id === itemId) ?? null;
}

const norm = (s: string | null | undefined) => (s ?? '').trim().toLowerCase();

/** Quoted lines for the same manufacturer + model (never our own stock-pull lines). */
export function findDesignedLines(lines: JetbuiltProjectItem[], item: BillableItem) {
  if (!item.manufacturer || !item.model) return [];
  return lines.filter((l) =>
    !stockPullMeta(l) &&
    (l.kind === undefined || l.kind === 'physical') &&
    norm(l.manufacturer_name) === norm(item.manufacturer) &&
    norm(l.model) === norm(item.model));
}

export function planLine(
  item: BillableItem, movement: BillableMovement, lines: JetbuiltProjectItem[],
  opts: { placement?: LinePlacement; preferredStockLineId?: number | null } = {},
): LinePlan {
  const delta = signedQty(movement);

  const applied = lines.find((l) => readInventoryMeta(l)?.movement_ids.includes(movement.id));
  if (applied) return { action: 'noop', reason: 'movement already applied to this line', lineId: applied.id };

  if (item.tracking === 'serialized') {
    const designed = findDesignedLines(lines, item);
    if (delta > 0) {
      const target = designed.find((l) => (designedMeta(l)?.pulled_quantity ?? 0) + delta <= Number(l.quantity ?? 0));
      if (target) return markDesigned(target, item, movement, delta);
    } else {
      const target =
        (movement.serial && designed.find((l) => designedMeta(l)?.serials?.includes(movement.serial!))) ||
        (!findStockPullLine(lines, item.id, opts.preferredStockLineId) &&
          designed.find((l) => (designedMeta(l)?.pulled_quantity ?? 0) > 0 && designedMeta(l)?.item_ids.includes(item.id)));
      if (target) return markDesigned(target, item, movement, delta);
    }
  }

  return planStockPull(item, movement, delta, findStockPullLine(lines, item.id, opts.preferredStockLineId), lines, opts.placement);
}

function markDesigned(line: JetbuiltProjectItem, item: BillableItem, m: BillableMovement, delta: number): LinePlan {
  const prev = designedMeta(line);
  const meta: DesignedMeta = {
    role: 'designed',
    pulled_from_stock: true,
    pulled_quantity: Math.max(0, round4((prev?.pulled_quantity ?? 0) + delta)),
    item_ids: [...new Set([...(prev?.item_ids ?? []), item.id])],
    ...trackMovement(prev, m),
  };
  return {
    action: 'update', target: 'designed', lineId: line.id,
    body: { metadata: { ...(line.metadata ?? {}), [METADATA_KEY]: meta } },
  };
}

function planStockPull(
  item: BillableItem, m: BillableMovement, delta: number, existing: JetbuiltProjectItem | null,
  lines: JetbuiltProjectItem[], placement: LinePlacement = {},
): LinePlan {
  if (existing) {
    const roomQty = roomQuantity(existing);
    if (roomQty !== 1) throw multiRoomError(`line ${existing.id} in room "${existing.room?.name}"`, roomQty);
    const current = Number(existing.quantity_per_room ?? existing.quantity ?? 0);
    return {
      action: 'update', target: 'stock_pull', lineId: existing.id,
      body: {
        quantity_per_room: Math.max(0, round4(current + delta)),
        metadata: { ...(existing.metadata ?? {}), [METADATA_KEY]: stockMeta(item, m, stockPullMeta(existing)) },
      },
    };
  }
  if (placement.roomName) {
    const r = lines.find((l) => norm(l.room?.name) === norm(placement.roomName))?.room;
    if (r && Number(r.quantity) !== 1) throw multiRoomError(`room "${r.name}"`, Number(r.quantity));
  }
  if (delta <= 0) {
    throw new BillingConfigError(`Return of ${item.sku} has no Jetbuilt line to subtract from in this project`);
  }
  if (!item.manufacturer || !item.model) {
    throw new BillingConfigError(
      `Item ${item.sku} has no manufacturer/model set; Jetbuilt requires both to create a project item`,
    );
  }
  const body: CreateProjectItemInput = {
    manufacturer_name: item.manufacturer,
    model: item.model,
    quantity_per_room: round4(delta),
    short_description: item.name,
    notes: `Pulled from stock (SKU ${item.sku}) by inventory system`,
    metadata: { [METADATA_KEY]: stockMeta(item, m, null) },
  };
  if (item.unitPrice != null) body.price = item.unitPrice;
  if (placement.roomName) body.room_name = placement.roomName;
  if (placement.systemName) body.system_name = placement.systemName;
  return { action: 'create', target: 'stock_pull', body };
}

function stockMeta(item: BillableItem, m: BillableMovement, prev: StockPullMeta | null): StockPullMeta {
  return { role: 'stock_pull', item_id: item.id, sku: item.sku, pulled_from_stock: true, ...trackMovement(prev, m) };
}

function trackMovement(prev: BaseMeta | null, m: BillableMovement) {
  // Never pruned: a failed posting can be re-queued at any time, and this list is what
  // stops it being applied twice. ~40 bytes per checkout.
  const movement_ids = [...(prev?.movement_ids ?? []), m.id];
  let serials = prev?.serials ?? [];
  if (m.serial) {
    serials = m.kind === 'checkin' ? serials.filter((s) => s !== m.serial) : [...new Set([...serials, m.serial])];
  }
  return { movement_ids, last_movement_at: m.createdAt, ...(serials.length ? { serials } : {}) };
}

export function roomQuantity(line: JetbuiltProjectItem): number {
  return line.room?.quantity != null ? Number(line.room.quantity) : 1;
}

export function multiRoomError(where: string, qty: number) {
  return new BillingConfigError(
    `Jetbuilt ${where} has quantity ${qty}, so per-room quantities would be multiplied. ` +
    'Move the stock-pull line to a room with quantity 1, or set JETBUILT_CHECKOUT_ROOM to one.',
  );
}

/** Metadata for a freshly created line that landed in a multi-quantity room: zeroed and un-applied. */
export function neutralisedCreate(line: JetbuiltProjectItem, movementId: string): UpdateProjectItemInput {
  const meta = readInventoryMeta(line);
  return {
    quantity_per_room: 0,
    metadata: {
      ...(line.metadata ?? {}),
      ...(meta ? { [METADATA_KEY]: { ...meta, movement_ids: meta.movement_ids.filter((id) => id !== movementId) } } : {}),
    },
  };
}

function round4(n: number) { return Math.round(n * 10_000) / 10_000; }
