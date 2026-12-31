// 游戏开场 · 《星际迷航：深空九号》片头复刻（约 114 秒）
// 纯程序化影片：蓝色彗星从左侧飞来掠过镜头（彗星代码建模）→ 镜头原地扭向近景大 DS9（一镜到底）→ 多瑙河级穿梭机拉尾迹飞过 → 标题卡
// STAR TREK / DEEP SPACE（去掉原片 NINE）→ DS9 空间站多机位近景 + 演职员字卡
// → 环前景剪影 + 虫洞展开 + 穿梭机飞入 → Created By 字卡 → 淡出黑场。
// 影片舞台放在远离主天体（约 2e12 m）的独立坐标原点，使用导演的锚点相机把主场景隔开；
// 舞台根节点每帧移到 -相机本地坐标，等价于「相机固定在原点、舞台相对相机摆放」。
import * as THREE from 'three/webgpu';
import { CONFIG } from '../../../shared/config.js';
import { normalizeShipDef, resolveShipModelUrl } from '../../../shared/ship/shipConfig.js';
import { loadShip } from '../../ship/shipModel.js';
import { dockingPose } from '../../docking.js';
import { BajoranWormhole } from '../../effects/bajoranWormhole.js';

const TAU = Math.PI * 2;
const DURATION = 114;
// 锚点相对偏移：远到主世界所有行星/恒星都只剩亚像素点，不会出现在开场背景里
const STAGE_OFFSET = [1.5e12, 0.6e12, 1.2e12];
const WORM_POS = [2900, 950, -2400]; // 从 100s 起低位环前景机位看出去，虫洞在站体右上方开阔星空里展开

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

// 彗星飞行坐标系：+X = 飞行方向（彗核在前、彗尾拖在 -X）
// 航向选成掠过镜头后、DS9 正好在镜头右侧约 90°，转镜时是向右扭过去看到 DS9
const COMET_EX = vnorm([-0.95, 0.06, 0.25]);
const COMET_EZ = vnorm(vcross(COMET_EX, [0, 1, 0]));
const COMET_EY = vnorm(vcross(COMET_EZ, COMET_EX));
const COMET_SPEED = 3.4;              // 彗星沿飞行方向的位移速度（影片单位/秒）
const flightToWorld = (off) => vadd(vadd(vscale(COMET_EX, off[0]), vscale(COMET_EY, off[1])), vscale(COMET_EZ, off[2]));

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

/** 彗尾柔雾贴图：横向延伸，+U(右端) 最亮接彗核，向左渐淡，宽度向尾部展开（沿尾方向拉长的条纹噪声） */
function makeTailTexture(seed, stops, w = 512, h = 256) {
  const { c, ctx } = makeCanvas(w, h);
  const img = ctx.createImageData(w, h);
  const d = img.data;
  const col = (t) => {
    t = clamp01(t);
    const seg = t * (stops.length - 1);
    const i = Math.min(stops.length - 2, Math.floor(seg));
    const f = seg - i;
    const A = stops[i], B = stops[i + 1];
    return [lerp(A[0], B[0], f), lerp(A[1], B[1], f), lerp(A[2], B[2], f)];
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const u = x / (w - 1);                 // 0 = 尾端，1 = 彗核侧
      const v = (y / (h - 1)) * 2 - 1;
      const along = Math.pow(u, 1.32);
      // 头部略微收窄、向尾部展开成不规则扇形；加湍流让中心不再是笔直的一条亮线
      const spread = 0.21 + 0.72 * (1 - u);
      const streak = 0.38 + 0.85 * fbm2(u * 1.9 + seed, v * 4.8 + seed * 0.7, seed + 3, 4);
      const wisps = fbm2(u * 5.2 - seed, v * 9.5 + seed * 0.3, seed + 17, 4);
      const turb = fbm2(u * 2.6 + seed * 1.9, v * 4.2 - seed, seed + 41, 3);
      const radial = Math.exp(-Math.pow(Math.abs(v + (turb - 0.5) * 0.42) / spread, 2.0) * 1.55);
      const headCut = smooth(clamp01((1 - u) / 0.055));
      let a = along * radial * (0.16 + 0.95 * wisps) * streak * headCut * (0.55 + 0.8 * turb);
      a = clamp01(a * 1.15);
      const cc = col(clamp01(u * 0.88 + wisps * 0.22));
      const k = (y * w + x) * 4;
      d[k] = cc[0]; d[k + 1] = cc[1]; d[k + 2] = cc[2];
      d[k + 3] = Math.round(a * 255);
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvasTex(c);
}

// ============================================================================
// 程序化彗星（完整彗核 + 彗发 + 平滑彗尾）
// ============================================================================
function makeTailMeshGroup(texTail, len, wid, opacity, color) {
  const g = new THREE.Group();
  const geo = new THREE.PlaneGeometry(len, wid, 1, 1);
  geo.translate(-len / 2, 0, 0);       // 右端(彗核侧)钉在 x=0，尾部沿 -X 展开
  const mat = new THREE.MeshBasicMaterial({
    map: texTail, transparent: true, opacity, color: new THREE.Color(color),
    blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide,
  });
  const p1 = new THREE.Mesh(geo, mat);
  p1.renderOrder = 3;
  g.add(p1);
  const p2 = new THREE.Mesh(geo, mat.clone());
  p2.rotation.x = Math.PI / 2;         // 与第一片十字交叉：任何视角都能看到完整尾部
  p2.renderOrder = 3;
  g.add(p2);
  g.userData.mats = [mat, p2.material];
  g.userData.baseOpacity = opacity;
  return g;
}

function buildComet(tex) {
  const root = new THREE.Group();
  root.name = 'ds9CometStage';
  // 本地 +X = 飞行方向（彗核在前，彗尾沿 -X 拖出）
  root.quaternion.setFromUnitVectors(new THREE.Vector3(1, 0, 0), new THREE.Vector3(...COMET_EX));

  const spinGroup = new THREE.Group();
  root.add(spinGroup);

  // ---- 彗核：不规则冰岩（位移后的 Icosahedron，代码建模） ----
  const geo = new THREE.IcosahedronGeometry(1.15, 7);
  const pos = geo.attributes.position;
  const colors = new Float32Array(pos.count * 3);
  const cDark = [0.008, 0.012, 0.022], cMid = [0.032, 0.05, 0.085], cIce = [0.14, 0.19, 0.27];
  const v = new THREE.Vector3();
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i).normalize();
    const x = v.x, y = v.y, z = v.z;
    const lump = Math.sin(x * 3.1 + 0.7) * 0.9 + Math.sin(y * 5.3 - 1.2) * 0.6
      + Math.cos(z * 4.7 + x * 2.0) * 0.55 + Math.sin(x * 9.1 + y * 8.3 + z * 7.7) * 0.28
      + Math.sin(y * 14.3 - z * 11.7) * 0.14;
    const r = 1.15 + lump * 0.26 + 0.06 * Math.sin(x * 13 + y * 9.1 + z * 3.9);
    const px = x * r * 1.18, py = y * r * 0.88, pz = z * r * 1.04;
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
    vertexColors: true, roughness: 0.93, metalness: 0.02,
    emissive: new THREE.Color(0x050d1c), emissiveIntensity: 0.08, flatShading: false,
  });
  const nucleus = new THREE.Mesh(geo, rockMat);
  nucleus.name = 'cometNucleus';
  nucleus.scale.setScalar(3.35);        // 世界半径约 3.9（约 7.8 m 直径的冰岩核）
  spinGroup.add(nucleus);

  // 绕核碎冰（少量，点缀彗核）
  const chunks = [];
  for (let i = 0; i < 8; i++) {
    const r = 0.22 + Math.random() * 0.34;
    const m = new THREE.Mesh(new THREE.IcosahedronGeometry(r, 1), new THREE.MeshStandardMaterial({
      color: 0x2a3f5c, roughness: 0.9, metalness: 0.02, emissive: 0x08162c, emissiveIntensity: 0.12, flatShading: true,
    }));
    m.userData = {
      rad: 6.6 + Math.random() * 4.2, ang: Math.random() * TAU, speed: 0.18 + Math.random() * 0.25,
      y: (Math.random() - 0.5) * 4.0, tilt: Math.random() * 0.8 - 0.4,
    };
    spinGroup.add(m);
    chunks.push(m);
  }

  // ---- 彗发：贴着彗核的紧凑柔光（不再用大云团盖住岩核） ----
  const comaCore = new THREE.Sprite(new THREE.SpriteMaterial({
    map: tex.coma, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, opacity: 0.5, color: 0xcfe2ff,
  }));
  comaCore.scale.set(19, 19, 1);
  comaCore.renderOrder = 1;
  root.add(comaCore);
  const comaInner = new THREE.Sprite(new THREE.SpriteMaterial({
    map: tex.comaHalo, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, opacity: 0.72,
  }));
  comaInner.scale.set(27, 27, 1);
  comaInner.renderOrder = 1;
  root.add(comaInner);
  // 不规则彗发云气：多层半透明云团（偏向来路一侧），取代一个死板的圆形蓝色光晕
  const wisps = [];
  const wispDefs = [
    { t: 'blue0', p: [-2.5, 0.4, 0.2],  s: 27, op: 0.40, rot: 0.3 },
    { t: 'blue1', p: [-7.5, 2.4, 2.0],  s: 39, op: 0.30, rot: 1.4 },
    { t: 'blue2', p: [-12, -3.0, -2.4], s: 50, op: 0.22, rot: 2.2 },
    { t: 'blue0', p: [-5.0, -4.2, 3.2], s: 32, op: 0.26, rot: 3.0 },
    { t: 'blue1', p: [-15, 3.2, -2.6],  s: 56, op: 0.16, rot: 4.1 },
  ];
  for (const wd of wispDefs) {
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({
      map: tex[wd.t], transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      opacity: wd.op, color: 0x9fc4ff,
    }));
    sp.position.set(wd.p[0], wd.p[1], wd.p[2]);
    sp.scale.set(wd.s, wd.s, 1);
    sp.renderOrder = 1;
    root.add(sp);
    wisps.push({ sp, op: wd.op, rot: wd.rot });
  }

  // 彗发雾粒（围绕彗核的细碎冰尘）
  const MIST_N = 280;
  const mistPos = new Float32Array(MIST_N * 3);
  const mistCol = new Float32Array(MIST_N * 3);
  for (let i = 0; i < MIST_N; i++) {
    const u = Math.random() * 2 - 1, th = Math.random() * TAU, s = Math.sqrt(1 - u * u);
    const rr = 4.2 + Math.pow(Math.random(), 0.7) * 16;
    mistPos[i * 3] = Math.cos(th) * s * rr;
    mistPos[i * 3 + 1] = u * rr * 0.7;
    mistPos[i * 3 + 2] = Math.sin(th) * s * rr;
    const b = 0.35 + Math.random() * 0.5;
    mistCol[i * 3] = 0.55 * b; mistCol[i * 3 + 1] = 0.78 * b; mistCol[i * 3 + 2] = 1.0 * b;
  }
  const mistGeo = new THREE.BufferGeometry();
  mistGeo.setAttribute('position', new THREE.BufferAttribute(mistPos, 3));
  mistGeo.setAttribute('color', new THREE.BufferAttribute(mistCol, 3));
  const mist = new THREE.Points(mistGeo, new THREE.PointsMaterial({
    size: 1.45, map: tex.dot, vertexColors: true, transparent: true, depthWrite: false,
    blending: THREE.AdditiveBlending, opacity: 0.55, sizeAttenuation: true,
  }));
  mist.frustumCulled = false;
  mist.renderOrder = 2;
  root.add(mist);

  // ---- 彗尾：多层交叉柔雾（细蓝离子尾 + 宽白蓝尘埃尾 + 外层稀薄尘幕），不再是一条笔直光束 ----
  const ionTail = makeTailMeshGroup(tex.tailBlue, 225, 54, 0.52, 0x9cc4ff);
  ionTail.rotation.z = -0.065;
  root.add(ionTail);
  const dustTail = makeTailMeshGroup(tex.tailDust, 165, 98, 0.34, 0xc6dcff);
  dustTail.rotation.z = 0.11;
  root.add(dustTail);
  const veilTail = makeTailMeshGroup(tex.tailDust, 140, 156, 0.14, 0x7fa8e0);
  veilTail.rotation.set(Math.PI / 4, 0, 0.05);
  root.add(veilTail);

  // 彗尾流动粒子（沿 -X 不断向后流）
  const TAIL_N = 720;
  const tailGeo = new THREE.BufferGeometry();
  const tailPos = new Float32Array(TAIL_N * 3);
  const tailCol = new Float32Array(TAIL_N * 3);
  const tailSeed = [];
  for (let i = 0; i < TAIL_N; i++) {
    tailSeed.push({
      u: Math.random(), ang: Math.random() * TAU, rad: (0.25 + Math.random() * 0.75) * (0.4 + Math.random() * 0.6),
      sp: 0.6 + Math.random() * 0.8, bright: 0.5 + Math.random() * 0.5, lift: Math.random() - 0.5,
    });
  }
  tailGeo.setAttribute('position', new THREE.BufferAttribute(tailPos, 3));
  tailGeo.setAttribute('color', new THREE.BufferAttribute(tailCol, 3));
  const tailMat = new THREE.PointsMaterial({
    size: 1.15, map: tex.dot, vertexColors: true, transparent: true, depthWrite: false,
    blending: THREE.AdditiveBlending, opacity: 0.9, sizeAttenuation: true,
  });
  const tailPoints = new THREE.Points(tailGeo, tailMat);
  tailPoints.frustumCulled = false;
  tailPoints.renderOrder = 4;
  root.add(tailPoints);
  const updateTail = (t) => {
    for (let i = 0; i < TAIL_N; i++) {
      const sd = tailSeed[i];
      const u = ((sd.u + t * 0.105 * sd.sp) % 1 + 1) % 1;
      const dist = 5 + u * 218;
      const spread = (0.6 + u * 25) * sd.rad;
      const ang = sd.ang + t * 0.22 * (0.4 + sd.sp);
      tailPos[i * 3] = -dist;
      tailPos[i * 3 + 1] = Math.cos(ang) * spread * 0.62 + sd.lift * u * 7;
      tailPos[i * 3 + 2] = Math.sin(ang) * spread * 0.62;
      const fade = Math.pow(1 - u, 1.45) * sd.bright;
      const white = 0.22 * Math.pow(u, 2.2);
      tailCol[i * 3] = (0.48 * fade + white * fade);
      tailCol[i * 3 + 1] = (0.74 * fade + white * fade);
      tailCol[i * 3 + 2] = 1.0 * fade;
    }
    tailGeo.attributes.position.needsUpdate = true;
    tailGeo.attributes.color.needsUpdate = true;
  };

  return { root, spinGroup, nucleus, comaCore, comaInner, wisps, mist, ionTail, dustTail, veilTail, tailPoints, updateTail, chunks };
}

function updateComet(S0, t, cam) {
  const c = S0.comet;
  if (!c) return;
  // 彗星沿飞行方向连续飞跃（位置随时间推进，镜头相对彗星跟随）
  const cpos = vadd(COMET_BASE, vscale(COMET_EX, t * COMET_SPEED));
  c.root.position.set(cpos[0], cpos[1], cpos[2]);
  // 彗核缓慢翻滚
  c.spinGroup.rotation.x = t * 0.17;
  c.spinGroup.rotation.y = t * 0.11;
  c.spinGroup.rotation.z = t * 0.06;
  c.nucleus.rotation.set(t * 0.05, t * 0.09, 0);

  const pulse = 1 + 0.05 * Math.sin(t * 2.7);
  c.comaCore.material.opacity = 0.44 + 0.08 * Math.sin(t * 3.1);
  c.comaInner.material.opacity = 0.70 * pulse;
  for (let i = 0; i < c.wisps.length; i++) {
    const w = c.wisps[i];
    w.sp.material.opacity = w.op * (0.86 + 0.18 * Math.sin(t * (0.85 + i * 0.21) + i * 1.7));
    w.sp.material.rotation = w.rot + t * (0.028 + 0.012 * i);
  }
  c.mist.material.opacity = 0.46 + 0.07 * Math.sin(t * 1.9);
  const tailPulse = 0.92 + 0.08 * Math.sin(t * 3.4);
  for (const m of c.ionTail.userData.mats) m.opacity = c.ionTail.userData.baseOpacity * tailPulse;
  for (const m of c.dustTail.userData.mats) m.opacity = c.dustTail.userData.baseOpacity * (0.9 + 0.12 * Math.sin(t * 2.3 + 0.6));
  for (const m of c.veilTail.userData.mats) m.opacity = c.veilTail.userData.baseOpacity * (0.88 + 0.16 * Math.sin(t * 1.7 + 0.4));
  c.tailPoints.material.opacity = 0.82 + 0.1 * Math.sin(t * 3.8);

  for (const m of c.chunks) {
    const u = m.userData;
    const a = u.ang + t * u.speed;
    m.position.set(Math.cos(a) * u.rad, u.y + Math.sin(a * 1.3) * 0.7, Math.sin(a) * u.rad * 0.8);
    m.rotation.set(t * 0.7 + u.ang, t * 0.5, t * 0.4);
  }
  c.updateTail(t);

  // 只保留很轻的飞行拉丝感（不遮住彗星本体）
  const streak = S0.streakSprite;
  if (streak) {
    const u = windowAlpha(t, 7.6, 12.6, 0.9, 1.4) * 0.26;
    streak.material.opacity = u;
    streak.visible = u > 0.001;
    if (streak.visible) {
      const fwd = vnorm(vsub(cam.look, cam.pos));
      streak.position.set(fwd[0] * 48, fwd[1] * 48, fwd[2] * 48);
      const sc = 2 * 48 * Math.tan((cam.fov * Math.PI / 180) / 2) * 1.25;
      streak.scale.set(sc, sc, 1);
      streak.material.rotation = t * 0.28;
    }
  }
  // 远景星云背景轻微流动
  if (S0.nebulaBg) {
    // 星云只在彗星段存在；镜头转向 DS9 时淡出，深空段保持干净星空
    const na = 1 - smooth(clamp01((t - COMET_END) / 3.0));
    S0.nebulaBg.visible = na > 0.002;
    S0.nebulaBg.children.forEach((sp, i) => {
      const base = sp.userData.baseRot ?? 0;
      sp.material.rotation = base + t * (0.008 + i * 0.004);
      sp.material.opacity = (sp.userData.baseOp ?? 0) * na;
    });
  }
}

// ============================================================================
// 虫洞（直接复用游戏内 BajoranWormhole 特效）
// ============================================================================
const _wormMat = new THREE.Matrix4();
const _wormEye = new THREE.Vector3();
const _wormLook = new THREE.Vector3();
const _wormPos = new THREE.Vector3();
const _wormUp = new THREE.Vector3(0, 1, 0);
const _wormCamQ = new THREE.Quaternion();

function updateWormhole(S0, t, cam, dt) {
  const hole = S0.worm;
  if (!hole) return;
  // 洞面法线(+Z)始终朝向镜头：复用游戏同款虫洞盘面
  _wormEye.set(cam.pos[0], cam.pos[1], cam.pos[2]);
  _wormLook.set(cam.look[0], cam.look[1], cam.look[2]);
  _wormPos.set(WORM_POS[0], WORM_POS[1], WORM_POS[2]);
  _wormMat.lookAt(_wormEye, _wormPos, _wormUp);
  hole.group.quaternion.setFromRotationMatrix(_wormMat);
  // 亮核/星芒 billboard 需要的镜头四元数
  _wormMat.lookAt(_wormEye, _wormLook, _wormUp);
  _wormCamQ.setFromRotationMatrix(_wormMat);
  const fakeCam = { quaternion: _wormCamQ };

  const T0 = 102.35, TOPEN = 2.2, TC = 106.35, TCOL = 0.85;
  let open = 0, scale = 0.02, core = 0, flare = 0, spin = 1;
  if (t >= T0) {
    const u = clamp01((t - T0) / TOPEN);
    const eu = easeOutCubic(u);
    open = eu;
    scale = 0.02 + 0.98 * eu * (1 + 0.045 * smooth(clamp01((t - T0 - TOPEN) / 2.0)));
    core = clamp01((t - T0) / 0.85);
    spin = 1 + 2.4 * Math.exp(-(t - T0) * 1.25);
    if (t >= TC) {
      const v = clamp01((t - TC) / TCOL);
      const col = 1 - easeInCubic(v);
      open *= col;
      scale *= Math.max(0.03, col);
      core *= col;
      spin = 1 + 2.8 * Math.exp(-(t - TC) * 1.8);
      const fu = clamp01((t - (TC + 0.10)) / 1.05);
      if (t >= TC + 0.10) flare = Math.sin(Math.PI * fu) * 1.65;
      if (t >= TC + 1.15) { open = 0; scale = 0.02; core = 0; flare = 0; spin = 1; }
    }
  }
  // 直接写通道值：逐帧由时间 t 唯一决定，支持暂停 / 快进跳转
  hole.p.open = open; hole.p.scale = scale; hole.p.spin = spin; hole.p.core = core;
  hole.p.flare = flare; hole.p.tunnel = 0; hole.p.exit = 0; hole.p.dive = 0;
  hole.tgt.open = open; hole.tgt.scale = scale; hole.tgt.spin = spin; hole.tgt.core = core;
  hole.tgt.flare = flare; hole.tgt.tunnel = 0; hole.tgt.exit = 0; hole.tgt.dive = 0;
  hole.group.visible = true;           // 一直参与渲染（open=0 时输出为 0），提前编译管线避免 102s 卡顿
  if (t >= T0 - 0.5) hole.group.updateWorldMatrix(true, true);
  hole.update(dt > 0 ? dt : 0, fakeCam);
}

// ============================================================================
// 镜头脚本
// ============================================================================
// 彗星段（0~13s）：镜头在飞行坐标系里跟着彗核，从迎头接近 → 贴近掠过 → 目送它飞远。
// off/look 分量含义：x 沿飞行方向（前 +）/ y 上 / z 垂直航向的侧面
const COMET_END = 13.0;       // 彗星飞过镜头，镜头开始转身
const PAN_END = 17.2;         // 转镜完成（卡音乐 17s 的上升峰值）：DS9 已在远处画面里
const TRANSITION_FLASH_START = 36.30;  // 穿梭机擦过镜头后的青蓝闪屏（原片 36.45 已满屏青色）
const TRANSITION_FLASH_PEAK = 36.55;
const TRANSITION_FLASH_END = 37.10;
const CUT_T = 36.72;          // 闪屏中硬切到 DS9 巨大近景
const COMET_CAM_KEYS = [
  { t: 0.0,  off: [92, 26, 62],  look: [-15, 0, 0], fov: 34, roll: 0 },
  { t: 3.0,  off: [72, 24, 46],  look: [-5, 0, 0],  fov: 35, roll: -1.5 },
  { t: 6.0,  off: [46, 20, 30],  look: [0, 0, 0],   fov: 39, roll: -4 },
  { t: 8.6,  off: [22, 15, 16],  look: [0, 0, 0],   fov: 49, roll: -8 },
  { t: 10.0, off: [6, 14, 8],    look: [0, 0, 0],   fov: 60, roll: -6 },
  { t: 11.3, off: [-12, 18, 10], look: [6, 0, 0],   fov: 52, roll: -3 },
  { t: 13.0, off: [-38, 20, 16], look: [18, 0, 0],  fov: 44, roll: 0 },
];

function catmullSample(keys, t, field) {
  let i = 0;
  while (i < keys.length - 2 && t > keys[i + 1].t) i++;
  const k0 = keys[Math.max(0, i - 1)], k1 = keys[i], k2 = keys[i + 1], k3 = keys[Math.min(keys.length - 1, i + 2)];
  const span = Math.max(1e-4, k2.t - k1.t);
  const u = clamp01((t - k1.t) / span);
  const u2 = u * u, u3 = u2 * u;
  const comp = (a, b, c, d) => 0.5 * ((2 * b) + (-a + c) * u + (2 * a - 5 * b + 4 * c - d) * u2 + (-a + 3 * b - 3 * c + d) * u3);
  if (Array.isArray(k1[field])) {
    return k1[field].map((_, k) => comp(k0[field][k], k1[field][k], k2[field][k], k3[field][k]));
  }
  return comp(k0[field], k1[field], k2[field], k3[field]);
}

function cometCam(t) {
  const off = catmullSample(COMET_CAM_KEYS, t, 'off');
  const look = catmullSample(COMET_CAM_KEYS, t, 'look');
  const fov = catmullSample(COMET_CAM_KEYS, t, 'fov');
  const roll = catmullSample(COMET_CAM_KEYS, t, 'roll');
  const base = vadd(COMET_BASE, vscale(COMET_EX, t * COMET_SPEED));
  return {
    pos: vadd(base, flightToWorld(off)),
    look: vadd(base, flightToWorld(look)),
    fov, roll, up: [0, 1, 0],
  };
}

const sph = (dist, azDeg, elDeg, lookY = 0) => {
  const az = (azDeg * Math.PI) / 180, el = (elDeg * Math.PI) / 180;
  return [Math.cos(el) * Math.sin(az) * dist, lookY + Math.sin(el) * dist, Math.cos(el) * Math.cos(az) * dist];
};

// 转镜之后 DS9 段的连续轨道机位（13~CUT_T）：转镜刚看到 DS9 时就占画面约 1/3（宽约 35%、高约 42%），
// 然后在这一镜里一路缓慢放大到最大，最后青蓝闪屏硬切近景（对齐原片 36.5s）
const REVEAL_D_KEYS = [[13, 4200], [22, 3650], [31, 2900], [CUT_T, 1950]];
function revealDist(t) {
  const ks = REVEAL_D_KEYS;
  if (t <= ks[0][0]) return ks[0][1];
  for (let i = 0; i < ks.length - 1; i++) {
    const [t0, d0] = ks[i], [t1, d1] = ks[i + 1];
    if (t <= t1) {
      const u = clamp01((t - t0) / (t1 - t0));
      return d0 * Math.pow(d1 / d0, u);
    }
  }
  return ks[ks.length - 1][1];
}
function revealCam(t) {
  const dist = revealDist(t);
  const prog = smooth(clamp01((t - COMET_END) / (CUT_T - COMET_END - 5)));
  const az = lerp(16, 30, prog);                 // 缓慢小幅环绕（原片这一段几乎静止，只轻微漂移）
  const el = lerp(28, 36, prog);
  const pos = sph(dist, az, el, 0);
  const azr = (az * Math.PI) / 180;
  const right = [Math.cos(azr), 0, -Math.sin(azr)];
  const sh = dist * 0.075;                       // 站体压到中下方，给上面的片名让位
  const look = [-right[0] * sh * 0.25, sh, -right[2] * sh * 0.25];
  return { pos, look, fov: lerp(31, 35, prog), roll: 0, up: [0, 1, 0] };
}

// 13~17.6s：机位沿 revealCam 的轨道继续飘，视线从“目送彗星”平滑转到“看向远处 DS9”
function panCam(t) {
  const rv = revealCam(t);
  const cEnd = cometCam(COMET_END);
  const dirA = vnorm(vsub(cEnd.look, cEnd.pos));
  const dirB = vnorm(vsub(rv.look, rv.pos));
  const u = easeInOut(clamp01((t - COMET_END) / (PAN_END - COMET_END)));
  let dir = vlerp(dirA, dirB, u);
  if (vlen(dir) < 1e-4) dir = dirB; else dir = vnorm(dir);
  return {
    pos: rv.pos,
    look: vadd(rv.pos, vscale(dir, 1000)),
    fov: lerp(cEnd.fov, rv.fov, u),
    roll: 0, up: [0, 1, 0],
  };
}

const STATION_SHOTS = [
  // CUT_T-47.5：高机位俯视站体上部（环面 + 弧形 pylons + 对接的星云级/挑战号），幅度收小、转速放慢
  // 硬切进来就不是正面：斜侧上方约 52° 方位、24° 俯角，并且一进来就用线性速度立刻斜着环绕+下压（不缓入）
  { t0: CUT_T, t1: 47.5, look: [0, 30, 0], fov: 40, d0: 1320, d1: 1130, az0: 88, az1: 110, el0: 34, el1: 27, roll0: -15, roll1: -5, linear: true },
  // 47.5-60.0：中高机位绕到侧上方看核心与对接口一侧
  { t0: 47.5, t1: 60.0, look: [60, -10, 40], fov: 41, d0: 1260, d1: 1100, az0: 118, az1: 128, el0: 15, el1: 19 },
  // 60.0-72.5：绕外侧看对接环与停靠飞船
  { t0: 60.0, t1: 72.5, look: [0, 50, 0], fov: 43, d0: 1060, d1: 960, az0: 210, az1: 218, el0: 11, el1: 15 },
  // 72.5-85.5：pylon 与环的近景（略高于环面）
  { t0: 72.5, t1: 85.5, look: [160, 20, 120], fov: 41, d0: 960, d1: 840, az0: 305, az1: 315, el0: 19, el1: 15 },
  // 85.5-100.0：中心穹顶 + 环带（高机位缓慢下压，Quark / Kira 字卡）
  { t0: 85.5, t1: 100.0, look: [0, 40, 0], fov: 40, d0: 1180, d1: 1040, az0: 36, az1: 46, el0: 30, el1: 34 },
];

function stationCam(t) {
  // 1) 100-107.6：低位贴近对接环前景，虫洞在开放星空里展开
  if (t >= 100.0) {
    const drift = smooth(clamp01((t - 100) / 7.2));
    const pos = vlerp([-820, 260, 1280], [-680, 300, 1420], drift);
    const lookStart = [-260, 210, -80];
    const look = vlerp(lookStart, WORM_POS, smooth(clamp01((t - 99.9) / 1.7)));
    return { pos, look, fov: 46, roll: 0, up: [0, 1, 0] };
  }
  // 2) 38-100：分段机位，每段绕站体缓慢环绕+推近
  let shot = STATION_SHOTS[STATION_SHOTS.length - 1];
  for (const sh of STATION_SHOTS) {
    if (t >= sh.t0 && t < sh.t1) { shot = sh; break; }
  }
  const uRaw = clamp01((t - shot.t0) / (shot.t1 - shot.t0));
  const u = shot.linear ? uRaw : smooth(uRaw);
  const dist = lerp(shot.d0, shot.d1, u);
  const az = lerp(shot.az0, shot.az1, u);
  const el = lerp(shot.el0, shot.el1, u);
  const roll = lerp(shot.roll0 ?? 0, shot.roll1 ?? 0, u);
  const pos = sph(dist, az, el, shot.look[1]);
  return { pos, look: shot.look, fov: shot.fov, roll, up: [0, 1, 0] };
}

// 彗星段的舞台基点：让 13s 时彗星机位正好落在 DS9 远景观测轨道起点上，转镜时相机位置零跳变
const COMET_BASE = vsub(
  revealCam(COMET_END).pos,
  vadd(vscale(COMET_EX, COMET_END * COMET_SPEED), flightToWorld(catmullSample(COMET_CAM_KEYS, COMET_END, 'off'))),
);

function filmCam(t) {
  if (t < COMET_END) return cometCam(t);
  if (t < PAN_END) return panCam(t);
  if (t < CUT_T) return revealCam(t);
  return stationCam(t);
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

  // 标题卡 STAR TREK / DEEP SPACE（原片 32s 出现，36.5s 闪屏时消失）
  const titleA = windowAlpha(t, 31.8, 36.55, 0.7, 0.35);
  ov.titleEl.style.opacity = String(titleA);

  // 演职员字卡
  for (const key of Object.keys(ov.credits)) {
    const w = CREDIT_WINDOWS[key];
    const a = windowAlpha(t, w[0], w[1], 0.55, 0.55);
    ov.credits[key].style.opacity = String(a);
  }

  // 镜头切换/虫洞收束的全屏白闪；穿梭机擦过后是青蓝闪屏（对齐音乐 36.7-36.9 强峰）
  let flash = 0;
  let flashColor = '#e6f1ff';
  if (t > 9.55 && t < 10.1) flash = Math.max(flash, Math.sin(Math.PI * clamp01((t - 9.55) / 0.55)) * 0.28);
  if (t > 16.0 && t < 16.25) flash = Math.max(flash, Math.sin(Math.PI * clamp01((t - 16.0) / 0.25)) * 0.25);
  if (t > TRANSITION_FLASH_START && t < TRANSITION_FLASH_END) {
    const u = t <= TRANSITION_FLASH_PEAK
      ? (t - TRANSITION_FLASH_START) / (TRANSITION_FLASH_PEAK - TRANSITION_FLASH_START)
      : 1 - (t - TRANSITION_FLASH_PEAK) / (TRANSITION_FLASH_END - TRANSITION_FLASH_PEAK);
    flashColor = '#7fe7ff';
    flash = Math.max(flash, Math.pow(clamp01(u), 0.75) * 0.98);
  }
  if (t > 106.95 && t < 107.55) {
    const u = clamp01((t - 106.95) / 0.6);
    flash = Math.max(flash, Math.sin(Math.PI * u) * 0.5);
  }
  ov.flashEl.style.background = flashColor;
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
    res.def = def;
    return res;
  } finally {
    for (const k of Object.keys(CONFIG.ship)) { if (!(k in saved)) delete CONFIG.ship[k]; }
    Object.assign(CONFIG.ship, saved);
  }
}

// DS9 模型里 2-Windows 材质自带蓝色底（baseColor [0.71,0.71,1.0]），导致舷窗一半蓝一半白；
// 只把这一材质改成白色自发光（与其余白色窗灯一致），不动任何渲染管线/结构
function whitenDs9Windows(root) {
  root.traverse((o) => {
    const mats = Array.isArray(o.material) ? o.material : (o.material ? [o.material] : []);
    for (const m of mats) {
      if (!m || !/window/i.test(m.name || '')) continue;
      m.color?.setRGB(0.94, 0.95, 0.97);
      if (m.emissive) {
        m.emissive.setRGB(0.95, 0.96, 1.0);
        m.emissiveIntensity = 0.55;
      }
      if ('metalness' in m) m.metalness = 0;
      if ('roughness' in m) m.roughness = 0.7;
      m.needsUpdate = true;
    }
  });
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

function buildDefiantGlow(shipGroup, tex) {
  const glows = [];
  // 挑战号引擎尾灯：尾部两侧短舱 + 整体蓝色光晕
  for (const sx of [-1, 1]) {
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({
      map: tex.dot, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, color: 0x75b6ff, opacity: 0.95,
    }));
    sp.position.set(sx * 27, 4, -76);
    sp.scale.set(22, 22, 1);
    sp.renderOrder = 15;
    shipGroup.add(sp);
    glows.push(sp);
  }
  const halo = new THREE.Sprite(new THREE.SpriteMaterial({
    map: tex.coma, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, color: 0x5b98ff, opacity: 0.36,
  }));
  halo.position.set(0, 4, -84);
  halo.scale.set(84, 48, 1);
  halo.renderOrder = 14;
  shipGroup.add(halo);
  glows.push(halo);
  return glows;
}

// 按模型实际包围盒生成引擎光晕：多瑙河级这类小穿梭机也按自身尺寸缩放，不写死坐标
function buildBoxEngineGlow(shipGroup, tex) {
  const glows = [];
  const box = new THREE.Box3().setFromObject(shipGroup);
  const size = box.getSize(new THREE.Vector3());
  const ctr = box.getCenter(new THREE.Vector3());
  const L = Math.max(size.x, size.y, size.z, 1e-3);
  for (const sx of [-1, 1]) {
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({
      map: tex.dot, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, color: 0x8fc4ff, opacity: 0.95,
    }));
    sp.position.set(ctr.x + sx * size.x * 0.26, ctr.y, box.min.z + size.z * 0.12);
    const gs = L * 0.34;
    sp.scale.set(gs, gs, 1);
    sp.renderOrder = 15;
    shipGroup.add(sp);
    glows.push(sp);
  }
  const halo = new THREE.Sprite(new THREE.SpriteMaterial({
    map: tex.coma, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, color: 0x6fa8ff, opacity: 0.34,
  }));
  halo.position.set(ctr.x, ctr.y, box.min.z);
  halo.scale.set(L * 1.15, L * 0.62, 1);
  halo.renderOrder = 14;
  shipGroup.add(halo);
  glows.push(halo);
  return glows;
}

const _flyTmpObj = new THREE.Object3D();
const _flyAft = new THREE.Vector3();

// ============================================================================
// 影片脚本
// ============================================================================
export default {
  id: 'ds9-intro',
  title: '游戏开场 · 深空九号',
  description: '完整复刻《星际迷航：深空九号》片头：蓝色彗星掠过镜头 → 镜头原地扭向近景大 DS9（无星球背景，纯星空）、多瑙河级穿梭机拖尾飞入 → STAR TREK / DEEP SPACE 标题卡 → 空间站环绕（停靠星云级/挑战号）与演职员字卡 → 环前景虫洞展开、挑战号拉出拖尾飞入 → Created By。',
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
      nebulaBg: null,
      cometRoot: null,
      stationRoot: null,
      comet: null,
      worm: null,
      runabout: null,
      flyer: null,
      runaboutGlows: [],
      shuttle: null,
      shuttleRig: null,
      shuttleGlows: [],
      shuttleTrail: null,
      trail: null,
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
    texs.tailBlue = makeTailTexture(2.3, [[4, 14, 52], [18, 54, 140], [76, 146, 242], [208, 234, 255]]);
    texs.tailDust = makeTailTexture(6.4, [[14, 24, 52], [52, 82, 150], [142, 180, 232], [236, 246, 255]]);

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

    // 自制密集星空（挂在 skyRig 上=永远以镜头为中心，作为最底层背景）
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
        size: 2.1, map: texs.dot, sizeAttenuation: false, vertexColors: true, transparent: true, opacity: 0.85,
        depthTest: true, depthWrite: false, blending: THREE.AdditiveBlending,
      });
      const stars = new THREE.Points(sg, sm);
      stars.frustumCulled = false;
      stars.renderOrder = -200;
      skyRig.add(stars);
      st.stars = stars;
    }

    // 远景星云（彗星段用；挂在 skyRig 上=像无穷远处的星云，只随镜头转动）
    {
      const bg = new THREE.Group();
      bg.name = 'ds9NebulaBackdrop';
      const defs = [
        { t: 'purple', p: [-4300, -1300, -9800], s: [11200, 8200], op: 0.5, rot: 1.2 },
        { t: 'blue0',  p: [5600, 2400, -9200],  s: [9800, 7400], op: 0.32, rot: 0.5 },
        { t: 'blue2',  p: [7000, -2300, -7600], s: [8200, 6400], op: 0.25, rot: 2.1 },
      ];
      for (const d of defs) {
        const sp = new THREE.Sprite(new THREE.SpriteMaterial({
          map: texs[d.t], transparent: true, depthWrite: false, depthTest: true,
          blending: THREE.AdditiveBlending, opacity: d.op, rotation: d.rot,
        }));
        sp.position.set(d.p[0], d.p[1], d.p[2]);
        sp.scale.set(d.s[0], d.s[1], 1);
        sp.renderOrder = -150;
        sp.userData.baseRot = d.rot;
        sp.userData.baseOp = d.op;
        bg.add(sp);
      }
      skyRig.add(bg);
      st.nebulaBg = bg;
    }

    // 舞台补光（只影响舞台子物体；主场景方向光仍然在）
    {
      const hemi = new THREE.HemisphereLight(0xe2e8f2, 0x121216, 0.52);   // 中性补光，不给船体染蓝
      stage.add(hemi);
      const key = new THREE.DirectionalLight(0xfff0dc, 2.1);
      key.position.set(0.55, 0.95, 0.65);
      // 平行光的 target 也要挂进舞台：否则舞台整体随相机平移时，光会一直指向世界原点、方向乱变
      key.target.position.set(0, 0, 0);
      stage.add(key.target);
      stage.add(key);
      const rim = new THREE.DirectionalLight(0xdfe5ef, 0.55);             // 原蓝色轮廓光（0x4d7eff）会让船体一段发蓝，改中性白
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

    // 高速飞行拉丝层（skyRig 子节点，每帧按相机朝向摆到视线正中；透明度很低，不遮彗星）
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

    // 游戏同款巴久兰虫洞特效（BajoranWormhole）：直接挂舞台，提前参与渲染以预编译管线
    const hole = new BajoranWormhole({
      radius: 620,
      tunnelRadius: 620 * 1.35,
      tunnelLength: 40e3,
      layers: 5,
      scrollSpeed: 26,
      smoothing: 0,
      tiltX: -0.88,
      tiltY: 0.14,
    });
    hole.group.name = 'ds9BajoranWormhole';
    hole.group.position.set(WORM_POS[0], WORM_POS[1], WORM_POS[2]);
    hole.jump({ open: 0, scale: 0.02, spin: 1, core: 0, flare: 0, tunnel: 0, exit: 0, dive: 0 });
    stage.add(hole.group);
    st.worm = hole;

    // 飞入虫洞的挑战号（位置/姿态每帧驱动）+ 引擎拖尾
    const runabout = new THREE.Group();
    runabout.name = 'ds9DefiantFlyer';
    runabout.visible = false;
    stationRoot.add(runabout);
    st.runabout = runabout;

    {
      const trailMax = 84;
      const tg = new THREE.BufferGeometry();
      tg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(trailMax * 3), 3));
      tg.setAttribute('color', new THREE.BufferAttribute(new Float32Array(trailMax * 3), 3));
      const tp = new THREE.Points(tg, new THREE.PointsMaterial({
        size: 10, map: texs.dot, vertexColors: true, transparent: true, depthWrite: false,
        blending: THREE.AdditiveBlending, opacity: 0.92, sizeAttenuation: true,
      }));
      tp.frustumCulled = false;
      tp.visible = false;
      tp.renderOrder = 13;
      stationRoot.add(tp);
      st.trail = { points: tp, max: trailMax, hist: [], lastT: -1 };
    }

    // ---------------- 叠层 DOM ----------------
    st.ov = buildOverlay(api);
    api.overlay.caption(false);

    // ---------------- 异步加载模型 ----------------
    let ds9Res = null, nebRes = null, defRes = null, danRes = null;
    try {
      // 直接用 ship.json 自带的 lighting（与游戏内 DS9 完全一致，不再按材质名拆分自发光倍率）
      ds9Res = await loadStageShip('ds9');
    } catch (e) {
      console.error('[ds9-intro] load DS9 failed:', e);
    }
    if (st.cancel) { if (ds9Res?.group) disposeObject(ds9Res.group); cleanupStage(st); return; }
    try {
      nebRes = await loadStageShip('nebula');
    } catch (e) {
      console.warn('[ds9-intro] load Nebula failed:', e);
    }
    if (st.cancel) {
      if (ds9Res?.group) disposeObject(ds9Res.group);
      if (nebRes?.group) disposeObject(nebRes.group);
      cleanupStage(st);
      return;
    }
    try {
      defRes = await loadStageShip('Defiant');
    } catch (e) {
      console.warn('[ds9-intro] load Defiant failed:', e);
    }
    if (st.cancel) {
      if (ds9Res?.group) disposeObject(ds9Res.group);
      if (nebRes?.group) disposeObject(nebRes.group);
      if (defRes?.group) disposeObject(defRes.group);
      cleanupStage(st);
      return;
    }
    try {
      danRes = await loadStageShip('danube');
    } catch (e) {
      console.warn('[ds9-intro] load Danube failed:', e);
    }
    if (st.cancel) {
      if (ds9Res?.group) disposeObject(ds9Res.group);
      if (nebRes?.group) disposeObject(nebRes.group);
      if (defRes?.group) disposeObject(defRes.group);
      if (danRes?.group) disposeObject(danRes.group);
      cleanupStage(st);
      return;
    }

    if (ds9Res?.group) {
      ds9Res.group.name = 'ds9Model';
      whitenDs9Windows(ds9Res.group);
      stationRoot.add(ds9Res.group);
      console.log('DS9_INTRO_MODEL_OK size=' + JSON.stringify(ds9Res.metrics?.scaledSize ?? null));
    }

    // DS9 停靠：星云级 1 号口 → DS9 的 1 号口（索引 0）；挑战号 1 号口 → DS9 的 7 号口（索引 6）
    if (ds9Res?.def) {
      const dockTarget = { pos: [0, 0, 0], quat: new THREE.Quaternion(), def: ds9Res.def };
      if (nebRes?.group && nebRes.def) {
        const pose = dockingPose(dockTarget, 0, nebRes.def, 0);
        if (pose) {
          nebRes.group.position.copy(pose.pos);
          nebRes.group.quaternion.copy(pose.quat);
        }
        nebRes.group.name = 'nebulaDocked';
        stationRoot.add(nebRes.group);
        console.log('DS9_INTRO_DOCK nebula ds9Port=1 pos=' + (pose ? pose.pos.toArray().map((v) => Math.round(v)).join(',') : 'null'));
      }
      if (defRes?.group && defRes.def) {
        const pose = dockingPose(dockTarget, 6, defRes.def, 0);
        if (pose) {
          defRes.group.position.copy(pose.pos);
          defRes.group.quaternion.copy(pose.quat);
        }
        defRes.group.name = 'defiantDocked';
        stationRoot.add(defRes.group);
        console.log('DS9_INTRO_DOCK defiant ds9Port=7 pos=' + (pose ? pose.pos.toArray().map((v) => Math.round(v)).join(',') : 'null'));
        // 同一模型克隆一份给「飞入虫洞」用
        const fly = defRes.group.clone(true);
        fly.name = 'defiantFlyerModel';
        // 克隆体必须剔掉 colliderDebug / noseAxisDebug：Box3Helper 不能 clone（box 引用会丢，
        // 每帧 updateMatrixWorld 里 box.isEmpty() 直接抛异常，整个渲染循环黑屏）
        const dropDbg = [];
        fly.traverse((o) => { if (o.name === 'colliderDebug' || o.name === 'noseAxisDebug') dropDbg.push(o); });
        for (const o of dropDbg) o.parent?.remove(o);
        fly.position.set(0, 0, 0);
        fly.quaternion.identity();
        fly.scale.set(1, 1, 1);
        fly.visible = true;
        runabout.add(fly);
        st.flyer = fly;
        st.runaboutGlows = buildDefiantGlow(fly, texs);
      }
    }

    // 多瑙河级穿梭机（danube runabout）：转镜看到 DS9 后从镜头右下方飞入、拉出发光尾迹奔向站体
    if (danRes?.group) {
      const g = danRes.group;
      const dropDbg = [];
      g.traverse((o) => { if (o.name === 'colliderDebug' || o.name === 'noseAxisDebug') dropDbg.push(o); });
      for (const o of dropDbg) o.parent?.remove(o);
      g.name = 'danubeShuttleModel';
      const rig = new THREE.Group();
      rig.name = 'ds9DanubeShuttleRig';
      rig.visible = false;
      rig.add(g);
      stage.add(rig);
      st.shuttleRig = rig;
      st.shuttle = g;
      st.shuttleGlows = buildBoxEngineGlow(g, texs);

      // 穿梭机双引擎蓝色尾迹：每台引擎一条光带（3 列顶点：边缘黑=透明、中心亮），
      // 沿「引擎位置随时间的历史轨迹」生成，天然拖在船尾后方（原片效果）
      const TRAIL_N = 56;                 // 每条光带采样数（约 1.0s 历史）
      const TRAIL_COLS = 9;               // 9 列高斯软边（两侧透明→中心亮，边缘不再硬切）
      const TRAIL_STRIPS = 4;             // 2 台引擎 × 2 层（内层亮芯 + 外层柔和光晕）
      const vn = TRAIL_N * TRAIL_COLS * TRAIL_STRIPS;
      const tg = new THREE.BufferGeometry();
      tg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(vn * 3), 3));
      tg.setAttribute('color', new THREE.BufferAttribute(new Float32Array(vn * 3), 3));
      const tIdx = [];
      for (let sk = 0; sk < TRAIL_STRIPS; sk++) {
        const base = sk * TRAIL_N * TRAIL_COLS;
        for (let i = 0; i < TRAIL_N - 1; i++) {
          for (let k = 0; k < TRAIL_COLS - 1; k++) {
            const a = base + i * TRAIL_COLS + k;
            const b = a + TRAIL_COLS;
            tIdx.push(a, a + 1, b, a + 1, b + 1, b);
          }
        }
      }
      tg.setIndex(tIdx);
      const tm = new THREE.MeshBasicMaterial({
        vertexColors: true, transparent: true, opacity: 1, blending: THREE.AdditiveBlending,
        depthWrite: false, depthTest: false, side: THREE.DoubleSide, toneMapped: false,
      });
      const tmesh = new THREE.Mesh(tg, tm);
      tmesh.frustumCulled = false;
      tmesh.visible = false;
      tmesh.renderOrder = 13;
      stage.add(tmesh);
      st.shuttleTrail = { mesh: tmesh, n: TRAIL_N, cols: TRAIL_COLS, strips: TRAIL_STRIPS };
      // 引擎在模型局部坐标里的位置（buildBoxEngineGlow 前两个光斑就是左右引擎）
      st.shuttleEngineLocals = st.shuttleGlows.slice(0, 2).map((sp) => sp.position.clone());
      console.log('DS9_INTRO_SHUTTLE_OK danube');
    }
    // 调姿工具：开局后按 T 呼出（进度条 + 三轴可拖动圆环 + 复制数据）
    buildShuttleTuner(st, stage);
    // 逐帧进度条：按 I 开启（鼠标靠近底部才显示），逐帧拖动/步进；按 O 导出当前帧到桌面
    buildScrubber(st);

    // 影片期间屏蔽主场景原有物体（主世界星云/星系团等会串进纯黑星空背景），退出时原样恢复
    st.hiddenMain = [];
    try {
      for (const ch of scene.children) {
        if (ch === stage) continue;
        st.hiddenMain.push([ch, ch.visible]);
        ch.visible = false;
      }
    } catch { /* 忽略 */ }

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

    // ---- 镜头：彗星掠过 → 连续转镜 → 推进 DS9 一镜到底 ----
    const cam = filmCam(t);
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
    const cometOn = t < 18.0;
    S.cometRoot.visible = cometOn;
    S.stationRoot.visible = t >= 13.0;       // 彗星目送结束、镜头刚扭过来时 DS9 直接占满画面
    if (cometOn) updateComet(S, t, cam);
    else if (S.nebulaBg) S.nebulaBg.visible = false;
    updateStationStage(S, t, cam, dt);
    updateShuttle(S, t, cam, dt);
    updateWormhole(S, t, cam, dt);

    // ---- 叠层 ----
    updateOverlay(S, api, t);
    syncScrubber(t);
  },

  reset(api) {
    if (!S) return;
    const scrubbing = !!api?.paused;
    if (S.audio) {
      if (scrubbing) {
        // 逐帧拖动时不要重置音频到 0 并重新播放
        try { S.audio.pause(); } catch { /* 忽略 */ }
        S.audioPaused = true;
      } else {
        try { S.audio.currentTime = 0; S.audio.play().catch(() => {}); } catch { /* 忽略 */ }
        S.audioPaused = false;
        S.audioDone = false;
      }
    }
    if (S.trail) {
      S.trail.hist.length = 0;
      S.trail.lastT = -1;
      S.trail.points.visible = false;
    }
    if (S.shuttleTrail && S.shuttleTrail.mesh) S.shuttleTrail.mesh.visible = false;
    if (S.worm) S.worm.reset();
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
  destroyShuttleTuner();
  destroyScrubber();
  const stage = st.stage;
  const hole = st.worm;
  st.worm = null;
  if (hole?.dispose) { try { hole.dispose(); } catch { /* 忽略 */ } }
  if (stage) {
    try { stage.parent?.remove(stage); } catch { /* 忽略 */ }
    if (st.cometRoot) disposeObject(st.cometRoot);
    if (st.stationRoot) disposeObject(st.stationRoot);
    if (st.shuttleRig) disposeObject(st.shuttleRig);
    if (st.shuttleTrail?.mesh) disposeObject(st.shuttleTrail.mesh);
    if (st.nebulaBg) disposeObject(st.nebulaBg);
    disposeObject(st.stars);
    disposeObject(st.streakSprite);
  }
  if (st.hiddenMain) {
    for (const [ch, v] of st.hiddenMain) { try { ch.visible = v; } catch { /* 忽略 */ } }
    st.hiddenMain = null;
  }
  if (st.texs) {
    for (const k of Object.keys(st.texs)) {
      try { st.texs[k]?.dispose?.(); } catch { /* 忽略 */ }
    }
    st.texs = {};
  }
  st.stage = null;
  st.ov = null;
  st.trail = null;
  st.flyer = null;
  st.comet = null;
  st.runabout = null;
  st.shuttle = null;
  st.shuttleRig = null;
  st.shuttleTrail = null;
  st.shuttleGlows = [];
}

// ============================================================================
// 穿梭机调姿工具（按 T 开关）：可拖动进度条 + 附着在穿梭机上的三轴调姿圆环 + 复制数据
// 红=X(俯仰 pitch) 绿=Y(偏航 yaw) 蓝=Z(横滚 roll)，拖动圆环直接在模型上旋转；数据可一键复制
// ============================================================================
function buildShuttleTuner(st, stage) {
  if (SHUTTLE_TUNE.built) return;
  SHUTTLE_TUNE.built = true;
  const RING_R = 34;
  const group = new THREE.Group();
  group.name = 'shuttleTuneRings';
  group.visible = false;
  stage.add(group);
  SHUTTLE_TUNE.group = group;
  const axes = [
    { key: 'pitch', axis: 'x', color: 0xff5a5a, rot: [0, Math.PI / 2, 0] },
    { key: 'yaw', axis: 'y', color: 0x5cff8a, rot: [Math.PI / 2, 0, 0] },
    { key: 'roll', axis: 'z', color: 0x4da6ff, rot: [0, 0, 0] },
  ];
  for (const a of axes) {
    const mat = new THREE.MeshBasicMaterial({ color: a.color, transparent: true, opacity: 0.9, depthTest: false, toneMapped: false });
    const mesh = new THREE.Mesh(new THREE.TorusGeometry(RING_R, 1.15, 10, 96), mat);
    mesh.rotation.set(a.rot[0], a.rot[1], a.rot[2]);
    mesh.renderOrder = 30;
    mesh.userData.tuneAxis = a;
    group.add(mesh);
    SHUTTLE_TUNE.rings.push(mesh);
  }

  // ---- DOM 叠层 ----
  const div = document.createElement('div');
  div.id = 'ds9-shuttle-tuner';
  div.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:99999;display:none;padding:10px 14px 12px;background:rgba(8,12,20,.86);border-top:1px solid rgba(120,180,255,.35);font:13px/1.4 -apple-system,"PingFang SC",sans-serif;color:#dbe8ff;user-select:none;';
  div.innerHTML = `
    <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
      <button id="dst-play" style="padding:4px 12px;border-radius:6px;border:1px solid #4da6ff;background:#123055;color:#dbe8ff;cursor:pointer;">暂停</button>
      <input id="dst-slider" type="range" min="33" max="37.2" step="0.01" value="35.95" style="flex:1;min-width:240px;accent-color:#4da6ff;">
      <span id="dst-time" style="width:64px;text-align:right;font-variant-numeric:tabular-nums;">35.95s</span>
      <button id="dst-copy" style="padding:4px 12px;border-radius:6px;border:1px solid #5cff8a;background:#123d2a;color:#d8ffe6;cursor:pointer;">复制数据</button>
      <button id="dst-reset" style="padding:4px 12px;border-radius:6px;border:1px solid #8a93a6;background:#222834;color:#dbe8ff;cursor:pointer;">重置角度</button>
    </div>
    <div style="margin-top:6px;color:#9fb6d8;">拖动<b style="color:#4da6ff;">蓝环</b>=横滚 roll　<b style="color:#ff5a5a;">红环</b>=俯仰 pitch　<b style="color:#5cff8a;">绿环</b>=偏航 yaw　（机头始终沿飞行轨迹切线，角度只是附加调姿）</div>
    <textarea id="dst-out" readonly style="margin-top:6px;width:100%;height:46px;box-sizing:border-box;background:#0b1220;color:#bfe3ff;border:1px solid #2b4468;border-radius:6px;font:12px/1.4 Menlo,monospace;resize:vertical;"></textarea>
  `;
  document.body.appendChild(div);
  // 开场模式默认 cursor:none，这里在调姿时强制恢复鼠标指针（并给圆环加 hover 光标）
  let styleEl = document.getElementById('ds9-shuttle-tuner-style');
  if (!styleEl) {
    styleEl = document.createElement('style');
    styleEl.id = 'ds9-shuttle-tuner-style';
    styleEl.textContent = `
      body.ds9-tune-cursor, body.ds9-tune-cursor * { cursor: default !important; }
      body.ds9-tune-cursor #ds9-shuttle-tuner, body.ds9-tune-cursor #ds9-shuttle-tuner * { cursor: auto !important; }
      body.ds9-tune-cursor #ds9-shuttle-tuner button { cursor: pointer !important; }
      body.ds9-tune-cursor #ds9-shuttle-tuner input[type=range] { cursor: ew-resize !important; }
    `;
    document.head.appendChild(styleEl);
  }
  SHUTTLE_TUNE.overlay = div;
  // 每个圆环上的数字标签（跟着环走，实时显示当前角度）
  SHUTTLE_TUNE.labels = {};
  for (const a of axes) {
    const lab = document.createElement('div');
    lab.id = 'dst-lab-' + a.key;
    lab.style.cssText = 'position:fixed;z-index:100000;display:none;pointer-events:none;transform:translate(-50%,-50%);padding:2px 7px;border-radius:10px;font:12px/1.2 -apple-system,"PingFang SC",sans-serif;color:#eaf4ff;background:rgba(8,14,24,.82);border:1px solid ' + '#' + a.color.toString(16).padStart(6, '0') + ';white-space:nowrap;font-variant-numeric:tabular-nums;';
    document.body.appendChild(lab);
    SHUTTLE_TUNE.labels[a.key] = lab;
  }
  const $ = (id) => div.querySelector(id);
  SHUTTLE_TUNE.slider = $('#dst-slider');
  SHUTTLE_TUNE.timeEl = $('#dst-time');
  SHUTTLE_TUNE.out = $('#dst-out');
  SHUTTLE_TUNE.playBtn = $('#dst-play');

  const cin = () => window.__cinematic;
  const seekTo = (t) => { try { cin().seek(t); } catch { /* 忽略 */ } };
  const refreshOut = () => {
    const t = +(cin()?.t ?? 35.95).toFixed(3);
    const obj = {
      t,
      trim: {
        yaw: +SHUTTLE_TRIM.yaw.toFixed(5),
        pitch: +SHUTTLE_TRIM.pitch.toFixed(5),
        roll: +SHUTTLE_TRIM.roll.toFixed(5),
      },
      deg: {
        yaw: +(SHUTTLE_TRIM.yaw * 180 / Math.PI).toFixed(1),
        pitch: +(SHUTTLE_TRIM.pitch * 180 / Math.PI).toFixed(1),
        roll: +(SHUTTLE_TRIM.roll * 180 / Math.PI).toFixed(1),
      },
    };
    SHUTTLE_TUNE.out.value = JSON.stringify(obj);
  };
  SHUTTLE_TUNE.refreshOut = refreshOut;
  SHUTTLE_TUNE.slider.addEventListener('input', () => {
    const t = +SHUTTLE_TUNE.slider.value;
    SHUTTLE_TUNE.timeEl.textContent = t.toFixed(2) + 's';
    seekTo(t);
    refreshOut();
  });
  SHUTTLE_TUNE.playBtn.addEventListener('click', () => {
    const c = cin();
    if (!c) return;
    c.paused = !c.paused;
    SHUTTLE_TUNE.playBtn.textContent = c.paused ? '播放' : '暂停';
  });
  $('#dst-copy').addEventListener('click', async () => {
    refreshOut();
    const txt = SHUTTLE_TUNE.out.value;
    try { await navigator.clipboard.writeText(txt); } catch {
      try { SHUTTLE_TUNE.out.select(); document.execCommand('copy'); } catch { /* 忽略 */ }
    }
    const btn = $('#dst-copy');
    btn.textContent = '已复制 ✓';
    setTimeout(() => { btn.textContent = '复制数据'; }, 1200);
  });
  $('#dst-reset').addEventListener('click', () => {
    SHUTTLE_TRIM.yaw = 0; SHUTTLE_TRIM.pitch = 0.0124; SHUTTLE_TRIM.roll = 1.36606;
    refreshOut();
  });

  // ---- 按键 T 开关 ----
  SHUTTLE_TUNE.keyHandler = (e) => {
    if (e.key !== 't' && e.key !== 'T') return;
    if (e.target && (e.target.tagName === 'TEXTAREA' || e.target.tagName === 'INPUT')) { if (!SHUTTLE_TUNE.on) return; }
    e.preventDefault(); e.stopPropagation();
    setTunerOn(!SHUTTLE_TUNE.on, refreshOut, seekTo);
  };
  window.addEventListener('keydown', SHUTTLE_TUNE.keyHandler, true);

  // ---- 3D 圆环拖动：射线求交圆环 → 与圆环平面求交 → 算绕轴角度增量 ----
  const ray = new THREE.Raycaster();
  const camObj = new THREE.PerspectiveCamera();
  const ndc = new THREE.Vector2();
  const plane = new THREE.Plane();
  const v0 = new THREE.Vector3(), v1 = new THREE.Vector3();
  const hitP = new THREE.Vector3();
  const qTmp = new THREE.Quaternion();
  const getCamera = () => {
    const cam = SHUTTLE_TUNE.lastCam;
    if (!cam) return null;
    camObj.fov = cam.fov || 33;
    camObj.aspect = window.innerWidth / Math.max(1, window.innerHeight);
    camObj.updateProjectionMatrix();
    // 舞台局部坐标 = 相机相对坐标 + cam.pos（舞台根整体平移了 -cam.pos），所以这里的相机位置就是 cam.pos、看向 cam.look
    camObj.position.set(cam.pos[0], cam.pos[1], cam.pos[2]);
    camObj.up.set(0, 1, 0);
    camObj.lookAt(cam.look[0], cam.look[1], cam.look[2]);
    camObj.updateMatrixWorld(true);
    return camObj;
  };
  const pointerNdc = (e) => {
    let best = null;
    for (const cv of document.querySelectorAll('canvas')) {
      const r = cv.getBoundingClientRect();
      if (r.width * r.height > (best ? best.width * best.height : 0)) best = r;
    }
    const r = best && best.width > 1 && best.height > 1 ? best : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
    ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  };
  const planeNormal = (axis) => {
    const n = new THREE.Vector3(axis === 'x' ? 1 : 0, axis === 'y' ? 1 : 0, axis === 'z' ? 1 : 0);
    n.applyQuaternion(SHUTTLE_TUNE.group.quaternion);
    return n.normalize();
  };
  const rayPlanePoint = (n) => {
    plane.setFromNormalAndCoplanarPoint(n, SHUTTLE_TUNE.group.position);
    return ray.ray.intersectPlane(plane, hitP.clone());
  };
  // 屏幕空间拾取/拖动：把每个圆环采样投影成屏幕上的折线，按到折线的像素距离选中；
  // 拖动时用鼠标位移在当前采样点切线方向的投影 / 屏幕半径 换算角度增量 —— 圆环侧对镜头（看成一条线）时也照样能拖
  const ringBasis = { x: [[0, 1, 0], [0, 0, 1]], y: [[0, 0, 1], [1, 0, 0]], z: [[1, 0, 0], [0, 1, 0]] };
  const canvasRect = () => {
    let best = null;
    for (const cv of document.querySelectorAll('canvas')) {
      const r = cv.getBoundingClientRect();
      if (r.width * r.height > (best ? best.width * best.height : 0)) best = r;
    }
    return best && best.width > 1 && best.height > 1 ? best : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
  };
  const projPx = (v, c, r) => {
    const q = v.clone().project(c);
    return [(q.x * 0.5 + 0.5) * r.width + r.left, (-q.y * 0.5 + 0.5) * r.height + r.top];
  };
  window.__ds9TuneInfo = () => {
    const c = getCamera(), grp = SHUTTLE_TUNE.group;
    if (!c || !grp) return null;
    const r = canvasRect();
    const cpx = projPx(grp.position, c, r);
    const out = { center: cpx, canvas: [r.left, r.top, r.width, r.height], win: [window.innerWidth, window.innerHeight], rings: {} };
    for (const mesh of SHUTTLE_TUNE.rings) {
      const info = mesh.userData.tuneAxis;
      const [uA, vA] = ringBasis[info.axis];
      const u = new THREE.Vector3(...uA).applyQuaternion(grp.quaternion);
      const v = new THREE.Vector3(...vA).applyQuaternion(grp.quaternion);
      const p0 = projPx(new THREE.Vector3().copy(grp.position).addScaledVector(u, RING_R), c, r);
      const p1 = projPx(new THREE.Vector3().copy(grp.position).addScaledVector(v, RING_R), c, r);
      out.rings[info.key] = { p0, p1, rpx: Math.hypot(p0[0] - cpx[0], p0[1] - cpx[1]) };
    }
    return out;
  };
  const RING_NAMES = { pitch: '俯仰', yaw: '偏航', roll: '横滚' };
  SHUTTLE_TUNE.updateLabels = () => {
    const c = getCamera(), grp = SHUTTLE_TUNE.group;
    if (!c || !grp) return;
    const r = canvasRect();
    for (const mesh of SHUTTLE_TUNE.rings) {
      const info = mesh.userData.tuneAxis;
      const lab = SHUTTLE_TUNE.labels?.[info.key];
      if (!lab) continue;
      const [uA, vA] = ringBasis[info.axis];
      const u = new THREE.Vector3(...uA).applyQuaternion(grp.quaternion);
      const v = new THREE.Vector3(...vA).applyQuaternion(grp.quaternion);
      const ang = (info.key === 'roll' ? Math.PI * 0.5 : info.key === 'yaw' ? 0 : Math.PI * 0.25);
      const p = new THREE.Vector3().copy(grp.position).addScaledVector(u, Math.cos(ang) * RING_R).addScaledVector(v, Math.sin(ang) * RING_R);
      const px = projPx(p, c, r);
      const deg = SHUTTLE_TRIM[info.key] * 180 / Math.PI;
      lab.textContent = `${RING_NAMES[info.key]} ${deg.toFixed(1)}°`;
      lab.style.left = px[0].toFixed(1) + 'px';
      lab.style.top = px[1].toFixed(1) + 'px';
      lab.style.display = 'block';
    }
  };
  SHUTTLE_TUNE.downHandler = (e) => {
    if (!SHUTTLE_TUNE.on || e.target?.tagName === 'TEXTAREA' || e.target?.tagName === 'INPUT' || e.target?.tagName === 'BUTTON') return;
    const c = getCamera();
    const grp = SHUTTLE_TUNE.group;
    if (!c || !grp?.visible) return;
    pointerNdc(e);
    ray.setFromCamera(ndc, c);
    const r = canvasRect();
    const ctr = grp.position;
    const N = 64;
    const tmpV = new THREE.Vector3();
    let best = null;
    for (const mesh of SHUTTLE_TUNE.rings) {
      const info = mesh.userData.tuneAxis;
      const [uA, vA] = ringBasis[info.axis];
      const u = new THREE.Vector3(...uA).applyQuaternion(grp.quaternion);
      const v = new THREE.Vector3(...vA).applyQuaternion(grp.quaternion);
      let prev = null;
      const pts = [];
      for (let i = 0; i <= N; i++) {
        const a = (i / N) * Math.PI * 2;
        tmpV.copy(ctr).addScaledVector(u, Math.cos(a) * RING_R).addScaledVector(v, Math.sin(a) * RING_R);
        const px = projPx(tmpV, c, r);
        pts.push(px);
        if (prev) {
          const dx = px[0] - prev[0], dy = px[1] - prev[1];
          const segLen2 = dx * dx + dy * dy;
          let tt = segLen2 > 1e-4 ? ((e.clientX - prev[0]) * dx + (e.clientY - prev[1]) * dy) / segLen2 : 0;
          tt = Math.max(0, Math.min(1, tt));
          const qx = prev[0] + dx * tt, qy = prev[1] + dy * tt;
          const dist = Math.hypot(e.clientX - qx, e.clientY - qy);
          if (!best || dist < best.dist) {
            const cpx = projPx(ctr, c, r);
            const rpx = Math.max(10, Math.hypot(qx - cpx[0], qy - cpx[1]));
            const tlen = Math.sqrt(segLen2) || 1;
            best = { info, dist, tangent: [dx / tlen, dy / tlen], rpx, prevX: e.clientX, prevY: e.clientY };
          }
        }
        prev = px;
      }
    }
    if (!best || best.dist > 26) return;
    e.preventDefault();
    SHUTTLE_TUNE.dragging = best;
    try { cin().paused = true; SHUTTLE_TUNE.playBtn.textContent = '播放'; } catch { /* 忽略 */ }
    document.body.style.cursor = 'grabbing';
    console.log('[ds9-tune] drag', best.info.key, 'dist', best.dist.toFixed(1));
  };
  SHUTTLE_TUNE.moveHandler = (e) => {
    const d = SHUTTLE_TUNE.dragging;
    if (!d) return;
    const dx = e.clientX - d.prevX, dy = e.clientY - d.prevY;
    d.prevX = e.clientX; d.prevY = e.clientY;
    // 屏幕切向单位向量（随拖动时圆环自身也会转，但小步长下保持初始切向足够平滑；每步重新投影一次即可）
    const c = getCamera();
    const grp = SHUTTLE_TUNE.group;
    if (c && grp) {
      const r = canvasRect();
      const cpx = projPx(grp.position, c, r);
      // 用当前鼠标位置相对圆心的方向重建切向，保证拖动任意角度都连续
      const [uA, vA] = ringBasis[d.info.axis];
      const u = new THREE.Vector3(...uA).applyQuaternion(grp.quaternion);
      const v = new THREE.Vector3(...vA).applyQuaternion(grp.quaternion);
      const dirPx = [e.clientX - cpx[0], e.clientY - cpx[1]];
      const dr = Math.hypot(dirPx[0], dirPx[1]);
      if (dr > 8) {
        // 屏幕切向 = 圆心→鼠标方向的垂直方向（顺/逆时针由初始拾取时的切向决定）
        let tx = -dirPx[1] / dr, ty = dirPx[0] / dr;
        if (tx * d.tangent[0] + ty * d.tangent[1] < 0) { tx = -tx; ty = -ty; }
        const rpx = Math.max(12, dr);
        SHUTTLE_TRIM[d.info.key] += (dx * tx + dy * ty) / rpx;
        d.tangent = [tx, ty];
        SHUTTLE_TUNE.refreshOut?.(); SHUTTLE_TUNE.updateLabels?.();
        return;
      }
    }
    SHUTTLE_TRIM[d.info.key] += (dx * d.tangent[0] + dy * d.tangent[1]) / Math.max(12, d.rpx);
    SHUTTLE_TUNE.refreshOut?.(); SHUTTLE_TUNE.updateLabels?.();
  };
  SHUTTLE_TUNE.upHandler = () => {
    if (SHUTTLE_TUNE.dragging) { SHUTTLE_TUNE.dragging = null; document.body.style.cursor = ''; }
  };
  window.addEventListener('pointerdown', SHUTTLE_TUNE.downHandler, true);
  window.addEventListener('pointermove', SHUTTLE_TUNE.moveHandler, true);
  window.addEventListener('pointerup', SHUTTLE_TUNE.upHandler, true);
}

function setTunerOn(on, refreshOut, seekTo) {
  SHUTTLE_TUNE.on = !!on;
  if (SHUTTLE_TUNE.overlay) SHUTTLE_TUNE.overlay.style.display = on ? 'block' : 'none';
  if (SHUTTLE_TUNE.group) SHUTTLE_TUNE.group.visible = !!on;
  if (SHUTTLE_TUNE.labels) for (const k of Object.keys(SHUTTLE_TUNE.labels)) SHUTTLE_TUNE.labels[k].style.display = on ? 'block' : 'none';
  document.body.classList.toggle('ds9-tune-cursor', !!on);
  if (on) { try { document.exitPointerLock?.(); } catch { /* 忽略 */ } }
  const c = window.__cinematic;
  if (on && c) {
    c.paused = true;
    if (SHUTTLE_TUNE.playBtn) SHUTTLE_TUNE.playBtn.textContent = '播放';
    if (c.t < 33.2 || c.t > 37.0) { seekTo(35.95); if (SHUTTLE_TUNE.slider) SHUTTLE_TUNE.slider.value = '35.95'; }
    refreshOut?.();
  }
}

function syncShuttleTuner(st, t) {
  const T = SHUTTLE_TUNE;
  if (T.group) {
    T.group.position.set(T.pos[0], T.pos[1], T.pos[2]);
    if (T.baseQ) T.group.quaternion.copy(T.baseQ);
  }
  if (T.on) T.updateLabels?.();
  if (T.slider && document.activeElement !== T.slider) {
    const v = Math.max(33, Math.min(37.2, t));
    T.slider.value = String(v);
    if (T.timeEl) T.timeEl.textContent = v.toFixed(2) + 's';
  }
}

function destroyShuttleTuner() {
  const T = SHUTTLE_TUNE;
  if (T.keyHandler) window.removeEventListener('keydown', T.keyHandler, true);
  if (T.downHandler) window.removeEventListener('pointerdown', T.downHandler, true);
  if (T.moveHandler) window.removeEventListener('pointermove', T.moveHandler, true);
  if (T.upHandler) window.removeEventListener('pointerup', T.upHandler, true);
  try { T.overlay?.remove(); } catch { /* 忽略 */ }
  try { if (T.labels) for (const k of Object.keys(T.labels)) T.labels[k]?.remove(); } catch { /* 忽略 */ }
  T.labels = null;
  try { if (T.group) { T.group.parent?.remove(T.group); } } catch { /* 忽略 */ }
  try { document.body.classList.remove('ds9-tune-cursor'); } catch { /* 忽略 */ }
  T.on = false; T.built = false; T.group = null; T.rings = []; T.overlay = null; T.dragging = null;
}

// ============================================================================
// 逐帧进度条：I 开关；鼠标靠近底部才显示；拖动/按钮/滚轮逐帧；O 导出当前帧 PNG 到桌面
// ============================================================================
function scrubFrameCount() { return Math.max(1, Math.floor(DURATION * SCRUB_FPS)); }
function scrubClampFrame(f) { return Math.max(0, Math.min(scrubFrameCount() - 1, Math.round(Number(f) || 0))); }
function scrubSeekFrame(frame, keepPause = true) {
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
function syncScrubber(t) {
  const S2 = SCRUB;
  if (!S2.on || !S2.el || S2.dragging) return;
  const c = window.__cinematic;
  const f = scrubClampFrame((c?.t ?? t) * SCRUB_FPS);
  if (S2.slider && document.activeElement !== S2.slider) S2.slider.value = String(f);
  if (S2.info) S2.info.textContent = `帧 ${f + 1} / ${scrubFrameCount()} · ${((c?.t ?? t)).toFixed(3)}s`;
  if (S2.playBtn) S2.playBtn.textContent = c?.paused ? '播放' : '暂停';
}
function setScrubVisible(show) {
  const el = SCRUB.el;
  if (!el) return;
  el.style.opacity = show ? '1' : '0';
  el.style.transform = show ? 'translate(-50%, 0)' : 'translate(-50%, 12px)';
  el.style.pointerEvents = show ? 'auto' : 'none';
}
function applyScrubHover() {
  const show = SCRUB.on && (SCRUB.near || SCRUB.hover || SCRUB.dragging);
  setScrubVisible(!!show);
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
  // 隐藏进度条/调姿叠层，导出干净画面
  const hideEls = [SCRUB.el, SCRUB.toast, SHUTTLE_TUNE.overlay].filter(Boolean);
  const prevVis = hideEls.map((el) => el.style.visibility);
  for (const el of hideEls) el.style.visibility = 'hidden';
  try {
    // 等两帧让画面在隐藏叠层后重新呈现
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
  const S2 = SCRUB;
  const on = force === undefined ? !S2.on : !!force;
  if (S2.on === on) return;
  S2.on = on;
  const c = window.__cinematic;
  if (!S2.el) return;
  if (on) {
    S2.el.style.display = 'block';
    document.body.classList.add('ds9-scrub-cursor');
    try { document.exitPointerLock?.(); } catch { /* 忽略 */ }
    if (c) {
      c.paused = true;
      scrubSeekFrame(Math.round((c.t ?? 0) * SCRUB_FPS));
    }
    applyScrubHover();
  } else {
    S2.near = false; S2.hover = false; S2.dragging = false;
    setScrubVisible(false);
    S2.el.style.display = 'none';
    document.body.classList.remove('ds9-scrub-cursor');
    if (c) c.paused = false;   // 关闭逐帧模式后继续播放
  }
}
function buildScrubber(st) {
  const S2 = SCRUB;
  if (S2.built) return;
  S2.built = true;

  let styleEl = document.getElementById('ds9-scrub-style');
  if (!styleEl) {
    styleEl = document.createElement('style');
    styleEl.id = 'ds9-scrub-style';
    styleEl.textContent = `
      body.ds9-scrub-cursor, body.ds9-scrub-cursor * { cursor: default !important; }
      body.ds9-scrub-cursor #ds9-frame-scrubber button { cursor: pointer !important; }
      body.ds9-scrub-cursor #ds9-frame-scrubber input[type=range] { cursor: ew-resize !important; }
    `;
    document.head.appendChild(styleEl);
  }

  const div = document.createElement('div');
  div.id = 'ds9-frame-scrubber';
  div.style.cssText = 'position:fixed;left:50%;bottom:18px;transform:translate(-50%,12px);width:min(1120px,88vw);z-index:100001;display:none;opacity:0;pointer-events:none;padding:9px 14px 10px;border-radius:12px;background:rgba(6,10,18,.86);border:1px solid rgba(120,180,255,.38);box-shadow:0 6px 28px rgba(0,0,0,.5);backdrop-filter:blur(8px);font:13px/1.4 -apple-system,"PingFang SC",sans-serif;color:#dbe8ff;user-select:none;transition:opacity .16s ease,transform .16s ease;';
  const btnCss = 'padding:4px 10px;border-radius:6px;border:1px solid #3d6da0;background:#10243c;color:#dbe8ff;white-space:nowrap;';
  div.innerHTML = `
    <div style="display:flex;align-items:center;gap:8px;">
      <button id="dsc-prev" title="上一帧（←）" style="${btnCss}">◀ 上一帧</button>
      <button id="dsc-play" title="播放/暂停（空格）" style="${btnCss};min-width:56px;">播放</button>
      <button id="dsc-next" title="下一帧（→）" style="${btnCss}">下一帧 ▶</button>
      <input id="dsc-slider" type="range" min="0" max="${scrubFrameCount() - 1}" step="1" value="0" style="flex:1;min-width:220px;accent-color:#4da6ff;">
      <span id="dsc-info" style="min-width:172px;text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap;">帧 1 / ${scrubFrameCount()} · 0.000s</span>
      <button id="dsc-export" title="导出当前帧 PNG 到桌面（O）" style="${btnCss};border-color:#5cff8a;background:#123d2a;color:#d8ffe6;">导出 PNG (O)</button>
    </div>
    <div style="margin-top:4px;color:#8fa7c8;font-size:12px;">I 关闭逐帧 · 拖动/滚轮/←→ 逐帧 · 空格播放暂停 · O 导出当前帧到桌面</div>
  `;
  document.body.appendChild(div);
  S2.el = div;
  S2.slider = div.querySelector('#dsc-slider');
  S2.info = div.querySelector('#dsc-info');
  S2.playBtn = div.querySelector('#dsc-play');

  const toast = document.createElement('div');
  toast.id = 'ds9-scrub-toast';
  toast.style.cssText = 'position:fixed;top:26px;left:50%;transform:translateX(-50%);z-index:100002;padding:8px 18px;border-radius:10px;background:rgba(8,18,30,.9);border:1px solid rgba(120,200,255,.5);color:#dff3ff;font:13px/1.4 -apple-system,"PingFang SC",sans-serif;pointer-events:none;opacity:0;transition:opacity .2s;';
  document.body.appendChild(toast);
  S2.toast = toast;

  const stepFrame = (d) => {
    const c = window.__cinematic;
    if (!c) return;
    const cur = Math.round((c.t ?? 0) * SCRUB_FPS);
    scrubSeekFrame(cur + d);
  };
  div.querySelector('#dsc-prev').addEventListener('click', () => stepFrame(-1));
  div.querySelector('#dsc-next').addEventListener('click', () => stepFrame(1));
  div.querySelector('#dsc-play').addEventListener('click', () => {
    const c = window.__cinematic;
    if (!c) return;
    c.paused = !c.paused;
    if (S2.playBtn) S2.playBtn.textContent = c.paused ? '播放' : '暂停';
    syncScrubber(c.t);
  });
  div.querySelector('#dsc-export').addEventListener('click', () => { exportCurrentFramePNG(); });
  S2.slider.addEventListener('input', () => {
    S2.dragging = true;
    scrubSeekFrame(+S2.slider.value);
    applyScrubHover();
  });
  S2.slider.addEventListener('pointerdown', () => {
    S2.dragging = true;
    applyScrubHover();
  });
  S2.slider.addEventListener('wheel', (e) => {
    e.preventDefault();
    e.stopPropagation();
    stepFrame(e.deltaY > 0 ? 1 : -1);
  }, { passive: false });
  div.addEventListener('pointerenter', () => { S2.hover = true; applyScrubHover(); });
  div.addEventListener('pointerleave', () => { S2.hover = false; applyScrubHover(); });
  div.addEventListener('pointerdown', () => { S2.dragging = true; applyScrubHover(); });

  S2.moveHandler = (e) => {
    if (!S2.on) return;
    const near = e.clientY >= window.innerHeight - 120;
    if (near !== S2.near) { S2.near = near; applyScrubHover(); }
  };
  S2.upHandler = () => {
    if (!S2.dragging) return;
    // 等本次 slider input 结束后再解除拖动标记
    setTimeout(() => { S2.dragging = false; applyScrubHover(); }, 0);
  };
  window.addEventListener('pointermove', S2.moveHandler, true);
  window.addEventListener('pointerup', S2.upHandler, true);

  S2.keyHandler = (e) => {
    const c = window.__cinematic;
    if (!c?.active) return;
    const k = e.key;
    const tag = e.target?.tagName;
    const typing = tag === 'TEXTAREA';
    if (k === 'i' || k === 'I') {
      if (typing) return;
      e.preventDefault(); e.stopPropagation();
      toggleScrubber();
      return;
    }
    if (k === 'o' || k === 'O') {
      if (typing) return;
      e.preventDefault(); e.stopPropagation();
      exportCurrentFramePNG();
      return;
    }
    if (!S2.on) return;
    if (k === 'ArrowLeft' || k === 'ArrowRight') {
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      e.preventDefault(); e.stopPropagation();
      stepFrame(k === 'ArrowLeft' ? -1 : 1);
      return;
    }
    if (e.code === 'Space') {
      // 交给导演处理暂停/播放，下一帧 syncScrubber 会刷新按钮文案
      return;
    }
  };
  window.addEventListener('keydown', S2.keyHandler, true);
}

function destroyScrubber() {
  const T = SCRUB;
  if (T.keyHandler) window.removeEventListener('keydown', T.keyHandler, true);
  if (T.moveHandler) window.removeEventListener('pointermove', T.moveHandler, true);
  if (T.upHandler) window.removeEventListener('pointerup', T.upHandler, true);
  clearTimeout(T._toastTimer);
  try { T.el?.remove(); } catch { /* 忽略 */ }
  try { T.toast?.remove(); } catch { /* 忽略 */ }
  try { document.body.classList.remove('ds9-scrub-cursor'); } catch { /* 忽略 */ }
  T.on = false; T.built = false; T.el = null; T.slider = null; T.info = null; T.playBtn = null; T.toast = null;
  T.near = false; T.hover = false; T.dragging = false; T.busy = false;
  T.keyHandler = null; T.moveHandler = null; T.upHandler = null;
}

// ============================================================================
// 空间站段逐帧：挑战号带拖尾飞入虫洞
// ============================================================================
function updateStationStage(S0, t, cam, dt) {
  const rb = S0.runabout;
  const fly = S0.flyer;
  const startT = 102.9, endT = 105.85;
  const active = !!(rb && fly && t >= startT && t <= endT);
  if (active) {
    rb.visible = true;
    const u = clamp01((t - startT) / (endT - startT));
    const su = u * (0.62 + 0.38 * u);   // 起步略缓、越靠近虫洞越快地冲进去
    const fwd = vnorm(vsub(cam.look, cam.pos));
    let right = vcross(fwd, [0, 1, 0]);
    if (Math.hypot(right[0], right[1], right[2]) < 0.1) right = [1, 0, 0];
    right = vnorm(right);
    const up = vnorm(vcross(right, fwd));
    // 起点：镜头右下方近景（从画外切入）；终点：虫洞中心（洞口正面）
    const start = vadd(vadd(vadd(cam.pos, vscale(fwd, 330)), vscale(right, 250)), vscale(up, -135));
    const end = vadd(WORM_POS, [25, -18, 10]);
    const ctrl = vadd(vadd(cam.pos, vscale(fwd, 560)), vadd(vscale(right, 150), vscale(up, -55)));
    const p = vlerp(vlerp(start, ctrl, su), vlerp(ctrl, end, su), su);
    const scale = 1 - 0.42 * clamp01((u - 0.86) / 0.14);
    fly.visible = u < 0.992;
    fly.position.set(p[0], p[1], p[2]);
    fly.scale.setScalar(scale);
    // 切线方向决定机头朝向（+Z 朝前），带一点压坡度
    const un = Math.min(1, su + 0.02);
    const pNext = vlerp(vlerp(start, ctrl, un), vlerp(ctrl, end, un), un);
    let dir = vsub(pNext, p);
    if (Math.hypot(dir[0], dir[1], dir[2]) < 1e-3) dir = vsub(end, start);
    dir = vnorm(dir);
    _flyTmpObj.position.set(p[0], p[1], p[2]);
    _flyTmpObj.up.set(0, 1, 0);
    _flyTmpObj.lookAt(p[0] + dir[0], p[1] + dir[1], p[2] + dir[2]);
    fly.quaternion.copy(_flyTmpObj.quaternion);
    fly.rotateZ(-0.24 - 0.22 * Math.sin(Math.PI * u));
    for (let i = 0; i < S0.runaboutGlows.length; i++) {
      const g = S0.runaboutGlows[i];
      g.material.opacity = (i === S0.runaboutGlows.length - 1 ? 0.30 : 0.88) * (0.78 + 0.22 * Math.sin(t * 34 + i));
    }
    // 记录拖尾采样点（船尾世界坐标，挂在 stationRoot 局部坐标系）
    const tr = S0.trail;
    if (tr && t - tr.lastT > 0.018) {
      tr.lastT = t;
      _flyAft.set(0, 4, -78).multiplyScalar(scale).applyQuaternion(fly.quaternion).add(fly.position);
      tr.hist.unshift([_flyAft.x, _flyAft.y, _flyAft.z]);
      if (tr.hist.length > tr.max) tr.hist.pop();
    }
  } else if (rb) {
    rb.visible = false;
  }
  updateFlightTrail(S0, t);
}

function updateFlightTrail(S0, t) {
  const tr = S0.trail;
  if (!tr) return;
  const trp = tr.points;
  const startT = 102.9, endT = 105.85;
  if (t < startT) {
    tr.hist.length = 0;
    tr.lastT = -1;
    trp.visible = false;
    return;
  }
  const fade = t <= endT ? 1 : 1 - clamp01((t - endT) / 0.55);
  if (fade <= 0) { trp.visible = false; return; }
  trp.visible = true;
  const pos = trp.geometry.attributes.position;
  const col = trp.geometry.attributes.color;
  const n = tr.max;
  for (let i = 0; i < n; i++) {
    if (i < tr.hist.length) {
      const p = tr.hist[i];
      const x = i / (n - 1);
      const b = Math.pow(1 - x, 1.35) * fade;
      pos.setXYZ(i, p[0], p[1], p[2]);
      // 新拖尾偏白蓝，末端偏深蓝
      col.setXYZ(i, 0.42 * b + 0.22 * b * (1 - x), 0.72 * b, 1.0 * b);
    } else {
      pos.setXYZ(i, 0, 0, 0);
      col.setXYZ(i, 0, 0, 0);
    }
  }
  pos.needsUpdate = true;
  col.needsUpdate = true;
}


// ============================================================================
// 转镜后飞入的多瑙河级穿梭机（danube runabout）
// 完全按原片 33.3~36.6s 的节奏：先在远处 DS9 旁只有一个小点 → 沿弧线向右下前景加速放大
// → 约 36.1s 贴近镜头、翻滚露出机腹与双引擎 → 36.4s 拉出青蓝闪屏卡音乐强峰 → 硬切近景 DS9。
// 路径定义在「相机屏幕空间」(nx,ny 为半屏归一化坐标，depth 为沿视线深度)，舞台局部坐标即相机相对坐标。
// ============================================================================
const SHUTTLE_START = 33.35, SHUTTLE_END = 36.62;
// 关键帧单调三次插值（PCHIP）：位置/朝向都 C1 连续且不过冲，飞得丝滑、不会在弧顶“咔”一下扭头
const SHUTTLE_T = [33.35, 34.20, 35.00, 35.55, 35.85, 36.02, 36.16, 36.28, 36.40, 36.52];
const SHUTTLE_NX = [0.10, 0.28, 0.46, 0.62, 0.66, 0.56, 0.38, 0.12, -0.16, -0.48];
const SHUTTLE_NY = [-0.14, -0.18, -0.24, -0.32, -0.40, -0.36, -0.28, -0.16, 0.0, 0.18];
const SHUTTLE_DZ = [5200, 3200, 1600, 760, 390, 200, 110, 70, 52, 42];
// 船头朝向（屏幕系：yaw +右 / -左，pitch +上 / -下），掠过时从右侧贴近并平滑转左上，不钻到镜头正下方
const SHUTTLE_YAW = [0.20, 0.30, 0.24, 0.08, -0.08, -0.28, -0.50, -0.68, -0.78, -0.84];
const SHUTTLE_PIT = [-0.04, -0.10, -0.10, -0.04, 0.08, 0.20, 0.30, 0.38, 0.42, 0.44];
// 调姿工具：绕飞船自身三轴的微调（弧度）。飞行方向始终 = 轨迹切线（机头 +Z 永远沿速度方向，平滑转向）
const SHUTTLE_TRIM = { yaw: 0, pitch: 0.0124, roll: 1.36606 };
const SHUTTLE_TUNE = {
  on: false, built: false, group: null, rings: [], overlay: null,
  slider: null, timeEl: null, out: null, playBtn: null,
  dragging: null, lastCam: null, baseQ: null, pos: null,
  keyHandler: null, moveHandler: null, upHandler: null, downHandler: null,
};
// 逐帧检查进度条（I 开关；鼠标靠近屏幕底部才显示；O 导出当前帧到桌面）
const SCRUB_FPS = 24;
const SCRUB = {
  on: false, built: false, el: null, slider: null, info: null, playBtn: null, toast: null,
  near: false, hover: false, dragging: false, busy: false,
  keyHandler: null, moveHandler: null, upHandler: null,
};


function pchipSlopes(ts, vs) {
  const n = ts.length, d = [], m = new Array(n);
  for (let i = 0; i < n - 1; i++) d[i] = (vs[i + 1] - vs[i]) / (ts[i + 1] - ts[i]);
  m[0] = d[0]; m[n - 1] = d[n - 2];
  for (let i = 1; i < n - 1; i++) {
    if (d[i - 1] * d[i] <= 0) { m[i] = 0; continue; }
    const h0 = ts[i] - ts[i - 1], h1 = ts[i + 1] - ts[i];
    const w1 = 2 * h1 + h0, w2 = h1 + 2 * h0;
    m[i] = (w1 + w2) / (w1 / d[i - 1] + w2 / d[i]);
  }
  return m;
}
const SHUTTLE_M = [SHUTTLE_NX, SHUTTLE_NY, SHUTTLE_DZ, SHUTTLE_YAW, SHUTTLE_PIT].map((arr) => pchipSlopes(SHUTTLE_T, arr));
function pchipEval(vs, ms, t) {
  const ts = SHUTTLE_T, n = ts.length;
  if (t <= ts[0]) return vs[0];
  if (t >= ts[n - 1]) return vs[n - 1];
  let i = 0;
  while (i < n - 2 && t > ts[i + 1]) i++;
  const h = ts[i + 1] - ts[i], u = (t - ts[i]) / h;
  const u2 = u * u, u3 = u2 * u;
  const h00 = 2 * u3 - 3 * u2 + 1, h10 = u3 - 2 * u2 + u, h01 = -2 * u3 + 3 * u2, h11 = u3 - u2;
  return h00 * vs[i] + h10 * h * ms[i] + h01 * vs[i + 1] + h11 * h * ms[i + 1];
}
function shuttleAt(t) {
  const tc = clamp(t, SHUTTLE_START, SHUTTLE_END);
  const nx = pchipEval(SHUTTLE_NX, SHUTTLE_M[0], tc);
  const ny = pchipEval(SHUTTLE_NY, SHUTTLE_M[1], tc);
  const depth = Math.max(30, pchipEval(SHUTTLE_DZ, SHUTTLE_M[2], tc));
  const yaw = pchipEval(SHUTTLE_YAW, SHUTTLE_M[3], tc);
  const pitch = pchipEval(SHUTTLE_PIT, SHUTTLE_M[4], tc);
  return { nx, ny, depth, yaw, pitch };
}

function updateShuttle(S0, t, cam) {
  const rig = S0.shuttleRig, tr = S0.shuttleTrail;
  if (!rig) return;
  const active = t >= SHUTTLE_START && t < CUT_T;
  if (!active) {
    rig.visible = false;
    if (tr?.mesh) tr.mesh.visible = false;
    return;
  }
  rig.visible = true;
  const fwd = vnorm(vsub(cam.look, cam.pos));
  let right = vcross(fwd, [0, 1, 0]);
  if (Math.hypot(right[0], right[1], right[2]) < 0.1) right = [1, 0, 0];
  right = vnorm(right);
  const up = vnorm(vcross(right, fwd));
  const aspect = 16 / 9;
  const basis = { fwd, right, up, fov: cam.fov, aspect };
  const relToLocal = (rel) => {
    const halfH = Math.tan((basis.fov * Math.PI / 180) / 2) * rel.depth;
    const halfW = halfH * basis.aspect;
    // 舞台局部坐标=影片世界坐标（相机位于 cam.pos，只是舞台根整体平移了 -cam.pos），所以要加回 cam.pos
    return vadd(cam.pos, vadd(vadd(vscale(basis.fwd, rel.depth), vscale(basis.right, rel.nx * halfW)), vscale(basis.up, rel.ny * halfH)));
  };

  const rel = shuttleAt(t);
  const p = relToLocal(rel);
  rig.position.set(p[0], p[1], p[2]);
  // 铁律：机头(+Z)必须沿真实飞行轨迹的切线方向飞（由位置对时间的中心差分得到，PCHIP 保证平滑转向），
  // 不允许脱离运动方向“侧着飞”；SHUTTLE_TRIM 只在此基础上叠加绕自身三轴的调姿量
  const poseAt = (tt) => {
    const rr = shuttleAt(tt);
    const pp = relToLocal(rr);
    const h = 0.035;
    const pa = relToLocal(shuttleAt(Math.max(SHUTTLE_START, tt - h)));
    const pb = relToLocal(shuttleAt(Math.min(SHUTTLE_END, tt + h)));
    let dir = vsub(pb, pa);
    if (Math.hypot(dir[0], dir[1], dir[2]) < 1e-4) dir = fwd;
    dir = vnorm(dir);
    _flyTmpObj.position.set(pp[0], pp[1], pp[2]);
    _flyTmpObj.up.set(0, 1, 0);
    _flyTmpObj.lookAt(pp[0] + dir[0], pp[1] + dir[1], pp[2] + dir[2]);
    const qBase = _flyTmpObj.quaternion.clone();
    _flyTmpObj.rotateX(SHUTTLE_TRIM.pitch);
    _flyTmpObj.rotateY(SHUTTLE_TRIM.yaw);
    _flyTmpObj.rotateZ(SHUTTLE_TRIM.roll);
    const q = _flyTmpObj.quaternion.clone();
    return { p: pp, q, qBase, depth: rr.depth };
  };
  const pose = poseAt(t);
  rig.quaternion.copy(pose.q);
  rig.scale.setScalar(3.0);
  S0.shuttlePose = pose;
  SHUTTLE_TUNE.lastCam = cam;
  SHUTTLE_TUNE.pos = pose.p;
  SHUTTLE_TUNE.baseQ = pose.qBase;
  if (SHUTTLE_TUNE.on) syncShuttleTuner(S0, t);

  for (let i = 0; i < S0.shuttleGlows.length; i++) {
    const g = S0.shuttleGlows[i];
    g.material.opacity = (i === S0.shuttleGlows.length - 1 ? 0.30 : 0.92) * (0.8 + 0.2 * Math.sin(t * 30 + i));
  }
  updateShuttleTrail(S0, { poseAt, right, up }, t);
}

function updateShuttleTrail(S0, ctx, t) {
  const tr = S0?.shuttleTrail;
  if (!tr?.mesh) return;
  const mesh = tr.mesh;
  const engines = S0.shuttleEngineLocals;
  if (!ctx || !engines?.length || t < SHUTTLE_START || t >= CUT_T) {
    mesh.visible = false;
    return;
  }
  const amp = smooth(clamp01((t - 34.9) / 1.25));  // 尾迹随贴近镜头从无到满屏
  if (amp <= 0.01) { mesh.visible = false; return; }
  mesh.visible = true;
  const pos = mesh.geometry.attributes.position;
  const col = mesh.geometry.attributes.color;
  const n = tr.n, cols = tr.cols;
  const histDur = lerp(0.11, 0.46, smooth(clamp01((t - 34.8) / 1.35)));  // 缩短尾迹，转弯时不会拖出一大截硬折线
  const DT = histDur / (n - 1);
  const SC = 3.0;                                   // rig 缩放
  const cur = ctx.poseAt(t);
  const tmp = new THREE.Vector3();
  for (let sk = 0; sk < tr.strips; sk++) {
    const engIdx = sk % engines.length;
    const layer = Math.floor(sk / engines.length);
    const halo = layer > 0;
    const local = engines[Math.min(engIdx, engines.length - 1)];
    // 引擎偏移用当前姿态旋转后固定套在整条历史轨迹上，两条蓝色喷流始终拖在船尾后方
    const off = tmp.set(local.x * SC, local.y * SC, local.z * SC).applyQuaternion(cur.q).clone();
    const base = sk * n * cols;
    for (let i = 0; i < n; i++) {
      const age = i / (n - 1);                     // 0=引擎处 1=最老尾端
      const fresh = 1 - age;
      const tj = Math.max(SHUTTLE_START, t - i * DT);
      const pose = ctx.poseAt(tj);
      // 尾迹尾部缓慢下坠飘散，叠加极轻微的横向扰动（不是笔直硬光柱）
      const drop = Math.pow(age, 1.4) * 0.09 * amp * pose.depth * 0.315 * (halo ? 1.15 : 1.0);
      const sway = Math.sin(age * 7.0 - t * 4.0 + sk * 1.7) * pose.depth * 0.0022 * age;
      const cx = pose.p[0] + off.x - ctx.up[0] * drop + ctx.right[0] * sway;
      const cy = pose.p[1] + off.y - ctx.up[1] * drop + ctx.right[1] * sway;
      const cz = pose.p[2] + off.z - ctx.up[2] * drop + ctx.right[2] * sway;
      // 宽度：喷口收细 → 中段略鼓 → 尾端逐渐收成尖（不再平头截断）
      const nozzle = 0.18 + 0.82 * smooth(clamp01(age * 11));
      const tailTaper = Math.pow(fresh, 0.8);
      const w = (halo
        ? pose.depth * 0.021 * (0.55 + 0.65 * smooth(clamp01(age * 3.5)))
        : pose.depth * 0.0095 * (0.50 + 0.60 * smooth(clamp01(age * 3.5)))) * nozzle * tailTaper;
      // 尾部透明度平滑渐隐（半透明拖尾，末端完全融进背景）
      const fade = halo ? Math.pow(fresh, 1.45) : Math.pow(fresh, 2.0);
      const b = fade * amp * (halo ? 0.36 : (0.68 + 0.09 * Math.sin(t * 38 + engIdx * 2.1)));
      // 根部偏亮青白、尾部过渡到深钴蓝
      const cr = (halo ? 0.035 : lerp(0.04, 0.42, fresh)) * b;
      const cg = (halo ? 0.20 : lerp(0.14, 0.68, fresh)) * b;
      const cb = (halo ? 0.90 : lerp(0.82, 1.0, fresh)) * b;
      for (let k = 0; k < cols; k++) {
        const s = (k / (cols - 1)) * 2 - 1;        // -1..1
        const vi = base + i * cols + k;
        pos.setXYZ(vi, cx + ctx.up[0] * w * s, cy + ctx.up[1] * w * s, cz + ctx.up[2] * w * s);
        // 高斯软边（端点严格为 0），消除硬边/矩形截断
        const f = Math.exp(-s * s * (halo ? 2.4 : 4.2)) * (1 - Math.pow(Math.abs(s), 8));
        col.setXYZ(vi, cr * f, cg * f, cb * f);
      }
    }
  }
  pos.needsUpdate = true;
  col.needsUpdate = true;
}
