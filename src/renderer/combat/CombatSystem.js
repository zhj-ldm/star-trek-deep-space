// 武器系统：锁定、相位环汇聚、相位光束、光子鱼雷弹夹、护盾反馈、HUD
import { Vector3, Quaternion, Matrix4 } from 'three';
import { PhaserBeam } from './phaserBeam.js';
import { TorpedoPool } from './photonTorpedo.js';
import { ShieldEffect, PhaserBalls, WarpFlash } from './effects.js';
import { PulseBolts } from './pulseBolts.js';
import { ShipExplosion } from './shipExplosion.js';
import {
  createPhaserRing, targetAngleOnRing, ringRadiusAt, halfSpreadAngle, slideAngle,
} from './phaserRing.js';
import {
  buildHullSurface, ringBoundsInFrame, ringHullPoint,
} from '../ship/hullSurface.js';
import { resolveShipAudioUrl } from '../../shared/ship/shipConfig.js';

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// 相位炮光束固定持续 3 秒（音效可能更长，到时由 stopPhaser 截断）
const BEAM_DURATION_S = 3;

const _q = new Quaternion();
const _c = new Vector3();
const _local = new Vector3();
const _mat = new Matrix4();
const _origin = new Vector3();
const _aimDir = new Vector3();
const _aimSide = new Vector3();
const _aimUp = new Vector3();

export class CombatSystem {
  constructor(opts) {
    this.scene = opts.scene;
    this.fx = opts.fx;                             // 特效叠加层（光束/鱼雷/汇聚球都在这里）
    this.camera = opts.camera;
    this.shipRoot = opts.shipRoot;
    this.def = opts.def;
    // 武器是否安装：没有发射点/发射口的武器直接视为不存在
    this.hasPhaser = this.def.phaser.emitter_mode === 'points'
      ? (this.def.phaser.emitters?.length ?? 0) > 0
      : true;                          // 环模式本身就是一个发射阵列
    this.hasTorpedo = (this.def.torpedo.launchers?.length ?? 0) > 0;
    this.hasPulse = (this.def.pulse?.pairs?.length ?? 0) > 0;
    this.hullWidth_m = opts.hullWidth_m ?? this.def.length_m * 0.7;
    this.getCamWorld = opts.getCamWorld;           // 相机世界坐标（f64）
    this.getShipQuat = opts.getShipQuat;           // 玩家姿态
    this.getShipVel = opts.getShipVel || (() => [0, 0, 0]);   // 玩家世界速度
    this.aiShips = opts.aiShips || [];
    this.audio = opts.audio;
    this.onBanner = opts.onBanner || (() => {});
    this.canFire = opts.canFire || (() => true);
    this.onTargetDestroyed = opts.onTargetDestroyed || (() => {});

    this.lock = null;                              // 已锁定目标
    this.hover = null;                             // 鼠标悬停目标
    this.targetingEnabled = true;                  // N：悬停/锁定标识总开关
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
    this.beamAimOffset = new Vector3();          // 本轮瞄准点相对目标中心的偏移（世界方向）
    this.beamHit = true;                         // 本轮实际光束是否扫到目标
    this.halfSpread = halfSpreadAngle(this.hullWidth_m, Math.max(...ring.radii));

    this.beam = new PhaserBeam({ width: 8, duration: 1.15 });
    this.beam.setColor(this.def.phaser.color);
    this.fx.scene.add(this.beam);
    // 鱼雷光效固定尺寸：不随距离或舰体尺寸放大
    this.torpedoes = new TorpedoPool(10, 20, this.def.torpedo.color);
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
    this.chargeDuration = 1;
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
    // 玩家护盾/舰体 HP（敌舰攻击时结算；绝对值，与最大血量无关）
    this.playerHealth = {
      shield: this.def.health?.shield ?? 10000,
      hull: this.def.health?.hull ?? 10000,
    };
    this.playerMaxHealth = { ...this.playerHealth };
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
      const hp = s.def?.health ?? { shield: 10000, hull: 10000 };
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
    this.explosions = [];     // 被摧毁飞船的碎片爆炸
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
    for (const e of this.explosions) e.dispose();
    this.explosions.length = 0;
    this.hover = null;
  }

  /** 曲速启动：两个引擎点快速亮起白色光球（持续到飞船飞走时淡出） */
  flashNacelles() {
    this.warpFlash.flash();
  }

  /** 取消启动：立刻熄灭引擎光球 */
  cancelNacelles() {
    this.warpFlash.cancel();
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

  /** N：开关悬停/锁定标识（关掉后不出准星、点击也不锁定） */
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

  /**
   * 相位炮精度：瞄准散布 σ = 目标最小半径 × 距离 × 0.6 / k，随距离线性增大（k 为精度系数，米）。
   * 偏差围绕目标中心采样，偏一点仍可能扫到舰体其它部位；是否命中由光束与目标护盾椭球求交决定。
   */
  _prepareBeamAim() {
    const target = this.lock.group.position;
    const k = Math.max(100, this.def.phaser.accuracy_k_m ?? 50000);
    const dist = this.beamOrigin.distanceTo(target);
    const shield = this.lock?.def?.shield ?? this.def.shield;
    const radii = shield.radius ?? [1, 1, 1];
    // 2D 高斯散布：用最小半径归一化，默认 k=50000 时约 50 km 开始出现可见偏离
    const sigma = 0.6 * Math.min(...radii) * dist / k;
    const u = Math.max(1e-9, 1 - Math.random());
    const mag = Math.min(3 * Math.max(...radii), sigma * Math.sqrt(-2 * Math.log(u)));

    this.beamAimOffset.set(0, 0, 0);
    if (mag > 1e-4) {
      _aimDir.subVectors(target, this.beamOrigin).normalize();
      _aimSide.set(0, 1, 0).cross(_aimDir);
      if (_aimSide.lengthSq() < 1e-5) _aimSide.set(1, 0, 0);
      _aimSide.normalize();
      _aimUp.crossVectors(_aimDir, _aimSide).normalize();
      const a = Math.random() * Math.PI * 2;
      this.beamAimOffset.copy(_aimSide).multiplyScalar(Math.cos(a))
        .addScaledVector(_aimUp, Math.sin(a)).multiplyScalar(mag);
    }
    this.fireTarget.copy(target).add(this.beamAimOffset);
    this.beamHit = this._beamHitsTarget(this.fireTarget);
    if (!this.beamHit) this.onBanner?.(`相位束偏离目标 · 偏移 ${Math.round(mag)} m`);
  }

  /** 光束（发射点 -> 瞄准点）是否与目标护盾椭球相交 */
  _beamHitsTarget(aimPoint) {
    const g = this.lock.group;
    g.updateWorldMatrix(true, false);
    const inv = _mat.copy(g.matrixWorld).invert();
    const o = _local.copy(this.beamOrigin).applyMatrix4(inv);
    const p = _c.copy(aimPoint).applyMatrix4(inv);
    const sh = this.lock?.def?.shield ?? this.def.shield;
    const c = sh.center ?? [0, 0, 0];
    const r = sh.radius ?? [1, 1, 1];
    const ox = (o.x - c[0]) / r[0];
    const oy = (o.y - c[1]) / r[1];
    const oz = (o.z - c[2]) / r[2];
    const dx = (p.x - o.x) / r[0];
    const dy = (p.y - o.y) / r[1];
    const dz = (p.z - o.z) / r[2];
    const a = dx * dx + dy * dy + dz * dz;
    if (a < 1e-9) return false;
    const b = 2 * (ox * dx + oy * dy + oz * dz);
    const q = ox * ox + oy * oy + oz * oz - 1;
    const disc = b * b - 4 * a * q;
    if (disc < 0) return false;
    const s = Math.sqrt(disc);
    const t0 = (-b - s) / (2 * a);
    const t1 = (-b + s) / (2 * a);
    return (t0 >= 0 && t0 <= 1) || (t1 >= 0 && t1 <= 1);
  }

  firePhaser() {
    if (!this.canFire()) return;
    if (this.phase !== 'idle') return;
    if (!this.hasPhaser) { this.onBanner?.('未安装相位炮'); return; }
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
    // 音效从光点开始汇聚时就播，贯穿充能与光束
    this.audio?.startPhaser();
    this._audioStopped = false;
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
    this._prepareBeamAim();
    // 光束粗细只跟舰体尺寸有关，不随目标距离放大
    this.beam.width = Math.max(this.def.length_m * 0.014, 2.5);
    this.audio?.startPhaser();
    this.beam.fire(this.beamOrigin, this.fireTarget, BEAM_DURATION_S);
    this.beamDuration = BEAM_DURATION_S;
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
    this._prepareBeamAim();
    // 光束粗细只跟舰体尺寸有关，不随目标距离放大
    this.beam.width = Math.max(this.def.length_m * 0.014, 2.5);
    // 单轮射击内发射点固定，只有方向随目标和自身姿态变化
    this.beam.fire(this.beamOrigin, this.fireTarget, BEAM_DURATION_S);
    this.beamDuration = BEAM_DURATION_S;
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
    // 1 秒内沿所选环（贴舰体表面）线性滑向目标角（最短弧、两侧对称、同一时刻重合）
    const p = clamp(this.phaseT / this.chargeDuration, 0, 1);
    const theta = this._targetAngle();
    this._ringPointOn(this.chargeSide, slideAngle(this.chargeStart[0], theta, p), this.balls.a.position);
    this._ringPointOn(this.chargeSide, slideAngle(this.chargeStart[1], theta, p), this.balls.b.position);
    this.balls.visible = true;
  }

  _pulseShield(strength = 0.65) {
    if (!this.beamHit) return;             // 本轮光束没有扫到目标，不结算伤害
    const sh = this.lock ? this.aiShields.get(this.lock) : null;
    if (!sh) return;
    const point = this._surfaceHitPoint(this.lock.group.position, this.beam.from);
    sh.impact(point, strength);
    this.impacts.push({ t: 0 });
    if (this.impacts.length > 8) this.impacts.shift();
    // 固定伤害：每次脉冲扣固定 HP，不随目标最大血量缩放
    this._damage(this.lock, this.def.phaser.shieldDamage, this.def.phaser.hullDamage);
  }

  /** 供敌舰 AI 调用：对友舰/空间站结算伤害 */
  damageShip(target, shieldDmg, hullDmg) {
    this._damage(target, shieldDmg, hullDmg);
  }

  /** 供敌舰 AI 调用：目标护盾命中闪光（point 为场景坐标） */
  hitShield(target, point, strength = 1) {
    this.aiShields.get(target)?.impact(point, strength);
  }

  /** 敌舰攻击玩家：先扣护盾再扣舰体，护盾破时播盾破音 */
  damagePlayer(shieldDmg, hullDmg) {
    const h = this.playerHealth;
    if (!h || h.hull <= 0) return;
    this.playerShield.impact(this.playerShield.position, 1);
    this.impacts.push({ t: 0 });
    if (this.impacts.length > 8) this.impacts.shift();
    const beforeShield = h.shield;
    const sd = Math.min(h.shield, Math.max(0, shieldDmg));
    h.shield -= sd;
    const rest = Math.max(0, shieldDmg) - sd;
    h.hull = Math.max(0, h.hull - (rest > 0 ? Math.max(0, hullDmg) + rest : 0));
    if (beforeShield > 0 && h.shield <= 0) {
      this.audio?.play('shieldDown', 0.9, 0.005);
      this.playerShield.shell.visible = false;
      this.onBanner?.('护盾已被击破 · 舰体直接受创');
    }
    if (h.hull <= 0) {
      this.onBanner?.('舰体严重受损 · 立即脱离战斗');
    }
    this._refreshHud();
  }

  /** 先扣护盾，护盾破后扣舰体（绝对值 HP）；护盾归零播盾破音，舰体归零触发爆炸 */
  _damage(target, shieldDmg, hullDmg) {
    const h = this.aiHealth.get(target);
    if (!h || h.hull <= 0) return;
    const beforeShield = h.shield;
    const sd = Math.min(h.shield, shieldDmg);
    h.shield -= sd;
    const rest = shieldDmg - sd;
    h.hull = Math.max(0, h.hull - (rest > 0 ? hullDmg + rest : 0));
    if (beforeShield > 0 && h.shield <= 0) {
      this.audio?.play('shieldDown', 0.9, 0.005);
      const shield = this.aiShields.get(target);
      if (shield) shield.shell.visible = false;   // 护盾已破：不再显示护盾闪光
    }
    if (h.hull <= 0) this._destroyShip(target);
  }

  /** 舰体归零：移出战场，模型拆成碎片散开并播放爆炸音效 */
  _destroyShip(target) {
    if (!target || target.dead) return;
    const hp = this.aiHealth.get(target);
    if (!hp || hp.shield > 0 || hp.hull > 0) return;   // 必须护盾、舰体都为 0
    target.dead = true;
    const idx = this.aiShips.indexOf(target);
    if (idx >= 0) this.aiShips.splice(idx, 1);
    if (this.lock === target) {
      this.clearLock();
      this.beam.stopNow();
      this.phase = 'idle';
      this.phaseT = 0;
      this.audio?.stopPhaser();
    }
    const shield = this.aiShields.get(target);
    if (shield) target.group.remove(shield);
    this.aiShields.delete(target);
    this.aiHealth.delete(target);
    this.aiMaxHealth.delete(target);

    this.explosions.push(new ShipExplosion({
      scene: this.scene,
      shipGroup: target.group,
      worldVel: target.vel ?? [0, 0, 0],
      camWorld: this.getCamWorld(),
      length_m: target.def?.length_m ?? 300,
    }));
    this.audio?.play('shipExplode', 1.0, 0.005);
    this.onBanner?.(`${target.short ?? target.name ?? '目标'} 已被摧毁`);
    this.onTargetDestroyed?.(target);
    target.group.parent?.remove(target.group);
    this._refreshHud();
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
    if (!this.hasTorpedo) { this.onBanner?.('未安装鱼雷发射器'); return; }
    if (t.reloading) return;
    if (!this.lock) { this.onBanner?.('未锁定目标 · 无法发射鱼雷'); return; }
    if (t.loaded <= 0) { this._beginReload(); return; }
    if (this.time - t.lastFire < cfg.burstInterval_s) return;

    const launchers = cfg.launchers;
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
      // 固定伤害：每发鱼雷扣固定 HP，不随目标最大血量缩放
      this._damage(targetShip, cfg.shieldDamage, cfg.hullDamage);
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

  // ---------------------------------------------------------------- 脉冲炮（Q）
  /** 按一下 N：立刻打一轮前向点射（不需要锁定，手动瞄准） */
  firePulse() {
    if (!this.canFire()) return false;
    if (this.pulseState !== 'idle') return false;
    if (!this.hasPulse) { this.onBanner?.('未安装脉冲炮'); return false; }
    if (this.pulseEnergy < 10) { this.onBanner?.('能量不足 · 无法发射脉冲炮'); return false; }
    const c = this.def.pulse;
    const soundDur = this.audio?.startPulse?.() ?? 0;
    this.pulseState = 'burst';
    this.pulseT = 0;
    this.pulseNext = c.interval_s;     // 首发立刻（下面直接打），之后每 interval 一组
    this.pulsePairIdx = 0;
    this.pulseDuration = soundDur > 0.05 ? soundDur : c.duration_s;
    this.onBanner?.(`脉冲炮前向点射 · ${this.pulseDuration.toFixed(1)}s`);
    this._firePulsePair();
    this._refreshHud();
    return true;
  }

  _firePulsePair() {
    const c = this.def.pulse;
    if (!c.pairs.length) { this._endPulse(); return; }
    const cost = c.energyPerShot * 2;
    if (this.pulseEnergy < cost) {
      this.onBanner?.('能量不足 · 点射提前结束');
      this._endPulse();
      return;
    }
    const pair = c.pairs[this.pulsePairIdx++ % c.pairs.length];
    const cam = this.getCamWorld();
    const q = this.getShipQuat();
    const pairScene = new Vector3(...pair.position).applyQuaternion(q).add(this.shipRoot.position);
    const pairWorld = new Vector3(pairScene.x + cam.x, pairScene.y + cam.y, pairScene.z + cam.z);
    const shipVel = this.getShipVel();
    const vel0 = new Vector3(shipVel[0] ?? 0, shipVel[1] ?? 0, shipVel[2] ?? 0);
    // 脉冲炮只沿飞船正前方直射：不追踪锁定目标，打谁全靠机头对准
    const dir = new Vector3(0, 0, 1).applyQuaternion(q).normalize();
    const right = new Vector3(1, 0, 0).applyQuaternion(q);
    const half = c.spacing_m / 2;
    const speed = Math.max(1, c.speed_mps);
    for (const s of [-1, 1]) {
      const spawn = pairWorld.clone().addScaledVector(right, s * half);
      this.pulseBolts.fire(spawn, dir, speed, 6, vel0);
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
    // 脉冲炮命中判定：打到目标护盾椭球即算命中。
    // 不论护盾当前是否显示、是否已被打破，只要弹体进入该椭球范围就结算伤害。
    const shields = [];
    for (const s of this.aiShips) {
      if (!s?.group || !s.def?.shield) continue;
      s.group.updateWorldMatrix(true, false);
      shields.push({
        s,
        inv: new Matrix4().copy(s.group.matrixWorld).invert(),
        center: s.def.shield.center ?? [0, 0, 0],
        radius: s.def.shield.radius ?? [1, 1, 1],
      });
    }
    for (const b of this.pulseBolts.flying) {
      const scenePos = new Vector3(
        b.worldPos.x - cam.x, b.worldPos.y - cam.y, b.worldPos.z - cam.z);
      let hit = null;
      for (const e of shields) {
        const local = scenePos.clone().applyMatrix4(e.inv);
        const nx = (local.x - e.center[0]) / Math.max(1e-6, e.radius[0]);
        const ny = (local.y - e.center[1]) / Math.max(1e-6, e.radius[1]);
        const nz = (local.z - e.center[2]) / Math.max(1e-6, e.radius[2]);
        if (nx * nx + ny * ny + nz * nz <= 1) { hit = e.s; break; }
      }
      if (!hit) continue;
      b.kill();
      this.pulseBolts.explode(scenePos);
      this.aiShields.get(hit)?.impact(scenePos, 0.85);
      this.impacts.push({ t: 0 });
      if (this.impacts.length > 8) this.impacts.shift();
      this._damage(hit, c.shieldDamage, c.hullDamage);
    }
  }

  // ---------------------------------------------------------------- 主循环
  update(dt) {
    this.time += dt;
    this.shipRoot.updateMatrixWorld(true);
    this.beam.update(dt);
    this.torpedoes.update(dt, this.camera);
    this._updatePulse(dt);
    for (let i = this.explosions.length - 1; i >= 0; i--) {
      if (!this.explosions[i].update(dt, this.getCamWorld())) this.explosions.splice(i, 1);
    }
    this.warpFlash.update(dt, this.shipRoot);
    if (this.playerShield) this.playerShield.update(dt);
    for (const sh of this.aiShields.values()) sh.update(dt);

    this._finishReloadIfNeeded(dt);

    for (let i = this.impacts.length - 1; i >= 0; i--) {
      this.impacts[i].t += dt;
      if (this.impacts[i].t > 0.7) this.impacts.splice(i, 1);
    }

    // 按住 E 连发
    if (this.hasTorpedo && this.torp.held && !this.torp.reloading && this.torp.loaded > 0) {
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
        if (this.lock) {
          this.fireTarget.copy(this.lock.group.position).add(this.beamAimOffset);
        }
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
    if (!this.hasPhaser) { bar = 0; ptext = '未安装'; }
    if (el.bar) {
      el.bar.style.width = `${bar.toFixed(1)}%`;
      el.bar.classList.toggle('ready', this.phase === 'idle' && this.hasPhaser);
    }
    if (el.phaserText) el.phaserText.textContent = ptext;

    if (el.torpText) {
      if (!this.hasTorpedo) {
        el.torpText.textContent = '未安装';
      } else {
        const t = this.torp;
        const reload = t.reloading
          ? ` · 装填 ${Math.max(0, this.def.torpedo.reload_s - t.reloadT).toFixed(1)}s`
          : '';
        el.torpText.textContent = `${t.loaded}/${this.def.torpedo.magazine} · 备 ${t.reserve}${reload}`;
      }
    }
    const torpLoaded = this.hasTorpedo ? this.torp.loaded : 0;
    for (let i = 0; i < this._pips.length; i++) {
      this._pips[i].classList.toggle('on', i < torpLoaded);
      this._pips[i].classList.toggle('empty', i >= torpLoaded);
    }
    if (el.pulse) {
      let txt;
      if (!this.hasPulse) {
        txt = '未安装';
      } else if (this.pulseState === 'burst') {
        txt = `点射 ${Math.max(0, this.pulseDuration - this.pulseT).toFixed(1)}s`;
      } else if (this.pulseState === 'cooldown') {
        txt = `冷却 ${Math.max(0, this.pulseCd).toFixed(1)}s`;
      } else {
        txt = this.pulseEnergy < 10 ? '能量不足' : `就绪 · 能量 ${Math.round(this.pulseEnergy)}`;
      }
      el.pulse.textContent = txt;
    }
    const ps = document.getElementById('hud-shield');
    if (ps) ps.textContent = `${Math.round(Math.max(0, this.playerHealth.shield))} / ${Math.round(this.playerMaxHealth.shield)}`;
    const ph = document.getElementById('hud-hull');
    if (ph) ph.textContent = `${Math.round(Math.max(0, this.playerHealth.hull))} / ${Math.round(this.playerMaxHealth.hull)}`;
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
