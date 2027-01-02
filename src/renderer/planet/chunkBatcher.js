// 行星地形块合批：把同一四叉树父块下的 4 个兄弟区块（face / level / ix>>1 / iy>>1）
// 合并成一个静态 Mesh（同材质、同属性布局），可见时 4 个 draw call 变 1 个。
//
// 设计原则（不改行星 LOD / 流式 / 地平线剔除任何逻辑）：
//  - 原区块 Mesh 仍是全部逻辑的载体（visible、position、userData、boundingSphere 都由原代码维护）；
//  - 4 个兄弟都缓存且都 visible 时，合并批渲染，原 Mesh 只切到 layer 1（相机只看 layer 0）→ 既不渲染、也不改 visible；
//  - 只要有一个兄弟没缓存/不可见（例如地平线剔除边界、父子块替换过渡），该组退回 4 个原 Mesh 各自绘制；
//  - 组内成员变化（新块/驱逐/挂起）才销毁重建合并几何；可见性变化不重建几何，只切换启用状态；
//  - 合并几何按需构建（每帧时间预算），未建好前继续用原 Mesh 显示，视觉无跳变。
import { Mesh, BufferGeometry, BufferAttribute } from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

const POS_LIKE = new Set(['position', 'morphPos']);

export class TerrainChunkBatcher {
  constructor(root, material) {
    this.root = root;
    // 注意：PlanetSystem 在异步 init 里会整体替换 this.material（贴图/节点材质），
    // 不能在这里存旧材质引用，否则合批块会用构造器里的白板 MeshStandardMaterial 渲染 → 地表一片灰白大块。
    this._getMaterial = typeof material === 'function' ? material : () => material;
    this.groups = new Map();     // groupKey -> { key, members:[4], batch, active, baseOrigin }
    this.stats = { groupsBuilt: 0, batchesActive: 0, drawSaved: 0, buildMsMax: 0 };
    this._lastActive = 0;
  }

  _slotOf(u) { return (u.ix & 1) | ((u.iy & 1) << 1); }
  _groupKeyOf(u) { return `${u.face}_${u.level}_${u.ix >> 1}_${u.iy >> 1}`; }

  addChunk(mesh) {
    const u = mesh?.userData;
    if (!u || u.level == null || u.face == null || u.ix == null || u.iy == null) return;
    const key = this._groupKeyOf(u);
    let g = this.groups.get(key);
    if (!g) {
      g = { key, members: [null, null, null, null], batch: null, active: false, baseOrigin: null, unmergeable: false };
      this.groups.set(key, g);
    } else if (g.batch) {
      this._disposeBatch(g);
    } else if (g.unmergeable) {
      g.unmergeable = false;
    }
    const slot = this._slotOf(u);
    g.members[slot] = mesh;
    mesh.userData._chunkBatchGroup = g;
    mesh.userData._chunkBatchSlot = slot;
    // 新加入的成员先按原逻辑正常渲染（layer 0）
    if (mesh.layers.mask !== 1) mesh.layers.set(0);
  }

  removeChunk(mesh) {
    const g = mesh?.userData?._chunkBatchGroup;
    if (!g) return;
    const slot = mesh.userData._chunkBatchSlot;
    if (g.members[slot] === mesh) g.members[slot] = null;
    mesh.userData._chunkBatchGroup = null;
    if (mesh.layers.mask !== 1) mesh.layers.set(0);
    this._disposeBatch(g);
    if (!g.members.some(Boolean)) this.groups.delete(g.key);
  }

  _disposeBatch(g) {
    if (g.active) {
      g.active = false;
      for (const m of g.members) if (m && m.layers.mask !== 1) m.layers.set(0);
    }
    if (g.batch) {
      this.root.remove(g.batch);
      g.batch.geometry.dispose();
      g.batch = null;
    }
    g.baseOrigin = null;
    g.unmergeable = false;
  }

  _canMerge(members) {
    const first = members[0].geometry;
    const names = Object.keys(first.attributes).sort();
    for (const m of members) {
      const g = m.geometry;
      const ns = Object.keys(g.attributes);
      if (ns.length !== names.length) return false;
      for (const n of names) {
        const a = g.getAttribute(n);
        const b = first.getAttribute(n);
        if (!a) return false;
        if (a.itemSize !== b.itemSize || !!a.normalized !== !!b.normalized) return false;
        if (!(a.array instanceof Float32Array)) return false;
      }
      const gi = g.getIndex(), fi = first.getIndex();
      if (!!gi !== !!fi) return false;
      if (gi && !(gi.array instanceof Uint16Array || gi.array instanceof Uint32Array)) return false;
    }
    return names;
  }

  _buildBatch(g) {
    const ms = g.members;
    if (ms.some((m) => !m)) return false;
    const t0 = performance.now();
    const names = this._canMerge(ms);
    if (!names) return false;
    const base = ms[0].userData.origin;
    if (!Array.isArray(base) && !(base && base.length >= 3)) return false;
    const b0 = [base[0], base[1], base[2]];
    const geos = [];
    let ok = true;
    for (const m of ms) {
      try {
        const src = m.geometry;
        const o = m.userData.origin;
        const dx = o[0] - b0[0], dy = o[1] - b0[1], dz = o[2] - b0[2];
        const gg = new BufferGeometry();
        for (const n of names) {
          const a = src.getAttribute(n);
          if (POS_LIKE.has(n)) {
            const arr = new Float32Array(a.array.length);
            const src3 = a.array;
            for (let i = 0; i < src3.length; i += 3) {
              arr[i] = src3[i] + dx;
              arr[i + 1] = src3[i + 1] + dy;
              arr[i + 2] = src3[i + 2] + dz;
            }
            gg.setAttribute(n, new BufferAttribute(arr, a.itemSize, !!a.normalized));
          } else {
            gg.setAttribute(n, new BufferAttribute(a.array.slice(), a.itemSize, !!a.normalized));
          }
        }
        const idx = src.getIndex();
        if (idx) gg.setIndex(new BufferAttribute(idx.array.slice(), 1));
        geos.push(gg);
      } catch { ok = false; break; }
    }
    if (ok && geos.length === 4) {
      let merged = null;
      try { merged = mergeGeometries(geos, false); } catch { merged = null; }
      if (merged) {
        merged.computeBoundingBox();
        merged.computeBoundingSphere();
        const batch = new Mesh(merged, this._getMaterial());
        batch.name = 'terrainBatch_' + g.key;
        batch.matrixAutoUpdate = false;
        batch.frustumCulled = true;
        batch.visible = false;
        this.root.add(batch);
        g.batch = batch;
        g.baseOrigin = b0;
        this.stats.groupsBuilt++;
        const msBuild = performance.now() - t0;
        if (msBuild > this.stats.buildMsMax) this.stats.buildMsMax = msBuild;
      }
    }
    for (const gg of geos) gg.dispose();
    return !!g.batch;
  }

  /**
   * 每帧同步（cam = 相机相对行星中心的坐标，与区块 position 的计算一致）。
   * budgetMs：本帧最多花多少毫秒构建新的合并几何（每组 4 块）；未轮到的组继续用原 Mesh 渲染。
   */
  sync(cam, budgetMs = 1.5) {
    if (!this.groups.size || !cam) return;
    const t0 = performance.now();
    let builtThisFrame = 0;
    let active = 0;
    for (const g of this.groups.values()) {
      const ms = g.members;
      let allCached = true, allVisible = true;
      for (let i = 0; i < 4; i++) {
        const m = ms[i];
        if (!m) { allCached = false; break; }
        if (!m.visible) { allVisible = false; break; }
      }
      if (g.unmergeable) {
        if (g.active) {
          g.active = false;
          for (const m of ms) if (m) m.layers.set(0);
        }
        continue;
      }
      if (!allCached || !allVisible) {
        if (g.active) {
          g.active = false;
          for (const m of ms) m.layers.set(0);
        }
        if (g.batch && g.batch.visible) g.batch.visible = false;
        continue;
      }
      if (!g.batch) {
        // 只在预算内构建；第一组直接允许构建，避免极低预算时永远建不出来
        if (builtThisFrame > 0 && performance.now() - t0 > budgetMs) continue;
        if (!this._buildBatch(g)) {
          // 该组不能合并（属性布局不一致等），之后直接按原 Mesh 渲染
          g.unmergeable = true;
          continue;
        }
        builtThisFrame++;
        g.active = true;
        for (const m of ms) m.layers.set(1);
      } else if (!g.active) {
        g.active = true;
        for (const m of ms) m.layers.set(1);
      }
      const b = g.batch;
      const curMat = this._getMaterial();
      if (curMat && b.material !== curMat) b.material = curMat;
      const bo = g.baseOrigin;
      b.position.set(bo[0] - cam[0], bo[1] - cam[1], bo[2] - cam[2]);
      b.updateMatrix();
      if (!b.visible) b.visible = true;
      active++;
    }
    this.stats.batchesActive = active;
    if (active !== this._lastActive) {
      this._lastActive = active;
      // 每组合并省 3 个 draw call
      this.stats.drawSaved = active * 3;
    }
  }

  clear() {
    for (const g of this.groups.values()) this._disposeBatch(g);
    this.groups.clear();
    this._lastActive = 0;
    this.stats.batchesActive = 0;
    this.stats.drawSaved = 0;
  }
}
