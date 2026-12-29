// 编队阵型与编队参数（敌我共用）：纯数学模型 + 配置规范化，不依赖渲染/输入。
//
// 阵型标准：
//   - 整体为长方体阵列，以舰船船头方向（本地 +Z）作为编队前方；
//   - 横向 cols 列、上下 layers 层（默认 3 列 × 2 层，由玩家面板「厚度/宽度」滑块调）；
//   - 沿前进方向（-Z，即船尾方向）纵深拉长排布。

export const DRIVE_MODE = { FOLLOW: 'follow', HOLD: 'hold', FREE: 'free' };
export const ATTACK_MODE = {
  HOLD: 'hold', GUARD: 'guard', AIM: 'aim', PURSUE: 'pursue', FOCUS: 'focus', ORBIT: 'orbit',
};
export const ATTACK_MODE_LIST = [
  ATTACK_MODE.HOLD, ATTACK_MODE.GUARD, ATTACK_MODE.AIM, ATTACK_MODE.PURSUE,
  ATTACK_MODE.FOCUS, ATTACK_MODE.ORBIT,
];

// 阵型排布系数（相对舰长）
export const FORMATION_SPEC = {
  rows: 2,             // 上下两层（默认厚度）
  cols: 3,             // 横向左 / 中 / 右三列（默认宽度）
  lateralK: 1.3,       // 横向间距 = 舰长 × 该系数
  verticalK: 0.8,      // 层间距
  longitudinalK: 1.7,  // 纵深层间距（拉长排布）
};
// 面板滑块范围：厚度 1~4 层；宽度 1~6 列
export const FORM_LAYERS_MAX = 4;
export const FORM_COLS_MAX = 6;
// 编队槽位历史随机偏移幅度（米）：旧版固定横向 ±50 m，现由 formationSlots 的 scatter 参数取代，保留常量兼容
export const FORM_JITTER_M = 50;
// 间距倍率 / 零散度的取值范围（玩家面板滑块用）
export const FORM_SPACING_MIN = 0.6;
export const FORM_SPACING_MAX = 3.0;
export const FORM_SPACING_DEFAULT = 1.0;
export const FORM_SCATTER_DEFAULT = 0.35;

/**
 * 规范化编队配置（写在 ship.json / index.json 的 instance.fleet 上）。
 * 缺省或 id 为空 → null（该舰不编入任何编队）。
 */
export function normalizeFleet(raw) {
  const f = raw;
  if (!f || typeof f !== 'object') return null;
  const id = String(f.id ?? '').trim();
  if (!id) return null;
  // 幂等：实例配置里是 range_km / fire_range_km；已经规范化过一次的对象里是 range_m / fireRange_m
  // （主进程 listShips → 渲染层 normalizeShipDef 会对同一份 fleet 规范化两次，必须两种写法都认）
  const rangeKm = Number(f.range_km ?? f.rangeKm ?? 0);
  const rangeMRaw = Number(f.range_m ?? 0);
  const range_m = Number.isFinite(rangeKm) && rangeKm > 0
    ? rangeKm * 1000
    : (Number.isFinite(rangeMRaw) && rangeMRaw > 0 ? rangeMRaw : 0);
  const lp = Number(f.leaderPos ?? f.leader_pos);
  const layers = Math.min(FORM_LAYERS_MAX, Math.max(1, Math.round(Number(f.layers) || FORMATION_SPEC.rows)));
  const cols = Math.min(FORM_COLS_MAX, Math.max(1, Math.round(Number(f.cols) || FORMATION_SPEC.cols)));
  // 阵型间距倍率：1 = 默认（舰长基准），>1 则横向/层间/纵深一起放大
  const spacingRaw = Number(f.spacing);
  const spacing = Number.isFinite(spacingRaw) && spacingRaw > 0 ? Math.min(8, Math.max(0.5, spacingRaw)) : 1;
  // 编队巡航速度上限（m/s）：0/缺省 = 沿用默认低速脉冲巡航档（600 m/s）
  const speedRaw = Number(f.speed_mps ?? f.speedMps ?? 0);
  const speed_mps = Number.isFinite(speedRaw) && speedRaw > 0 ? Math.min(1000, Math.max(10, speedRaw)) : 0;
  // 编队开火距离 km（0/缺省 = 沿用全局默认 9 km；1~200 km）
  const fireKmRaw = Number(f.fire_range_km ?? f.fireRangeKm ?? 0);
  const fireMRaw = Number(f.fireRange_m ?? 0);
  const fireRange_m = Number.isFinite(fireKmRaw) && fireKmRaw > 0
    ? Math.min(200, Math.max(1, fireKmRaw)) * 1000
    : (Number.isFinite(fireMRaw) && fireMRaw > 0 ? Math.min(200e3, Math.max(1000, fireMRaw)) : 0);
  return {
    id,
    leader: f.leader === true,
    // 指挥舰在编队纵深上的位置比例：0 = 队首，0.5 = 正中间，1 = 队尾
    leaderPos: Number.isFinite(lp) ? Math.min(1, Math.max(0, lp)) : (f.leaderAtTail === true ? 1 : 0.5),
    driveMode: f.driveMode === DRIVE_MODE.FREE ? DRIVE_MODE.FREE
      : (f.driveMode === DRIVE_MODE.HOLD ? DRIVE_MODE.HOLD : DRIVE_MODE.FOLLOW),
    attackMode: ATTACK_MODE_LIST.includes(f.attackMode) ? f.attackMode : ATTACK_MODE.GUARD,
    layers, cols, spacing,
    // 活动范围：0 = 无限制；>0 = 限定半径（米）
    range_m,
    fireRange_m,
    speed_mps,
  };
}

/**
 * 长方体阵型槽位（本地坐标，+Z = 编队前方）。索引 0 永远是指挥舰槽位。
 * 成员按「层 → 横向 cols 列 → 纵深」顺序填充，纵深越大越靠后（-Z）。
 *
 * @param {number} count 编队舰数（含指挥舰）
 * @param {number} length_m 基准舰长（米）
 * @param {number} leaderPos 指挥舰在编队纵深上的位置比例：0 = 队首，0.5 = 正中间，1 = 队尾
 * @param {number} layers 厚度（上下层数，1 = 单层）
 * @param {number} cols 宽度（横向列数，1 = 单列）
 * @param {function} rand 需要「每槽位随机偏移」时传入 (i) => [-1, 1] 的确定随机函数（i 为 3 倍槽位号附近的三轴向索引）
 * @param {number} spacing 间距倍率：1 = 默认（舰长基准），>1 更松散，<1 更紧凑（横向/层间/纵深一起放大）
 * @param {number} scatter 零散度 0~1：槽位在三维方向上的随机打散程度，0 = 完全规整，1 = 最大打散
 */
export function formationSlots(count, length_m = 300, leaderPos = 0.5, layers = FORMATION_SPEC.rows, cols = FORMATION_SPEC.cols, rand = null, spacing = 1, scatter = 0) {
  const n = Math.max(1, Math.round(count) || 1);
  const len = Math.max(20, Number(length_m) || 300);
  const spRaw = Number(spacing);
  const sp = Number.isFinite(spRaw) && spRaw > 0 ? Math.min(FORM_SPACING_MAX, Math.max(FORM_SPACING_MIN, spRaw)) : 1;
  const scRaw = Number(scatter);
  const sc = Number.isFinite(scRaw) ? Math.min(1, Math.max(0, scRaw)) : 0;
  const sx = len * FORMATION_SPEC.lateralK * sp;
  const sy = len * FORMATION_SPEC.verticalK * sp;
  const sz = len * FORMATION_SPEC.longitudinalK * sp;
  const c = Math.min(FORM_COLS_MAX, Math.max(1, Math.round(cols) || 1));
  const l = Math.min(FORM_LAYERS_MAX, Math.max(1, Math.round(layers) || 1));
  const perSlice = c * l;
  // 至少 3 排：这样「队首 / 居中 / 队尾」的滑动条在任何编队规模下都有意义；
  // 舰多了就沿前进方向继续纵深拉长。
  const slices = Math.max(3, Math.ceil(Math.max(0, n - 1) / perSlice));
  const t = Number.isFinite(leaderPos) ? Math.min(1, Math.max(0, leaderPos)) : 0.5;
  const mid = (slices - 1) / 2;
  // 指挥舰落在第 leaderSlice 排的中心（x=0），前后都有编队时正好居中。
  // 注意 +Z 是船头方向：队首 = 最大 z 的那一排，所以索引要反过来算。
  const leaderSlice = Math.round((1 - t) * (slices - 1));
  const out = [{ x: 0, y: 0, z: (leaderSlice - mid) * sz }];

  for (let slice = 0; slice < slices && out.length < n; slice++) {
    for (let layer = 0; layer < l && out.length < n; layer++) {
      for (let i = 0; i < c && out.length < n; i++) {
        out.push({
          x: (i - (c - 1) / 2) * sx,
          y: (layer - (l - 1) / 2) * sy,
          z: (slice - mid) * sz,
        });
      }
    }
  }
  // 槽位以指挥舰为原点（指挥舰本身固定在槽位 0）：
  // 玩家在队首 → 成员全在 -Z（身后）；在队尾 → 成员全在 +Z（身前）；居中 → 前后都有。
  const ox = out[0].x, oy = out[0].y, oz = out[0].z;
  for (let i = 0; i < out.length; i++) {
    const s = out[i];
    s.x -= ox;
    s.y -= oy;
    s.z -= oz;
    // 零散度：按各轴间距的比例做三维随机打散（同一槽位恒定，不会帧间抖动）。
    // 三轴各自独立随机，只动位置、不动朝向（船头仍与编队参考姿态一致）。
    // 满零散度横向可达 ±0.75 倍列间距、上下 ±0.45 倍层间距、纵深 ±0.35 倍排间距；
    // 零散度 0 = 完全规整的阵列；指挥舰槽位 0 不偏移。
    if (rand && i > 0 && sc > 0) {
      s.x += rand(i * 3 + 1) * sx * 0.75 * sc;
      s.y += rand(i * 3 + 2) * sy * 0.45 * sc;
      s.z += rand(i * 3 + 3) * sz * 0.35 * sc;
    }
  }
  return out;
}
