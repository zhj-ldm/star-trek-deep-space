// Galor 室内拖动性能复现：正常启动 → 开始界面选「CAD Galor 01」（卡达西主星 · 对接 CAD Shipyard 01）
// → 开始游戏 → 先测室外，再按 I 进室内测拖动；采样帧时间并抓取控制台日志。
// 用法：node tests/perf_interior_galor.mjs [--seconds=6] [--port=9401] [--out=tests/output/interior_galor]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (k, d) => {
  const a = process.argv.find((x) => x.startsWith(`--${k}=`));
  return a ? a.split('=')[1] : d;
};
const WORLD_ID = arg('world', 'world-1');
const SHIP_CARD = arg('card', 'galor 2');
const SECONDS = Number(arg('seconds', '6'));
const PORT = Number(arg('port', '9401'));
const OUT = arg('out', path.join(ROOT, 'tests/output/interior_galor'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let child;
const logs = [];
const t0 = Date.now();
const stamp = () => `+${((Date.now() - t0) / 1000).toFixed(2)}s`;
const logLine = (type, text) => logs.push(`[${stamp()}][${type}] ${text}`);
const save = (extra = {}) => {
  try {
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(OUT + '.json', JSON.stringify({ card: SHIP_CARD, ...extra, logs }, null, 2));
    fs.writeFileSync(OUT + '.log', logs.join('\n') + '\n');
  } catch (e) { console.error('SAVE_FAIL', e?.message || e); }
};

try {
  child = spawn(path.join(ROOT, 'node_modules/.bin/electron'), ['.', `--remote-debugging-port=${PORT}`], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let childExited = null;
  child.on('exit', (code, sig) => { childExited = { code, sig }; logLine('child-exit', `${code} ${sig}`); });
  child.stdout.on('data', (d) => String(d).split(/\r?\n/).filter(Boolean).forEach((s) => logLine('stdout', s)));
  child.stderr.on('data', (d) => String(d).split(/\r?\n/).filter(Boolean).forEach((s) => logLine('stderr', s)));

  let target = null;
  for (let i = 0; i < 240 && !target; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
      target = list.find((t) => t.type === 'page' && String(t.url).includes('index.html'));
    } catch {}
    if (!target) await sleep(400);
  }
  if (!target) throw new Error('CDP target not found');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let wsClosed = false;
  ws.addEventListener('close', () => { wsClosed = true; logLine('ws', 'closed'); });
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
  let seq = 0; const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.method === 'Runtime.consoleAPICalled') {
      const txt = (m.params.args || []).map((a) => (a.value !== undefined ? String(a.value) : (a.description ?? a.type))).join(' ');
      logLine('console.' + m.params.type, txt);
    } else if (m.method === 'Runtime.exceptionThrown') {
      logLine('exception', m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text || '?');
    } else if (m.method === 'Inspector.targetCrashed') {
      logLine('crash', 'renderer target crashed');
    }
    if (m.id == null) return;
    const p = pending.get(m.id); if (!p) return; pending.delete(m.id);
    if (m.error) p.reject(new Error(m.error.message)); else p.resolve(m.result);
  });
  ws.addEventListener('close', () => { for (const p of pending.values()) p.reject(new Error('CDP closed')); pending.clear(); });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    if (wsClosed) return reject(new Error('CDP closed'));
    const id = ++seq; pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); } }, 30000);
  });
  const evalPage = async (expression, timeoutMs = 20000) => {
    const r = await Promise.race([
      send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }),
      sleep(timeoutMs).then(() => { throw new Error('eval timeout: ' + expression.slice(0, 80)); }),
    ]);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result?.value;
  };
  await send('Runtime.enable');

  // ---- 1. 开始界面
  let ss = null;
  for (let i = 0; i < 160; i++) {
    ss = await evalPage(`(() => { const r = document.getElementById('start-screen'); return { display: r ? getComputedStyle(r).display : null, cards: document.querySelectorAll('#ss-list .ss-card').length, world: document.getElementById('ss-world-select')?.selectedOptions?.[0]?.textContent, worldId: document.getElementById('ss-world-select')?.value, fpsCap: document.getElementById('ss-fps-cap')?.value, lsCap: localStorage.getItem('fpsCap') }; })()`).catch(() => null);
    if (ss && ss.display !== 'none' && ss.cards > 0) break;
    await sleep(500);
  }
  console.log('STARTSCREEN', JSON.stringify(ss));

  // ---- 1.5 切到指定世界（world-1：卡达西主星对接 cadshipyard 的 galor 2 / galor 3）
  if (WORLD_ID && ss?.worldId !== WORLD_ID) {
    await evalPage(`(() => { const el = document.getElementById('ss-world-select'); el.value = ${JSON.stringify(WORLD_ID)}; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    for (let i = 0; i < 80; i++) {
      const cur = await evalPage(`document.getElementById('ss-world-select')?.value`).catch(() => null);
      const c = await evalPage(`document.querySelectorAll('#ss-list .ss-card').length`).catch(() => 0);
      if (cur === WORLD_ID && c > 0 && c < 100) break;
      await sleep(500);
    }
    ss = await evalPage(`(() => { const r = document.getElementById('start-screen'); return { display: r ? getComputedStyle(r).display : null, cards: document.querySelectorAll('#ss-list .ss-card').length, world: document.getElementById('ss-world-select')?.selectedOptions?.[0]?.textContent, worldId: document.getElementById('ss-world-select')?.value, fpsCap: document.getElementById('ss-fps-cap')?.value, lsCap: localStorage.getItem('fpsCap') }; })()`);
    console.log('WORLD_SWITCHED', JSON.stringify(ss));
  }

  // ---- 2. 搜索并选卡达西主星对接空间站的那艘 Galor
  await evalPage(`(() => { const s = document.getElementById('ss-search'); s.value = ${JSON.stringify(SHIP_CARD)}; s.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await sleep(600);
  const picked = await evalPage(`(() => { const cards = [...document.querySelectorAll('#ss-list .ss-card')]; const c = cards.find((x) => x.title.startsWith(${JSON.stringify(SHIP_CARD)} + ' ·')) || cards.find((x) => x.title.includes(${JSON.stringify(SHIP_CARD)})); if (!c) return { error: 'card not found', titles: cards.map((x) => x.title).slice(0, 10) }; c.click(); return { title: c.title, startDisabled: document.getElementById('ss-start').disabled, hint: document.getElementById('ss-hint').textContent }; })()`);
  console.log('PICKED', JSON.stringify(picked));
  if (!picked || picked.error || (picked.title && !/Cardassia|卡达西|对接/i.test(picked.title))) console.log('WARN_PICK', JSON.stringify(picked));
  if (picked?.error) throw new Error(picked.error);
  await evalPage(`document.getElementById('ss-start').click()`);

  // ---- 3. 等游戏加载（内饰模型已加载 + 世界单位构建完成；挖空在第一次按 I 时才做）
  let st = null;
  for (let i = 0; i < 240; i++) {
    st = await evalPage(`(() => { try { const s = window.__interior?.state; const pg = window.__flight?.playerDef; return s ? { on: s.on, hasModel: s.hasModel, carved: s.carved, ship: pg?.classId ?? pg?.id ?? null, playerId: pg?.id ?? null, model: pg?.interior?.model ?? null, altitude: +(window.__flight?.env?.altitude ?? 0).toFixed(0), aiShips: window.__flight?.aiShips?.length ?? 0, win: [innerWidth, innerHeight], canvas: [document.querySelector('canvas')?.width, document.querySelector('canvas')?.height] } : null; } catch { return null; } })()`).catch(() => null);
    if (st && st.hasModel && st.aiShips > 0 && logs.some((l) => l.includes('SHIP_READY'))) break;
    await sleep(500);
  }
  console.log('INGAME', JSON.stringify(st), 'at', stamp());
  await sleep(3000);
  if (await evalPage(`window.__interior?.state?.on === true`)) {
    // 万一快照恢复时已在室内，先退回室外
    await evalPage(`window.__interior.toggle(false)`);
    await sleep(1000);
  }

  const win = st?.win ?? [1440, 900];
  const diag = () => evalPage(`(() => { const f = window.__flight; const s = f.scene; let lights = 0, pointLights = 0, meshes = 0; s.traverse((o) => { if (o.isLight) { lights++; if (o.isPointLight) pointLights++; } if (o.isMesh) meshes++; }); const info = f.renderer.info; return { interiorOn: f.isInteriorView?.(), lights, pointLights, meshes, aiShips: f.aiShips?.length, render: info?.render ? { calls: info.render.calls, triangles: info.render.triangles } : null, dpr: +f.renderer.getPixelRatio().toFixed(2), canvas: [f.renderer.domElement?.width, f.renderer.domElement?.height], backend: f.renderer.backend?.isWebGPUBackend ? 'WebGPU' : 'WebGL2', look: window.__interior.state.look, near: f.camera.near }; })()`);

  // 真实鼠标拖动 + 逐帧采样
  const measure = async (label) => {
    await evalPage(`(() => { window.__frames = []; window.__mark = 'idle'; window.__stopSampler = false; let last = performance.now(); const tick = (now) => { const dt = now - last; last = now; window.__frames.push({ mark: window.__mark, dt }); if (!window.__stopSampler) requestAnimationFrame(tick); }; requestAnimationFrame(tick); return true; })()`);
    await sleep(2500);
    await evalPage(`window.__mark = 'drag'`);
    const cx = Math.round(win[0] / 2), cy = Math.round(win[1] / 2);
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', buttons: 1, clickCount: 1 });
    const d0 = Date.now();
    while (Date.now() - d0 < SECONDS * 1000) {
      const t = (Date.now() - d0) / 1000;
      const x = Math.round(cx + Math.sin(t * 1.6) * win[0] * 0.28);
      const y = Math.round(cy + Math.sin(t * 0.9 + 0.5) * win[1] * 0.2);
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 });
      await sleep(16);
    }
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button: 'left', buttons: 0 });
    await evalPage(`window.__mark = 'after'`);
    await sleep(1000);
    await evalPage(`window.__stopSampler = true`);
    const stats = await evalPage(`(() => { const frames = window.__frames || []; const calc = (mark) => { const a = frames.filter((x) => x.mark === mark).map((x) => x.dt); const b = a.slice().sort((p, q) => p - q); const n = b.length; if (!n) return null; const pct = (p) => +b[Math.min(n - 1, Math.max(0, Math.round((n - 1) * p)))].toFixed(1); const avg = a.reduce((p, q) => p + q, 0) / n; return { frames: n, avgFps: +(1000 / avg).toFixed(1), avgMs: +avg.toFixed(1), p50: pct(0.5), p95: pct(0.95), p99: pct(0.99), maxMs: +b[n - 1].toFixed(1), over33: a.filter((x) => x > 33.3).length, over50: a.filter((x) => x > 50).length }; }; return { idle: calc('idle'), drag: calc('drag'), after: calc('after'), look: window.__interior.state.look }; })()`);
    console.log('STATS_' + label, JSON.stringify(stats));
    return stats;
  };

  // ---- 4. 室外基线
  const diagExt = await diag();
  console.log('DIAG_EXT', JSON.stringify(diagExt));
  const statsExt = await measure('EXT');

  // ---- 5. 按 I 进室内（第一次会同步做 CSG 挖空），等待 carved
  console.log('PRESS_I at', stamp());
  await evalPage(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'i', code: 'KeyI', bubbles: true })); window.dispatchEvent(new KeyboardEvent('keyup', { key: 'i', code: 'KeyI', bubbles: true })); true`);
  let st2 = null;
  for (let i = 0; i < 120; i++) {
    st2 = await evalPage(`(() => ({ ...window.__interior.state, playerId: window.__flight?.playerDef?.id }))()`).catch(() => null);
    if (st2?.on && st2?.carved) break;
    await sleep(500);
  }
  console.log('INTERIOR', JSON.stringify(st2), 'at', stamp());
  if (!st2?.on) throw new Error('未进入室内视角');
  await sleep(2500);
  const diagInt = await diag();
  console.log('DIAG_INT', JSON.stringify(diagInt));
  const statsInt = await measure('INT');
  try { const img = await send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(OUT + '.png', Buffer.from(img.data, 'base64')); } catch {}

  save({ startScreen: ss, picked, ingame: st, diagExt, statsExt, interior: st2, diagInt, statsInt, childExited });
  console.log('SAVED', OUT + '.json', 'logs', logs.length);
} catch (e) {
  console.error('FAIL', e?.stack || e);
  save({ error: String(e?.stack || e) });
  process.exitCode = 1;
} finally {
  try { child?.kill(); } catch {}
}