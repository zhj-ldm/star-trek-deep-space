// 行星配置表：新增一颗星球 = 在 PROFILES 里加一段（可选贴图），渲染/物理代码不用改。
// 取数口径：半径、重力、引力常数用真实值；大气是视觉可调参数。
//
// palette：从低到高排列，命中规则为 h < entry.h → 使用该颜色（最后一个必须覆盖全部）。
// terrain：高度场振幅（米）。craterAmp > 0 时叠加碗状撞击坑。
// atmo.top_m = 0 表示无大气（天空纯黑、不做空气透视）。
import { SOLAR_BODIES, SOLAR_BY_KEY } from '../solar/solarBodies.js';
import { GALAXY_PROFILES } from '../galaxy/galaxyProfiles.js';
import { atmoPreset } from './atmoPresets.js';

export const PROFILES = {
  earth: {
    name: '地球 Earth',
    radius_m: 6371e3,
    gravity_surface: 9.81,
    mu: 3.986004418e14,
    startAltitude_m: 0,
    atmo: atmoPreset('n2o2', 6371e3),
    sunDir: [0.62, 0.32, 0.72],
    orbitPos_m: [0, 0, 0],
    // 明确太阳方向 + 适中环境光 → 保留昼夜分界，同时让背光面/夜侧仍能看清细节
    lighting: { sun: 3.6, hemi: 0.42, ambient: 0.28, sky: 0x9fc4ff, ground: 0x1a2233, ambientColor: 0x223344 },
    // 云层（程序化云图 + 球壳；受同一太阳光，昼夜与地表一致）
    // 云层：NASA 卫星云图（SSC 8K，CC BY 4.0），白=云、黑=晴
    clouds: {
      altitude_m: 11000,
      texture: 'app://bundle/assets/textures/earth_clouds_8k.jpg',
      opacity: 1.0,
      alphaMin: 0.04,
      alphaMax: 0.46,
      speed_rad_s: 0.0008,
    },
    terrain: {
      // 星球 = 光滑圆球均匀贴贴图：不做高度场起伏（起伏是 LOD 台阶/贴地闪的根源）
      continentAmp: 0, ridgeBias: 0.28, mountainAmp: 0,
      detailAmp: 0, seed: 0, craterAmp: 0,
    },
    palette: [
      { h: -200, rgb: [0.42, 0.60, 0.92] },   // 深水
      { h: 20, rgb: [0.88, 0.86, 0.70] },     // 浅滩 / 平台
      { h: 900, rgb: [0.80, 0.90, 0.62] },    // 低地
      { h: 2600, rgb: [0.92, 0.86, 0.74] },   // 岩石
      { h: 1e9, rgb: [1.0, 1.0, 1.0] },       // 雪线以上
    ],
    textures: {
      global: 'app://bundle/assets/textures/earth_day_8k.jpg',
      detail: 'app://bundle/assets/textures/terrain_diff_4k.jpg',
      normal: 'app://bundle/assets/textures/terrain_nor_4k.jpg',
      // 每面平铺次数（必须 2 的幂：区块 UV 块偏移需为整数瓦片才无缝）。
      // 原为 2048：detail 贴图在 4K 屏幕上每像素要跨 4 个重复单元，纹理采样带宽大。
      // 减半后同一张贴图覆盖面积 ×4、采样密度 ÷4（视觉上就是"四块合成一块放大"），
      // 贴地飞行时明显更省，画质损失几乎看不出来。
      tilesPerFace: 1024,
      globalUOffset: 0,            // 全球贴图不做经度偏移（保证大陆落在真实经纬度上）
      detailContrast: 0.45,
      detailBase: 0.78,
      tintWeight: 0.12,
      normalScale: 0.6,
    },
  },

  moon: {
    name: '月球 Moon',
    radius_m: 1737.4e3,
    gravity_surface: 1.62,
    mu: 4.9048695e12,
    startAltitude_m: 0,
    // 无大气：不生成天穹、不做空气透视、天空直接是星空
    atmo: atmoPreset(null, 1737.4e3),
    // 没有大气就没有天空补光：太阳要给得足，环境光给一点点
    lighting: { sun: 4.0, hemi: 0.40, ambient: 0.40, sky: 0x9fc4ff, ground: 0x1a2233, ambientColor: 0x2a2a2a },
    // 太阳更靠近着陆点天顶：无大气的月面没有天空补光，光斜了会一片死黑
    sunDir: [0.88, 0.42, 0.22],
    // 世界坐标位置（地月平均距离 384 400 km）
    orbitPos_m: [3.19e8, 0.88e8, 1.96e8],
    terrain: {
      // 光滑球面：月面起伏只留在贴图里，不做几何高度
      continentAmp: 0,
      ridgeBias: 0.34,
      mountainAmp: 0,
      detailAmp: 0,
      seed: 17,
      craterAmp: 0,
    },
    palette: [
      { h: -200, rgb: [0.44, 0.44, 0.46] },   // 月海（较暗的玄武岩）
      { h: 150, rgb: [0.52, 0.52, 0.53] },
      { h: 700, rgb: [0.58, 0.578, 0.565] },
      { h: 1600, rgb: [0.66, 0.655, 0.64] },
      { h: 1e9, rgb: [0.76, 0.755, 0.74] },
    ],
    // 月面：8K 实拍反照率（SSC 等距圆柱）+ 程序化撞击坑细节 + 岩石法线
    textures: {
      global: 'app://bundle/assets/textures/moon_day_8k.jpg',
      detail: null,
      normal: 'app://bundle/assets/textures/terrain_nor_4k.jpg',
      procedural: 'craters',
      tilesPerFace: 512, // 2 的幂（同上）
      detailContrast: 0.4,
      detailBase: 0.8,
      tintWeight: 0.85,
      normalScale: 1.15,
    },
  },
};

// ---------------- 太阳系其余天体：由真实数据表生成 profile（物理 / 导航 / 星图共用）
const GAS_KEYS = new Set(['jupiter', 'saturn', 'uranus', 'neptune']);

/** 由贴图主色生成明暗分带调色板（顶点色 = 高度分带，与贴图相乘） */
function paletteFromColor(rgb) {
  const c = (rgb ?? [0.6, 0.6, 0.6]).map((v) => Math.max(0, Math.min(1, v)));
  const mul = (k) => c.map((v) => Math.min(1, v * k));
  return [
    { h: -300, rgb: mul(0.72) },
    { h: 250, rgb: mul(0.88) },
    { h: 1200, rgb: c },
    { h: 3200, rgb: mul(1.10) },
    { h: 1e9, rgb: mul(1.18) },
  ];
}

// 太阳系其余天体的大气类型（没有列出的都是无大气岩体）
const SOLAR_ATMO_KIND = {
  venus: 'venus',
  mars: 'mars',
  jupiter: 'h2he',
  saturn: 'h2he',
  uranus: 'h2he',
  neptune: 'h2he',
};

function makeBodyProfile(b) {
  const isGas = GAS_KEYS.has(b.key);
  const airlessRocky = b.key === 'mercury' || b.key === 'ceres'
    || b.key === 'haumea' || b.key === 'makemake' || b.key === 'eris';
  // 所有天体统一光滑球面：细节全靠贴图，几何只保留球面曲率
  const terrain = { continentAmp: 0, ridgeBias: 0.30, mountainAmp: 0, detailAmp: 0, seed: 7, craterAmp: 0 };
  return {
    name: b.name,
    type: b.type,
    radius_m: b.radius_m,
    gravity_surface: b.gravity_surface,
    mu: b.gravity_surface * b.radius_m * b.radius_m,
    startAltitude_m: 0,
    // 大气：金星/火星/气态巨行星按各自类型给厚度与颜色（无大气的天体 top_m=0）
    atmo: atmoPreset(SOLAR_ATMO_KIND[b.key] ?? null, b.radius_m, b.mapColor),
    lighting: { sun: 3.6, hemi: 0.36, ambient: 0.26, sky: 0x9fc4ff, ground: 0x1a2233, ambientColor: 0x223344 },
    sunDir: [0.62, 0.32, 0.72],
    orbitPos_m: b.orbitPos_m,
    terrain,
    palette: paletteFromColor(b.mapColor),
    // 星环（土星）与自转轴倾角：由近景 PlanetSystem 直接按真实半径画
    ring: b.ring,
    tilt_deg: b.tilt_deg,
    // 贴图：全球图（与 SolarView 共享）+ 4K 细节/法线（与地球共享，全局只加载一次）
    textures: b.texture ? {
      global: b.texture,
      detail: isGas ? null : 'app://bundle/assets/textures/terrain_diff_4k.jpg',
      normal: isGas ? null : 'app://bundle/assets/textures/terrain_nor_4k.jpg',
      procedural: airlessRocky ? 'craters' : null,
      tilesPerFace: 1024, // 2 的幂（同上）
      globalUOffset: 0,
      detailContrast: 0.52,
      detailBase: 0.76,
      tintWeight: isGas ? 0 : 0.35,
      normalScale: 0.75,
    } : undefined,
    // 光滑球面下几何只需解析球面曲率：level 8 的网格弦高已 < 0.1 m，
    // 再细没有视觉收益；区块数因此很小，不会截断 → 无兜底补丁闪烁
    lod: { baseLevel: 0, baseGrid: 32, maxLevel: 8, maxChunks: 1200, cacheMax: 2000 },
    mapColor: b.mapColor,
    solar: b,
    detailed: false,
  };
}

// 地球/月球：换成真实日心位置，并挂上太阳系元数据（渲染仍是精细地形）
for (const key of ['earth', 'moon']) {
  const b = SOLAR_BY_KEY[key];
  if (!b) continue;
  PROFILES[key].orbitPos_m = b.orbitPos_m.slice();
  PROFILES[key].mapColor = b.mapColor;
  PROFILES[key].solar = b;
  PROFILES[key].type = 'planet';
  PROFILES[key].detailed = true;
}
for (const b of SOLAR_BODIES) {
  if (PROFILES[b.key]) continue;
  PROFILES[b.key] = makeBodyProfile(b);
}

// 六星系 88 颗行星 + 6 颗主星：加入 PROFILES 后，飞行环境/导航/星图搜索直接可用。
// key 统一为 gx:<星系>:<行星>，主星为 gx:<星系>:star。
Object.assign(PROFILES, GALAXY_PROFILES);

export function getProfile(name) {
  return PROFILES[name] || PROFILES.earth;
}

// 各天体的卡门线（米）：有大气才有限制，气态巨行星没有固体表面不限制。
// 地球按大气标高 12.5 倍算得 100 km；火星/金星取公认近似值。
const KARMAN_BY_KEY = {
  earth: 100e3,
  mars: 100e3,
  venus: 250e3,
};

/** 该天体自己的卡门线高度（米）；0 = 无大气 / 不做限制 */
export function karmanAltitudeOf(profile) {
  if (!profile) return 0;
  if (Number.isFinite(profile.karman_m)) return Math.max(0, profile.karman_m);
  const key = profile.solar?.key;
  if (key && Object.hasOwn(KARMAN_BY_KEY, key)) return KARMAN_BY_KEY[key];
  const top = profile.atmo?.top_m ?? 0;
  if (top <= 0) return 0;
  const hR = profile.atmo?.hR_m ?? 8e3;
  return Math.min(top, Math.max(20e3, hR * 12.5));
}/** 渲染层读 ?planet=xxx；Node 侧读 PLANET=moon 环境变量；默认地球 */
export function resolveProfileName() {
  try {
    if (typeof location !== 'undefined' && location?.search) {
      const p = new URLSearchParams(location.search).get('planet');
      if (p) return p;
    }
  } catch { /* 忽略 */ }
  try {
    if (typeof process !== 'undefined' && process?.env?.PLANET) return process.env.PLANET;
  } catch { /* 忽略 */ }
  return 'earth';
}

/** 按高度取调色带颜色 */
export function paletteColor(palette, h) {
  for (const entry of palette) {
    if (h < entry.h) return entry.rgb;
  }
  return palette[palette.length - 1].rgb;
}
