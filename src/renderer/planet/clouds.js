// 行星云层：薄壳球体 + 云层贴图遮罩（平滑过渡，硬阈值会切出硬边/斑块），受恒星方向控制明暗。
// 仅用于有云层的天体（如地球）；火星等无 clouds 配置的天体不创建。
// 方案 5（所有挂云星球共用）：云本身也浸在同一片大气里——叠加与地表同函数的
// 路径内散射（pathAerial）与视线透过率，薄云边缘偏暖、厚云芯偏冷白，晨昏过渡放宽避免突然消隐一半。
import {
  Mesh, SphereGeometry, DoubleSide, TextureLoader,
  RepeatWrapping, ClampToEdgeWrapping, SRGBColorSpace, Vector3,
} from 'three';
import { MeshStandardNodeMaterial } from 'three/webgpu';
import {
  texture, uv, vec3, float, smoothstep, uniform, normalize, dot, positionWorld, length, max, min, mix, oneMinus,
} from 'three/tsl';
import { pathAerial, integrateViewColumn } from './atmosphereNodes.js';
import { downscaleTexture } from '../bake/textureBake.js';

// 模块级缓存 Promise：多颗有云星球若配置同一张云图也只解码一次，共享同一显存纹理
const cloudTexCache = new Map();

export function loadCloudTexture(path) {
  let p = cloudTexCache.get(path);
  if (!p) {
    p = new TextureLoader().loadAsync(path).then(async (t) => {
      t.wrapS = RepeatWrapping;
      t.wrapT = ClampToEdgeWrapping;
      t.colorSpace = SRGBColorSpace;
      t.anisotropy = 8;
      // 贴图烘焙：8K 云图首次上传前降到 4K
      try { await downscaleTexture(t, { huge: 4096, large: 4096 }); } catch (e) { console.warn('CLOUD_TEX_BAKE_FAIL ' + (e?.message || e)); }
      t.needsUpdate = true;
      return t;
    });
    cloudTexCache.set(path, p);
  }
  return p;
}

export function createClouds({ R, cfg, tex, sunU = null, atmo = null, camU = null }) {
  const altitude = cfg.altitude_m ?? 11000;
  const mat = new MeshStandardNodeMaterial({
    transparent: true, depthWrite: false, roughness: 1, metalness: 0,
    side: DoubleSide, color: 0xffffff,
  });
  const density = texture(tex, uv()).r;
  const cut = smoothstep(cfg.alphaMin ?? 0.05, cfg.alphaMax ?? 0.55, density);
  // 薄云边缘偏暖乳白、厚云主体偏冷白，去掉"整块白贴纸"的单平板感
  const edgeWarm = oneMinus(cut);
  mat.colorNode = mix(vec3(1.24, 1.25, 1.28), vec3(1.34, 1.27, 1.14), edgeWarm.mul(0.7));

  // 每帧由 planetSystem 把 uCenter 设为云球相对相机位置（与地形同一坐标约定）
  const uCenter = uniform(new Vector3(1e12, 1e12, 1e12));
  if (sunU) {
    const sunDotC = dot(normalize(positionWorld.sub(uCenter)), sunU);
    // 晨昏过渡放宽（原 -0.02~0.24 会让晨昏线附近云量突然减半）
    const day = smoothstep(-0.12, 0.30, sunDotC);

    // 云层的大气包裹（所有 profile.clouds 天体共用同一函数，参数取自 profile.atmo）
    if (atmo && camU && (atmo.top_m ?? 0) > 0) {
      const distC = length(positionWorld);
      const rdC = normalize(positionWorld);
      const aC = length(camU);
      const bC = dot(camU, rdC);
      const RTc2 = float((R + atmo.top_m) * (R + atmo.top_m));
      const discC = bC.sub(aC).mul(bC.add(aC)).add(RTc2);
      const sqrtC = max(discC, float(0)).sqrt();
      const tEnterC = max(bC.negate().sub(sqrtC), float(0));
      const tExitC = max(bC.negate().add(sqrtC), float(0));
      const tEndC = max(min(distC, tExitC), tEnterC);
      const colC = integrateViewColumn({ camU, rdN: rdC, tA: tEnterC, tB: tEndC, R, A: atmo });
      const aerial = pathAerial({
        odR: colC.odR, odM: colC.odM, meanAlt: colC.meanAlt,
        midUp: normalize(colC.midVec), uSun: sunU, A: atmo,
      });
      mat.colorNode = mat.colorNode.mul(mix(vec3(1, 1, 1), aerial.trans, float(0.30)));
      mat.emissiveNode = aerial.scatter.mul(float(atmo.cloudHazeK ?? 1));
    }
    mat.opacityNode = cut.mul(day).mul(float(cfg.opacity ?? 0.95));
  } else {
    mat.opacityNode = cut.mul(float(cfg.opacity ?? 0.95));
  }

  // 192×96：降低低模球壳的弦高下沉（128×64 在两极/中纬可下沉数公里，会贴到山顶上）
  const mesh = new Mesh(new SphereGeometry(R + altitude, 192, 96), mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = 0.5;
  mesh.name = 'clouds';
  return { mesh, mat, uCenter };
}
