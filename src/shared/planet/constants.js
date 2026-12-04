// 行星与大气常量：全部从当前 profile 派生（见 profiles.js）。
// 禁止缩放星球：半径就是 profile 里的真实半径。
import { getProfile, resolveProfileName } from './profiles.js';

export const PLANET_KEY = resolveProfileName();
export const PROFILE = getProfile(PLANET_KEY);
export const PLANET_NAME = PROFILE.name;

export const R_PLANET = PROFILE.radius_m;
export const MU = PROFILE.mu;                 // 引力常数 m^3/s^2
export const G0 = PROFILE.gravity_surface;
export const AIRLESS = (PROFILE.atmo?.top_m ?? 0) <= 0;

export const ATMO = { ...PROFILE.atmo };

// 太阳方向（行星固定系，单位向量）——与渲染层 DirectionalLight 保持一致
export const SUN_DIR = normalize(PROFILE.sunDir ?? [0.62, 0.32, 0.72]);

// 着陆点：不再压平地形（原来的"平台"会让出生点与周围地面高度不一致，引发加载/贴地问题）
export const PAD = {
  // 36°E 赤道（东非）：贴图 u=atan2(-z,x) 修正后，该方向对应真实经度 36°E
  dir: normalize([0.809016994, 0, -0.587785252]),
  radius_m: 0,                // 0 = 关闭平台压平
  blend_m: 0,
  height_m: 0,
};

export const START_ALTITUDE_m = PROFILE.startAltitude_m ?? 0;

export function normalize(v) {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}

/** g(h) = g0 × (R/(R+h))² */
export function gravityAt(h) {
  const k = R_PLANET / (R_PLANET + Math.max(0, h));
  return G0 * k * k;
}
