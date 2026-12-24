// 平滑转向（角速度惯性）：所有 AI 舰船转向前先“起转加速”，到目标前提前“收油减速”，
// 无目标/松开时按惯性衰减，不再瞬间达到最多转速或瞬间停住。
// 不改速度与位置，只更新四元数姿态；调用方仍负责“位移严格沿船头”。
import { Vector3, Quaternion } from 'three';

const _errQ = new Quaternion();
const _curInv = new Quaternion();
const _dq = new Quaternion();
const _axis = new Vector3();
const _dir = new Vector3();

/**
 * @param {object} holder 挂载角速度状态的普通对象（如舰船状态 st / 巡逻状态 p / 舰船对象 s）
 * @param {string} key holder 上保存角速度 Vector3 的字段名
 * @param {import('three').Quaternion} quat 当前姿态（原地修改）
 * @param {import('three').Quaternion|null} targetQ 目标姿态；null 表示松开/无目标
 * @param {number} maxRate 当前允许的最大角速度（rad/s）
 * @param {number} dt 步长（秒）
 * @param {{tauUp?:number, tauDown?:number, kp?:number}} [opts]
 */
export function smoothTurnTowards(holder, key, quat, targetQ, maxRate, dt, opts = {}) {
  if (!(dt > 0) || !(maxRate > 0)) return;
  const tauUp = Math.max(0.05, opts.tauUp ?? 0.34);
  const tauDown = Math.max(0.05, opts.tauDown ?? 0.3);
  const kp = opts.kp ?? 4.2;
  let w = holder[key];
  if (!w) { w = new Vector3(); holder[key] = w; }

  // 无目标：角速度按惯性平滑衰减，继续带着余速转完（松开不瞬间停）
  if (!targetQ) {
    const decay = Math.exp(-dt / tauDown);
    w.multiplyScalar(decay);
    if (w.lengthSq() < 1e-8) { w.set(0, 0, 0); return; }
    _dir.copy(w).normalize();
    _dq.setFromAxisAngle(_dir, w.length() * dt);
    quat.premultiply(_dq).normalize();
    return;
  }

  // 误差四元数：把当前姿态转到目标姿态（世界系旋转）
  _curInv.copy(quat).invert();
  _errQ.copy(targetQ).multiply(_curInv);
  if (_errQ.w < 0) { _errQ.x = -_errQ.x; _errQ.y = -_errQ.y; _errQ.z = -_errQ.z; _errQ.w = -_errQ.w; }
  const angle = 2 * Math.acos(Math.max(-1, Math.min(1, _errQ.w)));
  const sinHalf = Math.sqrt(Math.max(0, 1 - _errQ.w * _errQ.w));

  if (angle < 1e-4 || sinHalf < 1e-5) {
    // 已对准：残余角速度惯性衰减
    const decay = Math.exp(-dt / tauDown);
    w.multiplyScalar(decay);
    if (w.lengthSq() < 1e-8) { w.set(0, 0, 0); return; }
    _dir.copy(w).normalize();
    _dq.setFromAxisAngle(_dir, w.length() * dt);
    quat.premultiply(_dq).normalize();
    return;
  }

  _axis.set(_errQ.x, _errQ.y, _errQ.z).multiplyScalar(1 / sinHalf);
  const aUp = maxRate / tauUp;
  const aDown = maxRate / tauDown;
  // 目标角速度：比例项 + 制动上限（剩余角度越小，最高允许角速度越低，避免冲过头来回摆）
  const brake = Math.sqrt(2 * aDown * angle);
  const wantMag = Math.min(maxRate, angle * kp, brake);
  const wx = _axis.x * wantMag, wy = _axis.y * wantMag, wz = _axis.z * wantMag;
  const curMag = w.length();
  // 角加速度限制：起转按 aUp 加速，改向/收速按 aDown 减速（反向必先减到 0，产生惯性感）
  const a = wantMag >= curMag ? aUp : aDown;
  const maxDv = a * dt;
  let dwx = wx - w.x, dwy = wy - w.y, dwz = wz - w.z;
  const dw = Math.hypot(dwx, dwy, dwz);
  if (dw <= maxDv) { w.set(wx, wy, wz); }
  else { const k = maxDv / dw; w.set(w.x + dwx * k, w.y + dwy * k, w.z + dwz * k); }

  const wm = w.length();
  if (wm < 1e-7) return;
  const step = Math.min(angle, wm * dt);
  _dir.copy(w).multiplyScalar(1 / wm);
  _dq.setFromAxisAngle(_dir, step);
  quat.premultiply(_dq).normalize();
}

/** 清空某对象上的角速度状态（瞬移/切换模式/换目标时避免带着旧惯性） */
export function resetSmoothTurn(holder, key) {
  if (!holder) return;
  const w = holder[key];
  if (w && typeof w.set === 'function') w.set(0, 0, 0);
  else holder[key] = null;
}
