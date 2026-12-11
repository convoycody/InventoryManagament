/** In-memory stand-in for the Jetbuilt project items API, served through an injected fetch. */
import type { JetbuiltProjectItem } from '../../src/integrations/jetbuilt/projectItems.js';

export interface FakeCall { method: string; url: string; headers: Record<string, string>; body: unknown }

export class FakeJetbuilt {
  readonly base = 'https://sandbox.jetbuilt.com/api';
  projects = new Map<string, JetbuiltProjectItem[]>();
  calls: FakeCall[] = [];
  lockedProjects = new Set<string>();
  writeAccess = true;
  /** Queue of forced responses for the next calls (status codes). */
  failNext: number[] = [];
  pageSize = 25;
  /** Room new lines land in (Jetbuilt's default is the project's first room). */
  defaultRoom = { id: 1, name: 'Room 1', quantity: '1.0' };
  private nextId = 5000;

  addLine(projectId: string, line: Partial<JetbuiltProjectItem>): JetbuiltProjectItem {
    const full: JetbuiltProjectItem = {
      id: this.nextId++, manufacturer_name: 'Acme', model: 'X', quantity: '1.0', quantity_per_room: '1.0',
      room: { id: 1, name: 'Room 1', quantity: '1.0' }, metadata: null, ...line,
    };
    this.lines(projectId).push(full);
    return full;
  }

  lines(projectId: string) {
    if (!this.projects.has(projectId)) this.projects.set(projectId, []);
    return this.projects.get(projectId)!;
  }

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    this.calls.push({ method, url: url.toString(), headers, body });

    const forced = this.failNext.shift();
    if (forced) return json({ error: 'forced' }, forced);
    if (headers.Authorization !== 'Token token=test-key') return json({ error: 'unauthorized' }, 401);

    const m = url.pathname.match(/^\/api\/projects\/([^/]+)\/items(?:\/(\d+))?$/);
    if (!m) return json({ error: 'not found' }, 404);
    const [, projectId, itemId] = m;
    const lines = this.lines(projectId);

    if (method === 'GET') {
      const page = Number(url.searchParams.get('page') ?? 1);
      const slice = lines.slice((page - 1) * this.pageSize, page * this.pageSize);
      const h: Record<string, string> = { 'X-Total-Count': String(lines.length) };
      if (page * this.pageSize < lines.length) {
        h.Link = `<${this.base}/projects/${projectId}/items?page=${page + 1}>; rel="next"`;
      }
      return json({ line_items: structuredClone(slice), factors: [] }, 200, h);
    }
    if (!this.writeAccess) return json({ error: 'Write access is disabled' }, 403);
    if (this.lockedProjects.has(projectId)) return json({ error: 'Project is locked' }, 422);

    if (method === 'POST' && !itemId) {
      if (!body.manufacturer_name || !body.model) return json({ errors: ['manufacturer/model required'] }, 422);
      const q = String(Number(body.quantity_per_room ?? 1).toFixed(1));
      const line = this.addLine(projectId, {
        manufacturer_name: body.manufacturer_name, model: body.model, quantity: q, quantity_per_room: q,
        short_description: body.short_description, notes: body.notes, price: String(body.price ?? '0.0'), kind: 'physical', room: { ...this.defaultRoom },
        metadata: body.metadata ?? null,
      });
      return json(structuredClone(line), 201);
    }
    if (method === 'PATCH' && itemId) {
      const line = lines.find((l) => l.id === Number(itemId));
      if (!line) return json({ error: 'not found' }, 404);
      if (body.quantity_per_room !== undefined) {
        line.quantity_per_room = String(Number(body.quantity_per_room).toFixed(1));
        line.quantity = line.quantity_per_room;
      }
      if (body.metadata !== undefined) line.metadata = body.metadata;
      return json(structuredClone(line), 200);
    }
    return json({ error: 'unsupported' }, 405);
  };
}

function json(body: unknown, status: number, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}
