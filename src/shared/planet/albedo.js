// 反照率均值归一化：贴图整体亮度对齐地球水平
//
// 六星系 104 张贴图实测平均亮度 0.30–0.78（均值 0.51），地球 0.39。
// 受光面显示的就是反照率本身（近景地表 / 远景轻量球都是），
// 均值偏高的贴图整颗就会偏白发亮 —— 近景与远景必须用同一个增益，
// 否则同一条轨道上"近看正常、飞远发白"。
//
// 只改整体亮度，不动贴图内容、色相和细节对比。
export const ALBEDO_REF = 0.39;

/**
 * 采样一张贴图（纹理的 image）的平均 sRGB 亮度，返回到地球水平所需的增益。
 * @param {CanvasImageSource & { width?: number, height?: number }} image
 * @returns {number} 0.55–1.6 的倍率；无法读取时返回 1（不做归一化）
 */
export function albedoGainOf(image) {
  try {
    const w = image?.width ?? 0;
    const h = image?.height ?? 0;
    if (!(w > 0 && h > 0)) return 1;
    const cv = document.createElement('canvas');
    cv.width = 64; cv.height = 32;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    if (!ctx) return 1;
    ctx.drawImage(image, 0, 0, 64, 32);
    const d = ctx.getImageData(0, 0, 64, 32).data;
    let sum = 0;
    for (let i = 0; i < d.length; i += 4) {
      sum += (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) / 255;
    }
    const mean = sum / (64 * 32);
    if (!(mean > 0.03)) return 1;
    return Math.max(0.55, Math.min(1.6, ALBEDO_REF / mean));
  } catch {
    return 1;   // 跨域/不可读的图像：放弃归一化，保持原贴图
  }
}
