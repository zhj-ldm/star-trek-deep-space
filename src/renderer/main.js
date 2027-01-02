// 渲染层入口：行星（cube-sphere LOD + 大气单次散射）+ 企业号 D + 飞行控制 + HUD
import {
  Scene, PerspectiveCamera, Color, Vector3, Quaternion, Group, Matrix4,
  DirectionalLight, HemisphereLight, AmbientLight, PointLight,
  ACESFilmicToneMapping, AgXToneMapping, NeutralToneMapping, ReinhardToneMapping, LinearToneMapping,
  Mesh, InstancedMesh, InstancedBufferAttribute, SphereGeometry, BoxGeometry, CylinderGeometry, MeshStandardMaterial, MeshBasicMaterial, Euler,
} from 'three';
import { WebGPURenderer, RenderPipeline, PMREMGenerator } from 'three/webgpu';
import { pass, renderOutput } from 'three/tsl';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { fxaa } from 'three/addons/tsl/display/FXAANode.js';
import { CONFIG, warpSpeed } from '../shared/config.js';
import { dPos, distP, relIn, setRel, moveBy, vsub, vadd } from '../shared/coord.js';
import { FlightController } from '../shared/flightController.js';
import { smoothTurnTowards } from '../shared/smoothTurn.js';
import { OrbitCameraRig } from '../shared/cameraRig.js';
import { loadShip, loadShipInterior, buildCarvedHull, setShipEnvironment, setShipEnvIntensity, setEmissiveScale, getEmissiveScale, getShipEnvIntensity, setShipMinRoughness, getShipMinRoughness, setHullMatteParams, getHullMatteParams, setSurfaceDimParams, getSurfaceDimParams } from './ship/shipModel.js';
import { ShipInstancer } from './ship/shipInstancing.js';
import { PlanetSystem, setPlanetTerrainMode, probeTerrainWorkers } from './planet/planetSystem.js';
import { ensurePlanetTerrainMap } from './planet/terrainBakeClient.js';
import { PlanetFlight } from '../shared/planet/flightEnv.js';
import { R_PLANET, SUN_DIR, AIRLESS, PROFILE, PLANET_KEY } from '../shared/planet/constants.js';
import { PROFILES } from '../shared/planet/profiles.js';
import { terrainHeight, readTerrainEnabled, isTerrainEnabled } from '../shared/planet/terrain.js';
import { FACES } from '../shared/planet/cubesphere.js';
import { createStarfieldTexture, createSpaceEnvTexture } from './space/starfield.js';
import { galaxyProfileKey } from '../shared/galaxy/galaxyProfiles.js';
import { AU_m, EARTH_HELIO_POS_m } from '../shared/solar/solarBodies.js';
import { WarpFx } from './effects/warpFx.js';
import { CinematicDirector } from './cinematics/director.js';
import { BajoranWormholeSystem } from './space/bajoranWormholeSystem.js';
import {
  NebulaSystem, NEBULA_KEY, NEBULA_LABEL, NEBULA_CENTER_OFFSET_M,
  NEBULA_ARRIVE_RADIUS_M, NEBULA_HALF_LENGTH_M, NEBULA_HALF_WIDTH_M,
} from './space/nebulaSystem.js';
import {
  VGerNebulaSystem, VGER_KEY, VGER_LABEL, VGER_CENTER_OFFSET_M,
  VGER_ARRIVE_RADIUS_M, VGER_HALF_LENGTH_M, VGER_HALF_WIDTH_M,
} from './space/vgerNebulaSystem.js';
import { ShipAudio } from './audio/shipAudio.js';
import { BgmPlayer } from './audio/bgmPlayer.js';
import { Autopilot } from './autopilot.js';
import { loadShipCatalog, presentStartScreen } from './startScreen.js';
import { showLoading, setLoading, hideLoading, loadingError, yieldForPaint } from './loadingScreen.js';
import { prepareCampaign, readCampaign, listCampaigns } from './campaign/campaignRuntime.js';
import { CombatSystem } from './combat/CombatSystem.js';
import { NpcCombat } from './combat/npcCombat.js';
import { TractorBeamSystem } from './tractorBeam.js';
import { FleetAI } from './fleet/fleetAI.js';
import { FxLayer } from './combat/fxLayer.js';
import { SpatialGrid } from './combat/spatialGrid.js';
import { ShipExplosion, buildExplosionWarmupGroup } from './combat/shipExplosion.js';
import { damagedMaterialFor, prewarmHullBurn } from './combat/hullBurn.js';
import { updatePhaserImpactFx, updatePhaserHitFlashFx } from './combat/phaserImpactFx.js';
import { resolveShipModelUrl, mergeShipInstance } from '../shared/ship/shipConfig.js';
import { normalizeCampaignEntry, findForcedPlayerDef, withPlacement, hasPlacement, resolveFleetList, CAMPAIGN_FLEET_ID } from '../shared/campaign/campaignEntry.js';
import { interiorCameraPose } from '../shared/ship/interiorView.js';
import {
  placementOf, defaultOrbitKm, orbitBasis, bodyGamePos,
  helioToGame, gameToHelio, nearestBodyKeyHelio, detectionRadiusM,
} from '../shared/scenario/scenario.js';
import { OpsMenu } from './opsMenu.js';
import { DockingSystem, dockingPose } from './docking.js';
import { GalaxyMap, galaxyFmt } from './starmap/galaxyMap.js';
import { GALAXY_SYSTEMS } from '../shared/galaxy/galaxyData.js';
import { L, onLangChange } from '../shared/i18n.js';
import { createLookPanel, LOOK_STORAGE_KEY } from './lookPanel.js';
import { runHugFlight } from './perf/hugFlight.js';
import { runPhaserTest } from './perf/phaserTest.js';
import {
  captureRuntimeScene, applyAiRuntimeSnapshot, applyPlayerRuntimeSnapshot, applySnapshotHealth, getShipActualPose,
} from './sceneSnapshot.js';

// ---------------- 帧时环形缓冲（「一键导出日志」定位掉帧用） ----------------
// 逐帧记录帧间隔 + 当时的视角/室内状态，导出日志时直接给出百分位与慢帧明细。
// 采样成本只有一次 performance.now() 与一次数组 push，不影响正常帧率。
const __frameRing = [];
const __FRAME_MAX = 1800;   // 约 30 秒 @60fps
let __frameLast = 0;
function __recordFrame(now) {
  try {
    if (!__frameLast) { __frameLast = now; return; }
    const dt = now - __frameLast;
    __frameLast = now;
    __frameRing.push({
      dt: +dt.toFixed(2),
      t: +now.toFixed(0),
      interior: typeof interiorOn === 'boolean' ? interiorOn : null,
      cam: typeof cameraMode === 'string' ? cameraMode : null,
      yaw: typeof interiorLook !== 'undefined' ? +interiorLook.curYaw.toFixed(2) : null,
      pitch: typeof interiorLook !== 'undefined' ? +interiorLook.curPitch.toFixed(2) : null,
    });
    if (__frameRing.length > __FRAME_MAX) __frameRing.splice(0, __frameRing.length - __FRAME_MAX);
  } catch {}
}

// ---------------- 运行日志环形缓冲（「一键导出日志」用） ----------------
const __logRing = [];
const __LOG_MAX = 3000;
function __fmtLogArg(a) {
  if (typeof a === 'string') return a;
  if (a instanceof Error) return a.stack || a.message;
  if (a && typeof a === 'object') { try { return JSON.stringify(a); } catch { return String(a); } }
  return String(a);
}
function __pushLog(level, args) {
  try {
    const d = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    __logRing.push(`[${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}] [${level}] ${args.map(__fmtLogArg).join(' ')}`);
    if (__logRing.length > __LOG_MAX) __logRing.splice(0, __logRing.length - __LOG_MAX);
  } catch {}
}
try {
  for (const lvl of ['log', 'info', 'warn', 'error', 'debug']) {
    const orig = console[lvl].bind(console);
    console[lvl] = (...args) => { __pushLog(lvl, args); orig(...args); };
  }
  window.addEventListener('error', (e) => __pushLog('uncaught', [e.message || 'error', e.filename || '', e.lineno || '', e.error?.stack || '']));
  window.addEventListener('unhandledrejection', (e) => __pushLog('unhandledrejection', [e.reason?.stack || String(e.reason)]));
} catch {}

// 星球表面地形总开关：开始界面永久设置，默认关闭（关=只画 6 块低模光滑球面，不烘焙地形）
setPlanetTerrainMode(readTerrainEnabled());
window.addEventListener('planet-terrain-toggle', (e) => {
  setPlanetTerrainMode(!!e.detail);
});

const canvas = document.getElementById('view');
const el = {
  throttle: document.getElementById('hud-throttle'),
  speed: document.getElementById('hud-speed'),
  vspeed: document.getElementById('hud-vspeed'),
  alt: document.getElementById('hud-alt'),
  warp: document.getElementById('hud-warp'),
  eta: document.getElementById('hud-eta'),
  time: document.getElementById('hud-time'),
  fps: document.getElementById('hud-fps'),
  banner: document.getElementById('hud-msg'),
  interiorLampBtn: document.getElementById('btn-interior-lamp'),       // 整行容器（白/暖两半共用一个显隐）
  interiorLampWhiteBtn: document.getElementById('btn-interior-lamp-white'),
  interiorLampWarmBtn: document.getElementById('btn-interior-lamp-warm'),
  interiorLampWhiteK: document.getElementById('hud-interior-lamp-white-k'),
  interiorLampWarmK: document.getElementById('hud-interior-lamp-warm-k'),
  interiorLampLevelRow: document.getElementById('row-interior-lamp-level'),
  interiorLampLevelBar: document.getElementById('interior-lamp-level-bar'),
  interiorLampLevelFill: document.getElementById('interior-lamp-level-fill'),
  interiorLampLevelK: document.getElementById('hud-interior-lamp-level-k'),
  interiorLampLevelV: document.getElementById('hud-interior-lamp-level-v'),
};
// ---------------- 本舰被摧毁：爆炸 → 10 秒后接管其他飞船（保留当前世界）或退出
const deathEl = {
  root: document.getElementById('death-screen'),
  hint: document.getElementById('ds-hint'),
  ships: document.getElementById('ds-ships'),
  exit: document.getElementById('ds-exit'),
};
let playerDead = false;
let deathShownAt = 0;
let deathReady = false;
const deathExplosions = [];
deathEl.exit?.addEventListener('click', () => location.reload());
let opsMenu = null;
let devOptionsOn = false;   // 开发人员选项总开关（按 4 系统 → 8 切换；关闭后开发项隐藏）
let devHudTools = true;     // 开发页内：左侧帧率行 + 顶栏「布光」按钮是否显示（第 5 项切换）
// 帧率行 / 布光按钮只在「开发人员选项已开启 且 第 5 项为开」时显示；关闭开发选项一并隐藏
function applyDevHudVisibility() {
  document.body.classList.toggle('hide-dev-hud', !(devOptionsOn && devHudTools));
}
applyDevHudVisibility();
// 运行态场景保存/恢复：冻结所有 AI（轨道运动继续）、当前世界信息与快照元信息
let aiFrozen = true;                    // 加载完成前先按冻结处理，避免 AI 在恢复快照前乱动
let activeWorldInfo = null;
let activeWorldSnapshot = null;
let worldSaveBusy = false;
let saveConfirmUntil = 0;
let saveConfirmTimer = 0;
let cameraMode = 'rigid';               // rigid = 默认刚性跟随；lag = 相机姿态慢半拍（柔性跟随）；free = 不跟随姿态（跟位置不跟旋转）
try {
  const savedCamMode = localStorage.getItem('cameraMode');
  if (savedCamMode === 'lag' || savedCamMode === 'rigid' || savedCamMode === 'free') cameraMode = savedCamMode;
} catch { /* localStorage 不可用时保持默认 */ }

// ---------------- 性能采样（仅 ?perf=1 开启，不影响正常游戏）
const PERF = new URLSearchParams(location.search).has('perf');
const perfRec = PERF ? { acc: null, frames: 0, sum: {}, log: [], max: 0, maxFrame: null, spikes: 0 } : null;
function perfMark() {
  if (!PERF) return null;
  if (!perfRec.acc) {
    const t0 = performance.now();
    perfRec.acc = { t0, _mark: t0, physics: 0, aiCam: 0, world: 0, fxHud: 0, render: 0 };
  }
  return perfRec.acc;
}
function perfAccum(acc, key) {
  if (!PERF || !acc) return;
  const t = performance.now();
  acc[key] = t - (acc._mark ?? acc.t0);
  acc._mark = t;
}
function perfFinish(acc) {
  if (!PERF || !acc) return;
  perfRec.frames++;
  const total = performance.now() - acc.t0;
  if (total > perfRec.max) {
    perfRec.max = total;
    perfRec.maxFrame = {
      total: +total.toFixed(1),
      physics: +(acc.physics ?? 0).toFixed(1),
      aiCam: +(acc.aiCam ?? 0).toFixed(1),
      world: +(acc.world ?? 0).toFixed(1),
      fxHud: +(acc.fxHud ?? 0).toFixed(1),
      render: +(acc.render ?? 0).toFixed(1),
    };
  }
  if (total > 33.4) perfRec.spikes++;
  for (const k of ['physics', 'aiCam', 'world', 'fxHud', 'render']) {
    perfRec.sum[k] = (perfRec.sum[k] ?? 0) + (acc[k] ?? 0);
  }
  perfRec.sum.total = (perfRec.sum.total ?? 0) + total;
  perfRec.acc = null;
  if (perfRec.frames >= 60) {
    const n = perfRec.frames;
    const rep = { fps: +(1000 * n / perfRec.sum.total).toFixed(1), ms: {} };
    for (const k of ['physics', 'aiCam', 'world', 'fxHud', 'render']) rep.ms[k] = +(perfRec.sum[k] / n).toFixed(2);
    rep.ms.total = +(perfRec.sum.total / n).toFixed(2);
    rep.maxMs = +perfRec.max.toFixed(1);
    rep.maxFrame = perfRec.maxFrame;
    rep.spikes = perfRec.spikes;
    perfRec.log.push(rep);
    if (perfRec.log.length > 20) perfRec.log.shift();
    console.log('PERF_REPORT ' + JSON.stringify(rep));
    perfRec.frames = 0;
    perfRec.sum = {};
    perfRec.max = 0;
    perfRec.maxFrame = null;
    perfRec.spikes = 0;
  }
}
window.__perf = {
  enabled: PERF,
  log: () => perfRec?.log ?? [],
  reset: () => {
    if (!perfRec) return;
    perfRec.acc = null; perfRec.frames = 0; perfRec.sum = {}; perfRec.log = [];
    perfRec.max = 0; perfRec.maxFrame = null; perfRec.spikes = 0;
  },
};

const scene = new Scene();
scene.background = new Color(0x03050a);

const camera = new PerspectiveCamera(
  CONFIG.camera.fovDeg,
  window.innerWidth / window.innerHeight,
  CONFIG.camera.near,
  CONFIG.camera.far,
);

// ---------------- 渲染器（WebGPU + reversedDepthBuffer）
// 画面/布光总参数（见 config.js look）：曝光、IBL、补光缩放、轮廓光、主画面 Bloom 都从这里取
const LOOK = CONFIG.look ?? {};
let renderer;
let fxLayer = null;              // 武器特效叠加层（单独渲染 + bloom，再加色合成回主画面）
let renderPipeline = null;       // 主画面 HDR 管线：scenePass(HalfFloat) + Bloom，最终交给 ACES 输出
let mainPassColor = null;        // 主画面离屏场景颜色节点（bloomStrength=0 时直接输出它，不跑 Bloom）
let mainBloomOut = null;         // sceneColor + bloomNode（预建一次，切换时复用节点树，不重复编译）
let mainBloomActive = false;     // 当前输出节点是否挂着 Bloom
let mainOutNodes = null;         // { bloom, plain }：最终输出节点（含 FXAA 抗锯齿包装；aa 关时就是裸场景色）
let mainScenePass = null;        // 当前主场景 scenePass（重建抗锯齿模式时用于释放旧 RT）
let mainFxaaNodes = [];          // 当前管线创建的 FXAA 输入 RTT 节点（重建时释放）
function mainOutNode(useBloom) {
  if (mainOutNodes) return useBloom && mainOutNodes.bloom ? mainOutNodes.bloom : mainOutNodes.plain;
  return useBloom ? mainBloomOut : mainPassColor;
}
// ---------------- 主场景画质开关（开始界面预设 + 游戏内调试面板独立切换）
// 开始界面预设只负责给出初始组合；游戏内面板可分别开关 HDR / FXAA / MSAA / 3D 分辨率做性能对比。
// dpr: null = 跟随 `min(devicePixelRatio, 2)`；dpr: 1 = 3D 场景用 CSS 1x 渲染，HUD(DOM) 仍保持 Retina 锐利。
const MAIN_AA_MODES = [
  { id: 'fxaa', label: 'FXAA', samples: 0, fxaa: true, dpr: null },
  { id: 'msaa2', label: 'MSAA 2x', samples: 2, fxaa: true, dpr: null },
  { id: 'msaa4', label: 'MSAA 4x', samples: 4, fxaa: true, dpr: null },
  { id: 'msaa4_1x', label: 'MSAA 4x · 1x', samples: 4, fxaa: true, dpr: 1 },
  { id: 'off', label: '关', samples: 0, fxaa: false, dpr: null },
];
let mainAAModeIdx = (() => {
  // 开始界面永久保存的档位优先；默认 = FXAA（MSAA 关闭，实测 MSAA 对观感提升不大且很吃性能）
  let saved = null;
  let ver = 0;
  try {
    saved = localStorage.getItem('mainSceneAA');
    ver = +(localStorage.getItem('mainSceneAAVer') || 0);
    // v2 迁移：旧版默认 msaa2 → 统一改为默认 FXAA（只迁移一次，之后用户手动选什么就保留什么）
    if (ver < 2) {
      saved = 'fxaa';
      localStorage.setItem('mainSceneAA', 'fxaa');
      localStorage.setItem('mainSceneAAVer', '2');
    }
  } catch (_) { /* ignore */ }
  const si = MAIN_AA_MODES.findIndex((m) => m.id === saved);
  if (si >= 0) return si;
  const di = MAIN_AA_MODES.findIndex((m) => m.id === 'fxaa');
  return di >= 0 ? di : 0;
})();
const baseDisplayDpr = () => Math.min(window.devicePixelRatio || 1, 2);
const TONE_MAPPING_MODES = [
  { id: 'aces', label: 'ACES', v: ACESFilmicToneMapping },
  { id: 'agx', label: 'AgX', v: AgXToneMapping },
  { id: 'neutral', label: 'Neutral', v: NeutralToneMapping },
  { id: 'reinhard', label: 'Reinhard', v: ReinhardToneMapping },
  { id: 'linear', label: 'Linear', v: LinearToneMapping },
];
function toneMappingValue(id) { return (TONE_MAPPING_MODES.find((m) => m.id === id) || TONE_MAPPING_MODES[0]).v; }
// 运行时画质状态（游戏内面板独立修改，不写 localStorage；开始界面下拉框仍是持久预设）
// resMode: 'native' = Retina 原生（min(dpr,2)）；'low' = CSS 1x；'half' = 0.5x（省性能测试档）
const gfxState = (() => {
  const m = MAIN_AA_MODES[mainAAModeIdx] || MAIN_AA_MODES[0];
  return {
    hdr: true, fxaa: m.fxaa !== false, samples: Math.max(0, m.samples | 0),
    resMode: m.dpr === 1 ? 'low' : 'native',
    tone: 'aces',
  };
})();
function currentMainAAPixelRatio() {
  const base = baseDisplayDpr();
  if (gfxState.resMode === 'low') return Math.min(1, base);
  if (gfxState.resMode === 'half') return Math.max(0.5, base * 0.5);
  return base;
}
function currentMainAAMode() {
  // 返回当前独立开关最接近的预设名（供调试/日志）
  if (!gfxState.hdr) return { id: 'hdr_off', label: 'HDR关' };
  const low = gfxState.resMode === 'low';
  const m = gfxState.resMode === 'half' ? null
    : MAIN_AA_MODES.find((x) => x.fxaa === gfxState.fxaa && x.samples === gfxState.samples && ((x.dpr === 1) === low));
  return m || { id: 'custom', label: `FXAA${gfxState.fxaa ? '开' : '关'}·MSAA${gfxState.samples || '关'}·${gfxState.resMode}` };
}
function disposeMainPipeline() {
  try { renderPipeline?.dispose?.(); } catch (_) { /* ignore */ }
  try { mainScenePass?.dispose?.(); } catch (_) { /* ignore */ }
  try { window.__bloomNode?.dispose?.(); } catch (_) { /* ignore */ }
  for (const n of mainFxaaNodes) { try { n?.dispose?.(); } catch (_) { /* ignore */ } }
  mainFxaaNodes = [];
  window.__bloomNode = null;
  window.__renderPipeline = null;
  renderPipeline = null;
  mainScenePass = null;
  mainPassColor = null;
  mainBloomOut = null;
  mainOutNodes = null;
  mainBloomActive = false;
  fxLayer?.setMainDepth(null);
}
function logGfxState(tag = 'GFX_STATE') {
  console.log(tag + ' ' + JSON.stringify({
    hdr: gfxState.hdr, fxaa: gfxState.fxaa, msaa: gfxState.samples, resMode: gfxState.resMode,
    tone: gfxState.tone, pixelRatio: currentMainAAPixelRatio(),
    drawingBuffer: renderer ? `${renderer.domElement?.width}x${renderer.domElement?.height}` : '',
  }));
}
function applyGfxRuntime() {
  if (!renderer) {
    logGfxState('GFX_STATE_STAGED');
    return gfxState.hdr ? (MAIN_AA_MODES.find((m) => m.fxaa === gfxState.fxaa && m.samples === gfxState.samples && ((m.dpr === 1) === (gfxState.resMode === 'low')) && gfxState.resMode !== 'half')?.id || 'custom') : 'hdr_off';
  }
  if (renderer.toneMapping !== toneMappingValue(gfxState.tone)) renderer.toneMapping = toneMappingValue(gfxState.tone);
  renderer.setPixelRatio(currentMainAAPixelRatio());
  renderer.setSize(window.innerWidth, window.innerHeight);
  disposeMainPipeline();
  if (gfxState.hdr && LOOK.useMainPipeline !== false) createMainPipeline();
  try { applyLook(lookParams); } catch (_) { /* 启动早期尚未初始化 lookParams */ }
  logGfxState();
  return gfxState.hdr ? (MAIN_AA_MODES.find((m) => m.fxaa === gfxState.fxaa && m.samples === gfxState.samples && ((m.dpr === 1) === (gfxState.resMode === 'low')) && gfxState.resMode !== 'half')?.id || 'custom') : 'hdr_off';
}
function applyMainAAMode(idx) {
  const n = MAIN_AA_MODES.length;
  mainAAModeIdx = ((Number(idx) | 0) % n + n) % n;
  const mode = MAIN_AA_MODES[mainAAModeIdx];
  // 开始界面预设：统一把 HDR 打开、色调映射回 ACES，并按预设设置三维抗锯齿组合
  gfxState.hdr = true;
  gfxState.fxaa = mode.fxaa !== false;
  gfxState.samples = Math.max(0, mode.samples | 0);
  gfxState.resMode = mode.dpr === 1 ? 'low' : 'native';
  gfxState.tone = 'aces';
  if (unlitTextureMode) gfxState.hdr = false;   // 贴图直出模式下保持 HDR 关闭
  return applyGfxRuntime();
}
function setMainAAMode(idOrIdx) {
  if (typeof idOrIdx === 'number') return applyMainAAMode(idOrIdx);
  const i = MAIN_AA_MODES.findIndex((m) => m.id === idOrIdx || m.label === idOrIdx);
  if (i < 0) return currentMainAAMode().id;
  return applyMainAAMode(i);
}
function cycleMainAAMode() { return applyMainAAMode(mainAAModeIdx + 1); }
let gfxBloomRestoreStrength = 0.10;
function currentBloomOn() {
  const bn = window.__bloomNode;
  const st = bn ? bn.strength.value : (lookParams?.bloomStrength ?? LOOK.bloom?.strength ?? 0);
  return gfxState.hdr && (st > 0.0005);
}
function setGfxField(key, value) {
  if (key === 'hdr') gfxState.hdr = !!value;
  else if (key === 'fxaa') gfxState.fxaa = !!value;
  else if (key === 'samples') gfxState.samples = (value === 2 || value === 4) ? value : 0;
  else if (key === 'resMode') gfxState.resMode = (value === 'low' || value === 'half') ? value : 'native';
  else if (key === 'lowRes') gfxState.resMode = value ? 'low' : 'native';
  else if (key === 'tone') gfxState.tone = TONE_MAPPING_MODES.some((m) => m.id === value) ? value : 'aces';
  else if (key === 'bloom') {
    const on = !!value;
    if (on) {
      if (lookParams.bloomStrength <= 0.0005) lookParams.bloomStrength = gfxBloomRestoreStrength || 0.10;
    } else {
      if (lookParams.bloomStrength > 0.0005) gfxBloomRestoreStrength = lookParams.bloomStrength;
      lookParams.bloomStrength = 0;
    }
    applyLook(lookParams);
    return currentMainAAMode().id;
  } else return currentMainAAMode().id;
  return applyGfxRuntime();
}
window.__setMainAA = setMainAAMode;
window.__cycleMainAA = cycleMainAAMode;
window.__getMainAA = () => currentMainAAMode().id;
window.__setGfx = setGfxField;
window.__getGfx = () => ({ ...gfxState, pixelRatio: currentMainAAPixelRatio() });
window.addEventListener('main-aa-mode', (e) => { setMainAAMode(e.detail); });

// ---------------- 贴图直出模式（开始界面开关） ----------------
// 开启后：所有飞船 / 空间站 / 内饰模型把 PBR 材质替换成无光照 MeshBasicMaterial，
// 直接输出 albedo 贴图（toneMapped=false，不经过色调映射）；同时彻底关闭主画面 HDR 管线
// （gfxState.hdr=false → renderer.render 直出，无 scenePass HalfFloat 离屏、无 Bloom、无 FXAA）。
// 关闭时把原材质对象原样还原（原材质上的节点/环境/受损逻辑一直保留，不受影响）。
let unlitTextureMode = false;
let unlitPrevHdr = null;
const unlitMatCache = new Map();   // 原材质 -> 贴图直出材质
function makeUnlitTextureMaterial(m) {
  if (!m || !m.isMeshStandardMaterial || m.isMeshBasicMaterial) return m;
  let u = unlitMatCache.get(m);
  if (u) return u;
  const hasMap = !!m.map;
  u = new MeshBasicMaterial({
    map: hasMap ? m.map : null,
    color: hasMap ? 0xffffff : (m.color ? m.color.clone() : new Color(0xffffff)),
    transparent: !!m.transparent,
    opacity: m.opacity ?? 1,
    alphaTest: m.alphaTest || 0,
    side: m.side,
    depthWrite: m.depthWrite !== false,
    depthTest: m.depthTest !== false,
    blending: m.blending,
    vertexColors: !!m.vertexColors,
    toneMapped: false,          // 贴图直出：不做 ACES/色调映射
    fog: false,
    wireframe: !!m.wireframe,
  });
  if (hasMap) u.color.setRGB(1, 1, 1);   // 贴图直出：不再乘材质固有色
  u.name = 'unlitTex_' + (m.name || '');
  u.needsUpdate = true;
  unlitMatCache.set(m, u);
  return u;
}
function swapMeshToUnlit(o, on) {
  if (!on) {
    const orig = o.userData.__unlitOrigMat;
    if (!orig) return false;
    delete o.userData.__unlitOrigMat;
    o.material = orig;
    return true;
  }
  if (o.userData.__unlitOrigMat) return false;
  const cur = o.material;
  const arr = Array.isArray(cur) ? cur : [cur];
  if (!arr.some((m) => m && m.isMeshStandardMaterial && !m.isMeshBasicMaterial)) return false;
  o.userData.__unlitOrigMat = cur;
  o.material = Array.isArray(cur) ? cur.map((m) => makeUnlitTextureMaterial(m)) : makeUnlitTextureMaterial(cur);
  return true;
}
function applyUnlitTextureMode(on) {
  const next = !!on;
  const changed = next !== unlitTextureMode;
  unlitTextureMode = next;
  const roots = [];
  try { if (playerGroup) roots.push(playerGroup); } catch (_) { /* ignore */ }
  try { for (const s of aiShips) if (s?.group) roots.push(s.group); } catch (_) { /* ignore */ }
  try { if (shipInstancer?.root) roots.push(shipInstancer.root); } catch (_) { /* ignore */ }
  let converted = 0, restored = 0;
  for (const root of roots) {
    root.traverse((o) => {
      if (!o.isMesh) return;
      if (next) { if (swapMeshToUnlit(o, true)) converted++; }
      else if (swapMeshToUnlit(o, false)) restored++;
    });
  }
  if (next) {
    if (unlitPrevHdr === null) unlitPrevHdr = gfxState.hdr;
    if (gfxState.hdr) { gfxState.hdr = false; applyGfxRuntime(); }
  } else if (changed) {
    const back = unlitPrevHdr === null ? true : unlitPrevHdr;
    unlitPrevHdr = null;
    if (gfxState.hdr !== back) { gfxState.hdr = back; applyGfxRuntime(); }
  }
  console.log('UNLIT_TEXTURE_MODE ' + JSON.stringify({ on: next, converted, restored, hdr: gfxState.hdr }));
  return next;
}
window.__setUnlitTextures = applyUnlitTextureMode;
window.__getUnlitTextures = () => unlitTextureMode;
window.addEventListener('unlit-textures', (e) => { applyUnlitTextureMode(!!e.detail); });

let backendName = 'unknown';
async function createRenderer() {
  try {
    // 本机 Chromium 不支持 adapter 的 featureLevel:'compatibility'（three r187 默认请求），
    // 因此自行创建 adapter/device 并注入，避免 WebGPU 被误判不可用。
    let device = null;
    if (navigator.gpu) {
      const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (adapter) {
        try { device = await adapter.requestDevice(); } catch (e) { console.warn('requestDevice 失败', e); }
      }
      console.log('GPU_DIAG ' + JSON.stringify({ gpu: true, adapter: !!adapter, device: !!device, secure: isSecureContext }));
    } else {
      console.log('GPU_DIAG ' + JSON.stringify({ gpu: false, secure: isSecureContext }));
    }
    // reversedDepthBuffer 必须作为构造参数传入（只读属性，渲染管线在 init 时据此配置）
    renderer = device
      ? new WebGPURenderer({ canvas, antialias: true, device, reversedDepthBuffer: true })
      : new WebGPURenderer({ canvas, antialias: true, forceWebGL: true, reversedDepthBuffer: true });
    await renderer.init();
    backendName = renderer.backend?.isWebGPUBackend ? 'WebGPU' : 'WebGL2(fallback)';
  } catch (err) {
    console.warn('WebGPU 初始化失败，回退 WebGL2：', err?.message || err);
    renderer = new WebGPURenderer({ canvas, antialias: true, forceWebGL: true });
    await renderer.init();
    backendName = 'WebGL2(fallback)';
  }
  // 固定像素比（Retina 上 = 2 的整数倍原生分辨率），不再做自适应分辨率降档：
  // 之前按 0.25 步进降到 1.75/1.5/1.25 这类分数 DPR，渲染缓冲不再是 CSS 尺寸的整数倍，
  // 合成器双线性放大后细节发糊、像素映射不均（“进入之后变糙”），已整段移除。
  // 画质状态决定像素比（Retina 2x 或 CSS 1x）。
  renderer.setPixelRatio(currentMainAAPixelRatio());
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.toneMapping = toneMappingValue(gfxState.tone);
  renderer.toneMappingExposure = LOOK.exposure ?? 1.0;
}

/**
 * IBL 环境贴图：把低亮度深空等距图做 PMREM 预滤波后挂到 scene.environment。
 * three 的 PBR 材质在没有任何环境贴图时，镜面反射只来自直射光的亮点 → 暗面只能靠 ambient 平光，
 * 金属/光滑舰壳没有"暗面反射"，整船发平、发塑料。这一张图同时就是舰船唯一的全局环境补光。
 * 只在启动时跑一次（~几十 ms），运行期没有额外渲染通道，只有材质里多一次环境采样。
 */
async function initEnvironmentLighting() {
  try {
    const t0 = performance.now();
    const src = createSpaceEnvTexture(1024, 512);
    const pmrem = new PMREMGenerator(renderer);
    await pmrem.compileEquirectangularShader();
    const rt = pmrem.fromEquirectangular(src);
    // 只挂给舰船/站点/内饰材质（shipModel.setShipEnvironment），不设 scene.environment：
    // 全局环境贴图会让 254 块行星地形区块的每个像素都多跑一遍 PMREM IBL 采样，实测整帧从 7ms 掉到 21ms；
    // 行星的昼夜/大气观感本来也不靠它，所以 IBL 只给真正需要的舰船表面。
    setShipEnvironment(rt.texture, LOOK.environmentIntensity ?? 1.5);
    src.dispose();
    pmrem.dispose();
    window.__envRT = rt;
    console.log('ENV_IBL_READY ' + JSON.stringify({ ms: Math.round(performance.now() - t0), intensity: LOOK.environmentIntensity ?? 1.5 }));
  } catch (e) {
    console.warn('ENV_IBL_FAIL ' + (e?.message || e));
  }
}

/**
 * 主画面 HDR 管线：场景先画进 HalfFloat 离屏目标，叠加 Bloom 后再由渲染器统一做 ACES + sRGB 输出。
 * 抗锯齿 = 最终 LDR 画面上的单趟 FXAA；CONFIG.look.bloom.samples 默认 0（场景不开 MSAA）。
 * 性能：HalfFloat 多重采样在 Retina 全屏下带宽开销很大（实测 2x MSAA 把 7ms 的帧拖到 22ms，
 * 4x 在 M4 上把室内/室外都压到 30fps），默认关闭；想要硬件 MSAA 可调到 2/4，帧率代价自负。
 * 任何环节创建失败都自动退回 renderer.render 直出，不影响可玩性。
 */
function createMainPipeline() {
  if (LOOK.useMainPipeline === false || !gfxState.hdr) {
    console.log('MAIN_PIPELINE off (direct render)' + (gfxState.hdr ? '' : ' · HDR off'));
    fxLayer?.setMainDepth(null);
    return;
  }
  const b = LOOK.bloom ?? {};
  try {
    const rp = new RenderPipeline(renderer);
    const aaMode = currentMainAAMode();
    const samples = Math.max(0, gfxState.samples | 0);
    const scenePass = pass(scene, camera, { samples });
    mainScenePass = scenePass;
    // 武器特效层直接复用主场景真实深度做遮挡（所有主场景物体自动挡光束/鱼雷/爆炸）
    fxLayer?.setMainDepth(scenePass.renderTarget.depthTexture ?? null);
    const sceneColor = scenePass.getTextureNode('output');
    mainPassColor = sceneColor;
    // 抗锯齿：场景 pass 默认不开 MSAA（samples=0，HalfFloat 多重采样带宽太贵）；若配置开启，
    // depthTexture 会是多采样的，FX 层用 textureLoad 读 sample 0 做遮挡，three 已支持。
    // 最终 LDR 画面上叠 1 趟 FXAA：renderOutput 先做 ACES 色调映射 + sRGB 编码，FXAA 在 sRGB 空间平滑高对比硬边，
    // 之后管线不再重复做色彩变换（outputColorTransform=false）。
    const aaOn = gfxState.fxaa === true;
    const mkOut = (col) => {
      if (!aaOn) return col;
      const fx = fxaa(renderOutput(col, renderer.toneMapping, renderer.outputColorSpace));
      if (fx?.textureNode) mainFxaaNodes.push(fx.textureNode);
      return fx;
    };
    rp.outputColorTransform = !aaOn;
    if (b.enabled === false) {
      mainBloomOut = null;
      mainBloomActive = false;
      mainOutNodes = { bloom: null, plain: mkOut(sceneColor) };
      rp.outputNode = mainOutNodes.plain;
      console.log('MAIN_PIPELINE_READY (pass-through, bloom off) ' + JSON.stringify({ aaMode: aaMode.id, samples, aa: aaOn ? 'fxaa' : 'off', pixelRatio: currentMainAAPixelRatio() }));
    } else {
      const bloomNode = bloom(sceneColor, b.strength ?? 0.22, b.radius ?? 0.36, b.threshold ?? 1.5);
      // Bloom 内部再降一档分辨率（默认 0.5 → 0.25）：5 级 mip 模糊总像素量降为 1/4，泛光本来就糊，观感几乎无差
      bloomNode.setResolutionScale(0.25);
      mainBloomOut = sceneColor.add(bloomNode);
      mainBloomActive = (b.strength ?? 0.22) > 0.0005;
      mainOutNodes = { bloom: mkOut(mainBloomOut), plain: mkOut(mainPassColor) };
      rp.outputNode = mainOutNode(mainBloomActive);
      window.__bloomNode = bloomNode;
      console.log('MAIN_PIPELINE_READY ' + JSON.stringify({ aaMode: aaMode.id, samples, strength: b.strength, radius: b.radius, threshold: b.threshold, bloomActive: mainBloomActive, aa: aaOn ? 'fxaa' : 'off', pixelRatio: currentMainAAPixelRatio() }));
    }
    renderPipeline = rp;
    window.__renderPipeline = rp;
  } catch (e) {
    console.warn('MAIN_PIPELINE_FAIL ' + (e?.message || e));
    renderPipeline = null;
    fxLayer?.setMainDepth(null);
  }
}

/**
 * 预热辅助：按「原材质结构签名」收集一批代表性船壳材质（避免几百个同构材质重复编译）。
 * 受损/燃烧材质是给船壳标准材质叠加损伤节点生成的克隆；同结构签名的材质共用同一管线组合。
 */
function collectDamagedWarmupReps() {
  const seen = new Set();
  const reps = [];
  const visit = (root) => root?.traverse?.((o) => {
    if (!o.isMesh || !o.material) return;
    const arr = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of arr) {
      if (!m?.isMeshStandardMaterial || m.isNodeMaterial) continue;
      if (m.transparent || m.depthWrite === false) continue;
      if (m.userData?.__hullBurnDamaged) continue;
      const sig = [
        m.isMeshPhysicalMaterial ? 'P' : 'S', m.map ? 1 : 0, m.normalMap ? 1 : 0, m.roughnessMap ? 1 : 0,
        m.metalnessMap ? 1 : 0, m.emissiveMap ? 1 : 0, m.aoMap ? 1 : 0, m.vertexColors ? 1 : 0,
        m.side, m.flatShading ? 1 : 0, m.alphaTest > 0 ? 1 : 0, m.isMeshPhysicalMaterial && m.clearcoat ? 1 : 0,
      ].join('|');
      if (seen.has(sig)) continue;
      seen.add(sig);
      reps.push(m);
    }
  });
  visit(playerGroup);
  for (const s of aiShips) visit(s?.group);
  return reps;
}

function buildDamagedWarmupGroup(materials, { objectVariant = true, instancedVariant = true } = {}) {
  const g = new Group();
  if (!materials?.length) return g;
  let geoObj = null, geoInst = null;
  for (const m of materials) {
    if (objectVariant) {
      let dm = null;
      try { dm = damagedMaterialFor(m, false); } catch { dm = null; }
      if (dm && dm !== m) {
        if (!geoObj) geoObj = new BoxGeometry(0.05, 0.05, 0.05);
        const mesh = new Mesh(geoObj, dm);
        mesh.frustumCulled = false;
        g.add(mesh);
      }
    }
    if (instancedVariant) {
      let dm = null;
      try { dm = damagedMaterialFor(m, true); } catch { dm = null; }
      if (dm && dm !== m) {
        if (!geoInst) geoInst = new BoxGeometry(0.05, 0.05, 0.05);
        const ig = geoInst.clone();
        ig.setAttribute('burnRow', new InstancedBufferAttribute(new Float32Array([0]), 1));
        const im = new InstancedMesh(ig, dm, 1);
        im.frustumCulled = false;
        g.add(im);
      }
    }
  }
  return g;
}

/**
 * 预编译 / 预热：加载阶段把全场景的材质管线、贴图与顶点缓冲先提交给 GPU。
 * 否则飞行中第一次看到星球表面、空间站或其他舰级时，WebGPU 会在渲染帧内
 * 临时编译管线/上传贴图，出现 100~300 ms 的一次性掉帧。
 *
 * 本轮补齐：
 *  - 全批次 GPU 预热：实例化舰队（高模 + 远距代理）启动时 group.visible=false、count=0，
 *    以前 compileAsync 完全碰不到它们；现在临时每条实例条目画 1 个实例并可见，把顶点/索引/
 *    实例缓冲、贴图、管线全部提前上传编译；
 *  - 隐藏内饰/附件预热：玩家舰的 interior-only 附件、interiorGroup、AI 舰组等隐藏子树临时展开参与预热；
 *  - 材质管线组合预热：船壳受损/燃烧材质（对象版 + 实例版）、爆炸透明材质、HDR 开/关、FX 层。
 */
async function warmupGpu(onProgress = null) {
  if (!renderer?.compileAsync) { onProgress?.(1); return; }
  const t0 = performance.now();
  const restore = [];
  scene.traverse((o) => {
    if ((o.isMesh || o.isSprite || o.isPoints || o.isLine) && o.frustumCulled) {
      o.frustumCulled = false;
      restore.push(o);
    }
  });
  // 行星地形区块在加载阶段已经逐帧真实渲染过（对应管线早已建好），预编译时先隐藏行星根节点：
  // 否则 900+ 块共享同一材质的网格会被 compileAsync 逐个计入进度（"预编译 1000 多"），白白拖长预热。
  const hiddenRoots = [];
  for (const ps of planets.values()) {
    if (ps.root?.visible) { ps.root.visible = false; hiddenRoots.push(ps.root); }
  }
  // 全批次预热：实例条目临时可见、各画 1 个实例
  let instWarm = 0;
  try { instWarm = shipInstancer?.beginWarmup?.() ?? 0; } catch (e) { console.warn('INST_WARMUP_FAIL ' + (e?.message || e)); }

  // 隐藏子树临时显示（内饰附件 / interiorGroup / AI 舰组等）；__instancedHidden 原网格与调试线不动
  const restoreVis = [];
  const skipReveal = (o) => o.userData?.__instancedHidden || o.name === 'colliderDebug' || o.name === 'noseAxisDebug';
  const revealTree = (root) => {
    if (!root) return;
    const walk = (o) => {
      if (!o || skipReveal(o)) return;
      if (!o.visible) { restoreVis.push(o); o.visible = true; }
      const ch = o.children;
      if (ch) for (let i = 0; i < ch.length; i++) walk(ch[i]);
    };
    walk(root);
  };
  try {
    revealTree(playerGroup);
    for (const s of aiShips) revealTree(s?.group);
  } catch (e) { console.warn('REVEAL_WARMUP_FAIL ' + (e?.message || e)); }

  let compileEl = null, compileTotal = 0;
  try {
    await renderer.compileAsync(scene, camera, null, (e) => {
      if (!e?.total) return;
      compileEl = e.loaded; compileTotal = e.total;
      onProgress?.(e.loaded / e.total);
      el.banner.style.display = 'block';
      el.banner.textContent = L(`预编译渲染管线… ${e.loaded}/${e.total}`, `Precompiling render pipelines… ${e.loaded}/${e.total}`);
    });
  } catch (err) {
    console.warn('GPU_WARMUP_FAIL ' + (err?.message || err));
  }

  // 船壳受损/燃烧材质组合预热（对象版 + 实例版）：首次被击中不再现场编译管线
  let dmgStat = { reps: 0, nodes: 0 };
  try {
    const reps = collectDamagedWarmupReps();
    const dmgGroup = buildDamagedWarmupGroup(reps);
    dmgStat.reps = reps.length;
    dmgStat.nodes = dmgGroup.children.length;
    if (dmgGroup.children.length) await renderer.compileAsync(dmgGroup, camera);
    onProgress?.(Math.min(0.98, 1 - 0.02));
  } catch (err) {
    console.warn('DMG_WARMUP_FAIL ' + (err?.message || err));
  }

  // 舰船爆炸碎片透明材质预热：提前编译透明管线，避免首次击毁敌舰时现场编译卡顿
  try {
    const exGroups = [playerGroup];
    for (const s of aiShips) if (s?.group) exGroups.push(s.group);
    const exWarm = buildExplosionWarmupGroup(exGroups);
    if (exWarm.children.length) await renderer.compileAsync(exWarm, camera);
  } catch (err) {
    console.warn('EXPLOSION_WARMUP_FAIL ' + (err?.message || err));
  }
  // 主画面 HDR 管线（scenePass + Bloom）：先跑一帧把离屏 RT / Bloom mip 管线提前建好，避免首次进游戏时卡一下
  if (renderPipeline) {
    try {
      renderPipeline.render();
      if (mainBloomOut && mainPassColor) {
        // 把 Bloom 开/关两套输出节点（各自带 FXAA 包装）都提前跑一遍，首次切换不现场编译管线
        renderPipeline.outputNode = mainOutNode(!mainBloomActive);
        renderPipeline.needsUpdate = true;
        renderPipeline.render();
        renderPipeline.outputNode = mainOutNode(mainBloomActive);
        renderPipeline.needsUpdate = true;
        renderPipeline.render();
      }
    } catch (err) { console.warn('MAIN_PIPELINE_WARMUP_FAIL ' + (err?.message || err)); }
  }
  // 武器特效层：临时让所有特效对象参与编译（不画到主画面），
  // 再渲染一张空特效图，把 bloom / 合成分辨率目标与管线也提前建好
  if (fxLayer) {
    const restoreFx = [];
    fxLayer.scene.traverse((o) => {
      if (o.isMesh || o.isSprite || o.isPoints || o.isLine) {
        restoreFx.push([o, o.visible, o.frustumCulled]);
        o.visible = true;
        o.frustumCulled = false;
      }
    });
    try {
      await renderer.compileAsync(fxLayer.scene, camera);
      fxLayer.render();
    } catch (err) {
      console.warn('FX_WARMUP_FAIL ' + (err?.message || err));
    } finally {
      for (const [o, v, f] of restoreFx) { o.visible = v; o.frustumCulled = f; }
    }
  }
  // 还原隐藏子树 / 实例预热状态 / 行星根 / 视锥剔除标记
  for (let i = restoreVis.length - 1; i >= 0; i--) restoreVis[i].visible = false;
  try { shipInstancer?.endWarmup?.(); } catch (e) { console.warn('INST_WARMUP_END_FAIL ' + (e?.message || e)); }
  for (const r of hiddenRoots) r.visible = true;
  for (const o of restore) o.frustumCulled = true;
  try { if (planetReady) shipInstancer?.update?.(); } catch {}
  console.log('GPU_WARMUP ' + JSON.stringify({
    ms: Math.round(performance.now() - t0), objects: restore.length,
    compiled: compileTotal, instWarm, revealed: restoreVis.length,
    dmg: dmgStat,
  }));
}

/** 进入场景后分帧后台预热剩余船壳受损材质变体（不阻塞首帧；避免攻击火星船坞等首次开火卡顿） */
function scheduleFleetDamagedWarmup() {
  try {
    const reps = collectDamagedWarmupReps();
    if (!reps.length) return;
    let i = 0;
    const step = () => {
      if (i >= reps.length) { window.__dmgBgWarm = { total: reps.length, done: reps.length }; return; }
      const batch = reps.slice(i, i + 1);
      i += 1;
      try {
        const g = buildDamagedWarmupGroup(batch);
        if (g.children.length && renderer?.compileAsync) {
          renderer.compileAsync(g, camera).catch(() => {});
        }
      } catch {}
      window.__dmgBgWarm = { total: reps.length, done: i };
      const next = () => (i < reps.length ? (typeof requestIdleCallback === 'function' ? requestIdleCallback(step, { timeout: 4000 }) : setTimeout(step, 1200)) : null);
      next();
    };
    const start = () => (typeof requestIdleCallback === 'function' ? requestIdleCallback(step, { timeout: 5000 }) : setTimeout(step, 1500));
    start();
  } catch (e) { console.warn('DMG_BG_WARMUP_FAIL ' + (e?.message || e)); }
}

// ---------------- 光照（太阳方向与大气散射一致；强度可在 profile.lighting 覆盖）
const sunDir = new Vector3(...SUN_DIR).normalize();
const LIGHT = PROFILE.lighting ?? {};
const SUN_I_INIT = LOOK.sunIntensity ?? (LIGHT.sun ?? CONFIG.planetScene.sunIntensity);
const sun = new DirectionalLight(LOOK.sunColor ?? 0xfff4e0, SUN_I_INIT);
sun.position.copy(sunDir).multiplyScalar(1e5);
scene.add(sun);
scene.add(sun.target);
// 无大气天体：没有天空补光，环境光弱、反差硬（数值来自 profile）
// 行星与舰船共用这组 hemi/ambient（行星 LightsNode 显式引用它们；必须 scene.add，
// three 每帧只更新在场景里的灯，否则行星拿到 0 强度 → 地球全黑）。
// 颜色/强度由 CONFIG.look 控制（可调面板实时改）。
const SKY_COLOR = 0x9fc4ff;
const GROUND_COLOR = 0x1a2233;
const HEMI_I = LIGHT.hemi ?? (AIRLESS ? 0.34 : 0.42);
const AMBIENT_I = LIGHT.ambient ?? (AIRLESS ? 0.28 : 0.30);
const HEMI_I_BOOT = LOOK.hemiIntensity ?? (HEMI_I * (LOOK.hemiScale ?? 1));
const hemi = new HemisphereLight(LOOK.hemiColor ?? 0xbfd0ea, LOOK.groundColor ?? 0x1e2530, HEMI_I_BOOT);
scene.add(hemi);
const AMB_I_BOOT = LOOK.ambientIntensity ?? (AMBIENT_I * (LOOK.ambientScale ?? 1));
const ambient = new AmbientLight(LOOK.ambientColor ?? 0x2c3644, AMB_I_BOOT);
scene.add(ambient);
// 夜侧贴地补光：只进行星灯光列表（不加入场景，不照亮舰船），
// 背光面贴地时地表吃不到太阳光、环境光又极暗，会黑成一片；
// 这里给一点冷色环境光作为"月光"，强度由 syncPlanetSun 按太阳高度角 + 高度控制。
const planetNightFill = new AmbientLight(0x9fb8e8, 0);
// 行星只吃这几盏灯（舰载补光见下方 cameraFill，不参与行星着色）
const PLANET_LIGHTS = [sun, hemi, ambient, planetNightFill];

// ---------------- 星空背景（equirect 贴图，WebGPU 下 Points 点精灵不可用）
scene.background = createStarfieldTexture(2048, 1024);
// 白天近地面大气很亮，星星应被冲淡；随高度上升逐渐显现（真实感）
// 曲线用 t^1.8：20 km 仍几乎看不见星，60 km 以上才明显。
const starFade = { lo_m: 0, hi_m: 80000 };
function updateStarVisibility() {
  // 无大气天体（月球/火星等）：没有白天散射，天空始终是星空
  const nb = env.nearestBody();
  if ((nb.body.profile?.atmo?.top_m ?? 0) <= 0) {
    scene.backgroundIntensity = 1;
    return;
  }
  const h = Math.max(0, env.altitude);
  const t = Math.max(0, Math.min(1, (h - starFade.lo_m) / (starFade.hi_m - starFade.lo_m)));
  const altK = Math.pow(t, 1.8);
  // 夜间（太阳落到地平线以下）即使贴地也应看到星空：按太阳高度角淡入，
  // 否则夜侧着陆时天空和地面一起全黑。
  const up = env.up;
  const sl = Math.hypot(sun.position.x, sun.position.y, sun.position.z) || 1;
  const sunElev = (up[0] * sun.position.x + up[1] * sun.position.y + up[2] * sun.position.z) / sl;
  const nightSky = 1 - Math.max(0, Math.min(1, (sunElev + 0.10) / 0.20));
  scene.backgroundIntensity = 0.02 + 0.98 * Math.max(altK, nightSky);
}

// ---------------- 太阳本体：由太阳系渲染层统一提供（真实位置/真实视直径）

// 六星系：场景主光方向要跟着当前星系的恒星走。
// 否则在贝久星贴地时地表被"太阳系那盏灯"照亮，昼夜分界与星空里的恒星方向对不上。
function updateSunDirection() {
  const nb = env.nearestBody().body;
  const g = nb.profile?.galaxy;
  if (!g) {
    sun.position.copy(sunDir).multiplyScalar(1e5);
    syncPlanetSun(sunDir);
    return;
  }
  const star = PROFILES[`gx:${g.systemId}:star`]?.orbitPos_m;
  if (!star) return;
  const dx = star[0] - nb.center[0];
  const dy = star[1] - nb.center[1];
  const dz = star[2] - nb.center[2];
  const l = Math.hypot(dx, dy, dz);
  if (!(l > 1)) return;   // 本体就是主星：保持上一次方向
  sun.position.set((dx / l) * 1e5, (dy / l) * 1e5, (dz / l) * 1e5);
  syncPlanetSun(sun.position.clone().normalize());
}

// 行星本体材质与大气散射共用同一个太阳方向（否则昼界/辉光和主光对不上），
// 并按高度给夜面压暗系数：轨道上（>3% R）完全压黑，贴地时淡出保留夜间参照。
function syncPlanetSun(dir) {
  const nb = env.nearestBody().body;
  const altR = Math.max(0, env.altitude) / Math.max(1, nb.profile?.radius_m ?? 1);
  const nightK = Math.max(0, Math.min(1, (altR - 0.005) / 0.025));
  for (const ps of planets.values()) {
    if (ps.atmo?.uSun) ps.atmo.uSun.value.copy(dir);
    if (ps.uNight) ps.uNight.value = nightK;
  }
  // 夜侧贴地补光：太阳在本地地平线以下（或接近落下）且接近地面时渐变打开，
  // 让夜侧着陆能看到地表轮廓；轨道高度（nightK=1）保持原来的夜面全黑。
  const up = env.up;
  const sunElev = up[0] * dir.x + up[1] * dir.y + up[2] * dir.z;
  const nightSide = Math.max(0, Math.min(1, (0.03 - sunElev) / 0.25));
  planetNightFill.intensity = (1 - nightK) * nightSide * 0.9;
}
// ---------------- 飞船 / 行星物理
const shipRoot = new Group();
scene.add(shipRoot);
// 不在当前可见范围内的星系舰船停放在这里（不挂到 scene）：否则 scene.updateMatrixWorld
// 每帧仍会遍历十几万个隐藏子网格并重算矩阵，即使它们一个像素都看不到。
const aiParkedRoot = new Group();
// 镜头补光：方向永远是"从相机照向飞船"。以前 0.55 等效头灯，会把背光面整面照亮（企业号底面一片奶白）；
// 现在只留一点（LOOK.cameraFill）避免死黑，暗部提亮交给 IBL 反射和轮廓光。
const cameraFill = new DirectionalLight(0xffffff, LOOK.cameraFill ?? 0.12);
cameraFill.position.set(0, 0, 0);       // 相机在原点
cameraFill.target = shipRoot;
scene.add(cameraFill);
// 轮廓光：挂在舰体上、从舰尾后上方打来的冷白逆光（船头 +Z，所以灯在 -Z 方向）。
// 只出掠射角的边缘高光，把背光面轮廓从纯黑背景里勾出来——TNG/DS9 剧照布光的标志性一道亮边。
// 以舰体局部坐标挂为 shipRoot 的子节点：方向随船走，不需要每帧更新。
const rimLight = new DirectionalLight(LOOK.rimColor ?? 0xb8d0ff, LOOK.rimIntensity ?? 1.15);
const rimOff = LOOK.rimLocalOffset ?? [-0.62, 0.5, -1.3];
rimLight.position.set(rimOff[0] * 500, rimOff[1] * 500, rimOff[2] * 500);
rimLight.target = shipRoot;
shipRoot.add(rimLight);

// ---------------- 布光/画面调参面板（按 ` 呼出；参数实时生效；可一键复制全部数据）
// 面板显示/编辑的是一组"真实生效值"（不是倍率）：hemi/ambient 直接给绝对强度。
const toHex6 = (v) => '#' + (v >>> 0).toString(16).padStart(6, '0');
// 调校预设（当前 look-dev 方案，来自 CONFIG.look）
const LOOK_TUNED = {
  exposure: LOOK.exposure ?? 1.0,
  sunIntensity: SUN_I_INIT,
  sunColor: toHex6(LOOK.sunColor ?? 0xfff4e0),
  hemiIntensity: HEMI_I_BOOT,
  hemiColor: toHex6(LOOK.hemiColor ?? 0xbfd0ea),
  groundColor: toHex6(LOOK.groundColor ?? 0x1e2530),
  ambientIntensity: AMB_I_BOOT,
  ambientColor: toHex6(LOOK.ambientColor ?? 0x2c3644),
  cameraFill: LOOK.cameraFill ?? 0.10,
  cameraFillColor: toHex6(LOOK.cameraFillColor ?? 0xffffff),
  rimIntensity: LOOK.rimIntensity ?? 1.35,
  rimColor: toHex6(LOOK.rimColor ?? 0xdce7ff),
  rimX: rimOff[0], rimY: rimOff[1], rimZ: rimOff[2],
  envIntensity: LOOK.environmentIntensity ?? 1.1,
  emissiveScale: LOOK.emissiveScale ?? 1.35,
  bloomStrength: LOOK.bloom?.strength ?? 0.22,
  bloomRadius: LOOK.bloom?.radius ?? 0.36,
  bloomThreshold: LOOK.bloom?.threshold ?? 1.5,
  minRoughness: LOOK.minRoughness ?? 0,
  hullMatte: LOOK.hullMatte === false ? 0 : 1,
  hullRoughPush: LOOK.hullRoughPush ?? 0.25,
  hullRoughFlat: LOOK.hullRoughFlat ?? 0.35,
  hullRoughFloor: LOOK.hullRoughFloor ?? 0.38,
  hullMetalScale: LOOK.hullMetalScale ?? 1,
  hullMetalCap: LOOK.hullMetalCap ?? 0.7,
  hullSpecScale: LOOK.hullSpecScale ?? 1,
  hullAlbedoScale: LOOK.hullAlbedoScale ?? 1.1,
  hullTint: LOOK.hullTint ?? 0xe6ebf2,
  surfaceDim: LOOK.surfaceDim ? 1 : 0,
  surfaceExposure: LOOK.surfaceExposure ?? 0.7,
  surfaceLight: LOOK.surfaceLight ?? 0.7,
};
// 原版默认（改造前的游戏原始布光）：重置按钮回到这里 —— 和原版观感逐项一致
const LOOK_ORIGINAL = {
  exposure: 1.0,
  sunIntensity: LIGHT.sun ?? CONFIG.planetScene.sunIntensity,
  sunColor: '#fff4e0',
  hemiIntensity: HEMI_I,
  hemiColor: toHex6(LIGHT.sky ?? 0x9fc4ff),
  groundColor: toHex6(LIGHT.ground ?? 0x1a2233),
  ambientIntensity: AMBIENT_I,
  ambientColor: toHex6(LIGHT.ambientColor ?? (AIRLESS ? 0x2a2a2a : 0x223344)),
  cameraFill: 0.55,
  cameraFillColor: '#ffffff',
  rimIntensity: 0,
  rimColor: toHex6(LOOK.rimColor ?? 0xdce7ff),
  rimX: rimOff[0], rimY: rimOff[1], rimZ: rimOff[2],
  envIntensity: 0,
  emissiveScale: 1.2,
  bloomStrength: 0,
  bloomRadius: LOOK.bloom?.radius ?? 0.36,
  bloomThreshold: LOOK.bloom?.threshold ?? 1.5,
  minRoughness: 0,
  hullMatte: 0,
  hullRoughPush: LOOK.hullRoughPush ?? 0.25,
  hullRoughFlat: LOOK.hullRoughFlat ?? 0.35,
  hullRoughFloor: LOOK.hullRoughFloor ?? 0.38,
  hullMetalScale: LOOK.hullMetalScale ?? 1,
  hullMetalCap: LOOK.hullMetalCap ?? 0.7,
  hullSpecScale: LOOK.hullSpecScale ?? 1,
  hullAlbedoScale: LOOK.hullAlbedoScale ?? 1.1,
  hullTint: LOOK.hullTint ?? 0xe6ebf2,
  surfaceDim: 0,
  surfaceExposure: LOOK.surfaceExposure ?? 0.7,
  surfaceLight: LOOK.surfaceLight ?? 0.7,
};
const toRuntimeParams = (preset) => {
  const o = {};
  for (const [k, v] of Object.entries(preset)) {
    o[k] = typeof v === 'string' && v.startsWith('#') ? parseInt(v.slice(1), 16) : v;
  }
  return o;
};
const lookParams = toRuntimeParams(LOOK_TUNED);
// 默认值迁移：外观默认从"哑光船壳"改为"金属拉满"（v2），v3 又把金属度上限从 1 改成 0.7。
// 旧存档里存的还是当时的旧默认值 → 只丢掉这些项让新默认生效（每档只做一次；之后面板里的手动调整照常保存生效）。
const LOOK_DEFAULTS_VER = 3;
try {
  const prevVer = +(localStorage.getItem('lookDefaultsVer') || '1');
  if (prevVer < LOOK_DEFAULTS_VER) {
    localStorage.setItem('lookDefaultsVer', String(LOOK_DEFAULTS_VER));
    const old = JSON.parse(localStorage.getItem(LOOK_STORAGE_KEY) || 'null');
    if (old && typeof old === 'object' && !Array.isArray(old)) {
      let dirty = false;
      if (prevVer < 2) {
        for (const k of ['hullMatte', 'hullRoughPush', 'hullRoughFlat', 'hullRoughFloor', 'hullMetalScale', 'hullMetalCap', 'hullSpecScale', 'hullAlbedoScale', 'hullTint', 'envIntensity']) delete old[k];
        dirty = true;
      }
      if (prevVer < 3) {
        delete old.hullMetalCap;   // 金属度上限新默认 0.7
        dirty = true;
      }
      if (dirty) localStorage.setItem(LOOK_STORAGE_KEY, JSON.stringify(old));
    }
  }
} catch (_) { /* 忽略存储异常 */ }
// 面板永久保存：启动时把上次调好并自动保存的参数（localStorage）覆盖到 CONFIG.look 默认值上
try {
  const saved = JSON.parse(localStorage.getItem(LOOK_STORAGE_KEY) || 'null');
  if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
    for (const [k, v] of Object.entries(saved)) {
      if (typeof v === 'string' && v.trim().startsWith('#')) lookParams[k] = parseInt(v.trim().slice(1), 16);
      else if (typeof v === 'number' && Number.isFinite(v)) lookParams[k] = v;
    }
  }
} catch (_) { /* 无保存或解析失败：用 CONFIG 默认 */ }
// 直接从场景里的真实对象读回当前布光状态（不经过任何中间预设表）：
// “默认”按钮用的就是这份启动快照，保证“回到的值”和“启动时对象上的值”是同一来源。
function readLookFromScene() {
  const bn = window.__bloomNode;
  const toHex = (c) => c.getHex();
  return {
    exposure: renderer.toneMappingExposure,
    sunIntensity: sun.intensity,
    sunColor: toHex(sun.color),
    hemiIntensity: hemi.intensity,
    hemiColor: toHex(hemi.color),
    groundColor: toHex(hemi.groundColor),
    ambientIntensity: ambient.intensity,
    ambientColor: toHex(ambient.color),
    cameraFill: cameraFill.intensity,
    cameraFillColor: toHex(cameraFill.color),
    rimIntensity: rimLight.intensity,
    rimColor: toHex(rimLight.color),
    rimX: rimLight.position.x / 500,
    rimY: rimLight.position.y / 500,
    rimZ: rimLight.position.z / 500,
    envIntensity: getShipEnvIntensity(),
    emissiveScale: getEmissiveScale(),
    bloomStrength: bn ? bn.strength.value : (LOOK.bloom?.strength ?? 0),
    bloomRadius: bn ? bn.radius.value : (LOOK.bloom?.radius ?? 0.36),
    bloomThreshold: bn ? bn.threshold.value : (LOOK.bloom?.threshold ?? 1.5),
    minRoughness: getShipMinRoughness(),
    ...getHullMatteParams(),
    ...getSurfaceDimParams(),
  };
}
let bootLookSnapshot = null;
const lookDefaults = toRuntimeParams(LOOK_ORIGINAL);
function applyLook(p) {
  if (renderer) renderer.toneMappingExposure = p.exposure;
  sun.intensity = p.sunIntensity;
  sun.color.setHex(p.sunColor);
  hemi.intensity = p.hemiIntensity;
  hemi.color.setHex(p.hemiColor);
  hemi.groundColor.setHex(p.groundColor);
  ambient.intensity = p.ambientIntensity;
  ambient.color.setHex(p.ambientColor);
  cameraFill.intensity = p.cameraFill;
  cameraFill.color.setHex(p.cameraFillColor);
  rimLight.intensity = p.rimIntensity;
  rimLight.color.setHex(p.rimColor);
  rimLight.position.set(p.rimX * 500, p.rimY * 500, p.rimZ * 500);
  setShipEnvIntensity(p.envIntensity);
  setEmissiveScale(p.emissiveScale);
  setShipMinRoughness(p.minRoughness ?? 0);
  setHullMatteParams(p);
  setSurfaceDimParams(p);
  const bn = window.__bloomNode;
  if (bn) {
    bn.strength.value = p.bloomStrength;
    bn.radius.value = p.bloomRadius;
    bn.threshold.value = p.bloomThreshold;
  }
  // bloomStrength = 0：直接旁路 Bloom 节点，省掉整套 Bloom mip 计算（只在跨过 0 阈值时切换一次输出节点）
  if (renderPipeline && mainPassColor && mainBloomOut) {
    const want = p.bloomStrength > 0.0005;
    if (want !== mainBloomActive) {
      renderPipeline.outputNode = mainOutNode(want);
      renderPipeline.needsUpdate = true;
      mainBloomActive = want;
    }
  }
}
let lookPanel = null;

// 曲速表现层：视觉（不接管任何玩法状态，只读 env.warpActive）+ 音效
const shipAudio = new ShipAudio(CONFIG.audio);
shipAudio.init();
// 背景音乐：循环播放 music/ 文件夹（独立音量与曲目持久化）；顶栏菜单 4 → 9 可切换/调音量
const bgmPlayer = new BgmPlayer({ onChange: () => opsMenu?.render() });
void bgmPlayer.init();
window.addEventListener('pointerdown', () => bgmPlayer.resume(), { passive: true });
window.__bgmPlayer = bgmPlayer;
const warpFx = new WarpFx({ scene, camera, shipRoot, cfg: CONFIG.warpFx });
window.__warpFx = warpFx;
// 调试/演示用：按 key 查询太阳系天体（真实游戏坐标 + 半径）
window.__solarInfo = (key) => {
  const p = PROFILES[key];
  return p ? { pos: p.orbitPos_m.slice(), R: p.radius_m, name: p.name } : null;
};
window.__shipAudio = shipAudio;
const controller = new FlightController(CONFIG);
const env = new PlanetFlight(controller, CONFIG);
env.initParked();
// 飞走完成（按下 Z 后正好 2 s，与进入音效卡点）才真正进入曲速
warpFx.onEngaged = () => {
  warpPending = false;
  env.setWarp(true);
  refreshWarpUi();
};

// ---------------- AI 舰船（同级舰共享一个类文件夹，实例来自 ships/index.json）
const aiShips = [];
const shipInstancer = new ShipInstancer(scene);
// 远处 AI 舰是否切低模 LOD 代理：默认开。只在整艘舰投影直径 < 约 5.6% 屏高（≈45px）时才换代理，
// 近处/玩家本舰始终全模型，观感无损；关掉则远处舰队也全量绘制（火星船坞群可达近千万三角形/帧）。
let farLodEnabled = (() => {
  try { const v = localStorage.getItem('farLodEnabled'); return v === null ? true : v === '1'; } catch (_) { return true; }
})();
function setFarLodEnabled(on) {
  farLodEnabled = on === true || on === 1 || on === '1' || on === 'true';
  shipInstancer.setLodEnabled(farLodEnabled);
  return farLodEnabled;
}
window.__setFarLod = setFarLodEnabled;
window.__getFarLod = () => farLodEnabled;
window.addEventListener('far-lod-enabled', (e) => { setFarLodEnabled(e.detail); });
// 启动时把开始界面保存的远距低模设置同步给实例化渲染器（默认开 = 远处舰用低模代理省 GPU）
shipInstancer.setLodEnabled(farLodEnabled);
let playerDef = null;
let playerGroup = null;
let combat = null;
let npcCombat = null;
let fleetAI = null;              // 编队 AI（敌我共用）：集结 / 驾驶模式 / 攻击模式
let tractorBeam = null;           // 牵引光束（F 键开关）
// 战役（JSON 叠加层）：运行时可在开始界面或游戏内菜单即时切换
let campaignRuntime = null;
let campaignIntro = null;         // 战役入场：屏幕蓝色粗字标题 + 绕玩家舰一圈镜头
let campaignControlLock = false;   // 战役开场自动驾驶期间锁玩家输入（脚本 ctx.setControlLock）
let campaignList = [];
let currentCampaignId = '';
let worldCatalogDefs = [];       // 世界原始飞船配置（未被战役合并前的副本）
// ---------------- 临时调试：隐形扭曲幅度（只在本局生效，不写进任何配置）
// 舰桥内饰状态放在这里：opsMenu 的 state() 在模块初始化阶段就会读它，不能等到相机段才声明
let interiorGroup = null;          // 玩家舰的内饰模型（null = 这艘船没配置内饰）
let interiorCarved = null;         // 挖空后的舰体（替换原舰体显示）
let interiorOn = false;            // 当前是否处于室内视角
let interiorCamIdx = 0;            // 室内预设相机索引（第 1 个为默认；室内按 G 循环切换）
// curYaw/curPitch 是渲染实际用的平滑后角度，yaw/pitch 是输入目标（俯仰限幅、视角平滑见 placeInteriorCamera）
const interiorLook = { yaw: 0, pitch: 0, curYaw: 0, curPitch: 0 };
let interiorFov = CONFIG.camera.interiorFovDeg ?? 50;   // 室内视角滚轮缩放（当前显示值，平滑趋近 target）
let interiorFovTarget = interiorFov;                    // 滚轮写入的目标视野角
// 驾驶舱内第一人称自由视角（无人物模型）：按 U 解锁/锁定移动；解锁后 WASD 前后左右 · N/M 上下 · Shift 加速；
// offset 为舰体局部坐标偏移（随船移动/转动），held 记录当前按住的移动键
const interiorMove = { offset: new Vector3(), held: new Set(), active: false };
// 第一人称走路起伏：水平移动时相机沿舰体局部上方向轻微上下浮动，停下平滑淡出
const interiorBob = { phase: 0, amp: 0 };
let interiorPointerLook = false;        // U 解锁后第一人称环视中（指针锁定/隐藏光标）
let interiorPointerSavedCursor = '';
let interiorUCount = 0;
let interiorULast = 0;
let interiorUIgnoreUntil = 0;   // 复位后短时间忽略多余的 U 点按
let shiftHeld = false;          // 全局 Shift 状态
// 座舱补光：只给室内视角用。渲染是“相机在原点”，所以灯放在原点就等于放在镜头位置；
// 只照亮舱内附近，不改任何模型材质（内饰模型保持原样）。
const interiorCabLight = new PointLight(0xdfe9ff, 0, 45, 2);
interiorCabLight.visible = false;   // 室外不挂进灯光列表：可见点光数量会直接决定所有场景材质片元着色循环次数
scene.add(interiorCabLight);
const INTERIOR_CAB_LIGHT_INTENSITY = 2.2;
// 室内灯（左侧栏按钮分两半：白光 / 暖黄光）：只在室内视角生效；两盏灯都挂在玩家舰体上
// （米制局部坐标），位置由内饰相机位姿通用推算，不按具体舰名写特判。关灯 = 强度 0，不影响室外。
const interiorWarmLight = new PointLight(0xffbf6e, 0, 240, 1.3);
const interiorWhiteLight = new PointLight(0xe6efff, 0, 240, 1.3);
interiorWarmLight.visible = false;
interiorWhiteLight.visible = false;
const INTERIOR_WARM_LAMP_INTENSITY = 14;
const INTERIOR_WHITE_LAMP_INTENSITY = 15;
let interiorLampMode = 'off';       // 'off' | 'white' | 'warm'：当前室内灯颜色，进入室内重置为 off
let interiorLampLevel = 1;          // 室内灯强度倍率 0–2（左侧栏滑条拖动，默认 1 = 100%）
const INTERIOR_LAMP_LEVEL_MAX = 2;
// 室内灯同色柔和补光：挂在相机原点（本作把相机放在原点渲染世界），随灯亮起，照到远处的附加模型
// （机库、可走动的室内模块等）——它们不像主内饰那样贴在镜头旁，靠原有近距离点光根本照不到。
const interiorLampFill = new PointLight(0xe6efff, 0, 600, 1.05);
const INTERIOR_LAMP_FILL_INTENSITY = 12;
interiorLampFill.visible = false;
scene.add(interiorLampFill);

const DEFAULT_AI_ORBITS = [
  { alt_m: 1200e3, inc_deg: 28, node_deg: 20, phase: 0.6 },
  { alt_m: 2600e3, inc_deg: 57, node_deg: 140, phase: 2.4 },
];
const EARTH_MU = 3.986004418e14;
const _aiX = new Vector3();
const _aiY = new Vector3();
const _aiZ = new Vector3();
const _aiF = new Vector3();
const _aiU = new Vector3();
const _aiR = new Vector3();
const _aiM = new Matrix4();
const _aiQ = new Quaternion();

/** 让 AI 舰机头朝向某点（+Z = 船头，+Y 尽量取当地竖直） */
function aiFaceQuat(pos, target, upHint = [0, 1, 0]) {
  _aiF.set(target[0] - pos[0], target[1] - pos[1], target[2] - pos[2]);
  if (_aiF.lengthSq() < 1e-12) _aiF.set(0, 0, 1);
  _aiF.normalize();
  _aiU.set(upHint[0], upHint[1], upHint[2]);
  if (Math.abs(_aiU.dot(_aiF)) > 0.995) _aiU.set(0, 0, 1);
  _aiR.crossVectors(_aiU, _aiF).normalize();
  _aiU.crossVectors(_aiF, _aiR).normalize();
  return new Quaternion().setFromRotationMatrix(_aiM.makeBasis(_aiR, _aiU, _aiF));
}

/** 轨道相位处的位姿（位置 + 切向姿态） */
function aiOrbitPose(body, R, e1, e2, omega, phase) {
  const c = Math.cos(phase), sn = Math.sin(phase);
  const rel = [
    (e1[0] * c + e2[0] * sn) * R,
    (e1[1] * c + e2[1] * sn) * R,
    (e1[2] * c + e2[2] * sn) * R,
  ];
  const pos = [body.center[0] + rel[0], body.center[1] + rel[1], body.center[2] + rel[2]];
  const tangent = [
    -e1[0] * sn + e2[0] * c,
    -e1[1] * sn + e2[1] * c,
    -e1[2] * sn + e2[2] * c,
  ].map((v) => v * Math.sign(omega));
  const up = rel;
  const x = new Vector3().crossVectors(new Vector3(...up), new Vector3(...tangent)).normalize();
  const y = new Vector3().crossVectors(new Vector3(...tangent), x).normalize();
  const quat = new Quaternion().setFromRotationMatrix(
    new Matrix4().makeBasis(x, y, new Vector3(...tangent).normalize()),
  );
  return { pos, quat, rel };
}

// 同型舰模型模板缓存：每个舰级/尺寸只解析一次 GLB，实例全部克隆共享几何与材质
const shipModelTemplates = new Map();
const templateKeyOf = (def) => `${resolveShipModelUrl(def)}|${def.length_m ?? ''}|${JSON.stringify(def.attachments ?? [])}`;

/**
 * AI 舰克隆清理：玩家舰在异步装载内饰后，舰体组上会挂出舰桥内饰（bridgeInterior）、挖空舰体
 * （hullCarved）和室内点光源（interiorWarmLight）。同级 AI 舰克隆玩家模型时绝不能把这些带走：
 *  - 点光源即使 intensity = 0 也会被 three.js 计入每个片元的光照循环，几十艘同类舰就是几十盏
 *    点光源，整个场景（含舰桥室内视角）GPU 直接掉到 20fps 左右；克隆出来的灯还会被 clone 成
 *    独立实例，无法由玩家舰统一开关；
 *  - 内饰网格（几十上百个 mesh + 材质）对 AI 舰没有任何用处，克隆出来只是白白占场景图和内存。
 * 通用规则：任何舰级、任何带内饰的玩家舰都按节点名与 isLight 自动剔除，不针对具体舰名。
 */
function sanitizeAiShipClone(g) {
  const prune = (o) => {
    for (let i = o.children.length - 1; i >= 0; i--) {
      const c = o.children[i];
      if (c === interiorGroup || c === interiorCarved || c === interiorWarmLight || c === interiorWhiteLight || c === interiorLampFill) { o.remove(c); continue; }
      if (c.isLight || c.name === 'bridgeInterior' || c.name === 'hullCarved' || c.name === 'hullCarvedShell') { o.remove(c); continue; }
      // 附加模型：AI 舰永远不进室内视角，只保留一直显示的对外附件；
      // “仅室内显示”的舱室/舰桥模块从 AI 克隆中整块移除（否则会被实例化合批当成可见网格画出来）
      if (c.name === 'shipAttachments') {
        for (let j = c.children.length - 1; j >= 0; j--) {
          const h = c.children[j];
          if (h.userData?.attachVisibility === 'interior') c.remove(h);
        }
        if (!c.children.length) { o.remove(c); continue; }
        continue;
      }
      prune(c);
    }
  };
  prune(g);
}

/** 准备一艘 AI 舰的模型组（模板缓存/同级克隆；模型缺失或加载失败返回 null → 跳过该舰） */
async function createAiShipGroup(def, playerModelGroup) {
  const playerUrl = resolveShipModelUrl(playerDef);
  try {
    if (playerModelGroup && resolveShipModelUrl(def) === playerUrl) {
      // 同级舰：直接克隆玩家模型（几何/材质共享，省内存）；先剔除只属于玩家舰的内饰/室内灯
      const g = playerModelGroup.clone(true);
      sanitizeAiShipClone(g);
      return { g, metrics: null };
    }
    const key = templateKeyOf(def);
    let tpl = shipModelTemplates.get(key);
    if (!tpl) {
      const r = await loadShip(resolveShipModelUrl(def), null, def, { debug: false });
      tpl = { group: r.group, metrics: r.metrics };
      shipModelTemplates.set(key, tpl);
    }
    const g = tpl.group.clone(true);
    sanitizeAiShipClone(g);
    return { g, metrics: tpl.metrics };
  } catch (e) {
    console.warn('SHIP_MODEL_SKIP ' + (def.id ?? def.classId) + ' :: ' + (e?.message || e));
    return null;
  }
}

/** 把模型组挂进场景并按 def 的部署方式创建 AI 实体，加入 aiShips */
function createAiShipEntity(def, g, metrics, aiIdx) {
  const earth = env.bodies.find((b) => b.key === 'earth');
  if (!earth) return null;
  // 调试辅助节点不参与 AI 渲染，也避免克隆后 Box3Helper 丢失 box 引用
  const drop = [];
  g.traverse((o) => {
    if (o.name === 'noseAxisDebug' || o.name === 'colliderDebug') drop.push(o);
  });
  for (const o of drop) o.parent?.remove(o);
  scene.add(g);
  // 深度代理延后到 shipInstancer 建批之后：同型舰由合并的批次代理统一遮挡，
  // 不再给每艘舰各建一份全尺寸深度副本。

  const placement = placementOf(def);
  const isStation = def.kind === 'station';
  const orbit = placement === 'fixed' && def.fixed?.bodyKey
    ? { ...def.fixed, bodyKey: def.fixed.bodyKey }
    : (def.orbit ?? {
      ...DEFAULT_AI_ORBITS[aiIdx % DEFAULT_AI_ORBITS.length],
      bodyKey: 'earth',
      direction: 'prograde',
      // 同类默认轨道按序号错开相位，避免多艘无 orbit 配置的舰完全重叠
      phase: DEFAULT_AI_ORBITS[aiIdx % DEFAULT_AI_ORBITS.length].phase
        + Math.floor(aiIdx / DEFAULT_AI_ORBITS.length) * 1.15,
    });
  const requestedKey = placement === 'fixed'
    ? (def.fixed?.bodyKey ?? null)
    : (orbit.bodyKey ?? 'earth');
  const body = requestedKey
    ? (env.bodies.find((b) => b.key === requestedKey) ?? earth)
    : earth;
  const basis = orbitBasis(orbit.inc_deg ?? 28, orbit.node_deg ?? 20);
  const R = body.R + (Number(orbit.alt_m) || defaultOrbitKm(body.key) * 1000);
  const direction = orbit.direction === 'retrograde' ? -1 : 1;
  const omega = Math.sqrt((body.mu ?? EARTH_MU) / (R * R * R)) * direction;
  const ent = {
    id: def.id, def, name: def.name, short: def.shortName ?? def.name, aliases: def.aliases ?? [],
    group: g, metrics, placement, bodyKey: body.key,
    center: body.center.slice(), R, e1: basis.e1, e2: basis.e2,
    omega, phase: Number(orbit.phase) || 0,
    pos: [0, 0, 0], vel: [0, 0, 0],
    quat: new Quaternion(),
    static: false,
    orbitLike: placement === 'orbit' || (placement === 'fixed' && !!def.fixed?.bodyKey),
    patrol: null,
    dockedTo: def.dockedTo ?? null,
    engaged: false,
  };

  if (placement === 'patrol' && Array.isArray(def.patrol?.waypoints_helio_m)
    && def.patrol.waypoints_helio_m.length >= 2) {
    const pts = def.patrol.waypoints_helio_m.map((p) => helioToGame(p));
    const first = pts[0];
    const next = pts[1];
    ent.bodyKey = nearestBodyKeyHelio(def.patrol.waypoints_helio_m[0]);
    ent.center = bodyGamePos(ent.bodyKey);
    // 航点换算成「相对锚天体中心」的小量：远域星系绝对坐标 ULP 64 m~131 km，
    // 用绝对航点做接近判定/转向会一顿一顿甚至永远到不了（150 m 阈值 < ULP）。
    ent.patrol = {
      pts, ptsRel: pts.map((p) => vsub(p, ent.center)),
      warpFactor: def.patrol.warpFactor ?? 0.5, i: 0, dir: 1, lastT: null,
    };
    ent.relBody = ent.patrol.ptsRel[0].slice();
    ent.pos = vadd(ent.center, ent.relBody);
    ent.vel = [0, 0, 0];
    const up = new Vector3(...env.up);
    ent.quat.copy(aiFaceQuat(first, next, [up.x, up.y, up.z]));
    ent.orbitLike = false;
  } else if (placement === 'fixed' && !def.fixed?.bodyKey) {
    // 深空定点：存档使用日心坐标
    const hp = def.fixed?.position_helio_m ?? [0, 0, 0];
    const gp = helioToGame(hp);
    ent.pos = gp;
    ent.vel = [0, 0, 0];
    ent.bodyKey = nearestBodyKeyHelio(hp);
    ent.center = bodyGamePos(ent.bodyKey);
    ent.relBody = vsub(gp, ent.center);
    ent.R = Math.hypot(ent.relBody[0], ent.relBody[1], ent.relBody[2]);
    ent.quat.copy(aiFaceQuat(gp, ent.center));
    ent.static = true;
    ent.staticPos = ent.pos.slice();
    ent.staticRel = ent.relBody.slice();
    ent.staticQuat = ent.quat.clone();
    ent.orbitLike = false;
  } else if (isStation && orbit.aboveStart && body.key === 'earth') {
    // 旧存档：地球船坞停在玩家出生点正上方，保持不公转
    const tangent = new Vector3(...env.initialEast).normalize();
    const up = new Vector3(...env.up);
    if (Math.abs(tangent.dot(up)) > 0.999) tangent.set(1, 0, 0);
    const radial = up;
    const lateral = (orbit.lateral_m ?? 0);
    const base = new Vector3(...env.p).sub(new Vector3(...earth.center)).normalize()
      .multiplyScalar(R).add(new Vector3(...earth.center));
    const pos = base.addScaledVector(tangent, lateral);
    ent.pos = [pos.x, pos.y, pos.z];
    ent.vel = [0, 0, 0];
    const x = new Vector3().crossVectors(radial, tangent).normalize();
    const y = new Vector3().crossVectors(tangent, x).normalize();
    ent.quat.setFromRotationMatrix(_aiM.makeBasis(x, y, tangent));
    ent.static = true;
    ent.staticPos = ent.pos.slice();
    ent.relBody = vsub(ent.pos, earth.center);
    ent.staticRel = ent.relBody.slice();
    ent.staticQuat = ent.quat.clone();
  } else {
    const pose = aiOrbitPose(body, R, basis.e1, basis.e2, omega, ent.phase);
    ent.pos = pose.pos;
    ent.relBody = pose.rel.slice();
    ent.vel = [
      (-basis.e1[0] * Math.sin(ent.phase) + basis.e2[0] * Math.cos(ent.phase)) * R * omega,
      (-basis.e1[1] * Math.sin(ent.phase) + basis.e2[1] * Math.cos(ent.phase)) * R * omega,
      (-basis.e1[2] * Math.sin(ent.phase) + basis.e2[2] * Math.cos(ent.phase)) * R * omega,
    ];
    ent.quat.copy(pose.quat);
    ent.static = placement === 'fixed';
    if (ent.static) {
      ent.staticPos = ent.pos.slice();
      ent.staticRel = pose.rel.slice();
      ent.staticQuat = ent.quat.clone();
      ent.orbitLike = true;
    }
  }
  aiShips.push(ent);
  return ent;
}

async function buildAiShips(otherDefs, playerModelGroup, onProgress = null) {
  const earth = env.bodies.find((b) => b.key === 'earth');
  if (!earth) return;
  const playerUrl = resolveShipModelUrl(playerDef);
  // 预加载所有非玩家舰级（并行），后面实例只做轻量克隆
  const preload = new Map();
  for (const def of otherDefs) {
    if (resolveShipModelUrl(def) === playerUrl) continue;
    const key = templateKeyOf(def);
    if (!shipModelTemplates.has(key) && !preload.has(key)) preload.set(key, def);
  }
  const totalUnits = Math.max(1, preload.size + otherDefs.length);
  let doneUnits = 0;
  const tick = (detail) => { onProgress?.(doneUnits, totalUnits, detail); };
  tick(L('预载舰级模型…', 'Preloading ship classes…'));
  await Promise.all([...preload.entries()].map(async ([key, def]) => {
    try {
      const r = await loadShip(resolveShipModelUrl(def), null, def, { debug: false });
      shipModelTemplates.set(key, { group: r.group, metrics: r.metrics });
    } catch (e) {
      console.warn('SHIP_TEMPLATE_FAIL ' + (def.id ?? def.classId) + ' :: ' + (e?.message || e));
    } finally {
      doneUnits++;
      tick(L('预载舰级模型…', 'Preloading ship classes…') + ' ' + (def.classId ?? def.id ?? ''));
    }
  }));

  let idx = 0;
  for (const def of otherDefs) {
    const gm = await createAiShipGroup(def, playerModelGroup);
    doneUnits++;
    tick(L('部署舰船…', 'Deploying ships…') + ' ' + (def.classId ?? def.id ?? ''));
    if (!gm) {
      console.warn('SHIP_SKIP_MISSING ' + (def.id ?? def.classId));
      continue;
    }
    createAiShipEntity(def, gm.g, gm.metrics, idx++);
    // 世界文件带有运行态快照时，直接用保存时的位姿/轨道/停靠/巡逻状态覆盖初始部署
    const snapEnt = aiShips[aiShips.length - 1];
    if (def.runtime && snapEnt) applyAiRuntimeSnapshot(snapEnt, def.runtime, env);
  }

  // 初始停靠在某个对接口上的舰（例如奥德赛号停在 DS9）：先算好位姿
  resolveDockedPoses();
  for (const s of aiShips) {
    s.group.visible = false; // 首帧 updateAiShips 相机相对定位
    s.group.quaternion.copy(s.quat);
  }
  refreshSmFocusUi();
  console.log('AI_SHIPS ' + JSON.stringify(aiShips.map((s) => ({
    name: s.name, cls: s.def.classId, kind: s.def.kind,
    placement: s.placement, body: s.bodyKey,
    orbitRkm: Math.round((s.R ?? 0) / 1000),
    dockedTo: s.dockedTo?.targetId ?? null,
  }))));
}

/** 战役脚本/开火共用的玩家实时姿态（含锚点 + 高精度相对偏移） */
function campaignPlayerInfo() {
  return {
    pos: env.p, vel: env.v, quat: controller.quaternion,
    center: env.relBase.center, relBody: env.rel,
    name: playerDef?.shortName ?? playerDef?.name, def: playerDef,
    group: playerGroup,
    alive: (combat?.playerHealth?.hull ?? 1) > 0, stealth: !!combat?.playerHidden,
  };
}

/** 战役脚本 ctx.setPlayerWarp：直接让玩家进入/退出曲速（开场本来就在曲速里 / 脚本定时自动退出） */
function campaignSetPlayerWarp(on, opts = {}) {
  if (on) {
    if (warpPending) { warpPending = false; warpFx.abortEngage(); }
    if (nav.state !== 'idle') { nav.target = null; nav.minDist = Infinity; nav.state = 'idle'; updateStarStatus(); buildStarMap(); }
    if (env.orbitHold) env.stopOrbitHold();
    env.autoVel = null;
    if (opts && opts.factor != null) setWarpFactor(opts.factor);
    env.setWarp(true);
    warpFx.startCruising();
    refreshWarpUi();
    return true;
  }
  if (warpPending) { warpPending = false; warpFx.abortEngage(); refreshWarpUi(); return true; }
  if (!env.warpActive) {
    if (warpFx.state === 'cruising' && warpFx.beginExit()) shipAudio.play('warpExit');
    refreshWarpUi();
    return true;
  }
  env.setWarp(false);
  refreshWarpUi();
  if (warpFx.beginExit()) shipAudio.play('warpExit');
  return true;
}

/** 战役脚本 ctx.setControlLock：开场自动驾驶时锁住玩家操控/开火/曲速键 */
function campaignSetControlLock(locked) {
  campaignControlLock = !!locked;
  if (campaignControlLock) {
    keys.pitchDown = false; keys.pitchUp = false;
    keys.rollLeft = false; keys.rollRight = false;
    keys.yawLeft = false; keys.yawRight = false;
    keys.rcsUp = false; keys.rcsDown = false; keys.rcsLeft = false; keys.rcsRight = false;
    keys.rcsFwd = false; keys.rcsBack = false;
  }
}

/** 战役脚本 ctx.fireTorpedo 的主进程钩子：只发鱼雷；camSnap 记录脚本当帧的相机帧，鱼雷首帧更新时补偿 */
function campaignFireTorpedo(s, target, opts = {}) {
  if (!npcCombat) return false;
  const cam = camRender;
  return npcCombat.fireCampaignTorpedo(s, target, {
    ...opts,
    camSnap: [cam.x, cam.y, cam.z, cam.ax, cam.ay, cam.az],
  });
}

/** 战役脚本 ctx.spawnShip 的主进程钩子：运行时生成 deferred 战役舰（高精度相对玩家锚点放置） */
function campaignSpawnShip(id, opts = {}) {
  const rt = campaignRuntime;
  const def0 = rt?.deferredDefs?.get(String(id));
  if (!def0) { console.warn('CAMPAIGN_SPAWN_MISSING ' + id); return false; }
  rt._spawnPending = rt._spawnPending ?? new Set();
  if (rt._spawnPending.has(id)) return true;
  rt._spawnPending.add(id);
  (async () => {
    try {
      const center = env.relBase.center.slice();
      const relP = env.rel;
      const off = Array.isArray(opts.offset) ? opts.offset : [0, 0, 0];
      const rel = [
        relP[0] + (Number(off[0]) || 0),
        relP[1] + (Number(off[1]) || 0),
        relP[2] + (Number(off[2]) || 0),
      ];
      const pos = [center[0] + rel[0], center[1] + rel[1], center[2] + rel[2]];
      const def = { ...def0 };
      def.placement = 'fixed';
      def.fixed = { position_helio_m: gameToHelio(pos) };
      delete def.orbit; delete def.patrol; delete def.dockedTo;
      def.sceneDefault = true;
      const gm = await createAiShipGroup(def, playerGroup);
      if (!gm) { console.warn('CAMPAIGN_SPAWN_MODEL_FAIL ' + id); return; }
      if (campaignRuntime !== rt) { try { scene.remove(gm.g); } catch { /* 忽略 */ } return; }
      const ent = createAiShipEntity(def, gm.g, gm.metrics, aiShips.length);
      if (!ent) return;
      ent.campaignSpawned = true;
      ent.engaged = true;
      ent.static = false;
      ent.orbitLike = false;
      ent.placement = 'fixed';
      ent.center = center;
      ent.__campOff = [Number(off[0]) || 0, Number(off[1]) || 0, Number(off[2]) || 0];
      ent.relBody = rel.slice();
      ent.renderRel = rel.slice();
      ent.pos = pos.slice();
      const pRel = env.rel;
      ent.quat.copy(aiFaceQuat(rel, [pRel[0], pRel[1], pRel[2]]));
      ent.vel = [env.v[0] || 0, env.v[1] || 0, env.v[2] || 0];
      ent.aiVel = [ent.vel[0], ent.vel[1], ent.vel[2]];
      ent.group.quaternion.copy(ent.quat);
      ent.group.visible = false;
      combat?.registerAiShip?.(ent);
      void shipAudio.prepareCombatFor?.(def);
      rt.attachShip(ent);
      console.log('CAMPAIGN_SPAWN ' + id + ' rel=' + rel.map((v) => Math.round(v)).join(','));
    } catch (e) {
      console.warn('CAMPAIGN_SPAWN_FAIL ' + id + ' :: ' + (e?.message || e));
    } finally {
      rt._spawnPending.delete(id);
    }
  })();
  return true;
}

/**
 * 游戏内即时加载 / 切换 / 关闭战役（主菜单 9 → 战役）。
 * 只增删战役自己的舰船与覆盖项，不改当前世界场景里的原有单位。
 */
async function applyCampaignRuntime(id) {
  campaignControlLock = false;
  if (campaignRuntime) {
    campaignRuntime.dispose();
    for (const s of [...aiShips]) {
      if (!s?.campaignSpawned) continue;
      try { scene.remove(s.group); } catch { /* 忽略 */ }
      s.dead = true;
      const i = aiShips.indexOf(s);
      if (i >= 0) aiShips.splice(i, 1);
    }
    campaignRuntime = null;
    window.__campaign = null;
    currentCampaignId = '';
  }
  let added = [];
  let skipped = [];
  if (id) {
    const data = await readCampaign(id);
    const prep = await prepareCampaign(data, worldCatalogDefs);
    if (!prep.runtime) {
      fleetAI?.setCampaignOverrides({});
      opsMenu?.render();
      flashBanner(L('战役加载失败（看控制台）', 'Campaign failed to load (see console)'));
      return;
    }
    campaignRuntime = prep.runtime;
    campaignRuntime.campaignId = id;
    currentCampaignId = id;
    skipped = prep.skipped.map((s) => s.classId || s.id);
    for (const def of prep.runtime.shipDefs ?? []) {
      if (def.campaignShip?.deferred) continue;   // 延迟生成舰：由战役脚本 ctx.spawnShip 运行时创建
      if (def.campaignShip?.replace) {
        const old = aiShips.find((s) => s.id === def.id && s.def?.role !== 'player');
        if (old) {
          try { combat?.unregisterAiShip?.(old); scene.remove(old.group); } catch { /* 忽略 */ }
          old.dead = true;
          const oi = aiShips.indexOf(old);
          if (oi >= 0) aiShips.splice(oi, 1);
        }
      }
      let gm = null;
      try { gm = await createAiShipGroup(def, playerGroup); } catch { gm = null; }
      if (!gm) { skipped.push(def.classId || def.id); continue; }
      let ent = null;
      try { ent = createAiShipEntity(def, gm.g, gm.metrics, aiShips.length); } catch (e) {
        console.warn('CAMPAIGN_SPAWN_FAIL ' + def.id + ' :: ' + (e?.message || e));
      }
      if (!ent) { skipped.push(def.classId || def.id); continue; }
      ent.campaignSpawned = true;
      ent.group.visible = false;
      ent.group.quaternion.copy(ent.quat);
      combat?.registerAiShip?.(ent);
      void shipAudio.prepareCombatFor?.(def);
      added.push(ent);
    }
    campaignRuntime.attach({
      aiShips, combat, fleetAI, audio: shipAudio, fx: fxLayer,
      getPlayer: campaignPlayerInfo,
      camRenderRef: () => camRender,
      getWarpState: () => ({ pending: warpPending, active: env.warpActive, factor: env.warpFactor }),
      spawnShip: campaignSpawnShip,
      fireTorpedo: campaignFireTorpedo,
      setPlayerWarp: campaignSetPlayerWarp,
      setControlLock: campaignSetControlLock,
      onBanner: (msg, ms) => flashBanner(msg, ms),
    });
    window.__campaign = campaignRuntime;
    flashBanner(L(
      `战役开始：${campaignRuntime.name}（+${added.length} 艘${skipped.length ? ` · 跳过 ${skipped.length} 艘` : ''}）`,
      `Campaign: ${campaignRuntime.name} (+${added.length}${skipped.length ? ` · skipped ${skipped.length}` : ''})`,
    ));
  } else {
    fleetAI?.setCampaignOverrides({});
    flashBanner(L('已关闭战役，恢复原版世界', 'Campaign cleared'));
  }
  opsMenu?.render();
  console.log('CAMPAIGN_APPLIED ' + JSON.stringify({
    id, name: campaignRuntime?.name ?? null, added: added.map((s) => s.id), skipped,
  }));
}

/** 巡逻航线：按设定曲速在两点之间往返；不使用玩家曲速的灰色条状飞星特效 */
function updatePatrolPose(s, t) {
  const p = s.patrol;
  if (!p || p.pts.length < 2) return;
  const dt = p.lastT == null ? 0 : Math.max(0, Math.min(600, t - p.lastT));
  p.lastT = t;
  const speed = warpSpeed(p.warpFactor);
  // 全程在「锚天体中心 + relBody」小量空间里算：远域星系绝对坐标 ULP 64 m~131 km，
  // 绝对相减会把方向/距离量化成台阶（转向一顿一顿、150 m 到达阈值永远触发不了）。
  if (!s.relBody || !s.center) {
    s.center = bodyGamePos(s.bodyKey ?? 'earth');
    s.relBody = vsub(s.pos, s.center);
  }
  if (!p.ptsRel || p.ptsCenter !== s.center[0] + ',' + s.center[1] + ',' + s.center[2]) {
    // 锚换了（跨星系巡逻）：航点重算到新锚的 rel 空间（中心差精确）
    p.ptsRel = p.pts.map((pt) => vsub(pt, s.center));
    p.ptsCenter = s.center[0] + ',' + s.center[1] + ',' + s.center[2];
  }
  // 铁律：所有 AI 移动船头朝前、限速平滑转向，禁横向漂移/瞬间掉头/一顿一顿。
  // 曲速巡逻：到航点先平滑减速停稳，再在原点平滑转向下一段航向，对准后才重新加速；
  // 位移始终严格沿船头（s.vel = fwd * speed），不再沿直线段瞬移式改向。
  let ti = p.i + p.dir;
  if (ti < 0 || ti >= p.pts.length) {
    p.dir *= -1;
    ti = p.i + p.dir;
  }
  if (ti < 0 || ti >= p.pts.length) return;
  // 锚跟随最近天体（粗判据用绝对坐标即可）；换锚时 rel 精确平移，不引入台阶
  const bodyKey = nearestBodyKeyHelio(gameToHelio(s.pos));
  if (bodyKey !== s.bodyKey) {
    const nc = bodyGamePos(bodyKey);
    const sr0 = s.relBody;
    s.relBody = [
      (s.center[0] - nc[0]) + sr0[0],
      (s.center[1] - nc[1]) + sr0[1],
      (s.center[2] - nc[2]) + sr0[2],
    ];
    s.center = nc;
    s.bodyKey = bodyKey;
    p.ptsRel = p.pts.map((pt) => vsub(pt, nc));
    p.ptsCenter = nc[0] + ',' + nc[1] + ',' + nc[2];
  }
  const aim = p.ptsRel[ti];
  const sr = s.relBody;
  const dx = aim[0] - sr[0], dy = aim[1] - sr[1], dz = aim[2] - sr[2];
  const len = Math.hypot(dx, dy, dz);
  const up = s.relBody;
  if (len < 150) {
    // 到达航点：切到下一段（原路折返/下一航点），停稳后平滑掉头（不瞬移吸附，避免任何跳变）
    p.i = ti;
    if (p.i === 0) p.dir = 1;
    else if (p.i === p.pts.length - 1) p.dir = -1;
    p.speed = 0;
    s.vel = [0, 0, 0];
    let ni = p.i + p.dir;
    if (ni < 0 || ni >= p.pts.length) { p.dir *= -1; ni = p.i + p.dir; }
    if (ni >= 0 && ni < p.pts.length) {
      smoothTurnTowards(p, 'turnVel', s.quat, aiFaceQuat(s.relBody, p.ptsRel[ni], up), 0.9, dt, { tauUp: 0.36, tauDown: 0.32 });
    } else {
      smoothTurnTowards(p, 'turnVel', s.quat, null, 0.9, dt, { tauUp: 0.36, tauDown: 0.32 });
    }
    return;
  }
  // 机头限速转向当前航点方向（带角速度惯性，不再每帧瞬间扭头或急停）
  smoothTurnTowards(p, 'turnVel', s.quat, aiFaceQuat(s.relBody, aim, up), 0.9, dt, { tauUp: 0.36, tauDown: 0.32 });
  _aiZ.set(0, 0, 1).applyQuaternion(s.quat).normalize();
  // 机头对准航向才允许进入曲速；转弯/折返先降速停下来转；接近航点提前平滑减速
  const align = Math.max(0, Math.min(1, (_aiZ.x * dx + _aiZ.y * dy + _aiZ.z * dz) / len));
  let targetV = speed * Math.max(0, Math.min(1, (align - 0.92) / 0.06));
  if (targetV > len * 4) targetV = len * 4;
  const cur = p.speed ?? 0;
  const dvMax = Math.max(speed * 2.0, 300) * dt;
  p.speed = cur < targetV ? Math.min(targetV, cur + dvMax) : Math.max(targetV, cur - dvMax);
  const step = Math.min(p.speed * dt, len);
  if (step > 0) {
    moveBy(s, _aiZ.x * step, _aiZ.y * step, _aiZ.z * step);
    s.vel = [_aiZ.x * p.speed, _aiZ.y * p.speed, _aiZ.z * p.speed];
  } else {
    s.vel = [0, 0, 0];
  }
}

/** 轨道/固定/巡逻位姿（不含停靠舰与正在交战的敌舰） */
function updateAiPoses(t) {
  for (const s of aiShips) {
    if (s.dockedTo) continue;
    if (s._tractorHeld) continue;     // 被牵引光束接管：位置/速度由牵引系统驱动
    if (s._tractorParked) continue;   // 牵引松开后原地停靠：不被旧轨道/编队/巡逻位姿拉回
    if (s.engaged) continue;          // 敌舰交战移动由 npcCombat 接管
    if (aiFrozen && (s.frozenKeepPose || s.patrol)) continue;   // 冻结 AI：停在原地，轨道/固定位姿不受影响
    // 母舰侧解除对接后的子船：随动保持，相对母舰位置钉住（姿态不变）
    if (s.holdTo) {
      const h = s.holdTo;
      const isPlayerParent = h.targetId === playerDef.id;
      const parent = isPlayerParent
        ? { pos: env.p, vel: env.v, center: env.relBase.center, relBody: env.rel }
        : aiShips.find((x) => x.id === h.targetId);
      if (parent) {
        // 高精度：母舰 rel（换算到本舰锚系）+ 解锁时的小偏移，全程小量相加
        const pr = relIn(parent, s.center ?? parent.center);
        if (!s.center) s.center = (parent.center ?? env.relBase.center).slice();
        s.relBody = [pr[0] + h.offset[0], pr[1] + h.offset[1], pr[2] + h.offset[2]];
        s.pos = vadd(s.center, s.relBody);
        s.vel = [parent.vel[0], parent.vel[1], parent.vel[2]];
        continue;
      }
      // 母舰已不存在：就地悬停在当前位置
      s.holdTo = null;
      s.static = true;
      s.staticPos = s.pos.slice();
      s.staticRel = s.relBody ? s.relBody.slice() : vsub(s.pos, s.center);
      s.staticQuat = s.quat.clone();
    }
    if (s.patrol) {
      updatePatrolPose(s, t);
      continue;
    }
    if (s.static) {
      // staticRel 是部署/解锁时的高精度偏移；staticPos 是量化后的粗绝对值，
      // 远域星系直接 staticPos−center 会带 64 m~131 km 常量错位 + 渲染台阶
      // 数组原地复用（不换引用）：每帧每舰 0 分配
      const rb = s.relBody || (s.relBody = [0, 0, 0]);
      const ps = s.pos || (s.pos = [0, 0, 0]);
      const sr = s.staticRel;
      if (sr) { rb[0] = sr[0]; rb[1] = sr[1]; rb[2] = sr[2]; }
      else { rb[0] = s.staticPos[0] - s.center[0]; rb[1] = s.staticPos[1] - s.center[1]; rb[2] = s.staticPos[2] - s.center[2]; }
      ps[0] = s.center[0] + rb[0]; ps[1] = s.center[1] + rb[1]; ps[2] = s.center[2] + rb[2];
      s.quat.copy(s.staticQuat);
      const vl = s.vel || (s.vel = [0, 0, 0]);
      vl[0] = 0; vl[1] = 0; vl[2] = 0;
      continue;
    }
    // 从保存的世界恢复的自由位姿：AI 没有接管（或解除交战）时就停在原地，不回退到旧部署轨道
    if (s.snapshotFree) continue;
    const th = s.phase + s.omega * t;
    const c = Math.cos(th), sn = Math.sin(th);
    const rel = s.relBody || (s.relBody = [0, 0, 0]);
    rel[0] = (s.e1[0] * c + s.e2[0] * sn) * s.R;
    rel[1] = (s.e1[1] * c + s.e2[1] * sn) * s.R;
    rel[2] = (s.e1[2] * c + s.e2[2] * sn) * s.R;
    const ps = s.pos || (s.pos = [0, 0, 0]);
    ps[0] = s.center[0] + rel[0]; ps[1] = s.center[1] + rel[1]; ps[2] = s.center[2] + rel[2];
    const sv = s.vel || (s.vel = [0, 0, 0]);
    sv[0] = (-s.e1[0] * sn + s.e2[0] * c) * s.R * s.omega;
    sv[1] = (-s.e1[1] * sn + s.e2[1] * c) * s.R * s.omega;
    sv[2] = (-s.e1[2] * sn + s.e2[2] * c) * s.R * s.omega;
    // 船头沿轨道切向，机腹朝地（逆向公转时 omega 为负，切向自动反向）
    // 快照里保存过自定义姿态的船（例如手动调整过空间站朝向）保持该姿态，不强制切向。
    if (s.fixedQuat) {
      s.quat.copy(s.fixedQuat);
    } else {
      _aiZ.set(sv[0], sv[1], sv[2]).normalize();
      _aiY.set(rel[0], rel[1], rel[2]).normalize();
      _aiX.crossVectors(_aiY, _aiZ).normalize();
      _aiY.crossVectors(_aiZ, _aiX).normalize();
      _aiM.makeBasis(_aiX, _aiY, _aiZ);
      s.quat.setFromRotationMatrix(_aiM);
    }
  }
}

/** 冻结瞬间把 AI 舰当前渲染位姿烘焙成逻辑位姿，之后即使玩家飞走它们也停在原地 */
function bakeFrozenAiPoses() {
  if (!env || !Array.isArray(env.bodies)) return;
  const bodyMap = new Map(env.bodies.map((b) => [b.key, b]));
  for (const s of aiShips) {
    if (!s || s.dead || s.dockedTo || s.holdTo) continue;
    if (!(s.engaged || s.fleetCtl || s.patrol || s.campaignScripted)) continue;
    const pose = getShipActualPose(s, env, camRender);
    const body = bodyMap.get(pose.bodyKey) ?? bodyMap.get(s.bodyKey) ?? env.bodies[0];
    if (!body) continue;
    s.center = body.center.slice();
    s.bodyKey = body.key;
    s.relBody = pose.rel.slice();
    s.pos = [body.center[0] + pose.rel[0], body.center[1] + pose.rel[1], body.center[2] + pose.rel[2]];
    s.vel = pose.vel.slice();
    s.quat.set(pose.quat[0], pose.quat[1], pose.quat[2], pose.quat[3]);
    s.renderRel = null;
    s.renderCamRel = null;
    s.renderRelBody = null;
    s.renderQuat = null;
    s.frozenKeepPose = true;
    if (s.patrol) s.patrol.lastT = null;
    else s.engaged = true;
  }
}

/** 冻结/恢复所有 AI 行为（轨道公转、停靠/随动、玩家操作与玩家入轨不受影响） */
function setAiFrozenState(next, { announce = false } = {}) {
  const want = !!next;
  if (want === aiFrozen) return;
  aiFrozen = want;
  if (want) {
    bakeFrozenAiPoses();
    fleetAI?.setFrozen?.(true);
    npcCombat?.setFrozen?.(true);
  } else {
    for (const s of aiShips) {
      if (!s || s.dead) continue;
      if (s.frozenKeepPose) {
        s.frozenKeepPose = false;
        if (s.patrol) s.patrol.lastT = null;
      }
    }
    fleetAI?.setFrozen?.(false);
    npcCombat?.setFrozen?.(false);
  }
  if (announce) {
    flashBanner(want
      ? L('已冻结所有 AI 行为（轨道运动继续）', 'All AI behaviors frozen (orbits continue)')
      : L('已恢复 AI 行为', 'AI behaviors resumed'));
  }
  opsMenu?.render?.();
}

/** 把场景里不与当前世界清单同源的动态舰（战役临时生成等）序列化成实例定义 */
function runtimeDynamicInstance(def, id, classId) {
  let data = { id, classId };
  try {
    const { runtime: _rt, _dup: _dup, ...rest } = def || {};
    data = JSON.parse(JSON.stringify(rest));
  } catch { /* 退回最小定义 */ }
  data.id = id;
  data.classId = classId;
  return data;
}

/** 捕获当前场景并写入当前世界或另存为新世界（只保存飞船状态，不写星球数据） */
async function saveRuntimeScene(mode = 'current', name = '') {
  if (worldSaveBusy) return;
  if (!playerDef || !Array.isArray(aiShips)) {
    flashBanner(L('场景尚未加载完成，无法保存', 'Scene is not ready to save'));
    return;
  }
  worldSaveBusy = true;
  opsMenu?.render?.();
  try {
    const snap = captureRuntimeScene({
      aiShips, playerDef, env, controller, combat, camRender, docking, frozen: aiFrozen,
    });
    const knownIds = new Set((worldCatalogDefs || []).map((d) => d.id));
    const ships = [];
    for (const e of snap.ships) {
      const ent = e.id === playerDef.id ? null : aiShips.find((s) => s?.id === e.id);
      const def = e.id === playerDef.id ? playerDef : ent?.def;
      const classId = String(e.classId ?? def?.classId ?? e.id);
      const item = { id: e.id, classId, runtime: e.runtime };
      const dynamic = e.id === playerDef.id
        ? true
        : (!!ent?.campaignSpawned || !knownIds.has(e.id));
      if (dynamic && def) item.instance = runtimeDynamicInstance(def, e.id, classId);
      ships.push(item);
    }
    const res = await window.shipAPI?.worldsSaveScene?.({
      mode: mode === 'new' ? 'new' : 'current',
      name: mode === 'new' ? String(name ?? '').trim().slice(0, 40) : '',
      playerId: snap.playerId,
      ships,
    });
    if (!res?.ok) throw new Error(res?.error || L('保存失败', 'Save failed'));
    activeWorldInfo = { id: res.world?.id ?? activeWorldInfo?.id ?? '', name: res.world?.name ?? activeWorldInfo?.name ?? '' };
    activeWorldSnapshot = res.snapshot ?? null;
    if (mode === 'new') {
      flashBanner(L(`已另存为世界「${res.world?.name ?? name}」· ${res.world?.count ?? ships.length} 艘飞船`,
        `Saved as world "${res.world?.name ?? name}" · ${res.world?.count ?? ships.length} ships`));
    } else {
      flashBanner(L(`已保存到当前世界「${res.world?.name ?? activeWorldInfo.name}」· ${res.world?.count ?? ships.length} 艘飞船`,
        `Saved to current world "${res.world?.name ?? activeWorldInfo.name}" · ${res.world?.count ?? ships.length} ships`));
    }
  } catch (e) {
    console.warn('SCENE_SAVE_FAIL ' + (e?.message || e));
    flashBanner(L(`保存失败：${e?.message || e}`, `Save failed: ${e?.message || e}`));
  } finally {
    worldSaveBusy = false;
    saveConfirmUntil = 0;
    opsMenu?.render?.();
  }
}

/** 把停靠在某艘船/空间站上的 AI 舰钉到对接口（每帧；按依赖顺序单遍求解） */
const _dockOrder = [];
function resolveDockedPoses() {
  // 父级先于子级排序（层数很浅，n 很小）：无停靠 → 父已就位 → 依此类推
  _dockOrder.length = 0;
  for (const s of aiShips) if (!s.dockedTo) _dockOrder.push(s);
  for (let guard = 0; guard < 8 && _dockOrder.length < aiShips.length; guard++) {
    for (const s of aiShips) {
      if (!s.dockedTo || _dockOrder.includes(s)) continue;
      const pid = s.dockedTo.targetId;
      if (pid === playerDef.id || _dockOrder.some((x) => x.id === pid)) _dockOrder.push(s);
    }
  }
  for (const s of _dockOrder) {
    if (!s.dockedTo) continue;
    const isPlayerParent = s.dockedTo.targetId === playerDef.id;
    const parent = isPlayerParent
      ? { id: playerDef.id, def: playerDef, pos: env.p, vel: env.v, quat: controller.quaternion }
      : aiShips.find((x) => x.id === s.dockedTo.targetId);
    if (!parent?.def) continue;
    const pose = dockingPose(parent, s.dockedTo.port ?? 0, s.def);
    if (!pose) continue;
    s.vel = [parent.vel[0], parent.vel[1], parent.vel[2]];
    s.quat.copy(pose.quat);
    // 高精度渲染偏移：把子船锚到母舰的锚天体上，relBody = 母舰 rel + 精确本地停靠偏移 off。
    // 直接用绝对坐标会在远星系被量化成 64 m~131 km 台阶 —— 转动时对接艇就会一闪一闪。
    const pc = isPlayerParent ? env.relBase.center : parent.center;
    const pr = isPlayerParent ? env.rel : parent.relBody;
    if (pc && pr && pose.off) {
      s.center = pc.slice();
      if (isPlayerParent) s.bodyKey = env.relBase.key;
      else if (parent.bodyKey) s.bodyKey = parent.bodyKey;
      s.relBody = [pr[0] + pose.off.x, pr[1] + pose.off.y, pr[2] + pose.off.z];
      s.pos = vadd(s.center, s.relBody);
    } else {
      s.pos = [pose.pos.x, pose.pos.y, pose.pos.z];
      s.relBody = null;
    }
  }
}

// ---------------- 舰船碰撞（同阵营对 + 敌我对，用护盾椭球做碰撞体）
// 规则：
//   · 检测 所有舰对（敌我 + 同阵营）；同阵营对只做位置推开、不反弹速度。
//   · 碰撞体 = 护盾椭球（center + radius[x,y,z] 随舰体姿态旋转，完整椭球形状）。
//   · 双方按“质量”（椭球体积）分配推开量与反弹冲量；脚本控制的舰（编队/轨道/空间站）
//     视为不可推动，由另一方承担位移。
//   · 曲速中不做碰撞（FTL 穿过一切）。
const _colFriendly = [];
const _colEnemies = [];
const _colAll = [];
const _colCands = [];
// 护盾-护盾碰撞时的轻微护盾受击特效（比武器命中弱很多）：先收集世界坐标接触点，待相机定位后换算场景坐标触发
const COLLISION_SHIELD_FX_STRENGTH = 0.16;
const COLLISION_SHIELD_FX_GAP_MS = 240;
const _collisionFxEvents = [];
const _collisionFxAt = new Map();
function flushCollisionShieldFx(cam) {
  if (!_collisionFxEvents.length) return;
  const now = performance.now();
  for (const ev of _collisionFxEvents) {
    if (!combat) continue;
    if (ev.player) {
      if (!(combat.isPlayerShieldUp?.() ?? ((combat.playerHealth?.shield ?? 0) > 0))) continue;
      const last = _collisionFxAt.get('__player') ?? -1e9;
      if (now - last < COLLISION_SHIELD_FX_GAP_MS) continue;
      _collisionFxAt.set('__player', now);
      const pt = _colTmpPt.set(
        ((ev.anchor?.[0] ?? cam.ax) - cam.ax) + ev.p[0] - cam.x,
        ((ev.anchor?.[1] ?? cam.ay) - cam.ay) + ev.p[1] - cam.y,
        ((ev.anchor?.[2] ?? cam.az) - cam.az) + ev.p[2] - cam.z,
      );
      combat.playerShield?.impact(pt, COLLISION_SHIELD_FX_STRENGTH);
    } else {
      const s = ev.s;
      if (!s || s.dead) continue;
      if (!(combat.isAiShieldUp?.(s) ?? ((combat.aiHealth?.get(s)?.shield ?? 0) > 0))) continue;
      const last = _collisionFxAt.get(s) ?? -1e9;
      if (now - last < COLLISION_SHIELD_FX_GAP_MS) continue;
      _collisionFxAt.set(s, now);
      const pt = _colTmpPt.set(
        ((ev.anchor?.[0] ?? cam.ax) - cam.ax) + ev.p[0] - cam.x,
        ((ev.anchor?.[1] ?? cam.ay) - cam.ay) + ev.p[1] - cam.y,
        ((ev.anchor?.[2] ?? cam.az) - cam.az) + ev.p[2] - cam.z,
      );
      combat.aiShields?.get(s)?.impact(pt, COLLISION_SHIELD_FX_STRENGTH);
    }
  }
  _collisionFxEvents.length = 0;
}
const _colTmpPt = new Vector3();
// T3：共享空间网格（AI 软分离 + 舰船碰撞共用同一份），格子边长 4 km ≈ 2×最大安全距离
const aiGrid = new SpatialGrid(4000);
let _gridPlayer = null;
/** 用当前舰位重建舰船网格（供 fleetAI / npcCombat 的软分离查询） */
function rebuildShipGrid() {
  aiGrid.clear();
  for (const s of aiShips) {
    if (!s || s.dead || !s.pos || s.dockedTo) continue;
    // 空间站不参与 AI 软分离：其舰长（数千米）会把查询半径撑大 → 网格跨格数量爆炸掉帧
    if (s.def?.kind === 'station') continue;
    aiGrid.insert(s, s.pos[0], s.pos[1], s.pos[2], s.def?.length_m ?? 300, 0);
  }
  if (!playerDead && !onFoot && playerDef && env.p) {
    if (!_gridPlayer) _gridPlayer = { def: playerDef, pos: env.p, isPlayer: true };
    _gridPlayer.def = playerDef;
    _gridPlayer.pos = env.p;
    aiGrid.insert(_gridPlayer, env.p[0], env.p[1], env.p[2], playerDef.length_m ?? 300, 0);
  }
}
let _colRx = 0, _colRy = 0, _colRz = 0;      // quatApply 临时输出
function _quatApply(q, x, y, z) {
  const qx = q.x, qy = q.y, qz = q.z, qw = q.w;
  const tx = 2 * (qy * z - qz * y);
  const ty = 2 * (qz * x - qx * z);
  const tz = 2 * (qx * y - qy * x);
  _colRx = x + qw * tx + (qy * tz - qz * ty);
  _colRy = y + qw * ty + (qz * tx - qx * tz);
  _colRz = z + qw * tz + (qx * ty - qy * tx);
}
function _quatApplyInv(q, x, y, z) {
  const qx = -q.x, qy = -q.y, qz = -q.z, qw = q.w;
  const tx = 2 * (qy * z - qz * y);
  const ty = 2 * (qz * x - qx * z);
  const tz = 2 * (qx * y - qy * x);
  _colRx = x + qw * tx + (qy * tz - qz * ty);
  _colRy = y + qw * ty + (qz * tx - qx * tz);
  _colRz = z + qw * tz + (qx * ty - qy * tx);
}
function _colUpdateCenter(e) {
  _quatApply(e.quat, e.clx, e.cly, e.clz);
  // 碰撞全程在「相机锚天体中心」的 rel 小量空间里算：远域星系绝对坐标 ULP
  // 64 m~131 km，护盾椭球（几百米）用绝对中心做差会一格一格跳 → 碰撞推开来回颤。
  e.cx = e.rel[0] + _colRx;
  e.cy = e.rel[1] + _colRy;
  e.cz = e.rel[2] + _colRz;
}
/** 椭球在指定世界方向上的“支撑半径”（近似沿中心连线方向的有效半径，能贴合旋转后的完整椭球） */
function _colEllRadius(e, ux, uy, uz) {
  _quatApplyInv(e.quat, ux, uy, uz);
  return Math.hypot(_colRx * e.rx, _colRy * e.ry, _colRz * e.rz);
}
// 碰撞实体复用（每艘舰一份、玩家一份）：大舰队每帧不再为每艘舰新建对象 + relIn 数组（GC 抖动源）
let _colPlayerEnt = null;
function _colEntOf(s) {
  let e = s._colEnt;
  if (!e) {
    e = {
      kind: 'ai', s, pos: null, rel: [0, 0, 0], anchor: null, quat: null, def: null, vel: null,
      rx: 0, ry: 0, rz: 0, clx: 0, cly: 0, clz: 0, maxR: 0, cx: 0, cy: 0, cz: 0, invMass: 0,
    };
    s._colEnt = e;
  }
  return e;
}
function _colPrepEntity(e, kind, s, pos, anchor, quat, def, vel) {
  const sh = def?.shield;
  const rr = sh?.radius;
  if (!rr) return null;
  const rx = Array.isArray(rr) ? rr[0] : rr;
  const ry = Array.isArray(rr) ? (rr[1] ?? rr[0]) : rr;
  const rz = Array.isArray(rr) ? (rr[2] ?? rr[0]) : rr;
  if (!(rx > 0 && ry > 0 && rz > 0)) return null;
  const cc = sh.center ?? 0;
  const cl = Array.isArray(cc) ? cc : [cc, cc, cc];
  e.kind = kind; e.s = s; e.pos = pos; e.anchor = anchor; e.quat = quat; e.def = def; e.vel = vel;
  e.rx = rx; e.ry = ry; e.rz = rz;
  e.clx = cl[0] ?? 0; e.cly = cl[1] ?? 0; e.clz = cl[2] ?? 0;
  e.maxR = Math.max(rx, ry, rz);
  if (s && s.center && s.relBody) {
    e.rel[0] = (s.center[0] - anchor[0]) + s.relBody[0];
    e.rel[1] = (s.center[1] - anchor[1]) + s.relBody[1];
    e.rel[2] = (s.center[2] - anchor[2]) + s.relBody[2];
  } else {
    e.rel[0] = pos[0] - anchor[0];
    e.rel[1] = pos[1] - anchor[1];
    e.rel[2] = pos[2] - anchor[2];
  }
  _colUpdateCenter(e);
  return e;
}
function _colMove(e, dx, dy, dz) {
  if (dx === 0 && dy === 0 && dz === 0) return;
  if (e.kind === 'player') {
    env.nudgeRel(dx, dy, dz);        // rel 空间小步积分，绝对坐标只做粗值回写
    e.pos = env.p;
    e.rel[0] = env.rel[0]; e.rel[1] = env.rel[1]; e.rel[2] = env.rel[2];
    e.vel = env.v;
  } else {
    moveBy(e.s, dx, dy, dz);
    e.pos = e.s.pos;
    const ss = e.s, an = e.anchor;
    if (ss.center && ss.relBody) {
      e.rel[0] = (ss.center[0] - an[0]) + ss.relBody[0];
      e.rel[1] = (ss.center[1] - an[1]) + ss.relBody[1];
      e.rel[2] = (ss.center[2] - an[2]) + ss.relBody[2];
    } else {
      e.rel[0] = e.pos[0] - an[0];
      e.rel[1] = e.pos[1] - an[1];
      e.rel[2] = e.pos[2] - an[2];
    }
    e.vel = ss.vel ?? [0, 0, 0];
  }
  _colUpdateCenter(e);
}
function resolveShipCollisions() {
  if (!CONFIG.collision?.enabled) return;
  if (env.warpActive || warpPending) return;
  const friendly = _colFriendly; friendly.length = 0;
  const enemies = _colEnemies; enemies.length = 0;
  // 碰撞统一参考系：玩家当前锚天体中心（小量空间，全精度）
  const colAnchor = env.relBase.center;

  // 玩家（友方）
  if (!playerDead && !onFoot && playerDef && !docking.busy) {
    if (!_colPlayerEnt) {
      _colPlayerEnt = {
        kind: 'player', s: null, pos: null, rel: [0, 0, 0], anchor: null, quat: null, def: null, vel: null,
        rx: 0, ry: 0, rz: 0, clx: 0, cly: 0, clz: 0, maxR: 0, cx: 0, cy: 0, cz: 0, invMass: 0,
      };
    }
    const e = _colPrepEntity(_colPlayerEnt, 'player', null, env.p, colAnchor, controller.quaternion, playerDef, env.v);
    if (e) {
      // 质量 ∝ 护盾椭球体积（r0*r1*r2，省略常数）
      e.invMass = 1 / (e.rx * e.ry * e.rz);
      friendly.push(e);
    }
  }
  // AI 舰
  for (const s of aiShips) {
    if (s.dead || !s.group || !s.def || s.dockedTo) continue;
    const isEnemy = s.def.role === 'enemy';
    const e = _colPrepEntity(_colEntOf(s), 'ai', s, s.pos, colAnchor, s.quat, s.def, s.vel ?? [0, 0, 0]);
    if (!e) continue;
    // 只给“由 AI 主动机动”的舰质量：编队舰 / 轨道舰 / 停靠舰 / 空间站 / 战役脚本舰视为不可推动（无穷大质量）。
    // 战役脚本舰的位姿/速度由脚本直接驱动，被碰撞推开会和脚本每帧互相顶 → 目标来回抖。
    const movable = !aiFrozen && !s.campaignScripted && (isEnemy
      ? (s.engaged && !s.static && s.def.kind !== 'station')
      : (s.engaged && !s.fleetCtl && !s.static && !s.holdTo && !s.patrol && s.def.kind !== 'station'));
    e.invMass = movable ? 1 / (e.rx * e.ry * e.rz) : 0;
    (isEnemy ? enemies : friendly).push(e);
  }
  // T3：碰撞扩展到「同阵营对 + 敌我对」；同阵营对只做位置推开、不做速度反弹
  const all = _colAll; all.length = 0;
  for (const e of friendly) { e.isEnemy = false; e.idx = all.length; all.push(e); }
  for (const e of enemies) { e.isEnemy = true; e.idx = all.length; all.push(e); }
  if (all.length < 2) return;

  // 两次迭代：多艘挤在一起时也能收敛
  for (let iter = 0; iter < 2; iter++) {
    // 空间哈希：按当前椭球中心重建网格，每对只处理一次（idx 顺序约束）
    aiGrid.clear();
    for (const e of all) aiGrid.insert(e, e.cx, e.cy, e.cz, 0, e.maxR);
    const rMax = aiGrid.maxR;
    for (let i = 0; i < all.length; i++) {
      const a = all[i];
      const cands = aiGrid.query(a.cx, a.cy, a.cz, a.maxR + rMax, _colCands);
      for (const b of cands) {
        if (!b || b.idx <= i) continue;
        // 解除对接碰撞宽限：玩家刚解锁仍停在接口原位时，不与原目标做碰撞推开
        if ((a.kind === 'player' || b.kind === 'player')) {
          const other = a.kind === 'player' ? b : a;
          if (other.s?.id && other.s.id === docking.graceTargetId() && docking.graceActive()) continue;
        }
        const dx = b.cx - a.cx, dy = b.cy - a.cy, dz = b.cz - a.cz;
        const d2 = dx * dx + dy * dy + dz * dz;
        const maxSum = a.maxR + b.maxR;
        if (d2 >= maxSum * maxSum) continue;
        const dist = Math.sqrt(d2);
        let nx, ny, nz;
        if (dist > 1e-6) { nx = dx / dist; ny = dy / dist; nz = dz / dist; }
        else { nx = 1; ny = 0; nz = 0; }
        const ra = _colEllRadius(a, nx, ny, nz);
        const rb = _colEllRadius(b, -nx, -ny, -nz);
        const pen = ra + rb - dist;
        if (pen <= 0.01) continue;

        // 同阵营：只推开位置，不反弹速度（避免伺服↔碰撞互相打架产生振荡）
        const sameSide = a.isEnemy === b.isEnemy;
        if (sameSide && a.invMass === 0 && b.invMass === 0) {
          // 双方都不可推动（空间站/静态舰/编队舰）：都不动，避免互相顶出漂移/抖动
          continue;
        }
        // 护盾边缘撞击点（碰撞参考系小量坐标 + 锚中心）：两椭球沿中心连线方向表面重叠区的中点
        if (pen > 0.5) {
          const mx = a.cx + nx * (ra - pen * 0.5);
          const my = a.cy + ny * (ra - pen * 0.5);
          const mz = a.cz + nz * (ra - pen * 0.5);
          if (a.kind === 'player') _collisionFxEvents.push({ player: true, p: [mx, my, mz], anchor: colAnchor });
          else if (a.s) _collisionFxEvents.push({ s: a.s, p: [mx, my, mz], anchor: colAnchor });
          if (b.kind === 'player') _collisionFxEvents.push({ player: true, p: [mx, my, mz], anchor: colAnchor });
          else if (b.s) _collisionFxEvents.push({ s: b.s, p: [mx, my, mz], anchor: colAnchor });
        }
        // 按质量分配推开量（敌对双方都不可推动时各让一半，至少不穿模）
        let ia = a.invMass, ib = b.invMass;
        if (ia === 0 && ib === 0) { ia = 1; ib = 1; }
        const wsum = ia + ib;
        const sa = (pen * ia) / wsum;
        const sb = (pen * ib) / wsum;
        _colMove(a, -nx * sa, -ny * sa, -nz * sa);
        _colMove(b, nx * sb, ny * sb, nz * sb);

        if (sameSide) continue;

        // 敌对阵营：反弹，只处理相向而行，给一点弹性
        const av = a.vel, bv = b.vel;
        const vn = (bv[0] - av[0]) * nx + (bv[1] - av[1]) * ny + (bv[2] - av[2]) * nz;
        if (vn < 0) {
          const eRest = 0.18;
          const j = (-(1 + eRest) * vn) / wsum;
          if (ia > 0) {
            const dv = j * ia;
            const nv = [av[0] - nx * dv, av[1] - ny * dv, av[2] - nz * dv];
            if (a.kind === 'player') { env.v = nv; a.vel = nv; } else { a.s.vel = nv; a.vel = nv; }
          }
          if (ib > 0) {
            const dv = j * ib;
            const nv = [bv[0] + nx * dv, bv[1] + ny * dv, bv[2] + nz * dv];
            if (b.kind === 'player') { env.v = nv; b.vel = nv; } else { b.s.vel = nv; b.vel = nv; }
          }
        }
      }
    }
  }
}

/** 相机相对渲染：AI 舰组位置从世界位姿换算 */
function updateAiShips(cam) {
  for (const s of aiShips) {
    // 两段精确减法：先减飞船锚点（同为 ~1e18，差值精确），再减相机小偏移。
    // 编队舰优先用 fleetAI 给的高精度相对偏移（远处星系绝对坐标精度不足会抖）。
    const rel = s.renderRel;
    let dx, dy, dz;
    if (s.renderCamRel) {
      // 曲速中编队舰：已经是「相对相机」的小量（cam.px + 槽位偏移），全程全精度。
      // 不能走 renderRel − cam.x：曲速飞一段后 env.rel 涨到 1e14~1e17，ULP 米~十米级台阶，
      // 拖动视角时（cam.x 连续滑动）会随台阶跳 —— 表现为"拖视角所有编队舰都在抖"。
      dx = s.renderCamRel[0]; dy = s.renderCamRel[1]; dz = s.renderCamRel[2];
    } else if (rel) {
      dx = rel[0] - cam.x; dy = rel[1] - cam.y; dz = rel[2] - cam.z;
    } else if (s.renderRelBody) {
      // 交战中的 AI 舰（npcCombat 驱动）：用 30 Hz AI 步之间插值后的相对天体中心偏移，
      // 消除固定步跳步造成的一卡一卡/飞行抖动
      const c = s.bodyKey ? bodyGamePos(s.bodyKey) : null;
      dx = (c ? (c[0] - cam.ax) : 0) + s.renderRelBody[0] - cam.x;
      dy = (c ? (c[1] - cam.ay) : 0) + s.renderRelBody[1] - cam.y;
      dz = (c ? (c[2] - cam.az) : 0) + s.renderRelBody[2] - cam.z;
    } else if (s.engaged && s.bodyKey) {
      // 交战中的 AI 舰由 npcCombat 驱动：优先用它每帧维护的高精度 relBody
      // （s.pos 只是粗值，远星系 pos−center 会量化成 64 m~131 km 台阶 → 抖动）
      const c = s.center ?? bodyGamePos(s.bodyKey);
      const rb = s.relBody ?? [s.pos[0] - c[0], s.pos[1] - c[1], s.pos[2] - c[2]];
      dx = (c[0] - cam.ax) + rb[0] - cam.x;
      dy = (c[1] - cam.ay) + rb[1] - cam.y;
      dz = (c[2] - cam.az) + rb[2] - cam.z;
    } else if (s.relBody) {
      // 非编队 AI 舰：用「相对所在天体中心的高精度偏移」+（天体中心 − 相机锚点，同系统内为小量）
      // 直接 (s.pos − cam.ax) 在远星系会被量化成 64 m 台阶 → 舰体闪烁/抖动。
      dx = (s.center[0] - cam.ax) + s.relBody[0] - cam.x;
      dy = (s.center[1] - cam.ay) + s.relBody[1] - cam.y;
      dz = (s.center[2] - cam.az) + s.relBody[2] - cam.z;
    } else {
      dx = (s.pos[0] - cam.ax) - cam.x;
      dy = (s.pos[1] - cam.ay) - cam.y;
      dz = (s.pos[2] - cam.az) - cam.z;
    }
    // 星系之间是 ly 级距离：别的星系的舰隐藏，但位置必须写真实值。
    // 若在这里提前 continue，远方的舰会保留"上一站"的小坐标残影，
    // 武器命中判定就会打在看不见的残影上（穿虫洞后 Q 打空、凭空爆炸都是它）。
    s.group.position.set(dx, dy, dz);
    // 编队舰 / 交战敌舰用 AI 固定步之间插值后的姿态（renderQuat），消除 30 Hz 转向跳步；其余舰直接用 s.quat
    s.group.quaternion.copy(s.renderQuat || s.quat);
    // 可见范围收到 5 万公里：再远的舰在 2x DPR 下也不足 0.01 像素，画了只会白占
    // 实例/顶点带宽；其他行星与星系的舰等玩家飞近（或它们飞近）再出现。
    const vis = Math.hypot(dx, dy, dz) <= 5e7;
    s.group.visible = vis;
    if (!s.dead) {
      if (vis) {
        if (s.group.parent !== scene) scene.add(s.group);
      } else if (s.group.parent === scene) {
        scene.remove(s.group);
        aiParkedRoot.add(s.group);
      }
    }
    // 编队舰的曲速拉伸/飞走是"视觉位移"，不改物理；每帧重置后由 updateWarpFx 重新计算
    s.group.scale.set(1, 1, 1);
  }
}

// ---------------- 自动驾驶（轨道 / 拦截）
const autopilot = new Autopilot({
  env, controller,
  onWarpStart: () => {
    if (env.warpActive || warpPending) return;
    setWarpFactor(9.975);
    toggleWarp();
  },
  onWarpStop: () => {
    if (env.warpActive || warpPending) toggleWarp();
  },
  onStatus: (msg) => flashBanner(msg),
  onFinish: (msg) => flashBanner(msg),
  onMatchVel: (t, sync) => {
    if (sync) engageVelSync(t, L('速度同步 · 长期锁定（再按 M 取消）', 'Velocity sync · locked (M to cancel)'));
    else engageVelHold(t, L('速度同步完成 · 随动保持', 'Velocity sync complete · holding'));
  },
  // 自动驾驶启动前若处于对接状态，先解除对接（否则姿态/位置被 syncDocked 每帧钉死）
  onUndock: () => { try { docking?.undock?.(); } catch { /* docking 尚未初始化时忽略 */ } },
  getPlayerDef: () => playerDef,
});
window.__autopilot = autopilot;

// ---------------- 巴久兰虫洞（Bajor ↔ Idran，含穿越传送）
let wormholeSystem = null;
window.__wormhole = () => wormholeSystem;
// ---------------- 体积星云（柯伊伯带，原有）与 V'Ger 星云（地月外侧，独立目标）
let nebula = null;
let vgerNebula = null;

// ---------------- 对接（5000 m 探测 + 自动贴靠 + 停靠后切换飞船）
const docking = new DockingSystem({
  env,
  controller,
  getPlayerDef: () => playerDef,
  getEntities: () => aiShips,
  onBanner: (msg) => flashBanner(msg),
  onBeforeDock: () => {
    autopilot.cancel();
    autopilot.stopOrbit();
    if (env.orbitHold) env.stopOrbitHold();
    if (env.warpActive || warpPending) toggleWarp();
    env.setImpulse(false, 0);
    env.setImpulseMode('normal');
    releaseVelSync();
    setRcsGear(0, true);
    Object.assign(keys, {
      pitchDown: false, pitchUp: false, rollLeft: false, rollRight: false,
      yawLeft: false, yawRight: false, rcsUp: false, rcsDown: false, rcsLeft: false, rcsRight: false, rcsFwd: false, rcsBack: false,
    });
  },
  onDocked: () => { opsMenu?.render(); },
});
window.__dock = docking;

// ---------------- 随动保持（解除对接 / 速度同步后不漂移）
// 目标舰是运动学位姿（不受重力），玩家舰是牛顿力学；一次性对齐速度后几秒内
// 会被重力拉开。这里在没有任何手动推进时把 env.autoVel 持续锁到目标速度
// （autoVel 分支本身跳过重力），等于"忽略一点物理"的编队飞行。
let velHold = null;            // { id, name, offset }
function engageVelHold(ent, msg) {
  if (!ent?.id || !ent.pos) return;
  velHold = {
    id: ent.id,
    name: ent.short ?? ent.name ?? ent.id,
    offset: [env.p[0] - ent.pos[0], env.p[1] - ent.pos[1], env.p[2] - ent.pos[2]],
  };
  // 立即锁到目标实际速度（本帧起就跳过重力/轨道漂移），随后每帧由 updateVelHold 续锁
  const tv = docking.measureVel(ent);
  env.autoVel = [tv[0], tv[1], tv[2]];
  if (msg) flashBanner(msg);
}
function releaseVelHold(msg) {
  if (!velHold) return;
  velHold = null;
  env.autoVel = null;
  if (msg) flashBanner(msg);
}

// ---------------- 持续速度同步（M）
// 与"随动保持"不同：同步一直保持，期间 O/L 低速档位只改变相对目标的速度；
// 档位回 0 就自动回到目标速度。再按一次 M 取消。
let velSync = null;            // { id, name }
function engageVelSync(ent, msg) {
  if (!ent?.id) return;
  velSync = { id: ent.id, name: ent.short ?? ent.name ?? ent.id };
  // 同步参考系由 0 档低速脉冲承载：自动拦截完成等入口没经过 M 键，这里补上档位
  setRcsGear(0, true);
  if (msg) flashBanner(msg);
}
function releaseVelSync(msg) {
  env.syncFrameVel = null;
  velSync = null;
  if (msg) flashBanner(msg);
}
function updateVelSync() {
  if (!velSync) { env.syncFrameVel = null; return; }
  const ent = velSync.id === playerDef.id ? null : aiShips.find((s) => s.id === velSync.id);
  const blocked = !ent
    || env.warpActive || warpPending
    || env.orbitHold
    || env.groundContact
    || docking.busy
    || autopilot.mode !== 'none';
  if (blocked) {
    releaseVelSync();
    return;
  }
  // 低速 RCS 档位与高速脉冲都叠加在目标速度之上；档位 0 保持同速。
  // 只同步目标的「轨道/惯性速度」：扣掉它 AI 主动机动（开发动机）产生的速度，
  // 敌舰抵近、脱离等 AI 行为不会把玩家一起带走。
  const f = env.syncFrameVel ?? (env.syncFrameVel = [0, 0, 0]);
  // 战役脚本舰的 vel 就是真实速度（aiVel 与 vel 相同，不是轨道基准），不能扣掉，
  // 否则速度同步/拦截成功后玩家会按零速度停住，跟不上高速目标
  const ai = (ent.engaged && !ent.campaignScripted) ? (ent.aiVel ?? null) : null;
  f[0] = ent.vel[0] - (ai ? ai[0] : 0);
  f[1] = ent.vel[1] - (ai ? ai[1] : 0);
  f[2] = ent.vel[2] - (ai ? ai[2] : 0);
}
/** E：锁定目标后开启持续速度同步；同步中再按一次取消 */
function toggleVelSync() {
  const t = combat?.lock;
  if (velSync || autopilot.mode === 'match-vel') {
    autopilot.cancel();
    releaseVelSync(L('速度同步已取消', 'Velocity sync cancelled'));
    setRcsGear(0, true);
    opsMenu?.render();
    return true;
  }
  if (!t) { flashBanner(L('未锁定目标 · 在视野中点击飞船即可锁定', 'No target locked · click a ship in view to lock')); return false; }
  if (env.groundContact) { flashBanner(L('离地后才能速度同步', 'Cannot sync velocity on the ground')); return false; }
  if (docking.busy) { flashBanner(L('对接过程中无法速度同步', 'Cannot sync velocity while docking')); return false; }
  releaseVelHold();
  setRcsGear(0, true);
  autopilot.startVelocityMatch(t, true);
  opsMenu?.render();
  return true;
}

// ---------------- 低速度档位（O/L 脉冲）：前进 8 档 + 后退 8 档，锁存
let rcsGear = 0;
function setRcsGear(g, silent = false) {
  const speeds = CONFIG.rcsGear?.speeds_mps ?? [10, 80, 120, 180, 300, 460, 600, 800, 1000];
  const next = Math.max(-speeds.length, Math.min(speeds.length, Math.round(g)));
  if (next === rcsGear) return;
  releaseVelHold();
  rcsGear = next;
  if (!silent) {
    flashBanner(next === 0
      ? (velSync
        ? L(`脉冲 0 档 · 与 ${velSync.name} 同速`, `Impulse 0 · matching ${velSync.name}`)
        : L('脉冲 0 档 · 平滑刹停', 'Impulse 0 · coasting'))
      : L(`脉冲 ${next > 0 ? '前进' : '后退'} ${Math.abs(next)} 档 · ${speeds[Math.abs(next) - 1]} m/s`,
        `Impulse ${next > 0 ? 'fwd' : 'aft'} ${Math.abs(next)} · ${speeds[Math.abs(next) - 1]} m/s`));
  }
}
/** 兼容旧调试接口：把连续目标速度换算成最近的低速档位 */
function setRcsLever(v, silent = false) {
  const speeds = CONFIG.rcsGear?.speeds_mps ?? [10, 80, 120, 180, 300, 460, 600, 800, 1000];
  const x = Math.max(-1000, Math.min(1000, Number(v) || 0));
  let best = 0, bd = Math.abs(x);
  for (let i = 0; i < speeds.length; i++) {
    for (const g of [i + 1, -(i + 1)]) {
      const d = Math.abs(Math.sign(g) * speeds[i] - x);
      if (d < bd) { bd = d; best = g; }
    }
  }
  setRcsGear(best, silent);
}
function rcsLeverSpeed() {
  if (!rcsGear) return 0;
  const speeds = CONFIG.rcsGear?.speeds_mps ?? [10, 80, 120, 180, 300, 460, 600, 800, 1000];
  return Math.sign(rcsGear) * speeds[Math.min(speeds.length, Math.abs(rcsGear)) - 1];
}
/** 每帧：仍无手动输入就续锁目标速度；有任何推进/自动驾驶/停靠动作即解除 */
function updateVelHold() {
  if (!velHold) return;
  const manual = rcsGear !== 0
    || env.thrustInput !== 0
    || env.rcsInput[0] !== 0 || env.rcsInput[1] !== 0
    || env.impulseActive || env.impulseBraking
    || env.warpActive || warpPending
    || env.orbitHold
    || env.groundContact
    || docking.busy
    || autopilot.mode !== 'none';
  const ent = velHold.id === playerDef.id ? null : aiShips.find((s) => s.id === velHold.id);
  if (manual || !ent) {
    // 自动驾驶/对接刚写过 autoVel 时不要清，避免抢掉它们本帧的目标速度
    const ours = autopilot.mode === 'none' && !docking.busy;
    velHold = null;
    if (ours) env.autoVel = null;
    if (manual) flashBanner(L('随动保持已解除', 'Velocity hold released'));
    return;
  }
  // 目标实际速度 + 位置误差修正：纯速度锁会因跟踪滞后缓慢漂移，这里把相对位姿钉住
  const k = 1.25;               // 1/s；误差 → 速度修正的增益
  const maxC = 3000;            // m/s；修正速度上限
  const ex = (ent.pos[0] + velHold.offset[0]) - env.p[0];
  const ey = (ent.pos[1] + velHold.offset[1]) - env.p[1];
  const ez = (ent.pos[2] + velHold.offset[2]) - env.p[2];
  const em = Math.hypot(ex, ey, ez);
  const s = em > 1e-6 ? Math.min(k, maxC / em) : 0;
  const tv = docking.measureVel(ent);
  env.autoVel = [tv[0] + ex * s, tv[1] + ey * s, tv[2] + ez * s];
}

function parkedEntity(def, group, pos, quat) {
  // center 必须给：updateAiPoses / updateAiShips 的「相对天体中心」精度路径会读 s.center，
  // 缺了它换舰后每帧抛异常 → 整个渲染循环停摆（画面像卡死）
  const base = env.relBase;
  const center = base?.center ? base.center.slice() : pos.slice();
  const rel = vsub(pos, center);
  return {
    id: def.id, def, name: def.name, short: def.shortName ?? def.name, aliases: def.aliases ?? [],
    group, metrics: null, bodyKey: base?.key ?? 'earth', R: 0, e1: [1, 0, 0], e2: [0, 0, 1], omega: 0, phase: 0,
    center,
    pos: pos.slice(), relBody: rel, vel: [0, 0, 0], quat: quat.clone(),
    static: true, staticPos: pos.slice(), staticRel: rel.slice(), staticQuat: quat.clone(),
    dockedTo: null,
  };
}

const _pf = new Vector3();
const _pu = new Vector3();
function setPlayerPose(ent) {
  // 高精度落位：目标舰带 rel 表示时直接 placeRel（远域星系绝对坐标量化会错位 64 m~131 km）
  const body = ent.relBody && ent.center
    ? env.bodies.find((b) => b.key === ent.bodyKey)
      ?? env.bodies.find((b) => b.center[0] === ent.center[0] && b.center[1] === ent.center[1] && b.center[2] === ent.center[2])
    : null;
  if (body) env.placeRel(body, ent.relBody);
  else env.p = ent.pos.slice();
  env.v = ent.vel.slice();
  _pf.set(0, 0, 1).applyQuaternion(ent.quat);
  _pu.set(0, 1, 0).applyQuaternion(ent.quat);
  controller.setAttitude(_pf, _pu, 0);
  controller.position.set(env.p[0], env.p[1], env.p[2]);
}

/** 接管目标舰后调用：目标是定点保持的单位（omega=0，如地球船坞）时继续钉在原位，避免变成自由落体往下掉 */
function adoptPinnedHold(ent) {
  if (!ent?.orbitLike || ent.omega !== 0 || !(ent.R > 0) || !ent.e1 || !ent.e2) return false;
  const body = env.bodies.find((b) => b.key === ent.bodyKey);
  env.startOrbitHold({
    center: (ent.center ?? body?.center ?? [0, 0, 0]).slice(),
    R: ent.R,
    e1: ent.e1,
    e2: ent.e2,
    angle: ent.phase + ent.omega * env.time,
    omega: 0,
    bodyR: body?.R ?? null,
    bodyName: String(body?.profile?.name ?? body?.key ?? ''),
  });
  // startOrbitHold 会把机头对齐切向，这里恢复目标原本的朝向
  _pf.set(0, 0, 1).applyQuaternion(ent.quat);
  _pu.set(0, 1, 0).applyQuaternion(ent.quat);
  controller.setAttitude(_pf, _pu, 0);
  controller.position.set(env.p[0], env.p[1], env.p[2]);
  return true;
}

/** R 键 / 顶部菜单「通信」：切换红色警报（开启时播一遍红色警报音效） */
function toggleRedAlert() {
  if (!combat) return;
  const on = combat.toggleRedAlert();
  flashBanner(on ? L('红色警报 · 开启', 'Red alert · engaged') : L('红色警报 · 关闭', 'Red alert · off'));
  opsMenu?.render();
}

function rebuildCombat() {
  // 换舰重建战斗系统时保留所有 AI 舰的当前血量/护盾（世界进度不重置）
  const prevHealth = combat ? new Map([...combat.aiHealth].map(([s, h]) => [s, { ...h }])) : null;
  const prevMax = combat ? new Map(combat.aiMaxHealth) : null;
  combat?.dispose();
  combat = new CombatSystem({
    scene, camera, shipRoot,
    fx: fxLayer,
    hullWidth_m: shipMetrics?.hullWidth_m ?? playerDef.length_m * 0.7,
    def: playerDef,
    getCamWorld: () => camWorld,
    getCamRender: () => camRender,
    getShipQuat: () => controller.quaternion,
    getShipVel: () => env.v,
    aiShips,
    audio: shipAudio,
    onBanner: (msg) => flashBanner(msg),
    canFire: () => !playerDead && !warpPending && !campaignControlLock,
    isInteriorView: () => interiorOn,
    onBeforeExplode: (t) => shipInstancer.destroyed(t),
    // 着火前把实例化 AI 舰登记为 burning：留在实例批次里，整批切到实例版受损材质（按 burnRow 取各自的燃烧数据）；
    // 燃烧斑自然淡去后撤销登记，批次内没有其它着火舰时切回原材质
    onHullBurn: (t) => shipInstancer.burnOn(t),
    onHullBurnExpire: (t) => {
      shipInstancer.burnOff(t);
      if (aiShips.includes(t) && !t.dead && !shipRoot.children.includes(t.group)) shipInstancer.reattach(t);
    },
    onPlayerDestroyed: () => onPlayerShipDestroyed(),
    onTargetDestroyed: (t) => {
      if (autopilot.ic?.target === t || autopilot.mv?.target === t || autopilot.wi?.target === t) autopilot.cancel();
      if (docking.menuTargetId && docking.menuTargetId === t.id) docking.cancelApproach();
    },
  });
  if (prevHealth) {
    for (const [s, h] of prevHealth) {
      if (!combat.aiHealth.has(s)) continue;
      combat.aiHealth.set(s, { ...h });
      if (prevMax?.has(s)) combat.aiMaxHealth.set(s, { ...prevMax.get(s) });
    }
  }
  window.__combat = combat;
  combat.prepareAudio().catch(() => {});
}

/**
 * 沿停靠关系切换玩家舰：停靠中只能回到母船；控制母船时只能换到停靠其上的子船。
 * 旧玩家舰留在原位成为 AI（停靠关系保留），新玩家舰的模型组移入 shipRoot。
 */
function switchPlayerTo(id) {
  if (!playerDef || !playerGroup) return false;
  if (docking.isApproaching) docking.cancelApproach();
  tractorBeam?.stop(true);
  const opt = docking.switchOptions(playerDef.id).find((o) => o.id === id);
  if (!opt) { flashBanner(L('无法切换 · 只能沿停靠关系切换', 'Cannot switch · only along docking links')); return false; }
  const target = aiShips.find((s) => s.id === id);
  if (!target) return false;

  autopilot.cancel();
  autopilot.stopOrbit();
  // 旧舰若本来在环绕轨道（如默认开局的地球船坞），换驾驶后要继承同一条轨道继续运动
  const oldOrbit = env.orbitHold ? {
    bodyKey: env.orbitHold.bodyKey,
    center: env.orbitHold.center.slice(),
    R: env.orbitHold.R,
    e1: env.orbitHold.e1.slice(),
    e2: env.orbitHold.e2.slice(),
    angle: env.orbitHold.angle,
    omega: env.orbitHold.omega,
  } : null;
  if (env.orbitHold) env.stopOrbitHold();
  if (env.warpActive || warpPending) toggleWarp();
  env.setImpulse(false, 0);
  releaseVelHold();
  releaseVelSync();
  setRcsGear(0, true);
  Object.assign(keys, {
    pitchDown: false, pitchUp: false, rollLeft: false, rollRight: false,
    yawLeft: false, yawRight: false, rcsUp: false, rcsDown: false, rcsLeft: false, rcsRight: false, rcsFwd: false, rcsBack: false,
  });

  const oldDef = playerDef;
  const oldGroup = playerGroup;
  const oldPos = env.p.slice();
  const oldQuat = controller.quaternion.clone();
  const oldEnt = parkedEntity(oldDef, oldGroup, oldPos, oldQuat);

  if (opt.role === 'parent') {
    // 我停靠在 target 上 → 换成控制 target；旧舰钉在原对接口
    oldEnt.dockedTo = { targetId: target.id, port: docking.docked?.portIndex ?? 0 };
    // target 自己可能也停靠在空间站/母舰上（多级停靠）：切过去后要保留这层关系
    docking.setPlayerDocked(target.dockedTo
      ? { targetId: target.dockedTo.targetId, portIndex: target.dockedTo.port ?? 0 }
      : null);
  } else {
    // target 停靠在我上面 → 换成控制 target；我留在原位当母舰
    // 若本舰此刻也停靠在母舰/空间站上，旧舰要保持原停靠关系，否则切换后会漂走
    if (docking.docked) {
      oldEnt.dockedTo = { targetId: docking.docked.targetId, port: docking.docked.portIndex };
    }
    const rel = target.dockedTo ?? { port: 0 };
    docking.setPlayerDocked({ targetId: oldDef.id, portIndex: rel.port ?? 0 });
  }

  shipRoot.remove(oldGroup);
  scene.add(oldGroup);
  aiShips.splice(aiShips.indexOf(target), 1);
  // 该舰要变成玩家舰：从实例批次摘出并恢复模型网格
  shipInstancer.detach(target);
  scene.remove(target.group);
  target.group.position.set(0, 0, 0);
  target.group.quaternion.identity();
  shipRoot.add(target.group);
  // 旧玩家在环绕轨道上时：留下的 oldEnt 继续沿同一条轨道飞（保持当前姿态），
  // 不能就地定格——否则切到停靠的子舰再解除对接时，玩家速度为 0 而原空间站原本 7.6km/s，
  // 看着就是「解除对接后速度不同步」。
  if (oldOrbit && !oldEnt.dockedTo) {
    oldEnt.static = false;
    oldEnt.staticPos = null;
    oldEnt.staticRel = null;
    oldEnt.staticQuat = null;
    oldEnt.center = oldOrbit.center.slice();
    if (oldOrbit.bodyKey) oldEnt.bodyKey = oldOrbit.bodyKey;
    oldEnt.R = oldOrbit.R;
    oldEnt.e1 = oldOrbit.e1.slice();
    oldEnt.e2 = oldOrbit.e2.slice();
    oldEnt.omega = oldOrbit.omega;
    oldEnt.phase = oldOrbit.angle - oldOrbit.omega * env.time;
    const oc = Math.cos(oldOrbit.angle), osn = Math.sin(oldOrbit.angle);
    oldEnt.relBody = [
      (oldEnt.e1[0] * oc + oldEnt.e2[0] * osn) * oldOrbit.R,
      (oldEnt.e1[1] * oc + oldEnt.e2[1] * osn) * oldOrbit.R,
      (oldEnt.e1[2] * oc + oldEnt.e2[2] * osn) * oldOrbit.R,
    ];
    oldEnt.orbitLike = true;
    oldEnt.snapshotFree = false;
    oldEnt.frozenKeepPose = false;
    oldEnt.engaged = false;
    oldEnt.fixedQuat = oldQuat.clone();
  }
  aiShips.push(oldEnt);

  // 记录该舰原本的「轨道运动」参数：之后玩家开推进器产生的速度增量不属于轨道速度，
  // 解除其上的子船对接时子船只继承这一份轨道速度（不跟着玩家发动机速度跑）。
  if (target.R > 0 && target.omega && target.e1 && target.e2 && target.center) {
    env.playerOrbitParams = {
      bodyKey: target.bodyKey ?? env.relBase?.key ?? null,
      center: target.center.slice(),
      R: target.R,
      e1: target.e1.slice(),
      e2: target.e2.slice(),
      omega: target.omega,
    };
  } else {
    env.playerOrbitParams = null;   // 原本定点/静止的目标：轨道速度为 0
  }
  playerDef = target.def;
  playerGroup = target.group;
  if (target.metrics) shipMetrics = target.metrics;
  env.applyColliders(playerDef.colliders);
  setPlayerPose(target);
  adoptPinnedHold(target);
  docking.selectTarget(null);
  axisLine = null;
  colliderGroup = null;
  void refreshPlayerInterior(playerGroup, playerDef);
  rebuildCombat();
  if (window.__flight) {
    window.__flight.playerDef = playerDef;
    window.__flight.combat = combat;
  }
  opsMenu.render();
  flashBanner(L(`已切换 · ${playerDef.shortName ?? playerDef.name}`, `Switched · ${playerDef.shortName ?? playerDef.name}`));
  return true;
}
window.__switchShip = switchPlayerTo;

/**
 * 本舰被摧毁：先播放本舰爆炸，界面立刻显示"本舰已被摧毁"；
 * 10 秒后才开放接管其他飞船（当前世界状态原样保留）或退出到主界面。
 */
function onPlayerShipDestroyed() {
  if (playerDead) return;
  playerDead = true;
  deathShownAt = performance.now();
  deathReady = false;

  // 停止一切控制/自动驾驶/曲速
  autopilot.cancel();
  autopilot.stopOrbit();
  if (env.orbitHold) env.stopOrbitHold();
  if (env.warpActive || warpPending) toggleWarp();
  env.setImpulse(false, 0);
  releaseVelHold();
  releaseVelSync();
  setRcsGear(0, true);
  docking.cancelApproach();
  docking.setPlayerDocked(null);
  // 原停靠在本舰上的子船：就地悬停，不再跟随已毁的本舰
  const deadId = playerDef?.id;
  for (const s of aiShips) {
    if (s.dockedTo?.targetId !== deadId) continue;
    s.dockedTo = null;
    s.static = true;
    s.staticPos = s.pos.slice();
    s.staticRel = s.relBody ? s.relBody.slice() : vsub(s.pos, s.center);
    s.staticQuat = s.quat.clone();
  }
  combat?.onTorpedoUp();
  Object.assign(keys, {
    pitchDown: false, pitchUp: false, rollLeft: false, rollRight: false,
    yawLeft: false, yawRight: false, rcsUp: false, rcsDown: false,
    rcsLeft: false, rcsRight: false, rcsFwd: false, rcsBack: false,
  });

  // 收起玩家舰的武器/护盾表现；AI 的血量与护盾状态保留，接管后继续
  combat?.onPlayerDied();

  // 本舰爆炸：拆成碎片散开
  if (playerGroup) {
    shipRoot.updateMatrixWorld(true);
    deathExplosions.push(new ShipExplosion({
      scene,
      shipGroup: playerGroup,
      worldVel: env.v,
      camWorld: camRender,
      length_m: playerDef?.length_m ?? 300,
    }));
    playerGroup.parent?.remove(playerGroup);
    playerGroup = null;
  }
  shipAudio.play('shipExplode', 1.0, 0.005);

  // 10 秒内不弹任何界面：安静看完本舰爆炸；到点后才显示死亡/接管界面
  el.banner.style.display = 'none';
  clearTimeout(bannerTimer);
  deathEl.root?.classList.remove('show', 'ready');
  if (deathEl.ships) deathEl.ships.innerHTML = '';
}

/** 死亡界面：列出当前世界可接管的飞船（按距离排序） */
function buildDeathShipList() {
  const list = deathEl.ships;
  if (!list) return;
  list.innerHTML = '';
  const distOf = (s) => Math.hypot(
    (s.pos?.[0] ?? 0) - env.p[0],
    (s.pos?.[1] ?? 0) - env.p[1],
    (s.pos?.[2] ?? 0) - env.p[2],
  );
  const candidates = aiShips.filter((s) => s?.group && !s.dead).sort((a, b) => distOf(a) - distOf(b));
  if (!candidates.length) {
    const empty = document.createElement('div');
    empty.className = 'ds-empty';
    empty.textContent = L('当前世界已没有可接管的飞船', 'No ships left to take over in this world');
    list.appendChild(empty);
    return;
  }
  for (const s of candidates) {
    const d = distOf(s);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ds-ship';
    const name = document.createElement('b');
    name.textContent = s.short ?? s.name ?? s.id;
    const meta = document.createElement('span');
    meta.textContent = L(
      `${s.def?.kind === 'station' ? '空间站' : '飞船'} · ${d >= 1000 ? `${Math.round(d / 1000)} km` : `${Math.round(d)} m`}`,
      `${s.def?.kind === 'station' ? 'Station' : 'Ship'} · ${d >= 1000 ? `${Math.round(d / 1000)} km` : `${Math.round(d)} m`}`,
    );
    btn.append(name, meta);
    btn.addEventListener('click', () => { takeOverShipAfterDeath(s.id); });
    list.appendChild(btn);
  }
}

/** 接管一艘现有飞船继续玩：只换玩家舰，AI 位置/血量/护盾等世界状态不动 */
function takeOverShipAfterDeath(id) {
  if (!playerDead) return false;
  const target = aiShips.find((s) => s.id === id);
  if (!target) { flashBanner(L('该舰已不存在', 'That ship no longer exists')); return false; }

  autopilot.cancel();
  autopilot.stopOrbit();
  if (env.orbitHold) env.stopOrbitHold();
  if (env.warpActive || warpPending) toggleWarp();
  env.setImpulse(false, 0);
  releaseVelHold();
  releaseVelSync();
  setRcsGear(0, true);
  Object.assign(keys, {
    pitchDown: false, pitchUp: false, rollLeft: false, rollRight: false,
    yawLeft: false, yawRight: false, rcsUp: false, rcsDown: false,
    rcsLeft: false, rcsRight: false, rcsFwd: false, rcsBack: false,
  });

  // 旧舰已毁：清掉与它/新舰相关的停靠关系
  const oldId = playerDef?.id;
  for (const s of aiShips) {
    if (s.dockedTo && (s.dockedTo.targetId === oldId || s.dockedTo.targetId === target.id)) {
      s.dockedTo = null;
    }
  }
  target.dockedTo = null;
  docking.cancelApproach();
  docking.selectTarget(null);
  docking.setPlayerDocked(null);

  // 新舰从场景/实例批次移入玩家舰容器
  aiShips.splice(aiShips.indexOf(target), 1);
  shipInstancer.detach(target);
  scene.remove(target.group);
  target.group.position.set(0, 0, 0);
  target.group.quaternion.identity();
  target.group.visible = true;
  shipRoot.add(target.group);

  playerDef = target.def;
  playerGroup = target.group;
  shipMetrics = target.metrics ?? null;
  env.applyColliders(playerDef.colliders);
  setPlayerPose(target);
  adoptPinnedHold(target);
  axisLine = null;
  colliderGroup = null;
  void refreshPlayerInterior(playerGroup, playerDef);

  // 结束死亡状态
  playerDead = false;
  deathReady = false;
  deathEl.root?.classList.remove('show', 'ready');
  if (deathEl.ships) deathEl.ships.innerHTML = '';

  rebuildCombat();
  if (window.__flight) {
    window.__flight.playerDef = playerDef;
    window.__flight.combat = combat;
  }
  opsMenu.render();
  flashBanner(L(`已接管 ${playerDef.shortName ?? playerDef.name} · 当前世界状态保留`,
    `Took over ${playerDef.shortName ?? playerDef.name} · world state preserved`));
  return true;
}


window.__dockInfo = () => ({
  playerId: playerDef?.id ?? null,
  mode: docking.mode,
  docked: docking.docked ? { ...docking.docked } : null,
  options: docking.switchOptions(playerDef?.id),
  targetId: docking.targetId,
  ap: docking.ap ? { leg: docking.ap.leg, n: (docking.ap.detourSide ? 2 : 1), t: +docking.ap.t.toFixed(1) } : null,
  last: docking.last ?? null,
  ship: { p: env.p.map((v) => Math.round(v)), speed: +(env.speed ?? 0).toFixed(1) },
  menu: docking.menuState(),
  ai: aiShips.map((s) => ({
    id: s.id, kind: s.def?.kind ?? 'ship', dockedTo: s.dockedTo?.targetId ?? null, port: s.dockedTo?.port ?? null,
  })),
});

// 测试/演示：把自己直接放到某目标对接口前方（不做动画）
window.__dockTest = {
  goto(id, dist = 3000, port = 0) {
    const t = aiShips.find((s) => s.id === id);
    if (!t || !playerDef) return false;
    const pose = dockingPose(t, port, playerDef);
    if (!pose) return false;
    const p = pose.portPos.clone().addScaledVector(pose.portDir, dist);
    env.p = [p.x, p.y, p.z];
    env.v = [t.vel[0], t.vel[1], t.vel[2]];
    env.autoVel = null;
    controller.setAttitude(pose.forward, pose.up, 0);
    controller.position.copy(p);
    return true;
  },
};

// 全近景：每个天体只有一套渲染 —— 行星/矮行星/恒星都是 cube-sphere 地形 LOD（PlanetSystem）。
// 不再有"远景轻量球"这一层：飞远、缩放、曲速中用同一套几何、贴图与大气，
// 观感在任意距离都是连续的（远景/近景两套会来回切、亮度对不上、飞远发白）。
const planets = new Map();
const PLANET_KEYS = Object.keys(PROFILES);
// 已由导航/曲速点名的天体：即使还很远也提前建好，到达时不会有空窗期
const prewarmed = new Set();

// ---------------- 星系内时间倍率上限
// 1 万倍以上时一帧要推进上千游戏秒：物理子步、地形流式、曲速制导全堆在同一帧里，
// 星系内天体密集（每颗都在建区块）会直接把主线程卡死。
// 所以进入星系范围后把**生效**倍率瞬间压到 300×，离开星系立刻恢复玩家设定值
// （只限制生效值，不改用户设定的档位）。
const GALAXY_TIME_CAP = 300;
const SYSTEM_BOUNDS = (() => {
  const centers = new Map();
  const maxR = new Map();
  const rows = [];
  for (const [key, p] of Object.entries(PROFILES)) {
    if (!p?.orbitPos_m) continue;
    const m = /^gx:([^:]+):(.+)$/.exec(key);
    if (m) {
      if (m[2] === 'star') centers.set(m[1], p.orbitPos_m);
      else rows.push([m[1], p.orbitPos_m]);
    } else if (key === 'sun') {
      centers.set('sol', p.orbitPos_m);
    } else {
      rows.push(['sol', p.orbitPos_m]);
    }
  }
  for (const [sysId, pos] of rows) {
    const c = centers.get(sysId);
    if (!c) continue;
    const r = Math.hypot(pos[0] - c[0], pos[1] - c[1], pos[2] - c[2]);
    maxR.set(sysId, Math.max(maxR.get(sysId) ?? 0, r));
  }
  // 边界 = 最外行星轨道 × 2，再留 1 AU 余量（平方后比较，省一次开方）
  return [...centers].map(([sysId, c]) => ({ c, r2: ((maxR.get(sysId) ?? 0) * 2 + AU_m) ** 2 }));
})();

/** 是否位于某个星系的行星系范围以内 */
function insideGalaxySystem(p) {
  for (const b of SYSTEM_BOUNDS) {
    const dx = p[0] - b.c[0], dy = p[1] - b.c[1], dz = p[2] - b.c[2];
    if (dx * dx + dy * dy + dz * dz < b.r2) return true;
  }
  return false;
}

function planetSystemOf(key) {
  let ps = planets.get(key);
  if (!ps) {
    ps = new PlanetSystem({ scene, renderer, camera, profile: PROFILES[key], key, lights: PLANET_LIGHTS });
    planets.set(key, ps);
  }
  return ps;
}

/** 一个天体"值得渲染"的距离：再远它在画面里已经不足一个像素 */
function renderRangeOf(profile) {
  const R = profile.radius_m ?? 1;
  // 恒星的视直径更大，需要更早出现（1 AU 外的太阳仍有二十多像素）
  return profile.type === 'star' ? Math.max(R * 900, 2e12) : Math.max(R * 900, 3e10);
}

/** 导航/曲速点名某个天体：提前把它的地形区块建好 */
function prewarmPlanet(key) {
  if (!PROFILES[key]) return;
  if (prewarmed.has(key)) return;
  prewarmed.add(key);
  planetSystemOf(key).ensureInit();
}

for (const key of PLANET_KEYS) {
  if (key === PLANET_KEY) continue;
  // 太阳系天体常驻（数量少、开局就在对话半径内），六星系按需创建
  if (!key.startsWith('gx:')) planetSystemOf(key);
}
planetSystemOf(PLANET_KEY);
const planet = planets.get(PLANET_KEY);
window.__planetSystems = planets;

// 流式：靠近才启动（建区块、解贴图），远离挂起释放显存；只有出生星球常驻。
function updatePlanetStreaming(camWorld) {
  const eager = new Set(['earth', 'moon', PLANET_KEY]);
  for (const key of PLANET_KEYS) {
    if (eager.has(key)) continue;
    const profile = PROFILES[key];
    const c = profile.orbitPos_m;
    if (!c) continue;
    const R = profile.radius_m ?? 1;
    const d = Math.hypot(c[0] - camWorld.x, c[1] - camWorld.y, c[2] - camWorld.z);
    const range = renderRangeOf(profile);
    let ps = planets.get(key);
    if (d < range || prewarmed.has(key)) {
      if (!ps) ps = planetSystemOf(key);
      if (!ps.started) ps.ensureInit();
    } else if (ps?.started && d > range * 2.5) {
      ps.suspend();
    }
  }
}

// 地形整体预载：玩家飞船进入某天体中心 6×直径范围内，该天体地形全球建齐常显（含背阳面，
// 细化到近地最细层级，不再流式隐藏/淘汰）；离开 6.5×直径才恢复流式（滞回防边界抖动）。
// 通用规则：按各天体自身半径自动生效，不针对任何具体星球。
const TERRAIN_FULL_PIN_ENTER_DIAM = 6;
const TERRAIN_FULL_PIN_EXIT_DIAM = 6.5;
function updateTerrainFullPin() {
  const p = env.p;
  if (!p) return;
  for (const [key, ps] of planets) {
    const prof = PROFILES[key];
    if (prof?.type === 'star') { ps.setFullPin(false); continue; } // 恒星不需要整球地形预载
    const c = prof?.orbitPos_m;
    if (!c) { ps.setFullPin(false); continue; }
    const d = Math.hypot(c[0] - p[0], c[1] - p[1], c[2] - p[2]);
    const diam = (prof.radius_m ?? 1) * 2;
    const lim = ps._fullPin ? TERRAIN_FULL_PIN_EXIT_DIAM : TERRAIN_FULL_PIN_ENTER_DIAM;
    ps.setFullPin(d < diam * lim);
  }
}

/** 等待出生天体地形完整建齐（加载阶段帧循环里持续建块；带超时兜底，避免卡死启动） */
async function waitEntryTerrainReady(key, maxMs = 90000, onProgress = null) {
  if (!isTerrainEnabled()) return;
  const ps = planets.get(key);
  if (!ps) return;
  const t0 = performance.now();
  while (performance.now() - t0 < maxMs) {
    if (ps.isEntryTerrainReady?.()) {
      console.log('TERRAIN_ENTRY_READY ' + key + ' ms=' + Math.round(performance.now() - t0)
        + ' cache=' + ps.cache.size + ' mode=' + ps.viewMode);
      onProgress?.(1, ps);
      return;
    }
    const t = performance.now() - t0;
    onProgress?.(Math.min(0.96, 1 - 1 / (1 + t / 1200)), ps);
    await new Promise((r) => requestAnimationFrame(() => r()));
  }
  console.warn('TERRAIN_ENTRY_TIMEOUT ' + key + ' cache=' + ps.cache.size + ' mode=' + ps.viewMode
    + ' swapDone=' + ps._fullSwapDone + ' cut=' + (ps._fullCut?.chunks?.length ?? 0)
    + ' leaves=' + ps._fullLeaves.size + ' pending=' + ps.pending.size);
}

let shipReady = false;
let axisLine = null;
let colliderGroup = null;
let shipMetrics = null;
let planetReady = false;

// ---------------- 星图导航（目标星球 / 自动转向 / 曲速自动停止）
const nav = {
  target: null,        // profile key
  minDist: Infinity,   // 最近距离（用于"距离开始变大就停"的防冲过头）
  state: 'idle',
  turnRateDeg_s: 22,   // 船头自动转向角速度
};
let warpPending = false;   // 蓄力/拉长/飞走中（2 s 后飞走完成才真正进入曲速）
let orbitSetKm = CONFIG.orbit.defaultAlt_km;   // 导航菜单里设定的目标轨道高度
const smPanel = document.getElementById('starmap');
const smCanvas = document.getElementById('starmap-canvas');
const smStatus = document.getElementById('starmap-status');
const smSearch = document.getElementById('starmap-search');
const smResults = document.getElementById('starmap-results');
let smHits = [];   // 命中测试：{kind, key|idx, x, y, r}
let smFocus = null;    // 太阳系里聚焦的星球 key（null = 未选）
let smShipSel = -1;    // 聚焦视图里选中的舰船（aiShips 下标）
let smDockExpanded = null;   // 星图上展开对接子舰的母舰/空间站 id

// 星图三级视图：galaxy（银河系）/ system（星系）/ planet（星球轨道）
let smLevel = 'system';
let smSystemId = 'sol';    // 'sol' 或六星系 id
let smPlanetId = null;     // 六星系里的行星 id
let smDrawPending = false;
const smLevelBtns = [...document.querySelectorAll('#starmap [data-sm-level]')];
const smPlanetCard = document.getElementById('sm-planet-card');
const galaxyMap = new GalaxyMap();
// 只有银河系一级是固定示意图；星系/星球视图（含六星系）与太阳系一样可拖动/缩放
function smGalaxyMode() { return smLevel === 'galaxy'; }
/** 合并同一帧内的多次重绘请求（拖动/贴图异步加载时避免重复绘制） */
function smScheduleDraw() {
  if (smDrawPending) return;
  smDrawPending = true;
  requestAnimationFrame(() => {
    smDrawPending = false;
    if (!smPanel.classList.contains('hidden')) drawStarMap();
  });
}

// 星图视图：拖动平移 + 滚轮缩放（zoom = 相对 30 AU 全图的倍率）
const SM_FIT_AU = 30.1;
const SM_ZOOM_MAX = 2e6;   // 聚焦行星时倍率很大，滚轮不能再把它夹回系统视图
const smView = { zoom: 1, cx: 0, cz: 0, drag: null, moved: 0 };
let smFitAU = SM_FIT_AU;   // 当前星系的「全图半径」（AU）：太阳系 30.1，六星系按最远行星轨道
function smSystemFitAU(sysId) {
  if (sysId === 'sol') return SM_FIT_AU;
  const sys = galaxyMap.system(sysId);
  let maxAU = 1;
  for (const p of sys?.planets ?? []) maxAU = Math.max(maxAU, p.orbit_au || 0);
  return maxAU * 1.25;
}
/** 当前星系的绘制框架：主星 key / 中心（日心坐标）/ 行星 keys —— 太阳系与六星系共用同一套画法 */
function smSystemFrame() {
  if (smSystemId === 'sol') {
    return {
      starKey: 'sun',
      center: [0, 0, 0],
      keys: Object.keys(PROFILES).filter((k) => !k.startsWith('gx:') && k !== 'sun'),
    };
  }
  const prefix = `gx:${smSystemId}:`;
  const starKey = prefix + 'star';
  return {
    starKey,
    center: gameToHelio(PROFILES[starKey].orbitPos_m),
    keys: Object.keys(PROFILES).filter((k) => k.startsWith(prefix) && k !== starKey),
  };
}
function smFitScale() {
  const W = smCanvas.width, H = smCanvas.height;
  return (Math.min(W, H) / 2 - 26) / (smFitAU * AU_m) * smView.zoom;
}
function smProj(p) {
  const W = smCanvas.width, H = smCanvas.height;
  const s = smFitScale();
  return [W / 2 + (p[0] - smView.cx) * s, H / 2 - (p[2] - smView.cz) * s];
}

const activeOrbit = PROFILE.orbitPos_m ?? [0, 0, 0];   // 仅供参考（env.p 已是世界坐标）
/** 星图里的体积星云（合成导航目标：地球夜侧近地空间） */
const NEBULA_TARGET_KEY = NEBULA_KEY;
function isNebulaTarget(key) { return key === NEBULA_TARGET_KEY; }
function nebulaTargetPos() {
  const e = PROFILES.earth?.orbitPos_m ?? [0, 0, 0];
  return [e[0] + NEBULA_CENTER_OFFSET_M[0], e[1] + NEBULA_CENTER_OFFSET_M[1], e[2] + NEBULA_CENTER_OFFSET_M[2]];
}
/** V'Ger 星云是「世界一」专属内容：其他世界不烘焙、不显示、不参与搜索与星图 */
function vgerWorldEnabled() { return (activeWorldInfo?.id ?? 'world-1') === 'world-1'; }
/** V'Ger 星云（独立目标：地月方向 4× 地月距离 + 侧偏 0.5× 地月距离） */
const VGER_TARGET_KEY = VGER_KEY;
function isVgerTarget(key) { return key === VGER_TARGET_KEY; }
function vgerTargetPos() {
  const e = PROFILES.earth?.orbitPos_m ?? [0, 0, 0];
  return [e[0] + VGER_CENTER_OFFSET_M[0], e[1] + VGER_CENTER_OFFSET_M[1], e[2] + VGER_CENTER_OFFSET_M[2]];
}
/** 巴久兰虫洞：两端洞口是独立导航目标（星图标出 / 可搜索 / 曲速自动停在 100 km 内） */
const WORMHOLE_ARRIVE_M = 100e3;
function isWormholeTarget(key) { return key === 'wormhole:bajor' || key === 'wormhole:idran'; }
function wormholeSiteOf(key) {
  if (!isWormholeTarget(key) || !wormholeSystem?.ready) return null;
  return wormholeSystem.sites.find((st) => `wormhole:${st.key}` === key) ?? null;
}
function wormholeTargetPos(key) {
  const st = wormholeSiteOf(key);
  if (!st) return [0, 0, 0];
  return [st.anchor.center[0] + st.offset[0], st.anchor.center[1] + st.offset[1], st.anchor.center[2] + st.offset[2]];
}
/** 虫洞距离：rel 空间两级减法（Idran 绝对坐标 ULP ≈ 131 km，100 km 到达半径必须用相对量） */
function wormholeDist(key) {
  const st = wormholeSiteOf(key);
  if (!st) return Infinity;
  if (env._relDirty) env.resyncRel();
  const b = env.relBase.center;
  const hx = st.offset[0] + (st.anchor.center[0] - b[0]) - env.rel[0];
  const hy = st.offset[1] + (st.anchor.center[1] - b[1]) - env.rel[1];
  const hz = st.offset[2] + (st.anchor.center[2] - b[2]) - env.rel[2];
  return Math.hypot(hx, hy, hz);
}
function targetOrbit(key) {
  if (isNebulaTarget(key)) return nebulaTargetPos();
  if (isVgerTarget(key)) return vgerTargetPos();
  if (isWormholeTarget(key)) return wormholeTargetPos(key);
  return PROFILES[key]?.orbitPos_m ?? [0, 0, 0];
}
/** 飞船在星系坐标里的位置 = 当前星球轨道位置 + 船体本地坐标 */
function shipSystemPos() { return env.p; }
function distanceTo(key) {
  if (isWormholeTarget(key)) return wormholeDist(key);
  const t = targetOrbit(key); const s = shipSystemPos();
  return Math.hypot(t[0] - s[0], t[1] - s[1], t[2] - s[2]);
}
/** 到达距离：目标半径的 1.5 倍 + 80 km（停在"看得见、不撞上"的位置） */
function arrivalDistance(key) {
  if (isNebulaTarget(key)) return NEBULA_ARRIVE_RADIUS_M;
  if (isVgerTarget(key)) return VGER_ARRIVE_RADIUS_M;
  if (isWormholeTarget(key)) return WORMHOLE_ARRIVE_M;
  return (PROFILES[key]?.radius_m ?? R_PLANET) * 1.5 + 80e3;
}
function fmtDist(m) {
  if (m >= 1e9) return (m / 1e9).toFixed(3) + ' Gm';
  if (m >= 1e6) return (m / 1e6).toFixed(1) + ' Mm';
  if (m >= 1e3) return (m / 1e3).toFixed(0) + ' km';
  return m.toFixed(0) + ' m';
}

/** 导航剩余时间（真实秒）：按当前曲速 + 时间倍率折算；不在曲速中返回 null */
function navEtaRealSeconds() {
  if (!nav.target || nav.state === 'arrived') return env.warpActive ? 0 : null;
  const remain = Math.max(0, distanceTo(nav.target) - arrivalDistance(nav.target));
  if (remain <= 0) return env.warpActive ? 0 : null;
  if (!env.warpActive) return null;
  const ws = Math.max(1, Math.min(warpSpeed(env.warpFactor), env.warpSpeedLimit));
  return remain / ws / Math.max(1, effectiveTimeScale());
}

function fmtDuration(sec) {
  if (!(sec >= 0) || !Number.isFinite(sec)) return '—';
  if (sec < 1) return L('<1 秒', '<1 s');
  if (sec < 60) return L(`${sec.toFixed(1)} 秒`, `${sec.toFixed(1)} s`);
  if (sec < 3600) return L(`${Math.floor(sec / 60)} 分 ${Math.round(sec % 60)} 秒`, `${Math.floor(sec / 60)}m ${Math.round(sec % 60)}s`);
  if (sec < 86400) return L(`${Math.floor(sec / 3600)} 小时 ${Math.round((sec % 3600) / 60)} 分`, `${Math.floor(sec / 3600)}h ${Math.round((sec % 3600) / 60)}m`);
  return L(`${(sec / 86400).toFixed(1)} 天`, `${(sec / 86400).toFixed(1)} d`);
}

function buildStarMap() { drawStarMap(); }

/** 玩家飞船的日心坐标（env.p 以地球为原点） */
function playerHelioPos() {
  return [
    env.p[0] + EARTH_HELIO_POS_m[0],
    env.p[1] + EARTH_HELIO_POS_m[1],
    env.p[2] + EARTH_HELIO_POS_m[2],
  ];
}

/** 玩家飞船在日心坐标里的屏幕位置（连线必须锚在这里，不能用屏幕中心） */
function smShipScreenPos() {
  return smProj(playerHelioPos());
}

/** 星图总入口：银河系 / 星系 / 星球轨道三级；太阳系仍用原来的黄道面视图 */
function drawStarMap() {
  const ctx = smCanvas.getContext('2d');
  const W = smCanvas.width, H = smCanvas.height;

  ctx.clearRect(0, 0, W, H);

  // ---- 一级：银河系（注册表里的星系相对位置）
  if (smLevel === 'galaxy') {
    galaxyMap.selectedKey = nav.target;   // 当前曲速导航目标（恒星）在星图上高亮
    smHits = galaxyMap.drawGalaxy(ctx, W, H);
    drawGalaxyHeader(ctx, W, H);
    return;
  }
  // ---- 星系 / 星球轨道：太阳系与六星系共用同一套画法（真实轨道 + 拖动缩放 + 舰船轨道）
  // 背景星点（固定伪随机，避免闪烁）
  let seed = 12345;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (let i = 0; i < 220; i++) {
    const x = rnd() * W, y = rnd() * H, a = 0.10 + rnd() * 0.5;
    ctx.fillStyle = `rgba(200,220,255,${a.toFixed(2)})`;
    ctx.fillRect(x, y, 1.3, 1.3);
  }

  const [shipX, shipY] = smShipScreenPos();
  smHits = [];

  if (smLevel === 'planet' && smFocus) drawFocusView(ctx, W, H, shipX, shipY);
  else drawSystemView(ctx, W, H, shipX, shipY);

  // 玩家飞船（世界坐标以地球为原点 → 换到日心坐标显示）
  if (shipX > -30 && shipX < W + 30 && shipY > -30 && shipY < H + 30) {
    const fwd = [controller.forward.x, controller.forward.z];
    const ang = Math.atan2(-fwd[1], fwd[0]);
    ctx.save();
    ctx.translate(shipX, shipY);
    ctx.rotate(ang);
    ctx.fillStyle = '#ffb86b';
    ctx.beginPath();
    ctx.moveTo(9, 0); ctx.lineTo(-6, 5); ctx.lineTo(-6, -5); ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  drawSmScaleBar(ctx, W, H);
  ctx.fillStyle = 'rgba(120,170,220,0.4)';
  ctx.font = '11px ui-monospace, Menlo, monospace';
  const sysName = smSystemId === 'sol' ? L('太阳系', 'Solar System') : (galaxyMap.system(smSystemId)?.name ?? '');
  ctx.fillText(smLevel === 'planet' && smFocus
    ? L(`${PROFILES[smFocus]?.name ?? ''} · 轨道视图 · 点击舰船选择`, `${PROFILES[smFocus]?.name ?? ''} · Orbit view · click a ship to select`)
    : L(`${sysName} · 俯视轨道面 · 拖动平移 / 滚轮缩放`, `${sysName} · Ecliptic top view · drag to pan / scroll to zoom`), 14, 16);
}

/** 六星系视图的标题 / 返回提示（太阳系仍用原有文字） */
function drawGalaxyHeader(ctx, W, H) {
  ctx.save();
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.font = '11px ui-monospace, Menlo, monospace';
  ctx.fillStyle = 'rgba(120,170,220,0.5)';
  const title = L(`银河系 · ${galaxyMap.systems().length + 1} 个星系 · 点击恒星设为曲速导航目标`,
    `Milky Way · ${galaxyMap.systems().length + 1} systems · click a star to set warp nav target`);
  const hint = L('双击星系进入行星视图 · 选中后按 Z 曲速前往',
    'Double-click a system to enter · selected star: press Z to warp');
  ctx.fillText(title, 14, 17);
  ctx.textAlign = 'right';
  ctx.fillStyle = 'rgba(120,170,220,0.34)';
  ctx.fillText(hint, W - 14, H - 9);
  ctx.restore();
}

/** 星系视图：太阳与各行星轨道（点击星球 = 聚焦，不直接设为目标） */
function drawSystemView(ctx, W, H, shipX, shipY) {
  const cx = W / 2, cy = H / 2;
  const s = smFitScale();
  // 太阳系与六星系共用同一套画法：以本星系主星为圆心，真实轨道半径
  const frame = smSystemFrame();
  const inSystem = (bk) => smSystemId === 'sol'
    ? !(bk ?? '').startsWith('gx:')
    : (bk ?? '').startsWith(`gx:${smSystemId}:`);
  // 归在星球名下的舰船（轨道舰 / 星球旁单位）：星系视图里折叠到星球名下（只显示星球徽标计数），
  // 不单独画可点击标记；点星球进入该星球的轨道视图后才能看到并选择它们。
  // 深空 / 巡逻舰不属于任何星球，仍可在星系视图直接点选。
  const planetBound = new Set();
  for (const k of frame.keys) {
    if (k === frame.starKey) continue;
    for (const { s } of shipsAround(k)) planetBound.add(s);
  }

  // 各星球附近的舰船数量（用于低倍率下的「友 / 敌」徽标）：与下方折叠归属使用同一套 shipsAround 判定
  const shipCount = new Map();
  for (const k of frame.keys) {
    if (k === frame.starKey) continue;
    const c = { f: 0, e: 0 };
    for (const { s: sh } of shipsAround(k)) {
      if (sh.def?.role === 'enemy') c.e++; else c.f++;
    }
    if (c.f || c.e) shipCount.set(k, c);
  }

  // 轨道圈（以本星系主星为圆心，用日心坐标绘制）
  const [sunX, sunY] = smProj(frame.center);
  for (const k of frame.keys) {
    const p = PROFILES[k];
    const pos = p.solar?.helioPos_m ?? gameToHelio(p.orbitPos_m);
    if (!pos) continue;
    const r = Math.hypot(pos[0] - frame.center[0], pos[2] - frame.center[2]);
    if (r < 1e7) continue;
    const rr = r * s;
    if (rr < 5 || rr > Math.max(W, H) * 3) continue;
    ctx.setLineDash(k === nav.target ? [] : [3, 6]);
    ctx.lineWidth = 1;
    ctx.strokeStyle = k === nav.target ? 'rgba(255,184,107,0.55)'
      : k === PLANET_KEY ? 'rgba(120,200,255,0.30)' : 'rgba(90,140,195,0.16)';
    ctx.beginPath(); ctx.arc(sunX, sunY, rr, 0, Math.PI * 2); ctx.stroke();
  }
  ctx.setLineDash([]);

  // 主星
  const star = PROFILES[frame.starKey];
  const sc = (star?.mapColor ?? [1, 0.85, 0.5]).map((v) => Math.round(v * 255)).join(',');
  const sg = ctx.createRadialGradient(sunX, sunY, 0, sunX, sunY, 18);
  sg.addColorStop(0, `rgba(${sc},0.95)`);
  sg.addColorStop(1, `rgba(${sc},0)`);
  ctx.fillStyle = sg;
  ctx.beginPath(); ctx.arc(sunX, sunY, 18, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = `rgb(${sc})`;
  ctx.beginPath(); ctx.arc(sunX, sunY, 4.5, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = 'rgba(255,225,160,0.9)';
  ctx.font = '14px ui-sans-serif, -apple-system, "PingFang SC", sans-serif';
  ctx.fillText(star?.name ?? L('恒星', 'Star'), sunX + 10, sunY - 8);
  smHits.push({ kind: 'body', key: frame.starKey, x: sunX, y: sunY, r: 12 });

  // 天体
  for (const k of frame.keys) {
    const p = PROFILES[k];
    const pos = p.solar?.helioPos_m ?? gameToHelio(p.orbitPos_m);
    if (!pos) continue;
    const [x, y] = smProj(pos);
    if (x < -50 || x > W + 50 || y < -30 || y > H + 30) continue;
    const isActive = k === PLANET_KEY;
    const isTarget = k === nav.target;
    const col = p.mapColor ?? [0.6, 0.6, 0.6];
    const rgb = col.map((v) => Math.round(Math.max(0, Math.min(1, v)) * 255));
    const rr = Math.max(3.5, Math.min(12, 3 + Math.log10((p.radius_m ?? 1e6) / 1000) * 1.7));

    if (isTarget) {
      ctx.strokeStyle = '#ffb86b';
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(x, y, rr + 6, 0, Math.PI * 2); ctx.stroke();
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = 'rgba(255,184,107,0.4)';
      ctx.beginPath(); ctx.moveTo(shipX, shipY); ctx.lineTo(x, y); ctx.stroke();
      ctx.setLineDash([]);
    }

    ctx.beginPath();
    ctx.arc(x, y, rr, 0, Math.PI * 2);
    ctx.fillStyle = `rgb(${rgb.join(',')})`;
    ctx.fill();
    ctx.strokeStyle = isActive ? 'rgba(140,220,255,0.9)' : 'rgba(0,0,0,0.5)';
    ctx.lineWidth = isActive ? 2 : 1;
    ctx.stroke();

    // 矮行星标签更淡，避免内圈拥挤；系统视图很小时只保留地球/有舰队的星球标签
    const hasShips = shipCount.has(k);
    const showLabel = smView.zoom > 1.8 || isActive || k === 'earth' || hasShips;
    if (showLabel) {
      const isDwarf = p.type === 'dwarf' || p.solar?.type === 'dwarf';
      ctx.fillStyle = isActive ? '#bfe4ff' : (isDwarf ? 'rgba(200,215,235,0.6)' : '#dfe9ff');
      ctx.font = '13px ui-sans-serif, -apple-system, "PingFang SC", sans-serif';
      ctx.fillText(p.name.split(' ')[0], x + rr + 6, y + 5);
    }
    const cnt = shipCount.get(k);
    if (cnt) {
      ctx.font = '10px ui-monospace, Menlo, monospace';
      const txtF = `●${cnt.f}`;
      const txtE = `●${cnt.e}`;
      const w = ctx.measureText(txtF).width + (cnt.e ? ctx.measureText(txtE).width + 7 : 0);
      const bx = x + rr + 6, by = y + 12;
      ctx.fillStyle = 'rgba(4, 10, 20, 0.82)';
      ctx.fillRect(bx - 3, by, w + 6, 14);
      let ox = bx;
      ctx.fillStyle = SHIP_FRIENDLY_COLOR;
      ctx.fillText(txtF, ox, by + 11);
      ox += ctx.measureText(txtF).width + 7;
      if (cnt.e) {
        ctx.fillStyle = SHIP_ENEMY_COLOR;
        ctx.fillText(txtE, ox, by + 11);
      }
    }

    if (isActive) {
      ctx.strokeStyle = 'rgba(140,220,255,0.9)';
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(x, y, rr + 4, 0, Math.PI * 2); ctx.stroke();
    }
    smHits.push({ kind: 'body', key: k, x, y, r: rr + 8 });
  }

  // 巴久兰虫洞（Bajor / Idran 星系视图）：洞口离母星仅 1.2 万 km，星系比例尺下与行星重叠，
  // 像 V'Ger 一样按屏幕像素让开 + 引线指回真实位置；点击设为曲速导航目标（自动停在 100 km 内）
  if (wormholeSystem?.ready && (smSystemId === 'bajor' || smSystemId === 'idran')) {
    const site = wormholeSystem.sites.find((st) => st.key === smSystemId);
    if (site) {
      const whKey = `wormhole:${site.key}`;
      const [rawX, rawY] = smProj(gameToHelio(wormholeTargetPos(whKey)));
      const [ax, ay] = smProj(gameToHelio(site.anchor.center));
      let nx = rawX, ny = rawY, pushed = false;
      if (Math.hypot(rawX - ax, rawY - ay) < 40) {
        let dx = rawX - ax, dy = rawY - ay;
        if (Math.hypot(dx, dy) < 1e-2) { dx = 0.85; dy = -0.55; }
        const dl = Math.hypot(dx, dy) || 1;
        nx = ax + (dx / dl) * 48; ny = ay + (dy / dl) * 48;
        pushed = true;
      }
      if (nx > -80 && nx < W + 80 && ny > -60 && ny < H + 60) {
        const isTarget = nav.target === whKey;
        if (pushed) {
          ctx.save();
          ctx.strokeStyle = isTarget ? 'rgba(255,184,107,0.6)' : 'rgba(150,190,255,0.4)';
          ctx.lineWidth = 1;
          ctx.setLineDash([2, 3]);
          ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(nx, ny); ctx.stroke();
          ctx.setLineDash([]);
          ctx.fillStyle = 'rgba(170,205,255,0.9)';
          ctx.beginPath(); ctx.arc(ax, ay, 2, 0, Math.PI * 2); ctx.fill();
          ctx.restore();
        }
        ctx.save();
        ctx.translate(nx, ny);
        const ng = ctx.createRadialGradient(0, 0, 0, 0, 0, 13);
        ng.addColorStop(0, 'rgba(225,242,255,0.95)');
        ng.addColorStop(0.4, 'rgba(120,170,255,0.7)');
        ng.addColorStop(0.75, 'rgba(70,110,220,0.32)');
        ng.addColorStop(1, 'rgba(70,110,220,0)');
        ctx.fillStyle = ng;
        ctx.beginPath(); ctx.arc(0, 0, 13, 0, Math.PI * 2); ctx.fill();
        // 斜椭圆盘面：虫洞口的标志性形状
        ctx.strokeStyle = isTarget ? '#ffb86b' : 'rgba(160,200,255,0.9)';
        ctx.lineWidth = isTarget ? 2 : 1.3;
        ctx.beginPath(); ctx.ellipse(0, 0, 11, 6.5, -0.5, 0, Math.PI * 2); ctx.stroke();
        if (isTarget) {
          ctx.strokeStyle = 'rgba(255,184,107,0.4)';
          ctx.setLineDash([4, 4]);
          ctx.beginPath(); ctx.moveTo(shipX - nx, shipY - ny); ctx.lineTo(0, 0); ctx.stroke();
          ctx.setLineDash([]);
        }
        ctx.restore();
        const label = `${site.label} · ${fmtDist(distanceTo(whKey))}`;
        ctx.save();
        ctx.textAlign = 'center';
        ctx.fillStyle = isTarget ? '#ffd9a8' : '#cfe0ff';
        ctx.font = '12px ui-sans-serif, -apple-system, "PingFang SC", sans-serif';
        ctx.fillText(label, nx, ny - 18);
        ctx.restore();
        smHits.push({ kind: 'wormhole', key: whKey, x: nx, y: ny, r: 18 });
      }
    }
  }

  // 体积星云（太阳系视图，位于地球夜侧近地空间）：点击选中后按 Z 曲速导航，自动减速停在云边
  if (smSystemId === 'sol') {
    const [tx, ty] = smProj(gameToHelio(nebulaTargetPos()));
    const [sunX, sunY] = smProj([0, 0, 0]);
    // 低倍率时内行星全挤在太阳附近：把星云图标朝远离太阳的方向让开，用细引线指回真实位置
    let dx = tx - sunX, dy = ty - sunY;
    const dl = Math.hypot(dx, dy) || 1;
    dx /= dl; dy /= dl;
    const push = Math.max(0, 52 - dl);
    const nx = tx + dx * push, ny = ty + dy * push;
    if (nx > -100 && nx < W + 100 && ny > -70 && ny < H + 70) {
      const rpx = Math.max(8, Math.min(52, NEBULA_HALF_WIDTH_M * s * 1.15));
      const rx = Math.max(rpx * 1.6, Math.min(92, NEBULA_HALF_LENGTH_M * s));
      const isTarget = isNebulaTarget(nav.target);
      if (push > 1) {
        ctx.save();
        ctx.strokeStyle = isTarget ? 'rgba(255,184,107,0.6)' : 'rgba(150,180,255,0.35)';
        ctx.lineWidth = 1;
        ctx.setLineDash([2, 3]);
        ctx.beginPath(); ctx.moveTo(tx, ty); ctx.lineTo(nx - dx * rpx, ny - dy * rpx); ctx.stroke();
        ctx.setLineDash([]);
        ctx.restore();
      }
      ctx.save();
      ctx.translate(nx, ny);
      const ng = ctx.createRadialGradient(0, 0, 0, 0, 0, Math.max(rx, rpx));
      ng.addColorStop(0, 'rgba(120,160,255,0.72)');
      ng.addColorStop(0.45, 'rgba(140,110,235,0.44)');
      ng.addColorStop(0.8, 'rgba(70,190,200,0.22)');
      ng.addColorStop(1, 'rgba(70,190,200,0)');
      ctx.fillStyle = ng;
      ctx.beginPath(); ctx.ellipse(0, 0, rx, rpx, 0, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = isTarget ? '#ffb86b' : 'rgba(160,190,255,0.65)';
      ctx.lineWidth = isTarget ? 2 : 1;
      ctx.setLineDash(isTarget ? [] : [3, 3]);
      ctx.beginPath(); ctx.ellipse(0, 0, rx, rpx, 0, 0, Math.PI * 2); ctx.stroke();
      ctx.setLineDash([]);
      if (isTarget) {
        ctx.strokeStyle = 'rgba(255,184,107,0.4)';
        ctx.setLineDash([4, 4]);
        ctx.beginPath(); ctx.moveTo(shipX - nx, shipY - ny); ctx.lineTo(0, 0); ctx.stroke();
        ctx.setLineDash([]);
      }
      ctx.restore();
      if (push > 1) {
        ctx.save();
        ctx.fillStyle = 'rgba(160,190,255,0.75)';
        ctx.beginPath(); ctx.arc(tx, ty, 2, 0, Math.PI * 2); ctx.fill();
        ctx.restore();
      }
      const nm = L(NEBULA_LABEL, 'Nebula');
      const label = `${nm} · ${(distanceTo(NEBULA_TARGET_KEY) / AU_m).toFixed(1)} AU`;
      ctx.save();
      ctx.textAlign = 'center';
      ctx.fillStyle = isTarget ? '#ffd9a8' : '#cfe0ff';
      ctx.font = '12px ui-sans-serif, -apple-system, "PingFang SC", sans-serif';
      ctx.fillText(label, nx, ny - rpx - 5);
      ctx.restore();
      smHits.push({ kind: 'nebula', x: nx, y: ny, rx: rx + 8, ry: rpx + 8 });
    }
  }

  // V'Ger 星云（太阳系视图，地月外侧近地空间）：真实投影紧贴地球，按屏幕像素让开并用引线指回地球旁（仅世界一）
  if (smSystemId === 'sol' && vgerWorldEnabled()) {
    const [rawX, rawY] = smProj(gameToHelio(vgerTargetPos()));
    const [ex, ey] = smProj(gameToHelio(PROFILES.earth?.orbitPos_m ?? [0, 0, 0]));
    const [sunX, sunY] = smProj([0, 0, 0]);
    let nx = rawX, ny = rawY;
    let ax = rawX, ay = rawY;
    let pushed = false;
    const sep = Math.hypot(rawX - ex, rawY - ey);
    if (sep < 44) {
      let dx = rawX - ex, dy = rawY - ey;
      if (Math.hypot(dx, dy) < 1e-2) { dx = ex - sunX; dy = ey - sunY; }
      if (Math.hypot(dx, dy) < 1e-2) { dx = 0.7; dy = 0.7; }
      const dl = Math.hypot(dx, dy) || 1;
      dx /= dl; dy /= dl;
      nx = ex + dx * 50; ny = ey + dy * 50;
      ax = ex; ay = ey;
      pushed = true;
    }
    if (nx > -100 && nx < W + 100 && ny > -70 && ny < H + 70) {
      const rpx = Math.max(10, Math.min(48, VGER_HALF_WIDTH_M * s * 1.15));
      const rx = Math.max(22, rpx * 1.8, Math.min(86, VGER_HALF_LENGTH_M * s));
      const isTarget = isVgerTarget(nav.target);
      if (pushed) {
        ctx.save();
        ctx.strokeStyle = isTarget ? 'rgba(255,184,107,0.6)' : 'rgba(120,220,235,0.45)';
        ctx.lineWidth = 1;
        ctx.setLineDash([2, 3]);
        ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(nx, ny); ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = 'rgba(150,225,240,0.9)';
        ctx.beginPath(); ctx.arc(ax, ay, 2, 0, Math.PI * 2); ctx.fill();
        ctx.restore();
      }
      ctx.save();
      ctx.translate(nx, ny);
      const ng = ctx.createRadialGradient(0, 0, 0, 0, 0, Math.max(rx, rpx));
      ng.addColorStop(0, 'rgba(150,235,255,0.8)');
      ng.addColorStop(0.42, 'rgba(70,150,255,0.5)');
      ng.addColorStop(0.78, 'rgba(50,215,140,0.26)');
      ng.addColorStop(1, 'rgba(50,215,140,0)');
      ctx.fillStyle = ng;
      ctx.beginPath(); ctx.ellipse(0, 0, rx, rpx, 0, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = isTarget ? '#ffb86b' : 'rgba(150,225,255,0.7)';
      ctx.lineWidth = isTarget ? 2 : 1;
      ctx.setLineDash(isTarget ? [] : [3, 3]);
      ctx.beginPath(); ctx.ellipse(0, 0, rx, rpx, 0, 0, Math.PI * 2); ctx.stroke();
      ctx.setLineDash([]);
      if (isTarget) {
        ctx.strokeStyle = 'rgba(255,184,107,0.4)';
        ctx.setLineDash([4, 4]);
        ctx.beginPath(); ctx.moveTo(shipX - nx, shipY - ny); ctx.lineTo(0, 0); ctx.stroke();
        ctx.setLineDash([]);
      }
      ctx.restore();
      const nm = L(VGER_LABEL, "V'Ger Nebula");
      const label = `${nm} · ${fmtDist(distanceTo(VGER_TARGET_KEY))}`;
      ctx.save();
      ctx.textAlign = 'center';
      ctx.fillStyle = isTarget ? '#ffd9a8' : '#cfe0ff';
      ctx.font = '12px ui-sans-serif, -apple-system, "PingFang SC", sans-serif';
      ctx.fillText(label, nx, ny - rpx - 5);
      ctx.restore();
      smHits.push({ kind: 'vger', x: nx, y: ny, rx: rx + 8, ry: rpx + 8 });
    }
  }

  // 全域舰船：太阳系内所有舰船都显示为标记点（友绿 / 敌红）；
  // 巡逻舰显示航线与移动标记，放大后显示名称标注。
  const labelRects = [];
  for (let i = 0; i < aiShips.length; i++) {
    const sh = aiShips[i];
    if (!inSystem(sh.bodyKey)) continue;
    const col = shipRoleColor(sh);

    if (sh.patrol?.pts?.length >= 2) {
      ctx.setLineDash([4, 6]);
      ctx.strokeStyle = sh.def.role === 'enemy' ? 'rgba(255,107,107,0.22)' : 'rgba(95,224,138,0.20)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let k = 0; k < sh.patrol.pts.length; k++) {
        const [px, py] = smProj(gameToHelio(sh.patrol.pts[k]));
        if (k === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      }
      ctx.stroke();
      ctx.setLineDash([]);
    }

    if (planetBound.has(sh)) continue;
    const [x, y] = smProj(gameToHelio(sh.pos));
    if (x < -40 || x > W + 40 || y < -30 || y > H + 30) continue;
    const on = i === smShipSel;
    if (on) {
      ctx.strokeStyle = col;
      ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.arc(x, y, 9, 0, Math.PI * 2); ctx.stroke();
    }
    // 集结选中：橙色虚线圈
    if (fleetAI?.isSelected(sh.id)) {
      ctx.strokeStyle = '#ffb86b';
      ctx.lineWidth = 1.2;
      ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.arc(x, y, 13, 0, Math.PI * 2); ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.beginPath();
    ctx.arc(x, y, on ? 5.5 : 4.2, 0, Math.PI * 2);
    ctx.fillStyle = col;
    ctx.fill();
    ctx.strokeStyle = 'rgba(0,0,0,0.75)';
    ctx.lineWidth = 1;
    ctx.stroke();
    // 巡逻舰加一段朝向短线，读起来像“正在移动”
    if (sh.patrol) {
      const sp = Math.hypot(sh.vel[0], sh.vel[2]) || 1;
      ctx.strokeStyle = col;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + (sh.vel[0] / sp) * 10, y - (sh.vel[2] / sp) * 10);
      ctx.stroke();
    }
    smHits.push({ kind: 'ship', idx: i, x, y, r: 10 });

    if (on || smView.zoom > 6) {
      ctx.font = '11px ui-monospace, Menlo, monospace';
      const label = sh.short;
      const w = ctx.measureText(label).width;
      const lx = x + 8, ly = y - 7;
      const hit = labelRects.some((r) => lx < r.x + r.w && lx + w > r.x && ly - 10 < r.y + r.h && ly > r.y);
      if (on || !hit) {
        labelRects.push({ x: lx - 2, y: ly - 11, w: w + 4, h: 14 });
        ctx.fillStyle = col;
        ctx.fillText(label, lx, ly);
      }
    }
  }
}

/** 聚焦视图：星球移到中央并放大，显示轨道图 + 轨道上的所有舰船 */
function drawFocusView(ctx, W, H, shipX, shipY) {
  const p = PROFILES[smFocus];
  const pos = p?.solar?.helioPos_m ?? (p?.orbitPos_m ? gameToHelio(p.orbitPos_m) : null);
  if (!p || !pos) return;
  const s = smFitScale();
  const [px, py] = smProj(pos);
  const ships = shipsAround(smFocus);
  const roots = ships.filter(({ s }) => !dockParentOf(s));   // 只画母舰/空间站，对接子舰折叠
  const pr_m = p.radius_m ?? 6e6;
  const focusCenter = bodyGamePos(smFocus);
  let outerR = pr_m;
  for (const { s: sh } of roots) {
    if (sh.orbitLike && sh.R) {
      outerR = Math.max(outerR, sh.R);
    } else {
      outerR = Math.max(outerR, Math.hypot(
        sh.pos[0] - focusCenter[0], sh.pos[1] - focusCenter[1], sh.pos[2] - focusCenter[2]));
    }
  }
  // 真实轨道只比球面高一两千公里（贴着脸），星图上示意图放大到球面的 2.55 倍，便于分辨
  const kR = Math.max(1, (2.55 * pr_m) / outerR);
  const detR = Math.min(detectionRadiusM(smFocus), outerR * 1.05);

  // 区域检测圈：以星球为中心，大范围检测附近舰船/物体
  ctx.setLineDash([2, 7]);
  ctx.strokeStyle = 'rgba(95,224,138,0.22)';
  ctx.lineWidth = 1;
  ctx.beginPath(); ctx.arc(px, py, Math.max(10, pr_m * s * 1.2, detR * kR * s), 0, Math.PI * 2); ctx.stroke();
  ctx.setLineDash([]);

  // 轨道图（舰船/空间站的绕行轨道，俯视投影）；巡逻/深空单位只画当前位置
  for (const { s: sh } of roots) {
    if (!sh.orbitLike || !sh.e1 || !sh.e2 || !sh.R) continue;
    ctx.setLineDash([3, 5]);
    ctx.strokeStyle = 'rgba(120,180,240,0.35)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    const N = 140;
    const cg = gameToHelio(sh.center);
    for (let i = 0; i <= N; i++) {
      const th = (i / N) * Math.PI * 2;
      const c = Math.cos(th), sn = Math.sin(th);
      const hx = cg[0] + (sh.e1[0] * c + sh.e2[0] * sn) * sh.R * kR;
      const hz = cg[2] + (sh.e1[2] * c + sh.e2[2] * sn) * sh.R * kR;
      const [ox, oy] = smProj([hx, 0, hz]);
      if (i === 0) ctx.moveTo(ox, oy); else ctx.lineTo(ox, oy);
    }
    ctx.stroke();
  }
  ctx.setLineDash([]);

  // 玩家 → 聚焦星球连线（锚在玩家三角的实际位置）
  ctx.setLineDash([4, 4]);
  ctx.strokeStyle = 'rgba(255,184,107,0.45)';
  ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(shipX, shipY); ctx.lineTo(px, py); ctx.stroke();
  ctx.setLineDash([]);

  // 行星本体（按真实半径放大绘制）
  const pr = Math.max(10, (p.radius_m ?? 6e6) * s);
  const col = (p.mapColor ?? [0.6, 0.6, 0.6]).map((v) => Math.round(Math.max(0, Math.min(1, v)) * 255));
  const g = ctx.createRadialGradient(px - pr * 0.35, py - pr * 0.35, pr * 0.1, px, py, pr);
  g.addColorStop(0, `rgb(${col.join(',')})`);
  g.addColorStop(1, `rgb(${col.map((v) => Math.round(v * 0.35)).join(',')})`);
  ctx.beginPath(); ctx.arc(px, py, pr, 0, Math.PI * 2);
  ctx.fillStyle = g; ctx.fill();
  ctx.strokeStyle = 'rgba(140,220,255,0.7)';
  ctx.lineWidth = 1.5;
  ctx.stroke();

  if (smFocus === nav.target) {
    ctx.setLineDash([5, 5]);
    ctx.strokeStyle = '#ffb86b';
    ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(px, py, pr + 9, 0, Math.PI * 2); ctx.stroke();
    ctx.setLineDash([]);
  }

  ctx.fillStyle = '#dfe9ff';
  ctx.font = '14px ui-sans-serif, -apple-system, "PingFang SC", sans-serif';
  ctx.fillText(p.name.split(' ')[0], px + pr + 12, py + 5);
  ctx.fillStyle = 'rgba(140,170,200,0.75)';
  ctx.font = '11px ui-monospace, Menlo, monospace';
  ctx.fillText(L(`区域识别 ${roots.length} 艘 · 友绿 / 敌红`, `Local contacts ${roots.length} · friendly green / hostile red`), px + pr + 12, py + 21);

  // 区域检测：轨道上的舰船 + 附近巡逻/深空单位；对接子舰收在母舰名下，展开时才列出
  for (const { s: sh, i } of roots) {
    let relX = sh.pos[0] - focusCenter[0];
    let relZ = sh.pos[2] - focusCenter[2];
    const rr = Math.hypot(relX, relZ);
    const maxRel = Math.max(pr_m * 2.35, 1);
    if (rr > maxRel) {
      relX *= maxRel / rr;
      relZ *= maxRel / rr;
    }
    const [x, y] = smProj([
      pos[0] + relX * kR,
      pos[1],
      pos[2] + relZ * kR,
    ]);
    const on = i === smShipSel;
    const roleCol = shipRoleColor(sh);
    if (on) {
      ctx.strokeStyle = roleCol;
      ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.arc(x, y, 10, 0, Math.PI * 2); ctx.stroke();
    }
    ctx.beginPath(); ctx.arc(x, y, on ? 5 : 4, 0, Math.PI * 2);
    ctx.fillStyle = roleCol;
    ctx.fill();
    ctx.fillStyle = roleCol;
    ctx.font = '11px ui-monospace, Menlo, monospace';
    const kids = dockDescendants(sh.id);
    const expanded = kids.length > 0 && smDockExpanded === sh.id;
    const label = sh.short + (kids.length ? (expanded ? ' ▾' : ' ▸') : '');
    ctx.fillText(label, x + 9, y + 4);
    smHits.push({ kind: 'ship', idx: i, x, y, r: 11 });
    const lw = ctx.measureText(label).width;
    smHits.push({
      kind: 'ship', idx: i, x: x + 9 + lw / 2, y: y - 4,
      rx: lw / 2 + 5, ry: 11, label: true,
    });

    if (expanded) {
      let ty = y + 19;
      for (const { s: ch, i: ci, depth } of kids) {
        const lx = x + 13 + depth * 10;
        ctx.strokeStyle = 'rgba(140,200,255,0.25)';
        ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(x + 5, y + 6); ctx.lineTo(lx - 4, ty - 3); ctx.stroke();
        const con = ci === smShipSel;
        ctx.beginPath(); ctx.arc(lx, ty - 3, 2, 0, Math.PI * 2);
        ctx.fillStyle = con ? '#ffb86b' : shipRoleColor(ch);
        ctx.fill();
        ctx.font = '10px ui-monospace, Menlo, monospace';
        ctx.fillStyle = con ? '#ffd9a8' : shipRoleColor(ch);
        ctx.fillText(ch.short, lx + 6, ty);
        const cw = ctx.measureText(ch.short).width;
        smHits.push({ kind: 'ship', idx: ci, x: lx + 8, y: ty - 3, r: 12 });
        smHits.push({
          kind: 'ship', idx: ci, x: lx + 6 + cw / 2, y: ty - 4,
          rx: cw / 2 + 5, ry: 10, label: true,
        });
        ty += 15;
      }
    }
  }
}

function drawSmScaleBar(ctx, W, H) {
  const s = smFitScale();
  let len_m, label;
  if (smFocus) {
    const cands = [1e3, 5e3, 1e4, 5e4, 1e5, 5e5, 1e6, 5e6, 1e7, 5e7, 1e8];
    len_m = cands[cands.length - 1];
    for (const c of cands) { if (c * s >= 60) { len_m = c; break; } }
    label = fmtDist(len_m);
  } else {
    const cands = [0.01, 0.05, 0.1, 0.5, 1, 5, 10, 50];
    let auLen = cands[cands.length - 1];
    for (const a of cands) { if (a * AU_m * s >= 60) { auLen = a; break; } }
    len_m = auLen * AU_m;
    label = `${auLen} AU`;
  }
  const pxLen = Math.min(len_m * s, W * 0.45);
  ctx.strokeStyle = 'rgba(140,180,220,0.7)';
  ctx.lineWidth = 1.5;
  ctx.beginPath(); ctx.moveTo(14, H - 16); ctx.lineTo(14 + pxLen, H - 16); ctx.stroke();
  ctx.fillStyle = 'rgba(150,185,220,0.85)';
  ctx.font = '11px ui-monospace, Menlo, monospace';
  ctx.fillText(label, 16, H - 22);
}

/** 命中测试：标记点优先，文字标签其次（点名字也能选中/展开）；舰船标记优先于天体命中圈 */
function smHitTest(x, y) {
  let labelHit = null;
  let shipHit = null;
  let nebulaHit = null;
  let vgerHit = null;
  let wormholeHit = null;
  let bodyHit = null;
  for (const h of smHits) {
    const inside = h.rx != null
      ? Math.abs(x - h.x) <= h.rx && Math.abs(y - h.y) <= h.ry
      : Math.hypot(x - h.x, y - h.y) <= h.r;
    if (!inside) continue;
    if (h.label) { if (!labelHit) labelHit = h; continue; }
    // 星系视图缩小时内行星舰船标记会和太阳/行星命中圈重叠：点到舰船标记应优先选中舰船
    if (h.kind === 'ship') { if (!shipHit) shipHit = h; continue; }
    if (h.kind === 'nebula') { if (!nebulaHit) nebulaHit = h; continue; }
    if (h.kind === 'vger') { if (!vgerHit) vgerHit = h; continue; }
    if (h.kind === 'wormhole') { if (!wormholeHit) wormholeHit = h; continue; }
    if (!bodyHit) bodyHit = h;
  }
  return shipHit ?? bodyHit ?? wormholeHit ?? vgerHit ?? nebulaHit ?? labelHit;
}

/** 恒星 profile key：太阳系 = sun，其他星系 = gx:<id>:star */
function starKeyOfSystem(sysId) {
  return sysId === 'sol' ? 'sun' : `gx:${sysId}:star`;
}
/** 恒星目标判定（星图里可选 + 可曲速导航） */
function isStarTarget(key) {
  return key === 'sun' || /^gx:[^:]+:star$/.test(String(key ?? ''));
}
/** 星图点击星系/恒星：设为曲速导航目标（按 Z 立即曲速前往） */
function selectStarTarget(key) {
  if (!PROFILES[key]) return;
  selectTarget(key);
  const nm = PROFILES[key]?.name ?? key;
  flashBanner(L(`曲速导航 · ${nm} · 按 Z 开始曲速`, `Warp nav · ${nm} · press Z to warp`));
  drawStarMap();
  updateStarStatus();
}

function onStarMapClick(ev) {
  const rect = smCanvas.getBoundingClientRect();
  const x = (ev.clientX - rect.left) * (smCanvas.width / rect.width);
  const y = (ev.clientY - rect.top) * (smCanvas.height / rect.height);
  const h = smHitTest(x, y);
  if (h) {
    // 银河系：点星系/恒星 → 设为曲速导航目标（双击才进入星系视图）；星系里点星球 → 星球轨道
    if (h.kind === 'system') { selectStarTarget(starKeyOfSystem(h.id)); return; }
    if (h.kind === 'planet') { smGotoPlanet(smSystemId, h.id); return; }
    if (h.kind === 'nebula') {
      // 星图选中星云：自动对准 + 设为导航目标（按 Z 曲速前往，接近时自动减速停在云边）
      selectTarget(NEBULA_TARGET_KEY);
      flashBanner(L(`曲速导航 · ${NEBULA_LABEL} · 按 Z 开始曲速`, `Warp nav · ${NEBULA_LABEL} · press Z to warp`));
      return;
    }
    if (h.kind === 'vger') {
      selectTarget(VGER_TARGET_KEY);
      flashBanner(L(`曲速导航 · ${VGER_LABEL} · 按 Z 开始曲速`, `Warp nav · ${VGER_LABEL} · press Z to warp`));
      return;
    }
    if (h.kind === 'wormhole') {
      selectTarget(h.key);
      const st = wormholeSiteOf(h.key);
      flashBanner(L(`曲速导航 · ${st?.label ?? '巴久兰虫洞'} · 按 Z 开始曲速`, 'Warp nav · Bajoran wormhole · press Z to warp'));
      return;
    }
    if (h.kind === 'ship') {
      const s = aiShips[h.idx];
      // 星图「选舰」模式：点选友舰加入集结列表（不改变原有的聚焦/展开逻辑）
      if (s && fleetAI?.isSelecting()) {
        if (s.def?.role !== 'enemy') fleetAI.toggleShip(s.id);
        return;
      }
      const parent = s ? dockParentOf(s) : null;
      // 星系视图点舰船：直接单选该舰并弹出舰船操作卡（拦截 / 曲速拦截），不再跳去行星视图
      if (!smFocus) {
        smDockExpanded = null;
        smShipSel = h.idx;
        refreshSmFocusUi();
        updateStarStatus();
        drawStarMap();
        return;
      }
      if (s && !parent) {
        // 点母舰/空间站：展开/收起它名下对接的舰船
        const kids = dockDescendants(s.id);
        smDockExpanded = kids.length
          ? (smDockExpanded === s.id ? null : s.id)
          : null;
        if (!smDockExpanded) {
          const cur = aiShips[smShipSel];
          if (cur && dockRootOf(cur) === s) smShipSel = h.idx;
        }
      } else if (s) {
        smDockExpanded = dockRootOf(s)?.id ?? smDockExpanded;
      }
      smShipSel = h.idx;
      refreshSmFocusUi();
      drawStarMap();
    } else if (h.key === smSystemFrame().starKey) {
      // 恒星本尊：同样可选为曲速导航目标（飞往该主星）
      selectStarTarget(h.key);
    } else {
      focusPlanet(h.key);
    }
    return;
  }
  // 点空白处：取消舰船选择
  if (smShipSel >= 0) { smShipSel = -1; refreshSmFocusUi(); drawStarMap(); updateStarStatus(); }
}

/** 搜索匹配：太阳系天体 + 六星系 / 行星 + AI 飞船（名称 / 别名） */
function smSearchMatches(q) {
  const raw = (q ?? '').trim();
  const s = raw.toLowerCase();
  if (!s) return [];
  const out = [];
  for (const k of Object.keys(PROFILES)) {
    if (k.startsWith('gx:')) continue;   // 六星系由下面的专门条目处理，避免重复
    const p = PROFILES[k];
    if ((p.name ?? '').toLowerCase().includes(s) || k.includes(s)) {
      out.push({ kind: 'body', key: k, name: p.name });
    }
  }
  if (NEBULA_LABEL.includes(raw) || 'nebula'.includes(s) || '星云'.includes(raw) || 'kuiper'.includes(s) || '柯伊伯'.includes(raw)) {
    out.push({ kind: 'nebula', key: NEBULA_TARGET_KEY, name: L(`${NEBULA_LABEL} · 柯伊伯带`, `Volumetric Nebula · Kuiper Belt`) });
  }
  if (vgerWorldEnabled() && (VGER_LABEL.includes(raw) || "v'ger".includes(s) || 'vger'.includes(s) || '地月'.includes(raw) || 'vger'.includes(raw.toLowerCase()))) {
    out.push({ kind: 'vger', key: VGER_TARGET_KEY, name: L(`${VGER_LABEL} · 地月外侧`, `V'Ger Nebula · Beyond Earth–Moon`) });
  }
  if (wormholeSystem?.ready && ('虫洞'.includes(raw) || 'wormhole'.includes(s) || '巴久兰'.includes(raw) || 'bajoran'.includes(s))) {
    for (const st of wormholeSystem.sites) {
      out.push({
        kind: 'wormhole', key: `wormhole:${st.key}`,
        name: `${st.label} · ${st.key === 'bajor' ? L('Alpha 象限', 'Alpha Quadrant') : L('Gamma 象限', 'Gamma Quadrant')}`,
      });
    }
  }
  for (const sys of GALAXY_SYSTEMS) {
    if (sys.name.includes(raw) || sys.en.toLowerCase().includes(s) || sys.sector.includes(raw)) {
      out.push({ kind: 'galaxySystem', id: sys.id, name: sys.name, dist: sys.distance_ly });
    }
    for (const p of sys.planets) {
      if (p.name.toLowerCase().includes(s) || p.id.includes(s) || p.note.includes(raw)) {
        out.push({
          kind: 'galaxyPlanet', sys: sys.id, id: p.id,
          name: `${p.name} · ${sys.name}`, dist: sys.distance_ly, orbit: p.orbit_au,
        });
      }
    }
  }
  for (let i = 0; i < aiShips.length; i++) {
    const sh = aiShips[i];
    const hit = sh.name.toLowerCase().includes(s) || sh.short.toLowerCase().includes(s)
      || (sh.aliases ?? []).some((a) => a.toLowerCase().includes(s));
    if (hit) out.push({ kind: 'ship', idx: i, name: sh.name });
  }
  return out.slice(0, 8);
}

function searchItemDist(it) {
  if (it.kind === 'body') return fmtDist(distanceTo(it.key));
  if (it.kind === 'nebula') return `${(distanceTo(NEBULA_TARGET_KEY) / AU_m).toFixed(1)} AU`;
  if (it.kind === 'vger') return fmtDist(distanceTo(VGER_TARGET_KEY));
  if (it.kind === 'wormhole') return fmtDist(distanceTo(it.key));
  if (it.kind === 'galaxySystem') return `${it.dist.toFixed(1)} ly`;
  if (it.kind === 'galaxyPlanet') return `${it.dist.toFixed(1)} ly · ${galaxyFmt.au(it.orbit)} AU`;
  const sh = aiShips[it.idx];
  return fmtDist(Math.hypot(sh.pos[0] - env.p[0], sh.pos[1] - env.p[1], sh.pos[2] - env.p[2]));
}

/** 搜索结果定位：天体 / 星系 / 行星 / 舰船走同一入口 */
function smOpenSearchItem(it) {
  if (it.kind === 'body') focusBody(it.key);
  else if (it.kind === 'galaxySystem') smGotoSystem(it.id);
  else if (it.kind === 'galaxyPlanet') smGotoPlanet(it.sys, it.id);
  else if (it.kind === 'nebula') {
    if (smLevel !== 'system' || smSystemId !== 'sol') smGotoSystem('sol');
    selectTarget(NEBULA_TARGET_KEY);
    flashBanner(L(`曲速导航 · ${NEBULA_LABEL} · 按 Z 开始曲速`, `Warp nav · ${NEBULA_LABEL} · press Z to warp`));
  } else if (it.kind === 'vger') {
    if (smLevel !== 'system' || smSystemId !== 'sol') smGotoSystem('sol');
    selectTarget(VGER_TARGET_KEY);
    flashBanner(L(`曲速导航 · ${VGER_LABEL} · 按 Z 开始曲速`, `Warp nav · ${VGER_LABEL} · press Z to warp`));
  } else if (it.kind === 'wormhole') {
    const st = wormholeSiteOf(it.key);
    if (st) smGotoSystem(st.key);
    selectTarget(it.key);
    flashBanner(L(`曲速导航 · ${st?.label ?? '巴久兰虫洞'} · 按 Z 开始曲速`, 'Warp nav · Bajoran wormhole · press Z to warp'));
  } else focusShip(it.idx);
}

function renderSearchResults() {
  const list = smSearchMatches(smSearch.value);
  if (!list.length) {
    smResults.classList.add('hidden');
    smResults.innerHTML = '';
    return;
  }
  smResults.innerHTML = '';
  for (const it of list) {
    const div = document.createElement('div');
    div.textContent = `${it.name} · ${searchItemDist(it)}`;
    div.addEventListener('click', () => {
      smSearch.value = '';
      smResults.classList.add('hidden');
      smOpenSearchItem(it);   // 舰船：先聚焦所在星球，再选中该舰
    });
    smResults.appendChild(div);
  }
  smResults.classList.remove('hidden');
}

/** 聚焦太阳系行星：移到星图中央、放大，并显示轨道图与轨道上的舰船（不直接设为目标） */
function focusPlanet(key) {
  const p = PROFILES[key];
  const pos = p?.solar?.helioPos_m ?? (p?.orbitPos_m ? gameToHelio(p.orbitPos_m) : null);
  if (!p || !pos || key === 'sun') return;
  smLevel = 'planet';
  // 六星系行星与太阳系行星走同一套聚焦视图（星球主体 + 轨道 + 舰船轨道）
  if (key.startsWith('gx:')) {
    const parts = key.split(':');
    smSystemId = parts[1];
    smPlanetId = parts[2];
  } else {
    smSystemId = 'sol';
    smPlanetId = null;
  }
  smFitAU = smSystemFitAU(smSystemId);
  smFocus = key;
  smShipSel = -1;
  smDockExpanded = null;
  smView.cx = pos[0];
  smView.cz = pos[2];
  // 视野半径 = 3 个行星半径：星球放大后占屏幕约 1/3，外围留给轨道图
  const pr_m = p.radius_m ?? 6e6;
  smView.zoom = Math.max(0.5, Math.min(SM_ZOOM_MAX, (smFitAU * AU_m) / (3 * pr_m)));
  refreshSmFocusUi();
  refreshSmLevelButtons();
  refreshSmPlanetCard();
  refreshSmCanvasCursor();
  drawStarMap();
  updateStarStatus();
}

/** 选中单艘舰船：切到其所在星系视图并直接单选（由舰船操作卡提供拦截 / 曲速拦截） */
function focusShip(idx) {
  const s = aiShips[idx];
  if (!s) return;
  if (smFocus || smLevel !== 'system') {
    const sysId = (s.bodyKey ?? '').startsWith('gx:') ? s.bodyKey.split(':')[1] : 'sol';
    smGotoSystem(sysId);
  }
  smDockExpanded = null;
  smShipSel = idx;
  refreshSmFocusUi();
  updateStarStatus();
  drawStarMap();
}

/** 搜索定位：天体 → 聚焦该星球；太阳 → 回到星系视图 */
function focusBody(key) {
  if (key === 'sun') { resetSystemView(); return; }
  focusPlanet(key);
}

// ---------------- 星图三级视图切换：银河系 / 星系 / 星球轨道
function refreshSmLevelButtons() {
  const hasPlanet = !!(smFocus || smPlanetId);
  for (const b of smLevelBtns) {
    const lv = b.dataset.smLevel;
    b.classList.toggle('on', lv === smLevel);
    b.disabled = lv === 'planet' ? !hasPlanet : false;
  }
}

function refreshSmCanvasCursor() {
  smCanvas.style.cursor = smGalaxyMode() ? (galaxyMap.hover ? 'pointer' : 'default') : '';
}

/** 行星信息卡：只在六星系的“行星轨道”视图显示（太阳系沿用原来的聚焦面板） */
function refreshSmPlanetCard() {
  if (!smPlanetCard) return;
  const show = smLevel === 'planet' && smSystemId !== 'sol';
  const sys = show ? galaxyMap.system(smSystemId) : null;
  const p = show ? galaxyMap.planet(smSystemId, smPlanetId) : null;
  if (!show || !sys || !p) {
    smPlanetCard.classList.add('hidden');
    return;
  }
  const set = (id, text) => {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  };
  smPlanetCard.classList.remove('hidden');
  set('sm-pc-name', p.name);
  const badge = document.getElementById('sm-pc-class');
  if (badge) {
    badge.textContent = galaxyFmt.cls(p.cls);
    badge.style.color = p.color;
    badge.style.borderColor = p.color;
  }
  set('sm-pc-sub', L(`${sys.name} · ${sys.quadrant} 象限 · ${sys.sector} · 距太阳 ${sys.distance_ly} ly`,
    `${sys.name} · ${sys.quadrant} Quadrant · ${sys.sector} · ${sys.distance_ly} ly from Sol`));
  set('sm-pc-dia', `${galaxyFmt.int(p.diameter_km)} km`);
  set('sm-pc-grav', `${p.gravity_g.toFixed(2)} g`);
  set('sm-pc-orbit', `${galaxyFmt.au(p.orbit_au)} AU`);
  set('sm-pc-period', galaxyFmt.period(p.period_days));
  set('sm-pc-moons', L(`${p.moons} 颗`, `${p.moons}`));
  set('sm-pc-atmo', p.atmosphere);
  set('sm-pc-note', p.note);
  const key = galaxyProfileKey(smSystemId, smPlanetId);
  const warpBtn = document.getElementById('sm-pc-warp');
  if (warpBtn) {
    const isTarget = nav.target === key;
    warpBtn.textContent = isTarget ? L('导航目标', 'Nav target') : L('曲速导航', 'Warp here');
    warpBtn.disabled = isTarget;
  }

  // 轨道舰船：和太阳系聚焦面板一样，可以选中后拦截 / 曲速拦截
  const list = shipsAround(key);
  const roots = list.filter(({ s }) => !dockParentOf(s));
  set('sm-pc-ship-count', String(roots.length));
  // 只有一艘/没有选中时默认选第一艘，按钮不用先点一下才亮
  if (roots.length && !roots.some(({ i }) => i === smShipSel)) smShipSel = roots[0].i;
  const center = PROFILES[key]?.orbitPos_m ?? [0, 0, 0];
  const wrap = document.getElementById('sm-pc-ships');
  if (wrap) {
    wrap.innerHTML = '';
    if (!roots.length) {
      const d = document.createElement('div');
      d.className = 'sm-empty';
      d.textContent = L('该行星轨道上暂无舰船', 'No ships in this planet\'s orbit');
      wrap.appendChild(d);
    }
    for (const { s, i } of roots) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'sm-ship-row' + (i === smShipSel ? ' on' : '');
      const nm = document.createElement('b');
      nm.textContent = s.short;
      nm.style.color = shipRoleColor(s);
      const ds = document.createElement('span');
      // 离行星的距离（不是离玩家）：远在太阳系看卡片时也不会显示成 5 亿 Gm
      ds.textContent = fmtDist(Math.hypot(
        s.pos[0] - center[0], s.pos[1] - center[1], s.pos[2] - center[2],
      ));
      b.append(nm, ds);
      b.addEventListener('click', () => {
        smShipSel = i;
        refreshSmPlanetCard();
        drawStarMap();
      });
      wrap.appendChild(b);
    }
  }
  const sel = aiShips[smShipSel];
  const inFocus = !!(sel && list.some((x) => x.s === sel));
  const ic = document.getElementById('sm-pc-intercept');
  if (ic) ic.disabled = !inFocus;
  const wic = document.getElementById('sm-pc-warp-intercept');
  if (wic) wic.disabled = !inFocus;
}

function smGotoGalaxy() {
  smLevel = 'galaxy';
  // 保留上一次选中的星系/星球：三个按钮相当于三级面包屑，随时可以切回去
  smShipSel = -1;
  smDockExpanded = null;
  galaxyMap.hover = null;
  refreshSmLevelButtons();
  refreshSmFocusUi();
  refreshSmPlanetCard();
  refreshSmCanvasCursor();
  drawStarMap();
  updateStarStatus();
}

function smGotoSystem(id) {
  if (id !== 'sol' && !galaxyMap.system(id)) return;
  if (id !== smSystemId) smPlanetId = null;
  smLevel = 'system';
  smSystemId = id;
  smFocus = null;
  smShipSel = -1;
  smDockExpanded = null;
  galaxyMap.hover = null;
  smFitAU = smSystemFitAU(id);
  if (id === 'sol') {
    smView.cx = 0;
    smView.cz = 0;
  } else {
    const c = gameToHelio(PROFILES[`gx:${id}:star`].orbitPos_m);
    smView.cx = c[0];
    smView.cz = c[2];
    prewarmPlanet(`gx:${id}:star`);
  }
  smView.zoom = 1;
  refreshSmLevelButtons();
  refreshSmFocusUi();
  refreshSmPlanetCard();
  refreshSmCanvasCursor();
  drawStarMap();
  updateStarStatus();
}

function smGotoPlanet(sysId, planetId) {
  if (sysId === 'sol') { focusPlanet(planetId); return; }
  const p = galaxyMap.planet(sysId, planetId);
  if (!p) return;
  prewarmPlanet(galaxyProfileKey(sysId, planetId));
  // 与太阳系行星完全相同的聚焦视图（星球主体 + 轨道 + 舰船轨道）
  focusPlanet(galaxyProfileKey(sysId, planetId));
}

function smSetLevel(level) {
  if (level === 'galaxy') { smGotoGalaxy(); return; }
  if (level === 'system') { smGotoSystem(smSystemId || 'sol'); return; }
  if (level === 'planet') {
    if (smFocus) focusPlanet(smFocus);
    else if (smPlanetId) smGotoPlanet(smSystemId, smPlanetId);
  }
}

/** 玩家所在的恒星系：太阳与六星系主星里离玩家最近的那一个 */
function currentSystemId() {
  const p = playerHelioPos();
  let best = 'sol';
  let bestD = Math.hypot(p[0], p[1], p[2]);
  for (const sys of GALAXY_SYSTEMS) {
    const prof = PROFILES[`gx:${sys.id}:star`];
    if (!prof?.orbitPos_m) continue;
    const c = gameToHelio(prof.orbitPos_m);
    const d = Math.hypot(p[0] - c[0], p[1] - c[1], p[2] - c[2]);
    if (d < bestD) { bestD = d; best = sys.id; }
  }
  return best;
}

/** 一键定位到我：默认切到所在恒星系（小星系）视图，并以玩家位置居中 */
function smLocateMe() {
  const sysId = currentSystemId();
  smGotoSystem(sysId);
  const p = playerHelioPos();
  smView.cx = p[0];
  smView.cz = p[2];
  smView.zoom = 1;
  drawStarMap();
  const sysName = sysId === 'sol' ? '太阳系' : (galaxyMap.system(sysId)?.name ?? sysId);
  flashBanner(L(`已定位 · ${sysName}`, `Located · ${sysName}`));
}

/** 面板尺寸（普通 / 放大）+ 画布分辨率 */
function smResize() {
  const big = smPanel.classList.contains('big');
  const panelW = smPanel.clientWidth || 460;
  const cssW = Math.max(320, panelW - 28);
  const maxCssH = Math.max(220, window.innerHeight * (big ? 0.72 : 0.5) - 100);
  const cssH = Math.min(cssW * 0.68, maxCssH);
  smCanvas.width = Math.round(cssW);
  smCanvas.height = Math.round(cssH);
  drawStarMap();
}

function selectTarget(key) {
  if (env.warpActive) env.setWarp(false);
  nav.target = key;
  nav.minDist = distanceTo(key);
  nav.state = 'aligning';   // 先自动把船头对准目标
  // 目标天体提前建地形区块：曲速到达时不会有"还没建出来"的空窗
  prewarmPlanet(key);
  const whSite = wormholeSiteOf(key);
  if (whSite) prewarmPlanet(whSite.anchor.key);   // 虫洞：预热它旁边的母星
  buildStarMap();
  updateStarStatus();
  refreshSmPlanetCard();
}

function navStatusText() {
  if (isVgerTarget(nav.target)) {
    const d = distanceTo(nav.target);
    const arr = arrivalDistance(nav.target);
    const st = nav.state === 'arriving' ? L('接近中', 'Approaching')
      : nav.state === 'overshoot' ? L('已越过最近点 · 已停止', 'Overshoot · stopped')
      : nav.state === 'arrived' ? L('已抵达', 'Arrived')
      : env.warpActive
        ? (env.warpSpeedLimit < warpSpeed(env.warpFactor) ? L('自动减速接近', 'Auto-decelerating') : L('曲速航行', 'At warp'))
        : L('已对准 · 按 Z 开始曲速', 'Aligned · press Z to warp');
    const eta = env.warpActive ? navEtaRealSeconds() : null;
    const spanKm = ((VGER_HALF_LENGTH_M * 2) / 1e3).toFixed(0);
    return `${L(VGER_LABEL, "V'Ger Nebula")} · ${L('地月外侧 4×', '4× Earth–Moon')} · ${L('直径', 'Diameter')} ${spanKm} km · `
      + L(`距离 ${fmtDist(d)} / 到达 ${fmtDist(arr)} · ${st}`, `Dist ${fmtDist(d)} / arrival ${fmtDist(arr)} · ${st}`)
      + (eta != null ? L(` · 预计 ${fmtDuration(eta)}`, ` · ETA ${fmtDuration(eta)}`) : '');
  }
  if (isNebulaTarget(nav.target)) {
    const d = distanceTo(nav.target);
    const arr = arrivalDistance(nav.target);
    const st = nav.state === 'arriving' ? L('接近中', 'Approaching')
      : nav.state === 'overshoot' ? L('已越过最近点 · 已停止', 'Overshoot · stopped')
      : nav.state === 'arrived' ? L('已抵达', 'Arrived')
      : env.warpActive
        ? (env.warpSpeedLimit < warpSpeed(env.warpFactor) ? L('自动减速接近', 'Auto-decelerating') : L('曲速航行', 'At warp'))
        : L('已对准 · 按 Z 开始曲速', 'Aligned · press Z to warp');
    const eta = env.warpActive ? navEtaRealSeconds() : null;
    const spanAu = ((NEBULA_HALF_LENGTH_M * 2) / AU_m).toFixed(1);
    const dAu = (d / AU_m).toFixed(1);
    const arrAu = (arr / AU_m).toFixed(1);
    return `${L(NEBULA_LABEL, 'Volumetric Nebula')} · ${L('柯伊伯带', 'Kuiper Belt')} · ${L('跨度', 'Span')} ${spanAu} AU · `
      + L(`距离 ${dAu} AU / 到达 ${arrAu} AU · ${st}`, `Dist ${dAu} AU / arrival ${arrAu} AU · ${st}`)
      + (eta != null ? L(` · 预计 ${fmtDuration(eta)}`, ` · ETA ${fmtDuration(eta)}`) : '');
  }
  if (isWormholeTarget(nav.target)) {
    const st = wormholeSiteOf(nav.target);
    const d = distanceTo(nav.target);
    const arr = arrivalDistance(nav.target);
    const stt = nav.state === 'arriving' ? L('接近中', 'Approaching')
      : nav.state === 'overshoot' ? L('已越过最近点 · 已停止', 'Overshoot · stopped')
      : nav.state === 'arrived' ? L('已抵达', 'Arrived')
      : env.warpActive
        ? (env.warpSpeedLimit < warpSpeed(env.warpFactor) ? L('自动减速接近', 'Auto-decelerating') : L('曲速航行', 'At warp'))
        : L('已对准 · 按 Z 开始曲速', 'Aligned · press Z to warp');
    const eta = env.warpActive ? navEtaRealSeconds() : null;
    return `${st?.label ?? L('巴久兰虫洞', 'Bajoran Wormhole')} · `
      + L(`距离 ${fmtDist(d)} / 到达 ${fmtDist(arr)} · ${stt}`, `Dist ${fmtDist(d)} / arrival ${fmtDist(arr)} · ${stt}`)
      + (eta != null ? L(` · 预计 ${fmtDuration(eta)}`, ` · ETA ${fmtDuration(eta)}`) : '');
  }
  const p = PROFILES[nav.target];
  if (!p) return L('未选择目标', 'No target');
  const d = distanceTo(nav.target);
  const arr = arrivalDistance(nav.target);
  const st = nav.state === 'arriving' ? L('接近中', 'Approaching')
    : nav.state === 'overshoot' ? L('已越过最近点 · 已停止', 'Overshoot · stopped') :
    nav.state === 'arrived' ? L('已抵达', 'Arrived')
      : env.warpActive
        ? (env.warpSpeedLimit < warpSpeed(env.warpFactor) ? L('自动减速接近', 'Auto-decelerating') : L('曲速航行', 'At warp'))
        : L('已对准 · 按 Z 开始曲速', 'Aligned · press Z to warp');
  const eta = env.warpActive ? navEtaRealSeconds() : null;
  return `${p.name} · R ${(p.radius_m / 1e3).toFixed(0)} km · g ${p.gravity_surface.toFixed(2)} · `
    + L(`距离 ${fmtDist(d)} / 阈值 ${fmtDist(arr)} · ${st}`, `Dist ${fmtDist(d)} / threshold ${fmtDist(arr)} · ${st}`)
    + (eta != null ? L(` · 预计 ${fmtDuration(eta)}`, ` · ETA ${fmtDuration(eta)}`) : '');
}

function updateStarStatus() {
  if (smLevel === 'galaxy') {
    smStatus.textContent = isStarTarget(nav.target)
      ? navStatusText()
      : L('银河视图 · 点击恒星设为曲速导航目标 · 双击进入星系', 'Galaxy view · click a star to set warp nav target · double-click to enter');
    return;
  }
  if (isWormholeTarget(nav.target)) {
    smStatus.textContent = navStatusText();
    return;
  }
  if (smSystemId !== 'sol') {
    const sys = galaxyMap.system(smSystemId);
    const p = smLevel === 'planet' && smPlanetId ? galaxyMap.planet(smSystemId, smPlanetId) : null;
    if (sys && p) {
      const key = galaxyProfileKey(smSystemId, smPlanetId);
      smStatus.textContent = nav.target === key
        ? navStatusText()
        : L(`${sys.name} / ${p.name} · ${galaxyFmt.cls(p.cls)} · 轨道 ${galaxyFmt.au(p.orbit_au)} AU · `,
          `${sys.name} / ${p.name} · ${galaxyFmt.cls(p.cls)} · Orbit ${galaxyFmt.au(p.orbit_au)} AU · `)
        + L(`周期 ${galaxyFmt.period(p.period_days)} · 可曲速导航`, `Period ${galaxyFmt.period(p.period_days)} · warp-capable`);
    } else if (sys) {
      const starKey = `gx:${smSystemId}:star`;
      smStatus.textContent = nav.target === starKey
        ? navStatusText()
        : L(`${sys.name} · ${sys.planets.length} 颗行星 · 距太阳 ${sys.distance_ly} ly · `,
          `${sys.name} · ${sys.planets.length} planets · ${sys.distance_ly} ly from Sol · `) +
        L(`主星 ${sys.star.name}（${sys.star.label}）· 点击主星可设为曲速导航`, `Primary ${sys.star.name} (${sys.star.label}) · click star for warp nav`);
    }
    return;
  }
  if (!nav.target) {
    const selShip = smLevel === 'system' && !smFocus ? aiShips[smShipSel] : null;
    if (selShip) {
      const dSel = Math.hypot(selShip.pos[0] - env.p[0], selShip.pos[1] - env.p[1], selShip.pos[2] - env.p[2]);
      smStatus.textContent = L(
        `已选 ${selShip.name} · ${selShip.def?.role === 'enemy' ? '敌舰' : '友舰'} · 距离 ${fmtDist(dSel)} · 可拦截 / 曲速拦截`,
        `${selShip.name} selected · ${selShip.def?.role === 'enemy' ? 'hostile' : 'friendly'} · ${fmtDist(dSel)} away · intercept / warp intercept`,
      );
      return;
    }
    smStatus.textContent = smLevel === 'planet' && smFocus
      ? L(`${PROFILES[smFocus]?.name ?? smFocus} · 区域识别 ${shipsAround(smFocus).length} 艘 · 选择舰船可拦截 / 曲速拦截`,
        `${PROFILES[smFocus]?.name ?? smFocus} · Local contacts ${shipsAround(smFocus).length} · select a ship to intercept / warp intercept`)
      : L('点击星球查看区域舰船 · 点舰船标记可选中拦截 · 放大后显示全舰标注（友绿 / 敌红）',
        'Click a planet for local ships · click a ship marker to select and intercept · zoom in for all ship labels (friendly green / hostile red)');
    return;
  }
  smStatus.textContent = navStatusText();
}

/** 精确停靠：结束曲速；若离到达球面很近则贴合到球面（消除低速爬行/冲过头） */
function stopWarpAt(key, snap = true) {
  const arr = arrivalDistance(key);
  const whSite = wormholeSiteOf(key);
  let closeEnough;
  if (whSite) {
    // 虫洞：rel 空间判定 + teleportNear 显式锚定母星贴合到达球面（绝对坐标会量化出上百公里误差）
    if (env._relDirty) env.resyncRel();
    const b = env.relBase.center;
    const holeRel = [
      whSite.offset[0] + (whSite.anchor.center[0] - b[0]),
      whSite.offset[1] + (whSite.anchor.center[1] - b[1]),
      whSite.offset[2] + (whSite.anchor.center[2] - b[2]),
    ];
    const rv = [env.rel[0] - holeRel[0], env.rel[1] - holeRel[1], env.rel[2] - holeRel[2]];
    const l = Math.hypot(rv[0], rv[1], rv[2]) || 1;
    closeEnough = Math.abs(l - arr) <= Math.max(50e3, arr * 0.25);
    env.setWarp(false);
    env.v = [0, 0, 0];
    env.navTargetPos = null;
    env.navTargetBody = null;
    env.navTargetOffset = null;
    env.navArrive = Infinity;
    env.navReached = false;
    if (snap && closeEnough) {
      env.teleportNear(whSite.anchor, [
        whSite.offset[0] + (rv[0] / l) * arr,
        whSite.offset[1] + (rv[1] / l) * arr,
        whSite.offset[2] + (rv[2] / l) * arr,
      ], [0, 0, 0]);
    }
  } else {
    const c = targetOrbit(key);
    const s = env.p;
    const rel = [s[0] - c[0], s[1] - c[1], s[2] - c[2]];
    const l = Math.hypot(rel[0], rel[1], rel[2]) || 1;
    closeEnough = Math.abs(l - arr) <= Math.max(50e3, arr * 0.25);
    env.setWarp(false);
    env.v = [0, 0, 0];
    env.navTargetPos = null;
    env.navTargetBody = null;
    env.navTargetOffset = null;
    env.navArrive = Infinity;
    env.navReached = false;
    if (snap && closeEnough) {
      env.p = [c[0] + (rel[0] / l) * arr, c[1] + (rel[1] / l) * arr, c[2] + (rel[2] / l) * arr];
      controller.position.set(env.p[0], env.p[1], env.p[2]);
    }
  }
  refreshWarpUi();
  if (snap && closeEnough) {
    nav.state = 'arrived';
    onArrive();
    return true;
  }
  nav.state = 'overshoot';
  updateStarStatus();
  return false;
}

/** 每帧：自动转向 + 曲速自动停止（含"距离变大也停"） */
function updateNav(dt) {
  // 目标被清掉/换成别的：恢复为星云/ V'Ger 曲速自动提升前的档位
  if (nav.nebWarpPrev != null && (!nav.target || (!isNebulaTarget(nav.target) && !isVgerTarget(nav.target)))) {
    setWarpFactor(nav.nebWarpPrev);
    nav.nebWarpPrev = null;
  }
  if (!nav.target) {
    env.navTargetPos = null;
    env.navTargetBody = null;
    env.navTargetOffset = null;
    env.navArrive = Infinity;
    return;
  }
  const whSite = wormholeSiteOf(nav.target);
  const t = targetOrbit(nav.target);
  let dir;
  if (whSite) {
    // 虫洞方向用 rel 空间小量算：终端段绝对坐标量化会让指向抖动上百公里
    if (env._relDirty) env.resyncRel();
    const b = env.relBase.center;
    dir = [
      whSite.offset[0] + (whSite.anchor.center[0] - b[0]) - env.rel[0],
      whSite.offset[1] + (whSite.anchor.center[1] - b[1]) - env.rel[1],
      whSite.offset[2] + (whSite.anchor.center[2] - b[2]) - env.rel[2],
    ];
  } else {
    const s = shipSystemPos();
    dir = [t[0] - s[0], t[1] - s[1], t[2] - s[2]];
  }
  const d = Math.hypot(dir[0], dir[1], dir[2]) || 1;
  const arr = arrivalDistance(nav.target);
  // 曲速子步到达保护：物理在一帧内会跑很多子步，必须把目标/到达距离交给物理层
  env.navTargetPos = [t[0], t[1], t[2]];
  env.navTargetBody = whSite ? whSite.anchor : null;
  env.navTargetOffset = whSite ? whSite.offset : null;
  env.navArrive = arr;
  if (env.navReached) {
    env.navReached = false;
    stopWarpAt(nav.target, true);
    return;
  }
  const manual = keys.pitchDown || keys.pitchUp || keys.rollLeft || keys.rollRight || keys.yawLeft || keys.yawRight;
  // 曲速中快速对准：高时间倍率下每秒要飞几光年，转向太慢会飞出一条大弧线错过目标
  const turnRate = env.warpActive ? 360 : nav.turnRateDeg_s;
  if (nav.state !== 'arrived' && d > arr * 0.9 && !manual) {
    controller.aimAt(dir, (turnRate * Math.PI / 180) * dt);
  }

  // 2. 曲速自动停止 + 自动减速（不管开多快都精准停在目标）
  if (env.warpActive) {
    // 星云 / V'Ger 目标自动把曲速档位提到能把航程压到 ~9 秒的值，
    // 记下原档位，曲速结束/取消后恢复
    if (isNebulaTarget(nav.target) || isVgerTarget(nav.target)) {
      if (nav.nebWarpPrev == null) nav.nebWarpPrev = env.warpFactor;
      const need = Math.pow(Math.max(1, (d - arr) / 9) / warpSpeed(1), 1 / CONFIG.warp.exponent);
      if (need > env.warpFactor + 1e-4) setWarpFactor(Math.min(CONFIG.warp.maxFactor, need));
    }
    const remain = d - arr;
    // 剩余距离越短，允许的速度越低；到到达阈值附近直接停靠（不做低速爬行）
    env.warpSpeedLimit = Math.max(1, remain / 0.6);
    if (remain <= Math.max(200, arr * 0.002)) {
      stopWarpAt(nav.target);
    } else if (d < nav.minDist) {
      nav.minDist = d;
      nav.state = 'arriving';
    } else if (d > nav.minDist + Math.max(500, d * 5e-4)) {
      // 冲过头了：距离刚开始变大就停（若离得近则贴合到到达球面）
      stopWarpAt(nav.target, true);
    }
  } else {
    env.warpSpeedLimit = Infinity;
    if (nav.nebWarpPrev != null) {          // 曲速结束/取消：恢复玩家原来的曲速档位
      setWarpFactor(nav.nebWarpPrev);
      nav.nebWarpPrev = null;
    }
  }
}

/** 生效时间倍率：进入星系范围后，只要设定值高于 300 就立刻压到 300（硬切，不渐变）；
 *  离开星系立刻恢复玩家设定值。只影响物理推进，不改用户设定的档位。 */
function effectiveTimeScale() {
  return insideGalaxySystem(env.p) ? Math.min(timeAccel, GALAXY_TIME_CAP) : timeAccel;
}

function onArrive() {
  if (isVgerTarget(nav.target)) flashBanner(L("已抵达 · V'Ger 星云", "Arrived · V'Ger Nebula"));
  else if (isNebulaTarget(nav.target)) flashBanner(L('已抵达 · 体积星云', 'Arrived · Volumetric Nebula'));
  else if (isWormholeTarget(nav.target)) {
    const st = wormholeSiteOf(nav.target);
    flashBanner(L(`已抵达 · ${st?.label ?? '巴久兰虫洞'} · 100 km 内`, 'Arrived · Bajoran wormhole · within 100 km'));
  }
  // 停在太空：收油门（档位 0 = 熄火滑行），不做任何载入/传送
  controller.setThrottleLevel(2);
  env.v = [0, 0, 0];          // 干净地停在太空（不留残余速度）
  env.thrustAccel = 0;
  updateStarStatus();
  refreshWarpUi();
}

document.getElementById('starmap-btn').addEventListener('click', () => {
  const wasHidden = smPanel.classList.contains('hidden');
  smPanel.classList.toggle('hidden');
  if (wasHidden) {
    smResize();
    refreshSmFocusUi();
    refreshSmLevelButtons();
    refreshSmPlanetCard();
    refreshSmCanvasCursor();
    updateStarStatus();
  }
});
document.getElementById('starmap-close').addEventListener('click', () => smPanel.classList.add('hidden'));
document.getElementById('starmap-locate').addEventListener('click', smLocateMe);
document.getElementById('starmap-size').addEventListener('click', () => {
  smPanel.classList.toggle('big');
  smResize();
});
// 三级视图按钮：银河系 / 星系 / 星球轨道
for (const b of smLevelBtns) {
  b.addEventListener('click', () => smSetLevel(b.dataset.smLevel));
}
const smPcBack = document.getElementById('sm-pc-back');
if (smPcBack) smPcBack.addEventListener('click', () => smGotoSystem(smSystemId || 'sol'));
const smPcWarp = document.getElementById('sm-pc-warp');
if (smPcWarp) {
  smPcWarp.addEventListener('click', () => {
    if (!smSystemId || !smPlanetId) return;
    const key = galaxyProfileKey(smSystemId, smPlanetId);
    if (!PROFILES[key]) return;
    prewarmPlanet(key);
    selectTarget(key);
    flashBanner(L(`曲速导航 · ${PROFILES[key].name}`, `Warp to · ${PROFILES[key].name}`));
  });
}
const smPcIntercept = document.getElementById('sm-pc-intercept');
if (smPcIntercept) {
  smPcIntercept.addEventListener('click', () => {
    const s = aiShips[smShipSel];
    if (!s) return;
    nav.target = null;
    nav.minDist = Infinity;
    nav.state = 'idle';
    updateStarStatus();
    autopilot.startIntercept(s);
    flashBanner(autopilot.mode === 'warp-intercept'
      ? L(`拦截 ${s.name} · 目标曲速巡航，转入曲速追击`, `Intercept ${s.name} · target at warp, switching to warp pursuit`)
      : L(`拦截航线 · ${s.name}`, `Intercept course · ${s.name}`));
    smPanel.classList.add('hidden');
    refreshSmPlanetCard();
  });
}
const smPcWarpIntercept = document.getElementById('sm-pc-warp-intercept');
if (smPcWarpIntercept) {
  smPcWarpIntercept.addEventListener('click', () => {
    const s = aiShips[smShipSel];
    if (!s) return;
    nav.target = null;
    nav.minDist = Infinity;
    nav.state = 'idle';
    updateStarStatus();
    buildStarMap();
    if (autopilot.startWarpIntercept(s)) {
      flashBanner(L(`曲速拦截 · ${s.name}`, `Warp intercept · ${s.name}`));
      smPanel.classList.add('hidden');
    }
    refreshSmPlanetCard();
  });
}
smSearch.addEventListener('input', renderSearchResults);
smSearch.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') {
    const list = smSearchMatches(smSearch.value);
    if (list.length) {
      smSearch.value = '';
      smResults.classList.add('hidden');
      smOpenSearchItem(list[0]);
      smSearch.blur();
    }
  } else if (ev.key === 'Escape') {
    smResults.classList.add('hidden');
    smSearch.blur();
  }
});
document.addEventListener('pointerdown', (ev) => {
  if (!smResults.contains(ev.target) && ev.target !== smSearch) smResults.classList.add('hidden');
});

// 拖动平移（只有太阳系视图可拖动；银河系/外星系/行星轨道都是固定取景）
smCanvas.addEventListener('pointerdown', (ev) => {
  smView.moved = 0;
  if (smGalaxyMode()) { smView.drag = null; return; }
  smCanvas.setPointerCapture(ev.pointerId);
  smView.drag = { x: ev.clientX, y: ev.clientY };
  smCanvas.classList.add('dragging');
});
smCanvas.addEventListener('pointermove', (ev) => {
  if (!smView.drag) {
    if (!smGalaxyMode()) return;
    const rect = smCanvas.getBoundingClientRect();
    const x = (ev.clientX - rect.left) * (smCanvas.width / rect.width);
    const y = (ev.clientY - rect.top) * (smCanvas.height / rect.height);
    if (galaxyMap.setHover(x, y)) {
      refreshSmCanvasCursor();
      smScheduleDraw();
    }
    return;
  }
  const k = smCanvas.width / smCanvas.getBoundingClientRect().width;
  const dx = (ev.clientX - smView.drag.x) * k;
  const dy = (ev.clientY - smView.drag.y) * k;
  smView.drag.x = ev.clientX;
  smView.drag.y = ev.clientY;
  smView.moved += Math.abs(dx) + Math.abs(dy);
  const s = smFitScale();
  smView.cx -= dx / s;
  smView.cz += dy / s;
  smScheduleDraw();
});
smCanvas.addEventListener('pointerup', (ev) => {
  smCanvas.classList.remove('dragging');
  const dragged = smView.moved > 6;
  smView.drag = null;
  if (!dragged) onStarMapClick(ev);
});
smCanvas.addEventListener('pointercancel', () => {
  smView.drag = null;
  smCanvas.classList.remove('dragging');
});
// 银河系视图双击星系：进入该星系的行星视图（单击只设为曲速导航目标）
smCanvas.addEventListener('dblclick', (ev) => {
  if (!smGalaxyMode()) return;
  const rect = smCanvas.getBoundingClientRect();
  const x = (ev.clientX - rect.left) * (smCanvas.width / rect.width);
  const y = (ev.clientY - rect.top) * (smCanvas.height / rect.height);
  const h = galaxyMap.pick(x, y);
  if (h?.kind === 'system') smGotoSystem(h.id);
});
smCanvas.addEventListener('pointerleave', () => {
  if (smGalaxyMode() && galaxyMap.hover) {
    galaxyMap.hover = null;
    refreshSmCanvasCursor();
    smScheduleDraw();
  }
});

// 滚轮缩放（只有太阳系视图；银河系/外星系/行星轨道不缩放，滚轮留给面板滚动）
smCanvas.addEventListener('wheel', (ev) => {
  if (smGalaxyMode()) return;
  ev.preventDefault();
  const rect = smCanvas.getBoundingClientRect();
  const k = smCanvas.width / rect.width;
  const mx = (ev.clientX - rect.left) * k;
  const my = (ev.clientY - rect.top) * k;
  const W = smCanvas.width, H = smCanvas.height;
  const s0 = smFitScale();
  const wx = smView.cx + (mx - W / 2) / s0;
  const wz = smView.cz + (H / 2 - my) / s0;
  const f = Math.pow(1.0016, -ev.deltaY);
  smView.zoom = Math.max(0.4, Math.min(SM_ZOOM_MAX, smView.zoom * f));
  const s1 = smFitScale();
  smView.cx = wx - (mx - W / 2) / s1;
  smView.cz = wz - (H / 2 - my) / s1;
  drawStarMap();
}, { passive: false });

window.addEventListener('resize', () => {
  if (!smPanel.classList.contains('hidden')) smResize();
});

// ---------------- 曲速控制（菜单驱动）
let bannerTimer = 0;
/** 短暂提示：只显示在菜单面板内，不覆盖游戏画面；ms 可指定停留时长（战役呼叫/倒计时） */
function flashBanner(text, ms) {
  if (playerDead) return;          // 本舰被毁后的 10 秒安静期不弹任何提示
  const stay = Math.max(400, Math.min(30000, Number(ms) || 2200));
  el.banner.textContent = text;
  el.banner.style.display = 'block';
  clearTimeout(bannerTimer);
  bannerTimer = setTimeout(() => { el.banner.style.display = 'none'; }, stay);
}
function fmtWarpSpeed(ws) {
  const C = 299792458;
  const km = ws / 1000;
  const txt = km >= 1e4 ? km.toLocaleString('en-US', { maximumFractionDigits: 0 }) : km.toFixed(0);
  const c = ws / C;
  const cTxt = c >= 100 ? Math.round(c).toLocaleString('en-US') : c.toFixed(2);
  return `${txt} km/s · ${cTxt} c`;
}
function refreshWarpUi() { opsMenu?.render(); }
function setWarpFactor(f) {
  const { minFactor, maxFactor } = CONFIG.warp;
  const v = Math.max(minFactor, Math.min(maxFactor, Number(f) || minFactor));
  env.warpFactor = v;
  refreshWarpUi();
}
/** 玩家是否处于「定点锚泊」（omega=0 的轨道保持，如地球船坞）：位置钉死，不受引力/推力影响 */
function isPinnedHold() {
  return !!env.orbitHold && env.orbitHold.omega === 0;
}
function toggleWarp() {
  if (campaignControlLock) return;   // 战役开场自动驾驶期间禁止手动切曲速
  if (isPinnedHold()) {
    flashBanner(L('定点锚泊中 · 无法启动曲速', 'Pinned in place · cannot engage warp'));
    return;
  }
  // 蓄力/拉长阶段再按一次 = 取消，不进入曲速
  if (warpPending) {
    warpPending = false;
    warpFx.abortEngage();
    combat?.cancelNacelles();
    refreshWarpUi();
    return;
  }
  if (env.warpActive) {
    env.setWarp(false);
    refreshWarpUi();
    if (warpFx.beginExit()) shipAudio.play('warpExit');
    return;
  }
  // 已抵达/已越过目标时再开曲速 = 想离开：解除导航目标，
  // 否则 updateNav 会因 d <= 到达阈值 立刻把它停掉（表现为"点了没反应/瞬间停止"）
  if (nav.state === 'arrived' || nav.state === 'overshoot') {
    nav.target = null;
    nav.minDist = Infinity;
    nav.state = 'idle';
    updateStarStatus();
    buildStarMap();
  }
  // 高度限制：不能在贴地时启动曲速（否则视角一转就埋进地里）
  const minAlt = CONFIG.warp.minAltitude_m ?? 300;
  if (env.altitude < minAlt) {
    flashBanner(L(`高度不足 · 需要 ≥ ${minAlt} m 才能启动曲速`, `Insufficient altitude · need ≥ ${minAlt} m to warp`));
    return;
  }
  // 进入：蓄力 + 拉长 + 飞走共 2 s（与进入音效卡点），飞走完成才真正进入曲速
  if (env.orbitHold) env.stopOrbitHold();
  env.autoVel = null;
  warpPending = true;
  warpFx.engage();
  combat?.flashNacelles();
  shipAudio.play('warpEngage');
  refreshWarpUi();
}

// ---------------- 高速脉冲 / 地球轨道 / 拦截
function impulseSpeedOf(lv) {
  const ip = CONFIG.impulse;
  const maxLv = ip.levels;
  const n = Math.min(maxLv, Math.max(0, Math.abs(Math.round(lv))));
  if (!n) return 0;
  if (n === 1) return ip.firstCosmic_mps ?? 7900;   // 第 1 档定死 7.9 km/s，不随卡门线变化
  return ((n - 1) / Math.max(1, maxLv - 1)) * ip.Vmax_mps;
}
function setImpulseLevel(level) {
  if (isPinnedHold()) {
    flashBanner(L('定点锚泊中 · 无法启动脉冲引擎', 'Pinned in place · impulse engines offline'));
    return;
  }
  const maxLv = CONFIG.impulse.levels;
  const l = Math.max(-maxLv, Math.min(maxLv, Math.round(level)));
  if (l === 0) {
    if (env.impulseMode === 'high') {
      env.stopImpulse();       // 停档：短时间刹到 0
    } else {
      env.setImpulse(false, env.impulseLevel || 1);
    }
  } else {
    if (env.impulseMode !== 'high') env.setImpulseMode('high');
    autopilot.abort();
    if (env.orbitHold) env.stopOrbitHold();
    if (env.warpActive || warpPending) toggleWarp();
    env.setImpulse(true, l);
  }
  opsMenu?.render();
}
/** 高速脉冲档位阶梯：7…1 → 停档 → 倒档 1…7，O 加 / L 减 */
function stepImpulse(d) {
  const maxLv = CONFIG.impulse.levels;
  const lv = env.impulseMode === 'high' ? env.impulseLevel : 0;
  setImpulseLevel(Math.max(-maxLv, Math.min(maxLv, lv + d)));
}
/** B / 菜单：常规脉冲（O/L 全推力）↔ 高速脉冲（1–7 档 + 对称倒档）；默认常规 */
function setImpulseMode(mode) {
  if (isPinnedHold()) {
    flashBanner(L('定点锚泊中 · 无法切换推进模式', 'Pinned in place · cannot change drive mode'));
    return;
  }
  autopilot.abort();
  if (env.orbitHold) env.stopOrbitHold();
  if (env.warpActive || warpPending) toggleWarp();
  env.setImpulseMode(mode);
  // 旧档位推进已彻底弃用：控制器恒为 0 档，常规模式完全靠 O/L 脉冲档位推进
  controller.setThrottleLevel(2);
  setRcsGear(0, true);
  opsMenu?.render();
}

/** 导航菜单：进入指定高度（km）的地球圆轨道 */
function startOrbitAtKm(km) {
  const o = CONFIG.orbit;
  const k = Math.max(o.minAlt_km, Math.min(o.maxAlt_km, Number(km) || o.defaultAlt_km));
  if (!autopilot.startOrbit(k * 1000)) flashBanner(L('无法进入轨道：请靠近最近的星球', 'Cannot enter orbit · move closer to a planet'));
  opsMenu?.render();
}

// ---------------- 星图聚焦：轨道图 + 舰船列表 + 拦截 / 曲速导航
const SHIP_FRIENDLY_COLOR = '#5fe08a';
const SHIP_ENEMY_COLOR = '#ff6b6b';
function shipRoleColor(s) {
  return s?.def?.role === 'enemy' ? SHIP_ENEMY_COLOR : SHIP_FRIENDLY_COLOR;
}
/** 区域检测：以星球为中心的大范围区域内的所有舰船/物体（含巡逻/深空单位） */
function shipsAround(key) {
  const c = bodyGamePos(key);
  const r = detectionRadiusM(key);
  return aiShips.map((s, i) => ({ s, i })).filter(({ s }) => {
    // 轨道/星球旁定点：bodyKey 就代表在该星球附近；
    // 巡逻/深空单位：bodyKey 只是“最近星球”，必须按实际距离判断区域检测
    if (s.orbitLike && s.bodyKey === key) return true;
    return Math.hypot(s.pos[0] - c[0], s.pos[1] - c[1], s.pos[2] - c[2]) <= r;
  });
}

// 停靠关系：对接子舰在星图上折叠到母舰/空间站名下，只显示母舰名
function dockParentOf(s) {
  const id = s?.dockedTo?.targetId;
  return id ? (aiShips.find((x) => x.id === id) ?? null) : null;
}
function dockRootOf(s) {
  let cur = s, guard = 0;
  while (guard++ < 8) {
    const p = dockParentOf(cur);
    if (!p) break;
    cur = p;
  }
  return cur;
}
function dockChildrenOf(id) {
  return aiShips.map((s, i) => ({ s, i })).filter(({ s }) => s.dockedTo?.targetId === id);
}
/** 所有对接后代（扁平、带层级深度，供星图下拉） */
function dockDescendants(id) {
  const out = [];
  const seen = new Set([id]);
  const walk = (pid, depth) => {
    for (const { s, i } of dockChildrenOf(pid)) {
      if (seen.has(s.id)) continue;
      seen.add(s.id);
      out.push({ s, i, depth });
      walk(s.id, depth + 1);
    }
  };
  walk(id, 0);
  return out;
}

/** 星系视图选中的单舰操作卡（拦截 / 曲速拦截） */
function refreshSmShipCard() {
  const box = document.getElementById('sm-ship-card');
  if (!box) return;
  const s = aiShips[smShipSel];
  // 仅星系视图显示；行星轨道视图由聚焦面板负责，银河视图没有舰船选择
  if (!s || smFocus || smLevel !== 'system') { box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  const nameEl = document.getElementById('sm-ship-name');
  if (nameEl) {
    nameEl.textContent = s.name;
    nameEl.style.color = shipRoleColor(s);
  }
  const info = document.getElementById('sm-ship-info');
  if (info) {
    const d = Math.hypot(s.pos[0] - env.p[0], s.pos[1] - env.p[1], s.pos[2] - env.p[2]);
    const role = s.def?.role === 'enemy' ? L('敌舰', 'Hostile') : L('友舰', 'Friendly');
    const kind = s.def?.kind === 'station' ? L('空间站', 'Station')
      : s.patrol ? L('巡逻', 'Patrol') : L('舰船', 'Ship');
    let txt = `${role} · ${kind} · ${L('距离', 'Dist')} ${fmtDist(d)}`;
    if (s.patrol) txt += ` · ${L('曲速', 'Warp')} ${s.patrol.warpFactor}`;
    if (s.def?.role === 'enemy') txt += ` · ${L('可拦截 / 曲速拦截', 'intercept / warp intercept')}`;
    info.textContent = txt;
  }
  const ic = document.getElementById('sm-ship-intercept');
  if (ic) { ic.disabled = false; ic.title = ''; }
  const wic = document.getElementById('sm-ship-warp-intercept');
  if (wic) wic.disabled = false;
}

function refreshSmFocusUi() {
  refreshSmShipCard();
  const box = document.getElementById('starmap-focus');
  if (!box) return;
  if (!smFocus || smLevel !== 'planet') {
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');

  const p = PROFILES[smFocus];
  const nameEl = document.getElementById('sm-focus-name');
  if (nameEl) nameEl.textContent = p?.name ?? smFocus;

  const list = shipsAround(smFocus);
  const roots = list.filter(({ s }) => !dockParentOf(s));   // 对接子舰折叠在母舰名下
  const countEl = document.getElementById('sm-ships-count');
  if (countEl) countEl.textContent = String(roots.length);

  const sel = aiShips[smShipSel];
  const inFocus = !!(sel && shipsAround(smFocus).some((x) => x.s === sel));
  const ic = document.getElementById('sm-focus-intercept');
  if (ic) ic.disabled = !inFocus;
  const wic = document.getElementById('sm-focus-warp-intercept');
  if (wic) wic.disabled = !inFocus;

  const makeRow = (s, i, { child = false, depth = 0, caret = '' } = {}) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.i = String(i);
    b.className = 'sm-ship-row' + (child ? ' sm-ship-child' : '') + (i === smShipSel ? ' on' : '');
    if (child) b.style.paddingLeft = `${8 + depth * 12}px`;
    const nm = document.createElement('b');
    nm.textContent = caret + s.short;
    nm.style.color = shipRoleColor(s);
    const ds = document.createElement('span');
    const d = Math.hypot(s.pos[0] - env.p[0], s.pos[1] - env.p[1], s.pos[2] - env.p[2]);
    ds.textContent = fmtDist(d);
    b.append(nm, ds);
    return b;
  };

  const wrap = document.getElementById('sm-ships');
  if (wrap) {
    const sig = `${smFocus}|${smShipSel}|${smDockExpanded}|${list.map(({ i }) => i).join(',')}`;
    if (wrap.dataset.sig !== sig) {
      // 成员或选中变化才重建（避免定时刷新把正在点击的按钮换掉）
      wrap.dataset.sig = sig;
      wrap.innerHTML = '';
      if (!roots.length) {
        const d = document.createElement('div');
        d.className = 'sm-empty';
        d.textContent = L('该星球轨道上暂无舰船', 'No ships in this planet\'s orbit');
        wrap.appendChild(d);
      }
      for (const { s, i } of roots) {
        const kids = dockDescendants(s.id);
        const expanded = kids.length > 0 && smDockExpanded === s.id;
        const b = makeRow(s, i, { caret: kids.length ? (expanded ? '▾ ' : '▸ ') : '' });
        b.addEventListener('click', () => {
          if (fleetAI?.isSelecting() && s.def?.role !== 'enemy') { fleetAI.toggleShip(s.id); return; }
          smDockExpanded = kids.length
            ? (smDockExpanded === s.id ? null : s.id)
            : null;
          if (!smDockExpanded) {
            const cur = aiShips[smShipSel];
            if (cur && dockRootOf(cur) === s) smShipSel = i;
          }
          smShipSel = i;
          refreshSmFocusUi();
          drawStarMap();
        });
        wrap.appendChild(b);
        if (expanded) {
          for (const { s: ch, i: ci, depth } of kids) {
            const cb = makeRow(ch, ci, { child: true, depth });
            cb.addEventListener('click', () => {
              if (fleetAI?.isSelecting() && ch.def?.role !== 'enemy') { fleetAI.toggleShip(ch.id); return; }
              smShipSel = ci;
              refreshSmFocusUi();
              drawStarMap();
            });
            wrap.appendChild(cb);
          }
        }
      }
    } else {
      for (const { s, i } of list) {
        const ds = wrap.querySelector(`[data-i="${i}"] span`);
        if (ds) {
          const d = Math.hypot(s.pos[0] - env.p[0], s.pos[1] - env.p[1], s.pos[2] - env.p[2]);
          ds.textContent = fmtDist(d);
        }
      }
    }
  }
}

function resetSystemView() {
  // 返回当前星系的系统视图（太阳系或六星系）
  smGotoSystem(smSystemId || 'sol');
}
document.getElementById('sm-focus-back').addEventListener('click', resetSystemView);
document.getElementById('sm-focus-warp').addEventListener('click', () => {
  if (!smFocus) return;
  selectTarget(smFocus);
  flashBanner(L(`曲速导航 · ${PROFILES[smFocus]?.name ?? smFocus}`, `Warp to · ${PROFILES[smFocus]?.name ?? smFocus}`));
});
document.getElementById('sm-focus-intercept').addEventListener('click', () => {
  const s = aiShips[smShipSel];
  if (!s) return;
  nav.target = null;
  nav.minDist = Infinity;
  nav.state = 'idle';
  updateStarStatus();
  autopilot.startIntercept(s);
  flashBanner(autopilot.mode === 'warp-intercept'
    ? L(`拦截 ${s.name} · 目标曲速巡航，转入曲速追击`, `Intercept ${s.name} · target at warp, switching to warp pursuit`)
    : L(`拦截航线 · ${s.name}`, `Intercept course · ${s.name}`));
  smPanel.classList.add('hidden');
  refreshSmFocusUi();
});
document.getElementById('sm-focus-warp-intercept').addEventListener('click', () => {
  const s = aiShips[smShipSel];
  if (!s) return;
  nav.target = null;
  nav.minDist = Infinity;
  nav.state = 'idle';
  updateStarStatus();
  buildStarMap();
  if (autopilot.startWarpIntercept(s)) {
    flashBanner(L(`曲速拦截 · ${s.name}`, `Warp intercept · ${s.name}`));
    smPanel.classList.add('hidden');
  }
  refreshSmFocusUi();
});
// 星系视图舰船卡：拦截 / 曲速拦截（与行星聚焦面板同一套自动驾驶逻辑）
document.getElementById('sm-ship-intercept')?.addEventListener('click', () => {
  const s = aiShips[smShipSel];
  if (!s) return;
  // 清掉星图曲速导航，避免 updateNav 与拦截的曲速追击互相覆盖限速/目标
  nav.target = null;
  nav.minDist = Infinity;
  nav.state = 'idle';
  updateStarStatus();
  autopilot.startIntercept(s);
  // 目标在曲速巡航时 startIntercept 会自动切入曲速追击，提示同步改为曲速追击
  flashBanner(autopilot.mode === 'warp-intercept'
    ? L(`拦截 ${s.name} · 目标曲速巡航，转入曲速追击`, `Intercept ${s.name} · target at warp, switching to warp pursuit`)
    : L(`拦截航线 · ${s.name}`, `Intercept course · ${s.name}`));
  smPanel.classList.add('hidden');
  refreshSmFocusUi();
});
document.getElementById('sm-ship-warp-intercept')?.addEventListener('click', () => {
  const s = aiShips[smShipSel];
  if (!s) return;
  nav.target = null;
  nav.minDist = Infinity;
  nav.state = 'idle';
  updateStarStatus();
  buildStarMap();
  if (autopilot.startWarpIntercept(s)) {
    flashBanner(L(`曲速拦截 · ${s.name}`, `Warp intercept · ${s.name}`));
    smPanel.classList.add('hidden');
  }
  refreshSmFocusUi();
});
document.getElementById('sm-ship-close')?.addEventListener('click', () => {
  smShipSel = -1;
  refreshSmFocusUi();
  drawStarMap();
  updateStarStatus();
});
document.getElementById('sm-ships-toggle').addEventListener('click', () => {
  const wrap = document.getElementById('sm-ships');
  wrap.classList.toggle('hidden');
  document.getElementById('sm-ships-toggle').classList.toggle('open', !wrap.classList.contains('hidden'));
});

// 测试钩子（星图聚焦 / 三级视图 / 截图自检）
window.__starmap = {
  focusPlanet, focusShip, selectTarget, resetSystemView, drawStarMap,
  showGalaxy: smGotoGalaxy,
  openSystem: smGotoSystem,
  openPlanet: smGotoPlanet,
  hits: () => smHits,
  state: () => ({
    focus: smFocus, sel: smShipSel, expanded: smDockExpanded,
    level: smLevel, system: smSystemId, planet: smPlanetId,
  }),
  nav: () => ({
    target: nav.target,
    state: nav.state,
    dist: nav.target ? distanceTo(nav.target) : Infinity,
    eta: navEtaRealSeconds(),
  }),
};

// ---------------- 输入
const keys = {
  pitchDown: false, pitchUp: false,
  rollLeft: false, rollRight: false,
  yawLeft: false, yawRight: false,
  // RCS 平移：↑↓ 上下 / ←→ 左右 / [ ] 前后
  rcsUp: false, rcsDown: false, rcsLeft: false, rcsRight: false,
  rcsFwd: false, rcsBack: false,
};

let timeAccel = 1;
// 时间倍率阶梯：= 加速，- 减速（菜单里也可直接输入任意值）
const TIME_SCALES = [0.1, 1, 10, 100, 300, 600, 1000, 10000, 100000];
function fmtTimeScale(v) {
  return (v < 1 ? v.toFixed(1) : v.toLocaleString('en-US')) + '×';
}
function setTimeScale(v) {
  timeAccel = Math.max(0.1, Math.min(100000, Number(v) || 1));
  updateTimeHud(effectiveTimeScale());
  opsMenu?.render();
}
function stepTimeScale(dir) {
  const next = dir > 0
    ? TIME_SCALES.find((v) => v > timeAccel + 1e-9)
    : [...TIME_SCALES].reverse().find((v) => v < timeAccel - 1e-9);
  if (next != null) setTimeScale(next);
}
// HUD 显示的是**生效**倍率：被星系内上限压住时标出来，否则玩家会以为设定没生效
let timeHudShown = '';
function updateTimeHud(eff) {
  const label = eff === timeAccel ? fmtTimeScale(timeAccel) : L(`${fmtTimeScale(eff)} 限`, `${fmtTimeScale(eff)} capped`);
  if (label === timeHudShown) return;
  timeHudShown = label;
  el.time.textContent = label;
}
el.time.textContent = fmtTimeScale(timeAccel);
timeHudShown = el.time.textContent;

const rig = new OrbitCameraRig(CONFIG.camera);

// ---------------- 数字键多级菜单（长期规范见 docs/ui-design.md）
let opsSoundOn = true;
function playOpsKey() {
  if (opsSoundOn) shipAudio.play('opsButton');
}
opsMenu = new OpsMenu({
  root: document.getElementById('ops-menu'),
  actions: {
    campaignApply: (id) => { void applyCampaignRuntime(id); },
    // 通信：呼叫（暂时只播音效）/ 红色警报开关（同 R 键）
    hail: () => {
      shipAudio.resume();
      shipAudio.play('hail', 0.9, 0.02);
      flashBanner(L('呼叫已发送（暂仅音效）', 'Hail sent (sound only)'));
      opsMenu.render();
    },
    redAlert: () => toggleRedAlert(),
    stop: () => { setRcsGear(0); setImpulseLevel(0); },
    mode: (m) => setImpulseMode(m),
    gear: (n) => setImpulseLevel(n),
    warpFactor: (v) => setWarpFactor(v),
    warpToggle: () => toggleWarp(),
    phaser: () => combat?.firePhaser(),
    pulse: () => combat?.firePulse(),
    torpedo: () => { combat?.onTorpedoDown(); combat?.onTorpedoUp(); },
    clearLock: () => combat?.clearLock(true),
    manualAim: () => combat?.toggleManualAim(),
    orbitStart: () => startOrbitAtKm(orbitSetKm),
    orbitAlt: (km) => {
      const o = CONFIG.orbit;
      orbitSetKm = Math.round(Math.max(o.minAlt_km, Math.min(o.maxAlt_km, Number(km) || o.defaultAlt_km)));
      opsMenu.render();
    },
    orbitStop: () => {
      if (isPinnedHold()) {
        flashBanner(L('定点锚泊中 · 无法脱离', 'Pinned in place · cannot release'));
        return;
      }
      autopilot.stopOrbit();
      opsMenu.render();
    },
    land: () => { autopilot.startLanding(); opsMenu.render(); },
    intercept: () => {
      const t = combat?.lock;
      if (!t) flashBanner(L('未锁定目标 · 在视野中点击飞船即可锁定', 'No target locked · click a ship in view to lock'));
      else autopilot.startIntercept(t);
      opsMenu.render();
    },
    warpIntercept: () => {
      const t = combat?.lock;
      if (!t) flashBanner(L('未锁定目标 · 在视野中点击飞船即可锁定', 'No target locked · click a ship in view to lock'));
      else {
        nav.target = null;
        nav.minDist = Infinity;
        nav.state = 'idle';
        updateStarStatus();
        buildStarMap();
        if (autopilot.startWarpIntercept(t)) flashBanner(L(`曲速拦截 · ${t.name}`, `Warp intercept · ${t.name}`));
      }
      opsMenu.render();
    },
    matchVel: () => { toggleVelSync(); },
    wormholeGo: () => {
      const site = wormholeSystem?.primarySite();
      if (!site) { flashBanner(L('附近没有虫洞', 'No wormhole nearby')); return; }
      autopilot.startWormhole(site);
      opsMenu.render();
    },
    dockSelect: (id) => { docking.selectTarget(id); opsMenu.render(); },
    dockPickMyPort: (index) => { docking.pickMyPort(index); opsMenu.render(); },
    dockStart: (port) => {
      const ok = docking.start(docking.menuTargetId, port);
      opsMenu.stack = ['main', 'dock'];
      opsMenu.render();
      return ok;
    },
    dockCancel: () => { docking.cancelApproach(); opsMenu.render(); },
    undock: () => {
      const t = docking.docked ? aiShips.find((s) => s.id === docking.docked.targetId) : null;
      const ok = docking.undock();
      // 解除对接后保持与目标同速/随动；先把可能残留的档位锁存归零，避免保持被立刻判成手动推进
      if (ok) {
        setRcsGear(0, true);
        if (t) engageVelHold(t, L('已解除对接 · 随动保持', 'Undocked · velocity hold'));
      }
      opsMenu.render();
      return ok;
    },
    undockChild: (id) => { docking.undockChild(id); opsMenu.render(); },
    switchTo: (id) => { switchPlayerTo(id); },
    // 顶栏数字菜单：按数量快速集结最近的 N 艘友舰 / 解散编队
    fleetRally: (n) => { fleetAI?.autoRally(n); },
    fleetDisband: () => { fleetAI?.disband(); },
    time: (v) => setTimeScale(v),
    camReset: () => resetCameraView(),
    cameraMode: () => toggleCameraMode(),
    interiorView: () => toggleInteriorView(),
    colliders: () => { if (colliderGroup) colliderGroup.visible = !colliderGroup.visible; },
    noseAxis: () => { if (axisLine) axisLine.visible = !axisLine.visible; },
    sound: () => { opsSoundOn = !opsSoundOn; },
    // 开发人员选项总开关（开启后显示冻结 AI / 保存场景 / 另存为世界 / 锁定友舰 / 帧率与布光按钮）
    toggleDev: (on) => {
      devOptionsOn = typeof on === 'boolean' ? on : !devOptionsOn;
      applyDevHudVisibility();
      opsMenu?.render();
    },
    // 开发页第 5 项：单独显示/隐藏左侧帧率行与顶栏「布光」按钮（只隐藏入口，布光面板快捷键 ` 仍可用）
    toggleDevHud: () => {
      devHudTools = !devHudTools;
      applyDevHudVisibility();
      opsMenu?.render();
    },
    // 是否允许锁定友舰（永久保存）
    allowLockFriendly: () => { combat?.setAllowLockFriendly(!combat.allowLockFriendly); opsMenu.render(); },
    // 强制友军交火（测试模式，默认关）：开火前（fleetAI/npcCombat）+ 伤害结算（combat）同时放行
    allowFriendlyFire: () => {
      const on = !combat?.allowFriendlyFire;
      combat?.setAllowFriendlyFire(on);
      if (fleetAI) fleetAI.allowFriendlyFire = on;
      if (npcCombat) npcCombat.allowFriendlyFire = on;
      if (on) flashBanner(L('⚠ 强制友军交火已开启（测试模式）', '⚠ Forced friendly fire ON (test mode)'));
      opsMenu.render();
    },
    // 【临时测试】一键把当前编队队友全部打残到舰体 10%（护盾清零，按正常受击流程长出燃烧斑）
    crippleFleet: () => {
      // 目标 = 玩家编队里的所有友舰（playerFleet），再加上星图手动选中的船
      const ids = fleetAI?.selectedIds?.();
      let n = 0;
      for (const s of aiShips) {
        if (!s) continue;
        if (!s.playerFleet && !(ids && ids.has(s.id))) continue;
        combat?.registerAiShip?.(s);   // 后加入的舰（生成/编队后才进 aiShips）可能还没有血量记录
        const hp = combat?.aiHealth?.get(s);
        if (!hp || hp.hull <= 0) continue;
        const maxHull = combat.aiMaxHealth?.get(s)?.hull ?? hp.hull;
        const hullDmg = Math.max(0, hp.hull - maxHull * 0.1);
        // _damage 的结算规则：舰体伤害只在「本次伤害打穿护盾」时生效（hull -= hullDmg + 溢出量），
        // 单独传 shieldDmg=hp.shield 刚好打空护盾、溢出为 0 → 舰体一点不掉。把舰体伤害叠进同一次结算里。
        combat.damageShip(s, hp.shield + hullDmg, 0, null, null, true);
        n++;
      }
      flashBanner(n
        ? L(`已把 ${n} 艘队友打残到舰体 10%`, `Crippled ${n} fleet ships to 10% hull`)
        : L('没有已编队的队友可打残', 'No fleet ships to cripple'));
      opsMenu.render();
    },
    // 一键导出日志：当前状态 + 燃烧/烟柱诊断 + 控制台日志 → 桌面文本文件（并自动在访达/资源管理器里定位）
    exportLog: async () => {
      try {
        const now = new Date();
        const lines = [];
        lines.push('=== Star Trek Deep Space 日志导出 ' + now.toLocaleString() + ' ===');
        lines.push(`world: ${activeWorldInfo?.name ?? ''} (${activeWorldInfo?.id ?? ''})`);
        lines.push(`ship: ${playerDef?.classId ?? ''} / ${playerDef?.name ?? ''}   interior=${interiorOn}   cameraMode=${cameraMode}`);
        lines.push(`screen: ${window.innerWidth}x${window.innerHeight} dpr=${window.devicePixelRatio}`);
        lines.push(`ua: ${navigator.userAgent}`);
        // 帧率采样（1.5 秒）
        const fps = await new Promise((res) => {
          let n = 0; const t0 = performance.now(); let last = t0, worst = 0;
          const tick = () => { const t = performance.now(); worst = Math.max(worst, t - last); last = t; n++;
            if (t - t0 < 1500) requestAnimationFrame(tick); else res({ avg: +(n / ((t - t0) / 1000)).toFixed(1), worstFrameMs: +worst.toFixed(1) }); };
          requestAnimationFrame(tick);
        });
        lines.push(`fps: avg=${fps.avg} worstFrameMs=${fps.worstFrameMs}`);
        // 舰船统计
        let total = 0, alive = 0, pf = 0, pfAlive = 0;
        for (const sh of aiShips ?? []) { if (!sh) continue; total++; if (!sh.dead) alive++; if (sh.playerFleet) { pf++; if (!sh.dead) pfAlive++; } }
        lines.push(`ships: total=${total} alive=${alive} playerFleet=${pf} (alive ${pfAlive})`);
        try { lines.push('renderer.info: ' + JSON.stringify(renderer?.info?.render ?? renderer?.info?.memory ?? null)); } catch {}
        // ---------------- 室内/渲染性能诊断（掉帧排查） ----------------
        try {
          lines.push('');
          lines.push('=== PERF DIAG (室内/室外掉帧定位) ===');
          lines.push(`interiorOn=${interiorOn} cameraMode=${cameraMode} interiorAvailable=${interiorAvailable()} interiorCarved=${!!interiorCarved} interiorLampMode=${interiorLampMode}`);
          lines.push(`fpsCap=${fpsCap} rendererSize=${renderer?.domElement?.width}x${renderer?.domElement?.height} pixelRatio=${renderer?.getPixelRatio?.()}`);
          lines.push(`camera: near=${camera?.near} far=${camera?.far} fov=${camera?.fov}`);
          lines.push(`lights: cab=${interiorCabLight?.intensity} warm=${interiorWarmLight?.intensity} white=${interiorWhiteLight?.intensity} fill=${interiorLampFill?.intensity} visiblePointLights=${[interiorCabLight, interiorWarmLight, interiorWhiteLight, interiorLampFill].filter((l) => l?.visible).length}`);

          // 逐帧环形缓冲统计（含室内/室外分组）
          const fr = __frameRing.slice();
          const stat = (arr) => {
            if (!arr.length) return null;
            const a = arr.slice().sort((x, y) => x - y);
            const p = (q) => +a[Math.min(a.length - 1, Math.round((a.length - 1) * q))].toFixed(1);
            const avg = a.reduce((s, v) => s + v, 0) / a.length;
            return {
              n: a.length, avgMs: +avg.toFixed(1), avgFps: +(1000 / avg).toFixed(1),
              p50: p(0.5), p95: p(0.95), p99: p(0.99), max: +a[a.length - 1].toFixed(1),
              over20: a.filter((v) => v > 20).length, over33: a.filter((v) => v > 33.3).length, over50: a.filter((v) => v > 50).length,
            };
          };
          lines.push(`frames(ring n=${fr.length}): all=${JSON.stringify(stat(fr.map((f) => f.dt)))}`);
          lines.push(`frames 室内=${JSON.stringify(stat(fr.filter((f) => f.interior === true).map((f) => f.dt)))}`);
          lines.push(`frames 室外=${JSON.stringify(stat(fr.filter((f) => f.interior === false).map((f) => f.dt)))}`);

          // 场景规模分项：区分「室内专属」与「全场」
          const sceneStat = (root, label) => {
            let meshes = 0, vis = 0, tris = 0, transp = 0, doubleSide = 0, inst = 0;
            const mats = new Set();
            root?.traverse?.((o) => {
              if (!o.isMesh) return;
              meshes++;
              if (o.isInstancedMesh) inst++;
              let v = true; for (let q = o; q; q = q.parent) if (q.visible === false) { v = false; break; }
              if (!v) return;
              vis++;
              const g = o.geometry;
              tris += (g?.index ? g.index.count / 3 : (g?.attributes?.position?.count ?? 0) / 3) * (o.isInstancedMesh ? o.count : 1);
              const mm = Array.isArray(o.material) ? o.material : [o.material];
              for (const m of mm) {
                if (!m || mats.has(m.uuid)) continue;
                mats.add(m.uuid);
                if (m.transparent) transp++;
                if (m.side === 2) doubleSide++;
              }
            });
            return `${label}: meshes=${meshes} visible=${vis} instanced=${inst} tris=${Math.round(tris)} mats=${mats.size} transparent=${transp} doubleSide=${doubleSide}`;
          };
          lines.push(sceneStat(scene, 'scene(all)'));
          lines.push(sceneStat(interiorGroup, 'interiorGroup'));
          lines.push(sceneStat(interiorCarved, 'interiorCarved'));
          lines.push(sceneStat(playerGroup, 'playerGroup'));
          try {
            const info = renderer?.info;
            lines.push(`renderer.info full=${JSON.stringify(info?.render)} memory=${JSON.stringify(info?.memory)} programs=${info?.programs?.length ?? '?'}`);
          } catch {}

          // 慢帧明细（最近 25 条 >25ms）
          const slow = fr.filter((f) => f.dt > 25).slice(-25);
          lines.push(`slowFrames(last ${slow.length}): ${JSON.stringify(slow)}`);
        } catch (e) { lines.push('PERF_DIAG_FAIL ' + (e?.message || e)); }
        // ---------------- 地形诊断（缺块 / 地形消失排查） ----------------
        try {
          lines.push('');
          lines.push('=== TERRAIN DIAG ===');
          let lsVal = '?';
          try { lsVal = localStorage.getItem('planetTerrainEnabled'); } catch {}
          lines.push(`terrainEnabled(main)=${isTerrainEnabled()} localStorage=${lsVal} PLANET_KEY=${PLANET_KEY}`);
          const workers = await probeTerrainWorkers(800);
          lines.push(`terrainWorkers(n=${workers.length}): ${JSON.stringify(workers)}`);
          let listed = 0;
          for (const [key, ps] of planets) {
            const snap = ps.diagSnapshot?.();
            if (!snap) continue;
            if (!(snap.started || snap.starting || snap.cache > 0 || key === PLANET_KEY)) continue;
            lines.push(`planet[${key}]: ${JSON.stringify(snap)}`);
            if (++listed >= 16) break;
          }
          lines.push('PLANET_KEY_TERRAIN_READY=' + (planets.get(PLANET_KEY)?.isEntryTerrainReady?.() ?? false));
        } catch (e) { lines.push('TERRAIN_DIAG_FAIL ' + (e?.message || e)); }
        lines.push('');
        const c = combat;
        if (c) {
          const hb = await import('./combat/hullBurn.js').catch(() => null);
          const camObj = c.camera ?? camera;
          try { camObj?.updateMatrixWorld?.(); } catch {}
          const fovTan = Math.tan(((camObj?.fov ?? 50) * Math.PI) / 360);
          const halfH = (window.innerHeight || 1080) * 0.5;
          let patchesTotal = 0, failDist = 0, failPx = 0, offscreen = 0, ok = 0;
          const near = [];
          for (const [frame, info] of c._burning ?? []) {
            let patches = [];
            try { patches = (hb?.getHullBurnPatches?.(frame) ?? (frame.userData?.__hullBurn ? [] : [])); } catch {}
            if (!Array.isArray(patches) || !patches.length) continue;
            try { frame.updateWorldMatrix?.(true, false); } catch {}
            const L = Math.max(1, info?.length_m || 300);
            for (const pt of patches) {
              patchesTotal++;
              const wp = pt.pos.clone().applyMatrix4(frame.matrixWorld);
              const dist = wp.length();
              if (dist > L * 180) { failDist++; continue; }
              const pxR = (pt.r / Math.max(1, dist)) / fovTan * halfH;
              if (pxR < 1.6) { failPx++; continue; }
              let ndc = null;
              try { const q = wp.clone().project(camObj); ndc = [q.x, q.y, q.z]; } catch {}
              if (ndc && (Math.abs(ndc[0]) > 1.35 || Math.abs(ndc[1]) > 1.35 || ndc[2] > 1)) { offscreen++; continue; }
              ok++;
              near.push({ cls: frame.userData?.__shipClass ?? frame.name ?? '', dist: +dist.toFixed(0), r: +pt.r.toFixed(1), pxR: +pxR.toFixed(1), puffs: pxR > 26 ? 76 : pxR > 9 ? 40 : 16, ndc: ndc ? ndc.map((v) => +v.toFixed(2)) : null });
            }
          }
          near.sort((a, b) => a.dist - b.dist);
          lines.push(`burn: burningShips=${c._burning?.size ?? 0} patches=${patchesTotal} pass=[ok=${ok} offscreen=${offscreen} far=${failDist} tooSmall=${failPx}]`);
          lines.push(`nearestQualifiedPatches: ${JSON.stringify(near.slice(0, 12))}`);
          lines.push(`camera: pos=${camObj?.position?.toArray?.().map((v) => +v.toFixed(1))} fov=${camObj?.fov}`);
        }
        lines.push('');
        lines.push('=== console logs (' + __logRing.length + ' lines, last 800) ===');
        for (const ln of __logRing.slice(-800)) lines.push(ln);
        const text = lines.join('\n');
        const res = await window.shipAPI?.exportLog?.(text);
        if (res?.ok) {
          flashBanner(L(`日志已导出：${res.path}`, `Log exported: ${res.path}`));
        } else {
          try { await navigator.clipboard.writeText(text); } catch {}
          flashBanner(L('导出失败，日志已复制到剪贴板', 'Export failed, log copied to clipboard'));
        }
        opsMenu.render();
      } catch (err) {
        flashBanner(L(`导出日志失败：${err?.message || err}`, `Export log failed: ${err?.message || err}`));
      }
    },
    // 游戏内并发光束上限（永久保存）
    salvoLimit: (v) => { combat?.setSalvoLimit(v); opsMenu.render(); },
    // 背景音乐：下一首 / 弹出音量滑块 / 打开 music 文件夹 / 重新扫描
    bgmNext: () => { void bgmPlayer.next(); opsMenu.render(); },
    bgmVolumeOpen: () => openBgmVolumePopup(),
    bgmOpenFolder: () => { window.musicAPI?.openFolder?.(); },
    bgmRefresh: () => { void bgmPlayer.refresh().then(() => opsMenu.render()); },
    // 开发人员选项：冻结 AI / 保存场景到当前世界（二次确认）/ 另存为世界
    toggleFreeze: () => setAiFrozenState(!aiFrozen, { announce: true }),
    saveCurrent: () => {
      if (worldSaveBusy) return;
      const now = performance.now();
      if (now < saveConfirmUntil) {
        saveConfirmUntil = 0;
        clearTimeout(saveConfirmTimer);
        void saveRuntimeScene('current');
        return;
      }
      saveConfirmUntil = now + 8000;
      clearTimeout(saveConfirmTimer);
      saveConfirmTimer = setTimeout(() => { saveConfirmUntil = 0; opsMenu.render(); }, 8000);
      opsMenu.render();
    },
    saveAs: () => openWorldSaveAsDialog(),
  },
  state: () => {
    const t = combat?.lock;
    // shipRoot 是相机相对坐标，与目标同一坐标系，距离等价于世界距离
    const d = t?.group ? shipRoot.position.distanceTo(t.group.position) : 0;
    return {
      impulseMode: env.impulseMode,
      impulseLevel: env.impulseLevel,
      impulseActive: env.impulseActive,
      braking: env.impulseBraking,
      rcsGear,
      pulseState: combat?.pulseState ?? 'idle',
      pulseEnergy: combat ? Math.round(combat.pulseEnergy) : 0,
      pulseCd: combat ? Math.max(0, combat.pulseCd) : 0,
      hasPhaser: combat?.hasPhaser ?? false,
      hasTorpedo: combat?.hasTorpedo ?? false,
      hasPulse: combat?.hasPulse ?? false,
      warpActive: env.warpActive,
      warpPending,
      warpFactor: env.warpFactor,
      timeAccel,
      lock: t ?? null,
      lockName: t?.name,
      lockDist: d,
      manualAim: combat?.manualAim ?? false,
      orbitHold: !!env.orbitHold,
      orbitPinned: !!env.orbitHold && env.orbitHold.omega === 0,
      orbitAltKm: env.orbitHold
        ? (env.orbitHold.R - (env.orbitHold.bodyR ?? R_PLANET)) / 1000 : 0,
      orbitSetKm,
      orbitBody: (() => {
        const nb = env.nearestBody();
        return String(nb.body?.profile?.name ?? nb.body?.key ?? L('星球', 'Planet')).split(' ')[0];
      })(),
      autoText: velSync ? L(`速度同步 · ${velSync.name}`, `Velocity sync · ${velSync.name}`) : autopilot.statusText,
      velSync: velSync ? { id: velSync.id, name: velSync.name } : null,
      cameraMode,
      wormhole: wormholeSystem?.menuState() ?? null,
      dock: docking.menuState(),
      switchOptions: docking.switchOptions(playerDef?.id),
      soundOn: opsSoundOn,
      redAlert: !!combat?.redAlertOn,
      bgm: {
        count: bgmPlayer.tracks.length,
        current: bgmPlayer.currentName,
        next: bgmPlayer.nextTrack?.name ?? '',
        volume: bgmPlayer.volume,
        playing: bgmPlayer.playing,
        loading: bgmPlayer.loading,
        error: bgmPlayer.error,
        dir: bgmPlayer.dir,
      },
      allowLockFriendly: !!combat?.allowLockFriendly,
      allowFriendlyFire: !!combat?.allowFriendlyFire,
      emitterMode: !!combat?.emitterMode,
      salvoLimit: combat?.salvoLimit ?? 1,
      salvoMaxPoints: combat?.maxSalvo() ?? 1,
      colliders: !!colliderGroup?.visible,
      noseAxis: !!axisLine?.visible,
      interior: { available: interiorAvailable(), on: interiorOn },
      dev: {
        enabled: !!devOptionsOn,
        hudTools: !!devHudTools,
        frozen: !!aiFrozen,
        saveConfirm: performance.now() < saveConfirmUntil,
        busy: !!worldSaveBusy,
        worldName: activeWorldInfo?.name ?? '',
      },
      campaign: {
        list: campaignList,
        active: !!campaignRuntime,
        activeId: currentCampaignId,
        name: campaignRuntime?.name ?? '',
        skipped: campaignRuntime?.skipped?.length ?? 0,
      },
    };
  },
});

window.__opsMenu = opsMenu;

// ---------------- 背景音乐音量滑块弹层（数字键 2 弹出；拖动实时试听，保存后持久化并消失）
const bgmVolPop = document.getElementById('bgm-vol-pop');
const bgmVolRange = document.getElementById('bgm-vol-range');
const bgmVolVal = document.getElementById('bgm-vol-val');
const bgmVolSave = document.getElementById('bgm-vol-save');
const bgmVolCancel = document.getElementById('bgm-vol-cancel');
let bgmVolPrev = null;

function openBgmVolumePopup() {
  if (!bgmVolPop) return;
  bgmVolPrev = bgmPlayer.volume;
  const pct = Math.round(bgmPlayer.volume * 100);
  bgmVolRange.value = String(pct);
  bgmVolVal.textContent = `${pct}%`;
  bgmVolPop.hidden = false;
  bgmVolRange.focus();
  opsMenu?.render();
}

function closeBgmVolumePopup() {
  if (!bgmVolPop || bgmVolPop.hidden) return;
  bgmVolPop.hidden = true;
  bgmVolPrev = null;
  bgmVolRange.blur();
  opsMenu?.render();
}

function saveBgmVolumePopup() {
  const pct = Math.max(0, Math.min(100, Number(bgmVolRange.value) || 0));
  bgmPlayer.setVolume(pct / 100, true);   // 永久保存
  closeBgmVolumePopup();
}

function cancelBgmVolumePopup() {
  if (bgmVolPrev != null) bgmPlayer.setVolume(bgmVolPrev, false);
  closeBgmVolumePopup();
}

bgmVolRange?.addEventListener('input', () => {
  const pct = Math.max(0, Math.min(100, Number(bgmVolRange.value) || 0));
  bgmVolVal.textContent = `${pct}%`;
  bgmPlayer.setVolume(pct / 100, false);  // 拖动实时试听，保存前不写入存储
});
bgmVolRange?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); saveBgmVolumePopup(); }
  else if (e.key === 'Escape') { e.preventDefault(); cancelBgmVolumePopup(); }
  e.stopPropagation();
});
bgmVolSave?.addEventListener('click', saveBgmVolumePopup);
bgmVolCancel?.addEventListener('click', cancelBgmVolumePopup);

// ---------------- 另存为世界：世界名输入弹窗
const worldSavePop = document.getElementById('world-save-pop');
const worldSaveTitle = document.getElementById('world-save-title');
const worldSaveName = document.getElementById('world-save-name');
const worldSaveHint = document.getElementById('world-save-hint');
const worldSaveOk = document.getElementById('world-save-ok');
const worldSaveCancel = document.getElementById('world-save-cancel');

function openWorldSaveAsDialog() {
  if (!worldSavePop || worldSaveBusy) return;
  worldSaveTitle.textContent = L('另存为世界', 'Save scene as world');
  worldSaveHint.textContent = L(
    '保存当前所有飞船的位置、姿态、速度、轨道、血量等状态；不会修改星球数据。',
    'Saves all ship positions, attitudes, velocities, orbits and health. Planet data is not modified.',
  );
  worldSaveName.placeholder = L('世界名称', 'World name');
  worldSaveOk.textContent = L('保存', 'Save');
  worldSaveCancel.textContent = L('取消', 'Cancel');
  worldSaveName.value = activeWorldInfo?.name ? `${activeWorldInfo.name} 副本` : '';
  worldSavePop.hidden = false;
  setTimeout(() => { worldSaveName.focus(); worldSaveName.select(); }, 0);
}

function closeWorldSaveAsDialog() {
  if (worldSavePop) worldSavePop.hidden = true;
}

function submitWorldSaveAs() {
  const name = String(worldSaveName?.value ?? '').trim().slice(0, 40);
  if (!name) {
    worldSaveHint.textContent = L('请输入世界名称', 'Please enter a world name');
    worldSaveName?.focus();
    return;
  }
  if (worldSaveBusy) return;
  closeWorldSaveAsDialog();
  void saveRuntimeScene('new', name);
}

worldSaveName?.addEventListener('keydown', (e) => {
  e.stopPropagation();
  if (e.key === 'Enter') { e.preventDefault(); submitWorldSaveAs(); }
  else if (e.key === 'Escape') { e.preventDefault(); closeWorldSaveAsDialog(); }
});
worldSaveOk?.addEventListener('click', submitWorldSaveAs);
worldSaveCancel?.addEventListener('click', closeWorldSaveAsDialog);
worldSavePop?.addEventListener('mousedown', (e) => {
  if (e.target === worldSavePop) closeWorldSaveAsDialog();
});

// 程序化影片 / 开场动画导演（boot 内创建；CONFIG.cinematics.enabled=false 时保持 null）
let cinematic = null;
let returnToStartAfterCinematic = false;   // 从开始界面「游戏开场/放映」进入：片头播完回主页面而不是进游戏
const NO_INPUT = location.search.includes('noinput');
window.addEventListener('keydown', (e) => {
  if (e.key === 'Shift') shiftHeld = true;
  // 影片模式：按键全部交给导演（Esc 退出 / R 重播 / 空格暂停 / ←→ 跳转），不落到游戏操作
  // F12/F5 与带 ⌘/⌃/⌥ 的系统快捷键仍交给浏览器（方便开 DevTools）
  const cineBrowserKey = e.key === 'F12' || e.key === 'F5' || e.metaKey || e.ctrlKey || e.altKey;
  if (!cineBrowserKey && cinematic?.onKeyDown(e)) { e.preventDefault(); return; }
  if (cinematic?.active) return;
  if (NO_INPUT || e.repeat) return;
  if (playerDead) return;                    // 本舰已被摧毁：等待接管/退出
  // 输入框内不拦截按键（星图搜索）
  const tag = e.target?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') return;
  // 带 ⌘/⌃/⌥ 的组合键是系统或输入法快捷键（如 ⌘C 复制、⌘V 粘贴），不能当游戏按键，
  // 否则 ⌘C 会被当成“按了 C 键”切到室内视角
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  shipAudio.resume();                 // 浏览器自动播放策略：首次按键后才允许出声
  bgmPlayer.resume();
  const k = e.key.toLowerCase();
  // 背景音乐音量滑块弹层打开时：Esc 取消 / Enter 保存，其余按键不传给游戏（滑块自身方向键仍生效）
  if (bgmVolPop && !bgmVolPop.hidden) {
    if (k === 'escape') cancelBgmVolumePopup();
    else if (k === 'enter') saveBgmVolumePopup();
    return;
  }
  if (worldSavePop && !worldSavePop.hidden) {
    if (k === 'escape') closeWorldSaveAsDialog();
    return;
  }
  // 室内第一人称（无人物模型）：U 切换解锁/锁定（解锁后不用按住任何键即可走动，再按锁定）；
  // 只有处于解锁的第一人称移动状态时 WASD/方向键/N-M 才拦截给室内走动（Shift 加速）；
  // 未解锁 / 已按 U 退出第一人称移动时，WASD、方向键等照常控制飞船，不受室内模式影响。
  // 连按 3 次 U 复位室内视角/位移并锁定。
  if (interiorOn && interiorAvailable()) {
    if (k === 'shift') return;
    if (k === 'u') {
      e.preventDefault();
      const now = performance.now();
      if (now < interiorUIgnoreUntil) return;
      if (now - interiorULast <= 600) interiorUCount += 1;
      else interiorUCount = 1;
      interiorULast = now;
      if (interiorUCount >= 3) {
        interiorUCount = 0;
        interiorUIgnoreUntil = now + 700;   // 复位后连点余波不再触发
        interiorMove.offset.set(0, 0, 0);
        setInteriorLook(0, 0);
        interiorBob.phase = 0;
        interiorBob.amp = 0;
        interiorMove.active = false;
        interiorMove.held.clear();
        stopInteriorPointerLook();
        flashBanner(L('室内视角已复位并锁定', 'Interior view reset & locked'));
      } else {
        interiorMove.active = !interiorMove.active;
        if (interiorMove.active) {
          startInteriorPointerLook();       // 隐藏鼠标、指针锁定：直接移动鼠标转视角（第一人称）
          flashBanner(L('室内移动已解锁 · 移动鼠标环视 · WASD 走动 · N/M 上下 · Shift 加速 · U 锁定', 'Interior unlocked · move mouse to look · WASD walk · N/M up/down · Shift fast · U lock'));
        } else {
          interiorMove.held.clear();
          stopInteriorPointerLook();        // 锁定并恢复光标
          flashBanner(L('室内移动已锁定 · 恢复正常飞船操控', 'Interior move locked · ship controls active'));
        }
      }
      return;
    }
    if (interiorMove.active) {
      const moveKeys = k === 'arrowup' || k === 'arrowdown' || k === 'arrowleft' || k === 'arrowright'
        || k === 'w' || k === 'a' || k === 's' || k === 'd'
        || k === 'n' || k === 'm';
      if (moveKeys) {
        if (k.startsWith('arrow')) e.preventDefault();
        interiorMove.held.add(k);
        return;
      }
    }
  }
  // 出舱步行模式：WASD 走小人 · F 登舰 · 数字键选附近飞船；不再触发飞船按键与数字菜单
  if (onFoot) {
    if (k === 'w' || k === 'a' || k === 's' || k === 'd') {
      foot.keys[k] = true;
      return;
    }
    if (k === 'i') {                       // 小人第一人称/第三人称切换（只在出舱步行状态生效）
      e.preventDefault();
      toggleFootFirstPerson();
      return;
    }
    if (k === 'f') {
      e.preventDefault();
      const cands = footNearbyShips();
      if (cands.length) boardFootTarget(cands[0]);
      return;
    }
    if (k.length === 1 && k >= '1' && k <= '9') {
      const cands = footNearbyShips();
      const c = cands[Number(k) - 1];
      if (c) boardFootTarget(c);
      return;
    }
    return;
  }
  if (k === 'f') {
    // F：牵引光束开关（已开启就直接关；未开启时锁定目标或手动瞄准指到目标才开启）。
    // 没有目标且在贴地状态时仍保留原出舱功能（空中无目标则提示无法开启，不触发下船）。
    if (tractorBeam && tractorBeam.active) {
      e.preventDefault();
      tractorBeam.toggle();
      return;
    }
    if (tractorBeam && tractorBeam.resolveTarget()) {
      e.preventDefault();
      tractorBeam.toggle();
      return;
    }
    if (!(env.groundContact || env.altitude < 3)) {
      e.preventDefault();
      flashBanner(L('未锁定目标（或手动瞄准目标），无法开启牵引光束', 'No locked target (or manual-aim target) — cannot engage tractor beam'));
      return;
    }
    e.preventDefault();
    disembark();
    return;
  }
  // 按键音效只在数字键上播放（其余快捷键不出声）
  if (k.length === 1 && k >= '0' && k <= '9') playOpsKey();
  // 数字键多级菜单优先（数字进入 / 0 返回 / 录入退格 / Z 确认 / Esc 取消）
  if (opsMenu.handleKey(k)) return;
  // 手动姿态/推力输入 = 取消拦截自动驾驶（交给玩家）；高速模式下 O/L 是档位键
  const rcsKey = k === 'arrowup' || k === 'arrowdown' || k === 'arrowleft' || k === 'arrowright'
    || k === '[' || k === ']';
  const thrustManual = rcsKey || ((k === 'o' || k === 'l') && env.impulseMode !== 'high');
  // 曲速伴飞中：O/L 档位与 RCS 键 = 在曲速速度上叠加脉冲微调，不取消曲速拦截
  const warpEscort = autopilot.mode === 'warp-intercept' && autopilot.wi?.phase === 'formation';
  const escortThrottle = warpEscort && (k === 'o' || k === 'l' || rcsKey);
  const manualKey = 'wsadkp'.includes(k) || thrustManual;
  if (manualKey) {
    // 自动对接中按飞行键 = 中止对接；已停靠时锁住飞行键
    if (docking.isApproaching) {
      docking.cancelApproach();
      opsMenu.render();
    } else if (docking.isDocked) {
      flashBanner(L('已停靠 · 菜单 5 → 1 解除对接', 'Docked · menu 5 → 1 to undock'));
      return;
    }
  }
  if (manualKey && !escortThrottle && (autopilot.mode.startsWith('intercept')
    || autopilot.mode === 'warp-intercept' || autopilot.mode === 'wormhole' || autopilot.mode === 'landing')) {
    autopilot.cancel();
    refreshSmFocusUi();
  }
  // 手动推力 = 脱离自动驾驶轨道转移 / 圆轨道保持
  if (thrustManual && autopilot.mode === 'orbit-transfer') {
    autopilot.abort();
    opsMenu.render();
  }
  // 定点锚泊（omega=0）不受手动推力影响，避免误触解除后掉入引力
  if (thrustManual && env.orbitHold && env.orbitHold.omega !== 0) {
    env.stopOrbitHold();
    opsMenu.render();
  }
  if (k === 'z') {
    // 曲速拦截/伴飞中按 Z = 脱离，而不是再次启动曲速
    if (autopilot.mode === 'warp-intercept') {
      autopilot.cancel();
      autopilot.stopOrbit();
      flashBanner(L('已脱离曲速拦截', 'Warp intercept released'));
      refreshSmFocusUi();
      return;
    }
    if (autopilot.active) {
      autopilot.cancel();
      autopilot.stopOrbit();
      refreshSmFocusUi();
    }
    toggleWarp();
  }
  else if (k === 'b') setImpulseMode(env.impulseMode === 'high' ? 'normal' : 'high');
  else if (k === 'e') {
    e.preventDefault();
    combat?.onTorpedoDown();
  }
  else if (k === 'v') setImpulseLevel(env.impulseActive || env.impulseBraking ? 0 : (env.impulseLevel > 0 ? env.impulseLevel : 1));
  else if (e.code === 'Space' || k === ' ') {
    e.preventDefault();
    if (combat) {
      combat.phaserHeld = true;   // 按住不放：冷却结束后自动连续开火
      combat.firePhaser();
    }
  }
  else if (k === 'r') toggleRedAlert();
  else if (k === 'x') combat?.toggleCloak();
  else if (k === 'h') combat?.togglePlayerShield();
  else if (k === 'm') toggleVelSync();
  else if (k === 'n') {
    if (combat) {
      const on = combat.toggleManualAim();
      flashBanner(on
        ? L('手动瞄准 · 开启 · 武器朝光标方向射击', 'Manual aim · on · weapons fire toward the cursor')
        : L('手动瞄准 · 关闭', 'Manual aim · off'));
    }
  }
  else if (k === '`' || k === '·') {
    combat?.clearLock(true);
  }
  else if (k === 'o') {
    if (warpEscort) setRcsGear(rcsGear + 1);
    else if (env.impulseMode === 'high') stepImpulse(+1);
    else setRcsGear(rcsGear + 1);
  }
  else if (k === 'l') {
    if (warpEscort) setRcsGear(rcsGear - 1);
    else if (env.impulseMode === 'high') stepImpulse(-1);
    else setRcsGear(rcsGear - 1);
  }
  else if (k === 'w') keys.pitchDown = true;
  else if (k === 's') keys.pitchUp = true;
  else if (k === 'a') keys.rollLeft = true;
  else if (k === 'd') keys.rollRight = true;
  else if (k === 'k') keys.yawLeft = true;
  else if (k === 'p') keys.yawRight = true;
  else if (k === 'q') combat?.firePulse();
  else if (k === 'arrowup') { e.preventDefault(); keys.rcsUp = true; }
  else if (k === 'arrowdown') { e.preventDefault(); keys.rcsDown = true; }
  else if (k === 'arrowleft') { e.preventDefault(); keys.rcsLeft = true; }
  else if (k === 'arrowright') { e.preventDefault(); keys.rcsRight = true; }
  else if (k === '[' || e.code === 'BracketLeft') { e.preventDefault(); keys.rcsFwd = true; }
  else if (k === ']' || e.code === 'BracketRight') { e.preventDefault(); keys.rcsBack = true; }
  else if (k === '/' || e.code === 'Slash') resetCameraView();
  else if (k === 'g' && interiorOn && interiorAvailable()) {
    // 室内视角：G 在多个预设相机间循环切换（室外仍是船头轴线调试显示）
    cycleInteriorCamera();
  }
  else if (k === 'g' && axisLine) axisLine.visible = !axisLine.visible;
  else if (k === 'i') {
    // 室内 / 室外视角切换（曲速中也可直接切，不会打断曲速；停曲速用 Z）
    toggleInteriorView();
  }
  else if (k === 'c') {
    // 一键导出日志（含室内/室外掉帧诊断），写到桌面并自动定位
    e.preventDefault();
    void opsMenu?.actions?.exportLog?.();
  }
  else if (k === '=' || k === '+') stepTimeScale(+1);
  else if (k === '-' || k === '_') stepTimeScale(-1);
});

window.addEventListener('keyup', (e) => {
  if (e.key === 'Shift') shiftHeld = false;
  const k = e.key.toLowerCase();
  // 只有第一人称移动解锁时（或该键正被室内走动持有）才把 keyup 拦给室内；否则放行给飞船按键正常松开
  if (interiorOn && interiorAvailable() && (interiorMove.active || interiorMove.held.has(k))
    && (k === 'arrowup' || k === 'arrowdown' || k === 'arrowleft' || k === 'arrowright'
      || k === 'w' || k === 'a' || k === 's' || k === 'd'
      || k === 'n' || k === 'm' || k === 'u' || k === 'shift')) {
    interiorMove.held.delete(k);
    return;
  }
  if (onFoot && (k === 'w' || k === 'a' || k === 's' || k === 'd')) { foot.keys[k] = false; return; }
  if (k === 'e') combat?.onTorpedoUp();
  else if (e.code === 'Space' || k === ' ') combat?.onPhaserUp();
  else if (k === 'w') keys.pitchDown = false;
  else if (k === 's') keys.pitchUp = false;
  else if (k === 'a') keys.rollLeft = false;
  else if (k === 'd') keys.rollRight = false;
  else if (k === 'k') keys.yawLeft = false;
  else if (k === 'p') keys.yawRight = false;
  else if (k === 'arrowup') keys.rcsUp = false;
  else if (k === 'arrowdown') keys.rcsDown = false;
  else if (k === 'arrowleft') keys.rcsLeft = false;
  else if (k === 'arrowright') keys.rcsRight = false;
  else if (k === '[' || e.code === 'BracketLeft') keys.rcsFwd = false;
  else if (k === ']' || e.code === 'BracketRight') keys.rcsBack = false;
});

window.addEventListener('blur', () => {
  keys.pitchDown = keys.pitchUp = keys.rollLeft = keys.rollRight = keys.yawLeft = keys.yawRight = false;
  keys.rcsUp = keys.rcsDown = keys.rcsLeft = keys.rcsRight = false;
  keys.rcsFwd = keys.rcsBack = false;
  foot.keys = { w: false, a: false, s: false, d: false };
  interiorMove.held.clear();
  shiftHeld = false;
  stopInteriorPointerLook();
  combat?.onPhaserUp();
  combat?.onTorpedoUp();
});

// 左键拖动 = 环绕相机（不影响飞船）；滚轮 = 调距
// 星图 / HUD 面板上的鼠标操作不传给 3D 相机（拖动星图时飞船视角保持不动）
const isUiEvent = (e) => !!(e.target && e.target.closest && e.target.closest('#starmap, #ops-menu, #ops-col, #foot-bar, #start-screen, #death-screen'));
let dragging = false;
let pressAt = null;
let sawPressed = false;
let lastMouse = { x: 0, y: 0 };
window.addEventListener('mousedown', (e) => {
  if (cinematic?.active) return;
  if (NO_INPUT || playerDead || e.button !== 0 || isUiEvent(e)) return;
  if (interiorOn && interiorAvailable() && interiorMove.active) return;   // 室内第一人称环视中：点击不拖动/不开火
  shipAudio.resume();
  bgmPlayer.resume();
  dragging = true;
  pressAt = { x: e.clientX, y: e.clientY };
  sawPressed = (e.buttons & 1) === 1;
  lastMouse = { x: e.clientX, y: e.clientY };
});
window.addEventListener('mouseup', (e) => {
  if (cinematic?.active) { dragging = false; pressAt = null; return; }
  if (e.button !== 0) return;
  // 只有"按下后没怎么移动"的干净点击才算锁定；拖动永远是拖动（步行模式下不触发舰载武器点击）
  if (!onFoot && dragging && pressAt && Math.hypot(e.clientX - pressAt.x, e.clientY - pressAt.y) < 5) {
    combat?.handleClick(e.clientX, e.clientY);
  }
  dragging = false;
  pressAt = null;
});
window.addEventListener('mouseleave', () => { dragging = false; pressAt = null; });
window.addEventListener('blur', () => { dragging = false; pressAt = null; });
window.addEventListener('mousemove', (e) => {
  if (cinematic?.active) return;
  if (NO_INPUT) return;
  combat?.onPointerMove(e.clientX, e.clientY);
  if (interiorOn && interiorAvailable() && interiorMove.active) {
    // U 解锁后的第一人称环视：光标已隐藏（优先指针锁定），直接移动鼠标即转视角，无需按住左键
    const sens = interiorLookSensRadPerPx();
    interiorLook.yaw -= (e.movementX ?? 0) * sens;
    interiorLook.pitch = clampInteriorLookPitch(interiorLook.pitch - (e.movementY ?? 0) * sens);
    return;
  }
  if (!dragging) return;
  // 视角拖动任何时候都允许（包括虫洞管道内）——不再因穿越而锁视角
  // 在窗口外松开左键时收不到 mouseup：靠 buttons 判断，避免"没按键也在转视角"
  if (e.buttons & 1) sawPressed = true;
  else if (sawPressed) { dragging = false; pressAt = null; return; }
  const dx = e.clientX - lastMouse.x;
  const dy = e.clientY - lastMouse.y;
  lastMouse = { x: e.clientX, y: e.clientY };
  if (interiorOn && interiorAvailable()) {
    // 室内环视：鼠标往左滑 = 视角往左转，往右同理；上下也是拖动方向就是视线方向
    const sens = interiorLookSensRadPerPx();
    interiorLook.yaw -= dx * sens;
    interiorLook.pitch = clampInteriorLookPitch(interiorLook.pitch - dy * sens);
    return;
  }
  if (onFoot) {
    // 步行模式：环绕小人的视角（俯仰限幅，避免钻到地下）
    const sens = CONFIG.camera.dragYawSensitivity_degPerPx * Math.PI / 180;
    foot.camYaw -= dx * sens;
    foot.camPitch = Math.max(-1.45, Math.min(1.48, foot.camPitch + dy * sens));
    return;
  }
  rig.drag(dx, dy);
});
window.addEventListener('wheel', (e) => {
  if (isUiEvent(e)) return;        // 星图/面板内滚动不缩放飞船镜头
  e.preventDefault();
  if (cinematic?.active) return;
  if (NO_INPUT) return;
  // 缩放任何时候都允许（包括虫洞管道内）
  if (interiorOn && interiorAvailable()) {
    // 室内：滚轮就是正常的第一人称视野缩放（往里滚 = 拉近），目标值交给 placeInteriorCamera 平滑趋近
    interiorFovTarget = clampInteriorFov(interiorFovTarget * Math.exp(e.deltaY * 0.0008));
    return;
  }
  if (onFoot) {
    foot.camDist = Math.max(0.05, Math.min(1e6, foot.camDist * Math.exp(e.deltaY * 0.0008)));
    return;
  }
  rig.zoom(e.deltaY);
}, { passive: false });

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  if (renderer) renderer.setSize(window.innerWidth, window.innerHeight);
});

// ---------------- 相机：第三人称追尾（正后方 800 m，朝向与船头一致）
// 星系尺度下（1e18 m）Vector3 的 f32 精度只有 1e11 m，必须用 f64 存相机世界坐标；
// 场景仍然相机相对渲染（相机在原点），所有天体用 f64 相减后再放到网格上。
class WorldPos {
  constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
  clone() { return new WorldPos(this.x, this.y, this.z); }
  copy(v) { this.x = v.x; this.y = v.y; this.z = v.z; return this; }
  set(x, y, z) { this.x = x; this.y = y; this.z = z; return this; }
  add(v) { this.x += v.x; this.y += v.y; this.z += v.z; return this; }
  addScaledVector(v, s) { this.x += v.x * s; this.y += v.y * s; this.z += v.z * s; return this; }
}
const camWorld = new WorldPos();
const _shipWorld = new WorldPos();
// 渲染相机帧：anchor=飞船世界坐标（f64），xyz=相机相对飞船的偏移（小量，全精度）。
// 1e18 m 处绝对坐标 ULP≈128 m，camWorld=船+偏移 会被量化成 128 m 台阶；
// 所有渲染定位必须用 (世界坐标 - anchor) - 偏移 两段精确减法，否则拖动视角画面来回跳。
// 渲染相机帧：anchor=飞船所在天体中心（常量，f64），xyz=相机相对该中心的偏移，
// sxyz=飞船相对该中心的偏移，pxyz=飞船相对相机的偏移（= -相机小偏移，永远精确）。
// 舰体/座舱必须用 pxyz 摆放：星系间曲速时相对偏移可达 1e17~1e18，
// 用 s-x 相减会重新引入 64~2048 m 量化 → 船体和舱内视角一直抖。
const camRender = {
  ax: 0, ay: 0, az: 0,
  x: 0, y: 0, z: 0,
  sx: 0, sy: 0, sz: 0,
  px: 0, py: 0, pz: 0,
};
const _lookFrom = new Vector3();
const _lookTo = new Vector3();
const lookMat = new Matrix4();
const camForward = new Vector3();
const camRight = new Vector3();
const camUp = new Vector3();
const camUpW = new Vector3();
const shakeQ = new Quaternion();
const shakeAxis = new Vector3();
const camFollowQ = new Quaternion();    // 延迟跟随模式下的相机姿态
let camFollowInit = false;
// 不跟随姿态：和刚性跟随同一套绕船环绕（拖拽绕船转、永远看向飞船、跟船平移），
// 但环绕参考姿态 freeOrbitQ 在切入瞬间冻结，飞船转动/滚转/翻转时它不跟着乘飞船四元数 → 镜头不跟船转。
// 拖拽增量单独按「飞船当前姿态的轴」（船体 up/right）去旋转 freeOrbitQ → 船转 90°/180° 后左右拖拽方向依然正确。
let freeOrbitQ = null;
let freeLastYaw = 0;
let freeLastPitch = 0;
const _axisX = new Vector3(1, 0, 0);
const _axisY = new Vector3(0, 1, 0);
const _freeQA = new Quaternion();
const _freeQB = new Quaternion();
const _freeUp = new Vector3();
const _freeRight = new Vector3();
const _freeViewDir = new Vector3();
const _freeLocalFrame = { dir: new Vector3(0, 0, -1), up: new Vector3(0, 1, 0) };
/** 切入不跟随姿态：把当前「船姿 × 当前 yaw/pitch」冻结成环绕基准（与刚性画面完全一致） */
function initFreeOrbit(shipQ) {
  _freeQA.setFromAxisAngle(_axisY, rig.yaw);
  _freeQB.setFromAxisAngle(_axisX, rig.pitch);
  freeOrbitQ = (freeOrbitQ || new Quaternion()).copy(shipQ).multiply(_freeQA).multiply(_freeQB);
  freeLastYaw = rig.yaw;
  freeLastPitch = rig.pitch;
}
let camGroundT = 1;                     // 旧版相机贴地夹取比例（保留变量兼容，当前不再缩放吊臂）
let camGroundLastH = [0, 0, 1];         // 相机贴地限位用的上一水平方位（极端正下方时兜底）
let camFovDeg = CONFIG.camera.fovDeg;
const _camTmp = new Vector3();
const _camOff = new Vector3();
const _camRelArr = [0, 0, 0];          // 复用：相机相对偏移（避免每帧 new 数组）
const _camFwdArr = [0, 0, 0];          // 复用：相机视线方向

// ---------------- 舰桥内饰 / 室内视角（I 键切换）
const _interiorQ = new Quaternion();
const _lookQ = new Quaternion();
const _lookMoveQ = new Quaternion();
const _interiorMoveQ = new Quaternion();
const _imiF = new Vector3();
const _imiR = new Vector3();

// ---------------- 室内第一人称视角参数（坐姿眼高由舰桥模型自动归一化，见 interiorView.js） ----------------
const INTERIOR_D2R = Math.PI / 180;
const interiorFovMin = () => CONFIG.camera.interiorFovMinDeg ?? 22;
const interiorFovMax = () => CONFIG.camera.interiorFovMaxDeg ?? 72;
const clampInteriorFov = (v) => Math.max(interiorFovMin(), Math.min(interiorFovMax(), v));
const clampInteriorLookPitch = (p) => Math.max(
  (CONFIG.camera.interiorPitchMin_deg ?? -38) * INTERIOR_D2R,
  Math.min((CONFIG.camera.interiorPitchMax_deg ?? 55) * INTERIOR_D2R, p));
/** 鼠标环视灵敏度（rad/px）：基准 FOV 下的灵敏度 × 当前 FOV / 基准 FOV（拉近后转得更细） */
function interiorLookSensRadPerPx() {
  const base = CONFIG.camera.interiorFovDeg ?? 50;
  const deg = CONFIG.camera.interiorLookSensitivity_degPerPx ?? 0.22;
  return deg * INTERIOR_D2R * (interiorFov / Math.max(1, base));
}
/** 直接设置视角（复位 / 调试入口）：目标与平滑显示值同时落位 */
function setInteriorLook(yaw, pitch) {
  interiorLook.yaw = yaw;
  interiorLook.pitch = clampInteriorLookPitch(pitch);
  interiorLook.curYaw = interiorLook.yaw;
  interiorLook.curPitch = interiorLook.pitch;
}
/** 设置室内视野角（snap=true 立即生效；false 由 placeInteriorCamera 平滑趋近） */
function setInteriorFov(v, snap = true) {
  interiorFovTarget = clampInteriorFov(v);
  if (snap) interiorFov = interiorFovTarget;
}

/** 当前舰是否用「飞船模型自带内饰」：不加载独立内饰模型，直接把相机放进船模内部 */
function interiorBuiltIn() {
  return playerDef?.interior?.configured === true && playerDef.interior.source === 'hull';
}

function interiorAvailable() {
  if (playerDef?.interior?.configured !== true) return false;
  return interiorBuiltIn() || !!interiorGroup;
}

/** 舰体模型根节点（几何都在它下面，挖空时整体替换显示） */
function hullModelRoot(group) {
  return group?.children?.find((c) => c.name === 'modelRot') ?? null;
}

/**
 * 室内 / 室外只切显示：室外 = 原始舰体（内饰与挖空结果都隐藏），
 * 室内 = 内饰 + 挖空后的舰体（保证从舰桥窗户往前能看出去）。
 */
function applyInteriorScene(on) {
  const modelRot = hullModelRoot(playerGroup);
  // 附加模型（机库/室内模块等）按各自的显示时机切换：
  // visibility='always'（默认）一直显示；'interior' 仅室内视角显示（室外藏起来）
  const attachRoot = playerGroup?.children?.find((c) => c.name === 'shipAttachments');
  if (attachRoot) {
    attachRoot.visible = true;
    for (const c of attachRoot.children) {
      const vis = c.userData?.attachVisibility === 'interior' ? 'interior' : 'always';
      c.visible = vis === 'interior' ? on : true;
    }
  }
  if (interiorGroup) interiorGroup.visible = on;
  if (interiorCarved) interiorCarved.visible = on;
  // 有挖空结果时（内饰挖空或附件推子挖空）：室内用挖空后的舰体替换原舰体，室外显示原舰体；
  // 没有挖空结果时原舰体一直显示（自带内饰的船模本身就是内饰，进室内不能收起来）
  if (modelRot) modelRot.visible = interiorCarved ? !on : true;
}

// 室内视角距离裁剪：仅对“仅室内显示”的附加模型生效。按相机到附件包围盒的距离判断，
// 不在房间内/附近（超出余量）就隐藏——这些室内房间模型单个可达 50 万~70 万三角、几千个网格，
// 站在舰桥时完全用不到，没必要整帧渲染。模型本身不做任何减面/删减，走近或飞到跟前自动显示。
const INTERIOR_ATTACH_CULL_MARGIN_M = 6;
function updateInteriorAttachmentCulling(camLocal) {
  if (!interiorOn || !camLocal || !playerGroup) return;
  const attachRoot = playerGroup.children?.find((c) => c.name === 'shipAttachments');
  if (!attachRoot) return;
  const marginSq = INTERIOR_ATTACH_CULL_MARGIN_M * INTERIOR_ATTACH_CULL_MARGIN_M;
  const hull = playerGroup?.userData?.hullLocalBox;
  for (const c of attachRoot.children) {
    const b = c.userData?.attachBounds;
    if (!b || !b.min || !b.max) { c.visible = true; continue; }
    const isInteriorOnly = c.userData?.attachVisibility === 'interior';
    // 仅室内显示附件始终参与距离裁剪；always 附件只有当包围盒中心位于舰体内部时，
    // 才在室内远离该房间时隐藏（例如银河级的主穿梭机库 38 万三角 / 76 材质），室外始终显示不受影响。
    let cullable = isInteriorOnly;
    if (!cullable && hull && hull.min && hull.max) {
      const cx = (b.min.x + b.max.x) * 0.5, cy = (b.min.y + b.max.y) * 0.5, cz = (b.min.z + b.max.z) * 0.5;
      cullable = cx >= hull.min[0] && cx <= hull.max[0] && cy >= hull.min[1] && cy <= hull.max[1] && cz >= hull.min[2] && cz <= hull.max[2];
    }
    if (!cullable) { c.visible = true; continue; }
    const dx = camLocal.x < b.min.x ? b.min.x - camLocal.x : (camLocal.x > b.max.x ? camLocal.x - b.max.x : 0);
    const dy = camLocal.y < b.min.y ? b.min.y - camLocal.y : (camLocal.y > b.max.y ? camLocal.y - b.max.y : 0);
    const dz = camLocal.z < b.min.z ? b.min.z - camLocal.z : (camLocal.z > b.max.z ? camLocal.z - b.max.z : 0);
    c.visible = dx * dx + dy * dy + dz * dz <= marginSq;
  }
}

/** 首次进室内才做挖空（一次性，之后缓存），室外视角永远看不到挖空痕迹 */
function ensureInteriorCarve() {
  if (interiorCarved) return true;
  if (!playerGroup) return false;
  // 自带内饰的船模本身不挖（船舱已经在模型里），但附加模型开了“推子挖空”仍然要挖
  const hasAttachCarve = Array.isArray(playerDef?.attachments) && playerDef.attachments.some((a) => a?.carve?.enabled === true);
  if (interiorBuiltIn() && !hasAttachCarve) return false;
  if (!interiorGroup && !interiorBuiltIn() && !hasAttachCarve) return false;
  const carved = buildCarvedHull(playerGroup, interiorGroup, playerDef);
  if (!carved) return false;
  carved.visible = false;
  playerGroup.add(carved);
  interiorCarved = carved;
  console.log('INTERIOR_CARVE_READY ' + (playerDef?.classId ?? playerDef?.id));
  return true;
}

/** 当前飞船的室内预设相机列表（旧配置无 cameras 时退回单 camera） */
function interiorCameraList() {
  const it = playerDef?.interior;
  if (Array.isArray(it?.cameras) && it.cameras.length) return it.cameras;
  return it?.camera ? [it.camera] : [];
}

/** 室内按 G：循环切换预设相机，并清掉第一人称偏移/环视、重新摆放暖灯 */
function cycleInteriorCamera(dir = 1) {
  const list = interiorCameraList();
  const n = list.length;
  if (!n) return 0;
  if (n > 1) {
    interiorCamIdx = ((interiorCamIdx + dir) % n + n) % n;
    interiorMove.offset.set(0, 0, 0);
    setInteriorLook(0, 0);
    interiorLook.curYaw = interiorLook.yaw;
    interiorLook.curPitch = interiorLook.pitch;
    interiorBob.phase = 0; interiorBob.amp = 0;
    placeInteriorWarmLamp();
    if (interiorOn) updateInteriorAttachmentCulling(interiorCameraPose(playerDef, interiorCamIdx).position);
    flashBanner(L(`室内视角 · 预设相机 ${interiorCamIdx + 1}/${n}`, `Interior · Preset camera ${interiorCamIdx + 1}/${n}`));
  } else {
    flashBanner(L('室内视角 · 只有 1 个预设相机（可在编辑器内饰页添加）', 'Interior · Only 1 preset camera (add more in the editor Interior page)'));
  }
  opsMenu?.render?.();
  return interiorCamIdx;
}

/** 暖灯位置：内饰相机在舰体局部坐标（米），灯放在镜头上方偏前一点的舱顶位置 */
function placeInteriorWarmLamp() {
  if (!playerDef) return;
  // 内饰相机位姿在舰体局部坐标（米），灯放在镜头上方偏前一点的舱顶位置（暖光/白光同一位置）
  const pose = interiorCameraPose(playerDef, interiorCamIdx);
  interiorWarmLight.position.copy(pose.position);
  interiorWarmLight.position.y += 1.15;
  interiorWarmLight.position.z += 0.35;
  interiorWhiteLight.position.copy(interiorWarmLight.position);
}

/** 室内灯当前是否亮着（白光或暖黄光任一） */
function interiorLampLit() { return interiorLampMode === 'white' || interiorLampMode === 'warm'; }

/** 室内补光 / 灯光强度与按钮显示统一刷新：按钮只在室内视角且该船有内饰时显示 */
function syncInteriorLampUi() {
  const wrap = el.interiorLampBtn;
  if (!wrap) return;
  const show = interiorOn && interiorAvailable();
  const whiteOn = show && interiorLampMode === 'white';
  const warmOn = show && interiorLampMode === 'warm';
  wrap.hidden = !show;
  const wBtn = el.interiorLampWhiteBtn;
  const yBtn = el.interiorLampWarmBtn;
  if (wBtn) {
    wBtn.classList.toggle('on', whiteOn);
    wBtn.setAttribute('aria-pressed', whiteOn ? 'true' : 'false');
  }
  if (yBtn) {
    yBtn.classList.toggle('on', warmOn);
    yBtn.setAttribute('aria-pressed', warmOn ? 'true' : 'false');
  }
  if (el.interiorLampWhiteK) setText(el.interiorLampWhiteK, L('白光', 'White'));
  if (el.interiorLampWarmK) setText(el.interiorLampWarmK, L('暖光', 'Warm'));
  // 光强滑条
  const row = el.interiorLampLevelRow;
  if (row) {
    row.hidden = !show;
    row.classList.toggle('warm', warmOn);
    row.classList.toggle('off', !whiteOn && !warmOn);
    const pct = Math.round(Math.max(0, Math.min(INTERIOR_LAMP_LEVEL_MAX, interiorLampLevel)) / INTERIOR_LAMP_LEVEL_MAX * 100);
    if (el.interiorLampLevelFill) el.interiorLampLevelFill.style.width = pct + '%';
    if (el.interiorLampLevelBar) el.interiorLampLevelBar.setAttribute('aria-valuenow', String(Math.round(interiorLampLevel * 100)));
    if (el.interiorLampLevelK) setText(el.interiorLampLevelK, L('光强', 'Brightness'));
    if (el.interiorLampLevelV) setText(el.interiorLampLevelV, Math.round(interiorLampLevel * 100) + '%');
  }
  const tW = L('室内白光灯（再点一次关闭）', 'White interior lamp (click again to turn off)');
  const tY = L('室内暖黄色灯（再点一次关闭）', 'Warm interior lamp (click again to turn off)');
  if (wBtn && wBtn.title !== tW) wBtn.title = tW;
  if (yBtn && yBtn.title !== tY) yBtn.title = tY;
}

function applyInteriorLampState() {
  const mode = interiorOn ? interiorLampMode : 'off';
  const warm = mode === 'warm';
  const white = mode === 'white';
  const litAny = warm || white;
  const lv = Math.max(0, Math.min(INTERIOR_LAMP_LEVEL_MAX, interiorLampLevel));
  // 关键性能项：点光源即使 intensity=0，只要 visible=true 也会被 three 收集进灯光列表，
  // 所有材质（整屏行星/舰体/星云）每个片元都要跑对应数量的点光循环。
  // 因此只在室内视角且真正用到的灯才 visible=true：室外 0 盏，室内关灯 1 盏，开灯最多 3 盏。
  interiorCabLight.visible = interiorOn;
  interiorWarmLight.visible = warm;
  interiorWhiteLight.visible = white;
  interiorLampFill.visible = litAny;
  interiorWarmLight.intensity = warm ? INTERIOR_WARM_LAMP_INTENSITY * lv : 0;
  interiorWhiteLight.intensity = white ? INTERIOR_WHITE_LAMP_INTENSITY * lv : 0;
  // 灯亮时把镜头冷白补光压低一些，让所选灯色更明显；关灯恢复原补光
  interiorCabLight.intensity = interiorOn
    ? (litAny ? INTERIOR_CAB_LIGHT_INTENSITY * 0.6 : INTERIOR_CAB_LIGHT_INTENSITY)
    : 0;
  // 同色柔和补光照到附加模型等远处几何体（只有灯亮时开启，强度随滑条一起变）
  interiorLampFill.color.setHex(warm ? 0xffbf6e : 0xe6efff);
  interiorLampFill.intensity = litAny ? INTERIOR_LAMP_FILL_INTENSITY * lv : 0;
  syncInteriorLampUi();
}

/** 设置室内灯强度倍率（0–2，对应 0%–200%） */
function setInteriorLampLevel(v) {
  interiorLampLevel = Math.max(0, Math.min(INTERIOR_LAMP_LEVEL_MAX, Number(v) || 0));
  applyInteriorLampState();
  return interiorLampLevel;
}

/** 点按钮的某一半：切到该颜色；再点当前已亮的颜色 = 关灯 */
function toggleInteriorLamp(mode) {
  if (!interiorOn || !interiorAvailable()) return 'off';
  if (mode !== 'white' && mode !== 'warm') mode = 'warm';
  interiorLampMode = interiorLampMode === mode ? 'off' : mode;
  applyInteriorLampState();
  return interiorLampMode;
}
/** 兼容旧入口：开关暖黄光 */
function toggleInteriorWarmLamp() {
  const was = interiorLampMode === 'warm';
  if (!interiorOn || !interiorAvailable()) return false;
  interiorLampMode = was ? 'off' : 'warm';
  applyInteriorLampState();
  return interiorLampMode === 'warm';
}

const onInteriorLampClick = (mode) => (e) => {
  e.stopPropagation();
  toggleInteriorLamp(mode);
  e.currentTarget?.blur?.();
};
for (const [btn, mode] of [[el.interiorLampWhiteBtn, 'white'], [el.interiorLampWarmBtn, 'warm']]) {
  btn?.addEventListener('click', onInteriorLampClick(mode));
  btn?.addEventListener('pointerdown', (e) => e.stopPropagation());
}
el.interiorLampBtn?.addEventListener('pointerdown', (e) => e.stopPropagation());

// 光强滑条：按住主块左右拖动实时调亮度（0–200%），不让事件漏给相机/开火
{
  const bar = el.interiorLampLevelBar;
  let dragging = false;
  const applyFromX = (clientX) => {
    const r = bar.getBoundingClientRect();
    if (r.width <= 0) return;
    const t = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
    setInteriorLampLevel(t * INTERIOR_LAMP_LEVEL_MAX);
  };
  bar?.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    dragging = true;
    try { bar.setPointerCapture(e.pointerId); } catch {}
    applyFromX(e.clientX);
  });
  bar?.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    e.stopPropagation();
    applyFromX(e.clientX);
  });
  const endDrag = (e) => {
    if (!dragging) return;
    dragging = false;
    try { bar.releasePointerCapture?.(e.pointerId); } catch {}
    e.stopPropagation?.();
  };
  bar?.addEventListener('pointerup', endDrag);
  bar?.addEventListener('pointercancel', endDrag);
  bar?.addEventListener('click', (e) => e.stopPropagation());
  // 键盘也能微调（左右方向键 ±10%）
  bar?.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    e.stopPropagation();
    setInteriorLampLevel(interiorLampLevel + (e.key === 'ArrowRight' ? 0.1 : -0.1));
  });
}
onLangChange(() => {
  syncInteriorLampUi();
  try { opsMenu?.render?.(); } catch { /* 菜单尚未创建 */ }
  try { window.__refreshFleetRally?.(); } catch { /* 星图未打开 */ }
});
syncInteriorLampUi();

/** U 解锁进入第一人称环视：隐藏鼠标并尽量请求 Pointer Lock；
 *  即使锁定失败也靠隐藏光标 + movementX/Y 转视角（见 mousemove） */
function startInteriorPointerLook() {
  if (interiorPointerLook) return;
  interiorPointerLook = true;
  const cv = renderer?.domElement ?? document.querySelector('canvas');
  if (cv) { interiorPointerSavedCursor = cv.style.cursor; cv.style.cursor = 'none'; }
  document.body.style.cursor = 'none';
  try {
    if (!document.pointerLockElement && cv?.requestPointerLock) {
      const p = cv.requestPointerLock();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    }
  } catch {}
}

/** 再按 U 锁定（或退出室内/失焦）：释放指针锁定并恢复光标 */
function stopInteriorPointerLook() {
  if (!interiorPointerLook) return;
  interiorPointerLook = false;
  try { if (document.pointerLockElement) document.exitPointerLock?.(); } catch {}
  const cv = renderer?.domElement;
  if (cv) cv.style.cursor = interiorPointerSavedCursor || '';
  document.body.style.cursor = '';
}

/** I 键：室内 / 室外。没有内饰配置的飞船不允许切室内 */
function toggleInteriorView(force) {
  const want = force === undefined ? !interiorOn : !!force;
  if (want && !interiorAvailable()) {
    flashBanner(L('这艘船没有配置舰桥内饰', 'This ship has no bridge interior'));
    return interiorOn;
  }
  if (want === interiorOn) return interiorOn;
  stopInteriorPointerLook();
  interiorOn = want;
  interiorMove.held.clear();
  interiorMove.active = false;        // 每次进室内都先锁定移动，按 U 解锁
  interiorBob.phase = 0;
  interiorBob.amp = 0;
  interiorUCount = 0;
  interiorLampMode = 'off';           // 每次进出室内都从关灯开始，离开室内必关
  if (want) {
    interiorCamIdx = 0;               // 进入室内总是从第 1 个预设相机开始
    setInteriorLook(0, 0);
    interiorMove.offset.set(0, 0, 0);
    // 曲速中从室外切进室内时沿用当前视野角（限制在室内范围内）；否则用室内专用默认 FOV
    // （比室外 60° 小，避免广角把舰桥拉变形显小）
    setInteriorFov((env.warpActive || warpPending)
      ? camera.fov
      : (CONFIG.camera.interiorFovDeg ?? 50), true);
    ensureInteriorCarve();          // 第一次切室内才挖，室外视角保持原样
    applyInteriorScene(true);
    warpFx?.setInteriorMode?.(true);   // 室内曲速：拉丝只从窗户看见，启动改成慢慢拉长
    placeInteriorWarmLamp();
    updateInteriorAttachmentCulling(interiorCameraPose(playerDef, interiorCamIdx).position);
    applyInteriorLampState();          // 舱内补光（不改模型材质）+ 暖灯初始关闭 + 按钮显示
    camera.near = 0.03;             // 座舱内部离得近，室外那一档近平面会切掉仪表台
    camera.updateProjectionMatrix();
    flashBanner(L('室内视角 · G 切换预设相机 · 按 U 进入第一人称移动（移动鼠标环视 · WASD / N-M · Shift 加速）· 再按 U 锁定 · 三按 U 复位 · I 切回室外', 'Interior · G: cycle preset cameras · U: first-person move & look (mouse look · WASD / N-M · Shift fast) · U again locks · triple U reset · I exterior'));
  } else {
    applyInteriorScene(false);
    warpFx?.setInteriorMode?.(false);
    applyInteriorLampState();          // 退出室内：补光与暖灯归零、按钮隐藏
    camera.near = CONFIG.camera.near;
    camera.updateProjectionMatrix();
    camFollowInit = false;          // 回到室外后重新对齐，不会从舱内姿态甩一下
    flashBanner(L('室外视角', 'Exterior view'));
  }
  opsMenu?.render();
  return interiorOn;
}

/**
 * 给玩家舰装载内饰（开机与切船时都走这里）。
 * 内饰模型只在室内视角显示；没有配置内饰的飞船 interiorGroup 保持 null，I 键不切室内。
 */
async function refreshPlayerInterior(group, def) {
  if (interiorOn) toggleInteriorView(false);
  interiorCamIdx = 0;               // 换船后从第 1 个预设相机开始
  interiorLampMode = 'off';
  interiorWarmLight.intensity = 0;
  interiorWarmLight.visible = false;
  interiorWarmLight.parent?.remove(interiorWarmLight);
  interiorWhiteLight.intensity = 0;
  interiorWhiteLight.visible = false;
  interiorWhiteLight.parent?.remove(interiorWhiteLight);
  interiorLampFill.intensity = 0;
  interiorLampFill.visible = false;
  interiorCabLight.visible = false;
  if (interiorGroup) { interiorGroup.parent?.remove(interiorGroup); interiorGroup = null; }
  if (interiorCarved) { interiorCarved.parent?.remove(interiorCarved); interiorCarved = null; }
  const modelRot = hullModelRoot(group);
  if (modelRot) modelRot.visible = true;
  if (!group || def?.interior?.configured !== true) { syncInteriorLampUi(); return; }
  // 自带内饰：不加载独立内饰模型、不挖空；只需把暖灯挂上（相机位姿直接取 ship.json 里的舰体局部坐标）
  if (def.interior.source === 'hull') {
    placeInteriorWarmLamp();
    group.add(interiorWarmLight, interiorWhiteLight);
    console.log('INTERIOR_READY ' + (def.classId ?? def.id) + ' (hull built-in interior)');
    syncInteriorLampUi();
    return;
  }
  try {
    const it = await loadShipInterior(def);
    if (!it) { syncInteriorLampUi(); return; }
    it.visible = false;             // 室外视角不显示内饰
    group.add(it);
    interiorGroup = it;
    placeInteriorWarmLamp();
    group.add(interiorWarmLight, interiorWhiteLight);    // 暖光/白光随舰体一起移动，室内关闭时强度为 0
    console.log('INTERIOR_READY ' + (def.classId ?? def.id));
  } catch (e) {
    console.warn('INTERIOR_LOAD_FAIL ' + (e?.message || e));
  }
  syncInteriorLampUi();
}

/** 室内第一人称移动（需 U 解锁）：W/S 前后、A/D 左右（均相对鼠标 yaw 水平视线）、N/M 沿舰体上/下；
 *  按住 Shift 加速；水平移动时推进走路起伏相位，停下时幅度平滑淡出（见 interiorBob / placeInteriorCamera） */
function updateInteriorMove(pose, dt) {
  const held = interiorMove.held;
  const active = interiorMove.active;
  const f = active ? (((held.has('w') || held.has('arrowup')) ? 1 : 0) - ((held.has('s') || held.has('arrowdown')) ? 1 : 0)) : 0;
  const r = active ? (((held.has('d') || held.has('arrowright')) ? 1 : 0) - ((held.has('a') || held.has('arrowleft')) ? 1 : 0)) : 0;
  const u = active ? ((held.has('n') ? 1 : 0) - (held.has('m') ? 1 : 0)) : 0;
  const horiz = !!(f || r);
  // 走路起伏幅度：只在水平移动时出现，停下平滑淡出（dt<=0 直接冻结）
  if (dt > 0) {
    const targetAmp = horiz ? (CONFIG.camera.interiorBobAmp_m ?? 0.035) : 0;
    interiorBob.amp += (targetAmp - interiorBob.amp) * Math.min(1, dt * 8);
    if (interiorBob.amp < 1e-5) interiorBob.amp = 0;
  }
  if (!(dt > 0) || (!horiz && !u)) return;
  const len = Math.hypot(f, r, u) || 1;
  const speed = (CONFIG.camera.interiorMoveSpeed_mps ?? 1.5) * (shiftHeld ? (CONFIG.camera.interiorMoveFastMultiplier ?? 4) : 1);
  const step = speed * dt / len;
  _lookMoveQ.setFromEuler(new Euler(0, interiorLook.curYaw, 0, 'YXZ'));
  _interiorMoveQ.copy(pose.quaternion).multiply(_lookMoveQ);
  _imiF.set(0, 0, -1).applyQuaternion(_interiorMoveQ);   // three 相机默认朝 -Z
  _imiR.set(1, 0, 0).applyQuaternion(_interiorMoveQ);
  interiorMove.offset.addScaledVector(_imiF, f * step);
  interiorMove.offset.addScaledVector(_imiR, r * step);
  interiorMove.offset.y += u * step;
  if (horiz) interiorBob.phase += dt * Math.PI * 2 * (CONFIG.camera.interiorBobHz ?? 1.85);
}

function placeInteriorCamera(groundLift = null, dt = 0) {
  if (env._relDirty) env.resyncRel();
  const pose = interiorCameraPose(playerDef, interiorCamIdx);
  updateInteriorMove(pose, dt);
  // 视角平滑：输入目标 yaw/pitch 先过低通再到相机，滤掉鼠标抖动；dt<=0（暂停）直接落位
  const lookTau = Math.max(0, CONFIG.camera.interiorLookSmoothTau_s ?? 0.04);
  if (dt > 0 && lookTau > 1e-4) {
    const k = 1 - Math.exp(-dt / lookTau);
    interiorLook.curYaw += (interiorLook.yaw - interiorLook.curYaw) * k;
    interiorLook.curPitch += (interiorLook.pitch - interiorLook.curPitch) * k;
  } else {
    interiorLook.curYaw = interiorLook.yaw;
    interiorLook.curPitch = interiorLook.pitch;
  }
  // 滚轮缩放平滑：FOV 按时间常数趋近目标（避免一格一跳）
  const zoomTau = Math.max(0.001, CONFIG.camera.interiorZoomTau_s ?? 0.12);
  if (dt > 0) interiorFov += (interiorFovTarget - interiorFov) * (1 - Math.exp(-dt / zoomTau));
  else interiorFov = interiorFovTarget;
  const shipQ = controller.quaternion;
  // 人走路时头部轻微上下起伏：沿舰体局部上方向叠加在镜头上
  const bobY = (dt > 0 && interiorBob.amp > 0) ? Math.sin(interiorBob.phase) * interiorBob.amp : 0;
  _camTmp.copy(pose.position).add(interiorMove.offset);
  _camTmp.y += bobY;
  updateInteriorAttachmentCulling(_camTmp);   // 室内：按相机到各室内附件包围盒的距离显隐
  const off = _camOff.copy(_camTmp).applyQuaternion(shipQ);
  let ox = off.x, oy = off.y, oz = off.z;
  if (groundLift) { ox += groundLift[0]; oy += groundLift[1]; oz += groundLift[2]; }
  // 与第三人称同样的锚点规则：天体中心 + 高精度相对偏移（见 camRender 注释）
  const anchorBody = env.relBase ?? env.nearestBody().body;
  const A = anchorBody.center;
  const rx = env.rel?.[0] ?? (env.p[0] - A[0]);
  const ry = env.rel?.[1] ?? (env.p[1] - A[1]);
  const rz = env.rel?.[2] ?? (env.p[2] - A[2]);
  camRender.ax = A[0]; camRender.ay = A[1]; camRender.az = A[2];
  camRender.x = rx + ox; camRender.y = ry + oy; camRender.z = rz + oz;
  camRender.sx = rx; camRender.sy = ry; camRender.sz = rz;
  camRender.px = -ox; camRender.py = -oy; camRender.pz = -oz;
  camWorld.set(env.p[0] + ox, env.p[1] + oy, env.p[2] + oz);
  _lookQ.setFromEuler(new Euler(interiorLook.curPitch, interiorLook.curYaw, 0, 'YXZ'));
  _interiorQ.copy(shipQ).multiply(pose.quaternion).multiply(_lookQ);

  camera.position.set(0, 0, 0);
  camera.quaternion.copy(_interiorQ);
  camera.updateMatrixWorld();
  camera.getWorldDirection(camForward);
  camUpW.set(0, 1, 0).applyQuaternion(_interiorQ).normalize();
  camRight.crossVectors(camForward, camUpW).normalize();
  camUp.crossVectors(camRight, camForward).normalize();

  // 定点模式：直接把延迟跟随姿态锁到当前船体，退出室内时不会继承旧姿态
  camFollowQ.copy(shipQ);
  camFollowInit = true;
  if (Math.abs(camera.fov - interiorFov) > 1e-3) {
    camFovDeg = interiorFov;
    camera.fov = interiorFov;
    camera.updateProjectionMatrix();
  }
}

/** 近地表现抬升：物理中心只限制机腹，大俯仰时机头/翼尖会低于地表；按姿态把整船抬起 */
function computeGroundLift() {
  const nbv = env.nearestBody();
  const upv = env.up;
  const surfR = env.surfaceRadiusOf(nbv.body, upv);
  const lift = env.orientedRestHeight(upv) - (nbv.dist - surfR);
  if (!(lift > 0)) return null;
  return [upv[0] * lift, upv[1] * lift, upv[2] * lift];
}

function placeCamera(dt = 0, groundLift = null) {
  if (interiorOn && interiorAvailable()) {
    placeInteriorCamera(groundLift, dt);
    return;
  }
  // 外部刚改过 env.p（停靠同步/换船/传送）：先把高精度相对位置重建出来
  if (env._relDirty) env.resyncRel();
  const shipPos = _shipWorld.set(env.p[0], env.p[1], env.p[2]);
  // 刚性追尾：相机位置/朝向由飞船四元数直接驱动，滚转、俯仰、翻转都会连续跟随。
  // 延迟跟随：相机姿态用四元数 slerp 慢慢追飞船，转弯时能看到飞船在画面里先转过去。
  const shipQ = controller.quaternion;
  let camQ;
  if (cameraMode === 'free') {
    // 不跟随姿态：环绕基准不乘飞船当前四元数（船转镜头不转）；
    // 但拖拽增量按飞船当前姿态的轴（船体 up 做左右环绕、船体 right 做上下俯仰），保证拖拽方向随船姿同步不反
    if (!freeOrbitQ) initFreeOrbit(shipQ);
    const dyaw = rig.yaw - freeLastYaw;
    const dpitch = rig.pitch - freeLastPitch;
    freeLastYaw = rig.yaw;
    freeLastPitch = rig.pitch;
    if (Math.abs(dyaw) > 1e-9 || Math.abs(dpitch) > 1e-9) {
      _freeUp.copy(_axisY).applyQuaternion(shipQ).normalize();
      _freeRight.copy(_axisX).applyQuaternion(shipQ).normalize();
      if (Math.abs(dyaw) > 1e-9) {
        _freeQA.setFromAxisAngle(_freeUp, dyaw);
        freeOrbitQ.premultiply(_freeQA);
      }
      if (Math.abs(dpitch) > 1e-9) {
        _freeQB.setFromAxisAngle(_freeRight, dpitch);
        freeOrbitQ.premultiply(_freeQB);
      }
    }
    camQ = freeOrbitQ;
  } else {
    if (!camFollowInit) { camFollowQ.copy(shipQ); camFollowInit = true; }
    if (cameraMode === 'lag' && dt > 0) {
      const tau = Math.max(0.05, CONFIG.camera.followLagTau_s ?? 0.5);
      camFollowQ.slerp(shipQ, 1 - Math.exp(-dt / tau));
    } else {
      camFollowQ.copy(shipQ);
    }
    camQ = camFollowQ;
  }

  // 相机偏移全程在「飞船相对空间」里算（小量，f64 全精度），最后才合成 camWorld 供逻辑用。
  // 若先合成 camWorld 再反推偏移，1e18 m 处 ULP≈128 m 会把偏移量化成台阶 → 拖动视角抖闪。
  let ox = 0, oy = 0, oz = 0;
  const build = () => {
    // 不跟随姿态：rig 的 yaw/pitch 已经按增量转进 freeOrbitQ，这里用零角度的基准框架
    const local = cameraMode === 'free' ? _freeLocalFrame : rig.getLocalFrame();
    const off = _camTmp.copy(local.dir).applyQuaternion(camQ).multiplyScalar(rig.distance);
    ox = off.x; oy = off.y; oz = off.z;
    camUpW.copy(local.up).applyQuaternion(camQ).normalize();
  };
  build();

  // 渲染帧锚点：飞船所在天体中心（飞行中不变）+ 飞船相对该中心的高精度偏移 env.rel。
  // 1e17~1e19 m 处绝对坐标的 ULP 是 64~2048 m，拿绝对坐标做贴地/接触判断会变成台阶：
  // 镜头一跳一跳地闪，飞船也压不到地面。
  const anchorBody = env.relBase ?? env.nearestBody().body;
  const A = anchorBody.center;
  const rxPhys = env.rel?.[0] ?? (env.p[0] - A[0]);
  const ryPhys = env.rel?.[1] ?? (env.p[1] - A[1]);
  const rzPhys = env.rel?.[2] ?? (env.p[2] - A[2]);

  // 严格跟随：镜头轨道中心永远是「飞船模型」的渲染位置（物理位置 + 近地视觉抬升
  // groundLift）。此前相机没有计入 groundLift，且撞地时相机会被地形夹取缩短/前推，
  // 导致贴着地表/撞山时镜头中心偏离船模、看起来像视角自己在往前跑。
  // 现在相机相对飞船只由用户视角（yaw/pitch/distance）决定，任何碰撞/贴地都不改它。
  const liftX = groundLift ? groundLift[0] : 0;
  const liftY = groundLift ? groundLift[1] : 0;
  const liftZ = groundLift ? groundLift[2] : 0;
  const rx = rxPhys + liftX;
  const ry = ryPhys + liftY;
  const rz = rzPhys + liftZ;

  // 相机地面限位：机位要沉到地表以下时，卡在“刚好贴地”的仰角上，不能再往下。
  // 保持相机到船模的距离 d 不变、水平方位也不变，只把俯仰角抬到贴地临界值：
  //  - 不会像旧的 camGroundT 那样沿吊臂缩放/往前推；
  //  - 也不会像“径向抬到地面”那样，继续往下拖时水平分量越缩越小（看起来像慢慢前移缩放）；
  //  - 每帧直接求连续的贴地临界仰角，不依赖夹/不夹状态切换，不会来回闪。
  {
    const cb = env.nearestBody().body;
    const bc = cb.center;
    const b0x = bc[0] - A[0], b0y = bc[1] - A[1], b0z = bc[2] - A[2];
    const sx = rx - b0x, sy = ry - b0y, sz = rz - b0z;
    const sLen = Math.hypot(sx, sy, sz) || 1;
    const ux = sx / sLen, uy = sy / sLen, uz = sz / sLen;   // 当地“上”方向
    const belowAt = (oxx, oyy, ozz) => {
      const px = sx + oxx, py = sy + oyy, pz = sz + ozz;
      const r = Math.hypot(px, py, pz) || 1;
      const need = cb.R + terrainHeight(px / r, py / r, pz / r, cb.profile, cb.R) + 5;
      return r < need;
    };
    if (belowAt(ox, oy, oz)) {
      const d = Math.hypot(ox, oy, oz);
      if (d > 1e-6) {
        const v = ox * ux + oy * uy + oz * uz;
        let hx = ox - v * ux, hy = oy - v * uy, hz = oz - v * uz;
        const h = Math.hypot(hx, hy, hz);
        if (h > 1e-5) {
          hx /= h; hy /= h; hz /= h;
          camGroundLastH[0] = hx; camGroundLastH[1] = hy; camGroundLastH[2] = hz;
        } else {
          hx = camGroundLastH[0]; hy = camGroundLastH[1]; hz = camGroundLastH[2];
        }
        // 固定水平方位与距离，二分求最低（最靠下）的合法仰角
        let lo = Math.atan2(v, h);       // 原始（穿地）仰角
        let hi = Math.PI / 2;            // 正上方（必然在地表以上）
        for (let i = 0; i < 20; i++) {
          const mid = (lo + hi) * 0.5;
          const c = Math.cos(mid), sn = Math.sin(mid);
          if (belowAt(d * (c * hx + sn * ux), d * (c * hy + sn * uy), d * (c * hz + sn * uz))) lo = mid;
          else hi = mid;
        }
        const c = Math.cos(hi), sn = Math.sin(hi);
        ox = d * (c * hx + sn * ux);
        oy = d * (c * hy + sn * uy);
        oz = d * (c * hz + sn * uz);
      }
    }
  }

  camRender.ax = A[0]; camRender.ay = A[1]; camRender.az = A[2];
  camRender.x = rx + ox; camRender.y = ry + oy; camRender.z = rz + oz;
  camRender.sx = rx; camRender.sy = ry; camRender.sz = rz;
  // main 摆放 shipRoot 时会再加 groundLift，这里预先扣掉，使最终船模渲染位置恒为 -ox
  // （即始终位于镜头轨道中心，与 _lookTo=-ox 完全重合）。
  camRender.px = -ox - liftX; camRender.py = -oy - liftY; camRender.pz = -oz - liftZ;
  camWorld.set(shipPos.x + liftX + ox, shipPos.y + liftY + oy, shipPos.z + liftZ + oz);
  // 相机相对渲染：相机在原点；朝向直接用精确的相机偏移取反，
  // 否则 1e18 m 处量化后的差向量会让视线方向随拖动来回跳。
  camera.position.set(0, 0, 0);
  _lookFrom.set(0, 0, 0);
  _lookTo.set(-ox, -oy, -oz);
  if (cameraMode === 'free') {
    // 不跟随姿态：机位方位不跟船转，但相机 up 跟着飞船横滚走（取飞船当前 up，去掉沿视线分量，避免俯仰/偏航顺带把画面歪了）
    _freeViewDir.copy(_lookTo).sub(_lookFrom).normalize();
    _freeUp.copy(_axisY).applyQuaternion(shipQ);
    _freeUp.addScaledVector(_freeViewDir, -_freeUp.dot(_freeViewDir));
    if (_freeUp.lengthSq() > 1e-6) camUpW.copy(_freeUp.normalize());
  }
  lookMat.lookAt(_lookFrom, _lookTo, camUpW);
  camera.quaternion.setFromRotationMatrix(lookMat);
  camera.updateMatrixWorld();
  camera.getWorldDirection(camForward);
  camRight.crossVectors(camForward, camUpW).normalize();
  camUp.crossVectors(camRight, camForward).normalize();

  // 速度感 FOV：随速率从 fovDeg 张到 fovMaxDeg（平滑插值，避免突变）
  // 曲速表现层接管 FOV 时保持同步，交接瞬间不会突然缩放（避免"弹一下"）
  // 高速脉冲不参与速度 FOV：启动/结束时不产生镜头前后伸缩
  const spd = Math.abs(env.speed);
  if (warpFx.active) {
    camFovDeg = camera.fov;
  } else {
    const highDrive = env.impulseMode === 'high' || env.impulseActive || env.impulseBraking;
    const fovTarget = highDrive
      ? CONFIG.camera.fovDeg
      : CONFIG.camera.fovDeg
        + (CONFIG.camera.fovMaxDeg - CONFIG.camera.fovDeg)
        * Math.min(1, spd / (CONFIG.camera.fovSpeedRef_mps || CONFIG.throttle.Vmax_mps));
    const k = dt > 0 ? Math.min(1, dt * 3.2) : 1;
    camFovDeg += (fovTarget - camFovDeg) * k;
    if (Math.abs(camera.fov - camFovDeg) > 1e-3) {
      camera.fov = camFovDeg;
      camera.updateProjectionMatrix();
    }
  }

  // 镜头微抖：推力加速度 + 高速时的极轻微抖动（真实感，幅度 <0.4°）
  const ampDeg = CONFIG.camera.shakeAmplitude_deg
    * Math.min(1, Math.abs(env.thrustAccel) / (CONFIG.throttle.maxAccel_mps2 || 1))
    + CONFIG.camera.shakeAmplitude_deg * CONFIG.camera.shakeSpeedGain * spd;
  if (ampDeg > 1e-4) {
    const t = performance.now() * 0.001;
    const a = ampDeg * Math.PI / 180;
    shakeAxis.set(Math.sin(t * 37.1), Math.cos(t * 29.3), 0).normalize();
    shakeQ.setFromAxisAngle(shakeAxis, a * Math.sin(t * 53.7));
    camera.quaternion.multiply(shakeQ);
    camera.updateMatrixWorld();
  }
}

// ---------------- 战役入场镜头 / 标题（仅进入战役时短暂运行，几秒后交还玩家视角） ----------------
const _ciZero = new Vector3();
const _ciOff = new Vector3();
const _ciNormalOff = new Vector3();
const _ciLook = new Vector3();
const _ciNormalQ = new Quaternion();
const _ciOrbitQ = new Quaternion();
const _ciNormalUp = new Vector3();
const _ciOrbitUp = new Vector3();
const _ciRight = new Vector3();
const _ciUp = new Vector3();
const _ciFwd = new Vector3();
const _ciXAxis = new Vector3(1, 0, 0);
const _ciYAxis = new Vector3(0, 1, 0);
const _ciZAxis = new Vector3(0, 0, 1);

function startCampaignIntro(title, entry) {
  const cfg = entry?.intro ?? {};
  if (cfg.enabled === false) return;
  const root = document.getElementById('campaign-intro-title');
  const tEl = root?.querySelector('.c-title');
  const sEl = root?.querySelector('.c-sub');
  const titleText = String(cfg.title || title || '');
  if (tEl) tEl.textContent = titleText;
  if (sEl) {
    sEl.textContent = String(cfg.subtitle || '');
    sEl.style.display = cfg.subtitle ? '' : 'none';
  }
  root?.classList.add('show');
  const shipLen = Number(playerDef?.length_m) || 300;
  campaignIntro = {
    active: true,
    t: 0,
    duration: Math.max(0.5, Math.min(20, Number(cfg.seconds) || 4.2)),
    orbit: cfg.orbit !== false,   // false: 只显示蓝色标题，不接管镜头/不暂停模拟
    turns: Math.max(0.25, Math.min(4, Math.abs(Number(cfg.turns) || 1))),
    direction: cfg.direction === 'reverse' ? -1 : 1,
    radius: Math.max(140, shipLen * (Number(cfg.radiusMul) || 1.9)),
    heightMul: Number.isFinite(Number(cfg.heightMul)) ? Number(cfg.heightMul) : 0.26,
    startAngle: Number.isFinite(Number(cfg.startAngle)) ? Number(cfg.startAngle) : 0.85,
    root,
  };
  console.log('CAMPAIGN_INTRO_START ' + JSON.stringify({ title: titleText, seconds: campaignIntro.duration }));
}

function updateCampaignIntro(raw) {
  if (!campaignIntro?.active) return;
  campaignIntro.t += raw;
  const p = Math.min(1, campaignIntro.t / campaignIntro.duration);
  if (p > 0.84) campaignIntro.root?.classList.remove('show');
  if (p >= 1) {
    campaignIntro.active = false;
    campaignIntro.root?.classList.remove('show');
    console.log('CAMPAIGN_INTRO_END');
  }
}

function applyCampaignIntroCamera(raw, groundLift) {
  const ci = campaignIntro;
  if (!ci?.active) return;
  const p = Math.min(1, ci.t / ci.duration);
  const A = env.relBase ?? env.nearestBody().body;
  const ac = A.center;
  const liftX = groundLift ? groundLift[0] : 0;
  const liftY = groundLift ? groundLift[1] : 0;
  const liftZ = groundLift ? groundLift[2] : 0;
  const rxPhys = env.rel?.[0] ?? (env.p[0] - ac[0]);
  const ryPhys = env.rel?.[1] ?? (env.p[1] - ac[1]);
  const rzPhys = env.rel?.[2] ?? (env.p[2] - ac[2]);
  const rx = rxPhys + liftX;
  const ry = ryPhys + liftY;
  const rz = rzPhys + liftZ;

  // placeCamera 刚写好的玩家视角（最后 20% 时间平滑过渡回玩家视角）
  _ciNormalOff.set(camRender.x - camRender.sx, camRender.y - camRender.sy, camRender.z - camRender.sz);
  _ciNormalQ.copy(camera.quaternion);
  _ciNormalUp.copy(camUpW);

  // 以玩家舰当前姿态为基准绕船飞一圈
  const shipQ = controller.quaternion;
  _ciRight.copy(_ciXAxis).applyQuaternion(shipQ).normalize();
  _ciUp.copy(_ciYAxis).applyQuaternion(shipQ).normalize();
  _ciFwd.copy(_ciZAxis).applyQuaternion(shipQ).normalize();
  const ease = p * p * (3 - 2 * p);
  const angle = ci.startAngle + Math.PI * 2 * ci.turns * ci.direction * ease;
  const radius = ci.radius;
  _ciOff.set(0, 0, 0)
    .addScaledVector(_ciRight, Math.cos(angle) * radius)
    .addScaledVector(_ciFwd, Math.sin(angle) * radius)
    .addScaledVector(_ciUp, radius * ci.heightMul);

  _ciLook.copy(_ciOff).multiplyScalar(-1).normalize();
  _ciOrbitUp.copy(_ciUp).addScaledVector(_ciLook, -_ciUp.dot(_ciLook));
  if (_ciOrbitUp.lengthSq() < 1e-6) _ciOrbitUp.copy(_ciNormalUp);
  _ciOrbitUp.normalize();
  lookMat.lookAt(_ciOff, _ciZero, _ciOrbitUp);
  _ciOrbitQ.setFromRotationMatrix(lookMat);

  let offX = _ciOff.x, offY = _ciOff.y, offZ = _ciOff.z;
  let useQ = _ciOrbitQ;
  camUpW.copy(_ciOrbitUp);
  if (p > 0.8) {
    let u = Math.min(1, (p - 0.8) / 0.2);
    u = u * u * (3 - 2 * u);
    offX = _ciOff.x + (_ciNormalOff.x - _ciOff.x) * u;
    offY = _ciOff.y + (_ciNormalOff.y - _ciOff.y) * u;
    offZ = _ciOff.z + (_ciNormalOff.z - _ciOff.z) * u;
    _ciOrbitQ.slerp(_ciNormalQ, u);
    useQ = _ciOrbitQ;
    camUpW.copy(_ciOrbitUp).lerp(_ciNormalUp, u).normalize();
  }

  camRender.ax = ac[0]; camRender.ay = ac[1]; camRender.az = ac[2];
  camRender.sx = rx; camRender.sy = ry; camRender.sz = rz;
  camRender.x = rx + offX; camRender.y = ry + offY; camRender.z = rz + offZ;
  camRender.px = -offX - liftX; camRender.py = -offY - liftY; camRender.pz = -offZ - liftZ;
  camWorld.set(env.p[0] + liftX + offX, env.p[1] + liftY + offY, env.p[2] + liftZ + offZ);
  camera.position.set(0, 0, 0);
  camera.quaternion.copy(useQ);
  camera.updateMatrixWorld();
  camera.getWorldDirection(camForward);
  camRight.crossVectors(camForward, camUpW).normalize();
  camUp.crossVectors(camRight, camForward).normalize();
}

/** 视角模式：rigid = 默认刚性跟随；lag = 相机姿态延迟跟随（柔性跟随）；free = 不跟随姿态（相机跟位置、不跟船旋转） */
function setCameraMode(mode) {
  cameraMode = mode === 'lag' ? 'lag' : (mode === 'free' ? 'free' : 'rigid');
  try { localStorage.setItem('cameraMode', cameraMode); } catch { /* 忽略存储失败 */ }
  camFollowQ.copy(controller.quaternion);
  camFollowInit = true;
  freeOrbitQ = null;
  if (cameraMode === 'free') initFreeOrbit(controller.quaternion);   // 切入：冻结当前环绕基准；切出清掉
  flashBanner(cameraMode === 'lag'
    ? L('视角模式 · 柔性跟随', 'Camera mode · lag follow')
    : cameraMode === 'free'
      ? L('视角模式 · 不跟随姿态（跟位置不跟旋转）', 'Camera mode · no attitude follow')
      : L('视角模式 · 刚性跟随', 'Camera mode · rigid follow'));
  opsMenu?.render();
}
/** 视角模式按钮：每点一次切换一次（刚性 → 柔性 → 不跟随 → 刚性） */
function toggleCameraMode() {
  const order = ['rigid', 'lag', 'free'];
  setCameraMode(order[(order.indexOf(cameraMode) + 1) % order.length]);
}
/** 相机复位：不跟随姿态下把环绕基准对齐到当前船姿并回正环视角度（和刚性复位同款） */
function resetCameraView() {
  rig.reset();
  if (cameraMode === 'free') initFreeOrbit(controller.quaternion);
}

// ---------------- 出舱步行：简单小人模型 + WASD 移动 + 靠近飞船登舰（数字键 / F）
const _fv = {
  cross: (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]],
  dot: (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2],
  sub: (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]],
  norm: (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; },
};
let onFoot = false;
const foot = {
  keys: { w: false, a: false, s: false, d: false },
  body: null,
  dir: [0, 1, 0],          // 脚下地表方向（相对天体中心的单位向量）
  up: [0, 1, 0],           // 平滑后的地表法线（小人贴合坡面倾斜；起点为径向）
  face: [0, 0, 1],         // 朝向（切向）
  speed: 9,                // 步行速度 m/s（按住 Shift 冲刺 ×3）
  sprintMul: 3,
  camYaw: 0, camPitch: 0.2, camDist: 9,
  root: null,              // 小人模型（相机相对渲染，直接挂在 scene 上）
  rig: null,               // 关节骨架引用（肩/肘/髋/膝/躯干/头）
  anim: { phase: 0, blend: 0, time: 0 },   // 走路动画：相位 / 移动混合 / 空闲呼吸时间
  firstPerson: false,      // 小人第一人称视角（仅出舱步行状态可用，I 切换）
  barKey: '',
};
const footBarEl = document.getElementById('foot-bar');
const _footQuat = new Quaternion();
const _footMat = new Matrix4();
const _footX = new Vector3();
const _footY = new Vector3();
const _footZ = new Vector3();
const _footUp = new Vector3();
const _vtCur = { r: 0, nx: 0, ny: 1, nz: 0 };
const _vtNew = { r: 0, nx: 0, ny: 1, nz: 0 };
const _vtCam = { r: 0, nx: 0, ny: 1, nz: 0 };

/** 切平面基（e1, e2 与 dir 正交；用于相机偏航角与行走方向） */
function footBasis() {
  const u = foot.dir;
  const ref = Math.abs(u[1]) > 0.95 ? [1, 0, 0] : [0, 1, 0];
  const e1 = _fv.norm(_fv.cross(ref, u));
  const e2 = _fv.cross(u, e1);
  return { e1, e2 };
}

function ensureFootAvatar() {
  if (foot.root) return;
  const mat = (color, roughness = 0.78, metalness = 0.05, emissive = 0x000000) =>
    new MeshStandardMaterial({ color, roughness, metalness, emissive });
  const red = mat(0xb0231f, 0.72, 0.06, 0x1e0a0a);        // 指挥红制服
  const black = mat(0x14161c, 0.82, 0.08, 0x08090c);      // 肩轭 / 领口 / 袖口
  const pants = mat(0x1b1e26, 0.86, 0.06, 0x0a0b0e);      // 深色裤
  const boot = mat(0x0c0d11, 0.55, 0.25, 0x050506);       // 靴子
  const skin = mat(0xd9a27c, 0.8, 0.0, 0x2a1c14);         // 肤色
  const hair = mat(0x2a1c14, 0.9, 0.02, 0x0d0806);        // 头发
  const gold = mat(0xd8b34a, 0.35, 0.85, 0x2a2008);       // 胸章
  const eye = mat(0x101014, 0.5, 0.1);
  const mk = (geo, m, x = 0, y = 0, z = 0) => { const mesh = new Mesh(geo, m); mesh.position.set(x, y, z); return mesh; };
  const grp = (x = 0, y = 0, z = 0) => { const g = new Group(); g.position.set(x, y, z); return g; };

  // 原点在脚底，+Y 向上，+Z 面朝前，站高 ≈1.88 m；全部由带枢轴的关节 Group 组成
  const root = new Group();
  const body = grp();                      // 整体起伏 / 前倾 / 侧摆
  root.add(body);
  const hips = grp(0, 0.94, 0);            // 髋关节高度
  body.add(hips);

  // 骨盆 / 腰带
  const pelvis = mk(new CylinderGeometry(0.17, 0.155, 0.2, 12), pants, 0, -0.02, 0);
  pelvis.scale.set(1, 1, 0.74);
  hips.add(pelvis);
  const belt = mk(new CylinderGeometry(0.172, 0.168, 0.065, 12), black, 0, 0.08, 0);
  belt.scale.set(1, 1, 0.75);
  hips.add(belt);

  // 躯干（红色制服 + 黑色肩轭 + 立领 + 金色胸章）
  const torso = grp(0, 0.1, 0);
  hips.add(torso);
  const chest = mk(new CylinderGeometry(0.21, 0.165, 0.52, 14), red, 0, 0.26, 0);
  chest.scale.set(1, 1, 0.72);
  torso.add(chest);
  const yoke = mk(new CylinderGeometry(0.22, 0.205, 0.16, 14), black, 0, 0.47, 0);
  yoke.scale.set(1, 1, 0.74);
  torso.add(yoke);
  torso.add(mk(new CylinderGeometry(0.075, 0.082, 0.075, 12), black, 0, 0.58, 0));
  torso.add(mk(new BoxGeometry(0.055, 0.04, 0.014), gold, -0.085, 0.42, 0.148));

  // 脖子 / 头
  const neck = grp(0, 0.6, 0);
  torso.add(neck);
  neck.add(mk(new CylinderGeometry(0.05, 0.058, 0.1, 10), skin, 0, 0.02, 0));
  const head = grp(0, 0.105, 0.005);
  neck.add(head);
  const skull = mk(new SphereGeometry(0.118, 18, 14), skin, 0, 0.03, 0);
  skull.scale.set(0.92, 1.08, 0.98);
  head.add(skull);
  const jaw = mk(new SphereGeometry(0.086, 14, 10), skin, 0, -0.022, 0.03);
  jaw.scale.set(0.92, 0.82, 1.0);
  head.add(jaw);
  const hairCap = mk(new SphereGeometry(0.127, 18, 12, 0, Math.PI * 2, 0, Math.PI * 0.56), hair, 0, 0.045, -0.012);
  hairCap.rotation.x = -0.16;
  hairCap.scale.set(0.95, 1.05, 1.0);
  head.add(hairCap);
  head.add(mk(new SphereGeometry(0.02, 8, 6), skin, 0, 0.012, 0.12));
  head.add(mk(new SphereGeometry(0.013, 8, 6), eye, -0.042, 0.045, 0.106));
  head.add(mk(new SphereGeometry(0.013, 8, 6), eye, 0.042, 0.045, 0.106));
  head.add(mk(new BoxGeometry(0.05, 0.012, 0.016), hair, -0.042, 0.078, 0.104));
  head.add(mk(new BoxGeometry(0.05, 0.012, 0.016), hair, 0.042, 0.078, 0.104));
  head.add(mk(new SphereGeometry(0.025, 8, 6), skin, -0.11, 0.03, 0));
  head.add(mk(new SphereGeometry(0.025, 8, 6), skin, 0.11, 0.03, 0));

  // 手臂：肩 → 上臂 → 肘 → 前臂 → 手（枢轴在肩窝/肘）
  function buildArm(side) {
    const shoulder = grp(side * 0.235, 0.46, 0);
    torso.add(shoulder);
    shoulder.add(mk(new CylinderGeometry(0.068, 0.056, 0.28, 10), red, 0, -0.14, 0));
    shoulder.add(mk(new SphereGeometry(0.072, 10, 8), black, 0, 0.01, 0));
    const elbow = grp(0, -0.28, 0);
    shoulder.add(elbow);
    elbow.add(mk(new CylinderGeometry(0.054, 0.046, 0.25, 10), red, 0, -0.125, 0));
    elbow.add(mk(new CylinderGeometry(0.051, 0.051, 0.045, 10), black, 0, -0.245, 0));
    const hand = mk(new SphereGeometry(0.05, 10, 8), skin, 0, -0.292, 0.006);
    hand.scale.set(0.78, 1.15, 0.62);
    elbow.add(hand);
    return { shoulder, elbow };
  }
  const armL = buildArm(-1), armR = buildArm(1);

  // 腿：髋 → 大腿 → 膝 → 小腿 + 靴子（枢轴在髋/膝）
  function buildLeg(side) {
    const hip = grp(side * 0.105, -0.02, 0);
    hips.add(hip);
    hip.add(mk(new CylinderGeometry(0.088, 0.07, 0.44, 12), pants, 0, -0.22, 0));
    const knee = grp(0, -0.44, 0);
    hip.add(knee);
    knee.add(mk(new SphereGeometry(0.067, 10, 8), pants, 0, 0, 0));
    knee.add(mk(new CylinderGeometry(0.064, 0.05, 0.38, 12), pants, 0, -0.19, 0));
    knee.add(mk(new CylinderGeometry(0.058, 0.062, 0.14, 12), boot, 0, -0.33, 0));
    knee.add(mk(new BoxGeometry(0.115, 0.1, 0.26), boot, 0, -0.43, 0.055));
    const toe = mk(new SphereGeometry(0.062, 10, 8), boot, 0, -0.44, 0.165);
    toe.scale.set(0.95, 0.72, 1.25);
    knee.add(toe);
    return { hip, knee };
  }
  const legL = buildLeg(-1), legR = buildLeg(1);

  root.visible = false;
  scene.add(root);
  foot.root = root;
  foot.rig = { body, hips, torso, neck, head, armL, armR, legL, legR };
  foot.anim = { phase: 0, blend: 0, time: 0 };
}

/**
 * 取「画面里实际显示的地形网格」在 dir 处的球心半径 + 三角面外法线。
 * 与地形 worker 生成的区块几何（含三角剖分）完全一致：不碰网格本身，
 * 只用来让小人/步行相机贴合当前显示的三角面（解析高度与粗网格插值在陡峭处可差几十米，会让小人埋进地里）。
 * 找不到可见区块时退回解析 surfaceRadiusOf。
 */
function visibleTerrainAt(body, dir, out) {
  out.r = env.surfaceRadiusOf(body, dir);
  out.nx = dir[0]; out.ny = dir[1]; out.nz = dir[2];
  const ps = body?.key ? planets.get(body.key) : null;
  if (!ps?.cache) return out;
  let face = 0, best = -1;
  for (let fi = 0; fi < 6; fi++) {
    const f = FACES[fi];
    const d0 = dir[0] * f.n[0] + dir[1] * f.n[1] + dir[2] * f.n[2];
    if (d0 > best) { best = d0; face = fi; }
  }
  const f = FACES[face];
  const dn = best || 1;
  const s = (dir[0] * f.r[0] + dir[1] * f.r[1] + dir[2] * f.r[2]) / dn;
  const t = (dir[0] * f.u[0] + dir[1] * f.u[1] + dir[2] * f.u[2]) / dn;
  const maxL = ps.lodCfg?.maxLevel ?? 8;
  let mesh = null;
  let ux = 0, uy = 0;
  for (let lv = maxL; lv >= 0; lv--) {
    const n = 2 ** lv;
    const ix = Math.max(0, Math.min(n - 1, Math.floor((s + 1) * 0.5 * n)));
    const iy = Math.max(0, Math.min(n - 1, Math.floor((t + 1) * 0.5 * n)));
    const m = ps.cache.get(`${face}_${lv}_${ix}_${iy}`);
    if (m && m.visible) { mesh = m; ux = ix; uy = iy; break; }
  }
  if (!mesh) return out;
  const ud = mesh.userData || {};
  const pos = mesh.geometry?.attributes?.position;
  const origin = ud.origin;
  if (!pos || !origin || ud.level === undefined) return out;
  const N = Math.round(Math.sqrt(pos.count));
  const grid = N - 3;
  if (!(grid >= 1)) return out;
  const n = 2 ** ud.level;
  const s0 = -1 + (2 * ux) / n, s1 = -1 + (2 * (ux + 1)) / n;
  const t0 = -1 + (2 * uy) / n, t1 = -1 + (2 * (uy + 1)) / n;
  let u = ((s - s0) / (s1 - s0)) * grid;
  let v = ((t - t0) / (t1 - t0)) * grid;
  const eps = 1e-6;
  u = Math.max(0, Math.min(grid - eps, u));
  v = Math.max(0, Math.min(grid - eps, v));
  const i0 = Math.floor(u), j0 = Math.floor(v);
  const pu = u - i0, pv = v - j0;
  const va = (j0 + 1) * N + (i0 + 1);
  let ia, ib, ic;
  if (pu + pv <= 1) { ia = va; ib = va + 1; ic = va + N; }
  else { ia = va + 1; ib = va + N + 1; ic = va + N; }
  const ax = origin[0] + pos.getX(ia), ay = origin[1] + pos.getY(ia), az = origin[2] + pos.getZ(ia);
  const bx = origin[0] + pos.getX(ib), by = origin[1] + pos.getY(ib), bz = origin[2] + pos.getZ(ib);
  const cx = origin[0] + pos.getX(ic), cy = origin[1] + pos.getY(ic), cz = origin[2] + pos.getZ(ic);
  const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
  const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
  let nx = e1y * e2z - e1z * e2y;
  let ny = e1z * e2x - e1x * e2z;
  let nz = e1x * e2y - e1y * e2x;
  const nl = Math.hypot(nx, ny, nz) || 1;
  nx /= nl; ny /= nl; nz /= nl;
  const nd = nx * dir[0] + ny * dir[1] + nz * dir[2];
  if (Math.abs(nd) < 1e-6) return out;
  const r = (nx * ax + ny * ay + nz * az) / nd;
  if (!(r > 0) || !Number.isFinite(r)) return out;
  out.r = r;
  if (nd < 0) { nx = -nx; ny = -ny; nz = -nz; }
  out.nx = nx; out.ny = ny; out.nz = nz;
  return out;
}

/** 小人关节动画：walk/sprint 步态（腿摆+膝弯、手臂反向摆+屈肘、躯干扭转前倾起伏）+ 站立呼吸 */
function poseFootAvatar(dt, moving, sprint) {
  const rig = foot.rig, anim = foot.anim;
  if (!rig || !anim) return;
  anim.time += dt;
  const target = moving ? 1 : 0;
  anim.blend += (target - anim.blend) * Math.min(1, dt * 9);
  const b = anim.blend;
  if (moving) anim.phase += dt * (sprint ? 12.4 : 8.4);
  const p = anim.phase, t = anim.time;
  const s = Math.sin(p);
  const A = (sprint ? 0.8 : 0.56) * b;
  const K = (sprint ? 1.0 : 0.72) * b;
  const AA = (sprint ? 0.64 : 0.46) * b;
  const idle = 1 - b;
  const idleSway = idle * 0.018 * Math.sin(t * 1.25);
  // 腿：大腿前后摆，后摆到前摆时膝盖弯曲抬小腿
  rig.legL.hip.rotation.x = -s * A;
  rig.legR.hip.rotation.x = s * A;
  rig.legL.knee.rotation.x = K * Math.max(0, Math.sin(p + Math.PI * 0.62));
  rig.legR.knee.rotation.x = K * Math.max(0, Math.sin(p + Math.PI * 1.62));
  // 手臂与同侧腿反向摆，肘部自然弯曲（跑动时更收拢）
  rig.armL.shoulder.rotation.x = s * AA;
  rig.armR.shoulder.rotation.x = -s * AA;
  rig.armL.shoulder.rotation.z = 0.1 + idleSway;
  rig.armR.shoulder.rotation.z = -0.1 - idleSway;
  rig.armL.elbow.rotation.x = -(0.22 + b * (sprint ? 0.75 : 0.4) + 0.28 * Math.max(0, s) * b + idle * 0.03 * Math.sin(t * 1.2));
  rig.armR.elbow.rotation.x = -(0.22 + b * (sprint ? 0.75 : 0.4) + 0.28 * Math.max(0, -s) * b + idle * 0.03 * Math.sin(t * 1.2));
  // 躯干：骨盆/胸腔反向扭转、前倾（冲刺更明显）、双脚着地时下沉的起伏
  rig.hips.rotation.y = -s * 0.08 * b;
  rig.torso.rotation.y = s * 0.12 * b;
  rig.torso.rotation.x = b * (sprint ? 0.14 : 0.06);
  rig.body.position.y = b * (0.028 * (0.5 - 0.5 * Math.cos(p * 2)) - 0.014) + idle * 0.006 * Math.sin(t * 1.7);
  rig.body.rotation.z = s * 0.022 * b;
}

/** 出舱小人第一人称/第三人称切换（I 键；仅 onFoot 时调用） */
function toggleFootFirstPerson() {
  if (!onFoot) return false;
  foot.firstPerson = !foot.firstPerson;
  if (foot.firstPerson) {
    foot.camPitch = 0;                     // 进入第一人称时视线水平
    if (foot.root) foot.root.visible = false;
    flashBanner(L('第一人称视角 · 鼠标拖动环视 · WASD 行走 · Shift 冲刺 · I 退回第三人称',
      'First-person view · drag to look · WASD walk · Shift sprint · I back to third-person'));
  } else {
    foot.camPitch = 0.2;
    if (foot.root) foot.root.visible = true;
    flashBanner(L('第三人称视角', 'Third-person view'));
  }
  return foot.firstPerson;
}

/** 当前附近可登舰列表（自己的船 + 范围内的 AI 舰），按距离升序 */
function footNearbyShips() {
  if (!onFoot || !foot.body) return [];
  const gr = visibleTerrainAt(foot.body, foot.dir, _vtCur).r;
  const av = [
    foot.body.center[0] + foot.dir[0] * gr,
    foot.body.center[1] + foot.dir[1] * gr,
    foot.body.center[2] + foot.dir[2] * gr,
  ];
  const list = [];
  const dist = (p) => Math.hypot(av[0] - p[0], av[1] - p[1], av[2] - p[2]);
  if (playerDef) {
    const d = dist(env.p);
    const range = Math.max(55, (Number(playerDef.length_m) || 40) * 0.6);
    if (d <= range) list.push({ id: playerDef.id, name: playerDef.shortName ?? playerDef.name, dist: d, self: true });
  }
  for (const s of aiShips) {
    if (!s?.pos || !s.def) continue;
    const len = Number(s.def.length_m) || 40;
    const d = dist(s.pos);
    if (d <= Math.max(55, len * 0.6)) {
      list.push({ id: s.id, name: s.short ?? s.name ?? s.def.name, dist: d, ent: s });
    }
  }
  list.sort((a, b) => a.dist - b.dist);
  return list;
}

/** 出舱：以当前脚下星球为准，在船体侧方地面生成小人；只能在贴地/着陆后使用 */
function disembark() {
  if (onFoot || playerDead) return false;
  const nb = env.nearestBody();
  const body = nb?.body;
  if (!body) return false;
  if (!(env.groundContact || env.altitude < 3)) {
    flashBanner(L('需要先降落或贴近地面才能出舱（引擎菜单 → 自动降落）',
      'Land or descend close to the ground before disembarking (Engines menu → Auto-land)'));
    return false;
  }
  autopilot.cancel();
  autopilot.stopOrbit();
  if (env.orbitHold) env.stopOrbitHold();
  if (env.warpActive || warpPending) toggleWarp();
  env.setImpulse(false, 0);
  env.autoVel = null;
  releaseVelHold?.();
  releaseVelSync?.();
  env.v = [0, 0, 0];
  if (interiorOn) toggleInteriorView(false);

  ensureFootAvatar();
  const up = _fv.norm(nb.offset);
  const rel = nb.offset;
  const fwd = [controller.forward.x, controller.forward.y, controller.forward.z];
  let side = _fv.cross(fwd, up);
  side = _fv.sub(side, [up[0] * _fv.dot(side, up), up[1] * _fv.dot(side, up), up[2] * _fv.dot(side, up)]);
  if (Math.hypot(side[0], side[1], side[2]) < 0.1) {
    side = _fv.cross(up, [0, 1, 0]);
    if (Math.hypot(side[0], side[1], side[2]) < 0.1) side = _fv.cross(up, [1, 0, 0]);
  }
  side = _fv.norm(side);
  const len = Number(playerDef?.length_m) || 60;
  const off = Math.min(Math.max(len * 0.35, 16), 170) + 12;
  const dir = _fv.norm([rel[0] + side[0] * off, rel[1] + side[1] * off, rel[2] + side[2] * off]);
  foot.body = body;
  foot.dir = dir;
  foot.up = dir.slice();
  foot.firstPerson = false;
  foot.anim = { phase: 0, blend: 0, time: 0 };
  // 面向飞船（即 -side 在切平面上的方向），相机初始正对飞船
  foot.face = _fv.norm([-side[0], -side[1], -side[2]]);
  const { e1, e2 } = footBasis();
  foot.camYaw = Math.atan2(_fv.dot(foot.face, e2), _fv.dot(foot.face, e1));
  foot.camPitch = 0.2;
  foot.camDist = 9;
  foot.keys = { w: false, a: false, s: false, d: false };
  foot.barKey = '';
  onFoot = true;
  flashBanner(L('已出舱 · WASD 步行 · Shift 冲刺 · 鼠标拖动转视角 · F 登舰 · 数字键选择附近飞船',
    'Disembarked · WASD walk · Shift sprint · drag to look · F to board · number keys pick a nearby ship'));
  updateFootBar();
  return true;
}

/** 换乘到一艘 AI 舰（不依赖停靠关系）：旧玩家舰留原地成为停放实体 */
function boardAiShip(target) {
  if (!playerDef || !playerGroup || !target) return false;
  tractorBeam?.stop(true);
  autopilot.cancel();
  autopilot.stopOrbit();
  if (env.orbitHold) env.stopOrbitHold();
  if (env.warpActive || warpPending) toggleWarp();
  env.setImpulse(false, 0);
  releaseVelHold?.();
  releaseVelSync?.();
  setRcsGear(0, true);
  Object.assign(keys, {
    pitchDown: false, pitchUp: false, rollLeft: false, rollRight: false,
    yawLeft: false, yawRight: false, rcsUp: false, rcsDown: false, rcsLeft: false, rcsRight: false, rcsFwd: false, rcsBack: false,
  });
  const oldDef = playerDef;
  const oldGroup = playerGroup;
  const oldPos = env.p.slice();
  const oldQuat = controller.quaternion.clone();
  const oldEnt = parkedEntity(oldDef, oldGroup, oldPos, oldQuat);
  shipRoot.remove(oldGroup);
  scene.add(oldGroup);
  oldGroup.position.set(0, 0, 0);
  oldGroup.quaternion.identity();
  aiShips.splice(aiShips.indexOf(target), 1);
  shipInstancer.detach(target);
  scene.remove(target.group);
  target.group.position.set(0, 0, 0);
  target.group.quaternion.identity();
  target.group.visible = true;
  shipRoot.add(target.group);
  aiShips.push(oldEnt);

  // 记录该舰原本的「轨道运动」参数：之后玩家开推进器产生的速度增量不属于轨道速度，
  // 解除其上的子船对接时子船只继承这一份轨道速度（不跟着玩家发动机速度跑）。
  if (target.R > 0 && target.omega && target.e1 && target.e2 && target.center) {
    env.playerOrbitParams = {
      bodyKey: target.bodyKey ?? env.relBase?.key ?? null,
      center: target.center.slice(),
      R: target.R,
      e1: target.e1.slice(),
      e2: target.e2.slice(),
      omega: target.omega,
    };
  } else {
    env.playerOrbitParams = null;   // 原本定点/静止的目标：轨道速度为 0
  }
  playerDef = target.def;
  playerGroup = target.group;
  if (target.metrics) shipMetrics = target.metrics;
  env.applyColliders(playerDef.colliders);
  setPlayerPose(target);
  adoptPinnedHold(target);
  docking.selectTarget(null);
  docking.setPlayerDocked(null);
  axisLine = null;
  colliderGroup = null;
  void refreshPlayerInterior(playerGroup, playerDef);
  rebuildCombat();
  if (window.__flight) {
    window.__flight.playerDef = playerDef;
    window.__flight.combat = combat;
  }
  onFoot = false;
  foot.keys = { w: false, a: false, s: false, d: false };
  foot.barKey = '';
  foot.firstPerson = false;
  if (foot.root) foot.root.visible = false;
  updateFootBar();
  opsMenu.render();
  flashBanner(L(`已登舰 · ${playerDef.shortName ?? playerDef.name}`, `Boarded · ${playerDef.shortName ?? playerDef.name}`));
  return true;
}

function boardFootTarget(cand) {
  if (!cand) return false;
  if (cand.self) {
    onFoot = false;
    foot.keys = { w: false, a: false, s: false, d: false };
    foot.barKey = '';
    foot.firstPerson = false;
    if (foot.root) foot.root.visible = false;
    updateFootBar();
    flashBanner(L(`已登舰 · ${playerDef?.shortName ?? playerDef?.name ?? ''}`, `Boarded · ${playerDef?.shortName ?? playerDef?.name ?? ''}`));
    return true;
  }
  const target = cand.ent ?? aiShips.find((s) => s.id === cand.id);
  return target ? boardAiShip(target) : false;
}

/** 顶部通栏（菜单条下方）：列出附近可登舰的飞船，数字键或点击登舰 */
function updateFootBar() {
  if (!footBarEl) return;
  if (!onFoot) {
    if (footBarEl.style.display !== 'none') { footBarEl.style.display = 'none'; footBarEl.textContent = ''; }
    return;
  }
  const cands = footNearbyShips();
  const key = cands.map((c, i) => `${i}:${c.id}:${Math.round(c.dist / 4)}`).join('|');
  if (key === foot.barKey) return;
  foot.barKey = key;
  footBarEl.textContent = '';
  const hint = document.createElement('span');
  hint.className = 'fb-hint';
  hint.textContent = L('附近飞船 · F 登舰', 'Nearby ships · F to board');
  footBarEl.appendChild(hint);
  if (!cands.length) {
    const non = document.createElement('span');
    non.className = 'fb-none';
    non.textContent = L('靠近飞船后显示', 'Move near a ship');
    footBarEl.appendChild(non);
  }
  cands.slice(0, 9).forEach((c, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'fb-item';
    const num = document.createElement('b');
    num.textContent = String(i + 1);
    b.append(num, ` ${c.name} · ${Math.round(c.dist)} m`);
    b.addEventListener('click', (ev) => { ev.stopPropagation(); boardFootTarget(c); });
    footBarEl.appendChild(b);
  });
  footBarEl.style.display = 'flex';
}

/** 步行冲刺可用：不在文本输入框内（Shift 被输入法/组合键使用时不算） */
function sprintAllowed() {
  const el = document.activeElement;
  return !(el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA'));
}
/** 步行模式每帧更新：WASD 移动 + 地形高度碰撞 + 关节走路动画 + 第三人称环绕相机（贴地不穿地）+ 小人摆位 */
function updateFoot(dt) {
  const body = foot.body;
  if (!body) return;
  const { e1, e2 } = footBasis();
  const cy = Math.cos(foot.camYaw), sy = Math.sin(foot.camYaw);
  const look = [
    e1[0] * cy + e2[0] * sy, e1[1] * cy + e2[1] * sy, e1[2] * cy + e2[2] * sy,
  ];
  const right = _fv.norm(_fv.cross(look, foot.dir));

  // 1) 行走：WASD 沿相机朝向的切平面移动；Shift 冲刺加速；按地表高度碰撞（陡坡/悬崖挡停）
  const k = foot.keys;
  const mf = (k.w ? 1 : 0) - (k.s ? 1 : 0);
  const ms = (k.d ? 1 : 0) - (k.a ? 1 : 0);
  const sprint = !!shiftHeld && sprintAllowed();
  visibleTerrainAt(body, foot.dir, _vtCur);
  let gr = _vtCur.r;
  let moving = false;
  if (mf || ms) {
    let dx = look[0] * mf + right[0] * ms;
    let dy = look[1] * mf + right[1] * ms;
    let dz = look[2] * mf + right[2] * ms;
    const dl = Math.hypot(dx, dy, dz) || 1;
    dx /= dl; dy /= dl; dz /= dl;
    const step = foot.speed * (sprint ? foot.sprintMul : 1) * dt;
    // 沿球面切向走一步再归一化回球面（保持在高精度相对坐标里）
    const px = foot.dir[0] * gr + dx * step;
    const py = foot.dir[1] * gr + dy * step;
    const pz = foot.dir[2] * gr + dz * step;
    const nd = _fv.norm([px, py, pz]);
    visibleTerrainAt(body, nd, _vtNew);
    const rNew = _vtNew.r;
    // 高度碰撞：显示地形高度抬升超过 ≈ 53° 陡坡（每走 step 抬高 > 1.35×step + 3cm）就当作崖壁挡住
    if (rNew - gr <= step * 1.35 + 0.03) {
      foot.dir = nd;
      gr = rNew;
      moving = true;
      // 朝向平滑转到移动方向
      const blend = Math.min(1, dt * 10);
      const nf = [
        foot.face[0] + (dx - foot.face[0]) * blend,
        foot.face[1] + (dy - foot.face[1]) * blend,
        foot.face[2] + (dz - foot.face[2]) * blend,
      ];
      const d = _fv.dot(nf, foot.dir);
      foot.face = _fv.norm([nf[0] - foot.dir[0] * d, nf[1] - foot.dir[1] * d, nf[2] - foot.dir[2] * d]);
    }
  }
  visibleTerrainAt(body, foot.dir, _vtCur);
  gr = _vtCur.r;

  // 1b) 用当前显示地形三角面的法线平滑（小人贴合坡面倾斜）
  const nb = Math.min(1, dt * 8);
  foot.up[0] += (_vtCur.nx - foot.up[0]) * nb;
  foot.up[1] += (_vtCur.ny - foot.up[1]) * nb;
  foot.up[2] += (_vtCur.nz - foot.up[2]) * nb;
  const ul = Math.hypot(foot.up[0], foot.up[1], foot.up[2]) || 1;
  foot.up[0] /= ul; foot.up[1] /= ul; foot.up[2] /= ul;

  // 1c) 关节动画（走/冲刺/站立）
  poseFootAvatar(dt, moving, sprint && moving);

  // 2) 小人模型摆位（相机相对渲染：位置稍后由相机偏移算）
  const avRel = [foot.dir[0] * gr, foot.dir[1] * gr, foot.dir[2] * gr];
  if (foot.root) {
    const u = foot.up;
    const f0 = foot.face;
    const fd = _fv.dot(f0, u);
    const fv = _fv.norm([f0[0] - u[0] * fd, f0[1] - u[1] * fd, f0[2] - u[2] * fd]);
    _footY.set(u[0], u[1], u[2]);
    _footZ.set(fv[0], fv[1], fv[2]);
    const xv = _fv.norm(_fv.cross(u, fv));
    _footX.set(xv[0], xv[1], xv[2]);
    _footMat.makeBasis(_footX, _footY, _footZ);
    _footQuat.setFromRotationMatrix(_footMat);
  }

  // 2b) 第一人称视角（I 切换）：相机放在小人眼睛位置，沿视线（camYaw 水平 + camPitch 俯仰取反）看出去；隐藏小人
  if (foot.firstPerson) {
    const pv = Math.max(-1.45, Math.min(1.45, -foot.camPitch));
    const ch = Math.cos(pv), sv = Math.sin(pv);
    const fdx = look[0] * ch + foot.dir[0] * sv;
    const fdy = look[1] * ch + foot.dir[1] * sv;
    const fdz = look[2] * ch + foot.dir[2] * sv;
    const eyeH = 1.74;
    const eyeRel = [
      avRel[0] + foot.up[0] * eyeH + look[0] * 0.06,
      avRel[1] + foot.up[1] * eyeH + look[1] * 0.06,
      avRel[2] + foot.up[2] * eyeH + look[2] * 0.06,
    ];
    const A = body.center;
    const sRel = env.relBase === body && env.rel
      ? [env.rel[0], env.rel[1], env.rel[2]]
      : [env.p[0] - A[0], env.p[1] - A[1], env.p[2] - A[2]];
    camRender.ax = A[0]; camRender.ay = A[1]; camRender.az = A[2];
    camRender.x = eyeRel[0]; camRender.y = eyeRel[1]; camRender.z = eyeRel[2];
    camRender.sx = sRel[0]; camRender.sy = sRel[1]; camRender.sz = sRel[2];
    camRender.px = sRel[0] - eyeRel[0];
    camRender.py = sRel[1] - eyeRel[1];
    camRender.pz = sRel[2] - eyeRel[2];
    camWorld.set(A[0] + eyeRel[0], A[1] + eyeRel[1], A[2] + eyeRel[2]);
    camera.position.set(0, 0, 0);
    _lookFrom.set(0, 0, 0);
    _lookTo.set(fdx, fdy, fdz);
    _footUp.set(foot.up[0], foot.up[1], foot.up[2]);
    lookMat.lookAt(_lookFrom, _lookTo, _footUp);
    camera.quaternion.setFromRotationMatrix(lookMat);
    camera.updateMatrixWorld();
    camera.getWorldDirection(camForward);
    camUpW.set(0, 1, 0).applyQuaternion(camera.quaternion).normalize();
    camRight.crossVectors(camForward, camUpW).normalize();
    camUp.crossVectors(camRight, camForward).normalize();
    if (foot.root) foot.root.visible = false;
    if (Math.abs(camera.fov - CONFIG.camera.fovDeg) > 0.01) {
      camera.fov = CONFIG.camera.fovDeg;
      camFovDeg = CONFIG.camera.fovDeg;
      camera.updateProjectionMatrix();
    }
    return;
  }

  // 3) 第三人称环绕相机：绕小人（目标点在胸口高度），pitch 限幅，不穿地（按自身径向抬起，连续）
  const cp = Math.cos(foot.camPitch), sp = Math.sin(foot.camPitch);
  const dist = foot.camDist;
  const targetRel = [avRel[0] + foot.dir[0] * 1.4, avRel[1] + foot.dir[1] * 1.4, avRel[2] + foot.dir[2] * 1.4];
  let camRel = [
    targetRel[0] - look[0] * cp * dist + foot.dir[0] * sp * dist,
    targetRel[1] - look[1] * cp * dist + foot.dir[1] * sp * dist,
    targetRel[2] - look[2] * cp * dist + foot.dir[2] * sp * dist,
  ];
  const camR = Math.hypot(camRel[0], camRel[1], camRel[2]) || 1;
  const camDir = _fv.norm(camRel);
  const minR = visibleTerrainAt(body, camDir, _vtCam).r + 2.2;
  if (camR < minR) {
    camRel = [camDir[0] * minR, camDir[1] * minR, camDir[2] * minR];
  }

  // 4) 写入相机渲染帧（与飞船同一套「锚点天体中心 + 相对小量」高精度路径）
  const A = body.center;
  const sRel = env.relBase === body && env.rel
    ? [env.rel[0], env.rel[1], env.rel[2]]
    : [env.p[0] - A[0], env.p[1] - A[1], env.p[2] - A[2]];
  camRender.ax = A[0]; camRender.ay = A[1]; camRender.az = A[2];
  camRender.x = camRel[0]; camRender.y = camRel[1]; camRender.z = camRel[2];
  camRender.sx = sRel[0]; camRender.sy = sRel[1]; camRender.sz = sRel[2];
  camRender.px = sRel[0] - camRel[0];
  camRender.py = sRel[1] - camRel[1];
  camRender.pz = sRel[2] - camRel[2];
  camWorld.set(A[0] + camRel[0], A[1] + camRel[1], A[2] + camRel[2]);

  camera.position.set(0, 0, 0);
  _lookFrom.set(0, 0, 0);
  _lookTo.set(targetRel[0] - camRel[0], targetRel[1] - camRel[1], targetRel[2] - camRel[2]);
  _footUp.set(foot.dir[0], foot.dir[1], foot.dir[2]);
  lookMat.lookAt(_lookFrom, _lookTo, _footUp);
  camera.quaternion.setFromRotationMatrix(lookMat);
  camera.updateMatrixWorld();
  camera.getWorldDirection(camForward);
  camUpW.set(0, 1, 0).applyQuaternion(camera.quaternion).normalize();
  camRight.crossVectors(camForward, camUpW).normalize();
  camUp.crossVectors(camRight, camForward).normalize();

  if (foot.root) {
    foot.root.visible = true;
    foot.root.position.set(avRel[0] - camRel[0], avRel[1] - camRel[1], avRel[2] - camRel[2]);
    foot.root.quaternion.copy(_footQuat);
  }
  // 步行时恢复默认视场角（不随飞船速度拉大）
  if (Math.abs(camera.fov - CONFIG.camera.fovDeg) > 0.01) {
    camera.fov = CONFIG.camera.fovDeg;
    camFovDeg = CONFIG.camera.fovDeg;
    camera.updateProjectionMatrix();
  }
}
window.__foot = () => ({
  onFoot,
  body: foot.body?.key ?? null,
  dir: foot.dir.slice(),
  face: foot.face.slice(),
  camYaw: foot.camYaw,
  camPitch: foot.camPitch,
  camDist: foot.camDist,
  speed: foot.speed,
  sprintMul: foot.sprintMul,
  up: foot.up.slice(),
  rig: !!foot.rig,
  firstPerson: foot.firstPerson,
  anim: foot.anim ? { phase: foot.anim.phase, blend: foot.anim.blend } : null,
  candidates: onFoot ? footNearbyShips().map((c) => ({ id: c.id, name: c.name, dist: Math.round(c.dist), self: !!c.self })) : [],
});



// ---------------- HUD
let hudTick = 0;
function fmtAlt(alt) {
  const a = alt;
  if (Math.abs(a) >= 1000) return `${(a / 1000).toFixed(a >= 1000e3 ? 0 : 1)} km`;
  return `${a.toFixed(1)} m`;
}
function fmtSpeed(v) {
  const a = Math.abs(v);
  if (a >= 1e6) return `${(a / 1000).toLocaleString('en-US', { maximumFractionDigits: 0 })} km/s`;
  if (a >= 1000) return `${(a / 1000).toFixed(2)} km/s`;
  return `${a.toFixed(0)} m/s`;
}
// 文本没变就不写 DOM，避免每帧触发样式/布局计算
function setText(node, text) {
  if (node._t === text) return;
  node._t = text;
  node.textContent = text;
}
function updateHud() {
  const rcsOn = env.rcsInput && env.rcsInput[0] !== 0;
  setText(el.throttle, rcsOn
    ? L('RCS', 'RCS')
    : velHold
      ? L(`随动 ${velHold.name}`, `Hold ${velHold.name}`)
      : (env.impulseMode === 'high'
      ? (env.impulseActive
        ? (env.impulseLevel < 0
          ? L(`高速 倒${-env.impulseLevel}`, `High R${-env.impulseLevel}`)
          : L(`高速 ${env.impulseLevel}`, `High ${env.impulseLevel}`))
        : L('高速 0', 'High 0'))
      : (rcsGear > 0 ? L(`低速 +${rcsGear}`, `Low +${rcsGear}`)
        : (rcsGear < 0 ? L(`低速 ${rcsGear}`, `Low ${rcsGear}`) : L('低速 0', 'Low 0')))));
  setText(el.speed, fmtSpeed(env.speed));
  setText(el.vspeed, `${env.lastVerticalSpeed >= 0 ? '+' : ''}${env.lastVerticalSpeed.toFixed(1)} m/s`);
  setText(el.alt, fmtAlt(env.altitude));
  if (el.fps) setText(el.fps, fps > 0 ? `${Math.round(fps)} FPS` : '—');
  if (el.warp) {
    const decel = env.warpActive && env.warpSpeedLimit < warpSpeed(env.warpFactor);
    setText(el.warp, env.warpActive
      ? `WARP ${env.warpFactor}${decel ? '↓' : ''}`
      : L('关闭', 'Off'));
  }
  if (el.eta) {
    let text = '—';
    if (nav.target) {
      if (nav.state === 'arrived') text = L('已抵达', 'Arrived');
      else if (!env.warpActive) text = L('待曲速', 'Awaiting warp');
      else text = fmtDuration(navEtaRealSeconds());
    }
    setText(el.eta, text);
  }
  if (hudTick++ % 15 === 0) {
    opsMenu?.render();
    updateFootBar();
    refreshSmFocusUi();
    if (!smPanel.classList.contains('hidden')) {
      // 银河/外星系没有移动的舰船，只有太阳系视图需要定时重绘（省 CPU）
      if (!smGalaxyMode()) drawStarMap();
      updateStarStatus();
    }
  }
}

// ---------------- 主循环
const DT = CONFIG.sim.fixedStep_s;
let last = performance.now();
let acc = 0;
// T6: AI 固定步长累加器（30Hz）：帧率波动不再进入 AI 的转向/伺服积分
const AI_DT = 1 / 30;
let aiAcc = 0;
let fps = 0;
let frames = 0;
let fpsT = 0;
// 帧率上限（开始界面可切 120 / 60 / 30）：到点才渲染一帧，其余 rAF 回调直接跳过。
// 60Hz 屏幕上 30 帧 = 每 2 次 vsync 画一帧，帧间隔固定，不会因帧率在 40~60 间跳变产生顿挫。
let fpsCap = 60;
try {
  const savedCap = Number(localStorage.getItem('fpsCap'));
  if (savedCap === 120 || savedCap === 30 || savedCap === 60) fpsCap = savedCap;
} catch { /* localStorage 不可用时用默认 60 */ }
let lastDrawAt = 0;
window.addEventListener('fpscap', (e) => {
  const v = Number(e.detail);
  if (v === 120 || v === 30 || v === 60) { fpsCap = v; lastDrawAt = 0; }
});

// ================= 程序化影片导演的相机/状态桥接 =================
const _cineF = new Vector3();
const _cineU = new Vector3();
const _cineR = new Vector3();
const _cineU2 = new Vector3();
const _cineLookDir = new Vector3();
const _cineUp = new Vector3();
const _cineQ = new Quaternion();
const _cineView = new Vector3();

/** 把导演的相机规格换算成主循环使用的相机相对渲染（camRender）与相机姿态 */
function applyCinematicCameraSpec(spec) {
  if (!spec) return false;
  if (env._relDirty) env.resyncRel();
  // 锚点天体：相机/飞船坐标都相对它的中心（近距离场景不会丢浮点精度）
  let B = null;
  if (spec.anchor) B = typeof spec.anchor === 'string' ? (env.bodies.find((b) => b.key === spec.anchor) ?? null) : spec.anchor;
  if (!B) B = env.relBase ?? env.primary;
  const A = B.center;
  const rb = env.relBase ?? env.primary;
  const sRel = (rb === B && env.rel)
    ? [env.rel[0], env.rel[1], env.rel[2]]
    : [rb.center[0] - A[0] + env.rel[0], rb.center[1] - A[1] + env.rel[1], rb.center[2] - A[2] + env.rel[2]];
  let camRel, lookRel;
  if (spec.mode === 'anchor') {
    const pos = spec.pos ?? [0, 0, 0];
    const look = spec.lookAt ?? sRel;
    camRel = [pos[0], pos[1], pos[2]];
    lookRel = [look[0], look[1], look[2]];
    if (Array.isArray(spec.up)) _cineUp.set(spec.up[0], spec.up[1], spec.up[2]).normalize();
    else {
      const r = Math.hypot(camRel[0], camRel[1], camRel[2]) || 1;
      _cineUp.set(camRel[0] / r, camRel[1] / r, camRel[2] / r);
    }
  } else {
    // 飞船局部基：F 前 / U 上 / R 右（up × forward）/ U2 真上（forward × right）
    const F = _cineF.set(controller.forward.x, controller.forward.y, controller.forward.z).normalize();
    const U = _cineU.set(controller.up.x, controller.up.y, controller.up.z).normalize();
    const R = _cineR.crossVectors(U, F).normalize();
    const U2 = _cineU2.crossVectors(F, R).normalize();
    let base = sRel;
    if (spec.target && spec.target !== 'player') {
      const tgt = aiShips.find((sh) => sh.id === spec.target);
      if (tgt?.pos) base = [tgt.pos[0] - A[0], tgt.pos[1] - A[1], tgt.pos[2] - A[2]];
    }
    const tx = base[0], ty = base[1], tz = base[2];
    if (spec.mode === 'shipLocal') {
      const p = spec.pos ?? [0, 0, 0];
      const l = spec.lookAt ?? [0, 0, 10];
      camRel = [
        tx + R.x * p[0] + U2.x * p[1] + F.x * p[2],
        ty + R.y * p[0] + U2.y * p[1] + F.y * p[2],
        tz + R.z * p[0] + U2.z * p[1] + F.z * p[2],
      ];
      lookRel = [
        tx + R.x * l[0] + U2.x * l[1] + F.x * l[2],
        ty + R.y * l[0] + U2.y * l[1] + F.y * l[2],
        tz + R.z * l[0] + U2.z * l[1] + F.z * l[2],
      ];
      _cineUp.copy(U2);
    } else { // shipOrbit
      const o = spec.targetOffset ?? [0, 0, 0];
      const cX = tx + R.x * o[0] + U2.x * o[1] + F.x * o[2];
      const cY = ty + R.y * o[0] + U2.y * o[1] + F.y * o[2];
      const cZ = tz + R.z * o[0] + U2.z * o[1] + F.z * o[2];
      const yaw = (spec.yawDeg ?? 0) * Math.PI / 180;
      const pitch = (spec.pitchDeg ?? 0) * Math.PI / 180;
      const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
      // yaw=0 正后方(-F)，正值绕到右侧(+R)；pitch 正值在船体上方(+U2)
      const dx = (-F.x * cy + R.x * sy) * cp + U2.x * sp;
      const dy = (-F.y * cy + R.y * sy) * cp + U2.y * sp;
      const dz = (-F.z * cy + R.z * sy) * cp + U2.z * sp;
      const d = spec.dist ?? 800;
      camRel = [cX + dx * d, cY + dy * d, cZ + dz * d];
      lookRel = [cX, cY, cZ];
      _cineUp.copy(U2);
      if (spec.worldUp) {
        const r = Math.hypot(camRel[0], camRel[1], camRel[2]) || 1;
        _cineUp.set(camRel[0] / r, camRel[1] / r, camRel[2] / r);
      }
    }
  }
  if (spec.rollDeg) {
    _cineView.set(lookRel[0] - camRel[0], lookRel[1] - camRel[1], lookRel[2] - camRel[2]).normalize();
    _cineQ.setFromAxisAngle(_cineView, spec.rollDeg * Math.PI / 180);
    _cineUp.applyQuaternion(_cineQ);
  }
  camRender.ax = A[0]; camRender.ay = A[1]; camRender.az = A[2];
  camRender.x = camRel[0]; camRender.y = camRel[1]; camRender.z = camRel[2];
  camRender.sx = sRel[0]; camRender.sy = sRel[1]; camRender.sz = sRel[2];
  camRender.px = sRel[0] - camRel[0];
  camRender.py = sRel[1] - camRel[1];
  camRender.pz = sRel[2] - camRel[2];
  camWorld.set(A[0] + camRel[0], A[1] + camRel[1], A[2] + camRel[2]);
  camera.position.set(0, 0, 0);
  _lookFrom.set(0, 0, 0);
  _lookTo.set(lookRel[0] - camRel[0], lookRel[1] - camRel[1], lookRel[2] - camRel[2]);
  lookMat.lookAt(_lookFrom, _lookTo, _cineUp);
  camera.quaternion.setFromRotationMatrix(lookMat);
  camera.updateMatrixWorld();
  camera.getWorldDirection(camForward);
  camUpW.set(0, 1, 0).applyQuaternion(camera.quaternion).normalize();
  camRight.crossVectors(camForward, camUpW).normalize();
  camUp.crossVectors(camRight, camForward).normalize();
  const fov = Number.isFinite(spec.fov) ? spec.fov : (CONFIG.cinematics?.defaultFov ?? 48);
  if (Math.abs(camera.fov - fov) > 0.01) {
    camera.fov = fov;
    camFovDeg = fov;
    camera.updateProjectionMatrix();
  }
  return true;
}

let cineSavedAudio = null;

/** 影片开场前：退出室内/出舱等一切玩家控制态，冻结 AI，清空按键与自动驾驶 */
function prepareCinematicStart() {
  if (onFoot) {
    onFoot = false;
    foot.firstPerson = false;
    foot.keys.w = foot.keys.a = foot.keys.s = foot.keys.d = false;
    if (foot.root) foot.root.visible = false;
    updateFootBar();
  }
  if (interiorOn) toggleInteriorView(false);
  for (const k in keys) keys[k] = false;
  shiftHeld = false;
  dragging = false;
  pressAt = null;
  try { autopilot.cancel(); autopilot.stopOrbit(); } catch { /* 忽略 */ }
  try { docking.cancelApproach?.(); } catch { /* 忽略 */ }
  env.thrustInput = 0;
  env.rcsInput = [0, 0, 0];
  env.rcsGear = null;
  env.rcsLever = null;
  env.impulseActive = false;
  env.impulseBraking = false;
  env.orbitHold = false;
  env.autoVel = null;
  setAiFrozenState(true, { announce: false });
  // 影片期间静音游戏内 BGM 与舰船音效，避免和影片音轨叠加（退出时恢复原增益）
  if (!cineSavedAudio) {
    cineSavedAudio = {
      ship: shipAudio?.master?.gain?.value,
      bgm: bgmPlayer?.gain?.gain?.value,
    };
    if (shipAudio?.master?.gain) shipAudio.master.gain.value = 0;
    if (bgmPlayer?.gain?.gain) bgmPlayer.gain.gain.value = 0;
  }
}

/** 影片结束：恢复相机 FOV / 船体显示 / AI，静止归位；后续主循环自然接管 */
function finishCinematic() {
  document.getElementById('intro-boot-cover')?.remove();
  for (const k in keys) keys[k] = false;
  shiftHeld = false;
  dragging = false;
  pressAt = null;
  env.v = [0, 0, 0];
  env.thrustAccel = 0;
  env.dragAccel = 0;
  env.autoVel = null;
  env.orbitHold = false;
  env.impulseActive = false;
  env.impulseBraking = false;
  env.setWarp?.(false);
  shipRoot.visible = true;
  shipRoot.scale.set(1, 1, 1);
  camera.fov = CONFIG.camera.fovDeg;
  camFovDeg = CONFIG.camera.fovDeg;
  camera.updateProjectionMatrix();
  setAiFrozenState(false, { announce: false });
  if (cineSavedAudio) {
    if (shipAudio?.master?.gain && Number.isFinite(cineSavedAudio.ship)) shipAudio.master.gain.value = cineSavedAudio.ship;
    if (bgmPlayer?.gain?.gain && Number.isFinite(cineSavedAudio.bgm)) bgmPlayer.gain.gain.value = cineSavedAudio.bgm;
    cineSavedAudio = null;
  }
  // 从「游戏开场」进入时开的是窗口全屏；影片结束/按 Esc 退出时恢复窗口模式
  try { window.shipAPI?.setFullscreen?.(false); } catch { /* 忽略 */ }
  acc = 0;
  // 从开始界面选择看片：播完（或 Esc 退出）直接回主页面，不进入游戏场景
  if (returnToStartAfterCinematic) {
    returnToStartAfterCinematic = false;
    try { setTimeout(() => location.reload(), 60); } catch { /* 忽略 */ }
  }
}

function frame(now) {
  __recordFrame(now);
  if (fpsCap > 0) {
    if (now - lastDrawAt < 1000 / fpsCap - 2) return;
    lastDrawAt = now;
  }
  const pAcc = perfMark();
  const raw = Math.min((now - last) / 1000, 0.1);
  last = now;
  acc += raw;

  // 室内视角只在被摧毁时退回室外；曲速可以在室内直接起（起后仍留在室内）
  if (interiorOn && playerDead) toggleInteriorView(false);

  // 加载阶段（planetReady 之前）冻结世界时间：只摆相机、更新行星 LOD 并渲染，
  // 不推进物理/AI/环境时间。否则每次进入场景的加载耗时不同，轨道相位（空间站/轨道舰）、
  // 部署位姿、星云云层等时间相位都会漂移——看起来每次进场景地球明暗、空间站位置都不一样。
  if (!planetReady) {
    acc = 0;
    const groundLift = computeGroundLift();
    if (onFoot) updateFoot(raw); else placeCamera(raw, groundLift);
    shipRoot.position.set(
      (groundLift ? groundLift[0] : 0) + camRender.px,
      (groundLift ? groundLift[1] : 0) + camRender.py,
      (groundLift ? groundLift[2] : 0) + camRender.pz,
    );
    shipRoot.quaternion.copy(controller.quaternion);
    updateAiShips(camRender);
    shipInstancer.update(camera);
    _camFwdArr[0] = camForward.x; _camFwdArr[1] = camForward.y; _camFwdArr[2] = camForward.z;
    updateTerrainFullPin();
    for (const p of planets.values()) p.update(camRender, _camFwdArr);
    updateStarVisibility();
    updateSunDirection();
    if (renderPipeline) renderPipeline.render(); else renderer.render(scene, camera);
    if (fxLayer && fxLayer.hasActiveContent()) fxLayer.render();
    return;
  }

  // 程序化影片模式：跳过玩家输入与物理推进，只按脚本时间线摆放飞船与相机
  let cineActive = false;
  if (cinematic?.active) {
    cinematic.update(raw);
    cineActive = !!cinematic?.active;
  }
  updateCampaignIntro(raw);
  const introShowing = !cineActive && !!campaignIntro?.active;
  const introOrbit = introShowing && campaignIntro.orbit !== false;
  const simPaused = cineActive || introOrbit;   // 仅影片或战役绕舰镜头期间暂停输入/物理/AI

  const inputLocked = campaignControlLock;
  const pitchDir = (onFoot || simPaused || inputLocked) ? 0 : (keys.pitchDown ? +1 : 0) + (keys.pitchUp ? -1 : 0);
  const rollDir = (onFoot || simPaused || inputLocked) ? 0 : (keys.rollLeft ? +1 : 0) + (keys.rollRight ? -1 : 0);
  const yawDir = (onFoot || simPaused || inputLocked) ? 0 : (keys.yawLeft ? +1 : 0) + (keys.yawRight ? -1 : 0);

  // 虫洞穿越中：飞船由虫洞系统沿通道轴线推进，屏蔽一切转头/平移/档位/自动驾驶，
  // 让飞船自动穿过通道（视角拖动与缩放不受限，玩家随时可以看）。
  const inWormhole = !simPaused && !!wormholeSystem?.inTransit;
  if (inWormhole) {
    env.thrustInput = 0;
    env.rcsInput = [0, 0, 0];
    env.rcsGear = null;
    env.rcsLever = null;
    env.impulseActive = false;
    env.impulseBraking = false;
    env.orbitHold = false;
    env.warpActive = false;
  } else if (simPaused) {
    // 影片/入场镜头模式：输入归零
    env.thrustInput = 0;
    env.rcsInput = [0, 0, 0];
    env.rcsGear = null;
    env.rcsLever = null;
    env.impulseActive = false;
    env.impulseBraking = false;
    env.orbitHold = false;
  }
  const ts = (inWormhole || simPaused) ? 1 : effectiveTimeScale();   // 通道内固定 1× 实时，飞满 10 秒

  // 导航/自动驾驶在物理步进之前设定本帧的曲速限速与转向（避免首帧全速冲过头）
  if (!inWormhole && !simPaused) {
    updateNav(raw);
    docking.updateApproach(raw);
    if (!onFoot) autopilot.update(raw);
  }

  // 常规低速推进 = O/L 脉冲档位；RCS 平移 = ↑↓ / ←→ / [ ]
  env.thrustInput = 0;
  env.rcsInput = (inWormhole || simPaused || inputLocked) ? [0, 0, 0] : [
    keys.rcsRight ? 1 : (keys.rcsLeft ? -1 : 0),
    keys.rcsUp ? 1 : (keys.rcsDown ? -1 : 0),
    keys.rcsFwd ? 1 : (keys.rcsBack ? -1 : 0),
  ];
  // 曲速伴飞：允许用正常脉冲档位/RCS 微调相对速度（叠加在曲速基准速度上）
  const warpEscortFormation = autopilot.mode === 'warp-intercept' && autopilot.wi?.phase === 'formation';
  const gearAllowed = !inWormhole && !simPaused && !inputLocked && (
    (env.impulseMode !== 'high' && !env.warpActive && !warpPending
      && !env.impulseActive && !env.impulseBraking && !env.orbitHold
      && autopilot.mode === 'none' && !docking.isApproaching && !docking.isDocked)
    || (warpEscortFormation && env.warpActive)
  );
  env.rcsGear = null;
  env.rcsLever = null;
  env.rcsGear = (gearAllowed && !onFoot && !simPaused) ? rcsGear : null;
  if (!inWormhole && !simPaused) {
    updateVelHold();
    updateVelSync();
  }

  // 固定步长累加器。rAF 的帧间隔常常是 16.6 ms（略小于 DT=16.667 ms），
  // 若严格按 acc >= DT 判定，60 Hz 下会频繁出现"这一帧 0 步、下一帧 2 步"的交替，
  // 飞船姿态就一顿一顿地抖。给 1 ms 容差并夹住残余时间，让 60 Hz 稳定一帧一步。
  let steps = 0;
  updateTimeHud(ts);
  if (simPaused) acc = 0;             // 影片/入场镜头不跑玩家物理，累加器清零避免退出后补帧
  while (!simPaused && acc >= DT - 0.001 && steps < 8) {
    // 一帧只推进一次：advance 内部按 600 个子步封顶，不要再在外面切段放大子步总数
    // 穿越中时间倍率已固定为 1，姿态输入也固定为 0（机头由虫洞系统锁定）
    env.advance(DT, ts, { pitchDir: inWormhole ? 0 : pitchDir, rollDir: inWormhole ? 0 : rollDir, yawDir: inWormhole ? 0 : yawDir, rcs: env.rcsInput });
    acc = Math.max(0, acc - DT);
    steps++;
  }
  // 本帧实际推进的物理模拟时间：战役脚本按它推进，与玩家物理步进严格对齐。
  // 若脚本用 raw rAF 时间，267 km/s 的方块会因 raw 的毫秒级抖动相对固定步进的玩家/相机
  // 每帧前后跳几百米（就是近看方块一直来回抖的原因）。
  const simDt = simPaused ? raw : steps * DT * ts;
  perfAccum(pAcc, 'physics');

  // T6: 本帧要跑的 AI 固定步数（30Hz）；帧间残余计入 aiAcc，积压过多时丢弃避免追帧
  aiAcc += Math.min(raw, 0.1);
  let aiSteps = 0;
  while (aiAcc >= AI_DT - 1e-4 && aiSteps < 3) { aiAcc -= AI_DT; aiSteps++; }
  if (aiAcc < 0) aiAcc = 0;
  if (aiAcc >= AI_DT) aiAcc = AI_DT - 1e-4;
  // 编队舰渲染插值系数（0..1）：fleetAI.updateRenderRel 在本 tick prev→cur 之间插值，抹平 30 Hz 跳步
  if (fleetAI) fleetAI.renderAlpha = aiAcc / AI_DT;
  // 单舰敌舰/空间站 AI 的渲染插值系数（npcCombat.updateWeapons 用它在上一 AI 步与本步间插值）
  if (npcCombat) npcCombat.renderAlpha = aiAcc / AI_DT;

  // 共享舰船网格（T3：AI 软分离查询用；碰撞阶段会按当前位姿再重建）
  rebuildShipGrid();
  // 编队 AI（必须在 updateAiPoses 之前：它接管编队舰的位姿并置 engaged）；运动/决策走固定步长
  if (!aiFrozen && !simPaused) {
    for (let i = 0; i < aiSteps; i++) fleetAI?.update(AI_DT, camRender);
    // 开火调度/充能/光束表现跟渲染帧跑（不能跟 AI 步长，否则视觉会跳）
    fleetAI?.updateWeapons(raw, camRender, simDt);
  }
  // AI 世界位姿 → 战役脚本 → 曲速伴飞跟随 → 停靠跟随（玩家）→ 停靠链（AI）→ 碰撞 → 相机
  updateAiPoses(env.time);
  // 战役脚本必须在碰撞之前更新：否则脚本舰（博格方块）的 s.pos 比玩家慢一帧，
  // 267 km/s 下一帧就是 4.4 km（大于方块护盾尺寸），碰撞检测会永远对不上/直接穿过。
  if (!aiFrozen && !simPaused) campaignRuntime?.update(simDt, camRender);
  if (!simPaused) {
    autopilot.postUpdate(simDt);
    docking.syncDocked();
    resolveDockedPoses();
    // 舰船碰撞（同阵营对 + 敌我对，护盾椭球碰撞；在相机定位前处理，玩家位移本帧即生效）
    resolveShipCollisions();
  }
  // 近地视觉抬升先算出来：室内相机要跟着一起抬，否则舰体被抬起、相机不动，看着像视角被往前拉。
  // 只影响表现，不改物理。
  const groundLift = cineActive ? null : computeGroundLift();
  if (cineActive && cinematic.applyCamera()) {
    // 影片导演已直接写入相机位姿（camRender / camera），不跑玩家相机
  } else if (onFoot) updateFoot(raw);
  else placeCamera(raw, groundLift);
  if (introOrbit) applyCampaignIntroCamera(raw, groundLift);
  // 曲速启动镜头导演：蓄力/拉长/飞走段把相机钉在原地（不追尾）。
  // 室内视角不接管：人坐在舰桥里，镜头必须跟着座舱，不能被拉出去看飞走的船。
  if (!simPaused && !interiorOn && !onFoot && cameraMode !== 'free' && !env.groundContact && warpFx.holdCamera(camRender, camera)) {
    // 镜头导演接管：机位已在「天体中心 + 高精度小量」空间里冻结好，
    // 这里只按冻结值重算渲染偏移（绝对不能拿绝对坐标相减：远域星系 ULP 上百公里）
    camWorld.set(camRender.ax + camRender.x, camRender.ay + camRender.y, camRender.az + camRender.z);
    // 冻结镜头时飞船要按"相对被冻结的机位"摆放（飞走段）
    camRender.px = camRender.sx - camRender.x;
    camRender.py = camRender.sy - camRender.y;
    camRender.pz = camRender.sz - camRender.z;
  }
  // 舰体渲染位置：常规帧直接用相机小偏移的取反（全精度，曲速到 1e18 也不抖）
  shipRoot.position.set(
    (groundLift ? groundLift[0] : 0) + camRender.px,
    (groundLift ? groundLift[1] : 0) + camRender.py,
    (groundLift ? groundLift[2] : 0) + camRender.pz,
  );
  shipRoot.quaternion.copy(controller.quaternion);
  if (interiorOn) {
    // 曲速的“沿船头拉伸/整船消失”是给第三人称看的：室内要保持座舱原样
    shipRoot.visible = true;
    shipRoot.scale.set(1, 1, 1);
  }
  if (cineActive) shipRoot.visible = cinematic.shipVisible;   // 脚本可用 api.ship.setVisible(false) 隐藏本舰
  // 敌舰 AI：移动/开火（必须在 AI 组位置写入之前）；运动/决策走固定步长，武器表现逐帧
  rebuildShipGrid();
  if (!aiFrozen && !simPaused) {
    for (let i = 0; i < aiSteps; i++) npcCombat?.update(AI_DT, camRender);
    npcCombat?.updateWeapons(raw, camRender, simDt);
  }
  // 战役脚本逻辑已在碰撞阶段之前以 simDt 推进；这里只更新光束表现（逐渲染帧 raw dt 淡出）
  campaignRuntime?.updateVisuals?.(raw, camRender);
  // 牵引光束物理：在 AI 位姿写入前平滑推进被牵引目标（接管其位置/速度，不走 AI/轨道/编队）
  if (!aiFrozen && !simPaused) tractorBeam?.updatePhysics(simDt);
  // 编队舰高精度渲染偏移：必须在 updateAiShips 之前算，否则慢一帧——曲速时一帧就是
  // 天文数字级的路程，整支编队会远远落在指挥舰后面。
  if (!aiFrozen && !simPaused) fleetAI?.updateRenderRel?.();
  // AI 舰（相机相对渲染）
  updateAiShips(camRender);
  // 牵引光束视觉/音效：等 shipRoot 与目标 group 位置都写好后再摆光束
  if (!simPaused) tractorBeam?.updateVisual(raw);
  // 护盾-护盾碰撞的轻微护盾受击亮斑（碰撞阶段已记录世界坐标接触点，此时 camRender 已就绪）
  flushCollisionShieldFx(camRender);
  // 编队舰曲速特效：必须在 AI 组位姿写入之后（特效会改舰组的位置/缩放/可见性）
  if (!aiFrozen && !simPaused) fleetAI?.updateWarpFx(raw);
  shipInstancer.update(camera);
  perfAccum(pAcc, 'aiCam');
  // 武器/锁定/护盾（依赖本帧更新后的舰体与 AI 位置）
  combat?.update(raw, simDt);
  // 相位炮特效全局共享池：命中爆闪 + 舰体燃烧爆炸，玩家 / AI / 编队 / 战役统一在这里推进一次
  _camRelArr[0] = camRender.x; _camRelArr[1] = camRender.y; _camRelArr[2] = camRender.z;
  updatePhaserHitFlashFx(raw, _camRelArr, simDt);
  updatePhaserImpactFx(raw, _camRelArr, simDt);
  // 本舰被摧毁：爆炸碎片；10 秒安静期结束后才弹出死亡/接管界面
  for (let i = deathExplosions.length - 1; i >= 0; i--) {
    if (!deathExplosions[i].update(raw, camRender)) deathExplosions.splice(i, 1);
  }
  if (playerDead && !deathReady && performance.now() - deathShownAt >= 10000) {
    deathReady = true;
    buildDeathShipList();
    deathEl.root?.classList.add('show', 'ready');
    if (deathEl.hint) deathEl.hint.textContent = L('选择一艘飞船继续当前世界（当前进度保留），或退出到主界面',
      'Choose a ship to continue in this world (progress preserved), or exit to the main menu');
  }
  _camFwdArr[0] = camForward.x; _camFwdArr[1] = camForward.y; _camFwdArr[2] = camForward.z;
  updateTerrainFullPin();
  for (const p of planets.values()) p.update(camRender, _camFwdArr);
  updatePlanetStreaming(camWorld);
  // 巴久兰虫洞：摆位 / 开合 / 穿越（必须在 placeCamera 之后，用 camRender 的相对坐标）
  wormholeSystem?.update(raw, camRender, camera);
  // 体积星云：相机相对定位 + 自适应光线步进步数
  nebula?.update(raw, camRender);
  vgerNebula?.update(raw, camRender);
  updateStarVisibility();
  updateSunDirection();
  perfAccum(pAcc, 'world');

  // 曲速表现层 + 音效（只读 env.warpActive 等状态，不参与任何玩法判定）
  if (warpFx.state === 'cruising' && !env.warpActive) {
    // 自动到达 / 冲过头 / 撞地导致的曲速结束，同样走退出表现
    if (warpFx.beginExit()) shipAudio.play('warpExit');
  }
  warpFx.update(raw, warpSpeed(env.warpActive ? env.warpFactor : 0), camWorld);
  shipAudio.setLoop('engine', warpFx.warpVisual);
  shipAudio.setLoop('rcs', !env.warpActive
    && (pitchDir !== 0 || rollDir !== 0 || yawDir !== 0
      || env.rcsInput[0] !== 0 || env.rcsInput[1] !== 0));

  frames++;
  fpsT += raw;
  if (fpsT >= 0.5) { fps = frames / fpsT; frames = 0; fpsT = 0; }
  if (!cineActive) updateHud(fps);
  perfAccum(pAcc, 'fxHud');
  if (renderPipeline) renderPipeline.render(); else renderer.render(scene, camera);
  if (fxLayer && fxLayer.hasActiveContent()) fxLayer.render();
  perfAccum(pAcc, 'render');
  perfFinish(pAcc);
}

// ---------------- 开局位置：按场景编辑器里的部署方式出生
/** 轨道/星球旁定点/深空/巡逻：不需要等 AI 舰构建，先放好玩家位姿 */
function spawnPlayerFromScenario(def) {
  if (!def || def.dockedTo) return false;
  const placement = placementOf(def);
  const setAttitude = (forward, up) => {
    controller.setAttitude(
      new Vector3(forward[0], forward[1], forward[2]).normalize(),
      new Vector3(up[0], up[1], up[2]).normalize(),
      0,
    );
    controller.position.set(env.p[0], env.p[1], env.p[2]);
  };

  if (placement === 'patrol' && def.patrol?.waypoints_helio_m?.length >= 2) {
    const pts = def.patrol.waypoints_helio_m.map((p) => helioToGame(p));
    env.p = pts[0].slice();
    env.v = [0, 0, 0];
    const key = nearestBodyKeyHelio(def.patrol.waypoints_helio_m[0]);
    const center = bodyGamePos(key);
    const up = [
      env.p[0] - center[0], env.p[1] - center[1], env.p[2] - center[2],
    ];
    const fwd = [
      pts[1][0] - pts[0][0], pts[1][1] - pts[0][1], pts[1][2] - pts[0][2],
    ];
    setAttitude(fwd, up);
    return true;
  }

  if (placement === 'fixed' && def.fixed) {
    let gp;
    if (def.fixed.bodyKey) {
      const body = env.bodies.find((b) => b.key === def.fixed.bodyKey);
      if (!body) return false;
      const basis = orbitBasis(def.fixed.inc_deg ?? 28, def.fixed.node_deg ?? 20);
      const R = body.R + (Number(def.fixed.alt_m)
        || defaultOrbitKm(def.fixed.bodyKey) * 1000);
      const th = Number(def.fixed.phase) || 0;
      const c = Math.cos(th), s = Math.sin(th);
      const rel = [
        (basis.e1[0] * c + basis.e2[0] * s) * R,
        (basis.e1[1] * c + basis.e2[1] * s) * R,
        (basis.e1[2] * c + basis.e2[2] * s) * R,
      ];
      gp = [body.center[0] + rel[0], body.center[1] + rel[1], body.center[2] + rel[2]];
      env.p = gp;
      const dir = def.fixed.direction === 'retrograde' ? -1 : 1;
      const tangent = [
        -basis.e1[0] * s + basis.e2[0] * c,
        -basis.e1[1] * s + basis.e2[1] * c,
        -basis.e1[2] * s + basis.e2[2] * c,
      ].map((v) => v * dir);
      setAttitude(tangent, rel);
    } else {
      const hp = def.fixed.position_helio_m ?? [0, 0, 0];
      gp = helioToGame(hp);
      env.p = gp;
      const key = nearestBodyKeyHelio(hp);
      const center = bodyGamePos(key);
      setAttitude(
        [center[0] - gp[0], center[1] - gp[1], center[2] - gp[2]],
        [0, 1, 0],
      );
    }
    env.v = [0, 0, 0];
    controller.position.set(env.p[0], env.p[1], env.p[2]);
    return true;
  }

  if (placement === 'orbit' && def.orbit) {
    const key = def.orbit.bodyKey ?? 'earth';
    const body = env.bodies.find((b) => b.key === key);
    if (!body) return false;
    const R = body.R + (Number(def.orbit.alt_m) || defaultOrbitKm(key) * 1000);
    // 旧空间站的 aboveStart：相对当前地面出生点上方停靠，保持旧行为
    if (def.orbit.aboveStart && key === 'earth') {
      const up = new Vector3(...env.up).normalize();
      let tangent = new Vector3(...env.initialEast).normalize();
      if (Math.abs(tangent.dot(up)) > 0.999) tangent.set(1, 0, 0);
      const radial = up;
      const base = new Vector3(...env.p).sub(new Vector3(...body.center)).normalize()
        .multiplyScalar(R).add(new Vector3(...body.center));
      const pos = base.addScaledVector(tangent, def.orbit.lateral_m ?? 0);
      env.p = [pos.x, pos.y, pos.z];
      env.v = [0, 0, 0];
      // 该分支只有地球船坞：它是定点设施，不绕行也不受引力下落（omega=0 运动学锚定）
      const rel = [pos.x - body.center[0], pos.y - body.center[1], pos.z - body.center[2]];
      const e1 = new Vector3(...rel).normalize();
      const e2 = tangent.clone().addScaledVector(e1, -tangent.dot(e1));
      if (e2.lengthSq() < 1e-12) e2.set(0, 1, 0).addScaledVector(e1, -e1.y);
      e2.normalize();
      env.startOrbitHold({
        center: body.center,
        R: new Vector3(...rel).length(),
        e1: [e1.x, e1.y, e1.z],
        e2: [e2.x, e2.y, e2.z],
        angle: 0,
        omega: 0,
        bodyR: body.R,
        bodyName: String(body.profile?.name ?? body.key ?? ''),
      });
      setAttitude(
        [tangent.x, tangent.y, tangent.z],
        [radial.x, radial.y, radial.z],
      );
      return true;
    }
    const basis = orbitBasis(def.orbit.inc_deg ?? 28, def.orbit.node_deg ?? 20);
    const dir = def.orbit.direction === 'retrograde' ? -1 : 1;
    const omega = Math.sqrt((body.mu ?? EARTH_MU) / (R * R * R)) * dir;
    const th = Number(def.orbit.phase) || 0;
    const c = Math.cos(th), s = Math.sin(th);
    const rel = [
      (basis.e1[0] * c + basis.e2[0] * s) * R,
      (basis.e1[1] * c + basis.e2[1] * s) * R,
      (basis.e1[2] * c + basis.e2[2] * s) * R,
    ];
    env.p = [body.center[0] + rel[0], body.center[1] + rel[1], body.center[2] + rel[2]];
    const tangent = [
      (-basis.e1[0] * s + basis.e2[0] * c) * dir,
      (-basis.e1[1] * s + basis.e2[1] * c) * dir,
      (-basis.e1[2] * s + basis.e2[2] * c) * dir,
    ];
    const speed = R * Math.abs(omega);
    env.v = [
      (tangent[0] / (Math.hypot(...tangent) || 1)) * speed,
      (tangent[1] / (Math.hypot(...tangent) || 1)) * speed,
      (tangent[2] / (Math.hypot(...tangent) || 1)) * speed,
    ];
    setAttitude(tangent, rel);
    return true;
  }
  return false;
}

/** 停靠出生：目标 AI 舰已构建后，直接放到目标对接口并进入停靠状态 */
function spawnPlayerDocked(def) {
  if (!def?.dockedTo) return false;
  const t = aiShips.find((s) => s.id === def.dockedTo.targetId);
  if (!t) return false;
  const maxPort = Math.max(0, (t.def?.dockingPorts?.length ?? 1) - 1);
  const idx = Math.max(0, Math.min(maxPort, Number(def.dockedTo.port) || 0));
  const pose = dockingPose(t, idx, def);
  if (!pose) return false;
  // 精确落位：目标 rel（换算到玩家锚系）+ 停靠偏移 off，避免远星系绝对坐标量化错位
  const tr = relIn(t, env.relBase.center);
  env.placeRel(env.relBase, [tr[0] + pose.off.x, tr[1] + pose.off.y, tr[2] + pose.off.z]);
  env.v = [t.vel[0], t.vel[1], t.vel[2]];
  controller.setAttitude(pose.forward, pose.up, 0);
  controller.position.set(env.p[0], env.p[1], env.p[2]);
  env.autoVel = null;
  env.orbitHold = null;
  env.impulseActive = false;
  env.impulseBraking = false;
  docking.setPlayerDocked({ targetId: t.id, portIndex: idx });
  return true;
}

// ---------------- 启动
async function boot() {
  // 先选船（--smoke / noinput 自动选第一艘；?ship=id 指定）
  const params = new URLSearchParams(location.search);
  const autoShip = params.get('ship') || (NO_INPUT ? true : null);
  let defs = await loadShipCatalog();
  campaignList = await listCampaigns();
  // 保存过的世界默认选中上次作为玩家保存的飞船
  let startMeta = null;
  try {
    const info = await window.shipAPI?.worldsSnapshot?.();
    if (info?.ok) startMeta = info;
  } catch { /* 忽略 */ }
  let picked = await presentStartScreen(defs, {
    auto: autoShip,
    campaign: params.get('campaign'),
    preferredId: startMeta?.snapshot?.playerId ?? '',
  });
  // 开始界面里可能切换了世界：重新读取当前世界的飞船清单，避免沿用上一个世界的舰队
  {
    const fresh = await loadShipCatalog();
    if (fresh?.length) {
      defs = fresh;
      if (picked && picked.def) picked.def = fresh.find((d) => d.id === picked.def.id) ?? picked.def;
      else if (picked) picked = fresh.find((d) => d.id === picked.id) ?? picked;
    }
  }
  let selected = picked?.def ?? picked;
  const startCampaignId = picked?.campaignId ?? '';
  const campaignChoice = picked?.campaignChoice ?? null;
  let campaignEntry = null;
  let campaignFixedPlayer = false;
  let campaignFleetActive = false;
  // 战役入口一律按战役/程序出生地重新落地（不恢复世界快照里的旧玩家位姿）
  let campaignSpawnOverride = !!startCampaignId;
  const pendingCinematic = params.get('cinematic') || picked?.cinematic || '';
  returnToStartAfterCinematic = !params.get('cinematic') && !!picked?.returnToStart;
  if (!selected) throw new Error(L('ships/ 中没有可用飞船，请用飞船编辑器新建', 'No usable ships in ships/ · create one with the ship editor'));
  worldCatalogDefs = defs.slice();
  // 当前世界信息与运行态快照元信息（开始界面可能已切换世界，必须在选完船之后读）
  try {
    const info = await window.shipAPI?.worldsSnapshot?.();
    if (info?.ok) {
      activeWorldInfo = info.world ?? null;
      activeWorldSnapshot = info.snapshot ?? null;
    }
  } catch (e) { console.warn('WORLD_SNAPSHOT_META_FAIL ' + (e?.message || e)); }
  // 战役：只在当前世界基础上追加飞船/行为（引用的飞船类不存在则跳过该艘，世界场景保持不变）
  {
    const campData = startCampaignId ? await readCampaign(startCampaignId) : null;
    const prep = await prepareCampaign(campData, defs);
    campaignRuntime = prep.runtime;
    if (campaignRuntime) {
      currentCampaignId = startCampaignId;
      for (const d of prep.defs) {
        const i = defs.findIndex((x) => x.id === d.id);
        if (i >= 0) defs[i] = d; else defs.push(d);
      }
      campaignEntry = campaignRuntime.entry ?? normalizeCampaignEntry(campData);
      // 战役指定玩家飞船：用该舰（世界已有单位优先，其次按 classId 读 ship.json），出生地取该舰自己的部署位置
      if (campaignEntry.player) {
        let forcedDef = findForcedPlayerDef(defs, campaignEntry);
        if (!forcedDef) {
          const probe = campaignEntry.player.classId || campaignEntry.player.shipId;
          try {
            const r = await window.shipAPI?.readClass?.(probe);
            const cls = r?.ok ? r.classDef : null;
            if (cls) {
              forcedDef = mergeShipInstance(cls, {
                id: probe, classId: probe,
                name: cls.name ?? probe, shortName: cls.shortName ?? cls.name ?? probe,
                role: 'friendly', playable: true,
              });
            }
          } catch (e) { console.warn('CAMPAIGN_FORCED_CLASS_FAIL ' + probe + ' :: ' + (e?.message || e)); }
        }
        if (forcedDef) {
          selected = { ...forcedDef };
          campaignFixedPlayer = true;
          // 专属出生地 > 该舰自身在世界里的部署位置 > 程序指定通用出生地
          if (campaignEntry.playerPlacement) selected = withPlacement(selected, campaignEntry.playerPlacement);
          else if (!hasPlacement(selected) && campaignEntry.spawn) selected = withPlacement(selected, campaignEntry.spawn);
          console.log('CAMPAIGN_PLAYER_FORCED ' + JSON.stringify({ id: forcedDef.id, classId: forcedDef.classId }));
        } else {
          console.warn('CAMPAIGN_PLAYER_MISSING ' + JSON.stringify(campaignEntry.player));
        }
      } else if (campaignEntry.spawn) {
        // 未指定玩家舰：用玩家选的船，但出生地仍是程序指定的玩家出生地
        selected = withPlacement(selected, campaignEntry.spawn);
      }
      console.log('CAMPAIGN_PREPARED ' + JSON.stringify({
        id: startCampaignId, name: campaignRuntime.name,
        added: prep.defs.map((d) => d.id), skipped: prep.skipped.map((s) => s.classId || s.id),
        forcedPlayer: campaignFixedPlayer ? (selected.id ?? selected.classId) : null,
        spawnOverride: hasPlacement(selected),
      }));
    }
  }
  playerDef = selected;
  env.applyColliders(selected.colliders);
  // 开局天体先把高度图烘好再落地停放，避免出生点按光滑海平面算完才被 15 km 山脉埋住
  if (isTerrainEnabled() && PROFILES[PLANET_KEY]?.terrainable) {
    await ensurePlanetTerrainMap(PLANET_KEY, PROFILES[PLANET_KEY]);
  }
  env.initParked();
  // 场景编辑器里配置了轨道/定点/巡逻的舰船：直接在该位置开局，而不是地面
  spawnPlayerFromScenario(selected);
  // 战役可选/预设舰队：按玩家编成或战役预设生成僚舰定义，加入本局 defs 由 buildAiShips 统一建实体；
  // 舰队完全可选（可为 0 艘，即单舰/单舰对打），受 entry.maxFleet 限制。
  if (campaignEntry) {
    const fleetList = resolveFleetList(campaignEntry, campaignChoice?.fleet);
    if (fleetList.length) {
      const usedIds = new Set(defs.map((d) => String(d.id)));
      const classDefCache = new Map();
      const getBase = async (classId) => {
        if (classDefCache.has(classId)) return classDefCache.get(classId);
        let base = defs.find((d) => String(d.classId ?? d.id) === classId && d.sceneDefault !== false)
          ?? defs.find((d) => String(d.classId ?? d.id) === classId)
          ?? null;
        if (!base) {
          try {
            const r = await window.shipAPI?.readClass?.(classId);
            const cls = r?.ok ? r.classDef : null;
            if (cls) base = mergeShipInstance(cls, {
              id: classId, classId, name: cls.name ?? classId, shortName: cls.shortName ?? cls.name ?? classId,
              role: 'friendly', playable: true,
            });
          } catch (e) { console.warn('CAMPAIGN_FLEET_CLASS_FAIL ' + classId + ' :: ' + (e?.message || e)); }
        }
        classDefCache.set(classId, base);
        return base;
      };
      const fleetPlacement = (idx) => {
        const src = placementOf(selected);
        if (selected.patrol?.waypoints_helio_m?.length >= 2) return { patrol: JSON.parse(JSON.stringify(selected.patrol)) };
        if (src === 'fixed' && selected.fixed?.bodyKey) {
          const f = JSON.parse(JSON.stringify(selected.fixed));
          f.phase = (Number(f.phase) || 0) + idx * 0.035;
          return { fixed: f };
        }
        if (selected.orbit) {
          const o = JSON.parse(JSON.stringify(selected.orbit));
          o.phase = (Number(o.phase) || 0) + idx * 0.03;
          return { orbit: o };
        }
        if (selected.fixed?.position_helio_m) return { fixed: JSON.parse(JSON.stringify(selected.fixed)) };
        // 未部署/停靠出生：先以玩家当前出生点为深空定点，进场后由 fleetAI.snapFleetToPlayer() 排到玩家周围
        return { fixed: { position_helio_m: gameToHelio(env.p.slice()) } };
      };
      let fleetIdx = 0;
      const fleetDefs = [];
      for (const item of fleetList) {
        const base = await getBase(String(item.classId));
        if (!base) { console.warn('CAMPAIGN_FLEET_MISSING ' + item.classId); continue; }
        for (let k = 0; k < item.count; k++) {
          let id = `campaign-fleet-${item.classId}-${k + 1}`;
          let suffix = 2;
          while (usedIds.has(id) || defs.some((d) => String(d.id) === id)) id = `campaign-fleet-${item.classId}-${k + 1}-${suffix++}`;
          usedIds.add(id);
          let def = {
            ...base,
            id,
            classId: String(item.classId),
            name: base.name ?? base.shortName ?? item.classId,
            shortName: base.shortName ?? base.name ?? item.classId,
            role: 'friendly',
            playable: true,
            sceneDefault: true,
            fleet: { id: CAMPAIGN_FLEET_ID },
          };
          delete def.runtime;
          delete def._dup;
          delete def.campaignShip;
          delete def.campaignAi;
          def = withPlacement(def, fleetPlacement(fleetIdx++));
          fleetDefs.push(def);
        }
      }
      if (fleetDefs.length) {
        defs.push(...fleetDefs);
        worldCatalogDefs.push(...fleetDefs);
        selected.fleet = { id: CAMPAIGN_FLEET_ID };
        campaignFleetActive = true;
        console.log('CAMPAIGN_FLEET_DEFS ' + JSON.stringify(fleetDefs.map((d) => ({ id: d.id, classId: d.classId }))));
      }
    }
  }
  // 进入游戏默认推进：常规（低速）脉冲，O/L 正/反推力；不是高速档
  env.setImpulseMode('normal');
  env.setImpulse(false, 0);
  controller.setThrottleLevel(2);
  el.banner.style.display = 'block';
  el.banner.textContent = `LOADING ${selected.shortName}…`;
  showLoading();
  setLoading(0.01, L('初始化渲染器…', 'Initializing renderer…'), selected.shortName ?? '');
  await yieldForPaint();

  await createRenderer();
  await initEnvironmentLighting();
  // 面板行为约定："默认" = 启动时这套 CONFIG.look 调校值（与进游戏第一眼完全一致）；"原版" = 我改布光之前的老画面
  applyLook(lookParams);
  bootLookSnapshot = readLookFromScene();   // 先抓一版，船加载完后再抓一次最终版
  lookPanel = createLookPanel({
    params: lookParams, defaults: () => bootLookSnapshot, preset: lookDefaults, onChange: applyLook,
    canToggle: () => true,
    gfx: {
      get: () => {
        const bloomOn = (() => {
          try {
            const bn = window.__bloomNode;
            const st = bn ? bn.strength.value : (lookParams?.bloomStrength ?? LOOK.bloom?.strength ?? 0);
            return gfxState.hdr && st > 0.0005;
          } catch (_) { return false; }
        })();
        return {
          hdr: gfxState.hdr, fxaa: gfxState.fxaa, samples: gfxState.samples, resMode: gfxState.resMode,
          tone: gfxState.tone, unlit: unlitTextureMode, farLod: farLodEnabled, bloom: bloomOn,
        };
      },
      set: (key, value) => {
        if (key === 'unlit') {
          applyUnlitTextureMode(!!value);
          // 贴图直出材质 toneMapped=false，但 HDR 关/开由 applyUnlitTextureMode 统一处理
        } else if (key === 'farLod') {
          setFarLodEnabled(!!value);
          try { localStorage.setItem('farLodEnabled', farLodEnabled ? '1' : '0'); } catch (_) { /* ignore */ }
        } else if (key === 'bloom') {
          setGfxField('bloom', !!value);
        } else if (key === 'hdr') {
          if (value && unlitTextureMode) { applyUnlitTextureMode(false); gfxState.hdr = true; applyGfxRuntime(); }
          else setGfxField('hdr', !!value);
        } else if (key === 'fxaa' || key === 'samples' || key === 'resMode' || key === 'tone') {
          setGfxField(key, value);
        }
        try { lookPanel?.refreshGfx?.(); } catch (_) { /* ignore */ }
      },
    },
  });
  window.__lookPanel = lookPanel;
  window.__applyLook = applyLook;
  applyLook(lookParams);
  fxLayer = new FxLayer({ renderer, camera });
  createMainPipeline();
  applyLook(lookParams);   // createMainPipeline 可能刚建好 bloomNode，把面板当前值同步过去
  placeCamera();
  renderer.setAnimationLoop(frame);
  setLoading(0.05, L('加载玩家舰船…', 'Loading player ship…'), selected.shortName ?? '');
  await yieldForPaint();

  const { group, axisLine: ax, colliderGroup: cg, metrics } = await loadShip(
    resolveShipModelUrl(selected),
    (p) => {
      el.banner.textContent = `LOADING ${selected.shortName}… ${(p * 100).toFixed(0)}%`;
      setLoading(0.05 + 0.13 * p, L('加载玩家舰船…', 'Loading player ship…'), selected.shortName ?? '');
    },
    selected,
  );
  shipRoot.add(group);
  playerGroup = group;
  applyLook(lookParams);
  bootLookSnapshot = readLookFromScene();
  // 舰桥内饰：配置了就加载 + 自动挖空（没配置的船 I 键不切室内）
  const wantInterior = new URLSearchParams(location.search).get('interior') === '1';
  setLoading(0.18, L('准备舰桥内饰…', 'Preparing bridge interior…'), selected.classId ?? selected.id ?? '');
  await yieldForPaint();
  await refreshPlayerInterior(group, selected);
  if (wantInterior) toggleInteriorView(true);   // ?interior=1：截图/巡检直接进室内
  // 同级舰共享模型；其它 AI 舰按各自 class 文件夹加载（或克隆玩家模型）
  // 场景只放 index.json 里显式配置的舰；未配置的类只在开始列表里可选，不自动刷进场景
  const others = defs.filter((d) => d.id !== selected.id && d.sceneDefault !== false);
  setLoading(0.20, L('加载 AI 舰队…', 'Loading AI fleet…'), '');
  await yieldForPaint();
  await buildAiShips(others, group, (done, total, detail) => {
    setLoading(0.20 + 0.22 * (done / Math.max(1, total)), L('加载 AI 舰队…', 'Loading AI fleet…'), detail || `${done}/${total}`);
  });
  // AI 舰（敌舰/友舰）的武器音效按各自 ship.json 的 audio 配置预载；URL 组合相同的舰只解码一次
  for (const s of aiShips) void shipAudio.prepareCombatFor?.(s.def);
  // 场景编辑器里把舰船编进了编队，玩家又选了其中一艘友舰：
  // 整支编队直接归玩家指挥（跟随玩家、HUD 可下指令），不需要再在游戏里集结。
  const pf = selected.fleet;
  if (pf?.id && (selected.role !== 'enemy' || pf.id === CAMPAIGN_FLEET_ID)) {
    for (const s of aiShips) {
      if (s.def?.fleet?.id === pf.id) s.playerFleet = true;
    }
  }
  // 同型舰合并为实例化网格，舰队规模下大幅减少 draw call；同时烘焙远距低模代理（几何烘焙）
  setLoading(0.42, L('几何烘焙：实例化合批与远距低模…', 'Baking geometry · instancing & LOD…'), '');
  await yieldForPaint();
  const geoBake = await shipInstancer.buildAsync(aiShips, (done, total, key) => {
    setLoading(0.42 + 0.14 * (done / Math.max(1, total)), L('几何烘焙：实例化合批与远距低模…', 'Baking geometry · instancing & LOD…'), `${done}/${total} ${key || ''}`);
  }, yieldForPaint);
  window.__geoBake = geoBake;
  setLoading(0.56, L('初始化战斗与 AI 系统…', 'Initializing combat & AI systems…'), '');
  await yieldForPaint();

  // 巴久兰虫洞：Bajor 侧洞口在 DS9 旁约 40 km、比 DS9 略高约 3 km（按场景里手动摆放的 DS9 位置），另一端在 7 万光年外 Idran 星系的 New Bajor
  wormholeSystem = new BajoranWormholeSystem({
    scene, camera, env, controller,
    ships: aiShips,
    ds9Def: (worldCatalogDefs || []).find((d) => d.id === 'ds9-bajor') ?? null,
    onBanner: (msg) => flashBanner(msg),
    // 进洞前清掉随动保持/速度同步：否则出洞后它们每帧改写 autoVel，会把船拉回旧目标
    onEnter: () => {
      autopilot.cancel();
      releaseVelHold();
      releaseVelSync();
    },
    onPass: (to) => {
      // 玩家穿过虫洞：整支编队一起搬过去（否则友舰留在旧星系追不过来）
      fleetAI?.snapFleetToPlayer();
      opsMenu.render();
      flashBanner(to.key === 'idran'
        ? L('已穿越虫洞 · Gamma 象限 · Idran 星系', 'Wormhole transit · Gamma Quadrant · Idran system')
        : L('已穿越虫洞 · Alpha 象限 · Bajor 星系', 'Wormhole transit · Alpha Quadrant · Bajor system'));
    },
  });
  window.__wormholeSystem = wormholeSystem;

  // 停靠出生要等母舰/空间站构建完成：直接放到对接口并进入停靠状态
  if (selected.dockedTo) {
    if (spawnPlayerDocked(selected)) {
      // 停靠开局时稍微拉远并抬高镜头，避免相机卡在空间站/舱壁内部
      rig.distance = Math.max(rig.distance, 2600);
      rig.pitch = Math.max(rig.pitch, 0.45);
      placeCamera();
      flashBanner(L(`开局停靠 · ${selected.dockedTo.targetId}`, `Spawn docked · ${selected.dockedTo.targetId}`));
    } else {
      flashBanner(L('停靠目标不存在 · 已按默认位置开局', 'Dock target missing · spawned at default position'));
    }
  }

  combat = new CombatSystem({
    scene, camera, shipRoot,
    fx: fxLayer,
    hullWidth_m: metrics.hullWidth_m,
    def: selected,
    getCamWorld: () => camWorld,
    getCamRender: () => camRender,
    getShipQuat: () => controller.quaternion,
    getShipVel: () => env.v,
    aiShips,
    audio: shipAudio,
    onBanner: (msg) => flashBanner(msg),
    canFire: () => !playerDead && !warpPending && !campaignControlLock,
    isInteriorView: () => interiorOn,
    onBeforeExplode: (t) => shipInstancer.destroyed(t),
    // 着火前把实例化 AI 舰登记为 burning：留在实例批次里，整批切到实例版受损材质（按 burnRow 取各自的燃烧数据）；
    // 燃烧斑自然淡去后撤销登记，批次内没有其它着火舰时切回原材质
    onHullBurn: (t) => shipInstancer.burnOn(t),
    onHullBurnExpire: (t) => {
      shipInstancer.burnOff(t);
      if (aiShips.includes(t) && !t.dead && !shipRoot.children.includes(t.group)) shipInstancer.reattach(t);
    },
    onPlayerDestroyed: () => onPlayerShipDestroyed(),
    onTargetDestroyed: (t) => {
      if (autopilot.ic?.target === t || autopilot.mv?.target === t || autopilot.wi?.target === t) autopilot.cancel();
      if (docking.menuTargetId && docking.menuTargetId === t.id) docking.cancelApproach();
    },
  });
  window.__combat = combat;
  window.__fxLayer = fxLayer;
  npcCombat = new NpcCombat({
    scene, camera, fx: fxLayer, aiShips, audio: shipAudio, spatialGrid: aiGrid,
    getPlayer: () => ({
      pos: env.p,
      vel: env.v,
      quat: controller.quaternion,
      center: env.relBase.center, relBody: env.rel,
      name: playerDef.shortName ?? playerDef.name,
      def: playerDef,
      group: playerGroup,
      alive: (combat?.playerHealth?.hull ?? 1) > 0,
      // 隐形生效：敌舰 AI 不再把它当目标（不会攻击）
      stealth: !!combat?.playerHidden,
      // 曲速中：巡逻舰不把玩家当交战目标，保持曲速巡航
      warp: env.warpActive || warpPending,
    }),
    getCamWorld: () => camWorld,
    getCamRender: () => camRender,
    damageShip: (t, sh, h, hp, atk, force) => combat?.damageShip(t, sh, h, hp, atk, force),
    damagePlayer: (sh, h, from) => combat?.damagePlayer(sh, h, from),
    hitShield: (t, p, k) => combat?.hitShield(t, p, k),
    shieldBeamHit: (t, p, k) => combat?.shieldBeamHit(t, p, k),
    // 目标护盾是否还在：护盾在时 AI 光束止于护盾表面，护盾归零后才延伸进舰体
    shieldAlive: (t) => (t?.type === 'player'
      ? (combat?.isPlayerShieldUp?.() ?? ((combat?.playerHealth?.shield ?? 0) > 0))
      : !!t?.ship && (combat?.isAiShieldUp?.(t.ship) ?? ((combat?.aiHealth?.get(t.ship)?.shield ?? 0) > 0))),
    onBanner: (msg) => flashBanner(msg),
  });
  window.__aiShips = aiShips;
  window.__npcCombat = npcCombat;
  // 编队 AI：接管 def.fleet 配置的敌舰编队 + 玩家集结的友舰编队
  fleetAI = new FleetAI({
    scene, camera, fx: fxLayer, aiShips, audio: shipAudio, spatialGrid: aiGrid,
    getPlayer: () => ({
      pos: env.p,
      vel: env.v,
      quat: controller.quaternion,
      center: env.relBase.center, relBody: env.rel,
      name: playerDef.shortName ?? playerDef.name,
      def: playerDef,
      group: playerGroup,
      alive: (combat?.playerHealth?.hull ?? 1) > 0,
      stealth: !!combat?.playerHidden,
    }),
    // 玩家相对渲染锚点（天体中心）的高精度偏移：编队跟随/攻击用它在远星系消除抖动
    getPlayerRel: () => env.rel,
    // 玩家当前锁定目标（集火模式用）：T2 层2 只把敌舰喂给武器链；
    // 开启「强制友军交火（测试）」后，锁定的友舰也喂给编队，让舰队跟随锁定攻击友舰。
    getPlayerLock: () => {
      const l = combat?.lock;
      return (l && (l.def?.role === 'enemy' || combat?.allowFriendlyFire)) ? l : null;
    },
    getCamRender: () => camRender,
    getSystemKey: () => env.nearestBody()?.body?.key ?? 'earth',
    getEnvTime: () => env.time,
    // 玩家曲速状态：编队舰跟着一起进出曲速（特效与玩家完全同款）
    getWarpState: () => ({ pending: warpPending, active: env.warpActive, factor: env.warpFactor }),
    // 环境天体列表（{ center, R }）：环绕模式避让星球/太阳用
    getBodies: () => env.bodies,
    damageShip: (t, sh, h, hp, atk, force) => combat?.damageShip(t, sh, h, hp, atk, force),
    damagePlayer: (sh, h, from) => combat?.damagePlayer(sh, h, from),
    hitShield: (t, p, k) => combat?.hitShield(t, p, k),
    shieldBeamHit: (t, p, k) => combat?.shieldBeamHit(t, p, k),
    // 目标护盾是否还在：护盾在时编队光束止于护盾表面，护盾归零后才延伸进舰体
    shieldAlive: (t) => (t?.kind === 'player'
      ? (combat?.isPlayerShieldUp?.() ?? ((combat?.playerHealth?.shield ?? 0) > 0))
      : !!t?.ship && (combat?.isAiShieldUp?.(t.ship) ?? ((combat?.aiHealth?.get(t.ship)?.shield ?? 0) > 0))),
    onBanner: (msg) => flashBanner(msg),
  });
  window.__fleetAI = fleetAI;
  // 牵引光束：F 开关，作用于锁定目标 / N 手动瞄准指到的舰；左侧滑块控制同步/牵引/推斥
  tractorBeam = new TractorBeamSystem({
    scene,
    audio: shipAudio,
    getPlayerDef: () => playerDef,
    getCombat: () => combat,
    getShipRoot: () => shipRoot,
    getController: () => controller,
    getEnv: () => env,
    getCamRender: () => camRender,
    onBanner: (msg) => flashBanner(msg),
    getPlayerAlive: () => !playerDead && (combat?.playerHealth?.hull ?? 1) > 0,
  });
  window.__tractorBeam = tractorBeam;
  // T4: 敌舰战斗机与编队共用同一张目标配额表
  if (npcCombat) npcCombat.targetQuota = fleetAI.targetQuota;
  // 战役运行时挂载：确保战役舰都在场景里（模型缺失的直接跳过），挂 AI 脚本与 HUD 覆盖
  if (campaignRuntime) {
    for (const d of campaignRuntime.shipDefs ?? []) {
      if (d.campaignShip?.deferred) continue;   // 延迟生成舰：由战役脚本 ctx.spawnShip 运行时创建
      if (aiShips.some((s) => s.id === d.id)) continue;
      try {
        const gm = await createAiShipGroup(d, playerGroup);
        if (!gm) continue;
        const ent = createAiShipEntity(d, gm.g, gm.metrics, aiShips.length);
        if (ent) {
          ent.campaignSpawned = true;
          ent.group.visible = false;
          ent.group.quaternion.copy(ent.quat);
        }
      } catch (e) { console.warn('CAMPAIGN_SHIP_SKIP ' + d.id + ' :: ' + (e?.message || e)); }
    }
    for (const s of aiShips) {
      if (campaignRuntime.shipDefs?.some((d) => d.id === s.def?.id)) s.campaignSpawned = true;
    }
    campaignRuntime.attach({
      aiShips, combat, fleetAI, audio: shipAudio, fx: fxLayer,
      getPlayer: campaignPlayerInfo,
      camRenderRef: () => camRender,
      getWarpState: () => ({ pending: warpPending, active: env.warpActive, factor: env.warpFactor }),
      spawnShip: campaignSpawnShip,
      fireTorpedo: campaignFireTorpedo,
      setPlayerWarp: campaignSetPlayerWarp,
      setControlLock: campaignSetControlLock,
      onBanner: (msg, ms) => flashBanner(msg, ms),
    });
    window.__campaign = campaignRuntime;
    if (campaignRuntime.name) flashBanner(L(`战役：${campaignRuntime.name}`, `Campaign: ${campaignRuntime.name}`));
  }
  // 从保存的世界加载：还原玩家位姿/轨道高度/停靠/档位/血量（战役入口按指定出生地开局，不还原旧位姿）
  if (selected.runtime?.player && !campaignSpawnOverride) {
    try {
      applyPlayerRuntimeSnapshot({ env, controller, docking, combat, aiShips, playerDef: selected }, selected.runtime);
      applySnapshotHealth(combat, aiShips);
      placeCamera();
      console.log('SCENE_RESTORED world=' + (activeWorldInfo?.id ?? '') + ' player=' + selected.id);
    } catch (e) { console.warn('SCENE_RESTORE_FAIL ' + (e?.message || e)); }
  }
  // 「冻结所有 AI」只是运行时调试开关，不随世界存档恢复：
  // 否则读到冻结时保存的存档，编队集结、战役敌方、轨道站等全部静止不动
  setAiFrozenState(false, { announce: false });
  // 玩家从场景编队选的舰：开局首帧就把整支编队排到玩家周围（和场景里一样已经成型）
  // 从运行态快照加载时保留保存下来的编队位姿，不在这里重新吸附。
  if ((!activeWorldSnapshot || campaignFleetActive) && playerDef?.fleet?.id && (playerDef.role !== 'enemy' || campaignFleetActive)) fleetAI.snapFleetToPlayer();
  setLoading(0.60, L('预载战斗音效…', 'Preparing combat audio…'), '');
  await yieldForPaint();
  await combat.prepareAudio();

  axisLine = ax;
  colliderGroup = cg;
  axisLine.visible = CONFIG.ship.debugNoseAxis;
  shipMetrics = metrics;
  shipReady = true;
  el.banner.style.display = 'block';
  el.banner.textContent = L('构建行星地形…', 'Building planet terrain…');
  setLoading(0.63, L('构建行星地形…', 'Building planet terrain…'), '');
  await yieldForPaint();

  // 开局：出生星球（以及所在星系的主星）先建好，其余天体在靠近时按需启动。
  // 注意出生点不一定在 PLANET_KEY（地球）附近：世界 4 的星系战场等定点出生会在青托卡三星等
  // 远域行星旁；此时不能初始化/等待地球——地球在 68 光年外被距离剔除，地形永远不就绪，
  // 加载会卡在「生成体积星云」直到 90 秒超时。这里按实际出生位置找所在行星。
  const entryNb = env.nearestBody(env.p);
  const entryBodyKey = entryNb?.body?.key ?? PLANET_KEY;
  const entryProf = PROFILES[entryBodyKey];
  const entryNear = !!entryProf && entryProf.type !== 'star' && !!entryProf.orbitPos_m
    && entryNb.dist <= (entryProf.radius_m ?? 1) * 2 * TERRAIN_FULL_PIN_ENTER_DIAM;
  const entryPlanetKey = entryNear ? entryBodyKey : null;
  const bootPlanetKey = entryPlanetKey ?? PLANET_KEY;
  const bootKeys = new Set([bootPlanetKey]);
  const bootSysId = PROFILES[bootPlanetKey]?.galaxy?.systemId;
  if (bootSysId) bootKeys.add(`gx:${bootSysId}:star`);
  await Promise.all([...bootKeys].map((k) => planetSystemOf(k).init()));
  setLoading(0.66, L('烘焙行星地形区块…', 'Building terrain chunks…'), '');
  await yieldForPaint();

  // 等出生天体地形完整建齐再进世界（加载阶段的帧循环会持续建块）：
  // 不把"地形还没建完"带进可操作阶段，否则每次进入全靠加载耗时碰运气 →
  // 有时完整、有时缺一块、有时几乎看不到地形。
  // 只等实际出生点附近的行星；深空出生附近没有行星时不等，避免等一颗看不见的星。
  if (entryPlanetKey) {
    await waitEntryTerrainReady(entryPlanetKey, 90000, (f, ps) => {
      setLoading(0.66 + 0.08 * f, L('烘焙行星地形区块…', 'Building terrain chunks…'), `${ps?.cache?.size ?? 0} 区块`);
    });
  }

  // 体积星云：一次性烘焙 3D 体积（离屏 WebGL2）并入场景，随后由 warmupGpu 一并预编译
  el.banner.style.display = 'block';
  el.banner.textContent = L('生成体积星云…', 'Generating volumetric nebula…');
  setLoading(0.74, L('生成体积星云…', 'Generating volumetric nebula…'), '');
  await yieldForPaint();
  nebula = new NebulaSystem({ scene, env });
  await nebula.init();
  window.__nebula = nebula;
  setLoading(0.79, L('生成体积星云…', 'Generating volumetric nebula…'), '');

  // V'Ger 星云：仅「世界一」烘焙（288×320×192 体积 + 96³ 颗粒纹理），独立目标（地月外侧 4×）
  if (vgerWorldEnabled()) {
    el.banner.textContent = L("烘焙 V'Ger 星云…", "Baking V'Ger nebula…");
    setLoading(0.79, L("烘焙 V'Ger 星云…", "Baking V'Ger nebula…"), '');
    await yieldForPaint();
    vgerNebula = new VGerNebulaSystem({ scene, env });
    await vgerNebula.init();
    window.__vgerNebula = vgerNebula;
  } else {
    vgerNebula = null;
    window.__vgerNebula = null;
  }
  // 贴图直出模式（开始界面开关 localStorage）：在预热前应用，让预编译直接覆盖贴图直出材质
  try {
    const savedUnlit = localStorage.getItem('unlitTextures') === '1';
    if (savedUnlit) applyUnlitTextureMode(true);
  } catch { /* 忽略 */ }
  setLoading(0.84, L('预编译渲染管线…', 'Precompiling render pipelines…'), '');

  // 加载阶段预编译渲染管线：把首次入镜的管线/贴图上传开销挪出游戏过程
  renderer.setAnimationLoop(null);
  el.banner.style.display = 'block';
  el.banner.textContent = L('预编译渲染管线…', 'Precompiling render pipelines…');
  await yieldForPaint();
  await warmupGpu((f) => {
    setLoading(0.84 + 0.14 * Math.max(0, Math.min(1, f)), L('预编译渲染管线…', 'Precompiling render pipelines…'), `${Math.round(f * 100)}%`);
  });
  renderer.setAnimationLoop(frame);

  setLoading(0.99, L('进入场景…', 'Entering scene…'), '');
  await yieldForPaint();
  planetReady = true;
  el.banner.style.display = 'none';
  hideLoading();
  // 进入游戏后：初始化玩家舰燃烧状态纹理 + 后台分帧预热剩余受损材质组合（不阻塞首帧）
  try { prewarmHullBurn(playerGroup, 300); } catch {}
  scheduleFleetDamagedWarmup();
  // 战役入场：屏幕蓝色粗字显示战役名，镜头绕玩家舰一圈后回到玩家视角（?nointro=1 可关闭）
  if (campaignRuntime && startCampaignId && params.get('nointro') !== '1') {
    startCampaignIntro(campaignRuntime.name, campaignRuntime.entry);
  }
  buildStarMap();
  if (location.search.includes('starmap')) { smPanel.classList.remove('hidden'); smResize(); }
  window.shipAPI?.focusWindow?.();

  // 程序化影片 / 开场动画导演：CONFIG.cinematics.enabled=false 时完全不启用
  if (CONFIG.cinematics?.enabled !== false) {
    cinematic = new CinematicDirector({
      env, controller, aiShips, scene,
      applyCameraSpec: applyCinematicCameraSpec,
      prepareStart: prepareCinematicStart,
      finishStop: finishCinematic,
      setAiFrozen: (v) => setAiFrozenState(v, { announce: false }),
      setTimeScale: (x) => setTimeScale(x),
    });
    window.__cinematic = cinematic;
    if (pendingCinematic) {
      // 从「游戏开场」入口进入时已请求窗口全屏；其它方式带参数启动则不强求。
      // 黑色遮罩保留到导演真正 ready（模型加载完）再移除，避免中途闪出游戏场景。
      const started = cinematic.start(pendingCinematic);
      console.log('CINEMATIC_START ' + JSON.stringify({ id: pendingCinematic, started }));
      if (!started) document.getElementById('intro-boot-cover')?.remove();
      else {
        const waitReady = () => {
          if (cinematic?._ready) { document.getElementById('intro-boot-cover')?.remove(); return; }
          if (!cinematic?.active) { document.getElementById('intro-boot-cover')?.remove(); return; }
          requestAnimationFrame(waitReady);
        };
        requestAnimationFrame(waitReady);
      }
    }
  }

  // 贴地飞行巡检（--hugtest）：定高贴地巡航 + 持续拖动视角，采完帧时打 HUG_REPORT
  if (new URLSearchParams(location.search).has('hugtest')) {
    runHugFlight({ env, controller, rig, planets, planet, camera, renderer, shipRoot })
      .then((r) => console.log('HUG_REPORT ' + JSON.stringify(r)))
      .catch((e) => console.error('HUG_FAIL ' + (e?.stack || e?.message || e)));
  }

  // 相位炮全链路巡检（--phasertest）：自动开火 + 持续拖动视角，核对光束起点与音效时长
  if (new URLSearchParams(location.search).has('phasertest')) {
    runPhaserTest({ combat, rig, camera, aiShips })
      .then((r) => console.log('PHASER_REPORT ' + JSON.stringify(r)))
      .catch((e) => console.error('PHASER_FAIL ' + (e?.stack || e?.message || e)));
  }

  console.log('SHIP_READY ' + JSON.stringify({
    backend: backendName,
    reversedDepth: renderer.reversedDepthBuffer,
    ship: selected.id,
    classId: selected.classId,
    bboxRaw: metrics.rawSize,
    bboxScaled: metrics.scaledSize,
    longestAxisScaled: metrics.longestAxisScaled,
    scaleFactor: metrics.scaleFactor,
    noseAxis: metrics.noseAxis,
    colliders: metrics.colliders,
    planetRadius: R_PLANET,
    altitude: +env.altitude.toFixed(3),
    cameraDistance: CONFIG.planetScene.cameraDistance_m,
    vmax: CONFIG.throttle.Vmax_mps,
    phaserReload: selected.phaser.reload_s,
    fleet: others.map((d) => `${d.id}:${d.classId}`),
  }));

  window.__flight = {
    controller, env, planet, rig, CONFIG, keys, camera, scene, renderer, aiShips,
    autopilot, combat, npcCombat, playerDef, shipRoot, docking, setTimeScale,
    setRcsGear, setRcsLever,
    getRcsGear: () => rcsGear,
    getRcsLever: () => rcsLeverSpeed(),
    getVelHold: () => velHold,
    getVelSync: () => velSync,
    toggleVelSync,
    toggleCameraMode,
    getCameraMode: () => cameraMode,
    cinematic,
  };
  window.__warpToggle = toggleWarp;      // 调试/巡检入口（--warpdemo）
  window.__warpState = () => ({ state: warpFx.state, fov: camera.fov, far: camera.far, scaleZ: +shipRoot.scale.z.toFixed(3) });
  window.__timeScale = () => ({
    set: timeAccel,
    effective: effectiveTimeScale(),
    inGalaxy: insideGalaxySystem(env.p),
  });
  // 舰桥内饰：自动化自检入口
  window.__interior = {
    toggle: (v) => toggleInteriorView(v),
    toggleLamp: () => toggleInteriorWarmLamp(),
    toggleLampMode: (mode) => toggleInteriorLamp(mode),
    get lampMode() { return interiorLampMode; },
    get lampLevel() { return interiorLampLevel; },
    setLampLevel: (v) => setInteriorLampLevel(v),
    cycleCamera: (dir = 1) => cycleInteriorCamera(dir),
    setCamera: (i) => { const n = interiorCameraList().length; if (!n) return 0; interiorCamIdx = ((i|0) % n + n) % n; placeInteriorWarmLamp(); return interiorCamIdx; },
    get camIdx() { return interiorCamIdx; },
    get camCount() { return interiorCameraList().length; },
    get lamp() { return { mode: interiorLampMode, on: interiorLampLit(), level: interiorLampLevel, warm: interiorWarmLight.intensity, white: interiorWhiteLight.intensity, fill: interiorLampFill.intensity, intensity: interiorWarmLight.intensity, parent: interiorWarmLight.parent?.name || null }; },
    look: (yaw, pitch) => { setInteriorLook(yaw, pitch); },
    get offset() { return interiorMove.offset.toArray(); },
    setOffset: (x, y, z) => { interiorMove.offset.set(x, y, z); },
    get active() { return interiorMove.active; },
    reset: () => {
      interiorMove.offset.set(0, 0, 0);
      setInteriorLook(0, 0);
      interiorBob.phase = 0; interiorBob.amp = 0;
      interiorMove.held.clear();
      interiorMove.active = false;
    },
    get state() {
      return {
        on: interiorOn,
        available: interiorAvailable(),
        builtIn: interiorBuiltIn(),
        hasModel: !!interiorGroup,
        carved: !!interiorCarved,
        near: camera.near,
        look: { yaw: interiorLook.yaw, pitch: interiorLook.pitch },
        camIdx: interiorCamIdx,
        camCount: interiorCameraList().length,
        offset: interiorMove.offset.toArray(),
        active: interiorMove.active,
      };
    },
  };
}


boot().catch((e) => {
  console.error('BOOT_FAIL', e?.stack || e?.message || e);
  try { loadingError('BOOT FAILED: ' + (e?.message || e)); } catch { /* 忽略 */ }
  const b = document.getElementById('hud-msg');
  if (b) { b.style.display = 'block'; b.textContent = 'BOOT FAILED: ' + (e?.message || e); }
});
