/**
 * Jetbuilt project listing + normalization for the project sync worker.
 *
 * Uses the shared JetbuiltHttp client (src/integrations/jetbuilt/http.ts) so the
 * rate limiter, retries and auth headers are shared with the billing code.
 *
 * Confirmed from Jetbuilt's public API docs (github.com/Jetbuilt/jetbuilt-api-docs):
 *  - GET /projects?active=true returns projects in an active stage; fields are
 *    snake_case (custom_id, stage, updated_at, active) and client is only { id }.
 *  - Stage enum: opportunity, estimate, revisions, proposal, contract, install,
 *    review, completed, icebox, lost, template, trash.
 *  - GET /clients/:id returns company_name.
 * GUESS: "contract" and "install" are the billable stages (JETBUILT_BILLABLE_STAGES).
 */
import type { ProjectRecord } from '../types.js';

/** Minimal view of JetbuiltHttp that this module needs. */
export interface JetbuiltLister {
  request?<T>(method: string, path: string, opts?: { audit?: boolean; context?: { entityType?: string; entityId?: string } }): Promise<T>;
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
  clientNames: ClientNameCache = defaultClientNames,
): Promise<NormalizedProject[]> {
  const byId = new Map<string, NormalizedProject>();
  for (const raw of await listActiveProjects(http)) {
    const p = normalizeProject(raw, billableStages);
    if (byId.has(p.externalId)) continue;
    if (!p.clientName && raw.client?.id != null) p.clientName = await clientNames.get(http, String(raw.client.id));
    byId.set(p.externalId, p);
  }
  return [...byId.values()];
}

/**
 * The project list only carries client { id }, so names come from GET /clients/:id,
 * cached in memory (24h) so a 5-minute sync doesn't re-fetch them every run.
 * A failed lookup leaves the name empty rather than failing the sync.
 */
export class ClientNameCache {
  private entries = new Map<string, { name: string | null; at: number }>();
  constructor(private ttlMs = 24 * 60 * 60 * 1000, private now = () => Date.now()) {}

  async get(http: JetbuiltLister, clientId: string): Promise<string | null> {
    const hit = this.entries.get(clientId);
    if (hit && this.now() - hit.at < this.ttlMs) return hit.name;
    if (!http.request) return null;
    try {
      const c = await http.request<{ company_name?: string | null; primary_contact_first_name?: string | null; primary_contact_last_name?: string | null }>(
        'GET', `/clients/${encodeURIComponent(clientId)}`, { context: { entityType: 'jetbuilt_client', entityId: clientId } },
      );
      const person = [str(c?.primary_contact_first_name), str(c?.primary_contact_last_name)].filter(Boolean).join(' ');
      const name = str(c?.company_name) ?? (person || null);
      this.entries.set(clientId, { name, at: this.now() });
      return name;
    } catch {
      return hit?.name ?? null;
    }
  }
}
const defaultClientNames = new ClientNameCache();
