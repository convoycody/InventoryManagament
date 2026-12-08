import { readFileSync } from 'node:fs';
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import pg from 'pg';
import { normalizeProject, parseBillableStages, type JetbuiltLister } from '../src/integrations/jetbuilt/projects.js';
import { runJetbuiltProjectSync, type AuditFn } from '../src/workers/jetbuiltProjectSync.js';

describe('normalizeProject', () => {
  it('maps snake_case fields and billable stage', () => {
    const p = normalizeProject({ id: 42, name: 'Church AV', stage: 'Install', custom_id: 'J-1001', client_name: 'First Church', updated_at: '2026-12-01T10:00:00Z' });
    expect(p).toMatchObject({ externalId: '42', number: 'J-1001', clientName: 'First Church', status: 'Install', isBillable: true });
    expect(p.externalUpdatedAt?.toISOString()).toBe('2026-12-01T10:00:00.000Z');
  });
  it('accepts camelCase and nested client', () => {
    const p = normalizeProject({ id: '7', name: 'X', stage: 'proposal', customId: 'C7', client: { name: 'Acme' }, updatedAt: 'garbage' });
    expect(p).toMatchObject({ number: 'C7', clientName: 'Acme', isBillable: false, externalUpdatedAt: null });
  });
  it('respects active=false and "*" stages', () => {
    expect(normalizeProject({ id: 1, stage: 'lead' }, '*').isBillable).toBe(true);
    expect(normalizeProject({ id: 1, stage: 'install', active: false }).isBillable).toBe(false);
  });
  it('parses stage config', () => {
    expect(parseBillableStages(undefined)).toEqual(['contract', 'install']);
    expect(parseBillableStages(' Contract , INSTALL,review ')).toEqual(['contract', 'install', 'review']);
    expect(parseBillableStages('*')).toBe('*');
  });
});

const url = process.env.PG_TEST_URL;
describe.skipIf(!url)('runJetbuiltProjectSync (Postgres)', () => {
  let pool: pg.Pool;
  const audits: unknown[] = [];
  const audit: AuditFn = async (c, e) => { audits.push(e); };
  const fakeHttp = (pages: unknown[][] | Error): JetbuiltLister => ({
    async *getAll<T>() {
      if (pages instanceof Error) throw pages;
      for (const page of pages) for (const p of page) yield p as T;
    },
  });

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    await pool.query(readFileSync(new URL('./jetbuilt-schema.sql', import.meta.url), 'utf8'));
  });
  beforeEach(async () => {
    audits.length = 0;
    await pool.query('TRUNCATE external_projects, sync_runs, audit_log');
  });
  afterAll(async () => { await pool?.end(); });

  it('inserts, updates, leaves unchanged, and deactivates', async () => {
    const r1 = await runJetbuiltProjectSync({ pool, audit, http: fakeHttp([
      [{ id: 1, name: 'A', stage: 'install', updated_at: '2026-12-01T00:00:00Z' }, { id: 2, name: 'B', stage: 'contract' }],
      [{ id: 3, name: 'C', stage: 'proposal' }, { id: 1, name: 'A dup', stage: 'install' }],
    ]) });
    expect(r1.status).toBe('success');
    expect(r1.counts).toMatchObject({ fetched: 3, inserted: 3, updated: 0, deactivated: 0 });
    const { rows } = await pool.query(`SELECT external_id, name, is_billable FROM external_projects ORDER BY external_id`);
    expect(rows).toEqual([
      { external_id: '1', name: 'A', is_billable: true },
      { external_id: '2', name: 'B', is_billable: true },
      { external_id: '3', name: 'C', is_billable: false },
    ]);

    // Project 2 drops out of the active set, 1 is unchanged, 3 moves to contract.
    const r2 = await runJetbuiltProjectSync({ pool, audit, http: fakeHttp([
      [{ id: 1, name: 'A', stage: 'install', updated_at: '2026-12-01T00:00:00Z' }, { id: 3, name: 'C', stage: 'contract' }],
    ]) });
    expect(r2.counts).toMatchObject({ fetched: 2, inserted: 0, updated: 1, unchanged: 1, deactivated: 1 });
    const b = await pool.query(`SELECT is_billable FROM external_projects WHERE external_id = '2'`);
    expect(b.rows[0].is_billable).toBe(false);

    const runs = await pool.query(`SELECT status, finished_at IS NOT NULL AS done FROM sync_runs`);
    expect(runs.rows).toEqual([{ status: 'success', done: true }, { status: 'success', done: true }]);
    expect(audits).toHaveLength(2);
  });

  it('does not deactivate everything on an empty pull', async () => {
    await runJetbuiltProjectSync({ pool, http: fakeHttp([[{ id: 1, name: 'A', stage: 'install' }]]) });
    const r = await runJetbuiltProjectSync({ pool, http: fakeHttp([[]]) });
    expect(r.counts?.deactivated).toBe(0);
    const { rows } = await pool.query(`SELECT is_billable FROM external_projects`);
    expect(rows[0].is_billable).toBe(true);
  });

  it('records failures without touching the cache', async () => {
    await runJetbuiltProjectSync({ pool, http: fakeHttp([[{ id: 1, name: 'A', stage: 'install' }]]) });
    const r = await runJetbuiltProjectSync({ pool, audit, http: fakeHttp(new Error('401 Unauthorized')) });
    expect(r).toMatchObject({ status: 'failed', error: '401 Unauthorized' });
    const run = await pool.query(`SELECT status, error FROM sync_runs WHERE id = $1`, [r.runId]);
    expect(run.rows[0]).toEqual({ status: 'failed', error: '401 Unauthorized' });
    const { rows } = await pool.query(`SELECT is_billable FROM external_projects`);
    expect(rows[0].is_billable).toBe(true);
  });

  it('skips when another sync holds the lock', async () => {
    const holder = await pool.connect();
    await holder.query('SELECT pg_advisory_lock(74201001)');
    try {
      const r = await runJetbuiltProjectSync({ pool, http: fakeHttp([[]]) });
      expect(r.status).toBe('skipped');
    } finally {
      await holder.query('SELECT pg_advisory_unlock(74201001)');
      holder.release();
    }
  });
});
