// 开始界面：读取 ships/ 目录中的飞船，选择一艘进入游戏
import { normalizeShipDef, mergeShipInstance } from '../shared/ship/shipConfig.js';

const FACTION_LABEL = { federation: '星际联邦', klingon: '克林贡帝国', romulan: '罗穆兰星际帝国' };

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

function cardHtml(def) {
  const markers = [];
  const rr = def.phaser.ring.radius_m;
  markers.push(`相位环 R${Math.round(Array.isArray(rr) ? Math.max(...rr) : rr)}`);
  markers.push(`鱼雷 ×${def.torpedo.launchers.length}`);
  markers.push(`弹匣 ${def.torpedo.magazine}`);
  if (def.warp.nacelles.length) markers.push(`曲速灯 ×${def.warp.nacelles.length}`);
  return `
    <div class="ss-name">${def.name}</div>
    <div class="ss-meta">
      <span>${def.class}</span>
      <span>${FACTION_LABEL[def.faction] ?? def.faction}</span>
      <span class="ss-role">可驾驶</span>
    </div>
    <div class="ss-markers">${markers.map((m) => `<i>${m}</i>`).join('')}</div>
    <div class="ss-id">ships/${def.classId} · ${def.id}</div>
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
    const openShipsBtn = document.getElementById('ss-open-ships');
    const refreshBtn = document.getElementById('ss-refresh');
    let shipsDir = '';

    if (!root || !list) {
      // 没有开始界面 DOM（旧页面）：直接选第一艘可玩船
      resolve(defs[0] ?? null);
      return;
    }

    const autoId = auto === true ? (defs.find((d) => d.playable)?.id ?? defs[0]?.id) : auto;
    if (autoId) {
      const hit = defs.find((d) => d.id === autoId) ?? defs[0] ?? null;
      root.style.display = 'none';
      resolve(hit);
      return;
    }

    let selected = defs.find((d) => d.playable) ?? defs[0] ?? null;
    let cards = [];

    const syncButtons = () => {
      startBtn.disabled = !selected?.playable;
      editBtn.disabled = !selected;
      deleteBtn.disabled = !selected;
    };

    const render = () => {
      list.innerHTML = '';
      cards = [];
      if (!defs.length) {
        selected = null;
        list.innerHTML = `<div class="ss-empty">还没有可驾驶的飞船<br/>请把 ships 文件夹放到：<br/><b>${shipsDir || '（打开飞船文件夹查看位置）'}</b><br/>点下方「打开飞船文件夹」可直接打开</div>`;
        hint.textContent = '未找到飞船';
        startBtn.disabled = true;
        editBtn.disabled = true;
        deleteBtn.disabled = true;
        return;
      }
      if (!defs.some((d) => d.id === selected?.id)) {
        selected = defs.find((d) => d.playable) ?? defs[0];
      }
      for (const def of defs) {
        const card = document.createElement('button');
        card.type = 'button';
        card.className = 'ss-card' + (selected?.id === def.id ? ' on' : '');
        card.innerHTML = cardHtml(def);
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
    const onFocus = () => { /* 编辑器保存后返回：刷新列表 */ refresh(); };

    async function refresh() {
      if (!root || root.style.display === 'none') return;
      defs = await loadShipCatalog();
      if (!defs.some((d) => d.id === selected?.id)) selected = defs[0] ?? null;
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

    startBtn.addEventListener('click', enter);
    refreshBtn.addEventListener('click', refresh);
    openShipsBtn?.addEventListener('click', async () => {
      if (!window.shipAPI?.openShipsFolder) { hint.textContent = '只能在 Electron 桌面版中打开'; return; }
      await window.shipAPI.openShipsFolder();
    });
    editBtn.addEventListener('click', () => { if (selected) openEditor(selected.classId); });
    deleteBtn.addEventListener('click', removeSelected);
    newShipBtn?.addEventListener('click', () => openEditor(null));
    window.addEventListener('focus', onFocus);

    if (window.shipAPI?.getShipsDir) {
      window.shipAPI.getShipsDir()
        .then((r) => { if (r?.ok) { shipsDir = r.dir; render(); } })
        .catch(() => { /* 浏览器模式没有目录 */ });
    }
    render();
    root.style.display = '';
  });
}
