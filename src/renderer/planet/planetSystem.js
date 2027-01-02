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
import { chunkKey, chunkCenterDir, chunkSize } from '../../shared/planet/cubesphere.js';
import { SUN_DIR } from '../../shared/planet/constants.js';
import { CONFIG } from '../../shared/config.js';
import { MeshStandardNodeMaterial, LightsNode } from 'three/webgpu';
import { texture, uv, attribute } from 'three/tsl';
import { makeCraterTexture } from './proceduralTexture.js';
import { createClouds, loadCloudTexture } from './clouds.js';
import { ensurePlanetTerrainMap } from './terrainBakeClient.js';
import { isTerrainEnabled, setTerrainEnabled } from '../../shared/planet/terrain.js';
import { spaceViewAltFor } from '../../shared/planet/terrainScale.js';
import { ATMO_RIM_K } from '../../shared/planet/atmoPresets.js';
import { sunTransmittance, pathAerial, integrateViewColumn, outerLimbGlow } from './atmosphereNodes.js';
import { albedoGainOf } from '../../shared/planet/albedo.js';
import { downscaleTexture } from '../bake/textureBake.js';
import { TerrainChunkBatcher } from './chunkBatcher.js';

// 全局贴图缓存：同一张图（全球图 / 4K 细节 / 法线）只加载一次，多星球共享 → 省内存
const EMPTY_CLOUD_TEX = new DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
EMPTY_CLOUD_TEX.wrapS = RepeatWrapping;
EMPTY_CLOUD_TEX.needsUpdate = true;

const SHARED_TEX = new Map();
const sharedTexLoader = new TextureLoader();

function loadSharedTexture(url) {
  if (!SHARED_TEX.has(url)) {
    SHARED_TEX.set(url, sharedTexLoader.loadAsync(url).then(async (t) => {
      // 贴图烘焙：8K 星球贴图在首次上传前降到 4K（显存/采样带宽降 75%，远中景观感不变）
      try { await downscaleTexture(t, { huge: 4096, large: 4096 }); } catch (e) { console.warn('PLANET_TEX_BAKE_FAIL ' + url + ' :: ' + (e?.message || e)); }
      return t;
    }).catch((e) => {
      console.warn('PLANET_TEX missing ' + url + ' :: ' + (e?.message || e));
      return null;
    }));
  }
  return SHARED_TEX.get(url);
}

/**
 * 等距圆柱贴图的无缝采样：
 * equirectUV(dir) 里 u=atan2(z,x) 在经度 ±180° 处会跳变 2π，直接 texture(map, uv) 用隐式导数求 mip 时，
 * 跳变线上 fwidth 突然爆炸 → 采样落到最低 mip/错误级别 → 球面出现一道细缝（太阳/六星系行星都会中招）。
 * 这里用连续的球面方向 dir 的屏幕导数解析求 uv 的 dx/dy 梯度，再交给 texture(...).grad()，
 * 跨缝处 mip 级别连续；u 方向仍靠 RepeatWrapping 自然回绕。
 */
function sampleEquirectGrad(texNode, dir, uOffset = 0) {
  const dx = dir.dFdx();
  const dy = dir.dFdy();
  const r2 = max(dir.x.mul(dir.x).add(dir.z.mul(dir.z)), float(1e-6));
  const kU = r2.mul(2 * Math.PI);
  const dux = dir.x.mul(dx.z).sub(dir.z.mul(dx.x)).div(kU);
  const duy = dir.x.mul(dy.z).sub(dir.z.mul(dy.x)).div(kU);
  const denom = sqrt(max(float(1).sub(dir.y.mul(dir.y)), float(1e-4))).mul(Math.PI);
  const dvx = dx.y.div(denom);
  const dvy = dy.y.div(denom);
  let uvN = equirectUV(dir);
  if (uOffset) uvN = uvN.add(vec2(uOffset, 0));
  return texture(texNode, uvN).grad(vec2(dux, duy), vec2(dvx, dvy));
}

// ---------------- 全局共享地形 Worker 池 ----------------
// 每个天体不再自带 worker：所有天体都走这一套近景渲染后，同屏可能有上百颗，
// 每颗 2~4 个线程会直接把浏览器打爆。这里固定若干个线程全局复用，
// 请求里带 sys（天体 key），响应再按 key 派发回所属的 PlanetSystem。
const SYSTEMS = new Map();      // key -> PlanetSystem（worker 响应路由表）
const WORKER_POOL = { list: [], next: 0 };

/** 全局应用地形开关：同步主线程/Worker 标志，并更新已创建的所有行星系统 */
export function setPlanetTerrainMode(on) {
  on = !!on;
  setTerrainEnabled(on);
  for (const w of WORKER_POOL.list) {
    w.__ackedEnabled = undefined;   // 等 worker ack 之前不派区块请求
    try { w.postMessage({ type: 'terrainEnabled', enabled: on }); } catch {}
  }
  for (const ps of SYSTEMS.values()) ps.setTerrainSetting?.(on);
}

let __diagSeq = 0;
/** 诊断探针：询问全局地形 worker 池里每个 worker 的状态（地形开关 / 已装高度图 / 已建块数 / 最近错误） */
export function probeTerrainWorkers(timeoutMs = 700) {
  return new Promise((resolve) => {
    const pool = WORKER_POOL.list;
    if (!pool.length) { resolve([]); return; }
    const base = (++__diagSeq) * 100;
    const got = new Map();
    const listeners = [];
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      for (const [w, fn] of listeners) { try { w.removeEventListener('message', fn); } catch {} }
      resolve([...got.values()].sort((a, b) => a.idx - b.idx));
    };
    const timer = setTimeout(finish, timeoutMs);
    pool.forEach((w, idx) => {
      const wantId = base + idx;
      const fn = (e) => {
        const d = e?.data;
        if (d?.type !== 'diagPong' || d.id !== wantId) return;
        got.set(idx, {
          idx, terrainEnabled: !!d.terrainEnabled, maps: d.maps ?? [],
          built: d.built ?? 0, lastError: d.lastError || '',
          ready: !!w.__ready, ackedMaps: w.__ackedMaps ? [...w.__ackedMaps] : [], ackedEnabled: w.__ackedEnabled,
        });
        if (got.size >= pool.length) finish();
      };
      try { w.addEventListener('message', fn); } catch {}
      listeners.push([w, fn]);
      try { w.postMessage({ type: 'diag', id: wantId }); } catch {}
    });
  });
}

/** 把当前地形开关与所有已装好的高度图同步给某个 worker（新建/重建/握手时必须补发：
 *  否则新 worker 没有高度图，生成的区块退化成 h=0 光滑球面，和别的块拼不上 → 随机"缺块"/地形没了）。
 *  重置 ack 记录：worker 处理完会回 stateAck，没 ack 之前 _pickWorker 不会给它派区块请求。 */
function syncWorkerTerrain(w) {
  w.__ackedEnabled = undefined;
  if (!w.__ackedMaps) w.__ackedMaps = new Set();
  w.__ackedMaps.clear();
  try { w.postMessage({ type: 'terrainEnabled', enabled: isTerrainEnabled() }); } catch { return; }
  for (const ps of SYSTEMS.values()) {
    if (ps._terrainMapPayload) {
      try { w.postMessage({ type: 'terrainMap', key: ps.key, map: ps._terrainMapPayload }); } catch {}
    }
  }
}

/** 把地形开关+高度图同步给池里所有 worker（PlanetSystem.init 装好高度图后调用） */
function syncAllWorkersTerrain() {
  for (const w of WORKER_POOL.list) syncWorkerTerrain(w);
}

let __lastWorkerSyncCheck = 0;
/** 兜底巡检（每秒一次）：任何 worker 只要没确认收到地形开关/某天体高度图，就补发。
 *  实测发现：worker 刚创建、模块还在加载时发过去的消息（terrainEnabled/terrainMap/区块请求）
 *  全部石沉大海（日志实证：6 个 worker 都 built=166 但 maps=[]，按 h=0 生成光滑球 → "地形没了只剩贴图"）。
 *  所以不能只"发一次"，必须靠 workerReady 握手 + 每秒巡检补发，且未确认前不给它派活。 */
export function ensureWorkerTerrainSync() {
  const now = performance.now();
  if (now - __lastWorkerSyncCheck < 1000) return;
  __lastWorkerSyncCheck = now;
  if (!WORKER_POOL.list.length) return;
  const enabled = isTerrainEnabled();
  for (const w of WORKER_POOL.list) {
    if (!w.__ready) continue; // 还没握手：等 workerReady 事件里全量同步
    if (w.__ackedEnabled !== enabled) {
      try { w.postMessage({ type: 'terrainEnabled', enabled }); } catch {}
    }
    if (!enabled) continue;
    for (const ps of SYSTEMS.values()) {
      if (!ps._terrainMapPayload) continue;
      if (w.__ackedMaps && w.__ackedMaps.has(ps.key)) continue;
      console.warn('TERRAIN_WORKER_RESYNC ' + ps.key);
      try { w.postMessage({ type: 'terrainMap', key: ps.key, map: ps._terrainMapPayload }); } catch {}
    }
  }
}

/** 创建单个地形 worker；出错时原地重建（旧实现只打日志，死掉的 worker 留在轮询池里
 *  会吞掉 1/N 的请求永不返回 → 那些区块反复超时重试仍随机缺失） */
function spawnTerrainWorker() {
  const w = new Worker(new URL('./terrainWorker.js', import.meta.url), { type: 'module' });
  w.__ready = false;
  w.__ackedEnabled = undefined;
  w.__ackedMaps = new Set();
  w.onmessage = (e) => {
    const d = e.data || {};
    // worker 模块加载完成握手：此时起消息才会被正常处理 → 立即重发地形开关+高度图，等它 ack
    if (d.type === 'workerReady') {
      w.__ready = true;
      syncWorkerTerrain(w);
      return;
    }
    if (d.type === 'stateAck') {
      if (d.kind === 'enabled') w.__ackedEnabled = !!d.enabled;
      else if (d.kind === 'map' && d.key) (w.__ackedMaps ??= new Set()).add(d.key);
      return;
    }
    const ps = SYSTEMS.get(d.sys);
    if (ps) ps._onChunk(d);
  };
  w.onerror = (e) => {
    console.error('terrainWorker error, respawn:', e?.message || e);
    try { w.terminate(); } catch {}
    const i = WORKER_POOL.list.indexOf(w);
    if (i >= 0) {
      const nw = spawnTerrainWorker();
      WORKER_POOL.list[i] = nw;
      syncWorkerTerrain(nw);
    }
  };
  return w;
}

function workerPool() {
  if (WORKER_POOL.list.length) return WORKER_POOL.list;
  // 关闭地形时只需要生成 6 块低模球面，保留 1~2 个 Worker 足够，进一步照顾低配电脑
  const want = CONFIG.planetLod.workers ?? 4;
  const n = Math.max(1, isTerrainEnabled() ? want : Math.min(2, want));
  for (let i = 0; i < n; i++) {
    const w = spawnTerrainWorker();
    WORKER_POOL.list.push(w);
    syncWorkerTerrain(w);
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
    map: tex ?? null, color, transparent: true, alphaTest: 0.02,
    side: DoubleSide, toneMapped: false,
    // 不透明星环会把像素写入深度缓冲，随后的大气天穹（renderOrder=1，附加混合的临边辉光）
    // 深度测试失败 → 辉光加不到环上，看起来像星环硬压在星球亮边"外壳"上面。
    // 改成透明+不写深度： opaque 行星先写深度把环的远侧正确遮住；环在透明队列里先画（renderOrder 0）、
    // 云层(0.5)、大气天穹(1) 最后叠加辉光 → 环位于临边辉光之下，衔接自然。
    depthWrite: false, depthTest: true,
  });
  const mesh = new Mesh(geo, mat);
  mesh.renderOrder = 0;               // 必须小于大气天穹(1)：让辉光叠在环上
  mesh.rotation.x = -Math.PI / 2;     // 铺在赤道面（XZ）
  mesh.frustumCulled = false;
  return mesh;
}

// CDLOD 几何渐变：顶点按"到相机距离"从自身高度渐变到父级插值高度。
// 相机相对渲染下相机恒在原点，modelWorldMatrix 变换后的长度即视距。
// 层级切换瞬间子块表面已完全等于父块表面 → 无跳动；层级边界高度连续 → 无台阶。
function attachMorph(mat) {
  const pos = attribute('position', 'vec3');
  // 用整块统一的"区块中心到相机距离"（局部原点经模型矩阵平移即中心），
  // 逐顶点 dist 会让同块近/远顶点形变进度不同，在 LOD 切换边界对不上父块 → 黑缝。
  const dist = length(modelWorldMatrix.mul(vec4(0.0, 0.0, 0.0, 1.0)).xyz);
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

  // 天穹基础半径 200 km；实际渲染时每帧把整球放大到"相机到本星球最远几何之外"
  // （见 update 里的 domeScale），保证所有地形/星环/飞船都写深度并挡住天穹，
  // 天穹只铺在没有几何的背景像素上。若天穹离相机太近（固定 200 km），
  // 超出地平线但高于参考球面的山体会被天穹球面挡在身后 → 天空色盖在山体上形成亮带/硬边。
  const DOME_R = 200e3;
  const mesh = new Mesh(new SphereGeometry(DOME_R, 48, 24), mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = 1;       // 在太阳之后：地平线处大气会遮住太阳
  mesh.name = 'atmosphere';
  mesh.userData.domeR = DOME_R;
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
    // 地形块合批：4 个兄弟区块合并成 1 个 draw call（逻辑仍由原区块 Mesh 承载）
    this._chunkBatcher = new TerrainChunkBatcher(this.root, () => this.material);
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
    this.terrainMap = null;
    // 视角模式：'space' = 太空整球原子渲染（整片可见球冠一次建齐再整组切换，不逐块拼）；
    // 'surface' = 近地流式 LOD。切换时先预热目标集，建齐后原子交接。
    this.viewMode = null;
    // 整体预载（玩家进入 6×直径范围）：整球一次建齐、固定不再换块（不流式）
    this._fullPin = false;
    this._fullWanted = new Set(); // 本次预载期间需要的全部区块（响应不因选择集变化而丢弃）
    this._fullCut = null;         // { chunks, set } 进入 full 时按根节点 CDLOD 规则选定的整球切片
    this._fullLeaves = new Set(); // full 模式当前可见叶子（覆盖整球的完备平铺，相邻最多差一级 → 水密）
    this._fullSwapDone = false;   // 整球切片是否已建齐并整体接管显示
    this._fullDirectShow = false; // 进入时没有任何可显示的旧块 → 整球块建一块显一块
    this._fullRevealQ = null;     // 整球就绪后分批显现队列（按离相机由近到远）
    this._fullKeep = new Set();   // full 模式建过的区块（离开预载区后也不淘汰、不占常规缓存配额）
    this._fullRefineT = 0;        // 上次细化调度时刻
    this._fullRecut = null;       // 回退中：{ chunks, set } 按当前相机重切的整球切片（建齐后原子替换）
    this._fullRecutT = 0;         // 上次回退替换完成的时刻（限流）
    this._fullCutCam = null;      // 当前整球切片的锚点相机位置（判断是否需要回退）
    this._horizonT = 0;           // 上次地平线剔除扫查时刻
    this._horizonHidden = 0;      // 当前被地平线剔除的区块数（诊断用）
    this._terrainMapPayload = null; // 发给 worker 的高度图载荷（worker 重建时补发用）
    this._frontier = new Set();   // space 模式当前正在显示的完整区块集
    this._frontierReady = false;
    this._warmSel = null;         // 预热中的下一模式区块集（Set）
    this._warmChunks = null;      // 预热区块列表（含 face/level/ix/iy，用于请求）
    this._warmT = 0;
    this._spaceAltPrev = null;    // 上一帧相机高度（检测快速缩放，缩放中推迟重选，避免整组重建反复作废）
    this._spaceZoomT = 0;         // 最近一次检测到"正在快速缩放"的时刻
    // 无大气天体（月球等）：不加天穹，天空直接是星空
    if (!this.airless) this.root.add(this.atmo.mesh);

    // 恒星：两层光晕面片（近处耀眼、远处仍是一个亮星）。挂在 root 上，
    // 每帧摆到"球心稍微靠相机一侧"，保证光晕不会被自己的球面挡住。
    this.glows = null;
    if (this.isStar) {
      const tex = glowTexture();
      this.glows = [];
      // 纹理球体本身已是太阳表面：光晕只保留贴边薄日冕，避免把恒星盖成一个纯光球
      for (const [k, op] of [[1.18, 0.30], [2.1, 0.10]]) {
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
    // 地形开关（开始界面永久设置，默认关闭）：关闭时只用 level 0 六块低模球面，
    // 不烘焙高度图、不流式细分，低配电脑也能稳定渲染。
    this.terrainOn = isTerrainEnabled();
    this.lodCfg = this._lodCfgFor(this.terrainOn);
    this.started = false;      // 区块流式是否已启动（远离时挂起）
    this.starting = false;
    this.texLoaded = false;
    this.texPromise = null;
    this.cloudsDone = false;
    this.ringDone = false;
  }

  /** 按地形开关派生 LOD 配置：关闭时锁定最粗的 6 块（光滑球面），不再细分/流式请求 */
  _lodCfgFor(on) {
    const base = { ...CONFIG.planetLod, ...(this.profile.lod ?? {}) };
    if (on) return base;
    return {
      ...base,
      maxLevel: 0,
      maxChunks: 12,
      baseLevel: 0,
      cacheMax: 64,
      maxPending: 8,
      chunkRevealPerFrame: 12,
      chunkBudgetPerFrame: 12,
    };
  }

  /** 外部（main.js 按玩家飞船距离）设定整体预载：进入范围后全球地形建齐常显，离开恢复正常流式 */
  setFullPin(on) { this._fullPin = !!on; }

  /** 建立世界/切场景前用：该天体地形是否已"完整建齐"（卡住 planetReady，
   *  避免加载结束瞬间地形还在逐块建 → 每次进入有时完整、有时缺一块、有时几乎没建出来） */
  isEntryTerrainReady() {
    if (!this.terrainOn) return true;
    if (!this.started) return false;
    if (this.viewMode === 'full') return !!this._fullSwapDone;
    if (this.viewMode === 'space') return !!this._frontierReady;
    const chunks = this._sel?.chunks;
    if (!chunks || !chunks.length) return false;
    for (const c of chunks) if (!this.cache.has(c.key)) return false;
    return true;
  }

  /** 导出日志用：一次性把该天体地形渲染链路的完整状态打成可读对象（定位缺块/地形消失用） */
  diagSnapshot() {
    const cut = this._fullCut;
    const cutSet = cut?.set ?? null;
    const missingCut = [];
    if (cutSet) {
      for (const k of cutSet) if (!this.cache.has(k)) { missingCut.push(k); if (missingCut.length >= 12) break; }
    }
    const now = performance.now();
    const pendingAges = [];
    for (const [k, t] of this.pendingAt) {
      pendingAges.push([k, Math.round(now - t)]);
      if (pendingAges.length >= 12) break;
    }
    const cacheLevels = {};
    const visLevels = {};
    let visN = 0;
    for (const m of this.cache.values()) {
      const l = m.userData.level;
      cacheLevels[l] = (cacheLevels[l] || 0) + 1;
      if (m.visible) { visN++; visLevels[l] = (visLevels[l] || 0) + 1; }
    }
    const cutLevels = {};
    if (cut) for (const c of cut.chunks) cutLevels[c.level] = (cutLevels[c.level] || 0) + 1;
    const tm = this.terrainMap;
    return {
      R: this.R, started: this.started, starting: this.starting, terrainOn: this.terrainOn,
      terrainable: !!this.profile?.terrainable,
      terrainMap: tm ? { w: tm.w, h: tm.h, maxH: tm.maxH, stats: tm.stats, bakedMs: tm.bakedMs, workerMs: tm.workerMs } : null,
      profileHasMap: !!this.profile?.__terrainMap,
      payloadReady: !!this._terrainMapPayload,
      viewMode: this.viewMode, fullPin: this._fullPin, swapDone: this._fullSwapDone,
      directShow: this._fullDirectShow, revealQ: this._fullRevealQ ? this._fullRevealQ.length : -1,
      cut: cut ? { n: cut.chunks.length, levels: cutLevels } : null,
      missingCut, wanted: this._fullWanted.size, leaves: this._fullLeaves.size,
      cache: this.cache.size, visible: visN, visibleLevels: visLevels, cacheLevels,
      pending: this.pending.size, pendingAges, inQueue: this.inQueue.length,
      baseReady: this.baseReady, baseKeys: this.baseKeys.size, selection: this.selection.size,
      keep: this._fullKeep.size, requested: this.stats.requested, built: this.stats.built, evicted: this.stats.evicted,
      maxLevel: this.maxLevel, chunkCount: this.chunkCount,
      lastCamAlt: this._lastCam ? Math.round(Math.hypot(this._lastCam[0], this._lastCam[1], this._lastCam[2]) - this.R) : null,
      rootVisible: this.root?.visible,
    };
  }

  /** 运行期切换地形开关（开始界面点击后立即生效；进入游戏前只改配置，已启动则重建区块） */
  setTerrainSetting(on) {
    on = !!on;
    if (this.terrainOn === on) return;
    this.terrainOn = on;
    if (!on) {
      if (this.profile?.__terrainMap) delete this.profile.__terrainMap;
      this.terrainMap = null;
    }
    this.lodCfg = this._lodCfgFor(on);
    if (this.started || this.starting) {
      this.suspend();
      this._sel = null;
      this.maxLevel = 0;
      this.chunkCount = 0;
    }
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
      // 可地形行星（地球/月球/类地与岩石行星）：按自身全球贴图预烘焙一次高度图，
      // 主线程 + 所有地形 Worker 共用，渲染顶点 / 法线 / 碰撞都查同一张图。
      // 地形关闭时不烘焙高度图：所有天体按光滑球面渲染（高度场 0），碰撞也按光滑球面
      if (this.terrainOn && this.profile.terrainable) {
        // 偶发烘焙失败（启动瞬间解码/内存抖动）不能静默放过：所有星球解析振幅为 0，
        // 没有高度图 → terrainHeight 恒 0 → 整颗变光滑球（"地形直接没了"）。失败就重试几次。
        for (let attempt = 0; attempt < 2 && !this.terrainMap; attempt++) {
          this.terrainMap = await ensurePlanetTerrainMap(this.key, this.profile);
          if (!this.terrainMap && attempt < 1) await new Promise((r) => setTimeout(r, 200));
        }
        if (this.terrainMap) {
          const tm = this.terrainMap;
          const payload = {
            w: tm.w, h: tm.h, maxH: tm.maxH, gamma: tm.gamma ?? 0.72,
            data: tm.data, key: this.key, stats: tm.stats || null,
          };
          this._terrainMapPayload = payload;
        } else {
          console.warn('TERRAIN_MAP_MISSING ' + this.key);
        }
      } else {
        this.terrainMap = null;
        this._terrainMapPayload = null;
      }
      // 把地形开关+高度图同步给所有 worker：发完不算数，worker 回 stateAck 之前
      // _pickWorker 不会给它派任何区块请求（杜绝按 h=0 生成光滑球面的块进缓存）；
      // 若此刻 worker 还在加载模块（消息会丢），workerReady 握手 + 每秒巡检会补发。
      syncAllWorkersTerrain();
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
      console.log('PLANET_INIT ' + this.key + ' terrainMap=' + (this.terrainMap ? 'ok' : 'NONE')
        + ' terrainOn=' + this.terrainOn + ' R=' + Math.round(this.R) + ' workers=' + workerPool().length
        + ' workerFlags=' + workerPool().map((w, i) => i + ':' + (w ? 'on' : 'x')).join(','));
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
    this._chunkBatcher?.removeChunk(mesh);
    this.root.remove(mesh);
    mesh.dispose();
    mesh.geometry.dispose();
  }

  /** 远离时挂起：释放区块几何、隐藏根节点（贴图保留，便于再次靠近；worker 是全局池，不动） */
  suspend() {
    if (!this.started) return;
    for (const mesh of this.cache.values()) this._releaseChunk(mesh);
    this.cache.clear();
    this._chunkBatcher?.clear();
    this.pending.clear();
    this.pendingAt.clear();
    this.inQueue.length = 0;
    this.baseKeys.clear();
    this.baseReady = false;
    this.selection.clear();
    this._sel = null;
    this.viewMode = null;
    this._fullWanted.clear();
    this._fullLeaves.clear();
    this._fullSwapDone = false;
    this._fullRevealQ = null;
    this._fullCut = null;
    this._fullKeep.clear();
    this._fullRecut = null;
    this._fullCutCam = null;
    this._horizonHidden = 0;
    this._frontier.clear();
    this._frontierReady = false;
    this._warmSel = null;
    this._warmChunks = null;
    this._spaceAltPrev = null;
    this._spaceZoomT = 0;
    this.root.visible = false;
    this.started = false;
  }

  /** 加载全球地图 + 无缝细节 + 法线（路径来自 profile；无贴图的天体直接用顶点色） */
  async loadTextures() {
    // 恒星：不吃场景灯光（自发光），但不再是纯色光球 —— 所有星系恒星统一贴太阳表面贴图，
    // 球体半径直接用 profile.radius_m（配置多大就渲染多大），按球面方向实时采样等距圆柱 UV。
    if (this.isStar) {
      const texUrl = this.profile?.textures?.global ?? 'app://bundle/assets/textures/solar/2k_sun.jpg';
      const sunTex = await loadSharedTexture(texUrl).catch(() => null);
      if (sunTex) {
        sunTex.colorSpace = SRGBColorSpace;
        sunTex.wrapS = RepeatWrapping;
        sunTex.wrapT = ClampToEdgeWrapping;
        sunTex.anisotropy = Math.min(16, this.renderer?.capabilities?.getMaxAnisotropy?.() ?? 8);
        sunTex.needsUpdate = true;
      }
      const mat = new MeshBasicNodeMaterial({ side: FrontSide, toneMapped: false });
      if (sunTex) {
        const dirW = normalize(positionWorld.sub(this.uCenter));
        const tex = sampleEquirectGrad(sunTex, vec3(dirW.x, dirW.y, dirW.z.mul(-1)), 0);
        // 自发光输出：保留太阳贴图的米粒组织/黑子/边缘细节，整体略提亮；按主星配置色轻微染色（可见光色差）
        const tint = attribute('color', 'vec3');
        const tintK = tint.mul(0.22).add(0.78);
        mat.colorNode = tex.rgb.mul(tintK).mul(1.42);
      } else {
        mat.colorNode = attribute('color', 'vec3').mul(1.55);
      }
      attachMorph(mat);
      this.material = mat;
      console.log('PLANET_STAR ' + this.key + ' tex=' + (sunTex ? '2k_sun' : 'fallback') + ' R=' + this.R);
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
      // 解析梯度采样，跨 ±180° 经度缝时 mip 连续，不再出现细缝
      const macro = sampleEquirectGrad(global, vec3(dir.x, dir.y, dir.z.mul(-1)), cfg.globalUOffset ?? 0);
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
      const cden = sampleEquirectGrad(this.cloudTexShadow, vec3(hitL.x, hitL.y, hitL.z.negate()), 0).r;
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

  /** 选一个「已握手、且已确认收到地形开关/本天体高度图」的 worker；
   *  没有一个合格就返回 null（宁可这一帧不发，也绝不把区块发给会按 h=0 生成光滑球面的 worker） */
  _pickWorker() {
    const pool = workerPool();
    const n = pool.length;
    if (!n) return null;
    const enabled = isTerrainEnabled();
    const needMap = this.terrainOn && !!this.profile?.terrainable && !!this._terrainMapPayload;
    for (let i = 0; i < n; i++) {
      const idx = (this.nextWorker + i) % n;
      const w = pool[idx];
      if (!w.__ready || w.__ackedEnabled !== enabled) continue;
      if (needMap && !(w.__ackedMaps && w.__ackedMaps.has(this.key))) continue;
      this.nextWorker = idx + 1;
      return w;
    }
    return null;
  }

  _request(chunk) {
    if (this.pending.has(chunk.key)) return false;
    const w = this._pickWorker();
    if (!w) return false;
    this.pending.set(chunk.key, true);
    this.pendingAt.set(chunk.key, performance.now());
    this.stats.requested++;
    const ok = (() => { try { w.postMessage({
      // sys：响应回来时用它把区块派发回本天体（见 workerPool 的 onmessage）
      sys: this.key,
      id: chunk.key, key: chunk.key, face: chunk.face, level: chunk.level,
      ix: chunk.ix, iy: chunk.iy,
      grid: this.baseKeys.has(chunk.key) ? (this.lodCfg.baseGrid ?? 32) : this.lodCfg.grid,
      uvTiles: this.profile.textures?.tilesPerFace ?? 2048,
      uvOffsetU: this.profile.textures?.globalUOffset ?? 0,
      planet: this.planetName ?? 'earth',
      lodThreshold: this.lodCfg.threshold ?? 0.5,
      // 基础层不再人为下沉：它只在新细节集尚未建齐时单独显示（整球兜底），
      // 或本身被选中时显示；与细节块不再重叠，因此不会从山里穿出来也不会露出深色缝。
      baseDrop: 0,
    }); return true; } catch { return false; } })();
    if (!ok) {
      this.pending.delete(chunk.key);
      this.pendingAt.delete(chunk.key);
      return false;
    }
    return true;
  }

  /** 整球 CDLOD 切片：与流式 selectChunks 同一套"尺寸/距离"角尺寸规则，从根节点（level 0）递归，
   *  六面全部、含背阳面（backfaceCull:false + fullSphere:true）。
   *  关键：不能"固定从 level 4 起、只往下细化"——被强制留在 level 4 的远处小块会被 morph 到 level 3
   *  父表面，与相邻已细化小块的高度对不上 → 地平线/晨昏圈一圈裂缝缺块；
   *  也不能每 120ms 重选（整球重选 → 反复换块、反复请求 → 卡顿）。
   *  这里进入预载区时选一次定死，之后只做四叉树"整组细化、只前进不回退"（见 _fullRefineTick）：
   *  每次细化都是父块换成 m≈1（几何等价于父表面）的四个子块，任意时刻平铺完备、水密。 */
  _fullCutChunks(cam, camForward) {
    const sel = selectChunks(cam, camForward, {
      maxLevel: this.lodCfg.maxLevel,
      threshold: this.lodCfg.threshold,
      maxChunks: Math.max(this.lodCfg.maxChunks ?? 1200, 4000),
      radius: this.R,
      backfaceCull: false,
      fullSphere: true,
    });
    return { chunks: sel.chunks, set: new Set(sel.chunks.map((c) => c.key)) };
  }

  _chunkNeeded(key) {
    // 整体预载：只认固定整球集（及其细化子块）；其余旧模式的响应直接丢弃
    if (this.viewMode === 'full') {
      return this._fullWanted.has(key) || this.baseKeys.has(key);
    }
    return this.baseKeys.has(key)
      || (this.selection && this.selection.has(key))
      || this._frontier.has(key)
      || (this._warmSel && this._warmSel.has(key));
  }

  _onChunk(data) {
    // worker 里生成某块抛异常（已在 worker 内 catch 回传 error）：清占位、记日志，等超时重试补
    if (data.error) {
      this.pending.delete(data.key);
      this.pendingAt.delete(data.key);
      console.warn('CHUNK_WORKER_ERR ' + this.key + ' ' + data.key + ' :: ' + data.error);
      return;
    }
    // 响应回来时区块可能已不在当前选择里（快速绕飞/转向）：直接丢弃并清占位，
    // 避免队列积压、建出无用隐藏网格；后续若再需要会重新请求
    if (!this._chunkNeeded(data.key)) {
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
    if (!this._chunkNeeded(data.key)) return;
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
    // 位置由 update 手动写入并 updateMatrix()，关掉每帧自动 compose：
    // 缓存里上千块（大量隐藏）时不再每帧重算所有矩阵。
    mesh.matrixAutoUpdate = false;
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
    this._chunkBatcher?.addChunk(mesh);
    // 整体预载：整球块建好即接入（在 update 的 place 循环之前，同帧摆到相机相对位置）
    if (this.viewMode === 'full') {
      const wanted = this._fullWanted.has(data.key);
      if (wanted) this._fullKeep.add(data.key); // 预载集常驻保护，离开预载区后不淘汰
      if (!this._fullSwapDone) {
        // 无旧块可顶：建一块显一块（只显本次切片的块，基础层等其他块不显，避免重叠 z-fighting）
        if (this._fullDirectShow && !this._fullRevealQ && wanted) mesh.visible = true;
      } else {
        this._fullTrySwap(data.face, data.level, data.ix, data.iy);
      }
    }
  }

  /** 整体预载细化：某子块建好时，若其父块是当前可见叶子且 4 个子块都已建好 → 整组替换（父隐、4 子显）。
   *  O(1) 触发、不逐帧扫全表；只前进不回退，任意时刻可见块都是整球的完备平铺（不会缺块）。 */
  _fullTrySwap(face, level, ix, iy) {
    if (level < 1) return;
    const pIx = ix >> 1, pIy = iy >> 1;
    const pk = chunkKey(face, level - 1, pIx, pIy);
    if (!this._fullLeaves.has(pk)) return;
    const kids = [];
    for (let i = 0; i < 4; i++) {
      const k = chunkKey(face, level, pIx * 2 + (i & 1), pIy * 2 + (i >> 1));
      const m = this.cache.get(k);
      if (!m) return;
      kids.push([k, m]);
    }
    this._fullLeaves.delete(pk);
    const pm = this.cache.get(pk);
    if (pm) pm.visible = false;
    // 触发点可能在 update 的 place 循环之后（_fullRefineTick）：新显示的块必须立即摆到相机相对位置，
    // 否则会有一帧停在旧位置（表现为闪一下/缺一角）
    const cam = this._lastCam;
    for (const [k, m] of kids) {
      this._fullWanted.add(k);
      this._fullKeep.add(k);
      if (!m.visible) {
        m.visible = true;
        if (cam) {
          const o = m.userData.origin;
          m.position.set(o[0] - cam[0], o[1] - cam[1], o[2] - cam[2]);
          m.updateMatrix();
        }
      }
      this._fullLeaves.add(k);
    }
  }

  /** 整体预载的周期细化调度（约 150ms 一次）：
   *  1) 可见叶子按 尺寸/距离 需要更细时请求缺失子块；
   *  2) 若四个子块早已在缓存里（离开又回到预载区、或子块曾被淘汰后重发）→ 直接整组替换。
   *     旧实现只在"最后一块刚建好"的 _buildChunk 里触发替换，且细化候选还会跳过 _fullWanted 里已有的 key，
   *     一旦出现"四兄弟都在缓存却没换块 / 子块被淘汰后永不重请求"，父块就永远停在粗层 → 表现为大片缺细节/缺块。
   *  3) 叶子块本身不在缓存（极端情况下被淘汰/丢失）→ 重新请求。
   *  每拍请求上限固定 24、在途上限 64：6 个 worker 足够打满，不把主线程/CPU 灌爆造成掉帧。 */
  _fullRefineTick(cam, maxPending) {
    const maxL = this.lodCfg.maxLevel ?? 8;
    const thr = this.lodCfg.threshold ?? 0.5;
    const cands = [];
    const heal = [];
    for (const key of [...this._fullLeaves]) {
      const ud = this.cache.get(key)?.userData;
      if (!ud) {
        this._fullWanted.add(key);
        heal.push(key);
        continue;
      }
      if (ud.level >= maxL) continue;
      const cd = chunkCenterDir(ud.face, ud.level, ud.ix, ud.iy);
      const size = chunkSize(ud.level, this.R);
      const dist = Math.max(1, Math.hypot(cd[0] * this.R - cam[0], cd[1] * this.R - cam[1], cd[2] * this.R - cam[2]) - size * 0.5);
      if (size / dist <= thr) continue;
      // 四兄弟全在缓存 → 立即整组替换（与 _buildChunk 的即时替换等价，补上遗漏场景）
      let allCached = true;
      const kids = [];
      for (let i = 0; i < 4; i++) {
        const cix = ud.ix * 2 + (i & 1), ciy = ud.iy * 2 + (i >> 1);
        const ckey = chunkKey(ud.face, ud.level + 1, cix, ciy);
        if (!this.cache.has(ckey)) allCached = false;
        kids.push({ key: ckey, face: ud.face, level: ud.level + 1, ix: cix, iy: ciy });
      }
      if (allCached) {
        this._fullTrySwap(ud.face, ud.level + 1, ud.ix * 2, ud.iy * 2);
        continue;
      }
      const cr = chunkSize(ud.level + 1, this.R) / dist;
      for (const k of kids) {
        if (this.cache.has(k.key) || this.pending.has(k.key)) continue;
        k.r = cr;
        cands.push(k);
      }
    }
    for (const key of heal) {
      if (this.pending.has(key)) continue;
      const [f, l, ix, iy] = key.split('_').map(Number);
      if (![f, l, ix, iy].every(Number.isFinite)) continue;
      cands.push({ key, face: f, level: l, ix, iy, r: 1e9 });
    }
    if (!cands.length) return;
    cands.sort((a, b) => b.r - a.r);
    let left = Math.min(24, Math.max(0, maxPending - this.pending.size));
    for (const c of cands) {
      if (left <= 0) break;
      this._fullWanted.add(c.key);
      if (!this._request(c)) break; // 没有就绪 worker（未握手/未 ack 高度图）：下一拍再发
      left--;
    }
  }

  /** 把区块摆到当前相机相对位置（与 update 内 place 等价；供 _lastCam 场景下复用） */
  _placeChunk(m) {
    const cam = this._lastCam;
    const o = m.userData.origin;
    if (cam) { m.position.set(o[0] - cam[0], o[1] - cam[1], o[2] - cam[2]); m.updateMatrix(); }
  }

  /** 地平线剔除（每 100ms 扫一遍整球叶子）：
   *  相机在行星阴影锥（以相机为顶点、与行星相切的圆锥，半角 α=asin(R/d)）内、
   *  且整块都在切线圆之外的叶子一律隐藏 —— 它们被行星本体挡住，画了也是白画。
   *  判定用区块几何包围球（含地形起伏，高山不会被误藏）：
   *    ① 距离条件：最近点超过切线圆距离 L=sqrt(d²-R²)（近处块绝不剔除）；
   *    ② 角度条件：区块切线锥完全落在阴影锥内，即 θ + γ ≤ α
   *       （θ=区块中心相对锥轴的偏角，γ=包围球角半径；等价写成 cosθ > cos(α-γ) 免三角函数调用）。
   *  旧尝试按"中心方向"剔除，跨地平线的小块被误隐藏 → 地平线缺块；包围球判定没有这个问题。 */
  _fullHorizonTick(cam, now) {
    if (this.viewMode !== 'full' || !this._fullSwapDone) return;
    if (now - this._horizonT < 100) return;
    this._horizonT = now;
    const d = Math.hypot(cam[0], cam[1], cam[2]);
    const R = this.R;
    if (!(d > R + 5)) {
      // 相机几乎贴海面（<5m）/在行星内：切线几何退化，全部保持显示
      if (this._horizonHidden) {
        for (const key of this._fullLeaves) {
          const m = this.cache.get(key);
          if (m && !m.visible) { m.visible = true; m.userData.horizonHidden = false; this._placeChunk(m); }
        }
        this._horizonHidden = 0;
      }
      return;
    }
    const L = Math.sqrt(d * d - R * R);   // 相机到切线圆的距离
    const sinA = R / d, cosA = L / d;     // 阴影锥半角 α：sinα=R/d, cosα=L/d
    let hidden = 0;
    for (const key of this._fullLeaves) {
      const m = this.cache.get(key);
      if (!m) continue;
      const bs = m.geometry.boundingSphere;
      const rho = bs ? bs.radius : 0;
      const o = m.userData.origin;
      // 区块包围球心（局部中心 + origin），含地形起伏
      const K0 = o[0] + (bs ? bs.center.x : 0);
      const K1 = o[1] + (bs ? bs.center.y : 0);
      const K2 = o[2] + (bs ? bs.center.z : 0);
      const dx = K0 - cam[0], dy = K1 - cam[1], dz = K2 - cam[2];
      const D = Math.hypot(dx, dy, dz);
      const vis = m.visible, hid = !!m.userData.horizonHidden;
      let occ = false;
      if (rho > 0 && D > rho && D - rho > L) {
        const sinG = Math.min(1, rho / D);
        const cosG = Math.sqrt(1 - sinG * sinG);
        // cosθ = (K-C)·(-C) / (D·d)
        const cosT = -(dx * cam[0] + dy * cam[1] + dz * cam[2]) / (D * d);
        if (cosT > cosA * cosG + sinA * sinG) occ = true;
      }
      if (occ) {
        if (vis) { m.visible = false; m.userData.horizonHidden = true; }
        hidden++;   // 统计当前被剔除总数（诊断用），而非本次新增
      } else if (hid) {
        m.userData.horizonHidden = false;
        m.visible = true;
        this._placeChunk(m);
      }
    }
    this._horizonHidden = hidden;
  }

  /** 回退检查（每 2s 一次）：相机离开当前整球切片的锚点足够远（水平 >2% 半径或高度变化 >25%）
   *  且新旧切片差异明显时，按当前相机位置重切整球 CDLOD 切片。
   *  细化"只前进不回退"曾让绕飞一圈后整球被钉在最细层（地球 8862 块、显存 2.5GB）；
   *  重切让远处的细块降回粗层，配合缓存上限重新生效，显存随飞随降。 */
  _fullRecutCheck(cam, camForward) {
    this._fullRecutT = performance.now();
    if (!this._fullCut || !this._fullCutCam) return;
    const pa = this._fullCutCam;
    {
      const moved = Math.hypot(cam[0] - pa[0], cam[1] - pa[1], cam[2] - pa[2]);
      const alt = Math.hypot(cam[0], cam[1], cam[2]) - this.R;
      const pAlt = Math.hypot(pa[0], pa[1], pa[2]) - this.R;
      const altChanged = Math.abs(alt - pAlt) > Math.max(20000, Math.abs(pAlt) * 0.25);
      if (moved < this.R * 0.02 && !altChanged) return;
    }
    const cut2 = this._fullCutChunks(cam, camForward);
    // 与当前叶子集差异 <8%：白折腾，放弃（防止悬停/慢速巡航时反复整组换块）
    const cur = this._fullLeaves;
    let diff = 0;
    for (const k of cut2.set) if (!cur.has(k)) diff++;
    for (const k of cur) if (!cut2.set.has(k)) diff++;
    if (diff * 12 < cut2.set.size + cur.size) return;
    this._fullRecut = { chunks: cut2.chunks, set: cut2.set };
    // 立即切换"需要"判定：回退期间 worker 只服务新切片；旧叶子的细化请求不再发起
    this._fullWanted = new Set(cut2.set);
    console.log('PLANET_FULL_RECUT_START ' + this.key + ' cut=' + cut2.chunks.length
      + ' missing=' + cut2.chunks.filter(c => !this.cache.has(c.key)).length);
  }

  /** 回退执行（每帧）：按预算补发新切片缺失区块的请求；全部建齐后一帧内原子替换显示。
   *  替换时旧细块直接隐藏（几何与新粗层 m≈1 等价，不露洞），_fullKeep 收缩到新切片 →
   *  不再被保留的旧块交给缓存上限淘汰，显存随之回落。 */
  _fullRecutTick(now) {
    const rc = this._fullRecut;
    if (!rc) return;
    // 兜底：30s 还没建齐（worker 丢响应且 sweep 也补不齐）→ 放弃本次回退，恢复原状态继续细化
    if (!rc.t0) rc.t0 = now;
    if (now - rc.t0 > 30000) {
      console.warn('PLANET_FULL_RECUT_TIMEOUT ' + this.key + ' cut=' + rc.chunks.length);
      this._fullWanted = new Set(this._fullLeaves);
      this._fullRecut = null;
      this._fullRefineT = now;
      return;
    }
    const maxPending = Math.max(this.lodCfg.maxPending ?? 64, 64);
    let left = Math.min(24, Math.max(0, maxPending - this.pending.size));
    for (const c of rc.chunks) {
      if (left <= 0) break;
      if (this.cache.has(c.key) || this.pending.has(c.key)) continue;
      if (!this._request(c)) break;
      left--;
    }
    for (const k of rc.set) {
      if (!this.cache.has(k)) return;   // 还有缺失：下一帧继续
    }
    // 全部就绪 → 原子替换
    for (const [key, mesh] of this.cache) {
      const want = rc.set.has(key);
      if (want && !mesh.visible) { mesh.visible = true; mesh.userData.horizonHidden = false; this._placeChunk(mesh); }
      else if (!want && mesh.visible) { mesh.visible = false; mesh.userData.horizonHidden = false; }
    }
    this._fullLeaves = new Set(rc.set);
    this._fullWanted = new Set(rc.set);   // 丢弃细化期间混进来的旧叶子子块占位
    this._fullCut = { chunks: rc.chunks, set: rc.set };
    this._fullKeep = new Set(rc.set);
    let ml = 0;
    for (const c of rc.chunks) if (c.level > ml) ml = c.level;
    this.maxLevel = ml;
    this.chunkCount = rc.chunks.length;
    this.selection = new Set(rc.set);
    this._fullCutCam = this._lastCam ? this._lastCam.slice() : null;
    this._fullRecut = null;
    this._fullRefineT = now;
    this._horizonT = 0;   // 下一帧立即重扫地平线
    console.log('PLANET_FULL_RECUT ' + this.key + ' cut=' + rc.chunks.length + ' cache=' + this.cache.size);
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
    // 超时收紧到 2.5s：丢响应/worker 重建后最多 2.5s 就自动补回，而不是黑/缺 6 秒
    const timeout = this.lodCfg.pendingTimeout_ms ?? 2500;
    const stale = [];
    for (const [key, t] of this.pendingAt) if (now - t > timeout) stale.push(key);
    if (!stale.length) return;
    for (const key of stale) {
      this.pendingAt.delete(key);
      this.pending.delete(key);
      if (this.cache.has(key)) continue;
      if (!this._chunkNeeded(key)) continue;
      const [f, l, ix, iy] = key.split('_').map(Number);
      if (![f, l, ix, iy].every(Number.isFinite)) continue;
      this._request({ key, face: f, level: l, ix, iy });
    }
    console.warn('PLANET_REQ_RETRY ' + this.key + ' x' + stale.length);
  }

  _evict(selected) {
    for (const [key, mesh] of this.cache) {
      if (selected.has(key) || this.baseKeys.has(key) || this._frontier.has(key)
        || (this._warmSel && this._warmSel.has(key)) || this._fullKeep.has(key)) continue;
      this._releaseChunk(mesh);
      this.cache.delete(key);
      this.stats.evicted++;
    }
  }

  _buildAnc(chunks) {
    const anc = new Map();
    for (const c of chunks) {
      const ks = [];
      for (let l = c.level - 1; l >= 0; l--) {
        const d = c.level - l;
        ks.push(chunkKey(c.face, l, c.ix >> d, c.iy >> d));
      }
      anc.set(c.key, ks);
    }
    return anc;
  }

  _spaceSel(cam, camForward) {
    return selectChunks(cam, camForward, {
      maxLevel: this.lodCfg.maxLevel,
      threshold: this.lodCfg.threshold,
      // 太空整球要一次覆盖整个可见球冠（含镜头后方那部分），上限放宽避免截断留洞
      maxChunks: Math.max(this.lodCfg.maxChunks ?? 900, 1400),
      radius: this.R,
      // 太空整球模式：按相机位置选整个可见球冠（与镜头朝向无关），转视角不换块
      backfaceCull: false,
    });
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
    this._lastCam = cam;
    const dCam = Math.hypot(cam[0], cam[1], cam[2]);
    // 星球中心在相机相对坐标（= -cam）：fx 特效用它摆球形深度代理
    this.camRel = [-cam[0], -cam[1], -cam[2]];
    // 超过可渲染距离：f32 顶点在这个量级已经不够分辨球面（1e13 处相邻数差 60 万米），
    // 再画只会是一团抖动碎片 → 直接隐藏。
    if (!(dCam < MAX_RENDER_D_m)) { this.root.visible = false; return; }
    this.root.visible = true;
    // 用地形 Worker 巡检（每秒）：补发丢了的地形开关/高度图，未 ack 的 worker 不派区块
    ensureWorkerTerrainSync();
    // 请求看门狗（见 _sweepStaleRequests）：让丢失的 worker 响应自愈
    this._sweepStaleRequests(performance.now());
    // ---------------- 视角模式与目标区块集 ----------------
    const camAlt = dCam - this.R;
    const spaceAlt = spaceViewAltFor(this.profile, this.terrainMap?.maxH ?? null);
    // 整体预载（玩家在 6×直径内）：全球常显模式，进出时保留已显示区块，不清缓存
    const fullPin = this._fullPin && this.terrainOn;
    if (fullPin && this.viewMode !== 'full') {
      this.viewMode = 'full';
      this._warmSel = null; this._warmChunks = null; this._warmT = 0;
      this._frontier.clear(); this._frontierReady = false;
      this._spaceAltPrev = null; this._spaceZoomT = 0;
      // 整球 CDLOD 切片：进入预载区时按当前相机位置选一次定死（覆盖六面整球，含背阳面）。
      // 切片建齐前旧模式可见块保持显示；建齐后整体接管，之后只做"整组细化、只前进不回退"。
      const cut = this._fullCutChunks(cam, camForward);
      this._fullCut = cut;
      this._fullCutCam = cam.slice();   // 回退检查的移动基准
      this._fullWanted = new Set(cut.set);
      this._fullLeaves = new Set();
      this._fullSwapDone = false;
      this._fullRevealQ = null;
      this._fullRefineT = 0;
      let hadVisible = false;
      for (const m of this.cache.values()) if (m.visible) { hadVisible = true; break; }
      this._fullDirectShow = !hadVisible;
      let ml = 0;
      for (const c of cut.chunks) if (c.level > ml) ml = c.level;
      this._sel = { chunks: cut.chunks, maxLevel: ml };
      this._selT = performance.now();
      this.maxLevel = ml;
      this.chunkCount = cut.chunks.length;
      this._anc = null;
      this.selection = new Set(cut.set);
    } else if (!fullPin && this.viewMode === 'full') {
      this.viewMode = null;
      this._fullWanted.clear();
      this._fullLeaves.clear();
      this._fullSwapDone = false;
      this._fullRevealQ = null;
      this._fullCut = null;
      this._fullRecut = null;
      this._fullCutCam = null;
      this._sel = null;
      this._warmSel = null; this._warmChunks = null; this._warmT = 0;
      this._frontier.clear(); this._frontierReady = false;
      this._spaceAltPrev = null; this._spaceZoomT = 0;
    }
    if (!this.viewMode) this.viewMode = camAlt >= spaceAlt ? 'space' : 'surface';
    // 主线程建区块限时：预载期只放宽一点（太多会在一帧里上传大批顶点 → 明显掉帧）
    const tDrain = performance.now();
    this._drainQueue(fullPin ? 3.5 : (this.lodCfg.chunkBuildMsPerFrame ?? 3.5), fullPin ? 16 : 10);
    this.perfDrainMax = Math.max(this.perfDrainMax, performance.now() - tDrain);
    const nowSel = performance.now();
    const place = (mesh) => {
      const o = mesh.userData.origin;
      mesh.position.set(o[0] - cam[0], o[1] - cam[1], o[2] - cam[2]);
      mesh.updateMatrix();
    };
    // 先把上一帧可见区块同步到相机相对位置（后面判断旧块是否仍在镜头前方要用当前位置）；
    // 隐藏块跳过：它们真正显示时再 place，缓存很大时省掉大量无效矩阵计算。
    for (const mesh of this.cache.values()) if (mesh.visible) place(mesh);
    // 地形块合批同步（可见性变化本帧会被下一帧同步；合并几何按时间预算渐进构建）
    if (this._chunkBatcher && this._chunkBatcher.groups.size) {
      this._chunkBatcher.sync(cam, this.viewMode === 'full' ? 2.5 : 1.2);
    }

    const rebuild = (makeSel) => {
      const tSel = performance.now();
      const sel = makeSel();
      this.perfSelMax = Math.max(this.perfSelMax, performance.now() - tSel);
      this._sel = sel;
      this._selT = nowSel;
      this.maxLevel = sel.maxLevel;
      this.selection = new Set(sel.chunks.map(c => c.key));
      this.chunkCount = sel.chunks.length;
      this._anc = this._buildAnc(sel.chunks);
    };

    if (this.viewMode === 'full') {
      // 整体预载：整球区块集进入时已定死，这里不再重选（无流式换块）
    } else if (this.viewMode === 'space') {
      // 太空：按相机位置选整个可见球冠（与镜头朝向无关，转视角不换块）；
      // 缩放/移动后新集在后台建，旧整球继续显示，建齐才原子替换。
      // 连续快速缩放时推迟重选：否则每 120 ms 换一整套区块，旧 worker 结果全作废 → 卡顿。
      const dAltFrame = this._spaceAltPrev == null ? 0 : Math.abs(camAlt - this._spaceAltPrev);
      this._spaceAltPrev = camAlt;
      if (dAltFrame > Math.max(80, Math.abs(camAlt) * 0.008)) this._spaceZoomT = nowSel;
      const zoomBusy = nowSel - (this._spaceZoomT ?? 0) < 140;
      if (camAlt >= spaceAlt * 0.5
        && (!this._sel || (!zoomBusy && nowSel - (this._selT ?? 0) > 120))) {
        rebuild(() => this._spaceSel(cam, camForward));
        this._spaceZoomT = nowSel;
      }
    } else if (!this._sel || nowSel - (this._selT ?? 0) > 120) {
      rebuild(() => selectChunks(cam, camForward, {
        maxLevel: this.lodCfg.maxLevel,
        threshold: this.lodCfg.threshold,
        maxChunks: this.lodCfg.maxChunks,
        radius: this.R,
      }));
    }
    const sel = this._sel;

    // 请求缺失区块（带全局在途上限：快速缩放/飞行时不会把几百个即将废弃的区块灌满 worker 队列）
    // 预载期在途上限固定 64：6 个 worker 足够打满；上限过大（旧 128）会让 worker 队列压满、CPU 长时间满载 → 掉帧
    const maxPending = fullPin ? Math.max(this.lodCfg.maxPending ?? 64, 64) : (this.lodCfg.maxPending ?? 64);
    const requestMissing = (chunks, cap) => {
      if (!chunks) return 0;
      let left = Math.min(cap, Math.max(0, maxPending - this.pending.size));
      if (left <= 0) return 0;
      const missing = [];
      for (const c of chunks) if (!this.cache.has(c.key) && !this.pending.has(c.key)) missing.push(c);
      if (!missing.length) return left;
      missing.sort((a, b) => (a.dist ?? 0) - (b.dist ?? 0));
      for (const c of missing) {
        if (left <= 0) break;
        if (!this._request(c)) break;
        left--;
      }
      return Math.max(0, left);
    };
    // 基础覆盖层补发：worker 未握手/未 ack 时 init 里的基础块请求会被跳过（不入 pending），这里补齐
    if (!this.baseReady) {
      for (const key of this.baseKeys) {
        if (this.cache.has(key) || this.pending.has(key)) continue;
        const [f, l, ix, iy] = key.split('_').map(Number);
        if (![f, l, ix, iy].every(Number.isFinite)) continue;
        if (!this._request({ key, face: f, level: l, ix, iy })) break;
      }
    }
    requestMissing(sel.chunks, fullPin ? 24 : Math.min(40, this.lodCfg.chunkBudgetPerFrame ?? 48));

    // 预热下一模式：太空下降时预热近地流式集；近地上升时预热太空整球集。
    // 预热块只建不显示，整集就绪后原子接管，切换过程不露半成品。
    let warmWanted = false;
    if (this.viewMode === 'full') {
      // 预载模式没有 space/surface 切换，无需预热
    } else if (this.viewMode === 'space') {
      warmWanted = camAlt < spaceAlt * 1.8;
      if (warmWanted && (!this._warmSel || nowSel - this._warmT > 250)) {
        const ws = selectChunks(cam, camForward, {
          maxLevel: this.lodCfg.maxLevel,
          threshold: this.lodCfg.threshold,
          maxChunks: this.lodCfg.maxChunks,
          radius: this.R,
        });
        this._warmChunks = ws.chunks;
        this._warmSel = new Set(ws.chunks.map(c => c.key));
        this._warmT = nowSel;
      }
    } else {
      warmWanted = camAlt > spaceAlt * 1.35;
      if (warmWanted && (!this._warmSel || nowSel - this._warmT > 250)) {
        const ws = this._spaceSel(cam, camForward);
        this._warmChunks = ws.chunks;
        this._warmSel = new Set(ws.chunks.map(c => c.key));
        this._warmT = nowSel;
      }
    }
    if (!warmWanted) { this._warmSel = null; this._warmChunks = null; }
    if (this._warmSel && this._warmChunks) requestMissing(this._warmChunks, 16);

    const now = performance.now();
    const staleMs = this.lodCfg.staleKeep_ms ?? 1200;
    const allCached = (set) => {
      if (!set || !set.size) return false;
      for (const k of set) if (!this.cache.has(k)) return false;
      return true;
    };
    const sameSet = (a, b) => {
      if (!a || !b || a.size !== b.size) return false;
      for (const k of a) if (!b.has(k)) return false;
      return true;
    };
    const show = (mesh, on) => {
      if (on) {
        if (!mesh.visible) { mesh.visible = true; place(mesh); }
      } else if (mesh.visible) {
        mesh.visible = false;
      }
    };

    if (this.viewMode === 'full') {
      // ---------- 整体预载：整球 CDLOD 切片（进入时选一次定死，之后只整组细化不回退） ----------
      const cut = this._fullCut;
      if (cut && !this._fullSwapDone) {
        // 整球切片尚未建齐：旧模式的可见块保持显示（不露半成品）；
        // 刚到达/刚启动没有任何可见旧块时，建好一块显一块（见 _buildChunk）。
        if (!this._fullRevealQ) {
          let ready = true;
          for (const k of cut.set) if (!this.cache.has(k)) { ready = false; break; }
          if (ready) {
            // 切片就绪：按离相机由近到远排好序，每帧显现一小批（避免一帧上传大批顶点数据造成卡顿）。
            // 分批期间旧块保持可见（始终有覆盖、不漏空洞），全部显完再隐藏旧块进入细化阶段。
            const d2 = (c) => {
              const cd = chunkCenterDir(c.face, c.level, c.ix, c.iy);
              const dx = cd[0] * this.R - cam[0], dy = cd[1] * this.R - cam[1], dz = cd[2] * this.R - cam[2];
              return dx * dx + dy * dy + dz * dz;
            };
            // 直显模式（启动时无旧块）：切片块都已经可见 → 直接收尾，不用再走一遍分批显现
            let allVisible = this._fullDirectShow;
            if (allVisible) {
              for (const c of cut.chunks) {
                const m = this.cache.get(c.key);
                if (!m || !m.visible) { allVisible = false; break; }
              }
            }
            if (allVisible) {
              for (const [key, mesh] of this.cache) {
                if (!cut.set.has(key) && mesh.visible) mesh.visible = false;
              }
              this._fullLeaves = new Set(cut.set);
              this._fullSwapDone = true;
              this._fullRefineT = now;
              console.log('PLANET_FULL_READY ' + this.key + ' cut=' + cut.chunks.length + ' cache=' + this.cache.size + ' direct=1');
            } else {
              this._fullRevealQ = cut.chunks.slice().sort((a, b) => d2(a) - d2(b)).map((c) => c.key);
            }
          }
        } else {
          let n = 0;
          while (this._fullRevealQ.length && n < 48) {
            const k = this._fullRevealQ.shift();
            const m = this.cache.get(k);
            if (m && !m.visible) show(m, true);
            n++;
          }
          if (!this._fullRevealQ.length) {
            for (const [key, mesh] of this.cache) {
              if (!cut.set.has(key) && mesh.visible) mesh.visible = false;
            }
            this._fullLeaves = new Set(cut.set);
            this._fullSwapDone = true;
            this._fullRevealQ = null;
            this._fullRefineT = now;
            console.log('PLANET_FULL_READY ' + this.key + ' cut=' + cut.chunks.length + ' cache=' + this.cache.size + ' direct=0');
          }
        }
      } else if (cut) {
        // 整球定死后的运行期调度：
        //  1) 地平线剔除（每 100ms）：整块位于行星阴影锥内的叶子不画 —— 从前只靠视锥剔除，
        //     背面/地平线下的几千个区块每帧都提交 draw call（4771 次），是贴地飞行的最大静态税。
        //     （旧的失败尝试是"中心方向点剔除"，细化后跨地平线的小块被误隐藏造成缺块；
        //      现在用区块包围球 + 阴影锥精确判定，整块都在锥内才隐藏，不会切掉跨线块。）
        //  2) 即时细化换块由 _buildChunk → _fullTrySwap 在子块建好时完成（O(1)）；
        //     周期调度还负责补齐"四兄弟已在缓存却没换块 / 叶子块丢失重请求"的情况。
        //  3) 回退（_fullRecutCheck）：细化只前进曾导致绕飞一圈后整球全被钉在最细层
        //     （8862 块缓存、显存 2.5GB）——相机移动足够远后按当前位置重切整球切片，
        //     新切片在后台建齐再原子替换，远处的细块降回粗层、缓存随飞随收。
        this._fullHorizonTick(cam, now);
        if (this._fullRecut) {
          // 回退建齐期间细化继续跑：旧叶子在新相机附近的细化结果与新切片高度重合，
          // 相当于提前建好新切片的精细块，不白烧 worker
          if (now - this._fullRefineT > 150) {
            this._fullRefineT = now;
            this._fullRefineTick(cam, maxPending);
          }
          this._fullRecutTick(now);
        } else {
          if (now - this._fullRefineT > 150) {
            this._fullRefineT = now;
            this._fullRefineTick(cam, maxPending);
          }
          if (now - this._fullRecutT > 2000) this._fullRecutCheck(cam, camForward);
        }
      }
    } else if (this.viewMode === 'space') {
      // 太空整球：整片可见球冠全部建好才一次性显示；切换前旧整球保持不动（不露半成品/拼块）
      if (allCached(this.selection) && (!this._frontierReady || !sameSet(this.selection, this._frontier))) {
        const keep = this.selection;
        for (const [key, mesh] of this.cache) {
          show(mesh, keep.has(key));
          mesh.userData.keepUntil = mesh.visible ? now + 1e9 : 0;
        }
        this._frontier = new Set(keep);
        this._frontierReady = true;
        // 旧整球里没被新集用到的块释放掉，避免缓存越积越多（预载集常驻保护，不释放）
        for (const [key, mesh] of [...this.cache]) {
          if (keep.has(key) || this.baseKeys.has(key) || this._fullKeep.has(key)) continue;
          this._releaseChunk(mesh);
          this.cache.delete(key);
          this.stats.evicted++;
        }
      } else if (!this._frontierReady) {
        // 首次进入太空：整球细节还没建齐，先只显示基础粗球兜底（真高度，不和细节重叠）
        for (const [key, mesh] of this.cache) show(mesh, this.baseKeys.has(key));
      } else {
        // 新集还在建：旧 frontier 保持可见，半成品目标块全部隐藏
        for (const [key, mesh] of this.cache) {
          if (this._frontier.has(key)) {
            show(mesh, true);
            mesh.userData.keepUntil = now + 1e9;
          } else {
            show(mesh, false);
          }
        }
      }
      // 降入大气层：预热好的近地集全部就绪 → 原子切换到 surface
      if (camAlt < spaceAlt && allCached(this._warmSel)) {
        const keep = this._warmSel;
        for (const [key, mesh] of this.cache) {
          const on = keep.has(key);
          show(mesh, on);
          mesh.userData.keepUntil = on ? now + staleMs : 0;
        }
        this.viewMode = 'surface';
        this._frontier.clear();
        this._frontierReady = false;
        this._spaceAltPrev = null;
        this._spaceZoomT = 0;
        this._sel = { chunks: this._warmChunks, maxLevel: this.maxLevel };
        this._selT = nowSel;
        this.selection = new Set(keep);
        this.chunkCount = this._warmChunks.length;
        this._anc = this._buildAnc(this._warmChunks);
        this._warmSel = null;
        this._warmChunks = null;
        this._warmT = 0;
      }
    } else {
      // ---------- 近地流式：按四叉树分组逐步显现/交接 ----------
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
          show(mesh, true);
        }
        if (mesh.visible) {
          visSel.add(c.key);
          for (const ak of anc.get(c.key) ?? []) visUnder.set(ak, (visUnder.get(ak) ?? 0) + 1);
        }
        mesh.userData.keepUntil = now + staleMs;
      }
      // 隐藏被新块覆盖的旧块（基础覆盖层除外）：
      // 旧父块要等它下面的选中子块全部可见才隐藏；旧细块一旦有新的可见祖先也立刻隐藏。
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
      // 还没被新块覆盖的旧块：只要仍可能出现在镜头前方就继续保留作过渡覆盖，
      // 不再按 staleKeep 时间硬隐藏（旧逻辑超时直接隐藏 → 新块还没建好时露出一块黑洞，
      // 几秒后新块齐了才恢复；这就是"飞着飞着一块黑掉、过几秒正常"的根因）。
      // 已经转到镜头身后的旧块才过期满隐藏并被淘汰，避免越积越多。
      const fwLen = camForward ? Math.hypot(camForward[0], camForward[1], camForward[2]) || 1 : 1;
      const fwx = camForward ? camForward[0] / fwLen : 0;
      const fwy = camForward ? camForward[1] / fwLen : 0;
      const fwz = camForward ? camForward[2] / fwLen : 0;
      for (const [key, mesh] of this.cache) {
        if (this.baseKeys.has(key) || this.selection.has(key) || !mesh.visible) continue;
        let inFront = true;
        if (camForward) {
          const p = mesh.position;
          const dd = Math.hypot(p.x, p.y, p.z) || 1;
          const bs = mesh.geometry.boundingSphere;
          const rr = bs ? bs.radius : 0;
          const dotF = (p.x * fwx + p.y * fwy + p.z * fwz) / dd;
          inFront = dotF > -(Math.min(1, rr / dd) + 0.05);
        }
        if (inFront) {
          mesh.userData.keepUntil = now + staleMs;
          continue;
        }
        if ((mesh.userData.keepUntil ?? 0) <= now) mesh.visible = false;
      }
      // 基础层只在"选中的就是基础块"或"还没有任何细节块（首次加载）"时显示；
      // 不再拿它当流式过渡补丁，避免和细节层重叠造成穿山/黑缝/一块块变。
      let anyDetailVisible = false;
      for (const [key, mesh] of this.cache) {
        if (!this.baseKeys.has(key) && mesh.visible) { anyDetailVisible = true; break; }
      }
      for (const key of this.baseKeys) {
        const mesh = this.cache.get(key);
        if (!mesh) continue;
        const inSel = this.selection.has(key);
        show(mesh, inSel || !anyDetailVisible);
        mesh.userData.keepUntil = mesh.visible ? now + (inSel ? staleMs : 1e9) : 0;
      }
      // 升入太空：太空整球集预热完成 → 原子切换到 space
      if (camAlt > spaceAlt * 1.35 && allCached(this._warmSel)) {
        const keep = this._warmSel;
        for (const [key, mesh] of this.cache) {
          const on = keep.has(key);
          show(mesh, on);
          mesh.userData.keepUntil = on ? now + 1e9 : 0;
        }
        this.viewMode = 'space';
        this._spaceAltPrev = null;
        this._spaceZoomT = nowSel;
        this.selection = new Set(keep);
        this._frontier = new Set(keep);
        this._frontierReady = true;
        this._sel = { chunks: this._warmChunks, maxLevel: this.maxLevel };
        this._selT = nowSel;
        this.chunkCount = this._warmChunks.length;
        this._anc = this._buildAnc(this._warmChunks);
        this._warmSel = null;
        this._warmChunks = null;
        this._warmT = 0;
      }
    }

    // 基础覆盖层是否已全部建好（保留字段兼容旧日志/巡检）
    let builtBase = 0;
    for (const key of this.baseKeys) if (this.cache.has(key)) builtBase++;
    this.baseReady = this.baseKeys.size > 0 && builtBase === this.baseKeys.size;

    // 大气天穹固定在相机原点（相机相对渲染下即世界原点），
    // 不再随高度缩放或位移：地面 → 大气层 → 太空全程用同一段解析积分，
    // 因此不存在任何高度阈值上的"咔嚓"跳变。
    // 天穹是"以相机为中心的 200 km 壳"（BackSide 铺满屏幕），颜色由 shader
    // 对相机与星球球体解析求交算出来 —— 所以几何体必须固定在相机原点。
    if (!this.airless) {
      // 天穹球半径必须大于当前相机到该星球任意几何（地表/山体/星环/云）的距离，
      // 它才会被这些几何用深度测试正确遮住；固定 200 km 时，远处高出参考球面的
      // 山体会跑到天穹球后面，天穹的加色天空直接盖在山体上 → 地平线亮带/球壳挡地。
      this.atmo.mesh.position.set(0, 0, 0);
      const domeR = Math.max(200e3, dCam + this.R * 4 + (this.profile.atmo?.top_m ?? 0));
      this.atmo.mesh.scale.setScalar(domeR / (this.atmo.mesh.userData.domeR || 200e3));
    }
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

    if (fullPin) {
      // 预载期不做常规淘汰：已建区块全部保留（绕飞回来直接命中缓存，不用重建）。
      // 只设一个安全上限：超限时淘汰"已隐藏、且不在当前预载集/叶子/选择集里"的旧块。
      const FULL_CACHE_CAP = 5000;
      if (this.cache.size > FULL_CACHE_CAP) {
        let remove = this.cache.size - FULL_CACHE_CAP;
        for (const [key, mesh] of this.cache) {
          if (remove <= 0) break;
          if (mesh.visible || this.baseKeys.has(key) || this.selection.has(key)
            || this._fullWanted.has(key) || this._fullLeaves.has(key)) continue;
          this._releaseChunk(mesh);
          this.cache.delete(key);
          this.stats.evicted++;
          remove--;
        }
      }
    } else {
      // 预载集常驻保护：离开预载区后也不淘汰、不占常规缓存配额，
      // 再次进入预载区直接命中缓存，不用重建成千区块（否则每次进出预载区都会重卡一遍）。
      let keepN = 0;
      for (const k of this._fullKeep) if (this.cache.has(k)) keepN++;
      const cacheN = this.cache.size - keepN;
      const fbSet = this._fullKeep;
      if (cacheN > (this.lodCfg.cacheMax ?? 1400)) this._evict(this.selection);
      // 低空/俯冲过程中旧高度留下的大量隐藏区块不再需要：定期淘汰，
      // 否则每帧都要遍历/更新上千个看不见的区块（matrix、包围球、可见性判断），浪费 CPU 与显存
      const softMax = Math.max(360, this.selection.size * 2 + 120);
      if (cacheN > softMax && now - (this._evictT ?? 0) > 1200) {
        this._evictT = now;
        let remove = cacheN - Math.max(320, this.selection.size * 2 + 80);
        for (const [key, mesh] of this.cache) {
          if (remove <= 0) break;
          if (this.selection.has(key) || this.baseKeys.has(key) || this._frontier.has(key)
            || (this._warmSel && this._warmSel.has(key)) || (fbSet && fbSet.has(key))) continue;
          if (mesh.visible && (mesh.userData.keepUntil ?? 0) > now) continue;
          this._releaseChunk(mesh);
          this.cache.delete(key);
          this.stats.evicted++;
          remove--;
        }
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
        fullPin: this._fullPin, swapDone: this._fullSwapDone,
        leaves: this._fullLeaves.size, hHidden: this._horizonHidden,
        recut: this._fullRecut ? 1 : 0,
      }));
    }
  }
}
