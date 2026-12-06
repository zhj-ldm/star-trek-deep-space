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
import { OpsMenu } from './opsMenu.js';
import { DockingSystem, dockingPose } from './docking.js';

const canvas = document.getElementById('view');
const el = {
  throttle: document.getElementById('hud-throttle'),
  speed: document.getElementById('hud-speed'),
  vspeed: document.getElementById('hud-vspeed'),
  alt: document.getElementById('hud-alt'),
  warp: document.getElementById('hud-warp'),
  time: document.getElementById('hud-time'),
  banner: document.getElementById('hud-msg'),
};
let opsMenu = null;
let cameraMode = 'rigid';               // rigid = 旧/默认刚性跟随；lag = 相机姿态慢半拍
try {
  const savedCamMode = localStorage.getItem('cameraMode');
  if (savedCamMode === 'lag' || savedCamMode === 'rigid') cameraMode = savedCamMode;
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
  // 自适应分辨率：高负载（<约 42 fps）时逐级降 DPR，恢复后再升回，避免长时间拖影卡顿
  const BASE_DPR = Math.min(window.devicePixelRatio || 1, 2);
  let dprCur = BASE_DPR;
  let dprT = 0, dprN = 0;
  const applyDpr = () => {
    renderer.setPixelRatio(dprCur);
    renderer.setSize(window.innerWidth, window.innerHeight);
  };
  window.__adaptQuality = (dt) => {
    if (document.hidden) return;
    dprT += dt; dprN++;
    if (dprT < 2) return;
    const avg = dprT / dprN;
    dprT = 0; dprN = 0;
    if (avg > 0.0235 && dprCur > 1.25) {
      dprCur = Math.max(1.25, +(dprCur - 0.25).toFixed(2));
      applyDpr();
    } else if (avg < 0.0125 && dprCur < BASE_DPR - 1e-3) {
      dprCur = Math.min(BASE_DPR, +(dprCur + 0.25).toFixed(2));
      applyDpr();
    }
  };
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
let playerGroup = null;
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
    let metrics = null;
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
      metrics = r.metrics;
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
    const isStation = def.kind === 'station';
    const ent = {
      id: def.id, def, name: def.name, short: def.shortName ?? def.name, aliases: def.aliases ?? [],
      group: g, metrics, bodyKey: 'earth',
      center: earth.center.slice(), R, e1, e2,
      omega: Math.sqrt(EARTH_MU / (R * R * R)),
      phase: orbit.phase,
      pos: [0, 0, 0], vel: [0, 0, 0],
      quat: new Quaternion(),
      static: isStation,          // 空间站固定在轨道上的一个位置，不随时间绕圈
      dockedTo: def.dockedTo ?? null,
    };
    if (isStation) {
      // 站体姿态：+Y 朝当地竖直，+Z 沿轨道切向（法线方向朝外）
      let radial;
      let tangent;
      let pos;
      if (orbit.aboveStart) {
        const up = new Vector3(...env.up);
        tangent = new Vector3(...env.initialEast).normalize();
        if (Math.abs(tangent.dot(up)) > 0.999) tangent.set(1, 0, 0);
        radial = up;
        const lateral = (orbit.lateral_m ?? 0);
        const base = new Vector3(...env.p).sub(new Vector3(...earth.center)).normalize()
          .multiplyScalar(R).add(new Vector3(...earth.center));
        pos = base.addScaledVector(tangent, lateral);
      } else {
        const th = orbit.phase;
        const c = Math.cos(th), sn = Math.sin(th);
        const rel = [
          (e1[0] * c + e2[0] * sn) * R,
          (e1[1] * c + e2[1] * sn) * R,
          (e1[2] * c + e2[2] * sn) * R,
        ];
        pos = new Vector3(earth.center[0] + rel[0], earth.center[1] + rel[1], earth.center[2] + rel[2]);
        radial = new Vector3(...rel).normalize();
        tangent = new Vector3(-e1[0] * sn + e2[0] * c, -e1[1] * sn + e2[1] * c, -e1[2] * sn + e2[2] * c).normalize();
      }
      const x = new Vector3().crossVectors(radial, tangent).normalize();
      const y = new Vector3().crossVectors(tangent, x).normalize();
      ent.quat.setFromRotationMatrix(_aiM.makeBasis(x, y, tangent));
      ent.pos = [pos.x, pos.y, pos.z];
      ent.vel = [0, 0, 0];
      ent.staticPos = ent.pos.slice();
      ent.staticQuat = ent.quat.clone();
    }
    aiShips.push(ent);
  }
  // 初始停靠在某个对接口上的舰（例如奥德赛号停在 DS9）：先算好位姿
  resolveDockedPoses();
  for (const s of aiShips) {
    s.group.position.set(s.pos[0], s.pos[1], s.pos[2]);
    s.group.quaternion.copy(s.quat);
  }
  refreshSmFocusUi();
  console.log('AI_SHIPS ' + JSON.stringify(aiShips.map((s) => ({
    name: s.name, cls: s.def.classId, kind: s.def.kind, altKm: Math.round((s.R - 6371e3) / 1000),
    dockedTo: s.dockedTo?.targetId ?? null,
  }))));
}

/** 轨道/固定位姿（不含停靠舰） */
function updateAiPoses(t) {
  for (const s of aiShips) {
    if (s.dockedTo) continue;
    if (s.static) {
      s.pos = s.staticPos.slice();
      s.quat.copy(s.staticQuat);
      s.vel = [0, 0, 0];
      continue;
    }
    const th = s.phase + s.omega * t;
    const c = Math.cos(th), sn = Math.sin(th);
    const rel = [
      (s.e1[0] * c + s.e2[0] * sn) * s.R,
      (s.e1[1] * c + s.e2[1] * sn) * s.R,
      (s.e1[2] * c + s.e2[2] * sn) * s.R,
    ];
    s.pos = [s.center[0] + rel[0], s.center[1] + rel[1], s.center[2] + rel[2]];
    s.vel = [
      (-s.e1[0] * sn + s.e2[0] * c) * s.R * s.omega,
      (-s.e1[1] * sn + s.e2[1] * c) * s.R * s.omega,
      (-s.e1[2] * sn + s.e2[2] * c) * s.R * s.omega,
    ];
    // 船头沿轨道切向，机腹朝地
    _aiZ.set(s.vel[0], s.vel[1], s.vel[2]).normalize();
    _aiY.set(rel[0], rel[1], rel[2]).normalize();
    _aiX.crossVectors(_aiY, _aiZ).normalize();
    _aiY.crossVectors(_aiZ, _aiX).normalize();
    _aiM.makeBasis(_aiX, _aiY, _aiZ);
    s.quat.setFromRotationMatrix(_aiM);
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
    const parent = s.dockedTo.targetId === playerDef.id
      ? { id: playerDef.id, def: playerDef, pos: env.p, vel: env.v, quat: controller.quaternion }
      : aiShips.find((x) => x.id === s.dockedTo.targetId);
    if (!parent?.def) continue;
    const pose = dockingPose(parent, s.dockedTo.port ?? 0, s.def);
    if (!pose) continue;
    s.pos = [pose.pos.x, pose.pos.y, pose.pos.z];
    s.vel = [parent.vel[0], parent.vel[1], parent.vel[2]];
    s.quat.copy(pose.quat);
  }
}

/** 相机相对渲染：AI 舰组位置从世界位姿换算 */
function updateAiShips(camWorld) {
  for (const s of aiShips) {
    s.group.position.set(s.pos[0] - camWorld.x, s.pos[1] - camWorld.y, s.pos[2] - camWorld.z);
    s.group.quaternion.copy(s.quat);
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
    if (sync) engageVelSync(t, '速度同步 · 长期锁定（再按 M 取消）');
    else engageVelHold(t, '速度同步完成 · 随动保持');
  },
});
window.__autopilot = autopilot;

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
  // 低速 RCS 档位与高速脉冲都叠加在目标速度之上；档位 0 保持同速
  const f = env.syncFrameVel ?? (env.syncFrameVel = [0, 0, 0]);
  f[0] = ent.vel[0]; f[1] = ent.vel[1]; f[2] = ent.vel[2];
}
/** E：锁定目标后开启持续速度同步；同步中再按一次取消 */
function toggleVelSync() {
  const t = combat?.lock;
  if (velSync || autopilot.mode === 'match-vel') {
    autopilot.cancel();
    releaseVelSync('速度同步已取消');
    setRcsGear(0, true);
    opsMenu?.render();
    return true;
  }
  if (!t) { flashBanner('未锁定目标 · 鼠标悬停飞船后点击锁定'); return false; }
  if (env.groundContact) { flashBanner('离地后才能速度同步'); return false; }
  if (docking.busy) { flashBanner('对接过程中无法速度同步'); return false; }
  releaseVelHold();
  setRcsGear(0, true);
  autopilot.startVelocityMatch(t, true);
  opsMenu?.render();
  return true;
}

// ---------------- 低速度档位（O/L 脉冲）：前进 6 档 + 后退 6 档，锁存
let rcsGear = 0;
function setRcsGear(g, silent = false) {
  const speeds = CONFIG.rcsGear?.speeds_mps ?? [80, 120, 180, 280, 380, 480];
  const next = Math.max(-speeds.length, Math.min(speeds.length, Math.round(g)));
  if (next === rcsGear) return;
  releaseVelHold();
  rcsGear = next;
  if (!silent) {
    flashBanner(next === 0
      ? (velSync ? `脉冲 0 档 · 与 ${velSync.name} 同速` : '脉冲 0 档 · 平滑刹停')
      : `脉冲 ${next > 0 ? '前进' : '后退'} ${Math.abs(next)} 档 · ${speeds[Math.abs(next) - 1]} m/s`);
  }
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
    if (manual) flashBanner('随动保持已解除');
    return;
  }
  // 目标速度 + 位置误差修正：纯速度锁会因跟踪滞后缓慢漂移，这里把相对位姿钉住
  const k = 1.25;               // 1/s；误差 → 速度修正的增益
  const maxC = 3000;            // m/s；修正速度上限
  const ex = (ent.pos[0] + velHold.offset[0]) - env.p[0];
  const ey = (ent.pos[1] + velHold.offset[1]) - env.p[1];
  const ez = (ent.pos[2] + velHold.offset[2]) - env.p[2];
  const em = Math.hypot(ex, ey, ez);
  const s = em > 1e-6 ? Math.min(k, maxC / em) : 0;
  env.autoVel = [ent.vel[0] + ex * s, ent.vel[1] + ey * s, ent.vel[2] + ez * s];
}

function parkedEntity(def, group, pos, quat) {
  return {
    id: def.id, def, name: def.name, short: def.shortName ?? def.name, aliases: def.aliases ?? [],
    group, metrics: null, bodyKey: 'earth', R: 0, e1: [1, 0, 0], e2: [0, 0, 1], omega: 0, phase: 0,
    pos: pos.slice(), vel: [0, 0, 0], quat: quat.clone(),
    static: true, staticPos: pos.slice(), staticQuat: quat.clone(),
    dockedTo: null,
  };
}

const _pf = new Vector3();
const _pu = new Vector3();
function setPlayerPose(ent) {
  env.p = ent.pos.slice();
  env.v = ent.vel.slice();
  _pf.set(0, 0, 1).applyQuaternion(ent.quat);
  _pu.set(0, 1, 0).applyQuaternion(ent.quat);
  controller.setAttitude(_pf, _pu, 0);
  controller.position.set(env.p[0], env.p[1], env.p[2]);
}

function rebuildCombat() {
  combat?.dispose();
  fxLayer?.clearHullProxies();
  fxLayer?.addHullProxy(playerGroup);
  combat = new CombatSystem({
    scene, camera, shipRoot,
    fx: fxLayer,
    hullWidth_m: shipMetrics?.hullWidth_m ?? playerDef.length_m * 0.7,
    def: playerDef,
    getCamWorld: () => camWorld,
    getShipQuat: () => controller.quaternion,
    getShipVel: () => env.v,
    aiShips,
    audio: shipAudio,
    onBanner: (msg) => flashBanner(msg),
    canFire: () => !env.warpActive && !warpPending,
    onTargetDestroyed: (t) => {
      if (autopilot.ic?.target === t || autopilot.mv?.target === t) autopilot.cancel();
      if (docking.menuTargetId && docking.menuTargetId === t.id) docking.cancelApproach();
    },
  });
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
  const opt = docking.switchOptions(playerDef.id).find((o) => o.id === id);
  if (!opt) { flashBanner('无法切换 · 只能沿停靠关系切换'); return false; }
  const target = aiShips.find((s) => s.id === id);
  if (!target) return false;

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
    docking.setPlayerDocked(null);
  } else {
    // target 停靠在我上面 → 换成控制 target；我留在原位当母舰
    const rel = target.dockedTo ?? { port: 0 };
    docking.setPlayerDocked({ targetId: oldDef.id, portIndex: rel.port ?? 0 });
  }

  shipRoot.remove(oldGroup);
  scene.add(oldGroup);
  aiShips.splice(aiShips.indexOf(target), 1);
  scene.remove(target.group);
  target.group.position.set(0, 0, 0);
  target.group.quaternion.identity();
  shipRoot.add(target.group);
  aiShips.push(oldEnt);

  playerDef = target.def;
  playerGroup = target.group;
  if (target.metrics) shipMetrics = target.metrics;
  env.applyColliders(playerDef.colliders);
  setPlayerPose(target);
  docking.selectTarget(null);
  axisLine = null;
  colliderGroup = null;
  rebuildCombat();
  if (window.__flight) {
    window.__flight.playerDef = playerDef;
    window.__flight.combat = combat;
  }
  opsMenu.render();
  flashBanner(`已切换 · ${playerDef.shortName ?? playerDef.name}`);
  return true;
}
window.__switchShip = switchPlayerTo;

window.__dockInfo = () => ({
  playerId: playerDef?.id ?? null,
  mode: docking.mode,
  docked: docking.docked ? { ...docking.docked } : null,
  options: docking.switchOptions(playerDef?.id),
  targetId: docking.targetId,
  ap: docking.ap ? { leg: docking.ap.leg, n: docking.ap.waypoints.length, t: +docking.ap.t.toFixed(1) } : null,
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
let orbitSetKm = CONFIG.orbit.defaultAlt_km;   // 导航菜单里设定的目标轨道高度
const smPanel = document.getElementById('starmap');
const smCanvas = document.getElementById('starmap-canvas');
const smStatus = document.getElementById('starmap-status');
const smSearch = document.getElementById('starmap-search');
const smResults = document.getElementById('starmap-results');
let smHits = [];   // 命中测试：{kind, key|idx, x, y, r}
let smFocus = null;    // 聚焦的星球 key（null = 星系视图）
let smShipSel = -1;    // 聚焦视图里选中的舰船（aiShips 下标）
let smDockExpanded = null;   // 星图上展开对接子舰的母舰/空间站 id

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
  const roots = ships.filter(({ s }) => !dockParentOf(s));   // 只画母舰/空间站，对接子舰折叠
  const pr_m = p.radius_m ?? 6e6;
  let outerR = pr_m;
  for (const { s: sh } of roots) outerR = Math.max(outerR, sh.R);
  // 真实轨道只比球面高一两千公里（贴着脸），星图上示意图放大到球面的 2.55 倍，便于分辨
  const kR = Math.max(1, (2.55 * pr_m) / outerR);

  // 轨道图（舰船/空间站的绕行轨道，俯视投影）
  for (const { s: sh } of roots) {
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
  ctx.fillText(`轨道 ${roots.length} 艘`, px + pr + 12, py + 21);

  // 轨道上的舰船（与轨道线同一放大系数）；对接子舰收在母舰名下，展开时才列出
  for (const { s: sh, i } of roots) {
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
        ctx.fillStyle = con ? '#ffb86b' : 'rgba(150,205,255,0.75)';
        ctx.fill();
        ctx.font = '10px ui-monospace, Menlo, monospace';
        ctx.fillStyle = con ? '#ffd9a8' : 'rgba(190,220,255,0.8)';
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

/** 命中测试：标记点优先，文字标签其次（点名字也能选中/展开） */
function smHitTest(x, y) {
  let labelHit = null;
  for (const h of smHits) {
    const inside = h.rx != null
      ? Math.abs(x - h.x) <= h.rx && Math.abs(y - h.y) <= h.ry
      : Math.hypot(x - h.x, y - h.y) <= h.r;
    if (!inside) continue;
    if (h.label) { if (!labelHit) labelHit = h; continue; }
    return h;
  }
  return labelHit;
}

function onStarMapClick(ev) {
  const rect = smCanvas.getBoundingClientRect();
  const x = (ev.clientX - rect.left) * (smCanvas.width / rect.width);
  const y = (ev.clientY - rect.top) * (smCanvas.height / rect.height);
  const h = smHitTest(x, y);
  if (h) {
    if (h.kind === 'ship') {
      const s = aiShips[h.idx];
      const parent = s ? dockParentOf(s) : null;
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
    } else if (h.key === 'sun') {
      resetSystemView();
    } else {
      focusPlanet(h.key);
    }
    return;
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
  smDockExpanded = null;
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
  smDockExpanded = dockParentOf(s) ? dockRootOf(s)?.id ?? null : null;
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

// ---------------- 曲速控制（菜单驱动）
let bannerTimer = 0;
/** 短暂提示：只显示在菜单面板内，不覆盖游戏画面 */
function flashBanner(text) {
  el.banner.textContent = text;
  el.banner.style.display = 'block';
  clearTimeout(bannerTimer);
  bannerTimer = setTimeout(() => { el.banner.style.display = 'none'; }, 2200);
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

// ---------------- 高速脉冲 / 地球轨道 / 拦截
function impulseSpeedOf(lv) {
  const maxLv = CONFIG.impulse.levels;
  const f = lv < 0 ? -CONFIG.impulse.reverseFraction : lv / maxLv;
  return Math.abs(f) * CONFIG.impulse.Vmax_mps;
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
  opsMenu?.render();
}
/** 高速脉冲档位阶梯：6…1 → 停档 → 倒档，O 加 / L 减 */
function stepImpulse(d) {
  const maxLv = CONFIG.impulse.levels;
  const lv = env.impulseMode === 'high' ? env.impulseLevel : 0;
  setImpulseLevel(Math.max(-1, Math.min(maxLv, lv + d)));
}
/** B / 菜单：常规脉冲（O/L 全推力）↔ 高速脉冲（1–6 档）；默认常规 */
function setImpulseMode(mode) {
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
  if (!autopilot.startOrbit(k * 1000)) flashBanner('无法进入轨道：请靠近最近的星球');
  opsMenu?.render();
}

// ---------------- 星图聚焦：轨道图 + 舰船列表 + 拦截 / 曲速导航
function shipsAround(key) {
  return aiShips.map((s, i) => ({ s, i })).filter(({ s }) => s.bodyKey === key);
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

function refreshSmFocusUi() {
  const box = document.getElementById('starmap-focus');
  if (!box) return;
  if (!smFocus) { box.classList.add('hidden'); return; }
  box.classList.remove('hidden');

  const p = PROFILES[smFocus];
  const nameEl = document.getElementById('sm-focus-name');
  if (nameEl) nameEl.textContent = p?.name ?? smFocus;

  const list = shipsAround(smFocus);
  const roots = list.filter(({ s }) => !dockParentOf(s));   // 对接子舰折叠在母舰名下
  const countEl = document.getElementById('sm-ships-count');
  if (countEl) countEl.textContent = String(roots.length);

  const sel = aiShips[smShipSel];
  const ic = document.getElementById('sm-focus-intercept');
  if (ic) ic.disabled = !(sel && sel.bodyKey === smFocus);

  const makeRow = (s, i, { child = false, depth = 0, caret = '' } = {}) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.i = String(i);
    b.className = 'sm-ship-row' + (child ? ' sm-ship-child' : '') + (i === smShipSel ? ' on' : '');
    if (child) b.style.paddingLeft = `${8 + depth * 12}px`;
    const nm = document.createElement('b');
    nm.textContent = caret + s.short;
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
        d.textContent = '该星球轨道上暂无舰船';
        wrap.appendChild(d);
      }
      for (const { s, i } of roots) {
        const kids = dockDescendants(s.id);
        const expanded = kids.length > 0 && smDockExpanded === s.id;
        const b = makeRow(s, i, { caret: kids.length ? (expanded ? '▾ ' : '▸ ') : '' });
        b.addEventListener('click', () => {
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
  smFocus = null;
  smShipSel = -1;
  smDockExpanded = null;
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

// 测试钩子（星图聚焦 / 截图自检）
window.__starmap = {
  focusPlanet, focusShip, selectTarget, resetSystemView, drawStarMap,
  hits: () => smHits,
  state: () => ({ focus: smFocus, sel: smShipSel, expanded: smDockExpanded }),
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
  el.time.textContent = fmtTimeScale(timeAccel);
  opsMenu?.render();
}
function stepTimeScale(dir) {
  const next = dir > 0
    ? TIME_SCALES.find((v) => v > timeAccel + 1e-9)
    : [...TIME_SCALES].reverse().find((v) => v < timeAccel - 1e-9);
  if (next != null) setTimeScale(next);
}
el.time.textContent = fmtTimeScale(timeAccel);

const rig = new OrbitCameraRig(CONFIG.camera);

// ---------------- 数字键多级菜单（长期规范见 docs/ui-design.md）
let opsSoundOn = true;
function playOpsKey() {
  if (opsSoundOn) shipAudio.play('opsButton');
}
opsMenu = new OpsMenu({
  root: document.getElementById('ops-menu'),
  actions: {
    stop: () => { setRcsGear(0); setImpulseLevel(0); },
    mode: (m) => setImpulseMode(m),
    gear: (n) => setImpulseLevel(n),
    warpFactor: (v) => setWarpFactor(v),
    warpToggle: () => toggleWarp(),
    phaser: () => combat?.firePhaser(),
    pulse: () => combat?.firePulse(),
    torpedo: () => { combat?.onTorpedoDown(); combat?.onTorpedoUp(); },
    clearLock: () => combat?.clearLock(true),
    orbitStart: () => startOrbitAtKm(orbitSetKm),
    orbitAlt: (km) => {
      const o = CONFIG.orbit;
      orbitSetKm = Math.round(Math.max(o.minAlt_km, Math.min(o.maxAlt_km, Number(km) || o.defaultAlt_km)));
      opsMenu.render();
    },
    orbitStop: () => { autopilot.stopOrbit(); opsMenu.render(); },
    intercept: () => {
      const t = combat?.lock;
      if (!t) flashBanner('未锁定目标 · 鼠标悬停飞船后点击锁定');
      else autopilot.startIntercept(t);
      opsMenu.render();
    },
    matchVel: () => { toggleVelSync(); },
    dockSelect: (id) => { docking.selectTarget(id); opsMenu.render(); },
    dockStart: (port) => {
      const ok = docking.start(docking.menuTargetId, port);
      opsMenu.stack = ['main', 'dock'];
      opsMenu.render();
      return ok;
    },
    dockCancel: () => { docking.cancelApproach(); opsMenu.render(); },
    undock: () => {
      const t = docking.docked ? aiShips.find((s) => s.id === docking.docked.targetId) : null;
      if (docking.undock() && t) engageVelHold(t, '已解除对接 · 随动保持');
      opsMenu.render();
    },
    switchTo: (id) => { switchPlayerTo(id); },
    time: (v) => setTimeScale(v),
    camReset: () => rig.reset(),
    cameraMode: () => toggleCameraMode(),
    colliders: () => { if (colliderGroup) colliderGroup.visible = !colliderGroup.visible; },
    noseAxis: () => { if (axisLine) axisLine.visible = !axisLine.visible; },
    sound: () => { opsSoundOn = !opsSoundOn; },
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
      orbitHold: !!env.orbitHold,
      orbitAltKm: env.orbitHold
        ? (env.orbitHold.R - (env.orbitHold.bodyR ?? R_PLANET)) / 1000 : 0,
      orbitSetKm,
      orbitBody: (() => {
        const nb = env.nearestBody();
        return String(nb.body?.profile?.name ?? nb.body?.key ?? '星球').split(' ')[0];
      })(),
      autoText: velSync ? `速度同步 · ${velSync.name}` : autopilot.statusText,
      velSync: velSync ? { id: velSync.id, name: velSync.name } : null,
      cameraMode,
      dock: docking.menuState(),
      switchOptions: docking.switchOptions(playerDef?.id),
      soundOn: opsSoundOn,
      colliders: !!colliderGroup?.visible,
      noseAxis: !!axisLine?.visible,
    };
  },
});

window.__opsMenu = opsMenu;
const NO_INPUT = location.search.includes('noinput');
window.addEventListener('keydown', (e) => {
  if (NO_INPUT || e.repeat) return;
  // 输入框内不拦截按键（星图搜索）
  const tag = e.target?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') return;
  shipAudio.resume();                 // 浏览器自动播放策略：首次按键后才允许出声
  const k = e.key.toLowerCase();
  // 按键音效只在数字键上播放（其余快捷键不出声）
  if (k.length === 1 && k >= '0' && k <= '9') playOpsKey();
  // 数字键多级菜单优先（数字进入 / 0 返回 / 录入退格 / Z 确认 / Esc 取消）
  if (opsMenu.handleKey(k)) return;
  // 手动姿态/推力输入 = 取消拦截自动驾驶（交给玩家）；高速模式下 O/L 是档位键
  const rcsKey = k === 'arrowup' || k === 'arrowdown' || k === 'arrowleft' || k === 'arrowright'
    || k === '[' || k === ']';
  const thrustManual = rcsKey || ((k === 'o' || k === 'l') && env.impulseMode !== 'high');
  const manualKey = 'wsadkp'.includes(k) || thrustManual;
  if (manualKey) {
    // 自动对接中按飞行键 = 中止对接；已停靠时锁住飞行键
    if (docking.isApproaching) {
      docking.cancelApproach();
      opsMenu.render();
    } else if (docking.isDocked) {
      flashBanner('已停靠 · 菜单 5 → 1 解除对接');
      return;
    }
  }
  if (manualKey && autopilot.mode.startsWith('intercept')) {
    autopilot.cancel();
    refreshSmFocusUi();
  }
  // 手动推力 = 脱离自动驾驶轨道转移 / 圆轨道保持
  if (thrustManual && autopilot.mode === 'orbit-transfer') {
    autopilot.abort();
    opsMenu.render();
  }
  if (thrustManual && env.orbitHold) {
    env.stopOrbitHold();
    opsMenu.render();
  }
  if (k === 'z') {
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
    combat?.firePhaser();
  }
  else if (k === 'm') toggleVelSync();
  else if (k === '`' || k === '·') {
    combat?.clearLock(true);
  }
  else if (k === 'o') {
    if (env.impulseMode === 'high') stepImpulse(+1);
    else setRcsGear(rcsGear + 1);
  }
  else if (k === 'l') {
    if (env.impulseMode === 'high') stepImpulse(-1);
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
  else if (k === '/' || e.code === 'Slash') rig.reset();
  else if (k === 'n') {
    const on = combat?.toggleTargeting();
    flashBanner(`锁定标识 · ${on ? '开' : '关'}`);
  }
  else if (k === 'g' && axisLine) axisLine.visible = !axisLine.visible;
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
  if (k === 'e') combat?.onTorpedoUp();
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
  combat?.onTorpedoUp();
});

// 左键拖动 = 环绕相机（不影响飞船）；滚轮 = 调距
// 星图 / HUD 面板上的鼠标操作不传给 3D 相机（拖动星图时飞船视角保持不动）
const isUiEvent = (e) => !!(e.target && e.target.closest && e.target.closest('#starmap, #ops-menu, #ops-col, #start-screen'));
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
const camFollowQ = new Quaternion();    // 延迟跟随模式下的相机姿态
let camFollowInit = false;
let camFovDeg = CONFIG.camera.fovDeg;
let camGroundT = 1;                 // 贴地时相机沿视线段的可用比例（平滑，避免来回闪）
const guardP = new Vector3();
const _camShipPos = new Vector3();
const _camTmp = new Vector3();

function placeCamera(dt = 0) {
  const shipPos = _camShipPos.set(env.p[0], env.p[1], env.p[2]);
  // 刚性追尾：相机位置/朝向由飞船四元数直接驱动，滚转、俯仰、翻转都会连续跟随。
  // 延迟跟随：相机姿态用四元数 slerp 慢慢追飞船，转弯时能看到飞船在画面里先转过去。
  const shipQ = controller.quaternion;
  if (!camFollowInit) { camFollowQ.copy(shipQ); camFollowInit = true; }
  if (cameraMode === 'lag' && dt > 0) {
    const tau = Math.max(0.05, CONFIG.camera.followLagTau_s ?? 0.5);
    camFollowQ.slerp(shipQ, 1 - Math.exp(-dt / tau));
  } else {
    camFollowQ.copy(shipQ);
  }
  const camQ = camFollowQ;
  // 贴地保护用最近天体（不写死地球，否则在别的星球会钻地）
  const nb = env.nearestBody();
  const bc = nb.body.center;

  const build = () => {
    const local = rig.getLocalFrame();
    camWorld.copy(shipPos).add(_camTmp.copy(local.dir).applyQuaternion(camQ).multiplyScalar(rig.distance));
    camUpW.copy(local.up).applyQuaternion(camQ).normalize();
  };
  build();

  // 贴地保护按“相机所在方向”的实际地形高度算（写死船下地形会让相机钻山）
  const MARGIN = 5;
  const groundRAt = (x, y, z) => {
    const dx = x - bc[0], dy = y - bc[1], dz = z - bc[2];
    const r = Math.hypot(dx, dy, dz) || 1;
    return nb.body.R + terrainHeight(dx / r, dy / r, dz / r, nb.body.profile, nb.body.R) + MARGIN;
  };
  // 贴地保护：沿"船 → 期望机位"的视线段找最远不穿地的位置（二分）。
  // 位置随几何连续变化，不再做"抬高俯仰 + 径向硬抬"那种每帧跳变；
  // 相机只会稳定地停在贴地位置，不会反复前后缩放/闪。
  const groundBelow = (x, y, z) => {
    const dx = x - bc[0], dy = y - bc[1], dz = z - bc[2];
    return Math.hypot(dx, dy, dz) < groundRAt(x, y, z);
  };
  const segX = camWorld.x - shipPos.x;
  const segY = camWorld.y - shipPos.y;
  const segZ = camWorld.z - shipPos.z;
  let tTarget = 1;
  if (groundBelow(camWorld.x, camWorld.y, camWorld.z)) {
    let lo = 0.04, hi = 1;
    for (let i = 0; i < 14; i++) {
      const mid = (lo + hi) * 0.5;
      guardP.set(shipPos.x + segX * mid, shipPos.y + segY * mid, shipPos.z + segZ * mid);
      if (groundBelow(guardP.x, guardP.y, guardP.z)) hi = mid; else lo = mid;
    }
    tTarget = lo;
  }
  // 收紧立即生效（几何连续，不会跳）；放松缓慢过渡（离开地面时不弹）
  if (tTarget < camGroundT) camGroundT = tTarget;
  else if (dt > 0) camGroundT += (tTarget - camGroundT) * Math.min(1, dt * 2.2);
  else camGroundT = tTarget;
  if (tTarget >= 1 && camGroundT > 0.999) camGroundT = 1;
  if (camGroundT !== 1) {
    camWorld.set(shipPos.x + segX * camGroundT, shipPos.y + segY * camGroundT, shipPos.z + segZ * camGroundT);
  }
  // 兜底：船贴地时视线段本身可能略低于地表，沿径向最小抬起（连续，不会闪）
  {
    const crx = camWorld.x - bc[0], cry = camWorld.y - bc[1], crz = camWorld.z - bc[2];
    const crl = Math.hypot(crx, cry, crz) || 1;
    const need = groundRAt(camWorld.x, camWorld.y, camWorld.z);
    if (crl < need) {
      const k = need / crl;
      camWorld.set(bc[0] + crx * k, bc[1] + cry * k, bc[2] + crz * k);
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

/** 视角模式：rigid = 旧/默认刚性跟随；lag = 相机姿态延迟跟随 */
function setCameraMode(mode) {
  cameraMode = mode === 'lag' ? 'lag' : 'rigid';
  try { localStorage.setItem('cameraMode', cameraMode); } catch { /* 忽略存储失败 */ }
  camFollowQ.copy(controller.quaternion);
  camFollowInit = true;
  flashBanner(cameraMode === 'lag' ? '视角模式 · 柔性跟随' : '视角模式 · 刚性跟随');
  opsMenu?.render();
}
function toggleCameraMode() {
  setCameraMode(cameraMode === 'lag' ? 'rigid' : 'lag');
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
// 文本没变就不写 DOM，避免每帧触发样式/布局计算
function setText(node, text) {
  if (node._t === text) return;
  node._t = text;
  node.textContent = text;
}
function updateHud() {
  const rcsOn = env.rcsInput && env.rcsInput[0] !== 0;
  setText(el.throttle, rcsOn
    ? 'RCS 平移'
    : velHold
      ? `随动 · ${velHold.name}`
      : (env.impulseMode === 'high'
      ? (env.impulseActive ? `脉冲 ${env.impulseLevel}` : '高速待机')
      : (rcsGear > 0 ? `脉冲 前进 ${rcsGear}` : (rcsGear < 0 ? `脉冲 后退 ${-rcsGear}` : '脉冲 0 · 保持'))));
  setText(el.speed, fmtSpeed(env.speed));
  setText(el.vspeed, `${env.lastVerticalSpeed >= 0 ? '+' : ''}${env.lastVerticalSpeed.toFixed(1)} m/s`);
  setText(el.alt, fmtAlt(env.altitude));
  if (el.warp) {
    const decel = env.warpActive && env.warpSpeedLimit < warpSpeed(env.warpFactor);
    setText(el.warp, env.warpActive ? `WARP ${env.warpFactor}${decel ? ' · 减速' : ''}` : '关闭');
  }
  if (hudTick++ % 15 === 0) {
    opsMenu?.render();
    refreshSmFocusUi();
    if (!smPanel.classList.contains('hidden')) {
      drawStarMap();
      updateStarStatus();
    }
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
  const pAcc = perfMark();
  const raw = Math.min((now - last) / 1000, 0.1);
  last = now;
  acc += raw;

  const pitchDir = (keys.pitchDown ? +1 : 0) + (keys.pitchUp ? -1 : 0);
  const rollDir = (keys.rollLeft ? +1 : 0) + (keys.rollRight ? -1 : 0);
  const yawDir = (keys.yawLeft ? +1 : 0) + (keys.yawRight ? -1 : 0);

  // 导航/自动驾驶在物理步进之前设定本帧的曲速限速与转向（避免首帧全速冲过头）
  updateNav(raw);
  docking.updateApproach(raw);
  autopilot.update(raw);

  // 常规低速推进 = O/L 脉冲档位；RCS 平移 = ↑↓ / ←→ / [ ]
  env.thrustInput = 0;
  env.rcsInput = [
    keys.rcsRight ? 1 : (keys.rcsLeft ? -1 : 0),
    keys.rcsUp ? 1 : (keys.rcsDown ? -1 : 0),
    keys.rcsFwd ? 1 : (keys.rcsBack ? -1 : 0),
  ];
  const gearAllowed = env.impulseMode !== 'high' && !env.warpActive && !warpPending
    && !env.impulseActive && !env.impulseBraking && !env.orbitHold
    && autopilot.mode === 'none' && !docking.isApproaching && !docking.isDocked;
  env.rcsGear = gearAllowed ? rcsGear : null;
  updateVelHold();
  updateVelSync();

  let steps = 0;
  while (acc >= DT && steps < 8) {
    env.advance(DT, timeAccel, { pitchDir, rollDir, yawDir, rcs: env.rcsInput });
    acc -= DT;
    steps++;
  }
  perfAccum(pAcc, 'physics');

  // AI 世界位姿 → 停靠跟随（玩家）→ 停靠链（AI）→ 相机
  updateAiPoses(env.time);
  docking.syncDocked();
  resolveDockedPoses();
  placeCamera(raw);
  // 曲速启动镜头导演：蓄力/拉长/飞走段把相机钉在原地（不追尾）
  warpFx.holdCamera(camWorld, camera);
  shipRoot.position.set(env.p[0] - camWorld.x, env.p[1] - camWorld.y, env.p[2] - camWorld.z);
  shipRoot.quaternion.copy(controller.quaternion);
  // AI 舰（相机相对渲染）
  updateAiShips(camWorld);
  perfAccum(pAcc, 'aiCam');
  // 武器/锁定/护盾（依赖本帧更新后的舰体与 AI 位置）
  combat?.update(raw);
  for (const p of planets.values()) p.update(camWorld, [camForward.x, camForward.y, camForward.z]);
  updatePlanetStreaming(camWorld);
  solarView.update(camWorld, env.time, env.up, env.altitude);
  updateStarVisibility();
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
  window.__adaptQuality?.(raw);
  updateHud(fps);
  perfAccum(pAcc, 'fxHud');
  renderer.render(scene, camera);
  if (fxLayer && fxLayer.hasActiveContent()) fxLayer.render();
  perfAccum(pAcc, 'render');
  perfFinish(pAcc);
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
  env.applyColliders(selected.colliders);
  env.initParked();
  // 进入游戏默认推进：常规（低速）脉冲，O/L 正/反推力；不是高速档
  env.setImpulseMode('normal');
  env.setImpulse(false, 0);
  controller.setThrottleLevel(2);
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
  playerGroup = group;
  // 同级舰共享模型；其它 AI 舰按各自 class 文件夹加载（或克隆玩家模型）
  // 场景只放 index.json 里显式配置的舰；未配置的类只在开始列表里可选，不自动刷进场景
  const others = defs.filter((d) => d.id !== selected.id && d.sceneDefault !== false);
  await buildAiShips(others, group);

  fxLayer.addHullProxy(group);
  combat = new CombatSystem({
    scene, camera, shipRoot,
    fx: fxLayer,
    hullWidth_m: metrics.hullWidth_m,
    def: selected,
    getCamWorld: () => camWorld,
    getShipQuat: () => controller.quaternion,
    getShipVel: () => env.v,
    aiShips,
    audio: shipAudio,
    onBanner: (msg) => flashBanner(msg),
    canFire: () => !env.warpActive && !warpPending,
    onTargetDestroyed: (t) => {
      if (autopilot.ic?.target === t || autopilot.mv?.target === t) autopilot.cancel();
      if (docking.menuTargetId && docking.menuTargetId === t.id) docking.cancelApproach();
    },
  });
  window.__combat = combat;
  window.__fxLayer = fxLayer;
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
    fleet: others.map((d) => `${d.id}:${d.classId}`),
  }));

  window.__flight = {
    controller, env, planet, rig, CONFIG, keys, camera, scene, renderer, aiShips,
    autopilot, combat, playerDef, shipRoot, docking, setTimeScale,
    setRcsGear,
    getRcsGear: () => rcsGear,
    getVelHold: () => velHold,
    getVelSync: () => velSync,
    toggleVelSync,
    toggleCameraMode,
    getCameraMode: () => cameraMode,
  };
  window.__warpToggle = toggleWarp;      // 调试/巡检入口（--warpdemo）
  window.__warpState = () => ({ state: warpFx.state, fov: camera.fov, far: camera.far, scaleZ: +shipRoot.scale.z.toFixed(3) });
}

boot().catch((e) => {
  console.error('BOOT_FAIL', e?.stack || e?.message || e);
  const b = document.getElementById('hud-msg');
  if (b) { b.style.display = 'block'; b.textContent = 'BOOT FAILED: ' + (e?.message || e); }
});
