// 武器特效共用件：辉光贴图 / 火花群 / 护盾 / 相位汇聚球
import {
  Group, Mesh, SphereGeometry, MeshBasicMaterial, AdditiveBlending, DoubleSide,
  Sprite, SpriteMaterial, CanvasTexture, SRGBColorSpace, Vector3, Color,
  RepeatWrapping,
} from 'three';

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

/** 护盾椭球：平时几乎不可见，被击中时局部闪烁六边形能量膜 */
export class ShieldEffect extends Group {
  constructor({ radius = [200, 100, 300], color = '#4d8dff', base = 0.0 } = {}) {
    super();
    this.base = base;
    this.flash = 0;
    this.time = 0;
    this.radius = radius.slice();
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
    this.add(this.shell);
    this._t = 99;
  }

  /** worldPoint 用的是"场景坐标"（相机相对渲染坐标系）；只让护盾表面局部变亮 */
  impact(worldPoint, strength = 1) {
    this._t = 0;
    this._strength = strength;
    this.flash = Math.max(this.flash, strength);
  }

  update(dt) {
    this.time += dt;
    this._t += dt;
    const t = this._t;
    let env = 0;
    if (t < 1.5) {
      const decay = Math.exp(-t * 1.6);
      const flick = 0.5 + 0.5 * (0.5 + 0.5 * Math.sin(t * 64))
        * (0.5 + 0.5 * Math.sin(t * 21 + 1.3));
      env = (this._strength || 1) * decay * (0.35 + 0.55 * flick);
    }
    this.flash = env;
    const mesh = this.shell.material;
    mesh.opacity = this.base + env * (0.10 + 0.22 * Math.pow(1 - Math.min(1, t / 1.5), 2));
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
