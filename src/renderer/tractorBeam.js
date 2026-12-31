// 牵引光束（F 键）：玩家开启后持续牵引当前锁定目标（或 N 手动瞄准指到的舰）。
// 视觉：从舰体发射点射向目标、向远端逐渐变宽的锥形光束，内部多层半透明纵向条带层层叠叠；
// 行为：左侧出现 LCARS 长条滑动按钮（默认中位 = 速度同步；右拉 = 把目标拉向本舰；左拉 = 向外推），
//       全程用有限加速度的平滑速度伺服驱动目标舰，不做硬锁定/瞬移。
import * as THREE from 'three/webgpu';
import {
  uniform, uv, vec3, float, sin, abs, dot, mix, pow, clamp, smoothstep,
  positionView, normalView,
} from 'three/tsl';
import { DEFAULT_TRACTOR_COLOR } from '../shared/ship/shipConfig.js';
import { L } from '../shared/i18n.js';
import { nearestTractorSurfacePoint } from './ship/hullSurfacePoints.js';

const _axisZ = new THREE.Vector3(0, 0, 1);
const _dir = new THREE.Vector3();
const _start = new THREE.Vector3();
const _end = new THREE.Vector3();

function makeBeamGeometry(seg = 64, rings = 18) {
  const pos = [];
  const uvs = [];
  const idx = [];
  for (let j = 0; j <= rings; j++) {
    const z = j / rings;
    const r = 0.045 + 0.955 * Math.pow(z, 0.92);
    for (let i = 0; i <= seg; i++) {
      const a = (i / seg) * Math.PI * 2;
      pos.push(Math.cos(a) * r, Math.sin(a) * r, z);
      uvs.push(i / seg, z);
    }
  }
  const row = seg + 1;
  for (let j = 0; j < rings; j++) {
    for (let i = 0; i < seg; i++) {
      const a = j * row + i;
      const b = a + 1;
      const c = a + row;
      const d = c + 1;
      idx.push(a, c, b, b, c, d);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

function makeBeamMaterial({ phase = 0, freq = 6, core = 0.12, gain = 0.35, flow = 1 }) {
  const uTime = uniform(0);
  const uColor = uniform(new THREE.Color(DEFAULT_TRACTOR_COLOR));
  const uAlpha = uniform(0);
  const uPhase = uniform(phase);
  const uFreq = uniform(freq);
  const uCore = uniform(core);
  const uGain = uniform(gain);
  const uFlow = uniform(flow);
  const mat = new THREE.MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    toneMapped: false,
  });
  const U = uv();
  const ang = U.x.mul(Math.PI * 2);
  const along = U.y;
  // 沿周向的几组不同频率条带叠加：从侧面看就是一条条纵向亮纹，层与层之间相位错开
  const b1 = sin(ang.mul(uFreq).add(uPhase).add(along.mul(2.4))).mul(0.5).add(0.5);
  const b2 = sin(ang.mul(uFreq.mul(2.17)).sub(uPhase.mul(1.6)).add(along.mul(5.2))).mul(0.5).add(0.5);
  const b3 = sin(ang.mul(uFreq.mul(3.7)).add(uPhase.mul(2.1)).sub(along.mul(7.8))).mul(0.5).add(0.5);
  const strands = b1.mul(0.50).add(b2.mul(0.32)).add(b3.mul(0.18));
  const lines = pow(clamp(strands, 0, 1), 1.65);
  const pulse = sin(along.mul(30.0).sub(uTime.mul(4.2)).add(ang.mul(1.4))).mul(0.5).add(0.5);
  const facing = abs(dot(normalView.normalize(), positionView.normalize().negate()));
  const softEdge = pow(clamp(facing, 0, 1), 1.35);
  const rootSoft = smoothstep(0.0, 0.035, along);
  const tipSoft = float(1).sub(smoothstep(0.9, 1.0, along).mul(0.55));
  const base = float(0.20).add(lines.mul(0.80));
  const flicker = float(0.86).add(pulse.mul(0.14).mul(uFlow));
  const a = uAlpha.mul(softEdge).mul(rootSoft).mul(tipSoft).mul(base).mul(flicker).mul(uGain);
  const hot = smoothstep(0.55, 1.0, lines).mul(uCore);
  const col = mix(uColor, vec3(0.82, 0.94, 1.0), clamp(hot, 0, 1));
  // colorNode 必须是 vec3；加色混合下预乘亮度即可得到透明渐隐（默认不透明度 1）
  mat.colorNode = col.mul(a);
  mat.userData = { uTime, uColor, uAlpha, uPhase, uFreq, uCore, uGain, uFlow };
  return mat;
}

export class TractorBeamSystem {
  constructor({
    scene, audio, getPlayerDef, getCombat, getShipRoot, getController, getEnv,
    getCamRender, onBanner, getPlayerAlive,
  }) {
    this.scene = scene;
    this.audio = audio;
    this.getPlayerDef = getPlayerDef;
    this.getCombat = getCombat;
    this.getShipRoot = getShipRoot;
    this.getController = getController;
    this.getEnv = getEnv;
    this.getCamRender = getCamRender;
    this.onBanner = onBanner || (() => {});
    this.getPlayerAlive = getPlayerAlive || (() => true);

    this.active = false;
    this.target = null;
    this.targetName = '';
    this.u = 0;             // -1 推斥 … 0 速度同步 … +1 牵引
    this.time = 0;
    this.alpha = 0;         // 视觉淡入淡出
    this.emitterColor = new THREE.Color(DEFAULT_TRACTOR_COLOR);
    this.visualActive = false;
    this._lastStart = [0, 0, 0];
    this._lastEnd = [0, 0, 0];
    this._lastEndR = 4;
    // 高速脉冲（最高 400 km/s，加速度可达数百万 m/s²）下仍要跟住：
    // 用玩家速度变化做前馈 + 一阶速度伺服（约 0.17 s 时间常数，1 秒内基本追平）
    this._prevPv = null;
    this._playerAcc = [0, 0, 0];
    // 松开牵引后的短暂平滑制动：目标留在松开处，约 1 秒内把当前速度平滑收住，
    // 期间继续由牵引系统接管，避免 AI/编队/固定位姿立刻把它拉回原位。
    this.releases = [];

    this._initUi();
    this._initFx();
  }

  _initUi() {
    this.ui = {
      panel: document.getElementById('tractor-panel'),
      slider: document.getElementById('tractor-slider'),
      value: document.getElementById('tractor-value'),
      mode: document.getElementById('tractor-mode'),
    };
    if (this.ui.slider) {
      this.ui.slider.value = '0';
      this.ui.slider.addEventListener('input', () => {
        this.setSlider(Number(this.ui.slider.value) / 100);
      });
      this.ui.slider.addEventListener('dblclick', () => {
        this.ui.slider.value = '0';
        this.setSlider(0);
      });
    }
    this._syncUi();
  }

  _syncUi() {
    const { panel, slider, value, mode } = this.ui;
    if (panel) panel.hidden = !this.active;
    if (slider && Math.abs(Number(slider.value) / 100 - this.u) > 1e-4) {
      slider.value = String(Math.round(this.u * 100));
    }
    const pct = Math.round(Math.abs(this.u) * 100);
    if (mode) mode.textContent = this.u > 0.005 ? L('牵引', 'PULL') : (this.u < -0.005 ? L('推斥', 'PUSH') : L('速度同步', 'VEL SYNC'));
    if (value) value.textContent = pct <= 0 ? L('同步', 'SYNC') : `${this.u > 0 ? '+' : '-'}${pct}%`;
  }

  _initFx() {
    this.coneGroup = new THREE.Group();
    this.coneGroup.visible = false;
    this.scene.add(this.coneGroup);
    this.coneGeo = makeBeamGeometry();
    this.layers = [
      { scale: 1.0,  phase: 0.0, freq: 4.5, core: 0.04, gain: 0.26, flow: 0.7 },
      { scale: 0.70, phase: 1.9, freq: 7.0, core: 0.18, gain: 0.30, flow: 0.9 },
      { scale: 0.40, phase: 3.3, freq: 10.5, core: 0.50, gain: 0.36, flow: 1.0 },
    ].map((cfg) => {
      const mat = makeBeamMaterial(cfg);
      const mesh = new THREE.Mesh(this.coneGeo, mat);
      mesh.scale.set(cfg.scale, cfg.scale, 1);
      mesh.frustumCulled = false;
      mesh.renderOrder = 12;
      this.coneGroup.add(mesh);
      return { mesh, mat, cfg };
    });

  }

  resolveTarget() {
    const c = this.getCombat();
    if (!c) return null;
    if (c.manualAim) return c.manualAimShip ?? null;   // N 手动瞄准：光标指到的舰
    return c.lock ?? null;                             // 普通锁定目标
  }

  _targetDisplayName(s) {
    return s?.short ?? s?.name ?? s?.def?.shortName ?? s?.def?.name ?? s?.id ?? 'TARGET';
  }

  toggle() {
    if (this.active) {
      this.stop(false, L('牵引光束已关闭', 'Tractor beam off'));
      return true;
    }
    const t = this.resolveTarget();
    if (!t) {
      this.onBanner(L('未锁定目标（或手动瞄准目标），无法开启牵引光束', 'No locked target (or manual-aim target) — cannot engage tractor beam'));
      return false;
    }
    return this.start(t);
  }

  start(target) {
    if (!target || target.dead || !target.group) {
      this.onBanner(L('未锁定目标（或手动瞄准目标），无法开启牵引光束', 'No locked target (or manual-aim target) — cannot engage tractor beam'));
      return false;
    }
    if (target.def?.kind === 'station') {
      this.onBanner(L('空间站无法牵引', 'Stations cannot be tractored'));
      return false;
    }
    if (target.dockedTo) {
      this.onBanner(L('目标已对接，无法牵引', 'Target is docked — cannot tractor'));
      return false;
    }
    const env = this.getEnv();
    if (!target.center) target.center = env.relBase.center.slice();
    if (!target.relBody) {
      target.relBody = [
        target.pos[0] - target.center[0],
        target.pos[1] - target.center[1],
        target.pos[2] - target.center[2],
      ];
    }
    if (!Array.isArray(target.vel)) target.vel = [0, 0, 0];
    // 接管：暂停它的 AI/编队/轨道更新，由本系统平滑驱动
    this._cancelReleaseFor(target);
    target._tractorParked = false;
    target.static = false;
    target._tractorReleasing = false;
    target._tractorHeld = true;
    target.snapshotFree = true;      // 松开后停在当前拖到的位置，不被旧轨道/部署点瞬间拉回
    target.renderRel = null;
    target.renderCamRel = null;
    target.renderRelBody = null;
    target.renderQuat = null;
    target.aiVel = [0, 0, 0];

    this.target = target;
    this.targetName = this._targetDisplayName(target);
    this.active = true;
    this.u = 0;
    this.visualActive = true;
    this._prevPv = null;
    this._playerAcc[0] = 0; this._playerAcc[1] = 0; this._playerAcc[2] = 0;
    const def = this.getPlayerDef();
    const col = def?.tractor?.color || DEFAULT_TRACTOR_COLOR;
    this.emitterColor.set(col);
    // 开启瞬间光束从 0 淡入
    if (this.alpha <= 0.001) this.alpha = 0.001;
    this._syncUi();
    this.audio?.startTractorLoop?.(def);
    this.onBanner(L(`牵引光束已开启 · ${this.targetName} · 滑块居中 = 速度同步，右拉牵引，左拉推斥`,
      `Tractor beam engaged · ${this.targetName} · slider center = velocity sync, right pulls, left pushes`));
    return true;
  }

  stop(silent = false, msg = '') {
    if (!this.active) return;
    const t = this.target;
    if (t) {
      t.snapshotFree = true;
      if (t.dead || !t.group) {
        t._tractorHeld = false;
        t._tractorReleasing = false;
      } else {
        this._beginRelease(t);
      }
    }
    this.active = false;
    this.visualActive = false;
    this.audio?.stopTractorLoop?.(0.25);
    this._syncUi();
    if (!silent) this.onBanner(msg || L('牵引光束已关闭', 'Tractor beam off'));
  }

  _cancelReleaseFor(target) {
    for (let i = this.releases.length - 1; i >= 0; i--) {
      const r = this.releases[i];
      if (r.target !== target) continue;
      r.target._tractorReleasing = false;
      r.target._tractorHeld = false;
      this.releases.splice(i, 1);
    }
  }

  _beginRelease(t) {
    this._cancelReleaseFor(t);
    const rb = t.relBody || [0, 0, 0];
    const vel = Array.isArray(t.vel) ? t.vel : [0, 0, 0];
    const lenT = Math.max(20, Number(t.def?.length_m) || 120);
    t._tractorHeld = true;
    t._tractorReleasing = true;
    t._tractorParked = false;
    t.snapshotFree = true;
    this.releases.push({
      target: t,
      t: 0,
      dur: 1.0,
      v0: [
        Number.isFinite(vel[0]) ? vel[0] : 0,
        Number.isFinite(vel[1]) ? vel[1] : 0,
        Number.isFinite(vel[2]) ? vel[2] : 0,
      ],
      anchor: [rb[0], rb[1], rb[2]],
      maxDrift: Math.max(60, lenT * 0.75),
    });
  }

  _finishRelease(r, index) {
    const t = r.target;
    if (this.releases[index] === r) this.releases.splice(index, 1);
    if (!t) return;
    t._tractorHeld = false;
    t._tractorReleasing = false;
    if (t.dead) return;
    const rb = t.relBody || (t.relBody = [0, 0, 0]);
    if (t.center) {
      if (!t.pos) t.pos = [0, 0, 0];
      t.pos[0] = t.center[0] + rb[0];
      t.pos[1] = t.center[1] + rb[1];
      t.pos[2] = t.center[2] + rb[2];
    } else if (!t.pos) {
      t.pos = [0, 0, 0];
    }
    const cur = t.vel || (t.vel = [0, 0, 0]);
    cur[0] = 0; cur[1] = 0; cur[2] = 0;
    t.aiVel = [0, 0, 0];
    if (t.fleetVel) t.fleetVel = [0, 0, 0];
    // 就地在松开位置“停靠”：转成固定位姿并标记 parked，AI/编队/轨道/巡逻都不再把它拉回原位。
    t._tractorParked = true;
    t.snapshotFree = true;
    t.static = true;
    t.staticRel = [rb[0], rb[1], rb[2]];
    t.staticPos = t.pos.slice();
    t.staticQuat = t.quat ? t.quat.clone() : t.staticQuat;
    t.engaged = false;
    t.fleetCtl = false;
    t.renderRel = null;
    t.renderCamRel = null;
    t.renderRelBody = null;
    t.renderQuat = null;
  }

  _updateReleases(dt) {
    if (!this.releases.length || !(dt > 0)) return;
    for (let i = this.releases.length - 1; i >= 0; i--) {
      const r = this.releases[i];
      const t = r.target;
      if (!t || t.dead || !t.group) {
        this._finishRelease(r, i);
        continue;
      }
      const prevT = r.t;
      r.t = Math.min(r.dur, r.t + dt);
      const k0 = Math.min(1, Math.max(0, 1 - prevT / r.dur));
      const k1 = Math.min(1, Math.max(0, 1 - r.t / r.dur));
      // 速度按 (1-t/T)^2 平滑收零：松开瞬间不打滑、约 1 秒内停住；滑行距离 = v0*T/3
      const avg = (k0 * k0 + k1 * k1) * 0.5;
      const rb = t.relBody || (t.relBody = [0, 0, 0]);
      let nx = rb[0] + r.v0[0] * avg * dt;
      let ny = rb[1] + r.v0[1] * avg * dt;
      let nz = rb[2] + r.v0[2] * avg * dt;
      // 高速脉冲下松开不允许滑出几十万公里：相对松开点的位移封顶，立刻收住
      const dx = nx - r.anchor[0], dy = ny - r.anchor[1], dz = nz - r.anchor[2];
      const drift = Math.hypot(dx, dy, dz);
      if (drift > r.maxDrift) {
        const s = r.maxDrift / drift;
        rb[0] = r.anchor[0] + dx * s;
        rb[1] = r.anchor[1] + dy * s;
        rb[2] = r.anchor[2] + dz * s;
        this._finishRelease(r, i);
        continue;
      }
      rb[0] = nx; rb[1] = ny; rb[2] = nz;
      if (t.center) {
        if (!t.pos) t.pos = [0, 0, 0];
        t.pos[0] = t.center[0] + rb[0];
        t.pos[1] = t.center[1] + rb[1];
        t.pos[2] = t.center[2] + rb[2];
      }
      const cur = t.vel || (t.vel = [0, 0, 0]);
      cur[0] = r.v0[0] * k1 * k1;
      cur[1] = r.v0[1] * k1 * k1;
      cur[2] = r.v0[2] * k1 * k1;
      t.aiVel = [0, 0, 0];
      t.renderRel = null;
      t.renderCamRel = null;
      t.renderRelBody = null;
      t.renderQuat = null;
      if (r.t >= r.dur) this._finishRelease(r, i);
    }
  }

  setSlider(u) {
    const v = Math.max(-1, Math.min(1, Number(u) || 0));
    this.u = Math.abs(v) < 0.005 ? 0 : v;
    this._syncUi();
  }

  /** 物理：每帧在 AI 位置写入前调用（simDt 为真实推进的物理时间） */
  updatePhysics(dt) {
    this._updateReleases(dt);
    if (!this.active) return;
    const t = this.target;
    const env = this.getEnv();
    if (!t || t.dead || t._tractorHeld !== true || !t.group) {
      this.stop(true);
      this.onBanner(L('牵引目标已损毁，牵引光束关闭', 'Tractor target destroyed — beam off'));
      return;
    }
    if (!this.getPlayerAlive() || env.warpActive || env.warpPending) {
      this.stop(false, L('进入曲速/本舰失效，牵引光束已关闭', 'Warp / ship lost — tractor beam off'));
      return;
    }
    const cam = this.getCamRender();
    const camAx = cam?.ax ?? 0, camAy = cam?.ay ?? 0, camAz = cam?.az ?? 0;
    const camX = cam?.x ?? 0, camY = cam?.y ?? 0, camZ = cam?.z ?? 0;
    const shipRoot = this.getShipRoot();
    const c = t.center;
    const rb = t.relBody;
    // 相机相对小量（与 updateAiShips 的渲染位置同一坐标系）：避免 1e17 m 级绝对坐标量化抖动
    const tx = (c[0] - camAx) + rb[0] - camX;
    const ty = (c[1] - camAy) + rb[1] - camY;
    const tz = (c[2] - camAz) + rb[2] - camZ;
    const px = shipRoot.position.x;
    const py = shipRoot.position.y;
    const pz = shipRoot.position.z;
    let rx = tx - px, ry = ty - py, rz = tz - pz;
    let d = Math.hypot(rx, ry, rz);
    if (!Number.isFinite(d) || d < 1e-4) return;
    const dx = rx / d, dy = ry / d, dz = rz / d;

    const def = this.getPlayerDef();
    const lenT = Math.max(20, Number(t.def?.length_m) || 120);
    const lenP = Math.max(20, Number(def?.length_m) || 300);
    const vmax = Math.min(220, Math.max(28, lenT * 0.28));     // 滑块满档时的相对推/拉速度
    const u = this.u;

    // 速度同步基底 = 玩家速度；u>0 叠加朝玩家方向（-dir）；u<0 叠加远离玩家（+dir）
    const pv = env.v || [0, 0, 0];
    // 玩家加速度前馈：高速脉冲会以极高加速度改变速度，仅靠速度误差反馈会一直落后几万米/秒；
    // 前馈让目标按自己的平滑加速过程跟上玩家，误差项再把速度拉齐（不是瞬间锁速）。
    if (!this._prevPv) this._prevPv = [pv[0], pv[1], pv[2]];
    let ffx = 0, ffy = 0, ffz = 0;
    if (dt > 1e-5) {
      let rawAx = (pv[0] - this._prevPv[0]) / dt;
      let rawAy = (pv[1] - this._prevPv[1]) / dt;
      let rawAz = (pv[2] - this._prevPv[2]) / dt;
      const rawALen = Math.hypot(rawAx, rawAy, rawAz);
      const maxFF = 2.5e7;                       // 防异常跳变（曲速/传送）把目标甩飞
      if (rawALen > maxFF) {
        const s = maxFF / rawALen;
        rawAx *= s; rawAy *= s; rawAz *= s;
      }
      const alpha = 1 - Math.exp(-dt / 0.02);
      this._playerAcc[0] += (rawAx - this._playerAcc[0]) * alpha;
      this._playerAcc[1] += (rawAy - this._playerAcc[1]) * alpha;
      this._playerAcc[2] += (rawAz - this._playerAcc[2]) * alpha;
      this._prevPv[0] = pv[0]; this._prevPv[1] = pv[1]; this._prevPv[2] = pv[2];
      ffx = this._playerAcc[0]; ffy = this._playerAcc[1]; ffz = this._playerAcc[2];
    }
    let relX = 0, relY = 0, relZ = 0;
    if (Math.abs(u) > 1e-4) {
      let sp = u * vmax;
      if (u > 0) {
        // 靠近到两舰安全间距附近平滑解除径向拉力，并把被拉进安全区的目标轻轻推回，避免撞穿本舰
        const minD = (lenT + lenP) * 0.55;
        if (d < minD) {
          sp = -Math.min(vmax, (minD - d) * 1.4);
        } else if (d < minD * 1.45) {
          sp *= smooth01((d - minD) / (minD * 0.45));
        }
      }
      relX = -dx * sp; relY = -dy * sp; relZ = -dz * sp;
    }
    const desVx = pv[0] + relX, desVy = pv[1] + relY, desVz = pv[2] + relZ;
    const cur = t.vel;
    const cvx = Number.isFinite(cur[0]) ? cur[0] : 0;
    const cvy = Number.isFinite(cur[1]) ? cur[1] : 0;
    const cvz = Number.isFinite(cur[2]) ? cur[2] : 0;
    // 一阶速度伺服（前馈玩家加速度 + 速度误差反馈）：
    // 时间常数约 1/K≈0.15 s，99% 追平约 0.7 s，有可见的加速过渡但不是瞬间锁速。
    // 高速脉冲下不限制目标速度，只做平滑加速度；加速度上限只防数值异常，不卡正常追平。
    const K = 6.5;                                    // 1/s
    const errX = desVx - cvx, errY = desVy - cvy, errZ = desVz - cvz;
    let ax = ffx + errX * K;
    let ay = ffy + errY * K;
    let az = ffz + errZ * K;
    const aLen = Math.hypot(ax, ay, az);
    const aCap = Math.max(8e6, vmax * 4.0, Math.hypot(ffx, ffy, ffz) * 2.0, aLen * 1.5);
    if (aLen > aCap) {
      const s = aCap / aLen;
      ax *= s; ay *= s; az *= s;
    }
    const nvx = cvx + ax * dt, nvy = cvy + ay * dt, nvz = cvz + az * dt;
    cur[0] = nvx; cur[1] = nvy; cur[2] = nvz;
    // 梯形积分：高加速过程（高速脉冲）下位置不因一帧只取末速度而系统性落后
    rb[0] += (cvx + nvx) * 0.5 * dt;
    rb[1] += (cvy + nvy) * 0.5 * dt;
    rb[2] += (cvz + nvz) * 0.5 * dt;
    if (!t.pos) t.pos = [0, 0, 0];
    t.pos[0] = c[0] + rb[0];
    t.pos[1] = c[1] + rb[1];
    t.pos[2] = c[2] + rb[2];
    t.aiVel = [0, 0, 0];
    // 牵引期间强制用高精度 relBody 直接渲染，不让插值/旧状态盖回去
    t.renderRel = null;
    t.renderCamRel = null;
    t.renderRelBody = null;
    t.renderQuat = null;
  }

  /** 视觉：每帧在 shipRoot 与 AI 组位置都写好之后调用 */
  updateVisual(dt) {
    this.time += dt;
    if (this.visualActive) {
      this.alpha = Math.min(1, this.alpha + dt / 0.22);
    } else {
      this.alpha = Math.max(0, this.alpha - dt / 0.26);
    }
    const show = this.alpha > 0.002 && (this.active || this.target);
    if (!show) {
      this.coneGroup.visible = false;
      if (!this.active) this.target = null;
      return;
    }
    const def = this.getPlayerDef();
    const local = def?.tractor?.emitter ?? [0, 0, 30];
    const shipRoot = this.getShipRoot();
    const q = this.getController().quaternion;
    _start.set(local[0], local[1], local[2]).applyQuaternion(q).add(shipRoot.position);
    const t = this.target;
    if (t?.group) {
      const g = t.group;
      const targetR = Math.max(2, (Number(t.def?.length_m) || 120) * 0.25);
      // 终点落在目标舰体真实模型表面：用加载时预采样的 128 个舰体表面点，取离发射点最近的一点
      // （纯距离比较，不做每帧整船射线求交）
      nearestTractorSurfacePoint(g, _start, g.position, g.quaternion, _end);
      _dir.subVectors(_end, _start);
      const surfDist = _dir.length();
      if (surfDist > 1e-3) _dir.multiplyScalar(1 / surfDist);
      else _dir.copy(_axisZ);
      const endR = Math.min(surfDist * 0.06, Math.max(targetR * 0.85, surfDist * 0.022));
      // 预采样表面点是离散的，光束圆口正好停在表面时，边缘会露出一个平切的圆柱截面；
      // 沿光束方向再往舰体内部埋一小段，让末端被舰体深度遮挡住，看起来直接扎进模型表面。
      const lenT = Math.max(20, Number(t.def?.length_m) || 120);
      const bury = Math.max(endR * 0.85, lenT * 0.012, 0.5);
      _end.addScaledVector(_dir, bury);
      this._lastStart = [_start.x, _start.y, _start.z];
      this._lastEnd = [_end.x, _end.y, _end.z];
      this._lastEndR = Math.max(0.6, endR);
    } else {
      _start.fromArray(this._lastStart);
      _end.fromArray(this._lastEnd);
      _dir.subVectors(_end, _start);
      if (_dir.lengthSq() < 1e-8) _dir.copy(_axisZ); else _dir.normalize();
    }
    const dist = _start.distanceTo(_end);
    if (dist < 1e-3) {
      this.coneGroup.visible = false;
      return;
    }
    const endR = this._lastEndR * (0.94 + 0.06 * Math.sin(this.time * 8.5));
    this.coneGroup.position.copy(_start);
    this.coneGroup.quaternion.setFromUnitVectors(_axisZ, _dir);
    this.coneGroup.scale.set(endR, endR, dist);
    this.coneGroup.visible = true;
    for (const { mat } of this.layers) {
      const u = mat.userData;
      u.uTime.value = this.time;
      u.uAlpha.value = this.alpha;
      u.uColor.value.copy(this.emitterColor);
    }
  }
}

function smooth01(x) {
  const t = Math.max(0, Math.min(1, x));
  return t * t * (3 - 2 * t);
}
