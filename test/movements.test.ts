// Integration tests against a real Postgres: DATABASE_URL must point at a disposable database.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { buildApp } from '../src/app.js';
import { migrate } from '../src/db/migrate.js';
import { pool, query } from '../src/db/pool.js';

process.env.NODE_ENV = 'test';
const run = Date.now().toString(36);
let app: Awaited<ReturnType<typeof buildApp>>;
const ids: Record<string, string> = {};

async function call(method: 'GET' | 'POST', url: string, payload?: unknown) {
  const res = await app.inject({ method, url, payload: payload as any, headers: { 'x-user': 'tester' } });
  return { status: res.statusCode, body: res.json() };
}

before(async () => {
  await migrate(() => {});
  app = await buildApp();
  ids.wh = (await call('POST', '/api/locations', { code: `WH-${run}`, name: 'Test WH' })).body.id;
  ids.truck = (await call('POST', '/api/locations', { code: `TR-${run}`, name: 'Test truck', kind: 'truck' })).body.id;
  ids.cable = (await call('POST', '/api/items', { sku: `CBL-${run}`, name: 'Cable', barcode: `B-${run}` })).body.id;
  ids.proj = (await call('POST', '/api/items', { sku: `PRJ-${run}`, name: 'Projector', tracking: 'serialized' })).body.id;
  ids.sn = (await call('POST', `/api/items/${ids.proj}/serials`, { serialNumber: `SN-${run}` })).body.id;
  const [jb] = await query(
    `INSERT INTO external_projects (source, external_id, name) VALUES ('jetbuilt', $1, 'JB test') RETURNING id`, [`jb-${run}`]);
  const [rw] = await query(
    `INSERT INTO external_projects (source, external_id, name) VALUES ('rentalworks', $1, 'RW test') RETURNING id`, [`rw-${run}`]);
  ids.jb = jb.id;
  ids.rw = rw.id;
});

after(async () => {
  await app.close();
  await pool.end();
});

const stockAt = async (item: string, loc: string) =>
  (await query('SELECT quantity FROM stock_levels WHERE item_id = $1 AND location_id = $2', [item, loc]))[0]?.quantity ?? 0;

test('receive, transfer and checkout bulk stock; checkout queues a Jetbuilt posting', async () => {
  let r = await call('POST', '/api/movements', { kind: 'receive', itemId: ids.cable, quantity: 10, toLocationId: ids.wh });
  assert.equal(r.status, 201);
  r = await call('POST', '/api/movements', { kind: 'transfer', itemId: ids.cable, quantity: 4, fromLocationId: ids.wh, toLocationId: ids.truck });
  assert.equal(r.status, 201);
  r = await call('POST', '/api/movements', { kind: 'checkout', itemId: ids.cable, quantity: 3, fromLocationId: ids.truck, projectId: ids.jb });
  assert.equal(r.status, 201);
  assert.equal(r.body.posting.system, 'jetbuilt');
  assert.equal(r.body.posting.status, 'pending');
  assert.equal(await stockAt(ids.cable, ids.wh), 6);
  assert.equal(await stockAt(ids.cable, ids.truck), 1);
  const audit = await query(`SELECT * FROM audit_log WHERE entity_id = $1`, [r.body.movement.id]);
  assert.equal(audit[0].action, 'movement.checkout');
});

test('cannot check out more than is on hand', async () => {
  const r = await call('POST', '/api/movements', { kind: 'checkout', itemId: ids.cable, quantity: 50, fromLocationId: ids.wh, projectId: ids.jb });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /on hand/);
});

test('serialized unit: receive, checkout to RentalWorks, check in', async () => {
  let r = await call('POST', '/api/movements', { kind: 'receive', itemId: ids.proj, serialId: ids.sn, toLocationId: ids.wh });
  assert.equal(r.status, 201);
  r = await call('POST', '/api/movements', { kind: 'checkout', itemId: ids.proj, serialId: ids.sn, fromLocationId: ids.wh, projectId: ids.rw });
  assert.equal(r.status, 201);
  assert.equal(r.body.posting.system, 'rentalworks');
  let [s] = await query('SELECT status, location_id, current_project_id FROM serials WHERE id = $1', [ids.sn]);
  assert.deepEqual(s, { status: 'checked_out', location_id: null, current_project_id: ids.rw });
  r = await call('POST', '/api/movements', { kind: 'checkout', itemId: ids.proj, serialId: ids.sn, fromLocationId: ids.wh, projectId: ids.rw });
  assert.equal(r.status, 400, 'cannot check out twice');
  r = await call('POST', '/api/movements', { kind: 'checkin', itemId: ids.proj, serialId: ids.sn, toLocationId: ids.wh, projectId: ids.rw });
  assert.equal(r.status, 201);
  [s] = await query('SELECT status, location_id FROM serials WHERE id = $1', [ids.sn]);
  assert.deepEqual(s, { status: 'in_stock', location_id: ids.wh });
});

test('a batch is all or nothing and shares a batch id', async () => {
  const before = await stockAt(ids.cable, ids.wh);
  let r = await call('POST', '/api/movements/batch', { lines: [
    { kind: 'checkout', itemId: ids.cable, quantity: 1, fromLocationId: ids.wh, projectId: ids.jb },
    { kind: 'checkout', itemId: ids.cable, quantity: 999, fromLocationId: ids.wh, projectId: ids.jb },
  ] });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /^line 2/);
  assert.equal(await stockAt(ids.cable, ids.wh), before);
  r = await call('POST', '/api/movements/batch', { lines: [
    { kind: 'checkout', itemId: ids.cable, quantity: 1, fromLocationId: ids.wh, projectId: ids.jb },
    { kind: 'checkout', itemId: ids.cable, quantity: 2, fromLocationId: ids.wh, projectId: ids.jb },
  ] });
  assert.equal(r.status, 201);
  const batch = r.body.results.map((x: any) => x.posting.batch_id);
  assert.equal(batch[0], r.body.batchId);
  assert.equal(batch[1], r.body.batchId);
});

test('lookup resolves barcodes, serials and location codes', async () => {
  assert.equal((await call('GET', `/api/lookup/B-${run}`)).body.type, 'item');
  assert.equal((await call('GET', `/api/lookup/SN-${run}`)).body.type, 'serial');
  assert.equal((await call('GET', `/api/lookup/WH-${run}`)).body.type, 'location');
  assert.equal((await call('GET', `/api/lookup/nope-${run}`)).status, 404);
});

test('audit log is append-only', async () => {
  await assert.rejects(query('DELETE FROM audit_log WHERE id = (SELECT max(id) FROM audit_log)'), /append-only/);
});
