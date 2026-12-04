// 碰撞代理（CPU 侧粗检测）：3~5 个 OBB / 胶囊，不使用整船凸包。
import { Vector3 } from 'three';

const _v = new Vector3();

/** 局部空间 AABB */
export function colliderLocalAABB(c) {
  if (c.type === 'obb') {
    return {
      min: [c.center[0] - c.halfExtents[0], c.center[1] - c.halfExtents[1], c.center[2] - c.halfExtents[2]],
      max: [c.center[0] + c.halfExtents[0], c.center[1] + c.halfExtents[1], c.center[2] + c.halfExtents[2]],
    };
  }
  // capsule
  const r = c.radius;
  return {
    min: [Math.min(c.a[0], c.b[0]) - r, Math.min(c.a[1], c.b[1]) - r, Math.min(c.a[2], c.b[2]) - r],
    max: [Math.max(c.a[0], c.b[0]) + r, Math.max(c.a[1], c.b[1]) + r, Math.max(c.a[2], c.b[2]) + r],
  };
}

export function collidersLocalAABB(colliders = []) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const c of colliders) {
    const b = colliderLocalAABB(c);
    for (let i = 0; i < 3; i++) {
      min[i] = Math.min(min[i], b.min[i]);
      max[i] = Math.max(max[i], b.max[i]);
    }
  }
  return { min, max };
}

/** 采样点（局部空间）：OBB 8 角点 + 胶囊两端点 */
export function colliderSamplePoints(c) {
  if (c.type === 'obb') {
    const [cx, cy, cz] = c.center;
    const [hx, hy, hz] = c.halfExtents;
    const pts = [];
    for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) {
      pts.push(new Vector3(cx + sx * hx, cy + sy * hy, cz + sz * hz));
    }
    return pts;
  }
  return [new Vector3(...c.a), new Vector3(...c.b)];
}

/**
 * 粗检测：船体代理点到"地面/障碍"的最小间隙（米）。
 * @param {(p: Vector3) => number} heightAt 世界坐标下该点的地表高度（m）
 * @param {{position: Vector3, quaternion: import('three').Quaternion, colliders?: any[]}} frame
 * @param {Vector3} worldUp 局部 +Y 对应的世界竖直（用于求"下方"）
 */
export function minClearanceMeters(heightAt, frame, worldUp) {
  let minClear = Infinity;
  const colliders = frame.colliders || [];
  for (const c of colliders) {
    for (const lp of colliderSamplePoints(c)) {
      _v.copy(lp).applyQuaternion(frame.quaternion).add(frame.position);
      // 用世界竖直方向上的高度差近似间隙
      const h = heightAt(_v);
      const clear = _v.dot(worldUp) - h;
      if (clear < minClear) minClear = clear;
    }
  }
  return minClear;
}

/** 校验：代理体不超出船体包围盒（A1 辅助断言），返回最大越界量（m，<=0 通过） */
export function collidersOverflowMeters(colliders, halfExtentsLocal) {
  const b = collidersLocalAABB(colliders);
  let over = 0;
  for (let i = 0; i < 3; i++) {
    over = Math.max(over, b.max[i] - halfExtentsLocal[i], -halfExtentsLocal[i] - b.min[i]);
  }
  return over;
}
