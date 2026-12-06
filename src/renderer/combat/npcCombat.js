// 敌舰 AI：发现友舰/玩家后缓慢接近，相位炮为主武器，间歇发射单发鱼雷。
//
// 设计约束（来自场景编辑器需求）：
//   - 约 6000 m 内检测到友舰才主动攻击；超出 9000 m 放弃追击。
//   - 接近速度刻意放慢（默认 420 m/s），保证玩家能看清完整船体外形。
//   - 相位炮为主武器；鱼雷有较长独立冷却，不可持续连发。
//   - 只接管 enemy 单位；友舰 AI 保持原有轨道/巡逻/停靠逻辑。
import { Vector3, Quaternion, Matrix4 } from 'three';
import { CONFIG } from '../../shared/config.js';
import { PhaserBeam } from './phaserBeam.js';
import { TorpedoPool } from './photonTorpedo.js';
import { bodyGamePos } from '../../shared/scenario/scenario.js';

const _f = new Vector3();
const _u = new Vector3();
const _r = new Vector3();
const _m = new Matrix4();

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
    scene, camera, fx, aiShips, getPlayer, getCamWorld,
    damageShip, damagePlayer, hitShield, onBanner,
  }) {
    this.scene = scene;
    this.camera = camera;
    this.fx = fx;
    this.aiShips = aiShips;
    this.getPlayer = getPlayer || (() => null);
    this.getCamWorld = getCamWorld || (() => ({ x: 0, y: 0, z: 0 }));
    this.damageShip = damageShip || (() => {});
    this.damagePlayer = damagePlayer || (() => {});
    this.hitShield = hitShield || (() => {});
    this.onBanner = onBanner || (() => {});
    this.states = new Map();          // enemy ship -> { beam, target, phaserCd, torpCd }
    // 敌舰鱼雷共用一个池（场景坐标 = 相机相对坐标）
    this.torpedoes = new TorpedoPool(12, 20, '#ff5a3c');
    this.fx.scene.add(this.torpedoes);
    this.time = 0;
  }

  _initState(s) {
    const len = s.def?.length_m ?? 300;
    const beam = new PhaserBeam({ width: Math.max(3, len * 0.012), duration: 1.0 });
    beam.setColor(s.def?.phaser?.color ?? '#ff6b6b');
    this.fx.scene.add(beam);
    const st = {
      beam,
      target: null,
      phaserCd: 1.5 + Math.random() * 2,
      torpCd: 6 + Math.random() * 10,
    };
    this.states.set(s, st);
    return st;
  }

  _disposeState(s) {
    const st = this.states.get(s);
    if (!st) return;
    this.fx.scene.remove(st.beam);
    this.states.delete(s);
  }

  _validShipTarget(ship) {
    return ship && !ship.dead && this.aiShips.includes(ship) && ship.def?.role !== 'enemy';
  }

  _validTarget(st, player) {
    if (!st.target) return false;
    if (st.target.type === 'player') {
      return !!player && player.alive !== false && player.pos;
    }
    return this._validShipTarget(st.target.ship);
  }

  _targetPos(st, player) {
    if (st.target?.type === 'player') return player?.pos ?? null;
    return st.target?.ship?.pos ?? null;
  }

  _pickTarget(s, player) {
    const cfg = CONFIG.aiCombat;
    let best = null, bestD = Infinity;
    if (player?.pos && player.alive !== false) {
      const d = dist3(s.pos, player.pos);
      if (d <= cfg.detectRange_m) { best = { type: 'player' }; bestD = d; }
    }
    for (const o of this.aiShips) {
      if (o === s || !this._validShipTarget(o)) continue;
      const d = dist3(s.pos, o.pos);
      if (d <= cfg.detectRange_m && d < bestD) {
        best = { type: 'ship', ship: o };
        bestD = d;
      }
    }
    return best;
  }

  /** 敌舰开火：相位炮（主武器）+ 单发鱼雷（独立长冷却） */
  _fire(s, st, targetPos, camWorld, player) {
    const cfg = CONFIG.aiCombat;
    const len = s.def?.length_m ?? 300;
    const fwd = new Vector3(0, 0, 1).applyQuaternion(s.quat);
    const from = [
      s.pos[0] + fwd.x * len * 0.45 - camWorld.x,
      s.pos[1] + fwd.y * len * 0.45 - camWorld.y,
      s.pos[2] + fwd.z * len * 0.45 - camWorld.z,
    ];
    const to = [
      targetPos[0] - camWorld.x,
      targetPos[1] - camWorld.y,
      targetPos[2] - camWorld.z,
    ];
    // 锁定本次开火时的目标：鱼雷飞行期间即使 AI 切换目标，伤害仍结算给原目标
    const fireTarget = st.target;
    const applyDamage = (shieldDmg, hullDmg, hitPoint) => {
      if (fireTarget.type === 'player') {
        this.damagePlayer(shieldDmg, hullDmg);
      } else {
        this.hitShield(fireTarget.ship, hitPoint, 1);
        this.damageShip(fireTarget.ship, shieldDmg, hullDmg);
      }
    };

    // 相位炮：每隔 phaserCooldown_s 一次短光束
    if (st.phaserCd <= 0) {
      st.phaserCd = cfg.phaserCooldown_s;
      st.beam.fire(
        new Vector3(...from), new Vector3(...to), 0.9,
      );
      applyDamage(cfg.phaserShieldDamage, cfg.phaserHullDamage, new Vector3(...to));
    }

    // 鱼雷：有发射口才用；单发、长冷却、不连射
    const hasTorp = (s.def?.torpedo?.launchers?.length ?? 0) > 0;
    if (hasTorp && st.torpCd <= 0) {
      st.torpCd = cfg.torpedoCooldown_s;
      const targetFn = () => {
        const tp = fireTarget.type === 'player'
          ? this.getPlayer()?.pos
          : fireTarget.ship?.pos;
        if (!tp) return null;
        const cw = this.getCamWorld();
        return new Vector3(tp[0] - cw.x, tp[1] - cw.y, tp[2] - cw.z);
      };
      this.torpedoes.fire(
        new Vector3(...from), new Vector3(...to), cfg.torpedoSpeed_mps, targetFn,
        (hitPoint) => applyDamage(cfg.torpedoShieldDamage, cfg.torpedoHullDamage, hitPoint),
      );
    }
  }

  update(dt, camWorld) {
    this.time += dt;
    const cfg = CONFIG.aiCombat;
    const player = this.getPlayer();

    // 清理已被玩家摧毁的敌舰
    for (const s of [...this.states.keys()]) {
      if (!this.aiShips.includes(s) || s.dead) this._disposeState(s);
    }

    for (const s of [...this.aiShips]) {
      if (s.dead || s.def?.role !== 'enemy') continue;
      const st = this.states.get(s) ?? this._initState(s);
      const playerRef = player ? { ...player, alive: player.alive !== false } : null;

      // 目标丢失/超距 → 重新选择
      if (!this._validTarget(st, playerRef)) st.target = null;
      if (st.target) {
        const tp = this._targetPos(st, playerRef);
        if (!tp || dist3(s.pos, tp) > cfg.loseRange_m) st.target = null;
      }
      if (!st.target) st.target = this._pickTarget(s, playerRef);

      const targetPos = this._targetPos(st, playerRef);
      st.phaserCd -= dt;
      st.torpCd -= dt;
      if (!targetPos) {
        s.engaged = false;
        if (s.patrol) s.patrol.lastT = null;   // 脱离交战后从当前位置恢复巡逻，不瞬移
        continue;
      }

      // 缓慢接近并停下开火；空间站/停靠舰保持原位
      const dist = dist3(s.pos, targetPos);
      const canMove = !s.static && !s.dockedTo && s.def?.kind !== 'station';
      if (canMove && dist > cfg.holdDistance_m) {
        const dir = norm3([
          targetPos[0] - s.pos[0], targetPos[1] - s.pos[1], targetPos[2] - s.pos[2],
        ]);
        const step = Math.min(cfg.approachSpeed_mps * dt, dist - cfg.holdDistance_m);
        s.pos = [
          s.pos[0] + dir[0] * step,
          s.pos[1] + dir[1] * step,
          s.pos[2] + dir[2] * step,
        ];
        s.vel = [dir[0] * cfg.approachSpeed_mps, dir[1] * cfg.approachSpeed_mps, dir[2] * cfg.approachSpeed_mps];
      } else {
        s.vel = [0, 0, 0];
      }
      // 机头始终指向目标（+Z 船头），机腹尽量朝最近天体
      const near = s.bodyKey ? bodyGamePos(s.bodyKey) : null;
      const upHint = near
        ? norm3([s.pos[0] - near[0], s.pos[1] - near[1], s.pos[2] - near[2]])
        : [0, 1, 0];
      s.quat.copy(faceQuat(s.pos, targetPos, upHint));
      // 只有会移动的舰船才接管位姿；空间站/停靠舰保持原有轨道或对接口姿态
      s.engaged = canMove;

      if (dist <= cfg.detectRange_m) this._fire(s, st, targetPos, camWorld, playerRef);
    }

    for (const st of this.states.values()) st.beam.update(dt);
    this.torpedoes.update(dt, this.camera);
  }
}
