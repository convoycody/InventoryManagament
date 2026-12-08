/**
 * Jetbuilt project listing + normalization for the project sync worker.
 *
 * Uses the shared JetbuiltHttp client (src/integrations/jetbuilt/http.ts) so the
 * rate limiter, retries and auth headers are shared with the billing code.
 *
 * GUESSES (verify against the sandbox before relying on them):
 *  - GET /projects accepts `active=true` (returns projects in an "active" stage) and
 *    `min_updated_at` (ISO timestamp). Seen in MindCloud's published "get projects"
 *    action; not confirmed against the raw Jetbuilt API.
 *  - Raw field names are snake_case (`updated_at`, `custom_id`, `client_name`).
 *    MindCloud shows camelCase, so normalization accepts both.
 *  - Stage names "contract" and "install" are the billable ones by default.
 *    Override with JETBUILT_BILLABLE_STAGES.
 */

import type { ProjectRecord } from '../types.js';

/** Minimal view of JetbuiltHttp that this module needs. */
export interface JetbuiltLister {
  getAll<T>(
    path: string,
    query?: Record<string, string | number | boolean | undefined>,
    opts?: { audit?: boolean; itemsKey?: string; context?: { entityType?: string; entityId?: string } },
  ): AsyncGenerator<T>;
}

/** Loose shape of a Jetbuilt project; only fields we read are typed. */
export interface JetbuiltProjectRaw {
  id: number | string;
  name?: string | null;
  stage?: string | null;
  active?: boolean | null;
  custom_id?: string | null;
  customId?: string | null;
  contract_number?: string | null;
  contractNumber?: string | null;
  client_name?: string | null;
  clientName?: string | null;
  client?: { id?: number | string; name?: string | null; company_name?: string | null } | null;
  updated_at?: string | null;
  updatedAt?: string | null;
  [key: string]: unknown;
}

export interface NormalizedProject extends ProjectRecord {
  externalId: string;
  number: string | null;
  name: string;
  clientName: string | null;
  status: string | null;
  isBillable: boolean;
  externalUpdatedAt: Date | null;
  raw: JetbuiltProjectRaw;
}

export const DEFAULT_BILLABLE_STAGES = ['contract', 'install'];

/** Parses "contract, install" → ["contract","install"]; "*" means every active project. */
export function parseBillableStages(value: string | undefined): string[] | '*' {
  if (!value || !value.trim()) return DEFAULT_BILLABLE_STAGES;
  if (value.trim() === '*') return '*';
  return value
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function str(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s ? s : null;
}

export function normalizeProject(
  raw: JetbuiltProjectRaw,
  billableStages: string[] | '*' = DEFAULT_BILLABLE_STAGES,
): NormalizedProject {
  const externalId = str(raw.id);
  if (!externalId) throw new Error('Jetbuilt project without id');

  const stage = str(raw.stage);
  const number =
    str(raw.custom_id) ?? str(raw.customId) ?? str(raw.contract_number) ?? str(raw.contractNumber);
  const clientName =
    str(raw.client_name) ?? str(raw.clientName) ?? str(raw.client?.name) ?? str(raw.client?.company_name);
  const updated = str(raw.updated_at) ?? str(raw.updatedAt);
  const updatedDate = updated ? new Date(updated) : null;

  // `active` is absent when we filtered with active=true; treat absent as active.
  const active = raw.active !== false;
  const stageOk =
    billableStages === '*' || (stage !== null && billableStages.includes(stage.toLowerCase()));

  return {
    externalId,
    number,
    name: str(raw.name) ?? `Jetbuilt project ${externalId}`,
    clientName,
    status: stage,
    isBillable: active && stageOk,
    externalUpdatedAt: updatedDate && !Number.isNaN(updatedDate.getTime()) ? updatedDate : null,
    raw,
  };
}

/** Pulls every project Jetbuilt considers active (all pages). */
export async function listActiveProjects(http: JetbuiltLister): Promise<JetbuiltProjectRaw[]> {
  const out: JetbuiltProjectRaw[] = [];
  for await (const p of http.getAll<JetbuiltProjectRaw>(
    '/projects',
    { active: true },
    { context: { entityType: 'jetbuilt_projects' } },
  )) {
    out.push(p);
  }
  return out;
}

/**
 * ProjectSource.fetchProjects for Jetbuilt: every active project, normalized and
 * de-duplicated (records can repeat across pages if projects change mid-pull).
 */
export async function fetchJetbuiltProjects(
  http: JetbuiltLister,
  billableStages: string[] | '*' = parseBillableStages(process.env.JETBUILT_BILLABLE_STAGES),
): Promise<NormalizedProject[]> {
  const byId = new Map<string, NormalizedProject>();
  for (const raw of await listActiveProjects(http)) {
    const p = normalizeProject(raw, billableStages);
    if (!byId.has(p.externalId)) byId.set(p.externalId, p);
  }
  return [...byId.values()];
}
