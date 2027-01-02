// 飞船编辑器：3D 标点 / 相位环椭圆 / 护盾椭球 / 单舰参数 / 导出到 ships/
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { FBXLoader } from 'three/addons/loaders/FBXLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { loadShip, loadShipAttachment, parseShipAttachment } from '../ship/shipModel.js';
import { buildHullSurface, ringHullPoint } from '../ship/hullSurface.js';
import {
  normalizeShipDef, resolveShipModelUrl, mergeShipInstance, ringRadii, shipFileUrl, DEFAULT_TORPEDO_COLOR, DEFAULT_PHASER_COLOR,
} from '../../shared/ship/shipConfig.js';
import {
  interiorMatrix, interiorCameraPose, interiorBox, carvePrism, carveHull,
  registerInteriorFit, clearInteriorFit, interiorScale, getInteriorFit,
  attachmentCarvePrism, attachmentCarvePrisms, buildPrismGeometry,
} from '../../shared/ship/interiorView.js';
import { CONFIG } from '../../shared/config.js';
import { L, isEn, onLangChange, toggleLang } from '../../shared/i18n.js';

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
renderer.toneMappingExposure = 1.0;

const scene = new THREE.Scene();
scene.background = new THREE.Color(0xe9edf2);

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

const ambient = new THREE.AmbientLight(0xffffff, 1.0);
scene.add(ambient);
const key = new THREE.DirectionalLight(0xffffff, 2.2);
key.position.set(-600, 900, 500);
scene.add(key);
const rim = new THREE.DirectionalLight(0xdfe8ff, 0.8);
rim.position.set(500, 220, -700);
scene.add(rim);

// 内部灯光：跟着相机的补光，进封闭舰体/空间站内部时能看清（左侧开关控制）
const interiorLight = new THREE.PointLight(0xdfe9ff, 0, 0, 0);
camera.add(interiorLight);
scene.add(camera);

const grid = new THREE.GridHelper(4000, 40, 0xc3ccd6, 0xdde3ea);
grid.position.y = -260;
grid.material.transparent = true;
grid.material.opacity = 0.55;
scene.add(grid);

const composer = new EffectComposer(renderer);
composer.addPass(new RenderPass(scene, camera));
const bloom = new UnrealBloomPass(new THREE.Vector2(innerWidth, innerHeight), 0.15, 0.25, 1.0);
composer.addPass(bloom);
composer.addPass(new OutputPass());

const tc = new TransformControls(camera, renderer.domElement);
tc.setSize(0.85);
scene.add(tc.getHelper());
tc.addEventListener('dragging-changed', (e) => {
  controls.enabled = !e.value;
  if (e.value) return;
  if (state.wholeShip) commitWholeShip();
  else {
    updateProperties();
    // 内饰挪完位置后挖空区域会变，松手时重算一次
    if (state.selected?.kind === 'interior') applyCarve();
    if (state.selected?.kind === 'interiorCam') { syncInteriorCameraAlias(); renderInteriorCamFields(); markDirty(); }
    if (state.selected?.kind === 'attach') {
      syncAttachCarveHelper();
      if (state.def?.attachments?.[state.selected.index]?.carve?.enabled === true) applyCarve();
    }
    if (state.selected?.kind === 'attachCarveDir') {
      // 松手后把方向手柄吸附回固定半径，并重算挖空
      const h = state.attachCarveHelper;
      const a = state.def?.attachments?.[state.selected.index];
      if (h && a?.carve) {
        const d = new THREE.Vector3().fromArray(a.carve.dir ?? [0, 0, 1]);
        if (d.lengthSq() < 1e-10) d.set(0, 0, 1);
        d.normalize();
        h.handle.position.copy(h.center).addScaledVector(d, h.arrowLen);
        h.handle.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), d);
        updateAttachCarvePreview(h, a);
      }
      markDirty();
      applyCarve();
    }
  }
});
tc.addEventListener('objectChange', () => {
  if (state.wholeShip) {
    state.shipRoot.quaternion.copy(state.pivot.quaternion);
    return;
  }
  applyGizmo();
});

/* ---------------------------------------------------------------- 状态 */
const state = {
  classes: [],
  classId: null,
  def: null,
  rawInstances: [],
  instanceIdx: -1,
  instanceAudioSources: {},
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
  newModelBinary: null,
  audioSources: {},
  stationDefense: { armed: true, range_m: 5000, phaserDamage: 12, torpedoDamage: 45 },
  shipRoot: null,             // 整船预览根节点（整船旋转时临时转动）
  pivot: null,                // 整船旋转手柄的枢轴
  wholeShip: false,           // 是否处于“全选整船”旋转模式
  surfacePick: true,          // 鼠标在舰体表面悬停/点击是否直接标点（左侧开关）
  interiorLights: false,      // 内部补光（左侧开关）
  navGroup: null,             // 地面船头/上方标注
  interiorGroup: null,        // 舰桥内饰模型（可整体拖动）
  interiorCamGroup: null,     // 室内预设相机标记组（3D 里可见/可拖动）
  interiorCamIdx: 0,          // 当前选中的预设相机索引
  attachCarveHelper: null,    // 附加模型“推子挖空”辅助：{ group, handle, prismMesh, center, box, arrowLen, index }
  interiorSourcePath: null,   // 待写入类文件夹的内饰模型原始路径
  interiorBinary: null,       // 已转好的内饰 GLB 二进制
  dirty: false,               // 是否有未保存改动（保存按钮文案带 * 标记）
  hideHull: false,            // 临时隐藏主舰体（只在编辑器里生效）
  carvedHull: null,           // 挖空后的舰体网格（替换原舰体显示）
  attachGroup: null,          // 附加模型（机库等）根节点：与舰体局部坐标绑定，随整船旋转变换
  attachList: [],             // 与 def.attachments 一一对应的可拖动手柄对象（加载失败为 null）
  attachPending: new Map(),   // 尚未保存的附加模型：def.attachments 条目 -> { sourcePath, binary, fileName, buffer, object }
};
const URL_PARAMS = new URLSearchParams(location.search);
const NEW_MODE = URL_PARAMS.get('new') === '1';
const EDIT_CLASS = URL_PARAMS.get('class');

state.shipRoot = new THREE.Group();
state.shipRoot.name = 'shipRoot';
scene.add(state.shipRoot);
state.pivot = new THREE.Object3D();
state.pivot.name = 'wholeShipPivot';
scene.add(state.pivot);

/* ---------------------------------------------------------------- 工具 */
function setStatus(html, ok = true) {
  const el = $('ed-status');
  el.innerHTML = ok ? html : `<b style="color:#dc2626">${html}</b>`;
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

function clearSceneObjects({ keepAttachments = false } = {}) {
  tc.detach();
  state.selected = null;
  state.wholeShip = false;
  state.pivot?.quaternion.identity();
  state.shipRoot?.quaternion.identity();
  $('btn-whole-ship')?.classList.remove('on');
  if (!keepAttachments) disposeAttachments();
  if (state.markerGroup) { state.shipRoot?.remove(state.markerGroup); disposeObject(state.markerGroup); state.markerGroup = null; }
  if (state.ringProxy) { state.ringProxy.parent?.remove(state.ringProxy); disposeObject(state.ringProxy); state.ringProxy = null; }
  state.ringPreviewGroup = null;
  state.ringPreviewUpper = null;
  state.ringPreviewLower = null;
  state.hullField = undefined;
  if (state.shieldProxy) { state.shieldProxy.parent?.remove(state.shieldProxy); disposeObject(state.shieldProxy); state.shieldProxy = null; }
  if (state.bowGroup) { scene.remove(state.bowGroup); disposeObject(state.bowGroup); state.bowGroup = null; }
  if (state.interiorGroup) { state.shipRoot?.remove(state.interiorGroup); disposeObject(state.interiorGroup); state.interiorGroup = null; }
  if (state.carvedHull) { state.carvedHull.parent?.remove(state.carvedHull); state.carvedHull.geometry?.dispose(); state.carvedHull = null; }
  state.hideHull = false;
  state.interiorSourcePath = null;
  state.interiorBinary = null;
  if (state.interiorCamGroup) { state.shipRoot?.remove(state.interiorCamGroup); disposeObject(state.interiorCamGroup); state.interiorCamGroup = null; }
  state.interiorCamIdx = 0;
  disposeAttachCarveHelper();
  state.markerProxies = [];
  state.selectables = [];
  if (state.modelGroup) {
    state.modelGroup.parent?.remove(state.modelGroup);
    disposeObject(state.modelGroup);
    state.modelGroup = null;
  }
  state.pickMeshes = [];
  if (state.navGroup) { scene.remove(state.navGroup); disposeObject(state.navGroup); state.navGroup = null; }
}

function markDirty() {
  state.dirty = true;
  $('btn-save').textContent = L('保存类文件夹 *', 'Save Class Folder *');
}

function cleanMark() {
  state.dirty = false;
  $('btn-save').textContent = L('保存类文件夹', 'Save Class Folder');
}

/** 语言切换后把编辑器里所有 JS 动态生成的文案按新语言重刷一遍（静态 HTML 由 i18n.applyDomLang 处理） */
function refreshLangUi() {
  const sv = $('btn-save');
  if (sv) sv.textContent = state.dirty ? L('保存类文件夹 *', 'Save Class Folder *') : L('保存类文件夹', 'Save Class Folder');
  const pb = $('ed-toggle-pick');
  if (pb) pb.textContent = L(`表面取点：${state.surfacePick ? '开' : '关'}`, `Surface pick: ${state.surfacePick ? 'On' : 'Off'}`);
  const lb = $('ed-toggle-light');
  if (lb) lb.textContent = L(`内部灯光：${state.interiorLights ? '开' : '关'}`, `Interior lights: ${state.interiorLights ? 'On' : 'Off'}`);
  const meta = PAGES[state.page];
  if (meta) {
    if ($('page-title')) $('page-title').textContent = L(meta.title[0], meta.title[1]);
    if ($('page-sub')) $('page-sub').textContent = L(meta.sub[0], meta.sub[1]);
  }
  renderMarkerLists();
  updateProperties();
  syncClassFields();
  renderInstanceSelect();
  renderInstanceFields();
  updateModelLabel();
  syncInteriorFields();
  renderAudioFields();
  if (state.page === 'lighting') syncLightingFields();
  if ($('nc-model') && state.newClassModelPath) {
    const ext = extOf(state.newClassModelPath);
    $('nc-model').textContent = `${state.newClassModelPath}${ext === 'glb' ? '' : L('  ·  将转换为 GLB', '  ·  will be converted to GLB')}`;
  }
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
    if (!r?.ok) throw new Error(r?.error || L('读取失败', 'Read failed'));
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
  setStatus(L('读取飞船类…', 'Loading ship classes…'));
  try {
    state.classes = await fetchClassList();
    const sel = $('class-select');
    sel.innerHTML = '';
    const ph = document.createElement('option');
    ph.value = '';
    ph.textContent = L('（新建飞船 / 选择已有类）', '(New ship / pick an existing class)');
    sel.appendChild(ph);
    for (const c of state.classes) {
      const opt = document.createElement('option');
      opt.value = c.classId;
      opt.textContent = `${c.name}  (ships/${c.classId})`;
      sel.appendChild(opt);
    }
    if (!state.classes.length) {
      setStatus(L('ships/ 里还没有飞船：用顶部“新建飞船”导入一个模型', 'No ships in ships/ yet: use "New Ship" at the top to import a model'), false);
      return;
    }
    if (openFirst) await openClass(state.classes[0].classId);
    else if (state.classId) sel.value = state.classId;
    setStatus(L(`已读取 ${state.classes.length} 个飞船类`, `Loaded ${state.classes.length} ship classes`));
  } catch (e) {
    setStatus(L('读取飞船类失败：', 'Failed to load ship classes: ') + (e?.message || e), false);
  }
}

async function openClass(classId) {
  try {
    setStatus(L(`加载 ${classId} …`, `Loading ${classId} …`));
    const r = await readClass(classId);
    state.classId = classId;
    state.def = normalizeShipDef({ ...r.classDef, id: classId, classId });
    state.rawInstances = r.instances || [];
    state.instanceIdx = 0;
    state.instanceAudioSources = {};
    state.selected = null;
    state.audioSources = {};
    state.newClassModelPath = null;
    state.newModelBinary = null;
    state.modelSourcePath = null;
    clearSceneObjects();
    await loadModel();
    await loadAttachments();
    buildMarkers();
    buildRing();
    buildShield();
    buildBow();
    buildInteriorCameras();
    void loadInteriorModel();
    $('new-class-form').classList.add('hidden');
    $('hull-section').classList.remove('hidden');
    syncClassFields();
    syncLightingFields();
    applyLightingPreview();
    updateModelLabel();
    renderAudioFields();
    renderInstanceSelect();
    renderInstanceFields();
    setGizmo('translate');
    setPage(state.page);
    setInteriorLights(state.def.interior_lights === true);
    cleanMark();
    $('class-select').value = classId;
    setStatus(L(
      `<b>${state.def.name}</b> · ${classId} · 标记点单位米`,
      `<b>${state.def.name}</b> · ${classId} · marker units are meters`,
    ));
  } catch (e) {
    setStatus(L('加载飞船类失败：', 'Failed to load ship class: ') + (e?.message || e), false);
  }
}

/* ---------------------------------------------------------------- 模型 */
async function loadModel() {
  const url = resolveShipModelUrl(state.def);
  const { group, colliderGroup } = await loadShip(
    url,
    (p) => setStatus(`LOADING MODEL… ${(p * 100).toFixed(0)}%`),
    state.def,
    { debug: false, attachments: false },   // 附加模型由编辑器单独加载成可拖动的对象
  );
  // 编辑器不显示碰撞代理
  if (colliderGroup) colliderGroup.parent?.remove(colliderGroup);
  state.modelGroup = group;
  state.shipRoot.add(group);
  state.pickMeshes = [];
  group.traverse((o) => { if (o.isMesh) state.pickMeshes.push(o); });
  state.bbox.setFromObject(group);
  // 牵引光束自动默认点：没有手动配置时，按真实舰体网格重新找靠近中心的表面点
  if (state.def?.tractor?.auto && state.pickMeshes.length) {
    const pt = computeAutoTractorSurfacePoint();
    if (pt) state.def.tractor.emitter = pt;
  }
  buildNavLabels();
  resetCamera();
  applyLightingPreview();
}

/** 舰体页显示当前使用的模型文件名 */
function updateModelLabel() {
  const el = $('model-file');
  if (!el) return;
  el.textContent = state.def?.model
    ? L(`当前模型：${state.def.model}`, `Current model: ${state.def.model}`)
    : L('当前模型：—', 'Current model: —');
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
  // 附加模型挂在 shipRoot（不在 modelGroup 里），换主舰体模型时保留它们与未保存的导入
  clearSceneObjects({ keepAttachments: true });
  state.selected = markerState.selected;
  return loadModel().then(() => {
    buildMarkers();
    buildRing();
    buildShield();
    buildBow();
    buildInteriorCameras();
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

// 实体 + X 光双通道标记：看得见时是受光的实体球/柱；被舰体挡住时，
// GreaterDepth 只在被遮挡处通过深度测试，透出淡色轮廓——前后层次一目了然。
// 返回 holder（Group），调用方可继续设置 rotation。
function solidMarker(sel, geometry, color, position) {
  const holder = new THREE.Group();
  holder.position.copy(position);
  const c = new THREE.Color(color);
  const solid = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({
    color: c, roughness: 0.4, metalness: 0.05, emissive: c, emissiveIntensity: 0.25,
  }));
  solid.userData.sel = sel;
  const xray = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({
    color: c, transparent: true, opacity: 0.3, depthWrite: false, depthFunc: THREE.GreaterDepth,
  }));
  xray.renderOrder = 3;
  xray.userData.sel = sel;
  holder.add(solid, xray);
  return holder;
}

function buildMarkers() {
  if (state.markerGroup) { state.markerGroup.parent?.remove(state.markerGroup); disposeObject(state.markerGroup); }
  const g = new THREE.Group();
  state.markerGroup = g;
  state.markerProxies = [];
  state.shipRoot.add(g);

  const nSel = state.def.warp.nacelles;
  nSel.forEach((n, i) => {
    const proxy = new THREE.Group();
    proxy.position.fromArray(n.position);
    const ball = solidMarker({ kind: 'warp', index: i },
      new THREE.SphereGeometry(n.radius_m, 24, 18), n.color, new THREE.Vector3());
    proxy.add(ball);
    g.add(proxy);
    state.markerProxies.push({ kind: 'warp', index: i, proxy });
  });

  state.def.torpedo.launchers.forEach((l, i) => {
    const proxy = new THREE.Group();
    proxy.position.fromArray(l.position);
    // 发射点只用一个标准圆球标记：位置仍是编辑好的坐标，不再画方向锥
    const ball = solidMarker({ kind: 'torpedo', index: i },
      new THREE.SphereGeometry(12, 24, 18), 0xf59e0b, new THREE.Vector3());
    proxy.add(ball);
    g.add(proxy);
    state.markerProxies.push({ kind: 'torpedo', index: i, proxy });
  });
  (state.def.dockingPorts ?? []).forEach((p, i) => {
    const proxy = new THREE.Group();
    proxy.position.fromArray(p.position);
    const dir = new THREE.Vector3(...p.direction).normalize();
    proxy.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), dir);
    const r = Math.max(0.8, p.radius_m ?? 8);
    const hBulk = Math.max(2, r * 1.6);       // 粗：贴在舰体上的底座
    const hFace = Math.max(1.2, r * 0.7);     // 细：对外对接面
    const bulk = solidMarker({ kind: 'dock', index: i },
      new THREE.CylinderGeometry(r, r, hBulk, 24), 0xf59e0b,
      new THREE.Vector3(0, 0, -hBulk / 2));
    bulk.rotation.x = Math.PI / 2;
    const face = solidMarker({ kind: 'dock', index: i },
      new THREE.CylinderGeometry(r * 0.45, r * 0.45, hFace, 20), 0x22c55e,
      new THREE.Vector3(0, 0, hFace / 2));
    face.rotation.x = Math.PI / 2;
    const tip = solidMarker({ kind: 'dock', index: i },
      new THREE.ConeGeometry(r * 0.28, r * 0.9, 12), 0x22c55e,
      new THREE.Vector3(0, 0, hFace + r * 0.45));
    tip.rotation.x = Math.PI / 2;
    proxy.add(bulk, face, tip);
    g.add(proxy);
    state.markerProxies.push({ kind: 'dock', index: i, proxy });
  });
  // 相位发射点（非圆环）：小而亮的青色点，点击选中后可用手柄移动
  (state.def.phaser.emitters ?? []).forEach((p, i) => {
    const proxy = new THREE.Group();
    proxy.position.fromArray(p);
    const dot = solidMarker({ kind: 'emitter', index: i },
      new THREE.SphereGeometry(Math.max(2, state.def.length_m * 0.008), 16, 12), 0x06b6d4,
      new THREE.Vector3());
    const halo = markerMesh({ kind: 'emitter', index: i },
      new THREE.SphereGeometry(Math.max(3, state.def.length_m * 0.014), 13, 11),
      new THREE.MeshBasicMaterial({ color: 0x06b6d4, transparent: true, opacity: 0.18, depthWrite: false }),
      new THREE.Vector3());
    proxy.add(dot, halo);
    g.add(proxy);
    state.markerProxies.push({ kind: 'emitter', index: i, proxy });
  });

  // 脉冲炮发射口对：左右两个光点 + 连接线，整体作为一个可拖动的标记
  const spacing = state.def.pulse?.spacing_m ?? 0.8;
  const pr = Math.max(1.2, state.def.length_m * 0.006);
  (state.def.pulse?.pairs ?? []).forEach((p, i) => {
    const proxy = new THREE.Group();
    proxy.position.fromArray(p.position);
    for (const s of [-1, 1]) {
      const dot = solidMarker({ kind: 'pulse', index: i },
        new THREE.SphereGeometry(pr, 16, 12), 0xeab308,
        new THREE.Vector3(s * spacing / 2, 0, 0));
      proxy.add(dot);
    }
    const bar = solidMarker({ kind: 'pulse', index: i },
      new THREE.CylinderGeometry(pr * 0.35, pr * 0.35, Math.max(0.1, spacing), 8), 0xeab308,
      new THREE.Vector3());
    bar.rotation.z = Math.PI / 2;
    proxy.add(bar);
    g.add(proxy);
    state.markerProxies.push({ kind: 'pulse', index: i, proxy });
  });

  // 牵引光束发射点：蓝色发光球，点击选中/拖动或点击舰体重新放置
  if (state.def.tractor) {
    const proxy = new THREE.Group();
    proxy.position.fromArray(state.def.tractor.emitter);
    const r = Math.max(3, state.def.length_m * 0.012);
    const ball = solidMarker({ kind: 'tractor', index: 0 },
      new THREE.SphereGeometry(r, 20, 14), state.def.tractor.color || '#4db8ff',
      new THREE.Vector3());
    const halo = markerMesh({ kind: 'tractor', index: 0 },
      new THREE.SphereGeometry(r * 1.9, 16, 12),
      new THREE.MeshBasicMaterial({ color: 0x4db8ff, transparent: true, opacity: 0.16, depthWrite: false }),
      new THREE.Vector3());
    proxy.add(ball, halo);
    g.add(proxy);
    state.markerProxies.push({ kind: 'tractor', index: 0, proxy });
  }

  refreshSelectables();
  applyPageVisibility();
}

function buildBow() {
  if (state.bowGroup) { scene.remove(state.bowGroup); disposeObject(state.bowGroup); }
  const g = new THREE.Group();
  state.bowGroup = g;
  const len = Math.max(100, state.def.length_m * 0.45);
  const arrow = new THREE.ArrowHelper(new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, 0, 0), len, 0x22c55e, len * 0.08, len * 0.05);
  g.add(arrow);
  const axes = new THREE.AxesHelper(Math.max(80, state.def.length_m * 0.22));
  g.add(axes);
  const stern = new THREE.Mesh(
    new THREE.SphereGeometry(Math.max(4, state.def.length_m * 0.012), 10, 8),
    new THREE.MeshBasicMaterial({ color: 0xef4444 }),
  );
  stern.position.set(0, 0, -state.def.length_m * 0.5);
  g.add(stern);
  scene.add(g);
  applyPageVisibility();
}

/* ---------------------------------------------------------------- 地面朝向标注：哪边是船头 / 哪边是上 */
function makeLabelSprite(text, color, worldHeight) {
  const font = '700 44px -apple-system, "SF Pro Text", "PingFang SC", sans-serif';
  const probe = document.createElement('canvas').getContext('2d');
  probe.font = font;
  const w = Math.ceil(probe.measureText(text).width) + 52;
  const h = 76;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d');
  g.font = font;
  g.textBaseline = 'middle';
  g.fillStyle = 'rgba(255,255,255,0.94)';
  g.strokeStyle = color;
  g.lineWidth = 3;
  g.beginPath();
  g.roundRect(2, 2, w - 4, h - 4, 14);
  g.fill();
  g.stroke();
  g.fillStyle = color;
  g.fillText(text, 26, h / 2);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false, depthTest: false }));
  sp.scale.set((w / h) * worldHeight, worldHeight, 1);
  sp.renderOrder = 60;
  return sp;
}

function buildNavLabels() {
  if (state.navGroup) { scene.remove(state.navGroup); disposeObject(state.navGroup); state.navGroup = null; }
  if (!state.def) return;
  const len = Math.max(80, state.def.length_m || 641);
  const gy = grid.position.y;
  const g = new THREE.Group();
  g.name = 'navLabels';
  state.navGroup = g;

  // 船头方向：地面上的绿色条带 + 箭头
  const stripW = Math.max(4, len * 0.022);
  const stripLen = len * 0.42;
  const strip = new THREE.Mesh(
    new THREE.PlaneGeometry(stripW, stripLen),
    new THREE.MeshBasicMaterial({ color: 0x22c55e, transparent: true, opacity: 0.5, depthWrite: false }),
  );
  strip.rotation.x = -Math.PI / 2;
  strip.position.set(0, gy + 0.6, len * 0.12 + stripLen / 2);
  g.add(strip);
  const tip = new THREE.Mesh(
    new THREE.ConeGeometry(stripW * 1.7, len * 0.09, 4),
    new THREE.MeshBasicMaterial({ color: 0x22c55e, transparent: true, opacity: 0.7, depthWrite: false }),
  );
  tip.rotation.x = Math.PI / 2;
  tip.position.set(0, gy + 0.6, len * 0.12 + stripLen + len * 0.045);
  g.add(tip);

  const headLabel = makeLabelSprite(L('船头 +Z', 'Bow +Z'), '#16a34a', len * 0.055);
  headLabel.position.set(0, gy + len * 0.075, len * 0.12 + stripLen + len * 0.16);
  g.add(headLabel);
  const sternLabel = makeLabelSprite(L('船尾 −Z', 'Stern −Z'), '#64748b', len * 0.04);
  sternLabel.position.set(0, gy + len * 0.05, -len * 0.66);
  g.add(sternLabel);
  const portLabel = makeLabelSprite(L('+X 右舷', '+X Starboard'), '#64748b', len * 0.04);
  portLabel.position.set(len * 0.7, gy + len * 0.05, 0);
  g.add(portLabel);

  // 上方 +Y / -Y：竖直箭头放在舰体左后方，避开舰体；上下颠倒时箭头朝下指
  const upLen = Math.max(80, len * 0.38);
  const upX = -len * 0.52;
  const upZ = -len * 0.44;
  const flipped = state.def.orientation?.up === '-Y';
  const upArrow = new THREE.ArrowHelper(
    new THREE.Vector3(0, flipped ? -1 : 1, 0),
    new THREE.Vector3(upX, flipped ? gy + upLen : gy, upZ),
    upLen, 0x3b82f6, upLen * 0.12, upLen * 0.07,
  );
  g.add(upArrow);
  const upLabel = makeLabelSprite(
    flipped ? L('上方 -Y（颠倒）', 'Up -Y (flipped)') : L('上方 +Y', 'Up +Y'),
    '#2563eb', len * 0.045,
  );
  upLabel.position.set(upX, gy + upLen + len * 0.055, upZ);
  g.add(upLabel);

  scene.add(g);
}

/* ---------------------------------------------------------------- 整船旋转（全选飞船，90° 吸附） */
function snapQuat90(q) {
  const H = Math.PI / 2;
  const e = new THREE.Euler().setFromQuaternion(q, 'XYZ');
  return new THREE.Quaternion().setFromEuler(new THREE.Euler(
    Math.round(e.x / H) * H,
    Math.round(e.y / H) * H,
    Math.round(e.z / H) * H,
    'XYZ',
  ));
}

/** 把整船旋转烘焙进 ship.json：模型朝向累积，所有标记坐标一起转 */
function rotateShipDef(q) {
  const d = state.def;
  const v = new THREE.Vector3();
  const rotPos = (arr, digits = 1) => {
    v.fromArray(arr).applyQuaternion(q);
    arr[0] = round(v.x, digits); arr[1] = round(v.y, digits); arr[2] = round(v.z, digits);
  };
  const qOld = new THREE.Quaternion().setFromEuler(new THREE.Euler(...d.model_rotation_deg.map((x) => x * D2R), 'XYZ'));
  const qNew = q.clone().multiply(qOld);
  const em = new THREE.Euler().setFromQuaternion(qNew, 'XYZ');
  d.model_rotation_deg = [round(em.x * R2D, 2), round(em.y * R2D, 2), round(em.z * R2D, 2)];

  if (d.tractor?.emitter) rotPos(d.tractor.emitter);
  for (const n of d.warp.nacelles) rotPos(n.position);
  for (const l of d.torpedo.launchers) {
    rotPos(l.position);
    v.fromArray(l.direction).applyQuaternion(q).normalize();
    l.direction = [round(v.x, 3), round(v.y, 3), round(v.z, 3)];
  }
  for (const p of d.dockingPorts ?? []) {
    rotPos(p.position);
    v.fromArray(p.direction).applyQuaternion(q).normalize();
    p.direction = [round(v.x, 3), round(v.y, 3), round(v.z, 3)];
  }
  // 附加模型（机库等）：位置跟着转，朝向左乘整船旋转（自身缩放轴不变）
  for (const a of d.attachments ?? []) {
    rotPos(a.position);
    const qa = new THREE.Quaternion().setFromEuler(new THREE.Euler(
      a.rotation_deg[0] * D2R, a.rotation_deg[1] * D2R, a.rotation_deg[2] * D2R, 'XYZ',
    ));
    const ea = new THREE.Euler().setFromQuaternion(q.clone().multiply(qa), 'XYZ');
    a.rotation_deg = [round(ea.x * R2D, 2), round(ea.y * R2D, 2), round(ea.z * R2D, 2)];
  }

  const ring = d.phaser.ring;
  rotPos(ring.center);
  const qr = new THREE.Quaternion().setFromEuler(new THREE.Euler(...ring.rotation_deg.map((x) => x * D2R), 'XYZ'));
  const er = new THREE.Euler().setFromQuaternion(q.clone().multiply(qr), 'XYZ');
  ring.rotation_deg = [round(er.x * R2D, 2), round(er.y * R2D, 2), round(er.z * R2D, 2)];

  const sh = d.shield;
  rotPos(sh.center);
  const m = new THREE.Matrix4().makeRotationFromQuaternion(q);
  const permute = (r) => [0, 1, 2].map((i) => Math.max(1, round(
    Math.abs(m.elements[i]) * r[0] + Math.abs(m.elements[4 + i]) * r[1] + Math.abs(m.elements[8 + i]) * r[2], 1,
  )));
  sh.radius = permute(sh.radius);

  for (const c of d.colliders ?? []) {
    if (c.type === 'obb') {
      rotPos(c.center);
      if (Array.isArray(c.halfExtents)) c.halfExtents = permute(c.halfExtents);
    } else {
      if (Array.isArray(c.a)) rotPos(c.a);
      if (Array.isArray(c.b)) rotPos(c.b);
    }
  }
}

/** 自动默认牵引发射点：从舰体下方往上打网格射线，取靠近水平/长度中心、贴着下表面的第一个命中点 */
const _autoTractorRC = new THREE.Raycaster();
function computeAutoTractorSurfacePoint() {
  if (!state.def || !state.pickMeshes?.length || state.bbox.isEmpty()) return null;
  state.modelGroup?.updateMatrixWorld(true);
  const b = state.bbox;
  const c = b.getCenter(new THREE.Vector3());
  const w = Math.max(1e-3, b.max.x - b.min.x);
  const h = Math.max(1e-3, b.max.y - b.min.y);
  const l = Math.max(1e-3, b.max.z - b.min.z);
  const margin = Math.max(1, h * 0.25 + Math.max(w, l) * 0.05);
  _autoTractorRC.far = h + margin * 2 + Math.max(w, l);
  let best = null;
  let bestScore = Infinity;
  const dzList = [0, 0.05, -0.05, 0.1, -0.1, 0.16, -0.16, 0.22, -0.22];
  const dxList = [0, 0.05, -0.05, 0.1, -0.1];
  for (const dz of dzList) {
    for (const dx of dxList) {
      const x = c.x + dx * w;
      const z = c.z + dz * l;
      _autoTractorRC.set(new THREE.Vector3(x, b.min.y - margin, z), new THREE.Vector3(0, 1, 0));
      const hits = _autoTractorRC.intersectObjects(state.pickMeshes, false);
      if (!hits.length) continue;
      const p = hits[0].point;
      const score = Math.hypot(p.x - c.x, p.z - c.z) + Math.abs(p.y - c.y) * 0.03;
      if (score < bestScore) {
        bestScore = score;
        best = p.clone();
      }
    }
  }
  if (!best) return [round(c.x, 2), round(b.min.y, 2), round(c.z, 2)];
  return [round(best.x, 2), round(best.y, 2), round(best.z, 2)];
}

function rebuildBBox() {
  if (!state.modelGroup) return;
  state.modelGroup.updateMatrixWorld(true);
  const b = new THREE.Box3();
  for (const m of state.pickMeshes) b.expandByObject(m);
  if (!b.isEmpty()) state.bbox.copy(b);
}

function commitWholeShip(qOverride = null) {
  const q = snapQuat90(qOverride ?? state.pivot.quaternion);
  state.pivot.quaternion.identity();
  state.shipRoot.quaternion.identity();
  if (Math.abs(q.w) > 0.999999 || !state.def) { updateProperties(); return; }
  rotateShipDef(q);
  const rot = state.modelGroup?.getObjectByName('modelRot');
  if (rot) {
    const mr = state.def.model_rotation_deg;
    rot.quaternion.setFromEuler(new THREE.Euler(mr[0] * D2R, mr[1] * D2R, mr[2] * D2R, 'XYZ'));
  }
  state.hullField = undefined;   // 舰体已转，表面高度场要重建
  rebuildBBox();
  refreshAttachTransforms();
  buildMarkers();
  buildRing();
  buildShield();
  buildBow();
  updateProperties();
  markDirty();
  setStatus(L(
    '整船已旋转（90° 吸附）：模型与相位环/鱼雷点/曲速灯/护盾一起转，保存类文件夹后生效',
    'Whole ship rotated (snapped to 90°): model, phaser ring, torpedo points, warp lights and shield all rotate; save the class folder to apply',
  ));
}

function setWholeShipMode(on) {
  if (on && !state.def) { setStatus(L('先选择或创建一艘飞船，再进行整船旋转', 'Pick or create a ship first, then rotate the whole ship'), false); return; }
  state.wholeShip = !!on;
  $('btn-whole-ship')?.classList.toggle('on', state.wholeShip);
  if (state.wholeShip) {
    selectSel(null);
    tc.attach(state.pivot);
    tc.setMode('rotate');
    tc.setRotationSnap(Math.PI / 2);
    tc.setSpace('world');
    tc.showX = true;
    tc.showY = true;
    tc.showZ = true;
    setStatus(L(
      '整船旋转：拖动圆环（自动吸附 90°）；松手后模型和全部已标好的东西一起转',
      'Whole-ship rotate: drag the ring (snaps to 90°); on release the model and every placed marker rotate together',
    ));
  } else {
    commitWholeShip();
    tc.detach();
    setStatus(L('已退出整船旋转', 'Exited whole-ship rotation'));
  }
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
  for (const key of ['ringMesh', 'ringXray', 'ringHalo']) {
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
  const ringCol = new THREE.Color(r.color);
  const mesh = new THREE.Mesh(
    ringGeometry(r),
    new THREE.MeshStandardMaterial({
      color: ringCol, roughness: 0.35, metalness: 0.05,
      emissive: ringCol, emissiveIntensity: 0.2, side: THREE.DoubleSide,
    }),
  );
  mesh.userData.sel = { kind: 'ring', index: 0 };
  // 被舰体挡住的部分透出淡色轮廓，看清环在舰体前后的层次
  const xray = new THREE.Mesh(
    ringGeometry(r),
    new THREE.MeshBasicMaterial({
      color: ringCol, transparent: true, opacity: 0.3,
      depthWrite: false, depthFunc: THREE.GreaterDepth, side: THREE.DoubleSide,
    }),
  );
  xray.renderOrder = 3;
  xray.userData.sel = { kind: 'ring', index: 0 };
  const halo = new THREE.Mesh(
    ringHaloGeometry(r),
    new THREE.MeshBasicMaterial({
      color: ringCol, transparent: true, opacity: 0.18,
      depthWrite: false, side: THREE.DoubleSide,
    }),
  );
  halo.raycast = () => {};   // 光晕不参与拾取
  proxy.userData.ringMesh = mesh;
  proxy.userData.ringXray = xray;
  proxy.userData.ringHalo = halo;
  proxy.add(halo, xray, mesh);

  // 法线（本地 +Z）与角度零点（本地 +X）指示器
  const indMat = new THREE.MeshBasicMaterial({ color: 0x2563eb, depthTest: false });
  const normalCone = new THREE.Mesh(new THREE.ConeGeometry(0.035, 0.22, 12), indMat);
  normalCone.position.set(0, 0, 0.21);
  normalCone.rotation.x = Math.PI / 2;
  normalCone.userData.sel = { kind: 'ring', index: 0 };
  const zeroDot = new THREE.Mesh(new THREE.SphereGeometry(0.045, 12, 10), new THREE.MeshBasicMaterial({ color: 0xf59e0b, depthTest: false }));
  zeroDot.position.set(1, 0, 0);
  zeroDot.userData.sel = { kind: 'ring', index: 0 };
  proxy.add(normalCone, zeroDot);

  // 辅助体挂 shipRoot（不是 modelGroup）：modelGroup 只代表舰体本身，自动挖空只对它做布尔
  state.shipRoot.add(proxy);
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
      new THREE.LineBasicMaterial({ color: 0xf59e0b, transparent: true, opacity: 0.95, depthWrite: false }),
    );
    line.frustumCulled = false;
    g.add(line);
    return line;
  };
  state.ringPreviewUpper = mk();
  state.ringPreviewLower = mk();
  state.ringPreviewLower.material.color.set(0x3b82f6);
  state.shipRoot.add(g);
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
  const solid = new THREE.Mesh(geo, new THREE.MeshPhongMaterial({
    color: new THREE.Color(s.color), transparent: true, opacity: 0.13,
    shininess: 90, specular: 0xffffff, depthWrite: false, side: THREE.FrontSide,
  }));
  solid.userData.sel = { kind: 'shield', index: 0 };
  const wire = new THREE.Mesh(new THREE.SphereGeometry(1, 24, 16), new THREE.MeshBasicMaterial({
    color: new THREE.Color(s.color), wireframe: true, transparent: true, opacity: 0.16, depthWrite: false,
  }));
  wire.userData.sel = { kind: 'shield', index: 0 };
  proxy.add(solid, wire);
  state.shieldProxy = proxy;
  state.shipRoot.add(proxy);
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
  addFrom(state.interiorCamGroup);
  if (state.attachCarveHelper?.handle) addFrom(state.attachCarveHelper.handle);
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
  if (sel.kind === 'interior') return state.interiorGroup;
  if (sel.kind === 'interiorCam') return state.interiorCamGroup?.children[sel.index] ?? null;
  if (sel.kind === 'attach') return state.attachList[sel.index] ?? null;
  if (sel.kind === 'attachCarveDir') {
    const h = state.attachCarveHelper;
    return h && h.index === sel.index ? h.handle : null;
  }
  return state.markerProxies.find((m) => m.kind === sel.kind && m.index === sel.index)?.proxy ?? null;
}

function selectSel(sel) {
  if (state.wholeShip && sel) setWholeShipMode(false);
  state.selected = sel ? { ...sel } : null;
  syncAttachCarveHelper();     // 附件推子手柄/柱体预览跟着当前选中重建（要在取代理之前）
  const proxy = proxyForSel(sel);
  if (!proxy) { tc.detach(); updateProperties(); return; }
  tc.attach(proxy);
  configureTC();
  updateProperties();
}

function configureTC() {
  if (state.wholeShip) return;
  if (!state.selected) return;
  const kind = state.selected.kind;
  let mode = state.gizmo;
  if (kind === 'warp' || kind === 'torpedo' || kind === 'emitter' || kind === 'pulse' || kind === 'tractor' || (kind === 'dock' && mode === 'scale')) mode = 'translate';
  if (kind === 'shield' && mode === 'rotate') mode = 'translate';
  if (kind === 'interiorCam' || kind === 'attachCarveDir') mode = 'translate';   // 只拖位置：相机用 yaw/pitch，推子手柄用拖动方向
  tc.setMode(mode);
  tc.setRotationSnap(null);
  tc.setSpace((kind === 'ring' || kind === 'dock') && mode === 'rotate' ? 'local' : 'world');
  tc.showX = true;
  tc.showY = true;
  tc.showZ = true;
  // 内饰模型是按舰体局部坐标摆放的，手柄用世界轴即可（shipRoot 在编辑时是单位变换）
  if (kind === 'interior' || kind === 'attach' || kind === 'attachCarveDir') tc.setSpace('world');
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
  } else if (sel.kind === 'dock') {
    const p = state.def.dockingPorts?.[sel.index];
    const mp = state.markerProxies.find((m) => m.kind === 'dock' && m.index === sel.index);
    if (!p || !mp) return;
    p.position = [round(mp.proxy.position.x, 2), round(mp.proxy.position.y, 2), round(mp.proxy.position.z, 2)];
    const dir = new THREE.Vector3(0, 0, 1).applyQuaternion(mp.proxy.quaternion).normalize();
    p.direction = [round(dir.x, 3), round(dir.y, 3), round(dir.z, 3)];
  } else if (sel.kind === 'emitter') {
    const mp = state.markerProxies.find((m) => m.kind === 'emitter' && m.index === sel.index);
    if (!mp) return;
    state.def.phaser.emitters[sel.index] = [
      round(mp.proxy.position.x, 2), round(mp.proxy.position.y, 2), round(mp.proxy.position.z, 2),
    ];
  } else if (sel.kind === 'pulse') {
    const mp = state.markerProxies.find((m) => m.kind === 'pulse' && m.index === sel.index);
    if (!mp) return;
    state.def.pulse.pairs[sel.index].position = [
      round(mp.proxy.position.x, 2), round(mp.proxy.position.y, 2), round(mp.proxy.position.z, 2),
    ];
  } else if (sel.kind === 'tractor') {
    const mp = state.markerProxies.find((m) => m.kind === 'tractor' && m.index === 0);
    if (!mp || !state.def.tractor) return;
    state.def.tractor.emitter = [
      round(mp.proxy.position.x, 2), round(mp.proxy.position.y, 2), round(mp.proxy.position.z, 2),
    ];
    state.def.tractor.auto = false;
    syncTractorFields();
  } else if (sel.kind === 'interior') {
    const g = state.interiorGroup;
    if (!g) return;
    const it = state.def.interior;
    it.position = [round(g.position.x, 3), round(g.position.y, 3), round(g.position.z, 3)];
    it.rotation_deg = [round(g.rotation.x * R2D, 3), round(g.rotation.y * R2D, 3), round(g.rotation.z * R2D, 3)];
    const eff = interiorScale(state.def);
    const ns = Math.max(0.001, round(Math.abs(g.scale.x), 5));
    // autoFit 开着时 g.scale 是自动归一化的值：只有用户真的拖了缩放手柄（明显偏离自动值）才切回手动 scale
    if (it.autoFit !== false && Math.abs(ns - eff) > Math.max(1e-4, eff * 0.005)) {
      it.autoFit = false;
      clearInteriorFit(state.def);
      it.scale = ns;
    } else if (it.autoFit === false) {
      it.scale = ns;
    }
  } else if (sel.kind === 'attachCarveDir') {
    const h = state.attachCarveHelper;
    const a = state.def?.attachments?.[sel.index];
    if (!h || !a || !h.handle) return;
    if (!a.carve) a.carve = { enabled: false, dir: [0, 0, 1], length_m: 3000, padding_m: 0 };
    const d = h.handle.position.clone().sub(h.center);
    if (d.lengthSq() < 1e-10) return;
    d.normalize();
    a.carve.dir = [round(d.x, 4), round(d.y, 4), round(d.z, 4)];
    updateAttachCarvePreview(h, a);
    markDirty();
  } else if (sel.kind === 'interiorCam') {
    const p = state.interiorCamGroup?.children[sel.index];
    const c = state.def?.interior?.cameras?.[sel.index];
    if (!p || !c) return;
    // 标记拖的是舰体局部坐标（米）；camera.position 存的是相对内饰模型局部坐标（source='model' 时
    // interiorMatrix 含 autoFit 缩放/摆放，非单位变换），必须用 interiorMatrix 的逆矩阵换算回去，
    // 否则拖完保存的位置和预览/游戏里看到的位置对不上（自带内饰是单位矩阵，不受影响）
    const m = new THREE.Matrix4().copy(interiorMatrix(state.def));
    if (m.determinant() !== 0) m.invert();
    const local = p.position.clone().applyMatrix4(m);
    c.position = [round(local.x, 3), round(local.y, 3), round(local.z, 3)];
    syncInteriorCameraAlias();
    markDirty();
    renderInteriorCamFields();
  } else if (sel.kind === 'attach') {
    const g = state.attachList[sel.index];
    const a = state.def.attachments?.[sel.index];
    if (!g || !a) return;
    a.position = [round(g.position.x, 3), round(g.position.y, 3), round(g.position.z, 3)];
    a.rotation_deg = [round(g.rotation.x * R2D, 3), round(g.rotation.y * R2D, 3), round(g.rotation.z * R2D, 3)];
    // 缩放手柄可能把轴拖过零点变成负数：夹到正数并写回，避免模型镜像翻转
    a.scale = [
      clamp(Math.abs(g.scale.x), 1e-4, 1e6),
      clamp(Math.abs(g.scale.y), 1e-4, 1e6),
      clamp(Math.abs(g.scale.z), 1e-4, 1e6),
    ];
    g.scale.set(a.scale[0], a.scale[1], a.scale[2]);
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
  ship: {
    title: ['飞船类与舰体', 'Ship Class & Hull'],
    sub: ['导入自己的模型制作新飞船；选择已有类只是复查/修改参数。', 'Import your own model to build a new ship; picking an existing class only reviews/edits its parameters.'],
    mode: 'view',
  },
  instance: {
    title: ['同级舰实例', 'Sister-Ship Instances'],
    sub: ['同一类下的每一艘：名字、轨道、单舰武器覆盖。敌/友在场景编辑器里逐艘部署时指定。', 'Each ship of this class: name, orbit and per-ship weapon overrides. Friendly/enemy is chosen per deployment in the Scene Editor.'],
    mode: 'view',
  },
  interior: {
    title: ['舰桥内饰 / 室内视角', 'Bridge Interior / Interior View'],
    sub: ['导入第一人称内饰，摆到舰体上并设好预设相机；游戏里按 I 切室内、室内按 G 循环切换预设相机。', 'Import a first-person interior, place it on the hull and set up preset cameras; press I in game for interior view, G inside to cycle presets.'],
    mode: 'view',
    kind: 'interior',
  },
  attach: {
    title: ['附加模型（机库等）', 'Attached Models (Hangars…)'],
    sub: ['导入别的模型绑到这艘船上：拖动手柄摆好相对位置、角度和大小，进游戏后与飞船一起完整显示。', 'Import other models onto this ship: drag the gizmo to set their position, rotation and size relative to the hull; they render together with the ship in game.'],
    mode: 'view',
    kind: 'attach',
  },
  warp: {
    title: ['曲速灯', 'Warp Lights'],
    sub: ['曲速开始那一下闪的发光点，位置手动标。', 'Glowing points that flash when warp engages; mark their positions by hand.'],
    mode: 'warp',
    kind: 'warp',
  },
  ring: {
    title: ['相位发射', 'Phaser Emitters'],
    sub: ['相位炮发射方式：圆环阵列，或逐点/阵列发射点。两种都可在下面切换。', 'Phaser firing mode: a ring array, or point/array emitters. Switch between them below.'],
    mode: 'ring',
    kind: 'ring',
  },
  torpedo: {
    title: ['鱼雷点', 'Torpedo Tubes'],
    sub: ['光子鱼雷的发射点。', 'Launch points for photon torpedoes.'],
    mode: 'torpedo',
    kind: 'torpedo',
  },
  shield: {
    title: ['护盾', 'Shield'],
    sub: ['护盾椭球的大小与位置。', 'Size and position of the shield ellipsoid.'],
    mode: 'shield',
    kind: 'shield',
  },
  dock: {
    title: ['对接口', 'Docking Ports'],
    sub: ['可停靠的接口位置与朝外方向。编辑器里两个短圆柱：粗=舰体侧，细=对接面；游戏中不可见。', 'Dockable port positions and outward directions. Shown in the editor as two short cylinders: thick = hull side, thin = docking face; invisible in game.'],
    mode: 'dock',
    kind: 'dock',
  },
  phaser: {
    title: ['相位炮', 'Phasers'],
    sub: ['相位炮的类级参数与颜色。', 'Class-level phaser parameters and color.'],
    mode: 'view',
  },
  torpedoParams: {
    title: ['鱼雷', 'Torpedoes'],
    sub: ['鱼雷的类级参数与颜色。', 'Class-level torpedo parameters and color.'],
    mode: 'view',
  },
  pulseParams: {
    title: ['脉冲炮', 'Pulse Cannons'],
    sub: ['Q 键一轮前向点射：成对发射口、颜色与命中参数。', 'Q fires a forward burst: paired emitters, color and impact parameters.'],
    mode: 'pulse',
    kind: 'pulse',
  },
  tractor: {
    title: ['牵引光束', 'Tractor Beam'],
    sub: ['牵引光束发射点（点击舰体设置）、颜色与音量；默认蓝色，音效在“音频”页选择。', 'Tractor beam emitter (click the hull to place), colour and volume; blue by default, sound is picked on the Audio page.'],
    mode: 'tractor',
    kind: 'tractor',
  },
  audio: {
    title: ['音频', 'Audio'],
    sub: ['这一类飞船用的音效。', 'Sound effects used by this ship class.'],
    mode: 'view',
  },
  lighting: {
    title: ['光照（单舰特调）', 'Per-Ship Lighting'],
    sub: ['只列单舰相关的材质/发光参数；不勾选跟随场景布光，勾选后这艘船固定用自己的值。', 'Only per-ship material / glow parameters; unchecked follows the scene look, checked locks this ship to its own value.'],
    mode: 'view',
  },
};

/** 3D 视口只显示当前这一页要编辑的辅助物体，其余的收起来，避免全叠在舰体上 */
function applyPageVisibility() {
  const page = state.page;
  const show = { warp: page === 'warp', torpedo: page === 'torpedo', ring: page === 'ring', emitter: page === 'ring', shield: page === 'shield', dock: page === 'dock', pulse: page === 'pulseParams', tractor: page === 'tractor' };
  for (const mp of state.markerProxies ?? []) mp.proxy.visible = !!show[mp.kind];
  const ringMode = state.def?.phaser?.emitter_mode !== 'points';
  if (state.ringProxy) state.ringProxy.visible = show.ring && ringMode;
  if (state.ringPreviewGroup) state.ringPreviewGroup.visible = show.ring && ringMode;
  if (state.shieldProxy) state.shieldProxy.visible = show.shield;
  if (state.bowGroup) state.bowGroup.visible = page === 'ship';
  if (state.interiorGroup) state.interiorGroup.visible = page === 'interior';
  if (state.interiorCamGroup) state.interiorCamGroup.visible = page === 'interior';
  // 附加模型：船体总览/附加模型/光照页显示（只显示“一直显示”的）；内饰页按室内视角显示（全部显示）
  // 其余标点页收起来免得挡视线
  if (state.attachGroup) {
    state.attachGroup.visible = page === 'ship' || page === 'attach' || page === 'lighting' || page === 'interior';
    // 编辑器里附加模型始终显示（即使配置为“仅室内视角”——那个只在游戏里生效），方便摆放和调整
    for (const g of state.attachGroup.children) g.visible = true;
  }
  if (state.attachCarveHelper) state.attachCarveHelper.group.visible = page === 'attach';
  refreshHullVisibility();
}

function setPage(page) {
  if (!PAGES[page]) page = 'ship';
  if (state.wholeShip) setWholeShipMode(false);
  if (!state.def && page !== 'ship') {
    setStatus(L('先创建或选择一艘飞船，再进入这些页面', 'Create or pick a ship first, then open these pages'), false);
    page = 'ship';
  }
  state.page = page;
  const meta = PAGES[page];
  for (const b of $('ed-nav').querySelectorAll('button[data-page]')) {
    b.classList.toggle('on', b.dataset.page === page);
  }
  for (const s of document.querySelectorAll('#ed-right .page')) {
    s.classList.toggle('on', s.dataset.page === page);
  }
  $('page-title').textContent = L(meta.title[0], meta.title[1]);
  $('page-sub').textContent = L(meta.sub[0], meta.sub[1]);
  state.mode = meta.mode;
  if (ghost) ghost.visible = false;
  renderer.domElement.style.cursor = 'default';
  applyPageVisibility();
  rebuildRingProjection();
  // 选中对象只保留本页那一类；环和护盾只有一份，进入页面直接选中
  if (meta.kind === 'ring' || meta.kind === 'shield') selectSel({ kind: meta.kind, index: 0 });
  else if (meta.kind === 'interior') {
    // 内饰页默认选中当前预设相机（手柄直接可用）；要摆整体内饰模型点「选中内饰模型」
    if (interiorCamList().length) {
      activeInteriorCam();
      selectSel({ kind: 'interiorCam', index: state.interiorCamIdx });
    } else selectSel(state.interiorGroup ? { kind: 'interior', index: 0 } : null);
  }
  else if (meta.kind === 'attach' && state.selected?.kind !== 'attach') {
    // 进附加模型页：有模型就直接选中第一个，手柄立刻可用
    selectSel(state.def?.attachments?.length ? { kind: 'attach', index: 0 } : null);
  } else selectSel(state.selected?.kind === meta.kind ? state.selected : null);
  if (page === 'interior') {
    syncInteriorFields();
    // 进页时按当前配置重新挖一次，直接看到“向前视线是否通”
    if (state.interiorGroup) applyCarve();
    else refreshHullVisibility();
  }
  if (page === 'attach') {
    setStatus(L(
      '附加模型：点“导入模型…”添加机库等外部模型，用手柄摆好位置 / 角度 / 大小，保存类文件夹后进游戏生效',
      'Attached models: click "Import Model…" to add a hangar or any other model, place / rotate / scale it with the gizmo, then save the class folder',
    ));
  }
  if (page === 'lighting') {
    syncLightingFields();
    applyLightingPreview();
  }
  renderMarkerLists();
}

function renderMarkerLists() {
  const warp = state.def?.warp.nacelles ?? [];
  const torp = state.def?.torpedo.launchers ?? [];
  const dock = state.def?.dockingPorts ?? [];
  const emit = state.def?.phaser.emitters ?? [];
  const pairs = state.def?.pulse?.pairs ?? [];
  const atts = state.def?.attachments ?? [];
  $('warp-count').textContent = String(warp.length);
  $('torp-count').textContent = String(torp.length);
  if ($('dock-count')) $('dock-count').textContent = String(dock.length);
  if ($('emitter-count-label')) $('emitter-count-label').textContent = String(emit.length);
  if ($('pulse-count')) $('pulse-count').textContent = String(pairs.length);
  if ($('at-count')) $('at-count').textContent = String(atts.length);
  const fill = (boxId, kind, n, label = (i) => `#${i + 1}`) => {
    const box = $(boxId);
    if (!box) return;
    box.innerHTML = '';
    if (!n) {
      box.innerHTML = '<span class="hint tight">' + L('还没有', 'None yet') + '</span>';
      return;
    }
    for (let i = 0; i < n; i++) {
      const b = document.createElement('button');
      b.textContent = label(i);
      b.classList.toggle('on', state.selected?.kind === kind && state.selected.index === i);
      b.addEventListener('click', () => selectSel({ kind, index: i }));
      box.appendChild(b);
    }
  };
  fill('warp-list', 'warp', warp.length);
  fill('torp-list', 'torpedo', torp.length);
  fill('dock-list', 'dock', dock.length, (i) => L(`${i + 1}号口`, `Port ${i + 1}`));
  fill('emitter-list', 'emitter', emit.length, (i) => L(`发射点 ${i + 1}`, `Emitter ${i + 1}`));
  fill('pulse-list', 'pulse', pairs.length, (i) => L(`第 ${i + 1} 对`, `Pair ${i + 1}`));
  fill('at-list', 'attach', atts.length, (i) => atts[i].name || `#${i + 1}`);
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

function addTextRow(parent, label, value, onCommit) {
  const row = document.createElement('div');
  row.className = 'prop-row';
  const l = document.createElement('label');
  l.textContent = label;
  const inp = document.createElement('input');
  inp.type = 'text';
  inp.value = String(value ?? '');
  inp.addEventListener('change', () => { onCommit(inp.value); markDirty(); });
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
  const kinds = meta.kind === 'ring' ? ['ring', 'emitter'] : (meta.kind === 'interior' ? ['interior', 'interiorCam'] : (meta.kind === 'attach' ? ['attach', 'attachCarveDir'] : [meta.kind]));
  const show = !!sel && kinds.includes(sel.kind);
  sec.classList.toggle('hidden', !show);
  body.innerHTML = '';
  if (!show) return;
  title.textContent = L(
    { warp: '曲速灯', torpedo: '鱼雷发射点', ring: '相位阵列环', emitter: '相位发射点', shield: '护盾椭球', dock: '对接口', pulse: '脉冲炮发射口对', tractor: '牵引光束发射点', interior: '舰桥内饰模型', interiorCam: '室内预设相机', attach: '附加模型', attachCarveDir: '附加模型 · 推子方向' }[sel.kind] ?? sel.kind,
    { warp: 'Warp Light', torpedo: 'Torpedo Tube', ring: 'Phaser Array Ring', emitter: 'Phaser Emitter', shield: 'Shield Ellipsoid', dock: 'Docking Port', pulse: 'Pulse Emitter Pair', tractor: 'Tractor Beam Emitter', interior: 'Bridge Interior Model', interiorCam: 'Interior Preset Camera', attach: 'Attached Model', attachCarveDir: 'Attachment · Push Direction' }[sel.kind] ?? sel.kind,
  );
  if (sel.kind === 'attach' || sel.kind === 'attachCarveDir') {
    const a = state.def.attachments[sel.index];
    if (!a) return;
    if (!a.carve) a.carve = { enabled: false, dir: [0, 0, 1], length_m: 3000, padding_m: 0 };
    addTextRow(body, L('名称', 'Name'), a.name, (v) => {
      a.name = v.trim() || a.name;
      renderMarkerLists();
    });
    addVecRow(body, L('位置 m', 'Position m'), a.position, () => syncAttachTransform(sel.index), 0.1);
    addVecRow(body, L('旋转°', 'Rotation°'), a.rotation_deg, () => syncAttachTransform(sel.index), 1);
    addVecRow(body, L('缩放', 'Scale'), a.scale, () => {
      a.scale = a.scale.map((v) => clamp(Math.abs(v), 1e-4, 1e6));
      syncAttachTransform(sel.index);
    }, 0.01);
    if (a.visibility !== 'interior') a.visibility = 'always';
    addBtnRow(body, [[
      a.visibility === 'interior'
        ? L('显示时机：仅室内视角（按 I）', 'Show: interior view only (I)')
        : L('显示时机：一直显示', 'Show: always'),
      () => {
        a.visibility = a.visibility === 'interior' ? 'always' : 'interior';
        for (const g of state.attachGroup?.children ?? []) {
          const gi = g.userData?.attachIndex;
          const aa = state.def?.attachments?.[gi];
          if (aa) g.userData.attachVisibility = aa.visibility === 'interior' ? 'interior' : 'always';
        }
        applyPageVisibility();
        markDirty();
        updateProperties();
        setStatus(a.visibility === 'interior'
          ? L('该附加模型只在室内视角（按 I）时显示', 'This attachment only shows in interior view (press I)')
          : L('该附加模型一直显示（室外/室内都显示）', 'This attachment is always shown (exterior and interior)'));
      },
      a.visibility === 'interior' ? 'primary' : '',
    ]]);
    // ---- 推子挖空：沿可调方向从附件推出柱体与舰体相减（截面宽度取该方向下附件自身投影宽度） ----
    const carveTouch = () => {
      const h = state.attachCarveHelper;
      if (h && h.index === sel.index) {
        updateAttachCarvePreview(h, a);
        const d = new THREE.Vector3().fromArray(a.carve.dir ?? [0, 0, 1]);
        if (d.lengthSq() < 1e-10) d.set(0, 0, 1);
        d.normalize();
        h.handle.position.copy(h.center).addScaledVector(d, h.arrowLen);
        h.handle.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), d);
      }
      applyCarve();
    };
    addBtnRow(body, [[
      a.carve.enabled
        ? L('推子挖空舰体：开', 'Hull carve (push-out): On')
        : L('推子挖空舰体：关', 'Hull carve (push-out): Off'),
      () => {
        a.carve.enabled = !a.carve.enabled;
        syncAttachCarveHelper();
        applyCarve();
        updateProperties();
        setStatus(a.carve.enabled
          ? L('已开启推子挖空：拖动 3D 里的橙色箭头手柄调整推进方向', 'Push-out carve on: drag the orange arrow handle in the 3D view to aim it')
          : L('已关闭该附加模型的推子挖空', 'Push-out carve off for this attachment'));
      },
      a.carve.enabled ? 'primary' : '',
    ]]);
    if (a.carve.enabled) {
      addVecRow(body, L('推进方向 X/Y/Z', 'Push dir X/Y/Z'), a.carve.dir, carveTouch, 0.1);
      addRow(body, L('推进长度 m', 'Push length m'), a.carve.length_m, (v) => { a.carve.length_m = Math.max(1, v); carveTouch(); }, 10);
      addRow(body, L('截面余量 m', 'Section padding m'), a.carve.padding_m, (v) => { a.carve.padding_m = Math.max(0, v); carveTouch(); }, 0.1);
      body.appendChild(document.createElement('div')).className = 'hint';
      body.lastChild.textContent = L(
        '推子挖空：从该附件沿「推进方向」推出柱体与舰体相减（舷窗/观察窗等）。截面宽度自动取该方向下附件模型自身的投影宽度，方向一变宽度跟着重新投出；3D 里点橙色箭头选中后用移动手柄直接拖方向。室内视角（游戏按 I）显示挖空后的舰体。',
        'Push-out carve: extrudes a prism from this attachment along the push direction and subtracts it from the hull (portholes / windows). Section width is auto-projected from the model itself at that angle; click the orange arrow and drag the move gizmo to aim it. In game the carved hull shows in interior view (I).',
      );
    }
    body.appendChild(document.createElement('div')).className = 'hint';
    body.lastChild.textContent = L(
      `文件：${a.model} · 位置/旋转/缩放都相对舰体局部坐标（+Z 船头，米）。模型已按包围盒中心对齐原点；缩放手柄中间的方块是等比缩放，三根轴可以单独拉某一维。显示时机：一直显示（默认，机库等室外部件）或仅室内视角（按 I 进室内才显示，如可走动的室内模块）。`,
      `File: ${a.model} · position / rotation / scale are all in hull-local coordinates (+Z bow, meters). The model is centered on its bounding box; the center cube of the scale gizmo scales uniformly, the three axes scale one dimension each. Show timing: always (default; hangars and other exterior parts) or interior view only (press I; e.g. walkable interior modules).`,
    );
    addBtnRow(body, [[L('删除', 'Delete'), () => {
      const removed = state.def.attachments.splice(sel.index, 1)[0];
      if (removed) state.attachPending.delete(removed);
      selectSel(null);
      void loadAttachments().then(() => { updateProperties(); markDirty(); });
      setStatus(L('已删除附加模型（保存类文件夹后才会从磁盘清理模型文件）', 'Attached model removed (its model file is cleaned from disk when you save the class folder)'));
    }, 'danger']]);
    return;
  } else if (sel.kind === 'interiorCam') {
    const list = interiorCamList();
    const c = list[sel.index];
    if (!c) return;
    const touchCam = () => { syncInteriorCameraAlias(); refreshInteriorCamPose(); renderInteriorCamFields(); markDirty(); };
    addVecRow(body, L('位置 m', 'Position m'), c.position, touchCam, 0.1);
    addRow(body, L('左右 yaw°', 'Yaw°'), c.yaw_deg, (v) => { c.yaw_deg = v; touchCam(); }, 1);
    addRow(body, L('上下 pitch°', 'Pitch°'), c.pitch_deg, (v) => { c.pitch_deg = v; touchCam(); }, 1);
    body.appendChild(document.createElement('div')).className = 'hint';
    body.lastChild.textContent = L(
      `预设相机 ${sel.index + 1}/${list.length}${sel.index === 0 ? '（默认：进室内先从这个开始）' : ''}。3D 视图里直接拖动相机标记改位置；方向键 / P、L 微调当前相机；游戏里室内按 G 循环切换预设。`,
      `Preset camera ${sel.index + 1}/${list.length}${sel.index === 0 ? ' (default: entering interior always starts here)' : ''}. Drag the camera marker in the 3D view to move it; arrow keys / P, L fine-tune the current camera; in game press G inside to cycle presets.`,
    );
    addBtnRow(body, [
      [L('设为当前', 'Make Current'), () => setActiveInteriorCam(sel.index), sel.index === state.interiorCamIdx ? 'primary' : ''],
      [L('添加相机', 'Add Camera'), () => addInteriorCamera()],
      [L('删除', 'Delete'), () => deleteInteriorCamera(), 'danger'],
    ]);
  } else if (sel.kind === 'interior') {
    const it = state.def.interior;
    addVecRow(body, L('位置', 'Position'), it.position, () => applyInteriorTransform());
    addVecRow(body, L('旋转°', 'Rotation°'), it.rotation_deg, () => applyInteriorTransform(), 1);
    addRow(body, L('缩放', 'Scale'), it.scale, (v) => {
      it.scale = Math.max(0.001, v);
      applyInteriorTransform();
    }, 0.01);
    body.appendChild(document.createElement('div')).className = 'hint';
    body.lastChild.textContent = L(
      '这块内饰整体按舰体局部坐标摆放：把座舱拖到舰体上该在的位置，再去上面调相机。改完点“重新计算”刷新挖空结果。',
      'The interior is placed in hull-local coordinates: drag the cockpit where it belongs on the hull, then tune the camera above. Click "Recalculate" to refresh the hull cutout.',
    );
    addBtnRow(body, [[L('重新计算挖空', 'Recalculate Cutout'), () => { applyCarve(); }, 'primary']]);
  } else if (sel.kind === 'emitter') {
    const mp = state.markerProxies.find((m) => m.kind === 'emitter' && m.index === sel.index);
    addVecRow(body, L('位置', 'Position'), state.def.phaser.emitters[sel.index], () => mp && mp.proxy.position.fromArray(state.def.phaser.emitters[sel.index]));
    body.appendChild(document.createElement('div')).className = 'hint';
    body.lastChild.textContent = L(
      `第 ${sel.index + 1} 号发射点 · 相位光束会从最朝向目标的发射点射出；发射方式需为“发射点 / 阵列”。`,
      `Emitter ${sel.index + 1} · the beam fires from whichever emitter points most directly at the target; firing mode must be "Emitters / Array".`,
    );
    addBtnRow(body, [[L('删除', 'Delete'), () => {
      state.def.phaser.emitters.splice(sel.index, 1);
      selectSel(null);
      buildMarkers();
      updateProperties();
      markDirty();
    }, 'danger']]);
  } else if (sel.kind === 'tractor') {
    const mp = state.markerProxies.find((m) => m.kind === 'tractor' && m.index === 0);
    if (!state.def.tractor) return;
    addVecRow(body, L('发射点位置', 'Emitter Position'), state.def.tractor.emitter, () => {
      if (mp) mp.proxy.position.fromArray(state.def.tractor.emitter);
    }, 0.5);
    body.appendChild(document.createElement('div')).className = 'hint';
    body.lastChild.textContent = L(
      '光束从该点朝目标发射；也可以直接点击舰体表面重新放置，或拖动手柄微调。',
      'The beam fires from this point toward the target; click the hull surface to re-place it, or drag the gizmo to fine-tune.',
    );
  } else if (sel.kind === 'pulse') {
    const mp = state.markerProxies.find((m) => m.kind === 'pulse' && m.index === sel.index);
    const pair = state.def.pulse.pairs[sel.index];
    addVecRow(body, L('位置', 'Position'), pair.position, () => mp && mp.proxy.position.fromArray(pair.position));
    addRow(body, L('左右间距 m', 'L/R Spacing m'), state.def.pulse.spacing_m, (v) => {
      state.def.pulse.spacing_m = Math.max(0.02, v);
      syncPulseFields();
      buildMarkers();
      selectSel({ kind: 'pulse', index: sel.index });
    }, 0.1);
    body.appendChild(document.createElement('div')).className = 'hint';
    body.lastChild.textContent = L(
      `第 ${sel.index + 1} 对发射口：左右对称。间距在页面上方输入（米，无上限），改后两口水同时向内/外移动。`,
      `Emitter pair ${sel.index + 1}: left/right symmetric. Set the spacing at the top of the page (meters, no upper limit); both emitters move inward/outward together.`,
    );
    addBtnRow(body, [[L('删除', 'Delete'), () => {
      state.def.pulse.pairs.splice(sel.index, 1);
      selectSel(null);
      buildMarkers();
      updateProperties();
      markDirty();
    }, 'danger']]);
  } else if (sel.kind === 'ring') {
    const r = state.def.phaser.ring;
    const [rx, ry] = ringRadii(r.radius_m);
    addVecRow(body, L('中心', 'Center'), r.center, () => syncRingProxy());
    addRow(body, L('半径 X', 'Radius X'), rx, (v) => { r.radius_m = [Math.max(1, v), ringRadii(r.radius_m)[1]]; syncRingProxy(); });
    addRow(body, L('半径 Y', 'Radius Y'), ry, (v) => { r.radius_m = [ringRadii(r.radius_m)[0], Math.max(1, v)]; syncRingProxy(); });
    addRow(body, L('管径', 'Tube Diameter'), r.tube_m, (v) => { r.tube_m = Math.max(0.2, v); syncRingProxy(); }, 0.2);
    addVecRow(body, L('旋转°', 'Rotation°'), r.rotation_deg, () => syncRingProxy(), 1);
    body.appendChild(document.createElement('div')).className = 'hint';
    body.lastChild.textContent = L(
      '环躺在本地 XY 平面，法线是本地 +Z（蓝色锥），黄点是角度零点（本地 +X）。两个半径不等就是椭圆环；缩放手柄的 Z 方向没意义已隐藏。黄/蓝两条细线是把环竖直投影到舰体上、下表面得到的实际上/下发射环：运行时按目标方位自动选一条开火，打不到舰体的角度退回环原来的位置。',
      'The ring lies in the local XY plane with the normal along local +Z (blue cone); the yellow dot is angle zero (local +X). Unequal radii give an elliptical ring; the scale gizmo\'s Z axis is meaningless and hidden. The thin yellow/blue lines are the ring projected vertically onto the upper/lower hull surface: at runtime one of them fires depending on target bearing, and angles that cannot hit the hull fall back to the ring position.',
    );
  } else if (sel.kind === 'shield') {
    const s = state.def.shield;
    addVecRow(body, L('中心', 'Center'), s.center, () => {
      if (state.shieldProxy) state.shieldProxy.position.fromArray(s.center);
    });
    addVecRow(body, L('半径', 'Radius'), s.radius, () => {
      if (state.shieldProxy) state.shieldProxy.scale.fromArray(s.radius);
    });
    addBtnRow(body, [[L('按舰体自动生成椭球', 'Fit Ellipsoid to Hull'), () => {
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
      setStatus(L('护盾已按舰体包围盒自动生成椭球', 'Shield ellipsoid fitted to the hull bounding box'));
    }, 'primary']]);
  } else if (sel.kind === 'dock') {
    const p = state.def.dockingPorts[sel.index];
    const mp = state.markerProxies.find((m) => m.kind === 'dock' && m.index === sel.index);
    addVecRow(body, L('位置', 'Position'), p.position, () => mp && mp.proxy.position.fromArray(p.position));
    addVecRow(body, L('朝外方向', 'Outward Dir.'), p.direction, () => {
      if (!mp) return;
      const dir = new THREE.Vector3(...p.direction).normalize();
      mp.proxy.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), dir);
    }, 0.1);
    addRow(body, L('半径 m', 'Radius m'), p.radius_m ?? 8, (v) => {
      p.radius_m = Math.max(1, v);
      buildMarkers();
      selectSel({ kind: 'dock', index: sel.index });
    });
    body.appendChild(document.createElement('div')).className = 'hint';
    body.lastChild.textContent = L(
      `第 ${sel.index + 1} 号口 · 运行时不可见。粗圆柱朝向舰体（向内），细圆柱和绿锥朝向外面（对接面）。游戏中按 1号口、2号口… 自动编号。`,
      `Port ${sel.index + 1} · invisible at runtime. The thick cylinder points into the hull, the thin cylinder and green cone point outward (docking face). In game ports are auto-numbered 1, 2, …`,
    );
    addBtnRow(body, [[L('删除', 'Delete'), () => {
      state.def.dockingPorts.splice(sel.index, 1);
      selectSel(null);
      buildMarkers();
      updateProperties();
      markDirty();
    }, 'danger']]);
  } else if (sel.kind === 'warp') {
    const n = state.def.warp.nacelles[sel.index];
    const mp = state.markerProxies.find((m) => m.kind === 'warp' && m.index === sel.index);
    addVecRow(body, L('位置', 'Position'), n.position, () => mp && mp.proxy.position.fromArray(n.position));
    addRow(body, L('半径', 'Radius'), n.radius_m, (v) => {
      n.radius_m = Math.max(1, v);
      buildMarkers();
      selectSel({ kind: 'warp', index: sel.index });
    });
    addBtnRow(body, [[L('删除', 'Delete'), () => {
      state.def.warp.nacelles.splice(sel.index, 1);
      selectSel(null);
      buildMarkers();
      updateProperties();
      markDirty();
    }, 'danger']]);
  } else if (sel.kind === 'torpedo') {
    const l = state.def.torpedo.launchers[sel.index];
    const mp = state.markerProxies.find((m) => m.kind === 'torpedo' && m.index === sel.index);
    addVecRow(body, L('位置', 'Position'), l.position, () => mp && mp.proxy.position.fromArray(l.position));
    addVecRow(body, L('方向', 'Direction'), l.direction, () => {
      buildMarkers();
      selectSel({ kind: 'torpedo', index: sel.index });
    }, 0.1);
    addBtnRow(body, [[L('删除', 'Delete'), () => {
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
    new THREE.MeshBasicMaterial({ color: 0x22c55e, transparent: true, opacity: 0.55, depthTest: false }),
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

function setSurfacePick(on) {
  state.surfacePick = on;
  const b = $('ed-toggle-pick');
  if (b) {
    b.textContent = L(`表面取点：${on ? '开' : '关'}`, `Surface pick: ${on ? 'On' : 'Off'}`);
    b.classList.toggle('on', on);
  }
  if (!on && ghost) {
    ghost.visible = false;
    renderer.domElement.style.cursor = 'default';
  }
  setStatus(on
    ? L('表面取点已开启：鼠标指到舰体会出点，点击即放置', 'Surface pick on: hover the hull to see the point, click to place it')
    : L('表面取点已关闭：拖动只转视角，不会误放标记点', 'Surface pick off: dragging only orbits the view, no accidental markers'));
}

function setInteriorLights(on) {
  state.interiorLights = on;
  interiorLight.intensity = on ? 1.8 : 0;
  ambient.intensity = on ? 1.8 : 1.0;
  const b = $('ed-toggle-light');
  if (b) {
    b.textContent = L(`内部灯光：${on ? '开' : '关'}`, `Interior lights: ${on ? 'On' : 'Off'}`);
    b.classList.toggle('on', on);
  }
  setStatus(on
    ? L('内部灯光已开启：相机跟随补光，进舰体内部也能看清', 'Interior lights on: a camera-following fill light keeps the hull interior readable')
    : L('内部灯光已关闭', 'Interior lights off'));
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
    setStatus(L('已放置曲速灯标记点', 'Warp light marker placed'));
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
    setStatus(L('已放置鱼雷发射点（方向沿表面法线）', 'Torpedo tube placed (direction follows the surface normal)'));
  } else if (state.mode === 'dock') {
    const dir = [round(normal.x, 3), round(normal.y, 3), round(normal.z, 3)];
    if (Math.hypot(...dir) < 1e-6) dir[2] = 1;
    state.def.dockingPorts.push({
      position: [round(point.x, 1), round(point.y, 1), round(point.z, 1)],
      direction: dir,
      radius_m: Math.max(2, round(state.def.length_m * 0.015, 1)),
    });
    buildMarkers();
    selectSel({ kind: 'dock', index: state.def.dockingPorts.length - 1 });
    markDirty();
    setStatus(L(
      `已放置对接口（${state.def.dockingPorts.length}号口），方向沿表面法线`,
      `Docking port placed (port ${state.def.dockingPorts.length}), direction follows the surface normal`,
    ));
  } else if (state.mode === 'ring') {
    if (state.def.phaser.emitter_mode === 'points') {
      state.def.phaser.emitters.push([round(point.x, 1), round(point.y, 1), round(point.z, 1)]);
      buildMarkers();
      selectSel({ kind: 'emitter', index: state.def.phaser.emitters.length - 1 });
      markDirty();
      setStatus(L('已放置相位发射点（发射方式：发射点/阵列）', 'Phaser emitter placed (mode: emitters / array)'));
    } else {
      const r = state.def.phaser.ring;
      r.center = [round(point.x, 1), round(point.y, 1), round(point.z, 1)];
      buildRing();
      selectSel({ kind: 'ring', index: 0 });
      markDirty();
      setStatus(L('相位环中心已移到该处；用旋转/缩放手柄调整朝向与半径', 'Phaser ring center moved here; use the rotate/scale gizmo to adjust orientation and radius'));
    }
  } else if (state.mode === 'tractor') {
    state.def.tractor = state.def.tractor ?? {};
    state.def.tractor.emitter = [round(point.x, 1), round(point.y, 1), round(point.z, 1)];
    state.def.tractor.auto = false;   // 手动表面取点：不再跟随自动默认点
    buildMarkers();
    selectSel({ kind: 'tractor', index: 0 });
    syncTractorFields();
    markDirty();
    setStatus(L('牵引光束发射点已更新', 'Tractor beam emitter updated'));
  } else if (state.mode === 'pulse') {
    state.def.pulse.pairs.push({
      position: [round(point.x, 1), round(point.y, 1), round(point.z, 1)],
    });
    buildMarkers();
    selectSel({ kind: 'pulse', index: state.def.pulse.pairs.length - 1 });
    markDirty();
    setStatus(L(
      `已放置第 ${state.def.pulse.pairs.length} 对脉冲发射口（左右对称）`,
      `Pulse emitter pair ${state.def.pulse.pairs.length} placed (left/right symmetric)`,
    ));
  }
}

renderer.domElement.addEventListener('pointermove', (e) => {
  if (state.wholeShip || tc.dragging || tc.axis) return;
  if (!state.surfacePick) {
    if (ghost) ghost.visible = false;
    renderer.domElement.style.cursor = 'default';
    return;
  }
  if (state.mode === 'warp' || state.mode === 'torpedo' || state.mode === 'ring' || state.mode === 'dock' || state.mode === 'pulse' || state.mode === 'tractor') {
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
  if (state.wholeShip) return;                       // 整船旋转中：交给手柄
  if (state.page === 'attach') {
    // 先看有没有点到推子方向手柄（橙色箭头）；点到了就选中它直接拖方向
    const h = state.attachCarveHelper;
    if (h && h.group.visible && h.handle) {
      updateNdc(e);
      raycaster.setFromCamera(ndc, camera);
      const hits = raycaster.intersectObjects(h.handle.children, true);
      if (hits.length) { e.stopPropagation(); selectSel({ kind: 'attachCarveDir', index: h.index }); return; }
    }
    // 附加模型页：点到模型本体就选中它（手柄跟着换目标），点空白处仍然交给 OrbitControls 转视角
    const idx = pickAttachment(e);
    if (idx != null) { e.stopPropagation(); selectSel({ kind: 'attach', index: idx }); }
    return;
  }
  if (state.page === 'interior' && state.interiorCamGroup?.visible) {
    // 内饰页：点到预设相机标记就选中它（手柄跟着换目标），点空白处仍然交给 OrbitControls 转视角
    updateNdc(e);
    raycaster.setFromCamera(ndc, camera);
    const hits = raycaster.intersectObjects(state.interiorCamGroup.children, true);
    if (hits.length) {
      const sc = hits[0].object.userData?.sel;
      if (sc?.kind === 'interiorCam') {
        e.stopPropagation();
        if (sc.index !== state.interiorCamIdx) setActiveInteriorCam(sc.index, { select: false });
        selectSel({ kind: 'interiorCam', index: sc.index });
      }
    }
    return;
  }
  if (state.mode === 'view') return;                 // 这一页不标点：只转视角
  if (state.mode === 'shield') {
    const sel = pickSelectable(e, true);
    if (sel && sel.kind === 'shield') {
      e.stopPropagation();
      selectSel(sel);
    }
    return;
  }
  if (state.mode === 'dock') {
    // 先看有没有点到已有对接口；点空处才在舰体上放新的
    updateNdc(e);
    raycaster.setFromCamera(ndc, camera);
    const hits = raycaster.intersectObjects(
      state.selectables.filter((o) => o.userData.sel?.kind === 'dock'), false,
    );
    if (hits.length) {
      e.stopPropagation();
      selectSel({ kind: 'dock', index: hits[0].object.userData.sel.index });
      return;
    }
  }
  if (state.mode === 'tractor') {
    updateNdc(e);
    raycaster.setFromCamera(ndc, camera);
    const hits = raycaster.intersectObjects(
      state.selectables.filter((o) => o.userData.sel?.kind === 'tractor'), false,
    );
    if (hits.length) {
      e.stopPropagation();
      selectSel({ kind: 'tractor', index: 0 });
      return;
    }
  }
  if (state.mode === 'pulse' || (state.mode === 'ring' && state.def.phaser.emitter_mode === 'points')) {
    // 先选已有标记；点空处再新增
    const kind = state.mode === 'pulse' ? 'pulse' : 'emitter';
    updateNdc(e);
    raycaster.setFromCamera(ndc, camera);
    const hits = raycaster.intersectObjects(
      state.selectables.filter((o) => o.userData.sel?.kind === kind), false,
    );
    if (hits.length) {
      e.stopPropagation();
      selectSel({ kind, index: hits[0].object.userData.sel.index });
      return;
    }
  }
  if (!state.surfacePick) return;   // 关闭表面取点：只转视角，不往舰体上打点
  const hit = pickModel(e);
  if (hit) {
    e.stopPropagation();
    placeAt(hit);
    ghost.visible = false;
  }
}, true);

/* ---------------------------------------------------------------- 舰体 / 类参数 */
async function loadStationDefense() {
  try {
    const t = await fetch('app://bundle/ships/station-defense.json').then((r) => r.json());
    if (t?.defense) state.stationDefense = t.defense;
  } catch { /* 用内置兜底 */ }
}

function syncEmitterFields() {
  if (!state.def) return;
  const mode = state.def.phaser.emitter_mode === 'points' ? 'points' : 'ring';
  if ($('phaser-mode')) $('phaser-mode').value = mode;
  $('emitter-tools')?.classList.toggle('hidden', mode !== 'points');
  for (const id of ['phaser-color', 'phaser-color2']) {
    if ($(id)) $(id).value = state.def.phaser.color || DEFAULT_PHASER_COLOR;
  }
  if ($('phaser-max-concurrent')) {
    $('phaser-max-concurrent').value = String(state.def.phaser.maxConcurrent ?? 1);
  }
  if ($('phaser-concurrent-gap')) {
    $('phaser-concurrent-gap').value = String(state.def.phaser.concurrentGap_s ?? 0.5);
  }
  applyPageVisibility();
}

function syncTractorFields() {
  if (!state.def) return;
  const t = state.def.tractor ?? (state.def.tractor = { emitter: [0, 0, 0], color: '#4db8ff', auto: true });
  if ($('tractor-color')) $('tractor-color').value = t.color || '#4db8ff';
  if ($('tractor-volume')) $('tractor-volume').value = String(state.def.audio?.tractorVolume ?? 0.55);
  const em = t.emitter ?? [0, 0, 0];
  if ($('tractor-ex')) $('tractor-ex').value = String(round(em[0], 2));
  if ($('tractor-ey')) $('tractor-ey').value = String(round(em[1], 2));
  if ($('tractor-ez')) $('tractor-ez').value = String(round(em[2], 2));
  if ($('tractor-state')) {
    $('tractor-state').textContent = t.auto
      ? L('当前：自动默认点（靠近舰体中心、贴着舰体表面）· 点击舰体表面可手动覆盖', 'Current: automatic default point (near hull centre, on the hull surface) · click the hull surface to override')
      : L('当前：手动表面点 · 可点击舰体表面重新取点，或删除点恢复自动默认', 'Current: manual surface point · click the hull surface to re-pick, or delete it to restore the automatic default');
  }
}

function syncPulseFields() {
  if (!state.def.pulse) return;
  const p = state.def.pulse;
  const setV = (id, v) => { if ($(id)) $(id).value = String(round(v)); };
  if ($('pulse-spacing')) $('pulse-spacing').value = String(round(p.spacing_m));
  if ($('pulse-spacing-val')) $('pulse-spacing-val').textContent = String(round(p.spacing_m));
  if ($('pulse-color')) $('pulse-color').value = p.color;
  setV('pulse-size', p.size_m);
  setV('pulse-speed', p.speed_mps);
  setV('pulse-shield-dmg', p.shieldDamage);
  setV('pulse-hull-dmg', p.hullDamage);
  setV('pulse-interval', p.interval_s);
  setV('pulse-cooldown', p.cooldown_s);
  setV('pulse-energy', p.energyPerShot);
}

function syncClassFields() {
  if (!state.def) return;
  if ($('ship-kind')) $('ship-kind').value = state.def.kind === 'station' ? 'station' : 'ship';
  $('ship-length').value = String(state.def.length_m);
  for (const b of $('nose-btns').children) b.classList.toggle('on', b.dataset.nose === state.def.orientation.nose);
  for (const b of $('up-btns').children) b.classList.toggle('on', b.dataset.up === (state.def.orientation.up ?? '+Y'));
  if ($('phaser-beam-style')) $('phaser-beam-style').value = state.def.phaser.beam_style === 'pulse' ? 'pulse' : 'continuous';
  const pp = state.def.phaser.pulse ?? {};
  const pulseBaseW = Math.max((state.def.length_m ?? 300) * 0.014, 2.5);
  if ($('phaser-pulse-seglen')) $('phaser-pulse-seglen').value = String(round(pp.seg_len_m ?? pulseBaseW * 9.36 * 0.75, 1));
  if ($('phaser-pulse-gap')) $('phaser-pulse-gap').value = String(round(pp.gap_m ?? pulseBaseW * 3.64 * 3, 1));
  if ($('phaser-pulse-rate')) $('phaser-pulse-rate').value = String(round(pp.rate ?? 2.6, 2));
  if ($('phaser-pulse-taper')) $('phaser-pulse-taper').value = String(round(pp.taper ?? 0.85, 2));
  $('phaser-reload').value = String(state.def.phaser.reload_s);
  if ($('phaser-duration')) $('phaser-duration').value = String(round(state.def.phaser.duration_s ?? 3.5, 1));
  if ($('phaser-prepare')) $('phaser-prepare').value = String(round(state.def.phaser.prepare_s ?? 0.6, 1));
  if ($('phaser-aim-slew')) $('phaser-aim-slew').value = String(round(state.def.phaser.aimSlewDeg_s ?? 90, 0));
  if ($('phaser-shield-dmg')) $('phaser-shield-dmg').value = String(round(state.def.phaser.shieldDamage, 0));
  if ($('phaser-hull-dmg')) $('phaser-hull-dmg').value = String(round(state.def.phaser.hullDamage, 0));
  if ($('shield-hp')) $('shield-hp').value = String(round(state.def.health?.shield ?? 10000, 0));
  if ($('shield-hp2')) $('shield-hp2').value = String(round(state.def.health?.shield ?? 10000, 0));
  if ($('hull-hp')) $('hull-hp').value = String(round(state.def.health?.hull ?? 10000, 0));
  if ($('ship-cloak')) $('ship-cloak').checked = state.def.cloak?.capable === true;
  $('torp-reload').value = String(state.def.torpedo.reload_s);
  $('torp-mag').value = String(state.def.torpedo.magazine);
  $('torp-interval').value = String(state.def.torpedo.burstInterval_s);
  $('torp-reserve').value = String(state.def.torpedo.reserve);
  if ($('torp-shield-dmg')) $('torp-shield-dmg').value = String(round(state.def.torpedo.shieldDamage, 0));
  if ($('torp-hull-dmg')) $('torp-hull-dmg').value = String(round(state.def.torpedo.hullDamage, 0));
  if ($('torp-color')) $('torp-color').value = state.def.torpedo.color || DEFAULT_TORPEDO_COLOR;
  syncEmitterFields();
  syncPulseFields();
  syncTractorFields();
}

/* ---------------------------------------------------------------- 单舰光照特调 */
// 只列单舰材质/发光相关的布光参数；sun/hemi/ambient/cameraFill/rim/exposure/bloom 等场景级参数不在这里。
const LIGHTING_FIELDS = [
  { key: 'emissiveScale', zh: '自发光倍率', en: 'Emissive scale', min: 0, max: 4, step: 0.01, def: 1.35 },
  { key: 'envIntensity', zh: '环境反射强度', en: 'IBL env intensity', min: 0, max: 30, step: 0.05, def: 1.1 },
  { key: 'minRoughness', zh: '高光抑制(粗糙度下限)', en: 'Min roughness', min: 0, max: 1, step: 0.01, def: 0 },
  { key: 'surfaceDim', zh: '表面调光', en: 'Surface dim', type: 'toggle', def: 0, off: '正常', on: '已压暗' },
  { key: 'surfaceDimLevel', zh: '压暗亮度(1=原亮度)', en: 'Dim brightness (1=normal)', min: 0, max: 1.5, step: 0.01, def: 0.49 },
  { key: 'surfaceExposure', zh: '表面曝光倍率', en: 'Surface exposure', min: 0, max: 1.5, step: 0.01, def: 0.7 },
  { key: 'surfaceLight', zh: '表面光照倍率', en: 'Surface light', min: 0, max: 1.5, step: 0.01, def: 0.7 },
  { key: 'hullMatte', zh: '新材质船壳', en: 'New hull material', type: 'toggle', def: 1, off: '旧版船壳', on: '新材质' },
  { key: 'hullRoughPush', zh: '粗糙度推高', en: 'Roughness push', min: 0, max: 1, step: 0.01, def: 0.85 },
  { key: 'hullRoughFlat', zh: '粗糙度抹平', en: 'Roughness flatten', min: 0, max: 1, step: 0.01, def: 0.3 },
  { key: 'hullRoughFloor', zh: '粗糙度下限', en: 'Roughness floor', min: 0, max: 1, step: 0.01, def: 0.9 },
  { key: 'hullMetalScale', zh: '金属度倍率', en: 'Metalness scale', min: 0, max: 1.5, step: 0.01, def: 0.02 },
  { key: 'hullMetalCap', zh: '金属度上限', en: 'Metalness cap', min: 0, max: 1, step: 0.01, def: 0.05 },
  { key: 'hullSpecScale', zh: '高光倍率(specular)', en: 'Specular scale', min: 0, max: 1.5, step: 0.01, def: 0.1 },
  { key: 'hullAlbedoScale', zh: '明度倍率', en: 'Albedo scale', min: 0, max: 1.6, step: 0.01, def: 0.92 },
  { key: 'hullTint', zh: '色调乘色', en: 'Hull tint', type: 'color', def: '#ffffff' },
];

function syncLightingFields() {
  const box = $('lighting-fields');
  if (!box) return;
  box.innerHTML = '';
  if (!state.def) {
    box.innerHTML = '<div class="hint tight">' + L('先选择一艘飞船类。', 'Pick a ship class first.') + '</div>';
    return;
  }
  state.def.lighting ??= {};
  const ov = state.def.lighting;
  for (const f of LIGHTING_FIELDS) {
    const active = Object.prototype.hasOwnProperty.call(ov, f.key);
    const row = document.createElement('div');
    row.className = 'lit-row ' + (active ? 'on' : 'off');
    row.dataset.key = f.key;

    const head = document.createElement('label');
    head.className = 'lit-head';
    const use = document.createElement('input');
    use.type = 'checkbox';
    use.className = 'lit-use';
    use.checked = active;
    use.title = L('勾上=这艘船固定用自己的值；不勾=跟随场景布光', 'Checked = lock this ship to its own value; unchecked = follow scene lighting');
    const name = document.createElement('span');
    name.className = 'lit-name';
    name.textContent = L(f.zh, f.en);
    head.append(use, name);

    const ctl = document.createElement('div');
    ctl.className = 'lit-ctl';
    const cur = active ? ov[f.key] : f.def;
    let getVal = () => cur;
    let setCtlVal = () => {};
    if (f.type === 'toggle') {
      const sel = document.createElement('select');
      for (const [v, label] of [['0', f.off], ['1', f.on]]) {
        const o = document.createElement('option');
        o.value = v;
        o.textContent = L(label, label);
        sel.appendChild(o);
      }
      sel.value = String(Number(cur) ? 1 : 0);
      sel.disabled = !active;
      sel.addEventListener('change', () => {
        if (!Object.prototype.hasOwnProperty.call(ov, f.key)) return;
        ov[f.key] = sel.value === '1' ? 1 : 0;
        // 选了「已压暗」而还没设压暗亮度：自动把亮度滑块一起启用，直接可精调
        if (f.key === 'surfaceDim' && ov.surfaceDim === 1 && ov.surfaceDimLevel === undefined) {
          const fromScene = (ov.surfaceExposure !== undefined ? ov.surfaceExposure : 0.7)
            * (ov.surfaceLight !== undefined ? ov.surfaceLight : 0.7);
          ov.surfaceDimLevel = Math.round(clamp(fromScene, 0, 1.5) * 100) / 100;
          markDirty();
          syncLightingFields();
          applyLightingPreview();
          return;
        }
        markDirty();
        applyLightingPreview();
      });
      getVal = () => (sel.value === '1' ? 1 : 0);
      ctl.appendChild(sel);
    } else if (f.type === 'color') {
      const inp = document.createElement('input');
      inp.type = 'color';
      inp.value = /^#[0-9a-fA-F]{6}$/.test(String(cur)) ? cur : f.def;
      inp.disabled = !active;
      inp.addEventListener('input', () => {
        if (!Object.prototype.hasOwnProperty.call(ov, f.key)) return;
        ov[f.key] = inp.value.toLowerCase();
        markDirty();
        applyLightingPreview();
      });
      getVal = () => inp.value.toLowerCase();
      setCtlVal = (v) => { inp.value = v; };
      ctl.appendChild(inp);
    } else {
      const rng = document.createElement('input');
      rng.type = 'range';
      rng.min = String(f.min); rng.max = String(f.max); rng.step = String(f.step);
      const num = document.createElement('input');
      num.type = 'number';
      num.min = String(f.min); num.max = String(f.max); num.step = String(f.step);
      const pretty = (v) => String(round(Number(v)));
      rng.value = pretty(cur);
      num.value = pretty(cur);
      rng.disabled = !active;
      num.disabled = !active;
      const commit = (v) => {
        if (!Number.isFinite(v)) return;
        const val = clamp(v, f.min, f.max);
        rng.value = pretty(val);
        num.value = pretty(val);
        if (!Object.prototype.hasOwnProperty.call(ov, f.key)) return;
        ov[f.key] = val;
        markDirty();
        applyLightingPreview();
      };
      rng.addEventListener('input', () => commit(Number(rng.value)));
      num.addEventListener('change', () => commit(Number(num.value)));
      getVal = () => clamp(Number(num.value), f.min, f.max);
      setCtlVal = (v) => { rng.value = pretty(v); num.value = pretty(v); };
      ctl.append(rng, num);
    }

    const st = document.createElement('div');
    st.className = 'lit-state';
    st.textContent = active
      ? L('已特调：这艘船固定用此值（不随场景布光变化）', 'Overridden: locked for this ship (ignores scene lighting changes)')
      : L('跟随场景布光', 'Following scene lighting');
    use.addEventListener('change', () => {
      if (use.checked) {
        const v = getVal();
        ov[f.key] = f.type === 'color' ? v : (f.type === 'toggle' ? (Number(v) ? 1 : 0) : Number(v));
      } else {
        delete ov[f.key];
      }
      markDirty();
      syncLightingFields();
      applyLightingPreview();
    });
    row.append(head, ctl, st);
    box.appendChild(row);
  }
}

function bindLightingUI() {
  $('lit-clear')?.addEventListener('click', () => {
    if (!state.def) return;
    state.def.lighting = {};
    markDirty();
    syncLightingFields();
    applyLightingPreview();
    setStatus(L('已清除单舰光照特调：这艘船恢复为跟随场景布光', 'Cleared per-ship lighting overrides: this ship follows scene lighting again'));
  });
}

/**
 * 编辑器预览用的近似光照特调（主游戏走 shipModel.js 的 TSL 节点，是精确值）。
 * 只动被勾选覆盖的项，其余保持编辑器默认观感；改参数实时刷新。
 */
function applyLightingPreview() {
  const ov = state.def?.lighting;
  if (!ov || typeof ov !== 'object') return;
  const targets = [state.modelGroup, state.attachGroup, state.carvedHull, state.interiorGroup].filter(Boolean);
  const n = (k) => (ov[k] !== undefined && Number.isFinite(Number(ov[k])) ? Number(ov[k]) : undefined);
  const emisK = n('emissiveScale');
  const minR = n('minRoughness');
  const matteOv = n('hullMatte');
  const matteOn = matteOv === undefined ? true : !!matteOv;
  const flat = n('hullRoughFlat');
  const push = n('hullRoughPush');
  const floor = n('hullRoughFloor');
  const metalK = n('hullMetalScale');
  const metalCap = n('hullMetalCap');
  const albedoK = n('hullAlbedoScale');
  const sDim = n('surfaceDim');
  const sLevel = n('surfaceDimLevel');
  const sExp = n('surfaceExposure');
  const sLight = n('surfaceLight');
  const tintHex = (typeof ov.hullTint === 'string' && /^#[0-9a-fA-F]{6}$/.test(ov.hullTint)) ? ov.hullTint : null;
  const tint = tintHex ? new THREE.Color(tintHex) : null;
  for (const root of targets) {
    root.traverse((o) => {
      if (!o.isMesh) return;
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of mats) {
        if (!m || !(m.isMeshStandardMaterial || m.isMeshPhysicalMaterial)) continue;
        if (!m.userData.__litBase) {
          m.userData.__litBase = {
            emissiveIntensity: m.emissiveIntensity ?? 1,
            roughness: m.roughness ?? 1,
            metalness: m.metalness ?? 0,
            color: m.color ? m.color.clone() : null,
          };
        }
        const b = m.userData.__litBase;
        if (m.emissiveIntensity !== undefined) {
          m.emissiveIntensity = b.emissiveIntensity * (emisK !== undefined ? emisK : 1);
        }
        let rough = b.roughness;
        if (matteOn) {
          if (flat !== undefined) rough = rough + (0.5 - rough) * flat;
          if (push !== undefined) rough = rough + (1 - rough) * push;
          if (floor !== undefined) rough = Math.max(rough, floor);
        }
        if (minR !== undefined) rough = Math.max(rough, minR);
        m.roughness = clamp(rough, 0.02, 1);
        let mt = b.metalness;
        if (matteOn && (metalK !== undefined || metalCap !== undefined)) {
          mt *= metalK !== undefined ? metalK : 1;
          if (metalCap !== undefined) mt = Math.min(mt, metalCap);
        }
        m.metalness = clamp(mt, 0, 1);
        if (b.color && m.color) {
          let k = 1;
          if (matteOn && albedoK !== undefined) k *= albedoK;
          if (sDim !== undefined) {
            k *= Number(sDim) ? (sLevel !== undefined ? sLevel : ((sExp ?? 0.7) * (sLight ?? 0.7))) : 1;
          }
          m.color.setRGB(
            b.color.r * k * (matteOn && tint ? tint.r : 1),
            b.color.g * k * (matteOn && tint ? tint.g : 1),
            b.color.b * k * (matteOn && tint ? tint.b : 1),
          );
        }
      }
    });
  }
}

function bindClassFields() {
  $('btn-replace-model')?.addEventListener('click', replaceModel);
  $('ship-length').addEventListener('change', async () => {
    const v = Math.max(1, Number($('ship-length').value) || 1);
    state.def.length_m = v;
    markDirty();
    await reloadModelOnly();
    setStatus(L('长度已更新，模型已重新缩放；请检查标记点', 'Length updated and the model rescaled; please check the markers'));
  });
  $('ship-kind')?.addEventListener('change', () => {
    state.def.kind = $('ship-kind').value === 'station' ? 'station' : 'ship';
    if (state.def.kind === 'station' && !state.def.defense) {
      state.def.defense = { ...state.stationDefense };
    }
    state.def.dockingPorts ??= [];
    markDirty();
    setStatus(state.def.kind === 'station'
      ? L('已设为空间站：安防参数取自 ships/station-defense.json，可在“对接口”页标对接口', 'Set as station: defense parameters come from ships/station-defense.json; mark docking ports on the "Docking Ports" page')
      : L('已设为飞船', 'Set as ship'));
  });
  for (const b of $('nose-btns').children) {
    b.addEventListener('click', async () => {
      state.def.orientation.nose = b.dataset.nose;
      for (const x of $('nose-btns').children) x.classList.toggle('on', x === b);
      markDirty();
      await reloadModelOnly();
      setStatus(L(
        `船头方向已设为 ${b.dataset.nose}（+Z = 标准船头）`,
        `Bow direction set to ${b.dataset.nose} (+Z = standard bow)`,
      ));
    });
  }
  for (const b of $('up-btns').children) {
    b.addEventListener('click', async () => {
      state.def.orientation.up = b.dataset.up;
      for (const x of $('up-btns').children) x.classList.toggle('on', x === b);
      markDirty();
      await reloadModelOnly();
      setStatus(L(
        b.dataset.up === '-Y'
          ? '上方已设为 -Y（上下颠倒）：模型绕船头轴滚转 180°，标记点需要复查'
          : '上方已设为 +Y（标准上方）',
        b.dataset.up === '-Y'
          ? 'Up set to -Y (flipped): model rolled 180° around the bow axis; re-check markers'
          : 'Up set to +Y (standard up)',
      ));
    });
  }
  $('phaser-beam-style')?.addEventListener('change', () => {
    // 光束样式：连续光束（默认）/ 脉冲光束
    state.def.phaser.beam_style = $('phaser-beam-style').value === 'pulse' ? 'pulse' : 'continuous';
    syncClassFields();
    markDirty();
  });
  const pulseField = (id, key, lo, hi, def) => {
    const el = $(id);
    if (!el) return;
    el.addEventListener('change', () => {
      const v = Number(el.value);
      state.def.phaser.pulse = state.def.phaser.pulse ?? {};
      state.def.phaser.pulse[key] = Math.max(lo, Math.min(hi, Number.isFinite(v) ? v : def));
      syncClassFields();
      markDirty();
    });
  };
  pulseField('phaser-pulse-seglen', 'seg_len_m', 0.5, 100000, Math.max((state.def?.length_m ?? 300) * 0.014, 2.5) * 7.02);
  pulseField('phaser-pulse-gap', 'gap_m', 0, 100000, Math.max((state.def?.length_m ?? 300) * 0.014, 2.5) * 10.92);
  pulseField('phaser-pulse-rate', 'rate', 0.05, 30, 2.6);
  pulseField('phaser-pulse-taper', 'taper', 0.2, 4, 0.85);
  $('phaser-reload').addEventListener('change', () => {
    state.def.phaser.reload_s = Math.max(0.1, Number($('phaser-reload').value) || 2);
    markDirty();
  });
  $('phaser-duration')?.addEventListener('change', () => {
    // 开火持续时长：最长 10 秒，默认 3.5 秒
    state.def.phaser.duration_s = Math.max(0.2, Math.min(10, Number($('phaser-duration').value) || 3.5));
    syncClassFields();
    markDirty();
  });
  $('phaser-prepare')?.addEventListener('change', () => {
    // 准备时间：发射点/发射环汇聚到光束点亮的时间，默认 0.6 秒
    state.def.phaser.prepare_s = Math.max(0.05, Math.min(10, Number($('phaser-prepare').value) || 0.6));
    syncClassFields();
    markDirty();
  });
  $('phaser-aim-slew')?.addEventListener('change', () => {
    state.def.phaser.aimSlewDeg_s = Math.max(1, Math.round(Number($('phaser-aim-slew').value) || 90));
    syncClassFields();
    markDirty();
  });
  $('phaser-max-concurrent')?.addEventListener('change', () => {
    state.def.phaser.maxConcurrent = Math.max(1, Math.min(16,
      Math.round(Number($('phaser-max-concurrent').value) || 1)));
    syncClassFields();
    markDirty();
  });
  $('phaser-concurrent-gap')?.addEventListener('change', () => {
    state.def.phaser.concurrentGap_s = Math.max(0.05,
      Number($('phaser-concurrent-gap').value) || 0.5);
    syncClassFields();
    markDirty();
  });
  $('phaser-shield-dmg')?.addEventListener('change', () => {
    state.def.phaser.shieldDamage = Math.max(0, Math.round(Number($('phaser-shield-dmg').value) || 0));
    markDirty();
  });
  $('phaser-hull-dmg')?.addEventListener('change', () => {
    state.def.phaser.hullDamage = Math.max(0, Math.round(Number($('phaser-hull-dmg').value) || 0));
    markDirty();
  });
  $('shield-hp')?.addEventListener('change', () => {
    state.def.health = state.def.health ?? { shield: 10000, hull: 10000 };
    state.def.health.shield = Math.max(1, Math.round(Number($('shield-hp').value) || 10000));
    syncClassFields();
    markDirty();
  });
  $('shield-hp2')?.addEventListener('change', () => {
    state.def.health = state.def.health ?? { shield: 10000, hull: 10000 };
    state.def.health.shield = Math.max(1, Math.round(Number($('shield-hp2').value) || 10000));
    syncClassFields();
    markDirty();
  });
  $('hull-hp')?.addEventListener('change', () => {
    state.def.health = state.def.health ?? { shield: 10000, hull: 10000 };
    state.def.health.hull = Math.max(1, Math.round(Number($('hull-hp').value) || 10000));
    syncClassFields();
    markDirty();
  });
  $('ship-cloak')?.addEventListener('change', () => {
    const on = $('ship-cloak').checked;
    state.def.cloak = { ...(state.def.cloak ?? {}), capable: on };
    markDirty();
    setStatus(on
      ? L('已安装隐形装置：游戏里按 X 开关隐形', 'Cloaking device installed: press X in game to toggle')
      : L('已移除隐形装置', 'Cloaking device removed'));
  });
  $('torp-reload').addEventListener('change', () => { state.def.torpedo.reload_s = Math.max(0.1, Number($('torp-reload').value) || 8); markDirty(); });
  $('torp-mag').addEventListener('change', () => { state.def.torpedo.magazine = Math.max(1, Math.round(Number($('torp-mag').value) || 5)); markDirty(); });
  $('torp-interval').addEventListener('change', () => { state.def.torpedo.burstInterval_s = Math.max(0.05, Number($('torp-interval').value) || 1); markDirty(); });
  $('torp-reserve').addEventListener('change', () => { state.def.torpedo.reserve = Math.max(0, Math.round(Number($('torp-reserve').value) || 0)); markDirty(); });
  $('torp-shield-dmg')?.addEventListener('change', () => {
    state.def.torpedo.shieldDamage = Math.max(0, Math.round(Number($('torp-shield-dmg').value) || 0));
    markDirty();
  });
  $('torp-hull-dmg')?.addEventListener('change', () => {
    state.def.torpedo.hullDamage = Math.max(0, Math.round(Number($('torp-hull-dmg').value) || 0));
    markDirty();
  });
  $('torp-color')?.addEventListener('change', () => {
    state.def.torpedo.color = $('torp-color').value || DEFAULT_TORPEDO_COLOR;
    markDirty();
  });

  // ST 武器常用色快速选择：给颜色输入框旁挂一排色点，点一下就设好颜色（不用每次开取色盘光谱）
  const ST_WEAPON_COLORS = [
    { name: '红', hex: '#ff490a' },
    { name: '黄（默认）', hex: '#ffd147' },
    { name: '青', hex: '#22e6ff' },
    { name: '蓝', hex: '#4d8dff' },
    { name: '绿', hex: '#1ed94a' },
    { name: '紫', hex: '#8b3ffd' },
  ];
  const attachColorSwatches = (id) => {
    const inp = $(id);
    if (!inp || inp.dataset.swatches) return;
    inp.dataset.swatches = '1';
    const box = document.createElement('div');
    box.className = 'color-swatches';
    const btns = [];
    const refresh = () => {
      const v = String(inp.value || '').toLowerCase();
      for (const b of btns) b.classList.toggle('active', b.dataset.hex === v);
    };
    for (const c of ST_WEAPON_COLORS) {
      const b = document.createElement('button');
      b.type = 'button';
      b.title = `${c.name} ${c.hex}`;
      b.dataset.hex = c.hex;
      b.style.background = c.hex;
      b.addEventListener('click', () => {
        inp.value = c.hex;
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        inp.dispatchEvent(new Event('change', { bubbles: true }));
        refresh();
      });
      btns.push(b);
      box.appendChild(b);
    }
    inp.addEventListener('input', refresh);
    inp.addEventListener('change', refresh);
    inp.closest('.prop-row')?.insertAdjacentElement('afterend', box);
    refresh();
  };
  for (const id of ['phaser-color', 'phaser-color2', 'torp-color', 'pulse-color', 'tractor-color']) attachColorSwatches(id);

  // 相位发射方式 / 颜色 / 阵列生成
  $('phaser-mode')?.addEventListener('change', () => {
    state.def.phaser.emitter_mode = $('phaser-mode').value === 'points' ? 'points' : 'ring';
    state.def.phaser.emitters ??= [];
    buildMarkers();
    syncEmitterFields();
    updateProperties();
    markDirty();
    setStatus(state.def.phaser.emitter_mode === 'points'
      ? L('发射方式：发射点/阵列——点击舰体逐个放置，或用“生成一排”', 'Firing mode: emitters / array — click the hull to place them one by one, or use "Generate a Row"')
      : L('发射方式：圆环——点击舰体移动环中心', 'Firing mode: ring — click the hull to move the ring center'));
  });
  for (const id of ['phaser-color', 'phaser-color2']) {
    $(id)?.addEventListener('change', () => {
      const v = $(id).value || DEFAULT_PHASER_COLOR;
      state.def.phaser.color = v;
      state.def.phaser.ring.color = v;
      syncEmitterFields();
      markDirty();
    });
  }
  $('emitter-gen')?.addEventListener('click', () => {
    const n = Math.max(1, Math.round(Number($('emitter-count').value) || 5));
    const gap = Math.max(0.1, Number($('emitter-gap').value) || 20);
    const c = state.def.phaser.ring.center;
    const out = state.def.phaser.emitters;
    for (let i = 0; i < n; i++) {
      const x = (i - (n - 1) / 2) * gap;
      out.push([round(c[0] + x, 1), round(c[1], 1), round(c[2], 1)]);
    }
    state.def.phaser.emitter_mode = 'points';
    buildMarkers();
    renderMarkerLists();
    syncEmitterFields();
    markDirty();
    setStatus(L(
      `已生成一排 ${n} 个相位发射点（沿本地 X，间距 ${gap} m）`,
      `Generated a row of ${n} phaser emitters (along local X, spacing ${gap} m)`,
    ));
  });
  $('emitter-clear')?.addEventListener('click', () => {
    state.def.phaser.emitters = [];
    selectSel(null);
    buildMarkers();
    updateProperties();
    markDirty();
    setStatus(L('已清空相位发射点', 'Phaser emitters cleared'));
  });

  // 牵引光束：颜色 / 音量 / 发射点坐标
  $('tractor-color')?.addEventListener('change', () => {
    state.def.tractor = state.def.tractor ?? {};
    state.def.tractor.color = $('tractor-color').value || '#4db8ff';
    const keep = state.selected ? { ...state.selected } : null;
    buildMarkers();
    if (keep) selectSel(keep);
    markDirty();
  });
  $('tractor-volume')?.addEventListener('change', () => {
    const v = Math.min(1, Math.max(0, Number($('tractor-volume').value)));
    if (!Number.isFinite(v)) return;
    state.def.audio = state.def.audio ?? {};
    state.def.audio.tractorVolume = v;
    syncTractorFields();
    markDirty();
  });
  for (const [id, idx] of [['tractor-ex', 0], ['tractor-ey', 1], ['tractor-ez', 2]]) {
    $(id)?.addEventListener('change', () => {
      const v = Number($(id).value);
      if (!Number.isFinite(v)) return;
      state.def.tractor = state.def.tractor ?? {};
      const em = state.def.tractor.emitter ?? [0, 0, 0];
      em[idx] = round(v, 2);
      state.def.tractor.emitter = em;
      state.def.tractor.auto = false;
      const keep = state.selected ? { ...state.selected } : null;
      buildMarkers();
      if (keep) selectSel(keep);
      syncTractorFields();
      markDirty();
    });
  }

  $('tractor-delete')?.addEventListener('click', () => {
    state.def.tractor = state.def.tractor ?? {};
    state.def.tractor.auto = true;
    const pt = computeAutoTractorSurfacePoint();
    if (pt) state.def.tractor.emitter = pt;
    selectSel(null);
    buildMarkers();
    syncTractorFields();
    markDirty();
    setStatus(L('已删除手动点位，恢复自动默认点（靠近舰体中心、贴着舰体表面）',
      'Manual point deleted; restored the automatic default point near the hull centre on the surface'));
  });

  // 脉冲炮
  $('pulse-add')?.addEventListener('click', () => {
    state.def.pulse.pairs.push({ position: [...state.def.phaser.ring.center] });
    buildMarkers();
    selectSel({ kind: 'pulse', index: state.def.pulse.pairs.length - 1 });
    markDirty();
    setStatus(L(
      `已添加第 ${state.def.pulse.pairs.length} 对发射口（左右各一个，默认间距 ${state.def.pulse.spacing_m} m）`,
      `Emitter pair ${state.def.pulse.pairs.length} added (one per side, default spacing ${state.def.pulse.spacing_m} m)`,
    ));
  });
  $('pulse-spacing')?.addEventListener('change', () => {
    const v = Math.max(0.02, Number($('pulse-spacing').value) || 0.8);
    state.def.pulse.spacing_m = v;
    if ($('pulse-spacing-val')) $('pulse-spacing-val').textContent = String(round(v));
    const keep = state.selected?.kind === 'pulse' ? state.selected.index : null;
    buildMarkers();
    if (keep != null) selectSel({ kind: 'pulse', index: keep });
    markDirty();
  });
  $('pulse-color')?.addEventListener('change', () => {
    state.def.pulse.color = $('pulse-color').value || '#ffd66b';
    markDirty();
  });
  const bindNum = (id, key, min, integer = false) => {
    $(id)?.addEventListener('change', () => {
      let v = Number($(id).value);
      if (!Number.isFinite(v)) return;
      if (integer) v = Math.round(v);
      state.def.pulse[key] = Math.max(min, v);
      syncPulseFields();
      markDirty();
    });
  };
  bindNum('pulse-size', 'size_m', 0.1);
  bindNum('pulse-speed', 'speed_mps', 10);
  bindNum('pulse-shield-dmg', 'shieldDamage', 0);
  bindNum('pulse-hull-dmg', 'hullDamage', 0);
  bindNum('pulse-interval', 'interval_s', 0.05);
  bindNum('pulse-cooldown', 'cooldown_s', 0);
  bindNum('pulse-energy', 'energyPerShot', 0.1);
}

/* ---------------------------------------------------------------- 音频 */
const AUDIO_KEYS = [
  ['phaser', ['相位炮开火', 'Phaser fire']],
  ['torpedoLaunch', ['鱼雷发射', 'Torpedo launch']],
  ['torpedoHit', ['鱼雷命中', 'Torpedo impact']],
  ['pulse', ['脉冲炮开火（一轮时长）', 'Pulse cannon fire (burst length)']],
  ['tractor', ['牵引光束循环音', 'Tractor beam looping hum']],
];

function renderAudioFields() {
  const box = $('audio-fields');
  if (!box) return;
  if (!state.def) { box.innerHTML = '<div class="hint">' + L('尚未加载飞船类', 'No ship class loaded') + '</div>'; return; }
  box.innerHTML = '';
  for (const [k, label] of AUDIO_KEYS) {
    const row = document.createElement('div');
    row.className = 'audio-row';
    const lab = document.createElement('div');
    lab.className = 'label';
    lab.textContent = L(label[0], label[1]);
    const btn = document.createElement('button');
    btn.textContent = L('选择音频…', 'Choose audio…');
    btn.addEventListener('click', async () => {
      if (!API?.pickFile) { setStatus(L('浏览器模式不支持文件选择', 'File picking is not available in browser mode'), false); return; }
      const r = await API.pickFile({ filters: [{ name: L('音频', 'Audio'), extensions: ['mp3', 'wav', 'ogg', 'm4a'] }] });
      if (r?.ok && r.path) {
        state.audioSources[k] = r.path;
        state.def.audio[k] = `audio/${r.path.split(/[\\/]/).pop()}`;
        renderAudioFields();
        markDirty();
        setStatus(L(
          '音频已选择，保存类文件夹后复制到 ships/<classId>/audio/',
          'Audio chosen; it is copied into ships/<classId>/audio/ when you save the class folder',
        ));
      }
    });
    const path = document.createElement('div');
    path.className = 'path';
    path.textContent = state.audioSources[k] || state.def.audio[k] || L('默认资源', 'Default asset');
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
    o.textContent = L('（暂无实例）', '(no instances yet)');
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
  if (!inst || !state.def) {
    box.innerHTML = L('先在左侧选择一个实例，或新建一个同级舰实例。', 'Pick an instance on the left, or create a new sister-ship instance.');
    return;
  }
  const eff = mergeShipInstance(state.def, inst);
  const orbit = eff.orbit ?? { alt_m: 1200000, inc_deg: 28, node_deg: 20, phase: 0 };
  box.className = '';
  box.innerHTML = `
    <div class="prop-row"><label>${L('舰名', 'Ship Name')}</label><input id="ie-name" value="${String(eff.name).replace(/"/g, '&quot;')}" /></div>
    <div class="prop-row"><label>${L('轨道高度', 'Orbit Altitude')}</label><input id="ie-alt" type="number" step="1000" value="${round(orbit.alt_m, 0)}" /></div>
    <div class="prop-row"><label>${L('倾角°', 'Inclination°')}</label><input id="ie-inc" type="number" step="1" value="${round(orbit.inc_deg)}" /></div>
    <div class="prop-row"><label>${L('升交点°', 'Asc. Node°')}</label><input id="ie-node" type="number" step="1" value="${round(orbit.node_deg)}" /></div>
    <div class="prop-row"><label>${L('相位', 'Phase')}</label><input id="ie-phase" type="number" step="0.1" value="${round(orbit.phase)}" /></div>
    <div class="divider"></div>
    <div class="hint" style="margin:0 0 6px">${L('单舰覆盖（留空/等于类默认 = 不覆盖）', 'Per-ship overrides (blank / same as class default = no override)')}</div>
    <div class="prop-row"><label>${L('相位装填', 'Phaser Reload')}</label><input id="ie-phaser" type="number" step="0.1" value="${round(eff.phaser.reload_s)}" /></div>
    <div class="prop-row"><label>${L('相位护盾伤害', 'Phaser Shield Dmg')}</label><input id="ie-phaser-shield-dmg" type="number" step="1" value="${round(eff.phaser.shieldDamage, 0)}" /></div>
    <div class="prop-row"><label>${L('相位舰体伤害', 'Phaser Hull Dmg')}</label><input id="ie-phaser-hull-dmg" type="number" step="1" value="${round(eff.phaser.hullDamage, 0)}" /></div>
    <div class="prop-row"><label>${L('鱼雷装填', 'Torpedo Reload')}</label><input id="ie-torp-reload" type="number" step="0.5" value="${round(eff.torpedo.reload_s)}" /></div>
    <div class="prop-row"><label>${L('弹匣容量', 'Magazine Size')}</label><input id="ie-torp-mag" type="number" step="1" value="${round(eff.torpedo.magazine, 0)}" /></div>
    <div class="prop-row"><label>${L('连发间隔', 'Burst Interval')}</label><input id="ie-torp-int" type="number" step="0.1" value="${round(eff.torpedo.burstInterval_s)}" /></div>
    <div class="prop-row"><label>${L('备弹总量', 'Reserve Ammo')}</label><input id="ie-torp-res" type="number" step="1" value="${round(eff.torpedo.reserve, 0)}" /></div>
    <div class="prop-row"><label>${L('鱼雷护盾伤害', 'Torpedo Shield Dmg')}</label><input id="ie-torp-shield-dmg" type="number" step="1" value="${round(eff.torpedo.shieldDamage, 0)}" /></div>
    <div class="prop-row"><label>${L('鱼雷舰体伤害', 'Torpedo Hull Dmg')}</label><input id="ie-torp-hull-dmg" type="number" step="1" value="${round(eff.torpedo.hullDamage, 0)}" /></div>
    <div class="prop-row"><label>${L('脉冲护盾伤害', 'Pulse Shield Dmg')}</label><input id="ie-pulse-shield-dmg" type="number" step="1" value="${round(eff.pulse.shieldDamage, 0)}" /></div>
    <div class="prop-row"><label>${L('脉冲舰体伤害', 'Pulse Hull Dmg')}</label><input id="ie-pulse-hull-dmg" type="number" step="1" value="${round(eff.pulse.hullDamage, 0)}" /></div>
    <div class="prop-row"><label>${L('护盾 HP', 'Shield HP')}</label><input id="ie-shield" type="number" step="100" value="${round(eff.health.shield, 0)}" /></div>
    <div class="prop-row"><label>${L('舰体 HP', 'Hull HP')}</label><input id="ie-hull" type="number" step="100" value="${round(eff.health.hull, 0)}" /></div>
    <div class="prop-row"><label>${L('牵引光束颜色', 'Tractor Color')}</label><input id="ie-tractor-color" type="color" value="${eff.tractor?.color || '#4db8ff'}" /></div>
    <div class="prop-row"><label>${L('牵引音效', 'Tractor Sound')}</label><button id="ie-tractor-audio">${L('选择音频…', 'Choose audio…')}</button></div>
    <div class="path" id="ie-tractor-audio-path">${state.instanceAudioSources.tractor || eff.audio?.tractor || L('默认资源', 'Default asset')}</div>
  `;
  $('ie-tractor-audio')?.addEventListener('click', async () => {
    if (!API?.pickFile) { setStatus(L('浏览器模式不支持文件选择', 'File picking is not available in browser mode'), false); return; }
    const r = await API.pickFile({ filters: [{ name: L('音频', 'Audio'), extensions: ['mp3', 'wav', 'ogg', 'm4a'] }] });
    if (r?.ok && r.path) {
      state.instanceAudioSources.tractor = r.path;
      if ($('ie-tractor-audio-path')) $('ie-tractor-audio-path').textContent = r.path;
      setStatus(L('已选择单舰牵引音效，保存实例后生效', 'Per-ship tractor sound chosen; save the instance to apply'));
    }
  });
  $('inst-hint').textContent = L(
    `当前：${eff.name} · classId=${eff.classId} · 实例只保存差异，不改动其它同级舰。`,
    `Current: ${eff.name} · classId=${eff.classId} · an instance only stores overrides and never changes sister ships.`,
  );
}

async function saveCurrentInstance() {
  const inst = currentInstance();
  if (!inst) { setStatus(L('没有选中的实例', 'No instance selected'), false); return; }
  if (!API?.saveInstance) { setStatus(L('浏览器模式无法保存实例，请在 Electron 里打开编辑器', 'Saving instances is not available in browser mode; open the editor in Electron'), false); return; }
  const name = $('ie-name')?.value?.trim() || inst.name;
  const next = {
    ...inst,
    name,
    shortName: name.replace(/^.*?·\s*/, ''),
    playable: inst.playable !== false,
    orbit: {
      ...(inst.orbit ?? {}),
      alt_m: Number($('ie-alt')?.value) || 1200000,
      inc_deg: Number($('ie-inc')?.value) || 0,
      node_deg: Number($('ie-node')?.value) || 0,
      phase: Number($('ie-phase')?.value) || 0,
    },
  };
  const ov = {};
  const pr = Number($('ie-phaser')?.value);
  const psd = Number($('ie-phaser-shield-dmg')?.value);
  const phd = Number($('ie-phaser-hull-dmg')?.value);
  const ph = {};
  if (Number.isFinite(pr) && Math.abs(pr - state.def.phaser.reload_s) > 1e-6) ph.reload_s = pr;
  if (Number.isFinite(psd) && Math.round(psd) !== state.def.phaser.shieldDamage) ph.shieldDamage = Math.max(0, Math.round(psd));
  if (Number.isFinite(phd) && Math.round(phd) !== state.def.phaser.hullDamage) ph.hullDamage = Math.max(0, Math.round(phd));
  if (Object.keys(ph).length) ov.phaser = ph;

  const tr = Number($('ie-torp-reload')?.value);
  const tm = Number($('ie-torp-mag')?.value);
  const ti = Number($('ie-torp-int')?.value);
  const ts = Number($('ie-torp-res')?.value);
  const tsd = Number($('ie-torp-shield-dmg')?.value);
  const thd = Number($('ie-torp-hull-dmg')?.value);
  const to = {};
  if (Number.isFinite(tr) && Math.abs(tr - state.def.torpedo.reload_s) > 1e-6) to.reload_s = tr;
  if (Number.isFinite(tm) && Math.round(tm) !== state.def.torpedo.magazine) to.magazine = Math.round(tm);
  if (Number.isFinite(ti) && Math.abs(ti - state.def.torpedo.burstInterval_s) > 1e-6) to.burstInterval_s = ti;
  if (Number.isFinite(ts) && Math.round(ts) !== state.def.torpedo.reserve) to.reserve = Math.round(ts);
  if (Number.isFinite(tsd) && Math.round(tsd) !== state.def.torpedo.shieldDamage) to.shieldDamage = Math.max(0, Math.round(tsd));
  if (Number.isFinite(thd) && Math.round(thd) !== state.def.torpedo.hullDamage) to.hullDamage = Math.max(0, Math.round(thd));
  if (Object.keys(to).length) ov.torpedo = to;

  const plsd = Number($('ie-pulse-shield-dmg')?.value);
  const plhd = Number($('ie-pulse-hull-dmg')?.value);
  const pu = {};
  if (Number.isFinite(plsd) && Math.round(plsd) !== state.def.pulse.shieldDamage) pu.shieldDamage = Math.max(0, Math.round(plsd));
  if (Number.isFinite(plhd) && Math.round(plhd) !== state.def.pulse.hullDamage) pu.hullDamage = Math.max(0, Math.round(plhd));
  if (Object.keys(pu).length) ov.pulse = pu;

  const shp = Number($('ie-shield')?.value);
  const hhp = Number($('ie-hull')?.value);
  const health = {};
  if (Number.isFinite(shp) && Math.round(shp) !== state.def.health.shield) health.shield = Math.max(1, Math.round(shp));
  if (Number.isFinite(hhp) && Math.round(hhp) !== state.def.health.hull) health.hull = Math.max(1, Math.round(hhp));
  if (Object.keys(health).length) ov.health = health;
  // 单舰牵引覆盖：颜色 / 牵引循环音
  const trColor = $('ie-tractor-color')?.value;
  const trOv = {};
  if (trColor && trColor.toLowerCase() !== String(state.def.tractor?.color || '#4db8ff').toLowerCase()) trOv.color = trColor;
  if (Object.keys(trOv).length) ov.tractor = trOv;
  if (Object.keys(ov).length) next.overrides = ov;
  else next.overrides = null;
  if (state.instanceAudioSources.tractor) {
    next.instanceAudioSource = { tractor: state.instanceAudioSources.tractor };
  } else if ('instanceAudioSource' in next) {
    delete next.instanceAudioSource;
  }

  const r = await API.saveInstance(next);
  if (!r?.ok) { setStatus(L('保存实例失败：', 'Failed to save instance: ') + (r?.error || L('未知错误', 'unknown error')), false); return; }
  state.rawInstances[state.instanceIdx] = r.instance;
  state.instanceAudioSources = {};
  renderInstanceSelect();
  renderInstanceFields();
  setStatus(L(`<b>${name}</b> 的单舰参数已保存（只影响这一艘）`, `Per-ship parameters for <b>${name}</b> saved (this ship only)`));
}

async function createInstance() {
  if (!API?.saveInstance) { setStatus(L('浏览器模式无法新建实例', 'Creating instances is not available in browser mode'), false); return; }
  const id = $('ni-id').value.trim();
  const name = $('ni-name').value.trim();
  if (!/^[a-z0-9][a-z0-9-_]{0,63}$/i.test(id)) { setStatus(L('实例 id 只能包含字母/数字/-/_', 'Instance id may only contain letters/digits/-/_'), false); return; }
  if (!name) { setStatus(L('请填写舰名', 'Please enter a ship name'), false); return; }
  const inst = {
    id, classId: state.classId, name, shortName: name.replace(/^.*?·\s*/, ''),
    playable: true,
    orbit: { alt_m: 1200000 + state.rawInstances.length * 700000, inc_deg: 28, node_deg: 20, phase: 0.6 },
  };
  const r = await API.saveInstance(inst);
  if (!r?.ok) { setStatus(L('新建实例失败：', 'Failed to create instance: ') + (r?.error || ''), false); return; }
  state.rawInstances.push(r.instance);
  state.instanceIdx = state.rawInstances.length - 1;
  $('inst-new-form').classList.add('hidden');
  renderInstanceSelect();
  renderInstanceFields();
  setStatus(L(`已新建同级舰实例 ${name}`, `Created sister-ship instance ${name}`));
}

async function deleteInstance() {
  const inst = currentInstance();
  if (!inst) return;
  if (!API?.deleteInstance) { setStatus(L('浏览器模式无法删除实例', 'Deleting instances is not available in browser mode'), false); return; }
  if (!confirm(L(
    `删除实例 ${inst.name ?? inst.id}？（不会删除类文件夹/模型）`,
    `Delete instance ${inst.name ?? inst.id}? (the class folder/model is not deleted)`,
  ))) return;
  const r = await API.deleteInstance(inst.id);
  if (!r?.ok) { setStatus(L('删除失败：', 'Delete failed: ') + (r?.error || ''), false); return; }
  state.rawInstances.splice(state.instanceIdx, 1);
  state.instanceIdx = clamp(state.instanceIdx, 0, Math.max(0, state.rawInstances.length - 1));
  renderInstanceSelect();
  renderInstanceFields();
  setStatus(L('实例已删除', 'Instance deleted'));
}

/* ---------------------------------------------------------------- 保存 */
async function saveClass() {
  if (!state.def) { setStatus(L('还没有创建或选择飞船类', 'No ship class created or selected yet'), false); return; }
  if (!API?.saveClass) {
    // 浏览器兜底：下载 JSON
    const blob = new Blob([JSON.stringify(state.def, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'ship.json';
    a.click();
    URL.revokeObjectURL(a.href);
    setStatus(L('已下载 ship.json（浏览器模式）；放到 ships/<classId>/ 即可', 'Downloaded ship.json (browser mode); drop it into ships/<classId>/'), false);
    return;
  }
  const audioSources = { ...state.audioSources };
  // 附加模型：与 def.attachments 同序的导入数据（只有新导入/未保存的项才有内容）
  const attachments = (state.def.attachments ?? []).map((a) => {
    const p = state.attachPending.get(a);
    if (!p) return null;
    return p.sourcePath ? { sourcePath: p.sourcePath } : { binary: p.binary, fileName: p.fileName };
  });
  const hasPendingAttach = attachments.some(Boolean);
  const payload = {
    classId: state.classId,
    classDef: state.def,
    modelSourcePath: state.newClassModelPath || state.modelSourcePath || null,
    modelBinary: state.newModelBinary || null,
    modelName: state.newModelBinary ? 'model.glb' : null,
    audioSources,
    // 内饰模型：GLB 直接复制，其它格式已转成 GLB 二进制
    interiorSourcePath: state.interiorSourcePath || null,
    interiorBinary: state.interiorBinary || null,
    interiorName: state.interiorBinary ? 'interior.glb' : null,
    attachments,
  };
  const r = await API.saveClass(payload);
  if (!r?.ok) { setStatus(L('保存失败：', 'Save failed: ') + (r?.error || L('未知错误', 'unknown error')), false); return; }
  const usedNewModel = !!state.newClassModelPath || !!state.newModelBinary;
  const usedNewInterior = !!state.interiorSourcePath || !!state.interiorBinary;
  state.newClassModelPath = null;
  state.newModelBinary = null;
  state.modelSourcePath = null;
  state.audioSources = {};
  state.interiorSourcePath = null;
  state.interiorBinary = null;
  state.attachPending.clear();
  const keepSel = state.selected;
  state.def = normalizeShipDef(r.classDef);
  state.interiorCamIdx = 0;
  buildInteriorCameras();
  cleanMark();
  renderAudioFields();
  syncClassFields();
  if (usedNewModel) {
    await reloadModelOnly();
    state.selected = keepSel;
  }
  if (usedNewInterior) await loadInteriorModel();
  else syncInteriorFields();
  // 新导入的附加模型已落盘并拿到正式文件名：按磁盘内容重建一遍，确保所见即所存
  if (hasPendingAttach) await loadAttachments();
  else renderMarkerLists();
  setPage(state.page);
  syncLightingFields();
  applyLightingPreview();
  setStatus(L(
    `已保存 <b>ships/${state.classId}/ship.json</b>（模型与音效已复制进文件夹）`,
    `Saved <b>ships/${state.classId}/ship.json</b> (model and audio copied into the folder)`,
  ));
  await refreshClassList(false);
  $('class-select').value = state.classId;
}

/**
 * 用指定模型路径替换当前类（按钮与自动化共用）。
 * 模型复制进 ships/<classId>/ 并立刻保存当前参数；长度、朝向与已标标记保持不变。
 */
async function applyModelReplacement(filePath) {
  if (!state.def || !state.classId) throw new Error(L('请先选择一个飞船类', 'Please pick a ship class first'));
  if (extOf(filePath) === 'glb') {
    state.newClassModelPath = filePath;
    state.newModelBinary = null;
  } else {
    setStatus(L('正在把模型转换为 GLB…', 'Converting the model to GLB…'));
    state.newModelBinary = await convertToGlb(filePath);
    state.newClassModelPath = null;
  }
  await saveClass();
  updateModelLabel();
  setStatus(L(
    `模型已更换为 <b>${state.def.model}</b>；请复查长度/朝向与标记点`,
    `Model replaced with <b>${state.def.model}</b>; please re-check length/orientation and the markers`,
  ), true);
  return state.def.model;
}

async function replaceModel() {
  if (!state.def || !state.classId) { setStatus(L('请先选择一个飞船类', 'Please pick a ship class first'), false); return; }
  if (!API?.pickFile || !API?.saveClass) { setStatus(L('浏览器模式无法更换模型', 'Replacing the model is not available in browser mode'), false); return; }
  const r = await API.pickFile({
    filters: [{ name: L('3D 模型', '3D Model'), extensions: ['glb', 'gltf', 'fbx', 'obj', 'stl'] }],
  });
  if (!r?.ok || !r.path) return;
  const fileName = String(r.path).split(/[\\/]/).pop();
  if (!confirm(L(
    `用「${fileName}」替换当前 3D 模型？\n\n`
    + `模型会立即写入 ships/${state.classId}/ 并保存当前参数；`
    + '长度、朝向和已标标记保持不变，新模型外形不同的话请复查标记点。',
    `Replace the current 3D model with "${fileName}"?\n\n`
    + `The model is written to ships/${state.classId}/ immediately and the current parameters are saved; `
    + 'length, orientation and existing markers stay as they are, so re-check the markers if the new shape differs.',
  ))) return;
  try {
    await applyModelReplacement(r.path);
  } catch (e) {
    state.newClassModelPath = null;
    state.newModelBinary = null;
    setStatus(L('更换模型失败：', 'Failed to replace the model: ') + (e?.message || e), false);
  }
}

/* ---------------------------------------------------------------- 新建飞船（导入模型） */
let ncModelPath = null;

function extOf(p) { return String(p).split('.').pop().toLowerCase(); }

function toArrayBuffer(d) {
  if (d instanceof ArrayBuffer) return d;
  const b = d.buffer ?? d;
  const off = d.byteOffset ?? 0;
  return b.slice(off, off + d.byteLength);
}

/** 非 GLB 模型：在编辑器里解析后导出为二进制 GLB；游戏运行时仍只读 GLB */
async function convertToGlb(filePath) {
  const r = await API.readFile(filePath);
  if (!r?.ok) throw new Error(r?.error || L('读取模型失败', 'Failed to read the model'));
  const buf = toArrayBuffer(r.data);
  const ext = extOf(filePath);
  let object;
  if (ext === 'fbx') {
    object = new FBXLoader().parse(buf, '');
  } else if (ext === 'obj') {
    object = new OBJLoader().parse(new TextDecoder().decode(buf));
    const mat = new THREE.MeshStandardMaterial({ color: 0x9fb2c8, metalness: 0.25, roughness: 0.55 });
    object.traverse((o) => { if (o.isMesh) o.material = mat; });
  } else if (ext === 'stl') {
    const geo = new STLLoader().parse(buf);
    object = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: 0x9fb2c8, metalness: 0.25, roughness: 0.55 }));
  } else if (ext === 'gltf') {
    object = (await new GLTFLoader().parseAsync(new TextDecoder().decode(buf), '')).scene;
  }
  if (!object) throw new Error(L('无法解析该模型格式', 'Unsupported model format'));
  const glb = await new Promise((res, rej) => new GLTFExporter().parse(object, res, rej, { binary: true }));
  return new Uint8Array(glb);
}

/** 清空当前飞船，回到“导入模型制作新飞船”状态 */
function beginNewShip() {
  clearSceneObjects();
  state.classId = null;
  state.def = null;
  state.rawInstances = [];
  state.instanceIdx = -1;
  state.selected = null;
  state.newClassModelPath = null;
  state.newModelBinary = null;
  state.modelSourcePath = null;
  ncModelPath = null;
  cleanMark();
  $('class-select').value = '';
  $('ship-length').value = '';
  $('inst-select').innerHTML = `<option value="">${L('（暂无实例）', '(no instances yet)')}</option>`;
  $('inst-edit').innerHTML = L('新飞船创建后，再在这里配置同级舰。敌/友阵营在场景编辑器中部署时逐艘指定。', 'Once the new ship exists, configure sister ships here. Friendly/enemy is chosen per deployment in the Scene Editor.');
  $('new-class-form').classList.remove('hidden');
  $('nc-id').value = '';
  $('nc-name').value = '';
  $('nc-kind').value = 'ship';
  $('nc-length').value = '641';
  $('nc-model').textContent = L('未选择模型', 'No model selected');
  $('hull-section').classList.add('hidden');
  updateModelLabel();
  syncInteriorFields();
  setPage('ship');
  setStatus(L('导入一个模型（GLB / FBX / OBJ / STL），填写类 id 与名称，然后创建新飞船', 'Import a model (GLB / FBX / OBJ / STL), fill in the class id and name, then create the new ship'));
  $('nc-id')?.focus();
}

function bindNewClass() {
  $('btn-new-ship').addEventListener('click', beginNewShip);
  $('nc-cancel').addEventListener('click', () => {
    $('new-class-form').classList.add('hidden');
    if (!state.def && state.classes.length) openClass(state.classes[0].classId);
  });
  $('nc-pick').addEventListener('click', async () => {
    if (!API?.pickFile) { setStatus(L('浏览器模式无法选择模型', 'Picking a model is not available in browser mode'), false); return; }
    const r = await API.pickFile({ filters: [{ name: L('3D 模型', '3D Model'), extensions: ['glb', 'gltf', 'fbx', 'obj', 'stl'] }] });
    if (r?.ok && r.path) {
      ncModelPath = r.path;
      const ext = extOf(r.path);
      $('nc-model').textContent = `${r.path}${ext === 'glb' ? '' : L('  ·  将转换为 GLB', '  ·  will be converted to GLB')}`;
    }
  });
  $('nc-create').addEventListener('click', async () => {
    const id = $('nc-id').value.trim();
    const name = $('nc-name').value.trim() || id;
    const kind = $('nc-kind')?.value === 'station' ? 'station' : 'ship';
    const length_m = Math.max(1, Number($('nc-length').value) || 641);
    if (!/^[a-z0-9][a-z0-9-_]{0,63}$/i.test(id)) { setStatus(L('类 id 只能包含字母/数字/-/_，且不能以符号开头', 'Class id may only contain letters/digits/-/_ and cannot start with a symbol'), false); return; }
    if (!name) { setStatus(L('请填写名称', 'Please enter a name'), false); return; }
    if (!ncModelPath) { setStatus(L('请先选择模型文件', 'Please choose a model file first'), false); return; }
    if (!API?.saveClass) { setStatus(L('浏览器模式无法创建类文件夹', 'Creating a class folder is not available in browser mode'), false); return; }
    const def = normalizeShipDef({
      schemaVersion: 1, classId: id, id, name, shortName: name, class: name,
      faction: 'federation', role: 'friendly', playable: true,
      kind,
      defense: kind === 'station' ? { ...state.stationDefense } : undefined,
      dockingPorts: [],
      model: 'model.glb', length_m,
      orientation: { nose: '+Z', up: '+Y' },
      warp: { nacelles: [] },
      phaser: { ring: { center: [0, 0, 0], rotation_deg: [-90, 0, 0], radius_m: 150, tube_m: 2.4, color: DEFAULT_PHASER_COLOR }, beam_style: 'continuous', reload_s: 2, duration_s: 3.5, prepare_s: 0.6 },
      torpedo: { launchers: [], reload_s: 8, magazine: 5, burstInterval_s: 1, reserve: 100, speed_mps: 6000 },
      shield: { center: [0, 0, 0], radius: [255, 105, 348], color: '#4d8dff' },
      audio: {}, colliders: [],
    });
    try {
      const payload = { classId: id, classDef: def };
      if (extOf(ncModelPath) === 'glb') {
        payload.modelSourcePath = ncModelPath;
      } else {
        setStatus(L('正在把模型转换为 GLB…', 'Converting the model to GLB…'));
        payload.modelBinary = await convertToGlb(ncModelPath);
        payload.modelName = 'model.glb';
      }
      setStatus(L('创建类文件夹…', 'Creating class folder…'));
      const r = await API.saveClass(payload);
      if (!r?.ok) { setStatus(L('创建失败：', 'Create failed: ') + (r?.error || ''), false); return; }
      ncModelPath = null;
      $('new-class-form').classList.add('hidden');
      $('nc-id').value = '';
      $('nc-name').value = '';
      $('nc-model').textContent = L('未选择模型', 'No model selected');
      await refreshClassList(false);
      await openClass(id);
      setStatus(L(`已创建 <b>ships/${id}/</b> · ${name}，现在可以继续标点`, `Created <b>ships/${id}/</b> · ${name}; you can keep placing markers now`));
    } catch (e) {
      setStatus(L('导入失败：', 'Import failed: ') + (e?.message || e), false);
    }
  });
}

/** 挖空结果的材质是舰体原来的材质对象，只能销毁几何，不能跟着销毁材质 */
function disposeCarved() {
  if (!state.carvedHull) return;
  state.carvedHull.parent?.remove(state.carvedHull);
  state.carvedHull.geometry?.dispose();
  state.carvedHull = null;
}

/* ---------------------------------------------------------------- 附加模型（机库、吊舱等） */
// 模型文件放在类文件夹里（与主舰体同目录），变换全部用舰体局部坐标（米，+Z 船头）。
// 编辑器里每个附加模型是一个可直接用手柄拖动/旋转/缩放的 Group，挂在 shipRoot 下；
// 进游戏后 shipModel.js 的 loadShipAttachments 按同一份 ship.json 重建，保证所见即所得。

function attachModelUrl(a) {
  const m = a?.model || '';
  if (!m) return '';
  if (/^(app|https?):\/\//.test(m)) return m;
  return shipFileUrl(state.def, m);
}

function applyAttachTransform(g, a) {
  if (!g || !a) return;
  g.position.fromArray(a.position);
  g.rotation.set(a.rotation_deg[0] * D2R, a.rotation_deg[1] * D2R, a.rotation_deg[2] * D2R);
  g.scale.set(a.scale[0], a.scale[1], a.scale[2]);
}

/** 数值输入框改了之后，把配置里的变换同步回编辑器里的对象 */
function syncAttachTransform(index) {
  const a = state.def?.attachments?.[index];
  const g = state.attachList[index];
  if (!a || !g) return;
  applyAttachTransform(g, a);
  if (selectedAttachIndex() === index) syncAttachCarveHelper();
  if (a.carve?.enabled === true) applyCarve();
}

function disposeAttachments() {
  if (state.selected?.kind === 'attach' || state.selected?.kind === 'attachCarveDir') { state.selected = null; tc.detach(); }
  disposeAttachCarveHelper();
  if (state.attachGroup) {
    state.attachGroup.parent?.remove(state.attachGroup);
    disposeObject(state.attachGroup);
    state.attachGroup = null;
  }
  state.attachList = [];
  state.attachPending.clear();
}

/** 重新加载全部附加模型（来自类文件夹里的 GLB，或尚未保存的导入数据） */
async function loadAttachments() {
  if (state.attachGroup) {
    if (state.selected?.kind === 'attach') { state.selected = null; tc.detach(); }
    state.attachGroup.parent?.remove(state.attachGroup);
    disposeObject(state.attachGroup);
    state.attachGroup = null;
  }
  state.attachList = [];
  disposeAttachCarveHelper();
  const list = state.def?.attachments ?? [];
  if (!list.length) { applyPageVisibility(); renderMarkerLists(); if (state.modelGroup) applyCarve(); return; }
  const root = new THREE.Group();
  root.name = 'shipAttachments';
  state.attachGroup = root;
  state.shipRoot.add(root);
  let failed = 0;
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    let obj = null;
    try {
      const pend = state.attachPending.get(a);
      if (pend) {
        // 刚导入还没保存：第一次直接用已经解析好的对象，之后从内存里的 GLB 重新解析
        obj = pend.object || await parseShipAttachment(toArrayBuffer(pend.buffer));
        pend.object = null;
      } else {
        const url = attachModelUrl(a);
        if (url) obj = await loadShipAttachment(url);
      }
    } catch (e) {
      failed++;
      console.warn('EDITOR_ATTACH_LOAD_FAIL ' + (a?.model ?? '') + ' :: ' + (e?.message || e));
    }
    if (!obj) continue;
    const g = new THREE.Group();
    g.name = `attach_${i}`;
    g.userData.attachIndex = i;
    g.userData.attachVisibility = a.visibility === 'interior' ? 'interior' : 'always';
    g.add(obj);
    applyAttachTransform(g, a);
    root.add(g);
    state.attachList[i] = g;
  }
  if (failed) setStatus(L(`有 ${failed} 个附加模型加载失败（文件可能已被删除）`, `${failed} attached model(s) failed to load (file may be missing)`), false);
  applyPageVisibility();
  applyLightingPreview();
  renderMarkerLists();
  // 选中的附加模型保持选中，手柄重新挂到新的对象上
  if (state.selected?.kind === 'attach' || state.selected?.kind === 'attachCarveDir') {
    const i = state.selected.index;
    if (state.attachList[i]) { selectSel({ kind: state.selected.kind, index: i }); } else { selectSel(null); }
  } else syncAttachCarveHelper();
  if (state.modelGroup) applyCarve();
}

/** 整船旋转后：按新的 def.attachments 把编辑器里的附加模型摆到旋转后的位置 */
function refreshAttachTransforms() {
  const list = state.def?.attachments ?? [];
  for (let i = 0; i < list.length; i++) applyAttachTransform(state.attachList[i], list[i]);
  syncAttachCarveHelper();
  applyCarve();
}

function pickAttachment(e) {
  if (!state.attachGroup || !state.attachGroup.visible) return null;
  updateNdc(e);
  raycaster.setFromCamera(ndc, camera);
  const hits = raycaster.intersectObject(state.attachGroup, true);
  for (const h of hits) {
    for (let o = h.object; o && o !== state.attachGroup; o = o.parent) {
      if (o.userData?.attachIndex !== undefined) return o.userData.attachIndex;
    }
  }
  return null;
}

/**
 * 导入一个附加模型（按钮与自动化共用）：
 * 读取/转换 GLB → 编辑器里解析并居中 → 按合理初始大小放到舰体上方 → 加入 def.attachments（待保存）。
 */
async function importAttachment(filePath) {
  if (!state.def || !state.classId) throw new Error(L('请先选择一个飞船类', 'Please pick a ship class first'));
  let buffer; let sourcePath = null; let binary = null; let fileName;
  const base = String(filePath).split(/[\\/]/).pop();
  if (extOf(filePath) === 'glb') {
    setStatus(L('读取附加模型…', 'Reading attached model…'));
    const f = await API.readFile(filePath);
    if (!f?.ok) throw new Error(f?.error || L('读取模型失败', 'Failed to read the model'));
    buffer = toArrayBuffer(f.data);
    sourcePath = filePath;
    fileName = base;
  } else {
    setStatus(L('正在把附加模型转换为 GLB…', 'Converting the attached model to GLB…'));
    binary = await convertToGlb(filePath);
    buffer = toArrayBuffer(binary);
    fileName = base.replace(/\.[^.]+$/, '') + '.glb';
  }
  const obj = await parseShipAttachment(toArrayBuffer(buffer));
  obj.updateMatrixWorld(true);
  const size = new THREE.Box3().setFromObject(obj).getSize(new THREE.Vector3());
  const longest = Math.max(size.x, size.y, size.z) || 1;
  // 初始大小：最长边 = 舰长的 10%；初始位置：舰体包围盒正上方，一眼看得到
  const scale = Math.max(1e-4, (Math.max(1, state.def.length_m) * 0.1) / longest);
  const top = state.bbox.isEmpty() ? 0 : state.bbox.max.y;
  const att = {
    name: fileName.replace(/\.[^.]+$/, '') || '附件',
    model: `pending_${state.def.attachments.length}_${fileName}`,
    position: [0, round(top + (size.y * scale) / 2, 1), 0],
    rotation_deg: [0, 0, 0],
    scale: [round(scale, 5), round(scale, 5), round(scale, 5)],
    visibility: 'always',
    carve: { enabled: false, dir: [0, 0, 1], length_m: 3000, padding_m: 0 },
  };
  state.def.attachments.push(att);
  state.attachPending.set(att, { sourcePath, binary, fileName, buffer, object: obj });
  await loadAttachments();
  selectSel({ kind: 'attach', index: state.def.attachments.length - 1 });
  markDirty();
  setStatus(L(
    `<b>${att.name}</b> 已导入：用移动 / 旋转 / 缩放手柄摆到舰体上，保存类文件夹后进游戏生效`,
    `<b>${att.name}</b> imported: place it with the move / rotate / scale gizmo; save the class folder to use it in game`,
  ));
  return att;
}

function bindAttachUI() {
  $('at-pick')?.addEventListener('click', async () => {
    if (!state.def || !state.classId) { setStatus(L('先创建或选择一艘飞船', 'Create or pick a ship first'), false); return; }
    if (!API?.pickFile) { setStatus(L('浏览器模式无法选择模型', 'Picking a model is not available in browser mode'), false); return; }
    const r = await API.pickFile({
      filters: [{ name: L('3D 模型', '3D Model'), extensions: ['glb', 'gltf', 'fbx', 'obj', 'stl'] }],
    });
    if (!r?.ok || !r.path) return;
    try {
      await importAttachment(r.path);
    } catch (e) {
      setStatus(L('导入附加模型失败：', 'Failed to import the attached model: ') + (e?.message || e), false);
    }
  });
}

/* ---------------------------------------------------------------- 舰桥内饰 / 室内视角 */
const previewCamera = new THREE.PerspectiveCamera(60, 1, 0.05, 200000);
let pvOn = false;
let pvYaw = 0;
let pvPitch = 0;

function interiorUrl() {
  const it = state.def?.interior;
  if (!it?.model) return '';
  if (/^(app|https?):\/\//.test(it.model)) return it.model;
  return shipFileUrl(state.def, it.model);
}

/** 是否使用「飞船模型自带内饰」（不加载独立内饰模型、不挖空） */
function interiorIsBuiltIn() {
  return state.def?.interior?.source === 'hull';
}

/** 主舰体是否显示：临时隐藏开关，或本页正在看挖空效果（内饰页）时才收起原舰体 */
function refreshHullVisibility() {
  if (!state.modelGroup) return;
  // 挖空结果在内饰页和附加模型页都直接显示（自带内饰船也可能按附加模型推子挖空）
  const showCarved = !!state.carvedHull && (state.page === 'interior' || state.page === 'attach');
  if (state.carvedHull) state.carvedHull.visible = showCarved;
  state.modelGroup.visible = !(state.hideHull || showCarved);
}

function setHideHull(on) {
  state.hideHull = !!on;
  refreshHullVisibility();
  syncInteriorFields();
}

function applyInteriorTransform() {
  const g = state.interiorGroup;
  const it = state.def?.interior;
  if (!g || !it) return;
  // 与游戏同一套 interiorMatrix：默认 autoFit 时用自动归一化缩放，否则用手动 scale
  const p = new THREE.Vector3();
  const q = new THREE.Quaternion();
  const s = new THREE.Vector3();
  interiorMatrix(state.def).decompose(p, q, s);
  g.position.copy(p);
  g.quaternion.copy(q);
  g.scale.copy(s);
}

/** 把解析好的内饰场景装进编辑器（导入后立刻能预览，不必先保存） */
function setInteriorObject(scene3d) {
  if (state.interiorGroup) {
    state.shipRoot.remove(state.interiorGroup);
    disposeObject(state.interiorGroup);
  }
  const group = new THREE.Group();
  group.name = 'bridgeInterior';
  group.add(scene3d);
  // 与游戏一致：模型加载后按坐姿眼高自动登记归一化缩放（按模型原始局部坐标测包围盒）
  registerInteriorFit(state.def, scene3d);
  // 内饰模型完全按原样渲染：不改自发光、不改材质，所见即游戏里所见
  state.interiorGroup = group;
  state.shipRoot.add(group);
  applyInteriorTransform();
  applyPageVisibility();
  applyCarve();
  selectSel({ kind: 'interior', index: 0 });
  syncInteriorFields();
}

function removeInterior() {
  if (state.selected?.kind === 'interior') tc.detach();
  if (state.interiorGroup) {
    state.shipRoot.remove(state.interiorGroup);
    disposeObject(state.interiorGroup);
    state.interiorGroup = null;
  }
  if (state.carvedHull) {
    disposeCarved();
  }
  clearInteriorFit(state.def);
  refreshHullVisibility();
  syncInteriorFields();
}

async function loadInteriorModel() {
  removeInterior();
  if (interiorIsBuiltIn()) { syncInteriorFields(); return; }   // 自带内饰：没有独立模型要加载
  const url = interiorUrl();
  if (!url) return;
  try {
    setStatus(L('加载内饰模型…', 'Loading interior model…'));
    const gltf = await new GLTFLoader().loadAsync(url);
    setInteriorObject(gltf.scene);
    const fit = getInteriorFit(state.def);
    setStatus(L(
      `内饰模型：${state.def.interior.model}${fit ? `（自动归一化 缩放 ${fit.scale.toFixed(5)} · 眼高 ${fit.eyeHeight_m.toFixed(2)} m · 净高 ${fit.roomHeight_m.toFixed(2)} m）` : ''}`,
      `Interior model: ${state.def.interior.model}${fit ? ` (auto-fit scale ${fit.scale.toFixed(5)} · eye ${fit.eyeHeight_m.toFixed(2)} m · ceiling ${fit.roomHeight_m.toFixed(2)} m)` : ''}`,
    ));
  } catch (e) {
    setStatus(L('内饰模型加载失败：', 'Failed to load the interior model: ') + (e?.message || e), false);
  }
}

/** 自动挖空：内饰最大包围矩形沿 +Z 推的柱体 + 各附加模型启用的“推子”柱体，一起与舰体布尔相减 */
function applyCarve() {
  disposeCarved();
  if (!state.modelGroup || !state.def) { refreshHullVisibility(); return null; }
  const it = state.def.interior;
  const prisms = [];
  // 舰桥内饰柱体（自带内饰不挖）
  if (!interiorIsBuiltIn() && it && it.carve?.enabled !== false && state.interiorGroup) {
    const box = interiorBox(state.interiorGroup);
    if (!box.isEmpty()) {
      const p = carvePrism(box, state.def);
      if (p) prisms.push(p);
    }
  }
  // 附加模型推子柱体（每个启用的附件沿自己的方向推，截面宽度取该方向下的自身投影）
  if (state.attachGroup && state.def.attachments?.length) {
    prisms.push(...attachmentCarvePrisms(state.modelGroup, state.attachGroup, state.def));
  }
  if (!prisms.length) { refreshHullVisibility(); return null; }
  const t0 = performance.now();
  let r = null;
  try {
    r = carveHull(state.modelGroup, prisms);
  } catch (e) {
    setStatus(L('挖空失败：', 'Cutout failed: ') + (e?.message || e), false);
    refreshHullVisibility();
    return null;
  }
  if (!r) { refreshHullVisibility(); return null; }
  const mesh = new THREE.Mesh(r.geometry, r.materials.length > 1 ? r.materials : r.materials[0]);
  mesh.name = 'hullCarved';
  state.shipRoot.add(mesh);
  state.carvedHull = mesh;
  refreshHullVisibility();
  setStatus(L(
    `已挖空：${prisms.length} 个柱体（${(performance.now() - t0).toFixed(0)} ms）`,
    `Cut out: ${prisms.length} prism(s) (${(performance.now() - t0).toFixed(0)} ms)`,
  ));
  return prisms[0];
}

/* -------- 附加模型“推子挖空”辅助：方向手柄（橙色箭头，可拖动）+ 柱体半透明预览 -------- */
function selectedAttachIndex() {
  const k = state.selected?.kind;
  return (k === 'attach' || k === 'attachCarveDir') ? state.selected.index : -1;
}

function disposeAttachCarveHelper() {
  const h = state.attachCarveHelper;
  if (!h) return;
  h.group?.parent?.remove(h.group);
  if (h.group) disposeObject(h.group);
  state.attachCarveHelper = null;
}

/** 按当前选中的附加模型重建推子方向手柄与柱体预览（启用挖空后才显示柱体） */
function syncAttachCarveHelper() {
  disposeAttachCarveHelper();
  const idx = selectedAttachIndex();
  const a = idx >= 0 ? state.def?.attachments?.[idx] : null;
  const holder = idx >= 0 ? state.attachList?.[idx] : null;
  if (!a || !holder || !state.shipRoot) { refreshSelectables(); applyPageVisibility(); return; }
  if (!a.carve) a.carve = { enabled: false, dir: [0, 0, 1], length_m: 3000, padding_m: 0 };
  state.shipRoot.updateMatrixWorld(true);
  const box = interiorBox(holder);
  if (box.isEmpty()) { refreshSelectables(); applyPageVisibility(); return; }
  const group = new THREE.Group();
  group.name = 'attachCarveHelper';
  const center = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3());
  const arrowLen = Math.max(1.5, Math.max(size.x, size.y, size.z) * 0.75);
  const dir = new THREE.Vector3().fromArray(a.carve.dir ?? [0, 0, 1]);
  if (dir.lengthSq() < 1e-10) dir.set(0, 0, 1);
  dir.normalize();
  // 方向手柄：橙色圆锥箭头 + 球形抓手，本地 +Z 指向推进方向
  const handle = new THREE.Group();
  handle.name = 'attachCarveDirHandle';
  handle.position.copy(center).addScaledVector(dir, arrowLen);
  handle.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), dir);
  const hMat = new THREE.MeshBasicMaterial({ color: 0xffb347, transparent: true, opacity: 0.95 });
  const knob = new THREE.Mesh(new THREE.SphereGeometry(arrowLen * 0.16, 16, 12), hMat);
  knob.userData.sel = { kind: 'attachCarveDir', index: idx };
  const cone = new THREE.Mesh(new THREE.ConeGeometry(arrowLen * 0.13, arrowLen * 0.34, 14), hMat);
  cone.rotation.x = Math.PI / 2;   // 锥尖朝本地 +Z（即推进方向）
  cone.userData.sel = { kind: 'attachCarveDir', index: idx };
  handle.add(knob, cone);
  group.add(handle);
  group.visible = state.page === 'attach';
  state.shipRoot.add(group);
  const h = { group, handle, prismMesh: null, center, box, arrowLen, index: idx };
  state.attachCarveHelper = h;
  updateAttachCarvePreview(h, a);
  refreshSelectables();
  applyPageVisibility();
}

/** 刷新/重建推子柱体半透明预览（仅当该附件启用了挖空） */
function updateAttachCarvePreview(h, a) {
  if (!h) return;
  if (h.prismMesh) {
    h.group.remove(h.prismMesh);
    h.prismMesh.geometry?.dispose?.();
    h.prismMesh.material?.dispose?.();
    h.prismMesh = null;
  }
  if (!a?.carve?.enabled) return;
  const prism = attachmentCarvePrism(h.box, a);
  if (!prism) return;
  const geo = buildPrismGeometry(prism);
  const mat = new THREE.MeshBasicMaterial({
    color: 0xffa53a, transparent: true, opacity: 0.15, depthWrite: false, side: THREE.DoubleSide,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'attachCarvePrism';
  mesh.renderOrder = 1;
  h.prismMesh = mesh;
  h.group.add(mesh);
}

/* -------- 室内预设相机：列表 / 别名同步 / 3D 标记 -------- */
function interiorCamList() {
  const it = state.def?.interior;
  if (!it) return [];
  if (!Array.isArray(it.cameras) || !it.cameras.length) {
    const c = it.camera && typeof it.camera === 'object' ? it.camera : {};
    it.cameras = [{
      position: Array.isArray(c.position) ? c.position.slice(0, 3) : [0, 1.6, -2.4],
      yaw_deg: Number(c.yaw_deg) || 0,
      pitch_deg: Number(c.pitch_deg) || 0,
    }];
  }
  return it.cameras;
}

function activeInteriorCam() {
  const list = interiorCamList();
  if (!list.length) return null;
  state.interiorCamIdx = (((state.interiorCamIdx | 0) % list.length) + list.length) % list.length;
  return list[state.interiorCamIdx];
}

/** 兼容旧读法：def.interior.camera 始终等于第 1 个预设 */
function syncInteriorCameraAlias() {
  const it = state.def?.interior;
  if (!it) return;
  const list = interiorCamList();
  if (!list.length) return;
  const c = list[0];
  it.camera = { position: c.position.slice(0, 3), yaw_deg: c.yaw_deg, pitch_deg: c.pitch_deg };
}

function refreshInteriorCamMarkers() {
  const g = state.interiorCamGroup;
  if (!g) return;
  g.children.forEach((p, i) => {
    const mat = p.userData.mat;
    if (!mat) return;
    const active = i === state.interiorCamIdx;
    mat.color.setHex(active ? 0xffa53a : 0x4cc3ff);
    mat.emissive.setHex(active ? 0x5a2f00 : 0x123a4d);
  });
  renderInteriorCamPresets();
}

function renderInteriorCamPresets() {
  const box = $('it-cam-list');
  if (!box || !state.def?.interior) return;
  const list = interiorCamList();
  box.innerHTML = '';
  list.forEach((c, i) => {
    const b = document.createElement('button');
    b.textContent = i === 0 ? L(`相机 ${i + 1}（默认）`, `Camera ${i + 1} (default)`) : L(`相机 ${i + 1}`, `Camera ${i + 1}`);
    b.classList.toggle('on', i === state.interiorCamIdx);
    b.addEventListener('click', () => setActiveInteriorCam(i));
    box.appendChild(b);
  });
}

/** 按当前内饰摆放/来源，把每个相机标记同步到真实位姿 */
function refreshInteriorCamPose() {
  const g = state.interiorCamGroup;
  const list = interiorCamList();
  if (!g || !state.def) return;
  for (let i = 0; i < g.children.length && i < list.length; i++) {
    if (tc.dragging && state.selected?.kind === 'interiorCam' && state.selected.index === i) continue;
    const pose = interiorCameraPose(state.def, i);
    g.children[i].position.copy(pose.position);
    g.children[i].quaternion.copy(pose.quaternion);
  }
}

/** 重新生成预设相机标记：每个预设一个相机造型（机身 + 朝前的镜头锥），橙色 = 当前，青蓝 = 其它 */
function buildInteriorCameras() {
  if (state.interiorCamGroup) {
    state.shipRoot?.remove(state.interiorCamGroup);
    disposeObject(state.interiorCamGroup);
    state.interiorCamGroup = null;
  }
  const it = state.def?.interior;
  const list = interiorCamList();
  if (!it || !list.length || !state.shipRoot) { refreshSelectables(); return; }
  const g = new THREE.Group();
  g.name = 'interiorCameras';
  const s = clamp((state.def.length_m || 100) * 0.01, 1.5, 6);   // 标记尺寸随舰体长度缩放（米）
  const bodyGeo = new THREE.BoxGeometry(s, s * 0.65, s * 1.3);
  const lensGeo = new THREE.ConeGeometry(s * 0.6, s * 1.4, 16);
  list.forEach((c, i) => {
    const pose = interiorCameraPose(state.def, i);
    const proxy = new THREE.Object3D();
    proxy.name = `interiorCam_${i}`;
    proxy.position.copy(pose.position);
    proxy.quaternion.copy(pose.quaternion);
    proxy.userData.camIndex = i;
    const mat = new THREE.MeshPhongMaterial({
      color: 0x4cc3ff, emissive: 0x123a4d, transparent: true, opacity: 0.92,
      depthTest: true, side: THREE.DoubleSide,      // 真实遮挡：被舰体/内饰挡住就看不到，方便判断相机在模型里的真实位置
    });
    proxy.userData.mat = mat;
    const body = new THREE.Mesh(bodyGeo, mat);
    body.userData.sel = { kind: 'interiorCam', index: i };
    const lens = new THREE.Mesh(lensGeo, mat);
    lens.rotation.x = -Math.PI / 2;        // 锥尖朝相机前方（-Z）
    lens.position.z = -(s * 0.65 + s * 0.7);
    lens.userData.sel = { kind: 'interiorCam', index: i };
    proxy.add(body, lens);
    g.add(proxy);
  });
  g.visible = state.page === 'interior';
  state.interiorCamGroup = g;
  state.shipRoot.add(g);
  refreshSelectables();
  refreshInteriorCamMarkers();
  applyPageVisibility();
}

function setActiveInteriorCam(i, { select = true } = {}) {
  const list = interiorCamList();
  if (!list.length) return;
  state.interiorCamIdx = (((i | 0) % list.length) + list.length) % list.length;
  pvYaw = 0;
  pvPitch = 0;
  refreshInteriorCamMarkers();
  renderInteriorCamFields();
  if (select) selectSel({ kind: 'interiorCam', index: state.interiorCamIdx });
}

function addInteriorCamera() {
  const list = interiorCamList();
  if (!state.def?.interior || !list.length) return;
  const src = activeInteriorCam();
  // 复制当前相机，沿其右侧偏 1.5 米，避免两个标记重叠不好点
  const yaw = src.yaw_deg * D2R;
  const nc = {
    position: [
      round(src.position[0] - Math.cos(yaw) * 1.5, 3),
      round(src.position[1], 3),
      round(src.position[2] + Math.sin(yaw) * 1.5, 3),
    ],
    yaw_deg: src.yaw_deg,
    pitch_deg: src.pitch_deg,
  };
  list.push(nc);
  state.interiorCamIdx = list.length - 1;
  syncInteriorCameraAlias();
  markDirty();
  buildInteriorCameras();
  renderInteriorCamFields();
  selectSel({ kind: 'interiorCam', index: state.interiorCamIdx });
  setStatus(L(`已添加预设相机 ${list.length}（拖动标记或方向键微调到想要的位置）`, `Preset camera ${list.length} added (drag the marker or use the arrow keys to position it)`));
}

function deleteInteriorCamera() {
  const list = interiorCamList();
  if (!state.def?.interior || !list.length) return;
  if (list.length <= 1) {
    setStatus(L('至少保留 1 个预设相机（第 1 个是默认相机）', 'At least one preset camera must remain (preset 1 is the default)'), false);
    return;
  }
  const i = state.interiorCamIdx;
  list.splice(i, 1);
  state.interiorCamIdx = Math.min(i, list.length - 1);
  syncInteriorCameraAlias();
  markDirty();
  buildInteriorCameras();
  renderInteriorCamFields();
  selectSel({ kind: 'interiorCam', index: state.interiorCamIdx });
  setStatus(L(`已删除预设相机，剩余 ${list.length} 个`, `Preset camera deleted, ${list.length} remaining`));
}

/* -------- 相机微调：方向键 + P/L（按当前预设相机朝向的前后/左右/上下微移） -------- */
function nudgeInteriorCamera(which, fast) {
  const it = state.def?.interior;
  const cam = activeInteriorCam();
  if (!it || !cam) return;
  const step = fast ? 1 : 0.1;
  const yaw = cam.yaw_deg * D2R;
  const pitch = cam.pitch_deg * D2R;
  const fwd = new THREE.Vector3(
    Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch),
  ).normalize();
  const right = new THREE.Vector3().crossVectors(fwd, new THREE.Vector3(0, 1, 0)).normalize();
  const p = new THREE.Vector3().fromArray(cam.position);
  if (which === 'fwd') p.addScaledVector(fwd, step);
  else if (which === 'back') p.addScaledVector(fwd, -step);
  else if (which === 'left') p.addScaledVector(right, -step);
  else if (which === 'right') p.addScaledVector(right, step);
  else if (which === 'up') p.y += step;
  else if (which === 'down') p.y -= step;
  cam.position = [round(p.x, 3), round(p.y, 3), round(p.z, 3)];
  syncInteriorCameraAlias();
  markDirty();
  renderInteriorCamFields();
  refreshInteriorCamPose();
}

function renderInteriorCamFields() {
  const box = $('it-cam-fields');
  if (!box || !state.def) return;
  renderInteriorCamPresets();
  box.innerHTML = '';
  const c = activeInteriorCam();
  if (!c) return;
  const touch = () => { syncInteriorCameraAlias(); refreshInteriorCamPose(); markDirty(); };
  addVecRow(box, L('偏移 m', 'Offset m'), c.position, touch, 0.1);
  addRow(box, L('左右 yaw°', 'Yaw°'), c.yaw_deg, (v) => { c.yaw_deg = v; touch(); }, 1);
  addRow(box, L('上下 pitch°', 'Pitch°'), c.pitch_deg, (v) => { c.pitch_deg = v; touch(); }, 1);
}

function syncInteriorFields() {
  const it = state.def?.interior;
  const hull = interiorIsBuiltIn();
  if ($('it-src-model')) $('it-src-model').classList.toggle('primary', !hull);
  if ($('it-src-hull')) $('it-src-hull').classList.toggle('primary', hull);
  // 自带内饰模式下：独立模型/挖空这些控件用不上，置灰
  for (const id of ['it-pick', 'it-remove', 'it-carve', 'it-carve-apply', 'it-carve-forward', 'it-carve-pad']) {
    const el = $(id);
    if (el) el.disabled = hull;
  }
  if ($('it-model')) {
    $('it-model').textContent = hull
      ? L('使用飞船模型自带内饰：无需单独内饰模型，直接进船模内部看', "Using the ship model's built-in interior: no separate interior model needed")
      : (it?.model
        ? L(`当前内饰模型：${it.model}`, `Current interior model: ${it.model}`)
        : L('未配置内饰', 'No interior configured'));
  }
  if ($('it-enable')) {
    $('it-enable').textContent = it?.configured
      ? L('标记：已配置内饰（游戏 I 键可切室内）', 'Flag: interior configured (press I in game for interior view)')
      : L('标记：未配置内饰（I 键不切室内）', 'Flag: no interior configured (I does nothing)');
    $('it-enable').classList.toggle('on', !!it?.configured);
  }
  if ($('it-hide-hull')) {
    $('it-hide-hull').textContent = L(`隐藏主舰体：${state.hideHull ? '开' : '关'}`, `Hide main hull: ${state.hideHull ? 'On' : 'Off'}`);
    $('it-hide-hull').classList.toggle('on', state.hideHull);
  }
  if ($('it-carve')) {
    const on = it?.carve?.enabled !== false;
    $('it-carve').textContent = L(`挖空舰体：${on ? '开' : '关'}`, `Hull cutout: ${on ? 'On' : 'Off'}`);
    $('it-carve').classList.toggle('on', on);
  }
  if ($('it-carve-forward')) $('it-carve-forward').value = String(round(it?.carve?.forward_m ?? 3000));
  if ($('it-carve-pad')) $('it-carve-pad').value = String(round(it?.carve?.padding_m ?? 0.6, 2));
  if ($('it-preview')) {
    $('it-preview').textContent = L(`预览窗：${pvOn ? '开' : '关'}`, `Preview window: ${pvOn ? 'On' : 'Off'}`);
    $('it-preview').classList.toggle('on', pvOn);
  }
  refreshInteriorCamPose();
  renderInteriorCamFields();
}

/* -------- 实时预览窗：主渲染器在窗体内再补一次室内相机 -------- */
function setPreview(on) {
  pvOn = !!on;
  $('ed-preview').classList.toggle('hidden', !pvOn);
  if (pvOn && state.def?.interior) {
    const it = state.def.interior;
    pvYaw = 0;
    pvPitch = 0;
    // 第一次打开预览时没有内饰模型就先给个提示，不让窗口空着；自带内饰直接用船模，不需要内饰模型
    if (interiorIsBuiltIn()) setStatus(L('预览：相机直接放在飞船模型内部（自带内饰）', 'Preview: camera sits inside the ship model (built-in interior)'));
    else if (!state.interiorGroup) setStatus(L('还没有内饰模型：先“导入内饰模型…”', 'No interior model yet: use "Import Interior Model…" first'), false);
    else void it;
  }
  syncInteriorFields();
}

function previewPose() {
  activeInteriorCam();
  const pose = interiorCameraPose(state.def, state.interiorCamIdx);
  if (!pvYaw && !pvPitch) return pose;
  const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(pvPitch, pvYaw, 0, 'YXZ'));
  return { position: pose.position, quaternion: pose.quaternion.clone().multiply(q) };
}

function renderPreview() {
  if (!pvOn || state.page !== 'interior' || !state.def?.interior) return;
  const hull = interiorIsBuiltIn();
  if (hull ? !state.modelGroup : (!state.def.interior.model || !state.interiorGroup)) return;
  const el = $('pv-body');
  if (!el) return;
  const r = el.getBoundingClientRect();
  if (r.width < 16 || r.height < 16) return;

  const pose = previewPose();
  previewCamera.aspect = r.width / r.height;
  previewCamera.fov = CONFIG.camera.interiorFovDeg ?? 50;   // 与游戏内室内默认视野角一致
  previewCamera.near = 0.03;
  previewCamera.far = 200000;
  previewCamera.updateProjectionMatrix();
  // 编辑器 shipRoot 是单位变换，所以舰体局部坐标 == 世界坐标
  previewCamera.position.copy(pose.position);
  previewCamera.quaternion.copy(pose.quaternion);
  previewCamera.updateMatrixWorld();

  const hidden = [];
  const hideList = [
    state.markerGroup, state.ringProxy, state.ringPreviewGroup, state.shieldProxy,
    state.bowGroup, state.navGroup, grid, tc.getHelper(),
    state.interiorCamGroup, state.attachCarveHelper?.group,
  ];
  for (const o of hideList) if (o) { hidden.push([o, o.visible]); o.visible = false; }
  const bg = scene.background;
  scene.background = new THREE.Color(0x070b12);   // 室内看出去是太空，别用编辑器的浅灰底

  const prevClear = renderer.getClearColor(new THREE.Color());
  const prevAlpha = renderer.getClearAlpha();
  const y = innerHeight - r.bottom;
  renderer.setScissorTest(true);
  renderer.setViewport(r.left, y, r.width, r.height);
  renderer.setScissor(r.left, y, r.width, r.height);
  renderer.render(scene, previewCamera);
  renderer.setScissorTest(false);
  renderer.setViewport(0, 0, innerWidth, innerHeight);
  renderer.setClearColor(prevClear, prevAlpha);

  scene.background = bg;
  for (const [o, v] of hidden) o.visible = v;
}

function bindPreviewWindow() {
  const box = $('ed-preview');
  const head = $('pv-head');
  const body = $('pv-body');
  const grip = $('pv-resize');
  if (!box || !head || !body || !grip) return;
  let drag = null;
  head.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const r = box.getBoundingClientRect();
    drag = { mode: 'move', dx: e.clientX - r.left, dy: e.clientY - r.top };
  });
  grip.addEventListener('mousedown', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const r = box.getBoundingClientRect();
    drag = { mode: 'resize', x: e.clientX, y: e.clientY, w: r.width, h: r.height };
  });
  body.addEventListener('mousedown', (e) => {
    e.preventDefault();
    drag = { mode: 'look', x: e.clientX, y: e.clientY };
    setStatus(L('预览环视：鼠标往左滑 = 视角往左转，往右/上/下同理', 'Preview look-around: slide left = turn left; right/up/down work the same way'));
  });
  window.addEventListener('mousemove', (e) => {
    if (!drag) return;
    if (drag.mode === 'move') {
      box.style.left = `${e.clientX - drag.dx}px`;
      box.style.top = `${e.clientY - drag.dy}px`;
      box.style.bottom = 'auto';
      box.style.transform = 'none';
    } else if (drag.mode === 'resize') {
      box.style.width = `${Math.max(220, drag.w + (e.clientX - drag.x))}px`;
      box.style.height = `${Math.max(150, drag.h + (e.clientY - drag.y))}px`;
    } else {
      // 与游戏内一致：鼠标往左滑 = 视角往左转，往右同理；上下也是拖动方向就是视线方向
      pvYaw -= (e.clientX - drag.x) * 0.0032;
      pvPitch -= (e.clientY - drag.y) * 0.0026;
      pvPitch = clamp(pvPitch, -1.45, 1.45);
      drag.x = e.clientX;
      drag.y = e.clientY;
    }
  });
  window.addEventListener('mouseup', () => { drag = null; });
}

/* -------- 内饰页按键：方向键微移 / P、L 上下 -------- */
window.addEventListener('keydown', (e) => {
  if (state.page !== 'interior' || !state.def?.interior) return;
  const tag = e.target?.tagName;
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
  const map = {
    arrowup: 'fwd', arrowdown: 'back', arrowleft: 'left', arrowright: 'right', p: 'up', l: 'down',
  };
  const which = map[e.key.toLowerCase()];
  if (!which) return;
  e.preventDefault();
  nudgeInteriorCamera(which, e.shiftKey);
});

function bindInteriorUI() {
  // 内饰来源切换：独立内饰模型 <-> 飞船模型自带内饰
  $('it-src-model')?.addEventListener('click', () => {
    const it = state.def?.interior;
    if (!it || it.source !== 'hull') return;
    it.source = 'model';
    it.autoFit = true;
    markDirty();
    if (it.model) { void loadInteriorModel(); }
    else { removeInterior(); syncInteriorFields(); }
    setStatus(L('内饰来源：独立内饰模型（先“导入内饰模型…”）', 'Interior source: separate interior model (use "Import Interior Model…" first)'));
  });
  $('it-src-hull')?.addEventListener('click', () => {
    const it = state.def?.interior;
    if (!it || it.source === 'hull') return;
    it.source = 'hull';
    it.configured = true;      // 选了自带内饰即视为已启用（游戏里 I 键可切室内）
    removeInterior();          // 收起独立内饰模型与挖空结果
    markDirty();
    syncInteriorFields();
    setStatus(L('内饰来源：飞船模型自带内饰——把相机坐标调到船模内部即可（坐标=舰体局部坐标，米）', 'Interior source: ship model built-in interior — place the camera inside the hull model (hull-local meters)'));
  });

  $('it-pick')?.addEventListener('click', async () => {
    if (!state.def) { setStatus(L('先创建或选择一艘飞船', 'Create or pick a ship first'), false); return; }
    if (!API?.pickFile) { setStatus(L('浏览器模式无法选择模型', 'Picking a model is not available in browser mode'), false); return; }
    const r = await API.pickFile({
      filters: [{ name: L('3D 模型', '3D Model'), extensions: ['glb', 'gltf', 'fbx', 'obj', 'stl'] }],
    });
    if (!r?.ok || !r.path) return;
    try {
      setStatus(L('读取内饰模型…', 'Reading interior model…'));
      if (extOf(r.path) === 'glb') {
        state.interiorSourcePath = r.path;
        state.interiorBinary = null;
        state.def.interior.model = String(r.path).split(/[\\/]/).pop();
        const f = await API.readFile(r.path);
        if (!f?.ok) throw new Error(f?.error || L('读取模型失败', 'Failed to read the model'));
        const gltf = await new GLTFLoader().parseAsync(toArrayBuffer(f.data), '');
        setInteriorObject(gltf.scene);
      } else {
        setStatus(L('正在把内饰模型转换为 GLB…', 'Converting the interior model to GLB…'));
        const bin = await convertToGlb(r.path);
        state.interiorBinary = bin;
        state.interiorSourcePath = null;
        state.def.interior.model = 'interior.glb';
        const gltf = await new GLTFLoader().parseAsync(toArrayBuffer(bin), '');
        setInteriorObject(gltf.scene);
      }
      state.def.interior.source = 'model';
      state.def.interior.autoFit = true;
      state.def.interior.configured = true;
      markDirty();
      syncInteriorFields();
      setStatus(L(
        `内饰模型已就绪：${state.def.interior.model} · 保存类文件夹后写入 ships/${state.classId}/`,
        `Interior model ready: ${state.def.interior.model} · written to ships/${state.classId}/ when you save the class folder`,
      ));
    } catch (e) {
      setStatus(L('内饰模型导入失败：', 'Failed to import the interior model: ') + (e?.message || e), false);
    }
  });

  $('it-remove')?.addEventListener('click', () => {
    if (!state.def?.interior) return;
    state.def.interior.model = '';
    state.def.interior.configured = false;
    state.interiorSourcePath = null;
    state.interiorBinary = null;
    removeInterior();
    markDirty();
    setStatus(L('已移除内饰（保存后生效）', 'Interior removed (takes effect after saving)'));
  });

  $('it-enable')?.addEventListener('click', () => {
    const it = state.def?.interior;
    if (!it) return;
    if (it.source !== 'hull' && !it.model) { setStatus(L('先导入内饰模型，再勾“已配置内饰”', 'Import an interior model first, then enable "interior configured"'), false); return; }
    it.configured = !it.configured;
    markDirty();
    syncInteriorFields();
  });

  $('it-hide-hull')?.addEventListener('click', () => setHideHull(!state.hideHull));

  $('it-cam-add')?.addEventListener('click', () => addInteriorCamera());
  $('it-cam-del')?.addEventListener('click', () => deleteInteriorCamera());
  $('it-sel-model')?.addEventListener('click', () => {
    if (state.interiorGroup) selectSel({ kind: 'interior', index: 0 });
    else setStatus(L('当前没有独立内饰模型（自带内饰直接拖相机标记即可）', 'No separate interior model (built-in interior: just drag the camera markers)'), false);
  });

  $('it-reset-transform')?.addEventListener('click', () => {
    const it = state.def?.interior;
    if (!it) return;
    it.position = [0, 0, 0];
    it.rotation_deg = [0, 0, 0];
    it.scale = 1;
    applyInteriorTransform();
    markDirty();
    updateProperties();
    setStatus(L('内饰摆放已复位到舰体原点', 'Interior placement reset to the hull origin'));
  });

  $('it-carve')?.addEventListener('click', () => {
    const c = state.def?.interior?.carve;
    if (!c) return;
    c.enabled = c.enabled === false;
    markDirty();
    applyCarve();
    syncInteriorFields();
  });

  $('it-carve-apply')?.addEventListener('click', () => {
    applyCarve();
    updateProperties();
  });

  $('it-carve-forward')?.addEventListener('change', (e) => {
    const c = state.def?.interior?.carve;
    if (!c) return;
    c.forward_m = Math.max(1, Number(e.target.value) || 3000);
    markDirty();
    applyCarve();
  });

  $('it-carve-pad')?.addEventListener('change', (e) => {
    const c = state.def?.interior?.carve;
    if (!c) return;
    c.padding_m = Math.max(0, Number(e.target.value) || 0);
    markDirty();
    applyCarve();
  });

  $('it-preview')?.addEventListener('click', () => setPreview(!pvOn));
  $('it-preview-reset')?.addEventListener('click', () => {
    pvYaw = 0;
    pvPitch = 0;
    setStatus(L('预览视角已复位到保存的相机朝向', 'Preview view reset to the saved camera orientation'));
  });

  bindPreviewWindow();
}

/* ---------------------------------------------------------------- 绑定 UI */
function bindUI() {
  $('btn-whole-ship').addEventListener('click', () => setWholeShipMode(!state.wholeShip));
  $('class-select').addEventListener('change', (e) => {
    if (e.target.value) openClass(e.target.value);
    else beginNewShip();
  });
  $('btn-refresh').addEventListener('click', async () => { await refreshClassList(false); if (state.classId) await openClass(state.classId); });
  $('btn-del-class').addEventListener('click', async () => {
    if (!state.classId || !API?.deleteClass) { setStatus(L('无法删除：没有选中飞船类', 'Cannot delete: no ship class selected'), false); return; }
    const r = await API.deleteClass(state.classId);
    if (r?.ok) {
      state.classId = null;
      await refreshClassList(true);
    } else if (!r?.canceled) {
      setStatus(L('删除失败：', 'Delete failed: ') + (r?.error || L('未知错误', 'unknown error')), false);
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
    state.instanceAudioSources = {};
    renderInstanceFields();
  });
  $('btn-new-inst').addEventListener('click', () => $('inst-new-form').classList.toggle('hidden'));
  $('ni-cancel').addEventListener('click', () => $('inst-new-form').classList.add('hidden'));
  $('ni-create').addEventListener('click', createInstance);
  $('btn-del-inst').addEventListener('click', deleteInstance);

  for (const b of $('ed-nav').querySelectorAll('button[data-page]')) {
    b.addEventListener('click', () => setPage(b.dataset.page));
  }
  $('ed-toggle-pick')?.addEventListener('click', () => setSurfacePick(!state.surfacePick));
  $('ed-toggle-light')?.addEventListener('click', () => {
    const on = !state.interiorLights;
    setInteriorLights(on);
    if (state.def) {
      state.def.interior_lights = on;
      markDirty();
    }
  });
  for (const b of $('gizmo-btns').children) b.addEventListener('click', () => setGizmo(b.dataset.gizmo));

  // 语言切换按钮（HTML 静态文案由 i18n.applyDomLang 处理）
  const langBtn = $('btn-lang');
  const syncLangBtn = () => { if (langBtn) langBtn.textContent = isEn() ? '中文' : 'EN'; };
  langBtn?.addEventListener('click', () => toggleLang());
  onLangChange(() => {
    syncLangBtn();
    refreshLangUi();
  });
  syncLangBtn();

  bindClassFields();
  bindNewClass();
  bindInteriorUI();
  bindAttachUI();
  bindLightingUI();
  renderAudioFields();
}

/* ---------------------------------------------------------------- 主循环 */
function animate() {
  controls.update();
  composer.render();
  renderPreview();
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
loadStationDefense();

// 自动化/截图脚本用：与界面“全选整船”旋转等价（不落盘）
window.__shipEditor = {
  get def() { return state.def; },
  get modelGroup() { return state.modelGroup; },
  openClassById: (classId) => openClass(classId),
  rotateWholeShip(degX = 0, degY = 0, degZ = 0) {
    if (!state.def) return null;
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(degX * D2R, degY * D2R, degZ * D2R, 'XYZ'));
    commitWholeShip(q);
    return state.def.model_rotation_deg;
  },
  addDockPort(position, direction = [0, 0, 1], radius_m = null) {
    if (!state.def) return null;
    state.def.dockingPorts = state.def.dockingPorts ?? [];
    state.def.dockingPorts.push({
      position: position.slice(),
      direction,
      radius_m: radius_m ?? Math.max(2, round(state.def.length_m * 0.015, 1)),
    });
    buildMarkers();
    renderMarkerLists();
    markDirty();
    return state.def.dockingPorts.length;
  },
  // 自动化脚本用：跳过文件选择对话框，直接替换当前类的模型
  replaceModelWithPath: (filePath) => applyModelReplacement(filePath),
  // 内饰：切页 / 摆相机 / 开关隐藏舰体 / 重新挖空（自动化与截图脚本共用）
  openInteriorPage() { setPage('interior'); return state.page; },
  get interiorGroup() { return state.interiorGroup; },
  nudgeInteriorCamera,
  addInteriorCamera,
  deleteInteriorCamera,
  setActiveInteriorCam,
  applyCarve,
  setHideHullState: (on) => setHideHull(on),
  setPreviewState: (on) => setPreview(on),
  setInteriorPreviewLook(yaw = 0, pitch = 0) { pvYaw = yaw; pvPitch = pitch; },
  // 附加模型（机库等）：自动化与截图脚本共用
  get attachGroup() { return state.attachGroup; },
  get attachList() { return state.attachList; },
  openAttachPage() { setPage('attach'); return state.page; },
  importAttachmentWithPath: (filePath) => importAttachment(filePath),
  saveNow: () => saveClass(),
  syncAttachTransform,
  setAttachmentTransform(index, { position, rotation_deg, scale } = {}) {
    const a = state.def?.attachments?.[index];
    if (!a) return null;
    if (Array.isArray(position)) a.position = position.slice(0, 3);
    if (Array.isArray(rotation_deg)) a.rotation_deg = rotation_deg.slice(0, 3);
    if (Array.isArray(scale)) a.scale = scale.slice(0, 3);
    syncAttachTransform(index);
    markDirty();
    return { position: a.position, rotation_deg: a.rotation_deg, scale: a.scale };
  },
};

if (EDIT_CLASS) {
  refreshClassList(false).then(() => {
    if (state.classes.some((c) => c.classId === EDIT_CLASS)) openClass(EDIT_CLASS);
    else beginNewShip();
  });
} else if (NEW_MODE) {
  refreshClassList(false).then(() => beginNewShip());
} else {
  refreshClassList(true);
}
animate();
