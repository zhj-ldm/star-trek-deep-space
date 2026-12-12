// 舰队实例化：同型舰的每个网格合成一个 InstancedMesh，几何/材质共享，
// 几十艘同型舰从「每艘几十上百次 draw call」降到「每个网格一次」。
// 原始网格只隐藏、保留在舰体组里，射线检测（焦痕）与爆炸碎片仍然可用。
import { Group, InstancedMesh, Matrix4, DynamicDrawUsage } from 'three';

const _m = new Matrix4();
const _zero = new Matrix4().makeScale(0, 0, 0);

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
  }

  /** 按舰级分组；同类 ≥2 艘才实例化 */
  build(ships) {
    this.clear();
    const byClass = new Map();
    for (const s of ships) {
      if (!s?.group || s.def?.kind === 'station') continue;
      // 同型且同尺寸才共用一套实例几何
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
    template.traverse((o) => {
      if (!o.isMesh || !o.geometry) return;
      if (!o.visible) return;
      if (o.isSkinnedMesh || o.isInstancedMesh) return;
      if (Array.isArray(o.material)) return;      // 多材质网格保留普通渲染
      for (let p = o; p && p !== template; p = p.parent) {
        if (p.name === 'colliderDebug' || p.name === 'noseAxisDebug') return;
      }
      const local = localMatrixOf(template, o);
      const inst = new InstancedMesh(o.geometry, o.material, ships.length);
      inst.instanceMatrix.setUsage(DynamicDrawUsage);
      inst.frustumCulled = false;                 // 实例跨越整个编队，交给相机裁剪会误判
      inst.renderOrder = o.renderOrder;
      this.root.add(inst);
      entries.push({ inst, local });
      paths.push(pathOf(template, o));
    });
    if (!entries.length) return;

    const batch = { key, ships: ships.slice(), entries };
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

  /** 每帧：用舰体组矩阵 × 网格局部矩阵写实例矩阵 */
  update() {
    for (const b of this.batches) {
      const n = b.ships.length;
      for (let i = 0; i < n; i++) {
        const s = b.ships[i];
        if (!s) continue;
        // 舰组被隐藏时（尚未定位 / 在别的星系），实例必须一起消失。
        // 否则矩阵会停在最后写入的位置或原点，等于把整艘舰渲染在镜头里。
        if (!s.group.visible) {
          for (const e of b.entries) e.inst.setMatrixAt(i, _zero);
          continue;
        }
        s.group.updateMatrix();
        for (const e of b.entries) {
          _m.multiplyMatrices(s.group.matrix, e.local);
          e.inst.setMatrixAt(i, _m);
        }
      }
      for (const e of b.entries) e.inst.instanceMatrix.needsUpdate = true;
    }
  }

  /** 把一艘舰从实例批次里摘出（切成玩家舰 / 被摧毁），并恢复它的原始网格 */
  _detach(ship) {
    const info = this.byShip.get(ship);
    if (!info) return;
    const { batch, hidden } = info;
    const i = batch.ships.indexOf(ship);
    if (i >= 0) {
      batch.ships[i] = null;
      for (const e of batch.entries) {
        e.inst.setMatrixAt(i, _zero);
        e.inst.instanceMatrix.needsUpdate = true;
      }
    }
    for (const m of hidden) m.visible = true;
    this.byShip.delete(ship);
  }

  detach(ship) { this._detach(ship); }
  destroyed(ship) { this._detach(ship); }

  clear() {
    for (const b of this.batches) {
      for (const e of b.entries) this.root.remove(e.inst);
    }
    for (const [, info] of this.byShip) {
      for (const m of info.hidden) m.visible = true;
    }
    this.byShip.clear();
    this.batches.length = 0;
  }
}
