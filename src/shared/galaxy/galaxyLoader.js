// 星系数据规范化：把 assets/galaxies 下的手写 JSON 补全成星图与飞行共用的结构。
//
// 数据分层（一个文件夹一个星系，丢进去就能用）：
//   assets/galaxies/<大星系>/galaxy.json          大星系只做标识（名称/银盘半径/太阳位置/象限）
//   assets/galaxies/<大星系>/<小星系>/system.json  小星系：所属大星系、象限、银河坐标、主星、行星
//
// 这里只做纯数据换算，不碰文件系统，主进程与渲染进程都能用。

// 行星等级配色（与 tools/build_galaxy_assets.py 的 CLASS_COLORS 保持一致）
const CLASS_COLORS = {
  M: '#7fd0ff', K: '#9fe0b0', L: '#d8c48a', G: '#e6d6a2', F: '#ffd39a',
  D: '#b8c4d2', I: '#8fb9dd', J: '#e2b87c',
};
const DEFAULT_PLANET_COLOR = '#c8d4e0';

const TAU = Math.PI * 2;
// 星图相位：相邻轨道按黄金角均布，真实相位数据本来就没有，这样比随机更均匀
const GOLDEN = 2.399963229728653;

const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
const vec3 = (v, d) => (Array.isArray(v) && v.length >= 3
  ? [num(v[0], d[0]), num(v[1], d[1]), num(v[2], d[2])]
  : d.slice());

/** 行星：id/类型/大小/轨道/相位缺省时都能补齐 */
export function normalizePlanet(raw, systemId, index) {
  const id = String(raw?.id ?? `planet-${index + 1}`);
  const cls = String(raw?.cls ?? 'D');
  return {
    id,
    name: String(raw?.name ?? id),
    cls,
    color: raw?.color ?? CLASS_COLORS[cls] ?? DEFAULT_PLANET_COLOR,
    diameter_km: num(raw?.diameter_km, 1000),
    gravity_g: num(raw?.gravity_g, 1),
    moons: num(raw?.moons, 0),
    orbit_au: num(raw?.orbit_au, 0.5 + index * 0.4),
    period_days: num(raw?.period_days, 365),
    angle: Math.round((((num(raw?.angle, (index * GOLDEN) % TAU) % TAU) + TAU) % TAU) * 1e4) / 1e4,
    atmosphere: String(raw?.atmosphere ?? '未知'),
    note: String(raw?.note ?? ''),
    ring: Boolean(raw?.ring),
    // 贴图目录固定约定：assets/galaxy/<星系 id>/<行星 id>/，也可以在 JSON 里显式覆盖
    tex: String(raw?.tex ?? `assets/galaxy/${systemId}/${id}`),
  };
}

/** 小星系：所属大星系 + 象限 + 银河坐标（ly，太阳为原点）+ 主星 + 行星 */
export function normalizeSystem(raw, fallbackGalaxyId) {
  const id = String(raw?.id ?? 'unknown');
  const ly = vec3(raw?.ly, [0, 0, 0]);
  const distance = Math.hypot(ly[0], ly[1], ly[2]);
  const planets = (Array.isArray(raw?.planets) ? raw.planets : [])
    .map((p, i) => normalizePlanet(p, id, i))
    .sort((a, b) => a.orbit_au - b.orbit_au);
  const star = raw?.star ?? {};
  return {
    id,
    name: String(raw?.name ?? id),
    en: String(raw?.en ?? id),
    galaxy: String(raw?.galaxy ?? fallbackGalaxyId ?? ''),
    quadrant: String(raw?.quadrant ?? 'α'),
    sector: String(raw?.sector ?? ''),
    order: num(raw?.order, 999),
    ly,
    distance_ly: num(raw?.distance_ly, Math.round(distance * 10) / 10),
    star: {
      name: String(star.name ?? id),
      cls: String(star.cls ?? 'G'),
      color: star.color ?? '#ffe6b3',
      label: String(star.label ?? ''),
    },
    planets,
  };
}

/** 大星系：只保留标识信息，星图用它画银盘 / 太阳位置 */
export function normalizeGalaxy(raw) {
  const id = String(raw?.id ?? 'unknown');
  return {
    id,
    name: String(raw?.name ?? id),
    en: String(raw?.en ?? id),
    type: String(raw?.type ?? 'barred-spiral'),
    discRadius_ly: num(raw?.discRadius_ly, 50000),
    center: { name: String(raw?.center?.name ?? '银心') },
    sol: {
      name: String(raw?.sol?.name ?? '太阳系'),
      fromCore_ly: num(raw?.sol?.fromCore_ly, 26000),
      quadrant: String(raw?.sol?.quadrant ?? 'α'),
    },
    quadrants: Array.isArray(raw?.quadrants) ? raw.quadrants.map((q) => ({
      id: String(q?.id ?? ''),
      name: String(q?.name ?? ''),
      explored: q?.explored !== false,
    })) : [],
  };
}

/** 汇总注册表：系统按 order 排，缺省时排在已有序号之后 */
export function buildRegistry(rawGalaxies, rawSystems) {
  const galaxies = (rawGalaxies ?? [])
    .filter((g) => g && g.id)
    .map(normalizeGalaxy)
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const systems = (rawSystems ?? [])
    .filter((s) => s && s.id)
    .map((s) => normalizeSystem(s, s.galaxy))
    .sort((a, b) => (a.order - b.order) || String(a.id).localeCompare(String(b.id)));
  return { galaxies, systems };
}