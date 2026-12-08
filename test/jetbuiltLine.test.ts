import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BillingConfigError, findStockPullLine, planLine, type BillableItem, type BillableMovement } from '../src/billing/jetbuiltLine.js';
import type { JetbuiltProjectItem } from '../src/integrations/jetbuilt/projectItems.js';

const cable: BillableItem = { id: 'item-1', sku: 'CBL-100', name: 'Cat6 cable 100ft', tracking: 'bulk', manufacturer: 'Belden', model: '1583A', unitPrice: 42.5 };
const amp: BillableItem = { id: 'item-2', sku: 'AMP-1', name: 'Amp', tracking: 'serialized', manufacturer: 'Crown', model: 'DCi 4|600', unitPrice: 1999 };
const mv = (over: Partial<BillableMovement> = {}): BillableMovement => ({
  id: 'mv-1', kind: 'checkout', qty: 3, createdAt: '2026-12-08T00:00:00.000Z', actor: 'cody', fromLocationName: 'Main', serial: null, ...over,
});
const room = { id: 1, name: 'Room 1', quantity: '1.0' };
const pullLine = (over: Partial<JetbuiltProjectItem> = {}): JetbuiltProjectItem => ({
  id: 10, manufacturer_name: 'Belden', model: '1583A', quantity: '3.0', quantity_per_room: '3.0', room,
  metadata: { inventory: { role: 'stock_pull', item_id: 'item-1', sku: 'CBL-100', pulled_from_stock: true, movement_ids: ['mv-0'] } }, ...over,
});
const designedAmp = (over: Partial<JetbuiltProjectItem> = {}): JetbuiltProjectItem => ({
  id: 20, manufacturer_name: 'crown ', model: 'DCi 4|600', quantity: '2.0', quantity_per_room: '2.0', room, kind: 'physical', metadata: null, ...over,
});
const meta = (plan: any) => plan.body.metadata.inventory;

// ---- misc / bulk items: separate billed stock-pull line ----

test('bulk: first checkout creates a stock-pull line with price and placement', () => {
  const plan = planLine(cable, mv(), [], { placement: { roomName: 'Stock', systemName: 'Materials' } });
  assert.equal(plan.action, 'create');
  if (plan.action !== 'create') return;
  assert.equal(plan.body.manufacturer_name, 'Belden');
  assert.equal(plan.body.quantity_per_room, 3);
  assert.equal(plan.body.price, 42.5);
  assert.equal(plan.body.room_name, 'Stock');
  assert.equal(meta(plan).role, 'stock_pull');
  assert.deepEqual(meta(plan).movement_ids, ['mv-1']);
});

test('bulk: next checkout raises the stock-pull line and keeps other metadata', () => {
  const existing = pullLine({ metadata: { other: { x: 1 }, inventory: { role: 'stock_pull', item_id: 'item-1', sku: 'CBL-100', pulled_from_stock: true, movement_ids: ['mv-0'] } } });
  const plan = planLine(cable, mv({ qty: 2 }), [existing]);
  assert.equal(plan.action, 'update');
  if (plan.action !== 'update') return;
  assert.equal(plan.target, 'stock_pull');
  assert.equal(plan.body.quantity_per_room, 5);
  assert.deepEqual((plan.body.metadata as any).other, { x: 1 });
  assert.deepEqual(meta(plan).movement_ids, ['mv-0', 'mv-1']);
});

test('bulk: a quoted line with the same model is not touched', () => {
  const quoted = { ...pullLine({ id: 1, metadata: null, quantity_per_room: '50.0' }) };
  const plan = planLine(cable, mv(), [quoted]);
  assert.equal(plan.action, 'create');
});

test('bulk: a return subtracts, never below zero', () => {
  const plan = planLine(cable, mv({ kind: 'checkin', qty: 10 }), [pullLine()]);
  assert.equal((plan as any).body.quantity_per_room, 0);
});

// ---- serialized gear: mark the designed line ----

test('serialized: checkout marks the matching designed line, quantity unchanged', () => {
  const plan = planLine(amp, mv({ qty: 1, serial: 'SN1' }), [designedAmp()]);
  assert.equal(plan.action, 'update');
  if (plan.action !== 'update') return;
  assert.equal(plan.target, 'designed');
  assert.equal(plan.lineId, 20);
  assert.equal(plan.body.quantity_per_room, undefined);
  assert.equal(meta(plan).role, 'designed');
  assert.equal(meta(plan).pulled_quantity, 1);
  assert.deepEqual(meta(plan).serials, ['SN1']);
});

test('serialized: beyond the designed quantity goes on a stock-pull line', () => {
  const full = designedAmp({ metadata: { inventory: { role: 'designed', pulled_from_stock: true, pulled_quantity: 2, item_ids: ['item-2'], movement_ids: ['a', 'b'], serials: ['S1', 'S2'] } } });
  const plan = planLine(amp, mv({ id: 'c', qty: 1, serial: 'S3' }), [full]);
  assert.equal(plan.action, 'create');
  assert.deepEqual(meta(plan).serials, ['S3']);
});

test('serialized: fills a second designed line when the first is full', () => {
  const full = designedAmp({ metadata: { inventory: { role: 'designed', pulled_from_stock: true, pulled_quantity: 2, item_ids: ['item-2'], movement_ids: ['a', 'b'] } } });
  const other = designedAmp({ id: 21, quantity: '4.0' });
  const plan = planLine(amp, mv({ id: 'c', qty: 1, serial: 'S3' }), [full, other]);
  assert.equal((plan as any).lineId, 21);
});

test('serialized: not on the quote goes on a stock-pull line', () => {
  const plan = planLine(amp, mv({ qty: 1, serial: 'SN1' }), [pullLine({ id: 5 })]);
  assert.equal(plan.action, 'create');
});

test('serialized: return of a serial un-marks the designed line', () => {
  const marked = designedAmp({ metadata: { inventory: { role: 'designed', pulled_from_stock: true, pulled_quantity: 2, item_ids: ['item-2'], movement_ids: ['a', 'b'], serials: ['S1', 'S2'] } } });
  const plan = planLine(amp, mv({ id: 'r', kind: 'checkin', qty: 1, serial: 'S1' }), [marked]);
  assert.equal((plan as any).target, 'designed');
  assert.equal(meta(plan).pulled_quantity, 1);
  assert.deepEqual(meta(plan).serials, ['S2']);
});

test('serialized: return of an overflow serial subtracts from the stock-pull line', () => {
  const marked = designedAmp({ metadata: { inventory: { role: 'designed', pulled_from_stock: true, pulled_quantity: 2, item_ids: ['item-2'], movement_ids: ['a', 'b'], serials: ['S1', 'S2'] } } });
  const overflow = pullLine({ id: 30, manufacturer_name: 'Crown', model: 'DCi 4|600', quantity_per_room: '1.0',
    metadata: { inventory: { role: 'stock_pull', item_id: 'item-2', sku: 'AMP-1', pulled_from_stock: true, movement_ids: ['c'], serials: ['S3'] } } });
  const plan = planLine(amp, mv({ id: 'r', kind: 'checkin', qty: 1, serial: 'S3' }), [marked, overflow]);
  assert.equal((plan as any).lineId, 30);
  assert.equal((plan as any).body.quantity_per_room, 0);
});

// ---- shared ----

test('a movement already on any line is a no-op (idempotent retry)', () => {
  assert.equal(planLine(cable, mv({ id: 'mv-0' }), [pullLine()]).action, 'noop');
  const marked = designedAmp({ metadata: { inventory: { role: 'designed', pulled_from_stock: true, pulled_quantity: 1, item_ids: ['item-2'], movement_ids: ['m'] } } });
  assert.equal(planLine(amp, mv({ id: 'm', qty: 1 }), [marked]).action, 'noop');
});

test('missing manufacturer/model is a config error', () => {
  assert.throws(() => planLine({ ...cable, model: null }, mv(), []), BillingConfigError);
});

test('return with no line is a config error', () => {
  assert.throws(() => planLine(cable, mv({ kind: 'checkin' }), []), BillingConfigError);
});

test('stock-pull line in a multi-quantity room is refused', () => {
  assert.throws(() => planLine(cable, mv(), [pullLine({ room: { id: 1, name: 'Classroom', quantity: '4.0' } })]), /quantity 4/);
});

test('findStockPullLine ignores designed lines even when they are the mapped id', () => {
  const designed = designedAmp({ id: 1, metadata: { inventory: { role: 'designed', pulled_from_stock: true, pulled_quantity: 1, item_ids: ['item-1'], movement_ids: ['x'] } } });
  const ours = pullLine({ id: 2 });
  assert.equal(findStockPullLine([designed, ours], 'item-1', 1)?.id, 2);
  assert.equal(findStockPullLine([designed], 'item-1'), null);
});

test('configured checkout room with quantity > 1 is refused before creating', () => {
  const inBigRoom = designedAmp({ room: { id: 9, name: 'Classroom', quantity: '4.0' } });
  assert.throws(() => planLine(cable, mv(), [inBigRoom], { placement: { roomName: 'classroom' } }), /quantity 4/);
});

test('movement ids are never pruned', () => {
  const ids = Array.from({ length: 500 }, (_, i) => `m${i}`);
  const big = pullLine({ metadata: { inventory: { role: 'stock_pull', item_id: 'item-1', sku: 'CBL-100', pulled_from_stock: true, movement_ids: ids } } });
  assert.equal(meta(planLine(cable, mv({ id: 'new' }), [big])).movement_ids.length, 501);
  assert.equal(planLine(cable, mv({ id: 'm0' }), [big]).action, 'noop');
});
