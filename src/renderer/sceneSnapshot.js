// 游戏内场景运行态快照：只记录飞船（位置/姿态/速度/轨道/停靠/血量/玩家轨道保持等），
// 不记录任何星球定义或星球相对位置。世界 JSON 里每艘船的 runtime 字段由这里生成和还原。
import { Matrix4, Quaternion, Vector3 } from 'three';

const TAU = Math.PI * 2;
const EARTH_MU = 3.986004418e14;
const _x = new Vector3();
const _y = new Vector3();
const _z = new Vector3();
const _m = new Matrix4();

const num = (v, fb = 0) => (Number.isFinite(Number(v)) ? Number(v) : fb);
const arr3 = (v, fb = [0, 0, 0]) => {
  if (!v || v.length < 3) return fb.slice();
  return [num(v[0], fb[0]), num(v[1], fb[1]), num(v[2], fb[2])];
};
const quatArr = (q, fb = [0, 0, 0, 1]) => {
  if (!q) return fb.slice();
  if (Array.isArray(q)) return [num(q[0]), num(q[1]), num(q[2], 0), num(q[3], 1)];
  return [num(q.x), num(q.y), num(q.z, 0), num(q.w, 1)];
};
const normQuat = (a) => {
  const l = Math.hypot(a[0], a[1], a[2], a[3]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l, a[3] / l];
};
const norm3 = (a) => {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
const mod = (a) => {
  let x = a % TAU;
  if (x < 0) x += TAU;
  return x;
};
const bodyMapOf = (env) => new Map((env?.bodies ?? []).map((b) => [b.key, b]));

function nearestBodyToRel(env, bodyMap, refBody, rel) {
  const bc = refBody.center;
  let best = refBody;
  let bestD = Math.hypot(rel[0], rel[1], rel[2]);
  for (const b of env.bodies) {
    if (b === refBody) continue;
    // 用天体中心差 + 相对偏移求距离，避免远星系绝对坐标量化
    const dx = b.center[0] - bc[0] - rel[0];
    const dy = b.center[1] - bc[1] - rel[1];
    const dz = b.center[2] - bc[2] - rel[2];
    const d = Math.hypot(dx, dy, dz);
    if (d < bestD) {
      bestD = d;
      best = b;
    }
  }
  return best;
}

/** 当前帧实际渲染出来的高精度体心偏移（相对某天体中心）；没有渲染偏移时退回逻辑位姿 */
function actualShipPose(s, env, bodyMap, camRender) {
  const anchor = camRender
    ? [num(camRender.ax), num(camRender.ay), num(camRender.az)]
    : null;
  const camOff = camRender ? [num(camRender.x), num(camRender.y), num(camRender.z)] : [0, 0, 0];
  let refBody = bodyMap.get(s.bodyKey) ?? nearestBodyToRel(env, bodyMap, env.bodies[0], arr3(s.pos));
  let rel;
  if (Array.isArray(s.renderRel)) {
    const ac = anchor ?? refBody.center;
    const base = nearestBodyToRel(env, bodyMap, { ...refBody, center: ac }, s.renderRel);
    refBody = base;
    rel = [
      s.renderRel[0] + (ac[0] - refBody.center[0]),
      s.renderRel[1] + (ac[1] - refBody.center[1]),
      s.renderRel[2] + (ac[2] - refBody.center[2]),
    ];
  } else if (Array.isArray(s.renderCamRel) && anchor) {
    // 曲速舰队：相对镜头的渲染偏移 → 相对天体中心
    const relAnchor = [
      s.renderCamRel[0] + camOff[0],
      s.renderCamRel[1] + camOff[1],
      s.renderCamRel[2] + camOff[2],
    ];
    refBody = nearestBodyToRel(env, bodyMap, { ...refBody, center: anchor }, relAnchor);
    rel = [
      relAnchor[0] + (anchor[0] - refBody.center[0]),
      relAnchor[1] + (anchor[1] - refBody.center[1]),
      relAnchor[2] + (anchor[2] - refBody.center[2]),
    ];
  } else if (Array.isArray(s.renderRelBody)) {
    rel = arr3(s.renderRelBody);
  } else if (Array.isArray(s.relBody)) {
    rel = arr3(s.relBody);
  } else if (Array.isArray(s.staticPos) && s.center) {
    rel = [s.staticPos[0] - s.center[0], s.staticPos[1] - s.center[1], s.staticPos[2] - s.center[2]];
  } else {
    const c = s.center ?? refBody.center;
    const p = arr3(s.pos);
    rel = [p[0] - c[0], p[1] - c[1], p[2] - c[2]];
  }
  return {
    bodyKey: refBody.key,
    rel,
    quat: normQuat(quatArr(s.renderQuat ?? s.quat)),
    vel: arr3(s.vel),
  };
}

function canonicalOrbitQuat(rel, vel) {
  _z.set(vel[0], vel[1], vel[2]).normalize();
  _y.set(rel[0], rel[1], rel[2]).normalize();
  _x.crossVectors(_y, _z).normalize();
  _y.crossVectors(_z, _x).normalize();
  _m.makeBasis(_x, _y, _z);
  const q = new Quaternion().setFromRotationMatrix(_m);
  return q;
}

/** 读取某艘 AI 舰当前“眼里看到”的真实世界位姿（用于冻结时把渲染位姿烘焙成逻辑位姿） */
export function getShipActualPose(s, env, camRender) {
  return actualShipPose(s, env, bodyMapOf(env), camRender);
}

/** 捕获当前场景里全部存活飞船的运行态（玩家 + AI/空间站/残骸外的所有舰船） */
export function captureRuntimeScene(ctx) {
  const { aiShips = [], playerDef, env, controller, combat, camRender, docking, frozen = false } = ctx;
  const bodyMap = bodyMapOf(env);
  const ships = [];

  // 玩家舰
  if (playerDef?.id && env && controller) {
    const pb = bodyMap.get(env.relBase?.key) ?? env.nearestBody?.().body ?? env.bodies?.[0];
    const rt = {
      v: 1,
      mode: 'player',
      bodyKey: pb?.key ?? 'earth',
      rel: arr3(env.rel),
      vel: arr3(env.v),
      quat: normQuat(quatArr(controller.quaternion)),
      health: {
        shield: Math.max(0, num(combat?.playerHealth?.shield)),
        hull: Math.max(0, num(combat?.playerHealth?.hull)),
      },
    };
    const p = {
      throttleIndex: Math.max(0, Math.round(num(controller.throttleIndex, 2))),
      impulseMode: env.impulseMode === 'high' ? 'high' : 'normal',
      impulseLevel: num(env.impulseLevel),
      impulseActive: !!env.impulseActive,
      warpActive: !!env.warpActive,
      warpFactor: num(env.warpFactor, 1),
      orbitHold: null,
      docked: null,
      combat: combat ? {
        pulseEnergy: Math.max(0, num(combat.pulseEnergy, combat.def?.pulse?.energyMax ?? 100)),
        torpLoaded: Math.max(0, num(combat.torp?.loaded, combat.def?.torpedo?.magazine ?? 0)),
        torpReserve: Math.max(0, num(combat.torp?.reserve, combat.def?.torpedo?.reserve ?? 0)),
        cloak: !!(combat.cloak?.want || (combat.cloak?.level ?? 0) > 0.5),
      } : null,
    };
    if (env.orbitHold) {
      const oh = env.orbitHold;
      let bodyKey = null;
      for (const b of env.bodies) {
        if (b.center && oh.center && b.center[0] === oh.center[0] && b.center[1] === oh.center[1] && b.center[2] === oh.center[2]) {
          bodyKey = b.key;
          break;
        }
      }
      p.orbitHold = {
        bodyKey,
        center: arr3(oh.center),
        R: num(oh.R),
        e1: norm3(arr3(oh.e1, [1, 0, 0])),
        e2: norm3(arr3(oh.e2, [0, 0, 1])),
        angle: num(oh.angle),
        omega: num(oh.omega),
        bodyR: oh.bodyR == null ? null : num(oh.bodyR),
        bodyName: String(oh.bodyName ?? ''),
      };
    }
    if (docking?.isDocked && docking.docked) {
      p.docked = {
        targetId: String(docking.docked.targetId ?? docking.docked.id ?? ''),
        portIndex: Math.max(0, Math.round(num(docking.docked.portIndex ?? docking.portIndex))),
        myPortIndex: docking.dockMyPortIndex == null ? null : Math.max(0, Math.round(num(docking.dockMyPortIndex))),
      };
    }
    rt.player = p;
    ships.push({
      id: String(playerDef.id),
      classId: String(playerDef.classId ?? playerDef.id),
      runtime: rt,
    });
  }

  // AI/空间站等其他飞船
  for (const s of aiShips) {
    if (!s || !s.id || s.dead) continue;
    const pose = actualShipPose(s, env, bodyMap, camRender);
    const h = combat?.aiHealth?.get?.(s);
    const rt = {
      v: 1,
      bodyKey: pose.bodyKey,
      rel: pose.rel,
      vel: pose.vel,
      quat: pose.quat,
      health: {
        shield: Math.max(0, num(h?.shield ?? s.def?.health?.shield)),
        hull: Math.max(0, num(h?.hull ?? s.def?.health?.hull)),
      },
    };
    if (s.playerFleet) rt.playerFleet = true;
    if (s.dockedTo) {
      rt.mode = 'docked';
      rt.dockedTo = {
        targetId: String(s.dockedTo.targetId ?? ''),
        port: Math.max(0, Math.round(num(s.dockedTo.port))),
      };
    } else if (s.holdTo) {
      rt.mode = 'hold';
      rt.holdTo = {
        targetId: String(s.holdTo.targetId ?? ''),
        offset: arr3(s.holdTo.offset),
      };
    } else if (s.engaged || s.fleetCtl || s.campaignScripted || (s.frozenKeepPose && !s.patrol)) {
      rt.mode = 'free';
      if (s.patrol) rt.patrol = { i: s.patrol.i, dir: s.patrol.dir, speed: num(s.patrol.speed) };
    } else if (s.patrol) {
      rt.mode = 'patrol';
      rt.patrol = {
        i: Math.max(0, Math.round(num(s.patrol.i))),
        dir: s.patrol.dir < 0 ? -1 : 1,
        speed: Math.max(0, num(s.patrol.speed)),
      };
    } else if (s.static) {
      rt.mode = 'static';
    } else if (s.e1 && s.e2 && Number.isFinite(s.R) && Number.isFinite(s.omega)) {
      rt.mode = 'orbit';
      rt.orbit = {
        bodyKey: s.bodyKey,
        R: num(s.R),
        e1: norm3(arr3(s.e1, [1, 0, 0])),
        e2: norm3(arr3(s.e2, [0, 0, 1])),
        angle: mod(num(s.phase) + num(s.omega) * num(env.time)),
        sign: s.omega < 0 ? -1 : 1,
      };
      // 定点锚泊（omega=0，如地球船坞）：还原时不再按圆轨道算角速度
      if (Math.abs(num(s.omega)) < 1e-12) rt.orbit.pinned = true;
    } else {
      rt.mode = 'free';
    }
    rt.frozen = !!frozen;
    ships.push({ id: String(s.id), classId: String(s.def?.classId ?? s.classId ?? s.id), runtime: rt });
  }
  return { ships, playerId: String(playerDef?.id ?? ''), frozen: !!frozen };
}

/** 把世界文件里的 runtime 还原到刚创建好的 AI/空间站实体上（必须在首帧 AI 更新前调用） */
export function applyAiRuntimeSnapshot(ent, rt, env) {
  if (!ent || !rt || typeof rt !== 'object') return;
  // 旧存档若是在「冻结所有 AI」时保存的：free 模式只是把当时位姿冻住，
  // 不能当真实交战/编队位姿恢复，否则读档后编队舰、战役敌舰等全都不会再动。
  // 忽略这类运行态，保留按世界清单正常部署的 AI 行为。
  if (rt.frozen === true && rt.mode === 'free') return;
  ent._snapHealth = rt.health && typeof rt.health === 'object' ? rt.health : null;
  if (rt.playerFleet) ent.playerFleet = true;
  const bodyMap = bodyMapOf(env);
  const setBodyPose = () => {
    const body = bodyMap.get(rt.bodyKey) ?? env.bodies?.[0];
    if (!body) return null;
    const rel = arr3(rt.rel);
    ent.center = body.center.slice();
    ent.bodyKey = body.key;
    ent.relBody = rel.slice();
    ent.pos = [body.center[0] + rel[0], body.center[1] + rel[1], body.center[2] + rel[2]];
    ent.vel = arr3(rt.vel);
    ent.quat.set(...normQuat(quatArr(rt.quat)));
    return body;
  };

  // 玩家模式保存的舰（例如默认开局的地球船坞）这次作为 AI/环境舰出现：
  // 按保存的环绕轨道（player.orbitHold）还原为确定角度的轨道运动；
  // 没有环绕信息则按保存位姿当静止站。否则会落到 free 分支后再被旧的 def.orbit
  // （phase 0 + omega*env.time）接管，位置随加载耗时而变，且与保存的轨道面不一致。
  if (rt.mode === 'player') {
    const oh = rt.player && typeof rt.player === 'object' ? rt.player.orbitHold : null;
    const body = oh
      ? (bodyMap.get(oh.bodyKey) ?? bodyMap.get(rt.bodyKey) ?? env.bodies?.[0])
      : (bodyMap.get(rt.bodyKey) ?? env.bodies?.[0]);
    if (oh && body) {
      const R = Math.max(1, num(oh.R));
      const omega = num(oh.omega);
      ent.center = body.center.slice();
      ent.bodyKey = body.key;
      ent.R = R;
      ent.e1 = norm3(arr3(oh.e1, [1, 0, 0]));
      ent.e2 = norm3(arr3(oh.e2, [0, 0, 1]));
      ent.orbitLike = true;
      ent.static = false;
      ent.staticPos = null;
      ent.staticQuat = null;
      ent.patrol = null;
      ent.holdTo = null;
      ent.dockedTo = null;
      ent.engaged = false;
      ent.frozenKeepPose = false;
      ent.snapshotFree = false;
      ent.omega = omega;
      const angle = num(oh.angle);
      ent.phase = angle - omega * num(env.time);
      const c = Math.cos(angle), sn = Math.sin(angle);
      const rel = [
        (ent.e1[0] * c + ent.e2[0] * sn) * R,
        (ent.e1[1] * c + ent.e2[1] * sn) * R,
        (ent.e1[2] * c + ent.e2[2] * sn) * R,
      ];
      const vel = [
        (-ent.e1[0] * sn + ent.e2[0] * c) * R * omega,
        (-ent.e1[1] * sn + ent.e2[1] * c) * R * omega,
        (-ent.e1[2] * sn + ent.e2[2] * c) * R * omega,
      ];
      ent.relBody = rel;
      ent.pos = [body.center[0] + rel[0], body.center[1] + rel[1], body.center[2] + rel[2]];
      ent.vel = vel;
      const qSaved = new Quaternion(...normQuat(quatArr(rt.quat)));
      ent.fixedQuat = qSaved;
      ent.quat.copy(qSaved);
      return;
    }
    setBodyPose();
    ent.dockedTo = null;
    ent.holdTo = null;
    ent.patrol = null;
    ent.engaged = false;
    ent.frozenKeepPose = false;
    ent.fixedQuat = null;
    ent.orbitLike = false;
    ent.snapshotFree = false;
    ent.static = true;
    ent.staticPos = ent.pos.slice();
    ent.staticRel = ent.relBody ? ent.relBody.slice() : null;
    ent.staticQuat = ent.quat.clone();
    return;
  }
  if (rt.mode === 'docked' && rt.dockedTo) {
    ent.dockedTo = {
      targetId: String(rt.dockedTo.targetId ?? ''),
      port: Math.max(0, Math.round(num(rt.dockedTo.port))),
    };
    ent.holdTo = null;
    ent.patrol = null;
    ent.engaged = false;
    ent.frozenKeepPose = false;
    ent.snapshotFree = false;
    ent.orbitLike = false;
    return;
  }
  if (rt.mode === 'hold' && rt.holdTo) {
    setBodyPose();
    ent.dockedTo = null;
    ent.patrol = null;
    ent.holdTo = { targetId: String(rt.holdTo.targetId ?? ''), offset: arr3(rt.holdTo.offset) };
    ent.engaged = false;
    ent.frozenKeepPose = false;
    ent.snapshotFree = false;
    ent.orbitLike = false;
    return;
  }
  if (rt.mode === 'orbit' && rt.orbit) {
    const ob = rt.orbit;
    const body = bodyMap.get(ob.bodyKey) ?? bodyMap.get(rt.bodyKey) ?? env.bodies?.[0];
    if (body) {
      const R = Math.max(1, num(ob.R));
      const sign = ob.sign < 0 ? -1 : 1;
      const pinned = ob.pinned === true;
      const omega = pinned ? 0 : Math.sqrt(num(body.mu, EARTH_MU) / (R * R * R)) * sign;
      ent.center = body.center.slice();
      ent.bodyKey = body.key;
      ent.R = R;
      ent.e1 = norm3(arr3(ob.e1, [1, 0, 0]));
      ent.e2 = norm3(arr3(ob.e2, [0, 0, 1]));
      ent.orbitLike = true;
      ent.static = false;
      ent.staticPos = null;
      ent.staticQuat = null;
      ent.patrol = null;
      ent.holdTo = null;
      ent.dockedTo = null;
      ent.engaged = false;
      ent.frozenKeepPose = false;
      ent.snapshotFree = false;
      ent.omega = omega;
      const angle = num(ob.angle);
      // 让 apply 当时的轨道角正好等于保存角（加载期间 env.time 可能已前进一点）
      ent.phase = angle - omega * num(env.time);
      const c = Math.cos(angle), sn = Math.sin(angle);
      const rel = [
        (ent.e1[0] * c + ent.e2[0] * sn) * R,
        (ent.e1[1] * c + ent.e2[1] * sn) * R,
        (ent.e1[2] * c + ent.e2[2] * sn) * R,
      ];
      const vel = [
        (-ent.e1[0] * sn + ent.e2[0] * c) * R * omega,
        (-ent.e1[1] * sn + ent.e2[1] * c) * R * omega,
        (-ent.e1[2] * sn + ent.e2[2] * c) * R * omega,
      ];
      ent.relBody = rel;
      ent.pos = [body.center[0] + rel[0], body.center[1] + rel[1], body.center[2] + rel[2]];
      ent.vel = vel;
      const qSaved = new Quaternion(...normQuat(quatArr(rt.quat)));
      // 定点锚泊没有切向速度，直接沿用保存朝向
      ent.fixedQuat = pinned ? qSaved : (qSaved.angleTo(canonicalOrbitQuat(rel, vel)) > 0.002 ? qSaved : null);
      ent.quat.copy(qSaved);
    }
    return;
  }
  if (rt.mode === 'static') {
    setBodyPose();
    ent.dockedTo = null;
    ent.holdTo = null;
    ent.patrol = null;
    ent.engaged = false;
    ent.frozenKeepPose = false;
    ent.fixedQuat = null;
    ent.static = true;
    ent.staticPos = ent.pos.slice();
    ent.staticRel = ent.relBody ? ent.relBody.slice() : null;
    ent.staticQuat = ent.quat.clone();
    ent.orbitLike = false;
    ent.snapshotFree = false;
    return;
  }
  // free / patrol：精确位姿 + 冻结时保持原地
  setBodyPose();
  ent.dockedTo = null;
  ent.holdTo = null;
  ent.static = false;
  ent.staticPos = null;
  ent.staticQuat = null;
  ent.fixedQuat = null;
  ent.orbitLike = false;
  ent.frozenKeepPose = true;
  ent.snapshotFree = rt.mode === 'free';
  if (!rt.patrol) ent.patrol = null;
  if (ent.patrol && rt.patrol) {
    const n = ent.patrol.pts?.length ?? 0;
    ent.patrol.i = Math.max(0, Math.min(Math.max(0, n - 1), Math.round(num(rt.patrol.i))));
    ent.patrol.dir = rt.patrol.dir < 0 ? -1 : 1;
    ent.patrol.speed = Math.max(0, num(rt.patrol.speed));
    ent.patrol.lastT = null;
  }
  // 纯巡逻舰恢复巡逻逻辑（冻结时由 frozenKeepPose 保证原地不动）；自由/交战态交给 AI 接管
  ent.engaged = rt.mode === 'free';
}

/** 把玩家舰的运行态还原（位置/姿态/速度/轨道高度/停靠/推进档位/血量） */
export function applyPlayerRuntimeSnapshot(ctx, rt) {
  const { env, controller, docking, combat, aiShips = [], playerDef } = ctx;
  if (!env || !controller || !rt) return;
  const bodyMap = bodyMapOf(env);
  const p = rt.player && typeof rt.player === 'object' ? rt.player : {};
  let baseBody = bodyMap.get(rt.bodyKey) ?? env.bodies?.[0];
  if (!baseBody) return;

  // 清掉出生默认状态，避免与快照叠加（含出生时自带的停靠状态）
  try {
    if (docking && (docking.isDocked || docking.mode !== 'idle' || docking.docked)) docking.setPlayerDocked(null);
  } catch { /* 忽略 */ }
  env.teleportNear(baseBody, arr3(rt.rel), arr3(rt.vel));
  env.setImpulseMode('normal');
  if (p.docked?.targetId) {
    const target = aiShips.find((s) => s.id === p.docked.targetId);
    if (target) {
      const portIndex = Math.max(0, Math.round(num(p.docked.portIndex)));
      const myPort = p.docked.myPortIndex == null ? null : Math.max(0, Math.round(num(p.docked.myPortIndex)));
      docking.setPlayerDocked({ targetId: target.id, portIndex });
      if (myPort != null) docking.dockMyPortIndex = myPort;
      // 目标停靠姿态在下一帧 docking sync 会精确接管；这里先把位置/朝向设到同一处
      try {
        const tRel = target.relBody ?? [target.pos[0] - target.center[0], target.pos[1] - target.center[1], target.pos[2] - target.center[2]];
        env.teleportNear(baseBody, tRel, arr3(rt.vel));
      } catch { /* 保持上面已设置的位姿 */ }
    }
  }
  if (p.orbitHold) {
    const oh = p.orbitHold;
    const body = (oh.bodyKey && bodyMap.get(oh.bodyKey)) || baseBody;
    env.startOrbitHold({
      center: body.center,
      R: Math.max(1, num(oh.R)),
      e1: norm3(arr3(oh.e1, [1, 0, 0])),
      e2: norm3(arr3(oh.e2, [0, 0, 1])),
      angle: num(oh.angle),
      omega: num(oh.omega),
      bodyR: oh.bodyR == null ? null : num(oh.bodyR),
      bodyName: String(oh.bodyName ?? ''),
    });
  }
  // 姿态（startOrbitHold 会重置为切向，所以最后覆盖为保存姿态）
  const q = new Quaternion(...normQuat(quatArr(rt.quat)));
  const fwd = new Vector3(0, 0, 1).applyQuaternion(q).normalize();
  const up = new Vector3(0, 1, 0).applyQuaternion(q).normalize();
  controller.setAttitude(fwd, up, 0);
  controller.position.set(env.p[0], env.p[1], env.p[2]);
  controller.setThrottleLevel(Math.max(0, Math.round(num(p.throttleIndex, controller.throttleIndex))));
  env.setImpulseMode(p.impulseMode === 'high' ? 'high' : 'normal');
  if (p.impulseMode === 'high') env.impulseLevel = num(p.impulseLevel);
  if (p.impulseActive && !p.orbitHold && !p.docked) env.setImpulse(true, num(p.impulseLevel, 1));
  if (p.warpActive && !p.orbitHold && !p.docked) {
    env.warpFactor = Math.max(0.1, num(p.warpFactor, env.warpFactor ?? 1));
    env.setWarp(true);
  }
  if (combat?.playerHealth && rt.health) {
    combat.playerHealth.shield = Math.max(0, num(rt.health.shield));
    combat.playerHealth.hull = Math.max(0, num(rt.health.hull));
    if (combat.playerShield?.shell) combat.playerShield.shell.visible = combat.playerHealth.shield > 0;
    combat.resetShieldPowerFromHealth?.();
    combat._refreshHud?.();
  }
  // 武器能量/鱼雷余量/隐形状态
  const pc = p.combat;
  if (pc && combat) {
    if (Number.isFinite(Number(pc.pulseEnergy)) && combat.pulseEnergy != null) {
      combat.pulseEnergy = Math.max(0, num(pc.pulseEnergy));
    }
    if (combat.torp) {
      const mag = combat.def?.torpedo?.magazine ?? combat.torp.loaded;
      const res = combat.def?.torpedo?.reserve ?? combat.torp.reserve;
      combat.torp.loaded = Math.max(0, Math.min(mag, Math.round(num(pc.torpLoaded, combat.torp.loaded))));
      combat.torp.reserve = Math.max(0, Math.min(res, Math.round(num(pc.torpReserve, combat.torp.reserve))));
      combat.torp.reloading = false;
      combat.torp.reloadT = 0;
    }
    if (pc.cloak && combat.cloak?.capable) {
      combat.cloak.want = true;
      combat.cloak.level = 1;
      combat.cloak.transition = 0;
      combat.cloak.phase = 'idle';
      combat.cloak.t = 0;
    }
    combat._refreshHud?.();
  }
}

/** 把快照血量还原到 CombatSystem 的 AI 血量表和护盾壳可见性 */
export function applySnapshotHealth(combat, aiShips = []) {
  if (!combat) return;
  for (const s of aiShips) {
    const h = s?._snapHealth;
    if (!h) continue;
    const cur = combat.aiHealth?.get?.(s);
    if (cur) {
      cur.shield = Math.max(0, num(h.shield, cur.shield));
      cur.hull = Math.max(0, num(h.hull, cur.hull));
    }
    const sh = combat.aiShields?.get?.(s);
    if (sh?.shell) sh.shell.visible = (cur?.shield ?? 0) > 0;
  }
  // 玩家自己的血量已由 applyPlayerRuntimeSnapshot 处理；按恢复后的血量重置护盾开关状态
  combat.resetShieldPowerFromHealth?.();
  combat._refreshHud?.();
}
