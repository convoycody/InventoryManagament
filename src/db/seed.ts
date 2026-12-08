// Demo data for local development: npm run seed
import { pool, query } from './pool.js';

const locations = [
  ['WH', 'Main warehouse', 'warehouse'],
  ['WH-A1', 'Shelf A1', 'shelf'],
  ['TRUCK-1', 'Install truck 1', 'truck'],
];
const items = [
  ['CBL-CAT6-1000', 'Cat6 cable, 1000ft box', 'bulk', 'CAT6BOX', 5],
  ['CONN-RJ45-100', 'RJ45 connectors, bag of 100', 'bulk', 'RJ45BAG', 10],
  ['PROJ-LASER-7K', '7K lumen laser projector', 'serialized', null, null],
];
const projects = [
  ['jetbuilt', 'demo-jb-1', 'JB-1001', 'Demo install: conference rooms', 'Acme Corp'],
  ['rentalworks', 'DEMO0001', 'RW-2001', 'Demo production: spring gala', 'Gala Events'],
];

for (const [code, name, kind] of locations)
  await query('INSERT INTO locations (code, name, kind) VALUES ($1,$2,$3) ON CONFLICT (code) DO NOTHING', [code, name, kind]);
for (const [sku, name, tracking, barcode, reorder] of items)
  await query(
    'INSERT INTO items (sku, name, tracking, barcode, reorder_point) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (sku) DO NOTHING',
    [sku, name, tracking, barcode, reorder],
  );
for (const [source, externalId, number, name, client] of projects)
  await query(
    `INSERT INTO external_projects (source, external_id, number, name, client_name, status, raw)
     VALUES ($1,$2,$3,$4,$5,'demo','{"demo":true}') ON CONFLICT (source, external_id) DO NOTHING`,
    [source, externalId, number, name, client],
  );
const [proj] = await query(`SELECT id FROM items WHERE sku = 'PROJ-LASER-7K'`);
for (const sn of ['LP-0001', 'LP-0002'])
  await query(
    `INSERT INTO serials (item_id, serial_number, barcode) VALUES ($1,$2,$2) ON CONFLICT DO NOTHING`,
    [proj.id, sn],
  );
console.log('seeded demo data (projects are marked demo; real ones come from sync)');
await pool.end();
