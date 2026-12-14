// 舰体燃烧斑：移植自 new-chat-6/HullBurning.js（WebGPU + TSL 节点材质）。
// 设计要点：
//  - 燃烧斑直接挂在舰体组（或玩家 shipRoot）下，坐标即舰体局部坐标，永久贴合模型，
//    不用每帧同步矩阵；
//  - 每艘舰只有 1 个 InstancedMesh（最多 10 个火斑，1 次 draw call），材质共享，
//    逐帧开销为 0（动画由 TSL 的 time 节点驱动）；不额外挂余烬粒子，保持"贴在装甲上的烧斑"；
//  - 火斑位置通过对舰体外壳三角形做面积加权采样得到（内部舱室/小零件被排除，法线一律朝外，
//    避免火斑贴在内部结构上从外面看像"斜插进舰体"），采样结果按舰型缓存（一次几十 ms）；
//  - 挂在主场景（和焦痕一致），深度测试保留，背面的火斑会被舰体自身遮挡。
import {
  PlaneGeometry, InstancedMesh, Matrix4, Vector3, Quaternion,
  AdditiveBlending, DynamicDrawUsage, DoubleSide,
} from 'three';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import {
  uv, vec3, color, float, mix, smoothstep, mx_noise_float, time, range,
} from 'three/tsl';

const MAX_PATCHES = 10;
const SAMPLE_COUNT = 192;
const Z_AXIS = new Vector3(0, 0, 1);

let _geo = null;
function patchGeometry() {
  if (!_geo) _geo = new PlaneGeometry(1, 1);
  return _geo;
}

let _glowMat = null;
function glowMaterial() {
  if (_glowMat) return _glowMat;
  const mat = new MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    side: DoubleSide,
    blending: AdditiveBlending,
  });
  // 贴面：法线方向已留了偏移，这里再用 polygonOffset 兜底，避免和舰体 z-fighting
  mat.polygonOffset = true;
  mat.polygonOffsetFactor = -4;
  mat.polygonOffsetUnits = -4;

  // 每个实例一个随机噪声偏移，避免所有火斑长得一样
  const seed = range(0, 32);
  const heat = mx_noise_float(vec3(uv().mul(3.2).add(seed), time.mul(1.9).add(seed)))
    .mul(0.5).add(0.5);
  const detail = mx_noise_float(vec3(uv().mul(9).add(seed.mul(0.5)), time.mul(4.6)))
    .mul(0.5).add(0.5);
  const h = heat.mul(0.68).add(detail.mul(0.32));

  // 核心白黄 → 边缘暗红；径向 + 噪声撕边
  let col = mix(color(0x5a1a08), color(0xff7a1e), smoothstep(0.28, 0.62, h));
  col = mix(col, color(0xffe6b0), smoothstep(0.66, 0.94, h));
  const flicker = float(0.7).add(detail.mul(0.5));
  const radial = float(1).sub(smoothstep(0.26, 0.5, uv().sub(0.5).length()));
  const burn = smoothstep(0.2, 0.55, h).mul(radial);

  // 主场景走 ACES tonemap、没有 bloom，颜色提亮一些保持“烧穿装甲”的高亮感
  mat.colorNode = col.mul(flicker).mul(2.6);
  mat.opacityNode = burn.mul(flicker);
  _glowMat = mat;
  return mat;
}

/* ---------------- 表面采样（按舰型缓存） ---------------- */

const sampleCache = new Map();

function buildSamples(frame, count) {
  frame.updateWorldMatrix(true, true);
  const inv = new Matrix4().copy(frame.matrixWorld).invert();
  const rel = new Matrix4();
  const a = new Vector3();
  const b = new Vector3();
  const c = new Vector3();

  // 第一遍：按网格统计三角形面积，只挑真正的外壳（面积占比大的网格）参与采样。
  // 舱室/隔板/内部甲板这类小面积网格不采，否则火斑会贴在舰体内部，从外面看就是"斜插进去"。
  const meshes = [];
  frame.traverse((o) => {
    if (!o.isMesh || !o.geometry || o.isInstancedMesh) return;
    if (o.userData && o.userData.noFragment) return;
    // 特效环/光晕/护盾/碰撞代理之类不是舰壳，不能拿来采点
    if (/ring|glow|halo|aura|beam|trail|warp|light|shield|collider|proxy|helper/i.test(o.name || '')) return;
    let p = o;
    while (p && p !== frame) {
      if (p.name === 'colliderDebug') return;
      p = p.parent;
    }
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    if (!mats.length) return;
    for (const m of mats) {
      // cloakHull = 隐形系统克隆出来的舰体材质（transparent 只是为了做透明度渐变，
      // 仍然写深度、仍然是舰壳），照常参与火斑采样
      if (!m || (m.transparent && m.userData?.cloakHull !== true) || m.depthWrite === false) return;
    }
    if (!o.geometry.getAttribute('position')) return;
    o.geometry.computeBoundingBox();
    const bb = o.geometry.boundingBox;
    // 尺寸用「变换到舰体局部后的包围盒对角线」衡量，避免某些特效网格自带超大缩放而误判
    const rel = new Matrix4().multiplyMatrices(inv, o.matrixWorld);
    const size = bb
      ? bb.min.clone().applyMatrix4(rel).distanceTo(bb.max.clone().applyMatrix4(rel))
      : 1;
    meshes.push({ o, size, rel });
  });
  if (!meshes.length) return fallbackSamples(count);
  const maxSize = Math.max(...meshes.map((m) => m.size));
  // 只保留尺寸不小于最大网格 35% 的网格（主体船壳、机翼等），小零件/内部件全部排除
  const usable = meshes.filter((m) => m.size >= maxSize * 0.35);
  const pool = usable.length ? usable : meshes.slice(0, 1);

  const verts = [];
  const cum = [];
  let total = 0;
  for (const item of pool) {
    const o = item.o;
    const pos = o.geometry.getAttribute('position');
    const index = o.geometry.index;
    const triCount = Math.floor((index ? index.count : pos.count) / 3);
    const stride = Math.max(1, Math.floor(triCount / 90000));
    rel.copy(item.rel);
    for (let t = 0; t < triCount; t += stride) {
      const i0 = index ? index.getX(t * 3) : t * 3;
      const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
      a.fromBufferAttribute(pos, i0).applyMatrix4(rel);
      b.fromBufferAttribute(pos, i1).applyMatrix4(rel);
      c.fromBufferAttribute(pos, i2).applyMatrix4(rel);
      const e1x = b.x - a.x, e1y = b.y - a.y, e1z = b.z - a.z;
      const e2x = c.x - a.x, e2y = c.y - a.y, e2z = c.z - a.z;
      const nx = e1y * e2z - e1z * e2y;
      const ny = e1z * e2x - e1x * e2z;
      const nz = e1x * e2y - e1y * e2x;
      const area = 0.5 * Math.sqrt(nx * nx + ny * ny + nz * nz);
      if (area < 1e-5) continue;
      total += area;
      verts.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
      cum.push(total);
    }
  }
  if (!(total > 0)) return fallbackSamples(count);

  // 舰体包围盒中心：用来把法线掰向外侧（模型里偶有反向绕序的三角形）
  let minx = Infinity, miny = Infinity, minz = Infinity;
  let maxx = -Infinity, maxy = -Infinity, maxz = -Infinity;
  for (let i = 0; i < verts.length; i += 3) {
    const x = verts[i], y = verts[i + 1], z = verts[i + 2];
    if (x < minx) minx = x; if (x > maxx) maxx = x;
    if (y < miny) miny = y; if (y > maxy) maxy = y;
    if (z < minz) minz = z; if (z > maxz) maxz = z;
  }
  const cx = (minx + maxx) / 2;
  const cy = (miny + maxy) / 2;
  const cz = (minz + maxz) / 2;

  const out = new Float32Array(count * 6);
  for (let s = 0; s < count; s++) {
    // 按面积加权抽三角形
    const target = Math.random() * total;
    let lo = 0, hi = cum.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cum[mid] < target) lo = mid + 1; else hi = mid;
    }
    const v = lo * 9;
    const ax = verts[v], ay = verts[v + 1], az = verts[v + 2];
    const bx = verts[v + 3], by = verts[v + 4], bz = verts[v + 5];
    const cx2 = verts[v + 6], cy2 = verts[v + 7], cz2 = verts[v + 8];
    let u = Math.random(), w = Math.random();
    if (u + w > 1) { u = 1 - u; w = 1 - w; }
    const px = ax + (bx - ax) * u + (cx2 - ax) * w;
    const py = ay + (by - ay) * u + (cy2 - ay) * w;
    const pz = az + (bz - az) * u + (cz2 - az) * w;
    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx2 - ax, e2y = cy2 - ay, e2z = cz2 - az;
    let nx = e1y * e2z - e1z * e2y;
    let ny = e1z * e2x - e1x * e2z;
    let nz = e1x * e2y - e1y * e2x;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len; ny /= len; nz /= len;
    // 法线一律朝舰体外侧，保证火斑是"浮在表面"而不是扎进舰体里
    if (nx * (px - cx) + ny * (py - cy) + nz * (pz - cz) < 0) {
      nx = -nx; ny = -ny; nz = -nz;
    }
    out[s * 6] = px; out[s * 6 + 1] = py; out[s * 6 + 2] = pz;
    out[s * 6 + 3] = nx; out[s * 6 + 4] = ny; out[s * 6 + 5] = nz;
  }
  return out;
}

function fallbackSamples(count) {
  const out = new Float32Array(count * 6);
  for (let s = 0; s < count; s++) {
    out[s * 6] = (Math.random() - 0.5) * 10;
    out[s * 6 + 1] = (Math.random() - 0.5) * 10;
    out[s * 6 + 2] = (Math.random() - 0.5) * 10;
    out[s * 6 + 4] = 1;
  }
  return out;
}

function samplesFor(frame, key) {
  const k = key || 'default';
  let s = sampleCache.get(k);
  if (!s) {
    s = buildSamples(frame, SAMPLE_COUNT);
    sampleCache.set(k, s);
  }
  return s;
}

/* ---------------- 燃烧斑管理 ---------------- */

const PATCH_LIFE = 300;    // 舰体没被击毁时，每个火斑存活 5 分钟后熄灭
const PATCH_FADE = 4;      // 熄灭前用 4 秒慢慢缩掉，不是"啪"一下消失

const states = new WeakMap();
const activeFrames = new Set();
const _m = new Matrix4();
const _inv = new Matrix4();
const _q = new Quaternion();
const _q2 = new Quaternion();
const _p = new Vector3();
const _n = new Vector3();
const _s = new Vector3();
const _near = new Vector3();

function stateFor(frame) {
  let st = states.get(frame);
  if (st) return st;
  const inst = new InstancedMesh(patchGeometry(), glowMaterial(), MAX_PATCHES);
  inst.count = 0;
  inst.instanceMatrix.setUsage(DynamicDrawUsage);
  inst.frustumCulled = false;
  inst.renderOrder = 4;
  inst.userData.noFragment = true;
  frame.add(inst);
  st = { inst, patches: [], used: new Set(), n: 0, samples: null };
  states.set(frame, st);
  activeFrames.add(frame);
  return st;
}

/** 命中点（场景坐标）→ 舰体局部坐标；没有命中点返回 null */
function nearLocal(frame, near) {
  if (!near) return null;
  frame.updateWorldMatrix(true, false);
  _inv.copy(frame.matrixWorld).invert();
  return _near
    .set(near.x ?? near[0], near.y ?? near[1], near.z ?? near[2])
    .applyMatrix4(_inv);
}

/** 火斑离表面的偏移量（跟着半径走，贴面但不和舰体 z-fighting） */
const patchOffset = (r) => Math.max(0.45, r * 0.06);

/** 把火斑记录写进实例矩阵（放大 / 熄灭缩小时都走这里） */
function writePatch(st, p) {
  const rr = p.r * (p.fade ?? 1);
  const off = patchOffset(rr);
  _s.set(2 * rr, 2 * rr, 1);
  _m.compose(_p.copy(p.pos).addScaledVector(p.n, off), p.q, _s);
  st.inst.setMatrixAt(p.idx, _m);
  st.inst.instanceMatrix.needsUpdate = true;
}

/**
 * 在舰体表面加一个燃烧斑。
 * @param {Object3D} frame 舰体局部坐标系的根（AI 为 ship.group，玩家为 shipRoot）
 * @param {{ key?: string, length_m?: number, near?: object }} opts
 *        near = 命中点（场景坐标，鱼雷/光束打到的位置）；给了就优先烧在它附近
 * @returns {boolean} 是否真的新增/放大了火斑
 */
export function addHullBurn(frame, { key, length_m = 300, near = null } = {}) {
  if (!frame) return false;
  const st = stateFor(frame);
  if (!st.samples) st.samples = samplesFor(frame, key);
  const pts = st.samples;
  const total = pts.length / 6;

  // 半径严格按舰体等比：舰长的 7%~13%（再小也有 4 m，免得小艇上出现针尖）
  const r = Math.max(4, length_m * 0.1 * (0.7 + Math.random() * 0.6));
  const capR = Math.max(r, length_m * 0.26);

  // 采样：命中点附近优先（鱼雷/脉冲打哪就烧哪），没有命中点就全舰随机
  const lp = nearLocal(frame, near);
  let best = -1;
  let bestW = -1;
  for (let j = 0; j < total; j++) {
    if (st.used.has(j)) continue;
    let w = 0.5 + Math.random();
    if (lp) {
      const dx = pts[j * 6] - lp.x;
      const dy = pts[j * 6 + 1] - lp.y;
      const dz = pts[j * 6 + 2] - lp.z;
      // 与命中点的距离越近权重越高（平方反比太尖，用 1/(0.03+d) 就够集中）
      w /= 0.03 + Math.sqrt(dx * dx + dy * dy + dz * dz);
    }
    if (w > bestW) { bestW = w; best = j; }
  }
  if (best < 0) best = (Math.random() * total) | 0;

  _p.set(pts[best * 6], pts[best * 6 + 1], pts[best * 6 + 2]);
  _n.set(pts[best * 6 + 3], pts[best * 6 + 4], pts[best * 6 + 5]).normalize();

  // 这一处已经有火斑：原地放大（同一块装甲继续烧，而不是旁边再贴一枚），并重新计时
  for (const p of st.patches) {
    if (p.pos.distanceTo(_p) < Math.max(p.r, r) * 0.85) {
      p.r = Math.min(capR, p.r * 1.32);
      p.t = 0;
      p.fade = 1;
      writePatch(st, p);
      return true;
    }
  }
  // 数量上限：把最后一个再放大一点，保持"越打越惨"的观感
  if (st.n >= MAX_PATCHES) {
    const last = st.patches[st.patches.length - 1];
    if (!last) return false;
    last.r = Math.min(Math.max(capR, last.r * 1.1), last.r * 1.32);
    last.t = 0;
    last.fade = 1;
    writePatch(st, last);
    return true;
  }

  st.used.add(best);
  _q.setFromUnitVectors(Z_AXIS, _n);
  _q2.setFromAxisAngle(Z_AXIS, Math.random() * Math.PI * 2);
  _q.multiply(_q2);

  const patch = {
    idx: st.n,
    pos: _p.clone(),
    n: _n.clone(),
    q: _q.clone(),
    r,
    sample: best,
    t: 0,
    fade: 1,
  };
  st.patches.push(patch);
  st.n += 1;
  st.inst.count = st.n;
  writePatch(st, patch);
  return true;
}

/**
 * 每帧推进火斑寿命：5 分钟后开始缩小并在 4 秒内熄灭，腾出的槽位可以再被新命中使用。
 * 舰体被击毁时走 clearHullBurns，不在这里处理。
 */
export function updateHullBurns(dt) {
  if (!activeFrames.size) return;
  for (const frame of activeFrames) {
    const st = states.get(frame);
    if (!st) { activeFrames.delete(frame); continue; }
    if (!st.patches.length) continue;
    let removed = false;
    for (let i = st.patches.length - 1; i >= 0; i--) {
      const p = st.patches[i];
      p.t += dt;
      if (p.t <= PATCH_LIFE) continue;
      p.fade = 1 - (p.t - PATCH_LIFE) / PATCH_FADE;
      if (p.fade <= 0) {
        st.patches.splice(i, 1);
        st.used.delete(p.sample);
        removed = true;
      } else {
        writePatch(st, p);
      }
    }
    if (removed) {
      // 有火斑熄灭了：重排实例下标（最多 10 个，重建一次很便宜）
      st.n = st.patches.length;
      st.inst.count = st.n;
      for (let i = 0; i < st.patches.length; i++) {
        st.patches[i].idx = i;
        writePatch(st, st.patches[i]);
      }
    }
  }
}

/** 舰体被拆解时清掉燃烧斑（舰体组本身会离场，这里只回收引用） */
export function clearHullBurns(frame) {
  const st = frame && states.get(frame);
  if (!st) return;
  frame.remove(st.inst);
  states.delete(frame);
  activeFrames.delete(frame);
}
