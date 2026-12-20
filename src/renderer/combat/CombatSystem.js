// 武器系统：锁定、相位环汇聚、相位光束、光子鱼雷弹夹、护盾反馈、HUD
import {
  Vector3, Quaternion, Matrix4, Matrix3, Mesh, PlaneGeometry, MeshBasicMaterial,
  CanvasTexture, DoubleSide, Raycaster, SRGBColorSpace,
} from 'three';
import { PhaserBeam } from './phaserBeam.js';
import { hullPointAlongRay, createHullHitCache, hullSurfacePoint } from './hullAim.js';
import { TorpedoPool, torpedoDistanceAt, closestPointOnEllipsoid } from './photonTorpedo.js';
import { ShieldEffect, PhaserBalls, WarpFlash } from './effects.js';
import { PulseBolts } from './pulseBolts.js';
import { ShipExplosion } from './shipExplosion.js';
import { ExplosionPool, explosionScaleForLength } from './explosionFx.js';
import { addHullBurn, clearHullBurns, updateHullBurns } from './hullBurn.js';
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

/** 是否是护盾特效组（用于地图丢失/重建后的兜底清理） */
const isShieldFx = (o) => !!(o && o.shell && Array.isArray(o.radius));

// 相位炮光束固定持续 3 秒（音效可能更长，到时由 stopPhaser 截断）
const BEAM_DURATION_S = 3;

const _q = new Quaternion();
const _c = new Vector3();
const _local = new Vector3();
const _mat = new Matrix4();
const _origin = new Vector3();  // 保留：部分共享路径使用
const _aimDir = new Vector3();
const _anchor = new Vector3();
// 视觉落点（光束穿过护盾打到舰体）用的临时量：不改动命中判定用的 _beamHitPoint / _aimDir
const _visDir = new Vector3();
const _visHit = new Vector3();
const _hullTo = new Vector3();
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

// ---------------- 舰体烧焦痕（鱼雷破盾/命中舰体时贴到模型表面）
let _scorchTex = null;
let _scorchGeo = null;
let _scorchMat = null;

function scorchTexture() {
  if (_scorchTex) return _scorchTex;
  const S = 128;
  const cv = document.createElement('canvas');
  cv.width = cv.height = S;
  const ctx = cv.getContext('2d');
  // 外圈灰：大范围不规则灰斑
  for (let i = 0; i < 26; i++) {
    const a = Math.random() * Math.PI * 2;
    const d = Math.random() * 38;
    const x = S / 2 + Math.cos(a) * d;
    const y = S / 2 + Math.sin(a) * d;
    const r = 18 + Math.random() * 24;
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, 'rgba(98,92,86,0.30)');
    g.addColorStop(0.6, 'rgba(74,68,62,0.16)');
    g.addColorStop(1, 'rgba(60,55,50,0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }
  // 内圈黑：多个随机椭圆叠加，避免标准的圆
  for (let i = 0; i < 16; i++) {
    const a = Math.random() * Math.PI * 2;
    const d = Math.random() * 24;
    const x = S / 2 + Math.cos(a) * d;
    const y = S / 2 + Math.sin(a) * d;
    const rx = 12 + Math.random() * 22;
    const ry = rx * (0.5 + Math.random() * 0.95);
    const g = ctx.createRadialGradient(0, 0, 0, 0, 0, rx);
    g.addColorStop(0, 'rgba(6,5,4,0.92)');
    g.addColorStop(0.55, 'rgba(14,11,9,0.68)');
    g.addColorStop(1, 'rgba(32,26,22,0)');
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(Math.random() * Math.PI);
    ctx.scale(1, ry / rx);
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(0, 0, rx, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
  // 放射状拖痕：沿爆炸冲击方向甩出的焦痕
  for (let i = 0; i < 10; i++) {
    const a = Math.random() * Math.PI * 2;
    const r0 = 8 + Math.random() * 16;
    const r1 = r0 + 18 + Math.random() * 30;
    const g = ctx.createLinearGradient(
      S / 2 + Math.cos(a) * r0, S / 2 + Math.sin(a) * r0,
      S / 2 + Math.cos(a) * r1, S / 2 + Math.sin(a) * r1,
    );
    g.addColorStop(0, 'rgba(18,14,12,0.55)');
    g.addColorStop(1, 'rgba(60,55,50,0)');
    ctx.strokeStyle = g;
    ctx.lineWidth = 2 + Math.random() * 5;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(S / 2 + Math.cos(a) * r0, S / 2 + Math.sin(a) * r0);
    ctx.lineTo(S / 2 + Math.cos(a) * r1, S / 2 + Math.sin(a) * r1);
    ctx.stroke();
  }
  _scorchTex = new CanvasTexture(cv);
  _scorchTex.colorSpace = SRGBColorSpace;
  return _scorchTex;
}

function scorchResources() {
  if (!_scorchGeo) _scorchGeo = new PlaneGeometry(1, 1);
  if (!_scorchMat) {
    _scorchMat = new MeshBasicMaterial({
      map: scorchTexture(),
      transparent: true,
      depthWrite: false,
      side: DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -2,
    });
  }
  return { geo: _scorchGeo, mat: _scorchMat };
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
    this.playerDead = false;                       // 本舰已被摧毁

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
    this.beamOrigin = new Vector3();
    this.beamAimDir = new Vector3(0, 0, 1);      // 当前瞄准方向（转速受限，会落后于目标）
    this.beamHit = true;                         // 本轮实际光束是否扫到目标
    this.halfSpread = halfSpreadAngle(this.hullWidth_m, Math.max(...ring.radii));

    this.beam = new PhaserBeam({ width: 8, duration: 1.15 });
    this._beamHitCache = createHullHitCache();
    this.beam.setColor(this.def.phaser.color);
    this.fx.scene.add(this.beam);
    // 鱼雷光效固定尺寸：不随距离或舰体尺寸放大
    this.torpedoes = new TorpedoPool(10, 40, this.def.torpedo.color);
    this.fx.scene.add(this.torpedoes);
    // 鱼雷/舰船共用的爆炸特效池（8 层粒子，尺寸/数量随倍率自适应，不用 group.scale）
    this.boomFx = new ExplosionPool({ parent: this.fx.scene, count: 10 });
    this.torpedoes.onBurst = (at) => {
      const cr = this.getCamRender?.();
      this.boomFx.burst(at, 20, cr ? [cr.x, cr.y, cr.z] : null);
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
    this._beamHullScorch = false;   // 本轮光束是否已在裸舰体上留过焦痕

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
    this._scorches = new Map();   // 每艘舰体上的烧焦痕（ship -> [{ mesh, t, size }]）
    this._playerBurn = 0;         // 玩家舰体已生成的燃烧斑数量（每掉 10% 加一个）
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
    this._scorches.clear();
    clearHullBurns(this.shipRoot);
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
    if (this.manualAim) {
      this.clearLock();
      this._updateManualAim();
      this.el.manualReticle?.classList.add('show');
    } else {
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
    if (!hit) this.manualPoint.copy(o).addScaledVector(d, 30000);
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
    return t >= 0 && t <= maxT + 1e-3 ? t : -1;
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

  /** 武器瞄点：手动瞄准 = 光标射线落点；锁定 = 目标护盾表面最近点 */
  _aimPointFor(from) {
    if (this.manualAim) return this.manualPoint.clone();
    return this._weaponAimPoint(this.lock, from) ?? this.manualPoint.clone();
  }

  /** 锁定目标并播放一次四角框内缩动效（约 1 秒，播完不留标记） */
  lockTarget(target) {
    this.lock = target;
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

  /**
   * 视觉光束终点：伤害/命中判定仍用护盾表面瞄点（fireTarget / _beamHitPoint），
   * 但视觉光束穿过护盾继续延伸到舰体真实模型表面；模型求交失败时回退内缩椭球，再回退当前瞄点。
   */
  _visualBeamEnd(origin, out, cache = this._beamHitCache) {
    if (this.manualAim) {
      _visDir.subVectors(this.fireTarget, origin);
      const len = _visDir.length();
      if (len < 1e-6) return this.fireTarget;
      _visDir.multiplyScalar(1 / len);
      const ship = this._firstShieldHit(origin, _visDir, len, _visHit);
      if (ship) {
        // 首选：真实舰壳网格求交，落在模型表面
        if (ship.group && hullSurfacePoint(ship.group, origin, _visHit, cache, out)) return out;
        const e = this._shieldEllipsoid(ship);
        if (hullPointAlongRay(origin, _visHit, e, out)) return out;
      }
      return this.fireTarget;
    }
    const ship = this.lock;
    if (!ship?.group) return this.fireTarget;
    // 首选：真实舰壳网格求交，落在模型表面
    if (hullSurfacePoint(ship.group, origin, this.fireTarget, cache, out)) return out;
    const e = this._shieldEllipsoid(ship);
    if (hullPointAlongRay(origin, this.fireTarget, e, out)) return out;
    return this.fireTarget;
  }

  /** 护盾血量是否还在：只用于是否显示护盾闪光；命中判定始终用护盾椭球 */
  _shieldAlive(ship) {
    const h = this.aiHealth.get(ship);
    return !!h && h.shield > 0;
  }

  /** 编辑器标定的护盾椭球（场景坐标）：它既是视觉效果，也是命中判定体 */
  _shieldEllipsoid(ship) {
    const sh = ship.def?.shield ?? this.def.shield;
    const center = new Vector3(...(sh.center ?? [0, 0, 0]))
      .applyQuaternion(ship.group.quaternion)
      .add(ship.group.position);
    return { center, r: sh.radius ?? [1, 1, 1], q: ship.group.quaternion };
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

  /** 武器瞄点：护盾椭球表面最近点（护盾打掉后仍按该椭球判定命中） */
  _weaponAimPoint(ship, from) {
    if (!ship?.group) return null;
    return this._shieldSurfacePoint(ship, from);
  }

  /**
   * 鱼雷瞄点：目标护盾椭球表面上「离发射口欧氏距离最近」的那一点。
   * 与相位炮用的 _shieldSurfacePoint（沿心放射投影）不同：椭球不是正球，
   * 放射投影点并不等于最近点，鱼雷要打最近点才最短最准。
   */
  _torpedoAimPoint(ship, from) {
    if (!ship?.group) return null;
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

  /** 瞄准方向按最大转速（默认 90°/s）追目标；目标角速度超过它就会落后、打偏 */
  _slewBeamAim(dt) {
    const aim = this._aimPointFor(this.beamOrigin);
    _aimDir.subVectors(aim, this.beamOrigin);
    const dist = _aimDir.length();
    if (dist < 1e-6) return;
    _aimDir.multiplyScalar(1 / dist);
    // 手动瞄准直接跟随光标，没有炮塔转速滞后
    if (this.manualAim) {
      this.beamAimDir.copy(_aimDir);
      this.fireTarget.copy(aim);
      return;
    }
    const maxRad = Math.max(1, this.def.phaser.aimSlewDeg_s ?? 90) * Math.PI / 180 * dt;
    const ang = Math.acos(clamp(this.beamAimDir.dot(_aimDir), -1, 1));
    if (ang <= maxRad || ang < 1e-6) {
      this.beamAimDir.copy(_aimDir);
    } else {
      this.beamAimDir.lerp(_aimDir, maxRad / ang).normalize();
    }
    // 落点保持在瞄点距离上，方向按受限后的瞄准方向
    this.fireTarget.copy(this.beamOrigin).addScaledVector(this.beamAimDir, dist);
  }

  /** 光束（发射点 -> 瞄准点）是否与目标护盾椭球相交 */
  _beamHitsTarget(aimPoint, ship = this.lock) {
    if (!ship?.group) return false;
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
    // 每束一个槽位：充能 1 秒 → 开火 2 秒；相邻两束的充能起点错开 concurrentGap_s
    // 关键：与原版一致——角度不冻结。每束只记「相对目标角的偏移」，每帧用实时
    // _targetAngle() 重新算实际角度，这样目标/自身姿态变化时光束会跟随，不会偏到背面。
    this.shots = [];
    // 与原版 firePhaser 一致：汇聚起点在开火这一刻按当时的 θ 固定下来（± halfSpread），
    // 之后只有终点（实时 θ）会变。这样两颗球的滑动轨迹和单束时完全相同。
    const theta0 = this._targetAngle();
    const halfSpread0 = (this.hullWidth_m / 3) / ringRadiusAt(this.ringRadii, theta0);
    for (let i = 0; i < k; i++) {
      // 环阵列模式：前一个汇聚完成（1 秒）后，下一个才开始汇聚 → startT = i * 1 秒
      // 发射点模式：没有环上汇聚，仍按 concurrentGap_s 错开
      const startT = this.emitterMode ? i * this._salvoGap() : i * 1;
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
        hullHit: createHullHitCache(), // 本束光束的舰体模型落点缓存（各束独立，互不串点）
        lit: false,
        aim0,                       // 开火时刻该束角度（固定）
        chargeStart: [aim0 + halfSpread0, aim0 - halfSpread0],
      });
    }
    // 以第一束的发射点初始化瞄准方向（后续每束点亮时重新对准）
    const first = this.shots[0];
    if (first) {
      this.beamOrigin.copy(first.origin);
      this._prepareBeamAim();
    }
    this.phase = 'charging';
    this.phaseT = 0;
    this.salvoK = k;
    this.chargeDuration = 1;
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
    const chargeT = 1;
    const beamDur = BEAM_DURATION_S;
    // 瞄准只推进一次（全局只有一份 beamAimDir/fireTarget），否则多束会让转速叠加。
    // 只要还有任意一束在亮（含淡出尾巴），就跟原版一样继续朝向目标。
    let anyFiring = false;
    for (const shot of this.shots) {
      if (shot.lit && shot.beam?.active > 0) { anyFiring = true; break; }
    }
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
        // 端点每帧重算（发射点按锁定局部点随舰体运动 / 终点落在舰体），直到光束完全消失。
        // 关键：淡出尾巴（bt >= beamDur）期间也要继续更新，否则舰体在动、相机在转时
        // 光束的 from/to 冻在旧坐标上——看着就是你拖视角时「光束留在原地没对上发射点」。
        this._beamOriginOf(shot, _origin);
        shot.origin.copy(_origin);
        beam.setEndpoints(_origin, this._visualBeamEnd(_origin, _hullTo, shot.hullHit));
      }
      if (bt < beamDur && beam.active > 0) {
        // 持续阶段：与原版 firing 分支逐字一致
        // 护盾受击光斑：命中则每帧保持连续
        let hitShip;
        let hitPoint = this.fireTarget;
        if (this.manualAim) {
          hitShip = this._manualBeamHit();
          if (hitShip) hitPoint = this._beamHitPoint;
        } else {
          hitShip = this.lock;
          if (hitShip && !this._beamHitsTarget(hitPoint, hitShip)) hitShip = null;
        }
        if (hitShip && this._shieldAlive(hitShip)) {
          this.aiShields.get(hitShip)?.beamHit(hitPoint, 0.9);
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
    // 新的一束点亮：重置本束的模型落点缓存，按本次发射点/瞄点重新求交
    shot.hullHit.root = null;
    shot.hullHit.valid = false;
    const beam = this._getSalvoBeam(shot.i);
    beam.width = Math.max(this.def.length_m * 0.014, 2.5);
    beam.setColor(this.def.phaser.color);
    beam.fire(shot.origin, this._visualBeamEnd(shot.origin, _hullTo, shot.hullHit), BEAM_DURATION_S);
    shot.beam = beam;
    shot.pulseT = 0;
    // 注意：不把 this.beam 指向 salvo beam——this.beam 是独立主光束实例，
    // 每帧由 update() 统一驱动；salvo beam 由 _salvoBeams 单独驱动，避免双更新。
    this.beamOrigin.copy(shot.origin);
    this._beamHullScorch = false;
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
      hitPoint = this._beamHitPoint;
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
    const hp = this.aiHealth.get(ship);
    const shieldWasUp = !!hp && hp.shield > 0;
    this.impacts.push({ t: 0 });
    if (this.impacts.length > 8) this.impacts.shift();
    // 护盾被这一轮光束打掉、或已经在打裸舰体：在舰体上留焦痕（每轮光束最多一枚）
    const willBreak = shieldWasUp && hp.shield - this.def.phaser.shieldDamage <= 0;
    if ((shieldWasUp && willBreak) || (!shieldWasUp && !this._beamHullScorch)) {
      const dir = new Vector3().subVectors(this.fireTarget, this.beamOrigin).normalize();
      this._addHullScorch(ship, hitPoint, dir);
      if (!shieldWasUp) this._beamHullScorch = true;
    }
    // 固定伤害：每次脉冲扣固定 HP，不随目标最大血量缩放
    this._damage(ship, this.def.phaser.shieldDamage, this.def.phaser.hullDamage, hitPoint);
  }

  /** 供敌舰/友舰 AI 与战役脚本调用：结算伤害（attacker 用于阵营判定；force = 脚本显式放行） */
  damageShip(target, shieldDmg, hullDmg, hitPoint = null, attacker = null, force = false) {
    this._damage(target, shieldDmg, hullDmg, hitPoint, attacker, force);
  }

  /** 供敌舰 AI 调用：目标护盾命中闪光（point 为场景坐标） */
  hitShield(target, point, strength = 1) {
    this.aiShields.get(target)?.impact(point, strength);
  }

  /** 敌舰攻击玩家：先扣护盾再扣舰体，护盾破时播盾破音 */
  damagePlayer(shieldDmg, hullDmg, fromScene = null) {
    const h = this.playerHealth;
    if (!h || h.hull <= 0) return;
    // 命中斑落在朝向来袭光束的一侧护盾表面（fromScene = 敌方发射点）
    let hitPoint = null;
    if (this.playerShield) {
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
    const sd = Math.min(h.shield, Math.max(0, shieldDmg));
    h.shield -= sd;
    const rest = Math.max(0, shieldDmg) - sd;
    h.hull = Math.max(0, h.hull - (rest > 0 ? Math.max(0, hullDmg) + rest : 0));
    if (beforeShield > 0 && h.shield <= 0) {
      this.audio?.play('shieldDown', 0.9, 0.005);
      this.playerShield.shell.visible = false;
      this.onBanner?.(L('护盾已被击破 · 舰体直接受创', 'Shields down · hull taking damage'));
    }
    // 护盾破 + 舰体每掉 10%：舰体表面长出一个燃烧斑（烧在被打的那一侧）
    this._maybeBurnPlayer(beforeShield, hitPoint);
    if (h.hull <= 0 && !this.playerDead) {
      this.playerDead = true;
      this.onBanner?.(L('本舰已被摧毁', 'Ship destroyed'));
      this.onPlayerDestroyed?.();
    }
    this._refreshHud();
  }

  /** 本舰被摧毁：收起玩家舰的武器/护盾表现（不清 AI 血量，世界状态保留） */
  onPlayerDied() {
    this.clearLock();
    this.manualAim = false;
    this.el.manualReticle?.classList.remove('show');
    this.ring.visible = false;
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
    // 舰体都会被 main.js 摘掉，燃烧斑要一起清掉，不然会剩一团火飘在残骸位置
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
    );
    this._refreshHud();
  }

  /**
   * 在舰体表面贴一枚烧焦痕：从命中点朝目标做一次射线检测，取最近舰体面；
   * 贴片是舰体模型的子节点，会跟随飞船移动/旋转。每艘船最多保留 10 枚。
   */
  _addHullScorch(ship, hitPoint, dir) {
    if (!ship?.group || !hitPoint) return;
    const away = dir ? dir.clone().normalize()
      : ship.group.position.clone().sub(this.shipRoot.position).normalize();
    const sh = ship.def?.shield ?? {};
    const maxR = Math.max(...(sh.radius ?? [100, 100, 100]));
    const meshes = [];
    ship.group.traverse((o) => {
      if (!o.isMesh || !o.visible) return;
      if (o.userData?.noFragment) return;                 // 跳过已贴的烧焦痕
      if (!o.material || o.material.depthWrite === false) return;   // 跳过护盾/光效
      meshes.push(o);
    });
    if (!meshes.length) return;

    ship.group.updateWorldMatrix(true, true);
    const ray = new Raycaster(
      ship.group.position.clone().addScaledVector(away, -(maxR * 2 + 50)), away,
    );
    const hits = ray.intersectObjects(meshes, false);
    if (!hits.length) return;
    const hit = hits[0];
    const nWorld = hit.face.normal.clone()
      .applyMatrix3(new Matrix3().getNormalMatrix(hit.object.matrixWorld)).normalize();
    const localPos = ship.group.worldToLocal(hit.point.clone());
    const localN = nWorld.applyQuaternion(ship.group.getWorldQuaternion(new Quaternion()).invert());
    const size = clamp((ship.def?.length_m ?? 300) * 0.045, 15, 60);

    const { geo, mat } = scorchResources();
    const mesh = new Mesh(geo, mat);
    mesh.position.copy(localPos).addScaledVector(localN, Math.max(0.5, size * 0.015));
    mesh.quaternion.setFromUnitVectors(new Vector3(0, 0, 1), localN);
    // 随机绕法线转一下，让每次焦痕形状朝向都不同
    mesh.quaternion.multiply(new Quaternion().setFromAxisAngle(
      new Vector3(0, 0, 1), Math.random() * Math.PI * 2,
    ));
    mesh.scale.setScalar(0.001);
    mesh.renderOrder = 6;
    mesh.userData.noFragment = true;
    ship.group.add(mesh);

    let list = this._scorches.get(ship);
    if (!list) { list = []; this._scorches.set(ship, list); }
    if (list.length >= 10) {
      const old = list.shift();
      old.mesh.parent?.remove(old.mesh);
    }
    list.push({ mesh, t: 0, size });
  }

  /**
   * 舰体燃烧斑：护盾被击破时加一枚；之后舰体每掉 10% 再加一枚（最多到 10 枚）。
   * 火斑直接贴在模型表面，位置按舰型缓存，新增时只有一次表面采样。
   */
  _maybeBurnShip(target, beforeShield, hitPoint = null) {
    const h = this.aiHealth.get(target);
    const max = this.aiMaxHealth.get(target);
    if (!h || !max || !target?.group) return;
    const opts = {
      key: target.def?.classId,
      length_m: target.def?.length_m ?? 300,
      near: hitPoint,   // 打哪烧哪：命中点附近
    };
    if (beforeShield > 0 && h.shield <= 0) addHullBurn(target.group, opts);
    if (!(max.hull > 0)) return;
    const steps = Math.min(9, Math.floor((1 - h.hull / max.hull) * 10 + 1e-6));
    if (target._hullBurn == null) target._hullBurn = 0;
    while (target._hullBurn < steps) {
      target._hullBurn += 1;
      addHullBurn(target.group, opts);
    }
  }

  /** 玩家舰体版：逻辑同上，燃烧斑挂在 shipRoot 下 */
  _maybeBurnPlayer(beforeShield, hitPoint = null) {
    const h = this.playerHealth;
    const max = this.playerMaxHealth;
    if (!h || !max || !this.shipRoot) return;
    const opts = {
      key: this.def.classId,
      length_m: this.def.length_m ?? 300,
      near: hitPoint,
    };
    if (beforeShield > 0 && h.shield <= 0) addHullBurn(this.shipRoot, opts);
    if (!(max.hull > 0)) return;
    const steps = Math.min(9, Math.floor((1 - h.hull / max.hull) * 10 + 1e-6));
    while (this._playerBurn < steps) {
      this._playerBurn += 1;
      addHullBurn(this.shipRoot, opts);
    }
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
  }
  unregisterAiShip(s) {
    if (!s) return;
    const sh = this.aiShields.get(s);
    if (sh) s.group?.remove(sh);
    this.aiShields.delete(s);
    this.aiHealth.delete(s);
    this.aiMaxHealth.delete(s);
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
    // T2 层4 · 伤害结算：同阵营互伤默认不结算（玩家手滑锁友舰/友军 AI 误射都拦在这里）；
    // 调试开关 allowFriendlyFire 或战役脚本显式 force 时才放行。
    if (!force && target?.def) {
      const tEnemy = target.def.role === 'enemy';
      const aEnemy = attacker ? attacker.def?.role === 'enemy' : false;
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
    const sd = Math.min(h.shield, shieldDmg);
    h.shield -= sd;
    const rest = shieldDmg - sd;
    h.hull = Math.max(0, h.hull - (rest > 0 ? hullDmg + rest : 0));
    if (beforeShield > 0 && h.shield <= 0) {
      const sdVol = this._sfxVol(target?.group?.position, 0.9);
      if (sdVol > 0.01) this.audio?.play('shieldDown', sdVol, 0.005);
      const shield = this.aiShields.get(target);
      if (shield) shield.shell.visible = false;   // 护盾已破：不再显示护盾闪光
    }
    if (h.hull > 0) this._maybeBurnShip(target, beforeShield, hitPoint);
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

    // 被摧毁的舰若是实例化渲染，先恢复它的原始网格，爆炸碎片才能拆模型
    // 燃烧斑必须在拆模型之前摘掉，否则会被当成碎片一起炸出去（残骸上还挂着一团火）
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
      this.boomFx.burst(gp, explosionScaleForLength(target.def?.length_m), cr ? [cr.x, cr.y, cr.z] : null);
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
      }
    } else {
      targetShip = aimShip;
      // 目标在动：按目标速度算提前量（否则鱼雷直飞到"开火那一刻的位置"必然打空）
      to = this._torpedoLeadPoint(targetShip, from, cfg.speed_mps)
        ?? this._weaponAimPoint(targetShip, from);
    }
    if (!to) { this.onBanner?.(L('鱼雷无法发射', 'Cannot fire torpedo')); return; }
    const onHit = (hitPoint, hitDir) => {
      this.audio?.playTorpedoHit();
      if (!targetShip) return;           // 空射：没穿过任何护盾，不结算伤害
      const sh = this.aiShields.get(targetShip);
      // 鱼雷命中：护盾还在时只在命中侧亮起大片光斑
      if (this._shieldAlive(targetShip)) {
        sh?.impact(hitPoint ?? targetShip.group.position, 2.6);
      }
      this.impacts.push({ t: 0 });
      if (this.impacts.length > 8) this.impacts.shift();
      // 护盾已破、或这一发把护盾打掉：在舰体表面留下烧焦痕
      const hp = this.aiHealth.get(targetShip);
      const exposed = !hp || hp.shield <= 0 || hp.shield - cfg.shieldDamage <= 0;
      if (exposed) this._addHullScorch(targetShip, hitPoint, hitDir);
      // 固定伤害：每发鱼雷扣固定 HP，不随目标最大血量缩放
      this._damage(targetShip, cfg.shieldDamage, cfg.hullDamage, hitPoint);
    };
    // 追踪：目标在动 → 每帧把落点修正到护盾表面最近点，不会打在空处
    const track = (fromPos) => {
      if (!targetShip || targetShip.dead || !targetShip.group) return null;
      const sh = targetShip.def?.shield ?? {};
      const center = targetShip.group.position.clone()
        .add(new Vector3(...(sh.center ?? [0, 0, 0])).applyQuaternion(targetShip.quat));
      return closestPointOnEllipsoid(fromPos, center, targetShip.quat, sh.radius ?? [1, 1, 1], new Vector3());
    };
    this.torpedoes.fire(from, to, cfg.speed_mps, track, onHit, null, this.getShipVel?.() ?? null);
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
    // 脉冲炮命中判定：编辑器标定的护盾椭球就是命中体（护盾打掉后不变）
    const shields = [];
    for (const s of this.aiShips) {
      if (!s?.group || !s.def?.shield) continue;
      // 只判定视野内的舰：远处被隐藏的舰组位置可能是上一站的真实坐标（极大值），
      // 也可能是尚未更新的坐标，参与判定就会出现"打空气/打中看不见的东西"
      if (!s.group.visible || s.dead) continue;
      s.group.updateWorldMatrix(true, false);
      shields.push({
        s,
        inv: new Matrix4().copy(s.group.matrixWorld).invert(),
        center: s.def.shield.center ?? [0, 0, 0],
        radius: s.def.shield.radius ?? [1, 1, 1],
      });
    }
    for (const b of this.pulseBolts.flying) {
      // 两段精确减法换算场景坐标（命中判定/爆炸定位共用）
      const scenePos = new Vector3(
        (b.anchor[0] - cam.ax) + (b.rel[0] - cam.x),
        (b.anchor[1] - cam.ay) + (b.rel[1] - cam.y),
        (b.anchor[2] - cam.az) + (b.rel[2] - cam.z));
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
      // 脉冲炮命中：与鱼雷同一套爆炸特效，但口径小得多（约 1/3 鱼雷）
      const pcr = this.getCamRender?.();
      this.boomFx.burst(scenePos, 8, pcr ? [pcr.x, pcr.y, pcr.z] : null);
      this.aiShields.get(hit)?.impact(scenePos, 0.85);
      this.impacts.push({ t: 0 });
      if (this.impacts.length > 8) this.impacts.shift();
      this._damage(hit, c.shieldDamage, c.hullDamage, scenePos);
    }
  }

  // ---------------------------------------------------------------- 主循环
  update(dt, physDt = dt) {
    this.time += dt;
    this.shipRoot.updateMatrixWorld(true);
    this._updateManualAim();
    this.beam.update(dt);
    // 并发齐射时每束是独立 PhaserBeam，需要各自推进（生长/持续/淡出）
    if (this._salvoBeams) for (const b of this._salvoBeams) if (b) b.update(dt);
    // 传「相机相对锚点的高精度偏移」而不是绝对世界坐标：后者在远星系(1e17 m)会被量化成
    // 64 m 台阶，鱼雷做相机位移补偿时会跟着一抖一抖。锚点在同一星系内不变，偏移增量即真实位移。
    const cr = this.getCamRender?.();
    this.torpedoes.update(dt, this.camera, cr ? [cr.x, cr.y, cr.z] : null, physDt);
    this.boomFx.update(dt, cr ? [cr.x, cr.y, cr.z] : null);
    // 火斑寿命：5 分钟后熄灭（舰体被击毁时由 clearHullBurns 统一清理）
    updateHullBurns(dt);
    this._updatePulse(dt);
    for (let i = this.explosions.length - 1; i >= 0; i--) {
      if (!this.explosions[i].update(dt, this.getCamRender())) this.explosions.splice(i, 1);
    }
    this.warpFlash.update(dt, this.shipRoot);
    this._updateCloak(dt);
    if (this.playerShield) this.playerShield.update(dt);
    // 防御：已摧毁/已离场的舰不允许再保留护盾命中体；被挪走的护盾特效挂回舰体组
    for (const [ship, sh] of this.aiShields) {
      if (ship.dead || !this.aiShips.includes(ship)) {
        ship.group.remove(sh);
        this.aiShields.delete(ship);
        this.aiHealth.delete(ship);
        this.aiMaxHealth.delete(ship);
        continue;
      }
      if (sh.parent !== ship.group) ship.group.add(sh);
      sh.update(dt);
    }

    this._finishReloadIfNeeded(dt);

    for (let i = this.impacts.length - 1; i >= 0; i--) {
      this.impacts[i].t += dt;
      if (this.impacts[i].t > 0.7) this.impacts.splice(i, 1);
    }
    // 烧焦痕扩散：0.3 秒内从一点铺开到最终大小
    for (const list of this._scorches.values()) {
      for (const s of list) {
        if (s.t >= 0.3) continue;
        s.t += dt;
        const k = Math.min(1, s.t / 0.3);
        s.mesh.scale.setScalar(s.size * k * k * (3 - 2 * k));
      }
    }

    // 按住 E 连发
    if (this.hasTorpedo && this.torp.held && !this.torp.reloading && this.torp.loaded > 0) {
      if (this.time - this.torp.lastFire >= this.def.torpedo.burstInterval_s) this.tryFireTorpedo();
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
        `Cooldown ${Math.max(0, this.def.phaser.reload_s - this.phaseT).toFixed(1)}s`);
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
          ? L(` · 装填 ${Math.max(0, this.def.torpedo.reload_s - t.reloadT).toFixed(1)}s`,
            ` · Reloading ${Math.max(0, this.def.torpedo.reload_s - t.reloadT).toFixed(1)}s`)
          : '';
        el.torpText.textContent = L(
          `${t.loaded}/${this.def.torpedo.magazine} · 备 ${t.reserve}${reload}`,
          `${t.loaded}/${this.def.torpedo.magazine} · reserve ${t.reserve}${reload}`,
        );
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
        txt = L('未安装', 'Not installed');
      } else if (this.pulseState === 'burst') {
        txt = L(`点射 ${Math.max(0, this.pulseDuration - this.pulseT).toFixed(1)}s`,
          `Burst ${Math.max(0, this.pulseDuration - this.pulseT).toFixed(1)}s`);
      } else if (this.pulseState === 'cooldown') {
        txt = L(`冷却 ${Math.max(0, this.pulseCd).toFixed(1)}s`,
          `Cooldown ${Math.max(0, this.pulseCd).toFixed(1)}s`);
      } else {
        txt = this.pulseEnergy < 10
          ? L('能量不足', 'Low energy')
          : L(`就绪 · 能量 ${Math.round(this.pulseEnergy)}`, `Ready · Energy ${Math.round(this.pulseEnergy)}`);
      }
      el.pulse.textContent = txt;
    }
    // 本舰护盾/舰体：进度条
    const ps = document.getElementById('hud-shield');
    if (ps) {
      const k = clamp(this.playerHealth.shield / Math.max(1, this.playerMaxHealth.shield), 0, 1);
      ps.style.width = `${(k * 100).toFixed(1)}%`;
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
