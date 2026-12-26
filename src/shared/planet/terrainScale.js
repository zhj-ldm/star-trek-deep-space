// 行星竖直比例统一口径：地形最高点 / 云层高度 / 太空视角分界，全部按行星半径与大气顶派生，
// 避免出现"云层嵌进 15 km 山脉"或"火星卡门线高过视觉大气顶"这类比例倒挂。
export function maxTerrainHeightFor(prof) {
  const R = prof?.radius_m ?? 6371e3;
  return Math.round(Math.min(15000, Math.max(1500, R * 0.003)));
}

/** 云层壳高度：始终高于该星球地形最高点一个安全余量（并覆盖低模云壳球面的弦高下沉） */
export function cloudAltitudeFor(prof, baseAlt = 11000) {
  if (!prof?.terrainable) return baseAlt;
  const H = maxTerrainHeightFor(prof);
  return Math.max(baseAlt, Math.round(H + Math.max(3000, H * 0.22)));
}

/** 从太空整球渲染的最低高度：高于视觉大气顶（并随地形上限留余量），保证进出太空切换点一致 */
export function spaceViewAltFor(prof, mapMaxH = null) {
  const top = prof?.atmo?.top_m ?? 0;
  const H = Number.isFinite(mapMaxH) && mapMaxH > 0 ? mapMaxH : maxTerrainHeightFor(prof);
  return Math.max(180e3, top * 1.4, H * 6);
}
