// 开始界面：读取 ships/ 目录中的飞船，选择一艘进入游戏
import { normalizeShipDef, mergeShipInstance } from '../shared/ship/shipConfig.js';
import { placementOf, defaultOrbitKm, nearestBodyKeyHelio } from '../shared/scenario/scenario.js';
import { SOLAR_BY_KEY } from '../shared/solar/solarBodies.js';
import { GALAXY_PROFILES } from '../shared/galaxy/galaxyProfiles.js';
import { L, isEn, onLangChange, toggleLang } from '../shared/i18n.js';
import { readTerrainEnabled, writeTerrainEnabled, setTerrainEnabled } from '../shared/planet/terrain.js';
import { CONFIG } from '../shared/config.js';
import { CINEMATIC_SCRIPTS } from './cinematics/scripts/index.js';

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
    // 战役（JSON，叠加在当前世界场景上）
    const campaignSelect = document.getElementById('ss-campaign-select');
    const campaignInfo = document.getElementById('ss-campaign-info');
    const campaignApi = !!(window.shipAPI?.campaignsList && window.shipAPI?.readCampaign);
    let campaigns = [];
    let activeCampaignId = '';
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
      resolve({ def: hit, campaignId: activeCampaignId });
      return;
    }

    let selected = (preferredId && available.find((d) => d.id === preferredId && d.playable))
      ?? available.find((d) => d.playable) ?? available[0] ?? null;
    let cards = [];
    let byId = new Map(defs.map((d) => [d.id, d]));
    const collapsedGroups = new Set();

    const syncButtons = () => {
      startBtn.disabled = !selected?.playable;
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
      if (!selected) return;
      const cinematic = typeof arg === 'string' && arg ? arg : '';
      // 游戏开场：直接切成窗口全屏播放完整片头（结束/Esc 时由 main.js 的 finishCinematic 恢复窗口）
      if (cinematic === 'ds9-intro') {
        try { window.shipAPI?.setFullscreen?.(true); } catch { /* 忽略 */ }
        // 开场入口先盖一张黑底片名卡，挡住正常进游戏时的加载画面（避免先闪一下企业号），
        // 等导演真正 start() 接管（自带的黑场淡入）后再由 main.js 移除这张卡
        if (!document.getElementById('intro-boot-cover')) {
          const cover = document.createElement('div');
          cover.id = 'intro-boot-cover';
          cover.style.cssText = 'position:fixed;inset:0;z-index:99999;background:#000;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;color:#cfe0ff;font-family:"Times New Roman",serif;letter-spacing:0.32em;user-select:none;';
          cover.innerHTML = '<div style="font-size:clamp(22px,3.2vw,44px);font-weight:600;letter-spacing:0.42em;text-shadow:0 0 22px rgba(120,170,255,.55)">STAR TREK</div><div style="width:min(340px,44vw);height:1px;background:linear-gradient(90deg,transparent,#7fa8e6,transparent)"></div><div style="font-size:clamp(14px,1.6vw,24px);letter-spacing:0.55em;color:#9fbbe6">DEEP SPACE</div><div style="margin-top:10px;font-size:12px;letter-spacing:0.3em;color:#5c7396">OPENING SEQUENCE</div>';
          document.body.appendChild(cover);
        }
      }
      root.style.display = 'none';
      window.removeEventListener('focus', onFocus);
      window.shipAPI?.focusWindow?.();
      resolve({ def: selected, campaignId: activeCampaignId, cinematic: cinematic || undefined });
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

    // ---------------- 战役（读取 ships/campaigns/*.json，可叠加到任意世界上）
    function updateCampaignInfo() {
      if (!campaignInfo) return;
      const c = campaigns.find((x) => x.id === activeCampaignId);
      if (!c) { campaignInfo.textContent = ''; campaignInfo.title = ''; return; }
      const cnt = c.missingCount ? `${c.installedCount ?? c.shipCount} ${L('艘', 'ships')}${L(`（缺 ${c.missingCount} 艘将跳过）`, ` (missing ${c.missingCount}, skipped)`)}` : `+${c.shipCount} ${L('艘', 'ships')}`;
      const txt = c.description
        ? `${c.name} · ${cnt} · ${c.description}`
        : `${c.name} · ${cnt}`;
      campaignInfo.textContent = txt;
      campaignInfo.title = txt;
    }

    async function refreshCampaigns() {
      if (!campaignSelect) return;
      if (!campaignApi) {
        campaignSelect.innerHTML = `<option value="">${L('无（仅桌面版支持）', 'None (desktop only)')}</option>`;
        campaignSelect.disabled = true;
        return;
      }
      const r = await window.shipAPI.campaignsList();
      campaigns = (r?.ok ? r.campaigns : []) || [];
      campaignSelect.innerHTML = '';
      const none = document.createElement('option');
      none.value = '';
      none.textContent = L('无（原版世界）', 'None (vanilla world)');
      campaignSelect.appendChild(none);
      for (const c of campaigns) {
        const opt = document.createElement('option');
        opt.value = c.id;
        opt.textContent = `${c.name} · +${c.missingCount ? (c.installedCount ?? c.shipCount) : c.shipCount} ${L('艘', 'ships')}${c.missingCount ? L(`（缺 ${c.missingCount}）`, ` (${c.missingCount} missing)`) : ''}`;
        campaignSelect.appendChild(opt);
      }
      if (!campaigns.some((c) => c.id === activeCampaignId)) activeCampaignId = '';
      campaignSelect.value = activeCampaignId;
      campaignSelect.disabled = false;
      updateCampaignInfo();
    }
    campaignSelect?.addEventListener('change', () => {
      activeCampaignId = campaignSelect.value || '';
      try { localStorage.setItem('campaignId', activeCampaignId); } catch { /* 忽略 */ }
      updateCampaignInfo();
    });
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
