// 舰桥内饰：第一人称相机位姿 + 自动挖空柱体，编辑器与游戏共用同一套计算，
// 保证「编辑器实时预览」和「游戏内 I 键室内视角」看到的画面一致。
//
// 坐标约定见 ship/shipConfig.js：+Z 船头、+Y 舰体上方、单位米、原点 = 模型包围盒中心。
// 内饰来源 source：
//   'model'（默认）= 单独导入的内饰模型，按 def.interior.position / rotation_deg / scale 摆到舰体局部坐标系里，
//                    第一人称相机再相对内饰模型原点偏移 + 朝向（yaw/pitch，度）；
//   'hull'          = 直接用飞船模型自带的内饰：不加载额外模型、不缩放不挖空，
//                    第一人称相机坐标直接就是舰体局部坐标（米），放进船模内部看它自己的内饰。

import {
  Box3, BoxGeometry, BufferAttribute, Euler, Matrix4, Quaternion, Vector3,
} from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { Brush, Evaluator, SUBTRACTION } from 'three-bvh-csg';

const D2R = Math.PI / 180;

// ---------------- 舰桥自动归一化（免逐舰手调大小） ----------------
// 不逐艘船调 scale：模型加载后按「坐姿眼高」统一缩放 —— 把相机配置点(眼位) 到舱内地板的
// 原始距离换算成真实坐姿眼高 INTERIOR_EYE_HEIGHT_M。不管模型来源/单位是 BC 单位、米还是
// 英寸，进游戏后眼高与舱内比例都一致，不再需要每艘船在 ship.json 里手填 scale。
// 结果按 def 对象缓存在 WeakMap（不写回 ship.json）；interior.autoFit === false 时退回手动 scale。
export const INTERIOR_EYE_HEIGHT_M = 1.25;
const INTERIOR_ROOM_H_MIN_M = 1.6;   // 净高下限：相机配得贴地板时不至于把房间缩成玩具屋
const INTERIOR_ROOM_H_MAX_M = 6.0;   // 净高上限：相机配得贴顶时不至于把房间撑成体育馆
const interiorFitCache = new WeakMap();

/** 由「原始（未缩放）模型包围盒 + def.interior」计算自动缩放；盒子无效 / 关闭 autoFit 返回 null */
export function computeInteriorFit(def, rawBox) {
  const it = def?.interior;
  if (!it || it.source === 'hull' || it.autoFit === false || !rawBox || rawBox.isEmpty()) return null;
  const e = it.rotation_deg ?? [0, 0, 0];
  const q = new Quaternion().setFromEuler(new Euler(e[0] * D2R, e[1] * D2R, e[2] * D2R, 'XYZ'));
  // 旋转后的包围盒（只用于求地板/舱顶高度）
  const rb = new Box3();
  const v = new Vector3();
  for (let i = 0; i < 8; i++) {
    v.set(i & 1 ? rawBox.max.x : rawBox.min.x, i & 2 ? rawBox.max.y : rawBox.min.y, i & 4 ? rawBox.max.z : rawBox.min.z);
    v.applyQuaternion(q);
    rb.expandByPoint(v);
  }
  const roomH = rb.max.y - rb.min.y;
  const camLocal = new Vector3().fromArray(it.camera?.position ?? [0, 1.6, -2.4]).applyQuaternion(q);
  const eyeRaw = camLocal.y - rb.min.y;
  if (!(roomH > 1e-6) || !(eyeRaw > 1e-6)) return null;
  const eyeTarget = Number.isFinite(it.eyeHeight_m) ? it.eyeHeight_m : INTERIOR_EYE_HEIGHT_M;
  let scale = eyeTarget / eyeRaw;
  const roomHAt = roomH * scale;
  if (roomHAt < INTERIOR_ROOM_H_MIN_M) scale *= INTERIOR_ROOM_H_MIN_M / roomHAt;
  else if (roomHAt > INTERIOR_ROOM_H_MAX_M) scale *= INTERIOR_ROOM_H_MAX_M / roomHAt;
  return { scale, eyeHeight_m: eyeRaw * scale, roomHeight_m: roomH * scale, rawRoomHeight: roomH, rawEyeHeight: eyeRaw };
}

/** 加载完内饰 GLB 后调用：按模型原始包围盒（scene 自身局部坐标，未乘内饰矩阵）登记自动适配 */
export function registerInteriorFit(def, object) {
  if (!def || !object) return null;
  const fit = computeInteriorFit(def, interiorBox(object, object));
  if (fit) interiorFitCache.set(def, fit); else interiorFitCache.delete(def);
  return fit;
}
export function clearInteriorFit(def) { if (def) interiorFitCache.delete(def); }
export function getInteriorFit(def) { return def ? interiorFitCache.get(def) ?? null : null; }

/** 实际生效缩放：已登记自动适配就用它，没加载模型时退回 ship.json 里的手动 scale */
export function interiorScale(def) {
  if (def?.interior?.source === 'hull') return 1;   // 自带内饰不缩放（缩放的是船模本身）
  const fit = getInteriorFit(def);
  if (fit) return fit.scale;
  const s = Number(def?.interior?.scale);
  return Number.isFinite(s) ? s : 1;
}

/** 内饰模型相对舰体的变换矩阵（舰体局部坐标） */
export function interiorMatrix(def) {
  const it = def?.interior;
  const m = new Matrix4();
  if (!it || it.source === 'hull') return m;   // 自带内饰：相机/内饰坐标就是舰体局部坐标，不做摆放变换
  const p = new Vector3().fromArray(it.position ?? [0, 0, 0]);
  const e = it.rotation_deg ?? [0, 0, 0];
  const q = new Quaternion().setFromEuler(new Euler(e[0] * D2R, e[1] * D2R, e[2] * D2R, 'XYZ'));
  const s = interiorScale(def);
  m.compose(p, q, new Vector3(s, s, s));
  return m;
}

/** 内饰相机的位姿（已乘上内饰变换，仍在舰体局部坐标）
 *  yaw / pitch 单位度；yaw=0 且 pitch=0 时朝船头（+Z）平视，
 *  yaw 增大 = 视角向左看，pitch 增大 = 抬头。 */
export function interiorCameraPose(def, camIndex = 0) {
  const it = def?.interior;
  const list = Array.isArray(it?.cameras) && it.cameras.length ? it.cameras : null;
  const cam = (list && list[camIndex]) || (list && list[0]) || it?.camera || {};
  const local = new Vector3().fromArray(cam.position ?? [0, 1.6, -2.4]);
  const yaw = (cam.yaw_deg ?? 0) * D2R;
  const pitch = (cam.pitch_deg ?? 0) * D2R;
  // 相机在 three 里看向自身 -Z，所以额外转 180° 让 yaw=0 时朝 +Z
  const qLocal = new Quaternion().setFromEuler(new Euler(pitch, yaw + Math.PI, 0, 'YXZ'));
  const m = interiorMatrix(def);
  const position = local.clone().applyMatrix4(m);
  const parentQ = new Quaternion();
  const parentS = new Vector3();
  m.decompose(new Vector3(), parentQ, parentS);
  const quaternion = parentQ.multiply(qLocal);
  return { position, quaternion };
}

/** 内饰模型的包围盒：base 给定时返回相对 base 的局部包围盒（默认世界空间） */
export function interiorBox(object, base = null) {
  const box = new Box3();
  if (!object) return box;
  object.updateMatrixWorld(true);
  if (!base) {
    box.setFromObject(object);
    return box;
  }
  base.updateMatrixWorld(true);
  const inv = new Matrix4().copy(base.matrixWorld).invert();
  const m = new Matrix4();
  object.traverse((o) => {
    if (!o.isMesh || !o.geometry) return;
    if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
    m.multiplyMatrices(inv, o.matrixWorld);
    box.union(o.geometry.boundingBox.clone().applyMatrix4(m));
  });
  return box;
}

/**
 * 自动挖空柱体（舰体局部坐标）：
 * 取内饰模型的最大包围矩形（本地 X/Y 截面），从内饰后端起沿 +Z 向前延伸 forward_m。
 * 返回 { center, size }，供 buildPrismGeometry 生成柱体与舰体做布尔相减。
 */
export function carvePrism(box, def) {
  if (!box || box.isEmpty()) return null;
  const pad = def?.interior?.carve?.padding_m ?? 0.6;
  const forward = def?.interior?.carve?.forward_m ?? 3000;
  const minX = box.min.x - pad;
  const maxX = box.max.x + pad;
  const minY = box.min.y - pad;
  const maxY = box.max.y + pad;
  const z0 = box.min.z;
  const z1 = Math.max(box.max.z, z0 + 1) + forward;
  return {
    center: [(minX + maxX) / 2, (minY + maxY) / 2, (z0 + z1) / 2],
    size: [Math.max(0.1, maxX - minX), Math.max(0.1, maxY - minY), Math.max(0.1, z1 - z0)],
  };
}

/** 由 carvePrism 结果生成柱体几何（prism.quaternion 存在时柱体沿该朝向摆放） */
export function buildPrismGeometry(prism) {
  const g = new BoxGeometry(prism.size[0], prism.size[1], prism.size[2]);
  if (prism.quaternion) {
    const m = new Matrix4().compose(
      new Vector3().fromArray(prism.center),
      prism.quaternion,
      new Vector3(1, 1, 1),
    );
    g.applyMatrix4(m);
  } else {
    g.translate(prism.center[0], prism.center[1], prism.center[2]);
  }
  return g;
}

/**
 * 附加模型“推子”挖空柱体（舰体局部坐标）：
 * 取附件包围盒，沿 carve.dir 方向推出一个柱体；截面宽度 = 附件包围盒在垂直于 dir 的平面上的投影宽度
 * （方向一变，宽度自动跟着这个角度重新投出来），长度 = 附件自身在该方向上的范围 + length_m。
 * 返回 { center, size, quaternion }。
 */
export function attachmentCarvePrism(box, attach) {
  const c = attach?.carve;
  if (!box || box.isEmpty() || !c || c.enabled !== true) return null;
  const dir = new Vector3().fromArray(c.dir ?? [0, 0, 1]);
  if (!(dir.lengthSq() > 1e-12)) dir.set(0, 0, 1);
  dir.normalize();
  // 以 dir 为本地 +Z 建正交基（选一个不与 dir 平行的参考轴）
  const ref = Math.abs(dir.y) > 0.95 ? new Vector3(1, 0, 0) : new Vector3(0, 1, 0);
  const xAxis = new Vector3().crossVectors(ref, dir).normalize();
  const yAxis = new Vector3().crossVectors(dir, xAxis).normalize();
  const quaternion = new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(xAxis, yAxis, dir));
  // 把包围盒 8 个角投影到 (xAxis, yAxis, dir) 三个轴上
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
  const v = new Vector3();
  for (let i = 0; i < 8; i++) {
    v.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z);
    const px = v.dot(xAxis), py = v.dot(yAxis), pz = v.dot(dir);
    if (px < minX) minX = px; if (px > maxX) maxX = px;
    if (py < minY) minY = py; if (py > maxY) maxY = py;
    if (pz < minZ) minZ = pz; if (pz > maxZ) maxZ = pz;
  }
  const pad = Math.max(0, Number(c.padding_m) || 0);
  const forward = Math.max(1, Number(c.length_m) || 3000);
  const w = Math.max(0.1, (maxX - minX) + pad * 2);
  const h = Math.max(0.1, (maxY - minY) + pad * 2);
  const z1 = Math.max(maxZ, minZ + 0.1) + forward;
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2, cz = (minZ + z1) / 2;
  const center = new Vector3()
    .addScaledVector(xAxis, cx)
    .addScaledVector(yAxis, cy)
    .addScaledVector(dir, cz);
  return { center: [center.x, center.y, center.z], size: [w, h, Math.max(0.1, z1 - minZ)], quaternion };
}

/** 收集整艘船上所有启用“推子挖空”的附件对应的柱体（舰体局部坐标，root 为舰体局部根） */
export function attachmentCarvePrisms(root, attachRoot, def) {
  const out = [];
  const list = def?.attachments ?? [];
  if (!root || !attachRoot || !list.length) return out;
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (!a || a.carve?.enabled !== true) continue;
    const holder = attachRoot.children.find((c) => c.userData?.attachIndex === i || c.name === `attachment_${i}` || c.name === `attach_${i}`);
    if (!holder) continue;
    const box = interiorBox(holder, root);
    if (box.isEmpty()) continue;
    const prism = attachmentCarvePrism(box, a);
    if (prism) out.push(prism);
  }
  return out;
}

/** 把舰体所有网格合并成一份「可参与布尔」的几何（保留逐网格材质分组）
 *  inv × mesh.matrixWorld = 网格相对 root 的变换，输出几何因此落在 root 的局部坐标系里 */
function mergeHull(meshes, inv, tmp) {
  const geos = [];
  const groupMat = [];
  for (const mesh of meshes) {
    const src = mesh.geometry;
    if (!src?.getAttribute('position')) continue;
    let g = src.index ? src.toNonIndexed() : src.clone();
    if (inv) g.applyMatrix4(tmp.multiplyMatrices(inv, mesh.matrixWorld));
    else g.applyMatrix4(mesh.matrixWorld);
    for (const name of Object.keys(g.attributes)) {
      if (!['position', 'normal', 'uv'].includes(name)) g.deleteAttribute(name);
    }
    if (!g.getAttribute('normal')) g.computeVertexNormals();
    if (!g.getAttribute('uv')) {
      const n = g.getAttribute('position').count;
      g.setAttribute('uv', new BufferAttribute(new Float32Array(n * 2), 2));
    }
    geos.push(g);
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    groupMat.push(mats[0] ?? null);
  }
  if (!geos.length) return null;
  const merged = mergeGeometries(geos, true);
  for (const g of geos) g.dispose();
  if (!merged) return null;
  // mergeGeometries 的 group 顺序与输入顺序一致：把材质按组展开
  const materialsOut = merged.groups.length ? groupMat.slice(0, merged.groups.length) : [groupMat[0] ?? null];
  return { geometry: merged, materials: materialsOut };
}

/**
 * 用柱体挖掉舰体：把传进来的 root（已按 length_m 缩放/朝向对齐）里的所有网格
 * 合并后一次性布尔相减，返回新几何 + 材质数组。
 * root 必须是「舰体局部坐标系」的根（与 def.interior 同一坐标系）。
 */
export function carveHull(root, prism) {
  if (!root || !prism) return null;
  const prisms = (Array.isArray(prism) ? prism : [prism]).filter(Boolean);
  if (!prisms.length) return null;
  root.updateMatrixWorld(true);
  const inv = new Matrix4().copy(root.matrixWorld).invert();
  const tmp = new Matrix4();
  // 内饰模型、挖空结果、调试代理都不是舰体本体：这些子树整体不参与布尔
  const isExcluded = (o) => {
    for (let p = o; p && p !== root; p = p.parent) {
      if (p.name === 'colliderDebug' || p.name === 'noseAxisDebug') return true;
      if (p.name === 'bridgeInterior' || p.name === 'hullCarved') return true;
      if (p.name === 'shipAttachments') return true;   // 附加模型（机库等）不是舰体本体
    }
    return false;
  };
  const meshes = [];
  root.traverse((o) => {
    if (!o.isMesh || o.visible === false) return;
    if (o.userData?.sel) return;        // 编辑器辅助体（护盾椭球/环/标记点）不是舰体
    if (isExcluded(o)) return;
    meshes.push(o);
  });
  const merged = mergeHull(meshes, inv, tmp);
  if (!merged) return null;
  const evaluator = new Evaluator();
  evaluator.attributes = ['position', 'normal', 'uv'];
  // 切面统一用舰体自身的主材质（取三角形最多的那个网格的材质；切面 UV=0，呈该材质贴图的单色），
  // 不能用默认材质：CSG 会把材质并入分组，用独立材质会多出一份无贴图材质，还可能打乱顺序。
  let cutMat = merged.materials.find(Boolean) ?? null;
  {
    const totalByMat = new Map();
    for (const gr of merged.geometry.groups ?? []) {
      totalByMat.set(gr.materialIndex, (totalByMat.get(gr.materialIndex) ?? 0) + gr.count);
    }
    let bestIdx = -1, bestCount = -1;
    for (const [mi, cnt] of totalByMat) {
      if (cnt > bestCount && merged.materials[mi]) { bestCount = cnt; bestIdx = mi; }
    }
    if (bestIdx >= 0) cutMat = merged.materials[bestIdx];
  }
  let cur = new Brush(merged.geometry, merged.materials);
  cur.updateMatrixWorld(true);
  let first = true;
  for (const p of prisms) {
    const prismGeo = buildPrismGeometry(p);
    const brushB = cutMat ? new Brush(prismGeo, cutMat) : new Brush(prismGeo);
    brushB.updateMatrixWorld(true);
    const prev = cur;
    cur = evaluator.evaluate(cur, brushB, SUBTRACTION);
    cur.updateMatrixWorld(true);
    if (!first || prev !== cur) prev.geometry?.dispose?.();
    first = false;
    prismGeo.dispose();
  }
  const geometry = cur.geometry;
  // 关键：CSG 结果自带「实际使用的材质表」（cur.material），会重新编号并剔除完全没用上的材质
  // （例如退化三角的网格、被整块挖掉的网格），必须按它返回，不能继续用合并前的 merged.materials，
  // 否则材质索引整体错位 → 整船贴图张冠李戴。
  let matsOut;
  if (Array.isArray(cur.material)) matsOut = cur.material.slice();
  else if (cur.material) matsOut = [cur.material];
  else matsOut = merged.materials.slice();
  if (!matsOut.length) matsOut = merged.materials.slice();
  // 兜底：空材质槽用 cutMat 顶替，越界 materialIndex 夹回最后一个
  if (cutMat) matsOut = matsOut.map((m) => m ?? cutMat);
  if (Array.isArray(geometry.groups) && matsOut.length) {
    for (const gr of geometry.groups) {
      if (gr.materialIndex == null || gr.materialIndex >= matsOut.length) gr.materialIndex = matsOut.length - 1;
    }
  }
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return { geometry, materials: matsOut };
}
