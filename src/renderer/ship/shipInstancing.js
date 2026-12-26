// 舰队实例化：同型舰的每个网格合成一个 InstancedMesh，几何/材质共享，
// 几十艘同型舰从「每艘几十上百次 draw call」降到「每个网格一次」。
// 原始网格只隐藏、保留在舰体组里，射线检测（焦痕）与爆炸碎片仍然可用。
import { Group, InstancedMesh, Matrix4, Vector3, Frustum, Sphere, DynamicDrawUsage } from 'three';

const _m = new Matrix4();
const _projScreen = new Matrix4();
const _sphere = new Sphere();
const _v = new Vector3();
const _s = new Vector3();
const _visShips = [];

function pathOf(root, obj) {
  const out = [];
  let o = obj;
  while (o && o !== root) {
    out.push(o.parent.children.indexOf(o));
    o = o.parent;
  }
  return out.reverse();
}

function resolvePath(root, path) {
  let o = root;
  for (const i of path) {
    o = o?.children?.[i];
    if (!o) return null;
  }
  return o;
}

/** 网格相对舰体根的局部矩阵（只用各节点自己的 matrix，不依赖世界矩阵） */
function localMatrixOf(root, obj) {
  const chain = [];
  for (let p = obj; p && p !== root; p = p.parent) chain.push(p);
  const m = new Matrix4();
  for (let i = chain.length - 1; i >= 0; i--) {
    chain[i].updateMatrix();
    m.multiply(chain[i].matrix);
  }
  return m;
}

export class ShipInstancer {
  constructor(scene) {
    this.scene = scene;
    this.root = new Group();
    this.root.name = 'aiShipInstances';
    this.root.matrixAutoUpdate = false;
    scene.add(this.root);
    this.batches = [];
    this.byShip = new Map();
    // 被摘出的舰（着火/切玩家舰等）：记下原批次、槽位和隐藏的原始网格，熄灭后可 reattach 放回
    this.detached = new Map();
    // 逐实例视锥剔除：相机在原点、AI 舰组用相机相对坐标，剔除掉背身/屏幕外的实例
    this._frustum = new Frustum();
    this._camera = null;
  }

  /** 按舰级分组；同类 ≥2 艘才实例化 */
  build(ships) {
    this.clear();
    const byClass = new Map();
    for (const s of ships) {
      if (!s?.group) continue;
      // 同型且同尺寸才共用一套实例几何（空间站同样参与：26 个船坞/星站从 1200+ 次 draw call 合并到几十次）
      const key = `${s.def?.classId ?? s.def?.id ?? 'ship'}|${s.def?.length_m ?? ''}`;
      let arr = byClass.get(key);
      if (!arr) { arr = []; byClass.set(key, arr); }
      arr.push(s);
    }
    for (const [key, arr] of byClass) {
      if (arr.length >= 2) this._makeBatch(key, arr);
    }
    this.update();
  }

  _makeBatch(key, ships) {
    const template = ships[0].group;
    const entries = [];
    const paths = [];
    // 挂载模型（attachment_*）：高面数但缩得很小，远处（超过 ~4 倍舰长）按实例剔除，
    // 否则 13 艘米兰达的机库挂载就是 2000 万三角形（相机一拉远就白白烧掉）。
    const lodMaxDist = Math.max(300, Math.min(2500, (ships[0].def?.length_m ?? 300) * 4));
    template.traverse((o) => {
      if (!o.isMesh || !o.geometry) return;
      if (!o.visible) return;
      if (o.isSkinnedMesh || o.isInstancedMesh) return;
      if (Array.isArray(o.material)) return;      // 多材质网格保留普通渲染
      let isAttach = false;
      for (let p = o; p && p !== template; p = p.parent) {
        if (p.name === 'colliderDebug' || p.name === 'noseAxisDebug') return;
        if (p.name === 'attachmentObject' || String(p.name).startsWith('attachment_')) isAttach = true;
      }
      const local = localMatrixOf(template, o);
      const inst = new InstancedMesh(o.geometry, o.material, ships.length);
      inst.instanceMatrix.setUsage(DynamicDrawUsage);
      inst.frustumCulled = false;                 // 实例跨越整个编队，交给相机裁剪会误判
      inst.renderOrder = o.renderOrder;
      this.root.add(inst);
      entries.push({ inst, local, maxDist: isAttach ? lodMaxDist : 0 });
      paths.push(pathOf(template, o));
    });
    if (!entries.length) return;

    // 该批次的包围球半径（以舰体根为球心）：用于逐实例视锥剔除，留一点余量防边缘弹出
    let radius = 0;
    for (const e of entries) {
      const g = e.inst.geometry;
      if (!g.boundingSphere) g.computeBoundingSphere();
      const bs = g.boundingSphere;
      if (!bs) continue;
      _v.copy(bs.center).applyMatrix4(e.local);
      const sx = _s.setFromMatrixColumn(e.local, 0).length();
      const sy = _s.setFromMatrixColumn(e.local, 1).length();
      const sz = _s.setFromMatrixColumn(e.local, 2).length();
      radius = Math.max(radius, _v.length() + bs.radius * Math.max(sx, sy, sz));
    }
    if (!radius) radius = Math.max(150, (ships[0].def?.length_m ?? 300) * 0.75);
    const batch = { key, ships: ships.slice(), entries, radius: radius * 1.08 };
    this.batches.push(batch);
    for (const s of ships) {
      const hidden = [];
      for (const p of paths) {
        const m = resolvePath(s.group, p);
        if (m) { m.visible = false; hidden.push(m); }
      }
      this.byShip.set(s, { batch, hidden });
    }
  }

  /** 每帧：用舰体组矩阵 × 网格局部矩阵写实例矩阵；传入 camera 时顺带做逐实例视锥剔除 */
  update(camera = this._camera) {
    if (camera) {
      this._camera = camera;
      camera.updateMatrixWorld();
      _projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      this._frustum.setFromProjectionMatrix(_projScreen);
    }
    const frustum = camera ? this._frustum : null;
    for (const b of this.batches) {
      // 只把当前可见的舰紧凑写进实例缓冲，再把 inst.count 收缩到实际数量：
      // 以前是把隐藏舰写成零矩阵，实例数仍按满编提交，顶点着色器照样跑全量三角形
      // （太阳系里 100 艘舰 = 每帧约 500 万三角形，白烧 CPU 编码和 GPU 顶点）。
      // 每个网格条目独立计数：高面数挂载（attachment_*）超过 LOD 距离的实例直接不写，省掉远处顶点。
      let visN = 0;
      for (const s of b.ships) {
        if (!s || !s.group.visible) continue;
        if (frustum) {
          // 相机在原点，group.position 是相机相对坐标 → 直接作世界球心测试
          _sphere.center.copy(s.group.position);
          _sphere.radius = b.radius;
          if (!frustum.intersectsSphere(_sphere)) continue;
        }
        s.group.updateMatrix();
        _visShips[visN++] = s;
      }
      for (const e of b.entries) {
        let k = 0;
        const maxD2 = e.maxDist ? e.maxDist * e.maxDist : 0;
        for (let i = 0; i < visN; i++) {
          const s = _visShips[i];
          if (maxD2) {
            const p = s.group.position;
            if (p.x * p.x + p.y * p.y + p.z * p.z > maxD2) continue;
          }
          _m.multiplyMatrices(s.group.matrix, e.local);
          e.inst.setMatrixAt(k++, _m);
        }
        e.inst.count = k;
        e.inst.visible = k > 0;
        if (k > 0) e.inst.instanceMatrix.needsUpdate = true;
      }
    }
  }

  /** 把一艘舰从实例批次里摘出（着火 / 切成玩家舰 / 被摧毁），并恢复它的原始网格 */
  _detach(ship) {
    const info = this.byShip.get(ship);
    // 已经摘出过（如燃烧中的舰再次受击、被接管）就保持现状：放回记录留着，重复调用安全
    if (!info) return;
    const { batch, hidden } = info;
    const i = batch.ships.indexOf(ship);
    if (i >= 0) batch.ships.splice(i, 1);
    // 记下批次，火斑熄灭后可以放回（reattach）
    this.detached.set(ship, { batch, hidden });
    for (const m of hidden) m.visible = true;
    this.byShip.delete(ship);
  }

  detach(ship) { this._detach(ship); }
  destroyed(ship) {
    this._detach(ship);
    // 被摧毁的舰不能再放回批次
    this.detached.delete(ship);
  }

  /**
   * 把先前摘出的舰放回实例批次（着火熄灭后恢复实例化渲染）。
   * 批次容量在创建时按初始舰数确定，摘出/放回不会超过容量。
   */
  reattach(ship) {
    if (this.byShip.has(ship)) return true;
    const info = this.detached.get(ship);
    if (!info) return false;
    const { batch, hidden } = info;
    if (batch.entries[0] && batch.ships.length >= batch.entries[0].inst.instanceMatrix.count) return false;
    batch.ships.push(ship);
    for (const m of hidden) m.visible = false;
    this.byShip.set(ship, { batch, hidden });
    this.detached.delete(ship);
    this.update();
    return true;
  }

  clear() {
    for (const b of this.batches) {
      for (const e of b.entries) this.root.remove(e.inst);
    }
    for (const [, info] of this.byShip) {
      for (const m of info.hidden) m.visible = true;
    }
    for (const [, info] of this.detached) {
      for (const m of info.hidden) m.visible = true;
    }
    this.byShip.clear();
    this.detached.clear();
    this.batches.length = 0;
  }
}
