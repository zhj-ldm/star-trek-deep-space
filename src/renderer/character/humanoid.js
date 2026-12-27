// 程序化人形角色：纯代码搭骨架（不依赖外部 GLB），带关节层级 + 走/站/坐三套姿态。
// 约定：+Y 上、+Z 前（面朝方向）、原点 = 双脚落地点中心；名义身高 1.75 m，
// 实际身高通过 group.scale 等比缩放（身高 = 高度，眼睛高度随身高自然变化）。
//
// 关节链：
//   root ─ pelvis ─┬─ torso ─┬─ neck ─ head
//                  │         ├─ armL ─ elbowL
//                  │         └─ armR ─ elbowR
//                  ├─ legL ─ kneeL
//                  └─ legR ─ kneeR
import {
  BoxGeometry, CapsuleGeometry, CylinderGeometry, Group, Mesh,
  MeshStandardMaterial, SphereGeometry, Vector3,
} from 'three';

export const HUMANOID_NOMINAL_HEIGHT = 1.75;   // 名义身高（模型原始尺寸）
export const HUMANOID_EYE_STAND_Y = 1.61;      // 站姿眼睛高度（名义身高下，从脚底算）
export const HUMANOID_EYE_SIT_Y = 1.18;        // 坐姿眼睛高度（名义身高下，从脚底算）
export const HUMANOID_EYE_Z = 0.085;           // 眼睛相对头部中心的前移量

const HIP_Y = 0.91;            // 站姿骨盆（髋关节）高度
const SIT_PELVIS_Y = 0.48;     // 坐姿骨盆高度（大腿水平时脚正好落地）
const THIGH_LEN = 0.42;
const SHIN_LEN = 0.42;
const UPPER_ARM_LEN = 0.29;
const HALF_PI = Math.PI / 2;

let _mats = null;
function mats() {
  if (_mats) return _mats;
  const mk = (color, o = {}) => new MeshStandardMaterial({
    color, roughness: o.roughness ?? 0.8, metalness: o.metalness ?? 0.04, emissive: o.emissive ?? 0x0c0a0b,
  });
  _mats = {
    top: mk(0x9b2330, { roughness: 0.72, emissive: 0x1c0708 }),      // 星际舰队红制服上衣
    pants: mk(0x1c212c, { roughness: 0.86, emissive: 0x0a0c11 }),   // 深色长裤
    trim: mk(0x0e1016, { roughness: 0.7, emissive: 0x050608 }),     // 领口 / 腰带 / 靴子
    skin: mk(0xd7a27f, { roughness: 0.74, emissive: 0x1d120c }),    // 肤色
    hair: mk(0x2a1c15, { roughness: 0.9, emissive: 0x0a0605 }),     // 头发
    eye: mk(0x14100e, { roughness: 0.4, emissive: 0x050403 }),
    badge: mk(0xd9b24c, { roughness: 0.35, metalness: 0.65, emissive: 0x2e2307 }), // 通讯徽章
  };
  return _mats;
}

function addMesh(parent, geo, mat, x = 0, y = 0, z = 0, sx = 1, sy = 1, sz = 1) {
  const m = new Mesh(geo, mat);
  m.position.set(x, y, z);
  m.scale.set(sx, sy, sz);
  parent.add(m);
  return m;
}

/** 竖直肢体：从关节原点向 -Y 延伸 len 米（两端圆头胶囊） */
function addLimb(parent, radius, len, mat, x = 0, z = 0) {
  const mid = Math.max(0.01, len - radius * 2);
  return addMesh(parent, new CapsuleGeometry(radius, mid, 4, 10), mat, x, -len / 2, z);
}

export class Humanoid {
  constructor({ height = HUMANOID_NOMINAL_HEIGHT } = {}) {
    this.height = HUMANOID_NOMINAL_HEIGHT;
    this._posture = 'stand';
    this._sitBlend = 0;
    this._phase = 0;
    this._time = 0;
    this._build();
    this.setHeight(height);
    this._apply(0);
  }

  _build() {
    const m = mats();
    const root = new Group();
    root.name = 'humanoid';
    this.group = root;

    // ---- 骨盆
    const pelvis = new Group();
    pelvis.position.set(0, HIP_Y, 0);
    root.add(pelvis);
    this.pelvis = pelvis;
    addMesh(pelvis, new BoxGeometry(0.30, 0.15, 0.195), m.pants, 0, -0.015, 0);
    addMesh(pelvis, new BoxGeometry(0.312, 0.045, 0.208), m.trim, 0, 0.045, 0);   // 腰带

    // ---- 躯干（腰部关节）
    const torso = new Group();
    torso.position.set(0, 0.06, 0);
    pelvis.add(torso);
    this.torso = torso;
    addMesh(torso, new CylinderGeometry(0.145, 0.152, 0.20, 14), m.top, 0, 0.10, 0, 1, 1, 0.70);
    // 胸廓（胶囊压扁成椭圆截面）
    addMesh(torso, new CapsuleGeometry(0.175, 0.15, 6, 16), m.top, 0, 0.30, 0, 1.12, 1, 0.66);
    addMesh(torso, new CylinderGeometry(0.065, 0.075, 0.04, 14), m.trim, 0, 0.445, 0, 1, 1, 0.8);  // 黑色领口
    addMesh(torso, new BoxGeometry(0.03, 0.042, 0.012), m.badge, 0.068, 0.365, 0.118);               // 胸章

    // ---- 颈 + 头
    const neck = new Group();
    neck.position.set(0, 0.455, 0);
    torso.add(neck);
    this.neck = neck;
    addMesh(neck, new CylinderGeometry(0.044, 0.05, 0.085, 12), m.skin, 0, 0.03, 0);

    const head = new Group();
    head.position.set(0, 0.07, 0);
    neck.add(head);
    this.head = head;
    // 头骨
    addMesh(head, new SphereGeometry(0.108, 20, 16), m.skin, 0, 0.108, 0.004, 0.92, 1.08, 1.0);
    // 下颌（让脸不是纯球）
    addMesh(head, new SphereGeometry(0.075, 14, 10), m.skin, 0, 0.052, 0.028, 0.9, 0.9, 0.9);
    // 头发（顶部 + 后脑的半罩）
    addMesh(head, new SphereGeometry(0.113, 20, 12, 0, Math.PI * 2, 0, Math.PI * 0.56), m.hair,
      0, 0.108, -0.004, 0.95, 1.06, 1.02);
    addMesh(head, new SphereGeometry(0.1, 16, 10, Math.PI * 0.5, Math.PI, 0, Math.PI * 0.75), m.hair,
      0, 0.1, -0.014, 0.98, 1.0, 0.98).rotation.y = Math.PI;
    // 五官
    addMesh(head, new SphereGeometry(0.0135, 10, 8), m.eye, -0.037, 0.112, 0.094);
    addMesh(head, new SphereGeometry(0.0135, 10, 8), m.eye, 0.037, 0.112, 0.094);
    addMesh(head, new BoxGeometry(0.016, 0.036, 0.022), m.skin, 0, 0.09, 0.101);
    addMesh(head, new BoxGeometry(0.034, 0.007, 0.008), m.eye, 0, 0.048, 0.097);
    addMesh(head, new SphereGeometry(0.02, 10, 8), m.skin, -0.099, 0.1, 0.0, 0.55, 1.0, 0.85);
    addMesh(head, new SphereGeometry(0.02, 10, 8), m.skin, 0.099, 0.1, 0.0, 0.55, 1.0, 0.85);

    // ---- 双臂
    const buildArm = (side) => {                  // side: -1 左 / +1 右
      const arm = new Group();
      arm.position.set(side * 0.205, 0.40, 0);
      torso.add(arm);
      addMesh(arm, new SphereGeometry(0.062, 12, 10), m.top, 0, -0.01, 0, 1, 0.95, 1);   // 肩头
      addLimb(arm, 0.052, UPPER_ARM_LEN, m.top);
      const elbow = new Group();
      elbow.position.set(0, -UPPER_ARM_LEN, 0);
      arm.add(elbow);
      addLimb(elbow, 0.045, 0.25, m.top);
      addMesh(elbow, new SphereGeometry(0.046, 12, 10), m.top, 0, -0.245, 0, 1, 1, 1);   // 袖口圆头
      addMesh(elbow, new SphereGeometry(0.044, 12, 10), m.skin, 0, -0.29, 0.004, 0.78, 1.15, 0.58); // 手
      return { arm, elbow };
    };
    const aL = buildArm(-1), aR = buildArm(1);
    this.armL = aL.arm; this.elbowL = aL.elbow;
    this.armR = aR.arm; this.elbowR = aR.elbow;

    // ---- 双腿
    const buildLeg = (side) => {
      const leg = new Group();
      leg.position.set(side * 0.095, 0, 0);
      pelvis.add(leg);
      addLimb(leg, 0.072, THIGH_LEN, m.pants);
      const knee = new Group();
      knee.position.set(0, -THIGH_LEN, 0);
      leg.add(knee);
      addLimb(knee, 0.057, SHIN_LEN - 0.02, m.pants);
      // 靴子：脚踝以下 0.07 m，鞋尖朝 +Z
      addMesh(knee, new BoxGeometry(0.098, 0.085, 0.25), m.trim, 0, -(SHIN_LEN - 0.04), 0.056);
      addMesh(knee, new SphereGeometry(0.052, 10, 8), m.trim, 0, -(SHIN_LEN - 0.03), 0.172, 0.95, 0.72, 1);
      return { leg, knee };
    };
    const lL = buildLeg(-1), lR = buildLeg(1);
    this.legL = lL.leg; this.kneeL = lL.knee;
    this.legR = lR.leg; this.kneeR = lR.knee;

    return root;
  }

  /** 当前缩放倍率（相对名义身高 1.75 m） */
  get scaleFactor() { return this.height / HUMANOID_NOMINAL_HEIGHT; }

  setHeight(h) {
    const v = Number(h);
    if (!Number.isFinite(v)) return;
    this.height = Math.max(1.0, Math.min(2.4, v));
    this.group.scale.setScalar(this.scaleFactor);
  }

  /** 站姿眼睛位置（人形局部坐标；脚底为原点，+Z 前） */
  eyeStanding(out = new Vector3()) {
    const k = this.scaleFactor;
    return out.set(0, HUMANOID_EYE_STAND_Y * k, HUMANOID_EYE_Z * k);
  }

  /** 坐姿眼睛位置（人形局部坐标） */
  eyeSitting(out = new Vector3()) {
    const k = this.scaleFactor;
    return out.set(0, HUMANOID_EYE_SIT_Y * k, HUMANOID_EYE_Z * k);
  }

  /** 胸口高度（第三人称相机瞄准点用） */
  get chestHeight() { return 1.38 * this.scaleFactor; }

  setPosture(p) { this._posture = p === 'sit' ? 'sit' : 'stand'; }
  get posture() { return this._posture; }
  get sitBlend() { return this._sitBlend; }
  /** 坐↔站过渡是否还在进行 */
  get settling() { return Math.abs(this._sitBlend - (this._posture === 'sit' ? 1 : 0)) > 0.02; }

  /** 立刻定格到某个坐姿混合值（0=站，1=坐），不播过渡 */
  snapSit(blend) {
    this._sitBlend = Math.max(0, Math.min(1, blend));
    this._posture = this._sitBlend > 0.5 ? 'sit' : 'stand';
    this._apply(0);
  }

  /**
   * 每帧更新：姿势过渡 + 走路循环。
   * speed：移动速度（m/s，0 = 原地站立）；坐姿过渡期间不迈步。
   */
  update(dt, { speed = 0 } = {}) {
    const d = Math.max(0, Math.min(0.1, dt || 0));
    this._time += d;
    const target = this._posture === 'sit' ? 1 : 0;
    if (this._sitBlend !== target) {
      const step = d / 0.42;
      this._sitBlend = target > this._sitBlend
        ? Math.min(target, this._sitBlend + step)
        : Math.max(target, this._sitBlend - step);
    }
    const e = this._sitBlend;
    const moving = speed > 0.05 && !this.settling;
    if (moving) {
      // 步频随速度升高（普通走 1.3 m/s ≈ 2.5 rad/s；出舱 9 m/s ≈ 14 rad/s 跑步）
      this._phase += d * Math.min(14, Math.max(2.4, 2.2 + speed * 1.6));
    }
    this._apply(moving ? Math.min(1, speed / 1.3) : 0);
    return e;
  }

  /** 按当前 sitBlend / 步态相位写关节旋转（amp：走路幅度 0..1） */
  _apply(amp) {
    const e = this._sitBlend;
    const es = e * e * (3 - 2 * e);        // 平滑过渡
    const mix = (a, b) => a + (b - a) * es;
    const ph = this._phase;
    const sin = Math.sin(ph), cos = Math.cos(ph);

    // 站/走姿态
    const hipL = -sin * 0.62 * amp;
    const hipR = sin * 0.62 * amp;
    const kneeL = amp * (0.06 + 0.95 * Math.pow(Math.max(0, -cos), 1.3));
    const kneeR = amp * (0.06 + 0.95 * Math.pow(Math.max(0, cos), 1.3));
    const armLx = sin * 0.50 * amp;
    const armRx = -sin * 0.50 * amp;
    const elbowLx = -(0.16 + 0.68 * amp * Math.max(0, -sin));
    const elbowRx = -(0.16 + 0.68 * amp * Math.max(0, sin));
    const torsoX = amp * 0.07 + 0.008 * Math.sin(this._time * 1.6);
    const torsoY = amp * 0.09 * sin;
    const headX = -amp * 0.03;
    const pelvisY = HIP_Y + amp * 0.02 * (0.5 - 0.5 * Math.cos(2 * ph));

    // 坐姿：大腿水平前伸、小腿垂直、上身略前倾、双臂搭在腿上
    this.pelvis.position.y = mix(pelvisY, SIT_PELVIS_Y);
    this.legL.rotation.x = mix(hipL, -HALF_PI);
    this.legR.rotation.x = mix(hipR, -HALF_PI);
    this.legL.rotation.z = mix(0, 0.045);
    this.legR.rotation.z = mix(0, -0.045);
    this.kneeL.rotation.x = mix(kneeL, HALF_PI);
    this.kneeR.rotation.x = mix(kneeR, HALF_PI);

    this.torso.rotation.x = mix(torsoX, 0.05);
    this.torso.rotation.y = mix(torsoY, 0);
    this.head.rotation.x = mix(headX, 0.03);

    this.armL.rotation.x = mix(armLx, -0.42);
    this.armR.rotation.x = mix(armRx, -0.42);
    this.armL.rotation.z = mix(-0.09, -0.10);
    this.armR.rotation.z = mix(0.09, 0.10);
    this.elbowL.rotation.x = mix(elbowLx, -1.15);
    this.elbowR.rotation.x = mix(elbowRx, -1.15);
  }
}