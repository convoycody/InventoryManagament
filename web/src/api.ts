export function getUser(): string {
  return localStorage.getItem('inventory.user') ?? '';
}
export function setUser(name: string) {
  localStorage.setItem('inventory.user', name);
}

export async function api<T = any>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method: init.method ?? (init.body ? 'POST' : 'GET'),
    headers: { 'content-type': 'application/json', 'x-user': getUser() },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
  if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
  return data as T;
}
