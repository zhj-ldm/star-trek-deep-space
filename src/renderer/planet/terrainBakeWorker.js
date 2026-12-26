// 预烘焙 Worker：解码星球全球贴图 → 缩到 1024×512 → 算陆海掩码/高度图（不阻塞主线程）
import { buildTerrainMap } from '../../shared/planet/terrainBake.js';

const SRC_W = 1024, SRC_H = 512;

self.onmessage = async (e) => {
  const { id, key, blob, W = 2048, H = 1024, maxH = 15000, seed = 0 } = e.data || {};
  try {
    if (!blob) throw new Error('no image blob');
    let bmp;
    try {
      bmp = await createImageBitmap(blob, { resizeWidth: SRC_W, resizeHeight: SRC_H, resizeQuality: 'medium' });
    } catch {
      bmp = await createImageBitmap(blob);
    }
    const cv = new OffscreenCanvas(SRC_W, SRC_H);
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bmp, 0, 0, SRC_W, SRC_H);
    if (bmp.close) bmp.close();
    const img = ctx.getImageData(0, 0, SRC_W, SRC_H);
    const t0 = performance.now();
    const map = buildTerrainMap({ pixels: img.data, iw: SRC_W, ih: SRC_H, W, H, maxH, seed });
    map.key = key;
    const ms = Math.round(performance.now() - t0);
    self.postMessage({ id, ok: true, map, ms }, [map.data.buffer]);
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err?.stack || err) });
  }
};
