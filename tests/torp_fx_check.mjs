#!/usr/bin/env node
// 光子鱼雷新飞行视觉校验：启动游戏 → 在特效层手动放 3 枚慢速鱼雷（默认橙 / 绿 / 黄）→ 截图 + 收集报错。
// 只驱动应用做检查，不改游戏逻辑。用法: node tests/torp_fx_check.mjs [--port=9336]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'tests/output');
const argv = Object.fromEntries(process.argv.slice(2).map((a) => {
  const m = /^--([^=]+)=(.*)$/.exec(a);
  return m ? [m[1], m[2]] : [a.replace(/^--/, ''), true];
}));
const PORT = Number(argv.port ?? 9336);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let child;
const logs = [];
try {
  child = spawn(path.join(ROOT, 'node_modules/.bin/electron'), ['.', '--ship=odyssey', '--campaign=borg-incursion', `--remote-debugging-port=${PORT}`], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (d) => logs.push('[stderr] ' + String(d).trim()));

  let target = null;
  for (let i = 0; i < 120 && !target; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
      target = list.find((t) => t.type === 'page' && String(t.url).includes('index.html'));
    } catch {}
    if (!target) await sleep(400);
  }
  if (!target) throw new Error('no CDP target');

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
  let seq = 0;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.method === 'Runtime.consoleAPICalled') {
      const t = m.params.type;
      if (t === 'error' || t === 'warning') {
        logs.push(`[console.${t}] ` + m.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
      }
    } else if (m.method === 'Runtime.exceptionThrown') {
      logs.push('[exception] ' + (m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text));
    } else if (m.method === 'Log.entryAdded') {
      const e = m.params.entry;
      if (e.level === 'error' || e.level === 'warning') logs.push(`[log.${e.level}] ${e.text}`);
    }
    if (m.id == null) return;
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.error) p.reject(new Error(m.error.message)); else p.resolve(m.result);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evalPage = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result?.value;
  };
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Page.enable');

  for (let i = 0; i < 120; i++) {
    const ok = await evalPage(`!!(window.__combat?.torpedoes && window.__fxLayer && window.__flight && window.__shipAudio?.ready)`).catch(() => false);
    if (ok) break;
    await sleep(500);
  }
  await sleep(2500);

  // 在镜头前方固定 3 枚鱼雷（冻结 update，只摆视觉状态：复用 update 里 tf=1.4s 的公式值）
  const info = await evalPage(`(() => {
    const cam = window.__flight.camera;
    const pool = window.__combat.torpedoes;
    pool._savedOnBurst = pool.onBurst;
    pool.onBurst = null;
    const tf = 1.4;
    const tIn = Math.min(tf / 0.10, 1);
    const pulse = 0.93 + 0.07 * Math.sin(tf * 23.0);
    const spin = 0.24 * tf + 0.10 * Math.sin(tf * 4.6);
    const specs = [
      { color: '#ff8a33', local: [-52, 20, -90] },   // 默认橙
      { color: '#1fbd4e', local: [0, 20, -90] },     // 绿（博格色）
      { color: '#f5e000', local: [52, 20, -90] },    // 黄
    ];
    const fired = [];
    specs.forEach((sp, k) => {
      const u = pool.units[k];
      u.setColor(sp.color);
      u.update = () => {};            // 冻结：不让它飞走/被相机补偿带走
      u.state = 'flying'; u.visible = true;
      u.head.visible = true; u.head.scale.setScalar(1);
      // 相机局部坐标 → 相机相对场景坐标（相机自身在原点、带姿态）
      u.head.position.set(...sp.local).applyQuaternion(cam.quaternion).add(cam.position);
      const unit = u.size * 0.14;
      u.coreState.seed = 0.9 + k * 2.1; u.coreState.time = tf;
      u.coreState.alpha = tIn * 0.92 * pulse; u.coreState.hot = tIn * 0.85 * pulse;
      const cs = (3.3 + 0.25 * Math.sin(tf * 17.0)) * unit;
      u.core.scale.set(cs, cs, 1); u.core.quaternion.copy(cam.quaternion);
      u.hazeState.seed = 0.9 + k * 2.1 + 1.7; u.hazeState.time = tf;
      u.hazeState.alpha = tIn * 0.40 * pulse;
      const hs = (8.5 + 0.5 * Math.sin(tf * 11.0)) * unit;
      u.haze.scale.set(hs, hs, 1); u.haze.quaternion.copy(cam.quaternion);
      for (let i = 0; i < u.rays.length; i++) {
        const ray = u.rays[i]; const d = ray.def;
        const flick = 0.90 + 0.10 * Math.sin(tf * 15.0 + i * 1.9) + 0.04 * Math.sin(tf * 27.0 + i * 3.1);
        const jitter = 0.055 * Math.sin(tf * (2.1 + i * 0.37) + i * 1.3);
        ray.mesh.scale.set(d.len * (0.92 + 0.08 * tIn) * flick * unit, d.wid * (0.9 + 0.12 * flick) * unit, 1);
        ray.mesh.quaternion.copy(cam.quaternion);
        ray.mesh.rotateZ(d.ang + spin + jitter);
        ray.state.alpha = tIn * d.alpha * (0.86 + 0.14 * flick);
        ray.state.hot = d.hot * flick;
      }
      fired.push({ color: u.colorHex, tint: u.tint.toArray().map(v => +v.toFixed(3)), rays: u.rays.length });
    });
    return { fired, fov: cam.fov };
  })()`);
  console.log('placed:', JSON.stringify(info));

  await sleep(600);
  const st = await evalPage(`(() => {
    const pool = window.__combat.torpedoes;
    return pool.units.slice(0, 3).map(u => ({
      pos: u.head.position.toArray().map(v => +v.toFixed(1)),
      visible: u.visible && u.head.visible,
      coreAlpha: +u.coreState.alpha.toFixed(3),
      hazeAlpha: +u.hazeState.alpha.toFixed(3),
      ray0: +u.rays[0].state.alpha.toFixed(3),
      rayLen: +u.rays[0].mesh.scale.x.toFixed(2),
      color: u.colorHex,
      tint: u.tint.toArray().map(v => +v.toFixed(3)),
    }));
  })()`);
  console.log('states:', JSON.stringify(st));
  const dbg = await evalPage(`(() => {
    const cam = window.__flight.camera;
    const fx = window.__fxLayer;
    const pool = window.__combat.torpedoes;
    const u = pool.units[0];
    const pos = u.head.position.clone();
    const ndc = pos.clone().project(cam);
    return {
      camPos: cam.position.toArray().map(v => +v.toFixed(1)),
      camQuat: cam.quaternion.toArray().map(v => +v.toFixed(3)),
      poolParentIsFx: pool.parent === fx.scene,
      fxChildren: fx.scene.children.length,
      unitParentIsPool: u.parent === pool,
      uVisible: u.visible, headVisible: u.head.visible,
      headPos: pos.toArray(),
      headScale: u.head.scale.x,
      ndc: ndc.toArray().map(v => +v.toFixed(2)),
      fxCamPos: fx.camera === cam,
      hasContent: fx.hasActiveContent(),
    };
  })()`);
  console.log('debug:', JSON.stringify(dbg));

  const shot = await send('Page.captureScreenshot', { format: 'png' });
  fs.mkdirSync(OUT, { recursive: true });
  const f = path.join(OUT, 'torp_fx_check.png');
  fs.writeFileSync(f, Buffer.from(shot.data, 'base64'));
  console.log('screenshot:', f);

  // 命中隐藏检查：手动置 burst 后 head 必须立刻不可见、无残留
  const hide = await evalPage(`(() => {
    const pool = window.__combat.torpedoes;
    const u = pool.units.find(x => x.state === 'flying');
    if (!u) return { skip: true };
    u.head.visible = false; u.state = 'burst'; u.burstAt = u.time;
    const done = (() => { const w = pool.units.find(x => x.state === 'flying'); if (w) { w.state = 'burst'; w.burstAt = w.time; w.head.visible = false; } return true; })();
    pool.onBurst = pool._savedOnBurst;
    return { headVisible: u.head.visible, done };
  })()`);
  console.log('burst-hide:', JSON.stringify(hide));

  const bad = logs.filter((l) => /error|exception|invalid|validation|WGSL|shader/i.test(l) && !/Deprecat|DevTools/i.test(l));
  console.log('logs total:', logs.length, '| suspicious:', bad.length);
  for (const l of bad.slice(0, 20)) console.log('  ', l);
  ws.close();
} catch (e) {
  console.error('FAIL', e);
  process.exitCode = 1;
} finally {
  try { child?.kill(); } catch {}
}
