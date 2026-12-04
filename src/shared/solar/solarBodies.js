// 真实太阳系数据表：半径 / 轨道半长轴（AU）/ J2000 平均黄经 / 自转周期 / 转轴倾角 / 贴图。
// 口径：半径为真实值，轨道按真实半长轴等比放大；自转周期为真实恒星日（负值 = 逆行）。
// 地球位置刻意按现有 SUN_DIR 反向摆放，保证地面看到的太阳方向与旧版一致（视觉零回归）。

const AU = 1.495978707e11;
const DEG = Math.PI / 180;

const SUN_DIR_REF = (() => {
  const v = [0.62, 0.32, 0.72];
  const l = Math.hypot(v[0], v[1], v[2]);
  return v.map((x) => x / l);
})();

/** 地球的日心位置：放在 -SUN_DIR × 1 AU，使地面上看到的太阳正好在 SUN_DIR 方向 */
export const EARTH_HELIO_POS_m = SUN_DIR_REF.map((v) => -v * AU);
/** 游戏世界坐标以地球为原点（保持物理/地形全部地球相对），
 *  orbitPos_m = 日心位置 − 地球日心位置；helioPos_m = 真实日心位置（星图用）。 */
function gamePos(helioPos) {
  return [helioPos[0] - EARTH_HELIO_POS_m[0], helioPos[1] - EARTH_HELIO_POS_m[1], helioPos[2] - EARTH_HELIO_POS_m[2]];
}

function helio(au, lonDeg) {
  const r = au * AU;
  const l = lonDeg * DEG;
  // 黄道面 = XZ 平面（y 向上），自西向东逆时针
  return [r * Math.cos(l), 0, -r * Math.sin(l)];
}

function bodyPos(au, lonDeg) {
  const h = helio(au, lonDeg);
  return { orbitPos_m: gamePos(h), helioPos_m: h };
}

// 月球相对地球的偏移（沿用原配置，保证旧场景不变）
const MOON_OFFSET_m = [3.19e8, 0.88e8, 1.96e8];

const TEX = 'app://bundle/assets/textures/solar/';

export const SOLAR_BODIES = [
  {
    key: 'sun', name: '太阳 Sun', type: 'star',
    radius_m: 696.34e6, gravity_surface: 274,
    orbitPos_m: gamePos([0, 0, 0]),
    helioPos_m: [0, 0, 0],
    rotation_s: 25.38 * 86400, tilt_deg: 7.25,
    texture: TEX + '2k_sun.jpg',
    mapColor: [1.0, 0.85, 0.45],
    detailed: false,
  },
  {
    key: 'mercury', name: '水星 Mercury', type: 'planet',
    radius_m: 2439.7e3, gravity_surface: 3.70,
    ...bodyPos(0.387098, 252.25),
    rotation_s: 58.646 * 86400, tilt_deg: 0.034,
    texture: TEX + '2k_mercury.jpg',
    mapColor: [0.62, 0.60, 0.57],
    detailed: false,
  },
  {
    key: 'venus', name: '金星 Venus', type: 'planet',
    radius_m: 6051.8e3, gravity_surface: 8.87,
    ...bodyPos(0.723332, 181.98),
    rotation_s: -243.025 * 86400, tilt_deg: 177.36,
    texture: TEX + '2k_venus_surface.jpg',
    mapColor: [0.86, 0.76, 0.52],
    detailed: false,
  },
  {
    key: 'earth', name: '地球 Earth', type: 'planet',
    radius_m: 6371e3, gravity_surface: 9.81,
    orbitPos_m: [0, 0, 0],
    helioPos_m: EARTH_HELIO_POS_m.slice(),
    rotation_s: 23.9345 * 3600, tilt_deg: 23.44,
    texture: 'app://bundle/assets/textures/earth_day_8k.jpg',
    mapColor: [0.30, 0.52, 0.88],
    detailed: true,
  },
  {
    key: 'moon', name: '月球 Moon', type: 'moon',
    radius_m: 1737.4e3, gravity_surface: 1.62,
    orbitPos_m: MOON_OFFSET_m.slice(),
    helioPos_m: [
      EARTH_HELIO_POS_m[0] + MOON_OFFSET_m[0],
      EARTH_HELIO_POS_m[1] + MOON_OFFSET_m[1],
      EARTH_HELIO_POS_m[2] + MOON_OFFSET_m[2],
    ],
    rotation_s: 27.3217 * 86400, tilt_deg: 6.68,
    texture: 'app://bundle/assets/textures/moon_day_8k.jpg',
    mapColor: [0.60, 0.60, 0.62],
    detailed: true,
  },
  {
    key: 'mars', name: '火星 Mars', type: 'planet',
    radius_m: 3389.5e3, gravity_surface: 3.72,
    ...bodyPos(1.523679, 355.45),
    rotation_s: 24.6229 * 3600, tilt_deg: 25.19,
    texture: TEX + '2k_mars.jpg',
    mapColor: [0.80, 0.42, 0.28],
    detailed: false,
  },
  {
    key: 'jupiter', name: '木星 Jupiter', type: 'planet',
    radius_m: 69.911e6, gravity_surface: 24.79,
    ...bodyPos(5.2044, 34.40),
    rotation_s: 9.925 * 3600, tilt_deg: 3.13,
    texture: TEX + '2k_jupiter.jpg',
    mapColor: [0.82, 0.70, 0.55],
    detailed: false,
  },
  {
    key: 'saturn', name: '土星 Saturn', type: 'planet',
    radius_m: 58.232e6, gravity_surface: 10.44,
    ...bodyPos(9.5826, 49.94),
    rotation_s: 10.656 * 3600, tilt_deg: 26.73,
    texture: TEX + '2k_saturn.jpg',
    mapColor: [0.86, 0.77, 0.55],
    detailed: false,
    ring: {
      texture: TEX + '2k_saturn_ring_alpha.png',
      innerR: 1.24,       // 内径（土星半径倍数）
      outerR: 2.27,       // 外径
      color: 0xcdbb9a,
    },
  },
  {
    key: 'uranus', name: '天王星 Uranus', type: 'planet',
    radius_m: 25.362e6, gravity_surface: 8.69,
    ...bodyPos(19.2184, 313.23),
    rotation_s: -17.24 * 3600, tilt_deg: 97.77,
    texture: TEX + '2k_uranus.jpg',
    mapColor: [0.55, 0.82, 0.86],
    detailed: false,
  },
  {
    key: 'neptune', name: '海王星 Neptune', type: 'planet',
    radius_m: 24.622e6, gravity_surface: 11.15,
    ...bodyPos(30.07, 304.88),
    rotation_s: 16.11 * 3600, tilt_deg: 28.32,
    texture: TEX + '2k_neptune.jpg',
    mapColor: [0.30, 0.44, 0.88],
    detailed: false,
  },
  {
    key: 'ceres', name: '谷神星 Ceres', type: 'dwarf',
    radius_m: 469.7e3, gravity_surface: 0.27,
    ...bodyPos(2.77, 95.99),
    rotation_s: 9.074 * 3600, tilt_deg: 4.0,
    texture: TEX + '2k_ceres_fictional.jpg',
    mapColor: [0.58, 0.56, 0.54],
    detailed: false,
  },
  {
    key: 'haumea', name: '妊神星 Haumea', type: 'dwarf',
    radius_m: 780e3, gravity_surface: 0.44,
    ...bodyPos(43.13, 227.0),
    rotation_s: 3.915 * 3600, tilt_deg: 0,
    texture: TEX + '2k_haumea_fictional.jpg',
    mapColor: [0.72, 0.70, 0.68],
    detailed: false,
  },
  {
    key: 'makemake', name: '鸟神星 Makemake', type: 'dwarf',
    radius_m: 715e3, gravity_surface: 0.50,
    ...bodyPos(45.79, 262.0),
    rotation_s: 22.83 * 3600, tilt_deg: 0,
    texture: TEX + '2k_makemake_fictional.jpg',
    mapColor: [0.66, 0.50, 0.40],
    detailed: false,
  },
  {
    key: 'eris', name: '阋神星 Eris', type: 'dwarf',
    radius_m: 1163e3, gravity_surface: 0.82,
    ...bodyPos(67.78, 36.0),
    rotation_s: 15.79 * 3600, tilt_deg: 0,
    texture: TEX + '2k_eris_fictional.jpg',
    mapColor: [0.74, 0.72, 0.70],
    detailed: false,
  },
];

export const SOLAR_BY_KEY = Object.fromEntries(SOLAR_BODIES.map((b) => [b.key, b]));
export const AU_m = AU;
