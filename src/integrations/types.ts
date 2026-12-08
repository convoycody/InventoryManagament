// Contracts the Jetbuilt and RentalWorks modules implement.
import type pg from 'pg';

/** The outbox stops retrying a posting once attempts reaches this. */
export const MAX_POSTING_ATTEMPTS = 8;

export type ExternalSystem = 'jetbuilt' | 'rentalworks';

/** One project as it should be cached in external_projects. */
export interface ProjectRecord {
  externalId: string;
  number?: string | null;
  name: string;
  clientName?: string | null;
  status?: string | null;
  isBillable: boolean;
  externalUpdatedAt?: Date | null;
  raw: unknown;
}

export interface ProjectSource {
  system: ExternalSystem;
  /** True when credentials are configured; unconfigured sources are skipped. */
  enabled(): boolean;
  fetchProjects(): Promise<ProjectRecord[]>;
}

/** A pending bill_postings row joined with what a handler needs to send it. */
export interface PostingJob {
  posting: { id: string; movement_id: string; project_id: string; attempts: number; batch_id: string | null; mode: string | null };
  movement: { id: string; kind: string; batch_id: string | null; item_id: string; serial_id: string | null; quantity: number; note: string | null; performed_by: string; created_at: string };
  project: { id: string; external_id: string; number: string | null; name: string };
  item: { id: string; sku: string; name: string; tracking: 'bulk' | 'serialized'; manufacturer: string | null; model: string | null; unit_cost: number | null; unit_price?: number | null };
  serial: { id: string; serial_number: string } | null;
}

export interface PostingResult {
  externalRef: string;
  request?: unknown;
  response?: unknown;
}

export interface BillingHandler {
  system: ExternalSystem;
  enabled(): boolean;
  /** Send one posting. Throw to mark it failed and retry later. `client` is not in a transaction. */
  send(job: PostingJob, client: pg.PoolClient): Promise<PostingResult>;
}
