// 场景数据模型：星系内单位的部署方式（轨道 / 定点 / 巡逻航线）。
//
// 坐标系约定：
//   - 游戏世界坐标 = 以地球为原点（与 PlanetFlight 一致）。
//   - 场景编辑器与星图使用日心坐标（太阳 = 0），便于显示整个太阳系。
//   - ships/index.json 里的 deep-space / patrol 坐标统一存日心坐标（helio），
//     进入游戏时再换算成游戏世界坐标。
import { SOLAR_BY_KEY, EARTH_HELIO_POS_m, AU_m } from '../solar/solarBodies.js';
import { GALAXY_PROFILES } from '../galaxy/galaxyProfiles.js';

/** 每颗星球推荐默认轨道高度（km）。用于编辑器默认值与无配置时的兜底。 */
export const DEFAULT_ORBIT_KM = {
  sun: 1000,
  mercury: 400,
  venus: 600,
  earth: 1200,
  moon: 300,
  mars: 500,
  jupiter: 6000,
  saturn: 6000,
  uranus: 4000,
  neptune: 4000,
  ceres: 300,
  haumea: 300,
  makemake: 300,
  eris: 300,
};

export function defaultOrbitKm(bodyKey) {
  const fixed = DEFAULT_ORBIT_KM[bodyKey];
  if (fixed) return fixed;
  // 六星系行星：按半径给一个不会落进星球内部的默认轨道（约 0.08R，最少 300 km）
  const gx = GALAXY_PROFILES[bodyKey];
  if (gx?.radius_m) return Math.max(300, Math.round(gx.radius_m / 1000 * 0.08));
  return 600;
}

/** 星球“附近区域检测”半径（米）：至少 5000 km，大行星按 40 倍半径。
 *  放大后地球约 25.5 万公里，可把停在 18.58 万公里高的博格方块等外围单位也算进地球名下。 */
export function detectionRadiusM(bodyKey) {
  const b = SOLAR_BY_KEY[bodyKey] ?? GALAXY_PROFILES[bodyKey];
  if (!b) return 5e6;
  return Math.max(5e6, (b.radius_m ?? 0) * 40);
}

/** 日心坐标 → 游戏世界坐标（地球为中心） */
export function helioToGame(p) {
  return [
    (p?.[0] ?? 0) - EARTH_HELIO_POS_m[0],
    (p?.[1] ?? 0) - EARTH_HELIO_POS_m[1],
    (p?.[2] ?? 0) - EARTH_HELIO_POS_m[2],
  ];
}

/** 游戏世界坐标 → 日心坐标 */
export function gameToHelio(p) {
  return [
    (p?.[0] ?? 0) + EARTH_HELIO_POS_m[0],
    (p?.[1] ?? 0) + EARTH_HELIO_POS_m[1],
    (p?.[2] ?? 0) + EARTH_HELIO_POS_m[2],
  ];
}

/** 星球日心位置（米）：太阳系查 SOLAR_BY_KEY，六星系查 GALAXY_PROFILES（游戏坐标 → 日心） */
export function bodyHelioPos(bodyKey) {
  const solar = SOLAR_BY_KEY[bodyKey]?.helioPos_m;
  if (solar) return solar.slice();
  const gx = GALAXY_PROFILES[bodyKey]?.orbitPos_m;
  if (gx) return gameToHelio(gx);
  return SOLAR_BY_KEY.earth.helioPos_m.slice();
}

/** 星球游戏坐标（米）：太阳系查 SOLAR_BY_KEY，六星系查 GALAXY_PROFILES */
export function bodyGamePos(bodyKey) {
  return (SOLAR_BY_KEY[bodyKey]?.orbitPos_m
    ?? GALAXY_PROFILES[bodyKey]?.orbitPos_m
    ?? [0, 0, 0]).slice();
}

// 星图归类候选：太阳系行星/卫星 + 各星系行星（都换算成日心坐标），统一参与“最近天体”比较。
// 深空定点单位无论落在哪个星系附近，都必须归到离它最近的那颗天体，不能漏归类。
const NEAREST_BODY_POS = (() => {
  const list = [];
  for (const b of Object.values(SOLAR_BY_KEY)) {
    if (!b || b.key === 'sun' || !b.helioPos_m) continue;
    list.push({ key: b.key, pos: b.helioPos_m });
  }
  for (const [key, b] of Object.entries(GALAXY_PROFILES)) {
    if (!b || !b.orbitPos_m || b.type === 'star' || key.endsWith(':star')) continue;
    list.push({ key, pos: gameToHelio(b.orbitPos_m) });
  }
  return list;
})();

/** 日心坐标里离它最近的星球 key（巡逻/深空单位用于星图归类；覆盖太阳系 + 各星系天体） */
export function nearestBodyKeyHelio(p) {
  const x = p?.[0] ?? 0, y = p?.[1] ?? 0, z = p?.[2] ?? 0;
  let best = 'earth', bestD = Infinity;
  for (const b of NEAREST_BODY_POS) {
    const q = b.pos;
    const dx = x - q[0], dy = y - q[1], dz = z - q[2];
    // 远域量级 ~1e20 m，按相对差用 hypot 比较距离即可
    const d = Math.hypot(dx, dy, dz);
    if (d < bestD) { bestD = d; best = b.key; }
  }
  return best;
}

/** 判定实例的部署类型。兼容旧存档：有 orbit 就是轨道，默认绕地球。 */
export function placementOf(inst = {}) {
  if (inst.placement === 'patrol' || inst.placement === 'fixed' || inst.placement === 'orbit') {
    return inst.placement;
  }
  if (inst.patrol) return 'patrol';
  return 'orbit';
}

/** 轨道倾角/升交点 → 轨道平面基向量（与游戏内原算法一致） */
export function orbitBasis(incDeg = 28, nodeDeg = 20) {
  const i = (Number(incDeg) || 0) * Math.PI / 180;
  const Om = (Number(nodeDeg) || 0) * Math.PI / 180;
  const n = [Math.sin(i) * Math.cos(Om), Math.cos(i), Math.sin(i) * Math.sin(Om)];
  let e1 = [0, n[2], -n[1]];
  const l1 = Math.hypot(e1[0], e1[1], e1[2]) || 1;
  e1 = e1.map((v) => v / l1);
  const e2 = [
    n[1] * e1[2] - n[2] * e1[1],
    n[2] * e1[0] - n[0] * e1[2],
    n[0] * e1[1] - n[1] * e1[0],
  ];
  return { normal: n, e1, e2 };
}

/** 轨道相位 → 相对星球中心的偏移（米）；direction = retrograde 时沿反方向转 */
export function orbitOffset(bodyKey, orbit = {}) {
  const b = SOLAR_BY_KEY[bodyKey] ?? SOLAR_BY_KEY.earth;
  const R = (b.radius_m ?? 6371e3) + (Number(orbit.alt_m) || defaultOrbitKm(bodyKey) * 1000);
  const { e1, e2 } = orbitBasis(orbit.inc_deg, orbit.node_deg);
  // direction 只影响公转方向，不改变相位位置
  const phase = Number(orbit.phase) || 0;
  const c = Math.cos(phase), s = Math.sin(phase);
  return [
    (e1[0] * c + e2[0] * s) * R,
    (e1[1] * c + e2[1] * s) * R,
    (e1[2] * c + e2[2] * s) * R,
  ];
}

/** 轨道相位 → 星球中心 + 相对偏移（游戏坐标） */
export function orbitPositionGame(bodyKey, orbit = {}) {
  const c = bodyGamePos(bodyKey);
  const r = orbitOffset(bodyKey, orbit);
  return [c[0] + r[0], c[1] + r[1], c[2] + r[2]];
}

/** 轨道相位 → 星球中心 + 相对偏移（日心坐标，编辑器/星图用） */
export function orbitPositionHelio(bodyKey, orbit = {}) {
  const c = bodyHelioPos(bodyKey);
  const r = orbitOffset(bodyKey, orbit);
  return [c[0] + r[0], c[1] + r[1], c[2] + r[2]];
}

/** 默认轨道参数（编辑器“新建单位”与旧存档补全共用） */
export function defaultOrbit(bodyKey = 'earth', overrides = {}) {
  return {
    bodyKey,
    alt_m: defaultOrbitKm(bodyKey) * 1000,
    inc_deg: 28,
    node_deg: 20,
    phase: 0,
    direction: 'prograde',
    aboveStart: false,
    lateral_m: 0,
    ...overrides,
  };
}

/** 场景编辑器内的显示用位置（日心坐标） */
export function instanceScenePos(inst, classDef = null) {
  const placement = placementOf(inst);
  if (placement === 'patrol') {
    const pts = inst.patrol?.waypoints_helio_m;
    if (Array.isArray(pts) && pts.length) return pts[0].slice();
    return bodyHelioPos(inst.patrol?.bodyKey ?? 'earth');
  }
  if (placement === 'fixed') {
    if (inst.fixed?.bodyKey) {
      return orbitPositionHelio(inst.fixed.bodyKey, {
        ...inst.fixed,
        alt_m: inst.fixed.alt_m ?? defaultOrbitKm(inst.fixed.bodyKey) * 1000,
      });
    }
    return (inst.fixed?.position_helio_m ?? [0, 0, 0]).slice();
  }
  const orbit = inst.orbit ?? defaultOrbit(classDef?.orbit?.bodyKey ?? 'earth');
  return orbitPositionHelio(orbit.bodyKey ?? 'earth', orbit);
}

export { AU_m };
