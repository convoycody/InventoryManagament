/**
 * Jetbuilt project items ("line items") = the project's BOM lines.
 *
 *   GET   /projects/:projectId/items          -> { line_items: [...], factors: [...] } (25 per page)
 *   POST  /projects/:projectId/items          -> 201, create (manufacturer_name + model required)
 *   PATCH /projects/:projectId/items/:id      -> 200, update (quantity_per_room, metadata, ...)
 *
 * Both writes fail while the Jetbuilt project is locked, and need API write access.
 */
import type { AuditContext, JetbuiltHttp } from './http.js';

export interface JetbuiltProjectItem {
  id: number;
  manufacturer_name: string | null;
  model: string | null;
  quantity: string | null;
  quantity_per_room: string | null;
  room?: { id: number; name: string; quantity: string } | null;
  system?: { id: number; name: string } | null;
  metadata?: Record<string, unknown> | null;
  [k: string]: unknown;
}

export interface CreateProjectItemInput {
  manufacturer_name: string;
  model: string;
  quantity_per_room?: number;
  price?: number;
  short_description?: string;
  room_name?: string;
  system_name?: string;
  notes?: string;
  external_notes?: string;
  currency_code?: string;
  metadata?: Record<string, unknown>;
}

export interface UpdateProjectItemInput {
  quantity_per_room?: number;
  short_description?: string;
  external_notes?: string;
  cost?: number;
  metadata?: Record<string, unknown>;
}

export async function listProjectItems(
  http: JetbuiltHttp, projectId: string | number, context?: AuditContext,
): Promise<JetbuiltProjectItem[]> {
  const out: JetbuiltProjectItem[] = [];
  for await (const row of http.getAll<JetbuiltProjectItem>(
    `/projects/${encodeURIComponent(String(projectId))}/items`, undefined, { itemsKey: 'line_items', context },
  )) out.push(row);
  return out;
}

export function createProjectItem(
  http: JetbuiltHttp, projectId: string | number, input: CreateProjectItemInput, context?: AuditContext,
): Promise<JetbuiltProjectItem> {
  return http
    .request<unknown>('POST', `/projects/${encodeURIComponent(String(projectId))}/items`, { body: input, context })
    .then(unwrapItem);
}

export function updateProjectItem(
  http: JetbuiltHttp, projectId: string | number, itemId: string | number, input: UpdateProjectItemInput,
  context?: AuditContext,
): Promise<JetbuiltProjectItem> {
  return http
    .request<unknown>(
      'PATCH',
      `/projects/${encodeURIComponent(String(projectId))}/items/${encodeURIComponent(String(itemId))}`,
      { body: input, context },
    )
    .then(unwrapItem);
}

/** Docs say the write response is "similar to Get all project items"; accept a bare item or a wrapped one. */
function unwrapItem(body: unknown): JetbuiltProjectItem {
  if (body && typeof body === 'object') {
    const o = body as Record<string, unknown>;
    if (typeof o.id === 'number') return o as JetbuiltProjectItem;
    for (const key of ['line_item', 'item', 'project_item']) {
      const v = o[key] as JetbuiltProjectItem | undefined;
      if (v && typeof v.id === 'number') return v;
    }
    if (Array.isArray(o.line_items) && o.line_items.length === 1) return o.line_items[0] as JetbuiltProjectItem;
  }
  throw new Error(`Unexpected Jetbuilt project item response: ${JSON.stringify(body)?.slice(0, 300)}`);
}
