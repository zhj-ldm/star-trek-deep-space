// 开始界面：读取 ships/ 目录中的飞船，选择一艘进入游戏
import { normalizeShipDef, mergeShipInstance } from '../shared/ship/shipConfig.js';
import { placementOf, defaultOrbitKm, nearestBodyKeyHelio } from '../shared/scenario/scenario.js';
import { SOLAR_BY_KEY } from '../shared/solar/solarBodies.js';

const FACTION_LABEL = { federation: '星际联邦', klingon: '克林贡帝国', romulan: '罗穆兰星际帝国' };
const planetName = (key) => SOLAR_BY_KEY[key]?.name?.split(' ')[0] ?? String(key ?? '地球');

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
  if (!explicit) return '地球 · 地面起飞（未部署到场景）';
  const p = placementOf(def);
  const planet = planetName(placementPlanet(def, byId));
  if (def.dockedTo) {
    const t = byId?.get(def.dockedTo.targetId);
    return `${planet} · 停靠 ${t?.shortName ?? t?.name ?? def.dockedTo.targetId}`;
  }
  if (p === 'patrol') return `${planet}附近 · 曲速巡逻`;
  if (p === 'fixed') {
    return def.fixed?.bodyKey ? `${planet}附近 · 定点` : `深空定点 · 最近 ${planet}`;
  }
  const key = def.orbit?.bodyKey ?? 'earth';
  const alt = Math.round((def.orbit?.alt_m ?? defaultOrbitKm(key) * 1000) / 1000);
  if (def.orbit?.aboveStart) return `${planet}上方定点 · ${alt} km`;
  const dir = def.orbit?.direction === 'retrograde' ? '逆向' : '正向';
  return `${planet}轨道 · ${alt} km · ${dir}`;
}

/** 读取飞船列表：Electron 下走 IPC（能扫描目录），浏览器下走 manifest */
export async function loadShipCatalog() {
  try {
    if (window.shipAPI?.listShips) {
      const r = await window.shipAPI.listShips();
      if (r?.ok && Array.isArray(r.ships) && r.ships.length) {
        return r.ships.map(normalizeShipDef);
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

function cardHtml(def, byId) {
  return `
    <div class="ss-name">${def.shortName ?? def.name}</div>
    <div class="ss-place">${placementText(def, byId)}</div>
    <div class="ss-meta">
      <span>${def.class}</span>
      <span>${FACTION_LABEL[def.faction] ?? def.faction}</span>
      <span class="ss-role">${def.playable ? '可驾驶' : '不可驾驶'}</span>
    </div>
  `;
}

/**
 * 显示开始界面。返回选中的飞船配置。
 * auto：测试/命令行跳过的自动选择（传 id 或 true）。
 */
export function presentStartScreen(defs, { auto = null } = {}) {
  // 不再按“角色”筛选：每一艘飞船都可以驾驶，也不再限定为友军/敌军
  return new Promise((resolve) => {
    const root = document.getElementById('start-screen');
    const list = document.getElementById('ss-list');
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
      resolve(hit);
      return;
    }

    let selected = available.find((d) => d.playable) ?? available[0] ?? null;
    let cards = [];
    let byId = new Map(defs.map((d) => [d.id, d]));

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
      if (!defs.length) {
        selected = null;
        list.innerHTML = `<div class="ss-empty">还没有飞船<br/>请把 ships 文件夹放到：<br/><b>${shipsDir || '（打开飞船文件夹查看位置）'}</b><br/>点下方「打开飞船文件夹」可直接打开</div>`;
        hint.textContent = '未找到飞船';
        startBtn.disabled = true;
        editBtn.disabled = true;
        deleteBtn.disabled = true;
        return;
      }
      if (!available.length) {
        selected = null;
        list.innerHTML = `<div class="ss-empty">场景里还没有部署可驾驶单位<br/>请先打开「场景编辑器」，把飞船/空间站放到星球轨道、定点或停靠位置。</div>`;
        hint.textContent = '没有已部署单位 · 请使用场景编辑器';
        startBtn.disabled = true;
        editBtn.disabled = true;
        deleteBtn.disabled = true;
        return;
      }
      if (!available.some((d) => d.id === selected?.id)) {
        selected = available.find((d) => d.playable) ?? available[0] ?? null;
      }
      for (const def of available) {
        const card = document.createElement('button');
        card.type = 'button';
        card.className = 'ss-card' + (selected?.id === def.id ? ' on' : '');
        card.innerHTML = cardHtml(def, byId);
        card.addEventListener('click', () => {
          selected = def;
          for (const c of cards) c.classList.toggle('on', c === card);
          syncButtons();
          hint.textContent = def.playable ? `已选择 ${def.name}` : `${def.name} 未标记为可驾驶`;
        });
        card.addEventListener('dblclick', () => { if (def.playable) enter(); });
        list.appendChild(card);
        cards.push(card);
      }
      hint.textContent = selected ? `已选择 ${selected.name}` : '请选择一艘飞船';
      syncButtons();
    };

    const enter = () => {
      if (!selected) return;
      root.style.display = 'none';
      window.removeEventListener('focus', onFocus);
      window.shipAPI?.focusWindow?.();
      resolve(selected);
    };
    const onFocus = () => {
      /* 编辑器保存后返回：刷新列表、各世界单位数与飞船管理 */
      refresh();
      refreshWorlds();
      refreshManager();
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
        if (!r?.ok) hint.textContent = '编辑器打开失败：' + (r?.error || '未知错误');
      } else {
        hint.textContent = '编辑器只能在 Electron 桌面版中打开';
      }
    };

    const removeSelected = async () => {
      if (!selected) return;
      if (!window.shipAPI?.deleteShip) { hint.textContent = '只能在 Electron 桌面版中删除'; return; }
      const name = selected.name;
      startBtn.disabled = true;
      editBtn.disabled = true;
      deleteBtn.disabled = true;
      const r = await window.shipAPI.deleteShip({ id: selected.id, classId: selected.classId, name });
      if (r?.ok) {
        hint.textContent = `已删除 ${name}`;
        await refresh();
      } else if (!r?.canceled) {
        hint.textContent = '删除失败：' + (r?.error || '未知错误');
        syncButtons();
      }
    };

    // ---------------- 飞船管理（按型号管理“可在场景里引用”的飞船）
    async function refreshManager() {
      if (!manager || manager.classList.contains('hidden')) return;
      if (!window.shipAPI?.listClasses) {
        managerHint.textContent = '只能在 Electron 桌面版管理飞船';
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
        managerList.innerHTML = '<div class="ss-mgr-empty">还没有制作完成的飞船。<br/>点右上角「＋ 制作新飞船」开始。</div>';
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
        meta.textContent = `${c.classId} · ${c.kind === 'station' ? '空间站' : '飞船'}`
          + (c.class ? ` · ${c.class}` : '')
          + (count ? ` · 当前世界部署 ${count} 艘` : '');
        main.append(name, meta);

        const btns = document.createElement('div');
        btns.className = 'ss-mgr-btns';
        const edit = document.createElement('button');
        edit.type = 'button';
        edit.dataset.act = 'edit';
        edit.textContent = '重编辑';
        edit.addEventListener('click', () => { openEditor(c.classId); });
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'danger';
        del.dataset.act = 'delete';
        del.textContent = '删除';
        del.addEventListener('click', () => removeClass(c));
        btns.append(edit, del);
        row.append(main, btns);
        managerList.appendChild(row);
      }
    }

    async function removeClass(c) {
      if (!window.shipAPI?.deleteClass) return;
      managerHint.textContent = `正在删除「${c.name ?? c.classId}」…`;
      const r = await window.shipAPI.deleteClass(c.classId);
      if (r?.ok) {
        managerHint.textContent = `已删除「${c.name ?? c.classId}」及其在所有世界中的部署`;
        await refresh();
        await refreshManager();
      } else if (r?.canceled) {
        managerHint.textContent = '已取消删除';
      } else {
        managerHint.textContent = '删除失败：' + (r?.error || '未知错误');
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
      if (!r?.ok) { hint.textContent = '读取世界列表失败：' + (r?.error || '未知错误'); return; }
      worlds = r.worlds || [];
      activeWorldId = r.activeWorldId;
      worldSelect.innerHTML = '';
      for (const w of worlds) {
        const opt = document.createElement('option');
        opt.value = w.id;
        opt.textContent = `${w.name} · ${w.count} 个单位`;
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
        ? '新的世界名称'
        : '世界名称，例如：世界二 · 联邦边境';
      worldNameInput.focus();
      worldNameInput.select();
    }

    /** 新建世界：copy=true 复制当前世界（在基础上改），false 从零创建 */
    async function createWorld(copy) {
      if (!worldApi) return;
      const name = String(worldNameInput.value || '').trim();
      if (!name) { hint.textContent = '请先给新世界起个名字'; worldNameInput.focus(); return; }
      worldBlankBtn.disabled = true;
      worldCopyBtn.disabled = true;
      const r = await window.shipAPI.worldsCreate({ name, copyFrom: copy ? activeWorldId : null });
      worldBlankBtn.disabled = false;
      worldCopyBtn.disabled = false;
      if (!r?.ok) { hint.textContent = '新建世界失败：' + (r?.error || '未知错误'); return; }
      worldCreate.classList.add('hidden');
      activeWorldId = r.activeWorldId;
      await refresh();
      await refreshWorlds();
      hint.textContent = copy
        ? `已复制原世界 →「${name}」；可在场景编辑器里继续修改`
        : `已创建空白世界「${name}」；请用场景编辑器部署单位`;
    }

    async function renameWorld() {
      if (!worldApi) return;
      const name = String(worldNameInput.value || '').trim();
      if (!name) { hint.textContent = '世界名称不能为空'; worldNameInput.focus(); return; }
      const r = await window.shipAPI.worldsRename({ id: activeWorldId, name });
      if (!r?.ok) { hint.textContent = '改名失败：' + (r?.error || '未知错误'); return; }
      worldCreate.classList.add('hidden');
      await refreshWorlds();
      hint.textContent = `当前世界已命名为「${name}」`;
    }

    async function switchWorld(id) {
      if (!worldApi || !id || id === activeWorldId) return;
      worldSelect.disabled = true;
      const r = await window.shipAPI.worldsActivate(id);
      worldSelect.disabled = false;
      if (!r?.ok) {
        hint.textContent = '切换世界失败：' + (r?.error || '未知错误');
        await refreshWorlds();
        return;
      }
      activeWorldId = r.activeWorldId;
      await refresh();
      await refreshWorlds();
      hint.textContent = `已进入「${r.world?.name ?? id}」· 原世界已保存`;
    }

    worldSelect?.addEventListener('change', () => switchWorld(worldSelect.value));
    worldNewBtn?.addEventListener('click', () => openWorldPanel('create'));
    worldRenameBtn?.addEventListener('click', () => openWorldPanel('rename'));
    worldBlankBtn?.addEventListener('click', () => createWorld(false));
    worldCopyBtn?.addEventListener('click', () => createWorld(true));
    worldNameSaveBtn?.addEventListener('click', renameWorld);
    worldCancelBtn?.addEventListener('click', () => worldCreate?.classList.add('hidden'));

    startBtn.addEventListener('click', enter);
    refreshBtn.addEventListener('click', refresh);
    openShipsBtn?.addEventListener('click', async () => {
      if (!window.shipAPI?.openShipsFolder) { hint.textContent = '只能在 Electron 桌面版中打开'; return; }
      await window.shipAPI.openShipsFolder();
    });
    editBtn.addEventListener('click', () => { if (selected) openEditor(selected.classId); });
    deleteBtn.addEventListener('click', removeSelected);
    newShipBtn?.addEventListener('click', () => openEditor(null));
    sceneEditorBtn?.addEventListener('click', async () => {
      if (!window.shipAPI?.openSceneEditor) {
        hint.textContent = '场景编辑器只能在 Electron 桌面版中打开';
        return;
      }
      const r = await window.shipAPI.openSceneEditor();
      if (!r?.ok) hint.textContent = '场景编辑器打开失败：' + (r?.error || '未知错误');
    });
    window.addEventListener('focus', onFocus);

    if (worldApi) {
      refreshWorlds();
    } else {
      // 浏览器模式没有世界管理：隐藏世界栏
      const bar = root.querySelector('.ss-world');
      if (bar) bar.style.display = 'none';
      if (worldCreate) worldCreate.style.display = 'none';
    }
    if (window.shipAPI?.getShipsDir) {
      window.shipAPI.getShipsDir()
        .then((r) => { if (r?.ok) { shipsDir = r.dir; render(); } })
        .catch(() => { /* 浏览器模式没有目录 */ });
    }
    render();
    root.style.display = '';
  });
}
