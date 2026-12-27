// 高精度坐标工具（远域星系抖动统一修复）。
//
// 背景：银河系行星的世界坐标在 1e17~6e20 m 量级，f64 在该量级的 ULP 是 64 m ~ 131 km。
// 两个「绝对坐标」直接相减 / 相加小位移，结果都会被量化成上百米到上百公里的台阶：
// 自动对接来回颤、自动驾驶方向抖动、AI 舰一格一格跳，全是它。
//
// 约定：所有实体（AI 舰 / 玩家包装对象）都带
//   center  —— 锚定天体中心（世界坐标，只读基准）
//   relBody —— 相对该天体中心的高精度偏移（小量，全精度）
//   pos     —— 绝对坐标（= center + relBody，量化后的粗值，只供 HUD/LOD/粗判据）
// 一切「位置差」「小步位移」必须走本模块，在 rel 空间里算。
// 玩家包装对象由 main.js 的 getPlayer() 提供 center=env.relBase.center、relBody=env.rel。

export const vsub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const vadd = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];

/** 实体是否有高精度 rel 表示 */
export function hasRel(e) {
  return !!(e && e.center && e.relBody);
}

/**
 * a.pos − b.pos 的精确值。
 * 双方都有 center/relBody：中心差（两个同量级存储值相减，误差 ≤ ULP(差值)，很小）
 * + rel 差（小量全精度）。只有一方有 rel 时退化成半精确；都没有才用绝对相减。
 */
export function dPos(a, b) {
  if (hasRel(a) && hasRel(b)) {
    return [
      (a.center[0] - b.center[0]) + (a.relBody[0] - b.relBody[0]),
      (a.center[1] - b.center[1]) + (a.relBody[1] - b.relBody[1]),
      (a.center[2] - b.center[2]) + (a.relBody[2] - b.relBody[2]),
    ];
  }
  if (hasRel(a)) {
    return [
      (a.center[0] - b.pos[0]) + a.relBody[0],
      (a.center[1] - b.pos[1]) + a.relBody[1],
      (a.center[2] - b.pos[2]) + a.relBody[2],
    ];
  }
  if (hasRel(b)) {
    return [
      (a.pos[0] - b.center[0]) - b.relBody[0],
      (a.pos[1] - b.center[1]) - b.relBody[1],
      (a.pos[2] - b.center[2]) - b.relBody[2],
    ];
  }
  return vsub(a.pos, b.pos);
}

/** 精确实体间距 */
export function distP(a, b) {
  const d = dPos(a, b);
  return Math.hypot(d[0], d[1], d[2]);
}

/** 实体位置相对任意参考中心（世界坐标）的精确偏移 */
export function relIn(e, frameCenter) {
  if (hasRel(e)) {
    return [
      (e.center[0] - frameCenter[0]) + e.relBody[0],
      (e.center[1] - frameCenter[1]) + e.relBody[1],
      (e.center[2] - frameCenter[2]) + e.relBody[2],
    ];
  }
  return vsub(e.pos, frameCenter);
}

/**
 * 以「参考中心 + rel」精确写实体位置（重锚定）。
 * frameCenter 必须是天体中心（或与其同量级的固定基准），rel 是小量。
 */
export function setRel(e, frameCenter, rel) {
  e.center = [frameCenter[0], frameCenter[1], frameCenter[2]];
  e.relBody = [rel[0], rel[1], rel[2]];
  e.pos = vadd(e.center, e.relBody);
}

/**
 * 小步位移：在 rel 空间积分（全精度），再回写粗绝对坐标。
 * 没有 rel 表示的实体退化为绝对相加（近太阳系精度足够）。
 */
export function moveBy(e, dx, dy, dz) {
  if (hasRel(e)) {
    e.relBody = [e.relBody[0] + dx, e.relBody[1] + dy, e.relBody[2] + dz];
    e.pos = vadd(e.center, e.relBody);
  } else {
    e.pos = [e.pos[0] + dx, e.pos[1] + dy, e.pos[2] + dz];
  }
}