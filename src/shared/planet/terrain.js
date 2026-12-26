// 地形高度场：输入单位方向，输出相对基准半径 R 的高度（米）。
// 原始实现：大陆起伏 + 山脊 + 高频细节 + 可选撞击坑；着陆平台已取消（PAD.radius_m = 0）。
// Worker 与主线程共用同一实现，保证高度场一致。
import { R_PLANET, PAD, PROFILE } from './constants.js';
import { fbm } from './noise.js';

// 星球表面地形总开关（开始界面可永久设置，默认关闭；由渲染层入口按设置写入，Worker 通过消息同步）。
// 关闭时所有高度场查询直接返回 0（光滑球面），不烘焙高度图、不生成山地。
export const TERRAIN_ENABLED_KEY = 'planetTerrainEnabled';
let terrainEnabled = true;
export function isTerrainEnabled() { return terrainEnabled; }
export function setTerrainEnabled(on) { terrainEnabled = !!on; }
/** 读取永久设置：只有明确存过 '1' 才开启，其余（含首次启动）一律默认关闭。 */
export function readTerrainEnabled() {
  try { return typeof localStorage !== 'undefined' && localStorage.getItem(TERRAIN_ENABLED_KEY) === '1'; }
  catch { return false; }
}
export function writeTerrainEnabled(on) {
  try { if (typeof localStorage !== 'undefined') localStorage.setItem(TERRAIN_ENABLED_KEY, on ? '1' : '0'); }
  catch { /* localStorage 不可用时只在本局生效 */ }
}

const smoothstep = (a, b, x) => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

// 光滑球面判定：没有预烘焙高度图，且所有振幅为 0 → 高度恒 0，省掉全部噪声采样（Worker 吞吐大幅提升）
const isFlat = (t, prof) => !prof?.__terrainMap && !(t.continentAmp ?? 1600) && !(t.mountainAmp ?? 7200)
  && !(t.detailAmp ?? 90) && !(t.craterAmp ?? 0) && PAD.radius_m <= 0;

/** 给 profile 安装预烘焙高度图（主线程/Worker 各装一份，渲染顶点与碰撞共用同一张图）。 */
export function installTerrainMap(prof, map) {
  if (!prof || !map || !map.data || !map.w || !map.h) return null;
  const lut = new Float32Array(256);
  const maxH = map.maxH ?? 15000;
  const invGamma = 1 / (map.gamma ?? 0.72);
  for (let i = 0; i < 256; i++) lut[i] = maxH * Math.pow(i / 255, invGamma);
  const tm = {
    w: map.w | 0,
    h: map.h | 0,
    maxH,
    data: map.data,
    lut,
    stats: map.stats || null,
    key: map.key || '',
  };
  prof.__terrainMap = tm;
  return tm;
}

export function terrainMapOf(prof = PROFILE) {
  return prof?.__terrainMap || null;
}

/** 等距圆柱高度图双线性采样（u 环绕，v 极点夹紧）；与全球贴图 equirectUV(-z) 同向。 */
function sampleTerrainMap(tm, x, y, z) {
  const { w, h, data, lut } = tm;
  const u = Math.atan2(-z, x) / (2 * Math.PI) + 0.5;
  const v = Math.asin(Math.max(-1, Math.min(1, y))) / Math.PI + 0.5;
  let fx = u * w - 0.5;
  fx -= Math.floor(fx / w) * w;
  let fy = (1 - v) * h - 0.5;
  if (fy < 0) fy = 0;
  else if (fy > h - 1) fy = h - 1;
  const x0 = Math.floor(fx), y0 = Math.floor(fy);
  const tx = fx - x0, ty = fy - y0;
  const x1 = x0 + 1 >= w ? 0 : x0 + 1;
  const y1 = y0 + 1 >= h ? h - 1 : y0 + 1;
  const r0 = y0 * w, r1 = y1 * w;
  const v00 = lut[data[r0 + x0]], v10 = lut[data[r0 + x1]];
  const v01 = lut[data[r1 + x0]], v11 = lut[data[r1 + x1]];
  const a = v00 + (v10 - v00) * tx;
  const b = v01 + (v11 - v01) * tx;
  const out = a + (b - a) * ty;
  return Number.isFinite(out) ? out : 0;
}

/** 单位方向 (x,y,z) -> 高度（米）。优先查预烘焙高度图；没有图时走旧解析噪声。 */
export function terrainHeight(x, y, z, prof = PROFILE, R = prof.radius_m ?? R_PLANET) {
  if (!terrainEnabled) return 0;
  const tm = prof?.__terrainMap;
  if (tm) return sampleTerrainMap(tm, x, y, z);
  const t = prof.terrain ?? {};
  if (isFlat(t, prof)) return 0;
  const s = t.seed ?? 0;
  const ampC = t.continentAmp ?? 1600;
  const ampM = t.mountainAmp ?? 7200;
  const ampD = t.detailAmp ?? 90;

  // 大陆尺度 + 山脉 + 细节
  const continents = fbm(x * 2.1 + 11.3 + s, y * 2.1 - 4.7 + s, z * 2.1 + 7.1 - s, 5) * ampC;
  const ridges = fbm(x * 7.3 - 3.1 + s, y * 7.3 + 9.2 - s, z * 7.3 - 6.4 + s, 4);
  const mountains = Math.max(0, ridges - (t.ridgeBias ?? 0.28)) * ampM;
  const detail = fbm(x * 23.0 + 5.5 - s, y * 23.0 - 1.2 + s, z * 23.0 + 3.3 - s, 3) * ampD;
  let h = continents + mountains + detail;

  // 撞击坑（无大气的岩质天体）：碗状凹陷
  const craterAmp = t.craterAmp ?? 0;
  if (craterAmp > 0) {
    const v = fbm(x * 9.5 + 21.3, y * 9.5 - 13.1, z * 9.5 + 4.7, 4);
    const bowl = 1 - Math.abs(v * 2 - 1);
    h -= bowl * bowl * craterAmp;
  }

  // 着陆平台（PAD.radius_m > 0 时启用；当前已取消）
  if (PAD.radius_m > 0 && PAD.blend_m > 0) {
    const cos = x * PAD.dir[0] + y * PAD.dir[1] + z * PAD.dir[2];
    const ang = Math.acos(Math.max(-1, Math.min(1, cos)));
    const w = 1 - smoothstep(PAD.radius_m / R, PAD.blend_m / R, ang);
    h = h * (1 - w) + PAD.height_m * w;
  }
  return h;
}

/** 解析法线：在球面切平面上做中心差分，返回单位外法向 */
export function terrainNormal(x, y, z, eps = 1e-3, prof = PROFILE, R = prof.radius_m ?? R_PLANET) {
  if (!terrainEnabled || isFlat(prof.terrain ?? {}, prof)) return [x, y, z]; // 光滑球面：法线即径向
  // 选一个不与该点径向平行的辅助轴，构造切向基
  const ax = Math.abs(y) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  let t1 = [
    ax[1] * z - ax[2] * y,
    ax[2] * x - ax[0] * z,
    ax[0] * y - ax[1] * x,
  ];
  const l1 = Math.hypot(t1[0], t1[1], t1[2]) || 1;
  t1 = [t1[0] / l1, t1[1] / l1, t1[2] / l1];
  const t2 = [
    y * t1[2] - z * t1[1],
    z * t1[0] - x * t1[2],
    x * t1[1] - y * t1[0],
  ];

  const sample = (dir, ang) => {
    const px = x * Math.cos(ang) + dir[0] * Math.sin(ang);
    const py = y * Math.cos(ang) + dir[1] * Math.sin(ang);
    const pz = z * Math.cos(ang) + dir[2] * Math.sin(ang);
    const l = Math.hypot(px, py, pz) || 1;
    return terrainHeight(px / l, py / l, pz / l, prof, R);
  };

  const h0 = terrainHeight(x, y, z, prof, R);
  // 角步长 eps 对应弧长 R·eps → 换算成无量纲坡度，法线才是单位向量
  const g1 = (sample(t1, eps) - h0) / (R * eps);
  const g2 = (sample(t2, eps) - h0) / (R * eps);
  // 外法向 ≈ 径向 - 切向高度梯度
  const nx = x - t1[0] * g1 - t2[0] * g2;
  const ny = y - t1[1] * g1 - t2[1] * g2;
  const nz = z - t1[2] * g1 - t2[2] * g2;
  const nl = Math.hypot(nx, ny, nz) || 1;
  return [nx / nl, ny / nl, nz / nl];
}
