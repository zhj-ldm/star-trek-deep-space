// Cube-sphere 六叉树基础几何（纯数学，无 three 依赖）
import { R_PLANET } from './constants.js';

export const FACES = [
  { name: '+X', n: [1, 0, 0], r: [0, 0, -1], u: [0, 1, 0] },
  { name: '-X', n: [-1, 0, 0], r: [0, 0, 1], u: [0, 1, 0] },
  { name: '+Y', n: [0, 1, 0], r: [1, 0, 0], u: [0, 0, -1] },
  { name: '-Y', n: [0, -1, 0], r: [1, 0, 0], u: [0, 0, 1] },
  { name: '+Z', n: [0, 0, 1], r: [1, 0, 0], u: [0, 1, 0] },
  { name: '-Z', n: [0, 0, -1], r: [-1, 0, 0], u: [0, 1, 0] },
];

export function faceDir(faceIndex, s, t) {
  const f = FACES[faceIndex];
  const x = f.n[0] + f.r[0] * s + f.u[0] * t;
  const y = f.n[1] + f.r[1] * s + f.u[1] * t;
  const z = f.n[2] + f.r[2] * s + f.u[2] * t;
  const l = Math.hypot(x, y, z);
  return [x / l, y / l, z / l];
}

/** 区块中心方向（s,t 取区块中心） */
export function chunkCenterDir(faceIndex, level, ix, iy) {
  const n = 2 ** level;
  const s = -1 + (2 * (ix + 0.5)) / n;
  const t = -1 + (2 * (iy + 0.5)) / n;
  return faceDir(faceIndex, s, t);
}

/** 区块中心点（米）；radius 默认地球，非地球天体必须传自身半径 */
export function chunkOrigin(faceIndex, level, ix, iy, radius = R_PLANET) {
  const d = chunkCenterDir(faceIndex, level, ix, iy);
  return [d[0] * radius, d[1] * radius, d[2] * radius];
}

/** 区块近似尺寸（米）；radius 默认地球，非地球天体必须传自身半径 */
export function chunkSize(level, radius = R_PLANET) {
  return (2 * radius / 2 ** level) * 1.35;
}

export function chunkKey(faceIndex, level, ix, iy) {
  return `${faceIndex}_${level}_${ix}_${iy}`;
}
