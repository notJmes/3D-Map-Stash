// Turn a scan file (.ply, .splat, .spz) into the 32-byte .splat layout the
// renderer and server use. Runs in the browser so big PLY files never need
// server-side tooling.

const SH_C0 = 0.28209479177387814;
const clamp255 = (v) => Math.max(0, Math.min(255, Math.round(v)));

export async function scanFileToSplat(file, progress = () => {}) {
  const name = file.name.toLowerCase();
  progress(`Reading ${file.name}…`);
  const buf = await file.arrayBuffer();
  if (name.endsWith('.splat')) {
    if (buf.byteLength % 32) throw new Error('This .splat file has an odd size; it may be damaged.');
    return { buffer: buf, count: buf.byteLength / 32, kind: 'splat' };
  }
  if (name.endsWith('.spz')) return parseSpz(buf, progress);
  if (name.endsWith('.ply')) return parsePly(buf, progress);
  // Unknown extension: sniff the content.
  const head = new TextDecoder().decode(new Uint8Array(buf, 0, Math.min(4, buf.byteLength)));
  if (head.startsWith('ply')) return parsePly(buf, progress);
  const u8 = new Uint8Array(buf, 0, 2);
  if (u8[0] === 0x1f && u8[1] === 0x8b) return parseSpz(buf, progress);
  throw new Error('Unsupported file. Use a .ply, .splat or .spz scan.');
}

class SplatWriter {
  constructor(n) {
    this.buf = new ArrayBuffer(n * 32);
    this.f = new Float32Array(this.buf);
    this.u = new Uint8Array(this.buf);
    this.n = 0;
  }
  // q = (w, x, y, z), need not be normalised
  push(x, y, z, sx, sy, sz, r, g, b, a, qw, qx, qy, qz) {
    if (!Number.isFinite(x + y + z + sx + sy + sz)) return;
    const i = this.n++, F = i * 8, U = i * 32;
    this.f[F] = x; this.f[F + 1] = y; this.f[F + 2] = z;
    this.f[F + 3] = sx; this.f[F + 4] = sy; this.f[F + 5] = sz;
    this.u[U + 24] = clamp255(r); this.u[U + 25] = clamp255(g); this.u[U + 26] = clamp255(b); this.u[U + 27] = clamp255(a);
    const L = Math.hypot(qw, qx, qy, qz) || 1;
    this.u[U + 28] = clamp255((qw / L) * 128 + 128); this.u[U + 29] = clamp255((qx / L) * 128 + 128);
    this.u[U + 30] = clamp255((qy / L) * 128 + 128); this.u[U + 31] = clamp255((qz / L) * 128 + 128);
  }
  done(kind) {
    const buffer = this.n * 32 === this.buf.byteLength ? this.buf : this.buf.slice(0, this.n * 32);
    return { buffer, count: this.n, kind };
  }
}

// ---------------- PLY ----------------
const PLY_TYPES = {
  char: ['getInt8', 1], int8: ['getInt8', 1], uchar: ['getUint8', 1], uint8: ['getUint8', 1],
  short: ['getInt16', 2], int16: ['getInt16', 2], ushort: ['getUint16', 2], uint16: ['getUint16', 2],
  int: ['getInt32', 4], int32: ['getInt32', 4], uint: ['getUint32', 4], uint32: ['getUint32', 4],
  float: ['getFloat32', 4], float32: ['getFloat32', 4], double: ['getFloat64', 8], float64: ['getFloat64', 8],
};

function parsePlyHeader(buf) {
  const bytes = new Uint8Array(buf, 0, Math.min(buf.byteLength, 65536));
  const text = new TextDecoder().decode(bytes);
  const end = text.indexOf('end_header');
  if (!text.startsWith('ply') || end < 0) throw new Error('Not a PLY file.');
  const nl = text.indexOf('\n', end);
  const headerLen = new TextEncoder().encode(text.slice(0, nl + 1)).length;
  const lines = text.slice(0, end).split(/\r?\n/);
  let format = 'ascii';
  const elements = [];
  for (const raw of lines) {
    const p = raw.trim().split(/\s+/);
    if (p[0] === 'format') format = p[1];
    else if (p[0] === 'element') elements.push({ name: p[1], count: +p[2], props: [] });
    else if (p[0] === 'property' && elements.length) {
      const el = elements[elements.length - 1];
      if (p[1] === 'list') el.props.push({ name: p[4], list: true, countType: p[2], type: p[3] });
      else el.props.push({ name: p[2], type: p[1] });
    }
  }
  return { format, elements, headerLen };
}

function parsePly(buf, progress) {
  const { format, elements, headerLen } = parsePlyHeader(buf);
  const vi = elements.findIndex((e) => e.name === 'vertex');
  if (vi < 0) throw new Error('This PLY has no vertex data.');
  const vertex = elements[vi];
  const names = vertex.props.map((p) => p.name);
  const has = (n) => names.includes(n);
  if (!has('x') || !has('y') || !has('z')) throw new Error('This PLY has no x/y/z positions.');
  const n = vertex.count;
  const cols = {};
  const rows = readPlyRows(buf, format, elements, vi, headerLen, cols, progress);
  const get = (name) => cols[name];

  const isGaussian = has('scale_0') && has('rot_0') && has('opacity');
  const w = new SplatWriter(n);
  progress(`Converting ${n.toLocaleString()} ${isGaussian ? 'splats' : 'points'}…`);
  const X = get('x'), Y = get('y'), Z = get('z');

  if (isGaussian) {
    const s0 = get('scale_0'), s1 = get('scale_1'), s2 = get('scale_2');
    const r0 = get('rot_0'), r1 = get('rot_1'), r2 = get('rot_2'), r3 = get('rot_3');
    const op = get('opacity');
    const d0 = get('f_dc_0'), d1 = get('f_dc_1'), d2 = get('f_dc_2');
    const R = get('red'), G = get('green'), B = get('blue');
    for (let i = 0; i < rows; i++) {
      let r, g, b;
      if (d0) { r = (0.5 + SH_C0 * d0[i]) * 255; g = (0.5 + SH_C0 * d1[i]) * 255; b = (0.5 + SH_C0 * d2[i]) * 255; }
      else if (R) { r = R[i]; g = G[i]; b = B[i]; }
      else { r = g = b = 200; }
      const a = (1 / (1 + Math.exp(-op[i]))) * 255;
      w.push(X[i], Y[i], Z[i], Math.exp(s0[i]), Math.exp(s1[i]), Math.exp(s2[i]), r, g, b, a, r0[i], r1[i], r2[i], r3[i]);
    }
    return w.done('ply-gaussian');
  }

  // Plain coloured point cloud (or mesh vertices): small round splats.
  const R = get('red') || get('r') || get('diffuse_red');
  const G = get('green') || get('g') || get('diffuse_green');
  const B = get('blue') || get('b') || get('diffuse_blue');
  const colorType = vertex.props.find((p) => ['red', 'r', 'diffuse_red'].includes(p.name))?.type || 'uchar';
  const cs = /float|double/.test(colorType) ? 255 : /short/.test(colorType) ? 1 / 257 : 1;
  const sigma = estimateSpacing(X, Y, Z, rows) * 0.6;
  for (let i = 0; i < rows; i++) {
    const r = R ? R[i] * cs : 200, g = G ? G[i] * cs : 200, b = B ? B[i] * cs : 200;
    w.push(X[i], Y[i], Z[i], sigma, sigma, sigma, r, g, b, 255, 1, 0, 0, 0);
  }
  return w.done('ply-points');
}

function readPlyRows(buf, format, elements, vi, headerLen, cols, progress) {
  const vertex = elements[vi];
  for (const p of vertex.props) if (!p.list) cols[p.name] = new Float32Array(vertex.count);
  if (format === 'ascii') {
    const text = new TextDecoder().decode(new Uint8Array(buf, headerLen));
    const lines = text.split('\n');
    let li = 0;
    for (let e = 0; e < vi; e++) li += elements[e].count; // skip earlier elements
    for (let i = 0; i < vertex.count; i++) {
      const vals = lines[li + i].trim().split(/\s+/);
      let k = 0;
      for (const p of vertex.props) {
        if (p.list) { k += 1 + +vals[k]; continue; }
        cols[p.name][i] = +vals[k++];
      }
    }
    return vertex.count;
  }
  const little = format === 'binary_little_endian';
  if (!little && format !== 'binary_big_endian') throw new Error(`Unsupported PLY format: ${format}`);
  const dv = new DataView(buf);
  let off = headerLen;
  // Skip elements before the vertices (rare, but allowed).
  for (let e = 0; e < vi; e++) off = skipElement(dv, off, elements[e], little);
  const fixed = vertex.props.every((p) => !p.list);
  const readers = vertex.props.map((p) => {
    const t = PLY_TYPES[p.type];
    if (!t) throw new Error(`Unsupported PLY property type: ${p.type}`);
    return { name: p.name, fn: DataView.prototype[t[0]], size: t[1], list: p.list, ct: p.list && PLY_TYPES[p.countType] };
  });
  const stride = fixed ? readers.reduce((s, r) => s + r.size, 0) : 0;
  const n = vertex.count;
  if (fixed && off + stride * n > buf.byteLength) throw new Error('This PLY file is cut short.');
  const tick = Math.max(1, Math.floor(n / 10));
  for (let i = 0; i < n; i++) {
    for (const r of readers) {
      if (r.list) {
        const c = r.ct[0] === 'getUint8' ? dv.getUint8(off) : r.ct[1] === 1 ? dv.getInt8(off) : dv[r.ct[0]](off, little);
        off += r.ct[1] + c * PLY_TYPES[vertex.props.find((p) => p.name === r.name).type][1];
        continue;
      }
      cols[r.name][i] = r.fn.call(dv, off, little);
      off += r.size;
    }
    if (i % tick === 0) progress(`Reading points ${Math.round((i / n) * 100)}%`);
  }
  return n;
}

function skipElement(dv, off, el, little) {
  for (let i = 0; i < el.count; i++) {
    for (const p of el.props) {
      if (p.list) {
        const ct = PLY_TYPES[p.countType];
        const c = dv[ct[0]](off, little);
        off += ct[1] + c * PLY_TYPES[p.type][1];
      } else off += PLY_TYPES[p.type][1];
    }
  }
  return off;
}

/** Median nearest-neighbour distance of a sample, via a coarse hash grid. */
function estimateSpacing(X, Y, Z, n) {
  let lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < n; i += Math.max(1, (n / 50000) | 0)) {
    lo = [Math.min(lo[0], X[i]), Math.min(lo[1], Y[i]), Math.min(lo[2], Z[i])];
    hi = [Math.max(hi[0], X[i]), Math.max(hi[1], Y[i]), Math.max(hi[2], Z[i])];
  }
  const diag = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) || 1;
  const cell = diag / Math.max(64, Math.sqrt(n) * 0.5);
  const grid = new Map();
  const key = (x, y, z) => `${Math.floor(x / cell)},${Math.floor(y / cell)},${Math.floor(z / cell)}`;
  for (let i = 0; i < n; i++) {
    const k = key(X[i], Y[i], Z[i]);
    let a = grid.get(k); if (!a) grid.set(k, (a = [])); if (a.length < 64) a.push(i);
  }
  const d = [];
  for (let s = 0; s < 1500; s++) {
    const i = (Math.random() * n) | 0;
    const cx = Math.floor(X[i] / cell), cy = Math.floor(Y[i] / cell), cz = Math.floor(Z[i] / cell);
    let best = Infinity;
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (let c = -1; c <= 1; c++) {
      for (const j of grid.get(`${cx + a},${cy + b},${cz + c}`) || []) {
        if (j === i) continue;
        const dd = (X[j] - X[i]) ** 2 + (Y[j] - Y[i]) ** 2 + (Z[j] - Z[i]) ** 2;
        if (dd > 0 && dd < best) best = dd;
      }
    }
    if (best < Infinity) d.push(Math.sqrt(best));
  }
  d.sort((a, b) => a - b);
  return d.length ? d[d.length >> 1] : diag / 1000;
}

// ---------------- SPZ (Niantic compressed splats) ----------------
async function parseSpz(buf, progress) {
  progress('Decompressing .spz…');
  const ds = new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip')));
  const raw = await ds.arrayBuffer();
  const dv = new DataView(raw);
  if (dv.getUint32(0, true) !== 0x5053474e) throw new Error('Not an .spz file.');
  const version = dv.getUint32(4, true), n = dv.getUint32(8, true);
  const shDegree = dv.getUint8(12), fracBits = dv.getUint8(13);
  if (version < 2 || version > 3) throw new Error(`Unsupported .spz version ${version}.`);
  const u8 = new Uint8Array(raw);
  let off = 16;
  const posOff = off; off += n * 9;
  const alphaOff = off; off += n;
  const colOff = off; off += n * 3;
  const scaleOff = off; off += n * 3;
  const rotOff = off; off += n * (version >= 3 ? 4 : 3);
  if (off > raw.byteLength) throw new Error('This .spz file is cut short.');
  void shDegree; // higher-order colour terms are not used for display
  const scaleFix = 1 / (1 << fracBits);
  const w = new SplatWriter(n);
  progress(`Converting ${n.toLocaleString()} splats…`);
  const s24 = (o) => { let v = u8[o] | (u8[o + 1] << 8) | (u8[o + 2] << 16); if (v & 0x800000) v |= 0xff000000; return v; };
  for (let i = 0; i < n; i++) {
    const p = posOff + i * 9;
    const x = s24(p) * scaleFix, y = s24(p + 3) * scaleFix, z = s24(p + 6) * scaleFix;
    const c = colOff + i * 3, s = scaleOff + i * 3;
    const col = (b) => (0.5 + SH_C0 * ((b / 255 - 0.5) / 0.15)) * 255;
    let qx, qy, qz, qw;
    if (version >= 3) {
      let comp = u8[rotOff + i * 4] | (u8[rotOff + i * 4 + 1] << 8) | (u8[rotOff + i * 4 + 2] << 16) | (u8[rotOff + i * 4 + 3] << 24);
      comp >>>= 0;
      const largest = comp >>> 30, q = [0, 0, 0, 0], mask = (1 << 9) - 1;
      let sum = 0;
      for (let k = 3; k >= 0; k--) {
        if (k === largest) continue;
        const mag = comp & mask, neg = (comp >>> 9) & 1;
        comp >>>= 10;
        q[k] = Math.SQRT1_2 * (mag / mask) * (neg ? -1 : 1);
        sum += q[k] * q[k];
      }
      q[largest] = Math.sqrt(Math.max(0, 1 - sum));
      [qx, qy, qz, qw] = q;
    } else {
      const r = rotOff + i * 3;
      qx = u8[r] / 127.5 - 1; qy = u8[r + 1] / 127.5 - 1; qz = u8[r + 2] / 127.5 - 1;
      qw = Math.sqrt(Math.max(0, 1 - qx * qx - qy * qy - qz * qz));
    }
    w.push(x, y, z,
      Math.exp(u8[s] / 16 - 10), Math.exp(u8[s + 1] / 16 - 10), Math.exp(u8[s + 2] / 16 - 10),
      col(u8[c]), col(u8[c + 1]), col(u8[c + 2]), u8[alphaOff + i], qw, qx, qy, qz);
  }
  return w.done('spz');
}
