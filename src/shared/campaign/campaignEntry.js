// 战役入口配置（entry）解析与通用工具。
// 战役 JSON 可以在 entry 中声明：玩家出生方式、指定/可选玩家舰、可选舰队编成、入场标题与镜头。
// 这里只做纯数据归一化，不依赖 DOM / Electron，开始界面与主循环共用同一套口径。

export const CAMPAIGN_FLEET_ID = 'campaign-player-fleet';

const PLACEMENT_KEYS = ['orbit', 'fixed', 'patrol', 'dockedTo'];

const asArray = (v) => (Array.isArray(v) ? v : []);
const clampInt = (v, min, max, def) => {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, n));
};

/** 该对象是否带有效的场景部署（轨道 / 定点 / 巡逻 / 停靠） */
export function hasPlacement(obj) {
  if (!obj || typeof obj !== 'object') return false;
  return PLACEMENT_KEYS.some((k) => obj[k] && typeof obj[k] === 'object');
}

/** 只取部署相关字段，避免把其它字段带进覆盖对象 */
export function pickPlacement(obj) {
  const out = {};
  if (!obj || typeof obj !== 'object') return null;
  let any = false;
  for (const k of PLACEMENT_KEYS) {
    if (obj[k] && typeof obj[k] === 'object') {
      out[k] = JSON.parse(JSON.stringify(obj[k]));
      any = true;
    }
  }
  if (!any) return null;
  // 显式 placement 字段同步（供 placementOf 判断）
  if (out.patrol) out.placement = 'patrol';
  else if (out.fixed) out.placement = 'fixed';
  else if (out.orbit) out.placement = 'orbit';
  else if (out.dockedTo) out.placement = 'orbit';
  return out;
}

/** 清掉飞船定义上原有的部署字段，再写入新的部署（不修改原对象） */
export function withPlacement(def, placement) {
  const clean = { ...def };
  for (const k of PLACEMENT_KEYS) delete clean[k];
  delete clean.placement;
  const p = pickPlacement(placement);
  if (p) Object.assign(clean, p);
  return clean;
}

function normalizePlayerSpec(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const s = raw.trim();
    return s ? { shipId: s, classId: '' } : null;
  }
  if (typeof raw !== 'object') return null;
  const shipIdRaw = raw.shipId ?? raw.unitId ?? raw.id ?? '';
  const classIdRaw = raw.classId ?? raw.class ?? '';
  const shipId = String(shipIdRaw || '').trim();
  const classId = String(classIdRaw || '').trim();
  if (!shipId && !classId) return null;
  return { ...raw, shipId, classId };
}

function normalizeFleetList(raw, maxFleet) {
  const src = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' ? (raw.items ?? raw.composition ?? raw.preset ?? raw.defaults ?? []) : []);
  const out = [];
  let total = 0;
  for (const it of asArray(src)) {
    let classId = '';
    let count = 1;
    if (typeof it === 'string') classId = it.trim();
    else if (it && typeof it === 'object') {
      classId = String(it.classId ?? it.class ?? it.id ?? '').trim();
      count = clampInt(it.count ?? it.num ?? it.qty ?? 1, 0, maxFleet, 1);
    }
    if (!classId || count <= 0) continue;
    const room = Math.max(0, maxFleet - total);
    if (room <= 0) break;
    const n = Math.min(count, room);
    out.push({ classId, count: n });
    total += n;
  }
  return out;
}

/** 归一化战役 entry（兼容 v1 旧战役：没有 entry 时全部取默认值） */
export function normalizeCampaignEntry(campaign) {
  const data = campaign && typeof campaign === 'object' ? campaign : {};
  const raw = data.entry && typeof data.entry === 'object' ? data.entry : {};
  const player = normalizePlayerSpec(raw.player ?? data.player ?? null);

  // entry.player.placement 是战役指定玩家舰的专属出生地；entry.spawn 是程序指定的通用玩家出生地
  const playerPlacement = pickPlacement(player?.placement ?? null);
  if (player) delete player.placement;
  // 出生地：程序指定的玩家出生地（玩家未被战役指定船时使用；指定船无专属出生地时也兜底）
  const spawn = pickPlacement(raw.spawn ?? raw.playerSpawn ?? data.playerSpawn ?? null) ?? playerPlacement;

  // 是否允许玩家在战役页签里自行指定玩家舰
  let allowPlayerSelect = true;
  if (raw.allowPlayerSelect != null) allowPlayerSelect = !!raw.allowPlayerSelect;
  else if (raw.playerSelect && typeof raw.playerSelect === 'object') {
    if (raw.playerSelect.enabled != null) allowPlayerSelect = !!raw.playerSelect.enabled;
  } else if (raw.playerSelect != null) allowPlayerSelect = !!raw.playerSelect;
  if (player) allowPlayerSelect = false;   // 战役已经指定玩家舰时，选择区锁定

  // 舰队选择
  const fleetRaw = raw.fleetSelect;
  let allowFleetSelect = false;
  if (raw.allowFleetSelect != null) allowFleetSelect = !!raw.allowFleetSelect;
  else if (typeof fleetRaw === 'boolean') allowFleetSelect = fleetRaw;
  else if (fleetRaw && typeof fleetRaw === 'object' && fleetRaw.enabled != null) allowFleetSelect = !!fleetRaw.enabled;
  else if (raw.allowFleet != null) allowFleetSelect = !!raw.allowFleet;

  const maxFleet = clampInt(
    raw.maxFleet ?? raw.fleetMax ?? data.maxFleet ?? (fleetRaw && typeof fleetRaw === 'object' ? fleetRaw.max ?? fleetRaw.maxCount : null) ?? 20,
    0, 200, 20,
  );

  // 默认 / 预设舰队（数组，元素可为 {classId,count} 或 classId 字符串）
  const defaultFleet = normalizeFleetList(
    raw.fleet ?? (fleetRaw && typeof fleetRaw === 'object' ? (fleetRaw.defaults ?? fleetRaw.preset ?? fleetRaw.fleet) : null),
    maxFleet,
  );

  // 禁用 / 白名单舰船类
  const denied = new Set();
  const addList = (v) => { for (const x of asArray(v)) if (typeof x === 'string' && x.trim()) denied.add(x.trim()); };
  addList(raw.denyClasses ?? raw.deniedClasses ?? raw.disabledClasses);
  addList(raw.playerDenyClasses ?? raw.player?.denyClasses);
  addList(raw.fleetDenyClasses ?? raw.fleetSelect?.denyClasses ?? fleetRaw?.denyClasses);
  const playerAllowed = asArray(raw.playerAllowedClasses ?? raw.player?.allowedClasses ?? raw.allowClasses).filter((x) => typeof x === 'string');
  const fleetAllowed = asArray(raw.fleetAllowedClasses ?? raw.fleetSelect?.allowedClasses ?? fleetRaw?.allowedClasses ?? raw.allowClasses).filter((x) => typeof x === 'string');

  // 入场标题 + 绕玩家飞一圈的镜头
  let intro = { enabled: true };
  if (raw.intro === false) intro = { enabled: false };
  else if (raw.intro && typeof raw.intro === 'object') intro = { ...raw.intro };
  const introCfg = {
    enabled: intro.enabled !== false,
    title: String(intro.title ?? raw.title ?? data.name ?? data.id ?? ''),
    subtitle: String(intro.subtitle ?? data.description ?? ''),
    seconds: Math.max(0.5, Math.min(20, Number(intro.seconds ?? intro.duration ?? 4.2) || 4.2)),
    turns: Math.max(0.25, Math.min(4, Math.abs(Number(intro.turns ?? intro.orbitTurns ?? 1) || 1))),
    direction: intro.direction === 'reverse' ? -1 : 1,
    // orbit:false → 只显示蓝色标题，不做绕舰镜头（例如开场直接在曲速里的战役）
    orbit: intro.orbit !== false,
    radiusMul: Math.max(0.6, Math.min(6, Number(intro.radiusMul ?? 1.9) || 1.9)),
    startAngle: Number.isFinite(Number(intro.startAngle)) ? Number(intro.startAngle) : 0.85,
    heightMul: Math.max(-1, Math.min(2, Number(intro.heightMul ?? 0.26) || 0.26)),
  };

  return {
    raw,
    player,
    playerPlacement,
    spawn,
    allowPlayerSelect,
    allowFleetSelect,
    maxFleet,
    defaultFleet,
    denied,
    playerAllowed: playerAllowed.length ? new Set(playerAllowed) : null,
    fleetAllowed: fleetAllowed.length ? new Set(fleetAllowed) : null,
    intro: introCfg,
    title: introCfg.title,
  };
}

/** 某舰船类是否在指定范围内被战役禁用（scope: 'player' | 'fleet'） */
export function isClassDenied(entry, classId, scope = 'player') {
  const id = String(classId ?? '');
  if (!id || !entry) return false;
  if (entry.denied?.has(id)) return true;
  const allow = scope === 'fleet' ? entry.fleetAllowed : entry.playerAllowed;
  if (allow && !allow.has(id)) return true;
  return false;
}

/** 在给定飞船定义中找战役指定的玩家舰（先 id 再 classId；优先已部署实例） */
export function findForcedPlayerDef(defs, entry) {
  const spec = entry?.player;
  if (!spec) return null;
  const list = Array.isArray(defs) ? defs : [];
  const idKey = String(spec.shipId ?? '');
  const clsKey = String(spec.classId ?? '');
  if (idKey) {
    const exact = list.find((d) => String(d.id) === idKey);
    if (exact) return exact;
  }
  // 字符串写法（entry.player: "galaxy" / "enterprise-d"）可能写的是 classId 或单位 id
  const probe = clsKey || idKey;
  if (!probe) return null;
  return list.find((d) => String(d.id) === probe)
    ?? list.find((d) => String(d.classId ?? d.id) === probe)
    ?? null;
}

/** 战役预设或玩家选择的舰队编成 → 规范化列表 */
export function resolveFleetList(entry, choiceFleet) {
  const max = entry?.maxFleet ?? 20;
  const picked = (entry?.allowFleetSelect && Array.isArray(choiceFleet)) ? choiceFleet : entry?.defaultFleet;
  return normalizeFleetList(picked, max)
    .filter((it) => !isClassDenied(entry, it.classId, 'fleet'));
}
