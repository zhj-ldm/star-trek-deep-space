// 大气预设：一颗行星"有没有大气、多厚、什么颜色"全部由这里决定。
//
// 一套参数同时喂给两处，所以"地表上的雾"与"地平线/边缘的天光"是同一套光学厚度，
// 从贴地到太空的过渡不会有分界：
//   1. 地表材质（空气透视薄膜）：按视线在大气层内的光程做 1-exp(-τ)，薄的路径淡、厚的路径白；
//   2. 天穹（相机中心解析单次散射）：地平线蓝带 + 太空视角的边缘辉光。
//
// 尺度：厚度/标高按半径等比（地球 150 km / 6371 km），Rayleigh 系数反比于半径，
// 保证任何大小的行星看起来都是同一档"包裹感"（否则小行星的大气会薄到看不见）。
//
// 字段说明（单位米 / 1/m）：
//   topK     大气层厚度（相对地球 150 km）
//   densK    Rayleigh+Mie 散射强度（相对地球；决定天空与边缘辉光的亮度）
//   tau      从太空垂直俯视时地表薄膜的光学厚度（0 = 完全透明，决定"白膜"浓淡）
//   mieK     Mie 散射倍数（越大越白、越"雾"）
//   ratio    Rayleigh 三通道比例（蓝色系 = 天空偏蓝；接近 1 = 尘埃/氢氦的灰白）
//   haze     地表薄膜颜色（null = 用行星本色加白）
const EARTH_R = 6371e3;
const EARTH_TOP = 150e3;
const EARTH_BETA_G = 13.5e-6;      // 地球 Rayleigh 绿通道（= 现有地球参数，不要随意改）
const EARTH_BETA_M = 14e-6;
const EARTH_HAZE = [0.42, 0.60, 0.92];

// 地表薄膜的高度增益：贴地 0.28 → 太空 1.75（与 planetSystem 的地表着色器一致）。
// 太空段取 1.75 是为了让 preset 的 tau 就是"从太空正下方看到的光学厚度"。
export const VEIL_GAIN_GROUND = 0.28;
export const VEIL_GAIN_SPACE = 1.75;

// 大气壳厚度倍数：蓝色边缘描边的粗细。1 = 真实厚度，3 = 视觉上更宽的柔和蓝边
// （近景天穹、地表雾光程、远景轻量球的大气壳共用这一个数）
export const ATMO_RIM_K = 3.0;

const PRESETS = {
  // 氮氧（地球类）
  n2o2: {
    topK: 1.00, densK: 1.00, tau: 0.057, mieK: 1.0,
    ratio: [0.43, 1.0, 2.45], haze: [0.46, 0.64, 0.96],
  },
  // 稀薄氧气（半宜居）
  thinO2: {
    topK: 0.78, densK: 0.62, tau: 0.036, mieK: 0.8,
    ratio: [0.45, 1.0, 2.20], haze: [0.54, 0.70, 0.96],
  },
  // 可改造（稀薄二氧化碳/尘埃）
  co2: {
    topK: 0.58, densK: 0.45, tau: 0.027, mieK: 1.6,
    ratio: [0.72, 1.0, 1.28], haze: [0.80, 0.70, 0.55],
  },
  // 稀薄（几乎无色的薄壳）
  thin: {
    topK: 0.42, densK: 0.28, tau: 0.018, mieK: 0.8,
    ratio: [0.62, 1.0, 1.50], haze: [0.70, 0.76, 0.92],
  },
  // 氢氦（气态/冰巨行星）：厚、偏白、带行星本色
  h2he: {
    topK: 1.60, densK: 1.30, tau: 0.068, mieK: 2.6,
    ratio: [0.78, 1.0, 1.10], haze: null,
  },
  // 剧毒浓雾
  toxic: {
    topK: 1.30, densK: 1.80, tau: 0.093, mieK: 2.2,
    ratio: [0.80, 1.0, 0.90], haze: [0.78, 0.82, 0.50],
  },
  // 稀薄腐蚀性
  corrosive: {
    topK: 0.50, densK: 0.40, tau: 0.021, mieK: 1.2,
    ratio: [0.70, 1.0, 1.20], haze: [0.74, 0.86, 0.80],
  },
  // 金星：硫酸云厚霾
  venus: {
    topK: 1.70, densK: 1.90, tau: 0.090, mieK: 2.4,
    ratio: [0.85, 1.0, 0.95], haze: [0.96, 0.87, 0.64],
  },
  // 火星：稀薄含尘
  mars: {
    topK: 0.70, densK: 0.34, tau: 0.023, mieK: 2.0,
    ratio: [0.80, 1.0, 1.10], haze: [0.88, 0.64, 0.46],
  },
};

/** 无大气：top_m=0 → 不建天穹、不做空气透视、天空直接是星空 */
function airlessPreset() {
  return {
    top_m: 0, hR_m: 8e3, hM_m: 1.2e3, betaR: [0, 0, 0], betaM: 0,
    mieG: 0.76, sunIntensity: 22.0, steps: 12,
    veilBeta: 0, hazeColor: [0.50, 0.60, 0.80], skyColor: [1, 1, 1], skyGain: 1,
    sunAirMassD: 0.016, sunsetPow: 1.25, airGlowK: 0, rimLineK: 0, rimLineColor: [0, 0, 0],
    oceanRoughness: 0.36, cloudShadowK: 0, cloudHazeK: 0,
    sunExtTint: [1, 1, 1], mieSunExtK: 0.5, skyMieK: 0.03, skySunPow: 1.25, skyGainBoost: 2.0, skyAmbK: 0, sunTintMix: 0.45,
  };
}

/**
 * 生成一颗行星的 atmo 配置。
 * @param {string} kind 预设名（见 PRESETS）；未知/缺省 = 无大气
 * @param {number} R 行星半径（米）
 * @param {number[]|null} tint 行星本色（气态巨行星的氢氦霾用它上色）
 */
export function atmoPreset(kind, R, tint = null) {
  const p = PRESETS[kind];
  if (!p) return airlessPreset();
  const k = Math.max(0.25, (R || EARTH_R) / EARTH_R);
  const top = EARTH_TOP * k * p.topK;
  const dens = p.densK / k;
  const base = (tint && tint.length >= 3) ? tint : EARTH_HAZE;
  const satBoost = (col, s) => {
    const lum = col[0] * 0.299 + col[1] * 0.587 + col[2] * 0.114;
    return col.map((c) => Math.max(0, Math.min(1, lum + (c - lum) * s)));
  };
  // 散射谱纯度：Rayleigh 三通道越接近（金星硫酸霾/氢氦/剧毒雾），内散射越接近中性白，
  // 叠在贴图上会把整颗行星洗白。地球蓝谱 chroma≈0.82 → pure=1（参数完全不变）；
  // 灰白谱 chroma≈0.15~0.3 → pure≈0.25，按比例压低圆盘内散射与天穹亮度，并让天穹染回霾色。
  const rMin = Math.min(...p.ratio), rMax = Math.max(...p.ratio);
  const chroma = (rMax - rMin) / Math.max(1e-6, rMax);
  const pure = Math.max(0, Math.min(1, (chroma - 0.30) / 0.45));
  const hazeColor = p.haze ?? base.map((c) => Math.min(1, c + (1 - c) * 0.55));
  // 非蓝色谱（p.haze 且 pure 低）：天穹不再用纯白散射，混入加饱和的霾色，边缘辉光保留行星辨识度
  const warmSky = p.haze && pure < 0.7
    ? satBoost(hazeColor, 2.4).map((c, i) => +(0.4 + c * 0.6).toFixed(3))
    : [1, 1, 1];
  // 临边/天穹用色：优先预设霾色，其次行星本色（气态巨行星），最后退回谱比
  const rimBase = p.haze ?? (tint && tint.length >= 3 ? tint : p.ratio.map((r) => Math.min(1, r / 1.6)));
  return {
    top_m: top,
    hR_m: top * 0.0533,      // 地球 8 km / 150 km
    hM_m: top * 0.008,       // 地球 1.2 km / 150 km
    betaR: p.ratio.map((r) => EARTH_BETA_G * dens * r),
    betaM: EARTH_BETA_M * dens * p.mieK,
    mieG: 0.76,
    sunIntensity: 22.0,
    steps: 12,
    // 地表薄膜（空气透视）单独一套系数：低空"轻微雾状"，太空"白膜"，两档同时成立
    veilBeta: p.tau / (top * VEIL_GAIN_SPACE),
    // 颜色：有预设色用预设色，气态巨行星用行星本色提亮（否则一律蓝会失去辨识度）
    hazeColor,
    // 天穹颜色乘子：蓝谱保持纯 Rayleigh（白乘子），灰白谱染回行星霾色/本色
    skyColor: p.haze ? warmSky : base.map((c) => Math.min(1, c + (1 - c) * 0.45)),
    skyGain: p.skyGain ?? 1,
    // --- 晨昏晚霞 / 圆盘内气辉 / 临边蓝线 / 海面与云影（全部预设通用，按各自密度与霾色自动适配）
    sunAirMassD: 0.016,            // 斜交太阳空气质量拟合参数 d：am = 1.05/(max(sinElev,0)+d)
    sunsetPow: 1.15,               // 地表/云气辉的日落色温强化指数
    // 三通道太阳消光直接用物理 betaR（红<绿<蓝严格单调，exp 后天然 R>=G>=B 不可能出紫，也不人为多滤蓝光把地球照黄）
    sunExtTint: [1.0, 1.0, 1.0],
    sunTintMix: 0.45,              // 地表大气膜内散射混入阳光晚霞色的比例（0.45：白天纯蓝膜、晨昏线柔和暖边）
    mieSunExtK: 0.35,              // 太阳路径 Mie 消光缩放（抑制奶白气溶胶霾盖过晚霞，又不把蓝天滤浑）
    skyMieK: 0.015,                // 天穹内散射中 Mie 前向白散射权重（压低防地平线冲成奶白）
    skySunPow: 1.2,                // 天穹单散射光源谱色温强化指数（作用于单调 sunT，不产生紫）
    // 天穹亮度补偿：地球 1.0→3.2 原样；稠密灰白大气本身散射已足够亮，按密度回收补偿防止临边冲白
    skyGainBoost: +(3.2 / Math.max(1, p.densK * 0.85)).toFixed(3),
    skyAmbK: +(0.75 * Math.min(1.2, p.densK) * (0.35 + 0.65 * pure)).toFixed(3), // 高空环境项（蓝谱补蓝，灰白谱减弱防泛蓝发白）
    // 地表圆盘内大气散射（emissive）增益：蓝谱保持 0.44；灰白谱按纯度压低，避免中性白膜洗掉行星本色
    airGlowK: +(0.44 * (0.25 + 0.75 * pure)).toFixed(3),
    groundHazeK: 0.12,             // 贴地视角空气透视倍率（精确积分下 20km 蓝透过率 ~93%，地面通透）
    rimLineK: 1.0,                 // 太空侧临边亮线强度（只画在星球轮廓外的背景光路上）
    rimLineColor: satBoost(rimBase, 3.0), // 临边亮线：霾色/行星本色提高饱和度（蓝霾出宝蓝边，尘埃/氢氦出暖色边）
    oceanRoughness: 0.36,          // 海洋粗糙度（原 0.2 会把海面太阳反光聚成硬白点，抬宽成柔和光带）
    cloudShadowK: 0.48,            // 云影最大遮光比例（只有 profile.clouds 提供云图时生效）
    cloudHazeK: 0.6,               // 云层浸染大气散射色的强度
  };
}

/** 六星系 JSON 的 atmosphere 文本 → 预设名（缺省时退回行星分类）
 *  岩石类行星一律用地球那套氮氧大气（只有半径和贴图不同），
 *  这样"其他类地星球"的天空、边缘辉光、地表薄膜与地球完全一致，不会出现黑天/发白。 */
const ATMOSPHERE_KIND = {
  氮氧: 'n2o2',
  稀薄氧气: 'n2o2',
  可改造: 'n2o2',
  稀薄: 'n2o2',
  氢氦: 'h2he',
  剧毒浓雾: 'toxic',
  稀薄腐蚀性: 'n2o2',
  无: null,
};

const CLASS_KIND = {
  M: 'n2o2', O: 'n2o2', T: 'n2o2',
  L: 'n2o2',
  K: 'n2o2',
  G: 'n2o2',
  J: 'h2he', I: 'h2he', H: 'h2he',
  Y: 'toxic',
};

/** 按 atmosphere 文本（优先）或行星分类挑预设名；两者都没有 = 无大气 */
export function atmoKindOf(cls, atmosphereText = '') {
  const t = String(atmosphereText ?? '').trim();
  if (t in ATMOSPHERE_KIND) return ATMOSPHERE_KIND[t];
  return CLASS_KIND[cls] ?? null;
}
