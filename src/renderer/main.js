// 渲染层入口：行星（cube-sphere LOD + 大气单次散射）+ 企业号 D + 飞行控制 + HUD
import {
  Scene, PerspectiveCamera, Color, Vector3, Quaternion, Group, Matrix4,
  DirectionalLight, HemisphereLight, AmbientLight, ACESFilmicToneMapping,
  Mesh, SphereGeometry, MeshStandardMaterial, MeshBasicMaterial,
} from 'three';
import { WebGPURenderer } from 'three/webgpu';
import { CONFIG, warpSpeed } from '../shared/config.js';
import { FlightController } from '../shared/flightController.js';
import { OrbitCameraRig } from '../shared/cameraRig.js';
import { loadShip } from './ship/shipModel.js';
import { PlanetSystem } from './planet/planetSystem.js';
import { PlanetFlight } from '../shared/planet/flightEnv.js';
import { R_PLANET, SUN_DIR, AIRLESS, PROFILE, PLANET_KEY } from '../shared/planet/constants.js';
import { PROFILES } from '../shared/planet/profiles.js';
import { terrainHeight } from '../shared/planet/terrain.js';
import { createStarfieldTexture } from './space/starfield.js';
import { SolarView } from './space/solarView.js';
import { AU_m, EARTH_HELIO_POS_m } from '../shared/solar/solarBodies.js';
import { WarpFx } from './effects/warpFx.js';
import { ShipAudio } from './audio/shipAudio.js';
import { Autopilot } from './autopilot.js';
import { loadShipCatalog, presentStartScreen } from './startScreen.js';
import { CombatSystem } from './combat/CombatSystem.js';
import { FxLayer } from './combat/fxLayer.js';
import { resolveShipModelUrl } from '../shared/ship/shipConfig.js';

const canvas = document.getElementById('view');
const el = {
  throttle: document.getElementById('hud-throttle'),
  speed: document.getElementById('hud-speed'),
  vspeed: document.getElementById('hud-vspeed'),
  alt: document.getElementById('hud-alt'),
  g: document.getElementById('hud-g'),
  thrust: document.getElementById('hud-thrust'),
  pitch: document.getElementById('hud-pitch'),
  roll: document.getElementById('hud-roll'),
  warp: document.getElementById('hud-warp'),
  warpState: document.getElementById('warp-state'),
  warpReadout: document.getElementById('warp-readout'),
  warpInput: document.getElementById('warp-input'),
  warpEngage: document.getElementById('warp-engage'),
  warpPresets: document.getElementById('warp-presets'),
  status: document.getElementById('status'),
  time: document.getElementById('hud-time'),
  banner: document.getElementById('hud-msg'),
  orbitPanel: document.getElementById('orbit-panel'),
  orbitState: document.getElementById('orbit-state'),
  orbitInput: document.getElementById('orbit-input'),
  orbitGo: document.getElementById('orbit-go'),
  orbitReadout: document.getElementById('orbit-readout'),
  impState: document.getElementById('imp-state'),
  impReadout: document.getElementById('imp-readout'),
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
let renderer;
let fxLayer = null;              // 武器特效叠加层（单独渲染 + bloom，再加色合成回主画面）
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
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.toneMapping = ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.0;
}

// ---------------- 光照（太阳方向与大气散射一致；强度可在 profile.lighting 覆盖）
const sunDir = new Vector3(...SUN_DIR).normalize();
const LIGHT = PROFILE.lighting ?? {};
const sun = new DirectionalLight(0xfff4e0, LIGHT.sun ?? CONFIG.planetScene.sunIntensity);
sun.position.copy(sunDir).multiplyScalar(1e5);
scene.add(sun);
scene.add(sun.target);
// 无大气天体：没有天空补光，环境光弱、反差硬（数值来自 profile）
const hemi = new HemisphereLight(LIGHT.sky ?? 0x9fc4ff, LIGHT.ground ?? 0x1a2233, LIGHT.hemi ?? (AIRLESS ? 0.16 : 0.35));
scene.add(hemi);
scene.add(new AmbientLight(LIGHT.ambientColor ?? (AIRLESS ? 0x2a2a2a : 0x223344), LIGHT.ambient ?? (AIRLESS ? 0.16 : 0.25)));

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
  scene.backgroundIntensity = 0.02 + 0.98 * Math.pow(t, 1.8);
}

// ---------------- 太阳本体：由太阳系渲染层统一提供（真实位置/真实视直径）

// ---------------- 飞船 / 行星物理
const shipRoot = new Group();
scene.add(shipRoot);
// 曲速表现层：视觉（不接管任何玩法状态，只读 env.warpActive）+ 音效
const shipAudio = new ShipAudio(CONFIG.audio);
shipAudio.init();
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
let playerDef = null;
let combat = null;
const DEFAULT_AI_ORBITS = [
  { alt_m: 1200e3, inc_deg: 28, node_deg: 20, phase: 0.6 },
  { alt_m: 2600e3, inc_deg: 57, node_deg: 140, phase: 2.4 },
];
const EARTH_MU = 3.986004418e14;
const _aiX = new Vector3();
const _aiY = new Vector3();
const _aiZ = new Vector3();
const _aiM = new Matrix4();
const _aiQ = new Quaternion();

async function buildAiShips(otherDefs, playerModelGroup) {
  const earth = env.bodies.find((b) => b.key === 'earth');
  if (!earth) return;
  let idx = 0;
  for (const def of otherDefs) {
    let g;
    if (resolveShipModelUrl(def) === resolveShipModelUrl(playerDef)) {
      // 同级舰：直接克隆玩家模型（几何/材质共享，省内存）
      g = playerModelGroup.clone(true);
      const drop = [];
      g.traverse((o) => {
        if (o.name === 'noseAxisDebug' || o.name === 'colliderDebug') drop.push(o);
      });
      for (const o of drop) o.parent?.remove(o);
    } else {
      const r = await loadShip(resolveShipModelUrl(def), null, def, { debug: false });
      g = r.group;
    }
    scene.add(g);
    const orbit = def.orbit ?? DEFAULT_AI_ORBITS[idx % DEFAULT_AI_ORBITS.length];
    idx++;
    const i = orbit.inc_deg * Math.PI / 180;
    const Om = orbit.node_deg * Math.PI / 180;
    const n = [Math.sin(i) * Math.cos(Om), Math.cos(i), Math.sin(i) * Math.sin(Om)];
    const e1 = [0, n[2], -n[1]];
    const l1 = Math.hypot(...e1) || 1;
    e1[0] /= l1; e1[1] /= l1; e1[2] /= l1;
    const e2 = [
      n[1] * e1[2] - n[2] * e1[1],
      n[2] * e1[0] - n[0] * e1[2],
      n[0] * e1[1] - n[1] * e1[0],
    ];
    const R = earth.R + orbit.alt_m;
    aiShips.push({
      def, name: def.name, short: def.shortName ?? def.name, aliases: def.aliases ?? [],
      group: g, bodyKey: 'earth',
      center: earth.center.slice(), R, e1, e2,
      omega: Math.sqrt(EARTH_MU / (R * R * R)),
      phase: orbit.phase,
      pos: [0, 0, 0], vel: [0, 0, 0],
    });
  }
  refreshSmFocusUi();
  console.log('AI_SHIPS ' + JSON.stringify(aiShips.map((s) => ({
    name: s.name, cls: s.def.classId, altKm: Math.round((s.R - 6371e3) / 1000),
  }))));
}

function updateAiShips(camWorld, t) {
  for (const s of aiShips) {
    const th = s.phase + s.omega * t;
    const c = Math.cos(th), sn = Math.sin(th);
    const rel = [
      (s.e1[0] * c + s.e2[0] * sn) * s.R,
      (s.e1[1] * c + s.e2[1] * sn) * s.R,
      (s.e1[2] * c + s.e2[2] * sn) * s.R,
    ];
    const pos = [s.center[0] + rel[0], s.center[1] + rel[1], s.center[2] + rel[2]];
    const vel = [
      (-s.e1[0] * sn + s.e2[0] * c) * s.R * s.omega,
      (-s.e1[1] * sn + s.e2[1] * c) * s.R * s.omega,
      (-s.e1[2] * sn + s.e2[2] * c) * s.R * s.omega,
    ];
    s.pos = pos;
    s.vel = vel;
    s.group.position.set(pos[0] - camWorld.x, pos[1] - camWorld.y, pos[2] - camWorld.z);
    // 船头沿轨道切向，机腹朝地
    _aiZ.set(vel[0], vel[1], vel[2]).normalize();
    _aiY.set(rel[0], rel[1], rel[2]).normalize();
    _aiX.crossVectors(_aiY, _aiZ).normalize();
    _aiY.crossVectors(_aiZ, _aiX).normalize();
    _aiM.makeBasis(_aiX, _aiY, _aiZ);
    _aiQ.setFromRotationMatrix(_aiM);
    s.group.quaternion.copy(_aiQ);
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
});
window.__autopilot = autopilot;

// 每个天体一个 PlanetSystem（近看都有自己的 cube-sphere 地形 LOD）；
// 远景天体按需初始化（靠近才启动 worker/区块），远离时挂起释放内存
const planets = new Map();
for (const key of Object.keys(PROFILES)) {
  planets.set(key, new PlanetSystem({ scene, renderer, camera, profile: PROFILES[key], key }));
}
const planet = planets.get(PLANET_KEY);
window.__planetSystems = planets;
const solarView = new SolarView({ scene, camera });

// 远景天体：靠近时按需启动精细地形，远离时挂起（只保留贴图）
const PLANET_WARM_D_m = 1.2e10;  // 1200 万公里内开始流式加载地形（接近段提前准备）
const PLANET_SLEEP_D_m = 2.4e10; // 2400 万公里外释放区块几何 + 终止 worker
function updatePlanetStreaming(camWorld) {
  for (const [k, ps] of planets) {
    if (k === 'earth' || k === 'moon' || k === PLANET_KEY) continue;  // 常驻
    const c = PROFILES[k].orbitPos_m;
    if (!c) continue;
    const d = Math.hypot(c[0] - camWorld.x, c[1] - camWorld.y, c[2] - camWorld.z);
    if (!ps.started) {
      if (d < PLANET_WARM_D_m) {
        const tx = solarView.texOf(k);
        if (tx && PROFILES[k].textures) PROFILES[k].textures.globalTexture = tx;
        ps.ensureInit(2);
      }
    } else if (d > PLANET_SLEEP_D_m) {
      ps.suspend();
    }
  }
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
const smPanel = document.getElementById('starmap');
const smCanvas = document.getElementById('starmap-canvas');
const smStatus = document.getElementById('starmap-status');
const smSearch = document.getElementById('starmap-search');
const smResults = document.getElementById('starmap-results');
let smHits = [];   // 命中测试：{kind, key|idx, x, y, r}
let smFocus = null;    // 聚焦的星球 key（null = 星系视图）
let smShipSel = -1;    // 聚焦视图里选中的舰船（aiShips 下标）

// 星图视图：拖动平移 + 滚轮缩放（zoom = 相对 30 AU 全图的倍率）
const SM_FIT_AU = 30.1;
const SM_ZOOM_MAX = 2e6;   // 聚焦行星时倍率很大，滚轮不能再把它夹回系统视图
const smView = { zoom: 1, cx: 0, cz: 0, drag: null, moved: 0 };
function smFitScale() {
  const W = smCanvas.width, H = smCanvas.height;
  return (Math.min(W, H) / 2 - 26) / (SM_FIT_AU * AU_m) * smView.zoom;
}
function smProj(p) {
  const W = smCanvas.width, H = smCanvas.height;
  const s = smFitScale();
  return [W / 2 + (p[0] - smView.cx) * s, H / 2 - (p[2] - smView.cz) * s];
}

const activeOrbit = PROFILE.orbitPos_m ?? [0, 0, 0];   // 仅供参考（env.p 已是世界坐标）
function targetOrbit(key) { return PROFILES[key]?.orbitPos_m ?? [0, 0, 0]; }
/** 飞船在星系坐标里的位置 = 当前星球轨道位置 + 船体本地坐标 */
function shipSystemPos() { return env.p; }
function distanceTo(key) {
  const t = targetOrbit(key); const s = shipSystemPos();
  return Math.hypot(t[0] - s[0], t[1] - s[1], t[2] - s[2]);
}
/** 到达距离：目标半径的 1.5 倍 + 80 km（停在"看得见、不撞上"的位置） */
function arrivalDistance(key) {
  return (PROFILES[key]?.radius_m ?? R_PLANET) * 1.5 + 80e3;
}
function fmtDist(m) {
  if (m >= 1e9) return (m / 1e9).toFixed(3) + ' Gm';
  if (m >= 1e6) return (m / 1e6).toFixed(1) + ' Mm';
  if (m >= 1e3) return (m / 1e3).toFixed(0) + ' km';
  return m.toFixed(0) + ' m';
}

function buildStarMap() { drawStarMap(); }

/** 玩家飞船在日心坐标里的屏幕位置（连线必须锚在这里，不能用屏幕中心） */
function smShipScreenPos() {
  return smProj([
    env.p[0] + EARTH_HELIO_POS_m[0],
    env.p[1] + EARTH_HELIO_POS_m[1],
    env.p[2] + EARTH_HELIO_POS_m[2],
  ]);
}

/** 太阳系星图：俯视黄道面，可拖动平移、滚轮缩放；点击星球进入聚焦视图 */
function drawStarMap() {
  const ctx = smCanvas.getContext('2d');
  const W = smCanvas.width, H = smCanvas.height;

  ctx.clearRect(0, 0, W, H);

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

  if (smFocus) drawFocusView(ctx, W, H, shipX, shipY);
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
  ctx.fillText(smFocus ? `${PROFILES[smFocus]?.name ?? ''} · 轨道视图 · 点击舰船选择` : '俯视 · 黄道面 · 拖动平移 / 滚轮缩放', 14, 16);
}

/** 星系视图：太阳与各行星轨道（点击星球 = 聚焦，不直接设为目标） */
function drawSystemView(ctx, W, H, shipX, shipY) {
  const cx = W / 2, cy = H / 2;
  const s = smFitScale();

  // 轨道圈（以太阳为圆心，用日心坐标绘制）
  const [sunX, sunY] = smProj([0, 0, 0]);
  for (const k of Object.keys(PROFILES)) {
    const p = PROFILES[k];
    const pos = p.solar?.helioPos_m ?? p.orbitPos_m;
    if (!pos) continue;
    const r = Math.hypot(pos[0], pos[2]);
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

  // 太阳
  const sg = ctx.createRadialGradient(sunX, sunY, 0, sunX, sunY, 18);
  sg.addColorStop(0, 'rgba(255,242,205,0.95)');
  sg.addColorStop(1, 'rgba(255,190,90,0)');
  ctx.fillStyle = sg;
  ctx.beginPath(); ctx.arc(sunX, sunY, 18, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = '#ffdf9a';
  ctx.beginPath(); ctx.arc(sunX, sunY, 4.5, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = 'rgba(255,225,160,0.9)';
  ctx.font = '14px ui-sans-serif, -apple-system, "PingFang SC", sans-serif';
  ctx.fillText('太阳', sunX + 10, sunY - 8);
  smHits.push({ kind: 'body', key: 'sun', x: sunX, y: sunY, r: 12 });

  // 天体
  for (const k of Object.keys(PROFILES)) {
    const p = PROFILES[k];
    const pos = p.solar?.helioPos_m ?? p.orbitPos_m;
    if (!pos || k === 'sun') continue;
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

    // 矮行星标签更淡，避免内圈拥挤
    const isDwarf = p.type === 'dwarf' || p.solar?.type === 'dwarf';
    ctx.fillStyle = isActive ? '#bfe4ff' : (isDwarf ? 'rgba(200,215,235,0.6)' : '#dfe9ff');
    ctx.font = '13px ui-sans-serif, -apple-system, "PingFang SC", sans-serif';
    ctx.fillText(p.name.split(' ')[0], x + rr + 6, y + 5);
    ctx.fillStyle = 'rgba(140,170,200,0.7)';
    ctx.font = '11px ui-monospace, Menlo, monospace';
    ctx.fillText(isActive ? '当前' : fmtDist(distanceTo(k)), x + rr + 6, y + 20);

    if (isActive) {
      ctx.strokeStyle = 'rgba(140,220,255,0.9)';
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(x, y, rr + 4, 0, Math.PI * 2); ctx.stroke();
    }
    smHits.push({ kind: 'body', key: k, x, y, r: rr + 8 });
  }
}

/** 聚焦视图：星球移到中央并放大，显示轨道图 + 轨道上的所有舰船 */
function drawFocusView(ctx, W, H, shipX, shipY) {
  const p = PROFILES[smFocus];
  const pos = p?.solar?.helioPos_m ?? p?.orbitPos_m;
  if (!p || !pos) return;
  const s = smFitScale();
  const [px, py] = smProj(pos);
  const ships = shipsAround(smFocus);
  const pr_m = p.radius_m ?? 6e6;
  let outerR = pr_m;
  for (const { s: sh } of ships) outerR = Math.max(outerR, sh.R);
  // 真实轨道只比球面高一两千公里（贴着脸），星图上示意图放大到球面的 2.55 倍，便于分辨
  const kR = Math.max(1, (2.55 * pr_m) / outerR);

  // 轨道图（舰船/空间站的绕行轨道，俯视投影）
  for (const { s: sh } of ships) {
    ctx.setLineDash([3, 5]);
    ctx.strokeStyle = 'rgba(120,180,240,0.35)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    const N = 140;
    for (let i = 0; i <= N; i++) {
      const th = (i / N) * Math.PI * 2;
      const c = Math.cos(th), sn = Math.sin(th);
      const hx = EARTH_HELIO_POS_m[0] + sh.center[0] + (sh.e1[0] * c + sh.e2[0] * sn) * sh.R * kR;
      const hz = EARTH_HELIO_POS_m[2] + sh.center[2] + (sh.e1[2] * c + sh.e2[2] * sn) * sh.R * kR;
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
  ctx.fillText(`轨道 ${ships.length} 艘`, px + pr + 12, py + 21);

  // 轨道上的舰船（与轨道线同一放大系数）
  for (const { s: sh, i } of ships) {
    const relX = (sh.pos[0] - sh.center[0]) * kR;
    const relZ = (sh.pos[2] - sh.center[2]) * kR;
    const [x, y] = smProj([
      EARTH_HELIO_POS_m[0] + sh.center[0] + relX,
      EARTH_HELIO_POS_m[1],
      EARTH_HELIO_POS_m[2] + sh.center[2] + relZ,
    ]);
    const on = i === smShipSel;
    if (on) {
      ctx.strokeStyle = 'rgba(255,184,107,0.8)';
      ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.arc(x, y, 10, 0, Math.PI * 2); ctx.stroke();
    }
    ctx.beginPath(); ctx.arc(x, y, on ? 5 : 4, 0, Math.PI * 2);
    ctx.fillStyle = on ? '#ffb86b' : '#8fd0ff';
    ctx.fill();
    ctx.fillStyle = on ? '#ffd9a8' : 'rgba(200,225,255,0.85)';
    ctx.font = '11px ui-monospace, Menlo, monospace';
    ctx.fillText(sh.short, x + 9, y + 4);
    smHits.push({ kind: 'ship', idx: i, x, y, r: 11 });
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

function onStarMapClick(ev) {
  const rect = smCanvas.getBoundingClientRect();
  const x = (ev.clientX - rect.left) * (smCanvas.width / rect.width);
  const y = (ev.clientY - rect.top) * (smCanvas.height / rect.height);
  for (const h of smHits) {
    if (Math.hypot(x - h.x, y - h.y) <= h.r) {
      if (h.kind === 'ship') {
        smShipSel = h.idx;
        refreshSmFocusUi();
        drawStarMap();
      } else if (h.key === 'sun') {
        resetSystemView();
      } else {
        focusPlanet(h.key);
      }
      return;
    }
  }
  // 点空白处：取消舰船选择
  if (smFocus && smShipSel >= 0) { smShipSel = -1; refreshSmFocusUi(); drawStarMap(); }
}

/** 搜索匹配：天体（中文名 / 英文名 / key）+ AI 飞船（名称 / 别名） */
function smSearchMatches(q) {
  const s = (q ?? '').trim().toLowerCase();
  if (!s) return [];
  const out = [];
  for (const k of Object.keys(PROFILES)) {
    const p = PROFILES[k];
    if ((p.name ?? '').toLowerCase().includes(s) || k.includes(s)) {
      out.push({ kind: 'body', key: k, name: p.name });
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
  const sh = aiShips[it.idx];
  return fmtDist(Math.hypot(sh.pos[0] - env.p[0], sh.pos[1] - env.p[1], sh.pos[2] - env.p[2]));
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
      if (it.kind === 'body') focusBody(it.key);
      else focusShip(it.idx);   // 舰船：先聚焦所在星球，再选中该舰
    });
    smResults.appendChild(div);
  }
  smResults.classList.remove('hidden');
}

/** 聚焦星球：移到星图中央、放大，并显示轨道图与轨道上的舰船（不直接设为目标） */
function focusPlanet(key) {
  const p = PROFILES[key];
  const pos = p?.solar?.helioPos_m ?? p?.orbitPos_m;
  if (!p || !pos || key === 'sun') return;
  smFocus = key;
  smShipSel = -1;
  smView.cx = pos[0];
  smView.cz = pos[2];
  // 视野半径 = 3 个行星半径：星球放大后占屏幕约 1/3，外围留给轨道图
  const pr_m = p.radius_m ?? 6e6;
  smView.zoom = Math.max(0.5, Math.min(SM_ZOOM_MAX, (SM_FIT_AU * AU_m) / (3 * pr_m)));
  refreshSmFocusUi();
  drawStarMap();
}

function focusShip(idx) {
  const s = aiShips[idx];
  if (!s) return;
  if (s.bodyKey) focusPlanet(s.bodyKey);
  smShipSel = idx;
  refreshSmFocusUi();
  drawStarMap();
}

/** 搜索定位：天体 → 聚焦该星球；太阳 → 回到星系视图 */
function focusBody(key) {
  if (key === 'sun') { resetSystemView(); return; }
  focusPlanet(key);
}

/** 面板尺寸（普通 / 放大）+ 画布分辨率 */
function smResize() {
  const big = smPanel.classList.contains('big');
  const panelW = smPanel.clientWidth || 460;
  const cssW = Math.max(320, panelW - 28);
  const maxCssH = Math.max(220, window.innerHeight * (big ? 0.6 : 0.5) - 100);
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
  buildStarMap();
  updateStarStatus();
}

function updateStarStatus() {
  if (!nav.target) {
    smStatus.textContent = smFocus
      ? `${PROFILES[smFocus]?.name ?? smFocus} · 轨道 ${shipsAround(smFocus).length} 艘 · 选择舰船可拦截，或点击曲速导航`
      : '点击星球查看轨道与舰船';
    return;
  }
  const p = PROFILES[nav.target];
  const d = distanceTo(nav.target);
  const arr = arrivalDistance(nav.target);
  const st = nav.state === 'arriving' ? '接近中' : nav.state === 'overshoot' ? '已越过最近点 · 已停止' :
    nav.state === 'arrived' ? '已抵达'
      : env.warpActive
        ? (env.warpSpeedLimit < warpSpeed(env.warpFactor) ? '自动减速接近' : '曲速航行')
        : '已对准 · 按 Z 开始曲速';
  smStatus.textContent =
    `${p.name} · R ${(p.radius_m / 1e3).toFixed(0)} km · g ${p.gravity_surface.toFixed(2)} · ` +
    `距离 ${fmtDist(d)} / 阈值 ${fmtDist(arr)} · ${st}`;
}

/** 精确停靠：结束曲速；若离到达球面很近则贴合到球面（消除低速爬行/冲过头） */
function stopWarpAt(key, snap = true) {
  const arr = arrivalDistance(key);
  const c = targetOrbit(key);
  const s = env.p;
  const rel = [s[0] - c[0], s[1] - c[1], s[2] - c[2]];
  const l = Math.hypot(rel[0], rel[1], rel[2]) || 1;
  const closeEnough = Math.abs(l - arr) <= Math.max(50e3, arr * 0.25);
  env.setWarp(false);
  env.v = [0, 0, 0];
  if (snap && closeEnough) {
    env.p = [c[0] + (rel[0] / l) * arr, c[1] + (rel[1] / l) * arr, c[2] + (rel[2] / l) * arr];
    controller.position.set(env.p[0], env.p[1], env.p[2]);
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
  if (!nav.target) return;
  const t = targetOrbit(nav.target);
  const s = shipSystemPos();
  const dir = [t[0] - s[0], t[1] - s[1], t[2] - s[2]];
  const d = Math.hypot(dir[0], dir[1], dir[2]) || 1;
  const arr = arrivalDistance(nav.target);

  // 1. 自动转向（只有还没到才转；玩家手动操作时让位）
  const manual = keys.pitchDown || keys.pitchUp || keys.rollLeft || keys.rollRight || keys.yawLeft || keys.yawRight;
  const turnRate = env.warpActive ? 60 : nav.turnRateDeg_s;   // 曲速中转向更快，保证对准目标
  if (nav.state !== 'arrived' && d > arr * 0.9 && !manual) {
    controller.aimAt(dir, (turnRate * Math.PI / 180) * dt);
  }

  // 2. 曲速自动停止 + 自动减速（不管开多快都精准停在目标）
  if (env.warpActive) {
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
  }
}

function onArrive() {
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
    updateStarStatus();
  }
});
document.getElementById('starmap-close').addEventListener('click', () => smPanel.classList.add('hidden'));
document.getElementById('starmap-size').addEventListener('click', () => {
  smPanel.classList.toggle('big');
  smResize();
});
smSearch.addEventListener('input', renderSearchResults);
smSearch.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') {
    const list = smSearchMatches(smSearch.value);
    if (list.length) {
      smSearch.value = '';
      smResults.classList.add('hidden');
      const it = list[0];
      if (it.kind === 'body') focusBody(it.key);
      else focusShip(it.idx);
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

// 拖动平移
smCanvas.addEventListener('pointerdown', (ev) => {
  smCanvas.setPointerCapture(ev.pointerId);
  smView.drag = { x: ev.clientX, y: ev.clientY };
  smView.moved = 0;
  smCanvas.classList.add('dragging');
});
smCanvas.addEventListener('pointermove', (ev) => {
  if (!smView.drag) return;
  const k = smCanvas.width / smCanvas.getBoundingClientRect().width;
  const dx = (ev.clientX - smView.drag.x) * k;
  const dy = (ev.clientY - smView.drag.y) * k;
  smView.drag.x = ev.clientX;
  smView.drag.y = ev.clientY;
  smView.moved += Math.abs(dx) + Math.abs(dy);
  const s = smFitScale();
  smView.cx -= dx / s;
  smView.cz += dy / s;
  drawStarMap();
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

// 滚轮缩放（以鼠标位置为中心）
smCanvas.addEventListener('wheel', (ev) => {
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

// ---------------- 曲速控制面板
const warpBtns = [];
let bannerTimer = 0;
/** 短暂提示：只显示在 HUD 面板内，不覆盖游戏画面 */
function flashBanner(text) {
  el.banner.textContent = text;
  el.banner.style.display = 'block';
  clearTimeout(bannerTimer);
  bannerTimer = setTimeout(() => { el.banner.style.display = 'none'; }, 2200);
}
function fmtWarpSpeed(ws) {
  const km = ws / 1000;
  const txt = km >= 1e4 ? km.toLocaleString('en-US', { maximumFractionDigits: 0 }) : km.toFixed(0);
  const diam = ws / 12742000;
  const dTxt = diam >= 100 ? Math.round(diam).toLocaleString('en-US') : diam.toFixed(2);
  return `${txt} km/s · 每秒 ${dTxt} 个地球直径`;
}
function refreshWarpUi() {
  const f = env.warpFactor;
  if (document.activeElement !== el.warpInput) el.warpInput.value = String(f);
  for (const b of warpBtns) b.classList.toggle('on', Number(b.dataset.f) === f);
  el.warpEngage.classList.toggle('on', env.warpActive || warpPending);
  el.warpEngage.textContent = (env.warpActive || warpPending) ? '退出曲速' : '曲速';
  el.warpState.textContent = env.warpActive ? `WARP ${f}` : (warpPending ? '蓄力…' : 'STANDBY');
  el.warpState.classList.toggle('on', env.warpActive || warpPending);
  el.warpReadout.innerHTML = `曲速 ${f} · <b>${fmtWarpSpeed(warpSpeed(f))}</b>`;
}
function setWarpFactor(f) {
  const { minFactor, maxFactor } = CONFIG.warp;
  const v = Math.max(minFactor, Math.min(maxFactor, Number(f) || minFactor));
  env.warpFactor = v;
  refreshWarpUi();
}
function toggleWarp() {
  // 蓄力/拉长阶段再按一次 = 取消，不进入曲速
  if (warpPending) {
    warpPending = false;
    warpFx.abortEngage();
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
    flashBanner(`高度不足 · 需要 ≥ ${minAlt} m 才能启动曲速`);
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
for (const f of CONFIG.warp.presets) {
  const b = document.createElement('button');
  b.textContent = String(f);
  b.dataset.f = String(f);
  b.addEventListener('click', () => setWarpFactor(f));
  el.warpPresets.appendChild(b);
  warpBtns.push(b);
}
el.warpEngage.addEventListener('click', toggleWarp);
el.warpInput.addEventListener('change', () => setWarpFactor(el.warpInput.value));
el.warpInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { setWarpFactor(el.warpInput.value); el.warpInput.blur(); }
});
// 面板内的鼠标/滚轮事件不传给相机拖拽
for (const ev of ['mousedown', 'mouseup', 'mousemove', 'wheel', 'click']) {
  document.getElementById('hud').addEventListener(ev, (e) => e.stopPropagation());
}
refreshWarpUi();

// ---------------- 高速脉冲 / 地球轨道 / 拦截 面板
function impulseSpeedOf(lv) {
  const maxLv = CONFIG.impulse.levels;
  const f = lv < 0 ? -CONFIG.impulse.reverseFraction : lv / maxLv;
  return Math.abs(f) * CONFIG.impulse.Vmax_mps;
}
function refreshImpulseUi() {
  const high = env.impulseMode === 'high';
  const lv = env.impulseLevel;
  const rev = lv < 0;
  if (high) {
    if (lv === 0) {
      el.impState.textContent = '停档';
      el.impState.classList.toggle('on', env.impulseBraking);
      el.impReadout.innerHTML = env.impulseBraking
        ? '停档 · <b>制动中</b>'
        : '<b>O</b> 加档 / <b>L</b> 减档';
    } else {
      el.impState.textContent = !env.impulseActive ? '高速待机' : (rev ? '倒档' : `高速 ${lv}`);
      el.impState.classList.toggle('on', env.impulseActive);
      if (env.impulseActive) {
        const v = impulseSpeedOf(lv);
        el.impReadout.innerHTML =
          `${rev ? '倒档' : `第 ${lv} 档`} · <b>${(v / 1000).toLocaleString('en-US', { maximumFractionDigits: 0 })} km/s</b>`;
      } else {
        el.impReadout.innerHTML = '<b>O</b> 加档 / <b>L</b> 减档';
      }
    }
  } else {
    el.impState.textContent = env.thrustInput > 0 ? '正推' : (env.thrustInput < 0 ? '反推' : '常规');
    el.impState.classList.toggle('on', env.thrustInput !== 0);
    el.impReadout.innerHTML = '常规脉冲 · <b>O</b> 正推 / <b>L</b> 反推 · <b>B</b> 高速';
  }
}
function setImpulseLevel(level) {
  const maxLv = CONFIG.impulse.levels;
  const l = Math.max(-1, Math.min(maxLv, Math.round(level)));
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
  refreshImpulseUi();
  refreshOrbitUi();
}
/** 高速脉冲档位阶梯：6…1 → 停档 → 倒档，O 加 / L 减 */
function stepImpulse(d) {
  const maxLv = CONFIG.impulse.levels;
  const lv = env.impulseMode === 'high' ? env.impulseLevel : 0;
  setImpulseLevel(Math.max(-1, Math.min(maxLv, lv + d)));
}
/** B：常规脉冲（O/L 全推力）↔ 高速脉冲（1–6 档）；默认常规 */
function setImpulseMode(mode) {
  autopilot.abort();
  if (env.orbitHold) env.stopOrbitHold();
  if (env.warpActive || warpPending) toggleWarp();
  env.setImpulseMode(mode);
  // 旧档位推进已彻底弃用：控制器恒为 0 档，常规模式完全靠 O/L 推力输入
  controller.setThrottleLevel(2);
  keys.fwdThrust = keys.revThrust = false;
  refreshImpulseUi();
  flashBanner(mode === 'high'
    ? '高速脉冲 · O 加档 / L 减档（最低停档、倒档）'
    : '常规脉冲 · 按住 O 正推 / L 反推（松手滑行）');
}
refreshImpulseUi();

function refreshOrbitUi() {
  const hold = !!env.orbitHold;
  const transferring = autopilot.mode === 'orbit-transfer';
  const altKm = hold ? (env.orbitHold.R - R_PLANET) / 1000 : (Number(el.orbitInput.value) || CONFIG.orbit.defaultAlt_km);
  el.orbitState.textContent = hold ? `ORBIT ${altKm.toFixed(0)} km` : (transferring ? '转移中' : 'STANDBY');
  el.orbitState.classList.toggle('on', hold || transferring);
  el.orbitGo.textContent = (hold || transferring) ? '脱离轨道' : '进入轨道';
  el.orbitReadout.textContent = hold
    ? `圆轨道 · ${(env.speed / 1000).toFixed(2)} km/s`
    : (transferring ? '自动飞往目标轨道…' : `高度 ${altKm.toFixed(0)} km · 圆轨道`);
}
function startOrbitFromInput() {
  const o = CONFIG.orbit;
  const km = Math.max(o.minAlt_km, Math.min(o.maxAlt_km, Number(el.orbitInput.value) || o.defaultAlt_km));
  el.orbitInput.value = String(Math.round(km));
  if (!autopilot.startOrbit(km * 1000)) flashBanner('无法进入轨道：请靠近地球');
  refreshOrbitUi();
}
function toggleOrbitPanel(force) {
  const show = force ?? (el.orbitPanel.style.display === 'none');
  el.orbitPanel.style.display = show ? '' : 'none';
  if (show) {
    if (document.activeElement !== el.orbitInput) {
      el.orbitInput.value = String(Math.round(
        env.orbitHold ? (env.orbitHold.R - R_PLANET) / 1000 : Math.max(200, env.altitude / 1000),
      ));
    }
    el.orbitInput.focus();
    el.orbitInput.select();
  }
}
el.orbitGo.addEventListener('click', () => {
  if (env.orbitHold || autopilot.mode === 'orbit-transfer') {
    autopilot.stopOrbit();
    refreshOrbitUi();
    return;
  }
  startOrbitFromInput();
});
el.orbitInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { startOrbitFromInput(); el.orbitInput.blur(); }
  else if (e.key === 'Escape') el.orbitInput.blur();
});

// ---------------- 星图聚焦：轨道图 + 舰船列表 + 拦截 / 曲速导航
function shipsAround(key) {
  return aiShips.map((s, i) => ({ s, i })).filter(({ s }) => s.bodyKey === key);
}

function refreshSmFocusUi() {
  const box = document.getElementById('starmap-focus');
  if (!box) return;
  if (!smFocus) { box.classList.add('hidden'); return; }
  box.classList.remove('hidden');

  const p = PROFILES[smFocus];
  const nameEl = document.getElementById('sm-focus-name');
  if (nameEl) nameEl.textContent = p?.name ?? smFocus;

  const list = shipsAround(smFocus);
  const countEl = document.getElementById('sm-ships-count');
  if (countEl) countEl.textContent = String(list.length);

  const sel = aiShips[smShipSel];
  const ic = document.getElementById('sm-focus-intercept');
  if (ic) ic.disabled = !(sel && sel.bodyKey === smFocus);

  const wrap = document.getElementById('sm-ships');
  if (wrap) {
    const sig = `${smFocus}|${smShipSel}|${list.map(({ i }) => i).join(',')}`;
    if (wrap.dataset.sig !== sig) {
      // 成员或选中变化才重建（避免定时刷新把正在点击的按钮换掉）
      wrap.dataset.sig = sig;
      wrap.innerHTML = '';
      if (!list.length) {
        const d = document.createElement('div');
        d.className = 'sm-empty';
        d.textContent = '该星球轨道上暂无舰船';
        wrap.appendChild(d);
      }
      for (const { s, i } of list) {
        const b = document.createElement('button');
        b.type = 'button';
        b.dataset.i = String(i);
        b.className = 'sm-ship-row' + (i === smShipSel ? ' on' : '');
        const nm = document.createElement('b');
        nm.textContent = s.short;
        const ds = document.createElement('span');
        const d = Math.hypot(s.pos[0] - env.p[0], s.pos[1] - env.p[1], s.pos[2] - env.p[2]);
        ds.textContent = fmtDist(d);
        b.append(nm, ds);
        b.addEventListener('click', () => { smShipSel = i; refreshSmFocusUi(); drawStarMap(); });
        wrap.appendChild(b);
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
  smFocus = null;
  smShipSel = -1;
  smView.cx = 0;
  smView.cz = 0;
  smView.zoom = 1;
  refreshSmFocusUi();
  drawStarMap();
}
document.getElementById('sm-focus-back').addEventListener('click', resetSystemView);
document.getElementById('sm-focus-warp').addEventListener('click', () => {
  if (!smFocus) return;
  selectTarget(smFocus);
  flashBanner(`曲速导航 · ${PROFILES[smFocus]?.name ?? smFocus}`);
});
document.getElementById('sm-focus-intercept').addEventListener('click', () => {
  const s = aiShips[smShipSel];
  if (!s) return;
  autopilot.startIntercept(s);
  flashBanner(`拦截航线 · ${s.name}`);
  smPanel.classList.add('hidden');
  refreshSmFocusUi();
});
document.getElementById('sm-ships-toggle').addEventListener('click', () => {
  const wrap = document.getElementById('sm-ships');
  wrap.classList.toggle('hidden');
  document.getElementById('sm-ships-toggle').classList.toggle('open', !wrap.classList.contains('hidden'));
});
refreshImpulseUi();
refreshOrbitUi();

// 测试钩子（星图聚焦 / 截图自检）
window.__starmap = { focusPlanet, focusShip, selectTarget, resetSystemView, drawStarMap };

// ---------------- 输入（W/S 俯仰、A/D 滚转、K/P 偏航、O/L 档位）
const keys = {
  pitchDown: false, pitchUp: false,
  rollLeft: false, rollRight: false,
  yawLeft: false, yawRight: false,
  fwdThrust: false, revThrust: false,   // 常规脉冲：O 正推 / L 反推（按住生效）
};
// 时间倍率阶梯：= 加速，- 减速（默认 1×）
const TIME_SCALES = [0.1, 1, 10, 100, 300, 600, 1000, 10000, 100000];
let timeScaleIdx = 1;                 // 默认 1×
let timeAccel = TIME_SCALES[timeScaleIdx];

function fmtTimeScale(v) {
  return (v < 1 ? v.toFixed(1) : v.toLocaleString('en-US')) + '×';
}
function stepTimeScale(dir) {
  const i = Math.max(0, Math.min(TIME_SCALES.length - 1, timeScaleIdx + dir));
  if (i === timeScaleIdx) return;
  timeScaleIdx = i;
  timeAccel = TIME_SCALES[i];
  el.time.textContent = fmtTimeScale(timeAccel);
}
el.time.textContent = fmtTimeScale(timeAccel);

const rig = new OrbitCameraRig(CONFIG.camera);

const NO_INPUT = location.search.includes('noinput');
window.addEventListener('keydown', (e) => {
  if (NO_INPUT || e.repeat) return;
  // 输入框内不拦截按键（曲速手输）
  const tag = e.target?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') return;
  shipAudio.resume();                 // 浏览器自动播放策略：首次按键后才允许出声
  const k = e.key.toLowerCase();
  // 手动姿态/推力输入 = 取消拦截自动驾驶（交给玩家）；高速模式下 O/L 是档位键，不算手动
  const manualKey = 'wsadkp'.includes(k)
    || ((k === 'o' || k === 'l') && env.impulseMode !== 'high');
  if (manualKey && autopilot.mode.startsWith('intercept')) {
    autopilot.cancel();
    refreshSmFocusUi();
  }
  // 手动推力 = 脱离自动驾驶轨道转移 / 圆轨道保持
  if ((k === 'o' || k === 'l') && env.impulseMode !== 'high' && autopilot.mode === 'orbit-transfer') {
    autopilot.abort();
    refreshOrbitUi();
  }
  if ((k === 'o' || k === 'l') && env.impulseMode !== 'high' && env.orbitHold) {
    env.stopOrbitHold();
    refreshOrbitUi();
  }
  if (k === 'z') {
    if (autopilot.active) {
      autopilot.cancel();
      autopilot.stopOrbit();
      refreshSmFocusUi();
      refreshOrbitUi();
    }
    toggleWarp();
  }
  else if (k === 'i') toggleOrbitPanel();
  else if (k === 'b') setImpulseMode(env.impulseMode === 'high' ? 'normal' : 'high');
  else if (k === 'e') {
    // 锁定后：与目标舰同步速度（保持当前相对位置，2 秒内完成）
    const t = combat?.lock;
    if (!t) flashBanner('未锁定目标 · 鼠标悬停飞船后点击锁定');
    else if (env.groundContact) flashBanner('离地后才能速度同步');
    else autopilot.startVelocityMatch(t);
  }
  else if (k === 'v') setImpulseLevel(env.impulseActive || env.impulseBraking ? 0 : (env.impulseLevel > 0 ? env.impulseLevel : 1));
  else if (k >= '0' && k <= '6' && !e.metaKey && !e.ctrlKey && k.length === 1) {
    setImpulseLevel(Number(k));
  }
  else if (e.code === 'Space' || k === ' ') {
    e.preventDefault();
    combat?.firePhaser();
  }
  else if (k === 'm') {
    e.preventDefault();
    combat?.onTorpedoDown();
  }
  else if (k === '`' || k === '·') {
    combat?.clearLock(true);
  }
  else if (k === 'o') {
    if (env.impulseMode === 'high') stepImpulse(+1);
    else keys.fwdThrust = true;
  }
  else if (k === 'l') {
    if (env.impulseMode === 'high') stepImpulse(-1);
    else keys.revThrust = true;
  }
  else if (k === 'w') keys.pitchDown = true;
  else if (k === 's') keys.pitchUp = true;
  else if (k === 'a') keys.rollLeft = true;
  else if (k === 'd') keys.rollRight = true;
  else if (k === 'k') keys.yawLeft = true;
  else if (k === 'p') keys.yawRight = true;
  else if (k === '/' || e.code === 'Slash') rig.reset();
  else if (k === 'n' && axisLine) axisLine.visible = !axisLine.visible;
  else if (k === 'c') {
    // 曲速中按 C 直接停止（非曲速时保留碰撞代理显示开关）
    if (env.warpActive || warpPending) toggleWarp();
    else if (colliderGroup) colliderGroup.visible = !colliderGroup.visible;
  }
  else if (k === '=' || k === '+') stepTimeScale(+1);
  else if (k === '-' || k === '_') stepTimeScale(-1);
});

window.addEventListener('keyup', (e) => {
  const k = e.key.toLowerCase();
  if (k === 'm') combat?.onTorpedoUp();
  else if (k === 'o') keys.fwdThrust = false;
  else if (k === 'l') keys.revThrust = false;
  else if (k === 'w') keys.pitchDown = false;
  else if (k === 's') keys.pitchUp = false;
  else if (k === 'a') keys.rollLeft = false;
  else if (k === 'd') keys.rollRight = false;
  else if (k === 'k') keys.yawLeft = false;
  else if (k === 'p') keys.yawRight = false;
});

window.addEventListener('blur', () => {
  keys.pitchDown = keys.pitchUp = keys.rollLeft = keys.rollRight = keys.yawLeft = keys.yawRight = false;
  keys.fwdThrust = keys.revThrust = false;
  combat?.onTorpedoUp();
});

// 左键拖动 = 环绕相机（不影响飞船）；滚轮 = 调距
// 星图 / HUD 面板上的鼠标操作不传给 3D 相机（拖动星图时飞船视角保持不动）
const isUiEvent = (e) => !!(e.target && e.target.closest && e.target.closest('#starmap, #hud, #starmap-btn, #start-screen'));
let dragging = false;
let pressAt = null;
let sawPressed = false;
let lastMouse = { x: 0, y: 0 };
window.addEventListener('mousedown', (e) => {
  if (NO_INPUT || e.button !== 0 || isUiEvent(e)) return;
  shipAudio.resume();
  dragging = true;
  pressAt = { x: e.clientX, y: e.clientY };
  sawPressed = (e.buttons & 1) === 1;
  lastMouse = { x: e.clientX, y: e.clientY };
});
window.addEventListener('mouseup', (e) => {
  if (e.button !== 0) return;
  // 只有"按下后没怎么移动"的干净点击才算锁定；拖动永远是拖动
  if (dragging && pressAt && Math.hypot(e.clientX - pressAt.x, e.clientY - pressAt.y) < 5) {
    combat?.handleClick(e.clientX, e.clientY);
  }
  dragging = false;
  pressAt = null;
});
window.addEventListener('mouseleave', () => { dragging = false; pressAt = null; });
window.addEventListener('blur', () => { dragging = false; pressAt = null; });
window.addEventListener('mousemove', (e) => {
  if (NO_INPUT) return;
  combat?.onPointerMove(e.clientX, e.clientY);
  if (!dragging) return;
  // 在窗口外松开左键时收不到 mouseup：靠 buttons 判断，避免"没按键也在转视角"
  if (e.buttons & 1) sawPressed = true;
  else if (sawPressed) { dragging = false; pressAt = null; return; }
  const dx = e.clientX - lastMouse.x;
  const dy = e.clientY - lastMouse.y;
  lastMouse = { x: e.clientX, y: e.clientY };
  rig.drag(dx, dy);
});
window.addEventListener('wheel', (e) => {
  if (isUiEvent(e)) return;        // 星图/面板内滚动不缩放飞船镜头
  e.preventDefault();
  if (NO_INPUT) return;
  rig.zoom(e.deltaY);
}, { passive: false });

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  if (renderer) renderer.setSize(window.innerWidth, window.innerHeight);
});

// ---------------- 相机：第三人称追尾（正后方 800 m，朝向与船头一致）
const camWorld = new Vector3();
const lookMat = new Matrix4();
const camForward = new Vector3();
const camRight = new Vector3();
const camUp = new Vector3();
const camUpW = new Vector3();
const shakeQ = new Quaternion();
const shakeAxis = new Vector3();
let camFovDeg = CONFIG.camera.fovDeg;

function placeCamera(dt = 0) {
  const shipPos = new Vector3(...env.p);
  // 刚性追尾：相机位置/朝向由飞船四元数直接驱动，滚转、俯仰、翻转都会连续跟随
  const shipQ = controller.quaternion;
  // 贴地保护用最近天体（不写死地球，否则在别的星球会钻地）
  const nb = env.nearestBody();
  const bc = nb.body.center;

  const build = () => {
    const local = rig.getLocalFrame();
    camWorld.copy(shipPos).add(local.dir.clone().applyQuaternion(shipQ).multiplyScalar(rig.distance));
    camUpW.copy(local.up).applyQuaternion(shipQ).normalize();
  };
  build();

  // 贴地保护按“相机所在方向”的实际地形高度算（写死船下地形会让相机钻山）
  const groundRAt = (p) => {
    const cr = [p.x - bc[0], p.y - bc[1], p.z - bc[2]];
    const r = Math.hypot(cr[0], cr[1], cr[2]) || 1;
    const d = [cr[0] / r, cr[1] / r, cr[2] / r];
    return nb.body.R + terrainHeight(d[0], d[1], d[2], nb.body.profile, nb.body.R) + 60;
  };
  // 相机贴地保护：最多抬高 12 步（每步 1.1°），其余用径向兜底 ——
  // 每一步都要算地形高度（fbm 较贵），迭代太多会让缩放/低空移动卡顿。
  const savedPitch = rig.pitch;
  let guard = 0;
  while (guard++ < 12) {
    const cr = [camWorld.x - bc[0], camWorld.y - bc[1], camWorld.z - bc[2]];
    if (Math.hypot(cr[0], cr[1], cr[2]) >= groundRAt(camWorld)) break;
    rig.pitch += 0.02;
    build();
  }
  rig.pitch = savedPitch;
  // 兜底：抬高俯仰仍不够（陡坡/高地）时沿径向硬抬到地表上方，绝不穿地（否则会持续闪）
  {
    const cr = [camWorld.x - bc[0], camWorld.y - bc[1], camWorld.z - bc[2]];
    const crl = Math.hypot(cr[0], cr[1], cr[2]) || 1;
    const need = groundRAt(camWorld);
    if (crl < need) {
      const k = need / crl;
      camWorld.set(bc[0] + cr[0] * k, bc[1] + cr[1] * k, bc[2] + cr[2] * k);
    }
  }
  // 相机相对渲染：相机在原点
  camera.position.set(0, 0, 0);
  lookMat.lookAt(camWorld, shipPos, camUpW);
  camera.quaternion.setFromRotationMatrix(lookMat);
  camera.updateMatrixWorld();
  camera.getWorldDirection(camForward);
  camRight.crossVectors(camForward, camUpW).normalize();
  camUp.crossVectors(camRight, camForward).normalize();

  // 速度感 FOV：随速率从 fovDeg 张到 fovMaxDeg（平滑插值，避免突变）
  // 曲速表现层接管 FOV 时保持同步，交接瞬间不会突然缩放（避免"弹一下"）
  const spd = Math.abs(env.speed);
  if (warpFx.active) {
    camFovDeg = camera.fov;
  } else {
    const fovTarget = CONFIG.camera.fovDeg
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
function updateHud(fps) {
  const att = controller.getAttitude(new Vector3(...env.up));
  el.throttle.textContent = env.impulseMode === 'high'
    ? (env.impulseActive ? `脉冲 ${env.impulseLevel}` : '高速待机')
    : (env.thrustInput > 0 ? '正推' : (env.thrustInput < 0 ? '反推' : '滑行'));
  el.speed.textContent = fmtSpeed(env.speed);
  el.vspeed.textContent = `${env.lastVerticalSpeed >= 0 ? '+' : ''}${env.lastVerticalSpeed.toFixed(1)} m/s`;
  el.alt.textContent = fmtAlt(env.altitude);
  el.g.textContent = `${env.gLocal.toFixed(2)} m/s²`;
  el.thrust.textContent = `${env.thrustAccel.toFixed(0)} m/s²`;
  el.pitch.textContent = `${att.pitch.toFixed(1)}°`;
  el.roll.textContent = `${att.rollDeg.toFixed(1)}°`;
  if (el.warp) {
    const decel = env.warpActive && env.warpSpeedLimit < warpSpeed(env.warpFactor);
    el.warp.textContent = env.warpActive ? `WARP ${env.warpFactor}${decel ? ' · 减速' : ''}` : '关闭';
  }
  if (hudTick++ % 15 === 0) {
    refreshImpulseUi();
    refreshOrbitUi();
    refreshSmFocusUi();
    if (!smPanel.classList.contains('hidden')) {
      drawStarMap();
      updateStarStatus();
    }
    el.status.textContent =
      `${backendName} · ${fps.toFixed(0)} fps · ${timeAccel}×\n` +
      `nose ${shipMetrics?.noseAxis ?? CONFIG.ship.noseAxis} · scale ${shipMetrics?.scaleFactor?.toFixed(6) ?? '—'}\n` +
      `LOD ${planet.maxLevel} · ${planet.chunkCount} chunks · ${env.mode}\n` +
      `vert ${env.lastVerticalSpeed.toFixed(1)} m/s · g ${env.gLocal.toFixed(2)} m/s²\n` +
      `cam yaw ${rig.state.yawDeg.toFixed(0)}° pitch ${rig.state.pitchDeg.toFixed(0)}° dist ${rig.state.distance.toFixed(0)} m · fov ${camFovDeg.toFixed(0)}°\n` +
      `bbox ${shipMetrics ? shipMetrics.scaledSize.map(v => v.toFixed(0)).join(' × ') + ' m' : '—'}`;
  }
}

// ---------------- 主循环
const DT = CONFIG.sim.fixedStep_s;
let last = performance.now();
let acc = 0;
let fps = 0;
let frames = 0;
let fpsT = 0;

function frame(now) {
  const raw = Math.min((now - last) / 1000, 0.1);
  last = now;
  acc += raw;

  const pitchDir = (keys.pitchDown ? +1 : 0) + (keys.pitchUp ? -1 : 0);
  const rollDir = (keys.rollLeft ? +1 : 0) + (keys.rollRight ? -1 : 0);
  const yawDir = (keys.yawLeft ? +1 : 0) + (keys.yawRight ? -1 : 0);

  // 导航/自动驾驶在物理步进之前设定本帧的曲速限速与转向（避免首帧全速冲过头）
  updateNav(raw);
  autopilot.update(raw);

  // 常规脉冲：O/L 按住 = 发动机正向/反向全推力；松手 = 纯惯性滑行
  env.thrustInput = keys.fwdThrust ? 1 : (keys.revThrust ? -1 : 0);

  let steps = 0;
  while (acc >= DT && steps < 8) {
    env.advance(DT, timeAccel, { pitchDir, rollDir, yawDir });
    acc -= DT;
    steps++;
  }

  // 相机相对渲染
  placeCamera(raw);
  // 曲速启动镜头导演：蓄力/拉长/飞走段把相机钉在原地（不追尾）
  warpFx.holdCamera(camWorld, camera);
  shipRoot.position.set(env.p[0] - camWorld.x, env.p[1] - camWorld.y, env.p[2] - camWorld.z);
  shipRoot.quaternion.copy(controller.quaternion);
  // AI 银河级（相机相对渲染）
  updateAiShips(camWorld, env.time);
  // 武器/锁定/护盾（依赖本帧更新后的舰体与 AI 位置）
  combat?.update(raw);
  for (const p of planets.values()) p.update(camWorld, [camForward.x, camForward.y, camForward.z]);
  updatePlanetStreaming(camWorld);
  solarView.update(camWorld, env.time, env.up, env.altitude);
  updateStarVisibility();

  // 曲速表现层 + 音效（只读 env.warpActive 等状态，不参与任何玩法判定）
  if (warpFx.state === 'cruising' && !env.warpActive) {
    // 自动到达 / 冲过头 / 撞地导致的曲速结束，同样走退出表现
    if (warpFx.beginExit()) shipAudio.play('warpExit');
  }
  warpFx.update(raw, warpSpeed(env.warpActive ? env.warpFactor : 0), camWorld);
  shipAudio.setLoop('engine', warpFx.warpVisual);
  shipAudio.setLoop('rcs', !env.warpActive
    && (pitchDir !== 0 || rollDir !== 0 || yawDir !== 0));

  frames++;
  fpsT += raw;
  if (fpsT >= 0.5) { fps = frames / fpsT; frames = 0; fpsT = 0; }
  updateHud(fps);
  renderer.render(scene, camera);
  fxLayer?.render();
}

// ---------------- 启动
async function boot() {
  // 先选船（--smoke / noinput 自动选第一艘；?ship=id 指定）
  const params = new URLSearchParams(location.search);
  const autoShip = params.get('ship') || (NO_INPUT ? true : null);
  const defs = await loadShipCatalog();
  const selected = await presentStartScreen(defs, { auto: autoShip });
  if (!selected) throw new Error('ships/ 中没有可用飞船，请用飞船编辑器新建');
  playerDef = selected;
  const title = document.getElementById('hud-title');
  if (title) title.textContent = `${selected.name} · FLIGHT`;
  env.applyColliders(selected.colliders);
  env.initParked();
  el.banner.style.display = 'block';
  el.banner.textContent = `LOADING ${selected.shortName}…`;

  await createRenderer();
  fxLayer = new FxLayer({ renderer, camera });
  placeCamera();
  renderer.setAnimationLoop(frame);

  const { group, axisLine: ax, colliderGroup: cg, metrics } = await loadShip(
    resolveShipModelUrl(selected),
    (p) => { el.banner.textContent = `LOADING ${selected.shortName}… ${(p * 100).toFixed(0)}%`; },
    selected,
  );
  shipRoot.add(group);
  // 同级舰共享模型；其它 AI 舰按各自 class 文件夹加载（或克隆玩家模型）
  const others = defs.filter((d) => d.id !== selected.id);
  await buildAiShips(others, group);

  fxLayer.addHullProxy(group);
  combat = new CombatSystem({
    scene, camera, shipRoot,
    fx: fxLayer,
    hullWidth_m: metrics.hullWidth_m,
    def: selected,
    getCamWorld: () => camWorld,
    getShipQuat: () => controller.quaternion,
    aiShips,
    audio: shipAudio,
    onBanner: (msg) => flashBanner(msg),
    canFire: () => !env.warpActive && !warpPending,
  });
  window.__combat = combat;
  await combat.prepareAudio();

  axisLine = ax;
  colliderGroup = cg;
  axisLine.visible = CONFIG.ship.debugNoseAxis;
  shipMetrics = metrics;
  shipReady = true;
  el.banner.style.display = 'block';
  el.banner.textContent = '构建行星地形…';

  // 开局只初始化地球/月球/当前星球；其余天体在靠近时按需启动（省内存/省启动时间）
  const eager = new Set(['earth', 'moon', PLANET_KEY]);
  await Promise.all([...planets.entries()]
    .filter(([k]) => eager.has(k))
    .map(([k, p]) => p.init(k === PLANET_KEY ? 4 : 1)));
  await solarView.init();
  planetReady = true;
  el.banner.style.display = 'none';
  buildStarMap();
  if (location.search.includes('starmap')) { smPanel.classList.remove('hidden'); smResize(); }
  window.shipAPI?.focusWindow?.();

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
  }));

  window.__flight = { controller, env, planet, rig, CONFIG, keys, camera, scene, renderer, aiShips, autopilot, combat, playerDef };
  window.__warpToggle = toggleWarp;      // 调试/巡检入口（--warpdemo）
  window.__warpState = () => ({ state: warpFx.state, fov: camera.fov, far: camera.far, scaleZ: +shipRoot.scale.z.toFixed(3) });
}

boot().catch((e) => {
  console.error('BOOT_FAIL', e?.stack || e?.message || e);
  const b = document.getElementById('hud-msg');
  if (b) { b.style.display = 'block'; b.textContent = 'BOOT FAILED: ' + (e?.message || e); }
});
