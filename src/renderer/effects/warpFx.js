// 曲速表现层（纯视觉，不改玩法）：蓄力前拽 → 拉长消失 → 十字星芒 → 巡航拉丝 → 退出回弹
// 所有参数来自 CONFIG.warpFx（等价 Unity 的 Inspector，运行中可直接改 window.__warpFx.cfg）。
// 约束：光条 / 光刺 / 光晕对象只在构造时创建一次，运行中只改 transform 与 opacity。
import {
  Group, Mesh, PlaneGeometry, BoxGeometry, MeshBasicMaterial,
  CanvasTexture, SRGBColorSpace, AdditiveBlending, DoubleSide, Vector3,
  InstancedMesh, DynamicDrawUsage, Matrix4,
} from 'three';
import { CONFIG } from '../../shared/config.js';

const DEG = Math.PI / 180;
const TMP = new Vector3();
const _streakM = new Matrix4();

// 拉丝代理对象：保留原 Mesh 的 position/scale/userData 读写接口，实际由单个 InstancedMesh 绘制
function makeStreakItem() {
  return {
    position: {
      x: 0, y: 0, z: 0,
      set(x, y, z) { this.x = x; this.y = y; this.z = z; return this; },
      multiplyScalar(k) { this.x *= k; this.y *= k; this.z *= k; return this; },
    },
    scale: {
      x: 1, y: 1, z: 1,
      set(x, y, z) { this.x = x; this.y = y; this.z = z; return this; },
    },
    userData: {},
  };
}
const TMP_R = new Vector3();
const TMP_U = new Vector3();
const TMP_FWD = new Vector3();

/** 径向渐变光斑（核心 + 光环），用于星芒核心与舱体辉光 */
function createGlowTexture(size = 256) {
  const cv = document.createElement('canvas');
  cv.width = cv.height = size;
  const ctx = cv.getContext('2d');
  const c = size / 2;
  const g = ctx.createRadialGradient(c, c, 0, c, c, c);
  g.addColorStop(0.0, 'rgba(255,255,255,1)');
  g.addColorStop(0.12, 'rgba(240,250,255,0.92)');
  g.addColorStop(0.28, 'rgba(175,220,255,0.38)');
  g.addColorStop(0.55, 'rgba(120,185,255,0.12)');
  g.addColorStop(1.0, 'rgba(90,160,255,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  const tex = new CanvasTexture(cv);
  tex.colorSpace = SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/** 细长光刺贴图：横向两端衰减 + 纵向极细，中心最亮 */
function createSpikeTexture(w = 512, h = 64) {
  const cv = document.createElement('canvas');
  cv.width = w;
  cv.height = h;
  const ctx = cv.getContext('2d');
  const g = ctx.createLinearGradient(0, 0, w, 0);
  g.addColorStop(0.0, 'rgba(150,205,255,0)');
  g.addColorStop(0.28, 'rgba(175,220,255,0.10)');
  g.addColorStop(0.45, 'rgba(225,242,255,0.62)');
  g.addColorStop(0.5, 'rgba(255,255,255,1)');
  g.addColorStop(0.55, 'rgba(225,242,255,0.62)');
  g.addColorStop(0.72, 'rgba(175,220,255,0.10)');
  g.addColorStop(1.0, 'rgba(150,205,255,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  const v = ctx.createLinearGradient(0, 0, 0, h);
  v.addColorStop(0.0, 'rgba(0,0,0,0)');
  v.addColorStop(0.42, 'rgba(255,255,255,1)');
  v.addColorStop(0.58, 'rgba(255,255,255,1)');
  v.addColorStop(1.0, 'rgba(0,0,0,0)');
  ctx.globalCompositeOperation = 'destination-in';
  ctx.fillStyle = v;
  ctx.fillRect(0, 0, w, h);
  const tex = new CanvasTexture(cv);
  tex.colorSpace = SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/** 竖梁贴图：中间最宽、上下收成尖的竖直光束，内部有纵向细丝，白心、边缘偏蓝 */
function createBeamTexture(w = 256, h = 1024) {
  const cv = document.createElement('canvas');
  cv.width = w;
  cv.height = h;
  const ctx = cv.getContext('2d');
  const img = ctx.createImageData(w, h);
  const d = img.data;
  const cx = w / 2;
  let seed = 20261204;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
  // 每一列给固定的亮度/宽度/相位/延伸长度 → 束体呈现参差的"撕光"质感
  const colGain = new Float32Array(w);
  const colW = new Float32Array(w);
  const colPhase = new Float32Array(w);
  const colReach = new Float32Array(w);
  for (let x = 0; x < w; x++) {
    const u = (x - cx) / cx;
    const near = Math.exp(-u * u * 3);      // 越靠近中轴越亮
    colGain[x] = (0.28 + 0.72 * near) * (0.55 + 0.45 * rnd());
    colW[x] = 0.68 + 0.5 * rnd();
    colPhase[x] = rnd() * Math.PI * 2;
    colReach[x] = 0.52 + 0.48 * rnd() * (0.55 + 0.45 * near);
  }
  for (let y = 0; y < h; y++) {
    const v = (y - h / 2) / (h / 2);        // -1..1
    const ay = Math.abs(v);
    const env = Math.pow(1 - ay, 1.05);     // 两端收尖
    for (let x = 0; x < w; x++) {
      const u = (x - cx) / cx;
      const halfW = Math.pow(1 - ay * ay, 0.55) * 0.9 * colW[x];
      const uu = u / Math.max(halfW, 0.012);
      if (Math.abs(uu) > 2.8) continue;
      const core = Math.exp(-uu * uu * 3.6);
      const glow = Math.exp(-uu * uu * 0.7) * 0.28;
      // 纵向细丝：条纹明暗交替，形成一条条竖直亮丝
      const fil = 0.5 + 0.5 * Math.abs(Math.sin(v * 26 + colPhase[x] * 4))
        * (0.55 + 0.45 * Math.sin(v * 6.5 + colPhase[x] * 1.7));
      let a = (core + glow) * env * fil * colGain[x];
      // 每列延伸到 colReach 后快速淡出 → 束尾参差
      const reach = colReach[x];
      if (ay > reach - 0.15) a *= clamp01((reach - ay) / 0.15);
      a = Math.min(1, a);
      if (a <= 0.003) continue;
      const i = (y * w + x) * 4;
      const tt = Math.min(1, Math.abs(uu) / 2.6);
      d[i] = 255 - 22 * tt;                  // 核心偏白，边缘带一点点亮紫
      d[i + 1] = 255 - 42 * tt;
      d[i + 2] = 255;
      d[i + 3] = a * 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  const tex = new CanvasTexture(cv);
  tex.colorSpace = SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/** 圆形光晕贴图：核心 / 中层 / 外层三段高斯光晕 + 两道柔和光环，层次分明、边界羽化 */
function createHaloTexture(size = 512) {
  const cv = document.createElement('canvas');
  cv.width = cv.height = size;
  const ctx = cv.getContext('2d');
  const img = ctx.createImageData(size, size);
  const d = img.data;
  const c = size / 2;
  for (let y = 0; y < size; y++) {
    const dy = (y - c) / c;
    for (let x = 0; x < size; x++) {
      const dx = (x - c) / c;
      const r = Math.hypot(dx, dy);
      if (r >= 1) continue;
      let a = 0.55 * Math.exp(-Math.pow(r / 0.10, 2))
        + 0.26 * Math.exp(-Math.pow(r / 0.24, 2))
        + 0.13 * Math.exp(-Math.pow(r / 0.45, 2))
        + 0.06 * Math.exp(-Math.pow(r / 0.72, 2));
      // 两道柔和光环：让层次"看得出来"但不是硬边圆盘
      a += 0.05 * Math.exp(-Math.pow((r - 0.26) / 0.035, 2));
      a += 0.03 * Math.exp(-Math.pow((r - 0.46) / 0.040, 2));
      a *= 1 - clamp01((r - 0.85) / 0.15);   // 最外缘羽化到 0
      if (a <= 0.003) continue;
      const i = (y * size + x) * 4;
      const tt = Math.pow(clamp01(r / 0.85), 1.1);
      d[i] = 215 - 130 * tt;                 // 内层淡蓝紫 → 外层青灰紫（一点点亮紫）
      d[i + 1] = 228 - 138 * tt;
      d[i + 2] = 255 - 95 * tt;
      d[i + 3] = Math.min(1, a) * 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  const tex = new CanvasTexture(cv);
  tex.colorSpace = SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/** 退出曲速速度拖尾：近船端最亮，向外迅速衰减 + 横向柔化（u 沿长度 0→1） */
function createTrailTexture(w = 512, h = 64) {
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  const ctx = cv.getContext('2d');
  const g = ctx.createLinearGradient(0, 0, w, 0);
  g.addColorStop(0.0, 'rgba(235,246,255,1)');
  g.addColorStop(0.12, 'rgba(205,232,255,0.82)');
  g.addColorStop(0.35, 'rgba(165,212,255,0.34)');
  g.addColorStop(0.7, 'rgba(130,185,255,0.10)');
  g.addColorStop(1.0, 'rgba(110,165,255,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  const v = ctx.createLinearGradient(0, 0, 0, h);
  v.addColorStop(0.0, 'rgba(0,0,0,0)');
  v.addColorStop(0.34, 'rgba(255,255,255,1)');
  v.addColorStop(0.5, 'rgba(255,255,255,1)');
  v.addColorStop(0.66, 'rgba(255,255,255,1)');
  v.addColorStop(1.0, 'rgba(0,0,0,0)');
  ctx.globalCompositeOperation = 'destination-in';
  ctx.fillStyle = v;
  ctx.fillRect(0, 0, w, h);
  const tex = new CanvasTexture(cv);
  tex.colorSpace = SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/** 放射细针贴图：大量从中心射出的极细光线（多数短、少数长），中间亮、针尖淡出 */
function createNeedlesTexture(size = 512) {
  const cv = document.createElement('canvas');
  cv.width = cv.height = size;
  const ctx = cv.getContext('2d');
  const c = size / 2;
  let seed = 9071987;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
  ctx.globalCompositeOperation = 'lighter';
  const drawRay = (ang, r0, r1, a0, lw) => {
    const x0 = c + Math.cos(ang) * r0, y0 = c + Math.sin(ang) * r0;
    const x1 = c + Math.cos(ang) * r1, y1 = c + Math.sin(ang) * r1;
    const g = ctx.createLinearGradient(x0, y0, x1, y1);
    g.addColorStop(0.0, `rgba(225,244,255,${a0})`);
    g.addColorStop(0.35, `rgba(200,232,255,${a0 * 0.55})`);
    g.addColorStop(1.0, 'rgba(170,215,255,0)');
    ctx.strokeStyle = g;
    ctx.lineWidth = lw;
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
    ctx.stroke();
  };
  // 短针：数量多、贴近核心，形成"刺"的密度
  for (let i = 0; i < 260; i++) {
    const ang = rnd() * Math.PI * 2;
    const r0 = c * (0.02 + rnd() * 0.05);
    const r1 = r0 + c * (0.10 + Math.pow(rnd(), 2.1) * 0.40);
    drawRay(ang, r0, r1, 0.35 + rnd() * 0.45, 0.5 + rnd() * 1.2);
  }
  // 长针：少量伸得更远，亮度更低
  for (let i = 0; i < 30; i++) {
    const ang = (i / 30) * Math.PI * 2 + (rnd() - 0.5) * 0.22;
    const r0 = c * 0.04;
    const r1 = r0 + c * (0.45 + rnd() * 0.45);
    drawRay(ang, r0, r1, 0.12 + rnd() * 0.16, 0.5 + rnd() * 0.9);
  }
  // 水平方向额外加密：参考图横向的细针更多、更长
  for (let i = 0; i < 26; i++) {
    const side = i % 2 === 0 ? 0 : Math.PI;
    const ang = side + (rnd() - 0.5) * 0.30;
    const r0 = c * 0.03;
    const r1 = r0 + c * (0.35 + rnd() * 0.35);
    drawRay(ang, r0, r1, 0.18 + rnd() * 0.22, 0.5 + rnd() * 0.8);
  }
  const tex = new CanvasTexture(cv);
  tex.colorSpace = SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

const easeOut = (x) => 1 - Math.pow(1 - Math.max(0, Math.min(1, x)), 2.2);
const easeOutCubic = (x) => 1 - Math.pow(1 - Math.max(0, Math.min(1, x)), 3);
const clamp01 = (x) => Math.max(0, Math.min(1, x));

// 多舰共用同一套曲速纹理：每艘编队舰一个 WarpFx 实例时，不再重复生成 canvas 贴图
const TEX_CACHE = new Map();
const cachedTex = (key, make) => {
  if (!TEX_CACHE.has(key)) TEX_CACHE.set(key, make());
  return TEX_CACHE.get(key);
};

export class WarpFx {
  constructor({ scene, camera, shipRoot, cfg = CONFIG.warpFx, manageCamera = true, bodyOnly = false, bodyLength = 0 }) {
    this.scene = scene;
    this.camera = camera;
    this.shipRoot = shipRoot;
    this.cfg = cfg;
    this.bodyLength = bodyLength > 0 ? bodyLength : 320;
    // false = 只做视觉（编队舰复用同款特效），不改主相机的 FOV / 远裁剪 / 机位
    this.manageCamera = manageCamera !== false;
    // true = 编队舰：曲速期间只跟随舰体（保持可见、不拉伸/不飞走/不拉丝/不闪光）
    this.bodyOnly = bodyOnly === true;

    this.state = 'idle';     // idle | engaging | launching | flash | cruising | exitIncoming | arriving | exiting
    this.t = 0;              // 当前阶段已过时间
    this.launchT = 0;
    this.postT = 0;             // 飞走后的等待（闪光 → 镜头跟上）
    this.flashSpawned = false;
    this.flashLocal = new Vector3(); // 飞走瞬间的星芒位置（舰体本地坐标，随舰体锚定，拖视角不跑偏）
    this.burstLocal = new Vector3(); // 当前星芒的舰体本地坐标
    this._anchorOffset = new Vector3(); // 当前视觉位移（拉伸锚点补偿/滑入偏移）：星芒锚定要扣掉它
    // 玩家本舰：飞走瞬间星芒的固定锚点（定格镜头坐标系下的位置）。
    // 进入曲速后物理位置立刻按曲速飞走，不能再拿实时 shipRoot.position 当星芒锚点。
    this._flashBasePos = new Vector3();
    this.dropT = -1;
    this.exitStretching = false;
    this.arriveBurstDone = false;
    this.burstT = -1;
    this.burstDur = 0;
    this.burstGrow = 0.12;
    this.camWorld = null;      // 本帧相机世界坐标（参考）
    this.holdCam = null;       // 启动时冻结的相机世界坐标
    this.holdQuat = null;      // 启动时冻结的相机朝向
    this.holdCamCur = null;    // 启动机位（带侧移）的当前冻结值
    this.holdQuatCur = null;
    this.streakPending = false; // 切回追尾后再亮拉丝
    this.farNow = CONFIG.camera.far;
    this.fovNow = CONFIG.camera.fovDeg;
    this.interiorMode = false;  // 室内视角：不拉伸/不飞走，改成拉丝慢慢拉长

    this._buildBurst();
    this._buildStreaks();
    this._buildExitTrail();
    this._setShip(1, true);
  }

  get active() { return this.state !== 'idle'; }

  /**
   * 室内视角开关。室内时：
   * 1) 拉丝参与深度测试 → 被座舱壁挡住，只能从窗户看到外面；室外保持原来的“永远最前”观感
   * 2) 拉丝体积按固定的较远距离算 → 不会生成在座舱里面
   */
  setInteriorMode(on) {
    const was = this.interiorMode;
    this.interiorMode = !!on;
    if (this.streakMat) {
      // 室内：参与深度测试（被舱壁挡住，只从窗户看到）；室外：保持原来的“永远最前”观感
      this.streakMat.depthTest = this.interiorMode;
      this.streakMat.needsUpdate = true;
    }
    // 曲速途中切室内/室外：按新视角的等效体积重排拉丝（否则会穿进座舱 / 全落在镜头外）
    const warping = this.state === 'engaging' || this.state === 'launching'
      || this.state === 'flash' || this.state === 'cruising';
    if (warping && was !== this.interiorMode) {
      this._lastStreakScale = -1;
      this.streakGroup.position.copy(this.shipRoot.position);
      this.streakGroup.quaternion.copy(this.shipRoot.quaternion);
      this._vol = this.interiorMode
        ? this._volForInterior()
        : this._volFor(Math.max(300, this.shipRoot.position.length()));
      for (const m of this.streaks) this._respawnStreak(m, true);
      this._syncStreaks();
      if (this.state === 'cruising') this.streakGroup.visible = true;
    } else if (this.interiorMode) {
      this.streakGroup.position.copy(this.shipRoot.position);
      this.streakGroup.quaternion.copy(this.shipRoot.quaternion);
      this._vol = this._volFor(this._interiorDist());
    }
  }

  /** 室内时拉丝体积用的“等效相机距离”（座舱贴着舰体中心，不能用真实距离，否则拉丝全生成在舱内） */
  _interiorDist() {
    return this.cfg.streaks?.interiorDist_m ?? 1200;
  }

  /**
   * 室内拉丝体积：在等效距离体积的基础上，把整段往前推，
   * 保证最近的光条也在舱前 interiorAhead_m 米之外 —— 不会贴着镜头生成、看起来像插进舱里。
   */
  _volForInterior() {
    const v = this._volFor(this._interiorDist());
    const ahead = this.cfg.streaks?.interiorAhead_m ?? 40;
    const span = Math.max(1, v.zFront - v.zBack);
    v.zBack = ahead;
    v.zFront = ahead + span;
    return v;
  }

  /** 室内启动：把拉丝摆到舱外、从很短的线开始，等音效放完拉到最长 */
  _prepInteriorStreaks() {
    this._vol = this._volForInterior();
    this.streakGroup.visible = true;
    this.streakGroup.position.copy(this.shipRoot.position);
    this.streakGroup.quaternion.copy(this.shipRoot.quaternion);
    for (const m of this.streaks) {
      this._respawnStreak(m, true);
      m.userData.fullLen = m.scale.z;
      m.userData.fullW = m.scale.x;
      m.scale.set(m.scale.x, m.scale.x, Math.max(0.001, m.scale.z * 0.04));
    }
    this.streakMat.opacity = 0;
    this._syncStreaks();
  }

  /**
   * 室内启动段：人一直留在座舱里，不拉伸、不飞走、不闪十字星芒；
   * 白色拉丝随进入音效慢慢拉长，音效结束刚好拉到最长，然后直接接正常巡航效果。
   */
  _updateInteriorEngage(dt) {
    const cfg = this.cfg;
    const c = cfg.camera ?? {};
    // 与室外启动完全同长：charge + stretch + launch ≈ 进入音效时长
    const total = Math.max(0.2, (cfg.charge_s ?? 0.6) + (cfg.stretch_s ?? 0.95) + (c.launch_s ?? 0.45));
    const p = clamp01(this.t / total);
    const g = easeOut(p);
    this.streakGroup.position.copy(this.shipRoot.position);
    this.streakGroup.quaternion.copy(this.shipRoot.quaternion);
    for (const m of this.streaks) {
      const full = m.userData.fullLen ?? m.scale.z;
      m.userData.fullLen = full;
      const w = m.userData.fullW ?? m.scale.x;
      m.scale.set(w, w, Math.max(0.001, full * (0.04 + 0.96 * g)));
    }
    this.streakMat.opacity += (cfg.streaks.opacity - this.streakMat.opacity) * Math.min(1, dt / 0.25);
    if (this.t >= total) {
      // 拉满即进入巡航：镜头一直在座舱里，不需要再等闪光/切镜
      this.state = 'cruising';
      this.t = 0;
      this.streakPending = true;
      this.onEngaged?.();
      this.shipRoot.scale.set(1, 1, 1);
      this.shipRoot.visible = true;
    }
  }

  // ---------------------------------------------------------------- 构建（只做一次）
  _buildBurst() {
    const glowTex = cachedTex('warp-glow-256', () => createGlowTexture(256));
    const spikeTex = cachedTex('warp-spike', () => createSpikeTexture());

    const group = new Group();
    group.name = 'warpBurst';
    group.visible = false;
    group.renderOrder = 40;
    this.scene.add(group);

    const noDepth = {
      transparent: true, blending: AdditiveBlending, depthTest: false, depthWrite: false,
      toneMapped: false, side: DoubleSide, fog: false,
    };
    const quad = new PlaneGeometry(1, 1);

    // 1) 圆形多层光晕（最底层，饱满圆形、层次分明）
    this.haloMat = new MeshBasicMaterial({ ...noDepth, map: createHaloTexture(), color: 0xffffff, opacity: 0 });
    this.halo = new Mesh(quad, this.haloMat);
    group.add(this.halo);

    // 2) 放射细针（大量极细光线，缓慢旋转）
    this.needlesMat = new MeshBasicMaterial({ ...noDepth, map: cachedTex('warp-needles', () => createNeedlesTexture()), color: 0xdcdeff, opacity: 0 });
    this.needles = new Mesh(quad, this.needlesMat);
    group.add(this.needles);

    // 3) 竖直光束（全长 = 横刺 ×2，中间宽、两端收尖）
    this.beamMat = new MeshBasicMaterial({ ...noDepth, map: cachedTex('warp-beam', () => createBeamTexture()), color: 0xe8e6ff, opacity: 0 });
    this.beam = new Mesh(quad, this.beamMat);
    group.add(this.beam);

    // 4) 横向光刺（长度 = 竖梁 / 2）
    this.spikeMat = new MeshBasicMaterial({ ...noDepth, map: spikeTex, color: 0xe4e2ff, opacity: 0 });
    this.spike = new Mesh(quad, this.spikeMat);
    group.add(this.spike);

    // 5) 核心亮点（略竖长）
    this.coreMat = new MeshBasicMaterial({ ...noDepth, map: glowTex, color: 0xf4f1ff, opacity: 0 });
    this.core = new Mesh(quad, this.coreMat);
    group.add(this.core);

    this.burstGroup = group;
  }

  _buildStreaks() {
    const cfg = this.cfg.streaks;
    const geo = new BoxGeometry(1, 1, 1);
    this.streakMat = new MeshBasicMaterial({
      color: cfg.color ?? 0xdfe3e8, transparent: true, opacity: 0,
      blending: AdditiveBlending, depthTest: false, depthWrite: false, toneMapped: false, fog: false,
    });
    const group = new Group();
    group.name = 'warpStreaks';
    group.visible = false;
    group.renderOrder = 8;
    this.scene.add(group);

    // 所有拉丝合并成一个 InstancedMesh（每艘一个 draw call，而不是 60 个）：
    // 大舰队 96 艘同时曲速时从 5760 次 draw call 降到 96 次，解决舰队曲速整体掉帧。
    const inst = new InstancedMesh(geo, this.streakMat, Math.max(1, cfg.count));
    inst.instanceMatrix.setUsage(DynamicDrawUsage);
    inst.frustumCulled = false;
    inst.renderOrder = 8;
    inst.count = cfg.count;
    group.add(inst);
    this.streakMesh = inst;

    this.streaks = [];
    this._vol = this._volFor(this.cfg.streaks.refDist_m ?? 800);
    this._lastStreakScale = -1;
    for (let i = 0; i < cfg.count; i++) {
      const m = makeStreakItem();
      m.userData.k = 0.75 + Math.random() * 0.5;   // 各自速度系数
      this._respawnStreak(m, true);
      this.streaks.push(m);
    }
    this.streakGroup = group;
    this._syncStreaks();
  }

  /** 把代理对象的位置/缩放写进 InstancedMesh 实例矩阵（每帧状态改完后调用一次） */
  _syncStreaks() {
    const inst = this.streakMesh;
    if (!inst) return;
    const list = this.streaks;
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      _streakM.makeScale(m.scale.x, m.scale.y, m.scale.z);
      _streakM.setPosition(m.position.x, m.position.y, m.position.z);
      inst.setMatrixAt(i, _streakM);
    }
    inst.instanceMatrix.needsUpdate = true;
  }

  /** 退出曲速速度拖尾：沿船头方向延伸的两片交叉加色光带（只在编队舰退出动画里显示） */
  _buildExitTrail() {
    const tex = cachedTex('warp-exit-trail', () => createTrailTexture());
    const mat = new MeshBasicMaterial({
      map: tex, color: 0xdcefff, transparent: true, opacity: 0,
      blending: AdditiveBlending, depthTest: false, depthWrite: false,
      toneMapped: false, side: DoubleSide, fog: false,
    });
    this.trailMat = mat;
    // 两片几何都从 z=0 沿 +Z 延伸 1 个单位（舰体本地坐标；+Z 为船头方向）
    const gV = new PlaneGeometry(1, 1);
    gV.translate(-0.5, 0, 0);
    gV.rotateY(-Math.PI / 2);          // 原 -X→-Z（长度向船尾），Y 保持（宽度）→ 竖直片
    const gH = new PlaneGeometry(1, 1);
    gH.translate(-0.5, 0, 0);
    gH.rotateX(-Math.PI / 2);
    gH.rotateY(-Math.PI / 2);          // 原 -X→-Z（长度向船尾），Y→X（宽度）→ 水平片
    const group = new Group();
    group.name = 'warpExitTrail';
    group.visible = false;
    group.renderOrder = 39;
    const v = new Mesh(gV, mat);
    const h = new Mesh(gH, mat);
    group.add(v, h);
    this.scene.add(group);
    this.trailGroup = group;
  }

  /** 速度拖尾摆到舰体本地坐标：从舰体处沿 -Z（船尾后方）延伸 length */
  _placeTrail(length, width, opacity) {
    if (!this.trailGroup) return;
    if (opacity <= 0.002) { this.trailGroup.visible = false; return; }
    this.trailGroup.visible = true;
    this.trailGroup.position.copy(this.shipRoot.position);
    this.trailGroup.quaternion.copy(this.shipRoot.quaternion);
    const meshes = this.trailGroup.children;
    meshes[0].scale.set(1, width, length);
    meshes[1].scale.set(width, 1, length);
    this.trailMat.opacity = opacity;
  }

  /** 按相机距离算出当前拉丝体积（避免拉近/拉远时穿帮） */
  _volFor(dist) {
    const c = this.cfg.streaks;
    const s = Math.max(0.35, Math.min(6, dist / (c.refDist_m ?? 800)));
    return {
      s,
      zFront: c.zFront_m * s,
      zBack: -Math.max(-c.zBack_m, dist * (c.zBackK ?? 0.8)),
      spreadX: c.spreadX_m * s,
      spreadY: c.spreadY_m * s,
      width: c.width_m * s,
      minLen: c.minLen_m * s,
      maxLen: c.maxLen_m * s,
      speed: c.speed_mps * s,
    };
  }

  /** 把一条拉丝放到飞船周围的立体区域里（船体系，+Z 为船头） */
  _respawnStreak(m, cold) {
    const v = this._vol;
    const z = cold
      ? v.zBack + Math.random() * (v.zFront - v.zBack)
      : v.zFront - Math.random() * 150 * v.s;
    m.position.set(
      (Math.random() - 0.5) * 2 * v.spreadX,
      (Math.random() - 0.5) * 2 * v.spreadY,
      z,
    );
    this._shapeStreak(m);
  }

  _shapeStreak(m) {
    const v = this._vol;
    // 越靠近船尾（z 越小）越长 → 由短变长
    const t = clamp01((m.position.z - v.zBack) / (v.zFront - v.zBack));
    const len = v.minLen + (v.maxLen - v.minLen) * (1 - t);
    m.scale.set(v.width, v.width, len);
  }

  // ---------------------------------------------------------------- 状态切换
  engage() {
    if (this.state === 'engaging' || this.state === 'launching'
      || this.state === 'flash' || this.state === 'cruising') return;
    // 上一轮退出动画（就绪/滑回）还没走完就再次开曲速：直接硬重置，别让残留拖尾/星芒串场
    if (this.state !== 'idle') this._hardResetVisual();
    this.state = 'engaging';
    this.t = 0;
    this.launchT = 0;
    this.holdCam = null;
    this.holdQuat = null;
    this.holdCamCur = null;
    this.holdQuatCur = null;
    this._setShip(1, true);
    // 退出过程中再开曲速：必须清掉上一轮残留的拉丝，否则长条会冻在屏幕上
    this.streakGroup.visible = false;
    this.streakMat.opacity = 0;
    this.burstT = -1;
    this.burstGroup.visible = false;
    this.trailGroup.visible = false;
    this.trailMat.opacity = 0;
    // 室内启动：不走“拉伸/飞走”，从一束短拉丝开始慢慢拉长
    if (this.interiorMode) this._prepInteriorStreaks();
  }

  /** 直接进入曲速巡航态（战役开场本来就在曲速里，不播蓄力/拉长/飞走） */
  startCruising() {
    this._hardResetVisual();
    this.state = 'cruising';
    this.t = 0;
    this.streakPending = true;
    this._setShip(1, true);
  }

  /** 清掉所有渐隐特效并把船体恢复到“正常可见常长”，不切换状态 */
  _hardResetVisual() {
    this.t = 0;
    this.launchT = 0;
    this.postT = 0;
    this.flashSpawned = false;
    this.dropT = -1;
    this.exitStretching = false;
    this.arriveBurstDone = false;
    this.holdCam = null;
    this.holdQuat = null;
    this.holdCamCur = null;
    this.holdQuatCur = null;
    this.streakPending = false;
    this.burstT = -1;
    this.burstGroup.visible = false;
    this.streakGroup.visible = false;
    this.streakMat.opacity = 0;
    if (this.trailGroup) { this.trailGroup.visible = false; this.trailMat.opacity = 0; }
    this._pinBase = false;
    this._anchorOffset.set(0, 0, 0);
    this._setShip(1, true);
  }

  /** 开始退出；返回 true 表示确实从曲速状态切了出来（用于触发退出音效） */
  beginExit() {
    if (this.state !== 'engaging' && this.state !== 'launching'
      && this.state !== 'flash' && this.state !== 'cruising') return false;
    if (!this.manageCamera) {
      // 编队舰直接走“拉长滑回”退出段
      this.prepareExitArrival();
      this.beginExitArrival();
      return true;
    }
    this.state = 'exiting';
    this.t = 0;
    this.dropT = -1;
    this.burstT = -1;
    this.burstGroup.visible = false;
    this.holdCam = null;
    this.holdQuat = null;
    this.exitStretching = !this.interiorMode;
    this._setShip(1, true);
    this.fovNow = this.camera.fov;
    // 玩家退出：从高速中退出的瞬间回弹（拉长态一帧内出现，再很快缩回常长）
    if (this.exitStretching) {
      this._setShip(1 + ((this.cfg.exit?.arriveStretch ?? 2.6) - 1) * 0.72, true);
    }
    // 记录每条拉丝的当前长度/宽度作为收缩基准（退出期间不再按位置重算长度）
    for (const m of this.streaks) {
      m.userData.exitLen = m.scale.z;
      m.userData.exitW = m.scale.x;
    }
    return true;
  }

  /** 取消蓄力/拉长（未真正进入曲速） */
  abortEngage() {
    if (this.state !== 'engaging' && this.state !== 'launching'
      && this.state !== 'flash' && this.state !== 'exitIncoming' && this.state !== 'arriving') return;
    this._hardResetVisual();
    this.state = 'idle';
    if (!this.manageCamera && this._basePos) this.shipRoot.position.copy(this._basePos);
  }

  // ---------------------------------------------------------------- 退出曲速：舰队逐舰滑入
  /**
   * 退出曲速触发瞬间：所有编队舰先隐藏（玩家先退出，身边一艘僚舰都没有）；
   * 之后由 exitQueue 每艘间隔 50~100 ms 调 beginExitArrival()，
   * 逐艘从玩家「身后」以拉长态高速冲出来、刹进编队槽位。
   */
  prepareExitArrival() {
    const e = this.cfg.exit ?? {};
    if (this.state === 'exiting' && this.manageCamera) return;
    if (!this._basePos) this._basePos = this.shipRoot.position.clone();
    if (!this._baseQuat) this._baseQuat = this.shipRoot.quaternion.clone();
    this._basePos.copy(this.shipRoot.position);
    this._baseQuat.copy(this.shipRoot.quaternion);
    this._pinBase = false;
    // 如果正在播放启动段（极少见），先把星芒/拉丝清掉
    this.burstT = -1;
    this.burstGroup.visible = false;
    this.streakGroup.visible = false;
    this.streakMat.opacity = 0;
    this.holdCam = null;
    this.holdQuat = null;
    this.arriveBurstDone = false;
    this.state = 'exitIncoming';
    this.t = 0;
    this.arriveDist = (e.arriveDist_m ?? 2600) * Math.max(0.6, Math.min(1.8, this.bodyLength / 320));
    this.arriveStretch = e.arriveStretch ?? 2.6;
    this._anchorOffset.set(0, 0, 0);
    this._setShip(1, false);      // 等待自己的那一轮：舰体隐藏
    if (this.trailGroup) { this.trailGroup.visible = false; this.trailMat.opacity = 0; }
  }

  /** 到点：从「前方拉长态」开始高速滑回编队槽位 */
  beginExitArrival() {
    if (this.state !== 'exitIncoming') this.prepareExitArrival();
    this.state = 'arriving';
    this.t = 0;
    this.arriveBurstDone = false;
  }

  /**
   * 启动镜头导演：蓄力 / 拉长 / 飞走段把相机钉在原地（不追尾）。
   * 传入的是「以飞船所在天体中心为原点」的高精度渲染坐标 camRender
   * （x/y/z = 相机偏移，sx/sy/sz = 飞船偏移）。远域星系绝对坐标 (6e20 m) 的
   * f64 台阶约 131 km，用绝对坐标冻结机位会让镜头一下跳上百公里，
   * 飞船 / 拉丝 / 星芒全飞出画面（表现为"曲速特效没了"）。
   * 返回 true 表示已接管本帧相机，main 需按 camRender 重新摆放飞船。
   */
  holdCamera(camRender, camera = this.camera) {
    if (!this.manageCamera) return false;
    const c = this.cfg.camera ?? {};
    if (!c.freeze) return false;
    if (this.state !== 'engaging' && this.state !== 'launching' && this.state !== 'flash') return false;
    if (!this.holdCam) {
      this.holdCam = new Vector3(camRender.x, camRender.y, camRender.z);
      this.holdQuat = camera.quaternion.clone();
      this.holdCamCur = null;
      this.holdQuatCur = null;
    }
    if (this.state === 'engaging') {
      // 启动机位：从正后方平滑侧移一点（固定机位、不追飞船），
      // 让"沿船头拉伸"真正看得见；结束时沿用这个角度拍飞走。
      const total = (this.cfg.charge_s ?? 0.6) + (this.cfg.stretch_s ?? 0.95);
      const k = easeOut(clamp01(this.t / Math.max(0.1, total)));
      const right = TMP_R.set(1, 0, 0).applyQuaternion(this.holdQuat);
      const upv = TMP_U.set(0, 1, 0).applyQuaternion(this.holdQuat);
      this.holdCamCur = this.holdCam.clone()
        .addScaledVector(right, (c.side_m ?? 560) * k)
        .addScaledVector(upv, (c.sideUp_m ?? 90) * k);
      camera.position.set(0, 0, 0);
      camera.up.copy(upv);
      camera.lookAt(this.shipRoot.position);
      camera.updateMatrixWorld();
      this.holdQuatCur = camera.quaternion.clone();
    } else if (this.holdCamCur) {
      camera.quaternion.copy(this.holdQuatCur);
      camera.updateMatrixWorld();
    } else {
      camera.quaternion.copy(this.holdQuat);
      camera.updateMatrixWorld();
    }
    const frozen = this.holdCamCur ?? this.holdCam;
    camRender.x = frozen.x;
    camRender.y = frozen.y;
    camRender.z = frozen.z;
    return true;
  }

  /** 是否处于"曲速视觉"（含退出前的缓慢拉长段） */
  get warpVisual() {
    return this.state === 'engaging' || this.state === 'launching'
      || this.state === 'flash' || this.state === 'cruising';
  }

  /**
   * 编队舰：在曲速中从编队槽位切到「原地待命」（不参与本次曲速）。
   * 之前处在 engaging/launching/flash（正在做启动动画）的舰会被强制拉回舰体本身。
   */
  parkToIdle() {
    this._hardResetVisual();
    this.state = 'idle';
    if (!this.manageCamera && this._basePos) this.shipRoot.position.copy(this._basePos);
  }

  /**
   * 编队舰（原地待命的成员）：把「基准位姿」钉死在原地（相机相对坐标），
   * 让蓄力/拉长/飞走动画都在原处播放（否则 update 开头会把基准抄成槽位）。
   */
  setPinnedBase(posCamRel, quat) {
    if (!this._basePos) this._basePos = new Vector3();
    if (!this._baseQuat) this._baseQuat = this.shipRoot.quaternion.clone();
    this._basePos.copy(posCamRel);
    if (quat) this._baseQuat.copy(quat);
    this._pinBase = true;
    this.shipRoot.position.copy(this._basePos);
    this.shipRoot.quaternion.copy(this._baseQuat);
  }

  /** 解除钉死：之后基准改回「每帧槽位」 */
  clearPinnedBase() {
    this._pinBase = false;
  }

  /** 飞船本体：沿船头方向整体拉伸（宽度/高度不变），船尾锚定 → 只向船头方向变长 */
  _setShip(stretch, visible) {
    this.shipRoot.visible = visible;
    this.shipRoot.scale.set(1, 1, stretch);
    if (stretch !== 1) {
      TMP.copy(this._forwardWorld()).multiplyScalar((stretch - 1) * (this.cfg.stretchPivot_m ?? 0));
      // 编队舰：拉伸锚点补偿同样基于基准，不累加
      if (!this.manageCamera) this.shipRoot.position.copy(this._basePos).add(TMP);
      else {
        this.shipRoot.position.add(TMP);
        this._anchorOffset.copy(TMP);     // 玩家本舰：记录拉伸补偿，星芒锚点要扣掉它
      }
    } else if (this.manageCamera) {
      this._anchorOffset.set(0, 0, 0);
    }
  }

  /**
   * 飞走瞬间：在飞船"飞出去"的那个远处位置闪一下星芒。
   * 位置按「舰体本地坐标」存储（local = 相对 shipRoot 的偏移），每帧由 shipRoot 位姿重算，
   * 这样玩家拖动视角、舰体移动或镜头切回追尾时星芒都锚在正确的世界位置，不会错位。
   */
  _spawnFlyFlash(local = this.flashLocal) {
    const cfg = this.cfg.burst;
    this.burstLocal.copy(local);
    // 玩家本舰：锚在飞走瞬间记下的固定点（此时物理已进曲速，live shipRoot.position 每帧飞走几千公里，
    // 用它当锚点会把星芒拖到极远处缩成看不见的一点 = "飞走后的星芒没了"）
    const anchorPos = this.manageCamera ? this._flashBasePos : this.shipRoot.position;
    TMP.copy(this.burstLocal).applyQuaternion(this.shipRoot.quaternion).add(anchorPos).sub(this._anchorOffset);
    const dist = TMP.length();
    this.burstK = Math.max(0.35, Math.min(4.8,
      dist / (cfg.refCamDist_m ?? 380) * (cfg.flyK ?? 0.3))) * (cfg.flyScale ?? 1);
    this.burstDur = cfg.flyDur_s ?? 1.0;
    this.burstGrow = cfg.flyGrow_s ?? cfg.grow_s ?? 0.12;
    this.burstT = 0;
    this.burstShrink = true;      // 启动闪光：显示完后渐渐缩小消失
    this.burstHold = cfg.flyHold_s ?? 0.14;
    this.burstGroup.visible = true;
    this.burstGroup.position.copy(TMP);
    this.burstGroup.quaternion.copy(this.camera.quaternion);
  }

  /**
   * 只播放"退出曲速"那一下星芒（集结抵达用）：
   * 与曲速结束时的退出闪光参数、朝向完全一致，只是不加拉丝收尾。
   */
  exitFlashOnly() {
    this.streakGroup.visible = false;
    this.streakMat.opacity = 0;
    this.burstT = -1;
    this.burstGroup.visible = false;
    this._spawnExitFlash();
  }

  /** 退出曲速：在飞船后方生成同样的星芒，慢慢消散（同样按舰体本地坐标锚定） */
  _spawnExitFlash() {
    const cfg = this.cfg.burst;
    // 用星芒锚点（舰体位置）到相机的距离算大小，不看旧船长偏移
    const dist = this.shipRoot.position.length();
    const behind = Math.min(cfg.behind_m ?? 420, dist * 0.55);
    const camDist = Math.max(dist - behind, 30);
    this.burstK = Math.max(0.2, Math.min(5, camDist / (cfg.refCamDist_m ?? 380)));
    this.burstDur = cfg.exitDur_s ?? 1.4;
    this.burstGrow = cfg.exitGrow_s ?? cfg.grow_s ?? 0.12;
    this.burstT = 0;
    this.burstShrink = false;     // 退出闪光：整体往外放光并淡出
    this.burstHold = cfg.hold_s ?? 0.38;
    this.burstGroup.visible = true;
    // 船体系偏移（船尾后方 + 略微向下）；实际位置在 _updateBurst 每帧按 shipRoot 重算
    this.burstLocal.set(0, cfg.yOffset_m ?? 0, -behind);
    TMP.copy(this.burstLocal).applyQuaternion(this.shipRoot.quaternion);
    this.burstGroup.position.copy(this.shipRoot.position).sub(this._anchorOffset).add(TMP);
    this.burstGroup.quaternion.copy(this.camera.quaternion);
  }

  /** 星芒完整生命周期：快速闪出 → 保持 → 整体往外放光并淡出（约 1.4 s 内从出现到消失） */
  _updateBurst(dt) {
    if (this.burstT < 0) return;
    const cfg = this.cfg.burst;
    this.burstT += dt;
    const t = this.burstT;
    const dur = this.burstDur;
    if (t >= dur) {
      this.burstT = -1;
      this.burstGroup.visible = false;
      return;
    }
    // 位置锚在舰体本地偏移上：拖视角 / 舰体移动 / 镜头从定格切回追尾都不会错位。
    // 玩家本舰的启动星芒（burstShrink）：锚在飞走瞬间的固定点（物理曲速一开跑 shipRoot 就飞走了，不能跟）。
    TMP.copy(this.burstLocal).applyQuaternion(this.shipRoot.quaternion);
    if (this.manageCamera && this.burstShrink) {
      this.burstGroup.position.copy(this._flashBasePos).sub(this._anchorOffset).add(TMP);
    } else {
      this.burstGroup.position.copy(this.shipRoot.position).sub(this._anchorOffset).add(TMP);
    }
    this.burstGroup.quaternion.copy(this.camera.quaternion);

    const grow = Math.max(0.03, this.burstGrow);
    const hold = Math.min(this.burstHold ?? cfg.hold_s ?? 0.35, dur * 0.5);
    const rise = clamp01(t / grow);
    const fade = clamp01((t - hold) / Math.max(0.02, dur - hold));
    const shrinkMode = !!this.burstShrink;
    // 启动：显示完后渐渐缩小消失；退出：整体往外放光并淡出
    const sf = shrinkMode
      ? 1 - 0.95 * Math.pow(fade, 1.1)
      : 1 + (cfg.expand ?? 0.55) * fade;
    const op = easeOut(rise) * (shrinkMode ? (1 - Math.pow(fade, 2)) : Math.pow(1 - fade, 1.5));
    const pop = 0.55 + 0.45 * easeOut(rise);                 // 出现时的弹入
    const k = this.burstK ?? 1;

    // 圆形多层光晕：饱满、圆、层次分明（略竖向拉长，接近参考图的椭圆晕）
    const hs = (cfg.halo_m ?? 170) * k * sf * pop;
    this.halo.scale.set(hs, hs * 1.12, 1);
    this.haloMat.opacity = op * 0.8;

    // 放射细针：缓慢旋转
    this.needles.rotation.z = t * (cfg.needleSpin_deg ?? 9) * DEG;
    const ns = (cfg.needle_m ?? 240) * k * sf * (0.8 + 0.2 * easeOut(rise));
    this.needles.scale.set(ns, ns, 1);
    this.needlesMat.opacity = op * (1 - 0.3 * fade);

    // 竖直光束：全长 = 横刺 ×2；启动时随整体缩小，退出时长度基本保持
    const beamLen = (cfg.length_m ?? 320) * k * (0.9 + 0.1 * easeOut(rise))
      * (shrinkMode ? sf : (1 - 0.08 * fade));
    const bwf = shrinkMode ? sf : pop;
    this.beam.scale.set((cfg.width_m ?? 50) * k * bwf, beamLen, 1);
    this.beamMat.opacity = op;

    // 横向光刺：长度 = 竖梁 / 2
    const swf = shrinkMode ? sf : pop;
    const spikeLen = (cfg.spike_m ?? 160) * k * swf * (1 - 0.05 * fade);
    this.spike.scale.set(spikeLen, (cfg.spikeW_m ?? 14) * k * swf, 1);
    this.spikeMat.opacity = op * 0.9;

    // 核心：略竖长的亮核
    const coreS = (cfg.core_m ?? 60) * k * (0.6 + 0.4 * easeOut(rise))
      * (shrinkMode ? sf : (1 - 0.25 * fade));
    this.core.scale.set(coreS * 0.8, coreS * 1.25, 1);
    this.coreMat.opacity = op;
  }

  // ---------------------------------------------------------------- 每帧
  /**
   * @param {number} dt 帧时间（秒）
   * @param {number} warpSpeed_mps 当前曲速速率（非曲速时传 0）
   * @param {object} camWorld 相机世界坐标（f64）
   */
  update(dt, warpSpeed_mps = 0, camWorld = null) {
    // 编队舰：shipRoot 每帧被 updateAiShips 重置到槽位（相机相对坐标），
    // 所以玩家版「addScaledVector 累积位移」在这里会逐帧叠加成雪崩。
    // 记住帧初的基准位姿：动画都从基准重新起算（重写为绝对结果）。
    if (!this.manageCamera) {
      if (!this._basePos) this._basePos = this.shipRoot.position.clone();
      if (!this._baseQuat) this._baseQuat = this.shipRoot.quaternion.clone();
      if (!this._pinBase) {
        this._basePos.copy(this.shipRoot.position);
        this._baseQuat.copy(this.shipRoot.quaternion);
      }
      this.shipRoot.scale.set(1, 1, 1);
    }
    this.t += dt;
    this.camWorld = camWorld;
    const cfg = this.cfg;

    if (this.state === 'engaging') {
      // 室内：完全留在座舱里，拉丝慢慢拉长（不拉伸船体、不飞走、不闪星芒）
      if (this.interiorMode) {
        this._updateInteriorEngage(dt);
        this._updateBurst(dt);
        this._updateCamera(dt, warpSpeed_mps);
        this._syncStreaks();
        return;
      }
      const charge = cfg.charge_s;
      const stretch = cfg.stretch_s;
      const t = this.t;
      // 1) 蓄力：轻微前拽（船体沿船头前移一点）
      // 编队舰：位姿从基准重新起算（避免每帧累加）
      if (!this.manageCamera) { this.shipRoot.position.copy(this._basePos); this.shipRoot.scale.set(1, 1, 1); }
      const k = clamp01(t / charge);
      const pull = cfg.pullForward_m * easeOut(k);
      TMP_FWD.copy(this._forwardWorld());
      this.shipRoot.position.addScaledVector(TMP_FWD, pull);
      // 2) 拉长：整体沿船头方向拉长（宽度/高度不变，船尾锚定）
      if (t > charge) {
        const s = clamp01((t - charge) / stretch);
        this._setShip(1 + ((cfg.stretchScale ?? 4) - 1) * easeOut(s), true);
      }
      // 3) 拉伸完成 → 进入"飞走"段：飞船加速远离，相机仍钉住
      if (t >= charge + stretch) {
        this.state = 'launching';
        this.launchT = 0;
      }
    } else if (this.state === 'launching') {
      const c = cfg.camera ?? {};
      const dur = Math.max(0.05, c.launch_s ?? 0.45);
      this.launchT += dt;
      const p = clamp01(this.launchT / dur);
      const S = cfg.stretchScale ?? 4;
      // 前半段：船头固定不动，船尾向前追上来（前端锚定，回到原长）
      const catchUp = 0.5;
      const scaleZ = S + (1 - S) * clamp01(p / catchUp);
      // 后半段：收拢完成后整船沿船头加速远离镜头 → "嗖"地飞走（视觉位移，不改物理位置）
      const fly = clamp01((p - catchUp) / (1 - catchUp));
      const d = (c.launchDist_m ?? 12000) * fly * fly;
      TMP_FWD.copy(this._forwardWorld());
      // 锚点与蓄力段连续：拉满时偏移 (S-1)*pivot，收拢过程中船头保持在原位
      const pivot = cfg.stretchPivot_m ?? 0;
      if (!this.manageCamera) {
        // 编队舰：从基准位姿起算（飞走距离 + 拉伸锚点补偿一次性写入，不逐帧累加）
        this.shipRoot.position.copy(this._basePos);
        this.shipRoot.position.addScaledVector(
          TMP_FWD, d + (2 * S - 1 - scaleZ) * pivot,
        );
      } else {
        this.shipRoot.position.addScaledVector(
          TMP_FWD,
          d + (2 * S - 1 - scaleZ) * pivot,
        );
      }
      this.shipRoot.scale.set(1, 1, scaleZ);
      this.shipRoot.visible = true;
      if (p >= 1) {
        // 飞走那一刻：飞船彻底消失，但镜头先不动，等一小会再闪十字星芒
        this.shipRoot.visible = false;
        this.shipRoot.scale.set(1, 1, 1);
        // 星芒锚在「飞出去的那个远端位置」：舰体本地 +Z 前方偏移（每帧随舰体基准重算）
        this.flashLocal.set(0, 0, (c.launchDist_m ?? 12000) + 2 * (S - 1) * pivot);
        this._flashBasePos.copy(this.shipRoot.position);   // 此刻 shipRoot 还在定格镜头系里：记下飞走远端位置
        this._anchorOffset.set(0, 0, 0);
        this.state = 'flash';
        this.t = 0;
        this.postT = 0;
        this.flashSpawned = false;
        // 拉伸/飞走完成这一帧才真正进入曲速（由 main 把 env.setWarp(true) 挂上）
        this.onEngaged?.();
      }
    } else if (this.state === 'flash') {
      const c = cfg.camera ?? {};
      this.postT += dt;
      const delay = c.flashDelay_s ?? 0.2;
      // 飞走一小会之后，在远处闪一下十字星芒
      if (!this.flashSpawned && this.postT >= delay) {
        this.flashSpawned = true;
        this._spawnFlyFlash(this.flashLocal);
      }
      // 闪光亮过之后再让镜头跟上（玩家硬切回追尾；编队舰直接进巡航贴槽）
      if (this.postT >= delay + (c.postFlash_s ?? 0.45)) {
        this.state = 'cruising';
        this.t = 0;
        // 拉丝等到镜头切回追尾的下一帧再亮（避免这一帧按"远景"尺寸炸成满屏粗条）
        this.streakPending = true;
        this.holdCam = null;
        this.holdQuat = null;
      }
    } else if (this.state === 'cruising') {
      this._setShip(1, true);
      if (this.manageCamera) {
        // 玩家本舰：镜头切回追尾的第一帧按新距离重排拉丝，再走正常巡航拉丝
        if (this.streakPending) {
          this.streakPending = false;
          this.streakGroup.visible = true;
          this._lastStreakScale = -1;
          this._vol = this.interiorMode ? this._volForInterior() : this._volFor(this.shipRoot.position.length());
          for (const m of this.streaks) this._respawnStreak(m, true);
        }
        this._updateCruiseStreaks(dt);
        // 拉丝淡入
        this.streakMat.opacity += (cfg.streaks.opacity - this.streakMat.opacity) * Math.min(1, dt / cfg.streaks.fadeIn_s);
      } else {
        // 编队舰：飞行巡航段只保留舰体自身（与玩家同一套姿态/位置逻辑），
        // 不显示"穿行拉丝"（那是玩家镜头第一人称的专属感觉）
        this.streakPending = false;
        this.streakGroup.visible = false;
        this.streakMat.opacity = 0;
      }
    } else if (this.state === 'exitIncoming') {
      // 等待轮到自己的那 50~100 ms：舰体隐藏（玩家身边暂时没有僚舰）
      this.shipRoot.visible = false;
      if (this.trailGroup) { this.trailGroup.visible = false; this.trailMat.opacity = 0; }
    } else if (this.state === 'arriving') {
      // 编队舰退出：从玩家身后远处以拉长态高速向前冲 → 刹进槽位 → 末段瞬间缩回常长 → 船尾星芒
      const e = cfg.exit ?? {};
      const dur = Math.max(0.08, e.arrive_s ?? 0.32);
      const p = clamp01(this.t / dur);
      const D = this.arriveDist ?? e.arriveDist_m ?? 2600;
      const st0 = this.arriveStretch ?? e.arriveStretch ?? 2.6;
      const from = e.arriveRecover_from ?? 0.70;
      const rec = clamp01((p - from) / Math.max(0.01, 1 - from));
      const holdScale = 1 + (st0 - 1) * (e.arriveStretchHold ?? 0.80);
      const scaleZ = holdScale + (1 - holdScale) * easeOutCubic(rec);
      const off = -D * (1 - easeOutCubic(p));   // 负值 = 在槽位后方，向前追上来
      TMP_FWD.copy(this._forwardWorld());
      const pivot = cfg.stretchPivot_m ?? 0;
      this.shipRoot.position.copy(this._basePos)
        .addScaledVector(TMP_FWD, off + (scaleZ - 1) * pivot);
      this._anchorOffset.copy(TMP_FWD).multiplyScalar(off + (scaleZ - 1) * pivot);
      this.shipRoot.scale.set(1, 1, scaleZ);
      this.shipRoot.visible = true;
      // 速度拖尾随减速变短变淡
      const trailLen = (e.trail_len_m ?? 1800) * (0.35 + 0.65 * Math.pow(1 - p, 0.6));
      const trailOp = (e.trailOpacity ?? 0.75)
        * clamp01(1 - p * 1.15) * (0.55 + 0.45 * (1 - rec));
      this._placeTrail(trailLen, e.trail_width_m ?? 16, trailOp);
      if (!this.arriveBurstDone && p >= 0.9) {
        this.arriveBurstDone = true;
        // 基本已贴槽位，星芒锚在船尾后方
        this._spawnExitFlash();
      }
      if (p >= 1) {
        this.shipRoot.position.copy(this._basePos);
        this.shipRoot.scale.set(1, 1, 1);
        this._anchorOffset.set(0, 0, 0);
        this.trailGroup.visible = false;
        this.trailMat.opacity = 0;
        this.state = 'idle';
        this.t = 0;
      }
    } else if (this.state === 'exiting') {
      const e = cfg.exit;
      // 玩家本舰：船尾后方星芒 + 拉长态快速回弹
      if (this.dropT < 0) {
        this.dropT = 0;
        this._spawnExitFlash();
      }
      this.dropT += dt;
      if (this.manageCamera && this.exitStretching && !this.interiorMode) {
        const rec = Math.max(0.05, e.playerRecover_s ?? 0.18);
        const k = clamp01(this.dropT / rec);
        const st = 1 + ((e.arriveStretch ?? 2.6) - 1) * 0.72 * Math.pow(1 - k, 2);
        if (k < 1) this._setShip(st, true);
        else { this.exitStretching = false; this._setShip(1, true); }
      }
      const shrink = Math.max(0.01, e.streakShrink_s ?? 0.5);
      // 与退出音效同步：位置保持不动，每条拉丝在原地慢慢缩短，音效结束刚好缩成一个点
      const k = clamp01(1 - this.dropT / shrink);
      if (this.manageCamera) {
        this.streakGroup.position.copy(this.shipRoot.position);
        this.streakGroup.quaternion.copy(this.shipRoot.quaternion);
        for (const m of this.streaks) {
          // 继续向后流动但随收缩减速（不重生、不按位置重算长度 → 不会残留长条）
          m.position.z -= this._vol.speed * m.userData.k * dt * k;
          const len = Math.max(0.001, (m.userData.exitLen ?? m.scale.z) * k);
          m.scale.set(m.userData.exitW ?? m.scale.x, m.userData.exitW ?? m.scale.x, len);
        }
        // 缩成点之后再淡出
        if (this.dropT > shrink) {
          this.streakMat.opacity += (0 - this.streakMat.opacity) * Math.min(1, dt / e.streakFade_s);
        }
      } else {
        // 编队舰：与玩家完全同款（见 beginExit 里的预摆；这里只做收缩 → 淡出）
        this.streakGroup.position.copy(this.shipRoot.position);
        this.streakGroup.quaternion.copy(this.shipRoot.quaternion);
        for (const m of this.streaks) {
          m.position.z -= this._vol.speed * m.userData.k * dt * k;
          const len = Math.max(0.001, (m.userData.exitLen ?? m.scale.z) * k);
          m.scale.set(m.userData.exitW ?? m.scale.x, m.userData.exitW ?? m.scale.x, len);
        }
        this.streakMat.opacity = cfg.streaks.opacity * clamp01(k);
      }
      // 等视场角 / 远裁剪回落 + 拉丝收缩淡出全部完成后再回到 idle
      if (this.dropT > Math.max(cfg.fovOut_s ?? 0, cfg.farOut_s ?? 0, shrink + (e.streakFade_s ?? 0.3))) {
        this.state = 'idle';
        this.t = 0;
        this.dropT = -1;
        this.streakGroup.visible = false;
        this.streakMat.opacity = 0;
      }
    }

    this._updateBurst(dt);
    this._updateCamera(dt, warpSpeed_mps);
    this._syncStreaks();
  }

  _forwardWorld() {
    // 船头方向（世界系）：船体局部 +Z
    const q = this.shipRoot.quaternion;
    TMP.set(0, 0, 1).applyQuaternion(q);
    return TMP;
  }

  _updateCruiseStreaks(dt) {
    const c = this.cfg.streaks;
    // 体积随相机距离自适应：拉近/拉远都保持同样的包裹密度，且不会跑到镜头后。
    // 室内用固定等效距离：座舱贴着舰体中心，真实距离接近 0 会把拉丝全塞进舱里。
    const dist = this.interiorMode ? this._interiorDist() : this.shipRoot.position.length();
    const s = Math.max(0.35, Math.min(6, dist / (c.refDist_m ?? 800)));
    if (this._lastStreakScale > 0 && Math.abs(s / this._lastStreakScale - 1) > 0.02) {
      // 缩放突变时按比例重排已有光条，避免瞬间只剩中间一团
      const k = s / this._lastStreakScale;
      for (const m of this.streaks) m.position.multiplyScalar(k);
    }
    this._lastStreakScale = s;
    this._vol = this.interiorMode ? this._volForInterior() : this._volFor(dist);

    this.streakGroup.position.copy(this.shipRoot.position);
    this.streakGroup.quaternion.copy(this.shipRoot.quaternion);
    for (const m of this.streaks) {
      m.position.z -= this._vol.speed * m.userData.k * dt;
      if (m.position.z < this._vol.zBack) this._respawnStreak(m, false);
      else this._shapeStreak(m);
    }
  }

  _updateCamera(dt, warpSpeed_mps) {
    if (!this.manageCamera) return;
    const cfg = this.cfg;
    const warpVisual = this.warpVisual;

    // FOV：蓄力/拉长/飞走段相机原地不动、不推视场角；巡航 95°；退出 3 s 回落
    let fovTarget = null;
    if (this.state === 'engaging' || this.state === 'launching' || this.state === 'flash') {
      fovTarget = CONFIG.camera.fovDeg;
    } else if (this.state === 'cruising') {
      fovTarget = cfg.cruiseFovDeg;
    } else if (this.state === 'exiting') {
      const p = clamp01((this.dropT ?? 0) / cfg.fovOut_s);
      fovTarget = cfg.cruiseFovDeg + (CONFIG.camera.fovDeg - cfg.cruiseFovDeg) * p;
    }
    // 室内视角：FOV 归座舱视角自己管（滚轮缩放），曲速不再强推巡航广角，
    // 否则室内滚轮缩放会被每一帧覆盖成 95° 而失效
    if (fovTarget !== null && !this.interiorMode) {
      this.fovNow += (fovTarget - this.fovNow) * Math.min(1, dt / (warpVisual ? 0.18 : 0.35));
      if (Math.abs(this.camera.fov - this.fovNow) > 0.01) {
        this.camera.fov = this.fovNow;
        this.camera.updateProjectionMatrix();
      }
    } else {
      this.fovNow = this.camera.fov;      // 同步当前 FOV：切回室外时从当前值平滑过渡
    }

    // 远裁剪：巡航速度越高越大（保证行星不被裁掉），退出 3 s 内回落。
    // 下限必须不低于常规 far —— 否则曲速（far 只到 5e9）会把按真实距离渲染的恒星/行星裁掉。
    const farTarget = warpVisual
      ? Math.max(CONFIG.camera.far, Math.max(cfg.farMin_m, Math.min(cfg.farMax_m, warpSpeed_mps * cfg.farSpeedFactor)))
      : CONFIG.camera.far;
    const rate = warpVisual ? 0.15 : cfg.farOut_s;
    this.farNow += (farTarget - this.farNow) * Math.min(1, dt / rate);
    if (Math.abs(this.camera.far - this.farNow) > 1e5) {
      this.camera.far = this.farNow;
      this.camera.updateProjectionMatrix();
    }
  }
}
