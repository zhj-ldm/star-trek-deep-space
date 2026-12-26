// 主线程侧地形预烘焙调度：每颗可地形行星只烘一次（缓存到 profile.__terrainMap）。
import { installTerrainMap, terrainMapOf, isTerrainEnabled } from '../../shared/planet/terrain.js';
import { maxTerrainHeightFor } from '../../shared/planet/terrainScale.js';

const pending = new Map();     // key -> Promise
let worker = null;
let seq = 0;
const jobs = new Map();        // id -> {resolve, reject}

function ensureWorker() {
  if (worker) return worker;
  worker = new Worker(new URL('./terrainBakeWorker.js', import.meta.url), { type: 'module' });
  worker.onmessage = (e) => {
    const d = e.data || {};
    const job = jobs.get(d.id);
    if (!job) return;
    jobs.delete(d.id);
    if (d.ok) job.resolve(d);
    else job.reject(new Error(d.error || 'terrain bake failed'));
  };
  worker.onerror = (e) => {
    console.warn('TERRAIN_BAKE_WORKER_ERR', e?.message || e);
    for (const job of jobs.values()) job.reject(new Error(e?.message || 'terrain bake worker error'));
    jobs.clear();
    try { worker.terminate(); } catch { /* 忽略 */ }
    worker = null;
  };
  return worker;
}

/** 该星球的地形最大高度（米）：与 terrainScale 共用同一口径（地球/类地约 15 km）。 */
export function terrainMaxHeightOf(prof) {
  return maxTerrainHeightFor(prof);
}

/** 主线程侧烘焙（Worker 不可用时的兜底） */
async function bakeOnMainThread(key, prof, blob, maxH, seed) {
  const SRC_W = 1024, SRC_H = 512;
  let bmp;
  try { bmp = await createImageBitmap(blob, { resizeWidth: SRC_W, resizeHeight: SRC_H, resizeQuality: 'medium' }); }
  catch { bmp = await createImageBitmap(blob); }
  const cv = document.createElement('canvas');
  cv.width = SRC_W; cv.height = SRC_H;
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0, SRC_W, SRC_H);
  if (bmp.close) bmp.close();
  const img = ctx.getImageData(0, 0, SRC_W, SRC_H);
  const { buildTerrainMap } = await import('../../shared/planet/terrainBake.js');
  const map = buildTerrainMap({ pixels: img.data, iw: SRC_W, ih: SRC_H, W: 2048, H: 1024, maxH, seed });
  map.key = key;
  return { map, ms: 0 };
}

async function bakeAsync(key, prof) {
  if (!prof?.terrainable) return null;
  const url = prof.textures?.global;
  if (!url) return null;
  const tAll = performance.now();
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`HTTP ${resp.status} ${url}`);
  const blob = await resp.blob();
  const maxH = terrainMaxHeightOf(prof);
  let h = 2166136261 >>> 0;
  for (let i = 0; i < key.length; i++) { h ^= key.charCodeAt(i); h = Math.imul(h, 16777619); }
  const seed = h % 100000;
  let result;
  try {
    const w = ensureWorker();
    const id = ++seq;
    result = await new Promise((resolve, reject) => {
      jobs.set(id, { resolve, reject });
      w.postMessage({ id, key, blob, W: 2048, H: 1024, maxH, seed });
    });
  } catch (e) {
    console.warn('TERRAIN_BAKE_FALLBACK ' + key + ' :: ' + (e?.message || e));
    result = await bakeOnMainThread(key, prof, blob, maxH, seed);
  }
  const tm = installTerrainMap(prof, result.map);
  if (tm && result.map.stats) {
    tm.stats = result.map.stats;
    tm.bakedMs = Math.round(performance.now() - tAll);
    tm.workerMs = result.ms ?? 0;
  }
  return tm;
}

/** 确保某颗行星的烘焙高度图已安装到 profile 上（幂等；并发调用共用同一个 Promise）。 */
export function ensurePlanetTerrainMap(key, prof) {
  if (!isTerrainEnabled()) return Promise.resolve(null);
  if (!prof?.terrainable) return Promise.resolve(null);
  if (terrainMapOf(prof)) return Promise.resolve(terrainMapOf(prof));
  if (pending.has(key)) return pending.get(key);
  const p = bakeAsync(key, prof)
    .catch((e) => {
      console.warn('TERRAIN_BAKE_FAIL ' + key + ' :: ' + (e?.message || e));
      return null;
    })
    .finally(() => { pending.delete(key); });
  pending.set(key, p);
  return p;
}

export function isTerrainableProfile(prof) {
  return !!prof?.terrainable;
}
