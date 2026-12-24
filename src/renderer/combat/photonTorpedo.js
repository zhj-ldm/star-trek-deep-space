// 光子鱼雷：照 phaser-demo/PhotonTorpedo.js 移植到 WebGPU（TSL）。
// 着色器与时序常量原样保留；参考实现里按 size=1 写的绝对尺寸，这里统一乘 size。
import {
  Group, Mesh, PlaneGeometry, SphereGeometry, MeshBasicMaterial, AdditiveBlending,
  Vector3, Quaternion, Color, Sprite, SpriteMaterial,
} from 'three';
import { NodeMaterial } from 'three/webgpu';
import {
  Fn, uniform, uv, Discard,
  vec3, vec4, float, sin, mix, clamp, pow, fract,
  abs, exp, min, max, atan,
} from 'three/tsl';
import { radialTexture } from './effects.js';

const PI2 = 6.2831853;
// 鱼雷出膛速度 = 基础速度的 12%，缓慢加速到 26%；二次曲线保证起步更慢（全程肉眼能跟住）
const TORP_SPEED_START = 0.12;     // 出膛速度 = 配置速度的 12%（6000 → 720 m/s）
const TORP_SPEED_END = 0.26;       // 加速到配置速度的 26%（6000 → 1560 m/s）
const TORP_ACCEL_T_S = 0.8;        // 加速时间（秒）
const TORP_TURN_TAU_S = 0.12;      // 追踪转向的时间常数（越小越灵）
const TORP_MAX_LIFE_S = 40;        // 最长飞行时间（秒）：降速后仍能打到约 60 km 外
// 屏幕最小尺寸：镜头越远，弹体等比放大，保证画面里始终有约 13 px 的星芒（近距离保持原尺寸）
const TORP_MIN_DIST_M = 1500;      // 小于该距离用原尺寸
const TORP_MAX_VIS_SCALE = 90;     // 最大放大倍数（约 135 km 以外不再继续放大）
const _dirDesired = new Vector3();
const _eInvQ = new Quaternion();
const _eLocal = new Vector3();

/**
 * 椭球表面上离 from 欧氏距离最近的那一点（不是"沿中心放射投影"）。
 * 椭球 = 中心 center + 姿态 q + 三个半轴 radii，from 与返回值都在同一坐标系（场景相机相对坐标）。
 *
 * 发射口在椭球外时解拉格朗日乘子 λ：x_i = p_i·r_i²/(r_i²+λ)，且 Σ(x_i/r_i)² = 1；
 * f(λ)=Σ(p_i·r_i)²/(r_i²+λ)²-1 在 λ≥0 上单调递减，根唯一，二分即可。
 * 发射口落在椭球内（两船重叠）时 λ<0 分支数值不稳，退化为沿"心→发射口"放射投影。
 */
export function closestPointOnEllipsoid(from, center, q, radii, out = new Vector3()) {
  const rx = Math.max(1e-6, radii?.[0] ?? 1);
  const ry = Math.max(1e-6, radii?.[1] ?? 1);
  const rz = Math.max(1e-6, radii?.[2] ?? 1);
  _eInvQ.copy(q).invert();
  _eLocal.subVectors(from, center).applyQuaternion(_eInvQ);
  const px = _eLocal.x;
  const py = _eLocal.y;
  const pz = _eLocal.z;
  const pl = Math.hypot(px, py, pz);
  if (pl < 1e-6) {
    // 发射口正好在椭球心：方向无定义，取本地 +Z 轴上的表面点
    return out.set(0, 0, rz).applyQuaternion(q).add(center);
  }
  const f = (l) => (px * px * rx * rx) / ((rx * rx + l) ** 2)
    + (py * py * ry * ry) / ((ry * ry + l) ** 2)
    + (pz * pz * rz * rz) / ((rz * rz + l) ** 2) - 1;
  let lx;
  let ly;
  let lz;
  if (f(0) > 0) {
    // 椭球外：Σ p_i²r_i²/λ² ≤ |p|²·rmax²/λ²，λ=|p|·rmax 时 f≤0，据此定二分上界
    let lo = 0;
    let hi = pl * Math.max(rx, ry, rz) * 1.001 + 1e-6;
    for (let i = 0; i < 48; i++) {
      const mid = (lo + hi) * 0.5;
      if (f(mid) > 0) lo = mid; else hi = mid;
    }
    const l = (lo + hi) * 0.5;
    lx = (px * rx * rx) / (rx * rx + l);
    ly = (py * ry * ry) / (ry * ry + l);
    lz = (pz * rz * rz) / (rz * rz + l);
  } else {
    // 椭球内：沿"心→发射口"方向放射投影到表面
    const t = 1 / Math.hypot(px / rx, py / ry, pz / rz);
    lx = px * t;
    ly = py * t;
    lz = pz * t;
  }
  return out.set(lx, ly, lz).applyQuaternion(q).add(center);
}

const hash1 = Fn(([n]) => fract(sin(n).mul(43758.5453)));

// 星芒材质全池共享一个（原先每枚鱼雷 new 一个 NodeMaterial，节点 id 不同导致每枚
// 首次发射都要单独编译一次着色器 → 战斗里陆续出现 20~50ms 卡顿）。
// 每枚鱼雷的 time/seed/intensity/tint 存在 mesh.userData.__torpRay 里，渲染前写入 uniform。
let _rayMat = null;

/** 放射星芒：中心亮核 + 一圈向外散的光刺，全部程序化、逐帧抖动 */
function rayMaterial() {
  if (_rayMat) return _rayMat;

  const uTime = uniform(0);
  const uSeed = uniform(0);
  const uIntensity = uniform(1);
  const uTint = uniform(new Color(1, 1, 1));

  const material = new NodeMaterial();
  material.colorNode = Fn(() => {
    const p = uv().mul(2).sub(1);
    const r = p.length();
    Discard(r.greaterThan(1));

    const ang = atan(p.y, p.x);

    // 中心白热核 + 红晕
    const core = exp(r.mul(r).mul(-30));
    const glow = exp(r.mul(r).mul(-6)).mul(0.34);

    // 6 片花瓣状光芒：越往外越宽，边缘柔化 —— 企业号 D 那种星形
    const petals = float(0).toVar();
    for (let i = 0; i < 6; i++) {
      const fi = float(i);
      const a0 = hash1(fi.mul(1.31).add(uSeed.mul(1.7))).mul(PI2)
        .add(sin(uTime.mul(1.4).add(fi.mul(2.1))).mul(0.10));
      const d = min(abs(ang.sub(a0)), float(PI2).sub(abs(ang.sub(a0))));

      const len = float(0.62).add(hash1(fi.add(21).add(uSeed.mul(7))).mul(0.36));
      const w0 = float(0.150).add(hash1(fi.add(33).add(uSeed.mul(4))).mul(0.110));
      const wNow = w0.mul(float(0.40).add(r.mul(0.95)));

      const s = exp(pow(d.div(wNow), 2).negate())
        .mul(pow(max(float(0), float(1).sub(r.div(len))), 1.35))
        .mul(float(0.70).add(hash1(fi.add(uSeed.mul(12))).mul(0.55)));
      petals.addAssign(s);
    }

    const a = core.mul(0.62).add(glow).add(petals.mul(1.05));
    // 整体红，只有最中心偏一点橙白
    const white = clamp(core.mul(0.55).add(petals.mul(0.06)), 0, 1);
    const col = mix(vec3(1.0, 0.10, 0.03), vec3(1.0, 0.48, 0.30), white).mul(uTint);
    // 整体亮度提升（更亮、更容易触发 bloom）
    return vec4(col.mul(a).mul(uIntensity).mul(1.75), 1);
  })();
  material.transparent = true;
  material.blending = AdditiveBlending;
  material.depthWrite = false;
  // 弹体要参与深度测试：特效层用只写深度的代理写入舰体/天体深度，否则鱼雷会穿过空间站
  material.depthTest = true;

  uTime.onObjectUpdate((frame) => {
    const st = frame?.object?.userData?.__torpRay;
    if (!st) return;
    uTime.value = st.time;
    uSeed.value = st.seed;
    uIntensity.value = st.intensity;
    uTint.value.copy(st.tint);
  });

  _rayMat = { material, u: { uTime, uSeed, uIntensity, uTint } };
  return _rayMat;
}

export class PhotonTorpedo extends Group {
  /**
   * @param {object} o
   * @param {number} o.speed  飞行速度（世界单位/秒）
   * @param {number} o.size   整体尺寸倍数
   */
  constructor({ speed = 6.5, size = 1, color = '#ff5a3c' } = {}) {
    super();
    this.speed = speed;
    this.size = size;
    this.time = 0;
    this.state = 'idle';
    this.seed = 0;
    this.seedTimer = 0;
    this.seedStep = 0.06;
    this.from = new Vector3();
    this.to = new Vector3();
    this.dir = new Vector3(0, 0, 1);   // 当前飞行方向（受转速限制转向）
    this.targetFn = null;
    this.onHit = null;
    this.onBurst = null;      // 起爆回调：由外层特效池播放大爆炸
    this.v0 = 0;             // 出膛速度
    this.v1 = 0;             // 加速目标速度
    this.startTime = 0;
    this.burstAt = -1;
    this.prevCam = null;     // 上一帧相机世界坐标（用于相机位移补偿）

    // 颜色：默认红色；相对默认色做比值传给星芒着色器（实际颜色由 setColor 应用）
    const tint = new Color(1, 1, 1);
    this.tint = tint;
    this.glowRgb = '';

    // ---- 弹体（挂在 head 上，head 随位置移动）----
    this.head = new Group();
    this.add(this.head);

    // 白热核心
    this.core = new Mesh(
      new SphereGeometry(0.055 * size, 16, 12),
      new MeshBasicMaterial({ color: new Color(4.8, 2.35, 1.6).multiply(tint) }),
    );
    this.head.add(this.core);

    // 外壳（半透明，制造"里面有余量在烧"的体积感）
    this.shell = new Mesh(
      new SphereGeometry(0.115 * size, 18, 14),
      new MeshBasicMaterial({
        color: new Color(3.8, 0.42, 0.18).multiply(tint),
        transparent: true, opacity: 0.68,
        blending: AdditiveBlending, depthWrite: false,
      }),
    );
    this.head.add(this.shell);

    // 放射星芒（billboard，始终面向相机）；材质全池共享，逐枚状态挂在 userData 上
    const ray = rayMaterial();
    this.rayMat = ray.material;
    this.rayState = { time: 0, seed: 0, intensity: 1, tint: new Color(1, 1, 1) };
    this.rays = new Mesh(new PlaneGeometry(2, 2), this.rayMat);
    this.rays.scale.setScalar(0.66 * size);
    this.rays.frustumCulled = false;
    this.rays.userData.__torpRay = this.rayState;
    this.head.add(this.rays);

    // 外层柔和光晕（用配置颜色重新生成渐变，换色才自然）
    this.glow = new Sprite(new SpriteMaterial({
      map: radialTexture([
        [0.0, 'rgba(255,240,225,0.95)'],
        [0.25, 'rgba(255,90,60,0.55)'],
        [0.55, 'rgba(255,90,60,0.20)'],
        [1.0, 'rgba(255,90,60,0)'],
      ]),
      color: new Color(2.8, 2.8, 2.8),
      blending: AdditiveBlending,
      transparent: true, depthWrite: false, depthTest: true,
    }));
    this.glow.scale.setScalar(0.26 * size);
    this.head.add(this.glow);

    this.setColor(color);
    this.visible = false;
  }

  /** 按飞船配置切换鱼雷颜色（池内复用：每次发射前调用，各枚互不影响） */
  setColor(color = '#ff5a3c') {
    const base = new Color('#ff5a3c');
    const c = new Color(color);
    // 相对默认色的最大通道做归一化（保留配置色相，避免绿/紫被算成过曝白）
    const denom = Math.max(base.r, base.g, base.b, 1e-4);
    const gain = 1.3;
    this.tint.set(
      (c.r / denom) * gain,
      (c.g / denom) * gain,
      (c.b / denom) * gain,
    );
    this.core.material.color.setRGB(4.8, 2.35, 1.6).multiply(this.tint);
    this.shell.material.color.setRGB(3.8, 0.42, 0.18).multiply(this.tint);
    this.rayState.tint.copy(this.tint);
    const rgb = [
      Math.round(c.r * 255), Math.round(c.g * 255), Math.round(c.b * 255),
    ].join(',');
    if (rgb !== this.glowRgb) {
      this.glowRgb = rgb;
      const prev = this.glow.material.map;
      this.glow.material.map = radialTexture([
        [0.0, 'rgba(255,240,225,0.95)'],
        [0.25, `rgba(${rgb},0.55)`],
        [0.55, `rgba(${rgb},0.20)`],
        [1.0, `rgba(${rgb},0)`],
      ]);
      this.glow.material.needsUpdate = true;
      if (prev) prev.dispose();
    }
  }

  fire(from, to, speed = this.speed, targetFn = null, onHit = null, inheritVel = null) {
    this.from.copy(from);
    this.to.copy(to);
    this.targetFn = targetFn;
    this.onHit = onHit;
    // 发射平台的世界速度：鱼雷应继承（否则玩家高速飞行时鱼雷留在原地，
    // 在镜头里会以玩家速度“嗖”地倒退/前冲，看起来速度飘忽甚至瞬间命中）
    this.inherit = inheritVel ? [inheritVel[0], inheritVel[1], inheritVel[2]] : null;
    this.dir.subVectors(this.to, this.from);
    if (this.dir.lengthSq() < 1e-8) this.dir.set(0, 0, 1);
    else this.dir.normalize();

    // 出膛为配置速度的 12%，缓慢加速到 26%（前期加速度最小，看得清飞行过程）
    this.v0 = Math.max(10, speed) * TORP_SPEED_START;
    this.v1 = Math.max(10, speed) * TORP_SPEED_END;
    this.startTime = this.time;
    this.state = 'flying';
    this.burstAt = -1;
    this.prevCam = null;
    this.seed = Math.random() * 100;
    this.seedTimer = 0;

    this.head.position.copy(this.from);
    this.head.visible = true;
    this.visible = true;
  }

  update(dt, camera, camWorld = null, physDt = dt) {
    this.time += dt;

    if (this.state === 'flying') {
      // 1) 相机位移补偿：鱼雷在「世界」里惯性飞行，不能跟着相机一起平移
      //    （否则玩家一动，鱼雷就会在画面里"瞬移/跑到很远的地方炸开"）
      if (camWorld && this.prevCam) {
        const dx = camWorld[0] - this.prevCam[0];
        const dy = camWorld[1] - this.prevCam[1];
        const dz = camWorld[2] - this.prevCam[2];
        this.head.position.x -= dx;
        this.head.position.y -= dy;
        this.head.position.z -= dz;
        if (!this.targetFn) {
          this.to.x -= dx; this.to.y -= dy; this.to.z -= dz;
        }
        // 1b) 继承发射平台的世界速度：与相机位移补偿相抵，鱼雷相对本舰只按自身
        //     推进速度飞行（高速飞行/速度同步时观感与静止时一致）。
        //     首帧没有 prevCam 无法补偿相机位移，不能单独加继承速度，否则会瞬移一大段。
        // 注意用 physDt（本帧实际推进的物理/相机时间）而不是渲染帧 raw dt：
        // 玩家与相机按固定物理步长走，raw 的毫秒级抖动在高速下会变成每帧上百米的
        // 继承位移误差，鱼雷在画面里高频前后抖（看起来像一颗抖成好几颗）。
        if (this.inherit) {
          this.head.position.x += this.inherit[0] * physDt;
          this.head.position.y += this.inherit[1] * physDt;
          this.head.position.z += this.inherit[2] * physDt;
        }
      }
      // 2) 追踪：目标在动就每帧把落点修正到护盾表面最近点（由调用方提供）
      if (this.targetFn) {
        const p = this.targetFn(this.head.position);
        if (p) this.to.copy(p);
      }
      // 3) 平滑转向（不允许瞬间折线，也不会绕圈）
      _dirDesired.subVectors(this.to, this.head.position);
      if (_dirDesired.lengthSq() > 1e-6) {
        _dirDesired.normalize();
        this.dir.lerp(_dirDesired, 1 - Math.exp(-dt / TORP_TURN_TAU_S)).normalize();
      }

      // 发射时锁定最近的护盾/舰体表面点，之后沿直线飞过去（不再逐帧改向，不会绕圈）
      const ramp = Math.min(1, (this.time - this.startTime) / TORP_ACCEL_T_S);
      const vNow = this.v0 + (this.v1 - this.v0) * ramp * ramp;

      const step = vNow * dt;
      this.head.position.addScaledVector(this.dir, step);
      const remain = this.to.distanceTo(this.head.position);
      const passed = _dirDesired.subVectors(this.to, this.head.position).dot(this.dir) <= 0;
      const reached = remain <= Math.max(3, step) || passed;
      const timedOut = this.time - this.startTime > TORP_MAX_LIFE_S;

      if (reached || timedOut) {
        this.state = 'burst';
        this.burstAt = this.time;
        // 命中/引爆瞬间立刻隐藏飞行光迹（核心/外壳/星芒/光晕），否则会在背景星空上
        // 留下一枚停滞的「光印」，要等整段爆炸播放完（约 3 s）才消失。
        this.head.visible = false;
        this._explode(reached ? this.to : this.head.position);
      } else {

        const speedPulse = 1.35 + 0.16 * Math.sin(this.time * 55);

        // 每 40~90ms 换一次 seed —— 光刺方向突变，形成"不断闪"
        this.seedTimer += dt;
        if (this.seedTimer > this.seedStep) {
          this.seedTimer = 0;
          this.seedStep = 0.10 + Math.random() * 0.14;
          this.seed = Math.random() * 100;
        }

        this.rayState.time = this.time;
        this.rayState.seed = this.seed;
        this.rayState.intensity = speedPulse;

        const flick = 0.85 + 0.3 * Math.random();
        this.rays.scale.setScalar((0.58 + 0.09 * flick) * this.size);
        this.glow.material.opacity = 0.88 + 0.12 * flick;
        this.glow.scale.setScalar((0.22 + 0.05 * flick) * this.size);

        // billboard：始终正对相机；并按镜头距离放大弹体，保证远处也看得见
        if (camera) {
          this.rays.quaternion.copy(camera.quaternion);
          const camDist = this.head.position.length();   // 相机在原点（相机相对坐标）
          const q = Math.min(TORP_MAX_VIS_SCALE, Math.max(1, camDist / TORP_MIN_DIST_M));
          this.head.scale.setScalar(q);
        }
      }
    }

    if (this.state === 'burst') {
      const t = this.time - this.burstAt;
      // 爆炸观感由外层 ExplosionPool 播放；这里只等一段时间后回收弹体
      if (t > 3.0) {
        this.state = 'idle';
        this.visible = false;
      }
    }

    this.prevCam = camWorld ? [camWorld[0], camWorld[1], camWorld[2]] : null;
  }

  _explode(at = this.to) {
    // 大爆炸交给外层 ExplosionPool（fx 场景，带 bloom）；鱼雷只把爆点与方向交出去
    this.onBurst?.(at, this.dir);
    this.onHit?.(at, this.dir);
  }
}

/** 鱼雷在 t 秒内飞过的距离（与 update 里的加速曲线完全一致） */
export function torpedoDistanceAt(t, speed) {
  const v0 = Math.max(10, speed) * TORP_SPEED_START;
  const v1 = Math.max(10, speed) * TORP_SPEED_END;
  if (t <= 0) return 0;
  if (t <= TORP_ACCEL_T_S) {
    // v(t) = v0 + (v1-v0)(t/T)²  →  积分 = v0·t + (v1-v0)·t³/(3T²)
    return v0 * t + (v1 - v0) * (t * t * t) / (3 * TORP_ACCEL_T_S * TORP_ACCEL_T_S);
  }
  const dT = v0 * TORP_ACCEL_T_S + (v1 - v0) * TORP_ACCEL_T_S / 3;
  return dT + v1 * (t - TORP_ACCEL_T_S);
}

/** 飞完 dist 需要的时间（二分反解；超出寿命按寿命返回） */
export function torpedoFlightTime(dist, speed) {
  if (dist <= 0) return 0;
  if (torpedoDistanceAt(TORP_MAX_LIFE_S, speed) < dist) return TORP_MAX_LIFE_S;
  let lo = 0;
  let hi = TORP_MAX_LIFE_S;
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) * 0.5;
    if (torpedoDistanceAt(mid, speed) < dist) lo = mid;
    else hi = mid;
  }
  return hi;
}

/** 鱼雷池（同时多枚在飞） */
export class TorpedoPool extends Group {
  constructor(count = 10, size = 1, color = '#ff5a3c') {
    super();
    this.onBurst = null;      // 所有弹体共用的起爆特效回调
    this.units = [];
    for (let i = 0; i < count; i++) {
      const u = new PhotonTorpedo({ size, color });
      this.add(u);
      this.units.push(u);
    }
  }

  fire(from, to, speed, targetFn, onHit, color = null, inheritVel = null) {
    const u = this.units.find((x) => x.state === 'idle') ?? this.units[0];
    if (color) u.setColor(color);
    u.onBurst = this.onBurst;
    u.fire(from, to, speed, targetFn, onHit, inheritVel);
    return u;
  }

  update(dt, camera, camWorld = null, physDt = dt) {
    for (const u of this.units) u.update(dt, camera, camWorld, physDt);
  }
}
