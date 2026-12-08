/**
 * Worker tests against a real Postgres and a fake Jetbuilt.
 * Needs TEST_DATABASE_URL (a throwaway database: the public schema is dropped and rebuilt).
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import pg from 'pg';
import { JetbuiltHttp, type JetbuiltCallRecord } from '../src/integrations/jetbuilt/http.js';
import { MAX_ATTEMPTS, processNextJetbuiltPosting, runJetbuiltBillingOnce } from '../src/workers/jetbuiltBilling.js';
import { FakeJetbuilt } from './helpers/fakeJetbuilt.js';

const url = process.env.TEST_DATABASE_URL;

describe('Jetbuilt billing worker', { skip: !url && 'TEST_DATABASE_URL not set' }, () => {
  let pool: pg.Pool;
  let fake: FakeJetbuilt;
  let http: JetbuiltHttp;
  let apiCalls: JetbuiltCallRecord[];
  let ids: { item: string; loc: string; project: string };

  before(async () => {
    pool = new pg.Pool({ connectionString: url });
    await pool.query('DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;');
    const dir = join(import.meta.dirname, '..', 'db', 'migrations');
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      await pool.query(readFileSync(join(dir, f), 'utf8'));
    }
  });
  after(async () => { await pool.end(); });

  beforeEach(async () => {
    await pool.query('TRUNCATE audit_log, bill_postings, external_mappings, movements, serials, items, locations, external_projects CASCADE');
    fake = new FakeJetbuilt();
    apiCalls = [];
    http = new JetbuiltHttp({
      apiKey: 'test-key', baseUrl: fake.base, fetch: fake.fetch, sleep: async () => undefined, maxRetries: 0,
      audit: async (r) => {
        apiCalls.push(r);
        await pool.query(
          `INSERT INTO audit_log (actor, action, entity_type, entity_id, detail) VALUES ('system:jetbuilt','jetbuilt.api_call',$1,$2,$3)`,
          [r.context?.entityType ?? null, r.context?.entityId ?? null, JSON.stringify(r)],
        );
      },
    });
    const item = await pool.query(
      `INSERT INTO items (sku, name, manufacturer, model, unit_price) VALUES ('CBL-100','Cat6 cable','Belden','1583A',42.50) RETURNING id`);
    const loc = await pool.query(`INSERT INTO locations (name) VALUES ('Main warehouse') RETURNING id`);
    const project = await pool.query(
      `INSERT INTO external_projects (source, external_id, number, name) VALUES ('jetbuilt','9001','P-9001','Library AV') RETURNING id`);
    ids = { item: item.rows[0].id, loc: loc.rows[0].id, project: project.rows[0].id };
  });

  async function checkout(qty: number, kind = 'checkout', projectId = ids.project) {
    const m = await pool.query(
      `INSERT INTO movements (kind, item_id, qty, from_location_id, project_id, actor) VALUES ($1,$2,$3,$4,$5,'cody') RETURNING id`,
      [kind, ids.item, qty, ids.loc, projectId]);
    const p = await pool.query(
      `INSERT INTO bill_postings (movement_id, project_id, system) VALUES ($1,$2,'jetbuilt') RETURNING id`,
      [m.rows[0].id, projectId]);
    return { movementId: m.rows[0].id as string, postingId: p.rows[0].id as string };
  }
  const deps = () => ({ pool, http, placement: { roomName: 'Stock pulls' } });
  const posting = async (id: string) => (await pool.query('SELECT * FROM bill_postings WHERE id=$1', [id])).rows[0];

  test('first checkout creates a Jetbuilt line; second updates it', async () => {
    const a = await checkout(3);
    const b = await checkout(2);
    const out = await runJetbuiltBillingOnce(deps());
    assert.deepEqual(out.map((o) => o.status), ['sent', 'sent']);
    assert.deepEqual(out.map((o) => (o as any).action), ['create', 'update']);

    const lines = fake.lines('9001');
    assert.equal(lines.length, 1);
    assert.equal(lines[0].quantity_per_room, '5.0');
    assert.equal(lines[0].price, '42.5');
    assert.deepEqual((lines[0].metadata as any).inventory.movement_ids, [a.movementId, b.movementId]);

    assert.equal((await posting(a.postingId)).external_ref, String(lines[0].id));
    const map = await pool.query(`SELECT entity_type FROM external_mappings ORDER BY entity_type`);
    assert.deepEqual(map.rows.map((r) => r.entity_type), ['item', 'movement', 'movement']);

    const audit = await pool.query(`SELECT action FROM audit_log ORDER BY id`);
    const actions = audit.rows.map((r) => r.action);
    assert.equal(actions.filter((a) => a === 'jetbuilt.api_call').length, 4); // list+create, list+patch
    assert.equal(actions.filter((a) => a === 'bill_posting.sent').length, 2);
  });

  test('does not touch lines the designer already put on the project', async () => {
    fake.addLine('9001', { manufacturer_name: 'Belden', model: '1583A', quantity_per_room: '50.0' });
    await checkout(3);
    await runJetbuiltBillingOnce(deps());
    const lines = fake.lines('9001');
    assert.equal(lines.length, 2);
    assert.equal(lines[0].quantity_per_room, '50.0');
  });

  test('retry after a crash does not double-bill', async () => {
    const a = await checkout(3);
    await runJetbuiltBillingOnce(deps());
    // Simulate: Jetbuilt write succeeded but our commit was lost.
    await pool.query(`UPDATE bill_postings SET status='pending' WHERE id=$1`, [a.postingId]);
    await pool.query(`DELETE FROM external_mappings`);
    const [out] = await runJetbuiltBillingOnce(deps());
    assert.equal((out as any).action, 'noop');
    assert.equal(fake.lines('9001')[0].quantity_per_room, '3.0');
  });

  test('write access disabled fails the posting with a clear reason', async () => {
    fake.writeAccess = false;
    const a = await checkout(1);
    const [out] = await runJetbuiltBillingOnce(deps());
    assert.equal(out.status, 'failed');
    const p = await posting(a.postingId);
    assert.match(p.last_error, /write access/);
    const fail = await pool.query(`SELECT detail FROM audit_log WHERE action='bill_posting.failed'`);
    assert.equal(fail.rows.length, 1);
    assert.equal(apiCalls.at(-1)?.status, 403);
  });

  test('locked project fails without retry', async () => {
    fake.lockedProjects.add('9001');
    await checkout(1);
    const [out] = await runJetbuiltBillingOnce(deps());
    assert.equal(out.status, 'failed');
    assert.match((out as any).error, /locked/);
  });

  test('Jetbuilt outage reschedules, then gives up after MAX_ATTEMPTS', async () => {
    const a = await checkout(1);
    fake.failNext = [503];
    const [out] = await runJetbuiltBillingOnce(deps());
    assert.equal(out.status, 'pending');
    let p = await posting(a.postingId);
    assert.equal(p.attempts, 1);
    assert.ok(new Date(p.next_attempt_at) > new Date());
    assert.equal(await processNextJetbuiltPosting(deps()), null); // not due yet

    await pool.query(`UPDATE bill_postings SET attempts=$2, next_attempt_at=now() WHERE id=$1`, [a.postingId, MAX_ATTEMPTS - 1]);
    fake.failNext = [503];
    const [last] = await runJetbuiltBillingOnce(deps());
    assert.equal(last.status, 'failed');
  });

  test('item without manufacturer/model fails as config error, no write attempted', async () => {
    await pool.query(`UPDATE items SET model=NULL`);
    await checkout(1);
    const [out] = await runJetbuiltBillingOnce(deps());
    assert.equal(out.status, 'failed');
    assert.ok(!fake.calls.some((c) => c.method !== 'GET'));
  });

  test('rentalworks projects are rejected', async () => {
    const rw = await pool.query(`INSERT INTO external_projects (source, external_id) VALUES ('rentalworks','R1') RETURNING id`);
    await checkout(1, 'checkout', rw.rows[0].id);
    const [out] = await runJetbuiltBillingOnce(deps());
    assert.equal(out.status, 'failed');
    assert.equal(fake.calls.length, 0);
  });

  test('a return subtracts from the line', async () => {
    await checkout(5);
    await checkout(2, 'checkin');
    await runJetbuiltBillingOnce(deps());
    assert.equal(fake.lines('9001')[0].quantity_per_room, '3.0');
  });
});
