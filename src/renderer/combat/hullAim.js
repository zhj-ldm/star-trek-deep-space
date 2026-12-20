// 视觉落点：让光束从护盾瞄点继续延伸，落到目标舰体的真实模型表面上。
// 伤害 / 命中判定仍使用护盾表面瞄点，这里只计算视觉终点：
//   1) 首选：对目标舰壳网格做射线求交，落到真实模型表面；
//   2) 求不到（从缝隙穿过 / 模型缺失）时由调用方回退到「内缩护盾椭球」hullPointAlongRay；
//   3) 再不行由调用方回退护盾瞄点。
import { Vector3, Quaternion, Matrix4 } from 'three';

// 护盾椭球半径约为舰体包围盒的 1.1~1.22 倍，内缩到 0.80 作为椭球回退落点。
export const HULL_SHIELD_RATIO = 0.80;

const _invQ = new Quaternion();
const _o = new Vector3();
const _d = new Vector3();

/**
 * 沿 origin → aim 的视线求与「内缩护盾椭球」的近交点（椭球回退落点）。
 * @param {Vector3} origin 光束发射点（场景坐标）
 * @param {Vector3} aim    护盾表面瞄点（场景坐标）
 * @param {{center:Vector3,q:Quaternion,r:number[]|number}} e 护盾椭球（场景坐标）
 * @param {Vector3} out    输出落点；命中返回 true 并写入
 * @param {number} [ratio] 内缩比例
 * @returns {boolean} 无有效近交点时返回 false（调用方回退护盾瞄点）
 */
export function hullPointAlongRay(origin, aim, e, out, ratio = HULL_SHIELD_RATIO) {
  if (!e || !e.center || !e.q) return false;
  _invQ.copy(e.q).invert();
  _o.copy(origin).sub(e.center).applyQuaternion(_invQ);
  _d.copy(aim).sub(origin).applyQuaternion(_invQ);
  const r = e.r;
  const rx = (Array.isArray(r) ? Math.abs(r[0] ?? 1) : Math.abs(r ?? 1)) * ratio;
  const ry = (Array.isArray(r) ? Math.abs(r[1] ?? 1) : Math.abs(r ?? 1)) * ratio;
  const rz = (Array.isArray(r) ? Math.abs(r[2] ?? 1) : Math.abs(r ?? 1)) * ratio;
  if (rx < 1e-6 || ry < 1e-6 || rz < 1e-6) return false;

  const ox = _o.x / rx, oy = _o.y / ry, oz = _o.z / rz;
  const dx = _d.x / rx, dy = _d.y / ry, dz = _d.z / rz;
  const a = dx * dx + dy * dy + dz * dz;
  if (a < 1e-12) return false;
  const b = 2 * (ox * dx + oy * dy + oz * dz);
  const c = ox * ox + oy * oy + oz * oz - 1;
  const disc = b * b - 4 * a * c;
  if (disc < 0) return false;
  // 近交点：瞄点在护盾外表面，舰体落点在内缩椭球上，位于瞄点之后（t > 1），
  // 所以沿 origin→aim 方向继续延伸而不是截断在线段内。
  const t = (-b - Math.sqrt(disc)) / (2 * a);
  if (!(t > 0) || t > 3) return false;
  out.copy(origin).lerp(aim, t);
  return true;
}

/* ---------------- 真实舰壳网格求交 ---------------- */

// 与 hullBurn 同一套「舰壳网格」过滤规则：排除特效环/光晕/护盾/碰撞代理/调试节点
const SKIP_NAME = /ring|glow|halo|aura|beam|trail|warp|light|shield|collider|proxy|helper/i;

// 舰体根 -> 舰壳网格数组（相对舰体根的局部矩阵只算一次）
const meshListCache = new WeakMap();

/** 网格相对舰体根的局部矩阵（只依赖各级 local matrix，不依赖世界矩阵是否已刷新） */
function localMatrixOf(root, obj) {
  const chain = [];
  for (let p = obj; p && p !== root; p = p.parent) chain.push(p);
  const m = new Matrix4();
  for (let i = chain.length - 1; i >= 0; i--) {
    chain[i].updateMatrix();
    m.multiply(chain[i].matrix);
  }
  return m;
}

function hullMeshesOf(root) {
  let list = meshListCache.get(root);
  if (list) return list;
  list = [];
  root.traverse((o) => {
    if (!o.isMesh || !o.geometry || o.isInstancedMesh) return;
    if (o.userData?.noFragment) return;
    if (SKIP_NAME.test(o.name || '')) return;
    for (let p = o; p && p !== root; p = p.parent) {
      if (p.name === 'colliderDebug' || p.name === 'noseAxisDebug') return;
    }
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    if (!mats.length) return;
    for (const m of mats) {
      // cloakHull（隐形系统克隆的舰体材质）即使 transparent 也仍是舰壳；其余透明面片是特效
      if (!m || (m.transparent && m.userData?.cloakHull !== true) || m.depthWrite === false) return;
    }
    const pos = o.geometry.getAttribute('position');
    if (!pos) return;
    o.geometry.computeBoundingBox();
    const bb = o.geometry.boundingBox;
    if (!bb) return;
    const rel = localMatrixOf(root, o);
    list.push({
      pos,
      index: o.geometry.index,
      inv: new Matrix4().copy(rel).invert(),
      min: bb.min.clone(),
      max: bb.max.clone(),
    });
  });
  meshListCache.set(root, list);
  return list;
}

const _mo = new Vector3();
const _me = new Vector3();
const _md = new Vector3();

/** 网格局部空间的射线-AABB 粗筛：t 为 [0, maxT] 归一化射线参数 */
function rayBox(o, d, mn, mx, maxT) {
  let t0 = 0, t1 = maxT;
  for (let i = 0; i < 3; i++) {
    const oi = i === 0 ? o.x : i === 1 ? o.y : o.z;
    const di = i === 0 ? d.x : i === 1 ? d.y : d.z;
    const lo = i === 0 ? mn.x : i === 1 ? mn.y : mn.z;
    const hi = i === 0 ? mx.x : i === 1 ? mx.y : mx.z;
    if (Math.abs(di) < 1e-12) {
      if (oi < lo || oi > hi) return false;
    } else {
      let a = (lo - oi) / di;
      let b = (hi - oi) / di;
      if (a > b) { const t = a; a = b; b = t; }
      if (a > t0) t0 = a;
      if (b < t1) t1 = b;
      if (t0 > t1) return false;
    }
  }
  return true;
}

/**
 * 在舰体局部空间内对全部舰壳三角形求最近交点（Möller–Trumbore，双面）。
 * @returns {boolean} 命中则写入 out（舰体局部坐标）
 */
function raycastHullLocal(root, lo, ld, maxDist, out) {
  const list = hullMeshesOf(root);
  if (!list.length) return false;
  // 射线终点取 lo + ld * maxDist 再一起变换到网格局部：参数 t∈[0,1] 等比例覆盖整段，
  // 不受网格缩放影响；bestF 为按 maxDist 归一化的最近命中参数。
  let bestF = 1;
  let found = false;
  for (let mi = 0; mi < list.length; mi++) {
    const m = list[mi];
    _mo.copy(lo).applyMatrix4(m.inv);
    _me.copy(lo).addScaledVector(ld, maxDist).applyMatrix4(m.inv);
    _md.subVectors(_me, _mo);
    if (!rayBox(_mo, _md, m.min, m.max, 1)) continue;
    const pos = m.pos;
    const idx = m.index;
    const triCount = Math.floor((idx ? idx.count : pos.count) / 3);
    const ox = _mo.x, oy = _mo.y, oz = _mo.z;
    const dx = _md.x, dy = _md.y, dz = _md.z;
    for (let t = 0; t < triCount; t++) {
      const i0 = idx ? idx.getX(t * 3) : t * 3;
      const i1 = idx ? idx.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = idx ? idx.getX(t * 3 + 2) : t * 3 + 2;
      const v0x = pos.getX(i0), v0y = pos.getY(i0), v0z = pos.getZ(i0);
      const e1x = pos.getX(i1) - v0x, e1y = pos.getY(i1) - v0y, e1z = pos.getZ(i1) - v0z;
      const e2x = pos.getX(i2) - v0x, e2y = pos.getY(i2) - v0y, e2z = pos.getZ(i2) - v0z;
      // pvec = D × e2
      const px = dy * e2z - dz * e2y;
      const py = dz * e2x - dx * e2z;
      const pz = dx * e2y - dy * e2x;
      const det = e1x * px + e1y * py + e1z * pz;
      if (det > -1e-12 && det < 1e-12) continue;
      const invDet = 1 / det;
      const tx = ox - v0x, ty = oy - v0y, tz = oz - v0z;
      const u = (tx * px + ty * py + tz * pz) * invDet;
      if (u < 0 || u > 1) continue;
      // qvec = T × e1
      const qx = ty * e1z - tz * e1y;
      const qy = tz * e1x - tx * e1z;
      const qz = tx * e1y - ty * e1x;
      const v = (dx * qx + dy * qy + dz * qz) * invDet;
      if (v < 0 || u + v > 1) continue;
      const tt = (e2x * qx + e2y * qy + e2z * qz) * invDet;
      if (tt > 1e-6 && tt < bestF) {
        bestF = tt;
        found = true;
      }
    }
  }
  if (!found) return false;
  out.copy(lo).addScaledVector(ld, bestF * maxDist);
  return true;
}

/* ---------------- 每束光束的落点缓存 ---------------- */

const RESCAN_DT = 0.12;                          // 同一束光束最多每 120 ms 重扫一次模型
const DIR_COS = Math.cos(2.5 * Math.PI / 180);   // 视线方向变化小于 2.5° 时沿用旧局部命中点

const _invM = new Matrix4();
const _lo = new Vector3();
const _la = new Vector3();
const _ld = new Vector3();
const _hitLocal = new Vector3();

/** 新建一份「每人一份」的落点缓存（挂在光束持有者上，随光束复用） */
export function createHullHitCache() {
  return { root: null, local: new Vector3(), dir: new Vector3(), valid: false, at: -1 };
}

/**
 * 光束视觉终点：沿 origin → aim 的视线打到目标舰体真实模型表面。
 * 首次求交后把落点缓存为目标舰局部坐标，之后每帧随舰体刚体运动（不重复全网格扫描）；
 * 视线明显偏转且冷却到期时才重扫。求不到返回 false，由调用方回退椭球/瞄点。
 * @param {import('three').Object3D} root 目标舰体根（如 ship.group / playerGroup）
 * @param {Vector3} origin 光束发射点（场景坐标）
 * @param {Vector3} aim    视线方向上的瞄点（场景坐标）
 * @param {{root:any,local:Vector3,dir:Vector3,valid:boolean,at:number}} cache createHullHitCache() 的缓存
 * @param {Vector3} out    命中时写入模型表面落点（场景坐标）
 * @param {number} [now]   秒级时间戳（缺省用 performance.now）
 */
export function hullSurfacePoint(root, origin, aim, cache, out, now) {
  if (!root) {
    if (cache) cache.valid = false;
    return false;
  }
  if (now === undefined) {
    now = (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now()) * 0.001;
  }
  // 目标舰体根的世界矩阵可能还是上一帧的（主循环尚未渲染），这里只刷新根节点
  root.updateWorldMatrix(true, false);
  _invM.copy(root.matrixWorld).invert();
  _lo.copy(origin).applyMatrix4(_invM);
  _la.copy(aim).applyMatrix4(_invM);
  _ld.subVectors(_la, _lo);
  const dist = _ld.length();
  if (!(dist > 1e-6)) return false;
  _ld.multiplyScalar(1 / dist);

  if (cache && cache.root === root) {
    const fresh = now - cache.at >= RESCAN_DT;
    const turned = cache.dir.dot(_ld) < DIR_COS;
    if (!cache.valid) {
      // 上次没求到：冷却期内不重复全网格扫描
      if (!fresh) return false;
    } else if (!fresh || !turned) {
      out.copy(cache.local).applyMatrix4(root.matrixWorld);
      return true;
    }
  }

  const hit = raycastHullLocal(root, _lo, _ld, dist * 1.25, _hitLocal);
  if (cache) {
    cache.root = root;
    cache.at = now;
    cache.dir.copy(_ld);
    cache.valid = hit;
    if (hit) cache.local.copy(_hitLocal);
  }
  if (!hit) return false;
  out.copy(_hitLocal).applyMatrix4(root.matrixWorld);
  return true;
}
