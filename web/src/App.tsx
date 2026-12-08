import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { api, getUser, setUser } from './api';

type Page = 'move' | 'projects' | 'items' | 'locations' | 'history' | 'audit';
const PAGES: [Page, string][] = [
  ['move', 'Scan & move'],
  ['projects', 'Projects'],
  ['items', 'Items'],
  ['locations', 'Locations'],
  ['history', 'Movements'],
  ['audit', 'Audit log'],
];

export function App() {
  const [page, setPage] = useState<Page>('move');
  const [user, setUserState] = useState(getUser());
  return (
    <>
      <header>
        <h1>Inventory</h1>
        <nav>
          {PAGES.map(([p, label]) => (
            <button key={p} className={p === page ? 'active' : ''} onClick={() => setPage(p)}>
              {label}
            </button>
          ))}
        </nav>
        <label className="user">
          Operator{' '}
          <input
            value={user}
            placeholder="your name"
            onChange={(e) => {
              setUser(e.target.value);
              setUserState(e.target.value);
            }}
          />
        </label>
      </header>
      <main>
        {page === 'move' && <MovePage />}
        {page === 'projects' && <ProjectsPage />}
        {page === 'items' && <ItemsPage />}
        {page === 'locations' && <LocationsPage />}
        {page === 'history' && <HistoryPage />}
        {page === 'audit' && <AuditPage />}
      </main>
    </>
  );
}

function useLoad<T>(path: string, deps: unknown[] = []): [T | null, () => void, string] {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState('');
  const load = () =>
    api<T>(path)
      .then((d) => {
        setData(d);
        setError('');
      })
      .catch((e) => setError(e.message));
  useEffect(() => {
    load();
  }, [path, ...deps]);
  return [data, load, error];
}

function Msg({ error, ok }: { error?: string; ok?: string }) {
  return (
    <>
      {error && <div className="error">{error}</div>}
      {ok && <div className="ok">{ok}</div>}
    </>
  );
}

function Table({ cols, rows }: { cols: string[]; rows: ReactNode[][] }) {
  return (
    <table>
      <thead>
        <tr>{cols.map((c) => <th key={c}>{c}</th>)}</tr>
      </thead>
      <tbody>
        {rows.map((r, i) => (
          <tr key={i}>{r.map((c, j) => <td key={j}>{c}</td>)}</tr>
        ))}
        {!rows.length && (
          <tr>
            <td colSpan={cols.length} className="muted">Nothing yet</td>
          </tr>
        )}
      </tbody>
    </table>
  );
}

// ---------- Scan & move ----------

type Kind = 'checkout' | 'checkin' | 'receive' | 'transfer' | 'consume';
interface Line {
  itemId: string;
  serialId?: string;
  label: string;
  tracking: 'bulk' | 'serialized';
  quantity: number;
}

function MovePage() {
  const [kind, setKind] = useState<Kind>('checkout');
  const [projects] = useLoad<any[]>('/projects');
  const [locations] = useLoad<any[]>('/locations');
  const [projectId, setProjectId] = useState('');
  const [fromId, setFromId] = useState('');
  const [toId, setToId] = useState('');
  const [code, setCode] = useState('');
  const [lines, setLines] = useState<Line[]>([]);
  const [msg, setMsg] = useState<{ error?: string; ok?: string }>({});

  const needsFrom = ['checkout', 'transfer', 'consume'].includes(kind);
  const needsTo = ['checkin', 'receive', 'transfer'].includes(kind);
  const needsProject = kind === 'checkout' || kind === 'checkin';

  async function scan(e: FormEvent) {
    e.preventDefault();
    if (!code.trim()) return;
    try {
      const r = await api<any>(`/lookup/${encodeURIComponent(code.trim())}`);
      if (r.type === 'location') {
        // Scanning a location label fills the relevant side.
        if (needsFrom) setFromId(r.location.id);
        else setToId(r.location.id);
        setMsg({ ok: `Location ${r.location.code}` });
      } else if (r.type === 'serial') {
        if (lines.some((l) => l.serialId === r.serial.id)) throw new Error('serial already scanned');
        setLines([...lines, { itemId: r.serial.item_id, serialId: r.serial.id, tracking: 'serialized', quantity: 1,
          label: `${r.serial.sku} ${r.serial.item_name} #${r.serial.serial_number}` }]);
        setMsg({});
      } else {
        const item = r.item;
        if (item.tracking === 'serialized') throw new Error(`${item.sku} is serialized: scan the unit's serial`);
        const existing = lines.find((l) => l.itemId === item.id && !l.serialId);
        if (existing) setLines(lines.map((l) => (l === existing ? { ...l, quantity: l.quantity + 1 } : l)));
        else setLines([...lines, { itemId: item.id, tracking: 'bulk', quantity: 1, label: `${item.sku} ${item.name}` }]);
        setMsg({});
      }
    } catch (err: any) {
      setMsg({ error: `${code}: ${err.message}` });
    }
    setCode('');
  }

  async function submit() {
    try {
      const r = await api<any>('/movements/batch', {
        body: {
          lines: lines.map((l) => ({
            kind, itemId: l.itemId, serialId: l.serialId ?? null, quantity: l.quantity,
            fromLocationId: needsFrom ? fromId : null, toLocationId: needsTo ? toId : null,
            projectId: needsProject ? projectId : null,
          })),
        },
      });
      setLines([]);
      const posted = r.results.filter((x: any) => x.posting).length;
      setMsg({ ok: `Recorded ${r.results.length} line(s)${posted ? `, ${posted} queued for billing` : ''}.` });
    } catch (err: any) {
      setMsg({ error: err.message });
    }
  }

  const ready = lines.length > 0 && (!needsFrom || fromId) && (!needsTo || toId) && (!needsProject || projectId) && getUser();
  const locSelect = (value: string, set: (v: string) => void) => (
    <select value={value} onChange={(e) => set(e.target.value)}>
      <option value="">Select location</option>
      {locations?.map((l) => <option key={l.id} value={l.id}>{l.code} {l.name}</option>)}
    </select>
  );

  return (
    <section>
      <h2>Scan &amp; move</h2>
      <div className="row">
        <select value={kind} onChange={(e) => setKind(e.target.value as Kind)}>
          <option value="checkout">Check out to project (bills it)</option>
          <option value="checkin">Check in from project</option>
          <option value="receive">Receive into stock</option>
          <option value="transfer">Transfer between locations</option>
          <option value="consume">Consume (no billing)</option>
        </select>
        {needsProject && (
          <select value={projectId} onChange={(e) => setProjectId(e.target.value)}>
            <option value="">Select project</option>
            {projects?.map((p) => (
              <option key={p.id} value={p.id}>
                [{p.source === 'jetbuilt' ? 'Jetbuilt' : 'RentalWorks'}] {p.number ?? ''} {p.name}
              </option>
            ))}
          </select>
        )}
        {needsFrom && <>From {locSelect(fromId, setFromId)}</>}
        {needsTo && <>To {locSelect(toId, setToId)}</>}
      </div>
      <form className="row" onSubmit={scan}>
        <input className="scan" autoFocus value={code} onChange={(e) => setCode(e.target.value)}
          placeholder="Scan barcode, serial, SKU or location" />
        <button type="submit">Add</button>
      </form>
      <Msg {...msg} />
      <Table
        cols={['Item', 'Qty', '']}
        rows={lines.map((l, i) => [
          l.label,
          l.tracking === 'serialized' ? 1 : (
            <input type="number" min={1} value={l.quantity} style={{ width: 80 }}
              onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, quantity: Number(e.target.value) } : x)))} />
          ),
          <button onClick={() => setLines(lines.filter((_, j) => j !== i))}>Remove</button>,
        ])}
      />
      <div className="row" style={{ marginTop: 12 }}>
        <button className="primary" disabled={!ready} onClick={submit}>Record {lines.length} line(s)</button>
        {!getUser() && <span className="muted">Enter your name as operator first.</span>}
      </div>
    </section>
  );
}

// ---------- Projects ----------

function ProjectsPage() {
  const [q, setQ] = useState('');
  const [projects, reload] = useLoad<any[]>(`/projects?all=true&q=${encodeURIComponent(q)}`);
  const [runs, reloadRuns] = useLoad<any[]>('/sync-runs');
  const [msg, setMsg] = useState<{ error?: string; ok?: string }>({});
  async function sync() {
    try {
      const r = await api<any[]>('/projects/sync', { method: 'POST' });
      setMsg({ ok: r.map((x) => `${x.source}: ${x.status}${x.error ? ` (${x.error})` : ''}`).join(' · ') });
    } catch (e: any) {
      setMsg({ error: e.message });
    }
    reload();
    reloadRuns();
  }
  return (
    <>
      <section>
        <h2>Projects (cached from Jetbuilt and RentalWorks)</h2>
        <div className="row">
          <input placeholder="Search" value={q} onChange={(e) => setQ(e.target.value)} />
          <button className="primary" onClick={sync}>Sync now</button>
        </div>
        <Msg {...msg} />
        <Table
          cols={['Source', 'Number', 'Name', 'Client', 'Status', 'Billable', 'Synced']}
          rows={(projects ?? []).map((p) => [
            <span className={`badge ${p.source}`}>{p.source}</span>, p.number, p.name, p.client_name, p.status,
            p.is_billable ? 'yes' : 'no', new Date(p.synced_at).toLocaleString(),
          ])}
        />
      </section>
      <section>
        <h2>Recent sync runs</h2>
        <Table
          cols={['Source', 'Started', 'Status', 'Counts', 'Error']}
          rows={(runs ?? []).map((r) => [r.source, new Date(r.started_at).toLocaleString(), r.status,
            JSON.stringify(r.counts), r.error])}
        />
      </section>
    </>
  );
}

// ---------- Items ----------

function ItemsPage() {
  const [q, setQ] = useState('');
  const [lowStock, setLowStock] = useState(false);
  const [items, reload] = useLoad<any[]>(`/items?q=${encodeURIComponent(q)}&lowStock=${lowStock}`);
  const [selected, setSelected] = useState<string | null>(null);
  const [form, setForm] = useState({ sku: '', name: '', tracking: 'bulk', barcode: '', reorderPoint: '' });
  const [msg, setMsg] = useState<{ error?: string; ok?: string }>({});

  async function create(e: FormEvent) {
    e.preventDefault();
    try {
      await api('/items', { body: { ...form, barcode: form.barcode || null,
        reorderPoint: form.reorderPoint ? Number(form.reorderPoint) : null } });
      setForm({ sku: '', name: '', tracking: 'bulk', barcode: '', reorderPoint: '' });
      setMsg({ ok: 'Item created' });
      reload();
    } catch (err: any) {
      setMsg({ error: err.message });
    }
  }

  return (
    <>
      <section>
        <h2>Items</h2>
        <div className="row">
          <input placeholder="Search SKU, name, model, barcode" value={q} onChange={(e) => setQ(e.target.value)} />
          <label><input type="checkbox" checked={lowStock} onChange={(e) => setLowStock(e.target.checked)} /> Low stock only</label>
        </div>
        <Table
          cols={['SKU', 'Name', 'Tracking', 'On hand', 'Reorder at', '']}
          rows={(items ?? []).map((i) => [i.sku, i.name, i.tracking, i.on_hand, i.reorder_point ?? '',
            <button onClick={() => setSelected(i.id)}>Details</button>])}
        />
      </section>
      {selected && <ItemDetail id={selected} onChange={reload} />}
      <section>
        <h2>New item</h2>
        <form className="row" onSubmit={create}>
          <input required placeholder="SKU" value={form.sku} onChange={(e) => setForm({ ...form, sku: e.target.value })} />
          <input required placeholder="Name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          <select value={form.tracking} onChange={(e) => setForm({ ...form, tracking: e.target.value })}>
            <option value="bulk">Bulk (count)</option>
            <option value="serialized">Serialized</option>
          </select>
          <input placeholder="Barcode" value={form.barcode} onChange={(e) => setForm({ ...form, barcode: e.target.value })} />
          <input placeholder="Reorder point" type="number" value={form.reorderPoint}
            onChange={(e) => setForm({ ...form, reorderPoint: e.target.value })} />
          <button className="primary">Create</button>
        </form>
        <Msg {...msg} />
      </section>
    </>
  );
}

function ItemDetail({ id, onChange }: { id: string; onChange: () => void }) {
  const [item, reload] = useLoad<any>(`/items/${id}`);
  const [serial, setSerial] = useState('');
  const [msg, setMsg] = useState<{ error?: string; ok?: string }>({});
  if (!item) return null;
  async function addSerial(e: FormEvent) {
    e.preventDefault();
    try {
      await api(`/items/${id}/serials`, { body: { serialNumber: serial, barcode: serial } });
      setSerial('');
      setMsg({ ok: 'Serial added. Receive it into a location from Scan & move.' });
      reload();
      onChange();
    } catch (err: any) {
      setMsg({ error: err.message });
    }
  }
  return (
    <section>
      <h2>{item.sku} · {item.name}</h2>
      <h3>Stock by location</h3>
      <Table cols={['Location', 'Qty']} rows={item.stock.map((s: any) => [`${s.code} ${s.name}`, s.quantity])} />
      {item.tracking === 'serialized' && (
        <>
          <h3>Serials</h3>
          <Table cols={['Serial', 'Status']} rows={item.serials.map((s: any) => [s.serial_number, s.status])} />
          <form className="row" onSubmit={addSerial} style={{ marginTop: 8 }}>
            <input required placeholder="New serial number" value={serial} onChange={(e) => setSerial(e.target.value)} />
            <button className="primary">Add serial</button>
          </form>
        </>
      )}
      <h3>External links</h3>
      <Table cols={['System', 'Type', 'External id']}
        rows={item.mappings.map((m: any) => [m.system, m.external_type, m.external_id])} />
      <Msg {...msg} />
    </section>
  );
}

// ---------- Locations ----------

function LocationsPage() {
  const [locations, reload] = useLoad<any[]>('/locations');
  const [form, setForm] = useState({ code: '', name: '', kind: 'warehouse' });
  const [msg, setMsg] = useState<{ error?: string; ok?: string }>({});
  async function create(e: FormEvent) {
    e.preventDefault();
    try {
      await api('/locations', { body: form });
      setForm({ code: '', name: '', kind: 'warehouse' });
      reload();
      setMsg({ ok: 'Location created' });
    } catch (err: any) {
      setMsg({ error: err.message });
    }
  }
  return (
    <section>
      <h2>Locations</h2>
      <Table cols={['Code', 'Name', 'Kind', 'Parent']}
        rows={(locations ?? []).map((l) => [l.code, l.name, l.kind, l.parent_code ?? ''])} />
      <form className="row" onSubmit={create} style={{ marginTop: 12 }}>
        <input required placeholder="Code (label)" value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value })} />
        <input required placeholder="Name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        <select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })}>
          {['warehouse', 'shelf', 'truck', 'jobsite', 'shop', 'other'].map((k) => <option key={k}>{k}</option>)}
        </select>
        <button className="primary">Add location</button>
      </form>
      <Msg {...msg} />
    </section>
  );
}

// ---------- History & audit ----------

function HistoryPage() {
  const [rows] = useLoad<any[]>('/movements?limit=200');
  return (
    <section>
      <h2>Movements</h2>
      <Table
        cols={['When', 'Kind', 'Item', 'Qty', 'From', 'To', 'Project', 'Billing', 'By']}
        rows={(rows ?? []).map((m) => [
          new Date(m.created_at).toLocaleString(), m.kind, `${m.sku}${m.serial_number ? ` #${m.serial_number}` : ''}`,
          m.quantity, m.from_code ?? '', m.to_code ?? '',
          m.project_name ? <><span className={`badge ${m.project_source}`}>{m.project_source}</span> {m.project_number} {m.project_name}</> : '',
          m.posting_status ? <span className={`badge ${m.posting_status}`}>{m.posting_status}</span> : '',
          m.performed_by,
        ])}
      />
    </section>
  );
}

function AuditPage() {
  const [rows] = useLoad<any[]>('/audit?limit=300');
  return (
    <section>
      <h2>Audit log</h2>
      <Table
        cols={['When', 'Actor', 'Action', 'Entity', 'Detail']}
        rows={(rows ?? []).map((a) => [
          new Date(a.at).toLocaleString(), a.actor, a.action, `${a.entity_type ?? ''} ${a.entity_id ?? ''}`,
          <code style={{ fontSize: 11 }}>{JSON.stringify(a.detail)}</code>,
        ])}
      />
    </section>
  );
}
