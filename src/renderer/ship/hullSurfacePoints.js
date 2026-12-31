// 飞船舰体表面预采样命中点（舰体局部坐标，米；+Z 船头 / +Y 上方）。
// 通用程序处理：加载任意模型时按三角形面积均匀取若干点，再由最远点采样铺开到全舰；
// 护盾掉了 / 双方护盾椭球相交时，相位炮与鱼雷都取这些点里离发射点最近的一个作为命中点。
import { Vector3, Quaternion, Matrix4, Box3 } from 'three';

export const HULL_HIT_POINT_COUNT = 12;
// 牵引光束末端贴合舰体表面用的更密预采样（同型舰只算一次，每帧只做距离比较）
export const TRACTOR_HULL_POINT_COUNT = 128;
const SKIP_ANCESTORS = new Set(['colliderDebug', 'noseAxisDebug', 'shipAttachments', 'shipInterior']);
const _v0 = new Vector3();
const _v1 = new Vector3();
const _v2 = new Vector3();

function halton(index, base) {
  let i = index;
  let f = 1;
  let r = 0;
  while (i > 0) {
    f /= base;
    r += f * (i % base);
    i = Math.floor(i / base);
  }
  return r;
}

function shouldSkipMesh(mesh, root) {
  for (let o = mesh; o && o !== root; o = o.parent) {
    if (o.name && SKIP_ANCESTORS.has(o.name)) return true;
    if (!o.visible) return true;
  }
  return false;
}

function triangleArea(ax, ay, az, bx, by, bz, cx, cy, cz) {
  const ux = bx - ax, uy = by - ay, uz = bz - az;
  const vx = cx - ax, vy = cy - ay, vz = cz - az;
  const nx = uy * vz - uz * vy;
  const ny = uz * vx - ux * vz;
  const nz = ux * vy - uy * vx;
  return 0.5 * Math.hypot(nx, ny, nz);
}

/**
 * 在飞船模型真实三角网格表面取 count 个均匀分布的点（舰体局部坐标）。
 * 按三角形面积加权均匀撒候选点，再用最远点采样把点铺满整艘舰；确定性算法，同型舰结果一致。
 */
export function sampleHullSurfacePoints(root, count = HULL_HIT_POINT_COUNT) {
  if (!root || count <= 0) return [];
  root.updateMatrixWorld(true);
  const invRoot = new Matrix4().copy(root.matrixWorld).invert();
  const mLocal = new Matrix4();
  const meshes = [];
  let totalArea = 0;

  root.traverse((o) => {
    if (!o.isMesh) return;
    if (shouldSkipMesh(o, root)) return;
    const geo = o.geometry;
    const pos = geo?.attributes?.position;
    if (!pos || pos.count < 3) return;
    const idx = geo.index;
    const triCount = Math.floor((idx ? idx.count : pos.count) / 3);
    if (triCount <= 0) return;
    mLocal.multiplyMatrices(invRoot, o.matrixWorld);
    // 一次遍历求面积（只算面积，不存三角形）
    let area = 0;
    for (let t = 0; t < triCount; t++) {
      const i0 = idx ? idx.getX(t * 3) : t * 3;
      const i1 = idx ? idx.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = idx ? idx.getX(t * 3 + 2) : t * 3 + 2;
      const a = _v0.fromBufferAttribute(pos, i0).applyMatrix4(mLocal);
      const b = _v1.fromBufferAttribute(pos, i1).applyMatrix4(mLocal);
      const c = _v2.fromBufferAttribute(pos, i2).applyMatrix4(mLocal);
      const ar = triangleArea(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
      if (ar > 1e-10 && Number.isFinite(ar)) area += ar;
    }
    if (area > 1e-9) {
      meshes.push({ o, geo, pos, idx, triCount, mLocal: mLocal.clone(), area });
      totalArea += area;
    }
  });

  if (!meshes.length || totalArea <= 1e-9) return fallbackHullPoints(root, count);

  // 候选点按各网格面积比例分配，保证大网格覆盖充分、各部件都有候选
  const M = Math.max(768, count * 64);
  const raw = meshes.map((m) => (m.area / totalArea) * M);
  const alloc = raw.map((v) => Math.floor(v));
  let used = alloc.reduce((a, b) => a + b, 0);
  if (used < M) {
    const order = raw.map((v, i) => ({ i, frac: v - alloc[i] })).sort((a, b) => b.frac - a.frac);
    for (let k = 0; used < M && k < order.length; k++, used++) alloc[order[k].i]++;
  }
  const candidates = [];
  let seedIndex = 1;
  for (let mi = 0; mi < meshes.length; mi++) {
    const m = meshes[mi];
    const want = alloc[mi];
    if (!want) continue;
    // 累积面积用于按面积选三角形
    const cum = new Float64Array(m.triCount);
    let acc = 0;
    for (let t = 0; t < m.triCount; t++) {
      const i0 = m.idx ? m.idx.getX(t * 3) : t * 3;
      const i1 = m.idx ? m.idx.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = m.idx ? m.idx.getX(t * 3 + 2) : t * 3 + 2;
      const a = _v0.fromBufferAttribute(m.pos, i0).applyMatrix4(m.mLocal);
      const b = _v1.fromBufferAttribute(m.pos, i1).applyMatrix4(m.mLocal);
      const c = _v2.fromBufferAttribute(m.pos, i2).applyMatrix4(m.mLocal);
      acc += triangleArea(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
      cum[t] = acc;
    }
    if (acc <= 1e-12) continue;
    for (let k = 0; k < want; k++) {
      seedIndex++;
      // 累积面积分层 + Halton 抖动：均匀覆盖每个大面片
      const u = ((k + 0.5) / want) * acc;
      let lo = 0, hi = m.triCount - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (cum[mid] < u) lo = mid + 1; else hi = mid;
      }
      const t = lo;
      const i0 = m.idx ? m.idx.getX(t * 3) : t * 3;
      const i1 = m.idx ? m.idx.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = m.idx ? m.idx.getX(t * 3 + 2) : t * 3 + 2;
      const a = _v0.fromBufferAttribute(m.pos, i0).applyMatrix4(m.mLocal);
      const b = _v1.fromBufferAttribute(m.pos, i1).applyMatrix4(m.mLocal);
      const c = _v2.fromBufferAttribute(m.pos, i2).applyMatrix4(m.mLocal);
      const r1 = Math.sqrt(halton(seedIndex, 2));
      const r2 = halton(seedIndex, 3);
      const w0 = 1 - r1;
      const w1 = r1 * (1 - r2);
      const w2 = r1 * r2;
      candidates.push([
        a.x * w0 + b.x * w1 + c.x * w2,
        a.y * w0 + b.y * w1 + c.y * w2,
        a.z * w0 + b.z * w1 + c.z * w2,
      ]);
    }
  }
  if (!candidates.length) return fallbackHullPoints(root, count);
  if (candidates.length <= count) return candidates;

  // 最远点采样（Farthest Point Sampling）：第一次取离质心最远的点，之后每次取离已选点集最远的候选
  let cx = 0, cy = 0, cz = 0;
  for (const p of candidates) { cx += p[0]; cy += p[1]; cz += p[2]; }
  cx /= candidates.length; cy /= candidates.length; cz /= candidates.length;
  let first = 0, far = -1;
  for (let i = 0; i < candidates.length; i++) {
    const p = candidates[i];
    const d = (p[0] - cx) ** 2 + (p[1] - cy) ** 2 + (p[2] - cz) ** 2;
    if (d > far) { far = d; first = i; }
  }
  const minD = new Float64Array(candidates.length).fill(Infinity);
  const chosen = [first];
  const firstP = candidates[first];
  for (let i = 0; i < candidates.length; i++) {
    const p = candidates[i];
    minD[i] = (p[0] - firstP[0]) ** 2 + (p[1] - firstP[1]) ** 2 + (p[2] - firstP[2]) ** 2;
  }
  minD[first] = -1;
  while (chosen.length < count) {
    let best = -1, bestD = -1;
    for (let i = 0; i < candidates.length; i++) {
      if (minD[i] > bestD) { bestD = minD[i]; best = i; }
    }
    if (best < 0) break;
    chosen.push(best);
    const p = candidates[best];
    minD[best] = -1;
    for (let i = 0; i < candidates.length; i++) {
      if (minD[i] < 0) continue;
      const q = candidates[i];
      const d = (q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2 + (q[2] - p[2]) ** 2;
      if (d < minD[i]) minD[i] = d;
    }
  }
  return chosen.map((i) => candidates[i]);
}

/** 没有可用三角网格时的兜底：包围盒表面均匀取点（仍保证在模型外表面附近） */
function fallbackHullPoints(root, count) {
  const box = new Box3().setFromObject(root);
  const c = box.getCenter(new Vector3());
  const h = box.getSize(new Vector3()).multiplyScalar(0.5);
  const invRoot = new Matrix4().copy(root.matrixWorld).invert();
  c.applyMatrix4(invRoot);
  const hx = Math.max(1, h.x), hy = Math.max(1, h.y), hz = Math.max(1, h.z);
  // 12 个方向：6 个轴向 + 6 个斜向（构成近似八面体-立方体均匀方向集）
  const dirs = [
    [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
    [1, 1, 1], [-1, 1, 1], [1, -1, 1], [-1, -1, 1], [1, 1, -1], [-1, 1, -1],
  ];
  const out = [];
  for (let i = 0; i < Math.min(count, dirs.length); i++) {
    const d = dirs[i];
    // 椭球面沿方向 d 的 support 点：p_i = d_i / sqrt(Σ (d_j / h_j)^2)
    const l = Math.hypot(d[0] / hx, d[1] / hy, d[2] / hz) || 1;
    out.push([c.x + d[0] / l, c.y + d[1] / l, c.z + d[2] / l]);
  }
  return out;
}

/** 把预采样点挂到舰体根节点 userData（克隆模板时随 userData 一起复制） */
export function attachHullSurfacePoints(root, count = HULL_HIT_POINT_COUNT) {
  if (!root) return [];
  const pts = sampleHullSurfacePoints(root, count);
  if (!root.userData) root.userData = {};
  root.userData.hullHitPoints = pts;
  return pts;
}

/** 牵引光束专用：在模型加载时按真实三角网格预先采一批较密的表面点（挂在 userData.tractorHitPoints） */
export function attachTractorSurfacePoints(root, count = TRACTOR_HULL_POINT_COUNT) {
  if (!root) return [];
  const pts = sampleHullSurfacePoints(root, count);
  if (!root.userData) root.userData = {};
  root.userData.tractorHitPoints = pts;
  return pts;
}

export function getTractorSurfacePoints(root, count = TRACTOR_HULL_POINT_COUNT) {
  const pts = root?.userData?.tractorHitPoints;
  if (Array.isArray(pts) && pts.length) return pts;
  // 旧模板/未在加载时采样的模型：兜底用已有的 12 点舰体命中点（不在运行时对高模做全船采样）
  if (root) {
    const basic = root.userData?.hullHitPoints;
    if (Array.isArray(basic) && basic.length) return basic;
  }
  return [];
}

/** 读取舰体预采样点；缺失时按当前模型补算（兜底旧模板/非 loadShip 路径） */
export function getHullSurfacePoints(root, count = HULL_HIT_POINT_COUNT) {
  const pts = root?.userData?.hullHitPoints;
  if (Array.isArray(pts) && pts.length) return pts;
  return attachHullSurfacePoints(root, count);
}

const _invQ = new Quaternion();
const _localFrom = new Vector3();

/**
 * 取舰体预采样点里离 from 最近的一点（同一坐标帧）。
 * @param {object} root 舰体模型根组（其 userData.hullHitPoints 为舰体局部坐标点）
 * @param {Vector3} from 发射点 / 鱼雷当前位置（相机相对/场景帧）
 * @param {Vector3} pos 舰体原点在同一帧的位置
 * @param {Quaternion} quat 舰体姿态
 * @param {Vector3} out 输出世界/场景点
 */
function nearestPointFromList(pts, from, pos, quat, out) {
  if (!pts?.length) {
    out.set(pos.x, pos.y, pos.z);
    return out;
  }
  const dx = from.x - pos.x, dy = from.y - pos.y, dz = from.z - pos.z;
  // 旋转保距：把 from 转到舰体局部系，直接跟局部点比距离，避免逐点做矩阵变换
  _invQ.copy(quat).invert();
  _localFrom.set(dx, dy, dz).applyQuaternion(_invQ);
  let bi = 0, bd = Infinity;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    const ddx = p[0] - _localFrom.x;
    const ddy = p[1] - _localFrom.y;
    const ddz = p[2] - _localFrom.z;
    const d = ddx * ddx + ddy * ddy + ddz * ddz;
    if (d < bd) { bd = d; bi = i; }
  }
  const p = pts[bi];
  out.set(p[0], p[1], p[2]).applyQuaternion(quat).add(pos);
  return out;
}

export function nearestHullSurfacePoint(root, from, pos, quat, out = new Vector3()) {
  if (!root || !pos || !quat) {
    if (out && pos) out.copy(pos);
    return out;
  }
  return nearestPointFromList(getHullSurfacePoints(root), from, pos, quat, out);
}

/** 牵引光束末端的舰体表面点：在预采样的 128 点里找离发射点最近的一点（纯距离比较，每帧微秒级） */
export function nearestTractorSurfacePoint(root, from, pos, quat, out = new Vector3()) {
  if (!root || !pos || !quat) {
    if (out && pos) out.copy(pos);
    return out;
  }
  return nearestPointFromList(getTractorSurfacePoints(root), from, pos, quat, out);
}
