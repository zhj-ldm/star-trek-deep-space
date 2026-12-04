// 大气单次散射（CPU 参考实现，与 GPU 天空着色使用同一套参数与公式）。
// 用于数值验收：随高度连续变化、透明度单调、天顶颜色偏蓝。
import { R_PLANET, ATMO } from './constants.js';

const RE = R_PLANET;
const RT = R_PLANET + ATMO.top_m;

export function densityRayleigh(h) { return Math.exp(-Math.max(0, h) / ATMO.hR_m); }
export function densityMie(h) { return Math.exp(-Math.max(0, h) / ATMO.hM_m); }

function rayleighPhase(mu) { return (3 / (16 * Math.PI)) * (1 + mu * mu); }
function miePhase(mu, g) {
  const g2 = g * g;
  return (1 / (4 * Math.PI)) * ((1 - g2) / Math.pow(1 + g2 - 2 * g * mu, 1.5));
}

/** 射线与球求交（返回近/远 t，无交返回 null） */
export function raySphere(ro, rd, radius) {
  const b = ro[0] * rd[0] + ro[1] * rd[1] + ro[2] * rd[2];
  const c = ro[0] * ro[0] + ro[1] * ro[1] + ro[2] * ro[2] - radius * radius;
  const disc = b * b - c;
  if (disc < 0) return null;
  const s = Math.sqrt(disc);
  return [-b - s, -b + s];
}

/** 从点沿 dir 到大气顶的光学深度（球对称指数大气的解析近似） */
export function opticalDepthToSpace(point, dir, sunDir) {
  // 用垂直近似：τ ≈ β·H·ρ(h)，再做 8 步弦长积分修正
  const r = Math.hypot(point[0], point[1], point[2]);
  const alt = Math.max(0, r - RE);
  const hit = raySphere(point, dir, RT);
  if (!hit) return [0, 0];
  const tEnd = Math.max(0, hit[1]);
  const N = 8;
  let tauR = 0, tauM = 0;
  for (let i = 0; i < N; i++) {
    const t = (i + 0.5) / N * tEnd;
    const x = [point[0] + dir[0] * t, point[1] + dir[1] * t, point[2] + dir[2] * t];
    const h = Math.max(0, Math.hypot(x[0], x[1], x[2]) - RE);
    tauR += densityRayleigh(h) * (tEnd / N);
    tauM += densityMie(h) * (tEnd / N);
  }
  void alt;
  return [tauR, tauM];
}

/**
 * 单次散射：相机在 camPos（行星固定系），沿 dir 观察，返回线性 RGB 辐亮度。
 * 不包含地表反照/多次散射，仅 Rayleigh + Mie 单次散射。
 */
export function singleScattering(camPos, dir, sunDir, steps = ATMO.steps) {
  const hitAtmo = raySphere(camPos, dir, RT);
  if (!hitAtmo) return [0, 0, 0];
  const camR = Math.hypot(camPos[0], camPos[1], camPos[2]);
  let t0 = Math.max(0, hitAtmo[0]);
  let t1 = hitAtmo[1];
  const hitGround = raySphere(camPos, dir, RE);
  if (hitGround) {
    const tg = hitGround[0] > 0 ? hitGround[0] : 0;
    if (tg > 0) t1 = Math.min(t1, tg);
  }
  if (t1 <= t0) return [0, 0, 0];

  const ds = (t1 - t0) / steps;
  const cosTheta = dir[0] * sunDir[0] + dir[1] * sunDir[1] + dir[2] * sunDir[2];
  const pR = rayleighPhase(cosTheta);
  const pM = miePhase(cosTheta, ATMO.mieG);

  const betaR = ATMO.betaR;
  const betaM = ATMO.betaM;
  let tr = 0, tg = 0, tb = 0;
  let odR = 0, odM = 0;

  for (let i = 0; i < steps; i++) {
    const t = t0 + (i + 0.5) * ds;
    const x = [camPos[0] + dir[0] * t, camPos[1] + dir[1] * t, camPos[2] + dir[2] * t];
    const h = Math.max(0, Math.hypot(x[0], x[1], x[2]) - RE);
    const rhoR = densityRayleigh(h);
    const rhoM = densityMie(h);

    // 相机 → 采样点的透过率
    const viewT = [
      Math.exp(-(betaR[0] * odR + betaM * odM)),
      Math.exp(-(betaR[1] * odR + betaM * odM)),
      Math.exp(-(betaR[2] * odR + betaM * odM)),
    ];
    // 采样点 → 太阳（单次散射，忽略二次散射）
    const [sunR, sunM] = opticalDepthToSpace(x, sunDir, sunDir);
    const sunT = [
      Math.exp(-(betaR[0] * sunR + 1.1 * betaM * sunM)),
      Math.exp(-(betaR[1] * sunR + 1.1 * betaM * sunM)),
      Math.exp(-(betaR[2] * sunR + 1.1 * betaM * sunM)),
    ];

    const sunVis = groundShadow(x, sunDir);

    for (let c = 0; c < 3; c++) {
      const sR = betaR[c] * rhoR * pR * viewT[c] * sunT[c];
      const sM = 1.1 * betaM * rhoM * pM * viewT[c] * sunT[c];
      const val = (sR + sM) * ds * ATMO.sunIntensity * sunVis;
      if (c === 0) tr += val;
      else if (c === 1) tg += val;
      else tb += val;
    }

    odR += rhoR * ds;
    odM += rhoM * ds;
  }
  void camR;
  return [tr, tg, tb];
}

/** 太阳可见性（被球体遮挡则为 0） */
function groundShadow(p, sunDir) {
  const hit = raySphere(p, sunDir, RE);
  if (!hit) return 1;
  return hit[1] > 0 ? 0 : 1;
}
