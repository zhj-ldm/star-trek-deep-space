// 碎片 / 脱队燃烧舰的远景低模代理（通用顶点聚类，保留所有顶点属性）
// 大舰队战斗里原始高模单舰可达百万三角形；碎片飞出或远处燃烧舰在屏幕上只有几十像素，
// 继续用全模型会拖垮渲染。代理按源几何缓存，每帧限额异步构建，避免击毁瞬间同步聚类卡顿。
import { BufferGeometry, BufferAttribute } from 'three';

export const LOD_PROXY_MIN_TRIS = 4000;
const LOD_PROXY_TARGET_TRIS = 1800;
const _cache = new WeakMap();     // srcGeo -> proxyGeo | null
const _queue = [];
const _queued = new WeakSet();

export function triCountOf(geo) {
  const pos = geo?.getAttribute?.('position');
  if (!pos) return 0;
  const idx = geo.getIndex?.();
  return (idx ? idx.count : pos.count) / 3;
}

function buildProxy(geo) {
  const posAttr = geo?.getAttribute?.('position');
  if (!posAttr || posAttr.itemSize !== 3) return null;
  if (geo.morphAttributes && Object.keys(geo.morphAttributes).length) return null;
  if (geo.getAttribute('skinIndex') || geo.getAttribute('skinWeight')) return null;
  const triCount = triCountOf(geo);
  if (triCount < LOD_PROXY_MIN_TRIS) return null;
  for (const a of Object.values(geo.attributes)) {
    if (!a || a.isInterleavedBufferAttribute || !a.array || typeof a.array.length !== 'number') return null;
  }
  geo.computeBoundingBox();
  const bb = geo.boundingBox;
  if (!bb) return null;
  const minx = bb.min.x, miny = bb.min.y, minz = bb.min.z;
  const dim = Math.max(bb.max.x - minx, bb.max.y - miny, bb.max.z - minz);
  if (!(dim > 1e-9)) return null;

  const pa = posAttr.array;
  const vcount = posAttr.count;
  const srcIndex = geo.getIndex()?.array ?? null;
  const target = Math.max(250, Math.min(LOD_PROXY_TARGET_TRIS, Math.round(triCount / 10)));
  const R = 1024;
  let best = null;
  let f = Math.sqrt(1.2 / target);
  for (let iter = 0; iter < 4; iter++, f *= 1.4) {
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
    if (outTris > 0 && outTris <= target * 1.3) break;
  }
  if (!best || best.tris <= 0 || best.tris >= triCount * 0.85) return null;

  const g = new BufferGeometry();
  const kn = best.keep.length;
  for (const [name, a] of Object.entries(geo.attributes)) {
    const itemSize = a.itemSize;
    const src = a.array;
    const Arr = src.constructor;
    const dst = new Arr(kn * itemSize);
    const keep = best.keep;
    for (let k = 0; k < kn; k++) {
      const si = keep[k] * itemSize;
      const di = k * itemSize;
      for (let c = 0; c < itemSize; c++) dst[di + c] = src[si + c];
    }
    g.setAttribute(name, new BufferAttribute(dst, itemSize, a.normalized === true));
  }
  g.setIndex(best.outIdx);
  g.computeBoundingSphere();
  return g;
}

/** 取已构建代理；未构建则入队并返回 undefined。构建失败/不需要代理时会缓存 null。 */
export function getOrQueueLodProxy(geo) {
  if (!geo) return null;
  if (_cache.has(geo)) return _cache.get(geo);
  if (!_queued.has(geo)) {
    _queued.add(geo);
    _queue.push(geo);
  }
  return undefined;
}

/** 每帧在预算内构建一批代理（默认 4ms），避免一次性卡顿。 */
export function pumpLodProxyQueue(budgetMs = 4) {
  if (!_queue.length) return;
  const t0 = performance.now();
  while (_queue.length) {
    const geo = _queue[0];
    if (_cache.has(geo)) { _queue.shift(); continue; }
    const proxy = buildProxy(geo);
    _cache.set(geo, proxy);
    _queue.shift();
    if (performance.now() - t0 >= budgetMs) break;
  }
}
