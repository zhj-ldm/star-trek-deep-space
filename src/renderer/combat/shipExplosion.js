// 飞船被摧毁：按空间聚类把模型网格拆成若干碎片，短暂停顿后向四周炸开，带舰体尘，飞远淡出。
// 碎片保留原始材质与几何（只克隆网格节点与材质）。位置用 anchor(f64 锚点)+rel(相对锚点小量)
// 双数组保存，积分在 rel 空间做，渲染时两段精确减法换算成相机相对坐标（1e18 m 处不失真）。
import {
  Group, Sprite, SpriteMaterial, AdditiveBlending, NormalBlending, Color,
  Vector3, Quaternion, Matrix4,
} from 'three';
import { SparkSwarm, radialTexture } from './effects.js';

const _tmp = new Vector3();

function fireTexture() {
  return radialTexture([
    [0.0, 'rgba(255,255,235,1)'],
    [0.18, 'rgba(255,220,150,0.95)'],
    [0.45, 'rgba(255,130,45,0.55)'],
    [1.0, 'rgba(255,60,0,0)'],
  ]);
}

function dustTexture() {
  return radialTexture([
    [0.0, 'rgba(188,180,168,0.55)'],
    [0.45, 'rgba(140,132,122,0.30)'],
    [1.0, 'rgba(90,84,78,0)'],
  ]);
}

export class ShipExplosion {
  /**
   * @param {object} o
   * @param {import('three').Scene} o.scene 主场景（相机相对坐标）
   * @param {import('three').Group} o.shipGroup 被摧毁飞船的模型组
   * @param {number[]} o.worldVel 飞船世界速度（碎片作为基础速度继承）
   * @param {{ax:number,ay:number,az:number,x:number,y:number,z:number}} o.camWorld 渲染相机帧 camRender（锚点+相机小偏移）
   * @param {number} o.length_m 船长（用于碎片速度、火光/尘雾尺寸）
   */
  constructor({ scene, shipGroup, worldVel = [0, 0, 0], camWorld, length_m = 300 }) {
    this.scene = scene;
    this.time = 0;
    // 碎片保持 15 秒，再用 3 秒整体淡出（火光/尘雾仍按各自节奏先消失）
    this.holdT = 15;
    this.fadeT = 3;
    this.life = this.holdT + this.fadeT;
    this.burstT = 0.1;            // 先炸开停留一瞬，再向外爆开
    this.burst = false;
    this.dead = false;
    this.roots = [];
    this.frags = [];
    this.vel0 = new Vector3(worldVel[0] ?? 0, worldVel[1] ?? 0, worldVel[2] ?? 0);

    // 舰体所在场景坐标：玩家舰挂在 shipRoot 下，不能直接用 group.position（局部原点）
    shipGroup.updateWorldMatrix(true, true);
    // 锚点=生成时刻的飞船世界坐标(f64)；中心位置存相对锚点小量，积分不量化
    this.anchor = [camWorld.ax, camWorld.ay, camWorld.az];
    const centerScene = new Vector3().setFromMatrixPosition(shipGroup.matrixWorld);
    this.centerRel = [
      centerScene.x + camWorld.x,
      centerScene.y + camWorld.y,
      centerScene.z + camWorld.z,
    ];

    const invGroup = new Matrix4().copy(shipGroup.matrixWorld).invert();
    const shipQuat = new Quaternion();
    const shipScale = new Vector3();
    shipGroup.matrixWorld.decompose(new Vector3(), shipQuat, shipScale);

    // 收集所有可见网格在飞船局部空间中的变换与中心
    const meshes = [];
    shipGroup.traverse((o) => {
      if (!o.isMesh || !o.geometry || !o.visible) return;
      if (o.userData?.noFragment) return;      // 烧焦痕等贴片不参与碎片
      for (let p = o; p && p !== shipGroup; p = p.parent) {
        if (p.name === 'colliderDebug') return;
      }
      const local = new Matrix4().multiplyMatrices(invGroup, o.matrixWorld);
      const geo = o.geometry;
      if (!geo.boundingSphere) geo.computeBoundingSphere();
      const center = (geo.boundingSphere?.center ?? _tmp.set(0, 0, 0)).clone().applyMatrix4(local);
      meshes.push({ mesh: o, local, center });
    });
    if (!meshes.length) { this.dead = true; return; }

    // 最远点采样出碎片种子，再按最近种子把网格分成空间簇
    const nFrag = Math.min(16, meshes.length);
    const seeds = [meshes[Math.floor(Math.random() * meshes.length)].center.clone()];
    while (seeds.length < nFrag) {
      let best = null;
      let bestD = -1;
      for (const m of meshes) {
        let d = Infinity;
        for (const s of seeds) d = Math.min(d, s.distanceToSquared(m.center));
        if (d > bestD) { bestD = d; best = m; }
      }
      if (!best || bestD < 1e-6) break;
      seeds.push(best.center.clone());
    }
    const clusters = seeds.map(() => []);
    for (const m of meshes) {
      let bi = 0;
      let bd = Infinity;
      for (let i = 0; i < seeds.length; i++) {
        const d = seeds[i].distanceToSquared(m.center);
        if (d < bd) { bd = d; bi = i; }
      }
      clusters[bi].push(m);
    }

    this.fireTex = fireTexture();
    this.fireMat = new SpriteMaterial({
      map: this.fireTex,
      color: new Color(2.1, 0.95, 0.42),
      blending: AdditiveBlending,
      transparent: true,
      depthWrite: false,
      opacity: 0.9,
    });
    this.dustTex = dustTexture();
    this.dustHazeMat = new SpriteMaterial({
      map: this.dustTex,
      color: new Color(0.78, 0.73, 0.66),
      blending: NormalBlending,
      transparent: true,
      depthWrite: false,
      opacity: 0.34,
    });
    const fireSize = Math.max(8, length_m * 0.055);
    const dustSize = Math.max(12, length_m * 0.085);

    for (const cluster of clusters) {
      if (!cluster.length) continue;
      const center = new Vector3();
      for (const m of cluster) center.add(m.center);
      center.multiplyScalar(1 / cluster.length);

      const sceneCenter = center.clone().applyMatrix4(shipGroup.matrixWorld);
      // 碎片中心相对锚点的位置（相机相对坐标 + 相机小偏移，全程小量）
      const relCenter = [
        sceneCenter.x + camWorld.x,
        sceneCenter.y + camWorld.y,
        sceneCenter.z + camWorld.z,
      ];

      const root = new Group();
      root.position.copy(sceneCenter);
      root.quaternion.copy(shipQuat);
      root.scale.copy(shipScale);
      const mats = [];
      for (const m of cluster) {
        const clone = m.mesh.clone(false);
        clone.matrixAutoUpdate = false;
        clone.matrix.copy(new Matrix4().makeTranslation(-center.x, -center.y, -center.z).multiply(m.local));
        clone.matrixWorldNeedsUpdate = true;
        // 克隆材质，最后让整块碎片整体淡出，而不是缩小消失
        const src = Array.isArray(clone.material) ? clone.material : [clone.material];
        const cloned = src.map((mat) => {
          const c = mat.clone();
          c.transparent = true;
          c.opacity = mat.opacity ?? 1;
          return c;
        });
        clone.material = Array.isArray(clone.material) ? cloned : cloned[0];
        mats.push({ list: cloned, base: cloned.map((c) => c.opacity) });
        root.add(clone);
      }
      const fire = new Sprite(this.fireMat);
      fire.scale.setScalar(fireSize * (0.55 + Math.random() * 0.7));
      root.add(fire);
      const haze = new Sprite(this.dustHazeMat);
      haze.scale.setScalar(dustSize * (0.7 + Math.random() * 0.8));
      root.add(haze);
      scene.add(root);
      this.roots.push(root);

      // 爆开方向：从飞船中心指向碎片中心；速度按船长缩放，确保能飞到远处
      const out = center.lengthSq() > 1e-6 ? center.clone().normalize() : new Vector3(
        Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5,
      ).normalize();
      out.applyQuaternion(shipQuat);
      const speed = Math.max(50, length_m * (0.25 + Math.random() * 0.35));
      const vel = this.vel0.clone()
        .addScaledVector(out, speed)
        .add(new Vector3(
          (Math.random() - 0.5) * length_m * 0.02,
          (Math.random() - 0.5) * length_m * 0.02,
          (Math.random() - 0.5) * length_m * 0.02,
        ));
      const axis = new Vector3(
        Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5,
      ).normalize();
      // 爆开前先裂开一点点，避免看起来像整船瞬移
      const jitter = out.clone().multiplyScalar(length_m * (0.006 + Math.random() * 0.014));
      root.position.add(jitter);
      relCenter[0] += jitter.x;
      relCenter[1] += jitter.y;
      relCenter[2] += jitter.z;
      this.frags.push({
        root,
        mats,
        rel: relCenter,
        worldQuat: shipQuat.clone(),
        vel,
        axis,
        spin: 0.12 + Math.random() * 0.55,
      });
    }

    // 中心爆闪
    this.flashTex = fireTexture();
    this.flash = new Sprite(new SpriteMaterial({
      map: this.flashTex,
      color: new Color(2.3, 1.15, 0.55),
      blending: AdditiveBlending,
      transparent: true,
      depthWrite: false,
      depthTest: false,
      opacity: 0,
    }));
    this.flashBase = Math.max(20, length_m * 0.45);
    this.flash.scale.setScalar(this.flashBase);
    // 生成时刻锚点与 camRender.ax 相同，直接减相机小偏移即场景坐标
    this.flash.position.set(
      this.centerRel[0] - camWorld.x,
      this.centerRel[1] - camWorld.y,
      this.centerRel[2] - camWorld.z,
    );
    scene.add(this.flash);

    // 中心爆炸火花
    this.sparks = new SparkSwarm({
      count: 120,
      size: Math.max(2, length_m * 0.012),
      texture: this.flashTex,
      color: new Color(2.0, 0.9, 0.4),
    });
    this.sparks.position.copy(this.flash.position);
    scene.add(this.sparks);
    this.sparks.spawn(new Vector3(), () => new Vector3(
      Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5,
    ).normalize().multiplyScalar(Math.max(20, length_m * 0.05) + Math.random() * length_m * 0.14), 0.12);
    this.sparks.material.opacity = 1;

    // 舰体尘：从爆炸中心向外缓慢扩散的灰褐色尘雾
    this.dust = new SparkSwarm({
      count: 150,
      size: Math.max(4, length_m * 0.035),
      texture: this.dustTex,
      color: new Color(0.72, 0.67, 0.60),
      blending: NormalBlending,
    });
    this.dust.position.copy(this.flash.position);
    scene.add(this.dust);
    this.dust.spawn(new Vector3(), () => new Vector3(
      Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5,
    ).normalize().multiplyScalar(Math.max(8, length_m * 0.015) + Math.random() * length_m * 0.05), 0.4);
    this.dust.material.opacity = 0.38;
  }

  /** 返回 false 表示已结束（调用方负责从列表移除）；cam 为 camRender（锚点+相机小偏移） */
  update(dt, cam) {
    if (this.dead) return false;
    this.time += dt;
    this.centerRel[0] += this.vel0.x * dt;
    this.centerRel[1] += this.vel0.y * dt;
    this.centerRel[2] += this.vel0.z * dt;
    if (!this.burst && this.time >= this.burstT) this.burst = true;

    const fade = Math.max(0, Math.min(1, (this.life - this.time) / this.fadeT));
    for (const f of this.frags) {
      if (this.burst) {
        f.rel[0] += f.vel.x * dt;
        f.rel[1] += f.vel.y * dt;
        f.rel[2] += f.vel.z * dt;
        f.worldQuat.multiply(new Quaternion().setFromAxisAngle(f.axis, f.spin * dt));
      }
      // 两段精确减法：先减锚点得小量，再减相机小偏移
      f.root.position.set(
        (this.anchor[0] - cam.ax) + (f.rel[0] - cam.x),
        (this.anchor[1] - cam.ay) + (f.rel[1] - cam.y),
        (this.anchor[2] - cam.az) + (f.rel[2] - cam.z),
      );
      f.root.quaternion.copy(f.worldQuat);
      for (const m of f.mats) {
        for (let i = 0; i < m.list.length; i++) m.list[i].opacity = m.base[i] * fade;
      }
    }

    this.fireMat.opacity = Math.max(0, 1 - this.time / 2.6) * 0.9;
    this.dustHazeMat.opacity = Math.max(0, 1 - this.time / 3.2) * 0.34;

    const t = this.time;
    const ft = t - this.burstT;
    this.flash.position.set(
      (this.anchor[0] - cam.ax) + (this.centerRel[0] - cam.x),
      (this.anchor[1] - cam.ay) + (this.centerRel[1] - cam.y),
      (this.anchor[2] - cam.az) + (this.centerRel[2] - cam.z),
    );
    this.flash.material.opacity = ft < 0
      ? 0.5 * (t / this.burstT)
      : Math.max(0, 1 - ft / 0.9);
    this.flash.scale.setScalar(this.flashBase * (1 + Math.max(0, ft) * 1.8));

    this.sparks.position.copy(this.flash.position);
    this.sparks.material.opacity = Math.max(0, 1 - t / 1.3);
    this.sparks.update(dt, 1.3, 0.93);

    this.dust.position.copy(this.flash.position);
    this.dust.material.opacity = Math.max(0, 1 - t / 4.5) * 0.38;
    this.dust.update(dt, 4.5, 0.985);

    if (t >= this.life) {
      this.dispose();
      return false;
    }
    return true;
  }

  dispose() {
    if (this.dead) return;
    this.dead = true;
    for (const r of this.roots) this.scene.remove(r);
    this.roots.length = 0;
    for (const f of this.frags) {
      for (const m of f.mats) for (const mat of m.list) mat.dispose();
    }
    this.frags.length = 0;
    if (this.flash) this.scene.remove(this.flash);
    if (this.sparks) this.scene.remove(this.sparks);
    if (this.dust) this.scene.remove(this.dust);
    this.fireMat?.dispose();
    this.fireTex?.dispose();
    this.dustHazeMat?.dispose();
    this.dustTex?.dispose();
    this.flash?.material?.dispose();
    this.flashTex?.dispose();
    this.sparks?.material?.dispose();
    this.dust?.material?.dispose();
  }
}
