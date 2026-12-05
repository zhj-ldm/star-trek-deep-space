// 武器特效叠加层：特效单独渲染到 HalfFloat 目标 -> bloom -> 加色合成回主画面。
// 这样光束 / 鱼雷的观感与 phaser-demo（NoToneMapping + UnrealBloomPass + OutputPass）一致，
// 又不改动主场景自己的 ACES 色调映射。
import {
  Scene, RenderTarget, HalfFloatType, Mesh, MeshBasicMaterial, ColorManagement,
  NoToneMapping, SRGBColorSpace, CustomBlending, AddEquation, OneFactor, ZeroFactor,
  Vector2,
} from 'three';
import { QuadMesh, NodeMaterial } from 'three/webgpu';
import { texture, vec4, workingToColorSpace } from 'three/tsl';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';

const _size = new Vector2();

export class FxLayer {
  constructor({ renderer, camera }) {
    this.renderer = renderer;
    this.camera = camera;
    this.scene = new Scene();
    this.rt = new RenderTarget(1, 1, { type: HalfFloatType });
    this._proxies = [];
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

  /** 把舰体网格复制成只写深度的代理，让特效能被舰体正确遮挡 */
  addHullProxy(root) {
    const walk = (o) => {
      if (!o.visible) return;
      if (o.isMesh) {
        const proxy = new Mesh(o.geometry, this._depthOnly);
        proxy.matrixAutoUpdate = false;
        proxy.frustumCulled = false;
        this.scene.add(proxy);
        this._proxies.push({ proxy, source: o });
      }
      for (const c of o.children) walk(c);
    };
    walk(root);
  }

  /** 切换玩家舰船时丢弃旧的舰体深度代理 */
  clearHullProxies() {
    for (const p of this._proxies) this.scene.remove(p.proxy);
    this._proxies.length = 0;
  }

  /** 特效场景里是否有任何可见内容（深度代理不算）；没有就整帧跳过 bloom 合成 */
  hasActiveContent() {
    const proxySet = this._proxySet ?? (this._proxySet = new Set());
    if (proxySet.size !== this._proxies.length) {
      proxySet.clear();
      for (const p of this._proxies) proxySet.add(p.proxy);
    }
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

  /** 主画面渲染之后调用 */
  render() {
    const r = this.renderer;
    const size = r.getDrawingBufferSize(_size);
    if (size.x !== this.rt.width || size.y !== this.rt.height) this.rt.setSize(size.x, size.y);
    for (const p of this._proxies) p.proxy.matrix.copy(p.source.matrixWorld);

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
