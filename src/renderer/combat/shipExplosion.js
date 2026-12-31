// 飞船被摧毁：按空间聚类把模型网格拆成若干碎片，短暂停顿后向四周炸开，飞远淡出。
// 火光/烟尘不在这里画——由 ExplosionPool（与 TorpedoExplosion 同一套 8 层特效）负责。
// 碎片保留原始材质与几何（只克隆网格节点与材质）。位置用 anchor(f64 锚点)+rel(相对锚点小量)
// 双数组保存，积分在 rel 空间做，渲染时两段精确减法换算成相机相对坐标（1e18 m 处不失真）。
import { Group, Mesh, Vector3, Quaternion, Matrix4 } from 'three';
import { getOrQueueLodProxy, LOD_PROXY_MIN_TRIS, triCountOf } from './debrisLod.js';

const _tmp = new Vector3();
const _spinQ = new Quaternion();
const _matTmp = new Matrix4();

// 透明淡出材质缓存：同一源材质全生命周期只克隆一份（transparent=true 会改变渲染管线缓存键，
// 以前每次击毁都新克隆再 dispose，导致每次爆炸都重新同步编译着色器管线 → 卡死约 1 秒）。
// 多场爆炸同时使用同一材质时，取最小 fade 作为共享透明度，结束后保留材质不再 dispose。
const _fadeMatCache = new WeakMap();   // srcMat -> { mat, base, users: Map<explosion, fade> }
function _fadeEntryOf(src) {
  let e = _fadeMatCache.get(src);
  if (!e) {
    const mat = src.clone();
    mat.transparent = true;
    mat.opacity = src.opacity ?? 1;
    mat.needsUpdate = true;
    e = { mat, base: mat.opacity, users: new Map() };
    _fadeMatCache.set(src, e);
  }
  return e;
}

/**
 * 预取所有舰船爆炸淡出材质并生成一个临时预热组：
 * 供渲染器在加载阶段 compileAsync 一次，避免首次击毁敌舰时才编译透明管线卡顿。
 * @param {Iterable<import('three').Object3D>} groups 场景中所有舰船根组
 * @returns {import('three').Group}
 */
export function buildExplosionWarmupGroup(groups) {
  const root = new Group();
  const seen = new Map();   // srcMat -> { entry, geo }
  for (const g of groups) {
    if (!g) continue;
    g.traverse((o) => {
      if (!o.isMesh || !o.material || !o.geometry) return;
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of mats) {
        if (!m || seen.has(m)) continue;
        const entry = _fadeEntryOf(m);
        seen.set(m, { entry, geo: o.geometry });
      }
    });
  }
  for (const { entry, geo } of seen.values()) {
    const mesh = new Mesh(geo, entry.mat);
    mesh.matrixAutoUpdate = false;   // 不参与渲染，仅用于编译管线
    root.add(mesh);
  }
  return root;
}

export class ShipExplosion {
  /**
   * @param {object} o
   * @param {import('three').Scene} o.scene 主场景（相机相对坐标）
   * @param {import('three').Group} o.shipGroup 被摧毁飞船的模型组
   * @param {number[]} o.worldVel 飞船世界速度（碎片作为基础速度继承）
   * @param {{ax:number,ay:number,az:number,x:number,y:number,z:number}} o.camWorld 渲染相机帧 camRender（锚点+相机小偏移）
   * @param {number} o.length_m 船长（用于碎片速度与散开距离）
   */
  constructor({ scene, shipGroup, worldVel = [0, 0, 0], camWorld, length_m = 300 }) {
    this.scene = scene;
    this.time = 0;
    // 碎片保持 120 秒（2 分钟），再用 3 秒整体淡出（火光/尘雾仍按各自节奏先消失）
    this.holdT = 120;
    this.fadeT = 3;
    this.life = this.holdT + this.fadeT;
    this.burstT = 0.1;            // 先炸开停留一瞬，再向外爆开
    this.burst = false;
    this.dead = false;
    this.roots = [];
    this.frags = [];
    this.meshRecs = [];       // 每个碎片网格：原材质（保持期间用，不透明快路径）+ 淡出材质（最后 3 秒才切换）
    this.fadeOn = false;
    this.fadeEntries = [];    // 本次爆炸用到的共享淡出材质条目（不 dispose，跨爆炸复用）
    this.length_m = length_m;
    this.lodDist = Math.max(350, length_m * 2.2);   // 超过该距离用碎片低模代理，近处保持全模型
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

    // 爆开前的火光/烟尘由 ExplosionPool（TorpedoExplosion 同一套 8 层特效）负责，
    // 这里只负责把模型拆成碎片，避免出现两套爆炸叠在一起。
    //
    // 材质优化：原先每个簇里的每个网格都 mat.clone() 一份（16 簇 × 十几份材质 = 数百份
    // 透明材质/RenderObject，舰毁瞬间明显卡一下）。同一源材质跨所有簇只克隆一份、
    // 共用同一份透明材质，统一淡出，材质数降到该舰本身的唯一材质数。
    const matClones = new Map();
    const cloneFadeMat = (mat) => {
      let c = matClones.get(mat);
      if (!c) {
        const e = _fadeEntryOf(mat);
        e.users.set(this, 1);
        this.fadeEntries.push(e);
        matClones.set(mat, e.mat);
        c = e.mat;
      }
      return c;
    };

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
      _matTmp.makeTranslation(-center.x, -center.y, -center.z);
      const recs = [];
      for (const m of cluster) {
        const clone = m.mesh.clone(false);
        clone.matrixAutoUpdate = false;
        clone.matrix.copy(_matTmp).multiply(m.local);
        clone.matrixWorldNeedsUpdate = true;
        // 淡出材质先准备好但不挂上：前 120 秒残骸保持原材质（不透明快路径，不走透明排序/混合），
        // 只有最后 3 秒淡出时才切换成共享的透明克隆材质，画面与一直用透明材质完全一致。
        const srcGeo = clone.geometry;
        let localR = 0;
        let tri = 0;
        if (srcGeo) {
          if (!srcGeo.boundingSphere) srcGeo.computeBoundingSphere();
          localR = srcGeo.boundingSphere?.radius ?? 0;
          tri = triCountOf(srcGeo);
        }
        const isArr = Array.isArray(clone.material);
        if (isArr) {
          const fadeArr = clone.material.map(cloneFadeMat);
          this.meshRecs.push({ mesh: clone, orig: clone.material, fade: fadeArr, fullGeo: srcGeo, localR, proxyGeo: undefined, proxyQueued: false, tryProxy: false });
        } else {
          const fade = cloneFadeMat(clone.material);
          const rec = { mesh: clone, orig: clone.material, fade, fullGeo: srcGeo, localR, proxyGeo: undefined, proxyQueued: false, tryProxy: tri >= LOD_PROXY_MIN_TRIS };
          this.meshRecs.push(rec);
        }
        recs.push(this.meshRecs[this.meshRecs.length - 1]);
        root.add(clone);
      }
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
        recs,
        rel: relCenter,
        worldQuat: shipQuat.clone(),
        vel,
        axis,
        spin: 0.12 + Math.random() * 0.55,
      });
    }
  }

  /** 返回 false 表示已结束（调用方负责从列表移除）；cam 为 camRender（锚点+相机小偏移）；proj5 为相机投影 [5] 的一半（像素尺寸换算） */
  update(dt, cam, proj5 = 0) {
    if (this.dead) return false;
    this.time += dt;
    this.centerRel[0] += this.vel0.x * dt;
    this.centerRel[1] += this.vel0.y * dt;
    this.centerRel[2] += this.vel0.z * dt;
    if (!this.burst && this.time >= this.burstT) this.burst = true;

    const t = this.time;
    const fade = Math.max(0, Math.min(1, (this.life - t) / this.fadeT));
    const allowLod = t >= 0.35;   // 刚炸开的一瞬间仍用全模型，随后再按距离切低模代理
    for (const f of this.frags) {
      if (this.burst) {
        f.rel[0] += f.vel.x * dt;
        f.rel[1] += f.vel.y * dt;
        f.rel[2] += f.vel.z * dt;
        _spinQ.setFromAxisAngle(f.axis, f.spin * dt);
        f.worldQuat.multiply(_spinQ);
      }
      // 两段精确减法：先减锚点得小量，再减相机小偏移
      const px = (this.anchor[0] - cam.ax) + (f.rel[0] - cam.x);
      const py = (this.anchor[1] - cam.ay) + (f.rel[1] - cam.y);
      const pz = (this.anchor[2] - cam.az) + (f.rel[2] - cam.z);
      f.root.position.set(px, py, pz);
      f.root.quaternion.copy(f.worldQuat);
      // 远景碎片低模代理：距离超过阈值且代理已生成时切换，飞近/玩家靠近会切回全模型
      const dist = Math.sqrt(px * px + py * py + pz * pz);
      const useProxy = dist > this.lodDist;
      for (const rec of f.recs) {
        // 亚像素级小碎片不画（与舰队实例化同一像素阈值；屏幕上不足 1px 的螺栓/面板碎片纯属浪费顶点）
        if (proj5 > 0 && rec.localR > 0) {
          const pxRel = (rec.localR * proj5) / Math.max(dist, 1e-3);
          if (pxRel < 0.0007) { if (rec.mesh.visible) rec.mesh.visible = false; continue; }
          if (!rec.mesh.visible) rec.mesh.visible = true;
        }
        if (!rec.tryProxy) continue;
        if (rec.proxyGeo === undefined) {
          if (!allowLod && !rec.proxyQueued) continue;
          rec.proxyQueued = true;
          const proxy = getOrQueueLodProxy(rec.fullGeo);
          if (proxy === undefined) continue;   // 还在队列里，下帧再看
          rec.proxyGeo = proxy;
        }
        if (rec.proxyGeo) {
          const want = useProxy ? rec.proxyGeo : rec.fullGeo;
          if (rec.mesh.geometry !== want) rec.mesh.geometry = want;
        }
      }
    }
    // 保持期（前 120 秒）不改材质；只在最后 3 秒淡出时才切透明材质并写共享透明度
    if (!this.fadeOn && t >= this.life - this.fadeT) {
      this.fadeOn = true;
      for (const rec of this.meshRecs) rec.mesh.material = rec.fade;
    }
    if (this.fadeOn) {
      for (const e of this.fadeEntries) {
        e.users.set(this, fade);
        let mn = 1;
        for (const v of e.users.values()) if (v < mn) mn = v;
        e.mat.opacity = e.base * mn;
      }
    }

    if (t >= this.life) {
      this.dispose();
      return false;
    }
    return true;
  }

  dispose() {
    if (this.dead) return;
    this.dead = true;
    // 已渲染过的碎片 Mesh 必须先 dispose()，让 WebGPU 渲染器释放 RenderObject/管线绑定；
    // 几何体是原模型/全局代理共享的，不能在这里 dispose。
    for (const rec of this.meshRecs) {
      try { rec.mesh.dispose?.(); } catch { /* 忽略单个网格释放失败 */ }
    }
    this.meshRecs.length = 0;
    for (const r of this.roots) {
      this.scene.remove(r);
      try { r.dispose?.(); } catch { /* 同上 */ }
    }
    this.roots.length = 0;
    for (const e of this.fadeEntries) {
      e.users.delete(this);
      if (!e.users.size) e.mat.opacity = e.base;
    }
    this.fadeEntries.length = 0;
    this.frags.length = 0;
  }
}
