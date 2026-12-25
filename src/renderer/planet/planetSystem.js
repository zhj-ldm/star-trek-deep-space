// 行星渲染系统：cube-sphere 六叉树 LOD 流式（Worker 生成高度场）+ 相机相对渲染 + 大气单次散射
import {
  Group, Mesh, BufferGeometry, BufferAttribute, MeshStandardMaterial, MeshBasicMaterial, DoubleSide, FrontSide,
  SphereGeometry, RingGeometry, PlaneGeometry, CanvasTexture, MeshBasicNodeMaterial, BackSide, AdditiveBlending, Vector3,
  TextureLoader, RepeatWrapping, ClampToEdgeWrapping, SRGBColorSpace, DataTexture, Vector2,
} from 'three';
import {
  Fn, vec3, vec2, vec4, float, uniform, normalize, dot, max, min, exp, length, clamp, smoothstep,
  positionWorld, mix, equirectUV, oneMinus, fwidth, normalMap, modelWorldMatrix, sqrt, If, not,
} from 'three/tsl';
import { selectChunks } from '../../shared/planet/lod.js';
import { chunkKey } from '../../shared/planet/cubesphere.js';
import { SUN_DIR } from '../../shared/planet/constants.js';
import { CONFIG } from '../../shared/config.js';
import { MeshStandardNodeMaterial, LightsNode } from 'three/webgpu';
import { texture, uv, attribute } from 'three/tsl';
import { makeCraterTexture } from './proceduralTexture.js';
import { createClouds, loadCloudTexture } from './clouds.js';
import { ATMO_RIM_K } from '../../shared/planet/atmoPresets.js';
import { sunTransmittance, pathAerial, integrateViewColumn, outerLimbGlow } from './atmosphereNodes.js';
import { albedoGainOf } from '../../shared/planet/albedo.js';

// 全局贴图缓存：同一张图（全球图 / 4K 细节 / 法线）只加载一次，多星球共享 → 省内存
const EMPTY_CLOUD_TEX = new DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
EMPTY_CLOUD_TEX.wrapS = RepeatWrapping;
EMPTY_CLOUD_TEX.needsUpdate = true;

const SHARED_TEX = new Map();
const sharedTexLoader = new TextureLoader();

function loadSharedTexture(url) {
  if (!SHARED_TEX.has(url)) {
    SHARED_TEX.set(url, sharedTexLoader.loadAsync(url).catch((e) => {
      console.warn('PLANET_TEX missing ' + url + ' :: ' + (e?.message || e));
      return null;
    }));
  }
  return SHARED_TEX.get(url);
}

// ---------------- 全局共享地形 Worker 池 ----------------
// 每个天体不再自带 worker：所有天体都走这一套近景渲染后，同屏可能有上百颗，
// 每颗 2~4 个线程会直接把浏览器打爆。这里固定若干个线程全局复用，
// 请求里带 sys（天体 key），响应再按 key 派发回所属的 PlanetSystem。
const SYSTEMS = new Map();      // key -> PlanetSystem（worker 响应路由表）
const WORKER_POOL = { list: [], next: 0 };

function workerPool() {
  if (WORKER_POOL.list.length) return WORKER_POOL.list;
  const n = Math.max(1, CONFIG.planetLod.workers ?? 4);
  for (let i = 0; i < n; i++) {
    const w = new Worker(new URL('./terrainWorker.js', import.meta.url), { type: 'module' });
    w.onmessage = (e) => {
      const ps = SYSTEMS.get(e.data.sys);
      if (ps) ps._onChunk(e.data);
    };
    w.onerror = (e) => console.error('terrainWorker error', e?.message || e);
    WORKER_POOL.list.push(w);
  }
  return WORKER_POOL.list;
}

// 恒星光晕贴图（径向渐变）：全项目只生成一次
let GLOW_TEX = null;
function glowTexture() {
  if (GLOW_TEX) return GLOW_TEX;
  const size = 256;
  const cv = document.createElement('canvas');
  cv.width = cv.height = size;
  const ctx = cv.getContext('2d');
  const c = size / 2;
  const g = ctx.createRadialGradient(c, c, 0, c, c, c);
  g.addColorStop(0.00, 'rgba(255,255,255,1)');
  g.addColorStop(0.10, 'rgba(255,248,225,0.95)');
  g.addColorStop(0.24, 'rgba(255,228,175,0.40)');
  g.addColorStop(0.55, 'rgba(255,205,135,0.12)');
  g.addColorStop(1.00, 'rgba(255,190,120,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  GLOW_TEX = new CanvasTexture(cv);
  GLOW_TEX.colorSpace = SRGBColorSpace;
  GLOW_TEX.needsUpdate = true;
  return GLOW_TEX;
}

// 相机到天体的最大渲染距离：超过之后 f32 顶点精度已经不够
// （1e13 m 处相邻可表示数相差 60 万米，整颗球会抖成碎片），直接不画。
const MAX_RENDER_D_m = 2e13;

/** 星环：环形几何体的 uv.x 改成径向坐标（贴图是横向的环带图） */
function makeRingMesh(inner, outer, tex, color) {
  const geo = new RingGeometry(inner, outer, 160, 1);
  const pos = geo.attributes.position;
  const uvA = geo.attributes.uv;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i);
    const r = Math.hypot(x, y);
    uvA.setXY(i, (r - inner) / (outer - inner), 0.5);
  }
  uvA.needsUpdate = true;
  const mat = new MeshBasicMaterial({
    map: tex ?? null, color, transparent: false, alphaTest: 0.02,
    side: DoubleSide, toneMapped: false,
  });
  const mesh = new Mesh(geo, mat);
  mesh.rotation.x = -Math.PI / 2;     // 铺在赤道面（XZ）
  mesh.frustumCulled = false;
  return mesh;
}

// CDLOD 几何渐变：顶点按"到相机距离"从自身高度渐变到父级插值高度。
// 相机相对渲染下相机恒在原点，modelWorldMatrix 变换后的长度即视距。
// 层级切换瞬间子块表面已完全等于父块表面 → 无跳动；层级边界高度连续 → 无台阶。
function attachMorph(mat) {
  const pos = attribute('position', 'vec3');
  const dist = length(modelWorldMatrix.mul(vec4(pos, 1.0)).xyz);
  const range = attribute('morphRange', 'vec2');
  const m = smoothstep(range.x, range.y, dist);
  mat.positionNode = mix(pos, attribute('morphPos', 'vec3'), m);
}

// 反照率均值归一化（近景地表与远景轻量球共用同一个增益，见 shared/planet/albedo.js）

// 保守视锥粗筛：以星球中心为球心、radius 为半径的包围球是否可能与相机视锥相交。
// 相机在渲染坐标系原点、center 是星球中心相对相机的位置。用视锥对角线外接圆锥做判定，
// 只剔除完全落在画面外/相机后方的球，不会裁掉镜头边缘仍可见的星球。
function sphereMayBeVisible(center, radius, forward, camera) {
  if (!forward || !camera) return true;
  const dx = center[0], dy = center[1], dz = center[2];
  const dist = Math.hypot(dx, dy, dz);
  if (dist <= radius) return true;                 // 相机在包围球内（贴地/大气层内）
  const depth = dx * forward[0] + dy * forward[1] + dz * forward[2];
  if (depth + radius <= 0) return false;           // 整球在相机后方
  const tanY = Math.tan((camera.fov ?? 60) * Math.PI / 360);
  const tanX = tanY * (camera.aspect || 1);
  const halfDiag = Math.atan(Math.hypot(tanX, tanY));
  const ang = Math.asin(Math.min(1, radius / dist));
  const cosA = Math.max(-1, Math.min(1, depth / dist));
  return Math.acos(cosA) <= halfDiag + ang;
}

function buildAtmosphere({ R, A, sunDir }) {  const RT = R + A.top_m;
  const uCam = uniform(new Vector3(0, R, 0));
  const uSun = uniform(new Vector3(...sunDir));
  // 大常量走 uniform（避免 TSL 常量打包精度问题）
  const uRt2 = uniform(RT * RT);
  const uRp2 = uniform(R * R);
  // 天穹淡出系数：星球在画面里只剩几个像素时，20 次采样的整屏积分纯属浪费，
  // 而且距离一旦到 1e10 量级，f32 求交本身已经没有意义 → 按角尺寸平滑淡出到 0。
  const uSkyK = uniform(1);

  const colorNode = Fn(() => {
    const rd = normalize(positionWorld);
    const ro = uCam;

    // 与大气壳/地表求交。
    // 稳定写法：判别式是 b² - (a² - Rt²) = (b-a)(b+a) + Rt²。
    // 直接按 b² - a² + Rt² 算的话，相机离星球几千公里以上时 a² 的 f32 ulp
    // 已经大于 Rt²，两项相消成全 0 → 光程变成上千万公里 → 整颗被霾糊白
    // （"飞远就发白"就是这个）。改成 (b-a)(b+a) 后任意距离都是精确的。
    const a = length(ro);
    const b = dot(ro, rd);
    const discA = b.sub(a).mul(b.add(a)).add(uRt2);
    const sqrtA = max(discA, 0.0).sqrt();
    const tExit = b.negate().add(sqrtA);        // 离开大气壳
    const tEnter = b.negate().sub(sqrtA);       // 进入大气壳
    const discG = discA.sub(uRt2).add(uRp2);    // b² - (a² - Rp²)
    const tGround = b.negate().sub(max(discG, 0.0).sqrt());
    const hitGround = discG.greaterThan(0.0).and(tGround.greaterThan(0.0));
    // 只在大气壳内部积分：相机远离星球时，若从 0 开始采样，
    // 16 个采样点会全部落在真空里（星球越远雾越淡的错误就是这个）。
    const tStart = max(tEnter, 0.0);
    const tFar = hitGround.select(tGround.min(tExit), tExit);
    const tEnd = max(tFar.sub(tStart), 0.0);
    const out = vec3(0, 0, 0).toVar();
    // 只有"未命中地面且视线确实穿过大气壳"的像素才跑积分。背向星球/纯太空、以及被地表覆盖的像素
    // 直接跳过 20 步循环（原来整屏无条件跑满，行星在镜头后方也会消耗整帧 20 步积分）。
    If(tEnd.greaterThan(0.0).and(not(hitGround)), () => {
    const steps = 20;
    // 非线性区间边界（近相机稠密气层加密）+ 指数密度精确区间平均：
    // 前 30 km 稠密大气不会被大步长跳过，粗步长落在稠密段也不会把辐射亮度冲爆 ACES。
    // 所有区间权重在 JS 构图期算成常量，GPU 每步仍只算一次新端点位置 + 2 个密度 exp（总 exp 数与原来相同）。
    const N = 20;
    const uEdge = (k) => Math.pow(k / N, 2.0);
    const cosT = dot(rd, uSun);
    const phaseR = cosT.mul(cosT).mul(3.0).add(3.0).mul(1.0 / (16 * Math.PI));
    const g = A.mieG;
    const phaseM = float(1 / (4 * Math.PI))
      .mul((1 - g * g))
      .div(max(float(1).add(g * g).sub(float(2 * g).mul(cosT)), 0.001).pow(1.5));

    let acc = vec3(0, 0, 0);
    let odR = float(0);
    let odM = float(0);
    const mieEV = A.mieSunExtK ?? 0.5;
    const mieW = A.skyMieK ?? 0.03;
    let tPrev = tStart;
    const pPrev = ro.add(rd.mul(tPrev));
    let hPrev = max(length(pPrev).sub(R), 0.0);
    let rrPrev = exp(hPrev.div(-A.hR_m));
    let rmPrev = exp(hPrev.div(-A.hM_m));
    for (let i = 0; i < steps; i++) {
      const tNext = tStart.add(tEnd.mul(uEdge(i + 1)));
      const ds = tNext.sub(tPrev);
      const pNext = ro.add(rd.mul(tNext));
      const hNext = max(length(pNext).sub(R), 0.0);
      const rrNext = exp(hNext.div(-A.hR_m));
      const rmNext = exp(hNext.div(-A.hM_m));
      const dh = hNext.sub(hPrev);
      const meanR = dh.greaterThan(1.0)
        .select(rrPrev.sub(rrNext).div(max(dh, float(1.0)).div(A.hR_m)), rrPrev.add(rrNext).mul(0.5));
      const meanM = dh.greaterThan(1.0)
        .select(rmPrev.sub(rmNext).div(max(dh, float(1.0)).div(A.hM_m)), rmPrev.add(rmNext).mul(0.5));
      const dOdR = meanR.mul(ds);
      const dOdM = meanM.mul(ds);
      // 相机 → 采样点 透过率（取区间中点光学厚度，平滑防条带）
      const midOdR = odR.add(dOdR.mul(0.5));
      const midOdM = odM.add(dOdM.mul(0.5));
      const trR = exp(midOdR.mul(-A.betaR[0]).sub(midOdM.mul(A.betaM * mieEV)));
      const trG = exp(midOdR.mul(-A.betaR[1]).sub(midOdM.mul(A.betaM * mieEV)));
      const trB = exp(midOdR.mul(-A.betaR[2]).sub(midOdM.mul(A.betaM * mieEV)));
      const trVec = vec3(trR, trG, trB);
      // 采样点 → 太阳（区间中点位置求斜交太阳空气质量与透过率）
      const tMid = tPrev.add(ds.mul(0.5));
      const pMid = ro.add(rd.mul(tMid));
      const upMid = normalize(pMid);
      const sT = sunTransmittance(upMid, uSun, A, meanR, meanM)
        .pow(A.skySunPow ?? 1.2);
      const shadow = smoothstep(-0.14, 0.20, dot(upMid, uSun));
      const rp = meanR.mul(phaseR);
      const mp = meanM.mul(phaseM.mul(A.betaM * mieW));
      const scatSpec = vec3(rp.mul(A.betaR[0]), rp.mul(A.betaR[1]), rp.mul(A.betaR[2])).add(vec3(mp));
      acc.addAssign(scatSpec.mul(trVec).mul(sT).mul(ds).mul(shadow));
      odR = odR.add(dOdR);
      odM = odM.add(dOdM);
      tPrev = tNext; hPrev = hNext; rrPrev = rrNext; rmPrev = rmNext;
    }
    // 命中地表的射线不在这里叠加（天穹是半径 200 km 的球，靠深度测试只覆盖远处，
    // 一旦对地表方向也加色，就会在地面上出现一个"200 km 圆"的硬边）。
    // 地表方向的薄膜完全由地形材质负责（见下面的 veilN），两处共用同一套大气参数。
    const skyCol = A.skyColor ?? [1, 1, 1];
    const baseSky = acc.mul(A.sunIntensity * 0.22 * (A.skyGainBoost ?? 1) * (A.skyGain ?? 1))
      .mul(vec3(skyCol[0], skyCol[1], skyCol[2]));
    // 多次散射天空环境项（方案 1 通用）：单次散射在太阳贴地平线时无法给中上层天空补蓝光，
    // 这里按“视线仰角 + 当地太阳高度角”叠加瑞利多次散射近似——地平线 2° 内仍为纯橙红单散射，
    // 往上平滑过渡粉紫与深蓝；日落后平滑归零，夜晚星空不被照亮。无大气星球 skyAmbK=0 完全跳过。
    const skyAmbK = A.skyAmbK ?? 0;
    let skyTotal = baseSky;
    if (skyAmbK > 0) {
      const upObs = normalize(ro);
      const sinElObs = dot(upObs, uSun);
      const lookUpSin = dot(rd, upObs);
      // 瑞利蓝光光学厚度门限：未穿过稠密大气的太空射线不加天光环境色（防临边外太空泛蓝块）
      const blueTau = odR.mul(A.betaR[2]);
      const ambW = smoothstep(0.03, 0.24, lookUpSin).mul(smoothstep(-0.06, 0.22, sinElObs))
        .mul(smoothstep(0.02, 0.16, blueTau));
      // 纯天蓝环境项（低绿分量 (0.15,0.32,1.0)，早窗口起算）：既不混紫也不留黄绿过渡段
      const ambTint = vec3(0.15, 0.32, 1.0);
      skyTotal = baseSky.add(ambTint.mul(ambW.mul(skyAmbK)));
    }
    // 太空背景侧（未命中星球本体的射线）额外叠一条窄临边亮线；地表圆盘内气辉由地表材质负责，
    // 仍不在天穹对地表方向加色，避免低飞时天穹球与地表深度交叉产生圆形硬边。
    // 外圈临边亮线只给太空/高空俯瞰画：地面与低空（海拔 < 1.2 倍大气顶）严格为 0，杜绝地平线白带
    const limbAltK = smoothstep(A.top_m * 1.2, A.top_m * 2.6, a.sub(R));
    const limb = outerLimbGlow({ ro, rd, uSun, R, A }).mul(limbAltK);
    out.assign(skyTotal.add(limb).mul(uSkyK));
    });
    return out;
  })();

  // 天穹材质：几何体只负责铺满屏幕，颜色完全由 shader 的解析求交决定。
  // 与 Unreal Sky Atmosphere / Hillaire 方案同一思路：不做"以行星为中心、
  // 随高度缩放的壳"，否则相机穿过壳边界时必然出现跳变。
  const mat = new MeshBasicNodeMaterial({
    side: BackSide,
    transparent: true,
    blending: AdditiveBlending,
    depthWrite: false,
    // 开深度测试：天穹放在 200 km 半径处，
    // 比它近的地形/飞船会把大气正确遮挡（不会把飞船糊白），
    // 比它远的远景则叠加空气透视（地平线蓝带、从太空看地球的蓝色薄雾）。
    depthTest: true,
  });
  mat.colorNode = colorNode;
  mat.fog = false;

  // 天穹半径：200 km。既能让近处地形/飞船正确遮挡大气，
  // 又能在高空俯瞰时叠加空气透视（比 150 km 壳更厚，视觉上"大气感"更明显）。
  const DOME_R = 200e3;
  const mesh = new Mesh(new SphereGeometry(DOME_R, 48, 24), mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = 1;       // 在太阳之后：地平线处大气会遮住太阳
  mesh.name = 'atmosphere';
  return { mesh, uCam, uSun, uRt2, uSkyK };
}

export class PlanetSystem {
  constructor({ scene, renderer, camera, profile, key, lights = null }) {
    this.scene = scene;
    this.renderer = renderer;
    this.camera = camera;
    // 行星允许吃哪几盏灯（舰载补光不在其中：补光只给飞船打光，不许照亮星球）
    this.lights = lights;
    this.profile = profile;
    this.key = key;
    this.R = profile.radius_m;
    this.center = profile.orbitPos_m ?? [0, 0, 0];
    this.airless = (profile.atmo?.top_m ?? 0) <= 0;
    // 地表与云层共用的相机相对 uniform（所有行星统一初始化，材质分支不再各建各的）
    this.uCenter = uniform(new Vector3(1e12, 1e12, 1e12));
    this.uNight = uniform(0);
    this.uVeilK = uniform(1);
    this.uAerialK = uniform(1); // 地表大气薄膜光学厚度倍率（贴地低雾、太空全强度）
    this.uCloudCS = uniform(new Vector2(1, 0));
    this.cloudTexShadow = null;
    // 恒星：不受场景灯光照射，本体自发光的亮球 + 一圈光晕（近景/远景同一套几何）
    this.isStar = profile.type === 'star';
    this.RT = this.R + (profile.atmo?.top_m ?? 0);
    this.root = new Group();
    this.root.name = 'planetRoot_' + key;
    scene.add(this.root);
    // worker 响应按天体 key 派发（见 workerPool）
    SYSTEMS.set(key, this);

    this.material = new MeshStandardMaterial({ vertexColors: true, roughness: 0.95, metalness: 0, side: DoubleSide });
    this.material.color.setScalar(1.25); // 贴图整体偏暗，提亮以保留细节
    this.cache = new Map();        // key -> Mesh
    this.pending = new Map();      // key -> true
    // key -> 请求发出时刻：worker 消息偶发丢失时，靠它发现"永远等不到"的请求并重发
    this.pendingAt = new Map();
    this.inQueue = [];             // worker 已完成、待主线程建几何的区块（分摊到多帧）
    this.selection = new Set();    // 当前帧需要的 key
    this.baseKeys = new Set();     // 常驻基础覆盖层（低级粗区块，内缩）
    this.workers = [];
    this.nextWorker = 0;
    this.lastSelectAt = 0;
    this.frameCount = 0;
    this.chunkCount = 0;
    // 基础覆盖层是否已全部建好（六星系行星用它决定何时接替轻量球，避免接管瞬间露出空洞）
    this.baseReady = false;
    this.maxLevel = 0;
    this.stats = { requested: 0, built: 0, evicted: 0 };
    // 巡检用：LOD 选择 / 主线程建区块的单帧最大耗时（毫秒）
    this.perfSelMax = 0;
    this.perfDrainMax = 0;
    this.atmo = buildAtmosphere({ R: this.R, A: profile.atmo, sunDir: SUN_DIR });
    this.planetName = key;
    // 无大气天体（月球等）：不加天穹，天空直接是星空
    if (!this.airless) this.root.add(this.atmo.mesh);

    // 恒星：两层光晕面片（近处耀眼、远处仍是一个亮星）。挂在 root 上，
    // 每帧摆到"球心稍微靠相机一侧"，保证光晕不会被自己的球面挡住。
    this.glows = null;
    if (this.isStar) {
      const tex = glowTexture();
      this.glows = [];
      for (const [k, op] of [[3.4, 0.85], [7.2, 0.28]]) {
        const gm = new MeshBasicMaterial({
          map: tex, transparent: true, opacity: op, blending: AdditiveBlending,
          depthWrite: false, side: DoubleSide, toneMapped: false, fog: false,
        });
        const g = new Mesh(new PlaneGeometry(1, 1), gm);
        g.frustumCulled = false;
        g.renderOrder = 3;
        g.userData.k = k;
        g.userData.op = op;
        this.root.add(g);
        this.glows.push(g);
      }
    }
    // 星环（土星）：真实半径的环面，挂在 root 上按相机相对坐标摆位
    this.ring = null;
    this.ringPivot = null;

    // 性能/内存：每颗天体可覆盖 LOD 参数（远景天体基础层更粗、区块上限更小）
    this.lodCfg = { ...CONFIG.planetLod, ...(profile.lod ?? {}) };
    this.started = false;      // 区块流式是否已启动（远离时挂起）
    this.starting = false;
    this.texLoaded = false;
    this.texPromise = null;
    this.cloudsDone = false;
    this.ringDone = false;
  }

  async init(workerCount = 3) {
    // 重入闸门必须放在所有 await 之前：贴图/云层加载期间每帧都会调 ensureInit，
    // 之前闸门在 await 之后，多个 init 会同时穿过检查 → 重复发基础区块请求，
    // 其中一份请求的响应永远没人接（pending 卡死 → baseReady 永假 → 近景整颗不显示）。
    if (this.started || this.starting) return;
    this.starting = true;
    try {
      // 贴图只加载一次
      if (!this.texLoaded) {
        if (!this.texPromise) this.texPromise = this.loadTextures();
        await this.texPromise;
        this.texLoaded = true;
      }
      // 云层只在 profile 声明了 clouds 的天体上创建一次（地球）
      const cc = this.profile.clouds;
      if (cc && !this.cloudsDone && !location.search.includes('nocloud')) {
        this.cloudsDone = true;
        try {
          const tex = await loadCloudTexture(cc.texture);
          this.clouds = createClouds({ R: this.R, cfg: cc, tex: this.cloudTexShadow ?? tex, sunU: this.atmo.uSun, atmo: this.profile.atmo, camU: this.atmo.uCam });
          // 云层和地表吃同一组灯：舰载补光同样不照云
          if (this.lights && this.clouds.mat) this.clouds.mat.lightsNode = new LightsNode().setLights(this.lights);
          this.root.add(this.clouds.mesh);
          console.log('PLANET_CLOUDS loaded ' + (tex.image?.width ?? '?') + 'x' + (tex.image?.height ?? '?'));
        } catch (e) {
          console.warn('PLANET_CLOUDS missing ' + (e?.message || e));
        }
      }
      // 星环（土星）：贴图就绪后挂一次
      const ring = this.profile.ring;
      if (ring && !this.ringDone) {
        this.ringDone = true;
        const tex = ring.texture ? await loadSharedTexture(ring.texture) : null;
        if (tex) tex.colorSpace = SRGBColorSpace;
        const pivot = new Group();
        pivot.rotation.z = ((this.profile.tilt_deg ?? 0) * Math.PI) / 180;
        this.ringPivot = pivot;
        this.ring = makeRingMesh(this.R * ring.innerR, this.R * ring.outerR, tex, ring.color ?? 0xcdbb9a);
        pivot.add(this.ring);
        this.root.add(pivot);
      }
      // 所有天体共用全局 worker 池（见 workerPool），这里只确保池已创建
      workerPool();
      this.nextWorker = 0;
      // 常驻基础覆盖层：所有面的最粗区块，内缩后长期可见，保证 LOD 缺口不会露出天空。
      // 用 level 0（六块）而不是 level 1/2：全近景后每颗天体都要常驻一层，
      // 24/96 块的基础层乘上上百颗天体就是几 GB 显存。
      const bl = this.lodCfg.baseLevel ?? 0;
      const n = 2 ** bl;
      for (let f = 0; f < 6; f++) {
        for (let iy = 0; iy < n; iy++) {
          for (let ix = 0; ix < n; ix++) {
            const key = chunkKey(f, bl, ix, iy);
            this.baseKeys.add(key);
            this._request({ key, face: f, level: bl, ix, iy });
          }
        }
      }
      this.root.visible = true;
      this.started = true;
    } finally {
      // 失败也要放开：否则一次异常会让这颗星球永远停在"启动中"，再也不重试
      this.starting = false;
    }
  }

  /** 靠近时按需启动（幂等） */
  ensureInit(workerCount = 1) {
    if (this.started || this.starting) return;
    this.init(workerCount).catch((e) => console.warn('PLANET_INIT_FAIL ' + this.key + ' :: ' + (e?.message || e)));
  }

  /** 移除并释放一个区块网格。注意必须调 mesh.dispose()（Object3D 的 dispose 事件）：
   *  three 的 RenderObjects._renderObjects 会强引用每个渲染过的 RenderObject，
   *  只 dispose geometry 不会释放它，绕飞反复建块/淘汰会越积越多。 */
  _releaseChunk(mesh) {
    this.root.remove(mesh);
    mesh.dispose();
    mesh.geometry.dispose();
  }

  /** 远离时挂起：释放区块几何、隐藏根节点（贴图保留，便于再次靠近；worker 是全局池，不动） */
  suspend() {
    if (!this.started) return;
    for (const mesh of this.cache.values()) this._releaseChunk(mesh);
    this.cache.clear();
    this.pending.clear();
    this.pendingAt.clear();
    this.inQueue.length = 0;
    this.baseKeys.clear();
    this.baseReady = false;
    this.selection.clear();
    this._sel = null;
    this.root.visible = false;
    this.started = false;
  }

  /** 加载全球地图 + 无缝细节 + 法线（路径来自 profile；无贴图的天体直接用顶点色） */
  async loadTextures() {
    // 恒星：不加载贴图，也不吃场景灯光 —— 顶点色（=主星色）直接当自发光输出。
    // 与行星共用同一套区块几何/LOD，只是材质换成 unlit，走近走远观感一致。
    if (this.isStar) {
      const mat = new MeshBasicNodeMaterial({ side: FrontSide, toneMapped: false });
      mat.colorNode = attribute('color', 'vec3').mul(1.55);
      attachMorph(mat);
      this.material = mat;
      console.log('PLANET_STAR ' + this.key + ' (unlit)');
      return;
    }
    // 有云配置的天体（地球与六星系类地行星等）：预先走同一缓存拿到云贴图，供地表投云影与云层共用
    if (this.profile.clouds?.texture && !this.airless) {
      this.cloudTexShadow = await loadCloudTexture(this.profile.clouds.texture).catch(() => null);
    }
    const cfg = this.profile.textures;
    if (!cfg) {
      // 无贴图的天体：用节点材质 + 顶点色，同样走共享的地表大气/海洋/云影代码
      const mat = new MeshStandardNodeMaterial({ roughness: 0.95, metalness: 0, side: DoubleSide });
      this._applySurfaceShading(mat, { albedo: attribute('color', 'vec3'), ocean: float(0) });
      attachMorph(mat);
      this.material = mat;
      console.log('PLANET_TEX none (vertex color only)');
      return;
    }
    // --- 贴图来源（可只有法线图：月球等无颜色贴图的天体）
    let [global, diff, nor] = await Promise.all([
      cfg.globalTexture ? Promise.resolve(cfg.globalTexture)
        : (cfg.global ? loadSharedTexture(cfg.global) : Promise.resolve(null)),
      cfg.detail ? loadSharedTexture(cfg.detail) : Promise.resolve(null),
      cfg.normal ? loadSharedTexture(cfg.normal) : Promise.resolve(null),
    ]);
    // 程序化细节贴图：实拍月面图在近景会糊，用生成的撞击坑补高频起伏
    if (cfg.procedural === 'craters') {
      diff = makeCraterTexture(1024);
      console.log('PLANET_TEX procedural craters');
    }
    if (!diff && !global && !nor) { console.warn('PLANET_TEX 无可用贴图，使用顶点色'); return; }

    // 反照率均值归一化：六星系贴图的平均亮度是 0.51、地球是 0.39（实测 104 张），
    // 而轨道高度（uNight=1）受光面显示的就是反照率本身，不归一化就会整颗偏白发亮。
    // 这里把每张 albedo 的平均亮度拉到地球水平，只改整体亮度，不动贴图内容。
    this.uAlbedoGain = uniform(1);
    if (global?.image) this.uAlbedoGain.value = albedoGainOf(global.image);

    // 各向异性拉满：掠射角（贴地平线看）下尽量保留纹理，减少闪烁
    const maxAniso = Math.min(16, this.renderer?.capabilities?.getMaxAnisotropy?.() ?? 8);
    if (diff) {
      diff.colorSpace = SRGBColorSpace;
      diff.wrapS = diff.wrapT = RepeatWrapping;
      diff.anisotropy = maxAniso;
    }
    if (global) {
      global.colorSpace = SRGBColorSpace;
      global.wrapS = RepeatWrapping;
      global.wrapT = ClampToEdgeWrapping;
      global.anisotropy = maxAniso;
    }
    if (nor) {
      nor.wrapS = nor.wrapT = RepeatWrapping;
      nor.anisotropy = maxAniso;
    }
    // 双图层材质：全球 8K 提供大陆/海洋色相，4K 细节提供近地高频亮度
    // 六星系行星的全球图只有 2048×1024（约 20 km/像素），贴地时被放成纯色块，
    // 只能靠细节层补回质感：低分辨率全球图时把细节层的对比拉高、底色压低
    const globalPx = global?.image?.width ?? 0;
    const lowResGlobal = globalPx > 0 && globalPx < 4096;
    const dContrast = cfg.detailContrast ?? (lowResGlobal ? 1.15 : 0.85);
    const dBase = cfg.detailBase ?? (lowResGlobal ? 0.16 : 0.45);
    const mat = new MeshStandardNodeMaterial({ roughness: 0.92, metalness: 0, side: DoubleSide });
    // 只让恒星/半球/环境光参与行星着色：舰载补光（cameraFill）不照星球
    if (this.lights) mat.lightsNode = new LightsNode().setLights(this.lights);
    // 行星中心在"相机相对坐标"中的位置（= -cam），uniform 已在构造器初始化
    const duv = uv();
    // 屏幕空间 UV 足迹：平铺细节贴图在远距离/掠射角会被严重缩小，
    // 采样混叠成来回闪的条带。按足迹把细节淡出到宏观贴图（全球图是逐像素采样，稳定）。
    const footprint = length(fwidth(duv));
    const detailFade = smoothstep(0.015, 0.35, footprint);
    const detail = diff ? texture(diff, duv) : null;
    const lum = detail
      ? mix(detail.r.mul(0.299).add(detail.g.mul(0.587)).add(detail.b.mul(0.114)), float(1), detailFade)
      : float(1);
    const tint = attribute('color', 'vec3');
    const w = cfg.tintWeight ?? 0.3;
    const tintSoft = tint.mul(w).add(1 - w);
    let albedo;
    let ocean = float(0);
    // 球面方向（相机相对坐标 → 以行星中心为原点），所有"按经纬"的效果共用
    const dirW = normalize(positionWorld.sub(this.uCenter));
    if (global) {
      // 逐像素采样全球贴图：低 LOD 顶点稀疏时，顶点插值的 uvG 会把大陆糊成斑块；
      // 改为按方向实时求等距圆柱 UV，任何高度都保持海岸线清晰。
      // 注意 z 取反：本工程 y=北、z=经度正方向，直接 atan2(z,x) 会得到左右镜像的地球。
      const dir = dirW;
      const uvG = equirectUV(vec3(dir.x, dir.y, dir.z.mul(-1))).add(vec2(cfg.globalUOffset ?? 0, 0));
      const macro = texture(global, uvG);
      albedo = macro.rgb.mul(lum.mul(dContrast).add(dBase)).mul(tintSoft);
      // 海洋遮罩：蓝色明显强于红/绿 → 降低粗糙度，形成太阳镜面反光
      ocean = clamp(macro.b.sub(max(macro.r, macro.g)).mul(6.0), 0.0, 1.0);
    } else {
      // 无全球图的天体（月球等）：远处淡出到顶点色，避免细节贴图缩小时闪烁
      albedo = detail ? mix(detail.rgb, tint, detailFade).mul(tintSoft) : tint;
    }
    // 反照率整体亮度归一化（见上面 albedoGainOf 的说明）
    if (this.uAlbedoGain) albedo = albedo.mul(this.uAlbedoGain);
    this._applySurfaceShading(mat, { albedo, ocean });
    if (nor) {
      // 法线扰动同样按足迹淡出：远距离/掠射角不参与高频光照，消除"亮暗条带闪"
      const ns = float(cfg.normalScale ?? 0.8).mul(oneMinus(detailFade)).mul(oneMinus(ocean.mul(0.85)));
      mat.normalNode = normalMap(texture(nor, duv), vec2(ns, ns));
    }
    attachMorph(mat);
    this.material = mat;
    console.log('PLANET_TEX loaded ' + JSON.stringify({
      global: global ? global.image?.width + 'x' + global.image?.height : 'none',
      detail: diff ? diff.image?.width + 'x' + diff.image?.height : 'none',
      normal: nor ? nor.image?.width + 'x' + nor.image?.height : 'none',
      tilesPerFace: cfg.tilesPerFace,
    }));
  }

  /** 统一的地表着色后段：海洋粗糙度 + 云影 + 大气空气透视（透过率）与圆盘内散射气辉。
   *  所有类地/岩石行星（含无贴图顶点色分支）都调用这同一个函数，参数全来自 profile.atmo / profile.clouds。 */
  _applySurfaceShading(mat, { albedo, ocean = float(0) }) {
    const A = this.profile.atmo;
    const R = this.R;
    const uSun = this.atmo.uSun;
    const dirW = normalize(positionWorld.sub(this.uCenter));   // 地表点相对行星中心的方向

    // --- 云影（有云贴图与大气时计算）：沿太阳方向投射到云壳，UV 与云层球壳原生 uv + 自转精确对齐
    let albedoS = albedo;
    const ccfg = this.profile.clouds;
    const cloudShadowK = (ccfg && this.cloudTexShadow && !this.airless) ? (A?.cloudShadowK ?? 0.48) : 0;
    if (cloudShadowK > 0) {
      const c = this.uCloudCS.x, s = this.uCloudCS.y;
      // 相机相对世界方向 → 云壳本地方向（抵消云壳绕 Y 轴自转角）
      const toCloudLocal = (v) => vec3(
        v.x.mul(c).sub(v.z.mul(s)),
        v.y,
        v.x.mul(s).add(v.z.mul(c)),
      );
      const dirL = toCloudLocal(dirW);
      const sunL = toCloudLocal(uSun);
      const mu = dot(dirL, sunL);
      // 无量纲射线与云壳球求交（单位=行星半径 R，避免大数 f32 精度损失）
      const rcK = (R + (ccfg.altitude_m ?? 11000)) / R;
      const tC = max(mu.negate().add(sqrt(max(mu.mul(mu).sub(float(1 - rcK * rcK)), float(0)))), float(0));
      const hitL = normalize(dirL.add(sunL.mul(tC)));
      // 与 SphereGeometry 原生 uv 一致的等距圆柱映射（equirectUV 已按本工程 y=北、-z 经度约定对齐）
      const uvC = equirectUV(vec3(hitL.x, hitL.y, hitL.z.negate()));
      const cden = texture(this.cloudTexShadow, uvC).r;
      const ccut = smoothstep(float(ccfg.alphaMin ?? 0.05), float(ccfg.alphaMax ?? 0.55), cden);
      const shadow = ccut.mul(smoothstep(float(0.0), float(0.2), mu)).mul(float(cloudShadowK));
      albedoS = albedo.mul(oneMinus(shadow));
    }

    // 海洋粗糙度（原 0.2 把太阳耀光聚成硬白点；预设 oceanRoughness 把高光摊宽成柔和光带，无海洋区域 ocean=0 不变）
    mat.roughnessNode = mix(float(0.92), float(A?.oceanRoughness ?? 0.92), ocean);
    mat.metalnessNode = ocean.mul(0.05);

    // --- 大气：空气透视透过率（乘反照率）+ 内散射气辉（emissive 通道光照后叠加，不压暗也不洗白中心圆盘）
    const NIGHT_FLOOR = 0.15;
    const sunDot = dot(dirW, uSun);
    const dayMask = smoothstep(-0.02, 0.24, sunDot).mul(1 - NIGHT_FLOOR).add(NIGHT_FLOOR);
    let surf = albedoS;
    if (!this.airless && A) {
      const camU = this.atmo.uCam;
      const distN = length(positionWorld);
      const rdN = normalize(positionWorld);
      const aN = length(camU);
      const bN = dot(camU, rdN);
      // 物理大气壳顶 R+top_m（天穹动态放大壳只用于天穹本身）；稳定判别式防远距 f32 相消
      const RTp2 = float((R + A.top_m) * (R + A.top_m));
      const discAN = bN.sub(aN).mul(bN.add(aN)).add(RTp2);
      const sqrtAN = max(discAN, float(0)).sqrt();
      const tEnterN = max(bN.negate().sub(sqrtAN), float(0));
      const tExitN = max(bN.negate().add(sqrtAN), float(0));
      const tEndN = max(min(distN, tExitN), tEnterN);
      const col = integrateViewColumn({ camU, rdN, tA: tEnterN, tB: tEndN, R, A });
      // 地表大气薄膜光学厚度按观察者高度由 uAerialK 连续缩放（update 中每帧同步）：
      // 贴地通透、太空看圆盘恢复全强度蓝色大气散射与白膜包裹感。
      const aerial = pathAerial({
        odR: col.odR.mul(this.uAerialK), odM: col.odM.mul(this.uAerialK), meanAlt: col.meanAlt,
        midUp: normalize(col.midVec), uSun, A,
      });
      // 地表反照率不再乘视线 trans（trans 蓝通道小会滤掉海洋蓝、配合散射变暗黄）：
      // 地表保持原贴图本色，只在 emissive 叠加物理蓝谱的大气散射薄膜（uAerialK 按高度缩放厚度：地面薄而通透、太空膜厚包裹）
      mat.emissiveNode = aerial.scatter.mul(this.uVeilK);
    }
    mat.colorNode = surf.mul(mix(float(1), dayMask, this.uNight));
  }

  _request(chunk) {
    if (this.pending.has(chunk.key)) return;
    this.pending.set(chunk.key, true);
    this.pendingAt.set(chunk.key, performance.now());
    const pool = workerPool();
    const w = pool[this.nextWorker++ % pool.length];
    this.stats.requested++;
    w.postMessage({
      // sys：响应回来时用它把区块派发回本天体（见 workerPool 的 onmessage）
      sys: this.key,
      id: chunk.key, key: chunk.key, face: chunk.face, level: chunk.level,
      ix: chunk.ix, iy: chunk.iy,
      grid: this.baseKeys.has(chunk.key) ? (this.lodCfg.baseGrid ?? 32) : this.lodCfg.grid,
      uvTiles: this.profile.textures?.tilesPerFace ?? 2048,
      uvOffsetU: this.profile.textures?.globalUOffset ?? 0,
      planet: this.planetName ?? 'earth',
      // 基础层内缩量（沿用旧版公式：保持地球原来的地表观感与流式表现）
      baseDrop: this.baseKeys.has(chunk.key)
        ? Math.max(60, this.R * 1.4e-4) : 0,
    });
  }

  _onChunk(data) {
    // 响应回来时区块可能已不在当前选择里（快速绕飞/转向）：直接丢弃并清占位，
    // 避免队列积压、建出无用隐藏网格；后续若再需要会重新请求
    if (!this.baseKeys.has(data.key) && !this.selection.has(data.key)) {
      this.pending.delete(data.key);
      this.pendingAt.delete(data.key);
      return;
    }
    this.inQueue.push(data);
  }

  /** 主线程建区块（受每帧时间预算限制，避免集中到一帧造成 50ms 级卡顿） */
  _buildChunk(data) {
    this.pending.delete(data.key);
    this.pendingAt.delete(data.key);
    // 重发请求后旧响应可能姗姗来迟：同一 key 只保留第一个网格，否则会重叠 z-fighting
    if (this.cache.has(data.key)) return;
    // 排队期间选择已变化：不再需要的块不建网格，避免缓存膨胀与反复驱逐
    if (!this.baseKeys.has(data.key) && !this.selection.has(data.key)) return;
    const geo = new BufferGeometry();
    geo.setAttribute('position', new BufferAttribute(data.positions, 3));
    geo.setAttribute('normal', new BufferAttribute(data.normals, 3));
    if (data.uvs) geo.setAttribute('uv', new BufferAttribute(data.uvs, 2));
    if (data.uvGs) geo.setAttribute('uvG', new BufferAttribute(data.uvGs, 2));
    if (data.morphPos) geo.setAttribute('morphPos', new BufferAttribute(data.morphPos, 3));
    if (data.morphRange) geo.setAttribute('morphRange', new BufferAttribute(data.morphRange, 2));
    geo.setAttribute('color', new BufferAttribute(data.colors, 3));
    geo.setIndex(new BufferAttribute(data.indices, 1));
    geo.computeBoundingSphere();
    const mesh = new Mesh(geo, this.material);
    mesh.matrixAutoUpdate = true;
    mesh.userData.origin = data.origin;
    mesh.userData.minH = data.minH;
    mesh.userData.maxH = data.maxH;
    // 记录四叉树信息，便于新块出现时立即隐藏被它覆盖的旧父块
    mesh.userData.face = data.face;
    mesh.userData.level = data.level;
    mesh.userData.ix = data.ix;
    mesh.userData.iy = data.iy;
    mesh.visible = false; // 等 update() 定位/选中后再显示
    mesh.frustumCulled = true;
    this.cache.set(data.key, mesh);
    this.stats.built++;
    this.root.add(mesh);
  }

  /** 每帧最多花约 ms 毫秒（且不超过 cap 个）建区块 */
  _drainQueue(ms, cap) {
    let n = 0;
    const deadline = performance.now() + ms;
    while (this.inQueue.length && n < cap && performance.now() < deadline) {
      this._buildChunk(this.inQueue.shift());
      n++;
    }
  }

  /** 超时未返回的区块请求：丢弃占位并重发（只重发当前仍然需要的块）
   *  六星系近景实测会整批丢基础区块的响应；这些 key 一直占着 pending，
   *  基础层就永远不齐 → baseReady 永假 → 近景整颗不显示（贴地看到的是远景轻量球）。 */
  _sweepStaleRequests(now) {
    if (now - (this._sweepT ?? 0) < 400) return;
    this._sweepT = now;
    const timeout = this.lodCfg.pendingTimeout_ms ?? 6000;
    const stale = [];
    for (const [key, t] of this.pendingAt) if (now - t > timeout) stale.push(key);
    if (!stale.length) return;
    for (const key of stale) {
      this.pendingAt.delete(key);
      this.pending.delete(key);
      if (this.cache.has(key)) continue;
      if (!(this.baseKeys.has(key) || this.selection?.has(key))) continue;
      const [f, l, ix, iy] = key.split('_').map(Number);
      if (![f, l, ix, iy].every(Number.isFinite)) continue;
      this._request({ key, face: f, level: l, ix, iy });
    }
    console.warn('PLANET_REQ_RETRY ' + this.key + ' x' + stale.length);
  }

  _evict(selected) {
    for (const [key, mesh] of this.cache) {
      if (selected.has(key) || this.baseKeys.has(key)) continue;
      this._releaseChunk(mesh);
      this.cache.delete(key);
      this.stats.evicted++;
    }
  }

  /** 每帧：LOD 选择 + 流式请求 + 相机相对定位 */
  update(camWorldPos, camForward) {
    if (!this.started) { this.root.visible = false; return; }
    // 相机相对渲染：本星球局部坐标 = 世界 - 星球中心 - 相机
    // cam=渲染相机帧（anchor+小偏移）：先减行星中心（精确），再加相机小偏移
    const cam = [
      (camWorldPos.ax - this.center[0]) + camWorldPos.x,
      (camWorldPos.ay - this.center[1]) + camWorldPos.y,
      (camWorldPos.az - this.center[2]) + camWorldPos.z,
    ];
    const dCam = Math.hypot(cam[0], cam[1], cam[2]);
    // 星球中心在相机相对坐标（= -cam）：fx 特效用它摆球形深度代理
    this.camRel = [-cam[0], -cam[1], -cam[2]];
    // 超过可渲染距离：f32 顶点在这个量级已经不够分辨球面（1e13 处相邻数差 60 万米），
    // 再画只会是一团抖动碎片 → 直接隐藏。
    if (!(dCam < MAX_RENDER_D_m)) { this.root.visible = false; return; }
    this.root.visible = true;
    // 请求看门狗（见 _sweepStaleRequests）：让丢失的 worker 响应自愈
    this._sweepStaleRequests(performance.now());
    // 主线程建区块限时（接近段/传送后 worker 会集中返回，分摊到多帧）
    const tDrain = performance.now();
    this._drainQueue(this.lodCfg.chunkBuildMsPerFrame ?? 3.5, 10);
    this.perfDrainMax = Math.max(this.perfDrainMax, performance.now() - tDrain);
    // LOD 选择限频（约 8 次/秒）：每帧重选会在缩放/移动时触发大量区块增删 → 卡顿
    const nowSel = performance.now();
    let sel = this._sel;
    if (!sel || nowSel - (this._selT ?? 0) > 120) {
      const tSel = performance.now();
      sel = selectChunks(cam, camForward, {
        maxLevel: this.lodCfg.maxLevel,
        threshold: this.lodCfg.threshold,
        maxChunks: this.lodCfg.maxChunks,
        radius: this.R,
      });
      this.perfSelMax = Math.max(this.perfSelMax, performance.now() - tSel);
      this._sel = sel;
      this._selT = nowSel;
      this.maxLevel = sel.maxLevel;
      this.selection = new Set(sel.chunks.map(c => c.key));
      this.chunkCount = sel.chunks.length;
      // 预计算每个选中区块的祖先 key 链（分组就绪/覆盖判断每帧复用，避免每帧大量字符串分配）
      this._anc = new Map();
      for (const c of sel.chunks) {
        const ks = [];
        for (let l = c.level - 1; l >= 0; l--) {
          const d = c.level - l;
          ks.push(chunkKey(c.face, l, c.ix >> d, c.iy >> d));
        }
        this._anc.set(c.key, ks);
      }
    }

    // 请求缺失区块（限频选择后配额可小一些，避免单帧生成过多区块造成卡顿）
    let budget = this.lodCfg.chunkBudgetPerFrame ?? 48;
    const missing = sel.chunks
      .filter(c => !this.cache.has(c.key) && !this.pending.has(c.key))
      .sort((a, b) => (a.dist ?? 0) - (b.dist ?? 0));
    for (const c of missing) {
      if (budget-- <= 0) break;
      this._request(c);
    }

    // 定位（相机相对）：所有缓存区块都要更新位置，否则过渡期保留的旧区块会随相机漂移
    for (const mesh of this.cache.values()) {
      const o = mesh.userData.origin;
      mesh.position.set(o[0] - cam[0], o[1] - cam[1], o[2] - cam[2]);
    }

    const now = performance.now();
    const staleMs = this.lodCfg.staleKeep_ms ?? 1200;
    // 四叉树分组就绪：新细节块必须等"父级区域下所有选中块都建好"才整组显现，
    // 与旧父块同帧交接 → 既不重叠（z-fighting 闪烁）也不留洞。
    const total = new Map();    // 祖先 key -> 其下选中叶子数
    const ready = new Map();    // 祖先 key -> 其中已建好的数量
    const visUnder = new Map(); // 祖先 key -> 其中已可见的数量
    const anc = this._anc ?? new Map();
    for (const c of sel.chunks) {
      const has = this.cache.has(c.key);
      for (const ak of anc.get(c.key) ?? []) {
        total.set(ak, (total.get(ak) ?? 0) + 1);
        if (has) ready.set(ak, (ready.get(ak) ?? 0) + 1);
      }
    }
    // 新显现区块限量：已经可见的不变；本帧只让少量新块首次渲染（GPU 上传分摊到多帧）
    let revealBudget = this.lodCfg.chunkRevealPerFrame ?? 24;
    const visSel = new Set();
    for (const c of sel.chunks) {
      const mesh = this.cache.get(c.key);
      if (!mesh) continue;
      if (!mesh.visible) {
        const pk = c.level > 0 ? chunkKey(c.face, c.level - 1, c.ix >> 1, c.iy >> 1) : null;
        const groupReady = !pk || (ready.get(pk) ?? 0) === (total.get(pk) ?? 0);
        if (!groupReady || revealBudget <= 0) continue;
        revealBudget--;
        mesh.visible = true;
      }
      if (mesh.visible) {
        visSel.add(c.key);
        for (const ak of anc.get(c.key) ?? []) visUnder.set(ak, (visUnder.get(ak) ?? 0) + 1);
      }
      mesh.userData.keepUntil = now + staleMs; // 过渡期：被替换后仍保留，填补 LOD 缺口
    }
    // 隐藏被新块覆盖的旧块（基础覆盖层除外）：
    // 1) 祖先块：其下所有选中叶子都已可见 → 整组交接完成，隐藏它
    // 2) 后代块：某个已可见的选中祖先覆盖了它 → 隐藏（远离时粗块接手）
    for (const [key, mesh] of this.cache) {
      if (this.baseKeys.has(key) || !mesh.visible || this.selection.has(key)) continue;
      const t = total.get(key) ?? 0;
      if (t > 0 && (visUnder.get(key) ?? 0) === t) { mesh.visible = false; continue; }
      const ud = mesh.userData;
      for (let l = ud.level - 1; l >= 0; l--) {
        const d = ud.level - l;
        if (visSel.has(chunkKey(ud.face, l, ud.ix >> d, ud.iy >> d))) { mesh.visible = false; break; }
      }
    }
    // 基础覆盖层只作为"兜底"：细节区块齐了（无缺失/无排队/未截断）就整体隐藏，
    // 避免粗基础层与细节层在同片地表上重叠 z-fighting（贴地时来回闪的根源之一）。
    let baseNeeded = this.pending.size > 0 || this.inQueue.length > 0
      || sel.chunks.length >= (this.lodCfg.maxChunks ?? 880);
    if (!baseNeeded) {
      for (const c of sel.chunks) {
        // 基础层区块被选中时由下方强制可见（它就是该区域的兜底覆盖），不算缺口
        if (this.baseKeys.has(c.key)) continue;
        const m = this.cache.get(c.key);
        if (!m || !m.visible) { baseNeeded = true; break; }
      }
    }
    for (const key of this.baseKeys) {
      const mesh = this.cache.get(key);
      if (!mesh) continue;
      if (this.selection.has(key)) {
        // 该粗块同时是当前选中块：恒可见，不能随兜底层开关，
        // 否则"隐藏→判定缺口→再显示"每帧自激振荡 → 地表来回闪。
        mesh.visible = true;
        mesh.userData.keepUntil = now + staleMs;
        continue;
      }
      mesh.visible = baseNeeded;
      mesh.userData.keepUntil = baseNeeded ? now + 1e9 : 0;
    }
    // 非选中区块：过渡期内继续显示，超时隐藏（避免长期叠加）
    for (const [key, mesh] of this.cache) {
      if (this.baseKeys.has(key)) continue;
      if (!this.selection.has(key) && mesh.visible && (mesh.userData.keepUntil ?? 0) <= now) {
        mesh.visible = false;
      }
    }

    // 基础覆盖层是否已全部建好：粗块覆盖整颗星球，一旦齐了就能安全接管，
    // 否则"选中数 > 0 但区块还没建"时切走轻量球，行星会整颗消失一下（远近交替闪）
    let builtBase = 0;
    for (const key of this.baseKeys) if (this.cache.has(key)) builtBase++;
    this.baseReady = this.baseKeys.size > 0 && builtBase === this.baseKeys.size;

    // 大气天穹固定在相机原点（相机相对渲染下即世界原点），
    // 不再随高度缩放或位移：地面 → 大气层 → 太空全程用同一段解析积分，
    // 因此不存在任何高度阈值上的"咔嚓"跳变。
    // 天穹是"以相机为中心的 200 km 壳"（BackSide 铺满屏幕），颜色由 shader
    // 对相机与星球球体解析求交算出来 —— 所以几何体必须固定在相机原点。
    if (!this.airless) this.atmo.mesh.position.set(0, 0, 0);
    this.atmo.uCam.value.set(cam[0], cam[1], cam[2]);
    // 距离淡出系数：60R 之外开始淡、200R 收干净（那时星球在画面里只剩十几像素）。
    // 天穹和地表薄膜共用它，保证"飞远"时既不会留一圈白环，也不会整颗糊成蓝白。
    const fadeK = Math.max(0, Math.min(1, (dCam / this.R - 60) / 140));
    const farK = 1 - fadeK * fadeK * (3 - 2 * fadeK);
    this.atmo.uSkyK.value = farK;
    if (this.uVeilK) this.uVeilK.value = farK;
    // 大气壳半径：atmo.top_m × 描边厚度倍数（ATMO_RIM_K），逐帧同步到屏幕与地表雾
    if (!this.airless) {
      const altM = Math.max(0, dCam - this.R);
      // 地表大气薄膜随高度平滑变厚：0.6×大气顶以下低雾通透，2.2×大气顶以上恢复 1.0 全强度太空大气膜
      if (this.uAerialK) {
        const topA = this.profile.atmo?.top_m || 80000;
        const h0 = topA * 0.6, h1 = topA * 2.2;
        const tH = Math.min(1, Math.max(0, (altM - h0) / Math.max(1, h1 - h0)));
        const smH = tH * tH * (3 - 2 * tH);
        const gk = this.profile.atmo?.groundHazeK ?? 0.28;
        this.uAerialK.value = gk + (1 - gk) * smH;
      }
      // 加宽的描边只在贴地/低轨有意义：高轨上这颗星球在画面里只剩几百像素，
      // 3 倍厚的大气壳会变成一圈比星球本体还显眼的白环（越飞越高越白就是这么来的）。
      // 这里按高度平滑回落到真实大气厚度，2 500 km 开始、12 000 km 落完，全程无跳变。
      const tRim = Math.min(1, Math.max(0, (altM - 2.5e6) / (1.2e7 - 2.5e6)));
      const rimFade = 1 - tRim * tRim * (3 - 2 * tRim);
      const rt = this.R + (this.profile.atmo?.top_m ?? 0) * (1 + (ATMO_RIM_K - 1) * rimFade);
      this.atmo.uRt2.value = rt * rt;
      // 只有行星在画面里有明显视角尺寸时才画天穹：天穹是铺满全屏的 20 次采样光线步进，
      // 星球远到只剩几个像素时整屏计算全是浪费（曲速穿越多颗行星时帧率就是被它拖垮的）。
      // 另外天穹是相机中心球壳、frustumCulled=false，必须再做一次视锥粗筛：
      // 否则星球在镜头后方/画面外时仍会整屏渲染一次全屏光线步进。
      const atmoBounds = rt + (this.profile.atmo?.top_m ?? 0) * 1.5;
      this.atmo.mesh.visible = farK > 0.002 && sphereMayBeVisible(this.camRel, atmoBounds, camForward, this.camera);
    }
    if (this.uCenter) this.uCenter.value.set(-cam[0], -cam[1], -cam[2]);

    // 恒星：光晕面片永远朝向相机，位置放在球心稍微靠相机一侧（避免被自己的球面挡住）
    if (this.glows) {
      const off = Math.min(this.R * 1.6, dCam * 0.5);
      const k = Math.max(0, (dCam - off) / Math.max(1, dCam));
      const ux = -cam[0] * k, uy = -cam[1] * k, uz = -cam[2] * k;
      for (const g of this.glows) {
        g.position.set(ux, uy, uz);
        g.quaternion.copy(this.camera.quaternion);
        g.scale.setScalar(this.R * g.userData.k);
        g.material.opacity = g.userData.op ?? 0.8;
        g.visible = true;
      }
    }
    // 星环：摆到星球中心（相机相对），盘面按 profile.tilt_deg 倾斜
    if (this.ringPivot) this.ringPivot.position.set(-cam[0], -cam[1], -cam[2]);

    // 云层：与地形同坐标系（相机相对），缓慢自转
    if (this.clouds) {
      const cloudBounds = this.R + (this.profile.clouds?.altitude_m ?? 11000) + (this.profile.atmo?.top_m ?? 0) * 1.5;
      this.clouds.mesh.visible = sphereMayBeVisible(this.camRel, cloudBounds, camForward, this.camera);
      this.clouds.mesh.position.set(-cam[0], -cam[1], -cam[2]);
      if (this.clouds.uCenter) this.clouds.uCenter.value.copy(this.clouds.mesh.position);
      const tNow = performance.now();
      const cdt = Math.min(0.1, (tNow - (this._cloudT ?? tNow)) / 1000);
      this._cloudT = tNow;
      this.clouds.mesh.rotation.y += cdt * (this.profile.clouds.speed_rad_s ?? 0);
    }
    // 同步云壳自转角给地表云影采样（无云天体保持 0，CPU 算 sin/cos 不占 GPU 逐像素开销）
    const cloudRotY = this.clouds?.mesh.rotation.y ?? 0;
    this.uCloudCS.value.set(Math.cos(cloudRotY), Math.sin(cloudRotY));

    if (this.cache.size > (this.lodCfg.cacheMax ?? 1400)) this._evict(this.selection);
    // 低空/俯冲过程中旧高度留下的大量隐藏区块不再需要：定期淘汰，
    // 否则每帧都要遍历/更新上千个看不见的区块（matrix、包围球、可见性判断），浪费 CPU 与显存
    const softMax = Math.max(360, this.selection.size * 2 + 120);
    if (this.cache.size > softMax && now - (this._evictT ?? 0) > 1200) {
      this._evictT = now;
      let remove = this.cache.size - Math.max(320, this.selection.size * 2 + 80);
      for (const [key, mesh] of this.cache) {
        if (remove <= 0) break;
        if (this.selection.has(key) || this.baseKeys.has(key)) continue;
        if (mesh.visible && (mesh.userData.keepUntil ?? 0) > now) continue;
        this._releaseChunk(mesh);
        this.cache.delete(key);
        this.stats.evicted++;
        remove--;
      }
    }

    // 只有近处天体才打日志：全近景后同屏天体很多，每颗每秒一行会把控制台刷爆
    if (dCam < this.R * 60 && (!this._dbgT || performance.now() - this._dbgT > 1000)) {
      this._dbgT = performance.now();
      let vis = 0;
      for (const m of this.cache.values()) if (m.visible) vis++;
      const levels = {};
      for (const c of sel.chunks) levels[c.level] = (levels[c.level] || 0) + 1;
      console.log('PLANET_DBG ' + JSON.stringify({
        sel: sel.chunks.length, cache: this.cache.size, visible: vis, pending: this.pending.size,
        level: sel.maxLevel, levels, camAlt: Math.round(Math.hypot(cam[0], cam[1], cam[2]) - this.R),
        camFwd: camForward ? camForward.map(v => +v.toFixed(3)) : null,
        cam: cam.map(v => Math.round(v)),
        lodCfg: [this.lodCfg.maxLevel, this.lodCfg.threshold, this.lodCfg.maxChunks],
      }));
    }
  }
}
