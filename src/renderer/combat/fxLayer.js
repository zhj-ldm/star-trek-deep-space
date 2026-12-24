// 武器特效叠加层：特效单独渲染到 HalfFloat 目标 -> bloom -> 加色合成回主画面。
// 这样光束 / 鱼雷的观感与 phaser-demo（NoToneMapping + UnrealBloomPass + OutputPass）一致，
// 又不改动主场景自己的 ACES 色调映射。
import {
  Scene, RenderTarget, HalfFloatType, Mesh, MeshBasicMaterial, ColorManagement,
  NoToneMapping, SRGBColorSpace, CustomBlending, AddEquation, OneFactor, ZeroFactor,
  SphereGeometry, Vector2, InstancedMesh, DynamicDrawUsage, BufferGeometry, BufferAttribute,
  Frustum, Matrix4, Sphere,
} from 'three';
import { QuadMesh, NodeMaterial } from 'three/webgpu';
import { texture, vec4, workingToColorSpace } from 'three/tsl';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { setBeamView } from './phaserBeam.js';

const _size = new Vector2();
// 特效层与深度代理的有效距离（相机相对坐标，米）。主场景坐标以相机为原点：
// 远处（其他星球/星系）的 AI 交战特效既看不见，也不该让整层 bloom + 全舰深度代理每帧重画。
const FX_NEAR_DIST = 6e5;
const FX_NEAR_DIST2 = FX_NEAR_DIST * FX_NEAR_DIST;
const _frustum = new Frustum();
const _projScreen = new Matrix4();
const _sphere = new Sphere();

/** 从 obj 往上到场景根的可见性链：任何一层被隐藏都算不可见 */
function visibleInChain(obj, root) {
  // 舰组已从场景移除（被摧毁/被接管）：代理也不能再留在特效场景里挡光束
  if (!root.parent) return false;
  for (let o = obj; o; o = o.parent) {
    if (!o.visible) return false;
  }
  return true;
}

/** 这个网格在主画面里是否真的写深度（透明/不写深度的网格不该挡住光束） */
function writesDepth(mesh) {
  const mat = mesh.material;
  if (!mat) return false;
  if (Array.isArray(mat)) return mat.every((m) => m && !m.transparent && m.depthWrite !== false);
  return !mat.transparent && mat.depthWrite !== false;
}

/** 网格相对 root 的局部矩阵（只用节点自身的 matrix，和 ShipInstancer 的写法一致） */
function localMatrixWithin(root, obj) {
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
 * 把一批网格合并成一份只含 position 的深度代理几何（顶点已变换到 root/舰体局部空间）。
 * 以前每艘舰/每个实例批次都要逐网格画一遍（战斗里 ~1900 次 draw call），
 * 但深度代理只需要遮挡光束，合并后每艘舰/每个舰级只占 1 次 draw call。
 */
function mergePositionGeometry(parts) {
  let vTotal = 0;
  let iTotal = 0;
  const items = [];
  for (const part of parts) {
    const g = part.geometry;
    const pos = g?.getAttribute?.('position');
    if (!pos || !pos.count) continue;
    const idx = g.getIndex();
    const triCount = idx ? idx.count : pos.count;
    if (triCount < 3) continue;
    const usable = triCount - (triCount % 3);
    items.push({ pos, idx, count: usable, matrix: part.matrix });
    vTotal += pos.count;
    iTotal += usable;
  }
  if (!items.length) return null;
  const positions = new Float32Array(vTotal * 3);
  const indices = new Uint32Array(iTotal);
  let vOff = 0;
  let iOff = 0;
  for (const it of items) {
    const { pos, idx, count, matrix } = it;
    const e = matrix.elements;
    const arr = pos.array;
    const stride = pos.itemSize;
    for (let i = 0; i < pos.count; i++) {
      const x = arr[i * stride];
      const y = arr[i * stride + 1];
      const z = arr[i * stride + 2];
      const o = (vOff + i) * 3;
      positions[o] = e[0] * x + e[4] * y + e[8] * z + e[12];
      positions[o + 1] = e[1] * x + e[5] * y + e[9] * z + e[13];
      positions[o + 2] = e[2] * x + e[6] * y + e[10] * z + e[14];
    }
    if (idx) {
      const ia = idx.array;
      for (let i = 0; i < count; i++) indices[iOff + i] = vOff + ia[i];
    } else {
      for (let i = 0; i < count; i++) indices[iOff + i] = vOff + i;
    }
    vOff += pos.count;
    iOff += count;
  }
  const out = new BufferGeometry();
  out.setAttribute('position', new BufferAttribute(positions, 3));
  out.setIndex(new BufferAttribute(indices, 1));
  return out;
}

export class FxLayer {
  constructor({ renderer, camera }) {
    this.renderer = renderer;
    this.camera = camera;
    this.scene = new Scene();
    // 特效层离屏目标开启 2x MSAA：光束/鱼雷/爆炸等细线直接画进 RT，避免合成回主画面后
    // 边缘出现锯齿；不用 4x 是因为半浮点全分辨率 RT 的 4x 多重采样在战斗帧里开销明显。
    this.rt = new RenderTarget(1, 1, { type: HalfFloatType, samples: 2 });
    this._proxies = [];
    this._instProxies = [];
    this._sphereProxies = [];
    this._sphereGeo = new SphereGeometry(1, 32, 16);
    this._depthOnly = new MeshBasicMaterial({ colorWrite: false });

    const fxTex = texture(this.rt.texture);
    // 收紧 bloom 半径/强度：保留发光扩散，但减少光束细线被糊成一片的模糊感
    this.bloomNode = bloom(fxTex, 0.50, 0.20, 0.80);
    const material = new NodeMaterial();
    material.fragmentNode = vec4(
      workingToColorSpace(fxTex.add(this.bloomNode).rgb, SRGBColorSpace).rgb,
      1,
    );
    material.transparent = true;
    material.blending = CustomBlending;
    material.blendEquation = AddEquation;
    material.blendSrc = OneFactor;
    material.blendDst = OneFactor;
    // 只加颜色，不动画布 alpha
    material.blendSrcAlpha = ZeroFactor;
    material.blendDstAlpha = OneFactor;
    material.depthTest = false;
    material.depthWrite = false;
    this.quad = new QuadMesh(material);
  }

  /**
   * 把舰体/站点的所有不透明网格合并成一份只写深度的代理，让特效能被舰体正确遮挡。
   * 每个 root 只占 1 次 draw call；permanent=true 的代理不会被 clearHullProxies 清掉。
   */
  addHullProxy(root, permanent = false) {
    const parts = [];
    const walk = (o) => {
      if (!o.visible) return;
      if (o.isMesh && o.geometry && writesDepth(o)) {
        parts.push({ geometry: o.geometry, matrix: localMatrixWithin(root, o) });
      }
      for (const c of o.children) walk(c);
    };
    walk(root);
    const geometry = mergePositionGeometry(parts);
    if (!geometry) return;
    const proxy = new Mesh(geometry, this._depthOnly);
    proxy.matrixAutoUpdate = false;
    proxy.frustumCulled = false;
    this.scene.add(proxy);
    this._proxies.push({ proxy, source: root, root, permanent });
    this._proxySet = null;
  }

  /** 移除某艘舰体对应的深度代理（运行时卸载战役舰时用） */
  removeHullProxy(root) {
    const keep = [];
    for (const p of this._proxies) {
      if (p.root === root) {
        this.scene.remove(p.proxy);
        p.proxy.geometry.dispose();
      } else keep.push(p);
    }
    this._proxies = keep;
    this._proxySet = null;
  }

  /**
   * 实例化舰队（ShipInstancer）的深度代理：每个舰级批次把全部网格合并成一份几何，
   * 再用一个 InstancedMesh 跟随批次里的舰体组，整个舰级只占 1 次 draw call。
   */
  addInstancedBatchProxy(batch) {
    const parts = batch.entries.map((e) => ({ geometry: e.inst.geometry, matrix: e.local }));
    const geometry = mergePositionGeometry(parts);
    if (!geometry) return;
    const cap = Math.max(1, ...batch.entries.map((e) => e.inst.instanceMatrix?.count ?? 0));
    const proxy = new InstancedMesh(geometry, this._depthOnly, cap);
    proxy.instanceMatrix.setUsage(DynamicDrawUsage);
    proxy.matrixAutoUpdate = false;
    proxy.frustumCulled = false;
    proxy.visible = false;
    this.scene.add(proxy);
    this._instProxies.push({ proxy, batch, cap });
    this._proxySet = null;
  }

  /**
   * 天体（行星/恒星/卫星）的球形深度代理：单位球 × 半径。
   * 天体的地形区块是逐块摆到相机相对坐标里的，根节点始终在原点，
   * 所以球心必须由 centerFn 提供（相机相对坐标），不能用 root.matrixWorld。
   */
  addSphereProxy(root, radius, centerFn) {
    const proxy = new Mesh(this._sphereGeo, this._depthOnly);
    proxy.frustumCulled = false;
    this.scene.add(proxy);
    this._sphereProxies.push({ proxy, root, radius, centerFn: centerFn ?? null });
    this._proxySet = null;
  }

  /** 切换玩家舰船时丢弃旧的玩家舰体深度代理（保留 AI 舰/站点） */
  clearHullProxies() {
    const keep = [];
    for (const p of this._proxies) {
      if (p.permanent) keep.push(p);
      else {
        this.scene.remove(p.proxy);
        p.proxy.geometry.dispose();
      }
    }
    this._proxies.length = 0;
    for (const p of keep) this._proxies.push(p);
    this._proxySet = null;
  }

  /** 所有代理（用于 hasActiveContent 排除） */
  _proxySetOf() {
    const set = this._proxySet ?? (this._proxySet = new Set());
    const total = this._proxies.length + this._instProxies.length + this._sphereProxies.length;
    if (set.size !== total) {
      set.clear();
      for (const p of this._proxies) set.add(p.proxy);
      for (const p of this._instProxies) set.add(p.proxy);
      for (const p of this._sphereProxies) set.add(p.proxy);
    }
    return set;
  }

  /** 特效场景里是否有「看得见」的内容（深度代理不算）；没有就整帧跳过 bloom 合成 */
  hasActiveContent() {
    const proxySet = this._proxySetOf();
    const cam = this.camera;
    if (!cam) {
      const visitAny = (o) => {
        if (!o.visible) return false;
        if ((o.isMesh || o.isSprite || o.isPoints || o.isLine) && !proxySet.has(o)) return true;
        for (const c of o.children) if (visitAny(c)) return true;
        return false;
      };
      for (const c of this.scene.children) if (!proxySet.has(c) && visitAny(c)) return true;
      return false;
    }
    cam.updateMatrixWorld();
    _projScreen.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    _frustum.setFromProjectionMatrix(_projScreen);
    const visit = (o) => {
      if (!o.visible) return false;
      if (proxySet.has(o)) return false;
      if (o.isInstancedMesh) {
        // 实例化特效（脉冲弹等）按有内容处理，保守不跳过
        if (o.count > 0) return true;
      } else if (o.isMesh || o.isSprite || o.isPoints || o.isLine) {
        o.updateWorldMatrix(true, false);
        if (o.isSprite) {
          const e = o.matrixWorld.elements;
          const sx = Math.hypot(e[0], e[1], e[2]);
          const sy = Math.hypot(e[4], e[5], e[6]);
          _sphere.center.set(e[12], e[13], e[14]);
          _sphere.radius = Math.max(1, sx, sy);
        } else {
          const g = o.geometry;
          if (!g) return false;
          if (!g.boundingSphere) g.computeBoundingSphere();
          const bs = g.boundingSphere;
          if (!bs) return true;
          _sphere.copy(bs).applyMatrix4(o.matrixWorld);
          if (!Number.isFinite(_sphere.radius)) return true;
        }
        const d = _sphere.center.length();
        if (d - _sphere.radius > FX_NEAR_DIST) return false;
        if (_sphere.radius > 0 && !_frustum.intersectsSphere(_sphere)) return false;
        return true;
      }
      for (const c of o.children) if (visit(c)) return true;
      return false;
    };
    for (const c of this.scene.children) {
      if (proxySet.has(c)) continue;
      if (visit(c)) return true;
    }
    return false;
  }

  /** 把代理的矩阵/可见性同步到源对象（主场景已先渲染，矩阵是最新的） */
  _syncProxies() {
    for (const p of this._proxies) {
      p.proxy.matrix.copy(p.source.matrixWorld);
      const e = p.source.matrixWorld.elements;
      const tx = e[12], ty = e[13], tz = e[14];
      p.proxy.visible = visibleInChain(p.source, p.root)
        && (tx * tx + ty * ty + tz * tz <= FX_NEAR_DIST2);
    }
    for (const p of this._instProxies) {
      const proxy = p.proxy;
      const dstArr = proxy.instanceMatrix.array;
      const cap = Math.min(p.cap, Math.floor(dstArr.length / 16));
      const ships = p.batch?.ships ?? [];
      let k = 0;
      for (const s of ships) {
        if (k >= cap) break;
        const grp = s?.group;
        if (!grp || !grp.visible) continue;
        const e = grp.matrixWorld.elements;
        const tx = e[12], ty = e[13], tz = e[14];
        if (tx * tx + ty * ty + tz * tz > FX_NEAR_DIST2) continue;
        if (!visibleInChain(grp, grp)) continue;
        const o = k * 16;
        for (let j = 0; j < 16; j++) dstArr[o + j] = e[j];
        k++;
      }
      proxy.count = k;
      proxy.visible = k > 0;
      if (k > 0) proxy.instanceMatrix.needsUpdate = true;
    }
    for (const p of this._sphereProxies) {
      const c = p.centerFn?.();
      p.proxy.visible = p.root.visible && !!c;
      if (!c) continue;
      p.proxy.position.set(c[0], c[1], c[2]);
      p.proxy.scale.setScalar(p.radius);
    }
  }

  /** 主画面渲染之后调用 */
  render() {
    const r = this.renderer;
    const size = r.getDrawingBufferSize(_size);
    if (size.x !== this.rt.width || size.y !== this.rt.height) this.rt.setSize(size.x, size.y);
    // 光束屏幕空间保底：始终与实际绘制缓冲 / 相机 fov 同步
    setBeamView(size.y, this.camera.fov);
    this._syncProxies();

    r.setRenderTarget(this.rt);
    r.render(this.scene, this.camera);
    r.setRenderTarget(null);

    const toneMapping = r.toneMapping;
    const outputColorSpace = r.outputColorSpace;
    const autoClear = r.autoClear;
    r.toneMapping = NoToneMapping;
    r.outputColorSpace = ColorManagement.workingColorSpace;
    r.autoClear = false;
    this.quad.render(r);
    r.toneMapping = toneMapping;
    r.outputColorSpace = outputColorSpace;
    r.autoClear = autoClear;
  }
}
