// LOD 选择：cube-sphere 六叉树按"屏幕角尺寸"递归细分，输出待渲染区块列表。
// 纯函数，渲染层与 A7 验收共用（验收里只需记录 lod 数值）。
import { chunkOrigin, chunkSize, chunkCenterDir, chunkKey, FACES } from './cubesphere.js';
import { R_PLANET } from './constants.js';

const DEFAULTS = {
  maxLevel: 13,
  threshold: 0.7,    // 区块角尺寸 (size/dist) 阈值，越小越细
  maxChunks: 700,
  backfaceCull: true,
  // 整体预载：不做背面/地平线剔除，全球（含背阳面）一次选齐，近处仍细分到最细层级
  fullSphere: false,
  radius: R_PLANET,  // 天体半径：火星/月球等必须传自身半径，否则近地 LOD 会停在很粗的层级
};

/**
 * @param {number[]} camPos 相机世界坐标（行星固定系，米）
 * @param {number[]|null} camForward 相机前向（单位向量）
 * @param {object} opts
 * @returns {{chunks: Array, maxLevel: number, count: number}}
 */
export function selectChunks(camPos, camForward = null, opts = {}) {
  const cfg = { ...DEFAULTS, ...opts };
  const R = cfg.radius;
  const camR = Math.hypot(camPos[0], camPos[1], camPos[2]);
  const camAlt = camR - R;
  // 高空的可见地平线距离，用于快速剔除完全看不到的区块
  const horizon = camAlt > 0
    ? Math.sqrt(Math.max(0, camAlt * camAlt + 2 * R * camAlt))
    : 0;

  const leaves = [];
  const stack = [];
  for (let f = 0; f < FACES.length; f++) stack.push({ f, level: 0, ix: 0, iy: 0 });

  while (stack.length) {
    const node = stack.pop();
    const size = chunkSize(node.level, R);
    // 用区块中心（而不是角落 origin）计算距离，否则相机位于大区块内部时会被误判为"很远"，
    // 导致脚下的地形长期停在很粗的 LOD（曾出现 5 km 高度只选到 level 3 的问题）。
    const cd = chunkCenterDir(node.f, node.level, node.ix, node.iy);
    const cx = cd[0] * R, cy = cd[1] * R, cz = cd[2] * R;
    let dx = cx - camPos[0], dy = cy - camPos[1], dz = cz - camPos[2];
    const centerDist = Math.hypot(dx, dy, dz);
    // 最近点近似：中心距离减去半边长
    const dist = Math.max(centerDist - size * 0.5, 1);

    // 背面剔除：只剔除"整体远离且明显在身后"的区块。
    // 不能只看中心方向——相机贴地并沿切向看时，脚下的区块中心可能在身后，
    // 之前会因此把整个面剔除，拖动视角就露出蓝色/黑色圆洞。
    if (cfg.backfaceCull && !cfg.fullSphere && camForward) {
      const dot = (dx * camForward[0] + dy * camForward[1] + dz * camForward[2]) / Math.max(centerDist, 1);
      if (dot < -0.85 && dist > size * 1.5) continue;
    }
    // 地平线剔除：可见地表只在「相机到地平线的球面帽」内。
    // 用区块中心距离减去区块半径（半对角线 ≈ size*0.75）估算最近点：
    // 最近点都超过地平线距离 → 整块都在可见帽之外，无论区块大小都可剔除。
    // （旧写法只在 size < horizon 时生效，低空时细区块比地平线还大、整颗星球
    //   背面的粗区块又比地平线大得多 → 几乎不剔除，低空平白多画几百个区块。）
    if (!cfg.fullSphere && horizon > 0 && centerDist - size * 0.75 > horizon) continue;

    const ratio = size / dist;
    if (node.level < cfg.maxLevel && ratio > cfg.threshold) {
      const n = node.level + 1;
      stack.push({ f: node.f, level: n, ix: node.ix * 2, iy: node.iy * 2 });
      stack.push({ f: node.f, level: n, ix: node.ix * 2 + 1, iy: node.iy * 2 });
      stack.push({ f: node.f, level: n, ix: node.ix * 2, iy: node.iy * 2 + 1 });
      stack.push({ f: node.f, level: n, ix: node.ix * 2 + 1, iy: node.iy * 2 + 1 });
    } else {
      leaves.push({
        face: node.f, level: node.level, ix: node.ix, iy: node.iy,
        key: chunkKey(node.f, node.level, node.ix, node.iy),
        origin: chunkOrigin(node.f, node.level, node.ix, node.iy, R), size, dist, ratio,
        centerDir: cd,
      });
    }
  }

  // 超量时优先保留最"粗糙"的（避免卡顿）
  if (leaves.length > cfg.maxChunks) {
    leaves.sort((a, b) => b.ratio - a.ratio);
    leaves.length = cfg.maxChunks;
  }

  let maxLevel = 0;
  for (const c of leaves) maxLevel = Math.max(maxLevel, c.level);
  return { chunks: leaves, maxLevel, count: leaves.length };
}
