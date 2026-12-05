// 舰体表面高度场自检：node tests/hull_surface.mjs
import assert from 'node:assert/strict';
import {
  Group, Mesh, BoxGeometry, MeshBasicMaterial, Matrix4, Vector3, Euler, Quaternion,
} from 'three';
import {
  buildHullSurface, sampleHullSurface, ringHullPoint, ringBoundsInFrame,
} from '../src/renderer/ship/hullSurface.js';

const near = (a, b, eps = 1e-3, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg ?? ''} 期望 ${b}，实际 ${a}`);

// ---- 一个 100 × 20 × 100 的盒子当舰体，上表面 y=10，下表面 y=-10 ----
const frame = new Group();
const hull = new Mesh(new BoxGeometry(100, 20, 100), new MeshBasicMaterial());
frame.add(hull);
frame.updateMatrixWorld(true);

const ringMatrix = new Matrix4().compose(
  new Vector3(0, 5, 0),
  new Quaternion().setFromEuler(new Euler(-Math.PI / 2, 0, 0)),
  new Vector3(30, 20, 1),
);
const bounds = ringBoundsInFrame(ringMatrix);
const field = buildHullSurface([hull], { frame, bounds, cell_m: 1 });
assert.ok(field, '高度场已建立');

const s = sampleHullSurface(field, 30, 0);
assert.ok(s, '环半径处能扫到舰体');
near(s.upperY, 10, 0.6, '上表面高度');
near(s.lowerY, -10, 0.6, '下表面高度');

// 正前方 / 侧向都在盒子里
for (const [x, z] of [[0, 20], [-30, 0], [0, -20]]) {
  const p = new Vector3();
  assert.ok(ringHullPoint(ringMatrix, field, 'upper', Math.atan2(z, x), p), '环上点命中舰体');
  near(p.y, 10, 0.8, `(${x},${z}) 上环高度`);
  ringHullPoint(ringMatrix, field, 'lower', Math.atan2(z, x), p);
  near(p.y, -10, 0.8, `(${x},${z}) 下环高度`);
}

// ---- 环大于舰体：该角度扫不到 -> 退回原环位置（y = 环平面高度 5）----
const wide = new Matrix4().compose(
  new Vector3(0, 5, 0),
  new Quaternion().setFromEuler(new Euler(-Math.PI / 2, 0, 0)),
  new Vector3(80, 80, 1),
);
const wideField = buildHullSurface([hull], { frame, bounds: ringBoundsInFrame(wide), cell_m: 1 });
const p = new Vector3();
const hit = ringHullPoint(wide, wideField, 'upper', 0, p);
assert.equal(hit, false, '环外角度打不到舰体');
near(p.y, 5, 1e-9, '打不到时退回原环位置');
near(p.x, 80, 1e-9, '退回位置仍在原环上');

// ---- 扫描范围外（列无数据）----
assert.equal(sampleHullSurface(field, 500, 500), null, '范围外返回 null');

console.log('hull surface tests passed');
