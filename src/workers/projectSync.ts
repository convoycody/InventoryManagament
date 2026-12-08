// Pulls projects from each configured source into external_projects.
import { audit } from '../audit.js';
import { pool, query, withTx } from '../db/pool.js';
import { projectSources } from '../integrations/index.js';
import type { ProjectSource } from '../integrations/types.js';

// Per-source advisory lock keys, so the loop, POST /api/projects/sync and a second
// app instance never sync the same source at once.
const LOCK_KEYS: Record<string, number> = { jetbuilt: 74_201_001, rentalworks: 74_201_002 };

export async function syncSource(source: ProjectSource, actor = 'system:project-sync') {
  const lockKey = LOCK_KEYS[source.system] ?? 74_201_000;
  const lockClient = await pool.connect();
  try {
    const [{ ok }] = (await lockClient.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [lockKey])).rows;
    if (!ok) return { source: source.system, status: 'skipped', error: 'sync already running' };
    try {
      return await syncSourceLocked(source, actor);
    } finally {
      await lockClient.query('SELECT pg_advisory_unlock($1)', [lockKey]).catch(() => {});
    }
  } finally {
    lockClient.release();
  }
}

async function syncSourceLocked(source: ProjectSource, actor: string) {
  const [run] = await query<{ id: number }>(
    `INSERT INTO sync_runs (source, kind) VALUES ($1, 'projects') RETURNING id`,
    [source.system],
  );
  try {
    const projects = await source.fetchProjects();
    const seen: string[] = [];
    await withTx(async (c) => {
      for (const p of projects) {
        seen.push(p.externalId);
        await c.query(
          `INSERT INTO external_projects (source, external_id, number, name, client_name, status, is_billable, raw, external_updated_at, synced_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, now())
           ON CONFLICT (source, external_id) DO UPDATE SET
             number = EXCLUDED.number, name = EXCLUDED.name, client_name = EXCLUDED.client_name,
             status = EXCLUDED.status, is_billable = EXCLUDED.is_billable, raw = EXCLUDED.raw,
             external_updated_at = EXCLUDED.external_updated_at, synced_at = now()`,
          [source.system, p.externalId, p.number ?? null, p.name, p.clientName ?? null, p.status ?? null,
            p.isBillable, JSON.stringify(p.raw ?? {}), p.externalUpdatedAt ?? null],
        );
      }
      // Projects that dropped out of the source's active list stop being offered,
      // but are kept so past movements still point at them. An empty pull is far
      // more likely an API/permission problem than every project closing at once,
      // so it never empties the picker.
      if (seen.length > 0) await c.query(
        `UPDATE external_projects SET is_billable = false
          WHERE source = $1 AND is_billable AND NOT (external_id = ANY($2::text[]))`,
        [source.system, seen],
      );
      await audit(c, { actor, action: `${source.system}.projects.sync`, entityType: 'sync_run', entityId: String(run.id),
        detail: { count: projects.length } });
    });
    await query(`UPDATE sync_runs SET status = 'ok', finished_at = now(), counts = $2 WHERE id = $1`,
      [run.id, { projects: projects.length }]);
    return { source: source.system, status: 'ok', projects: projects.length };
  } catch (err) {
    const message = (err as Error).message;
    await query(`UPDATE sync_runs SET status = 'error', finished_at = now(), error = $2 WHERE id = $1`, [run.id, message]);
    return { source: source.system, status: 'error', error: message };
  }
}

export async function runProjectSync(actor?: string) {
  const results = [];
  for (const s of projectSources) {
    if (!s.enabled()) {
      results.push({ source: s.system, status: 'skipped', error: 'not configured' });
      continue;
    }
    results.push(await syncSource(s, actor));
  }
  return results;
}

export function startProjectSyncLoop(intervalMs: number, log: (msg: string) => void) {
  const tick = () => runProjectSync().then((r) => log(`project sync: ${JSON.stringify(r)}`)).catch((e) => log(String(e)));
  tick();
  return setInterval(tick, intervalMs);
}

