// 太阳（远距离 billboard）：为真实感补上可见的太阳本体与光晕。
//
// 相机相对渲染：场景中所有物体坐标 = f64 世界坐标 − f64 相机坐标，
// 相对坐标系仍是世界轴对齐的（相机姿态体现在 camera.quaternion 上），
// 所以把太阳放在固定的 `sunDir × 距离` 处即可：相机转动时太阳会正确地在天上移动。
//
// 可见性：太阳落到当地地平线以下时必须被行星挡住。这里不依赖深度缓冲
// （行星远侧边缘在 ~1.3e7 m 处，超出相机 far），而是按当地地平线角直接隐藏。
import {
  Mesh, PlaneGeometry, MeshBasicMaterial, CanvasTexture, SRGBColorSpace,
  AdditiveBlending, DoubleSide, Vector3,
} from 'three';

/** 生成径向渐变光斑贴图（核心 + 光晕） */
function createSunTexture(size = 256) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d');
  const c = size / 2;

  const halo = ctx.createRadialGradient(c, c, 0, c, c, c);
  halo.addColorStop(0.00, 'rgba(255,255,255,1)');
  halo.addColorStop(0.10, 'rgba(255,250,230,0.95)');
  halo.addColorStop(0.22, 'rgba(255,225,170,0.35)');
  halo.addColorStop(0.55, 'rgba(255,200,130,0.10)');
  halo.addColorStop(1.00, 'rgba(255,190,120,0)');
  ctx.fillStyle = halo;
  ctx.fillRect(0, 0, size, size);

  const tex = new CanvasTexture(canvas);
  tex.colorSpace = SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * @param {number[]} sunDir  太阳方向（世界系单位向量）
 * @param {number} distance  放置距离（必须在相机 far 之内）
 * @param {number} angularDeg 太阳视直径（度）→ 平面尺寸
 */
export function createSun(sunDir, distance = 2.5e6, angularDeg = 0.55) {
  const mesh = new Mesh(new PlaneGeometry(1, 1), new MeshBasicMaterial({
    map: createSunTexture(),
    transparent: true,
    blending: AdditiveBlending,
    depthWrite: false,
    depthTest: true,
    side: DoubleSide,
    fog: false,
    toneMapped: false,
  }));
  mesh.name = 'sun';

  // 视直径 → 平面边长
  const size = 2 * distance * Math.tan((angularDeg * Math.PI / 180) / 2);
  mesh.scale.set(size, size, 1);
  mesh.position.set(sunDir[0] * distance, sunDir[1] * distance, sunDir[2] * distance);
  // 平面法线（+Z）朝向原点（相机），否则侧看会退化成一条线
  mesh.lookAt(new Vector3(0, 0, 0));
  mesh.renderOrder = -1;      // 与大气壳同一远景层
  mesh.frustumCulled = false;
  return mesh;
}

/**
 * 按当地地平线更新太阳可见性：太阳沉到地平线以下 → 隐藏（被行星遮挡）。
 * @param {Mesh} sun
 * @param {number[]} up 当地径向单位向量
 */
export function updateSunVisibility(sun, up) {
  const d = sun.position.x * up[0] + sun.position.y * up[1] + sun.position.z * up[2];
  const len = sun.position.length();
  const sinEl = d / len;                       // sin(太阳高度角)
  // 地平线以下 −0.02 rad 内渐隐
  const t = Math.max(0, Math.min(1, (sinEl + 0.02) / 0.06));
  sun.visible = t > 0.001;
  sun.material.opacity = t;
}
