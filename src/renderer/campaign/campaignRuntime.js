// 战役运行时：读取 ships/campaigns/*.json，把战役飞船叠加到当前世界，
// 并提供：
//   · 数据化 AI 参数（aiProfiles / ai.role / ai.ships）
//   · 代码级 AI 脚本（ai.script / ai.ships.<id>.script），每帧对目标舰调用
//   · 舰队 HUD 面板覆盖（fleetHud）与舰队默认档（fleetDefaults）
// 战役只是“叠加层”：世界场景保持原样；引用的舰船类不存在则不加载该艘（战役照常运行）。
import * as THREE from 'three/webgpu';
import { mergeShipInstance } from '../../shared/ship/shipConfig.js';
import { PhaserBeam, extendBeamEnd, phaserBeamDuration } from '../combat/phaserBeam.js';
import { closestPointOnEllipsoid } from '../combat/photonTorpedo.js';
import { shieldsOverlap } from '../combat/shieldOverlap.js';
import { captureShieldAimLocal, resolveShieldAimLocal } from '../combat/shieldAimLock.js';
import { nearestHullSurfacePoint } from '../ship/hullSurfacePoints.js';
import { getPhaserHitFlashFx } from '../combat/phaserImpactFx.js';
import { allowFire, playWeapon } from '../combat/fireAudio.js';
import { L } from '../../shared/i18n.js';
import { bodyGamePos } from '../../shared/scenario/scenario.js';
import { smoothTurnTowards } from '../../shared/smoothTurn.js';

const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _upVec = new THREE.Vector3();
const fwdVec = new THREE.Vector3();
const _beamFrom = new THREE.Vector3();
const _beamTo = new THREE.Vector3();
const _beamHit = new THREE.Vector3();   // 命中表面点（护盾表面 / 舰体表面附近）
const _beamImp = new THREE.Vector3();   // 命中爆炸落点

/** 取飞船类原始配置：桌面版走 IPC，浏览器回退 fetch */
async function readClassRaw(classId) {
  try {
    if (window.shipAPI?.readClass) {
      const r = await window.shipAPI.readClass(classId);
      if (r?.ok && r.classDef) return r.classDef;
      return null;
    }
    const r = await fetch(`app://bundle/ships/${encodeURIComponent(classId)}/ship.json`);
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

/** 已制作完成（含模型）的舰船类集合；取不到时返回 null（不据此过滤） */
async function readModelReadyClasses() {
  try {
    if (!window.shipAPI?.listClasses) return null;
    const r = await window.shipAPI.listClasses();
    if (!r?.ok || !Array.isArray(r.classes)) return null;
    const ok = new Set();
    for (const c of r.classes) if (c.model) ok.add(c.classId);
    return ok;
  } catch {
    return null;
  }
}

/** 读取已安装战役列表与单个战役内容 */
export async function listCampaigns() {
  try {
    if (window.shipAPI?.campaignsList) {
      const r = await window.shipAPI.campaignsList();
      if (r?.ok) return r.campaigns || [];
    }
  } catch { /* 忽略 */ }
  return [];
}

export async function readCampaign(id) {
  if (!id) return null;
  try {
    if (window.shipAPI?.readCampaign) {
      const r = await window.shipAPI.readCampaign(id);
      if (r?.ok && r.campaign) return r.campaign;
    }
  } catch { /* 忽略 */ }
  return null;
}

/** 合并 AI 参数：默认 < 预设 aiProfiles < 角色覆盖 < 单舰覆盖（支持 {profile:'名称'} 引用） */
function resolveAiParams(campaign, inst, shipId, role) {
  const ai = campaign?.ai ?? {};
  const profiles = campaign?.aiProfiles ?? {};
  const pick = (src) => {
    if (!src || typeof src !== 'object') return {};
    const out = { ...src };
    if (src.profile && profiles[src.profile]) {
      Object.assign(out, profiles[src.profile], src);
    }
    delete out.profile;
    delete out.script;
    return out;
  };
  const params = {
    ...pick(ai.default),
    ...pick(ai.role?.[role]),
    ...pick(ai.ships?.[shipId]),
    ...pick(inst?.ai),
  };
  // 常用倍率展开成具体参数，方便 JSON 写“更凶/更快/更准”
  const aggression = Number(params.aggression);
  if (Number.isFinite(aggression) && aggression > 0) {
    if (params.detectRange_m != null) params.detectRange_m *= aggression;
    if (params.loseRange_m != null) params.loseRange_m *= aggression;
    if (params.fireRange_m != null) params.fireRange_m *= aggression;
    if (params.approachSpeed_mps != null) params.approachSpeed_mps *= Math.min(3, 0.5 + aggression * 0.5);
    delete params.aggression;
  }
  const rate = Number(params.fireRateMul);
  if (Number.isFinite(rate) && rate > 0) {
    if (params.phaserCooldown_s != null) params.phaserCooldown_s = Math.max(0.2, params.phaserCooldown_s / rate);
    if (params.torpedoCooldown_s != null) params.torpedoCooldown_s = Math.max(0.2, params.torpedoCooldown_s / rate);
    delete params.fireRateMul;
  }
  const spd = Number(params.speedMul);
  if (Number.isFinite(spd) && spd > 0) {
    if (params.approachSpeed_mps != null) params.approachSpeed_mps *= spd;
    if (params.accel_mps2 != null) params.accel_mps2 *= spd;
    if (params.turnRate_rad_s != null) params.turnRate_rad_s *= Math.min(2, 0.6 + spd * 0.4);
    delete params.speedMul;
  }
  const dmg = Number(params.damageMul);
  if (Number.isFinite(dmg) && dmg > 0) {
    for (const k of ['phaserShieldDamage', 'phaserHullDamage', 'torpedoShieldDamage', 'torpedoHullDamage']) {
      if (params[k] != null) params[k] *= dmg;
    }
    delete params.damageMul;
  }
  // 脚本：单舰 ai.script 优先，其次 ai.ships[shipId].script，最后全局 ai.script
  const scripts = [];
  for (const src of [ai.ships?.[shipId], inst?.ai]) {
    if (src?.script) scripts.push(String(src.script));
  }
  return { params, scriptSources: scripts };
}

/** 编译战役 AI 脚本：函数体签名 (ship, ctx) */
function compileScript(src) {
  if (!src) return null;
  try {
    // eslint-disable-next-line no-new-func
    const fn = new Function('ship', 'ctx', String(src));
    return typeof fn === 'function' ? fn : null;
  } catch (e) {
    console.warn('CAMPAIGN_SCRIPT_COMPILE_FAIL ' + (e?.message || e));
    return null;
  }
}

/** 构造朝目标看的姿态（+Z 为船头，与游戏内 AI 一致） */
function faceQuat(pos, target, upHint = [0, 1, 0]) {
  const f = new THREE.Vector3(target[0] - pos[0], target[1] - pos[1], target[2] - pos[2]);
  if (f.lengthSq() < 1e-12) f.set(0, 0, 1);
  f.normalize();
  const u = new THREE.Vector3(upHint[0], upHint[1], upHint[2]);
  if (Math.abs(u.dot(f)) > 0.995) u.set(0, 0, 1);
  const r = new THREE.Vector3().crossVectors(u, f).normalize();
  u.crossVectors(f, r).normalize();
  return new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(r, u, f));
}

const norm3 = (v) => {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
};
const dist3 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/**
 * 解析战役：读取舰船类配置、合并出要追加的 defs，生成运行时配置。
 * @returns {Promise<{runtime: CampaignRuntime, defs: object[], skipped: object[]}>}
 */
export async function prepareCampaign(campaign, catalogDefs = []) {
  if (!campaign || typeof campaign !== 'object') return { runtime: null, defs: [], skipped: [] };
  const classesReady = await readModelReadyClasses();
  const classCache = new Map();
  const existingIds = new Set(catalogDefs.map((d) => String(d.id)));
  const skipped = [];
  const defs = [];
  const shipDefs = [];
  const scripts = new Map();       // def.id -> { fn, source }
  const globalSources = [];
  if (campaign.ai?.script) globalSources.push(String(campaign.ai.script));

  const usedIds = new Set();
  const shipsArr = Array.isArray(campaign.ships) ? campaign.ships : [];
  for (let i = 0; i < shipsArr.length; i++) {
    const inst = shipsArr[i] || {};
    const classId = String(inst.classId ?? inst.id ?? '');
    if (!classId) { skipped.push({ id: inst.id ?? `#${i}`, classId: '', reason: 'no-class' }); continue; }
    if (classesReady && !classesReady.has(classId)) {
      skipped.push({ id: inst.id ?? classId, classId, reason: 'ship-missing' });
      continue;
    }
    if (!classCache.has(classId)) classCache.set(classId, await readClassRaw(classId));
    const rawClass = classCache.get(classId);
    if (!rawClass) {
      skipped.push({ id: inst.id ?? classId, classId, reason: 'ship-missing' });
      continue;
    }
    let def;
    try {
      def = mergeShipInstance(rawClass, inst);
    } catch (e) {
      skipped.push({ id: inst.id ?? classId, classId, reason: 'merge-fail' });
      continue;
    }
    def.sceneDefault = true;        // 战役飞船一定进场景
    // id：默认追加；与已有 id 冲突时自动加后缀（除非 inst.replace === true 显式覆盖）
    let id = String(inst.id ?? classId);
    if (inst.replace === true) {
      // 覆盖已有单位：由调用方按同 id 替换
    } else if (existingIds.has(id) || usedIds.has(id)) {
      let k = 2;
      while (existingIds.has(`${id}-c${k}`) || usedIds.has(`${id}-c${k}`)) k++;
      id = `${id}-c${k}`;
    }
    def.id = id;
    usedIds.add(id);
    def.campaignShip = { sourceId: String(inst.id ?? classId), replace: inst.replace === true };
    const aiRes = resolveAiParams(campaign, inst, String(inst.id ?? classId), def.role);
    if (Object.keys(aiRes.params).length) def.campaignAi = { params: aiRes.params };
    const scriptSources = [...globalSources, ...aiRes.scriptSources];
    if (scriptSources.length) {
      const compiled = scriptSources.map(compileScript).filter(Boolean);
      if (compiled.length) scripts.set(def.id, compiled); // 多个脚本按顺序执行
    }
    shipDefs.push(def);
    defs.push(def);
  }

  const runtime = new CampaignRuntime({
    id: String(campaign.id ?? ''),
    name: String(campaign.name ?? campaign.id ?? ''),
    description: String(campaign.description ?? ''),
    data: campaign,
    scripts,
    fleetHud: campaign.fleetHud && typeof campaign.fleetHud === 'object' ? campaign.fleetHud : null,
    fleetDefaults: campaign.fleetDefaults && typeof campaign.fleetDefaults === 'object' ? campaign.fleetDefaults : null,
    skipped,
  });
  runtime.shipDefs = shipDefs;
  return { runtime, defs, skipped };
}

export class CampaignRuntime {
  constructor({ id, name, description, data, scripts, fleetHud, fleetDefaults, skipped }) {
    this.id = id;
    this.name = name;
    this.description = description;
    this.data = data ?? {};
    this.scripts = scripts ?? new Map();
    this.fleetHud = fleetHud ?? null;
    this.fleetDefaults = fleetDefaults ?? null;
    this.skipped = skipped ?? [];
    this.time = 0;
    this.aiShips = [];
    this.hooks = null;
    this.beams = new Map();          // beamKey -> PhaserBeam
    this.beamInfo = new Map();       // beamKey -> { ship, target }（世界坐标端点，每帧按当前相机重锚）
    this.impactFx = null;            // 全局共享的相位炮命中爆闪池（延迟到 attach 拿到 fx）
    this.scriptErrors = 0;
  }

  /** 挂接运行环境（combat/fleetAI/audio/fx/aiShips） */
  attach({ aiShips, combat, fleetAI, audio, fx, getPlayer, camRenderRef, onBanner }) {
    this.aiShips = aiShips;
    this.hooks = { combat, fleetAI, audio, fx, getPlayer, camRenderRef, onBanner };
    this.impactFx = fx ? getPhaserHitFlashFx(fx) : null;
    for (const s of aiShips) this.attachShip(s);
    // 舰队 HUD 覆盖 / 默认档
    if (fleetAI) {
      fleetAI.setCampaignOverrides({
        fleetHud: this.fleetHud,
        fleetDefaults: this.fleetDefaults,
        onAction: (id) => this.runHudAction(id, this.hooks?.getPlayer?.() ?? null),
      });
    }
    return this;
  }

  /** 把战役脚本挂到新生成的 AI 舰上（战斗/编队 AI 会跳过被脚本接管的舰） */
  attachShip(s) {
    if (!s?.def) return;
    const compiled = this.scripts.get(String(s.def.id));
    if (!compiled?.length) return;
    s.__campaignScripts = compiled;
    s.__campaignState = s.__campaignState ?? {};
    s.campaignScripted = true;
    s.campaignAi = { params: s.def.campaignAi?.params ?? {} };
  }

  /** 新生成的战役舰同步挂脚本（运行时加载战役时调用） */
  attachNewShips(list) {
    for (const s of list) this.attachShip(s);
  }

  runHudAction(id, player) {
    const fn = this.data?.fleetHud?.actions?.[id];
    if (typeof fn !== 'string') return;
    const code = compileScript(fn);
    if (!code) return;
    try { code(player, this._ctx(null, 0)); } catch (e) {
      console.warn('CAMPAIGN_HUD_ACTION_FAIL ' + (e?.message || e));
    }
  }

  _ctx(ship, dt) {
    const h = this.hooks ?? {};
    const player = h.getPlayer?.() ?? null;
    const ships = this.aiShips;
    const self = this;
    const playerTarget = () => (player?.pos ? { type: 'player', pos: player.pos, def: player.def, name: player.name } : null);
    const targetPosOf = (t) => {
      if (!t) return null;
      if (Array.isArray(t)) return t;
      if (t.type === 'player') return player?.pos ?? null;
      return t.pos ?? null;
    };
    const damageTarget = (target, shieldDmg, hullDmg, hitPoint, attacker = null, force = false, hullHit = false) => {
      const h2 = self.hooks ?? {};
      if (!target || Array.isArray(target)) return;
      if ((shieldDmg ?? 0) === 0 && (hullDmg ?? 0) === 0) return;
      if (target.type === 'player') {
        h2.combat?.damagePlayer(shieldDmg, hullDmg, hitPoint ? new THREE.Vector3(...hitPoint) : new THREE.Vector3(), hullHit);
      } else {
        const t = target.ship ?? target;
        if (!t || t.dead) return;
        const hp = hitPoint ?? t.pos;
        if (!hullHit) h2.combat?.hitShield(t, hp ? new THREE.Vector3(...hp) : new THREE.Vector3(), 1);
        h2.combat?.damageShip(t, shieldDmg, hullDmg, hp ? new THREE.Vector3(...hp) : undefined, attacker, force);
      }
    };
    const ctx = {
      dt,
      time: this.time,
      campaign: this,
      player,
      ships,
      shipById: (id) => ships.find((x) => x && x.id === id) ?? null,
      state: (s) => {
        if (!s.__campaignState) s.__campaignState = {};
        return s.__campaignState;
      },
      distance: dist3,
      norm: norm3,
      sub: (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]],
      add: (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]],
      isEnemyOf: (a, b) => {
        if (!a || !b) return false;
        const ar = a.def?.role === 'enemy';
        const br = b.def?.role === 'enemy';
        return ar !== br;
      },
      enemiesOf: (s) => {
        const out = [];
        if (player?.pos && player.alive !== false && !player.stealth && s.def?.role === 'enemy') out.push({ type: 'player', pos: player.pos, def: player.def, name: player.name });
        for (const o of ships) {
          if (!o || o === s || o.dead) continue;
          if ((o.def?.role === 'enemy') !== (s.def?.role === 'enemy')) out.push(o);
        }
        return out;
      },
      nearestEnemy: (s) => {
        const cands = ctx.enemiesOf(s);
        let best = null, bd = Infinity;
        for (const c of cands) {
          const p = targetPosOf(c);
          if (!p) continue;
          const d = dist3(s.pos, p);
          if (d < bd) { bd = d; best = c; }
        }
        return best;
      },
      targetPos: targetPosOf,
      bodyPos: (key) => bodyGamePos(key),
      faceTo: (s, pos, upHint) => {
        if (!s || !pos) return;
        // 转向限速平滑，不再瞬间扭头（脚本可每帧调用，逐步转到目标方向）
        smoothTurnTowards(s, '_turnVel', s.quat, faceQuat(s.pos, pos, upHint ?? [0, 1, 0]), 1.2, Math.max(0, dt), { tauUp: 0.38, tauDown: 0.32 });
        s.engaged = true;
      },
      moveToward: (s, pos, speed, stopDist = 0) => {
        if (!s || !pos) return 0;
        s.engaged = true;
        // 铁律：船头即航向。先限速把机头转向目标方向，再严格沿船头前进（禁止朝目标方向横向漂移）。
        const dx = pos[0] - s.pos[0], dy = pos[1] - s.pos[1], dz = pos[2] - s.pos[2];
        const d = Math.hypot(dx, dy, dz);
        if (d <= stopDist + 1e-6) {
          s.vel = [0, 0, 0]; s.aiVel = [0, 0, 0]; s._scriptSpeed = 0; return d;
        }
        const dir = [dx / d, dy / d, dz / d];
        // 保持当前机腹朝向上方向不翻滚
        const upNow = _upVec.set(0, 1, 0).applyQuaternion(s.quat);
        smoothTurnTowards(s, '_turnVel', s.quat, faceQuat(s.pos, pos, [upNow.x, upNow.y, upNow.z]), 1.2, Math.max(0, dt), { tauUp: 0.38, tauDown: 0.32 });
        const fwd = fwdVec.set(0, 0, 1).applyQuaternion(s.quat).normalize();
        const align = Math.max(0, Math.min(1, fwd.x * dir[0] + fwd.y * dir[1] + fwd.z * dir[2]));
        // 大角度转向自动降速；接近 stopDist 时平滑减速，避免急停/一顿一顿
        let targetV = Math.max(0, speed) * (0.1 + 0.9 * align * align);
        const remain = Math.max(0, d - stopDist);
        if (targetV > remain * 2 + 5) targetV = remain * 2 + 5;
        const acc = Math.max(120, Math.abs(speed) * 1.5) * dt;
        const cur = s._scriptSpeed ?? 0;
        s._scriptSpeed = cur < targetV ? Math.min(targetV, cur + acc) : Math.max(targetV, cur - acc);
        let step = s._scriptSpeed * dt;
        if (step > remain) { step = remain; if (remain <= 1e-6) s._scriptSpeed = 0; }
        if (step > 0) {
          s.pos = [s.pos[0] + fwd.x * step, s.pos[1] + fwd.y * step, s.pos[2] + fwd.z * step];
          s.vel = [fwd.x * s._scriptSpeed, fwd.y * s._scriptSpeed, fwd.z * s._scriptSpeed];
        } else {
          s.vel = [0, 0, 0];
        }
        s.aiVel = [s.vel[0], s.vel[1], s.vel[2]];
        s.relBody = null;
        s.renderRel = null;
        return d;
      },
      setVelocity: (s, v) => {
        if (!s || !v) return;
        s.vel = [v[0], v[1], v[2]];
        s.aiVel = [v[0], v[1], v[2]];
        s.engaged = true;
        s.relBody = null;
        s.renderRel = null;
      },
      // 脚本显式 damage 由脚本自己决定目标与数值，视为权威（force 放行，保持旧接口行为不变）
      damage: (target, shieldDmg, hullDmg, hitPoint) => damageTarget(target, shieldDmg, hullDmg, hitPoint, null, true),
      hitscanBeam: (s, target, opts = {}) => {
        // 代码级开火：在舰与目标之间画一条相位光束并立刻结算伤害
        const h2 = self.hooks ?? {};
        const tp = targetPosOf(target);
        if (!s || !tp || s.dead) return false;
        // 战役舰可连续/多炮位同时开火，间隔由脚本控制；按舰分组，避免和舰队/npc 抢同一个闸门
        if (!allowFire('campaign:' + (s.id ?? ''), 0)) return false;
        const cam = h2.camRenderRef?.() ?? null;
        if (!cam) return false;
        const from = [
          (s.pos[0] - cam.ax) - cam.x + (s.quat ? 0 : 0),
          (s.pos[1] - cam.ay) - cam.y,
          (s.pos[2] - cam.az) - cam.z,
        ];
        const to = [
          (tp[0] - cam.ax) - cam.x,
          (tp[1] - cam.ay) - cam.y,
          (tp[2] - cam.az) - cam.z,
        ];
        // 支持多炮位/多光束：默认每艘舰一条，opts.slot 区分不同炮位
        const slot = Number(opts.slot) || 0;
        const beamKey = `${s.id ?? 'ship'}#${slot}`;
        const beamDur = opts.duration ?? phaserBeamDuration(s.def);
        let beam = self.beams.get(beamKey);
        if (!beam) {
          beam = new PhaserBeam({ width: opts.width ?? 8, duration: beamDur });
          h2.fx?.scene?.add(beam);
          self.beams.set(beamKey, beam);
        }
        const shotColor = opts.color ?? s.def?.phaser?.color ?? '#ffd66b';
        beam.setStyle(opts.beamStyle ?? s.def?.phaser?.beam_style ?? 'continuous');
        beam.setPulse(s.def?.phaser?.pulse);
        beam.setColor(shotColor);
        // 瞄点：护盾还在且双方护盾椭球不重叠 → 护盾表面最近点；
        // 护盾掉了 / 双方护盾椭球相交 → 舰体表面预采样点里离发射点最近的一点（防光束反向）
        const fromV = new THREE.Vector3(...from);
        const toV = new THREE.Vector3(...to);
        const eShield = Array.isArray(target) ? null : self._targetShieldCamRel(target, cam, player);
        const shieldAtFire = self._shieldAliveOf(target);
        const hullAtFire = self._shouldHullAimCamRel(s, fromV, target, cam, player);
        const phAim = Array.isArray(target)
          ? toV.clone()
          : (self._targetAimPointCamRel(hullAtFire, fromV, target, cam, player) ?? toV.clone());
        const endV = new THREE.Vector3();
        if (Array.isArray(target) || hullAtFire || shieldAtFire) endV.copy(phAim);
        else extendBeamEnd(fromV, phAim, eShield, endV);
        beam.fire(fromV, endV, beamDur, phAim);
        // 本轮射击开始瞬间锁定护盾命中点（目标舰本地坐标）：整道光束期间目标怎么动都打同一点；
        // 护盾掉了 / 双方护盾椭球相交（改打舰体预采样点）时不锁定，保持原有最近舰体点逻辑。
        const poseAtFire = (!Array.isArray(target) && !hullAtFire && shieldAtFire)
          ? self._targetPoseCamRel(target, cam, player) : null;
        const shieldLocal = poseAtFire ? captureShieldAimLocal(phAim, poseAtFire.origin, poseAtFire.q) : null;
        // 记住世界坐标端点：之后每帧按当前相机重锚（与舰队/敌舰光束同一套做法），
        // 拖动视角/移动镜头时光束两端仍钉在发射舰与目标上，不会穿帮。
        self.beamInfo.set(beamKey, { ship: s, target, color: shotColor, shieldAtFire, hullAtFire, shieldLocal });
        const dmg = opts.damage ?? {};
        damageTarget(target, dmg.shield ?? 450, dmg.hull ?? 350, tp, s, false, hullAtFire);
        if (!opts.silent) playWeapon(h2.audio, 'phaser', { dist: dist3(s.pos, player?.pos ?? s.pos), volume: opts.volume ?? 0.16, set: h2.audio?.combatSetFor?.(s.def) ?? null, cutAt: beamDur });
        return true;
      },
    };
    return ctx;
  }

  /** 目标相机相对位姿 + 模型根组（舰体表面预采样点挂在根组 userData 上） */
  _targetPoseCamRel(target, cam, playerOverride) {
    if (!target || Array.isArray(target) || !cam) return null;
    const player = playerOverride ?? this.hooks?.getPlayer?.() ?? null;
    const isPlayer = target?.type === 'player';
    const obj = isPlayer ? player : (target.ship ?? target);
    const pos = obj?.pos;
    const quat = obj?.quat;
    const def = obj?.def;
    const root = isPlayer ? (player?.group ?? null) : (obj?.group ?? null);
    if (!pos || !quat || !def) return null;
    const origin = new THREE.Vector3(
      (pos[0] - cam.ax) - cam.x,
      (pos[1] - cam.ay) - cam.y,
      (pos[2] - cam.az) - cam.z,
    );
    return { origin, q: quat, def, root };
  }

  /** 目标护盾椭球（相机相对坐标）；玩家目标用实时玩家姿态 */
  _targetShieldCamRel(target, cam, playerOverride) {
    const pose = this._targetPoseCamRel(target, cam, playerOverride);
    if (!pose) return null;
    const center = new THREE.Vector3(...(pose.def.shield?.center ?? [0, 0, 0]))
      .applyQuaternion(pose.q).add(pose.origin);
    return { center, q: pose.q, r: pose.def.shield?.radius ?? [1, 1, 1] };
  }

  _shipShieldCamRel(s, shooterPos) {
    const sh = s?.def?.shield;
    if (!sh || !s?.quat || !shooterPos) return null;
    const center = new THREE.Vector3(...(sh.center ?? [0, 0, 0]))
      .applyQuaternion(s.quat).add(shooterPos);
    return { center, q: s.quat, r: sh.radius ?? [1, 1, 1] };
  }

  /** 护盾掉了或双方护盾椭球范围相交 → 改打舰体表面预采样点；固定点目标不切换 */
  _shouldHullAimCamRel(s, shooterPos, target, cam, player) {
    if (!target || Array.isArray(target)) return false;
    if (!this._shieldAliveOf(target)) return true;
    const a = this._shipShieldCamRel(s, shooterPos);
    const b = this._targetShieldCamRel(target, cam, player);
    return !!(a && b && shieldsOverlap(a, b));
  }

  /** 按模式取瞄点：hullAim = 离 from 最近的舰体预采样点；否则护盾椭球最近点 */
  _targetAimPointCamRel(hullAim, from, target, cam, player) {
    if (!target || Array.isArray(target)) return null;
    if (hullAim) {
      const pose = this._targetPoseCamRel(target, cam, player);
      if (pose?.root) {
        return nearestHullSurfacePoint(pose.root, from, pose.origin, pose.q, new THREE.Vector3());
      }
    }
    const e = this._targetShieldCamRel(target, cam, player);
    return e ? closestPointOnEllipsoid(from, e.center, e.q, e.r, new THREE.Vector3()) : null;
  }

  /** 目标护盾是否还在：护盾在时光束止于护盾表面，护盾归零后才延伸进舰体 */
  _shieldAliveOf(target) {
    const combat = this.hooks?.combat;
    if (!combat) return false;
    if (target?.type === 'player') return (combat.playerHealth?.shield ?? 0) > 0;
    const ship = target?.ship ?? target;
    return !!ship && (combat.aiHealth?.get(ship)?.shield ?? 0) > 0;
  }

  /** 每帧驱动战役脚本（在 npcCombat 之后、渲染位置写入之前调用） */
  update(dt, camRender) {
    this.time += dt;
    if (!this.hooks) return;
    const player = this.hooks.getPlayer?.() ?? null;
    for (const s of this.aiShips) {
      if (!s || s.dead) continue;
      if (s.playerFleet) { s.campaignScripted = false; continue; } // 玩家收编后交回编队 AI
      const scripts = s.__campaignScripts;
      if (!scripts?.length) continue;
      s.engaged = true;
      s.relBody = null;
      s.renderRel = null;
      const ctx = this._ctx(s, dt);
      for (const fn of scripts) {
        try {
          fn(s, ctx);
        } catch (e) {
          if (this.scriptErrors < 5) {
            console.warn('CAMPAIGN_SCRIPT_RUNTIME_FAIL ' + (s.id ?? '?') + ' :: ' + (e?.message || e));
            this.scriptErrors++;
          }
        }
      }
    }
  }

  /**
   * T6: 光束表现（每渲染帧调用，不跟 AI 固定步长）：
   * 端点每帧重锚（世界坐标 → 当前相机相对坐标，镜头移动时两端跟着发射舰/目标走）+ 生命周期推进。
   */
  updateVisuals(dt, camRender) {
    // 光束端点每帧重锚：世界坐标 → 当前相机相对坐标（与 fleetAI / npcCombat 完全一致），
    // 镜头拖动或移动时两端跟着发射舰/目标走，不会留在旧画面位置上。
    const cam = camRender;
    const playerNow = this.hooks?.getPlayer?.() ?? null;
    for (const [key, beam] of this.beams) {
      const info = this.beamInfo.get(key);
      if (beam.visible && info) {
        const s = info.ship;
        const target = info.target;
        let tp = null;
        let targetDead = false;
        if (Array.isArray(target)) {
          tp = target;                                  // 固定世界点（如地表落点）
        } else if (target?.type === 'player') {
          if (playerNow?.pos && playerNow.alive !== false) tp = playerNow.pos;
          else targetDead = true;
        } else if (target && !target.dead) {
          tp = target.pos ?? null;
        } else {
          targetDead = true;
        }
        if (!s || s.dead || targetDead || !tp) {
          beam.stopNow();
        } else if (cam) {
          _beamFrom.set(
            (s.pos[0] - cam.ax) - cam.x,
            (s.pos[1] - cam.ay) - cam.y,
            (s.pos[2] - cam.az) - cam.z,
          );
          let shieldUp = false;
          let eShield = null;
          let hullAim = false;
          if (Array.isArray(target)) {
            _beamHit.set(
              (tp[0] - cam.ax) - cam.x,
              (tp[1] - cam.ay) - cam.y,
              (tp[2] - cam.az) - cam.z,
            );
            _beamTo.copy(_beamHit);
          } else {
            eShield = this._targetShieldCamRel(target, cam, playerNow);
            // 飞行阶段按开火时模式决定；到达后按实时护盾/椭球相交状态切换
            const hullNow = this._shouldHullAimCamRel(s, _beamFrom, target, cam, playerNow);
            hullAim = !beam.arrived ? !!info.hullAtFire : hullNow;
            shieldUp = !beam.arrived ? !!info.shieldAtFire : this._shieldAliveOf(target);
            let aim = null;
            if (!hullAim && info.shieldLocal) {
              // 护盾命中点按开火瞬间取定的目标本地坐标随目标舰刚体运动，不再重算最近点
              const poseNow = this._targetPoseCamRel(target, cam, playerNow);
              if (poseNow) aim = resolveShieldAimLocal(info.shieldLocal, poseNow.origin, poseNow.q, _beamHit);
            }
            if (!aim) aim = this._targetAimPointCamRel(hullAim, _beamFrom, target, cam, playerNow);
            if (aim) {
              _beamHit.copy(aim);
            } else if (eShield) {
              closestPointOnEllipsoid(_beamFrom, eShield.center, eShield.q, eShield.r, _beamHit);
            } else {
              _beamHit.set(
                (tp[0] - cam.ax) - cam.x,
                (tp[1] - cam.ay) - cam.y,
                (tp[2] - cam.az) - cam.z,
              );
            }
            if (hullAim || shieldUp || !eShield) _beamTo.copy(_beamHit);
            else extendBeamEnd(_beamFrom, _beamHit, eShield, _beamTo);
          }
          beam.setEndpoints(_beamFrom, _beamTo);
          if (!Array.isArray(target) && beam.arrived && beam.active > 0.01 && shieldUp && !hullAim) {
            this.hooks?.combat?.shieldBeamHit?.(target, _beamHit, 0.9);
          }
          // 命中末端持续撞击光团（命中即亮、持续保持、亮度平滑呼吸；颜色同发射光束）
          if (beam.arrived && beam.active > 0.01) {
            _beamImp.copy(_beamHit);
            if (!shieldUp && eShield && !hullAim) _beamImp.lerp(_beamTo, 0.35);
            const bw = Math.max((s.def?.length_m ?? 300) * 0.014, 2.5);
            const tv = Array.isArray(target)
              ? null
              : (target?.type === 'player'
                ? (playerNow?.vel ?? null)
                : (target?.ship?.fleetVel ?? target?.ship?.vel ?? target?.fleetVel ?? target?.vel ?? null));
            (this.impactFx ?? getPhaserHitFlashFx(this.hooks.fx)).hold(
              key,
              _beamImp,
              Math.max(2.4, bw * 1.05),
              info.color ?? s.def?.phaser?.color ?? '#ffd66b',
              [cam.x, cam.y, cam.z],
              tv,
            );
          }
        }
      }
      beam.update(dt);
    }
  }

  dispose() {
    const fx = this.hooks?.fx;
    for (const beam of this.beams.values()) fx?.scene?.remove(beam);
    this.beams.clear();
    this.beamInfo.clear();
  }
}
