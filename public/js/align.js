// Scan-to-scan alignment: nearest-neighbour grid, closed-form similarity fit
// (Horn's quaternion method) and trimmed ICP with a coarse orientation search.
import * as THREE from 'three';

export class PointGrid {
  constructor(pts, cell) {
    const n = pts.length / 3;
    let lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) {
      const v = pts[i * 3 + k]; if (v < lo[k]) lo[k] = v; if (v > hi[k]) hi[k] = v;
    }
    // keep the cell table under ~8M entries
    const span = hi.map((h, k) => h - lo[k]);
    while ((span[0] / cell + 1) * (span[1] / cell + 1) * (span[2] / cell + 1) > 8e6) cell *= 1.25;
    this.cell = cell; this.lo = lo; this.pts = pts;
    this.dim = span.map((s) => Math.floor(s / cell) + 1);
    const cells = this.dim[0] * this.dim[1] * this.dim[2];
    const key = new Int32Array(n), count = new Int32Array(cells + 1);
    for (let i = 0; i < n; i++) { key[i] = this.key(pts[i * 3], pts[i * 3 + 1], pts[i * 3 + 2]); count[key[i] + 1]++; }
    for (let c = 0; c < cells; c++) count[c + 1] += count[c];
    this.start = count.slice();
    this.idx = new Int32Array(n);
    const fill = count;
    for (let i = 0; i < n; i++) this.idx[fill[key[i]]++] = i;
  }
  key(x, y, z) {
    const d = this.dim, c = this.cell;
    const ix = Math.min(d[0] - 1, Math.max(0, Math.floor((x - this.lo[0]) / c)));
    const iy = Math.min(d[1] - 1, Math.max(0, Math.floor((y - this.lo[1]) / c)));
    const iz = Math.min(d[2] - 1, Math.max(0, Math.floor((z - this.lo[2]) / c)));
    return ix + d[0] * (iy + d[1] * iz);
  }
  /** index of the nearest point within one cell size, or -1; dist^2 in this.d2 */
  nearest(x, y, z) {
    const d = this.dim, c = this.cell, P = this.pts;
    const fx = (x - this.lo[0]) / c, fy = (y - this.lo[1]) / c, fz = (z - this.lo[2]) / c;
    if (fx < -1 || fy < -1 || fz < -1 || fx > d[0] + 1 || fy > d[1] + 1 || fz > d[2] + 1) return -1;
    const cx = Math.floor(fx), cy = Math.floor(fy), cz = Math.floor(fz);
    let best = c * c, bi = -1;
    for (let a = cz - 1; a <= cz + 1; a++) {
      if (a < 0 || a >= d[2]) continue;
      for (let b = cy - 1; b <= cy + 1; b++) {
        if (b < 0 || b >= d[1]) continue;
        for (let e = cx - 1; e <= cx + 1; e++) {
          if (e < 0 || e >= d[0]) continue;
          const k = e + d[0] * (b + d[1] * a);
          for (let s = this.start[k], t = this.start[k + 1]; s < t; s++) {
            const j = this.idx[s];
            const dx = P[j * 3] - x, dy = P[j * 3 + 1] - y, dz = P[j * 3 + 2] - z;
            const dd = dx * dx + dy * dy + dz * dz;
            if (dd < best) { best = dd; bi = j; }
          }
        }
      }
    }
    this.d2 = best;
    return bi;
  }
}

/** Largest eigenvector of a symmetric 4x4 matrix (Jacobi rotations). */
function topEigenvector4(A) {
  const a = A.map((r) => r.slice());
  const v = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];
  for (let sweep = 0; sweep < 50; sweep++) {
    let off = 0;
    for (let p = 0; p < 4; p++) for (let q = p + 1; q < 4; q++) off += a[p][q] * a[p][q];
    if (off < 1e-22) break;
    for (let p = 0; p < 4; p++) for (let q = p + 1; q < 4; q++) {
      if (Math.abs(a[p][q]) < 1e-30) continue;
      const th = (a[q][q] - a[p][p]) / (2 * a[p][q]);
      const t = Math.sign(th || 1) / (Math.abs(th) + Math.sqrt(th * th + 1));
      const c = 1 / Math.sqrt(t * t + 1), s = t * c;
      for (let k = 0; k < 4; k++) {
        const akp = a[k][p], akq = a[k][q];
        a[k][p] = c * akp - s * akq; a[k][q] = s * akp + c * akq;
      }
      for (let k = 0; k < 4; k++) {
        const apk = a[p][k], aqk = a[q][k];
        a[p][k] = c * apk - s * aqk; a[q][k] = s * apk + c * aqk;
      }
      for (let k = 0; k < 4; k++) {
        const vkp = v[k][p], vkq = v[k][q];
        v[k][p] = c * vkp - s * vkq; v[k][q] = s * vkp + c * vkq;
      }
    }
  }
  let best = 0;
  for (let i = 1; i < 4; i++) if (a[i][i] > a[best][best]) best = i;
  return [v[0][best], v[1][best], v[2][best], v[3][best]];
}

/**
 * Best similarity (rotation, translation, optional uniform scale) mapping
 * src[i] onto dst[i]. src/dst are flat xyz arrays of equal length.
 */
export function fitSimilarity(src, dst, withScale = false) {
  const n = src.length / 3;
  const cs = [0, 0, 0], cd = [0, 0, 0];
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) { cs[k] += src[i * 3 + k]; cd[k] += dst[i * 3 + k]; }
  for (let k = 0; k < 3; k++) { cs[k] /= n; cd[k] /= n; }
  const S = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  let ss = 0;
  for (let i = 0; i < n; i++) {
    const a = [src[i * 3] - cs[0], src[i * 3 + 1] - cs[1], src[i * 3 + 2] - cs[2]];
    const b = [dst[i * 3] - cd[0], dst[i * 3 + 1] - cd[1], dst[i * 3 + 2] - cd[2]];
    ss += a[0] * a[0] + a[1] * a[1] + a[2] * a[2];
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) S[r][c] += a[r] * b[c];
  }
  const [[xx, xy, xz], [yx, yy, yz], [zx, zy, zz]] = S;
  const N = [
    [xx + yy + zz, yz - zy, zx - xz, xy - yx],
    [yz - zy, xx - yy - zz, xy + yx, zx + xz],
    [zx - xz, xy + yx, -xx + yy - zz, yz + zy],
    [xy - yx, zx + xz, yz + zy, -xx - yy + zz],
  ];
  const [w, x, y, z] = topEigenvector4(N);
  const q = new THREE.Quaternion(x, y, z, w).normalize();
  const R = new THREE.Matrix4().makeRotationFromQuaternion(q);
  let s = 1;
  if (withScale && ss > 0) {
    // s = sum(b . R a) / sum |a|^2
    let num = 0;
    const e = R.elements;
    for (let i = 0; i < n; i++) {
      const a0 = src[i * 3] - cs[0], a1 = src[i * 3 + 1] - cs[1], a2 = src[i * 3 + 2] - cs[2];
      const r0 = e[0] * a0 + e[4] * a1 + e[8] * a2, r1 = e[1] * a0 + e[5] * a1 + e[9] * a2, r2 = e[2] * a0 + e[6] * a1 + e[10] * a2;
      num += r0 * (dst[i * 3] - cd[0]) + r1 * (dst[i * 3 + 1] - cd[1]) + r2 * (dst[i * 3 + 2] - cd[2]);
    }
    s = Math.max(1e-3, num / ss);
  }
  const csV = new THREE.Vector3(...cs).applyMatrix4(R).multiplyScalar(s);
  const t = new THREE.Vector3(...cd).sub(csV);
  return new THREE.Matrix4().compose(t, q, new THREE.Vector3(s, s, s));
}

function applyTo(pts, M) {
  const e = M.elements, out = new Float32Array(pts.length);
  for (let i = 0; i < pts.length; i += 3) {
    const x = pts[i], y = pts[i + 1], z = pts[i + 2];
    out[i] = e[0] * x + e[4] * y + e[8] * z + e[12];
    out[i + 1] = e[1] * x + e[5] * y + e[9] * z + e[13];
    out[i + 2] = e[2] * x + e[6] * y + e[10] * z + e[14];
  }
  return out;
}

/**
 * Trimmed ICP. src: room-space points of the moving scan. Returns the extra
 * transform to apply on top of the current one, plus fit quality.
 */
export function icp(src, grid, { iterations = 30, withScale = false, trim = 0.8, inlier } = {}) {
  let total = new THREE.Matrix4();
  let cur = src;
  let stats = { rmse: Infinity, overlap: 0 };
  const n = src.length / 3;
  const pairsS = new Float32Array(src.length), pairsD = new Float32Array(src.length);
  const dists = new Float32Array(n), order = new Uint32Array(n);
  inlier ??= grid.cell * 0.5;
  for (let it = 0; it < iterations; it++) {
    let m = 0, inl = 0;
    for (let i = 0; i < n; i++) {
      const j = grid.nearest(cur[i * 3], cur[i * 3 + 1], cur[i * 3 + 2]);
      if (j < 0) continue;
      pairsS[m * 3] = cur[i * 3]; pairsS[m * 3 + 1] = cur[i * 3 + 1]; pairsS[m * 3 + 2] = cur[i * 3 + 2];
      pairsD[m * 3] = grid.pts[j * 3]; pairsD[m * 3 + 1] = grid.pts[j * 3 + 1]; pairsD[m * 3 + 2] = grid.pts[j * 3 + 2];
      dists[m] = grid.d2; order[m] = m; m++;
      if (grid.d2 < inlier * inlier) inl++;
    }
    if (m < 10) { stats = { rmse: Infinity, overlap: 0 }; break; }
    // keep the closest `trim` fraction of pairs
    const ord = order.subarray(0, m).sort((a, b) => dists[a] - dists[b]);
    const keep = Math.max(10, Math.floor(m * trim));
    const S = new Float32Array(keep * 3), D = new Float32Array(keep * 3);
    let se = 0;
    for (let k = 0; k < keep; k++) {
      const p = ord[k];
      S[k * 3] = pairsS[p * 3]; S[k * 3 + 1] = pairsS[p * 3 + 1]; S[k * 3 + 2] = pairsS[p * 3 + 2];
      D[k * 3] = pairsD[p * 3]; D[k * 3 + 1] = pairsD[p * 3 + 1]; D[k * 3 + 2] = pairsD[p * 3 + 2];
      se += dists[p];
    }
    stats = { rmse: Math.sqrt(se / keep), overlap: inl / n };
    const step = fitSimilarity(S, D, withScale);
    total = step.multiply(total);
    cur = applyTo(src, total);
  }
  return { delta: total, ...stats };
}

const yield_ = () => new Promise((r) => setTimeout(r, 0));

/** One point (the average) per voxel, so dense patches don't dominate the fit. */
export function voxelDown(pts, size) {
  const map = new Map(), acc = [];
  for (let i = 0; i < pts.length; i += 3) {
    const k = `${Math.floor(pts[i] / size)},${Math.floor(pts[i + 1] / size)},${Math.floor(pts[i + 2] / size)}`;
    let j = map.get(k);
    if (j === undefined) { j = acc.length; map.set(k, j); acc.push(0, 0, 0, 0); }
    acc[j] += pts[i]; acc[j + 1] += pts[i + 1]; acc[j + 2] += pts[i + 2]; acc[j + 3]++;
  }
  const out = new Float32Array((acc.length / 4) * 3);
  for (let j = 0, o = 0; j < acc.length; j += 4, o += 3) {
    out[o] = acc[j] / acc[j + 3]; out[o + 1] = acc[j + 1] / acc[j + 3]; out[o + 2] = acc[j + 2] / acc[j + 3];
  }
  return out;
}
function subsample(pts, max) {
  const n = pts.length / 3;
  if (n <= max) return pts;
  const out = new Float32Array(max * 3), step = n / max;
  for (let k = 0; k < max; k++) { const i = Math.floor(k * step) * 3; out[k * 3] = pts[i]; out[k * 3 + 1] = pts[i + 1]; out[k * 3 + 2] = pts[i + 2]; }
  return out;
}

/** Reference pyramid: grids from coarse to fine, as fractions of room size. */
function crop(pts, box) {
  const out = [];
  for (let i = 0; i < pts.length; i += 3) {
    const x = pts[i], y = pts[i + 1], z = pts[i + 2];
    if (x >= box.min.x && x <= box.max.x && y >= box.min.y && y <= box.max.y && z >= box.min.z && z <= box.max.z) out.push(x, y, z);
  }
  return new Float32Array(out);
}

function buildPyramid(ref, diag, levels) {
  // ignore stray floaters far outside the room, they would stretch the grids
  const all = crop(ref.samplePoints(250000, 100), ref.worldBounds().expandByScalar(diag * 0.1));
  return levels.map((f) => new PointGrid(voxelDown(all, diag * f * 0.4), diag * f));
}

/** Run ICP down the pyramid. local: moving points in its own frame. */
function pyramidIcp(local, M, pyramid, { iterations = 12, withScale, diag, from = 0 }) {
  let r = null;
  for (let l = from; l < pyramid.length; l++) {
    r = icp(applyTo(local, M), pyramid[l], { iterations, withScale, trim: 0.85, inlier: pyramid[l].cell * 0.5 });
    if (!Number.isFinite(r.rmse)) return { M, rmse: Infinity, overlap: 0 };
    M = r.delta.clone().multiply(M);
  }
  // final quality, measured the same way for every candidate
  const g = pyramid[pyramid.length - 1];
  const q = icp(applyTo(local, M), g, { iterations: 1, withScale: false, inlier: diag * 0.005 });
  return { M, rmse: q.rmse, overlap: q.overlap };
}

function localSample(scan, diag, max) {
  const pts = [];
  const step = Math.max(1, Math.floor(scan.count / 300000));
  for (let i = 0; i < scan.count; i += step) {
    if (scan.alpha[i] < 100) continue;
    pts.push(scan.positions[i * 3], scan.positions[i * 3 + 1], scan.positions[i * 3 + 2]);
  }
  // voxel size in the scan's own units: estimate from its own bounds
  const ld = scan.localBounds.getSize(new THREE.Vector3()).length();
  const kept = crop(new Float32Array(pts), scan.localBounds.clone().expandByScalar(ld * 0.1));
  return subsample(voxelDown(kept, ld * 0.006), max);
}

/**
 * Global search: try many starting orientations (each axis as "up", 24 yaw
 * steps), centre the scans on each other, run a short coarse ICP, then take
 * the most promising ones down the full pyramid.
 */
export async function autoAlign(moving, ref, { withScale = false, progress = () => {} } = {}) {
  const refBox = ref.worldBounds();
  const diag = refBox.getSize(new THREE.Vector3()).length();
  progress('Preparing…'); await yield_();
  const pyramid = buildPyramid(ref, diag, [0.08, 0.04, 0.02, 0.01, 0.005]);
  const local = localSample(moving, diag, 4000);
  const small = subsample(local, 400);
  // Centroids of evenly spaced points barely depend on orientation, unlike box centres.
  const mean = (p) => { const c = new THREE.Vector3(); for (let i = 0; i < p.length; i += 3) c.x += p[i], c.y += p[i + 1], c.z += p[i + 2]; return c.divideScalar(p.length / 3); };
  const localCenter = mean(local);
  const refCenter = mean(pyramid[3].pts);
  const s = withScale ? diag / moving.localBounds.getSize(new THREE.Vector3()).length() : 1;

  const ups = [[0, 0, 0], [Math.PI, 0, 0], [Math.PI / 2, 0, 0], [-Math.PI / 2, 0, 0], [0, 0, Math.PI / 2], [0, 0, -Math.PI / 2]];
  const inits = [moving.matrix.clone()];
  for (const u of ups) for (let k = 0; k < 24; k++) {
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), (k / 24) * Math.PI * 2)
      .multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(...u)));
    const M = new THREE.Matrix4().compose(new THREE.Vector3(), q, new THREE.Vector3(s, s, s));
    const c = localCenter.clone().applyMatrix4(M);
    inits.push(M.premultiply(new THREE.Matrix4().makeTranslation(refCenter.x - c.x, refCenter.y - c.y, refCenter.z - c.z)));
  }
  const coarse = [];
  for (let c = 0; c < inits.length; c++) {
    const r = pyramidIcp(small, inits[c], pyramid.slice(0, 3), { iterations: 8, withScale, diag });
    // score at the coarse scale so near-misses are not punished yet
    const q = icp(applyTo(small, r.M), pyramid[2], { iterations: 1, inlier: diag * 0.015 });
    coarse.push({ M: r.M, score: q.overlap });
    if (c % 8 === 0) { progress(`Trying orientations… ${Math.round((c / inits.length) * 100)}%`); await yield_(); }
  }
  coarse.sort((a, b) => b.score - a.score);
  let best = null;
  const top = coarse.slice(0, 8);
  for (let k = 0; k < top.length; k++) {
    progress(`Refining best matches… ${k + 1}/${top.length}`); await yield_();
    const r = pyramidIcp(local, top[k].M, pyramid, { iterations: 15, withScale, diag, from: 1 });
    const score = r.overlap - r.rmse / diag;
    if (!best || score > best.score) best = { ...r, score };
  }
  return best;
}

/** Fine ICP from the current pose (assumes it is already roughly right). */
export function refine(moving, ref, { withScale = false } = {}) {
  const diag = ref.worldBounds().getSize(new THREE.Vector3()).length();
  const pyramid = buildPyramid(ref, diag, [0.03, 0.015, 0.008, 0.004]);
  const r = pyramidIcp(localSample(moving, diag, 6000), moving.matrix.clone(), pyramid, { iterations: 20, withScale, diag });
  return { M: r.M, rmse: r.rmse, overlap: r.overlap };
}
