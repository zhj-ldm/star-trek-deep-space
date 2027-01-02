// 开始界面：读取 ships/ 目录中的飞船，选择一艘进入游戏
import { normalizeShipDef, mergeShipInstance } from '../shared/ship/shipConfig.js';
import { placementOf, defaultOrbitKm, nearestBodyKeyHelio } from '../shared/scenario/scenario.js';
import { SOLAR_BY_KEY } from '../shared/solar/solarBodies.js';
import { GALAXY_PROFILES } from '../shared/galaxy/galaxyProfiles.js';
import { L, isEn, onLangChange, toggleLang } from '../shared/i18n.js';
import { readTerrainEnabled, writeTerrainEnabled, setTerrainEnabled } from '../shared/planet/terrain.js';
import { CONFIG } from '../shared/config.js';
import { CINEMATIC_SCRIPTS } from './cinematics/scripts/index.js';
import { normalizeCampaignEntry, isClassDenied, findForcedPlayerDef } from '../shared/campaign/campaignEntry.js';

// 阵营名做成中英两套，使用时再按当前语言取（切换语言后重渲染即生效）
const FACTION_LABEL = {
  federation: ['星际联邦', 'United Federation of Planets'],
  klingon: ['克林贡帝国', 'Klingon Empire'],
  romulan: ['罗穆兰星际帝国', 'Romulan Star Empire'],
};
const factionLabel = (k) => (FACTION_LABEL[k] ? L(FACTION_LABEL[k][0], FACTION_LABEL[k][1]) : k);
const planetName = (key) => {
  const solar = SOLAR_BY_KEY[key];
  if (solar?.name) return solar.name.split(' ')[0];
  const gx = GALAXY_PROFILES[key];
  const raw = gx?.solar?.name ?? gx?.name ?? String(key ?? L('地球', 'Earth'));
  return String(raw).replace(/（.*?）/g, '').trim();
};

/** 飞船所在星系 / 星球（星图同款口径：太阳系 or 六星系主星系统） */
function locationInfo(def, byId) {
  const bodyKey = placementPlanet(def, byId);
  const solar = SOLAR_BY_KEY[bodyKey];
  const gx = GALAXY_PROFILES[bodyKey];
  const dockTarget = def.dockedTo ? byId?.get(def.dockedTo.targetId) : null;
  const dockName = def.dockedTo
    ? (dockTarget?.shortName ?? dockTarget?.name ?? def.dockedTo.targetId ?? '')
    : '';
  const common = {
    bodyKey,
    planetName: planetName(bodyKey),
    docked: !!def.dockedTo,
    dockName,
    dockTargetId: def.dockedTo?.targetId ?? '',
  };
  if (gx && !solar) {
    const g = gx.galaxy || {};
    return {
      ...common,
      systemKey: `gx:${g.systemId || 'unknown'}`,
      systemName: g.systemName || g.systemId || L('深空星系', 'Deep Space'),
    };
  }
  return {
    ...common,
    systemKey: 'sol',
    systemName: L('太阳系', 'Sol System'),
  };
}

/** 是否已在场景编辑器里部署（有轨道/定点/巡逻/停靠才算） */
export function isDeployedDef(def) {
  return !!(def?.dockedTo || def?.orbit || def?.fixed || def?.patrol);
}

/** 该飞船部署在哪颗星球：轨道/星球旁定点直接用 bodyKey，深空/巡逻按最近星球算 */
function placementPlanet(def, byId, depth = 0) {
  if (depth > 4) return 'earth';
  if (def.dockedTo) {
    const t = byId?.get(def.dockedTo.targetId);
    return t ? placementPlanet(t, byId, depth + 1) : 'earth';
  }
  const p = placementOf(def);
  if (p === 'patrol') {
    const wp = def.patrol?.waypoints_helio_m?.[0];
    return wp ? nearestBodyKeyHelio(wp) : 'earth';
  }
  if (p === 'fixed') {
    if (def.fixed?.bodyKey) return def.fixed.bodyKey;
    const pos = def.fixed?.position_helio_m;
    return pos ? nearestBodyKeyHelio(pos) : 'earth';
  }
  return def.orbit?.bodyKey ?? 'earth';
}

function placementText(def, byId) {
  const explicit = !!(def.dockedTo || def.orbit || def.fixed || def.patrol);
  if (!explicit) return L('地球 · 地面起飞（未部署到场景）', 'Earth · surface launch (not deployed)');
  const p = placementOf(def);
  const planet = planetName(placementPlanet(def, byId));
  if (def.dockedTo) {
    const t = byId?.get(def.dockedTo.targetId);
    return L(`${planet} · 停靠 ${t?.shortName ?? t?.name ?? def.dockedTo.targetId}`,
      `${planet} · Docked at ${t?.shortName ?? t?.name ?? def.dockedTo.targetId}`);
  }
  if (p === 'patrol') return L(`${planet}附近 · 曲速巡逻`, `Near ${planet} · Warp patrol`);
  if (p === 'fixed') {
    return def.fixed?.bodyKey
      ? L(`${planet}附近 · 定点`, `Near ${planet} · Fixed point`)
      : L(`深空定点 · 最近 ${planet}`, `Deep space · Nearest ${planet}`);
  }
  const key = def.orbit?.bodyKey ?? 'earth';
  const alt = Math.round((def.orbit?.alt_m ?? defaultOrbitKm(key) * 1000) / 1000);
  if (def.orbit?.aboveStart) return L(`${planet}上方定点 · ${alt} km`, `Above ${planet} · ${alt} km`);
  const dir = def.orbit?.direction === 'retrograde'
    ? L('逆向', 'retrograde') : L('正向', 'prograde');
  return L(`${planet}轨道 · ${alt} km · ${dir}`, `${planet} orbit · ${alt} km · ${dir}`);
}

/** 读取飞船列表：Electron 下走 IPC（能扫描目录），浏览器下走 manifest */
export async function loadShipCatalog() {
  try {
    if (window.shipAPI?.listShips) {
      const r = await window.shipAPI.listShips();
      if (r?.ok && Array.isArray(r.ships) && r.ships.length) {
        return r.ships.map((d) => {
          const out = normalizeShipDef(d);
          if (d?.runtime && typeof d.runtime === 'object') out.runtime = d.runtime;
          return out;
        });
      }
    }
  } catch (e) {
    console.warn('SHIP_LIST_IPC_FAIL ' + (e?.message || e));
  }
  try {
    const idx = await fetch('app://bundle/ships/index.json').then((r) => r.json());
    const classes = new Map();
    const defs = [];
    for (const inst of (idx.ships || [])) {
      const item = typeof inst === 'string' ? { id: inst, classId: inst } : inst;
      const classId = item.classId || item.id;
      try {
        if (!classes.has(classId)) {
          classes.set(classId, await fetch(`app://bundle/ships/${encodeURIComponent(classId)}/ship.json`).then((r) => r.json()));
        }
        defs.push(mergeShipInstance(classes.get(classId), item));
      } catch (e) {
        console.warn('SHIP_JSON_FAIL ' + classId + ' :: ' + (e?.message || e));
      }
    }
    return defs;
  } catch (e) {
    console.warn('SHIP_MANIFEST_FAIL ' + (e?.message || e));
    return [];
  }
}

function cardHtml(def, loc) {
  const name = def.shortName ?? def.name ?? def.id;
  const docked = !!def.dockedTo;
  const dockText = docked
    ? L(`对接 ${loc.dockName || '—'}`, `Dock ${loc.dockName || '—'}`)
    : L('未对接', 'Free');
  const dockTitle = docked
    ? L(`已对接：${loc.dockName || loc.dockTargetId || '—'}`, `Docked at ${loc.dockName || loc.dockTargetId || '—'}`)
    : L('未对接', 'Not docked');
  return `
    <span class="ss-card-top">
      <span class="ss-name">${name}</span>
      <span class="ss-class">${def.class ?? def.classId ?? ''}</span>
    </span>
    <span class="ss-card-meta">
      <span class="ss-place">${loc.systemName} · ${loc.planetName}</span>
      <span class="ss-dock${docked ? ' on' : ''}" title="${dockTitle}">${dockText}</span>
    </span>
  `;
}

/**
 * 显示开始界面。返回选中的飞船配置。
 * auto：测试/命令行跳过的自动选择（传 id 或 true）。
 */
export function presentStartScreen(defs, { auto = null, campaign = null, preferredId = '' } = {}) {
  // 不再按“角色”筛选：每一艘飞船都可以驾驶，也不再限定为友军/敌军
  return new Promise((resolve) => {
    const root = document.getElementById('start-screen');
    const list = document.getElementById('ss-list');
    const searchInput = document.getElementById('ss-search');
    const countEl = document.getElementById('ss-count');
    const hint = document.getElementById('ss-hint');
    const startBtn = document.getElementById('ss-start');
    const editBtn = document.getElementById('ss-edit');
    const deleteBtn = document.getElementById('ss-delete');
    const newShipBtn = document.getElementById('ss-new-ship');
    const sceneEditorBtn = document.getElementById('ss-scene-editor');
    const openShipsBtn = document.getElementById('ss-open-ships');
    const refreshBtn = document.getElementById('ss-refresh');
    // 世界（场景）选择
    const worldSelect = document.getElementById('ss-world-select');
    const worldNewBtn = document.getElementById('ss-world-new');
    const worldRenameBtn = document.getElementById('ss-world-rename');
    const worldCreate = document.getElementById('ss-world-create');
    const worldNameInput = document.getElementById('ss-world-name');
    const worldBlankBtn = document.getElementById('ss-world-blank');
    const worldCopyBtn = document.getElementById('ss-world-copy');
    const worldNameSaveBtn = document.getElementById('ss-world-name-save');
    const worldCancelBtn = document.getElementById('ss-world-cancel');
    const worldApi = !!(window.shipAPI?.worldsList && window.shipAPI?.worldsCreate
      && window.shipAPI?.worldsActivate && window.shipAPI?.worldsRename);
    // 主界面选项卡：星舰（原主界面）/ 战役（独立选项卡）
    const tabMainBtn = document.getElementById('ss-tab-main');
    const tabCampaignBtn = document.getElementById('ss-tab-campaign');
    const viewMain = document.getElementById('ss-view-main');
    const viewCampaign = document.getElementById('ss-view-campaign');
    const mainTitle = document.getElementById('ss-main-title');
    const campListEl = document.getElementById('ss-camp-list');
    const campEmptyEl = document.getElementById('ss-camp-empty');
    const campBodyEl = document.getElementById('ss-camp-body');
    const campNameEl = document.getElementById('ss-camp-name');
    const campDescEl = document.getElementById('ss-camp-desc');
    const campMetaEl = document.getElementById('ss-camp-meta');
    const campPlayerSec = document.getElementById('ss-camp-player-sec');
    const campPlayerNote = document.getElementById('ss-camp-player-note');
    const campPlayerLib = document.getElementById('ss-camp-player-lib');
    const campFleetSec = document.getElementById('ss-camp-fleet-sec');
    const campFleetCount = document.getElementById('ss-camp-fleet-count');
    const campFleetHint = document.getElementById('ss-camp-fleet-hint');
    const campFleetLib = document.getElementById('ss-camp-fleet-lib');
    const campSpawnEl = document.getElementById('ss-camp-spawn');
    const campEnterBtn = document.getElementById('ss-camp-enter');
    const campaignApi = !!(window.shipAPI?.campaignsList && window.shipAPI?.readCampaign);
    let campaigns = [];
    let activeCampaignId = '';
    let activeTab = campaign ? 'campaign' : 'main';
    const campaignStates = new Map();
    try {
      activeCampaignId = String(campaign ?? localStorage.getItem('campaignId') ?? '');
    } catch {
      activeCampaignId = String(campaign ?? '');
    }
    if (campaign != null) {
      try { localStorage.setItem('campaignId', activeCampaignId); } catch { /* 忽略 */ }
    }
    // 飞船管理（管理可被场景引用的飞船型号，同级舰只显示一艘）
    const managerBtn = document.getElementById('ss-ship-manager');
    const manager = document.getElementById('ss-manager');
    const managerList = document.getElementById('ss-manager-list');
    const managerCloseBtn = document.getElementById('ss-manager-close');
    const managerNewBtn = document.getElementById('ss-manager-new');
    const managerHint = document.getElementById('ss-manager-hint');
    let managerRows = [];
    let worlds = [];
    let activeWorldId = '';
    let shipsDir = '';

    if (!root || !list) {
      // 没有开始界面 DOM（旧页面）：直接选第一艘可玩船
      resolve(defs[0] ?? null);
      return;
    }

    let available = defs.filter(isDeployedDef);
    // 显式 ?ship=id 仍允许（巡检/调试）；正常进入只从“已部署”的单位里选
    const autoId = auto === true
      ? (available.find((d) => d.playable)?.id ?? available[0]?.id)
      : auto;
    if (autoId) {
      const hit = defs.find((d) => d.id === autoId) ?? available[0] ?? null;
      root.style.display = 'none';
      resolve({ def: hit, campaignId: String(campaign ?? '') });
      return;
    }

    let selected = (preferredId && available.find((d) => d.id === preferredId && d.playable))
      ?? available.find((d) => d.playable) ?? available[0] ?? null;
    let cards = [];
    let byId = new Map(defs.map((d) => [d.id, d]));
    const collapsedGroups = new Set();

    const campaignMode = () => activeTab === 'campaign';
    const syncButtons = () => {
      const inCampaign = campaignMode();
      if (mainTitle) mainTitle.textContent = inCampaign ? L('CAMPAIGN · 战役', 'CAMPAIGN') : L('SHIP SELECT · 选择星舰', 'SHIP SELECT');
      tabMainBtn?.classList.toggle('on', !inCampaign);
      tabCampaignBtn?.classList.toggle('on', inCampaign);
      tabMainBtn?.setAttribute('aria-selected', String(!inCampaign));
      tabCampaignBtn?.setAttribute('aria-selected', String(inCampaign));
      viewMain?.classList.toggle('hidden', inCampaign);
      viewCampaign?.classList.toggle('hidden', !inCampaign);
      if (inCampaign) {
        const ok = campaignCanEnter();
        startBtn.disabled = !ok;
        startBtn.textContent = L('进入战役', 'Enter Campaign');
        if (campEnterBtn) campEnterBtn.disabled = !ok;
      } else {
        startBtn.disabled = !selected?.playable;
        startBtn.textContent = L('进入舰桥', 'Enter Bridge');
      }
      editBtn.disabled = !selected;
      deleteBtn.disabled = !selected;
    };

    const render = () => {
      list.innerHTML = '';
      cards = [];
      byId = new Map(defs.map((d) => [d.id, d]));
      available = defs.filter(isDeployedDef);
      if (countEl) countEl.textContent = '0';
      if (!defs.length) {
        selected = null;
        list.innerHTML = L(
          `<div class="ss-empty">还没有飞船<br/>请把 ships 文件夹放到：<br/><b>${shipsDir || '（打开飞船文件夹查看位置）'}</b><br/>点下方「打开飞船文件夹」可直接打开</div>`,
          `<div class="ss-empty">No ships found<br/>Put the ships folder here:<br/><b>${shipsDir || '(use "Open Ships Folder")'}</b><br/>Or build one with “+ New Ship”.</div>`,
        );
        hint.textContent = L('未找到飞船', 'No ships found');
        startBtn.disabled = true;
        editBtn.disabled = true;
        deleteBtn.disabled = true;
        return;
      }
      if (!available.length) {
        selected = null;
        list.innerHTML = L(
          '<div class="ss-empty">场景里还没有部署可驾驶单位<br/>请先打开「场景编辑器」，把飞船/空间站放到星球轨道、定点或停靠位置。</div>',
          '<div class="ss-empty">No flyable units are deployed yet<br/>Open “Scene Editor” and place a ship/station in orbit, at a fixed point, or docked.</div>',
        );
        hint.textContent = L('没有已部署单位 · 请使用场景编辑器', 'No deployed units · use the Scene Editor');
        startBtn.disabled = true;
        editBtn.disabled = true;
        deleteBtn.disabled = true;
        return;
      }
      if (!available.some((d) => d.id === selected?.id)) {
        selected = available.find((d) => d.playable) ?? available[0] ?? null;
      }

      const query = (searchInput?.value ?? '').trim().toLowerCase();
      const locate = (def) => locationInfo(def, byId);
      const pool = query
        ? available.filter((def) => {
          const loc = locate(def);
          const hay = [
            def.id, def.name, def.shortName, def.class, def.classId,
            ...(def.aliases || []), loc.systemName, loc.planetName, loc.bodyKey,
            loc.dockName, loc.dockTargetId,
            def.dockedTo ? L('已对接 对接 docked', 'docked') : L('未对接 free', 'free'),
          ].filter(Boolean).join(' ').toLowerCase();
          return hay.includes(query);
        })
        : available;
      if (countEl) {
        countEl.textContent = query
          ? L(`${pool.length} / ${available.length} 艘`, `${pool.length} / ${available.length} ships`)
          : L(`${available.length} 艘`, `${available.length} ships`);
      }

      if (!pool.length) {
        list.innerHTML = L(
          `<div class="ss-empty">没有找到匹配「${query}」的飞船<br/>换个关键词试试</div>`,
          `<div class="ss-empty">No ships match “${query}”<br/>Try another keyword.</div>`,
        );
        hint.textContent = selected ? L(`已选择 ${selected.name}`, `Selected ${selected.name}`) : L('请选择一艘飞船', 'Select a ship');
        syncButtons();
        return;
      }

      // 按「星系 → 星球」分层
      const systems = new Map();
      for (const def of pool) {
        const loc = locate(def);
        let sys = systems.get(loc.systemKey);
        if (!sys) { sys = { name: loc.systemName, planets: new Map() }; systems.set(loc.systemKey, sys); }
        let pl = sys.planets.get(loc.bodyKey);
        if (!pl) { pl = { name: loc.planetName, bodyKey: loc.bodyKey, items: [] }; sys.planets.set(loc.bodyKey, pl); }
        pl.items.push({ def, loc });
      }

      const makeGroup = (cls, key, name, count) => {
        const d = document.createElement('details');
        d.className = cls;
        d.open = query ? true : !collapsedGroups.has(key);
        const sum = document.createElement('summary');
        const caret = document.createElement('span');
        caret.className = 'ss-caret';
        caret.textContent = d.open ? '▾' : '▸';
        const nm = document.createElement('span');
        nm.className = 'ss-group-name';
        nm.textContent = name;
        const ct = document.createElement('span');
        ct.className = 'ss-group-count';
        ct.textContent = String(count);
        sum.append(caret, nm, ct);
        d.appendChild(sum);
        d.addEventListener('toggle', () => {
          caret.textContent = d.open ? '▾' : '▸';
          if (!query) {
            if (d.open) collapsedGroups.delete(key);
            else collapsedGroups.add(key);
          }
        });
        return d;
      };

      for (const [sysKey, sys] of systems) {
        let sysCount = 0;
        for (const pl of sys.planets.values()) sysCount += pl.items.length;
        const sysEl = makeGroup('ss-sys', `sys:${sysKey}`, sys.name, sysCount);
        for (const [bodyKey, pl] of sys.planets) {
          const plEl = makeGroup('ss-planet', `pl:${sysKey}:${bodyKey}`, pl.name, pl.items.length);
          const grid = document.createElement('div');
          grid.className = 'ss-grid';
          for (const { def, loc } of pl.items) {
            const card = document.createElement('button');
            card.type = 'button';
            card.className = 'ss-card' + (selected?.id === def.id ? ' on' : '');
            const dockTitle = loc.docked
              ? L(` · 对接：${loc.dockName || loc.dockTargetId || '—'}`, ` · Docked at ${loc.dockName || loc.dockTargetId || '—'}`)
              : L(' · 未对接', ' · Not docked');
            card.title = `${def.name ?? def.shortName ?? def.id} · ${loc.systemName} · ${loc.planetName}${def.class ?? def.classId ? ' · ' + (def.class ?? def.classId) : ''}${dockTitle}${def.playable ? '' : L(' · 不可驾驶', ' · Not flyable')}`;
            card.innerHTML = cardHtml(def, loc);
            card.addEventListener('click', () => {
              selected = def;
              for (const c of cards) c.classList.toggle('on', c === card);
              syncButtons();
              hint.textContent = def.playable
                ? L(`已选择 ${def.name}`, `Selected ${def.name}`)
                : L(`${def.name} 未标记为可驾驶`, `${def.name} is not marked as flyable`);
            });
            card.addEventListener('dblclick', () => { if (def.playable) enter(); });
            grid.appendChild(card);
            cards.push(card);
          }
          plEl.appendChild(grid);
          sysEl.appendChild(plEl);
        }
        list.appendChild(sysEl);
      }
      hint.textContent = selected
        ? L(`已选择 ${selected.name}`, `Selected ${selected.name}`)
        : L('请选择一艘飞船', 'Select a ship');
      syncButtons();
    };

    const enter = (arg) => {
      const cinematic = typeof arg === 'string' && arg ? arg : '';
      // 战役选项卡：按战役 entry 解析进入的玩家舰 / 舰队编成；主选项卡始终进入原版世界
      if (!cinematic && campaignMode()) {
        const st = campaignStates.get(activeCampaignId);
        if (!st?.detail || !campaignCanEnter()) return;
        const def = getCampaignEnterPlayerDef(st);
        if (!def) return;
        const entry = st.entry;
        const fleet = entry.allowFleetSelect
          ? [...st.fleet.entries()]
            .filter(([cid, n]) => n > 0 && !isClassDenied(entry, cid, 'fleet'))
            .map(([classId, count]) => ({ classId, count }))
          : null;
        root.style.display = 'none';
        window.removeEventListener('focus', onFocus);
        window.shipAPI?.focusWindow?.();
        resolve({
          def,
          campaignId: activeCampaignId,
          campaignChoice: { playerClassId: st.playerClassId || '', fleet },
          returnToStart: false,
        });
        return;
      }
      if (!selected) return;
      // 游戏开场：直接切成窗口全屏播放完整片头（结束/Esc 时由 main.js 的 finishCinematic 恢复窗口）
      if (cinematic === 'ds9-intro' || cinematic === 'voyager-intro') {
        try { window.shipAPI?.setFullscreen?.(true); } catch { /* 忽略 */ }
        // 开场入口先盖一张纯黑遮罩，挡住加载游戏场景的画面（不显示任何片名卡/过场动画），
        // 等导演真正 ready 后再由 main.js 移除，直接进入片头本身
        if (!document.getElementById('intro-boot-cover')) {
          const cover = document.createElement('div');
          cover.id = 'intro-boot-cover';
          cover.style.cssText = 'position:fixed;inset:0;z-index:99999;background:#000;user-select:none;';
          document.body.appendChild(cover);
        }
      }
      root.style.display = 'none';
      window.removeEventListener('focus', onFocus);
      window.shipAPI?.focusWindow?.();
      resolve({ def: selected, campaignId: '', cinematic: cinematic || undefined, returnToStart: !!cinematic });
    };
    const onFocus = () => {
      /* 编辑器保存后返回：刷新列表、各世界单位数与飞船管理 */
      refresh();
      refreshWorlds();
      refreshManager();
      refreshCampaigns();
    };

    async function refresh() {
      if (!root || root.style.display === 'none') return;
      defs = await loadShipCatalog();
      available = defs.filter(isDeployedDef);
      if (!available.some((d) => d.id === selected?.id)) {
        selected = available.find((d) => d.playable) ?? available[0] ?? null;
      }
      render();
      if (campaignMode()) {
        renderCampaignList();
        renderCampaignDetail();
        syncButtons();
      }
    }

    const openEditor = async (classId = null) => {
      if (window.shipAPI?.openEditor) {
        const r = await window.shipAPI.openEditor(classId ?? undefined);
        if (!r?.ok) hint.textContent = L('编辑器打开失败：', 'Failed to open editor: ') + (r?.error || L('未知错误', 'unknown error'));
      } else {
        hint.textContent = L('编辑器只能在 Electron 桌面版中打开', 'The editor is only available in the Electron desktop app');
      }
    };

    const removeSelected = async () => {
      if (!selected) return;
      if (!window.shipAPI?.deleteShip) {
        hint.textContent = L('只能在 Electron 桌面版中删除', 'Deleting is only available in the Electron desktop app');
        return;
      }
      const name = selected.name;
      startBtn.disabled = true;
      editBtn.disabled = true;
      deleteBtn.disabled = true;
      const r = await window.shipAPI.deleteShip({ id: selected.id, classId: selected.classId, name });
      if (r?.ok) {
        hint.textContent = L(`已删除 ${name}`, `Deleted ${name}`);
        await refresh();
      } else if (!r?.canceled) {
        hint.textContent = L('删除失败：', 'Delete failed: ') + (r?.error || L('未知错误', 'unknown error'));
        syncButtons();
      }
    };

    // ---------------- 飞船管理（按型号管理“可在场景里引用”的飞船）
    async function refreshManager() {
      if (!manager || manager.classList.contains('hidden')) return;
      if (!window.shipAPI?.listClasses) {
        managerHint.textContent = L('只能在 Electron 桌面版管理飞船', 'Ship management is only available in the Electron desktop app');
        return;
      }
      const [clsRes, shipsRes] = await Promise.all([
        window.shipAPI.listClasses(),
        window.shipAPI.listShips ? window.shipAPI.listShips() : Promise.resolve(null),
      ]);
      const seen = new Set();
      managerRows = [];
      for (const c of (clsRes?.ok ? clsRes.classes : [])) {
        if (!c.model) continue;              // 只有制作完成（含模型）的型号才能被场景引用
        if (seen.has(c.classId)) continue;   // 同型号只显示一艘
        seen.add(c.classId);
        managerRows.push(c);
      }
      const counts = new Map();
      for (const s of (shipsRes?.ok ? shipsRes.ships : [])) {
        // sceneDefault === false 是“未部署型号”的占位条目，不算实际部署数
        if (s.sceneDefault === false) continue;
        counts.set(s.classId, (counts.get(s.classId) ?? 0) + 1);
      }
      renderManager(counts);
    }

    function renderManager(counts) {
      if (!managerList) return;
      managerList.innerHTML = '';
      if (!managerRows.length) {
        managerList.innerHTML = L(
          '<div class="ss-mgr-empty">还没有制作完成的飞船。<br/>点右上角「＋ 制作新飞船」开始。</div>',
          '<div class="ss-mgr-empty">No finished ships yet.<br/>Click “+ New Ship” at the top right to start.</div>',
        );
        return;
      }
      for (const c of managerRows) {
        const row = document.createElement('div');
        row.className = 'ss-mgr-row';
        const main = document.createElement('div');
        main.className = 'ss-mgr-main';
        const name = document.createElement('b');
        name.textContent = c.name ?? c.classId;
        const meta = document.createElement('span');
        const count = counts.get(c.classId) ?? 0;
        meta.textContent = `${c.classId} · ${c.kind === 'station' ? L('空间站', 'Station') : L('飞船', 'Ship')}`
          + (c.class ? ` · ${c.class}` : '')
          + (count ? L(` · 当前世界部署 ${count} 艘`, ` · ${count} deployed in this world`) : '');
        main.append(name, meta);

        const btns = document.createElement('div');
        btns.className = 'ss-mgr-btns';
        const edit = document.createElement('button');
        edit.type = 'button';
        edit.dataset.act = 'edit';
        edit.textContent = L('重编辑', 'Edit');
        edit.addEventListener('click', () => { openEditor(c.classId); });
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'danger';
        del.dataset.act = 'delete';
        del.textContent = L('删除', 'Delete');
        del.addEventListener('click', () => removeClass(c));
        btns.append(edit, del);
        row.append(main, btns);
        managerList.appendChild(row);
      }
    }

    async function removeClass(c) {
      if (!window.shipAPI?.deleteClass) return;
      managerHint.textContent = L(`正在删除「${c.name ?? c.classId}」…`, `Deleting ${c.name ?? c.classId}…`);
      const r = await window.shipAPI.deleteClass(c.classId);
      if (r?.ok) {
        managerHint.textContent = L(
          `已删除「${c.name ?? c.classId}」及其在所有世界中的部署`,
          `Deleted ${c.name ?? c.classId} and its deployments in every world`,
        );
        await refresh();
        await refreshManager();
      } else if (r?.canceled) {
        managerHint.textContent = L('已取消删除', 'Delete cancelled');
      } else {
        managerHint.textContent = L('删除失败：', 'Delete failed: ') + (r?.error || L('未知错误', 'unknown error'));
      }
    }

    function openShipManager() {
      if (!manager) return;
      manager.classList.remove('hidden');
      managerHint.textContent = '';
      refreshManager();
    }
    function closeShipManager() {
      manager?.classList.add('hidden');
    }
    managerBtn?.addEventListener('click', openShipManager);
    managerCloseBtn?.addEventListener('click', closeShipManager);
    managerNewBtn?.addEventListener('click', () => openEditor(null));
    manager?.addEventListener('click', (e) => {
      if (e.target === manager) closeShipManager();
    });

    // ---------------- 世界（一个世界 = 一整套完整场景）
    async function refreshWorlds() {
      if (!worldApi || !worldSelect) return;
      const r = await window.shipAPI.worldsList();
      if (!r?.ok) {
        hint.textContent = L('读取世界列表失败：', 'Failed to read worlds: ') + (r?.error || L('未知错误', 'unknown error'));
        return;
      }
      worlds = r.worlds || [];
      activeWorldId = r.activeWorldId;
      worldSelect.innerHTML = '';
      for (const w of worlds) {
        const opt = document.createElement('option');
        opt.value = w.id;
        opt.textContent = `${w.name} · ${w.count} ${L('个单位', 'units')}`;
        opt.selected = w.id === activeWorldId;
        worldSelect.appendChild(opt);
      }
      worldSelect.disabled = !worlds.length;
    }

    function openWorldPanel(mode) {
      if (!worldCreate) return;
      worldCreate.classList.remove('hidden');
      worldBlankBtn.classList.toggle('hidden', mode !== 'create');
      worldCopyBtn.classList.toggle('hidden', mode !== 'create');
      worldNameSaveBtn.classList.toggle('hidden', mode !== 'rename');
      const cur = worlds.find((w) => w.id === activeWorldId);
      worldNameInput.value = mode === 'rename' ? (cur?.name ?? '') : '';
      worldNameInput.placeholder = mode === 'rename'
        ? L('新的世界名称', 'New world name')
        : L('世界名称，例如：世界二 · 联邦边境', 'World name, e.g. World 2 · Federation Border');
      worldNameInput.focus();
      worldNameInput.select();
    }

    /** 新建世界：copy=true 复制当前世界（在基础上改），false 从零创建 */
    async function createWorld(copy) {
      if (!worldApi) return;
      const name = String(worldNameInput.value || '').trim();
      if (!name) {
        hint.textContent = L('请先给新世界起个名字', 'Please name the new world first');
        worldNameInput.focus();
        return;
      }
      worldBlankBtn.disabled = true;
      worldCopyBtn.disabled = true;
      const r = await window.shipAPI.worldsCreate({ name, copyFrom: copy ? activeWorldId : null });
      worldBlankBtn.disabled = false;
      worldCopyBtn.disabled = false;
      if (!r?.ok) {
        hint.textContent = L('新建世界失败：', 'Failed to create world: ') + (r?.error || L('未知错误', 'unknown error'));
        return;
      }
      worldCreate.classList.add('hidden');
      activeWorldId = r.activeWorldId;
      await refresh();
      await refreshWorlds();
      hint.textContent = copy
        ? L(`已复制原世界 →「${name}」；可在场景编辑器里继续修改`, `Copied the world → “${name}”; keep editing it in the Scene Editor`)
        : L(`已创建空白世界「${name}」；请用场景编辑器部署单位`, `Created blank world “${name}”; deploy units with the Scene Editor`);
    }

    async function renameWorld() {
      if (!worldApi) return;
      const name = String(worldNameInput.value || '').trim();
      if (!name) {
        hint.textContent = L('世界名称不能为空', 'World name cannot be empty');
        worldNameInput.focus();
        return;
      }
      const r = await window.shipAPI.worldsRename({ id: activeWorldId, name });
      if (!r?.ok) {
        hint.textContent = L('改名失败：', 'Rename failed: ') + (r?.error || L('未知错误', 'unknown error'));
        return;
      }
      worldCreate.classList.add('hidden');
      await refreshWorlds();
      hint.textContent = L(`当前世界已命名为「${name}」`, `World renamed to “${name}”`);
    }

    async function switchWorld(id) {
      if (!worldApi || !id || id === activeWorldId) return;
      worldSelect.disabled = true;
      const r = await window.shipAPI.worldsActivate(id);
      worldSelect.disabled = false;
      if (!r?.ok) {
        hint.textContent = L('切换世界失败：', 'Failed to switch world: ') + (r?.error || L('未知错误', 'unknown error'));
        await refreshWorlds();
        return;
      }
      activeWorldId = r.activeWorldId;
      // 换世界后原来选中的舰属于旧世界：清掉选择，强制按新世界的单位重选
      selected = null;
      await refresh();
      await refreshWorlds();
      hint.textContent = L(
        `已进入「${r.world?.name ?? id}」· 原世界已保存`,
        `Entered “${r.world?.name ?? id}” · previous world saved`,
      );
    }

    worldSelect?.addEventListener('change', () => switchWorld(worldSelect.value));

    // ---------------- 战役（独立选项卡：选择战役、指定玩家舰/舰队编成） ----------------
    function getShipLibrary() {
      const map = new Map();
      for (const d of defs) {
        if (!d) continue;
        if ((d.kind ?? 'ship') === 'station') continue;
        const cid = String(d.classId ?? d.id ?? '');
        if (!cid) continue;
        const prev = map.get(cid);
        if (!prev || (!isDeployedDef(prev) && isDeployedDef(d))) map.set(cid, d);
      }
      return [...map.values()].map((d) => ({
        classId: String(d.classId ?? d.id),
        def: d,
        name: d.shortName ?? d.name ?? d.classId ?? d.id,
        fullName: d.name ?? d.shortName ?? d.classId ?? d.id,
        cls: d.class ?? d.classId ?? d.id,
      }));
    }

    function ensureCampaignState(id) {
      let st = campaignStates.get(id);
      if (!st) {
        st = { detail: null, entry: null, loading: false, error: '', playerClassId: '', fleet: new Map(), initialized: false };
        campaignStates.set(id, st);
      }
      return st;
    }

    function initCampaignState(st) {
      if (st.initialized || !st.entry) return;
      st.initialized = true;
      st.fleet = new Map();
      for (const it of st.entry.defaultFleet) {
        st.fleet.set(it.classId, (st.fleet.get(it.classId) || 0) + it.count);
      }
      if (!st.entry.player && st.entry.allowPlayerSelect) {
        const lib = getShipLibrary();
        const pick = lib.find((x) => String(x.classId) === String(selected?.classId ?? '') && !isClassDenied(st.entry, x.classId, 'player'))
          ?? lib.find((x) => !isClassDenied(st.entry, x.classId, 'player'));
        st.playerClassId = pick?.classId ?? '';
      }
    }

    function fleetTotalOf(st, entry, lib) {
      let total = 0;
      for (const [cid, n] of st.fleet) {
        if (!(n > 0)) continue;
        if (!lib.some((x) => x.classId === cid)) continue;
        if (isClassDenied(entry, cid, 'fleet')) continue;
        total += n;
      }
      return total;
    }

    function describePlacement(p, fallbackDef = null) {
      const byId = new Map(defs.map((d) => [String(d.id), d]));
      if (p?.dockedTo) return L(`停靠至 ${p.dockedTo.targetId ?? '—'}`, `Docked at ${p.dockedTo.targetId ?? '—'}`);
      if (p?.fixed) {
        if (p.fixed.bodyKey) {
          const alt = Math.round((Number(p.fixed.alt_m) || 0) / 1000);
          return L(`${planetName(p.fixed.bodyKey)}附近定点${alt ? ` · ${alt} km` : ''}`, `Fixed near ${planetName(p.fixed.bodyKey)}${alt ? ` · ${alt} km` : ''}`);
        }
        return L('深空定点出生', 'Deep-space fixed spawn');
      }
      if (p?.patrol) return L('巡逻航线出生', 'Warp patrol spawn');
      if (p?.orbit) {
        const key = p.orbit.bodyKey ?? 'earth';
        const alt = Math.round((Number(p.orbit.alt_m) || defaultOrbitKm(key) * 1000) / 1000);
        return L(`${planetName(key)}轨道 · ${alt} km`, `${planetName(key)} orbit · ${alt} km`);
      }
      if (fallbackDef && isDeployedDef(fallbackDef)) return placementText(fallbackDef, byId);
      return L('该舰默认出生地', 'Ship default spawn');
    }

    function campaignCanEnter() {
      if (!campaignMode()) return !!selected?.playable;
      const st = campaignStates.get(activeCampaignId);
      if (!st?.detail || st.loading || st.error) return false;
      const entry = st.entry;
      if (entry.player) return true;                 // 指定玩家舰：主流程按 shipId/classId 解析（找不到再读 ship.json）
      if (entry.allowPlayerSelect) {
        const lib = getShipLibrary();
        return lib.some((x) => x.classId === st.playerClassId && !isClassDenied(entry, x.classId, 'player'));
      }
      return !!selected?.playable;                   // 不允许选船：沿用主选项卡当前选中的船
    }

    function getCampaignEnterPlayerDef(st) {
      const entry = st.entry;
      if (entry.player) {
        const forced = findForcedPlayerDef(defs.filter((d) => (d.kind ?? 'ship') !== 'station'), entry);
        if (forced) return forced;
        const lib = getShipLibrary();
        const probe = entry.player.classId || entry.player.shipId;
        const hit = lib.find((x) => x.classId === probe || String(x.def?.id) === probe);
        if (hit) return hit.def;
        return { id: probe, classId: probe, name: probe, shortName: probe, playable: true, role: 'friendly' };
      }
      if (entry.allowPlayerSelect) {
        const lib = getShipLibrary();
        const hit = lib.find((x) => x.classId === st.playerClassId && !isClassDenied(entry, x.classId, 'player'))
          ?? lib.find((x) => !isClassDenied(entry, x.classId, 'player'));
        if (hit) return hit.def;
      }
      return selected;
    }

    function renderCampaignList() {
      if (!campListEl) return;
      campListEl.innerHTML = '';
      if (!campaignApi) {
        campListEl.innerHTML = L(
          '<div class="ss-empty">战役仅桌面版支持</div>',
          '<div class="ss-empty">Campaigns are desktop-only</div>',
        );
        return;
      }
      if (!campaigns.length) {
        campListEl.innerHTML = L(
          '<div class="ss-empty">还没有战役<br/>在 ships/campaigns 里放一个 JSON</div>',
          '<div class="ss-empty">No campaigns yet<br/>Add a JSON under ships/campaigns</div>',
        );
        return;
      }
      for (const c of campaigns) {
        const meta = normalizeCampaignEntry(c);
        const card = document.createElement('button');
        card.type = 'button';
        card.className = 'ss-camp-card' + (c.id === activeCampaignId ? ' on' : '');
        const nm = document.createElement('div');
        nm.className = 'ss-camp-card-name';
        nm.textContent = c.name ?? c.id;
        const desc = document.createElement('div');
        desc.className = 'ss-camp-card-desc';
        desc.textContent = c.description || L('（无描述）', '(no description)');
        const badges = document.createElement('div');
        badges.className = 'ss-camp-card-badges';
        const addBadge = (txt, cls = '') => {
          const b = document.createElement('span');
          b.className = 'ss-camp-badge' + (cls ? ' ' + cls : '');
          b.textContent = txt;
          badges.appendChild(b);
        };
        addBadge(`+${c.missingCount ? (c.installedCount ?? c.shipCount) : c.shipCount} ${L('艘', 'ships')}`);
        if (c.missingCount) addBadge(L(`缺 ${c.missingCount}`, `${c.missingCount} missing`), 'blue');
        if (meta.player) addBadge(L('指定玩家舰', 'Fixed player ship'), 'blue');
        else if (!meta.allowPlayerSelect) addBadge(L('锁定玩家舰', 'Player ship locked'));
        if (meta.allowFleetSelect) addBadge(L(`可编队 ≤${meta.maxFleet}`, `Fleet ≤${meta.maxFleet}`), 'green');
        else if (meta.defaultFleet.length) addBadge(L('预设舰队', 'Preset fleet'), 'green');
        card.append(nm, desc, badges);
        card.addEventListener('click', () => {
          if (activeCampaignId === c.id) return;
          activeCampaignId = c.id;
          try { localStorage.setItem('campaignId', activeCampaignId); } catch { /* 忽略 */ }
          renderCampaignList();
          loadCampaignDetail(activeCampaignId);
          syncButtons();
        });
        campListEl.appendChild(card);
      }
    }

    async function loadCampaignDetail(id) {
      if (!id) { renderCampaignDetail(); syncButtons(); return; }
      const st = ensureCampaignState(id);
      if (st.detail) {
        renderCampaignDetail();
        syncButtons();
        return;
      }
      if (!campaignApi) { st.error = L('战役仅桌面版支持', 'Campaigns are desktop-only'); renderCampaignDetail(); syncButtons(); return; }
      st.loading = true;
      st.error = '';
      renderCampaignDetail();
      syncButtons();
      try {
        const r = await window.shipAPI.readCampaign(id);
        if (activeCampaignId !== id) return;
        if (!r?.ok || !r.campaign) throw new Error(r?.error || L('读取失败', 'read failed'));
        st.detail = r.campaign;
        st.entry = normalizeCampaignEntry(r.campaign);
        initCampaignState(st);
      } catch (e) {
        if (activeCampaignId !== id) return;
        st.error = String(e?.message || e);
      } finally {
        if (activeCampaignId === id) {
          st.loading = false;
          renderCampaignDetail();
          syncButtons();
        }
      }
    }

    function makeShipChip(item, { on = false, denied = false, locked = false, extra = '' } = {}) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ss-ship-chip' + (on ? ' on' : '') + (locked ? ' locked' : '');
      if (denied || locked) btn.disabled = true;
      const b = document.createElement('b');
      b.textContent = item.name || item.classId;
      const sp = document.createElement('span');
      sp.textContent = `${item.cls || item.classId}${denied ? L(' · 禁用', ' · disabled') : ''}${extra ? ' · ' + extra : ''}`;
      btn.append(b, sp);
      return btn;
    }

    function renderCampaignPlayer(st, entry, lib) {
      if (!campPlayerSec || !campPlayerLib) return;
      campPlayerLib.innerHTML = '';
      campPlayerSec.classList.remove('disabled');
      if (entry.player) {
        const probe = entry.player.classId || entry.player.shipId;
        const hit = findForcedPlayerDef(defs.filter((d) => (d.kind ?? 'ship') !== 'station'), entry);
        const libHit = lib.find((x) => x.classId === probe || String(x.def?.id) === String(entry.player.shipId));
        const item = hit ? {
          classId: String(hit.classId ?? hit.id),
          name: hit.shortName ?? hit.name ?? hit.classId ?? hit.id,
          cls: hit.class ?? hit.classId ?? hit.id,
        } : (libHit ?? { classId: probe, name: probe, cls: probe });
        if (campPlayerNote) campPlayerNote.textContent = L('战役已指定 · 不可更改', 'Fixed by campaign · locked');
        const chip = makeShipChip(item, { on: true, locked: true });
        chip.title = L('本战役指定了玩家飞船', 'This campaign fixes the player ship');
        campPlayerLib.appendChild(chip);
        return;
      }
      if (!entry.allowPlayerSelect) {
        campPlayerSec.classList.add('disabled');
        if (campPlayerNote) {
          campPlayerNote.textContent = L(
            `本战役不允许自行指定玩家飞船 · 将使用主选项卡当前飞船：${selected?.shortName ?? selected?.name ?? '—'}`,
            `Player ship selection is disabled · using the ship chosen in the main tab: ${selected?.shortName ?? selected?.name ?? '—'}`,
          );
        }
        return;
      }
      if (campPlayerNote) campPlayerNote.textContent = L('从飞船库选择 1 艘作为玩家舰', 'Pick one ship from the library');
      if (!campPlayerLib.children.length && !lib.some((x) => x.classId === st.playerClassId && !isClassDenied(entry, x.classId, 'player'))) {
        const pick = lib.find((x) => String(x.classId) === String(selected?.classId ?? '') && !isClassDenied(entry, x.classId, 'player'))
          ?? lib.find((x) => !isClassDenied(entry, x.classId, 'player'));
        st.playerClassId = pick?.classId ?? '';
      }
      for (const item of lib) {
        const denied = isClassDenied(entry, item.classId, 'player');
        const chip = makeShipChip(item, { on: item.classId === st.playerClassId && !denied, denied });
        chip.title = `${item.fullName}${denied ? L(' · 本战役禁用', ' · disabled in this campaign') : ''}`;
        if (!denied) chip.addEventListener('click', () => {
          st.playerClassId = item.classId;
          renderCampaignPlayer(st, entry, lib);
          syncButtons();
        });
        campPlayerLib.appendChild(chip);
      }
    }

    function renderCampaignFleet(st, entry, lib) {
      if (!campFleetSec || !campFleetLib) return;
      const scrollTop = campFleetLib.scrollTop || 0;
      campFleetLib.innerHTML = '';
      const total = fleetTotalOf(st, entry, lib);
      const max = entry.maxFleet;
      if (!entry.allowFleetSelect) {
        campFleetSec.classList.add('disabled');
        if (campFleetCount) campFleetCount.textContent = entry.defaultFleet.length
          ? L(`预设 ${entry.defaultFleet.reduce((a, b) => a + b.count, 0)} / ${max}`, `Preset ${entry.defaultFleet.reduce((a, b) => a + b.count, 0)} / ${max}`)
          : L(`上限 ${max}`, `Max ${max}`);
        if (campFleetHint) {
          const preset = entry.defaultFleet.length
            ? entry.defaultFleet.map((it) => {
              const hit = lib.find((x) => x.classId === it.classId);
              return `${hit?.name ?? it.classId} ×${it.count}`;
            }).join('、')
            : L('不带僚舰', 'no escorts');
          campFleetHint.textContent = L(
            `本战役不允许自行指定舰队 · ${preset}（不可修改）`,
            `Fleet selection is disabled by this campaign · ${preset} (locked)`,
          );
        }
        return;
      }
      campFleetSec.classList.remove('disabled');
      if (campFleetCount) campFleetCount.textContent = L(`${total} / ${max} 艘`, `${total} / ${max} ships`);
      if (campFleetHint) {
        campFleetHint.textContent = L(
          `点击飞船类 +1，或直接输入艘数；舰队上限 ${max} 艘（不含玩家舰）；本战役可不编队`,
          `Click a class to add +1 or type a count; fleet limit ${max} ships (excluding player); zero escorts is allowed`,
        );
      }
      for (const item of lib) {
        const denied = isClassDenied(entry, item.classId, 'fleet');
        const n = denied ? 0 : (st.fleet.get(item.classId) || 0);
        const row = document.createElement('div');
        row.className = 'ss-fleet-row' + (denied ? ' denied' : '');
        const main = document.createElement('div');
        main.className = 'ss-fleet-row-main';
        const b = document.createElement('b');
        b.textContent = item.name || item.classId;
        const sp = document.createElement('span');
        sp.textContent = `${item.cls || item.classId}${denied ? L(' · 本战役禁用', ' · disabled in this campaign') : ''}`;
        main.append(b, sp);
        const input = document.createElement('input');
        input.type = 'number';
        input.min = '0';
        input.max = String(max);
        input.step = '1';
        input.value = String(n);
        input.disabled = denied;
        input.title = L('输入该飞船类的艘数', 'Enter ship count for this class');
        const setCount = (v) => {
          const other = total - n;
          let next = Math.max(0, Math.min(max, Math.round(Number(v) || 0)));
          next = Math.min(next, Math.max(0, max - other));
          if (next > 0) st.fleet.set(item.classId, next);
          else st.fleet.delete(item.classId);
          renderCampaignFleet(st, entry, lib);
          updateCampaignSpawnText(st, entry, lib);
          syncButtons();
        };
        row.addEventListener('click', (ev) => {
          if (denied || ev.target === input) return;
          if (total >= max) return;
          setCount(n + 1);
        });
        input.addEventListener('click', (ev) => ev.stopPropagation());
        input.addEventListener('change', () => setCount(input.value));
        input.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter') { ev.preventDefault(); input.blur(); }
          if (ev.key === 'Escape') { input.value = String(n); input.blur(); }
        });
        row.append(main, input);
        campFleetLib.appendChild(row);
      }
      campFleetLib.scrollTop = scrollTop;
    }

    function updateCampaignSpawnText(st, entry, lib) {
      if (!campSpawnEl) return;
      let spawnTxt = '';
      if (entry.player) {
        const forced = findForcedPlayerDef(defs, entry);
        const ps = entry.playerPlacement;
        const p = ps || (forced && isDeployedDef(forced) ? forced : null) || entry.spawn;
        spawnTxt = L('出生地：', 'Spawn: ') + describePlacement(p, forced);
      } else if (entry.spawn) {
        spawnTxt = L('出生地：程序指定 · ', 'Spawn: campaign-defined · ') + describePlacement(entry.spawn);
      } else {
        spawnTxt = L('出生地：所选飞船自身部署位置', 'Spawn: selected ship deployment');
      }
      if (!entry.player && !entry.allowPlayerSelect) spawnTxt += L(' · 玩家舰沿用主选项卡选择', ' · player ship from main tab');
      if (entry.allowFleetSelect) spawnTxt += L(` · 已编队 ${fleetTotalOf(st, entry, lib)}/${entry.maxFleet}`, ` · fleet ${fleetTotalOf(st, entry, lib)}/${entry.maxFleet}`);
      campSpawnEl.textContent = spawnTxt;
    }

    function renderCampaignDetail() {
      if (!campBodyEl || !campEmptyEl) return;
      const st = campaignStates.get(activeCampaignId);
      if (!activeCampaignId) {
        campBodyEl.classList.add('hidden');
        campEmptyEl.style.display = '';
        campEmptyEl.textContent = L('请在左侧选择一个战役', 'Pick a campaign on the left');
        syncButtons();
        return;
      }
      if (st?.loading) {
        campBodyEl.classList.add('hidden');
        campEmptyEl.style.display = '';
        campEmptyEl.textContent = L('正在读取战役…', 'Loading campaign…');
        syncButtons();
        return;
      }
      if (st?.error || !st?.detail) {
        campBodyEl.classList.add('hidden');
        campEmptyEl.style.display = '';
        campEmptyEl.textContent = L(`战役读取失败：${st?.error || '未知错误'}`, `Failed to read campaign: ${st?.error || 'unknown error'}`);
        syncButtons();
        return;
      }
      initCampaignState(st);
      const entry = st.entry;
      const lib = getShipLibrary();
      campEmptyEl.style.display = 'none';
      campBodyEl.classList.remove('hidden');
      if (campNameEl) campNameEl.textContent = String(st.detail.name ?? activeCampaignId);
      if (campDescEl) campDescEl.textContent = String(st.detail.description ?? '');
      if (campMetaEl) {
        campMetaEl.innerHTML = '';
        const meta = campaigns.find((c) => c.id === activeCampaignId);
        const addMeta = (txt) => {
          const b = document.createElement('span');
          b.className = 'ss-camp-badge';
          b.textContent = txt;
          campMetaEl.appendChild(b);
        };
        addMeta(L(`战役舰 +${meta?.missingCount ? (meta.installedCount ?? meta.shipCount) : (meta?.shipCount ?? (st.detail.ships?.length ?? 0))} 艘`, `Campaign ships +${meta?.missingCount ? (meta.installedCount ?? meta.shipCount) : (meta?.shipCount ?? (st.detail.ships?.length ?? 0))}`));
        if (meta?.missingCount) addMeta(L(`缺 ${meta.missingCount} 艘将跳过`, `${meta.missingCount} missing will be skipped`));
        addMeta(entry.player ? L('玩家舰：战役指定', 'Player ship: fixed') : (entry.allowPlayerSelect ? L('玩家舰：可选', 'Player ship: selectable') : L('玩家舰：锁定', 'Player ship: locked')));
        addMeta(entry.allowFleetSelect ? L(`舰队：可编队 ≤${entry.maxFleet}`, `Fleet: selectable ≤${entry.maxFleet}`) : L('舰队：不可指定', 'Fleet: locked'));
        if (entry.intro.enabled) addMeta(L('入场：标题 + 绕舰镜头', 'Intro: title + orbit camera'));
      }
      renderCampaignPlayer(st, entry, lib);
      renderCampaignFleet(st, entry, lib);
      updateCampaignSpawnText(st, entry, lib);
      syncButtons();
    }

    async function refreshCampaigns() {
      if (!campaignApi) {
        campaigns = [];
        renderCampaignList();
        renderCampaignDetail();
        syncButtons();
        return;
      }
      const r = await window.shipAPI.campaignsList();
      campaigns = (r?.ok ? r.campaigns : []) || [];
      if (!campaigns.some((c) => c.id === activeCampaignId)) {
        activeCampaignId = campaigns[0]?.id ?? '';
      }
      renderCampaignList();
      if (activeTab === 'campaign' && activeCampaignId) {
        try { localStorage.setItem('campaignId', activeCampaignId); } catch { /* 忽略 */ }
        await loadCampaignDetail(activeCampaignId);
      } else {
        renderCampaignDetail();
      }
      syncButtons();
    }

    function switchTab(tab) {
      activeTab = tab === 'campaign' ? 'campaign' : 'main';
      syncButtons();
      if (activeTab === 'campaign') {
        renderCampaignList();
        if (!activeCampaignId && campaigns.length) activeCampaignId = campaigns[0].id;
        if (activeCampaignId) loadCampaignDetail(activeCampaignId);
        else renderCampaignDetail();
      }
    }

    tabMainBtn?.addEventListener('click', () => switchTab('main'));
    tabCampaignBtn?.addEventListener('click', () => switchTab('campaign'));
    campEnterBtn?.addEventListener('click', () => enter());

    // 星球表面地形开关：永久保存（默认关闭）。关闭=不烘焙高度图、只画最粗 6 块光滑球面，低配电脑不卡；
    // 开启=按各星球贴图预烘焙 0~15 km 地形并流式细分。点击后同步通知主线程（见 main.js 的 planet-terrain-toggle 监听）。
    const terrainBtn = document.getElementById('ss-terrain-toggle');
    let terrainOn = readTerrainEnabled();
    const syncTerrainBtn = () => {
      if (!terrainBtn) return;
      terrainBtn.classList.toggle('on', terrainOn);
      terrainBtn.setAttribute('aria-pressed', String(terrainOn));
      terrainBtn.textContent = terrainOn
        ? L('星球表面地形：开启', 'Planet surface terrain: ON')
        : L('星球表面地形：关闭（默认）', 'Planet surface terrain: OFF (default)');
      terrainBtn.title = terrainOn
        ? L('当前开启：按星球贴图烘焙山地起伏；低配电脑如果卡顿/黑屏，请关闭', 'ON: terrain relief is baked from each planet map; turn off on low-end PCs')
        : L('当前关闭：只画光滑低模球面，不烘焙地形，最省性能；开启后进入舰桥生效', 'OFF: smooth low-poly planets only, no terrain baking; turn on before entering the bridge');
    };
    syncTerrainBtn();
    terrainBtn?.addEventListener('click', () => {
      terrainOn = !terrainOn;
      setTerrainEnabled(terrainOn);
      writeTerrainEnabled(terrainOn);
      syncTerrainBtn();
      window.dispatchEvent(new CustomEvent('planet-terrain-toggle', { detail: terrainOn }));
    });

    // 程序化影片 / 开场动画入口：受 CONFIG.cinematics.enabled 与 startScreenEntry 控制
    // 选好脚本点「放映」→ 带着 cinematic id 直接进入游戏，boot 完成后由导演播放（Esc 退出回驾驶舱）。
    {
      const row = document.getElementById('ss-cinematic-row');
      const sel = document.getElementById('ss-cinematic-select');
      const playBtn = document.getElementById('ss-cinematic-play');
      const enabled = CONFIG.cinematics?.enabled !== false && CONFIG.cinematics?.startScreenEntry !== false;
      if (!enabled) {
        row?.classList.add('hidden');
      } else if (sel && playBtn) {
        sel.innerHTML = '';
        const none = document.createElement('option');
        none.value = '';
        none.textContent = L('不播放（正常进入）', 'None (normal entry)');
        sel.appendChild(none);
        for (const sc of CINEMATIC_SCRIPTS) {
          const opt = document.createElement('option');
          opt.value = sc.id;
          opt.textContent = L(sc.title, sc.title);
          if (sc.description) opt.title = sc.description;
          sel.appendChild(opt);
        }
        playBtn.addEventListener('click', () => {
          if (!sel.value) return;
          enter(sel.value);
        });
      }
    }

    // 游戏开场（CONTROL 面板最左侧）：点一下全屏直接播放完整片头动画
    {
      const row = document.getElementById('ss-intro-row');
      const btn = document.getElementById('ss-intro-btn');
      const enabled = CONFIG.cinematics?.enabled !== false && CONFIG.cinematics?.startScreenEntry !== false;
      if (!enabled) {
        row?.classList.add('hidden');
      } else if (btn) {
        btn.addEventListener('click', () => enter('ds9-intro'));
      }
      if (enabled) {
        const voyBtn = document.getElementById('ss-voy-btn');
        if (voyBtn) voyBtn.addEventListener('click', () => enter('voyager-intro'));
      }
    }

    // ---------------- 画质设置：主场景抗锯齿（默认 MSAA 2x）+ 远距低模 LOD（默认关）
    // 永久保存到 localStorage；改动时通知主线程即时生效（见 main.js 的 main-aa-mode / far-lod-enabled 监听）。
    {
      const aaSel = document.getElementById('ss-main-aa');
      const AA_IDS = ['fxaa', 'msaa2', 'msaa4', 'msaa4_1x', 'off'];
      const savedAA = (() => { try { return localStorage.getItem('mainSceneAA'); } catch { return null; } })();
      let initAA = AA_IDS.includes(savedAA) ? savedAA : 'fxaa';
      try {
        const savedAAVer = +(localStorage.getItem('mainSceneAAVer') || 0);
        if (savedAAVer < 2) {
          initAA = 'fxaa';
          localStorage.setItem('mainSceneAA', 'fxaa');
          localStorage.setItem('mainSceneAAVer', '2');
        }
      } catch { /* 忽略 */ }
      if (aaSel) {
        aaSel.value = initAA;
        aaSel.addEventListener('change', () => {
          const v = AA_IDS.includes(aaSel.value) ? aaSel.value : 'fxaa';
          try { localStorage.setItem('mainSceneAA', v); localStorage.setItem('mainSceneAAVer', '2'); } catch { /* 忽略 */ }
          window.dispatchEvent(new CustomEvent('main-aa-mode', { detail: v }));
        });
      }
      const lodBtn = document.getElementById('ss-far-lod');
      const savedLod = (() => { try { const v = localStorage.getItem('farLodEnabled'); return v === null ? true : v === '1'; } catch { return true; } })();
      let lodOn = savedLod;
      const syncLodBtn = () => {
        if (!lodBtn) return;
        lodBtn.classList.toggle('on', lodOn);
        lodBtn.setAttribute('aria-pressed', String(lodOn));
        lodBtn.textContent = lodOn
          ? L('远距低模：开启（默认，省性能）', 'Far ship low LOD: ON (default, faster)')
          : L('远距低模：关闭（完整模型）', 'Far ship low LOD: OFF (full model)');
        lodBtn.title = lodOn
          ? L('当前开启：远处 AI 舰切换低模 LOD 代理，省 GPU；近处与本舰仍为完整模型', 'ON: distant AI ships use low-poly LOD proxies to save GPU; nearby ships and your own stay full detail')
          : L('当前关闭：远处 AI 舰也绘制完整模型（更精细，但舰队场景更耗 GPU）', 'OFF: distant AI ships also use full models (sharper, but heavier in fleet scenes)');
      };
      syncLodBtn();
      lodBtn?.addEventListener('click', () => {
        lodOn = !lodOn;
        try { localStorage.setItem('farLodEnabled', lodOn ? '1' : '0'); } catch { /* 忽略 */ }
        syncLodBtn();
        window.dispatchEvent(new CustomEvent('far-lod-enabled', { detail: lodOn }));
      });
      onLangChange(() => { syncLodBtn(); });
    }

    // ---------------- 贴图直出模式：所有飞船/空间站/内饰跳过光照直接输出贴图 + 彻底关闭主画面 HDR ----------------
    {
      const btn = document.getElementById('ss-unlit-textures');
      let unlitOn = false;
      try { unlitOn = localStorage.getItem('unlitTextures') === '1'; } catch { /* 忽略 */ }
      const syncBtn = () => {
        if (!btn) return;
        btn.classList.toggle('on', unlitOn);
        btn.setAttribute('aria-pressed', String(unlitOn));
        btn.textContent = unlitOn
          ? L('贴图直出：开启（无光照 · HDR 已关）', 'Texture direct: ON (unlit · HDR off)')
          : L('贴图直出：关闭（正常光照）', 'Texture direct: OFF (normal PBR lighting)');
        btn.title = unlitOn
          ? L('当前开启：飞船/空间站/内饰不参与光照与 PBR，直接输出贴图颜色；主画面 HDR 管线已彻底关闭（无 Bloom / 半浮点离屏）', 'ON: ships/stations/interiors skip lighting & PBR and output textures directly; main HDR pipeline fully disabled (no Bloom / HalfFloat offscreen)')
          : L('开启：所有飞船/空间站/内饰模型不做光照与 PBR，直接输出贴图颜色，同时彻底关闭主画面 HDR 管线；用于性能对比，行星表面保持正常渲染', 'ON: all ship/station/interior models skip lighting & PBR and output textures directly, and the main HDR pipeline is fully disabled; for performance comparison, planets stay normal');
      };
      syncBtn();
      btn?.addEventListener('click', () => {
        unlitOn = !unlitOn;
        try { localStorage.setItem('unlitTextures', unlitOn ? '1' : '0'); } catch { /* 忽略 */ }
        syncBtn();
        window.dispatchEvent(new CustomEvent('unlit-textures', { detail: unlitOn }));
      });
      onLangChange(() => { syncBtn(); });
    }

    // 帧率上限（120 / 60 / 30）：存 localStorage，并通知主循环即时生效（见 main.js 的 fpscap 监听）
    const fpsCapSelect = document.getElementById('ss-fps-cap');
    if (fpsCapSelect) {
      try {
        const savedCap = Number(localStorage.getItem('fpsCap'));
        fpsCapSelect.value = (savedCap === 120 || savedCap === 30 || savedCap === 60) ? String(savedCap) : '60';
      } catch { /* localStorage 不可用时按默认 60 */ }
      fpsCapSelect.addEventListener('change', () => {
        const v = Number(fpsCapSelect.value);
        const cap = (v === 120 || v === 30 || v === 60) ? v : 60;
        try { localStorage.setItem('fpsCap', String(cap)); } catch { /* 忽略 */ }
        window.dispatchEvent(new CustomEvent('fpscap', { detail: cap }));
      });
    }
    worldNewBtn?.addEventListener('click', () => openWorldPanel('create'));
    worldRenameBtn?.addEventListener('click', () => openWorldPanel('rename'));
    worldBlankBtn?.addEventListener('click', () => createWorld(false));
    worldCopyBtn?.addEventListener('click', () => createWorld(true));
    worldNameSaveBtn?.addEventListener('click', renameWorld);
    worldCancelBtn?.addEventListener('click', () => worldCreate?.classList.add('hidden'));

    searchInput?.addEventListener('input', () => { render(); });
    searchInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { searchInput.value = ''; render(); }
    });
    startBtn.addEventListener('click', enter);
    refreshBtn.addEventListener('click', refresh);
    openShipsBtn?.addEventListener('click', async () => {
      if (!window.shipAPI?.openShipsFolder) {
        hint.textContent = L('只能在 Electron 桌面版中打开', 'Only available in the Electron desktop app');
        return;
      }
      await window.shipAPI.openShipsFolder();
    });
    editBtn.addEventListener('click', () => { if (selected) openEditor(selected.classId); });
    deleteBtn.addEventListener('click', removeSelected);
    newShipBtn?.addEventListener('click', () => openEditor(null));
    sceneEditorBtn?.addEventListener('click', async () => {
      if (!window.shipAPI?.openSceneEditor) {
        hint.textContent = L('场景编辑器只能在 Electron 桌面版中打开', 'The Scene Editor is only available in the Electron desktop app');
        return;
      }
      const r = await window.shipAPI.openSceneEditor();
      if (!r?.ok) hint.textContent = L('场景编辑器打开失败：', 'Failed to open Scene Editor: ') + (r?.error || L('未知错误', 'unknown error'));
    });
    window.addEventListener('focus', onFocus);

    // 语言切换：按当前语言刷新按钮文字与所有动态内容
    const langBtn = document.getElementById('ss-lang');
    const syncLangBtn = () => { if (langBtn) langBtn.textContent = isEn() ? '中文' : 'EN'; };
    syncLangBtn();
    if (langBtn) langBtn.addEventListener('click', () => toggleLang());
    onLangChange(() => {
      syncLangBtn();
      syncTerrainBtn();
      render();
      refreshWorlds();
      refreshManager();
      refreshCampaigns();
    });

    if (worldApi) {
      refreshWorlds();
    } else {
      // 浏览器模式没有世界管理：隐藏世界栏
      root.querySelectorAll('.ss-world').forEach((el) => { el.style.display = 'none'; });
      if (worldCreate) worldCreate.style.display = 'none';
    }
    refreshCampaigns();
    if (window.shipAPI?.getShipsDir) {
      window.shipAPI.getShipsDir()
        .then((r) => { if (r?.ok) { shipsDir = r.dir; render(); } })
        .catch(() => { /* 浏览器模式没有目录 */ });
    }
    render();
    root.style.display = '';
  });
}
