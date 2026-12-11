/**
 * Shared HTTP client for the Jetbuilt Customer API.
 *
 * Facts from Jetbuilt's published API docs (github.com/Jetbuilt/jetbuilt-api-docs):
 *  - Base URLs: production https://app.jetbuilt.com/api, sandbox https://sandbox.jetbuilt.com/api
 *  - Auth header: `Authorization: Token token=<API_KEY>`
 *  - Version header: `Accept: application/vnd.jetbuilt.v1`
 *  - Rate limit: 50 requests per 10 s per IP, then HTTP 429
 *  - Collections paginate 25 per page via RFC 5988 `Link` header, `X-Total-Count` header
 *  - Writes need "API write access" enabled in Jetbuilt company settings (else 401/403)
 *
 * Every call is written to the audit log through the `audit` sink (one row per
 * `request`, one row per `getAll`). The API key is never written anywhere.
 */

export type QueryParams = Record<string, string | number | boolean | undefined>;

export interface JetbuiltCallRecord {
  method: string;
  path: string;
  status: number | null;
  ok: boolean;
  durationMs: number;
  attempts: number;
  pages?: number;
  totalCount?: number | null;
  requestBody?: unknown;
  responseBody?: unknown;
  error?: string;
  context?: AuditContext;
}

export interface AuditContext {
  entityType?: string;
  entityId?: string;
}

/** Receives one record per API call. Must not throw for the call to succeed; errors are swallowed and logged. */
export type JetbuiltAuditSink = (rec: JetbuiltCallRecord) => Promise<void>;

export class JetbuiltApiError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly body: unknown,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'JetbuiltApiError';
  }
}

export interface JetbuiltHttpOptions {
  apiKey: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  audit?: JetbuiltAuditSink;
  /** Retries for 429 / 5xx / network errors inside one call. Default 4. */
  maxRetries?: number;
  /** Requests allowed per window. Default 45 (Jetbuilt allows 50/10s; keep headroom). */
  rateLimit?: { requests: number; windowMs: number };
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface RequestOptions {
  body?: unknown;
  query?: QueryParams;
  audit?: boolean;
  context?: AuditContext;
}

export interface GetAllOptions {
  audit?: boolean;
  /** Key holding the array when the endpoint wraps it, e.g. 'line_items'. */
  itemsKey?: string;
  context?: AuditContext;
}

export const JETBUILT_PRODUCTION_URL = 'https://app.jetbuilt.com/api';
export const JETBUILT_SANDBOX_URL = 'https://sandbox.jetbuilt.com/api';
const MAX_LOGGED_BODY_CHARS = 20_000;

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class JetbuiltHttp {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly auditSink?: JetbuiltAuditSink;
  private readonly maxRetries: number;
  private readonly limit: { requests: number; windowMs: number };
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private sent: number[] = [];
  private gate: Promise<void> = Promise.resolve();

  constructor(opts: JetbuiltHttpOptions) {
    if (!opts.apiKey) throw new Error('Jetbuilt API key is missing (set JETBUILT_API_KEY)');
    this.apiKey = opts.apiKey;
    this.baseUrl = (opts.baseUrl ?? JETBUILT_PRODUCTION_URL).replace(/\/+$/, '');
    this.fetchImpl = opts.fetch ?? fetch;
    this.auditSink = opts.audit;
    this.maxRetries = opts.maxRetries ?? 4;
    this.limit = opts.rateLimit ?? { requests: 45, windowMs: 10_000 };
    this.sleep = opts.sleep ?? defaultSleep;
    this.now = opts.now ?? Date.now;
  }

  async request<T = unknown>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    const started = this.now();
    let attempts = 0;
    try {
      const res = await this.send(method, this.url(path, opts.query), opts.body, (n) => (attempts = n));
      if (opts.audit !== false) {
        await this.record({
          method, path, status: res.status, ok: true, durationMs: this.now() - started, attempts,
          requestBody: opts.body, responseBody: res.body, context: opts.context,
        });
      }
      return res.body as T;
    } catch (err) {
      if (opts.audit !== false) {
        const e = err as JetbuiltApiError;
        await this.record({
          method, path, status: e.status ?? null, ok: false, durationMs: this.now() - started, attempts,
          requestBody: opts.body, responseBody: e.body, error: e.message, context: opts.context,
        });
      }
      throw err;
    }
  }

  async *getAll<T = unknown>(path: string, query?: QueryParams, opts: GetAllOptions = {}): AsyncGenerator<T> {
    const started = this.now();
    let pages = 0;
    let attempts = 0;
    let totalCount: number | null = null;
    let next: string | null = this.url(path, query);
    let failure: JetbuiltApiError | null = null;
    try {
      while (next) {
        const res = await this.send('GET', next, undefined, (n) => (attempts += n));
        pages++;
        if (totalCount === null) {
          const tc = res.headers.get('x-total-count');
          totalCount = tc === null ? null : Number(tc);
        }
        for (const row of extractRows<T>(res.body, opts.itemsKey)) yield row;
        next = nextLink(res.headers.get('link'));
      }
    } catch (err) {
      failure = err as JetbuiltApiError;
      throw err;
    } finally {
      if (opts.audit !== false) {
        await this.record({
          method: 'GET', path, status: failure ? failure.status : 200, ok: !failure,
          durationMs: this.now() - started, attempts, pages, totalCount,
          requestBody: query, error: failure?.message, context: opts.context,
        });
      }
    }
  }

  // ---- internals ----

  private url(path: string, query?: QueryParams): string {
    const u = new URL(this.baseUrl + (path.startsWith('/') ? path : `/${path}`));
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) u.searchParams.set(k, String(v));
    return u.toString();
  }

  private async send(
    method: string, url: string, body: unknown, onAttempts: (n: number) => void,
  ): Promise<{ status: number; body: unknown; headers: Headers }> {
    // Only follow Link URLs on the configured host, so the key is never sent elsewhere.
    if (!url.startsWith(this.baseUrl + '/') && url !== this.baseUrl) {
      throw new JetbuiltApiError(`Refusing to call non-Jetbuilt URL ${url}`, null, null, false);
    }
    // A POST whose outcome is unknown (network error, 5xx) must not be resent blindly: it
    // could create a second line. Only 429 (rejected before processing) is safe to resend;
    // the caller reconciles anything else on its next attempt.
    const idempotent = method !== 'POST';
    let attempt = 0;
    for (;;) {
      attempt++;
      onAttempts(attempt);
      await this.throttle();
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          method,
          headers: {
            Authorization: `Token token=${this.apiKey}`,
            Accept: 'application/vnd.jetbuilt.v1',
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
      } catch (err) {
        if (idempotent && attempt <= this.maxRetries) { await this.sleep(backoff(attempt)); continue; }
        throw new JetbuiltApiError(`Network error calling Jetbuilt: ${(err as Error).message}`, null, null, true);
      }
      const parsed = await parseBody(res);
      if (res.ok) return { status: res.status, body: parsed, headers: res.headers };

      const retryable = res.status === 429 || res.status >= 500;
      if (retryable && (idempotent || res.status === 429) && attempt <= this.maxRetries) {
        const ra = Number(res.headers.get('retry-after'));
        await this.sleep(Number.isFinite(ra) && ra > 0 ? ra * 1000 : backoff(attempt));
        continue;
      }
      throw new JetbuiltApiError(describeError(method, url, res.status, parsed), res.status, parsed, retryable);
    }
  }

  /** Sliding-window limiter; serialised so concurrent callers share one budget. */
  private throttle(): Promise<void> {
    const run = async () => {
      for (;;) {
        const t = this.now();
        this.sent = this.sent.filter((s) => t - s < this.limit.windowMs);
        if (this.sent.length < this.limit.requests) { this.sent.push(t); return; }
        await this.sleep(this.limit.windowMs - (t - this.sent[0]) + 5);
      }
    };
    const p = this.gate.then(run);
    this.gate = p.catch(() => undefined);
    return p;
  }

  private async record(rec: JetbuiltCallRecord): Promise<void> {
    if (!this.auditSink) return;
    try {
      await this.auditSink({
        ...rec,
        requestBody: truncate(rec.requestBody),
        responseBody: truncate(rec.responseBody),
      });
    } catch (err) {
      // An audit failure must not hide the result of a call that already happened in Jetbuilt.
      console.error('[jetbuilt] failed to write audit row', err);
    }
  }
}

function backoff(attempt: number): number {
  return Math.min(30_000, 500 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 250);
}

async function parseBody(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return null;
  try { return JSON.parse(text); } catch { return text; }
}

function describeError(method: string, url: string, status: number, body: unknown): string {
  const path = new URL(url).pathname;
  const hint =
    status === 401 ? ' (check JETBUILT_API_KEY)' :
    status === 403 && method !== 'GET' ? ' (is API write access enabled in Jetbuilt company settings?)' :
    status === 422 ? ' (validation failed, or the project is locked)' : '';
  const detail = typeof body === 'string' ? body : JSON.stringify(body);
  return `Jetbuilt ${method} ${path} returned ${status}${hint}: ${detail?.slice(0, 500) ?? ''}`;
}

function extractRows<T>(body: unknown, itemsKey?: string): T[] {
  if (Array.isArray(body)) return body as T[];
  if (body && typeof body === 'object') {
    const obj = body as Record<string, unknown>;
    if (itemsKey) return Array.isArray(obj[itemsKey]) ? (obj[itemsKey] as T[]) : [];
    const firstArray = Object.values(obj).find(Array.isArray);
    if (firstArray) return firstArray as T[];
  }
  return [];
}

export function nextLink(header: string | null): string | null {
  if (!header) return null;
  for (const part of header.split(',')) {
    const m = part.match(/<([^>]+)>\s*;\s*rel="?next"?/);
    if (m) return m[1];
  }
  return null;
}

function truncate(v: unknown): unknown {
  if (v === undefined || v === null) return v;
  const s = JSON.stringify(v);
  if (s.length <= MAX_LOGGED_BODY_CHARS) return v;
  return { truncated: true, chars: s.length, head: s.slice(0, MAX_LOGGED_BODY_CHARS) };
}
