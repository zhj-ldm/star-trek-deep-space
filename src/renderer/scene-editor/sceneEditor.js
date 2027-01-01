// 场景编辑器：真实比例太阳系视图 + 已完成飞船库 + 轨道/定点/巡逻部署。
//
// 坐标：编辑器显示日心坐标（太阳 = 原点），轨道距离按真实比例 1 AU = 100 场景单位。
// 星球/单位标记为了可读性做了视觉放大（星球按真实半径等比放大）；保存的是米制轨道高度。
// 单位标记 = 沿航向的锥形箭头（飞船）/ 八面体（空间站）：友舰绿色、敌舰红色，
// 按相机距离缩放保证远视距可见；只有选中/新建草稿才有面向相机的橙色选中环。
import * as THREE from 'three';
import { CSS2DRenderer, CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';
import { SOLAR_BODIES, SOLAR_BY_KEY, AU_m } from '../../shared/solar/solarBodies.js';
import { GALAXY_SYSTEMS } from '../../shared/galaxy/galaxyData.js';
import { GALAXY_PROFILES } from '../../shared/galaxy/galaxyProfiles.js';
import { warpSpeed } from '../../shared/config.js';
import {
  defaultOrbitKm, defaultOrbit, placementOf, orbitBasis,
  bodyHelioPos, orbitPositionHelio, instanceScenePos, gameToHelio,
} from '../../shared/scenario/scenario.js';
import { L, isEn, onLangChange, toggleLang } from '../../shared/i18n.js';

const SCALE = 100 / AU_m;            // 1 AU = 100 单位
const PLANETS = SOLAR_BODIES.filter((b) => b.type !== 'star');

// 六大星系行星（88 颗）作为部署目标：可以直接把整个视图切到该星系，
// 在星系本地坐标（主星 = 原点，1 AU = 100 单位）里部署飞船。
const GALAXY_BODY_LIST = [];
const GALAXY_BODY_BY_KEY = new Map();
const GALAXY_GROUPS = GALAXY_SYSTEMS.map((sys) => {
  const starProf = GALAXY_PROFILES[`gx:${sys.id}:star`];
  const origin = starProf ? gameToHelio(starProf.orbitPos_m) : [0, 0, 0];
  const planets = sys.planets.map((p) => {
    const key = `gx:${sys.id}:${p.id}`;
    const prof = GALAXY_PROFILES[key];
    const entry = {
      key,
      name: p.name,
      radius_m: prof?.radius_m ?? p.diameter_km * 500,
      helioPos_m: prof ? gameToHelio(prof.orbitPos_m) : origin.slice(),
      colorHex: p.color,
      orbitAu: p.orbit_au,
      systemId: sys.id,
      systemName: sys.name,
    };
    GALAXY_BODY_LIST.push(entry);
    GALAXY_BODY_BY_KEY.set(key, entry);
    return entry;
  });
  const home = planets.find((p, i) => sys.planets[i].id === sys.id)
    ?? planets.find((p, i) => sys.planets[i].cls === 'M')
    ?? planets[0];
  return {
    id: sys.id,
    name: sys.name,
    starName: sys.star.name,
    starColor: sys.star.color,
    origin_m: origin,
    homeKey: home?.key ?? null,
    maxAu: Math.max(1, ...sys.planets.map((p) => p.orbit_au ?? 1)),
    planets,
  };
});

// 视图系统：太阳系 + 六大星系。各视图共同比例尺，只是坐标原点不同。
const SOL_VIEW = {
  id: 'sol',
  name: '太阳系',
  starName: '太阳',
  starColor: '#ffdf9a',
  origin_m: [0, 0, 0],
  homeKey: 'earth',
  maxAu: 31,
  planets: PLANETS.filter((b) => b.helioPos_m).map((b) => ({
    key: b.key,
    name: b.name.split(' ')[0],
    radius_m: b.radius_m,
    helioPos_m: b.helioPos_m,
    color: new THREE.Color(...(b.mapColor ?? [0.6, 0.6, 0.6])),
  })),
};
const VIEW_SYSTEMS = [SOL_VIEW, ...GALAXY_GROUPS.map((g) => ({
  id: g.id,
  name: g.name,
  starName: g.starName,
  starColor: g.starColor,
  origin_m: g.origin_m,
  homeKey: g.homeKey,
  maxAu: g.maxAu,
  planets: g.planets.map((p) => ({
    key: p.key,
    name: p.name,
    radius_m: p.radius_m,
    helioPos_m: p.helioPos_m,
    color: new THREE.Color(p.colorHex),
  })),
}))];
const VIEW_BY_ID = new Map(VIEW_SYSTEMS.map((v) => [v.id, v]));
function bodySystemOf(key) { return GALAXY_BODY_BY_KEY.get(key)?.systemId ?? 'sol'; }
function defaultBodyKeyOf(view) { return view?.homeKey ?? view?.planets[0]?.key ?? 'earth'; }
/** 视图显示名：太阳系是本文件内的常量，切换语言后要跟着变；星系名来自数据文件，按原文显示 */
function viewLabel(view) {
  return view?.id === 'sol' ? L('太阳系', 'Solar System') : (view?.name ?? '');
}
function overviewDist(view) {
  return view?.id === 'sol' ? 3300 : Math.max(900, (view?.maxAu ?? 20) * 100 * 1.15);
}

const $ = (id) => document.getElementById(id);
const state = {
  classes: [],
  classMap: new Map(),
  instances: [],
  selectedId: null,
  selectedClassId: null,           // 左侧飞船库选中的型号（右侧出现「新建单舰 / 新建编队」按钮）
  draft: null,
  planetKey: 'earth',              // 当前部署目标星球（先在视图点星球，再点左侧飞船）
  viewSystem: 'sol',               // 当前 3D 视图所在星系（sol | 六星系 id）
  mode: 'select',                   // select | pick-body | pick-deep | patrol-add | dock-pick
  dirty: false,
  dir: '',
  world: null,                     // 当前编辑的世界 { id, name }
  newRole: 'friendly',             // 下一次创建（单舰/编队）的阵营，每次创建前由右侧选择
  fleetCount: 6,                   // 下一次「新建编队」的舰船数量
};
const form = {};                    // 当前编辑对象
const pickables = [];
const labelRoot = $('labels');
const inspector = $('inspector');
const statusEl = $('status');
const hintEl = $('hint');

function setStatus(text, kind = '') {
  statusEl.textContent = text;
  statusEl.style.color = kind === 'err' ? '#ff9b8a' : (kind === 'ok' ? '#5fe08a' : '');
}
function setHint(text) { hintEl.textContent = text; }
function markDirty() {
  state.dirty = true;
  setStatus(L(`未保存 · ${state.dir || 'ships/'}`, `Unsaved · ${state.dir || 'ships/'}`), '');
}

// ---------------------------------------------------------------- 3D 场景
const canvas = $('view');
const viewport = $('viewport');
const scene = new THREE.Scene();
scene.background = new THREE.Color('#04070d');
const camera = new THREE.PerspectiveCamera(48, 1, 0.1, 200000);
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
renderer.setSize(viewport.clientWidth, viewport.clientHeight, false);
const labelRenderer = new CSS2DRenderer();
labelRenderer.domElement.style.position = 'absolute';
labelRenderer.domElement.style.top = '0';
labelRenderer.domElement.style.left = '0';
labelRenderer.domElement.style.pointerEvents = 'none';
labelRoot.appendChild(labelRenderer.domElement);

const cam = {
  target: new THREE.Vector3(0, 0, 0),
  yaw: -0.9,
  pitch: 0.82,
  dist: 3000,
};
function updateCamera() {
  const cp = Math.cos(cam.pitch), sp = Math.sin(cam.pitch);
  const x = cam.dist * cp * Math.cos(cam.yaw);
  const y = cam.dist * sp;
  const z = cam.dist * cp * Math.sin(cam.yaw);
  camera.position.set(cam.target.x + x, cam.target.y + y, cam.target.z + z);
  camera.lookAt(cam.target);
  camera.updateMatrixWorld();
}

// 背景星点
{
  const N = 1600;
  const pos = new Float32Array(N * 3);
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (let i = 0; i < N; i++) {
    const r = 5000 + rnd() * 5000;
    const a = rnd() * Math.PI * 2;
    const b = Math.acos(2 * rnd() - 1);
    pos[i * 3] = r * Math.sin(b) * Math.cos(a);
    pos[i * 3 + 1] = r * Math.cos(b);
    pos[i * 3 + 2] = r * Math.sin(b) * Math.sin(a);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  scene.add(new THREE.Points(g, new THREE.PointsMaterial({ color: 0x9fc4e8, size: 1.4, sizeAttenuation: false, transparent: true, opacity: 0.55 })));
}
scene.add(new THREE.AmbientLight(0xffffff, 0.5));
// 主光源固定放在视图原点：每个星系视图的原点就是该星系主星
scene.add(new THREE.PointLight(0xfff2d0, 2.6, 0, 0));

function makeLabel(text, cls = '') {
  const div = document.createElement('div');
  div.className = `lbl ${cls}`.trim();
  div.textContent = text;
  const o = new CSS2DObject(div);
  o.center.set(0.5, 1.0);
  return o;
}

/** 面向相机的细线圆环：读作 UI 选中标记，而不是套在实体上的圆环 */
function makeScreenRing(radius, color, opacity) {
  const pts = [];
  for (let i = 0; i < 64; i++) {
    const a = i / 64 * Math.PI * 2;
    pts.push(new THREE.Vector3(Math.cos(a) * radius, Math.sin(a) * radius, 0));
  }
  const g = new THREE.BufferGeometry().setFromPoints(pts);
  return new THREE.LineLoop(g, new THREE.LineBasicMaterial({ color, transparent: true, opacity }));
}

// ---------------------------------------------------------------- 星系视图
// 太阳系与六大星系共用同一比例尺（1 AU = 100 单位），各自以主星为原点。
// 切视图只切活跃根节点与坐标原点；单位位置统一走 scenePosOfHelio()。
const systemScenes = new Map();     // 星系 id → { root, meshes, bodymap, labels }
let activeSystem = null;            // { view, root, meshes, bodymap, labels }
let planetMeshes = [];
const planetLabels = [];
const bodyVisual = new Map();

function buildSystemScene(view) {
  const root = new THREE.Group();
  root.visible = false;
  scene.add(root);
  const meshes = [];
  const bodymap = new Map();
  const labels = [];
  const o = view.origin_m;

  // 主星：视觉尺寸统一固定，避免真实恒星半径把视图撑成天文尺度
  const starColor = new THREE.Color(view.starColor);
  root.add(new THREE.Mesh(
    new THREE.SphereGeometry(16, 32, 20),
    new THREE.MeshBasicMaterial({ color: starColor }),
  ));
  root.add(new THREE.Mesh(
    new THREE.SphereGeometry(23, 24, 16),
    new THREE.MeshBasicMaterial({ color: starColor, transparent: true, opacity: 0.16, depthWrite: false }),
  ));
  const starLabel = makeLabel(view.id === 'sol' ? L('太阳', 'Sun') : view.starName, 'planet');
  starLabel.position.set(0, 22, 0);
  root.add(starLabel);
  labels.push({ key: view.id === 'sol' ? 'sun' : `gx:${view.id}:star`, label: starLabel });

  // 黄道面刻度圈 + 径向线（每 1 AU）
  const ringMax = Math.max(1, Math.ceil(view.maxAu));
  for (let au = 1; au <= ringMax; au++) {
    const r = au * 100;
    const pts = [];
    for (let i = 0; i <= 160; i++) {
      const a = i / 160 * Math.PI * 2;
      pts.push(new THREE.Vector3(Math.cos(a) * r, 0, Math.sin(a) * r));
    }
    const g = new THREE.BufferGeometry().setFromPoints(pts);
    root.add(new THREE.LineLoop(g, new THREE.LineBasicMaterial({
      color: 0x2a4a6a, transparent: true, opacity: au % 5 === 0 ? 0.22 : 0.08,
    })));
  }
  {
    const rr = ringMax * 100;
    const pts = [];
    for (let i = 0; i < 12; i++) {
      const a = i / 12 * Math.PI * 2;
      pts.push(new THREE.Vector3(Math.cos(a) * rr, 0, Math.sin(a) * rr));
    }
    const g = new THREE.BufferGeometry().setFromPoints(pts);
    root.add(new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0x2a4a6a, transparent: true, opacity: 0.07 })));
  }

  // 行星：尺寸 = 真实半径 × 统一放大倍数（相对大小保持真实比例）
  for (const b of view.planets) {
    const pos = new THREE.Vector3(
      b.helioPos_m[0] - o[0],
      b.helioPos_m[1] - o[1],
      b.helioPos_m[2] - o[2],
    ).multiplyScalar(SCALE);
    const color = b.color;
    const r = Math.max(0.85, b.radius_m * SCALE * 450);
    // 月球真实距离仅 0.26 单位，会被地球视觉球体吞没：沿真实方向外推到地球旁边
    if (b.key === 'moon') {
      const e = bodymap.get('earth');
      if (e) {
        const dir = pos.clone().sub(e.pos);
        const minDist = e.r + r + 5;
        if (dir.length() < minDist) pos.copy(e.pos).add(dir.normalize().multiplyScalar(minDist));
      }
    }
    const mesh = new THREE.Mesh(
      new THREE.SphereGeometry(r, 32, 20),
      new THREE.MeshPhongMaterial({
        color, shininess: 6, specular: 0x1a1a1a,
        emissive: color.clone().multiplyScalar(0.07),
      }),
    );
    mesh.position.copy(pos);
    mesh.userData.bodyKey = b.key;
    root.add(mesh);
    meshes.push(mesh);

    // 透明的大号拾取球，方便点选小星球
    const pick = new THREE.Mesh(
      new THREE.SphereGeometry(Math.max(7, r * 2.2), 12, 8),
      new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false }),
    );
    pick.position.copy(pos);
    pick.userData.bodyKey = b.key;
    pick.userData.isPick = true;
    root.add(pick);
    meshes.push(pick);

    const label = makeLabel(b.name, 'planet');
    label.position.copy(pos).add(new THREE.Vector3(0, r + 4, 0));
    root.add(label);
    labels.push({ key: b.key, label });
    // 星系全景下星球只有几个像素：标签也可点，单击选中/聚焦
    label.element.style.pointerEvents = 'auto';
    label.element.style.cursor = 'pointer';
    label.element.title = L('点击聚焦这颗星球', 'Click to focus this planet');
    label.element.addEventListener('click', (ev) => {
      ev.stopPropagation();
      focusBody(b.key);
    });
    bodymap.set(b.key, { pos, r });
  }

  // 行星公转轨道圈（按各自真实半径绕本星系主星；月球不画）
  for (const b of view.planets) {
    if (b.key === 'moon') continue;
    const r = Math.hypot(b.helioPos_m[0] - o[0], b.helioPos_m[2] - o[2]) * SCALE;
    if (r < 8) continue;
    const pts = [];
    for (let i = 0; i <= 220; i++) {
      const a = i / 220 * Math.PI * 2;
      pts.push(new THREE.Vector3(Math.cos(a) * r, 0, Math.sin(a) * r));
    }
    const g = new THREE.BufferGeometry().setFromPoints(pts);
    root.add(new THREE.LineLoop(g, new THREE.LineBasicMaterial({
      color: 0x3a6a9a, transparent: true, opacity: b.key === view.homeKey ? 0.38 : 0.18,
    })));
  }

  return { root, meshes, bodymap, labels };
}

/** 日心坐标（米）→ 当前视图场景坐标 */
function scenePosOfHelio(p) {
  const o = activeSystem?.view.origin_m ?? [0, 0, 0];
  return new THREE.Vector3(p[0] - o[0], p[1] - o[1], p[2] - o[2]).multiplyScalar(SCALE);
}

/** 切换活跃星系视图：根节点、拾取列表、标签、bodyVisual 一起换 */
function setActiveSystem(id) {
  const view = VIEW_BY_ID.get(id) ?? SOL_VIEW;
  let built = systemScenes.get(view.id);
  if (!built) {
    built = buildSystemScene(view);
    systemScenes.set(view.id, built);
  }
  for (const [sysId, s] of systemScenes) s.root.visible = sysId === view.id;
  activeSystem = { view, ...built };
  planetMeshes = built.meshes;
  planetLabels.length = 0;
  planetLabels.push(...built.labels);
  bodyVisual.clear();
  for (const [k, v] of built.bodymap) bodyVisual.set(k, v);
  state.viewSystem = view.id;
  const sel = $('view-system');
  if (sel && sel.value !== view.id) sel.value = view.id;
  const tag = $('view-tag');
  if (tag) tag.textContent = L(`${viewLabel(view)} · 1 AU = 100 单位`, `${viewLabel(view)} · 1 AU = 100 units`);
}

// 当前部署目标星球的指示：面向相机的细线圆圈（UI 选中态，不是实体环）
const planetSelRing = makeScreenRing(1, 0x7fc4ff, 0.9);
scene.add(planetSelRing);
function updateSelectedPlanetUi() {
  const b = bodyVisual.get(state.planetKey);
  const name = bodyName(state.planetKey);
  const el = $('selected-planet');
  if (el) el.textContent = L(`部署星球：${name}`, `Deploy planet: ${name}`);
  if (b) {
    planetSelRing.visible = true;
    planetSelRing.position.copy(b.pos);
    planetSelRing.scale.setScalar(b.r + 3.2);
  } else {
    planetSelRing.visible = false;
  }
}

const unitsRoot = new THREE.Group();
scene.add(unitsRoot);

// ---------------------------------------------------------------- 工具函数
function roleOf(inst) {
  const d = state.classMap.get(inst.classId)?.def ?? {};
  return (inst.role ?? d.role ?? 'friendly') === 'enemy' ? 'enemy' : 'friendly';
}
function kindOf(inst) {
  const d = state.classMap.get(inst.classId)?.def ?? {};
  return (inst.kind ?? d.kind ?? 'ship') === 'station' ? 'station' : 'ship';
}
function roleColor(inst) { return roleOf(inst) === 'enemy' ? '#ff6b6b' : '#5fe08a'; }
function roleName(inst) { return roleOf(inst) === 'enemy' ? L('敌舰', 'Enemy') : L('友舰', 'Friendly'); }
function placementLabel(inst) {
  if (inst.dockedTo) return L('停靠', 'Docked');
  const p = placementOf(inst);
  if (p === 'patrol') return L('巡逻', 'Patrol');
  if (p === 'fixed') return inst.fixed?.bodyKey ? L('星球旁定点', 'Fixed at planet') : L('深空定点', 'Deep space fixed');
  return L('轨道', 'Orbit');
}
function placementMode(inst) {
  if (inst.dockedTo) return 'docked';
  if (inst.placement === 'patrol') return 'patrol';
  if (inst.placement === 'fixed') return inst.fixed?.bodyKey ? 'fixed-near' : 'fixed-deep';
  return 'orbit';
}
function bodyName(key) {
  return SOLAR_BY_KEY[key]?.name?.split(' ')[0]
    ?? GALAXY_BODY_BY_KEY.get(key)?.name
    ?? key ?? '—';
}
/** 单位当前所在位置（日心坐标）；停靠单位跟随母舰 */
function unitHelioPosition(inst) {
  if (inst.dockedTo) {
    const parent = instanceById(inst.dockedTo.targetId);
    return parent ? unitHelioPosition(parent) : [0, 0, 0];
  }
  return instanceScenePos(inst);
}
/** 单位是否在当前视图覆盖的范围内（100 AU）；其它星系的单位不画，避免落到 1e8 场景单位外 */
const VIEW_RANGE_m = 100 * AU_m;
function unitOutsideView(inst) {
  const p = unitHelioPosition(inst);
  const o = activeSystem?.view.origin_m ?? [0, 0, 0];
  return Math.hypot(p[0] - o[0], p[1] - o[1], p[2] - o[2]) > VIEW_RANGE_m;
}
/** 离哪颗星球近就算哪颗（飞船、空间站、巡逻/深空单位都适用） */
function nearestPlanetKeyOf(inst) {
  const p = unitHelioPosition(inst);
  let best = 'earth';
  let bestD = Infinity;
  for (const b of PLANETS) {
    const q = b.helioPos_m;
    if (!q) continue;
    const d = Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
    if (d < bestD) { bestD = d; best = b.key; }
  }
  // 六星系行星也算（否则放在贝久星旁边的舰会被标成"地球"）
  for (const b of GALAXY_BODY_LIST) {
    const q = b.helioPos_m;
    if (!q) continue;
    const d = Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
    if (d < bestD) { bestD = d; best = b.key; }
  }
  return best;
}
function planetTagOf(inst) { return bodyName(nearestPlanetKeyOf(inst)); }
function fmtAU(m) { return (m / AU_m).toFixed(3) + ' AU'; }
function fmtSpeed(f) {
  const v = warpSpeed(f);
  if (v >= 299792458) return `${(v / 299792458).toFixed(2)} c`;
  return `${(v / 1000).toFixed(0)} km/s`;
}

function classDefOf(inst) { return state.classMap.get(inst.classId)?.def ?? {}; }

function instanceById(id) {
  return state.instances.find((s) => s.id === id)
    ?? (state.draft?.id === id ? state.draft : null);
}
function dockingPortsOf(id) {
  const target = instanceById(id);
  const def = target ? classDefOf(target) : {};
  return Array.isArray(def.dockingPorts) ? def.dockingPorts : [];
}
/** 防止 A 停靠 B、B 又停靠 A 的循环 */
function wouldDockCycle(inst, targetId) {
  const seen = new Set([inst.id]);
  let cur = instanceById(targetId);
  let guard = 0;
  while (cur && guard++ < 64) {
    if (seen.has(cur.id)) return true;
    seen.add(cur.id);
    const nextId = cur.dockedTo?.targetId;
    if (!nextId) return false;
    cur = instanceById(nextId);
  }
  return false;
}
function dockCandidates(inst) {
  return state.instances.filter((s) => s.id !== inst.id
    && dockingPortsOf(s.id).length > 0
    && !wouldDockCycle(inst, s.id));
}
function dockTargetName(id) {
  const t = instanceById(id);
  return t ? (t.shortName ?? t.name ?? id) : id;
}
function dockControlsHtml(inst) {
  const current = inst.dockedTo?.targetId ?? '';
  const cands = dockCandidates(inst).sort((a, b) => {
    const ak = kindOf(a) === 'station' ? 0 : 1;
    const bk = kindOf(b) === 'station' ? 0 : 1;
    return ak - bk || String(a.shortName ?? a.name ?? a.id).localeCompare(String(b.shortName ?? b.name ?? b.id));
  });
  if (!current && !cands.length) {
    return '<div class="note">' +
      L('场景里还没有带对接口的单位。', 'No units with docking ports in this scene yet.') + '<br/>' +
      L('先放一个空间站或带对接口的飞船，再回来设置对接。', 'Place a station or a ship with docking ports first, then set up docking here.') +
      '</div>';
  }
  const opts = [`<option value="">${L('不进行对接', 'No docking')}</option>`];
  for (const s of cands) {
    opts.push(`<option value="${escapeAttr(s.id)}" ${s.id === current ? 'selected' : ''}>` +
      `${escapeAttr(s.shortName ?? s.name ?? s.id)} · ${planetTagOf(s)} · ${kindOf(s) === 'station' ? L('空间站', 'Station') : L('飞船', 'Ship')}</option>`);
  }
  if (current && !cands.some((s) => s.id === current)) {
    opts.push(`<option value="${escapeAttr(current)}" selected>${escapeAttr(dockTargetName(current))}</option>`);
  }
  const ports = current ? dockingPortsOf(current) : [];
  const portSel = current
    ? `<div class="field"><label>${L('对接口', 'Docking port')}</label><select id="f-dock-port">` +
      (ports.length
        ? ports.map((p, i) => `<option value="${i}" ${Number(inst.dockedTo?.port) === i ? 'selected' : ''}>` +
          `${L(`${i + 1} 号口`, `Port ${i + 1}`)}${p.radius_m ? ` · R ${Math.round(p.radius_m)} m` : ''}</option>`).join('')
        : `<option value="0" selected>${L('默认对接口', 'Default port')}</option>`) +
      '</select></div>' +
      `<div class="btns" style="margin-top:0;margin-bottom:10px"><button id="btn-undock" type="button">${L('解除对接', 'Undock')}</button></div>`
    : '';
  return `<div class="field"><label>${L('停靠到', 'Dock to')}</label><select id="f-dock-target">${opts.join('')}</select></div>${portSel}`;
}

function uniqueId(classId) {
  const used = new Set(state.instances.map((s) => s.id));
  if (state.draft) used.add(state.draft.id);
  let n = 1;
  let id = classId;
  while (used.has(id)) { n++; id = `${classId}-${n}`; }
  return id;
}

/**
 * 生成一艘新单位的草稿。
 * 阵营只由「本次创建」决定（右侧的阵营选择），不再参考飞船库或同类已有单位：
 * 同型号既可以放友舰也可以放敌舰，互不影响。
 */
function makeDraft(classId, role = 'friendly') {
  const cls = state.classMap.get(classId)?.def ?? {};
  const id = uniqueId(classId);
  const enemy = role === 'enemy';
  // 同型号多艘：默认名自动加序号区分；用户可在创建时自定义命名
  const count = state.instances.filter((s) => s.classId === classId).length;
  const baseName = cls.name ?? classId;
  const baseShort = cls.shortName ?? baseName;
  const inst = {
    id,
    classId,
    name: count ? `${baseName} ${count + 1}` : baseName,
    shortName: count ? `${baseShort} ${count + 1}` : baseShort,
    role: enemy ? 'enemy' : 'friendly',
    // 新建的敌方单位默认用新的战斗机模式；旧存档没有该字段时按"定点"处理
    aiMode: enemy ? 'fighter' : 'fixed',
    kind: cls.kind === 'station' ? 'station' : 'ship',
    placement: 'orbit',
    orbit: defaultOrbit(state.planetKey, {
      phase: (state.instances.length * 0.85) % (Math.PI * 2),
    }),
  };
  return inst;
}

/** 编队字段兜底（保存时原样写入 index.json） */
function ensureFleet(inst) {
  if (!inst.fleet) {
    inst.fleet = {
      id: '', leader: false, driveMode: 'follow', attackMode: 'guard', range_km: 0, leaderPos: 0.5,
    };
  }
  return inst.fleet;
}

function ensurePlacement(inst) {
  const cls = classDefOf(inst);
  if (!inst.placement) inst.placement = placementOf(inst);
  if (!inst.name) inst.name = inst.shortName ?? cls.name ?? inst.id;
  if (!inst.shortName) inst.shortName = inst.name;
  if (!inst.role) inst.role = cls.role ?? 'friendly';
  if (!inst.kind) inst.kind = cls.kind === 'station' ? 'station' : 'ship';
  if (inst.dockedTo) return inst;
  if (inst.placement === 'orbit' && !inst.orbit) inst.orbit = defaultOrbit('earth');
  if (inst.placement === 'fixed' && !inst.fixed) {
    inst.fixed = { ...defaultOrbit('earth'), bodyKey: 'earth' };
  }
  if (inst.placement === 'fixed' && inst.fixed?.bodyKey) {
    inst.fixed = { ...defaultOrbit(inst.fixed.bodyKey), ...inst.fixed };
  }
  if (inst.placement === 'fixed' && inst.fixed && !inst.fixed.bodyKey
    && !Array.isArray(inst.fixed.position_helio_m)) {
    inst.fixed.position_helio_m = [0, 0, 0];
  }
  if (inst.placement === 'patrol' && (!inst.patrol || !Array.isArray(inst.patrol.waypoints_helio_m)
    || inst.patrol.waypoints_helio_m.length < 2)) {
    const base = instanceScenePos(inst);
    inst.patrol = {
      waypoints_helio_m: [base.slice(), [base[0] + 0.4 * AU_m, base[1], base[2]]],
      warpFactor: 0.5,
    };
    inst.placement = 'patrol';
  }
  return inst;
}

function selectedUnit() {
  if (state.draft) return state.draft;
  return state.instances.find((s) => s.id === state.selectedId) ?? null;
}

function unitScenePos(inst) {
  if (inst.dockedTo) {
    const parent = instanceById(inst.dockedTo.targetId);
    if (!parent) return new THREE.Vector3();
    // 编辑器里给停靠子舰一点侧向偏移，避免完全盖在母舰标记上
    const port = Number(inst.dockedTo.port) || 0;
    return unitScenePos(parent).add(new THREE.Vector3(
      Math.cos(port * 1.3) * 3.5, 2.0, Math.sin(port * 1.3) * 3.5,
    ));
  }
  const mode = placementMode(inst);
  if (mode === 'fixed-deep') {
    return scenePosOfHelio(inst.fixed?.position_helio_m ?? [0, 0, 0]);
  }
  if (mode === 'patrol') {
    return scenePosOfHelio(inst.patrol?.waypoints_helio_m?.[0] ?? bodyHelioPos('earth'));
  }
  const key = mode === 'orbit' ? (inst.orbit?.bodyKey ?? 'earth') : (inst.fixed?.bodyKey ?? 'earth');
  // 与星球显示位置一致（月球做了视觉外推；其它星系行星以该星系主星为原点换算）
  const helio = SOLAR_BY_KEY[key]?.helioPos_m
    ?? GALAXY_BODY_BY_KEY.get(key)?.helioPos_m
    ?? SOLAR_BY_KEY.earth.helioPos_m;
  const center = (bodyVisual.get(key)?.pos ?? scenePosOfHelio(helio)).clone();
  const alt = mode === 'orbit' ? inst.orbit?.alt_m : inst.fixed?.alt_m;
  const phase = mode === 'orbit' ? inst.orbit?.phase : inst.fixed?.phase;
  const inc = mode === 'orbit' ? inst.orbit?.inc_deg : inst.fixed?.inc_deg;
  const node = mode === 'orbit' ? inst.orbit?.node_deg : inst.fixed?.node_deg;
  const { e1, e2 } = orbitBasis(inc ?? 28, node ?? 20);
  const visR = orbitVisRadius(alt);
  // 初始相位与游戏一致：direction 只影响公转方向，不改变相位位置
  const th = Number(phase) || 0;
  const c = Math.cos(th), s = Math.sin(th);
  return center.add(new THREE.Vector3(
    e1[0] * c + e2[0] * s,
    e1[1] * c + e2[1] * s,
    e1[2] * c + e2[2] * s,
  ).multiplyScalar(visR));
}

// ---------------------------------------------------------------- 单位绘制
const unitMarkers = [];   // 每帧按相机距离缩放，保证小球远视距仍清晰可见
function clearUnits() {
  while (unitsRoot.children.length) {
    const c = unitsRoot.children.pop();
    unitsRoot.remove(c);
    c.traverse?.((o) => {
      if (o.isCSS2DObject) o.element?.remove();
      o.geometry?.dispose?.();
      if (o.material && !Array.isArray(o.material)) o.material.dispose?.();
    });
  }
  pickables.length = 0;
  unitMarkers.length = 0;
}

function orbitVisRadius(alt_m) {
  return 14 + Math.min(28, Math.log10(1 + Math.max(0, alt_m ?? 1200e3) / 1000) * 8);
}

function addOrbitRing(inst) {
  const key = inst.orbit?.bodyKey ?? 'earth';
  const helio = SOLAR_BY_KEY[key]?.helioPos_m ?? GALAXY_BODY_BY_KEY.get(key)?.helioPos_m;
  const center = (bodyVisual.get(key)?.pos
    ?? (helio ? scenePosOfHelio(helio) : new THREE.Vector3())).clone();
  const alt = inst.orbit?.alt_m ?? defaultOrbitKm(key) * 1000;
  const visR = orbitVisRadius(alt);
  const { e1, e2 } = orbitBasis(inst.orbit?.inc_deg ?? 28, inst.orbit?.node_deg ?? 20);
  const pts = [];
  for (let i = 0; i <= 140; i++) {
    const th = i / 140 * Math.PI * 2;
    const c = Math.cos(th), s = Math.sin(th);
    pts.push(new THREE.Vector3(
      center.x + (e1[0] * c + e2[0] * s) * visR,
      center.y + (e1[1] * c + e2[1] * s) * visR,
      center.z + (e1[2] * c + e2[2] * s) * visR,
    ));
  }
  const g = new THREE.BufferGeometry().setFromPoints(pts);
  const col = roleColor(inst);
  const selected = state.draft === inst || state.selectedId === inst.id;
  unitsRoot.add(new THREE.LineLoop(g, new THREE.LineBasicMaterial({
    color: col, transparent: true, opacity: selected ? 0.55 : 0.25,
  })));
}

/** 飞船航向：轨道切向（逆向轨道反向）、巡逻指向第 2 航点、定点沿星球径向朝外 */
function unitHeading(inst) {
  const up = new THREE.Vector3(0, 1, 0);
  if (inst.dockedTo) return up;
  const mode = placementMode(inst);
  if (mode === 'patrol') {
    const w = inst.patrol?.waypoints_helio_m;
    if (w && w.length >= 2) {
      const d = new THREE.Vector3(w[1][0] - w[0][0], w[1][1] - w[0][1], w[1][2] - w[0][2]);
      if (d.lengthSq() > 1e-12) return d.normalize();
    }
    return up;
  }
  if (mode === 'orbit' || mode === 'fixed-near') {
    const o = mode === 'orbit' ? inst.orbit : inst.fixed;
    const { e1, e2 } = orbitBasis(o?.inc_deg ?? 28, o?.node_deg ?? 20);
    const th = Number(o?.phase) || 0;
    const c = Math.cos(th), s = Math.sin(th);
    if (mode === 'fixed-near') {
      return new THREE.Vector3(e1[0] * c + e2[0] * s, e1[1] * c + e2[1] * s, e1[2] * c + e2[2] * s).normalize();
    }
    const dir = new THREE.Vector3(-e1[0] * s + e2[0] * c, -e1[1] * s + e2[1] * c, -e1[2] * s + e2[2] * c).normalize();
    return o?.direction === 'retrograde' ? dir.negate() : dir;
  }
  return new THREE.Vector3(1, 0, 0);
}

function addUnitMarker(inst) {
  const selected = state.draft === inst || state.selectedId === inst.id;
  const pos = unitScenePos(inst);
  // 飞船 = 沿航向的锥形箭头；空间站 = 八面体。友舰绿 / 敌舰红，不挂常显环
  const color = new THREE.Color(roleColor(inst));
  const isStation = kindOf(inst) === 'station';
  const mesh = new THREE.Mesh(
    isStation ? new THREE.OctahedronGeometry(1.5) : new THREE.ConeGeometry(0.75, 2.4, 12),
    new THREE.MeshPhongMaterial({
      color, emissive: color.clone().multiplyScalar(0.45), shininess: 40,
    }),
  );
  if (!isStation) mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), unitHeading(inst));
  mesh.position.copy(pos);
  mesh.userData.unitId = inst.id;
  mesh.userData.draft = state.draft === inst;
  unitsRoot.add(mesh);
  pickables.push(mesh);

  // 透明拾取球：标记很小，但点击范围仍然友好
  const pick = new THREE.Mesh(
    new THREE.SphereGeometry(3.4, 10, 8),
    new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false }),
  );
  pick.position.copy(pos);
  pick.userData.unitId = inst.id;
  pick.userData.draft = state.draft === inst;
  unitsRoot.add(pick);
  pickables.push(pick);

  // 只有选中/新建草稿才有面向相机的橙色选中环
  const ring = selected ? makeScreenRing(2.8, 0xffb86b, 0.95) : null;
  if (ring) {
    ring.position.copy(pos);
    unitsRoot.add(ring);
  }

  const label = makeLabel(
    `${inst.shortName ?? inst.name} · ${planetTagOf(inst)}${inst.dockedTo ? L(' · 停靠', ' · Docked') : ''}`,
    `${roleOf(inst)} unit${selected ? ' sel' : ''}`,
  );
  const li = state.instances.indexOf(inst);
  const labelOffset = 5 + (Math.max(0, li) % 3) * 4;
  label.position.copy(pos).add(new THREE.Vector3(0, labelOffset, 0));
  label.userData.unitLabel = true;
  label.userData.selected = selected;
  unitsRoot.add(label);
  unitMarkers.push({ pos, objs: ring ? [mesh, pick, ring] : [mesh, pick], ring, label, labelOffset });
  return pos;
}

/** 标记保持约 9px 屏幕尺寸：无论拉近拉远都清晰可见；选中环始终面向相机 */
function updateMarkerScales() {
  for (const m of unitMarkers) {
    const s = Math.max(1.6, Math.min(60, camera.position.distanceTo(m.pos) * 0.0045));
    for (const o of m.objs) o.scale.setScalar(s);
    if (m.ring) m.ring.quaternion.copy(camera.quaternion);
    m.label.position.set(m.pos.x, m.pos.y + m.labelOffset * s, m.pos.z);
  }
  planetSelRing.quaternion.copy(camera.quaternion);
}

function addPatrolRoute(inst) {
  const pts = (inst.patrol?.waypoints_helio_m ?? []).map((p) => scenePosOfHelio(p));
  if (pts.length < 2) return;
  const g = new THREE.BufferGeometry().setFromPoints(pts);
  unitsRoot.add(new THREE.Line(g, new THREE.LineDashedMaterial({
    color: roleColor(inst), transparent: true, opacity: 0.55, dashSize: 6, gapSize: 5,
  })));
  for (let i = 0; i < pts.length; i++) {
    const dot = new THREE.Mesh(
      new THREE.SphereGeometry(1.8, 8, 6),
      new THREE.MeshBasicMaterial({ color: roleColor(inst) }),
    );
    dot.position.copy(pts[i]);
    unitsRoot.add(dot);
  }
}

function rebuildUnits() {
  clearUnits();
  for (const inst of state.instances) {
    ensurePlacement(inst);
    if (unitOutsideView(inst)) continue;
    const mode = placementMode(inst);
    if (!inst.dockedTo && mode === 'orbit') addOrbitRing(inst);
    if (!inst.dockedTo && mode === 'patrol') addPatrolRoute(inst);
    addUnitMarker(inst);
  }
  if (state.draft && !unitOutsideView(state.draft)) {
    ensurePlacement(state.draft);
    if (placementMode(state.draft) === 'orbit') addOrbitRing(state.draft);
    if (placementMode(state.draft) === 'patrol') addPatrolRoute(state.draft);
    addUnitMarker(state.draft);
  }
}

// ---------------------------------------------------------------- 左侧列表
function renderClassList() {
  const wrap = $('class-list');
  wrap.innerHTML = '';
  if (!state.classes.length) {
    wrap.innerHTML = '<div class="empty-tip">' +
      L('没有可放置的飞船类。', 'No ship classes available to place.') + '<br/>' +
      L('请先用「制作新飞船」创建 ship.json。', 'Use "Make New Ship" first to create a ship.json.') + '</div>';
    return;
  }
  const sorted = [...state.classes].sort((a, b) => {
    const ak = a.def.kind === 'station' ? 1 : 0;
    const bk = b.def.kind === 'station' ? 1 : 0;
    return ak - bk || String(a.def.name ?? a.classId).localeCompare(String(b.def.name ?? b.classId));
  });
  for (const c of sorted) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'class-item' + (state.selectedClassId === c.classId ? ' on' : '');
    // 飞船库只展示型号与部署数量，不标注敌/友——阵营由每一次安放时决定
    const deployed = state.instances.filter((s) => s.classId === c.classId);
    const nFriend = deployed.filter((s) => roleOf(s) === 'friendly').length;
    const nEnemy = deployed.filter((s) => roleOf(s) === 'enemy').length;
    const deployedText = deployed.length
      ? L(` · 已部署 ${deployed.length}（友 ${nFriend} · 敌 ${nEnemy}）`, ` · ${deployed.length} deployed (${nFriend} friendly · ${nEnemy} enemy)`)
      : L(' · 未部署', ' · not deployed');
    b.innerHTML = `
      <b><span class="role-dot any"></span>${c.def.name ?? c.classId}</b>
      <span>${c.classId} · ${c.def.kind === 'station' ? L('空间站', 'Station') : L('飞船', 'Ship')}${deployedText}</span>
    `;
    // 点击只选中型号；右侧选好阵营后，点「新建单舰」或「新建编队」才真正创建
    b.addEventListener('click', () => {
      state.selectedClassId = c.classId;
      state.draft = null;
      state.selectedId = null;
      state.mode = 'select';
      renderAll();
      setHint(L(`已选中「${c.def.name ?? c.classId}」。右侧选择阵营后，点「新建单舰」（1 艘）或「新建编队」（多艘）；同型号可反复创建，敌友互不影响。`,
        `Selected "${c.def.name ?? c.classId}". Pick a faction on the right, then click "New single ship" or "New fleet"; the same class can be created repeatedly as friendly or enemy.`));
    });
    wrap.appendChild(b);
  }
}

/** 右侧「新建单舰」：按选中型号 + 本次选择的阵营 + 自定义命名创建一艘独立飞船（草稿） */
function createShip() {
  const classId = state.selectedClassId;
  if (!classId || !state.classMap.has(classId)) return;
  const custom = ($('f-new-name')?.value ?? '').trim();
  const role = state.newRole === 'enemy' ? 'enemy' : 'friendly';
  const inst = makeDraft(classId, role);
  if (custom) {
    inst.name = custom;
    inst.shortName = custom;
    // 命名可直接作为单位 ID（如 NCC-4774656），便于区分同型号飞船
    const slug = custom.replace(/\s+/g, '-');
    if (/^[a-z0-9][a-z0-9-_]{0,63}$/i.test(slug) && !instanceById(slug)) inst.id = slug;
  }
  state.draft = inst;
  state.selectedId = null;
  state.mode = 'select';
  renderAll();
  markDirty();
  setHint(L(`已新建${role === 'enemy' ? '敌舰' : '友舰'}「${inst.shortName}」→ ${bodyName(state.planetKey)}（单舰，无编队编号）。设置对接/轨道/放置位置后点「保存场景」。`,
    `Created ${role === 'enemy' ? 'enemy' : 'friendly'} ship "${inst.shortName}" → ${bodyName(state.planetKey)} (single ship, no fleet ID). Set docking/orbit/placement, then click "Save Scene".`));
  const p = bodyVisual.get(state.planetKey);
  if (p) {
    cam.target.copy(p.pos);
    cam.dist = 360;
    updateCamera();
  }
}

/**
 * 新建舰队：一次生成与选中型号相同的 N 艘，共用同一个舰队 ID。
 * 指挥舰带队，其余成员在运行时由舰队 AI 按「和玩家集结相同的长方体阵列」自动排布，
 * 不需要一个个手填坐标。敌舰默认追击（接近→开火→脱离），友舰默认固守。
 */
function createFleet(count) {
  const classId = state.selectedClassId;
  if (!classId || !state.classMap.has(classId)) return;
  const cls = state.classMap.get(classId)?.def ?? {};
  if (cls.kind === 'station') {
    setStatus(L('空间站不能编队，请选择飞船。', 'Stations cannot form fleets; pick a ship.'), 'err');
    return;
  }
  const n = Math.max(2, Math.min(60, Math.round(Number(count) || 6)));
  // 生成一个不重复的舰队 ID
  let fleetId = `${classId}-fleet`;
  let k = 1;
  while (state.instances.some((s) => s.fleet?.id === fleetId)) { k++; fleetId = `${classId}-fleet-${k}`; }
  // 阵营由本次创建决定，整支编队统一
  const role = state.newRole === 'enemy' ? 'enemy' : 'friendly';
  const base = defaultOrbit(state.planetKey, {});
  const ids = [];
  for (let i = 0; i < n; i++) {
    const inst = makeDraft(classId, role);    // 生成唯一 id / 默认轨道 / 本次阵营
    // 全队同一部署星球与轨道面；相位/高度略错开，避免完全重叠（真正的阵型由舰队 AI 排）
    const kb = i - (n - 1) / 2;
    inst.placement = 'orbit';
    inst.orbit = {
      ...base,
      phase: (base.phase ?? 0) + kb * 0.00003,
      alt_m: (base.alt_m ?? 400000) + ((i % 3) - 1) * 3000,
    };
    inst.aiMode = 'fixed';                     // 由舰队 AI 接管，而不是战斗机自主模式
    inst.fleet = {
      id: fleetId,
      leader: i === 0,                         // 首舰为指挥舰
      driveMode: 'follow',
      // 敌舰默认「追击」（高速机动：分散接近→开火→脱离→再进攻）；友舰默认「固守」。
      // 空闲时仍按玩家集结相同的长方体阵列自动排布。
      attackMode: role === 'enemy' ? 'pursue' : 'guard',
      range_km: 0,
      leaderPos: 0.5,
    };
    inst.name = `${cls.name ?? classId} ${i + 1}`;
    inst.shortName = `${cls.shortName ?? cls.name ?? classId} ${i + 1}`;
    state.instances.push(inst);
    ids.push(inst.id);
  }
  state.draft = null;
  state.selectedId = ids[0];
  state.mode = 'select';
  renderAll();
  markDirty();
  setStatus(L(`已新建${role === 'enemy' ? '敌方' : '友方'}编队「${fleetId}」共 ${n} 艘 → 保存场景后自动按编队阵列排列`,
    `Created ${role === 'enemy' ? 'enemy' : 'friendly'} fleet "${fleetId}" with ${n} ships → auto formation after saving`), 'ok');
}

/** 选中单位时，如果它在别的星系就把视图切过去，并把部署星球同步成它所在的星球 */
function syncViewToInstance(inst) {
  const pm = placementMode(inst);
  const bk = pm === 'orbit' ? inst.orbit?.bodyKey
    : (pm === 'fixed-near' ? inst.fixed?.bodyKey : null);
  if (!bk) return;
  if (bodySystemOf(bk) !== state.viewSystem) switchView(bodySystemOf(bk), { quiet: true });
  if (bodyVisual.has(bk)) {
    state.planetKey = bk;
    updateSelectedPlanetUi();
  }
}

function renderInstanceList() {
  const wrap = $('instance-list');
  wrap.innerHTML = '';
  if (!state.instances.length) {
    wrap.innerHTML = '<div class="empty-tip">' +
      L('场景里还没有单位。', 'No units in the scene yet.') + '<br/>' +
      L('在「飞船库」选择飞船，点右侧「新建单舰」或「新建编队」开始部署。', 'Pick a ship in "Ship Library" and click "New single ship" or "New fleet" on the right to start deploying.') + '</div>';
    return;
  }
  const sorted = [...state.instances].sort((a, b) => {
    const ar = roleOf(a) === 'enemy' ? 1 : 0;
    const br = roleOf(b) === 'enemy' ? 1 : 0;
    return ar - br || String(a.name).localeCompare(String(b.name));
  });
  for (const inst of sorted) {
    const item = document.createElement('div');
    item.className = 'inst-item' + (state.selectedId === inst.id ? ' on' : '');
    // 明确标出「单舰」还是某支编队，避免把独立舰误认为编队成员
    const fleetTag = kindOf(inst) === 'station'
      ? ''
      : (inst.fleet?.id ? ` · ${L('编队', 'Fleet')} ${escapeAttr(inst.fleet.id)}` : ` · ${L('单舰', 'Single ship')}`);
    item.innerHTML = `
      <button type="button" class="inst-main">
        <b><span class="role-dot ${roleOf(inst)}"></span>${escapeAttr(inst.shortName ?? inst.name)} · ${planetTagOf(inst)}</b>
        <span>${placementLabel(inst)}${inst.dockedTo ? ` · ${escapeAttr(dockTargetName(inst.dockedTo.targetId))}` : ''}${fleetTag} · ${kindOf(inst) === 'station' ? L('空间站', 'Station') : L('舰船', 'Ship')}</span>
      </button>
      <div class="inst-actions"><button type="button" class="inst-del" title="${L('从场景中删除该单位', 'Delete this unit from the scene')}">${L('删除', 'Delete')}</button></div>
    `;
    item.querySelector('.inst-main').addEventListener('click', () => {
      state.draft = null;
      state.selectedId = inst.id;
      state.mode = 'select';
      syncViewToInstance(inst);
      renderAll();
      focusOn(unitScenePos(inst));
    });
    item.querySelector('.inst-del').addEventListener('click', () => deleteInstance(inst.id));
    wrap.appendChild(item);
  }
}

function renderTabs() {
  const classesOn = !$('class-panel').classList.contains('hidden');
  $('tab-classes').classList.toggle('on', classesOn);
  $('tab-instances').classList.toggle('on', !classesOn);
}
$('tab-classes').addEventListener('click', () => {
  $('class-panel').classList.remove('hidden');
  $('instance-panel').classList.add('hidden');
  renderTabs();
});
$('tab-instances').addEventListener('click', () => {
  $('class-panel').classList.add('hidden');
  $('instance-panel').classList.remove('hidden');
  renderTabs();
});

// ---------------------------------------------------------------- 右侧检查器
const fieldHandlers = [];
let fieldSeq = 0;
function numberRow(label, value, onChange, opts = {}) {
  const id = `nf-${fieldSeq++}`;
  fieldHandlers.push({ id, onChange });
  const attrs = [
    opts.step != null ? `step="${opts.step}"` : '',
    opts.min != null ? `min="${opts.min}"` : '',
    opts.max != null ? `max="${opts.max}"` : '',
  ].filter(Boolean).join(' ');
  return `<div class="field"><label>${label}</label>` +
    `<input id="${id}" type="number" value="${value}" ${attrs}></div>`;
}

function renderInspector() {
  const inst = selectedUnit();
  if (!inst) {
    renderClassInspector();
    return;
  }
  ensurePlacement(inst);
  const cls = classDefOf(inst);
  const docked = !!inst.dockedTo;
  const mode = placementMode(inst);
  const isPlayer = inst.role === 'player';
  const bodyKey = mode === 'orbit' ? (inst.orbit?.bodyKey ?? 'earth')
    : (inst.fixed?.bodyKey ?? 'earth');
  const alt = mode === 'orbit' ? (inst.orbit?.alt_m ?? 0) : (inst.fixed?.alt_m ?? 0);
  fieldHandlers.length = 0;
  fieldSeq = 0;

  const html = `
    <div class="insp-title"><span class="role-dot ${roleOf(inst)}"></span>${inst.shortName ?? inst.name} · ${planetTagOf(inst)}</div>
    <div class="insp-sub">${inst.id} · ${inst.classId} · ${kindOf(inst) === 'station' ? L('空间站', 'Station') : L('飞船', 'Ship')} · <span class="badge ${roleOf(inst)}">${roleName(inst)}</span></div>

    <div class="field"><label>${L('显示名称', 'Display name')}</label><input id="f-name" value="${escapeAttr(inst.name ?? '')}"></div>
    <div class="field"><label>${L('所在星球（按最近距离）', 'Planet (nearest)')}</label><input value="${escapeAttr(planetTagOf(inst))}" disabled></div>
    <div class="row2">
      <div class="field"><label>${L('阵营', 'Faction')}</label>
        <select id="f-role" ${isPlayer ? 'disabled' : ''}>
          <option value="friendly" ${inst.role !== 'enemy' ? 'selected' : ''}>${L('友舰（绿）', 'Friendly (green)')}</option>
          <option value="enemy" ${inst.role === 'enemy' ? 'selected' : ''}>${L('敌舰（红）', 'Enemy (red)')}</option>
        </select>
      </div>
      <div class="field"><label>${L('类型', 'Type')}</label><input value="${kindOf(inst) === 'station' ? L('空间站', 'Station') : L('飞船', 'Ship')}" disabled></div>
    </div>

    ${(inst.role === 'enemy' && kindOf(inst) !== 'station') ? `
    <div class="field"><label>${L('AI 模式', 'AI mode')}</label>
      <select id="f-ai-mode">
        <option value="fixed" ${(inst.aiMode ?? 'fixed') === 'fixed' ? 'selected' : ''}>${L('定点（发现后接近并停下开火）', 'Fixed (close in, then hold and fire)')}</option>
        <option value="fighter" ${inst.aiMode === 'fighter' ? 'selected' : ''}>${L('战斗机（50 km 自主搜索 · 对冲持续开火 · 脱离）', 'Fighter (50 km search · sustained head-on fire · egress)')}</option>
        <option value="dogfight" ${inst.aiMode === 'dogfight' ? 'selected' : ''}>${L('缠斗（小范围慢速 6DOF 机动 · 慢转向）', 'Dogfight (slow close-range 6-DOF maneuvering · slow turns)')}</option>
      </select>
    </div>
    <div class="note">${L(
      '战斗机模式：自动搜索 50 km 内的敌舰，随机挑目标，船头对准后冲过去并持续开火，直到距离小于 200 m 才转弯飞远，再换下一个目标；速度限制在低速脉冲 1–5 档。缠斗模式：与玩家小范围慢速周旋，平移与船头朝向解耦（可侧移/上下漂移），绕目标缓慢盘旋、慢转向慢滚转。',
      'Fighter mode: searches 50 km for hostiles, picks one at random, aligns and charges in while firing continuously; it only breaks away after closing inside 200 m, then picks the next target. Speed stays within low-speed impulse gears 1–5. Dogfight mode: slow close-range circling around the player with decoupled 6-DOF translation (strafing/drifting), slow turning and slow rolling.',
    )}</div>` : ''}

    ${kindOf(inst) !== 'station' ? (() => {
      const f = inst.fleet ?? {};
      const drive = f.driveMode === 'free' ? 'free' : 'follow';
      const atk = ['hold', 'guard', 'aim', 'pursue'].includes(f.attackMode) ? f.attackMode : 'guard';
      return `
    <div class="sect-title">${L('编队归属（可选）', 'Fleet (optional)')}</div>
    <div class="row2">
      <div class="field"><label>${L('编队编号', 'Fleet ID')}</label>
        <input id="f-fleet-id" value="${escapeAttr(f.id ?? '')}" placeholder="${L('留空 = 独立单舰', 'empty = independent ship')}">
      </div>
      <div class="field"><label>${L('编队职务', 'Fleet role')}</label>
        <select id="f-fleet-leader">
          <option value="0" ${!f.leader ? 'selected' : ''}>${L('成员', 'Member')}</option>
          <option value="1" ${f.leader ? 'selected' : ''}>${L('指挥舰', 'Leader')}</option>
        </select>
      </div>
    </div>
    <div class="row2">
      <div class="field"><label>${L('驾驶模式', 'Drive mode')}</label>
        <select id="f-fleet-drive">
          <option value="follow" ${drive === 'follow' ? 'selected' : ''}>${L('编队跟随', 'Formation follow')}</option>
          <option value="hold" ${drive === 'hold' ? 'selected' : ''}>${L('驻留原地', 'Hold position')}</option>
          <option value="free" ${drive === 'free' ? 'selected' : ''}>${L('自由飞行', 'Free flight')}</option>
        </select>
      </div>
      <div class="field"><label>${L('攻击模式', 'Attack mode')}</label>
        <select id="f-fleet-attack">
          <option value="hold" ${atk === 'hold' ? 'selected' : ''}>${L('禁止攻击', 'Hold fire')}</option>
          <option value="guard" ${atk === 'guard' ? 'selected' : ''}>${L('固守开火', 'Guard fire')}</option>
          <option value="aim" ${atk === 'aim' ? 'selected' : ''}>${L('随队瞄准', 'Aim in formation')}</option>
          <option value="pursue" ${atk === 'pursue' ? 'selected' : ''}>${L('脱离追击', 'Break & pursue')}</option>
          <option value="focus" ${atk === 'focus' ? 'selected' : ''}>${L('集火（玩家锁定目标）', 'Focus fire (player lock)')}</option>
        </select>
      </div>
    </div>
    <div class="row2">
      ${numberRow(L('活动范围 km（0 = 无限制）', 'Range km (0 = unlimited)'),
        Math.round(Number(f.range_km ?? 0)), (v) => { ensureFleet(inst).range_km = Math.max(0, v); },
        { step: 10, min: 0 })}
      <div class="field"><label>${L('指挥舰位置', 'Leader slot')}</label>
        <select id="f-fleet-order">
          <option value="0" ${(f.leaderPos ?? 0.5) < 0.25 ? 'selected' : ''}>${L('队首', 'Head')}</option>
          <option value="0.5" ${(f.leaderPos ?? 0.5) >= 0.25 && (f.leaderPos ?? 0.5) <= 0.75 ? 'selected' : ''}>${L('居中', 'Center')}</option>
          <option value="1" ${(f.leaderPos ?? 0.5) > 0.75 ? 'selected' : ''}>${L('队尾', 'Tail')}</option>
        </select>
      </div>
    </div>
    <div class="row2">
      ${numberRow(L('开火距离 km（0 = 默认 9 km）', 'Fire range km (0 = default 9 km)'),
        Math.round(Number(f.fire_range_km ?? 0)), (v) => { ensureFleet(inst).fire_range_km = Math.max(0, v); },
        { step: 1, min: 0, max: 200 })}
      ${numberRow(L('阵型间距倍率（1 = 标准）', 'Formation spacing (1 = standard)'),
        Math.round(Number(f.spacing ?? 1) * 100) / 100, (v) => { ensureFleet(inst).spacing = Math.min(8, Math.max(0.5, v)); },
        { step: 0.1, min: 0.5, max: 8 })}
    </div>
    <div class="note">${L(
      '编队编号留空 = 该舰是独立单舰，不参与任何编队。<br/>填入编号后，同编号的舰船组成一个编队：指挥舰带路，成员按长方体阵列跟随（横向三列、上下两层、纵深拉长），开局首帧即按阵列排好，不需要再集结。对局中玩家不可修改敌舰编队参数。',
      'Empty Fleet ID = this is an independent single ship outside any fleet.<br/>Ships sharing a Fleet ID form one fleet: the leader leads, members hold a box formation (three lateral columns, two vertical layers, stretched in depth) and are pre-arranged on the first frame — no rally needed. Enemy fleet settings cannot be changed in-game.',
    )}</div>`;
    })() : ''}

    <div class="sect-title">${L('对接', 'Docking')}</div>
    ${dockControlsHtml(inst)}
    ${docked ? `<div class="note">${L(
      `该单位已停靠于 <b>${escapeAttr(dockTargetName(inst.dockedTo.targetId))}</b> 的 ${Number(inst.dockedTo.port) + 1} 号对接口。<br/>位置由母舰决定；解除对接后可重新选择放置方式。`,
      `This unit is docked to port ${Number(inst.dockedTo.port) + 1} of <b>${escapeAttr(dockTargetName(inst.dockedTo.targetId))}</b>.<br/>Its position follows the parent ship; undock to choose a placement again.`,
    )}</div>` : `
    <div class="field"><label>${L('放置方式', 'Placement')}</label></div>
    <div class="modes">
      <button type="button" data-mode="orbit" class="${mode === 'orbit' ? 'on' : ''}">${L('轨道放置', 'Orbit')}</button>
      <button type="button" data-mode="fixed-near" class="${mode === 'fixed-near' ? 'on' : ''}">${L('星球旁定点', 'Fixed near planet')}</button>
      <button type="button" data-mode="fixed-deep" class="${mode === 'fixed-deep' ? 'on' : ''}">${L('深空定点', 'Deep space fixed')}</button>
      <button type="button" data-mode="patrol" class="${mode === 'patrol' ? 'on' : ''}" ${kindOf(inst) === 'station' ? 'disabled' : ''}>${L('巡逻航线', 'Patrol route')}</button>
    </div>
    `}

    ${(!docked && (mode === 'orbit' || mode === 'fixed-near')) ? `
      <div class="field"><label>${L('目标星球', 'Target planet')}</label><select id="f-body">${planetOptions(bodyKey)}</select></div>
      <div class="btns" style="margin-top:-4px;margin-bottom:8px"><button id="btn-pick-body" type="button">${L('在视图中点选星球', 'Pick a planet in the view')}</button></div>
      ${numberRow(L(`轨道高度（km）· 推荐 ${defaultOrbitKm(bodyKey)} km`, `Altitude (km) · suggested ${defaultOrbitKm(bodyKey)} km`),
        Math.round(alt / 1000), (v) => {
          if (mode === 'orbit') inst.orbit.alt_m = Math.max(50, v) * 1000;
          else inst.fixed.alt_m = Math.max(50, v) * 1000;
        }, { step: 50, min: 50 })}
      <div class="row3">
        ${numberRow(L('倾角°', 'Inclination°'), mode === 'orbit' ? inst.orbit.inc_deg : inst.fixed.inc_deg, (v) => {
          if (mode === 'orbit') inst.orbit.inc_deg = v; else inst.fixed.inc_deg = v;
        }, { step: 1 })}
        ${numberRow(L('升交点°', 'Asc. node°'), mode === 'orbit' ? inst.orbit.node_deg : inst.fixed.node_deg, (v) => {
          if (mode === 'orbit') inst.orbit.node_deg = v; else inst.fixed.node_deg = v;
        }, { step: 1 })}
        ${numberRow(L('相位°', 'Phase°'), mode === 'orbit' ? phaseDeg(inst.orbit?.phase) : phaseDeg(inst.fixed?.phase), (v) => {
          if (mode === 'orbit') inst.orbit.phase = v * Math.PI / 180;
          else inst.fixed.phase = v * Math.PI / 180;
        }, { step: 5 })}
      </div>
      <div class="field"><label>${L('公转方向', 'Orbit direction')}</label>
        <select id="f-direction">
          <option value="prograde" ${(mode === 'orbit' ? inst.orbit.direction : inst.fixed.direction) !== 'retrograde' ? 'selected' : ''}>${L('正向轨道', 'Prograde')}</option>
          <option value="retrograde" ${(mode === 'orbit' ? inst.orbit.direction : inst.fixed.direction) === 'retrograde' ? 'selected' : ''}>${L('逆向轨道', 'Retrograde')}</option>
        </select>
      </div>
      ${mode === 'fixed-near' ? `<div class="note">${L('星球旁定点：位置与轨道一致，但不绕星球公转。', 'Fixed near planet: same position as an orbit, but it does not revolve around the planet.')}</div>` : ''}
    ` : ''}

    ${(!docked && mode === 'fixed-deep') ? `
      <div class="note">${L('深空定点：使用日心坐标。可在视图中点击黄道面取点，或直接输入 AU 坐标。', 'Deep space fixed: uses heliocentric coordinates. Click the ecliptic plane in the view to pick a point, or type AU coordinates directly.')}</div>
      <div class="row3">
        ${numberRow('X (AU)', (inst.fixed.position_helio_m[0] / AU_m).toFixed(3), (v) => { inst.fixed.position_helio_m[0] = v * AU_m; }, { step: 0.1 })}
        ${numberRow('Y (AU)', (inst.fixed.position_helio_m[1] / AU_m).toFixed(3), (v) => { inst.fixed.position_helio_m[1] = v * AU_m; }, { step: 0.1 })}
        ${numberRow('Z (AU)', (inst.fixed.position_helio_m[2] / AU_m).toFixed(3), (v) => { inst.fixed.position_helio_m[2] = v * AU_m; }, { step: 0.1 })}
      </div>
      <div class="btns"><button id="btn-pick-deep" type="button">${L('在视图中点击取点', 'Pick a point in the view')}</button></div>
    ` : ''}

    ${(!docked && mode === 'patrol') ? `
      <div class="note">${L('巡逻航线：曲速在航点之间往返。点击「添加航点」后在黄道面点击位置。', 'Patrol route: the ship warps back and forth between waypoints. Click "Add Waypoint", then click a spot on the ecliptic plane.')}</div>
      <div class="wp-list" id="wp-list">${patrolRows(inst)}</div>
      <div class="btns">
        <button id="btn-add-wp" type="button">${L('添加航点', 'Add Waypoint')}</button>
        <button id="btn-clear-wp" type="button">${L('清空航点', 'Clear Waypoints')}</button>
      </div>
      <div class="row2" style="margin-top:10px">
        ${numberRow(L('曲速因子', 'Warp factor'), inst.patrol.warpFactor, (v) => { inst.patrol.warpFactor = Math.max(0.1, Math.min(9.9, v)); }, { step: 0.1, min: 0.1, max: 9.9 })}
        <div class="field"><label>${L('巡航速度', 'Cruise speed')}</label><input value="${fmtSpeed(inst.patrol.warpFactor)}" disabled></div>
      </div>
    ` : ''}

    <div class="btns">
      <button id="btn-save-one" class="primary" type="button">${L('保存场景', 'Save Scene')}</button>
      ${state.draft ? `<button id="btn-discard" type="button">${L('取消新建', 'Discard New')}</button>` : `<button id="btn-delete" class="danger" type="button">${L('删除单位', 'Delete Unit')}</button>`}
    </div>
    ${state.draft ? `<div class="note" style="margin-top:10px">${L('这是尚未保存的新单位。', 'This is a new, unsaved unit.')}</div>` : ''}
  `;
  inspector.innerHTML = html;

  // 数值字段：输入即更新场景（保持焦点，不整页重绘）
  for (const h of fieldHandlers) {
    const input = document.getElementById(h.id);
    input?.addEventListener('input', () => {
      const v = Number(input.value);
      if (!Number.isFinite(v)) return;
      h.onChange(v);
      rebuildUnits();
      markDirty();
    });
  }

  // 名称 / 阵营
  $('f-name')?.addEventListener('input', (e) => {
    inst.name = e.target.value;
    inst.shortName = e.target.value;
    renderInstanceList();
    rebuildUnits();
    markDirty();
  });
  $('f-role')?.addEventListener('change', (e) => {
    inst.role = e.target.value;
    // 改成敌舰时默认给新的战斗机模式；已有 aiMode 的不覆盖
    if (inst.role === 'enemy' && !inst.aiMode) inst.aiMode = 'fighter';
    renderAll();
    markDirty();
  });
  $('f-ai-mode')?.addEventListener('change', (e) => {
    const v = e.target.value;
    inst.aiMode = (v === 'fighter' || v === 'dogfight') ? v : 'fixed';
    markDirty();
  });

  // 编队：编号 / 职务 / 驾驶模式 / 攻击模式 / 指挥舰位置
  $('f-fleet-id')?.addEventListener('input', (e) => {
    const v = e.target.value.trim();
    if (!v) delete inst.fleet;
    else ensureFleet(inst).id = v;
    markDirty();
  });
  $('f-fleet-leader')?.addEventListener('change', (e) => {
    if (!inst.fleet) return;
    inst.fleet.leader = e.target.value === '1';
    markDirty();
  });
  $('f-fleet-drive')?.addEventListener('change', (e) => {
    if (!inst.fleet) return;
    inst.fleet.driveMode = (e.target.value === 'free' || e.target.value === 'hold') ? e.target.value : 'follow';
    markDirty();
  });
  $('f-fleet-attack')?.addEventListener('change', (e) => {
    if (!inst.fleet) return;
    inst.fleet.attackMode = e.target.value;
    markDirty();
  });
  $('f-fleet-order')?.addEventListener('change', (e) => {
    if (!inst.fleet) return;
    inst.fleet.leaderPos = Number(e.target.value) || 0;
    markDirty();
  });

  // 对接：选择目标 / 对接口 / 解除
  $('f-dock-target')?.addEventListener('change', (e) => {
    const targetId = e.target.value;
    if (!targetId) {
      delete inst.dockedTo;
    } else {
      inst.dockedTo = { targetId, port: 0 };
    }
    renderAll();
    markDirty();
  });
  $('f-dock-port')?.addEventListener('change', (e) => {
    if (!inst.dockedTo) return;
    inst.dockedTo.port = Math.max(0, Number(e.target.value) || 0);
    rebuildUnits();
    markDirty();
  });
  $('btn-undock')?.addEventListener('click', () => {
    delete inst.dockedTo;
    renderAll();
    markDirty();
  });

  // 放置方式
  inspector.querySelectorAll('.modes button').forEach((b) => {
    b.addEventListener('click', () => {
      setPlacement(inst, b.dataset.mode);
      renderAll();
      markDirty();
    });
  });

  // 星球 / 方向
  $('f-body')?.addEventListener('change', (e) => {
    const key = e.target.value;
    if (mode === 'orbit') {
      inst.orbit.bodyKey = key;
      inst.orbit.alt_m = defaultOrbitKm(key) * 1000;
    } else {
      inst.fixed.bodyKey = key;
      inst.fixed.alt_m = defaultOrbitKm(key) * 1000;
    }
    if (bodySystemOf(key) !== state.viewSystem) {
      switchView(bodySystemOf(key), { quiet: true });
      const p = bodyVisual.get(key);
      if (p) { cam.target.copy(p.pos); cam.dist = 360; updateCamera(); }
    }
    state.planetKey = key;
    updateSelectedPlanetUi();
    renderAll();
    markDirty();
  });
  $('f-direction')?.addEventListener('change', (e) => {
    if (mode === 'orbit') inst.orbit.direction = e.target.value;
    else inst.fixed.direction = e.target.value;
    rebuildUnits();
    markDirty();
  });
  $('btn-pick-body')?.addEventListener('click', () => {
    state.mode = 'pick-body';
    setHint(L('在视图中点击一颗星球，设置该单位的轨道/定点目标。Esc 取消。', 'Click a planet in the view to set this unit\'s orbit/fixed target. Press Esc to cancel.'));
  });

  // 深空取点
  $('btn-pick-deep')?.addEventListener('click', () => {
    state.mode = 'pick-deep';
    setHint(L('在视图中点击黄道面，设置深空定点位置。Esc 取消。', 'Click the ecliptic plane in the view to set the deep space fixed position. Press Esc to cancel.'));
  });

  // 巡逻
  $('btn-add-wp')?.addEventListener('click', () => {
    state.mode = 'patrol-add';
    setHint(L('在视图中点击黄道面，添加巡逻航点。Esc 取消。', 'Click the ecliptic plane in the view to add a patrol waypoint. Press Esc to cancel.'));
  });
  $('btn-clear-wp')?.addEventListener('click', () => {
    inst.patrol.waypoints_helio_m = [];
    renderAll();
    markDirty();
  });
  inspector.querySelectorAll('.wp-del').forEach((b) => {
    b.addEventListener('click', () => {
      inst.patrol.waypoints_helio_m.splice(Number(b.dataset.i), 1);
      renderAll();
      markDirty();
    });
  });

  // 保存 / 删除 / 取消
  $('btn-save-one')?.addEventListener('click', () => saveScene());
  $('btn-delete')?.addEventListener('click', () => deleteSelected());
  $('btn-discard')?.addEventListener('click', () => {
    state.draft = null;
    state.selectedId = null;
    state.mode = 'select';
    renderAll();
    setHint(L('已取消新建。', 'New unit cancelled.'));
  });
}

/** 未选中单位时：显示左侧选中型号的部署面板（单舰 / 编队 两种方式，阵营按次选择） */
function renderClassInspector() {
  const c = state.classMap.get(state.selectedClassId);
  if (!c) {
    inspector.innerHTML = '<div class="empty-tip">' +
      L('尚未选择飞船。', 'No ship selected.') + '<br/>' +
      L('在左侧「飞船库」点击一艘已完成的飞船，这里会出现「新建单舰」和「新建编队」按钮；或在「场景单位」里选择已有单位。',
        'Click a finished ship in "Ship Library" on the left and the "New single ship" / "New fleet" buttons appear here; or pick an existing unit in "Scene Units".') +
      '</div>';
    return;
  }
  const isStation = c.def.kind === 'station';
  const deployed = state.instances.filter((s) => s.classId === c.classId);
  const nFriend = deployed.filter((s) => roleOf(s) === 'friendly').length;
  const nEnemy = deployed.filter((s) => roleOf(s) === 'enemy').length;
  const newRole = state.newRole === 'enemy' ? 'enemy' : 'friendly';
  const deployedText = deployed.length
    ? L(`已部署 ${deployed.length} 艘（友 ${nFriend} · 敌 ${nEnemy}）`, `${deployed.length} deployed (${nFriend} friendly · ${nEnemy} enemy)`)
    : L('尚未部署', 'Not deployed yet');
  inspector.innerHTML = `
    <div class="insp-title"><span class="role-dot any"></span>${escapeAttr(c.def.name ?? c.classId)}</div>
    <div class="insp-sub">${c.classId} · ${isStation ? L('空间站', 'Station') : L('飞船', 'Ship')} · ${deployedText}</div>

    <div class="sect-title">${L('本次创建的阵营', 'Faction for this deployment')}</div>
    <div class="field"><label>${L('阵营（只作用于本次创建的单舰或整支编队）', 'Faction (applies to this new ship / whole new fleet)')}</label>
      <select id="f-new-role">
        <option value="friendly" ${newRole === 'friendly' ? 'selected' : ''}>${L('友舰（绿）', 'Friendly (green)')}</option>
        <option value="enemy" ${newRole === 'enemy' ? 'selected' : ''}>${L('敌舰（红）', 'Enemy (red)')}</option>
      </select></div>

    <div class="sect-title">${L('单舰创建', 'Create a single ship')}</div>
    <div class="field"><label>${L('新飞船命名（可自定义，用于区分同型号）', 'New ship name (custom, to tell same-class ships apart)')}</label>
      <input id="f-new-name" placeholder="${L('例如 NCC-4774656', 'e.g. NCC-4774656')}" value=""></div>
    <div class="field"><label>${L('部署星球', 'Deploy planet')}</label><select id="f-new-body">${planetOptions(state.planetKey)}</select></div>
    <div class="btns" style="margin-top:4px">
      <button id="btn-create" class="primary" type="button">${L('新建单舰（1 艘）', 'New single ship (1)')}</button>
    </div>

    ${isStation ? '' : `
    <div class="sect-title">${L('编队创建', 'Create a fleet')}</div>
    <div class="field"><label>${L('编队规模（一次生成多少艘，共用同一编队编号）', 'Fleet size (ships sharing one Fleet ID)')}</label>
      <input id="f-fleet-count" type="number" min="2" max="60" step="1" value="${state.fleetCount}"></div>
    <div class="btns" style="margin-top:4px">
      <button id="btn-create-fleet" type="button">${L(`新建编队（${state.fleetCount} 艘）`, `New fleet (${state.fleetCount} ships)`)}</button>
    </div>`}

    <div class="note" style="margin-top:10px">${L(
      '<b>单舰</b>＝只创建 1 艘、不带编队编号，独立部署。<br/><b>编队</b>＝一次创建多艘同型舰，共用同一个编队编号，保存后自动排阵（指挥舰带队）。<br/>飞船库里的型号本身不分敌友：每一次创建按上面的「阵营」决定，创建后也能在单位属性里单独改；同型号的敌舰、友舰互不影响。',
      '<b>Single</b> = exactly 1 ship, no Fleet ID, deployed independently.<br/><b>Fleet</b> = several same-class ships sharing one Fleet ID, auto-arranged after saving (leader leads).<br/>A class itself is neither friendly nor enemy: each creation uses the faction above, and can be changed later per unit. Enemies and friendlies of the same class do not affect each other.',
    )}</div>
  `;
  // 阵营选择只影响「之后」的创建，不重绘面板，避免打断正在输入的舰名
  $('f-new-role')?.addEventListener('change', (e) => {
    state.newRole = e.target.value === 'enemy' ? 'enemy' : 'friendly';
  });
  $('f-fleet-count')?.addEventListener('input', (e) => {
    state.fleetCount = Math.max(2, Math.min(60, Math.round(Number(e.target.value) || 6)));
    const btn = $('btn-create-fleet');
    if (btn) btn.textContent = L(`新建编队（${state.fleetCount} 艘）`, `New fleet (${state.fleetCount} ships)`);
  });
  $('f-new-body')?.addEventListener('change', (e) => {
    const key = e.target.value;
    if (bodySystemOf(key) !== state.viewSystem) switchView(bodySystemOf(key), { quiet: true });
    state.planetKey = key;
    updateSelectedPlanetUi();
    const p = bodyVisual.get(key);
    if (p) { cam.target.copy(p.pos); cam.dist = Math.min(cam.dist, 360); updateCamera(); }
    renderAll();
    setStatus(L(`部署星球：${bodyName(key)}`, `Deploy planet: ${bodyName(key)}`));
  });
  $('btn-create')?.addEventListener('click', () => createShip());
  $('btn-create-fleet')?.addEventListener('click', () => createFleet(state.fleetCount));
  $('f-new-name')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') createShip();
  });
}

function escapeAttr(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}
function phaseDeg(rad) { return +(((Number(rad) || 0) * 180 / Math.PI) % 360).toFixed(1); }
function planetOptions(selected) {
  const opt = (key, name) => `<option value="${key}" ${key === selected ? 'selected' : ''}>`
    + `${name}${L(` · 推荐 ${defaultOrbitKm(key)} km`, ` · suggested ${defaultOrbitKm(key)} km`)}</option>`;
  const solar = PLANETS.map((b) => opt(b.key, b.name.split(' ')[0])).join('');
  const gx = GALAXY_GROUPS.map((g) => `<optgroup label="${g.name}">`
    + g.planets.map((p) => opt(p.key, p.name)).join('') + '</optgroup>').join('');
  return `<optgroup label="${L('太阳系', 'Solar System')}">${solar}</optgroup>${gx}`;
}
function patrolRows(inst) {
  const pts = inst.patrol?.waypoints_helio_m ?? [];
  if (!pts.length) return `<div class="empty-tip">${L('还没有航点，至少需要 2 个。', 'No waypoints yet; at least 2 are required.')}</div>`;
  return pts.map((p, i) => `
    <div class="wp-row"><b>${i + 1}</b><span>${fmtAU(p[0])}, ${fmtAU(p[2])}</span>
      <button class="wp-del" data-i="${i}" type="button" title="${L('删除', 'Delete')}">×</button></div>
  `).join('');
}

function setPlacement(inst, mode) {
  if (mode === 'patrol' && kindOf(inst) === 'station') return;   // 空间站不参与巡逻
  if (mode === 'orbit') {
    inst.placement = 'orbit';
    if (!inst.orbit) inst.orbit = defaultOrbit('earth');
    delete inst.fixed;
    delete inst.patrol;
  } else if (mode === 'fixed-near') {
    inst.placement = 'fixed';
    const key = inst.orbit?.bodyKey ?? inst.fixed?.bodyKey ?? 'earth';
    inst.fixed = {
      bodyKey: key,
      ...defaultOrbit(key),
      ...(inst.fixed ?? {}),
      bodyKey: key,
    };
    delete inst.orbit;
    delete inst.patrol;
  } else if (mode === 'fixed-deep') {
    inst.placement = 'fixed';
    const p = inst.fixed?.bodyKey ? orbitPositionHelio(inst.fixed.bodyKey, inst.fixed) : (inst.fixed?.position_helio_m ?? instanceScenePos(inst));
    inst.fixed = { bodyKey: null, position_helio_m: p.slice() };
    delete inst.orbit;
    delete inst.patrol;
  } else if (mode === 'patrol') {
    inst.placement = 'patrol';
    if (!inst.patrol?.waypoints_helio_m?.length) {
      const base = instanceScenePos(inst);
      inst.patrol = {
        waypoints_helio_m: [base.slice(), [base[0] + 0.4 * AU_m, base[1], base[2]]],
        warpFactor: 0.5,
      };
    }
    delete inst.orbit;
    delete inst.fixed;
  }
}

// ---------------------------------------------------------------- 保存 / 删除
function validate() {
  const all = [...state.instances, ...(state.draft ? [state.draft] : [])];
  for (const inst of all) {
    if (!/^[a-z0-9][a-z0-9-_]{0,63}$/i.test(String(inst.id ?? ''))) {
      return L(`非法单位 ID：${inst.id}`, `Invalid unit ID: ${inst.id}`);
    }
    if (inst.dockedTo) {
      const target = all.find((s) => s.id === inst.dockedTo.targetId);
      if (!target) return L(`${inst.shortName ?? inst.id} 的对接目标不存在`, `Docking target of ${inst.shortName ?? inst.id} does not exist`);
      if (wouldDockCycle(inst, target.id)) return L(`${inst.shortName ?? inst.id} 的对接关系出现循环`, `Docking relationship of ${inst.shortName ?? inst.id} is circular`);
    }
    if (inst.placement === 'patrol' && kindOf(inst) === 'station') {
      return L(`${inst.shortName ?? inst.id} 是空间站，不能设置巡逻航线`, `${inst.shortName ?? inst.id} is a station and cannot have a patrol route`);
    }
    if (inst.placement === 'patrol' && (inst.patrol?.waypoints_helio_m?.length ?? 0) < 2) {
      return L(`${inst.shortName ?? inst.id} 的巡逻航线至少需要 2 个航点`, `Patrol route of ${inst.shortName ?? inst.id} needs at least 2 waypoints`);
    }
  }
  return null;
}

async function saveScene() {
  if (state.draft) {
    const inst = state.draft;
    if (!inst.name) inst.name = inst.shortName = inst.id;
    if (!inst.shortName) inst.shortName = inst.name;
    state.instances.push(inst);
  }
  const err = validate();
  if (err) {
    setStatus(err, 'err');
    if (state.draft) state.instances.pop();
    return;
  }
  const r = await window.shipAPI?.saveScene?.({ instances: state.instances, worldId: state.world?.id });
  if (!r?.ok) {
    setStatus(L('保存失败：', 'Save failed: ') + (r?.error || L('未知错误', 'unknown error')), 'err');
    return;
  }
  state.selectedId = state.draft?.id ?? state.selectedId;
  state.draft = null;
  state.dirty = false;
  state.world = r.world ?? state.world;
  setStatus(L(`已保存 ${r.count} 个单位 → 「${state.world?.name ?? '默认'}」`, `Saved ${r.count} unit(s) → "${state.world?.name ?? 'Default'}"`), 'ok');
  await load({ keepSelection: true });
}

/** 删除一个场景单位（条目底部/右侧/顶栏共用）；其余单位保留在场景内 */
async function deleteInstance(id) {
  const inst = state.instances.find((s) => s.id === id);
  if (!inst) return;
  if (!confirm(L(`从场景中删除「${inst.shortName ?? inst.name}」？\n只会删除 index.json 里的这条部署记录，不会删除飞船类文件夹；其他单位保留。`,
    `Delete "${inst.shortName ?? inst.name}" from the scene?\nOnly this deployment entry in index.json is removed; the ship class folder stays and other units are kept.`))) return;
  // 删除只针对已有单位：未保存的新建草稿先搁置，避免被顺带写入场景
  const pendingDraft = state.draft;
  state.draft = null;
  state.instances = state.instances.filter((s) => s.id !== id);
  // 被删单位若是停靠母舰：子舰解除对接后继续留在场景里
  for (const s of state.instances) {
    if (s.dockedTo?.targetId === id) {
      delete s.dockedTo;
      ensurePlacement(s);
    }
  }
  if (state.selectedId === id) state.selectedId = null;
  renderAll();
  await saveScene();
  if (pendingDraft) {
    state.draft = pendingDraft;
    renderAll();
    markDirty();
  }
}

async function deleteSelected() {
  if (state.selectedId) await deleteInstance(state.selectedId);
}

/** 顶栏/Delete 键共用：有草稿则丢弃草稿，否则删除选中实例 */
function deleteCurrent() {
  if (state.draft) {
    state.draft = null;
    state.selectedId = null;
    state.mode = 'select';
    renderAll();
    setHint(L('已取消新建单位。', 'New unit cancelled.'));
    setStatus(L('已取消新建 · 未写入场景', 'New unit cancelled · nothing written to the scene'));
    return;
  }
  if (state.selectedId) deleteSelected();
}

function refreshDeleteButton() {
  const b = $('btn-delete-sel');
  if (b) b.disabled = !selectedUnit();
}

// ---------------------------------------------------------------- 3D 交互
const raycaster = new THREE.Raycaster();
const pointer = new THREE.Vector2();
const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
let drag = null;
let downAt = null;
let moved = 0;

function setPointer(ev) {
  const r = canvas.getBoundingClientRect();
  pointer.x = ((ev.clientX - r.left) / r.width) * 2 - 1;
  pointer.y = -((ev.clientY - r.top) / r.height) * 2 + 1;
}

function pick(ev) {
  setPointer(ev);
  raycaster.setFromCamera(pointer, camera);
  // 远景下星球只有几个像素：拾取球按相机距离放大，点选/双击不落空
  const k = Math.min(16, Math.max(1, cam.dist / 420));
  for (const m of planetMeshes) if (m.userData.isPick) m.scale.setScalar(k);
  const units = raycaster.intersectObjects(pickables, false);
  if (units.length) return { type: 'unit', obj: units[0].object };
  const planets = raycaster.intersectObjects(planetMeshes, false);
  if (planets.length) return { type: 'planet', key: planets[0].object.userData.bodyKey };
  const hit = new THREE.Vector3();
  if (raycaster.ray.intersectPlane(plane, hit)) return { type: 'plane', point: hit };
  return null;
}

function planeHelio(p) {
  const o = activeSystem?.view.origin_m ?? [0, 0, 0];
  return [p.x / SCALE + o[0], p.y / SCALE + o[1], p.z / SCALE + o[2]];
}

function updateHoverCursor(ev) {
  if (state.mode !== 'select') { canvas.style.cursor = 'crosshair'; return; }
  const hit = pick(ev);
  canvas.style.cursor = hit?.type === 'unit' || hit?.type === 'planet' ? 'pointer' : 'grab';
}

canvas.addEventListener('pointerdown', (ev) => {
  if (ev.button !== 0 && ev.button !== 1 && ev.button !== 2) return;
  if (ev.button !== 0) ev.preventDefault();
  canvas.setPointerCapture(ev.pointerId);
  drag = { x: ev.clientX, y: ev.clientY, pan: ev.button !== 0 };
  downAt = { x: ev.clientX, y: ev.clientY };
  moved = 0;
  canvas.style.cursor = drag.pan ? 'move' : 'grabbing';
});
canvas.addEventListener('pointermove', (ev) => {
  if (!drag) { updateHoverCursor(ev); return; }
  const dx = ev.clientX - drag.x;
  const dy = ev.clientY - drag.y;
  drag.x = ev.clientX;
  drag.y = ev.clientY;
  moved += Math.abs(dx) + Math.abs(dy);
  if (drag.pan) {
    // 右键/中键拖动平移：按当前视距换算每像素对应的世界尺寸
    const k = 2 * cam.dist * Math.tan(camera.fov * Math.PI / 360) / Math.max(1, canvas.clientHeight);
    const right = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 0);
    const up = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 1);
    cam.target.addScaledVector(right, -dx * k).addScaledVector(up, dy * k);
  } else {
    // 与之前相反：向右拖动 → 视角向右转（用户反馈原来左右是反的）
    cam.yaw += dx * 0.006;
    cam.pitch = Math.max(-1.45, Math.min(1.45, cam.pitch + dy * 0.005));
  }
  updateCamera();
});
canvas.addEventListener('pointerup', (ev) => {
  if (!drag) return;
  const wasDrag = moved > 6 || drag.pan;
  drag = null;
  updateHoverCursor(ev);
  if (wasDrag) return;
  handleClick(ev);
});
canvas.addEventListener('pointercancel', () => { drag = null; });
canvas.addEventListener('contextmenu', (ev) => ev.preventDefault());

canvas.addEventListener('wheel', (ev) => {
  ev.preventDefault();
  cam.dist = Math.max(12, Math.min(9000, cam.dist * Math.exp(ev.deltaY * 0.0012)));
  updateCamera();
}, { passive: false });

canvas.addEventListener('dblclick', (ev) => {
  const h = pick(ev);
  if (h?.type === 'planet') focusBody(h.key);
  else if (h?.type === 'unit') {
    const inst = instanceById(h.obj.userData.unitId);
    if (inst) focusOn(unitScenePos(inst));
  }
});

function handleClick(ev) {
  const hit = pick(ev);
  const inst = selectedUnit();

  if (state.mode === 'pick-body' && inst && hit?.type === 'planet') {
    if (placementMode(inst) === 'orbit') {
      inst.orbit.bodyKey = hit.key;
      inst.orbit.alt_m = defaultOrbitKm(hit.key) * 1000;
    } else if (placementMode(inst) === 'fixed-near') {
      inst.fixed.bodyKey = hit.key;
      inst.fixed.alt_m = defaultOrbitKm(hit.key) * 1000;
    }
    state.planetKey = hit.key;
    updateSelectedPlanetUi();
    state.mode = 'select';
    renderAll();
    markDirty();
    setHint(L(`已选择星球：${bodyName(hit.key)}`, `Planet selected: ${bodyName(hit.key)}`));
    return;
  }

  if (state.mode === 'pick-deep' && inst && hit?.type === 'plane') {
    inst.fixed = { bodyKey: null, position_helio_m: planeHelio(hit.point) };
    inst.placement = 'fixed';
    state.mode = 'select';
    renderAll();
    markDirty();
    setHint(L(`已设置深空定点：${fmtAU(inst.fixed.position_helio_m[0])}, ${fmtAU(inst.fixed.position_helio_m[2])}`,
      `Deep space fixed point set: ${fmtAU(inst.fixed.position_helio_m[0])}, ${fmtAU(inst.fixed.position_helio_m[2])}`));
    return;
  }

  if (state.mode === 'patrol-add' && inst && hit?.type === 'plane') {
    inst.patrol.waypoints_helio_m.push(planeHelio(hit.point));
    state.mode = 'select';
    renderAll();
    markDirty();
    setHint(L(`已添加航点 ${inst.patrol.waypoints_helio_m.length}`, `Waypoint ${inst.patrol.waypoints_helio_m.length} added`));
    return;
  }

  if (hit?.type === 'unit') {
    const id = hit.obj.userData.unitId;
    if (hit.obj.userData.draft && state.draft) {
      state.selectedId = null;
    } else {
      state.draft = null;
      state.selectedId = id;
      const si = state.instances.find((s) => s.id === id);
      if (si) syncViewToInstance(si);
    }
    state.mode = 'select';
    renderAll();
    return;
  }
  if (hit?.type === 'planet') {
    // 选择星球作为部署目标：之后点左侧飞船直接放到这颗星球
    focusBody(hit.key);
    return;
  }
}

function focusBody(key) {
  if (bodySystemOf(key) !== state.viewSystem) switchView(bodySystemOf(key), { quiet: true });
  const b = bodyVisual.get(key);
  if (!b) return;
  state.planetKey = key;
  updateSelectedPlanetUi();
  cam.target.copy(b.pos);
  cam.dist = Math.min(cam.dist, 220);
  updateCamera();
  setStatus(L(`部署星球：${bodyName(key)} · 左侧选飞船 → 右侧「新建单舰 / 新建编队」`,
    `Deploy planet: ${bodyName(key)} · pick a ship on the left → "New Ship" on the right`));
}

/** 切换整个 3D 视图到指定星系（太阳系 / 六大星系）；focusKey 给了就同时对准那颗行星 */
function switchView(id, { focusKey = null, quiet = false } = {}) {
  const view = VIEW_BY_ID.get(id);
  if (!view) return;
  setActiveSystem(view.id);
  if (!bodyVisual.has(state.planetKey)) state.planetKey = defaultBodyKeyOf(view);
  cam.target.set(0, 0, 0);
  cam.dist = overviewDist(view);
  if (focusKey && bodyVisual.has(focusKey)) {
    state.planetKey = focusKey;
    cam.target.copy(bodyVisual.get(focusKey).pos);
    cam.dist = 300;
  }
  updateSelectedPlanetUi();
  updateCamera();
  renderAll();
  if (!quiet) {
    setStatus(L(`当前视图：${viewLabel(view)} · 双击行星聚焦、滚轮缩放`, `Current view: ${viewLabel(view)} · double-click a planet to focus, scroll to zoom`));
    setHint(L('左键旋转 · 右键平移 · 滚轮缩放 · 双击行星聚焦 · 选中单位后按 F 跟随',
      'Left-drag to rotate · Right-drag to pan · Scroll to zoom · Double-click a planet to focus · Press F to follow a selected unit'));
  }
}
function focusOn(pos) {
  cam.target.copy(pos);
  cam.dist = Math.min(Math.max(cam.dist, 120), 700);
  updateCamera();
}
$('btn-focus')?.addEventListener('click', () => {
  const inst = selectedUnit();
  if (inst) focusOn(unitScenePos(inst));
});
$('btn-delete-sel')?.addEventListener('click', () => deleteCurrent());
window.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && (e.key === 's' || e.key === 'S')) {
    e.preventDefault();
    saveScene();
    return;
  }
  if (e.key === 'Escape') {
    if (state.mode !== 'select') {
      state.mode = 'select';
      renderAll();
      setHint(L('已取消视图取点。', 'Point picking cancelled.'));
    } else if (state.selectedId) {
      state.selectedId = null;
      renderAll();
    }
    return;
  }
  const tag = e.target?.tagName;
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
  if (e.key === 'Delete' || e.key === 'Backspace') {
    e.preventDefault();
    deleteCurrent();
  }
  if (e.key === 'f' || e.key === 'F') {
    const inst = selectedUnit();
    if (inst) focusOn(unitScenePos(inst));
  }
});
$('btn-overview')?.addEventListener('click', () => {
  const view = activeSystem?.view ?? SOL_VIEW;
  cam.target.set(0, 0, 0);
  cam.dist = overviewDist(view);
  updateCamera();
  setStatus(L(`${viewLabel(view)}全景 · 滚轮缩放 / 双击星球聚焦`, `${viewLabel(view)} overview · scroll to zoom / double-click a planet to focus`));
});

// ---------------------------------------------------------------- 载入 / 全局
async function load({ keepSelection = false } = {}) {
  if (!window.shipAPI?.loadScene) {
    setStatus(L('只能在 Electron 桌面版中编辑场景', 'Scene editing is only available in the Electron desktop app'), 'err');
    return;
  }
  const r = await window.shipAPI.loadScene();
  if (!r?.ok) {
    setStatus(L('读取场景失败：', 'Failed to load scene: ') + (r?.error || L('未知错误', 'unknown error')), 'err');
    return;
  }
  const keepId = keepSelection ? state.selectedId : null;
  state.dir = r.dir;
  state.world = r.world ?? null;
  {
    const tag = $('world-tag');
    if (tag) tag.textContent = L(`世界：${state.world?.name ?? '—'}`, `World: ${state.world?.name ?? '—'}`);
  }
  state.classes = r.classes || [];
  state.classMap.clear();
  for (const c of state.classes) state.classMap.set(c.classId, c);
  state.instances = (r.instances || []).map((s, i) => {
    const inst = ensurePlacement({ ...s });
    // 旧存档里没有 orbit 的实例：按序号错开默认相位，避免叠在一起
    if (!s.orbit && inst.placement === 'orbit' && inst.orbit) {
      inst.orbit.phase = (i * 0.85) % (Math.PI * 2);
    }
    return inst;
  });
  state.draft = null;
  state.selectedId = state.instances.some((s) => s.id === keepId) ? keepId : null;
  if (!state.classMap.has(state.selectedClassId)) state.selectedClassId = null;
  state.mode = 'select';
  state.dirty = false;
  if (!SOLAR_BY_KEY[state.planetKey] && !GALAXY_BODY_BY_KEY.has(state.planetKey)) state.planetKey = 'earth';
  // 打开编辑器时自动进入部署目标所在星系（存档里部署在贝久就显示贝久星系）
  if (bodySystemOf(state.planetKey) !== state.viewSystem) {
    const view = VIEW_BY_ID.get(bodySystemOf(state.planetKey)) ?? SOL_VIEW;
    setActiveSystem(view.id);
    cam.target.set(0, 0, 0);
    cam.dist = overviewDist(view);
    updateCamera();
  }
  updateSelectedPlanetUi();
  renderAll();
  setStatus(L(`已读取 ${state.instances.length} 个场景单位 · ${state.dir}`, `Loaded ${state.instances.length} scene unit(s) · ${state.dir}`), 'ok');
  setHint(L('左键旋转 · 右键平移 · 滚轮缩放 · 双击聚焦 · F 聚焦选中 · Esc 取消取点',
    'Left-drag to rotate · Right-drag to pan · Scroll to zoom · Double-click to focus · F to focus the selection · Esc to cancel picking'));
}

function renderAll() {
  renderClassList();
  renderInstanceList();
  renderInspector();
  rebuildUnits();
  renderTabs();
  refreshDeleteButton();
}

function resize() {
  const w = viewport.clientWidth, h = viewport.clientHeight;
  camera.aspect = w / Math.max(1, h);
  camera.updateProjectionMatrix();
  renderer.setSize(w, h, false);
  labelRenderer.setSize(w, h);
}
window.addEventListener('resize', resize);

$('btn-save')?.addEventListener('click', () => saveScene());
$('btn-reload')?.addEventListener('click', async () => {
  if (state.dirty && !confirm(L('有未保存的修改，重新载入会丢失。继续？', 'There are unsaved changes; reloading will lose them. Continue?'))) return;
  await load();
});
$('btn-close')?.addEventListener('click', () => window.shipAPI?.closeWindow?.());

// 语言切换按钮（HTML 静态文案由 i18n.applyDomLang 处理）
const langBtn = $('btn-lang');
const syncLangBtn = () => { if (langBtn) langBtn.textContent = isEn() ? '中文' : 'EN'; };
langBtn?.addEventListener('click', () => toggleLang());
onLangChange(() => {
  syncLangBtn();
  // 视图标签 / 部署目标星球 / 状态栏 / 提示语
  try {
    const tag = $('view-tag');
    const v = activeSystem?.view;
    if (tag && v) tag.textContent = L(`${viewLabel(v)} · 1 AU = 100 单位`, `${viewLabel(v)} · 1 AU = 100 units`);
    updateSelectedPlanetUi();
    if (statusEl && state.dirty) setStatus(L(`未保存 · ${state.dir || 'ships/'}`, `Unsaved · ${state.dir || 'ships/'}`), '');
    if (hintEl && !state.editing) setHint(L('在左侧选择飞船型号，右侧选阵营后点「新建单舰」或「新建编队」。', 'Pick a ship class on the left, choose a faction on the right, then click "New Ship" or "New Fleet".'));
  } catch { /* 界面尚未初始化完 */ }
});
syncLangBtn();

const labelProj = new THREE.Vector3();
function labelPriority(key) {
  if (key === 'earth') return 0;
  if (key === state.planetKey) return 1;
  if (key === 'sun' || key.endsWith(':star')) return 2;
  if (key === 'moon') return 9;
  return 5;
}
function updateLabelVisibility() {
  // 星球标签按屏幕空间去重叠：全景时也能看到各行星，只有互相压住才隐藏低优先级的
  const w = viewport.clientWidth, h = viewport.clientHeight;
  const kept = [];
  const ordered = [...planetLabels].sort((a, b) => labelPriority(a.key) - labelPriority(b.key));
  for (const { label } of ordered) {
    labelProj.copy(label.position).project(camera);
    let show = labelProj.z < 1;
    if (show) {
      const sx = (labelProj.x * 0.5 + 0.5) * w;
      const sy = (-labelProj.y * 0.5 + 0.5) * h;
      const lw = label.element.textContent.length * 12 + 12;
      const rect = { x: sx - lw / 2, y: sy - 16, w: lw, h: 16 };
      show = !kept.some((r) => rect.x < r.x + r.w && r.x < rect.x + rect.w
        && rect.y < r.y + r.h && r.y < rect.y + rect.h);
      if (show) kept.push(rect);
    }
    // CSS2DRenderer 每帧按 object.visible 管理 display，必须改 visible 而不是 style
    label.visible = show;
  }
  // 单位标签：选中时常显；其余在默认视距内显示，并做屏幕空间去重叠（停靠簇不再堆字）
  const unitLabels = [];
  unitsRoot.traverse((o) => {
    if (o.isCSS2DObject && o.userData.unitLabel) unitLabels.push(o);
  });
  unitLabels.sort((a, b) => (b.userData.selected ? 1 : 0) - (a.userData.selected ? 1 : 0));
  for (const o of unitLabels) {
    let show = o.userData.selected || cam.dist <= 420;
    if (show) {
      labelProj.copy(o.position).project(camera);
      show = labelProj.z < 1;
      if (show) {
        const sx = (labelProj.x * 0.5 + 0.5) * w;
        const sy = (-labelProj.y * 0.5 + 0.5) * h;
        const lw = o.element.textContent.length * 12 + 12;
        const rect = { x: sx - lw / 2, y: sy - 16, w: lw, h: 16 };
        show = !kept.some((r) => rect.x < r.x + r.w && r.x < rect.x + rect.w
          && rect.y < r.y + r.h && r.y < rect.y + rect.h);
        if (show) kept.push(rect);
      }
    }
    o.visible = show;
  }
}

function loop() {
  requestAnimationFrame(loop);
  updateMarkerScales();
  updateLabelVisibility();
  renderer.render(scene, camera);
  labelRenderer.render(scene, camera);
}

// 顶栏「视图」下拉：太阳系 + 六大星系，切换即换整套场景坐标
{
  const sel = $('view-system');
  if (sel) {
    sel.innerHTML = VIEW_SYSTEMS.map((v) => `<option value="${v.id}">${viewLabel(v)}</option>`).join('');
    sel.value = 'sol';
    sel.addEventListener('change', () => switchView(sel.value));
  }
  setActiveSystem('sol');
  const e = bodyVisual.get('earth');
  if (e) { cam.target.copy(e.pos); cam.dist = 360; }
  updateSelectedPlanetUi();
}

updateCamera();
resize();
loop();
load();

// 测试/调试入口（不影响正常编辑）
window.__sceneEditor = {
  state, load, saveScene, renderAll, rebuildUnits, switchView, focusBody, VIEW_SYSTEMS,
  unitScenePos, setPlacement, cam, camera, bodyVisual, unitOutsideView,
};
