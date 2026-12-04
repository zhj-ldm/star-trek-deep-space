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

/** 区块中心点（基准半径 R，米） */
export function chunkOrigin(faceIndex, level, ix, iy) {
  const d = chunkCenterDir(faceIndex, level, ix, iy);
  return [d[0] * R_PLANET, d[1] * R_PLANET, d[2] * R_PLANET];
}

/** 区块近似尺寸（米，沿球面，取立方体边长 R*2/2^level 的 1.35 倍近似） */
export function chunkSize(level) {
  return (2 * R_PLANET / 2 ** level) * 1.35;
}

export function chunkKey(faceIndex, level, ix, iy) {
  return `${faceIndex}_${level}_${ix}_${iy}`;
}
