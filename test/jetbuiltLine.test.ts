import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BillingConfigError, findOurLine, planLine, type BillableItem, type BillableMovement } from '../src/billing/jetbuiltLine.js';
import type { JetbuiltProjectItem } from '../src/integrations/jetbuilt/projectItems.js';

const item: BillableItem = { id: 'item-1', sku: 'CBL-100', name: 'Cat6 cable 100ft', manufacturer: 'Belden', model: '1583A', unitPrice: 42.5 };
const mv = (over: Partial<BillableMovement> = {}): BillableMovement => ({
  id: 'mv-1', kind: 'checkout', qty: 3, createdAt: '2026-12-08T00:00:00.000Z', actor: 'cody', fromLocationName: 'Main', serial: null, ...over,
});
const line = (over: Partial<JetbuiltProjectItem> = {}): JetbuiltProjectItem => ({
  id: 10, manufacturer_name: 'Belden', model: '1583A', quantity: '3.0', quantity_per_room: '3.0',
  room: { id: 1, name: 'Room 1', quantity: '1.0' },
  metadata: { inventory: { item_id: 'item-1', sku: 'CBL-100', pulled_from_stock: true, movement_ids: ['mv-0'] } }, ...over,
});

test('first checkout creates a tagged line with price and placement', () => {
  const plan = planLine(item, mv(), null, { roomName: 'Stock', systemName: 'Materials' });
  assert.equal(plan.action, 'create');
  if (plan.action !== 'create') return;
  assert.equal(plan.body.manufacturer_name, 'Belden');
  assert.equal(plan.body.quantity_per_room, 3);
  assert.equal(plan.body.price, 42.5);
  assert.equal(plan.body.room_name, 'Stock');
  assert.deepEqual((plan.body.metadata as any).inventory.movement_ids, ['mv-1']);
});

test('next checkout adds to the existing line and keeps other metadata', () => {
  const existing = line({ metadata: { other_integration: { x: 1 }, inventory: { item_id: 'item-1', sku: 'CBL-100', pulled_from_stock: true, movement_ids: ['mv-0'] } } });
  const plan = planLine(item, mv({ qty: 2 }), existing);
  assert.equal(plan.action, 'update');
  if (plan.action !== 'update') return;
  assert.equal(plan.body.quantity_per_room, 5);
  assert.deepEqual((plan.body.metadata as any).other_integration, { x: 1 });
  assert.deepEqual((plan.body.metadata as any).inventory.movement_ids, ['mv-0', 'mv-1']);
});

test('a movement already on the line is a no-op (idempotent retry)', () => {
  const plan = planLine(item, mv({ id: 'mv-0' }), line());
  assert.equal(plan.action, 'noop');
});

test('a return subtracts, never below zero', () => {
  const plan = planLine(item, mv({ kind: 'checkin', qty: 10 }), line());
  assert.equal(plan.action, 'update');
  if (plan.action === 'update') assert.equal(plan.body.quantity_per_room, 0);
});

test('serials are tracked on checkout and removed on return', () => {
  const p1 = planLine(item, mv({ serial: 'SN1' }), line());
  assert.deepEqual((p1 as any).body.metadata.inventory.serials, ['SN1']);
  const withSerial = line({ metadata: { inventory: { item_id: 'item-1', sku: 'CBL-100', pulled_from_stock: true, movement_ids: ['mv-1'], serials: ['SN1'] } } });
  const p2 = planLine(item, mv({ id: 'mv-2', kind: 'checkin', qty: 1, serial: 'SN1' }), withSerial);
  assert.equal((p2 as any).body.metadata.inventory.serials, undefined);
});

test('missing manufacturer/model is a config error', () => {
  assert.throws(() => planLine({ ...item, model: null }, mv(), null), BillingConfigError);
});

test('return with no line is a config error', () => {
  assert.throws(() => planLine(item, mv({ kind: 'checkin' }), null), BillingConfigError);
});

test('line in a multi-quantity room is refused', () => {
  assert.throws(() => planLine(item, mv(), line({ room: { id: 1, name: 'Classroom', quantity: '4.0' } })), /quantity 4/);
});

test('findOurLine prefers the mapped id, then the metadata tag, and ignores designer lines', () => {
  const designer = line({ id: 1, metadata: null });
  const ours = line({ id: 2 });
  assert.equal(findOurLine([designer, ours], 'item-1')?.id, 2);
  assert.equal(findOurLine([designer, ours], 'item-1', 1)?.id, 1);
  assert.equal(findOurLine([designer], 'item-1'), null);
});
