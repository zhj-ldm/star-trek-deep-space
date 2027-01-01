// 室内视角巡检：奥德赛号进入舰桥室内，环视旋转，逐帧采样帧时间。
// 全程静音、窗口不抢焦点，尽量不打扰用户其它工作。
// 用法：node tests/perf_interior_odyssey.mjs [--seconds=10] [--world=world-4] [--port=9611] [--out=tests/output/interior_odyssey]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (k, d) => {
  const a = process.argv.find((x) => x.startsWith(`--${k}=`));
  return a ? a.split('=')[1] : d;
};
const WORLD_ID = arg('world', 'world-4');
const CARD = arg('card', '奥德赛');
const SECONDS = Number(arg('seconds', '10'));
const PORT = Number(arg('port', '9611'));
const OUT = arg('out', path.join(ROOT, 'tests/output/interior_odyssey'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let child;
const logs = [];
const t0 = Date.now();
const stamp = () => `+${((Date.now() - t0) / 1000).toFixed(2)}s`;
const logLine = (type, text) => logs.push(`[${stamp()}][${type}] ${text}`);
const save = (extra = {}) => {
  try {
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(OUT + '.json', JSON.stringify({ card: CARD, ...extra, logs }, null, 2));
    fs.writeFileSync(OUT + '.log', logs.join('\n') + '\n');
  } catch (e) { console.error('SAVE_FAIL', e?.message || e); }
};

try {
  child = spawn(path.join(ROOT, 'node_modules/.bin/electron'), ['.', `--remote-debugging-port=${PORT}`], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
  });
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
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
  let seq = 0; const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.method === 'Runtime.consoleAPICalled') {
      const txt = (m.params.args || []).map((a) => (a.value !== undefined ? String(a.value) : (a.description ?? a.type))).join(' ');
      logLine('console.' + m.params.type, txt);
    } else if (m.method === 'Runtime.exceptionThrown') {
      logLine('exception', m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text || '?');
    }
    if (m.id == null) return;
    const p = pending.get(m.id); if (!p) return; pending.delete(m.id);
    if (m.error) p.reject(new Error(m.error.message)); else p.resolve(m.result);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq; pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); } }, 30000);
  });
  const evalPage = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result?.value;
  };
  await send('Runtime.enable');
  // 窗口移到屏幕外 & 不抢焦点：避免遮挡用户正在用的窗口
  try {
    const { windowId } = { windowId: undefined };
    void windowId;
    await send('Browser.setWindowBounds', { windowId: 1, bounds: { left: -4000, top: 0 } }).catch(() => {});
  } catch {}

  // 全程静音：BGM 与音效都拉到 0
  const mute = () => evalPage(`(() => {
    try { window.__bgmPlayer?.setVolume?.(0); } catch {}
    try { window.__bgmPlayer?.stop?.(); } catch {}
    try { if (window.__shipAudio) { window.__shipAudio.cfg = Object.assign({}, window.__shipAudio.cfg, { masterVolume: 0 }); if (window.__shipAudio.master) window.__shipAudio.master.gain.value = 0; window.__shipAudio.stopAll?.(); } } catch {}
    try { document.querySelectorAll('audio,video').forEach((m) => { m.muted = true; m.volume = 0; m.pause(); }); } catch {}
    return true;
  })()`).catch(() => false);
  await mute();

  // ---- 开始界面
  let ss = null;
  for (let i = 0; i < 200; i++) {
    ss = await evalPage(`(() => { const r = document.getElementById('start-screen'); return { display: r ? getComputedStyle(r).display : null, cards: document.querySelectorAll('#ss-list .ss-card').length, worldId: document.getElementById('ss-world-select')?.value }; })()`).catch(() => null);
    if (ss && ss.display !== 'none' && ss.cards > 0) break;
    await sleep(500);
  }
  await mute();
  if (WORLD_ID && ss?.worldId !== WORLD_ID) {
    await evalPage(`(() => { const el = document.getElementById('ss-world-select'); el.value = ${JSON.stringify(WORLD_ID)}; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    for (let i = 0; i < 100; i++) {
      const cur = await evalPage(`document.getElementById('ss-world-select')?.value`).catch(() => null);
      const c = await evalPage(`document.querySelectorAll('#ss-list .ss-card').length`).catch(() => 0);
      if (cur === WORLD_ID && c > 0) break;
      await sleep(500);
    }
  }
  await evalPage(`(() => { const b = document.getElementById('ss-terrain-toggle'); if (b && b.getAttribute('aria-pressed') !== 'true') b.click(); return true; })()`);
  await evalPage(`(() => { const s = document.getElementById('ss-search'); s.value = ${JSON.stringify(CARD)}; s.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await sleep(700);
  const picked = await evalPage(`(() => {
    const cards = [...document.querySelectorAll('#ss-list .ss-card')];
    const c = cards.find((x) => x.title.includes(${JSON.stringify(CARD)})) || cards[0];
    if (!c) return { error: 'no card' };
    c.click();
    return { title: c.title };
  })()`);
  await evalPage(`document.getElementById('ss-start').click()`);

  // ---- 等进入世界
  let st = null;
  for (let i = 0; i < 300; i++) {
    st = await evalPage(`(() => { try { const f = window.__flight; return f ? { ship: f.playerDef?.id, aiShips: f.aiShips?.length ?? 0 } : null; } catch { return null; } })()`).catch(() => null);
    if (st && st.aiShips > 0) break;
    await sleep(500);
  }
  console.log('INGAME', JSON.stringify(st), 'at', stamp());
  await mute();
  await sleep(7000);
  await mute();

  // ---- 切室内视角
  const interior = await evalPage(`(() => {
    const f = window.__flight;
    f.rig.reset();
    f.rig.distance = 120;
    const iv = window.__interior;
    if (!iv) return { error: 'no __interior' };
    const avail = iv.state;
    if (!avail.available) return { error: 'interior not available', state: avail };
    iv.toggle(true);
    iv.reset();
    return { on: iv.state.on, hasModel: iv.state.hasModel, carved: iv.state.carved, near: iv.state.near, fov: f.camera.fov };
  })()`);
  console.log('INTERIOR', JSON.stringify(interior));
  if (interior?.error) throw new Error(interior.error);
  await mute();
  await sleep(2500);
  await mute();

  const scan = () => evalPage(`(() => {
    const f = window.__flight; const s = f.scene;
    let meshes = 0, visibleMeshes = 0, tris = 0, lights = 0;
    const mats = new Set();
    s.traverse((o) => {
      if (o.isLight) lights++;
      if (!o.isMesh) return;
      meshes++;
      let vis = true;
      for (let p = o; p; p = p.parent) if (p.visible === false) { vis = false; break; }
      if (!vis) return;
      visibleMeshes++;
      const g = o.geometry;
      const t = g?.index ? g.index.count / 3 : (g?.attributes?.position?.count ?? 0) / 3;
      tris += t * (o.isInstancedMesh ? o.count : 1);
      const mm = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of mm) if (m) mats.add(m.uuid);
    });
    const info = f.renderer.info;
    return {
      meshes, visibleMeshes, tris: Math.round(tris), lights, materials: mats.size,
      render: { calls: info.render.calls, triangles: info.render.triangles },
      memory: { geometries: info.memory.geometries, textures: info.memory.textures },
      dpr: +f.renderer.getPixelRatio().toFixed(2),
      size: [f.renderer.domElement.width, f.renderer.domElement.height],
      fov: +f.camera.fov.toFixed(1), near: f.camera.near,
      interior: window.__interior?.state,
    };
  })()`);
  const diag0 = await scan();
  console.log('SCAN', JSON.stringify(diag0));

  // ---- 室内环视 + 采样
  await evalPage(`(() => {
    const iv = window.__interior;
    const base = iv.state.look;
    window.__perfRun = { done: false, frames: [], t0: performance.now() };
    let last = performance.now();
    const dur = ${SECONDS * 1000};
    const D2R = Math.PI / 180;
    const tick = (now) => {
      const dt = now - last; last = now;
      const el = now - window.__perfRun.t0;
      if (el > 1200) window.__perfRun.frames.push(dt);
      const t = el / 1000;
      iv.look(base.yaw + Math.sin(t * 1.2) * 40 * D2R, base.pitch + Math.sin(t * 0.85 + 0.5) * 16 * D2R);
      if (el < dur) requestAnimationFrame(tick);
      else window.__perfRun.done = true;
    };
    requestAnimationFrame(tick);
  })()`);

  for (let i = 0; i < SECONDS * 4 + 20; i++) {
    const done = await evalPage(`window.__perfRun?.done === true`).catch(() => false);
    if (done) break;
    await sleep(500);
  }
  await mute();

  const stats = await evalPage(`(() => {
    const f = window.__flight;
    const fr = window.__perfRun.frames.slice().sort((a, b) => a - b);
    const n = fr.length;
    const pct = (p) => fr[Math.min(n - 1, Math.max(0, Math.round((n - 1) * p)))];
    const avg = fr.reduce((a, b) => a + b, 0) / Math.max(1, n);
    const info = f.renderer.info;
    return {
      frames: n, avgFps: +(1000 / avg).toFixed(1), avgMs: +avg.toFixed(2),
      p50: +pct(0.5).toFixed(2), p95: +pct(0.95).toFixed(2), p99: +pct(0.99).toFixed(2), maxMs: +fr[n - 1].toFixed(1),
      over20: fr.filter((x) => x > 20).length, over33: fr.filter((x) => x > 33.3).length, over50: fr.filter((x) => x > 50).length,
      dpr: +f.renderer.getPixelRatio().toFixed(2),
      render: { calls: info.render.calls, triangles: info.render.triangles },
      memory: { geometries: info.memory.geometries, textures: info.memory.textures },
    };
  })()`);
  console.log('PERF', JSON.stringify(stats));

  try { const img = await send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(OUT + '.png', Buffer.from(img.data, 'base64')); } catch {}
  save({ picked, ingame: st, interior, diag0, stats });
  console.log('SAVED', OUT + '.json');
} catch (e) {
  console.error('FAIL', e?.stack || e);
  save({ error: String(e?.stack || e) });
  process.exitCode = 1;
} finally {
  // 彻底收尾：Electron 会派生多个 Helper 子进程，只 kill 主进程常留残影继续占 CPU 干扰后续测试
  try {
    if (child?.pid) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch {}
      try { child.kill('SIGKILL'); } catch {}
    }
  } catch {}
  await new Promise((r) => setTimeout(r, 800));
  const killed = await killLeftoverElectron();
  if (killed) console.log('CLEANUP', `killed ${killed} leftover electron process(es)`);
}

/** 按可执行路径精确匹配本项目的 Electron 进程并强杀（不误伤用户其它 Electron 应用） */
async function killLeftoverElectron() {
  const { execSync } = await import('node:child_process');
  try {
    const out = execSync('ps -Ao pid,command', { encoding: 'utf8' });
    const mine = out.split('\n').filter((l) => l.includes(path.join(ROOT, 'node_modules/electron/dist')));
    let n = 0;
    for (const line of mine) {
      const pid = Number(line.trim().split(/\s+/)[0]);
      if (pid && pid !== process.pid) { try { process.kill(pid, 'SIGKILL'); n++; } catch {} }
    }
    return n;
  } catch { return 0; }
}
