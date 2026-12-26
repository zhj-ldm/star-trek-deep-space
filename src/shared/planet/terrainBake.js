// 预烘焙行星地形高度图：从星球自带的全球贴图像素 + 3D 噪声算出一张低分辨率等距圆柱高度图。
// 只在加载某颗星球时算一次（Worker），之后渲染顶点、法线与飞船碰撞都查同一张图，保证高度一致。
import { fbm } from './noise.js';

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const smoothstep = (a, b, x) => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};

/** 原地可分离盒式模糊（x 环绕、y 夹紧），用于柔化海岸线与亮度取样 */
function boxBlur(src, W, H, r) {
  if (!(r > 0)) return;
  const tmp = new Float32Array(W * H);
  const win = r * 2 + 1;
  // 横向
  for (let j = 0; j < H; j++) {
    const row = j * W;
    let sum = 0;
    for (let k = -r; k <= r; k++) sum += src[row + ((k % W) + W) % W];
    for (let i = 0; i < W; i++) {
      tmp[row + i] = sum / win;
      const outI = ((i - r) % W + W) % W;
      const inI = (i + r + 1) % W;
      sum += src[row + inI] - src[row + outI];
    }
  }
  // 纵向
  const inv = 1 / win;
  for (let i = 0; i < W; i++) {
    let sum = 0;
    for (let k = -r; k <= r; k++) sum += tmp[Math.max(0, Math.min(H - 1, k)) * W + i];
    for (let j = 0; j < H; j++) {
      src[j * W + i] = sum * inv;
      const outJ = Math.max(0, Math.min(H - 1, j - r));
      const inJ = Math.max(0, Math.min(H - 1, j + r + 1));
      sum += tmp[inJ * W + i] - tmp[outJ * W + i];
    }
  }
}

/**
 * 生成高度图数据。
 * @param {Uint8ClampedArray|Uint8Array} pixels RGBA 全球贴图（已缩到 iw×ih，顶行=北极）
 * @returns {{w,h,maxH,gamma,data:Uint8Array,landFrac:number,stats:object}}
 */
export function buildTerrainMap({ pixels, iw, ih, W = 2048, H = 1024, maxH = 15000, seed = 0 }) {
  const N = W * H;
  const land = new Float32Array(N);
  const lum = new Float32Array(N);
  const colSrc = new Int32Array(W);
  const rowSrc = new Int32Array(H);
  for (let i = 0; i < W; i++) colSrc[i] = Math.min(iw - 1, Math.floor(((i + 0.5) / W) * iw));
  for (let j = 0; j < H; j++) rowSrc[j] = Math.min(ih - 1, Math.floor(((j + 0.5) / H) * ih));

  // 1) 从全球贴图提取陆海掩码（非蓝色 = 陆地）和低频亮度，高度/颜色都和该星球贴图相关
  let landSum = 0;
  for (let j = 0; j < H; j++) {
    const sy = rowSrc[j] * iw;
    for (let i = 0; i < W; i++) {
      const o = (sy + colSrc[i]) * 4;
      const r = pixels[o] / 255, g = pixels[o + 1] / 255, b = pixels[o + 2] / 255;
      // 海洋：蓝色明显高于红/绿；雪、冰、沙漠、岩石的差值接近 0 → 陆地
      const blueDom = b - (r > g ? r : g);
      const water = smoothstep(0.035, 0.16, blueDom);
      const k = j * W + i;
      land[k] = 1 - water;
      lum[k] = 0.299 * r + 0.587 * g + 0.114 * b;
    }
  }
  boxBlur(land, W, H, 2);
  boxBlur(lum, W, H, 8);

  let landCount = 0;
  for (let k = 0; k < N; k++) if (land[k] > 0.02) landCount++;
  let landFrac = landCount / N;
  // 极端情况（贴图偏色/几乎没有蓝色）：按全陆地处理，别把整颗星球做成死平
  if (landFrac < 0.02) {
    land.fill(1);
    landFrac = 1;
  }

  // 2) 计算原始高度：低频省区（有的地方只有丘陵）+ 脊状山脉 + 低频亮度调制
  const raw = new Float32Array(N);
  const ox = 3.17 + seed * 0.137;
  const oy = -1.93 + seed * 0.071;
  const oz = 5.41 - seed * 0.113;
  let rawMax = 0;
  for (let j = 0; j < H; j++) {
    const lat = (0.5 - (j + 0.5) / H) * Math.PI;
    const cl = Math.cos(lat);
    const dy = Math.sin(lat);
    const row = j * W;
    for (let i = 0; i < W; i++) {
      const k = row + i;
      const l = land[k];
      if (l <= 0.0015) continue;
      const th = ((i + 0.5) / W - 0.5) * 2 * Math.PI;
      const dx = cl * Math.cos(th);
      const dz = -cl * Math.sin(th);
      // 省区尺度：决定这里整体是低丘还是高山（比初版更细，高差更集中在看得出来的区域）
      const prov = smoothstep(0.30, 0.72, fbm(dx * 5.4 + ox, dy * 5.4 + oy, dz * 5.4 + oz, 3) * 0.5 + 0.5);
      // 域扭曲让山脉走向更随机
      const w1 = fbm(dx * 9.0 - ox, dy * 9.0 + oz, dz * 9.0 + oy, 2);
      const w2 = fbm(dx * 8.4 + oz, dy * 8.4 - ox, dz * 8.4 + oy, 2);
      const wx = dx + 0.16 * w1, wy = dy + 0.16 * w2, wz = dz + 0.14 * (w1 - w2);
      // 三层脊状山脉：大山脉(约千公里) + 中尺度的山脊/沟谷(几百公里) + 锯齿状高峰(两百公里)
      const r1 = 1 - Math.min(1, Math.abs(fbm(wx * 34 + ox, wy * 34 + oy, wz * 34 + oz, 3)) * 2.2);
      const r2 = 1 - Math.min(1, Math.abs(fbm(dx * 86 + oz, dy * 86 - ox, dz * 86 + oy, 2)) * 2.4);
      const r3 = 1 - Math.min(1, Math.abs(fbm(dx * 170 + oy, dy * 170 + ox, dz * 170 - oz, 2)) * 2.6);
      const mount = Math.pow(Math.max(0, r1), 1.8) * 0.52
        + Math.pow(Math.max(0, r2), 1.7) * 0.33
        + Math.pow(Math.max(0, r3), 1.5) * 0.15;
      const lows = fbm(dx * 18 + oy, dy * 18 + oz, dz * 18 + ox, 2) * 0.5 + 0.5;
      // 亮度调制：贴图偏亮的高地/荒漠/雪山更容易长高，暗色低地更低（只做温和偏置）
      const bright = clamp01((lum[k] - 0.12) / 0.52);
      const region = 0.07 + 0.93 * prov;
      const amp = 0.72 + 0.56 * bright;
      const relief = region * (0.10 + 0.90 * mount) * (0.62 + 0.38 * lows) * amp;
      const h = l * (0.012 + 0.988 * relief);
      raw[k] = h;
      if (h > rawMax) rawMax = h;
    }
  }
  if (!(rawMax > 1e-6)) rawMax = 1e-6;

  // 3) 取陆地高度 99.8 分位做归一化，少数最高峰压到 maxH，保证整颗星球最高约 maxH
  const BINS = 1024;
  const hist = new Uint32Array(BINS);
  let landNum = 0;
  for (let k = 0; k < N; k++) {
    if (land[k] > 0.02 && raw[k] > 0) {
      landNum++;
      hist[Math.min(BINS - 1, ((raw[k] / rawMax) * (BINS - 1)) | 0)]++;
    }
  }
  let target = Math.max(1, Math.floor(landNum * 0.998));
  let acc = 0, bin = BINS - 1;
  for (let b = 0; b < BINS; b++) {
    acc += hist[b];
    if (acc >= target) { bin = b; break; }
  }
  const q = Math.max(rawMax * 0.35, (bin / (BINS - 1)) * rawMax);
  const invQ = 1 / q;

  // 4) 8-bit 非线性编码：低位山丘分到更多码值，最高正好 maxH
  const GAMMA = 0.72;
  const data = new Uint8Array(N);
  let vMax = 0;
  for (let k = 0; k < N; k++) {
    const r = raw[k] > 0 ? clamp01(raw[k] * invQ) : 0;
    const v = Math.pow(r, GAMMA);
    const b = (v * 255 + 0.5) | 0;
    data[k] = b > 255 ? 255 : b;
    if (b > vMax) vMax = b;
  }

  // 统计（解码后陆地高度分布，写日志/验收用）
  const dec = (b) => maxH * Math.pow(b / 255, 1 / GAMMA);
  let hMin = Infinity, hMax = 0, hSum = 0, n = 0;
  const hh = new Uint32Array(1024);
  for (let k = 0; k < N; k++) {
    const b = data[k];
    if (b <= 0) continue;
    const h = dec(b);
    if (h < hMin) hMin = h;
    if (h > hMax) hMax = h;
    hSum += h; n++;
    hh[Math.min(1023, ((b / 255) * 1023) | 0)]++;
  }
  let med = 0;
  if (n) {
    let a2 = 0;
    for (let b = 0; b < 1024; b++) { a2 += hh[b]; if (a2 >= n * 0.5) { med = dec((b / 1023) * 255); break; } }
  }
  const stats = {
    landFrac: +landFrac.toFixed(3),
    landMin_m: n ? Math.round(hMin) : 0,
    landMedian_m: Math.round(med),
    landMean_m: n ? Math.round(hSum / n) : 0,
    landMax_m: Math.round(hMax),
  };
  console.log('TERRAIN_BAKE', JSON.stringify({ seed, W, H, maxH, ...stats }));
  return { w: W, h: H, maxH, gamma: GAMMA, data, landFrac, stats };
}

export function hashSeed(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
