// 第三人称追尾相机：刚性跟随飞船姿态（含滚转/俯仰/翻转），左键拖动在船体系内环绕，
// 滚轮按指数缩放。不设横滚/俯仰/距离硬上限（仅保留 5 m 最小距离防止退化）。
import { Vector3, Quaternion } from 'three';
import { CONFIG } from './config.js';

const DEG = Math.PI / 180;
const LOCAL_UP = new Vector3(0, 1, 0);
const LOCAL_RIGHT = new Vector3(1, 0, 0);
const LOCAL_BACK = new Vector3(0, 0, -1);

/** 船体系下的环绕基：返回偏移方向与相机 up（均为局部坐标，未乘距离）
   *  注意：先俯仰（绕局部 +X）再偏航（绕局部 +Y），否则在 yaw=±90° 时俯仰会失效
   *  复用临时对象，避免每帧分配（调用方按帧消费返回值） */
const _qYaw = new Quaternion();
const _qPitch = new Quaternion();
const _q = new Quaternion();
const _fDir = new Vector3();
const _fUp = new Vector3();
export class OrbitCameraRig {
  constructor(cfg = CONFIG.camera) {
    this.cfg = cfg;
    this.yaw = 0;                 // 弧度，绕船体 up（局部 +Y）
    this.pitch = 0;               // 弧度，绕船体右轴（局部 +X），>0 相机在船体上方
    this.distance = cfg.distance_m;
  }

  /** 鼠标左键拖动（像素位移）：以飞船为中心环绕
   *  向下拖 → 相机上移；向上拖 → 相机下移；
   *  左右为反向环绕（向右拖 → 相机向左绕） */
  drag(dxPx, dyPx) {
    this.yaw -= dxPx * this.cfg.dragYawSensitivity_degPerPx * DEG;
    this.pitch += dyPx * this.cfg.dragPitchSensitivity_degPerPx * DEG;
    // 不设上下限：允许连续环绕与翻转
  }

  /** 滚轮：指数式缩放（比例变化），单事件限幅；不设最大距离上限 */
  zoom(wheelDeltaY) {
    const cap = this.cfg.maxWheelDeltaPerEvent ?? 240;
    const d = Math.max(-cap, Math.min(cap, wheelDeltaY || 0));
    this.distance *= Math.exp(d * (this.cfg.zoomExponentPerDelta ?? 0.0006));
    const min = this.cfg.minDistance_m ?? 5;
    if (this.distance < min) this.distance = min;
  }

  /** "/" 复位到标准追尾视角 */
  reset() {
    this.yaw = 0;
    this.pitch = 0;
    this.distance = this.cfg.distance_m;
  }

  /** 船体系下的环绕基：返回偏移方向与相机 up（均为局部坐标，未乘距离）
   *  注意：先俯仰（绕局部 +X）再偏航（绕局部 +Y），否则在 yaw=±90° 时俯仰会失效 */
  getLocalFrame() {
    _qYaw.setFromAxisAngle(LOCAL_UP, this.yaw);
    _qPitch.setFromAxisAngle(LOCAL_RIGHT, this.pitch);
    _q.copy(_qYaw).multiply(_qPitch);
    _fDir.copy(LOCAL_BACK).applyQuaternion(_q).normalize();
    _fUp.copy(LOCAL_UP).applyQuaternion(_q).normalize();
    return { dir: _fDir, up: _fUp };
  }

  /** 兼容旧接口：给定船体 forward/up 时的世界偏移（仅测试用） */
  getOffset(forward, up) {
    const { dir } = this.getLocalFrame();
    const u = new Vector3().copy(up).normalize();
    const f = new Vector3().copy(forward).normalize();
    // 以 (forward, up) 构造船体基，把局部偏移转到世界
    const x = new Vector3().crossVectors(u, f).normalize();
    const y = new Vector3().crossVectors(f, x).normalize();
    const world = new Vector3()
      .addScaledVector(x, dir.x)
      .addScaledVector(y, dir.y)
      .addScaledVector(f, dir.z);
    return world.normalize().multiplyScalar(this.distance);
  }

  get state() {
    return {
      yawDeg: this.yaw / DEG,
      pitchDeg: this.pitch / DEG,
      distance: this.distance,
    };
  }
}
