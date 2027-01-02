// Electron 主进程：本地 app:// 协议 + WebGPU 启用 + 冒烟截图模式
import { app, BrowserWindow, protocol, net, ipcMain, dialog, shell } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { normalizeShipDef, mergeShipInstance } from '../shared/ship/shipConfig.js';
import { GALAXY_REGISTRY } from '../shared/galaxy/galaxyData.js';
import { L, setLang } from '../shared/i18n.js';

// 父进程/调试终端关闭管道后继续 console.log 会抛 EPIPE 未捕获异常（主进程直接崩）；
// 这里吞掉管道写错误，日志写不出去就算了，不影响游戏窗口。
for (const stream of [process.stdout, process.stderr]) {
  stream?.on?.('error', (err) => {
    if (err?.code === 'EPIPE' || err?.code === 'ERR_STREAM_DESTROYED') return;
  });
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
// 品牌改名（Enterprise-D Flight → Star Trek Deep Space）后兼容旧存档目录：
// 已有旧 userData（包装版 "Enterprise-D Flight" 或开发版 "enterprise-d-flight"）就直接沿用，避免本地世界/飞船丢失；
// 全新安装才使用新目录 "Star Trek Deep Space"。
try {
  const appData = app.getPath('appData');
  const oldDirs = ['Enterprise-D Flight', 'enterprise-d-flight']
    .map((d) => path.join(appData, d))
    .filter((d) => fs.existsSync(d));
  if (oldDirs.length) app.setPath('userData', oldDirs[0]);
} catch { /* 忽略，退回默认目录 */ }

const SMOKE = process.argv.includes('--smoke');
const SELFTEST = process.argv.includes('--selftest');
const SHOTS = process.argv.includes('--shots');
const WARPDEMO = process.argv.includes('--warpdemo');
const SOLARSHOTS = process.argv.includes('--solarshots');
const VIEW = process.argv.includes('--view');
const FLY = process.argv.includes('--fly');
const EDITOR_SHOT = process.argv.includes('--editor-shot');
const EDITOR = process.argv.includes('--editor') || EDITOR_SHOT;
const COMBATTEST = process.argv.includes('--combattest');
const DOCKTEST = process.argv.includes('--docktest');
const INTERCEPTTEST = process.argv.includes('--intercepttest');
const CAMTEST = process.argv.includes('--camtest');
const PERFTEST = process.argv.includes('--perftest');
const HUGTEST = process.argv.includes('--hugtest');
const PHASERTEST = process.argv.includes('--phasertest');
const FLICKERTEST = process.argv.includes('--dockflicker');
const NODRIFTTEST = process.argv.includes('--nodrifttest');
const STARTCLICK = process.argv.includes('--startclick');
const START_SHOT = process.argv.includes('--start-shot');
const SMAPSHOT = process.argv.includes('--smapshot');
const GALAXYFLIGHT = process.argv.includes('--galaxyflight');
const EDITOR_TEST = process.argv.includes('--editor-test');
const EDITOR_CLASS_ARG = (process.argv.find((a) => a.startsWith('--editor-class=')) || '').split('=')[1] || null;
const EDITOR_MODE = EDITOR || EDITOR_TEST;
const SCENE_EDITOR_TEST = process.argv.includes('--scene-editor-test');
const SCENE_EDITOR_PERSIST_TEST = process.argv.includes('--scene-editor-persist-test');
const NPCTEST = process.argv.includes('--npc-test');
const MOVINGDOCKTEST = process.argv.includes('--movingdock-test');
const WORLDSTEST = process.argv.includes('--worlds-test');
const DOCKPORTTEST = process.argv.includes('--dockport-test');
const DOCKSTERNTEST = process.argv.includes('--dockstern-test');
const SHIPMANAGERTEST = process.argv.includes('--shipmanager-test');
const JITTERTEST = process.argv.includes('--jitter-test');
const PLANETFLICKERTEST = process.argv.includes('--planetflicker-test');
const RENDER_INTRO = process.argv.includes('--render-intro');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 背景音乐需要在无用户手势时也能自动开始循环播放
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } },
]);

// WebGPU（macOS/Metal）。若环境不支持，three 的 WebGPURenderer 会自动回退 WebGL2。
app.commandLine.appendSwitch('enable-unsafe-webgpu');
app.commandLine.appendSwitch('ignore-gpu-blocklist');

// 主进程文案语言：ready 之前按系统语言初始化一次（localStorage 记忆只在渲染进程生效）
setLang(app.getLocale().toLowerCase().startsWith('zh') ? 'zh' : 'en');

function serveAppProtocol() {
  protocol.handle('app', (request) => {
    const url = new URL(request.url);
    // 星系注册表：Web Worker 拿不到 preload 注入，改从这里取（与主进程扫盘结果同源）
    if (url.host === 'bundle' && url.pathname === '/__galaxy_registry.json') {
      return new Response(JSON.stringify(GALAXY_REGISTRY), {
        headers: { 'content-type': 'application/json' },
      });
    }
    const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
    // 打包版：ships/ 与 music/ 指向用户数据目录，安装包本身不带这些文件
    const isShips = rel === 'ships' || rel.startsWith('ships/');
    const isMusic = rel === 'music' || rel.startsWith('music/');
    const base = path.resolve(isShips ? SHIPS_DIR : (isMusic ? MUSIC_DIR : ROOT));
    const tail = rel.startsWith('ships/')
      ? rel.slice('ships/'.length)
      : (rel.startsWith('music/') ? rel.slice('music/'.length) : rel);
    let filePath = path.resolve(base, tail);
    if (filePath !== base && !filePath.startsWith(base + path.sep)) {
      return new Response('Forbidden', { status: 403 });
    }
    // 打包版：electron-builder 会剔除 node_modules/three/examples（three addons 目录），
    // 构建时已把该目录复制到 vendor/three/examples；源码运行仍直接读 node_modules。
    if (rel.startsWith('node_modules/three/examples/') && !fs.existsSync(filePath)) {
      const vendorBase = path.resolve(ROOT, 'vendor/three');
      const vend = path.resolve(vendorBase, rel.slice('node_modules/three/'.length));
      if (vend.startsWith(vendorBase + path.sep) && fs.existsSync(vend)) filePath = vend;
    }
    return net.fetch(pathToFileURL(filePath).toString())
      .catch((err) => {
        console.error('APP_PROTO_FAIL ' + request.url + ' :: ' + (err?.message || err));
        throw err;
      });
  });
}

// ---------------- 飞船文件夹（同级舰共享一个类文件夹）
// ships/<classId>/ship.json + 模型 + 音效；ships/index.json 存同级舰实例。
// 开发时直接读项目里的 ships/；打包后读用户数据目录，方便单独分发飞船包。
// ENTERPRISE_SHIPS_DIR 可强制指定飞船目录（便携版/测试用）。
const DEV_SHIPS_DIR = path.join(ROOT, 'ships');
const USER_SHIPS_DIR = path.join(app.getPath('userData'), 'ships');
function hasShips(dir) {
  try {
    if (fs.existsSync(path.join(dir, 'index.json'))) return true;
    return fs.readdirSync(dir, { withFileTypes: true })
      .some((d) => d.isDirectory() && fs.existsSync(path.join(dir, d.name, 'ship.json')));
  } catch { return false; }
}
const SHIPS_DIR = process.env.ENTERPRISE_SHIPS_DIR
  ? path.resolve(process.env.ENTERPRISE_SHIPS_DIR)
  : (hasShips(DEV_SHIPS_DIR) ? DEV_SHIPS_DIR : USER_SHIPS_DIR);
const MANIFEST = path.join(SHIPS_DIR, 'index.json');
const SAFE_ID = /^[a-z0-9][a-z0-9-_]{0,63}$/i;

function ensureShipsDir() {
  fs.mkdirSync(SHIPS_DIR, { recursive: true });
}

// ---------------- 背景音乐文件夹（与 ships/ 同级）
// 直接往 music/ 里放音频文件即可在游戏内识别；支持常见格式（mp3/ogg/wav/flac/m4a/aac/opus/wma）。
// 开发时读项目里的 music/；打包后读用户数据目录（首次为空时复制随包的默认曲目）。
const DEV_MUSIC_DIR = path.join(ROOT, 'music');
const USER_MUSIC_DIR = path.join(app.getPath('userData'), 'music');
const MUSIC_DIR = process.env.ENTERPRISE_MUSIC_DIR
  ? path.resolve(process.env.ENTERPRISE_MUSIC_DIR)
  : (process.defaultApp ? DEV_MUSIC_DIR : USER_MUSIC_DIR);
const AUDIO_EXT = new Set(['.mp3', '.ogg', '.wav', '.flac', '.m4a', '.aac', '.opus', '.wma', '.webm']);

function ensureMusicDir() {
  fs.mkdirSync(MUSIC_DIR, { recursive: true });
  if (MUSIC_DIR === USER_MUSIC_DIR) {
    try {
      const hasAudio = fs.readdirSync(MUSIC_DIR).some((n) => AUDIO_EXT.has(path.extname(n).toLowerCase()));
      if (!hasAudio && fs.existsSync(DEV_MUSIC_DIR)) {
        for (const n of fs.readdirSync(DEV_MUSIC_DIR)) {
          if (AUDIO_EXT.has(path.extname(n).toLowerCase())) {
            fs.copyFileSync(path.join(DEV_MUSIC_DIR, n), path.join(MUSIC_DIR, n));
          }
        }
      }
    } catch { /* 复制失败不影响启动 */ }
  }
}

function listMusicTracks() {
  ensureMusicDir();
  const tracks = [];
  for (const d of fs.readdirSync(MUSIC_DIR, { withFileTypes: true })) {
    if (!d.isFile()) continue;
    const ext = path.extname(d.name);
    if (!AUDIO_EXT.has(ext.toLowerCase())) continue;
    tracks.push({ file: d.name, name: path.basename(d.name, ext), ext: ext.slice(1).toLowerCase() });
  }
  tracks.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true, sensitivity: 'base' }));
  return tracks;
}

// ---------------- 世界（一个世界 = 一整套完整场景部署）
// 飞船类文件夹 ships/<classId>/ 全局共用（制作一艘飞船，所有世界都能部署）；
// 每个世界只记录“场景里部署了哪些单位”。实时文件仍是 ships/index.json，
// 游戏、开始界面、场景编辑器都读它；切换世界时先把当前场景写回
// ships/worlds/<世界id>.json，再把目标世界的内容写入 index.json。
const WORLDS_DIR = path.join(SHIPS_DIR, 'worlds');
const WORLDS_REGISTRY = path.join(WORLDS_DIR, 'registry.json');

function readJsonSafe(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

function worldFile(id) { return path.join(WORLDS_DIR, `${id}.json`); }

/** 世界清单；首次运行时把现有 index.json 存成「世界一」（原文件保留不动） */
function readWorldRegistry() {
  let reg = readJsonSafe(WORLDS_REGISTRY);
  if (!reg || !Array.isArray(reg.worlds) || !reg.worlds.length) {
    const now = new Date().toISOString();
    const live = readJsonSafe(MANIFEST);
    const ships = Array.isArray(live?.ships) ? live.ships : [];
    if (!fs.existsSync(worldFile('world-1'))) writeJson(worldFile('world-1'), { schemaVersion: 1, ships });
    reg = {
      schemaVersion: 1,
      activeWorldId: 'world-1',
      worlds: [{ id: 'world-1', name: '世界一', createdAt: now, updatedAt: now }],
    };
    writeJson(WORLDS_REGISTRY, reg);
  }
  if (!reg.worlds.some((w) => w.id === reg.activeWorldId)) reg.activeWorldId = reg.worlds[0].id;
  return reg;
}

function saveWorldRegistry(reg) { writeJson(WORLDS_REGISTRY, reg); }

function readWorldShips(id) {
  const j = readJsonSafe(worldFile(id));
  return Array.isArray(j?.ships) ? j.ships : [];
}

function readWorldSnapshot(id) {
  const j = readJsonSafe(worldFile(id));
  return j?.sceneSnapshot && typeof j.sceneSnapshot === 'object' ? j.sceneSnapshot : null;
}

function writeWorldShips(id, ships, sceneSnapshot = null) {
  const doc = { schemaVersion: 1, ships };
  if (sceneSnapshot && typeof sceneSnapshot === 'object') doc.sceneSnapshot = sceneSnapshot;
  writeJson(worldFile(id), doc);
}

function readManifestSnapshot() {
  const live = readJsonSafe(MANIFEST);
  return live?.sceneSnapshot && typeof live.sceneSnapshot === 'object' ? live.sceneSnapshot : null;
}

/** 把实时 index.json 里的场景写回当前世界文件（切走 / 新建前调用） */
function syncActiveWorldFile() {
  const reg = readWorldRegistry();
  const live = readJsonSafe(MANIFEST);
  writeWorldShips(reg.activeWorldId, Array.isArray(live?.ships) ? live.ships : [], live?.sceneSnapshot ?? null);
}

/** 把某个世界的内容装载为实时 index.json */
function activateWorld(id, reg = readWorldRegistry()) {
  syncActiveWorldFile();
  const doc = { schemaVersion: 1, ships: readWorldShips(id) };
  const snap = readWorldSnapshot(id);
  if (snap) doc.sceneSnapshot = snap;
  writeJson(MANIFEST, doc);
  reg.activeWorldId = id;
  const w = reg.worlds.find((x) => x.id === id);
  if (w) w.updatedAt = new Date().toISOString();
  saveWorldRegistry(reg);
}

function activeWorldInfo() {
  const reg = readWorldRegistry();
  const w = reg.worlds.find((x) => x.id === reg.activeWorldId);
  return { id: reg.activeWorldId, name: w?.name ?? reg.activeWorldId };
}

/** 某飞船类在所有世界里的部署总数（删除共享飞船时保护其它世界的数据） */
function classUsageAllWorlds(classId) {
  const reg = readWorldRegistry();
  const live = readJsonSafe(MANIFEST);
  let count = 0;
  for (const w of reg.worlds) {
    const ships = w.id === reg.activeWorldId
      ? (Array.isArray(live?.ships) ? live.ships : [])
      : readWorldShips(w.id);
    count += ships.filter((s) => String(s?.classId ?? s?.id ?? '') === String(classId)).length;
  }
  return count;
}

/** 从其它世界移除某飞船类的部署记录（删除共享飞船类时调用；当前世界由 writeManifest 处理） */
function removeClassFromOtherWorlds(classId) {
  const reg = readWorldRegistry();
  for (const w of reg.worlds) {
    if (w.id === reg.activeWorldId) continue;
    const before = readWorldShips(w.id);
    const after = before.filter((s) => String(s?.classId ?? s?.id ?? '') !== String(classId));
    if (after.length !== before.length) {
      writeWorldShips(w.id, after);
      w.updatedAt = new Date().toISOString();
    }
  }
  saveWorldRegistry(reg);
}

/** 读取实例列表；兼容旧格式（字符串 id） */
function readManifest() {
  try {
    const j = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
    const list = Array.isArray(j.ships) ? j.ships : [];
    const out = list.map((s) => (typeof s === 'string'
      ? { id: s, classId: s }
      : s)).filter((s) => s && SAFE_ID.test(String(s.id)) && SAFE_ID.test(String(s.classId ?? s.id)));
    // 巡检专用：拦截/漂移/停靠闪烁需要一艘在轨银河级作为移动目标（不写回 index.json）
    if ((FLICKERTEST || INTERCEPTTEST || NODRIFTTEST)
      && !out.some((s) => s.id === 'yamato')) {
      out.splice(Math.min(1, out.length), 0, {
        id: 'yamato', classId: 'galaxy', name: '银河级 · 大和号', shortName: '大和号',
        role: 'friendly', playable: true,
        orbit: { alt_m: 1200000, inc_deg: 28, node_deg: 20, phase: 0.6, aboveStart: false, lateral_m: 0 },
      });
    }
    // 巡检专用：临时放一艘飞艇停在银河级上（不写回 index.json）
    if (FLICKERTEST && fs.existsSync(path.join(SHIPS_DIR, 'danube', 'ship.json'))
      && !out.some((s) => s.id === 'flk-danube-p')) {
      out.push({
        id: 'flk-danube-p', classId: 'danube', name: '飞艇测试P', shortName: '飞艇P',
        role: 'friendly', playable: true, dockedTo: { targetId: 'enterprise-d', port: 1 },
      });
      out.push({
        id: 'flk-danube-y', classId: 'danube', name: '飞艇测试Y', shortName: '飞艇Y',
        role: 'friendly', playable: true, dockedTo: { targetId: 'yamato', port: 1 },
      });
    }
    // 巡检专用：存档里没有空间站时临时补一个 DS9（不写回 index.json）；已有空间站就用存档里的
    if (DOCKTEST) {
      const hasStation = out.some((s) => {
        try { return readClassRaw(String(s.classId ?? s.id)).kind === 'station'; } catch { return false; }
      });
      if (!hasStation && fs.existsSync(path.join(SHIPS_DIR, 'ds9', 'ship.json'))) {
        out.push({
          id: 'ds9', classId: 'ds9', name: '深空九号空间站 DS9', shortName: 'DS9',
          role: 'friendly', playable: true, kind: 'station',
          orbit: { alt_m: 400000, aboveStart: true, lateral_m: 3000 },
        });
        const od = out.find((s) => s.id === 'odyssey');
        if (od && !od.dockedTo) od.dockedTo = { targetId: 'ds9', port: 0 };
      }
    }
    return out;
  } catch {
    try {
      return fs.readdirSync(SHIPS_DIR, { withFileTypes: true })
        .filter((d) => d.isDirectory() && SAFE_ID.test(d.name))
        .map((d) => d.name)
        .filter((id) => fs.existsSync(path.join(SHIPS_DIR, id, 'ship.json')))
        .map((id) => ({ id, classId: id }));
    } catch { return []; }
  }
}

function writeManifest(instances, opts = {}) {
  const seen = new Set();
  const out = [];
  for (const s of instances) {
    const id = String(s?.id ?? '');
    if (!SAFE_ID.test(id) || seen.has(id)) continue;
    seen.add(id);
    const classId = String(s.classId ?? id);
    if (!SAFE_ID.test(classId)) continue;
    // 静态编辑（场景/飞船编辑器）会丢弃旧的运行态快照，避免过期位姿覆盖新部署
    const { _dup, runtime, ...rest } = s;
    const item = { ...rest, id, classId };
    if (opts.keepRuntime && runtime && typeof runtime === 'object') item.runtime = runtime;
    out.push(item);
  }
  const snap = opts.sceneSnapshot && typeof opts.sceneSnapshot === 'object' ? opts.sceneSnapshot : null;
  const doc = { schemaVersion: 1, ships: out };
  if (snap) doc.sceneSnapshot = snap;
  fs.writeFileSync(MANIFEST, JSON.stringify(doc, null, 2));
  // 同步写回当前世界：之后切换世界不会丢掉刚保存的场景
  try {
    writeWorldShips(readWorldRegistry().activeWorldId, out, snap);
  } catch (e) {
    console.warn('WORLD_SYNC_FAIL ' + (e?.message || e));
  }
}

function scanClassIds() {
  try {
    return fs.readdirSync(SHIPS_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory() && SAFE_ID.test(d.name))
      .map((d) => d.name)
      .filter((id) => fs.existsSync(path.join(SHIPS_DIR, id, 'ship.json')));
  } catch { return []; }
}

function readClassRaw(classId) {
  const file = path.join(SHIPS_DIR, String(classId), 'ship.json');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function listShips() {
  const cache = new Map();
  const out = [];
  const instances = readManifest();
  for (const inst of instances) {
    try {
      const classId = String(inst.classId ?? inst.id);
      if (!cache.has(classId)) cache.set(classId, readClassRaw(classId));
      out.push(mergeShipInstance(cache.get(classId), inst));
    } catch (e) {
      console.warn('SHIP_READ_FAIL ' + inst.id + ' :: ' + (e?.message || e));
    }
  }
  // 新建的类文件夹即使还没有实例，也自动识别为一艘可驾驶飞船
  const used = new Set(out.map((s) => s.classId));
  for (const classId of scanClassIds()) {
    if (used.has(classId)) continue;
    try {
      if (!cache.has(classId)) cache.set(classId, readClassRaw(classId));
      const cls = cache.get(classId);
      // 空间站只有显式写进 index.json（带轨道）才进游戏，避免编辑器里新建的站自动刷到轨道上
      if (String(cls.kind ?? 'ship') === 'station') continue;
      const def = mergeShipInstance(cls, {
        id: classId, classId, name: cls.name ?? classId,
        shortName: cls.shortName ?? cls.name ?? classId,
        role: cls.role ?? 'friendly', playable: cls.playable !== false,
      });
      // 只进开始界面的可驾驶列表，不自动刷进场景（场景只放 index.json 里显式配置的舰）
      def.sceneDefault = false;
      out.push(def);
    } catch (e) {
      console.warn('SHIP_CLASS_FAIL ' + classId + ' :: ' + (e?.message || e));
    }
  }
  return out;
}

function safeName(name, fallback) {
  const base = path.basename(String(name || '')).replace(/[^\w.\-]+/g, '_');
  return base || fallback;
}

// 附加模型落盘文件名：att_<序号>_<原文件名>；重名就追加 _2、_3…，不会覆盖类文件夹里已有文件
function uniqueAttachFileName(dir, index, baseName) {
  const safe = baseName || 'part.glb';
  const m = safe.match(/\.[^.]+$/);
  const ext = m ? m[0] : '.glb';
  const stem = m ? safe.slice(0, -ext.length) : safe;
  let name = `att_${index}_${stem}${ext}`;
  for (let n = 2; fs.existsSync(path.join(dir, name)); n++) name = `att_${index}_${stem}_${n}${ext}`;
  return name;
}

// 类文件夹只保留当前在用的模型：保存 ship.json 后，删掉文件夹里没被 ship.json 引用的旧模型文件
const CLASS_MODEL_FILE_RE = /\.(glb|gltf|fbx|obj|stl|bin|dae|3ds)$/i;
function pruneUnusedClassModels(dir, defJsonText) {
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!CLASS_MODEL_FILE_RE.test(name)) continue;
      const full = path.join(dir, name);
      try { if (!fs.statSync(full).isFile()) continue; } catch { continue; }
      if (!defJsonText.includes(name)) fs.rmSync(full, { force: true });
    }
  } catch { /* 清理失败不影响保存 */ }
}

// 星系注册表同步下发（preload 里 sendSync，渲染进程模块初始化时就要用）
ipcMain.on('galaxy:registry', (e) => {
  e.returnValue = GALAXY_REGISTRY;
});

ipcMain.handle('ships:list', () => {
  try { return { ok: true, ships: listShips(), dir: SHIPS_DIR }; }
  catch (e) { return { ok: false, error: String(e?.message || e) }; }
});

/** 编辑器读取：一个类文件夹的原始配置 + 该类的所有实例 */
ipcMain.handle('ships:read-class', (_e, classId) => {
  try {
    const raw = readClassRaw(String(classId));
    const instances = readManifest().filter((s) => String(s.classId ?? s.id) === String(classId));
    return { ok: true, classDef: raw, instances };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
});

ipcMain.handle('ships:list-classes', () => {
  try {
    const classes = scanClassIds().map((id) => {
      try {
        const raw = readClassRaw(id);
        return {
          classId: id,
          name: raw.name ?? id,
          class: raw.class ?? '',
          model: raw.model ?? '',
          kind: raw.kind === 'station' ? 'station' : 'ship',
        };
      } catch { return null; }
    }).filter(Boolean);
    return { ok: true, classes };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
});

/** 保存一个类文件夹（模型/标记点/默认武器配置） */
ipcMain.handle('ships:save-class', (_e, payload = {}) => {
  try {
    ensureShipsDir();
    const classId = String(payload.classId ?? payload.classDef?.classId ?? payload.classDef?.id ?? '');
    if (!SAFE_ID.test(classId)) throw new Error(L('飞船类 id 只能包含字母/数字/-/_，且不能以符号开头', 'Class id may only contain letters/digits/-/_ and cannot start with a symbol'));
    const dir = path.join(SHIPS_DIR, classId);
    fs.mkdirSync(dir, { recursive: true });

    let classDef = { ...(payload.classDef ?? {}), classId };
    // 编辑已有类时，保留原来的模型路径
    const existingFile = path.join(dir, 'ship.json');
    if (!payload.modelSourcePath && !classDef.model && fs.existsSync(existingFile)) {
      try { classDef.model = JSON.parse(fs.readFileSync(existingFile, 'utf8')).model; } catch { /* ignore */ }
    }

    if (payload.modelSourcePath && fs.existsSync(payload.modelSourcePath)) {
      const name = safeName(payload.modelSourcePath, 'model.glb');
      fs.copyFileSync(payload.modelSourcePath, path.join(dir, name));
      classDef.model = name;
    }
    // 其它格式（FBX/OBJ/STL）已在编辑器里转成 GLB 二进制
    if (!payload.modelSourcePath && payload.modelBinary) {
      const name = safeName(payload.modelName, 'model.glb');
      fs.writeFileSync(path.join(dir, name), Buffer.from(new Uint8Array(payload.modelBinary)));
      classDef.model = name;
    }
    if (!classDef.model) throw new Error(L('缺少模型文件', 'Missing model file'));

    const audioSources = payload.audioSources || {};
    if (Object.keys(audioSources).length) {
      fs.mkdirSync(path.join(dir, 'audio'), { recursive: true });
      classDef.audio = classDef.audio || {};
      for (const [key, src] of Object.entries(audioSources)) {
        if (!src || !fs.existsSync(src)) continue;
        const name = safeName(src, `${key}.mp3`);
        fs.copyFileSync(src, path.join(dir, 'audio', name));
        classDef.audio[key] = `audio/${name}`;
      }
    }

    // 舰桥内饰模型：与舰体模型一样复制进类文件夹，文件名记在 interior.model
    if (payload.interiorSourcePath && fs.existsSync(payload.interiorSourcePath)) {
      const name = safeName(payload.interiorSourcePath, 'interior.glb');
      fs.copyFileSync(payload.interiorSourcePath, path.join(dir, name));
      classDef.interior = { ...(classDef.interior ?? {}), model: name };
    }
    if (!payload.interiorSourcePath && payload.interiorBinary) {
      const name = safeName(payload.interiorName, 'interior.glb');
      fs.writeFileSync(path.join(dir, name), Buffer.from(new Uint8Array(payload.interiorBinary)));
      classDef.interior = { ...(classDef.interior ?? {}), model: name };
    }

    // 附加模型（机库等）：payload.attachments[i] 与 classDef.attachments[i] 一一对应，
    // 每项是 { sourcePath }（GLB 直接复制）或 { binary, fileName }（其它格式已转 GLB）；没有的项保持原文件名
    if (Array.isArray(classDef.attachments) && classDef.attachments.length) {
      const attPayload = Array.isArray(payload.attachments) ? payload.attachments : [];
      classDef.attachments = classDef.attachments.map((a) => ({ ...(a ?? {}) }));
      for (let i = 0; i < classDef.attachments.length; i++) {
        const src = attPayload[i];
        const a = classDef.attachments[i];
        if (!src) continue;
        if (src.sourcePath && fs.existsSync(src.sourcePath)) {
          const name = uniqueAttachFileName(dir, i, safeName(src.sourcePath, 'part.glb'));
          fs.copyFileSync(src.sourcePath, path.join(dir, name));
          a.model = name;
        } else if (src.binary) {
          const name = uniqueAttachFileName(dir, i, safeName(src.fileName, 'part.glb'));
          fs.writeFileSync(path.join(dir, name), Buffer.from(new Uint8Array(src.binary)));
          a.model = name;
        }
      }
    }

    const normalized = normalizeShipDef({ ...classDef, id: classId, classId });
    const defJson = JSON.stringify({ ...normalized, classId }, null, 2);
    fs.writeFileSync(existingFile, defJson);
    pruneUnusedClassModels(dir, defJson);
    return { ok: true, classDef: normalized, dir };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
});

/** 保存一艘同级舰实例（名字/阵营/轨道/单舰武器覆盖） */
ipcMain.handle('ships:save-instance', (_e, instance = {}) => {
  try {
    ensureShipsDir();
    const id = String(instance.id ?? '');
    const classId = String(instance.classId ?? '');
    if (!SAFE_ID.test(id)) throw new Error(L('舰名 id 只能包含字母/数字/-/_', 'Ship id may only contain letters/digits/-/_'));
    if (!SAFE_ID.test(classId)) throw new Error(L('非法 classId', 'Invalid classId'));
    const classDir = path.join(SHIPS_DIR, classId);
    if (!fs.existsSync(path.join(classDir, 'ship.json'))) throw new Error(L('飞船类不存在：', 'Ship class not found: ') + classId);
    const clean = { ...instance };
    // 单舰牵引循环音：选中文件复制到 ships/<classId>/audio/，在 overrides.audio.tractor 记录相对路径
    const instAudio = clean.instanceAudioSource;
    delete clean.instanceAudioSource;
    if (instAudio && typeof instAudio === 'object' && instAudio.tractor && fs.existsSync(instAudio.tractor)) {
      const rawName = safeName(instAudio.tractor, 'tractor.wav');
      const ext = path.extname(rawName) || '.wav';
      const fileName = `tractor-${id}${ext}`;
      fs.mkdirSync(path.join(classDir, 'audio'), { recursive: true });
      fs.copyFileSync(instAudio.tractor, path.join(classDir, 'audio', fileName));
      const ov = { ...(clean.overrides ?? {}) };
      ov.audio = { ...(ov.audio ?? {}), tractor: `audio/${fileName}` };
      clean.overrides = ov;
    }
    const list = readManifest();
    const i = list.findIndex((s) => s.id === id);
    if (i >= 0) {
      const merged = { ...list[i], ...clean };
      // 覆盖项合并：本次表单没写的旧覆盖（例如单舰牵引音效）继续保留
      const oldOv = list[i].overrides ?? {};
      const newOv = clean.overrides ?? {};
      const mergedOv = { ...oldOv, ...newOv };
      if (oldOv.audio || newOv.audio) mergedOv.audio = { ...(oldOv.audio ?? {}), ...(newOv.audio ?? {}) };
      if (oldOv.tractor || newOv.tractor) mergedOv.tractor = { ...(oldOv.tractor ?? {}), ...(newOv.tractor ?? {}) };
      if (Object.keys(mergedOv).length) merged.overrides = mergedOv;
      else delete merged.overrides;
      list[i] = merged;
    } else list.push(clean);
    writeManifest(list);
    return { ok: true, instance: list.find((s) => s.id === id) };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
});

ipcMain.handle('ships:delete-instance', (_e, id) => {
  try {
    if (!SAFE_ID.test(String(id))) throw new Error(L('非法 id', 'Invalid id'));
    writeManifest(readManifest().filter((s) => s.id !== String(id)));
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
});

/** 删除一艘飞船：只删这条记录；若是该类的最后一艘，整类文件夹一起删除 */
ipcMain.handle('ships:delete-ship', async (e, payload = {}) => {
  try {
    const id = String(payload.id ?? '');
    const classId = String(payload.classId ?? id);
    if (!SAFE_ID.test(id) || !SAFE_ID.test(classId)) throw new Error(L('非法飞船 id', 'Invalid ship id'));
    const list = readManifest();
    const inst = list.find((s) => s.id === id);
    const classDir = path.join(SHIPS_DIR, classId);
    // 飞船类在所有世界共用：只有所有世界都不再使用它时才删类文件夹
    const removable = fs.existsSync(classDir) && classUsageAllWorlds(classId) <= 1;
    const name = String(payload.name ?? inst?.name ?? id);
    const win = BrowserWindow.fromWebContents(e.sender);
    const r = await dialog.showMessageBox(win, {
      type: 'warning', buttons: [L('删除', 'Delete'), L('取消', 'Cancel')], defaultId: 1, cancelId: 1,
      message: L(`删除飞船 "${name}"？`, `Delete ship "${name}"?`),
      detail: removable
        ? L(
          `这是 ${classId} 类的最后一艘（所有世界都没有其它同级舰），ships/${classId}/ 整个文件夹（模型与贴图）也会删除，不可恢复。`,
          `This is the last ship of class ${classId} (no other ships of this class in any world). The whole ships/${classId}/ folder (models and textures) will be deleted as well, and cannot be recovered.`,
        )
        : L(
          '只删除当前世界里的这条记录；同类的其它舰船和模型保留（其它世界仍在使用的飞船类不会删除）。',
          'Only this record in the current world is removed; other ships and models of the same class are kept (a class still used by other worlds is never deleted).',
        ),
    });
    if (r.response !== 0) return { ok: false, canceled: true };
    if (inst) writeManifest(list.filter((s) => s.id !== id));
    if (removable) fs.rmSync(classDir, { recursive: true, force: true });
    return { ok: true, removedClass: removable };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});

ipcMain.handle('ships:delete-class', async (e, classId) => {
  try {
    if (!SAFE_ID.test(String(classId))) throw new Error(L('非法 classId', 'Invalid classId'));
    const win = BrowserWindow.fromWebContents(e.sender);
    const live0 = readJsonSafe(MANIFEST);
    const activeCount = (Array.isArray(live0?.ships) ? live0.ships : [])
      .filter((s) => String(s?.classId ?? s?.id ?? '') === String(classId)).length;
    const otherCount = Math.max(0, classUsageAllWorlds(classId) - activeCount);
    const r = await dialog.showMessageBox(win, {
      type: 'warning', buttons: [L('删除', 'Delete'), L('取消', 'Cancel')], defaultId: 1, cancelId: 1,
      message: L(`删除飞船类 "${classId}"？`, `Delete ship class "${classId}"?`),
      detail: L(
        `会删除 ships/${classId}/ 整个文件夹（模型与音效），并从所有世界中移除该类的部署记录，不可恢复。`,
        `The whole ships/${classId}/ folder (models and audio) will be deleted, and every deployment of this class will be removed from all worlds. This cannot be undone.`,
      )
        + (otherCount ? L(`\n注意：其它世界里还有 ${otherCount} 艘该型飞船。`, `\nNote: other worlds still contain ${otherCount} ship(s) of this class.`) : ''),
    });
    if (r.response !== 0) return { ok: false, canceled: true };
    fs.rmSync(path.join(SHIPS_DIR, String(classId)), { recursive: true, force: true });
    writeManifest(readManifest().filter((s) => String(s.classId ?? s.id) !== String(classId)));
    removeClassFromOtherWorlds(String(classId));
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});

ipcMain.handle('file:read', (_e, filePath) => {
  try {
    if (!filePath || !fs.existsSync(filePath)) throw new Error(L('文件不存在', 'File not found'));
    return { ok: true, data: fs.readFileSync(filePath) };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});

ipcMain.handle('dialog:pick-file', async (e, options = {}) => {
  try {
    const win = BrowserWindow.fromWebContents(e.sender);
    const filters = Array.isArray(options.filters) && options.filters.length
      ? options.filters
      : [{ name: L('所有文件', 'All Files'), extensions: ['*'] }];
    const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters });
    return { ok: true, path: r.canceled ? null : r.filePaths[0] };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});

// 一键导出日志：写到桌面（没有桌面则下载/主目录），并在访达/资源管理器里定位该文件
ipcMain.handle('log:export', async (_e, text = '') => {
  try {
    let dir = '';
    try { dir = app.getPath('desktop'); } catch {}
    if (!dir || !fs.existsSync(dir)) { try { dir = app.getPath('downloads'); } catch {} }
    if (!dir || !fs.existsSync(dir)) dir = app.getPath('home');
    const d = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    const name = `游戏日志_${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}_${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}.txt`;
    const file = path.join(dir, name);
    fs.writeFileSync(file, String(text ?? ''), 'utf8');
    try { shell.showItemInFolder(file); } catch {}
    return { ok: true, path: file };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});
// 导出当前开场帧为 PNG 到桌面（按 O 触发）
ipcMain.handle('frame:export', async (e, meta = {}) => {
  try {
    let dir = '';
    try { dir = app.getPath('desktop'); } catch {}
    if (!dir || !fs.existsSync(dir)) { try { dir = app.getPath('downloads'); } catch {} }
    if (!dir || !fs.existsSync(dir)) dir = app.getPath('home');
    const img = await e.sender.capturePage();
    const png = img.toPNG();
    const d = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}_${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}_${String(d.getMilliseconds()).padStart(3, '0')}`;
    const tt = Number(meta?.t);
    const tTag = Number.isFinite(tt) && tt >= 0 ? `_${tt.toFixed(3)}s` : '';
    const name = `Star Trek Deep Space 开场帧_${stamp}${tTag}.png`;
    const file = path.join(dir, name);
    fs.writeFileSync(file, png);
    return { ok: true, path: file, name };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});
ipcMain.handle('ships:open-folder', () => { ensureShipsDir(); shell.openPath(SHIPS_DIR); return { ok: true }; });
ipcMain.handle('ships:dir', () => ({ ok: true, dir: SHIPS_DIR }));

// 背景音乐：每次读取都重新扫描 music/，新放入的音频文件直接出现在列表里
ipcMain.handle('music:list', () => {
  try { return { ok: true, tracks: listMusicTracks(), dir: MUSIC_DIR }; }
  catch (e) { return { ok: false, error: String(e?.message || e), dir: MUSIC_DIR }; }
});
ipcMain.handle('music:open-folder', () => { ensureMusicDir(); shell.openPath(MUSIC_DIR); return { ok: true }; });
ipcMain.handle('music:dir', () => { ensureMusicDir(); return { ok: true, dir: MUSIC_DIR }; });

let editorWin = null;
async function createEditorWindow(classId = null) {
  // classId：从开始界面“编辑飞船”进入；否则默认“制作新飞船”
  const query = classId
    ? `?class=${encodeURIComponent(classId)}`
    : (EDITOR_TEST ? '' : '?new=1');
  const url = 'app://bundle/src/renderer/editor/index.html' + query;
  if (editorWin && !editorWin.isDestroyed()) {
    raiseWindow(editorWin);
    await editorWin.loadURL(url);
    return editorWin;
  }
  editorWin = new BrowserWindow({
    width: 1280, height: 820, backgroundColor: '#05070d',
    acceptFirstMouse: true,
    title: 'Ship Editor',
    webPreferences: {
      contextIsolation: true, nodeIntegration: false,
      preload: path.join(ROOT, 'src/main/preload.cjs'),
    },
  });
  editorWin.webContents.on('console-message', (_e, level, message) => {
    console.log(`[editor] ${message}`);
  });
  await editorWin.loadURL(url);
  editorWin.on('closed', () => { editorWin = null; });
  return editorWin;
}

ipcMain.handle('editor:open', async (_e, classId = null) => {
  await createEditorWindow(classId ? String(classId) : null);
  return { ok: true };
});

// ---------------- 场景编辑器（星系单位部署）
let sceneEditorWin = null;
async function createSceneEditorWindow() {
  const url = 'app://bundle/src/renderer/scene-editor/index.html';
  if (sceneEditorWin && !sceneEditorWin.isDestroyed()) {
    raiseWindow(sceneEditorWin);
    await sceneEditorWin.loadURL(url);
    return sceneEditorWin;
  }
  sceneEditorWin = new BrowserWindow({
    width: 1440, height: 900, backgroundColor: '#04070d',
    acceptFirstMouse: true,
    title: 'Scene Editor',
    webPreferences: {
      contextIsolation: true, nodeIntegration: false,
      preload: path.join(ROOT, 'src/main/preload.cjs'),
    },
  });
  sceneEditorWin.webContents.on('console-message', (_e, level, message) => {
    console.log(`[scene-editor] ${message}`);
  });
  await sceneEditorWin.loadURL(url);
  sceneEditorWin.on('closed', () => { sceneEditorWin = null; });
  return sceneEditorWin;
}

ipcMain.handle('scene:open-editor', async () => {
  await createSceneEditorWindow();
  return { ok: true };
});

/** 场景编辑器读取：已制作完成（含模型文件）的飞船类 + 当前 index.json 里的原始实例 */
ipcMain.handle('scene:load', () => {
  try {
    const classes = scanClassIds().map((id) => {
      try {
        const def = readClassRaw(id);
        if (!def.model || !fs.existsSync(path.join(SHIPS_DIR, id, String(def.model)))) return null;
        return { classId: id, def };
      } catch { return null; }
    }).filter(Boolean);
    return { ok: true, dir: SHIPS_DIR, world: activeWorldInfo(), classes, instances: readManifest() };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
});

/** 场景编辑器保存：整表写回 index.json（保留实例上的任意扩展字段） */
ipcMain.handle('scene:save', (_e, payload = {}) => {
  try {
    ensureShipsDir();
    // 编辑器打开后开始界面可能切换了世界：拒绝写入错误的世界，避免覆盖别的场景
    const active = activeWorldInfo();
    if (payload.worldId && String(payload.worldId) !== active.id) {
      return { ok: false, error: L(`当前世界已切换（现在是「${active.name}」），请点「重新载入」后再保存`, `The active world has changed (now "${active.name}"). Click "Reload" and save again.`) };
    }
    const list = Array.isArray(payload.instances) ? payload.instances : [];
    for (const s of list) {
      if (!SAFE_ID.test(String(s?.id ?? '')) || !SAFE_ID.test(String(s?.classId ?? s?.id ?? ''))) {
        throw new Error(L('非法飞船 id / classId', 'Invalid ship id / classId'));
      }
    }
    writeManifest(list);
    return { ok: true, count: list.length, dir: SHIPS_DIR, world: activeWorldInfo() };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
});

// ---------------- 世界（场景）管理
ipcMain.handle('worlds:list', () => {
  try {
    const reg = readWorldRegistry();
    const live = readJsonSafe(MANIFEST);
    const activeShips = Array.isArray(live?.ships) ? live.ships : [];
    return {
      ok: true,
      activeWorldId: reg.activeWorldId,
      dir: WORLDS_DIR,
      worlds: reg.worlds.map((w) => ({
        id: w.id,
        name: w.name,
        createdAt: w.createdAt ?? null,
        updatedAt: w.updatedAt ?? null,
        count: (w.id === reg.activeWorldId ? activeShips : readWorldShips(w.id)).length,
      })),
    };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
});

/** 新建世界：copyFrom 为空 = 从零创建；否则复制该世界的场景。创建后直接进入新世界 */
ipcMain.handle('worlds:create', (_e, payload = {}) => {
  try {
    const name = String(payload.name ?? '').trim().slice(0, 40);
    if (!name) throw new Error(L('请给新世界起个名字', 'Please give the new world a name'));
    const reg = readWorldRegistry();
    let n = reg.worlds.length + 1;
    while (reg.worlds.some((w) => w.id === `world-${n}`) || fs.existsSync(worldFile(`world-${n}`))) n++;
    const id = `world-${n}`;
    const copyFrom = String(payload.copyFrom ?? '');
    let ships = [];
    let snapshot = null;
    if (copyFrom) {
      if (!reg.worlds.some((w) => w.id === copyFrom)) throw new Error(L('要复制的世界不存在', 'The world to copy does not exist'));
      if (copyFrom === reg.activeWorldId) syncActiveWorldFile();
      ships = readWorldShips(copyFrom);
      snapshot = readWorldSnapshot(copyFrom);
    }
    syncActiveWorldFile();      // 先保住当前世界的场景，再切换
    writeWorldShips(id, ships, snapshot);
    const now = new Date().toISOString();
    reg.worlds.push({ id, name, createdAt: now, updatedAt: now });
    reg.activeWorldId = id;
    const doc = { schemaVersion: 1, ships };
    if (snapshot) doc.sceneSnapshot = snapshot;
    writeJson(MANIFEST, doc);
    saveWorldRegistry(reg);
    return { ok: true, world: { id, name, count: ships.length }, activeWorldId: id };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
});

/** 切换世界：当前场景先写回它自己的世界文件，再载入目标世界 */
ipcMain.handle('worlds:activate', (_e, id) => {
  try {
    const reg = readWorldRegistry();
    const w = reg.worlds.find((x) => x.id === String(id ?? ''));
    if (!w) throw new Error(L('世界不存在', 'World not found'));
    if (w.id !== reg.activeWorldId) activateWorld(w.id, reg);
    return { ok: true, activeWorldId: w.id, world: { id: w.id, name: w.name } };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
});

/** 当前世界的运行态快照元信息（开始界面切换世界后，游戏读取它恢复冻结开关） */
ipcMain.handle('worlds:snapshot', () => {
  try {
    return { ok: true, world: activeWorldInfo(), snapshot: readManifestSnapshot() };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
});

/** 游戏内保存场景：把当前所有飞船的运行态写进当前世界或另存为新世界（不写星球信息） */
ipcMain.handle('worlds:save-scene', (_e, payload = {}) => {
  try {
    const mode = payload.mode === 'new' ? 'new' : 'current';
    const entries = Array.isArray(payload.ships) ? payload.ships : [];
    if (!entries.length) throw new Error(L('场景里没有可保存的飞船', 'No ships to save'));
    const rawDoc = readJsonSafe(MANIFEST);
    const rawShips = Array.isArray(rawDoc?.ships) ? rawDoc.ships : [];
    const rawById = new Map();
    for (const s of rawShips) {
      if (typeof s === 'string') {
        if (SAFE_ID.test(s)) rawById.set(s, { id: s, classId: s });
      } else if (s && SAFE_ID.test(String(s.id ?? ''))) {
        rawById.set(String(s.id), s);
      }
    }
    const liveById = new Map();
    for (const e of entries) {
      const id = String(e?.id ?? '');
      if (!SAFE_ID.test(id) || liveById.has(id)) continue;
      liveById.set(id, e);
    }
    const out = [];
    const buildInstance = (id, entry) => {
      const classId = String(entry?.classId ?? entry?.instance?.classId ?? rawById.get(id)?.classId ?? id);
      if (!SAFE_ID.test(classId)) return null;
      const src = rawById.get(id) ?? (entry?.instance && typeof entry.instance === 'object' ? entry.instance : { id, classId });
      const { _dup, runtime, ...rest } = src;
      const item = { ...rest, id, classId };
      const rt = entry?.runtime;
      if (rt && typeof rt === 'object') {
        try { item.runtime = JSON.parse(JSON.stringify(rt)); } catch { throw new Error(L('运行态数据无法序列化', 'Runtime state is not serializable')); }
      }
      return item;
    };
    // 保留原世界里的单位顺序，只写出当前场景里仍存在的飞船
    for (const [id] of rawById) {
      if (!liveById.has(id)) continue;
      const item = buildInstance(id, liveById.get(id));
      if (item) out.push(item);
      liveById.delete(id);
    }
    for (const [id, entry] of liveById) {
      const item = buildInstance(id, entry);
      if (item) out.push(item);
    }
    if (!out.length) throw new Error(L('场景里没有可保存的飞船', 'No ships to save'));
    const snapshot = {
      version: 1,
      savedAt: new Date().toISOString(),
      playerId: String(payload.playerId ?? ''),
    };
    if (mode === 'current') {
      writeManifest(out, { keepRuntime: true, sceneSnapshot: snapshot });
      const reg = readWorldRegistry();
      const w = reg.worlds.find((x) => x.id === reg.activeWorldId);
      if (w) w.updatedAt = snapshot.savedAt;
      saveWorldRegistry(reg);
      const info = activeWorldInfo();
      console.log(`SCENE_SAVED current world=${info.id} ships=${out.length}`);
      return { ok: true, mode, world: { id: info.id, name: info.name, count: out.length }, snapshot };
    }
    const name = String(payload.name ?? '').trim().slice(0, 40);
    if (!name) throw new Error(L('请给新世界起个名字', 'Please give the new world a name'));
    const reg = readWorldRegistry();
    let n = reg.worlds.length + 1;
    while (reg.worlds.some((w) => w.id === `world-${n}`) || fs.existsSync(worldFile(`world-${n}`))) n++;
    const id = `world-${n}`;
    const now = snapshot.savedAt;
    writeWorldShips(id, out, snapshot);
    writeJson(MANIFEST, { schemaVersion: 1, ships: out, sceneSnapshot: snapshot });
    reg.worlds.push({ id, name, createdAt: now, updatedAt: now });
    reg.activeWorldId = id;
    saveWorldRegistry(reg);
    console.log(`SCENE_SAVED new world=${id} ships=${out.length}`);
    return { ok: true, mode, world: { id, name, count: out.length }, activeWorldId: id, snapshot };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
});

ipcMain.handle('worlds:rename', (_e, payload = {}) => {
  try {
    const id = String(payload.id ?? '');
    const name = String(payload.name ?? '').trim().slice(0, 40);
    if (!name) throw new Error(L('世界名称不能为空', 'World name cannot be empty'));
    const reg = readWorldRegistry();
    const w = reg.worlds.find((x) => x.id === id);
    if (!w) throw new Error(L('世界不存在', 'World not found'));
    w.name = name;
    w.updatedAt = new Date().toISOString();
    saveWorldRegistry(reg);
    return { ok: true, world: { id: w.id, name: w.name } };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
});

// ---------------- 战役（叠加在世界场景上的 JSON 模组）
// ships/campaigns/<任意名>.json：不替换世界，只在当前世界基础上追加舰船 / AI 行为 / 舰队 HUD 覆盖。
const CAMPAIGNS_DIR = path.join(SHIPS_DIR, 'campaigns');

function scanCampaigns() {
  const out = [];
  try {
    if (!fs.existsSync(CAMPAIGNS_DIR)) return out;
    for (const d of fs.readdirSync(CAMPAIGNS_DIR, { withFileTypes: true })) {
      if (!d.isFile() || !/\.json$/i.test(d.name)) continue;
      const j = readJsonSafe(path.join(CAMPAIGNS_DIR, d.name));
      if (!j || typeof j !== 'object') continue;
      const fileId = d.name.replace(/\.json$/i, '');
      const id = String(j.id ?? fileId);
      const ships = Array.isArray(j.ships) ? j.ships : [];
      // 统计已安装（ships/<classId>/ship.json 存在）与缺失的舰船数，菜单里如实显示
      let installed = 0;
      for (const sh of ships) {
        const cid = String(sh?.classId ?? sh?.id ?? '');
        if (cid && fs.existsSync(path.join(SHIPS_DIR, cid, 'ship.json'))) installed++;
      }
      out.push({
        id,
        file: d.name,
        name: String(j.name ?? id),
        description: String(j.description ?? ''),
        version: j.version ?? null,
        shipCount: ships.length,
        installedCount: installed,
        missingCount: Math.max(0, ships.length - installed),
        entry: j.entry && typeof j.entry === 'object' ? j.entry : null,
      });
    }
    out.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  } catch (e) {
    console.warn('CAMPAIGNS_SCAN_FAIL ' + (e?.message || e));
  }
  return out;
}

ipcMain.handle('campaigns:list', () => {
  try {
    return { ok: true, dir: CAMPAIGNS_DIR, campaigns: scanCampaigns() };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
});

ipcMain.handle('campaigns:read', (_e, id) => {
  try {
    const want = String(id ?? '');
    if (!want) return { ok: true, campaign: null };
    const meta = scanCampaigns().find((c) => c.id === want || c.file === want);
    if (!meta) throw new Error(L('战役不存在', 'Campaign not found'));
    const campaign = readJsonSafe(path.join(CAMPAIGNS_DIR, meta.file));
    if (!campaign || typeof campaign !== 'object') throw new Error(L('战役文件解析失败', 'Failed to parse campaign JSON'));
    return { ok: true, campaign: { ...campaign, id: meta.id }, file: meta.file };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
});

ipcMain.handle('window:close', (e) => {
  BrowserWindow.fromWebContents(e.sender)?.close();
  return { ok: true };
});

// 窗口全屏开关：游戏开场动画进入全屏播放、退出/结束时恢复窗口
ipcMain.handle('window:fullscreen', (e, on) => {
  const win = BrowserWindow.fromWebContents(e.sender);
  if (!win || win.isDestroyed()) return { ok: false, fullscreen: false };
  win.setFullScreen(!!on);
  return { ok: true, fullscreen: win.isFullScreen() };
});

// 把窗口拉到最前：恢复/显示 + 同应用内提到最上层（不主动"抢别的应用"的激活权，避免反被系统打回后面）
function raiseWindow(win) {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  win.moveTop();
  win.focus();
}

ipcMain.handle('window:focus', (e) => {
  const win = BrowserWindow.fromWebContents(e.sender);
  raiseWindow(win);
  return { ok: true };
});

function outDir() {
  const dir = path.join(ROOT, 'tests/output');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// 无窗离线渲染完整开场：逐帧 seek → 直接从渲染器抓帧（不走屏幕录制），输出 JPEG 序列给 ffmpeg 压制
async function renderIntro(win) {
  const outDir = process.env.EDF_INTRO_OUT || path.join(ROOT, 'tests/output/ds9_intro_frames');
  fs.mkdirSync(outDir, { recursive: true });
  const fps = Number(process.env.EDF_INTRO_FPS || 24);
  const [t0, t1] = (process.env.EDF_INTRO_RANGE || '0,114').split(',').map(Number);
  const exec = (js) => win.webContents.executeJavaScript(js).catch(() => null);
  for (let k = 0; k < 900; k++) {
    const ok = await exec(`!!(window.__cinematic && window.__cinematic._ready)`);
    if (ok) break;
    await sleep(200);
  }
  await exec(`window.__cinematic.paused = true`);
  await sleep(400);
  const n = Math.round((t1 - t0) * fps);
  for (let i = 0; i < n; i++) {
    const t = t0 + i / fps;
    await exec(`window.__cinematic.seek(${t}); window.__cinematic.paused = true;`);
    await exec(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    await sleep(8);
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(outDir, `f_${String(i).padStart(5, '0')}.jpg`), img.toJPEG(95));
    if (i % 120 === 0) console.log('INTRO_RENDER', i, '/', n, 't=' + t.toFixed(2));
  }
  console.log('INTRO_RENDER_DONE', n);
  app.exit(0);
}

async function captureAndExit(win, logs, metrics, name = 'smoke') {
  try {
    await sleep(8000);
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(outDir(), `${name}.png`), img.toPNG());
    fs.writeFileSync(path.join(outDir(), `${name}_log.txt`), logs.join('\n'));
    if (metrics) fs.writeFileSync(path.join(outDir(), `${name}.json`), metrics);
    console.log(`SMOKE_OK tests/output/${name}.png`);
  } catch (err) {
    console.error('SMOKE_CAPTURE_FAIL', err);
  }
  app.exit(0);
}

// 端到端自检：用真实键盘/鼠标事件驱动渲染进程，验证输入→飞行模型→HUD 链路
async function runSelfTest(win, logs) {
  const js = (code) => win.webContents.executeJavaScript(code);
  const state = () => js(`(() => {
    const f = window.__flight;
    const c = f.controller;
    const att = c.getAttitude(new (f.controller.forward.constructor)(...f.env.up));
    const D = 180 / Math.PI;
    return {
      level: c.level.label,
      speed: +c.speed.toFixed(3),
      rollDeg: +(c.roll * D).toFixed(3),
      pitchDeg: +att.pitch.toFixed(3),
      forward: [c.forward.x, c.forward.y, c.forward.z].map(v => +v.toFixed(6)),
      velocity: [c.velocity.x, c.velocity.y, c.velocity.z].map(v => +v.toFixed(6)),
      pos: f.env.p.map(v => +v.toFixed(3)),
      alt: +f.env.altitude.toFixed(2),
      mode: f.env.mode,
      rig: f.rig.state,
      throttleText: document.getElementById('hud-throttle').textContent,
    };
  })()`);
  const key = async (type, keyCode) => win.webContents.sendInputEvent({ type, keyCode });
  const tap = async (keyCode) => { await key('keyDown', keyCode); await sleep(60); await key('keyUp', keyCode); await sleep(140); };

  const report = { logs: [], steps: [] };
  try {
    await sleep(1200);
    // 1) O ×3 -> 3/4 档；等 10 s 验证锁存
    await tap('O'); await tap('O'); await tap('O');
    await sleep(600);
    const afterO = await state();
    report.steps.push({ step: 'O×3', level: afterO.level, speed: afterO.speed });
    await sleep(10000);
    const afterWait = await state();
    report.steps.push({ step: 'O×3 +10s', level: afterWait.level, speed: afterWait.speed, alt: afterWait.alt });

    // 2) W 按住 1 s -> 俯角约 60°（此时 roll=0，避免滚转削弱俯仰分量）
    const wBefore = await state();
    await key('keyDown', 'W');
    await sleep(1000);
    await key('keyUp', 'W');
    const wAfter = await state();
    await sleep(1000);
    const wHold = await state();
    report.steps.push({
      step: 'W 1s',
      pitchBefore: wBefore.pitchDeg, pitchMid: wAfter.pitchDeg, pitchHold: wHold.pitchDeg,
    });

    // 3) K 按住 1 s -> 水平偏航约 60°，roll 不变
    const kBefore = await state();
    await key('keyDown', 'K');
    await sleep(1000);
    await key('keyUp', 'K');
    const kAfter = await state();
    report.steps.push({
      step: 'K 1s',
      forwardBefore: kBefore.forward, forwardAfter: kAfter.forward,
      rollBefore: kBefore.rollDeg, rollAfter: kAfter.rollDeg,
    });

    // 4) A 按住 0.5 s -> roll ≈ 60°，forward 变化 < 1°
    const aBefore = await state();
    await key('keyDown', 'A');
    await sleep(500);
    await key('keyUp', 'A');
    const aAfter = await state();
    await sleep(1000);
    const aHold = await state();
    report.steps.push({
      step: 'A 0.5s',
      rollBefore: aBefore.rollDeg, rollMid: aAfter.rollDeg, rollHold: aHold.rollDeg,
      forwardBefore: aBefore.forward, forwardAfter: aAfter.forward,
    });
    const imgRoll = await win.webContents.capturePage();
    fs.writeFileSync(path.join(outDir(), 'e2e_roll.png'), imgRoll.toPNG());

    // 5) L 连按 4 次：3/4 → 1/2 → 1/4 → 0 → -1，速度方向与船头夹角 180°
    for (let i = 0; i < 4; i++) await tap('L');
    await sleep(400);
    const l1 = await js(`(() => {
      const c = window.__flight.controller;
      const D = 180 / Math.PI;
      const dot = c.velocity.x * c.forward.x + c.velocity.y * c.forward.y + c.velocity.z * c.forward.z;
      const ang = Math.acos(Math.max(-1, Math.min(1, dot / (c.velocity.length() * c.forward.length() || 1)))) * D;
      return { level: c.level.label, speed: +c.speed.toFixed(3), angleDeg: +ang.toFixed(3) };
    })()`);
    report.steps.push({ step: 'L×4 → -1', ...l1 });
    await sleep(600);
    const imgThrottle = await win.webContents.capturePage();
    fs.writeFileSync(path.join(outDir(), 'e2e_throttle.png'), imgThrottle.toPNG());

    // 6) 鼠标左键拖动 90° 环绕；再按 "/" 复位
    const camBefore = await state();
    const cx = 720, cy = 450;
    const dx = Math.round(90 / 0.35); // dragYawSensitivity_degPerPx = 0.35
    await win.webContents.sendInputEvent({ type: 'mouseDown', x: cx, y: cy, button: 'left', clickCount: 1 });
    for (let i = 1; i <= 10; i++) {
      await win.webContents.sendInputEvent({ type: 'mouseMove', x: cx + (dx * i) / 10, y: cy, button: 'left' });
      await sleep(20);
    }
    await win.webContents.sendInputEvent({ type: 'mouseUp', x: cx + dx, y: cy, button: 'left', clickCount: 1 });
    await sleep(400);
    const camDragged = await state();
    const imgDrag = await win.webContents.capturePage();
    fs.writeFileSync(path.join(outDir(), 'e2e_camera.png'), imgDrag.toPNG());
    await tap('/');
    await sleep(200);
    const camReset = await state();
    report.steps.push({
      step: 'camera drag 90° + / reset',
      rigBefore: camBefore.rig, rigDragged: camDragged.rig, rigReset: camReset.rig,
      forwardUnchanged: camBefore.forward, forwardAfterDrag: camDragged.forward,
    });
    const img2 = await win.webContents.capturePage();
    fs.writeFileSync(path.join(outDir(), 'e2e_camera_reset.png'), img2.toPNG());

    fs.writeFileSync(path.join(outDir(), 'e2e_report.json'), JSON.stringify(report, null, 2));
    fs.writeFileSync(path.join(outDir(), 'e2e_log.txt'), logs.join('\n'));
    console.log('SELFTEST_OK ' + JSON.stringify(report.steps));
  } catch (err) {
    console.error('SELFTEST_FAIL', err?.stack || err);
  }
  app.exit(0);
}

// 视觉巡检：在不同高度/视角截图，定位地形黑洞与贴图问题
async function runShots(win) {
  const js = (code) => win.webContents.executeJavaScript(code);
  const shot = async (name) => {
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(outDir(), `${name}.png`), img.toPNG());
    console.log('SHOT ' + name);
  };
  const setAlt = (alt_m) => js(`(() => {
    const f = window.__flight;
    const V = f.controller.forward.constructor;
    const b = f.env.nearestBody().body;      // 当前星球（地球或月球）
    const up = f.env.up;
    const r0 = b.R + ${alt_m};
    f.env.p = [b.center[0] + up[0] * r0, b.center[1] + up[1] * r0, b.center[2] + up[2] * r0];
    f.env.v = [0, 0, 0];
    f.controller.setThrottleLevel(2);
    // 姿态复位为水平（否则上一次巡检的抬头姿态会带到后续截图）
    const fw = [f.controller.forward.x, f.controller.forward.y, f.controller.forward.z];
    const d = fw[0] * up[0] + fw[1] * up[1] + fw[2] * up[2];
    let h = [fw[0] - d * up[0], fw[1] - d * up[1], fw[2] - d * up[2]];
    const hl = Math.hypot(h[0], h[1], h[2]) || 1;
    h = [h[0] / hl, h[1] / hl, h[2] / hl];
    f.controller.setAttitude(new V(...h), new V(...up), 0);
    f.rig.reset();
    return f.env.altitude;
  })()`);
  try {
    await sleep(9000);
    await shot('probe_ground');
    // 低空抬头：相机在船后下方，容易被地形遮挡/钻入地下（历史黑圆高发场景）
    await js(`(() => {
      const f = window.__flight;
      const V = f.controller.forward.constructor;
      for (let i = 0; i < 60; i++) f.controller.update(1 / 60, { pitchDir: -1, upRef: new V(...f.env.up), integrate: false });
      f.rig.zoom(4000);
      for (let i = 0; i < 25; i++) f.rig.zoom(240);
    })()`);
    await sleep(3000); await shot('probe_low_pitchup_camfar');
    await js(`(() => { window.__flight.rig.reset(); })()`);
    await setAlt(2000); await sleep(6000); await shot('probe_2km');
    await setAlt(20000); await sleep(6000); await shot('probe_20km');
    await setAlt(120000); await sleep(6000); await shot('probe_120km');
    await setAlt(149000); await sleep(5000); await shot('probe_149km');
    await setAlt(151000); await sleep(5000); await shot('probe_151km');
    // 相机环绕 120°，检查是否有黑色圆环/缺口
    await js(`window.__flight.rig.drag(120 / 0.35, 0)`);
    await sleep(2500); await shot('probe_120km_orbit');
    // 超远缩放（2000 万米）：星球必须仍然被渲染出来（可以降 LOD，不能消失/中间空洞）
    await js(`(() => {
      const f = window.__flight;
      const b = f.env.nearestBody().body;
      const up = f.env.up;
      const r0 = b.R + 800;
      f.env.p = [b.center[0] + up[0] * r0, b.center[1] + up[1] * r0, b.center[2] + up[2] * r0];
      f.env.v = [0, 0, 0];
      f.rig.reset();
      f.rig.distance = 2.0e7;
    })()`);
    await sleep(7000); await shot('probe_farzoom');
  } catch (err) {
    console.error('SHOTS_FAIL', err?.stack || err);
  }
  app.exit(0);
}

// 曲速表现巡检：自动进入/退出曲速，在关键时间点截图
/** 巡检：从四个方向看星球正面（用于核对贴图经纬度/大陆位置是否镜像） */
async function runPlanetView(win) {
  const js = (code) => win.webContents.executeJavaScript(code);
  const shot = async (name) => {
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(outDir(), `${name}.png`), img.toPNG());
    console.log('SHOT ' + name);
  };
  const face = (d) => js(`(() => {
    const f = window.__flight; const V = f.controller.forward.constructor;
    const b = f.env.nearestBody().body;
    const d = [${d}];
    const len = Math.hypot(d[0], d[1], d[2]) || 1;
    const u = [d[0] / len, d[1] / len, d[2] / len];
    const h = b.R * 2.6;
    f.env.p = [b.center[0] + u[0] * h, b.center[1] + u[1] * h, b.center[2] + u[2] * h];
    f.env.v = [0, 0, 0];
    f.controller.setThrottleLevel(2);
    // 船头指向星球中心；up 取世界 +Y，并正交化（避免与 forward 平行时基向量退化）
    const fwd = [-u[0], -u[1], -u[2]];
    let upR = Math.abs(fwd[1]) > 0.95 ? [1, 0, 0] : [0, 1, 0];
    const proj = fwd[0] * upR[0] + fwd[1] * upR[1] + fwd[2] * upR[2];
    upR = [upR[0] - proj * fwd[0], upR[1] - proj * fwd[1], upR[2] - proj * fwd[2]];
    const ul = Math.hypot(upR[0], upR[1], upR[2]) || 1;
    upR = [upR[0] / ul, upR[1] / ul, upR[2] / ul];
    f.controller.setAttitude(new V(...fwd), new V(...upR), 0);
    f.rig.reset();
    f.rig.distance = 5000;
  })()`);
  await sleep(9000);
  await face([1, 0, 0]); await sleep(5000); await shot('view_plusX');
  await face([0, 0, 1]); await sleep(5000); await shot('view_plusZ');
  await face([-1, 0, 0]); await sleep(5000); await shot('view_minusX');
  await face([0, 0, -1]); await sleep(5000); await shot('view_minusZ');
  await face([0, 1, 0]); await sleep(5000); await shot('view_northPole');
  app.exit(0);
}

async function runWarpDemo(win) {
  const js = (code) => win.webContents.executeJavaScript(code);
  const shot = async (name) => {
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(outDir(), `${name}.png`), img.toPNG());
    console.log('SHOT ' + name + ' ' + JSON.stringify(await js('window.__warpState && window.__warpState()')));
  };
  try {
    await sleep(2500);
    // 先抬到 2 km 再曲速，避免贴地时一步撞到前方地形直接退出
    await js(`(() => {
      const f = window.__flight;
      const b = f.env.nearestBody().body;
      const up = f.env.up;
      const r0 = b.R + 15000;
      f.env.p = [b.center[0] + up[0] * r0, b.center[1] + up[1] * r0, b.center[2] + up[2] * r0];
      f.env.v = [0, 0, 0];
      f.controller.setThrottleLevel(2);
    })()`);
    await sleep(400);
    await js('window.__warpToggle()');
    // 曲速灯巡检：采样两个引擎点的渐亮曲线，并在峰值截一张（白光球应贴在引擎位置）
    const lightProbe = js(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const wf = window.__flight.combat.warpFlash;
      const out = [];
      for (let i = 0; i < 42; i++) {
        await sleep(50);
        const it = wf.items[0];
        out.push({
          t: +((i + 1) * 0.05).toFixed(2),
          op: it ? +it.core.material.opacity.toFixed(3) : null,
          s: it ? +it.core.scale.x.toFixed(1) : null,
          p: it ? it.core.position.toArray().map((v) => +v.toFixed(1)) : null,
          vis: wf.visible,
          z: window.__warpState().scaleZ,   // 1 = 船体未拉伸
        });
      }
      return out;
    })()`);
    await sleep(280);   // 闪光峰值（0.2–0.32 s）附近，此时船体还没拉伸
    await shot('warp_nacelle_peak');
    console.log('WARPLIGHT ' + JSON.stringify(await lightProbe));
    // 只为截图放慢拉伸（真实 2 s 节奏由 charge 0.35 + stretch 1.2 + launch 0.45 保证）
    await js('window.__warpFx.cfg.stretch_s = 6');
    await sleep(2200); await shot('warp_stretch');
    console.log('STRETCH_STATE ' + JSON.stringify(await js('window.__warpState()')));
    await js('window.__warpFx.cfg.stretch_s = 0.05');
    await sleep(800); await shot('warp_launch_catchup');
    await sleep(1300); await shot('warp_flyaway');
    // 轮询到"飞走"那一帧（进入 cruising）立刻截图，抓远处十字星芒
    for (let i = 0; i < 120; i++) {
      const st = await js('window.__warpState()');
      if (st.state === 'cruising') break;
      await sleep(40);
    }
    await shot('warp_fly');                               // 飞走：远处十字星芒
    await sleep(500); await shot('warp_cruise');          // 进入曲速：拉丝 + 镜头已跟上
    await js('window.__flight.rig.distance = 220');
    await sleep(500); await shot('warp_zoom_in');          // 拉近：体积应自适应
    await js('window.__flight.rig.distance = 5000');
    await sleep(500); await shot('warp_zoom_out');         // 拉远：体积应自适应
    await js('window.__flight.rig.distance = 800');
    await sleep(200);
    await js('window.__warpToggle()');
    const streakProbe = `(() => {
      const fx = window.__warpFx;
      let mn = 1e9, mx = -1e9;
      for (const m of fx.streaks) { if (m.scale.z < mn) mn = m.scale.z; if (m.scale.z > mx) mx = m.scale.z; }
      return { st: fx.state, dropT: +(fx.dropT || 0).toFixed(2), op: +fx.streakMat.opacity.toFixed(3),
               mn: +mn.toFixed(1), mx: +mx.toFixed(1), burst: !!fx.burstGroup.visible };
    })()`;
    for (const [ms, name] of [[150, 'warp_exit_a'], [350, 'warp_exit_b'], [400, 'warp_exit_c'],
      [400, 'warp_exit_d'], [1700, 'warp_exit_e'], [1700, 'warp_exit_f'],
      [1700, 'warp_exit_g'], [600, 'warp_exit_h']]) {
      await sleep(ms);
      await shot(name);
      console.log('STREAK ' + name + ' ' + JSON.stringify(await js(streakProbe)));
    }
  } catch (err) {
    console.error('WARPDEMO_FAIL', err?.stack || err);
  }
  app.exit(0);
}

// 太阳系巡检：传送到火星/土星/木星附近截图，检查行星贴图、土星环与日照
async function runSolarShots(win) {
  const js = (code) => win.webContents.executeJavaScript(code);
  const shot = async (name) => {
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(outDir(), `${name}.png`), img.toPNG());
    console.log('SHOT ' + name);
  };
  const gotoBody = (key, distMul, elev, azX = 0.78, azZ = 0.62) => js(`(() => {
    const f = window.__flight;
    const V = f.controller.forward.constructor;
    const info = window.__solarInfo('${key}');
    const R = info.R;
    const d = R * ${distMul};
    const h = Math.hypot(${azX}, ${azZ}) || 1;
    const p = [
      info.pos[0] + d * ${azX} / h,
      info.pos[1] + d * ${elev},
      info.pos[2] + d * ${azZ} / h,
    ];
    f.env.p = p;
    f.env.v = [0, 0, 0];
    f.env.setWarp(false);
    const dir = new V(info.pos[0] - p[0], info.pos[1] - p[1], info.pos[2] - p[2]).normalize();
    const up = new V(p[0] - info.pos[0], p[1] - info.pos[1], p[2] - info.pos[2]).normalize();
    f.controller.setAttitude(dir, up, 0);
    f.rig.reset();
    return { name: info.name, d };
  })()`);
  try {
    await sleep(3500);
    // 地面朝太阳方向：验证太阳本体/光晕与地平线遮挡
    await js(`(() => {
      const f = window.__flight;
      const V = f.controller.forward.constructor;
      const info = window.__solarInfo('sun');
      const p = f.env.p;
      const dir = new V(info.pos[0] - p[0], info.pos[1] - p[1], info.pos[2] - p[2]).normalize();
      const up = new V(...f.env.up);
      f.controller.setAttitude(dir, up, 0);
      f.rig.reset();
    })()`);
    await sleep(1200); await shot('solar_sun_earth');
    console.log('GOTO mars ' + JSON.stringify(await gotoBody('mars', 3.2, 0.25)));
    await sleep(4200); await shot('solar_mars');
    // 火星近地：检查全球贴图 + 4K 细节/法线在地表是否可见
    await js(`(() => {
      const f = window.__flight;
      const V = f.controller.forward.constructor;
      const info = window.__solarInfo('mars');
      f.env.p = [info.pos[0], info.pos[1] + info.R + 2500, info.pos[2]];
      f.env.v = [0, 0, 0];
      f.env.setWarp(false);
      f.controller.setAttitude(new V(1, 0, 0), new V(0, 1, 0), 0);
      f.rig.reset();
    })()`);
    await sleep(8000); await shot('solar_mars_low');
    console.log('GOTO saturn ' + JSON.stringify(await gotoBody('saturn', 4.8, 0.35)));
    await sleep(4200); await shot('solar_saturn');
    // 侧视：相机几乎落在土星赤道面内，检查星环与星球的前后遮挡
    console.log('GOTO saturn_edge ' + JSON.stringify(await gotoBody('saturn', 4.8, 0.01, 0.0, 1.0)));
    await sleep(2500); await shot('solar_saturn_edge');
    console.log('GOTO jupiter ' + JSON.stringify(await gotoBody('jupiter', 3.6, 0.2)));
    await sleep(4200); await shot('solar_jupiter');
    // 诊断：挂起该行星的精细地形，只留 SolarView 球体，判断黑点来自哪一层
    await js(`(() => { window.__planetSystems && window.__planetSystems.get('jupiter').suspend(); })()`);
    await sleep(800); await shot('solar_jupiter_sphere');
    // 星图 + 搜索
    await js(`document.getElementById('starmap-btn').click()`);
    await sleep(400);
    await js(`(() => {
      const i = document.getElementById('starmap-search');
      i.value = '土星';
      i.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await sleep(400); await shot('solar_starmap_search');
  } catch (err) {
    console.error('SOLARSHOTS_FAIL', err?.stack || err);
  }
  app.exit(0);
}

// 高速低空巡航压力测试：检查 LOD 流式缺口/蓝圆圈
async function runFly(win) {
  const js = (code) => win.webContents.executeJavaScript(code);
  const shot = async (name) => {
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(outDir(), `${name}.png`), img.toPNG());
    console.log('SHOT ' + name);
  };
  try {
    await sleep(9000);
    await js(`(() => {
      const f = window.__flight;
      const V = f.controller.forward.constructor;
      const up = f.env.up;
      f.env.p = [up[0] * (6371000 + 5000), up[1] * (6371000 + 5000), up[2] * (6371000 + 5000)];
      f.env.v = [0, 0, 0];
      const fw = [f.controller.forward.x, f.controller.forward.y, f.controller.forward.z];
      const d = fw[0] * up[0] + fw[1] * up[1] + fw[2] * up[2];
      let h = [fw[0] - d * up[0], fw[1] - d * up[1], fw[2] - d * up[2]];
      const hl = Math.hypot(h[0], h[1], h[2]) || 1;
      h = [h[0] / hl, h[1] / hl, h[2] / hl];
      f.controller.setAttitude(new V(...h), new V(...up), 0);
      f.controller.setThrottleLevel(3);
      f.rig.reset();
    })()`);
    for (let i = 0; i < 6; i++) {
      await sleep(3500);
      await shot('fly_' + i);
    }
  } catch (err) {
    console.error('FLY_FAIL', err?.stack || err);
  }
  app.exit(0);
}

// 武器巡检：把玩家送到 AI 舰附近，锁定后逐帧记录相位环汇聚 / 光束 / 鱼雷
async function runCombatTest(win, logs) {
  const js = (code) => win.webContents.executeJavaScript(code);
  const shot = async (name) => {
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(outDir(), `${name}.png`), img.toPNG());
    console.log('SHOT ' + name);
  };
  const state = () => js(`(() => {
    const c = window.__combat;
    const b = c.beam;
    const r3 = (v) => v.toArray().map((x) => +x.toFixed(1));
    return {
      phase: c.phase, lock: c.lock?.name ?? null, loaded: c.torp.loaded,
      reserve: c.torp.reserve, beamDur: +c.beamDuration.toFixed(3),
      ringRadii: c.ringRadii.map((x) => +x.toFixed(2)), halfSpread: +c.halfSpread.toFixed(4),
      fireAngle: +c.fireAngle.toFixed(4),
      ballsVisible: c.balls.visible,
      balls: c.balls.visible ? [r3(c.balls.a.position), r3(c.balls.b.position)] : null,
      beam: {
        visible: b.visible, active: +b.active.toFixed(3),
        from: b.from ? r3(b.from) : null, to: b.to ? r3(b.to) : null,
        inFx: b.parent === c.fx.scene,
      },
      fxActive: window.__fxLayer ? window.__fxLayer.hasActiveContent() : null,
    };
  })()`);
  const wrapPi = (a) => {
    const two = Math.PI * 2;
    let x = (a + Math.PI) % two;
    if (x < 0) x += two;
    return x - Math.PI;
  };
  try {
    await sleep(1500);
    const info = await js(`(() => {
      const f = window.__flight;
      const V = f.controller.forward.constructor;
      const s = f.aiShips[0];
      // 冻结目标轨道，便于稳定观察光束（真实游戏里目标会移动）
      s.phase = s.phase + s.omega * f.env.time;
      s.omega = 0;
      const p = [s.pos[0], s.pos[1], s.pos[2] + 15000];
      f.env.p = p;
      f.env.v = [0, 0, 0];
      f.env.setWarp(false);
      const dir = new V(s.pos[0] - p[0], s.pos[1] - p[1], s.pos[2] - p[2]).normalize();
      f.controller.setAttitude(dir, new V(...f.env.up), 0);
      f.combat.lock = s;
      // 几何巡检把瞄准转速拉到无穷大，避免光束转向滞后影响逐帧断言
      f.combat.def.phaser.aimSlewDeg_s = 1e9;
      // 从斜上方看环面，便于看清两颗球沿环滑动
      f.rig.reset();
      f.rig.yaw = 0.55;
      f.rig.pitch = 0.62;
      f.rig.distance = 1150;
      return { target: s.name, dist: 15000 };
    })()`);
    console.log('COMBAT_SETUP ' + JSON.stringify(info));
    const hull = await js(`(() => {
      const s = window.__combat.hullSurface;
      if (!s) return null;
      let covered = 0, topMin = Infinity, topMax = -Infinity, lowMin = Infinity, lowMax = -Infinity;
      for (let i = 0; i < s.has.length; i++) {
        if (!s.has[i]) continue;
        covered++;
        topMin = Math.min(topMin, s.top[i]); topMax = Math.max(topMax, s.top[i]);
        lowMin = Math.min(lowMin, s.bottom[i]); lowMax = Math.max(lowMax, s.bottom[i]);
      }
      return { cells: s.has.length, covered, nx: s.nx, nz: s.nz,
        top: [+topMin.toFixed(1), +topMax.toFixed(1)],
        bottom: [+lowMin.toFixed(1), +lowMax.toFixed(1)] };
    })()`);
    console.log('HULL_SURFACE ' + JSON.stringify(hull));
    await sleep(600);

    // ---- 逐帧探针：记录两颗球在环本地坐标里的角度/半径/离面量，以及光束根部角度 ----
    await js(`(() => {
      const c = window.__combat;
      const probe = (window.__probe = []);
      const tick = () => {
        const inv = c.ring.matrixWorld.clone().invert();
        const invShip = c.shipRoot.matrixWorld.clone().invert();
        const a = c.balls.a.position.clone().applyMatrix4(inv);
        const b = c.balls.b.position.clone().applyMatrix4(inv);
        const rootS = c.beam.from.clone().applyMatrix4(invShip);
        const target = c.lock ? c.lock.group.position : null;
        probe.push({
          phase: c.phase, t: +c.phaseT.toFixed(4),
          balls: c.balls.visible,
          angA: Math.atan2(a.y, a.x), angB: Math.atan2(b.y, b.x),
          radA: Math.hypot(a.x, a.y), radB: Math.hypot(b.x, b.y),
          zA: a.z, zB: b.z,
          side: c.chargeSide,
          theta: c._targetAngle(),
          rootLocal: [rootS.x, rootS.y, rootS.z],
          toErr: target ? +c.beam.to.distanceTo(target).toFixed(4) : null,
          aimErr: target
            ? +c.beam.to.clone().sub(c.beam.from).normalize()
              .angleTo(target.clone().sub(c.beam.from).normalize()).toFixed(6)
            : null,
          beam: c.beam.visible, active: +c.beam.active.toFixed(3),
        });
        if (probe.length < 4000) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    })()`);

    // ---- 第一次开火：真实 1 秒汇聚，逐帧核对几何 ----
    await js('window.__combat.firePhaser()');
    await sleep(700);
    const chargeFx = await js('({ fxActive: window.__fxLayer.hasActiveContent(), balls: window.__combat.balls.visible, phase: window.__combat.phase })');
    console.log('PHASER_FX ' + JSON.stringify(chargeFx));
    await shot('combat_charge_first');
    await sleep(1000);
    await shot('combat_beam_first');
    await sleep(4200);
    const probe = await js('window.__probe');
    // 探针在环本地坐标里看角度/平面半径；高度方向由舰体表面高度场给出，不再是平面
    const c = await js('({ half: window.__combat.halfSpread, dur: window.__combat.chargeDuration, side: window.__combat.activeSide })');
    const charge = probe.filter((f) => f.phase === 'charging');
    const firstFire = probe.findIndex((f) => f.phase === 'firing');
    let maxLin = 0, maxSym = 0, maxRad = 0, sideErr = 0;
    for (const f of charge) {
      const p = Math.min(1, f.t / c.dur);
      const dA = Math.abs(wrapPi(f.angA - f.theta));
      const dB = Math.abs(wrapPi(f.angB - f.theta));
      maxLin = Math.max(maxLin, Math.abs(dA - c.half * (1 - p)), Math.abs(dB - c.half * (1 - p)));
      maxSym = Math.max(maxSym, Math.abs(dA - dB));
      maxRad = Math.max(maxRad, Math.abs(f.radA - 1), Math.abs(f.radB - 1));
      if (f.side !== c.side) sideErr += 1;
    }
    const before = probe[firstFire - 1];
    const at = probe[firstFire];
    const beamFrames = probe.filter((f) => f.phase === 'firing' && f.active > 0);
    // 单轮射击内：发射点在舰体参考系里固定；方向每帧重新指向目标
    let maxRootMove = 0, maxAim = 0;
    const root0 = beamFrames[0]?.rootLocal;
    for (const f of beamFrames) {
      if (root0) {
        maxRootMove = Math.max(maxRootMove, Math.hypot(
          f.rootLocal[0] - root0[0], f.rootLocal[1] - root0[1], f.rootLocal[2] - root0[2],
        ));
      }
      if (f.aimErr !== null) maxAim = Math.max(maxAim, f.aimErr);
    }
    console.log('PHASER_REPORT ' + JSON.stringify({
      chargeFrames: charge.length,
      lastChargeT: charge.length ? charge[charge.length - 1].t : null,
      side: c.side,
      sideErr,
      maxLinearErr: +maxLin.toExponential(2),
      maxSymmetryErr: +maxSym.toExponential(2),
      maxRadiusErr: +maxRad.toExponential(2),
      lastChargeBalls: before ? [before.balls, +Math.abs(wrapPi(before.angA - before.theta)).toFixed(4)] : null,
      fireFrame: at ? { balls: at.balls, beam: at.beam, active: at.active } : null,
      beamFrames: beamFrames.length,
      maxRootMove: +maxRootMove.toExponential(2),
      maxAimErr: +maxAim.toExponential(2),
    }));

    // ---- 第二次开火：把汇聚拉长到 6 秒，只为截图看两颗球沿环滑动 ----
    await js('window.__probe.length = 0; window.__combat.chargeDuration = 6; window.__combat.firePhaser()');
    await sleep(600);
    await shot('combat_charge_0');
    await sleep(1400);
    await shot('combat_charge_1');
    await sleep(2000);
    await shot('combat_charge_2');
    await sleep(1800);
    await shot('combat_charge_3');
    console.log('COMBAT_STATE ' + JSON.stringify(await state()));
    await sleep(1000);
    await shot('combat_beam');
    console.log('COMBAT_STATE ' + JSON.stringify(await state()));
    // 偏航 30°：发射点在舰体参考系里应保持不动，光束方向重新指向目标
    await js(`(() => {
      const f = window.__flight;
      const V = f.controller.forward.constructor;
      const s = f.aiShips[0];
      const cur = new V(s.pos[0] - f.env.p[0], s.pos[1] - f.env.p[1], s.pos[2] - f.env.p[2]);
      const up = new V(...f.env.up);
      const right = new V().crossVectors(cur, up).normalize();
      f.controller.setAttitude(cur.clone().addScaledVector(right, cur.length() * 0.58).normalize(), up, 0);
      window.__probe.length = 0;
    })()`);
    await sleep(400);
    await shot('combat_beam_slide');
    const slide = await js(`(() => {
      const f = window.__probe.filter((x) => x.phase === 'firing' && x.active > 0);
      const r0 = f[0]?.rootLocal;
      let rootMove = 0, aim = 0, toErr = 0;
      for (const x of f) {
        if (r0) rootMove = Math.max(rootMove, Math.hypot(
          x.rootLocal[0] - r0[0], x.rootLocal[1] - r0[1], x.rootLocal[2] - r0[2]));
        if (x.aimErr !== null) aim = Math.max(aim, x.aimErr);
        if (x.toErr !== null) toErr = Math.max(toErr, x.toErr);
      }
      return {
        frames: f.length,
        rootFixed: rootMove < 1e-6,
        maxAimErr: +aim.toExponential(2),
        maxToErr: +toErr.toFixed(3),
      };
    })()`);
    console.log('BEAM_ROOT_SLIDE ' + JSON.stringify(slide));
    await js('window.__combat.chargeDuration = 1');
    await sleep(4500);
    await shot('combat_cooldown');

    // ---- 鱼雷：贴近目标，便于看清弹体与命中 ----
    await js(`(() => {
      const f = window.__flight;
      const V = f.controller.forward.constructor;
      const s = f.aiShips[0];
      const p = [s.pos[0], s.pos[1], s.pos[2] + 1600];
      f.env.p = p;
      f.env.v = [0, 0, 0];
      const dir = new V(s.pos[0] - p[0], s.pos[1] - p[1], s.pos[2] - p[2]).normalize();
      f.controller.setAttitude(dir, new V(...f.env.up), 0);
      f.rig.reset();
      f.rig.yaw = 0.45;
      f.rig.pitch = 0.25;
      f.rig.distance = 620;
    })()`);
    await sleep(700);
    await js('window.__combat.onTorpedoDown(); setTimeout(() => window.__combat.onTorpedoUp(), 160)');
    await sleep(120);
    await shot('combat_torpedo_0');
    await sleep(250);
    await shot('combat_torpedo_1');
    await sleep(420);
    await shot('combat_torpedo_hit');
    console.log('COMBAT_STATE ' + JSON.stringify(await state()));

    // ---- 脉冲炮：N 一轮点射（成对平行、提前量、能量、冷却） ----
    const pulseFire = await js(`(() => {
      const c = window.__combat;
      c.pulseState = 'idle';
      c.pulseCd = 0;
      c.pulseEnergy = c.def.pulse.energyMax;
      const ok = c.firePulse();
      return { ok, bolts: c.pulseBolts.flying.length };
    })()`);
    await sleep(140);
    const pulseEarly = await js('window.__combat.pulseBolts.flying.length');
    await shot('combat_pulse_launch');
    await sleep(900);
    await shot('combat_pulse');
    const pulseMid = await js(`(() => {
      const c = window.__combat;
      return { state: c.pulseState, energy: +c.pulseEnergy.toFixed(1), cd: +c.pulseCd.toFixed(2) };
    })()`);
    await sleep(2400);
    const pulseCd = await js(`(() => {
      const c = window.__combat;
      return { state: c.pulseState, cd: +c.pulseCd.toFixed(2), energy: +c.pulseEnergy.toFixed(1) };
    })()`);
    const pulseRetry = await js('window.__combat.firePulse()');
    console.log('COMBAT_PULSE ' + JSON.stringify({
      fire: pulseFire, boltsEarly: pulseEarly, mid: pulseMid, cd: pulseCd, fireDuringCd: pulseRetry,
    }));
    fs.writeFileSync(path.join(outDir(), 'combat_log.txt'), logs.join('\n'));
    console.log('COMBATTEST_OK');
  } catch (err) {
    console.error('COMBATTEST_FAIL', err?.stack || err);
  }
  app.exit(0);
}

// 对接/切换巡检：贴到存档空间站的对接口 → 自动对接 → 沿停靠关系切换（Exocet→空间站→Odyssey 规则）
async function runDockTest(win) {
  const js = (code) => win.webContents.executeJavaScript(code);
  try {
    await sleep(1500);
    const info = () => js('window.__dockInfo()');
    await js(`(() => {
      const s = window.__dockInfo().ai.find((x) => x.kind === 'station');
      if (s) window.__dockTest.goto(s.id, 9000, 0);
    })()`);
    await sleep(900);
    try {
      fs.mkdirSync(path.join(ROOT, 'tests/output'), { recursive: true });
      const img = await win.webContents.capturePage();
      fs.writeFileSync(path.join(ROOT, 'tests/output/dock_station_view.png'), img.toPNG());
    } catch { /* ignore */ }
    const begin = await js(`(() => {
      const ai = window.__dockInfo().ai;
      const station = ai.find((s) => s.kind === 'station');
      if (!station) return { ok: false, started: false, targets: [], error: '没有空间站' };
      const od = ai.find((s) => s.id === 'odyssey');
      const stEnt = window.__flight.aiShips.find((s) => s.id === station.id);
      const ok = window.__dockTest.goto(station.id, 900, 1);
      window.__dock.selectTarget(station.id);
      const started = window.__dock.start(station.id, 1);
      const m = window.__dock.menuState();
      return {
        ok, started, station: station.id,
        odysseyDocked: od ? { targetId: od.dockedTo, port: od.port } : null,
        stationModel: stEnt ? { children: stEnt.group.children.length, visible: stEnt.group.visible } : null,
        targets: m.targets.map((t) => ({ id: t.id, ports: t.ports, dist: Math.round(t.dist) })),
      };
    })()`);
    console.log('DOCK_START ' + JSON.stringify(begin));
    await sleep(600);
    try {
      fs.mkdirSync(path.join(ROOT, 'tests/output'), { recursive: true });
      const img = await win.webContents.capturePage();
      fs.writeFileSync(path.join(ROOT, 'tests/output/dock_station_view.png'), img.toPNG());
    } catch { /* ignore */ }
    if (!begin.station) throw new Error('没有可对接的空间站');
    let st = null;
    for (let i = 0; i < 480; i++) {
      await sleep(250);
      st = await info();
      if (i % 20 === 0) {
        console.log('DOCK_PROGRESS ' + JSON.stringify({
          i, mode: st.mode, ap: st.ap, last: st.last, targetId: st.targetId, ship: st.ship,
        }));
      }
      if (st.mode === 'docked') break;
    }
    console.log('DOCK_AFTER_APPROACH ' + JSON.stringify({
      mode: st?.mode, playerId: st?.playerId, docked: st?.docked, last: st?.last,
    }));
    if (st?.mode !== 'docked') throw new Error('自动对接未完成');
    try {
      fs.mkdirSync(path.join(ROOT, 'tests/output'), { recursive: true });
      const img = await win.webContents.capturePage();
      fs.writeFileSync(path.join(ROOT, 'tests/output/dock_at_station.png'), img.toPNG());
    } catch { /* ignore */ }

    const seq = [];
    const step = async (id, label) => {
      const ok = await js(`window.__switchShip(${JSON.stringify(id)})`);
      await sleep(500);
      const s = await info();
      seq.push({
        label, id, ok, playerId: s.playerId, mode: s.mode, docked: s.docked,
        options: s.options.map((o) => `${o.role}:${o.id}`),
      });
    };
    const sid = begin.station;
    await step(sid, 'enterprise -> station');
    await step('odyssey', 'station -> odyssey');
    const deny = await js(`window.__switchShip('enterprise-d')`);
    await sleep(300);
    const denied = await info();
    seq.push({ label: 'odyssey -> enterprise (direct)', ok: deny, playerId: denied.playerId, mode: denied.mode });
    await step(sid, 'odyssey -> station');
    await step('enterprise-d', 'station -> enterprise');
    console.log('DOCK_SWITCH ' + JSON.stringify(seq));
    fs.mkdirSync(path.join(ROOT, 'tests/output'), { recursive: true });
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(ROOT, 'tests/output/dock_switch.png'), img.toPNG());
    // 母舰侧解除对接：切到空间站后，把停靠在它上面的 enterprise-d 放出去
    await step(sid, 'enterprise -> station (undock side)');
    const undockSide = await js(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const menuBefore = window.__dockInfo().menu;
      window.__opsMenu.actions.undockChild('enterprise-d');
      await sleep(300);
      const f = window.__flight;
      const e = f.aiShips.find((s) => s.id === 'enterprise-d');
      const rel = () => Math.hypot(e.pos[0] - f.env.p[0], e.pos[1] - f.env.p[1], e.pos[2] - f.env.p[2]);
      const d0 = rel();
      let maxDrift = 0;
      for (let i = 0; i < 16; i++) { await sleep(250); maxDrift = Math.max(maxDrift, Math.abs(rel() - d0)); }
      const after = window.__dockInfo();
      return {
        menuChildren: (menuBefore.children ?? []).map((c) => c.id),
        released: !e.dockedTo, hold: !!e.holdTo, dist0: +d0.toFixed(1),
        maxDrift_m: +maxDrift.toFixed(2), mode: after.mode,
        childrenLeft: (after.menu.children ?? []).map((c) => c.id),
      };
    })()`);
    console.log('DOCK_UNDOCK_PARENT ' + JSON.stringify(undockSide));
    const okChain = begin.started
      && seq[0].ok && seq[0].mode === 'idle'
      && seq[1].ok && seq[1].mode === 'docked'
      && seq[2].ok === false
      && seq[3].ok && seq[3].mode === 'idle'
      && seq[4].ok && seq[4].mode === 'docked'
      && seq[5].ok && seq[5].mode === 'idle'
      && undockSide.menuChildren.includes('enterprise-d')
      && undockSide.released && undockSide.hold
      && undockSide.maxDrift_m < 5
      && !undockSide.childrenLeft.includes('enterprise-d');
    console.log(okChain ? 'DOCKTEST_OK' : 'DOCKTEST_FAIL chain');
  } catch (err) {
    console.error('DOCKTEST_FAIL', err?.stack || err);
    try {
      const img = await win.webContents.capturePage();
      fs.mkdirSync(path.join(ROOT, 'tests/output'), { recursive: true });
      fs.writeFileSync(path.join(ROOT, 'tests/output/dock_fail.png'), img.toPNG());
    } catch { /* ignore */ }
  }
  app.exit(0);
}

// 对接口菜单巡检：先选本舰接口 → 选目标 → 选对方口；停靠后仍能切到停靠在本舰上的子船
async function runDockPortTest(win) {
  const js = (code) => win.webContents.executeJavaScript(code);
  try {
    await sleep(2500);
    const before = await js(`(() => {
      const d = window.__dockInfo();
      return {
        player: d.playerId,
        myPorts: d.menu.myPorts,
        options: d.options.map((o) => o.id + ':' + o.role),
      };
    })()`);
    const started = await js(`(() => {
      window.__dockTest.goto('earth-space-dock', 900, 1);
      const m = window.__opsMenu;
      m.actions.dockPickMyPort(0);      // 本舰 1 号口（空闲）
      m.actions.dockSelect('earth-space-dock');
      return m.actions.dockStart(1);    // 对方 2 号口
    })()`);
    let st = null;
    for (let i = 0; i < 240; i++) {
      await sleep(250);
      st = await js('window.__dockInfo()');
      if (st.mode === 'docked') break;
    }
    const docked = await js(`(() => {
      const d = window.__dockInfo();
      return {
        mode: d.mode, docked: d.docked,
        myPortName: d.menu.docked?.myPortName ?? null,
        children: (d.menu.children ?? []).map((c) => c.id + ':' + c.portName),
        options: d.options.map((o) => o.id + ':' + o.role),
      };
    })()`);
    // 带着子船停靠空间站后，切去驾驶子船
    const switched = await js('window.__switchShip("ncc-785856")');
    await sleep(700);
    const afterSwitch = await js(`(() => {
      const d = window.__dockInfo();
      const akira = d.ai.find((s) => s.id === 'akira');
      return {
        player: d.playerId, mode: d.mode, docked: d.docked,
        akiraDockedTo: akira?.dockedTo ?? null,
        options: d.options.map((o) => o.id + ':' + o.role),
      };
    })()`);
    // 再切回母舰：母舰与空间站的停靠关系应保留
    const backToShip = await js('window.__switchShip("akira")');
    await sleep(500);
    const backState = await js(`(() => {
      const d = window.__dockInfo();
      const shuttle = d.ai.find((s) => s.id === 'ncc-785856');
      return {
        player: d.playerId, mode: d.mode, docked: d.docked,
        shuttleDockedTo: shuttle?.dockedTo ?? null,
      };
    })()`);
    const undocked = await js(`(() => {
      const ok = window.__opsMenu.actions.undock();
      const d = window.__dockInfo();
      return { ok, player: d.playerId, mode: d.mode };
    })()`);
    const occupied = (before.myPorts ?? []).some((p) => p.occupied?.id === 'ncc-785856');
    const ok = before.player === 'akira'
      && (before.myPorts?.length ?? 0) >= 2
      && occupied
      && before.options.some((o) => o.startsWith('ncc-785856:'))
      && started === true
      && docked.mode === 'docked' && docked.docked?.targetId === 'earth-space-dock'
      && docked.myPortName === '1号口'
      && docked.children.some((c) => c.startsWith('ncc-785856:'))
      && switched === true
      && afterSwitch.player === 'ncc-785856'
      && afterSwitch.mode === 'docked'
      && afterSwitch.docked?.targetId === 'akira'
      && afterSwitch.akiraDockedTo === 'earth-space-dock'
      && afterSwitch.options.includes('akira:parent')
      && backToShip === true
      && backState.player === 'akira'
      && backState.mode === 'docked'
      && backState.docked?.targetId === 'earth-space-dock'
      && backState.shuttleDockedTo === 'akira'
      && undocked.ok && undocked.mode === 'idle';
    // 结果落盘（app.exit 可能来不及刷 stdout）
    try {
      fs.mkdirSync(path.join(ROOT, 'tests/output'), { recursive: true });
      fs.writeFileSync(path.join(ROOT, 'tests/output/dockport_test.json'),
        JSON.stringify({ ok, before, started, docked, switched, afterSwitch, backToShip, backState, undocked }, null, 2));
    } catch { /* ignore */ }
    console.log('DOCKPORTTEST ' + JSON.stringify({ before, started, docked, switched, afterSwitch, backToShip, backState, undocked }));
    console.log(ok ? 'DOCKPORTTEST_OK' : 'DOCKPORTTEST_FAIL');
  } catch (err) {
    console.error('DOCKPORTTEST_FAIL', err?.stack || err);
  }
  app.exit(0);
}

// 船尾对接口停靠巡检：必须贴合（0.6 m），且船头朝外（倒车入位），不能偏出一段距离
async function runDockSternTest(win) {
  const js = (code) => win.webContents.executeJavaScript(code);
  try {
    await sleep(2500);
    const started = await js(`(() => {
      window.__dockTest.goto('earth-space-dock', 900, 1);
      const m = window.__opsMenu;
      m.actions.dockPickMyPort(1);      // 本舰 2 号口（船尾，-Z）
      m.actions.dockSelect('earth-space-dock');
      return m.actions.dockStart(1);
    })()`);
    for (let i = 0; i < 240; i++) {
      await sleep(250);
      if ((await js('window.__dockInfo().mode')) === 'docked') break;
    }
    const out = await js(`(() => {
      const f = window.__flight;
      const d = window.__dockInfo();
      const V = f.camera.position.constructor;
      const t = f.aiShips.find((s) => s.id === 'earth-space-dock');
      const p = f.playerDef.dockingPorts[1];
      const tp = t.def.dockingPorts[1];
      const own = new V(...p.position).applyQuaternion(f.controller.quaternion)
        .add(new V(...f.env.p));
      const tw = new V(...tp.position).applyQuaternion(t.quat).add(new V(...t.pos));
      const nose = new V(0, 0, 1).applyQuaternion(f.controller.quaternion);
      const outN = new V(...tp.direction).applyQuaternion(t.quat).normalize();
      return {
        mode: d.mode, targetPort: d.docked?.portIndex ?? null,
        myPortName: d.menu.docked?.myPortName ?? null,
        gap_m: +own.distanceTo(tw).toFixed(3),
        noseDotOut: +nose.dot(outN).toFixed(3),
      };
    })()`);
    const ok = started === true && out.mode === 'docked' && out.targetPort === 1
      && out.myPortName === '2号口' && out.gap_m < 1.5 && out.noseDotOut > 0.99;
    try {
      fs.mkdirSync(path.join(ROOT, 'tests/output'), { recursive: true });
      fs.writeFileSync(path.join(ROOT, 'tests/output/dockstern_test.json'),
        JSON.stringify({ ok, started, ...out }, null, 2));
    } catch { /* ignore */ }
    console.log('DOCKSTERNTEST ' + JSON.stringify({ started, ...out }));
    console.log(ok ? 'DOCKSTERNTEST_OK' : 'DOCKSTERNTEST_FAIL');
  } catch (err) {
    console.error('DOCKSTERNTEST_FAIL', err?.stack || err);
  }
  app.exit(0);
}

// 拦截航线巡检：空间站（固定）/ 停靠舰（固定）/ 在轨舰（追轨道）三条路径都要真正飞到
async function runInterceptTest(win) {
  const js = (code) => win.webContents.executeJavaScript(code);
  const snap = (id) => js(`(() => {
    const f = window.__flight;
    const ap = f.autopilot;
    const t = f.aiShips.find((s) => s.id === ${JSON.stringify(id)});
    const dist = t ? Math.hypot(t.pos[0] - f.env.p[0], t.pos[1] - f.env.p[1], t.pos[2] - f.env.p[2]) : null;
    return {
      active: ap.active, mode: ap.mode, status: ap.statusText,
      altKm: +(f.env.altitude / 1000).toFixed(1),
      speed: Math.round(Math.hypot(f.env.v[0], f.env.v[1], f.env.v[2])),
      ground: f.env.groundContact,
      dist: dist === null ? null : Math.round(dist),
    };
  })()`);

  const run = async (id, label, setup, timeoutMs, limit) => {
    if (setup) await js(`(() => { const f = window.__flight; ${setup} })()`);
    await sleep(300);
    await js(`(() => {
      const f = window.__flight;
      const t = f.aiShips.find((s) => s.id === ${JSON.stringify(id)});
      f.autopilot.startIntercept(t);
    })()`);
    const t0 = Date.now();
    let s = await snap(id);
    let lastLog = -1500;
    while (Date.now() - t0 < timeoutMs) {
      await sleep(300);
      s = await snap(id);
      if (!s.active) break;
      if (Date.now() - t0 - lastLog > 1500) {
        lastLog = Date.now() - t0;
        console.log('INTERCEPT_PROGRESS ' + JSON.stringify({ label, t: lastLog, ...s }));
      }
    }
    const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
    const ok = !s.active && s.dist != null && s.dist <= limit;
    console.log('INTERCEPT_RESULT ' + JSON.stringify({ label, ok, elapsed_s: +elapsed, limit, ...s }));
    return ok;
  };

  try {
    await sleep(1500);
    // 1) 从出生点直接拦截空间站（固定目标，直线接近）
    const okStation = await run('earth-space-dock', 'station', '', 90000, 5600);
    // 2) 距离已停靠的奥德赛号 20 km，拦截（固定目标，保持距离 2.2 km）
    const okDocked = await run('odyssey', 'docked-ship', `
      const t = f.aiShips.find((s) => s.id === 'odyssey');
      f.env.p = [t.pos[0], t.pos[1] + 20000, t.pos[2]];
      f.env.v = [0, 0, 0];
      f.env.autoVel = null;
    `, 60000, 3200);
    // 3) 在轨自由飞行舰：沿其轨道追赶
    const okOrbit = await run('yamato', 'orbiting-ship', `
      const t = f.aiShips.find((s) => s.id === 'yamato');
      const d = Math.hypot(t.pos[0], t.pos[1], t.pos[2]) || 1;
      const u = [t.pos[0] / d, t.pos[1] / d, t.pos[2] / d];
      f.env.p = [t.pos[0] + u[0] * 60000, t.pos[1] + u[1] * 60000, t.pos[2] + u[2] * 60000];
      f.env.v = t.vel.slice();
      f.env.autoVel = null;
    `, 120000, 5600);

    // 3b) O/L 低速脉冲档位：逐档 80/120/180/280/380/480 m/s（沿船头），0 档平滑刹停并保持；
    //     反档 -80；RCS：[ ] 前后微调、←→ 侧移（松开后归零，不残留漂移）。
    const rcs = await js(`(async () => {
      const f = window.__flight;
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
      f.setRcsGear(1); f.setRcsGear(0);   // 先释放上一步拦截至留的随动保持
      f.env.p = [2e9, 0, 0];
      f.env.v = [0, 0, 0];
      f.env.autoVel = null;
      f.env.orbitHold = null;
      f.env.setImpulse(false, 0);
      f.env.setImpulseMode('normal');
      f.setRcsGear(0);
      await sleep(150);
      const up = [f.controller.up.x, f.controller.up.y, f.controller.up.z];
      const fwd = [f.controller.forward.x, f.controller.forward.y, f.controller.forward.z];
      const right = [fwd[1] * up[2] - fwd[2] * up[1], fwd[2] * up[0] - fwd[0] * up[2], fwd[0] * up[1] - fwd[1] * up[0]];
      const nose = () => dot(f.env.v, fwd);
      f.setRcsGear(1); await sleep(1200); const g1 = nose();
      f.setRcsGear(2); await sleep(900); const g2 = nose();
      f.setRcsGear(4); await sleep(1800); const g4 = nose();
      f.setRcsGear(6); await sleep(2200); const g6 = nose();
      f.setRcsGear(0); await sleep(3400); const brake = nose();
      const p0 = f.env.p.slice();
      await sleep(2000);
      const staying = Math.hypot(f.env.p[0] - p0[0], f.env.p[1] - p0[1], f.env.p[2] - p0[2]);
      f.setRcsGear(-1); await sleep(1200); const rev = nose();
      f.setRcsGear(0); await sleep(3000);
      // RCS 前后微调（[）后松开应回到 0
      f.keys.rcsFwd = true;
      await sleep(500);
      f.keys.rcsFwd = false;
      const rcsFwdDv = nose();
      await sleep(2000);
      const rcsFwdSettle = nose();
      const vr0 = f.env.v.slice();
      f.keys.rcsRight = true;
      await sleep(500);
      f.keys.rcsRight = false;
      await sleep(120);
      const vr1 = f.env.v.slice();
      const dvr = [vr1[0] - vr0[0], vr1[1] - vr0[1], vr1[2] - vr0[2]];
      const dvRight = dot(dvr, right);
      await sleep(3200);
      const lateralRetained = Math.hypot(
        f.env.v[0] - vr0[0], f.env.v[1] - vr0[1], f.env.v[2] - vr0[2]);
      return {
        g1: +g1.toFixed(1), g2: +g2.toFixed(1), g4: +g4.toFixed(1), g6: +g6.toFixed(1),
        brake: +brake.toFixed(1), staying: +staying.toFixed(2),
        rev: +rev.toFixed(1), rcsFwdDv: +rcsFwdDv.toFixed(1),
        rcsFwdSettle: +rcsFwdSettle.toFixed(1),
        dvRight: +dvRight.toFixed(1),
        lateralRetained: +lateralRetained.toFixed(1),
        gear: f.getRcsGear(),
        rcsZero: f.env.rcsInput.every((v) => v === 0),
      };
    })()`);
    const rcsOk = rcs.g1 > 60 && rcs.g2 > 100 && rcs.g4 > 240 && rcs.g6 > 430
      && Math.abs(rcs.brake) < 6 && rcs.staying < 2 && rcs.rev < -60
      && rcs.rcsFwdDv > 10 && Math.abs(rcs.rcsFwdSettle) < 5
      && rcs.dvRight > 8 && rcs.lateralRetained < 6 && rcs.rcsZero;
    console.log('RCS_TEST ' + JSON.stringify({ ok: rcsOk, ...rcs }));

    // 3c) 锁定动效：点击锁定→黄色四角框向内收缩约 1 秒→消失，船上不留标记
    const targeting = await js(`(() => {
      const c = window.__flight.combat;
      const t = window.__flight.aiShips.find((s) => s.group && c._projectScenePoint(s.group.position))
        ?? window.__flight.aiShips[0];
      c.lock = null;
      c.lockAnim = null;
      c.lockTarget(t);
      c._updateLockReticle(0.05);
      const el = document.getElementById('lock-reticle');
      const shown = el.classList.contains('show');
      const s0 = parseFloat((el.style.transform.match(/scale\\(([-0-9.]+)\\)/) || [])[1] || '0');
      c._updateLockReticle(0.5);
      const s1 = parseFloat((el.style.transform.match(/scale\\(([-0-9.]+)\\)/) || [])[1] || '0');
      c._updateLockReticle(0.6);
      const hidden = !el.classList.contains('show');
      const out = { lock: c.lock === t, shown, shrink: s0 > 0 && s1 > 0 && s0 > s1, hidden, animDone: c.lockAnim === null };
      c.clearLock();
      return out;
    })()`);
    const targetingOk = targeting.lock && targeting.shown && targeting.shrink && targeting.hidden && targeting.animDone;
    console.log('LOCKANIM_TEST ' + JSON.stringify({ ok: targetingOk, ...targeting }));

    // 4) 星图：对接子舰折叠在母站名下；点母站名字展开，点子舰名字选中，再点母站收起
    const map = await js(`(() => {
      const ai = window.__flight.aiShips;
      const canvas = document.getElementById('starmap-canvas');
      window.__starmap.focusPlanet('earth');
      const rows = () => [...document.querySelectorAll('#sm-ships .sm-ship-row')].map((b) => ({
        t: b.querySelector('b')?.textContent ?? '', child: b.classList.contains('sm-ship-child'),
      }));
      const hitIds = () => window.__starmap.hits()
        .map((h) => ({ id: h.kind === 'ship' ? ai[h.idx]?.id : h.key, label: !!h.label }));
      const labelHit = (id) => window.__starmap.hits()
        .find((h) => h.label && h.kind === 'ship' && ai[h.idx]?.id === id);
      const clickLabel = (id) => {
        const h = labelHit(id);
        if (!h) return false;
        const r = canvas.getBoundingClientRect();
        const cx = r.left + (h.x * r.width) / canvas.width;
        const cy = r.top + (h.y * r.height) / canvas.height;
        for (const type of ['pointerdown', 'pointerup']) {
          canvas.dispatchEvent(new PointerEvent(type, {
            bubbles: true, cancelable: true, clientX: cx, clientY: cy,
            pointerId: 1, pointerType: 'mouse', button: 0,
          }));
        }
        return true;
      };
      const stIdx = ai.findIndex((s) => s.id === 'earth-space-dock');
      const odIdx = ai.findIndex((s) => s.id === 'odyssey');
      const before = {
        rows: rows(), hits: hitIds(), state: window.__starmap.state(),
        stationLabel: !!labelHit('earth-space-dock'), odysseyLabel: !!labelHit('odyssey'),
      };
      const clickedStation = clickLabel('earth-space-dock');
      const expanded = {
        rows: rows(), hits: hitIds(), state: window.__starmap.state(),
        odysseyLabel: !!labelHit('odyssey'),
      };
      const clickedOdyssey = clickLabel('odyssey');
      const childSel = window.__starmap.state();
      const clickedStationAgain = clickLabel('earth-space-dock');
      const collapsedAgain = { rows: rows(), hits: hitIds(), state: window.__starmap.state() };
      return {
        stIdx, odIdx, clickedStation, clickedOdyssey, clickedStationAgain,
        before, expanded, childSel, collapsedAgain,
      };
    })()`);
    const collapsed = map.before.stationLabel && !map.before.odysseyLabel
      && map.before.state.expanded === null
      && !map.before.rows.some((r) => r.child)
      && map.before.hits.some((h) => h.id === 'earth-space-dock' && !h.label)
      && !map.before.hits.some((h) => h.id === 'odyssey');
    const expanded = map.clickedStation
      && map.expanded.state.expanded === 'earth-space-dock'
      && map.expanded.odysseyLabel
      && map.expanded.rows.some((r) => r.child)
      && map.expanded.hits.some((h) => h.id === 'odyssey');
    const childSel = map.clickedOdyssey && map.childSel.sel === map.odIdx;
    const collapsedAgain = map.clickedStationAgain
      && map.collapsedAgain.state.expanded === null
      && map.collapsedAgain.state.sel === map.stIdx
      && !map.collapsedAgain.hits.some((h) => h.id === 'odyssey');
    console.log('STARMAP_DOCK ' + JSON.stringify({
      collapsed, expanded, childSel, collapsedAgain,
      before: map.before, expandedState: map.expanded, childSelState: map.childSel,
      collapsedState: map.collapsedAgain.state,
    }));
    console.log((okStation && okDocked && okOrbit && rcsOk && targetingOk
      && collapsed && expanded && childSel && collapsedAgain)
      ? 'INTERCEPTTEST_OK' : 'INTERCEPTTEST_FAIL');
  } catch (err) {
    console.error('INTERCEPTTEST_FAIL', err?.stack || err);
  }
  app.exit(0);
}

// 性能巡检：基线 vs 拖动视角，分段帧耗时（physics / aiCam / world / fxHud / render）
async function runPerfTest(win) {
  const js = (code) => win.webContents.executeJavaScript(code);
  const phase = (drag, prelude = '') => js(`(async () => {
    ${prelude}
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    window.__perf.reset();
    for (const p of window.__planetSystems?.values?.() ?? []) {
      p.perfSelMax = 0;
      p.perfDrainMax = 0;
    }
    let raf = 0;
    if (${drag}) {
      const tick = (t) => {
        window.__flight.rig.drag(6 * Math.sin(t * 0.002), 3 * Math.cos(t * 0.0013));
        raf = requestAnimationFrame(tick);
      };
      tick(performance.now());
    }
    await sleep(6000);
    if (raf) cancelAnimationFrame(raf);
    const planet = {};
    for (const [k, p] of window.__planetSystems ?? []) {
      planet[k] = {
        selMax: +p.perfSelMax.toFixed(1), drainMax: +p.perfDrainMax.toFixed(1),
        chunks: p.cache?.size ?? 0, evicted: p.stats.evicted,
      };
    }
    return { enabled: window.__perf.enabled, log: window.__perf.log(), planet };
  })()`);
  try {
    await new Promise((r) => setTimeout(r, 6000));   // 等行星地形首批区块就绪
    const base = await phase(false);
    const drag = await phase(true);
    const dpr15 = await phase(true, 'window.__flight.renderer.setPixelRatio(1.5); window.__flight.renderer.setSize(window.innerWidth, window.innerHeight);');
    const dpr1 = await phase(true, 'window.__flight.renderer.setPixelRatio(1); window.__flight.renderer.setSize(window.innerWidth, window.innerHeight);');
    // 空间站近景：船坞 + 停靠银河级同时入镜（大会战模型）
    const crowd = await phase(true, `(() => {
      const f = window.__flight;
      const st = f.aiShips.find((s) => s.id === 'earth-space-dock');
      if (!st) return;
      f.setTimeScale?.(1);
      f.env.p = [st.pos[0] + 2600, st.pos[1] + 500, st.pos[2] + 2600];
      f.env.v = [0, 0, 0];
      f.env.autoVel = null;
      f.env.orbitHold = null;
      f.controller.setForward([st.pos[0] - f.env.p[0], st.pos[1] - f.env.p[1], st.pos[2] - f.env.p[2]]);
      f.rig.distance = 1100;
    })()`);
    const crowdInfo = await js(`(() => {
      const r = window.__flight.renderer.info?.render ?? {};
      return {
        calls: r.calls ?? r.drawCalls ?? null,
        tris: r.triangles ?? null,
        dpr: window.devicePixelRatio,
        size: [window.innerWidth, window.innerHeight],
      };
    })()`);
    // 近地低空：地形流式加载 + 贴地相机保护
    const low = await phase(true, `(() => {
      const f = window.__flight;
      f.env.p = [6371e3 + 9000, 0, 0];
      f.env.v = [300, 0, 60];
      f.env.autoVel = null;
      f.controller.setAttitude([0.6, -0.15, -0.78], [0, 1, 0], 0);
      f.rig.distance = 700;
    })()`);
    console.log('PERF_BASE ' + JSON.stringify(base));
    console.log('PERF_DRAG ' + JSON.stringify(drag));
    console.log('PERF_DPR15 ' + JSON.stringify(dpr15));
    console.log('PERF_DPR10 ' + JSON.stringify(dpr1));
    console.log('PERF_CROWD ' + JSON.stringify(crowd) + ' INFO ' + JSON.stringify(crowdInfo));
    console.log('PERF_LOW ' + JSON.stringify(low));
    console.log('PERFTEST_DONE');
  } catch (err) {
    console.error('PERFTEST_FAIL', err?.stack || err);
  }
  app.exit(0);
}

// 停靠闪烁巡检：飞艇停靠在银河级上，母舰加速/转向时逐帧采样相对位姿。
// 相对位姿应恒定（否则就是"一直闪"）；同时截图看是否叠面闪烁。
const FLICKER_HELPERS = `
  const qc = (q) => ({ x: -q.x, y: -q.y, z: -q.z, w: q.w });
  const qmul = (a, b) => ({
    x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
    w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
  });
  const qang = (a, b) => {
    const d = Math.abs(a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w);
    return 2 * Math.acos(Math.min(1, d)) * 180 / Math.PI;
  };
  const rot = (q, v) => {
    const ix = q.w * v.x + q.y * v.z - q.z * v.y;
    const iy = q.w * v.y + q.z * v.x - q.x * v.z;
    const iz = q.w * v.z + q.x * v.y - q.y * v.x;
    const iw = -q.x * v.x - q.y * v.y - q.z * v.z;
    return {
      x: ix * q.w + iw * -q.x + iy * -q.z - iz * -q.y,
      y: iy * q.w + iw * -q.y + iz * -q.x - ix * -q.z,
      z: iz * q.w + iw * -q.z + ix * -q.y - iy * -q.x,
    };
  };
`;
async function runFlickerTest(win) {
  const js = (code) => win.webContents.executeJavaScript(code);
  const shot = async (name) => {
    try {
      fs.mkdirSync(path.join(ROOT, 'tests/output'), { recursive: true });
      const img = await win.webContents.capturePage();
      fs.writeFileSync(path.join(ROOT, 'tests/output/' + name + '.png'), img.toPNG());
    } catch { /* ignore */ }
  };
  try {
    await sleep(4500);
    const aiInfo = await js(`window.__flight.aiShips.map((s) => ({
      id: s.id, cls: s.def.classId, docked: s.dockedTo?.targetId ?? null,
      port: s.dockedTo?.port ?? null, children: s.group.children.length,
      pos: s.pos.map((v) => Math.round(v)),
    }))`);
    console.log('FLICKER_AI ' + JSON.stringify(aiInfo));

    // A. 玩家银河级飞行/转向，停靠其上的飞艇（AI 子舰）相对位姿必须恒定
    const sampleP = js(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const f = window.__flight;
      ${FLICKER_HELPERS}
      const child = f.aiShips.find((s) => s.id === 'flk-danube-p');
      if (!child) return { error: 'no flk-danube-p' };
      let n = 0, sumStep = 0, maxStep = 0, maxQuat = 0, hidden = 0;
      let prev = null, prevQ = null;
      const k = f.keys;
      const a = setTimeout(() => { f.setRcsGear(1); }, 200);
      const b = setTimeout(() => { k.rollRight = true; k.pitchDown = true; }, 1500);
      const c = setTimeout(() => {
        f.setRcsGear(0); k.rollRight = false; k.pitchDown = false;
      }, 2800);
      const t0 = performance.now();
      await new Promise((res) => {
        const tick = () => {
          const q = f.controller.quaternion;
          const d = {
            x: child.pos[0] - f.env.p[0], y: child.pos[1] - f.env.p[1], z: child.pos[2] - f.env.p[2],
          };
          const l = rot(qc(q), d);
          if (prev) {
            const st = Math.hypot(l.x - prev.x, l.y - prev.y, l.z - prev.z);
            sumStep += st;
            if (st > maxStep) maxStep = st;
          }
          prev = l;
          const rel = qmul(qc(q), child.group.quaternion);
          if (prevQ) {
            const ang = qang(prevQ, rel);
            if (ang > maxQuat) maxQuat = ang;
          }
          prevQ = rel;
          if (!child.group.visible) hidden++;
          n++;
          if (performance.now() - t0 > 4000) return res();
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
      clearTimeout(a); clearTimeout(b); clearTimeout(c);
      k.rollRight = false; k.pitchDown = false;
      return {
        n, maxStep_m: +maxStep.toFixed(3), avgStep_m: +(sumStep / Math.max(1, n - 1)).toFixed(4),
        maxQuatStep_deg: +maxQuat.toFixed(3), hiddenFrames: hidden,
        speed_mps: +Math.hypot(f.env.v[0], f.env.v[1], f.env.v[2]).toFixed(1),
        offset_m: prev ? +Math.hypot(prev.x, prev.y, prev.z).toFixed(1) : null,
      };
    })()`);
    await sleep(1100);
    await shot('flicker_player_flight');
    await sleep(1600);
    await shot('flicker_player_flight2');
    const resP = await sampleP;
    console.log('FLICKER_PLAYER ' + JSON.stringify(resP));

    // B. AI 银河级沿轨道飞行（含时间倍率）时，停靠飞艇相对母舰位姿必须恒定
    const resY = await js(`(async () => {
      const f = window.__flight;
      ${FLICKER_HELPERS}
      const child = f.aiShips.find((s) => s.id === 'flk-danube-y');
      const parent = f.aiShips.find((s) => s.id === 'yamato');
      if (!child || !parent) return { error: 'no flk-danube-y/yamato' };
      let n = 0, sumStep = 0, maxStep = 0, maxQuat = 0, hidden = 0;
      let prev = null, prevQ = null;
      const t0 = performance.now();
      await new Promise((res) => {
        const tick = () => {
          const d = {
            x: child.pos[0] - parent.pos[0], y: child.pos[1] - parent.pos[1], z: child.pos[2] - parent.pos[2],
          };
          const l = rot(qc(parent.quat), d);
          if (prev) {
            const st = Math.hypot(l.x - prev.x, l.y - prev.y, l.z - prev.z);
            sumStep += st;
            if (st > maxStep) maxStep = st;
          }
          prev = l;
          const rel = qmul(qc(parent.quat), child.group.quaternion);
          if (prevQ) {
            const ang = qang(prevQ, rel);
            if (ang > maxQuat) maxQuat = ang;
          }
          prevQ = rel;
          if (!child.group.visible) hidden++;
          n++;
          if (performance.now() - t0 > 1500 && f.setTimeScale) f.setTimeScale(100);
          if (performance.now() - t0 > 3000) return res();
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
      f.setTimeScale?.(1);
      return {
        n, maxStep_m: +maxStep.toFixed(3), avgStep_m: +(sumStep / Math.max(1, n - 1)).toFixed(4),
        maxQuatStep_deg: +maxQuat.toFixed(3), hiddenFrames: hidden,
        parentSpeed_mps: +Math.hypot(parent.vel[0], parent.vel[1], parent.vel[2]).toFixed(1),
        offset_m: prev ? +Math.hypot(prev.x, prev.y, prev.z).toFixed(1) : null,
      };
    })()`);
    console.log('FLICKER_AI_PARENT ' + JSON.stringify(resY));

    // B2. 带对接口标记的飞艇：换三种常见口朝向，母舰快速旋转时停靠姿态必须连续
    const resPorts = await js(`(async () => {
      const f = window.__flight;
      ${FLICKER_HELPERS}
      const child = f.aiShips.find((s) => s.id === 'flk-danube-y');
      const parent = f.aiShips.find((s) => s.id === 'yamato');
      if (!child || !parent) return { error: 'missing' };
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const probes = [
        { name: 'nose+Z', ports: [{ position: [0, 0, 11.5], direction: [0, 0, 1], radius_m: 3 }] },
        { name: 'tail-Z', ports: [{ position: [0, 0, -11.5], direction: [0, 0, -1], radius_m: 3 }] },
        { name: 'top+Y', ports: [{ position: [0, 2, 0], direction: [0, 1, 0], radius_m: 3 }] },
      ];
      const out = [];
      f.setTimeScale?.(300);
      for (const probe of probes) {
        child.def.dockingPorts = probe.ports;
        await sleep(120);
        let prevRel = null, maxQ = 0, maxP = 0, prevP = null, n = 0;
        const t0 = performance.now();
        while (performance.now() - t0 < 900) {
          await new Promise((r) => requestAnimationFrame(r));
          const rel = qmul(qc(parent.quat), child.group.quaternion);
          if (prevRel) maxQ = Math.max(maxQ, qang(prevRel, rel));
          prevRel = rel;
          const l = rot(qc(parent.quat), {
            x: child.pos[0] - parent.pos[0],
            y: child.pos[1] - parent.pos[1],
            z: child.pos[2] - parent.pos[2],
          });
          if (prevP) maxP = Math.max(maxP, Math.hypot(l.x - prevP.x, l.y - prevP.y, l.z - prevP.z));
          prevP = l;
          n++;
        }
        out.push({
          name: probe.name, n,
          maxQuatStep_deg: +maxQ.toFixed(3), maxPosStep_m: +maxP.toFixed(3),
          quat: child.quat ? [child.quat.x, child.quat.y, child.quat.z, child.quat.w].map((v) => +v.toFixed(3)) : null,
        });
      }
      child.def.dockingPorts = [];
      f.setTimeScale?.(1);
      return { out };
    })()`);
    console.log('FLICKER_PORTS ' + JSON.stringify(resPorts));

    // C. 玩家飞艇停靠在 AI 银河级上（用户的实际场景）：贴近连续截图 + 相对位姿
    const switchC = await js(`(() => {
      const f = window.__flight;
      const ok = window.__switchShip('flk-danube-p');
      return { ok, player: f.playerDef?.id ?? null };
    })()`);
    console.log('FLICKER_SWITCH ' + JSON.stringify(switchC));
    await sleep(600);
    await js(`(() => {
      const f = window.__flight;
      f.docking.setPlayerDocked({ targetId: 'yamato', portIndex: 1 });
      f.rig.distance = 45;
    })()`);
    await sleep(1600);
    await shot('flicker_caseC_1');
    await sleep(220);
    await shot('flicker_caseC_2');
    await sleep(220);
    await shot('flicker_caseC_3');
    const resC = await js(`(async () => {
      const f = window.__flight;
      ${FLICKER_HELPERS}
      const y = f.aiShips.find((s) => s.id === 'yamato');
      if (!y) return { error: 'no yamato' };
      let n = 0, maxStep = 0, maxQuat = 0, hidden = 0;
      let prev = null, prevQ = null;
      const t0 = performance.now();
      await new Promise((res) => {
        const tick = () => {
          const d = {
            x: f.env.p[0] - y.pos[0], y: f.env.p[1] - y.pos[1], z: f.env.p[2] - y.pos[2],
          };
          const l = rot(qc(y.quat), d);
          if (prev) {
            const st = Math.hypot(l.x - prev.x, l.y - prev.y, l.z - prev.z);
            if (st > maxStep) maxStep = st;
          }
          prev = l;
          const rel = qmul(qc(y.quat), f.controller.quaternion);
          if (prevQ) {
            const ang = qang(prevQ, rel);
            if (ang > maxQuat) maxQuat = ang;
          }
          prevQ = rel;
          if (!f.shipRoot.visible) hidden++;
          n++;
          if (performance.now() - t0 > 1200 && f.setTimeScale) f.setTimeScale(100);
          if (performance.now() - t0 > 2400) return res();
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
      f.setTimeScale?.(1);
      f.rig.reset();
      return {
        n, maxStep_m: +maxStep.toFixed(4), maxQuatStep_deg: +maxQuat.toFixed(3),
        offset_m: prev ? +Math.hypot(prev.x, prev.y, prev.z).toFixed(1) : null,
        parentSpeed_mps: +Math.hypot(y.vel[0], y.vel[1], y.vel[2]).toFixed(1),
      };
    })()`);
    console.log('FLICKER_PLAYER_DOCKED ' + JSON.stringify(resC));

    const ok = resP && !resP.error && resP.maxStep_m < 0.05 && resP.maxQuatStep_deg < 0.05
      && resY && !resY.error && resY.maxStep_m < 0.05 && resY.maxQuatStep_deg < 0.05
      && resC && !resC.error && resC.maxStep_m < 0.05 && resC.maxQuatStep_deg < 0.05;
    console.log(ok ? 'FLICKERTEST_OK' : 'FLICKERTEST_FAIL');
  } catch (err) {
    console.error('FLICKERTEST_FAIL', err?.stack || err);
    await shot('flicker_fail');
  }
  app.exit(0);
}

// 随动保持巡检：速度同步（M）/解除对接后，相对母舰位置 8 秒内不得漂移；
// 手动推力必须立刻解除保持。
async function runNoDriftTest(win) {
  const js = (code) => win.webContents.executeJavaScript(code);
  try {
    await sleep(4000);
    const drive = await js(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const f = window.__flight;
      const y = f.aiShips.find((s) => s.id === 'yamato');
      if (!y) return { error: 'no yamato' };
      f.env.p = [y.pos[0] + 320, y.pos[1] + 60, y.pos[2] + 430];
      f.env.v = [0, 0, 0];
      f.controller.position.set(f.env.p[0], f.env.p[1], f.env.p[2]);
      const rel = () => Math.hypot(f.env.p[0] - y.pos[0], f.env.p[1] - y.pos[1], f.env.p[2] - y.pos[2]);
      const relVec = () => [f.env.p[0] - y.pos[0], f.env.p[1] - y.pos[1], f.env.p[2] - y.pos[2]];
      const drift = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
      const sample = async (ms) => {
        const a = relVec();
        let maxD = 0;
        const t0 = performance.now();
        while (performance.now() - t0 < ms) {
          await sleep(250);
          maxD = Math.max(maxD, drift(relVec(), a));
        }
        return { drift_m: +drift(relVec(), a).toFixed(2), maxDrift_m: +maxD.toFixed(2) };
      };

      // 1) E 速度同步（真实自动驾驶流程 → 完成回调 → 随动保持）
      f.autopilot.startVelocityMatch(y);
      await sleep(3200);
      const holdE = f.getVelHold();
      const sync = await sample(8000);
      const speedE = Math.hypot(f.env.v[0], f.env.v[1], f.env.v[2]);

      // 2) 解除对接（真实菜单动作）
      f.docking.setPlayerDocked({ targetId: 'yamato', portIndex: 0 });
      await sleep(400);
      window.__opsMenu.actions.undock();
      await sleep(100);
      const holdU = f.getVelHold();
      const undock = await sample(8000);
      const distU = rel();

      // 3) 档位推进必须解除随动保持；回 0 档平滑刹停后不再下漂
      const fwd = [f.controller.forward.x, f.controller.forward.y, f.controller.forward.z];
      const dotv = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
      f.setRcsGear(1);
      const cleared = f.getVelHold() === null;
      let gearSpeed = -999;
      const tG = performance.now();
      while (performance.now() - tG < 12000) {
        await sleep(200);
        gearSpeed = dotv([...f.env.v], fwd);
        if (Math.abs(gearSpeed - 80) < 10) break;
      }
      const converge_s = (performance.now() - tG) / 1000;
      f.setRcsGear(0);
      const tStop0 = performance.now();
      while (Math.hypot(f.env.v[0], f.env.v[1], f.env.v[2]) > 1
        && performance.now() - tStop0 < 8000) await sleep(150);
      const brake_s = (performance.now() - tStop0) / 1000;
      const bp = f.env.p.slice();
      let stopMax = 0;
      const t0 = performance.now();
      while (performance.now() - t0 < 6000) {
        await sleep(250);
        stopMax = Math.max(stopMax, Math.hypot(
          f.env.p[0] - bp[0], f.env.p[1] - bp[1], f.env.p[2] - bp[2]));
      }
      const stopV = Math.hypot(f.env.v[0], f.env.v[1], f.env.v[2]);
      const moon = f.env.bodies.find((b) => b.key === 'moon');
      f.env.p = [moon.center[0] + moon.R + 100e3, moon.center[1], moon.center[2]];
      f.env.v = [0, 0, 0];
      f.env.autoVel = null;
      f.env.orbitHold = null;
      f.env.setImpulse(false, 0);
      const orbitOk = f.autopilot.startOrbit(400e3);
      const tOrb = performance.now();
      while (!f.env.orbitHold && performance.now() - tOrb < 20000) await sleep(250);
      const oh = f.env.orbitHold;
      const orbitNearest = {
        ok: orbitOk,
        mode: f.autopilot.mode,
        hasHold: !!oh,
        bodyName: oh?.bodyName ?? null,
        centerErr_m: oh ? +Math.hypot(
          oh.center[0] - moon.center[0], oh.center[1] - moon.center[1], oh.center[2] - moon.center[2]).toFixed(1) : null,
        altKm: oh ? Math.round((oh.R - (oh.bodyR ?? 0)) / 1000) : null,
      };

      return {
        engagedE: !!holdE, holdNameE: holdE?.name ?? null, sync, speedE: +speedE.toFixed(1),
        engagedU: !!holdU, holdNameU: holdU?.name ?? null, undock, distU: +distU.toFixed(1),
        clearedOnThrust: cleared, gearSpeed: +gearSpeed.toFixed(1), converge_s: +converge_s.toFixed(1),
        brake_s: +brake_s.toFixed(1), stopDrift: +stopMax.toFixed(2), stopSpeed: +stopV.toFixed(2),
        orbitNearest,
      };
    })()`);
    console.log('NODRIFT ' + JSON.stringify(drive));
    const ok = drive && !drive.error
      && drive.engagedE && drive.sync.maxDrift_m < 30
      && drive.engagedU && drive.undock.maxDrift_m < 30
      && drive.clearedOnThrust
      && drive.gearSpeed > 60 && drive.stopDrift < 2 && drive.stopSpeed < 1
      && drive.orbitNearest?.hasHold && drive.orbitNearest.bodyName === '月球'
      && drive.orbitNearest.centerErr_m < 1 && drive.orbitNearest.altKm === 400;
    console.log(ok ? 'NODRIFTTEST_OK' : 'NODRIFTTEST_FAIL');
  } catch (err) {
    console.error('NODRIFTTEST_FAIL', err?.stack || err);
  }
  app.exit(0);
}

// 相机/锁定交互巡检：注入真实鼠标与键盘事件，核对"锁定是否吞掉拖拽""无输入时视角是否自己变"
async function runCamTest(win) {
  const js = (code) => win.webContents.executeJavaScript(code);
  const mouse = (type, x, y) => win.webContents.sendInputEvent({
    type, x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1,
  });
  const drag = async (x, y, dx) => {
    await mouse('mouseMove', x, y);
    await mouse('mouseDown', x, y);
    for (let i = 1; i <= 10; i++) { await mouse('mouseMove', x + (dx * i) / 10, y); await sleep(20); }
    await mouse('mouseUp', x + dx, y);
    await sleep(250);
  };
  const snap = () => js(`(() => {
    const f = window.__flight;
    return {
      yaw: f.rig.yaw, pitch: f.rig.pitch, dist: f.rig.distance,
      shipQ: f.controller.quaternion.toArray(), camQ: f.camera.quaternion.toArray(),
      lock: f.combat.lock?.name ?? null, phase: f.combat.phase,
    };
  })()`);
  const shipScreen = () => js(`(() => {
    const f = window.__flight;
    return f.combat._projectScenePoint(f.aiShips[0].group.position);
  })()`);
  const sampleFor = async (ms, step = 100) => {
    const out = [];
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { out.push(await snap()); await sleep(step); }
    return out;
  };
  const angDeg = (a, b) => {
    const d = Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]);
    return 2 * Math.acos(Math.min(1, d)) * 180 / Math.PI;
  };
  const maxCam = (arr) => Math.max(...arr.map((s) => angDeg(arr[0].camQ, s.camQ)));
  const maxShip = (arr) => Math.max(...arr.map((s) => angDeg(arr[0].shipQ, s.shipQ)));
  const rigMoved = (arr) => arr.some((s) => Math.abs(s.yaw - arr[0].yaw) > 1e-6 || Math.abs(s.pitch - arr[0].pitch) > 1e-6);
  const report = {};
  try {
    await sleep(1500);
    await js(`(() => {
      const f = window.__flight;
      const V = f.controller.forward.constructor;
      const s = f.aiShips[0];
      s.phase = s.phase + s.omega * f.env.time;
      s.omega = 0;
      const p = [s.pos[0], s.pos[1], s.pos[2] + 1600];
      f.env.p = p;
      f.env.v = [0, 0, 0];
      f.env.setWarp(false);
      const dir = new V(s.pos[0] - p[0], s.pos[1] - p[1], s.pos[2] - p[2]).normalize();
      f.controller.setAttitude(dir, new V(...f.env.up), 0);
      f.combat.lock = null;
      f.rig.reset();
      f.rig.distance = 800;
    })()`);
    await sleep(800);

    // 1) 无任何输入 2.5 s：视角/舰体姿态是否自己变
    const idle = await sampleFor(2500);
    report.idle = { maxCamDeg: +maxCam(idle).toFixed(4), maxShipDeg: +maxShip(idle).toFixed(4), rigMoved: rigMoved(idle) };

    // 2) 真实点击目标飞船 → 是否锁定
    const sp = await js(`(() => {
      const f = window.__flight;
      return f.combat._projectScenePoint(f.aiShips[0].group.position);
    })()`);
    await mouse('mouseMove', sp.x, sp.y);
    await mouse('mouseDown', sp.x, sp.y);
    await sleep(60);
    await mouse('mouseUp', sp.x, sp.y);
    await sleep(250);
    report.clickLock = { at: [Math.round(sp.x), Math.round(sp.y)], lock: (await snap()).lock };

    // 3) 空白处拖动 150 px：应该转动相机
    const ex = Math.min(1300, Math.max(700, sp.x + 260));
    const ey = Math.min(700, Math.max(150, sp.y + 200));
    let a = await snap();
    await drag(ex, ey, 150);
    let b = await snap();
    report.dragEmpty = {
      from: [Math.round(ex), Math.round(ey)],
      dYawDeg: +((b.yaw - a.yaw) * 180 / Math.PI).toFixed(2),
      dPitchDeg: +((b.pitch - a.pitch) * 180 / Math.PI).toFixed(2),
    };

    // 4) 按在目标飞船上拖动 150 px：拖动必须生效，且不能被当成点击锁定
    await js('window.__flight.rig.reset()');
    await sleep(400);
    const sp2 = await shipScreen();
    a = await snap();
    await drag(sp2.x, sp2.y, 150);
    b = await snap();
    report.dragOnShip = {
      at: [Math.round(sp2.x), Math.round(sp2.y)],
      dYawDeg: +((b.yaw - a.yaw) * 180 / Math.PI).toFixed(2),
      dPitchDeg: +((b.pitch - a.pitch) * 180 / Math.PI).toFixed(2),
      lock: b.lock,
    };

    // 5) 锁定后按空格开火，全程不碰鼠标：镜头是否自己横移
    a = await snap();
    await win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Space' });
    await sleep(60);
    await win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Space' });
    await sleep(200);
    if ((await snap()).phase === 'idle') await js('window.__combat.firePhaser()');
    const fire = await sampleFor(4200);
    report.fire = {
      phases: [...new Set(fire.map((s) => s.phase))],
      maxCamDeg: +maxCam(fire).toFixed(3),
      maxShipDeg: +maxShip(fire).toFixed(3),
      rigMoved: rigMoved(fire),
    };
    console.log('CAMTEST ' + JSON.stringify(report));
  } catch (err) {
    console.error('CAMTEST_FAIL', err?.stack || err);
  }
  app.exit(0);
}

// 开始界面巡检：用真实鼠标点击"进入舰桥"，核对是否能进入、窗口是否丢焦点
async function runStartClick(win) {
  const js = (code) => win.webContents.executeJavaScript(code);
  try {
    await sleep(4000);
    const btn = await js(`(() => {
      const b = document.getElementById('ss-start');
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, disabled: b.disabled };
    })()`);
    console.log('STARTCLICK_BTN ' + JSON.stringify(btn) + ' winFocused=' + win.isFocused());
    if (!btn) { console.log('STARTCLICK_FAIL no button'); app.exit(1); return; }
    const x = Math.round(btn.x), y = Math.round(btn.y);
    await win.webContents.sendInputEvent({ type: 'mouseMove', x, y });
    await win.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
    await sleep(60);
    await win.webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
    await sleep(1200);
    const after = await js(`(() => ({
      startHidden: document.getElementById('start-screen')?.style.display === 'none',
      banner: document.getElementById('banner')?.textContent ?? null,
      hasFocus: document.hasFocus(),
    }))()`);
    console.log('STARTCLICK_AFTER ' + JSON.stringify(after) + ' winFocused=' + win.isFocused());
    let entered = false;
    for (let i = 0; i < 60 && !entered; i++) {
      await sleep(1000);
      entered = await js('!!window.__flight');
    }
    console.log('STARTCLICK_ENTERED ' + entered + ' winFocused=' + win.isFocused()
      + ' banner=' + JSON.stringify(await js(`document.getElementById('banner')?.textContent ?? null`)));
  } catch (err) {
    console.error('STARTCLICK_FAIL', err?.stack || err);
  }
  app.exit(0);
}

async function runStarMapShot(win) {
  const js = (code) => win.webContents.executeJavaScript(code);
  const shot = async (name) => {
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(outDir(), `${name}.png`), img.toPNG());
    console.log('SHOT ' + name);
  };
  try {
    await sleep(3000);
    // ?starmap=1 启动时已打开；只在关闭时才点按钮，避免把它关掉
    const hidden = await js(`document.getElementById('starmap').classList.contains('hidden')`);
    if (hidden) await js(`document.getElementById('starmap-btn').click()`);
    await sleep(500);
    await shot('smap_system');
    // 系统视图：设目标后拖动，连线必须锚在玩家三角上（不是屏幕中心）
    await js(`window.__starmap.selectTarget('mars')`);
    await sleep(400);
    const sys = await js(`(() => {
      const r = document.getElementById('starmap-canvas').getBoundingClientRect();
      return { x: r.left + r.width * 0.5, y: r.top + r.height * 0.5 };
    })()`);
    await win.webContents.sendInputEvent({ type: 'mouseDown', x: Math.round(sys.x), y: Math.round(sys.y), button: 'left', clickCount: 1 });
    await win.webContents.sendInputEvent({ type: 'mouseMove', x: Math.round(sys.x) - 120, y: Math.round(sys.y) + 40, button: 'left' });
    await sleep(120);
    await win.webContents.sendInputEvent({ type: 'mouseUp', x: Math.round(sys.x) - 120, y: Math.round(sys.y) + 40, button: 'left', clickCount: 1 });
    await sleep(500);
    await shot('smap_drag_sys');
    await js(`window.__starmap.focusPlanet('earth')`);
    await sleep(700);
    await shot('smap_focus');
    await js(`window.__starmap.focusShip(0)`);
    await sleep(500);
    await shot('smap_ship');
    // 拖动星图：连线锚点必须跟着玩家三角走，不能固定在屏幕中心
    const box = await js(`(() => {
      const r = document.getElementById('starmap-canvas').getBoundingClientRect();
      return { x: r.left + r.width * 0.5, y: r.top + r.height * 0.5 };
    })()`);
    await win.webContents.sendInputEvent({ type: 'mouseDown', x: Math.round(box.x), y: Math.round(box.y), button: 'left', clickCount: 1 });
    await win.webContents.sendInputEvent({ type: 'mouseMove', x: Math.round(box.x) - 120, y: Math.round(box.y) + 40, button: 'left' });
    await sleep(120);
    await win.webContents.sendInputEvent({ type: 'mouseUp', x: Math.round(box.x) - 120, y: Math.round(box.y) + 40, button: 'left', clickCount: 1 });
    await sleep(500);
    await shot('smap_drag');
    // 三级视图：银河系 / 恒星系 / 行星轨道
    await js(`window.__starmap.showGalaxy()`);
    await sleep(800);
    await shot('smap_galaxy');
    await js(`window.__starmap.openSystem('bajor')`);
    await sleep(1200);
    await shot('smap_bajor');
    // 真实点击行星：验证恒星系视图的行星命中（选带环的 Bajor VII）
    const ppt = await js(`(() => {
      const c = document.getElementById('starmap-canvas');
      const r = c.getBoundingClientRect();
      const h = window.__starmap.hits().find((x) => x.kind === 'planet' && x.id === 'bajor-vii' && !x.label);
      return h ? { x: r.left + h.x * r.width / c.width, y: r.top + h.y * r.height / c.height } : null;
    })()`);
    if (ppt) {
      await win.webContents.sendInputEvent({ type: 'mouseDown', x: Math.round(ppt.x), y: Math.round(ppt.y), button: 'left', clickCount: 1 });
      await win.webContents.sendInputEvent({ type: 'mouseUp', x: Math.round(ppt.x), y: Math.round(ppt.y), button: 'left', clickCount: 1 });
      await sleep(900);
      console.log('SMAP_PLANET_CLICK ' + JSON.stringify(await js('window.__starmap.state()')));
      await shot('smap_planet_click');
    }
    await js(`window.__starmap.openSystem('bajor')`);
    await sleep(700);
    // 悬停提示：鼠标移到行星上，应出现名称/等级/轨道/卫星提示
    const hov = await js(`(() => {
      const c = document.getElementById('starmap-canvas');
      const r = c.getBoundingClientRect();
      const h = window.__starmap.hits().find((x) => x.kind === 'planet' && x.id === 'bajor-v');
      return h ? { x: r.left + h.x * r.width / c.width, y: r.top + h.y * r.height / c.height } : null;
    })()`);
    if (hov) {
      await win.webContents.sendInputEvent({ type: 'mouseMove', x: Math.round(hov.x), y: Math.round(hov.y) });
      await sleep(500);
      await shot('smap_hover_planet');
    }
    await js(`window.__starmap.openPlanet('bajor','bajor')`);
    await sleep(1200);
    await shot('smap_bajor_orbit');
    await js(`window.__starmap.openSystem('vulcan')`);
    await sleep(1000);
    await shot('smap_vulcan');
    // 银河系：全部星系点 → 真实点击进入星系
    await js(`window.__starmap.showGalaxy()`);
    await sleep(600);
    const spt = await js(`(() => {
      const c = document.getElementById('starmap-canvas');
      const r = c.getBoundingClientRect();
      const h = window.__starmap.hits().find((x) => x.kind === 'system' && x.id === 'bajor' && !x.label);
      return h ? { x: r.left + h.x * r.width / c.width, y: r.top + h.y * r.height / c.height } : null;
    })()`);
    if (spt) {
      await win.webContents.sendInputEvent({ type: 'mouseMove', x: Math.round(spt.x), y: Math.round(spt.y) });
      await sleep(500);
      await shot('smap_hover_system');
    }
    const gpt = await js(`(() => {
      const c = document.getElementById('starmap-canvas');
      const r = c.getBoundingClientRect();
      const h = window.__starmap.hits().find((x) => x.kind === 'system' && x.id === 'romulus' && !x.label);
      return h ? { x: r.left + h.x * r.width / c.width, y: r.top + h.y * r.height / c.height } : null;
    })()`);
    if (gpt) {
      await win.webContents.sendInputEvent({ type: 'mouseDown', x: Math.round(gpt.x), y: Math.round(gpt.y), button: 'left', clickCount: 1 });
      await win.webContents.sendInputEvent({ type: 'mouseUp', x: Math.round(gpt.x), y: Math.round(gpt.y), button: 'left', clickCount: 1 });
      await sleep(800);
      console.log('SMAP_CLICK ' + JSON.stringify(await js('window.__starmap.state()')));
      await shot('smap_click_romulus');
    }
    // 放大模式：检查宽画布下的恒星系排版
    await js(`document.getElementById('starmap-size').click()`);
    await sleep(400);
    await js(`window.__starmap.openSystem('bajor')`);
    await sleep(900);
    await shot('smap_big_bajor');
    await js(`document.getElementById('starmap-size').click()`);
    await sleep(300);
    // 搜索六星系行星：输入 → 列表 → 点第一项直接打开行星轨道
    await js(`(() => {
      const i = document.getElementById('starmap-search');
      i.value = 'Bajor';
      i.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await sleep(400);
    await shot('smap_search_bajor');
    await js(`document.querySelector('#starmap-results div')?.click()`);
    await sleep(1000);
    await shot('smap_search_open');
    console.log('SMAP_STATE ' + JSON.stringify(await js('window.__starmap.state()')));
    // 三级视图单帧绘制耗时（只算 canvas 2D，不含合成；用于确认没有每帧重建贴图/渐变）
    const perf = await js(`(() => {
      const fm = (fn) => {
        fn();
        const t0 = performance.now();
        for (let i = 0; i < 80; i++) window.__starmap.drawStarMap();
        return +((performance.now() - t0) / 80).toFixed(2);
      };
      const out = {};
      window.__starmap.resetSystemView();
      out.sol = fm(() => {});
      out.galaxy = fm(() => window.__starmap.showGalaxy());
      out.bajor = fm(() => window.__starmap.openSystem('bajor'));
      out.planet = fm(() => window.__starmap.openPlanet('bajor', 'bajor'));
      return out;
    })()`);
    console.log('SMAP_PERF ' + JSON.stringify(perf));
    console.log('SMAPSHOT_OK');
  } catch (err) {
    console.error('SMAPSHOT_FAIL', err?.stack || err);
  }
  app.exit(0);
}

// 六星系远程曲速巡检：星图选 Bajor → 曲速导航 → 最大曲速 + 10 万倍时间加速 → 到达
async function runGalaxyFlight(win) {
  const js = (code) => win.webContents.executeJavaScript(code);
  const shot = async (name) => {
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(outDir(), `${name}.png`), img.toPNG());
    console.log('SHOT ' + name);
  };
  try {
    await sleep(3200);
    await js(`document.getElementById('starmap-btn').click()`);
    await sleep(500);
    await js(`window.__starmap.showGalaxy()`);
    await sleep(600);
    await shot('galaxy_disc');
    await js(`window.__starmap.openPlanet('bajor','bajor')`);
    await sleep(900);
    const clicked = await js(`(() => {
      const b = document.getElementById('sm-pc-warp');
      if (!b) return 'missing';
      b.click();
      return b.textContent;
    })()`);
    console.log('GALAXY_NAV ' + clicked + ' ' + JSON.stringify(await js('window.__starmap.nav()')));
    await shot('galaxy_nav_target');
    await js(`document.getElementById('starmap-close').click()`);
    await js(`window.__flight.env.warpFactor = 9.975; window.__flight.setTimeScale(100000);`);
    await sleep(3500);   // 让自动转向先对准目标
    await js(`window.__warpToggle()`);
    for (let i = 0; i < 24; i++) {
      await sleep(1000);
      const nav = await js(`window.__starmap.nav()`);
      const fs2 = await js(`({
        warpActive: window.__flight.env.warpActive,
        speed: window.__flight.env.speed,
        time: document.getElementById('hud-time')?.textContent,
        p: window.__flight.env.p.map((v) => Math.round(v)),
      })`);
      console.log('GALAXY_FLIGHT ' + JSON.stringify({ i, nav, ...fs2 }));
      await shot('galaxy_warp_' + i);
      if (nav.state === 'arrived' || nav.state === 'overshoot') break;
    }
    await shot('galaxy_arrived');
    console.log('GALAXY_FLIGHT_DONE ' + JSON.stringify(await js('window.__starmap.nav()')));
  } catch (err) {
    console.error('GALAXY_FLIGHT_FAIL', err?.stack || err);
  }
  app.exit(0);
}

// 移动目标自动对接巡检：让空间站沿轨道移动，再自动对接
async function runMovingDockTest(win) {
  const js = (code) => win.webContents.executeJavaScript(code);
  try {
    await sleep(2600);
    const setup = await js(`(async () => {
      const f = window.__flight;
      const st = f.aiShips.find((s) => s.def.kind === 'station');
      if (!st) return { error: 'no station' };
      st.static = false;             // 让空间站沿自己的轨道移动
      await new Promise((r) => setTimeout(r, 250));   // 等它先到当前轨道位置
      const p = [st.pos[0] + 1200, st.pos[1], st.pos[2] + 1200];
      f.env.p = p;
      f.env.v = st.vel.slice();
      f.controller.position.set(p[0], p[1], p[2]);
      f.env.autoVel = null;
      f.env.orbitHold = null;
      f.env.setWarp(false);
      f.env.setImpulse(false, 0);
      const ok = f.docking.start(st.id, 0);
      return {
        ok, station: st.id,
        speed: +Math.hypot(st.vel[0], st.vel[1], st.vel[2]).toFixed(1),
        dist: +Math.hypot(st.pos[0] - p[0], st.pos[1] - p[1], st.pos[2] - p[2]).toFixed(1),
      };
    })()`);
    let state = null;
    const samples = [];
    for (let i = 0; i < 200; i++) {
      await sleep(250);
      state = await js(`(() => {
        const f = window.__flight;
        const st = f.aiShips.find((s) => s.def.kind === 'station');
        return {
          mode: f.docking.mode,
          docked: f.docking.isDocked,
          dist: st ? +Math.hypot(
            st.pos[0] - f.env.p[0], st.pos[1] - f.env.p[1], st.pos[2] - f.env.p[2]).toFixed(1) : null,
          last: f.docking.last ?? null,
          targetSpeed: st ? +Math.hypot(st.vel[0], st.vel[1], st.vel[2]).toFixed(1) : null,
          targetVel: st ? st.vel.map((v) => +v.toFixed(0)) : null,
          playerVel: f.env.v.map((v) => +v.toFixed(0)),
          autoVel: f.env.autoVel ? f.env.autoVel.map((v) => +v.toFixed(0)) : null,
          time: +f.env.time.toFixed(1),
        };
      })()`);
      if (i % 8 === 0) samples.push({
        t: +(i * 0.25).toFixed(1), mode: state.mode,
        dist: state.dist, dockDist: state.last?.dockDist, leg: state.last?.leg,
        dv: state.last?.dv, speed: state.last?.speed,
      });
      if (state.mode === 'docked' || state.mode === 'idle') break;
    }
    console.log('MOVINGDOCKTEST ' + JSON.stringify({ setup, state, samples }));
  } catch (e) {
    console.error('MOVINGDOCKTEST_FAIL', e?.stack || e);
  }
  app.exit(0);
}

// 敌舰 AI / 曲速拦截巡检
async function runNpcTest(win) {
  const js = (code) => win.webContents.executeJavaScript(code);
  try {
    await sleep(2200);
    const setup = await js(`(() => {
      const f = window.__flight;
      const e = f.aiShips.find((s) => s.def.role === 'enemy');
      if (!e) return { error: 'no enemy' };
      const p = [e.pos[0], e.pos[1], e.pos[2] + 3000];
      f.env.p = p;
      f.env.v = [0, 0, 0];
      f.env.setWarp(false);
      f.env.autoVel = null;
      f.env.orbitHold = null;
      f.controller.position.set(p[0], p[1], p[2]);
      return { enemy: e.id, role: e.def.role, hp0: { ...f.combat.playerHealth } };
    })()`);
    const st = await js(`(async () => {
      const f = window.__flight;
      const e = f.aiShips.find((s) => s.def.role === 'enemy');
      const hp0 = { ...f.combat.playerHealth };
      let engaged = false, beamFrames = 0, minDist = 1e9;
      let emitterDist = null, noseDist = null, emitterMatch = null;
      let firstBeamAt = 0, toErrBefore = null, toErrAfterMove = null;
      let emitterDistLate = null, moved = false, moveAt = 0;
      const t0 = performance.now();
      while (performance.now() - t0 < 6500) {
        await new Promise((r) => setTimeout(r, 100));
        const cur = f.aiShips.find((s) => s.def.role === 'enemy');
        if (cur?.engaged) engaged = true;
        const stt = f.npcCombat?.states?.get(cur);
        if (stt?.beam?.active > 0) {
          beamFrames++;
          if (!firstBeamAt) firstBeamAt = performance.now();
          // 首次开火时核对发射点：应贴合 ship.json 标记点，而不是船头近似点
          if (emitterDist === null && stt.beam.from && cur) {
            const V = f.camera.position.constructor;
            const gp = cur.group.position;
            const emitters = (cur.def.phaser.emitters || []);
            if (emitters.length) {
              emitterDist = Math.min(...emitters.map((p) => {
                const w = new V(p[0], p[1], p[2]).applyQuaternion(cur.quat).add(gp);
                return w.distanceTo(stt.beam.from);
              }));
              const used = stt.lastPhaserLocal;
              emitterMatch = Array.isArray(used) && emitters.some((p) =>
                p.every((v, i) => Math.abs(v - used[i]) < 1e-6));
            }
            const nose = new V(0, 0, 1).applyQuaternion(cur.quat);
            const np = gp.clone().addScaledVector(nose, (cur.def.length_m || 300) * 0.45);
            noseDist = np.distanceTo(stt.beam.from);
            toErrBefore = stt.beam.to.distanceTo(f.shipRoot.position);
          }
          // 光束持续中把玩家横向挪 300 m：光斑应跟着船走，而不是留在原地
          if (!moved && performance.now() - firstBeamAt > 250) {
            f.env.p[1] += 300;
            f.controller.position.y += 300;
            moved = true;
            moveAt = performance.now();
          }
          if (moved && toErrAfterMove === null && performance.now() - moveAt > 220) {
            toErrAfterMove = stt.beam.to.distanceTo(f.shipRoot.position);
          }
          // 敌舰此时也在移动：光束起点应仍贴在标记发射点上
          if (emitterDistLate === null && firstBeamAt && performance.now() - firstBeamAt > 450 && cur) {
            const V = f.camera.position.constructor;
            const gp = cur.group.position;
            const emitters = (cur.def.phaser.emitters || []);
            if (emitters.length) {
              emitterDistLate = Math.min(...emitters.map((p) => {
                const w = new V(p[0], p[1], p[2]).applyQuaternion(cur.quat).add(gp);
                return w.distanceTo(stt.beam.from);
              }));
            }
          }
        }
        if (cur) minDist = Math.min(minDist, Math.hypot(
          cur.pos[0] - f.env.p[0], cur.pos[1] - f.env.p[1], cur.pos[2] - f.env.p[2]));
      }
      return {
        engaged, beamFrames, minDist: +minDist.toFixed(0), hp0,
        hp1: { ...f.combat.playerHealth },
        emitterDist: emitterDist === null ? null : +emitterDist.toFixed(3),
        noseDist: noseDist === null ? null : +noseDist.toFixed(1),
        emitterMatch,
        emitterDistLate: emitterDistLate === null ? null : +emitterDistLate.toFixed(3),
        toErrBefore: toErrBefore === null ? null : +toErrBefore.toFixed(3),
        toErrAfterMove: toErrAfterMove === null ? null : +toErrAfterMove.toFixed(3),
      };
    })()`);
    const warp = await js(`(async () => {
      const f = window.__flight;
      const e = f.aiShips.find((s) => s.def.role === 'enemy');
      if (!e) return { error: 'no enemy' };
      // 拉远到 5 万公里，确保曲速有真正启动/追击的窗口
      f.env.p = [e.pos[0] + 5e7, e.pos[1], e.pos[2]];
      f.env.v = [0, 0, 0];
      f.controller.position.set(f.env.p[0], f.env.p[1], f.env.p[2]);
      const ok = f.autopilot.startWarpIntercept(e);
      await new Promise((r) => setTimeout(r, 4300));
      const mid = {
        ok, mode: f.autopilot.mode, warpActive: f.env.warpActive,
        status: f.autopilot.statusText,
        fx: window.__warpState?.() ?? null,
      };
      f.autopilot.cancel();
      await new Promise((r) => setTimeout(r, 300));
      return { ...mid, afterMode: f.autopilot.mode, afterWarp: f.env.warpActive };
    })()`);
    console.log('NPCTEST ' + JSON.stringify({ setup, st, warp }));
  } catch (e) {
    console.error('NPCTEST_FAIL', e?.stack || e);
  }
  app.exit(0);
}

// 世界巡检：验证首次迁移、复制世界、空白世界、来回切换都不丢当前场景
async function runWorldsTest(win) {
  const js = (code) => win.webContents.executeJavaScript(code);
  try {
    await sleep(3500);
    const out = await js(`(async () => {
      const api = window.shipAPI;
      const ids = async () => {
        const r = await api.loadScene();
        return r.ok ? r.instances.map((s) => s.id).sort() : null;
      };
      const original = await ids();
      const list0 = await api.worldsList();
      const domBefore = [...document.querySelectorAll('#ss-world-select option')].map((o) => o.value);
      const copy = await api.worldsCreate({ name: '世界二 · 复制测试', copyFrom: list0.activeWorldId });
      const copied = await ids();
      const list1 = await api.worldsList();
      const blank = await api.worldsCreate({ name: '世界三 · 空白测试' });
      const blankScene = await ids();
      const back = await api.worldsActivate(list0.activeWorldId);
      const restored = await ids();
      const renamed = await api.worldsRename({ id: list0.activeWorldId, name: '世界一 · 主世界' });
      const list2 = await api.worldsList();
      // 开始界面重新获得焦点 → 世界下拉应按最新列表刷新
      window.dispatchEvent(new Event('focus'));
      await new Promise((r) => setTimeout(r, 900));
      const domWorlds = [...document.querySelectorAll('#ss-world-select option')].map((o) => o.textContent);
      const scene = await api.loadScene();
      return {
        original, copied, blankScene, restored, domBefore, domWorlds,
        active0: list0.activeWorldId,
        copyActive: copy.activeWorldId,
        blankActive: blank.activeWorldId,
        backActive: back.activeWorldId,
        worldsAfterCreate: list1.worlds.map((w) => w.name),
        countsAfterCreate: list1.worlds.map((w) => w.count),
        worldsAfterRename: list2.worlds.map((w) => w.name),
        countsAfterRename: list2.worlds.map((w) => w.count),
        renamed: renamed.ok ? renamed.world.name : null,
        sceneWorld: scene.world?.name ?? null,
      };
    })()`);
    console.log('WORLDSTEST ' + JSON.stringify(out));
    // 截图：新建世界面板（复制当前世界 / 从零创建）
    try {
      await js(`document.getElementById('ss-world-new')?.click()`);
      await sleep(500);
      const img = await win.webContents.capturePage();
      fs.mkdirSync(path.join(ROOT, 'tests/output'), { recursive: true });
      fs.writeFileSync(path.join(ROOT, 'tests/output/worlds_create_panel.png'), img.toPNG());
    } catch { /* ignore */ }
    const eq = (a, b) => Array.isArray(a) && Array.isArray(b)
      && a.length === b.length && a.every((v, i) => v === b[i]);
    const idx1 = out.worldsAfterCreate.indexOf('世界二 · 复制测试');
    const idx3 = out.worldsAfterRename.indexOf('世界三 · 空白测试');
    const ok = out.original?.length > 0
      && eq(out.copied, out.original)
      && Array.isArray(out.blankScene) && out.blankScene.length === 0
      && eq(out.restored, out.original)
      && out.copyActive && out.copyActive !== out.active0
      && out.blankActive && out.blankActive !== out.copyActive
      && out.backActive === out.active0
      && idx1 >= 0 && idx3 >= 0
      && out.countsAfterCreate[idx1] === out.original.length
      && out.countsAfterRename[idx3] === 0
      && out.renamed === '世界一 · 主世界'
      && out.domBefore.includes(out.active0)
      && out.domWorlds.some((t) => t.includes('世界二 · 复制测试'))
      && out.domWorlds.some((t) => t.includes('世界三 · 空白测试'))
      && out.sceneWorld === '世界一 · 主世界'
      && fs.existsSync(path.join(WORLDS_DIR, 'registry.json'))
      && fs.existsSync(path.join(WORLDS_DIR, `${out.active0}.json`));
    // app.exit 会直接结束进程，stdout 可能来不及刷出：结果同时落盘
    try {
      fs.mkdirSync(path.join(ROOT, 'tests/output'), { recursive: true });
      fs.writeFileSync(path.join(ROOT, 'tests/output/worlds_test.json'),
        JSON.stringify({ ok, ...out }, null, 2));
    } catch { /* ignore */ }
    console.log(ok ? 'WORLDSTEST_OK' : 'WORLDSTEST_FAIL');
  } catch (e) {
    console.error('WORLDSTEST_FAIL', e?.stack || e);
  }
  app.exit(0);
}

// 飞船管理巡检：开始界面打开管理面板，型号去重、每行有重编辑/删除，重编辑能打开编辑器
async function runShipManagerTest(win) {
  const js = (code) => win.webContents.executeJavaScript(code);
  try {
    await sleep(3500);
    const opened = await js(`(() => {
      document.getElementById('ss-ship-manager')?.click();
      return !document.getElementById('ss-manager')?.classList.contains('hidden');
    })()`);
    await sleep(600);
    const info = await js(`(async () => {
      const cls = await window.shipAPI.listClasses();
      const unique = new Set((cls.classes || []).filter((c) => c.model).map((c) => c.classId));
      const rows = [...document.querySelectorAll('#ss-manager-list .ss-mgr-row')];
      return {
        open: !document.getElementById('ss-manager')?.classList.contains('hidden'),
        rows: rows.length,
        expected: unique.size,
        labels: rows.map((r) => r.querySelector('.ss-mgr-main b')?.textContent ?? ''),
        metas: rows.map((r) => r.querySelector('.ss-mgr-main span')?.textContent ?? ''),
        hasEdit: rows.every((r) => !!r.querySelector('[data-act="edit"]')),
        hasDelete: rows.every((r) => !!r.querySelector('[data-act="delete"]')),
      };
    })()`);
    try {
      fs.mkdirSync(path.join(ROOT, 'tests/output'), { recursive: true });
      const img = await win.webContents.capturePage();
      fs.writeFileSync(path.join(ROOT, 'tests/output/ship_manager.png'), img.toPNG());
    } catch { /* ignore */ }
    await js(`document.querySelector('#ss-manager-list .ss-mgr-row [data-act="edit"]')?.click()`);
    await sleep(2500);
    const editorWins = BrowserWindow.getAllWindows().filter((w) => w !== win && !w.isDestroyed());
    const editorOpened = editorWins.length > 0;
    for (const w of editorWins) w.close();
    const ok = opened && info.open && info.rows === info.expected && info.rows > 0
      && info.hasEdit && info.hasDelete && editorOpened;
    try {
      fs.mkdirSync(path.join(ROOT, 'tests/output'), { recursive: true });
      fs.writeFileSync(path.join(ROOT, 'tests/output/ship_manager_test.json'),
        JSON.stringify({ ok, opened, info, editorOpened }, null, 2));
    } catch { /* ignore */ }
    console.log('SHIPMANAGERTEST ' + JSON.stringify({ opened, ...info, editorOpened }));
    console.log(ok ? 'SHIPMANAGERTEST_OK' : 'SHIPMANAGERTEST_FAIL');
  } catch (e) {
    console.error('SHIPMANAGERTEST_FAIL', e?.stack || e);
  }
  app.exit(0);
}

// 行星贴地巡检：把飞船压到地球表面（离地 ~25 m），镜头沿地表看地形，连续截帧查闪烁
async function runPlanetFlickerTest(win) {
  const js = (code) => win.webContents.executeJavaScript(code);
  // PF_BODY=earth 可把钉船巡检切到地球（默认火星）；PF_DIR 指定落点方向（默认赤道 x+）
  const BODY = process.env.PF_BODY || 'mars';
  const DIR = (process.env.PF_DIR || '1,0,0').split(',').map(Number);
  // 注意：0 是合法值（贴地落定），不能用 || 兜底
  const ALT = process.env.PF_ALT !== undefined ? Number(process.env.PF_ALT) : 20;
  try {
    await sleep(3200);
    const setup = await js(`(() => {
      const f = window.__flight;
      f.docking.setPlayerDocked(null);
      const b = f.env.bodies.find((x) => x.key === '${BODY}');
      const norm = (v) => { const l = Math.hypot(...v); return v.map((x) => x / l); };
      const cross = (a, c) => [a[1] * c[2] - a[2] * c[1], a[2] * c[0] - a[0] * c[2], a[0] * c[1] - a[1] * c[0]];
      const dir = norm(${JSON.stringify(DIR)});
      const surf = f.env.surfaceRadiusOf(b, dir);
      const alt = f.env.restHeight + ${ALT};
      const p = [b.center[0] + dir[0] * (surf + alt), b.center[1] + dir[1] * (surf + alt), b.center[2] + dir[2] * (surf + alt)];
      f.env.p = p.slice();
      f.env.v = [0, 0, 0];
      f.env.autoVel = null;
      f.env.orbitHold = null;
      f.env.setImpulse(false, 0);
      f.env.setWarp(false);
      const V = f.camera.position.constructor;
      // 船头沿地表切线、机腹朝地（up=落点法线），镜头贴近地面看地形
      let fwd = cross([0, 1, 0], dir);
      if (Math.hypot(...fwd) < 1e-6) fwd = cross([1, 0, 0], dir);
      fwd = norm(fwd);
      f.controller.setAttitude(new V(...fwd), new V(...dir), 0);
      f.controller.position.set(f.env.p[0], f.env.p[1], f.env.p[2]);
      f.rig.distance = ${Number(process.env.PF_RIG) || 900};
      // 每 30 ms 把船钉在离地指定高度：否则重力会让它沉进地面。
      // 移动时绕"落点切向轴"旋转落点方向（Rodrigues），任意纬度都能贴地飞。
      const axis = norm(cross(dir, fwd));
      window.__pin = { b, theta: 0, alt: ${ALT}, speed: 0, center: b.center.slice(), R: b.R, dir, axis };
      window.__pinTick = () => {
        const q = window.__pin;
        const th = q.theta, c = Math.cos(th), s = Math.sin(th);
        const ax = cross(q.axis, q.dir);
        const d = q.dir.map((v, i) => v * c + ax[i] * s);
        const sr = f.env.surfaceRadiusOf(q.b, d);
        const r = sr + f.env.restHeight + q.alt;
        f.env.p = [q.center[0] + d[0] * r, q.center[1] + d[1] * r, q.center[2] + d[2] * r];
        f.env.v = [0, 0, 0];
        f.controller.position.set(f.env.p[0], f.env.p[1], f.env.p[2]);
      };
      window.__pinTimer = setInterval(window.__pinTick, 30);
      window.__pinTick();
      return {
        body: b.key,
        alt_m: +alt.toFixed(0),
        p: f.env.p.map((v) => +v.toFixed(0)),
        surfR: +surf.toFixed(0),
      };
    })()`);
    console.log('PLANETFLICKER_SETUP ' + JSON.stringify(setup));
    // 等区块流式稳定，再连续截帧观察贴图/LOD 是否闪烁
    await sleep(5000);
    fs.mkdirSync(path.join(ROOT, 'tests/output'), { recursive: true });
    for (let i = 0; i < 6; i++) {
      const img = await win.webContents.capturePage();
      fs.writeFileSync(
        path.join(ROOT, `tests/output/planet_surface_static_${String(i).padStart(2, '0')}.png`),
        img.toPNG(),
      );
      await sleep(300);
    }
    // 贴地缓慢前飞（60 m/s），检查运动时的贴图闪烁
    await js(`(() => { window.__pin.speed = 60; const f = window.__flight; const tick = () => {
      window.__pin.theta += (window.__pin.speed * 0.03) / window.__pin.R;
    }; window.__pinMoveTimer = setInterval(tick, 30); })()`);
    for (let i = 0; i < 8; i++) {
      const img = await win.webContents.capturePage();
      fs.writeFileSync(
        path.join(ROOT, `tests/output/planet_surface_move_${String(i).padStart(2, '0')}.png`),
        img.toPNG(),
      );
      await sleep(300);
    }
    await js(`(() => { clearInterval(window.__pinTimer); clearInterval(window.__pinMoveTimer); })()`);
    const stats = await js(`(() => {
      const f = window.__flight;
      const ps = window.__planetSystems?.get('${BODY}');
      const vis = ps ? [...ps.cache.values()].filter((m) => m.visible).length : null;
      return {
        alt_m: +f.env.altitude.toFixed(0),
        visibleChunks: vis,
        cache: ps?.cache?.size ?? null,
        base: ps?.baseKeys?.size ?? null,
        baseVisible: ps ? [...ps.baseKeys].filter((k) => ps.cache.get(k)?.visible).length : null,
        selected: ps?.selection?.size ?? null,
        level: ps?.maxLevel ?? null,
      };
    })()`);
    console.log('PLANETFLICKER ' + JSON.stringify({ setup, stats }));
    console.log('PLANETFLICKER_DONE');
  } catch (e) {
    console.error('PLANETFLICKER_FAIL', e?.stack || e);
  }
  app.exit(0);
}

// 抖动巡检：主权级在地球低空（能看到地球）持续滚转/俯仰，采样帧时间与姿态步进
async function runJitterTest(win) {
  const js = (code) => win.webContents.executeJavaScript(code);
  try {
    await sleep(3000);
    const setup = await js(`(() => {
      const f = window.__flight;
      const b = f.env.bodies.find((x) => x.key === 'earth');
      const R = b.R + 8000;
      f.docking.setPlayerDocked(null);
      f.env.p = [b.center[0] + R, b.center[1], b.center[2]];
      f.env.v = [0, 0, 0];
      f.env.autoVel = null;
      f.env.orbitHold = null;
      f.env.setImpulse(false, 0);
      f.env.setWarp(false);
      const V = f.camera.position.constructor;
      f.controller.setAttitude(new V(0, 0, 1), new V(1, 0, 0), 0);
      f.controller.position.set(f.env.p[0], f.env.p[1], f.env.p[2]);
      f.rig.distance = 900;
      const q0 = f.controller.quaternion;
      return {
        ship: f.playerDef.id,
        className: f.playerDef.classId,
        alt_m: 8000,
        mode: f.docking.mode,
        docked: !!f.docking.docked,
        cameraMode: f.getCameraMode(),
        bodyCenter: b.center.slice(0, 3),
        bodyR: b.R,
        p0: f.env.p.slice(0, 3).map((v) => +v.toFixed(0)),
        q0: [+q0.x.toFixed(4), +q0.y.toFixed(4), +q0.z.toFixed(4), +q0.w.toFixed(4)],
        alt0: +(Math.hypot(
          f.env.p[0] - b.center[0], f.env.p[1] - b.center[1], f.env.p[2] - b.center[2],
        ) - b.R).toFixed(0),
      };
    })()`);
    await sleep(800);
    const afterSetup = await js(`(() => {
      const f = window.__flight;
      const b = f.env.bodies.find((x) => x.key === 'earth');
      const q = f.controller.quaternion;
      return {
        alt_m: +(Math.hypot(
          f.env.p[0] - b.center[0], f.env.p[1] - b.center[1], f.env.p[2] - b.center[2],
        ) - b.R).toFixed(0),
        mode: f.docking.mode,
        docked: !!f.docking.docked,
        q: [+q.x.toFixed(4), +q.y.toFixed(4), +q.z.toFixed(4), +q.w.toFixed(4)],
      };
    })()`);
    console.log('JITTER_SETUP ' + JSON.stringify({ setup, afterSetup }));
    try {
      fs.mkdirSync(path.join(ROOT, 'tests/output'), { recursive: true });
      const img = await win.webContents.capturePage();
      fs.writeFileSync(path.join(ROOT, 'tests/output/jitter_sovereign_ground.png'), img.toPNG());
    } catch { /* ignore */ }

    const out = await js(`(async () => {
      const f = window.__flight;
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const qAng = (a, b) => 2 * Math.acos(Math.min(1, Math.abs(
        a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3])));
      const run = (ms) => new Promise((resolve) => {
        const times = [], rot = [], pos = [];
        let prevQ = null, prevP = null;
        const t0 = performance.now();
        const tick = (now) => {
          const q = f.controller.quaternion;
          const p = f.shipRoot.position;
          const qa = [q.x, q.y, q.z, q.w];
          const pa = [p.x, p.y, p.z];
          if (prevQ) {
            times.push(now - t0);
            rot.push(qAng(prevQ, qa));
            pos.push(Math.hypot(pa[0] - prevP[0], pa[1] - prevP[1], pa[2] - prevP[2]));
          }
          prevQ = qa;
          prevP = pa;
          if (now - t0 < ms) requestAnimationFrame(tick);
          else resolve({ times, rot, pos });
        };
        requestAnimationFrame(tick);
      });
      const mean = (a) => a.reduce((s, v) => s + v, 0) / Math.max(1, a.length);
      const pct = (a, p) => {
        const s = [...a].sort((x, y) => x - y);
        return s[Math.min(s.length - 1, Math.floor(s.length * p))] ?? 0;
      };
      const summarize = (raw, label, expectMove) => {
        const dt = raw.times.slice(1).map((t, i) => t - raw.times[i]);
        const rot = raw.rot;
        const pos = raw.pos;
        const zeroRot = rot.filter((v) => v < 1e-5).length;
        return {
          label,
          frames: raw.times.length,
          fps: +(1000 / mean(dt)).toFixed(1),
          avgMs: +mean(dt).toFixed(2),
          medianMs: +pct(dt, 0.5).toFixed(2),
          p95Ms: +pct(dt, 0.95).toFixed(2),
          maxMs: +Math.max(...dt).toFixed(2),
          over20: dt.filter((v) => v > 20).length,
          over33: dt.filter((v) => v > 33.4).length,
          rotMeanDeg: +(mean(rot) * 180 / Math.PI).toFixed(3),
          rotMaxDeg: +(Math.max(...rot) * 180 / Math.PI).toFixed(3),
          zeroRotFrames: expectMove ? zeroRot : null,
          zeroRotRatio: expectMove ? +(zeroRot / Math.max(1, rot.length)).toFixed(3) : null,
          posMax_m: +Math.max(...pos).toFixed(3),
          rotSample: rot.slice(0, 3).map((v) => (Number.isFinite(v) ? +v.toFixed(5) : String(v))),
          posSample: pos.slice(0, 3).map((v) => (Number.isFinite(v) ? +v.toFixed(3) : String(v))),
          rotEvery: rot.filter((_, i) => i % 50 === 0).map((v) => +v.toFixed(5)),
        };
      };

      // 1) 静止基线
      f.keys.rollLeft = false;
      f.keys.pitchDown = false;
      f.keys.yawLeft = false;
      const idle = summarize(await run(2500), 'idle', false);

      // 2) 持续操控：滚转 + 俯仰（窗口失焦会清空按键，定时重新按住以模拟持续操作）
      const holdKeys = () => { f.keys.rollLeft = true; f.keys.pitchDown = true; };
      holdKeys();
      const hold = setInterval(holdKeys, 100);
      const input = summarize(await run(8000), 'input', true);
      clearInterval(hold);
      f.keys.rollLeft = false;
      f.keys.pitchDown = false;

      const planets = {};
      for (const [k, p] of window.__planetSystems ?? []) {
        if (k !== 'earth') continue;
        planets[k] = {
          selMax: +p.perfSelMax.toFixed(1),
          drainMax: +p.perfDrainMax.toFixed(1),
          chunks: p.cache?.size ?? 0,
        };
      }
      return {
        idle, input, planets,
        cameraMode: f.getCameraMode(),
        keys: { ...f.keys },
        rates: { ...f.controller.rates },
        envTime: +f.env.time.toFixed(2),
        altAfter: +f.env.altitude.toFixed(0),
        groundContact: !!f.env.groundContact,
        perfLog: window.__perf.log(),
      };
    })()`);
    console.log('JITTERTEST ' + JSON.stringify({ setup, ...out }));
    try {
      fs.mkdirSync(path.join(ROOT, 'tests/output'), { recursive: true });
      fs.writeFileSync(path.join(ROOT, 'tests/output/jitter_test.json'), JSON.stringify({ setup, ...out }, null, 2));
    } catch { /* ignore */ }
    console.log('JITTERTEST_DONE');
  } catch (e) {
    console.error('JITTERTEST_FAIL', e?.stack || e);
  }
  app.exit(0);
}

async function createWindow() {
  const win = new BrowserWindow({
    width: RENDER_INTRO ? 1920 : 1440,
    height: RENDER_INTRO ? 1080 : 900,
    useContentSize: RENDER_INTRO,
    frame: !RENDER_INTRO,
    backgroundColor: '#05070d',
    acceptFirstMouse: true,   // 窗口不在前台时，第一次点击也要真的按到按钮
    show: RENDER_INTRO ? false : true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      offscreen: RENDER_INTRO,
      preload: path.join(ROOT, 'src/main/preload.cjs'),
    },
  });

  const logs = [];
  if (RENDER_INTRO) win.webContents.setAudioMuted(true);   // 离线逐帧渲染静音，避免后台放声
  // 排查"窗口被压到后面"：记录焦点/可见性变化
  win.on('focus', () => console.log('WIN_FOCUS ' + Date.now()));
  win.on('blur', () => console.log('WIN_BLUR ' + Date.now()));
  win.on('hide', () => console.log('WIN_HIDE'));
  win.on('minimize', () => console.log('WIN_MINIMIZE'));
  // 自检期间屏蔽物理鼠标（真实拖动/滚轮会污染相机指标）；webContents.sendInputEvent 注入的事件仍生效。
  if (SELFTEST || SHOTS || FLY || CAMTEST || SMAPSHOT || DOCKTEST || INTERCEPTTEST || PERFTEST || FLICKERTEST || NODRIFTTEST) win.setIgnoreMouseEvents(true);
  win.webContents.on('console-message', (_e, level, message) => {
    logs.push(message);
    console.log(`[renderer] ${message}`);
    if (message.startsWith('SHIP_READY')) {
      if (SELFTEST) runSelfTest(win, logs);
      else if (SHOTS) runShots(win);
      else if (WARPDEMO) runWarpDemo(win);
      else if (SOLARSHOTS) runSolarShots(win);
      else if (VIEW) runPlanetView(win);
      else if (FLY) runFly(win);
      else if (COMBATTEST) runCombatTest(win, logs);
      else if (DOCKTEST) runDockTest(win);
      else if (INTERCEPTTEST) runInterceptTest(win);
      else if (PERFTEST) runPerfTest(win);
      else if (FLICKERTEST) runFlickerTest(win);
      else if (NODRIFTTEST) runNoDriftTest(win);
      else if (CAMTEST) runCamTest(win);
      else if (STARTCLICK) runStartClick(win);
      else if (SMAPSHOT) runStarMapShot(win);
      else if (GALAXYFLIGHT) runGalaxyFlight(win);
      else if (MOVINGDOCKTEST) runMovingDockTest(win);
      else if (DOCKPORTTEST) runDockPortTest(win);
      else if (DOCKSTERNTEST) runDockSternTest(win);
      else if (JITTERTEST) runJitterTest(win);
      else if (PLANETFLICKERTEST) runPlanetFlickerTest(win);
      else if (NPCTEST) runNpcTest(win);
      else if (RENDER_INTRO) renderIntro(win);
      else if (SMOKE) captureAndExit(win, logs, message.slice('SHIP_READY '.length));
    }
    if (PHASERTEST && (message.startsWith('PHASER_REPORT') || message.startsWith('PHASER_FAIL'))) {
      app.exit(message.startsWith('PHASER_FAIL') ? 1 : 0);
    }
    // 贴地飞行巡检结束：报告已打印，直接退出
    if (HUGTEST && (message.startsWith('HUG_REPORT') || message.startsWith('HUG_FAIL'))) {
      app.exit(message.startsWith('HUG_FAIL') ? 1 : 0);
    }
  });

  win.webContents.on('render-process-gone', (_e, d) => {
    console.error('RENDER_GONE', JSON.stringify(d));
    if (SMOKE) app.exit(2);
  });
  win.webContents.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    console.error('DID_FAIL_LOAD', JSON.stringify({ code, desc, url, isMainFrame }));
  });
  win.webContents.on('preload-error', (_e, preloadPath, err) => {
    console.error('PRELOAD_ERROR', preloadPath, err?.stack || String(err));
  });

  // --planet=moon 选择星球（默认地球）
  const planetArg = (process.argv.find((a) => a.startsWith('--planet=')) || '').split('=')[1];
  const shipArg = (process.argv.find((a) => a.startsWith('--ship=')) || '').split('=')[1];
  const q = [];
  if (SMOKE || SHOTS || FLY || WARPDEMO || VIEW || SOLARSHOTS || COMBATTEST || SMAPSHOT || GALAXYFLIGHT || DOCKTEST || INTERCEPTTEST || PERFTEST || HUGTEST || FLICKERTEST || NODRIFTTEST || NPCTEST || MOVINGDOCKTEST || DOCKPORTTEST || DOCKSTERNTEST || JITTERTEST || PLANETFLICKERTEST || PHASERTEST) q.push('noinput=1');
  if (COMBATTEST) q.push('combattest=1');
  if (DOCKTEST || INTERCEPTTEST || PERFTEST || HUGTEST || FLICKERTEST || NODRIFTTEST || NPCTEST || MOVINGDOCKTEST || PHASERTEST) q.push('ship=enterprise-d');
  if (DOCKPORTTEST) q.push('ship=akira');
  if (DOCKSTERNTEST) q.push('ship=excelsior-orbit');
  if (JITTERTEST) q.push('ship=ncc-1701e');
  if (JITTERTEST) q.push('perf=1');
  if (PLANETFLICKERTEST) q.push('ship=ncc-1701e');
  if (CAMTEST) q.push('ship=enterprise-d');   // 跳过开始界面，但保留真实鼠标输入
  if (process.argv.includes('--nocloud')) q.push('nocloud=1');
  // --interior：开局直接进舰桥室内视角（截图/巡检用；需要该船已配置内饰）
  if (process.argv.includes('--interior')) q.push('interior=1');
  if (process.argv.includes('--starmap') || SMAPSHOT || INTERCEPTTEST) q.push('starmap=1');
  if (PERFTEST) q.push('perf=1');
  if (HUGTEST) q.push('perf=1', 'hugtest=1');
  if (PHASERTEST) q.push('phasertest=1');
  if (planetArg) q.push('planet=' + encodeURIComponent(planetArg));
  if (shipArg) q.push('ship=' + encodeURIComponent(shipArg));
  const campaignArg = (process.argv.find((a) => a.startsWith('--campaign=')) || '').split('=')[1];
  if (campaignArg) q.push('campaign=' + encodeURIComponent(campaignArg));
  // --cinematic=<脚本id>：启动后直接播放程序化影片（配合 --ship=<id> 可跳过开始界面直接进影片）
  const cinematicArg = (process.argv.find((a) => a.startsWith('--cinematic=')) || '').split('=')[1];
  if (cinematicArg) q.push('cinematic=' + encodeURIComponent(cinematicArg));
  await win.loadURL('app://bundle/src/renderer/index.html' + (q.length ? '?' + q.join('&') : ''));
  if (SMOKE) {
    // 兜底：90 s 未就绪则失败退出（附带页面诊断，方便云端排查）
    setTimeout(async () => {
      console.error('SMOKE_TIMEOUT');
      const dir = path.join(ROOT, 'tests/output');
      try { fs.mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
      try {
        const diag = await win.webContents.executeJavaScript(
          `JSON.stringify({ href: location.href, title: document.title, ready: document.readyState, text: (document.body && document.body.innerText || '').slice(0, 500), shipAPI: !!window.shipAPI, scripts: [...document.scripts].map(s => s.src).slice(0, 10) })`
        ).catch((e) => 'EXEC_FAIL ' + (e?.message || e));
        console.error('SMOKE_TIMEOUT_DIAG', diag);
        try {
          const img = await win.webContents.capturePage();
          fs.writeFileSync(path.join(dir, 'smoke_timeout.png'), img.toPNG());
        } catch { /* ignore */ }
        fs.writeFileSync(path.join(dir, 'smoke_log.txt'), logs.join('\n') + '\n---DIAG---\n' + diag + '\n');
      } catch (e) {
        console.error('SMOKE_TIMEOUT_DIAG_FAIL', e?.stack || e);
        try { fs.writeFileSync(path.join(dir, 'smoke_log.txt'), logs.join('\n')); } catch { /* ignore */ }
      }
      app.exit(3);
    }, 90000);
  }
  return win;
}

app.whenReady().then(async () => {
  ensureShipsDir();
  ensureMusicDir();
  serveAppProtocol();
  if (SCENE_EDITOR_TEST) {
    const win = await createSceneEditorWindow();
    await sleep(4500);
    const out = await win.webContents.executeJavaScript(`(() => {
      const q = (s) => document.querySelectorAll(s).length;
      const classes = q('.class-item');
      const instances = q('.inst-item');
      document.querySelector('.class-item')?.click();
      const classSelected = !!document.getElementById('btn-create');
      const nameInput = document.getElementById('f-new-name');
      if (nameInput) nameInput.value = 'NCC-4774656';
      document.getElementById('btn-create')?.click();
      const inspectorTitle = document.querySelector('.insp-title')?.textContent?.trim() ?? '';
      const hasName = !!document.getElementById('f-name');
      const customName = window.__sceneEditor?.state?.draft?.shortName ?? '';
      // 对接：选择空间站作为目标，再解除
      const dockSel = document.getElementById('f-dock-target');
      const dockTargetAvailable = !!dockSel
        && [...dockSel.options].some((o) => o.value === 'earth-space-dock');
      let dockedTo = null;
      if (dockTargetAvailable) {
        dockSel.value = 'earth-space-dock';
        dockSel.dispatchEvent(new Event('change', { bubbles: true }));
        dockedTo = window.__sceneEditor?.state?.draft?.dockedTo?.targetId ?? null;
        document.getElementById('btn-undock')?.click();
      }
      document.querySelector('.modes button[data-mode="patrol"]')?.click();
      const hasWaypoints = !!document.getElementById('btn-add-wp');
      const deleteBtn = document.getElementById('btn-delete-sel');
      const deleteEnabled = !!deleteBtn && !deleteBtn.disabled;
      deleteBtn?.click();
      const deleteWorked = !window.__sceneEditor?.state?.draft
        && !!document.getElementById('btn-create');
      const status = document.getElementById('status')?.textContent ?? '';
      return {
        classes, instances, classSelected, customName, inspectorTitle, hasName, dockTargetAvailable, dockedTo,
        hasWaypoints, deleteEnabled, deleteWorked, status,
        worldTag: document.getElementById('world-tag')?.textContent ?? '',
        canvas: [document.getElementById('view')?.width, document.getElementById('view')?.height],
        labels: q('.lbl'),
        cam: window.__sceneEditor ? {
          dist: window.__sceneEditor.cam.dist,
          target: window.__sceneEditor.cam.target.toArray().map((v) => +v.toFixed(1)),
        } : null,
      };
    })()`);
    console.log('SCENE_EDITOR_TEST ' + JSON.stringify(out));
    if (!SCENE_EDITOR_PERSIST_TEST) {
      await sleep(900);
      try {
        fs.mkdirSync(path.join(ROOT, 'tests/output'), { recursive: true });
        const img = await win.webContents.capturePage();
        fs.writeFileSync(path.join(ROOT, 'tests/output/scene_editor.png'), img.toPNG());
        // 再截一张「场景单位」列表：验证条目底部删除按钮
        await win.webContents.executeJavaScript(`document.getElementById('tab-instances')?.click()`);
        await sleep(400);
        const img2 = await win.webContents.capturePage();
        fs.writeFileSync(path.join(ROOT, 'tests/output/scene_editor_units.png'), img2.toPNG());
      } catch { /* ignore */ }
      app.exit(0);
      return;
    }
    const persist = await win.webContents.executeJavaScript(`(async () => {
      const api = window.shipAPI;
      const before = await api.loadScene();
      if (!before.ok) return { error: before.error };
      const original = before.instances;
      const testUnit = {
        id: 'zz-scene-test', classId: 'galaxy', name: '场景测试舰', shortName: '测试舰',
        role: 'enemy', placement: 'patrol',
        patrol: {
          waypoints_helio_m: [[0, 0, 0], [0.5 * 149597870700, 0, 0]],
          warpFactor: 0.5,
        },
      };
      const dockUnit = {
        id: 'zz-dock-test', classId: 'galaxy', name: '对接测试舰', shortName: '对接测试',
        role: 'friendly',
        dockedTo: { targetId: 'earth-space-dock', port: 1 },
      };
      const w1 = await api.saveScene({ instances: [...original, testUnit, dockUnit] });
      const mid = await api.loadScene();
      const added = mid.instances.find((s) => s.id === 'zz-scene-test');
      const docked = mid.instances.find((s) => s.id === 'zz-dock-test');
      const w2 = await api.saveScene({ instances: original });
      const after = await api.loadScene();
      return {
        save: w1.ok, midCount: mid.instances.length, added: !!added,
        addedPlacement: added?.placement,
        addedWaypoints: added?.patrol?.waypoints_helio_m?.length ?? 0,
        dockedTarget: docked?.dockedTo?.targetId ?? null,
        dockedPort: docked?.dockedTo?.port ?? null,
        restore: w2.ok, finalCount: after.instances.length,
        hasTest: after.instances.some((s) => s.id === 'zz-scene-test' || s.id === 'zz-dock-test'),
      };
    })()`);
    console.log('SCENE_EDITOR_PERSIST ' + JSON.stringify(persist));
    await sleep(900);
    try {
      fs.mkdirSync(path.join(ROOT, 'tests/output'), { recursive: true });
      const img = await win.webContents.capturePage();
      fs.writeFileSync(path.join(ROOT, 'tests/output/scene_editor.png'), img.toPNG());
    } catch { /* ignore */ }
    app.exit(0);
    return;
  }
  if (EDITOR_MODE) {
    const win = await createEditorWindow(EDITOR_CLASS_ARG);
    // 自动截图/自检期间屏蔽物理鼠标，避免真实点击污染页面状态；sendInputEvent 注入仍生效
    if (EDITOR_TEST || EDITOR_SHOT) win.setIgnoreMouseEvents(true);
    if (EDITOR_TEST) {
      await sleep(3500);
      const ready = `(() => document.getElementById('ed-status')?.textContent.includes('标记点单位米'))()`;
      for (let i = 0; i < 60; i++) {
        if (await win.webContents.executeJavaScript(ready)) break;
        await sleep(500);
      }
      await sleep(800);
      // 页面/交互自检：单页单功能、标记点放置、选中面板只在对应页出现
      const ui = await win.webContents.executeJavaScript(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const canvas = document.querySelector('#ed-view');
        const rect = canvas.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const click = () => canvas.dispatchEvent(new PointerEvent('pointerdown', { button: 0, clientX: cx, clientY: cy, bubbles: true }));
        const nav = (p) => document.querySelector('#ed-nav button[data-page="' + p + '"]').click();
        const pagesOn = () => document.querySelectorAll('#ed-right .page.on').length;
        const selVisible = () => !document.getElementById('sel-section').classList.contains('hidden');
        const propTitle = () => document.getElementById('prop-title').textContent;
        const cnt = (id) => Number(document.getElementById(id).textContent);
        const out = {};
        const w0 = cnt('warp-count');
        const t0 = cnt('torp-count');

        nav('ship'); await sleep(120);
        click(); await sleep(120);
        out.ship = { pagesOn: pagesOn(), sel: selVisible(), warp: cnt('warp-count') - w0, torp: cnt('torp-count') - t0 };

        nav('warp'); await sleep(120);
        click(); await sleep(150);
        out.warp = { pagesOn: pagesOn(), sel: selVisible(), title: propTitle(), added: cnt('warp-count') - w0 };

        nav('torpedo'); await sleep(120);
        click(); await sleep(150);
        out.torpedo = { pagesOn: pagesOn(), sel: selVisible(), title: propTitle(), added: cnt('torp-count') - t0 };

        nav('ring'); await sleep(120);
        click(); await sleep(150);
        out.ring = { pagesOn: pagesOn(), sel: selVisible(), title: propTitle(), warp: cnt('warp-count') - w0, torp: cnt('torp-count') - t0 };

        nav('shield'); await sleep(120);
        out.shield = { pagesOn: pagesOn(), sel: selVisible(), title: propTitle() };

        nav('phaser'); await sleep(120);
        out.phaser = { pagesOn: pagesOn(), sel: selVisible() };

        nav('dock'); await sleep(120);
        out.dock = { pagesOn: pagesOn(), sel: selVisible() };
        const d0 = cnt('dock-count');
        window.__shipEditor.addDockPort([0, 0, 260], [0, 0, 1], 8);
        await sleep(150);
        out.dockPlaced = {
          added: cnt('dock-count') - d0,
          list: document.querySelectorAll('#dock-list button').length,
          pagesOn: pagesOn(), sel: selVisible(),
        };
        document.querySelector('#dock-list button')?.click();
        await sleep(150);
        out.dockSelected = { sel: selVisible(), title: propTitle(), pagesOn: pagesOn() };

        const dBefore = cnt('dock-count');
        document.getElementById('ed-toggle-pick').click();
        await sleep(80);
        click(); await sleep(150);
        const dAfter = cnt('dock-count');
        out.helpers = {
          pickBlocked: dAfter === dBefore,
          pickText: document.getElementById('ed-toggle-pick').textContent,
        };
        document.getElementById('ed-toggle-pick').click();
        await sleep(80);
        document.getElementById('ed-toggle-light').click();
        await sleep(80);
        out.helpers.lightText = document.getElementById('ed-toggle-light').textContent;
        out.helpers.lightOn = document.getElementById('ed-toggle-light').classList.contains('on');
        document.getElementById('ed-toggle-light').click();
        await sleep(80);

        nav('torpedoParams'); await sleep(120);
        out.torpedoParams = { pagesOn: pagesOn(), sel: selVisible() };

        nav('audio'); await sleep(120);
        out.audio = { pagesOn: pagesOn(), sel: selVisible(), rows: document.querySelectorAll('#audio-fields .audio-row').length };

        // 舰桥内饰页：入口 / 相机微调 / 隐藏舰体 / 实时预览开关
        nav('interior'); await sleep(200);
        out.interior = {
          pagesOn: pagesOn(),
          sel: selVisible(),
          modelText: document.getElementById('it-model').textContent,
          camRows: document.querySelectorAll('#it-cam-fields .prop-row').length,
          enableText: document.getElementById('it-enable').textContent,
        };
        const cam0 = JSON.parse(JSON.stringify(window.__shipEditor.def.interior.camera.position));
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', bubbles: true }));
        await sleep(100);
        const cam1 = window.__shipEditor.def.interior.camera.position.slice();
        out.interior.nudge = { fwd: +(cam1[2] - cam0[2]).toFixed(3), down: +(cam1[1] - cam0[1]).toFixed(3) };
        window.__shipEditor.def.interior.camera.position = cam0;
        document.getElementById('it-hide-hull').click();
        await sleep(80);
        const hullHidden = !window.__shipEditor.modelGroup.visible;
        document.getElementById('it-hide-hull').click();
        await sleep(80);
        // 挖空开启时舰体是“被挖空结果替换”，隐藏开关关掉也不该直接露出原舰体
        out.interior.hideHull = {
          hidden: hullHidden,
          label: document.getElementById('it-hide-hull').textContent,
        };
        document.getElementById('it-preview').click();
        await sleep(150);
        out.interior.preview = {
          open: !document.getElementById('ed-preview').classList.contains('hidden'),
          rect: (() => { const b = document.getElementById('pv-body').getBoundingClientRect(); return [Math.round(b.width), Math.round(b.height)]; })(),
        };
        document.getElementById('it-preview').click();
        await sleep(80);
        out.interior.previewClosed = document.getElementById('ed-preview').classList.contains('hidden');

        nav('ship'); await sleep(120);
        out.backToShip = { pagesOn: pagesOn(), sel: selVisible() };

        // 新页面：脉冲炮发射口对 / 相位发射点
        nav('pulseParams'); await sleep(150);
        const pc0 = cnt('pulse-count');
        document.getElementById('pulse-add').click();
        await sleep(150);
        const pc1 = cnt('pulse-count');
        const sp = document.getElementById('pulse-spacing');
        sp.value = '120';
        sp.dispatchEvent(new Event('change', { bubbles: true }));
        await sleep(120);
        out.pulse = {
          pagesOn: pagesOn(), added: pc1 - pc0,
          spacing: window.__shipEditor.def.pulse.spacing_m,
          selectedTitle: propTitle(), sel: selVisible(),
        };

        nav('ring'); await sleep(150);
        const em0 = cnt('emitter-count-label');
        const pm = document.getElementById('phaser-mode');
        pm.value = 'points';
        pm.dispatchEvent(new Event('change', { bubbles: true }));
        await sleep(100);
        document.getElementById('emitter-count').value = '3';
        document.getElementById('emitter-gen').click();
        await sleep(150);
        out.emitter = {
          added: cnt('emitter-count-label') - em0,
          mode: window.__shipEditor.def.phaser.emitter_mode,
          toolsShown: !document.getElementById('emitter-tools').classList.contains('hidden'),
          pagesOn: pagesOn(),
        };

        nav('shield'); await sleep(120);
        document.getElementById('shield-hp').value = '2500';
        document.getElementById('shield-hp').dispatchEvent(new Event('change', { bubbles: true }));
        await sleep(80);
        nav('ship'); await sleep(80);
        document.getElementById('hull-hp').value = '8000';
        document.getElementById('hull-hp').dispatchEvent(new Event('change', { bubbles: true }));
        await sleep(80);
        out.health = {
          shield: window.__shipEditor.def.health.shield,
          hull: window.__shipEditor.def.health.hull,
        };
        return out;
      })()`);
      console.log('EDITOR_UI ' + JSON.stringify(ui));
      const out = await win.webContents.executeJavaScript(`(async () => {
        const api = window.shipAPI;
        const before = await api.listShips();
        // yamato 只在部分世界里存在：没有这个实例就跳过实例覆盖这一段（不影响其余检查）
        const y = before.ships.find((s) => s.id === 'yamato');
        const e0 = before.ships.find((s) => s.id === 'enterprise-d');
        const origOv = y?.overrides ? JSON.parse(JSON.stringify(y.overrides)) : null;
        const inst = y ? {
          id: y.id, classId: y.classId, name: y.name, shortName: y.shortName,
          aliases: y.aliases, role: y.role, playable: y.playable, orbit: y.orbit,
          overrides: { phaser: { reload_s: 4.25 }, torpedo: { magazine: 3 } },
        } : null;
        const save = inst ? await api.saveInstance(inst) : { ok: false, skipped: true };
        const after = await api.listShips();
        const e = after.ships.find((s) => s.id === 'enterprise-d');
        const y2 = after.ships.find((s) => s.id === 'yamato');
        if (inst) await api.saveInstance({ ...inst, overrides: origOv });
        const cls = await api.readClass('galaxy');
        const clsSave = await api.saveClass({ classId: 'galaxy', classDef: cls.classDef });
        // 二进制模型导入（FBX/OBJ/STL 在编辑器里转成 GLB 后走这条通道）
        const binIn = await api.readFile(${JSON.stringify(path.join(SHIPS_DIR, 'galaxy', 'galaxy_class_fixed.glb'))});
        const binDef = { ...cls.classDef, classId: 'zz-import-test', id: 'zz-import-test', name: 'Import Test', model: 'model.glb' };
        const binSave = await api.saveClass({ classId: 'zz-import-test', classDef: binDef, modelBinary: binIn.data, modelName: 'model.glb' });
        const binOut = await api.readFile(${JSON.stringify(path.join(SHIPS_DIR, 'zz-import-test', 'model.glb'))});
        // 舰桥内饰落盘：interiorBinary 写进类文件夹并记到 interior.model
        const intSave = await api.saveClass({
          classId: 'zz-interior-test',
          classDef: {
            ...cls.classDef, classId: 'zz-interior-test', id: 'zz-interior-test', name: 'Interior Test',
            interior: {
              configured: true, model: '', position: [0, 35, 160], rotation_deg: [0, 0, 0], scale: 1,
              camera: { position: [0, 0.6, -4], yaw_deg: 0, pitch_deg: 0 },
              carve: { enabled: true, forward_m: 400, padding_m: 0.6 },
            },
          },
          modelBinary: binIn.data, modelName: 'model.glb',
          interiorBinary: binIn.data, interiorName: 'interior.glb',
        });
        const intOut = await api.readFile(${JSON.stringify(path.join(SHIPS_DIR, 'zz-interior-test', 'interior.glb'))});
        return {
          saveOk: save.ok,
          saveSkipped: !!save.skipped,
          enterpriseBefore: e0?.phaser?.reload_s,
          enterpriseAfter: e?.phaser?.reload_s,
          yamatoReload: y2?.phaser?.reload_s ?? null,
          yamatoMag: y2?.torpedo?.magazine ?? null,
          enterpriseMag: e?.torpedo?.magazine,
          classSaveOk: clsSave.ok,
          classRingRadius: clsSave.classDef?.phaser?.ring?.radius_m,
          classNacelles: clsSave.classDef?.warp?.nacelles?.length,
          classModel: clsSave.classDef?.model,
          interiorSaved: clsSave.classDef?.interior?.model ?? null,
          interiorSave: {
            ok: intSave.ok,
            model: intSave.classDef?.interior?.model ?? null,
            configured: intSave.classDef?.interior?.configured ?? null,
            forward: intSave.classDef?.interior?.carve?.forward_m ?? null,
            camera: intSave.classDef?.interior?.camera?.position ?? null,
            bytes: intOut.data?.byteLength ?? intOut.data?.length ?? 0,
          },
          importBinary: {
            readBytes: binIn.data?.byteLength ?? binIn.data?.length ?? 0,
            save: binSave.ok,
            writeBytes: binOut.data?.byteLength ?? binOut.data?.length ?? 0,
            model: binSave.classDef?.model,
          },
        };
      })()`);
      console.log('EDITOR_TEST ' + JSON.stringify(out));
      try { fs.rmSync(path.join(SHIPS_DIR, 'zz-import-test'), { recursive: true, force: true }); } catch { /* ignore */ }
      try { fs.rmSync(path.join(SHIPS_DIR, 'zz-interior-test'), { recursive: true, force: true }); } catch { /* ignore */ }

      // 附加模型（机库等）：导入 → 变换 → 保存落盘 → 重新打开 → 游戏侧加载路径 → 删除清理
      const attachSrcPath = path.join(SHIPS_DIR, 'type6', 'star_trek_-_type_6_shuttle.glb');
      const attachOut = await win.webContents.executeJavaScript(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const api = window.shipAPI;
        const ed = window.__shipEditor;
        const out = {};
        const cls = await api.readClass('Defiant');
        const modelBytes = await api.readFile(${JSON.stringify(path.join(SHIPS_DIR, 'Defiant', 'star_trek_defiant_class.glb'))});
        const tmpDef = { ...cls.classDef, classId: 'zz-attach-test', id: 'zz-attach-test', name: 'Attach Test', model: 'model.glb', attachments: [] };
        const created = await api.saveClass({ classId: 'zz-attach-test', classDef: tmpDef, modelBinary: modelBytes.data, modelName: 'model.glb' });
        out.created = !!created.ok;
        await ed.openClassById('zz-attach-test');
        await sleep(400);
        document.querySelector('#ed-nav button[data-page="attach"]').click();
        await sleep(200);
        out.page = {
          on: document.querySelector('#ed-right .page.on')?.dataset.page ?? null,
          pagesOn: document.querySelectorAll('#ed-right .page.on').length,
          count0: document.getElementById('at-count').textContent,
          pickBtn: !!document.getElementById('at-pick'),
        };
        await ed.importAttachmentWithPath(${JSON.stringify(attachSrcPath)});
        await sleep(300);
        const a0 = ed.def.attachments[0];
        out.import = {
          added: ed.def.attachments.length,
          listChips: document.querySelectorAll('#at-list button').length,
          count: document.getElementById('at-count').textContent,
          groupChildren: ed.attachGroup?.children?.length ?? 0,
          loaded: ed.attachList.filter(Boolean).length,
          initialScale: a0?.scale?.[0],
          initialPos: a0?.position,
          selTitle: document.getElementById('prop-title').textContent,
          selShown: !document.getElementById('sel-section').classList.contains('hidden'),
          propInputs: document.getElementById('prop-body').querySelectorAll('input').length,
        };
        ed.setAttachmentTransform(0, { position: [12, 24, -36], rotation_deg: [0, 90, 0], scale: [2, 2, 2] });
        await sleep(120);
        const g = ed.attachList[0];
        out.transform = {
          groupPos: g.position.toArray().map((v) => +v.toFixed(3)),
          groupRotYDeg: +(g.rotation.y * 180 / Math.PI).toFixed(2),
          groupScale: g.scale.toArray().map((v) => +v.toFixed(3)),
        };
        await ed.saveNow();
        await sleep(700);
        const saved = await api.readClass('zz-attach-test');
        const sa = saved.classDef.attachments?.[0];
        out.saved = {
          count: saved.classDef.attachments?.length ?? 0,
          name: sa?.name, model: sa?.model,
          position: sa?.position, rotation: sa?.rotation_deg, scale: sa?.scale,
        };
        const attFilePath = ${JSON.stringify(SHIPS_DIR)} + '/zz-attach-test/' + (sa?.model ?? 'x');
        const fileOnDisk = await api.readFile(attFilePath);
        out.saved.fileOk = !!fileOnDisk.ok;
        out.saved.fileBytes = fileOnDisk.data?.byteLength ?? fileOnDisk.data?.length ?? 0;
        await ed.openClassById('zz-attach-test');
        await sleep(500);
        document.querySelector('#ed-nav button[data-page="attach"]').click();
        await sleep(250);
        const g2 = ed.attachList[0];
        out.reload = {
          groupChildren: ed.attachGroup?.children?.length ?? 0,
          pos: g2 ? g2.position.toArray().map((v) => +v.toFixed(3)) : null,
          rotY: g2 ? +(g2.rotation.y * 180 / Math.PI).toFixed(2) : null,
          scale: g2 ? g2.scale.toArray().map((v) => +v.toFixed(3)) : null,
        };
        // 游戏侧加载路径（与 loadShip 内部同一函数）
        const mod = await import('app://bundle/src/renderer/ship/shipModel.js');
        const T = await import('three');
        const sdef = (await api.readClass('zz-attach-test')).classDef;
        const rootA = await mod.loadShipAttachments(sdef);
        rootA?.updateMatrixWorld(true);
        const holder = rootA?.children?.[0];
        const box = holder ? new T.Box3().setFromObject(holder) : null;
        out.game = {
          rootName: rootA?.name ?? null,
          holders: rootA?.children?.length ?? 0,
          holderName: holder?.name ?? null,
          holderPos: holder ? holder.position.toArray().map((v) => +v.toFixed(3)) : null,
          boxCenter: box ? box.getCenter(new T.Vector3()).toArray().map((v) => +v.toFixed(1)) : null,
          boxSize: box ? box.getSize(new T.Vector3()).toArray().map((v) => +v.toFixed(1)) : null,
        };
        const loaded = await mod.loadShip('app://bundle/ships/zz-attach-test/model.glb', null, sdef, { debug: false });
        const inShip = loaded.group.getObjectByName('shipAttachments');
        out.game.inLoadShip = !!inShip;
        out.game.inLoadShipChildren = inShip?.children?.length ?? 0;
        // 删除 → 保存：字段清空、磁盘文件被清理
        document.getElementById('at-list')?.querySelector('button')?.click();
        await sleep(120);
        const delBtn = [...document.querySelectorAll('#prop-body button')].find((b) => b.classList.contains('danger'));
        delBtn?.click();
        await sleep(300);
        out.remove = { count: ed.def.attachments.length, listChips: document.querySelectorAll('#at-list button').length };
        await ed.saveNow();
        await sleep(600);
        const saved2 = await api.readClass('zz-attach-test');
        out.remove.savedCount = saved2.classDef.attachments?.length ?? 0;
        out.remove.filePruned = !(await api.readFile(attFilePath)).ok;
        return out;
      })()`);
      console.log('EDITOR_ATTACH ' + JSON.stringify(attachOut));
      try { fs.rmSync(path.join(SHIPS_DIR, 'zz-attach-test'), { recursive: true, force: true }); } catch { /* ignore */ }
      app.exit(0);
      return;
    }
    if (EDITOR_SHOT) {
      await sleep(16000);
      const out = path.join(ROOT, 'tests/output');
      fs.mkdirSync(out, { recursive: true });
      const grab = async (name) => {
        // 窗口被切到后台时合成器会停更，截出来是旧帧：截图前先抬到前台并给一帧时间
        win.setAlwaysOnTop(true);
        win.show();
        win.focus();
        await sleep(600);
        const img = await win.webContents.capturePage();
        fs.writeFileSync(path.join(out, `${name}.png`), img.toPNG());
      };
      await grab('editor');
      // 舰桥内饰页：先等内饰模型加载完，再切页（切页会重算挖空），然后截“摆放 + 挖空”
      for (let i = 0; i < 40; i++) {
        const ok = await win.webContents.executeJavaScript('!!window.__shipEditor?.interiorGroup');
        if (ok) break;
        await sleep(500);
      }
      await win.webContents.executeJavaScript(
        `document.querySelector('#ed-nav button[data-page="interior"]')?.click()`,
      );
      console.log('INTERIOR_SHOT_PROBE ' + JSON.stringify(await win.webContents.executeJavaScript(
        `(() => ({
          page: window.__shipEditor.openInteriorPage(),
          def: !!window.__shipEditor.def,
          model: window.__shipEditor.def?.interior?.model ?? null,
          pagesOn: document.querySelectorAll('#ed-right .page.on').length,
          hasBtn: !!document.querySelector('#ed-nav button[data-page="interior"]'),
        }))()`,
      )));
      await sleep(3000);
      await grab('editor_interior_page');
      await win.webContents.executeJavaScript(
        `document.getElementById('it-preview')?.click()`,
      );
      await sleep(1500);
      await grab('editor_interior_preview');
      await win.webContents.executeJavaScript(
        `document.getElementById('it-preview')?.click()`,
      );
      await sleep(400);
      for (const page of ['instance', 'warp', 'ring', 'torpedo', 'shield', 'phaser', 'torpedoParams', 'audio', 'dock', 'interior', 'attach']) {
        await win.webContents.executeJavaScript(
          `document.querySelector('#ed-nav button[data-page="${page}"]').click()`,
        );
        await sleep(700);
        await grab(`editor_${page}`);
      }
      console.log('EDITOR_SHOT_OK');
      app.exit(0);
    }
    return;
  }
  await createWindow();
  if (WORLDSTEST) { await runWorldsTest(BrowserWindow.getAllWindows()[0]); return; }
  if (SHIPMANAGERTEST) { await runShipManagerTest(BrowserWindow.getAllWindows()[0]); return; }
  if (STARTCLICK) runStartClick(BrowserWindow.getAllWindows()[0]);
  if (START_SHOT) {
    await sleep(5000);
    const win = BrowserWindow.getAllWindows()[0];
    const img = await win.webContents.capturePage();
    fs.mkdirSync(path.join(ROOT, 'tests/output'), { recursive: true });
    fs.writeFileSync(path.join(ROOT, 'tests/output/start_screen.png'), img.toPNG());
    console.log('START_SHOT_OK');
    app.exit(0);
  }
  app.on('activate', () => {
    const wins = BrowserWindow.getAllWindows();
    if (!wins.length) { createWindow(); return; }
    raiseWindow(wins.find((w) => w.isVisible()) ?? wins[0]);
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' || SMOKE) app.quit();
});
