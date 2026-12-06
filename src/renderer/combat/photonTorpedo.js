// 光子鱼雷：照 phaser-demo/PhotonTorpedo.js 移植到 WebGPU（TSL）。
// 着色器与时序常量原样保留；参考实现里按 size=1 写的绝对尺寸，这里统一乘 size。
import {
  Group, Mesh, PlaneGeometry, SphereGeometry, MeshBasicMaterial, AdditiveBlending,
  CatmullRomCurve3, Vector3, Color, Sprite, SpriteMaterial,
} from 'three';
import { NodeMaterial } from 'three/webgpu';
import {
  Fn, uniform, uv, positionView, normalView, Discard,
  vec3, vec4, float, sin, dot, mix, clamp, pow, fract,
  abs, exp, min, max, atan,
} from 'three/tsl';
import { SparkSwarm, radialTexture } from './effects.js';

const PI2 = 6.2831853;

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
   * @param {number} o.bend   路径横向偏移比例（0 = 纯直线）
   * @param {number} o.size   整体尺寸倍数
   */
  constructor({ speed = 6.5, bend = 0.06, size = 1, color = '#ff5a3c' } = {}) {
    super();
    this.speed = speed;
    this.bend = bend;
    this.size = size;
    this.time = 0;
    this.state = 'idle';
    this.seed = 0;
    this.seedTimer = 0;
    this.seedStep = 0.06;
    this.from = new Vector3();
    this.to = new Vector3();
    this.targetFn = null;
    this.onHit = null;
    this.curve = null;
    this.flightTime = 1;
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
      count: 80,
      size: 0.09 * size,
      texture: radialTexture([
        [0.0, 'rgba(255,240,210,1)'],
        [0.4, 'rgba(255,140,60,0.6)'],
        [1.0, 'rgba(255,60,0,0)'],
      ]),
      color: new Color(1.9, 0.85, 0.38),
    });
    this.add(this.sparks);

    this.visible = false;
  }

  _buildCurve() {
    const dir = new Vector3().subVectors(this.to, this.from);
    const dist = dir.length();
    const side = new Vector3(0, 1, 0).cross(dir).normalize();
    if (side.lengthSq() < 1e-5) side.set(1, 0, 0);
    const mid = new Vector3().copy(this.from).lerp(this.to, 0.5)
      .addScaledVector(side, dist * this.bend);
    this.curve = new CatmullRomCurve3([
      new Vector3().copy(this.from), mid, new Vector3().copy(this.to),
    ]);
  }

  fire(from, to, speed = this.speed, targetFn = null, onHit = null) {
    this.from.copy(from);
    this.to.copy(to);
    this.targetFn = targetFn;
    this.onHit = onHit;
    this._buildCurve();

    const dist = this.from.distanceTo(this.to);
    // 速度固定：飞行时间只由距离/速度决定，不再按远近夹紧时间
    this.flightTime = Math.max(0.02, dist / Math.max(10, speed));
    this.startTime = this.time;
    this.state = 'flying';
    this.burstAt = -1;
    this.seed = Math.random() * 100;
    this.seedTimer = 0;

    this.burstFlash.visible = false;
    this.wave.visible = false;
    this.sparks.hideAll();
    this.sparks.material.opacity = 0;

    this.head.position.copy(this.from);
    this.visible = true;
  }

  update(dt, camera) {
    this.time += dt;

    if (this.state === 'flying') {
      const tp = this.targetFn?.();
      if (tp && tp.distanceToSquared(this.to) > 1) {
        this.to.copy(tp);
        this._buildCurve();
      }
      const p = (this.time - this.startTime) / this.flightTime;

      if (p >= 1) {
        this.head.position.copy(this.to);
        this.state = 'burst';
        this.burstAt = this.time;
        this._explode();
      } else {
        this.curve.getPointAt(p, this.head.position);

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

      const k = Math.min(1, t / 0.09);
      this.burstFlash.visible = t < 0.72;
      if (this.burstFlash.visible) {
        this.burstFlash.material.opacity = (1 - t / 0.72) * 1.0;
        this.burstFlash.scale.setScalar((0.35 + k * 0.55 + t * 0.45) * this.size);
      }

      if (t < 0.5) {
        const ph = t / 0.5;
        this.wave.visible = true;
        this.wave.scale.setScalar((0.12 + ph * 0.55) * this.size);
        this.waveU.uOpacity.value = (1 - ph) * 0.7;
      } else {
        this.wave.visible = false;
      }

      this.sparks.material.opacity = Math.max(0, 1 - t / 0.68);
      this.sparks.update(dt, 0.68, 0.92);

      if (t > 1.0) {
        this.state = 'idle';
        this.visible = false;
      }
    }
  }

  _explode() {
    this.burstFlash.position.copy(this.to);
    this.wave.position.copy(this.to);

    this.sparks.spawn(this.to, () => new Vector3(
      Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5,
    ).normalize().multiplyScalar((0.7 + Math.random() * 2.6) * this.size), 0.08);
    this.sparks.material.opacity = 1;
    this.onHit?.(this.to);
  }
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
