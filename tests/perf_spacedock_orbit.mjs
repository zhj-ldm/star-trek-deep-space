// 地球轨道空间站场景 · 奥德赛号近距环绕巡检：
// 开始界面选「银河级 · 奥德赛号」(world-1，对接地球轨道船坞) → 开始游戏 → 把镜头拉近到舰体旁
// → 持续左右+上下扫动拖动视角，逐帧采样帧时间，并记录渲染分项（draw call / 三角数 / 光源 / 材质）。
// 用法：node tests/perf_spacedock_orbit.mjs [--seconds=10] [--zoom=120] [--port=9411] [--out=tests/output/spacedock]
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
const ZOOM = Number(arg('zoom', '120'));
const PORT = Number(arg('port', '9411'));
const OUT = arg('out', path.join(ROOT, 'tests/output/spacedock'));
const TERRAIN = arg('terrain', '1') !== '0';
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

  // ---- 1. 开始界面：切世界 + 搜索选中奥德赛号
  let ss = null;
  for (let i = 0; i < 200; i++) {
    ss = await evalPage(`(() => { const r = document.getElementById('start-screen'); return { display: r ? getComputedStyle(r).display : null, cards: document.querySelectorAll('#ss-list .ss-card').length, worldId: document.getElementById('ss-world-select')?.value }; })()`).catch(() => null);
    if (ss && ss.display !== 'none' && ss.cards > 0) break;
    await sleep(500);
  }
  console.log('STARTSCREEN', JSON.stringify(ss));

  if (WORLD_ID && ss?.worldId !== WORLD_ID) {
    await evalPage(`(() => { const el = document.getElementById('ss-world-select'); el.value = ${JSON.stringify(WORLD_ID)}; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    for (let i = 0; i < 100; i++) {
      const cur = await evalPage(`document.getElementById('ss-world-select')?.value`).catch(() => null);
      const c = await evalPage(`document.querySelectorAll('#ss-list .ss-card').length`).catch(() => 0);
      if (cur === WORLD_ID && c > 0) break;
      await sleep(500);
    }
  }

  await evalPage(`(() => { const s = document.getElementById('ss-search'); s.value = ${JSON.stringify(CARD)}; s.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await sleep(700);

  // 地表地形开关：按需在开始界面打开（默认关闭），保证测试跑在开启地形的真实配置上
  const terrainState = await evalPage(`(() => {
    const btn = document.getElementById('ss-terrain-toggle');
    if (!btn) return { error: 'no toggle' };
    const want = ${TERRAIN};
    const cur = btn.getAttribute('aria-pressed') === 'true';
    if (cur !== want) btn.click();
    return { before: cur, after: btn.getAttribute('aria-pressed') === 'true', text: btn.textContent };
  })()`);
  console.log('TERRAIN', JSON.stringify(terrainState));

  const picked = await evalPage(`(() => {
    const cards = [...document.querySelectorAll('#ss-list .ss-card')];
    const c = cards.find((x) => x.title.includes(${JSON.stringify(CARD)})) || cards[0];
    if (!c) return { error: 'no card', titles: cards.map((x) => x.title).slice(0, 8) };
    c.click();
    return { title: c.title, startDisabled: document.getElementById('ss-start').disabled };
  })()`);
  console.log('PICKED', JSON.stringify(picked));
  if (picked?.error) throw new Error('card not found');
  await evalPage(`document.getElementById('ss-start').click()`);

  // ---- 2. 等进入世界
  let st = null;
  for (let i = 0; i < 300; i++) {
    st = await evalPage(`(() => { try { const f = window.__flight; return f ? { ship: f.playerDef?.id, cls: f.playerDef?.classId, aiShips: f.aiShips?.length ?? 0, docked: f.docking?.state?.dockedTo ?? null, win: [innerWidth, innerHeight] } : null; } catch { return null; } })()`).catch(() => null);
    if (st && st.aiShips > 0) break;
    await sleep(500);
  }
  console.log('INGAME', JSON.stringify(st), 'at', stamp());
  await sleep(6000); // 等地形/贴图/管线预热

  // ---- 3. 镜头拉近到奥德赛号旁（船体系环绕，近距离）
  const setup = await evalPage(`(() => {
    const f = window.__flight;
    f.rig.reset();
    f.rig.distance = ${ZOOM};
    f.rig.pitch = 0.22;
    f.rig.yaw = 0.35;
    return {
      ship: f.playerDef?.id, cls: f.playerDef?.classId,
      shipPos: [f.env.p[0], f.env.p[1], f.env.p[2]].map((v) => +v.toFixed(0)),
      dist: +f.rig.distance.toFixed(1),
      docked: !!f.docking?.state?.docked,
      backend: f.renderer?.backend?.isWebGPUBackend ? 'WebGPU' : 'WebGL2',
      dpr: +f.renderer.getPixelRatio().toFixed(2),
      totalAi: f.aiShips.length,
      terrain: localStorage.getItem('planetTerrainEnabled'),
      altitudeKm: +(f.env.altitude / 1000).toFixed(0),
    };
  })()`);
  console.log('SETUP', JSON.stringify(setup));
  await sleep(1500);

  // ---- 4. 一次场景扫描（谁在吃 draw call / 三角数）
  const scan = () => evalPage(`(() => {
    const f = window.__flight; const s = f.scene;
    let meshes = 0, visibleMeshes = 0, instanced = 0, tris = 0, lights = 0, pointLights = 0;
    const mats = new Set();
    s.traverse((o) => {
      if (o.isLight) { lights++; if (o.isPointLight) pointLights++; }
      if (!o.isMesh) return;
      meshes++;
      if (o.isInstancedMesh) instanced++;
      if (o.visible === false) return;
      visibleMeshes++;
      const g = o.geometry;
      const t = g?.index ? g.index.count / 3 : (g?.attributes?.position?.count ?? 0) / 3;
      tris += t * (o.isInstancedMesh ? o.count : 1);
      const mm = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of mm) if (m) mats.add(m.uuid);
    });
    const info = f.renderer.info;
    return {
      meshes, visibleMeshes, instanced, tris: Math.round(tris), lights, pointLights, materials: mats.size,
      render: info?.render ? { calls: info.render.calls, triangles: info.render.triangles } : null,
      memory: info?.memory ? { geometries: info.memory.geometries, textures: info.memory.textures } : null,
      rendererSize: [f.renderer.domElement?.width, f.renderer.domElement?.height],
    };
  })()`);

  const diag0 = await scan();
  console.log('SCAN', JSON.stringify(diag0));

  // ---- 5. 持续环绕旋转 + 逐帧采样
  await evalPage(`(() => {
    const f = window.__flight; const rig = f.rig;
    const sensY = rig.cfg.dragYawSensitivity_degPerPx || 0.35;
    const sensP = rig.cfg.dragPitchSensitivity_degPerPx || 0.28;
    const D2R = Math.PI / 180;
    window.__perfRun = { done: false, frames: [], t0: performance.now() };
    let last = performance.now(); let prevYaw = rig.yaw, prevPitch = rig.pitch;
    const dur = ${SECONDS * 1000};
    const tick = (now) => {
      const dt = now - last; last = now;
      const el = now - window.__perfRun.t0;
      if (el > 1200) window.__perfRun.frames.push(dt);
      const t = el / 1000;
      const yaw = rig.yaw + Math.sin(t * 1.25) * 65 * D2R;
      const pitch = 0.22 + Math.sin(t * 0.8 + 0.6) * 20 * D2R;
      rig.drag(-(yaw - prevYaw) / D2R / sensY, (pitch - prevPitch) / D2R / sensP);
      prevYaw = yaw; prevPitch = pitch;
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
      render: info.render ? { calls: info.render.calls, triangles: info.render.triangles } : null,
      memory: info.memory ? { geometries: info.memory.geometries, textures: info.memory.textures } : null,
    };
  })()`);
  console.log('PERF', JSON.stringify(stats));

  try { const img = await send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(OUT + '.png', Buffer.from(img.data, 'base64')); } catch {}
  save({ startScreen: ss, picked, ingame: st, setup, diag0, stats });
  console.log('SAVED', OUT + '.json');
} catch (e) {
  console.error('FAIL', e?.stack || e);
  save({ error: String(e?.stack || e) });
  process.exitCode = 1;
} finally {
  try { child?.kill(); } catch {}
}
