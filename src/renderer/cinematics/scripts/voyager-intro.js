// 游戏开场 · 《星际迷航：航海家号》片头复刻（约 104.2 秒）
// 依据参考视频（粉丝重置 4K 版，104.19s）逐镜头拆解后纯程序化重制：
//   A 橙色星云序幕（云团涌过 → 推近亮缘 → 7.2s 飞船掠镜远去 → 13.5s 光爆过曝）
//   B 标题卡 STAR TREK / VOYAGER（17.1–21.15s，橙云散开）
//   C 舰腹掠顶（Intrepid 自下而上掠过头顶，镜头仰视右摇）＋ Based Upon 字卡
//   D 蓝色云海 6 个子镜（俯视 3/4 → 侧跟拍 → 绕前低位 → 低角前视 → 压云掉头 → 升高远去）＋ 3 张字卡
//   E 冰月冰原一镜到底（下降 → 淡青行星升起 → 冰峰涌出 → 60s 飞船贴冰峰跃升）＋ 2 张字卡
//   F 黑场字卡（The Doctor）
//   G 环形行星（出场 → 俯冲进环面星尘 → 72.2s 滑入环道 → 长跟拍 → 环面渐暗）＋ 3 张字卡
//   H 日食飞掠（84s 钻石环爆光 → 逆光逼近 → 89–91.5s 贴脸横掠）
//   I 终章星云（锈红行星 + 橙蓝星云 → 94.5s 曲速光条消失 → Created By → 102s 压黑）
// 舞台放在远离主天体（约 2e12 m）的独立坐标原点，用导演的锚点相机把主场景隔开；
// 舞台根节点每帧移到 -相机本地坐标，等价于「相机固定在原点、舞台相对相机摆放」。
import * as THREE from 'three/webgpu';
import { CONFIG } from '../../../shared/config.js';
import { normalizeShipDef, resolveShipModelUrl } from '../../../shared/ship/shipConfig.js';
import { loadShip } from '../../ship/shipModel.js';
import { WarpFx } from '../../effects/warpFx.js';

const TAU = Math.PI * 2;
const DEG = Math.PI / 180;
const DURATION = 104.2;
const WARP_T0 = 93.9; // 终章进曲速启动时刻（+2.0s 飞走 + 0.2s → 96.1s 爆十字星芒）
const STAGE_OFFSET = [1.5e12, 0.6e12, 1.2e12]; // 与 DS9 片头同一块隔离舞台锚点偏移

const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x));
const clamp01 = (x) => clamp(x, 0, 1);
const lerp = (a, b, u) => a + (b - a) * u;
const vadd = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const vsub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const vscale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const vlen = (a) => Math.hypot(a[0], a[1], a[2]) || 1;
const vnorm = (a) => vscale(a, 1 / vlen(a));
const vcross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const smooth = (u) => { u = clamp01(u); return u * u * (3 - 2 * u); };
const windowAlpha = (t, a, b, fin = 0.4, fout = 0.4) => {
  if (t <= a || t >= b) return 0;
  return Math.min(clamp01((t - a) / fin), clamp01((b - t) / fout));
};

// 模块级舞台状态（每次 setup 重建，teardown 清空）
let S = null;

const _tmpObj = new THREE.Object3D();
const _qTmp = new THREE.Quaternion();
const _vF = new THREE.Vector3();
const _vU = new THREE.Vector3();
const _vR = new THREE.Vector3();
const _vU2 = new THREE.Vector3();
const _mTmp = new THREE.Matrix4();

// ============================================================================
// 关键帧曲线（Catmull-Rom 式三次 Hermite，时间可非均匀）
// ============================================================================
function hermite(keys, t) {
  const n = keys.length;
  if (n === 1) return keys[0][1];
  if (t <= keys[0][0]) return keys[0][1];
  if (t >= keys[n - 1][0]) return keys[n - 1][1];
  let i = 0;
  while (i < n - 2 && t > keys[i + 1][0]) i++;
  const t0 = keys[i][0], t1 = keys[i + 1][0];
  const v0 = keys[i][1], v1 = keys[i + 1][1];
  const h = t1 - t0 || 1e-6;
  const u = (t - t0) / h;
  const vm = i > 0 ? keys[i - 1][1] : v0, vp = i < n - 2 ? keys[i + 2][1] : v1;
  const tm = i > 0 ? keys[i - 1][0] : t0 - h, tp = i < n - 2 ? keys[i + 2][0] : t1 + h;
  const u2 = u * u, u3 = u2 * u;
  const h00 = 2 * u3 - 3 * u2 + 1, h10 = u3 - 2 * u2 + u, h01 = -2 * u3 + 3 * u2, h11 = u3 - u2;
  if (Array.isArray(v0)) {
    const m0 = v0.map((_, k) => (v1[k] - vm[k]) / (t1 - tm));
    const m1 = v0.map((_, k) => (vp[k] - v0[k]) / (tp - t0));
    return v0.map((_, k) => h00 * v0[k] + h10 * h * m0[k] + h01 * v1[k] + h11 * h * m1[k]);
  }
  const m0 = (v1 - vm) / (t1 - tm);
  const m1 = (vp - v0) / (tp - t0);
  return h00 * v0 + h10 * h * m0 + h01 * v1 + h11 * h * m1;
}

// ============================================================================
// 程序化 Canvas 贴图
// ============================================================================
function makeCanvas(w, h = w) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return { c, ctx: c.getContext('2d') };
}
function canvasTex(canvas, { srgb = true, clampEdge = true } = {}) {
  const tex = new THREE.CanvasTexture(canvas);
  if (srgb) tex.colorSpace = THREE.SRGBColorSpace;
  if (clampEdge) {
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
  }
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}
function hash2(x, y, seed) {
  const n = Math.sin(x * 127.1 + y * 311.7 + seed * 74.7) * 43758.5453123;
  return n - Math.floor(n);
}
function vnoise(x, y, seed) {
  const xi = Math.floor(x), yi = Math.floor(y);
  const xf = x - xi, yf = y - yi;
  const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
  const a = hash2(xi, yi, seed), b = hash2(xi + 1, yi, seed);
  const c = hash2(xi, yi + 1, seed), d = hash2(xi + 1, yi + 1, seed);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}
function fbm2(x, y, seed, oct = 5) {
  let s = 0, a = 0.5, f = 1;
  for (let i = 0; i < oct; i++) {
    s += a * vnoise(x * f, y * f, seed + i * 13.1);
    f *= 2.03; a *= 0.5;
  }
  return s;
}
function colStops(stops) {
  return (t) => {
    t = clamp01(t);
    const seg = t * (stops.length - 1);
    const i = Math.min(stops.length - 2, Math.floor(seg));
    const f = seg - i;
    const A = stops[i], B = stops[i + 1];
    return [lerp(A[0], B[0], f), lerp(A[1], B[1], f), lerp(A[2], B[2], f)];
  };
}

/** 星云/云气贴图：多倍频噪声 + 径向边缘衰减 + 多段颜色映射（与 DS9 片头同款） */
function makeCloudTexture(seed, stops, size = 256, density = 1.35, wisp = 1.0) {
  const { c, ctx } = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  const d = img.data;
  const col = colStops(stops);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const nx = (x / (size - 1)) * 2 - 1;
      const ny = (y / (size - 1)) * 2 - 1;
      const r = Math.hypot(nx, ny);
      const n = fbm2(nx * 2.6 + seed * 3.7, ny * 2.6 - seed * 2.1, seed, 5);
      const w = fbm2(nx * 6.2 - seed, ny * 6.2 + seed * 1.7, seed + 31.7, 4);
      const edge = Math.pow(clamp01(1 - r), 1.35) * (0.55 + 0.9 * fbm2(nx * 2.2 + 9, ny * 2.2 + 4, seed + 5.5, 3));
      const a = Math.pow(clamp01((n - 0.36) * density + w * 0.18 * wisp), 1.25) * edge * (1.25 + 0.75 * w);
      const cc = col(clamp01((n - 0.34) * 1.5 + w * 0.28));
      const k = (y * size + x) * 4;
      d[k] = cc[0]; d[k + 1] = cc[1]; d[k + 2] = cc[2];
      d[k + 3] = Math.round(clamp01(a) * 255);
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvasTex(c);
}

/** 横向拉丝云贴图：把一维横向噪声拉长的“快速掠过等离子云”（A1 开场用） */
function makeStreakCloudTexture(seed, stops, w = 768, h = 384) {
  const { c, ctx } = makeCanvas(w, h);
  const img = ctx.createImageData(w, h);
  const d = img.data;
  const col = colStops(stops);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const nx = (x / (w - 1)) * 2 - 1;
      const ny = (y / (h - 1)) * 2 - 1;
      const r = Math.hypot(nx * 1.0, ny * 1.25);
      const n = fbm2(nx * 2.1 + seed * 2.3, ny * 5.2 - seed * 1.4, seed, 5);
      const streak = fbm2(nx * 1.2 + seed, ny * 15.0 + seed * 0.7, seed + 23.1, 4);
      // 羽状细丝：脊状噪声让云缘呈“毛刺/火焰丝”而不是一团光晕
      const ridge = 1 - Math.abs(fbm2(nx * 3.4 - seed * 0.9, ny * 22.0 + seed, seed + 41.3, 4) * 2 - 1);
      const edge = Math.pow(clamp01(1 - r), 1.05) * (0.58 + 0.72 * fbm2(nx * 1.9 + 3, ny * 1.9 + 7, seed + 4.4, 3));
      const a = clamp01(Math.pow(clamp01((n - 0.27) * 1.55 + streak * 0.34 + ridge * 0.22), 1.05) * edge * 1.42);
      const cc = col(clamp01((n - 0.3) * 1.45 + streak * 0.32 + ridge * 0.26));
      const k = (y * w + x) * 4;
      d[k] = cc[0]; d[k + 1] = cc[1]; d[k + 2] = cc[2];
      d[k + 3] = Math.round(a * 255);
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvasTex(c);
}

/** 径向光晕贴图 */
function makeGlowTexture(inner = [235, 246, 255], mid = [120, 180, 255], outer = [20, 50, 130], size = 256) {
  const { c, ctx } = makeCanvas(size, size);
  const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  const rgb = (a, k) => `rgba(${a[0]},${a[1]},${a[2]},${k})`;
  g.addColorStop(0, rgb(inner, 1));
  g.addColorStop(0.14, rgb(inner, 0.86));
  g.addColorStop(0.3, rgb(mid, 0.5));
  g.addColorStop(0.55, rgb(outer, 0.2));
  g.addColorStop(1, rgb(outer, 0));
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  return canvasTex(c);
}

/** 小亮点贴图（星空/粒子用） */
function makeSoftDotTexture(size = 64) {
  const { c, ctx } = makeCanvas(size, size);
  const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.3, 'rgba(190,220,255,0.75)');
  g.addColorStop(0.65, 'rgba(90,150,255,0.25)');
  g.addColorStop(1, 'rgba(20,50,140,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  return canvasTex(c);
}

/** 细光环（大气边缘 / 日冕 / 舰体轮廓光晕）：中心留空的亮环 */
function makeHaloRingTexture(size = 256, peak = 0.66, width = 0.075, tint = [1, 1, 1]) {
  const { c, ctx } = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  const d = img.data;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const nx = (x / (size - 1)) * 2 - 1;
      const ny = (y / (size - 1)) * 2 - 1;
      const r = Math.hypot(nx, ny);
      const a = Math.exp(-Math.pow((r - peak) / width, 2)) * 0.95 + Math.exp(-Math.pow((r - peak) / (width * 3.2), 2)) * 0.28;
      const k = (y * size + x) * 4;
      d[k] = 255 * tint[0]; d[k + 1] = 255 * tint[1]; d[k + 2] = 255 * tint[2];
      d[k + 3] = Math.round(clamp01(a * clamp01(1 - r * 0.9)) * 255);
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvasTex(c);
}

/** 放射状光须（A5 光爆 / H 日食爆光） */
function makeSpikeBurstTexture(size = 512, seed = 3.7) {
  const { c, ctx } = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  const d = img.data;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const nx = (x / (size - 1)) * 2 - 1;
      const ny = 1 - (y / (size - 1)) * 2;
      const r = Math.hypot(nx, ny);
      const ang = Math.atan2(ny, nx);
      const rays = 0.35 + 0.65 * fbm2(Math.cos(ang) * 7 + 20, Math.sin(ang) * 7 + 20, seed, 4);
      const streaks = 0.55 + 0.45 * fbm2(ang * 26, r * 3.2, seed + 9.1, 3);
      const fall = Math.pow(clamp01(1 - r), 1.55);
      const core = Math.exp(-Math.pow(r * 3.4, 2)) * 1.15;
      const a = clamp01(fall * rays * streaks * 1.35 + core);
      const k = (y * size + x) * 4;
      d[k] = 255; d[k + 1] = 244 - 40 * r; d[k + 2] = 225 - 90 * r;
      d[k + 3] = Math.round(a * 255);
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvasTex(c);
}

/** A 段右侧“亮缘”：大圆弧形的等离子里壁 + 沿边毛刺光须 */
function makeRimTexture(size = 1024, seed = 5.1) {
  const { c, ctx } = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  const d = img.data;
  const cx = 0.30, cy = -0.02, r0 = 0.74, w0 = 0.052; // 圆心在左中，亮弧落在画布右半
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const nx = (x / (size - 1)) * 2 - 1;
      const ny = 1 - (y / (size - 1)) * 2;
      const dx = nx - cx, dy = ny - cy;
      const r = Math.hypot(dx, dy);
      const ang = Math.atan2(dy, dx);
      const fizz = fbm2(ang * 22, r * 6, seed, 4);
      const fizz2 = fbm2(ang * 52 + 5, r * 11, seed + 3.3, 3);
      const inArc = smooth((ang + 1.25) / 0.35) * smooth((1.25 - ang) / 0.35);
      const band = Math.exp(-Math.pow((r - r0) / w0, 2));
      const outSpikes = Math.exp(-Math.pow((r - r0 - w0) / (w0 * 3.4), 2)) * (0.25 + 0.75 * fizz2) * 0.55;
      const inGlow = Math.exp(-Math.pow((r - r0 + w0 * 0.8) / (w0 * 2.6), 2)) * 0.5;
      let a = (band * (0.55 + 0.95 * fizz) + outSpikes + inGlow) * inArc;
      a = clamp01(a * (0.35 + 0.9 * smooth(r / 0.35)));
      const hot = clamp01(band * 1.15 + outSpikes * 0.5);
      const R = lerp(255, 255, hot), G = lerp(120, 228, hot), B = lerp(24, 160, hot);
      const k = (y * size + x) * 4;
      d[k] = R; d[k + 1] = G; d[k + 2] = B;
      d[k + 3] = Math.round(a * 255);
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvasTex(c);
}

/** A4 钩状日珥亮环（缺口的金色细环） */
function makeHookRingTexture(size = 512) {
  const { c, ctx } = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  const d = img.data;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const nx = (x / (size - 1)) * 2 - 1;
      const ny = 1 - (y / (size - 1)) * 2;
      const r = Math.hypot(nx, ny);
      const ang = Math.atan2(ny, nx);
      const fizz = 0.55 + 0.85 * fbm2(ang * 9 + 3, r * 7, 7.7, 4);
      const band = Math.exp(-Math.pow((r - 0.62) / 0.028, 2));
      const halo = Math.exp(-Math.pow((r - 0.62) / 0.085, 2)) * 0.35;
      // 缺口在左下方（-2.2 rad 附近）
      const gap = 1 - Math.exp(-Math.pow((ang + 2.2) / 0.38, 2)) * 0.92;
      const a = clamp01((band * fizz + halo) * gap);
      const hot = clamp01(band * 1.2);
      const k = (y * size + x) * 4;
      d[k] = 255; d[k + 1] = lerp(170, 240, hot); d[k + 2] = lerp(60, 170, hot);
      d[k + 3] = Math.round(a * 255);
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvasTex(c);
}

/** A 段太阳表面/亮缘（16:9 整屏贴图）：右半为颗粒状炽热等离子体，左边界是一道向右弯的亮缘，边缘带羽状毛刺 */
function makeSunSurfaceTexture(w = 1024, h = 576, seed = 4.2) {
  const { c, ctx } = makeCanvas(w, h);
  const img = ctx.createImageData(w, h);
  const d = img.data;
  const A = w / h;              // 以画面高度为单位做圆
  const Xc = 1.811, Yc = 0.9175, R = 0.9255; // 亮缘：顶端收在 u≈0.95，中下段最左 u≈0.50，底端 u≈0.50；圆心在画面右下方之外
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const u = x / (w - 1);
      const v = y / (h - 1);
      const X = u * A, Y = v;
      const dx = X - Xc, dy = Y - Yc;
      const dist = Math.hypot(dx, dy);
      const ang = Math.atan2(dy, dx);
      const inside = dist < R;
      const k = (y * w + x) * 4;
      let r = 0, g = 0, b = 0, a = 0;
      if (inside) {
        const dR = dist / R;
        const f1 = fbm2(u * 16 + seed, v * 9 - seed, seed, 5);
        const f2 = fbm2(u * 44 - seed, v * 25 + seed, seed + 3.1, 4);
        const cells = 1 - Math.abs(fbm2(u * 26 + seed, v * 15 - seed, seed + 7.7, 4) * 2 - 1);
        const gran = clamp01(0.32 + (f1 - 0.5) * 1.15 + (f2 - 0.5) * 0.62 + cells * 0.36);
        const limb = Math.pow(dR, 7);
        const t = clamp01(0.06 + gran * 0.62 + limb * 0.66);
        // 色带：深橙 → 亮橙 → 金黄 → 近白
        if (t < 0.36) { const f = t / 0.36; r = lerp(150, 255, f); g = lerp(56, 142, f); b = lerp(5, 26, f); }
        else if (t < 0.72) { const f = (t - 0.36) / 0.36; r = 255; g = lerp(142, 204, f); b = lerp(26, 92, f); }
        else if (t < 0.9) { const f = (t - 0.72) / 0.18; r = 255; g = lerp(204, 238, f); b = lerp(92, 168, f); }
        else { const f = (t - 0.9) / 0.1; r = 255; g = lerp(238, 252, f); b = lerp(168, 224, f); }
        a = 1;
      } else {
        const out = dist - R;
        const fizz = fbm2(Math.cos(ang) * 9 + 5, Math.sin(ang) * 9 + 3, seed + 11, 4);
        const fizz2 = fbm2(Math.cos(ang) * 34, Math.sin(ang) * 34, seed + 17, 3);
        const spikeLen = 0.006 + 0.05 * Math.pow(fizz, 1.6);
        const spike = clamp01(1 - out / spikeLen) * (0.35 + 0.65 * fizz2);
        const glow = Math.exp(-out / 0.038) * 0.5;
        a = clamp01(spike * 0.92 + glow);
        const hot = clamp01(spike * 0.9 + Math.exp(-out / 0.012));
        r = 255; g = Math.round(lerp(150, 236, hot)); b = Math.round(lerp(36, 170, hot));
      }
      d[k] = r; d[k + 1] = g; d[k + 2] = b; d[k + 3] = Math.round(a * 255);
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvasTex(c);
}

/** A 段巨型日珥环：从画面底部中间向左上拱起、再扫向右上角的发光弧（16:9 整屏贴图，透明底） */
function makePromTexture(w = 1024, h = 576) {
  const { c, ctx } = makeCanvas(w, h);
  ctx.clearRect(0, 0, w, h);
  const drawPath = (pts, lw, color, blur) => {
    ctx.save();
    ctx.filter = `blur(${blur}px)`;
    ctx.strokeStyle = color;
    ctx.lineWidth = lw;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(pts[0][0] * w, pts[0][1] * h);
    for (let i = 1; i < pts.length - 1; i++) {
      const xc = (pts[i][0] + pts[i + 1][0]) * 0.5 * w;
      const yc = (pts[i][1] + pts[i + 1][1]) * 0.5 * h;
      ctx.quadraticCurveTo(pts[i][0] * w, pts[i][1] * h, xc, yc);
    }
    const last = pts[pts.length - 1];
    ctx.lineTo(last[0] * w, last[1] * h);
    ctx.stroke();
    ctx.restore();
  };
  const shrink = (pts, k, ox, oy) => pts.map(([x, y]) => [0.55 + (x - 0.55) * k + ox, 0.6 + (y - 0.6) * k + oy]);
  // 主环：底部中间起 → 左上拱顶 → 扫向右上角
  const main = [[0.58, 1.08], [0.43, 0.97], [0.31, 0.80], [0.26, 0.60], [0.32, 0.42], [0.48, 0.27], [0.72, 0.17], [0.92, 0.08], [1.04, 0.0]];
  drawPath(main, 64, 'rgba(255,132,28,0.5)', 30);
  drawPath(main, 26, 'rgba(255,184,72,0.62)', 12);
  drawPath(main, 9, 'rgba(255,226,150,0.88)', 5);
  drawPath(main, 3, 'rgba(255,250,228,1)', 1.5);
  // 内侧副环（磁力线）
  const sub = shrink(main, 0.72, 0.06, 0.03);
  drawPath(sub, 12, 'rgba(255,168,58,0.5)', 7);
  drawPath(sub, 3, 'rgba(255,232,176,0.85)', 1.5);
  return canvasTex(c);
}

/** H 段日食日冕：细亮环 + 外扩羽毛状日冕光（ringR 为月盘半径占贴图半宽的比例） */
function makeCoronaTexture(size = 512, ringR = 0.323, seed = 6.3) {
  const { c, ctx } = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  const d = img.data;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const nx = (x / (size - 1)) * 2 - 1;
      const ny = 1 - (y / (size - 1)) * 2;
      const r = Math.hypot(nx, ny);
      const ang = Math.atan2(ny, nx);
      const fizz = 0.35 + 0.9 * fbm2(Math.cos(ang) * 5.5 + 11, Math.sin(ang) * 5.5 + 7, seed, 4);
      const ray = 0.3 + 0.7 * Math.pow(fbm2(ang * 3.4, r * 4.0, seed + 4.4, 4), 1.4);
      const ring = Math.exp(-Math.pow((r - ringR) / 0.014, 2)) * 1.1;
      const halo = Math.exp(-Math.pow((r - ringR) / 0.085, 2)) * 0.6 * fizz;
      const outer = r > ringR ? Math.pow(clamp01(1 - (r - ringR) / 0.42), 2.4) * ray * fizz * 0.9 : 0;
      const a = clamp01(ring + halo + outer);
      const hot = clamp01(ring * 1.1 + halo);
      const k = (y * size + x) * 4;
      d[k] = 255;
      d[k + 1] = Math.round(lerp(206, 244, hot));
      d[k + 2] = Math.round(lerp(158, 224, hot));
      d[k + 3] = Math.round(a * 255);
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvasTex(c);
}

/** 极光帷幔贴图（E 段夜空：竖向丝缕 + 波浪帘带，青绿→蓝白） */
function makeAuroraTexture(w = 1024, h = 512, seed = 7.3) {
  const { c, ctx } = makeCanvas(w, h);
  const img = ctx.createImageData(w, h);
  const d = img.data;
  for (let y = 0; y < h; y++) {
    const v = 1 - y / (h - 1);            // 0=底 1=顶
    for (let x = 0; x < w; x++) {
      const u = x / (w - 1);
      // 帘带中线随 u 起伏（左侧低、右侧高，形成斜贯夜空的极光带）
      const bandY = 0.40 + 0.20 * Math.sin(u * 2.4 + 0.6 + seed * 0.3) + 0.08 * fbm2(u * 2.2 + seed, 1.7, seed + 1.1, 3);
      const warp = (fbm2(u * 3.2 + seed, v * 1.4, seed + 2.1, 3) - 0.5) * 0.09;
      const uu = u + warp;
      const fine = fbm2(uu * 42 + seed * 3, v * 1.6, seed + 5.3, 3);
      const mid = fbm2(uu * 15 + seed, v * 2.4, seed + 9.1, 3);
      const ray = Math.pow(clamp01(fine * 0.75 + mid * 0.55), 2.1);
      const bandW = 0.16 + 0.08 * fbm2(u * 3.6, 3.3, seed + 4.4, 3);
      const band = Math.pow(clamp01(1 - Math.abs(v - bandY) / bandW), 1.4);
      const fall = smooth(v / 0.18) * smooth((1 - v) / 0.3);
      const a = clamp01((ray * 1.05 + mid * mid * 0.55) * band * fall);
      const hot = clamp01(a * 1.5);
      const k = (y * w + x) * 4;
      d[k] = Math.round(lerp(36, 170, hot));
      d[k + 1] = Math.round(lerp(120, 255, hot));
      d[k + 2] = Math.round(lerp(150, 240, hot));
      d[k + 3] = Math.round(clamp01(a * 0.92) * 255);
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvasTex(c);
}

/** 行星环径向条带贴图（RingGeometry 的 uv 以环心为 (0.5,0.5) 平面映射） */
function makeRingTexture(size = 1024, seed = 2.9, { tint = [200, 216, 236], inner = 0.34, outer = 0.985 } = {}) {
  const { c, ctx } = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  const d = img.data;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const nx = (x / (size - 1)) * 2 - 1;
      const ny = 1 - (y / (size - 1)) * 2;
      const r = Math.hypot(nx, ny);
      let a = 0;
      if (r > inner && r < outer) {
        const t = (r - inner) / (outer - inner);
        // 多层径向密度：细环纹 + 大块明暗 + 一条明显环缝（卡西尼缝）
        const fine = fbm2(r * 90, 0.37, seed, 4);
        const coarse = fbm2(r * 16 + 3, 1.71, seed + 5.5, 4);
        let dens = clamp01(0.22 + (fine - 0.42) * 1.35 + (coarse - 0.5) * 0.7);
        dens *= smooth((r - inner) / 0.03) * smooth((outer - r) / 0.035);
        const gap = Math.exp(-Math.pow((r - 0.645) / 0.011, 2)) * 0.92 + Math.exp(-Math.pow((r - 0.43) / 0.006, 2)) * 0.6;
        a = clamp01(dens * (1 - gap));
      }
      const k = (y * size + x) * 4;
      d[k] = tint[0]; d[k + 1] = tint[1]; d[k + 2] = tint[2];
      d[k + 3] = Math.round(a * 255);
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvasTex(c);
}

/** 行星表面贴图（等距圆柱 512×256）：按类型生成不同色带/海陆纹理 */
function makePlanetTexture(kind, seed = 1.0) {
  const w = 512, h = 256;
  const { c, ctx } = makeCanvas(w, h);
  const img = ctx.createImageData(w, h);
  const d = img.data;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const u = x / w;                 // 经度 0..1
      const v = y / (h - 1);           // 0 = 北极，1 = 南极
      const lat = (0.5 - v) * Math.PI; // -PI/2..PI/2
      let R = 200, G = 200, B = 200;
      if (kind === 'ice') {
        const n = fbm2(u * 5.2 + seed, v * 9.5 + seed * 2, seed, 5);
        const wisp = fbm2(u * 10.5 - seed, v * 14 - seed, seed + 7.7, 4);
        const pole = smooth((v - 0.16) / 0.2) * smooth((0.84 - v) / 0.2);
        const ridge = 1 - Math.abs(fbm2(u * 9.0 + seed, v * 16.0 - seed, seed + 3.3, 4) * 2 - 1);
        const t = clamp01(0.34 + (n - 0.5) * 1.75 + (wisp - 0.5) * 0.75 + ridge * 0.22);
        R = lerp(58, 214, t); G = lerp(128, 238, t); B = lerp(170, 250, t);
        const cap = clamp01((1 - Math.abs(lat) / 0.55) * 0.55 + pole * 0.1);
        R = lerp(R, 226, cap * 0.55); G = lerp(G, 242, cap * 0.55); B = lerp(B, 252, cap * 0.55);
      } else if (kind === 'gas') {
        // 蓝灰色气态行星：横向条带 + 横向湍流扭曲
        const warp = (fbm2(u * 4.5 + seed, v * 6.5, seed + 1.3, 4) - 0.5) * 0.09;
        const vv = v + warp;
        const band = fbm2(0.31, vv * 26 + seed * 0.7, seed + 4.1, 4) * 0.6 + fbm2(0.77, vv * 55, seed + 9.9, 3) * 0.4;
        const t = clamp01((band - 0.42) * 2.2 + 0.5);
        R = lerp(88, 196, t); G = lerp(112, 210, t); B = lerp(150, 232, t);
        // 一条深色腰带
        const belt = Math.exp(-Math.pow((v - 0.47) / 0.045, 2));
        R = lerp(R, 70, belt * 0.6); G = lerp(G, 96, belt * 0.6); B = lerp(B, 140, belt * 0.6);
      } else if (kind === 'earth') {
        const cont = fbm2(u * 5.5 + seed, v * 10 + seed * 1.4, seed, 6);
        const det = fbm2(u * 13 + seed, v * 22, seed + 3.3, 4);
        const land = smooth((cont - 0.54) / 0.06);
        const cloud = smooth((fbm2(u * 7.5 - seed, v * 13 + seed, seed + 11.1, 5) - 0.52) / 0.14);
        const wisp = smooth((fbm2(u * 18 + seed, v * 36, seed + 5.9, 4) - 0.55) / 0.1);
        // 海洋
        R = 20; G = 62; B = 128;
        // 大陆（褐绿）
        R = lerp(R, 112 + det * 52, land); G = lerp(G, 112 + det * 40, land); B = lerp(B, 70 + det * 24, land);
        // 极地冰盖
        const cap = smooth((Math.abs(lat) - 1.12) / 0.25);
        R = lerp(R, 232, cap); G = lerp(G, 240, cap); B = lerp(B, 248, cap);
        // 云层
        const cl = clamp01(cloud * 0.85 + wisp * 0.35);
        R = lerp(R, 244, cl); G = lerp(G, 248, cl); B = lerp(B, 255, cl);
      } else if (kind === 'rust') {
        const n = fbm2(u * 5 + seed, v * 9 + seed, seed, 5);
        const cr = fbm2(u * 12 - seed, v * 18, seed + 2.2, 4);
        const t = clamp01(0.5 + (n - 0.5) * 1.5 + (cr - 0.5) * 0.5);
        R = lerp(58, 168, t); G = lerp(24, 86, t); B = lerp(14, 48, t);
        const dark = smooth((fbm2(u * 7 + 9, v * 11, seed + 6.6, 4) - 0.58) / 0.08);
        R *= 1 - dark * 0.45; G *= 1 - dark * 0.45; B *= 1 - dark * 0.45;
      } else if (kind === 'moon') {
        const n = fbm2(u * 8 + seed, v * 12 + seed, seed, 5);
        const t = clamp01(0.3 + n * 0.75);
        R = lerp(46, 124, t); G = lerp(52, 132, t); B = lerp(62, 146, t);
      }
      const k = (y * w + x) * 4;
      d[k] = clamp(R, 0, 255); d[k + 1] = clamp(G, 0, 255); d[k + 2] = clamp(B, 0, 255); d[k + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvasTex(c);
}

/** 蓝色云海平面贴图（不重复，整片覆盖；靠噪声的大块起伏表现云海） */
function makeSeaTexture(seed = 3.1, size = 512) {
  const stops = [[3, 8, 42], [10, 30, 110], [26, 74, 190], [78, 142, 246], [176, 214, 255]];
  const col = colStops(stops);
  const { c, ctx } = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  const d = img.data;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = x / size, v = y / size;
      const n = fbm2(u * 6 + seed * 3, v * 6 - seed, seed, 6);
      const w = fbm2(u * 14 - seed, v * 14 + seed * 2, seed + 7.1, 4);
      const swirl = fbm2(u * 3.2 + n * 1.2, v * 3.2 - n * 0.9, seed + 2.2, 4);
      const t = clamp01((n - 0.36) * 1.9 + (w - 0.5) * 0.5 + (swirl - 0.5) * 0.4);
      const cc = col(t);
      const k = (y * size + x) * 4;
      d[k] = cc[0]; d[k + 1] = cc[1]; d[k + 2] = cc[2]; d[k + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvasTex(c);
}

// ============================================================================
// 舞台模型辅助
// ============================================================================
function makeSprite(tex, { color = 0xffffff, opacity = 1, sx = 100, sy = null, pos = [0, 0, 0], order = 2, blending = THREE.AdditiveBlending } = {}) {
  const m = new THREE.SpriteMaterial({
    map: tex, transparent: true, depthWrite: false, blending, opacity, color,
  });
  const sp = new THREE.Sprite(m);
  sp.position.set(pos[0], pos[1], pos[2]);
  sp.scale.set(sx, sy == null ? sx : sy, 1);
  sp.renderOrder = order;
  return sp;
}

function makeMesh(geo, mat, pos = [0, 0, 0], order = 0) {
  const m = new THREE.Mesh(geo, mat);
  m.position.set(pos[0], pos[1], pos[2]);
  m.renderOrder = order;
  m.frustumCulled = false;
  return m;
}

async function loadStageShip(classId) {
  const raw = await fetch(`app://bundle/ships/${encodeURIComponent(classId)}/ship.json`).then((r) => r.json());
  const def = normalizeShipDef({ ...raw, id: raw.id || classId, classId: raw.classId || classId });
  def.id = def.id || classId;
  def.classId = def.classId || classId;
  const url = resolveShipModelUrl(def);
  const saved = { ...CONFIG.ship };
  try {
    const res = await loadShip(url, null, def, { debug: false, attachments: false });
    res.def = def;
    return res;
  } finally {
    for (const k of Object.keys(CONFIG.ship)) { if (!(k in saved)) delete CONFIG.ship[k]; }
    Object.assign(CONFIG.ship, saved);
  }
}

function disposeObject(obj) {
  if (!obj) return;
  obj.traverse?.((o) => {
    if (o.geometry) { try { o.geometry.dispose(); } catch { /* 已释放 */ } }
    const mats = Array.isArray(o.material) ? o.material : (o.material ? [o.material] : []);
    for (const m of mats) {
      if (m.map && m.userData?.ownTex) { try { m.map.dispose(); } catch { /* 已释放 */ } }
      try { m.dispose?.(); } catch { /* 已释放 */ }
    }
  });
}

// ============================================================================
// 叠层 DOM（标题卡 + 10 张字卡 + 过曝/压暗幕）
// ============================================================================
const CREDITS = [
  { key: 'based', cls: 'pos-low', html: '<div class="small">Based Upon</div><div class="small">&ldquo;STAR TREK&rdquo;</div><div class="small">Created By</div><div class="actor">Gene Roddenberry</div>', a: 27.15, b: 28.9 },
  { key: 'kate', cls: 'pos-top', html: '<div class="small">Starring</div><div class="actor">Kate Mulgrew</div><div class="small as">as</div><div class="role">Captain Kathryn Janeway</div>', a: 33.2, b: 36.7 },
  { key: 'beltran', cls: 'pos-top', html: '<div class="small">Also Starring</div><div class="actor">Robert Beltran</div><div class="small as">as</div><div class="role">Chakotay</div>', a: 38.0, b: 41.35 },
  { key: 'roxann', cls: 'pos-top', html: '<div class="actor">Roxann Dawson</div><div class="small as">as</div><div class="role">B\'Elanna Torres</div>', a: 42.7, b: 45.65 },
  { key: 'mcneill', cls: 'pos-top', html: '<div class="actor">Robert Duncan McNeill</div><div class="small as">as</div><div class="role">Tom Paris</div>', a: 50.4, b: 53.75 },
  { key: 'ethan', cls: 'pos-top', html: '<div class="actor">Ethan Phillips</div><div class="small as">as</div><div class="role">Neelix</div>', a: 54.6, b: 57.9 },
  { key: 'picardo', cls: 'pos-centerlow', html: '<div class="actor">Robert Picardo</div><div class="small as">as</div><div class="role">The Doctor</div>', a: 63.3, b: 66.7 },
  { key: 'tim', cls: 'pos-center', html: '<div class="actor">Tim Russ</div><div class="small as">as</div><div class="role">Tuvok</div>', a: 67.6, b: 70.75 },
  { key: 'jeri', cls: 'pos-top', html: '<div class="actor">Jeri Ryan</div><div class="small as">as</div><div class="role">Seven of Nine</div>', a: 73.6, b: 77.2 },
  { key: 'garrett', cls: 'pos-top', html: '<div class="actor">Garrett Wang</div><div class="small as">as</div><div class="role">Harry Kim</div>', a: 78.5, b: 81.5 },
  { key: 'created', cls: 'pos-created', html: '<div class="small">Created By</div><div class="duo"><span class="actor">Rick<br>Berman</span><span class="amp">&amp;</span><span class="actor">Michael<br>Piller</span><span class="amp">&amp;</span><span class="actor">Jeri<br>Taylor</span></div>', a: 96.7, b: 100.7 },
];

function buildOverlay(api) {
  const root = api.overlay.custom('voy');
  root.innerHTML = `
    <div class="voy-root">
      <div class="voy-flash"></div>
      <div class="voy-dim"></div>
      <div class="voy-title"><div class="st">STAR TREK</div><div class="bar"></div><div class="sub">VOYAGER</div></div>
      ${CREDITS.map((c) => `<div class="voy-credit ${c.cls}" data-c="${c.key}">${c.html}</div>`).join('')}
    </div>`;
  const q = (sel) => root.querySelector(sel);
  return {
    root,
    flash: q('.voy-flash'),
    dim: q('.voy-dim'),
    title: q('.voy-title'),
    cards: CREDITS.map((c) => ({ ...c, el: q(`[data-c="${c.key}"]`) })),
  };
}

function updateOverlay(ov, api, t) {
  if (!ov) return;
  // 标题卡：17.1 白场余晖里浮现 → 21.15 定格 → 21.5 淡出
  let titleOp = 0;
  if (t > 16.95 && t < 21.6) {
    const fin = smooth(clamp01((t - 16.95) / 0.85));
    const fout = 1 - smooth(clamp01((t - 21.12) / 0.36));
    titleOp = Math.min(fin, fout);
  }
  ov.title.style.opacity = titleOp.toFixed(3);

  for (const c of ov.cards) {
    const op = windowAlpha(t, c.a, c.b, 0.42, 0.42);
    c.el.style.opacity = op.toFixed(3);
  }

  // 暖白过曝幕（A5 → B 白场转场）：13.3 起爬升，峰值缩短，16.2 前退净
  let flash = 0;
  let flashBg = '';
  if (t > 13.25 && t < 16.6) {
    const up = Math.pow(clamp01((t - 13.25) / 0.85), 1.25);
    const down = 1 - Math.pow(clamp01((t - 15.2) / 1.0), 1.5);
    flash = clamp01(up * down) * 0.94;
  }
  // H 日食爆光（84.0–88.2）：径向泛光（中心在月缘爆光点），不再整屏均匀灰白把黑月漂灰
  let hFlash = 0;
  if (t > 83.95 && t < 88.6) {
    const up = Math.pow(clamp01((t - 83.95) / 0.5), 1.35);
    const down = 1 - smooth(clamp01((t - 86.35) / 1.9));
    hFlash = clamp01(up * down);
    flashBg = 'radial-gradient(circle at 39% 37%, rgba(255,252,242,0.98) 0%, rgba(252,248,236,0.86) 2%, rgba(242,238,228,0.42) 5.5%, rgba(228,225,220,0.15) 10%, rgba(212,213,220,0.04) 17%, rgba(198,202,212,0) 26%)';
    flash = Math.max(flash, hFlash * 0.88);
  }
  ov.flash.style.opacity = flash.toFixed(3);
  if (flashBg && hFlash > 0) {
    ov.flash.style.background = flashBg;
  } else {
    ov.flash.style.background = (t < 20 ? '#fff4dd' : '#f2f1ee');
  }

  // 压暗幕：H→I 快切（91.45 附近短闪黑）
  let dim = 0;
  dim = Math.max(dim, windowAlpha(t, 91.18, 91.95, 0.24, 0.32) * 0.88);
  // G→H 快切（82.35 附近轻微压黑）
  dim = Math.max(dim, windowAlpha(t, 82.05, 82.75, 0.2, 0.26) * 0.72);
  // 开场黑场 0–0.75
  if (t < 0.85) dim = Math.max(dim, 1 - smooth(clamp01(t / 0.8)));
  ov.dim.style.opacity = dim.toFixed(3);

  // 结尾压黑（102.0 → 104.2）
  const fade = t <= 102.0 ? 0 : Math.pow(clamp01((t - 102.0) / 2.0), 1.15);
  try { api.overlay.fade(fade, 0); } catch { /* 忽略 */ }
}

// ============================================================================
// 舞台搭建：星空
// ============================================================================
function buildStars(st, stage) {
  const skyRig = new THREE.Group();
  skyRig.name = 'voySkyRig';
  stage.add(skyRig);
  st.skyRig = skyRig;

  const N = 3200;
  const positions = new Float32Array(N * 3);
  const colors = new Float32Array(N * 3);
  let seed = 7654321;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  for (let i = 0; i < N; i++) {
    const u = rnd() * 2 - 1;
    const th = rnd() * TAU;
    const s = Math.sqrt(1 - u * u);
    const R = 12000;
    positions[i * 3] = Math.cos(th) * s * R;
    positions[i * 3 + 1] = u * R;
    positions[i * 3 + 2] = Math.sin(th) * s * R;
    const b = 0.35 + Math.pow(rnd(), 2.4) * 0.65;
    const tint = rnd();
    colors[i * 3] = b * (tint > 0.82 ? 1.0 : (tint > 0.55 ? 0.88 : 0.94));
    colors[i * 3 + 1] = b * (tint > 0.82 ? 0.9 : 0.94);
    colors[i * 3 + 2] = b * (tint > 0.5 ? 1.0 : 0.82);
  }
  const sg = new THREE.BufferGeometry();
  sg.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  sg.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  const sm = new THREE.PointsMaterial({
    size: 2.6, map: st.texs.dot, sizeAttenuation: false, vertexColors: true, transparent: true, opacity: 0.95,
    depthTest: true, depthWrite: false, blending: THREE.AdditiveBlending,
  });
  const stars = new THREE.Points(sg, sm);
  stars.frustumCulled = false;
  stars.renderOrder = -200;
  skyRig.add(stars);
  st.stars = stars;
}

// ============================================================================
// 段 A：橙色星云序幕 + 残余云墙（0 – 19.4s）
// ============================================================================
function buildSegA(st, stage) {
  const tx = st.texs;
  const g = new THREE.Group();
  g.name = 'voySegA';
  stage.add(g);

  // 深橙底幕（不透明大平面，挡在星空前）
  const bg = makeMesh(
    new THREE.PlaneGeometry(60000, 36000),
    new THREE.MeshBasicMaterial({ color: 0x6e2503, depthWrite: false, depthTest: false }),
    [0, 0, -16000], -50,
  );
  g.add(bg);

  // 温暖的橙色氛围光（大光斑）
  const haze1 = makeSprite(tx.glowOrange, { opacity: 0.5, sx: 24000, sy: 16000, pos: [2600, -600, -11000], order: -40 });
  const haze2 = makeSprite(tx.glowOrange, { opacity: 0.07, sx: 16000, sy: 10000, pos: [-5600, 3600, -12000], order: -45 });
  st.aHaze1 = haze1; st.aHaze2 = haze2;
  g.add(haze1, haze2);

  // 太阳表面：右半幅炽热颗粒等离子体 + 左缘羽状亮边（整屏贴图，z=-9000 处铺满视口）
  const sunSp = makeSprite(tx.sunSurface, { opacity: 0, sx: 12400, sy: 6975, pos: [0, 0, -9000], order: -30, blending: THREE.NormalBlending });
  // 巨型日珥环（从底部中间拱到右上）
  const promSp = makeSprite(tx.prom, { opacity: 0, sx: 12000, sy: 6750, pos: [-150, 60, -8800], order: -22 });
  // 亮核强光 + 爆光
  const rimCore = makeSprite(tx.glowOrangeHot, { opacity: 0, sx: 5200, sy: 5200, pos: [2300, 60, -8100], order: -18 });
  const burst = makeSprite(tx.burst, { opacity: 0, sx: 1000, sy: 1000, pos: [2300, 60, -8000], order: 60 });
  g.add(sunSp, promSp, rimCore, burst);

  // 开场从右侧涌入并掠过镜头的拉丝云团（A1）
  const clouds = [];
  const mk = (tex, pk, sk, ok) => {
    const sp = makeSprite(tex, { opacity: 0, sx: 1000, pos: [0, 0, -2000], order: 5 + clouds.length });
    g.add(sp);
    clouds.push({ sp, pk, sk, ok });
  };
  mk(tx.orangeStreak0,
    [[0.2, [2700, 250, -1900]], [0.8, [2050, 430, -1650]], [1.5, [950, 640, -1450]], [2.2, [-350, 780, -1350]], [2.9, [-1750, 900, -1300]], [3.5, [-3000, 1000, -1350]]],
    [[0.2, 2400], [0.8, 3600], [1.5, 4600], [2.2, 4800], [2.9, 4400], [3.5, 3800]],
    [[0.2, 0], [0.65, 0.95], [1.5, 1.0], [2.2, 0.95], [2.9, 0.6], [3.5, 0]]);
  mk(tx.orangeStreak1,
    [[0.3, [3100, -450, -2600]], [1.2, [1700, -100, -2400]], [2.1, [200, 150, -2300]], [3.0, [-1500, 380, -2300]], [4.2, [-3200, 520, -2400]]],
    [[0.3, 3000], [1.2, 4400], [2.1, 5000], [3.0, 4800], [4.2, 4200]],
    [[0.3, 0], [0.9, 0.8], [1.8, 0.85], [2.8, 0.7], [3.6, 0.3], [4.2, 0]]);
  mk(tx.orangeStreak0,
    [[0.5, [1700, 1250, -2300]], [1.6, [500, 1500, -2200]], [2.8, [-900, 1650, -2150]], [4.0, [-2500, 1750, -2150]], [4.4, [-3000, 1800, -2150]]],
    [[0.5, 2400], [1.6, 3200], [2.8, 3400], [4.0, 3200], [4.4, 3000]],
    [[0.5, 0], [1.1, 0.85], [2.2, 0.8], [3.3, 0.55], [4.0, 0.2], [4.4, 0]]);
  mk(tx.orange0,
    [[0.6, [2300, -900, -3000]], [1.8, [900, -700, -2800]], [3.0, [-700, -500, -2700]], [4.6, [-2400, -300, -2650]], [5.4, [-3000, -200, -2650]]],
    [[0.6, 3200], [2.0, 4200], [3.6, 4000], [5.4, 3500]],
    [[0.6, 0], [1.4, 0.7], [2.6, 0.72], [3.8, 0.5], [4.8, 0.2], [5.4, 0]]);

  // 标题段（17–19.3）左上角残余橙云墙，像帘幕一样向左上收走
  const wall = [];
  const mkw = (tex, pk, sk, ok) => {
    const sp = makeSprite(tex, { opacity: 0, sx: 1000, pos: [0, 0, -3000], order: -10 });
    g.add(sp);
    wall.push({ sp, pk, sk, ok });
  };
  mkw(tx.orange0,
    [[16.3, [-3000, 1900, -3600]], [17.0, [-2500, 1650, -3450]], [17.9, [-3150, 2150, -3350]], [18.8, [-4300, 2900, -3250]], [19.4, [-5200, 3500, -3200]]],
    [[16.3, 5600], [17.0, 6200], [17.9, 5600], [18.8, 5200], [19.4, 5000]],
    [[16.3, 0], [16.75, 1.0], [17.6, 0.92], [18.4, 0.62], [19.1, 0.2], [19.4, 0]]);
  mkw(tx.orange1,
    [[16.4, [-900, 2500, -4000]], [17.0, [-600, 2150, -3850]], [18.0, [-1500, 2800, -3750]], [19.0, [-3100, 3600, -3650]], [19.5, [-3800, 4000, -3600]]],
    [[16.4, 5200], [17.0, 6000], [18.0, 5400], [19.5, 4800]],
    [[16.4, 0], [16.8, 0.92], [17.7, 0.8], [18.5, 0.5], [19.2, 0.15], [19.5, 0]]);
  mkw(tx.orangeStreak1,
    [[16.8, [-3400, 900, -3800]], [17.6, [-3900, 1300, -3700]], [19.2, [-5400, 2300, -3600]]],
    [[16.8, 4200], [17.6, 4600], [19.2, 4200]],
    [[16.8, 0], [17.2, 0.65], [18.2, 0.4], [19.2, 0]]);

  // 标题段（17–21.4）片名背后的橙色星云帷幔（缓慢流动的丝缕云，不是椭圆光斑）
  const tClouds = [];
  const mkt = (tex, pk, sk, ok) => {
    const sp = makeSprite(tex, { opacity: 0, sx: 1000, pos: [0, 0, -5200], order: -18 });
    g.add(sp);
    tClouds.push({ sp, pk, sk, ok });
  };
  mkt(tx.orange1,
    [[16.9, [200, 100, -5400]], [18.4, [-100, 140, -5200]], [21.3, [-600, 260, -5000]]],
    [[16.9, 7000], [18.4, 7800], [21.3, 8200]],
    [[16.9, 0], [17.35, 0.4], [18.6, 0.5], [20.4, 0.34], [21.3, 0]]);
  mkt(tx.orangeStreak1,
    [[17.0, [-500, -500, -5600]], [18.6, [-900, -380, -5400]], [21.3, [-1300, -200, -5200]]],
    [[17.0, 7600], [18.6, 8400], [21.3, 8800]],
    [[17.0, 0], [17.5, 0.32], [18.8, 0.4], [20.5, 0.26], [21.3, 0]]);
  mkt(tx.orange0,
    [[17.0, [1400, 500, -5600]], [18.6, [1150, 620, -5400]], [21.3, [800, 760, -5200]]],
    [[17.0, 6200], [18.6, 6800], [21.3, 7200]],
    [[17.0, 0], [17.6, 0.3], [18.8, 0.36], [20.5, 0.24], [21.3, 0]]);

  // 飞船 A3 尾迹：橙色淡雾拖尾（挂在舞台坐标上，按船尾位置每帧更新）
  const trail = makeSprite(tx.glowOrangeHot, { opacity: 0, sx: 380, sy: 110, pos: [0, 0, 0], order: -8 });
  g.add(trail);

  Object.assign(st, { gA: g, aBg: bg, aSun: sunSp, aProm: promSp, aRimCore: rimCore, aBurst: burst, aClouds: clouds, aWall: wall, aTClouds: tClouds, aTrail: trail });
}

function updateSegA(st, t) {
  if (!st.gA) return;
  st.gA.visible = t < 21.45;
  if (t >= 21.45) return;

  // 底幕：17.0 之前是橙色底，之后切黑（黑星空 + DOM白场回落 + 橙云墙）
  st.aBg.visible = t < 16.98;
  // 橙雾随白场退净（16.3 → 16.9 快速退净，不留残雾）
  const hazeK = 1 - smooth(clamp01((t - 16.25) / 0.6));
  if (st.aHaze1) st.aHaze1.material.opacity = 0.5 * hazeK;
  if (st.aHaze2) st.aHaze2.material.opacity = 0.07 * hazeK;

  for (const c of st.aClouds) {
    const p = hermite(c.pk, t), s = hermite(c.sk, t), o = hermite(c.ok, t);
    c.sp.position.set(p[0], p[1], p[2]);
    c.sp.scale.set(s, s * 0.82, 1);
    // 压低开场过曝：整体 0.62 倍，前 3 秒再收一档
    const k = t < 3.6 ? lerp(0.42, 1, clamp01(t / 3.6)) : 1;
    c.sp.material.opacity = o * 0.62 * k;
    c.sp.visible = o > 0.003;
  }
  for (const w of st.aWall) {
    const p = hermite(w.pk, t), s = hermite(w.sk, t), o = hermite(w.ok, t);
    w.sp.position.set(p[0], p[1], p[2]);
    w.sp.scale.set(s, s * 0.72, 1);
    w.sp.material.opacity = o;
    w.sp.visible = o > 0.003;
  }
  for (const w of (st.aTClouds || [])) {
    const p = hermite(w.pk, t), s = hermite(w.sk, t), o = hermite(w.ok, t);
    w.sp.position.set(p[0], p[1], p[2]);
    w.sp.scale.set(s, s * 0.62, 1);
    w.sp.material.opacity = o;
    w.sp.visible = o > 0.003;
  }
  // 太阳表面亮缘：3.2s 起从右半浮出，8s 基本到位，13s 后略推近，16.6 前退净（接下 DOM 白场）
  const sunOp = t < 16.8 ? clamp01(hermite([[3.2, 0], [6.0, 0.45], [8.5, 0.82], [11.0, 0.96], [13.6, 1.0], [16.0, 1.0], [16.8, 0]], t)) : 0;
  st.aSun.material.opacity = sunOp;
  const sunS = hermite([[3.2, 12400], [8.5, 12700], [13.6, 13400], [16.8, 14200]], t);
  st.aSun.scale.set(sunS, sunS * 0.5625, 1);
  st.aSun.position.set(hermite([[3.2, 160], [8.5, 90], [13.6, 0], [16.8, -150]], t), hermite([[3.2, -60], [10, -20], [16.8, 40]], t), -9000);
  st.aSun.visible = sunOp > 0.003;

  // 日珥亮环：9.5s 起淡入，随镜头推近略微放大，16.4 前退净
  const promOp = t < 16.6 ? clamp01(hermite([[9.2, 0], [11.2, 0.4], [12.8, 0.72], [14.0, 0.88], [15.9, 0.92], [16.6, 0]], t)) : 0;
  st.aProm.material.opacity = promOp;
  const promS = hermite([[9.2, 11400], [12.0, 12100], [14.0, 13000], [16.6, 14000]], t);
  st.aProm.scale.set(promS, promS * 0.5625, 1);
  st.aProm.position.set(hermite([[9.2, -300], [12.0, -200], [14.0, -80], [16.6, 60]], t), hermite([[9.2, 120], [14.0, 40], [16.6, -20]], t), -8800);
  st.aProm.visible = promOp > 0.003;

  const coreOp = t < 16.5 ? clamp01(hermite([[2, 0], [6, 0.2], [10, 0.4], [13.2, 0.72], [14.6, 1.0], [16.1, 0.9], [16.5, 0]], t)) : 0;
  st.aRimCore.material.opacity = coreOp * 0.95;
  const coreS = hermite([[2, 2600], [8, 3600], [13, 4600], [15.0, 7000], [16.5, 9000]], t);
  st.aRimCore.scale.set(coreS, coreS, 1);
  st.aRimCore.position.set(hermite([[2, 1700], [13, 2300], [16.5, 2700]], t), hermite([[2, 60], [16.5, 40]], t), -8100);
  st.aRimCore.visible = coreOp > 0.003;

  const burstOp = windowAlpha(t, 13.25, 16.75, 0.55, 0.9) * 0.95;
  st.aBurst.material.opacity = burstOp;
  const burstS = hermite([[13.25, 900], [14.1, 3200], [15.2, 7400], [16.2, 10500], [16.75, 12000]], t);
  st.aBurst.scale.set(burstS, burstS, 1);
  st.aBurst.visible = burstOp > 0.003;

  // 飞船橙色尾迹（A3）
  const tr = st.aTrail;
  if (t > 7.1 && t < 12.6) {
    const sp = shipAAt(t);
    const dir = sp.dir;
    tr.position.set(sp.pos[0] - dir[0] * 190, sp.pos[1] - dir[1] * 190, sp.pos[2] - dir[2] * 190);
    const d = Math.hypot(sp.pos[0] - camA(t).pos[0], sp.pos[1] - camA(t).pos[1], sp.pos[2] - camA(t).pos[2]);
    const s = clamp(d * 0.16, 90, 360);
    tr.scale.set(s * 2.6, s * 0.8, 1);
    tr.material.opacity = windowAlpha(t, 7.1, 12.6, 0.3, 1.6) * 0.55;
    tr.visible = true;
  } else {
    tr.visible = false;
  }
}

// ============================================================================
// 段 D：蓝色云海（28.7 – 48.87s）
// ============================================================================
const D_START = 28.9;
const D_SHIP_X0 = -520;
const D_SPEED = 520;
function dShipX(t) { return D_SHIP_X0 + D_SPEED * (t - D_START); }
const D_Y = [[28.9, -90], [31.4, -60], [34, -95], [38, -70], [41.5, -85], [45, -60], [48.87, -90]];
const D_Z = [[28.9, 0], [31.4, 20], [34, 0], [38, -30], [41.4, 0], [42.2, 60], [43.5, 180], [45, 340], [46.8, 430], [48.87, 470]];
const D_ROLL = [[28.9, 0], [30.6, -0.10], [31.0, -0.95], [31.5, -0.08], [32.4, 0], [41.15, 0], [41.6, 0.52], [42.4, 0.72], [43.3, 0.42], [44.4, 0.10], [45.2, 0], [48.87, 0]];
function shipDAt(t) {
  const p = [dShipX(t), hermite(D_Y, t), hermite(D_Z, t)];
  const dt = 0.12;
  const p2 = [dShipX(t + dt), hermite(D_Y, t + dt), hermite(D_Z, t + dt)];
  const p1 = [dShipX(t - dt), hermite(D_Y, t - dt), hermite(D_Z, t - dt)];
  return { pos: p, dir: vnorm(vsub(p2, p1)), roll: hermite(D_ROLL, t) };
}
function camD(t) {
  const s = shipDAt(t);
  let off, lookOff = [40, 0, 0], fov = 40;
  if (t < 31.45) { // D1 俯视前 3/4
    off = hermite([[28.86, [330, 430, 330]], [30.0, [300, 520, 300]], [31.0, [290, 420, 360]], [31.45, [180, 300, 430]]], t);
    lookOff = [30, 0, 0];
  } else if (t < 36.55) { // D2 低机位正侧跟拍
    off = hermite([[31.45, [60, -105, 560]], [33.6, [-40, -115, 600]], [36.55, [-85, -70, 520]]], t);
    lookOff = [20, 10, 0];
  } else if (t < 38.0) { // D3 绕到右前低位
    off = hermite([[36.55, [-85, -70, 520]], [37.2, [260, -130, 420]], [38.0, [420, -160, 290]]], t);
    lookOff = [30, 0, 0];
  } else if (t < 41.42) { // D4 低角前视
    off = hermite([[38.0, [420, -160, 290]], [39.6, [480, -170, 230]], [41.0, [420, -150, 270]], [41.42, [330, -120, 300]]], t);
    lookOff = [20, 10, 0];
  } else if (t < 45.0) { // D5 压云掉头
    off = hermite([[41.42, [-170, 140, -430]], [43.0, [-250, 180, -470]], [45.0, [-330, 220, -520]]], t);
    lookOff = [70, 0, 0];
  } else { // D6 升高俯拍远去
    off = hermite([[45.0, [-520, 420, -140]], [46.5, [-760, 620, -100]], [48.0, [-1050, 830, -40]], [48.87, [-1200, 940, 0]]], t);
    lookOff = [120, 0, 0];
    fov = 44;
  }
  // off = [沿飞行方向(+X)前/后, 上, 右侧]；右侧对应世界 -Z
  const p = [s.pos[0] + off[0], s.pos[1] + off[1], s.pos[2] - off[2]];
  const l = [s.pos[0] + lookOff[0], s.pos[1] + lookOff[1], s.pos[2] + lookOff[2]];
  return { pos: p, look: l, fov };
}

function buildSegD(st, stage) {
  const tx = st.texs;
  const g = new THREE.Group();
  g.name = 'voySegD';
  stage.add(g);

  // 云海平面（整片不重复贴图，随飞船横穿产生视差流动）
  const seaMat = new THREE.MeshBasicMaterial({ map: tx.sea, depthWrite: false, depthTest: true });
  const sea = makeMesh(new THREE.PlaneGeometry(60000, 60000, 1, 1), seaMat, [4500, -720, 0], -30);
  sea.rotation.x = -Math.PI / 2;
  g.add(sea);

  // 远处两层半透明蓝雾（叠在云海上方拉出纵深）
  const layers = [];
  const addLayer = (tex, pos, sx, sy, op, order) => {
    const sp = makeSprite(tex, { opacity: op, sx, sy, pos, order });
    g.add(sp);
    layers.push({ sp, x0: pos[0], op, order });
    return sp;
  };
  addLayer(tx.blue1, [2500, -280, -1500], 9000, 3200, 0.55, -10);
  addLayer(tx.blue0, [7000, -260, 1400], 10000, 3600, 0.5, -12);
  addLayer(tx.blue2, [5200, -360, -4200], 12000, 4200, 0.55, -14);
  addLayer(tx.blue1, [1200, 120, 3200], 7000, 3000, 0.32, -6);

  // 云海上的翻滚云团（静态散布在航道两侧，制造“云浪”）
  let seed = 4211;
  const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 4294967296; };
  const puffs = [];
  for (let i = 0; i < 22; i++) {
    const x = -800 + i * 500 + (rnd() - 0.5) * 300;
    const z = (rnd() - 0.5) * 4200;
    const y = -480 + rnd() * 460;
    const s = 1600 + rnd() * 2600;
    const tex = [tx.blue0, tx.blue1, tx.blue2][i % 3];
    const sp = makeSprite(tex, { opacity: 0.34 + rnd() * 0.28, sx: s, sy: s * (0.5 + rnd() * 0.25), pos: [x, y, z], order: -4 + (i % 3) });
    g.add(sp);
    puffs.push({ sp, y0: y, ph: rnd() * TAU });
  }
  // D 段：碟部后方的青绿极光丝缕（场景里的柔和丝光，不挂在船体上、不是点状灯）
  const aurora = [];
  for (let i = 0; i < 7; i++) {
    const sp = makeSprite(tx.glowCyan, { color: 0x55f0c8, opacity: 0, sx: 300, sy: 100, pos: [0, 0, 0], order: 18 });
    sp.material.rotation = 0.18 + (i % 3 - 1) * 0.06;
    g.add(sp);
    aurora.push({ sp, k: i / 6 });
  }
  st.dAurora = aurora;
  Object.assign(st, { gD: g, dSea: sea, dLayers: layers, dPuffs: puffs });
}

function updateSegD(st, t) {
  if (!st.gD) return;
  const on = t >= 28.68 && t < 48.87;
  st.gD.visible = on;
  if (!on) return;
  // 云团轻微起伏
  for (const p of st.dPuffs) p.sp.position.y = p.y0 + Math.sin(t * 0.35 + p.ph) * 22;
  // 青绿极光丝缕：沿船体轮廓后方飘散
  const sh = shipDAt(t);
  const d = sh.dir;
  const vis = windowAlpha(t, 28.75, 48.86, 0.5, 0.7);
  for (const a of st.dAurora) {
    const k = a.k;
    const back = 60 + k * 300;
    const wob = Math.sin(t * 2.1 + k * 5.2) * (26 + k * 30);
    a.sp.position.set(
      sh.pos[0] - d[0] * back + wob * 0.4,
      sh.pos[1] - d[1] * back + 8 - k * 18 + Math.cos(t * 1.7 + k * 4.4) * 14,
      sh.pos[2] - d[2] * back + wob,
    );
    const s = 520 * (1 - k * 0.6);
    a.sp.scale.set(s, 58 * (1 - k * 0.42), 1);
    const op = vis * (0.22 - k * 0.18) * (0.75 + 0.25 * Math.sin(t * 3.1 + k * 7));
    a.sp.material.opacity = Math.max(0, op);
    a.sp.visible = op > 0.004;
  }
}

// ============================================================================
// 段 E：极光夜空 + 山脊剪影 + 带亮边小月亮 + 行星边缘（48.86 – 62.95s，对照参考 50.5s）
// ============================================================================
const E_START = 48.86;
const E_SHIP_KEYS = [
  [59.80, [-1550, -520, -3120]],
  [60.40, [-860, -340, -3060]],
  [61.00, [-100, -120, -3020]],
  [61.60, [720, 180, -3020]],
  [62.20, [1500, 480, -3060]],
  [62.95, [2700, 1050, -3120]],
];
function shipEAt(t) {
  const p = hermite(E_SHIP_KEYS, t);
  const dt = 0.08;
  const p2 = hermite(E_SHIP_KEYS, t + dt);
  return { pos: p, dir: vnorm(vsub(p2, p)), roll: -0.16 };
}

/** 山脊剪影条带：顶缘为起伏山脊线，下方垂到 y 底，纯暗色剪影 */
function makeRidge(z, yBase, amp, seed, color) {
  const N = 140;
  const x0 = -9500, x1 = 9500;
  const pos = [];
  const top = [];
  for (let i = 0; i < N; i++) {
    const u = i / (N - 1);
    const x = lerp(x0, x1, u);
    const n = fbm2(u * 7.5 + seed, 1.3, seed, 5);
    const n2 = fbm2(u * 21 + seed, 4.7, seed + 3.3, 4);
    const peak = Math.pow(clamp01(n * 0.85 + n2 * 0.35), 1.5);
    top.push([x, yBase + amp * peak]);
  }
  for (let i = 0; i < N - 1; i++) {
    const [xa, ya] = top[i], [xb, yb] = top[i + 1];
    const yb0 = yBase - 3600;
    pos.push(xa, ya, z, xb, yb, z, xb, yb0, z);
    pos.push(xa, ya, z, xb, yb0, z, xa, yb0, z);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
  geo.computeVertexNormals();
  const m = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide }));
  m.frustumCulled = false;
  return m;
}

function buildSegE(st, stage) {
  const tx = st.texs;
  const g = new THREE.Group();
  g.name = 'voySegE';
  stage.add(g);

  // 远处深蓝星云薄纱（很淡，主要留给暗空）
  const neb = [
    makeSprite(tx.blue2, { opacity: 0.16, sx: 15000, sy: 8000, pos: [4200, 1500, -14000], order: -42 }),
    makeSprite(tx.blue1, { opacity: 0.12, sx: 13000, sy: 7000, pos: [-6000, -800, -14000], order: -43 }),
  ];
  g.add(...neb);

  // 极光帷幔：两条斜贯夜空的帘带（竖向丝缕 + 青绿光）
  const mkAurora = (pos, w, h, rotZ, op, color, order) => {
    const mat = new THREE.MeshBasicMaterial({
      map: tx.aurora, transparent: true, opacity: op, color, blending: THREE.AdditiveBlending,
      depthWrite: false, side: THREE.DoubleSide, fog: false,
    });
    const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h, 1, 1), mat);
    m.position.set(pos[0], pos[1], pos[2]);
    m.rotation.z = rotZ;
    m.renderOrder = order;
    m.frustumCulled = false;
    g.add(m);
    return m;
  };
  const aurora1 = mkAurora([400, 1550, -8200], 17000, 5600, 0.20, 0.62, 0xbfffe9, -20);
  const aurora2 = mkAurora([-3600, 900, -6800], 12500, 4200, 0.30, 0.34, 0x86e6ff, -18);

  // 左下角：淡青行星只露一段亮边
  const limbMat = new THREE.MeshBasicMaterial({ map: tx.planetIce, color: 0x5fa0c4 });
  const limb = makeMesh(new THREE.SphereGeometry(4400, 72, 48), limbMat, [-6100, -4300, -8600], -30);
  limb.rotation.set(0.2, 0.7, 0.1);
  g.add(limb);
  const limbGlow = makeSprite(tx.haloCyan, { opacity: 0.12, sx: 4400 * 2.9, sy: 4400 * 2.9, pos: [-6100, -4300, -8650], order: -31 });
  g.add(limbGlow);

  // 小月亮（暗面 + 细亮边），悬在极光前
  const moonMat = new THREE.MeshBasicMaterial({ map: tx.planetMoon, color: 0x33414f });
  const moon = makeMesh(new THREE.SphereGeometry(250, 36, 24), moonMat, [-820, 1020, -6300], 2);
  g.add(moon);
  const moonRim = makeSprite(tx.glowCyan, { opacity: 0.42, sx: 900, sy: 900, pos: [-860, 1050, -6370], order: -4 });
  g.add(moonRim);

  // 两层暗色山脊剪影（远排偏蓝、近排近黑）
  const ridgeFar = makeRidge(-5600, -760, 1050, 12.3, 0x060b16);
  const ridgeMid = makeRidge(-3600, -1050, 900, 47.1, 0x04070f);
  g.add(ridgeFar, ridgeMid);
  const ridgeNear = makeRidge(-2050, -1400, 760, 81.7, 0x02040a);
  g.add(ridgeNear);

  Object.assign(st, { gE: g, eAurora: [aurora1, aurora2], eMoon: moon, eMoonRim: moonRim, eLimb: limb });
}

function updateSegE(st, t) {
  if (!st.gE) return;
  // 极光缓慢流动
  if (st.eAurora) {
    st.eAurora[0].material.map.offset.x = 0;
    st.eAurora[0].rotation.z = 0.20 + Math.sin(t * 0.22) * 0.025;
    st.eAurora[1].rotation.z = 0.30 + Math.sin(t * 0.17 + 1.2) * 0.03;
    st.eAurora[0].material.opacity = 0.56 + 0.06 * Math.sin(t * 0.6);
  }
}

function camE(t) {
  const p = hermite([
    [48.86, [260, 1500, 2600]],
    [51.5, [80, 880, 1400]],
    [54.0, [-60, 380, 120]],
    [56.5, [-220, -60, -1050]],
    [59.0, [-360, -250, -1700]],
    [60.5, [-420, -300, -1900]],
    [62.95, [-520, -340, -2120]],
  ], t);
  const l = hermite([
    [48.86, [-500, 620, -6500]],
    [51.5, [-560, 520, -6600]],
    [54.0, [-520, 380, -6700]],
    [56.5, [-420, 300, -6700]],
    [59.0, [-300, 240, -6600]],
    [62.95, [-50, 220, -6400]],
  ], t);
  return { pos: p, look: l, fov: 42 };
}

// ============================================================================
// 段 G：环形行星（66.35 – 82.35s）
// ============================================================================
const G_PLANET_POS = [0, 100, -5200];
const G_PLANET_R = 2200;
const G_THETA0 = 1.62;
const G_OMEGA = 0.088;
const G_SHIP_R = 4800;
const G_SHIP_T0 = 72.2;
function gShipTheta(t) { return G_THETA0 - G_OMEGA * (t - G_SHIP_T0); }
function shipGAt(t) {
  const th = gShipTheta(t);
  const p = [G_PLANET_POS[0] + G_SHIP_R * Math.cos(th), 140, G_PLANET_POS[2] + G_SHIP_R * Math.sin(th)];
  const dt = 0.1;
  const th2 = gShipTheta(t + dt);
  const p2 = [G_PLANET_POS[0] + G_SHIP_R * Math.cos(th2), 140, G_PLANET_POS[2] + G_SHIP_R * Math.sin(th2)];
  return { pos: p, dir: vnorm(vsub(p2, p)), roll: -0.12 };
}
function buildSegG(st, stage) {
  const tx = st.texs;
  const g = new THREE.Group();
  g.name = 'voySegG';
  stage.add(g);

  // 气态行星
  const pMat = new THREE.MeshStandardMaterial({ map: tx.planetGas, roughness: 0.9, metalness: 0.0, emissive: 0x081320, emissiveIntensity: 0.26, color: 0x7f92ad });
  const planet = makeMesh(new THREE.SphereGeometry(G_PLANET_R, 72, 48), pMat, G_PLANET_POS);
  planet.rotation.y = 2.1;
  g.add(planet);
  const atmo = makeSprite(tx.haloBlue, { opacity: 0.055, sx: G_PLANET_R * 3.4, sy: G_PLANET_R * 3.4, pos: G_PLANET_POS, order: -5 });
  g.add(atmo);
  // 极区柔光（大气散射感）
  const planetGlow = makeSprite(tx.glowBlue, { opacity: 0.07, sx: G_PLANET_R * 5.2, sy: G_PLANET_R * 5.2, pos: G_PLANET_POS, order: -6 });
  g.add(planetGlow);

  // 环系（水平环面 y=100；绕 X/Z 微倾）
  const ringGroup = new THREE.Group();
  ringGroup.position.set(G_PLANET_POS[0], G_PLANET_POS[1], G_PLANET_POS[2]);
  ringGroup.rotation.set(0.0, 0.0, 0.06);
  g.add(ringGroup);
  const ringMat = new THREE.MeshBasicMaterial({
    map: tx.ring, transparent: true, opacity: 0.5, side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending, color: 0x62738c,
  });
  const ring = makeMesh(new THREE.RingGeometry(2900, 9000, 200, 1), ringMat, [0, 0, 0], -3);
  ring.rotation.x = -Math.PI / 2;
  ringGroup.add(ring);
  // 内外两条细亮环（加强同心车道弧线）
  const ringMat2 = ringMat.clone();
  ringMat2.color = new THREE.Color(0x5c6f8f);
  ringMat2.opacity = 0.1;
  const ring2 = makeMesh(new THREE.RingGeometry(3300, 8800, 200, 1), ringMat2, [0, 1, 0], -2);
  ring2.rotation.x = -Math.PI / 2;
  ringGroup.add(ring2);
  st.gRings = [ring, ring2];

  // 环面星尘（G2 俯冲时的逆光星尘；分布在环面内 3200~8600）
  const N = 1600;
  const dp = new Float32Array(N * 3);
  const dc = new Float32Array(N * 3);
  let sd = 606;
  const rnd = () => { sd = (sd * 1664525 + 1013904223) >>> 0; return sd / 4294967296; };
  for (let i = 0; i < N; i++) {
    const r = 3400 + Math.pow(rnd(), 0.8) * 5200;
    const a = rnd() * TAU;
    dp[i * 3] = Math.cos(a) * r;
    dp[i * 3 + 1] = (rnd() - 0.5) * 30;
    dp[i * 3 + 2] = Math.sin(a) * r;
    const b = 0.45 + rnd() * 0.55;
    dc[i * 3] = 0.86 * b; dc[i * 3 + 1] = 0.93 * b; dc[i * 3 + 2] = 1.0 * b;
  }
  const dg = new THREE.BufferGeometry();
  dg.setAttribute('position', new THREE.BufferAttribute(dp, 3));
  dg.setAttribute('color', new THREE.BufferAttribute(dc, 3));
  const dust = new THREE.Points(dg, new THREE.PointsMaterial({
    size: 7.5, map: tx.dot, vertexColors: true, transparent: true, depthWrite: false,
    blending: THREE.AdditiveBlending, opacity: 0.85, sizeAttenuation: true,
  }));
  dust.frustumCulled = false;
  dust.renderOrder = 6;
  ringGroup.add(dust);
  st.gDust = dust;

  // 远处的一颗无环小月亮（不抢主行星的戏）
  const moon2 = new THREE.Group();
  moon2.position.set(2600, 1250, -8200);
  const mm = makeMesh(new THREE.SphereGeometry(230, 28, 18), new THREE.MeshStandardMaterial({ map: tx.planetMoon, color: 0x5a6a80, roughness: 0.95, emissive: 0x0a121c, emissiveIntensity: 0.5 }), [0, 0, 0]);
  moon2.add(mm);
  const mg = makeSprite(tx.glowBlue, { opacity: 0.22, sx: 900, sy: 900, pos: [0, 0, -40], order: -1 });
  moon2.add(mg);
  g.add(moon2);
  st.gMoon2 = moon2;

  Object.assign(st, { gG: g, gPlanet: planet, gRingGroup: ringGroup });
}

function updateSegG(st, t) {
  if (!st.gG) return;
  const on = t >= 66.35 && t < 82.35;
  st.gG.visible = on;
  if (!on) return;
  // 环系（顺时针缓慢转动即可；切走时由 group visible 统一关闭）
  st.gDust.rotation.y = 0.06 + t * 0.004;
}

// ============================================================================
// 段 H：日食 + 类地行星 + 贴脸飞掠（82.35 – 91.45s）
// ============================================================================
const H_MOON_POS = [-1500, 0, -5600];
const H_MOON_R = 560;
const H_EARTH_POS = [3600, -600, -7600];
const H_EARTH_R = 3000;
const H_SHIP_KEYS = [
  [82.35, [-680, 40, -6300]],
  [84.50, [-420, 0, -5000]],
  [86.00, [-260, -20, -3700]],
  [87.20, [-120, -40, -2400]],
  [88.20, [40, -60, -1250]],
  [88.90, [150, -70, -840]],
  [89.50, [320, -75, -560]],
  [90.20, [540, -85, -420]],
  [90.80, [800, -95, -330]],
  [91.45, [1080, -110, -300]],
];
function shipHAt(t) {
  const p = hermite(H_SHIP_KEYS, t);
  const dt = 0.08;
  const p2 = hermite(H_SHIP_KEYS, t + dt);
  return { pos: p, dir: vnorm(vsub(p2, p)), roll: 0.10 };
}
function camH(t) {
  const p = hermite([[82.35, [0, 0, 0]], [87.0, [0, 0, -40]], [91.45, [0, 0, -120]]], t);
  const l = hermite([
    [82.35, [-150, -20, -5000]],
    [84.30, [-150, -20, -5000]],
    [87.20, [-100, -20, -4900]],
    [88.50, [0, -30, -4700]],
    [89.50, [130, -50, -4550]],
    [90.50, [360, -60, -4350]],
    [91.45, [600, -80, -4150]],
  ], t);
  const fov = hermite([[82.35, 40], [88.0, 42], [89.2, 48], [91.45, 46]], t);
  return { pos: p, look: l, fov };
}

function buildSegH(st, stage) {
  const tx = st.texs;
  const g = new THREE.Group();
  g.name = 'voySegH';
  stage.add(g);

  // 日食暗月盘（纯黑）+ 日冕环
  const moonMat = new THREE.MeshBasicMaterial({ color: 0x020203 });
  const moon = makeMesh(new THREE.SphereGeometry(H_MOON_R, 48, 32), moonMat, H_MOON_POS, 5);
  g.add(moon);
  const corona = makeSprite(tx.corona, { opacity: 0.9, sx: H_MOON_R * 6.2, sy: H_MOON_R * 6.2, pos: [H_MOON_POS[0], H_MOON_POS[1], H_MOON_POS[2] - 40], order: 6 });
  g.add(corona);
  // 太阳本体（爆光核心 + 拉丝光晕）
  const sun = makeSprite(tx.glowSun, { opacity: 0, sx: 1200, sy: 1200, pos: [H_MOON_POS[0] + 310, H_MOON_POS[1] + 240, H_MOON_POS[2] - 900], order: 7 });
  const sunStreak = makeSprite(tx.burst, { opacity: 0, sx: 2000, sy: 2000, pos: [H_MOON_POS[0] + 310, H_MOON_POS[1] + 240, H_MOON_POS[2] - 880], order: 8 });
  g.add(sun, sunStreak);

  // 类地行星
  const eMat = new THREE.MeshStandardMaterial({ map: tx.planetEarth, roughness: 0.9, metalness: 0.0, emissive: 0x1a2c44, emissiveIntensity: 1.0 });
  const earth = makeMesh(new THREE.SphereGeometry(H_EARTH_R, 72, 48), eMat, H_EARTH_POS);
  earth.rotation.y = 2.6;
  g.add(earth);
  const eAtmo = makeSprite(tx.haloBlue, { opacity: 0.55, sx: H_EARTH_R * 4.25, sy: H_EARTH_R * 4.25, pos: H_EARTH_POS, order: -4 });
  g.add(eAtmo);

  // 紫红色镜头光晕（掠过时左方）
  const flare = makeSprite(tx.glowPink, { opacity: 0, sx: 1200, sy: 700, pos: [-1250, -180, -5000], order: 12 });
  g.add(flare);

  Object.assign(st, { gH: g, hCorona: corona, hSun: sun, hSunStreak: sunStreak, hEarth: earth, hFlare: flare });
}

function updateSegH(st, t) {
  if (!st.gH) return;
  const on = t >= 82.35 && t < 91.45;
  st.gH.visible = on;
  if (!on) return;
  // 日冕：常亮环；84.0 起太阳从月盘边缘爆出（钻石环）→ 迅速膨胀成灰白光雾
  const coronaOp = hermite([[82.35, 0.72], [83.6, 0.62], [84.1, 0.55], [85.5, 0.85], [87.5, 0.9], [91.45, 0.7]], t);
  st.hCorona.material.opacity = coronaOp;
  const sunOp = hermite([[83.95, 0], [84.25, 0.95], [84.9, 1.25], [86.5, 1.05], [88.4, 1.0], [90.0, 0.62], [91.45, 0.45]], t);
  st.hSun.material.opacity = clamp(sunOp, 0, 1.25);
  const sunS = hermite([[83.95, 260], [84.3, 1500], [84.9, 2800], [86.5, 3600], [88.5, 3800], [91.45, 3200]], t);
  st.hSun.scale.set(sunS, sunS, 1);
  st.hSun.visible = sunOp > 0.004;
  const strOp = hermite([[83.95, 0], [84.3, 0.85], [85.2, 0.95], [86.8, 0.8], [88.6, 0.72], [90.5, 0.4], [91.45, 0.25]], t);
  st.hSunStreak.material.opacity = strOp;
  const strS = hermite([[83.95, 600], [84.4, 2400], [85.4, 4200], [86.8, 5000], [89.0, 5200], [91.45, 4600]], t);
  st.hSunStreak.scale.set(strS, strS, 1);
  st.hSunStreak.visible = strOp > 0.004;
  // 掠过时的粉紫光晕
  st.hFlare.material.opacity = 0;
  st.hFlare.visible = st.hFlare.material.opacity > 0.003;
}

// ============================================================================
// 段 I：终章星云（91.45 – 104.2s）
// ============================================================================
const I_PLANET_POS = [-6300, 250, -7100];
const I_PLANET_R = 3000;
const I_SHIP_KEYS = [
  [91.45, [-420, 40, -700]],
  [92.40, [-260, 100, -820]],
  [93.20, [-80, 170, -950]],
  [93.90, [80, 230, -1050]],
];
function shipIAt(t) {
  const p = hermite(I_SHIP_KEYS, t);
  // 方向用前后夹逼求切线：到达末关键帧之后不会因 p2===p 退化出零向量
  const tEnd = I_SHIP_KEYS[I_SHIP_KEYS.length - 1][0];
  const pa = hermite(I_SHIP_KEYS, Math.max(t - 0.06, I_SHIP_KEYS[0][0] - 0.2));
  const pb = hermite(I_SHIP_KEYS, Math.min(t + 0.06, tEnd));
  const dir = vnorm(vsub(pb, pa));
  return { pos: p, dir: (dir[0] || dir[1] || dir[2]) ? dir : vnorm([0.79, 0.3, -0.52]), roll: 0.05 };
}
function camI(t) {
  const p = hermite([[91.45, [0, 0, 300]], [93.9, [-10, 15, 170]], [96.8, [-16, 20, 90]], [104.2, [-30, 24, -40]]], t);
  const l = hermite([[91.45, [0, 170, -5000]], [93.9, [60, 200, -5000]], [104.2, [0, 150, -5000]]], t);
  return { pos: p, look: l, fov: hermite([[91.45, 40], [104.2, 38]], t) };
}
function buildSegI(st, stage) {
  const tx = st.texs;
  const g = new THREE.Group();
  g.name = 'voySegI';
  stage.add(g);

  // 锈红色行星（只露左侧一段边缘）
  const rMat = new THREE.MeshStandardMaterial({ map: tx.planetRust, roughness: 0.95, metalness: 0.0, emissive: 0x180703, emissiveIntensity: 0.65 });
  const planet = makeMesh(new THREE.SphereGeometry(I_PLANET_R, 72, 48), rMat, I_PLANET_POS);
  planet.rotation.y = 1.3;
  g.add(planet);
  const rAtmo = makeSprite(tx.haloOrange, { opacity: 0.045, sx: I_PLANET_R * 4.0, sy: I_PLANET_R * 4.0, pos: I_PLANET_POS, order: -4 });
  g.add(rAtmo);

  // 橙/蓝双色大星云（右侧半屏；右上橙、右下大片蓝，不做上下镜像）
  const clouds = [];
  const mk = (tex, pos, sx, sy, op, order) => {
    const sp = makeSprite(tex, { opacity: op, sx, sy, pos, order });
    g.add(sp);
    clouds.push({ sp, p0: pos, op, ph: clouds.length * 1.7 });
  };
  // 右上琥珀橙团
  mk(tx.orange1, [2100, 1500, -9000], 6800, 3900, 0.72, -10);
  mk(tx.orange0, [3300, 1100, -9600], 5200, 3200, 0.5, -12);
  mk(tx.orangeHot, [1850, 1450, -8900], 3000, 2100, 0.46, -8);
  mk(tx.orangeStreak1, [2700, 800, -8900], 5000, 1800, 0.22, -7);
  mk(tx.glowOrangeHot, [1700, 1350, -8800], 3000, 2000, 0.34, -6);
  // 右下大片蓝白
  mk(tx.blue0, [3500, -1050, -9100], 6600, 3900, 0.62, -9);
  mk(tx.blue1, [2300, -1200, -8500], 4200, 2400, 0.5, -11);
  mk(tx.blue2, [4300, -200, -9800], 5600, 3400, 0.42, -13);
  mk(tx.blue0, [1700, -700, -8600], 3200, 1900, 0.34, -5);

  // 小月亮：略带受光（不是黑点）
  const moonMat = new THREE.MeshStandardMaterial({ map: tx.planetMoon, color: 0x4e3d36, roughness: 0.95, metalness: 0.0, emissive: 0x201512, emissiveIntensity: 0.8 });
  const moon = makeMesh(new THREE.SphereGeometry(115, 24, 16), moonMat, [-1500, -420, -5400]);
  g.add(moon);

  Object.assign(st, { gI: g, iClouds: clouds });
}

// ============================================================================
// 相机总调度
// ============================================================================
function camA(t) {
  const p = hermite([[0, [0, 0, 0]], [3, [0, 0, -120]], [7, [0, 0, -260]], [13, [0, 0, -480]], [17, [0, 0, -640]], [21.6, [0, 0, -720]]], t);
  const l = hermite([[0, [0, 10, -1000]], [5, [20, 26, -1000]], [13, [40, 30, -1000]], [17, [20, 14, -1000]], [21.6, [20, 14, -1000]]], t);
  return { pos: p, look: l, fov: 42 };
}
const C_SHIP_DIR = vnorm([0.9, 0.28, -0.42]);
const C_SHIP_KEYS = [
  [21.55, [-430, -250, 60]],
  [22.40, [-220, -170, -60]],
  [23.40, [0, -80, -180]],
  [24.40, [250, 10, -300]],
  [25.40, [480, 80, -410]],
  [26.40, [730, 150, -540]],
  [26.95, [930, 195, -620]],
];
function camC(t) {
  const p = hermite([[21.6, [40, -170, 240]], [23.5, [20, -160, 220]], [25.5, [0, -140, 200]], [26.9, [-20, -130, 185]], [28.95, [-40, -120, 170]]], t);
  const l = hermite([
    [21.6, [-160, -150, 60]], [22.6, [-60, -60, -10]], [23.6, [60, 0, -90]], [24.8, [220, 50, -180]],
    [26.0, [430, 100, -320]], [26.9, [560, 130, -420]], [28.2, [640, 150, -480]], [28.95, [680, 160, -500]],
  ], t);
  return { pos: p, look: l, fov: hermite([[21.6, 44], [26.9, 42], [28.95, 40]], t) };
}
function camF(t) {
  const p = hermite([[62.95, [0, 0, 0]], [66.35, [0, 0, -40]]], t);
  const l = hermite([[62.95, [400, 0, -4000]], [66.35, [420, 10, -4000]]], t);
  return { pos: p, look: l, fov: 40 };
}
function camG(t) {
  const o = camGState(t);
  const sh = o.ship;
  // look = 船与行星中心的加权（0.70 船 + 0.30 行星），末段稍偏行星
  let bias = hermite([[66.35, 0.30], [72.2, 0.26], [76, 0.22], [80, 0.24], [82.35, 0.34]], t);
  if (t < G_SHIP_T0) bias = 0.30;
  const look = [sh.pos[0] * (1 - bias) + G_PLANET_POS[0] * bias, sh.pos[1] * (1 - bias) + G_PLANET_POS[1] * bias, sh.pos[2] * (1 - bias) + G_PLANET_POS[2] * bias];
  const fov = hermite([[66.35, 38], [72.2, 40], [76, 42], [82.35, 44]], t);
  const roll = hermite([[66.35, 0], [70.2, 0], [70.9, 12], [71.6, 6], [72.2, 0], [82.35, 0]], t);
  return { pos: o.pos, look, fov, roll };
}
function camGState(t) {
  const ship = shipGAt(Math.max(t, G_SHIP_T0 - 0.5));
  const thS = gShipTheta(Math.max(t, G_SHIP_T0 - 0.5));
  let camAng, rc, cy;
  if (t < 70.2) {
    // G1：暗场承接（TIM RUSS 字卡），行星只在左缘、环系斜贯右边暗空
    camAng = thS + hermite([[66.35, 0.98], [68.0, 0.90], [70.2, 0.66]], t);
    rc = hermite([[66.35, 9000], [68.0, 8400], [70.2, 7300]], t);
    cy = hermite([[66.35, 120], [67.3, 240], [68.4, 420], [70.2, 460]], t);
  } else if (t < 72.2) {
    // G2：俯冲进环面（机位持续前压，环面变成一道斜贯全屏的暗带）
    camAng = thS + hermite([[70.2, 0.66], [70.8, 0.44], [71.4, 0.24], [72.2, 0.12]], t);
    rc = hermite([[70.2, 7300], [70.8, 6800], [71.4, 6400], [72.2, 6100]], t);
    cy = hermite([[70.2, 460], [70.8, 300], [71.4, 240], [72.2, 300]], t);
  } else {
    // G3/G4：贴近环面侧后方 3/4 跟拍（船体长度可见、约画面 1/6 宽），机位一路缓慢升高拉远
    camAng = thS + hermite([[72.2, 0.12], [74.2, 0.11], [77, 0.12], [80, 0.14], [82.35, 0.17]], t);
    rc = hermite([[72.2, 6100], [74.2, 5900], [77, 5950], [80, 6250], [82.35, 6650]], t);
    cy = hermite([[72.2, 300], [74.2, 370], [77, 520], [80, 760], [82.35, 920]], t);
  }
  const pos = [G_PLANET_POS[0] + rc * Math.cos(camAng), cy, G_PLANET_POS[2] + rc * Math.sin(camAng)];
  return { pos, ship, thS };
}
function camAt(t) {
  if (t < 21.6) return camA(t);
  if (t < 28.95) return camC(t);
  if (t < 48.86) return camD(t);
  if (t < 62.95) return camE(t);
  if (t < 66.35) return camF(t);
  if (t < 82.35) return camG(t);
  if (t < 91.45) return camH(t);
  return camI(t);
}

// ============================================================================
// 飞船姿态总调度
// ============================================================================
function shipAAt(t) {
  const p = hermite([
    [7.00, [-620, -160, -640]],
    [7.40, [-420, -110, -740]],
    [8.00, [-20, -30, -840]],
    [8.70, [360, 10, -1220]],
    [9.60, [620, 30, -1980]],
    [10.80, [780, 40, -3150]],
    [12.20, [900, 60, -4550]],
    [13.20, [980, 70, -5550]],
  ], t);
  return { pos: p, dir: vnorm([0.62, -0.02, -1]), roll: 0.14 };
}
function shipCAt(t) {
  return { pos: hermite(C_SHIP_KEYS, t), dir: C_SHIP_DIR, roll: -0.15 };
}
function shipAt(t) {
  if (t >= 7.02 && t < 13.1) return shipAAt(t);
  if (t >= 21.55 && t < 27.05) return shipCAt(t);
  if (t >= 28.70 && t < 48.86) return shipDAt(t);
  if (t >= 59.80 && t < 62.50) return shipEAt(t);
  if (t >= 72.10 && t < 82.35) return shipGAt(t);
  if (t >= 82.36 && t < 91.45) return shipHAt(t);
  if (t >= 91.45 && t < WARP_T0) return shipIAt(t);
  return null;
}

// 按 前进方向+上方向+滚转 把飞船摆到舞台坐标
function setShipPose(g, pos, fwd, up, roll) {
  const z = vnorm(fwd);
  let x = vnorm(vcross(up, z));
  let y = vnorm(vcross(z, x));
  if (roll) {
    const c = Math.cos(roll), s = Math.sin(roll);
    const xr = vadd(vscale(x, c), vscale(y, s));
    const yr = vsub(vscale(y, c), vscale(x, s));
    x = xr; y = yr;
  }
  _mTmp.makeBasis(new THREE.Vector3(x[0], x[1], x[2]), new THREE.Vector3(y[0], y[1], y[2]), new THREE.Vector3(z[0], z[1], z[2]));
  _qTmp.setFromRotationMatrix(_mTmp);
  g.position.set(pos[0], pos[1], pos[2]);
  g.quaternion.copy(_qTmp);
}

// ============================================================================
// 灯光
// ============================================================================
function buildLights(st, stage) {
  const hemi = new THREE.HemisphereLight(0xbfd4ff, 0x0a0c14, 0.5);
  stage.add(hemi);
  const key = new THREE.DirectionalLight(0xdfe8ff, 2.4);
  key.position.set(400, 800, 600);
  key.target.position.set(0, 0, 0);
  stage.add(key, key.target);
  const rim = new THREE.DirectionalLight(0x7fb0ff, 0.6);
  rim.position.set(-600, -200, -800);
  rim.target.position.set(0, 0, 0);
  stage.add(rim, rim.target);
  st.lights = { hemi, key, rim };
}
function updateLights(st, t) {
  const L = st.lights;
  if (!L) return;
  const set = (hc, hg, hi, kc, ki, kp, rc, ri, rp) => {
    L.hemi.color.setHex(hc); L.hemi.groundColor.setHex(hg); L.hemi.intensity = hi;
    L.key.color.setHex(kc); L.key.intensity = ki; L.key.position.set(kp[0], kp[1], kp[2]);
    L.rim.color.setHex(rc); L.rim.intensity = ri; L.rim.position.set(rp[0], rp[1], rp[2]);
  };
  if (t < 21.6) set(0xffb060, 0x4a1e08, 1.0, 0xffc070, 3.2, [800, 300, 500], 0xff8a30, 1.4, [500, 100, -900]);
  else if (t < 28.95) set(0x9fb6d8, 0x0a0a18, 0.4, 0xdce8ff, 2.6, [300, 800, 500], 0x6f9cff, 0.7, [-500, -200, -800]);
  else if (t < 48.86) set(0x2a4a9a, 0x050a20, 0.45, 0x6f96ff, 1.05, [200, 700, 400], 0x33e0b0, 0.55, [0, -500, -600]);
  else if (t < 62.95) set(0x5f93b8, 0x050a12, 0.5, 0xbfe8ff, 2.5, [-2400, 1200, -4200], 0x6fffd0, 1.2, [1800, 500, -2800]);
  else if (t < 66.35) set(0x9fb6d8, 0x0a0a18, 0.36, 0xdce8ff, 1.6, [300, 800, 500], 0x6f9cff, 0.4, [-500, -200, -800]);
  else if (t < 82.35) set(0x8ea6c8, 0x060810, 0.2, 0xe6f0ff, 0.8, [-500, 600, 400], 0x7fb0ff, 0.24, [600, 100, -600]);
  else if (t < 91.45) set(0x8899bb, 0x080810, 0.32, 0xfff2dd, 1.6, [-1500, -400, -6000], 0xffe6c0, 0.5, [2500, 300, 500]);
  else set(0x8a7f9a, 0x080608, 0.42, 0xffb070, 2.0, [900, 400, -600], 0xff9a50, 0.9, [-800, 200, 300]);
}

// ============================================================================
// 飞船（Intrepid 级 = U.S.S. Voyager）与挂件
// ============================================================================
// 船体不再挂任何加色光点 sprite / 平面光环（只靠场景布光打亮船模）
function buildShipFx(st, ship) {
  st.shipFx = null;
}

// ============================================================================
// 终章进曲速：复用游戏主曲速特效 WarpFx（manageCamera:false = 只做视觉，不动片头相机）
// WarpFx 的组挂在与 st.ship 同一个舞台组里，坐标全用舞台局部系；
// 片头相机由导演锚点控制，这里只把相机朝向同步给 WarpFx 做星芒 billboard。
// ============================================================================
function makeIntroWarpCfg() {
  const base = CONFIG.warpFx || {};
  const cfg = JSON.parse(JSON.stringify(base));
  cfg.charge_s = 0.6;
  cfg.stretch_s = 0.95;
  cfg.stretchScale = 3.2;
  cfg.stretchPivot_m = 170;
  cfg.pullForward_m = 26;
  cfg.camera = { ...(cfg.camera || {}), freeze: true, launch_s: 0.45, launchDist_m: 1300, flashDelay_s: 0.2, postFlash_s: 0.45 };
  cfg.burst = { ...(cfg.burst || {}), flyScale: 0.4, flyDur_s: 0.72, flyHold_s: 0.16, flyK: 0.3 };
  if (cfg.streaks) cfg.streaks.opacity = 0;
  return cfg;
}

function makeCamQuat(cam) {
  // 与导演 anchor 相机同构的朝向：位置=pos，朝 look，上=[0,1,0]（+ roll）。Object3D.lookAt 让 -Z 指向目标。
  _tmpObj.position.set(cam.pos[0], cam.pos[1], cam.pos[2]);
  _tmpObj.up.set(0, 1, 0);
  _tmpObj.lookAt(cam.look[0], cam.look[1], cam.look[2]);
  if (cam.roll) _tmpObj.rotateZ(cam.roll * DEG);
  _tmpObj.updateMatrixWorld(true);
  return _tmpObj.quaternion;
}

function resetWarpShip(st) {
  const wf = st.warpFx;
  if (!wf) return;
  try {
    if (wf.state !== 'idle') {
      wf.abortEngage();
      if (wf.state !== 'idle') { wf._hardResetVisual?.(); wf.state = 'idle'; }
    }
    wf.clearPinnedBase?.();
    wf.burstT = -1;
    wf.burstGroup.visible = false;
    wf.burstGroup.scale.setScalar(1);
    wf.streakGroup.visible = false;
    wf.trailGroup && (wf.trailGroup.visible = false);
  } catch { /* 忽略 */ }
  st.warpPrevT = null;
  if (st.ship) { st.ship.scale.set(1, 1, 1); }
}

// 片头舞台里 WarpFx 的飞走星芒位置/尺寸按镜头重锚（WarpFx 原逻辑面向玩家追尾镜头：
// 非托管路径会把锚点叠加两次飞走距离，星芒落到镜头外；这里在每步 update 之后统一修正）
const WARP_STAR_L = 1;        // 星芒固定锚点（舞台局部坐标，对齐参考 96.0s 的右上亮点）
const WARP_STAR_POS = [790, 620, -2400];
const WARP_STAR_SCALE = 1.55; // 星芒整体缩放（按片头镜头距离调的观感大小）
function fixIntroBurst(st, wf, camQ) {
  if (wf.state === 'flash' || wf.state === 'cruising') {
    st.ship.visible = false;
    if (wf.burstT >= 0) {
      wf.burstGroup.visible = true;
      wf.burstGroup.position.set(WARP_STAR_POS[0], WARP_STAR_POS[1], WARP_STAR_POS[2]);
      wf.burstGroup.quaternion.copy(camQ);
      wf.burstGroup.scale.setScalar(WARP_STAR_SCALE);
    } else {
      wf.burstGroup.visible = false;
    }
  }
}

function syncWarp(st, t, dt, camQuat) {
  const wf = st.warpFx;
  if (!wf || !st.ship) return;
  st.warpCam.quaternion.copy(camQuat);
  if (t < WARP_T0) {
    if (wf.state !== 'idle' || st.warpPrevT != null) resetWarpShip(st);
    return;
  }
  const pose0 = shipIAt(WARP_T0);
  const prevT = st.warpPrevT;
  const sequential = prevT != null && prevT >= WARP_T0 && dt > 0 && Math.abs((t - prevT) - dt) < 0.035;
  if (sequential) {
    wf.update(Math.min(dt, 0.12), 1, null);
    fixIntroBurst(st, wf, camQuat);
    st.warpPrevT = t;
    return;
  }
  // 跳转 / 离线逐帧（dt=0）：按 T0 姿态钉死基准后以固定步长快进到 t（完全确定性）
  resetWarpShip(st);
  setShipPose(st.ship, pose0.pos, pose0.dir, [0, 1, 0], pose0.roll || 0);
  st.ship.visible = true;
  st.ship.scale.set(1, 1, 1);
  wf.clearPinnedBase?.();
  wf.setPinnedBase(new THREE.Vector3(pose0.pos[0], pose0.pos[1], pose0.pos[2]), st.ship.quaternion.clone());
  wf.state = 'idle';
  wf.engage();
  let remain = t - WARP_T0;
  let guard = 0;
  const H = 1 / 60;
  while (remain > 1e-5 && guard++ < 900) {
    const h = Math.min(H, remain);
    wf.update(h, 1, null);
    remain -= h;
  }
  fixIntroBurst(st, wf, camQuat);
  st.warpPrevT = t;
}

// ============================================================================
// 逐帧更新
// ============================================================================
function updateStage(st, api, t, dt = 0) {
  const cam = camAt(t);
  api.camera.anchor({
    anchor: st.anchorKey,
    pos: vadd(STAGE_OFFSET, cam.pos),
    lookAt: vadd(STAGE_OFFSET, cam.look),
    up: cam.up ?? [0, 1, 0],
    fov: cam.fov,
    rollDeg: cam.roll || 0,
  });
  st.stage.position.set(-cam.pos[0], -cam.pos[1], -cam.pos[2]);
  st.skyRig.position.set(cam.pos[0], cam.pos[1], cam.pos[2]);

  // 星空：橙云段（0–16.9s）关闭，之后常开
  st.stars.visible = t >= 16.9;

  updateLights(st, t);
  updateSegA(st, t);
  updateSegD(st, t);
  if (st.gE) {
    st.gE.visible = t >= 48.86 && t < 62.95;
    if (st.gE.visible) updateSegE(st, t);
  }
  updateSegG(st, t);
  updateSegH(st, t);
  if (st.gI) {
    st.gI.visible = t >= 91.45;
    if (st.gI.visible) {
      for (const c of st.iClouds) {
        c.sp.position.x = c.p0[0] + Math.sin(t * 0.05 + c.ph) * 40;
        c.sp.position.y = c.p0[1] + Math.cos(t * 0.04 + c.ph) * 26;
      }
    }
  }

  // 相机朝向同步给 WarpFx（星芒 billboard 用）
  const camQ = makeCamQuat(cam);
  if (st.warpFx) syncWarp(st, t, dt, camQ);

  // 飞船：进曲速前按关键帧摆放；从 WARP_T0 起完全交给 WarpFx（蓄力→拉长→飞走→星芒后保持隐藏）
  if (st.ship) {
    if (t >= WARP_T0 && st.warpFx) {
      // 位姿/可见性由 WarpFx 驱动
    } else if (t >= WARP_T0) {
      st.ship.visible = false;
    } else {
      const pose = shipAt(t);
      if (pose) {
        st.ship.visible = true;
        setShipPose(st.ship, pose.pos, pose.dir, [0, 1, 0], pose.roll || 0);
      } else {
        st.ship.visible = false;
      }
    }
  }
}

// ============================================================================
// 逐帧进度条（I 开关；←→ 逐帧；空格播放暂停；O 导出当前帧 PNG）
// ============================================================================
const SCRUB_FPS = 30;
const SCRUB = { built: false, on: false, near: false, hover: false, dragging: false, busy: false, el: null, slider: null, info: null, playBtn: null, toast: null };
function scrubFrameCount() { return Math.max(1, Math.floor(DURATION * SCRUB_FPS)); }
function scrubClampFrame(f) { return Math.max(0, Math.min(scrubFrameCount() - 1, Math.round(Number(f) || 0))); }
function scrubSeekFrame(frame) {
  const c = window.__cinematic;
  if (!c) return;
  const f = scrubClampFrame(frame);
  const t = f / SCRUB_FPS;
  c.paused = true;
  try { c.seek(t); } catch { /* 忽略 */ }
  if (SCRUB.slider) SCRUB.slider.value = String(f);
  if (SCRUB.info) SCRUB.info.textContent = `帧 ${f + 1} / ${scrubFrameCount()} · ${t.toFixed(3)}s`;
  if (SCRUB.playBtn) SCRUB.playBtn.textContent = '播放';
}
function setScrubVisible(show) {
  const el = SCRUB.el;
  if (!el) return;
  el.style.opacity = show ? '1' : '0';
  el.style.transform = show ? 'translate(-50%, 0)' : 'translate(-50%, 12px)';
  el.style.pointerEvents = show ? 'auto' : 'none';
}
function applyScrubHover() {
  setScrubVisible(!!(SCRUB.on && (SCRUB.near || SCRUB.hover || SCRUB.dragging)));
}
function syncScrubber(t) {
  if (!SCRUB.on || !SCRUB.el || SCRUB.dragging) return;
  const c = window.__cinematic;
  const f = scrubClampFrame((c?.t ?? t) * SCRUB_FPS);
  if (SCRUB.slider && document.activeElement !== SCRUB.slider) SCRUB.slider.value = String(f);
  if (SCRUB.info) SCRUB.info.textContent = `帧 ${f + 1} / ${scrubFrameCount()} · ${((c?.t ?? t)).toFixed(3)}s`;
  if (SCRUB.playBtn) SCRUB.playBtn.textContent = c?.paused ? '播放' : '暂停';
}
function showScrubToast(text) {
  const t = SCRUB.toast;
  if (!t) return;
  t.textContent = text;
  t.style.opacity = '1';
  clearTimeout(SCRUB._toastTimer);
  SCRUB._toastTimer = setTimeout(() => { t.style.opacity = '0'; }, 2600);
}
async function exportCurrentFramePNG() {
  const c = window.__cinematic;
  if (!c?.active || SCRUB.busy) return;
  SCRUB.busy = true;
  const hideEls = [SCRUB.el, SCRUB.toast].filter(Boolean);
  const prevVis = hideEls.map((el) => el.style.visibility);
  for (const el of hideEls) el.style.visibility = 'hidden';
  try {
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    let res = null;
    try { res = await window.shipAPI?.exportFrame?.({ t: +(c.t ?? 0).toFixed(3) }); } catch { /* 忽略 */ }
    if (res?.ok) showScrubToast(`已导出到桌面：${res.name || res.path || 'PNG'}`);
    else showScrubToast('导出失败：' + (res?.error || '当前环境不支持'));
  } finally {
    hideEls.forEach((el, i) => { el.style.visibility = prevVis[i] || ''; });
    SCRUB.busy = false;
    applyScrubHover();
  }
}
function toggleScrubber(force) {
  const on = force === undefined ? !SCRUB.on : !!force;
  if (SCRUB.on === on) return;
  SCRUB.on = on;
  const c = window.__cinematic;
  if (!SCRUB.el) return;
  if (on) {
    SCRUB.el.style.display = 'block';
    try { document.exitPointerLock?.(); } catch { /* 忽略 */ }
    if (c) { c.paused = true; scrubSeekFrame(Math.round((c.t ?? 0) * SCRUB_FPS)); }
    applyScrubHover();
  } else {
    SCRUB.near = false; SCRUB.hover = false; SCRUB.dragging = false;
    setScrubVisible(false);
    SCRUB.el.style.display = 'none';
    if (c) c.paused = false;
  }
}
function buildScrubber() {
  if (SCRUB.built) return;
  SCRUB.built = true;
  const div = document.createElement('div');
  div.id = 'voy-frame-scrubber';
  div.style.cssText = 'position:fixed;left:50%;bottom:18px;transform:translate(-50%,12px);width:min(1120px,88vw);z-index:100001;display:none;opacity:0;pointer-events:none;padding:9px 14px 10px;border-radius:12px;background:rgba(6,10,18,.86);border:1px solid rgba(120,180,255,.38);box-shadow:0 6px 28px rgba(0,0,0,.5);backdrop-filter:blur(8px);font:13px/1.4 -apple-system,"PingFang SC",sans-serif;color:#dbe8ff;user-select:none;transition:opacity .16s ease,transform .16s ease;';
  const btnCss = 'padding:4px 10px;border-radius:6px;border:1px solid #3d6da0;background:#10243c;color:#dbe8ff;white-space:nowrap;cursor:pointer;';
  div.innerHTML = `
    <div style="display:flex;align-items:center;gap:8px;">
      <button id="vsc-prev" title="上一帧（←）" style="${btnCss}">◀ 上一帧</button>
      <button id="vsc-play" title="播放/暂停（空格）" style="${btnCss};min-width:56px;">播放</button>
      <button id="vsc-next" title="下一帧（→）" style="${btnCss}">下一帧 ▶</button>
      <input id="vsc-slider" type="range" min="0" max="${scrubFrameCount() - 1}" step="1" value="0" style="flex:1;min-width:220px;accent-color:#4da6ff;">
      <span id="vsc-info" style="min-width:172px;text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap;">帧 1 / ${scrubFrameCount()} · 0.000s</span>
      <button id="vsc-export" title="导出当前帧 PNG 到桌面（O）" style="${btnCss};border-color:#5cff8a;background:#123d2a;color:#d8ffe6;">导出 PNG (O)</button>
    </div>
    <div style="margin-top:4px;color:#8fa7c8;font-size:12px;">I 关闭逐帧 · 拖动/滚轮/←→ 逐帧 · 空格播放暂停 · O 导出当前帧到桌面</div>`;
  document.body.appendChild(div);
  SCRUB.el = div;
  SCRUB.slider = div.querySelector('#vsc-slider');
  SCRUB.info = div.querySelector('#vsc-info');
  SCRUB.playBtn = div.querySelector('#vsc-play');
  const toast = document.createElement('div');
  toast.id = 'voy-scrub-toast';
  toast.style.cssText = 'position:fixed;top:26px;left:50%;transform:translateX(-50%);z-index:100002;padding:8px 18px;border-radius:10px;background:rgba(8,18,30,.9);border:1px solid rgba(120,200,255,.5);color:#dff3ff;font:13px/1.4 -apple-system,"PingFang SC",sans-serif;pointer-events:none;opacity:0;transition:opacity .2s;';
  document.body.appendChild(toast);
  SCRUB.toast = toast;

  const stepFrame = (d) => {
    const c = window.__cinematic;
    if (!c) return;
    scrubSeekFrame(Math.round((c.t ?? 0) * SCRUB_FPS) + d);
  };
  div.querySelector('#vsc-prev').addEventListener('click', () => stepFrame(-1));
  div.querySelector('#vsc-next').addEventListener('click', () => stepFrame(1));
  div.querySelector('#vsc-play').addEventListener('click', () => {
    const c = window.__cinematic;
    if (!c) return;
    c.paused = !c.paused;
    if (SCRUB.playBtn) SCRUB.playBtn.textContent = c.paused ? '播放' : '暂停';
    syncScrubber(c.t);
  });
  div.querySelector('#vsc-export').addEventListener('click', () => { exportCurrentFramePNG(); });
  SCRUB.slider.addEventListener('input', () => { SCRUB.dragging = true; scrubSeekFrame(+SCRUB.slider.value); applyScrubHover(); });
  SCRUB.slider.addEventListener('pointerdown', () => { SCRUB.dragging = true; applyScrubHover(); });
  SCRUB.slider.addEventListener('wheel', (e) => { e.preventDefault(); e.stopPropagation(); stepFrame(e.deltaY > 0 ? 1 : -1); }, { passive: false });
  div.addEventListener('pointerenter', () => { SCRUB.hover = true; applyScrubHover(); });
  div.addEventListener('pointerleave', () => { SCRUB.hover = false; applyScrubHover(); });
  div.addEventListener('pointerdown', () => { SCRUB.dragging = true; applyScrubHover(); });

  SCRUB.moveHandler = (e) => {
    if (!SCRUB.on) return;
    const near = e.clientY >= window.innerHeight - 120;
    if (near !== SCRUB.near) { SCRUB.near = near; applyScrubHover(); }
  };
  SCRUB.upHandler = () => {
    if (!SCRUB.dragging) return;
    setTimeout(() => { SCRUB.dragging = false; applyScrubHover(); }, 0);
  };
  window.addEventListener('pointermove', SCRUB.moveHandler, true);
  window.addEventListener('pointerup', SCRUB.upHandler, true);

  SCRUB.keyHandler = (e) => {
    const c = window.__cinematic;
    if (!c?.active) return;
    const k = e.key;
    const tag = e.target?.tagName;
    if (k === 'i' || k === 'I') {
      if (tag === 'TEXTAREA') return;
      e.preventDefault(); e.stopPropagation();
      toggleScrubber();
      return;
    }
    if (k === 'o' || k === 'O') {
      if (tag === 'TEXTAREA') return;
      e.preventDefault(); e.stopPropagation();
      exportCurrentFramePNG();
      return;
    }
    if (!SCRUB.on) return;
    if (k === 'ArrowLeft' || k === 'ArrowRight') {
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      e.preventDefault(); e.stopPropagation();
      stepFrame(k === 'ArrowLeft' ? -1 : 1);
    }
  };
  window.addEventListener('keydown', SCRUB.keyHandler, true);
}
function destroyScrubber() {
  if (SCRUB.keyHandler) window.removeEventListener('keydown', SCRUB.keyHandler, true);
  if (SCRUB.moveHandler) window.removeEventListener('pointermove', SCRUB.moveHandler, true);
  if (SCRUB.upHandler) window.removeEventListener('pointerup', SCRUB.upHandler, true);
  clearTimeout(SCRUB._toastTimer);
  try { SCRUB.el?.remove(); } catch { /* 忽略 */ }
  try { SCRUB.toast?.remove(); } catch { /* 忽略 */ }
  SCRUB.on = false; SCRUB.built = false; SCRUB.el = null; SCRUB.slider = null; SCRUB.info = null; SCRUB.playBtn = null; SCRUB.toast = null;
  SCRUB.near = false; SCRUB.hover = false; SCRUB.dragging = false; SCRUB.busy = false;
  SCRUB.keyHandler = null; SCRUB.moveHandler = null; SCRUB.upHandler = null;
}

// ============================================================================
// 清理
// ============================================================================
function cleanupStage(st = S) {
  if (!st) return;
  destroyScrubber();
  const stage = st.stage;
  if (stage) {
    try { stage.parent?.remove(stage); } catch { /* 忽略 */ }
    if (st.ship) disposeObject(st.ship);
    if (st.gA) disposeObject(st.gA);
    if (st.gD) disposeObject(st.gD);
    if (st.gE) disposeObject(st.gE);
    if (st.gG) disposeObject(st.gG);
    if (st.gH) disposeObject(st.gH);
    if (st.gI) disposeObject(st.gI);
    if (st.stars) disposeObject(st.stars);
  }
  if (st.hiddenMain) {
    for (const [ch, v] of st.hiddenMain) { try { ch.visible = v; } catch { /* 忽略 */ } }
    st.hiddenMain = null;
  }
  if (st.texs) {
    for (const k of Object.keys(st.texs)) { try { st.texs[k]?.dispose?.(); } catch { /* 忽略 */ } }
    st.texs = {};
  }
  st.warpFx = null; st.warpPrevT = null;
  st.stage = null; st.skyRig = null; st.stars = null; st.ship = null; st.shipFx = null;
  st.gA = null; st.gD = null; st.gE = null; st.gG = null; st.gH = null; st.gI = null;
  st.ov = null; st.lights = null; st.audio = null;
}

// ============================================================================
// 影片脚本
// ============================================================================
export default {
  id: 'voyager-intro',
  title: '游戏开场 · 航海家号',
  description: '完整复刻《星际迷航：航海家号》片头（约 104 秒）：橙色星云序幕与飞船掠镜 → STAR TREK / VOYAGER 标题卡 → 舰腹掠顶 → 蓝色云海 6 镜飞行 → 冰月冰原飞船跃升 → 黑场字卡 → 环形行星与环道滑行 → 日食爆光与贴脸飞掠 → 终章星云曲速消失 → Created By。',
  duration: DURATION,
  fadeIn: true,
  letterbox: false,
  uiVisible: false,

  async setup(api) {
    const scene = api.scene;
    if (!scene) {
      console.warn('[voyager-intro] 缺少 scene 钩子，无法搭建开场舞台');
      return;
    }
    const B = api.env?.relBase ?? api.body(null);
    const anchorKey = B?.key ?? null;

    const st = {
      cancel: false,
      anchorKey,
      audio: null,
      audioPaused: false,
      audioDone: false,
      audioFailed: false,
      lastKick: null,
      stage: null,
      skyRig: null,
      stars: null,
      ov: null,
      texs: {},
      lights: null,
      hiddenMain: null,
      ship: null,
      shipFx: null,
      warpFx: null,
      warpCam: { quaternion: new THREE.Quaternion() },
      warpPrevT: null,
    };
    S = st;

    // ---------------- 程序化贴图 ----------------
    const tx = st.texs;
    tx.orange0 = makeCloudTexture(2.2, [[60, 14, 0], [170, 60, 6], [255, 150, 30], [255, 226, 150]], 256, 1.35, 1.1);
    tx.orange1 = makeCloudTexture(5.8, [[90, 24, 0], [230, 100, 10], [255, 190, 70], [255, 245, 210]], 256, 1.5, 1.3);
    tx.orangeStreak0 = makeStreakCloudTexture(2.6, [[110, 30, 0], [245, 120, 16], [255, 205, 100], [255, 250, 235]]);
    tx.orangeStreak1 = makeStreakCloudTexture(7.4, [[80, 20, 0], [210, 86, 10], [255, 170, 50], [255, 232, 170]]);
    tx.orangeHot = makeCloudTexture(6.6, [[110, 28, 0], [255, 120, 14], [255, 210, 110], [255, 250, 226]], 256, 1.55, 1.25);
    tx.sunSurface = makeSunSurfaceTexture(1024, 576, 4.2);
    tx.prom = makePromTexture(1024, 576);
    tx.corona = makeCoronaTexture(512, 0.323, 6.3);
    tx.blue0 = makeCloudTexture(1.7, [[6, 16, 72], [20, 58, 165], [62, 122, 235], [168, 208, 255]], 256, 1.5, 1.0);
    tx.blue1 = makeCloudTexture(4.3, [[8, 20, 78], [24, 70, 180], [70, 138, 248], [190, 224, 255]], 256, 1.4, 1.2);
    tx.blue2 = makeCloudTexture(8.1, [[5, 14, 60], [18, 52, 150], [54, 110, 225], [140, 190, 255]], 256, 1.55, 0.9);
    tx.glowBlue = makeGlowTexture([230, 244, 255], [110, 170, 255], [16, 44, 130], 256);
    tx.glowCyan = makeGlowTexture([235, 255, 252], [110, 220, 255], [14, 60, 110], 256);
    tx.glowOrange = makeGlowTexture([255, 214, 140], [240, 120, 26], [70, 20, 2], 256);
    tx.glowOrangeHot = makeGlowTexture([255, 250, 232], [255, 190, 80], [200, 70, 8], 256);
    tx.glowSun = makeGlowTexture([255, 255, 250], [255, 238, 200], [255, 170, 90], 256);
    tx.glowPink = makeGlowTexture([255, 225, 245], [255, 110, 190], [90, 20, 70], 256);
    tx.dot = makeSoftDotTexture(64);
    tx.haloRing = makeHaloRingTexture(256, 0.66, 0.075, [1, 1, 1]);
    tx.haloCyan = makeHaloRingTexture(256, 0.64, 0.085, [0.62, 0.9, 1.0]);
    tx.haloBlue = makeHaloRingTexture(256, 0.64, 0.085, [0.58, 0.78, 1.0]);
    tx.haloOrange = makeHaloRingTexture(256, 0.64, 0.085, [1.0, 0.72, 0.5]);
    tx.burst = makeSpikeBurstTexture(512, 3.7);
    tx.rim = makeRimTexture(1024, 5.1);
    tx.hook = makeHookRingTexture(512);
    tx.aurora = makeAuroraTexture(1024, 512, 7.3);
    tx.ring = makeRingTexture(1024, 2.9, { tint: [206, 220, 240] });
    tx.planetIce = makePlanetTexture('ice', 1.3);
    tx.planetGas = makePlanetTexture('gas', 2.4);
    tx.planetEarth = makePlanetTexture('earth', 3.7);
    tx.planetRust = makePlanetTexture('rust', 4.1);
    tx.planetMoon = makePlanetTexture('moon', 5.6);
    tx.sea = makeSeaTexture(3.1, 512);

    // ---------------- 舞台根节点 ----------------
    const stage = new THREE.Group();
    stage.name = 'voyagerIntroStage';
    st.stage = stage;
    scene.add(stage);
    try { api.ship?.setVisible?.(false); } catch { /* 忽略 */ }
    api.overlay.caption(false);

    buildStars(st, stage);
    buildLights(st, stage);
    buildSegA(st, stage);
    buildSegD(st, stage);
    buildSegE(st, stage);
    buildSegG(st, stage);
    buildSegH(st, stage);
    buildSegI(st, stage);

    // ---------------- 飞船模型（Intrepid = U.S.S. Voyager） ----------------
    try {
      const res = await loadStageShip('Intrepid');
      if (st.cancel) { try { disposeObject(res.group); } catch { /* 忽略 */ } }
      else {
        st.ship = res.group;
        st.ship.name = 'voyShip';
        st.ship.visible = false;
        stage.add(st.ship);
        buildShipFx(st, st.ship);
        try {
          st.warpFx = new WarpFx({
            scene: stage, camera: st.warpCam, shipRoot: st.ship,
            manageCamera: false, cfg: makeIntroWarpCfg(),
          });
          st.warpFx.state = 'idle';
          st.warpFx.burstGroup && st.warpFx.burstGroup.traverse((o) => {
            if (o.material && o.material.color) o.material.color.multiply(new THREE.Color(0x9fc4ff));
          });
          st.ship.visible = false;
          console.log('VOYAGER_INTRO_WARP_OK');
        } catch (e) {
          console.warn('[voyager-intro] WarpFx init failed:', e);
          st.warpFx = null;
        }
        console.log('VOYAGER_INTRO_SHIP_OK size=' + JSON.stringify(res.metrics?.scaledSize || null));
      }
    } catch (e) {
      console.warn('[voyager-intro] Intrepid load failed:', e);
    }

    // ---------------- 叠层 ----------------
    st.ov = buildOverlay(api);

    // ---------------- 进度条 ----------------
    buildScrubber();

    // 屏蔽主场景原有物体（主世界星云/星系团等会串进纯黑星空背景），退出时恢复
    st.hiddenMain = [];
    try {
      for (const ch of scene.children) {
        if (ch === stage) continue;
        st.hiddenMain.push([ch, ch.visible]);
        ch.visible = false;
      }
    } catch { /* 忽略 */ }

    // ---------------- 开场音轨（参考视频原声） ----------------
    try {
      const a = new Audio('app://bundle/assets/audio/voyager-intro.m4a');
      a.preload = 'auto';
      a.volume = 0.92;
      st.audio = a;
    } catch (e) {
      console.warn('[voyager-intro] audio init failed:', e);
    }

    console.log('VOYAGER_INTRO_READY scene=' + !!scene + ' anchor=' + anchorKey);
  },

  update(api, t, dt) {
    if (!S || !S.stage) return;
    // ---- 音频同步（开始、暂停、快进/跳转后纠偏） ----
    const a = S.audio;
    if (a) {
      if (api.paused) {
        if (!S.audioPaused) { try { a.pause(); } catch { /* 忽略 */ } S.audioPaused = true; }
      } else if (S.audioPaused) {
        S.audioPaused = false;
        try { a.currentTime = Math.max(0, Math.min(DURATION - 0.1, t)); a.play().catch(() => {}); } catch { /* 忽略 */ }
      } else if (a.paused) {
        if (a.ended || t >= DURATION - 0.3) {
          S.audioDone = true;
        } else if (!S.audioDone && !S.audioFailed && (S.lastKick == null || t - S.lastKick > 1.2 || t < S.lastKick)) {
          S.lastKick = t;
          try { a.currentTime = Math.max(0, t); a.play().catch(() => { /* 自动播放被拦时不阻塞画面 */ }); } catch { S.audioFailed = true; }
        }
      } else if (Math.abs((a.currentTime || 0) - t) > 0.42) {
        try { a.currentTime = Math.max(0, Math.min(DURATION - 0.1, t)); } catch { /* 忽略 */ }
      }
    }

    updateStage(S, api, t, dt);
    updateOverlay(S.ov, api, t);
    syncScrubber(t);
  },

  reset(api) {
    if (!S) return;
    const scrubbing = !!api?.paused;
    if (S.audio) {
      if (scrubbing) {
        try { S.audio.pause(); } catch { /* 忽略 */ }
        S.audioPaused = true;
      } else {
        try { S.audio.currentTime = 0; S.audio.play().catch(() => {}); } catch { /* 忽略 */ }
        S.audioPaused = false;
        S.audioDone = false;
      }
    }
  },

  teardown() {
    if (!S) return;
    S.cancel = true;
    const a = S.audio;
    if (a) {
      try { a.pause(); a.src = ''; } catch { /* 忽略 */ }
      S.audio = null;
    }
    cleanupStage();
    S = null;
  },
};
