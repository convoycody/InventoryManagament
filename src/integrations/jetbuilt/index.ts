import { audit } from '../../audit.js';
import { pool } from '../../db/pool.js';
import { JetbuiltHttp, JETBUILT_PRODUCTION_URL, type JetbuiltAuditSink, type JetbuiltCallRecord } from './http.js';

export * from './http.js';
export * from './projectItems.js';

export const JETBUILT_API_CALL_ACTION = 'jetbuilt.api_call';

/**
 * Writes each Jetbuilt call to audit_log on its own connection (autocommit), so the
 * record survives even when the caller's transaction later rolls back.
 */
export function dbAuditSink(actor = 'system:jetbuilt'): JetbuiltAuditSink {
  return async (rec: JetbuiltCallRecord) => {
    await audit(pool, {
      actor,
      action: JETBUILT_API_CALL_ACTION,
      entityType: rec.context?.entityType ?? 'jetbuilt_api',
      entityId: rec.context?.entityId ?? null,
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
  if (!shared) {
    shared = new JetbuiltHttp({
      apiKey: process.env.JETBUILT_API_KEY ?? '',
      baseUrl: process.env.JETBUILT_BASE_URL || JETBUILT_PRODUCTION_URL,
      audit: dbAuditSink(),
    });
  }
  return shared;
}
