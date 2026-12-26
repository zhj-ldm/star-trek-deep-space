// 火星站点群性能测试：把玩家瞬移到站点群中心站点旁，视角拉远，持续环绕拖动相机，统计帧时间。
// 用法：node tests/perf_mars_cluster.mjs [--seconds=10] [--zoom=4200] [--port=9381]
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (k, d) => {
  const a = process.argv.find((x) => x.startsWith(`--${k}=`));
  return a ? a.split('=')[1] : d;
};
const SECONDS = Number(arg('seconds', '10'));
const ZOOM = Number(arg('zoom', '4200'));
const PORT = Number(arg('port', '9381'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let child;
try {
  child = spawn(path.join(ROOT, 'node_modules/.bin/electron'), ['.', '--ship=enterprise-d', `--remote-debugging-port=${PORT}`], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const errLogs = [];
  child.stdout.on('data', () => {});
  child.stderr.on('data', (d) => { const s = String(d); if (s.includes('Error') || s.includes('GPU')) errLogs.push(s.trim()); });

  let target = null;
  for (let i = 0; i < 180 && !target; i++) {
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
    if (m.id == null) return;
    const p = pending.get(m.id); if (!p) return; pending.delete(m.id);
    if (m.error) p.reject(new Error(m.error.message)); else p.resolve(m.result);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params }));
  });
  const evalPage = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result?.value;
  };
  await send('Runtime.enable');

  for (let i = 0; i < 180; i++) {
    const ok = await evalPage(`!!(window.__flight?.combat && window.__aiShips?.length > 150 && window.__flight.__perf !== null)`).catch(() => false);
    if (ok) break;
    await sleep(500);
  }
  await sleep(7000); // 等火星地形 / 纹理 / 着色器预热

  const setup = await evalPage(`(() => {
    const f = window.__flight;
    const stations = f.aiShips.filter((s) => s.def?.kind === 'station' && s.group && s.pos && (s.bodyKey === 'mars' || s.def?.fixed?.bodyKey === 'mars'));
    if (!stations.length) return { error: 'no mars stations' };
    const centroid = [0, 1, 2].map((k) => stations.reduce((a, s) => a + s.pos[k], 0) / stations.length);
    const center = stations.slice().sort((a, b) =>
      Math.hypot(...a.pos.map((v, k) => v - centroid[k])) - Math.hypot(...b.pos.map((v, k) => v - centroid[k])))[0];
    // 玩家放在中心站附近 3.6 km 处，选一个离其他站点最远的方位，避免相机卡进别家护盾/模型
    const all = f.aiShips.filter((s) => s.group && s.pos);
    let bestOff = null, bestMin = -1;
    for (let i = 0; i < 48; i++) {
      const a = i / 48 * Math.PI * 2;
      const off = [Math.cos(a) * 3600, 900, Math.sin(a) * 3600];
      const p = center.pos.map((v, k) => v + off[k]);
      const minD = Math.min(...all.map((s) => Math.hypot(...s.pos.map((v, k) => v - p[k]))));
      if (minD > bestMin) { bestMin = minD; bestOff = off; }
    }
    const p = center.pos.map((v, k) => v + bestOff[k]);
    f.env.v = [0, 0, 0];
    f.env.p = p.slice();
    f.controller.position.set(p[0], p[1], p[2]);
    const fwd = center.pos.map((v, k) => v - p[k]);
    const l = Math.hypot(...fwd); fwd[0] /= l; fwd[1] /= l; fwd[2] /= l;
    f.controller.setAttitude({ x: fwd[0], y: fwd[1], z: fwd[2] }, { x: 0, y: 1, z: 0 }, 0);
    f.rig.reset();
    f.rig.distance = ${ZOOM};
    f.rig.pitch = 0.32;
    f.rig.yaw = 0.45;
    return {
      chosen: center.id, cls: center.def.classId, pos: center.pos.map((v) => +v.toFixed(1)),
      cameraDist: f.rig.distance, backend: f.renderer?.backend?.isWebGPUBackend ? 'WebGPU' : 'WebGL2',
      dpr: +f.renderer.getPixelRatio().toFixed(2),
      stationsInCluster: stations.length,
      totalAi: f.aiShips.length,
    };
  })()`);
  console.log('SETUP', JSON.stringify(setup));
  if (setup?.error) throw new Error(setup.error);
  await sleep(1500);

  // 持续拖动视角 + 逐帧采样
  await evalPage(`(() => {
    const f = window.__flight; const rig = f.rig;
    const sensY = rig.cfg.dragYawSensitivity_degPerPx || 0.35;
    const sensP = rig.cfg.dragPitchSensitivity_degPerPx || 0.28;
    const D2R = Math.PI / 180;
    window.__perfRun = { done: false, frames: [], t0: performance.now() };
    const dur = ${SECONDS * 1000};
    let last = performance.now(); let prevYaw = 0, prevPitch = 0;
    const tick = (now) => {
      const dt = now - last; last = now;
      const el = now - window.__perfRun.t0;
      if (el > 1200) window.__perfRun.frames.push(dt); // 跳过瞬移后的前几帧
      const t = el / 1000;
      // 连续左右扫动（周期 ~5s）+ 轻微上下扫动，模拟鼠标拖拽
      const yaw = Math.sin(t * 1.25) * 65 * D2R;
      const pitch = 0.32 + Math.sin(t * 0.8 + 0.6) * 18 * D2R;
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
      frames: n, seconds: +((window.__perfRun.frames.reduce((a, b) => a + b, 0)) / 1000).toFixed(2),
      avgFps: +(1000 / avg).toFixed(1), avgMs: +avg.toFixed(2),
      p50: +pct(0.5).toFixed(2), p95: +pct(0.95).toFixed(2), p99: +pct(0.99).toFixed(2), maxMs: +fr[n - 1].toFixed(1),
      over20: fr.filter((x) => x > 20).length, over33: fr.filter((x) => x > 33.3).length, over50: fr.filter((x) => x > 50).length,
      dpr: +f.renderer.getPixelRatio().toFixed(2),
      render: info.render ? { calls: info.render.calls, triangles: info.render.triangles, frame: info.render.frame } : null,
      memory: info.memory ? { geometries: info.memory.geometries, textures: info.memory.textures } : null,
      camera: { dist: +f.rig.distance.toFixed(0), yawDeg: +(f.rig.yaw * 180 / Math.PI).toFixed(1), pitchDeg: +(f.rig.pitch * 180 / Math.PI).toFixed(1) },
    };
  })()`);
  console.log('PERF', JSON.stringify(stats));
  if (errLogs.length) console.log('ERR_LOGS', errLogs.slice(0, 5).join(' | '));
} catch (e) {
  console.error('FAIL', e?.stack || e);
  process.exitCode = 1;
} finally {
  try { child?.kill(); } catch {}
}
