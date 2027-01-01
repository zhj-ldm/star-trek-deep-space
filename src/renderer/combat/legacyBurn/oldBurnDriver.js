// 旧版舰体燃烧驱动（2026-12-29 新版“统一燃烧斑 + 逐舰实例化烟柱”之前的版本）
// 保留备用，不再被主流程 import。
//
// 旧版构成：
//  - hullBurn.old.js：分开的燃烧斑 addHullBurn + 焦痕 addHullScorch，火斑/焦痕分别计时；
//    护盾破后舰体每掉 20% 长一处燃烧斑（最多 4 处），每次光束/鱼雷打裸舰体还会加焦痕；
//  - 下方这几个函数：每帧用 phaserImpactFx 的「燃烧爆炸」池（火球 + 浓烟 + 火花，最多 24 团）
//    从每个燃烧斑位置按距离 LOD 间隔喷发。
//
// 如需切回旧版：把 legacyBurn/hullBurn.old.js 覆盖回 combat/hullBurn.js，
// 并在 CombatSystem 中改回 import 这组函数与旧版初始化（this.burnFx = getPhaserImpactFx(this.fx)，
// 去掉 burnSmoke/prewarmHullBurn），main.js 的 onHullBurn 改回 shipInstancer.detach。
import { Vector3 } from 'three';
import { getPhaserImpactFx } from '../phaserImpactFx.js';
import {
  addHullBurn, addHullScorch, clearHullBurns, updateHullBurns, setHullBurnDim, getHullBurnPatches,
} from './hullBurn.old.js';

const _burnPos = new Vector3();
const _pulseCamArr = [0, 0, 0];

/** 在舰体表面加一枚烧焦痕（旧版：与火斑分开的独立焦痕槽） */
export function addHullScorchLegacy(combat, ship) {
  if (!ship?.group) return;
  combat.onHullBurn(ship);
  addHullScorch(ship.group, {
    key: ship.def?.classId,
    length_m: ship.def?.length_m ?? 300,
    onExpire: () => combat.onHullBurnExpire(ship),
  });
}

/** AI 舰体燃烧：护盾破后舰体每掉 20% 长一处（最多 4 处） */
export function maybeBurnShipLegacy(combat, target, beforeShield) {
  const h = combat.aiHealth.get(target);
  const max = combat.aiMaxHealth.get(target);
  if (!h || !max || !target?.group) return;
  const opts = {
    key: target.def?.classId,
    length_m: target.def?.length_m ?? 300,
    onExpire: () => combat.onHullBurnExpire(target),
  };
  if (!(max.hull > 0)) return;
  const steps = Math.min(4, Math.floor((1 - h.hull / max.hull) * 5 + 1e-6));
  if (target._hullBurn == null) target._hullBurn = 0;
  while (target._hullBurn < steps) {
    target._hullBurn += 1;
    combat.onHullBurn(target);
    if (addHullBurn(target.group, opts)) {
      combat._burning.set(target.group, {
        frame: target.group,
        length_m: target.def?.length_m ?? 300,
        velFn: () => target.vel ?? target.fleetVel ?? null,
      });
    }
  }
}

/** 玩家舰体燃烧：逻辑同上，燃烧斑挂在 shipRoot 下 */
export function maybeBurnPlayerLegacy(combat, beforeShield) {
  const h = combat.playerHealth;
  const max = combat.playerMaxHealth;
  if (!h || !max || !combat.shipRoot) return;
  const opts = {
    key: combat.def.classId,
    length_m: combat.def.length_m ?? 300,
  };
  if (!(max.hull > 0)) return;
  const steps = Math.min(4, Math.floor((1 - h.hull / max.hull) * 5 + 1e-6));
  while (combat._playerBurn < steps) {
    combat._playerBurn += 1;
    if (addHullBurn(combat.shipRoot, opts)) {
      combat._burning.set(combat.shipRoot, {
        frame: combat.shipRoot,
        length_m: combat.def.length_m ?? 300,
        velFn: () => combat.getShipVel?.() ?? null,
      });
    }
  }
}

/** 旧版燃烧点喷发：按距离 LOD 间隔调用 phaserImpactFx.burst 生成燃烧爆炸 */
export function updateBurnFxLegacy(combat) {
  if (!combat._burning.size) return;
  const cr = combat.getCamRender?.();
  let cam = null;
  if (cr) {
    _pulseCamArr[0] = cr.x; _pulseCamArr[1] = cr.y; _pulseCamArr[2] = cr.z;
    cam = _pulseCamArr;
  }
  const burnFx = combat.burnFx || (combat.burnFx = getPhaserImpactFx(combat.fx));
  for (const [frame, info] of combat._burning) {
    const patches = getHullBurnPatches(frame);
    if (!patches || !patches.length) {
      combat._burning.delete(frame);
      continue;
    }
    const L = Math.max(1, info.length_m || 300);
    const k = Math.max(2.4, Math.max(L * 0.014, 2.5) * 1.05);
    for (let i = 0; i < patches.length; i++) {
      const p = patches[i];
      _burnPos.copy(p.pos);
      frame.localToWorld(_burnPos);
      const shipLengths = _burnPos.length() / L;
      let interval;
      if (shipLengths < 40) interval = 0.62;
      else if (shipLengths < 120) interval = 0.95;
      else if (shipLengths < 260) interval = 1.45;
      else continue;
      if (p._fxNext == null) p._fxNext = combat.time + Math.random() * 0.18;
      if (combat.time < p._fxNext) continue;
      p._fxNext = combat.time + interval * (0.85 + Math.random() * 0.3);
      const j = k * 0.32;
      _burnPos.x += (Math.random() - 0.5) * j;
      _burnPos.y += (Math.random() - 0.5) * j;
      _burnPos.z += (Math.random() - 0.5) * j;
      burnFx.burst(_burnPos, k, cam, info.velFn?.() ?? null);
    }
  }
}

export { addHullBurn, addHullScorch, clearHullBurns, updateHullBurns, setHullBurnDim, getHullBurnPatches };
