// Jetbuilt project normalization (pure) + projectSync worker against a real
// Postgres. DATABASE_URL must point at a disposable database.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { migrate } from '../src/db/migrate.js';
import { pool, query } from '../src/db/pool.js';
import {
  fetchJetbuiltProjects,
  normalizeProject,
  parseBillableStages,
  type JetbuiltLister,
} from '../src/integrations/jetbuilt/projects.js';
import type { ProjectSource } from '../src/integrations/types.js';
import { syncSource } from '../src/workers/projectSync.js';

const fakeHttp = (pages: unknown[][] | Error): JetbuiltLister => ({
  async *getAll<T>() {
    if (pages instanceof Error) throw pages;
    for (const page of pages) for (const p of page) yield p as T;
  },
});

test('normalizeProject maps snake_case fields and billable stages', () => {
  const p = normalizeProject({ id: 42, name: 'Church AV', stage: 'Install', custom_id: 'J-1001', client_name: 'First Church', updated_at: '2026-12-01T10:00:00Z' });
  assert.equal(p.externalId, '42');
  assert.equal(p.number, 'J-1001');
  assert.equal(p.clientName, 'First Church');
  assert.equal(p.isBillable, true);
  assert.equal(p.externalUpdatedAt?.toISOString(), '2026-12-01T10:00:00.000Z');
});

test('normalizeProject accepts camelCase, nested client, bad dates', () => {
  const p = normalizeProject({ id: '7', name: 'X', stage: 'proposal', customId: 'C7', client: { name: 'Acme' }, updatedAt: 'garbage' });
  assert.equal(p.number, 'C7');
  assert.equal(p.clientName, 'Acme');
  assert.equal(p.isBillable, false);
  assert.equal(p.externalUpdatedAt, null);
  assert.equal(normalizeProject({ id: 1, stage: 'lead' }, '*').isBillable, true);
  assert.equal(normalizeProject({ id: 1, stage: 'install', active: false }).isBillable, false);
});

test('parseBillableStages', () => {
  assert.deepEqual(parseBillableStages(undefined), ['contract', 'install']);
  assert.deepEqual(parseBillableStages(' Contract , INSTALL,review '), ['contract', 'install', 'review']);
  assert.equal(parseBillableStages('*'), '*');
});

test('fetchJetbuiltProjects de-duplicates across pages', async () => {
  const out = await fetchJetbuiltProjects(fakeHttp([[{ id: 1, name: 'A' }], [{ id: 1, name: 'A again' }, { id: 2, name: 'B' }]]), '*');
  assert.deepEqual(out.map((p) => [p.externalId, p.name]), [['1', 'A'], ['2', 'B']]);
});

// The worker is source-agnostic, so the DB tests run it with a fake source whose
// fetchProjects is the real Jetbuilt one over a fake HTTP client.
const ns = `t${Date.now().toString(36)}`;
const source = (pages: unknown[][] | Error): ProjectSource => ({
  system: 'jetbuilt',
  enabled: () => true,
  fetchProjects: async () =>
    (await fetchJetbuiltProjects(fakeHttp(pages), ['install', 'contract'])).map((p) => ({ ...p, externalId: `${ns}-${p.externalId}` })),
});
const billable = async (id: string) =>
  (await query(`SELECT is_billable FROM external_projects WHERE source = 'jetbuilt' AND external_id = $1`, [`${ns}-${id}`]))[0]?.is_billable;

before(async () => { await migrate(() => {}); });
after(async () => { await pool.end(); });

test('sync inserts, updates and hides projects that left the active list', async () => {
  let r = await syncSource(source([[{ id: 1, name: 'A', stage: 'install' }, { id: 2, name: 'B', stage: 'contract' }], [{ id: 3, name: 'C', stage: 'proposal' }]]));
  assert.equal(r.status, 'ok');
  assert.deepEqual([await billable('1'), await billable('2'), await billable('3')], [true, true, false]);

  r = await syncSource(source([[{ id: 1, name: 'A', stage: 'install' }, { id: 3, name: 'C', stage: 'contract' }]]));
  assert.equal(r.status, 'ok');
  assert.deepEqual([await billable('1'), await billable('2'), await billable('3')], [true, false, true]);
});

test('an empty pull hides nothing', async () => {
  await syncSource(source([[{ id: 10, name: 'K', stage: 'install' }]]));
  const r = await syncSource(source([[]]));
  assert.equal(r.status, 'ok');
  assert.equal(await billable('10'), true);
});

test('a failed pull records an error and leaves the cache alone', async () => {
  await syncSource(source([[{ id: 20, name: 'F', stage: 'install' }]]));
  const r = await syncSource(source(new Error('401 Unauthorized')));
  assert.equal(r.status, 'error');
  assert.equal(r.error, '401 Unauthorized');
  assert.equal(await billable('20'), true);
});

test('a second concurrent sync is skipped', async () => {
  const holder = await pool.connect();
  await holder.query('SELECT pg_advisory_lock(74201001)');
  try {
    const r = await syncSource(source([[]]));
    assert.equal(r.status, 'skipped');
  } finally {
    await holder.query('SELECT pg_advisory_unlock(74201001)');
    holder.release();
  }
});

test('client names are looked up once and cached', async () => {
  const { ClientNameCache } = await import('../src/integrations/jetbuilt/projects.js');
  const calls: string[] = [];
  const http: JetbuiltLister = {
    async *getAll<T>() {
      yield* [{ id: 1, name: 'A', client: { id: 9 } }, { id: 2, name: 'B', client: { id: 9 } }, { id: 3, name: 'C', client: { id: 5 } }] as T[];
    },
    async request<T>(_m: string, path: string) {
      calls.push(path);
      if (path.endsWith('/5')) throw new Error('404');
      return { company_name: "Smith's AV World" } as T;
    },
  };
  const cache = new ClientNameCache();
  const out = await fetchJetbuiltProjects(http, '*', cache);
  assert.deepEqual(out.map((p) => p.clientName), ["Smith's AV World", "Smith's AV World", null]);
  await fetchJetbuiltProjects(http, '*', cache);
  assert.deepEqual(calls, ['/clients/9', '/clients/5', '/clients/5']);
});
