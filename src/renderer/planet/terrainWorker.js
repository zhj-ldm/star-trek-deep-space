// 地形区块生成 Worker：cube-sphere 区块 → 顶点/索引/法线/颜色（区块局部 f32，原点 f64 单独返回）
import { terrainHeight, terrainNormal, installTerrainMap, setTerrainEnabled, isTerrainEnabled } from '../../shared/planet/terrain.js';
import { faceDir } from '../../shared/planet/cubesphere.js';
import { getProfile, paletteColor } from '../../shared/planet/profiles.js';

// 诊断用：记录这个 worker 实际收到的高度图 / 生成过的区块数 / 最近一次错误
const installedMaps = new Set();
let builtCount = 0;
let lastError = '';

self.onmessage = (e) => {
  const msg = e.data || {};
  try {
    handleMessage(msg);
  } catch (err) {
    lastError = String(err?.stack || err);
    if (msg.sys) self.postMessage({ sys: msg.sys, id: msg.id, key: msg.key, error: lastError });
  }
};

function handleMessage(msg) {
  // 诊断探针：主线程「导出日志」时询问各 worker 状态（有没有地形开关/高度图、建了多少块、报过什么错）
  if (msg.type === 'diag') {
    self.postMessage({
      type: 'diagPong', id: msg.id,
      terrainEnabled: isTerrainEnabled(), maps: [...installedMaps], built: builtCount, lastError,
    });
    return;
  }
  // 地形总开关（开始界面设置；Worker 独立作用域，必须由主线程广播同步）
  // 处理完必须回 ack：主线程在收到 ack 之前不会把任何区块请求派给这个 worker（见 planetSystem._pickWorker）
  if (msg.type === 'terrainEnabled') {
    setTerrainEnabled(!!msg.enabled);
    self.postMessage({ type: 'stateAck', kind: 'enabled', enabled: !!msg.enabled });
    return;
  }
  // 预烘焙高度图注册/释放（主线程在 PlanetSystem.init 时广播一次）
  if (msg.type === 'terrainMap') {
    const prof = getProfile(msg.key);
    if (msg.map) { installTerrainMap(prof, msg.map); installedMaps.add(msg.key); }
    else if (prof?.__terrainMap?.key === msg.key) { delete prof.__terrainMap; installedMaps.delete(msg.key); }
    self.postMessage({ type: 'stateAck', kind: 'map', key: msg.key, ok: !!(msg.map && prof?.__terrainMap) });
    return;
  }
  const { sys, id, key, face, level, ix, iy, grid, uvTiles = 2500, uvOffsetU = 0, baseDrop = 0, skirtRatio = 0.06, planet = 'earth', lodThreshold = 0.5 } = msg;
  const prof = getProfile(planet);
  const R = prof.radius_m;
  const n = 2 ** level;
  const s0 = -1 + (2 * ix) / n;
  const s1 = -1 + (2 * (ix + 1)) / n;
  const t0 = -1 + (2 * iy) / n;
  const t1 = -1 + (2 * (iy + 1)) / n;

  // 区块原点：中心方向 * R（f64）
  const cd = faceDir(face, (s0 + s1) / 2, (t0 + t1) / 2);
  const origin = [cd[0] * R, cd[1] * R, cd[2] * R];
  const sizeApprox = Math.abs(s1 - s0) * R;

  const N = grid + 3; // 含 1 圈裙边
  const positions = new Float32Array(N * N * 3);
  const normals = new Float32Array(N * N * 3);
  const uvs = new Float32Array(N * N * 2);
  const uvGs = new Float32Array(N * N * 2);
  const colors = new Float32Array(N * N * 3);
  const heights = new Float32Array(N * N);
  // CDLOD 几何渐变：每个顶点带"父级插值位置"，远处渐变到父级表面，
  // 消除不同 LOD 层级边界的高度台阶（近处低、远处高一截）与层级切换跳动。
  const morphPos = new Float32Array(N * N * 3);
  const morphRange = new Float32Array(N * N * 2);

  // CDLOD 形变目标 = 父块（L-1）真实网格表面：父块自己也是 grid×grid 的细分网格，
  // 不能只拿父块 4 个角做双线性（15 km 地形下会和父块实际三角面差出巨大高差 → LOD 交界黑缝）。
  // 这里把父块 (grid+1)×(grid+1) 个顶点高度采样一次，子块顶点按父块同样三角剖分插值。
  const ds = s1 - s0;
  const pds = level > 0 ? ds * 2 : 2;
  const ps0 = level > 0 ? -1 + (ix >> 1) * pds : -1;
  const pt0 = level > 0 ? -1 + (iy >> 1) * pds : -1;
  const PG = grid + 1;
  let parentH = null;
  if (level > 0) {
    parentH = new Float32Array(PG * PG);
    for (let pj = 0; pj < PG; pj++) {
      const pt = pt0 + pds * (pj / grid);
      for (let pi = 0; pi < PG; pi++) {
        const ps = ps0 + pds * (pi / grid);
        const pd = faceDir(face, ps, pt);
        parentH[pj * PG + pi] = terrainHeight(pd[0], pd[1], pd[2], prof, R);
      }
    }
  }
  // 渐变区间按"区块中心到相机距离 c"（着色器里用整块统一的 c，而不是逐顶点距离）：
  // selectChunks 用 nearest=c-0.5S 判叶：本级区块显示区间为 c∈[S/thr+0.5S, 2S/thr+S]，
  // 近边界应 0（全细节）、远边界切回父级的瞬间应 1（完全贴合父级真实网格表面）；
  // 父级在该远边界 c 恰好等于它自己的近边界、形变量为 0 → 切换点逐顶点严格重合，无黑缝。
  const S = ds * R * 1.35;
  const thr = Math.max(0.05, Math.min(2, lodThreshold || 0.5));
  const mStart = level > 0 ? S * (1 / thr + 0.5) : 1e12;
  const mEnd = level > 0 ? 2 * mStart : 1e13;

  // 全球等距圆柱 UV 的 u 以区块中心为基准展开，避免块内跨越 ±180° 接缝时出现拉伸条纹
  const centerU = Math.atan2(cd[2], cd[0]) / (2 * Math.PI) + 0.5;

  const clamp01 = (v) => Math.max(0, Math.min(1, v));

  for (let j = 0; j < N; j++) {
    const tv = clamp01((j - 1) / grid);
    for (let i = 0; i < N; i++) {
      const sv = clamp01((i - 1) / grid);
      const s = s0 + (s1 - s0) * sv;
      const t = t0 + (t1 - t0) * tv;
      const d = faceDir(face, s, t);
      let h = terrainHeight(d[0], d[1], d[2], prof, R);
      // 父块表面高度：在父块 grid×grid 网格里定位、按与父块相同的三角剖分（对角线 b-c）插值
      let hp = h;
      if (parentH) {
        const uu = Math.max(0, Math.min(1, (s - ps0) / pds)) * grid;
        const vv = Math.max(0, Math.min(1, (t - pt0) / pds)) * grid;
        const pi0 = Math.min(grid - 1, Math.floor(uu));
        const pj0 = Math.min(grid - 1, Math.floor(vv));
        const pu = uu - pi0, pv = vv - pj0;
        const r0 = pj0 * PG, r1 = (pj0 + 1) * PG;
        const p00 = parentH[r0 + pi0], p10 = parentH[r0 + pi0 + 1];
        const p01 = parentH[r1 + pi0], p11 = parentH[r1 + pi0 + 1];
        if (pu + pv <= 1) hp = p00 + (p10 - p00) * pu + (p01 - p00) * pv;
        else hp = p11 + (p01 - p11) * (1 - pu) + (p10 - p11) * (1 - pv);
      }
      const border = i === 0 || i === N - 1 || j === 0 || j === N - 1;
      // 裙边固定深度（与区块尺寸无关）：大区块的裙边不能按比例放大
      const drop = (border ? Math.max(30, Math.min(sizeApprox * 0.02, 500)) : 0) + baseDrop;
      h -= drop;
      hp -= drop;
      const r = R + h;
      const idx = (j * N + i) * 3;
      positions[idx] = d[0] * r - origin[0];
      positions[idx + 1] = d[1] * r - origin[1];
      positions[idx + 2] = d[2] * r - origin[2];
      const rp = R + hp;
      morphPos[idx] = d[0] * rp - origin[0];
      morphPos[idx + 1] = d[1] * rp - origin[1];
      morphPos[idx + 2] = d[2] * rp - origin[2];
      morphRange[(j * N + i) * 2] = mStart;
      morphRange[(j * N + i) * 2 + 1] = mEnd;
      heights[j * N + i] = h;
      // UV：块内局部坐标（块角为 0）。tilesPerFace 取 2 的幂 → 块偏移恰为整数瓦片，
      // RepeatWrapping 下与全局平铺完全等价（相邻区块/相邻 LOD 无缝）。
      // 局部值小，float32 精度足够近距采样与切线帧导数；全局 UV 上千时 ulp 大于
      // 像素足迹，导数被量化成随机跳变 → 法线贴图逐帧闪斑。
      uvs[(j * N + i) * 2] = (s - s0) * 0.5 * uvTiles;
      uvs[(j * N + i) * 2 + 1] = (t - t0) * 0.5 * uvTiles;
      // 全球贴图 UV（等距圆柱）：u 经度、v 纬度
      let gu = Math.atan2(d[2], d[0]) / (2 * Math.PI) + 0.5;
      if (gu - centerU > 0.5) gu -= 1;
      else if (centerU - gu > 0.5) gu += 1;
      uvGs[(j * N + i) * 2] = gu + uvOffsetU;
      uvGs[(j * N + i) * 2 + 1] = Math.asin(Math.max(-1, Math.min(1, d[1]))) / Math.PI + 0.5;
      // 解析法线：与区块绕序无关，保证相邻区块光照一致。
      // 步长统一用"父级网格间距"：同一点在不同 LOD 层级算出的法线完全相同，
      // 层级边界不会出现光照接缝（细节光照由法线贴图补足）。
      // 法线差分步长固定为高度图半个纹素的角度（2048 等距圆柱）：所有 LOD 层级在同一位置
      // 得到完全相同的法线 → 层级交界不出现明暗/发黑接缝。
      const nn = terrainNormal(d[0], d[1], d[2], 0.0026, prof, R);
      normals[idx] = nn[0]; normals[idx + 1] = nn[1]; normals[idx + 2] = nn[2];
      // 颜色：高度分带（来自 profile 的调色板），作为贴图的色调乘子（沿用旧观感）
      const slope = Math.min(1, sizeApprox / 12000);
      const c = paletteColor(prof.palette, h);
      colors[idx] = c[0] * (1 - slope * 0.1);
      colors[idx + 1] = c[1] * (1 - slope * 0.1);
      colors[idx + 2] = c[2] * (1 - slope * 0.1);
    }
  }

  const quads = (N - 1) * (N - 1);
  const indices = new Uint32Array(quads * 6);
  let p = 0;
  for (let j = 0; j < N - 1; j++) {
    for (let i = 0; i < N - 1; i++) {
      const a = j * N + i, b = a + 1, c = a + N, d = c + 1;
      // 面基满足 r×u=n（外法向），故按 (a,b,c)/(b,d,c) 绕序即为外向
      indices[p++] = a; indices[p++] = b; indices[p++] = c;
      indices[p++] = b; indices[p++] = d; indices[p++] = c;
    }
  }

  let minH = Infinity, maxH = -Infinity;
  for (let i = 0; i < heights.length; i++) { minH = Math.min(minH, heights[i]); maxH = Math.max(maxH, heights[i]); }

  builtCount++;
  // face/level/ix/iy 必须回传：主线程靠它们做"新块显现时隐藏被覆盖旧块"，
  // 之前漏传导致该逻辑全是 undefined、永不生效 → 新旧块重叠 z-fighting 闪烁。
  self.postMessage({
    // sys 原样带回：主线程靠它把区块派发回所属天体（全局 worker 池共用）
    sys, id, key, face, level, ix, iy,
    positions, normals, uvs, uvGs, colors, indices, morphPos, morphRange, origin, minH, maxH,
  }, [
    positions.buffer, normals.buffer, uvs.buffer, uvGs.buffer, colors.buffer, indices.buffer,
    morphPos.buffer, morphRange.buffer,
  ]);
}

// 模块加载完成握手：主线程收到后才认为此 worker 可以接收消息，并立即重发地形开关+高度图
// （创建瞬间发的消息可能赶在 worker 模块加载完成之前，会丢；握手后发的才有确认保障）
self.postMessage({ type: "workerReady" });
