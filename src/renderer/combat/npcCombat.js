// 敌舰 AI：发现友舰/玩家后缓慢接近，相位炮为主武器，间歇发射单发鱼雷。
//
// 设计约束（来自场景编辑器需求）：
//   - 约 6000 m 内检测到友舰才主动攻击；超出 9000 m 放弃追击。
//   - 接近速度刻意放慢（默认 420 m/s），保证玩家能看清完整船体外形。
//   - 相位炮为主武器；鱼雷有较长独立冷却，不可持续连发。
//   - 只接管 enemy 单位；友舰 AI 保持原有轨道/巡逻/停靠逻辑。
import { Vector3, Quaternion, Matrix4, Euler } from 'three';
import { CONFIG } from '../../shared/config.js';
import { smoothTurnTowards } from '../../shared/smoothTurn.js';
import { PhaserBeam, extendBeamEnd, phaserBeamDuration } from './phaserBeam.js';
import { shieldsOverlap } from './shieldOverlap.js';
import { captureShieldAimLocal, resolveShieldAimLocal } from './shieldAimLock.js';
import { nearestHullSurfacePoint } from '../ship/hullSurfacePoints.js';
import { TorpedoPool, closestPointOnEllipsoid, torpedoInterceptPoint, DEFAULT_TORPEDO_COLOR } from './photonTorpedo.js';
import { ExplosionPool } from './explosionFx.js';
import { getPhaserHitFlashFx } from './phaserImpactFx.js';
import { bodyGamePos } from '../../shared/scenario/scenario.js';
import { dPos, distP, relIn, moveBy, setRel, vsub } from '../../shared/coord.js';
import { allowFire, playWeapon } from './fireAudio.js';
import { PhaserBalls } from './effects.js';
import {
  targetAngleOnRing, ringRadiusAt, halfSpreadAngle, slideAngle,
} from './phaserRing.js';

const _f = new Vector3();
const _u = new Vector3();
const _r = new Vector3();
const _m = new Matrix4();
// 持续光束每帧重新锚定用的临时向量
const _bp = new Vector3();
const _bf = new Vector3();
const _bt = new Vector3();
const _btHit = new Vector3();    // 护盾表面命中点（视觉光柱终点延伸前的基准）
const _slewDes = new Vector3();  // 期望方向（用于限速转向）
const _imp = new Vector3();      // AI 光束命中爆炸落点（复用，避免逐帧分配）

const _q = new Quaternion();
const _vv = new Vector3();
const _sep = new Vector3();    // 同阵营软分离期望速度
const _sepCands = [];          // 空间网格邻居查询缓冲
const SEP_GAIN = 300;          // 软分离最大排斥速度（m/s）

// 「同一行星系统」判定：场景里同时存在太阳系 / 巴久等天体，AI 舰只应在相机当前锚点所在系统内交战。
// 1e12 m（约 6.7 AU）远大于一个行星系统、又远小于星系间距（~1e17 m），足够区分。
// 若不做这个剔除，远系舰会用当前锚点渲染，产生几亿公里长的「没有来源也没有命中点」的光束。
const SYSTEM_RADIUS_M = 1e12;
const SYSTEM_RADIUS_SQ = SYSTEM_RADIUS_M * SYSTEM_RADIUS_M;
function sameAnchor(pos, cam) {
  if (!cam) return true;
  const dx = pos[0] - cam.ax;
  const dy = pos[1] - cam.ay;
  const dz = pos[2] - cam.az;
  return dx * dx + dy * dy + dz * dz < SYSTEM_RADIUS_SQ;
}

function faceQuat(pos, target, upHint = [0, 1, 0]) {
  _f.set(target[0] - pos[0], target[1] - pos[1], target[2] - pos[2]);
  if (_f.lengthSq() < 1e-12) _f.set(0, 0, 1);
  _f.normalize();
  _u.set(upHint[0], upHint[1], upHint[2]);
  if (Math.abs(_u.dot(_f)) > 0.995) _u.set(0, 0, 1);
  _r.crossVectors(_u, _f).normalize();
  _u.crossVectors(_f, _r).normalize();
  return new Quaternion().setFromRotationMatrix(_m.makeBasis(_r, _u, _f));
}

const dist3 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const norm3 = (v) => {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
};

export class NpcCombat {
  constructor({
    scene, camera, fx, aiShips, audio, getPlayer, getCamWorld, getCamRender,
    damageShip, damagePlayer, hitShield, shieldBeamHit, onBanner, spatialGrid, shieldAlive,
  }) {
    this.scene = scene;
    this.camera = camera;
    this.fx = fx;
    this.audio = audio ?? null;      // 与玩家同一套武器音效（音量更小 + 距离衰减）
    this.aiShips = aiShips;
    this._shipSet = new Set(aiShips ?? []);   // 成员集合：热路径 O(1) 查询（每个 AI 步刷新）
    this._spreadAutonomous = new Set();       // 已散开的自主舰队 key（dogfight/fighter 不吃编队阵列，必须自行铺开）
    this.spatialGrid = spatialGrid ?? null;   // 共享空间网格（同阵营软分离用，可缺省）
    this.getPlayer = getPlayer || (() => null);
    this.getCamWorld = getCamWorld || (() => ({ x: 0, y: 0, z: 0 }));
    // 渲染相机帧（锚点+相机小偏移）；缺省时由 getCamWorld 退化合成
    this.getCamRender = getCamRender || (() => {
      const c = this.getCamWorld();
      return { ax: c.x, ay: c.y, az: c.z, x: 0, y: 0, z: 0 };
    });
    this.damageShip = damageShip || (() => {});
    this.damagePlayer = damagePlayer || (() => {});
    this.hitShield = hitShield || (() => {});
    this.shieldBeamHit = shieldBeamHit || (() => {});
    // 目标护盾是否还在（由 CombatSystem 注入）：护盾在时光束止于护盾表面，护盾没了才延伸进舰体
    this.shieldAlive = shieldAlive || null;
    this.onBanner = onBanner || (() => {});
    this.allowFriendlyFire = false;   // 仅调试面板可开：敌舰 AI 也不准误伤同阵营
    // T4: 目标配额。targetQuota 与 fleetAI 共享（main.js 注入引用）；战斗机自身的锁定数单记一张表
    this.targetQuota = null;
    this.fighterQuota = new Map();
    this._pendingFires = [];          // T6: 本 AI 步内想开火的舰，由 updateWeapons 逐帧统一调度
    this.states = new Map();          // enemy ship -> { beam, target, phaserCd, torpCd }
    this.chargeFx = new Map();        // 敌舰 -> 相位炮汇聚球（逐舰独立，惰性创建）
    // 敌舰鱼雷共用一个池（场景坐标 = 相机相对坐标）
    this.torpedoes = new TorpedoPool(12, 40, DEFAULT_TORPEDO_COLOR);
    this.fx.scene.add(this.torpedoes);
    // 与玩家同一套爆炸特效：任何一方鱼雷命中都有火花
    this.boomFx = new ExplosionPool({ parent: this.fx.scene, count: 8 });
    // AI 相位炮命中末端：与玩家同一套连续爆炸 + 浓烟（纯视觉）
    this.impactFx = getPhaserHitFlashFx(this.fx);   // 光束命中爆闪 / 撞击光团
    this.torpedoes.onBurst = (at, dir, vel) => {
      const c = this.getCamRender();
      // 爆炸继承被命中舰的速度：目标高速航行时爆炸跟着舰走，不会留在原地被甩飞
      this.boomFx.burst(at, 20, [c.x, c.y, c.z], vel);
    };
    this.time = 0;
  }

  /** 战役数据化 AI 参数：在默认 CONFIG.aiCombat 基础上覆盖（无战役配置时原样返回） */
  _aiParams(s) {
    const base = CONFIG.aiCombat;
    const F = base.fighter ?? {};
    const D = base.dogfight ?? {};
    const P = s?.campaignAi?.params;
    const dm = s?.def?.aiMode;
    const defMode = dm === 'fighter' ? 'fighter' : (dm === 'dogfight' ? 'dogfight' : 'fixed');
    // T7 伤害取值链：战役 aiProfiles 覆盖（P，下面展开在最后）> ship.json 武器伤害 > CONFIG.aiCombat 默认
    const ph = s?.def?.phaser ?? {};
    const tp = s?.def?.torpedo ?? {};
    const k = base.shipDamageScale ?? 1;
    const shipDmg = {
      phaserShieldDamage: ph.shieldDamage != null ? ph.shieldDamage * k : base.phaserShieldDamage,
      phaserHullDamage: ph.hullDamage != null ? ph.hullDamage * k : base.phaserHullDamage,
      torpedoShieldDamage: tp.shieldDamage != null ? tp.shieldDamage * k : base.torpedoShieldDamage,
      torpedoHullDamage: tp.hullDamage != null ? tp.hullDamage * k : base.torpedoHullDamage,
    };
    // 空间站：武器射程与伤害取 ship.json 的 defense（场景编辑器写入），不在代码里写死
    const defense = s?.def?.kind === 'station' ? s.def.defense : null;
    const stationDmg = defense ? {
      detectRange_m: defense.range_m ?? base.detectRange_m,
      loseRange_m: (defense.range_m ?? base.detectRange_m) * 1.2,
      phaserShieldDamage: defense.phaserDamage ?? base.phaserShieldDamage,
      phaserHullDamage: defense.phaserDamage ?? base.phaserHullDamage,
      torpedoShieldDamage: defense.torpedoDamage ?? base.torpedoShieldDamage,
      torpedoHullDamage: defense.torpedoDamage ?? base.torpedoHullDamage,
    } : {};
    if (!P || !Object.keys(P).length) {
      return { ...base, ...shipDmg, ...stationDmg, fighter: { ...F }, dogfight: { ...D }, mode: defMode };
    }
    const f = { ...F };
    for (const k of ['detectRange_m', 'fireRange_m', 'aimDot', 'passDistance_m', 'egressTime_s', 'egressDist_m',
      'turnRate_rad_s', 'accel_mps2', 'gearIndex', 'slowGearIndex']) {
      if (P[k] != null) f[k] = P[k];
    }
    const d = { ...D };
    for (const k of ['detectRange_m', 'loseRange_m', 'fireRange_m', 'aimDot', 'orbitRadius_m', 'maxSpeed_mps',
      'accel_mps2', 'turnRate_rad_s', 'rollRate_rad_s', 'radialGain', 'weaveAmp_mps', 'weavePeriod_s',
      'retargetCd_s']) {
      if (P[k] != null) d[k] = P[k];
    }
    return {
      ...base, ...shipDmg, ...stationDmg, ...P, fighter: f, dogfight: d,
      mode: (P.mode === 'fighter' || P.mode === 'fixed' || P.mode === 'dogfight') ? P.mode : defMode,
    };
  }

  _initState(s) {
    const len = s.def?.length_m ?? 300;
    const beam = new PhaserBeam({ width: 8, duration: 1.15 });
    beam.setStyle(s.def?.phaser?.beam_style ?? 'continuous');
    beam.setPulse(s.def?.phaser?.pulse);
    beam.setColor(s.def?.phaser?.color ?? '#ff6b6b');
    this.fx.scene.add(beam);
    const st = {
      owner: s,           // 所属舰/空间站，用于按敌友阵营筛选目标
      beam,
      target: null,
      phaserCd: 1.5 + Math.random() * 2,
      torpCd: 6 + Math.random() * 10,
      launcherIdx: 0,
      aim: null,          // 本次光束锁定的目标（视觉跟随用）
      beamLocal: null,    // 本次使用的本地发射点；null = 船头近似
      beamLen: len,
      beamDir: new Vector3(), // 光束当前射出方向：从固定发射点按限速转向跟随目标
      // 战斗机模式状态（aiMode === 'fighter' 时才使用；其余舰仍走原来的定点接近逻辑）
      mode: this._aiParams(s).mode,
      phase: 'approach',  // approach：冲向目标 → attack 触发一轮齐射 → egress：飞远脱离
      phaseT: 0,
      speed: 0,           // 当前沿船头速度（限制在低速脉冲 1–5 档以内）/ 定点模式接近速度标量
      prevTargetKey: null, // 上一轮打过的目标，用于"优先换目标"
      retargetCd: 0,      // 战斗机重选目标冷却（0.8~1.5s）：避免丢目标后每帧随机重选抖动
      // 慢速缠斗模式状态（aiMode === 'dogfight'）：船头即航向，位移严格沿船头，无侧移漂移
      orbitSign: null,    // 脱离段绕行方向（±1，选目标时随机）
      weavePhase: 0,      // 缓慢起伏相位
      dfBreak: false,     // 进击（朝目标）→ 脱离（切向转弯）航段切换
      // 30 Hz 固定步 → 渲染帧位姿插值数据
      prevPos: null,
      prevQuat: null,
      prevOk: false,
      moved: false,
    };
    this.states.set(s, st);
    return st;
  }

  _disposeState(s) {
    this._disposeChargeFx(s);
    const st = this.states.get(s);
    if (!st) return;
    this._setFighterTarget(st, null);
    this.fx.scene.remove(st.beam);
    // 清掉渲染插值位姿：否则舰被销毁后 updateAiShips 仍会读到残留的 renderQuat/renderRelBody
    s.renderRelBody = null;
    s.renderQuat = null;
    this.states.delete(s);
  }

  /** 本 AI 步将改写舰的位姿：记录步前位姿，供 updateWeapons 逐渲染帧插值 */
  _markMoveStart(s, st) {
    if (!st.prevPos) st.prevPos = [0, 0, 0];
    if (!st.prevQuat) st.prevQuat = new Quaternion();
    st.prevPos[0] = s.pos[0];
    st.prevPos[1] = s.pos[1];
    st.prevPos[2] = s.pos[2];
    // 高精度 rel 快照：渲染插值用它（不用量化 pos 反推）
    st.prevRel = s.relBody ? s.relBody.slice() : null;
    st.prevCenter = s.center ? s.center.slice() : null;
    st.prevQuat.copy(s.quat);
    st.prevOk = true;
    st.moved = true;
  }

  /** T4: 战斗机目标配额上限（按目标舰级）：≥500→5 / ≥250→3 / 其余→2 */
  _quotaLimitOf(ship) {
    const len = ship?.def?.length_m ?? 0;
    return len >= 500 ? 5 : (len >= 250 ? 3 : 2);
  }

  /** 统一写 st.target：同步维护 fighterQuota 计数（仅 kind==='ship'） */
  _setFighterTarget(st, next) {
    const old = st.target;
    const oldId = old?.type === 'ship' ? old.ship?.id : null;
    const newId = next?.type === 'ship' ? next.ship?.id : null;
    if (oldId !== newId) {
      if (oldId != null) {
        const c = (this.fighterQuota.get(oldId) ?? 1) - 1;
        if (c > 0) this.fighterQuota.set(oldId, c); else this.fighterQuota.delete(oldId);
      }
      if (newId != null) this.fighterQuota.set(newId, (this.fighterQuota.get(newId) ?? 0) + 1);
    }
    // 换目标时取消正在进行的充能：重新瞄准新目标要重新走一遍充能
    const oldKey = old ? (old.type === 'player' ? 'player' : `ship:${old.ship?.id}`) : '';
    const newKey = next ? (next.type === 'player' ? 'player' : `ship:${next.ship?.id}`) : '';
    if (oldKey !== newKey && st.charge) {
      st.charge.soundStop?.();
      st.charge = null;
      const fx = st.owner ? this.chargeFx.get(st.owner) : null;
      if (fx) fx.balls.visible = false;
    }
    st.target = next;
  }

  /** 某目标上已锁定的攻击者总数（共享配额表 + 战斗机自身计数） */
  _quotaUsed(id) {
    return (this.targetQuota?.get(id) ?? 0) + (this.fighterQuota.get(id) ?? 0);
  }

  _validShipTarget(ship, attacker) {
    if (!ship || ship.dead || !this._shipSet.has(ship)) return false;
    // 敌对方（enemy）攻击非敌方目标；友方（空间站等）只攻击敌方目标
    const hostile = attacker?.def?.role === 'enemy';
    return hostile ? ship.def?.role !== 'enemy' : ship.def?.role === 'enemy';
  }

  _validTarget(st, player) {
    if (!st.target) return false;
    const owner = st.owner;
    if (st.target.type === 'player') {
      // 只有敌方单位（含敌方空间站）打玩家；友方空间站绝不向玩家开火
      if (owner?.def?.role !== 'enemy') return false;
      // 曲速巡逻舰不把曲速中的玩家当交战目标：保持巡逻曲速巡航，不停机减速
      if (owner?.patrol && player?.warp) return false;
      // stealth = 玩家隐形中：敌舰看不到，目标立即失效
      return !!player && player.alive !== false && player.pos && !player.stealth;
    }
    return this._validShipTarget(st.target.ship, owner);
  }

  _targetPos(st, player) {
    if (st.target?.type === 'player') return player?.pos ?? null;
    return st.target?.ship?.pos ?? null;
  }

  /** 目标实体（玩家包装或 AI 舰），供高精度坐标工具用 */
  _targetEnt(st, player) {
    return st.target?.type === 'player' ? player : (st.target?.ship ?? null);
  }

  /** s→目标 的精确位移向量（rel 空间小量；远星系绝对相减会量化成 64 m~131 km 台阶） */
  _toTarget(s, st, player) {
    const te = this._targetEnt(st, player);
    return te?.pos ? dPos(te, s) : null;
  }

  /** 当地“上”方向（行星径向）：用 rel 小量算，远星系不量化 */
  _upHint(s) {
    const near = s.bodyKey ? bodyGamePos(s.bodyKey) : null;
    if (!near) return [0, 1, 0];
    const r = relIn(s, near);
    const l = Math.hypot(r[0], r[1], r[2]);
    return l > 1e-6 ? [r[0] / l, r[1] / l, r[2] / l] : [0, 1, 0];
  }

  /**
   * 目标的护盾椭球（场景 = 相机相对坐标）：中心 + 姿态 + 三个半轴。
   * 玩家与 AI 舰走同一套 ship.json 护盾标记，取不到时返回 null。
   */
  /** 目标护盾是否仍存在（缺省无回调时返回 false，保持旧行为） */
  _shieldAliveOf(t) {
    return this.shieldAlive ? !!this.shieldAlive(t) : false;
  }

  /** 目标的相机相对位姿 + 模型根组（舰体表面预采样点挂在根组 userData 上） */
  _targetPose(t, camWorld, player) {
    const isPlayer = t?.type === 'player';
    const src = isPlayer ? player : t?.ship;
    const pos = src?.pos;
    const q = src?.quat;
    const def = src?.def;
    if (!pos || !q || !def) return null;
    const origin = (src.center && src.relBody)
      ? new Vector3(
        (src.center[0] - camWorld.ax) + src.relBody[0] - camWorld.x,
        (src.center[1] - camWorld.ay) + src.relBody[1] - camWorld.y,
        (src.center[2] - camWorld.az) + src.relBody[2] - camWorld.z,
      )
      : new Vector3(
        (pos[0] - camWorld.ax) - camWorld.x,
        (pos[1] - camWorld.ay) - camWorld.y,
        (pos[2] - camWorld.az) - camWorld.z,
      );
    const root = isPlayer ? (player?.group ?? null) : (t?.ship?.group ?? null);
    return { origin, q, def, root };
  }

  _targetShield(t, camWorld, player) {
    const pose = this._targetPose(t, camWorld, player);
    if (!pose) return null;
    const sh = pose.def.shield ?? {};
    const center = pose.origin.clone()
      .add(new Vector3(...(sh.center ?? [0, 0, 0])).applyQuaternion(pose.q));
    return { center, q: pose.q, r: sh.radius ?? [1, 1, 1] };
  }

  _shipShieldCamRel(s, shipPos) {
    const sh = s?.def?.shield;
    if (!sh || !shipPos) return null;
    const center = new Vector3(...(sh.center ?? [0, 0, 0]))
      .applyQuaternion(s.quat).add(shipPos);
    return { center, q: s.quat, r: sh.radius ?? [1, 1, 1] };
  }

  /** 当前是否应改打舰体表面预采样点：目标护盾掉了，或双方护盾椭球范围相交 */
  _shouldHullAim(s, shooterPos, target, camWorld, player) {
    if (!this._shieldAliveOf(target)) return true;
    const a = this._shipShieldCamRel(s, shooterPos);
    const b = this._targetShield(target, camWorld, player);
    return !!(a && b && shieldsOverlap(a, b));
  }

  _shipCamRel(s, camWorld) {
    if (s.center && s.relBody) {
      return new Vector3(
        (s.center[0] - camWorld.ax) + s.relBody[0] - camWorld.x,
        (s.center[1] - camWorld.ay) + s.relBody[1] - camWorld.y,
        (s.center[2] - camWorld.az) + s.relBody[2] - camWorld.z,
      );
    }
    return new Vector3(
      (s.pos[0] - camWorld.ax) - camWorld.x,
      (s.pos[1] - camWorld.ay) - camWorld.y,
      (s.pos[2] - camWorld.az) - camWorld.z,
    );
  }

  /** 按模式取瞄准点：hullAim = 离 from 最近的舰体预采样点；否则护盾椭球最近点 */
  _targetAimPoint(hullAim, shooter, from, target, camWorld, player) {
    const pose = this._targetPose(target, camWorld, player);
    if (hullAim) {
      if (pose?.root) {
        return nearestHullSurfacePoint(pose.root, from, pose.origin, pose.q, new Vector3());
      }
    }
    const e = this._targetShield(target, camWorld, player);
    return e ? closestPointOnEllipsoid(from, e.center, e.q, e.r, new Vector3()) : null;
  }

  // ---------------- 战斗机模式（aiMode = 'fighter'）
  // 与"定点"模式的差别：自主在 50 km 内搜索目标，随机挑选（优先换掉刚打过的），
  // 平滑转向冲向目标，进入射程且船头对准后打出一轮全部武器，然后飞远脱离，
  // 再随机挑下一个目标；全程速度限制在低速脉冲 1–5 档、转向有角速度上限。

  _targetKey(t) {
    return t?.type === 'player' ? 'player' : (t?.ship?.id ?? '?');
  }

  /** 50 km 内随机挑选敌对目标；若有多个则优先换掉刚打过的那个 */
  _pickFighterTarget(s, player) {
    const F = this._aiParams(s).fighter ?? {};
    const range = F.detectRange_m ?? 50000;
    const cands = [];
    if (s.def?.role === 'enemy' && player?.pos && player.alive !== false && !player.stealth) {
      const d = distP(s, player);
      if (d <= range) cands.push({ type: 'player', d });
    }
    for (const o of this.aiShips) {
      if (o === s || !this._validShipTarget(o, s)) continue;
      // T4: 配额已满的目标不进候选（与 fleetAI 共享同一张配额表）
      if (this._quotaUsed(o.id) >= this._quotaLimitOf(o)) continue;
      const d = distP(s, o);
      if (d <= range) cands.push({ type: 'ship', ship: o, d });
    }
    if (!cands.length) return null;
    const st = this.states.get(s);
    const prev = st?.prevTargetKey;
    const fresh = prev ? cands.filter((c) => this._targetKey(c) !== prev) : cands;
    const pool = fresh.length ? fresh : cands;   // 只剩刚打过的那个就继续打它
    return pool[Math.floor(Math.random() * pool.length)];
  }

  /** 以受限制的角速度把船头平滑转向前方（dirArr 为场景系单位向量） */
  _steerFighter(s, dirArr, dt, upHint) {
    const F = this._aiParams(s).fighter ?? {};
    // faceQuat 只用方向差：直接传单位方向（避免 s.pos+dir*1000 在远星系被量化）
    const desired = faceQuat([0, 0, 0], dirArr, upHint);
    smoothTurnTowards(s, '_turnVel', s.quat, desired, F.turnRate_rad_s ?? 1.9, dt, { tauUp: 0.32, tauDown: 0.28 });
  }

  /** 沿当前船头前进：速度在低速脉冲档位之间平滑收敛（大角度转向时自动降档） */
  _flyFighter(s, st, dt, aimDot, hold = false) {
    const F = this._aiParams(s).fighter ?? {};
    const speeds = CONFIG.rcsGear?.speeds_mps ?? [80, 120, 180, 300, 460];
    const cruise = Math.min(speeds.length - 1, Math.max(0, F.gearIndex ?? 5));
    const slow = Math.min(speeds.length - 1, Math.max(0, F.slowGearIndex ?? 3));
    const target = hold ? 0 : (aimDot != null && aimDot < 0.9 ? speeds[slow] : speeds[cruise]);
    const acc = (F.accel_mps2 ?? 150) * dt;
    st.speed = st.speed ?? 0;
    st.speed = st.speed < target ? Math.min(target, st.speed + acc) : Math.max(target, st.speed - acc);
    const fwd = _f.set(0, 0, 1).applyQuaternion(s.quat);
    moveBy(s, fwd.x * st.speed * dt, fwd.y * st.speed * dt, fwd.z * st.speed * dt);
    s.vel = [fwd.x * st.speed, fwd.y * st.speed, fwd.z * st.speed];
    // 记录 AI 主动机动分量：玩家的速度同步只跟轨道/惯性速度，不跟随这部分
    s.aiVel = [s.vel[0], s.vel[1], s.vel[2]];
  }

  _updateFighter(s, st, dt, camWorld, player) {
    this._markMoveStart(s, st);
    const F = this._aiParams(s).fighter ?? {};
    const range = F.detectRange_m ?? 50000;
    st.phaseT = (st.phaseT ?? 0) + dt;
    st.phaserCd -= dt;
    st.torpCd -= dt;
    st.retargetCd = Math.max(0, (st.retargetCd ?? 0) - dt);

    if (!this._validTarget(st, player)) this._setFighterTarget(st, null);
    if (st.target) {
      const tv = this._toTarget(s, st, player);
      if (!tv || Math.hypot(tv[0], tv[1], tv[2]) > range) this._setFighterTarget(st, null);
    }
    // 丢目标后加冷却再重选，避免在两个等距目标之间每帧随机摆头
    if (!st.target && st.retargetCd <= 0) {
      this._setFighterTarget(st, this._pickFighterTarget(s, player));
      st.retargetCd = 0.8 + Math.random() * 0.7;
    }
    const toT = this._toTarget(s, st, player);
    const upHint = this._upHint(s);

    // 没有目标：平滑减速到悬停（不瞬停、不原地打转，也不会一直飞离星系）
    if (!toT) {
      this._flyFighter(s, st, dt, 1, true);
      s.engaged = true;     // 仍由 AI 接管移动，避免被轨道逻辑瞬间拉回
      return;
    }

    const dist = Math.hypot(toT[0], toT[1], toT[2]);

    if (st.phase === 'egress') {
      // 飞远：船头朝目标的反方向
      const away = norm3([-toT[0], -toT[1], -toT[2]]);
      this._steerFighter(s, away, dt, upHint);
      const fwd = _u.set(0, 0, 1).applyQuaternion(s.quat);
      const aimDot = fwd.x * away[0] + fwd.y * away[1] + fwd.z * away[2];
      this._flyFighter(s, st, dt, aimDot);
      s.engaged = true;
      if (st.phaseT >= (F.egressTime_s ?? 6) || dist >= (F.egressDist_m ?? 15000)) {
        st.prevTargetKey = this._targetKey(st.target);
        st.phase = 'approach';
        st.phaseT = 0;
        this._setFighterTarget(st, null);   // 下一帧随机选新目标
        st.retargetCd = 0;  // 脱离结束立刻允许挑选新目标
      }
      return;
    }

    // approach：对准并冲向目标，期间一直开火；冲到 passDistance 以内才允许转弯脱离
    const to = norm3(toT);
    // T3 同阵营软分离：与友机/友舰过近时把分离速度混入转向方向，避免全叠在目标附近
    let steerDir = to;
    if (this.spatialGrid) {
      this._separationVel(s, _sep);
      if (_sep.lengthSq() > 1) {
        const mx = to[0] + _sep.x / 220;
        const my = to[1] + _sep.y / 220;
        const mz = to[2] + _sep.z / 220;
        const ml = Math.hypot(mx, my, mz) || 1;
        steerDir = [mx / ml, my / ml, mz / ml];
      }
    }
    this._steerFighter(s, steerDir, dt, upHint);
    const fwd = _u.set(0, 0, 1).applyQuaternion(s.quat);
    const aimDot = fwd.x * to[0] + fwd.y * to[1] + fwd.z * to[2];
    this._flyFighter(s, st, dt, aimDot);
    s.engaged = true;

    // 进入射程且船头对准 → 持续开火（相位炮/鱼雷各自按冷却节奏，不再只打一轮）
    // 正在充能时不再重复排队：否则充能会被反复重置（永远打不出光束，音效却一直响）
    if (!st.charge && dist <= (F.fireRange_m ?? 9000) && aimDot >= (F.aimDot ?? 0.96)
      && (st.phaserCd <= 0 || st.torpCd <= 0)) {
      // 真正开火交给 update 里的统一调度（错开 220 ms、轮转）
      st.pendingFirePos = this._targetPos(st, player);
    }

    // 必须飞到极近距离（默认 200 m）才掉头脱离，避免远距离放一枪就跑
    st.lastDist = dist;
    // T3.4 脱离距离自适应：至少 max(200, 目标舰长)，同目标攻击者 ≥3 时再 ×1.5 分层
    const tLen = st.target?.type === 'player'
      ? (player?.def?.length_m ?? 300)
      : (st.target?.ship?.def?.length_m ?? 300);
    const attackers = this._targetAttackers(st.target);
    const passDist = Math.max(F.passDistance_m ?? 200, tLen) * (attackers >= 3 ? 1.5 : 1);
    if (dist <= passDist) {
      st.phase = 'egress';
      st.phaseT = 0;
    }
  }

  // ---------------- 慢速缠斗模式（aiMode = 'dogfight'）
  // 铁律：船头即航向——机头限速转向期望运动方向（目标球面速度场：径向 + 切向 + 上下起伏），
  // 位移严格沿船头前进；大角度转向自动降档慢速转过来，严禁原 6DOF 侧移/漂移。
  // 船体可绕自身船头轴缓慢滚转（不改变机头指向）；进入射程且机头大致对准后开火。

  /**
   * 编队里设成 dogfight/fighter 的舰已交给 npcCombat 自主驱动（不走 fleetAI 阵型槽位）。
   * 但它们的固定部署点常常完全重合：若不铺开，屏幕上只会看到一艘（其余全部叠在同一点），
   * 而且同点软分离的 d2<1e-6 分支也会跳过。这里在首次接管时按舰队成员一次性铺开到锚点周围：
   *  - 多球壳 Fibonacci 均匀分布，同壳相邻间距远大于最大舰长，避免开局叠在一起；
   *  - 半径 16 km（大约 32 km 编队直径），40 艘船能明显散开又仍属于同一片空域；
   *  - 按舰 id 排序后固定分配，重载/重进场景位置不随机乱跳；
   *  - 设 s.engaged = true，避免 updateAiPoses 再把它们拉回重合的固定/轨道点。
   */
  _ensureDogfightSpread(s) {
    const fl = s.def?.fleet;
    const fid = fl?.id ?? '';
    const key = fid ? `fleet:${fid}:${s.bodyKey ?? ''}` : `solo:${s.id}`;
    if (this._spreadAutonomous.has(key)) return;
    // 没有编队 id 的独立缠斗舰：保持原位，但标记已接管，避免每帧重复检查
    if (!fid) { this._spreadAutonomous.add(key); return; }

    const members = [];
    for (const o of this.aiShips) {
      if (!o || o.dead) continue;
      if (o.def?.kind === 'station' || o.dockedTo) continue;
      if (o.bodyKey !== s.bodyKey) continue;
      if (o.def?.fleet?.id !== fid) continue;
      if (o.def?.aiMode !== 'dogfight' && o.def?.aiMode !== 'fighter') continue;
      members.push(o);
    }
    if (!members.length) { this._spreadAutonomous.add(key); return; }
    this._spreadAutonomous.add(key);
    members.sort((a, b) => String(a.id).localeCompare(String(b.id)));

    // 球壳摆位全程在「首成员锚天体中心」rel 小量空间里算：远星系绝对坐标加几百米偏移
    // 会被量化成 64 m~131 km 台阶，整队铺开后位置一格一格跳。
    const a0 = members[0];
    const anchorC = (a0.center ?? a0.pos).slice();
    const anchorRel = relIn(a0, anchorC);
    const n = members.length;
    const shells = Math.max(1, Math.min(6, Math.ceil(n / 8)));
    const R = Math.min(16000, Math.max(3000, fl.range_m > 0 ? fl.range_m * 0.32 : 16000));
    const GOLDEN = 2.399963229728653;
    // 舰队 id 简单的确定性旋转相位，避免所有舰队铺成同一朝向
    let h = 0;
    for (let i = 0; i < fid.length; i++) h = (h * 31 + fid.charCodeAt(i)) % 1000;
    const phase = h * 0.0062831853;

    for (let i = 0; i < n; i++) {
      const o = members[i];
      const shell = i % shells;
      const local = Math.floor(i / shells);
      // 该球壳上的成员数（i % shells === shell 的个数）
      const shellCount = Math.floor((n - 1 - shell) / shells) + 1;
      const sr = R * (shell + 1) / shells;
      const y = shellCount > 1 ? 1 - (local + 0.5) * 2 / shellCount : 0;
      const rr = Math.sqrt(Math.max(0, 1 - y * y));
      const th = GOLDEN * (local + shell * 1.7) + phase;
      const rel = [
        anchorRel[0] + Math.cos(th) * rr * sr,
        anchorRel[1] + y * sr,
        anchorRel[2] + Math.sin(th) * rr * sr,
      ];
      setRel(o, anchorC, rel);
      o.bodyKey = a0.bodyKey ?? o.bodyKey;
      o.vel = [0, 0, 0];
      o.aiVel = [0, 0, 0];
      o.fleetVel = [0, 0, 0];
      o.renderRelBody = null;
      o.renderQuat = null;
      o.static = false;          // fixed(bodyKey) 部署的 static 只是轨道定点：脱离它，允许自主移动
      o.engaged = true;          // 防止 updateAiPoses 下一帧把它们拉回同一个固定点
      const ost = this.states.get(o);
      if (ost) { ost.prevPos = null; ost.prevRel = null; ost.prevOk = false; ost.moved = false; }
    }
  }

  /** 缠斗目标：优先玩家（在搜索距离内），否则最近的敌对舰 */
  _pickDogfightTarget(s, player) {
    const D = this._aiParams(s).dogfight ?? {};
    const range = D.detectRange_m ?? 14000;
    if (s.def?.role === 'enemy' && player?.pos && player.alive !== false && !player.stealth) {
      if (distP(s, player) <= range) return { type: 'player' };
    }
    let best = null, bestD = Infinity;
    for (const o of this.aiShips) {
      if (o === s || !this._validShipTarget(o, s)) continue;
      // 配额已满的目标不进候选（与战斗机/fleetAI 共享同一张配额表）
      if (this._quotaUsed(o.id) >= this._quotaLimitOf(o)) continue;
      const d = distP(s, o);
      if (d <= range && d < bestD) { best = { type: 'ship', ship: o }; bestD = d; }
    }
    return best;
  }

  _updateDogfight(s, st, dt, camWorld, player) {
    const D = this._aiParams(s).dogfight ?? {};
    const range = D.detectRange_m ?? 14000;
    st.phaseT = (st.phaseT ?? 0) + dt;
    st.phaserCd -= dt;
    st.torpCd -= dt;
    st.retargetCd = Math.max(0, (st.retargetCd ?? 0) - dt);

    // 目标保持/重选（冷却避免每帧随机换目标）
    if (!this._validTarget(st, player)) this._setFighterTarget(st, null);
    if (st.target) {
      const tv0 = this._toTarget(s, st, player);
      if (!tv0 || Math.hypot(tv0[0], tv0[1], tv0[2]) > (D.loseRange_m ?? range)) this._setFighterTarget(st, null);
    }
    if (!st.target && st.retargetCd <= 0) {
      const picked = this._pickDogfightTarget(s, player);
      this._setFighterTarget(st, picked);
      if (picked) {
        // 换目标时随机换一个环绕方向与起伏相位，避免每次都走同一条轨迹
        st.orbitSign = Math.random() < 0.5 ? -1 : 1;
        st.weavePhase = Math.random() * Math.PI * 2;
        st.dfBreak = false;
      }
      st.retargetCd = D.retargetCd_s ?? 1.0;
    }
    if (st.orbitSign == null) st.orbitSign = Math.random() < 0.5 ? -1 : 1;

    const toT = this._toTarget(s, st, player);
    // 尚未接战且没有目标：不接管，继续原有轨道/巡逻逻辑在远处待机
    if (!toT && !s.engaged) return;
    this._markMoveStart(s, st);
    const maxSpeed = Math.max(0, D.maxSpeed_mps ?? 150);
    const accel = Math.max(0, D.accel_mps2 ?? 55);
    const upHint = this._upHint(s);

    // 期望运动方向（场景系）：进击段机头朝目标（+侧向小幅摆动）以便开火；
    // 进入近距后切脱离段（切向+外拉+上下起伏）平滑转个大弯再回来。
    // 两段都只给出「机头要朝哪转」的期望方向，位移严格沿机头 → 全程无侧移漂移。
    let wx = 0, wy = 0, wz = 0;
    let dist = 0;
    if (toT) {
      const dx = toT[0], dy = toT[1], dz = toT[2];
      dist = Math.hypot(dx, dy, dz) || 1;
      const to = [dx / dist, dy / dist, dz / dist];

      // 目标球面局部基：t1 = 朝上方向（行星径向在垂直于 to 平面上的投影），t2 = 侧向
      let t1x = upHint[0] - to[0] * (upHint[0] * to[0] + upHint[1] * to[1] + upHint[2] * to[2]);
      let t1y = upHint[1] - to[1] * (upHint[0] * to[0] + upHint[1] * to[1] + upHint[2] * to[2]);
      let t1z = upHint[2] - to[2] * (upHint[0] * to[0] + upHint[1] * to[1] + upHint[2] * to[2]);
      let t1l = Math.hypot(t1x, t1y, t1z);
      if (t1l < 1e-3) { t1x = 0; t1y = 1; t1z = 0; t1l = 1; }
      t1x /= t1l; t1y /= t1l; t1z /= t1l;
      const t2x = to[1] * t1z - to[2] * t1y;
      const t2y = to[2] * t1x - to[0] * t1z;
      const t2z = to[0] * t1y - to[1] * t1x;

      const R = Math.max(1, D.orbitRadius_m ?? 900);
      const tang = maxSpeed * 0.62 * (st.orbitSign ?? 1);
      if (!st.dfBreak && dist <= R * 0.6) st.dfBreak = true;
      else if (st.dfBreak && dist >= R * 1.25) st.dfBreak = false;
      if (!st.dfBreak) {
        // 进击段：机头沿目标连线直线进击（不加左右摆动，避免直线飞行持续轻微摆头）
        wx = to[0] * maxSpeed;
        wy = to[1] * maxSpeed;
        wz = to[2] * maxSpeed;
      } else {
        // 脱离段：切向 + 略向外拉，平滑转大弯后再进击
        wx = to[0] * (-maxSpeed * 0.35) + t2x * tang;
        wy = to[1] * (-maxSpeed * 0.35) + t2y * tang;
        wz = to[2] * (-maxSpeed * 0.35) + t2z * tang;
      }
      // 同阵营软分离：避免和友机叠在一起
      if (this.spatialGrid) {
        this._separationVel(s, _sep);
        if (_sep.lengthSq() > 1) { wx += _sep.x * 0.5; wy += _sep.y * 0.5; wz += _sep.z * 0.5; }
      }
      const wl = Math.hypot(wx, wy, wz);
      if (wl > maxSpeed) { const k = maxSpeed / wl; wx *= k; wy *= k; wz *= k; }
    }

    // 铁律：船头即航向（禁止原 6DOF 平移/朝向解耦造成的侧移漂移）。
    // ①把机头限速转向期望运动方向 → ②速度标量平滑加减速 → ③位移严格沿船头前进。
    const rate = D.turnRate_rad_s ?? 0.32;
    const wantLen = Math.hypot(wx, wy, wz);
    let wantDir = null;
    if (wantLen > 0.5) wantDir = [wx / wantLen, wy / wantLen, wz / wantLen];
    if (wantDir) {
      smoothTurnTowards(st, 'turnVel', s.quat, faceQuat([0, 0, 0], wantDir, upHint), rate, dt, { tauUp: 0.34, tauDown: 0.3 });
    } else {
      smoothTurnTowards(st, 'turnVel', s.quat, null, rate, dt, { tauUp: 0.34, tauDown: 0.3 });
    }
    _u.set(0, 0, 1).applyQuaternion(s.quat).normalize();
    const align = wantDir
      ? Math.max(0, Math.min(1, _u.x * wantDir[0] + _u.y * wantDir[1] + _u.z * wantDir[2]))
      : 0;
    // 机头没对准期望方向时自动降档：先慢速转过来，对准后按场速飞行（全程无侧滑）
    const targetSpeed = wantDir ? Math.min(maxSpeed, wantLen) * (0.12 + 0.88 * align * align) : 0;
    const curSpeed = st.speed ?? 0;
    const maxDv = accel * dt;
    st.speed = curSpeed < targetSpeed
      ? Math.min(targetSpeed, curSpeed + maxDv)
      : Math.max(targetSpeed, curSpeed - maxDv);
    moveBy(s, _u.x * st.speed * dt, _u.y * st.speed * dt, _u.z * st.speed * dt);
    s.vel = [_u.x * st.speed, _u.y * st.speed, _u.z * st.speed];
    s.aiVel = [s.vel[0], s.vel[1], s.vel[2]];
    s.engaged = true;

    if (!toT) return;   // 无目标：沿当前航向平滑减速悬停（不侧移）

    // 开火判定：射程内且机头大致对准（真正开火由 updateWeapons 统一错开调度）
    const toTd = norm3(toT);
    const aimDot = _u.x * toTd[0] + _u.y * toTd[1] + _u.z * toTd[2];
    st.lastDist = dist;
    if (!st.charge && dist <= (D.fireRange_m ?? 5500) && aimDot >= (D.aimDot ?? 0.94)
      && (st.phaserCd <= 0 || st.torpCd <= 0)) {
      st.pendingFirePos = this._targetPos(st, player);
    }
  }

  /** 当前锁在目标上的攻击者数量（本类战斗机 + fleetAI 编队配额表共享计数） */
  _targetAttackers(t) {
    if (!t || t.type === 'player') return 0;
    const id = t.ship?.id;
    if (!id) return 0;
    return (this.fighterQuota?.get(id) ?? 0) + (this.targetQuota?.get(id) ?? 0);
  }

  /** T3 · 同阵营软分离期望速度（战斗机用）：只对同阵营（enemy）舰只/战斗机生效 */
  _separationVel(s, out) {
    out.set(0, 0, 0);
    const grid = this.spatialGrid;
    if (!grid || !s?.pos || !s.def) return out;
    const slen = s.def.length_m ?? 300;
    const role = s.def.role === 'enemy';
    // 查询半径 = 最大可能的 safe 距离 = 1.5×(本舰长度 + 网格内最大非空间站长度)
    const r = 1.5 * (slen + (grid.maxLen || slen));
    const cands = grid.query(s.pos[0], s.pos[1], s.pos[2], r, _sepCands);
    for (let i = 0; i < cands.length; i++) {
      const o = cands[i];
      if (!o || o === s || o.dead || !o.pos || !o.def) continue;
      if ((o.def.role === 'enemy') !== role) continue;
      if (!o.isPlayer && o._fleetId && s._fleetId && o._fleetId === s._fleetId) continue;
      const olen = o.def.length_m ?? 300;
      const safe = (slen + olen) * 1.5;
      // 窄相位用精确 rel 差（远星系绝对相减量化成台阶 → 分离力一顿一顿）
      const dv = dPos(s, o);
      const dx = dv[0], dy = dv[1], dz = dv[2];
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 >= safe * safe || d2 < 1e-6) continue;
      const d = Math.sqrt(d2);
      const w = ((safe - d) / safe) * SEP_GAIN * (d < safe * 0.6 ? 2.5 : 1);
      out.x += (dx / d) * w;
      out.y += (dy / d) * w;
      out.z += (dz / d) * w;
    }
    return out;
  }

  _pickTarget(s, player) {
    const cfg = this._aiParams(s);
    let best = null, bestD = Infinity;
    // 只有敌方单位（敌舰/敌方空间站）把玩家列为目标；友方空间站只打敌方阵营
    // 曲速巡逻舰不追打曲速中的玩家（否则会退出巡逻并减速停机）
    if (s.def?.role === 'enemy' && player?.pos && player.alive !== false && !player.stealth
      && !(s.patrol && player.warp)) {
      const d = distP(s, player);
      if (d <= cfg.detectRange_m) { best = { type: 'player' }; bestD = d; }
    }
    for (const o of this.aiShips) {
      if (o === s || !this._validShipTarget(o, s)) continue;
      const d = distP(s, o);
      if (d <= cfg.detectRange_m && d < bestD) {
        best = { type: 'ship', ship: o };
        bestD = d;
      }
    }
    return best;
  }

  // ---------------- 相位炮充能 / 汇聚（与玩家同款：环上两球汇聚 → 发射）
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
    };
  }

  _chargeFxOf(s) {
    let fx = this.chargeFx.get(s);
    if (fx) return fx;
    const len = s.def?.length_m ?? 300;
    const ph = s.def?.phaser ?? {};
    const balls = new PhaserBalls({
      diameter: Math.max(6, len * 0.03),
      color: ph.color ?? ph.ring?.color ?? '#ff6b6b',
    });
    balls.visible = false;
    this.fx.scene.add(balls);
    fx = { balls };
    this.chargeFx.set(s, fx);
    return fx;
  }

  _disposeChargeFx(s) {
    const fx = this.chargeFx.get(s);
    if (!fx) return;
    this.fx.scene.remove(fx.balls);
    this.chargeFx.delete(s);
  }

  _ballPos(s, g, angle, out) {
    return out.set(Math.cos(angle) * g.rx, Math.sin(angle) * g.ry, 0)
      .applyQuaternion(g.quat)
      .add(g.center)
      .applyQuaternion(s.group.quaternion)
      .add(s.group.position);
  }

  /** 开始充能（返回 true = 本次开火成立） */
  _startCharge(s, st, targetPos, camRender) {
    if (!targetPos || !s.group) return false;
    if (st.charge) return false;     // 上一次充能还没结束：不能重置它（否则永远到不了发射点）
    const ph = s.def?.phaser ?? {};
    const emitters = ph.emitter_mode === 'points' && Array.isArray(ph.emitters) ? ph.emitters : [];
    const p = this.getPlayer();
    const camDist = p?.pos ? distP(s, p) : 0;
    const ring = emitters.length ? null : this._ringOf(s.def);
    const prepV = Number(ph.prepare_s);
    const prep = Math.max(0.05, Math.min(10, Number.isFinite(prepV) ? prepV : 1));
    const charge = { t: 0, dur: prep, ring: null, tp: targetPos, tk: this._targetKey(st.target), soundStop: null };
    if (ring && camDist < 25000) {
      const gq = s.group.quaternion;
      _vv.copy(ring.center).applyQuaternion(gq).add(s.group.position);
      _q.copy(gq).multiply(ring.quat);
      const theta = targetAngleOnRing(_q, _vv, new Vector3(
        (targetPos[0] - camRender.ax) - camRender.x,
        (targetPos[1] - camRender.ay) - camRender.y,
        (targetPos[2] - camRender.az) - camRender.z,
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
      dist: camDist, volume: 0.16, set: this.audio?.combatSetFor?.(s.def) ?? null,
      cutAt: prep + phaserBeamDuration(s.def),
    });
    charge.soundStop = snd?.stop ?? null;
    return true;
  }

  _updateCharge(s, st, dt, camRender) {
    const c = st.charge;
    if (!c) return;
    c.t += dt;
    const p = Math.min(1, c.t / c.dur);
    if (c.ring && c.geom) {
      const fx = this.chargeFx.get(s);
      if (fx) {
        const e = 1 - Math.pow(1 - p, 2.2);
        this._ballPos(s, c.geom, slideAngle(c.ring.from0, c.ring.to, e), fx.balls.a.position);
        this._ballPos(s, c.geom, slideAngle(c.ring.from1, c.ring.to, e), fx.balls.b.position);
      }
    }
    if (p < 1) return;
    st.charge = null;
    const fx = this.chargeFx.get(s);
    if (fx) fx.balls.visible = false;
    // 充能期间目标已被摧毁/换成别的舰：取消这次发射，对新目标重新走充能（不能直接发射过去）
    if (this._targetKey(st.target) !== c.tk) {
      c.soundStop?.();
      st.phaserCd = Math.max(st.phaserCd, 0.5);
      return;
    }
    // 充能期间目标已被摧毁 / 玩家已阵亡：取消这次发射，避免继续对着残骸开火（也会崩在空目标上）
    if (!this._validTarget(st, this.getPlayer())) {
      c.soundStop?.();
      st.phaserCd = Math.max(st.phaserCd, 0.5);   // 给个短冷却，避免下一帧立刻又从头充能出声
      return;
    }
    c.soundStop = null;   // 已正常发射：声音继续播到光束结束，由 cutAt 截断
    // T7：充能 1s 期间目标会移动——发射瞬间重取目标当前位置（拿不到才退回充能开始时的点）
    const liveTp = this._targetPos(st.target, this.getPlayer()) ?? c.tp;
    this._fire(s, st, liveTp, camRender, this.getPlayer(), true);
  }

  /**
   * 战役脚本专用：只发射鱼雷（绝不触发相位炮）。
   * 坐标全程走「锚点 + relBody」高精度相机相对量；camSnap 为脚本调用当帧上一帧的相机帧快照
   * （[x,y,z, ax,ay,az]），鱼雷首帧更新时按新相机帧补偿平移。
   */
  fireCampaignTorpedo(s, target, opts = {}) {
    if (!s || s.dead || !target) return false;
    const playerNow = this.getPlayer();
    if (!playerNow) return false;
    const isPlayerT = target === playerNow || target?.type === 'player' || target?.kind === 'player';
    if (!isPlayerT && target?.dead) return false;
    // 按该舰 ship.json（编辑器）里的鱼雷配置发射：
    // 弹匣容量 magazine、连发间隔 burstInterval_s、装填时间 reload_s、备弹总量 reserve
    const tp = s.def?.torpedo ?? {};
    const burstS = Math.max(0.05, Number(tp.burstInterval_s) || 1.0);
    const reloadS = Math.max(0.1, Number(tp.reload_s) || 8.0);
    const magSize = Math.max(1, Math.round(Number(tp.magazine) || 1));
    const reserveInit = Math.max(0, Math.round(Number(tp.reserve) || 0));
    if (!s.__campTorpState) {
      // 每艘舰的第一次发射错开一个随机的相位延迟（0~burstInterval 内），避免几艘同帧齐射；
      // 之后仍严格按 ship.json 的 burstInterval_s 连发、reload_s 装填
      const pf = Number(s.__campFirePhase);
      const frac = Number.isFinite(pf) ? (pf - Math.floor(pf)) : Math.random();
      const initDelay = Math.max(0.03, Math.min(burstS * 0.95, frac * burstS));
      s.__campTorpState = {
        loaded: magSize, reserve: reserveInit,
        reloading: false, reloadT: 0,
        lastFire: this.time - burstS + initDelay, lastTick: this.time,
      };
    }
    const ts = s.__campTorpState;
    const now = this.time;
    const elapsed = Math.max(0, now - ts.lastTick);
    ts.lastTick = now;
    // 装填计时（弹匣打空后经过 reload_s 才把备弹压入弹匣）
    if (ts.reloading) {
      ts.reloadT += elapsed;
      if (ts.reloadT >= reloadS) {
        const take = Math.min(magSize, ts.reserve);
        ts.loaded = take;
        ts.reserve -= take;
        ts.reloading = false;
        ts.reloadT = 0;
      }
    }
    if (ts.reloading) return false;
    if (ts.loaded <= 0) {
      if (ts.reserve > 0) { ts.reloading = true; ts.reloadT = 0; }
      return false;
    }
    if (now - ts.lastFire < burstS) return false;
    const cam = opts.camSnap
      ? { ax: opts.camSnap[3], ay: opts.camSnap[4], az: opts.camSnap[5], x: opts.camSnap[0], y: opts.camSnap[1], z: opts.camSnap[2] }
      : this.getCamRender();
    const fireTarget = isPlayerT ? { type: 'player' } : target;
    const playerForAim = playerNow;
    const cfg = this._aiParams(s);
    const len = s.def?.length_m ?? 300;
    const shipPos = this._shipCamRel(s, cam);
    const fwd = new Vector3(0, 0, 1).applyQuaternion(s.quat).normalize();
    const muzzle = len * 0.5 + Math.max(2, len * 0.01);
    // 鱼雷射界：与玩家一致，只能朝船头或船尾 ±60°（前方/后方 120° 锥形）发射，
    // 且只能用对应一侧的发射管（船头管 z>=0，船尾管 z<0）——不在射界内不扣弹也不发射
    const conePose = this._targetPose(fireTarget, cam, playerForAim);
    if (!conePose) return false;
    const toC = conePose.origin.clone().sub(shipPos);
    if (toC.lengthSq() < 1e-6) return false;
    const fdot = toC.normalize().dot(fwd);
    const side = fdot >= 0.5 ? 1 : (fdot <= -0.5 ? -1 : 0);
    if (!side) return false;
    const launchers = Array.isArray(s.def?.torpedo?.launchers) ? s.def.torpedo.launchers : [];
    if (launchers.length && !launchers.some((L) => ((Number(L?.position?.[2]) || 0) >= 0 ? 1 : -1) === side)) return false;
    const fromTorp = shipPos.clone().addScaledVector(fwd, side * muzzle);
    const torpSpeed = s.def?.torpedo?.speed_mps ?? 6000;
    const hullAtFire = this._shouldHullAim(s, shipPos, fireTarget, cam, playerForAim);
    const base = this._targetAimPoint(hullAtFire, s, fromTorp, fireTarget, cam, playerForAim);
    if (!base) return false;
    const tVel = isPlayerT
      ? (playerNow.vel ?? [0, 0, 0])
      : (fireTarget.ship?.fleetVel ?? fireTarget.ship?.vel ?? [0, 0, 0]);
    const toTorp = torpedoInterceptPoint(fromTorp, base, tVel, s.vel ?? [0, 0, 0], torpSpeed);
    const track = (fromPos) => {
      const camNow = this.getCamRender();
      const pNow = this.getPlayer();
      const hullNow = this._shouldHullAim(s, this._shipCamRel(s, camNow), fireTarget, camNow, pNow);
      const aim = this._targetAimPoint(hullNow, s, fromPos, fireTarget, camNow, pNow);
      if (aim) return aim;
      const pose = this._targetPose(fireTarget, camNow, pNow);
      return pose ? pose.origin.clone() : null;
    };
    const aset = this.audio?.combatSetFor?.(s.def) ?? null;
    const camDist = playerNow.pos ? distP(s, playerNow) : 0;
    // 伤害严格取该舰 ship.json（编辑器）里鱼雷的 shieldDamage / hullDamage，
    // 不经过 _aiParams 的全局 shipDamageScale 换算（那是给旧 AI 鱼雷用的，会放大 6 倍）
    const edS = Number(s.def?.torpedo?.shieldDamage);
    const edH = Number(s.def?.torpedo?.hullDamage);
    const dmgS = Number.isFinite(edS) ? edS
      : (Number.isFinite(Number(opts.shieldDamage)) ? Number(opts.shieldDamage) : cfg.torpedoShieldDamage);
    const dmgH = Number.isFinite(edH) ? edH
      : (Number.isFinite(Number(opts.hullDamage)) ? Number(opts.hullDamage) : cfg.torpedoHullDamage);
    this.torpedoes.fire(
      fromTorp.clone(), toTorp, torpSpeed, track,
      (hitPoint) => {
        const camNow = this.getCamRender();
        const pNow = this.getPlayer();
        const hullHitNow = this._shouldHullAim(s, this._shipCamRel(s, camNow), fireTarget, camNow, pNow);
        if (isPlayerT) {
          this.damagePlayer(dmgS, dmgH, fromTorp, hullHitNow);
        } else if (fireTarget.ship && !fireTarget.ship.dead) {
          if (!hullHitNow) this.hitShield(fireTarget.ship, hitPoint, 1);
          this.damageShip(fireTarget.ship, dmgS, dmgH, hitPoint, s);
        }
        playWeapon(this.audio, 'torpedoHit', { dist: camDist, volume: 0.2, set: aset });
      },
      opts.color ?? s.def?.torpedo?.color,
      () => s.vel ?? null,
      [cam.x, cam.y, cam.z],
      () => (isPlayerT
        ? (playerNow?.vel ?? null)
        : (fireTarget.ship?.fleetVel ?? fireTarget.ship?.vel ?? null)),
    );
    // 扣弹匣；打空后按 reload_s 开始装填
    ts.loaded -= 1;
    ts.lastFire = now;
    if (ts.loaded <= 0 && ts.reserve > 0) {
      ts.reloading = true;
      ts.reloadT = 0;
    }
    playWeapon(this.audio, 'torpedoLaunch', { dist: camDist, volume: 0.5, set: aset });
    return true;
  }

  /** 敌舰开火：相位炮（主武器）+ 单发鱼雷（独立长冷却）；camWorld 实为 camRender */
  _fire(s, st, targetPos, camWorld, player, skipSound = false) {
    if (!st.target) return;                 // 目标已丢失/被摧毁：不再结算伤害
    // 阵营兜底：敌对方不打敌对方、友方不打友方（友方空间站只打敌方目标）
    if (st.target.type === 'ship' && !this.allowFriendlyFire) {
      const targetHostile = st.target.ship?.def?.role === 'enemy';
      const selfHostile = s.def?.role === 'enemy';
      if (targetHostile === selfHostile) return;
    }
    if (!sameAnchor(s.pos, camWorld)) return; // 远系舰：不发射（否则光束长度会成为天文数字）
    const cfg = this._aiParams(s);
    const len = s.def?.length_m ?? 300;
    // AI 舰与玩家共用同一套 ship.json 标记点：本地坐标 → 场景（相机相对）坐标
    // 两段精确减法：先减锚点(f64)得小量，再减相机小偏移，避免 1e18 m 处量化抖动
    const shipPos = new Vector3(
      (s.pos[0] - camWorld.ax) - camWorld.x,
      (s.pos[1] - camWorld.ay) - camWorld.y,
      (s.pos[2] - camWorld.az) - camWorld.z,
    );
    const to = new Vector3(
      (targetPos[0] - camWorld.ax) - camWorld.x,
      (targetPos[1] - camWorld.ay) - camWorld.y,
      (targetPos[2] - camWorld.az) - camWorld.z,
    );
    // 相位炮发射点：优先用编辑器里标好的发射点，挑最朝向目标的一个（与玩家逻辑一致）
    const ph = s.def?.phaser ?? {};
    const emitters = ph.emitter_mode === 'points' && Array.isArray(ph.emitters) ? ph.emitters : [];
    const fromPhaser = new Vector3();
    let phaserLocal = null;
    if (emitters.length) {
      const fwd = new Vector3(0, 0, 1).applyQuaternion(s.quat);
      const p = new Vector3();
      const dir = new Vector3();
      let best = 0;
      let bestDot = -Infinity;
      for (let i = 0; i < emitters.length; i++) {
        const e = emitters[i];
        p.set(e[0], e[1], e[2]).applyQuaternion(s.quat).add(shipPos);
        dir.copy(to).sub(p).normalize();
        const d = dir.dot(fwd);
        if (d > bestDot) { bestDot = d; best = i; }
      }
      const e = emitters[best];
      phaserLocal = [e[0], e[1], e[2]];
      fromPhaser.set(e[0], e[1], e[2]).applyQuaternion(s.quat).add(shipPos);
    } else {
      // 环模式/旧配置：沿用船头附近的近似发射点
      const fwd = new Vector3(0, 0, 1).applyQuaternion(s.quat);
      fromPhaser.copy(shipPos).addScaledVector(fwd, len * 0.45);
    }
    // 鱼雷发射点：有标记的发射管就轮流发射，但只从船头/船尾正中心射出。
    // 标记位置决定"前/后"（+Z 前半 → 船头，-Z 后半 → 船尾）。
    const launchers = s.def?.torpedo?.launchers ?? [];
    const fromTorp = fromPhaser.clone();
    if (launchers.length) {
      const L = launchers[st.launcherIdx % launchers.length];
      st.launcherIdx = (st.launcherIdx + 1) % launchers.length;
      const side = (L.position?.[2] ?? 0) >= 0 ? 1 : -1;
      const muzzle = len * 0.5 + Math.max(2, len * 0.01);
      fromTorp.set(0, 0, side * muzzle).applyQuaternion(s.quat).add(shipPos);
    }
    // 锁定本次开火时的目标：鱼雷飞行期间即使 AI 切换目标，伤害仍结算给原目标
    const fireTarget = st.target;
    let fired = false;
    // 音效距离：舰到相机（玩家）的距离，越远越小声
    const camDist = player?.pos ? distP(s, player) : 0;
    // 该舰自己的武器音效集（按它的 ship.json audio 配置；没配的键回落到默认资源）
    const aset = this.audio?.combatSetFor?.(s.def) ?? null;
    const applyDamage = (shieldDmg, hullDmg, hitPoint, hullHit = false) => {
      if (fireTarget.type === 'player') {
        this.damagePlayer(shieldDmg, hullDmg, fromPhaser, hullHit);
      } else {
        if (!hullHit) this.hitShield(fireTarget.ship, hitPoint, 1);
        this.damageShip(fireTarget.ship, shieldDmg, hullDmg, hitPoint, s);
      }
    };

    // 相位炮：每次光束持续 phaser.duration_s（默认/最长 10 秒），结束后再冷却 phaserCooldown_s
    const beamDur = phaserBeamDuration(s.def);
    if (st.phaserCd <= 0) {
      st.phaserCd = beamDur + cfg.phaserCooldown_s;
      st.lastPhaserLocal = phaserLocal;    // 本次实际使用的本地发射点（调试/巡检）
      // 旧光束若还在播（目标刚被击毁 / 冷却极短）：先收掉旧束再重新发射，不能把旧束转向新目标
      if (st.beam.active > 0.01) st.beam.stopNow();
      // 记录本次光束的目标与发射点，之后每帧跟随双方运动重新锚定
      st.aim = fireTarget;
      st.beamLocal = phaserLocal;
      st.beamLen = len;
      // 瞄点：护盾还在且双方护盾椭球不重叠 → 护盾表面最近点；
      // 护盾掉了 / 双方护盾椭球相交 → 舰体表面预采样点里离发射口最近的一点（防光束打反）
      const eShield = this._targetShield(fireTarget, camWorld, player);
      const shieldAtFire = this._shieldAliveOf(fireTarget);
      const beamHullAtFire = this._shouldHullAim(s, shipPos, fireTarget, camWorld, player);
      const phAim = this._targetAimPoint(beamHullAtFire, s, fromPhaser, fireTarget, camWorld, player)
        ?? to.clone();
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
        ? this._targetPose(fireTarget, camWorld, player) : null;
      st.beamShieldLock = poseAtFire ? captureShieldAimLocal(phAim, poseAtFire.origin, poseAtFire.q) : null;
      if (beamHullAtFire || shieldAtFire) _bt.copy(phAim);
      else extendBeamEnd(fromPhaser, phAim, eShield, _bt);
      st.impactAcc = 0;
      st.beam.fire(fromPhaser.clone(), _bt.clone(), beamDur, phAim.clone());
      applyDamage(cfg.phaserShieldDamage, cfg.phaserHullDamage, phAim.clone(), beamHullAtFire);
      if (!skipSound) playWeapon(this.audio, 'phaser', { dist: camDist, volume: 0.16, set: aset, cutAt: beamDur });
      fired = true;
    }

    // 鱼雷：有发射口才用；单发、长冷却、不连射
    const hasTorp = !cfg.noTorpedo && (s.def?.torpedo?.launchers?.length ?? 0) > 0;
    if (hasTorp && st.torpCd <= 0) {
      st.torpCd = cfg.torpedoCooldown_s;
      // 鱼雷速度与玩家舰的鱼雷完全一致（玩家舰配置优先，缺省回落到 AI 配置）
      const torpSpeed = player?.def?.torpedo?.speed_mps ?? cfg.torpedoSpeed_mps;
      // 瞄点：先取目标护盾椭球表面最近点，再按「目标相对发射舰的速度」求拦截点
      //（鱼雷继承发射舰速度，飞行时间按真实加速曲线算；旧的 2 次迭代 t=dist/6000 且不扣
      //  发射舰速度，高速追击/被高速目标跟随时提前量会甩出极远，鱼雷全部打偏）
      const isPlayerT = fireTarget.type === 'player';
      const tVelTorp = isPlayerT ? (player?.vel ?? [0, 0, 0]) : (fireTarget.ship?.fleetVel ?? fireTarget.ship?.vel ?? [0, 0, 0]);
      const torpHullAim = this._shouldHullAim(s, shipPos, fireTarget, camWorld, player);
      const toTorp = (() => {
        const base = this._targetAimPoint(torpHullAim, s, fromTorp, fireTarget, camWorld, player);
        if (!base) return to.clone();
        return torpedoInterceptPoint(fromTorp, base, tVelTorp, s.vel, torpSpeed);
      })();
      // 追踪：飞行中每帧修正到当前瞄点（护盾在且不重叠→护盾表面；护盾掉/护盾椭球相交→舰体预采样最近点）
      const track = (fromPos) => {
        const hullNow = this._shouldHullAim(s, this._shipCamRel(s, camWorld), fireTarget, camWorld, player);
        return this._targetAimPoint(hullNow, s, fromPos, fireTarget, camWorld, player);
      };
      this.torpedoes.fire(
        fromTorp.clone(), toTorp, torpSpeed, track,
        (hitPoint) => {
          // 命中瞬间按实时护盾/椭球相交状态决定是否跳过护盾亮斑（飞行途中护盾可能已被打掉）
          const hullHitNow = this._shouldHullAim(s, this._shipCamRel(s, camWorld), fireTarget, camWorld, player);
          applyDamage(cfg.torpedoShieldDamage, cfg.torpedoHullDamage, hitPoint, hullHitNow);
          playWeapon(this.audio, 'torpedoHit', { dist: camDist, volume: 0.2, set: aset });
        },
        s.def?.torpedo?.color,
        () => s.vel ?? null,   // 每帧继承发射舰实时世界速度：飞行中变速/转向也能跟上
        null,            // spawnCam（开火在相机推进后，无需补上一帧）
        // 起爆时取被命中目标的实时世界速度（玩家或目标舰）交给爆炸特效继承
        () => (isPlayerT
          ? (player?.vel ?? null)
          : (fireTarget.ship?.fleetVel ?? fireTarget.ship?.vel ?? null)),
      );
      playWeapon(this.audio, 'torpedoLaunch', { dist: camDist, volume: 0.5, set: aset });
      fired = true;
    }
    return fired;
  }

  update(dt, camWorld) {
    this.time += dt;
    const cfg = CONFIG.aiCombat;
    const player = this.getPlayer();
    const pendingFires = this._pendingFires;
    pendingFires.length = 0;     // 本 AI 步想开火的舰，交给 updateWeapons 逐帧统一错开调度

    // 刷新成员集合（成员只在场景加载/换船时增删）
    this._shipSet.clear();
    for (const s of this.aiShips) if (s) this._shipSet.add(s);
    // 清理已被玩家摧毁的敌舰
    for (const s of this.states.keys()) {
      if (!this._shipSet.has(s) || s.dead) this._disposeState(s);
    }
    // 本步是否改写了位姿由各分支重新标记（未标记的舰在 updateWeapons 里清掉渲染插值）
    for (const st of this.states.values()) st.moved = false;

    for (const s of this.aiShips) {
      if (!s || s.dead) continue;
      // 被牵引光束接管/松开停靠：暂停 AI 移动/开火，位置速度由牵引系统驱动
      if (s._tractorHeld || s._tractorParked) {
        const st0 = this.states.get(s);
        if (st0) {
          st0.charge?.soundStop?.();
          st0.charge = null;
          st0.pendingFirePos = null;
          st0.wantFire = false;
          st0.aim = null;
          st0.moved = false;
          if (st0.beam) st0.beam.stopNow();
        }
        if (s.renderRelBody) s.renderRelBody = null;
        if (s.renderQuat) s.renderQuat = null;
        continue;
      }
      const isStation = s.def?.kind === 'station';
      // 空间站也接入武器 AI（敌友都会自动对敌对目标开火）；未武装的空间站不参战
      if (isStation) {
        if (!s.def?.defense || s.def.defense.armed === false) continue;
      } else if (s.def?.role !== 'enemy') continue;
      // 已被编队 AI 接管的敌舰（场景编辑器里配置了编队）：不再由定点/战斗机逻辑驱动
      if (s.fleetCtl) continue;
      // 战役脚本接管的舰：行为完全由战役脚本决定
      if (s.campaignScripted) continue;
      // 不在相机当前天体系统内：不推进战斗（否则会用当前锚点算出亿公里级光束）
      if (!sameAnchor(s.pos, camWorld)) continue;
      const st = this.states.get(s) ?? this._initState(s);
      const playerRef = player ? { ...player, alive: player.alive !== false } : null;

      // 战斗机模式：独立状态机（搜索 → 冲锋齐射 → 脱离 → 再搜索）
      if (st.mode === 'fighter' && !s.dockedTo && s.def?.kind !== 'station') {
        // 场景编辑器里用 fixed(bodyKey) 部署的舰：ent.static=true 只是「固定在轨道点」，
        // 进入自主模式必须脱离 fixed 位姿，否则会被 updateAiPoses 每帧钉回部署点（整队叠在一起）。
        if (s.static) s.static = false;
        this._ensureDogfightSpread(s);
        this._updateFighter(s, st, dt, camWorld, playerRef);
        if (st.pendingFirePos) {
          pendingFires.push({ s, st, pos: st.pendingFirePos });
          st.pendingFirePos = null;
        }
        continue;
      }

      // 慢速缠斗模式：全程船头朝前、限速平滑转向（无侧移漂移）
      if (st.mode === 'dogfight' && !s.dockedTo && s.def?.kind !== 'station') {
        if (s.static) s.static = false;
        this._ensureDogfightSpread(s);
        this._updateDogfight(s, st, dt, camWorld, playerRef);
        if (st.pendingFirePos) {
          pendingFires.push({ s, st, pos: st.pendingFirePos });
          st.pendingFirePos = null;
        }
        continue;
      }

      // 目标丢失/超距 → 重新选择（支持战役单舰 AI 参数覆盖）
      const P = this._aiParams(s);
      if (!this._validTarget(st, playerRef)) st.target = null;
      if (st.target) {
        const tv = this._toTarget(s, st, playerRef);
        if (!tv || Math.hypot(tv[0], tv[1], tv[2]) > P.loseRange_m) st.target = null;
      }
      if (!st.target) st.target = this._pickTarget(s, playerRef);

      const targetPos = this._targetPos(st, playerRef);
      const toT = this._toTarget(s, st, playerRef);
      st.phaserCd -= dt;
      st.torpCd -= dt;
      if (!toT) {
        if (st.fixedFace && !isStation && !s.dockedTo) {
          // 定点敌舰刚丢失目标：保持当前朝向（不瞬移弹回静态姿态），继续由 AI 接管姿态
          s.aiVel = [0, 0, 0];
          s.engaged = true;
        } else {
          s.engaged = false;
          s.aiVel = [0, 0, 0];
          st.fixedFace = false;
          if (s.patrol) s.patrol.lastT = null;   // 脱离交战后从当前位置恢复巡逻，不瞬移
        }
        continue;
      }

      // 缓慢接近并停下开火；空间站/停靠舰保持原位
      const dist = Math.hypot(toT[0], toT[1], toT[2]);
      const canMove = !s.static && !s.dockedTo && s.def?.kind !== 'station';
      // 空间站不移动也不转向（保持场景姿态）；定点敌舰由 AI 接管朝向（逐渲染帧限速平滑转向），
      // 停靠舰保持对接口姿态。
      st.fixedFace = !canMove && !isStation && !s.dockedTo;
      // 机头指向目标（+Z 船头），机腹尽量朝最近天体
      const upHint = this._upHint(s);
      if (canMove) {
        this._markMoveStart(s, st);
        // 铁律：船头即航向。①限速把机头平滑转向目标方向（不再直接朝目标平移造成斜移/侧移）
        _f.set(toT[0], toT[1], toT[2]);
        if (_f.lengthSq() > 1e-12) {
          smoothTurnTowards(st, 'turnVel', s.quat, faceQuat([0, 0, 0], toT, upHint), P.turnRate_rad_s ?? 0.8, dt, { tauUp: 0.34, tauDown: 0.3 });
        }
        // ②沿船头前进：距离收敛 + 对准度调速（大角度转弯先慢速转，进入停泊距离平滑减速）
        _u.set(0, 0, 1).applyQuaternion(s.quat).normalize();
        const tx = toT[0], ty = toT[1], tz = toT[2];
        const tl = Math.hypot(tx, ty, tz);
        const aimDot = tl > 1e-6 ? (_u.x * tx + _u.y * ty + _u.z * tz) / tl : 1;
        const remain = Math.max(0, dist - P.holdDistance_m);
        let want = dist > P.holdDistance_m
          ? Math.min(P.approachSpeed_mps, remain * 1.5 + 6)
          : 0;
        want *= Math.max(0.08, Math.min(1, (aimDot - 0.35) / 0.6));
        const acc = (P.accel_mps2 ?? 150) * dt;
        const cur = st.speed ?? 0;
        st.speed = cur < want ? Math.min(want, cur + acc) : Math.max(want, cur - acc);
        let step = st.speed * dt;
        if (step > remain) step = remain;
        if (remain <= 1e-6) { step = 0; st.speed = 0; }
        if (step > 0) {
          moveBy(s, _u.x * step, _u.y * step, _u.z * step);
          s.vel = [_u.x * st.speed, _u.y * st.speed, _u.z * st.speed];
        } else {
          s.vel = [0, 0, 0];
        }
      } else {
        s.vel = [0, 0, 0];
        st.speed = 0;
      }
      // 定点模式的接近/停船同样是 AI 主动机动：同步只跟它的轨道速度，不跟这部分
      s.aiVel = [s.vel[0], s.vel[1], s.vel[2]];
      // 会移动的舰船 / 定点敌舰由本 AI 接管位姿；空间站/停靠舰保持原有轨道或对接口姿态
      s.engaged = canMove || (!isStation && !s.dockedTo);

      // 正在充能（尚未点亮光束）的舰不重复排队，避免充能被反复重置
      if (!st.charge && dist <= P.detectRange_m && (st.phaserCd <= 0 || st.torpCd <= 0)) {
        pendingFires.push({ s, st, pos: targetPos });
      }
    }
  }

  /**
   * T6: 武器调度与表现（每渲染帧调用，不跟 AI 固定步长）：
   * 开火放行（先充能汇聚，最久未开火优先）、充能推进、光束每帧重锚、鱼雷/爆炸特效。
   */
  updateWeapons(dt, camWorld, physDt = dt) {
    const pendingFires = this._pendingFires;
    // 全舰错开开火：最久未开火的先打，其余下一帧再来（不会被饿死）
    if (pendingFires.length) {
      pendingFires.sort((a, b) => (a.st.lastShotAt ?? 0) - (b.st.lastShotAt ?? 0));
      const pick = pendingFires[0];
      if (allowFire('npc') && this._startCharge(pick.s, pick.st, pick.pos, camWorld)) {
        pick.st.lastShotAt = this.time;
      }
      pendingFires.length = 0;
    }
    // 定点模式（静态敌舰/空间站/停靠舰）：逐渲染帧朝向目标。
    // 这些舰不在 npcCombat 里移动（s.engaged=false），updateAiPoses 每帧会把 s.quat 重置为
    // 静态/轨道姿态；若朝向只在 30Hz 固定步里写，画面就会在“面向目标/原姿态”间交替翻转。
    {
      const pl = this.getPlayer();
      for (const [s, st] of this.states) {
        if (!st.fixedFace || s.dead || s._tractorHeld || s._tractorParked) continue;
        // 战斗机/缠斗模式自行限速转向船头，不能再被定点朝向二次叠加（会突破转向角速度上限）
        if (st.mode === 'dogfight' || st.mode === 'fighter') continue;
        if (!sameAnchor(s.pos, camWorld)) continue;
        const tv = this._toTarget(s, st, pl);
        if (!tv) continue;
        const upHint = this._upHint(s);
        // 定点敌舰转向也走限速平滑（逐渲染帧逐步转），不再瞬间扭头
        const P = this._aiParams(s);
        _q.copy(faceQuat([0, 0, 0], tv, upHint));
        smoothTurnTowards(st, 'turnVel', s.quat, _q, P.turnRate_rad_s ?? 0.8, dt, { tauUp: 0.34, tauDown: 0.3 });
      }
    }
    // 30 Hz → 渲染帧位姿插值：npcCombat 驱动的舰只在 AI 固定步改 pos/quat，直接渲染会
    // 一卡一卡/抖动；这里按 renderAlpha 在上一 AI 步与本步之间插值，写入
    // s.renderRelBody / s.renderQuat，由 main.updateAiShips 优先使用。
    {
      const rawA = this.renderAlpha ?? 1;
      const alpha = rawA < 0 ? 0 : (rawA > 1 ? 1 : rawA);
      for (const [s, st] of this.states) {
        if (s.dead || s._tractorHeld || s._tractorParked || !st.moved || !st.prevOk) {
          if (s.renderRelBody || s.renderQuat) { s.renderRelBody = null; s.renderQuat = null; }
          continue;
        }
        const c = s.bodyKey ? bodyGamePos(s.bodyKey) : null;
        if (!s.renderRelBody) s.renderRelBody = [0, 0, 0];
        const p = st.prevPos;
        if (st.prevRel && s.relBody && s.center) {
          // 高精度：直接插值 rel 小量（moveBy 每步维护的精确 relBody），
          // 不用量化后的 pos−center 反推（远星系会带 64 m~131 km 台阶 → 渲染抖动）
          const pr = st.prevRel;
          const cr = s.relBody;
          const dc = st.prevCenter
            ? [s.center[0] - st.prevCenter[0], s.center[1] - st.prevCenter[1], s.center[2] - st.prevCenter[2]]
            : [0, 0, 0];
          s.renderRelBody[0] = (pr[0] + dc[0]) + (cr[0] - pr[0] - dc[0]) * alpha;
          s.renderRelBody[1] = (pr[1] + dc[1]) + (cr[1] - pr[1] - dc[1]) * alpha;
          s.renderRelBody[2] = (pr[2] + dc[2]) + (cr[2] - pr[2] - dc[2]) * alpha;
        } else if (c) {
          const px = p[0] - c[0], py = p[1] - c[1], pz = p[2] - c[2];
          const cx = s.pos[0] - c[0], cy = s.pos[1] - c[1], cz = s.pos[2] - c[2];
          s.renderRelBody[0] = px + (cx - px) * alpha;
          s.renderRelBody[1] = py + (cy - py) * alpha;
          s.renderRelBody[2] = pz + (cz - pz) * alpha;
        } else {
          s.renderRelBody[0] = p[0] + (s.pos[0] - p[0]) * alpha;
          s.renderRelBody[1] = p[1] + (s.pos[1] - p[1]) * alpha;
          s.renderRelBody[2] = p[2] + (s.pos[2] - p[2]) * alpha;
        }
        if (!s.renderQuat) s.renderQuat = new Quaternion();
        s.renderQuat.copy(st.prevQuat).slerp(s.quat, alpha);
      }
    }
    // 充能推进：到点亮光束
    for (const [s, st] of this.states) {
      if (st.charge && sameAnchor(s.pos, camWorld)) this._updateCharge(s, st, dt, camWorld);
    }

    const cw = [camWorld.x, camWorld.y, camWorld.z];
    for (const st of this.states.values()) {
      const b = st.beam;
      if (b && (b.visible || b.active > 0)) b.update(dt);
    }
    // 相位光束持续期间每帧重新锚定：起点跟随敌舰当前姿态/位置，终点跟随目标当前运动。
    // 否则光束会固定在开火瞬间的相机相对坐标里：玩家一走，光斑留在原地、光束跟着镜头漂。
    for (const [s, st] of this.states) {
      if (st.beam.active <= 0.01) continue;
      // 舰已不在相机所在系统：立刻收光，别留一条横贯宇宙的残缺光束
      if (!sameAnchor(s.pos, camWorld)) {
        st.beam.stopNow();
        st.aim = null;
        continue;
      }
      const aimPos = st.aim
        ? (st.aim.type === 'player' ? this.getPlayer()?.pos : st.aim.ship?.pos)
        : null;
      if (!aimPos) {
        // 目标已丢失：直接收光（原版 PhaserBeam 不做相机重锚，不能停在旧坐标上）
        st.beam.stopNow();
        st.aim = null;
        continue;
      }
      // 本次光束锁定的目标已毁：立刻停止这道光束（重新索敌后必须重新充能发射，
      // 绝不能把还亮着的旧光束转向新目标）。AI 舰用 dead 标记，玩家用 alive=false。
      const aimShip = st.aim.type === 'ship' ? st.aim.ship : null;
      const aimDead = st.aim.type === 'player'
        ? (!this.getPlayer() || this.getPlayer().alive === false)
        : (!aimShip || aimShip.dead || aimShip.alive === false || !this._shipSet.has(aimShip));
      if (aimDead) {
        st.beam.stopNow();
        st.aim = null;
        continue;
      }
      // 起点跟随渲染插值后的位姿（贴合实际看到的船体，不在 30 Hz 步间跳）
      const rq = s.renderQuat ?? s.quat;
      if (s.renderRelBody && s.bodyKey) {
        const c = bodyGamePos(s.bodyKey);
        _bp.set(
          (c[0] - camWorld.ax) + s.renderRelBody[0] - camWorld.x,
          (c[1] - camWorld.ay) + s.renderRelBody[1] - camWorld.y,
          (c[2] - camWorld.az) + s.renderRelBody[2] - camWorld.z,
        );
      } else {
        _bp.set(
          (s.pos[0] - camWorld.ax) - camWorld.x,
          (s.pos[1] - camWorld.ay) - camWorld.y,
          (s.pos[2] - camWorld.az) - camWorld.z,
        );
      }
      if (st.beamLocal) {
        _bf.set(st.beamLocal[0], st.beamLocal[1], st.beamLocal[2])
          .applyQuaternion(rq)
          .add(_bp);
      } else {
        _bf.set(0, 0, 1).applyQuaternion(rq)
          .multiplyScalar((st.beamLen ?? 300) * 0.45)
          .add(_bp);
      }
      // 终点瞄点：护盾在且双方护盾椭球不重叠 → 护盾表面最近点；
      // 护盾掉 / 双方护盾椭球相交 → 舰体表面预采样点里离光束起点最近的一点（防光束反向）
      const playerNow = this.getPlayer();
      const eShield = this._targetShield(st.aim, camWorld, playerNow);
      const shieldNow = this._shieldAliveOf(st.aim);
      const hullNow = this._shouldHullAim(s, _bp, st.aim, camWorld, playerNow);
      const hullAim = !st.beam.arrived ? !!st.beamHullAtFire : hullNow;
      let aimPoint = null;
      if (!hullAim && st.beamShieldLock) {
        // 护盾命中点按开火瞬间取定的目标本地坐标随目标舰刚体运动，不再重算最近点
        const poseNow = this._targetPose(st.aim, camWorld, playerNow);
        if (poseNow) aimPoint = resolveShieldAimLocal(st.beamShieldLock, poseNow.origin, poseNow.q, _bt);
      }
      if (!aimPoint) aimPoint = this._targetAimPoint(hullAim, s, _bf, st.aim, camWorld, playerNow);
      if (aimPoint) {
        _bt.copy(aimPoint);
      } else if (eShield) {
        closestPointOnEllipsoid(_bf, eShield.center, eShield.q, eShield.r, _bt);
      } else {
        _bt.set(
          (aimPos[0] - camWorld.ax) - camWorld.x,
          (aimPos[1] - camWorld.ay) - camWorld.y,
          (aimPos[2] - camWorld.az) - camWorld.z,
        );
      }
      // 取消相位炮转速限制：瞄准方向每帧直接对准目标
      _slewDes.subVectors(_bt, _bf);
      const dist = _slewDes.length();
      if (dist > 1e-6) {
        _slewDes.multiplyScalar(1 / dist);
        st.beamDir.copy(_slewDes);
        _bt.copy(_bf).addScaledVector(st.beamDir, dist);
      }
      // 视觉光柱：护盾在且不重叠时止于护盾表面；hullAim 时直接止于舰体表面预采样命中点
      _btHit.copy(_bt);
      // 飞行阶段按「开火时护盾/命中点模式」决定终点；到达后按实时状态切换
      const shieldUp = !st.beam.arrived ? !!st.beamShieldAtFire : shieldNow;
      if (!shieldUp && !hullAim) extendBeamEnd(_bf, _btHit, eShield, _bt);
      st.beam.setEndpoints(_bf, _bt, _btHit);
      // 光束持续打在护盾上：每帧把受击亮块贴到当前命中点（离开后由 ShieldEffect 自行淡出）
      if (st.beam.arrived && shieldUp && !hullAim) {
        this.shieldBeamHit(st.aim, _btHit, 0.9);
      }
      // 命中末端持续撞击光团（命中即亮、持续保持、亮度平滑呼吸；颜色同发射光束）
      if (st.beam.arrived) {
        _imp.copy(_btHit);
        if (!shieldUp && !hullAim) _imp.lerp(_bt, 0.35);
        const bw = Math.max((s.def?.length_m ?? 300) * 0.014, 2.5);
        const tv = st.aim.type === 'player'
          ? (this.getPlayer()?.vel ?? null)
          : (st.aim.ship?.fleetVel ?? st.aim.ship?.vel ?? null);
        this.impactFx.hold(
          st,
          _imp,
          Math.max(2.4, bw * 1.05),
          s.def?.phaser?.color ?? '#ff6b6b',
          cw,
          tv,
        );
      }
    }
    // 鱼雷的相机位移补偿用「相机相对锚点的高精度偏移」（绝对坐标在远星系会量化成 64 m 台阶而抖）
    // 速度继承用 physDt（本帧 physics 推进时间），不能用 raw rAF dt：高速下每帧误差达数百米~数公里
    this.torpedoes.update(dt, this.camera, cw, physDt);
    // 爆炸速度继承也要按 physDt 推进（与鱼雷/舰体位移同一时间基准）
    this.boomFx.update(dt, cw, physDt);
  }

  /** 冻结所有 AI 行为时调用：清掉正在充能/在飞/已射出的敌方武器与爆炸，避免冻结后继续造成伤害 */
  setFrozen(frozen) {
    this.frozen = !!frozen;
    if (!this.frozen) return;
    this._pendingFires.length = 0;
    for (const [s, st] of this.states) {
      st.charge?.soundStop?.();
      st.charge = null;
      st.aim = null;
      if (st.beam) st.beam.stopNow();
      const fx = this.chargeFx.get(s);
      if (fx?.balls) fx.balls.visible = false;
    }
    this.torpedoes.clear();
    this.boomFx.clear();
    this.impactFx.clear();
  }
}
