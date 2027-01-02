// 飞船文件夹标准（玩家 / 友舰 / 敌舰统一格式）
//
// ships/
//   index.json                  { schemaVersion, ships: ["id", ...] }
//   <id>/
//     ship.json                 本文件定义的配置
//     <model>.glb               模型（可相对引用其它飞船文件夹）
//     audio/*.mp3               可选的每艘船独立音效
//
// 坐标系约定（所有标记点都用这套局部坐标，单位：米）：
//   +Z = 船头，+Y = 舰体上方，原点 = 模型包围盒中心。
//   游戏与编辑器都会把模型按 length_m 缩放到这个坐标系后再对齐标记点。

import { defaultOrbitKm } from '../scenario/scenario.js';
import { normalizeFleet } from '../fleet/formation.js';
import { collidersLocalAABB } from '../colliders.js';

export const SHIP_SCHEMA_VERSION = 1;

// 光子鱼雷默认颜色（比最初的示例橙 #ff8a33 更偏红；旧默认值在 photonTorpedo.setColor 里按“未改色”兼容）
export const DEFAULT_TORPEDO_COLOR = '#ff490a';
// 相位光束默认颜色：黄色（改过色的舰仍用各自 ship.json 里的颜色）
export const DEFAULT_PHASER_COLOR = '#ffd147';
// 牵引光束默认颜色：蓝色
export const DEFAULT_TRACTOR_COLOR = '#4db8ff';

export const DEFAULT_AUDIO_URLS = {
  phaser: 'app://bundle/assets/audio/PhaserFire_20s.wav',
  // 发射点模式（emitter）用的相位炮音效；相位阵列环仍用上面的 phaser
  phaserEmitter: 'app://bundle/assets/audio/PhaserFire_20s.wav',
  torpedoLaunch: 'app://bundle/assets/audio/TorpedoLaunch.mp3',
  torpedoHit: 'app://bundle/assets/audio/TorpedoHit.mp3',
  pulse: 'app://bundle/assets/audio/PulseCannon.wav',
  tractor: 'app://bundle/assets/audio/TractorBeamLoop.wav',
};

export const DEFAULT_AUDIO_VOLUMES = {
  phaser: 0.4,
  phaserEmitter: 0.4,
  torpedoLaunch: 2.4,
  torpedoHit: 0.5,
  pulse: 0.55,
  tractor: 0.55,
};

const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
const vec3 = (v, d) => (Array.isArray(v) && v.length === 3
  ? v.map((x, i) => num(x, d[i]))
  : d.slice());


/** 自动默认牵引发射点：靠近舰体中心、贴着下表面的点（无碰撞体时按舰长给中心偏下兜底） */
function autoTractorEmitter(def, lengthM) {
  try {
    if (Array.isArray(def.colliders) && def.colliders.length) {
      const b = collidersLocalAABB(def.colliders);
      if (Number.isFinite(b.min[0]) && Number.isFinite(b.max[0])) {
        return [
          (b.min[0] + b.max[0]) * 0.5,
          b.min[1],
          (b.min[2] + b.max[2]) * 0.5,
        ];
      }
    }
  } catch { /* 用兜底 */ }
  return [0, -Math.max(0.5, lengthM * 0.08), 0];
}

/** 单舰光照特调（只列对「单艘船的材质/发光」有意义的布光参数；场景级灯光/曝光/Bloom 不在其中）。
 *  未写的键 = 跟随游戏里布光面板（场景）当前值；写了 = 这艘船固定用这个数，不受场景布光改动影响。 */
export const SHIP_LIGHTING_RANGES = {
  envIntensity: [0, 30],
  emissiveScale: [0, 4],
  minRoughness: [0, 1],
  hullMatte: [0, 1],
  hullRoughPush: [0, 1],
  hullRoughFlat: [0, 1],
  hullRoughFloor: [0, 1],
  hullMetalScale: [0, 1.5],
  hullMetalCap: [0, 1],
  hullSpecScale: [0, 1.5],
  hullAlbedoScale: [0, 1.6],
  surfaceDim: [0, 1],
  surfaceDimLevel: [0, 1.5],
  surfaceExposure: [0, 1.5],
  surfaceLight: [0, 1.5],
};
export const SHIP_LIGHTING_COLOR_KEYS = ['hullTint'];

export function normalizeShipLighting(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, [lo, hi]] of Object.entries(SHIP_LIGHTING_RANGES)) {
    if (raw[k] === undefined || raw[k] === null) continue;
    let v = Number(raw[k]);
    if (!Number.isFinite(v)) continue;
    if (k === 'hullMatte' || k === 'surfaceDim') v = v ? 1 : 0;
    else v = Math.min(hi, Math.max(lo, v));
    out[k] = v;
  }
  for (const k of SHIP_LIGHTING_COLOR_KEYS) {
    if (raw[k] === undefined || raw[k] === null) continue;
    const v = String(raw[k]).trim();
    if (/^#[0-9a-fA-F]{6}$/.test(v)) out[k] = v.toLowerCase();
    else if (/^[0-9a-fA-F]{6}$/.test(v)) out[k] = ('#' + v).toLowerCase();
  }
  return out;
}

/** 舰桥内饰：模型文件 + 相对舰体的摆放 + 第一人称相机 + 自动挖空参数 */
function normalizeInterior(raw) {
  const it = raw && typeof raw === 'object' ? raw : {};
  const model = String(it.model ?? '');
  const cam = it.camera && typeof it.camera === 'object' ? it.camera : {};
  const normCam = (c) => {
    const o = c && typeof c === 'object' ? c : {};
    return {
      position: vec3(o.position, [0, 1.6, -2.4]),
      yaw_deg: num(o.yaw_deg, 0),
      pitch_deg: num(o.pitch_deg, 0),
    };
  };
  // 多预设相机：优先读 cameras 数组；旧的单 camera 配置自动成为第一个预设（默认）
  const rawCams = Array.isArray(it.cameras) && it.cameras.length ? it.cameras : [cam];
  const cameras = rawCams.map(normCam);
  const carve = it.carve && typeof it.carve === 'object' ? it.carve : {};
  // 内饰来源：'model' = 单独导入的内饰模型（默认）；'hull' = 直接用飞船模型自带的内饰（不加载额外模型）
  const source = it.source === 'hull' ? 'hull' : 'model';
  return {
    source,
    // 标记：独立内饰模型需要勾“启用内饰”且确有模型文件，游戏里 I 键才能切室内；
    // 自带内饰（source='hull'）本身就是选用船模内饰，不需要勾标记，直接视为已启用
    configured: source === 'hull' ? true : (it.configured === true && !!model),
    model,
    // 内饰模型相对舰体局部坐标（米）的位置 / 朝向 / 缩放
    position: vec3(it.position, [0, 0, 0]),
    rotation_deg: vec3(it.rotation_deg, [0, 0, 0]),
    scale: Math.max(0.001, num(it.scale, 1)),
    // 自动归一化：默认开 —— 加载后按坐姿眼高（默认 1.25 m）自动换算缩放，scale 只作手动回退值；
    // 编辑器里手动拖缩放手柄 / 手填 autoFit=false 时才用 scale（自带内饰 source='hull' 时恒为 1，不归一化）
    autoFit: source === 'hull' ? false : it.autoFit !== false,
    eyeHeight_m: Math.max(0.3, num(it.eyeHeight_m, 1.25)),
    // 第一人称相机预设列表（偏移与朝向°，第 1 个为默认）。source='model' 时相对内饰模型原点；source='hull' 时直接是舰体局部坐标（米）
    cameras,
    // 兼容旧读法：camera 始终等于第 1 个预设
    camera: { ...cameras[0] },
    // 自动挖空：内饰最大包围矩形沿 +Z 向前延伸成柱体，与舰体布尔相减
    carve: {
      enabled: carve.enabled !== false,
      // 向前延伸长度（米）：默认足够穿透整艘船，保证视线不被挡住
      forward_m: Math.max(1, num(carve.forward_m, 3000)),
      // 截面外扩余量（米）
      padding_m: Math.max(0, num(carve.padding_m, 0.6)),
    },
  };
}
const dir3 = (v, d) => {
  const a = vec3(v, d);
  const l = Math.hypot(a[0], a[1], a[2]);
  return l > 1e-9 ? [a[0] / l, a[1] / l, a[2] / l] : d.slice();
};

/**
 * 附加模型（机库、吊舱等）：导入别的模型，按舰体局部坐标（米）绑定在船身上，
 * 游戏里与主舰体一起显示、一起转向。模型文件随类文件夹走，model 是类文件夹里的文件名。
 * scale 为 [sx, sy, sz]（旧配置写单个数时按等比处理）；模型加载时以包围盒中心为原点。
 */
function normalizeAttachments(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const it of raw) {
    if (!it || typeof it !== 'object') continue;
    const model = String(it.model ?? '').trim();
    if (!model) continue;
    const sc = Array.isArray(it.scale)
      ? vec3(it.scale, [1, 1, 1])
      : (() => { const s = num(it.scale, 1); return [s, s, s]; })();
    out.push({
      name: String(it.name ?? '').trim() || model.replace(/\.[^.]+$/, '') || '附件',
      model,
      position: vec3(it.position, [0, 0, 0]),
      rotation_deg: vec3(it.rotation_deg, [0, 0, 0]),
      scale: sc.map((v) => Math.max(1e-4, Math.abs(v))),
      // 显示时机：'always'（默认，室外/室内都显示）| 'interior'（仅按 I 进室内视角时显示，如可走动的室内模块）
      visibility: it.visibility === 'interior' ? 'interior' : 'always',
      // 推子挖空：从这个附件沿 dir 方向推出一个柱体与舰体布尔相减（舷窗/观察窗等）。
      // 截面宽度自动取该方向下附件模型自身的投影宽度，可加 padding_m 余量；默认关。
      carve: (() => {
        const c = it.carve && typeof it.carve === 'object' ? it.carve : {};
        let dir = vec3(c.dir, [0, 0, 1]);
        if (!(Math.abs(dir[0]) + Math.abs(dir[1]) + Math.abs(dir[2]) > 1e-9)) dir = [0, 0, 1];
        return {
          enabled: c.enabled === true,
          dir,
          length_m: Math.max(1, num(c.length_m, 3000)),
          padding_m: Math.max(0, num(c.padding_m, 0)),
        };
      })(),
    });
  }
  return out;
}

/** 安防参数只认 JSON 里写的内容；缺省不编造数值（空间站模板见 ships/station-defense.json） */
function normalizeDefense(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    armed: raw.armed !== false,
    range_m: Math.max(100, num(raw.range_m, 5000)),
    phaserDamage: Math.max(0, num(raw.phaserDamage, 0)),
    torpedoDamage: Math.max(0, num(raw.torpedoDamage, 0)),
  };
}

/** 环半径：本地 X / Y 两个半径。旧配置的单个数按正圆处理，输出统一为 [rx, ry] */
export function ringRadii(v) {
  if (Array.isArray(v)) {
    const rx = Math.max(1, num(v[0], 150));
    return [rx, Math.max(1, num(v[1], rx))];
  }
  const r = Math.max(1, num(v, 150));
  return [r, r];
}

/** 规范化一艘飞船的配置（补齐默认值，保证旧配置也能读） */
export function normalizeShipDef(raw = {}) {
  const def = raw ?? {};
  const id = String(def.id ?? '').trim() || 'unnamed';
  const classId = String(def.classId ?? id);
  const phaser = def.phaser ?? {};
  const lengthM = Math.max(1, num(def.length_m, 300));
  const pulse = phaser.pulse ?? {};
  // 脉冲光束默认值：基准光束宽 = max(length_m*0.014, 2.5)（与玩家光束 width 一致）
  // 旧版：周期 13R，亮段 9.36R、间隙 3.64R；新默认：段长(亮段) = 9.36R × 3/4 = 7.02R，间隙 = 3.64R × 3 = 10.92R
  const pulseBaseW = Math.max(lengthM * 0.014, 2.5);
  const torpedo = def.torpedo ?? {};
  const shield = def.shield ?? {};
  return {
    schemaVersion: SHIP_SCHEMA_VERSION,
    id,
    classId,
    name: String(def.name ?? id),
    shortName: String(def.shortName ?? def.name ?? id),
    aliases: Array.isArray(def.aliases) ? def.aliases.map(String) : [],
    class: String(def.class ?? 'Unknown'),
    faction: String(def.faction ?? 'federation'),
    role: String(def.role ?? 'friendly'),        // player | friendly | enemy
    // 敌方单位的 AI 行为：fixed = 旧的定点接近；fighter = 战斗机模式（50 km 搜索/冲锋/脱离）；
    // dogfight = 六自由度慢速小范围缠斗模式
    aiMode: def.aiMode === 'fighter' ? 'fighter' : (def.aiMode === 'dogfight' ? 'dogfight' : 'fixed'),
    playable: def.playable !== false,
    // false = 只出现在开始界面的可驾驶列表，不自动刷进场景（未在 index.json 配置的类）
    sceneDefault: def.sceneDefault !== false,
    kind: def.kind === 'station' ? 'station' : 'ship',   // ship | station
    interior_lights: def.interior_lights === true,        // 编辑器里打开内部补光（随配置保存）
    // 单舰光照特调：只存覆盖过的键（空对象 = 完全跟随场景布光）
    lighting: normalizeShipLighting(def.lighting),
    // 隐形装置：编辑器里勾选后，游戏里这艘船可按 X 开关隐形
    cloak: { capable: def.cloak?.capable === true },
    model: String(def.model ?? ''),
    length_m: num(def.length_m, 641),
    orientation: {
      nose: ['+Z', '-Z', '+X', '-X'].includes(def.orientation?.nose) ? def.orientation.nose : '+Z',
      up: ['+Y', '-Y'].includes(def.orientation?.up) ? def.orientation.up : '+Y',
    },
    // 整船朝向修正（度）：在船头归一化之后额外施加，编辑器“全选整船”旋转时写入
    model_rotation_deg: vec3(def.model_rotation_deg, [0, 0, 0]),
    // 对接口（游戏里没有实体，只在编辑器显示并可被对接逻辑使用）
    dockingPorts: (Array.isArray(def.dockingPorts) ? def.dockingPorts : []).map((p) => ({
      position: vec3(p?.position, [0, 0, 0]),
      direction: dir3(p?.direction, [0, 0, 1]),   // 朝舰体外侧的对接口面
      radius_m: Math.max(0.5, num(p?.radius_m, 5)),
    })),
    defense: normalizeDefense(def.defense),        // 空间站安防（JSON 配置，可空）
    // 单舰实例可声明初始停靠在某艘船/空间站的某个口（切换飞船沿这条关系走）
    dockedTo: def.dockedTo?.targetId
      ? { targetId: String(def.dockedTo.targetId), port: Math.max(0, Math.round(num(def.dockedTo.port, 0))) }
      : null,
    // 编队配置（场景编辑器预设）：编队 id / 指挥舰 / 驾驶模式 / 攻击模式 / 活动范围
    fleet: normalizeFleet(def.fleet),
    // 部署方式：orbit = 绕星球公转；fixed = 定点（星球旁或深空）；patrol = 巡逻航线
    placement: ['orbit', 'fixed', 'patrol'].includes(def.placement)
      ? def.placement
      : (def.patrol ? 'patrol' : 'orbit'),
    orbit: def.orbit ? {
      // 绕哪颗星球（旧存档没有该字段，默认地球）
      bodyKey: String(def.orbit.bodyKey ?? 'earth'),
      // 高度未写时使用该星球的推荐默认高度
      alt_m: num(def.orbit.alt_m, defaultOrbitKm(String(def.orbit.bodyKey ?? 'earth')) * 1000),
      inc_deg: num(def.orbit.inc_deg, 28),
      node_deg: num(def.orbit.node_deg, 20),
      phase: num(def.orbit.phase, 0),
      // prograde = 正向公转；retrograde = 逆向公转
      direction: def.orbit.direction === 'retrograde' ? 'retrograde' : 'prograde',
      // 仅空间站：在玩家起始点正上方（偏东 lateral_m 米）固定停靠，便于对接测试
      aboveStart: def.orbit.aboveStart === true,
      lateral_m: num(def.orbit.lateral_m, 0),
    } : null,
    // 定点：bodyKey 为空 = 深空任意坐标；position_helio_m 使用日心坐标（米）
    fixed: def.fixed ? {
      bodyKey: def.fixed.bodyKey ? String(def.fixed.bodyKey) : null,
      alt_m: num(def.fixed.alt_m,
        def.fixed.bodyKey ? defaultOrbitKm(String(def.fixed.bodyKey)) * 1000 : 1200e3),
      inc_deg: num(def.fixed.inc_deg, 28),
      node_deg: num(def.fixed.node_deg, 20),
      phase: num(def.fixed.phase, 0),
      direction: def.fixed.direction === 'retrograde' ? 'retrograde' : 'prograde',
      position_helio_m: vec3(def.fixed.position_helio_m, [0, 0, 0]),
    } : null,
    // 巡逻航线：waypoints_helio_m 使用日心坐标（米）；到端点后往返
    patrol: def.patrol ? {
      waypoints_helio_m: (Array.isArray(def.patrol.waypoints_helio_m) ? def.patrol.waypoints_helio_m : [])
        .map((p) => vec3(p, [0, 0, 0])),
      warpFactor: Math.max(0.1, num(def.patrol.warpFactor, 0.5)),
    } : null,
    warp: {
      nacelles: (Array.isArray(def.warp?.nacelles) ? def.warp.nacelles : []).map((n) => ({
        position: vec3(n?.position, [0, 0, 0]),
        radius_m: num(n?.radius_m, 24),
        color: String(n?.color ?? '#6fb6ff'),
      })),
    },
    phaser: {
      // 发射方式：ring = 圆环阵列（旧）；points = 自由发射点/阵列（emitters 列表）
      emitter_mode: phaser.emitter_mode === 'points' ? 'points' : 'ring',
      // 发射点（本地坐标）：有些船是向外发射阵列，有些只是几个点
      emitters: (Array.isArray(phaser.emitters) ? phaser.emitters : [])
        .map((p) => vec3(p, [0, 0, 0])),
      // 武器颜色（光束 / 汇聚球），默认黄色
      color: String(phaser.color ?? phaser.ring?.color ?? DEFAULT_PHASER_COLOR),
      // 光束样式：continuous = 连续光束（默认）；pulse = 脉冲光束（分段纺锤光段沿光束前飞）
      beam_style: phaser.beam_style === 'pulse' ? 'pulse' : 'continuous',
      // 脉冲光束参数（编辑器可调）：段长/间隙单位米，rate = 每秒前飞多少段，taper = 头尾收尖指数
      pulse: {
        seg_len_m: Math.max(0.5, num(pulse.seg_len_m, pulseBaseW * 9.36 * 0.75)),
        gap_m: Math.max(0, num(pulse.gap_m, pulseBaseW * 3.64 * 3)),
        rate: Math.max(0.05, Math.min(30, num(pulse.rate, 2.6))),
        taper: Math.max(0.2, Math.min(4, num(pulse.taper, 0.85))),
      },
      // 发射阵列：一个完整的环面网格，躺在自己的本地 XY 平面，法线是本地 Z 轴
      ring: {
        center: vec3(phaser.ring?.center, [0, 0, 0]),
        rotation_deg: vec3(phaser.ring?.rotation_deg, [-90, 0, 0]),
        radius_m: ringRadii(phaser.ring?.radius_m),
        tube_m: Math.max(0.2, num(phaser.ring?.tube_m, 2.4)),
        color: String(phaser.ring?.color ?? phaser.color ?? DEFAULT_PHASER_COLOR),
      },
      reload_s: Math.max(0.05, num(phaser.reload_s, 2.0)),
      // 开火持续时长（秒）：编辑器可调，最长 10 秒，默认 3.5 秒
      duration_s: Math.max(0.2, Math.min(10, num(phaser.duration_s, 3.5))),
      // 准备时间（秒）：发射点/发射环在光束点亮前的汇聚充能时间，默认 0.6 秒，编辑器可调
      prepare_s: Math.max(0.05, Math.min(10, num(phaser.prepare_s, 0.6))),
      // 相位炮每次脉冲命中的固定伤害（绝对值 HP，与最大血量无关）
      shieldDamage: Math.max(0, num(phaser.shieldDamage, 25)),
      hullDamage: Math.max(0, num(phaser.hullDamage, 20)),
      // 相位炮瞄准点最大转速（度/秒）：敌舰角速度超过它就会跟不上；默认 90
      aimSlewDeg_s: Math.max(1, num(phaser.aimSlewDeg_s, 90)),
      // 并发光束上限：一次齐射可同时/依次打出的光束数（上限受发射点/环面可用位置数限制）
      maxConcurrent: Math.max(1, Math.round(num(phaser.maxConcurrent, 1))),
      // 并发间隔（秒）：相邻两道光束的汇聚/点亮时间差，默认 0.5
      concurrentGap_s: Math.max(0.05, num(phaser.concurrentGap_s, 0.5)),
    },
    torpedo: {
      launchers: (Array.isArray(torpedo.launchers) ? torpedo.launchers : []).map((l) => ({
        position: vec3(l?.position, [0, 0, 100]),
        direction: vec3(l?.direction, [0, 0, 1]),
      })),
      color: String(torpedo.color ?? DEFAULT_TORPEDO_COLOR),
      reload_s: Math.max(0.1, num(torpedo.reload_s, 8.0)),
      magazine: Math.max(1, Math.round(num(torpedo.magazine, 5))),
      burstInterval_s: Math.max(0.05, num(torpedo.burstInterval_s, 1.0)),
      reserve: Math.max(0, Math.round(num(torpedo.reserve, 100))),
      speed_mps: Math.max(10, num(torpedo.speed_mps, 6000)),
      // 每发鱼雷命中的固定伤害（绝对值 HP，与最大血量无关）
      shieldDamage: Math.max(0, num(torpedo.shieldDamage, 350)),
      hullDamage: Math.max(0, num(torpedo.hullDamage, 300)),
    },
    shield: {
      center: vec3(shield.center, [0, 0, 0]),
      radius: vec3(shield.radius, [255, 105, 348]).map((v) => Math.max(1, v)),
      color: String(shield.color ?? '#4d8dff'),
    },
    // 护盾 / 舰体血量（HP）：游戏里的伤害按绝对值扣除
    health: {
      shield: Math.max(1, num(def.health?.shield, 10000)),
      hull: Math.max(1, num(def.health?.hull, 10000)),
    },
    // 脉冲炮（Q）：一轮点射，每 interval_s 发射一对并排平行光弹；
    // 一轮持续时间 = 音效长度（无音效用 duration_s 兜底），结束后整轮冷却。
    pulse: {
      pairs: (Array.isArray(def.pulse?.pairs) ? def.pulse.pairs : []).map((p) => ({
        position: vec3(p?.position, [0, 0, 0]),
      })),
      spacing_m: Math.max(0.02, num(def.pulse?.spacing_m, 0.8)),
      color: String(def.pulse?.color ?? '#ffd66b'),
      size_m: Math.max(0.1, num(def.pulse?.size_m, 3)),
      speed_mps: Math.max(10, num(def.pulse?.speed_mps, 1500)),
      damage: Math.max(0, num(def.pulse?.damage, 50)),
      // 单发固定伤害（护盾 / 舰体分别结算）；旧配置只有一个 damage 时两边都用它
      shieldDamage: Math.max(0, num(def.pulse?.shieldDamage, num(def.pulse?.damage, 50))),
      hullDamage: Math.max(0, num(def.pulse?.hullDamage, num(def.pulse?.damage, 50))),
      interval_s: Math.max(0.05, num(def.pulse?.interval_s, 0.2)),
      cooldown_s: Math.max(0, num(def.pulse?.cooldown_s, 4)),
      energyPerShot: Math.max(0.1, num(def.pulse?.energyPerShot, 1)),
      energyMax: Math.max(10, num(def.pulse?.energyMax, 100)),
      energyRegen: Math.max(0, num(def.pulse?.energyRegen, 5)),
      duration_s: Math.max(0.2, num(def.pulse?.duration_s, 1.28)),
    },
    // 牵引光束（F 键）：发射点（舰体局部坐标 +Z 船头、米）、颜色（默认蓝色）。
    // 没手动配置时自动取「靠近舰体中心、贴着下表面」的默认点，不配置也能直接使用；
    // 编辑器里可以用表面取点覆盖，或删除自定义点恢复自动默认点。
    tractor: (() => {
      const raw = def.tractor ?? {};
      const hasPt = Array.isArray(raw.emitter) && raw.emitter.length === 3
        && raw.emitter.every((v) => Number.isFinite(Number(v)));
      const auto = raw.auto === true || !hasPt;
      let emitter;
      if (hasPt) {
        emitter = vec3(raw.emitter, [0, -Math.max(0.5, lengthM * 0.08), 0]);
      } else {
        emitter = autoTractorEmitter(def, lengthM);
      }
      return {
        emitter,
        auto,
        color: /^#[0-9a-fA-F]{6}$/.test(String(raw.color ?? ''))
          ? String(raw.color)
          : DEFAULT_TRACTOR_COLOR,
      };
    })(),
    audio: {
      phaser: String(def.audio?.phaser ?? ''),
      torpedoLaunch: String(def.audio?.torpedoLaunch ?? ''),
      torpedoHit: String(def.audio?.torpedoHit ?? ''),
      pulse: String(def.audio?.pulse ?? ''),
      tractor: String(def.audio?.tractor ?? ''),
      tractorVolume: Math.min(1, Math.max(0, num(def.audio?.tractorVolume, DEFAULT_AUDIO_VOLUMES.tractor))),
    },
    // 舰桥内饰 / 室内视角（类级：模型文件在类文件夹里）
    interior: normalizeInterior(def.interior),
    // 附加模型（机库等）：与主舰体绑定的其它模型，模型文件在类文件夹里
    attachments: normalizeAttachments(def.attachments),
    colliders: Array.isArray(def.colliders) ? def.colliders : [],
  };
}

/**
 * 同级舰：一个类文件夹 + 若干"实例"。
 * classDef 是 ships/<classId>/ship.json（模型、标记点、默认武器配置）；
 * instance 是 ships/index.json 里的一项（名字、阵营、轨道、可选单舰覆盖）。
 */
export function mergeShipInstance(classDef = {}, instance = {}) {
  const classId = String(classDef.classId ?? classDef.id ?? instance.classId ?? '');
  const o = instance.overrides ?? {};
  const merged = {
    ...classDef,
    ...instance,
    id: instance.id ?? classId,
    classId,
    name: instance.name ?? classDef.name,
    shortName: instance.shortName ?? instance.name ?? classDef.shortName,
    aliases: instance.aliases ?? classDef.aliases ?? [],
    class: instance.class ?? classDef.class,
    faction: instance.faction ?? classDef.faction,
    role: instance.role ?? 'friendly',
    playable: instance.playable ?? classDef.playable,
    phaser: {
      ...classDef.phaser,
      ...(instance.phaser ?? {}),
      ...(o.phaser ?? {}),
    },
    torpedo: {
      ...classDef.torpedo,
      ...(instance.torpedo ?? {}),
      ...(o.torpedo ?? {}),
    },
    audio: {
      ...classDef.audio,
      ...(instance.audio ?? {}),
      ...(o.audio ?? {}),
    },
    pulse: {
      ...classDef.pulse,
      ...(instance.pulse ?? {}),
      ...(o.pulse ?? {}),
    },
    tractor: {
      ...(classDef.tractor ?? {}),
      ...(instance.tractor ?? {}),
      ...(o.tractor ?? {}),
    },
    health: {
      ...classDef.health,
      ...(instance.health ?? {}),
      ...(o.health ?? {}),
    },
    // 隐形装置：默认跟舰型走，实例/覆盖里也可以单独关掉
    cloak: {
      ...classDef.cloak,
      ...(instance.cloak ?? {}),
      ...(o.cloak ?? {}),
    },
    // 内饰是类级的（模型文件随类文件夹走）；实例只允许覆盖“是否配置”这个标记
    interior: {
      ...classDef.interior,
      ...(instance.interior ?? {}),
      ...(o.interior ?? {}),
    },
  };
  const out = normalizeShipDef(merged);
  // 世界保存的飞船运行态快照（位置/姿态/轨道/血量等）：归一化会丢掉未知字段，这里显式保留
  if (instance.runtime && typeof instance.runtime === 'object') out.runtime = instance.runtime;
  return out;
}

/** ships/<classId>/<file> 的 app:// 地址 */
export function shipFileUrl(def, file) {
  const dir = def.classId || def.id;
  return `app://bundle/ships/${encodeURIComponent(dir)}/${String(file).replace(/^\/+/, '')}`;
}

/** 模型 URL：配置里的相对路径按飞船文件夹解析；绝对 app:// 原样返回 */
export function resolveShipModelUrl(def) {
  const m = def.model || 'model.glb';
  if (/^(app|https?):\/\//.test(m)) return m;
  return shipFileUrl(def, m);
}

/** 附加模型（机库等）的 URL：相对路径按飞船文件夹解析；空串表示没有模型 */
export function resolveShipAttachmentUrl(def, att) {
  const m = typeof att === 'string' ? att : att?.model;
  const s = String(m ?? '').trim();
  if (!s) return '';
  if (/^(app|https?):\/\//.test(s)) return s;
  return shipFileUrl(def, s);
}

/** 舰桥内饰模型 URL：没配置 / 没模型文件时返回空串（游戏里 I 键不切室内） */
export function resolveShipInteriorUrl(def) {
  const m = def?.interior?.model || '';
  if (def?.interior?.source === 'hull') return '';   // 自带内饰：没有单独的模型文件
  if (!m || def?.interior?.configured !== true) return '';
  if (/^(app|https?):\/\//.test(m)) return m;
  return shipFileUrl(def, m);
}

/** 音效 URL：为空时用项目默认资源，并记录一次兜底警告 */
const warnedAudio = new Set();
export function resolveShipAudioUrl(def, key, onWarn) {
  const raw = def.audio?.[key];
  if (!raw) {
    if (!warnedAudio.has(key)) {
      warnedAudio.add(key);
      onWarn?.(`AUDIO_FALLBACK ${key} -> 默认资源`);
    }
    return DEFAULT_AUDIO_URLS[key];
  }
  if (/^(app|https?):\/\//.test(raw)) return raw;
  return shipFileUrl(def, raw);
}
