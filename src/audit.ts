import type { Db } from './db/pool.js';

export interface AuditEntry {
  actor: string;
  action: string;
  entityType?: string;
  entityId?: string;
  detail?: Record<string, unknown>;
}

/** Append to audit_log. Pass the transaction client so the entry commits with the change. */
export async function audit(db: Db, e: AuditEntry): Promise<void> {
  await db.query(
    `INSERT INTO audit_log (actor, action, entity_type, entity_id, detail) VALUES ($1, $2, $3, $4, $5)`,
    [e.actor, e.action, e.entityType ?? null, e.entityId ?? null, e.detail ?? {}],
  );
}
