// 编队 AI（敌我共用）：编队跟随 / 自由飞行 + 四档攻击模式 + 统一底层运动准则。
//
// 统一准则（防卡死）：
//   - 速度上限 = 低速脉冲末档（CONFIG.rcsGear.speeds_mps 末档，1000 m/s）；
//   - 转向有角速度上限、加速度有上限，全程平滑，不允许骤停 / 原地硬转向；
//   - 机动 = 偏航 + 横滚组合（按横向偏差压坡度），姿态圆滑；
//   - 每舰有「停滞看门狗」：目标在射程内但距离长时间不缩短 → 放弃目标、随机侧移解卡。
import { Vector3, Quaternion, Matrix4, Euler } from 'three';
import { CONFIG, warpSpeed } from '../../shared/config.js';
import { L } from '../../shared/i18n.js';
import { PhaserBeam, extendBeamEnd, phaserBeamDuration } from '../combat/phaserBeam.js';
import { shieldsOverlap } from '../combat/shieldOverlap.js';
import { captureShieldAimLocal, resolveShieldAimLocal } from '../combat/shieldAimLock.js';
import { nearestHullSurfacePoint } from '../ship/hullSurfacePoints.js';
import { TorpedoPool, closestPointOnEllipsoid, torpedoInterceptPoint, DEFAULT_TORPEDO_COLOR } from '../combat/photonTorpedo.js';
import { ExplosionPool } from '../combat/explosionFx.js';
import { getPhaserHitFlashFx } from '../combat/phaserImpactFx.js';
import { WarpFx } from '../effects/warpFx.js';
import { bodyGamePos } from '../../shared/scenario/scenario.js';
import { relIn, setRel, dPos, vsub } from '../../shared/coord.js';
import { SOLAR_BY_KEY } from '../../shared/solar/solarBodies.js';
import { GALAXY_PROFILES } from '../../shared/galaxy/galaxyProfiles.js';
import {
  ATTACK_MODE, ATTACK_MODE_LIST, DRIVE_MODE, formationSlots, normalizeFleet, FORM_LAYERS_MAX, FORM_COLS_MAX,
  FORM_SPACING_MIN, FORM_SPACING_MAX, FORM_SPACING_DEFAULT, FORM_SCATTER_DEFAULT,
} from '../../shared/fleet/formation.js';
import { allowFire, playWeapon, GAP_S } from '../combat/fireAudio.js';
import { PhaserBalls } from '../combat/effects.js';
import { DEFAULT_PHASER_COLOR } from '../../shared/ship/shipConfig.js';
import {
  targetAngleOnRing, ringRadiusAt, halfSpreadAngle, slideAngle,
} from '../combat/phaserRing.js';

const _f = new Vector3();
const _u = new Vector3();
const _r = new Vector3();
const _m = new Matrix4();
const _q = new Quaternion();
const _v = new Vector3();
const _v2 = new Vector3();
const _v3 = new Vector3();
const _imp = new Vector3();      // 命中爆炸落点（复用，避免逐帧分配）
const _offT = new Vector3();   // 目标偏移（相对指挥舰，小量，全精度）
const _aimDirTmp = [0, 0, 0];   // 本舰→目标的相机相对方向（小量，全精度）
const _up = new Vector3();
const _fwdRefTmp = new Vector3();   // fwdRef 复用（原先 .clone() 每舰每步分配）
// 光束每帧重锚定用的临时向量
const _bp = new Vector3();
const _bf = new Vector3();
const _bt = new Vector3();
const _btHit = new Vector3();  // 护盾表面命中点（视觉光柱终点延伸前的基准）
const _slewDes = new Vector3();  // 期望方向（用于限速转向）
const _base = new Vector3();   // 原地待命成员的基准位置（相机相对，小量全精度）
const _sep = new Vector3();    // 同阵营软分离期望速度
const _sepCands = [];          // 空间网格邻居查询缓冲
const _orbExtra = new Vector3();  // 环绕模式：天体避让等附加期望速度
const _orbGoalArr = [0, 0, 0];    // 环绕模式：伺服参考点（绝对坐标，仅用于偏移对齐/瞬移判定）
const _orbVel = new Vector3();    // 环绕模式：轨道速度场（期望速度）

// 「同一行星系统」判定（与 npcCombat 同一套逻辑）：远系舰不参与交战、不绘制光束。
// 否则远系舰会用当前锚点渲染，产生几亿公里长、既无来源也无命中点的残留光束。
const SYSTEM_RADIUS_SQ = 1e24;
function sameAnchor(pos, cam) {
  if (!cam) return true;
  const dx = pos[0] - cam.ax;
  const dy = pos[1] - cam.ay;
  const dz = pos[2] - cam.az;
  return dx * dx + dy * dy + dz * dz < SYSTEM_RADIUS_SQ;
}

const TURN_RATE = 1.05;        // 编队机动转向上限（rad/s，约 60°/s）
const PURSUE_TURN = 1.55;      // 追击转向上限
const ACCEL = 220;             // 加减速上限（m/s²）
const BANK_MAX = 0.85;         // 最大坡度（rad）
const WARP_EXIT_GAP_MIN_S = 0.05; // 编队逐艘退出曲速的间隔（随机 50~100 ms）
const WARP_EXIT_GAP_MAX_S = 0.10;
// 进入曲速的编排：所有舰始终留在编队里可见；前几艘立刻跟玩家一起做启动动画，
// 其余舰一艘接一艘（每艘间隔 50~100 ms 随机）开始同一个启动动画，全部都会显示出来。
const WARP_FIRST_BATCH = 3;        // 一开始就跟上的舰数（不含玩家）
const WARP_FIRST_STAGGER_S = 0.02; // 首批之间的小错峰
const WARP_JOIN_GAP_MIN_S = 0.05;  // 后面每艘之间最少间隔
const WARP_JOIN_GAP_MAX_S = 0.10;  // 最多间隔
const DETECT_RANGE = 50000;    // 自主搜索范围
const LOSE_RANGE = 65000;      // 放弃目标距离
const FIRE_RANGE = 9000;
const AIM_DOT = 0.955;
const PASS_DIST = 220;
// 编队「攻击范围」（滑块量程）：也是索敌/环绕的作用范围；进入范围自动攻击，出范围停火并放弃目标。
// 量程上限 288 km（在 72 km 基础上再扩大 4 倍），默认仍为 18 km。
const FLEET_ATTACK_RANGE_MAX = 288e3;
const FLEET_ATTACK_RANGE_DEFAULT = 18e3;
// 集结（rally）基准时长（秒）与随机漂移：按舰队数量叠加
const RALLY_BASE_S = 30;
const RALLY_PER_SHIP_S = 1.2;
const RALLY_JITTER_S = 9;
// 环绕攻击（ORBIT）参数
const ORBIT_RADIUS_MIN = 700;    // 绕飞最小半径（米，仍会按目标/本舰尺寸抬高）
const ORBIT_RADIUS_MAX = 5200;   // 绕飞最大半径（米）
const ORBIT_SWEEP = 0.55;        // 基础环速（rad/s ≈ 1 rad/s 以内）
const ORBIT_BAND = 1100;         // 每舰上下环带（沿轨道面法向的固定区域）幅度上限
const ORBIT_RING_WAVE = 150;     // 半径呼吸幅度上限（米）
const ORBIT_MARGIN = 380;        // 与目标 / 他舰 / 天体保持的最小安全余量（米）
const ORBIT_OMEGA_ACCEL = 0.4;   // 环速建立/改变时的角加速度上限（rad/s²）：切入不甩尾
const ORBIT_JINK_GAP_MIN = 4.5;  // 周期规避机动间隔下限（秒）
const ORBIT_JINK_GAP_MAX = 10.0; // 周期规避机动间隔上限（秒）
const ORBIT_HIT_WINDOW = 0.55;   // 受击后多久内触发受击规避（秒）
const ORBIT_HIT_EVADE_CD = 3.0;  // 单舰受击规避冷却（秒），防止连续命中时抖个不停
const TARGET_FIRE_MAX_PER_S = 6; // 同一目标每秒最多被放行开火次数（防秒杀）
const SEP_GAIN = 300;            // 同阵营软分离最大排斥速度（m/s）
const FORM_TURN = 0.5;           // 编队参考姿态低通角速度上限（rad/s，约 28°/s）

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const dist3 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** 稳定哈希（[0,1)）：同一艘舰每次进入环绕都落到同一条「车道」，不随帧/重选目标乱跳 */
function hash01(key, salt = 0) {
  const str = String(key ?? '');
  let h = (2166136261 ^ Math.imul(salt + 1, 0x9e3779b1)) >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  h ^= h >>> 15;
  h = Math.imul(h, 2246822519);
  h ^= h >>> 13;
  h = Math.imul(h, 3266489917);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** 舰体外廓半径（米）：取护盾椭球最大半轴；缺省按舰长估算。用于环绕最小半径与避障安全距离 */
function outerRadius(def) {
  const r = def?.shield?.radius;
  if (Array.isArray(r)) {
    let m = 0;
    for (let i = 0; i < r.length; i++) {
      const v = Math.abs(r[i] ?? 0);
      if (v > m) m = v;
    }
    if (m > 1) return m;
  } else if (typeof r === 'number' && r > 1) {
    return r;
  }
  return Math.max(60, (def?.length_m ?? 300) * 0.55);
}

/** 环绕轨道面法向（连续变化：初始倾角 + 缓慢摇摆，三轴都有分量 → 俯仰/偏航连续变化，但不转到竖直） */
function orbNormal(o, out) {
  // 倾角做慢速往复摇摆（不是一直累加进动）：平面朝向缓慢变化像陀螺，倾角始终适中
  const wob = Math.sin(o.prec * o.t * 3 + o.bankPh);
  const pt = o.tilt + wob * 0.30;
  out.set(
    Math.sin(pt) * 0.58 + Math.sin(o.prec * o.t * 0.6 + 1.1 + o.bankPh * 0.2) * 0.10,
    Math.cos(pt) * 0.84,
    Math.cos(pt * 0.63 + o.bankPh * 0.3) * 0.30 + Math.sin(o.prec * o.t * 0.8 + o.bankPh) * 0.10,
  ).normalize();
  return out;
}

/** 轨道面内正交基：e1 = 世界「上」(0,1,0) 在轨道面上的投影，e2 = n × e1 */
function orbBasis(n, e1, e2) {
  let x = -n.y * n.x, y = 1 - n.y * n.y, z = -n.y * n.z;
  let l = Math.hypot(x, y, z);
  if (l < 0.08) { x = 1 - n.x * n.x; y = -n.x * n.y; z = -n.x * n.z; l = Math.hypot(x, y, z) || 1; }
  x /= l; y /= l; z /= l;
  e1.set(x, y, z);
  e2.set(n.y * z - n.z * y, n.z * x - n.x * z, n.x * y - n.y * x);
  return e1;
}
const norm3 = (v) => {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
};

/** 由「前向 + 上向 + 坡度」构造姿态（坡度即绕船头的横滚，实现偏航+横滚立体机动） */
function attitude(forward, upHint, bank = 0) {
  _f.copy(forward);
  if (_f.lengthSq() < 1e-9) _f.set(0, 0, 1);
  _f.normalize();
  _u.set(upHint[0], upHint[1], upHint[2]);
  _u.addScaledVector(_f, -_u.dot(_f));
  if (_u.lengthSq() < 1e-6) {
    _u.set(0, 1, 0).addScaledVector(_f, -_f.y);
    if (_u.lengthSq() < 1e-6) _u.set(1, 0, 0);
  }
  _u.normalize();
  if (bank) _u.applyAxisAngle(_f, bank);
  _r.crossVectors(_u, _f).normalize();
  _u.crossVectors(_f, _r).normalize();
  return new Quaternion().setFromRotationMatrix(_m.makeBasis(_r, _u, _f));
}

export class FleetAI {
  constructor({
    scene, camera, fx, audio, aiShips, getPlayer, getPlayerRel, getPlayerLock, getCamRender, getSystemKey, getWarpState,
    damageShip, damagePlayer, hitShield, shieldBeamHit, onBanner, getEnvTime, spatialGrid, getBodies, shieldAlive,
  }) {
    this.scene = scene;
    this.camera = camera;
    this.fx = fx;
    this.audio = audio ?? null;      // 与玩家同一套武器音效（音量更小 + 距离衰减）
    this.aiShips = aiShips;
    // 舰船成员集合（每个 AI 步在 update() 开头刷新一次）：替代热路径里的 aiShips.includes（O(N) → O(1)）
    this._shipSet = new Set(aiShips ?? []);
    this.spatialGrid = spatialGrid ?? null;   // 共享空间网格（同阵营软分离用，可缺省）
    // 环境天体列表（[{ center:[x,y,z], R }]）：环绕模式避让星球/天体用，可缺省
    this.getBodies = getBodies || (() => []);
    this.getPlayer = getPlayer || (() => null);
    // 玩家相对渲染锚点（天体中心）的高精度偏移：远星系绝对坐标 ULP 数十米，
    // 直接拿 s.pos − cam.ax 会让编队跟随/攻击时一跳一跳。env.rel 是全程在相对空间积分的精确值。
    this.getPlayerRel = getPlayerRel || (() => null);
    // 玩家当前锁定的目标舰（集火模式用）
    this.getPlayerLock = getPlayerLock || (() => null);
    this.holdPose = null;            // 驻留模式的冻结锚点（位置/姿态）
    this.holdRel = null;             // 冻结锚点相对天体中心的高精度偏移（渲染用）
    this.getCamRender = getCamRender || (() => ({ ax: 0, ay: 0, az: 0, x: 0, y: 0, z: 0 }));
    this.getSystemKey = getSystemKey || (() => 'sol');
    // 世界时间（env.time）：解散编队释放成员时用来对齐轨道相位，避免瞬移
    this.getEnvTime = getEnvTime || (() => 0);
    // 玩家曲速状态（蓄力中 / 已进入）：编队舰跟随进出曲速，特效与玩家完全同款
    this.getWarpState = getWarpState || (() => ({ pending: false, active: false, factor: 0 }));
    this.shipWarpFx = new Map();     // 编队舰 -> WarpFx（逐舰一个，视觉与玩家一致）
    this.chargeFx = new Map();       // 编队舰 -> 相位炮汇聚球（逐舰独立，惰性创建）
    this.warpPrev = { pending: false, active: false };
    this._snapFleet = false;         // 玩家瞬移（穿虫洞）后，下一帧把编队成员整体搬到新位置
    this.warpQueue = [];             // 依次进入曲速的队列（每艘间隔几百毫秒）
    this.warpParked = new Map();     // 本次曲速中「原地待命」的成员：ship -> { pos:[x,y,z], quat:Quaternion }（远星系的原地坐标，绝不拉回玩家身边）
    this.exitQueue = [];             // 依次退出曲速的队列（每艘约 100 ms）
    this.damageShip = damageShip || (() => {});
    this.damagePlayer = damagePlayer || (() => {});
    this.hitShield = hitShield || (() => {});
    this.shieldBeamHit = shieldBeamHit || (() => {});
    // 目标护盾是否还在（由主界面注入）：护盾在时光束止于护盾表面，护盾没了才延伸进舰体
    this.shieldAlive = shieldAlive || null;
    // 与玩家/敌舰同一套相位炮命中连续爆炸
    this.impactFx = getPhaserHitFlashFx(fx);   // 光束命中爆闪 / 撞击光团
    this.onBanner = onBanner || (() => {});
    this.states = new Map();
    this.controlled = new Set();
    this.fleets = [];
    // 强制友军交火（仅调试面板可开，默认关）：开火/结算两层都看它
    this.allowFriendlyFire = false;
    this._targetFireLog = new Map();   // 每目标受击节流：targetKey -> { count, windowStart }
    this.targetQuota = new Map();      // T4 目标配额：shipId -> 在锁攻击者数（npcCombat 共享读取）
    this.fleetSmoothQuat = new Map();  // T5 各编队参考姿态低通（fleetId -> Quaternion）
    this.fleetTurnState = new Map();   // T5 领航过弯检测（fleetId -> { prev, t, on }）
    this.slotAssign = new Map();   // fleetId -> 有序 shipId 列表（固定号位，阵亡不移除）
    this.slotAssignSet = new Map(); // fleetId -> 已入号位 shipId 的 Set（O(1) 去重，替代 order.includes）
    this.slotOfTables = new Map(); // fleetId -> shipId -> 号位索引（仅在成员变化时重建 Map）
    this.slotTables = new Map();   // fleetId -> { count, sig, baseLen, slots, slotRadius }（只建一次，阵亡不重建）
    this.leaderRef = new Map();    // fleetId -> 上一 tick 的指挥舰（用于无跳变交接）
    this.preformedFleets = new Set(); // 已经在第一帧排好阵型的场景编队
    this.formQuatLock = new Map();    // 定点编队：锁定阵型参考姿态，避免指挥舰转头时整队跟着转圈
    this.time = 0;
    this.fxTime = 0;               // 渲染帧累计时间：曲速进出队列的 50~100 ms 错峰用（比 30 Hz AI 步更细）
    this.renderAlpha = 1;            // 渲染插值系数（main 每帧写 aiAcc/AI_DT；1 = 不插值直接用当前状态）
    // 战役覆盖：舰队 HUD 面板内容（null = 默认面板）与舰队默认档
    this.fleetHudCfg = null;
    this.fleetHudAction = null;
    this.hudTick = 0;
    // 玩家（友方）舰队的编队参数：由 HUD 实时修改
    this.playerFleet = {
      id: 'player',
      driveMode: DRIVE_MODE.FOLLOW,
      attackMode: ATTACK_MODE.GUARD,
      // 指挥舰在编队纵深上的位置比例：0 = 队首，0.5 = 正中间，1 = 队尾
      leaderPos: 0.5,
      // 阵型厚度（上下层数）/ 宽度（横向列数）
      rows: 2,
      cols: 3,
      // 编队间距倍率（1 = 默认；>1 更松散）与零散度（0~1，槽位/姿态随机打散程度）
      spacing: FORM_SPACING_DEFAULT,
      scatter: FORM_SCATTER_DEFAULT,
      // 编队攻击范围（米，以指挥舰为圆心）：0 = 无限制
      attackRange_m: FLEET_ATTACK_RANGE_DEFAULT,
      // 活动范围（FREE 驱动）：0 = 无限制
      range_m: 0,
    };
    this._slotRandSeed = 0;
    this.selecting = false;
    this.selected = new Set();
    this.torpEnemy = new TorpedoPool(16, 40, DEFAULT_TORPEDO_COLOR);
    this.torpFriendly = new TorpedoPool(16, 40, DEFAULT_TORPEDO_COLOR);
    scene.add(this.torpEnemy, this.torpFriendly);
    // 编队鱼雷命中也要有爆炸（与玩家/敌舰同一套特效）
    this.boomFx = new ExplosionPool({ parent: (fx?.scene ?? scene), count: 8 });
    const onBurst = (at, dir, vel) => {
      const c = this.getCamRender();
      // 爆炸继承被命中舰的速度：目标高速航行时爆炸跟着舰走，不会留在原地被甩飞
      this.boomFx.burst(at, 20, [c.x, c.y, c.z], vel);
    };
    this.torpEnemy.onBurst = onBurst;
    this.torpFriendly.onBurst = onBurst;
    this._buildHud();
    this._bindHud();
    this._bindStarmap();
  }

  // ---------------- 对外查询
  isSelecting() { return this.selecting; }
  isSelected(id) { return this.selected.has(id); }
  selectedIds() { return this.selected; }

  /**
   * 战役对舰队系统的覆盖（可缺省；不改就保持默认）：
   *   fleetHud：面板标题/副标题/显示哪些区块/按钮改名/额外信息行/action 脚本
   *   fleetDefaults：玩家编队初始档位（driveMode / attackMode / rows / cols / spacing / scatter / attackRange_m / range_m / leaderPos）
   */
  setCampaignOverrides({ fleetHud = null, fleetDefaults = null, onAction = null } = {}) {
    this.fleetHudCfg = fleetHud;
    this.fleetHudAction = onAction;
    const fd = fleetDefaults;
    const pf = this.playerFleet;
    if (fd && typeof fd === 'object') {
      // 首次应用战役默认档前先快照当前玩家编队设置，关闭战役时可恢复
      if (!this._preCampaignFleetCfg) {
        this._preCampaignFleetCfg = {
          driveMode: pf.driveMode, attackMode: pf.attackMode, leaderPos: pf.leaderPos,
          rows: pf.rows, cols: pf.cols, spacing: pf.spacing, scatter: pf.scatter,
          attackRange_m: pf.attackRange_m, range_m: pf.range_m,
        };
      }
      if (fd.driveMode && [DRIVE_MODE.FOLLOW, DRIVE_MODE.HOLD, DRIVE_MODE.FREE].includes(fd.driveMode)) pf.driveMode = fd.driveMode;
      if (fd.attackMode && ATTACK_MODE_LIST.includes(fd.attackMode)) pf.attackMode = fd.attackMode;
      if (fd.leaderPos != null) pf.leaderPos = clamp(Number(fd.leaderPos) || 0, 0, 1);
      if (fd.rows != null) pf.rows = clamp(Math.round(Number(fd.rows) || 1), 1, FORM_LAYERS_MAX);
      if (fd.cols != null) pf.cols = clamp(Math.round(Number(fd.cols) || 1), 1, FORM_COLS_MAX);
      if (fd.spacing != null) pf.spacing = clamp(Number(fd.spacing) || 1, FORM_SPACING_MIN, FORM_SPACING_MAX);
      if (fd.scatter != null) pf.scatter = clamp(Number(fd.scatter) || 0, 0, 1);
      if (fd.attackRange_m != null) pf.attackRange_m = clamp(Number(fd.attackRange_m) || 0, 0, FLEET_ATTACK_RANGE_MAX);
      if (fd.range_m != null) pf.range_m = Math.max(0, Number(fd.range_m) || 0);
    } else if (this._preCampaignFleetCfg) {
      Object.assign(pf, this._preCampaignFleetCfg);
      this._preCampaignFleetCfg = null;
    }
    this._buildHud();
    this._bindHud();
    this._renderHud();
  }

  setDriveMode(mode) {
    const next = mode === DRIVE_MODE.FREE ? DRIVE_MODE.FREE
      : (mode === DRIVE_MODE.HOLD ? DRIVE_MODE.HOLD : DRIVE_MODE.FOLLOW);
    // 切到「驻留」：把指挥舰当前位姿冻结成编队锚点（之后玩家自己飞走，舰队留在原地）
    if (next === DRIVE_MODE.HOLD) {
      const p = this.getPlayer();
      if (p?.pos && p.quat) {
        this.holdPose = {
          pos: p.pos.slice(),
          vel: [0, 0, 0],
          quat: p.quat.clone ? p.quat.clone() : p.quat,
          up: this._upOf(p.quat),
          def: p.def,
        };
        // 冻结锚点相对天体中心的高精度偏移（渲染用，远星系不抖）
        const r = this.getPlayerRel?.();
        this.holdRel = r ? [r[0], r[1], r[2]] : null;
      }
    } else {
      this.holdPose = null;
      this.holdRel = null;
    }
    this.playerFleet.driveMode = next;
    this._renderHud();
  }

  setAttackMode(mode) {
    if (!ATTACK_MODE_LIST.includes(mode)) return;
    this.playerFleet.attackMode = mode;
    this._renderHud();
  }

  /** 设置指挥舰在编队中的纵深位置（0 = 队首，0.5 = 居中，1 = 队尾） */
  setLeaderPos(v) {
    this.playerFleet.leaderPos = Math.min(1, Math.max(0, Number(v) || 0));
    this._renderHud();
  }

  cycleRange() {
    const steps = [0, 50e3, 200e3, 1000e3];
    const i = steps.indexOf(this.playerFleet.range_m);
    this.playerFleet.range_m = steps[(i + 1) % steps.length] ?? 0;
    this._renderHud();
  }

  /** 阵型厚度（1~FORM_LAYERS_MAX 层） */
  setFormRows(v) {
    this.playerFleet.rows = Math.min(FORM_LAYERS_MAX, Math.max(1, Math.round(Number(v) || 1)));
    this._slotRandSeed = (this._slotRandSeed + 1) % 997;
    this._renderHud();
  }

  /** 阵型宽度（1~FORM_COLS_MAX 列） */
  setFormCols(v) {
    this.playerFleet.cols = Math.min(FORM_COLS_MAX, Math.max(1, Math.round(Number(v) || 1)));
    this._slotRandSeed = (this._slotRandSeed + 1) % 997;
    this._renderHud();
  }

  /** 阵型间距倍率（FORM_SPACING_MIN~FORM_SPACING_MAX） */
  setFormSpacing(v) {
    this.playerFleet.spacing = Math.min(FORM_SPACING_MAX, Math.max(FORM_SPACING_MIN, Number(v) || 1));
    this._renderHud();
  }

  /** 舰队零散度（0~1）：槽位三维随机打散 + 随队姿态小幅偏角 */
  setFormScatter(v) {
    this.playerFleet.scatter = Math.min(1, Math.max(0, Number(v) || 0));
    this._renderHud();
  }

  /** 编队攻击范围（0 = 无限制；滑块 0~1 直接映射到 0~FLEET_ATTACK_RANGE_MAX） */
  setAttackRangeFrac(v) {
    const f = clamp(Number(v) || 0, 0, 1);
    this.playerFleet.attackRange_m = f <= 0 ? 0 : f * FLEET_ATTACK_RANGE_MAX;
    this._renderHud();
  }

  /**
   * 玩家瞬移（穿虫洞/传送）后调用：下一帧把整支玩家编队按阵列一次性搬到玩家新位置，
   * 否则成员会留在旧星系、追不过来。
   */
  snapFleetToPlayer() {
    // 瞬移后旧的「驻留」锚点还停在原星系，必须重新锚到玩家新位置，
    // 否则驻留编队会按旧坐标重建，成员全被算到玩家附近。
    if (this.playerFleet.driveMode === DRIVE_MODE.HOLD) {
      const p = this.getPlayer?.();
      if (p?.pos && p.quat) {
        this.holdPose = {
          pos: p.pos.slice(),
          vel: [0, 0, 0],
          quat: p.quat.clone ? p.quat.clone() : p.quat,
          up: this._upOf(p.quat),
          def: p.def,
        };
        const r = this.getPlayerRel?.();
        this.holdRel = r ? [r[0], r[1], r[2]] : null;
      }
    }
    this._snapFleet = true;
  }

  /** 解散玩家编队：撤回控制，友舰恢复自主（面板随之隐藏） */
  disband() {
    let n = 0;
    const t = this.getEnvTime();
    for (const s of this.aiShips) {
      if (!s.playerFleet) continue;
      n++;
      s.playerFleet = false;
      s.rallying = null;            // 还在集结途中的也立即解除集结，否则会永远处于集结状态
      s.rallyJustArrived = false;
      s.renderRel = null;
      s.renderCamRel = null;
      s.renderQuat = null;
      const st = this.states.get(s);
      if (st) {
        this._setTarget(st, null); st.charge?.soundStop?.(); st.charge = null; st.off = null; st.wantFire = false;
        st.pendingFirePos = null; st.wander = null; st.vel.set(0, 0, 0);
      }
      this._disposeShipFx(s);
      this._releaseShip(s, t);      // 留在当前位置附近自主飞行，并可被再次集结
    }
    this.warpQueue = this.warpQueue.filter((it) => it?.s && it.s.playerFleet);
    for (const s of [...this.warpParked.keys()]) {
      if (s.playerFleet) continue;
      const fx = this.shipWarpFx.get(s);
      if (fx) fx.parkToIdle();
      this.warpParked.delete(s);
    }
    this.selected.clear();
    this.selecting = false;
    this._refreshRallyList();
    this._renderHud();
    this.onBanner(L(`已解散编队（${n} 艘，舰船保留并可再次集结）`, `Fleet disbanded (${n}, ships remain and can be rallied again)`));
    return n;
  }

  /**
   * 解散时释放单舰：按当前所在位置锚定到最近天体（轨道参数在当前时刻与当前位置严格对齐），
   * 让它留在原地附近继续自主飞行，并且所在星系判定正确、可以被再次集结。
   */
  _releaseShip(s, t = 0) {
    if (!s?.pos) return;
    const bk = this._nearestBodyKeyForPos(s.pos);
    s.bodyKey = bk;
    const c = bodyGamePos(bk);
    const cx = c[0], cy = c[1], cz = c[2];
    s.center = [cx, cy, cz];
    const rx = s.pos[0] - cx, ry = s.pos[1] - cy, rz = s.pos[2] - cz;
    const R = Math.max(Math.hypot(rx, ry, rz), 1);
    s.R = R;
    const e1 = [rx / R, ry / R, rz / R];
    // e2：垂直于 e1 与世界上方向（e1 接近极轴时改用 x 轴做参考）
    const up = Math.abs(e1[1]) > 0.98 ? [1, 0, 0] : [0, 1, 0];
    let e2 = [
      up[1] * e1[2] - up[2] * e1[1],
      up[2] * e1[0] - up[0] * e1[2],
      up[0] * e1[1] - up[1] * e1[0],
    ];
    const l = Math.hypot(e2[0], e2[1], e2[2]) || 1;
    e2 = [e2[0] / l, e2[1] / l, e2[2] / l];
    s.e1 = e1;
    s.e2 = e2;
    const omega = s.omega ?? 0;
    // updateAiPoses 里角度 = phase + omega * env.time；取这个相位让当前角度为 0 → 位置不跳
    s.phase = -omega * t;
    s.static = false;
    s.patrol = null;
    s.holdTo = null;
    s.dockedTo = null;
    s.engaged = false;
    s.fleetCtl = null;
    s.aiVel = [0, 0, 0];
    s.vel = [0, 0, 0];
    s.relBody = [rx, ry, rz];
  }

  toggleShip(id) {
    if (!id) return;
    if (this.selected.has(id)) this.selected.delete(id);
    else this.selected.add(id);
    this._refreshRallyList();
  }

  clearSelection() {
    this.selected.clear();
    this._refreshRallyList();
  }

  // ---------------- 主循环
  update(dt, camRender) {
    this.time += dt;
    const player = this.getPlayer();
    // 刷新成员集合（成员只在场景加载/换船时增删）
    this._shipSet.clear();
    for (const s of this.aiShips) if (s) this._shipSet.add(s);
    this._rebuildFleets(player);
    // 指挥舰阵亡/更换交接必须在状态清理前做：旧指挥舰的高精度 homeRel/off 还在 states 里
    for (const fleet of this.fleets) this._handoffLeader(fleet);

    for (const s of this.states.keys()) {
      if (!this._shipSet.has(s) || s.dead) this._disposeState(s);
    }
    // T4: 目标配额表按当前状态重建（存活目标的在锁数），避免增删舰导致计数漂移
    this.targetQuota.clear();
    for (const st of this.states.values()) {
      const sh = st.target?.kind === 'ship' ? st.target.ship : null;
      if (sh && !sh.dead) this.targetQuota.set(sh.id, (this.targetQuota.get(sh.id) ?? 0) + 1);
    }
    // 渲染插值快照：本 tick 更新前的偏移/姿态记为 prev，updateRenderRel 在 prev→cur 间按
    // renderAlpha（main 每帧传入 aiAcc/AI_DT）插值，消除 AI 30 Hz 固定步在 60 Hz 下的跳步。
    for (const [s, st] of this.states) {
      if (!st.prevOff) st.prevOff = new Vector3();
      if (!st.prevQuat) st.prevQuat = new Quaternion();
      if (s.quat) st.prevQuat.copy(s.quat);
      if (st.off && s.quat) {
        st.prevOff.copy(st.off);
        st.prevOk = true;
      } else st.prevOk = false;
    }

    const now = new Set();
    for (const fleet of this.fleets) {
      const lead = this._leaderPose(fleet, player);
      if (!lead) continue;
      // 整个舰队共用同一个参考姿态：位置与朝向都基于它
      const bodyKey = fleet.leaderShip?.bodyKey ?? fleet.ships[0]?.bodyKey ?? null;
      const driveMode = fleet.id === 'player'
        ? this.playerFleet.driveMode
        : (fleet.cfg?.driveMode ?? DRIVE_MODE.FOLLOW);
      // 定点防守的编队：阵型参考姿态在首帧锁死。否则指挥舰一转头瞄准，
      // 整个阵型的槽位就绕着它旋转，看起来像友舰在「原地打转」。
      if (!this.formQuatLock.has(fleet.id)) this.formQuatLock.set(fleet.id, lead.quat.clone());
      fleet.formQuat = (fleet.id === 'player' || driveMode !== DRIVE_MODE.HOLD)
        ? this._fleetQuat(lead, fleet, dt)
        : this.formQuatLock.get(fleet.id);
      fleet.leadPos = lead.pos.slice();
      // T5.3 领航过弯检测：角速度 > 0.3 rad/s 持续 0.2s → 发 turnStart，成员按横排列号依次延迟
      {
        const ts = this.fleetTurnState.get(fleet.id) ?? { prev: null, t: 0, on: false };
        if (!ts.prev) ts.prev = lead.quat.clone ? lead.quat.clone() : new Quaternion().copy(lead.quat);
        else {
          const ang = ts.prev.angleTo(lead.quat);
          const rate = dt > 0 ? ang / dt : 0;
          if (rate > 0.3) ts.t += dt; else { ts.t = 0; ts.on = false; }
          if (ts.t >= 0.2 && !ts.on) {
            ts.on = true;
            const baseLen = Math.max(60, lead.def?.length_m ?? 300);
            for (const s of fleet.ships) {
              if (s.dead || s === fleet.leaderShip) continue;
              const st = this.states.get(s);
              if (!st) continue;
              const slotIdx = (fleet.slotOf?.get(s.id) ?? 0) + (fleet.id === 'player' ? 1 : 0);
              const slot = fleet.slots?.[slotIdx];
              const rank = slot ? Math.min(3, Math.round(Math.abs(slot.x) / (baseLen * 1.3))) : 0;
              st.quatDelay = 0.1 * rank;
              if (!st.quatHoldQuat) st.quatHoldQuat = new Quaternion();
              st.quatHoldQuat.copy(fleet.formQuat ?? lead.quat);
            }
          }
          if (ts.prev.copy) ts.prev.copy(lead.quat); else ts.prev = lead.quat.clone();
        }
        this.fleetTurnState.set(fleet.id, ts);
      }
      const offset = fleet.id === 'player' ? 1 : 0;
      // 场景编辑器里预设的编队（非玩家集结）：首帧直接按阵列槽位摆好，
      // 不再让成员从各自部署点飞过来「集结」。
      const preform = fleet.id !== 'player' && !this.preformedFleets.has(fleet.id);
      const snap = (this._snapFleet && fleet.id === 'player') || preform;
      for (const s of fleet.ships) {
        if (s.dead) continue;
        // 用固定分配的号位（不是数组下标），成员增减时不会整队换位
        const slotIdx = (fleet.slotOf?.get(s.id) ?? 0) + offset;
        if (snap) {
          // 玩家刚穿虫洞瞬移：直接把成员搬到「指挥舰新位置 + 阵列槽位」，一步到位跟上
          s.rallying = null;
          let slot = fleet.slots?.[slotIdx] ?? fleet.slots?.[fleet.slots.length - 1];
          // 槽位表缺失/退化时就地合成一个偏移，绝不让所有成员回退到同一个点
          // （槽位 0 是指挥舰原点，只有它允许是零偏移）
          if (!slot || (slotIdx > 0 && Math.hypot(slot.x, slot.y, slot.z) < 1)) {
            const L = (s.def?.length_m ?? 300) * 1.6;
            const k = slotIdx % 6;
            slot = {
              x: ((k % 3) - 1) * L,
              y: (Math.floor(k / 3) - 0.5) * L,
              z: -Math.ceil(slotIdx / 6) * L,
            };
          }
          // 虫洞瞬移 snap：刻意用领航瞬时姿态，保持一步到位（不走姿态低通）
          const formQuat = lead.quat;
          _v.set(slot.x, slot.y, slot.z).applyQuaternion(formQuat);
          const st = this._state(s);
          if (!st.off) st.off = new Vector3();
          st.off.copy(_v);
          st.vel.set(0, 0, 0);
          if (st.jitter) st.jitter.set(0, 0, 0);
          st.prevLead = [lead.pos[0], lead.pos[1], lead.pos[2]];
          this._placeAtLead(s, lead, _v);
          s.vel = [0, 0, 0];
          s.aiVel = [0, 0, 0];
          s.quat.copy(formQuat);
          st.prevOk = false;   // 瞬移不插值（否则两帧间会拉出一条横跨全图的残影）
        }
        if (s.rallying) continue;
        this._updateShip(s, this._state(s), dt, fleet, slotIdx, lead, camRender, player);
        now.add(s);
      }
      if (preform) this.preformedFleets.add(fleet.id);
    }
    this._snapFleet = false;
    // 集结（曲速）中的舰：由 rally 状态机接管
    for (const s of this.aiShips) {
      if (!s.rallying || s.dead) continue;
      this._updateRally(s, this._state(s), dt);
      now.add(s);
    }

    for (const s of this.controlled) {
      if (now.has(s) || s.rallying) continue;
      s.engaged = false;
      s.fleetCtl = null;
      s.aiVel = [0, 0, 0];
      s.renderRel = null;
      s.renderCamRel = null;
      s.renderQuat = null;
    }
    for (const s of now) {
      s.fleetCtl = true;
      s.engaged = true;
    }
    this.controlled = now;

    this.hudTick += dt;
    if (this.hudTick > 0.4) { this.hudTick = 0; this._renderHud(); }
  }

  /**
   * T6: 武器调度与表现（每渲染帧调用，不跟 AI 固定步长——开火节奏/充能/光束视觉必须跟帧）。
   * 必须在 update(dt)（所有舰位姿/目标更新）之后调用。
   */
  updateWeapons(dt, camRender, physDt = dt) {
    this._physDt = physDt;   // 本帧真实推进的物理时间（相机位移补偿 + 速度继承都必须用它，不能用 raw dt）
    const player = this.getPlayer();
    // 开火调度（必须在所有舰的位姿/目标都更新之后）
    this._dispatchFire(camRender, player);
    // 充能推进（汇聚球 → 到点亮光束）
    for (const [s, st] of this.states) {
      if (st.charge) this._updateCharge(s, st, dt, camRender, player);
    }
    // 光束推进：PhaserBeam 只有 update 才会真正显示（active/透明度/生长），
    // 少了这一步，友军开火就只有伤害和音效、看不到光束。
    // 空闲光束（大舰队 96 艘静默时全部空闲）不推进：只在正在显示/充能时 update
    for (const st of this.states.values()) {
      const b = st.beam;
      if (b && (b.visible || b.active > 0)) b.update(dt);
    }
  }

  /** 冻结所有 AI 行为时调用：清掉正在充能/在飞/已射出的 AI 武器，避免冻结后继续造成伤害 */
  setFrozen(frozen) {
    this.frozen = !!frozen;
    if (!this.frozen) return;
    for (const [s, st] of this.states) {
      st.charge?.soundStop?.();
      st.charge = null;
      st.pendingFirePos = null;
      st.wantFire = false;
      st.aim = null;
      if (st.beam) st.beam.stopNow();
      const fx = this.chargeFx.get(s);
      if (fx?.balls) fx.balls.visible = false;
    }
    this.torpEnemy.clear();
    this.torpFriendly.clear();
    this.boomFx?.clear?.();
  }

  // ---------------- 编队组装
  _rebuildFleets(player) {
    const map = new Map();
    for (const s of this.aiShips) {
      if (s.dead || s.def?.kind === 'station') continue;
      if (s._tractorHeld) continue;     // 牵引光束接管中：不参与编队槽位/跟随，松开后自然归队
      if (s._tractorParked) continue;   // 牵引松开后原地停靠：不再编队飞回旧槽位
      const cfg = s.def?.fleet ?? null;
      const inPlayer = s.playerFleet === true || cfg?.id === 'player';
      if (!inPlayer && !cfg?.id) continue;
      // 自主 AI 模式（缠斗 dogfight / 战斗机 fighter）必须交给 npcCombat 驱动：
      // 若仍纳入编队伺服，fleetCtl 会让 npcCombat 直接跳过这艘船，实际永远不会进入缠斗/战斗机逻辑。
      // 实例仍可保留 fleet 字段用于阵营/编队标记，只是不参与编队槽位与阵型移动。
      if (!inPlayer && (s.def?.aiMode === 'dogfight' || s.def?.aiMode === 'fighter')) continue;
      // 战役脚本接管的舰由脚本驱动；被玩家集结收编（playerFleet）后交回编队 AI
      if (s.campaignScripted && !s.playerFleet) continue;
      const id = inPlayer ? 'player' : cfg.id;
      let f = map.get(id);
      if (!f) {
        // 实例上的 fleet 是原始 JSON 字段（range_km / fire_range_km / speed_mps…），
        // 统一规范化成 range_m / fireRange_m / spacing / cols / layers 等，供 AI 直接使用。
        f = { id, cfg: (cfg ? (normalizeFleet(cfg) ?? cfg) : {}), ships: [], leaderId: null, leaderShip: null };
        map.set(id, f);
      }
      f.ships.push(s);
      if (cfg?.leader) f.leaderId = s.id;
    }
    const out = [];
    for (const f of map.values()) {
      f.ships.sort((a, b) => String(a.id).localeCompare(String(b.id)));
      f.leaderId = f.leaderId ?? f.ships[0]?.id ?? null;
      f.leaderShip = f.ships.find((s) => s.id === f.leaderId) ?? f.ships[0] ?? null;
      const isPlayer = f.id === 'player';
      // 槽位固定分配：阵亡/离队舰的号位保留、不再从列表里删掉。
      // 以前删掉会让后面的幸存舰整体移号 + 按剩余数量重建槽位（跨过列数阈值还会整队换阵），
      // 表现就是「击毁一艘后整支编队位置突然变了一次」。现在槽位表整个舰队生命周期只建一次。
      let order = this.slotAssign.get(f.id);
      const firstBuild = !order;
      let oset = this.slotAssignSet.get(f.id);
      if (!order) { order = []; oset = new Set(); this.slotAssign.set(f.id, order); this.slotAssignSet.set(f.id, oset); }
      let orderChanged = false;
      for (const s of f.ships) {
        if (oset.has(s.id)) continue;
        oset.add(s.id); order.push(s.id); orderChanged = true;
      }
      // 首次建表：槽位 0 固定留给初始指挥舰（阵型以它为原点）
      if (firstBuild && !isPlayer) {
        const li = f.leaderId ? order.indexOf(f.leaderId) : -1;
        if (li > 0) { order.splice(li, 1); order.unshift(f.leaderId); }
      }
      const count = order.length + (isPlayer ? 1 : 0);
      const sig = isPlayer
        ? `${this.playerFleet.rows}|${this.playerFleet.cols}|${this.playerFleet.leaderPos}|${this._slotRandSeed}|${(this.playerFleet.spacing ?? 1).toFixed(2)}|${(this.playerFleet.scatter ?? 0).toFixed(2)}`
        : '';
      let table = this.slotTables.get(f.id);
      if (!table || table.count !== count || table.sig !== sig) {
        // 间距基准取全队最大舰长（玩家滑块改阵型时随当前成员重算；敌方只建一次，之后不因舰只阵亡收缩间距）
        let baseLen = table?.baseLen ?? (isPlayer ? (player?.def?.length_m ?? 300) : 0);
        for (const s of f.ships) baseLen = Math.max(baseLen, s.def?.length_m ?? 300);
        let slots;
        if (isPlayer) {
          slots = formationSlots(count, Math.max(60, baseLen), this.playerFleet.leaderPos,
            this.playerFleet.rows, this.playerFleet.cols, (i) => this._slotRand(f.id, i + 1),
            this.playerFleet.spacing ?? 1, this.playerFleet.scatter ?? 0);
        } else {
          // 敌方编队支持在 fleet 配置里指定列数/层数/整体间距倍率（默认沿用标准长方体阵型）
          const ls = Math.max(1, Math.round(f.cfg.layers ?? 2));
          const cs = Math.max(1, Math.round(f.cfg.cols ?? 3));
          const sp = Number.isFinite(f.cfg.spacing) && f.cfg.spacing > 0 ? f.cfg.spacing : 1;
          slots = formationSlots(count, Math.max(60, baseLen), (f.cfg.leaderPos ?? 0.5), ls, cs);
          if (sp !== 1) for (const sl of slots) { sl.x *= sp; sl.y *= sp; sl.z *= sp; }
        }
        // 阵型外缘半径：指挥舰在限定活动范围内移动时要扣掉这块，保证整支编队不越界
        let slotRadius = 0;
        for (const sl of slots) slotRadius = Math.max(slotRadius, Math.hypot(sl.x, sl.y, sl.z));
        table = { count, sig, baseLen, slots, slotRadius };
        this.slotTables.set(f.id, table);
      }
      f.slots = table.slots;
      f.slotRadius = table.slotRadius;
      // 号位索引表复用：只有成员数变化（新舰加入）时才重建 Map
      let so = this.slotOfTables.get(f.id);
      if (orderChanged || !so || so.size !== order.length) {
        so = new Map();
        for (let i = 0; i < order.length; i++) so.set(order[i], i);
        this.slotOfTables.set(f.id, so);
      }
      f.slotOf = so;
      // 当前指挥舰在槽位表里的号位（换指挥舰时成员槽位相对它平移，不重排槽位表）
      f.leaderSlot = isPlayer ? 0 : Math.max(0, order.indexOf(f.leaderId));
      out.push(f);
    }
    this.fleets = out;
  }

  /**
   * 指挥舰阵亡/更换时的无跳变交接：
   * 新指挥舰原地接任（homeRel = 旧指挥舰高精度位置 + 它在阵中的槽位偏移），
   * 其余成员 off 同步平移，交接瞬间所有舰的世界位置保持不变；之后才平滑伺服回各自槽位。
   */
  _handoffLeader(fleet) {
    if (fleet.id === 'player') return;
    const prev = this.leaderRef.get(fleet.id) ?? null;
    const next = fleet.leaderShip ?? null;
    this.leaderRef.set(fleet.id, next);
    if (!prev || !next || prev === next) return;
    const nst = this.states.get(next);
    if (!nst) return;
    const pst = this.states.get(prev);
    // 新指挥舰旧槽位偏移（= 它相对旧指挥舰的位置）
    const d = nst.off;
    const dx = d ? d.x : 0, dy = d ? d.y : 0, dz = d ? d.z : 0;
    const handoffHold = (fleet.cfg?.driveMode ?? DRIVE_MODE.FOLLOW) === DRIVE_MODE.HOLD;
    if (handoffHold) {
      // 定点防守：指挥舰不机动，center 一直停在旧指挥舰的位置，新指挥舰的 center 也还是那里；
      // homeRel 必须 = 相对该 center 的偏移（渲染/落位都是 center + homeRel），所以照旧累加。
      if (pst?.homeRel && pst.off) {
        nst.homeRel = new Vector3(
          pst.homeRel.x + pst.off.x + dx,
          pst.homeRel.y + pst.off.y + dy,
          pst.homeRel.z + pst.off.z + dz,
        );
      } else if (!nst.homeRel) {
        nst.homeRel = next.relBody
          ? new Vector3(next.relBody[0], next.relBody[1], next.relBody[2])
          : (next.center
            ? new Vector3(next.pos[0] - next.center[0], next.pos[1] - next.center[1], next.pos[2] - next.center[2])
            : new Vector3(0, 0, 0));
      }
    } else {
      // 跟随/自由巡航：新指挥舰的 center 每帧由 _placeAtLead 置成 home（= 它接任时的绝对位置），
      // 渲染是「(center − 相机锚点) + homeRel + off」，所以 homeRel 必须为 0。
      // 旧代码把「旧指挥舰 homeRel(≈0) + 它当指挥舰时的游走偏移 pst.off + 槽位差 d」写进 homeRel，
      // 但这段其实是旧指挥舰相对 home 的小量，却又一次叠在 (center − 锚点) 上：
      // 指挥舰一被打掉，整支编队的渲染位置就一次性偏出「旧指挥舰游走偏移 + d」（可达几公里~活动半径 20+ km），
      // 而且之后每次换指挥舰继续累加 —— 表现就是「打着打着全队突然跳远了一大截」。
      nst.homeRel = new Vector3(0, 0, 0);
    }
    nst.home = next.pos.slice();
    if (!nst.off) nst.off = new Vector3();
    nst.off.set(0, 0, 0);
    if (!nst.prevOff) nst.prevOff = new Vector3();
    nst.prevOff.set(0, 0, 0);
    nst.vel.set(0, 0, 0);
    nst.wander = null;
    nst.wanderT = 0;
    nst.prevLead = null;
    nst.prevOk = false;
    nst.quatDelay = 0;
    nst.quatHoldQuat = null;
    for (const s of fleet.ships) {
      if (s === next) continue;
      const st = this.states.get(s);
      if (!st) continue;
      if (st.off) {
        st.off.x -= dx; st.off.y -= dy; st.off.z -= dz;
        if (!st.prevOff) st.prevOff = new Vector3();
        st.prevOff.copy(st.off);
        st.vel.set(0, 0, 0);
      }
      st.prevLead = null;
      st.prevOk = false;
      st.quatDelay = 0;
      st.quatHoldQuat = null;
    }
  }

  /** 槽位偏移（相对当前指挥舰所在槽位，小量）：换指挥舰后阵型整体平移而不重排 */
  _slotOffset(fleet, slotIdx, out) {
    const slots = fleet.slots;
    const sl = slots?.[slotIdx] ?? slots?.[slots.length - 1];
    const ls = fleet.leaderSlot != null ? (slots?.[fleet.leaderSlot] ?? null) : null;
    if (!sl) { out.set(0, 0, 0); return out; }
    out.set(sl.x - (ls?.x ?? 0), sl.y - (ls?.y ?? 0), sl.z - (ls?.z ?? 0));
    return out;
  }

  _leaderPose(fleet, player) {
    if (fleet.id === 'player') {
      // 驻留模式：编队锚点冻结在切换那一刻的位置/姿态，玩家可以自由飞走、舰队留在原地
      if (this.playerFleet.driveMode === DRIVE_MODE.HOLD && this.holdPose) {
        return this.holdPose;
      }
      if (!player?.pos) return null;
      return {
        pos: player.pos,
        vel: player.vel ?? [0, 0, 0],
        quat: player.quat,
        up: this._upOf(player.quat),
        def: player.def,
      };
    }
    const s = fleet.leaderShip;
    if (!s) return null;
    return { pos: s.pos, vel: s.vel, quat: s.quat, up: this._upOf(s.quat), def: s.def };
  }

  _upOf(q) {
    if (!q) return [0, 1, 0];
    _up.set(0, 1, 0).applyQuaternion(q);
    return [_up.x, _up.y, _up.z];
  }

  _leaderForward(lead) {
    _v.set(0, 0, 1).applyQuaternion(lead.quat);
    return [_v.x, _v.y, _v.z];
  }

  /**
   * 编队参考姿态 = 指挥舰的完整姿态（船头 + 上方 + 横滚全部一致），
   * T5：返回按 FORM_TURN 低通后的副本（不再直接返回 lead.quat 引用），
   * 领航急转/滚转时阵面连续缓动，成员伺服不再追“瞬移”的槽位。
   */
  _fleetQuat(lead, fleet = null, dt = 0) {
    if (!fleet) return lead.quat;
    let q = this.fleetSmoothQuat.get(fleet.id);
    if (!q) {
      q = lead.quat.clone ? lead.quat.clone() : new Quaternion().copy(lead.quat);
      this.fleetSmoothQuat.set(fleet.id, q);
    }
    if (dt > 0 && !(this._snapFleet && fleet.id === 'player')) {
      q.rotateTowards(lead.quat, FORM_TURN * dt);
    } else {
      q.copy(lead.quat);
    }
    return q;
  }

  _slotWorld(lead, slot, quat = lead.quat) {
    _v.set(slot.x, slot.y, slot.z).applyQuaternion(quat);
    return [lead.pos[0] + _v.x, lead.pos[1] + _v.y, lead.pos[2] + _v.z];
  }

  _maxSpeed() {
    const g = CONFIG.rcsGear?.speeds_mps ?? [1000];
    return g[g.length - 1];   // 低速脉冲不超过末档（1000 m/s）
  }

  /** 槽位随机偏移的确定性随机数（[-1, 1]）：同一编队同一号位恒定，不会帧间抖动 */
  _slotRand(fleetId, idx) {
    const h = Math.sin((Number(this._slotRandSeed) % 997) * 0.37 + idx * 12.9898 + String(fleetId).length * 7.233) * 43758.5453;
    return (h - Math.floor(h)) * 2 - 1;
  }

  /** 重新洗牌编队槽位随机偏移（换阵型/改厚度宽度时调用） */
  reshuffleSlots() {
    this._slotRandSeed = (this._slotRandSeed + 1) % 997;
    this._renderHud();
  }

  /** 自主巡航档（自由飞行 / 脱离追击的基础速度）：低速脉冲 600 m/s（第 7 档） */
  _cruiseSpeed() {
    const g = CONFIG.rcsGear?.speeds_mps ?? [1000];
    return g[Math.min(g.length - 1, 6)];
  }

  // ---------------- 单舰更新
  _updateShip(s, st, dt, fleet, slotIdx, lead, camRender, player) {
    s._fleetId = fleet.id;
    const isPlayerFleet = fleet.id === 'player';
    const drive = isPlayerFleet ? this.playerFleet.driveMode : (fleet.cfg.driveMode ?? DRIVE_MODE.FOLLOW);
    const attack = isPlayerFleet ? this.playerFleet.attackMode : (fleet.cfg.attackMode ?? ATTACK_MODE.GUARD);
    if (attack !== ATTACK_MODE.ORBIT) st.orbit = null;   // 切出环绕：清空车道状态
    st.attackMode = attack;                              // 供开火闸门判断（环绕模式放宽船头对准要求）
    const range = isPlayerFleet ? this.playerFleet.range_m : (fleet.cfg.range_m ?? 0);
    // 编队专属速度上限（fleet.speed_mps）：0/缺省沿用默认，否则压低全队巡航/伺服速度
    const fleetSpeed = Number(fleet.cfg?.speed_mps) || 0;
    const maxSpeed = fleetSpeed > 0 ? Math.min(this._maxSpeed(), fleetSpeed) : this._maxSpeed();

    st.phaserCd -= dt;
    st.torpCd -= dt;
    st.targetCd -= dt;
    this._updateTarget(s, st, dt, attack, fleet.id, lead);

    // 没有目标时清掉上一场战斗的残留状态（脱离阶段/瞄准/充能），避免原地反复扭头/收尾动作
    if (!st.target) {
      st.phase = 'approach';
      st.orbit = null;
      // 光束还在播时保留 aim：淡出阶段仍要按它重锚定，否则光束会冻在半空
      if (st.beam.active <= 0.01) st.aim = null;
      if (st.charge) {
        st.charge.soundStop?.();
        st.charge = null;
        const fx = this.chargeFx.get(s);
        if (fx) fx.balls.visible = false;
      }
    }

    const isLeader = !isPlayerFleet && fleet.leaderShip === s;

    // 曲速中（玩家蓄力/已进入曲速）：编队舰刚性钉在各自槽位，一直跟着指挥舰飞。
    // 曲速速度远超编队伺服的速度上限，若继续用速度伺服会全部掉队（表现在大部队
    // 落在指挥舰后面很长一段距离）；这里直接按槽位贴住：物理位置用槽位偏移，
    // 渲染用「指挥舰高精度相对偏移（env.rel）+ 槽位偏移」（在 updateWarpFx 里算，
    // 不依赖绝对坐标，远星系也不会被量化成几十公里台阶）。
    const ws = this.getWarpState?.();
    const playerWarp = isPlayerFleet && !!ws && (ws.active === true || ws.pending === true);
    const parked = isPlayerFleet ? this.warpParked.get(s) : null;
    if (parked) {
      // 本次曲速「原地待命」的成员：位置/姿态冻结在自己原地（绝不跟到玩家身边），
      // 只在原地播放一遍启动动画的星芒；什么时候加入由 updateWarpFx 的队列决定。
      s.pos = [parked.pos[0], parked.pos[1], parked.pos[2]];
      if (parked.center && parked.bodyRel) {
        s.center = parked.center.slice();
        s.relBody = parked.bodyRel.slice();
      }
      if (parked.quat) s.quat.copy(parked.quat);
      s.vel = [0, 0, 0];
      s.aiVel = [0, 0, 0];
      s.fleetVel = [0, 0, 0];
      st.vel.set(0, 0, 0);
      st.off = null;
      st.prevOk = false;
      st.wantFire = false;
      return;
    }
    if (playerWarp && drive === DRIVE_MODE.FOLLOW && !isLeader) {
      const slot = fleet.slots[slotIdx] ?? fleet.slots[fleet.slots.length - 1];
      // 曲速刚性贴槽：刻意用领航瞬时姿态，保持既有行为
      const formQuat = lead.quat;
      _v.set(slot.x, slot.y, slot.z).applyQuaternion(formQuat);
      if (!st.off) st.off = new Vector3();
      st.off.copy(_v);
      st.vel.set(0, 0, 0);
      if (st.jitter) st.jitter.set(0, 0, 0);
      st.prevLead = [lead.pos[0], lead.pos[1], lead.pos[2]];
      this._placeAtLead(s, lead, _v);
      s.vel = [0, 0, 0];
      s.aiVel = [0, 0, 0];
      s.fleetVel = [lead.vel?.[0] ?? 0, lead.vel?.[1] ?? 0, lead.vel?.[2] ?? 0];
      s.quat.copy(formQuat);
      st.prevOk = false;                 // 曲速刚性贴槽：不插值（否则进曲速瞬间拉出长条残影）
      st.wantFire = false;               // 曲速中不开火
      return;
    }
    let aimPos = null;
    let fullAim = false;
    if (attack !== ATTACK_MODE.HOLD && st.target) {
      const tp = this._targetPos(st.target, player);
      const rangeR = this._attackRangeOf(fleet.id);
      const detectR = rangeR != null ? Math.max(DETECT_RANGE, rangeR) : DETECT_RANGE;
      const inRange = tp && (rangeR == null || dist3(lead.pos, tp) <= rangeR);
      if (tp && inRange && dist3(s.pos, tp) <= detectR) {
        st.lastTargetPos = tp;
        // 固守开火：位置不动，姿态全力指向目标（像炮塔）
        // 随队瞄准：只允许小幅调整姿态，保持编队姿态
        if (attack === ATTACK_MODE.GUARD || attack === ATTACK_MODE.FOCUS) { aimPos = tp; fullAim = true; }
        else if (attack === ATTACK_MODE.AIM) aimPos = tp;
      }
    }
    // 远星系绝对坐标 ULP > 100 m：aimPos − s.pos 会被量化成台阶，转向一顿一顿。
    // 改用相机相对小量算方向（全精度），朝向目标连续平滑。
    let aimDir = null;
    if (aimPos && this._aimDirCamRel(s, st.target, camRender, player, _aimDirTmp)) aimDir = _aimDirTmp;

    if (attack === ATTACK_MODE.PURSUE && st.target && this._targetPos(st.target, player)) {
      // 高速机动：用本舰在编队里的槽位当「进攻阵面偏移」——各舰从不同方向包抄，
      // 而不是全部扑向目标同一点（那会挤成一团）。偏移量做上限收缩，避免太散。
      let appOff = null;
      if (!isLeader) {
        this._slotOffset(fleet, slotIdx, _offT).applyQuaternion(fleet.formQuat ?? lead.quat);
        _v.copy(_offT);
        const m = _v.length();
        const ks = m > 2500 ? 2500 / m : 1;
        appOff = [_v.x * ks, _v.y * ks, _v.z * ks];
      }
      this._pursue(s, st, dt, player, lead, appOff, aimDir);
    } else if (attack === ATTACK_MODE.ORBIT && st.target && this._targetPos(st.target, player)) {
      // 环绕攻击：围绕目标平滑「俯仰 + 横滚 + 偏航」绕飞，边绕边打
      this._orbit(s, st, dt, fleet, slotIdx, lead, player);
    } else if ((drive === DRIVE_MODE.FOLLOW || drive === DRIVE_MODE.HOLD) && !isLeader) {
      const slot = fleet.slots[slotIdx] ?? fleet.slots[fleet.slots.length - 1];
      // 槽位与姿态都用编队参考姿态 → 全队共面、朝向一致，成为规整长方体阵列
      // 驻留模式下 lead 是冻结锚点（_leaderPose 返回 holdPose），因此成员停在原地不动
      let formQuat = fleet.formQuat ?? lead.quat;
      // T5.3 过弯依次延迟：延迟期内保持上一姿态，延迟结束后才跟随平滑后的编队姿态
      if (st.quatDelay > 0) {
        st.quatDelay -= dt;
        if (st.quatHoldQuat) formQuat = st.quatHoldQuat;
      } else if (st.quatHoldQuat) {
        st.quatHoldQuat = null;
      }
      // T5.2 槽位随速度拉伸：领航超过巡航档时纵深 ×(1 + v/vmax×0.3)
      const lv = lead.vel ? Math.hypot(lead.vel[0], lead.vel[1], lead.vel[2]) : 0;
      const stretch = (drive === DRIVE_MODE.FOLLOW && lv > this._cruiseSpeed())
        ? 1 + Math.min(1, lv / Math.max(1, maxSpeed)) * 0.3 : 1;
      // 目标偏移在小量空间里算好再传下去：远星系用绝对坐标相减会被量化成百公里台阶
      // 槽位减去当前指挥舰所在槽位：指挥舰阵亡换人后阵型整体平移、不重排
      this._slotOffset(fleet, slotIdx, _offT);
      _offT.z *= stretch;
      _offT.applyQuaternion(formQuat);
      const target = [lead.pos[0] + _offT.x, lead.pos[1] + _offT.y, lead.pos[2] + _offT.z];
      this._servo(s, st, dt, target, lead, maxSpeed, aimPos, fullAim, formQuat, _offT,
        aimDir ? { aimDir } : null);
    } else if (isLeader) {
      // 敌方/独立编队的指挥舰：围绕自己的活动区自主巡航（锚点固定，不会一路漂走）
      if (!st.home) {
        st.home = s.pos.slice();
        // 指挥舰「相对所在天体中心」的高精度偏移：优先用 updateAiPoses 给的 relBody，
        // 否则用 pos−center（一次性，常量误差）。之后 homeRel + off 即可精确渲染，避免远星系抖动。
        st.homeRel = s.relBody
          ? new Vector3(s.relBody[0], s.relBody[1], s.relBody[2])
          : new Vector3(s.pos[0] - s.center[0], s.pos[1] - s.center[1], s.pos[2] - s.center[2]);
      }
      if (drive === DRIVE_MODE.HOLD) {
        // 定点防守：指挥舰原地不动，只允许原地转向瞄准/开火
        s.pos = st.home.slice();
        if (st.homeRel && s.center) s.relBody = [st.homeRel.x, st.homeRel.y, st.homeRel.z];
        s.vel = [0, 0, 0];
        s.aiVel = [0, 0, 0];
        s.fleetVel = [0, 0, 0];
        if (st.off) st.off.set(0, 0, 0);
        st.prevLead = [s.pos[0], s.pos[1], s.pos[2]];
        if (aimPos) {
          if (aimDir) _v3.set(aimDir[0], aimDir[1], aimDir[2]);
          else _v3.set(aimPos[0] - s.pos[0], aimPos[1] - s.pos[1], aimPos[2] - s.pos[2]);
          if (_v3.lengthSq() > 1e-6) {
            s.quat.rotateTowards(attitude(_v3.normalize(), this._upOf(s.quat), 0), TURN_RATE * dt);
          }
        }
      } else {
        const self = { pos: st.home, vel: [0, 0, 0], quat: s.quat, up: this._upOf(s.quat) };
        // 编队活动范围按整队算：指挥舰的游走半径 = 总范围 − 阵型外缘半径，整队都留在 30 km 内
        const leadRange = (!isPlayerFleet && range > 0)
          ? Math.max(5000, range - (fleet.slotRadius ?? 0))
          : range;
        this._freeFly(s, st, dt, self, leadRange, maxSpeed, aimPos, fullAim, aimDir);
      }
    } else {
      // 自由飞行
      this._freeFly(s, st, dt, lead, range, maxSpeed, aimPos, fullAim, aimDir);
    }

    // 是否希望开火（真正放行由 _dispatchFire 统一调度：错开 220 ms、轮转）
    st.wantFire = attack !== ATTACK_MODE.HOLD;
  }

  /**
   * 开火调度：所有编队舰共用一个闸门，任意两艘之间至少间隔 ~220 ms；
   * 按「最久未开火」优先放行，因此不会有某艘舰一直轮不到。
   */
  _dispatchFire(camRender, player) {
    const ready = [];
    for (const s of this.controlled) {
      const st = this.states.get(s);
      if (!st?.wantFire || !st.target) continue;
      if (!sameAnchor(s.pos, camRender)) continue;         // 远系舰：不参与交火调度
      if (!this._validTarget(st.target, s)) continue;     // 目标已被摧毁/玩家已阵亡/友军：不再开火
      if (st.charge) continue;                            // 正在充能
      if (st.phaserCd > 0 && st.torpCd > 0) continue;     // 全部在冷却
      const tp = this._targetPos(st.target, player);
      if (!tp) continue;
      if (dist3(s.pos, tp) > this._fireRangeOf(s._fleetId ?? 'player')) continue;
      // 攻击范围：目标必须仍在指挥舰的攻击范围内才允许开火
      const rng = this._attackRangeOf(s._fleetId ?? 'player');
      if (rng != null) {
        const fl = this.fleets.find((f) => f.id === (s._fleetId ?? 'player'));
        const lead = fl ? this._leaderPose(fl, player) : null;
        if (lead && dist3(lead.pos, tp) > rng) continue;
      }
      if (st.attackMode !== ATTACK_MODE.ORBIT) {
        // 环绕铁律：船头始终沿航向（侧对目标），不要求机头对准，直接允许开火
        _f.set(0, 0, 1).applyQuaternion(s.quat);
        if (this._aimDirCamRel(s, st.target, camRender, player, _aimDirTmp)) {
          _v.set(_aimDirTmp[0], _aimDirTmp[1], _aimDirTmp[2]).normalize();
        } else {
          _v.set(tp[0] - s.pos[0], tp[1] - s.pos[1], tp[2] - s.pos[2]).normalize();
        }
        if (_v.dot(_f) < AIM_DOT) continue;               // 还没对准
      }
      ready.push({ s, st });
    }
    if (!ready.length) return;
    // T0: 按舰队分组，各舰队独立排序、独立闸门放行（每个编队 4.5 发/秒，混战叠加）
    const groups = new Map();
    for (const r of ready) {
      const fid = r.s._fleetId ?? 'player';
      let g = groups.get(fid);
      if (!g) { g = []; groups.set(fid, g); }
      g.push(r);
    }
    const now = this.time;
    for (const [fid, list] of groups) {
      list.sort((a, b) => (a.st.lastShotAt ?? 0) - (b.st.lastShotAt ?? 0));
      // 每目标受击节流：同目标已满额的舰让位给打其他目标的舰
      let pick = null;
      for (const r of list) {
        if (this._targetFireAllowed(r.st.target, now)) { pick = r; break; }
      }
      if (!pick) continue;
      // 错峰间隔按编队规模摊薄：4 艘以内沿用 0.22 s；舰越多间隔越短（40 艘 ≈ 0.022 s）。
      // 原先是整队共用 0.22 s 的硬闸门（全队锁死在 ~4.5 发/秒），大舰队里大多数舰永远轮不到开火。
      const fl = this.fleets.find((f) => f.id === fid);
      const nShips = fl?.ships?.length ?? 1;
      const gap = Math.max(0.02, GAP_S / Math.max(1, Math.ceil(nShips / 4)));
      if (!allowFire(fid, gap)) continue;
      // 与玩家一致：先充能（环上汇聚 1 s），充能结束才真正亮光束
      if (this._startCharge(pick.s, pick.st, camRender, player)) {
        pick.st.lastShotAt = this.time;
        this._noteTargetFire(pick.st.target, now);
      }
    }
  }

  _targetFireKey(t) {
    if (!t) return '';
    return t.kind === 'player' ? 'player' : (t.ship?.id ?? '?');
  }

  _targetFireAllowed(t, now) {
    const e = this._targetFireLog.get(this._targetFireKey(t));
    if (!e || now - e.windowStart >= 1) return true;
    return e.count < TARGET_FIRE_MAX_PER_S;
  }

  _noteTargetFire(t, now) {
    const k = this._targetFireKey(t);
    let e = this._targetFireLog.get(k);
    if (!e || now - e.windowStart >= 1) { e = { count: 0, windowStart: now }; this._targetFireLog.set(k, e); }
    e.count++;
  }

  // ---------------- 相位炮充能 / 汇聚（与玩家同一套：环上两球汇聚 → 发射）
  _ringOf(def) {
    const r = def?.phaser?.ring;
    if (!r) return null;
    const radii = Array.isArray(r.radius_m) ? r.radius_m : [r.radius_m, r.radius_m];
    const rot = (r.rotation_deg ?? [-90, 0, 0]).map((d) => d * Math.PI / 180);
    return {
      rx: Math.max(1, radii[0] ?? 1),
      ry: Math.max(1, radii[1] ?? radii[0] ?? 1),
      center: new Vector3().fromArray(r.center ?? [0, 0, 0]),
      quat: new Quaternion().setFromEuler(new Euler(rot[0], rot[1], rot[2])),
      color: r.color ?? def.phaser.color,
    };
  }

  _chargeFxOf(s) {
    let fx = this.chargeFx.get(s);
    if (fx) return fx;
    const len = s.def?.length_m ?? 300;
    const ph = s.def?.phaser ?? {};
    const balls = new PhaserBalls({
      diameter: Math.max(6, len * 0.03),
      color: ph.color ?? ph.ring?.color ?? DEFAULT_PHASER_COLOR,
    });
    balls.visible = false;
    this.scene.add(balls);
    fx = { balls };
    this.chargeFx.set(s, fx);
    return fx;
  }

  _disposeChargeFx(s) {
    const fx = this.chargeFx.get(s);
    if (!fx) return;
    this.scene.remove(fx.balls);
    this.chargeFx.delete(s);
  }

  /** 球在环上的场景坐标（相机相对） */
  _ballPos(s, g, angle, out) {
    return out.set(Math.cos(angle) * g.rx, Math.sin(angle) * g.ry, 0)
      .applyQuaternion(g.quat)
      .add(g.center)
      .applyQuaternion(s.group.quaternion)
      .add(s.group.position);
  }

  /** 开始充能。返回 true = 已进入充能（本次开火成立） */
  _startCharge(s, st, camRender, player) {
    const tp = this._targetPos(st.target, player);
    if (!tp) return false;
    const ph = s.def?.phaser ?? {};
    const emitters = ph.emitter_mode === 'points' && Array.isArray(ph.emitters) ? ph.emitters : [];
    const camDist = player?.pos ? dist3(s.pos, player.pos) : 0;
    const ring = emitters.length ? null : this._ringOf(s.def);
    const prepV = Number(s.def?.phaser?.prepare_s);
    const prep = Math.max(0.05, Math.min(10, Number.isFinite(prepV) ? prepV : 1));
    const charge = { t: 0, dur: prep, ring: null, tk: this._targetFireKey(st.target), soundStop: null };
    if (ring && camDist < 25000) {
      // 环上汇聚：两球从目标角两侧滑到目标角（与玩家相位阵列同款）
      const gq = s.group.quaternion;
      _v.copy(ring.center).applyQuaternion(gq).add(s.group.position);
      _q.copy(gq).multiply(ring.quat);
      const theta = targetAngleOnRing(_q, _v, new Vector3(
        (tp[0] - camRender.ax) - camRender.x,
        (tp[1] - camRender.ay) - camRender.y,
        (tp[2] - camRender.az) - camRender.z,
      ));
      const spread = Math.max(0.12,
        halfSpreadAngle((s.def?.length_m ?? 300) * 0.7, ringRadiusAt([ring.rx, ring.ry], theta)));
      charge.ring = { from0: theta + spread, from1: theta - spread, to: theta };
      charge.geom = ring;
      const fx = this._chargeFxOf(s);
      fx.balls.visible = true;
      this._ballPos(s, ring, charge.ring.from0, fx.balls.a.position);
      this._ballPos(s, ring, charge.ring.from1, fx.balls.b.position);
    }
    st.charge = charge;
    // 充能阶段就开声：按「准备时间 + 光束时长」硬截断，光束一结束音效立刻收掉（不再把 20 秒音轨播完）
    const snd = playWeapon(this.audio, 'phaser', {
      dist: camDist, volume: 0.22, set: this.audio?.combatSetFor?.(s.def) ?? null,
      cutAt: prep + phaserBeamDuration(s.def),
    });
    charge.soundStop = snd?.stop ?? null;
    return true;
  }

  /** 推进充能；结束时真正发射（音效已在充能开始时播过） */
  _updateCharge(s, st, dt, camRender, player) {
    const c = st.charge;
    if (!c) return;
    c.t += dt;
    const p = Math.min(1, c.t / c.dur);
    if (c.ring && c.geom) {
      const fx = this.chargeFx.get(s);
      if (fx) {
        const e = 1 - Math.pow(1 - p, 2.2);     // easeOut，和玩家汇聚节奏一致
        this._ballPos(s, c.geom, slideAngle(c.ring.from0, c.ring.to, e), fx.balls.a.position);
        this._ballPos(s, c.geom, slideAngle(c.ring.from1, c.ring.to, e), fx.balls.b.position);
      }
    }
    if (p < 1) return;
    st.charge = null;
    const fx = this.chargeFx.get(s);
    if (fx) fx.balls.visible = false;
    // 充能期间目标已被摧毁/换成别的舰：取消这次发射，对新目标重新走充能（不能直接发射过去）
    if (this._targetFireKey(st.target) !== c.tk) {
      c.soundStop?.();
      st.phaserCd = Math.max(st.phaserCd, 0.5);
      return;
    }
    c.soundStop = null;   // 已正常发射：声音继续播到光束结束，由 cutAt 截断
    this._tryFire(s, st, camRender, player, true);
  }

  /**
   * 把成员精确落到「指挥舰锚天体中心 + 指挥舰 rel + 槽位偏移」处。
   * 全程小量相加，s.pos 只回写粗值；s.center/s.relBody 恒精确，
   * 供碰撞 / npcCombat  targeting / engaged 渲染分支使用（远星系不量化）。
   */
  _placeAtLead(s, lead, off) {
    const lc = lead.center ?? lead.pos;
    // 原地复用数组（不再走 relIn/setRel 的 4 次数组分配）：大舰队每舰每 AI 步 0 分配
    let lx, ly, lz;
    if (lead.center && lead.relBody) {
      lx = lead.relBody[0]; ly = lead.relBody[1]; lz = lead.relBody[2];
    } else {
      lx = lead.pos[0] - lc[0]; ly = lead.pos[1] - lc[1]; lz = lead.pos[2] - lc[2];
    }
    if (!s.center || s.center === lc) s.center = [lc[0], lc[1], lc[2]];
    else { s.center[0] = lc[0]; s.center[1] = lc[1]; s.center[2] = lc[2]; }
    const rb = s.relBody || (s.relBody = [0, 0, 0]);
    rb[0] = lx + off.x; rb[1] = ly + off.y; rb[2] = lz + off.z;
    const ps = s.pos || (s.pos = [0, 0, 0]);
    ps[0] = s.center[0] + rb[0]; ps[1] = s.center[1] + rb[1]; ps[2] = s.center[2] + rb[2];
    if (lead.bodyKey) s.bodyKey = lead.bodyKey;
  }

  /**
   * 位置伺服（锚点局部坐标积分）+ 平滑加减速 + 编队参考姿态。
   * - 位置：始终朝槽位收敛（加速度/速度受限），落在网格上就是规整阵型。
   * - 姿态：lockQuat 非空时（编队跟随）全队锁定同一个编队姿态，
   *   船头统一朝编队前方、上方统一，不跟随各自速度、不压坡度；
   *   只有自由飞行/脱离追击才按航向自行调整。
   */
  _servo(s, st, dt, targetAbs, lead, maxSpeed, aimPos, fullAim = false, lockQuat = null, targetOff = null, opts = null) {
    // 指挥舰本帧位移：曲速时单帧可达数万公里，此时绝不能把"偏差"当成外部瞬移，
    // 否则成员会被钉在原地、永远追不上曲速中的指挥舰。
    const lx = lead.pos[0], ly = lead.pos[1], lz = lead.pos[2];
    const prevLead = st.prevLead;
    const leadStep = prevLead
      ? Math.hypot(lx - prevLead[0], ly - prevLead[1], lz - prevLead[2])
      : 0;
    if (prevLead) { prevLead[0] = lx; prevLead[1] = ly; prevLead[2] = lz; }
    else st.prevLead = [lx, ly, lz];

    // 目标偏移（相对指挥舰）。调用方能给高精度值就给（槽位 / 游荡点都是小量），
    // 只有拿不到时才退化成「绝对坐标相减」——那一步在远星系是不准的。
    const toX = targetOff ? targetOff.x : (targetAbs[0] - lx);
    const toY = targetOff ? targetOff.y : (targetAbs[1] - ly);
    const toZ = targetOff ? targetOff.z : (targetAbs[2] - lz);

    // f64 在 |lead| 处的台阶：Idran（6e20 m）约 131 km，远大于编队间距。
    // 所以所有"位置差"都必须在小量空间里算，绝对不能靠 s.pos（绝对值）反推偏移。
    const leadMag = Math.max(Math.abs(lx), Math.abs(ly), Math.abs(lz));
    const ulp = leadMag > 1e12 ? leadMag * 2.3e-16 : 0;

    if (!st.off) {
      // 绝对坐标差在远星系已被量化成百公里台阶，没有参考价值：直接落到目标偏移上。
      if (ulp > 1) st.off = new Vector3(toX, toY, toZ);
      else {
        st.off = new Vector3(
          s.pos[0] - lx,
          s.pos[1] - ly,
          s.pos[2] - lz,
        );
      }
    } else {
      // 外部把舰瞬移过（换船/虫洞/调试）：偏移与真实位置差太多就重新对齐，
      // 否则会为了"回到旧偏移"横穿几万公里。指挥舰自身在曲速跃迁时不算瞬移。
      const dx = s.pos[0] - lx - st.off.x;
      const dy = s.pos[1] - ly - st.off.y;
      const dz = s.pos[2] - lz - st.off.z;
      // 容差必须按 ULP 放大：否则远星系每帧的量化台阶都会被误判成「外部瞬移」，
      // 把整队偏移重置成 0 —— 表现就是穿虫洞后所有舰缩到指挥舰一点上。
      const tol = Math.max(3e4, ulp * 8);
      if (dx * dx + dy * dy + dz * dz > tol * tol && leadStep < 3e4) {
        if (ulp > 1) st.off.set(toX, toY, toZ);
        else st.off.set(s.pos[0] - lx, s.pos[1] - ly, s.pos[2] - lz);
        st.vel.set(0, 0, 0);   // 顺带清掉瞬移带来的旧速度，避免冲过头
        st.prevOk = false;     // 外部瞬移对齐：不做插值，避免跨屏拉丝
      }
    }
    // 环绕模式：期望速度由轨道速度场（切向 + 径向/法向纠偏）直接给出。
    // 不能走「朝目标点追」的比例项：追一个绕圈的动点会持续向内切、绕成更小的圈并冲进目标。
    if (opts?.orbitVel) {
      _v.copy(opts.orbitVel);
    } else {
      _v.set(toX - st.off.x, toY - st.off.y, toZ - st.off.z);
      const err = _v.length();
      // T5.4 掉队截击：偏差 > 3×正常编队间距时，目标点加上领航速度提前量（追上后自动回落）
      const normSpacing = Math.max(300, lead.def?.length_m ?? s.def?.length_m ?? 300) * 1.7;
      if (err > normSpacing * 3 && lead.vel) {
        const k = Math.min(2, err / Math.max(1, maxSpeed));
        _v.x += (lead.vel[0] ?? 0) * k;
        _v.y += (lead.vel[1] ?? 0) * k;
        _v.z += (lead.vel[2] ?? 0) * k;
      }
      const cap = Math.min(maxSpeed, Math.max(12, err * 1.4));
      if (err > 1e-6) _v.multiplyScalar(Math.min(1.4, cap / err));
      else _v.set(0, 0, 0);

      if (!lockQuat && st.jitter.lengthSq() > 1e-4) {
        _v.add(st.jitter);
        st.jitter.multiplyScalar(Math.max(0, 1 - dt * 1.5));
      }
    }

    // T3 同阵营软分离：邻近友舰产生排斥期望速度，叠加在伺服期望速度上（走既有 ACCEL/maxSpeed 钳制）
    if (opts?.orbit) {
      // 环绕：天体避让等附加期望速度（由 _orbit 传入）
      if (opts.extraVel && opts.extraVel.lengthSq() > 1e-6) _v.add(opts.extraVel);
    } else if (this.spatialGrid) {
      this._separationVel(s, _sep);
      if (_sep.lengthSq() > 1e-6) _v.add(_sep);
    }

    const spd = _v.length();
    if (spd > maxSpeed) _v.multiplyScalar(maxSpeed / spd);

    _v3.copy(_v).sub(st.vel);
    const maxDv = ACCEL * dt;
    if (_v3.length() > maxDv) _v3.setLength(maxDv);
    st.vel.add(_v3);
    // 硬上限：编队机动永不突破低速脉冲末档
    const vlen = st.vel.length();
    if (vlen > maxSpeed) st.vel.multiplyScalar(maxSpeed / vlen);

    st.off.addScaledVector(st.vel, dt);
    this._placeAtLead(s, lead, st.off);
    // 速度数组原地复用（大舰队每舰每步 3 个新数组 → 0 分配）
    const sv = s.vel || (s.vel = [0, 0, 0]);
    sv[0] = st.vel.x; sv[1] = st.vel.y; sv[2] = st.vel.z;
    const av = s.aiVel || (s.aiVel = [0, 0, 0]);
    av[0] = sv[0]; av[1] = sv[1]; av[2] = sv[2];
    // 真实世界速度 = 领航世界速度 + 槽位相对速度（s.pos 恒为 lead.pos + st.off）。
    // s.vel 只存了相对槽位速度（跟随高速指挥舰时约等于 0），鱼雷提前量/速度继承
    // 必须用真实世界速度，否则高速伴随时鱼雷会留在原地、全部打偏。
    const fv = s.fleetVel || (s.fleetVel = [0, 0, 0]);
    fv[0] = (lead.vel?.[0] ?? 0) + st.vel.x;
    fv[1] = (lead.vel?.[1] ?? 0) + st.vel.y;
    fv[2] = (lead.vel?.[2] ?? 0) + st.vel.z;

    // ---- 姿态 ----
    // 编队跟随且不开火瞄准：直接锁定编队参考姿态（与指挥舰一致的朝向与上方向）
    if (lockQuat && !aimPos) {
      // 朝向始终与编队参考姿态一致（零散度只打散位置，不改船头朝向）
      s.quat.rotateTowards(lockQuat, TURN_RATE * dt);
      return;
    }

    const upRef = lockQuat ? this._upOf(lockQuat) : lead.up;
    const fwdRef = _fwdRefTmp.set(0, 0, 1).applyQuaternion(lockQuat ?? lead.quat);

    // 环绕：铁律「头朝前飞」——机头始终沿航向（速度方向）做六自由度平滑转向，
    // 不追目标方向；横滚角由 opts.bank 给出（限速跟随，不会自转）
    if (opts?.orbit) {
      _f.copy(st.vel);
      if (_f.lengthSq() < 400) _f.copy(fwdRef);
      _f.normalize();
      s.quat.rotateTowards(attitude(_f, upRef, opts.bank ?? 0), TURN_RATE * dt);
      return;
    }

    // 固守 / 随队瞄准：船头指向目标，但上方向仍用编队上方向（不歪、不翻滚）
    if (aimPos) {
      if (opts?.aimDir) _v3.set(opts.aimDir[0], opts.aimDir[1], opts.aimDir[2]);
      else _v3.set(aimPos[0] - s.pos[0], aimPos[1] - s.pos[1], aimPos[2] - s.pos[2]);
      _v3.normalize();
      if (!fullAim) {
        // 随队瞄准：相对编队前向最多偏转约 25°
        const ang = Math.acos(clamp(fwdRef.dot(_v3), -1, 1));
        if (ang > 0.44) _v3.copy(fwdRef).lerp(_v3, 0.44 / ang).normalize();
      }
      s.quat.rotateTowards(attitude(_v3, upRef, 0), TURN_RATE * dt);
      return;
    }

    // 自由飞行 / 脱离追击：按航向调整，并允许压坡度
    _f.copy(st.vel);
    if (_f.lengthSq() < 400) _f.copy(fwdRef);
    _f.normalize();
    _v3.set(targetAbs[0] - s.pos[0], targetAbs[1] - s.pos[1], targetAbs[2] - s.pos[2]);
    let bank = 0;
    if (_v3.lengthSq() > 1) {
      _v3.normalize().cross(fwdRef);
      bank = clamp(_v3.dot(_u.set(upRef[0], upRef[1], upRef[2])) * 0.8, -BANK_MAX, BANK_MAX);
    }
    s.quat.rotateTowards(attitude(_f, upRef, bank), TURN_RATE * dt);
  }

  /**
   * T3 · 同阵营软分离：返回邻近同阵营舰只的排斥期望速度（m/s）。
   * 同一编队成员靠固定槽位排布，不做分离（否则会和阵型间距打架）；跨编队/散舰/玩家才推开。
   */
  _separationVel(s, out) {
    out.set(0, 0, 0);
    const grid = this.spatialGrid;
    if (!grid || !s?.pos || !s.def) return out;
    const ws = this.getWarpState?.();
    if (ws && (ws.active === true || ws.pending === true)) return out;
    const slen = s.def.length_m ?? 300;
    const role = s.def.role === 'enemy';
    // 查询半径 = 最大可能的 safe 距离 = 1.5×(本舰长度 + 网格内最大非空间站长度)
    const r = 1.5 * (slen + (grid.maxLen || slen));
    const cands = grid.query(s.pos[0], s.pos[1], s.pos[2], r, _sepCands);
    for (let i = 0; i < cands.length; i++) {
      const o = cands[i];
      if (!o || o === s || o.dead || !o.pos || !o.def) continue;
      if ((o.def.role === 'enemy') !== role) continue;
      if (!o.isPlayer) {
        if (o.playerFleet && s.playerFleet) continue;                        // 玩家编队内部靠槽位排布
        if (o._fleetId && s._fleetId && o._fleetId === s._fleetId) continue; // 同编队
      }
      const olen = o.def.length_m ?? 300;
      const safe = (slen + olen) * 1.5;
      // 窄相位用精确 rel 差：远星系绝对相减量化成台阶 → 分离力一顿一顿
      const dv = dPos(s, o);
      const dx = dv[0], dy = dv[1], dz = dv[2];
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 >= safe * safe || d2 < 1e-6) continue;
      const d = Math.sqrt(d2);
      // 侵入 < 0.6*safe 时排斥加倍：直接压过追击/伺服意图，避免穿模
      const w = ((safe - d) / safe) * SEP_GAIN * (d < safe * 0.6 ? 2.5 : 1);
      out.x += (dx / d) * w;
      out.y += (dy / d) * w;
      out.z += (dz / d) * w;
    }
    return out;
  }

  /**
   * 环绕模式天体避让：本舰距天体（星球/太阳等）表面太近时沿径向外推，期望速度写入 out。
   * 远星系（绝对坐标 ULP 过大）跳过，避免误判。
   */
  _orbitBodyAvoid(s, out) {
    out.set(0, 0, 0);
    const bodies = this.getBodies?.();
    if (!bodies || !bodies.length || !s?.pos || !s.def) return out;
    const myR = outerRadius(s.def);
    const sv = s.vel || s.aiVel;
    const vx = sv?.[0] || 0, vy = sv?.[1] || 0, vz = sv?.[2] || 0;
    for (let i = 0; i < bodies.length; i++) {
      const b = bodies[i];
      const c = b?.center;
      const R = b?.R ?? 0;
      if (!c || !(R > 0)) continue;
      const keep = R + 1200 + myR;
      // 未来 3 秒的外推位置（rel 小量空间）：若会擦进天体外层安全壳，就沿径向外推。
      // 远星系绝对坐标相减会量化，改用相对天体中心的高精度偏移。
      const sr = relIn(s, c);
      const px = sr[0] + vx * 3;
      const py = sr[1] + vy * 3;
      const pz = sr[2] + vz * 3;
      const d = Math.hypot(px, py, pz);
      if (d >= keep || d < 1e-3) continue;
      const w = Math.min(950, (keep - d) * 1.6 + 60);
      out.x += (px / d) * w;
      out.y += (py / d) * w;
      out.z += (pz / d) * w;
    }
    return out;
  }

  _freeFly(s, st, dt, lead, range, maxSpeed, aimPos, fullAim = false, aimDir = null) {
    st.wanderT -= dt;
    const cruise = Math.min(maxSpeed, this._cruiseSpeed());
    // 活动区（相对锚点的偏移）：限定范围时以指挥舰为中心，否则围绕 0（自己的活动区）
    const R = range > 0 ? range : 400e3;
    const off = st.off ?? new Vector3(
      s.pos[0] - lead.pos[0], s.pos[1] - lead.pos[1], s.pos[2] - lead.pos[2],
    );
    if (!st.wander || st.wanderT <= 0 || st.wander.distanceTo(off) < 8000) {
      const th = Math.random() * Math.PI * 2;
      const ph = Math.acos(2 * Math.random() - 1);
      const rr = R * (0.35 + 0.55 * Math.random());
      st.wander = new Vector3(
        rr * Math.sin(ph) * Math.cos(th),
        rr * Math.cos(ph) * 0.35,
        rr * Math.sin(ph) * Math.sin(th),
      );
      st.wanderT = 18 + Math.random() * 18;
    }
    // 超出活动范围就回到中心附近
    if (range > 0 && off.length() > range * 1.02) st.wander.set(0, 0, 0);
    const goal = [lead.pos[0] + st.wander.x, lead.pos[1] + st.wander.y, lead.pos[2] + st.wander.z];
    this._servo(s, st, dt, goal, lead, cruise, aimPos, fullAim, null, st.wander,
      aimDir ? { aimDir } : null);
  }

  /** 脱离追击：标准追击机动作战（分散接近 → 开火 → 脱离 → 再进攻） */
  _pursue(s, st, dt, player, lead, appOff = null, aimDir = null) {
    const tp = this._targetPos(st.target, player);
    if (!tp) return;
    st.pursueT = (st.pursueT ?? 0) + dt;
    const dist = dist3(s.pos, tp);
    let goal;
    let aim = null;
    if (st.phase === 'egress') {
      const k = 5000 / Math.max(1, dist);
      goal = [
        s.pos[0] + (s.pos[0] - tp[0]) * k,
        s.pos[1] + (s.pos[1] - tp[1]) * k,
        s.pos[2] + (s.pos[2] - tp[2]) * k,
      ];
      if (st.pursueT > 6 || dist > 15000) {
        st.phase = 'approach';
        st.pursueT = 0;
        this._setTarget(st, null);
        st.targetCd = 1.5;
      }
    } else {
      // 接近：各舰飞向「目标 + 自己的阵面偏移」，从不同方向包抄而不是全挤到目标点
      const ox = appOff ? appOff[0] : 0;
      const oy = appOff ? appOff[1] : 0;
      const oz = appOff ? appOff[2] : 0;
      goal = [tp[0] + ox, tp[1] + oy, tp[2] + oz];
      aim = tp;                     // 船头对准真实目标开火
      const dGoal = Math.hypot(s.pos[0] - goal[0], s.pos[1] - goal[1], s.pos[2] - goal[2]);
      if (dist <= PASS_DIST || dGoal <= 250) {
        st.phase = 'egress';
        st.pursueT = 0;
      }
    }
    this._servo(s, st, dt, goal, lead, this._maxSpeed(), aim, true, null, null,
      aim === tp && aimDir ? { aimDir } : null);
  }

  /**
   * 环绕攻击（ORBIT）：围绕目标做「俯仰 + 横滚 + 偏航」平滑绕飞并持续开火。
   *
   * 算法（小量空间，远星系也不抖）：
   *   1. 轨道用「目标中心 + 轨道基向量」表示：
   *        - 轨道面法向 n（由舰初始方位与目标-舰连线确定，绕目标缓慢进动 → 俯仰变化）
   *        - 半径 R（各舰按槽位相位错开，形成多舰不同半径/相位交织的螺旋带）
   *        - 相位角 θ（持续前进，ω 随半径增大而减小，保证线速度在 RCS 上限内）
   *   2. 目标点 = C + R(cos θ·u + sin θ·v)，其中 u,v 是轨道面内正交基；
   *      u,v 每个周期随 n 进动，于是轨道是「倾斜 + 进动 + 起伏」的三维螺旋，
   *      视觉上就是俯仰、横滚、偏航综合的绕飞。
   *   3. 高度起伏：沿 n 加 A·sin(2θ + φ) 的分量 → 轨道不是平面圆，而是波浪。
   *   4. 姿态：船头指向目标（可带提前量），横滚（bank）随轨道角速度与径向误差
   *      平滑给出 → 俯仰横滚连续变化。
   *   5. 位置积分：目标点每帧重算后，仍由 _servo 做加速度/速度受限的平滑伺服，
   *      不瞬移、不抖。半径按「槽位序」错开，避免全队挤在同一条轨道。
   */
  /** 环绕攻击半径上限：取编队攻击范围（0 → null 表示不限），大目标自动外扩但不超过开火距离 */
  _orbitMaxR(fleetId, targetRad = 0) {
    const r = this._attackRangeOf(fleetId);
    let maxR = r == null ? ORBIT_RADIUS_MAX : Math.max(ORBIT_RADIUS_MIN + 200, Math.min(ORBIT_RADIUS_MAX, r * 0.6));
    // 目标外廓很大（如博格方块 ~3 km）时，环半径必须扩到目标外面去，不能穿进目标内部
    if (targetRad > 0) maxR = Math.max(maxR, targetRad * 2.4);
    // 但环的远端仍应留在武器射程内（保证绕行全程能开火）。
    // 开火判定是「本舰到目标中心的 3D 距离 ≤ FIRE_RANGE」：不再按 targetRad 扣面内半径
    // （那样博格方块这种大目标只剩一条窄环，十几艘舰根本排不开），只预留高度偏移余量。
    const fire3 = this._fireRangeOf(fleetId) * 0.94;
    const hCut = ORBIT_BAND * 1.2;
    const fireMax = Math.sqrt(Math.max(1, fire3 * fire3 - hCut * hCut));
    return Math.max(ORBIT_RADIUS_MIN + 100, Math.min(maxR, fireMax));
  }

  /**
   * 环绕攻击（ORBIT）：每艘舰按自己的 id 哈希落到一条固定车道（半径 / 高度 / 方向 / 倾角 /
   * 环速系数各不相同），沿倾斜且缓慢进动的轨道面平滑绕目标飞行，边绕边瞄准开火；
   * 同一目标上的多舰初始化时错开（半径、高度），全程避让他舰/天体，并做周期机动与受击规避。
   */
  _orbit(s, st, dt, fleet, slotIdx, lead, player) {
    const tp = this._targetPos(st.target, player);
    if (!tp) return;
    const tk = this._targetFireKey(st.target);
    const tDef = st.target.kind === 'player' ? player?.def : st.target.ship?.def;
    const tOuter = outerRadius(tDef);
    const myOuter = outerRadius(s.def);
    // 最小环绕半径：目标外廓 + 本舰外廓 + 安全余量（绝不穿进目标）
    const minR = Math.max(ORBIT_RADIUS_MIN, tOuter * 1.05 + myOuter + ORBIT_MARGIN);
    const maxR = Math.max(minR + 300, this._orbitMaxR(fleet.id, tOuter));

    let o = st.orbit;
    if (!o || o.tk !== tk || Math.abs((o.tOuter ?? 0) - tOuter) > 1) {
      // ---- 生成（或换目标/目标尺寸变化后重建）专属车道 ----
      const H = (salt) => hash01(s.id, salt);
      const band = ORBIT_BAND * (0.35 + 0.55 * H(3));
      const ringWave = Math.min(ORBIT_RING_WAVE, Math.max(60, (maxR - minR) * 0.06));
      const laneMin = minR + ringWave;
      const laneMax = Math.max(laneMin + 1, maxR - ringWave);
      let R0 = laneMin + (laneMax - laneMin) * (0.12 + 0.76 * H(1));
      let h0 = (H(2) * 2 - 1) * band * 0.85;
      // 同一目标上已占用的车道（不分敌我）：在候选里挑「离最近占用者最远」的一条，不重叠
      const taken = [];
      for (const ost of this.states.values()) {
        const oo = ost?.orbit;
        if (oo && oo !== o && oo.tk === tk) taken.push(oo);
      }
      if (taken.length) {
        // 候选网格：径向细采样 × 5 个高度层，取「离最近占用车道最远」的一格。
        // 旧实现只有 3 高度 × 9 径向（步长 ~1 km），博格目标环带窄时只排得开两三艘；
        // 现在径向按 ~myOuter*0.8 连续采样、高度铺满 ±0.9·ORBIT_BAND，十几二十艘也能摊开。
        const hLim = ORBIT_BAND * 0.9;
        const rStep = Math.max(140, Math.min(320, myOuter * 0.8));
        const spanR = Math.max(1, laneMax - laneMin);
        const nR = Math.max(1, Math.round(spanR / rStep));
        const hLv = [-hLim, -hLim * 0.5, 0, hLim * 0.5, hLim];
        let bestR = clamp(R0, laneMin, laneMax), bestH = clamp(h0, -hLim, hLim), bestScore = -Infinity;
        for (let hi = 0; hi < hLv.length; hi++) {
          const hc = hLv[hi];
          for (let ri = 0; ri <= nR; ri++) {
            const rc = laneMin + (spanR * ri) / nR;
            let worst = Infinity;
            for (let i = 0; i < taken.length; i++) {
              const t = taken[i];
              const need = t.outer + myOuter + ORBIT_MARGIN + 140 + (t.band + band) * 0.28;
              const clr = Math.hypot(rc - t.R, hc - t.h0) - need;
              if (clr < worst) worst = clr;
              if (worst <= bestScore) break;
            }
            if (worst <= bestScore) continue;
            // 轻微偏好自己的哈希初值位置，保留车道的随机分布感
            const score = worst - (40 * Math.abs(rc - R0)) / spanR;
            if (score > bestScore) { bestScore = score; bestR = rc; bestH = hc; }
          }
        }
        R0 = bestR;
        h0 = bestH;
      }
      const tilt = (H(5) * 2 - 1) * 0.5;
      // 进动必须非常慢：轨道面转动时环上的点要跟着上下移动（R·|dn/dt|），过快会追不上而漂出平面
      const prec = (H(6) < 0.5 ? -1 : 1) * (0.004 + 0.008 * H(6));
      const bankPh = H(11) * Math.PI * 2;
      const dir = H(4) < 0.72 ? 1 : -1;          // 大多同向，少数逆向，增加层次
      // 起始相位 = 本舰当前相对目标在轨道面内的方位角：从当前位置顺着切进车道，不横穿目标
      const oTmp = { tilt, prec, bankPh, t: 0 };
      orbNormal(oTmp, _v2);
      orbBasis(_v2, _v3, _f);
      const dx = s.pos[0] - tp[0], dy = s.pos[1] - tp[1], dz = s.pos[2] - tp[2];
      const a = dx * _v3.x + dy * _v3.y + dz * _v3.z;
      const b = dx * _f.x + dy * _f.y + dz * _f.z;
      const phase0 = Math.hypot(a, b) > R0 * 0.08 ? Math.atan2(b, a) : H(12) * Math.PI * 2;
      // 每舰固定一个自己的方位角槽位（哈希派生），并与其他同目标舰的槽位错开：
      // 同目标多舰从一开始就分散在圆周各处，不挤在同一个方位上
      let azOff = H(13) * Math.PI * 2;
      if (taken.length) {
        const base = azOff;
        let bestAz = base, bestAzScore = -Infinity;
        for (let k = 0; k < 16; k++) {
          const cand = base + (k / 16) * Math.PI * 2;
          let worstAz = Infinity;
          for (let i = 0; i < taken.length; i++) {
            const t = taken[i];
            let d = (t.phase + t.azOff) - (phase0 + cand);
            d = Math.atan2(Math.sin(d), Math.cos(d));
            const absD = Math.abs(d);
            if (absD < worstAz) worstAz = absD;
          }
          if (worstAz > bestAzScore) { bestAzScore = worstAz; bestAz = cand; }
        }
        azOff = bestAz;
      }
      o = st.orbit = {
        tk, tOuter, outer: myOuter,
        R: R0, h0, band, ringWave,
        ringPh: H(8) * Math.PI * 2,
        bandPh: H(7) * Math.PI * 2,
        dir,
        speedK: 0.85 + 0.3 * H(9),
        azOff,
        phase: phase0,
        omega: 0,
        t: 0,
        tilt, prec, bankPh,
        n: new Vector3(),
        q: new Quaternion(),
        minR, maxR,
        jink: null,
        jinkNext: ORBIT_JINK_GAP_MIN + (ORBIT_JINK_GAP_MAX - ORBIT_JINK_GAP_MIN) * H(10),
        jinkSeq: 0,
        hitEv: null,
        hitCd: 0,
        hitSeq: 0,
      };
    }

    o.minR = minR;
    o.maxR = maxR;
    o.tOuter = tOuter;
    o.outer = myOuter;
    // 夹回当前半径带（目标尺寸/射程变化后自动收拢）
    const loR = minR + o.ringWave;
    const hiR = Math.max(loR, maxR - o.ringWave);
    if (o.R < loR) o.R = loR;
    else if (o.R > hiR) o.R = hiR;
    o.t += dt;

    // 环速平滑：线速度受巡航档限制，角速度有角加速度上限（切入不甩尾、换向不骤停）
    const vOrb = Math.min(this._cruiseSpeed(), this._maxSpeed()) * 0.72 * o.speedK;
    const omegaTarget = clamp(vOrb / Math.max(200, o.R), 0.05, ORBIT_SWEEP) * o.dir;
    const dOm = ORBIT_OMEGA_ACCEL * dt;
    if (o.omega < omegaTarget) o.omega = Math.min(omegaTarget, o.omega + dOm);
    else if (o.omega > omegaTarget) o.omega = Math.max(omegaTarget, o.omega - dOm);
    o.phase += o.omega * dt;

    // 轨道面法向（缓慢进动）+ 面内正交基
    const n = o.n;
    orbNormal(o, n);
    orbBasis(n, _v2, _v3);

    // ---- 周期规避机动（自己会「激动」）：按舰 id 哈希派生，4 种机动，sin² 包络平滑起停 ----
    const nowS = performance.now() * 0.001;
    o.jinkNext -= dt;
    if (!o.jink && o.jinkNext <= 0) {
      const seq = o.jinkSeq++;
      const kind = Math.floor(hash01(s.id, 600 + seq) * 4) % 4;
      const sgn = hash01(s.id, 700 + seq) < 0.5 ? -1 : 1;
      const amp = 420 + 520 * hash01(s.id, 800 + seq);
      const dur = 1.5 + 1.1 * hash01(s.id, 900 + seq);
      o.jink = { el: 0, dur, kind, sgn, amp };
      o.jinkNext = ORBIT_JINK_GAP_MIN + (ORBIT_JINK_GAP_MAX - ORBIT_JINK_GAP_MIN) * hash01(s.id, 1000 + seq);
    }

    // ---- 受击规避：被命中后短时间内往受击反侧闪一下（带冷却防抖） ----
    o.hitCd -= dt;
    if (s._lastHitAt !== undefined) {
      const hitAge = nowS - s._lastHitAt;
      if (!o.hitEv && hitAge >= 0 && hitAge < ORBIT_HIT_WINDOW && o.hitCd <= 0) {
        const seq = o.hitSeq++;
        let hx = 0, hy = 0, hz = 0, has = false;
        const hl = s._lastHitLocal;
        if (Array.isArray(hl) && s.quat) {
          _v.set(hl[0], hl[1], hl[2]).applyQuaternion(s.quat);
          hx = _v.x; hy = _v.y; hz = _v.z;
          has = true;
        }
        // 沿轨道法向往受击反侧躲
        const dotN = hx * n.x + hy * n.y + hz * n.z;
        const hs = has && Math.abs(dotN) > 0.05
          ? (-dotN >= 0 ? 1 : -1)
          : (hash01(s.id, 1500 + seq) < 0.5 ? -1 : 1);
        // 相位方向：沿/逆当前切向让开
        const cp = Math.cos(o.phase), sp = Math.sin(o.phase);
        const tx = (-sp * _v2.x + cp * _v3.x) * o.dir;
        const ty = (-sp * _v2.y + cp * _v3.y) * o.dir;
        const tz = (-sp * _v2.z + cp * _v3.z) * o.dir;
        const dotT = hx * tx + hy * ty + hz * tz;
        const ls = has && Math.abs(dotT) > 0.05
          ? (dotT >= 0 ? 1 : -1)
          : (hash01(s.id, 1600 + seq) < 0.5 ? -1 : 1);
        o.hitEv = {
          t: 0,
          dur: 1.0 + 0.5 * hash01(s.id, 1700 + seq),
          hs, ls,
          amp: 380 + 420 * hash01(s.id, 1800 + seq),
        };
        o.hitCd = ORBIT_HIT_EVADE_CD;
      }
    }

    let evR = 0, evH = 0, evPh = 0, evBank = 0;
    if (o.jink) {
      const j = o.jink;
      j.el += dt;
      const u = clamp(j.el / j.dur, 0, 1);
      const env = Math.sin(Math.PI * u);
      const env2 = env * env;
      if (j.kind === 0) {            // 上下摇摆 + 小幅外撑
        evH += j.sgn * j.amp * env2;
        evR += j.amp * 0.18 * env2;
        evBank += -j.sgn * 0.42 * env2;
      } else if (j.kind === 1) {     // 急升 / 急降
        evH += j.sgn * j.amp * 1.35 * env2;
        evPh += j.sgn * 0.14 * env2;
      } else if (j.kind === 2) {     // 切向加速甩尾 + 外拉
        evR += j.amp * 0.55 * env2;
        evPh += j.sgn * 0.22 * env2;
        evBank += j.sgn * 0.55 * env2;
      } else {                       // 桶滚式组合
        evH += j.sgn * j.amp * 0.75 * env2;
        evR += j.amp * 0.30 * env2;
        evPh += -j.sgn * 0.18 * env2;
        evBank += j.sgn * 0.70 * env2;
      }
      if (u >= 1) o.jink = null;
    }
    if (o.hitEv) {
      const ev = o.hitEv;
      ev.t += dt;
      const u = clamp(ev.t / ev.dur, 0, 1);
      const env = Math.sin(Math.PI * u);
      const env2 = env * env;
      evH += ev.hs * ev.amp * env2;
      evPh += ev.ls * 0.26 * env2;
      evR += ev.amp * 0.42 * env2;
      evBank += ev.ls * 0.40 * env2;
      if (u >= 1) o.hitEv = null;
    }

    // 当前相对目标在轨道系内的坐标：方位角 az、面内半径 rho、法向高度 rh
    const dx = s.pos[0] - tp[0], dy = s.pos[1] - tp[1], dz = s.pos[2] - tp[2];
    const rx = dx * _v2.x + dy * _v2.y + dz * _v2.z;
    const ry = dx * _v3.x + dy * _v3.y + dz * _v3.z;
    const rh = dx * n.x + dy * n.y + dz * n.z;
    const rho = Math.max(1, Math.hypot(rx, ry));
    const az = Math.atan2(ry, rx);
    const ca = rx / rho, sa = ry / rho;
    // 环带目标：半径缓慢呼吸 + 法向高度波浪 + 机动偏移
    const ph = o.phase + evPh;
    const Rr = o.R + o.ringWave * Math.sin(ph * 0.7 + o.ringPh) + evR;
    const hh = o.h0 + o.band * Math.sin(ph * 1.5 + o.bandPh) + evH;

    // 方位槽位纠偏：目标方位 = 相位 + 本舰槽位偏移；误差大时加速绕过去，到位后只按环速转
    let dAz = (o.phase + o.azOff) - az;
    dAz = Math.atan2(Math.sin(dAz), Math.cos(dAz));
    const vLimT = Math.min(this._maxSpeed() * 0.85, Math.max(vOrb * 2.4, 300));
    // 面内切向单位向量 et（逆时针，az 增大方向）
    const etx = -sa * _v2.x + ca * _v3.x, ety = -sa * _v2.y + ca * _v3.y, etz = -sa * _v2.z + ca * _v3.z;
    const vT = clamp((o.omega + dAz * 1.0) * rho, -vLimT, vLimT);
    // 轨道速度场：切向（环速 + 方位纠偏） + 径向纠偏（向 Rr 平滑收敛，越界强推） + 法向纠偏（向 hh 收敛）
    const vLimR = Math.min(this._maxSpeed() * 0.7, vOrb * 1.35);
    let vR = clamp((Rr - rho) * 1.1, -vLimR, vLimR);
    if (rho < minR) {
      // 安全下限：任何时候都不允许切入「目标外廓 + 本舰外廓 + 安全余量」之内
      vR = Math.max(vR, (minR - rho) * 2.4 + 80);
    }
    const vLimH = Math.min(340, vOrb * 0.8);
    const vH = clamp((hh - rh) * 1.25, -vLimH, vLimH);
    // er = 面内径向单位向量；et = 面内切向单位向量（逆时针）
    _orbVel.set(
      vR * (ca * _v2.x + sa * _v3.x) + vT * etx + vH * n.x,
      vR * (ca * _v2.y + sa * _v3.y) + vT * ety + vH * n.y,
      vR * (ca * _v2.z + sa * _v3.z) + vT * etz + vH * n.z,
    );

    // 天体避让（叠加在轨道速度场上）
    this._orbitBodyAvoid(s, _orbExtra);

    // 参考点（仅用于 _servo 内部的偏移对齐/瞬移判定）
    const cph = Math.cos(ph), sph = Math.sin(ph);
    _orbGoalArr[0] = tp[0] + cph * Rr * _v2.x + sph * Rr * _v3.x + hh * n.x;
    _orbGoalArr[1] = tp[1] + cph * Rr * _v2.y + sph * Rr * _v3.y + hh * n.y;
    _orbGoalArr[2] = tp[2] + cph * Rr * _v2.z + sph * Rr * _v3.z + hh * n.z;

    // 坡度（bank）：相位耦合 + 机动坡度，作为目标横滚角交给 _servo 限速跟随（不会自转）
    const bank = clamp(
      Math.sin(o.phase + o.bandPh) * 0.55 + Math.cos(o.phase * 0.7 + o.bandPh) * 0.25 + evBank,
      -BANK_MAX, BANK_MAX,
    );

    // 位置/姿态伺服：铁律「头朝前飞」——机头始终沿航向（st.vel），不指向目标；
    // 天体避让叠加；opts.orbit 内部按航向平滑转向并压坡度
    this._servo(s, st, dt, _orbGoalArr, lead, this._maxSpeed(), null, false, null, null,
      { orbit: true, extraVel: _orbExtra, orbitVel: _orbVel, bank });
  }

  // ---------------- 目标选择 / 防卡死
  _validTarget(t, attacker = null) {
    if (!t) return false;
    if (t.kind === 'player') {
      // 玩家被摧毁后 alive=false：必须立刻放弃，否则会一直对着残骸开火
      const p = this.getPlayer();
      // stealth = 玩家隐形中：敌舰 AI 看不到，目标立即失效
      return !!p?.pos && p.alive !== false && !p.stealth;
    }
    const sh = t.ship;
    if (!sh || sh.dead || !this._shipSet.has(sh)) return false;
    // T2 层3（开火前拦截）：目标必须与开火者在敌对阵营，除非显式开启测试开关
    if (attacker && !this.allowFriendlyFire) {
      const aEnemy = attacker.def?.role === 'enemy';
      const tEnemy = sh.def?.role === 'enemy';
      if (aEnemy === tEnemy) return false;
    }
    return true;
  }

  _targetPos(t, player) {
    if (!t) return null;
    if (t.kind === 'player') return player?.pos ?? null;
    return t.ship?.pos ?? null;
  }

  /**
   * 相位炮瞄点：目标护盾椭球面上离「光束起点」最近的那一点（相机相对坐标）。
   * 与鱼雷瞄点同一套（closestPointOnEllipsoid），只是起点换成相位炮发射口。
   * 用高精度相对位置构造护盾中心，远星系不会抖。
   */
  /** 目标护盾椭球（相机相对坐标）：{ center, q, r }；无护盾/姿态时返回 null */
  /** 目标护盾是否仍存在（缺省无回调时返回 false，保持旧行为） */
  _shieldAliveOf(target) {
    return this.shieldAlive ? !!this.shieldAlive(target) : false;
  }

  /** 目标相机相对位姿 + 模型根组（舰体表面预采样点挂在根组 userData 上） */
  _targetPoseCamRel(target, cam, player) {
    const isPlayer = target.kind === 'player';
    const def = isPlayer ? player?.def : target.ship?.def;
    const quat = isPlayer ? player?.quat : target.ship?.quat;
    const root = isPlayer ? (player?.group ?? null) : (target.ship?.group ?? null);
    if (!def || !quat) return null;
    let base = null;
    let camRel = null;   // 已是「相对相机」的小量时直接用，不再 − cam.x
    if (isPlayer) {
      const r = this.getPlayerRel?.();
      base = r ? [r[0], r[1], r[2]] : null;
    } else {
      base = target.ship?.renderRel ?? null;
      if (!base) camRel = target.ship?.renderCamRel ?? null;
    }
    if (!base && !camRel) {
      const pos = isPlayer ? player?.pos : target.ship?.pos;
      if (!pos) return null;
      base = [pos[0] - cam.ax, pos[1] - cam.ay, pos[2] - cam.az];
    }
    const origin = camRel
      ? new Vector3(camRel[0], camRel[1], camRel[2])
      : new Vector3(base[0] - cam.x, base[1] - cam.y, base[2] - cam.z);
    return { origin, q: quat, def, root };
  }

  _targetShieldEllipsoidCamRel(target, cam, player) {
    const pose = this._targetPoseCamRel(target, cam, player);
    if (!pose) return null;
    const sc = new Vector3(...(pose.def.shield?.center ?? [0, 0, 0])).applyQuaternion(pose.q);
    const center = pose.origin.clone().add(sc);
    const radii = pose.def.shield?.radius ?? [1, 1, 1];
    return { center, q: pose.q, r: radii };
  }

  /** 本舰当前相机相对位置（编队舰优先高精度 renderRel / renderCamRel） */
  _shipCamRelFleet(s, cam) {
    if (s.renderRel) {
      return new Vector3(s.renderRel[0] - cam.x, s.renderRel[1] - cam.y, s.renderRel[2] - cam.z);
    }
    if (s.renderCamRel) return new Vector3(s.renderCamRel[0], s.renderCamRel[1], s.renderCamRel[2]);
    return new Vector3(
      (s.pos[0] - cam.ax) - cam.x,
      (s.pos[1] - cam.ay) - cam.y,
      (s.pos[2] - cam.az) - cam.z,
    );
  }

  /**
   * 本舰 → 目标的相机相对方向（写入 out，返回是否有效）。
   * 两边都取「相机相对小量」（编队舰 renderRel / 玩家 env.rel），
   * 避免远星系 1e17 坐标 ULP 台阶导致瞄准方向一跳一跳、转向一卡一卡。
   */
  _aimDirCamRel(s, target, cam, player, out) {
    if (!s || !target || !cam) return false;
    let tx, ty, tz;
    if (target.kind === 'player') {
      const r = this.getPlayerRel?.();
      if (r) {
        tx = r[0] - cam.x; ty = r[1] - cam.y; tz = r[2] - cam.z;
      } else {
        const p = player?.pos;
        if (!p) return false;
        tx = (p[0] - cam.ax) - cam.x; ty = (p[1] - cam.ay) - cam.y; tz = (p[2] - cam.az) - cam.z;
      }
    } else {
      const sh = target.ship;
      if (!sh?.pos) return false;
      if (sh.renderRel) {
        tx = sh.renderRel[0] - cam.x; ty = sh.renderRel[1] - cam.y; tz = sh.renderRel[2] - cam.z;
      } else if (sh.renderCamRel) {
        tx = sh.renderCamRel[0]; ty = sh.renderCamRel[1]; tz = sh.renderCamRel[2];
      } else {
        tx = (sh.pos[0] - cam.ax) - cam.x; ty = (sh.pos[1] - cam.ay) - cam.y; tz = (sh.pos[2] - cam.az) - cam.z;
      }
    }
    let sx, sy, sz;
    if (s.renderRel) {
      sx = s.renderRel[0] - cam.x; sy = s.renderRel[1] - cam.y; sz = s.renderRel[2] - cam.z;
    } else if (s.renderCamRel) {
      sx = s.renderCamRel[0]; sy = s.renderCamRel[1]; sz = s.renderCamRel[2];
    } else {
      sx = (s.pos[0] - cam.ax) - cam.x; sy = (s.pos[1] - cam.ay) - cam.y; sz = (s.pos[2] - cam.az) - cam.z;
    }
    out[0] = tx - sx; out[1] = ty - sy; out[2] = tz - sz;
    return (out[0] * out[0] + out[1] * out[1] + out[2] * out[2]) > 1e-8;
  }

  _shipShieldCamRel(s, shooterPos) {
    const sh = s?.def?.shield;
    if (!sh || !shooterPos) return null;
    const center = new Vector3(...(sh.center ?? [0, 0, 0]))
      .applyQuaternion(s.quat).add(shooterPos);
    return { center, q: s.quat, r: sh.radius ?? [1, 1, 1] };
  }

  /** 目标护盾掉了或双方护盾椭球范围相交 → 改打舰体表面预采样点 */
  _shouldHullAimFleet(s, shooterPos, target, cam, player) {
    if (!this._shieldAliveOf(target)) return true;
    const a = this._shipShieldCamRel(s, shooterPos);
    const b = this._targetShieldEllipsoidCamRel(target, cam, player);
    return !!(a && b && shieldsOverlap(a, b));
  }

  /** 按模式取瞄点：hullAim = 离 from 最近的舰体预采样点；否则护盾椭球最近点 */
  _targetAimPointCamRel(hullAim, from, target, cam, player) {
    const pose = this._targetPoseCamRel(target, cam, player);
    if (hullAim && pose?.root) {
      return nearestHullSurfacePoint(pose.root, from, pose.origin, pose.q, new Vector3());
    }
    const e = this._targetShieldEllipsoidCamRel(target, cam, player);
    return e ? closestPointOnEllipsoid(from, e.center, e.q, e.r, new Vector3()) : null;
  }

  _shieldAimCamRel(fromCam, target, cam, player) {
    const e = this._targetShieldEllipsoidCamRel(target, cam, player);
    if (!e) return null;
    return closestPointOnEllipsoid(fromCam, e.center, e.q, e.r, new Vector3());
  }

  _pickTarget(s, rangeR = null, lead = null, ignoreQuota = false) {
    const enemySide = s.def?.role === 'enemy';
    const ref = lead?.pos ?? s.pos;
    // 索敌/环绕范围跟随攻击范围滑块：滑块拉大时按滑块距离索敌
    const detectR = rangeR != null ? Math.max(DETECT_RANGE, rangeR) : DETECT_RANGE;
    const myCls = this._shipClassOf(s.def);
    let best = null;
    let bestScore = Infinity;
    if (enemySide) {
      const p = this.getPlayer();
      if (p?.pos && p.alive !== false && !p.stealth) {
        const d = dist3(s.pos, p.pos);
        // 玩家目标不限配额（独占一个目标，没有别的可挑时会全员对其施压）
        if (d <= detectR && (rangeR == null || dist3(ref, p.pos) <= rangeR)) {
          best = { kind: 'player' };
          bestScore = d;
        }
      }
    }
    for (const o of this.aiShips) {
      if (o === s || o.dead || o.def?.kind === 'station') continue;
      const isEnemy = o.def?.role === 'enemy';
      if (isEnemy === enemySide) continue;
      const d = dist3(s.pos, o.pos);
      if (d > detectR) continue;
      if (rangeR != null && dist3(ref, o.pos) > rangeR) continue;
      // T4: 配额满的候选直接跳过（索敌阶段过滤）；舰级匹配加分（同 1.0 / 跨 1.4）
      // 环绕模式（ignoreQuota）不设上限：全队都该围上去打，不能在后面干等
      if (!ignoreQuota && (this.targetQuota.get(o.id) ?? 0) >= this.quotaLimitOf(o)) continue;
      const score = d * (this._shipClassOf(o.def) === myCls ? 1.0 : 1.4);
      if (score < bestScore) { best = { kind: 'ship', ship: o }; bestScore = score; }
    }
    return best;
  }

  /**
   * 编队攻击范围（以指挥舰为圆心）：0 = 无限制。
   * 返回 null 表示不限；否则为半径（米）。
   */
  _attackRangeOf(fleetId) {
    if (fleetId !== 'player') return null;
    const r = this.playerFleet.attackRange_m ?? 0;
    return r > 0 ? r : null;
  }

  /**
   * 编队开火距离（本舰到目标的 3D 距离上限）：取该编队 fleet 配置里的 fireRange_m
   * （ship.json / index.json 的 fleet.fire_range_km，km→m）；0/缺省 → 全局默认 FIRE_RANGE（9 km）。
   */
  _fireRangeOf(fleetId) {
    const fl = this.fleets?.find?.((f) => f.id === fleetId);
    const r = Number(fl?.cfg?.fireRange_m) || 0;
    return r > 0 ? r : FIRE_RANGE;
  }

  /** 攻击范围内自动攻击、出范围不攻击：以指挥舰位置算距离（范围内的敌舰才会被选中/开火） */
  _inAttackRange(s, st, fleetId, lead, tp) {
    if (!tp) return false;
    const r = this._attackRangeOf(fleetId);
    if (r == null) return true;
    const ref = lead?.pos ?? s.pos;
    return dist3(ref, tp) <= r;
  }

  /** T4 · 目标配额上限（按目标舰级）：主力舰 5、中型 3、其余 2 */
  quotaLimitOf(ship) {
    const len = ship?.def?.length_m ?? 0;
    return len >= 500 ? 5 : (len >= 250 ? 3 : 2);
  }

  /** 舰级档（与配额同口径）：≥500 大 / ≥250 中 / 其余小 */
  _shipClassOf(def) {
    const len = def?.length_m ?? 0;
    return len >= 500 ? 2 : (len >= 250 ? 1 : 0);
  }

  /** 统一的 st.target 写入口：同步维护 targetQuota 计数（T4） */
  _setTarget(st, next) {
    const old = st.target;
    const oldId = old?.kind === 'ship' ? old.ship?.id : null;
    const newId = next?.kind === 'ship' ? next.ship?.id : null;
    if (oldId !== newId) {
      if (oldId != null) {
        const c = (this.targetQuota.get(oldId) ?? 1) - 1;
        if (c > 0) this.targetQuota.set(oldId, c); else this.targetQuota.delete(oldId);
      }
      if (newId != null) this.targetQuota.set(newId, (this.targetQuota.get(newId) ?? 0) + 1);
    }
    // 换目标 / 清目标：环绕车道状态作废（按目标 key 比较，同目标重复写入不重置）
    const oldKey = old ? this._targetFireKey(old) : '';
    const newKey = next ? this._targetFireKey(next) : '';
    if (oldKey !== newKey && st.orbit) st.orbit = null;
    // 换目标时取消正在进行的充能：重新瞄准新目标要重新走一遍充能，不能沿用旧目标的充能方向
    if (oldKey !== newKey && st.charge) {
      st.charge.soundStop?.();
      st.charge = null;
      const fx = st.owner ? this.chargeFx?.get(st.owner) : null;
      if (fx) fx.balls.visible = false;
    }
    st.target = next;
  }

  _updateTarget(s, st, dt, attack, fleetId = null, lead = null) {
    if (attack === ATTACK_MODE.HOLD) { this._setTarget(st, null); st.stallT = 0; return; }
    const p = this.getPlayer();
    const rangeR = this._attackRangeOf(fleetId);
    // 集火：全队锁定「玩家当前锁定的那艘敌舰」（T2 层2：只认敌舰，锁友舰视为无目标）
    // T4: 集火允许超配额（玩家显式指令），受 T0 每目标受击节流保护
    // 开启「强制友军交火（测试）」后：玩家编队在任意攻击模式下，锁定的友舰都成为全队优先目标
    if (attack === ATTACK_MODE.FOCUS || this.allowFriendlyFire) {
      const lock = this.getPlayerLock?.();
      const lockOk = lock && !lock.dead && this._shipSet.has(lock)
        && (lock.def?.role === 'enemy' || this.allowFriendlyFire);
      if (attack === ATTACK_MODE.FOCUS) {
        this._setTarget(st, lockOk ? { kind: 'ship', ship: lock } : null);
        st.stallT = 0;
        return;
      }
      if (lockOk && lock.def?.role !== 'enemy' && fleetId === 'player') {
        this._setTarget(st, { kind: 'ship', ship: lock });
        st.stallT = 0;
        return;
      }
    }
    if (st.target && !this._validTarget(st.target, s)) this._setTarget(st, null);
    if (st.target) {
      const tp = this._targetPos(st.target, p);
      const loseR = Math.max(LOSE_RANGE, rangeR ?? 0);
      if (!tp || dist3(s.pos, tp) > loseR) { this._setTarget(st, null); st.stallT = 0; }
      else if (rangeR != null && dist3(lead?.pos ?? s.pos, tp) > rangeR) {
        // 目标已离开攻击范围：放弃目标，不出范围就不攻击；重选冷却至少 3s（防来回摆头）
        this._setTarget(st, null); st.stallT = 0;
        st.targetCd = Math.max(st.targetCd, 3);
      }
    }
    if (!st.target && st.targetCd <= 0) {
      // 环绕模式全队围殴同一目标（绕配额）；其余模式沿用 T4 配额避免全员扎堆一个目标
      this._setTarget(st, this._pickTarget(s, rangeR, lead, attack === ATTACK_MODE.ORBIT));
      st.targetCd = 1.5 + Math.random() * 2;
      st.stallT = 0;
      st.lastDist = Infinity;
    }
    // 停滞看门狗（只在「脱离追击」时生效：固守/随队本来就不缩短距离）
    if (!st.target) return;
    const tp = this._targetPos(st.target, p);
    if (!tp) return;
    if (attack !== ATTACK_MODE.PURSUE) { st.stallT = 0; st.lastDist = Infinity; return; }
    const d = dist3(s.pos, tp);
    if (d < st.lastDist * 0.99) {
      st.stallT = 0;
      st.lastDist = d;
    } else {
      st.stallT += dt;
      if (st.stallT > 5) {
        st.stallT = 0;
        st.lastDist = Infinity;
        this._setTarget(st, null);
        st.targetCd = 2.5 + Math.random() * 2;
        st.jitter.set(
          (Math.random() - 0.5) * 400,
          (Math.random() - 0.5) * 200,
          (Math.random() - 0.5) * 400,
        );
      }
    }
  }

  // ---------------- 开火（相位炮 + 鱼雷，鱼雷瞄点为护盾球面最近点）
  _tryFire(s, st, camRender, player, skipSound = false) {
    if (!this._validTarget(st.target, s)) return false;   // 充能期间目标已被摧毁/变为友军：放弃发射
    if (!sameAnchor(s.pos, camRender)) return false;   // 远系舰：不发射
    const tp = this._targetPos(st.target, player);
    if (!tp) return false;
    const d = dist3(s.pos, tp);
    if (d > this._fireRangeOf(s._fleetId ?? 'player')) return false;
    const fwd = _f.set(0, 0, 1).applyQuaternion(s.quat);
    const worldTo = new Vector3(
      (tp[0] - camRender.ax) - camRender.x,
      (tp[1] - camRender.ay) - camRender.y,
      (tp[2] - camRender.az) - camRender.z,
    );
    const worldFrom = new Vector3(
      (s.pos[0] - camRender.ax) - camRender.x,
      (s.pos[1] - camRender.ay) - camRender.y,
      (s.pos[2] - camRender.az) - camRender.z,
    );
    const aimDot = _v.copy(worldTo).sub(worldFrom).normalize().dot(fwd);
    if (st.attackMode !== ATTACK_MODE.ORBIT && aimDot < AIM_DOT) return false;

    const len = s.def?.length_m ?? 300;
    const ph = s.def?.phaser ?? {};
    const emitters = ph.emitter_mode === 'points' && Array.isArray(ph.emitters) ? ph.emitters : [];
    let phaserLocal = null;
    const fromPhaser = new Vector3();
    if (emitters.length) {
      let best = 0;
      let bestDot = -Infinity;
      const p = new Vector3();
      const dir = new Vector3();
      for (let i = 0; i < emitters.length; i++) {
        const e = emitters[i];
        p.set(e[0], e[1], e[2]).applyQuaternion(s.quat).add(worldFrom);
        dir.copy(worldTo).sub(p).normalize();
        const dd = dir.dot(fwd);
        if (dd > bestDot) { bestDot = dd; best = i; }
      }
      const e = emitters[best];
      phaserLocal = [e[0], e[1], e[2]];
      fromPhaser.set(e[0], e[1], e[2]).applyQuaternion(s.quat).add(worldFrom);
    } else {
      fromPhaser.copy(worldFrom).addScaledVector(fwd, len * 0.45);
    }

    const fireTarget = st.target;
    let fired = false;
    // 音效距离：舰到相机（玩家）的距离，越远越小声
    const camDist = player?.pos ? dist3(s.pos, player.pos) : 0;
    // 该舰自己的武器音效集（按它的 ship.json audio 配置；编辑器改了音效的 AI 舰也照此播放）
    const aset = this.audio?.combatSetFor?.(s.def) ?? null;
    const applyDamage = (shieldDmg, hullDmg, hitPoint, hullHit = false) => {
      if (fireTarget.kind === 'player') this.damagePlayer(shieldDmg, hullDmg, fromPhaser, hullHit);
      else {
        if (!hullHit) this.hitShield(fireTarget.ship, hitPoint, 1);
        this.damageShip(fireTarget.ship, shieldDmg, hullDmg, hitPoint, s);
      }
    };

    const beamDur = phaserBeamDuration(s.def);
    if (st.phaserCd <= 0) {
      st.phaserCd = beamDur + Math.max(2.4, s.def?.phaser?.reload_s ?? CONFIG.aiCombat.phaserCooldown_s);
      // 旧光束若还在播（目标刚被击毁 / 冷却极短）：先收掉旧束再重新发射，不能把旧束转向新目标
      if (st.beam.active > 0.01) st.beam.stopNow();
      st.aim = fireTarget;
      st.beamLocal = phaserLocal;
      st.beamLen = len;
      // 瞄点：护盾还在且双方护盾椭球不重叠 → 护盾表面最近点；
      // 护盾掉了 / 双方护盾椭球相交 → 舰体表面预采样点里离发射口最近的一点（防光束反向）
      const eShield = this._targetShieldEllipsoidCamRel(fireTarget, camRender, player);
      const shieldAtFire = this._shieldAliveOf(fireTarget);
      const beamHullAtFire = this._shouldHullAimFleet(s, worldFrom, fireTarget, camRender, player);
      const phAim = this._targetAimPointCamRel(beamHullAtFire, fromPhaser, fireTarget, camRender, player)
        ?? worldTo.clone();
      // 初始方向：从固定发射点指向瞄点；之后只按角速度上限转向，不再整体平移发射点
      st.beamDir.copy(phAim).sub(fromPhaser);
      if (st.beamDir.lengthSq() < 1e-9) st.beamDir.set(0, 0, 1).applyQuaternion(s.quat);
      else st.beamDir.normalize();
      // 护盾在且不重叠：光柱止于护盾表面；否则直接落在舰体表面预采样命中点
      st.beamShieldAtFire = shieldAtFire;
      st.beamHullAtFire = beamHullAtFire;
      // 本轮射击开始瞬间锁定护盾命中点（目标舰本地坐标）：整道光束期间目标怎么动都打同一点；
      // 护盾掉了 / 双方护盾椭球相交（改打舰体预采样点）时不锁定，保持原有最近舰体点逻辑。
      const poseAtFire = (!beamHullAtFire && shieldAtFire)
        ? this._targetPoseCamRel(fireTarget, camRender, player) : null;
      st.beamShieldLock = poseAtFire ? captureShieldAimLocal(phAim, poseAtFire.origin, poseAtFire.q) : null;
      if (beamHullAtFire || shieldAtFire) _bt.copy(phAim);
      else extendBeamEnd(fromPhaser, phAim, eShield, _bt);
      st.impactAcc = 0;
      st.beam.fire(fromPhaser.clone(), _bt.clone(), beamDur, phAim.clone());
      const pd = this._weaponDamage(s, 'phaser');
      applyDamage(pd.shield, pd.hull, phAim.clone(), beamHullAtFire);
      if (!skipSound) playWeapon(this.audio, 'phaser', { dist: camDist, volume: 0.22, set: aset, cutAt: beamDur });
      fired = true;
    }

    const launchers = s.def?.torpedo?.launchers ?? [];
    if (launchers.length && st.torpCd <= 0) {
      st.torpCd = Math.max(7, s.def?.torpedo?.reload_s ?? CONFIG.aiCombat.torpedoCooldown_s);
      const L0 = launchers[st.launcherIdx % launchers.length];
      st.launcherIdx = (st.launcherIdx + 1) % launchers.length;
      const side = (L0.position?.[2] ?? 0) >= 0 ? 1 : -1;
      const muzzle = len * 0.5 + Math.max(2, len * 0.01);
      const fromTorp = new Vector3(0, 0, side * muzzle).applyQuaternion(s.quat).add(worldFrom);
      // 鱼雷速度与玩家舰的鱼雷完全一致（玩家舰配置优先，缺省回落到 AI 配置）
      const torpSpeed = player?.def?.torpedo?.speed_mps ?? CONFIG.aiCombat.torpedoSpeed_mps;
      // 瞄点：目标护盾椭球面上离发射口最近的点（T7：先按目标速度做一阶提前量预测）
      const isPlayer = fireTarget.kind === 'player';
      const tVel = isPlayer ? (player?.vel ?? [0, 0, 0]) : (fireTarget.ship?.fleetVel ?? fireTarget.ship?.vel ?? [0, 0, 0]);
      const sVelWorld = s.fleetVel ?? s.vel ?? [0, 0, 0];   // 本舰真实世界速度（含跟随领航的速度）
      // 初始瞄点：护盾在且不重叠 → 护盾表面最近点；护盾掉 / 护盾椭球相交 → 舰体预采样最近点。
      // 开火发生在 placeCamera 之前，目标航速高时用本帧物理步长补到同一时刻，避免瞄点落到过期位置背后。
      const ex = this._physDt ?? 0;
      const tpEx = isPlayer
        ? (player?.pos ?? null)
        : (fireTarget.ship?.pos
          ? [fireTarget.ship.pos[0] + tVel[0] * ex, fireTarget.ship.pos[1] + tVel[1] * ex, fireTarget.ship.pos[2] + tVel[2] * ex]
          : null);
      const torpHullAim = this._shouldHullAimFleet(s, worldFrom, fireTarget, camRender, player);
      let aim = worldTo.clone();
      if (tpEx && (tVel || isPlayer)) {
        const tPose = this._targetPoseCamRel(fireTarget, camRender, player);
        const tShield = this._targetShieldEllipsoidCamRel(fireTarget, camRender, player);
        const base = this._targetAimPointCamRel(torpHullAim, fromTorp, fireTarget, camRender, player)
          ?? (tShield ? closestPointOnEllipsoid(fromTorp, tShield.center, tShield.q, tShield.r, new Vector3()) : null);
        if (base) {
          // 目标位置按本帧物理步长前推后再选最近预采样点（仅影响瞄点初始位置，track 逐帧实时修正）
          if (!isPlayer && ex > 0 && tPose) {
            base.addScaledVector(_v.set(tVel[0] * ex, tVel[1] * ex, tVel[2] * ex), 1);
          }
          aim = torpedoInterceptPoint(fromTorp, base, tVel, sVelWorld, torpSpeed);
        }
      }
      // 追踪：飞行中每帧修正到当前瞄点（护盾在且不重叠→护盾表面；护盾掉/护盾椭球相交→舰体预采样最近点）
      const track = (fromPos) => {
        const hullNow = this._shouldHullAimFleet(s, this._shipCamRelFleet(s, camRender), fireTarget, camRender, player);
        return this._targetAimPointCamRel(hullNow, fromPos, fireTarget, camRender, player);
      };
      const pool = s.def?.role === 'enemy' ? this.torpEnemy : this.torpFriendly;
      pool.fire(fromTorp, aim, torpSpeed, track,
        (hitPoint) => {
          const td = this._weaponDamage(s, 'torpedo');
          // 命中瞬间按实时护盾/椭球相交状态决定是否跳过护盾亮斑（飞行途中护盾可能已被打掉）
          const hullHitNow = this._shouldHullAimFleet(s, this._shipCamRelFleet(s, camRender), fireTarget, camRender, player);
          applyDamage(td.shield, td.hull, hitPoint, hullHitNow);
          playWeapon(this.audio, 'torpedoHit', { dist: camDist, volume: 0.28, set: this.audio?.combatSetFor?.(s.def) ?? null });
        },
        s.def?.torpedo?.color,
        () => s.fleetVel ?? s.vel ?? null,   // 每帧继承发射舰实时世界速度（含编队跟随速度）
        [camRender.x, camRender.y, camRender.z],   // from/aim 是按这帧相机偏移算的
        // 起爆时取被命中目标的实时世界速度（玩家或目标舰）交给爆炸特效继承
        () => (isPlayer
          ? (player?.vel ?? null)
          : (fireTarget.ship?.fleetVel ?? fireTarget.ship?.vel ?? null)),
      );
      playWeapon(this.audio, 'torpedoLaunch', { dist: camDist, volume: 0.7, set: aset });
      fired = true;
    }
    return fired;
  }

  /** T7 伤害取值链：战役 aiProfiles 覆盖（绝对值）> ship.json 武器伤害×shipDamageScale > CONFIG.aiCombat 默认 */
  _weaponDamage(s, kind) {
    const cp = s.campaignAi?.params ?? {};
    const k = CONFIG.aiCombat.shipDamageScale ?? 1;
    if (kind === 'torpedo') {
      const tp = s.def?.torpedo ?? {};
      return {
        shield: cp.torpedoShieldDamage ?? (tp.shieldDamage != null ? tp.shieldDamage * k : CONFIG.aiCombat.torpedoShieldDamage),
        hull: cp.torpedoHullDamage ?? (tp.hullDamage != null ? tp.hullDamage * k : CONFIG.aiCombat.torpedoHullDamage),
      };
    }
    const ph = s.def?.phaser ?? {};
    return {
      shield: cp.phaserShieldDamage ?? (ph.shieldDamage != null ? ph.shieldDamage * k : CONFIG.aiCombat.phaserShieldDamage),
      hull: cp.phaserHullDamage ?? (ph.hullDamage != null ? ph.hullDamage * k : CONFIG.aiCombat.phaserHullDamage),
    };
  }

  // ---------------- 集结（最高曲速 · 约 30 s · 无拖线特效）
  startRally(ships) {
    const player = this.getPlayer();
    if (!player?.pos) return 0;
    // 追加集结：已有编队成员 / 已在集结途中的舰不重复计入，只处理新增的友舰
    const list = [];
    const seen = new Set();
    for (const s of ships ?? []) {
      if (!s || s.dead || seen.has(s)) continue;
      if (s.def?.kind === 'station' || s.def?.role === 'enemy') continue;
      if (s.playerFleet || s.rallying) continue;
      seen.add(s);
      list.push(s);
    }
    if (!list.length) {
      this.onBanner(L('没有可新增的友舰（已在编队或正在集结途中的不重复计入）', 'No new friendly ships to add (existing / en route are skipped)'));
      return 0;
    }
    for (const s of list) {
      // 对接/停靠/静态/巡逻状态的舰都可直接加入集结：省去解除流程，只算航行路径与航向
      s.dockedTo = null;
      s.patrol = null;
      s.holdTo = null;
      s.static = false;
      s.engaged = true;
      s.playerFleet = true;
      s.rallying = null;
      s.rallyJustArrived = false;
      s.renderRel = null;
      s.renderCamRel = null;
      s.renderQuat = null;
      s.aiVel = [0, 0, 0];
      const st = this._state(s);
      st.vel.set(0, 0, 0);
      this._setTarget(st, null);
      st.off = null;
      st.wander = null;
      st.pendingFirePos = null;
    }
    // 新成员已入队：按最新总编成重排槽位（与 _rebuildFleets 完全一致，新舰各自落到最终槽位）
    this._rebuildFleets(player);
    const pf = this.fleets.find((f) => f.id === 'player');
    const lead = { pos: player.pos, vel: player.vel ?? [0, 0, 0], quat: player.quat };
    const formQuat = this._fleetQuat(lead, pf, 0);
    const slots = pf?.slots ?? [];
    let eta = 0;
    // 到达时间：以 RALLY_BASE_S（30 s）为基准，按「本次新增舰数」和随机漂移加减，
    // 让舰队一艘一艘陆续抵达，而不是同一秒全部出现。
    //   base = 30 + (n-1)*PER_SHIP ：舰越多整体越久
    //   每艘再叠加 ±JITTER_S 的随机漂移
    const n = list.length;
    const baseDur = RALLY_BASE_S + Math.max(0, n - 1) * RALLY_PER_SHIP_S;
    for (const s of list) {
      const slotIdx = (pf?.slotOf?.get(s.id) ?? 0) + 1;
      const slot = slots[slotIdx] ?? slots[slots.length - 1] ?? { x: 0, y: 0, z: 0 };
      // 集结航线全程在本舰锚天体中心 rel 小量空间里算：远星系绝对坐标相减/加里程
      // 会被量化成 64 m~131 km 台阶，航线方向与 transit 位置一格一格跳。
      const c = (s.center ?? s.pos).slice();
      const fromRel = relIn(s, c);
      const leadRel = relIn(lead, c);
      const so = new Vector3(slot.x, slot.y, slot.z).applyQuaternion(formQuat);
      const toRel = [leadRel[0] + so.x, leadRel[1] + so.y, leadRel[2] + so.z];
      const dvx = toRel[0] - fromRel[0], dvy = toRel[1] - fromRel[1], dvz = toRel[2] - fromRel[2];
      const d = Math.hypot(dvx, dvy, dvz);
      const dir = d > 1e-6 ? [dvx / d, dvy / d, dvz / d] : [0, 0, 1];
      const to = [c[0] + toRel[0], c[1] + toRel[1], c[2] + toRel[2]];
      const from = s.pos.slice();
      // 本舰到达时长 = 基准 ± 随机漂移（下限 6 s，保证不出现瞬间到达）
      // 用 (rand*2-1) 得到 [-1,1] 的随机漂移，再乘 RALLY_JITTER_S
      const jit = (Math.random() * 2 - 1) * RALLY_JITTER_S;
      const wantDur = Math.max(6, baseDur + jit);
      // 速度：尽量按 wantDur 走完航程，但不超过曲速上限；航程太远时用封顶速度
      const vmax = warpSpeed(CONFIG.warp.maxFactor);
      const v = Math.max(2500, Math.min(vmax, d / wantDur));
      // 实际时长：封顶速度仍赶不上 wantDur（d 很远）时按 d/v；否则正好 wantDur
      const dur = Math.max(6, d / v);
      s.rallying = { from, to, fromRel, toRel, center: c, dir, dist: d, traveled: 0, dur, t: 0, v };
      eta = Math.max(eta, dur);
    }
    this.selected.clear();
    this._refreshRallyList();
    this._renderHud();          // 集结开始即显示左侧舰队面板
    this.onBanner(L(`集结 ${list.length} 艘 · 陆续抵达（约 ${Math.round(eta)} s）`, `Rally ${list.length} ships · arriving over ~${Math.round(eta)} s`));
    return list.length;
  }

  /**
   * 按数量：自动选取「同一星系」内距离最近的 N 艘未入队友舰。
   * 已有编队成员不占名额（输入的数量是在当前舰队基础上再追加）；
   * 本星系可集结的友舰不足 N 艘时，全部集结。
   * 星系归属按舰船当前实际位置判定（不依赖可能过期的 bodyKey），解散后的舰也能再次被选中。
   */
  autoRally(count) {
    const player = this.getPlayer();
    if (!player?.pos) return 0;
    const n = Math.max(1, Math.round(Number(count) || 1));
    const sys = this._systemOf(this.getSystemKey());
    const cands = this.aiShips
      .filter((s) => {
        if (!s || s.dead || s.playerFleet || s.rallying) return false;
        if (s.def?.kind === 'station' || s.def?.role === 'enemy') return false;
        const key = s.pos ? this._nearestBodyKeyForPos(s.pos) : s.bodyKey;
        return this._systemOf(key) === sys;
      })
      .map((s) => ({ s, d: dist3(s.pos, player.pos) }))
      .sort((a, b) => a.d - b.d)
      .slice(0, n)
      .map((x) => x.s);
    if (!cands.length) {
      this.onBanner(L('本星系没有可新增的友舰（都已在编队中）', 'No new friendly ships available in this system (all already in fleet)'));
      return 0;
    }
    return this.startRally(cands);
  }

  /** 按游戏坐标找到最近的锚点天体（太阳系行星 + 银河系各星系天体），返回其 bodyKey */
  _nearestBodyKeyForPos(pos) {
    let best = 'earth';
    let bestD = Infinity;
    for (const b of Object.values(SOLAR_BY_KEY)) {
      const q = b.orbitPos_m;
      if (b.key === 'sun' || !q) continue;
      const d = Math.hypot(pos[0] - q[0], pos[1] - q[1], pos[2] - q[2]);
      if (d < bestD) { bestD = d; best = b.key; }
    }
    for (const [k, p] of Object.entries(GALAXY_PROFILES)) {
      const q = p?.orbitPos_m;
      if (!q) continue;
      const d = Math.hypot(pos[0] - q[0], pos[1] - q[1], pos[2] - q[2]);
      if (d < bestD) { bestD = d; best = k; }
    }
    return best;
  }

  /** 星系归属：'earth' / 'mars' → 'sol'；'gx:bajor:xxx' → 'gx:bajor' */
  _systemOf(key) {
    if (!key) return 'sol';
    const p = String(key).split(':');
    return p[0] === 'gx' ? `gx:${p[1]}` : 'sol';
  }

  _updateRally(s, st, dt) {
    const r = s.rallying;
    r.t += dt;
    const k = Math.min(1, r.t / r.dur);
    const ease = k < 0.15 ? k / 0.15 : (k > 0.85 ? (1 - k) / 0.15 : 1);
    const speed = r.v * (0.25 + 0.75 * ease);
    // 里程用标量累加，在 rel 小量空间积分（远星系绝对坐标加里程会量化成台阶）
    r.traveled = Math.min(r.dist, r.traveled + speed * dt);
    if (r.fromRel && r.center) {
      s.center = r.center.slice();
      s.relBody = [
        r.fromRel[0] + r.dir[0] * r.traveled,
        r.fromRel[1] + r.dir[1] * r.traveled,
        r.fromRel[2] + r.dir[2] * r.traveled,
      ];
      s.pos = [
        s.center[0] + s.relBody[0], s.center[1] + s.relBody[1], s.center[2] + s.relBody[2],
      ];
    } else {
      s.pos = [
        r.from[0] + r.dir[0] * r.traveled,
        r.from[1] + r.dir[1] * r.traveled,
        r.from[2] + r.dir[2] * r.traveled,
      ];
    }
    s.vel = [r.dir[0] * speed, r.dir[1] * speed, r.dir[2] * speed];
    s.aiVel = [s.vel[0], s.vel[1], s.vel[2]];
    s.fleetVel = [s.vel[0], s.vel[1], s.vel[2]];
    st.vel.set(s.vel[0], s.vel[1], s.vel[2]);
    // 航向：船头对准航线，上方向取当地竖直（用 rel 小量算径向，不随上一步姿态累积翻滚）
    _v.set(r.dir[0], r.dir[1], r.dir[2]);
    let upRef = [0, 1, 0];
    if (s.relBody && Math.hypot(s.relBody[0], s.relBody[1], s.relBody[2]) > 1) {
      upRef = norm3(s.relBody);
    } else if (s.bodyKey) {
      const c = bodyGamePos(s.bodyKey);
      const up = [s.pos[0] - c[0], s.pos[1] - c[1], s.pos[2] - c[2]];
      if (Math.hypot(up[0], up[1], up[2]) > 1) upRef = norm3(up);
    }
    s.quat.rotateTowards(attitude(_v, upRef, 0), 1.2 * dt);
    if (k >= 1 || r.dist - r.traveled <= Math.max(5, (s.def?.length_m ?? 300) * 0.02)) {
      s.pos = r.to.slice();
      if (r.toRel && r.center) {
        s.center = r.center.slice();
        s.relBody = r.toRel.slice();
      }
      s.rallying = null;
      s.vel = [0, 0, 0];
      s.aiVel = [0, 0, 0];
      s.fleetVel = [0, 0, 0];
      st.vel.set(0, 0, 0);
      st.off = null;      // 抵达后按集结点重新建立编队偏移
      st.wander = null;
      // 抵达集结点：与曲速结束完全同款的退出星芒（在 updateWarpFx 里按本帧位姿触发）
      this._shipWarpFx(s);
      s.rallyJustArrived = true;
    }
  }

  // ---------------- 编队曲速（与玩家完全同款：蓄力 → 拉长 → 飞走 → 星芒/拉丝 → 退出收缩）
  _shipWarpFx(s) {
    let fx = this.shipWarpFx.get(s);
    if (fx) return fx;
    if (!s?.group) return null;
    fx = new WarpFx({
      scene: this.scene,
      camera: this.camera,        // 仅用于星芒朝向（billboard），不改主相机参数
      shipRoot: s.group,
      cfg: CONFIG.warpFx,
      manageCamera: false,        // 不改主相机（FOV/远裁剪/机位归玩家那一个实例管）
      bodyLength: s.def?.length_m ?? 320,
    });
    this.shipWarpFx.set(s, fx);
    return fx;
  }

  _disposeShipFx(s) {
    const fx = this.shipWarpFx.get(s);
    if (!fx) return;
    this.scene.remove(fx.streakGroup);
    this.scene.remove(fx.burstGroup);
    if (fx.trailGroup) this.scene.remove(fx.trailGroup);
    this.shipWarpFx.delete(s);
  }

  _resetWarpOnExit() {
    // 退出曲速：把仍在起点的「原地待命」成员对齐到玩家当前位置（已在跟随的成员不在此列，
    // 它们由 exitQueue 正常退出特效）。否则玩家已经飞出几光年，它们下一次编队会从起点飞回来。
    const pr = this.getPlayerRel?.();
    const cf = this.getCamRender();
    for (const s of [...this.warpParked.keys()]) {
      const fx = this.shipWarpFx.get(s);
      if (fx) fx.parkToIdle();
      this.warpParked.delete(s);
      const st = this.states.get(s);
      if (st) { st.off = null; st.vel.set(0, 0, 0); st.prevLead = null; }
      if (pr) {
        const pc = this.getPlayer?.()?.center ?? [cf.ax, cf.ay, cf.az];
        setRel(s, pc, pr);
        s.vel = [0, 0, 0]; s.aiVel = [0, 0, 0];
      } else {
        const p = this.getPlayer?.();
        if (p?.pos) {
          s.pos = p.pos.slice();
          if (p.center && p.relBody) { s.center = p.center.slice(); s.relBody = p.relBody.slice(); }
        }
      }
      s.renderRel = null;
      s.renderCamRel = null;
      s.renderQuat = null;
    }
    this.warpQueue.length = 0;
  }

  _warpAll(action) {
    if (action === 'engage') {
      // 进入曲速的编排：
      //  1) 首批几艘立刻钉进编队槽位，跟玩家一起做启动动画、一起进曲速；
      //  2) 其余舰留在原地（保持可见，不隐藏），按 50~100 ms 随机间隔一艘接一艘
      //     在「原地」跑完整启动动画（蓄力→拉长→飞走→星芒）；
      //  3) 每艘自己的动画播完（星芒淡出）后，才在玩家身边的编队槽位里现身跟上——
      //     因为启动时间错开 50~100 ms、动画时长相同，现身也是 50~100 ms 一艘。
      const player = this.getPlayer();
      const p = player?.pos;
      const list = this.aiShips.filter((s) => s && !s.dead && s.playerFleet && s.group);
      list.sort((a, b) => (p ? dist3(a.pos, p) - dist3(b.pos, p) : 0));
      this.warpQueue.length = 0;
      this.exitQueue.length = 0;
      this.warpParked.clear();
      const batch = Math.min(WARP_FIRST_BATCH, list.length);
      let t = this.fxTime + 0.10;
      list.forEach((s, i) => {
        // 集结途中被打断的成员：直接结束集结，重新对齐编队偏移后一起走
        s.rallying = null;
        const st = this._state(s);
        st.vel.set(0, 0, 0);
        st.prevLead = null;
        const fx = this._shipWarpFx(s);
        if (!fx) return;
        if (fx.active) fx.parkToIdle();     // 清掉上一轮残留特效，回正常可见常长
        if (i < batch) {
          this.warpQueue.push({ s, at: this.fxTime + i * WARP_FIRST_STAGGER_S });
          return;
        }
        // 其余舰：原地待命（可见），记下原地高精度位姿；到点后在原地跑启动动画
        this.warpParked.set(s, {
          pos: s.pos.slice(),
          rel: s.renderRel ? [s.renderRel[0], s.renderRel[1], s.renderRel[2]] : null,
          bodyRel: s.relBody ? s.relBody.slice() : null,
          center: s.center ? s.center.slice() : null,
          quat: s.quat.clone ? s.quat.clone() : s.quat,
        });
        this.warpQueue.push({ s, at: t });
        t += WARP_JOIN_GAP_MIN_S + Math.random() * (WARP_JOIN_GAP_MAX_S - WARP_JOIN_GAP_MIN_S);
      });
      return;
    }
    if (action === 'exit') {
      // 退出曲速：玩家先退出，身边一艘僚舰都没有（全员隐藏等待）；
      // 随后按 50~100 ms 随机间隔，一艘接一艘从玩家「身后」高速冲出来
      // （拉长态 + 速度拖尾），刹进各自编队槽位并闪退出星芒。
      this._resetWarpOnExit();
      this.exitQueue.length = 0;
      const list = this.aiShips.filter((s) => s && !s.dead && s.playerFleet && s.group);
      let at = this.fxTime + 0.04;
      for (const s of list) {
        const fx = this._shipWarpFx(s);
        if (!fx) continue;
        fx.prepareExitArrival();
        this.exitQueue.push({ s, at });
        at += WARP_EXIT_GAP_MIN_S + Math.random() * (WARP_EXIT_GAP_MAX_S - WARP_EXIT_GAP_MIN_S);
      }
      return;
    }
    if (action === 'abort') {
      // 蓄力/启动途中取消：所有编队舰立刻恢复正常可见状态
      this._resetWarpOnExit();
      this.exitQueue.length = 0;
      for (const s of this.aiShips) {
        if (!s || s.dead || !s.playerFleet || !s.group) continue;
        const fx = this.shipWarpFx.get(s);
        if (!fx) continue;
        fx.abortEngage();
        if (fx.state !== 'idle' && fx.state !== 'exiting') fx.parkToIdle();
      }
    }
  }

  /**
   * 编队舰高精度渲染偏移（相对相机锚点）。必须在 updateAiShips 之前、fleetAI.update 之后调用：
   * updateAiShips 用它把舰组摆到正确位置；若在 updateWarpFx（updateAiShips 之后）才算，
   * 位置就慢一帧——曲速时一帧就是天文数字级的路程，整支编队会"远远落在指挥舰后面"。
   */
  updateRenderRel() {
    // 高精度渲染偏移：远处星系（如 Bajor）绝对坐标在 1e17 m 量级，
    // 双精度只到几十米，直接用 s.pos 相减会让编队跟随一跳一跳。
    // 这里用「指挥舰位置 − 相机锚点 + 精确槽位偏移」的小量计算。
    const cam = this.getCamRender();
    // 玩家相对锚点的高精度偏移（env.rel）；玩家舰队一律用它当基准，
    // 避免 (player.pos − cam.ax) 在 1e17 m 处被量化成 64 m 的台阶 → 跟随/攻击抖动。
    const pRel = this.getPlayerRel?.();
    // 渲染插值系数：main 每帧传入 aiAcc/AI_DT（[0,1)）；缺省 1 = 直接使用当前状态。
    const alpha = clamp(this.renderAlpha ?? 1, 0, 1);
    const interp = alpha < 0.999;
    for (const fleet of this.fleets) {
      const lp = fleet.leadPos;
      if (!lp) continue;
      const isPlayer = fleet.id === 'player';
      const leaderShip = fleet.leaderShip;
      const lst = leaderShip ? this.states.get(leaderShip) : null;
      // 渲染插值（T6.1）：AI 固定步 30 Hz、渲染 60 Hz。按 alpha 在本 tick 的 prev→cur
      // 之间插值（位置写 st.roff、姿态写 s.renderQuat），编队/环绕移动不再一跳一跳。
      for (const s of fleet.ships) {
        const st0 = this.states.get(s);
        if (!st0) { s.renderQuat = null; continue; }
        if (!st0.roff) st0.roff = new Vector3();
        if (st0.off) {
          if (interp && st0.prevOk) st0.roff.lerpVectors(st0.prevOff, st0.off, alpha);
          else st0.roff.copy(st0.off);
        }
        if (s.quat) {
          if (!s.renderQuat) s.renderQuat = new Quaternion();
          if (interp && st0.prevOk) s.renderQuat.copy(st0.prevQuat).slerp(s.quat, alpha);
          else s.renderQuat.copy(s.quat);
        } else s.renderQuat = null;
      }
      // 指挥舰「相对相机锚点」的高精度偏移：
      // 玩家 → env.rel；AI 舰队 → 指挥舰 homeRel + 自身 off（两者都是小量，全精度）
      let leadRel = null;
      const holdRel = (isPlayer && this.playerFleet.driveMode === DRIVE_MODE.HOLD) ? this.holdRel : null;
      if (holdRel) {
        leadRel = holdRel;                    // 驻留：锚点冻结在切换位置，不跟随玩家
      } else if (isPlayer && pRel) {
        leadRel = pRel;
      } else if (!isPlayer && lst?.homeRel && lst.off) {
        const lo = lst.roff ?? lst.off;
        leadRel = [lst.homeRel.x + lo.x, lst.homeRel.y + lo.y, lst.homeRel.z + lo.z];
      }
      for (const s of fleet.ships) {
        const st = this.states.get(s);
        // 曲速中「原地待命」的成员：位置留在原地（远星系绝不拉回玩家身边），
        // 渲染用「原地绝对坐标 − 相机锚点」；舰体隐藏，只在原地点亮一颗星芒。
        const parked = isPlayer ? this.warpParked.get(s) : null;
        if (parked) {
          const pp = parked.pos;
          s.pos[0] = pp[0]; s.pos[1] = pp[1]; s.pos[2] = pp[2];
          if (!s._renderRelArr) s._renderRelArr = [0, 0, 0];
          const ra = s._renderRelArr;
          if (parked.rel) { ra[0] = parked.rel[0]; ra[1] = parked.rel[1]; ra[2] = parked.rel[2]; }
          else { ra[0] = pp[0] - cam.ax; ra[1] = pp[1] - cam.ay; ra[2] = pp[2] - cam.az; }
          s.renderRel = ra;
          s.renderCamRel = null;
          s.group.visible = false;
          continue;
        }
        if (!st?.off) { s.renderRel = null; s.renderCamRel = null; s.renderQuat = null; continue; }
        const ro = st.roff ?? st.off;
        // 曲速中：编队舰相对玩家的槽位偏移（st.off）是小量、全精度；玩家相对相机
        // （cam.px/py/pz = −ox，小量、全精度）也精确。直接 sum 得到「相对相机」的位置，
        // 完全绕开 env.rel —— 曲速飞一段后 rel 会增长到 1e14~1e17（ULP 米~十米级台阶），
        // 用 rel 算出来的编队位置拖动视角时会随台阶跳（玩家本舰用 px 所以不抖）。
        const ws = this.getWarpState?.();
        const playerWarp = isPlayer && !!ws && (ws.active === true || ws.pending === true)
          && this.playerFleet.driveMode === DRIVE_MODE.FOLLOW;
        if (playerWarp) {
          if (!s._renderCamRelArr) s._renderCamRelArr = [0, 0, 0];
          const ca = s._renderCamRelArr;
          ca[0] = cam.px + ro.x; ca[1] = cam.py + ro.y; ca[2] = cam.pz + ro.z;
          s.renderCamRel = ca;
          s.renderRel = null;
          continue;
        }
        s.renderCamRel = null;
        let brx, bry, brz;
        // 非玩家编队的 homeRel/leadRel 是「相对自己所在天体中心」的偏移，
        // 渲染需要的是「相对当前相机锚点」，必须补上天体中心与锚点之差。
        // 少了这一项，跨星系（穿虫洞）后整支编队会被画到玩家附近，看着全叠在一起。
        const bc = (!isPlayer && (leaderShip?.center ?? s.center)) || null;
        const cx = bc ? bc[0] - cam.ax : 0;
        const cy = bc ? bc[1] - cam.ay : 0;
        const cz = bc ? bc[2] - cam.az : 0;
        if (!isPlayer && s === leaderShip && st.homeRel) {
          brx = cx + st.homeRel.x + ro.x;
          bry = cy + st.homeRel.y + ro.y;
          brz = cz + st.homeRel.z + ro.z;
        } else if (leadRel) {
          brx = cx + leadRel[0] + ro.x;
          bry = cy + leadRel[1] + ro.y;
          brz = cz + leadRel[2] + ro.z;
        } else {
          // 兜底：绝对坐标相减（远星系会有台阶，但正常情况下不会走到这里）
          brx = (lp[0] - cam.ax) + ro.x;
          bry = (lp[1] - cam.ay) + ro.y;
          brz = (lp[2] - cam.az) + ro.z;
        }
        if (!s._renderRelArr) s._renderRelArr = [0, 0, 0];
        const ra = s._renderRelArr;
        ra[0] = brx; ra[1] = bry; ra[2] = brz;
        s.renderRel = ra;
      }
    }
  }

  /**
   * 编队舰曲速特效：必须在 updateAiShips 之后调用
   * （特效会写舰组的位置 / 缩放 / 可见性，天然跟随玩家同一套状态机）。
   */
  updateWarpFx(dt) {
    this.fxTime += dt;
    // renderRel 必须在 updateAiShips 之前算（见 updateRenderRel），这里不再重复计算。
    const cam = this.getCamRender();
    const pRel = this.getPlayerRel?.();
    const st = this.getWarpState?.() ?? {};
    // 光束必须每帧重锚定：端点存的是「相机相对坐标」，相机一动（拖动视角/飞行）
    // 旧坐标就会漂到屏幕上乱跑。这里用本帧的相机帧重算起点（跟舰）与终点（跟目标）。
    const player0 = this.getPlayer();
    for (const [s, sst] of this.states) {
      if (sst.beam.active <= 0.01) continue;
      // 舰已不在相机所在系统：立刻收光
      if (!sameAnchor(s.pos, cam)) {
        sst.beam.stopNow();
        sst.aim = null;
        continue;
      }
      const aimPos = sst.aim
        ? (sst.aim.kind === 'player' ? player0?.pos : sst.aim.ship?.pos)
        : null;
      if (!aimPos) {
        // 目标已丢失/已爆：直接收光（原版 PhaserBeam 不做相机重锚）
        sst.beam.stopNow();
        sst.aim = null;
        continue;
      }
      // 本次光束锁定的目标已毁：立刻停止这道光束（重新索敌后必须重新充能发射，
      // 绝不能把还亮着的旧光束转向新目标）。AI 舰用 dead 标记，玩家用 alive=false。
      const aimShip = sst.aim.kind === 'ship' ? sst.aim.ship : null;
      const aimDead = sst.aim.kind === 'player'
        ? (!player0 || player0.alive === false)
        : (!aimShip || aimShip.dead || aimShip.alive === false || !this._shipSet.has(aimShip));
      if (aimDead) {
        sst.beam.stopNow();
        sst.aim = null;
        continue;
      }
      // 起点：优先用本舰的高精度相机相对偏移（s.renderRel = pos − 锚点），
      // 否则远星系 (s.pos − cam.ax) 只有 64 m 精度，光束会跟着抖。
      if (s.renderRel) {
        _bp.set(s.renderRel[0] - cam.x, s.renderRel[1] - cam.y, s.renderRel[2] - cam.z);
      } else if (s.renderCamRel) {
        _bp.set(s.renderCamRel[0], s.renderCamRel[1], s.renderCamRel[2]);
      } else {
        _bp.set(
          (s.pos[0] - cam.ax) - cam.x,
          (s.pos[1] - cam.ay) - cam.y,
          (s.pos[2] - cam.az) - cam.z,
        );
      }
      if (sst.beamLocal) {
        _bf.set(sst.beamLocal[0], sst.beamLocal[1], sst.beamLocal[2])
          .applyQuaternion(s.quat).add(_bp);
      } else {
        _bf.set(0, 0, 1).applyQuaternion(s.quat)
          .multiplyScalar((sst.beamLen ?? 300) * 0.45).add(_bp);
      }
      // 终点瞄点：护盾在且双方护盾椭球不重叠 → 护盾表面最近点；
      // 护盾掉 / 双方护盾椭球相交 → 舰体表面预采样点里离光束起点最近的一点（防光束反向）
      const eShield = this._targetShieldEllipsoidCamRel(sst.aim, cam, player0);
      const shieldNow = this._shieldAliveOf(sst.aim);
      const hullNow = this._shouldHullAimFleet(s, _bp, sst.aim, cam, player0);
      const hullAim = !sst.beam.arrived ? !!sst.beamHullAtFire : hullNow;
      let aimPoint = null;
      if (!hullAim && sst.beamShieldLock) {
        // 护盾命中点按开火瞬间取定的目标本地坐标随目标舰刚体运动，不再重算最近点
        const poseNow = this._targetPoseCamRel(sst.aim, cam, player0);
        if (poseNow) aimPoint = resolveShieldAimLocal(sst.beamShieldLock, poseNow.origin, poseNow.q, _bt);
      }
      if (!aimPoint) aimPoint = this._targetAimPointCamRel(hullAim, _bf, sst.aim, cam, player0);
      if (aimPoint) {
        _bt.copy(aimPoint);
      } else {
        const aimShip = sst.aim.ship;
        const aimRel = sst.aim.kind === 'player'
          ? pRel
          : (aimShip?.renderRel ?? null);
        if (aimRel) {
          _bt.set(aimRel[0] - cam.x, aimRel[1] - cam.y, aimRel[2] - cam.z);
        } else if (aimShip?.renderCamRel) {
          _bt.set(aimShip.renderCamRel[0], aimShip.renderCamRel[1], aimShip.renderCamRel[2]);
        } else {
          _bt.set(
            (aimPos[0] - cam.ax) - cam.x,
            (aimPos[1] - cam.ay) - cam.y,
            (aimPos[2] - cam.az) - cam.z,
          );
        }
      }
      // 取消相位炮转速限制：瞄准方向每帧直接对准目标
      _slewDes.subVectors(_bt, _bf);
      const dist = _slewDes.length();
      if (dist > 1e-6) {
        _slewDes.multiplyScalar(1 / dist);
        sst.beamDir.copy(_slewDes);
        _bt.copy(_bf).addScaledVector(sst.beamDir, dist);
      }
      // 视觉光柱：护盾在且不重叠时止于护盾表面；hullAim 时直接止于舰体表面预采样命中点
      _btHit.copy(_bt);
      // 飞行阶段按开火时护盾/命中点模式决定终点；到达后按实时状态切换
      const shieldUp = !sst.beam.arrived ? !!sst.beamShieldAtFire : shieldNow;
      if (!shieldUp && !hullAim) extendBeamEnd(_bf, _btHit, eShield, _bt);
      sst.beam.setEndpoints(_bf, _bt, _btHit);
      if (sst.beam.arrived && shieldUp && !hullAim) {
        this.shieldBeamHit?.(sst.aim, _btHit, 0.9);
      }
      // 命中末端持续撞击光团（命中即亮、持续保持、亮度平滑呼吸；颜色同发射光束）
      if (sst.beam.arrived) {
        _imp.copy(_btHit);
        if (!shieldUp && !hullAim) _imp.lerp(_bt, 0.35);
        const bw = Math.max((s.def?.length_m ?? 300) * 0.014, 2.5);
        const tv = sst.aim.kind === 'player'
          ? (player0?.vel ?? null)
          : (sst.aim.ship?.fleetVel ?? sst.aim.ship?.vel ?? null);
        this.impactFx.hold(
          sst,
          _imp,
          Math.max(2.4, bw * 1.05),
          s.def?.phaser?.color ?? (s.def?.role === 'enemy' ? '#ff6b6b' : DEFAULT_PHASER_COLOR),
          [cam.x, cam.y, cam.z],
          tv,
        );
      }
    }
    // 鱼雷的相机位移补偿用「相机相对锚点的高精度偏移」（不是绝对坐标：远星系量化为 64 m 台阶会抖）
    // 高速下必须传 physDt（= 本帧 physics 推进时间）：相机位移按它走，速度继承也必须按它走，
    // 用 raw rAF dt 会每帧差出几百米~几公里，鱼雷在画面里抖飞、判定提前引爆。
    const cw = [cam.x, cam.y, cam.z];
    const physDt = this._physDt ?? dt;
    this.torpEnemy.update(dt, this.camera, cw, physDt);
    this.torpFriendly.update(dt, this.camera, cw, physDt);
    // 爆炸速度继承也要按 physDt 推进（与鱼雷/舰体位移同一时间基准）
    this.boomFx.update(dt, cw, physDt);
    const pending = !!st.pending;
    const active = !!st.active;
    if (pending && !this.warpPrev.pending) this._warpAll('engage');
    if (!pending && this.warpPrev.pending && !active) this._warpAll('abort');
    if (!active && this.warpPrev.active) this._warpAll('exit');
    this.warpPrev.pending = pending;
    this.warpPrev.active = active;

    // 依次起飞：到点的成员开始蓄力（全部留在编队槽位里可见，只是启动时间错开）
    if (this.warpQueue.length) {
      for (let i = this.warpQueue.length - 1; i >= 0; i--) {
        const q = this.warpQueue[i];
        if (!q.s || q.s.dead) { this.warpQueue.splice(i, 1); continue; }
        if (this.fxTime >= q.at) {
          const fx = this._shipWarpFx(q.s);
          if (fx) {
            // 原地待命的舰：先把基准钉在原地再启动（否则第一帧动画会画到槽位上）
            const parked = this.warpParked.get(q.s);
            if (parked) {
              const cam0 = this.getCamRender();
              if (parked.rel) _base.set(parked.rel[0] - cam0.x, parked.rel[1] - cam0.y, parked.rel[2] - cam0.z);
              else _base.set(parked.pos[0] - cam0.ax - cam0.x, parked.pos[1] - cam0.ay - cam0.y, parked.pos[2] - cam0.az - cam0.z);
              fx.setPinnedBase(_base, parked.quat);
            }
            fx.engage();
          }
          this.warpQueue.splice(i, 1);
        }
      }
    }
    // 依次退出：到点的成员开始高速滑回编队槽位（每艘间隔随机 50~100 ms）
    if (this.exitQueue.length) {
      for (let i = this.exitQueue.length - 1; i >= 0; i--) {
        const q = this.exitQueue[i];
        if (!q.s || q.s.dead) { this.exitQueue.splice(i, 1); continue; }
        if (this.fxTime >= q.at) {
          this.shipWarpFx.get(q.s)?.beginExitArrival();
          this.exitQueue.splice(i, 1);
        }
      }
    }

    if (!this.shipWarpFx.size) return;
    const speed = warpSpeed(active ? (st.factor ?? 0) : 0);
    for (const [s, fx] of this.shipWarpFx) {
      if (!this._shipSet.has(s) || s.dead) { this._disposeShipFx(s); continue; }
      const parked = this.warpParked.get(s);
      if (parked) {
        // 原地待命：基准钉在原地，完整跑启动动画（蓄力/拉长段舰体可见，飞走后隐藏只留星芒）
        if (parked.rel) _base.set(parked.rel[0] - cam.x, parked.rel[1] - cam.y, parked.rel[2] - cam.z);
        else _base.set(parked.pos[0] - cam.ax - cam.x, parked.pos[1] - cam.ay - cam.y, parked.pos[2] - cam.az - cam.z);
        fx.setPinnedBase(_base, parked.quat);
        fx.update(dt, speed, null);
        if (fx.state === 'cruising' && fx.flashSpawned && fx.burstT < 0) {
          // 自己的启动动画连星芒都播完了 → 在玩家身边的编队槽位里现身跟上
          this.warpParked.delete(s);
          const st2 = this.states.get(s);
          if (st2) { st2.off = null; st2.vel.set(0, 0, 0); st2.prevLead = null; st2.prevOk = false; }
          fx.clearPinnedBase();
          fx.burstT = -1;
          fx.burstGroup.visible = false;
          s.group.visible = false;   // 本帧还在原地基准上，下一帧由槽位渲染现身
        } else {
          // 蓄力/拉长段：原地可见（仍受 5 万公里视距裁剪）；飞走/星芒段：舰体已"飞走"，隐藏
          s.group.visible = (fx.state === 'engaging' || fx.state === 'launching')
            && s.group.position.length() <= 5e7;
        }
        continue;
      }
      // idle 时也要 update：集结抵达 / 退出后的星芒是在 idle 状态下播放的
      fx.update(dt, speed, null);
      // 与玩家一致：飞走后的闪光段舰体保持隐藏（updateAiShips 每帧会把它设回可见）
      if (fx.active && fx.state === 'flash') s.group.visible = false;
      // 集结抵达：此时舰组位置已是本帧的相机相对坐标，闪光不会落在上一帧
      if (s.rallyJustArrived) {
        s.rallyJustArrived = false;
        fx.exitFlashOnly();
      }
    }
  }

  // ---------------- 状态表
  _state(s) {
    let st = this.states.get(s);
    if (st) return st;
    const len = s.def?.length_m ?? 300;
    const beam = new PhaserBeam({ width: 8, duration: 1.15 });
    beam.setStyle(s.def?.phaser?.beam_style ?? 'continuous');
    beam.setPulse(s.def?.phaser?.pulse);
    beam.setColor(s.def?.phaser?.color ?? (s.def?.role === 'enemy' ? '#ff6b6b' : DEFAULT_PHASER_COLOR));
    this.fx?.scene?.add(beam);
    st = {
      owner: s,
      beam,
      len,
      vel: new Vector3(s.vel?.[0] ?? 0, s.vel?.[1] ?? 0, s.vel?.[2] ?? 0),
      target: null,
      targetCd: Math.random() * 2,
      lastTargetPos: null,
      phaserCd: 1 + Math.random() * 3,
      torpCd: 8 + Math.random() * 10,
      launcherIdx: 0,
      aim: null,
      beamLocal: null,
      beamLen: len,
      beamDir: new Vector3(),   // 光束当前射出方向：从固定发射点按限速转向跟随目标
      wander: null,
      wanderT: 0,
      off: null,
      prevOff: new Vector3(),
      prevQuat: new Quaternion(),
      prevOk: false,
      home: null,
      stallT: 0,
      lastDist: Infinity,
      pursueT: 0,
      phase: 'approach',
      jitter: new Vector3(),
      orbit: null,
    };
    this.states.set(s, st);
    return st;
  }

  _disposeState(s) {
    const st = this.states.get(s);
    this._disposeChargeFx(s);
    if (!st) return;
    this._setTarget(st, null);
    this.fx?.scene?.remove(st.beam);
    this.states.delete(s);
  }

  // ---------------- 左侧 HUD（LCARS 框：驾驶 / 攻击 按钮；支持战役 fleetHud 覆盖）
  _buildHud() {
    const host = document.getElementById('fleet-dock');
    if (!host) return;
    const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
    const CHEV = '<svg width="8" height="11" viewBox="0 0 8 11"><path d="M1.6 1.4 L6.4 5.5 L1.6 9.6" fill="none" stroke="#e6eaff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    const frame = (title, inner, titleW = 64) => `<section class="lcars-frame" style="--fw:200px;--tan:#b3a37d;--title-color:#7f84d6;--title-w:${titleW}px;--elbow-out:16px;--elbow-in-x:20px;--elbow-in-y:26px;--corner-w:26px">`
      + '<div class="f-corner"></div>'
      + `<div class="f-head"><div class="f-corner-sp"></div><div class="f-title">${title}</div><div class="f-fill"></div></div>`
      + `<div class="f-body"><div class="f-rail"></div><div class="f-inner">${inner}</div></div>`
      + '<div class="f-foot"><div class="f-curve"></div><div class="f-bar"></div></div></section>';
    const btn = (attr, label, theme = 'blue', capTheme = 'blue') => `<div class="lcars-btn" ${attr}>`
      + `<div class="btn-cap cap-${capTheme}">${CHEV}</div><div class="btn-spacer a"></div><div class="btn-spacer b"></div>`
      + `<div class="btn-main th-${theme}"><span class="btn-text">${esc(label)}</span></div></div>`;
    const hc = this.fleetHudCfg;
    if (!hc) {
      // 默认面板：驾驶 / 攻击两个 LCARS 框；只有存在编队时才显示
      host.style.display = 'none';
      const drive = [
        btn('data-drive="follow"', '跟随'),
        btn('data-drive="hold"', '驻留'),
        btn('data-drive="free"', '自由'),
        '<div class="fh-slider"><input type="range" id="fh-order" min="0" max="100" step="1" value="50" title="我在编队中的前后位置" /><span id="fh-order-label">居中</span></div>',
        '<div class="fh-slider"><input type="range" id="fh-atkrange" min="0" max="100" step="1" value="6" title="编队攻击范围（最大 288 km）：范围内自动索敌/攻击/环绕，出范围不攻击" /><span id="fh-atkrange-label">18 km</span></div>',
        btn('type="button" id="fh-range"', '无限制', 'gray', 'gray'),
        `<div class="fh-pair"><input type="range" id="fh-rows" min="1" max="${FORM_LAYERS_MAX}" step="1" value="2" title="阵型厚度（层）" /><input type="range" id="fh-cols" min="1" max="${FORM_COLS_MAX}" step="1" value="3" title="阵型宽度（列）" /></div>`,
        `<div class="fh-slider fh-thin"><input type="range" id="fh-spacing" min="${Math.round(FORM_SPACING_MIN * 100)}" max="${Math.round(FORM_SPACING_MAX * 100)}" step="5" value="${Math.round(FORM_SPACING_DEFAULT * 100)}" title="舰队间距倍率" /><span id="fh-spacing-label">1.0×</span></div>`,
        `<div class="fh-slider fh-thin"><input type="range" id="fh-scatter" min="0" max="100" step="5" value="${Math.round(FORM_SCATTER_DEFAULT * 100)}" title="舰队零散度：越大排列越松散随机" /><span id="fh-scatter-label">${Math.round(FORM_SCATTER_DEFAULT * 100)}%</span></div>`,
      ].join('');
      const attack = [
        btn('data-atk="hold"', '禁火', 'red', 'red'),
        btn('data-atk="guard"', '固守', 'red', 'red'),
        btn('data-atk="aim"', '随队', 'blue', 'blue'),
        btn('data-atk="pursue"', '追击', 'blue', 'blue'),
        btn('data-atk="focus"', '集火', 'gold', 'gold'),
        btn('data-atk="orbit"', '环绕', 'gold', 'gold'),
      ].join('');
      host.innerHTML = frame('驾驶', `<div class="btn-list">${drive}</div>`, 64)
        + frame('攻击', `<div class="btn-list">${attack}</div>`, 64);
      return;
    }
    const show = new Set(Array.isArray(hc.show)
      ? hc.show
      : ['drive', 'attack', 'leader', 'attackRange', 'range', 'formation', 'hudButtons']);
    const hideBtns = new Set(Array.isArray(hc.hideButtons) ? hc.hideButtons : []);
    const lbl = (path, def) => esc(hc.labels?.[path] ?? def);
    const titleDrive = esc(hc.titles?.drive ?? hc.driveTitle ?? '驾驶');
    const titleAtk = esc(hc.titles?.attack ?? hc.attackTitle ?? '攻击');
    let html = hc.title ? frame(esc(hc.title), '', 150) : '';
    // 驾驶框
    const driveBtns = [
      ['follow', lbl('drive.follow', '跟随')],
      ['hold', lbl('drive.hold', '驻留')],
      ['free', lbl('drive.free', '自由')],
    ].filter(([k]) => !hideBtns.has(`drive.${k}`));
    const driveParts = [];
    if (show.has('hudButtons') || show.has('drive')) {
      for (const [k, t] of driveBtns) driveParts.push(btn(`data-drive="${k}"`, t));
    }
    if (show.has('leader')) {
      driveParts.push(`<div class="fh-slider"><input type="range" id="fh-order" min="0" max="100" step="1" value="50" title="我在编队中的前后位置" /><span id="fh-order-label">居中</span></div>`);
    }
    if (show.has('attackRange')) {
      driveParts.push(`<div class="fh-slider"><input type="range" id="fh-atkrange" min="0" max="100" step="1" value="6" title="编队攻击范围（最大 288 km）：范围内自动索敌/攻击/环绕，出范围不攻击" /><span id="fh-atkrange-label">18 km</span></div>`);
    }
    if (show.has('range')) {
      driveParts.push(btn('type="button" id="fh-range"', lbl('range', '无限制'), 'gray', 'gray'));
    }
    if (show.has('formation')) {
      driveParts.push(`<div class="fh-pair"><input type="range" id="fh-rows" min="1" max="${FORM_LAYERS_MAX}" step="1" value="2" title="阵型厚度（层）" /><input type="range" id="fh-cols" min="1" max="${FORM_COLS_MAX}" step="1" value="3" title="阵型宽度（列）" /></div>`);
      driveParts.push(`<div class="fh-slider fh-thin"><input type="range" id="fh-spacing" min="${Math.round(FORM_SPACING_MIN * 100)}" max="${Math.round(FORM_SPACING_MAX * 100)}" step="5" value="${Math.round(FORM_SPACING_DEFAULT * 100)}" title="舰队间距倍率" /><span id="fh-spacing-label">1.0×</span></div>`);
      driveParts.push(`<div class="fh-slider fh-thin"><input type="range" id="fh-scatter" min="0" max="100" step="5" value="${Math.round(FORM_SCATTER_DEFAULT * 100)}" title="舰队零散度：越大排列越松散随机" /><span id="fh-scatter-label">${Math.round(FORM_SCATTER_DEFAULT * 100)}%</span></div>`);
    }
    if (driveParts.length) html += frame(titleDrive, `<div class="btn-list">${driveParts.join('')}</div>`, 64);
    // 攻击框
    if (show.has('attack')) {
      const atkBtns = [
        ['hold', lbl('attack.hold', '禁火')],
        ['guard', lbl('attack.guard', '固守')],
        ['aim', lbl('attack.aim', '随队')],
        ['pursue', lbl('attack.pursue', '追击')],
        ['focus', lbl('attack.focus', '集火')],
        ['orbit', lbl('attack.orbit', '环绕')],
      ].filter(([k]) => !hideBtns.has(`attack.${k}`));
      if (atkBtns.length) {
        html += frame(titleAtk, `<div class="btn-list">${atkBtns.map(([k, t]) => btn(`data-atk="${k}"`, t)).join('')}</div>`, 64);
      }
    }
    // 战役自定义信息行（信息行在前，note 在最后，顺序与 _renderHud 的令牌替换一致）
    const lines = [
      ...(Array.isArray(hc.lines) ? hc.lines : []),
      ...(hc.note ? [hc.note] : []),
    ];
    if (lines.length) {
      let ex = '<div class="fh-extra">';
      lines.forEach((ln, i) => {
        const label = typeof ln === 'string' ? '' : String(ln?.label ?? '');
        const value = typeof ln === 'string' ? ln : String(ln?.value ?? '');
        ex += `<div class="fh-extra-line"><span>${esc(label)}</span><b data-fh-line="${i}">${esc(value)}</b></div>`;
      });
      ex += '</div>';
      html += frame('信息', ex, 64);
    }
    // 战役自定义动作按钮
    const actions = Array.isArray(hc.buttons) ? hc.buttons : [];
    if (actions.length) {
      html += frame('操作', '<div class="fh-actions">'
        + actions.map((b) => `<button type="button" data-fh-action="${esc(b.id)}">${esc(b.label ?? b.id)}</button>`).join('') + '</div>', 64);
    }
    host.innerHTML = html || frame('—', '', 64);
  }

  _bindHud() {
    const host = document.getElementById('fleet-dock');
    if (host && !host._fhActionBound) {
      host._fhActionBound = true;
      host.addEventListener('click', (e) => {
        const b = e.target?.closest?.('[data-fh-action]');
        if (b) this.fleetHudAction?.(b.dataset.fhAction);
      });
    }
    for (const b of document.querySelectorAll('#fleet-dock [data-drive]')) {
      b.addEventListener('click', () => this.setDriveMode(b.dataset.drive));
    }
    const order = document.getElementById('fh-order');
    order?.addEventListener('input', () => this.setLeaderPos(Number(order.value) / 100));
    const atkRange = document.getElementById('fh-atkrange');
    atkRange?.addEventListener('input', () => this.setAttackRangeFrac(Number(atkRange.value) / 100));
    const rows = document.getElementById('fh-rows');
    rows?.addEventListener('input', () => this.setFormRows(Number(rows.value)));
    const cols = document.getElementById('fh-cols');
    cols?.addEventListener('input', () => this.setFormCols(Number(cols.value)));
    const spacing = document.getElementById('fh-spacing');
    spacing?.addEventListener('input', () => this.setFormSpacing(Number(spacing.value) / 100));
    const scatter = document.getElementById('fh-scatter');
    scatter?.addEventListener('input', () => this.setFormScatter(Number(scatter.value) / 100));
    document.getElementById('fh-range')?.addEventListener('click', () => this.cycleRange());
    for (const b of document.querySelectorAll('#fleet-dock [data-atk]')) {
      b.addEventListener('click', () => this.setAttackMode(b.dataset.atk));
    }
    this._renderHud();
  }

  _renderHud() {
    // 只有存在「玩家编队」时才显示左侧舰队面板；默认/解散后隐藏
    const host = document.getElementById('fleet-dock');
    const hasFleet = this.aiShips.some((s) => s && !s.dead && s.playerFleet);
    const showAlways = this.fleetHudCfg?.alwaysVisible === true;
    if (host) host.style.display = (hasFleet || showAlways) ? '' : 'none';
    if (!hasFleet && !showAlways) return;
    for (const b of document.querySelectorAll('#fleet-dock [data-drive]')) {
      b.classList.toggle('on', b.dataset.drive === this.playerFleet.driveMode);
    }
    const order = document.getElementById('fh-order');
    const orderLabel = document.getElementById('fh-order-label');
    if (order) {
      order.value = String(Math.round(this.playerFleet.leaderPos * 100));
      const v = this.playerFleet.leaderPos;
      if (orderLabel) orderLabel.textContent = v < 0.15 ? '队首' : (v > 0.85 ? '队尾' : (Math.abs(v - 0.5) < 0.12 ? '居中' : `${Math.round(v * 100)}%`));
    }
    const atkRange = document.getElementById('fh-atkrange');
    const atkRangeLabel = document.getElementById('fh-atkrange-label');
    if (atkRange) {
      atkRange.value = String(Math.round(clamp((this.playerFleet.attackRange_m ?? 0) / FLEET_ATTACK_RANGE_MAX, 0, 1) * 100));
      if (atkRangeLabel) {
        const r = this.playerFleet.attackRange_m ?? 0;
        atkRangeLabel.textContent = r <= 0 ? '不限' : `${(r / 1000).toFixed(r >= 10e3 ? 0 : 1)} km`;
      }
    }
    const rows = document.getElementById('fh-rows');
    if (rows) rows.value = String(this.playerFleet.rows);
    const cols = document.getElementById('fh-cols');
    if (cols) cols.value = String(this.playerFleet.cols);
    const spacing = document.getElementById('fh-spacing');
    if (spacing) {
      const sp = this.playerFleet.spacing ?? 1;
      spacing.value = String(Math.round(sp * 100));
      const lbl = document.getElementById('fh-spacing-label');
      if (lbl) lbl.textContent = `${sp.toFixed(1)}×`;
    }
    const scatter = document.getElementById('fh-scatter');
    if (scatter) {
      const sc = this.playerFleet.scatter ?? 0;
      scatter.value = String(Math.round(sc * 100));
      const lbl = document.getElementById('fh-scatter-label');
      if (lbl) lbl.textContent = `${Math.round(sc * 100)}%`;
    }
    const rangeBtn = document.getElementById('fh-range');
    if (rangeBtn) {
      const r = this.playerFleet.range_m;
      rangeBtn.textContent = r <= 0 ? '无限制' : (r >= 1000e3 ? `${r / 1000} km` : `${Math.round(r / 1000)} km`);
      rangeBtn.disabled = this.playerFleet.driveMode !== DRIVE_MODE.FREE;
    }
    for (const b of document.querySelectorAll('#fleet-dock [data-atk]')) {
      b.classList.toggle('on', b.dataset.atk === this.playerFleet.attackMode);
    }
    const cnt = document.getElementById('fh-fleet-count');
    const fleetN = this.aiShips.filter((s) => s && !s.dead && s.playerFleet).length;
    if (cnt) cnt.textContent = String(fleetN);
    // 战役自定义信息行 / 副标题：支持令牌 {count} {flagship} {driveMode} {attackMode} {rows} {cols} {attackRange}
    const hc = this.fleetHudCfg;
    if (hc && (Array.isArray(hc.lines) || hc.note)) {
      const p = this.getPlayer?.();
      const tok = {
        count: String(fleetN),
        flagship: p?.name ?? p?.def?.shortName ?? '—',
        driveMode: this.playerFleet.driveMode,
        attackMode: this.playerFleet.attackMode,
        rows: String(this.playerFleet.rows),
        cols: String(this.playerFleet.cols),
        attackRange: (this.playerFleet.attackRange_m ?? 0) <= 0 ? '∞' : `${Math.round(this.playerFleet.attackRange_m / 1000)} km`,
        campaign: hc.campaignName ?? '',
      };
      const lines = [
        ...(Array.isArray(hc.lines) ? hc.lines.map((ln) => (typeof ln === 'string' ? ln : String(ln?.value ?? ''))) : []),
        ...(hc.note ? [String(hc.note)] : []),
      ];
      lines.forEach((tpl, i) => {
        const el = document.querySelector(`#fleet-dock [data-fh-line="${i}"]`);
        if (!el) return;
        el.textContent = tpl.replace(/\{(\w+)\}/g, (m, k) => (tok[k] ?? m));
      });
    }
  }

  // ---------------- 星图：选舰 + 集结
  _bindStarmap() {
    // 语言切换后由 main.js 的 onLangChange 调用，刷新集结面板内的中英文案
    window.__refreshFleetRally = () => { try { this._refreshRallyList(); } catch { /* 面板未显示 */ } };
    document.getElementById('sm-fleet-sel')?.addEventListener('click', () => {
      this.selecting = !this.selecting;
      if (!this.selecting) this.selected.clear();
      this._renderHud();
      this._refreshRallyList();
    });
    document.getElementById('sm-fleet-go')?.addEventListener('click', () => {
      // 星图只负责「手动选舰后集结」；按数量快速集结走顶栏数字菜单
      if (!this.selected.size) {
        this.onBanner(L('星图里请先点「选舰」手动选择要集结的友舰', 'Use "Select" on the map to pick ships to rally'));
        return;
      }
      this.startRally(this.aiShips.filter((s) => this.selected.has(s.id)));
      this._refreshRallyList();
    });
  }

  _refreshRallyList() {
    const selBtn = document.getElementById('sm-fleet-sel');
    if (selBtn) {
      selBtn.classList.toggle('on', this.selecting);
      selBtn.textContent = this.selecting ? L('选舰中', 'Picking') : L('选舰', 'Pick');
    }
    const info = document.getElementById('sm-fleet-info');
    if (info) info.textContent = this.selected.size ? L(`已选 ${this.selected.size} 艘`, `${this.selected.size} selected`) : L('未选舰船', 'No ship selected');
    const list = document.getElementById('sm-fleet-list');
    if (list) {
      list.innerHTML = '';
      const ships = this.aiShips.filter((s) => this.selected.has(s.id));
      if (!ships.length) {
        const d = document.createElement('div');
        d.className = 'sm-empty';
        d.textContent = L('在星图上点选要集结的友舰', 'Click friendly ships on the map to rally');
        list.appendChild(d);
      }
      for (const s of ships) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'sm-ship-row on';
        const nm = document.createElement('b');
        nm.textContent = s.short;
        const ds = document.createElement('span');
        ds.textContent = s.dockedTo ? L('对接中', 'Docked') : L('在航', 'Underway');
        b.append(nm, ds);
        b.addEventListener('click', () => this.toggleShip(s.id));
        list.appendChild(b);
      }
    }
  }
}
