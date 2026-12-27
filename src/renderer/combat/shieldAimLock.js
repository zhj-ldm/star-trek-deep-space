// 护盾瞄点锁定：一轮相位炮开火瞬间取定的护盾表面点，之后只随目标舰刚体运动，
// 不再随射手/目标相对位置重新求“最近点”。换算到目标舰本地坐标保存。
// 说明：护盾破了 / 双方护盾椭球相交时仍走原有「舰体表面预采样最近点」逻辑，不使用本锁定。
import { Vector3, Quaternion } from 'three';

const _invQ = new Quaternion();
const _rel = new Vector3();

/** 把场景/相机相对坐标下的护盾命中点换算成目标舰本地坐标（相对目标原点与姿态） */
export function captureShieldAimLocal(point, targetOrigin, targetQuat) {
  _invQ.copy(targetQuat).invert();
  return _rel.subVectors(point, targetOrigin).applyQuaternion(_invQ).clone();
}

/** 把目标舰本地坐标的锁定瞄点还原到当前帧的场景/相机相对坐标（out 可复用） */
export function resolveShieldAimLocal(local, targetOrigin, targetQuat, out = new Vector3()) {
  return out.copy(local).applyQuaternion(targetQuat).add(targetOrigin);
}