// 非类地星球地表「高度分带顶色」生成器。
// 只生成 palette（terrainWorker 写进顶点色、乘在星球贴图上的色调），
// 不改地形高度/网格/渲染方式；类地行星继续用 profiles 里各自写死的绿+灰白调色板。
//
// 规则：
//  1) 每颗星球按高度给 6 段颜色（低地→山脊→峰顶），色相有明确变化，不再是一个颜色乘亮度；
//  2) 非类地不用类地的“绿 + 灰白”，也避免整颗灰黄：暖色星球走 暗红→铁锈→橙金→铜→玫紫→浅桃，
//     冷色/中性岩体走 冷靛/蓝灰→赭棕→铜红→玫紫→冷白 等层次；
//  3) 以星球 key 做 seed 抖动色相/明度，同类别的不同星球也各有差异，不会千篇一律。

const clamp01 = (v) => Math.max(0, Math.min(1, v));
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const wrapHue = (h) => ((h % 360) + 360) % 360;

function rgbToHsl([r, g, b]) {
  const R = clamp01(r), G = clamp01(g), B = clamp01(b);
  const max = Math.max(R, G, B), min = Math.min(R, G, B);
  const l = (max + min) / 2;
  if (max - min < 1e-6) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h;
  if (max === R) h = ((G - B) / d) % 6;
  else if (max === G) h = (B - R) / d + 2;
  else h = (R - G) / d + 4;
  return [wrapHue(h * 60), s, l];
}

function hslToRgb(h, s, l) {
  const H = wrapHue(h) / 360;
  const S = clamp01(s), L = clamp01(l);
  if (S < 1e-5) return [L, L, L];
  const q = L < 0.5 ? L * (1 + S) : L + S - L * S;
  const p = 2 * L - q;
  const f = (t) => {
    let x = t;
    if (x < 0) x += 1;
    if (x > 1) x -= 1;
    if (x < 1 / 6) return p + (q - p) * 6 * x;
    if (x < 1 / 2) return q;
    if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
    return p;
  };
  return [f(H + 1 / 3), f(H), f(H - 1 / 3)];
}

function hashSeed(seed) {
  const str = String(seed ?? 'body');
  let x = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    x ^= str.charCodeAt(i);
    x = Math.imul(x, 16777619) >>> 0;
  }
  // 4 个 [0,1) 伪随机数（稳定、无依赖）
  const out = [];
  for (let i = 0; i < 4; i++) {
    x = (x + 0x6d2b79f5) >>> 0;
    let t = x;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    out.push((((t ^ (t >>> 14)) >>> 0) % 100000) / 100000);
  }
  return out;
}

// 高度分带阈值（米）：比旧 5 段多切几档，常见 0~3 km 地形也能读出颜色层次
const BANDS = [-300, 200, 900, 2000, 3800, 1e9];

/**
 * 由贴图主色生成非类地星球的 6 段高度调色板
 * @param {number[]} baseRgb 行星主色（0..1）
 * @param {string|number} seed 建议传星球 key（同色星球也能各自不同）
 * @returns {{h:number, rgb:number[]}[]}
 */
export function nonEarthlikePalette(baseRgb, seed = 'body') {
  const [h, s, l] = rgbToHsl(baseRgb ?? [0.6, 0.6, 0.6]);
  const r = hashSeed(seed);
  let cols;
  if (s < 0.30) {
    // 低饱和/灰蓝岩体（水星、荒漠类 D、毒雾类 Y…）：冷暗谷底 → 赭棕 → 铜红高地 → 玫紫山脊 → 冷白峰
    const coolHue = 198 + r[0] * 46;         // 冷灰蓝~靛
    const warmHue = 8 + r[1] * 18;           // 赭红/铜棕（避开纯灰黄）
    const roseHue = 338 + r[2] * 26;         // 玫红/紫红
    cols = [
      [coolHue, 0.24 + r[1] * 0.10, 0.25 + r[0] * 0.04],
      [coolHue + 12, 0.18 + r[2] * 0.08, 0.37 + r[3] * 0.03],
      [warmHue, 0.30 + r[0] * 0.12, 0.47 + r[2] * 0.03],
      [warmHue + 6 + r[3] * 6, 0.34 + r[1] * 0.10, 0.57 + r[0] * 0.03],
      [roseHue, 0.22 + r[3] * 0.10, 0.67 + r[1] * 0.03],
      [wrapHue(coolHue + 8), 0.10 + r[2] * 0.06, 0.84 + r[3] * 0.02],
    ];
  } else if (h < 70 || h >= 315) {
    // 暖色星球（火星红、金星黄、暖荒漠）：暗紫红 → 铁锈红 → 橙金 → 铜橙 → 玫铜 → 浅桃
    const hDeep = h - 28 - r[0] * 10;
    const hLow = h - 10 + r[1] * 8;
    const hMid = h + 4 + r[2] * 8;
    const hHigh = Math.min(62, h + 14 + r[3] * 8);
    const hRidge = h - 20 - r[2] * 12;
    cols = [
      [hDeep, clamp(s * 0.95 + 0.08, 0.28, 0.62), 0.25 + r[0] * 0.04],
      [hLow, clamp(s * 1.00 + 0.06, 0.30, 0.66), 0.36 + r[1] * 0.03],
      [hMid, clamp(s * 1.05 + 0.04, 0.32, 0.70), 0.47 + r[2] * 0.04],
      [hHigh, clamp(s * 0.95 + 0.04, 0.30, 0.64), 0.57 + r[3] * 0.04],
      [hRidge, clamp(s * 0.80 + 0.04, 0.26, 0.56), 0.66 + r[1] * 0.04],
      [h + 6, clamp(s * 0.45, 0.20, 0.40), 0.84 + r[0] * 0.03],
    ];
  } else if (h >= 160 && h < 290) {
    // 冷色星球（冰岩/蓝紫/青色）：深靛 → 蓝灰 → 青蓝 → 蓝紫 → 薰衣草紫山脊 → 冰白
    const hBase = h + (r[0] - 0.5) * 16;
    cols = [
      [hBase + 18, 0.34 + r[1] * 0.10, 0.24 + r[2] * 0.04],
      [hBase + 6, 0.30 + r[2] * 0.08, 0.36 + r[3] * 0.03],
      [hBase - 8, 0.32 + r[0] * 0.10, 0.47 + r[1] * 0.04],
      [hBase + 26, 0.28 + r[3] * 0.10, 0.57 + r[2] * 0.04],
      [290 + r[1] * 24, 0.24 + r[0] * 0.10, 0.66 + r[3] * 0.04],
      [hBase + 6, 0.14 + r[2] * 0.08, 0.84 + r[1] * 0.03],
    ];
  } else {
    // 其它（绿/青绿等，非类地不保留类地绿）：深青蓝 → 蓝紫 → 紫粉 → 玫红 → 铜橙 → 浅冰
    cols = [
      [205 + r[0] * 12, 0.30 + r[1] * 0.08, 0.26],
      [232 + r[1] * 12, 0.26 + r[2] * 0.08, 0.37],
      [262 + r[2] * 14, 0.26 + r[0] * 0.08, 0.47],
      [318 + r[3] * 16, 0.28 + r[1] * 0.10, 0.58],
      [18 + r[2] * 16, 0.32 + r[3] * 0.08, 0.66],
      [210 + r[0] * 14, 0.12 + r[1] * 0.06, 0.85],
    ];
  }
  return BANDS.map((b, i) => {
    const [hue, sat, lig] = cols[Math.min(i, cols.length - 1)];
    return { h: b, rgb: hslToRgb(hue, sat, lig) };
  });
}
