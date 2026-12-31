// 影片脚本用的轻量时间轴采样工具：缓动 + 关键帧（数值 / 数组统一处理）

export const clamp01 = (u) => Math.max(0, Math.min(1, u));
export const lerp = (a, b, u) => a + (b - a) * u;

export const EASES = {
  linear: (u) => u,
  in: (u) => u * u,
  out: (u) => 1 - (1 - u) * (1 - u),
  inOut: (u) => (u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2),
  inCubic: (u) => u * u * u,
  outCubic: (u) => 1 - Math.pow(1 - u, 3),
  inOutCubic: (u) => (u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2),
  inOutSine: (u) => -(Math.cos(Math.PI * u) - 1) / 2,
  smooth: (u) => u * u * (3 - 2 * u),
};

export function ease(name, u) {
  const fn = typeof name === 'function' ? name : (EASES[name] ?? EASES.inOut);
  return fn(clamp01(u));
}

const isArr = (v) => Array.isArray(v);

/** 线性插值两个值（number 或等长数组） */
export function mix(a, b, u) {
  if (isArr(a)) return a.map((x, i) => mix(x, b[i] ?? x, u));
  return lerp(a, b, u);
}

/**
 * 关键帧采样：keys = [{ t: 秒, v: 数值|数组, e?: 缓动名（作用于「到达这一帧」的区间） }, ...]
 * 两帧之间用后者（或全局 defaultEase）的缓动。t 超出两端则夹在首尾。
 */
export function sampleKeys(keys, t, defaultEase = 'inOut') {
  if (!keys?.length) return undefined;
  if (t <= keys[0].t) return keys[0].v;
  const last = keys[keys.length - 1];
  if (t >= last.t) return last.v;
  for (let i = 0; i < keys.length - 1; i++) {
    const a = keys[i], b = keys[i + 1];
    if (t >= a.t && t <= b.t) {
      const span = Math.max(1e-6, b.t - a.t);
      const u = ease(b.e ?? defaultEase, (t - a.t) / span);
      return mix(a.v, b.v, u);
    }
  }
  return last.v;
}

/** 0→1→0 之类的脉冲窗：t 在 [a,b] 内渐入、[c,d] 内渐出，其余 0 */
export function window01(t, a, b, c, d, eIn = 'inOut') {
  if (t <= a || t >= d) return 0;
  if (t < b) return ease(eIn, (t - a) / Math.max(1e-6, b - a));
  if (t <= c) return 1;
  return 1 - ease(eIn, (t - c) / Math.max(1e-6, d - c));
}
