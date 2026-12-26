// 相位炮特效池（全局共享，全部挂在同一个 fx 场景里）：
// 1) PhaserImpactFx  —— 舰体「燃烧爆炸」（火球 + 浓烟 + 火花）。不再用于光束命中，
//    改由被击中舰体在护盾破后每掉 20% 血量生成的燃烧点持续喷发；
//    合并粒子层为 3 层（火/烟/火花），池上限 24 团，配合燃烧点 LOD 控制开销。
// 2) PhaserHitFlashFx —— 光束命中瞬间的「爆闪 / 撞击光团」（白热核心 + 橙红光晕 + 放射光刺），
//    单 Sprite 一层画完，每个闪光只占 1 次 draw call。
// 位置均为 fx 场景的相机相对坐标：每帧按相机位移补偿，并继承被命中舰速度。
import { Group, Sprite, Vector3, Color, AdditiveBlending, NormalBlending } from 'three';
import { SpriteNodeMaterial } from 'three/webgpu';
import {
  uniform, range, uv, color, vec3, float, mix, step, smoothstep, sin, cos,
  mx_noise_float, time, atan, exp, pow, abs,
} from 'three/tsl';

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

/* ================================================================
 * 1) 燃烧爆炸：火球 + 浓烟 + 火花（由舰体燃烧点持续 emit）
 * ================================================================ */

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

// 单团燃烧爆炸：合并为 3 层 —— 火球（内/外合并）、浓烟（两种烟合并）、火花+余烬（合并）
// 原先 7 层 → 3 层，draw call 降到约 43%；配合燃烧点 LOD 与池上限控制总开销。
const LAYERS = [
  { // 火球（内层亮黄 → 外层橙红，噪声撕边）
    count: 16, delay: [0, 0.09], life: [0.34, 0.86], speed: [0.55, 2.5], size: [0.72, 1.5],
    hot: 0xfff0c8, cool: 0xc93c10, opacity: 0.90, noise: 3.5, seed: 1.7, renderOrder: 4,
  },
  { // 浓烟主体（近黑褐 + 翻滚灰烟合并）
    count: 16, delay: [0.03, 0.24], life: [1.6, 3.1], speed: [0.45, 1.8], size: [1.7, 3.3],
    rise: 0.40, hot: 0x2f2824, cool: 0x11100f, opacity: 0.84,
    blending: NormalBlending, noise: 5.5, seed: 6.1, renderOrder: 1,
  },
  { // 高速火花 + 慢速余烬合并
    count: 44, delay: [0, 0.10], life: [0.34, 1.4], speed: [1.6, 7.5], size: [0.055, 0.16],
    gravity: 1.7, hot: 0xfff0c0, cool: 0xff6a1a, opacity: 0.96, renderOrder: 5,
  },
];

const TOTAL_LIFE = 3.45;

export class PhaserImpactFx {
  constructor({ parent, count = 24 } = {}) {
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
      age: 1e3, alive: false,
      prevCamX: 0, prevCamY: 0, prevCamZ: 0, hasPrevCam: false,
      pos: new Vector3(),
      vel: null,
    };
  }

  clear() {
    for (const u of this.units) {
      u.alive = false;
      u.age = 1e3;
      u.state.age = 1e3;
      u.hasPrevCam = false;
      u.vel = null;
      u.group.visible = false;
    }
  }

  /**
   * 起一团燃烧爆炸（舰体燃烧点持续调用）。
   * @param {Vector3} position 相机相对坐标（fx 场景坐标）
   * @param {number} k 倍率（米级尺寸）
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
    if (cam) { unit.prevCamX = cam[0]; unit.prevCamY = cam[1]; unit.prevCamZ = cam[2]; unit.hasPrevCam = true; }
    else unit.hasPrevCam = false;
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
      const moved = !!(cam && u.hasPrevCam) || !!(u.vel && physDt);
      if (cam && u.hasPrevCam) {
        u.pos.x -= cam[0] - u.prevCamX;
        u.pos.y -= cam[1] - u.prevCamY;
        u.pos.z -= cam[2] - u.prevCamZ;
      }
      if (u.vel && physDt) {
        u.pos.x += u.vel[0] * physDt;
        u.pos.y += u.vel[1] * physDt;
        u.pos.z += u.vel[2] * physDt;
      }
      if (moved) u.group.position.copy(u.pos);
      if (cam) { u.prevCamX = cam[0]; u.prevCamY = cam[1]; u.prevCamZ = cam[2]; u.hasPrevCam = true; }
      else u.hasPrevCam = false;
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

/* ================================================================
 * 2) 命中持续撞击光团：命中即亮、持续保持（亮度平滑呼吸，不会闪灭），光束结束后渐隐
 *    颜色统一取发射光束的颜色：白热核心带光束色，外晕/光刺为光束本色
 * ================================================================ */

let _flashMat = null;
const _flashColor = new Color('#ffd66b');
const _flashColorCache = new Map();   // 光束颜色字符串 → 已解析的 Color，避免每帧每束重复解析

function hitFlashMaterial() {
  if (_flashMat) return _flashMat;
  const ageU = uniform(0);
  const sizeU = uniform(1);
  const seedU = uniform(0);
  const powerU = uniform(0);
  const colorU = uniform(new Vector3(1, 1, 1));   // 当前光束颜色（线性 RGB）

  const p = uv().sub(0.5);
  const r = p.length().mul(2.0);          // 0 = 中心，1 = 四边
  const a = atan(p.y, p.x).add(seedU.mul(6.2831853));
  // 三圈不同频率的放射光刺：宽光刺 + 细光刺，短促、不规则
  const spikeA = pow(abs(cos(a.mul(4.0))), 18.0);
  const spikeB = pow(abs(cos(a.mul(7.0).add(1.3))), 30.0);
  const spikeC = pow(abs(cos(a.mul(3.0).add(0.7))), 12.0);
  const rayShape = spikeA.mul(0.70).add(spikeB.mul(0.45)).add(spikeC.mul(0.55));

  const core = exp(r.mul(r).mul(-22.0));
  const warm = exp(r.mul(r).mul(-9.0));
  const halo = exp(r.mul(r).mul(-3.4));
  const rays = exp(r.mul(-3.0))
    .mul(rayShape)
    .mul(smoothstep(0.03, 0.15, r))
    .mul(float(1).sub(smoothstep(0.64, 1.0, r)));

  // 亮度平滑呼吸：两条不同周期的正弦叠加，最低仍保持约 70%，不会灭、也不会一闪一闪
  const breathe = float(0.84)
    .add(sin(ageU.mul(6.8).add(seedU.mul(6.2831853))).mul(0.09))
    .add(sin(ageU.mul(2.9).add(seedU.mul(11.0))).mul(0.05));
  // 命中那一刻快速起亮（约 40ms），不是瞬跳
  const attack = smoothstep(0.0, 0.04, ageU);
  const fade = powerU.mul(attack).mul(breathe);
  const edge = float(1).sub(smoothstep(0.82, 1.0, r));

  const mat = new SpriteNodeMaterial();
  const white = vec3(1.0, 1.0, 1.0);
  const hotCol = mix(colorU, white, float(0.78));   // 白热核心带一点光束色
  // 尺寸轻微呼吸（±3.5%），避免完全死板
  mat.scaleNode = sizeU.mul(3.6)
    .mul(float(1.0).add(sin(ageU.mul(3.7).add(seedU.mul(9.0))).mul(0.035)));
  mat.colorNode = hotCol.mul(core.mul(3.8))
    .add(colorU.mul(warm.mul(1.45)))
    .add(colorU.mul(halo.mul(0.68)))
    .add(colorU.mul(rays.mul(2.25)));
  mat.opacityNode = fade.mul(edge);
  mat.blending = AdditiveBlending;
  mat.transparent = true;
  mat.depthWrite = false;
  mat.depthTest = true;

  ageU.onObjectUpdate((frame) => {
    const st = frame?.object?.userData?.__hitFlash;
    if (!st) return;
    ageU.value = st.age;
    sizeU.value = st.size;
    seedU.value = st.seed;
    powerU.value = st.power;
    colorU.value.set(st.col[0], st.col[1], st.col[2]);
  });

  _flashMat = { mat, ageU, sizeU, seedU, powerU, colorU };
  return _flashMat;
}

export class PhaserHitFlashFx {
  constructor({ parent, count = 48 } = {}) {
    this.parent = parent || null;
    this.units = [];
    this._byKey = new Map();
    this._frame = 0;
    this._fallbackKey = {};
    const { mat } = hitFlashMaterial();
    for (let i = 0; i < count; i++) {
      const sprite = new Sprite(mat);
      sprite.frustumCulled = false;
      sprite.renderOrder = 6;
      sprite.visible = false;
      const state = { age: 0, size: 1, seed: 0, power: 0, col: [1, 1, 1] };
      sprite.userData.__hitFlash = state;
      this.parent?.add(sprite);
      this.units.push({
        key: null, sprite, state,
        active: false, seenFrame: -1,
        age: 0, strength: 0,
        prevCamX: 0, prevCamY: 0, prevCamZ: 0, hasPrevCam: false,
        pos: new Vector3(),
        vel: null,
      });
    }
  }

  clear() {
    for (const u of this.units) {
      u.key = null;
      u.active = false;
      u.seenFrame = -1;
      u.age = 0;
      u.strength = 0;
      u.hasPrevCam = false;
      u.vel = null;
      u.state.power = 0;
      u.state.age = 0;
      u.sprite.visible = false;
    }
    this._byKey.clear();
    this._frame = 0;
  }

  /**
   * 维持一处命中撞击光团（每帧持续命中时都要调用）。
   * 停止调用后会自动平滑渐隐，不会突然消失。
   * @param {*} key 稳定标识（同一道/同一门光束用同一个 key，避免重复叠闪）
   * @param {Vector3} position 当前命中点（fx 场景相机相对坐标）
   * @param {number} k 米级尺寸倍率
   * @param {string|number|null} beamColor 光束颜色（phaser.color），光团完全跟它统一
   * @param {number[]|null} cam 当前相机相对锚点偏移 [x,y,z]（用于渐隐阶段位移补偿）
   * @param {number[]|null} vel 被命中舰速度 [x,y,z]
   */
  hold(key, position, k = 5, beamColor = null, cam = null, vel = null) {
    if (key == null) key = this._fallbackKey;
    const colorKey = beamColor ?? '#ffd66b';
    let cachedCol = _flashColorCache.get(colorKey);
    if (!cachedCol) {
      cachedCol = new Color(colorKey);
      if (_flashColorCache.size > 64) _flashColorCache.clear();
      _flashColorCache.set(colorKey, cachedCol);
    }
    _flashColor.copy(cachedCol);
    let u = this._byKey.get(key);
    if (!u || !u.active) {
      u = this._pick();
      if (u.key != null && this._byKey.get(u.key) === u) this._byKey.delete(u.key);
      u.key = key;
      u.active = true;
      u.age = 0;
      u.strength = 0.45;
      u.state.age = 0;
      u.state.seed = Math.random();
      u.state.power = 0.45;
      u.sprite.visible = true;
      this._byKey.set(key, u);
    } else {
      u.strength = Math.max(u.strength, 0.45);
    }
    u.seenFrame = this._frame + 1;
    u.state.size = clamp(k, 1.5, 16);
    u.state.col[0] = _flashColor.r;
    u.state.col[1] = _flashColor.g;
    u.state.col[2] = _flashColor.b;
    u.pos.copy(position);
    if (cam) { u.prevCamX = cam[0]; u.prevCamY = cam[1]; u.prevCamZ = cam[2]; u.hasPrevCam = true; }
    else u.hasPrevCam = false;
    u.vel = vel
      ? [Number(vel[0]) || 0, Number(vel[1]) || 0, Number(vel[2]) || 0]
      : null;
    u.sprite.position.copy(position);
    return u;
  }

  _pick() {
    for (const u of this.units) if (!u.active) return u;
    let weakest = this.units[0];
    for (const u of this.units) {
      if (u.strength < weakest.strength) weakest = u;
    }
    return weakest;
  }

  update(dt, cam, physDt = dt) {
    this._frame += 1;
    let any = false;
    for (const u of this.units) {
      if (!u.active) continue;
      any = true;
      const held = u.seenFrame === this._frame;
      if (held) {
        // 命中点每帧由发射源直接更新，age 持续增长驱动呼吸亮度
        u.age += dt;
        u.strength = Math.min(1, u.strength + dt * 16);
      } else {
        // 光束结束/不再命中：保留最后位置随相机与舰速移动，平滑渐隐约 0.34 秒
        if (cam && u.hasPrevCam) {
          u.pos.x -= cam[0] - u.prevCamX;
          u.pos.y -= cam[1] - u.prevCamY;
          u.pos.z -= cam[2] - u.prevCamZ;
        }
        if (u.vel && physDt) {
          u.pos.x += u.vel[0] * physDt;
          u.pos.y += u.vel[1] * physDt;
          u.pos.z += u.vel[2] * physDt;
        }
        if (cam) { u.prevCamX = cam[0]; u.prevCamY = cam[1]; u.prevCamZ = cam[2]; u.hasPrevCam = true; }
        else u.hasPrevCam = false;
        u.age += dt;
        u.strength -= dt / 0.34;
        if (u.strength <= 0) {
          u.active = false;
          u.strength = 0;
          u.state.power = 0;
          u.sprite.visible = false;
          if (u.key != null && this._byKey.get(u.key) === u) this._byKey.delete(u.key);
          u.key = null;
          continue;
        }
      }
      u.state.age = u.age;
      u.state.power = Math.max(0, Math.min(1, u.strength));
      u.sprite.position.copy(u.pos);
      u.sprite.visible = true;
    }
    return any;
  }

  dispose() {
    for (const u of this.units) this.parent?.remove(u.sprite);
    this.units.length = 0;
    this._byKey.clear();
  }
}

// ---------------- 全局共享池：玩家 / 单舰 AI / 编队 AI / 战役脚本全部走同一套特效 ----------------
let _sharedImpactFx = null;
let _sharedHitFlashFx = null;

/** 取得全局唯一的「燃烧爆炸」池（挂在同一个 fx 场景里，池上限 24 团） */
export function getPhaserImpactFx(fx) {
  if (!_sharedImpactFx) {
    const parent = fx?.scene ?? fx ?? null;
    _sharedImpactFx = new PhaserImpactFx({ parent, count: 24 });
  }
  return _sharedImpactFx;
}

/** 取得全局唯一的「光束命中爆闪」池 */
export function getPhaserHitFlashFx(fx) {
  if (!_sharedHitFlashFx) {
    const parent = fx?.scene ?? fx ?? null;
    _sharedHitFlashFx = new PhaserHitFlashFx({ parent, count: 48 });
  }
  return _sharedHitFlashFx;
}

/** 每帧统一推进一次（在主循环调用；各开火系统只管 emit，不各自 update） */
export function updatePhaserImpactFx(dt, cam, physDt = dt) {
  _sharedImpactFx?.update(dt, cam, physDt);
}

/** 每帧统一推进一次命中爆闪池 */
export function updatePhaserHitFlashFx(dt, cam, physDt = dt) {
  _sharedHitFlashFx?.update(dt, cam, physDt);
}