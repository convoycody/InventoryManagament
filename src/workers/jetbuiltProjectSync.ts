/**
 * Jetbuilt project sync worker.
 *
 * Every run pulls all *active* Jetbuilt projects (full pull, not incremental) and
 * upserts them into external_projects (source = 'jetbuilt'). Cached Jetbuilt
 * projects that are no longer returned are marked is_billable = false, so the
 * project picker never offers a project that left an active stage. A full pull is
 * used because an incremental `min_updated_at` pull filtered to active projects
 * can't see projects that *left* the active set.
 *
 * Each run writes one sync_runs row. A Postgres advisory lock keeps two app
 * instances (or a manual trigger + the loop) from syncing at the same time.
 */
import {
  type JetbuiltLister,
  type NormalizedProject,
  listActiveProjects,
  normalizeProject,
  parseBillableStages,
} from '../integrations/jetbuilt/projects.js';

/** Subset of pg.PoolClient we use. */
export interface DbClient {
  query<R = any>(text: string, params?: unknown[]): Promise<{ rows: R[]; rowCount: number | null }>;
  release(): void;
}
export interface DbPool {
  connect(): Promise<DbClient>;
}

export type AuditFn = (
  client: DbClient,
  entry: { actor: string; action: string; entityType: string; entityId: string | null; detail: unknown },
) => Promise<unknown>;

export interface SyncDeps {
  pool: DbPool;
  http: JetbuiltLister;
  audit?: AuditFn;
  billableStages?: string[] | '*';
  actor?: string;
}

export interface SyncResult {
  status: 'success' | 'failed' | 'skipped';
  runId?: string;
  counts?: { fetched: number; inserted: number; updated: number; unchanged: number; deactivated: number };
  error?: string;
}

// Arbitrary constant key for pg_try_advisory_lock.
const LOCK_KEY = 74_201_001;

export async function runJetbuiltProjectSync(deps: SyncDeps): Promise<SyncResult> {
  const actor = deps.actor ?? 'system:jetbuilt-project-sync';
  const stages = deps.billableStages ?? parseBillableStages(process.env.JETBUILT_BILLABLE_STAGES);
  const client = await deps.pool.connect();
  let locked = false;
  let runId: string | undefined;
  try {
    const lock = await client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [LOCK_KEY]);
    locked = !!lock.rows[0]?.ok;
    if (!locked) return { status: 'skipped' };

    const run = await client.query<{ id: string }>(
      `INSERT INTO sync_runs (source, started_at, status) VALUES ('jetbuilt', now(), 'running') RETURNING id`,
    );
    runId = String(run.rows[0].id);

    // Fetch everything before touching the cache, so a failed pull changes nothing.
    const raw = await listActiveProjects(deps.http);
    const projects: NormalizedProject[] = [];
    const seen = new Set<string>();
    for (const r of raw) {
      const p = normalizeProject(r, stages);
      if (seen.has(p.externalId)) continue; // overlapping pages
      seen.add(p.externalId);
      projects.push(p);
    }

    const counts = { fetched: projects.length, inserted: 0, updated: 0, unchanged: 0, deactivated: 0 };

    await client.query('BEGIN');
    try {
      const existing = await client.query<{ external_id: string; status: string | null; is_billable: boolean; ts: string | null }>(
        `SELECT external_id, status, is_billable, external_updated_at::text AS ts
           FROM external_projects WHERE source = 'jetbuilt'`,
      );
      const prev = new Map(existing.rows.map((r) => [r.external_id, r]));

      for (const p of projects) {
        const res = await client.query<{ inserted: boolean; ts: string | null }>(
          `INSERT INTO external_projects
             (source, external_id, number, name, client_name, status, is_billable, raw, external_updated_at, synced_at)
           VALUES ('jetbuilt', $1, $2, $3, $4, $5, $6, $7::jsonb, $8, now())
           ON CONFLICT (source, external_id) DO UPDATE SET
             number = EXCLUDED.number,
             name = EXCLUDED.name,
             client_name = EXCLUDED.client_name,
             status = EXCLUDED.status,
             is_billable = EXCLUDED.is_billable,
             raw = EXCLUDED.raw,
             external_updated_at = EXCLUDED.external_updated_at,
             synced_at = now()
           RETURNING (xmax = 0) AS inserted, external_updated_at::text AS ts`,
          [p.externalId, p.number, p.name, p.clientName, p.status, p.isBillable, JSON.stringify(p.raw), p.externalUpdatedAt],
        );
        const row = res.rows[0];
        const before = prev.get(p.externalId);
        if (row?.inserted || !before) counts.inserted++;
        else if (before.status !== p.status || before.is_billable !== p.isBillable || before.ts !== row?.ts)
          counts.updated++;
        else counts.unchanged++;
      }

      // Guard: an empty pull is far more likely an API/permission problem than
      // "every project closed at once", so don't wipe the picker on it.
      if (projects.length > 0) {
        const deact = await client.query(
          `UPDATE external_projects
              SET is_billable = false, synced_at = now()
            WHERE source = 'jetbuilt'
              AND is_billable = true
              AND NOT (external_id = ANY($1::text[]))`,
          [[...seen]],
        );
        counts.deactivated = deact.rowCount ?? 0;
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    }

    await client.query(
      `UPDATE sync_runs SET finished_at = now(), status = 'success', counts = $2::jsonb WHERE id = $1`,
      [runId, JSON.stringify({ ...counts, empty_pull_guard: projects.length === 0 })],
    );
    if (deps.audit && (counts.inserted > 0 || counts.updated > 0 || counts.deactivated > 0)) {
      await deps.audit(client, {
        actor,
        action: 'jetbuilt.projects_sync',
        entityType: 'sync_run',
        entityId: runId,
        detail: counts,
      });
    }
    return { status: 'success', runId, counts };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (runId) {
      await client
        .query(`UPDATE sync_runs SET finished_at = now(), status = 'failed', error = $2 WHERE id = $1`, [runId, message])
        .catch(() => {});
      if (deps.audit) {
        await deps
          .audit(client, { actor, action: 'jetbuilt.projects_sync_failed', entityType: 'sync_run', entityId: runId, detail: { error: message } })
          .catch(() => {});
      }
    }
    return { status: 'failed', runId, error: message };
  } finally {
    if (locked) await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => {});
    client.release();
  }
}

export interface SyncLoop {
  /** Run now (on-demand refresh button). Resolves with that run's result. */
  triggerNow(): Promise<SyncResult>;
  stop(): void;
}

/**
 * Starts the periodic loop. Interval from JETBUILT_PROJECT_SYNC_INTERVAL_SECONDS
 * (default 300). Runs once immediately on start.
 */
export function startJetbuiltProjectSyncLoop(
  deps: SyncDeps & { intervalMs?: number; log?: (msg: string, extra?: unknown) => void },
): SyncLoop {
  const intervalMs =
    deps.intervalMs ?? Math.max(30, Number(process.env.JETBUILT_PROJECT_SYNC_INTERVAL_SECONDS) || 300) * 1000;
  const log = deps.log ?? (() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let inFlight: Promise<SyncResult> | undefined;

  const tick = (): Promise<SyncResult> => {
    if (inFlight) return inFlight;
    if (timer) clearTimeout(timer);
    inFlight = runJetbuiltProjectSync(deps)
      .then((r) => {
        if (r.status === 'failed') log('jetbuilt project sync failed', r);
        else log('jetbuilt project sync ' + r.status, r.counts);
        return r;
      })
      .finally(() => {
        inFlight = undefined;
        if (!stopped) timer = setTimeout(tick, intervalMs);
      });
    return inFlight;
  };

  void tick();
  return {
    triggerNow: tick,
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}
