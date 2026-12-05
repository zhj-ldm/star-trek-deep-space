// 飞船编辑器：3D 标点 / 相位环椭圆 / 护盾椭球 / 单舰参数 / 导出到 ships/
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { loadShip } from '../ship/shipModel.js';
import { buildHullSurface, ringHullPoint } from '../ship/hullSurface.js';
import { normalizeShipDef, resolveShipModelUrl, mergeShipInstance, ringRadii } from '../../shared/ship/shipConfig.js';

const $ = (id) => document.getElementById(id);
const D2R = Math.PI / 180;
const R2D = 180 / Math.PI;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const API = window.shipAPI;

/* ---------------------------------------------------------------- 渲染器 */
const canvas = $('ed-view');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 0.85;

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x03050a);

const camera = new THREE.PerspectiveCamera(45, innerWidth / innerHeight, 0.5, 200000);
camera.position.set(900, 450, 1100);

const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(0, 20, 40);
controls.enableDamping = true;
controls.dampingFactor = 0.06;
controls.minDistance = 60;
controls.maxDistance = 9000;
controls.maxPolarAngle = Math.PI * 0.98;
controls.update();

scene.add(new THREE.AmbientLight(0x33465e, 0.8));
const key = new THREE.DirectionalLight(0xa9c2e2, 1.7);
key.position.set(-600, 900, 500);
scene.add(key);
const rim = new THREE.DirectionalLight(0x3a5a8a, 0.75);
rim.position.set(500, 220, -700);
scene.add(rim);

const grid = new THREE.GridHelper(4000, 40, 0x1c2836, 0x0f151d);
grid.position.y = -260;
grid.material.transparent = true;
grid.material.opacity = 0.4;
scene.add(grid);

const composer = new EffectComposer(renderer);
composer.addPass(new RenderPass(scene, camera));
const bloom = new UnrealBloomPass(new THREE.Vector2(innerWidth, innerHeight), 0.22, 0.25, 1.0);
composer.addPass(bloom);
composer.addPass(new OutputPass());

const tc = new TransformControls(camera, renderer.domElement);
tc.setSize(0.85);
scene.add(tc.getHelper());
tc.addEventListener('dragging-changed', (e) => {
  controls.enabled = !e.value;
  if (!e.value) updateProperties();
});
tc.addEventListener('objectChange', () => applyGizmo());

/* ---------------------------------------------------------------- 状态 */
const state = {
  classes: [],
  classId: null,
  def: null,
  rawInstances: [],
  instanceIdx: -1,
  modelGroup: null,
  pickMeshes: [],
  bbox: new THREE.Box3(),
  markerGroup: null,
  markerProxies: [],
  ringProxy: null,
  ringPreviewGroup: null,
  ringPreviewUpper: null,
  ringPreviewLower: null,
  hullField: undefined,       // 舰体表面高度场（每套模型只建一次）
  shieldProxy: null,
  bowGroup: null,
  selectables: [],
  selected: null,           // { kind, index, proxy }
  page: 'ship',             // 左侧目录当前页
  mode: 'view',             // 由当前页决定：view / warp / ring / torpedo / shield
  gizmo: 'translate',
  newClassModelPath: null,
  modelSourcePath: null,
  audioSources: {},
};

/* ---------------------------------------------------------------- 工具 */
function setStatus(html, ok = true) {
  const el = $('ed-status');
  el.innerHTML = ok ? html : `<b style="color:#ff9b8a">${html}</b>`;
}

function round(v, n = 2) {
  return Number.isFinite(v) ? +Number(v).toFixed(n) : 0;
}

function disposeObject(obj) {
  if (!obj) return;
  obj.traverse?.((o) => {
    if (o.geometry) o.geometry.dispose();
    const mats = o.material ? (Array.isArray(o.material) ? o.material : [o.material]) : [];
    for (const m of mats) {
      for (const k of Object.keys(m)) {
        if (m[k] && m[k].isTexture) m[k].dispose();
      }
      m.dispose?.();
    }
  });
}

function clearSceneObjects() {
  tc.detach();
  state.selected = null;
  if (state.markerGroup) { scene.remove(state.markerGroup); disposeObject(state.markerGroup); state.markerGroup = null; }
  if (state.ringProxy) { state.ringProxy.parent?.remove(state.ringProxy); disposeObject(state.ringProxy); state.ringProxy = null; }
  state.ringPreviewGroup = null;
  state.ringPreviewUpper = null;
  state.ringPreviewLower = null;
  state.hullField = undefined;
  if (state.shieldProxy) { state.shieldProxy.parent?.remove(state.shieldProxy); disposeObject(state.shieldProxy); state.shieldProxy = null; }
  if (state.bowGroup) { scene.remove(state.bowGroup); disposeObject(state.bowGroup); state.bowGroup = null; }
  state.markerProxies = [];
  state.selectables = [];
  if (state.modelGroup) {
    scene.remove(state.modelGroup);
    disposeObject(state.modelGroup);
    state.modelGroup = null;
  }
  state.pickMeshes = [];
}

function markDirty() {
  $('btn-save').textContent = '保存类文件夹 *';
}

function cleanMark() {
  $('btn-save').textContent = '保存类文件夹';
}

/* ---------------------------------------------------------------- 读取飞船类 */
async function fetchClassList() {
  if (API?.listClasses) {
    const r = await API.listClasses();
    if (r?.ok) return r.classes;
  }
  // 浏览器兜底：从 manifest 扫描
  try {
    const idx = await fetch('app://bundle/ships/index.json').then((r) => r.json());
    const ids = [...new Set((idx.ships || []).map((s) => (typeof s === 'string' ? s : s.classId)))];
    const out = [];
    for (const id of ids) {
      try {
        const j = await fetch(`app://bundle/ships/${encodeURIComponent(id)}/ship.json`).then((r) => r.json());
        out.push({ classId: id, name: j.name ?? id, class: j.class ?? '', model: j.model ?? '' });
      } catch { /* ignore */ }
    }
    return out;
  } catch { return []; }
}

async function readClass(classId) {
  if (API?.readClass) {
    const r = await API.readClass(classId);
    if (!r?.ok) throw new Error(r?.error || '读取失败');
    return r;
  }
  const classDef = await fetch(`app://bundle/ships/${encodeURIComponent(classId)}/ship.json`).then((r) => r.json());
  let instances = [];
  try {
    const idx = await fetch('app://bundle/ships/index.json').then((r) => r.json());
    instances = (idx.ships || []).filter((s) => (s.classId ?? s.id) === classId);
  } catch { /* ignore */ }
  return { classDef, instances };
}

async function refreshClassList(openFirst = false) {
  setStatus('读取飞船类…');
  try {
    state.classes = await fetchClassList();
    const sel = $('class-select');
    sel.innerHTML = '';
    for (const c of state.classes) {
      const opt = document.createElement('option');
      opt.value = c.classId;
      opt.textContent = `${c.name}  (ships/${c.classId})`;
      sel.appendChild(opt);
    }
    if (!state.classes.length) {
      setStatus('ships/ 里还没有飞船类，点击“新建类”', false);
      return;
    }
    if (openFirst || !state.classId) await openClass(state.classes[0].classId);
    else sel.value = state.classId;
    setStatus(`已读取 ${state.classes.length} 个飞船类`);
  } catch (e) {
    setStatus('读取飞船类失败：' + (e?.message || e), false);
  }
}

async function openClass(classId) {
  try {
    setStatus(`加载 ${classId} …`);
    const r = await readClass(classId);
    state.classId = classId;
    state.def = normalizeShipDef({ ...r.classDef, id: classId, classId });
    state.rawInstances = r.instances || [];
    state.instanceIdx = 0;
    state.selected = null;
    state.audioSources = {};
    state.newClassModelPath = null;
    state.modelSourcePath = null;
    clearSceneObjects();
    await loadModel();
    buildMarkers();
    buildRing();
    buildShield();
    buildBow();
    syncClassFields();
    renderAudioFields();
    renderInstanceSelect();
    renderInstanceFields();
    setGizmo('translate');
    setPage(state.page);
    cleanMark();
    $('class-select').value = classId;
    setStatus(`<b>${state.def.name}</b> · ${classId} · 标记点单位米`);
  } catch (e) {
    setStatus('加载飞船类失败：' + (e?.message || e), false);
  }
}

/* ---------------------------------------------------------------- 模型 */
async function loadModel() {
  const url = resolveShipModelUrl(state.def);
  const { group, colliderGroup } = await loadShip(
    url,
    (p) => setStatus(`LOADING MODEL… ${(p * 100).toFixed(0)}%`),
    state.def,
    { debug: false },
  );
  // 编辑器不显示碰撞代理
  if (colliderGroup) colliderGroup.parent?.remove(colliderGroup);
  // 舰体舷窗是自发光，编辑时压暗，避免一片点往外冒光挡住标点
  group.traverse((o) => {
    if (!o.isMesh) return;
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of mats) {
      if (m && m.emissive) {
        m.emissiveIntensity = Math.min(m.emissiveIntensity ?? 1, 0.06);
      }
    }
  });
  state.modelGroup = group;
  scene.add(group);
  state.pickMeshes = [];
  group.traverse((o) => { if (o.isMesh) state.pickMeshes.push(o); });
  state.bbox.setFromObject(group);
  resetCamera();
}

function resetCamera() {
  const size = state.bbox.getSize(new THREE.Vector3());
  const len = Math.max(10, size.z || state.def?.length_m || 641);
  camera.position.set(len * 1.15, len * 0.65, len * 1.35);
  controls.target.set(0, 0, 0);
  controls.minDistance = len * 0.08;
  controls.maxDistance = len * 8;
  controls.update();
}

function reloadModelOnly() {
  const markerState = {
    selected: state.selected,
  };
  clearSceneObjects();
  state.selected = markerState.selected;
  return loadModel().then(() => {
    buildMarkers();
    buildRing();
    buildShield();
    buildBow();
    state.selected = null;
    tc.detach();
    updateProperties();
  });
}

/* ---------------------------------------------------------------- 标记 */
function markerMesh(sel, geometry, material, position) {
  const m = new THREE.Mesh(geometry, material);
  m.position.copy(position);
  m.userData.sel = sel;
  return m;
}

function buildMarkers() {
  if (state.markerGroup) { scene.remove(state.markerGroup); disposeObject(state.markerGroup); }
  const g = new THREE.Group();
  state.markerGroup = g;
  state.markerProxies = [];
  scene.add(g);

  const nSel = state.def.warp.nacelles;
  nSel.forEach((n, i) => {
    const proxy = new THREE.Group();
    proxy.position.fromArray(n.position);
    const col = new THREE.Color(n.color);
    const glow = markerMesh({ kind: 'warp', index: i },
      new THREE.SphereGeometry(n.radius_m, 18, 14),
      new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.45, blending: THREE.AdditiveBlending, depthWrite: false, depthTest: false }),
      new THREE.Vector3());
    const core = markerMesh({ kind: 'warp', index: i },
      new THREE.SphereGeometry(Math.max(1.5, n.radius_m * 0.38), 12, 10),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(1.8, 2.2, 3.0), depthTest: false }),
      new THREE.Vector3());
    proxy.add(glow, core);
    g.add(proxy);
    state.markerProxies.push({ kind: 'warp', index: i, proxy });
  });

  state.def.torpedo.launchers.forEach((l, i) => {
    const proxy = new THREE.Group();
    proxy.position.fromArray(l.position);
    const dir = new THREE.Vector3(...l.direction).normalize();
    const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
    const base = markerMesh({ kind: 'torpedo', index: i },
      new THREE.SphereGeometry(12, 12, 10),
      new THREE.MeshBasicMaterial({ color: 0xffb86b, depthTest: false }), new THREE.Vector3());
    const cone = markerMesh({ kind: 'torpedo', index: i },
      new THREE.ConeGeometry(14, 44, 12),
      new THREE.MeshBasicMaterial({ color: 0xffd08a, transparent: true, opacity: 0.95, depthTest: false }),
      new THREE.Vector3(0, 22, 0));
    cone.quaternion.copy(q);
    const arrow = new THREE.Group();
    arrow.quaternion.copy(q);
    arrow.add(cone);
    proxy.add(base, arrow);
    g.add(proxy);
    state.markerProxies.push({ kind: 'torpedo', index: i, proxy });
  });
  refreshSelectables();
  applyPageVisibility();
}

function buildBow() {
  if (state.bowGroup) { scene.remove(state.bowGroup); disposeObject(state.bowGroup); }
  const g = new THREE.Group();
  state.bowGroup = g;
  const len = Math.max(100, state.def.length_m * 0.45);
  const arrow = new THREE.ArrowHelper(new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, 0, 0), len, 0x5fe08a, len * 0.08, len * 0.05);
  g.add(arrow);
  const axes = new THREE.AxesHelper(Math.max(80, state.def.length_m * 0.22));
  g.add(axes);
  const stern = new THREE.Mesh(
    new THREE.SphereGeometry(Math.max(4, state.def.length_m * 0.012), 10, 8),
    new THREE.MeshBasicMaterial({ color: 0xff6b5a }),
  );
  stern.position.set(0, 0, -state.def.length_m * 0.5);
  g.add(stern);
  scene.add(g);
  applyPageVisibility();
}

/* ---------------------------------------------------------------- 相位环（单个连续环面物体） */
// 环躺在本地 XY 平面，法线是本地 +Z；角度从本地 +X 正方向起算、逆时针为正。
// 几何体用单位环，代理物体按 [rx, ry] 非等比缩放，所以环可以拖成椭圆。
function ringGeometry(r) {
  const [rx, ry] = ringRadii(r.radius_m);
  const tube = clamp(r.tube_m / Math.max(rx, ry), 0.0005, 0.5);
  return new THREE.TorusGeometry(1, tube, 12, 160);
}

// 编辑用的加宽光晕，只是视觉提示，不代表真实管径
function ringHaloGeometry(r) {
  const [rx, ry] = ringRadii(r.radius_m);
  const tube = clamp(r.tube_m / Math.max(rx, ry), 0.0005, 0.5);
  return new THREE.TorusGeometry(1, Math.min(0.5, Math.max(tube * 4, 0.012)), 8, 120);
}

function syncRingScale(proxy, r) {
  const [rx, ry] = ringRadii(r.radius_m);
  proxy.scale.set(rx, ry, 1);
}

function rebuildRingGeometry() {
  const proxy = state.ringProxy;
  if (!proxy) return;
  for (const key of ['ringMesh', 'ringHalo']) {
    const mesh = proxy.userData[key];
    if (!mesh) continue;
    mesh.geometry.dispose();
    mesh.geometry = key === 'ringHalo' ? ringHaloGeometry(state.def.phaser.ring) : ringGeometry(state.def.phaser.ring);
  }
}

function buildRing() {
  if (state.ringProxy) { state.ringProxy.parent?.remove(state.ringProxy); disposeObject(state.ringProxy); state.ringProxy = null; }
  const r = state.def.phaser.ring;
  const proxy = new THREE.Object3D();
  proxy.position.fromArray(r.center);
  proxy.rotation.set(r.rotation_deg[0] * D2R, r.rotation_deg[1] * D2R, r.rotation_deg[2] * D2R);
  syncRingScale(proxy, r);
  const mesh = new THREE.Mesh(
    ringGeometry(r),
    new THREE.MeshBasicMaterial({
      color: new THREE.Color(r.color), transparent: true, opacity: 0.92,
      blending: THREE.AdditiveBlending, depthWrite: false, depthTest: false, side: THREE.DoubleSide,
    }),
  );
  mesh.renderOrder = 6;
  mesh.userData.sel = { kind: 'ring', index: 0 };
  const halo = new THREE.Mesh(
    ringHaloGeometry(r),
    new THREE.MeshBasicMaterial({
      color: new THREE.Color(r.color), transparent: true, opacity: 0.14,
      blending: THREE.AdditiveBlending, depthWrite: false, depthTest: false, side: THREE.DoubleSide,
    }),
  );
  halo.renderOrder = 5;
  halo.raycast = () => {};   // 光晕不参与拾取
  proxy.userData.ringMesh = mesh;
  proxy.userData.ringHalo = halo;
  proxy.add(halo, mesh);

  // 法线（本地 +Z）与角度零点（本地 +X）指示器
  const indMat = new THREE.MeshBasicMaterial({ color: 0x7fc4ff, depthTest: false });
  const normalCone = new THREE.Mesh(new THREE.ConeGeometry(0.035, 0.22, 12), indMat);
  normalCone.position.set(0, 0, 0.21);
  normalCone.rotation.x = Math.PI / 2;
  normalCone.userData.sel = { kind: 'ring', index: 0 };
  const zeroDot = new THREE.Mesh(new THREE.SphereGeometry(0.045, 12, 10), new THREE.MeshBasicMaterial({ color: 0xffd66b, depthTest: false }));
  zeroDot.position.set(1, 0, 0);
  zeroDot.userData.sel = { kind: 'ring', index: 0 };
  proxy.add(normalCone, zeroDot);

  state.modelGroup.add(proxy);
  state.ringProxy = proxy;
  refreshSelectables();
  applyPageVisibility();
  rebuildRingProjection();
}

function syncRingProxy() {
  const r = state.def.phaser.ring;
  const proxy = state.ringProxy;
  if (!proxy) return;
  proxy.position.fromArray(r.center);
  proxy.rotation.set(r.rotation_deg[0] * D2R, r.rotation_deg[1] * D2R, r.rotation_deg[2] * D2R);
  syncRingScale(proxy, r);
  rebuildRingGeometry();
  rebuildRingProjection();
}

/* ---------------------------------------------------------------- 上/下发射环预览 */
function ensureHullField() {
  if (state.hullField !== undefined) return state.hullField;
  if (!state.modelGroup || !state.pickMeshes.length) return null;
  const b = state.bbox;
  state.hullField = buildHullSurface(state.pickMeshes, {
    frame: state.modelGroup,
    bounds: { minX: b.min.x - 2, maxX: b.max.x + 2, minZ: b.min.z - 2, maxZ: b.max.z + 2 },
    cell_m: 1,
  });
  return state.hullField;
}

function ensureRingPreview() {
  if (state.ringPreviewGroup) return state.ringPreviewGroup;
  const g = new THREE.Group();
  g.name = 'ringProjection';
  const mk = () => {
    const line = new THREE.LineLoop(
      new THREE.BufferGeometry(),
      new THREE.LineBasicMaterial({ color: 0xffd66b, transparent: true, opacity: 0.95, depthWrite: false }),
    );
    line.frustumCulled = false;
    g.add(line);
    return line;
  };
  state.ringPreviewUpper = mk();
  state.ringPreviewLower = mk();
  state.ringPreviewLower.material.color.set(0x7fc4ff);
  state.modelGroup.add(g);
  state.ringPreviewGroup = g;
  return g;
}

/** 把编辑器里的环竖直投到舰体上表面 / 下表面，画出两条实际发射环 */
function rebuildRingProjection() {
  const proxy = state.ringProxy;
  if (!proxy || !state.modelGroup) return;
  if (state.page !== 'ring') {
    if (state.ringPreviewGroup) state.ringPreviewGroup.visible = false;
    return;
  }
  const field = ensureHullField();
  const g = ensureRingPreview();
  g.visible = true;
  const show = !!field;
  state.ringPreviewUpper.visible = show;
  state.ringPreviewLower.visible = show;
  if (!show) return;

  proxy.updateMatrix();
  const N = 192;
  const up = new Float32Array(N * 3);
  const low = new Float32Array(N * 3);
  const v = new THREE.Vector3();
  for (let i = 0; i < N; i++) {
    const ang = (i / N) * Math.PI * 2;
    ringHullPoint(proxy.matrix, field, 'upper', ang, v);
    up[i * 3] = v.x; up[i * 3 + 1] = v.y + 0.5; up[i * 3 + 2] = v.z;
    ringHullPoint(proxy.matrix, field, 'lower', ang, v);
    low[i * 3] = v.x; low[i * 3 + 1] = v.y - 0.5; low[i * 3 + 2] = v.z;
  }
  state.ringPreviewUpper.geometry.setAttribute('position', new THREE.BufferAttribute(up, 3));
  state.ringPreviewLower.geometry.setAttribute('position', new THREE.BufferAttribute(low, 3));
}

/* ---------------------------------------------------------------- 护盾 */
function buildShield() {
  if (state.shieldProxy) { state.shieldProxy.parent?.remove(state.shieldProxy); disposeObject(state.shieldProxy); }
  const s = state.def.shield;
  const proxy = new THREE.Object3D();
  proxy.position.fromArray(s.center);
  proxy.scale.fromArray(s.radius);
  const geo = new THREE.SphereGeometry(1, 48, 32);
  const solid = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({
    color: new THREE.Color(s.color), transparent: true, opacity: 0.09,
    blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide,
  }));
  solid.userData.sel = { kind: 'shield', index: 0 };
  const wire = new THREE.Mesh(new THREE.SphereGeometry(1, 24, 16), new THREE.MeshBasicMaterial({
    color: new THREE.Color(s.color), wireframe: true, transparent: true, opacity: 0.2, depthWrite: false,
  }));
  wire.userData.sel = { kind: 'shield', index: 0 };
  proxy.add(solid, wire);
  state.shieldProxy = proxy;
  state.modelGroup.add(proxy);
  refreshSelectables();
  applyPageVisibility();
}

/* ---------------------------------------------------------------- 可选对象 */
function refreshSelectables() {
  const list = [];
  const addFrom = (root) => {
    root?.traverse?.((o) => {
      if (o.isMesh && o.userData.sel) list.push(o);
    });
  };
  addFrom(state.markerGroup);
  addFrom(state.ringProxy);
  addFrom(state.shieldProxy);
  state.selectables = list;
}

const raycaster = new THREE.Raycaster();
const ndc = new THREE.Vector2();

function updateNdc(e) {
  const r = renderer.domElement.getBoundingClientRect();
  ndc.x = ((e.clientX - r.left) / r.width) * 2 - 1;
  ndc.y = -((e.clientY - r.top) / r.height) * 2 + 1;
}

function pickModel(e) {
  if (!state.pickMeshes.length) return null;
  updateNdc(e);
  raycaster.setFromCamera(ndc, camera);
  const hits = raycaster.intersectObjects(state.pickMeshes, false);
  return hits[0] ?? null;
}

function pickSelectable(e, preferShield = false) {
  if (!state.selectables.length) return null;
  updateNdc(e);
  raycaster.setFromCamera(ndc, camera);
  const hits = raycaster.intersectObjects(state.selectables, false);
  if (!hits.length) return null;
  if (!preferShield) {
    const nonShield = hits.find((h) => h.object.userData.sel.kind !== 'shield');
    if (nonShield) return nonShield.object.userData.sel;
  }
  return hits[0].object.userData.sel;
}

/* ---------------------------------------------------------------- 选择 / 变换 */
function proxyForSel(sel) {
  if (!sel) return null;
  if (sel.kind === 'ring') return state.ringProxy;
  if (sel.kind === 'shield') return state.shieldProxy;
  return state.markerProxies.find((m) => m.kind === sel.kind && m.index === sel.index)?.proxy ?? null;
}

function selectSel(sel) {
  state.selected = sel ? { ...sel } : null;
  const proxy = proxyForSel(sel);
  if (!proxy) { tc.detach(); updateProperties(); return; }
  tc.attach(proxy);
  configureTC();
  updateProperties();
}

function configureTC() {
  if (!state.selected) return;
  const kind = state.selected.kind;
  let mode = state.gizmo;
  if (kind === 'warp' || kind === 'torpedo') mode = 'translate';
  if (kind === 'shield' && mode === 'rotate') mode = 'translate';
  tc.setMode(mode);
  tc.setRotationSnap(null);
  tc.setSpace(kind === 'ring' && mode === 'rotate' ? 'local' : 'world');
  tc.showX = true;
  tc.showY = true;
  tc.showZ = true;
  // 环是平面物体：法线方向（本地 Z）缩放没有意义，只留环面内的 X/Y 两个方向
  if (kind === 'ring' && mode === 'scale') tc.showZ = false;
}

function applyGizmo() {
  const sel = state.selected;
  if (!sel) return;
  if (sel.kind === 'ring') {
    const proxy = state.ringProxy;
    if (!proxy) return;
    const r = state.def.phaser.ring;
    r.center = [round(proxy.position.x, 2), round(proxy.position.y, 2), round(proxy.position.z, 2)];
    r.rotation_deg = [
      round(proxy.rotation.x * R2D, 2),
      round(proxy.rotation.y * R2D, 2),
      round(proxy.rotation.z * R2D, 2),
    ];
    const rx = clamp(Math.abs(proxy.scale.x), 1, 20000);
    const ry = clamp(Math.abs(proxy.scale.y), 1, 20000);
    r.radius_m = [round(rx, 2), round(ry, 2)];
    syncRingScale(proxy, r);
    rebuildRingGeometry();
    rebuildRingProjection();
  } else if (sel.kind === 'shield') {
    const s = state.def.shield;
    s.center = [round(state.shieldProxy.position.x, 2), round(state.shieldProxy.position.y, 2), round(state.shieldProxy.position.z, 2)];
    s.radius = [
      clamp(Math.abs(state.shieldProxy.scale.x), 1, 20000),
      clamp(Math.abs(state.shieldProxy.scale.y), 1, 20000),
      clamp(Math.abs(state.shieldProxy.scale.z), 1, 20000),
    ];
  } else {
    const mp = state.markerProxies.find((m) => m.kind === sel.kind && m.index === sel.index);
    if (!mp) return;
    const pos = [round(mp.proxy.position.x, 2), round(mp.proxy.position.y, 2), round(mp.proxy.position.z, 2)];
    if (sel.kind === 'warp') state.def.warp.nacelles[sel.index].position = pos;
    else state.def.torpedo.launchers[sel.index].position = pos;
  }
  markDirty();
}

/* ---------------------------------------------------------------- 目录页 */
/** 每一页只管一件事；mode 决定 3D 视口里能做什么，kind 是这一页能选中的对象类型 */
const PAGES = {
  ship: { title: '飞船类与舰体', sub: '选一个类，改模型长度与船头朝向。', mode: 'view' },
  instance: { title: '同级舰实例', sub: '同一类下的每一艘：名字、角色、轨道、单舰武器覆盖。', mode: 'view' },
  warp: { title: '曲速灯', sub: '曲速开始那一下闪的发光点，位置手动标。', mode: 'warp', kind: 'warp' },
  ring: { title: '相位环', sub: '相位炮的发射阵列：摆好水平范围，程序把它竖直投射到舰体上/下表面。', mode: 'ring', kind: 'ring' },
  torpedo: { title: '鱼雷点', sub: '光子鱼雷的发射点。', mode: 'torpedo', kind: 'torpedo' },
  shield: { title: '护盾', sub: '护盾椭球的大小与位置。', mode: 'shield', kind: 'shield' },
  phaser: { title: '相位炮', sub: '相位炮的类级参数。', mode: 'view' },
  torpedoParams: { title: '鱼雷', sub: '鱼雷的类级参数。', mode: 'view' },
  audio: { title: '音频', sub: '这一类飞船用的音效。', mode: 'view' },
};

/** 3D 视口只显示当前这一页要编辑的辅助物体，其余的收起来，避免全叠在舰体上 */
function applyPageVisibility() {
  const page = state.page;
  const show = { warp: page === 'warp', torpedo: page === 'torpedo', ring: page === 'ring', shield: page === 'shield' };
  for (const mp of state.markerProxies ?? []) mp.proxy.visible = !!show[mp.kind];
  if (state.ringProxy) state.ringProxy.visible = show.ring;
  if (state.ringPreviewGroup) state.ringPreviewGroup.visible = show.ring;
  if (state.shieldProxy) state.shieldProxy.visible = show.shield;
  if (state.bowGroup) state.bowGroup.visible = page === 'ship';
}

function setPage(page) {
  if (!PAGES[page]) page = 'ship';
  state.page = page;
  const meta = PAGES[page];
  for (const b of $('ed-nav').querySelectorAll('button[data-page]')) {
    b.classList.toggle('on', b.dataset.page === page);
  }
  for (const s of document.querySelectorAll('#ed-right .page')) {
    s.classList.toggle('on', s.dataset.page === page);
  }
  $('page-title').textContent = meta.title;
  $('page-sub').textContent = meta.sub;
  state.mode = meta.mode;
  if (ghost) ghost.visible = false;
  renderer.domElement.style.cursor = 'default';
  applyPageVisibility();
  rebuildRingProjection();
  // 选中对象只保留本页那一类；环和护盾只有一份，进入页面直接选中
  if (meta.kind === 'ring' || meta.kind === 'shield') selectSel({ kind: meta.kind, index: 0 });
  else selectSel(state.selected?.kind === meta.kind ? state.selected : null);
  renderMarkerLists();
}

function renderMarkerLists() {
  const warp = state.def?.warp.nacelles ?? [];
  const torp = state.def?.torpedo.launchers ?? [];
  $('warp-count').textContent = String(warp.length);
  $('torp-count').textContent = String(torp.length);
  const fill = (boxId, kind, n) => {
    const box = $(boxId);
    if (!box) return;
    box.innerHTML = '';
    if (!n) {
      box.innerHTML = '<span class="hint tight">还没有</span>';
      return;
    }
    for (let i = 0; i < n; i++) {
      const b = document.createElement('button');
      b.textContent = `#${i + 1}`;
      b.classList.toggle('on', state.selected?.kind === kind && state.selected.index === i);
      b.addEventListener('click', () => selectSel({ kind, index: i }));
      box.appendChild(b);
    }
  };
  fill('warp-list', 'warp', warp.length);
  fill('torp-list', 'torpedo', torp.length);
}

/* ---------------------------------------------------------------- 属性面板 */
function addRow(parent, label, value, onChange, step = 1) {
  const row = document.createElement('div');
  row.className = 'prop-row';
  const l = document.createElement('label');
  l.textContent = label;
  const inp = document.createElement('input');
  inp.type = 'number';
  inp.step = String(step);
  inp.value = String(round(value));
  inp.addEventListener('change', () => {
    const v = Number(inp.value);
    if (Number.isFinite(v)) { onChange(v); markDirty(); }
  });
  row.append(l, inp);
  parent.appendChild(row);
  return inp;
}

function addVecRow(parent, label, arr, onChange, step = 1) {
  const row = document.createElement('div');
  row.className = 'prop-row';
  const l = document.createElement('label');
  l.textContent = label;
  const box = document.createElement('div');
  box.className = 'triple';
  ['X', 'Y', 'Z'].forEach((ax, i) => {
    const inp = document.createElement('input');
    inp.type = 'number';
    inp.step = String(step);
    inp.value = String(round(arr[i]));
    inp.title = ax;
    inp.addEventListener('change', () => {
      const v = Number(inp.value);
      if (!Number.isFinite(v)) return;
      arr[i] = v;
      onChange();
      markDirty();
    });
    box.appendChild(inp);
  });
  row.append(l, box);
  parent.appendChild(row);
}

function addBtnRow(parent, buttons) {
  const row = document.createElement('div');
  row.className = 'row';
  row.style.marginTop = '6px';
  for (const [label, fn, cls] of buttons) {
    const b = document.createElement('button');
    b.textContent = label;
    if (cls) b.className = cls;
    b.addEventListener('click', fn);
    row.appendChild(b);
  }
  parent.appendChild(row);
}

function updateProperties() {
  const meta = PAGES[state.page];
  const sel = state.selected;
  const sec = $('sel-section');
  const title = $('prop-title');
  const body = $('prop-body');
  const show = !!sel && sel.kind === meta.kind;
  sec.classList.toggle('hidden', !show);
  body.innerHTML = '';
  if (!show) return;
  title.textContent = { warp: '曲速灯', torpedo: '鱼雷发射点', ring: '相位阵列环', shield: '护盾椭球' }[sel.kind] ?? sel.kind;
  if (sel.kind === 'ring') {
    const r = state.def.phaser.ring;
    const [rx, ry] = ringRadii(r.radius_m);
    addVecRow(body, '中心', r.center, () => syncRingProxy());
    addRow(body, '半径 X', rx, (v) => { r.radius_m = [Math.max(1, v), ringRadii(r.radius_m)[1]]; syncRingProxy(); });
    addRow(body, '半径 Y', ry, (v) => { r.radius_m = [ringRadii(r.radius_m)[0], Math.max(1, v)]; syncRingProxy(); });
    addRow(body, '管径', r.tube_m, (v) => { r.tube_m = Math.max(0.2, v); syncRingProxy(); }, 0.2);
    addVecRow(body, '旋转°', r.rotation_deg, () => syncRingProxy(), 1);
    body.appendChild(document.createElement('div')).className = 'hint';
    body.lastChild.textContent = '环躺在本地 XY 平面，法线是本地 +Z（蓝色锥），黄点是角度零点（本地 +X）。两个半径不等就是椭圆环；缩放手柄的 Z 方向没意义已隐藏。黄/蓝两条细线是把环竖直投影到舰体上、下表面得到的实际上/下发射环：运行时按目标方位自动选一条开火，打不到舰体的角度退回环原来的位置。';
  } else if (sel.kind === 'shield') {
    const s = state.def.shield;
    addVecRow(body, '中心', s.center, () => {
      if (state.shieldProxy) state.shieldProxy.position.fromArray(s.center);
    });
    addVecRow(body, '半径', s.radius, () => {
      if (state.shieldProxy) state.shieldProxy.scale.fromArray(s.radius);
    });
    addBtnRow(body, [['按舰体自动生成椭球', () => {
      const size = state.bbox.getSize(new THREE.Vector3());
      const c = state.bbox.getCenter(new THREE.Vector3());
      s.center = [round(c.x, 1), round(c.y, 1), round(c.z, 1)];
      s.radius = [
        Math.max(5, round(size.x * 0.55, 1)),
        Math.max(5, round(size.y * 0.8, 1)),
        Math.max(5, round(size.z * 0.55, 1)),
      ];
      if (state.shieldProxy) {
        state.shieldProxy.position.fromArray(s.center);
        state.shieldProxy.scale.fromArray(s.radius);
      }
      updateProperties();
      markDirty();
      setStatus('护盾已按舰体包围盒自动生成椭球');
    }, 'primary']]);
  } else if (sel.kind === 'warp') {
    const n = state.def.warp.nacelles[sel.index];
    const mp = state.markerProxies.find((m) => m.kind === 'warp' && m.index === sel.index);
    addVecRow(body, '位置', n.position, () => mp && mp.proxy.position.fromArray(n.position));
    addRow(body, '半径', n.radius_m, (v) => {
      n.radius_m = Math.max(1, v);
      buildMarkers();
      selectSel({ kind: 'warp', index: sel.index });
    });
    addBtnRow(body, [['删除', () => {
      state.def.warp.nacelles.splice(sel.index, 1);
      selectSel(null);
      buildMarkers();
      updateProperties();
      markDirty();
    }, 'danger']]);
  } else if (sel.kind === 'torpedo') {
    const l = state.def.torpedo.launchers[sel.index];
    const mp = state.markerProxies.find((m) => m.kind === 'torpedo' && m.index === sel.index);
    addVecRow(body, '位置', l.position, () => mp && mp.proxy.position.fromArray(l.position));
    addVecRow(body, '方向', l.direction, () => {
      buildMarkers();
      selectSel({ kind: 'torpedo', index: sel.index });
    }, 0.1);
    addBtnRow(body, [['删除', () => {
      state.def.torpedo.launchers.splice(sel.index, 1);
      selectSel(null);
      buildMarkers();
      updateProperties();
      markDirty();
    }, 'danger']]);
  }
  renderMarkerLists();
}

/* ---------------------------------------------------------------- 标点交互 */
let ghost = null;
function buildGhost() {
  ghost = new THREE.Mesh(
    new THREE.SphereGeometry(1, 16, 12),
    new THREE.MeshBasicMaterial({ color: 0x5fe08a, transparent: true, opacity: 0.55, depthTest: false }),
  );
  ghost.visible = false;
  ghost.renderOrder = 99;
  scene.add(ghost);
}

function setGizmo(mode) {
  state.gizmo = mode;
  for (const b of $('gizmo-btns').children) b.classList.toggle('on', b.dataset.gizmo === mode);
  configureTC();
}

function placeAt(hit) {
  const point = hit.point.clone();
  const normal = hit.face
    ? hit.face.normal.clone().applyMatrix3(new THREE.Matrix3().getNormalMatrix(hit.object.matrixWorld)).normalize()
    : new THREE.Vector3(0, 1, 0);
  if (state.mode === 'warp') {
    state.def.warp.nacelles.push({
      position: [round(point.x, 1), round(point.y, 1), round(point.z, 1)],
      radius_m: Math.max(6, state.def.length_m * 0.045),
      color: '#6fb6ff',
    });
    buildMarkers();
    selectSel({ kind: 'warp', index: state.def.warp.nacelles.length - 1 });
    markDirty();
    setStatus('已放置曲速灯标记点');
  } else if (state.mode === 'torpedo') {
    const dir = [round(normal.x, 3), round(normal.y, 3), round(normal.z, 3)];
    if (Math.hypot(...dir) < 1e-6) dir[2] = 1;
    state.def.torpedo.launchers.push({
      position: [round(point.x, 1), round(point.y, 1), round(point.z, 1)],
      direction: dir,
    });
    buildMarkers();
    selectSel({ kind: 'torpedo', index: state.def.torpedo.launchers.length - 1 });
    markDirty();
    setStatus('已放置鱼雷发射点（方向沿表面法线）');
  } else if (state.mode === 'ring') {
    const r = state.def.phaser.ring;
    r.center = [round(point.x, 1), round(point.y, 1), round(point.z, 1)];
    buildRing();
    selectSel({ kind: 'ring', index: 0 });
    markDirty();
    setStatus('相位环中心已移到该处；用旋转/缩放手柄调整朝向与半径');
  }
}

renderer.domElement.addEventListener('pointermove', (e) => {
  if (tc.dragging || tc.axis) return;
  if (state.mode === 'warp' || state.mode === 'torpedo' || state.mode === 'ring') {
    const hit = pickModel(e);
    if (hit) {
      ghost.visible = true;
      ghost.position.copy(hit.point);
      ghost.scale.setScalar(Math.max(2, state.def.length_m * 0.01));
      renderer.domElement.style.cursor = 'crosshair';
    } else {
      ghost.visible = false;
      renderer.domElement.style.cursor = 'default';
    }
  } else {
    if (ghost) ghost.visible = false;
    renderer.domElement.style.cursor = 'default';
  }
});

renderer.domElement.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || tc.dragging || tc.axis) return;
  if (state.mode === 'view') return;                 // 这一页不标点：只转视角
  if (state.mode === 'shield') {
    const sel = pickSelectable(e, true);
    if (sel && sel.kind === 'shield') {
      e.stopPropagation();
      selectSel(sel);
    }
    return;
  }
  const hit = pickModel(e);
  if (hit) {
    e.stopPropagation();
    placeAt(hit);
    ghost.visible = false;
  }
}, true);

/* ---------------------------------------------------------------- 舰体 / 类参数 */
function syncClassFields() {
  $('ship-length').value = String(state.def.length_m);
  for (const b of $('nose-btns').children) b.classList.toggle('on', b.dataset.nose === state.def.orientation.nose);
  $('phaser-reload').value = String(state.def.phaser.reload_s);
  $('torp-reload').value = String(state.def.torpedo.reload_s);
  $('torp-mag').value = String(state.def.torpedo.magazine);
  $('torp-interval').value = String(state.def.torpedo.burstInterval_s);
  $('torp-reserve').value = String(state.def.torpedo.reserve);
}

function bindClassFields() {
  $('ship-length').addEventListener('change', async () => {
    const v = Math.max(1, Number($('ship-length').value) || 1);
    state.def.length_m = v;
    markDirty();
    await reloadModelOnly();
    setStatus('长度已更新，模型已重新缩放；请检查标记点');
  });
  for (const b of $('nose-btns').children) {
    b.addEventListener('click', async () => {
      state.def.orientation.nose = b.dataset.nose;
      for (const x of $('nose-btns').children) x.classList.toggle('on', x === b);
      markDirty();
      await reloadModelOnly();
      setStatus(`船头方向已设为 ${b.dataset.nose}（+Z = 标准船头）`);
    });
  }
  $('phaser-reload').addEventListener('change', () => {
    state.def.phaser.reload_s = Math.max(0.1, Number($('phaser-reload').value) || 2);
    markDirty();
  });
  $('torp-reload').addEventListener('change', () => { state.def.torpedo.reload_s = Math.max(0.1, Number($('torp-reload').value) || 8); markDirty(); });
  $('torp-mag').addEventListener('change', () => { state.def.torpedo.magazine = Math.max(1, Math.round(Number($('torp-mag').value) || 5)); markDirty(); });
  $('torp-interval').addEventListener('change', () => { state.def.torpedo.burstInterval_s = Math.max(0.05, Number($('torp-interval').value) || 1); markDirty(); });
  $('torp-reserve').addEventListener('change', () => { state.def.torpedo.reserve = Math.max(0, Math.round(Number($('torp-reserve').value) || 0)); markDirty(); });
}

/* ---------------------------------------------------------------- 音频 */
const AUDIO_KEYS = [
  ['phaser', '相位炮开火'],
  ['torpedoLaunch', '鱼雷发射'],
  ['torpedoHit', '鱼雷命中'],
];

function renderAudioFields() {
  const box = $('audio-fields');
  if (!box) return;
  if (!state.def) { box.innerHTML = '<div class="hint">尚未加载飞船类</div>'; return; }
  box.innerHTML = '';
  for (const [k, label] of AUDIO_KEYS) {
    const row = document.createElement('div');
    row.className = 'audio-row';
    const lab = document.createElement('div');
    lab.className = 'label';
    lab.textContent = label;
    const btn = document.createElement('button');
    btn.textContent = '选择音频…';
    btn.addEventListener('click', async () => {
      if (!API?.pickFile) { setStatus('浏览器模式不支持文件选择', false); return; }
      const r = await API.pickFile({ filters: [{ name: '音频', extensions: ['mp3', 'wav', 'ogg', 'm4a'] }] });
      if (r?.ok && r.path) {
        state.audioSources[k] = r.path;
        state.def.audio[k] = `audio/${r.path.split(/[\\/]/).pop()}`;
        renderAudioFields();
        markDirty();
        setStatus('音频已选择，保存类文件夹后复制到 ships/<classId>/audio/');
      }
    });
    const path = document.createElement('div');
    path.className = 'path';
    path.textContent = state.audioSources[k] || state.def.audio[k] || '默认资源';
    row.append(lab, btn, path);
    box.appendChild(row);
  }
}

/* ---------------------------------------------------------------- 实例 */
function renderInstanceSelect() {
  const sel = $('inst-select');
  sel.innerHTML = '';
  if (!state.rawInstances.length) {
    const o = document.createElement('option');
    o.value = '';
    o.textContent = '（暂无实例）';
    sel.appendChild(o);
    return;
  }
  state.rawInstances.forEach((inst, i) => {
    const o = document.createElement('option');
    o.value = String(i);
    o.textContent = `${inst.name ?? inst.id}  [${inst.role ?? 'friendly'}]`;
    sel.appendChild(o);
  });
  state.instanceIdx = clamp(state.instanceIdx, 0, state.rawInstances.length - 1);
  sel.value = String(state.instanceIdx);
}

function currentInstance() {
  return state.rawInstances[state.instanceIdx] ?? null;
}

function renderInstanceFields() {
  const box = $('inst-edit');
  const inst = currentInstance();
  if (!inst) {
    box.innerHTML = '先在左侧选择一个实例，或新建一个同级舰实例。';
    return;
  }
  const eff = mergeShipInstance(state.def, inst);
  const orbit = eff.orbit ?? { alt_m: 1200000, inc_deg: 28, node_deg: 20, phase: 0 };
  box.className = '';
  box.innerHTML = `
    <div class="prop-row"><label>舰名</label><input id="ie-name" value="${String(eff.name).replace(/"/g, '&quot;')}" /></div>
    <div class="prop-row"><label>角色</label>
      <select id="ie-role">
        <option value="friendly"${eff.role === 'friendly' ? ' selected' : ''}>友舰</option>
        <option value="enemy"${eff.role === 'enemy' ? ' selected' : ''}>敌舰</option>
        <option value="player"${eff.role === 'player' ? ' selected' : ''}>玩家</option>
      </select>
    </div>
    <div class="prop-row"><label>轨道高度</label><input id="ie-alt" type="number" step="1000" value="${round(orbit.alt_m, 0)}" /></div>
    <div class="prop-row"><label>倾角°</label><input id="ie-inc" type="number" step="1" value="${round(orbit.inc_deg)}" /></div>
    <div class="prop-row"><label>升交点°</label><input id="ie-node" type="number" step="1" value="${round(orbit.node_deg)}" /></div>
    <div class="prop-row"><label>相位</label><input id="ie-phase" type="number" step="0.1" value="${round(orbit.phase)}" /></div>
    <div class="divider"></div>
    <div class="hint" style="margin:0 0 6px">单舰覆盖（留空/等于类默认 = 不覆盖）</div>
    <div class="prop-row"><label>相位装填</label><input id="ie-phaser" type="number" step="0.1" value="${round(eff.phaser.reload_s)}" /></div>
    <div class="prop-row"><label>鱼雷装填</label><input id="ie-torp-reload" type="number" step="0.5" value="${round(eff.torpedo.reload_s)}" /></div>
    <div class="prop-row"><label>弹匣容量</label><input id="ie-torp-mag" type="number" step="1" value="${round(eff.torpedo.magazine, 0)}" /></div>
    <div class="prop-row"><label>连发间隔</label><input id="ie-torp-int" type="number" step="0.1" value="${round(eff.torpedo.burstInterval_s)}" /></div>
    <div class="prop-row"><label>备弹总量</label><input id="ie-torp-res" type="number" step="1" value="${round(eff.torpedo.reserve, 0)}" /></div>
  `;
  $('inst-hint').textContent = `当前：${eff.name} · classId=${eff.classId} · 实例只保存差异，不改动其它同级舰。`;
}

async function saveCurrentInstance() {
  const inst = currentInstance();
  if (!inst) { setStatus('没有选中的实例', false); return; }
  if (!API?.saveInstance) { setStatus('浏览器模式无法保存实例，请在 Electron 里打开编辑器', false); return; }
  const name = $('ie-name')?.value?.trim() || inst.name;
  const role = $('ie-role')?.value ?? inst.role ?? 'friendly';
  const next = {
    ...inst,
    name,
    shortName: name.replace(/^.*?·\s*/, ''),
    role,
    playable: inst.playable !== false,
    orbit: {
      alt_m: Number($('ie-alt')?.value) || 1200000,
      inc_deg: Number($('ie-inc')?.value) || 0,
      node_deg: Number($('ie-node')?.value) || 0,
      phase: Number($('ie-phase')?.value) || 0,
    },
  };
  const ov = {};
  const pr = Number($('ie-phaser')?.value);
  if (Number.isFinite(pr) && Math.abs(pr - state.def.phaser.reload_s) > 1e-6) ov.phaser = { reload_s: pr };
  const tr = Number($('ie-torp-reload')?.value);
  const tm = Number($('ie-torp-mag')?.value);
  const ti = Number($('ie-torp-int')?.value);
  const ts = Number($('ie-torp-res')?.value);
  const to = {};
  if (Number.isFinite(tr) && Math.abs(tr - state.def.torpedo.reload_s) > 1e-6) to.reload_s = tr;
  if (Number.isFinite(tm) && Math.round(tm) !== state.def.torpedo.magazine) to.magazine = Math.round(tm);
  if (Number.isFinite(ti) && Math.abs(ti - state.def.torpedo.burstInterval_s) > 1e-6) to.burstInterval_s = ti;
  if (Number.isFinite(ts) && Math.round(ts) !== state.def.torpedo.reserve) to.reserve = Math.round(ts);
  if (Object.keys(to).length) ov.torpedo = to;
  if (Object.keys(ov).length) next.overrides = ov;
  else next.overrides = null;

  const r = await API.saveInstance(next);
  if (!r?.ok) { setStatus('保存实例失败：' + (r?.error || '未知错误'), false); return; }
  state.rawInstances[state.instanceIdx] = r.instance;
  renderInstanceSelect();
  renderInstanceFields();
  setStatus(`<b>${name}</b> 的单舰参数已保存（只影响这一艘）`);
}

async function createInstance() {
  if (!API?.saveInstance) { setStatus('浏览器模式无法新建实例', false); return; }
  const id = $('ni-id').value.trim();
  const name = $('ni-name').value.trim();
  const role = $('ni-role').value;
  if (!/^[a-z0-9][a-z0-9-_]{0,63}$/i.test(id)) { setStatus('实例 id 只能包含字母/数字/-/_', false); return; }
  if (!name) { setStatus('请填写舰名', false); return; }
  const inst = {
    id, classId: state.classId, name, shortName: name.replace(/^.*?·\s*/, ''),
    role, playable: true,
    orbit: { alt_m: 1200000 + state.rawInstances.length * 700000, inc_deg: 28, node_deg: 20, phase: 0.6 },
  };
  const r = await API.saveInstance(inst);
  if (!r?.ok) { setStatus('新建实例失败：' + (r?.error || ''), false); return; }
  state.rawInstances.push(r.instance);
  state.instanceIdx = state.rawInstances.length - 1;
  $('inst-new-form').classList.add('hidden');
  renderInstanceSelect();
  renderInstanceFields();
  setStatus(`已新建同级舰实例 ${name}`);
}

async function deleteInstance() {
  const inst = currentInstance();
  if (!inst) return;
  if (!API?.deleteInstance) { setStatus('浏览器模式无法删除实例', false); return; }
  if (!confirm(`删除实例 ${inst.name ?? inst.id}？（不会删除类文件夹/模型）`)) return;
  const r = await API.deleteInstance(inst.id);
  if (!r?.ok) { setStatus('删除失败：' + (r?.error || ''), false); return; }
  state.rawInstances.splice(state.instanceIdx, 1);
  state.instanceIdx = clamp(state.instanceIdx, 0, Math.max(0, state.rawInstances.length - 1));
  renderInstanceSelect();
  renderInstanceFields();
  setStatus('实例已删除');
}

/* ---------------------------------------------------------------- 保存 */
async function saveClass() {
  if (!state.def) return;
  if (!API?.saveClass) {
    // 浏览器兜底：下载 JSON
    const blob = new Blob([JSON.stringify(state.def, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'ship.json';
    a.click();
    URL.revokeObjectURL(a.href);
    setStatus('已下载 ship.json（浏览器模式）；放到 ships/<classId>/ 即可', false);
    return;
  }
  const audioSources = { ...state.audioSources };
  const payload = {
    classId: state.classId,
    classDef: state.def,
    modelSourcePath: state.newClassModelPath || state.modelSourcePath || null,
    audioSources,
  };
  const r = await API.saveClass(payload);
  if (!r?.ok) { setStatus('保存失败：' + (r?.error || '未知错误'), false); return; }
  const usedNewModel = !!state.newClassModelPath;
  state.newClassModelPath = null;
  state.modelSourcePath = null;
  state.audioSources = {};
  const keepSel = state.selected;
  state.def = normalizeShipDef(r.classDef);
  cleanMark();
  renderAudioFields();
  syncClassFields();
  if (usedNewModel) {
    await reloadModelOnly();
    state.selected = keepSel;
  }
  setPage(state.page);
  setStatus(`已保存 <b>ships/${state.classId}/ship.json</b>（模型与音效已复制进文件夹）`);
  await refreshClassList(false);
  $('class-select').value = state.classId;
}

/* ---------------------------------------------------------------- 新建类 */
let ncModelPath = null;

function bindNewClass() {
  $('btn-new-class').addEventListener('click', () => $('new-class-form').classList.toggle('hidden'));
  $('nc-cancel').addEventListener('click', () => $('new-class-form').classList.add('hidden'));
  $('nc-pick').addEventListener('click', async () => {
    if (!API?.pickFile) { setStatus('浏览器模式无法选择模型', false); return; }
    const r = await API.pickFile({ filters: [{ name: '3D 模型', extensions: ['glb', 'gltf'] }] });
    if (r?.ok && r.path) {
      ncModelPath = r.path;
      $('nc-model').textContent = r.path;
    }
  });
  $('nc-create').addEventListener('click', async () => {
    const id = $('nc-id').value.trim();
    const name = $('nc-name').value.trim() || id;
    if (!/^[a-z0-9][a-z0-9-_]{0,63}$/i.test(id)) { setStatus('类 id 只能包含字母/数字/-/_', false); return; }
    if (!ncModelPath) { setStatus('请先选择模型 GLB', false); return; }
    if (!API?.saveClass) { setStatus('浏览器模式无法创建类文件夹', false); return; }
    const def = normalizeShipDef({
      schemaVersion: 1, classId: id, id, name, shortName: name, class: name,
      faction: 'federation', role: 'friendly', playable: true,
      model: 'model.glb', length_m: 641,
      orientation: { nose: '+Z', up: '+Y' },
      warp: { nacelles: [] },
      phaser: { ring: { center: [0, 0, 0], rotation_deg: [-90, 0, 0], radius_m: 150, tube_m: 2.4, color: '#ffd66b' }, reload_s: 2 },
      torpedo: { launchers: [], reload_s: 8, magazine: 5, burstInterval_s: 1, reserve: 100, speed_mps: 24000 },
      shield: { center: [0, 0, 0], radius: [255, 105, 348], color: '#4d8dff' },
      audio: {}, colliders: [],
    });
    setStatus('创建类文件夹…');
    const r = await API.saveClass({ classId: id, classDef: def, modelSourcePath: ncModelPath });
    if (!r?.ok) { setStatus('创建失败：' + (r?.error || ''), false); return; }
    ncModelPath = null;
    $('new-class-form').classList.add('hidden');
    $('nc-id').value = '';
    $('nc-name').value = '';
    $('nc-model').textContent = '未选择模型';
    await refreshClassList(false);
    await openClass(id);
    setStatus(`已创建 <b>ships/${id}/</b>，现在可以标点了`);
  });
}

/* ---------------------------------------------------------------- 绑定 UI */
function bindUI() {
  $('class-select').addEventListener('change', (e) => openClass(e.target.value));
  $('btn-refresh').addEventListener('click', async () => { await refreshClassList(false); if (state.classId) await openClass(state.classId); });
  $('btn-del-class').addEventListener('click', async () => {
    if (!state.classId || !API?.deleteClass) { setStatus('无法删除：没有选中飞船类', false); return; }
    const r = await API.deleteClass(state.classId);
    if (r?.ok) {
      state.classId = null;
      await refreshClassList(true);
    } else if (!r?.canceled) {
      setStatus('删除失败：' + (r?.error || '未知错误'), false);
    }
  });
  $('btn-save').addEventListener('click', saveClass);
  $('btn-save-instance').addEventListener('click', saveCurrentInstance);
  $('btn-open-folder').addEventListener('click', () => API?.openShipsFolder?.());
  $('btn-cam-reset').addEventListener('click', resetCamera);
  $('btn-close').addEventListener('click', () => {
    if (API?.closeWindow) API.closeWindow();
    else window.close();
  });
  $('inst-select').addEventListener('change', (e) => {
    state.instanceIdx = Number(e.target.value) || 0;
    renderInstanceFields();
  });
  $('btn-new-inst').addEventListener('click', () => $('inst-new-form').classList.toggle('hidden'));
  $('ni-cancel').addEventListener('click', () => $('inst-new-form').classList.add('hidden'));
  $('ni-create').addEventListener('click', createInstance);
  $('btn-del-inst').addEventListener('click', deleteInstance);

  for (const b of $('ed-nav').querySelectorAll('button[data-page]')) {
    b.addEventListener('click', () => setPage(b.dataset.page));
  }
  for (const b of $('gizmo-btns').children) b.addEventListener('click', () => setGizmo(b.dataset.gizmo));

  bindClassFields();
  bindNewClass();
  renderAudioFields();
}

/* ---------------------------------------------------------------- 主循环 */
function animate() {
  controls.update();
  composer.render();
  requestAnimationFrame(animate);
}

addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
  composer.setSize(innerWidth, innerHeight);
});

buildGhost();
bindUI();
setPage('ship');
refreshClassList(true);
animate();
