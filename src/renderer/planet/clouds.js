// 云层：真实卫星云图（等距圆柱灰度图，白=云、黑=晴）贴在星球表面上方的一层球壳。
// 受同一盏太阳光照射，因此昼夜/晨昏线、受光方向与地表完全一致。
import {
  Mesh, SphereGeometry, MeshStandardNodeMaterial, TextureLoader, Vector3,
  RepeatWrapping, ClampToEdgeWrapping, SRGBColorSpace, DoubleSide,
} from 'three';
import { texture, uv, vec3, smoothstep, float, uniform, normalize, dot, positionWorld } from 'three/tsl';

// 同一张云图只解码一次：地球与六星系行星复用同一份贴图，避免重复占显存
const cloudTexCache = new Map();

/** 载入云图（灰度，白=云、黑=晴） */
export function loadCloudTexture(path) {
  let p = cloudTexCache.get(path);
  if (!p) {
    p = new TextureLoader().loadAsync(path).then((tex) => {
      tex.wrapS = RepeatWrapping;
      tex.wrapT = ClampToEdgeWrapping;
      tex.colorSpace = SRGBColorSpace;
      tex.anisotropy = 8;
      return tex;
    });
    cloudTexCache.set(path, p);
  }
  return p;
}

/**
 * 建立云层球壳。
 * cfg: { altitude_m, opacity, speed_rad_s, alphaMin, alphaMax }
 * sunU: 行星的太阳方向 uniform（与地表共用，保证昼夜分界一致）
 */
export function createClouds({ R, cfg, tex, sunU = null }) {
  const mat = new MeshStandardNodeMaterial({
    transparent: true,
    depthWrite: false,
    roughness: 1,
    metalness: 0,
    side: DoubleSide,
    color: 0xffffff,
  });

  // SphereGeometry 的 u 方向与修正后的地理经度一致（球面 u=0.25 在 +Z ↔ 经度 -90°），
  // 直接用原生 uv 即可与地表对齐。
  const cloudUV = uv();
  const density = texture(tex, cloudUV).r;
  // 灰度 → 云量：压掉薄雾，只留有厚度的云
  const cut = smoothstep(cfg.alphaMin ?? 0.05, cfg.alphaMax ?? 0.55, density);
  // 云体反照率略高于 1：受光面更接近纯白，ACES 压缩后仍保持明亮的云层
  mat.colorNode = vec3(1.25, 1.25, 1.25);
  // 夜面云层消失：环境光/半球光/镜头补光不会把背对恒星的一侧云照亮
  const uCenter = uniform(new Vector3(0, 0, 0));
  const day = sunU
    ? smoothstep(-0.02, 0.24, dot(normalize(positionWorld.sub(uCenter)), sunU))
    : float(1);
  mat.opacityNode = cut.mul(day).mul(float(cfg.opacity ?? 0.95));

  const mesh = new Mesh(new SphereGeometry(R + (cfg.altitude_m ?? 11000), 128, 64), mat);
  mesh.name = 'clouds';
  mesh.frustumCulled = false;
  // 在地形之后、天穹之前绘制：大气薄雾会给云再叠一层，符合"云被大气包裹"
  mesh.renderOrder = 0.5;
  return { mesh, tex, mat, uCenter };
}
