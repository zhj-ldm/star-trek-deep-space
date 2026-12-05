// 相位炮发射环：一个完整连续的环面网格（torus）。
// 环有自己的本地坐标：躺在本地 XY 平面，法线是本地 Z 轴，中心是物体自身位置；
// 环上任意一点用一个连续角度描述：从本地 +X 起算，逆时针为正。
import { Mesh, TorusGeometry, Vector3, Quaternion } from 'three';
import { ringRadii } from '../../shared/ship/shipConfig.js';

/** 目标正好落在环轴线上（水平投影退化）时使用的固定兜底角度 */
export const RING_FALLBACK_ANGLE = Math.PI * 0.5;

/** 角度归一到 [-π, π) */
export function wrapPi(a) {
  const two = Math.PI * 2;
  let x = (a + Math.PI) % two;
  if (x < 0) x += two;
  return x - Math.PI;
}

/** 环在某个角度上的本地半径（椭圆环两个半径不同，取该方向的实际半径） */
export function ringRadiusAt(radii, angle) {
  return Math.hypot(Math.cos(angle) * radii[0], Math.sin(angle) * radii[1]);
}

/** 半个张角 = 船体宽度 × 1/3 ÷ 环半径 */
export function halfSpreadAngle(hullWidth_m, radius_m) {
  return (hullWidth_m / 3) / radius_m;
}

/** 从起点沿最短弧线性滑向目标角（p ∈ [0,1]，不加缓动） */
export function slideAngle(start, target, p) {
  return start + wrapPi(target - start) * p;
}

const _dir = new Vector3();
const _qInv = new Quaternion();

/** 环中心指向目标的方向转到环本地空间后，水平两分量做反正切得到的角度 */
export function targetAngleOnRing(ringWorldQuat, ringCenterWorld, targetWorld) {
  _dir.subVectors(targetWorld, ringCenterWorld).normalize();
  _dir.applyQuaternion(_qInv.copy(ringWorldQuat).invert());
  if (Math.hypot(_dir.x, _dir.y) < 1e-6) return RING_FALLBACK_ANGLE;
  return Math.atan2(_dir.y, _dir.x);
}

/** 环上角度 -> 世界坐标（半径 × cos / 半径 × sin，再转世界） */
export function ringPointWorld(ringWorldMatrix, radius, angle, out) {
  return out.set(Math.cos(angle) * radius, Math.sin(angle) * radius, 0)
    .applyMatrix4(ringWorldMatrix);
}

/** 按飞船配置建环面网格；运行时默认隐藏，只提供本地坐标与半径。
 *  几何体用单位环 + 非等比缩放，两个半径各自独立，环可以是椭圆。 */
export function createPhaserRing(ringDef) {
  const [rx, ry] = ringRadii(ringDef.radius_m);
  const tube = Math.min(0.5, Math.max(0.0005, ringDef.tube_m / Math.max(rx, ry)));
  const geometry = new TorusGeometry(1, tube, 12, 160);
  const mesh = new Mesh(geometry);
  mesh.name = 'phaserRing';
  mesh.position.fromArray(ringDef.center);
  mesh.rotation.set(
    (ringDef.rotation_deg[0] * Math.PI) / 180,
    (ringDef.rotation_deg[1] * Math.PI) / 180,
    (ringDef.rotation_deg[2] * Math.PI) / 180,
  );
  mesh.scale.set(rx, ry, 1);
  mesh.visible = false;
  mesh.updateMatrix();
  return { mesh, radii: [rx, ry] };
}
