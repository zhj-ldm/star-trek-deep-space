// 星系注册表：运行时读取 assets/galaxies 下的 JSON，不再硬编码星系。
//
//   assets/galaxies/<大星系>/galaxy.json          大星系标识（银盘半径、太阳离银心距离、象限）
//   assets/galaxies/<大星系>/<小星系>/system.json  小星系：所在大星系、象限、坐标、主星、行星
//
// 新增星系只要把文件夹拷进对应大星系目录（贴图放 assets/galaxy/<星系>/<行星>/），
// 重启后星图与飞行场景里就有，无需改代码。
//
// 主进程直接扫盘；渲染进程由 preload 同步注入（window.galaxyAPI.registrySync()）；
// Web Worker（地形/建造等）没有 window、也没有 preload，走 app 协议的注册表 JSON。
import { buildRegistry } from './galaxyLoader.js';

const ASSET_SUBDIR = 'assets/galaxies';
const REGISTRY_URL = 'app://bundle/__galaxy_registry.json';
// Worker 里同样没有 window，所以还要靠 self 区分（worker 有 self，Node 没有）
const IS_NODE = typeof process !== 'undefined' && typeof process.versions?.node === 'string'
  && typeof window === 'undefined' && typeof self === 'undefined';

async function scanDisk() {
  const [fs, path, url] = await Promise.all([
    import('node:fs'),
    import('node:path'),
    import('node:url'),
  ]);
  const root = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '../../..');
  const base = path.join(root, ASSET_SUBDIR);
  const galaxies = [];
  const systems = [];
  const readJson = (file) => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf-8'));
    } catch (err) {
      console.warn('[galaxy] 读取失败，已跳过：', file, err.message);
      return null;
    }
  };
  const subDirs = (dir) => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch {
      return [];
    }
  };

  for (const galDir of subDirs(base)) {
    const galPath = path.join(base, galDir.name, 'galaxy.json');
    const raw = readJson(galPath);
    if (!raw) continue;
    raw.id = raw.id || galDir.name;
    galaxies.push(raw);
    for (const sysDir of subDirs(path.join(base, galDir.name))) {
      const sysPath = path.join(base, galDir.name, sysDir.name, 'system.json');
      if (!fs.existsSync(sysPath)) continue;
      const sys = readJson(sysPath);
      if (!sys) continue;
      sys.id = sys.id || sysDir.name;
      sys.galaxy = sys.galaxy || raw.id;
      systems.push(sys);
    }
  }
  console.log(`[galaxy] ${galaxies.length} 个大星系 / ${systems.length} 个星系`);
  return buildRegistry(galaxies, systems);
}

function fromPreload() {
  const raw = globalThis.galaxyAPI?.registrySync?.();
  if (raw) return raw;
  return null;
}

// Worker：主进程把同一份注册表挂在 app 协议上，这里取过来（模块顶层 await 阻塞到拿到为止）
async function fromAppProtocol() {
  try {
    const res = await fetch(REGISTRY_URL);
    if (res.ok) return await res.json();
    console.warn('[galaxy] 注册表读取失败：', res.status);
  } catch (err) {
    console.warn('[galaxy] 注册表读取失败：', err.message);
  }
  return { galaxies: [], systems: [] };
}

const EMPTY = { galaxies: [], systems: [] };

export const GALAXY_REGISTRY = IS_NODE
  ? await scanDisk()
  : (typeof window !== 'undefined'
    ? (fromPreload() ?? EMPTY)
    : await fromAppProtocol());
export const GALAXY_GALAXIES = GALAXY_REGISTRY.galaxies;
export const GALAXY_SYSTEMS = GALAXY_REGISTRY.systems;