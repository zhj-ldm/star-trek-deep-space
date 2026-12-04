// 船头轴向自动探测（纯函数，渲染层与 Node 验收脚本共用同一份逻辑）
//
// 原理：企业号 D 俯视时一端是连续的大碟形主体（船头），另一端是被空隙分开的
// 双短舱（船尾）。对两端外侧 15% 的切片沿横向做占据分箱，统计"连续段数(runs)"：
//   船头端 runs≈1（连续），船尾端 runs≈2~3（双短舱分离）。
// 结合填充率与横向宽度打分，选取与更连续/更饱满一端对应方向作为 noseAxis。

const AXES = ['x', 'y', 'z'];

function runsOf(occupied, maxGapBins = 2) {
  let runs = 0;
  let gap = 0;
  let started = false;
  for (let i = 0; i < occupied.length; i++) {
    if (occupied[i]) {
      if (!started || gap > maxGapBins) runs++;
      started = true;
      gap = 0;
    } else if (started) {
      gap++;
    }
  }
  return runs;
}

function endStats(points, bbox, axisKey, sign, fraction = 0.15, bins = 48) {
  const k = AXES.indexOf(axisKey);
  const lo = bbox.min[k], hi = bbox.max[k];
  const span = hi - lo;
  const sliceDepth = span * fraction;
  const latKey = axisKey === 'z' ? 'x' : 'z';
  const li = AXES.indexOf(latKey);

  const sel = [];
  for (const p of points) {
    const v = p[axisKey] ?? p[k];
    const d = sign > 0 ? hi - v : v - lo;
    if (d <= sliceDepth) sel.push(p);
  }
  if (!sel.length) return { runs: 99, fill: 0, lateralExtent: 0, count: 0 };

  let lmin = Infinity, lmax = -Infinity;
  for (const p of sel) {
    const lv = p[latKey] ?? p[li];
    if (lv < lmin) lmin = lv;
    if (lv > lmax) lmax = lv;
  }
  const occ = new Array(bins).fill(false);
  for (const p of sel) {
    const lv = p[latKey] ?? p[li];
    let b = Math.floor(((lv - lmin) / Math.max(lmax - lmin, 1e-9)) * bins);
    if (b < 0) b = 0;
    if (b >= bins) b = bins - 1;
    occ[b] = true;
  }
  const runs = runsOf(occ, 2);
  const fill = occ.filter(Boolean).length / bins;
  return {
    runs,
    fill,
    lateralExtent: lmax - lmin,
    count: sel.length,
    spanRatio: span > 0 ? (lmax - lmin) / span : 0,
  };
}

/**
 * @param {Array<{x:number,y:number,z:number}>} points 模型空间顶点（可抽样）
 * @param {{min:number[],max:number[]}} bbox 模型空间包围盒
 * @returns {{axis:'+X'|'-X'|'+Z'|'-Z', axisKey:string, sign:number, confidence:number, detail:any}}
 */
export function detectNoseAxis(points, bbox) {
  const size = [bbox.max[0] - bbox.min[0], bbox.max[1] - bbox.min[1], bbox.max[2] - bbox.min[2]];
  // 长度轴：水平两轴中较长的（X 或 Z）。若二者接近（<5%），取整体最长轴。
  let axisKey = size[0] >= size[2] ? 'x' : 'z';
  if (Math.abs(size[0] - size[2]) / Math.max(size[0], size[2]) < 0.05) {
    axisKey = size[0] >= size[2] ? 'x' : 'z';
  }
  const k = AXES.indexOf(axisKey);
  if (size[k] < size[1]) {
    // 极端情况：竖直轴最长，仍使用水平较长轴，避免把"高度"当船长
    axisKey = size[0] >= size[2] ? 'x' : 'z';
  }

  const shallow = endStats(points, bbox, axisKey, +1, 0.06);
  const deepPlus = endStats(points, bbox, axisKey, +1, 0.30);
  const shallowM = endStats(points, bbox, axisKey, -1, 0.06);
  const deepMinus = endStats(points, bbox, axisKey, -1, 0.30);

  const maxW = Math.max(deepPlus.lateralExtent, deepMinus.lateralExtent, 1e-9);
  // 打分：浅层连续段数（碟形端=1，双短舱端=2~3）权重最高；
  // 其次为深层横向宽度（碟形端更宽）与浅层填充率（碟形端更连续）。
  const score = (sh, dp) =>
    2.0 * (sh.runs <= 1 ? 1 : 0)
    + 1.2 * (dp.lateralExtent / maxW)
    + 0.8 * sh.fill
    + 0.6 * (sh.lateralExtent / maxW);

  const sp = score(shallow, deepPlus);
  const sm = score(shallowM, deepMinus);
  const sign = sp >= sm ? +1 : -1;
  const diff = Math.abs(sp - sm);
  const confidence = diff / Math.max(Math.abs(sp), Math.abs(sm), 1e-6);

  return {
    axis: `${sign > 0 ? '+' : '-'}${axisKey.toUpperCase()}`,
    axisKey,
    sign,
    confidence: Math.min(1, confidence * 1.5),
    detail: {
      plus: { ...shallow, deepLateralExtent: deepPlus.lateralExtent },
      minus: { ...shallowM, deepLateralExtent: deepMinus.lateralExtent },
      scorePlus: sp,
      scoreMinus: sm,
    },
  };
}

/**
 * 把模型空间向量（noseAxis）映射到"船体局部 +Z 为船头"的旋转角度（绕 Y 轴）。
 * - +Z -> 0, +X -> -90°(即绕Y轴 +90° 把 +X 转到 +Z), -Z -> 180°, -X -> +90°
 */
export function noseAxisToYaw(noseAxis) {
  switch (noseAxis) {
    case '+Z': return 0;
    case '-Z': return Math.PI;
    case '+X': return -Math.PI / 2;
    case '-X': return Math.PI / 2;
    default: throw new Error(`未知 noseAxis: ${noseAxis}`);
  }
}
