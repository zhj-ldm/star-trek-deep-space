// 对接系统：5000 m 球形探测 + 船头朝前的平滑接近 + 贴靠后把飞船锁定在目标对接口上。
// 只接管 env.autoVel 与 controller 姿态；不改变飞行物理本身。
import { Vector3, Quaternion, Matrix4 } from 'three';
import { L } from '../shared/i18n.js';
import { relIn, dPos, distP, vsub, vadd, setRel } from '../shared/coord.js';

const DETECT_R_m = 5000;
const DOCK_GAP_m = 0.6;
const TURN_DEG_S = 35;

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

/** 目标实体当前世界位姿（实体 pos/vel 为 f64 世界坐标，quat 为姿态） */
function poseOf(ent) {
  return {
    pos: new Vector3(ent.pos[0], ent.pos[1], ent.pos[2]),
    vel: new Vector3(ent.vel[0], ent.vel[1], ent.vel[2]),
    quat: ent.quat,
  };
}

/** 对接口世界位置 / 朝外方向 / 目标上方向 */
export function portWorld(target, portIndex) {
  const ports = target.def?.dockingPorts ?? [];
  const port = ports[clamp(portIndex, 0, Math.max(0, ports.length - 1))];
  if (!port) return null;
  const pos = new Vector3(...target.pos);
  const quat = target.quat;
  const Pw = new Vector3(...port.position).applyQuaternion(quat).add(pos);
  const Dw = new Vector3(...port.direction).applyQuaternion(quat).normalize();
  const axes = {
    x: new Vector3(1, 0, 0).applyQuaternion(quat),
    y: new Vector3(0, 1, 0).applyQuaternion(quat),
    z: new Vector3(0, 0, 1).applyQuaternion(quat),
  };
  const Uw = axes.y;
  return { Pw, Dw, Uw, axes, port };
}

/** v 去掉沿 n 的分量 */
function perp(v, n) {
  return v.clone().addScaledVector(n, -v.dot(n));
}

/**
 * 目标口“上方向”在停靠平面内的参考。
 * 顶部/底部对接口时 Uw 与停靠轴平行（投影≈0），改用目标本体的侧向轴，
 * 否则零向量会让姿态基退化、每帧随机翻转（视觉上一直闪）。
 */
function rollRefWorld(pw, F) {
  const ut = perp(pw.Uw, F);
  if (ut.lengthSq() > 1e-6) return ut.normalize();
  for (const c of [pw.axes.x, pw.axes.z, pw.axes.y]) {
    const p = perp(c, F);
    if (p.lengthSq() > 1e-6) return p.normalize();
  }
  return null;
}

/** 子船本地轴里挑一个与停靠轴不平行的，投影到停靠平面作为滚转参考 */
function localRollRef(quat, F) {
  for (const l of [new Vector3(0, 1, 0), new Vector3(0, 0, 1), new Vector3(1, 0, 0)]) {
    const p = perp(l.applyQuaternion(quat), F);
    if (p.lengthSq() > 1e-4) return p.normalize();
  }
  return null;
}

/** a→b 的旋转；反向平行时 setFromUnitVectors 的转轴不确定，用固定 180° 代替 */
function quatFromVectors(a, b) {
  if (a.dot(b) > -0.99999) return new Quaternion().setFromUnitVectors(a, b);
  let axis = new Vector3().crossVectors(a, new Vector3(0, 1, 0));
  if (axis.lengthSq() < 1e-8) axis.crossVectors(a, new Vector3(1, 0, 0));
  return new Quaternion().setFromAxisAngle(axis.normalize(), Math.PI);
}

/**
 * 在本船应该停成的姿态：本船对接口（优先船头方向的口）贴合目标口，
 * 本船 +Z（船头）朝向目标口内侧。没有对接口的船用船头直接贴靠。
 */
export function dockingPose(target, portIndex, shipDef, myPortIndex = null) {
  const pw = portWorld(target, portIndex);
  if (!pw) return null;
  const F = pw.Dw.clone().multiplyScalar(-1);   // 停靠后船头方向
  const ports = shipDef?.dockingPorts ?? [];
  let myPort = null;
  if (ports.length) {
    // 指定了本舰对接口就用它；否则自动挑最接近船头的口
    myPort = (myPortIndex != null && ports[myPortIndex])
      ? ports[myPortIndex]
      : ports.reduce((best, p) => {
        const d = p.direction[2];                  // 与本地 +Z（船头）的夹角余弦
        return d > best.d ? { p, d } : best;
      }, { p: ports[0], d: -Infinity }).p;
  }
  const up = new Vector3(0, 1, 0);
  let quat;
  // off = 子船相对「目标本舰」的精确偏移（小量，全精度）。远星系用绝对坐标 Pw 会把
  // 这个偏移量化成 64 m 台阶；转动时表现为对接艇一闪一闪。调用方用 target.pos + off 得绝对位姿，
  // 渲染时用「目标的高精度相对偏移 + off」即可完全消除抖动。
  let off;
  const portLocal = new Vector3(...pw.port.position).applyQuaternion(target.quat);
  if (myPort) {
    const dL = new Vector3(...myPort.direction).normalize();
    quat = quatFromVectors(dL, F);
    // 绕停靠轴把舰体上方滚到与目标上方一致
    const up0 = localRollRef(quat, F);
    const ut = rollRefWorld(pw, F);
    if (up0 && ut) {
      const ang = Math.atan2(up0.clone().cross(ut).dot(F), up0.dot(ut));
      quat = new Quaternion().setFromAxisAngle(F, ang).multiply(quat);
    }
    off = portLocal.clone()
      .sub(new Vector3(...myPort.position).applyQuaternion(quat))
      .addScaledVector(pw.Dw, DOCK_GAP_m);
  } else {
    const y = rollRefWorld(pw, F);
    if (y) {
      const x = new Vector3().crossVectors(y, F).normalize();
      const y2 = new Vector3().crossVectors(F, x).normalize();
      quat = new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(x, y2, F));
    } else {
      quat = new Quaternion();
    }
    off = portLocal.clone().addScaledVector(pw.Dw, (shipDef?.length_m ?? 100) * 0.5 + DOCK_GAP_m);
  }
  const pos = new Vector3(...target.pos).add(off);
  const upV = up.applyQuaternion(quat);
  // pose.forward 必须是"停靠后的船头方向"：局部 +Z 经 quat 转过去。
  // 只有船头对接口 (+Z) 才恰好等于停靠轴 F；船尾/侧面口时不能用 F，
  // 否则姿态与位置会各按一套方向摆放，船体会离对接口一段距离。
  const noseV = new Vector3(0, 0, 1).applyQuaternion(quat);
  return { pos, off, quat, forward: noseV, up: upV, portPos: pw.Pw, portDir: pw.Dw, dockAxis: F, portOff: portLocal };
}

export class DockingSystem {
  constructor({ env, controller, getPlayerDef, getEntities, onBanner, onBeforeDock, onDocked }) {
    this.env = env;
    this.controller = controller;
    this.getPlayerDef = getPlayerDef;
    this.getEntities = getEntities;
    this.onBanner = onBanner || (() => {});
    this.onBeforeDock = onBeforeDock || (() => {});
    this.onDocked = onDocked || (() => {});
    this.mode = 'idle';        // idle | approach | docked
    this.docked = null;        // { targetId, portIndex }
    this.targetId = null;
    this.portIndex = 0;
    this.ap = null;
    this.menuTargetId = null;
    this.myPortIndex = null;        // 菜单里选中的本舰对接口（未选 = 自动挑船头方向的口）
    this.dockMyPortIndex = null;    // 本次停靠实际使用的本舰对接口（保持在整个停靠期间）
    // 解除对接后的碰撞宽限：玩家仍停在解锁时的对接口原位时，不被原目标的护盾椭球碰撞顶开
    this.undockGrace = null;        // { targetId, rel: [x,y,z] }
    // 目标实际速度（按位移实测）：目标被冻结/静止时缓存 ent.vel 可能还是旧的轨道速度，
    // 直接拿来同步/解除对接会让本船以几 km/s 飞走
    this._mv = null;                // { id, pos, t, vel }
  }

  /** 玩家的高精度包装（center/relBody 供 coord 工具用） */
  _playerEnt() {
    return { pos: this.env.p, center: this.env.relBase.center, relBody: this.env.rel };
  }

  /** 目标在「自身锚天体中心」参考系里的高精度偏移 */
  _tRel(t) {
    return relIn(t, t.center ?? t.pos);
  }

  /** 玩家在「目标锚天体中心」参考系里的高精度偏移 */
  _pRelIn(t) {
    return relIn(this._playerEnt(), t.center ?? t.pos);
  }

  /** 把玩家精确落到「目标锚系 rel」处（换算回玩家自己的锚，不走量化 p setter） */
  _placePlayerAtTargetRel(t, relVec) {
    const base = this.env.relBase;
    const tc = t.center ?? t.pos;
    const rel = [
      (tc[0] - base.center[0]) + relVec[0],
      (tc[1] - base.center[1]) + relVec[1],
      (tc[2] - base.center[2]) + relVec[2],
    ];
    this.env.placeRel(base, rel);
  }

  /** 目标当前实际速度：每 0.12s 用位移差实测一次，首次回退到实体缓存速度。
   *  位移差在 rel 空间算（远域星系绝对坐标 ULP 64 m~131 km，直接相减全是台阶）。 */
  measureVel(t) {
    if (!t?.pos) return [0, 0, 0];
    const now = this.env.time ?? 0;
    const c = t.center ?? t.pos;
    const r = relIn(t, c);
    let m = this._mv;
    if (!m || m.id !== t.id) {
      m = this._mv = {
        id: t.id, c: c.slice(), r,
        t: now,
        vel: [t.vel[0] ?? 0, t.vel[1] ?? 0, t.vel[2] ?? 0],
      };
      return m.vel;
    }
    const dt = now - m.t;
    if (dt >= 0.12) {
      m.vel = [
        ((c[0] - m.c[0]) + (r[0] - m.r[0])) / dt,
        ((c[1] - m.c[1]) + (r[1] - m.r[1])) / dt,
        ((c[2] - m.c[2]) + (r[2] - m.r[2])) / dt,
      ];
      m.c = c.slice();
      m.r = r;
      m.t = now;
    }
    return m.vel;
  }

  get isDocked() { return this.mode === 'docked' && !!this.docked; }
  get isApproaching() { return this.mode === 'approach'; }
  get busy() { return this.mode !== 'idle'; }

  entityById(id) {
    return this.getEntities().find((s) => s.id === id) ?? null;
  }

  playerId() {
    return this.getPlayerDef()?.id ?? null;
  }

  /** 解除对接碰撞宽限：玩家仍停在解锁时的对接口相对位置附近才生效 */
  graceActive() {
    const g = this.undockGrace;
    if (!g) return false;
    const t = this.entityById(g.targetId);
    if (!t) { this.undockGrace = null; return false; }
    const d = dPos(this._playerEnt(), t);
    const rx = d[0] - g.rel[0];
    const ry = d[1] - g.rel[1];
    const rz = d[2] - g.rel[2];
    if (Math.hypot(rx, ry, rz) > 600) { this.undockGrace = null; return false; }
    return true;
  }

  graceTargetId() { return this.undockGrace?.targetId ?? null; }

  /** 由切换飞船流程直接设置停靠关系（不做动画） */
  setPlayerDocked(rel) {
    this.undockGrace = null;
    this.docked = rel ? { targetId: rel.targetId, portIndex: rel.portIndex ?? 0 } : null;
    if (this.docked) {
      this.mode = 'docked';
      // 对接完成（含停靠出生/换舰/读档）立即与目标同速，不必等下一帧 syncDocked
      const t = this.entityById(this.docked.targetId);
      if (t) {
        const tv = this.measureVel(t);
        this.env.v = [tv[0], tv[1], tv[2]];
        this.env.autoVel = [tv[0], tv[1], tv[2]];
      } else {
        this.env.autoVel = null;
      }
    } else {
      this.mode = 'idle';
      this.env.autoVel = null;
    }
    this.ap = null;
    this.targetId = null;
    this.myPortIndex = null;
    this.dockMyPortIndex = null;
  }

  /** 本舰的对接口清单（含占用的子船），菜单用来先选“用哪个口对接/解除” */
  myPorts() {
    const me = this.playerId();
    const def = this.getPlayerDef();
    const children = this.getEntities()
      .filter((e) => e.id !== me && e.dockedTo?.targetId === me);
    return (def?.dockingPorts ?? []).map((p, i) => {
      const child = children.find((c) => (c.dockedTo.port ?? 0) === i);
      return {
        index: i,
        name: L(`${i + 1}号口`, `Port ${i + 1}`),
        radius_m: p.radius_m,
        occupied: child ? { id: child.id, name: child.short ?? child.name ?? child.id } : null,
      };
    });
  }

  /** 停靠时本舰实际使用的口（与 dockingPose 的自动选择规则一致，用于菜单标注） */
  myDockedPortIndex() {
    if (this.dockMyPortIndex != null) return this.dockMyPortIndex;
    const ports = this.getPlayerDef()?.dockingPorts ?? [];
    if (!ports.length) return null;
    let best = 0;
    let bestD = -Infinity;
    ports.forEach((p, i) => {
      const d = p.direction?.[2] ?? 0;   // 与本地 +Z（船头）的夹角余弦
      if (d > bestD) { bestD = d; best = i; }
    });
    return best;
  }

  /** 菜单选择本舰对接口（对接前调用） */
  pickMyPort(index) {
    const n = this.getPlayerDef()?.dockingPorts?.length ?? 0;
    this.myPortIndex = index != null && index >= 0 && index < n ? index : null;
  }

  // ---------------------------------------------------------------- 菜单数据
  /** 5000 m 内的可对接目标（按距离排序），以及最近目标（超出范围也给出提示） */
  menuState() {
    const me = this.playerId();
    const pe = this._playerEnt();
    const list = this.getEntities()
      .filter((e) => e.id !== me && (e.def?.dockingPorts?.length ?? 0) > 0)
      .map((e) => {
        const d = distP(pe, e);
        return {
          id: e.id,
          name: e.short ?? e.name ?? e.id,
          fullName: e.name ?? e.id,
          dist: d,
          ports: e.def.dockingPorts.length,
          kind: e.def.kind ?? 'ship',
        };
      })
      .sort((a, b) => a.dist - b.dist);
    const inRange = list.filter((t) => t.dist <= DETECT_R_m);
    const sel = this.menuTargetId ? list.find((t) => t.id === this.menuTargetId) : null;
    const dockedEnt = this.docked ? this.entityById(this.docked.targetId) : null;
    // 停靠在本舰上的子船：母舰侧（含空间站）也能发起解除对接
    const children = this.getEntities()
      .filter((e) => e.id !== me && e.dockedTo?.targetId === me)
      .map((e) => {
        const port = e.dockedTo.port ?? 0;
        return { id: e.id, name: e.short ?? e.name ?? e.id, port, portName: L(`${port + 1}号口`, `Port ${port + 1}`) };
      });
    const myPorts = this.myPorts();
    const dockedMy = this.isDocked ? this.myDockedPortIndex() : null;
    return {
      myPorts,
      myPort: this.myPortIndex != null && myPorts[this.myPortIndex]
        ? { index: this.myPortIndex, name: myPorts[this.myPortIndex].name }
        : null,
      children,
      docked: this.docked
        ? {
          targetId: this.docked.targetId,
          portIndex: this.docked.portIndex,
          name: dockedEnt?.short ?? dockedEnt?.name ?? this.docked.targetId,
          myPortName: dockedMy == null ? null : L(`${dockedMy + 1}号口`, `Port ${dockedMy + 1}`),
        }
        : null,
      approaching: this.isApproaching,
      targets: inRange,
      nearest: inRange[0] ?? list[0] ?? null,
      selected: sel ? { ...sel, ports: this.portOptions(sel.id) } : null,
    };
  }

  selectTarget(id) {
    this.menuTargetId = id ?? null;
  }

  portOptions(targetId) {
    const t = this.entityById(targetId);
    if (!t) return [];
    const me = this.playerId();
    const occupants = this.getEntities()
      .filter((e) => e.id !== me && e.dockedTo?.targetId === t.id);
    return (t.def?.dockingPorts ?? []).map((p, i) => {
      const o = occupants.find((e) => (e.dockedTo.port ?? 0) === i);
      return {
        index: i,
        name: L(`${i + 1}号口`, `Port ${i + 1}`),
        radius_m: p.radius_m,
        occupied: o ? { id: o.id, name: o.short ?? o.name ?? o.id } : null,
      };
    });
  }

  // ---------------------------------------------------------------- 对接动作
  start(targetId, portIndex = 0) {
    const t = this.entityById(targetId);
    if (!t || !(t.def?.dockingPorts?.length)) {
      this.onBanner?.(L('目标没有可用的对接口', 'Target has no usable docking port'));
      return false;
    }
    if (this.isDocked) this.onBanner?.(L('已停靠，请先解除对接', 'Already docked, undock first'));
    // 先选的本舰对接口若已被子船占用，不能重复使用
    if (this.myPortIndex != null) {
      const used = this.getEntities().some((e) => e.id !== this.playerId()
        && e.dockedTo?.targetId === this.playerId() && (e.dockedTo.port ?? 0) === this.myPortIndex);
      if (used) {
        this.onBanner?.(L(
          `本舰 ${this.myPortIndex + 1}号口已被占用 · 请选择其它对接口`,
          `Your port ${this.myPortIndex + 1} is occupied · pick another port`,
        ));
        return false;
      }
    }
    // 目标若处于解除对接后的随动保持，先转为静止悬停，避免与本舰互相跟随成环
    if (t.holdTo) {
      t.holdTo = null;
      t.static = true;
      t.staticPos = t.pos.slice();
      t.staticRel = t.relBody ? t.relBody.slice() : vsub(t.pos, t.center ?? t.pos);
      t.staticQuat = t.quat.clone();
    }
    const idx = clamp(portIndex, 0, t.def.dockingPorts.length - 1);
    // 对方这个口已经停着别的船：不能占用
    const occupant = this.getEntities().find((e) => e.id !== this.playerId()
      && e.dockedTo?.targetId === t.id && (e.dockedTo.port ?? 0) === idx);
    if (occupant) {
      this.onBanner?.(L(
        `${t.short ?? t.name} ${idx + 1}号口已停靠 ${occupant.short ?? occupant.name} · 请选择其它口`,
        `${t.short ?? t.name} port ${idx + 1} is occupied by ${occupant.short ?? occupant.name} · pick another port`,
      ));
      return false;
    }
    this.onBeforeDock?.();
    const def = this.getPlayerDef();
    this.dockMyPortIndex = this.myPortIndex;
    const pose = dockingPose(t, idx, def, this.dockMyPortIndex);
    if (!pose) return false;

    // 几何全程在「目标锚天体中心」rel 小量空间里算：远域星系绝对坐标相减会被
    // 量化成 64 m~131 km 台阶 → 接近方向/距离判定来回颤。
    const tr = this._tRel(t);
    const pr = this._pRelIn(t);
    const portRel = new Vector3(
      tr[0] + pose.portOff.x, tr[1] + pose.portOff.y, tr[2] + pose.portOff.z,
    );
    const farDist = Math.max(500, (def?.length_m ?? 100) * 0.8, (t.def.length_m ?? 100) * 0.45 + 250);
    const minDist = Math.max(60, (def?.length_m ?? 100) * 0.15);   // 最小走廊长度
    const toP = new Vector3(pr[0], pr[1], pr[2]).sub(portRel);
    const dPort = toP.length();
    const axial = toP.dot(pose.portDir);                            // >0 = 在接口外侧
    const lateral = toP.clone().addScaledVector(pose.portDir, -axial).length();
    const movingTarget = Math.hypot(t.vel[0], t.vel[1], t.vel[2]) > 100;
    // 只有"确实在接口平面内侧、而且离得还远"才需要绕到走廊上；
    // 已经很近（用户常见情况）或本来就在外侧时直接进最终段，绝不先飞远再回来。
    const behind = axial < 0;
    const needStaging = behind && !movingTarget && dPort > Math.max(minDist * 3, 240);
    let stagingDist = farDist;
    let detourSide = null;
    if (needStaging) {
      // 中转半径不超过当前到接口的距离，保证路径始终向内（最短路径）
      stagingDist = clamp(
        Math.min(farDist, Math.max(minDist, Math.min(dPort * 0.9, lateral * 1.1 + minDist))),
        minDist, farDist,
      );
      const perp = toP.clone().addScaledVector(pose.portDir, -axial);
      detourSide = perp.lengthSq() > 1e-6 ? perp.normalize() : pose.up.clone();
    }

    this.mode = 'approach';
    this.docked = null;
    this.undockGrace = null;
    this.targetId = targetId;
    this.portIndex = idx;
    // 航点不再存世界坐标：目标移动/公转时每帧根据当前对接口位姿重新计算。
    // v = 平滑后的接近速度（限制加/减速度，避免指令速度突变）。
    this.ap = { stagingDist, detourSide, direct: !needStaging, leg: 0, t: 0, fast: movingTarget, v: 0 };
    this.env.autoVel = [0, 0, 0];
    this.env.setImpulse(false, 0);
    this.env.setImpulseMode('normal');
    this.onBanner?.(this.dockMyPortIndex == null
      ? L(`对接 ${t.short ?? t.name} · ${idx + 1}号口`, `Docking ${t.short ?? t.name} · port ${idx + 1}`)
      : L(
        `本舰 ${this.dockMyPortIndex + 1}号口 → ${t.short ?? t.name} · ${idx + 1}号口`,
        `Your port ${this.dockMyPortIndex + 1} → ${t.short ?? t.name} · port ${idx + 1}`,
      ));
    return true;
  }

  cancelApproach() {
    if (this.mode !== 'approach') return false;
    this.env.autoVel = null;
    this.mode = 'idle';
    this.ap = null;
    this.targetId = null;
    this.dockMyPortIndex = null;
    this.onBanner?.(L('已中止对接', 'Docking aborted'));
    return true;
  }

  undock() {
    if (!this.isDocked) return false;
    const t = this.entityById(this.docked.targetId);
    const pose = t ? dockingPose(t, this.docked.portIndex, this.getPlayerDef(), this.dockMyPortIndex) : null;
    // 解除对接 = 原地解锁：位置/姿态与停靠时完全一致（不再平移 60 m 造成“跳一下”），
    // 速度仍与母船/空间站完全同步（不额外加减速）。
    this.env.autoVel = null;
    this.env.impulseActive = false;
    this.env.impulseBraking = false;
    this.env.orbitHold = null;
    if (pose && t) {
      const tv = this.measureVel(t);
      // 原地精确解锁：rel 落位到「目标 rel + off」，与停靠时每帧钉的位置完全一致
      const tr = this._tRel(t);
      this._placePlayerAtTargetRel(t, [
        tr[0] + pose.off.x, tr[1] + pose.off.y, tr[2] + pose.off.z,
      ]);
      this.env.v = [tv[0], tv[1], tv[2]];
      this.controller.setAttitude(pose.forward, pose.up, 0);
      this.controller.position.set(this.env.p[0], this.env.p[1], this.env.p[2]);
      // 解锁时急停护盾碰撞：玩家停在接口原位（可能落在目标护盾椭球内）时不被顶开，
      // 否则解除对接后下一帧会被碰撞推开一段距离，看起来像“突然跳到接口上方”。
      // rel 用精确的停靠偏移 off（= 玩家 − 目标），不用量化绝对坐标相减。
      this.undockGrace = {
        targetId: t.id,
        rel: [pose.off.x, pose.off.y, pose.off.z],
      };
    }
    this.docked = null;
    this.mode = 'idle';
    this.dockMyPortIndex = null;
    this.myPortIndex = null;
    this.onBanner?.(L('已解除对接', 'Undocked'));
    return true;
  }

  /** 母舰侧解除对接：把停靠在本舰（含空间站）某口上的子船放出去 */
  undockChild(childId) {
    const me = this.playerId();
    const child = this.entityById(childId);
    if (!me || !child || child.dockedTo?.targetId !== me) return false;
    const parent = {
      id: me, def: this.getPlayerDef(),
      pos: this.env.p, vel: this.env.v, quat: this.controller.quaternion,
      center: this.env.relBase.center, relBody: this.env.rel,
    };
    const pose = dockingPose(parent, child.dockedTo.port ?? 0, child.def);
    child.dockedTo = null;
    if (pose) {
      // 原地解锁（位置与停靠时一致）。释放后只保留「轨道速度」：
      // 母舰被玩家操控时，推进器/脉冲产生的速度增量不算轨道速度，子船不能跟着
      // 母舰的发动机一起加速，也不能挂 holdTo 一直随动（否则永远同速跟着玩家）。
      const pr = this.env.rel;
      const rel = [pr[0] + pose.off.x, pr[1] + pose.off.y, pr[2] + pose.off.z];
      setRel(child, this.env.relBase.center, rel);
      child.bodyKey = this.env.relBase.key ?? child.bodyKey;
      child.quat.copy(pose.quat);
      child.holdTo = null;
      // 轨道速度来源：优先母舰原本的轨道参数（换舰时记录），其次玩家当前圆轨道保持
      const op = this.env.playerOrbitParams;
      const oh = (!op && this.env.orbitHold) ? this.env.orbitHold : null;
      if (op || oh) {
        const o = op ?? oh;
        const c = o.center;
        const ex = o.e1, ey = o.e2;
        // 相对轨道中心的小量偏移 + 当前相位（rad）
        const rx = rel[0] - (c[0] - this.env.relBase.center[0]);
        const ry = rel[1] - (c[1] - this.env.relBase.center[1]);
        const rz = rel[2] - (c[2] - this.env.relBase.center[2]);
        const Rc = Math.max(1, Math.hypot(rx, ry, rz));
        const phase = Math.atan2(
          (rx * ey[0] + ry * ey[1] + rz * ey[2]) / Rc,
          (rx * ex[0] + ry * ex[1] + rz * ex[2]) / Rc,
        );
        child.center = c.slice();
        child.bodyKey = o.bodyKey ?? child.bodyKey;
        child.R = Rc;
        child.e1 = ex.slice();
        child.e2 = ey.slice();
        child.omega = o.omega;
        child.phase = phase - o.omega * this.env.time;
        child.relBody = [rx, ry, rz];
        child.pos = [c[0] + rx, c[1] + ry, c[2] + rz];
        child.static = false;
        child.staticPos = null;
        child.staticRel = null;
        child.staticQuat = null;
        // 保持释放瞬间的船体朝向，不被轨道切向强制改姿
        child.fixedQuat = pose.quat.clone();
        // 轨道切向速度（与母舰原轨道一致，不含玩家发动机增量）
        const cT = Math.cos(phase), sT = Math.sin(phase);
        child.vel = [
          (-ey[0] * sT + ex[0] * cT) * Rc * o.omega,
          (-ey[1] * sT + ex[1] * cT) * Rc * o.omega,
          (-ey[2] * sT + ex[2] * cT) * Rc * o.omega,
        ];
        child.orbitLike = true;
      } else {
        // 母舰本身是定点（空间站/船坞）：轨道速度为 0，子船原地悬停，不跟随母舰发动机
        child.vel = [0, 0, 0];
        child.static = true;
        child.staticPos = child.pos.slice();
        child.staticRel = rel.slice();
        child.staticQuat = child.quat.clone();
        child.fixedQuat = null;
        child.orbitLike = false;
      }
    }
    this.onBanner?.(L(
      `已解除对接 · ${child.short ?? child.name ?? child.id}`,
      `Undocked · ${child.short ?? child.name ?? child.id}`,
    ));
    return true;
  }

  // ---------------------------------------------------------------- 每帧
  /** 接近段：航点 → 对正 → 低速贴靠 */
  updateApproach(dt) {
    if (this.mode !== 'approach') return;
    const t = this.entityById(this.targetId);
    const def = this.getPlayerDef();
    const pose = t ? dockingPose(t, this.portIndex, def, this.dockMyPortIndex) : null;
    if (!t || !pose) { this.cancelApproach(); return; }
    const ap = this.ap;
    ap.t += dt;
    if (ap.t > 120) {
      this.env.autoVel = null;
      this.mode = 'idle';
      this.ap = null;
      this.targetId = null;
      this.onBanner?.(L('对接超时：已恢复手动控制', 'Docking timed out: manual control restored'));
      return;
    }

    // 全程 rel 小量空间（目标锚系）：玩家/目标/对接口/停靠位都用高精度偏移
    const tr = this._tRel(t);
    const pr = this._pRelIn(t);
    const p = new Vector3(pr[0], pr[1], pr[2]);
    const portRel = new Vector3(
      tr[0] + pose.portOff.x, tr[1] + pose.portOff.y, tr[2] + pose.portOff.z,
    );
    const dockRel = new Vector3(
      tr[0] + pose.off.x, tr[1] + pose.off.y, tr[2] + pose.off.z,
    );
    const fwd = this.controller.forward;
    const turn = TURN_DEG_S * Math.PI / 180 * dt;

    // 航点段：船头指向航点；最终段：船头平滑过渡到对接姿态。
    // 关键：停靠点/中转点始终跟随目标的“当前”对接口位姿，而不是 start() 时的快照。
    // 否则目标在轨道上以数 km/s 移动时，飞船会飞向留在原地的旧航点，永远追不上。
    const staging = portRel.clone().addScaledVector(pose.portDir, ap.stagingDist);
    const waypoints = [];
    if (ap.detourSide) {
      let side = ap.detourSide.clone();
      side.addScaledVector(pose.portDir, -side.dot(pose.portDir));
      if (side.lengthSq() < 1e-6) side.copy(pose.up);
      waypoints.push(portRel.clone().addScaledVector(side.normalize(), ap.stagingDist));
    }
    if (!ap.direct) waypoints.push(staging);
    const wp = waypoints[ap.leg];
    let aim;
    let velDir;
    let speedTarget;
    const fast = !!ap.fast;
    if (wp) {
      const toWp = wp.clone().sub(p);
      const dWp = toWp.length();
      aim = dWp > 1e-3 ? toWp.multiplyScalar(1 / dWp) : pose.forward.clone();
      velDir = aim;
      let g = clamp((fwd.dot(aim) - 0.1) / 0.5, 0, 1);
      if (fast) g = Math.max(0.35, g);   // 移动目标：边转身边快速接近，不能一直等机头对准
      speedTarget = Math.min(fast ? 3000 : 600, Math.max(2, dWp * 0.5)) * g;
      if (dWp < (fast ? 80 : 45)) ap.leg++;
    } else {
      const toDock = dockRel.clone().sub(p);
      const d = toDock.length();
      // 距离越近速度越低：v ≈ 剩余距离 × 0.5，远段限速巡航，全程无阶跃。
      const cap = fast ? 1200 : (d > 250 ? 400 : 150);
      let g = clamp((fwd.dot(pose.forward) - 0.15) / 0.6, 0, 1);
      if (fast) g = Math.max(0.35, g);
      speedTarget = Math.min(cap, d * (fast ? 1.5 : 0.5)) * (0.25 + 0.75 * g);
      // 姿态：远距离先朝飞行方向，接近接口时平滑过渡到停靠朝向
      const travelDir = d > 1e-6 ? toDock.multiplyScalar(1 / d) : pose.forward.clone();
      const blendDist = Math.max(120, (def?.length_m ?? 100) * 1.2);
      const blend = clamp(1 - d / blendDist, 0, 1);
      aim = travelDir.clone().multiplyScalar(1 - blend).addScaledVector(pose.forward, blend);
      if (aim.lengthSq() < 1e-8) aim.copy(pose.forward);
      else aim.normalize();
      velDir = travelDir;
    }

    // 速度指令平滑：限制加/减速度，避免自动对接时速度突变（仍足以跟踪减速曲线）
    const dvMaxUp = (fast ? 300 : 100) * dt;
    const dvMaxDown = (fast ? 600 : 200) * dt;
    ap.v += clamp(speedTarget - ap.v, -dvMaxDown, dvMaxUp);
    const speed = ap.v;

    // 全程按"目标上方"为基准对齐姿态（含滚转），平着飞进口，不在贴口瞬间掰正
    this.controller.aimAttitude(aim, pose.up, turn, pose.forward);
    const tvel = this.measureVel(t);
    this.env.autoVel = [
      tvel[0] + velDir.x * speed,
      tvel[1] + velDir.y * speed,
      tvel[2] + velDir.z * speed,
    ];

    // 最终贴靠判定：位置、姿态、相对速度都到位才吸合
    const dockDist = dockRel.distanceTo(p);
    const dv = Math.hypot(
      this.env.v[0] - tvel[0], this.env.v[1] - tvel[1], this.env.v[2] - tvel[2],
    );
    const noseDot = this.controller.forward.dot(pose.forward);
    const upDot = this.controller.up.dot(pose.up);
    this.last = {
      leg: ap.leg, dockDist: +dockDist.toFixed(1),
      align: +noseDot.toFixed(3), upAlign: +upDot.toFixed(3),
      dv: +dv.toFixed(2), speed: +speed.toFixed(1),
    };
    // 目标在轨道上高速移动时，位置/速度跟踪会有几米的稳态误差；
    // 判定阈值按本船长度给余量，避免一直贴在口边却因为 1–2 m 误差不吸合。
    const snapDist = fast
      ? Math.max(10, Math.min(30, (def?.length_m ?? 100) * 0.06))
      : Math.max(6, Math.min(20, (def?.length_m ?? 100) * 0.05));
    if (ap.leg >= waypoints.length && dockDist < snapDist
      && noseDot > Math.cos(10 * Math.PI / 180)
      && upDot > Math.cos(18 * Math.PI / 180)
      && dv < (fast ? 100 : 30)) {
      // 精确吸合：直接 rel 落位（p setter + resyncRel 会把量化误差烘焙进 rel → 停靠后船颤）
      this._placePlayerAtTargetRel(t, [dockRel.x, dockRel.y, dockRel.z]);
      this.env.v = [tvel[0], tvel[1], tvel[2]];
      this.controller.setAttitude(pose.forward, pose.up, 0);
      this.controller.position.set(this.env.p[0], this.env.p[1], this.env.p[2]);
      this.env.autoVel = [tvel[0], tvel[1], tvel[2]];
      this.docked = { targetId: this.targetId, portIndex: this.portIndex };
      this.mode = 'docked';
      this.ap = null;
      this.targetId = null;
      this.onDocked?.(t, this.docked.portIndex);
      this.onBanner?.(L(
        `已对接 ${t.short ?? t.name} · ${this.docked.portIndex + 1}号口`
          + (this.dockMyPortIndex == null ? '' : `（本舰 ${this.dockMyPortIndex + 1}号口）`),
        `Docked with ${t.short ?? t.name} · port ${this.docked.portIndex + 1}`
          + (this.dockMyPortIndex == null ? '' : ` (your port ${this.dockMyPortIndex + 1})`),
      ));
    }
  }

  /** 已停靠：每帧把本船钉在目标对接口上（目标移动也跟随） */
  syncDocked() {
    if (!this.isDocked) return;
    const t = this.entityById(this.docked.targetId);
    if (!t) {
      this.docked = null;
      this.mode = 'idle';
      this.env.autoVel = null;
      return;
    }
    const pose = dockingPose(t, this.docked.portIndex, this.getPlayerDef(), this.dockMyPortIndex);
    if (!pose) return;
    const tv = this.measureVel(t);
    // 每帧精确钉在口上：目标 rel + 精确停靠偏移 off，全程小量相加。
    // 旧写法 env.p = pose.pos（绝对量化）→ resyncRel 每帧把 64 m~131 km 台阶误差
    // 烘焙进 rel，玩家船在远星系停靠时就会来回颤。
    const tr = this._tRel(t);
    this._placePlayerAtTargetRel(t, [
      tr[0] + pose.off.x, tr[1] + pose.off.y, tr[2] + pose.off.z,
    ]);
    this.env.v = [tv[0], tv[1], tv[2]];
    this.env.autoVel = [tv[0], tv[1], tv[2]];
    this.controller.setAttitude(pose.forward, pose.up, 0);
    this.controller.position.set(this.env.p[0], this.env.p[1], this.env.p[2]);
  }

  // ---------------------------------------------------------------- 切换飞船
  /**
   * 可切换的飞船：母船（本舰停靠在它上面时）+ 停靠在本舰上的子船。
   * 停靠中也能切到自己的子船（例如带着穿梭艇对接空间站后，切去驾驶穿梭艇）。
   */
  switchOptions(playerId = this.playerId()) {
    const out = [];
    if (this.docked) {
      const p = this.entityById(this.docked.targetId);
      if (p) out.push({ id: p.id, name: p.short ?? p.name, role: 'parent' });
    }
    for (const e of this.getEntities()) {
      if (e.id === playerId) continue;
      if (e.dockedTo?.targetId === playerId) {
        out.push({ id: e.id, name: e.short ?? e.name, role: 'child', port: e.dockedTo.port ?? 0 });
      }
    }
    return out;
  }
}
