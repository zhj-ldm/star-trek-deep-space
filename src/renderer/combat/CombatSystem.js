// 武器系统：锁定、相位环汇聚、相位光束、光子鱼雷弹夹、护盾反馈、HUD
import { Vector3, Quaternion, Matrix4 } from 'three';
import { PhaserBeam } from './phaserBeam.js';
import { TorpedoPool } from './photonTorpedo.js';
import { ShieldEffect, PhaserBalls, WarpFlash } from './effects.js';
import { PulseBolts } from './pulseBolts.js';
import {
  createPhaserRing, targetAngleOnRing, ringRadiusAt, halfSpreadAngle, slideAngle,
} from './phaserRing.js';
import {
  buildHullSurface, ringBoundsInFrame, ringHullPoint,
} from '../ship/hullSurface.js';
import { resolveShipAudioUrl } from '../../shared/ship/shipConfig.js';

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

const _q = new Quaternion();
const _c = new Vector3();
const _local = new Vector3();
const _mat = new Matrix4();
const _origin = new Vector3();

export class CombatSystem {
  constructor(opts) {
    this.scene = opts.scene;
    this.fx = opts.fx;                             // 特效叠加层（光束/鱼雷/汇聚球都在这里）
    this.camera = opts.camera;
    this.shipRoot = opts.shipRoot;
    this.def = opts.def;
    this.hullWidth_m = opts.hullWidth_m ?? this.def.length_m * 0.7;
    this.getCamWorld = opts.getCamWorld;           // 相机世界坐标（f64）
    this.getShipQuat = opts.getShipQuat;           // 玩家姿态
    this.aiShips = opts.aiShips || [];
    this.audio = opts.audio;
    this.onBanner = opts.onBanner || (() => {});
    this.canFire = opts.canFire || (() => true);

    this.lock = null;                              // 已锁定目标
    this.hover = null;                             // 鼠标悬停目标
    this.targetingEnabled = true;                  // Q：悬停/锁定标识总开关
    this.mouse = { x: -1e9, y: -1e9 };
    this.time = 0;

    // 发射环：完整连续的环面网格，运行时隐藏，只提供设计位置（水平范围）
    // 真正开火用的上环 / 下环由舰体表面高度场自动投射得到
    const hullMeshes = [];
    this.shipRoot.traverse((o) => {
      if (!o.isMesh) return;
      for (let p = o; p && p !== this.shipRoot; p = p.parent) {
        if (p.name === 'colliderDebug') return;   // 碰撞代理不是舰体
      }
      hullMeshes.push(o);
    });
    const ring = createPhaserRing(this.def.phaser.ring);
    this.ring = ring.mesh;
    this.ringRadii = ring.radii;
    this.shipRoot.add(this.ring);
    this.ring.updateMatrix();
    this.hullSurface = hullMeshes.length
      ? buildHullSurface(hullMeshes, {
        frame: this.shipRoot,
        bounds: ringBoundsInFrame(this.ring.matrix),
        cell_m: 1,
      })
      : null;
    // 球心就落在舰体表面：球一半嵌进舰体，一半露在外面
    this.chargeSide = 'upper';
    this.activeSide = 'upper';
    this.beamOrigin = new Vector3();
    this.halfSpread = halfSpreadAngle(this.hullWidth_m, Math.max(...ring.radii));

    this.beam = new PhaserBeam({ width: 8, duration: 1.15 });
    this.beam.setColor(this.def.phaser.color);
    this.fx.scene.add(this.beam);
    this.torpedoes = new TorpedoPool(10, Math.max(20, this.def.length_m / 6), this.def.torpedo.color);
    this.fx.scene.add(this.torpedoes);
    // 两颗汇聚球：直径 = 舰长 × 1.5%
    this.balls = new PhaserBalls({
      diameter: this.def.length_m * 0.015,
      color: this.def.phaser.color,
    });
    this.fx.scene.add(this.balls);
    // 脉冲炮光弹（成对平行、不追踪）
    this.pulseBolts = new PulseBolts({
      count: 24,
      color: this.def.pulse.color,
      size_m: this.def.pulse.size_m,
    });
    this.fx.scene.add(this.pulseBolts);
    // 非圆环发射（发射点/阵列）：有点位时不再用环
    this.phaserEmitters = this.def.phaser.emitters ?? [];
    this.emitterMode = this.def.phaser.emitter_mode === 'points' && this.phaserEmitters.length > 0;
    this.emitterPick = 0;
    // 曲速启动闪光：位置由 ship.json 里手工标的引擎点给出
    this.warpFlash = new WarpFlash(this.def.warp.nacelles);
    this.fx.scene.add(this.warpFlash);

    // 相位炮状态机：idle → charging → firing → cooldown
    this.phase = 'idle';
    this.phaseT = 0;
    this.chargeDuration = 1.5;
    this.beamDuration = 0;
    this.fireAngle = 0;
    this.fireTarget = new Vector3();
    this.chargeStart = [0, 0];
    this.beamPulseT = 0;
    this._audioStopped = false;

    // 脉冲炮：N 触发一轮点射；能量低于 10 不能起手，每发扣能量
    this.pulseState = 'idle';      // idle | burst | cooldown
    this.pulseT = 0;
    this.pulseNext = 0;
    this.pulseCd = 0;
    this.pulsePairIdx = 0;
    this.pulseDuration = 0;
    this.pulseTarget = null;
    this.pulseEnergy = this.def.pulse?.energyMax ?? 100;

    // 鱼雷：开局满弹匣
    const t = this.def.torpedo;
    this.torp = {
      loaded: t.magazine,
      reserve: t.reserve,
      reloading: false,
      reloadT: 0,
      lastFire: -1e9,
      held: false,
      launcherIdx: 0,
    };

    // 护盾：玩家 + 每艘 AI
    this.playerShield = new ShieldEffect({
      radius: this.def.shield.radius,
      color: this.def.shield.color,
      base: 0,
    });
    this.playerShield.position.fromArray(this.def.shield.center);
    this.shipRoot.add(this.playerShield);
    this.aiShields = new Map();
    this.aiHealth = new Map();
    this.aiMaxHealth = new Map();
    for (const s of this.aiShips) {
      const sh = new ShieldEffect({
        radius: s.def?.shield?.radius ?? [200, 100, 300],
        color: s.def?.shield?.color ?? '#4d8dff',
        base: 0,
      });
      sh.position.fromArray(s.def?.shield?.center ?? [0, 0, 0]);
      s.group.add(sh);
      this.aiShields.set(s, sh);
      const hp = s.def?.health ?? { shield: 1000, hull: 1000 };
      this.aiHealth.set(s, { shield: hp.shield, hull: hp.hull });
      this.aiMaxHealth.set(s, { shield: hp.shield, hull: hp.hull });
    }

    // HUD / reticle
    this.el = {
      state: document.getElementById('wp-state'),
      bar: document.getElementById('wp-phaser-bar'),
      phaserText: document.getElementById('wp-phaser-text'),
      pips: document.getElementById('wp-torp-pips'),
      torpText: document.getElementById('wp-torp-text'),
      clearBtn: document.getElementById('wp-lock-clear'),
      lockRow: document.getElementById('wp-lock-row'),
      reticle: document.getElementById('lock-reticle'),
      targetPanel: document.getElementById('target-panel'),
      tpName: document.getElementById('tp-name'),
      tpDist: document.getElementById('tp-dist'),
      tpShield: document.getElementById('tp-shield'),
      tpHull: document.getElementById('tp-hull'),
      tpShieldNum: document.getElementById('tp-shield-num'),
      tpHullNum: document.getElementById('tp-hull-num'),
      pulse: document.getElementById('hud-pulse'),
    };
    this._pips = [];
    if (this.el.pips) {
      this.el.pips.innerHTML = '';
      for (let i = 0; i < t.magazine; i++) {
        const pip = document.createElement('i');
        this.el.pips.appendChild(pip);
        this._pips.push(pip);
      }
    }
    this.el.clearBtn?.addEventListener('click', () => this.clearLock(true));
    this.impacts = [];        // 命中反馈计时（用于战斗镜头）
    this._hudT = 0;
    this._v = new Vector3();
    this._refreshHud();
  }

  async prepareAudio() {
    if (!this.audio) return;
    await this.audio.prepareCombat(this.def, resolveShipAudioUrl);
  }

  /** 切换玩家舰船：从场景/舰体上摘掉本系统添加的所有对象 */
  dispose() {
    this.clearLock();
    this.shipRoot.remove(this.ring);
    this.shipRoot.remove(this.playerShield);
    this.fx.scene.remove(this.beam);
    this.fx.scene.remove(this.torpedoes);
    this.fx.scene.remove(this.balls);
    this.fx.scene.remove(this.pulseBolts);
    this.pulseBolts.clear();
    this.fx.scene.remove(this.warpFlash);
    for (const [s, sh] of this.aiShields) s.group.remove(sh);
    this.aiShields.clear();
    this.aiHealth.clear();
    this.aiMaxHealth.clear();
    this.hover = null;
  }

  /** 曲速启动：引擎点闪一下（不持续发光） */
  flashNacelles() {
    this.warpFlash.flash();
  }

  /** 开火/鱼雷飞行期间使用战斗过肩镜头 */
  get busy() {
    return this.phase === 'charging' || this.phase === 'firing'
      || this.impacts.length > 0
      || this.torpedoes.units.some((u) => u.state !== 'idle');
  }

  // ---------------------------------------------------------------- 目标
  onPointerMove(x, y) {
    this.mouse.x = x;
    this.mouse.y = y;
    this._updateHover();
  }

  _projectScenePoint(scenePos) {
    const v = this._v.copy(scenePos).project(this.camera);
    if (v.z < -1 || v.z > 1) return null;
    return {
      x: (v.x * 0.5 + 0.5) * window.innerWidth,
      y: (-v.y * 0.5 + 0.5) * window.innerHeight,
      z: v.z,
    };
  }

  _screenRadius(ship, dist) {
    const R = (ship.def?.length_m ?? 300) * 0.55;
    const h = window.innerHeight;
    const f = 1 / Math.tan((this.camera.fov * Math.PI / 180) * 0.5);
    return Math.max(14, (R / Math.max(1, dist)) * (h * 0.5) * f);
  }

  _updateHover() {
    if (!this.targetingEnabled) { this.hover = null; return; }
    let best = null;
    let bestD = Infinity;
    for (const s of this.aiShips) {
      const p = this._projectScenePoint(s.group.position);
      if (!p) continue;
      const dist = Math.hypot(s.group.position.x, s.group.position.y, s.group.position.z);
      const r = this._screenRadius(s, dist) + 10;
      const d = Math.hypot(p.x - this.mouse.x, p.y - this.mouse.y);
      if (d <= r && d < bestD) { best = s; bestD = d; }
    }
    this.hover = best;
  }

  /** 鼠标点击：命中飞船则锁定，返回 true（不触发相机拖拽） */
  handleClick(x, y) {
    this.mouse.x = x;
    this.mouse.y = y;
    this._updateHover();
    if (this.targetingEnabled && this.hover) {
      this.lock = this.hover;
      this._refreshHud();
      return true;
    }
    return false;
  }

  clearLock() {
    this.lock = null;
    this._refreshHud();
  }

  /** Q：开关悬停/锁定标识（关掉后不出准星、点击也不锁定） */
  setTargeting(on) {
    this.targetingEnabled = !!on;
    if (!this.targetingEnabled) {
      this.hover = null;
      this.lock = null;
    }
    this._updateReticle();
    this._refreshHud();
    return this.targetingEnabled;
  }

  toggleTargeting() {
    return this.setTargeting(!this.targetingEnabled);
  }

  // ---------------------------------------------------------------- 相位炮
  /** 目标方向落到环上的角度（每帧重算） */
  _targetAngle() {
    this.ring.getWorldQuaternion(_q);
    this.ring.getWorldPosition(_c);
    return targetAngleOnRing(_q, _c, this.lock.group.position);
  }

  /** 目标在舰体上方就选上环，否则选下环（每轮射击开始时确定） */
  _pickSide(targetWorld) {
    _mat.copy(this.shipRoot.matrixWorld).invert();
    _local.copy(targetWorld).applyMatrix4(_mat);
    return _local.y >= this.ring.position.y ? 'upper' : 'lower';
  }

  /** 环上角度 -> 贴合舰体上/下表面的场景坐标（打不到舰体时退回原环位置） */
  _ringPointOn(side, angle, out) {
    ringHullPoint(this.ring.matrix, this.hullSurface, side, angle, out);
    return out.applyMatrix4(this.shipRoot.matrixWorld);
  }

  firePhaser() {
    if (!this.canFire()) return;
    if (this.phase !== 'idle') return;
    if (!this.lock) { this.onBanner?.('未锁定目标 · 鼠标悬停飞船后点击锁定'); return; }
    if (this.emitterMode) { this._fireEmitterPhaser(); return; }

    // 每轮射击按目标方位选一条环；两颗球在目标角两侧各偏移半个张角
    this.chargeSide = this._pickSide(this.lock.group.position);
    this.activeSide = this.chargeSide;
    const theta = this._targetAngle();
    this.halfSpread = (this.hullWidth_m / 3) / ringRadiusAt(this.ringRadii, theta);
    this.chargeStart[0] = theta + this.halfSpread;
    this.chargeStart[1] = theta - this.halfSpread;
    this.phase = 'charging';
    this.phaseT = 0;
    this.onBanner?.('相位阵列汇聚…');
    this._refreshHud();
  }

  /** 发射点/阵列模式：从最朝向目标的发射点直接开光束（无环上汇聚） */
  _emitterScenePoint(i, out) {
    const p = this.phaserEmitters[i] ?? [0, 0, 0];
    return out.set(p[0], p[1], p[2]).applyMatrix4(this.shipRoot.matrixWorld);
  }

  _pickEmitter() {
    const t = this.lock.group.position;
    const fwd = _local.set(0, 0, 1).applyQuaternion(this.shipRoot.quaternion);
    let best = 0, bestDot = -Infinity;
    const p = new Vector3();
    const dir = new Vector3();
    for (let i = 0; i < this.phaserEmitters.length; i++) {
      this._emitterScenePoint(i, p);
      dir.copy(t).sub(p).normalize();
      const d = dir.dot(fwd);
      if (d > bestDot) { bestDot = d; best = i; }
    }
    return best;
  }

  _fireEmitterPhaser() {
    this.emitterPick = this._pickEmitter();
    this._emitterScenePoint(this.emitterPick, this.beamOrigin);
    this.fireTarget.copy(this.lock.group.position);
    const dist = this.beamOrigin.distanceTo(this.fireTarget);
    this.beam.width = Math.max(this.def.length_m * 0.014, dist * 0.0012, 2.5);
    const duration = this.audio ? this.audio.startPhaser() : 6;
    this.beam.fire(this.beamOrigin, this.fireTarget, duration);
    this.beamDuration = duration;
    this._audioStopped = false;
    this.balls.visible = false;
    this.phase = 'firing';
    this.phaseT = 0;
    this.beamPulseT = 0;
    this._refreshHud();
  }

  _beginBeam() {
    this.fireAngle = this._targetAngle();
    this._ringPointOn(this.chargeSide, this.fireAngle, this.beamOrigin);
    this.fireTarget.copy(this.lock.group.position);
    const dist = this.beamOrigin.distanceTo(this.fireTarget);
    this.beam.width = Math.max(this.def.length_m * 0.014, dist * 0.0012, 2.5);
    const duration = this.audio ? this.audio.startPhaser() : 6;
    // 单轮射击内发射点固定，只有方向随目标和自身姿态变化
    this.beam.fire(this.beamOrigin, this.fireTarget, duration);
    this.beamDuration = duration;
    this._audioStopped = false;
    // 重合那一帧：两颗球立刻消失，光束同时亮起
    this.balls.visible = false;
    this.phase = 'firing';
    this.phaseT = 0;
    this.beamPulseT = 0;
    this._refreshHud();
  }

  _updateBalls() {
    if (this.phase !== 'charging') {
      this.balls.visible = false;
      return;
    }
    // 1.5 秒内沿所选环（贴舰体表面）线性滑向目标角（最短弧、两侧对称、同一时刻重合）
    const p = clamp(this.phaseT / this.chargeDuration, 0, 1);
    const theta = this._targetAngle();
    this._ringPointOn(this.chargeSide, slideAngle(this.chargeStart[0], theta, p), this.balls.a.position);
    this._ringPointOn(this.chargeSide, slideAngle(this.chargeStart[1], theta, p), this.balls.b.position);
    this.balls.visible = true;
  }

  _pulseShield(strength = 0.65) {
    const sh = this.lock ? this.aiShields.get(this.lock) : null;
    if (!sh) return;
    const point = this._surfaceHitPoint(this.lock.group.position, this.beam.from);
    sh.impact(point, strength);
    this.impacts.push({ t: 0 });
    if (this.impacts.length > 8) this.impacts.shift();
    const max = this.aiMaxHealth.get(this.lock) ?? { shield: 1000, hull: 1000 };
    this._damage(this.lock, max.shield * 0.025, max.hull * 0.02);
  }

  /** 先扣护盾，护盾破后扣舰体（绝对值 HP） */
  _damage(target, shieldDmg, hullDmg) {
    const h = this.aiHealth.get(target);
    if (!h) return;
    const sd = Math.min(h.shield, shieldDmg);
    h.shield -= sd;
    const rest = shieldDmg - sd;
    h.hull = Math.max(0, h.hull - (rest > 0 ? hullDmg + rest : 0));
  }

  /** 命中点近似落在护盾椭球朝向射手的那一侧 */
  _surfaceHitPoint(center, fromScene) {
    const s = this.lock?.def?.shield ?? this.def.shield;
    const maxR = Math.max(...(s.radius ?? [1, 1, 1]));
    const dir = new Vector3().subVectors(fromScene, center);
    if (dir.lengthSq() < 1e-6) dir.set(0, 0, 1);
    return center.clone().addScaledVector(dir.normalize(), maxR * 0.85);
  }

  // ---------------------------------------------------------------- 鱼雷
  onTorpedoDown() {
    if (!this.canFire()) return;
    this.torp.held = true;
    this.tryFireTorpedo();
  }

  onTorpedoUp() {
    this.torp.held = false;
  }

  tryFireTorpedo() {
    const t = this.torp;
    const cfg = this.def.torpedo;
    if (t.reloading) return;
    if (!this.lock) { this.onBanner?.('未锁定目标 · 无法发射鱼雷'); return; }
    if (t.loaded <= 0) { this._beginReload(); return; }
    if (this.time - t.lastFire < cfg.burstInterval_s) return;

    const launchers = cfg.launchers.length ? cfg.launchers : [{ position: [0, 0, 100], direction: [0, 0, 1] }];
    const L = launchers[t.launcherIdx % launchers.length];
    t.launcherIdx += 1;
    const from = new Vector3(...L.position).applyQuaternion(this.getShipQuat())
      .add(this.shipRoot.position);
    const targetShip = this.lock;
    const targetFn = () => (targetShip.group ? targetShip.group.position : null);
    const to = targetShip.group.position.clone();
    const onHit = () => {
      this.audio?.playTorpedoHit();
      const sh = this.aiShields.get(targetShip);
      const hit = this._surfaceHitPoint(targetShip.group.position, this.shipRoot.position);
      sh?.impact(hit, 1.0);
      this.impacts.push({ t: 0 });
      if (this.impacts.length > 8) this.impacts.shift();
      const max = this.aiMaxHealth.get(targetShip) ?? { shield: 1000, hull: 1000 };
      this._damage(targetShip, max.shield * 0.35, max.hull * 0.3);
    };
    this.torpedoes.fire(from, to, cfg.speed_mps, targetFn, onHit);
    this.audio?.playTorpedoLaunch();

    t.loaded -= 1;
    t.lastFire = this.time;
    if (t.loaded <= 0) this._beginReload();
    this._refreshHud();
  }

  _beginReload() {
    const t = this.torp;
    if (t.reloading) return;
    if (t.reserve <= 0) { this.onBanner?.('鱼雷备弹耗尽'); return; }
    t.reloading = true;
    t.reloadT = 0;
    this.onBanner?.('鱼雷弹匣装填中…');
  }

  _finishReloadIfNeeded(dt) {
    const t = this.torp;
    if (!t.reloading) return;
    t.reloadT += dt;
    if (t.reloadT >= this.def.torpedo.reload_s) {
      const take = Math.min(this.def.torpedo.magazine, t.reserve);
      t.loaded = take;
      t.reserve -= take;
      t.reloading = false;
      this.onBanner?.('鱼雷装填完成');
    }
  }

  // ---------------------------------------------------------------- 脉冲炮（N）
  /** 按一下 N：立刻打一轮点射（不是按住连发） */
  firePulse() {
    if (!this.canFire()) return false;
    if (this.pulseState !== 'idle') return false;
    if (!this.lock) { this.onBanner?.('未锁定目标 · 无法发射脉冲炮'); return false; }
    if (this.pulseEnergy < 10) { this.onBanner?.('能量不足 · 无法发射脉冲炮'); return false; }
    const c = this.def.pulse;
    const soundDur = this.audio?.startPulse?.() ?? 0;
    this.pulseState = 'burst';
    this.pulseT = 0;
    this.pulseNext = c.interval_s;     // 首发立刻（下面直接打），之后每 interval 一组
    this.pulsePairIdx = 0;
    this.pulseDuration = soundDur > 0.05 ? soundDur : c.duration_s;
    this.pulseTarget = this.lock;
    this.onBanner?.(`脉冲炮点射 · ${this.pulseDuration.toFixed(1)}s`);
    this._firePulsePair();
    this._refreshHud();
    return true;
  }

  _firePulsePair() {
    const c = this.def.pulse;
    const target = this.pulseTarget;
    if (!target?.pos) { this._endPulse(); return; }
    const cost = c.energyPerShot * 2;
    if (this.pulseEnergy < cost) {
      this.onBanner?.('能量不足 · 点射提前结束');
      this._endPulse();
      return;
    }
    const pairs = c.pairs.length ? c.pairs : [{ position: [0, 0, 0] }];
    const pair = pairs[this.pulsePairIdx++ % pairs.length];
    const cam = this.getCamWorld();
    const q = this.shipRoot.quaternion;
    const pairScene = new Vector3(...pair.position).applyQuaternion(q).add(this.shipRoot.position);
    const pairWorld = new Vector3(pairScene.x + cam.x, pairScene.y + cam.y, pairScene.z + cam.z);
    const tgtWorld = new Vector3(target.pos[0], target.pos[1], target.pos[2]);
    const tvel = new Vector3(target.vel?.[0] ?? 0, target.vel?.[1] ?? 0, target.vel?.[2] ?? 0);
    // 开火瞬间按目标当前速度算提前量；飞出去之后不再追踪
    const flight = pairWorld.distanceTo(tgtWorld) / Math.max(1, c.speed_mps);
    const aim = tgtWorld.clone().addScaledVector(tvel, flight);
    const dir = aim.sub(pairWorld).normalize();
    const right = new Vector3(1, 0, 0).applyQuaternion(q);
    const half = c.spacing_m / 2;
    for (const s of [-1, 1]) {
      const spawn = pairWorld.clone().addScaledVector(right, s * half);
      this.pulseBolts.fire(spawn, dir, c.speed_mps, 6);
    }
    this.pulseEnergy = Math.max(0, this.pulseEnergy - cost);
  }

  _endPulse() {
    this.pulseState = 'cooldown';
    this.pulseCd = this.def.pulse.cooldown_s;
    this.pulseT = 0;
    this.pulseNext = 0;
    this.audio?.stopPulse?.();
  }

  _updatePulse(dt) {
    const c = this.def.pulse;
    this.pulseEnergy = Math.min(c.energyMax, this.pulseEnergy + c.energyRegen * dt);
    if (this.pulseState === 'burst') {
      this.pulseT += dt;
      while (this.pulseState === 'burst' && this.pulseT >= this.pulseNext) {
        this._firePulsePair();
        this.pulseNext += c.interval_s;
        if (this.pulseNext > 120) break;   // 防御：配置异常时不无限循环
      }
      if (this.pulseState === 'burst' && this.pulseT >= this.pulseDuration) this._endPulse();
    } else if (this.pulseState === 'cooldown') {
      this.pulseCd -= dt;
      if (this.pulseCd <= 0) { this.pulseState = 'idle'; this.pulseT = 0; }
    }

    const cam = this.getCamWorld();
    this.pulseBolts.update(dt, cam);
    const tg = this.pulseTarget;
    if (!tg?.pos) return;
    for (const b of this.pulseBolts.flying) {
      const d = Math.hypot(
        b.worldPos.x - tg.pos[0], b.worldPos.y - tg.pos[1], b.worldPos.z - tg.pos[2]);
      if (d > c.hitRadius_m) continue;
      b.kill();
      const sceneHit = new Vector3(
        b.worldPos.x - cam.x, b.worldPos.y - cam.y, b.worldPos.z - cam.z);
      this.pulseBolts.explode(sceneHit);
      this.aiShields.get(tg)?.impact(sceneHit, 0.85);
      this.impacts.push({ t: 0 });
      if (this.impacts.length > 8) this.impacts.shift();
      this._damage(tg, c.damage, c.damage);
    }
  }

  // ---------------------------------------------------------------- 主循环
  update(dt) {
    this.time += dt;
    this.shipRoot.updateMatrixWorld(true);
    this.beam.update(dt);
    this.torpedoes.update(dt, this.camera);
    this._updatePulse(dt);
    this.warpFlash.update(dt, this.shipRoot);
    if (this.playerShield) this.playerShield.update(dt);
    for (const sh of this.aiShields.values()) sh.update(dt);

    this._finishReloadIfNeeded(dt);

    for (let i = this.impacts.length - 1; i >= 0; i--) {
      this.impacts[i].t += dt;
      if (this.impacts[i].t > 0.7) this.impacts.splice(i, 1);
    }

    // 按住 M 连发
    if (this.torp.held && !this.torp.reloading && this.torp.loaded > 0) {
      if (this.time - this.torp.lastFire >= this.def.torpedo.burstInterval_s) this.tryFireTorpedo();
    }

    if (this.phase === 'charging') {
      this.phaseT += dt;
      if (this.phaseT >= this.chargeDuration) this._beginBeam();
    } else if (this.phase === 'firing') {
      this.phaseT += dt;
      if (this.phaseT >= this.beamDuration && !this._audioStopped) {
        this._audioStopped = true;
        this.audio?.stopPhaser();
      }
      if (this.beam.active > 0) {
        // 发射点固定在舰体（或环上贴合表面），每帧只从该点重新指向目标
        if (this.lock) this.fireTarget.copy(this.lock.group.position);
        if (this.emitterMode) this._emitterScenePoint(this.emitterPick, _origin);
        else this._ringPointOn(this.chargeSide, this.fireAngle, _origin);
        this.beam.setEndpoints(_origin, this.fireTarget);
        // 命中处持续触发护盾闪光
        this.beamPulseT += dt;
        if (this.beamPulseT >= 0.22) {
          this.beamPulseT = 0;
          this._pulseShield(0.5);
        }
      } else {
        this.phase = 'cooldown';
        this.phaseT = 0;
      }
    } else if (this.phase === 'cooldown') {
      this.phaseT += dt;
      if (this.phaseT >= this.def.phaser.reload_s) {
        this.phase = 'idle';
        this.phaseT = 0;
      }
    }

    this._updateBalls();
    this._updateHover();
    this._updateReticle();
    this._hudT += dt;
    if (this._hudT > 0.08) { this._hudT = 0; this._refreshHud(); }
  }

  _updateReticle() {
    const el = this.el.reticle;
    if (!el) return;
    // 只在"待锁定"（悬停）阶段显示；锁定后由右侧目标面板替代，不再有圆环
    const target = this.targetingEnabled && !this.lock ? this.hover : null;
    if (!target) { el.classList.remove('show'); return; }
    const p = this._projectScenePoint(target.group.position);
    if (!p) { el.classList.remove('show'); return; }
    const dist = Math.hypot(target.group.position.x, target.group.position.y, target.group.position.z);
    const r = this._screenRadius(target, dist);
    // 准星圆半径 = 目标屏幕半径 + 8px 空隙（SVG 内环半径 62）
    const scale = clamp((r + 8) / 62, 0.35, 3.0);
    el.style.left = `${p.x}px`;
    el.style.top = `${p.y}px`;
    el.style.transform = `scale(${scale.toFixed(3)})`;
    el.classList.add('show');
  }

  _refreshHud() {
    const el = this.el;
    if (!el.state) return;
    let state = 'STANDBY';
    if (this.lock) state = 'LOCKED';
    if (this.phase === 'charging') state = 'CHARGING';
    else if (this.phase === 'firing') state = 'FIRING';
    else if (this.phase === 'cooldown') state = 'COOLDOWN';
    el.state.textContent = state;
    el.state.classList.toggle('on', state !== 'STANDBY');

    let bar = 100;
    let ptext = '就绪';
    if (this.phase === 'charging') {
      bar = clamp(this.phaseT / this.chargeDuration, 0, 1) * 100;
      ptext = `充能 ${Math.max(0, this.chargeDuration - this.phaseT).toFixed(1)}s`;
    } else if (this.phase === 'firing') {
      bar = 100;
      ptext = '开火';
    } else if (this.phase === 'cooldown') {
      bar = clamp(1 - this.phaseT / this.def.phaser.reload_s, 0, 1) * 100;
      ptext = `冷却 ${Math.max(0, this.def.phaser.reload_s - this.phaseT).toFixed(1)}s`;
    }
    if (el.bar) {
      el.bar.style.width = `${bar.toFixed(1)}%`;
      el.bar.classList.toggle('ready', this.phase === 'idle');
    }
    if (el.phaserText) el.phaserText.textContent = ptext;

    if (el.torpText) {
      const t = this.torp;
      const reload = t.reloading
        ? ` · 装填 ${Math.max(0, this.def.torpedo.reload_s - t.reloadT).toFixed(1)}s`
        : '';
      el.torpText.textContent = `${t.loaded}/${this.def.torpedo.magazine} · 备 ${t.reserve}${reload}`;
    }
    for (let i = 0; i < this._pips.length; i++) {
      this._pips[i].classList.toggle('on', i < this.torp.loaded);
      this._pips[i].classList.toggle('empty', i >= this.torp.loaded);
    }
    if (el.pulse) {
      let txt;
      if (this.pulseState === 'burst') {
        txt = `点射 ${Math.max(0, this.pulseDuration - this.pulseT).toFixed(1)}s`;
      } else if (this.pulseState === 'cooldown') {
        txt = `冷却 ${Math.max(0, this.pulseCd).toFixed(1)}s`;
      } else {
        txt = this.pulseEnergy < 10 ? '能量不足' : `就绪 · 能量 ${Math.round(this.pulseEnergy)}`;
      }
      el.pulse.textContent = txt;
    }
    this._refreshTargetPanel();
  }

  _refreshTargetPanel() {
    const el = this.el;
    if (el.lockRow) el.lockRow.style.display = this.lock ? '' : 'none';
    const tp = el.targetPanel;
    if (!tp) return;
    if (!this.lock) { tp.classList.remove('show'); return; }
    const h = this.aiHealth.get(this.lock) ?? { shield: 0, hull: 0 };
    const max = this.aiMaxHealth.get(this.lock) ?? { shield: 1, hull: 1 };
    const sp = Math.max(0, Math.min(1, h.shield / Math.max(1, max.shield)));
    const hp = Math.max(0, Math.min(1, h.hull / Math.max(1, max.hull)));
    tp.classList.add('show');
    if (el.tpName) el.tpName.textContent = this.lock.short ?? this.lock.name;
    if (el.tpDist) {
      const d = this.shipRoot.position.distanceTo(this.lock.group.position);
      el.tpDist.textContent = d >= 1000 ? `${(d / 1000).toFixed(1)} km` : `${d.toFixed(0)} m`;
    }
    if (el.tpShield) el.tpShield.style.width = `${(sp * 100).toFixed(1)}%`;
    if (el.tpHull) {
      el.tpHull.style.width = `${(hp * 100).toFixed(1)}%`;
      el.tpHull.classList.toggle('low', hp < 0.35);
    }
    if (el.tpShieldNum) el.tpShieldNum.textContent = `${Math.round(Math.max(0, h.shield))} / ${Math.round(max.shield)}`;
    if (el.tpHullNum) el.tpHullNum.textContent = `${Math.round(Math.max(0, h.hull))} / ${Math.round(max.hull)}`;
  }
}
