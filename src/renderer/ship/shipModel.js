// 飞船模型加载：自动缩放 / 自动识别船头 / 居中 / 调试轴线 / 碰撞代理可视化
import {
  Group, Box3, Vector3, BufferGeometry, LineSegments, LineBasicMaterial, EdgesGeometry,
  Box3Helper, Line, BufferAttribute, Mesh, MeshBasicMaterial, SphereGeometry, Euler, Color, Matrix4,
} from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { bakeObjectTextures } from '../bake/textureBake.js';
import { materialRoughness, materialMetalness, materialSpecularIntensity, materialColor, materialEmissive, materialEnvIntensity, uniform, max, min, mix, vec3, vec4, float, select } from 'three/tsl';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { registerGltfCompat } from '../../shared/gltfSpecGloss.js';
import { CONFIG } from '../../shared/config.js';
import { detectNoseAxis, noseAxisToYaw } from '../../shared/noseDetect.js';
import { colliderLocalAABB } from '../../shared/colliders.js';
import { resolveShipInteriorUrl, resolveShipAttachmentUrl } from '../../shared/ship/shipConfig.js';
import { interiorMatrix, interiorBox, carvePrism, carveHull, registerInteriorFit, attachmentCarvePrisms } from '../../shared/ship/interiorView.js';
import { attachHullSurfacePoints, HULL_HIT_POINT_COUNT, attachTractorSurfacePoints, TRACTOR_HULL_POINT_COUNT } from './hullSurfacePoints.js';

const SAMPLE_STRIDE = 5;

// ---------------- IBL 环境贴图 + 自发光倍率（实时控制全部走自有/共享 UniformNode）
// 为什么不能只改 m.envMapIntensity / m.emissiveIntensity：
// three r187 的 NodeMaterialObserver 只在首次建缓存时读这两个字段，equals() 不再比较它们，
// 而材质没标 needsUpdate 就不会刷新 uniform → 滑块数字变了、GPU 里还是启动时的旧值。
// 这里统一改 UniformNode.value（与 minRoughness 同一套已验证实时生效的机制），不触发重编、不掉帧。
let SHIP_ENV = null;
const ENV_MATS = new Set();        // 已挂 envMap 的材质
const EMIS_SCALE_U = uniform(CONFIG.look?.emissiveScale ?? 1.35);   // 自发光总倍率（乘模型原始基准）

export function setShipEnvironment(tex, intensity = 1.1) {
  SHIP_ENV = tex ? { tex, intensity } : null;
  if (SHIP_ENV) {
    materialEnvIntensity.value = intensity;
    for (const m of ENV_MATS) m.envMapIntensity = intensity;
  }
}
export function setShipEnvIntensity(intensity) {
  if (!SHIP_ENV) return;
  SHIP_ENV.intensity = intensity;
  materialEnvIntensity.value = intensity;       // 直接写 EnvironmentNode 读取的 uniform
  for (const m of ENV_MATS) m.envMapIntensity = intensity;   // 同步材质字段，防 onObjectUpdate 覆盖回旧值
}
export function getShipEnvIntensity() { return SHIP_ENV ? SHIP_ENV.intensity : 0; }
export function setEmissiveScale(scale) { EMIS_SCALE_U.value = scale; }
export function getEmissiveScale() { return EMIS_SCALE_U.value; }

// ---------------- 船壳表面材质（开关 + 细调，全部走共享 UniformNode，面板上实时生效、不重编）
// 开关关掉时节点计算结果与旧版逐项一致：push/flat=0、metalMul/specMul/albedoMul/tint=1、cap=1、floor=MIN_ROUGH_U
const MIN_ROUGH_U = uniform(CONFIG.look?.minRoughness ?? 0);
const CONFIG_LOOK = CONFIG.look ?? {};
const HULL_MATTE_U = uniform(CONFIG_LOOK.hullMatte === false ? 0 : 1);
const HULL_ROUGH_PUSH_U = uniform(CONFIG_LOOK.hullRoughPush ?? 0.85);     // 粗糙度往 1 推
const HULL_ROUGH_FLAT_U = uniform(CONFIG_LOOK.hullRoughFlat ?? 0.3);      // 粗糙度抹平：贴图纹理向 0.5 收（0=保留纹理）
const HULL_ROUGH_FLOOR_U = uniform(CONFIG_LOOK.hullRoughFloor ?? 0.9);    // 粗糙度下限
const HULL_METAL_SCALE_U = uniform(CONFIG_LOOK.hullMetalScale ?? 0.02);   // 金属度倍率
const HULL_METAL_CAP_U = uniform(CONFIG_LOOK.hullMetalCap ?? 0.05);       // 金属度上限
const HULL_SPEC_SCALE_U = uniform(CONFIG_LOOK.hullSpecScale ?? 0.1);      // specular 扩展高光倍率（仅物理材质）
const HULL_ALBEDO_SCALE_U = uniform(CONFIG_LOOK.hullAlbedoScale ?? 0.92); // 明度（反照率）倍率
const HULL_TINT_U = uniform(new Vector3(1, 1, 1)); // 色调乘色（线性 RGB；面板传 hex，内部转）
// 表面调光开关：单独压 飞船 + 空间站 模型表面的亮度和高光，不动场景灯光/行星/星空
// 关掉时 = 1 倍，画面与上一版逐项一致
const SURF_DIM_U = uniform(CONFIG_LOOK.surfaceDim ? 1 : 0);
const SURF_EXPOSURE_U = uniform(CONFIG_LOOK.surfaceExposure ?? 0.7); // 表面曝光倍率
const SURF_LIGHT_U = uniform(CONFIG_LOOK.surfaceLight ?? 0.7);       // 表面光照强度倍率
const SPEC_MATS = new Set();   // 已安装节点的材质（只安装一次）
export function setShipMinRoughness(v) { MIN_ROUGH_U.value = v; }
export function getShipMinRoughness() { return MIN_ROUGH_U.value; }
const _num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
export function setHullMatteParams(p = {}) {
  if (p.hullMatte !== undefined) HULL_MATTE_U.value = p.hullMatte ? 1 : 0;
  if (p.hullRoughPush !== undefined) HULL_ROUGH_PUSH_U.value = _num(p.hullRoughPush, 0.85);
  if (p.hullRoughFlat !== undefined) HULL_ROUGH_FLAT_U.value = _num(p.hullRoughFlat, 0.3);
  if (p.hullRoughFloor !== undefined) HULL_ROUGH_FLOOR_U.value = _num(p.hullRoughFloor, 0.9);
  if (p.hullMetalScale !== undefined) HULL_METAL_SCALE_U.value = _num(p.hullMetalScale, 0.02);
  if (p.hullMetalCap !== undefined) HULL_METAL_CAP_U.value = _num(p.hullMetalCap, 0.05);
  if (p.hullSpecScale !== undefined) HULL_SPEC_SCALE_U.value = _num(p.hullSpecScale, 0.1);
  if (p.hullAlbedoScale !== undefined) HULL_ALBEDO_SCALE_U.value = _num(p.hullAlbedoScale, 0.92);
  if (p.hullTint !== undefined) {
    const c = new Color(p.hullTint);
    HULL_TINT_U.value.set(c.r, c.g, c.b);
  }
}
export function getHullMatteParams() {
  return {
    hullMatte: HULL_MATTE_U.value ? 1 : 0,
    hullRoughPush: HULL_ROUGH_PUSH_U.value,
    hullRoughFlat: HULL_ROUGH_FLAT_U.value,
    hullRoughFloor: HULL_ROUGH_FLOOR_U.value,
    hullMetalScale: HULL_METAL_SCALE_U.value,
    hullMetalCap: HULL_METAL_CAP_U.value,
    hullSpecScale: HULL_SPEC_SCALE_U.value,
    hullAlbedoScale: HULL_ALBEDO_SCALE_U.value,
    hullTint: new Color().setRGB(HULL_TINT_U.value.x, HULL_TINT_U.value.y, HULL_TINT_U.value.z).getHex(),
  };
}
export function setSurfaceDimParams(p = {}) {
  if (p.surfaceDim !== undefined) SURF_DIM_U.value = p.surfaceDim ? 1 : 0;
  if (p.surfaceExposure !== undefined) SURF_EXPOSURE_U.value = _num(p.surfaceExposure, 0.7);
  if (p.surfaceLight !== undefined) SURF_LIGHT_U.value = _num(p.surfaceLight, 0.7);
}
export function getSurfaceDimParams() {
  return {
    surfaceDim: SURF_DIM_U.value ? 1 : 0,
    surfaceExposure: SURF_EXPOSURE_U.value,
    surfaceLight: SURF_LIGHT_U.value,
  };
}
function applyShipSpec(root, { lighting = null } = {}) {
  if (!root || !SHIP_ENV) return;
  const ov = lighting && typeof lighting === 'object' ? lighting : {};
  const numOv = (k) => (ov[k] !== undefined && ov[k] !== null && Number.isFinite(Number(ov[k])) ? Number(ov[k]) : null);
  // 单舰光照特调：某键有覆盖值 → 用该船自己的常量 uniform（不随场景布光面板改动）；
  // 没覆盖 → 继续引用全局共享 uniform（跟随场景布光实时变化）。
  const pickU = (globalU, key) => {
    const v = numOv(key);
    return v !== null ? uniform(v) : globalU;
  };
  const minRoughU = pickU(MIN_ROUGH_U, 'minRoughness');
  const hullMatte = numOv('hullMatte');
  const matteU = hullMatte !== null ? uniform(hullMatte ? 1 : 0) : HULL_MATTE_U;
  const hullRoughPushU = pickU(HULL_ROUGH_PUSH_U, 'hullRoughPush');
  const hullRoughFlatU = pickU(HULL_ROUGH_FLAT_U, 'hullRoughFlat');
  const hullRoughFloorU = pickU(HULL_ROUGH_FLOOR_U, 'hullRoughFloor');
  const hullMetalScaleU = pickU(HULL_METAL_SCALE_U, 'hullMetalScale');
  const hullMetalCapU = pickU(HULL_METAL_CAP_U, 'hullMetalCap');
  const hullSpecScaleU = pickU(HULL_SPEC_SCALE_U, 'hullSpecScale');
  const hullAlbedoScaleU = pickU(HULL_ALBEDO_SCALE_U, 'hullAlbedoScale');
  let hullTintU = HULL_TINT_U;
  if (typeof ov.hullTint === 'string' && /^#[0-9a-fA-F]{6}$/.test(ov.hullTint)) {
    const tc = new Color(ov.hullTint);
    hullTintU = uniform(new Vector3(tc.r, tc.g, tc.b));
  }
  const surfaceDimU = pickU(SURF_DIM_U, 'surfaceDim');
  const surfaceExposureU = pickU(SURF_EXPOSURE_U, 'surfaceExposure');
  const surfaceLightU = pickU(SURF_LIGHT_U, 'surfaceLight');
  const surfaceDimLevelOv = numOv('surfaceDimLevel');
  const surfaceDimLevelU = surfaceDimLevelOv !== null ? uniform(surfaceDimLevelOv) : null;

  const on = matteU;
  const pushEff = hullRoughPushU.mul(on);
  const flatEff = hullRoughFlatU.mul(on);
  const floorEff = max(minRoughU, hullRoughFloorU.mul(on));
  const metalMul = mix(1.0, hullMetalScaleU, on);
  const metalCap = mix(1.0, hullMetalCapU, on);
  const specMul = mix(1.0, hullSpecScaleU, on);
  const albedoMul = mix(1.0, hullAlbedoScaleU, on);
  const tintMul = mix(vec3(1.0), hullTintU, on);
  // 表面调光：默认 漫反射/反照率 ×(曝光×光照)，物理材质高光强度 ×曝光；
  // 单舰可另设「压暗亮度」surfaceDimLevel（1=原亮度，越小越暗），设了就按它统一压暗。
  const dimAlbedo = surfaceDimLevelU
    ? mix(1.0, surfaceDimLevelU, surfaceDimU)
    : mix(1.0, surfaceExposureU.mul(surfaceLightU), surfaceDimU);
  const dimSpec = surfaceDimLevelU
    ? mix(1.0, surfaceDimLevelU, surfaceDimU)
    : mix(1.0, surfaceExposureU, surfaceDimU);
  root.traverse((o) => {
    if (!o.isMesh) return;
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of mats) {
      if (!m?.isMeshStandardMaterial || SPEC_MATS.has(m)) continue;
      // 粗糙度：抹平贴图纹理 → 往 1 推 → 抬下限；金属度：乘倍率再封上限；物理材质压 specular 高光；反照率乘色调/明度/表面调光
      m.roughnessNode = max(mix(mix(materialRoughness, 0.5, flatEff), 1.0, pushEff), floorEff);
      // 金属度：新材质下 = 原金属度 × 倍率、封顶；上限 = 1 视为"直接拉满" → 成品 1.0 纯金属（无视模型原金属度）。
      // 旧版船壳（on=0）保持模型原始金属度不受影响。
      const metalCapped = min(materialMetalness.mul(metalMul), metalCap);
      const metalOn = select(metalCap.greaterThanEqual(0.999), float(1.0), metalCapped);
      m.metalnessNode = mix(materialMetalness, metalOn, on);
      // 只改 RGB、alpha 固定 1：不能用 materialColor 整体（带贴图 alpha 时会把船壳 alpha 拉低，
      // 隐形装置舰（银河级等）材质是 transparent=true，会直接变成半透明）；透明度只交给材质 opacity / 隐形节点
      m.colorNode = vec4(materialColor.rgb.mul(tintMul).mul(albedoMul).mul(dimAlbedo), 1.0);
      if (m.isMeshPhysicalMaterial) m.specularIntensityNode = materialSpecularIntensity.mul(specMul).mul(dimSpec);
      SPEC_MATS.add(m);
      m.needsUpdate = true;
    }
  });
}
function applyShipEnv(root, { lighting = null } = {}) {
  if (!root || !SHIP_ENV) return;
  const ov = lighting && typeof lighting === 'object' ? lighting : {};
  const envOv = (ov.envIntensity !== undefined && Number.isFinite(Number(ov.envIntensity)))
    ? Number(ov.envIntensity) : null;
  const emisOv = (ov.emissiveScale !== undefined && Number.isFinite(Number(ov.emissiveScale)))
    ? Number(ov.emissiveScale) : null;
  const emisNode = emisOv !== null ? uniform(emisOv) : EMIS_SCALE_U;
  root.traverse((o) => {
    if (!o.isMesh) return;
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of mats) {
      if (!m?.isMeshStandardMaterial) continue;
      if (ENV_MATS.has(m)) { if (envOv === null) m.envMapIntensity = SHIP_ENV.intensity; continue; }
      // envIntensity 有单舰特调时：不加入 ENV_MATS，避免场景布光滑杆把它一起改掉
      if (envOv === null) ENV_MATS.add(m);
      m.envMap = SHIP_ENV.tex;
      m.envMapIntensity = envOv !== null ? envOv : SHIP_ENV.intensity;
      // 有自发光的材质统一挂缩放节点（单舰特调 → 该船自己的常量；否则 → 全局共享 uniform）
      const hasEmissiveColor = m.emissive ? (m.emissive.r + m.emissive.g + m.emissive.b) > 1e-4 : false;
      if (m.emissiveMap || hasEmissiveColor) {
        if (m.emissiveIntensity == null || m.emissiveIntensity <= 0) m.emissiveIntensity = 1;
        m.emissiveNode = materialEmissive.mul(emisNode);
      }
      m.needsUpdate = true;   // 只在首次挂载时标一次，之后拖滑块绝不重编
    }
  });
}

/** 采样 GLB 顶点（模型空间），供船头探测使用 */
function samplePoints(root) {
  const points = [];
  const bbox = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
  root.updateMatrixWorld(true);
  root.traverse((obj) => {
    if (!obj.isMesh) return;
    const pos = obj.geometry.getAttribute('position');
    if (!pos) return;
    const v = new Vector3();
    for (let i = 0; i < pos.count; i += SAMPLE_STRIDE) {
      v.fromBufferAttribute(pos, i).applyMatrix4(obj.matrixWorld);
      points.push({ x: v.x, y: v.y, z: v.z });
      bbox.min[0] = Math.min(bbox.min[0], v.x);
      bbox.min[1] = Math.min(bbox.min[1], v.y);
      bbox.min[2] = Math.min(bbox.min[2], v.z);
      bbox.max[0] = Math.max(bbox.max[0], v.x);
      bbox.max[1] = Math.max(bbox.max[1], v.y);
      bbox.max[2] = Math.max(bbox.max[2], v.z);
    }
  });
  return { points, bbox };
}

export async function loadShip(url, onProgress, def = {}, options = {}) {
  const loader = registerGltfCompat(new GLTFLoader());
  const gltf = await loader.loadAsync(url, (e) => {
    if (onProgress && e.total) onProgress(e.loaded / e.total);
  });
  const model = gltf.scene;
  model.updateMatrixWorld(true);
  // 贴图烘焙：在舰船挂进场景前把超大贴图降采样（改的是同一个 Texture 源，材质绑定不变）
  let texStat = null;
  try { texStat = await bakeObjectTextures(model, { log: !!options.logBake }); } catch (e) { console.warn('SHIP_TEX_BAKE_FAIL :: ' + (e?.message || e)); }
  // 附加模型原始场景提前加载：与舰体一起做跨对象同材质去重（贴图/材质共享）后再包装
  let rawAttach = null;
  let matDedupeStat = null;
  if (options.attachments !== false && Array.isArray(def.attachments) && def.attachments.length) {
    rawAttach = await loadRawAttachmentScenes(def);
    if (rawAttach.length) {
      for (const r of rawAttach) { try { await bakeObjectTextures(r.scene, { log: !!options.logBake }); } catch (e) { console.warn('ATTACH_TEX_BAKE_FAIL :: ' + (e?.message || e)); } }
      try {
        const st = dedupeMaterialsAcross([model, ...rawAttach.map((r) => r.scene)]);
        matDedupeStat = st;
        if (st.merged) console.log('MAT_DEDUPE ' + (def?.classId ?? def?.id ?? '') + ' ' + JSON.stringify(st));
      } catch (e) { console.warn('MAT_DEDUPE_FAIL :: ' + (e?.message || e)); }
    }
  }

  const length_m = Number(def.length_m) || CONFIG.ship.realLength_m;
  const debug = options.debug !== false;

  // --- 1. 包围盒 / 自动缩放（最长轴 -> length_m） ---
  const { points, bbox } = samplePoints(model);
  const size = [bbox.max[0] - bbox.min[0], bbox.max[1] - bbox.min[1], bbox.max[2] - bbox.min[2]];
  const longest = Math.max(...size);
  const scale = length_m / longest;
  CONFIG.ship.scaleFactor = scale;
  CONFIG.ship.bboxModel = bbox;
  CONFIG.ship.bboxRaw_m = size;

  // --- 2. 船头轴向：优先用飞船配置里标定的朝向，其次自动探测 ---
  let nose = detectNoseAxis(points, bbox);
  const noseOverride = def.orientation?.nose || CONFIG.ship.noseAxisOverride;
  if (noseOverride) {
    nose = { ...nose, axis: noseOverride, axisKey: noseOverride[1].toLowerCase(),
      sign: noseOverride[0] === '+' ? 1 : -1, confidence: 1, overridden: true };
  }
  CONFIG.ship.noseAxis = nose.axis;
  CONFIG.ship.noseConfidence = nose.confidence;

  // --- 3. 居中 + 缩放 + 旋转到"船头 +Z / 上方 +Y" ---
  const center = new Vector3(
    (bbox.min[0] + bbox.max[0]) / 2,
    (bbox.min[1] + bbox.max[1]) / 2,
    (bbox.min[2] + bbox.max[2]) / 2,
  );
  const ship = new Group();
  ship.name = 'shipLocal';

  // 编辑器“全选整船”写入的朝向修正：在船头归一化之后再整体旋转模型
  const modelRot = new Group();
  modelRot.name = 'modelRot';
  const mr = Array.isArray(def.model_rotation_deg) ? def.model_rotation_deg : [0, 0, 0];
  const D2R = Math.PI / 180;
  modelRot.rotation.set((Number(mr[0]) || 0) * D2R, (Number(mr[1]) || 0) * D2R, (Number(mr[2]) || 0) * D2R);
  ship.add(modelRot);

  // 上方方向：orientation.up = '-Y' 表示模型上方与标准坐标系相反（上下颠倒）。
  // 滚转必须放在船头归一化「之外」（先 yaw 把船头转到 +Z，再绕 +Z 滚转 180°），
  // 否则 ±X 船头的模型会先被滚转掉转 180°、船头又指回 -Z。
  const upGroup = new Group();
  upGroup.name = 'upFlip';
  upGroup.rotation.z = def.orientation?.up === '-Y' ? Math.PI : 0;
  modelRot.add(upGroup);

  const yawGroup = new Group();
  yawGroup.rotation.y = noseAxisToYaw(nose.axis);
  upGroup.add(yawGroup);

  model.position.sub(center); // 先居中（原始单位）
  const scaleGroup = new Group();
  scaleGroup.scale.setScalar(scale);
  scaleGroup.add(model);
  yawGroup.add(scaleGroup);

  const scaledSize = size.map((v) => v * scale);
  const halfLocal = new Vector3(scaledSize[0] / 2, scaledSize[1] / 2, scaledSize[2] / 2);
  // 局部坐标系下最长轴始终是 Z
  const localHalfZ = length_m / 2;

  // 全局静态合并：同材质静态舰体网格烘焙进 modelRot 局部坐标后合并，减少 draw call
  // （≥8 个网格才合；保留在 modelRot 内部，室内视角隐藏舰体、挖空舰体等逻辑不受影响）
  let mergeStat = null;
  try {
    mergeStat = batchStaticMeshes(modelRot, { minMeshes: 8, minGroup: 2 });
    if (mergeStat.removed) {
      console.log('STATIC_MERGE ' + (def?.classId ?? def?.id ?? '') + ' ' + JSON.stringify(mergeStat));
    }
  } catch (e) { console.warn('SHIP_STATIC_MERGE_FAIL :: ' + (e?.message || e)); }
  if (texStat && texStat.baked) {
    console.log('SHIP_TEX_BAKE ' + (def?.classId ?? def?.id ?? '') + ' ' + JSON.stringify(texStat));
  }

  // 舰体宽度（舰体局部 X 方向），相位环汇聚张角要用
  ship.updateMatrixWorld(true);
  const hullBox = new Box3().setFromObject(ship);
  const hullWidth = hullBox.max.x - hullBox.min.x;
  // 舰体自身局部包围盒（此时还未挂附加模型）：供室内视角判断哪些 always 附件其实在舰体内部，可参与距离裁剪
  ship.userData.hullLocalBox = { min: hullBox.min.toArray(), max: hullBox.max.toArray() };

  // 舰体表面预采样命中点（舰体局部坐标，约 12 个，按表面积均匀铺开；同型舰克隆共享 userData）
  // 护盾掉了 / 双方护盾椭球相交时，相位炮与鱼雷取这些点中离发射点最近的一个作为命中点。
  const hullHitPoints = attachHullSurfacePoints(ship, HULL_HIT_POINT_COUNT);
  // 牵引光束末端的舰体表面点：加载时一次采好（较密 128 点），运行时每帧只在点集里找最近点。
  // 空间站不能被牵引，跳过省加载时间。
  const tractorHitPoints = def?.kind === 'station' ? [] : attachTractorSurfacePoints(ship, TRACTOR_HULL_POINT_COUNT);

  // 自发光：m.emissiveIntensity 保留模型原始基准（只读不改），所有倍率缩放交给 m.emissiveNode 里的共享 uniform。
  // 空间站内部灯光兜底在装节点前把基准固定为 0.55，之后倍率统一乘 EMIS_SCALE_U，不会出现基准被覆盖后回不去。
  const stationOverride = !!(def.interior_lights && def.kind === 'station');
  if (stationOverride) {
    ship.traverse((o) => {
      if (!o.isMesh) return;
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of mats) {
        if (!m?.isMeshStandardMaterial || !m.map) continue;
        m.emissive.setHex(0xffffff);
        m.emissiveMap = m.map;
        m.emissiveIntensity = 0.55;
      }
    });
  }
  // IBL 环境贴图：让舰壳在背光面也有星光/银河带可反射（金属感、暗部层次），暗面不再是一片平灰
  // def.lighting = 单舰光照特调（只覆盖写了的键，其余继续跟随场景布光）
  const lighting = def?.lighting ?? null;
  applyShipEnv(ship, { lighting });
  applyShipSpec(ship, { lighting });

  // --- 4. 船头调试轴线（200 m 红线；AI/编辑器可关） ---
  let axisLine = null;
  if (debug) {
    const axisLen = CONFIG.ship.debugNoseAxisLength_m;
    const axisGeo = new BufferGeometry().setFromPoints([
      new Vector3(0, 0, localHalfZ - 10),
      new Vector3(0, 0, localHalfZ - 10 + axisLen),
    ]);
    axisLine = new Line(axisGeo, new LineBasicMaterial({ color: 0xff2222, depthTest: false }));
    axisLine.name = 'noseAxisDebug';
    axisLine.renderOrder = 999;
    ship.add(axisLine);
  }

  // --- 5. 碰撞代理可视化（默认隐藏） ---
  const colliderGroup = new Group();
  colliderGroup.name = 'colliderDebug';
  colliderGroup.visible = false;
  const colliders = Array.isArray(def.colliders) && def.colliders.length
    ? def.colliders : CONFIG.ship.colliders;
  for (const c of colliders) {
    if (c.type === 'obb') {
      const g = new Box3(
        new Vector3(...c.center).add(new Vector3(...c.halfExtents).negate()),
        new Vector3(...c.center).add(new Vector3(...c.halfExtents)),
      );
      const helper = new Box3Helper(g, 0x38e08a);
      colliderGroup.add(helper);
    } else {
      const a = new Vector3(...c.a);
      const b = new Vector3(...c.b);
      const geo = new BufferGeometry().setFromPoints([a, b]);
      const line = new Line(geo, new LineBasicMaterial({ color: 0x38e08a }));
      colliderGroup.add(line);
      for (const p of [a, b]) {
        const s = new Mesh(new SphereGeometry(c.radius, 12, 8),
          new MeshBasicMaterial({ color: 0x38e08a, wireframe: true }));
        s.position.copy(p);
        colliderGroup.add(s);
      }
    }
  }
  ship.add(colliderGroup);

  // --- 6. 附加模型（机库等）：挂在舰体局部坐标系（米，+Z 船头）下，跟船一起显示与转向 ---
  // 编辑器自己加载可编辑的副本，传 attachments:false 跳过这里。
  if (rawAttach && rawAttach.length) {
    const attachRoot = await buildShipAttachmentsFromRaw(def, rawAttach);
    if (attachRoot) {
      ship.add(attachRoot);
      // 跨对象同材质合并：只合并显示/隐藏生命周期一致、且不会被室内距离裁剪的常显外部附件
      try {
        const hullBox = ship.userData?.hullLocalBox || null;
        const hbMin = Array.isArray(hullBox?.min) ? hullBox.min : (hullBox?.min ? [hullBox.min.x, hullBox.min.y, hullBox.min.z] : null);
        const hbMax = Array.isArray(hullBox?.max) ? hullBox.max : (hullBox?.max ? [hullBox.max.x, hullBox.max.y, hullBox.max.z] : null);
        const carveEnabled = Array.isArray(def.attachments) && def.attachments.some((a) => a?.carve?.enabled === true);
        const hasInteriorCfg = !!(def?.interior && (def.interior.configured || def.interior.model || def.interior.source));
        const safeHolders = [];
        let skippedInside = 0;
        for (const holder of attachRoot.children) {
          const vis = holder.userData?.attachVisibility === 'interior' ? 'interior' : 'always';
          if (vis !== 'always') continue;
          const b = holder.userData?.attachBounds;
          let inside = false;
          if (b && hbMin && hbMax) {
            const cx = (b.min.x + b.max.x) * 0.5, cy = (b.min.y + b.max.y) * 0.5, cz = (b.min.z + b.max.z) * 0.5;
            inside = cx >= hbMin[0] && cx <= hbMax[0] && cy >= hbMin[1] && cy <= hbMax[1] && cz >= hbMin[2] && cz <= hbMax[2];
          }
          if (inside) skippedInside++;
          else safeHolders.push(holder);
        }
        let crossStat = null;
        if (safeHolders.length) {
          if (!hasInteriorCfg && !carveEnabled) {
            // 无室内/无挖空的舰：外部常显附件直接并入舰体（同材质跨对象合并）
            crossStat = mergeStaticMeshesAcross([modelRot, ...safeHolders], modelRot, { minGroup: 2 });
            for (const h of safeHolders) if (!h.children.length) h.parent?.remove(h);
            if (attachRoot.children.length === 0) attachRoot.parent?.remove(attachRoot);
          } else if (safeHolders.length >= 2) {
            // 有室内/挖空的舰：外部常显附件彼此合并（不并入会随室内隐藏的舰体），挂在 attachRoot 下（始终显示）
            crossStat = mergeStaticMeshesAcross(safeHolders, attachRoot, { minGroup: 2 });
            for (const h of safeHolders) if (!h.children.length) h.parent?.remove(h);
          }
        }
        ship.userData.crossMergeStat = crossStat;
        ship.userData.matDedupeStat = matDedupeStat;
        if (crossStat?.removed) {
          console.log('CROSS_MERGE ' + (def?.classId ?? def?.id ?? '') + ' holders=' + safeHolders.length + ' skipInside=' + skippedInside + ' ' + JSON.stringify({ meshes: crossStat.meshes, removed: crossStat.removed }));
        }
      } catch (e) { console.warn('CROSS_MERGE_FAIL :: ' + (e?.message || e)); }
    }
  }

  const metrics = {
    rawSize: size.map((v) => +v.toFixed(3)),
    scaledSize: scaledSize.map((v) => +v.toFixed(2)),
    longestAxis: longest,
    longestAxisScaled: +(Math.max(...scaledSize)).toFixed(3),
    scaleFactor: +scale.toFixed(6),
    noseAxis: nose.axis,
    noseConfidence: +nose.confidence.toFixed(3),
    noseDetail: nose.detail,
    vertexSamples: points.length,
    colliders: colliders.length,
    halfLocal: halfLocal.toArray().map((v) => +v.toFixed(1)),
    localHalfZ,
    hullWidth_m: +hullWidth.toFixed(1),
    hullHitPoints: hullHitPoints.length,
    tractorHitPoints: tractorHitPoints.length,
  };

  console.log('SHIP_BBOX raw=' + JSON.stringify(metrics.rawSize)
    + ' scaled=' + JSON.stringify(metrics.scaledSize)
    + ' scale=' + metrics.scaleFactor
    + ' noseAxis=' + metrics.noseAxis
    + ' conf=' + metrics.noseConfidence);

  return { group: ship, axisLine, colliderGroup, metrics, gltf };
}

// 舰桥内饰材质的通用调光（不按具体舰名写特判）：
// 1) 部分座舱模型的 emissiveMap 等于整张 albedo/灯光图，室内近距离会被自发光冲白 → 额外衰减；
// 2) KHR_materials_unlit 会被 GLTFLoader 变成 MeshBasicMaterial，完全不吃光照，容易显得“自己发光” → 压一点。
const INTERIOR_EMISSIVE_DIM = 0.55;
const INTERIOR_UNLIT_DIM = 0.8;
function gradeInteriorMaterials(root) {
  const done = new Set();
  root.traverse((o) => {
    if (!o.isMesh) return;
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of mats) {
      if (!m || done.has(m)) continue;
      done.add(m);
      if (m.isMeshBasicMaterial) {
        m.color.multiplyScalar(INTERIOR_UNLIT_DIM);
        m.needsUpdate = true;
      } else if (m.isMeshStandardMaterial && m.emissive) {
        const hasEmissive = m.emissiveMap || (m.emissive.r + m.emissive.g + m.emissive.b) > 1e-4;
        if (!hasEmissive) continue;
        m.emissive.multiplyScalar(INTERIOR_EMISSIVE_DIM);
        m.needsUpdate = true;
      }
    }
  });
}

/**
 * 舰桥内饰：按类配置加载第一人称内饰模型（米制，不做 length_m 缩放），
 * 摆到舰体局部坐标系。没有配置内饰时返回 null。
 */
export async function loadShipInterior(def) {
  if (def?.interior?.source === 'hull') return null;   // 自带内饰：直接用船模本身，不加载额外模型
  const url = resolveShipInteriorUrl(def);
  if (!url) return null;
  const loader = registerGltfCompat(new GLTFLoader());
  const gltf = await loader.loadAsync(url);
  try { await bakeObjectTextures(gltf.scene); } catch (e) { console.warn('INTERIOR_TEX_BAKE_FAIL :: ' + (e?.message || e)); }
  gradeInteriorMaterials(gltf.scene);
  applyShipEnv(gltf.scene, { lighting: def?.lighting ?? null });
  // 自动归一化：按原始模型包围盒 + 相机眼位算出缩放（不写回 ship.json；autoFit:false 时退回手动 scale）
  const fit = registerInteriorFit(def, gltf.scene);
  if (fit) {
    console.log('INTERIOR_FIT ' + (def?.classId ?? def?.id ?? '') + ' scale=' + fit.scale.toFixed(5)
      + ' eye=' + fit.eyeHeight_m.toFixed(2) + 'm roomH=' + fit.roomHeight_m.toFixed(2) + 'm');
  }
  const group = new Group();
  group.name = 'bridgeInterior';
  group.applyMatrix4(interiorMatrix(def));
  group.add(gltf.scene);
  group.updateMatrixWorld(true);
  return group;
}

/**
 * 自动挖空：内饰最大包围矩形沿 +Z 向前延伸成柱体，与舰体布尔相减。
 * shipGroup 是舰体根（loadShip 返回的 group），interiorGroup 尚未挂进舰体时传入也能算。
 * 返回替换舰体的新网格（调用方负责挂到 shipGroup 下并隐藏原舰体）。
 */
export function buildCarvedHull(shipGroup, interiorGroup, def) {
  if (!shipGroup) return null;
  const prisms = [];
  // 舰桥内饰柱体（自带内饰不挖空；独立内饰按包围盒沿 +Z 推）
  if (def?.interior?.source !== 'hull' && interiorGroup && def?.interior?.carve?.enabled !== false) {
    const box = interiorBox(interiorGroup, shipGroup);
    if (box && !box.isEmpty()) {
      const prism = carvePrism(box, def);
      if (prism) prisms.push(prism);
    }
  }
  // 附加模型的“推子挖空”：每个启用的附件沿自己可调的方向推出柱体（截面宽度取该方向下的自身投影）
  const attachRoot = shipGroup.getObjectByName?.('shipAttachments') ?? shipGroup.children?.find((c) => c.name === 'shipAttachments');
  if (attachRoot) prisms.push(...attachmentCarvePrisms(shipGroup, attachRoot, def));
  if (!prisms.length) return null;
  const r = carveHull(shipGroup, prisms);
  if (!r) return null;
  const mesh = new Mesh(r.geometry, r.materials.length > 1 ? r.materials : r.materials[0]);
  mesh.name = 'hullCarved';
  return mesh;
}

// ---------------- 附加模型（机库、吊舱等） ----------------
// 约定：模型以自身包围盒中心为原点，按 ship.json 的 position / rotation_deg / scale
// 摆在舰体局部坐标系（米，+Z 船头）里；编辑器和游戏读的是同一套数据、同一套加载逻辑。
const ATT_D2R = Math.PI / 180;

/** 把解析出来的附加模型包成“包围盒中心 = 原点”的组，并挂上与舰体一致的 IBL/自发光材质节点 */
async function wrapAttachmentScene(scene3d, lighting = null) {
  scene3d.updateMatrixWorld(true);
  // 贴图烘焙：附加模型（机库/舷窗内饰等）首次上传前降采样超大贴图
  try { await bakeObjectTextures(scene3d); } catch (e) { console.warn('ATTACH_TEX_BAKE_FAIL :: ' + (e?.message || e)); }
  const box = new Box3().setFromObject(scene3d);
  const center = box.isEmpty() ? new Vector3() : box.getCenter(new Vector3());
  scene3d.position.sub(center);
  const wrap = new Group();
  wrap.name = 'attachmentObject';
  wrap.add(scene3d);
  wrap.updateMatrixWorld(true);
  applyShipEnv(wrap, { lighting });
  applyShipSpec(wrap, { lighting });
  batchStaticAttachmentMeshes(wrap);
  return wrap;
}

/**
 * 静态附加模型合批：复杂 Sketchfab 室内模型常把同一材质拆成成百上千个小网格
 * （主穿梭机库 5100 个 Mesh / 仅 76 个材质，观察室 2167 / 32，Nine Forward 2260 / 59）。
 * 这里把「同一材质、静态、非透明、无蒙皮/变形」的网格按材质合并成一个大 Mesh：
 *  - 顶点、三角面、UV、材质、贴图全部保留，不删任何面；只是把节点层级烘焙进顶点并减少 draw call；
 *  - 透明材质保留原网格（排序/半透明观感不变）；
 *  - 合批后再裁掉空壳节点，避免几千个空 Group 每帧参与场景遍历。
 * 少于 48 个网格的简单附件不动（本身很轻，没必要增加加载时间）。
 */
// 烘焙矩阵后若行列式为负（GLB 里常见的镜像缩放节点），三角形绕序会翻转 → 必须手动翻转绕序，
// 否则合批后这些面的正反面与原来相反（会被背面剔除/法线看起来反掉）。
function flipGeometryWinding(g) {
  if (g.index) {
    const a = g.index.array;
    for (let i = 0; i + 2 < a.length; i += 3) {
      const t = a[i + 1]; a[i + 1] = a[i + 2]; a[i + 2] = t;
    }
    g.index.needsUpdate = true;
  } else {
    for (const name of Object.keys(g.attributes)) {
      const at = g.attributes[name];
      const arr = at.array, sz = at.itemSize;
      for (let v = 0; v + 2 < at.count; v += 3) {
        const o1 = (v + 1) * sz, o2 = (v + 2) * sz;
        for (let k = 0; k < sz; k++) { const t = arr[o1 + k]; arr[o1 + k] = arr[o2 + k]; arr[o2 + k] = t; }
      }
      at.needsUpdate = true;
    }
  }
}

function commonKeepAttrs(list) {
  const names = ['position', 'normal', 'uv', 'uv1', 'uv2', 'tangent', 'color'];
  const keep = [];
  for (const name of names) {
    if (name === 'position') { keep.push(name); continue; }
    let itemSize = -1, normalized = null, ok = true, floatOnly = true;
    for (const o of list) {
      const a = o.geometry.getAttribute(name);
      if (!a) { ok = false; break; }
      if (itemSize < 0) { itemSize = a.itemSize; normalized = !!a.normalized; }
      else if (a.itemSize !== itemSize || !!a.normalized !== normalized) { ok = false; break; }
      if (a.array && a.array.constructor !== Float32Array) floatOnly = false;
    }
    if (!ok || itemSize <= 0) continue;
    // 切线与顶点色可能被量化成整数属性，类型不一致会让 mergeGeometries 失败 → 只保留全 float 的
    if ((name === 'tangent' || name === 'color') && !floatOnly) continue;
    keep.push(name);
  }
  return keep;
}

/**
 * 全局静态合并：把 root 子树下「同一材质、静态、非透明、无蒙皮/变形」的网格按材质合并成单个 Mesh。
 * 顶点、三角面、UV、法线、切线、顶点色、材质、贴图全部保留；只把节点层级烘焙进顶点并减少 draw call。
 * 透明材质、多材质网格、蒙皮、实例化、变形目标、带 noBatch 标记的网格原样保留。
 * 少于 minMeshes 个网格的根不动（避免给简单模型增加无谓加载时间）。
 */
export function batchStaticMeshes(root, opts = {}) {
  const minMeshes = opts.minMeshes ?? 48;
  const minGroup = opts.minGroup ?? 2;
  const stats = { meshes: 0, beforeEach: 0, afterEach: 0, removed: 0 };
  if (!root) return stats;
  root.updateMatrixWorld(true);
  const meshes = [];
  root.traverse((o) => {
    if (!o.isMesh || o.isSkinnedMesh || o.isInstancedMesh) return;
    if (Array.isArray(o.material) || !o.material) return;
    if (o.material.transparent || o.material.depthWrite === false) return;
    if (o.morphTargetInfluences && o.morphTargetInfluences.length) return;
    if (o.userData?.noBatch) return;
    const pos = o.geometry?.getAttribute?.('position');
    if (!pos) return;
    if (pos.isInterleavedBufferAttribute) return;   // 交错缓冲不参与（clone/变换会改到共享缓冲）
    meshes.push(o);
  });
  stats.meshes = meshes.length;
  if (meshes.length < minMeshes) return stats;
  _mergeStaticMeshList(meshes, root, minGroup, stats);
  // 清理合并后留下的空节点（不删 root 本身）
  const prune = (node) => {
    for (let i = node.children.length - 1; i >= 0; i--) {
      const c = node.children[i];
      prune(c);
      if (!c.isMesh && !c.isLight && !c.isLine && !c.isLineSegments && !c.isPoints && !c.isCamera && c.children.length === 0) node.remove(c);
    }
  };
  prune(root);
  return stats;
}

/** 把已收集的静态网格按材质合并到 targetRoot（矩阵烘焙到 targetRoot 局部空间） */
function _mergeStaticMeshList(meshes, targetRoot, minGroup, stats) {
  if (!meshes.length || !targetRoot) return stats;
  targetRoot.updateMatrixWorld(true);
  stats.beforeEach = meshes.length;
  const invRoot = new Matrix4().copy(targetRoot.matrixWorld).invert();
  const byMat = new Map();
  for (const o of meshes) {
    let arr = byMat.get(o.material);
    if (!arr) { arr = []; byMat.set(o.material, arr); }
    arr.push(o);
  }
  const removeList = [];
  for (const [mat, list] of byMat) {
    if (list.length < minGroup) continue;
    const keepNames = commonKeepAttrs(list);
    const needNormal = !keepNames.includes('normal');
    const temps = [];
    let ok = true;
    for (const o of list) {
      try {
        const g = o.geometry.clone();
        const m4 = new Matrix4().multiplyMatrices(invRoot, o.matrixWorld);
        g.applyMatrix4(m4);
        if (m4.determinant() < 0) flipGeometryWinding(g);
        for (const name of Object.keys(g.attributes)) {
          if (!keepNames.includes(name)) g.deleteAttribute(name);
        }
        if (needNormal) g.computeVertexNormals();
        temps.push(g);
      } catch { ok = false; break; }
    }
    if (!ok) { for (const g of temps) g.dispose(); continue; }
    // 有部分带索引、部分不带时统一转非索引，避免 mergeGeometries 报格式不一致
    const anyIndexed = temps.some((g) => !!g.index);
    const allIndexed = temps.every((g) => !!g.index);
    let use = temps;
    if (anyIndexed && !allIndexed) {
      use = temps.map((g) => {
        if (!g.index) return g;
        const ng = g.toNonIndexed();
        g.dispose();
        return ng;
      });
    }
    let merged = null;
    try { merged = mergeGeometries(use, false); } catch { merged = null; }
    for (const g of use) g.dispose();
    if (!merged) continue;
    merged.computeBoundingBox();
    merged.computeBoundingSphere();
    const bm = new Mesh(merged, mat);
    bm.name = 'batch_' + (mat.name || 'mat');
    targetRoot.add(bm);
    for (const o of list) removeList.push(o);
  }
  if (!removeList.length) return stats;
  for (const o of removeList) o.parent?.remove(o);
  stats.removed = (stats.removed || 0) + removeList.length;
  stats.afterEach = stats.beforeEach - removeList.length + (() => {
    let n = 0;
    targetRoot.traverse((o) => { if (o.isMesh && String(o.name).startsWith('batch_')) n++; });
    return n;
  })();
  return stats;
}

/**
 * 跨对象同材质合并：把多个根（例如舰体与多个常显附件 holder、或多个外部附件）下
 * 共享同一材质对象的静态不透明网格合并成 targetRoot 下的单个 Mesh。
 * 只合并调用方确认“显示/隐藏生命周期一致”的根；合并后原网格从各自树上移除。
 */
export function mergeStaticMeshesAcross(roots, targetRoot, opts = {}) {
  const minGroup = opts.minGroup ?? 2;
  const stats = { meshes: 0, beforeEach: 0, afterEach: 0, removed: 0 };
  if (!targetRoot || !Array.isArray(roots) || !roots.length) return stats;
  targetRoot.updateMatrixWorld(true);
  for (const r of roots) r?.updateMatrixWorld?.(true);
  const meshes = [];
  const seen = new Set();
  for (const root of roots) {
    if (!root) continue;
    root.traverse((o) => {
      if (seen.has(o)) return;
      seen.add(o);
      if (!o.isMesh || o.isSkinnedMesh || o.isInstancedMesh) return;
      if (Array.isArray(o.material) || !o.material) return;
      if (o.material.transparent || o.material.depthWrite === false) return;
      if (o.morphTargetInfluences && o.morphTargetInfluences.length) return;
      if (o.userData?.noBatch) return;
      const pos = o.geometry?.getAttribute?.('position');
      if (!pos || pos.isInterleavedBufferAttribute) return;
      meshes.push(o);
    });
  }
  stats.meshes = meshes.length;
  _mergeStaticMeshList(meshes, targetRoot, minGroup, stats);
  return stats;
}

// ---------------- 跨对象同材质去重（贴图内容哈希签名） ----------------
// 不同 GLB 各自加载时，同一张贴图/同一套材质参数会被重复创建成不同材质对象（管线/贴图/采样器各一份）。
// 这里按“贴图内容（缩略图像素哈希 + 尺寸 + 采样参数）+ 材质标量参数”生成签名，签名相同的材质只保留一个，
// 所有引用旧材质的网格改指向保留材质 → 贴图/管线共享，并为后续跨对象合并/实例化打基础。
// 任何贴图内容哈希失败（0）都直接放弃该材质的去重，宁可少合并也不误合并。
const _imgHashCache = new WeakMap();
let _hashCanvas = null;
function imageHashSync(img) {
  if (!img) return 0;
  if (_imgHashCache.has(img)) return _imgHashCache.get(img);
  let h = 0;
  try {
    if (!_hashCanvas) {
      if (typeof OffscreenCanvas !== 'undefined') _hashCanvas = new OffscreenCanvas(16, 16);
      else if (typeof document !== 'undefined') { const c = document.createElement('canvas'); c.width = 16; c.height = 16; _hashCanvas = c; }
    }
    const ctx = _hashCanvas?.getContext?.('2d', { willReadFrequently: true });
    if (ctx) {
      ctx.clearRect(0, 0, 16, 16);
      ctx.drawImage(img, 0, 0, 16, 16);
      const d = ctx.getImageData(0, 0, 16, 16).data;
      h = 2166136261 >>> 0;
      for (let i = 0; i < d.length; i++) { h ^= d[i]; h = Math.imul(h, 16777619) >>> 0; }
      const w = img.width || img.videoWidth || 0, hh = img.height || img.videoHeight || 0;
      h = (h ^ Math.imul(w, 73856093) ^ Math.imul(hh, 19349663)) >>> 0;
    }
  } catch { h = 0; }
  _imgHashCache.set(img, h);
  return h;
}
const TEX_SLOTS = ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap', 'bumpMap', 'aoMap', 'alphaMap',
  'clearcoatMap', 'clearcoatNormalMap', 'clearcoatRoughnessMap', 'sheenColorMap', 'specularColorMap', 'specularIntensityMap', 'transmissionMap', 'thicknessMap'];
function materialSignature(m) {
  if (!m || !m.isMeshStandardMaterial || m.isNodeMaterial) return null;
  let sig = (m.isMeshPhysicalMaterial ? 'P|' : 'S|')
    + `${m.color?.getHex?.()}|${m.roughness}|${m.metalness}|${m.emissive?.getHex?.()}|${m.emissiveIntensity}|`
    + `${m.opacity}|${m.transparent ? 1 : 0}|${m.alphaTest}|${m.depthWrite ? 1 : 0}|${m.depthTest ? 1 : 0}|${m.side}|${m.vertexColors ? 1 : 0}|${m.flatShading ? 1 : 0}|${m.blending}|${m.premultipliedAlpha ? 1 : 0}|${m.toneMapped ? 1 : 0}|`;
  if (m.isMeshPhysicalMaterial) {
    sig += `${m.clearcoat}|${m.clearcoatRoughness}|${m.transmission}|${m.thickness}|${m.ior}|${m.sheen}|${m.iridescence}|`;
  }
  for (const k of TEX_SLOTS) {
    const t = m[k];
    if (!t) { sig += `${k}:-;`; continue; }
    const ih = imageHashSync(t.source?.data);
    if (!ih) return null;
    sig += `${k}:${ih},${t.colorSpace},${t.wrapS},${t.wrapT},${t.repeat?.x},${t.repeat?.y},${t.offset?.x},${t.offset?.y},${t.rotation},${t.center?.x},${t.center?.y},${t.flipY ? 1 : 0},${t.channel},${t.minFilter},${t.magFilter},${t.anisotropy},${t.generateMipmaps ? 1 : 0};`;
  }
  return sig;
}
export function dedupeMaterialsAcross(roots) {
  const mats = new Set();
  const uses = new Map();   // material -> [{ o, idx }]
  for (const root of roots) {
    root?.traverse?.((o) => {
      if (!o.isMesh) return;
      const arr = Array.isArray(o.material) ? o.material : [o.material];
      for (let i = 0; i < arr.length; i++) {
        const m = arr[i];
        if (!m || !m.isMeshStandardMaterial) continue;
        mats.add(m);
        let u = uses.get(m);
        if (!u) { u = []; uses.set(m, u); }
        u.push({ o, idx: arr.length > 1 ? i : -1 });
      }
    });
  }
  const canon = new Map();
  let scanned = 0, merged = 0;
  for (const m of mats) {
    let sig = null;
    try { sig = materialSignature(m); } catch { sig = null; }
    if (!sig) continue;
    scanned++;
    const kept = canon.get(sig);
    if (!kept) { canon.set(sig, m); continue; }
    for (const u of uses.get(m) || []) {
      const o = u.o;
      if (!o) continue;
      if (u.idx < 0) { if (o.material === m) o.material = kept; }
      else if (Array.isArray(o.material)) {
        const na = o.material.slice(); na[u.idx] = kept; o.material = na;
      }
    }
    merged++;
  }
  return { materials: mats.size, scanned, merged };
}

function batchStaticAttachmentMeshes(root) {
  return batchStaticMeshes(root, { minMeshes: 48, minGroup: 2 });
}


/** 从 URL（类文件夹里的 GLB）加载一个附加模型，返回已居中的组 */
export async function loadShipAttachment(url, lighting = null) {
  const gltf = await registerGltfCompat(new GLTFLoader()).loadAsync(url);
  return wrapAttachmentScene(gltf.scene, lighting);
}

/** 从内存里的 GLB 二进制解析一个附加模型（编辑器导入/转换后预览用） */
export async function parseShipAttachment(buffer, lighting = null) {
  const gltf = await registerGltfCompat(new GLTFLoader()).parseAsync(buffer, '');
  return wrapAttachmentScene(gltf.scene, lighting);
}

/** 只加载附件原始 glTF 场景（不烘焙/不应用环境/不合批），供跨对象材质去重后统一包装 */
async function loadRawAttachmentScenes(def) {
  const list = Array.isArray(def?.attachments) ? def.attachments : [];
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    const url = resolveShipAttachmentUrl(def, a);
    if (!url) continue;
    try {
      const gltf = await registerGltfCompat(new GLTFLoader()).loadAsync(url);
      out.push({ index: i, a, scene: gltf.scene });
    } catch (e) {
      console.warn('SHIP_ATTACH_FAIL ' + (def?.classId ?? def?.id ?? '') + ' #' + i + ' ' + (a?.model ?? '') + ' :: ' + (e?.message || e));
    }
  }
  return out;
}

/** 用已去重材质的原始附件场景构建 shipAttachments 组（包装/烘焙/环境/合批在这里做） */
async function buildShipAttachmentsFromRaw(def, rawList) {
  if (!rawList?.length) return null;
  const root = new Group();
  root.name = 'shipAttachments';
  for (const raw of rawList) {
    const i = raw.index;
    const a = raw.a;
    try {
      const obj = await wrapAttachmentScene(raw.scene, def?.lighting ?? null);
      const holder = new Group();
      holder.name = `attachment_${i}`;
      const p = a.position ?? [0, 0, 0];
      holder.position.set(p[0] || 0, p[1] || 0, p[2] || 0);
      const r = a.rotation_deg ?? [0, 0, 0];
      holder.rotation.set((r[0] || 0) * ATT_D2R, (r[1] || 0) * ATT_D2R, (r[2] || 0) * ATT_D2R);
      const s = a.scale ?? [1, 1, 1];
      holder.scale.set(
        Math.max(1e-4, Math.abs(s[0] || 1e-4)),
        Math.max(1e-4, Math.abs(s[1] || 1e-4)),
        Math.max(1e-4, Math.abs(s[2] || 1e-4)),
      );
      holder.add(obj);
      // 显示时机：仅室内显示的附加模型平时（室外视角）隐藏，等进室内视角由主循环打开
      const vis = a.visibility === 'interior' ? 'interior' : 'always';
      holder.userData.attachVisibility = vis;
      holder.visible = vis !== 'interior';
      root.add(holder);
    } catch (e) {
      console.warn('SHIP_ATTACH_FAIL ' + (def?.classId ?? def?.id ?? '') + ' #' + i + ' ' + (a?.model ?? '') + ' :: ' + (e?.message || e));
    }
  }
  if (!root.children.length) return null;
  // 记录每个 holder 在舰体局部坐标（米）下的包围盒，供主循环室内距离裁剪使用
  root.updateMatrixWorld(true);
  for (const holder of root.children) {
    const box = new Box3().setFromObject(holder);
    if (!box.isEmpty()) holder.userData.attachBounds = box.clone();
  }
  return root;
}

/**
 * 加载一艘船的全部附加模型，返回名为 shipAttachments 的组（舰体局部坐标）。
 * 每个附加模型包一层 holder（应用 position/rotation/scale），holder 名 attachment_<i>。
 * 某个文件缺失/损坏只跳过它自己，不影响主舰体和其它附加模型。
 */
export async function loadShipAttachments(def) {
  const raw = await loadRawAttachmentScenes(def);
  if (!raw.length) return null;
  // 附件彼此之间先做跨对象同材质去重（同贴图/同参数的材质共享一份）
  try {
    const roots = raw.map((r) => r.scene);
    if (roots.length >= 2) {
      const st = dedupeMaterialsAcross(roots);
      if (st.merged) console.log('MAT_DEDUPE_ATT ' + (def?.classId ?? def?.id ?? '') + ' ' + JSON.stringify(st));
    }
  } catch (e) { console.warn('MAT_DEDUPE_ATT_FAIL :: ' + (e?.message || e)); }
  return buildShipAttachmentsFromRaw(def, raw);
}
