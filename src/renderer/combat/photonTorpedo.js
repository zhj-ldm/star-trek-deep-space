// 光子鱼雷：照 phaser-demo/PhotonTorpedo.js 移植到 WebGPU（TSL）。
// 着色器与时序常量原样保留；参考实现里按 size=1 写的绝对尺寸，这里统一乘 size。
import {
  Group, Mesh, PlaneGeometry, SphereGeometry, MeshBasicMaterial, AdditiveBlending,
  NormalBlending, Vector3, Quaternion, Color, Sprite, SpriteMaterial,
} from 'three';
import { NodeMaterial } from 'three/webgpu';
import {
  Fn, uniform, uv, positionView, normalView, Discard,
  vec3, vec4, float, sin, dot, mix, clamp, pow, fract,
  abs, exp, min, max, atan,
} from 'three/tsl';
import { SparkSwarm, radialTexture } from './effects.js';

const PI2 = 6.2831853;
// 鱼雷出膛速度 = 1/10 基础速度，缓慢加速到 1/5；二次曲线保证起步更慢
const TORP_SPEED_START = 0.1;
const TORP_SPEED_END = 0.2;
const TORP_ACCEL_T_S = 3.0;
const TORP_MAX_LIFE_S = 12;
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

/** 放射星芒：中心亮核 + 一圈向外散的光刺，全部程序化、逐帧抖动 */
function rayMaterial(tint) {
  const uTime = uniform(0);
  const uSeed = uniform(0);
  const uIntensity = uniform(1);
  const uTint = uniform(tint.clone());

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
    return vec4(col.mul(a).mul(uIntensity), 1);
  })();
  material.transparent = true;
  material.blending = AdditiveBlending;
  material.depthWrite = false;
  material.depthTest = false;
  return { material, u: { uTime, uSeed, uIntensity, uTint } };
}

function dustTexture() {
  return radialTexture([
    [0.0, 'rgba(190,184,176,0.55)'],
    [0.45, 'rgba(135,128,120,0.30)'],
    [1.0, 'rgba(85,80,76,0)'],
  ]);
}

/** 鱼雷爆炸烟尘：一次膨胀扩散，随后整体淡出 */
class SmokePuff extends Group {
  constructor({ count = 42, size = 10, texture, color }) {
    super();
    this.material = new SpriteMaterial({
      map: texture, color, transparent: true, depthWrite: false,
      blending: NormalBlending, opacity: 0,
    });
    this.sprites = [];
    this.vel = [];
    this.grow = [];
    this.base = [];
    for (let i = 0; i < count; i++) {
      const s = new Sprite(this.material);
      s.visible = false;
      this.add(s);
      this.sprites.push(s);
      this.vel.push(new Vector3());
      this.grow.push(1);
      this.base.push(size);
    }
    this.size = size;
    this.t = 99;
    this.life = 2.8;
  }

  spawn(origin, spread) {
    this.t = 0;
    for (let i = 0; i < this.sprites.length; i++) {
      const s = this.sprites[i];
      this.base[i] = this.size * (0.55 + Math.random() * 0.9);
      s.scale.setScalar(this.base[i]);
      s.position.copy(origin);
      s.visible = true;
      this.grow[i] = 0.5 + Math.random() * 0.7;
      this.vel[i].set(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5)
        .normalize().multiplyScalar(spread * (0.25 + Math.random() * 0.75));
    }
  }

  hideAll() {
    this.t = 99;
    this.material.opacity = 0;
    for (const s of this.sprites) s.visible = false;
  }

  update(dt) {
    if (this.t > this.life) { this.material.opacity = 0; return; }
    this.t += dt;
    const t = this.t;
    this.material.opacity = t < 0.12
      ? (t / 0.12) * 0.62
      : Math.max(0, 0.62 * (1 - (t - 0.12) / (this.life - 0.12)));
    for (let i = 0; i < this.sprites.length; i++) {
      const s = this.sprites[i];
      s.position.addScaledVector(this.vel[i], dt);
      this.vel[i].multiplyScalar(0.985);
      s.scale.setScalar(this.base[i] * (1 + t * this.grow[i]));
    }
  }
}

/** 爆炸冲击波壳：菲涅尔边缘发光 */
function waveMaterial() {
  const uOpacity = uniform(0);
  const material = new NodeMaterial();
  const f = pow(float(1).sub(abs(dot(normalView.normalize(), positionView.normalize().negate()))), 2.6);
  material.colorNode = vec4(vec3(1.0, 0.42, 0.14).mul(f).mul(uOpacity).mul(1.7), 1);
  material.transparent = true;
  material.blending = AdditiveBlending;
  material.depthWrite = false;
  return { material, u: { uOpacity } };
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
    this.v0 = 0;             // 出膛速度
    this.v1 = 0;             // 加速目标速度
    this.startTime = 0;
    this.burstAt = -1;

    // 颜色：默认红色；相对默认色做比值传给星芒着色器
    const base = new Color('#ff5a3c');
    const tintCol = new Color(color);
    const tint = new Color(
      tintCol.r / Math.max(1e-4, base.r),
      tintCol.g / Math.max(1e-4, base.g),
      tintCol.b / Math.max(1e-4, base.b),
    );
    this.tint = tint;
    const rgb = [
      Math.round(tintCol.r * 255), Math.round(tintCol.g * 255), Math.round(tintCol.b * 255),
    ].join(',');

    // ---- 弹体（挂在 head 上，head 随位置移动）----
    this.head = new Group();
    this.add(this.head);

    // 白热核心
    this.core = new Mesh(
      new SphereGeometry(0.055 * size, 16, 12),
      new MeshBasicMaterial({ color: new Color(3.2, 1.55, 1.05).multiply(tint) }),
    );
    this.head.add(this.core);

    // 外壳（半透明，制造"里面有余量在烧"的体积感）
    this.shell = new Mesh(
      new SphereGeometry(0.115 * size, 18, 14),
      new MeshBasicMaterial({
        color: new Color(2.6, 0.28, 0.12).multiply(tint),
        transparent: true, opacity: 0.55,
        blending: AdditiveBlending, depthWrite: false,
      }),
    );
    this.head.add(this.shell);

    // 放射星芒（billboard，始终面向相机）
    const ray = rayMaterial(tint);
    this.rayMat = ray.material;
    this.rayU = ray.u;
    this.rays = new Mesh(new PlaneGeometry(2, 2), this.rayMat);
    this.rays.scale.setScalar(0.66 * size);
    this.rays.frustumCulled = false;
    this.head.add(this.rays);

    // 外层柔和光晕（用配置颜色重新生成渐变，换色才自然）
    this.glow = new Sprite(new SpriteMaterial({
      map: radialTexture([
        [0.0, 'rgba(255,240,225,0.95)'],
        [0.25, `rgba(${rgb},0.55)`],
        [0.55, `rgba(${rgb},0.20)`],
        [1.0, `rgba(${rgb},0)`],
      ]),
      color: new Color(1.7, 1.7, 1.7),
      blending: AdditiveBlending,
      transparent: true, depthWrite: false, depthTest: false,
    }));
    this.glow.scale.setScalar(0.26 * size);
    this.head.add(this.glow);

    // ---- 爆炸：闪光 ----
    this.burstFlash = new Sprite(new SpriteMaterial({
      map: radialTexture([
        [0.0, 'rgba(255,255,240,1)'],
        [0.22, 'rgba(255,214,158,0.95)'],
        [0.5, 'rgba(255,116,44,0.4)'],
        [1.0, 'rgba(255,30,0,0)'],
      ]),
      color: new Color(1.9, 0.9, 0.48),
      blending: AdditiveBlending, transparent: true,
      depthWrite: false, depthTest: false, opacity: 0,
    }));
    this.burstFlash.visible = false;
    this.add(this.burstFlash);

    // ---- 爆炸：冲击波壳 ----
    const wave = waveMaterial();
    this.waveMat = wave.material;
    this.waveU = wave.u;
    this.wave = new Mesh(new SphereGeometry(1, 36, 18), this.waveMat);
    this.wave.visible = false;
    this.add(this.wave);

    // ---- 爆炸：飞散火星 ----
    this.sparks = new SparkSwarm({
      count: 130,
      size: 0.16 * size,
      texture: radialTexture([
        [0.0, 'rgba(255,240,210,1)'],
        [0.4, 'rgba(255,140,60,0.6)'],
        [1.0, 'rgba(255,60,0,0)'],
      ]),
      color: new Color(1.9, 0.85, 0.38),
    });
    this.add(this.sparks);

    // ---- 爆炸：烟尘（一次膨胀扩散后淡出） ----
    this.smoke = new SmokePuff({
      count: 56,
      size: 0.75 * size,
      texture: dustTexture(),
      color: new Color(0.16, 0.15, 0.14),
    });
    this.add(this.smoke);

    this.visible = false;
  }

  fire(from, to, speed = this.speed, targetFn = null, onHit = null) {
    this.from.copy(from);
    this.to.copy(to);
    this.targetFn = targetFn;
    this.onHit = onHit;
    this.dir.subVectors(this.to, this.from);
    if (this.dir.lengthSq() < 1e-8) this.dir.set(0, 0, 1);
    else this.dir.normalize();

    // 出膛 1/10 基础速度，缓慢加速到 1/5（前期加速度最小）
    this.v0 = Math.max(10, speed) * TORP_SPEED_START;
    this.v1 = Math.max(10, speed) * TORP_SPEED_END;
    this.startTime = this.time;
    this.state = 'flying';
    this.burstAt = -1;
    this.seed = Math.random() * 100;
    this.seedTimer = 0;

    this.burstFlash.visible = false;
    this.wave.visible = false;
    this.sparks.hideAll();
    this.sparks.material.opacity = 0;
    this.smoke.hideAll();

    this.head.position.copy(this.from);
    this.visible = true;
  }

  update(dt, camera) {
    this.time += dt;

    if (this.state === 'flying') {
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
        this._explode(reached ? this.to : this.head.position);
      } else {

        const speedPulse = 0.9 + 0.12 * Math.sin(this.time * 55);

        // 每 40~90ms 换一次 seed —— 光刺方向突变，形成"不断闪"
        this.seedTimer += dt;
        if (this.seedTimer > this.seedStep) {
          this.seedTimer = 0;
          this.seedStep = 0.10 + Math.random() * 0.14;
          this.seed = Math.random() * 100;
        }

        this.rayU.uTime.value = this.time;
        this.rayU.uSeed.value = this.seed;
        this.rayU.uIntensity.value = speedPulse;

        const flick = 0.85 + 0.3 * Math.random();
        this.rays.scale.setScalar((0.58 + 0.09 * flick) * this.size);
        this.glow.material.opacity = 0.75 + 0.25 * flick;
        this.glow.scale.setScalar((0.22 + 0.05 * flick) * this.size);

        // billboard：始终正对相机
        if (camera) this.rays.quaternion.copy(camera.quaternion);
      }
    }

    if (this.state === 'burst') {
      const t = this.time - this.burstAt;

      // 一次大爆炸：亮核 + 大冲击波 + 火星 + 烟尘（烟尘结束后整枚鱼雷才回收）
      const k = Math.min(1, t / 0.09);
      this.burstFlash.visible = t < 0.9;
      if (this.burstFlash.visible) {
        this.burstFlash.material.opacity = (1 - t / 0.9) * 1.0;
        this.burstFlash.scale.setScalar((2.4 + k * 3.2 + t * 2.6) * this.size);
      }

      if (t < 0.62) {
        const ph = t / 0.62;
        this.wave.visible = true;
        this.wave.scale.setScalar((0.4 + ph * 3.2) * this.size);
        this.waveU.uOpacity.value = (1 - ph) * 0.75;
      } else {
        this.wave.visible = false;
      }

      this.sparks.material.opacity = Math.max(0, 1 - t / 0.95);
      this.sparks.update(dt, 0.95, 0.93);
      this.smoke.update(dt);

      if (t > 3.0) {
        this.state = 'idle';
        this.visible = false;
      }
    }
  }

  _explode(at = this.to) {
    this.burstFlash.position.copy(at);
    this.wave.position.copy(at);

    this.sparks.spawn(at, () => new Vector3(
      Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5,
    ).normalize().multiplyScalar((1.8 + Math.random() * 5.5) * this.size), 0.1);
    this.sparks.material.opacity = 1;
    this.smoke.spawn(at, 1.0 * this.size);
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
    this.units = [];
    for (let i = 0; i < count; i++) {
      const u = new PhotonTorpedo({ size, color });
      this.add(u);
      this.units.push(u);
    }
  }

  fire(from, to, speed, targetFn, onHit) {
    const u = this.units.find((x) => x.state === 'idle') ?? this.units[0];
    u.fire(from, to, speed, targetFn, onHit);
    return u;
  }

  update(dt, camera) {
    for (const u of this.units) u.update(dt, camera);
  }
}
