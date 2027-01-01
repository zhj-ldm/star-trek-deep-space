// 武器系统：锁定、相位环汇聚、相位光束、光子鱼雷弹夹、护盾反馈、HUD
import { Vector3, Quaternion, Matrix4, Raycaster } from 'three';
import { PhaserBeam, extendBeamEnd, phaserBeamDuration } from './phaserBeam.js';
import { TorpedoPool, torpedoDistanceAt, closestPointOnEllipsoid } from './photonTorpedo.js';
import { ShieldEffect, PhaserBalls, WarpFlash } from './effects.js';
import { PulseBolts } from './pulseBolts.js';
import { ShipExplosion } from './shipExplosion.js';
import { pumpLodProxyQueue } from './debrisLod.js';
import { ExplosionPool, explosionScaleForLength } from './explosionFx.js';
import { getPhaserHitFlashFx } from './phaserImpactFx.js';
import { getBurnSmokeFx } from './burnSmokeFx.js';
import { shieldsOverlap } from './shieldOverlap.js';
import { captureShieldAimLocal, resolveShieldAimLocal } from './shieldAimLock.js';
import { nearestHullSurfacePoint } from '../ship/hullSurfacePoints.js';
import {
  addHullBurnPatch, clearHullBurns, updateHullBurns, setHullBurnDim, getHullBurnPatches, getHullBurnDim, prewarmHullBurn,
} from './hullBurn.js';
import {
  uniform, vec4, sin, positionLocal, positionWorld, modelWorldMatrixInverse,
} from 'three/tsl';

import {
  createPhaserRing, targetAngleOnRing, ringRadiusAt, halfSpreadAngle, slideAngle,
} from './phaserRing.js';
import {
  buildHullSurface, ringBoundsInFrame, ringHullPoint,
} from '../ship/hullSurface.js';
import { resolveShipAudioUrl } from '../../shared/ship/shipConfig.js';
import { L } from '../../shared/i18n.js';

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// —— 玩家警报阈值（只对玩家飞船生效）
const ALERT_NEAR_ENEMY_M = 40000;      // 黄色警报：玩家 40 km 内出现敌舰（进/出都用这同一半径，严格按 40 km 判定「范围内消失」）
const HULL_ALERT_FRAC = 0.40;          // 红色警报循环：舰体低于 40%
const HULL_ALERT_IDLE_MS = 120000;     // 2 分钟没再挨打 → 循环停止

/** 是否是护盾特效组（用于地图丢失/重建后的兜底清理） */
const isShieldFx = (o) => !!(o && o.shell && Array.isArray(o.radius));

// 相位炮光束固定持续 3 秒（音效可能更长，到时由 stopPhaser 截断）

const _q = new Quaternion();
const _c = new Vector3();
const _local = new Vector3();
const _mat = new Matrix4();
const _origin = new Vector3();  // 保留：部分共享路径使用
const _aimDir = new Vector3();
const _beamVisEnd = new Vector3();  // 视觉光束延伸终点（复用，避免逐帧分配）
const _burnPos = new Vector3();     // 舰体燃烧点世界/相机相对坐标（复用）
const _impactPos = new Vector3();
const _anchor = new Vector3();
// 鱼雷射界（船头/船尾锥形）判定用的临时量
const _torpQ = new Quaternion();
const _torpLocal = new Vector3();
// 射线-护盾椭球检测用的临时量（避免每帧新建对象）
const _sCenter = new Vector3();
const _sInvQ = new Quaternion();
const _sO = new Vector3();
const _sD = new Vector3();
// AI 舰受击方位记录（环绕规避用）：受击点相对舰体的方向（舰体局部系）
const _hitLocal = new Vector3();
const _hitQ = new Quaternion();
// 脉冲弹命中检测复用（原先每帧为每艘 AI 舰 new Matrix4 求逆、为每颗光弹 new 位置/局部向量）
const _pulsePos = new Vector3();
const _pulseLocal = new Vector3();
const _pulseShieldCache = [];
const _pulseCamArr = [0, 0, 0];

// _updateBurnFx 用的候选池（固定复用，避免每帧分配）：pos/quat/nrm 等每帧覆盖（_burnPos 已有，复用）
// 烟柱池容量 170：视野里每艘着火的舰至少 1 根主烟柱（111 艘舰队也装得下），近处舰再补 2 根副烟柱
const BURN_PLUME_MAX = 170;
const _burnQuat = new Quaternion();
const _burnCands = Array.from({ length: BURN_PLUME_MAX }, () => ({
  pos: new Vector3(), quat: new Quaternion(), nrm: new Vector3(),
  r: 1, seed: 0, power: 1, puffs: 20, bend: 0, dist: 0,
}));
const _burnNdc = new Vector3();
// 每帧扫描燃烧斑的复用记录（最多约 111 舰 × 10 槽 = 1110 个可见斑）
const _burnPatchPool = Array.from({ length: 1200 }, () => ({
  pos: new Vector3(), quat: new Quaternion(), nrm: new Vector3(),
  r: 1, seed: 0, power: 1, puffs: 16, bend: 0, dist: 0, pxR: 0,
}));
const _burnExtraIdx = [];
const _burnShipIdx = [];
function _burnCopyCand(c, src) {
  c.pos.copy(src.pos);
  c.quat.copy(src.quat);
  c.nrm.copy(src.nrm);
  c.r = src.r;
  c.seed = src.seed;
  c.power = src.power;
  c.puffs = src.puffs;
  c.bend = src.bend;
  c.dist = src.dist;
}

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
    this.getCamWorld = opts.getCamWorld;           // 相机世界坐标（f64，仅逻辑判定用）
    // 渲染相机帧：anchor=飞船世界坐标(f64) + xyz=相机相对飞船小偏移；渲染定位必须两段减法
    this.getCamRender = opts.getCamRender || (() => {
      const c = this.getCamWorld();
      return { ax: c.x, ay: c.y, az: c.z, x: 0, y: 0, z: 0 };
    });
    this.getShipQuat = opts.getShipQuat;           // 玩家姿态
    this.getShipVel = opts.getShipVel || (() => [0, 0, 0]);   // 玩家世界速度
    this.aiShips = opts.aiShips || [];
    this.audio = opts.audio;
    this.onBanner = opts.onBanner || (() => {});
    this.canFire = opts.canFire || (() => true);
    this.isInteriorView = opts.isInteriorView || (() => false);
    this.onTargetDestroyed = opts.onTargetDestroyed || (() => {});
    this.onBeforeExplode = opts.onBeforeExplode || (() => {});
    this.onPlayerDestroyed = opts.onPlayerDestroyed || (() => {});
    // AI 舰着火前回调（把实例化渲染的舰从批次摘出，火斑画在舰体材质上才会被渲染）
    this.onHullBurn = opts.onHullBurn || (() => {});
    // AI 舰火斑自然熄灭后回调（放回实例批次）
    this.onHullBurnExpire = opts.onHullBurnExpire || (() => {});
    this.playerDead = false;                       // 本舰已被摧毁
    // 玩家专属警报状态（只对玩家飞船触发）
    this.redAlertOn = false;                       // R 键 / 通信菜单的红色警报开关
    this._alert = {
      lastHitAt: -1e9,        // 最近一次玩家被命中的墙钟时间（ms）
      shieldStage: 0,         // 护盾已跨过的 20% 档数（0..5）
      enemyNear: false,       // 40 km 内是否有敌舰（黄色警报已响、尚未清空）
      hullLoopOn: false,      // 舰体 < 40% 持续警报是否在响
      nextScanAt: 0,          // 敌舰距离扫描节流（ms）
    };

    this.lock = null;                              // 已锁定目标
    this.lockAnim = null;                          // 锁定动效 { ship, t, dur }
    // 是否允许锁定友舰（永久设置，存 localStorage）：关闭后点友舰既不锁定也不出锁定特效，防误伤
    this.allowLockFriendly = (() => {
      try { return localStorage.getItem('allowLockFriendly') !== '0'; } catch { return true; }
    })();
    // 强制友军交火（仅调试面板可开，默认关、不持久化）：开火前与伤害结算两层都看它
    this.allowFriendlyFire = false;
    this.time = 0;
    // 游戏内并发光束上限（永久设置，存 localStorage）：实际发射数 = min(本值, 编辑器上限, 可用发射位)
    this.salvoLimit = (() => {
      try { return Math.max(1, Math.round(Number(localStorage.getItem('salvoLimit')) || 1)); } catch { return 1; }
    })();
    // 手动瞄准：不需要锁定，鼠标位置即武器指向
    this.manualAim = false;
    this.manualPoint = new Vector3(0, 0, -30000);
    this.manualAimShip = null;          // 手动瞄准光标当前指到的舰（用于牵引光束）
    // 舰体预采样命中点判定：每帧同一目标的护盾椭球相交结果只算一次（多束齐射共享）
    this._frameSeq = 0;
    this._hullAimCache = null;
    this._beamHitPoint = new Vector3();
    this.mouse = { x: window.innerWidth * 0.5, y: window.innerHeight * 0.5 };
    this._manualRay = new Raycaster();
    this._manualNdc = { x: 0, y: 0 };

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
    this.phaserHeld = false;   // 按住空格：冷却结束自动再开火
    this.beamOrigin = new Vector3();
    this.beamAimDir = new Vector3(0, 0, 1);      // 当前瞄准方向（转速受限，会落后于目标）
    this.beamHit = true;                         // 本轮实际光束是否扫到目标
    this.halfSpread = halfSpreadAngle(this.hullWidth_m, Math.max(...ring.radii));

    this.beam = new PhaserBeam({ width: 8, duration: 1.15 });
    this.beam.setStyle(this.def.phaser.beam_style);
    this.beam.setPulse(this.def.phaser.pulse);
    this.beam.setColor(this.def.phaser.color);
    this.fx.scene.add(this.beam);
    // 鱼雷光效固定尺寸：不随距离或舰体尺寸放大
    this.torpedoes = new TorpedoPool(10, 40, this.def.torpedo.color);
    this.fx.scene.add(this.torpedoes);
    // 鱼雷/舰船共用的爆炸特效池（8 层粒子，尺寸/数量随倍率自适应，不用 group.scale）
    this.boomFx = new ExplosionPool({ parent: this.fx.scene, count: 10 });
    // 相位炮命中瞬间：爆闪 / 撞击光团（单层 Sprite，1 次 draw call）
    this.hitFlashFx = getPhaserHitFlashFx(this.fx);
    // 舰体统一燃烧斑（外圈焦黑 + 中心火焰）往外冒的烟柱粒子（fx 场景全局共享池，最多 170 根）
    this.burnSmoke = getBurnSmokeFx(this.fx);
    // 开局就把玩家舰的“带燃烧节点的节点材质”建好并编译（同一套节点图，其他舰通用，首次着火不卡一下）
    try { prewarmHullBurn(this.shipRoot, this.def.length_m ?? 300); } catch { /* 预热失败不影响主流程 */ }
    this._impactAcc = 0;
    this._hitKey = {};            // 持续命中光团的稳定 key（一门炮一个持续光团，不重复叠闪）
    this.torpedoes.onBurst = (at, dir, vel) => {
      const cr = this.getCamRender?.();
      // 爆炸继承被命中舰的速度：目标高速航行时爆炸跟着舰走，不会留在原地被甩飞
      this.boomFx.burst(at, 20, cr ? [cr.x, cr.y, cr.z] : null, vel);
    };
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

    // 相位炮状态机：idle → firing（齐射，按并发间隔逐束点亮）→ cooldown
    this.phase = 'idle';
    this.phaseT = 0;
    this.salvoK = 1;        // 本轮齐射光束数
    this.salvoK = 1;        // 本轮齐射光束数
    this.shots = [];        // 本轮各束槽位状态（每束独立充能/开火计时）
    this._salvoBeams = [];  // 并发时每束一个 PhaserBeam 实例
    this.fireAngle = 0;
    this.fireTarget = new Vector3();
    this.activeIndex = 0;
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

    // ---------------- 隐形（X 键）
    // 只有编辑器里勾选「隐形装置」的舰型才生效；过渡时长 = 开关音效的实际长度。
    this.cloak = {
      capable: this.def.cloak?.capable === true,
      want: false,          // 期望状态：true = 隐形
      level: 0,             // 0 完全可见 → 1 完全隐形
      phase: 'idle',        // idle | engaging | disengaging
      t: 0,
      duration: 0,
      transition: 0,        // 过渡强度 0..1（中间最高，驱动舰体扭曲）
    };
    this._cloakMats = [];
    this._cloakHidesOn = false;  // 火斑/焦痕等贴片：隐形时整体隐藏
    // 位移峰值 = 舰长 × 该比例（定稿 1%）
    this.cloakDispScale = 0.01;
    // 波形速度倍数（定稿 1.6×）
    this.cloakWaveSpeed = 1.6;
    this._cloakGeom = null;      // { length_m }：波形按舰长算波长 / 位移幅度
    // 隐形期间驱动舰体「顶点扭曲 + 斑驳透明度」的共享 uniform
    this._cloakU = null;
    if (this.cloak.capable) {
      this._cloakU = {
        time: uniform(0), warp: uniform(0), opacity: uniform(1), amp: uniform(0),
        // 世界(场景) ↔ 舰体坐标系：让所有网格用同一个"舰长方向"取相位，
        // 且位移方向固定在舰体坐标系里（不跟着各网格自己的法线走）
        shipInv: uniform(new Matrix4()),
        shipMat: uniform(new Matrix4()),
      };
      this._cloakMats = this._collectCloakMaterials();
      // 提前打开 transparent：避免过渡第一帧才重编译管线造成卡顿
      for (const m of this._cloakMats) {
        m.mat.transparent = true;
        m.mat.needsUpdate = true;
      }
    }
    // 玩家护盾/舰体 HP（敌舰攻击时结算；绝对值，与最大血量无关）
    this.playerHealth = {
      shield: this.def.health?.shield ?? 10000,
      hull: this.def.health?.hull ?? 10000,
    };
    this.playerMaxHealth = { ...this.playerHealth };
    // 护盾开关：所有飞船进入场景默认开启；升降护盾各需 shieldToggleDuration 秒（真实时间）
    this.shieldToggleDuration = 4.0;
    const pShieldOk = (this.playerHealth.shield ?? 0) > 0;
    this.playerShieldPower = { want: pShieldOk, level: pShieldOk ? 1 : 0, active: pShieldOk };
    this.aiShieldPower = new Map();
    this.aiShields = new Map();
    this.aiHealth = new Map();
    this.aiMaxHealth = new Map();
    for (const s of this.aiShips) this.registerAiShip(s);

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
      manualReticle: document.getElementById('manual-reticle'),
      targetPanel: document.getElementById('target-panel'),
      tpName: document.getElementById('tp-name'),
      tpDist: document.getElementById('tp-dist'),
      tpShield: document.getElementById('tp-shield'),
      tpHull: document.getElementById('tp-hull'),
      tpShieldNum: document.getElementById('tp-shield-num'),
      tpHullNum: document.getElementById('tp-hull-num'),
      pulse: document.getElementById('hud-pulse'),
      shieldRow: document.getElementById('hud-shield-row'),
      shieldDots: document.getElementById('hud-shield-dots'),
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
    this._playerBurn = 0;         // 玩家舰体已生成的燃烧斑数量（护盾破后每掉 20% 加一个，最多 5 个）
    this._burning = new Map();    // 正在燃烧的舰：frame -> { length_m, velFn }（驱动燃烧爆炸特效）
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
    this.audio?.setLoop('redAlertLoop', false);
    this._alert.hullLoopOn = false;
    this.clearLock();
    this.manualAim = false;
    this.el.manualReticle?.classList.remove('show');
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
    // 兜底：地图里没有、但仍挂在舰体上的护盾特效也清掉
    for (const s of this.aiShips) {
      for (const child of [...s.group.children]) {
        if (isShieldFx(child)) s.group.remove(child);
      }
    }
    this.aiHealth.clear();
    this.aiMaxHealth.clear();
    this.boomFx.dispose();
    for (const e of this.explosions) e.dispose();
    this.explosions.length = 0;
    clearHullBurns(this.shipRoot);
    this.burnSmoke?.hideAll();
    this._burning.clear();
    this._playerBurn = 0;
    // 隐形：恢复舰体材质原状（扭曲/透明节点归零，材质回到不透明）
    if (this._cloakU) {
      this._cloakU.warp.value = 0;
      this._cloakU.opacity.value = 1;
    }
    for (const m of this._cloakMats) {
      m.mat.opacity = m.opacity;
      m.mat.transparent = m.transparent;
      m.mat.needsUpdate = true;
    }
    this._cloakMats.length = 0;
    this._cloakHidesOn = false;
    this.shipRoot.traverse((o) => { if (o.userData?.noFragment) o.visible = true; });
  }

  // ---------------------------------------------------------------- 隐形
  /**
   * 收集玩家舰体材质：克隆后给每份材质注入隐形节点——
   *  - positionNode：沿法线的流动噪声位移，过渡时舰体轮廓和表面被强烈扭动；
   *  - opacityNode：斑驳的透明度噪声，让"变透明"本身也在抖动，而不是整体均匀变淡。
   * 克隆的原因：同型 AI 舰可能和玩家共用材质（ShipInstancer 直接用舰体网格材质），
   * 不克隆的话玩家一隐形，全队同型舰会跟着扭曲/变透明。
   */
  _collectCloakMaterials() {
    const length_m = this.def.length_m ?? 300;
    // 波形相位和位移都在"舰体坐标系（米）"里算，这里只记舰长
    this._cloakGeom = { length_m };

    const out = [];
    const clones = new Map();
    this.shipRoot.traverse((o) => {
      if (!o.isMesh || !o.geometry) return;
      // 燃烧斑/焦痕等贴片不是舰壳：不参与扭曲，隐形时由 _updateCloak 统一隐藏
      if (o.userData?.noFragment) return;
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      const next = mats.map((m) => {
        if (!m || !m.isMeshStandardMaterial) return m;
        let c = clones.get(m);
        if (!c) {
          c = m.clone();
          c.userData = { ...(c.userData ?? {}), cloakHull: true };
          const nodes = this._makeCloakNodes();
          c.positionNode = nodes.position;
          c.opacityNode = nodes.opacity;
          // 舰体已经有火斑/焦痕的话，保留损伤节点（clone 不会自动带过去）
          if (m.colorNode) c.colorNode = m.colorNode;
          if (m.emissiveNode) c.emissiveNode = m.emissiveNode;
          if (m.roughnessNode) c.roughnessNode = m.roughnessNode;
          if (m.metalnessNode) c.metalnessNode = m.metalnessNode;
          clones.set(m, c);
          out.push({ mat: c, opacity: c.opacity, transparent: c.transparent });
        }
        return c;
      });
      if (Array.isArray(o.material)) o.material = next;
      else o.material = next[0];
    });
    return out;
  }

  /**
   * 隐形节点：整艘船作为一个整体的行波（不是逐点小噪声）。
   * 用 shipRoot 逆矩阵把顶点换算回舰体坐标系，沿舰长方向叠两道波：
   *  - 前后向波：沿舰体"上"方向上下弯折（整舰一个波长）；
   *  - 左右向波：沿舰体"侧"方向左右摆动（波长更密、相位错开）。
   * 两道波的位移方向都固定在舰体坐标系里，所有网格（含内外壳/重叠层）一起动，
   * 不会出现"两层波幅相反"或零件比例错位。
   * 幅度由 u.amp（定稿 1% 舰长）控制，u.warp 控制过渡强度。
   */
  _makeCloakNodes() {
    const u = this._cloakU;
    const length_m = this._cloakGeom?.length_m ?? (this.def.length_m ?? 300);
    const TAU = Math.PI * 2;
    const L = Math.max(1, length_m);
    const pShip = u.shipInv.mul(vec4(positionWorld, 1.0)).xyz;
    const amp = u.amp.mul(u.warp);
    // 波 1：前后向，整舰上下弯折
    const sVert = sin(pShip.z.mul(TAU / L).sub(u.time.mul(2.8))).mul(amp);
    // 波 2：左右向，波长更密、相位错开，整舰左右摆
    const sLat = sin(pShip.z.mul(TAU * 1.7 / L).sub(u.time.mul(2.2)).add(1.6))
      .mul(amp).mul(0.8);
    // 位移方向固定在舰体坐标系里，再换算回各网格局部空间。
    // 不按各自法线位移：否则外壳正面/反面（以及重叠加厚的网格）会朝相反方向动，
    // 看起来就像两层波幅相反的波。
    const offsetWorld = u.shipMat.mul(vec4(sLat, sVert, 0, 0)).xyz;
    const offsetLocal = modelWorldMatrixInverse.mul(vec4(offsetWorld, 0)).xyz;
    const position = positionLocal.add(offsetLocal);

    // 透明度就是整体均匀渐隐：不随波形做明暗条带，避免看起来像"闪"
    const opacity = u.opacity;
    return { position, opacity };
  }

  /** X 键：开关隐形（过渡中忽略输入）。返回切换后的期望状态 */
  toggleCloak() {
    const c = this.cloak;
    if (!c?.capable) {
      this.onBanner(L('本舰没有隐形装置', 'No cloaking device installed'));
      return false;
    }
    if (this.playerDead || c.phase !== 'idle') return c.want;
    c.want = !c.want;
    c.phase = c.want ? 'engaging' : 'disengaging';
    c.t = 0;
    const key = c.want ? 'cloakOn' : 'cloakOff';
    // 过渡时长严格取音效长度（音频没加载到时按素材时长兜底）
    c.duration = this.audio?.clipDuration?.(key, c.want ? 2.23 : 2.45)
      ?? (c.want ? 2.23 : 2.45);
    this.audio?.play(key, 0.9, 0.01);
    this.onBanner(c.want ? L('隐形启动', 'Cloaking engaged') : L('隐形解除', 'Cloak disengaged'));
    return c.want;
  }

  /** 接近完全隐形：敌舰 AI 看不到玩家，就不会再把它当目标 */
  get playerHidden() {
    return !!this.cloak?.capable && this.cloak.level >= 0.8;
  }

  /** 每帧推进隐形过渡：舰体透明度 + 表面/轮廓扭曲强度 */
  _updateCloak(dt) {
    const c = this.cloak;
    if (!c?.capable) return;
    if (c.phase !== 'idle') {
      c.t += dt;
      const p = c.duration > 0 ? Math.min(1, c.t / c.duration) : 1;
      const e = p * p * (3 - 2 * p);            // smoothstep：慢慢变透明
      c.level = c.phase === 'engaging' ? e : 1 - e;
      c.transition = Math.sin(Math.PI * p);     // 中间最强、两端归零
      if (p >= 1) {
        c.level = c.want ? 1 : 0;
        c.transition = 0;
        c.phase = 'idle';
      }
    }
    // 驱动舰体材质上的隐形节点：扭曲强度在过渡中间最强，透明度平滑归零
    const u = this._cloakU;
    if (u) {
      // 室内（驾驶舱）视角不做任何隐形视觉特效：座舱保持正常，只在室外才显示舰体扭曲/渐隐
      const interior = this.isInteriorView() === true;
      // 波形时间按速度倍数推进，两道波一起变快/变慢
      u.time.value += dt * Math.max(0, this.cloakWaveSpeed);
      // 扭曲强度只跟随过渡曲线，不再叠高频抖动（抖动会看成亮度在闪）
      u.warp.value = interior ? 0 : c.transition;
      // 位移幅度（米，舰体坐标系）
      const g = this._cloakGeom;
      if (g) u.amp.value = Math.max(0, this.cloakDispScale) * g.length_m;
      // 舰体 ↔ 场景的矩阵：所有网格共用同一个"舰长方向"取相位，位移方向也统一
      u.shipMat.value.copy(this.shipRoot.matrixWorld);
      u.shipInv.value.copy(this.shipRoot.matrixWorld).invert();
      // 完全隐形保留 5% 残影，玩家自己还能看到舰体位置；室内视角恒为 1
      u.opacity.value = interior ? 1 : 1 - 0.95 * c.level;
      // 火斑画在舰体材质里：跟着舰体一起压暗，避免隐形舰上只剩一团火
      setHullBurnDim(this.shipRoot, u.opacity.value);
      // 火斑/焦痕等贴片：开始隐形就整体藏掉，避免只剩一团火浮在空中（室内视角不藏）
      const hide = !interior && c.level > 0.02;
      if (hide !== this._cloakHidesOn) {
        this._cloakHidesOn = hide;
        this.shipRoot.traverse((o) => {
          if (o.userData?.noFragment) o.visible = !hide;
        });
      }
    }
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
    return this.phase === 'firing'
      || this.impacts.length > 0
      || this.torpedoes.units.some((u) => u.state !== 'idle');
  }

  // ---------------------------------------------------------------- 目标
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

  /** 光标处的飞船（只用于点击命中，不做任何悬停反馈） */
  _pickShipAt(x, y) {
    let best = null;
    let bestD = Infinity;
    for (const s of this.aiShips) {
      const p = this._projectScenePoint(s.group.position);
      if (!p) continue;
      const dist = Math.hypot(s.group.position.x, s.group.position.y, s.group.position.z);
      const r = this._screenRadius(s, dist) + 10;
      const d = Math.hypot(p.x - x, p.y - y);
      if (d <= r && d < bestD) { best = s; bestD = d; }
    }
    return best;
  }

  // ---------------------------------------------------------------- 手动瞄准
  /** 鼠标位置：手动瞄准时圆环立刻跟到光标，方向下一帧按射线刷新 */
  onPointerMove(x, y) {
    this.mouse.x = x;
    this.mouse.y = y;
    if (this.manualAim) this._placeManualReticle();
  }

  /** 开关手动瞄准（N 键 / 武器菜单）：开启时解除锁定，武器直接朝光标方向射击 */
  toggleManualAim(on = !this.manualAim) {
    this.manualAim = !!on;
    this._shieldLock = null;
    if (this.manualAim) {
      this.clearLock();
      this._updateManualAim();
      this.el.manualReticle?.classList.add('show');
    } else {
      this.manualAimShip = null;
      this.el.manualReticle?.classList.remove('show');
    }
    this._refreshHud();
    return this.manualAim;
  }

  _placeManualReticle() {
    const el = this.el.manualReticle;
    if (!el) return;
    el.style.left = `${this.mouse.x}px`;
    el.style.top = `${this.mouse.y}px`;
  }

  /**
   * 每帧：瞄点 = 光标射线的真实落点（打到护盾就落在护盾表面，否则 30 km 处）。
   * 不吸附飞船：炮口方向永远就是光标方向。
   */
  _updateManualAim() {
    if (!this.manualAim) return;
    this._placeManualReticle();
    this._manualNdc.x = (this.mouse.x / window.innerWidth) * 2 - 1;
    this._manualNdc.y = -(this.mouse.y / window.innerHeight) * 2 + 1;
    this._manualRay.setFromCamera(this._manualNdc, this.camera);
    const o = this._manualRay.ray.origin;
    const d = this._manualRay.ray.direction;
    // 不限距离：远处的舰只要被光标射线扫到护盾，瞄点就落在它上面
    const hit = this._firstShieldHit(o, d, Infinity, this.manualPoint);
    this.manualAimShip = (hit && !hit.dead) ? hit : null;
    if (!hit) {
      this.manualPoint.copy(o).addScaledVector(d, 30000);
    } else if (this._useHullAim(hit)) {
      // 目标护盾掉了 / 双方护盾椭球相交：手动瞄准也改落舰体表面预采样点（离本舰最近的最近点）
      const hp = this._hullAimPoint(hit, this.shipRoot.position);
      if (hp) this.manualPoint.copy(hp);
    }
  }

  /**
   * 射线 o + d·t（d 为单位向量）与某舰护盾椭球的首个交点参数。
   * 编辑器标定的护盾椭球就是命中判定体，与护盾血量无关。
   */
  _shieldRayT(ship, o, d, maxT) {
    if (!ship?.group) return -1;
    // 不可见的舰（远在别的星系/已离场）不参与命中：它们的世界位置仍在很远处，
    // 按可见性过滤可避免"打中看不见的东西"
    if (!ship.group.visible) return -1;
    const sh = ship.def?.shield ?? this.def.shield;
    const r = sh.radius ?? [1, 1, 1];
    const q = ship.group.quaternion;
    _sCenter.set(...(sh.center ?? [0, 0, 0])).applyQuaternion(q).add(ship.group.position);
    _sInvQ.copy(q).invert();
    _sO.subVectors(o, _sCenter).applyQuaternion(_sInvQ);
    _sD.copy(d).applyQuaternion(_sInvQ);
    const ox = _sO.x / Math.max(1e-6, r[0]);
    const oy = _sO.y / Math.max(1e-6, r[1]);
    const oz = _sO.z / Math.max(1e-6, r[2]);
    const dx = _sD.x / Math.max(1e-6, r[0]);
    const dy = _sD.y / Math.max(1e-6, r[1]);
    const dz = _sD.z / Math.max(1e-6, r[2]);
    const a = dx * dx + dy * dy + dz * dz;
    if (a < 1e-12) return -1;
    const b = 2 * (ox * dx + oy * dy + oz * dz);
    const c = ox * ox + oy * oy + oz * oz - 1;
    const disc = b * b - 4 * a * c;
    if (disc < 0) return -1;
    const sq = Math.sqrt(disc);
    let t = (-b - sq) / (2 * a);
    if (t < 0) t = (-b + sq) / (2 * a);
    // 容差：瞄点本身就在护盾表面时，浮点误差可能让 t 略大于线段长度
    if (t >= 0 && t <= maxT + 1e-3) return t;
    // 起点已在椭球内部，且射线终点（如舰体预采样点）在出射点之前：仍算命中本舰护盾，
    // 否则双方护盾椭球重叠、发射口落在对方椭球里时，手动光束/鱼雷会判成打空（不结算伤害）
    if (c < 0 && maxT > 0) return 0;
    return -1;
  }

  /** 一条射线最先穿过的护盾所在舰（命中点写入 out），没打到返回 null */
  _firstShieldHit(o, d, maxT, out) {
    let best = null;
    let bestT = maxT;
    for (const s of this.aiShips) {
      const t = this._shieldRayT(s, o, d, bestT);
      if (t >= 0) { best = s; bestT = t; }
    }
    if (!best) return null;
    if (out) out.copy(o).addScaledVector(d, bestT);
    return best;
  }

  /** 手动瞄准的相位光束实际穿过哪艘舰的护盾；命中点写入 this._beamHitPoint */
  _manualBeamHit() {
    _aimDir.subVectors(this.fireTarget, this.beamOrigin);
    const len = _aimDir.length();
    if (len < 1e-6) return null;
    _aimDir.multiplyScalar(1 / len);
    return this._firstShieldHit(this.beamOrigin, _aimDir, len, this._beamHitPoint);
  }

  /** 当前武器瞄准的锚点（场景坐标）：手动模式优先光标，否则锁定目标 */
  _aimAnchor(out) {
    if (!this.manualAim && this.lock?.group) return out.copy(this.lock.group.position);
    return out.copy(this.manualPoint);
  }

  /** 武器瞄点：手动瞄准 = 光标射线落点（本轮已锁定护盾点时维持该点）；锁定 = 目标护盾表面本轮锁定命中点 */
  _aimPointFor(from) {
    if (this.manualAim) {
      const ls = this._shieldLock?.ship;
      if (ls?.group && !this._useHullAim(ls)) {
        return resolveShieldAimLocal(this._shieldLock.local, ls.group.position, ls.group.quaternion);
      }
      return this.manualPoint.clone();
    }
    const ship = this.lock;
    if (ship?.group) {
      // 护盾掉了 / 双方护盾椭球相交：仍走原有「离发射点最近的舰体表面预采样点」，不受本轮锁定影响
      if (this._useHullAim(ship)) return this._hullAimPoint(ship, from);
      // 本轮开火瞬间取定的护盾表面点：之后只随目标舰刚体运动，不再重新求最近点
      if (this._shieldLock?.ship === ship) {
        return resolveShieldAimLocal(this._shieldLock.local, ship.group.position, ship.group.quaternion);
      }
      return this._shieldSurfacePoint(ship, from);
    }
    return this.manualPoint.clone();
  }

  /** 锁定目标并播放一次四角框内缩动效（约 1 秒，播完不留标记） */
  lockTarget(target) {
    this.lock = target;
    this._shieldLock = null;   // 新一轮锁定：护盾命中点在下次开火瞬间重新取定
    this.lockAnim = { ship: target, t: 0, dur: 1.0 };
    this._refreshHud();
  }

  /** 鼠标点击：命中飞船则锁定，返回 true（不触发相机拖拽） */
  handleClick(x, y) {
    if (this.manualAim) return false;     // 手动瞄准不需要锁定
    const target = this._pickShipAt(x, y);
    if (target) {
      // 关闭「锁定友舰」时：点友舰不锁定、也不播锁定特效（防误伤）；消费掉这次点击
      if (target.def?.role !== 'enemy' && !this.allowLockFriendly) return true;
      this.lockTarget(target);
      return true;
    }
    return false;
  }

  /** 设置「允许锁定友舰」并永久保存 */
  setAllowLockFriendly(v) {
    this.allowLockFriendly = !!v;
    try { localStorage.setItem('allowLockFriendly', this.allowLockFriendly ? '1' : '0'); } catch { /* 忽略 */ }
    if (!this.allowLockFriendly && this.lock && this.lock.def?.role !== 'enemy') this.clearLock();
    this._refreshHud();
  }

  /** 设置「强制友军交火（测试）」：默认关，不持久化 */
  setAllowFriendlyFire(v) {
    this.allowFriendlyFire = !!v;
    this._refreshHud();
  }

  /** 设置游戏内并发光束上限并永久保存 */
  setSalvoLimit(v) {
    this.salvoLimit = Math.max(1, Math.min(16, Math.round(Number(v) || 1)));
    try { localStorage.setItem('salvoLimit', String(this.salvoLimit)); } catch { /* 忽略 */ }
    this._refreshHud();
  }

  /** 当前舰可实际打出的并发上限（受编辑器配置与发射点数量限制） */
  maxSalvo() { return this._salvoMax(); }

  clearLock() {
    this.lock = null;
    this._shieldLock = null;
    this.lockAnim = null;
    this.el.reticle?.classList.remove('show');
    this._refreshHud();
  }

  // ---------------------------------------------------------------- 相位炮
  /** 目标方向落到环上的角度（每帧重算） */
  _targetAngle() {
    this.ring.getWorldQuaternion(_q);
    this.ring.getWorldPosition(_c);
    return targetAngleOnRing(_q, _c, this._aimAnchor(_anchor));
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

  /** 某束光束的当前发射点（场景坐标）：点亮后按锁定的舰体局部点随舰体刚体运动 */
  _beamOriginOf(shot, out) {
    if (shot?.localOrigin) return out.copy(shot.localOrigin).applyMatrix4(this.shipRoot.matrixWorld);
    return out.copy(shot?.origin ?? this.beamOrigin);
  }

  /** 护盾是否生效：血量 > 0 且已展开（手动降下/展开中未完成都视为没有护盾） */
  _shieldAlive(ship) {
    const h = this.aiHealth.get(ship);
    if (!h || h.shield <= 0) return false;
    const st = this.aiShieldPower.get(ship);
    return st ? st.active : true;
  }

  /** 玩家护盾是否生效（供 AI/战役判定：关闭时与护盾被打掉完全一致） */
  isPlayerShieldUp() {
    return !!(this.playerShieldPower?.active && (this.playerHealth?.shield ?? 0) > 0);
  }

  /** 指定 AI 舰护盾是否生效 */
  isAiShieldUp(ship) {
    const h = this.aiHealth.get(ship);
    if (!h || h.shield <= 0) return false;
    const st = this.aiShieldPower.get(ship);
    return st ? st.active : true;
  }

  /** 玩家护盾开关状态快照（给 HUD / 快捷键提示用） */
  getPlayerShieldStatus() {
    const st = this.playerShieldPower;
    const hp = this.playerHealth?.shield ?? 0;
    const want = !!st?.want;
    const level = clamp(st?.level ?? 0, 0, 1);
    const active = !!st?.active && hp > 0;
    let phase = 'off';
    if (hp <= 0) phase = 'off';
    else if (want && active && level >= 1) phase = 'on';
    else if (!want && level <= 0) phase = 'off';
    else phase = want ? 'raising' : 'lowering';
    return { want, level, active, phase };
  }

  /** 读档/回滚后按当前血量重置护盾开关状态：血量 > 0 一律默认展开，血量归零则关闭 */
  resetShieldPowerFromHealth() {
    const apply = (st, sh, hp) => {
      const ok = (hp?.shield ?? 0) > 0;
      if (st) { st.want = ok; st.level = ok ? 1 : 0; st.active = ok; }
      if (sh) {
        sh.down = !ok;
        if (!ok && sh.bubble?.visible) sh.clearSpots?.();
      }
    };
    apply(this.playerShieldPower, this.playerShield, this.playerHealth);
    for (const [ship, sh] of this.aiShields) {
      let st = this.aiShieldPower.get(ship);
      if (!st) {
        st = { want: true, level: 1, active: true };
        this.aiShieldPower.set(ship, st);
      }
      apply(st, sh, this.aiHealth.get(ship));
    }
    this._refreshHud?.();
  }

  /** 切换玩家护盾开关（升降各 4 秒，完成才真正生效/失效；当前未绑定按键，供快捷键调用） */
  togglePlayerShield() {
    const st = this.playerShieldPower;
    const h = this.playerHealth;
    if (!st || !h || this.playerDead) return false;
    if (this.playerDead || h.hull <= 0) return false;
    if (h.shield <= 0) {
      this.onBanner?.(L('护盾已损毁 · 无法展开', 'Shields destroyed · cannot raise'));
      this._refreshHud();
      return false;
    }
    st.want = !st.want;
    if (st.want) {
      this.onBanner?.(L('护盾展开中 · 约 4 秒', 'Raising shields · ~4 s'));
    } else {
      this.onBanner?.(L('护盾降下中 · 约 4 秒', 'Lowering shields · ~4 s'));
    }
    this._refreshHud();
    return true;
  }

  /** 推进护盾开关进度（真实 dt）：展开完成才生效；降下完成才失效 */
  _updateShieldPower(dt) {
    const step = Math.max(0, dt) / Math.max(0.1, this.shieldToggleDuration);
    const advance = (st, hp) => {
      if (!st || !hp) return;
      if (hp.shield <= 0) {
        st.want = false; st.level = 0; st.active = false;
        return;
      }
      const target = st.want ? 1 : 0;
      if (st.level < target) {
        st.level = Math.min(target, st.level + step);
        if (st.level >= 1 - 1e-9) { st.level = 1; st.active = true; }
      } else if (st.level > target) {
        st.level = Math.max(target, st.level - step);
        if (st.level <= 1e-9) { st.level = 0; st.active = false; }
      }
    };
    const syncFx = (sh, active, hp) => {
      if (!sh) return;
      const up = !!active && (hp?.shield ?? 0) > 0;
      if (up) {
        sh.down = false;
      } else if (!sh.down) {
        sh.down = true;
        sh.clearSpots();
      } else if (sh.bubble?.visible) {
        sh.clearSpots();
      }
    };

    const pst = this.playerShieldPower;
    const ph = this.playerHealth;
    const prevActive = !!pst?.active;
    advance(pst, ph);
    syncFx(this.playerShield, pst?.active, ph);
    if (pst && pst.active !== prevActive) {
      if (pst.active) this.onBanner?.(L('护盾已开启', 'Shields up'));
      else if (!pst.want) this.onBanner?.(L('护盾已关闭', 'Shields down'));
    }

    for (const [ship, sh] of this.aiShields) {
      const h = this.aiHealth.get(ship);
      let st = this.aiShieldPower.get(ship);
      if (!st) {
        const ok = (h?.shield ?? 0) > 0;
        st = { want: ok, level: ok ? 1 : 0, active: ok };
        this.aiShieldPower.set(ship, st);
      }
      advance(st, h);
      syncFx(sh, st.active, h);
    }
  }

  /** 编辑器标定的护盾椭球（场景坐标）：它既是视觉效果，也是命中判定体 */
  _shieldEllipsoid(ship) {
    const sh = ship.def?.shield ?? this.def.shield;
    const center = new Vector3(...(sh.center ?? [0, 0, 0]))
      .applyQuaternion(ship.group.quaternion)
      .add(ship.group.position);
    return { center, r: sh.radius ?? [1, 1, 1], q: ship.group.quaternion };
  }

  /**
   * 视觉光柱的延伸终点：实际瞄准/伤害判定仍用 this.fireTarget（护盾表面），
   * 只把可见光柱沿射线继续往前延伸进目标舰体，由舰体深度代理在模型表面遮挡截断。
   */
  _visualBeamEnd(origin, out) {
    let ship = null;
    if (this.manualAim) {
      _aimDir.subVectors(this.fireTarget, origin);
      const len = _aimDir.length();
      if (len >= 1e-6) {
        _aimDir.multiplyScalar(1 / len);
        ship = this._firstShieldHit(origin, _aimDir, len, null);
      }
    } else {
      ship = this.lock;
    }
    const e = ship?.group ? this._shieldEllipsoid(ship) : null;
    // 锁定/手动目标：护盾还在且不重叠 → 止于护盾表面；
    // 护盾掉/护盾椭球相交 → fireTarget 本身就是舰体表面预采样点（手动瞄准也会对齐到最近预采样点）
    if (ship && this._useHullAim(ship)) return out.copy(this.fireTarget);
    // 目标护盾还在：光柱止于护盾表面（fireTarget 即护盾表面瞄点），不再穿进舰体；
    // 护盾打掉后恢复原逻辑，沿射线延伸进舰体、由舰体表面遮挡截断。
    if (ship && this._shieldAlive(ship) && (this.lock === ship || this.manualAim)) {
      return out.copy(this.fireTarget);
    }
    return extendBeamEnd(origin, this.fireTarget, e, out);
  }

  /** 从 from 方向看椭球的表面点（沿中心放射投影，即朝向射手一侧的最近面） */
  _shieldSurfacePoint(ship, from) {
    const e = this._shieldEllipsoid(ship);
    const l = new Vector3().subVectors(from, e.center).applyQuaternion(e.q.clone().invert());
    const nx = l.x / Math.max(1e-6, e.r[0]);
    const ny = l.y / Math.max(1e-6, e.r[1]);
    const nz = l.z / Math.max(1e-6, e.r[2]);
    const len = Math.hypot(nx, ny, nz) || 1;
    return new Vector3(nx / len * e.r[0], ny / len * e.r[1], nz / len * e.r[2])
      .applyQuaternion(e.q).add(e.center);
  }

  /** 玩家自己的护盾椭球（场景相机相对坐标） */
  _playerShieldEllipsoid() {
    const sh = this.def.shield ?? {};
    const q = this.shipRoot.quaternion;
    const c = sh.center ?? [0, 0, 0];
    const center = new Vector3(c[0], c[1], c[2]).applyQuaternion(q).add(this.shipRoot.position);
    return { center, q, r: sh.radius ?? [1, 1, 1] };
  }

  /**
   * 是否需要改打舰体表面预采样点：
   * 1) 目标护盾已掉（血量归零）；2) 双方护盾椭球范围相交（还没实际碰撞停住），
   * 此时再瞄护盾轮廓会让光束反向，所以改打离发射点最近的舰体表面点。
   */
  _useHullAim(ship) {
    if (!ship?.group) return false;
    if (!this._shieldAlive(ship)) return true;
    // 同一帧内多束齐射/脉冲会反复问同一目标：缓存一次护盾椭球 GJK 结果，避免每束每帧重复算
    const cache = this._hullAimCache;
    if (cache && cache.seq === this._frameSeq && cache.ship === ship) return cache.val;
    const e = this._shieldEllipsoid(ship);
    const val = shieldsOverlap(this._playerShieldEllipsoid(), e);
    this._hullAimCache = { seq: this._frameSeq, ship, val };
    return val;
  }

  /** 舰体表面预采样点里离发射点最近的一个（场景坐标） */
  _hullAimPoint(ship, from) {
    const g = ship?.group;
    if (!g) return null;
    return nearestHullSurfacePoint(g, from, g.position, g.quaternion, new Vector3());
  }

  /** 武器瞄点：护盾在且不重叠时取护盾表面最近点；护盾掉了/护盾椭球相交时取舰体表面预采样最近点 */
  _weaponAimPoint(ship, from) {
    if (!ship?.group) return null;
    if (this._useHullAim(ship)) return this._hullAimPoint(ship, from);
    return this._shieldSurfacePoint(ship, from);
  }

  /**
   * 鱼雷瞄点：目标护盾椭球表面上「离发射口欧氏距离最近」的那一点。
   * 与相位炮用的 _shieldSurfacePoint（沿心放射投影）不同：椭球不是正球，
   * 放射投影点并不等于最近点，鱼雷要打最近点才最短最准。
   */
  _torpedoAimPoint(ship, from) {
    if (!ship?.group) return null;
    if (this._useHullAim(ship)) return this._hullAimPoint(ship, from);
    const e = this._shieldEllipsoid(ship);
    return closestPointOnEllipsoid(from, e.center, e.q, e.r, new Vector3());
  }

  /**
   * 锁定发射的提前量：鱼雷是直飞的，按"目标速度 × 鱼雷实际飞行时间"把瞄点前移，
   * 否则稍微在动的敌舰都会打空。
   * 场景是相机相对坐标（相机跟着玩家舰），所以要用目标相对玩家舰的速度。
   */
  _torpedoLeadPoint(ship, from, speed) {
    const base = this._torpedoAimPoint(ship, from);
    if (!base) return null;
    const tv = ship?.vel;
    if (!tv) return base;
    const pv = this.getShipVel?.() ?? [0, 0, 0];
    const rx = tv[0] - pv[0];
    const ry = tv[1] - pv[1];
    const rz = tv[2] - pv[2];
    const rv = Math.hypot(rx, ry, rz);
    if (rv < 0.5) return base;
    // 目标相对发射口：r(t) = r0 + rv·t。拦截时间 t 需满足 |r(t)| = 鱼雷 t 秒飞过的距离
    //（含出膛加速段）。不能做不动点迭代 base + rv·f(|p-from|)：目标迎面高速接近时
    // 迭代发散（t 越大瞄点越近、越近 t 又算得更大），瞄点会甩到玩家身后，
    // 鱼雷一发射就判定“已越过瞄点”而原地起爆 —— 锁定发射看起来瞬间命中。
    const r0x = base.x - from.x, r0y = base.y - from.y, r0z = base.z - from.z;
    const dist0 = Math.hypot(r0x, r0y, r0z);
    const g = (t) => Math.hypot(r0x + rx * t, r0y + ry * t, r0z + rz * t)
      - torpedoDistanceAt(t, speed);
    const r0dotrv = r0x * rx + r0y * ry + r0z * rz;
    const tClose = r0dotrv < 0 ? -r0dotrv / (rv * rv) : -1;   // 最近接近时刻
    // 采样找 g 的首个正→非正区间，再二分精化；时间点覆盖近距离加密到 40 s 上限
    const ts = [];
    for (let i = 1; i <= 48; i++) ts.push(0.02 * Math.pow(40 / 0.02, i / 48));
    if (tClose > 0 && tClose < 40) ts.push(tClose);
    ts.sort((a, b) => a - b);
    let t = 0;
    let prevT = 0;
    for (const cur of ts) {
      if (g(cur) <= 0) {
        let lo = prevT, hi = cur;
        for (let i = 0; i < 24; i++) {
          const mid = (lo + hi) * 0.5;
          if (g(mid) > 0) lo = mid; else hi = mid;
        }
        t = (lo + hi) * 0.5;
        break;
      }
      prevT = cur;
    }
    if (t <= 0) {
      // 追不上（目标比鱼雷快/横向错过）：迎面目标瞄最近接近点（仍在玩家前方），
      // 其余瞄当前护盾表面点，发射后的逐帧追踪会继续修正。
      t = tClose > 0 ? Math.min(tClose, 40) : 0;
    }
    if (t <= 0.01) return base;
    const x = base.x + rx * t, y = base.y + ry * t, z = base.z + rz * t;
    // 防御：瞄点必须仍在发射口视线前方，否则退回当前护盾表面点
    if ((x - from.x) * r0x + (y - from.y) * r0y + (z - from.z) * r0z <= 0) return base;
    return new Vector3(x, y, z);
  }

  /** 开火瞬间对准护盾表面（破盾后为中心）；之后转向受最大角速度限制 */
  _prepareBeamAim() {
    const aim = this._aimPointFor(this.beamOrigin);
    this.fireTarget.copy(aim);
    _aimDir.subVectors(aim, this.beamOrigin).normalize();
    this.beamAimDir.copy(_aimDir);
    this.beamHit = this._beamHitsTarget(this.fireTarget);
  }

  /** 瞄准方向每帧直接对准目标（取消相位炮转速限制） */
  _slewBeamAim(dt) {
    const aim = this._aimPointFor(this.beamOrigin);
    _aimDir.subVectors(aim, this.beamOrigin);
    const dist = _aimDir.length();
    if (dist < 1e-6) return;
    _aimDir.multiplyScalar(1 / dist);
    this.beamAimDir.copy(_aimDir);
    this.fireTarget.copy(aim);
  }

  /** 光束（发射点 -> 瞄准点）是否与目标护盾椭球相交 */
  _beamHitsTarget(aimPoint, ship = this.lock) {
    if (!ship?.group) return false;
    // 护盾掉/护盾椭球相交：瞄点就是舰体表面预采样点，不经过护盾椭球相交判定
    if (this._useHullAim(ship)) return true;
    const g = ship.group;
    g.updateWorldMatrix(true, false);
    const inv = _mat.copy(g.matrixWorld).invert();
    const o = _local.copy(this.beamOrigin).applyMatrix4(inv);
    const p = _c.copy(aimPoint).applyMatrix4(inv);
    const sh = ship.def?.shield ?? this.def.shield;
    const c = sh.center ?? [0, 0, 0];
    // 护盾椭球是固定的命中判定体，护盾打掉后不变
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
    if (!this.hasPhaser) { this.onBanner?.(L('未安装相位炮', 'Phasers not installed')); return; }
    if (!this.lock && !this.manualAim) {
      this.onBanner?.(L('未锁定目标 · 在视野中点击飞船即可锁定', 'No target · click a ship in view to lock'));
      return;
    }
    this.chargeSide = this._pickSide(this._aimAnchor(_anchor));
    this.activeSide = this.chargeSide;
    this.audio?.startPhaser();
    this._audioStopped = false;
    const k = this._salvoMax();
    // 每束一个槽位：准备（充能，时长取 phaser.prepare_s，默认 1 秒）→ 开火（时长取 phaser.duration_s，默认/最长 10 秒）；相邻两束的充能起点错开 concurrentGap_s
    // 关键：与原版一致——角度不冻结。每束只记「相对目标角的偏移」，每帧用实时
    // _targetAngle() 重新算实际角度，这样目标/自身姿态变化时光束会跟随，不会偏到背面。
    this.shots = [];
    // 与原版 firePhaser 一致：汇聚起点在开火这一刻按当时的 θ 固定下来（± halfSpread），
    // 之后只有终点（实时 θ）会变。这样两颗球的滑动轨迹和单束时完全相同。
    const theta0 = this._targetAngle();
    const halfSpread0 = (this.hullWidth_m / 3) / ringRadiusAt(this.ringRadii, theta0);
    // 准备时间必须在下面计算 startT 之前赋值：否则每次新建战斗系统（进场景/换舰）的第一炮
    // 会拿到 undefined，0 * undefined = NaN → startT=NaN → 首帧就点亮并立刻判 allDone，
    // 导致首炮没音效、光束端点不更新（位置不对）且整段时长都留在原地
    this.chargeDuration = this._prepareTime();
    for (let i = 0; i < k; i++) {
      // 环阵列模式：前一个汇聚完成（准备时间）后，下一个才开始汇聚 → startT = i * 准备时间
      // 发射点模式：没有环上汇聚，仍按 concurrentGap_s 错开
      const startT = this.emitterMode ? i * this._salvoGap() : i * this._prepareTime();
      const off0 = this._salvoOffsetAt(i, k, theta0, halfSpread0);
      const aim0 = theta0 + off0;
      const origin = new Vector3();
      if (this.emitterMode) {
        this._emitterScenePoint(this._pickEmitter(i), origin);
      } else {
        this._ringPointOn(this.chargeSide, aim0, origin);
      }
      this.shots.push({
        i,
        startT,
        origin,
        localOrigin: new Vector3(), // 点亮瞬间锁定的舰体局部发射点
        lit: false,
        aim0,                       // 开火时刻该束角度（固定）
        chargeStart: [aim0 + halfSpread0, aim0 - halfSpread0],
      });
    }
    // 以第一束的发射点初始化瞄准方向（后续每束点亮时重新对准）
    const first = this.shots[0];
    if (first) {
      // 新一轮射击开始：先清掉上一轮锁定的护盾点，让 _prepareBeamAim 按「此刻离发射点最近」重新取点
      this._shieldLock = null;
      this.beamOrigin.copy(first.origin);
      this._prepareBeamAim();
      // 本轮取定的护盾命中点（目标舰本地坐标），本轮所有光束维持同一点；
      // 护盾掉了 / 双方护盾椭球相交（改打舰体预采样点）时不锁定。
      if (this.manualAim) {
        const hs = this._manualBeamHit();
        if (hs?.group && !this._useHullAim(hs)) {
          this._shieldLock = {
            ship: hs,
            local: captureShieldAimLocal(this._beamHitPoint, hs.group.position, hs.group.quaternion),
          };
        }
      } else if (this.lock?.group && !this._useHullAim(this.lock)) {
        const g = this.lock.group;
        this._shieldLock = {
          ship: this.lock,
          local: captureShieldAimLocal(this.fireTarget, g.position, g.quaternion),
        };
      }
    }
    this.phase = 'charging';
    this.phaseT = 0;
    this.salvoK = k;
    this.onBanner?.(this.emitterMode
      ? L('相位炮充能…', 'Phasers charging…')
      : L('相位阵列汇聚…', 'Phaser array converging…'));
    this.balls.visible = true;
    this._refreshHud();
  }

  /** 第 i 束相对目标角的偏移量（弧度，给定 theta 与 halfSpread 时） */
  _salvoOffsetAt(i, k, theta, halfSpread) {
    return (i - (k - 1) / 2) * 2 * halfSpread;
  }

  /** 第 i 束相对目标角的偏移量（弧度，实时 theta） */
  _salvoOffset(i, k) {
    const theta = this._targetAngle();
    const a = (this.hullWidth_m / 3) / ringRadiusAt(this.ringRadii, theta);
    return (i - (k - 1) / 2) * 2 * a;
  }

  /** 准备时间（秒）：发射点/发射环汇聚到光束点亮的时间，读舰船配置 phaser.prepare_s，默认 1 秒 */
  _prepareTime() {
    const v = Number(this.def?.phaser?.prepare_s);
    return Math.max(0.05, Math.min(10, Number.isFinite(v) ? v : 1));
  }

  /** 齐射第 i 束的实时角度：当前目标角 + 该束偏移 */
  _salvoAngle(i, k = this.salvoK) {
    return this._targetAngle() + this._salvoOffset(i, k);
  }

  /** 本轮齐射可打出的最大光束数 = min(编辑器上限, 游戏内设置, 可用发射位) */
  _salvoMax() {
    const defCap = Math.max(1, Math.round(this.def.phaser?.maxConcurrent ?? 1));
    const want = Math.min(defCap, this.salvoLimit);
    // 环阵列：环上位置足够多，不设硬上限；发射点模式：发射点数量就是硬上限
    const avail = this.emitterMode ? Math.max(1, this.phaserEmitters.length) : 16;
    return Math.max(1, Math.min(want, avail));
  }

  /** 本轮齐射下一束的间隔（秒） */
  _salvoGap() {
    return Math.max(0.05, this.def.phaser?.concurrentGap_s ?? 0.5);
  }

  /**
   * 逐束推进（完整复刻原版单束流程，只把「一束」扩成 N 束错开）：
   * 每束独立计时 t = phaseT - startT；
   *   t ∈ [0, 1)        充能：汇聚球沿环滑向该束角度（_updateSalvoBalls 负责）
   *   t = 1             点亮：在该束固定角度取点，fire() 一束独立光束
   *   t ∈ [1, 1+beamDur) 持续：每帧按舰体当前位置重算发射点 + 追踪瞄准，setEndpoints
   *   t ≥ 1+beamDur     本束结束（让 PhaserBeam 自然淡出，若提前熄灭则 stopNow）
   * 全部光束结束后统一进 cooldown。
   */
  _updateSalvo(dt) {
    this.phaseT += dt;
    const chargeT = this._prepareTime();
    const beamDur = phaserBeamDuration(this.def);
    // 瞄准只推进一次（全局只有一份 beamAimDir/fireTarget），否则多束会让转速叠加。
    // 只要还有任意一束在亮（含淡出尾巴），就跟原版一样继续朝向目标。
    let anyFiring = false;
    for (const shot of this.shots) {
      if (shot.lit && shot.beam?.active > 0) { anyFiring = true; break; }
    }
    if (!anyFiring) this._impactAcc = 0;
    if (anyFiring && (this.lock || this.manualAim)) {
      // 发射点已锁定在舰体局部坐标：这里按舰体当前姿态恢复场景坐标，再按转向限速追目标
      const live = this.shots.find((s) => s.lit && s.beam?.active > 0);
      if (live) {
        this._beamOriginOf(live, _origin);
        live.origin.copy(_origin);
        this.beamOrigin.copy(_origin);
      }
      this._slewBeamAim(dt);
    }
    let allDone = true;
    let fxHit = null, fxShieldUp = false;
    for (const shot of this.shots) {
      const t = this.phaseT - shot.startT;
      if (t < chargeT) {
        // 环模式下，该束的汇聚起点在它「开始充能的那一刻」按当时目标角锁定（与原版单束一致）
        if (t >= 0 && !this.emitterMode && !shot.chargeLocked) {
          shot.chargeLocked = true;
          const th = this._targetAngle();
          const hs = (this.hullWidth_m / 3) / ringRadiusAt(this.ringRadii, th);
          const aimNow = th + this._salvoOffsetAt(shot.i, this.salvoK, th, hs);
          shot.chargeStart = [aimNow + hs, aimNow - hs];
        }
        allDone = false;
        continue;
      }
      // 点亮：在该束固定位置起光束
      if (!shot.lit) {
        shot.lit = true;
        this._lightSalvoBeam(shot);
      }
      const beam = shot.beam;
      if (!beam) continue;
      const bt = t - chargeT;          // 本束已点亮的时间
      if (beam.active > 0) {
        // 端点每帧重算（发射点按锁定局部点随舰体运动 / 终点落在护盾表面瞄点），直到光束完全消失。
        // 关键：淡出尾巴（bt >= beamDur）期间也要继续更新，否则舰体在动、相机在转时
        // 光束的 from/to 冻在旧坐标上——看着就是你拖视角时「光束留在原地没对上发射点」。
        this._beamOriginOf(shot, _origin);
        shot.origin.copy(_origin);
        this._visualBeamEnd(_origin, _beamVisEnd);
        beam.setEndpoints(_origin, _beamVisEnd, this.fireTarget);
      }
      if (bt < beamDur && beam.active > 0 && beam.arrived) {
        // 持续阶段（光束前沿飞到目标后才开始命中/脉冲）
        // 护盾受击光斑：命中则每帧保持连续
        let hitShip;
        let hitPoint = this.fireTarget;
        if (this.manualAim) {
          hitShip = this._manualBeamHit();
          if (hitShip) {
            hitPoint = this._useHullAim(hitShip) ? this.fireTarget : this._beamHitPoint;
          }
        } else {
          hitShip = this.lock;
          if (hitShip && !this._beamHitsTarget(hitPoint, hitShip)) hitShip = null;
        }
        const shieldUp = hitShip ? this._shieldAlive(hitShip) : false;
        const hullAim = hitShip ? this._useHullAim(hitShip) : false;
        if (hitShip && shieldUp && !hullAim) {
          this.aiShields.get(hitShip)?.beamHit(hitPoint, 0.9);
        }
        // 记录本帧命中点，循环结束后统一按固定间隔喷一团命中爆炸（多束齐射不会成倍加速）
        if (hitShip) {
          fxHit = hitShip;
          fxShieldUp = hullAim ? false : shieldUp;
          _impactPos.copy(hitPoint);
        }
        // 伤害脉冲：每束独立 0.22 秒
        shot.pulseT = (shot.pulseT ?? 0) + dt;
        if (shot.pulseT >= 0.22) {
          shot.pulseT = 0;
          this.beamOrigin.copy(shot.origin);
          this._pulseShield();
        }
      }
      // 本束仍在寿命内就算没结束。注意不能只看 beam.active：点亮这一帧 PhaserBeam
      // 还没 update（active 仍是 0），若因此判定「全部结束」就会当场进 cooldown，
      // 导致这一束的端点此后再不更新（拖视角时光束留在原地）、音效也被立刻切断。
      if (bt < beamDur || beam.active > 0) allDone = false;
      // 本束淡出结束后不 stopNow，由 PhaserBeam 自己收尾
    }
    // 相位炮命中：持续撞击光团（命中即亮、持续跟随命中点、亮度平滑呼吸，光束结束才渐隐；颜色同光束）
    if (fxHit && !fxHit.dead && _impactPos.lengthSq() < 1e26) {
      if (!fxShieldUp) {
        _impactPos.x += (_beamVisEnd.x - _impactPos.x) * 0.35;
        _impactPos.y += (_beamVisEnd.y - _impactPos.y) * 0.35;
        _impactPos.z += (_beamVisEnd.z - _impactPos.z) * 0.35;
      }
      const bw = Math.max(this.def.length_m * 0.014, 2.5);
      const cr = this.getCamRender?.();
      this.hitFlashFx.hold(
        this._hitKey,
        _impactPos,
        Math.max(2.4, bw * 1.05),
        this.def.phaser?.color ?? '#ffd66b',
        cr ? [cr.x, cr.y, cr.z] : null,
        fxHit.vel ?? fxHit.fleetVel ?? null,
      );
    }
    this._updateSalvoBalls(chargeT);
    if (allDone && !this._audioStopped) {
      this._audioStopped = true;
      this.audio?.stopPhaser();
      this._hideAllSalvoBalls();
    }
    if (allDone) {
      this.phase = 'cooldown';
      this.phaseT = 0;
    }
  }

  /** 松手：立刻停掉当前所有光束/汇聚球/音效；已点亮过光束则进入冷却 */
  onPhaserUp() {
    if (!this.phaserHeld) return;
    this.phaserHeld = false;
    if (this.phase !== 'charging' && this.phase !== 'firing') return;
    const anyLit = this.shots.some((sh) => sh.lit);
    this._stopSalvoNow();
    if (anyLit) {
      this.phase = 'cooldown';
      this.phaseT = 0;
    } else {
      this.phase = 'idle';
      this.phaseT = 0;
    }
    this._refreshHud();
  }

  /** 立即终止当前齐射（不淡出）：停光束、隐藏汇聚球、直接截断音效 */
  _stopSalvoNow() {
    this.shots = [];
    for (const b of this._salvoBeams ?? []) {
      if (b && (b.active > 0 || b.visible)) b.stopNow();
    }
    this._hideAllSalvoBalls();
    if (this.balls) this.balls.visible = false;
    this._audioStopped = true;
    this.audio?.stopPhaser();
    this._impactAcc = 0;
  }

  /** 点亮一束：把发射点锁定在舰体局部坐标（环上角度 / 发射点索引在此刻定格），起一束独立光束 */
  _lightSalvoBeam(shot) {
    shot.emitterPick = this.emitterMode ? this._pickEmitter(shot.i) : -1;
    if (this.emitterMode) {
      const p = this.phaserEmitters[shot.emitterPick] ?? [0, 0, 0];
      shot.localOrigin.set(p[0], p[1], p[2]);
    } else {
      // 汇聚完成瞬间定格环上角度对应的舰体表面点：之后只随舰体刚体运动，不再沿环滑动
      ringHullPoint(this.ring.matrix, this.hullSurface, this.chargeSide, this._salvoAngle(shot.i, this.salvoK), shot.localOrigin);
    }
    this._beamOriginOf(shot, shot.origin);
    this._prepareBeamAim();
    const beam = this._getSalvoBeam(shot.i);
    beam.width = Math.max(this.def.length_m * 0.014, 2.5);
    beam.setStyle(this.def.phaser.beam_style);
    beam.setPulse(this.def.phaser.pulse);
    beam.setColor(this.def.phaser.color);
    this._visualBeamEnd(shot.origin, _beamVisEnd);
    beam.fire(shot.origin, _beamVisEnd, phaserBeamDuration(this.def), this.fireTarget);
    shot.beam = beam;
    shot.pulseT = 0;
    // 注意：不把 this.beam 指向 salvo beam——this.beam 是独立主光束实例，
    // 每帧由 update() 统一驱动；salvo beam 由 _salvoBeams 单独驱动，避免双更新。
    this.beamOrigin.copy(shot.origin);
    this.beamPulseT = 0;
    this._refreshHud();
  }

  /** 齐射的第 i 束对应的光束对象（并发时各束用不同 PhaserBeam 实例） */
  _getSalvoBeam(i) {
    if (!this._salvoBeams) this._salvoBeams = [];
    let b = this._salvoBeams[i];
    if (!b) {
      b = new PhaserBeam({ width: 8, duration: 1.15 });
      this.fx.scene.add(b);
      this._salvoBeams[i] = b;
    }
    return b;
  }

  _hideAllSalvoBalls() {
    if (this.balls) this.balls.visible = false;
    for (const set of this._salvoBallSets ?? []) if (set) set.visible = false;
  }

  /** 汇聚球：每个仍在充能的槽位各显示一组（两颗沿环贴舰体滑向该束角度，同时到达） */
  _updateSalvoBalls(chargeT) {
    if (!this.shots?.length) { this.balls.visible = false; return; }
    if (!this._salvoBallSets) this._salvoBallSets = [];
    // 点模式没有环上汇聚，不显示汇聚球
    if (this.emitterMode) { this._hideAllSalvoBalls(); return; }
    const diameter = this.balls.a.scale.x || 20;
    let any = false;
    for (const shot of this.shots) {
      const t = this.phaseT - shot.startT;
      if (shot.lit || t < 0 || t >= chargeT) {
        const set = this._salvoBallSets[shot.i];
        if (set) set.visible = false;
        continue;
      }
      // 每束一组汇聚球（第 0 束直接复用原版单组 this.balls，行为与旧版一致）
      let set = this._salvoBallSets[shot.i];
      if (!set) {
        if (shot.i === 0) {
          set = this.balls;
        } else {
          set = new PhaserBalls({ diameter, color: this.def.phaser.color });
          this.fx.scene.add(set);
        }
        this._salvoBallSets[shot.i] = set;
      }
      // 与原版 _updateBalls 完全一致：两颗球从开火时刻固定的 chargeStart
      // 沿最短弧滑向「实时目标角」（同一时刻重合）。
      const p = clamp(t / chargeT, 0, 1);
      const theta = this._targetAngle() + this._salvoOffset(shot.i, this.salvoK);
      this._ringPointOn(this.chargeSide, slideAngle(shot.chargeStart[0], theta, p), set.a.position);
      this._ringPointOn(this.chargeSide, slideAngle(shot.chargeStart[1], theta, p), set.b.position);
      set.visible = true;
      any = true;
    }
    if (!any) this._hideAllSalvoBalls();
  }

  /** 发射点/阵列模式：从最朝向目标的发射点直接开光束（无环上汇聚） */
  _emitterScenePoint(i, out) {
    const p = this.phaserEmitters[i] ?? [0, 0, 0];
    return out.set(p[0], p[1], p[2]).applyMatrix4(this.shipRoot.matrixWorld);
  }

  /**
   * 选发射点：skip = 0 时取最朝向目标的那个；skip 越大越往后取，
   * 让同一轮齐射的每道光束落在不同发射点上。
   */
  _pickEmitter(skip = 0) {
    const t = this._aimAnchor(_anchor);
    const fwd = _local.set(0, 0, 1).applyQuaternion(this.shipRoot.quaternion);
    const p = new Vector3();
    const dir = new Vector3();
    const scores = [];
    for (let i = 0; i < this.phaserEmitters.length; i++) {
      this._emitterScenePoint(i, p);
      dir.copy(t).sub(p).normalize();
      scores.push({ i, d: dir.dot(fwd) });
    }
    scores.sort((a, b) => b.d - a.d);
    return scores[Math.min(skip, scores.length - 1)].i;
  }

  _pulseShield() {
    let ship;
    let hitPoint;
    if (this.manualAim) {
      // 手动瞄准：只有光束真的穿过某艘舰的护盾椭球才算命中（护盾打掉也一样）
      ship = this._manualBeamHit();
      if (!ship) return;
      hitPoint = this._useHullAim(ship) ? this.fireTarget : this._beamHitPoint;
      this.beamHit = true;
    } else {
      ship = this.lock;
      if (!ship) return;
      // 每次脉冲按当前光束落点重新判定：目标甩得比转速快时就会打空
      hitPoint = this.fireTarget;
      this.beamHit = this._beamHitsTarget(hitPoint, ship);
      if (!this.beamHit) return;
    }
    const sh = this.aiShields.get(ship);
    if (!sh) return;
    this.impacts.push({ t: 0 });
    if (this.impacts.length > 8) this.impacts.shift();
    // 固定伤害：每次脉冲扣固定 HP，不随目标最大血量缩放
    this._damage(ship, this.def.phaser.shieldDamage, this.def.phaser.hullDamage, hitPoint);
  }

  /** 供敌舰/友舰 AI 与战役脚本调用：结算伤害（attacker 用于阵营判定；force = 脚本显式放行） */
  damageShip(target, shieldDmg, hullDmg, hitPoint = null, attacker = null, force = false) {
    this._damage(target, shieldDmg, hullDmg, hitPoint, attacker, force);
  }

  /** 供敌舰 AI 调用：目标护盾命中闪光（point 为场景坐标）；护盾已破/已归零时不显示 */
  hitShield(target, point, strength = 1) {
    const ship = target?.ship ?? target;
    const hp = this.aiHealth.get(ship);
    if (!hp || hp.shield <= 0 || !this._shieldAlive(ship)) return;
    const sh = this.aiShields.get(ship);
    if (!sh || sh.down) return;
    sh.impact(point, strength);
  }

  /** 供所有 AI 光束逐帧调用：护盾受击亮块持续贴在当前命中点（支持多束光同时留下多个亮块）
   *  target 可为 'player' / {type:'player'} / {kind:'player'} / {type:'ship',ship} / {kind:'ship',ship} / AI 舰对象 */
  shieldBeamHit(target, point, strength = 0.9) {
    if (!target || !point) return;
    const isPlayer = target === 'player' || target?.type === 'player' || target?.kind === 'player';
    if (isPlayer) {
      if (this.playerDead || !this.playerHealth || !this.isPlayerShieldUp()) return;
      if (this.playerShield?.down) return;
      this.playerShield?.beamHit(point, strength);
      return;
    }
    const ship = target?.ship ?? target;
    const hp = this.aiHealth.get(ship);
    if (!hp || hp.shield <= 0 || !this._shieldAlive(ship)) return;
    const sh = this.aiShields.get(ship);
    if (!sh || sh.down) return;
    sh.beamHit(point, strength);
  }

  /** 敌舰攻击玩家：先扣护盾再扣舰体，护盾破时播盾破音；
   *  hullHit=true 表示按舰体表面预采样点命中（护盾掉了 / 双方护盾椭球相交），不在护盾上产生亮斑 */
  damagePlayer(shieldDmg, hullDmg, fromScene = null, hullHit = false) {
    const h = this.playerHealth;
    if (!h || h.hull <= 0) return;
    // 护盾关闭（或展开未完成）时与护盾被打掉一致：无护盾亮斑，全部伤害直接进舰体
    const shieldUp = this.isPlayerShieldUp();
    // 命中斑落在朝向来袭光束的一侧护盾表面（fromScene = 敌方发射点）
    let hitPoint = null;
    if (this.playerShield && shieldUp && !hullHit) {
      this.shipRoot.updateWorldMatrix(true, false);
      const center = this.shipRoot.localToWorld(this.playerShield.position.clone());
      let p = center.clone();
      if (fromScene) {
        const dir = new Vector3().subVectors(fromScene, center);
        const radii = this.def.shield.radius ?? [1, 1, 1];
        if (dir.lengthSq() > 1e-6) {
          p.addScaledVector(dir.normalize(), Math.min(...radii));
        }
      }
      hitPoint = p;
      this.playerShield.impact(p, 1);
    }
    this.impacts.push({ t: 0 });
    if (this.impacts.length > 8) this.impacts.shift();
    const beforeShield = h.shield;
    const hullBefore = h.hull;
    let sd = 0;
    if (shieldUp) {
      sd = Math.min(h.shield, Math.max(0, shieldDmg));
      h.shield -= sd;
      const rest = Math.max(0, shieldDmg) - sd;
      h.hull = Math.max(0, h.hull - (rest > 0 ? Math.max(0, hullDmg) + rest : 0));
    } else {
      // 无护盾（关闭/展开中）：护盾伤害 + 舰体伤害全部直接扣舰体，护盾血量冻结
      h.hull = Math.max(0, h.hull - (Math.max(0, shieldDmg) + Math.max(0, hullDmg)));
    }
    if (shieldUp && beforeShield > 0 && h.shield <= 0) {
      this.audio?.play('shieldDown', 0.9, 0.005);
      this.audio?.play('redAlertDown', 0.85, 0.02);   // 护盾被打没：red.wav 播一遍
      // 护盾已破：立即清掉全部护盾受击亮块并禁用后续亮斑
      this.playerShield?.breakShield();
      if (this.playerShieldPower) {
        this.playerShieldPower.want = false;
        this.playerShieldPower.level = 0;
        this.playerShieldPower.active = false;
      }
      this.onBanner?.(L('护盾已被击破 · 舰体直接受创', 'Shields down · hull taking damage'));
    }
    this._onPlayerDamaged(sd, hullBefore - h.hull);
    // 护盾破 + 舰体每掉 20%：舰体表面随机长出一个燃烧斑
    this._maybeBurnPlayer(beforeShield);
    if (h.hull <= 0 && !this.playerDead) {
      this.playerDead = true;
      this.onBanner?.(L('本舰已被摧毁', 'Ship destroyed'));
      this.onPlayerDestroyed?.();
    }
    this._refreshHud();
  }

  /** R 键 / 通信菜单：切换红色警报开关；开启时播一遍红色警报音效 */
  toggleRedAlert() {
    this.redAlertOn = !this.redAlertOn;
    if (this.redAlertOn) this.audio?.play('redAlert', 0.9, 0.02);
    return this.redAlertOn;
  }

  /** 玩家挨打（只对玩家飞船）：记录挨打时间 + 护盾每掉 20% 播一次提示音 */
  _onPlayerDamaged(shieldLost, hullLost) {
    const a = this._alert;
    if (!a) return;
    if (shieldLost > 0 || hullLost > 0) a.lastHitAt = performance.now();
    const h = this.playerHealth;
    const max = this.playerMaxHealth;
    if (!h || !max || !(max.shield > 0)) return;
    // 护盾本来就已经是 0 时再挨打（舰体直接掉血）不算「护盾掉 20%」
    if (!(shieldLost > 0)) return;
    // 护盾按最大值的 20% 一档（20% / 40% / 60% / 80% / 100%）：跨过一档播一次（一次打掉很多档也只播一声，不叠成一串）
    const steps = Math.min(5, Math.floor((1 - h.shield / max.shield) * 5 + 1e-6));
    const prev = a.shieldStage;
    a.shieldStage = steps;
    if (steps > prev) this.audio?.play('shieldHit10', 0.6, 0.01);
  }

  /**
   * 玩家专属警报（只对玩家飞船生效）：
   *  - 黄色警报：玩家 40 km 内「从无到有」出现敌舰 → 播一次，播完即止（不循环）；
   *    只要 40 km 内还有任何一艘敌舰，再来新的也不重播；只有范围内所有敌舰全部离开（清空），
   *    之后再有敌舰进入才再播一次；
   *  - 红色警报循环：舰体低于 40% 起持续循环 redalert 音效；本舰被击毁或 2 分钟没再挨打即停。
   */
  _updatePlayerAlerts() {
    const a = this._alert;
    if (!a) return;
    const now = performance.now();
    const audio = this.audio;
    const h = this.playerHealth;
    const dead = this.playerDead || !h || h.hull <= 0;

    // —— 红警循环：舰体 < 40% 且 2 分钟内挨过打
    let loopOn = false;
    if (!dead && (this.playerMaxHealth?.hull ?? 0) > 0) {
      const frac = h.hull / this.playerMaxHealth.hull;
      loopOn = frac < HULL_ALERT_FRAC && (now - a.lastHitAt) <= HULL_ALERT_IDLE_MS;
    }
    if (loopOn !== a.hullLoopOn) {
      a.hullLoopOn = loopOn;
      audio?.setLoop('redAlertLoop', loopOn);
    }

    // —— 黄色警报：40 km 内敌舰（每 0.2 秒扫一次，不必每帧遍历整支舰队）
    if (now < a.nextScanAt) return;
    a.nextScanAt = now + 200;
    if (dead) { a.enemyNear = false; return; }
    const px = this.shipRoot.position.x, py = this.shipRoot.position.y, pz = this.shipRoot.position.z;
    let near = false;
    const ships = this.aiShips;
    for (let i = 0; i < ships.length; i++) {
      const s = ships[i];
      if (!s || s.dead || s.def?.role !== 'enemy' || !s.group) continue;
      const g = s.group.position;
      const dx = g.x - px, dy = g.y - py, dz = g.z - pz;
      if (dx * dx + dy * dy + dz * dz <= ALERT_NEAR_ENEMY_M * ALERT_NEAR_ENEMY_M) { near = true; break; }
    }
    if (near && !a.enemyNear) {
      a.enemyNear = true;
      audio?.play('yellowAlert', 0.8, 0.02);
    } else if (!near && a.enemyNear) {
      a.enemyNear = false;    // 范围内已无敌舰：解除，下次有敌舰进入才会再响
    }
  }

  /** 本舰被摧毁：收起玩家舰的武器/护盾表现（不清 AI 血量，世界状态保留） */
  onPlayerDied() {
    this.clearLock();
    this.manualAim = false;
    this.el.manualReticle?.classList.remove('show');
    this.ring.visible = false;
    this.playerShield.breakShield();
    this.playerShield.visible = false;
    // 直接从舰体上摘掉，避免残骸位置残留一层护盾
    this.playerShield.parent?.remove(this.playerShield);
    this.beam.stopNow();
    if (this._salvoBeams) for (const b of this._salvoBeams) if (b) b.stopNow();
    this._hideAllSalvoBalls();
    this.balls.visible = false;
    this.warpFlash.cancel();
    this.phase = 'idle';
    this.phaseT = 0;
    this.pulseState = 'idle';
    this.torp.held = false;
    this.audio?.stopPhaser();
    // 被击毁：舰体警报循环立刻停
    this.audio?.setLoop('redAlertLoop', false);
    if (this._alert) this._alert.hullLoopOn = false;
    // 舰体都会被 main.js 摘掉，燃烧斑要一起清掉，不然会剩一团火飘在残骸位置
    this._burning.delete(this.shipRoot);
    clearHullBurns(this.shipRoot);
    this._playerBurn = 0;
    // 隐形：舰体被摧毁时把扭曲/透明节点归零、恢复材质（碎片不该还带隐形效果）
    if (this._cloakU) {
      this._cloakU.warp.value = 0;
      this._cloakU.opacity.value = 1;
    }
    for (const m of this._cloakMats) {
      m.mat.opacity = m.opacity;
      m.mat.transparent = m.transparent;
      m.mat.needsUpdate = true;
    }
    this._cloakMats.length = 0;
    this._cloakHidesOn = false;
    this.shipRoot.traverse((o) => { if (o.userData?.noFragment) o.visible = true; });
    if (this.cloak) {
      this.cloak.want = false;
      this.cloak.level = 0;
      this.cloak.transition = 0;
      this.cloak.phase = 'idle';
    }
    // 本舰爆炸：与 AI 舰同一套特效（碎片由 main.js 的 ShipExplosion 负责）
    const cr = this.getCamRender?.();
    this.boomFx.burst(
      this.shipRoot.position,
      explosionScaleForLength(this.def.length_m),
      cr ? [cr.x, cr.y, cr.z] : null,
      this.getShipVel?.() ?? null,
    );
    this._refreshHud();
  }

  /**
   * 统一燃烧斑（外圈焦黑 + 中心火焰 + 向外冒烟尘）：护盾破后舰体每掉 20% 在舰体表面随机长一处，最多 5 处。
   * 焦黑/火焰画在舰壳材质上（hullBurn），烟柱由 _updateBurnFx 按 LOD 驱动（burnSmokeFx）。
   */
  _maybeBurnShip(target, beforeShield) {
    const h = this.aiHealth.get(target);
    const max = this.aiMaxHealth.get(target);
    if (!h || !max || !target?.group) return;
    const opts = {
      key: target.def?.classId,
      length_m: target.def?.length_m ?? 300,
      // 燃烧斑自然结束后 → 通知外部（把仍属于 AI 的舰放回实例批次）
      onExpire: () => this.onHullBurnExpire(target),
    };
    if (!(max.hull > 0)) return;
    // 每掉 20% 一档（20% / 40% / 60% / 80% / 100%）；护盾还在时舰体不会掉血，steps 恒为 0
    const steps = Math.min(5, Math.floor((1 - h.hull / max.hull) * 5 + 1e-6));
    if (target._hullBurn == null) target._hullBurn = 0;
    while (target._hullBurn < steps) {
      target._hullBurn += 1;
      this.onHullBurn(target);
      if (addHullBurnPatch(target.group, opts)) {
        this._burning.set(target.group, {
          frame: target.group,
          length_m: target.def?.length_m ?? 300,
          velFn: () => target.vel ?? target.fleetVel ?? null,
        });
      }
    }
  }

  /** 玩家舰体版：逻辑同上，燃烧斑挂在 shipRoot 下 */
  _maybeBurnPlayer(beforeShield) {
    const h = this.playerHealth;
    const max = this.playerMaxHealth;
    if (!h || !max || !this.shipRoot) return;
    const opts = {
      key: this.def.classId,
      length_m: this.def.length_m ?? 300,
    };
    if (!(max.hull > 0)) return;
    const steps = Math.min(5, Math.floor((1 - h.hull / max.hull) * 5 + 1e-6));
    while (this._playerBurn < steps) {
      this._playerBurn += 1;
      if (addHullBurnPatch(this.shipRoot, opts)) {
        this._burning.set(this.shipRoot, {
          frame: this.shipRoot,
          length_m: this.def.length_m ?? 300,
          velFn: () => this.getShipVel?.() ?? null,
        });
      }
    }
  }

  /**
   * 舰体燃烧斑烟柱：每帧给「视野内每一艘着火的舰」都分配烟柱（fx 场景，一根 1 次 draw call）。
   * - 位置/朝向：燃烧斑在舰体局部坐标的 pos/nrm → 世界矩阵变换（跟随舰体移动/旋转）；
   * - 预算：每艘着火的舰必得 1 根主烟柱（取屏幕上最大的那处燃烧斑），不再只给最近的 24 根 →
   *   以前远处/其它舰有火没烟，只有镜头凑近的几艘冒烟；同舰其余燃烧斑作为副烟柱，
   *   等所有舰都有主烟柱后按距离由近到远补，每舰最多 2 根；
   * - LOD：按「屏幕上燃烧斑的像素半径」分档决定烟团数（76 / 40 / 16 / 8），
   *   距离超过 180 个舰长（或屏幕上不足 1 像素）才不出烟柱。
   */
  _updateBurnFx() {
    const smoke = this.burnSmoke;
    if (!smoke) return;
    if (!this._burning.size) { smoke.hideAll(); return; }
    const cam = this.camera;
    const fovTan = Math.tan(((cam?.fov ?? 50) * Math.PI) / 360);
    const halfH = (window.innerHeight || 1080) * 0.5;
    const cand = _burnCands;
    const pool = _burnPatchPool;
    const extras = _burnExtraIdx;
    const vis = _burnShipIdx;
    extras.length = 0;
    let pn = 0, n = 0;
    try { cam?.updateMatrixWorld?.(); } catch {}
    for (const [frame, info] of this._burning) {
      const patches = getHullBurnPatches(frame);
      if (!patches || !patches.length) {
        this._burning.delete(frame);
        continue;
      }
      const L = Math.max(1, info.length_m || 300);
      const dim = getHullBurnDim(frame);
      frame.updateWorldMatrix(true, false);
      frame.getWorldQuaternion(_burnQuat);
      vis.length = 0;
      for (let i = 0; i < patches.length; i++) {
        const p = patches[i];
        const power = (p.fade ?? 1) * (p.grow ?? 1) * dim;
        if (power <= 0.01) continue;
        _burnPos.copy(p.pos).applyMatrix4(frame.matrixWorld);
        const dist = _burnPos.length();            // 主场景坐标以相机为原点
        if (dist > L * 180) continue;              // 超过 180 个舰长：只留舰壳火斑，不出烟柱
        // 屏幕上燃烧斑的像素半径（用来做 LOD 与“太小看不见就不出”的裁剪）
        const pxR = (p.r / Math.max(1, dist)) / fovTan * halfH;
        if (pxR < 0.45) continue;
        // 只给镜头视野范围内的燃烧斑分配烟柱（屏幕外的舰反正也不渲染）
        if (cam?.isCamera) {
          _burnNdc.copy(_burnPos).project(cam);
          if (_burnNdc.z > 1 || Math.abs(_burnNdc.x) > 1.05 || Math.abs(_burnNdc.y) > 1.05) continue;
        }
        if (pn >= pool.length) break;
        const r = pool[pn];
        r.pos.copy(_burnPos);
        r.quat.copy(_burnQuat);
        r.nrm.copy(p.nrm);
        r.r = p.r;
        r.seed = p.seed;
        // LOD：越近烟团越多；远一点稍微稀薄
        r.power = power * (pxR > 9 ? 1 : 0.85);
        r.puffs = pxR > 26 ? 76 : pxR > 9 ? 40 : pxR > 3 ? 16 : 8;
        // 每处燃烧斑的烟柱往随机方位歪（黄金角错开，避免所有烟柱都朝同一侧倒）
        r.bend = (p.seed * 2.399963 + 1.7) % 6.2831853;
        r.dist = dist;
        r.pxR = pxR;
        vis.push(pn++);
      }
      if (!vis.length) continue;
      // 主烟柱：取该舰屏幕上最大的一处燃烧斑 —— 视野里每艘着火的舰都保证有烟
      let best = vis[0];
      for (let k = 1; k < vis.length; k++) if (pool[vis[k]].pxR > pool[best].pxR) best = vis[k];
      if (n < cand.length) _burnCopyCand(cand[n++], pool[best]);
      // 副烟柱候选：同舰其余燃烧斑，最多 2 根（等所有舰主烟柱排完再按距离补）
      for (let k = 0, ex = 0; k < vis.length && ex < 2; k++) {
        if (vis[k] !== best) { extras.push(vis[k]); ex++; }
      }
    }
    if (extras.length && n < cand.length) {
      extras.sort((a, b) => pool[a].dist - pool[b].dist);
      for (let k = 0; k < extras.length && n < cand.length; k++) _burnCopyCand(cand[n++], pool[extras[k]]);
    }
    if (!n) { smoke.hideAll(); return; }
    const list = cand.slice(0, n);
    list.sort((a, b) => a.dist - b.dist);
    smoke.sync(list);
  }

  /**
   * 给后加入 aiShips 的舰（战役脚本在开局后才生成的博格方块等）补建护盾特效与血量。
   * 否则这些舰不在 aiShields/aiHealth 里：受击不结算伤害、护盾无受击特效、碰撞也无亮斑，
   * 锁定面板血量也读不到。
   */
  registerAiShip(s) {
    if (!s || !s.group || !s.def || this.aiHealth.has(s)) return;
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
    // 新进入场景的飞船默认护盾开启
    const ok = (hp.shield ?? 0) > 0;
    this.aiShieldPower.set(s, { want: ok, level: ok ? 1 : 0, active: ok });
    sh.down = !ok;
  }
  unregisterAiShip(s) {
    if (!s) return;
    const sh = this.aiShields.get(s);
    if (sh) s.group?.remove(sh);
    this.aiShields.delete(s);
    this.aiHealth.delete(s);
    this.aiMaxHealth.delete(s);
    this.aiShieldPower.delete(s);
  }

  /** 先扣护盾，护盾破后扣舰体（绝对值 HP）；护盾归零播盾破音，舰体归零触发爆炸 */
  /**
   * 世界类音效（爆炸/盾破等）的距离衰减。pos 为相机相对坐标（group.position，相机在原点）。
   * 距离越远越小声，超过可听上限直接静音——远处/别处战场的爆炸不该在耳边炸响。
   */
  _sfxVol(pos, base) {
    if (!pos) return base;
    const d = Math.hypot(pos.x ?? 0, pos.y ?? 0, pos.z ?? 0);
    const REF = 4000;     // 4 km 处约衰减一半
    const MAX = 60000;    // 超过 60 km 完全听不到
    if (d > MAX) return 0;
    return base / (1 + (d / REF) * (d / REF));
  }

  _damage(target, shieldDmg, hullDmg, hitPoint = null, attacker = null, force = false) {
    // T2 层4 · 伤害结算：AI 同阵营互伤默认不结算（友军 AI 误射拦在这里）；
    // 玩家主动攻击（attacker 为空）一律结算伤害——方便锁定友舰测试着火/护盾效果；
    // 调试开关 allowFriendlyFire 或战役脚本显式 force 时全部放行。
    if (!force && attacker && target?.def) {
      const tEnemy = target.def.role === 'enemy';
      const aEnemy = attacker.def?.role === 'enemy';
      if (tEnemy === aEnemy && !this.allowFriendlyFire) return;
    }
    const h = this.aiHealth.get(target);
    if (!h || h.hull <= 0) return;
    // 记录最近受击时间与受击方位（舰体局部系）：AI 舰在环绕途中据此做一次受击规避机动
    if (target.def) {
      target._lastHitAt = performance.now() * 0.001;
      if (hitPoint && target.group && target.quat) {
        const gx = hitPoint.x - target.group.position.x;
        const gy = hitPoint.y - target.group.position.y;
        const gz = hitPoint.z - target.group.position.z;
        if (Number.isFinite(gx) && Number.isFinite(gy) && Number.isFinite(gz) && (gx * gx + gy * gy + gz * gz) > 1e-4) {
          _hitQ.copy(target.quat).invert();
          _hitLocal.set(gx, gy, gz).applyQuaternion(_hitQ).normalize();
          target._lastHitLocal = [_hitLocal.x, _hitLocal.y, _hitLocal.z];
        }
      }
    }
    const beforeShield = h.shield;
    // 护盾关闭（或被打掉）：没有护盾吸收，伤害全部直接进舰体，护盾血量冻结
    const shieldUp = this._shieldAlive(target);
    if (shieldUp) {
      const sd = Math.min(h.shield, shieldDmg);
      h.shield -= sd;
      const rest = shieldDmg - sd;
      h.hull = Math.max(0, h.hull - (rest > 0 ? hullDmg + rest : 0));
    } else {
      h.hull = Math.max(0, h.hull - (Math.max(0, shieldDmg) + Math.max(0, hullDmg)));
    }
    if (shieldUp && beforeShield > 0 && h.shield <= 0) {
      const sdVol = this._sfxVol(target?.group?.position, 0.9);
      if (sdVol > 0.01) this.audio?.play('shieldDown', sdVol, 0.005);
      // 护盾已破：立即清掉全部护盾受击亮块并禁用后续亮斑，避免残留或继续在护盾上闪
      this.aiShields.get(target)?.breakShield();
      const st = this.aiShieldPower.get(target);
      if (st) { st.want = false; st.level = 0; st.active = false; }
    }
    if (h.hull > 0) this._maybeBurnShip(target, beforeShield);
    if (h.hull <= 0) this._destroyShip(target);
  }

  /** 舰体归零：移出战场，模型拆成碎片散开并播放爆炸音效 */
  _destroyShip(target) {
    if (!target || target.dead) return;
    const hp = this.aiHealth.get(target);
    if (!hp || hp.hull > 0) return;   // 舰体归零即摧毁（护盾关闭时护盾血量可能还有剩余）
    target.dead = true;
    const idx = this.aiShips.indexOf(target);
    if (idx >= 0) this.aiShips.splice(idx, 1);
    if (this.lock === target) {
      this.clearLock();
      this.beam.stopNow();
      // 目标被摧毁：把本轮所有并发光束和汇聚球一起收掉，否则会残留在场景里
      if (this._salvoBeams) for (const b of this._salvoBeams) if (b) b.stopNow();
      this._hideAllSalvoBalls();
      this.shots = [];
      this.phase = 'idle';
      this.phaseT = 0;
      this.audio?.stopPhaser();
    }
    const shield = this.aiShields.get(target);
    if (shield) target.group.remove(shield);
    // 兜底：aiShields 丢失/重建异常时，舰体组里残留的护盾特效也一并摘掉
    for (const child of [...target.group.children]) {
      if (isShieldFx(child)) target.group.remove(child);
    }
    this.aiShields.delete(target);
    this.aiHealth.delete(target);
    this.aiMaxHealth.delete(target);
    this.aiShieldPower.delete(target);

    // 被摧毁的舰若是实例化渲染，先恢复它的原始网格，爆炸碎片才能拆模型
    // 燃烧斑必须在拆模型之前摘掉，否则会被当成碎片一起炸出去（残骸上还挂着一团火）
    this._burning.delete(target.group);
    clearHullBurns(target.group);
    this.onBeforeExplode?.(target);
    this.explosions.push(new ShipExplosion({
      scene: this.scene,
      shipGroup: target.group,
      worldVel: target.vel ?? [0, 0, 0],
      camWorld: this.getCamRender(),
      length_m: target.def?.length_m ?? 300,
    }));
    const expVol = this._sfxVol(target?.group?.position, 1.0);
    if (expVol > 0.01) this.audio?.play('shipExplode', expVol, 0.005);
    const destroyedName = target.short ?? target.name ?? L('目标', 'Target');
    this.onBanner?.(L(`${destroyedName} 已被摧毁`, `${destroyedName} destroyed`));
    this.onTargetDestroyed?.(target);
    // 舰船爆炸：同一套 8 层粒子特效，倍率按舰长。
    // group.position 是相机相对坐标；别的星系里的舰会有 1e17 级坐标（看不见），不值得起爆。
    const gp = target.group.position;
    if (gp.lengthSq() < 1e26) {
      const cr = this.getCamRender?.();
      // 与被摧毁舰的碎片（ShipExplosion.worldVel）取同一速度，爆炸与碎片一起随舰飞
      const tv = target.vel ?? target.fleetVel ?? null;
      this.boomFx.burst(gp, explosionScaleForLength(target.def?.length_m), cr ? [cr.x, cr.y, cr.z] : null, tv);
    }
    target.group.parent?.remove(target.group);
    this._refreshHud();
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

  /**
   * 鱼雷射界：目标是否落在船头 / 船尾的锥形内（张角 120°，半角 60°）。
   * 返回 +1 = 船头锥，-1 = 船尾锥，0 = 两侧都不在（侧面对着目标时不能发射）。
   */
  _torpedoConeSide(point) {
    if (!point) return 0;
    _torpLocal.subVectors(point, this.shipRoot.position);
    if (_torpLocal.lengthSq() < 1e-6) return 0;
    // 转到舰体局部坐标：+Z = 船头
    _torpLocal.normalize().applyQuaternion(_torpQ.copy(this.getShipQuat()).invert());
    const cosHalf = Math.cos(60 * Math.PI / 180);
    if (_torpLocal.z >= cosHalf) return 1;
    if (-_torpLocal.z >= cosHalf) return -1;
    return 0;
  }

  tryFireTorpedo() {
    const t = this.torp;
    const cfg = this.def.torpedo;
    if (!this.hasTorpedo) { this.onBanner?.(L('未安装鱼雷发射器', 'Torpedo launcher not installed')); return; }
    if (t.reloading) return;
    if (!this.lock && !this.manualAim) { this.onBanner?.(L('未锁定目标 · 无法发射鱼雷', 'No target · cannot fire torpedoes')); return; }
    if (t.loaded <= 0) { this._beginReload(); return; }
    if (this.time - t.lastFire < cfg.burstInterval_s) return;

    // 射界判定：只有目标落在船头/船尾 120° 锥形内才能发射（这个锥形不显示，只做判定）
    const aimShip = this.manualAim ? null : this.lock;
    const aimNow = this.manualAim ? this.manualPoint : aimShip?.group?.position;
    const coneSide = this._torpedoConeSide(aimNow);
    if (!coneSide) {
      this.onBanner?.(L('鱼雷无法发射 · 目标不在船头/船尾 120° 锥形射界内',
        'Cannot fire torpedo · target outside the 120° bow/stern cone'));
      return;
    }
    // 只用对应这一侧的发射器（该侧没有发射器就打不了）
    const sideLaunchers = cfg.launchers
      .filter((ln) => ((ln.position?.[2] ?? 0) >= 0 ? 1 : -1) === coneSide);
    if (!sideLaunchers.length) {
      this.onBanner?.(L('鱼雷无法发射 · 这一侧没有鱼雷发射器', 'Cannot fire torpedo · no launcher on this side'));
      return;
    }
    const launcher = sideLaunchers[t.launcherIdx % sideLaunchers.length];
    t.launcherIdx += 1;
    // 鱼雷只从船头/船尾正中心射出：按该发射点所在前后半段决定方向。
    // 编辑器中标注的位置保留不动，只用来决定"前"还是"后"。
    const halfLen = (this.def.length_m ?? 100) * 0.5;
    const side = coneSide;
    const muzzle = halfLen + Math.max(2, halfLen * 0.02);
    const from = new Vector3(0, 0, side * muzzle).applyQuaternion(this.getShipQuat())
      .add(this.shipRoot.position);
    // 锁定：飞向锁定舰的护盾表面；手动：沿光标方向直飞，
    // 只按护盾椭球判定命中（护盾打掉后同样按它判定）
    let targetShip = null;
    let to;
    if (this.manualAim) {
      to = this.manualPoint.clone();
      _aimDir.subVectors(to, from);
      const len = _aimDir.length();
      if (len > 1e-6) {
        _aimDir.multiplyScalar(1 / len);
        targetShip = this._firstShieldHit(from, _aimDir, len, to);
        // 护盾掉了 / 双方护盾椭球相交：手动鱼雷也落到舰体表面预采样点（离发射口最近的一点）
        if (targetShip && this._useHullAim(targetShip)) {
          to = this._hullAimPoint(targetShip, from) ?? to;
        }
      }
    } else {
      targetShip = aimShip;
      // 目标在动：按目标速度算提前量（否则鱼雷直飞到"开火那一刻的位置"必然打空）
      to = this._torpedoLeadPoint(targetShip, from, cfg.speed_mps)
        ?? this._weaponAimPoint(targetShip, from);
    }
    if (!to) { this.onBanner?.(L('鱼雷无法发射', 'Cannot fire torpedo')); return; }
    const onHit = (hitPoint) => {
      this.audio?.playTorpedoHit();
      if (!targetShip) return;           // 空射：没穿过任何护盾，不结算伤害
      const sh = this.aiShields.get(targetShip);
      // 鱼雷命中：护盾还在且按护盾瞄准时只在命中侧亮起大片光斑；
      // 护盾掉了 / 护盾椭球相交（改打舰体预采样点）时不再显示护盾亮斑
      const hullHit = this._useHullAim(targetShip);
      if (this._shieldAlive(targetShip) && !hullHit) {
        sh?.impact(hitPoint ?? targetShip.group.position, 2.6);
      }
      this.impacts.push({ t: 0 });
      if (this.impacts.length > 8) this.impacts.shift();
      // 固定伤害：每发鱼雷扣固定 HP，不随目标最大血量缩放
      this._damage(targetShip, cfg.shieldDamage, cfg.hullDamage, hitPoint);
    };
    // 追踪：目标在动 → 每帧把落点修正到护盾表面最近点，不会打在空处
    const track = (fromPos) => {
      if (!targetShip || targetShip.dead || !targetShip.group) return null;
      if (this._useHullAim(targetShip)) {
        return nearestHullSurfacePoint(targetShip.group, fromPos, targetShip.group.position, targetShip.group.quaternion, new Vector3());
      }
      const sh = targetShip.def?.shield ?? {};
      const center = targetShip.group.position.clone()
        .add(new Vector3(...(sh.center ?? [0, 0, 0])).applyQuaternion(targetShip.quat));
      return closestPointOnEllipsoid(fromPos, center, targetShip.quat, sh.radius ?? [1, 1, 1], new Vector3());
    };
    // 起爆时取命中舰的实时速度交给爆炸特效继承（目标移动/被击毁后回落为不继承）
    const targetVelFn = () => {
      if (!targetShip || targetShip.dead) return null;
      return targetShip.fleetVel ?? targetShip.vel ?? null;
    };
    // 继承本舰实时速度（每帧 getter）：高速脉冲/档位切换时飞船仍在加速或减速，
    // 只用发射瞬间的速度快照会让鱼雷被越甩越后。spawnCam 传开火当帧相机帧，补首帧位移。
    const crTorp = this.getCamRender?.();
    const spawnCam = crTorp ? [crTorp.x, crTorp.y, crTorp.z] : null;
    this.torpedoes.fire(from, to, cfg.speed_mps, track, onHit, null,
      () => this.getShipVel?.() ?? null, spawnCam, targetVelFn);
    this.audio?.playTorpedoLaunch();

    t.loaded -= 1;
    t.lastFire = this.time;
    if (t.loaded <= 0) this._beginReload();
    this._refreshHud();
  }

  _beginReload() {
    const t = this.torp;
    if (t.reloading) return;
    if (t.reserve <= 0) { this.onBanner?.(L('鱼雷备弹耗尽', 'Torpedo reserve depleted')); return; }
    t.reloading = true;
    t.reloadT = 0;
    this.onBanner?.(L('鱼雷弹匣装填中…', 'Reloading torpedoes…'));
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
      this.onBanner?.(L('鱼雷装填完成', 'Torpedoes reloaded'));
    }
  }

  // ---------------------------------------------------------------- 脉冲炮（Q）
  /** 按一下 N：立刻打一轮前向点射（不需要锁定，手动瞄准） */
  firePulse() {
    if (!this.canFire()) return false;
    if (this.pulseState !== 'idle') return false;
    if (!this.hasPulse) { this.onBanner?.(L('未安装脉冲炮', 'Pulse cannon not installed')); return false; }
    if (this.pulseEnergy < 10) {
      this.onBanner?.(L('能量不足 · 无法发射脉冲炮', 'Insufficient energy · cannot fire pulse cannon'));
      return false;
    }
    const c = this.def.pulse;
    const soundDur = this.audio?.startPulse?.() ?? 0;
    this.pulseState = 'burst';
    this.pulseT = 0;
    this.pulseNext = c.interval_s;     // 首发立刻（下面直接打），之后每 interval 一组
    this.pulsePairIdx = 0;
    this.pulseDuration = soundDur > 0.05 ? soundDur : c.duration_s;
    this.onBanner?.(L(`脉冲炮前向点射 · ${this.pulseDuration.toFixed(1)}s`,
      `Pulse cannon forward burst · ${this.pulseDuration.toFixed(1)}s`));
    this._firePulsePair();
    this._refreshHud();
    return true;
  }

  _firePulsePair() {
    const c = this.def.pulse;
    if (!c.pairs.length) { this._endPulse(); return; }
    const cost = c.energyPerShot * 2;
    if (this.pulseEnergy < cost) {
      this.onBanner?.(L('能量不足 · 点射提前结束', 'Insufficient energy · burst ended early'));
      this._endPulse();
      return;
    }
    const pair = c.pairs[this.pulsePairIdx++ % c.pairs.length];
    const cam = this.getCamRender();
    const q = this.getShipQuat();
    // 发射点保持相机相对场景坐标（小量），由 bolt 内部加回相机偏移转成锚点相对坐标
    const pairScene = new Vector3(...pair.position).applyQuaternion(q).add(this.shipRoot.position);
    const shipVel = this.getShipVel();
    const vel0 = new Vector3(shipVel[0] ?? 0, shipVel[1] ?? 0, shipVel[2] ?? 0);
    // 脉冲炮只沿飞船正前方直射：不追踪锁定目标，打谁全靠机头对准
    const dir = new Vector3(0, 0, 1).applyQuaternion(q).normalize();
    const right = new Vector3(1, 0, 0).applyQuaternion(q);
    const half = c.spacing_m / 2;
    const speed = Math.max(1, c.speed_mps);
    for (const s of [-1, 1]) {
      const spawn = pairScene.clone().addScaledVector(right, s * half);
      this.pulseBolts.fire(spawn, dir, speed, 6, vel0, cam);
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

    const cam = this.getCamRender();
    this.pulseBolts.update(dt, cam);
    // 没有光弹在飞时直接退出：原先这里每帧仍会给全部 AI 舰构建护盾命中体、逐艘对矩阵求逆
    let anyFlying = false;
    for (const b of this.pulseBolts.units) {
      if (b.state === 'flying') { anyFlying = true; break; }
    }
    if (!anyFlying) return;

    // 脉冲炮命中判定：编辑器标定的护盾椭球就是命中体（护盾打掉后不变）。
    // 缓存对象按帧原地覆盖，不新分配 Matrix4 / 数组。
    const shields = _pulseShieldCache;
    let nShields = 0;
    for (const s of this.aiShips) {
      if (!s?.group || !s.def?.shield) continue;
      // 只判定视野内的舰：远处被隐藏的舰组位置可能是上一站的真实坐标（极大值），
      // 也可能是尚未更新的坐标，参与判定就会出现"打空气/打中看不见的东西"
      if (!s.group.visible || s.dead) continue;
      s.group.updateWorldMatrix(true, false);
      let e = shields[nShields];
      if (!e) e = shields[nShields] = { s: null, inv: new Matrix4(), center: null, radius: null };
      e.s = s;
      e.inv.copy(s.group.matrixWorld).invert();
      e.center = s.def.shield.center ?? [0, 0, 0];
      e.radius = s.def.shield.radius ?? [1, 1, 1];
      nShields++;
    }
    shields.length = nShields;

    for (const b of this.pulseBolts.units) {
      if (b.state !== 'flying') continue;
      // 两段精确减法换算场景坐标（命中判定/爆炸定位共用）
      _pulsePos.set(
        (b.anchor[0] - cam.ax) + (b.rel[0] - cam.x),
        (b.anchor[1] - cam.ay) + (b.rel[1] - cam.y),
        (b.anchor[2] - cam.az) + (b.rel[2] - cam.z));
      let hit = null;
      for (let i = 0; i < shields.length; i++) {
        const e = shields[i];
        _pulseLocal.copy(_pulsePos).applyMatrix4(e.inv);
        const nx = (_pulseLocal.x - e.center[0]) / Math.max(1e-6, e.radius[0]);
        const ny = (_pulseLocal.y - e.center[1]) / Math.max(1e-6, e.radius[1]);
        const nz = (_pulseLocal.z - e.center[2]) / Math.max(1e-6, e.radius[2]);
        if (nx * nx + ny * ny + nz * nz <= 1) { hit = e.s; break; }
      }
      if (!hit) continue;
      b.kill();
      this.pulseBolts.explode(_pulsePos);
      // 脉冲炮命中：与鱼雷同一套爆炸特效，但口径小得多（约 1/3 鱼雷）
      if (cam) { _pulseCamArr[0] = cam.x; _pulseCamArr[1] = cam.y; _pulseCamArr[2] = cam.z; }
      this.boomFx.burst(_pulsePos, 8, cam ? _pulseCamArr : null, hit.fleetVel ?? hit.vel ?? null);
      this.aiShields.get(hit)?.impact(_pulsePos, 0.85);
      this.impacts.push({ t: 0 });
      if (this.impacts.length > 8) this.impacts.shift();
      this._damage(hit, c.shieldDamage, c.hullDamage, _pulsePos);
    }
  }

  // ---------------------------------------------------------------- 主循环
  update(dt, physDt = dt) {
    this.time += dt;
    this._frameSeq++;
    this._hullAimCache = null;
    this._updateShieldPower(dt);
    this.shipRoot.updateMatrixWorld(true);
    this._updateManualAim();
    this.beam.update(dt);
    // 并发齐射时每束是独立 PhaserBeam，需要各自推进（生长/持续/淡出）
    if (this._salvoBeams) for (const b of this._salvoBeams) if (b) b.update(dt);
    // 传「相机相对锚点的高精度偏移」而不是绝对世界坐标：后者在远星系(1e17 m)会被量化成
    // 64 m 台阶，鱼雷做相机位移补偿时会跟着一抖一抖。锚点在同一星系内不变，偏移增量即真实位移。
    const cr = this.getCamRender?.();
    if (cr) { _pulseCamArr[0] = cr.x; _pulseCamArr[1] = cr.y; _pulseCamArr[2] = cr.z; }
    this.torpedoes.update(dt, this.camera, cr ? _pulseCamArr : null, physDt);
    this.boomFx.update(dt, cr ? _pulseCamArr : null, physDt);
    // 火斑/焦痕寿命与生长：5 分钟后淡去（舰体被击毁时由 clearHullBurns 统一清理）
    updateHullBurns(dt);
    // 燃烧斑烟柱：按距离/屏幕占比 LOD 分配给共享烟柱池
    this._updateBurnFx();
    this._updatePulse(dt);
    const crashCam = this.explosions.length ? this.getCamRender() : null;
    const crashProj5 = Math.abs(this.camera?.projectionMatrix?.elements?.[5] ?? 0) * 0.5;
    for (let i = this.explosions.length - 1; i >= 0; i--) {
      if (!this.explosions[i].update(dt, crashCam, crashProj5)) this.explosions.splice(i, 1);
    }
    pumpLodProxyQueue(4);   // 每帧限额构建碎片/脱队燃烧舰低模代理，不卡击毁瞬间
    this.warpFlash.update(dt, this.shipRoot);
    this._updateCloak(dt);
    if (this.playerShield) this.playerShield.update(dt);
    // 防御：已摧毁/已离场的舰不允许再保留护盾命中体；被挪走的护盾特效挂回舰体组。
    // 成员集合缓存（长度变化才重建）：960 次 === 原先 96×includes(96) 的 O(N²) 每帧开销。
    if (this._shipN !== this.aiShips.length) {
      this._shipN = this.aiShips.length;
      this._aiShipSet = new Set(this.aiShips);
    }
    const shipSet = this._aiShipSet;
    for (const [ship, sh] of this.aiShields) {
      if (ship.dead || !shipSet.has(ship)) {
        ship.group.remove(sh);
        this.aiShields.delete(ship);
        this.aiHealth.delete(ship);
        this.aiMaxHealth.delete(ship);
        continue;
      }
      if (sh.parent !== ship.group) ship.group.add(sh);
      // 大舰队静默航行时 96 份护盾都无亮斑：只在有可见亮斑（或常亮护盾）时才推进
      if (sh.bubble && (sh.bubble.visible || sh.base > 0)) sh.update(dt);
      else if (sh.down && sh.bubble && sh.bubble.visible) sh.update(dt);
    }

    this._finishReloadIfNeeded(dt);

    for (let i = this.impacts.length - 1; i >= 0; i--) {
      this.impacts[i].t += dt;
      if (this.impacts[i].t > 0.7) this.impacts.splice(i, 1);
    }
    // 按住 E 连发
    if (this.hasTorpedo && this.torp.held && !this.torp.reloading && this.torp.loaded > 0) {
      if (this.time - this.torp.lastFire >= this.def.torpedo.burstInterval_s) this.tryFireTorpedo();
    }

    // 按住空格：冷却一结束、回到 idle 就自动开火，无需松开再按
    if (this.phase === 'idle' && this.phaserHeld && this.canFire() && this.hasPhaser
      && (this.lock || this.manualAim)) {
      this.firePhaser();
    }
    if (this.phase === 'charging' || this.phase === 'firing') {
      this._updateSalvo(dt);
    } else if (this.phase === 'cooldown') {
      this.phaseT += dt;
      if (this.phaseT >= this.def.phaser.reload_s) {
        this.phase = 'idle';
        this.phaseT = 0;
      }
    }

    this._updateLockReticle(dt);
    this._updatePlayerAlerts();
    this._hudT += dt;
    if (this._hudT > 0.08) { this._hudT = 0; this._refreshHud(); }
  }

  /** 锁定动效：黄色四角框从外向内收缩约 1 秒，播完不再留任何标记 */
  _updateLockReticle(dt) {
    const el = this.el.reticle;
    if (!el) return;
    const a = this.lockAnim;
    if (!a || !a.ship?.group) {
      this.lockAnim = null;
      el.classList.remove('show');
      return;
    }
    a.t += dt;
    if (a.t >= a.dur) {
      this.lockAnim = null;
      el.classList.remove('show');
      return;
    }
    const p = this._projectScenePoint(a.ship.group.position);
    if (!p) { el.classList.remove('show'); return; }
    const dist = Math.hypot(a.ship.group.position.x, a.ship.group.position.y, a.ship.group.position.z);
    const r = this._screenRadius(a.ship, dist);
    const scale = clamp((r + 10) / 60, 0.35, 3.0);   // 框半宽 60（SVG 20→140）
    const k = a.t / a.dur;
    const shrink = 1.55 - 0.55 * k;                   // 从 1.55× 收缩到 1×
    el.style.left = `${p.x}px`;
    el.style.top = `${p.y}px`;
    el.style.transform = `scale(${(scale * shrink).toFixed(3)})`;
    el.style.opacity = k > 0.82 ? String(Math.max(0, (1 - k) / 0.18)) : '1';
    el.classList.add('show');
  }

  _refreshHud() {
    const el = this.el;
    if (!el.state) return;
    let state = 'STANDBY';
    if (this.playerDead) state = 'DESTROYED';
    if (this.manualAim) state = 'MANUAL';
    if (this.lock) state = 'LOCKED';
    if (this.phase === 'firing') state = 'FIRING';
    else if (this.phase === 'cooldown') state = 'COOLDOWN';
    el.state.textContent = state;
    el.state.classList.toggle('on', state !== 'STANDBY');

    let bar = 100;
    let ptext = L('就绪', 'Ready');
    if (this.phase === 'firing') {
      bar = 100;
      const k = this.shots?.length ?? 1;
      const n = this.shots?.filter((s) => s.lit).length ?? 0;
      ptext = k > 1 ? L(`开火 ${n}/${k}`, `Firing ${n}/${k}`) : L('开火', 'Firing');
    } else if (this.phase === 'cooldown') {
      bar = clamp(1 - this.phaseT / this.def.phaser.reload_s, 0, 1) * 100;
      ptext = L(`冷却 ${Math.max(0, this.def.phaser.reload_s - this.phaseT).toFixed(1)}s`,
        `Cd ${Math.max(0, this.def.phaser.reload_s - this.phaseT).toFixed(1)}s`);
    }
    if (!this.hasPhaser) { bar = 0; ptext = L('未安装', 'Not installed'); }
    if (el.bar) {
      el.bar.style.width = `${bar.toFixed(1)}%`;
      el.bar.classList.toggle('ready', this.phase === 'idle' && this.hasPhaser);
    }
    if (el.phaserText) el.phaserText.textContent = ptext;

    if (el.torpText) {
      if (!this.hasTorpedo) {
        el.torpText.textContent = L('未安装', 'Not installed');
      } else {
        const t = this.torp;
        const reload = t.reloading
          ? L(` 装填${Math.max(0, this.def.torpedo.reload_s - t.reloadT).toFixed(1)}s`,
            ` RL${Math.max(0, this.def.torpedo.reload_s - t.reloadT).toFixed(1)}s`)
          : '';
        el.torpText.textContent = `${t.loaded}/${this.def.torpedo.magazine}${L(' 备', ' RES ')}${t.reserve}${reload}`;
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
        txt = L('未安装', 'None');
      } else if (this.pulseState === 'burst') {
        txt = L(`点射 ${Math.max(0, this.pulseDuration - this.pulseT).toFixed(1)}s`,
          `Burst ${Math.max(0, this.pulseDuration - this.pulseT).toFixed(1)}s`);
      } else if (this.pulseState === 'cooldown') {
        txt = L(`冷却 ${Math.max(0, this.pulseCd).toFixed(1)}s`,
          `Cd ${Math.max(0, this.pulseCd).toFixed(1)}s`);
      } else {
        txt = this.pulseEnergy < 10
          ? L('能量低', 'Low')
          : L(`就绪 ${Math.round(this.pulseEnergy)}`, `Ready ${Math.round(this.pulseEnergy)}`);
      }
      el.pulse.textContent = txt;
    }
    // 本舰护盾/舰体：进度条
    const ps = document.getElementById('hud-shield');
    if (ps) {
      const k = clamp(this.playerHealth.shield / Math.max(1, this.playerMaxHealth.shield), 0, 1);
      ps.style.width = `${(k * 100).toFixed(1)}%`;
    }
    // 护盾开关：关闭时整条变灰；升降过渡时逐点点亮/熄灭；全部点亮后整条变亮
    const srow = el.shieldRow;
    if (srow) {
      const st = this.getPlayerShieldStatus();
      const trans = st.phase === 'raising' || st.phase === 'lowering';
      srow.classList.toggle('on', st.phase === 'on');
      srow.classList.toggle('off', st.phase === 'off');
      srow.classList.toggle('transitioning', trans);
      if (el.shieldDots) {
        const dots = el.shieldDots.children;
        const lit = trans ? Math.floor(st.level * dots.length + 1e-6) : 0;
        for (let i = 0; i < dots.length; i++) dots[i].classList.toggle('lit', trans && i < lit);
      }
    }
    const ph = document.getElementById('hud-hull');
    if (ph) {
      const k = clamp(this.playerHealth.hull / Math.max(1, this.playerMaxHealth.hull), 0, 1);
      ph.style.width = `${(k * 100).toFixed(1)}%`;
      ph.classList.toggle('low', k < 0.35);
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
    const sp = this._shieldAlive(this.lock)
      ? Math.max(0, Math.min(1, h.shield / Math.max(1, max.shield)))
      : 0;
    const hp = Math.max(0, Math.min(1, h.hull / Math.max(1, max.hull)));
    tp.classList.add('show');
    if (el.tpName) el.tpName.textContent = this.lock.short ?? this.lock.name;
    if (el.tpDist) {
      const d = this.shipRoot.position.distanceTo(this.lock.group.position);
      el.tpDist.textContent = d >= 1000 ? `${(d / 1000).toFixed(1)} km` : `${d.toFixed(0)} m`;
    }
    // 外环：护盾强度（连续圆环进度条，沿环递减）；内圆：舰体血量（实心圆，缩水并自上而下变灰）
    const ring = document.getElementById('tp-ring');
    if (ring) ring.style.strokeDashoffset = `${(100 - sp * 100).toFixed(2)}`;
    const hullG = document.getElementById('tp-hull-g');
    if (hullG) {
      const s = 0.34 + 0.66 * Math.sqrt(hp);
      hullG.setAttribute('transform', `translate(100 100) scale(${s.toFixed(3)}) translate(-100 -100)`);
    }
    const hullGray = document.getElementById('tp-hull-gray');
    if (hullGray) hullGray.setAttribute('height', `${((1 - hp) * 92).toFixed(1)}`);
    if (el.tpShieldNum) el.tpShieldNum.textContent = `${Math.round(sp * 100)}%`;
    if (el.tpHullNum) el.tpHullNum.textContent = `${Math.round(hp * 100)}%`;
  }
}
