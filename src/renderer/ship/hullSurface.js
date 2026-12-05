// 舰体表面高度场：把舰体三角形竖直投影到水平面，得到每个网格列的最高 / 最低表面高度。
// 编辑器里摆的环只是设计意图（水平范围）；运行时用它把环落到舰体上表面（上环）和下表面（下环）。
import { Matrix4, Vector3 } from 'three';

const _m = new Matrix4();
const _v = new Vector3();
const _sample = { upperY: 0, lowerY: 0 };

/** 环面（单位圆 × 环自身缩放/旋转/平移）在 frame 局部空间里的 XZ 包围盒 */
export function ringBoundsInFrame(ringMatrix, cell_m = 1) {
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  const corners = [[1, 0], [0, 1], [-1, 0], [0, -1]];
  for (const [cx, cy] of corners) {
    _v.set(cx, cy, 0).applyMatrix4(ringMatrix);
    minX = Math.min(minX, _v.x); maxX = Math.max(maxX, _v.x);
    minZ = Math.min(minZ, _v.z); maxZ = Math.max(maxZ, _v.z);
  }
  const pad = cell_m * 2;
  return { minX: minX - pad, maxX: maxX + pad, minZ: minZ - pad, maxZ: maxZ + pad };
}

/**
 * 建立高度场。所有网格与 frame 必须在同一场景树里（编辑器：frame = 模型组；游戏：frame = shipRoot）。
 * 结果在 frame 局部空间，运行时只随舰体整体移动，不需要重算。
 */
export function buildHullSurface(meshes, { frame, bounds, cell_m = 1 } = {}) {
  if (!frame || !meshes?.length) return null;
  frame.updateWorldMatrix(true, true);
  const frameInv = new Matrix4().copy(frame.matrixWorld).invert();

  const nx = Math.max(2, Math.ceil((bounds.maxX - bounds.minX) / cell_m) + 1);
  const nz = Math.max(2, Math.ceil((bounds.maxZ - bounds.minZ) / cell_m) + 1);
  const field = {
    minX: bounds.minX, minZ: bounds.minZ, cell: cell_m, nx, nz,
    top: new Float32Array(nx * nz).fill(-Infinity),
    bottom: new Float32Array(nx * nz).fill(Infinity),
    has: new Uint8Array(nx * nz),
  };

  for (const mesh of meshes) {
    const geo = mesh?.geometry;
    const pos = geo?.getAttribute?.('position');
    if (!pos) continue;
    const index = geo.index;
    const count = pos.count;
    const xs = new Float32Array(count);
    const ys = new Float32Array(count);
    const zs = new Float32Array(count);
    _m.multiplyMatrices(frameInv, mesh.matrixWorld);
    for (let i = 0; i < count; i++) {
      _v.fromBufferAttribute(pos, i).applyMatrix4(_m);
      xs[i] = _v.x; ys[i] = _v.y; zs[i] = _v.z;
    }

    const triCount = index ? Math.floor(index.count / 3) : Math.floor(count / 3);
    for (let t = 0; t < triCount; t++) {
      const ia = index ? index.getX(t * 3) : t * 3;
      const ib = index ? index.getX(t * 3 + 1) : t * 3 + 1;
      const ic = index ? index.getX(t * 3 + 2) : t * 3 + 2;
      rasterTriangle(field, xs[ia], ys[ia], zs[ia], xs[ib], ys[ib], zs[ib], xs[ic], ys[ic], zs[ic]);
    }
  }
  return field;
}

/**
 * 三角形在 XZ 平面上的竖直投影，逐格记录最高 / 最低 y。
 * 按扫描行求左右边界，只处理真正覆盖的格子（斜长三角形的包围盒可能巨大）。
 */
function rasterTriangle(f, ax, ay, az, bx, by, bz, cx, cy, cz) {
  const triMinX = Math.min(ax, bx, cx);
  const triMaxX = Math.max(ax, bx, cx);
  const triMinZ = Math.min(az, bz, cz);
  const triMaxZ = Math.max(az, bz, cz);
  if (triMaxX < f.minX || triMinX > f.minX + (f.nx - 1) * f.cell) return;
  if (triMaxZ < f.minZ || triMinZ > f.minZ + (f.nz - 1) * f.cell) return;

  const d = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);   // 2 × 有向面积
  if (Math.abs(d) < 1e-9) return;                            // 竖直面，投影没有厚度

  const eps = -1e-4;
  const edge = (x0, z0, x1, z1, pz, out) => {
    if ((z0 - pz) * (z1 - pz) > 0) return;
    const dz = z1 - z0;
    if (Math.abs(dz) < 1e-12) { out.push(x0, x1); return; }
    out.push(x0 + ((x1 - x0) * (pz - z0)) / dz);
  };

  const j0 = Math.max(0, Math.ceil((triMinZ - f.minZ) / f.cell - 0.5));
  const j1 = Math.min(f.nz - 1, Math.floor((triMaxZ - f.minZ) / f.cell - 0.5));
  const xs = [];
  for (let j = j0; j <= j1; j++) {
    const pz = f.minZ + (j + 0.5) * f.cell;
    xs.length = 0;
    edge(ax, az, bx, bz, pz, xs);
    edge(bx, bz, cx, cz, pz, xs);
    edge(cx, cz, ax, az, pz, xs);
    if (xs.length < 2) continue;
    let xa = Infinity, xb = -Infinity;
    for (const x of xs) { xa = Math.min(xa, x); xb = Math.max(xb, x); }
    const i0 = Math.max(0, Math.ceil((xa - f.minX) / f.cell - 0.5));
    const i1 = Math.min(f.nx - 1, Math.floor((xb - f.minX) / f.cell - 0.5));
    for (let i = i0; i <= i1; i++) {
      const px = f.minX + (i + 0.5) * f.cell;
      const l1 = ((bz - cz) * (px - cx) + (cx - bx) * (pz - cz)) / d;
      if (l1 < eps) continue;
      const l2 = ((cz - az) * (px - cx) + (ax - cx) * (pz - cz)) / d;
      if (l2 < eps) continue;
      const l3 = 1 - l1 - l2;
      if (l3 < eps) continue;
      const y = l1 * ay + l2 * by + l3 * cy;
      const k = j * f.nx + i;
      if (!f.has[k] || y > f.top[k]) f.top[k] = y;
      if (!f.has[k] || y < f.bottom[k]) f.bottom[k] = y;
      f.has[k] = 1;
    }
  }
}

/**
 * 查某列（frame 局部 x/z）的上 / 下表面高度，四邻格加权。
 * 返回 null 表示这一列没扫到舰体。
 */
export function sampleHullSurface(f, x, z, out = _sample) {
  if (!f) return null;
  const gx = (x - f.minX) / f.cell - 0.5;
  const gz = (z - f.minZ) / f.cell - 0.5;
  const i0 = Math.floor(gx);
  const j0 = Math.floor(gz);
  const fx = gx - i0;
  const fz = gz - j0;
  let wsum = 0, top = 0, bottom = 0;
  for (let dj = 0; dj <= 1; dj++) {
    const j = j0 + dj;
    if (j < 0 || j >= f.nz) continue;
    const wz = dj ? fz : 1 - fz;
    for (let di = 0; di <= 1; di++) {
      const i = i0 + di;
      if (i < 0 || i >= f.nx) continue;
      const k = j * f.nx + i;
      if (!f.has[k]) continue;
      const w = (di ? fx : 1 - fx) * wz;
      wsum += w;
      top += f.top[k] * w;
      bottom += f.bottom[k] * w;
    }
  }
  if (wsum < 0.25) return null;
  out.upperY = top / wsum;
  out.lowerY = bottom / wsum;
  return out;
}

/**
 * 环上某角度落到舰体表面的点（frame 局部空间）。
 * side: 'upper' | 'lower'；打不到舰体时退回环自身平面位置（原环位置）。
 */
export function ringHullPoint(ringMatrix, surface, side, angle, out) {
  out.set(Math.cos(angle), Math.sin(angle), 0).applyMatrix4(ringMatrix);
  const s = sampleHullSurface(surface, out.x, out.z);
  if (s) out.y = side === 'upper' ? s.upperY : s.lowerY;
  return !!s;
}
