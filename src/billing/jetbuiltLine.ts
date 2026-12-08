/**
 * Pure decision logic: given a checkout (or return) and the matching Jetbuilt line,
 * decide what to send. No I/O here so it is easy to test.
 *
 * Billing model (GUESS, to confirm with the team): every internal item billed to a
 * Jetbuilt project gets ONE line in that project, tagged in `metadata.inventory`.
 * Checkouts add to that line's quantity; returns subtract (never below 0).
 * Lines the designer put on the proposal are left alone.
 */
import type {
  CreateProjectItemInput, JetbuiltProjectItem, UpdateProjectItemInput,
} from '../integrations/jetbuilt/projectItems.js';

export const METADATA_KEY = 'inventory';
const MAX_TRACKED_MOVEMENTS = 200;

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
  manufacturer: string | null;
  model: string | null;
  unitPrice: number | null;
}

export interface LinePlacement {
  roomName?: string;
  systemName?: string;
}

export interface InventoryMetadata {
  item_id: string;
  sku: string;
  pulled_from_stock: true;
  movement_ids: string[];
  serials?: string[];
  last_movement_at?: string;
}

export type LinePlan =
  | { action: 'noop'; reason: string; lineId: number }
  | { action: 'create'; body: CreateProjectItemInput }
  | { action: 'update'; lineId: number; body: UpdateProjectItemInput };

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
  return meta && typeof meta === 'object' && typeof meta.item_id === 'string' ? meta : null;
}

/** Find our line for this item among a project's lines (by the metadata tag we write). */
export function findOurLine(lines: JetbuiltProjectItem[], itemId: string, preferredId?: number | null) {
  if (preferredId != null) {
    const byId = lines.find((l) => l.id === preferredId);
    if (byId) return byId;
  }
  return lines.find((l) => readInventoryMeta(l)?.item_id === itemId) ?? null;
}

export function planLine(
  item: BillableItem, movement: BillableMovement, existing: JetbuiltProjectItem | null,
  placement: LinePlacement = {},
): LinePlan {
  const delta = signedQty(movement);

  if (existing) {
    const meta = readInventoryMeta(existing);
    if (meta?.movement_ids?.includes(movement.id)) {
      return { action: 'noop', reason: 'movement already applied to this line', lineId: existing.id };
    }
    const roomQty = existing.room?.quantity != null ? Number(existing.room.quantity) : 1;
    if (roomQty !== 1) {
      throw new BillingConfigError(
        `Jetbuilt line ${existing.id} is in room "${existing.room?.name}" with quantity ${roomQty}; ` +
        'per-room quantities would be multiplied. Move the line to a room with quantity 1.',
      );
    }
    const current = Number(existing.quantity_per_room ?? existing.quantity ?? 0);
    const next = Math.max(0, round4(current + delta));
    return {
      action: 'update',
      lineId: existing.id,
      body: {
        quantity_per_room: next,
        metadata: { ...(existing.metadata ?? {}), [METADATA_KEY]: nextMeta(item, movement, meta) },
      },
    };
  }

  if (delta <= 0) {
    throw new BillingConfigError(
      `Return of ${item.sku} has no Jetbuilt line to subtract from in this project`,
    );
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
    metadata: { [METADATA_KEY]: nextMeta(item, movement, null) },
  };
  if (item.unitPrice != null) body.price = item.unitPrice;
  if (placement.roomName) body.room_name = placement.roomName;
  if (placement.systemName) body.system_name = placement.systemName;
  return { action: 'create', body };
}

function nextMeta(item: BillableItem, m: BillableMovement, prev: InventoryMetadata | null): InventoryMetadata {
  const ids = [...(prev?.movement_ids ?? []), m.id].slice(-MAX_TRACKED_MOVEMENTS);
  let serials = prev?.serials ?? [];
  if (m.serial) {
    serials = m.kind === 'checkin' ? serials.filter((s) => s !== m.serial) : [...new Set([...serials, m.serial])];
  }
  const meta: InventoryMetadata = {
    item_id: item.id, sku: item.sku, pulled_from_stock: true, movement_ids: ids, last_movement_at: m.createdAt,
  };
  if (serials.length) meta.serials = serials;
  return meta;
}

function round4(n: number) { return Math.round(n * 10_000) / 10_000; }
