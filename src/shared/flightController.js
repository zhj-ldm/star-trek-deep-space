// 飞行模型（纯逻辑，无渲染依赖）：可在 Node 中作为验收对象运行。
// 规则：
//   1. velocity = forward * throttleSpeed（禁止侧向速度）
//   2. 姿态只由按键改变：W/S 俯仰、A/D 滚转、K/P 偏航；按住生效、松开立即停止
//   3. 不做任何自动回正（太空可任意朝向），重力只影响位置而非姿态
import { Vector3, Quaternion, Matrix4 } from 'three';
import { CONFIG, getLevel } from './config.js';

const UP = new Vector3(0, 1, 0);
const LOCAL_X = new Vector3(1, 0, 0);
const LOCAL_Y = new Vector3(0, 1, 0);
const LOCAL_Z = new Vector3(0, 0, 1);

export class FlightController {
  constructor(config = CONFIG) {
    this.cfg = config;
    this.position = new Vector3(0, 0, 0); // 阶段 1：米；阶段 2 由 f64 世界坐标替代
    this.quaternion = new Quaternion();
    this.forward = new Vector3(0, 0, 1);
    this.up = new Vector3(0, 1, 0);
    this.roll = 0;                 // 横滚角（弧度，+ 为左滚）
    this.throttleIndex = config.throttle.startIndex;
    this.speed = 0;
    this.velocity = new Vector3();
    this.lastAimAngle = null;
    this.lastAlignError = 0;
    this.assertion = { clashDeg: 0, ok: true };
    // 角速度惯性（度/秒）：按下建立、松开衰减
    this.rates = { pitch: 0, roll: 0, yaw: 0 };
  }

  get level() { return getLevel(this.throttleIndex); }

  /** O: +1 档，L: -1 档（档位锁存） */
  stepThrottle(dir) {
    const n = this.cfg.throttle.levels.length;
    this.throttleIndex = Math.max(0, Math.min(n - 1, this.throttleIndex + dir));
    this._updateSpeed();
    return this.level;
  }

  setThrottleLevel(index) {
    const n = this.cfg.throttle.levels.length;
    this.throttleIndex = Math.max(0, Math.min(n - 1, index));
    this._updateSpeed();
    return this.level;
  }

  _updateSpeed() {
    this.speed = this.level.fraction * this.cfg.throttle.Vmax_mps;
  }

  /** 设置世界 forward（用于初始化/测试）：保持当前 upRef 尽量竖直 */
  setForward(v) {
    this.setAttitude(new Vector3(v.x, v.y, v.z), new Vector3(0, 1, 0), 0);
  }

  _recomputeBasis() {
    this.forward.copy(LOCAL_Z).applyQuaternion(this.quaternion).normalize();
    this.up.copy(LOCAL_Y).applyQuaternion(this.quaternion).normalize();
  }

  /** 直接给定姿态：forward / upRef / roll（局部 Z 轴旋转） */
  setAttitude(forward, upRef, roll = 0) {
    this.rates.pitch = 0; this.rates.roll = 0; this.rates.yaw = 0;
    const f = new Vector3().copy(forward).normalize();
    const u = new Vector3().copy(upRef).normalize();
    const x = new Vector3().crossVectors(u, f);
    if (x.lengthSq() < 1e-12) x.set(1, 0, 0);
    x.normalize();
    const y = new Vector3().crossVectors(f, x).normalize();
    const m = this._basisMat ?? (this._basisMat = new Matrix4());
    m.makeBasis(x, y, f);
    this.quaternion.setFromRotationMatrix(m);
    this.roll = roll;
    if (roll !== 0) {
      _tmpQ.setFromAxisAngle(LOCAL_Z, -roll);
      this.quaternion.multiply(_tmpQ);
    }
    this._recomputeBasis();
  }

  /**
   * 单步推进（姿态 + 速度）
   * @param {number} dt 秒
   * @param {{pitchDir?:number, rollDir?:number, yawDir?:number, upRef?:Vector3|null, integrate?:boolean}} input
   *        pitchDir: +1 俯（W，船头下压）/ -1 仰（S）/ 0
   *        rollDir:  +1 左滚（A）/ -1 右滚（D）/ 0
   *        yawDir:   +1 左偏航（K）/ -1 右偏航（P）/ 0
   *        upRef:    用于偏航轴（当地竖直），缺省世界 +Y
   */
  update(dt, input = {}) {
    const { pitchDir = 0, rollDir = 0, yawDir = 0, upRef = null, integrate = true } = input;
    const cfg = this.cfg.input;
    const deg = Math.PI / 180;

    // --- 0. 角速度惯性：目标角速度 = 按键 × 速率；一阶平滑建立/衰减 ---
    const tauUp = cfg.attitudeTauUp_s ?? 0.28;
    const tauDown = cfg.attitudeTauDown_s ?? 0.16;
    const smooth = (cur, target) => {
      const tau = Math.abs(target) > Math.abs(cur) ? tauUp : tauDown;
      const k = 1 - Math.exp(-dt / Math.max(tau, 1e-4));
      let next = cur + (target - cur) * k;
      if (target === 0 && Math.abs(next) < 0.05) next = 0; // 彻底停住，避免无穷小残留
      return next;
    };
    this.rates.pitch = smooth(this.rates.pitch, pitchDir * cfg.pitchRateDeg_s);
    this.rates.roll = smooth(this.rates.roll, rollDir * cfg.rollRateDeg_s);
    this.rates.yaw = smooth(this.rates.yaw, yawDir * cfg.yawRateDeg_s);

    // --- 1. 偏航（K/P）：绕"船体当前 up 轴"转向（纯体轴，不参考地表/世界竖直） ---
    if (this.rates.yaw !== 0) {
      const axis = _tmpA.copy(this.up).normalize();
      _tmpQ.setFromAxisAngle(axis, this.rates.yaw * deg * dt);
      this.quaternion.premultiply(_tmpQ);
      this._recomputeBasis();
    }

    // --- 2. 俯仰（W/S）：绕船体右/左横轴，绕序使 +1 = 船头下压 ---
    if (this.rates.pitch !== 0) {
      _tmpQ.setFromAxisAngle(LOCAL_X, this.rates.pitch * deg * dt);
      this.quaternion.multiply(_tmpQ);
      this._recomputeBasis();
    }

    // --- 3. 横滚（A/D）：绕船体 forward 轴，不做自动回正 ---
    // 约定：roll > 0 为左滚（左翼下沉）。绕 LOCAL_Z 正向旋转会让左翼（+X）抬起（右滚），故取负角。
    if (this.rates.roll !== 0) {
      const dRoll = this.rates.roll * deg * dt;
      this.roll = clamp(this.roll + dRoll, -Math.PI, Math.PI);
      _tmpQ.setFromAxisAngle(LOCAL_Z, -dRoll);
      this.quaternion.multiply(_tmpQ);
      this._recomputeBasis();
    }

    // --- 4. 速度 / 位移：velocity 严格沿 forward ---
    this._updateSpeed();
    this.velocity.copy(this.forward).multiplyScalar(this.speed);
    if (integrate) this.position.addScaledVector(this.velocity, dt);

    // --- 5. 断言：速度方向与 forward 夹角必须为 0 ---
    if (this.cfg.sim.assertVelocityAligned && Math.abs(this.speed) > 1e-9) {
      const cross = _tmpC.crossVectors(this.velocity, this.forward).length();
      const denom = this.velocity.length() * this.forward.length();
      const s = Math.min(1, cross / Math.max(denom, 1e-12));
      this.assertion.clashDeg = Math.asin(s) * 180 / Math.PI;
      this.assertion.ok = this.assertion.clashDeg < 1e-6;
      if (!this.assertion.ok) {
        throw new Error(`速度方向偏离 forward ${this.assertion.clashDeg}°（必须为 0）`);
      }
    }
    return this;
  }

  /**
   * 自动转到完整姿态（forward + 上方向），总转角受限。
   * rollHint：forward 与 upRef 接近平行时（如垂直爬升），用它决定机翼朝向，避免姿态翻转。
   * 对接用它保持"上方朝上"地飞进去，而不是贴口时再突然掰正。
   */
  aimAttitude(forward, upRef, maxAngleRad, rollHint = null) {
    const f = new Vector3(forward[0] ?? forward.x, forward[1] ?? forward.y, forward[2] ?? forward.z).normalize();
    const u = new Vector3(upRef[0] ?? upRef.x, upRef[1] ?? upRef.y, upRef[2] ?? upRef.z);
    u.addScaledVector(f, -u.dot(f));
    if (u.lengthSq() < 1e-4 && rollHint) {
      u.set(rollHint[0] ?? rollHint.x, rollHint[1] ?? rollHint.y, rollHint[2] ?? rollHint.z);
      u.addScaledVector(f, -u.dot(f));
    }
    if (u.lengthSq() < 1e-4) {
      const ref = Math.abs(f.y) > 0.98 ? new Vector3(0, 0, 1) : new Vector3(0, 1, 0);
      u.copy(ref).addScaledVector(f, -ref.dot(f));
      if (u.lengthSq() < 1e-4) u.set(0, 0, 1);
    }
    u.normalize();
    const x = new Vector3().crossVectors(u, f);
    if (x.lengthSq() < 1e-12) x.set(1, 0, 0); else x.normalize();
    const y = new Vector3().crossVectors(f, x).normalize();
    const m = new Matrix4().makeBasis(x, y, f);
    _tmpQ.setFromRotationMatrix(m);
    this.quaternion.rotateTowards(_tmpQ, Math.max(0, maxAngleRad));
    this._recomputeBasis();
    this.roll = 0;
  }

  /** 自动转向（星图导航）：把船头以受限角速度转向世界方向 dir */
  aimAt(dir, maxAngleRad) {
    const f = new Vector3(dir[0] ?? dir.x, dir[1] ?? dir.y, dir[2] ?? dir.z).normalize();
    const upRef = Math.abs(f.y) > 0.98 ? new Vector3(0, 0, 1) : new Vector3(0, 1, 0);
    const x = new Vector3().crossVectors(upRef, f).normalize();
    const y = new Vector3().crossVectors(f, x).normalize();
    const m = new Matrix4().makeBasis(x, y, f);
    _tmpQ.setFromRotationMatrix(m);
    this.quaternion.rotateTowards(_tmpQ, Math.max(0, maxAngleRad));
    this._recomputeBasis();
    this.roll = 0;
  }

  /** 当前速度方向与 forward 夹角（度），0 表示严格一致 */
  getVelocityMisalignmentDeg() {
    if (Math.abs(this.speed) < 1e-9) return 0;
    const a = Math.acos(Math.max(-1, Math.min(1,
      this.velocity.clone().normalize().dot(this.forward))));
    return a * 180 / Math.PI;
  }

  /** 船体 up 与当地竖直夹角（度） */
  getUpMisalignmentDeg(upRef) {
    return Math.acos(Math.max(-1, Math.min(1, this.up.dot(upRef)))) * 180 / Math.PI;
  }

  /** 姿态角（用于 HUD）：pitch 相对当地水平面，heading 方位，roll */
  getAttitude(upRef = UP) {
    const pitch = Math.asin(clamp(this.forward.dot(upRef), -1, 1)) * 180 / Math.PI;
    return { pitch, rollDeg: this.roll * 180 / Math.PI };
  }
}

function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }

const _tmpA = new Vector3();
const _tmpB = new Vector3();
const _tmpC = new Vector3();
const _tmpQ = new Quaternion();
