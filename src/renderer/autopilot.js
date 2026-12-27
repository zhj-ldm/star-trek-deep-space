// 自动驾驶：地球圆轨道进入/保持 + 拦截航线（高速脉冲平滑接近 → 速度匹配，不用曲速）
// 只通过 env.autoVel / env.startOrbitHold 接管推进，不改动飞行物理本身。
import { CONFIG, warpSpeed } from '../shared/config.js';
import { L } from '../shared/i18n.js';
import { relIn, dPos, distP } from '../shared/coord.js';

const EARTH_MU = 3.986004418e14;
const DEG = Math.PI / 180;

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const mag = (a) => Math.hypot(a[0], a[1], a[2]);
const n3 = (a) => { const l = mag(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

function fmtDist(m) {
  if (m >= 1e6) return (m / 1e6).toFixed(2) + ' Mm';
  if (m >= 1e3) return (m / 1e3).toFixed(0) + ' km';
  return m.toFixed(0) + ' m';
}

export class Autopilot {
  constructor({ env, controller, onWarpStart, onWarpStop, onStatus, onFinish, onMatchVel, onUndock, getPlayerDef }) {
    this.onUndock = onUndock;
    this.env = env;
    this.controller = controller;
    this.getPlayerDef = getPlayerDef ?? (() => null);
    this.onWarpStart = onWarpStart;
    this.onWarpStop = onWarpStop;
    this.onStatus = onStatus;
    this.onFinish = onFinish;
    this.onMatchVel = onMatchVel;
    this.mode = 'none';   // none | orbit-transfer | orbit-hold | intercept-* | warp-intercept | match-vel | wormhole
    this.orbit = null;
    this.ic = null;
    this.mv = null;
    this.wi = null;
    this.wh = null;
    this.land = null;
  }

  get active() { return this.mode !== 'none'; }

  /** 玩家高精度包装（center/relBody 供 coord 工具用） */
  _pe() {
    return { pos: this.env.p, center: this.env.relBase.center, relBody: this.env.rel };
  }

  /** 把玩家精确落到「目标锚天体中心 + rel」处（换算回玩家自己的锚，不走量化 p setter） */
  _placeAtTargetRel(T, relVec) {
    const base = this.env.relBase;
    const tc = T.center ?? T.pos;
    this.env.placeRel(base, [
      (tc[0] - base.center[0]) + relVec[0],
      (tc[1] - base.center[1]) + relVec[1],
      (tc[2] - base.center[2]) + relVec[2],
    ]);
  }

  get statusText() {
    if (this.mode === 'orbit-transfer') return L('轨道转移中', 'Orbital transfer');
    if (this.mode === 'orbit-hold') return L('圆轨道盘旋', 'Orbit hold');
    if (this.mode === 'match-vel') return L('速度同步', 'Velocity match');
    if (this.mode === 'wormhole' && this.wh) {
      return L(`虫洞进近 · ${fmtDist(this.wh.dist)}`, `Wormhole approach · ${fmtDist(this.wh.dist)}`);
    }
    if (this.mode === 'warp-intercept' && this.wi?.target) {
      const d = distP(this.wi.target, this._pe());
      return this.wi.phase === 'formation'
        ? L(`曲速伴飞 · ${fmtDist(d)}`, `Warp formation · ${fmtDist(d)}`)
        : L(`曲速拦截 · ${fmtDist(d)}`, `Warp intercept · ${fmtDist(d)}`);
    }
    if (this.mode === 'landing' && this.land) {
      return this.land.phase === 'flare'
        ? L(`降落 · 缓慢接地 ${fmtDist(Math.max(0, this.land.alt))}`, `Landing · gentle descent ${fmtDist(Math.max(0, this.land.alt))}`)
        : L(`降落 · 快速下降 ${fmtDist(Math.max(0, this.land.alt))}`, `Landing · fast descent ${fmtDist(Math.max(0, this.land.alt))}`);
    }
    if (this.mode === 'intercept-direct' && this.ic?.target) {
      const d = distP(this.ic.target, this._pe());
      return L(`直线接近 · ${fmtDist(d)}`, `Direct approach · ${fmtDist(d)}`);
    }
    if (this.mode.startsWith('intercept') && this.ic?.target) {
      const d = distP(this.ic.target, this._pe());
      const ph = this.mode === 'intercept-hold'
        ? L('速度匹配', 'Velocity match')
        : (this.mode === 'intercept-chase'
          ? L('轨道追赶', 'Orbit chase')
          : (this.mode === 'intercept-capture' ? L('入轨', 'Orbit capture') : L('进入轨道', 'Orbit insertion')));
      return `${ph} · ${fmtDist(d)}`;
    }
    return '';
  }

  cancel() {
    // 拦截是高速脉冲推进：取消时退回停档并恢复到常规脉冲，避免之后 O/L 变成高速档
    if (this.mode.startsWith('intercept')) {
      if (this.env.impulseMode === 'high') this.env.setImpulse(false, 0);
      this.env.setImpulseMode('normal');
    }
    if (this.mode.startsWith('intercept') && this.env.orbitHold) this.env.stopOrbitHold();
    if (this.mode === 'warp-intercept') {
      this.wi = null;
      this._clearWarpTargetRef();
      this.env.warpFollowVel = null;
      this.onWarpStop?.();
    }
    this.env.autoVel = null;
    this.mode = 'none';
    this.ic = null;
    this.mv = null;
    this.wh = null;
    this.land = null;
  }

  /** 清掉交给 physics 的曲速导航目标引用（避免拦截结束后仍朝旧目标位移，或残留 navReached） */
  _clearWarpTargetRef() {
    this.env.navTargetPos = null;
    this.env.navArrive = Infinity;
    this.env.navReached = false;
  }

  /** 立刻放弃自动驾驶，但不触发任何曲速开关（用于切换推进方式） */
  abort() {
    if (this.mode.startsWith('intercept') && this.env.orbitHold) this.env.stopOrbitHold();
    if (this.mode === 'warp-intercept') {
      this.wi = null;
      this._clearWarpTargetRef();
      this.env.warpFollowVel = null;
      this.onWarpStop?.();
    }
    this.env.autoVel = null;
    this.mode = 'none';
    this.ic = null;
    this.mv = null;
    this.wh = null;
    this.orbit = null;
    this.land = null;
  }

  // ---------------------------------------------------------------- 圆轨道（自动选最近星球）
  startOrbit(alt_m) {
    const o = CONFIG.orbit ?? {};
    // 自动选最近的星球（不再写死地球）
    const nb = this.env.nearestBody();
    const body = nb.body;
    if (!body) return false;
    if (this.env.warpActive || this.env.warpSpeedNow > 0) this.onWarpStop?.();
    this.cancel();
    if (this.env.orbitHold) this.env.stopOrbitHold();

    const rel = relIn(this._pe(), body.center);
    const maxDist = o.maxDistFromBody_m ?? o.maxDistFromEarth_m ?? 200e6;
    if (mag(rel) > maxDist) {
      this.onStatus?.(L('离最近的星球太远，无法进入轨道', 'Too far from the nearest body to enter orbit'));
      return false;
    }
    const minAlt = Math.max((o.minAlt_km ?? 200) * 1e3, body.R * 0.02);
    const maxAlt = Math.max((o.maxAlt_km ?? 50000) * 1e3, body.R * 2);
    const alt = clamp(alt_m, minAlt, maxAlt);
    const R = body.R + alt;

    const up = n3(rel);
    const f = [this.controller.forward.x, this.controller.forward.y, this.controller.forward.z];
    let prog = sub(f, scale(up, dot(f, up)));
    if (mag(prog) < 0.2) prog = sub(this.env.v, scale(up, dot(this.env.v, up)));
    if (mag(prog) < 0.2) prog = sub([1, 0, 0], scale(up, up[0]));
    const e2 = n3(prog);
    const omega = Math.sqrt((body.mu ?? EARTH_MU) / (R * R * R));

    const bname = String(body.profile?.name ?? body.key).split(' ')[0];
    this.orbit = {
      center: body.center.slice(), bodyR: body.R, bodyName: bname, R, e1: up, e2, omega,
    };
    this.env.autoVel = this.env.v.slice();
    this.mode = 'orbit-transfer';
    this.onStatus?.(L(
      `正在飞往 ${bname} ${Math.round(alt / 1000)} km 圆轨道`,
      `Flying to ${bname} · ${Math.round(alt / 1000)} km orbit`,
    ));
    return true;
  }

  stopOrbit() {
    if (this.env.orbitHold) {
      this.env.stopOrbitHold();
      this.onStatus?.(L('已脱离轨道', 'Released from orbit'));
    }
    if (this.mode === 'orbit-transfer' || this.mode === 'orbit-hold') {
      this.cancel();
      this.mode = 'none';
    }
  }

  // ---------------------------------------------------------------- 拦截（标准流程：先入轨，再沿轨道追赶，不用曲速）
  startIntercept(target) {
    this.cancel();
    if (this.env.orbitHold) this.env.stopOrbitHold();
    if (this.env.warpActive || this.env.warpSpeedNow > 0) this.onWarpStop?.();
    const maxGear = CONFIG.impulse?.levels ?? 6;
    this.env.setImpulseMode('high');
    this.env.setImpulse(true, maxGear);     // 追赶段默认最高档
    const cfg = CONFIG.intercept ?? {};

    // 空间站是固定位姿、停靠舰被钉在母舰对接口上、巡逻舰走自定义航线：
    // 它们并不沿自己的 e1/e2 轨道绕飞，再走"插入圆轨道 → 相位追赶"永远追不上。
    // 直接按视线直线接近并停住（曲速巡逻目标请用曲速拦截）。
    if (target.static || target.dockedTo || target.patrol || target.campaignScripted) {
      // 曲速巡逻目标速度远超脉冲上限：直线拦截永远追不上，自动转入曲速追击
      if (target.patrol) {
        const tv = target.vel ?? [0, 0, 0];
        const tspd = Math.hypot(tv[0], tv[1], tv[2]);
        if (tspd > (CONFIG.impulse?.Vmax_mps ?? 400e3)) {
          const ok = this.startWarpIntercept(target);
          if (ok) {
            this.onStatus?.(L(
              `拦截 ${target.name} · 目标曲速巡航，转入曲速追击`,
              `Intercept ${target.name} · target at warp, switching to warp pursuit`,
            ));
          }
          return ok;
        }
      }
      const tlen = Number(target.def?.length_m) || 0;
      // 保持距离必须大于双方护盾椭球半径之和（再留安全余量）：
      // 否则停稳后两舰护盾重叠，碰撞每帧把玩家推开、伺服又把玩家拉回，表现为目标/画面来回抖。
      const tShieldR = Math.max(0, ...(target.def?.shield?.radius ?? [0]));
      const pDef = this.getPlayerDef?.();
      const pShieldR = Math.max(0, ...(pDef?.shield?.radius ?? [0]));
      this.ic = {
        target,
        direct: true,
        hold: Math.max(
          cfg.directHoldMin_m ?? 2200,
          tlen * (cfg.directHoldMargin ?? 0.8),
          tShieldR + pShieldR + (cfg.directHoldGap_m ?? 250),
        ),
      };
      this.mode = 'intercept-direct';
      this.onStatus?.(L(`拦截 ${target.name} · 直线接近`, `Intercept ${target.name} · direct approach`));
      return true;
    }

    const center = target.center ?? this.env.nearestBody().body.center;
    const relT = relIn(target, center);
    const Rt = mag(relT);
    let e1 = target.e1, e2 = target.e2;
    if (!e1 || !e2) {
      e1 = n3(relT);
      const n = cross(relT, target.vel ?? [0, 0, 0]);
      e2 = mag(n) > 1e-6 ? n3(cross(n3(n), e1)) : n3(cross([0, 1, 0], e1));
    }
    this.ic = {
      target, center, Rt,
      e1: e1.slice(), e2: e2.slice(),
      omegaT: target.omega ?? Math.sqrt(EARTH_MU / (Rt * Rt * Rt)),
      catchT: 0, holdT: 0,
    };
    // 轨道插入点：目标轨道面上离当前方向最近的点（爬升目标）。
    // insertRel 是相对 center 的小量偏移，全程 rel 空间算距离（远星系绝对相减会量化）。
    const relP = relIn(this._pe(), center);
    const phi0 = Math.atan2(dot(relP, e2), dot(relP, e1));
    const insertRel = add(
      scale(e1, Rt * Math.cos(phi0)),
      scale(e2, Rt * Math.sin(phi0)),
    );
    this.ic.insertRel = insertRel;
    this.ic.insert = add(center, insertRel);
    const dIns = mag(sub(insertRel, relP));
    this.mode = dIns < (cfg.arriveDist_m ?? 5e3) ? 'intercept-chase' : 'intercept-ascent';
    if (this.mode === 'intercept-chase') {
      // 已在插入点附近：直接进入目标圆轨道
      this.env.startOrbitHold({
        center, R: Rt, e1: this.ic.e1, e2: this.ic.e2, angle: phi0, omega: this.ic.omegaT,
      });
      this.ic.catchT = 0;
    }
    this.onStatus?.(L(
      `拦截 ${target.name} · ${this.mode === 'intercept-chase' ? '沿轨道追赶' : '爬升进入轨道'}`,
      `Intercept ${target.name} · ${this.mode === 'intercept-chase' ? 'orbit chase' : 'climbing to orbit'}`,
    ));
    return true;
  }

  // ---------------------------------------------------------------- 曲速拦截（以曲速追上目标舰）
  /**
   * 曲速拦截：先进入曲速，沿目标方向持续追击并按剩余距离自动减速。
   * - 目标已低速/敌舰（会被 6000 m 交战逻辑减速）：退出曲速后转入速度匹配；
   * - 目标仍在曲速巡航：保持曲速伴飞，按 Z 或手动输入脱离。
   */
  startWarpIntercept(target) {
    if (!target?.pos) return false;
    this.cancel();
    if (this.env.orbitHold) this.env.stopOrbitHold();
    if (this.env.impulseActive || this.env.impulseBraking) this.env.setImpulse(false, 0);
    // 曲速伴飞使用正常脉冲档位微调：退出高速模式，避免脱离后残留高速档/减速
    this.env.setImpulseMode('normal');
    if (this.env.warpActive) this.onWarpStop?.();
    // 巡逻敌舰：贴近到其探测范围内（默认 6000 m 内，便于曲速中开火），
    // 双方继续保持曲速伴飞（巡逻舰不因曲速中的玩家停机交战）；其余目标保持安全伴飞距离
    const lenHold = Math.max(12000, (Number(target.def?.length_m) || 300) * 8);
    const detect = CONFIG.aiCombat?.detectRange_m ?? 6000;
    const hold = target.patrol && target.def?.role === 'enemy'
      ? Math.max(2800, Math.min(lenHold, detect - 1500))
      : lenHold;
    this.env.warpFollowVel = null;
    this.wi = {
      target,
      phase: 'chase',
      minDist: Infinity,
      hold,
      waitT: 0,
      formationOffset: null,
      lastP: null,
      lastTargetPos: null,
      followUsed: null,
    };
    this.mode = 'warp-intercept';
    this.onStatus?.(L(`曲速拦截 · ${target.name}`, `Warp intercept · ${target.name}`));
    this.onWarpStart?.();
    return true;
  }

  /** 主循环在 AI 位姿更新之后调用：曲速伴飞阶段把玩家钉在目标的相对位置上 */
  postUpdate(simDt = 0) {
    const wi = this.wi;
    if (this.mode !== 'warp-intercept' || !wi) return;
    const T = wi.target;
    if (!T?.pos) return;
    const tvel = T.vel ?? [0, 0, 0];

    if (wi.phase === 'formation') {
      // 曲速伴飞：位置位移已由 physics 按「曲速基准（目标速度）+ 脉冲微调相对速度」推进。
      // 这里只校正基准速度的误差：巡逻舰到达航点瞬间会掉头，上一帧的基准方向已失效，
      // 用目标本帧实际位移替换基准位移，保证贴着目标飞；脉冲带来的相对位移原样保留。
      // 目标位移在 rel 空间实测（远星系绝对坐标相减全是 64 m~131 km 台阶）。
      const tc = T.center ?? T.pos;
      const tr = relIn(T, tc);
      if (this.env.warpActive && simDt > 0) {
        const prev = wi.lastTarget ?? { c: tc, r: tr };
        const follow = wi.followUsed ?? tvel;
        const err = [
          (tc[0] - prev.c[0]) + (tr[0] - prev.r[0]) - follow[0] * simDt,
          (tc[1] - prev.c[1]) + (tr[1] - prev.r[1]) - follow[1] * simDt,
          (tc[2] - prev.c[2]) + (tr[2] - prev.r[2]) - follow[2] * simDt,
        ];
        this.env.nudgeRel(err[0], err[1], err[2]);
        // 相对速度 = physics 本帧相对基准的脉冲微调速度；换到目标新速度上
        const relV = sub(this.env.v, follow);
        this.env.v = add(tvel, relV);
        this.env.warpSpeedNow = mag(tvel);
        // 防穿插：太贴近目标时沿视线推开并清掉朝目标的相对速度
        const off = dPos(this._pe(), T);
        const dOff = mag(off);
        const minSep = Math.max(800, (Number(T.def?.length_m) || 300) * 2);
        if (dOff < minSep) {
          const u = dOff > 1e-6 ? scale(off, 1 / dOff) : [0, 1, 0];
          this._placeAtTargetRel(T, add(tr, scale(u, minSep)));
          const vr = dot(sub(this.env.v, tvel), u);
          if (vr < 0) this.env.v = add(this.env.v, scale(u, -vr));
        }
        this.controller.position.set(this.env.p[0], this.env.p[1], this.env.p[2]);
        wi.formationOffset = dPos(this._pe(), T);
      }
      wi.lastTarget = { c: tc.slice(), r: tr.slice() };
      wi.lastTargetPos = T.pos.slice();
      wi.lastP = this.env.p.slice();
      return;
    }

    // 曲速还在蓄力/拉长（或本帧没有推进物理时间）：只记录起点，等进入曲速再追
    if (!this.env.warpActive || !(simDt > 0)) {
      wi.lastP = this.env.p.slice();
      return;
    }

    // 曲速追击：直接朝目标**当前帧**位置按指数收敛（时间常数 0.22 s），并受当前曲速上限约束。
    // 不用 physics 的导航位移（navTargetPos）：它每个子步最多只能走"到目标剩余距离的一半"，
    // 而巡逻敌舰以 39c 巡航时每帧就会跳走 ~2e8 m —— 1× 下每帧只有 1 个子步，
    // 玩家永远只能追到目标上一帧的影子上（伴随船头转向持续左右摆、永远进不了停靠圈）。
    // 这里每帧按目标最新位置直接落位，轨迹是直线收拢，不会振荡。
    // 距离/位移全程 rel 小量空间（远星系绝对坐标相减/加小步全是量化台阶）。
    const rel = dPos(T, this._pe());
    const dist = mag(rel);
    if (!(dist > 1e-6)) { wi.lastP = this.env.p.slice(); return; }
    const dir = scale(rel, 1 / dist);
    const rem = Math.max(0, dist - wi.hold);
    const maxSpeed = warpSpeed(this.env.warpFactor);
    // 速度 = 目标沿接近方向的退行分量 + 剩余距离的指数收拢项，再封顶当前曲速上限。
    // 不能只用纯比例收拢（rem/τ）：那样收敛速率 rem/τ 低于目标速度时会被永远拖在后方
    // （平衡距离 = 目标速度 × τ，39c 下高达数亿米）。叠加退行分量后，相对距离按 τ 收敛。
    const tau = 0.35;
    const vAlong = Math.max(0, dot(tvel, dir));
    const want = (vAlong + rem / tau) * simDt;
    const step = Math.min(want, maxSpeed * simDt, rem);
    const speedNow = step / simDt;
    this.env.nudgeRel(dir[0] * step, dir[1] * step, dir[2] * step);
    this.env.v = scale(dir, speedNow);
    this.env.warpSpeedNow = speedNow;
    this.env.warpSpeedLimit = Math.max(1, speedNow);
    wi.lastP = this.env.p.slice();
    this.controller.position.set(this.env.p[0], this.env.p[1], this.env.p[2]);

    const newDist = dist - step;
    wi.minDist = Math.min(wi.minDist, newDist);
    if (newDist > wi.hold + 1000) return;

    const targetSpeed = mag(tvel);
    // 普通轨道速度约 6–8 km/s；只有真正的高速曲速巡航目标才进入伴飞
    // 巡逻敌舰在曲速中不会被交战逻辑减速，需保持伴飞贴近（停手由 update 里的减速分支接管）
    if (targetSpeed < 50e3 || (T.def?.role === 'enemy' && !T.patrol)) {
      this._finishWarpIntercept(T);
    } else {
      // 目标仍在曲速：保持曲速伴飞（双方都在曲速中），玩家可用 O/L 脉冲微调相对速度
      wi.phase = 'formation';
      wi.formationOffset = dPos(this._pe(), T);
      wi.lastP = this.env.p.slice();
      const tc = T.center ?? T.pos;
      wi.lastTarget = { c: tc.slice(), r: relIn(T, tc) };
      wi.lastTargetPos = T.pos.slice();
      wi.followUsed = tvel.slice();
      this.env.navTargetPos = null;
      this.env.navArrive = Infinity;
      this.env.navReached = false;
      this.env.warpSpeedLimit = Infinity;
      this.env.warpFollowVel = tvel.slice();
      this.env.v = tvel.slice();
      this.env.warpSpeedNow = targetSpeed;
      this.onStatus?.(L('曲速伴飞 · 已追上目标（O/L 微调航速，Z 脱离）', 'Warp formation · target caught (O/L trim, Z disengage)'));
    }
  }

  /** 曲速拦截收尾：退曲速、补上目标速度并转入速度匹配（目标减速到非曲速时调用） */
  _finishWarpIntercept(T) {
    this._clearWarpTargetRef();
    this.env.warpFollowVel = null;
    this.onWarpStop?.();
    this.env.v = (T?.vel ?? [0, 0, 0]).slice();
    this.env.warpSpeedNow = 0;
    this.mode = 'none';
    this.wi = null;
    this.startVelocityMatch(T, true);
    this.onFinish?.(L('曲速拦截完成 · 已与目标同速', 'Warp intercept complete · matched target velocity'));
  }

  _updateWarpIntercept(dt) {
    const wi = this.wi;
    const T = wi?.target;
    if (!wi || !T || T.dead || !T.pos) { this.cancel(); return; }
    const rel = dPos(T, this._pe());
    const dist = mag(rel) || 1;
    const los = scale(rel, 1 / dist);
    // 曲速机动可以快速把船头对准目标（镜头在船后，机头不对着目标就看不见它）
    this.controller.aimAt(los, (540 * DEG) * dt);

    // 曲速伴飞：双方都保持在曲速中；目标若真的减速（< 50 km/s）才退出曲速转入速度匹配
    if (wi.phase === 'formation') {
      const tvel = T.vel ?? [0, 0, 0];
      if (mag(tvel) < 50e3) { this._finishWarpIntercept(T); return; }
      // 目标速度作为 physics 的曲速基准速度，玩家的 O/L 档位和 RCS 微调相对速度叠加其上
      this.env.navTargetPos = null;
      this.env.navArrive = Infinity;
      this.env.navReached = false;
      this.env.warpSpeedLimit = Infinity;
      this.env.warpFollowVel = tvel.slice();
      wi.followUsed = tvel.slice();
      return;
    }

    this._clearWarpTargetRef();
    if (!this.env.warpActive) {
      wi.waitT += dt;
      wi.lastP = this.env.p.slice();
      // 曲速启动有 2 s 演出；超过 3.5 s 仍未进入曲速则放弃
      if (wi.waitT > 3.5) {
        this.onStatus?.(L('曲速启动失败', 'Warp start failed'));
        this.cancel();
      }
      return;
    }
    // 追击位移由 postUpdate 直接驱动；这里把 physics 自身的曲速位移清零，
    // 避免沿船头叠加位移或触发导航到达保护
    this.env.warpSpeedLimit = 0;
  }

  // ---------------------------------------------------------------- 速度同步（锁定后按 E）
  /** 与锁定舰同步速度：保持当前相对位置，2 秒内把相对速度降为 0；sync=true 时完成后进入持续同步 */
  startVelocityMatch(target, sync = false) {
    this.cancel();
    if (this.env.orbitHold) this.env.stopOrbitHold();
    if (this.env.warpActive || this.env.warpSpeedNow > 0) this.onWarpStop?.();
    if (this.env.impulseActive || this.env.impulseBraking) this.env.setImpulse(false, 0);
    this.mv = { target, t: 0, sync };
    this.mode = 'match-vel';
    this.onStatus?.(L(`速度同步 · ${target.name}`, `Velocity match · ${target.name}`));
    return true;
  }

  // ---------------------------------------------------------------- 每帧推进
  update(dt) {
    if (this.mode === 'orbit-transfer') this._updateOrbitTransfer(dt);
    else if (this.mode === 'orbit-hold') this._updateOrbitHold();
    else if (this.mode === 'warp-intercept') this._updateWarpIntercept(dt);
    else if (this.mode.startsWith('intercept')) this._updateIntercept(dt);
    else if (this.mode === 'match-vel') this._updateVelocityMatch(dt);
    else if (this.mode === 'wormhole') this._updateWormhole(dt);
    else if (this.mode === 'landing') this._updateLanding(dt);
  }

  // ---------------------------------------------------------------- 自动降落（最近星球 · 当前径向点）
  startLanding() {
    const env = this.env;
    const nb = env.nearestBody();
    const body = nb?.body;
    if (!body || !(body.R > 0)) return false;
    const up = n3(nb.offset);
    const surfR = env.surfaceRadiusOf(body, up);
    const alt = nb.dist - surfR - env.restHeight;
    if (!(alt > 1)) {
      this.onStatus?.(L('已在地面上', 'Already on the ground'));
      return false;
    }
    if (alt > 3e7) {
      this.onStatus?.(L('离星球太远，无法自动降落', 'Too far from the planet to auto-land'));
      return false;
    }
    this.cancel();
    this.onUndock?.();
    if (env.orbitHold) env.stopOrbitHold();
    if (env.warpActive || env.warpSpeedNow > 0) this.onWarpStop?.();
    if (env.impulseActive || env.impulseBraking) env.setImpulse(false, 0);
    env.setImpulseMode('normal');
    this.land = { body, up, alt, phase: 'descend', t: 0 };
    this.mode = 'landing';
    const bname = String(body.profile?.name ?? body.key ?? 'planet').split(' ')[0];
    this.onStatus?.(L(`自动降落 · ${bname} · 高度 ${Math.round(alt)} m`, `Auto-land · ${bname} · alt ${Math.round(alt)} m`));
    return true;
  }

  /**
   * 降落两段：
   *   descend —— 机腹朝下沿当地径向快速降到很低高度（约 1.5 s 时间常数收敛，限速 30 km/s）；
   *   flare   —— 最后 120 m 由很慢的垂直速度（≈1.2 m/s）平缓接地。
   * 全程把机头平滑摆平到当地切向（aimAttitude 转角受限），不改水平位置，镜头不会因为俯仰贴地突变。
   */
  _updateLanding(dt) {
    const env = this.env;
    const ld = this.land;
    if (!ld) { this.cancel(); return; }
    const nb = env.nearestBody();
    const up = n3(nb.offset);
    const surfR = env.surfaceRadiusOf(nb.body, up);
    const alt = nb.dist - surfR - env.restHeight;
    ld.alt = alt;

    // 姿态：up = 当地径向（机腹朝下），机头投到水平切向，按转角上限慢慢摆平
    const f = [this.controller.forward.x, this.controller.forward.y, this.controller.forward.z];
    let horiz = sub(f, scale(up, dot(f, up)));
    if (mag(horiz) < 0.15) {
      const u0 = [this.controller.up.x, this.controller.up.y, this.controller.up.z];
      horiz = sub(u0, scale(up, dot(u0, up)));
      if (mag(horiz) < 0.05) horiz = sub([1, 0, 0], scale(up, up[0]));
    }
    const fwdH = n3(horiz);
    const turn = (CONFIG.intercept?.turnRateDeg_s ?? 22) * DEG * dt;
    this.controller.aimAttitude(fwdH, up, turn, fwdH);

    const FLARE_ALT = 120;
    let vDown;
    if (alt > FLARE_ALT) {
      ld.phase = 'descend';
      vDown = clamp(alt / 1.6, 60, 30000);
    } else {
      ld.phase = 'flare';
      vDown = clamp(alt / 3.5, 1.2, 40);
    }
    env.autoVel = scale(up, -vDown);
    if (env.groundContact || alt <= 0.05) {
      env.autoVel = null;
      env.v = [0, 0, 0];
      env.setImpulse(false, 0);
      this.mode = 'none';
      this.land = null;
      this.onFinish?.(L('已平稳着陆 · 按 F 出舱', 'Smooth touchdown · press F to disembark'));
    }
  }

  _updateOrbitTransfer(dt) {
    const env = this.env;
    const o = this.orbit;
    const rel = relIn(this._pe(), o.center);
    const phi = Math.atan2(dot(rel, o.e2), dot(rel, o.e1));
    const c = Math.cos(phi), s = Math.sin(phi);
    // 轨道目标点用「相对 center 的小量偏移」表示，误差在 rel 空间算（远星系不量化）
    const off = add(scale(o.e1, o.R * c), scale(o.e2, o.R * s));
    const prograde = add(scale(o.e1, -s), scale(o.e2, c));
    const targetVel = scale(prograde, o.R * o.omega);
    const err = sub(off, rel);
    const dErr = mag(err);
    const cfg = CONFIG.orbit ?? {};
    const close = Math.min(dErr * 0.8, cfg.transferMaxSpeed_mps ?? 60e3);
    env.autoVel = add(targetVel, scale(n3(err), close));
    // 船头沿目标切向（顺行），平滑转向
    this.controller.aimAt(prograde, 0.6 * dt);

    const dv = mag(sub(targetVel, env.v));
    if (dErr < (cfg.engageDist_m ?? 1500) && dv < (cfg.engageDv_mps ?? 40)) {
      env.startOrbitHold({
        center: o.center, bodyR: o.bodyR, bodyName: o.bodyName,
        R: o.R, e1: o.e1, e2: o.e2, angle: phi, omega: o.omega,
      });
      this.mode = 'orbit-hold';
      this.orbit = null;
      this.onStatus?.(L('已进入圆轨道', 'Entered circular orbit'));
    }
  }

  _updateOrbitHold() {
    if (!this.env.orbitHold) {
      this.mode = 'none';
      this.onStatus?.(L('轨道已解除', 'Orbit disengaged'));
    }
  }

  _updateVelocityMatch(dt) {
    const env = this.env;
    const T = this.mv?.target;
    if (!T?.vel) { this.cancel(); return; }
    env.autoVel = T.vel.slice();
    this.mv.t += dt;
    if (this.mv.t >= (CONFIG.velocityMatch?.time_s ?? 2)) {
      const sync = this.mv.sync;
      env.autoVel = null;
      env.v = T.vel.slice();       // 2 秒内必然完成：直接对齐，相对速度归零
      this.mode = 'none';
      this.mv = null;
      this.onMatchVel?.(T, sync);  // sync=true：保持持续速度同步；false：交给随动保持
      this.onFinish?.(L('已与目标同速', 'Matched target velocity'));
    }
  }

  _updateIntercept(dt) {
    const T = this.ic?.target;
    if (!T || !T.pos) { this.cancel(); return; }
    if (this.mode === 'intercept-direct') { this._updateInterceptDirect(dt); return; }
    if (this.mode === 'intercept-ascent') { this._updateInterceptAscent(dt); return; }
    if (this.mode === 'intercept-capture') { this._updateInterceptCapture(dt); return; }
    if (this.mode === 'intercept-chase') { this._updateInterceptChase(dt); return; }
    this._updateInterceptHold(dt);
  }

  /** 固定目标（空间站 / 停靠舰）：视线直线接近，速度按剩余距离指数收敛，近处停住 */
  _updateInterceptDirect(dt) {
    const env = this.env;
    const ic = this.ic;
    const T = ic?.target;
    const cfg = CONFIG.intercept ?? {};
    const hold = ic.hold ?? (cfg.directHoldMin_m ?? 2200);
    const turn = (cfg.directTurnRateDeg_s ?? 32) * DEG;

    const rel = dPos(T, this._pe());
    const dist = mag(rel) || 1;
    const los = n3(rel);
    const tvel = T.vel ?? [0, 0, 0];
    const tspeed = mag(tvel);
    const maxSpeed = CONFIG.impulse?.Vmax_mps ?? 400e3;
    // 沿视线可用的最大相对接近速度：叠加目标自身速度后仍不超过高速脉冲上限。
    // 例：迎面 267 km/s 的目标，400 km/s 的脉冲可飞出 667 km/s 的相对接近速度；
    // 只按“自身速度减去目标速度”限幅会让高速目标永远被拖在远处。
    const tvLos = dot(tvel, los);
    const tSpd2 = tvel[0] * tvel[0] + tvel[1] * tvel[1] + tvel[2] * tvel[2];
    const reach = maxSpeed * maxSpeed - tSpd2;
    const closeCap = reach > 0
      ? Math.max(0, -tvLos + Math.sqrt(tvLos * tvLos + reach))
      : Math.max(0, -tvLos);
    const closing = clamp(
      (dist - hold) * (cfg.directCloseRate ?? 0.55),
      0,
      closeCap,
    );
    let desired = add(tvel, scale(los, closing));
    const dMag = mag(desired);
    if (dMag > maxSpeed) desired = scale(desired, maxSpeed / dMag);
    const aim = mag(desired) > 1e-6 ? n3(desired) : los;
    this.controller.aimAt(aim, turn * dt);
    // 高速目标（如 267 km/s 的博格方块）：直接按 desired 速度飞行。
    // 若仍用机头对齐门控，贴近时 desired 要从“迎头飞向目标”翻成“与目标同向飞行”，
    // 机头 180° 转不过来就会把速度压到 0，目标直接擦身而过、永远停不住。
    env.autoVel = tspeed > 50e3 ? desired : this._noseVel(aim, mag(desired), 0.35);

    const speed = mag(env.v);
    const dv = mag(sub(tvel, env.v));
    const settled = dist < hold + 500 && (tspeed > 200 ? dv < 2000 : speed < 150);
    ic.settleT = settled ? (ic.settleT ?? 0) + dt : 0;
    if (ic.settleT >= 0.4) {
      const tvelNow = T.vel ?? [0, 0, 0];
      env.autoVel = null;
      env.v = tvelNow.slice();
      env.setImpulse(false, 0);
      env.setImpulseMode('normal');
      this.mode = 'none';
      this.ic = null;
      this.onMatchVel?.(T, true);          // 拦截完成 → 自动进入长期速度同步
      this.onFinish?.(L('已抵达目标附近 · 速度同步保持', 'Arrived near target · holding velocity match'));
    }
  }

  /** 只沿船头正方向给速度：机头还没对准就先压住速度，绝不让船侧飞/倒飞 */
  _noseVel(aim, speed, align0 = 0.5) {
    const fw = this.controller.forward;
    const fwd = [fw.x, fw.y, fw.z];
    const align = dot(fwd, aim);
    const gate = clamp((align - align0) / 0.4, 0, 1);
    return scale(fwd, speed * gate);
  }

  // ---------------------------------------------------------------- 虫洞进近
  /** site: { anchor, offset, normal, radius } —— 由 BajoranWormholeSystem 提供 */
  startWormhole(site) {
    if (!site) return false;
    this.cancel();
    // 若当前停靠在空间站/母船上，先解除对接：否则 docking.syncDocked 会每帧把
    // 姿态钉死在停靠端口、位置钉在停靠点，自动驾驶的转向/推进全被抹掉，船原地不动。
    this.onUndock?.();
    if (this.env.orbitHold) this.env.stopOrbitHold();
    if (this.env.warpActive || this.env.warpSpeedNow > 0) this.onWarpStop?.();
    if (this.env.impulseActive || this.env.impulseBraking) this.env.setImpulse(false, 0);
    this.env.setImpulseMode('normal');
    this.wh = { site, t: 0, dist: Infinity };
    this.mode = 'wormhole';
    this.onStatus?.(L(
      `虫洞进近 · ${site.label ?? '虫洞'}`,
      `Wormhole approach · ${site.label ?? 'Wormhole'}`,
    ));
    return true;
  }

  /**
   * 虫洞进近（保留三段式 goto → align → run，但段间不停车、无等待，一口气连贯飞入）：
   *   goto  —— 飞向洞口法线外侧 44 km 的盘前对准点（保证 40 km 外完成对准，从正面进）；
   *   align —— 进至对准点前 4 km 就开始边飞边平滑转向洞心，按对准程度给推进（保底 600 m/s，
   *            绝不收油停住），姿态俯仰/偏航/滚转连续过渡；
   *   run   —— 机头对准后保持 3000 m/s 沿轴飞入，持续对洞心做极平滑微调。
   * 位置全用「relBase 相对坐标」算：Idran 端绝对坐标 ULP 131 km，用 env.p 终端段会失准。
   */
  _updateWormhole(dt) {
    const env = this.env;
    const wh = this.wh;
    const S = wh?.site;
    if (!S) { this.cancel(); return; }
    const cfg = CONFIG.intercept ?? {};
    const turn = (cfg.turnRateDeg_s ?? 22) * DEG;

    const base = env.relBase.center;
    const ac = S.anchor.center;
    const holeRel = [
      S.offset[0] + (ac[0] - base[0]),
      S.offset[1] + (ac[1] - base[1]),
      S.offset[2] + (ac[2] - base[2]),
    ];
    const n = S.normal;
    const toHole = sub(holeRel, env.rel);
    const dist = mag(toHole) || 1;
    wh.dist = dist;
    if (!wh.phase) wh.phase = 'goto';

    // 船在盘面的哪一侧：对准点放在同一侧的法线上，保证从正面沿轴进
    const side = dot(sub(env.rel, holeRel), n) >= 0 ? 1 : -1;
    const gateD = Math.max(S.radius * 5.5, 44e3);
    const gate = add(holeRel, scale(n, side * gateD));

    if (wh.phase === 'goto') {
      const toGate = sub(gate, env.rel);
      const gateDist = mag(toGate);
      const los = gateDist > 1 ? n3(toGate) : n3(toHole);
      // 越近越收油，但保底 900 m/s 进近，不停车
      const closing = clamp(gateDist * 0.2, 900, 60e3);
      this.controller.aimAt(los, turn * dt);
      env.autoVel = this._noseVel(los, closing, 0.25);
      // 提前 4 km 进入边飞边转向，让转向过程与进近连成一体
      if (gateDist < 4e3) wh.phase = 'align';
    } else if (wh.phase === 'align') {
      // 边飞边把机头转向洞心：对准程度越高推进越快，最慢也保留 600 m/s，绝不停住等待
      const los = n3(toHole);
      this.controller.aimAt(los, turn * dt);
      const fw = this.controller.forward;
      const align = clamp(fw.x * los[0] + fw.y * los[1] + fw.z * los[2], 0, 1);
      const v = 600 + 2400 * align;
      env.autoVel = [fw.x * v, fw.y * v, fw.z * v];
      const err = Math.acos(align);
      if (err < 0.05) {
        wh.phase = 'run';
        this.onStatus?.(L('虫洞已对准 · 保持直行飞入', 'Wormhole aligned · flying in'));
      }
    } else {
      // 机头已对准：沿轴保持 3000 m/s 飞入，只留极小的平滑指向微调
      const los = n3(toHole);
      this.controller.aimAt(los, turn * dt);
      const fw = this.controller.forward;
      env.autoVel = [fw.x * 3000, fw.y * 3000, fw.z * 3000];
    }

    wh.t += dt;
    if (wh.t > 150) {
      this.onFinish?.(L('虫洞未开启 · 已中止进近', 'Wormhole not open · approach aborted'));
      this.cancel();
    }
  }

  /** 第一段：先垂直离开地面，高空再移向轨道插入点（不贴地飞行）；机头即飞行方向 */
  _updateInterceptAscent(dt) {
    const env = this.env;
    const ic = this.ic;
    const cfg = CONFIG.intercept ?? {};
    const turn = (cfg.turnRateDeg_s ?? 22) * DEG;
    const relP = relIn(this._pe(), ic.center);
    const up = n3(relP);
    const r = mag(relP);
    const gap = ic.Rt - r;
    const vUpMax = cfg.climbMaxSpeed_mps ?? 300e3;
    // 双向径向修正：半径过冲后必须能降回来，否则会卡在轨道外永远到不了插入点
    const vUp = clamp(gap / Math.max(cfg.climbTime_s ?? 4, 0.1), -vUpMax, vUpMax);
    // 横向转移只在离地后逐步展开，低空保持纯垂直爬升（插入点用 rel 小量偏移）
    const toIns = sub(ic.insertRel ?? sub(ic.insert, ic.center), relP);
    const dIns = mag(toIns);
    const lat = sub(toIns, scale(up, dot(toIns, up)));
    const f = clamp((env.altitude - (cfg.lateralFromAlt_m ?? 100e3)) / 400e3, 0, 1);
    const vLat = scale(n3(lat), Math.min(
      cfg.lateralMax_mps ?? 400e3,
      mag(lat) * f / Math.max(cfg.lateralTime_s ?? 1.2, 1e-3),
    ));
    let v = add(scale(up, vUp), vLat);
    if (mag(v) < 1) v = scale(n3(dIns > 1 ? toIns : up), 1);
    const aim = n3(v);
    this.controller.aimAt(aim, turn * dt);
    env.autoVel = this._noseVel(aim, mag(v));

    if (dIns < (cfg.insertSwitch_m ?? 200e3)) {
      // 已接近轨道：转入纯追踪捕获段，最后一段沿切向贴进圆轨道
      this.mode = 'intercept-capture';
      this.onStatus?.(L('接近轨道 · 入轨', 'Approaching orbit · capture'));
      this._updateInterceptCapture(dt);
    }
  }

  /** 入轨段：瞄准圆轨道上前方一段弧的"胡萝卜"做纯追踪，越近越沿切向，机头始终是飞行方向 */
  _updateInterceptCapture(dt) {
    const env = this.env;
    const ic = this.ic;
    const cfg = CONFIG.intercept ?? {};
    const turn = (cfg.turnRateDeg_s ?? 22) * DEG;
    const R = ic.Rt;
    const rel = relIn(this._pe(), ic.center);
    const phi = Math.atan2(dot(rel, ic.e2), dot(rel, ic.e1));
    const cphi = phi + (cfg.carrotLead_rad ?? 0.03);
    // “胡萝卜”与投影点都用相对 center 的小量偏移，误差在 rel 空间算
    const carrotRel = add(
      scale(ic.e1, R * Math.cos(cphi)),
      scale(ic.e2, R * Math.sin(cphi)),
    );
    const e = sub(carrotRel, rel);
    const err = mag(e);
    const tang = add(scale(ic.e1, -Math.sin(phi)), scale(ic.e2, Math.cos(phi)));
    const aim = n3(err > 1 ? e : tang);
    this.controller.aimAt(aim, turn * dt);
    const spd = Math.min(
      cfg.captureSpeedMax_mps ?? 80e3,
      err / Math.max(cfg.captureTime_s ?? 0.5, 1e-3),
    );
    env.autoVel = this._noseVel(aim, spd);

    // 与目标圆轨道的距离（含轨道面外偏差）
    const projRel = add(
      scale(ic.e1, R * Math.cos(phi)),
      scale(ic.e2, R * Math.sin(phi)),
    );
    if (mag(sub(projRel, rel)) < (cfg.engageCircle_m ?? 12e3)) {
      env.startOrbitHold({
        center: ic.center, R, e1: ic.e1, e2: ic.e2,
        angle: phi, omega: ic.omegaT,
      });
      this.mode = 'intercept-chase';
      ic.catchT = 0;
      this.onStatus?.(L('已进入轨道 · 沿轨道追赶', 'In orbit · chasing along orbit'));
    }
  }

  /** 第二段：在目标圆轨道上平滑追赶（轨道保持推进，切向速度逐级加码） */
  _updateInterceptChase(dt) {
    const env = this.env;
    const ic = this.ic;
    const cfg = CONFIG.intercept ?? {};
    const oh = env.orbitHold;
    if (!oh) { this.cancel(); return; }
    const relT = relIn(ic.target, ic.center);
    const phiT = Math.atan2(dot(relT, ic.e2), dot(relT, ic.e1));
    let dphi = phiT - oh.angle;
    dphi = Math.atan2(Math.sin(dphi), Math.cos(dphi));   // 相位差（-π..π）

    ic.catchT += dt;
    const vmax = CONFIG.impulse?.Vmax_mps ?? 1.6e6;
    const wMax = vmax / Math.max(ic.Rt, 1);
    const ramp = Math.min(1, ic.catchT / Math.max(cfg.catchRamp_s ?? 1.5, 1e-3));
    oh.omega = ic.omegaT + clamp(
      dphi / Math.max(cfg.catchTime_s ?? 2.5, 0.1),
      -wMax * ramp, wMax * ramp,
    );

    const toT = dPos(ic.target, this._pe());
    const dist = mag(toT);
    if (dist < (cfg.finalApproach_m ?? 60e3)) {
      env.stopOrbitHold();
      this.mode = 'intercept-hold';
      ic.holdT = 0;
      // 当帧就接管速度，避免一帧空档让脉冲引擎全速冲出去
      const los = n3(toT);
      const hold = cfg.holdDist_m ?? 2200;
      env.autoVel = add(ic.target.vel, scale(los, clamp(
        (dist - hold) / Math.max(cfg.closeTime_s ?? 2.5, 0.1), 0, 12e3,
      )));
    }
  }

  /** 第三段：速度匹配（与目标同速保持） */
  _updateInterceptHold(dt) {
    const env = this.env;
    const ic = this.ic;
    const T = ic.target;
    const cfg = CONFIG.intercept ?? {};
    const hold = cfg.holdDist_m ?? 2200;
    const turn = (cfg.turnRateDeg_s ?? 22) * DEG;
    const rel = dPos(T, this._pe());
    const dist = mag(rel) || 1;
    const los = n3(rel);

    const closing = clamp((dist - hold) / Math.max(cfg.closeTime_s ?? 2.5, 0.1), 0, 12e3);
    const desired = add(T.vel, scale(los, closing));
    const aim = n3(desired);
    this.controller.aimAt(aim, turn * dt);
    env.autoVel = this._noseVel(aim, mag(desired), 0.25);

    const dv = mag(sub(T.vel, env.v));
    const settled = dist < hold * 1.8 && dv < (cfg.holdDv_mps ?? 30);
    ic.holdT = settled ? ic.holdT + dt : 0;
    if (ic.holdT >= (cfg.holdTime_s ?? 1.2)) {
      env.autoVel = null;
      env.v = T.vel.slice();
      env.setImpulse(false, 0);            // 停在停档，交还手动
      env.setImpulseMode('normal');        // 交还后 O/L 回到常规（低速）脉冲
      this.mode = 'none';
      this.ic = null;
      this.onMatchVel?.(T, true);          // 拦截完成 → 自动进入长期速度同步
      this.onFinish?.(L('已与目标同速 · 速度同步保持', 'Matched target velocity · holding sync'));
    }
  }
}
