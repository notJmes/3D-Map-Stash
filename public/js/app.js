import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import MiniSearch from 'minisearch';
import { SplatScan } from './splat.js';
import { scanFileToSplat } from './loaders.js';
import { autoAlign, refine, fitSimilarity } from './align.js';

// ------------------------------------------------------------------ utils
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const coarse = matchMedia('(pointer: coarse)').matches;
const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
const fmtDate = (s) => (s ? new Date(s).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '');
const v3 = (a) => new THREE.Vector3().fromArray(a);
const round = (a) => a.map((x) => +x.toFixed(4));

async function api(method, url, body) {
  const res = await fetch(url, {
    method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

let toastTimer = 0;
function toast(msg, err = false) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.toggle('err', err);
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), err ? 5000 : 2600);
}
const fail = (e) => { console.error(e); toast(e.message || String(e), true); };

// ------------------------------------------------------------------ state
const S = {
  room: null, items: [], warnings: [],
  scan: null,            // SplatScan currently shown as the room
  mode: 'view',          // view | tag | move | align
  selected: null,        // item id
  temp: null,            // {position, radius} while placing a new tag
  editing: null,         // item being edited (for move)
  matches: null,         // Set of item ids matching the search box
  showPins: true,
  bounds: new THREE.Box3(new THREE.Vector3(-1, -1, -1), new THREE.Vector3(1, 1, 1)),
  diag: 3,
  align: null,
};

// ------------------------------------------------------------------ three
const canvas = $('c');
let renderer;
try {
  renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: false, powerPreference: 'high-performance' });
} catch (e) {
  $('loadText').textContent = 'This browser could not start 3D graphics (WebGL 2 is needed).';
  throw e;
}
renderer.setClearColor(0x0e0d0c, 1);
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(55, 1, 0.01, 500);
camera.position.set(1, 1, 1);
const controls = new OrbitControls(camera, canvas);
Object.assign(controls, {
  enableDamping: true, dampingFactor: 0.09, rotateSpeed: coarse ? 0.7 : 0.8, zoomSpeed: 0.9, panSpeed: 0.8,
  zoomToCursor: true, screenSpacePanning: true, minPolarAngle: 0.02, maxPolarAngle: Math.PI * 0.97,
});
controls.touches = { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN };
let needsRender = true;
controls.addEventListener('change', () => { needsRender = true; });

// Selection sphere that shows a tag's size.
const sphere = new THREE.Group();
sphere.add(new THREE.Mesh(new THREE.SphereGeometry(1, 32, 16),
  new THREE.MeshBasicMaterial({ color: 0xff7a45, transparent: true, opacity: 0.12, depthTest: false, depthWrite: false })));
sphere.add(new THREE.LineSegments(new THREE.WireframeGeometry(new THREE.SphereGeometry(1, 16, 8)),
  new THREE.LineBasicMaterial({ color: 0xff7a45, transparent: true, opacity: 0.35, depthTest: false })));
sphere.renderOrder = 20; sphere.children.forEach((c) => (c.renderOrder = 20));
sphere.visible = false;
scene.add(sphere);

function resize() {
  const w = innerWidth, h = innerHeight;
  renderer.setPixelRatio(Math.min(devicePixelRatio || 1, coarse ? 1.5 : 2));
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.fov = w < h ? 68 : 55;
  camera.updateProjectionMatrix();
  const W = renderer.domElement.width, H = renderer.domElement.height;
  for (const s of allScans()) s.setViewport(W, H, camera);
  needsRender = true;
}
addEventListener('resize', resize);

function allScans() {
  const list = [];
  if (S.scan) list.push(S.scan);
  if (S.align?.moving && S.align.moving !== S.scan) list.push(S.align.moving);
  return list;
}

// ------------------------------------------------------------------ camera moves
let fly = null;
function flyTo(pos, target, ms = 900) {
  const p1 = pos.clone ? pos.clone() : v3(pos), t1 = target.clone ? target.clone() : v3(target);
  if (reduced) { camera.position.copy(p1); controls.target.copy(t1); controls.update(); needsRender = true; return; }
  fly = { p0: camera.position.clone(), t0: controls.target.clone(), p1, t1, start: performance.now(), ms };
}
function stepFly(now) {
  if (!fly) return;
  const t = Math.min(1, (now - fly.start) / fly.ms);
  const e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
  camera.position.lerpVectors(fly.p0, fly.p1, e);
  controls.target.lerpVectors(fly.t0, fly.t1, e);
  if (t >= 1) fly = null;
  needsRender = true;
}

function defaultHome() {
  const c = S.bounds.getCenter(new THREE.Vector3()), s = S.bounds.getSize(new THREE.Vector3());
  return { pos: [c.x + s.x * 0.35, c.y + s.y * 0.9 + S.diag * 0.15, c.z + s.z * 0.9], target: c.toArray() };
}
function goHome() {
  const h = S.room?.home || defaultHome();
  flyTo(v3(h.pos), v3(h.target));
}
function goTop() {
  const c = S.bounds.getCenter(new THREE.Vector3());
  flyTo(new THREE.Vector3(c.x, S.bounds.max.y + S.diag * 0.6, c.z + S.diag * 0.02), c);
}
function focusOn(point, dist) {
  const off = camera.position.clone().sub(controls.target);
  off.setLength(dist ?? THREE.MathUtils.clamp(off.length() * 0.6, S.diag * 0.06, S.diag * 0.5));
  flyTo(point.clone().add(off), point, 700);
}

function applyBounds() {
  S.bounds = S.scan ? S.scan.worldBounds() : new THREE.Box3(new THREE.Vector3(-1, -1, -1), new THREE.Vector3(1, 1, 1));
  S.diag = S.bounds.getSize(new THREE.Vector3()).length() || 1;
  camera.near = S.diag * 0.002; camera.far = S.diag * 60; camera.updateProjectionMatrix();
  controls.minDistance = S.diag * 0.01; controls.maxDistance = S.diag * 2.5;
}

// ------------------------------------------------------------------ loading
async function fetchScan(file, label) {
  const res = await fetch(`/scans/${encodeURIComponent(file)}`);
  if (!res.ok) throw new Error(`Scan file ${file} is missing from data/scans.`);
  const total = +res.headers.get('content-length') || 0;
  const reader = res.body.getReader();
  const chunks = []; let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value); got += value.length;
    label(total ? `Loading scan… ${Math.round((got / total) * 100)}%` : `Loading scan… ${(got / 1e6).toFixed(1)} MB`);
  }
  const buf = new Uint8Array(got);
  let o = 0; for (const c of chunks) { buf.set(c, o); o += c.length; }
  return buf.buffer;
}

function setActiveScan(scan, meta) {
  if (S.scan && S.scan !== scan) S.scan.dispose();
  S.scan = scan;
  scan.setMatrix(meta.transform);
  scan.mesh.visible = true;
  if (!scan.root.parent) scene.add(scan.root);
  applyBounds();
  resize();
  scan.sort(camera, true);
}

async function loadState() {
  const st = await api('GET', '/api/state');
  S.room = st.room; S.items = st.items; S.warnings = st.warnings || [];
  if (S.warnings.length) toast(`${S.warnings.length} item file(s) could not be read. See Scans panel.`, true);
  $('roomName').textContent = S.room.name;
  document.title = `${S.room.name} · Item Finder`;
  indexItems();
  renderPins();
}

function activeMeta() { return S.room?.scans.find((s) => s.id === S.room.activeScan) || null; }

async function boot() {
  try {
    await loadState();
    const meta = activeMeta();
    if (!meta) {
      $('loader').classList.add('done');
      $('roomSub').textContent = 'No scan yet';
      showScans();
      setHint('Upload a <b>.ply</b>, <b>.splat</b> or <b>.spz</b> scan of your room to begin.', true);
      return;
    }
    const buf = await fetchScan(meta.file, (t) => ($('loadText').textContent = t));
    $('loadText').textContent = 'Building scene…';
    await new Promise((r) => setTimeout(r, 30));
    const scan = new SplatScan(buf, () => {
      needsRender = true;
      if (!$('loader').classList.contains('done')) { $('loader').classList.add('done'); introHint(); }
    });
    setActiveScan(scan, meta);
    const h = S.room.home || defaultHome();
    camera.position.copy(v3(h.pos)); controls.target.copy(v3(h.target)); controls.update();
    updateSubtitle();
  } catch (e) {
    console.error(e);
    $('loadText').textContent = e.message || 'The room could not be loaded. Try reloading the page.';
    $('loader').querySelector('.track').style.display = 'none';
  }
}

function updateSubtitle() {
  const m = activeMeta();
  $('roomSub').textContent = m ? `${S.items.length} item${S.items.length === 1 ? '' : 's'} tagged · scan from ${fmtDate(m.uploaded)}` : 'No scan yet';
  $('itemCount').textContent = S.items.length;
}

// ------------------------------------------------------------------ search
let mini;
function indexItems() {
  mini = new MiniSearch({
    fields: ['name', 'tags', 'place', 'notes'],
    storeFields: ['name'],
    extractField: (doc, f) => (f === 'tags' ? (doc.tags || []).join(' ') : doc[f] ?? ''),
    searchOptions: { boost: { name: 3, tags: 2, place: 1.5 }, prefix: true, fuzzy: 0.2 },
  });
  mini.addAll(S.items);
  updateSubtitle();
}
function search(q) {
  q = q.trim();
  if (!q) return [];
  let r = mini.search(q, { combineWith: 'AND' });
  if (!r.length) r = mini.search(q, { combineWith: 'OR' });
  return r.slice(0, 12);
}
function highlight(text, terms) {
  let out = esc(text);
  for (const t of terms.sort((a, b) => b.length - a.length)) {
    if (t.length < 2) continue;
    out = out.replace(new RegExp(`(${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'ig'), '<mark>$1</mark>');
  }
  return out;
}

const qEl = $('q'), resEl = $('results');
let resultIds = [], activeRes = -1;
function renderResults() {
  const q = qEl.value;
  const res = search(q);
  resultIds = res.map((r) => r.id);
  S.matches = q.trim() ? new Set(resultIds) : null;
  renderPins();
  if (!q.trim()) { resEl.hidden = true; qEl.setAttribute('aria-expanded', 'false'); return; }
  activeRes = res.length ? 0 : -1;
  resEl.innerHTML = res.length ? res.map((r, i) => {
    const it = S.items.find((x) => x.id === r.id);
    const sub = [it.place, (it.tags || []).join(', ')].filter(Boolean).join(' · ');
    return `<li role="option" id="res-${i}" data-id="${esc(r.id)}" aria-selected="${i === 0}">
      <div class="nm">${highlight(it.name, r.terms)}</div>${sub ? `<div class="sub">${highlight(sub, r.terms)}</div>` : ''}</li>`;
  }).join('') : `<li class="empty">Nothing tagged matches “${esc(q.trim())}”.</li>`;
  resEl.hidden = false;
  qEl.setAttribute('aria-expanded', 'true');
}
function moveActive(d) {
  const lis = [...resEl.querySelectorAll('li[data-id]')];
  if (!lis.length) return;
  activeRes = (activeRes + d + lis.length) % lis.length;
  lis.forEach((li, i) => li.setAttribute('aria-selected', i === activeRes));
  lis[activeRes].scrollIntoView({ block: 'nearest' });
}
function chooseResult(id) {
  resEl.hidden = true;
  qEl.blur();
  selectItem(id, { fly: true });
}
qEl.addEventListener('input', renderResults);
qEl.addEventListener('focus', () => { if (qEl.value.trim()) renderResults(); });
qEl.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown') { e.preventDefault(); moveActive(1); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); moveActive(-1); }
  else if (e.key === 'Enter') { const id = resultIds[Math.max(0, activeRes)]; if (id) chooseResult(id); }
  else if (e.key === 'Escape') { qEl.value = ''; renderResults(); qEl.blur(); }
});
resEl.addEventListener('pointerdown', (e) => {
  const li = e.target.closest('li[data-id]');
  if (li) { e.preventDefault(); chooseResult(li.dataset.id); }
});
document.addEventListener('pointerdown', (e) => { if (!e.target.closest('.search')) resEl.hidden = true; });

// ------------------------------------------------------------------ pins
const pinsEl = $('pins');
let pinList = []; // {el, pos: Vector3}

function groupItems() {
  const groups = [];
  for (const it of S.items) {
    const p = v3(it.position);
    const g = groups.find((g) => g.pos.distanceTo(p) < Math.max(Math.min(g.radius, it.radius || 0.05) * 0.6, S.diag * 0.004));
    if (g) { g.items.push(it); g.radius = Math.max(g.radius, it.radius || 0.05); }
    else groups.push({ pos: p, radius: it.radius || 0.05, items: [it] });
  }
  return groups;
}

function renderPins() {
  pinsEl.innerHTML = '';
  pinList = [];
  pinsEl.classList.toggle('off', !S.showPins);
  if (S.align) return renderPairPins();
  const groups = groupItems();
  for (const g of groups) {
    const ids = g.items.map((i) => i.id);
    const el = document.createElement('div');
    el.className = 'pin';
    const isSel = ids.includes(S.selected) && !S.temp;
    const isMatch = S.matches && ids.some((id) => S.matches.has(id));
    if (isSel) el.classList.add('sel');
    if (isMatch) el.classList.add('match');
    if (S.matches && !isMatch && !isSel) el.classList.add('dim');
    if (S.editing && ids.includes(S.editing.id) && S.temp) el.classList.add('dim');
    const label = g.items.length === 1 ? g.items[0].name : `${g.items.length} items · ${g.items.map((i) => i.name).join(', ')}`;
    el.innerHTML = `<span class="dot"></span>${g.items.length > 1 ? `<span class="n">${g.items.length}</span>` : ''}<span class="lbl">${esc(label)}</span>`;
    el.title = label;
    el.setAttribute('role', 'button');
    el.tabIndex = 0;
    const open = (e) => {
      e.stopPropagation();
      if (S.mode !== 'view') return;
      const id = ids.includes(S.selected) ? S.selected : ids[0];
      selectItem(id, { fly: true });
    };
    el.addEventListener('click', open);
    el.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') open(e); });
    pinsEl.appendChild(el);
    pinList.push({ el, pos: g.pos });
  }
  if (S.temp) {
    const el = document.createElement('div');
    el.className = 'pin temp';
    el.innerHTML = `<span class="dot"></span><span class="lbl">${esc(S.editing ? `${S.editing.name} (new spot)` : 'New tag')}</span>`;
    pinsEl.appendChild(el);
    pinList.push({ el, pos: v3(S.temp.position) });
  }
  updateSphere();
  positionPins();
}

const _p = new THREE.Vector3();
function positionPins() {
  const w = innerWidth, h = innerHeight;
  for (const p of pinList) {
    const pos = typeof p.pos === 'function' ? p.pos() : p.pos;
    _p.copy(pos).project(camera);
    if (_p.z > 1 || _p.z < -1 || Math.abs(_p.x) > 1.2 || Math.abs(_p.y) > 1.2) { p.el.style.display = 'none'; continue; }
    p.el.style.display = '';
    p.el.style.transform = `translate(${((_p.x + 1) / 2) * w}px, ${((1 - _p.y) / 2) * h}px) translate(-7px, -50%)`;
  }
}

function updateSphere() {
  let c = null, r = 0;
  if (S.temp) { c = S.temp.position; r = S.temp.radius; }
  else if (S.selected) { const it = S.items.find((i) => i.id === S.selected); if (it) { c = it.position; r = it.radius || 0.05; } }
  sphere.visible = !!c && !S.align;
  if (c) { sphere.position.fromArray(c); sphere.scale.setScalar(r); }
  needsRender = true;
}

// ------------------------------------------------------------------ hints & modes
let introTimer = 0;
function setHint(html, mode = false) {
  const h = $('hint');
  h.innerHTML = html;
  h.classList.toggle('mode', mode);
  h.classList.toggle('gone', !html);
}
function introHint() {
  setHint(coarse
    ? '<b>Drag</b> to look around · <b>pinch</b> to zoom · <b>double-tap</b> to focus<br>Tap <b>+ Tag item</b> to mark where something is'
    : '<b>Drag</b> to look around · <b>scroll</b> to zoom · <b>double-click</b> to focus<br><b>+ Tag item</b> (T) to mark where something is · <b>/</b> to search');
  introTimer = setTimeout(() => { if (S.mode === 'view') setHint(''); }, 9000);
}
function setMode(m) {
  clearTimeout(introTimer);
  S.mode = m;
  document.body.classList.toggle('picking', m === 'tag' || m === 'move' || m === 'pairs');
  $('bTag').setAttribute('aria-pressed', m === 'tag');
  if (m === 'tag') setHint(`${coarse ? 'Tap' : 'Click'} where the item is kept. <b>Esc</b> to cancel.`, true);
  else if (m === 'move') setHint(`${coarse ? 'Tap' : 'Click'} the new spot for <b>${esc(S.editing?.name)}</b>. <b>Esc</b> to cancel.`, true);
  else if (m === 'view') setHint('');
}

// ------------------------------------------------------------------ picking
const raycaster = new THREE.Raycaster();
function rayAt(x, y) {
  raycaster.setFromCamera(new THREE.Vector2((x / innerWidth) * 2 - 1, -(y / innerHeight) * 2 + 1), camera);
  return raycaster;
}
function pickOn(scan, x, y) { return scan ? scan.pick(rayAt(x, y)) : null; }

function onTap(x, y) {
  if (S.mode === 'tag' || S.mode === 'move') {
    const p = pickOn(S.scan, x, y);
    if (!p) { toast('No surface found there. Zoom in closer and try again.'); return; }
    const radius = S.temp?.radius ?? S.editing?.radius ?? S.diag * 0.02;
    S.temp = { position: round(p.toArray()), radius };
    renderPins();
    if (panelKind === 'form' && panel.classList.contains('min')) { S.pickPrompt?.(); return; } // phone: form tucked away
    if (S.mode === 'tag' && panelKind === 'form') return; // keep what was typed; just move the tag
    if (S.mode === 'tag') showItemForm({ position: S.temp.position, radius });
    else confirmMove();
    return;
  }
  if (S.mode === 'pairs') return pairTap(x, y);
}
function onDoubleTap(x, y) {
  if (S.mode === 'pairs') return;
  const target = S.align ? (S.align.moving.mesh.visible || S.align.moving.points?.visible ? S.align.moving : S.align.ref) : S.scan;
  const p = pickOn(target, x, y);
  if (!p) return;
  const clamped = S.bounds.clone().expandByScalar(S.diag * 0.2).clampPoint(p, p);
  focusOn(clamped);
}

let downX = 0, downY = 0, downT = 0, lastTap = 0, lastTapX = 0, lastTapY = 0, pointers = 0;
canvas.addEventListener('pointerdown', (e) => {
  pointers++; downX = e.clientX; downY = e.clientY; downT = e.timeStamp; fly = null;
  if (S.mode === 'view') setHint('');
});
addEventListener('pointerup', (e) => {
  pointers = Math.max(0, pointers - 1);
  if (e.target !== canvas || Math.hypot(e.clientX - downX, e.clientY - downY) > 8 || e.timeStamp - downT > 450 || e.button > 0) return;
  if (e.pointerType === 'touch' && e.timeStamp - lastTap < 320 && Math.hypot(e.clientX - lastTapX, e.clientY - lastTapY) < 30) {
    lastTap = 0; onDoubleTap(e.clientX, e.clientY); return;
  }
  lastTap = e.timeStamp; lastTapX = e.clientX; lastTapY = e.clientY;
  onTap(e.clientX, e.clientY);
});
addEventListener('pointercancel', () => { pointers = Math.max(0, pointers - 1); });
canvas.addEventListener('dblclick', (e) => onDoubleTap(e.clientX, e.clientY));
canvas.addEventListener('wheel', () => { fly = null; }, { passive: true });

// ------------------------------------------------------------------ panel
const panel = $('panel'), body = $('panelBody');
let panelKind = null;
// On phones the panel is a bottom sheet that covers much of the room, so it can be
// tucked away behind a slim bar (by hand, or automatically while picking a spot).
const sheetQ = matchMedia('(max-width: 720px)');
const isSheet = () => sheetQ.matches;
let peekAction = null;
function minimizeSheet(text, label = 'Show', action = null) {
  if (panel.hidden) return;
  panel.classList.add('min');
  document.body.classList.add('sheet-min');
  $('peekText').innerHTML = text;
  $('peekBtn').textContent = label;
  $('peek').classList.toggle('mode', !!action);
  $('peek').hidden = false;
  peekAction = action;
}
function restoreSheet() {
  panel.classList.remove('min');
  document.body.classList.remove('sheet-min');
  $('peek').hidden = true;
  peekAction = null;
}
$('panelMin').onclick = () => minimizeSheet(`<b>${esc(body.querySelector('h2')?.textContent || 'Panel')}</b> hidden`);
$('peekBtn').onclick = () => (peekAction ? peekAction() : restoreSheet());
sheetQ.addEventListener('change', () => { if (!sheetQ.matches && panel.classList.contains('min')) (peekAction || restoreSheet)(); });

function openPanel(kind, html) {
  restoreSheet();
  panelKind = kind;
  body.innerHTML = html;
  panel.hidden = false;
  panel.scrollTop = 0;
}
function closePanel() {
  if (S.align) return cancelAlign();
  restoreSheet();
  panel.hidden = true; panelKind = null;
  if (S.mode === 'tag' || S.mode === 'move') { S.temp = null; S.editing = null; setMode('view'); }
  S.temp = null;
  renderPins();
}
$('panelClose').onclick = closePanel;

// ---------- item form
function showItemForm({ item, position, radius, place }) {
  const it = item || {};
  const r = radius ?? it.radius ?? S.diag * 0.02;
  const minR = S.diag * 0.003, maxR = S.diag * 0.2;
  const toSlider = (v) => Math.round((Math.log(v / minR) / Math.log(maxR / minR)) * 100);
  const fromSlider = (s) => minR * Math.pow(maxR / minR, s / 100);
  openPanel('form', `
    <h2>${item ? 'Edit item' : 'Tag an item'}</h2>
    <p class="muted">${item ? 'Change the details, or move its tag.' : 'Describe what you keep here.'}</p>
    <form id="itemForm" autocomplete="off">
      <label for="fName">What is it?</label>
      <input type="text" id="fName" required maxlength="120" placeholder="e.g. Black pen" value="${esc(it.name)}">
      <label for="fTags">Keywords <span class="muted">(comma separated)</span></label>
      <input type="text" id="fTags" placeholder="e.g. stationery, writing, office" value="${esc((it.tags || []).join(', '))}">
      <label for="fPlace">Where exactly?</label>
      <input type="text" id="fPlace" placeholder="e.g. Blue box, second shelf" value="${esc(it.place ?? place ?? '')}">
      <label for="fNotes">Notes</label>
      <textarea id="fNotes" placeholder="Anything else worth remembering">${esc(it.notes)}</textarea>
      <label for="fSize">Tag size <span class="muted" id="fSizeV"></span></label>
      <input type="range" id="fSize" min="0" max="100" value="${toSlider(r)}">
      <div class="row" style="margin-top:16px">
        <button type="submit" class="btn primary">${item ? 'Save changes' : 'Save tag'}</button>
        <button type="button" class="btn" id="fCancel">Cancel</button>
        ${item || isSheet() ? `<span style="flex:1"></span><button type="button" class="btn" id="fMove">${item ? 'Move tag' : 'Change spot'}</button>` : ''}
      </div>
      ${item ? '<div class="row" style="margin-top:8px"><button type="button" class="btn danger small" id="fDel">Delete item</button></div>' : ''}
    </form>`);
  const size = $('fSize');
  const showSize = () => {
    const v = fromSlider(+size.value);
    $('fSizeV').textContent = `(${v < 1 ? `${Math.round(v * 100)} cm` : `${v.toFixed(2)} m`} radius, if the scan is in metres)`;
    if (S.temp) S.temp.radius = v; else if (item) { item.radius = v; }
    updateSphere();
  };
  size.oninput = showSize; showSize();
  if (item && !S.temp) { S.selected = item.id; updateSphere(); }
  if (!(item && isSheet())) $('fName').focus(); // don't pop the phone keyboard over the room when editing
  $('fCancel').onclick = () => {
    if (item) { item.radius = it._origRadius ?? item.radius; showSpot(item.id); } else closePanel();
    S.temp = null; S.editing = null; setMode('view'); renderPins();
  };
  if (isSheet()) $('fMove').onclick = () => pickSpotFromForm(item);
  if (item) {
    it._origRadius ??= it.radius;
    if (!isSheet()) $('fMove').onclick = () => { S.editing = item; setMode('move'); };
    $('fDel').onclick = () => deleteItem(item);
  }
  $('itemForm').onsubmit = async (e) => {
    e.preventDefault();
    const payload = {
      name: $('fName').value, tags: $('fTags').value, place: $('fPlace').value, notes: $('fNotes').value,
      radius: fromSlider(+size.value),
      position: S.temp?.position || position || it.position,
      scan: S.room.activeScan,
    };
    payload.view = viewFor(v3(payload.position), payload.radius);
    try {
      const saved = item ? await api('PUT', `/api/items/${item.id}`, payload) : await api('POST', '/api/items', payload);
      delete it._origRadius;
      const i = S.items.findIndex((x) => x.id === saved.id);
      if (i >= 0) S.items[i] = saved; else S.items.push(saved);
      S.temp = null; S.editing = null;
      setMode('view');
      indexItems();
      if (qEl.value.trim()) renderResults();
      selectItem(saved.id, { fly: false });
      toast(item ? 'Saved.' : `Tagged “${saved.name}”.`);
    } catch (err) { fail(err); }
  };
}

/** Phones: tuck the form away so the room is visible, let the user tap the spot
 *  (as many times as they like), then bring the form back with its text intact. */
function pickSpotFromForm(item) {
  const name = esc(item?.name || $('fName').value.trim() || 'the item');
  let tapped = false;
  if (item) { S.editing = item; setMode('move'); } else setMode('tag');
  const prompt = () => minimizeSheet(tapped
    ? `Spot set for <b>${name}</b>. Tap again to adjust.`
    : `Tap ${item ? 'the new' : 'a different'} spot for <b>${name}</b>.`, 'Done', done);
  const done = () => {
    S.pickPrompt = null;
    restoreSheet();
    if (item) { setMode('view'); S.editing = item; if (tapped) toast('New spot set. Save changes to keep it.'); }
    else setMode('tag');
    renderPins();
  };
  S.pickPrompt = () => { tapped = true; prompt(); };
  prompt();
}

/** A camera view that frames a tag, based on where the camera is now. */
function viewFor(p, r) {
  const off = camera.position.clone().sub(p);
  off.setLength(THREE.MathUtils.clamp(off.length(), Math.max(r * 5, S.diag * 0.05), S.diag * 0.35));
  return { pos: round(p.clone().add(off).toArray()), target: round(p.toArray()) };
}

function confirmMove() {
  const it = S.editing;
  setHint(`New spot for <b>${esc(it.name)}</b> set. Click again to adjust, or save.`, true);
  openPanel('move', `
    <h2>Move “${esc(it.name)}”</h2>
    <p class="muted">${coarse ? 'Tap' : 'Click'} the scan again to adjust the spot.</p>
    <div class="row" style="margin-top:14px">
      <button class="btn primary" id="mvSave">Save new spot</button>
      <button class="btn" id="mvCancel">Cancel</button>
    </div>`);
  $('mvSave').onclick = async () => {
    try {
      const saved = await api('PUT', `/api/items/${it.id}`, { position: S.temp.position, view: viewFor(v3(S.temp.position), it.radius || 0.05) });
      S.items[S.items.findIndex((x) => x.id === it.id)] = saved;
      S.temp = null; S.editing = null; setMode('view'); indexItems();
      selectItem(saved.id, { fly: false });
      toast('Moved.');
    } catch (err) { fail(err); }
  };
  $('mvCancel').onclick = () => { S.temp = null; S.editing = null; setMode('view'); showSpot(it.id); };
}

async function deleteItem(item) {
  if (!confirm(`Delete “${item.name}”? (It is moved to data/trash.)`)) return;
  try {
    await api('DELETE', `/api/items/${item.id}`);
    S.items = S.items.filter((x) => x.id !== item.id);
    if (S.selected === item.id) S.selected = null;
    indexItems(); if (qEl.value.trim()) renderResults();
    closePanel(); renderPins();
    toast('Deleted.');
  } catch (err) { fail(err); }
}

// ---------- spot (one or more items at one tag)
function showSpot(id) {
  const it = S.items.find((x) => x.id === id);
  if (!it) return closePanel();
  const g = groupItems().find((g) => g.items.includes(it));
  const others = g.items.filter((x) => x !== it);
  const card = (x, main) => `
    <div class="card"${main ? '' : ` data-id="${esc(x.id)}" style="cursor:pointer"`}>
      ${main ? '' : `<div class="nm">${esc(x.name)}</div>`}
      ${x.place ? `<div class="muted">${esc(x.place)}</div>` : ''}
      ${x.tags?.length ? `<div class="tags">${x.tags.map((t) => `<span class="tag">${esc(t)}</span>`).join('')}</div>` : ''}
      ${main && x.notes ? `<p>${esc(x.notes).replace(/\n/g, '<br>')}</p>` : ''}
      ${main ? `<div class="muted" style="font-size:12px;margin-top:6px">Tagged ${fmtDate(x.created)}${x.updated && x.updated !== x.created ? ` · updated ${fmtDate(x.updated)}` : ''}</div>
      <div class="row" style="margin-top:10px">
        <button class="btn small" id="spEdit">Edit</button>
        <button class="btn small" id="spFly">Zoom to it</button>
        <button class="btn small danger" id="spDel">Delete</button>
      </div>` : ''}
    </div>`;
  openPanel('spot', `
    <h2>${esc(it.name)}</h2>
    ${card(it, true)}
    ${others.length ? `<h3>Also kept here</h3>${others.map((x) => card(x, false)).join('')}` : ''}
    <div class="row" style="margin-top:12px"><button class="btn" id="spAdd">+ Add another item here</button></div>`);
  $('spEdit').onclick = () => showItemForm({ item: it });
  $('spFly').onclick = () => flyToItem(it);
  $('spDel').onclick = () => deleteItem(it);
  $('spAdd').onclick = () => {
    S.temp = { position: it.position.slice(), radius: it.radius || 0.05 };
    setMode('tag'); setHint('Fill in the new item, or click elsewhere to place it somewhere else.', true);
    renderPins();
    showItemForm({ position: it.position, radius: it.radius, place: it.place });
  };
  body.querySelectorAll('.card[data-id]').forEach((c) => (c.onclick = () => selectItem(c.dataset.id, { fly: false })));
}

function selectItem(id, { fly: doFly } = {}) {
  const it = S.items.find((x) => x.id === id);
  if (!it) return;
  if (S.mode !== 'view') { S.temp = null; S.editing = null; setMode('view'); }
  S.selected = id;
  renderPins();
  showSpot(id);
  if (doFly) flyToItem(it);
}

function flyToItem(it) {
  const p = v3(it.position);
  if (it.view) flyTo(v3(it.view.pos), v3(it.view.target), 1100);
  else focusOn(p, Math.max((it.radius || 0.05) * 6, S.diag * 0.08));
}

// ---------- all items
function showItems() {
  const items = [...S.items].sort((a, b) => a.name.localeCompare(b.name));
  openPanel('items', `
    <h2>Items</h2>
    <p class="muted">${items.length} tagged. Each one is a file in <code>data/items/</code>.</p>
    ${items.length ? `<ul class="list">${items.map((i) => `<li data-id="${esc(i.id)}"><div><div>${esc(i.name)}</div>${i.place ? `<div class="sub">${esc(i.place)}</div>` : ''}</div></li>`).join('')}</ul>`
    : `<p>Nothing tagged yet. Press <b>+ Tag item</b>, then ${coarse ? 'tap' : 'click'} where something is kept.</p>`}`);
  body.querySelectorAll('li[data-id]').forEach((li) => (li.onclick = () => selectItem(li.dataset.id, { fly: true })));
}

// ------------------------------------------------------------------ scans panel
function showScans() {
  const room = S.room;
  const active = activeMeta();
  const others = room.scans.filter((s) => s.id !== room.activeScan).sort((a, b) => b.uploaded.localeCompare(a.uploaded));
  const row = (s) => `
    <div class="card">
      <div class="nm" style="font-size:14px">${esc(s.name)}</div>
      <div class="muted" style="font-size:12px">${fmtDate(s.uploaded)} · ${s.splats.toLocaleString()} splats
        ${s.aligned ? '<span class="badge">aligned</span>' : '<span class="badge warn">not aligned</span>'}</div>
      <div class="row" style="margin-top:8px">
        ${active ? `<button class="btn small" data-align="${esc(s.id)}">Align…</button>` : ''}
        <button class="btn small" data-use="${esc(s.id)}">Use this scan</button>
        <button class="btn small danger" data-del="${esc(s.id)}">Delete</button>
      </div>
    </div>`;
  openPanel('scans', `
    <h2>Room & scans</h2>
    <label for="rName">Room name</label>
    <div class="row"><input type="text" id="rName" value="${esc(room.name)}" style="flex:1"><button class="btn" id="rSave">Rename</button></div>
    ${S.warnings.length ? `<div class="warnbox"><b>Some item files could not be read:</b><br>${S.warnings.map(esc).join('<br>')}</div>` : ''}
    <h3>Current scan</h3>
    ${active ? `<div class="card">
      <div class="nm" style="font-size:14px">${esc(active.name)}</div>
      <div class="muted" style="font-size:12px">${fmtDate(active.uploaded)} · ${active.splats.toLocaleString()} splats</div>
      <div class="row" style="margin-top:8px">
        <button class="btn small" id="sHome">Save this view as Home</button>
        <button class="btn small" id="sOrient">Straighten / re-orient…</button>
      </div></div>` : '<p class="muted">No scan yet.</p>'}
    <h3>Update the room</h3>
    <p class="muted">Rescanned the room? Upload the new scan (<b>.ply</b>, <b>.splat</b> or <b>.spz</b>). You'll line it up with the current one so every tag stays in place.</p>
    <button class="btn primary" id="sUpload">Upload new scan…</button>
    <div id="upStatus"></div>
    ${others.length ? `<h3>Other scans</h3>${others.map(row).join('')}` : ''}`);
  $('rSave').onclick = async () => {
    try { S.room = { ...S.room, ...(await api('PUT', '/api/room', { name: $('rName').value })) }; $('roomName').textContent = S.room.name; toast('Renamed.'); } catch (e) { fail(e); }
  };
  if (active) {
    $('sHome').onclick = async () => {
      try {
        const home = { pos: round(camera.position.toArray()), target: round(controls.target.toArray()) };
        await api('PUT', '/api/room', { home }); S.room.home = home; toast('Home view saved.');
      } catch (e) { fail(e); }
    };
    $('sOrient').onclick = () => startAlign({ meta: active, moving: S.scan, reorient: true });
  }
  $('sUpload').onclick = () => $('scanFile').click();
  body.querySelectorAll('[data-align]').forEach((b) => (b.onclick = () => alignExisting(b.dataset.align)));
  body.querySelectorAll('[data-use]').forEach((b) => (b.onclick = () => useScan(b.dataset.use)));
  body.querySelectorAll('[data-del]').forEach((b) => (b.onclick = () => deleteScan(b.dataset.del)));
}

$('scanFile').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  const status = (html) => { const el = $('upStatus'); if (el) el.innerHTML = html; };
  try {
    const conv = await scanFileToSplat(file, (msg) => status(`<p class="muted">${esc(msg)}</p>`));
    if (!conv.count) throw new Error('No splats or points found in that file.');
    status(`<p class="muted">Uploading ${conv.count.toLocaleString()} splats (${(conv.buffer.byteLength / 1e6).toFixed(1)} MB)…</p><div class="progress"><div id="upBar"></div></div>`);
    const meta = await upload(conv.buffer, file.name, (f) => { const b = $('upBar'); if (b) b.style.width = `${f * 100}%`; });
    S.room.scans.push(meta);
    const scan = new SplatScan(conv.buffer, () => { needsRender = true; });
    if (!S.room.activeScan || !S.scan) {
      // First scan of the room: show it, then offer to straighten it.
      S.room.activeScan = meta.id;
      setActiveScan(scan, meta);
      const h = defaultHome(); flyTo(v3(h.pos), v3(h.target));
      $('loader').classList.add('done');
      updateSubtitle();
      startAlign({ meta, moving: scan, reorient: true });
      toast('Scan added. Straighten it if needed, then save.');
    } else {
      startAlign({ meta, moving: scan, isNew: true, auto: true });
    }
  } catch (err) { status(''); fail(err); }
});

function upload(buffer, name, onProgress) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('POST', `/api/scans?name=${encodeURIComponent(name)}`);
    x.setRequestHeader('Content-Type', 'application/octet-stream');
    x.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    x.onload = () => {
      let d = {}; try { d = JSON.parse(x.responseText); } catch { /* ignore */ }
      x.status < 300 ? resolve(d) : reject(new Error(d.error || `Upload failed (${x.status})`));
    };
    x.onerror = () => reject(new Error('Upload failed: the server could not be reached.'));
    x.send(buffer);
  });
}

async function alignExisting(id) {
  const meta = S.room.scans.find((s) => s.id === id);
  try {
    toast('Loading scan…');
    const buf = await fetchScan(meta.file, () => {});
    startAlign({ meta, moving: new SplatScan(buf, () => { needsRender = true; }), isNew: !meta.aligned, auto: !meta.aligned });
  } catch (e) { fail(e); }
}

async function useScan(id, loaded) {
  const meta = S.room.scans.find((s) => s.id === id);
  if (!meta.aligned && !loaded && !confirm('This scan has not been aligned with the current one, so tags may not line up. Use it anyway?')) return;
  try {
    S.room = await api('POST', `/api/scans/${id}/activate`);
    const m = S.room.scans.find((s) => s.id === id);
    const scan = loaded || new SplatScan(await fetchScan(m.file, () => {}), () => { needsRender = true; });
    setActiveScan(scan, m);
    updateSubtitle();
    renderPins();
    if (panelKind === 'scans') showScans();
    toast('Now showing the new scan.');
  } catch (e) { fail(e); }
}

async function deleteScan(id) {
  const meta = S.room.scans.find((s) => s.id === id);
  if (!confirm(`Delete scan “${meta.name}”? (The file is moved to data/trash.)`)) return;
  try {
    await api('DELETE', `/api/scans/${id}`);
    S.room.scans = S.room.scans.filter((s) => s.id !== id);
    showScans(); toast('Scan deleted.');
  } catch (e) { fail(e); }
}

// ------------------------------------------------------------------ alignment
const gizmo = new TransformControls(camera, canvas);
gizmo.setSpace('world');
gizmo.setSize(0.9);
const gizmoHelper = gizmo.getHelper();
const handle = new THREE.Object3D();
scene.add(handle);
gizmoHelper.visible = false;
scene.add(gizmoHelper);
gizmo.enabled = false;
let gizmoStart = null;
gizmo.addEventListener('dragging-changed', (e) => { controls.enabled = !e.value; });
gizmo.addEventListener('mouseDown', () => {
  pushUndo();
  handle.updateMatrix();
  gizmoStart = { handle: handle.matrix.clone(), scan: S.align.moving.matrix.clone() };
});
gizmo.addEventListener('objectChange', () => {
  if (!gizmoStart) return;
  if (gizmo.mode === 'scale') { // keep scale uniform
    const s = [handle.scale.x, handle.scale.y, handle.scale.z].sort((a, b) => Math.abs(Math.log(b)) - Math.abs(Math.log(a)))[0];
    handle.scale.setScalar(s);
  }
  handle.updateMatrix();
  const delta = handle.matrix.clone().multiply(gizmoStart.handle.clone().invert());
  setMoving(delta.multiply(gizmoStart.scan));
});
gizmo.addEventListener('mouseUp', () => { gizmoStart = null; resetHandle(); });
gizmo.addEventListener('change', () => { needsRender = true; });

function resetHandle() {
  if (!S.align) return;
  handle.position.copy(S.align.moving.worldBounds().getCenter(new THREE.Vector3()));
  handle.quaternion.identity(); handle.scale.set(1, 1, 1);
  handle.updateMatrix();
  needsRender = true;
}

function setMoving(M) {
  const A = S.align;
  A.moving.setMatrix(M.elements);
  if (A.reorient) { applyBounds(); }
  A.fit = null;
  updateAlignReadout();
  renderPins();
  needsRender = true;
}
function pushUndo() { S.align.undo.push(S.align.moving.matrix.clone()); if (S.align.undo.length > 60) S.align.undo.shift(); }

function startAlign({ meta, moving, reorient = false, isNew = false, auto = false }) {
  S.temp = null; S.editing = null; S.selected = null;
  const ref = reorient ? null : S.scan;
  if (!reorient) moving.setMatrix(meta.transform);
  S.align = { meta, moving, ref, reorient, isNew, start: moving.matrix.clone(), undo: [], pairs: [], pairStage: 0,
    display: reorient ? 'splats' : 'points', colorMode: 'two', refOpacity: 0.8, withScale: false, fit: null, busy: false };
  if (!moving.root.parent) scene.add(moving.root);
  const W = renderer.domElement.width, H = renderer.domElement.height;
  moving.setViewport(W, H, camera);
  setMode('align');
  sphere.visible = false;
  gizmo.attach(handle);
  gizmo.enabled = true;
  gizmoHelper.visible = true;
  resetHandle();
  applyDisplay();
  showAlignPanel();
  renderPins();
  setHint(reorient ? 'Use the arrows or buttons to level the scan. Tags move with it.'
    : 'Blue = current scan · Orange = new scan. Line them up, then save.', true);
  if (auto && ref) runAuto();
}

function applyDisplay() {
  const A = S.align;
  const scans = [A.moving, A.ref].filter(Boolean);
  for (const s of scans) {
    const isRef = s === A.ref;
    const pts = s.makePoints();
    const points = A.display === 'points';
    pts.visible = points && !(A.pairStage === 2 && isRef) && !(A.pairStage === 1 && !isRef);
    s.mesh.visible = !points && !(A.pairStage === 2 && isRef) && !(A.pairStage === 1 && !isRef);
    const two = A.colorMode === 'two' && !A.reorient;
    pts.material.vertexColors = !two;
    pts.material.color.set(two ? (isRef ? 0x4fd1ff : 0xff7a45) : 0xffffff);
    pts.material.opacity = isRef ? A.refOpacity : 1;
    pts.material.needsUpdate = true;
    pts.renderOrder = isRef ? 1 : 2;
    s.material.uniforms.opacity.value = isRef ? A.refOpacity : 1;
    s.material.uniforms.tintAmt.value = isRef && two ? 0.55 : (!isRef && two && A.ref ? 0.35 : 0);
    s.material.uniforms.tint.value.set(isRef ? 0x4fd1ff : 0xff7a45);
    s.mesh.renderOrder = isRef ? 10 : 11;
    s.sort(camera, true);
  }
  needsRender = true;
}

function updateAlignReadout() {
  const el = $('alFit');
  if (!el || !S.align) return;
  const f = S.align.fit;
  el.innerHTML = f ? `Fit: ${(f.overlap * 100).toFixed(0)}% of points overlap · typical gap ${(f.rmse * 100).toFixed(1)} cm <span class="muted">(${((f.rmse / S.diag) * 100).toFixed(2)}% of room size)</span>`
    : '<span class="muted">Run Auto-align or Refine to measure the fit.</span>';
}

function showAlignPanel() {
  const A = S.align;
  const moveStep = +(S.diag * 0.004).toPrecision(1);
  openPanel('align', `
    <h2>${A.reorient ? 'Straighten the scan' : 'Line up the new scan'}</h2>
    ${A.reorient
      ? '<p class="muted">Rotate or move the scan so the floor is flat and the view feels natural. All tags move with it.</p>'
      : `<p class="muted"><span class="legend" style="background:var(--ref)"></span>Current scan &nbsp; <span class="legend" style="background:var(--accent)"></span>${esc(A.meta.name)}</p>`}
    ${A.ref ? `
    <h3>Automatic</h3>
    <div class="row">
      <button class="btn primary" id="alAuto">Auto-align</button>
      <button class="btn" id="alRefine" title="Small correction from the current position">Refine</button>
      <label style="margin:0;display:flex;gap:6px;align-items:center;font-weight:500"><input type="checkbox" id="alScale" ${A.withScale ? 'checked' : ''}> allow resize</label>
    </div>
    <div id="alBusy" class="muted"></div>
    <p id="alFit" style="font-size:13px"></p>
    <h3>By matching points</h3>
    <p class="muted" style="margin-top:0">Pick the same spot on both scans (corners work well), at least 3 times.</p>
    <div class="row">
      <button class="btn" id="alPairs">${A.pairStage ? 'Stop picking' : 'Pick points'}</button>
      <button class="btn" id="alSolve" ${A.pairs.filter((p) => p.moving).length >= 3 ? '' : 'disabled'}>Line up ${A.pairs.filter((p) => p.moving).length} pairs</button>
      ${A.pairs.length ? '<button class="btn small" id="alPairsClear">Clear</button>' : ''}
    </div>` : ''}
    <h3>By hand</h3>
    <div class="row" style="margin-bottom:8px">
      <div class="seg" id="alGizmo">
        <button data-m="translate" class="${gizmo.mode === 'translate' ? 'on' : ''}">Move</button>
        <button data-m="rotate" class="${gizmo.mode === 'rotate' ? 'on' : ''}">Rotate</button>
        <button data-m="scale" class="${gizmo.mode === 'scale' ? 'on' : ''}">Resize</button>
      </div>
      <span class="muted" style="font-size:12px">or drag the handles</span>
    </div>
    <div class="grid3">
      <span></span><b style="text-align:center">X</b><b style="text-align:center">Y (up)</b><b style="text-align:center">Z</b>
      <span>Move</span>${['x', 'y', 'z'].map((a) => `<div class="row" style="gap:3px;flex-wrap:nowrap"><button class="btn" data-mv="${a}-">−</button><button class="btn" data-mv="${a}+">+</button></div>`).join('')}
      <span>Turn</span>${['x', 'y', 'z'].map((a) => `<div class="row" style="gap:3px;flex-wrap:nowrap"><button class="btn" data-rt="${a}-">↺</button><button class="btn" data-rt="${a}+">↻</button></div>`).join('')}
    </div>
    <div class="row" style="margin-top:8px;font-size:12px">
      <span class="muted">Step</span>
      <input type="number" id="alMoveStep" value="${moveStep}" step="any" min="0" style="width:80px;padding:5px 8px">
      <span class="muted">units ·</span>
      <input type="number" id="alRotStep" value="1" step="any" min="0" style="width:60px;padding:5px 8px">
      <span class="muted">degrees</span>
    </div>
    <div class="row" style="margin-top:8px">
      <button class="btn small" data-q="x180">Flip upside down</button>
      <button class="btn small" data-q="x90">Tip 90°</button>
      <button class="btn small" data-q="y90">Spin 90°</button>
      <button class="btn small" data-sc="0.99">Smaller</button><button class="btn small" data-sc="1.01">Bigger</button>
    </div>
    <h3>View</h3>
    <div class="row">
      <div class="seg" id="alDisp">
        <button data-d="points" class="${A.display === 'points' ? 'on' : ''}">Points</button>
        <button data-d="splats" class="${A.display === 'splats' ? 'on' : ''}">Splats</button>
      </div>
      ${A.ref ? `<div class="seg" id="alCol">
        <button data-c="two" class="${A.colorMode === 'two' ? 'on' : ''}">Two-tone</button>
        <button data-c="true" class="${A.colorMode === 'true' ? 'on' : ''}">True colour</button>
      </div>` : ''}
    </div>
    ${A.ref ? `<label for="alOp">Current scan visibility</label><input type="range" id="alOp" min="0" max="100" value="${A.refOpacity * 100}">` : ''}
    <div class="row" style="margin-top:18px">
      <button class="btn" id="alUndo" ${A.undo.length ? '' : 'disabled'}>Undo</button>
      <button class="btn" id="alReset">Reset</button>
    </div>
    <div class="row" style="margin-top:10px">
      ${A.reorient ? '<button class="btn primary" id="alSave">Save</button>'
      : `<button class="btn primary" id="alSaveUse">Save & switch to new scan</button><button class="btn" id="alSave">Save alignment only</button>`}
      <button class="btn" id="alCancel">Cancel</button>
    </div>`);

  const on = (id, fn) => { const el = $(id); if (el) el.onclick = fn; };
  on('alAuto', runAuto);
  on('alRefine', runRefine);
  if ($('alScale')) $('alScale').onchange = (e) => { A.withScale = e.target.checked; };
  on('alPairs', () => { A.pairStage = A.pairStage ? 0 : 1; setMode(A.pairStage ? 'pairs' : 'align'); pairHint(); applyDisplay(); showAlignPanel(); });
  on('alSolve', solvePairs);
  on('alPairsClear', () => { A.pairs = []; renderPins(); showAlignPanel(); });
  body.querySelectorAll('#alGizmo button').forEach((b) => (b.onclick = () => { gizmo.setMode(b.dataset.m); showAlignPanel(); }));
  body.querySelectorAll('#alDisp button').forEach((b) => (b.onclick = () => { A.display = b.dataset.d; applyDisplay(); showAlignPanel(); }));
  body.querySelectorAll('#alCol button').forEach((b) => (b.onclick = () => { A.colorMode = b.dataset.c; applyDisplay(); showAlignPanel(); }));
  if ($('alOp')) $('alOp').oninput = (e) => { A.refOpacity = e.target.value / 100; applyDisplay(); };
  const pivot = () => A.moving.worldBounds().getCenter(new THREE.Vector3());
  const about = (R) => {
    const c = pivot();
    return new THREE.Matrix4().makeTranslation(c.x, c.y, c.z).multiply(R).multiply(new THREE.Matrix4().makeTranslation(-c.x, -c.y, -c.z));
  };
  const apply = (D) => { pushUndo(); setMoving(D.multiply(A.moving.matrix)); resetHandle(); showAlignUndo(); };
  const axis = { x: new THREE.Vector3(1, 0, 0), y: new THREE.Vector3(0, 1, 0), z: new THREE.Vector3(0, 0, 1) };
  body.querySelectorAll('[data-mv]').forEach((b) => (b.onclick = () => {
    const [a, s] = [b.dataset.mv[0], b.dataset.mv[1] === '+' ? 1 : -1];
    const d = axis[a].clone().multiplyScalar(s * (+$('alMoveStep').value || 0));
    apply(new THREE.Matrix4().makeTranslation(d.x, d.y, d.z));
  }));
  body.querySelectorAll('[data-rt]').forEach((b) => (b.onclick = () => {
    const [a, s] = [b.dataset.rt[0], b.dataset.rt[1] === '+' ? 1 : -1];
    apply(about(new THREE.Matrix4().makeRotationAxis(axis[a], THREE.MathUtils.degToRad(s * (+$('alRotStep').value || 0)))));
  }));
  body.querySelectorAll('[data-q]').forEach((b) => (b.onclick = () => {
    const q = { x180: [axis.x, Math.PI], x90: [axis.x, Math.PI / 2], y90: [axis.y, Math.PI / 2] }[b.dataset.q];
    apply(about(new THREE.Matrix4().makeRotationAxis(q[0], q[1])));
  }));
  body.querySelectorAll('[data-sc]').forEach((b) => (b.onclick = () => apply(about(new THREE.Matrix4().makeScale(+b.dataset.sc, +b.dataset.sc, +b.dataset.sc)))));
  on('alUndo', () => { const M = A.undo.pop(); if (M) { setMoving(M); resetHandle(); showAlignUndo(); } });
  on('alReset', () => { pushUndo(); setMoving(A.start.clone()); resetHandle(); showAlignUndo(); });
  on('alSave', () => saveAlign(false));
  on('alSaveUse', () => saveAlign(true));
  on('alCancel', cancelAlign);
  updateAlignReadout();
}
function showAlignUndo() { const u = $('alUndo'); if (u) u.disabled = !S.align.undo.length; }

async function runAuto() {
  const A = S.align;
  if (A.busy) return;
  A.busy = true;
  const busy = (t) => { const el = $('alBusy'); if (el) el.textContent = t; };
  try {
    pushUndo();
    const best = await autoAlign(A.moving, A.ref, { withScale: A.withScale, progress: busy });
    if (best) {
      setMoving(best.M); resetHandle();
      A.fit = { rmse: best.rmse, overlap: best.overlap };
      updateAlignReadout(); showAlignUndo();
      if (best.overlap < 0.35) toast('Auto-align is not confident. Try matching points, then Refine.', true);
    }
  } catch (e) { fail(e); }
  busy(''); A.busy = false;
}
function runRefine() {
  const A = S.align;
  pushUndo();
  const r = refine(A.moving, A.ref, { withScale: A.withScale });
  if (!Number.isFinite(r.rmse)) { A.undo.pop(); toast('The scans are too far apart to refine. Try Auto-align or matching points.', true); return; }
  setMoving(r.M); resetHandle();
  A.fit = { rmse: r.rmse, overlap: r.overlap };
  updateAlignReadout(); showAlignUndo();
}

function pairHint() {
  const A = S.align;
  if (!A.pairStage) return setHint('Blue = current scan · Orange = new scan. Line them up, then save.', true);
  const n = A.pairs.length + (A.pairStage === 1 ? 1 : 0);
  setHint(A.pairStage === 1
    ? `Pair ${n}: ${coarse ? 'tap' : 'click'} a distinctive spot on the <b>current</b> scan (blue).`
    : `Pair ${A.pairs.length}: ${coarse ? 'tap' : 'click'} the <b>same spot</b> on the new scan (orange).`, true);
}
function pairTap(x, y) {
  const A = S.align;
  if (A.pairStage === 1) {
    const p = pickOn(A.ref, x, y);
    if (!p) return toast('No surface there. Zoom in and try again.');
    A.pairs.push({ ref: p });
    A.pairStage = 2;
  } else {
    const p = pickOn(A.moving, x, y);
    if (!p) return toast('No surface there. Zoom in and try again.');
    // remember the point in the new scan's own frame, so it follows the scan
    A.pairs[A.pairs.length - 1].moving = p.applyMatrix4(A.moving.matrix.clone().invert());
    A.pairStage = 1;
  }
  applyDisplay(); pairHint(); renderPins(); showAlignPanel();
}
function renderPairPins() {
  const A = S.align;
  A.pairs.forEach((pr, i) => {
    const add = (cls, pos) => {
      const el = document.createElement('div');
      el.className = `pin pair ${cls}`;
      el.innerHTML = `<span class="dot"></span><span class="n">${i + 1}</span>`;
      pinsEl.appendChild(el);
      pinList.push({ el, pos });
    };
    add('', pr.ref);
    if (pr.moving) add('new', () => pr.moving.clone().applyMatrix4(A.moving.matrix));
  });
  positionPins();
}
function solvePairs() {
  const A = S.align;
  const done = A.pairs.filter((p) => p.moving);
  const src = [], dst = [];
  for (const p of done) { src.push(...p.moving.clone().applyMatrix4(A.moving.matrix).toArray()); dst.push(...p.ref.toArray()); }
  pushUndo();
  const D = fitSimilarity(new Float32Array(src), new Float32Array(dst), A.withScale);
  setMoving(D.multiply(A.moving.matrix));
  resetHandle();
  A.pairStage = 0; setMode('align'); pairHint(); applyDisplay();
  showAlignPanel();
  toast('Lined up from your points. Press Refine to fine-tune.');
}

async function saveAlign(andUse) {
  const A = S.align;
  const M = A.moving.matrix.clone();
  try {
    if (A.reorient) {
      // Move every tag (and the home view) by the same change.
      const D = M.clone().multiply(A.start.clone().invert());
      const s = new THREE.Vector3().setFromMatrixScale(D).x;
      const tf = (a) => round(v3(a).applyMatrix4(D).toArray());
      for (const it of S.items) {
        const body = { position: tf(it.position), radius: (it.radius || 0.05) * s };
        if (it.view) body.view = { pos: tf(it.view.pos), target: tf(it.view.target) };
        Object.assign(it, await api('PUT', `/api/items/${it.id}`, body));
      }
      if (S.room.home) {
        const home = { pos: tf(S.room.home.pos), target: tf(S.room.home.target) };
        await api('PUT', '/api/room', { home }); S.room.home = home;
      }
    }
    const meta = await api('PATCH', `/api/scans/${A.meta.id}`, { transform: M.toArray() });
    Object.assign(S.room.scans.find((s) => s.id === meta.id), meta);
    const moving = A.moving;
    endAlign(false);
    if (A.reorient) { indexItems(); applyBounds(); renderPins(); toast('Saved. Tags moved with the scan.'); showScans(); }
    else if (andUse) await useScan(meta.id, moving);
    else { moving.dispose(); toast('Alignment saved.'); showScans(); }
  } catch (e) { fail(e); }
}

function cancelAlign() {
  const A = S.align;
  if (A.reorient) A.moving.setMatrix(A.start.elements);
  endAlign(!A.reorient);
  applyBounds();
  showScans();
}

function endAlign(disposeMoving) {
  const A = S.align;
  gizmo.detach(); gizmo.enabled = false; gizmoHelper.visible = false;
  if (disposeMoving && A.moving !== S.scan) A.moving.dispose();
  for (const s of [A.moving, A.ref, S.scan]) {
    if (!s) continue;
    if (s.points) s.points.visible = false;
    s.mesh.visible = s === S.scan;
    s.material.uniforms.opacity.value = 1;
    s.material.uniforms.tintAmt.value = 0;
  }
  if (A.moving !== S.scan && !disposeMoving) A.moving.root.removeFromParent();
  S.align = null;
  setMode('view');
  S.scan?.sort(camera, true);
  renderPins();
  needsRender = true;
}

// ------------------------------------------------------------------ toolbar & keys
$('bHome').onclick = goHome;
$('bTop').onclick = goTop;
$('bTag').onclick = () => {
  if (S.align) return;
  if (!S.scan) return toast('Upload a scan first.');
  if (S.mode === 'tag') { closePanel(); return; }
  S.selected = null; S.temp = null; S.editing = null;
  restoreSheet(); panel.hidden = true; panelKind = null; // drop any half-open form
  setMode('tag'); renderPins();
};
$('bPins').onclick = () => {
  S.showPins = !S.showPins;
  $('bPins').setAttribute('aria-pressed', S.showPins);
  renderPins();
};
$('bItems').onclick = () => (panelKind === 'items' ? closePanel() : S.align ? null : showItems());
$('bScans').onclick = () => (panelKind === 'scans' ? closePanel() : S.align ? null : showScans());
$('bHelp').onclick = () => $('help').classList.add('open');
$('helpClose').onclick = () => $('help').classList.remove('open');
$('help').addEventListener('click', (e) => { if (e.target === $('help')) $('help').classList.remove('open'); });
$('helpList').innerHTML = (coarse ? [
  ['Look around', 'Drag with one finger'], ['Zoom', 'Pinch'], ['Slide the view', 'Drag with two fingers'],
  ['Focus on a spot', 'Double-tap it'], ['Tag an item', '+ Tag item, then tap the spot'], ['Find an item', 'Type in the search box'],
] : [
  ['Look around', 'Drag (or arrow keys / WASD)'], ['Zoom', 'Scroll (or + / −)'], ['Slide the view', 'Right-drag'],
  ['Focus on a spot', 'Double-click it'], ['Tag an item', 'T, then click the spot'], ['Find an item', '/ to search, Enter to go'],
  ['Show / hide tags', 'M'], ['Home view', 'R'], ['Cancel', 'Esc'],
]).map(([a, b]) => `<dt>${a}</dt><dd>${b}</dd>`).join('');

addEventListener('keydown', (e) => {
  const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName);
  if (e.key === 'Escape') {
    if ($('help').classList.contains('open')) return $('help').classList.remove('open');
    if (typing) return document.activeElement.blur();
    if (S.mode === 'pairs') { S.align.pairStage = 0; if (S.align.pairs.length && !S.align.pairs.at(-1).moving) S.align.pairs.pop(); setMode('align'); pairHint(); applyDisplay(); showAlignPanel(); renderPins(); return; }
    if (S.align) return;
    if (!panel.hidden || S.mode !== 'view') return closePanel();
    if (S.selected) { S.selected = null; renderPins(); }
    return;
  }
  if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
  const k = e.key.toLowerCase();
  if (k === '/') { e.preventDefault(); qEl.focus(); qEl.select(); return; }
  if (S.align) {
    if (k === 'g') { gizmo.setMode('translate'); showAlignPanel(); }
    else if (k === 'r') { gizmo.setMode('rotate'); showAlignPanel(); }
  }
  if (k === 't' && !S.align) return $('bTag').click();
  if (k === 'm') return $('bPins').click();
  if ((k === 'r' || k === 'home') && !S.align) return goHome();
  // orbit keys, as in the original viewer
  const sph = new THREE.Spherical().setFromVector3(camera.position.clone().sub(controls.target));
  if (k === 'arrowleft' || k === 'a') sph.theta -= 0.08;
  else if (k === 'arrowright' || k === 'd') sph.theta += 0.08;
  else if (k === 'arrowup' || k === 'w') sph.phi -= 0.08;
  else if (k === 'arrowdown' || k === 's') sph.phi += 0.08;
  else if (k === '+' || k === '=') sph.radius *= 0.9;
  else if (k === '-' || k === '_') sph.radius *= 1.1;
  else return;
  e.preventDefault(); fly = null;
  sph.phi = THREE.MathUtils.clamp(sph.phi, controls.minPolarAngle, controls.maxPolarAngle);
  sph.radius = THREE.MathUtils.clamp(sph.radius, controls.minDistance, controls.maxDistance);
  camera.position.setFromSpherical(sph).add(controls.target);
  needsRender = true;
});

// ------------------------------------------------------------------ render loop
const lastPos = new THREE.Vector3(), lastQuat = new THREE.Quaternion();
let wasMoving = false, renderCount = 0;
function frame(now) {
  requestAnimationFrame(frame);
  stepFly(now);
  controls.update();
  if (!fly && pointers === 0 && !S.align) S.bounds.clone().expandByScalar(S.diag * 0.25).clampPoint(controls.target, controls.target);
  const moved = !camera.position.equals(lastPos) || !camera.quaternion.equals(lastQuat);
  if (moved) {
    lastPos.copy(camera.position); lastQuat.copy(camera.quaternion);
    needsRender = true;
  }
  if (needsRender || moved || wasMoving) {
    for (const s of allScans()) if (s.mesh.visible) s.sort(camera);
    positionPins();
  }
  wasMoving = moved;
  if (needsRender) { renderer.render(scene, camera); needsRender = false; renderCount++; }
}
resize();
requestAnimationFrame(frame);
boot();
window.itemFinder = { S, camera, controls, renders: () => renderCount }; // for debugging from the console
