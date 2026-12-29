// 战斗武器特效层：相位炮 / 鱼雷 / 脉冲弹 / 爆炸统一在独立场景里画到离屏 RT，
// 再自己套一层 bloom 后加法合成到主画面。
// 这样光束 / 鱼雷的观感与 phaser-demo（NoToneMapping + UnrealBloomPass + OutputPass）一致，
// 又不改动主场景自己的 ACES 色调映射。
import {
  Scene, RenderTarget, HalfFloatType, ColorManagement,
  NoToneMapping, SRGBColorSpace, CustomBlending, AddEquation, OneFactor, ZeroFactor,
  Vector2, Frustum, Matrix4, Sphere,
} from 'three';
import { QuadMesh, NodeMaterial } from 'three/webgpu';
import { texture, vec4, workingToColorSpace } from 'three/tsl';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { setBeamView } from './phaserBeam.js';

const _size = new Vector2();
// 特效层的有效距离（相机相对坐标，米）。主场景坐标以相机为原点：
// 远处（其他星球/星系）的 AI 交战特效既看不见，也不该让整层 bloom 每帧重画。
const FX_NEAR_DIST = 6e5;
const _frustum = new Frustum();
const _projScreen = new Matrix4();
const _sphere = new Sphere();

export class FxLayer {
  constructor({ renderer, camera }) {
    this.renderer = renderer;
    this.camera = camera;
    this.scene = new Scene();
    // 特效层离屏目标开启 2x MSAA：光束/鱼雷/爆炸等细线直接画进 RT，避免合成回主画面后
    // 边缘出现锯齿；不用 4x 是因为半浮点全分辨率 RT 的 4x 多重采样在战斗帧里开销明显。
    this.rt = new RenderTarget(1, 1, { type: HalfFloatType, samples: 2 });
    // 主场景 scenePass 的真实深度纹理：先把深度拷进特效 RT 的深度缓冲，
    // 特效再按正常 depthTest 绘制 → 主场景里所有物体自动遮挡所有武器特效，
    // 不再需要手工维护舰船/星球深度代理。
    this._depthCopyQuad = null;
    this._depthCopyMaterial = null;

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
   * 绑定主画面 scenePass 的深度纹理。传 null 时退回“只用特效自身深度”的直出模式。
   * 深度值直接从主画面硬件深度原样拷入特效 RT，因此透视矩阵、反向深度约定完全一致。
   */
  setMainDepth(depthTexture) {
    if (!depthTexture) {
      if (this._depthCopyMaterial) this._depthCopyMaterial.dispose();
      this._depthCopyMaterial = null;
      this._depthCopyQuad = null;
      return;
    }
    if (this._depthCopyQuad && this._mainDepth === depthTexture) return;
    if (this._depthCopyMaterial) this._depthCopyMaterial.dispose();
    this._mainDepth = depthTexture;
    const material = new NodeMaterial();
    material.fragmentNode = vec4(0, 0, 0, 0);
    material.colorWrite = false;
    material.depthNode = texture(depthTexture);
    material.depthTest = false;
    material.depthWrite = true;
    material.toneMapped = false;
    this._depthCopyMaterial = material;
    this._depthCopyQuad = new QuadMesh(material);
  }

  /** 特效场景里是否有「看得见」的内容；没有就整帧跳过 bloom 合成 */
  hasActiveContent() {
    const cam = this.camera;
    if (!cam) {
      const visitAny = (o) => {
        if (!o.visible) return false;
        if (o.isMesh || o.isSprite || o.isPoints || o.isLine) return true;
        for (const c of o.children) if (visitAny(c)) return true;
        return false;
      };
      for (const c of this.scene.children) if (visitAny(c)) return true;
      return false;
    }
    cam.updateMatrixWorld();
    _projScreen.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    _frustum.setFromProjectionMatrix(_projScreen);
    const visit = (o) => {
      if (!o.visible) return false;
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
        // 实例化 Sprite（烟柱粒子等）：多个实例在着色器里偏移/放大，矩阵包围球只覆盖原点附近，
        // 不能拿它做视锥剔除（烟柱根部在屏幕外但烟飘在屏幕内时会被误判成没内容→整层跳过不渲染）
        if (o.isSprite && o.count > 1) return true;
        if (_sphere.radius > 0 && !_frustum.intersectsSphere(_sphere)) return false;
        return true;
      }
      for (const c of o.children) if (visit(c)) return true;
      return false;
    };
    for (const c of this.scene.children) if (visit(c)) return true;
    return false;
  }

  /** 主画面渲染之后调用 */
  render() {
    const r = this.renderer;
    const size = r.getDrawingBufferSize(_size);
    if (size.x !== this.rt.width || size.y !== this.rt.height) this.rt.setSize(size.x, size.y);
    // 光束屏幕空间保底：始终与实际绘制缓冲 / 相机 fov 同步
    setBeamView(size.y, this.camera.fov);

    const prevAutoClear = r.autoClear;
    r.autoClear = false;
    r.setRenderTarget(this.rt);
    if (this._depthCopyQuad) {
      // 只清颜色；深度缓冲由全屏四边形写入主画面真实深度（覆盖整张深度图）
      r.clear(true, false, false);
      this._depthCopyQuad.render(r);
    } else {
      r.clear(true, true, false);
    }
    r.render(this.scene, this.camera);
    r.setRenderTarget(null);
    r.autoClear = prevAutoClear;

    const toneMapping = r.toneMapping;
    const outputColorSpace = r.outputColorSpace;
    r.toneMapping = NoToneMapping;
    r.outputColorSpace = ColorManagement.workingColorSpace;
    r.autoClear = false;
    this.quad.render(r);
    r.toneMapping = toneMapping;
    r.outputColorSpace = outputColorSpace;
    r.autoClear = prevAutoClear;
  }
}
