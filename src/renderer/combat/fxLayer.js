// 武器特效叠加层：特效单独渲染到 HalfFloat 目标 -> bloom -> 加色合成回主画面。
// 这样光束 / 鱼雷的观感与 phaser-demo（NoToneMapping + UnrealBloomPass + OutputPass）一致，
// 又不改动主场景自己的 ACES 色调映射。
import {
  Scene, RenderTarget, HalfFloatType, Mesh, MeshBasicMaterial, ColorManagement,
  NoToneMapping, SRGBColorSpace, CustomBlending, AddEquation, OneFactor, ZeroFactor,
  SphereGeometry, Vector2, InstancedMesh, DynamicDrawUsage,
} from 'three';
import { QuadMesh, NodeMaterial } from 'three/webgpu';
import { texture, vec4, workingToColorSpace } from 'three/tsl';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { setBeamView } from './phaserBeam.js';

const _size = new Vector2();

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

export class FxLayer {
  constructor({ renderer, camera }) {
    this.renderer = renderer;
    this.camera = camera;
    this.scene = new Scene();
    this.rt = new RenderTarget(1, 1, { type: HalfFloatType });
    this._proxies = [];
    this._instProxies = [];
    this._sphereProxies = [];
    this._sphereGeo = new SphereGeometry(1, 32, 16);
    this._depthOnly = new MeshBasicMaterial({ colorWrite: false });

    const fxTex = texture(this.rt.texture);
    this.bloomNode = bloom(fxTex, 0.55, 0.26, 0.80);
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
   * 把舰体网格复制成只写深度的代理，让特效能被舰体正确遮挡。
   * permanent=true 的代理（AI 舰/空间站）不会被 clearHullProxies 清掉。
   */
  addHullProxy(root, permanent = false) {
    const walk = (o) => {
      if (!o.visible) return;
      if (o.isMesh && o.geometry && writesDepth(o)) {
        const proxy = new Mesh(o.geometry, this._depthOnly);
        proxy.matrixAutoUpdate = false;
        proxy.frustumCulled = false;
        this.scene.add(proxy);
        this._proxies.push({ proxy, source: o, root, permanent });
      }
      for (const c of o.children) walk(c);
    };
    walk(root);
    this._proxySet = null;
  }

  /** 移除某艘舰体对应的深度代理（运行时卸载战役舰时用） */
  removeHullProxy(root) {
    const keep = [];
    for (const p of this._proxies) {
      if (p.root === root) this.scene.remove(p.proxy);
      else keep.push(p);
    }
    this._proxies = keep;
    this._proxySet = null;
  }

  /**
   * 实例化舰队（ShipInstancer）的深度代理：整批复制 instanceMatrix，
   * 一个代理覆盖所有同型舰，避免逐舰建代理。
   */
  addInstancedProxy(inst) {
    const proxy = new InstancedMesh(inst.geometry, this._depthOnly, inst.count);
    proxy.instanceMatrix.setUsage(DynamicDrawUsage);
    proxy.matrixAutoUpdate = false;
    proxy.frustumCulled = false;
    this.scene.add(proxy);
    this._instProxies.push({ proxy, source: inst });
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
      else this.scene.remove(p.proxy);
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

  /** 特效场景里是否有任何可见内容（深度代理不算）；没有就整帧跳过 bloom 合成 */
  hasActiveContent() {
    const proxySet = this._proxySetOf();
    const visit = (o) => {
      if (!o.visible) return false;
      if ((o.isMesh || o.isSprite || o.isPoints || o.isLine) && !proxySet.has(o)) return true;
      for (const c of o.children) if (visit(c)) return true;
      return false;
    };
    for (const c of this.scene.children) {
      if (!proxySet.has(c) && visit(c)) return true;
    }
    return false;
  }

  /** 把代理的矩阵/可见性同步到源对象（主场景已先渲染，矩阵是最新的） */
  _syncProxies() {
    for (const p of this._proxies) {
      p.proxy.matrix.copy(p.source.matrixWorld);
      p.proxy.visible = visibleInChain(p.source, p.root);
    }
    for (const p of this._instProxies) {
      const src = p.source;
      p.proxy.visible = src.visible && src.count > 0;
      if (p.proxy.instanceMatrix.array.length === src.instanceMatrix.array.length) {
        p.proxy.instanceMatrix.array.set(src.instanceMatrix.array);
        p.proxy.instanceMatrix.needsUpdate = true;
      }
      p.proxy.matrix.copy(src.matrixWorld);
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
