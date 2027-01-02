// 全局贴图烘焙：在模型/行星贴图首次上传 GPU 之前，用 createImageBitmap 做高质量降采样，
// 直接替换同一个 Texture 源的图像数据（材质/TSL 节点/着色器绑定保持同一个 Texture 对象，完全不需要改材质）。
//
// 规则（不损观感）：
//   - 最长边 > 4096（比如 8192×4096 的星球 8K 贴图）→ 降到最长边 4096（4K）
//   - 2048 < 最长边 ≤ 4096（比如 3292 宽的空间站 PBR 贴图）→ 降到最长边 2048
//   - 最长边 ≤ 2048：保持原样（近景舰体贴图、地面 4K 细节贴图不降）
//   - 跳过：渲染目标、数据/压缩/深度/视频贴图、程序化 Canvas 贴图、没有可绘制图像的贴图
// 注意：只能在贴图第一次被渲染上传之前调用（loadShip / loadShipInterior / loadSharedTexture 阶段），
// 上传之后再改尺寸会与已分配的 GPU 纹理尺寸不一致。

const MAX_EDGE_HUGE = 4096;
const MAX_EDGE_LARGE = 2048;

function isDrawableImage(img) {
  if (!img) return false;
  if (typeof ImageBitmap !== 'undefined' && img instanceof ImageBitmap) return true;
  if (typeof HTMLImageElement !== 'undefined' && img instanceof HTMLImageElement) return true;
  if (typeof HTMLCanvasElement !== 'undefined' && img instanceof HTMLCanvasElement) return true;
  if (typeof OffscreenCanvas !== 'undefined' && img instanceof OffscreenCanvas) return true;
  if (typeof ImageData !== 'undefined' && img instanceof ImageData) return true;
  return false;
}

function skipTexture(tex) {
  if (!tex || !tex.isTexture) return true;
  if (tex.isRenderTargetTexture || tex.isDepthTexture || tex.isCompressedTexture) return true;
  if (tex.isDataTexture || tex.isDataArrayTexture || tex.isData3DTexture) return true;
  if (tex.isVideoTexture || tex.isFramebufferTexture) return true;
  if (tex.isCanvasTexture) return true;   // 程序化画布贴图保持原样（尺寸本来可控）
  if (!tex.source || !tex.source.data) return true;
  return false;
}

function targetSizeOf(w, h, huge = MAX_EDGE_HUGE, large = MAX_EDGE_LARGE) {
  const m = Math.max(w, h);
  if (m > huge) {
    const s = huge / m;
    return [Math.max(1, Math.round(w * s)), Math.max(1, Math.round(h * s))];
  }
  if (m > large) {
    const s = large / m;
    return [Math.max(1, Math.round(w * s)), Math.max(1, Math.round(h * s))];
  }
  return null;
}

/** 把单张 Texture 降采样（原地替换 source.data，保持 Texture 全部参数与原引用不变） */
export async function downscaleTexture(tex, opts = {}) {
  if (skipTexture(tex)) return false;
  const img = tex.source.data;
  const w = img.width || img.videoWidth || 0;
  const h = img.height || img.videoHeight || 0;
  if (!(w > 0 && h > 0)) return false;
  const tgt = targetSizeOf(w, h, opts.huge, opts.large);
  if (!tgt || !isDrawableImage(img)) return false;
  const bmp = await createImageBitmap(img, {
    resizeWidth: tgt[0],
    resizeHeight: tgt[1],
    resizeQuality: 'high',
    colorSpaceConversion: 'none',
    premultiplyAlpha: 'none',
  });
  const old = img;
  tex.source.data = bmp;
  tex.needsUpdate = true;
  if (typeof old?.close === 'function') { try { old.close(); } catch { /* 忽略 */ } }
  return { from: [w, h], to: [tgt[0], tgt[1]], savedBytes: (w * h - tgt[0] * tgt[1]) * 4 };
}

/** 收集某个对象（含子树）里所有材质引用到的贴图 */
export function collectObjectTextures(root) {
  const out = new Set();
  const seenMats = new Set();
  const scanMat = (mat) => {
    if (!mat || seenMats.has(mat)) return;
    seenMats.add(mat);
    for (const key of Object.keys(mat)) {
      const v = mat[key];
      if (v && v.isTexture) out.add(v);
      else if (Array.isArray(v)) {
        for (const it of v) if (it && it.isTexture) out.add(it);
      }
    }
    // 节点材质（TSL）把贴图节点放在着色器节点属性上：沿 value 找到裸 Texture 的情况
    if (mat.uniforms && typeof mat.uniforms === 'object') {
      for (const key of Object.keys(mat.uniforms)) {
        const v = mat.uniforms[key]?.value;
        if (v && v.isTexture) out.add(v);
      }
    }
  };
  if (!root) return out;
  const visit = (o) => {
    if (!o) return;
    if (o.material) {
      if (Array.isArray(o.material)) for (const m of o.material) scanMat(m);
      else scanMat(o.material);
    }
    for (const c of o.children || []) visit(c);
  };
  visit(root);
  return out;
}

/**
 * 对对象子树里的贴图做批量降采样（必须在模型挂进场景、首次渲染之前调用）。
 * @returns {Promise<{scanned:number, baked:number, beforeMB:number, afterMB:number, savedMB:number, ms:number}>}
 */
export async function bakeObjectTextures(root, opts = {}) {
  const t0 = performance.now();
  const set = collectObjectTextures(root);
  let before = 0, after = 0, baked = 0;
  for (const tex of set) {
    if (skipTexture(tex)) continue;
    const img = tex.source.data;
    const w = img.width || 0, h = img.height || 0;
    if (!(w > 0 && h > 0)) continue;
    const tgt = targetSizeOf(w, h, opts.huge, opts.large);
    const bytes = w * h * 4;
    before += bytes;
    if (!tgt) { after += bytes; continue; }
    try {
      const r = await downscaleTexture(tex, opts);
      if (r) { baked++; after += r.to[0] * r.to[1] * 4; }
      else after += bytes;
    } catch (e) {
      after += bytes;
      console.warn('TEXTURE_BAKE_FAIL ' + w + 'x' + h + ' :: ' + (e?.message || e));
    }
  }
  const stat = {
    scanned: set.size, baked,
    beforeMB: +(before / 1048576).toFixed(1),
    afterMB: +(after / 1048576).toFixed(1),
    savedMB: +((before - after) / 1048576).toFixed(1),
    ms: Math.round(performance.now() - t0),
  };
  if (opts.log) console.log('TEXTURE_BAKE_OBJ ' + JSON.stringify(stat));
  return stat;
}
