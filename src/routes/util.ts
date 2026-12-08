import type { FastifyRequest } from 'fastify';

/**
 * Who is acting. GUESS: no login yet; the UI sends the operator's name in the
 * X-User header. Replace with real auth (SSO / roles) once roles are decided.
 */
export function actor(req: FastifyRequest): string {
  const h = req.headers['x-user'];
  return (Array.isArray(h) ? h[0] : h)?.trim() || 'anonymous';
}

/** Build "SET a = $2, b = $3" from a partial object, mapping camelCase keys to columns. */
export function updateSet(fields: Record<string, unknown>, columns: Record<string, string>, offset = 1) {
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const [key, col] of Object.entries(columns)) {
    if (fields[key] !== undefined) {
      values.push(fields[key]);
      sets.push(`${col} = $${values.length + offset}`);
    }
  }
  return { sets, values };
}
