// 飞船模型加载：自动缩放 / 自动识别船头 / 居中 / 调试轴线 / 碰撞代理可视化
import {
  Group, Box3, Vector3, BufferGeometry, LineSegments, LineBasicMaterial, EdgesGeometry,
  Box3Helper, Line, BufferAttribute, Mesh, MeshBasicMaterial, SphereGeometry, Euler,
} from 'three';
import { materialRoughness, uniform, max, materialEmissive, materialEnvIntensity } from 'three/tsl';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { registerGltfCompat } from '../../shared/gltfSpecGloss.js';
import { CONFIG } from '../../shared/config.js';
import { detectNoseAxis, noseAxisToYaw } from '../../shared/noseDetect.js';
import { colliderLocalAABB } from '../../shared/colliders.js';
import { resolveShipInteriorUrl, resolveShipAttachmentUrl } from '../../shared/ship/shipConfig.js';
import { interiorMatrix, interiorBox, carvePrism, carveHull } from '../../shared/ship/interiorView.js';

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

// ---------------- 舰体高光抑制（只挂舰船外壳：抬粗糙度下限，不碰灯表、不动 LightsNode）
const MIN_ROUGH_U = uniform(CONFIG.look?.minRoughness ?? 0);
const SPEC_MATS = new Set();   // 已安装节点的材质（只安装一次）
export function setShipMinRoughness(v) { MIN_ROUGH_U.value = v; }
export function getShipMinRoughness() { return MIN_ROUGH_U.value; }
function applyShipSpec(root) {
  if (!root || !SHIP_ENV) return;
  root.traverse((o) => {
    if (!o.isMesh) return;
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of mats) {
      if (!m?.isMeshStandardMaterial || SPEC_MATS.has(m)) continue;
      m.roughnessNode = max(materialRoughness, MIN_ROUGH_U);
      SPEC_MATS.add(m);
      m.needsUpdate = true;
    }
  });
}
function applyShipEnv(root, { lights = true } = {}) {
  if (!root || !SHIP_ENV) return;
  root.traverse((o) => {
    if (!o.isMesh) return;
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of mats) {
      if (!m?.isMeshStandardMaterial) continue;
      if (ENV_MATS.has(m)) { m.envMapIntensity = SHIP_ENV.intensity; continue; }
      ENV_MATS.add(m);
      m.envMap = SHIP_ENV.tex;
      m.envMapIntensity = SHIP_ENV.intensity;
      // 有自发光的材质统一挂共享 uniform 缩放节点（外壳和内饰都走这里，基准 m.emissiveIntensity 保持不变）
      const hasEmissiveColor = m.emissive ? (m.emissive.r + m.emissive.g + m.emissive.b) > 1e-4 : false;
      if (m.emissiveMap || hasEmissiveColor) {
        if (m.emissiveIntensity == null || m.emissiveIntensity <= 0) m.emissiveIntensity = 1;
        m.emissiveNode = materialEmissive.mul(EMIS_SCALE_U);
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

  const yawGroup = new Group();
  yawGroup.rotation.y = noseAxisToYaw(nose.axis);
  modelRot.add(yawGroup);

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
  applyShipEnv(ship);
  applyShipSpec(ship);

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
  };

  console.log('SHIP_BBOX raw=' + JSON.stringify(metrics.rawSize)
    + ' scaled=' + JSON.stringify(metrics.scaledSize)
    + ' scale=' + metrics.scaleFactor
    + ' noseAxis=' + metrics.noseAxis
    + ' conf=' + metrics.noseConfidence);

  return { group: ship, axisLine, colliderGroup, metrics, gltf };
}

/**
 * 舰桥内饰：按类配置加载第一人称内饰模型（米制，不做 length_m 缩放），
 * 摆到舰体局部坐标系。没有配置内饰时返回 null。
 */
export async function loadShipInterior(def) {
  const url = resolveShipInteriorUrl(def);
  if (!url) return null;
  const loader = registerGltfCompat(new GLTFLoader());
  const gltf = await loader.loadAsync(url);
  applyShipEnv(gltf.scene);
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
function wrapAttachmentScene(scene3d) {
  scene3d.updateMatrixWorld(true);
  const box = new Box3().setFromObject(scene3d);
  const center = box.isEmpty() ? new Vector3() : box.getCenter(new Vector3());
  scene3d.position.sub(center);
  const wrap = new Group();
  wrap.name = 'attachmentObject';
  wrap.add(scene3d);
  wrap.updateMatrixWorld(true);
  applyShipEnv(wrap);
  applyShipSpec(wrap);
  return wrap;
}

/** 从 URL（类文件夹里的 GLB）加载一个附加模型，返回已居中的组 */
export async function loadShipAttachment(url) {
  const gltf = await registerGltfCompat(new GLTFLoader()).loadAsync(url);
  return wrapAttachmentScene(gltf.scene);
}

/** 从内存里的 GLB 二进制解析一个附加模型（编辑器导入/转换后预览用） */
export async function parseShipAttachment(buffer) {
  const gltf = await registerGltfCompat(new GLTFLoader()).parseAsync(buffer, '');
  return wrapAttachmentScene(gltf.scene);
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
      const obj = await loadShipAttachment(url);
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
      root.add(holder);
    } catch (e) {
      console.warn('SHIP_ATTACH_FAIL ' + (def?.classId ?? def?.id ?? '') + ' #' + i + ' ' + (a?.model ?? '') + ' :: ' + (e?.message || e));
    }
  }
  return root.children.length ? root : null;
}
