// 游戏开场 · 《星际迷航：深空九号》片头复刻（约 114 秒）
// 纯程序化影片：蓝色彗星/星云穿越（彗星代码建模）→ 星空远景 DS9 推进 → 标题卡
// STAR TREK / DEEP SPACE（去掉原片 NINE）→ DS9 空间站多机位近景 + 演职员字卡
// → 环前景剪影 + 虫洞展开 + 穿梭机飞入 → Created By 字卡 → 淡出黑场。
// 影片舞台放在远离主天体（约 2e12 m）的独立坐标原点，使用导演的锚点相机把主场景隔开；
// 舞台根节点每帧移到 -相机本地坐标，等价于「相机固定在原点、舞台相对相机摆放」。
import * as THREE from 'three/webgpu';
import { CONFIG } from '../../../shared/config.js';
import { normalizeShipDef, resolveShipModelUrl } from '../../../shared/ship/shipConfig.js';
import { loadShip } from '../../ship/shipModel.js';

const TAU = Math.PI * 2;
const DURATION = 114;
// 锚点相对偏移：远到主世界所有行星/恒星都只剩亚像素点，不会出现在开场背景里
const STAGE_OFFSET = [1.5e12, 0.6e12, 1.2e12];
const WORM_POS = [4766, 1111, -227]; // 从 100s 起低位环前景机位看出去，虫洞在站体右上方开阔星空里展开

const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x));
const clamp01 = (x) => clamp(x, 0, 1);
const lerp = (a, b, u) => a + (b - a) * u;
const vlerp = (a, b, u) => [lerp(a[0], b[0], u), lerp(a[1], b[1], u), lerp(a[2], b[2], u)];
const vadd = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const vsub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const vscale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const vdot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const vcross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const vlen = (a) => Math.hypot(a[0], a[1], a[2]) || 1;
const vnorm = (a) => vscale(a, 1 / vlen(a));
const easeInOut = (u) => (u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2);
const easeOutCubic = (u) => 1 - Math.pow(1 - u, 3);
const easeInCubic = (u) => u * u * u;
const easeOutQuad = (u) => 1 - (1 - u) * (1 - u);
const smooth = (u) => { u = clamp01(u); return u * u * (3 - 2 * u); };
const windowAlpha = (t, a, b, fin = 0.55, fout = 0.55) => {
  if (t <= a || t >= b) return 0;
  return Math.min(clamp01((t - a) / fin), clamp01((b - t) / fout));
};

// 模块级舞台状态（每次 setup 重建，teardown 清空）
let S = null;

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

/** 星云/云气贴图：多倍频噪声 + 径向边缘衰减 + 多段颜色映射 */
function makeCloudTexture(seed, stops, size = 256, density = 1.35, wisp = 1.0) {
  const { c, ctx } = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  const d = img.data;
  const col = (t) => {
    t = clamp01(t);
    const seg = t * (stops.length - 1);
    const i = Math.min(stops.length - 2, Math.floor(seg));
    const f = seg - i;
    const A = stops[i], B = stops[i + 1];
    return [lerp(A[0], B[0], f), lerp(A[1], B[1], f), lerp(A[2], B[2], f)];
  };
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

/** 径向光晕贴图（白色/蓝色柔光点） */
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

/** 彗发外圈柔光贴图：中心留空（不糊住里面的岩核），亮环在 0.2~0.5 半径处 */
function makeComaHaloTexture(size = 256) {
  const { c, ctx } = makeCanvas(size, size);
  const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  g.addColorStop(0, 'rgba(150,202,255,0.14)');
  g.addColorStop(0.14, 'rgba(170,216,255,0.36)');
  g.addColorStop(0.28, 'rgba(108,170,255,0.5)');
  g.addColorStop(0.48, 'rgba(48,105,235,0.3)');
  g.addColorStop(0.72, 'rgba(18,52,165,0.12)');
  g.addColorStop(1, 'rgba(10,30,110,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  return canvasTex(c);
}

/** 小亮点贴图（粒子用） */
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

/** 径向拉丝贴图（高速穿越云气/彗核时的镜头拉丝） */
function makeRadialStreakTexture(size = 512) {
  const { c, ctx } = makeCanvas(size, size);
  const cx = size / 2, cy = size / 2;
  ctx.clearRect(0, 0, size, size);
  ctx.globalCompositeOperation = 'lighter';
  for (let i = 0; i < 300; i++) {
    const ang = hash2(i, 1, 3.1) * TAU;
    const r0 = 12 + hash2(i, 2, 5.2) * 58;
    const len = 70 + hash2(i, 3, 7.4) * 195;
    const w = 0.7 + hash2(i, 4, 9.3) * 2.4;
    const a = 0.05 + hash2(i, 5, 11.7) * 0.22;
    const x0 = cx + Math.cos(ang) * r0, y0 = cy + Math.sin(ang) * r0;
    const x1 = cx + Math.cos(ang) * (r0 + len), y1 = cy + Math.sin(ang) * (r0 + len);
    const g = ctx.createLinearGradient(x0, y0, x1, y1);
    const blue = i % 3;
    const cc = blue === 0 ? '150,205,255' : (blue === 1 ? '90,155,255' : '230,244,255');
    g.addColorStop(0, `rgba(${cc},0)`);
    g.addColorStop(0.45, `rgba(${cc},${a})`);
    g.addColorStop(0.8, `rgba(${cc},${a * 0.6})`);
    g.addColorStop(1, `rgba(${cc},0)`);
    ctx.strokeStyle = g;
    ctx.lineWidth = w;
    ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke();
  }
  // 中心柔光
  const core = ctx.createRadialGradient(cx, cy, 0, cx, cy, size * 0.16);
  core.addColorStop(0, 'rgba(220,240,255,0.45)');
  core.addColorStop(1, 'rgba(120,180,255,0)');
  ctx.fillStyle = core;
  ctx.beginPath(); ctx.arc(cx, cy, size * 0.16, 0, TAU); ctx.fill();
  return canvasTex(c);
}

/** 虫洞漩涡贴图：蓝色螺旋云臂 + 暖白核心 + 竖向光柱素材 */
function makeWormholeTexture(size = 768) {
  const { c, ctx } = makeCanvas(size, size);
  const cx = size / 2, cy = size / 2;
  ctx.clearRect(0, 0, size, size);
  ctx.globalCompositeOperation = 'lighter';

  // 外层蓝色雾底
  const haze = ctx.createRadialGradient(cx, cy, size * 0.06, cx, cy, size * 0.47);
  haze.addColorStop(0, 'rgba(80,140,255,0.0)');
  haze.addColorStop(0.3, 'rgba(30,80,205,0.32)');
  haze.addColorStop(0.7, 'rgba(18,52,150,0.28)');
  haze.addColorStop(1, 'rgba(10,30,90,0)');
  ctx.fillStyle = haze;
  ctx.fillRect(0, 0, size, size);

  const palette = [
    [24, 74, 200], [42, 108, 235], [84, 158, 255], [160, 208, 255], [12, 38, 130],
  ];
  const drawBlob = (x, y, rad, rgb, alpha) => {
    const g = ctx.createRadialGradient(x, y, 0, x, y, rad);
    g.addColorStop(0, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${alpha})`);
    g.addColorStop(0.55, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${alpha * 0.45})`);
    g.addColorStop(1, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},0)`);
    ctx.fillStyle = g;
    ctx.beginPath(); ctx.arc(x, y, rad, 0, TAU); ctx.fill();
  };

  // 数条主旋臂 + 细碎条纹：r 从内到外，角度随 log(r) 拧成漩涡
  const arms = 4;
  for (let arm = 0; arm < arms; arm++) {
    for (let i = 0; i < 190; i++) {
      const u = i / 189;
      const r = size * (0.055 + u * 0.40);
      const twist = Math.log(1 + u * 8.5) * 4.7;
      const ang = (arm / arms) * TAU + twist + (hash2(i, arm, 2.7) - 0.5) * 0.2;
      const rr = r * (1 + (hash2(i, arm, 6.1) - 0.5) * 0.08);
      const x = cx + Math.cos(ang) * rr;
      const y = cy + Math.sin(ang) * rr * 0.94;
      const rgb = palette[Math.floor(hash2(i, arm, 9.4) * palette.length) % palette.length];
      const alpha = (0.05 + hash2(i, arm, 3.3) * 0.16) * (0.4 + u * 0.9) * (arm === 0 ? 1.0 : 0.78);
      const rad = size * (0.012 + hash2(i, arm, 4.8) * 0.026) * (0.7 + u * 1.4);
      drawBlob(x, y, rad, rgb, alpha);
    }
  }
  // 细丝亮弧
  for (let k = 0; k < 56; k++) {
    const arm = k % arms;
    const r = size * (0.08 + hash2(k, 1, 8.8) * 0.34);
    const twist = Math.log(1 + ((r / size) - 0.05) * 8.5 / 0.4) * 4.7;
    const a0 = (arm / arms) * TAU + twist + hash2(k, 2, 4.4) * 0.9;
    ctx.strokeStyle = `rgba(${140 + Math.floor(hash2(k, 3, 2.2) * 100)},${190 + Math.floor(hash2(k, 4, 3.2) * 55)},255,${0.12 + hash2(k, 5, 6.6) * 0.25})`;
    ctx.lineWidth = 1 + hash2(k, 6, 7.7) * 2.4;
    ctx.beginPath();
    ctx.ellipse(cx, cy, r, r * 0.94, 0, a0, a0 + 0.45 + hash2(k, 7, 1.5) * 0.7);
    ctx.stroke();
  }

  // 中心暖色亮核（米白/淡金），外面一圈暗色尘环
  const coreR = size * 0.115;
  const core = ctx.createRadialGradient(cx, cy, 0, cx, cy, coreR * 1.25);
  core.addColorStop(0, 'rgba(255,246,225,0.98)');
  core.addColorStop(0.32, 'rgba(246,220,178,0.88)');
  core.addColorStop(0.58, 'rgba(170,140,110,0.48)');
  core.addColorStop(0.8, 'rgba(80,86,140,0.3)');
  core.addColorStop(1, 'rgba(30,50,140,0)');
  ctx.fillStyle = core;
  ctx.beginPath(); ctx.arc(cx, cy, coreR * 1.25, 0, TAU); ctx.fill();
  // 核心里的同心涡纹
  for (let i = 0; i < 7; i++) {
    const rr = coreR * (0.2 + i * 0.11);
    ctx.strokeStyle = `rgba(120,86,62,${0.12 + (i % 2) * 0.08})`;
    ctx.lineWidth = 3 + i;
    ctx.beginPath();
    ctx.ellipse(cx, cy, rr, rr * 0.82, 0.5 + i * 0.35, 0.2, Math.PI * 1.45);
    ctx.stroke();
  }
  // 虫洞顶部蓝色/白色竖向气柱（叠在贴图上方）
  for (let i = 0; i < 26; i++) {
    const x = cx + (hash2(i, 11, 4.2) - 0.5) * size * 0.17;
    const y = cy - size * (0.10 + hash2(i, 12, 6.4) * 0.20);
    drawBlob(x, y, size * (0.02 + hash2(i, 13, 7.1) * 0.045), [140 + i * 3, 185, 255], 0.2);
  }
  return canvasTex(c);
}

/** 竖向光柱/烟雾贴图（虫洞上方） */
function makePillarTexture(size = 256) {
  const { c, ctx } = makeCanvas(size, size * 2);
  const g = ctx.createLinearGradient(0, 0, 0, size * 2);
  g.addColorStop(0, 'rgba(140,190,255,0)');
  g.addColorStop(0.25, 'rgba(165,205,255,0.28)');
  g.addColorStop(0.6, 'rgba(195,225,255,0.5)');
  g.addColorStop(1, 'rgba(80,130,220,0)');
  ctx.fillStyle = g;
  for (let i = 0; i < 60; i++) {
    const x = size * (0.2 + hash2(i, 1, 3.1) * 0.6);
    const w = size * (0.05 + hash2(i, 2, 5.4) * 0.12);
    ctx.globalAlpha = 0.1 + hash2(i, 3, 7.8) * 0.22;
    ctx.fillRect(x - w / 2, size * (0.1 + hash2(i, 4, 9.1) * 0.25), w, size * (0.5 + hash2(i, 5, 1.7) * 0.8));
  }
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'destination-in';
  const mask = ctx.createRadialGradient(size / 2, size, size * 0.08, size / 2, size, size * 1.15);
  mask.addColorStop(0, 'rgba(255,255,255,0.95)');
  mask.addColorStop(0.6, 'rgba(255,255,255,0.55)');
  mask.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = mask;
  ctx.fillRect(0, 0, size, size * 2);
  return canvasTex(c);
}

/** 星芒闪光贴图（结尾虫洞收束成亮点 / 开场切镜闪光） */
function makeStarFlashTexture(size = 512) {
  const { c, ctx } = makeCanvas(size, size);
  const cx = size / 2, cy = size / 2;
  ctx.clearRect(0, 0, size, size);
  ctx.globalCompositeOperation = 'lighter';
  const halo = ctx.createRadialGradient(cx, cy, 0, cx, cy, size * 0.42);
  halo.addColorStop(0, 'rgba(255,255,255,1)');
  halo.addColorStop(0.08, 'rgba(225,240,255,0.95)');
  halo.addColorStop(0.28, 'rgba(130,185,255,0.4)');
  halo.addColorStop(0.62, 'rgba(50,100,220,0.12)');
  halo.addColorStop(1, 'rgba(20,50,140,0)');
  ctx.fillStyle = halo;
  ctx.fillRect(0, 0, size, size);
  const rays = 14;
  for (let i = 0; i < rays; i++) {
    const ang = (i / rays) * TAU + (i % 2 ? 0.12 : 0);
    const len = size * (i % 2 ? 0.24 : (i % 4 === 0 ? 0.49 : 0.34));
    const w = i % 4 === 0 ? 3.6 : 1.6;
    const g = ctx.createLinearGradient(cx, cy, cx + Math.cos(ang) * len, cy + Math.sin(ang) * len);
    g.addColorStop(0, 'rgba(255,255,255,0.95)');
    g.addColorStop(0.35, 'rgba(200,225,255,0.5)');
    g.addColorStop(1, 'rgba(130,180,255,0)');
    ctx.strokeStyle = g;
    ctx.lineWidth = w;
    ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx + Math.cos(ang) * len, cy + Math.sin(ang) * len); ctx.stroke();
  }
  return canvasTex(c);
}

// ============================================================================
// 程序化彗星 + 星云模型
// ============================================================================
function buildComet(tex) {
  const root = new THREE.Group();
  root.name = 'ds9CometStage';

  // ---- 彗核：不规则冰岩（位移后的 Icosahedron，代码建模） ----
  const geo = new THREE.IcosahedronGeometry(1.15, 4);
  const pos = geo.attributes.position;
  const colors = new Float32Array(pos.count * 3);
  const cDark = [0.13, 0.18, 0.29], cMid = [0.32, 0.42, 0.57], cIce = [0.70, 0.82, 0.95];
  const v = new THREE.Vector3();
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i).normalize();
    const x = v.x, y = v.y, z = v.z;
    const lump = Math.sin(x * 3.1 + 0.7) * 0.9 + Math.sin(y * 5.3 - 1.2) * 0.6
      + Math.cos(z * 4.7 + x * 2.0) * 0.55 + Math.sin(x * 9.1 + y * 8.3 + z * 7.7) * 0.28
      + Math.sin(y * 14.3 - z * 11.7) * 0.14;
    const r = 1.15 + lump * 0.2 + 0.05 * Math.sin(x * 13 + y * 9.1 + z * 3.9);
    // 拉成轻微长条（彗核不是正球）
    const px = x * r * 1.12, py = y * r * 0.94, pz = z * r * 1.06;
    pos.setXYZ(i, px, py, pz);
    const t = clamp01(lump * 0.42 + 0.5);
    const ice = clamp01((lump - 0.35) * 0.9);
    const base = t < 0.5 ? cDark.map((c, k) => lerp(c, cMid[k], t * 2)) : cMid.map((c, k) => lerp(c, cIce[k], (t - 0.5) * 2));
    const col = base.map((c, k) => lerp(c, cIce[k], ice * 0.7));
    colors[i * 3] = col[0]; colors[i * 3 + 1] = col[1]; colors[i * 3 + 2] = col[2];
  }
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geo.computeVertexNormals();
  const rockMat = new THREE.MeshStandardMaterial({
    vertexColors: true, roughness: 0.86, metalness: 0.08,
    emissive: new THREE.Color(0x12284c), emissiveIntensity: 0.32, flatShading: false,
  });
  const nucleus = new THREE.Mesh(geo, rockMat);
  nucleus.name = 'cometNucleus';
  root.add(nucleus);

  // ---- 彗发：多层蓝色柔光 Sprite（始终朝向镜头） ----
  const comaInner = new THREE.Sprite(new THREE.SpriteMaterial({
    map: tex.comaHalo, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, opacity: 0.95,
  }));
  comaInner.scale.set(15, 15, 1);
  root.add(comaInner);
  const comaOuter = new THREE.Sprite(new THREE.SpriteMaterial({
    map: tex.coma, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, opacity: 0.42, color: 0x6f9dff,
  }));
  comaOuter.scale.set(30, 30, 1);
  root.add(comaOuter);

  // ---- 蓝色星云云团（穿越时从身边掠过的发光云气） ----
  const cloudDefs = [
    { p: [0, 0, -3], s: [26, 26], t: 'blue0', op: 0.88, rot: 0.3, spin: 0.05 },
    { p: [-9, 3, 1], s: [34, 34], t: 'blue1', op: 0.66, rot: 1.2, spin: -0.04 },
    { p: [12, -4, 3], s: [30, 30], t: 'blue2', op: 0.6, rot: 2.4, spin: 0.06 },
    { p: [-18, -2, -9], s: [48, 48], t: 'blue0', op: 0.44, rot: 4.1, spin: -0.03 },
    { p: [12, 8, -12], s: [52, 52], t: 'blue1', op: 0.38, rot: 5.2, spin: 0.04 },
    { p: [0, 0, -38], s: [86, 86], t: 'blue2', op: 0.34, rot: 0.8, spin: -0.025 },
    { p: [-44, 12, -36], s: [104, 104], t: 'blue0', op: 0.26, rot: 3.3, spin: 0.03 },
    { p: [48, -8, -32], s: [92, 92], t: 'blue1', op: 0.24, rot: 1.8, spin: -0.035 },
  ];
  const clouds = [];
  for (const def of cloudDefs) {
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({
      map: tex[def.t], transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      opacity: def.op, rotation: def.rot,
    }));
    sp.position.set(def.p[0], def.p[1], def.p[2]);
    sp.scale.set(def.s[0], def.s[1], 1);
    sp.renderOrder = 2;
    sp.userData.def = def;
    root.add(sp);
    clouds.push(sp);
  }
  // 远处紫红/暗紫星云（开场远景氛围）
  const purple = new THREE.Sprite(new THREE.SpriteMaterial({
    map: tex.purple, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, opacity: 0.42, rotation: 0.4,
  }));
  purple.position.set(55, 6, -130);
  purple.scale.set(230, 170, 1);
  purple.renderOrder = 1;
  root.add(purple);

  // ---- 彗尾：朝背向太阳方向（-Z 略偏）流动的粒子流 ----
  const tailDir = vnorm([-0.22, 0.16, -1]);
  const tailSide = vnorm(vcross(tailDir, [0, 1, 0]));
  const tailUp = vnorm(vcross(tailDir, tailSide));
  const TAIL_N = 260;
  const tailGeo = new THREE.BufferGeometry();
  const tailPos = new Float32Array(TAIL_N * 3);
  const tailCol = new Float32Array(TAIL_N * 3);
  const tailSeed = [];
  for (let i = 0; i < TAIL_N; i++) {
    tailSeed.push({ u: Math.random(), ang: Math.random() * TAU, rad: 0.25 + Math.random() * Math.random() * 1.0, sp: 0.35 + Math.random() * 0.45, bright: 0.5 + Math.random() * 0.5 });
  }
  tailGeo.setAttribute('position', new THREE.BufferAttribute(tailPos, 3));
  tailGeo.setAttribute('color', new THREE.BufferAttribute(tailCol, 3));
  const tailMat = new THREE.PointsMaterial({
    size: 1.15, map: tex.dot, vertexColors: true, transparent: true, depthWrite: false,
    blending: THREE.AdditiveBlending, opacity: 0.95, sizeAttenuation: true,
  });
  const tail = new THREE.Points(tailGeo, tailMat);
  tail.frustumCulled = false;
  tail.renderOrder = 4;
  root.add(tail);
  const updateTail = (t) => {
    const all = Math.floor(t * 6);
    for (let i = 0; i < TAIL_N; i++) {
      const sd = tailSeed[i];
      const u = ((sd.u + t * 0.1 * sd.sp + all * 0.001) % 1 + 1) % 1;
      const dist = 1.3 + u * 33;
      const spread = (0.3 + u * 5.8) * sd.rad;
      const cx = Math.cos(sd.ang + t * 0.12 * (0.5 + sd.sp)) * spread;
      const cy = Math.sin(sd.ang + t * 0.12 * (0.5 + sd.sp)) * spread;
      tailPos[i * 3] = tailDir[0] * dist + tailSide[0] * cx + tailUp[0] * cy;
      tailPos[i * 3 + 1] = tailDir[1] * dist + tailSide[1] * cx + tailUp[1] * cy;
      tailPos[i * 3 + 2] = tailDir[2] * dist + tailSide[2] * cx + tailUp[2] * cy;
      const fade = (1 - u) * (1 - u) * sd.bright;
      tailCol[i * 3] = 0.45 * fade; tailCol[i * 3 + 1] = 0.7 * fade; tailCol[i * 3 + 2] = 1.0 * fade;
    }
    tailGeo.attributes.position.needsUpdate = true;
    tailGeo.attributes.color.needsUpdate = true;
  };

  // ---- 伴随彗核的碎冰块 ----
  const chunks = [];
  for (let i = 0; i < 14; i++) {
    const r = 0.1 + Math.random() * 0.16;
    const m = new THREE.Mesh(new THREE.IcosahedronGeometry(r, 0), new THREE.MeshStandardMaterial({
      color: 0xb8d6f5, roughness: 0.55, metalness: 0.1, emissive: 0x1d427c, emissiveIntensity: 0.6, flatShading: true,
    }));
    m.userData = {
      rad: 2.1 + Math.random() * 2.6, ang: Math.random() * TAU, speed: 0.25 + Math.random() * 0.5,
      y: (Math.random() - 0.5) * 2.2, tilt: Math.random() * 0.8 - 0.4,
    };
    root.add(m);
    chunks.push(m);
  }

  return { root, nucleus, comaInner, comaOuter, clouds, purple, tail, updateTail, chunks };
}

function updateComet(S0, t, cam) {
  const c = S0.comet;
  // 彗核缓慢翻滚
  c.nucleus.rotation.set(t * 0.11, t * 0.23, t * 0.07);
  c.nucleus.position.set(Math.sin(t * 0.4) * 0.15, Math.cos(t * 0.33) * 0.12, 0);
  const cloudFade = 1 - clamp01((t - 18.4) / 2.1);
  const boost = 1 + 0.28 * windowAlpha(t, 9.8, 16.2, 0.5, 0.7);
  // 云团：缓慢自转 + 轻微漂移 + 整体淡出
  for (const sp of c.clouds) {
    const def = sp.userData.def;
    sp.material.rotation = def.rot + t * def.spin;
    sp.position.x = def.p[0] + Math.sin(t * 0.17 + def.rot) * 1.5;
    sp.position.y = def.p[1] + Math.cos(t * 0.13 + def.rot * 2) * 1.2;
    sp.material.opacity = def.op * cloudFade * boost;
  }
  c.purple.material.opacity = 0.42 * cloudFade * (1 - clamp01((t - 15.5) / 3.0));
  c.comaInner.material.opacity = 0.95 * cloudFade * boost;
  c.comaOuter.material.opacity = 0.26 * cloudFade * boost;
  c.tail.material.opacity = 0.92 * cloudFade;
  c.root.visible = t < 21.6 && cloudFade > 0.001 || (t < 1.0);
  // 碎冰绕核公转
  for (const m of c.chunks) {
    const u = m.userData;
    const a = u.ang + t * u.speed;
    m.position.set(Math.cos(a) * u.rad, u.y + Math.sin(a * 1.3) * 0.35, Math.sin(a) * u.rad * 0.75);
    m.rotation.set(t * 0.8 + u.ang, t * 0.6, t * 0.5);
    m.visible = cloudFade > 0.05;
  }
  c.updateTail(t);

  // 高速穿越拉丝层（挂在摄影机朝向的 skyRig 上，始终位于画面中心）
  const streak = S0.streakSprite;
  const u = windowAlpha(t, 9.7, 16.1, 0.45, 0.6);
  streak.material.opacity = u * 0.9;
  streak.visible = u > 0.001;
  if (streak.visible) {
    const fwd = vnorm(vsub(cam.look, cam.pos));
    streak.position.set(fwd[0] * 48, fwd[1] * 48, fwd[2] * 48);
    const sc = 2 * 48 * Math.tan((cam.fov * Math.PI / 180) / 2) * 1.25;
    streak.scale.set(sc, sc, 1);
    streak.material.rotation = t * 0.42;
  }
}

// ============================================================================
// 虫洞 + 穿梭机
// ============================================================================
function buildWormhole(tex) {
  const root = new THREE.Group();
  root.name = 'ds9Wormhole';
  root.position.set(WORM_POS[0], WORM_POS[1], WORM_POS[2]);

  const swirl = new THREE.Sprite(new THREE.SpriteMaterial({
    map: tex.worm, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, opacity: 0, color: 0xffffff,
  }));
  swirl.center.set(0.5, 0.5);
  swirl.renderOrder = 12;
  root.add(swirl);

  const glow = new THREE.Sprite(new THREE.SpriteMaterial({
    map: tex.coma, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, opacity: 0, color: 0x6fa2ff,
  }));
  glow.renderOrder = 11;
  root.add(glow);

  const pillar = new THREE.Sprite(new THREE.SpriteMaterial({
    map: tex.pillar, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, opacity: 0, color: 0xcfe4ff,
  }));
  pillar.position.set(0, 1250, 0);
  pillar.renderOrder = 10;
  root.add(pillar);

  const flash = new THREE.Sprite(new THREE.SpriteMaterial({
    map: tex.starFlash, transparent: true, depthWrite: false, depthTest: false, blending: THREE.AdditiveBlending, opacity: 0,
  }));
  flash.renderOrder = 30;
  root.add(flash);

  root.visible = false;
  return { root, swirl, glow, pillar, flash };
}

function updateWormhole(S0, t) {
  const w = S0.worm;
  const collapseStart = 106.65;
  const visible = t >= 102.55 && t < collapseStart + 1.06;
  w.root.visible = visible;
  if (!visible) {
    // 星光闪点单独留在世界坐标（虫洞本体收缩后由闪光接管）
    w.flash.material.opacity = 0;
    return;
  }
  const open = easeOutCubic(clamp01((t - 102.6) / 1.25));
  let scale = 0.02 + 0.98 * open;
  scale *= 1 + 0.035 * clamp01((t - 104.0) / 2.6);
  let opacity = clamp01((t - 102.55) / 0.4);
  if (t > collapseStart) {
    const u = clamp01((t - collapseStart) / 0.62);
    const col = 1 - easeInCubic(u);
    scale *= Math.max(0.04, col);
    opacity *= col;
  }
  // 漩涡：横向偏宽（原片中虫洞是略扁的椭圆漩涡），自转缓慢加速
  const spin = (t - 102.6) * (0.12 + 0.16 * clamp01((t - 102.6) / 1.6));
  w.swirl.material.rotation = -0.35 + spin;
  w.swirl.scale.set(3700 * scale, 2750 * scale, 1);
  w.swirl.material.opacity = opacity;
  w.glow.scale.set(4300 * scale, 3600 * scale, 1);
  w.glow.material.opacity = opacity * 0.42;
  w.pillar.scale.set(1050 * scale, 3200 * scale, 1);
  w.pillar.material.opacity = opacity * (0.34 + 0.12 * Math.sin(t * 2.1));
  w.pillar.material.rotation = Math.sin(t * 0.6) * 0.06;

  // 收束后的星芒闪点
  const fu = clamp01((t - (collapseStart + 0.32)) / 0.68);
  const fA = t >= collapseStart + 0.32 && t <= collapseStart + 1.0
    ? Math.sin(Math.PI * fu) : 0;
  w.flash.scale.set(2600 * Math.sin(Math.PI * clamp01(fu * 0.9 + 0.05)), 2600 * Math.sin(Math.PI * clamp01(fu * 0.9 + 0.05)), 1);
  w.flash.material.opacity = fA;
}

// ============================================================================
// DS9 模型材质调校
// ============================================================================
function tuneStationMaterials(group) {
  group.traverse((o) => {
    if (!o.isMesh) return;
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of mats) {
      if (!m) continue;
      const nm = `${m.name || ''} ${o.name || ''}`;
      const isLight = /window|lamp|self_illum|light|glow|yellow|ops/i.test(nm);
      const isRing = /ring/i.test(nm);
      if (m.isMeshStandardMaterial) {
        // 站点兜底已把每张贴图都设成自发光贴图；这里把「窗灯」调亮、把「壳体」压暗，形成原片的暗金属+亮窗效果
        m.emissive = new THREE.Color(0xffffff);
        if (m.map) m.emissiveMap = m.map;
        // 环带贴图本身画着一圈窗灯，保留一点自发光让环带窗点可见
        m.emissiveIntensity = isLight ? 1.75 : (isRing ? 0.26 : 0.06);
        if (isLight) m.emissive = new THREE.Color(0xfff1dc);
        m.envMapIntensity = m.envMapIntensity != null ? Math.max(0.55, Math.min(1.15, m.envMapIntensity)) : 0.85;
        m.roughness = Math.max(0.32, Math.min(0.86, m.roughness ?? 0.55));
        m.needsUpdate = true;
      }
    }
  });
}

// ============================================================================
// 镜头脚本
// ============================================================================
const COMET_CAMS = [
  // 0-5.2s：黑场淡入，远景看到蓝色云团里的彗核，缓慢推近（彗星在画面中央偏左）
  { t0: 0.0, t1: 5.2, p0: [6, 0.5, 92], p1: [3, 1, 40], l0: [8, 0, 0], l1: [-1, 0, 0], f0: 36, f1: 38, r0: 0, r1: -4, e: (u) => u },
  // 5.2-9.6s：贴近云团、侧向掠过，云气拉成条状
  { t0: 5.2, t1: 9.6, p0: [3, 1, 40], p1: [17, 4, 17], l0: [-1, 0, 0], l1: [-14, -1, 0], f0: 38, f1: 50, r0: -4, r1: -14, e: easeInOut },
  // 9.6-10.0s：切到正对彗核的爆发视角
  { t0: 9.6, t1: 10.0, p0: [10, 4, 28], p1: [10, 4, 27], l0: [0, 0, 0], l1: [0, 0, 0], f0: 48, f1: 50, r0: 3, r1: 4, e: (u) => u },
  // 10-16s：高速穿越云气（广角 + 拉丝 + 滚转）
  { t0: 10.0, t1: 16.0, p0: [10, 4, 27], p1: [2, 2, 25], l0: [0, 0, 0], l1: [0, 0, 0], f0: 50, f1: 70, r0: 4, r1: -18, e: easeInOut },
  // 16-20s：切远景，彗星云团缩小、向画面左侧飘出
  { t0: 16.0, t1: 20.0, p0: [0, 2, 62], p1: [-4, 2, 58], l0: [0, 0, 0], l1: [40, 4, 0], f0: 40, f1: 40, r0: 0, r1: 0, e: easeInOut },
  // 20-22s：只剩星空
  { t0: 20.0, t1: 22.0, p0: [-4, 2, 58], p1: [-6, 2, 56], l0: [40, 4, 0], l1: [58, 5, 0], f0: 40, f1: 40, r0: 0, r1: 0, e: (u) => u },
];

function cometCam(t) {
  let seg = COMET_CAMS[COMET_CAMS.length - 1];
  for (const sg of COMET_CAMS) {
    if (t >= sg.t0 && t < sg.t1) { seg = sg; break; }
  }
  const u = seg.e(clamp01((t - seg.t0) / Math.max(1e-4, seg.t1 - seg.t0)));
  return {
    pos: vlerp(seg.p0, seg.p1, u),
    look: vlerp(seg.l0, seg.l1, u),
    fov: lerp(seg.f0, seg.f1, u),
    roll: lerp(seg.r0, seg.r1, u),
    up: [0, 1, 0],
  };
}

const sph = (dist, azDeg, elDeg, lookY = 0) => {
  const az = (azDeg * Math.PI) / 180, el = (elDeg * Math.PI) / 180;
  return [Math.cos(el) * Math.sin(az) * dist, lookY + Math.sin(el) * dist, Math.cos(el) * Math.cos(az) * dist];
};

const STATION_SHOTS = [
  // 38.0-48.5：俯视斜看站体上部（环形结构 + 上方弧形 pylons）
  { t0: 38.0, t1: 48.5, look: [0, 90, 0], fov: 38, d0: 1500, d1: 1230, az0: 34, az1: 57, el0: 31, el1: 24 },
  // 48.5-61.5：压低看下部核心/穹顶，底部红灯与环带
  { t0: 48.5, t1: 61.5, look: [0, -150, 0], fov: 41, d0: 1180, d1: 990, az0: 203, az1: 238, el0: -17, el1: -7 },
  // 61.5-74.0：贴近对接环外缘
  { t0: 61.5, t1: 74.0, look: [210, -70, 170], fov: 43, d0: 930, d1: 790, az0: 298, az1: 330, el0: -5, el1: 3 },
  // 74.0-86.0：pylon 与环的近景
  { t0: 74.0, t1: 86.0, look: [260, 20, 190], fov: 41, d0: 840, d1: 690, az0: 126, az1: 148, el0: 15, el1: 7 },
  // 86.0-100.0：中心穹顶 + 环带（Quark / Kira 字卡）
  { t0: 86.0, t1: 100.0, look: [0, -40, 0], fov: 40, d0: 1070, d1: 890, az0: 10, az1: 52, el0: 22, el1: 27 },
];

function stationCam(t) {
  // 1) 22-38：远景推进，DS9 从很小的一点慢慢放大；32-36 标题卡时空间站偏右下
  if (t < 38.0) {
    const s = t < 30 ? easeInOut(clamp01((t - 22) / 8)) : easeInOut(clamp01((t - 30) / 8));
    const dist = t < 30
      ? 82000 * Math.pow(24000 / 82000, easeInOut(clamp01((t - 22) / 8)))
      : 24000 * Math.pow(3600 / 24000, easeInOut(clamp01((t - 30) / 8)));
    const k = smooth(clamp01((t - 28.5) / 7.5));
    const look = vlerp([0, 0, 0], [-620, 560, 0], k);
    const pos = [lerp(120, 260, k), lerp(120, 300, k), dist];
    return { pos, look, fov: t < 30 ? 32 : lerp(32, 36, k), roll: 0, up: [0, 1, 0] };
  }
  // 2) 100-107.6：低位贴近对接环，看向环外远处（虫洞在画面中部打开，站体压在下/左前景）
  if (t >= 100.0) {
    const drift = clamp01((t - 100) / 13.5);
    const pos = vlerp([-1180, 200, 1280], [-860, 265, 1490], drift);
    const look = vlerp([-200, 150, -100], WORM_POS, smooth(clamp01((t - 99.8) / 1.7)));
    return { pos, look, fov: 46, roll: 0, up: [0, 1, 0] };
  }
  // 3) 38-100：分段机位，每段绕站体缓慢环绕+推近
  let shot = STATION_SHOTS[STATION_SHOTS.length - 1];
  for (const s of STATION_SHOTS) {
    if (t >= s.t0 && t < s.t1) { shot = s; break; }
  }
  const u = smooth(clamp01((t - shot.t0) / (shot.t1 - shot.t0)));
  const dist = lerp(shot.d0, shot.d1, u);
  const az = lerp(shot.az0, shot.az1, u);
  const el = lerp(shot.el0, shot.el1, u);
  const pos = sph(dist, az, el, shot.look[1]);
  return { pos, look: shot.look, fov: shot.fov, roll: 0, up: [0, 1, 0] };
}

// ============================================================================
// 叠层：标题卡 + 演职员字卡
// ============================================================================
function buildOverlay(api) {
  const root = api.overlay.custom('ds9');
  root.innerHTML = `
    <div class="ds9-flash"></div>
    <div class="ds9-title">
      <div class="st">STAR TREK</div>
      <div class="bar"></div>
      <div class="sub">DEEP SPACE</div>
    </div>
    <div class="ds9-credit" data-credit="based">
      <div class="small">Based upon STAR TREK</div>
      <div class="small">Created by</div>
      <div class="actor">GENE RODDENBERRY</div>
    </div>
    <div class="ds9-credit" data-credit="avery">
      <div class="small">Starring</div>
      <div class="actor">AVERY BROOKS</div>
      <div class="small as">as</div>
      <div class="role">Commander Sisko</div>
    </div>
    <div class="ds9-credit" data-credit="rene">
      <div class="small">Also Starring</div>
      <div class="actor">RENE AUBERJONOIS</div>
      <div class="small as">as</div>
      <div class="role">Odo</div>
    </div>
    <div class="ds9-credit" data-credit="siddig">
      <div class="actor">SIDDIG EL FADIL</div>
      <div class="small as">as</div>
      <div class="role">Doctor Bashir</div>
    </div>
    <div class="ds9-credit" data-credit="terry">
      <div class="actor">TERRY FARRELL</div>
      <div class="small as">as</div>
      <div class="role">Lieutenant Dax</div>
    </div>
    <div class="ds9-credit" data-credit="cirroc">
      <div class="actor">CIRROC LOFTON</div>
      <div class="small as">as</div>
      <div class="role">Jake Sisko</div>
    </div>
    <div class="ds9-credit" data-credit="colm">
      <div class="actor">COLM MEANEY</div>
      <div class="small as">as</div>
      <div class="role">Chief O'Brien</div>
    </div>
    <div class="ds9-credit" data-credit="armin">
      <div class="actor">ARMIN SHIMERMAN</div>
      <div class="small as">as</div>
      <div class="role">Quark</div>
    </div>
    <div class="ds9-credit" data-credit="nana">
      <div class="actor">NANA VISITOR</div>
      <div class="small as">as</div>
      <div class="role">Major Kira</div>
    </div>
    <div class="ds9-credit" data-credit="created">
      <div class="small">Created By</div>
      <div class="duo">
        <div class="name">RICK<br>BERMAN</div>
        <div class="amp">&amp;</div>
        <div class="name">MICHAEL<br>PILLER</div>
      </div>
    </div>`;
  const titleEl = root.querySelector('.ds9-title');
  const flashEl = root.querySelector('.ds9-flash');
  const credits = {};
  root.querySelectorAll('.ds9-credit').forEach((el) => { credits[el.dataset.credit] = el; });
  return { root, titleEl, flashEl, credits };
}

const CREDIT_WINDOWS = {
  based: [41.4, 45.9],
  avery: [49.5, 54.6],
  rene: [55.0, 60.0],
  siddig: [61.7, 66.6],
  terry: [67.7, 72.9],
  cirroc: [74.0, 78.2],
  colm: [80.6, 83.7],
  armin: [88.4, 93.0],
  nana: [93.8, 98.0],
  created: [108.0, 112.7],
};

function updateOverlay(S0, api, t) {
  const ov = S0.ov;
  if (!ov) return;
  // 黑场淡入 / 结尾压黑（压在 3D 画面上、字卡下面；字卡自身再单独淡出）
  let fade = 0;
  if (t < 1.25) fade = 1 - clamp01((t - 0.55) / 0.7);
  if (t >= 108.2) fade = Math.max(fade, clamp01((t - 108.2) / 1.65));
  if (t >= 112.5) fade = 1;
  api.overlay.fade(fade, 0);

  // 标题卡 STAR TREK / DEEP SPACE
  const titleA = windowAlpha(t, 31.1, 36.9, 0.75, 0.65);
  ov.titleEl.style.opacity = String(titleA);

  // 演职员字卡
  for (const key of Object.keys(ov.credits)) {
    const w = CREDIT_WINDOWS[key];
    const a = windowAlpha(t, w[0], w[1], 0.55, 0.55);
    ov.credits[key].style.opacity = String(a);
  }

  // 镜头切换/虫洞收束的全屏白闪
  let flash = 0;
  if (t > 9.55 && t < 10.1) flash = Math.max(flash, Math.sin(Math.PI * clamp01((t - 9.55) / 0.55)) * 0.28);
  if (t > 16.0 && t < 16.25) flash = Math.max(flash, Math.sin(Math.PI * clamp01((t - 16.0) / 0.25)) * 0.25);
  if (t > 106.95 && t < 107.55) {
    const u = clamp01((t - 106.95) / 0.6);
    flash = Math.max(flash, Math.sin(Math.PI * u) * 0.5);
  }
  ov.flashEl.style.opacity = String(flash);
}

// ============================================================================
// 模型加载辅助
// ============================================================================
async function loadStageShip(classId, mutateDef = null) {
  const raw = await fetch(`app://bundle/ships/${encodeURIComponent(classId)}/ship.json`).then((r) => r.json());
  const def = normalizeShipDef({ ...raw, id: raw.id || classId, classId: raw.classId || classId });
  def.id = def.id || classId;
  def.classId = def.classId || classId;
  if (mutateDef) mutateDef(def);
  const url = resolveShipModelUrl(def);
  // loadShip 会改写全局 CONFIG.ship（缩放/包围盒等）；影片加载期间暂存并恢复，避免影响玩家舰船
  const saved = { ...CONFIG.ship };
  try {
    const res = await loadShip(url, null, def, { debug: false, attachments: false });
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

function buildRunaboutGlow(rbGroup, tex) {
  const glows = [];
  for (const sx of [-1, 1]) {
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({
      map: tex.dot, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, color: 0x4f9bff, opacity: 0.95,
    }));
    // 船头 +Z；引擎在尾部 -Z，两侧短舱
    sp.position.set(sx * 3.7, 1.5, -7.3);
    sp.scale.set(5.2, 5.2, 1);
    sp.renderOrder = 15;
    rbGroup.add(sp);
    glows.push(sp);
  }
  const halo = new THREE.Sprite(new THREE.SpriteMaterial({
    map: tex.coma, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, color: 0x4f8fff, opacity: 0.35,
  }));
  halo.position.set(0, 1.2, -8.4);
  halo.scale.set(13, 9, 1);
  halo.renderOrder = 14;
  rbGroup.add(halo);
  glows.push(halo);
  return glows;
}

// ============================================================================
// 影片脚本
// ============================================================================
export default {
  id: 'ds9-intro',
  title: '游戏开场 · 深空九号',
  description: '完整复刻《星际迷航：深空九号》片头：蓝色彗星/星云穿越 → DS9 推进与 STAR TREK / DEEP SPACE 标题卡 → 空间站环绕与演职员字卡 → 虫洞展开、穿梭机飞入 → Created By。',
  duration: DURATION,
  fadeIn: true,
  letterbox: false,
  uiVisible: false,

  async setup(api) {
    const scene = api.scene;
    if (!scene) {
      console.warn('[ds9-intro] 缺少 scene 钩子，无法搭建开场舞台');
      return;
    }
    const B = api.env?.relBase ?? api.body(null);
    const anchorKey = B?.key ?? null;

    const st = {
      cancel: false,
      anchorKey,
      audio: null,
      audioPaused: false,
      stage: null,
      skyRig: null,
      cometRoot: null,
      stationRoot: null,
      comet: null,
      worm: null,
      runabout: null,
      runaboutGlows: [],
      streakSprite: null,
      ov: null,
      stars: null,
      texs: {},
      lastT: -1,
    };
    S = st;

    // ---------------- 程序化贴图 ----------------
    const texs = st.texs;
    texs.blue0 = makeCloudTexture(1.7, [[6, 16, 72], [20, 58, 165], [62, 122, 235], [168, 208, 255]], 256, 1.5, 1.0);
    texs.blue1 = makeCloudTexture(4.3, [[8, 20, 78], [24, 70, 180], [70, 138, 248], [190, 224, 255]], 256, 1.4, 1.2);
    texs.blue2 = makeCloudTexture(8.1, [[5, 14, 60], [18, 52, 150], [54, 110, 225], [140, 190, 255]], 256, 1.55, 0.9);
    texs.purple = makeCloudTexture(11.6, [[14, 6, 30], [48, 18, 82], [102, 48, 132], [170, 122, 190]], 256, 1.15, 1.1);
    texs.coma = makeGlowTexture([240, 249, 255], [140, 195, 255], [24, 62, 160], 256);
    texs.comaHalo = makeComaHaloTexture(256);
    texs.dot = makeSoftDotTexture(64);
    texs.streak = makeRadialStreakTexture(512);
    texs.worm = makeWormholeTexture(768);
    texs.pillar = makePillarTexture(256);
    texs.starFlash = makeStarFlashTexture(512);

    // ---------------- 舞台根节点 ----------------
    const stage = new THREE.Group();
    stage.name = 'ds9IntroStage';
    st.stage = stage;
    scene.add(stage);
    // 影片里不需要显示停在主世界里的玩家舰（退出时 finishCinematic 会恢复显示）
    try { api.ship?.setVisible?.(false); } catch { /* 忽略 */ }

    const skyRig = new THREE.Group();
    skyRig.name = 'ds9SkyRig';
    stage.add(skyRig);
    st.skyRig = skyRig;

    // 自制密集星空（挂在 skyRig 上=永远以镜头为中心，depthTest 关闭作为最底层背景）
    {
      const N = 2600;
      const positions = new Float32Array(N * 3);
      const colors = new Float32Array(N * 3);
      let seed = 1234567;
      const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
      for (let i = 0; i < N; i++) {
        const u = rnd() * 2 - 1;
        const th = rnd() * TAU;
        const s = Math.sqrt(1 - u * u);
        const R = 12000;
        positions[i * 3] = Math.cos(th) * s * R;
        positions[i * 3 + 1] = u * R;
        positions[i * 3 + 2] = Math.sin(th) * s * R;
        const b = 0.35 + Math.pow(rnd(), 2.2) * 0.65;
        const tint = rnd();
        colors[i * 3] = b * (tint > 0.82 ? 1.0 : (tint > 0.55 ? 0.88 : 0.94));
        colors[i * 3 + 1] = b * (tint > 0.82 ? 0.9 : 0.94);
        colors[i * 3 + 2] = b * (tint > 0.5 ? 1.0 : 0.82);
      }
      const sg = new THREE.BufferGeometry();
      sg.setAttribute('position', new THREE.BufferAttribute(positions, 3));
      sg.setAttribute('color', new THREE.BufferAttribute(colors, 3));
      const sm = new THREE.PointsMaterial({
        size: 1.35, sizeAttenuation: false, vertexColors: true, transparent: true, opacity: 0.95,
        depthTest: true, depthWrite: false, blending: THREE.AdditiveBlending,
      });
      const stars = new THREE.Points(sg, sm);
      stars.frustumCulled = false;
      stars.renderOrder = -200;
      skyRig.add(stars);
      st.stars = stars;
    }

    // 舞台补光（只影响舞台子物体；主场景方向光仍然在）
    {
      const hemi = new THREE.HemisphereLight(0x9db6ff, 0x0a0a12, 0.55);
      stage.add(hemi);
      const key = new THREE.DirectionalLight(0xfff0dc, 2.25);
      key.position.set(0.55, 0.95, 0.65);
      // 平行光的 target 也要挂进舞台：否则舞台整体随相机平移时，光会一直指向世界原点、方向乱变
      key.target.position.set(0, 0, 0);
      stage.add(key.target);
      stage.add(key);
      const rim = new THREE.DirectionalLight(0x4d7eff, 1.15);
      rim.position.set(-0.65, -0.25, -0.85);
      rim.target.position.set(0, 0, 0);
      stage.add(rim.target);
      stage.add(rim);
    }

    // ---------------- 彗星舞台 ----------------
    const comet = buildComet(texs);
    st.comet = comet;
    st.cometRoot = comet.root;
    stage.add(comet.root);

    // 高速穿越拉丝层（skyRig 子节点，每帧按相机朝向摆到视线正中）
    const streakSprite = new THREE.Sprite(new THREE.SpriteMaterial({
      map: texs.streak, transparent: true, depthWrite: false, depthTest: false,
      blending: THREE.AdditiveBlending, opacity: 0, color: 0xbfdcff,
    }));
    streakSprite.renderOrder = 8;
    streakSprite.visible = false;
    skyRig.add(streakSprite);
    st.streakSprite = streakSprite;

    // ---------------- 空间站舞台 ----------------
    const stationRoot = new THREE.Group();
    stationRoot.name = 'ds9StationStage';
    stationRoot.visible = false;
    stage.add(stationRoot);
    st.stationRoot = stationRoot;

    const worm = buildWormhole(texs);
    st.worm = worm;
    stationRoot.add(worm.root);

    const runabout = new THREE.Group();
    runabout.name = 'ds9Runabout';
    runabout.visible = false;
    stationRoot.add(runabout);
    st.runabout = runabout;

    // ---------------- 叠层 DOM ----------------
    st.ov = buildOverlay(api);
    api.overlay.caption(false);

    // ---------------- 异步加载模型 ----------------
    let ds9Res = null, danubeRes = null;
    try {
      ds9Res = await loadStageShip('ds9', (def) => {
        // 让station材质先按 0.55 基准生成自发光贴图，随后 tuneStationMaterials 再细分窗灯/壳体
        def.lighting = { emissiveScale: 1.0, envIntensity: 1.0 };
      });
    } catch (e) {
      console.error('[ds9-intro] load DS9 failed:', e);
    }
    if (st.cancel) { if (ds9Res?.group) disposeObject(ds9Res.group); cleanupStage(st); return; }
    try {
      danubeRes = await loadStageShip('danube');
    } catch (e) {
      console.warn('[ds9-intro] load Danube failed:', e);
    }
    if (st.cancel) {
      if (ds9Res?.group) disposeObject(ds9Res.group);
      if (danubeRes?.group) disposeObject(danubeRes.group);
      cleanupStage(st);
      return;
    }

    if (ds9Res?.group) {
      tuneStationMaterials(ds9Res.group);
      ds9Res.group.name = 'ds9Model';
      stationRoot.add(ds9Res.group);
      console.log('DS9_INTRO_MODEL_OK size=' + JSON.stringify(ds9Res.metrics?.scaledSize ?? null));
    }
    if (danubeRes?.group) {
      danubeRes.group.name = 'danubeModel';
      // 模型是 16 m 长的 shuttle，影片里为了近景可见等比放大
      danubeRes.group.scale.setScalar(4.2);
      runabout.add(danubeRes.group);
      st.runaboutGlows = buildRunaboutGlow(danubeRes.group, texs);
    }

    // ---------------- 开场音轨（用户提供的片头修复视频原声） ----------------
    try {
      const a = new Audio('app://bundle/assets/audio/ds9-intro.m4a');
      a.preload = 'auto';
      a.volume = 0.92;
      st.audio = a;
    } catch (e) {
      console.warn('[ds9-intro] audio init failed:', e);
    }

    console.log('DS9_INTRO_READY scene=' + !!scene + ' anchor=' + anchorKey);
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
          S.audioDone = true;               // 音频自然播完，不再重拨
        } else if (!S.audioDone && !S.audioFailed && (S.lastKick == null || t - S.lastKick > 1.2 || t < S.lastKick)) {
          // 首次启动或浏览器还没开始播放：对齐时间后拨放（限频避免加载期间每帧重启）
          S.lastKick = t;
          try { a.currentTime = Math.max(0, t); a.play().catch(() => { /* 自动播放被拦时不阻塞画面 */ }); } catch { S.audioFailed = true; }
        }
      } else {
        if (Math.abs((a.currentTime || 0) - t) > 0.42) {
          try { a.currentTime = Math.max(0, Math.min(DURATION - 0.1, t)); } catch { /* 忽略 */ }
        }
      }
    }

    // ---- 镜头 ----
    const cam = t < 22 ? cometCam(t) : stationCam(t);
    const posAbs = vadd(STAGE_OFFSET, cam.pos);
    const lookAbs = vadd(STAGE_OFFSET, cam.look);
    api.camera.anchor({
      anchor: S.anchorKey,
      pos: posAbs,
      lookAt: lookAbs,
      up: cam.up ?? [0, 1, 0],
      fov: cam.fov,
      rollDeg: cam.roll || 0,
    });

    // 舞台相对相机摆放：相机在原点（渲染坐标），舞台根移到 -cam.pos
    S.stage.position.set(-cam.pos[0], -cam.pos[1], -cam.pos[2]);
    S.skyRig.position.set(cam.pos[0], cam.pos[1], cam.pos[2]);

    // ---- 场景显隐/动画 ----
    const cometOn = t < 22.0;
    S.cometRoot.visible = cometOn;
    S.stationRoot.visible = !cometOn;
    if (cometOn) updateComet(S, t, cam);
    else updateStationStage(S, t, cam);

    // ---- 叠层 ----
    updateOverlay(S, api, t);
  },

  reset(api) {
    if (!S) return;
    if (S.audio) {
      try { S.audio.currentTime = 0; S.audio.play().catch(() => {}); } catch { /* 忽略 */ }
      S.audioPaused = false;
      S.audioDone = false;
    }
    // 时间跳转后由 update 里的同步逻辑纠正
    S.lastT = -1;
  },

  teardown(api) {
    if (!S) return;
    S.cancel = true;
    const a = S.audio;
    if (a) {
      try { a.pause(); a.src = ''; } catch { /* 忽略 */ }
      S.audio = null;
    }
    cleanupStage();
  },
};

function cleanupStage(st = S) {
  if (!st) return;
  const stage = st.stage;
  if (stage) {
    try { stage.parent?.remove(stage); } catch { /* 忽略 */ }
    if (st.cometRoot) disposeObject(st.cometRoot);
    if (st.stationRoot) disposeObject(st.stationRoot);
    disposeObject(st.stars);
    disposeObject(st.streakSprite);
  }
  if (st.texs) {
    for (const k of Object.keys(st.texs)) {
      try { st.texs[k]?.dispose?.(); } catch { /* 忽略 */ }
    }
    st.texs = {};
  }
  st.stage = null;
  st.ov = null;
}

// ============================================================================
// 空间站段逐帧：虫洞 + 穿梭机 + 总闪
// ============================================================================
function updateStationStage(S0, t, cam) {
  // 虫洞只有在 102.55 秒后才显形（此前 root.visible=false）
  updateWormhole(S0, t);

  // 穿梭机：103.0-105.45 从右下前景飞向虫洞中心（蓝色引擎光）
  const rb = S0.runabout;
  const startT = 102.95, endT = 105.45;
  if (rb && rb.children.length && t >= startT && t <= endT) {
    const u = clamp01((t - startT) / (endT - startT));
    const su = easeInOut(u);
    const fwd = vnorm(vsub(cam.look, cam.pos));
    const right = vnorm(vcross(fwd, [0, 1, 0]));
    const up = vnorm(vcross(right, fwd));
    // 起点：镜头右下方近景；终点：虫洞中心
    const start = vadd(vadd(vadd(cam.pos, vscale(fwd, 270)), vscale(right, 245)), vscale(up, -105));
    const end = vadd(WORM_POS, [40, -30, 0]);
    let p = vlerp(start, end, su);
    p = vadd(p, vscale(up, Math.sin(Math.PI * u) * 26));
    rb.visible = u < 0.985;
    rb.position.set(p[0], p[1], p[2]);
    const travel = vsub(end, start);
    const dir = vnorm(travel);
    // 船头 +Z 对准飞行方向（带一点压坡度）
    const tmp = new THREE.Object3D();
    tmp.position.set(p[0], p[1], p[2]);
    tmp.lookAt(p[0] + dir[0], p[1] + dir[1], p[2] + dir[2]);
    rb.quaternion.copy(tmp.quaternion);
    rb.rotateZ(-0.28 - 0.25 * Math.sin(Math.PI * u));
    const sc = 1 - 0.55 * clamp01((u - 0.78) / 0.22);
    rb.scale.setScalar(sc);
    for (const g of S0.runaboutGlows) {
      g.material.opacity = (g === S0.runaboutGlows[S0.runaboutGlows.length - 1] ? 0.32 : 0.95) * (0.75 + 0.25 * Math.sin(t * 30));
    }
  } else if (rb) {
    rb.visible = false;
  }
}
