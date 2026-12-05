// 相位环几何/角度约定自检：node tests/phaser_ring.mjs
import assert from 'node:assert/strict';
import { Vector3, Quaternion, Matrix4, Euler } from 'three';
import {
  RING_FALLBACK_ANGLE,
  wrapPi,
  ringRadiusAt,
  halfSpreadAngle,
  slideAngle,
  targetAngleOnRing,
  ringPointWorld,
  createPhaserRing,
} from '../src/renderer/combat/phaserRing.js';

const near = (a, b, eps = 1e-6, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg ?? ''} 期望 ${b}，实际 ${a}`);

// ---- wrapPi：归一到 [-π, π) ----
near(wrapPi(0), 0, 1e-12, 'wrapPi(0)');
near(wrapPi(Math.PI * 3), -Math.PI, 1e-9, 'wrapPi(3π)');
near(wrapPi(-Math.PI * 1.5), Math.PI * 0.5, 1e-9, 'wrapPi(-1.5π)');
near(wrapPi(-Math.PI * 3 - 0.2), Math.PI - 0.2, 1e-9, 'wrapPi(-3π-0.2)');

// ---- 椭圆环：某方向的本地半径 ----
near(ringRadiusAt([170, 170], 0.7), 170, 1e-9, '正圆各方向半径相同');
near(ringRadiusAt([200, 100], 0), 200, 1e-9, '环本地 +X 半径');
near(ringRadiusAt([200, 100], Math.PI / 2), 100, 1e-9, '环本地 +Y 半径');

// ---- 半个张角 = 船体宽度 × 1/3 ÷ 环半径 ----
near(halfSpreadAngle(300, 150), 100 / 150, 1e-12, '半个张角');

// ---- 目标方向落到环上：角度 0 = 本地 +X，逆时针为正 ----
const center = new Vector3(10, 58, 170);
const quat = new Quaternion().setFromEuler(new Euler(-Math.PI / 2, 0, 0));
const matrix = new Matrix4().compose(center, quat, new Vector3(1, 1, 1));
const R = 172.4;

for (const [name, target] of [
  ['本地 +X 方向', new Vector3(1, 0, 0)],
  ['本地 +Y 方向', new Vector3(0, 1, 0)],
  ['本地 -X 方向', new Vector3(-1, 0, 0)],
  ['本地 -Y 方向', new Vector3(0, -1, 0)],
  ['斜向', new Vector3(0.3, 0.8, 0.5)],
]) {
  const worldTarget = center.clone().add(target.clone().applyQuaternion(quat).multiplyScalar(500));
  const ang = targetAngleOnRing(quat, center, worldTarget);
  near(wrapPi(ang - Math.atan2(target.y, target.x)), 0, 1e-6, `${name} 角度`);
  const p = ringPointWorld(matrix, R, ang, new Vector3());
  // 环上点必须落在环平面内（本地 z = 0）
  const local = p.clone().sub(center).applyQuaternion(quat.clone().invert());
  near(local.z, 0, 1e-6, `${name} 贴环面`);
  near(local.length(), R, 1e-6, `${name} 半径`);
}

// ---- 目标正好在环轴线上：退化，用固定兜底角度 ----
const onAxis = center.clone().add(new Vector3(0, 0, 1).applyQuaternion(quat).multiplyScalar(400));
near(targetAngleOnRing(quat, center, onAxis), RING_FALLBACK_ANGLE, 1e-12, '轴线兜底角度');

// ---- 两颗球：起点 = 目标角 ± 半个张角，最短弧线性滑动，同时到达 ----
const half = halfSpreadAngle(300, R);
const targets = [0.4, 3.0, -2.9, Math.PI - 0.05, -Math.PI + 0.05];
for (const theta of targets) {
  const starts = [theta + half, theta - half];
  const prev = [null, null];
  for (const p of [0, 0.25, 0.5, 0.75, 1]) {
    const a = starts.map((s) => slideAngle(s, theta, p));
    // 两侧对称：到目标角的角距相等
    near(Math.abs(wrapPi(a[0] - theta)), Math.abs(wrapPi(a[1] - theta)), 1e-9, `p=${p} 对称`);
    // 线性：角距 = 半个张角 × (1 - p)
    near(Math.abs(wrapPi(a[0] - theta)), half * (1 - p), 1e-9, `p=${p} 线性`);
    // 单调靠近
    for (let i = 0; i < 2; i++) {
      const d = Math.abs(wrapPi(a[i] - theta));
      if (prev[i] !== null) assert.ok(d <= prev[i] + 1e-12, `p=${p} 单调靠近`);
      prev[i] = d;
    }
    // 始终贴环面、且在环上（半径不变）
    for (const ang of a) {
      const local = ringPointWorld(matrix, R, ang, new Vector3()).sub(center)
        .applyQuaternion(quat.clone().invert());
      near(local.z, 0, 1e-6, '滑动中贴环面');
      near(local.length(), R, 1e-6, '滑动中半径不变');
    }
    // p = 1 时两颗球重合在目标角
    if (p === 1) near(wrapPi(a[0] - a[1]), 0, 1e-9, 'p=1 重合');
  }
}

// ---- 最短弧：跨越 ±π 时不绕远路 ----
near(wrapPi(slideAngle(Math.PI - 0.1, -Math.PI + 0.1, 1) - (-Math.PI + 0.1)), 0, 1e-9, '跨 π 最短弧');
near(wrapPi(slideAngle(Math.PI - 0.1, -Math.PI + 0.1, 0.5) - Math.PI), 0, 1e-9, '跨 π 中点');

// ---- createPhaserRing：运行时默认隐藏，位置/朝向/半径来自配置 ----
const ring = createPhaserRing({ center: [0, 58, 170], rotation_deg: [-90, 0, 0], radius_m: 170, tube_m: 2.4, color: '#ffd66b' });
assert.equal(ring.mesh.visible, false, '环运行时默认隐藏');
near(ring.radii[0], 170, 1e-9, 'createPhaserRing 半径 X');
near(ring.radii[1], 170, 1e-9, 'createPhaserRing 半径 Y（单个数字按正圆）');
ring.mesh.updateMatrixWorld(true);
const up = new Vector3(0, 0, 1).applyQuaternion(ring.mesh.getWorldQuaternion(new Quaternion()));
near(up.y, 1, 1e-9, 'rotation_deg[-90,0,0] 时法线朝 +Y');

// ---- 椭圆环：环上点 = (rx·cos, ry·sin)，贴环面 ----
const ellipse = createPhaserRing({ center: [0, 0, 0], rotation_deg: [0, 0, 0], radius_m: [200, 100], tube_m: 2.4, color: '#ffd66b' });
ellipse.mesh.updateMatrixWorld(true);
const e0 = ringPointWorld(ellipse.mesh.matrixWorld, 1, 0, new Vector3());
const e90 = ringPointWorld(ellipse.mesh.matrixWorld, 1, Math.PI / 2, new Vector3());
near(e0.x, 200, 1e-6, '椭圆环 +X 端点');
near(e0.y, 0, 1e-6, '椭圆环 +X 端点 y');
near(e90.y, 100, 1e-6, '椭圆环 +Y 端点');

console.log('phaser ring tests passed');
