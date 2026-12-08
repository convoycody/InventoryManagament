import type { FastifyInstance } from 'fastify';
import { query } from '../db/pool.js';
import { runProjectSync } from '../workers/projectSync.js';
import { actor } from './util.js';

export async function projectRoutes(app: FastifyInstance) {
  // Project picker: billable projects from the local cache.
  app.get<{ Querystring: { source?: string; q?: string; all?: string } }>('/api/projects', async (req) => {
    const q = req.query.q ? `%${req.query.q}%` : null;
    return query(
      `SELECT id, source, external_id, number, name, client_name, status, is_billable, external_updated_at, synced_at
         FROM external_projects
        WHERE ($1::external_system IS NULL OR source = $1)
          AND ($2::text IS NULL OR name ILIKE $2 OR number ILIKE $2 OR client_name ILIKE $2)
          AND ($3 OR is_billable)
        ORDER BY source, number NULLS LAST, name LIMIT 500`,
      [req.query.source || null, q, req.query.all === 'true'],
    );
  });

  app.get('/api/sync-runs', async () =>
    query('SELECT * FROM sync_runs ORDER BY started_at DESC LIMIT 50'),
  );

  // On-demand refresh from the UI.
  app.post('/api/projects/sync', async (req) => runProjectSync(`user:${actor(req)}`));
}
