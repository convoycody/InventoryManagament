// Shared Jetbuilt client wired to config and the audit log.
import { audit } from '../../audit.js';
import { config } from '../../config.js';
import { pool } from '../../db/pool.js';
import { JetbuiltHttp, type JetbuiltAuditSink, type JetbuiltCallRecord } from './http.js';

export const JETBUILT_API_CALL_ACTION = 'jetbuilt.api_call';

/**
 * Writes each Jetbuilt call to audit_log on its own pooled connection (autocommit),
 * so the record survives even when the caller's transaction later rolls back.
 */
export function dbAuditSink(actor = 'system:jetbuilt'): JetbuiltAuditSink {
  return async (rec: JetbuiltCallRecord) => {
    await audit(pool, {
      actor,
      action: JETBUILT_API_CALL_ACTION,
      entityType: rec.context?.entityType ?? 'jetbuilt_api',
      entityId: rec.context?.entityId,
      detail: {
        method: rec.method,
        path: rec.path,
        status: rec.status,
        ok: rec.ok,
        duration_ms: rec.durationMs,
        attempts: rec.attempts,
        pages: rec.pages,
        total_count: rec.totalCount,
        request: rec.requestBody,
        response: rec.responseBody,
        error: rec.error,
      },
    });
  };
}

let shared: JetbuiltHttp | null = null;

/** One shared client per process so every caller shares the 50 req / 10 s budget. */
export function getJetbuiltHttp(): JetbuiltHttp {
  shared ??= new JetbuiltHttp({ apiKey: config.jetbuilt.apiKey, baseUrl: config.jetbuilt.baseUrl, audit: dbAuditSink() });
  return shared;
}

/** For tests: swap the shared client (null resets it). */
export function setJetbuiltHttp(http: JetbuiltHttp | null) {
  shared = http;
}
