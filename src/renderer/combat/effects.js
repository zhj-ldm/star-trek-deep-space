// 武器特效共用件：辉光贴图 / 火花群 / 护盾 / 相位汇聚球
import {
  Group, Mesh, SphereGeometry, MeshBasicMaterial, AdditiveBlending, DoubleSide,
  Sprite, SpriteMaterial, CanvasTexture, SRGBColorSpace, Vector3, Color,
  RepeatWrapping,
} from 'three';
import { NodeMaterial } from 'three/webgpu';
import {
  Fn, uniform, positionGeometry, positionLocal, normalWorld, positionWorld, cameraPosition,
  vec3, vec4, float, mix, clamp, dot, normalize, length, distance, exp, pow,
  floor, fract, max, smoothstep, abs, fwidth, sqrt, select, sin,
} from 'three/tsl';

/** 径向辉光贴图 */
export function radialTexture(stops, size = 128) {
  const cv = document.createElement('canvas');
  cv.width = cv.height = size;
  const ctx = cv.getContext('2d');
  const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  for (const [p, c] of stops) g.addColorStop(p, c);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  const t = new CanvasTexture(cv);
  t.colorSpace = SRGBColorSpace;
  return t;
}

/** 护盾六边形网格贴图（透明底 + 细线） */
export function hexTexture() {
  const w = 256, h = 128;
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  const ctx = cv.getContext('2d');
  ctx.clearRect(0, 0, w, h);
  ctx.strokeStyle = 'rgba(190, 230, 255, 0.55)';
  ctx.lineWidth = 0.8;
  const R = 7;
  const dx = R * 1.5;
  const dy = R * Math.sqrt(3);
  for (let col = -1; col * dx < w + dx; col++) {
    for (let row = -1; row * dy < h + dy; row++) {
      const cx = col * dx;
      const cy = row * dy + (col % 2 ? dy / 2 : 0);
      ctx.beginPath();
      for (let i = 0; i < 6; i++) {
        const a = Math.PI / 3 * i + Math.PI / 6;
        const x = cx + Math.cos(a) * R;
        const y = cy + Math.sin(a) * R;
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.stroke();
    }
  }
  const t = new CanvasTexture(cv);
  t.colorSpace = SRGBColorSpace;
  t.wrapS = t.wrapT = RepeatWrapping;
  t.repeat.set(5, 3);
  return t;
}

/**
 * 火花群：参考实现用 THREE.Points，WebGPU 没有点精灵，这里换成等量 Sprite。
 * 行为保持一致：出生在同一点、速度随机、每帧阻尼衰减、超过寿命后隐藏。
 */
export class SparkSwarm extends Group {
  constructor({ count, size, texture, color, blending = AdditiveBlending }) {
    super();
    this.material = new SpriteMaterial({
      map: texture, color, blending, transparent: true,
      depthWrite: false, opacity: 0,
    });
    this.size = size;
    this.life = new Float32Array(count).fill(-1);
    this.vel = [];
    this.sprites = [];
    for (let i = 0; i < count; i++) {
      const s = new Sprite(this.material);
      s.visible = false;
      s.scale.setScalar(size);
      this.add(s);
      this.sprites.push(s);
      this.vel.push(new Vector3());
    }
  }

  /** 全部火花从 origin 出生；makeVelocity(i) 返回速度 */
  spawn(origin, makeVelocity, lifeSpread) {
    for (let i = 0; i < this.sprites.length; i++) {
      this.life[i] = Math.random() * lifeSpread;
      this.vel[i].copy(makeVelocity(i));
      this.sprites[i].position.copy(origin);
      this.sprites[i].visible = true;
    }
  }

  hideAll() {
    this.life.fill(-1);
    for (const s of this.sprites) s.visible = false;
  }

  /** 整体平移仍在飞行中的火花：场景坐标是「锚点相对 − 相机偏移」，
   *  相机一动（飞行/拖动视角）或命中点移动时，火花也必须跟着补偿，否则会留在原地。*/
  shiftLive(dx, dy, dz) {
    for (let i = 0; i < this.sprites.length; i++) {
      if (this.life[i] < 0) continue;
      const p = this.sprites[i].position;
      p.x += dx; p.y += dy; p.z += dz;
    }
  }

  update(dt, maxLife, damping) {
    for (let i = 0; i < this.sprites.length; i++) {
      if (this.life[i] < 0) continue;
      this.life[i] += dt;
      const s = this.sprites[i];
      s.position.addScaledVector(this.vel[i], dt);
      this.vel[i].multiplyScalar(damping);
      if (this.life[i] > maxLife) {
        this.life[i] = -1;
        s.visible = false;
      }
    }
  }
}

// ============================================================
//  护盾颗粒层：按 /Users/zhj/Desktop/临时文件/WebGPU护盾/shield.wgsl
//  的逻辑 1:1 移植到 TSL（哈希点阵颗粒 / 局部圆帽 / 尘云 / 鼓包）。
//  亮斑的角半径固定，与护盾尺寸无关 → 打在椭圆空间站上也是标准圆形。
// ============================================================

const shieldHash13 = Fn(([p0]) => {
  const p1 = fract(p0.mul(0.1031));
  const p2 = p1.add(dot(p1, vec3(p1.y, p1.z, p1.x).add(33.33)));
  return fract(p2.x.add(p2.y).mul(p2.z));
});

const shieldHash33 = Fn(([p0]) => {
  const hx = dot(p0, vec3(127.1, 311.7, 74.7));
  const hy = dot(p0, vec3(269.5, 183.3, 246.1));
  const hz = dot(p0, vec3(113.5, 271.9, 124.6));
  return fract(sin(vec3(hx, hy, hz)).mul(43758.5453));
});

/** 三维抖动点阵：每个小立方体里一颗随机颗粒，取最近一颗的距离 */
const shieldGrain = Fn(([q, r]) => {
  const gi = floor(q);
  const gf = fract(q);
  const md = float(9.0).toVar();
  const hb = vec3(0, 0, 0).toVar();
  for (let x = -1; x <= 1; x++) {
    for (let y = -1; y <= 1; y++) {
      for (let z = -1; z <= 1; z++) {
        const o = vec3(x, y, z);
        const h = shieldHash33(gi.add(o));
        const c = o.add(h).sub(gf);
        const dd = dot(c, c);
        const closer = dd.lessThan(md);
        md.assign(select(closer, dd, md));
        hb.assign(select(closer, h, hb));
      }
    }
  }
  const dist = sqrt(md);
  const aa = fwidth(dist).mul(1.2).add(1e-4);
  const soft = exp(dist.mul(dist).div(r.mul(r).mul(0.55)).negate());
  const core = float(1.0).sub(smoothstep(float(0.0), r.mul(0.30).add(aa), dist));
  const dotV = soft.add(core.mul(0.30));
  const dust = exp(dist.mul(dist).div(r.mul(r).mul(6.0)).negate());
  return dotV.mul(hb.x.mul(0.40).add(0.80)).add(dust.mul(0.05));
});

let _shieldBubbleGeo = null;
function shieldBubbleGeometry() {
  if (!_shieldBubbleGeo) _shieldBubbleGeo = new SphereGeometry(1, 96, 64);
  return _shieldBubbleGeo;
}

function makeShieldBubble() {
  const uHit = uniform(new Vector3(0, 1, 0));
  const uTime = uniform(0);
  const uFlash = uniform(0);
  const uPoke = uniform(0);
  const uBase = uniform(0);
  const uColA = uniform(new Color(0.18, 0.46, 1.0));   // 远处：淡蓝
  const uColB = uniform(new Color(0.55, 0.82, 1.0));   // 命中：更白
  const px = float(3.0);

  const mat = new NodeMaterial();
  mat.transparent = true;
  mat.blending = AdditiveBlending;
  mat.depthWrite = false;
  mat.depthTest = true;
  mat.side = DoubleSide;

  // 撞击鼓包：命中点附近沿法线微微鼓起
  mat.positionNode = Fn(() => {
    const d = distance(positionGeometry, uHit);
    return positionGeometry.add(
      normalize(positionGeometry).mul(exp(d.mul(d).mul(-2.2)).mul(uPoke)),
    );
  })();

  mat.colorNode = Fn(() => {
    const n = normalize(normalWorld);
    const v = normalize(cameraPosition.sub(positionWorld));
    const ndv = abs(dot(n, v));
    const fres = pow(float(1.0).sub(ndv), 2.0);

    // 到命中点的球面距离（单位球，比例固定）
    const dn = clamp(distance(positionLocal, uHit), float(0.0), float(2.0));

    // 颗粒尺寸按像素反算：护盾多大、镜头多近，颗粒屏幕大小都不变
    const worldPerPx = max(length(fwidth(positionLocal)), float(1e-5));
    const cellW = worldPerPx.mul(px);
    const g = shieldGrain(positionLocal.div(cellW), float(0.50));

    const fq = floor(uTime.mul(22.0).add(shieldHash13(uHit.mul(7.3)).mul(9.0)));
    const twinkle = float(0.75).add(
      float(0.40).mul(shieldHash13(vec3(fq, float(3.7), float(1.1)))),
    );

    // 受击区：角半径固定且比原示例更小，保证是"一小片圆斑"而不是大半个护盾
    const cap = exp(dn.mul(dn).mul(-8.0));
    const edge = float(1.0).sub(smoothstep(float(0.05), float(0.42), dn));

    // 大尺度尘云，让亮斑浓淡不均
    const clouds = clamp(
      shieldGrain(positionLocal.div(cellW.mul(26.0)), float(0.95)),
      float(0.0), float(1.6),
    );
    const fall = cap.mul(edge).mul(float(0.45).add(clouds.mul(0.95)));

    let a = uFlash.mul(g).mul(fall).mul(1.05).mul(twinkle);
    a = a.add(uFlash.mul(pow(cap, float(2.4))).mul(0.30).mul(twinkle));
    a = a.add(uBase.mul(fres.mul(0.75).add(0.25)).mul(0.5));
    a = a.mul(mix(float(0.45), float(1.0), smoothstep(float(0.0), float(0.30), ndv)));

    const hot = clamp(cap.mul(1.15).sub(0.28), float(0.0), float(1.0));
    return vec4(mix(uColA, uColB, hot).mul(a), float(1.0));
  })();

  return { mat, u: { uHit, uTime, uFlash, uPoke, uBase } };
}

/** 护盾：平时不可见，被击中时只在命中一侧出现原版颗粒圆斑 */
export class ShieldEffect extends Group {
  constructor({ radius = [200, 100, 300], color = '#4d8dff', base = 0.0 } = {}) {
    super();
    this.base = base;
    this.flash = 0;
    this.time = 0;
    this.radius = radius.slice();

    // 旧六边形壳保留对象但不再参与显示（原版没有整圈亮）
    this.shell = new Mesh(
      new SphereGeometry(1, 48, 32),
      new MeshBasicMaterial({
        map: hexTexture(),
        color: new Color(color),
        transparent: true,
        opacity: 0,
        blending: AdditiveBlending,
        depthWrite: false,
        side: DoubleSide,
      }),
    );
    this.shell.scale.set(radius[0], radius[1], radius[2]);
    this.shell.renderOrder = 8;
    this.shell.visible = false;
    this.add(this.shell);

    // 颗粒护盾材质较重：第一次被击中时才创建，舰队里没挨打的船不付这份开销
    this.bubble = null;
    this.bubbleU = null;

    this._t = 99;
    this._strength = 1;
    this._beamHold = 0;        // 光束持续命中的保持时间（秒）
    this._beamStrength = 1;
  }

  /** 把亮斑放到命中的护盾表面：命中点 → 单位球参数方向（之后按椭球半径缩放） */
  _placeHit(worldPoint) {
    if (!this.bubble) {
      const b = makeShieldBubble();
      this.bubbleU = b.u;
      this.bubble = new Mesh(shieldBubbleGeometry(), b.mat);
      // 特效就长在这层护盾椭球上：与 ship.json 的护盾同尺寸，包住飞船
      this.bubble.scale.set(this.radius[0], this.radius[1], this.radius[2]);
      this.bubble.renderOrder = 9;
      this.bubble.visible = false;
      this.add(this.bubble);
    }
    this.updateWorldMatrix(true, false);
    const p = this.worldToLocal(worldPoint.clone());
    const r = this.radius;
    // 除以椭球半径得到单位球方向：亮斑边界就是护盾表面上的圆，整圆正好包住飞船
    const d = new Vector3(
      p.x / Math.max(1e-6, r[0]),
      p.y / Math.max(1e-6, r[1]),
      p.z / Math.max(1e-6, r[2]),
    );
    if (d.lengthSq() < 1e-9) d.set(0, 1, 0);
    else d.normalize();
    this.bubbleU.uHit.value.set(d.x, d.y, d.z);
    this.bubble.visible = true;
  }

  /** 一次性命中（鱼雷 / 脉冲弹）：亮起后自然衰减 */
  impact(worldPoint, strength = 1) {
    this._t = 0;
    this._strength = strength;
    this.flash = Math.max(this.flash, strength);
    this._placeHit(worldPoint);
  }

  /**
   * 光束持续命中：每帧调用一次，亮斑保持连续明亮；
   * 击中停止后 0.15 秒内淡出，不会中途闪烁。
   */
  beamHit(worldPoint, strength = 1) {
    this._beamHold = 0.15;
    this._beamStrength = strength;
    this._placeHit(worldPoint);
  }

  update(dt) {
    this.time += dt;
    this._t += dt;
    this._beamHold = Math.max(0, this._beamHold - dt);
    if (!this.bubble) return;
    const t = this._t;
    let env = 0;
    if (this._beamHold > 0) {
      // 持续命中：稳定亮度 + 轻微闪烁（不会熄）
      const flick = 0.5 + 0.5 * (0.5 + 0.5 * Math.sin(this.time * 43))
        * (0.5 + 0.5 * Math.sin(this.time * 17 + 1.1));
      const fade = Math.min(1, this._beamHold / 0.15);
      env = this._beamStrength * (0.82 + 0.18 * flick) * fade;
    } else if (t < 1.5) {
      const decay = Math.exp(-t * 1.9);
      const flick = 0.5 + 0.5 * (0.5 + 0.5 * Math.sin(t * 61))
        * (0.5 + 0.5 * Math.sin(t * 23 + 1.1));
      env = (this._strength || 1) * decay * (0.55 + 0.5 * flick);
    }
    this.flash = env;
    const u = this.bubbleU;
    u.uTime.value = this.time;
    u.uFlash.value = env;
    u.uPoke.value = 0.05 * Math.max(0, 1 - t);
    u.uBase.value = this.base;
    if (this._beamHold <= 0 && t >= 1.5) this.bubble.visible = false;
  }
}

const smooth01 = (x) => {
  const k = Math.max(0, Math.min(1, x));
  return k * k * (3 - 2 * k);
};

/**
 * 曲速启动：两个引擎点亮起白热光球（位置来自 ship.json 手工标的引擎点）。
 * 不是瞬间满亮：0.2 s 快速渐亮 → 保持 → 0.28 s 淡出，共 0.6 s；
 * 这段时间船体不拉伸（与 CONFIG.warpFx.charge_s 对齐），闪完才开始拉长、飞走。
 */
export class WarpFlash extends Group {
  constructor(nacelles = []) {
    super();
    const tex = radialTexture([
      [0, 'rgba(255,255,255,1)'],
      [0.22, 'rgba(255,255,255,0.96)'],
      [0.45, 'rgba(205,232,255,0.55)'],
      [0.72, 'rgba(110,175,255,0.16)'],
      [1, 'rgba(30,80,255,0)'],
    ]);
    const mk = (color, hdr) => {
      const sprite = new Sprite(new SpriteMaterial({
        map: tex,
        color: hdr ? new Color(1, 1, 1).multiplyScalar(hdr) : new Color(color),
        blending: AdditiveBlending, transparent: true,
        depthWrite: false, depthTest: false, opacity: 0, toneMapped: false,
      }));
      this.add(sprite);
      return sprite;
    };
    this.items = nacelles.map((n) => ({
      core: mk(0xffffff, 2.6),          // 白热核心
      halo: mk(n.color ?? 0x6fb6ff, 0), // 引擎色外晕
      local: new Vector3().fromArray(n.position),
      radius: n.radius_m ?? 6,
    }));
    this.t = 99;
    this.visible = false;
  }

  flash() {
    this.t = 0;
  }

  /** 中止启动：立刻熄灭，避免两团光留在原地 */
  cancel() {
    this.t = 99;
    this.visible = false;
  }

  update(dt, shipRoot) {
    this.t += dt;
    const t = this.t;
    // 0.6 s 内完成：快速渐亮 → 短保持 → 淡出；此时船体还没开始拉伸
    const RISE = 0.2, HOLD = 0.12, FADE = 0.28;
    let env = 0;
    if (t < RISE) env = smooth01(t / RISE);
    else if (t < RISE + HOLD) env = 1;
    else if (t < RISE + HOLD + FADE) env = 1 - smooth01((t - RISE - HOLD) / FADE);
    this.visible = env > 0.002 && this.items.length > 0;
    if (!this.visible) return;
    const grow = 0.6 + 0.4 * smooth01(t / RISE);   // 亮起时略微长大
    for (const it of this.items) {
      it.core.position.copy(it.local).applyMatrix4(shipRoot.matrixWorld);
      it.halo.position.copy(it.core.position);
      it.core.material.opacity = env;
      it.halo.material.opacity = env * 0.5;
      it.core.scale.setScalar(it.radius * 2.4 * grow);
      it.halo.scale.setScalar(it.radius * 4.6 * grow);
    }
  }
}

/** 环上滑动的两颗汇聚球（环面本身不可见，靠这两颗球的轨迹读出环） */
export class PhaserBalls extends Group {
  constructor({ diameter = 10, color = '#ffd66b' } = {}) {
    super();
    const tex = radialTexture([
      [0, 'rgba(255,255,245,1)'],
      [0.35, 'rgba(255,236,165,0.95)'],
      [0.7, 'rgba(255,180,60,0.35)'],
      [1, 'rgba(255,120,0,0)'],
    ]);
    // 球在远处只有几个像素，靠 HDR 亮度把 bloom 带出来，否则读不出"两颗亮球在滑"
    const hdr = new Color(color).multiplyScalar(2.6);
    const mk = () => {
      const s = new Sprite(new SpriteMaterial({
        map: tex, color: hdr, blending: AdditiveBlending,
        transparent: true, depthWrite: false, opacity: 1,
      }));
      s.scale.setScalar(diameter);
      this.add(s);
      return s;
    };
    this.a = mk();
    this.b = mk();
    this.visible = false;
  }
}
