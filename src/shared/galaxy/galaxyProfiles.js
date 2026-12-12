// 六星系的可飞行配置：把银河坐标（ly，太阳为原点）换算成游戏世界坐标（米，地球为原点）。
//
// 坐标事实（00_银河坐标与相对位置.md）：
//   X 指向银心，Y 指向贝塔象限，Z 为北银极；太阳为原点。
// 游戏世界：Y 轴向上，黄道面是 XZ 平面，所以映射为 game = [x, z, y]（光年 → 米）。
// 每颗行星再按 orbit_au / 相位绕本星系主星摆放；六个星系之间的相对位置不做任何压缩或挪动。
import { GALAXY_SYSTEMS } from './galaxyData.js';
import { AU_m, EARTH_HELIO_POS_m } from '../solar/solarBodies.js';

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

const ATMO_NONE = {
  top_m: 0, hR_m: 8e3, hM_m: 1.2e3,
  betaR: [0, 0, 0], betaM: 0, mieG: 0.76, sunIntensity: 22.0, steps: 12,
};

const LIGHTING = {
  sun: 3.6, hemi: 0.36, ambient: 0.26,
  sky: 0x9fc4ff, ground: 0x1a2233, ambientColor: 0x223344,
};

/** 云层：星系行星直接复用地球那张卫星云图与同一套云量参数 */
const CLOUD_TEXTURE = 'app://bundle/assets/textures/earth_clouds_8k.jpg';
// 云量按行星分类给：类地/海洋最厚，贫瘠/气态按比例，无大气岩体（D 类等）不挂云
const CLOUD_DENSITY = { M: 1, O: 1, T: 1, L: 0.6, K: 0.4, J: 0.85, I: 0.85, H: 0.85, P: 0.35 };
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
export const GALAXY_DETAIL_TEX = 'app://bundle/assets/textures/terrain_diff_4k.jpg';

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
      solar: { key: sys.star.key, name: sys.star.name, radius_m: sys.star.radius, mapColor: sys.star.color, type: 'star' },
      galaxy: { systemId: sys.id, systemName: meta.name, star: true },
    };
    for (const p of sys.planets) {
      const data = meta.planets.find((v) => v.id === p.id);
      const g = (data?.gravity_g ?? 1) * 9.81;
      out[p.key] = {
        name: `${p.name}（${meta.name}）`,
        radius_m: p.radius,
        gravity_surface: g,
        mu: g * p.radius * p.radius,
        startAltitude_m: 0,
        // 星系行星走轻量球体渲染，不启用大气/地形 LOD；top_m=0 表示无大气
        atmo: ATMO_NONE,
        lighting: LIGHTING,
        sunDir: [0, 1, 0],
        orbitPos_m: p.pos.slice(),
        clouds: cloudCfg(p.cls, p.radius),
        terrain: {
          continentAmp: 0, ridgeBias: 0.3, mountainAmp: 0, detailAmp: 0, seed: 7, craterAmp: 0,
        },
        palette: paletteFromColor(p.color),
        mapColor: p.color,
        type: 'planet',
        textures: {
          global: `app://bundle/${p.tex}/albedo.webp`,
          normal: `app://bundle/${p.tex}/normal.webp`,
          detail: GALAXY_DETAIL_TEX,
          // 与地球同档：细节平铺密度翻倍（1024 → 2048），近距离颗粒尺度与地球一致，
          // 否则同一张 detail 贴图铺得稀一半，看着比地球"糊"、像塑料。
          tilesPerFace: 2048,
          globalUOffset: 0,
          detailContrast: 0.45,
          detailBase: 0.78,
          tintWeight: 0.12,
          normalScale: 0.6,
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
        lod: { baseLevel: 1, baseGrid: 64, maxLevel: 8, maxChunks: 900, cacheMax: 1400 },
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
