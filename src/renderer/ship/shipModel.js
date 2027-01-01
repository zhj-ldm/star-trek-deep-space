// 飞船模型加载：自动缩放 / 自动识别船头 / 居中 / 调试轴线 / 碰撞代理可视化
import {
  Group, Box3, Vector3, BufferGeometry, LineSegments, LineBasicMaterial, EdgesGeometry,
  Box3Helper, Line, BufferAttribute, Mesh, MeshBasicMaterial, SphereGeometry, Euler, Color,
} from 'three';
import { materialRoughness, materialMetalness, materialSpecularIntensity, materialColor, materialEmissive, materialEnvIntensity, uniform, max, min, mix, vec3, vec4, float, select } from 'three/tsl';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { registerGltfCompat } from '../../shared/gltfSpecGloss.js';
import { CONFIG } from '../../shared/config.js';
import { detectNoseAxis, noseAxisToYaw } from '../../shared/noseDetect.js';
import { colliderLocalAABB } from '../../shared/colliders.js';
import { resolveShipInteriorUrl, resolveShipAttachmentUrl } from '../../shared/ship/shipConfig.js';
import { interiorMatrix, interiorBox, carvePrism, carveHull, registerInteriorFit } from '../../shared/ship/interiorView.js';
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

  // 舰体宽度（舰体局部 X 方向），相位环汇聚张角要用
  ship.updateMatrixWorld(true);
  const hullBox = new Box3().setFromObject(ship);
  const hullWidth = hullBox.max.x - hullBox.min.x;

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
  if (options.attachments !== false && Array.isArray(def.attachments) && def.attachments.length) {
    const attachRoot = await loadShipAttachments(def);
    if (attachRoot) ship.add(attachRoot);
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
  if (!shipGroup || !interiorGroup) return null;
  if (def?.interior?.carve?.enabled === false) return null;
  const box = interiorBox(interiorGroup, shipGroup);
  if (!box || box.isEmpty()) return null;
  const prism = carvePrism(box, def);
  const r = carveHull(shipGroup, prism);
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
function wrapAttachmentScene(scene3d, lighting = null) {
  scene3d.updateMatrixWorld(true);
  const box = new Box3().setFromObject(scene3d);
  const center = box.isEmpty() ? new Vector3() : box.getCenter(new Vector3());
  scene3d.position.sub(center);
  const wrap = new Group();
  wrap.name = 'attachmentObject';
  wrap.add(scene3d);
  wrap.updateMatrixWorld(true);
  applyShipEnv(wrap, { lighting });
  applyShipSpec(wrap, { lighting });
  return wrap;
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

/**
 * 加载一艘船的全部附加模型，返回名为 shipAttachments 的组（舰体局部坐标）。
 * 每个附加模型包一层 holder（应用 position/rotation/scale），holder 名 attachment_<i>。
 * 某个文件缺失/损坏只跳过它自己，不影响主舰体和其它附加模型。
 */
export async function loadShipAttachments(def) {
  const list = Array.isArray(def?.attachments) ? def.attachments : [];
  if (!list.length) return null;
  const root = new Group();
  root.name = 'shipAttachments';
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    const url = resolveShipAttachmentUrl(def, a);
    if (!url) continue;
    try {
      const obj = await loadShipAttachment(url, def?.lighting ?? null);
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
  return root.children.length ? root : null;
}
