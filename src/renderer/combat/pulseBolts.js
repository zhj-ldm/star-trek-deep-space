// 脉冲炮光弹：成对平行飞行、不追踪；命中爆一个橙红色爆炸。
// 位置用 anchor(f64 锚点) + rel(相对锚点小量) 双数组保存，积分在 rel 空间做，
// 渲染时两段精确减法换算成相机相对坐标（1e18 m 处 f32/绝对坐标会失真）。
//
// 性能说明：
//  - 所有光弹共用同一份单位球几何 + 共享材质，避免每发都新建 geometry/material；
//  - 爆炸闪光共用贴图；爆炸火星改为「单个 Sprite.count=40」的 TSL 节点材质在 GPU 里
//    展开（原来 8 个爆炸池 × 40 个独立 Sprite = 320 个对象 / 最多 320 次 draw call，
//    现在每团爆炸 1 次 draw call），所有爆炸共享一套着色器，不会在实战首次命中时卡编译。
import {
  Group, Mesh, SphereGeometry, MeshBasicMaterial, AdditiveBlending,
  Sprite, SpriteMaterial, SpriteNodeMaterial, Color, Vector3,
} from 'three';
import {
  uniform, range, uv, vec3, float, mix, step, smoothstep, cos, sin,
} from 'three/tsl';
import { radialTexture } from './effects.js';

const _zAxis = new Vector3(0, 0, 1);
const _dirNorm = new Vector3(0, 0, 1);
const _unitSphere = new SphereGeometry(1, 14, 10);
let _explosionTex = null;

function explosionTexture() {
  if (!_explosionTex) {
    _explosionTex = radialTexture([
      [0, 'rgba(255,246,220,1)'],
      [0.2, 'rgba(255,190,110,0.95)'],
      [0.5, 'rgba(255,96,30,0.4)'],
      [1, 'rgba(200,30,0,0)'],
    ]);
  }
  return _explosionTex;
}

class Bolt extends Group {
  constructor(size, shared) {
    super();
    this.size = size;
    this.state = 'idle';
    this.anchor = [0, 0, 0];   // 生成时刻的渲染锚点（camRender.ax/ay/az，f64）
    this.rel = [0, 0, 0];      // 相对锚点的位置（小量，f64 全精度积分）
    this.vel = new Vector3();
    this.life = 0;
    this.maxLife = 6;

    this.core = new Mesh(_unitSphere, shared.coreMat);
    this.core.scale.set(size * 0.32, size * 0.32, size * 1.45);
    this.add(this.core);

    this.glow = new Sprite(shared.glowMat);
    this.glow.scale.setScalar(size * 2.6);
    this.add(this.glow);
    this.visible = false;
  }

  fire(pos, dir, speed, maxLife = 6, baseVel = null, cam) {
    // pos 是相机相对场景坐标：加回相机小偏移 → 相对锚点（飞船）坐标，全程小量不量化
    this.anchor[0] = cam.ax; this.anchor[1] = cam.ay; this.anchor[2] = cam.az;
    this.rel[0] = pos.x + cam.x;
    this.rel[1] = pos.y + cam.y;
    this.rel[2] = pos.z + cam.z;
    this.vel.copy(dir).normalize().multiplyScalar(speed);
    if (baseVel) this.vel.add(baseVel);       // 继承母舰速度：相对母舰仍是 speed
    this.life = 0;
    this.maxLife = maxLife;
    this.state = 'flying';
    // 视觉朝向按母舰参考系里的飞行方向（实际世界速度含母舰速度）
    _dirNorm.copy(dir).normalize();
    this.quaternion.setFromUnitVectors(_zAxis, _dirNorm);
    this.visible = true;
  }

  advance(dt) {
    if (this.state !== 'flying') return;
    this.life += dt;
    this.rel[0] += this.vel.x * dt;
    this.rel[1] += this.vel.y * dt;
    this.rel[2] += this.vel.z * dt;
    if (this.life >= this.maxLife) this.kill();
  }

  kill() {
    this.state = 'idle';
    this.visible = false;
  }

  syncScene(cam) {
    if (this.state !== 'flying') return;
    // 两段精确减法：先减锚点得小量，再减相机小偏移；绝不先合成绝对世界坐标
    this.position.set(
      (this.anchor[0] - cam.ax) + (this.rel[0] - cam.x),
      (this.anchor[1] - cam.ay) + (this.rel[1] - cam.y),
      (this.anchor[2] - cam.az) + (this.rel[2] - cam.z),
    );
  }
}

/* ---------------- 脉冲爆炸火星：GPU 实例化单 Sprite ---------------- */

let _sparkMat = null;

function sparkMaterial() {
  if (_sparkMat) return _sparkMat;
  const ageU = uniform(1e3);      // 初值放在寿命外：预热编译/未激活时不可见
  const lifeU = uniform(0.8);
  const sizeU = uniform(1);
  const seedU = uniform(0);

  const age = ageU;
  const t = age.div(lifeU).clamp(0, 1);
  const alive = step(0, age).mul(step(age, lifeU));

  const dir0 = vec3(range(-1, 1), range(-1, 1), range(-1, 1)).normalize();
  // 每团爆炸绕 Y 轴旋转扩散方向，避免所有爆炸火星看起来一模一样
  const rot = seedU.mul(6.2831853);
  const dir = vec3(
    dir0.x.mul(cos(rot)).add(dir0.z.mul(sin(rot))),
    dir0.y,
    dir0.z.mul(cos(rot)).sub(dir0.x.mul(sin(rot))),
  );
  // 径向速度按爆炸尺寸放大；旧版逐帧阻尼 0.9（约 0.16s 时间常数），这里用解析减速近似
  const speed = range(0.6, 2.8).mul(sizeU);
  const travel = speed.mul(age).mul(float(0.55).sub(t.mul(0.30)));
  const pos = dir.mul(travel);

  const mat = new SpriteNodeMaterial();
  mat.positionNode = pos;
  mat.scaleNode = range(0.35, 1.25).mul(sizeU).mul(alive);
  mat.colorNode = mix(vec3(1.0, 0.92, 0.62), vec3(1.0, 0.34, 0.08), t).mul(1.9);

  const d = uv().sub(0.5).length();
  const mask = float(1.0).sub(smoothstep(0.18, 0.5, d));
  mat.opacityNode = alive.mul(float(1.0).sub(t)).mul(mask).mul(0.95);
  mat.blending = AdditiveBlending;
  mat.transparent = true;
  mat.depthWrite = false;
  mat.depthTest = true;

  ageU.onObjectUpdate((frame) => {
    const st = frame?.object?.userData?.__pulseSparks;
    if (!st) return;
    ageU.value = st.age;
    lifeU.value = st.life;
    sizeU.value = st.size;
    seedU.value = st.seed;
  });

  _sparkMat = { mat, base: 40 };
  return _sparkMat;
}

/** 爆炸池：橙红色闪光 + 火星（每团爆炸 2 个 Sprite 对象 / 2 次 draw call） */
class Explosion extends Group {
  constructor(size) {
    super();
    this.t = 99;
    this.life = 0.95;
    this.size = size;
    this.flash = new Sprite(new SpriteMaterial({
      map: explosionTexture(), color: new Color(2.0, 0.95, 0.5),
      blending: AdditiveBlending, transparent: true,
      depthWrite: false, depthTest: true, opacity: 0,
    }));
    this.add(this.flash);
    const { mat, base } = sparkMaterial();
    this.sparkState = { age: 1e3, life: 0.8, size: size, seed: Math.random() };
    this.sparks = new Sprite(mat);
    this.sparks.count = base;
    this.sparks.frustumCulled = false;
    this.sparks.userData.__pulseSparks = this.sparkState;
    this.sparks.visible = false;
    this.add(this.sparks);
    this.visible = false;
  }

  boom(scenePos) {
    this.t = 0;
    this.visible = true;
    this.flash.position.copy(scenePos);
    this.sparkState.age = 0;
    this.sparkState.life = 0.8;
    this.sparkState.size = this.size;
    this.sparkState.seed = Math.random();
    this.sparks.position.copy(scenePos);
    this.sparks.visible = true;
  }

  update(dt) {
    if (this.t > this.life) { this.visible = false; return; }
    this.t += dt;
    const t = this.t;
    this.flash.material.opacity = Math.max(0, 1 - t / 0.55);
    this.flash.scale.setScalar((0.4 + t * 2.2) * this.size);
    this.sparkState.age += dt;
    if (this.sparkState.age >= this.sparkState.life) this.sparks.visible = false;
  }
}

export class PulseBolts extends Group {
  constructor({ count = 24, color = '#ffd66b', size_m = 3 } = {}) {
    super();
    this.size_m = size_m;
    // 光弹本体共用材质（同一 PulseBolts 内光弹尺寸/颜色相同）
    const tint = new Color(color);
    const shared = {
      coreMat: new MeshBasicMaterial({
        color: tint.clone().multiplyScalar(2.6), blending: AdditiveBlending, depthWrite: false,
      }),
      glowMat: new SpriteMaterial({
        map: radialTexture([
          [0, 'rgba(255,255,255,1)'],
          [0.25, 'rgba(255,240,190,0.8)'],
          [0.6, 'rgba(255,200,80,0.22)'],
          [1, 'rgba(255,150,20,0)'],
        ]),
        color: tint.clone().multiplyScalar(1.6),
        blending: AdditiveBlending, transparent: true,
        // 光弹同样要参与深度测试，才能被舰体/站点/行星的深度代理挡住
        depthWrite: false, depthTest: true, opacity: 0.9,
      }),
    };
    this.units = [];
    for (let i = 0; i < count; i++) {
      const u = new Bolt(size_m, shared);
      this.add(u);
      this.units.push(u);
    }
    this.explosions = [];
    for (let i = 0; i < 8; i++) {
      const e = new Explosion(size_m * 2.2);
      this.add(e);
      this.explosions.push(e);
    }
    this._expIdx = 0;
  }

  fire(pos, dir, speed, maxLife, baseVel, cam) {
    const u = this.units.find((b) => b.state === 'idle') ?? this.units[0];
    u.fire(pos, dir, speed, maxLife, baseVel, cam);
    return u;
  }

  explode(scenePos) {
    const e = this.explosions[this._expIdx++ % this.explosions.length];
    e.boom(scenePos);
  }

  update(dt, cam) {
    for (const u of this.units) {
      u.advance(dt);
      u.syncScene(cam);
    }
    for (const e of this.explosions) e.update(dt);
  }

  get flying() {
    return this.units.filter((b) => b.state === 'flying');
  }

  clear() {
    for (const u of this.units) u.kill();
    for (const e of this.explosions) {
      e.visible = false; e.t = 99;
      e.sparks.visible = false;
      e.sparkState.age = 1e3;
    }
  }
}
