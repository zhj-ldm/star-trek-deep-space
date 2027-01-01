// 星系的可飞行配置：把银河坐标（ly，太阳为原点）换算成游戏世界坐标（米，地球为原点）。
//
// 坐标事实（00_银河坐标与相对位置.md）：
//   X 指向银心，Y 指向贝塔象限，Z 为北银极；太阳为原点。
// 游戏世界：Y 轴向上，黄道面是 XZ 平面，所以映射为 game = [x, z, y]（光年 → 米）。
// 每颗行星再按 orbit_au / 相位绕本星系主星摆放；星系之间的相对位置不做任何压缩或挪动。
// 星系清单来自 assets/galaxies 下的 JSON 注册表。
import { GALAXY_SYSTEMS } from './galaxyData.js';
import { AU_m, EARTH_HELIO_POS_m } from '../solar/solarBodies.js';
import { atmoPreset, atmoKindOf } from '../planet/atmoPresets.js';
import { surfaceDetailTextures, SURFACE_DETAIL_DIFF } from '../planet/surfaceDetail.js';

export const LY_m = 9.4607304725808e15;

const SUN_GAME = [
  -EARTH_HELIO_POS_m[0],
  -EARTH_HELIO_POS_m[1],
  -EARTH_HELIO_POS_m[2],
];

function hexRgb(hex) {
  const n = parseInt(String(hex).replace('#', ''), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

function paletteFromColor(rgb) {
  const c = rgb.map((v) => Math.max(0, Math.min(1, v)));
  const mul = (k) => c.map((v) => Math.min(1, v * k));
  return [
    { h: -300, rgb: mul(0.72) },
    { h: 250, rgb: mul(0.88) },
    { h: 1200, rgb: c },
    { h: 3200, rgb: mul(1.1) },
    { h: 1e9, rgb: mul(1.18) },
  ];
}

const ATMO_NONE = atmoPreset(null);

// —— 类地行星：完全套用地球的生成参数，只有半径和贴图不同 ——
// 数值与 planet/profiles.js 的 earth 逐项一致（光照、顶点色分带、地形参数、云层、大气），
// 不要再按分类/贴图主色派生，否则同一颗类地星球在光感上就和地球不是一套了。
const EARTHLIKE_CLS = new Set(['M', 'O', 'T', 'L', 'K', 'G']);
const EARTH_LIGHTING = {
  sun: 3.6, hemi: 0.42, ambient: 0.28, sky: 0x9fc4ff, ground: 0x1a2233, ambientColor: 0x223344,
};
const EARTH_PALETTE = [
  { h: -200, rgb: [0.42, 0.60, 0.92] },   // 深水
  { h: 20, rgb: [0.88, 0.86, 0.70] },     // 浅滩 / 平台
  { h: 900, rgb: [0.80, 0.90, 0.62] },    // 低地
  { h: 2600, rgb: [0.92, 0.86, 0.74] },   // 岩石
  { h: 1e9, rgb: [1.0, 1.0, 1.0] },       // 雪线以上
];
const EARTH_TERRAIN = {
  continentAmp: 0, ridgeBias: 0.28, mountainAmp: 0, detailAmp: 0, seed: 0, craterAmp: 0,
};
const EARTH_CLOUDS = {
  altitude_m: 11000, texture: 'app://bundle/assets/textures/earth_clouds_8k.jpg',
  opacity: 1.0, alphaMin: 0.04, alphaMax: 0.46, speed_rad_s: 0.0008,
};

// 光照：有大气 → 天空散射给足环境光（不然贴地一片死黑，太空看也发干）
function lightingFor(kind) {
  const thick = kind === 'h2he' || kind === 'venus' || kind === 'toxic';
  return {
    sun: 3.6,
    hemi: !kind ? 0.24 : (thick ? 0.56 : 0.48),
    ambient: !kind ? 0.18 : (thick ? 0.38 : 0.32),
    sky: 0x9fc4ff, ground: 0x1a2233, ambientColor: 0x223344,
  };
}

const LIGHTING = lightingFor('n2o2');

/** 云层：星系行星直接复用地球那张卫星云图与同一套云量参数 */
const CLOUD_TEXTURE = 'app://bundle/assets/textures/earth_clouds_8k.jpg';
// 云量按行星分类给：类地/海洋最厚，贫瘠按比例，气态只留薄云丝（地球云图大片盖上去会把气态行星洗成白色），无大气岩体（D 类等）不挂云
const CLOUD_DENSITY = { M: 1, O: 1, T: 1, L: 0.6, K: 0.4, J: 0.28, I: 0.28, H: 0.28, P: 0.25 };
function cloudCfg(cls, radius_m) {
  const k = CLOUD_DENSITY[cls] ?? 0;
  if (!(k > 0)) return undefined;   // 没有云：PlanetSystem 看到 clouds 为空就不建云壳
  return {
    altitude_m: radius_m * 0.0017,   // 与地球同比例（11 km / 6371 km）
    texture: CLOUD_TEXTURE,
    opacity: 0.95 * k,
    alphaMin: 0.04,
    alphaMax: 0.46,
    speed_rad_s: 0.0008,
  };
}

// 星系行星近景细节贴图：与太阳系共用同一张无缝地形细节（见 planet/profiles.js 的 textures.detail）
export const GALAXY_DETAIL_TEX = SURFACE_DETAIL_DIFF;

// 主星半径按光谱型给个合理量级（米）；只影响飞近时的视觉，不影响星图坐标。
const STAR_RADIUS = { G: 7.0e8, K: 5.2e8, F: 8.5e8, M: 3.0e8 };

/** 星图与 3D 渲染共用的星系几何数据：位置全部是游戏世界坐标（米，地球为原点） */
export const GALAXY_SYSTEM_RENDER = GALAXY_SYSTEMS.map((sys) => {
  const starPos = [
    SUN_GAME[0] + sys.ly[0] * LY_m,
    SUN_GAME[1] + sys.ly[2] * LY_m,
    SUN_GAME[2] + sys.ly[1] * LY_m,
  ];
  const starRadius = STAR_RADIUS[sys.star.cls] ?? 6.0e8;
  const starColor = hexRgb(sys.star.color);
  const planets = sys.planets.map((p) => {
    const r = p.orbit_au * AU_m;
    const a = p.angle;
    return {
      id: p.id,
      key: `gx:${sys.id}:${p.id}`,
      name: p.name,
      pos: [
        starPos[0] + Math.cos(a) * r,
        starPos[1],
        starPos[2] - Math.sin(a) * r,
      ],
      radius: p.diameter_km * 500,
      color: hexRgb(p.color),
      tex: p.tex,
      cls: p.cls,          // 行星分类（M/K/J/D…）：决定大气边缘散射与薄霾的强弱
      atmosphere: p.atmosphere,  // JSON 里的大气描述（氮氧/氢氦/稀薄…）→ 决定大气预设
      period_days: p.period_days,
      angle: a,
    };
  });
  return {
    id: sys.id,
    name: sys.name,
    star: {
      key: `gx:${sys.id}:star`,
      name: sys.star.name,
      pos: starPos,
      radius: starRadius,
      color: starColor,
      hex: sys.star.color,
    },
    planets,
  };
});

/** 生成 PROFILES 里的星系天体；名称带星系后缀，导航/状态栏直接可读 */
export const GALAXY_PROFILES = (() => {
  const out = {};
  for (let i = 0; i < GALAXY_SYSTEM_RENDER.length; i++) {
    const sys = GALAXY_SYSTEM_RENDER[i];
    const meta = GALAXY_SYSTEMS[i];
    out[sys.star.key] = {
      name: `${meta.name} 主星 ${sys.star.name}`,
      radius_m: sys.star.radius,
      gravity_surface: 250,
      mu: 250 * sys.star.radius * sys.star.radius,
      startAltitude_m: 0,
      atmo: ATMO_NONE,
      lighting: LIGHTING,
      sunDir: [0, 1, 0],
      orbitPos_m: sys.star.pos.slice(),
      terrain: {
        continentAmp: 0, ridgeBias: 0.3, mountainAmp: 0, detailAmp: 0, seed: 7, craterAmp: 0,
      },
      palette: paletteFromColor(sys.star.color),
      mapColor: sys.star.color,
      type: 'star',
      // 所有星系主星统一使用太阳贴图（按各自配置的 radius_m 等比缩放真实球体）
      textures: { global: 'app://bundle/assets/textures/solar/2k_sun.jpg', globalUOffset: 0 },
      solar: { key: sys.star.key, name: sys.star.name, radius_m: sys.star.radius, mapColor: sys.star.color, type: 'star' },
      galaxy: { systemId: sys.id, systemName: meta.name, star: true },
    };
    for (const p of sys.planets) {
      const data = meta.planets.find((v) => v.id === p.id);
      const g = (data?.gravity_g ?? 1) * 9.81;
      const earthLike = EARTHLIKE_CLS.has(p.cls);
      // 大气：按 JSON 的 atmosphere 描述给厚度/散射/颜色（无大气 = top_m 0，不建天穹）
      const atmoKind = atmoKindOf(p.cls, p.atmosphere);
      const gas = atmoKind === 'h2he' || p.cls === 'J' || p.cls === 'I';
      out[p.key] = {
        name: `${p.name}（${meta.name}）`,
        radius_m: p.radius,
        gravity_surface: g,
        mu: g * p.radius * p.radius,
        startAltitude_m: 0,
        // 所有非气态行星（类地 + 岩石/荒漠）加载时按自身贴图预烘焙地形高度图
        terrainable: !gas,
        // 类地：地球的氮氧大气（不掺行星主色，否则霾色发灰发白）
        atmo: earthLike ? atmoPreset('n2o2', p.radius) : atmoPreset(atmoKind, p.radius, p.color),
        // 卡门线不写死：由 karmanAltitudeOf 按各自大气顶派生（固态行星才有，气态/无大气为 0），
        // 与太阳系保持同一套比例；原先六个星系统一写 0 导致近地降速规则与太阳系不一致。
        lighting: earthLike ? { ...EARTH_LIGHTING } : lightingFor(atmoKind),
        sunDir: [0, 1, 0],
        orbitPos_m: p.pos.slice(),
        clouds: earthLike ? { ...EARTH_CLOUDS } : cloudCfg(p.cls, p.radius),
        terrain: earthLike ? { ...EARTH_TERRAIN } : {
          continentAmp: 0, ridgeBias: 0.3, mountainAmp: 0, detailAmp: 0, seed: 7, craterAmp: 0,
        },
        palette: earthLike ? EARTH_PALETTE.map((v) => ({ ...v })) : paletteFromColor(p.color),
        mapColor: p.color,
        type: 'planet',
        // 近景精细层（4K 细节 + 4K 岩石法线 + 参数）与地球/太阳系完全同步，只保留各星球自己的全球颜色大图
        textures: {
          global: `app://bundle/${p.tex}/albedo.webp`,
          globalUOffset: 0,
          ...surfaceDetailTextures(gas),
        },
        solar: {
          key: p.key, name: p.name, radius_m: p.radius, mapColor: p.color, type: 'planet',
        },
        galaxy: {
          systemId: sys.id, systemName: meta.name, planetId: p.id,
          orbit_au: data?.orbit_au, class: data?.cls,
        },
        // 近景用与太阳系同档的 cube-sphere LOD：maxLevel 太低时粗区块与细节块交叠，
        // 贴地会看到一条条接缝，移动时接缝闪烁。
        lod: { baseLevel: 0, baseGrid: 32, maxLevel: 8, maxChunks: 900, cacheMax: 1400 },
      };
    }
  }
  return out;
})();

export function galaxySystemOfProfile(key) {
  return key?.startsWith('gx:') ? key.split(':')[1] : null;
}

export function galaxyProfileKey(systemId, planetId) {
  return `gx:${systemId}:${planetId}`;
}
