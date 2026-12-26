// 护盾椭球相交判定（GJK，支持任意姿态/三轴半径）。
// 用途：玩家舰/AI 舰开火时若双方护盾椭球范围相交（护盾还没实际碰撞停住），
// 以护盾轮廓为目标点会让光束反向；这时改用舰体表面预采样命中点。
import { Vector3, Quaternion } from 'three';

/** 根据舰船配置与位姿构造护盾椭球：{ center, q, r } */
export function shieldEllipsoidAt(def, origin, quat, out = null) {
  const sh = def?.shield;
  if (!def || !origin || !quat || !sh) return null;
  const c = sh.center ?? [0, 0, 0];
  const center = new Vector3(c[0], c[1], c[2]).applyQuaternion(quat).add(origin);
  const r = sh.radius ?? [1, 1, 1];
  if (out) {
    out.center = center;
    out.q = quat;
    out.r = r;
    return out;
  }
  return { center, q: quat, r };
}

const _d = new Vector3();
const _p = new Vector3();
const _sa = new Vector3();
const _sb = new Vector3();
const _invQ = new Quaternion();
const _invA = new Quaternion();
const _invB = new Quaternion();
const _ie = new Vector3();
const _ab = new Vector3();
const _ac = new Vector3();
const _ap = new Vector3();
const _bp = new Vector3();
const _cp = new Vector3();
const _c1 = new Vector3();
const _c2 = new Vector3();
const _c3 = new Vector3();
const _tmpA = new Vector3();
const _tmpB = new Vector3();
const _tmpC = new Vector3();
const _tmpP = new Vector3();

function supportPoint(shape, invQ, dx, dy, dz, out) {
  // 方向转到椭球局部系；support = Q * (r^2 ⊙ d') / |r ⊙ d'| + center
  _d.set(dx, dy, dz).applyQuaternion(invQ);
  const r = shape.r;
  const ax = r[0] * _d.x;
  const ay = r[1] * _d.y;
  const az = r[2] * _d.z;
  const denom = Math.hypot(ax, ay, az);
  if (denom < 1e-12) {
    out.copy(shape.center);
    return out;
  }
  _p.set(r[0] * ax / denom, r[1] * ay / denom, r[2] * az / denom);
  out.copy(_p).applyQuaternion(shape.q).add(shape.center);
  return out;
}

function pointInsideEllipsoid(shape, invQ, p) {
  _ie.subVectors(p, shape.center).applyQuaternion(invQ);
  const r = shape.r;
  const x = _ie.x / Math.max(1e-6, r[0]);
  const y = _ie.y / Math.max(1e-6, r[1]);
  const z = _ie.z / Math.max(1e-6, r[2]);
  return x * x + y * y + z * z <= 1 + 1e-7;
}

/** 原点是否在四面体 abcd 内（Cramer 解重心坐标） */
function originInTetrahedron(a, b, c, d) {
  _ab.subVectors(b, a);
  _ac.subVectors(c, a);
  _tmpA.subVectors(d, a);
  const det = _ab.dot(_c1.crossVectors(_ac, _tmpA));
  if (Math.abs(det) < 1e-12) return false;
  _ap.copy(a).negate();
  const v = _ap.dot(_c2.crossVectors(_ac, _tmpA)) / det;
  const w = _ab.dot(_c3.crossVectors(_ap, _tmpA)) / det;
  const x = _ab.dot(_c1.crossVectors(_ac, _ap)) / det;
  const u = 1 - v - w - x;
  const eps = 1e-8;
  return u >= -eps && v >= -eps && w >= -eps && x >= -eps;
}

/** 原点到三角形 abc 的最近点重心坐标 [u,v,w]（Ericson 区域判定） */
function closestBaryOnTriangle(a, b, c) {
  _ab.subVectors(b, a);
  _ac.subVectors(c, a);
  _ap.copy(a).negate();
  const d1 = _ab.dot(_ap);
  const d2 = _ac.dot(_ap);
  if (d1 <= 0 && d2 <= 0) return [1, 0, 0];
  _bp.copy(b).negate();
  const d3 = _ab.dot(_bp);
  const d4 = _ac.dot(_bp);
  if (d3 >= 0 && d4 <= d3) return [0, 1, 0];
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const den = d1 - d3;
    const v = den > 1e-12 ? d1 / den : 0;
    return [1 - v, v, 0];
  }
  _cp.copy(c).negate();
  const d5 = _ab.dot(_cp);
  const d6 = _ac.dot(_cp);
  if (d6 >= 0 && d5 <= d6) return [0, 0, 1];
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const den = d2 - d6;
    const w = den > 1e-12 ? d2 / den : 0;
    return [1 - w, 0, w];
  }
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && (d4 - d3) >= 0 && (d5 - d6) >= 0) {
    const den = (d4 - d3) + (d5 - d6);
    const w = den > 1e-12 ? (d4 - d3) / den : 0;
    return [0, 1 - w, w];
  }
  const denom = va + vb + vc;
  if (Math.abs(denom) < 1e-12) return [1, 0, 0];
  const inv = 1 / denom;
  const v = vb * inv;
  const w = vc * inv;
  return [1 - v - w, v, w];
}

/**
 * 求原点到当前单纯形（1~4 个点）的最近点，并给出仍有效的子集索引。
 * 对 4 点先判断原点是否已进入四面体内部（相交）；否则最近点必在边界上，由 1/2/3 点子集覆盖。
 */
function closestPointToSimplex(points) {
  const n = points.length;
  let bestD2 = Infinity;
  let bestPt = null;
  let bestIdx = null;
  for (let mask = 1; mask < (1 << n); mask++) {
    const idx = [];
    for (let i = 0; i < n; i++) if (mask & (1 << i)) idx.push(i);
    const k = idx.length;
    let bary;
    if (k === 1) {
      bary = [1];
    } else if (k === 2) {
      const a = points[idx[0]], b = points[idx[1]];
      const abx = b.x - a.x, aby = b.y - a.y, abz = b.z - a.z;
      const den = abx * abx + aby * aby + abz * abz;
      let t = den > 1e-16 ? -(a.x * abx + a.y * aby + a.z * abz) / den : 0;
      if (t < 0) t = 0; else if (t > 1) t = 1;
      bary = [1 - t, t];
    } else if (k === 3) {
      bary = closestBaryOnTriangle(points[idx[0]], points[idx[1]], points[idx[2]]);
    } else {
      if (originInTetrahedron(points[idx[0]], points[idx[1]], points[idx[2]], points[idx[3]])) {
        return { inside: true, dist2: 0, point: null, activeIndices: idx };
      }
      continue;
    }
    // 合成候选点
    let px = 0, py = 0, pz = 0;
    for (let j = 0; j < k; j++) {
      const p = points[idx[j]];
      px += p.x * bary[j]; py += p.y * bary[j]; pz += p.z * bary[j];
    }
    const d2 = px * px + py * py + pz * pz;
    if (d2 < bestD2) {
      bestD2 = d2;
      bestPt = { x: px, y: py, z: pz };
      const active = [];
      for (let j = 0; j < k; j++) if (bary[j] > 1e-7) active.push(idx[j]);
      bestIdx = active.length ? active : [idx[0]];
    }
  }
  return { inside: false, dist2: bestD2, point: bestPt, activeIndices: bestIdx };
}

/**
 * 两个护盾椭球是否相交（含包含关系）。只做布尔判定，返回 true 表示范围有重叠。
 * @param {{center:Vector3, q:Quaternion, r:number[]}} a
 * @param {{center:Vector3, q:Quaternion, r:number[]}} b
 */
export function shieldsOverlap(a, b) {
  if (!a || !b || !a.center || !b.center || !a.q || !b.q) return false;
  const rA = a.r ?? [1, 1, 1];
  const rB = b.r ?? [1, 1, 1];
  const maxRA = Math.max(rA[0], rA[1], rA[2]);
  const maxRB = Math.max(rB[0], rB[1], rB[2]);
  // 包围球快速排除（绝大多数远距离目标 1 次比较即可跳过 GJK）
  const dx0 = b.center.x - a.center.x;
  const dy0 = b.center.y - a.center.y;
  const dz0 = b.center.z - a.center.z;
  const dist2 = dx0 * dx0 + dy0 * dy0 + dz0 * dz0;
  const sumR = maxRA + maxRB;
  if (dist2 > sumR * sumR) return false;
  const invA = _invA.copy(a.q).invert();
  const invB = _invB.copy(b.q).invert();
  // 一个中心落在另一个椭球内 → 必然相交
  if (pointInsideEllipsoid(a, invA, b.center) || pointInsideEllipsoid(b, invB, a.center)) return true;

  // GJK：在 Minkowski 差 (A-B) 上找原点
  let dx = dx0, dy = dy0, dz = dz0;
  if (dx * dx + dy * dy + dz * dz < 1e-12) { dx = 1; dy = 0; dz = 0; }
  const scale = Math.max(1, sumR);
  const epsLen = scale * 1e-6;
  const epsDot = epsLen * epsLen;
  const simplex = [];
  const p0 = new Vector3();
  supportPoint(a, invA, dx, dy, dz, _sa);
  supportPoint(b, invB, -dx, -dy, -dz, _sb);
  p0.subVectors(_sa, _sb);
  simplex.push(p0);

  for (let iter = 0; iter < 40; iter++) {
    const cp = closestPointToSimplex(simplex);
    if (cp.inside || cp.dist2 <= epsDot) return true;
    // 从最近点指向原点的方向
    const ddx = -cp.point.x, ddy = -cp.point.y, ddz = -cp.point.z;
    if (ddx * ddx + ddy * ddy + ddz * ddz < 1e-16) return true;
    supportPoint(a, invA, ddx, ddy, ddz, _sa);
    supportPoint(b, invB, -ddx, -ddy, -ddz, _sb);
    _tmpP.subVectors(_sa, _sb);
    const supportDot = _tmpP.x * ddx + _tmpP.y * ddy + _tmpP.z * ddz;
    const cpDot = cp.point.x * ddx + cp.point.y * ddy + cp.point.z * ddz;
    // 沿该方向已无法比当前最近点更靠近原点 → 分离（不相交）
    if (supportDot <= cpDot + epsDot) return false;
    const next = [];
    for (const i of cp.activeIndices) next.push(simplex[i]);
    next.push(_tmpP.clone());
    if (next.length > 4) next.splice(0, next.length - 4);
    simplex.length = 0;
    for (const p of next) simplex.push(p);
    if (simplex.length > 4) return true; // 数值异常时保守认为相交，避免光束反向
  }
  // 迭代上限仍未分离：保守按相交处理（宁可切舰体命中点，也不要光束打反）
  return true;
}
