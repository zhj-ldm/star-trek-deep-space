// 轨道力学：g(h) 近地积分 + 通用变量 Kepler 解析推进（h > 50 km）
import { MU, R_PLANET, G0 } from './constants.js';
import { terrainHeight } from './terrain.js';

export function mag(v) { return Math.hypot(v[0], v[1], v[2]); }
export function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
export function cross(a, b) {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
export const scale = (v, k) => [v[0] * k, v[1] * k, v[2] * k];
export const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const normalize = (v) => { const l = mag(v) || 1; return [v[0] / l, v[1] / l, v[2] / l]; };

/** 地表高度 h（米）：|p| - (R + terrainHeight(dir)) */
export function altitudeOf(p) {
  const r = mag(p);
  const d = normalize(p);
  return r - (R_PLANET + terrainHeight(d[0], d[1], d[2]));
}

export function gravityAt(h) {
  const k = R_PLANET / (R_PLANET + Math.max(0, h));
  return G0 * k * k;
}

/** 近地：g 指向地心，速度/位置显式积分 */
export function integrateGravity(p, v, dt) {
  const r = mag(p);
  const up = [p[0] / r, p[1] / r, p[2] / r];
  const h = r - R_PLANET;
  const g = gravityAt(h);
  const a = scale(up, -g);
  const vNew = add(v, scale(a, dt));
  const pNew = add(p, scale(vNew, dt));
  return { p: pNew, v: vNew, g };
}

// ---------- Stumpff 函数
function stumpffC(z) {
  if (z > 1e-8) return (1 - Math.cos(Math.sqrt(z))) / z;
  if (z < -1e-8) return (Math.cosh(Math.sqrt(-z)) - 1) / (-z);
  return 0.5 - z / 24 + z * z / 720;
}
function stumpffS(z) {
  if (z > 1e-8) {
    const s = Math.sqrt(z);
    return (s - Math.sin(s)) / (s * s * s);
  }
  if (z < -1e-8) {
    const s = Math.sqrt(-z);
    return (Math.sinh(s) - s) / (s * s * s);
  }
  return 1 / 6 - z / 120 + z * z / 5040;
}

/**
 * 通用变量 Kepler 推进（两体、无摄动）。
 * @returns {{p:number[], v:number[]}}
 */
export function keplerPropagate(p0, v0, dt) {
  const r0 = mag(p0);
  const v0sq = dot(v0, v0);
  const rv0 = dot(p0, v0);
  const alpha = 2 / r0 - v0sq / MU;
  const sqrtMu = Math.sqrt(MU);

  // 初值：椭圆轨道用 √μ·α·dt，近抛物/双曲用 √μ·dt/r0
  let chi = alpha > 1e-9
    ? sqrtMu * alpha * dt
    : (dt * sqrtMu) / r0;
  // 牛顿迭代求 chi（rv0 已包含 r0 因子：F 中的系数是 rv0/√μ，不再乘 r0）
  for (let i = 0; i < 80; i++) {
    const z = alpha * chi * chi;
    const C = stumpffC(z);
    const S = stumpffS(z);
    const F = (rv0 / sqrtMu) * chi * chi * C
      + (1 - alpha * r0) * chi * chi * chi * S
      + r0 * chi - sqrtMu * dt;
    const dF = (rv0 / sqrtMu) * chi * (1 - alpha * chi * chi * S)
      + (1 - alpha * r0) * chi * chi * C + r0;
    const step = F / dF;
    chi -= step;
    if (Math.abs(step) < 1e-10 * Math.max(1, Math.abs(chi))) break;
  }

  const z = alpha * chi * chi;
  const C = stumpffC(z), S = stumpffS(z);
  const f = 1 - (chi * chi / r0) * C;
  const g = dt - (chi * chi * chi / sqrtMu) * S;
  const p = add(scale(p0, f), scale(v0, g));
  const r = mag(p);
  const fdot = (sqrtMu / (r * r0)) * chi * (alpha * chi * chi * S - 1);
  const gdot = 1 - (chi * chi / r) * C;
  const v = add(scale(p0, fdot), scale(v0, gdot));
  return { p, v, chi };
}

/**
 * 50 km 交接：用当前数值状态构造 Kepler 状态，并返回交接前后速度差。
 * Kepler 由同一状态构造，Δv 应为 0（数值意义上 < 1 m/s）。
 */
export function keplerHandoff(p, v, dt) {
  const kep = keplerPropagate(p, v, 1e-3);
  const dv = mag(sub(kep.v, v));
  return { dv, kep };
}

/** 轨道根数（调试/HUD 用） */
export function orbitalElements(p, v) {
  const r = mag(p), vv = dot(v, v);
  const energy = vv / 2 - MU / r;
  const a = -MU / (2 * energy);
  const hvec = cross(p, v);
  const e = Math.sqrt(Math.max(0, 1 + (2 * energy * dot(hvec, hvec)) / (MU * MU)));
  return { a, e, energy, periapsis: a * (1 - e), apoapsis: a * (1 + e), hvec };
}
