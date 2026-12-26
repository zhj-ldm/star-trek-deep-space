// 鱼雷 / 舰船爆炸特效：移植自 new-chat-6/TorpedoExplosion.js（WebGPU + TSL 节点材质）。
// 与参考实现的差异：
//  1) 不用 group.scale：尺寸 / 速度在节点里乘 uniform（与参考 group.scale 同观感），
//     大爆炸再把粒子数少量加上去，避免“放大后变稀”；
//  2) 位置是相机相对坐标，每帧按相机位移做补偿（和鱼雷/焦痕一致），爆点钉在世界里；
//  3) 池化复用：多团爆炸可以重叠，播放结束自动隐藏并把 age 推到寿命之外。
// 注意：WGSL 的 smoothstep 要求 low < high，参考里 smoothstep(0.5, 0.18, d) 这种降序写法
// 会直接编译失败（渲染管线创建不出来，画面里一点爆炸都没有），这里统一改成 1 - smoothstep(0.18, 0.5, d)。
import { Group, Sprite, Vector3, AdditiveBlending, NormalBlending } from 'three';
import { SpriteNodeMaterial } from 'three/webgpu';
import {
  uniform, range, uv, color, vec3, float, mix, step, smoothstep,
  mx_noise_float, time,
} from 'three/tsl';

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// 每层爆炸粒子材质按 LAYERS 配置共享：原先每个爆炸池的每个单元都新建 8 个
// SpriteNodeMaterial（三个池共 26 单元 × 8 层 = 208 个），而节点 cacheKey 含节点实例 id
// → 每个程序都要单独同步编译（首次爆炸时连环 50~140ms 卡顿）。
// 现在所有池/单元共用 8 个程序，单元的 age/life/size/speed 存在各自状态里，
// 渲染每个 Sprite 前由 onObjectUpdate 写进共享 uniform（object 组按对象独立上传）。
const _burstMatCache = new Map();

/** 参考实现里 scale = 1 的单层粒子（尺寸/速度都是“倍率 1”下的值，运行时再乘 uniform） */
function burstMaterial(cfg) {
  const cached = _burstMatCache.get(cfg);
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
  } = cfg;

  const ageU = uniform(1e3);          // 初值放在寿命之外：预热编译时强制可见也不会闪
  const lifeU = uniform(1);
  const sizeU = uniform(1);
  const speedU = uniform(1);

  const delayR = range(delay[0], delay[1]);
  const lifeR = range(life[0], life[1]).mul(lifeU);
  const speedR = range(speed[0], speed[1]).mul(speedU);
  const sizeR = range(size[0], size[1]).mul(sizeU);

  // 球内随机方向
  const dir = vec3(range(-1, 1), range(-1, 1), range(-1, 1)).normalize();

  const age = ageU.sub(delayR);
  const t = age.div(lifeR).clamp(0, 1);
  const alive = step(0, age).mul(step(age, lifeR));

  // 位置：径向速度 + 重力下坠 + 缓慢上浮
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

  // 透明度：淡入 → 持续 → 淡出
  const env = alive
    .mul(smoothstep(0, 0.12, t))
    .mul(t.oneMinus())
    .mul(opacity);

  // 径向遮罩（可选噪声撕扯边缘）；WGSL 要求 smoothstep(low<high)，所以用 1-上升沿
  const d = uv().sub(0.5).length();
  let mask = float(1).sub(smoothstep(0.18, 0.5, d));
  if (noise > 0) {
    const n = mx_noise_float(vec3(uv().mul(noise), time.mul(1.6).add(seed)))
      .mul(0.5).add(0.5);
    mask = float(1).sub(smoothstep(0.1, 0.5, d.add(n.mul(0.3).sub(0.15))));
  }
  mat.opacityNode = env.mul(mask);

  mat.blending = blending;
  mat.transparent = true;
  mat.depthWrite = false;

  // 渲染每个 Sprite 前，把所属爆炸单元的状态写进共享 uniform
  ageU.onObjectUpdate((frame) => {
    const st = frame?.object?.userData?.__burst;
    if (!st) return;
    ageU.value = st.age;
    lifeU.value = st.life;
    sizeU.value = st.size;
    speedU.value = st.speed;
  });

  const entry = { mat, base: count };
  _burstMatCache.set(cfg, entry);
  return entry;
}

function makeBurst(cfg) {
  const { mat, base } = burstMaterial(cfg);
  const sprite = new Sprite(mat);
  sprite.count = base;
  sprite.frustumCulled = false;
  return { sprite, mat, base };
}

/* ---------------- 单个爆炸单元 ---------------- */

// 参考实现整团爆炸的参数（S = 1）；S 由 uniform 在起爆时给出
const LAYERS = [
  { // 白热核心闪光
    count: 1, life: [0.14, 0.16], speed: [0, 0], size: [1.25, 1.55],
    hot: 0xffffff, cool: 0xcfe4ff, opacity: 0.95, noise: 0,
  },
  { // 内层高温火球
    count: 14, delay: [0, 0.03], life: [0.5, 0.8], speed: [0.6, 1.6], size: [0.8, 1.3],
    hot: 0xfff0c0, cool: 0xff8a2a, noise: 3, seed: 1.7,
  },
  { // 中层翻滚火球
    count: 18, delay: [0.03, 0.08], life: [0.8, 1.15], speed: [1.2, 2.4], size: [1.0, 1.6],
    hot: 0xff8a3a, cool: 0xc33a14, noise: 4, seed: 4.2,
  },
  { // 外层湍流烟焰
    count: 12, delay: [0.08, 0.14], life: [1.0, 1.4], speed: [1.8, 3.2], size: [1.3, 2.0],
    hot: 0xff7a3a, cool: 0x7a2010, noise: 5, seed: 8.9,
  },
  { // 高速径向火花
    count: 160, delay: [0, 0.05], life: [0.45, 0.95], speed: [3, 7], size: [0.06, 0.14],
    gravity: 2.2, hot: 0xffe9b8, cool: 0xff6a1e, noise: 0,
  },
  { // 慢速碎块（余烬）
    count: 22, delay: [0.04, 0.1], life: [1.3, 1.9], speed: [1.2, 2.6], size: [0.16, 0.3],
    gravity: 3.2, hot: 0x6a4a3a, cool: 0x1a0f0c, noise: 0,
  },
  { // 延迟烟团
    count: 12, delay: [0.3, 0.5], life: [2.2, 3.0], speed: [0.4, 1.0], size: [1.4, 2.2],
    rise: 0.5, gravity: 0, hot: 0x3a3532, cool: 0x171514, opacity: 0.5,
    blending: NormalBlending, noise: 4, seed: 12.3,
  },
  { // 余辉电弧
    count: 1, delay: [0.15, 0.18], life: [1.2, 1.5], speed: [0, 0], size: [0.7, 0.9],
    hot: 0xbfe0ff, cool: 0x3a6a9a, opacity: 0.85, noise: 3, seed: 21.0,
  },
];

// 尺寸与速度都按 k 线性放大（与参考实现 group.scale(k) 的观感完全一致，粒子不会变稀），
// 大爆炸再把粒子数小幅加上去，让细节更多、不至于看起来只是"放大的一张图"。
const COUNT_EXP = 1.0;

export class ExplosionPool {
  constructor({ parent, count = 10 } = {}) {
    this.units = [];
    this.parent = parent || null;
    for (let i = 0; i < count; i++) {
      const unit = this._createUnit();
      this.units.push(unit);
      this.parent?.add(unit.group);
    }
  }

  _createUnit() {
    const group = new Group();
    const state = { age: 1e3, life: 1, size: 1, speed: 1 };
    const systems = LAYERS.map((cfg) => makeBurst(cfg));
    for (const s of systems) {
      s.sprite.userData.__burst = state;
      group.add(s.sprite);
    }
    group.visible = false;
    return {
      group, state, systems,
      age: 1e3, totalLife: 0, alive: false,
      // 相机位移补偿用标量保存上一帧偏移，避免每帧给每个存活爆炸 new 一个数组
      prevCamX: 0, prevCamY: 0, prevCamZ: 0, hasPrevCam: false,
      pos: new Vector3(),
      vel: null,      // 继承被命中舰的世界速度 [x,y,z]（m/s）：爆点随舰一起飞，不被甩在原地
    };
  }

  /** 立即结束所有进行中的爆炸（冻结 AI 时避免残留定格画面） */
  clear() {
    for (const u of this.units) {
      u.alive = false;
      u.age = 1e3;
      u.totalLife = 0;
      u.state.age = 1e3;
      u.hasPrevCam = false;
      u.vel = null;
      u.group.visible = false;
    }
  }

  /**
   * 起爆一处爆炸。
   * @param {Vector3} position 相机相对坐标（fx 场景坐标）
   * @param {number} k 倍率（参考实现里 scale 的含义；鱼雷 ~20，舰船按舰长）
   * @param {number[]|null} cam 当前相机相对锚点偏移 [x,y,z]
   * @param {number[]|null} vel 被命中舰的世界速度 [x,y,z]（m/s）；继承后爆炸跟着舰走
   */
  burst(position, k = 20, cam = null, vel = null) {
    const unit = this._pick();
    const sizeK = clamp(k, 2, 96);
    // 与参考实现一致：尺寸、速度同乘 k（形状按比例放大），寿命不缩放
    const speedK = sizeK;
    const countK = clamp(Math.pow(sizeK / 20, COUNT_EXP), 1, 1.8);
    unit.state.size = sizeK;
    unit.state.speed = speedK;
    unit.state.life = 1;
    if (unit.countK !== countK) {
      unit.countK = countK;
      unit.systems.forEach((s) => { s.sprite.count = Math.max(1, Math.round(s.base * countK)); });
    }
    unit.state.age = 0;
    unit.age = 0;
    unit.totalLife = 3.2;
    unit.alive = true;
    unit.pos.copy(position);
    if (cam) { unit.prevCamX = cam[0]; unit.prevCamY = cam[1]; unit.prevCamZ = cam[2]; unit.hasPrevCam = true; }
    else unit.hasPrevCam = false;
    unit.vel = vel
      ? [Number(vel[0]) || 0, Number(vel[1]) || 0, Number(vel[2]) || 0]
      : null;
    unit.group.position.copy(position);
    unit.group.visible = true;
    unit.group.renderOrder = 2;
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

  /**
   * @param {number[]|null} cam 当前相机相对锚点偏移 [x,y,z]
   * @param {number} [physDt] 本帧物理推进时间：速度继承必须按它走（与舰体/鱼雷位移同一时间基准）
   */
  update(dt, cam, physDt = dt) {
    let any = false;
    for (const u of this.units) {
      if (!u.alive) continue;
      any = true;
      const moved = !!(cam && u.hasPrevCam) || !!(u.vel && physDt);
      // 相机位移补偿：爆点在世界里随被命中舰移动，场景坐标要反向平移相机位移
      if (cam && u.hasPrevCam) {
        u.pos.x -= cam[0] - u.prevCamX;
        u.pos.y -= cam[1] - u.prevCamY;
        u.pos.z -= cam[2] - u.prevCamZ;
      }
      // 继承被命中舰的世界速度：舰高速飞行时爆炸跟着舰走，不会打上去就留在原地被甩飞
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
      if (u.age > u.totalLife) {
        u.alive = false;
        u.state.age = 1e3;
        u.group.visible = false;
      }
    }
    return any;
  }

  dispose() {
    // 材质按层共享（可能被其它爆炸池引用），这里只移除对象，不销毁共享材质
    for (const u of this.units) this.parent?.remove(u.group);
    this.units.length = 0;
  }
}

/** 舰船爆炸倍率：让火球基本能包住整艘舰（鱼雷约 20，170 m 的舰约 21，600 m 的舰约 64） */
export function explosionScaleForLength(length_m) {
  return clamp((length_m ?? 300) / 8, 8, 64);
}
