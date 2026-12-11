// Jetbuilt billing through the real outbox loop, against Postgres and a fake Jetbuilt.
// DATABASE_URL must point at a disposable database (same as test/movements.test.ts).
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { migrate } from '../src/db/migrate.js';
import { pool, query } from '../src/db/pool.js';
import { createJetbuiltBillingHandler } from '../src/integrations/jetbuilt/billing.js';
import { JetbuiltHttp, type JetbuiltCallRecord } from '../src/integrations/jetbuilt/http.js';
import { MAX_POSTING_ATTEMPTS } from '../src/integrations/types.js';
import { processOne } from '../src/workers/billingOutbox.js';
import { FakeJetbuilt } from './helpers/fakeJetbuilt.js';

process.env.NODE_ENV = 'test';
const run = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
let n = 0;
let fake: FakeJetbuilt;
let apiCalls: JetbuiltCallRecord[];
let ids: { item: string; loc: string; project: string; projectExt: string };

const handler = createJetbuiltBillingHandler({
  enabled: () => true,
  placement: () => ({ roomName: 'Stock pulls' }),
  http: () => new JetbuiltHttp({
    apiKey: 'test-key', baseUrl: fake.base, fetch: fake.fetch, sleep: async () => undefined, maxRetries: 0,
    audit: async (r) => {
      apiCalls.push(r);
      await query(`INSERT INTO audit_log (actor, action, entity_type, entity_id, detail) VALUES ('system:jetbuilt','jetbuilt.api_call',$1,$2,$3)`,
        [r.context?.entityType ?? null, r.context?.entityId ?? null, JSON.stringify(r)]);
    },
  }),
});

before(async () => { await migrate(() => {}); });
after(async () => { await pool.end(); });

beforeEach(async () => {
  n++;
  fake = new FakeJetbuilt();
  apiCalls = [];
  const [item] = await query(
    `INSERT INTO items (sku, name, manufacturer, model, unit_price) VALUES ($1,'Cat6 cable','Belden','1583A',42.50) RETURNING id`,
    [`JB-CBL-${run}-${n}`]);
  const [loc] = await query(`INSERT INTO locations (code, name) VALUES ($1,'JB test WH') RETURNING id`, [`JBWH-${run}-${n}`]);
  const projectExt = `jbb-${run}-${n}`;
  const [project] = await query(
    `INSERT INTO external_projects (source, external_id, name) VALUES ('jetbuilt',$1,'Library AV') RETURNING id`, [projectExt]);
  ids = { item: item.id, loc: loc.id, project: project.id, projectExt };
});

async function queue(qty: number, kind: 'checkout' | 'checkin' = 'checkout', projectId = ids.project) {
  const loc = kind === 'checkout' ? { from: ids.loc, to: null } : { from: null, to: ids.loc };
  const [m] = await query(
    `INSERT INTO movements (kind, item_id, quantity, from_location_id, to_location_id, project_id, performed_by)
     VALUES ($1,$2,$3,$4,$5,$6,'cody') RETURNING id`, [kind, ids.item, qty, loc.from, loc.to, projectId]);
  const [system] = await query(`SELECT source FROM external_projects WHERE id = $1`, [projectId]);
  const [p] = await query(
    `INSERT INTO bill_postings (movement_id, project_id, system) VALUES ($1,$2,$3) RETURNING id`, [m.id, projectId, system.source]);
  return { movementId: m.id as string, postingId: p.id as string };
}
const send = (postingId: string) => processOne(handler, postingId);
const posting = async (id: string) => (await query('SELECT * FROM bill_postings WHERE id = $1', [id]))[0];
const lines = () => fake.lines(ids.projectExt);

test('first checkout creates a Jetbuilt line; the next one raises its quantity', async () => {
  const a = await queue(3);
  const b = await queue(2);
  assert.equal(await send(a.postingId), true);
  assert.equal(await send(b.postingId), true);

  assert.equal(lines().length, 1);
  const [line] = lines();
  assert.equal(line.quantity_per_room, '5.0');
  assert.equal(line.price, '42.5');
  assert.equal(line.manufacturer_name, 'Belden');
  assert.deepEqual((line.metadata as any).inventory.movement_ids, [a.movementId, b.movementId]);
  assert.equal(fake.calls.find((c) => c.method === 'POST')?.body && (fake.calls.find((c) => c.method === 'POST')!.body as any).room_name, 'Stock pulls');

  for (const id of [a.postingId, b.postingId]) {
    const p = await posting(id);
    assert.equal(p.status, 'sent');
    assert.equal(p.external_ref, String(line.id));
  }
  const actions = (await query(
    `SELECT action FROM audit_log WHERE entity_id = ANY($1::text[]) ORDER BY id`,
    [[a.postingId, b.postingId, a.movementId, b.movementId]])).map((r) => r.action);
  assert.equal(actions.filter((x) => x === 'jetbuilt.api_call').length, 4); // list+create, list+patch
  assert.ok(actions.includes('jetbuilt.project_item.created'));
  assert.ok(actions.includes('jetbuilt.project_item.updated'));
  assert.equal(actions.filter((x) => x === 'jetbuilt.bill.sent').length, 2);
});

test('lines the designer added are left alone', async () => {
  fake.addLine(ids.projectExt, { manufacturer_name: 'Belden', model: '1583A', quantity_per_room: '50.0' });
  const a = await queue(3);
  await send(a.postingId);
  assert.equal(lines().length, 2);
  assert.equal(lines()[0].quantity_per_room, '50.0');
  assert.equal(lines()[1].quantity_per_room, '3.0');
});

test('retrying after a lost commit does not bill twice', async () => {
  const a = await queue(3);
  await send(a.postingId);
  // Jetbuilt was updated but we "lost" our bookkeeping.
  await query(`UPDATE bill_postings SET status = 'pending', external_ref = NULL WHERE id = $1`, [a.postingId]);
  await send(a.postingId);
  assert.equal(lines().length, 1);
  assert.equal(lines()[0].quantity_per_room, '3.0');
  assert.equal((await posting(a.postingId)).status, 'sent');
});

test('write access off: fails once, with a clear reason, and is not retried', async () => {
  fake.writeAccess = false;
  const a = await queue(1);
  await send(a.postingId);
  const p = await posting(a.postingId);
  assert.equal(p.status, 'failed');
  assert.match(p.last_error, /write access/);
  assert.equal(p.attempts, MAX_POSTING_ATTEMPTS);
  assert.equal(apiCalls.at(-1)?.status, 403);
  await query(`UPDATE bill_postings SET next_attempt_at = now() WHERE id = $1`, [a.postingId]);
  assert.equal(await send(a.postingId), false); // out of attempts: needs review
});

test('locked project fails without retry', async () => {
  fake.lockedProjects.add(ids.projectExt);
  const a = await queue(1);
  await send(a.postingId);
  const p = await posting(a.postingId);
  assert.match(p.last_error, /locked/);
  assert.equal(p.attempts, MAX_POSTING_ATTEMPTS);
});

test('Jetbuilt outage is retried later', async () => {
  const a = await queue(1);
  fake.failNext = [503];
  await send(a.postingId);
  let p = await posting(a.postingId);
  assert.equal(p.status, 'failed');
  assert.equal(p.attempts, 1);
  assert.ok(new Date(p.next_attempt_at) > new Date());

  await query(`UPDATE bill_postings SET next_attempt_at = now() WHERE id = $1`, [a.postingId]);
  await send(a.postingId);
  p = await posting(a.postingId);
  assert.equal(p.status, 'sent');
  assert.equal(lines()[0].quantity_per_room, '1.0');
});

test('item without a model fails as a setup problem, nothing written to Jetbuilt', async () => {
  await query(`UPDATE items SET model = NULL WHERE id = $1`, [ids.item]);
  const a = await queue(1);
  await send(a.postingId);
  const p = await posting(a.postingId);
  assert.match(p.last_error, /manufacturer\/model/);
  assert.equal(p.attempts, MAX_POSTING_ATTEMPTS);
  assert.ok(!fake.calls.some((c) => c.method !== 'GET'));
});

test('a queued return subtracts from the line', async () => {
  await send((await queue(5)).postingId);
  await send((await queue(2, 'checkin')).postingId);
  assert.equal(lines()[0].quantity_per_room, '3.0');
});

test('review queue lists stuck postings and retry puts them back', async () => {
  const { buildApp } = await import('../src/app.js');
  const app = await buildApp();
  try {
    fake.writeAccess = false;
    const a = await queue(1);
    await send(a.postingId);
    let res = await app.inject({ method: 'GET', url: '/api/billing/jetbuilt/postings?limit=500' });
    assert.ok(res.json().postings.some((p: any) => p.id === a.postingId));

    res = await app.inject({ method: 'POST', url: `/api/billing/jetbuilt/postings/${a.postingId}/retry`, headers: { 'x-user': 'cody' } });
    assert.equal(res.statusCode, 200);
    fake.writeAccess = true;
    await send(a.postingId);
    assert.equal((await posting(a.postingId)).status, 'sent');
  } finally {
    await app.close();
  }
});

test('serialized gear marks the quoted line; extras beyond the quote get their own billed line', async () => {
  const [amp] = await query(
    `INSERT INTO items (sku, name, manufacturer, model, tracking, unit_price) VALUES ($1,'Amp','Crown','DCi 4|600','serialized',1999) RETURNING id`,
    [`JB-AMP-${run}-${n}`]);
  const quoted = fake.addLine(ids.projectExt, { manufacturer_name: 'Crown', model: 'DCi 4|600', quantity: '2.0', quantity_per_room: '2.0', kind: 'physical' });
  const out: string[] = [];
  for (const sn of ['S1', 'S2', 'S3']) {
    const [s] = await query(`INSERT INTO serials (item_id, serial_number) VALUES ($1,$2) RETURNING id`, [amp.id, sn]);
    const [m] = await query(
      `INSERT INTO movements (kind, item_id, serial_id, quantity, from_location_id, project_id, performed_by)
       VALUES ('checkout',$1,$2,1,$3,$4,'cody') RETURNING id`, [amp.id, s.id, ids.loc, ids.project]);
    const [p] = await query(`INSERT INTO bill_postings (movement_id, project_id, system) VALUES ($1,$2,'jetbuilt') RETURNING id`, [m.id, ids.project]);
    await send(p.id);
    out.push((await posting(p.id)).external_ref);
  }
  const all = lines();
  assert.equal(all.length, 2);
  const q = all.find((l) => l.id === quoted.id)!;
  assert.equal(q.quantity_per_room, '2.0'); // quote unchanged
  assert.equal((q.metadata as any).inventory.pulled_quantity, 2);
  assert.deepEqual((q.metadata as any).inventory.serials, ['S1', 'S2']);
  const extra = all.find((l) => l.id !== quoted.id)!;
  assert.equal(extra.quantity_per_room, '1.0');
  assert.equal(extra.price, '1999');
  assert.deepEqual((extra.metadata as any).inventory.serials, ['S3']);
  assert.deepEqual(out, [String(quoted.id), String(quoted.id), String(extra.id)]);
});

test('a new line that lands in a multi-quantity room is zeroed and held for review', async () => {
  fake.defaultRoom = { id: 7, name: 'Classroom', quantity: '4.0' };
  const a = await queue(3);
  await send(a.postingId);
  const p = await posting(a.postingId);
  assert.equal(p.status, 'failed');
  assert.match(p.last_error, /quantity 4/);
  assert.equal(p.attempts, MAX_POSTING_ATTEMPTS);
  const [line] = lines();
  assert.equal(line.quantity_per_room, '0.0');
  assert.deepEqual((line.metadata as any).inventory.movement_ids, []);

  // Someone moves the line to a quantity-1 room, then retries: billed once.
  line.room = { id: 1, name: 'Room 1', quantity: '1.0' };
  await query(`UPDATE bill_postings SET status = 'pending', attempts = 0, next_attempt_at = now() WHERE id = $1`, [a.postingId]);
  await send(a.postingId);
  assert.equal((await posting(a.postingId)).status, 'sent');
  assert.equal(lines().length, 1);
  assert.equal(lines()[0].quantity_per_room, '3.0');
});
