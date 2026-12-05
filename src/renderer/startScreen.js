// 开始界面：读取 ships/ 目录中的飞船，选择一艘进入游戏
import { normalizeShipDef, mergeShipInstance } from '../shared/ship/shipConfig.js';

const ROLE_LABEL = { player: '旗舰', friendly: '友舰', enemy: '敌舰' };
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
      <span class="ss-role ${def.role}">${ROLE_LABEL[def.role] ?? def.role}</span>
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
  // 只有 player 舰可驾驶；同级的友舰/敌舰不进入可选列表
  defs = defs.filter((d) => d.role === 'player');
  return new Promise((resolve) => {
    const root = document.getElementById('start-screen');
    const list = document.getElementById('ss-list');
    const hint = document.getElementById('ss-hint');
    const startBtn = document.getElementById('ss-start');
    const editorBtn = document.getElementById('ss-editor');
    const refreshBtn = document.getElementById('ss-refresh');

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

    let selected = defs.find((d) => d.role === 'player' && d.playable) ?? defs[0] ?? null;
    let cards = [];

    const render = () => {
      list.innerHTML = '';
      cards = [];
      if (!defs.length) {
        list.innerHTML = '<div class="ss-empty">ships/ 目录里没有可用的飞船<br/>可用 <b>飞船编辑器</b> 新建</div>';
        hint.textContent = '未找到飞船配置';
        startBtn.disabled = true;
        return;
      }
      for (const def of defs) {
        const card = document.createElement('button');
        card.type = 'button';
        card.className = 'ss-card' + (selected?.id === def.id ? ' on' : '');
        card.innerHTML = cardHtml(def);
        card.addEventListener('click', () => {
          selected = def;
          for (const c of cards) c.classList.toggle('on', c === card);
          startBtn.disabled = false;
          hint.textContent = def.playable ? `已选择 ${def.name}` : `${def.name} 未标记为可驾驶`;
        });
        card.addEventListener('dblclick', () => { if (def.playable) enter(); });
        list.appendChild(card);
        cards.push(card);
      }
      hint.textContent = selected ? `已选择 ${selected.name}` : '请选择一艘飞船';
      startBtn.disabled = !selected?.playable;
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
      const next = (await loadShipCatalog()).filter((d) => d.role === 'player');
      if (!next.length) return;
      defs = next;
      if (!defs.some((d) => d.id === selected?.id)) selected = defs[0];
      render();
    }

    startBtn.addEventListener('click', enter);
    refreshBtn.addEventListener('click', refresh);
    editorBtn.addEventListener('click', async () => {
      if (window.shipAPI?.openEditor) {
        const r = await window.shipAPI.openEditor();
        if (!r?.ok) hint.textContent = '编辑器打开失败：' + (r?.error || '未知错误');
      } else {
        hint.textContent = '编辑器只能在 Electron 桌面版中打开';
      }
    });
    window.addEventListener('focus', onFocus);

    render();
    root.style.display = '';
  });
}
