// 脉冲炮光弹：成对平行飞行、不追踪；命中爆一个橙红色爆炸。
// 位置用 anchor(f64 锚点) + rel(相对锚点小量) 双数组保存，积分在 rel 空间做，
// 渲染时两段精确减法换算成相机相对坐标（1e18 m 处 f32/绝对坐标会失真）。
import {
  Group, Mesh, SphereGeometry, MeshBasicMaterial, AdditiveBlending,
  Sprite, SpriteMaterial, Color, Vector3,
} from 'three';
import { SparkSwarm, radialTexture } from './effects.js';

const _zAxis = new Vector3(0, 0, 1);

class Bolt extends Group {
  constructor(size, color) {
    super();
    this.size = size;
    this.state = 'idle';
    this.anchor = [0, 0, 0];   // 生成时刻的渲染锚点（camRender.ax/ay/az，f64）
    this.rel = [0, 0, 0];      // 相对锚点的位置（小量，f64 全精度积分）
    this.vel = new Vector3();
    this.life = 0;
    this.maxLife = 6;

    const tint = new Color(color);
    const coreCol = tint.clone().multiplyScalar(2.6);
    this.core = new Mesh(
      new SphereGeometry(1, 14, 10),
      new MeshBasicMaterial({
        color: coreCol, blending: AdditiveBlending, depthWrite: false,
      }),
    );
    this.core.scale.set(size * 0.32, size * 0.32, size * 1.45);
    this.add(this.core);

    this.glow = new Sprite(new SpriteMaterial({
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
    }));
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
    this.quaternion.setFromUnitVectors(_zAxis, dir.clone().normalize());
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

/** 爆炸池：橙红色闪光 + 火星 */
class Explosion extends Group {
  constructor(size) {
    super();
    this.t = 99;
    this.life = 0.95;
    const tex = radialTexture([
      [0, 'rgba(255,246,220,1)'],
      [0.2, 'rgba(255,190,110,0.95)'],
      [0.5, 'rgba(255,96,30,0.4)'],
      [1, 'rgba(200,30,0,0)'],
    ]);
    this.flash = new Sprite(new SpriteMaterial({
      map: tex, color: new Color(2.0, 0.95, 0.5),
      blending: AdditiveBlending, transparent: true,
      depthWrite: false, depthTest: false, opacity: 0,
    }));
    this.add(this.flash);
    this.sparks = new SparkSwarm({
      count: 40,
      size: size * 0.6,
      texture: tex,
      color: new Color(1.9, 0.8, 0.38),
    });
    this.add(this.sparks);
    this.size = size;
    this.visible = false;
  }

  boom(scenePos) {
    this.t = 0;
    this.visible = true;
    this.flash.position.copy(scenePos);
    this.sparks.spawn(scenePos, () => new Vector3(
      Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5,
    ).normalize().multiplyScalar((0.6 + Math.random() * 2.2) * this.size), 0.08);
    this.sparks.material.opacity = 1;
  }

  update(dt) {
    if (this.t > this.life) { this.visible = false; return; }
    this.t += dt;
    const t = this.t;
    this.flash.material.opacity = Math.max(0, 1 - t / 0.55);
    this.flash.scale.setScalar((0.4 + t * 2.2) * this.size);
    this.sparks.material.opacity = Math.max(0, 1 - t / 0.8);
    this.sparks.update(dt, 0.8, 0.9);
  }
}

export class PulseBolts extends Group {
  constructor({ count = 24, color = '#ffd66b', size_m = 3 } = {}) {
    super();
    this.size_m = size_m;
    this.units = [];
    for (let i = 0; i < count; i++) {
      const u = new Bolt(size_m, color);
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
    for (const e of this.explosions) { e.visible = false; e.t = 99; }
  }
}