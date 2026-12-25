// 相位炮命中末端的连续爆炸特效（火球 + 浓烟 + 火花）。
// 只做纯视觉：由 CombatSystem 在光束实际命中时按固定间隔 emit 一团；
// 位置是 fx 场景的相机相对坐标，和 ExplosionPool 一样每帧按相机位移补偿并继承目标舰速度。
import { Group, Sprite, Vector3, AdditiveBlending, NormalBlending } from 'three';
import { SpriteNodeMaterial } from 'three/webgpu';
import {
  uniform, range, uv, color, vec3, float, mix, step, smoothstep, sin, cos,
  mx_noise_float, time,
} from 'three/tsl';

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

const _matCache = new Map();

function impactMaterial(cfg) {
  const cached = _matCache.get(cfg);
  if (cached) return cached;

  const {
    count,
    delay = [0, 0],
    life = [0.5, 1],
    speed = [1, 3],
    size = [0.2, 0.5],
    gravity = 0,
    rise = 0,
    hot,
    cool,
    opacity = 0.9,
    blending = AdditiveBlending,
    noise = 0,
    seed = 0,
    renderOrder = 2,
  } = cfg;

  const ageU = uniform(1e3);
  const lifeU = uniform(1);
  const sizeU = uniform(1);
  const speedU = uniform(1);
  const seedU = uniform(0);

  const delayR = range(delay[0], delay[1]);
  const lifeR = range(life[0], life[1]).mul(lifeU);
  const speedR = range(speed[0], speed[1]).mul(speedU);
  const sizeR = range(size[0], size[1]).mul(sizeU);

  const dir0 = vec3(range(-1, 1), range(-1, 1), range(-1, 1)).normalize();
  // 按每团爆炸的 seed 绕 Y 轴旋转扩散方向，避免所有烟团/火花看起来一模一样
  const rot = seedU.mul(6.2831853);
  const dir = vec3(
    dir0.x.mul(cos(rot)).add(dir0.z.mul(sin(rot))),
    dir0.y,
    dir0.z.mul(cos(rot)).sub(dir0.x.mul(sin(rot))),
  );

  const age = ageU.sub(delayR);
  const t = age.div(lifeR).clamp(0, 1);
  const alive = step(0, age).mul(step(age, lifeR));

  const grav = float(gravity).mul(speedU);
  const riseV = float(rise).mul(speedU);
  const vel = dir.mul(speedR);
  const pos = vec3(
    vel.x.mul(age),
    vel.y.mul(age).sub(grav.mul(age.mul(age))).add(riseV.mul(age)),
    vel.z.mul(age),
  );

  const mat = new SpriteNodeMaterial();
  mat.positionNode = pos;
  mat.scaleNode = sizeR.mul(alive);
  mat.colorNode = mix(color(hot), color(cool), t);

  const env = alive
    .mul(smoothstep(0, 0.10, t))
    .mul(t.oneMinus())
    .mul(opacity);

  const d = uv().sub(0.5).length();
  let mask = float(1).sub(smoothstep(0.20, 0.5, d));
  if (noise > 0) {
    const n = mx_noise_float(vec3(uv().mul(noise), time.mul(1.5).add(seed).add(seedU.mul(9.7))))
      .mul(0.5).add(0.5);
    mask = float(1).sub(smoothstep(0.10, 0.5, d.add(n.mul(0.34).sub(0.17))));
  }
  mat.opacityNode = env.mul(mask);

  mat.blending = blending;
  mat.transparent = true;
  mat.depthWrite = false;
  mat.depthTest = true;

  ageU.onObjectUpdate((frame) => {
    const st = frame?.object?.userData?.__pImpact;
    if (!st) return;
    ageU.value = st.age;
    lifeU.value = st.life;
    sizeU.value = st.size;
    speedU.value = st.speed;
    seedU.value = st.seed;
  });

  const entry = { mat, base: count, renderOrder };
  _matCache.set(cfg, entry);
  return entry;
}

function makeLayer(cfg) {
  const { mat, base, renderOrder } = impactMaterial(cfg);
  const sprite = new Sprite(mat);
  sprite.count = base;
  sprite.frustumCulled = false;
  sprite.renderOrder = renderOrder;
  return { sprite, base };
}

// 单团相位炮命中：白热闪 + 双层火球 + 双层浓烟 + 火花 + 余烬（S = 1）
const LAYERS = [
  { // 白热闪光
    count: 1, life: [0.10, 0.16], speed: [0, 0.3], size: [0.9, 1.4],
    hot: 0xfff6dc, cool: 0xffc46a, opacity: 0.95, renderOrder: 5,
  },
  { // 内层火球
    count: 6, delay: [0, 0.04], life: [0.34, 0.62], speed: [0.6, 1.8], size: [0.7, 1.2],
    hot: 0xfff0c8, cool: 0xff8a2a, opacity: 0.90, noise: 3, seed: 1.3, renderOrder: 4,
  },
  { // 外层火球
    count: 8, delay: [0.03, 0.09], life: [0.5, 0.9], speed: [1.1, 2.6], size: [0.9, 1.5],
    hot: 0xff9a40, cool: 0xa83210, opacity: 0.78, noise: 4, seed: 3.7, renderOrder: 4,
  },
  { // 浓烟主体（近黑褐，不透明感强）
    count: 8, delay: [0.04, 0.11], life: [1.7, 2.7], speed: [0.5, 1.4], size: [1.7, 2.7],
    rise: 0.32, hot: 0x2a2421, cool: 0x0f0d0c, opacity: 0.88,
    blending: NormalBlending, noise: 5, seed: 6.1, renderOrder: 1,
  },
  { // 外层翻滚灰烟（更慢更散）
    count: 12, delay: [0.12, 0.26], life: [2.2, 3.3], speed: [0.9, 2.3], size: [2.2, 3.6],
    rise: 0.50, hot: 0x3d342e, cool: 0x191615, opacity: 0.70,
    blending: NormalBlending, noise: 6, seed: 9.4, renderOrder: 1,
  },
  { // 高速火花
    count: 36, delay: [0, 0.03], life: [0.32, 0.78], speed: [3.2, 8.5], size: [0.05, 0.12],
    gravity: 1.8, hot: 0xfff0c0, cool: 0xff7420, opacity: 1.0, renderOrder: 5,
  },
  { // 余烬 / 碎屑
    count: 10, delay: [0.03, 0.12], life: [1.0, 1.8], speed: [1.0, 2.8], size: [0.10, 0.22],
    gravity: 1.6, hot: 0xffb24a, cool: 0x7a2a10, opacity: 0.85, renderOrder: 4,
  },
];

const TOTAL_LIFE = 3.7;

export class PhaserImpactFx {
  constructor({ parent, count = 30 } = {}) {
    this.parent = parent || null;
    this.units = [];
    for (let i = 0; i < count; i++) {
      const unit = this._createUnit();
      this.units.push(unit);
      this.parent?.add(unit.group);
    }
  }

  _createUnit() {
    const group = new Group();
    const state = { age: 1e3, life: 1, size: 1, speed: 1, seed: Math.random() };
    const layers = LAYERS.map((cfg) => makeLayer(cfg));
    for (const l of layers) {
      l.sprite.userData.__pImpact = state;
      group.add(l.sprite);
    }
    group.visible = false;
    return {
      group, state, layers,
      age: 1e3, alive: false, prevCam: null,
      pos: new Vector3(),
      vel: null,
    };
  }

  clear() {
    for (const u of this.units) {
      u.alive = false;
      u.age = 1e3;
      u.state.age = 1e3;
      u.prevCam = null;
      u.vel = null;
      u.group.visible = false;
    }
  }

  /**
   * 起一团命中爆炸。
   * @param {Vector3} position 相机相对坐标（fx 场景坐标）
   * @param {number} k 倍率（米级尺寸，约等于光束宽度的 0.5~0.7 倍）
   * @param {number[]|null} cam 当前相机相对锚点偏移 [x,y,z]
   * @param {number[]|null} vel 被命中舰速度 [x,y,z]
   */
  burst(position, k = 5, cam = null, vel = null) {
    const unit = this._pick();
    const sizeK = clamp(k, 1.2, 14);
    const speedK = sizeK;
    unit.state.size = sizeK;
    unit.state.speed = speedK;
    unit.state.life = 1;
    unit.state.seed = Math.random();
    unit.state.age = 0;
    unit.age = 0;
    unit.alive = true;
    unit.pos.copy(position);
    unit.prevCam = cam ? [cam[0], cam[1], cam[2]] : null;
    unit.vel = vel
      ? [Number(vel[0]) || 0, Number(vel[1]) || 0, Number(vel[2]) || 0]
      : null;
    unit.group.position.copy(position);
    unit.group.visible = true;
    return unit;
  }

  _pick() {
    let oldest = null;
    for (const u of this.units) {
      if (!u.alive) return u;
      if (!oldest || u.age > oldest.age) oldest = u;
    }
    return oldest;
  }

  update(dt, cam, physDt = dt) {
    let any = false;
    for (const u of this.units) {
      if (!u.alive) continue;
      any = true;
      const moved = !!(cam && u.prevCam) || !!(u.vel && physDt);
      if (cam && u.prevCam) {
        u.pos.x -= cam[0] - u.prevCam[0];
        u.pos.y -= cam[1] - u.prevCam[1];
        u.pos.z -= cam[2] - u.prevCam[2];
      }
      if (u.vel && physDt) {
        u.pos.x += u.vel[0] * physDt;
        u.pos.y += u.vel[1] * physDt;
        u.pos.z += u.vel[2] * physDt;
      }
      if (moved) u.group.position.copy(u.pos);
      u.prevCam = cam ? [cam[0], cam[1], cam[2]] : null;
      u.age += dt;
      u.state.age = u.age;
      if (u.age > TOTAL_LIFE) {
        u.alive = false;
        u.state.age = 1e3;
        u.group.visible = false;
      }
    }
    return any;
  }

  dispose() {
    for (const u of this.units) this.parent?.remove(u.group);
    this.units.length = 0;
  }
}

// ---------------- 全局共享池：玩家 / 单舰 AI / 编队 AI / 战役脚本全部走同一套命中爆炸 ----------------
let _sharedImpactFx = null;

/** 取得全局唯一的相位炮命中爆炸池（挂在同一个 fx 场景里） */
export function getPhaserImpactFx(fx) {
  if (!_sharedImpactFx) {
    const parent = fx?.scene ?? fx ?? null;
    _sharedImpactFx = new PhaserImpactFx({ parent, count: 64 });
  }
  return _sharedImpactFx;
}

/** 每帧统一推进一次（在主循环调用；各开火系统只管 burst，不各自 update） */
export function updatePhaserImpactFx(dt, cam, physDt = dt) {
  _sharedImpactFx?.update(dt, cam, physDt);
}
