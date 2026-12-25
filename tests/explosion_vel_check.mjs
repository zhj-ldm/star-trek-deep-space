#!/usr/bin/env node
// 爆炸特效速度继承校验：鱼雷起爆后爆炸单元的 vel 应来自 targetVelFn，且爆点按 vel*physDt 随舰漂移。
// 只驱动应用做检查，不改游戏逻辑。用法: node tests/explosion_vel_check.mjs [--port=9337]
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.argv.find((a) => a.startsWith('--port='))?.split('=')[1] ?? 9337);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let child;
try {
  child = spawn(path.join(ROOT, 'node_modules/.bin/electron'), ['.', '--ship=odyssey', '--campaign=borg-incursion', `--remote-debugging-port=${PORT}`], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', () => {});
  child.stderr.on('data', () => {});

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
    if (m.id == null) return;
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.error) p.reject(new Error(m.error.message)); else p.resolve(m.result);
  });
  const evalPage = (expression) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve: (r) => {
      if (r.exceptionDetails) return reject(new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text));
      resolve(r.result?.value);
    }, reject });
    ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }));
  });

  for (let i = 0; i < 120; i++) {
    const ok = await evalPage(`!!(window.__combat?.torpedoes && window.__combat?.boomFx && window.__flight)`).catch(() => false);
    if (ok) break;
    await sleep(500);
  }
  await sleep(2000);

  // 1) 直接校验 ExplosionPool：带相机位移 + 速度继承时的位置增量
  const poolCheck = await evalPage(`(() => {
    const b = window.__combat.boomFx;
    b.clear();
    const cam0 = [1000, 2000, 3000];
    const cam1 = [1000.5, 2000.25, 2999.75];   // 相机一帧位移
    const vel = [500, -300, 200];               // 目标舰世界速度 m/s
    const dt = 0.016;
    const u = b.burst(b.units[0].pos.clone().set(10, 20, -30), 20, cam0, vel);
    const p0 = u.pos.clone();
    b.update(dt, cam1, dt);
    const p1 = u.pos.clone();
    // 期望：p1 = p0 + vel*dt - (cam1 - cam0)
    const exp = [
      p0.x + vel[0] * dt - (cam1[0] - cam0[0]),
      p0.y + vel[1] * dt - (cam1[1] - cam0[1]),
      p0.z + vel[2] * dt - (cam1[2] - cam0[2]),
    ];
    const err = Math.max(Math.abs(p1.x - exp[0]), Math.abs(p1.y - exp[1]), Math.abs(p1.z - exp[2]));
    const groupSynced = Math.max(Math.abs(u.group.position.x - p1.x), Math.abs(u.group.position.y - p1.y), Math.abs(u.group.position.z - p1.z));
    const hadVel = Array.isArray(u.vel) && u.vel[0] === 500;
    b.clear();
    return { hadVel, p0: p0.toArray(), p1: p1.toArray(), exp, err: +err.toFixed(6), groupSynced: +groupSynced.toFixed(6) };
  })()`);
  console.log('pool:', JSON.stringify(poolCheck));

  // 2) 整条链路：鱼雷带 targetVelFn 起爆 → boomFx 单元继承该速度并逐帧漂移
  const chain = await evalPage(`(async () => {
    const c = window.__combat;
    const cr = c.getCamRender();
    const vm = c.torpedoes.units[0].from.constructor;
    const from = new vm(-3, 20, 10);    // 相机相对坐标（近距离，0.2s 内到达起爆）
    const to = new vm(5, 20, 10);
    c.boomFx.clear();
    const u = c.torpedoes.fire(from, to, 300, null, null, null, null, [cr.x, cr.y, cr.z], () => [500, -300, 200]);
    const startX = u.head.position.x;
    await new Promise((r) => setTimeout(r, 1500));
    const b = c.boomFx.units.find((x) => x.alive && x.vel);
    return {
      torpState: u.state,
      found: !!b,
      vel: b?.vel ?? null,
      age: b ? +b.age.toFixed(2) : null,
      fishStartX: +startX.toFixed(1),
      headNow: u.head.position.toArray().map((v) => +v.toFixed(1)),
      to: u.to.toArray().map((v) => +v.toFixed(1)),
      elapsed: +(u.time - u.startTime).toFixed(2),
      torpBurstAt: +u.burstAt.toFixed(2),
    };
  })()`);
  console.log('chain:', JSON.stringify(chain));
  ws.close();
} catch (e) {
  console.error('FAIL', e);
  process.exitCode = 1;
} finally {
  try { child?.kill(); } catch {}
}
