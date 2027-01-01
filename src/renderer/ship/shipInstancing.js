// 舰队实例化：同型舰的每个网格合成一个 InstancedMesh，几何/材质共享，
// 几十艘同型舰从「每艘几十上百次 draw call」降到「每个网格一次」。
// 原始网格只隐藏、保留在舰体组里，射线检测（焦痕）与爆炸碎片仍然可用。
//
// 大舰队性能（混编高面数模型）：
//  - 逐实例投影尺寸判定：屏幕上很小（< ~3px）的实例整艘跳过；亚像素级小部件不画；
//  - 远距 LOD：高面数网格（≥ LOD_MIN_TRIS）在加载/建批时用顶点聚类生成一份减面代理，
//    实例在屏幕上较小（直径 < 约 11% 屏高）时改用代理绘制，近处仍用全模型。
import { Group, InstancedMesh, Matrix4, Vector3, Frustum, Sphere, DynamicDrawUsage, BufferGeometry, BufferAttribute, InstancedBufferAttribute } from 'three';
import { getOrQueueLodProxy, LOD_PROXY_MIN_TRIS, triCountOf } from '../combat/debrisLod.js';
import { damagedMaterialFor, getHullBurnRow, applyObjectDamagedMaterials } from '../combat/hullBurn.js';

const _m = new Matrix4();
const _projScreen = new Matrix4();
const _sphere = new Sphere();
const _v = new Vector3();
const _s = new Vector3();
const _visShips = [];
const _visRel = [];    // 每实例投影半径（占屏幕高度比例）
const _visDist = [];   // 每实例相机距离（米）
const _visRow = [];    // 每实例的燃烧数据纹理行号（0 = 无燃烧数据）

// —— 逐实例 LOD / 剔除阈值（都是「投影半径 ÷ 屏幕高度」的比例，和设备分辨率无关）——
const LOD_MIN_TRIS = 6000;          // 单个网格三角形数 ≥ 该值才生成远距代理
const LOD_TARGET_MAX = 4000;        // 代理三角形数上限
const LOD_TARGET_MIN = 250;
const LOD_REL_R = 0.028;            // 实例投影半径 < 屏高 2.8%（直径约 5.6%，1080p ≈ 60px）才换低模代理；比起 5.5% 切换距离约拉远 2 倍
const MIN_INSTANCE_REL_R = 0.0015;  // 整艘实例投影半径低于此值（直径约 3px @1080p）不画
const MIN_PART_REL_R = 0.0010;      // 单个小部件投影半径低于此值不画
const MIN_ATTACH_REL_R = 0.010;     // 挂载件（attachment_*）投影半径低于此值不画（约 22px 直径 @1080p）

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

/**
 * 给实例几何挂「每实例燃烧行号」属性 burnRow：
 * 原几何的顶点缓冲全部共享（只复制 attributes/index/groups/drawRange 的引用，不复制顶点数据），
 * 只多一个每实例 1 个 float 的 InstancedBufferAttribute（WebGPU 侧 stepMode=Instance）。
 * 这样同一批实例共用一份损伤材质着色器，每艘舰仍能按自己的行号读自己的燃烧斑/焦痕数据。
 */
function burnGeoWrap(src, count) {
  const g = new BufferGeometry();
  for (const k in src.attributes) g.setAttribute(k, src.attributes[k]);
  if (src.index) g.setIndex(src.index);
  if (src.groups && src.groups.length) g.groups = src.groups;
  g.drawRange = { start: src.drawRange.start, count: src.drawRange.count };
  if (src.boundingBox) g.boundingBox = src.boundingBox;
  if (src.boundingSphere) g.boundingSphere = src.boundingSphere;
  const attr = new InstancedBufferAttribute(new Float32Array(count), 1);
  attr.setUsage(DynamicDrawUsage);
  g.setAttribute('burnRow', attr);
  return { geo: g, attr };
}

/**
 * 远距 LOD 代理：顶点聚类（网格量化）减面。
 * 只处理属性集合为 position / normal / uv 且均为 Float32 的普通静态网格；
 * 带切线/多套 UV/顶点色/骨骼等材质强相关属性的网格直接放弃（返回 null，保持全模型绘制）。
 */
export function makeLodProxy(geo) {
  const posAttr = geo?.getAttribute?.('position');
  if (!posAttr || posAttr.itemSize !== 3) return null;
  for (const n of Object.keys(geo.attributes)) {
    if (n !== 'position' && n !== 'normal' && n !== 'uv') return null;
  }
  if (geo.morphAttributes && Object.keys(geo.morphAttributes).length) return null;
  const normalAttr = geo.getAttribute('normal');
  const uvAttr = geo.getAttribute('uv');
  for (const a of [posAttr, normalAttr, uvAttr]) {
    if (a && !(a.array instanceof Float32Array)) return null;
  }
  if (uvAttr && uvAttr.itemSize < 2) return null;

  const index = geo.getIndex();
  const triCount = (index ? index.count : posAttr.count) / 3;
  if (triCount < LOD_MIN_TRIS) return null;
  geo.computeBoundingBox();
  const bb = geo.boundingBox;
  if (!bb) return null;
  const minx = bb.min.x, miny = bb.min.y, minz = bb.min.z;
  const dim = Math.max(bb.max.x - minx, bb.max.y - miny, bb.max.z - minz);
  if (!(dim > 1e-9)) return null;

  const target = Math.max(LOD_TARGET_MIN, Math.min(LOD_TARGET_MAX, Math.round(triCount / 10)));
  const pa = posAttr.array;
  const vcount = posAttr.count;
  const srcIndex = index ? index.array : null;
  const R = 1024;                         // 每轴最多 1024 格（key = (iz*R+iy)*R+ix ≤ 1.07e9，安全整数）
  let best = null;

  // 初始格宽按「目标三角形数」估算，过多则加大格宽重试
  let f = Math.sqrt(1.2 / target);
  for (let iter = 0; iter < 6; iter++, f *= 1.35) {
    const cell = dim * f;
    if (!(cell > 0)) break;
    const inv = 1 / cell;
    const cellMap = new Map();
    const vmap = new Int32Array(vcount);
    const keep = [];
    for (let i = 0; i < vcount; i++) {
      const x = pa[i * 3], y = pa[i * 3 + 1], z = pa[i * 3 + 2];
      let ix = Math.floor((x - minx) * inv); if (ix < 0) ix = 0; else if (ix >= R) ix = R - 1;
      let iy = Math.floor((y - miny) * inv); if (iy < 0) iy = 0; else if (iy >= R) iy = R - 1;
      let iz = Math.floor((z - minz) * inv); if (iz < 0) iz = 0; else if (iz >= R) iz = R - 1;
      const key = (iz * R + iy) * R + ix;
      let ni = cellMap.get(key);
      if (ni === undefined) { ni = keep.length; cellMap.set(key, ni); keep.push(i); }
      vmap[i] = ni;
    }
    const outIdx = [];
    const tn = Math.floor(triCount);
    for (let t = 0; t < tn; t++) {
      const a = vmap[srcIndex ? srcIndex[t * 3] : t * 3];
      const b = vmap[srcIndex ? srcIndex[t * 3 + 1] : t * 3 + 1];
      const c = vmap[srcIndex ? srcIndex[t * 3 + 2] : t * 3 + 2];
      if (a === b || b === c || a === c) continue;
      outIdx.push(a, b, c);
    }
    const outTris = outIdx.length / 3;
    if (outTris > 0 && (!best || outTris < best.tris)) best = { tris: outTris, keep, outIdx };
    if (outTris > 0 && outTris <= target * 1.25) break;
  }
  if (!best || best.tris <= 0 || best.tris >= triCount * 0.85) return null;

  const kn = best.keep.length;
  const pos = new Float32Array(kn * 3);
  const nor = normalAttr ? new Float32Array(kn * 3) : null;
  const uv = uvAttr ? new Float32Array(kn * 2) : null;
  const srcNor = normalAttr?.array;
  const srcUv = uvAttr?.array;
  const uvStride = uvAttr?.itemSize ?? 2;
  const keep = best.keep;
  for (let k = 0; k < kn; k++) {
    const i = keep[k];
    pos[k * 3] = pa[i * 3]; pos[k * 3 + 1] = pa[i * 3 + 1]; pos[k * 3 + 2] = pa[i * 3 + 2];
    if (nor) { nor[k * 3] = srcNor[i * 3]; nor[k * 3 + 1] = srcNor[i * 3 + 1]; nor[k * 3 + 2] = srcNor[i * 3 + 2]; }
    if (uv) { uv[k * 2] = srcUv[i * uvStride]; uv[k * 2 + 1] = srcUv[i * uvStride + 1]; }
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(pos, 3));
  if (nor) g.setAttribute('normal', new BufferAttribute(nor, 3));
  if (uv) g.setAttribute('uv', new BufferAttribute(uv, 2));
  g.setIndex(best.outIdx);   // 普通数组交给 three 自动选 Uint16/Uint32 索引缓冲
  return g;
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
    // 正在着火（需要显示舰体焦黑/燃烧材质）的舰：不摘出实例批次，整批换成实例版受损材质（按 burnRow 取各行数据）
    this.burning = new Set();
    // 逐实例视锥剔除：相机在原点、AI 舰组用相机相对坐标，剔除掉背身/屏幕外的实例
    this._frustum = new Frustum();
    this._camera = null;
  }

  /** 按舰级分组；同类 ≥2 艘才实例化 */
  build(ships) {
    this.clear();
    // build 前就在着火的舰（燃烧数据行还在 hullBurn 里）要重新登记，否则批次不会切到受损材质
    for (const s of ships) if (s?.group && getHullBurnRow(s.group)) this.burning.add(s);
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
    // 挂载模型（attachment_*）：高面数但缩得很小，远处（超过 ~1.5 倍舰长）按实例剔除，
    // 否则 13 艘米兰达的机库挂载就是 2000 万三角形（相机一拉远就白白烧掉）。
    const lodMaxDist = Math.max(150, Math.min(900, (ships[0].def?.length_m ?? 300) * 1.5));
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
      // 该网格在舰体本地空间里的包围球半径（用于逐部件投影尺寸剔除；需在包装前算好）
      if (!o.geometry.boundingSphere) o.geometry.computeBoundingSphere();
      const hiWrap = burnGeoWrap(o.geometry, ships.length);
      const inst = new InstancedMesh(hiWrap.geo, o.material, ships.length);
      inst.instanceMatrix.setUsage(DynamicDrawUsage);
      inst.frustumCulled = false;                 // 实例跨越整个编队，交给相机裁剪会误判
      inst.renderOrder = o.renderOrder;
      this.root.add(inst);
      const bsR = o.geometry.boundingSphere?.radius ?? 0;
      const lsx = _s.setFromMatrixColumn(local, 0).length();
      const lsy = _s.setFromMatrixColumn(local, 1).length();
      const lsz = _s.setFromMatrixColumn(local, 2).length();
      const localR = bsR * Math.max(lsx, lsy, lsz);
      // 远距 LOD 代理（高面数网格；挂载件直接有距离/像素门槛，不再做代理）
      let lodInst = null;
      let loWrap = null;
      let rawProxyGeo = null;
      if (!isAttach) {
        const proxy = makeLodProxy(o.geometry);
        if (proxy) {
          rawProxyGeo = proxy;
          loWrap = burnGeoWrap(proxy, ships.length);
          lodInst = new InstancedMesh(loWrap.geo, o.material, ships.length);
          lodInst.instanceMatrix.setUsage(DynamicDrawUsage);
          lodInst.frustumCulled = false;
          lodInst.renderOrder = o.renderOrder;
          lodInst.visible = false;
          this.root.add(lodInst);
        }
      }
      entries.push({
        inst, local, maxDist: isAttach ? lodMaxDist : 0, isAttach, localR, lodInst,
        origMat: o.material,                 // 未受损原材质（批次切回时用）
        hiGeo: o.geometry,                   // 原网格几何（摘出后单舰渲染仍用原几何）
        rawProxyGeo,                         // 未包 burnRow 的代理几何（摘出后单舰渲染用）
        burnAttrHi: hiWrap.attr,             // burnRow 实例属性
        burnAttrLo: loWrap ? loWrap.attr : null,
      });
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
    const batch = { key, ships: ships.slice(), entries, radius: radius * 1.08, burnMatOn: false };
    this.batches.push(batch);
    for (const s of ships) {
      const hidden = [];
      const items = [];
      for (let pi = 0; pi < paths.length; pi++) {
        const m = resolvePath(s.group, paths[pi]);
        if (!m) continue;
        m.visible = false;
        m.userData.__instancedHidden = true;
        hidden.push(m);
        const entry = entries[pi];
        const fullGeo = m.geometry;
        const batchProxy = entry?.rawProxyGeo ?? null;
        items.push({
          mesh: m, entry, fullGeo, batchProxy,
          proxyGeo: batchProxy || undefined,   // undefined=待构建，null=无代理
          tryProxy: !batchProxy && triCountOf(fullGeo) >= LOD_PROXY_MIN_TRIS,
          hiddenByLod: false,
        });
      }
      this.byShip.set(s, { batch, hidden, items });
    }
  }

  /** 每帧：用舰体组矩阵 × 网格局部矩阵写实例矩阵；传入 camera 时顺带做逐实例视锥剔除 + 像素 LOD */
  update(camera = this._camera) {
    if (camera) {
      this._camera = camera;
      camera.updateMatrixWorld();
      _projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      this._frustum.setFromProjectionMatrix(_projScreen);
    }
    const frustum = camera ? this._frustum : null;
    // 投影矩阵 [5] = 1/tan(fovY/2)（透视）；proj5 的一半把「半径/距离」换算成「占屏幕高度比例」
    const proj5 = camera ? Math.abs(camera.projectionMatrix?.elements?.[5] ?? 0) * 0.5 : 0;
    // 有舰着火的批次整批换成实例版受损材质（每艘舰按 burnRow 读自己那一行的燃烧数据；
    // 未着火的舰 burnRow=0 → 着色器读 flags=0 直接跳过）。必须在写实例属性之前完成切换。
    for (const b of this.batches) {
      let want = false;
      for (const s of b.ships) {
        if (this.burning.has(s)) { want = true; break; }
      }
      if (want !== !!b.burnMatOn) {
        b.burnMatOn = want;
        for (const e of b.entries) {
          const mat = want ? damagedMaterialFor(e.origMat, true) : e.origMat;
          e.inst.material = mat;
          if (e.lodInst) e.lodInst.material = mat;
        }
      }
    }
    for (const b of this.batches) {
      // 只把当前可见的舰紧凑写进实例缓冲，再把 inst.count 收缩到实际数量：
      // 以前是把隐藏舰写成零矩阵，实例数仍按满编提交，顶点着色器照样跑全量三角形
      // （太阳系里 100 艘舰 = 每帧约 500 万三角形，白烧 CPU 编码和 GPU 顶点）。
      // 每个网格条目独立计数：高面数挂载（attachment_*）超过 LOD 距离的实例直接不写，省掉远处顶点。
      let visN = 0;
      for (const s of b.ships) {
        if (!s || !s.group.visible) continue;
        const p = s.group.position;
        if (frustum) {
          // 相机在原点，group.position 是相机相对坐标 → 直接作世界球心测试
          _sphere.center.copy(p);
          _sphere.radius = b.radius;
          if (!frustum.intersectsSphere(_sphere)) continue;
        }
        const dist = Math.sqrt(p.x * p.x + p.y * p.y + p.z * p.z);
        const relR = proj5 > 0 ? (b.radius * proj5) / Math.max(dist, 1e-3) : 1;
        if (proj5 > 0 && relR < MIN_INSTANCE_REL_R) continue;   // 屏幕上不足 ~3px，整艘跳过
        s.group.updateMatrix();
        _visShips[visN] = s;
        _visRel[visN] = relR;
        _visDist[visN] = dist;
        _visRow[visN] = getHullBurnRow(s.group);
        visN++;
      }
      for (const e of b.entries) {
        let kHi = 0, kLo = 0;
        const maxD2 = e.maxDist ? e.maxDist * e.maxDist : 0;
        const lod = e.lodInst;
        const partRel = proj5 > 0 ? e.localR * proj5 : 0;
        const partMin = e.isAttach ? MIN_ATTACH_REL_R : (e.localR < b.radius * 0.25 ? MIN_PART_REL_R : 0);
        for (let i = 0; i < visN; i++) {
          const s = _visShips[i];
          const dist = _visDist[i];
          if (maxD2 && dist * dist > maxD2) continue;
          // 小部件/挂载件：投影到屏幕上过小就不画（亚像素细节只烧顶点）
          if (partMin && partRel / Math.max(dist, 1e-3) < partMin) continue;
          _m.multiplyMatrices(s.group.matrix, e.local);
          if (lod && _visRel[i] < LOD_REL_R) {
            lod.setMatrixAt(kLo, _m);
            if (e.burnAttrLo) e.burnAttrLo.array[kLo] = _visRow[i];
            kLo++;
          } else {
            e.inst.setMatrixAt(kHi, _m);
            e.burnAttrHi.array[kHi] = _visRow[i];
            kHi++;
          }
        }
        e.inst.count = kHi;
        e.inst.visible = kHi > 0;
        if (kHi > 0) {
          e.inst.instanceMatrix.needsUpdate = true;
          e.burnAttrHi.needsUpdate = true;
        }
        if (lod) {
          lod.count = kLo;
          lod.visible = kLo > 0;
          if (kLo > 0) {
            lod.instanceMatrix.needsUpdate = true;
            if (e.burnAttrLo) e.burnAttrLo.needsUpdate = true;
          }
        }
      }
    }
    // 被摘出的舰（旧版燃烧特效会让着火舰退出实例批次走逐舰受损材质）：
    // 同样按「投影尺寸剔除小部件 + 远景低模代理」渲染，否则一艘百万三角形的舰单独烧起来就整船全量绘制。
    if (camera && proj5 > 0 && this.detached.size) {
      for (const [s, info] of this.detached) {
        if (!s || s.dead || !s.group || s.group.parent !== this.scene) continue;
        const p = s.group.position;
        const dist = Math.sqrt(p.x * p.x + p.y * p.y + p.z * p.z);
        const rel = (info.batch.radius * proj5) / Math.max(dist, 1e-3);
        for (const it of info.items || []) {
          const mesh = it.mesh;
          if (!mesh) continue;
          if (rel < MIN_INSTANCE_REL_R) { if (mesh.visible) mesh.visible = false; it.hiddenByLod = true; continue; }
          const localR = it.entry?.localR ?? 0;
          const partRel = (localR * proj5) / Math.max(dist, 1e-3);
          const partMin = it.entry?.isAttach ? MIN_ATTACH_REL_R : (localR < info.batch.radius * 0.25 ? MIN_PART_REL_R : 0);
          if (partMin && partRel < partMin) { if (mesh.visible) mesh.visible = false; it.hiddenByLod = true; continue; }
          if (!mesh.visible) mesh.visible = true;
          it.hiddenByLod = false;
          // 整舰很小、或单个部件在屏幕上已经很小（直径不足屏高约 11%）时都切低模代理：
          // 近距离大舰的主船体部件仍保留全模型，只有小部件在像素不足时降面，观感与实例化舰队一致。
          const wantProxy = rel < LOD_REL_R || partRel < LOD_REL_R;
          let want = it.fullGeo;
          if (wantProxy) {
            if (!it.proxyGeo && it.tryProxy) {
              const pr = getOrQueueLodProxy(it.fullGeo);
              if (pr !== undefined) it.proxyGeo = pr;   // null 表示该几何体不做代理
            }
            if (it.proxyGeo) want = it.proxyGeo;
          }
          if (mesh.geometry !== want) mesh.geometry = want;
        }
      }
    }
  }

  /** 着火开始：登记为 burning；update() 会把所在实例批次切到受损材质，燃烧数据走该舰的纹理行 */
  burnOn(ship) {
    if (!ship) return;
    this.burning.add(ship);
    // 不在实例批次里的舰（玩家舰 / 已摘出舰 / 单舰类别）走独立 Mesh 渲染路径：按需换上独立版受损材质
    if (!this.byShip.has(ship) && ship.group) applyObjectDamagedMaterials(ship.group);
  }

  /** 着火结束/熄灭：撤销登记；批次里没有其它着火舰时切回原材质 */
  burnOff(ship) {
    this.burning.delete(ship);
  }

  _restoreItems(info) {
    if (!info?.items) return;
    for (const it of info.items) {
      if (!it.mesh) continue;
      if (it.mesh.geometry !== it.fullGeo) it.mesh.geometry = it.fullGeo;
      it.hiddenByLod = false;
      it.mesh.visible = true;
    }
  }

  /** 把一艘舰从实例批次里摘出（着火 / 切成玩家舰 / 被摧毁），并恢复它的原始网格 */
  _detach(ship) {
    const info = this.byShip.get(ship);
    // 已经摘出过（如燃烧中的舰再次受击、被接管）就保持现状：放回记录留着，重复调用安全
    if (!info) return;
    const { batch, hidden, items } = info;
    const i = batch.ships.indexOf(ship);
    if (i >= 0) batch.ships.splice(i, 1);
    // 记下批次，火斑熄灭后可以放回（reattach）
    this.detached.set(ship, { batch, hidden, items });
    for (const it of items || []) {
      if (it.mesh.geometry !== it.fullGeo) it.mesh.geometry = it.fullGeo;
      it.hiddenByLod = false;
    }
    for (const m of hidden) { m.visible = true; m.userData.__instancedHidden = false; }
    // 这艘舰若在着火，原网格之前没换受损材质（隐藏时跳过），现在要单舰渲染了 → 按需换
    if (getHullBurnRow(ship.group)) applyObjectDamagedMaterials(ship.group);
    this.byShip.delete(ship);
  }

  detach(ship) {
    // 硬摘出（切玩家舰/接管等）：取消着火登记，保持长期摘出状态
    this.burning.delete(ship);
    this._detach(ship);
  }
  destroyed(ship) {
    this.burning.delete(ship);
    // 先恢复可能的 LOD 隐藏/代理几何，保证爆炸碎片能拆到完整原始模型
    const prev = this.detached.get(ship);
    if (prev) this._restoreItems(prev);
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
    const { batch, hidden, items } = info;
    if (batch.entries[0] && batch.ships.length >= batch.entries[0].inst.instanceMatrix.count) return false;
    this._restoreItems(info);
    batch.ships.push(ship);
    for (const m of hidden) { m.visible = false; m.userData.__instancedHidden = true; }
    this.byShip.set(ship, { batch, hidden, items });
    this.detached.delete(ship);
    this.update();
    return true;
  }

  clear() {
    for (const b of this.batches) {
      for (const e of b.entries) {
        this.root.remove(e.inst);
        if (e.lodInst) this.root.remove(e.lodInst);
      }
    }
    for (const [, info] of this.byShip) {
      this._restoreItems(info);
      for (const m of info.hidden) { m.visible = true; m.userData.__instancedHidden = false; }
    }
    for (const [, info] of this.detached) {
      this._restoreItems(info);
      for (const m of info.hidden) { m.visible = true; m.userData.__instancedHidden = false; }
    }
    this.byShip.clear();
    this.detached.clear();
    this.burning.clear();
    this.batches.length = 0;
  }
}