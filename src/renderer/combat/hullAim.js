// 视觉落点：让光束从护盾瞄点继续延伸，落到舰体（内缩椭球）上。
// 伤害 / 命中判定仍使用护盾表面瞄点，这里只计算视觉终点。
import { Vector3, Quaternion } from 'three';

// 护盾椭球半径约为舰体包围盒的 1.1~1.22 倍，内缩到 0.80 可稳定落在舰体内部，
// 再由 fx 场景的舰体深度代理把 tube 裁在真实舰面。
export const HULL_SHIELD_RATIO = 0.80;

const _invQ = new Quaternion();
const _o = new Vector3();
const _d = new Vector3();

/**
 * 沿 origin → aim 的视线求与「内缩护盾椭球」的近交点（视觉舰体落点）。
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
