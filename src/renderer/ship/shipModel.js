// 飞船模型加载：自动缩放 / 自动识别船头 / 居中 / 调试轴线 / 碰撞代理可视化
import {
  Group, Box3, Vector3, BufferGeometry, LineSegments, LineBasicMaterial, EdgesGeometry,
  Box3Helper, Line, BufferAttribute, Mesh, MeshBasicMaterial, SphereGeometry, Euler,
} from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { registerGltfCompat } from '../../shared/gltfSpecGloss.js';
import { CONFIG } from '../../shared/config.js';
import { detectNoseAxis, noseAxisToYaw } from '../../shared/noseDetect.js';
import { colliderLocalAABB } from '../../shared/colliders.js';

const SAMPLE_STRIDE = 5;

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

  // 内部灯光：把贴图同时当自发光贴图，背光/夜面也能看见站体亮窗
  if (def.interior_lights) {
    ship.traverse((o) => {
      if (!o.isMesh) return;
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of mats) {
        if (!m?.isMeshStandardMaterial || !m.map) continue;
        m.emissive.setHex(0xffffff);
        m.emissiveMap = m.map;
        m.emissiveIntensity = 0.55;
        m.needsUpdate = true;
      }
    });
  }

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
