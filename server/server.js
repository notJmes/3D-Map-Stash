// Item Finder server: serves the web app and keeps everything in plain files
// under DATA_DIR (room.yml, items/*.yml, scans/*.splat).
import express from 'express';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..');
const DATA = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));
const PORT = Number(process.env.PORT || 8080);
const MAX_UPLOAD = Number(process.env.MAX_UPLOAD_MB || 2048) * 1024 * 1024;

const ITEMS = path.join(DATA, 'items');
const SCANS = path.join(DATA, 'scans');
const TRASH = path.join(DATA, 'trash');
const ROOM_FILE = path.join(DATA, 'room.yml');
const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

for (const d of [DATA, ITEMS, SCANS, TRASH]) fs.mkdirSync(d, { recursive: true });

// ---------- helpers ----------
const ID_RE = /^[a-z0-9][a-z0-9-]{0,80}$/;
const nowIso = () => new Date().toISOString();

function slug(s) {
  return String(s || 'item').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '').slice(0, 40) || 'item';
}
const newId = (base) => `${slug(base)}-${crypto.randomBytes(3).toString('hex')}`;

async function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tmp, text);
  await fsp.rename(tmp, file);
}

// Lists of plain values (coordinates, tags) are written inline: [x, y, z]
function yamlOut(obj, header) {
  const doc = new YAML.Document(obj);
  YAML.visit(doc, {
    Seq(_, node) { if (node.items.every((i) => YAML.isScalar(i))) node.flow = true; },
  });
  return (header ? `# ${header}\n` : '') + doc.toString({ lineWidth: 0, flowCollectionPadding: false });
}

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}
function vec3(v) {
  return Array.isArray(v) && v.length === 3 && v.every((x) => Number.isFinite(Number(x)))
    ? v.map((x) => +Number(x).toFixed(5)) : null;
}
function mat4(v) {
  return Array.isArray(v) && v.length === 16 && v.every((x) => Number.isFinite(Number(x)))
    ? v.map((x) => +Number(x).toFixed(7)) : null;
}
function view(v) {
  if (!v || typeof v !== 'object') return undefined;
  const pos = vec3(v.pos), target = vec3(v.target);
  return pos && target ? { pos, target } : undefined;
}
function tags(v) {
  const list = Array.isArray(v) ? v : String(v || '').split(',');
  return [...new Set(list.map((t) => String(t).trim()).filter(Boolean))].slice(0, 50);
}

// One write at a time for room.yml, so overlapping requests cannot lose an update.
let roomLock = Promise.resolve();
function withRoom(fn) {
  const run = roomLock.then(async () => {
    const room = await readRoom();
    const result = await fn(room);
    await writeAtomic(ROOM_FILE, yamlOut(room, 'Room settings and scans. Managed by Item Finder; safe to edit by hand while it is stopped.'));
    return result;
  });
  roomLock = run.catch(() => {});
  return run;
}

async function readRoom() {
  let room = {};
  try {
    room = YAML.parse(await fsp.readFile(ROOM_FILE, 'utf8')) || {};
  } catch (e) {
    if (e.code !== 'ENOENT') throw new Error(`room.yml could not be read: ${e.message}`);
  }
  room.name ??= 'My Room';
  room.scans = Array.isArray(room.scans) ? room.scans : [];
  for (const s of room.scans) {
    s.transform = mat4(s.transform) || IDENTITY.slice();
  }
  // Register any .splat file dropped into data/scans by hand.
  const listed = new Set(room.scans.map((s) => s.file));
  for (const f of (await fsp.readdir(SCANS)).sort()) {
    if (!f.endsWith('.splat') || listed.has(f)) continue;
    const st = await fsp.stat(path.join(SCANS, f));
    room.scans.push({
      id: slug(f.replace(/\.splat$/, '')), file: f, name: f, uploaded: st.mtime.toISOString(),
      splats: Math.floor(st.size / 32), transform: IDENTITY.slice(), aligned: false,
    });
  }
  if (!room.activeScan || !room.scans.some((s) => s.id === room.activeScan)) {
    room.activeScan = room.scans[0]?.id ?? null;
  }
  return room;
}

async function readItems() {
  const items = [], warnings = [];
  for (const f of (await fsp.readdir(ITEMS)).sort()) {
    if (!/\.ya?ml$/.test(f)) continue;
    try {
      const it = YAML.parse(await fsp.readFile(path.join(ITEMS, f), 'utf8'));
      if (!it || typeof it !== 'object' || !vec3(it.position)) throw new Error('missing position: [x, y, z]');
      it.id = f.replace(/\.ya?ml$/, '');
      it.tags = tags(it.tags);
      items.push(it);
    } catch (e) {
      warnings.push(`items/${f}: ${e.message}`);
    }
  }
  return { items, warnings };
}

function cleanItem(body, prev = {}) {
  const name = String(body.name ?? prev.name ?? '').trim();
  if (!name) throw httpError(400, 'An item needs a name.');
  const position = vec3(body.position) || vec3(prev.position);
  if (!position) throw httpError(400, 'An item needs a position [x, y, z].');
  const out = {
    ...prev, // keep any extra keys someone added by hand
    name,
    tags: tags(body.tags ?? prev.tags),
    place: String(body.place ?? prev.place ?? '').trim(),
    notes: String(body.notes ?? prev.notes ?? '').trim(),
    position,
    radius: Math.min(5, Math.max(0.005, num(body.radius ?? prev.radius, 0.06))),
  };
  const v = view(body.view) ?? view(prev.view);
  if (v) out.view = v; else delete out.view;
  if (body.scan ?? prev.scan) out.scan = String(body.scan ?? prev.scan);
  out.created = prev.created || nowIso();
  out.updated = nowIso();
  delete out.id;
  return out;
}

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// ---------- app ----------
const app = express();
app.disable('x-powered-by');

app.get('/api/health', (_req, res) => res.json({ ok: true }));

app.get('/api/state', wrap(async (_req, res) => {
  const room = await roomLock.then(readRoom);
  const { items, warnings } = await readItems();
  res.json({ room, items, warnings });
}));

app.put('/api/room', express.json(), wrap(async (req, res) => {
  const room = await withRoom(async (room) => {
    if (typeof req.body.name === 'string' && req.body.name.trim()) room.name = req.body.name.trim().slice(0, 80);
    if ('home' in req.body) {
      const v = view(req.body.home);
      if (v) room.home = v; else delete room.home;
    }
    return room;
  });
  res.json(room);
}));

// ---- items ----
app.post('/api/items', express.json(), wrap(async (req, res) => {
  const item = cleanItem(req.body);
  const id = newId(item.name);
  await writeAtomic(path.join(ITEMS, `${id}.yml`), yamlOut(item));
  res.status(201).json({ id, ...item });
}));

function itemFile(id) {
  if (!ID_RE.test(id)) throw httpError(400, 'Bad item id.');
  for (const ext of ['yml', 'yaml']) {
    const f = path.join(ITEMS, `${id}.${ext}`);
    if (fs.existsSync(f)) return f;
  }
  throw httpError(404, 'No such item.');
}

app.put('/api/items/:id', express.json(), wrap(async (req, res) => {
  const file = itemFile(req.params.id);
  const prev = YAML.parse(await fsp.readFile(file, 'utf8')) || {};
  const item = cleanItem(req.body, prev);
  await writeAtomic(file, yamlOut(item));
  res.json({ id: req.params.id, ...item });
}));

app.delete('/api/items/:id', wrap(async (req, res) => {
  const file = itemFile(req.params.id);
  // Deleted items go to data/trash so a slip of the finger is recoverable.
  await fsp.rename(file, path.join(TRASH, `${Date.now()}-${path.basename(file)}`));
  res.json({ ok: true });
}));

// ---- scans ----
// The browser converts .ply/.spz/.splat to the 32-byte .splat layout before upload,
// so the body here is always raw .splat bytes.
app.post('/api/scans', wrap(async (req, res) => {
  const len = Number(req.headers['content-length'] || 0);
  if (len > MAX_UPLOAD) throw httpError(413, 'Scan is larger than MAX_UPLOAD_MB.');
  const name = String(req.query.name || 'scan').slice(0, 120);
  const id = `scan-${new Date().toISOString().slice(0, 10)}-${crypto.randomBytes(3).toString('hex')}`;
  const file = `${id}.splat`;
  const tmp = path.join(SCANS, `${file}.part`);
  let size = 0;
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(tmp);
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_UPLOAD) { req.destroy(); reject(httpError(413, 'Scan too large.')); }
    });
    req.on('error', reject);
    out.on('error', reject);
    out.on('finish', resolve);
    req.pipe(out);
  }).catch(async (e) => { await fsp.rm(tmp, { force: true }); throw e; });
  if (size === 0 || size % 32 !== 0) {
    await fsp.rm(tmp, { force: true });
    throw httpError(400, 'Upload is not a valid .splat buffer.');
  }
  const scan = await withRoom(async (room) => {
    // Move the file in only after room.yml was read, so it is not also picked up
    // as a hand-dropped scan.
    await fsp.rename(tmp, path.join(SCANS, file));
    const s = { id, file, name, uploaded: nowIso(), splats: size / 32, transform: IDENTITY.slice(), aligned: false };
    room.scans.push(s);
    if (!room.activeScan) room.activeScan = id;
    return s;
  });
  res.status(201).json(scan);
}));

function findScan(room, id) {
  const s = room.scans.find((x) => x.id === id);
  if (!s) throw httpError(404, 'No such scan.');
  return s;
}

app.patch('/api/scans/:id', express.json(), wrap(async (req, res) => {
  const scan = await withRoom(async (room) => {
    const s = findScan(room, req.params.id);
    if ('transform' in req.body) {
      const m = mat4(req.body.transform);
      if (!m) throw httpError(400, 'transform must be 16 numbers.');
      s.transform = m;
      s.aligned = true;
    }
    if (typeof req.body.name === 'string' && req.body.name.trim()) s.name = req.body.name.trim().slice(0, 120);
    return s;
  });
  res.json(scan);
}));

app.post('/api/scans/:id/activate', wrap(async (req, res) => {
  const room = await withRoom(async (room) => {
    const s = findScan(room, req.params.id);
    room.activeScan = s.id;
    return room;
  });
  res.json(room);
}));

app.delete('/api/scans/:id', wrap(async (req, res) => {
  const file = await withRoom(async (room) => {
    const s = findScan(room, req.params.id);
    if (room.activeScan === s.id) throw httpError(409, 'Switch to another scan before deleting this one.');
    room.scans = room.scans.filter((x) => x !== s);
    return s.file;
  });
  await fsp.rename(path.join(SCANS, file), path.join(TRASH, `${Date.now()}-${file}`)).catch(() => {});
  res.json({ ok: true });
}));

// ---- static ----
app.use('/scans', express.static(SCANS, { index: false, maxAge: '1h' }));
app.use('/vendor/three', express.static(path.join(ROOT, 'node_modules/three'), { maxAge: '7d' }));
app.use('/vendor/minisearch', express.static(path.join(ROOT, 'node_modules/minisearch/dist'), { maxAge: '7d' }));
app.use(express.static(path.join(ROOT, 'public'), { maxAge: 0 }));

app.use((err, _req, res, _next) => {
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: err.message || 'Server error' });
});

app.listen(PORT, () => console.log(`Item Finder on http://0.0.0.0:${PORT}  (data: ${DATA})`));
