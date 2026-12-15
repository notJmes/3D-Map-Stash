// Gaussian-splat renderer for three.js, adapted from the viewer in the original
// room scan page. Input is the 32-byte ".splat" layout:
//   float32 x,y,z | float32 sx,sy,sz | uint8 r,g,b,a | uint8 qw,qx,qy,qz (q*128+128)
import * as THREE from 'three';

const VERT = /* glsl */`
  precision highp float; precision highp sampler2D;
  uniform sampler2D tex; uniform int texW; uniform vec2 viewport; uniform vec2 focal;
  attribute float splatIndex;
  varying vec4 vColor; varying vec2 vPos;
  void main() {
    int i = int(splatIndex) * 4;
    ivec2 uv = ivec2(i % texW, i / texW);
    vec3 center = texelFetch(tex, uv, 0).xyz;
    vec4 cam = modelViewMatrix * vec4(center, 1.0);
    vec4 clip = projectionMatrix * cam;
    float lim = 1.3 * clip.w;
    if (clip.w <= 0.0 || clip.z < -clip.w || clip.x < -lim || clip.x > lim || clip.y < -lim || clip.y > lim) {
      gl_Position = vec4(0.0, 0.0, 2.0, 1.0); return;
    }
    vec3 ca = texelFetch(tex, uv + ivec2(1, 0), 0).xyz;
    vec3 cb = texelFetch(tex, uv + ivec2(2, 0), 0).xyz;
    vColor  = texelFetch(tex, uv + ivec2(3, 0), 0);
    mat3 Vrk = mat3(ca.x, ca.y, ca.z,  ca.y, cb.x, cb.y,  ca.z, cb.y, cb.z);
    float iz = 1.0 / cam.z;
    mat3 J = mat3(
      focal.x * iz, 0.0, -(focal.x * cam.x) * iz * iz,
      0.0, focal.y * iz, -(focal.y * cam.y) * iz * iz,
      0.0, 0.0, 0.0);
    mat3 T = transpose(mat3(modelViewMatrix)) * J;
    mat3 cov = transpose(T) * Vrk * T;
    float a = cov[0][0] + 0.3, d = cov[1][1] + 0.3, b = cov[0][1];
    float mid = 0.5 * (a + d);
    float rad = sqrt(max(0.1, mid * mid - (a * d - b * b)));
    float l1 = mid + rad, l2 = mid - rad;
    if (l2 <= 0.0) { gl_Position = vec4(0.0, 0.0, 2.0, 1.0); return; }
    vec2 e1 = normalize(vec2(b, l1 - a));
    vec2 e2 = vec2(e1.y, -e1.x);
    vec2 major = min(sqrt(8.0 * l1), 1400.0) * e1;
    vec2 minor = min(sqrt(8.0 * l2), 1400.0) * e2;
    vPos = position.xy;
    vec2 ndc = clip.xy / clip.w + (position.x * major + position.y * minor) * 2.0 / viewport;
    gl_Position = vec4(ndc, clip.z / clip.w, 1.0);
  }`;

const FRAG = /* glsl */`
  precision highp float;
  uniform float opacity; uniform vec3 tint; uniform float tintAmt;
  varying vec4 vColor; varying vec2 vPos;
  void main() {
    float A = dot(vPos, vPos);
    if (A > 1.0) discard;
    float alpha = exp(-4.0 * A) * vColor.a * opacity;
    if (alpha < 0.004) discard;
    gl_FragColor = vec4(mix(vColor.rgb, tint, tintAmt), alpha);
  }`;

// Back-to-front counting sort along the view direction, off the main thread.
const SORT_WORKER = `
  let pos, n, depth, counts = new Uint32Array(65536);
  onmessage = e => {
    if (e.data.pos) { pos = e.data.pos; n = pos.length / 3; depth = new Uint16Array(n); return; }
    const [a, b, c] = e.data.dir;
    let lo = Infinity, hi = -Infinity;
    const z = new Float32Array(n);
    for (let i = 0, j = 0; i < n; i++, j += 3) { const v = a * pos[j] + b * pos[j+1] + c * pos[j+2]; z[i] = v; if (v < lo) lo = v; if (v > hi) hi = v; }
    const k = 65535 / Math.max(hi - lo, 1e-9);
    counts.fill(0);
    for (let i = 0; i < n; i++) { const q = ((z[i] - lo) * k) | 0; depth[i] = q; counts[q]++; }
    let sum = 0;
    for (let q = 0; q < 65536; q++) { const t = counts[q]; counts[q] = sum; sum += t; }
    const order = new Float32Array(n);
    for (let i = 0; i < n; i++) order[counts[depth[i]]++] = i;
    postMessage({ order }, [order.buffer]);
  };`;
const workerUrl = URL.createObjectURL(new Blob([SORT_WORKER], { type: 'text/javascript' }));

const _dir = new THREE.Vector3();
const _inv = new THREE.Matrix4();

export class SplatScan {
  /** @param {ArrayBuffer} buffer raw .splat bytes */
  constructor(buffer, onChange = () => {}) {
    this.onChange = onChange;
    const n = this.count = Math.floor(buffer.byteLength / 32);
    const f = new Float32Array(buffer, 0, n * 8);
    const u = new Uint8Array(buffer, 0, n * 32);
    const texW = 4096, texH = Math.ceil((n * 4) / texW);
    const data = new Float32Array(texW * texH * 4);
    this.positions = new Float32Array(n * 3); // local space
    this.colors = new Uint8Array(n * 3);
    this.alpha = new Uint8Array(n);
    for (let l = 0; l < n; l++) {
      const x = f[l * 8], y = f[l * 8 + 1], z = f[l * 8 + 2];
      const sx = f[l * 8 + 3], sy = f[l * 8 + 4], sz = f[l * 8 + 5];
      const p = l * 32;
      let w = (u[p + 28] - 128) / 128, qx = (u[p + 29] - 128) / 128, qy = (u[p + 30] - 128) / 128, qz = (u[p + 31] - 128) / 128;
      const L = Math.hypot(w, qx, qy, qz) || 1; w /= L; qx /= L; qy /= L; qz /= L;
      // rotation matrix rows scaled by the splat's axis lengths
      const r00 = 1 - 2 * (qy * qy + qz * qz), r01 = 2 * (qx * qy - w * qz), r02 = 2 * (qx * qz + w * qy);
      const r10 = 2 * (qx * qy + w * qz), r11 = 1 - 2 * (qx * qx + qz * qz), r12 = 2 * (qy * qz - w * qx);
      const r20 = 2 * (qx * qz - w * qy), r21 = 2 * (qy * qz + w * qx), r22 = 1 - 2 * (qx * qx + qy * qy);
      const a0 = r00 * sx, a1 = r01 * sy, a2 = r02 * sz;
      const b0 = r10 * sx, b1 = r11 * sy, b2 = r12 * sz;
      const c0 = r20 * sx, c1 = r21 * sy, c2 = r22 * sz;
      const X = l * 16;
      data[X] = x; data[X + 1] = y; data[X + 2] = z;
      data[X + 4] = a0 * a0 + a1 * a1 + a2 * a2;
      data[X + 5] = a0 * b0 + a1 * b1 + a2 * b2;
      data[X + 6] = a0 * c0 + a1 * c1 + a2 * c2;
      data[X + 8] = b0 * b0 + b1 * b1 + b2 * b2;
      data[X + 9] = b0 * c0 + b1 * c1 + b2 * c2;
      data[X + 10] = c0 * c0 + c1 * c1 + c2 * c2;
      data[X + 12] = u[p + 24] / 255; data[X + 13] = u[p + 25] / 255;
      data[X + 14] = u[p + 26] / 255; data[X + 15] = u[p + 27] / 255;
      this.positions[l * 3] = x; this.positions[l * 3 + 1] = y; this.positions[l * 3 + 2] = z;
      this.colors[l * 3] = u[p + 24]; this.colors[l * 3 + 1] = u[p + 25]; this.colors[l * 3 + 2] = u[p + 26];
      this.alpha[l] = u[p + 27];
    }
    const tex = new THREE.DataTexture(data, texW, texH, THREE.RGBAFormat, THREE.FloatType);
    tex.minFilter = tex.magFilter = THREE.NearestFilter;
    tex.generateMipmaps = false;
    tex.needsUpdate = true;
    this.texture = tex;

    this.material = new THREE.ShaderMaterial({
      uniforms: {
        tex: { value: tex }, texW: { value: texW },
        viewport: { value: new THREE.Vector2(1, 1) }, focal: { value: new THREE.Vector2(1, 1) },
        opacity: { value: 1 }, tint: { value: new THREE.Color(0x4fd1ff) }, tintAmt: { value: 0 },
      },
      vertexShader: VERT, fragmentShader: FRAG,
      transparent: true, depthTest: false, depthWrite: false,
      blending: THREE.NormalBlending, side: THREE.DoubleSide,
    });

    const geo = new THREE.InstancedBufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
    geo.setIndex([0, 1, 2, 0, 2, 3]);
    const order = new Float32Array(n);
    for (let i = 0; i < n; i++) order[i] = i;
    this.orderAttr = new THREE.InstancedBufferAttribute(order, 1);
    this.orderAttr.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('splatIndex', this.orderAttr);
    geo.instanceCount = n;
    this.mesh = new THREE.Mesh(geo, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 10;

    // Root object carries the scan -> room transform. Points view shares it.
    this.root = new THREE.Group();
    this.root.matrixAutoUpdate = false;
    this.root.add(this.mesh);

    this.worker = new Worker(workerUrl);
    this.sorting = false; this.pending = false; this.sorted = false;
    this.lastDir = new THREE.Vector3(9, 9, 9);
    this.worker.onmessage = (e) => {
      this.orderAttr.array.set(e.data.order);
      this.orderAttr.needsUpdate = true;
      this.sorting = false; this.sorted = true;
      this.onChange();
      if (this.pending) { this.pending = false; this.sort(this._cam, true); }
    };
    this.worker.postMessage({ pos: this.positions.slice() });
    this.localBounds = robustBounds(this.positions, this.alpha);
  }

  setMatrix(elements) {
    this.root.matrix.fromArray(elements);
    this.root.matrixWorldNeedsUpdate = true;
    this.root.updateMatrixWorld(true);
    this.lastDir.set(9, 9, 9);
  }
  get matrix() { return this.root.matrix; }

  setViewport(w, h, camera) {
    this.material.uniforms.viewport.value.set(w, h);
    this.material.uniforms.focal.value.set(camera.projectionMatrix.elements[0] * w / 2, camera.projectionMatrix.elements[5] * h / 2);
  }

  /** Re-sort if the view direction (in this scan's local frame) changed. */
  sort(camera, force = false) {
    this._cam = camera;
    camera.getWorldDirection(_dir).negate();
    this.root.updateMatrixWorld();
    _inv.copy(this.root.matrixWorld).invert();
    _dir.transformDirection(_inv);
    if (!force && _dir.dot(this.lastDir) > 0.9995) return;
    if (this.sorting) { this.pending = true; return; }
    this.lastDir.copy(_dir);
    this.sorting = true;
    this.worker.postMessage({ dir: [_dir.x, _dir.y, _dir.z] });
  }

  /** A point-cloud version of the scan, for alignment work. */
  makePoints(maxPoints = 200000) {
    if (this.points) return this.points;
    const n = this.count, step = Math.max(1, Math.ceil(n / maxPoints));
    const pos = [], col = [];
    for (let i = 0; i < n; i += step) {
      if (this.alpha[i] < 60) continue;
      pos.push(this.positions[i * 3], this.positions[i * 3 + 1], this.positions[i * 3 + 2]);
      col.push(this.colors[i * 3] / 255, this.colors[i * 3 + 1] / 255, this.colors[i * 3 + 2] / 255);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    const size = this.localBounds.getSize(new THREE.Vector3()).length() * 0.0005;
    const m = new THREE.PointsMaterial({ size, vertexColors: true, sizeAttenuation: true, transparent: true });
    this.points = new THREE.Points(g, m);
    this.points.frustumCulled = false;
    this.points.visible = false;
    this.root.add(this.points);
    return this.points;
  }

  /** Every Nth well-defined splat centre in room coordinates. */
  samplePoints(max, minAlpha = 120) {
    const n = this.count, step = Math.max(1, Math.floor(n / (max * 1.3)));
    const out = [];
    const m = this.root.matrix.elements;
    for (let i = (Math.random() * step) | 0; i < n && out.length < max * 3; i += step) {
      if (this.alpha[i] < minAlpha) continue;
      const x = this.positions[i * 3], y = this.positions[i * 3 + 1], z = this.positions[i * 3 + 2];
      out.push(m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]);
    }
    return new Float32Array(out);
  }

  /** Room-space bounds that ignore stray floaters. */
  worldBounds() {
    return this.localBounds.clone().applyMatrix4(this.root.matrix);
  }

  /**
   * Find the surface under a screen ray by looking for a dense run of splat
   * centres close to the ray (same idea as the original viewer's double-click).
   */
  pick(raycaster) {
    this.root.updateMatrixWorld();
    _inv.copy(this.root.matrixWorld).invert();
    const ray = raycaster.ray.clone().applyMatrix4(_inv);
    const o = ray.origin, d = ray.direction.normalize();
    const diag = this.localBounds.getSize(new THREE.Vector3()).length();
    const gap = Math.max(diag * 0.012, 1e-4), maxT = diag * 4;
    for (const cone of [0.008, 0.016, 0.03]) {
      const hits = [];
      const P = this.positions, A = this.alpha;
      for (let i = 0; i < this.count; i++) {
        if (A[i] < 90) continue;
        const px = P[i * 3] - o.x, py = P[i * 3 + 1] - o.y, pz = P[i * 3 + 2] - o.z;
        const t = px * d.x + py * d.y + pz * d.z;
        if (t < diag * 0.002 || t > maxT) continue;
        const hx = px - d.x * t, hy = py - d.y * t, hz = pz - d.z * t, r = cone * t;
        if (hx * hx + hy * hy + hz * hz < r * r) hits.push(t);
      }
      if (hits.length < 3) continue;
      hits.sort((a, b) => a - b);
      const need = Math.min(6, hits.length);
      for (let k = 0; k + need - 1 < hits.length; k++) {
        if (hits[k + need - 1] - hits[k] < gap) {
          const t = hits[k + Math.floor(need / 2)];
          return o.clone().addScaledVector(d, t).applyMatrix4(this.root.matrixWorld);
        }
      }
    }
    return null;
  }

  dispose() {
    this.worker.terminate();
    this.texture.dispose();
    this.material.dispose();
    this.mesh.geometry.dispose();
    if (this.points) { this.points.geometry.dispose(); this.points.material.dispose(); }
    this.root.removeFromParent();
  }
}

/** Bounds of the 2nd..98th percentile of each axis. */
export function robustBounds(pos, alpha) {
  const n = pos.length / 3, step = Math.max(1, Math.floor(n / 40000));
  const xs = [], ys = [], zs = [];
  for (let i = 0; i < n; i += step) {
    if (alpha && alpha[i] < 60) continue;
    xs.push(pos[i * 3]); ys.push(pos[i * 3 + 1]); zs.push(pos[i * 3 + 2]);
  }
  if (!xs.length) return new THREE.Box3(new THREE.Vector3(-1, -1, -1), new THREE.Vector3(1, 1, 1));
  const q = (a, p) => { a.sort((x, y) => x - y); return a[Math.min(a.length - 1, Math.floor(a.length * p))]; };
  const lo = new THREE.Vector3(q(xs, 0.02), q(ys, 0.02), q(zs, 0.02));
  const hi = new THREE.Vector3(q(xs, 0.98), q(ys, 0.98), q(zs, 0.98));
  return new THREE.Box3(lo, hi);
}
