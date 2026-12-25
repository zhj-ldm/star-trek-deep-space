#!/usr/bin/env node
// 临时诊断脚本：逐帧追踪 AI 鱼雷（fleetAI.torpFriendly）的相机相对轨迹，定位 no-burst 根因。
// 只驱动应用（不改游戏代码）。用法: node tests/torp_diag.mjs [--port=9334] [--count=4] [--trace=20]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'tests/output');
fs.mkdirSync(OUT, { recursive: true });
const argv = Object.fromEntries(process.argv.slice(2).map((a) => {
  const m = /^--([^=]+)=(.*)$/.exec(a);
  return m ? [m[1], m[2]] : [a.replace(/^--/, ''), true];
}));
const PORT = Number(argv.port ?? 9334);
const COUNT = Number(argv.count ?? 30);
const TRACE_SECONDS = Number(argv.trace ?? 25);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - T0) / 1000).toFixed(1).padStart(6)}s]`, ...a);

class CDP {
  constructor(url) { this.url = url; this.seq = 0; this.pending = new Map(); }
  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.url);
      this.ws.addEventListener('open', () => resolve());
      this.ws.addEventListener('error', (e) => reject(new Error('ws ' + (e?.message ?? e))));
      this.ws.addEventListener('message', (ev) => {
        let msg; try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.id == null) return;
        const p = this.pending.get(msg.id); if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      });
    });
  }
  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject }); this.ws.send(JSON.stringify({ id, method, params })); });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (r.exceptionDetails) throw new Error('page eval failed: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result?.value;
  }
}

function startElectron() {
  const bin = path.join(ROOT, 'node_modules/.bin/electron');
  const args = ['.', '--ship=odyssey', '--campaign=borg-incursion', `--remote-debugging-port=${PORT}`];
  log('launch:', args.join(' '));
  const child = spawn(bin, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', () => {});
  child.stderr.on('data', () => {});
  return child;
}

async function waitTarget(timeoutMs = 45000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
      const page = list.find((t) => t.type === 'page' && String(t.url).includes('index.html'));
      if (page?.webSocketDebuggerUrl) return page;
    } catch {}
    await sleep(300);
  }
  throw new Error('no CDP target');
}

let child, cdp;
async function main() {
  child = startElectron();
  const page = await waitTarget();
  cdp = new CDP(page.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send('Runtime.enable');

  // 等开局
  for (let i = 0; i < 240; i++) {
    const ok = await cdp.eval(`(() => { const f = window.__flight; return !!(f && f.aiShips?.length && f.combat && window.__opsMenu && f.aiShips.some(s => s && /borg-earth/.test(String(s.id||'')))); })()`).catch(() => false);
    if (ok) break;
    await sleep(500);
  }
  await sleep(1500);
  log('booted');

  // 辅助：cube / fleet
  await cdp.eval(`window.__D = {
    cube() { return window.__flight.aiShips.find((s) => s && !s.dead && /borg-earth/.test(String(s.id || ''))) || null; },
    dist(a, b) { return Math.hypot(a[0]-b[0], a[1]-b[1], a[2]-b[2]); },
  }; true`);

  // 解除对接
  await cdp.eval(`window.__opsMenu.actions.undock(); true`);
  for (let i = 0; i < 40; i++) { const d = await cdp.eval(`window.__flight.docking?.docked`); if (!d) break; await sleep(200); }
  await sleep(600);
  log('undocked');

  // 集结
  const rc = await cdp.eval(`(() => { window.__opsMenu.actions.fleetRally(${COUNT}); return window.__flight.aiShips.filter(s => s.playerFleet).length; })()`);
  log('rally started, fleet =', rc);
  for (let i = 0; i < 200; i++) {
    const r = await cdp.eval(`(() => { const fl = window.__flight.aiShips.filter(s => s.playerFleet); return { n: fl.length, r: fl.filter(s => s.rallying).length }; })()`);
    if (r.n > 0 && r.r === 0) break;
    await sleep(1000);
  }
  // 等编队稳定跟随 3 秒
  await sleep(3000);
  log('rallied');

  // 普通拦截
  await cdp.eval(`window.__flight.setTimeScale(10); (() => { const f = window.__flight, c = window.__D.cube(); f.combat.lockTarget(c); window.__opsMenu.actions.intercept(); })(); true`);
  for (let i = 0; i < 600; i++) {
    const s = await cdp.eval(`(() => { const f = window.__flight, c = window.__D.cube(); return { ap: f.autopilot.mode, d: c ? window.__D.dist(f.env.p, c.pos) : null, t: f.env.time }; })()`);
    if (i % 10 === 0) log('intercept…', JSON.stringify(s));
    if (s.ap === 'none' && i > 2) break;
    if (s.d != null && s.d > 30e6) { /* keep 10x */ } else if (s.d != null && s.d > 3e6) await cdp.eval(`window.__flight.setTimeScale(4)`); else await cdp.eval(`window.__flight.setTimeScale(1)`);
    await sleep(400);
  }
  await cdp.eval(`window.__flight.setTimeScale(1); true`);
  log('intercept done');

  // 安装追踪器
  await cdp.eval(`(() => {
    const f = window.__flight, fa = window.__fleetAI;
    const pool = fa.torpFriendly;
    const D = window.__D;
    D.fired = [];
    D.traces = {};     // unitIndex -> frames[]
    D.seq = 0;
    const unitName = (u) => 'pool#' + pool.units.indexOf(u);

    // 包装 fire：记录开火参数 + 开火时刻的几何
    const origFire = pool.fire.bind(pool);
    pool.fire = function (from, to, speed, targetFn, onHit, color, inheritVel, spawnCam) {
      const rec = {
        seq: ++D.seq,
        t: +f.env.time.toFixed(3),
        from: [from.x, from.y, from.z],
        aim: [to.x, to.y, to.z],
        speed,
        inherit: inheritVel ? [inheritVel[0], inheritVel[1], inheritVel[2]] : null,
        spawnCam: spawnCam ? [...spawnCam] : null,
        aimTrack: null,
        centerFire: null,
        distAimCenter: null,
        cam: null, cube: null, env: null,
      };
      try {
        const c = D.cube();
        const cr = fa.getCamRender();
        rec.cam = { ax: cr.ax, ay: cr.ay, az: cr.az, x: cr.x, y: cr.y, z: cr.z, px: cr.px ?? null, py: cr.py ?? null, pz: cr.pz ?? null };
        if (c) {
          rec.cube = { pos: c.pos.slice(), vel: c.vel ? c.vel.slice() : null, renderRel: c.renderRel ? c.renderRel.slice() : null, renderCamRel: c.renderCamRel ? c.renderCamRel.slice() : null };
          const center = [(c.pos[0]-cr.ax)-cr.x, (c.pos[1]-cr.ay)-cr.y, (c.pos[2]-cr.az)-cr.z];
          rec.centerFire = center;
          rec.distAimCenter = Math.round(D.dist(to === undefined ? to : [to.x, to.y, to.z], center));
        }
        rec.env = { p: f.env.p.slice(), v: f.env.v.slice(), time: f.env.time };
      } catch (e) { rec.err = String(e); }
      const u = origFire(from, to, speed, targetFn, onHit, color, inheritVel, spawnCam);
      try {
        rec.unit = unitName(u);
        rec.unitKey = rec.unit + '#' + rec.seq;
        rec.aimTrack = targetFn ? (() => { const p = targetFn(from); return p ? [p.x, p.y, p.z] : null; })() : null;
        D.fired.push(rec);
        D.traces[rec.unitKey] = [];
        u.__rec = rec;
      } catch (e) { rec.unitErr = String(e); }
      return u;
    };

    // 包装 update：每帧采样在飞鱼雷
    const origUpd = pool.update.bind(pool);
    pool.update = function (dt, camera, camWorld, physDt) {
      origUpd(dt, camera, camWorld, physDt);
      const cr = fa.getCamRender();
      const c = D.cube();
      let center = null;
      if (c) center = [(c.pos[0]-cr.ax)-cr.x, (c.pos[1]-cr.ay)-cr.y, (c.pos[2]-cr.az)-cr.z];
      for (const u of pool.units) {
        if (u.state === 'idle') continue;
        const rec = u.__rec;
        const name = rec ? rec.unitKey : unitName(u);
        let arr = D.traces[name];
        if (!arr) { arr = D.traces[name] = []; }
        const head = [u.head.position.x, u.head.position.y, u.head.position.z];
        const to = [u.to.x, u.to.y, u.to.z];
        const dir = [u.dir.x, u.dir.y, u.dir.z];
        const fr = {
          t: +f.env.time.toFixed(4),
          state: u.state,
          age: +(u.time - u.startTime).toFixed(3),
          head: head.map((v) => +v.toFixed(1)),
          to: to.map((v) => +v.toFixed(1)),
          remain: +Math.hypot(to[0]-head[0], to[1]-head[1], to[2]-head[2]).toFixed(1),
          dir: dir.map((v) => +v.toFixed(3)),
          approachDot: +(((to[0]-head[0])*dir[0] + (to[1]-head[1])*dir[1] + (to[2]-head[2])*dir[2])).toFixed(1),
          dCenter: center ? +Math.hypot(head[0]-center[0], head[1]-center[1], head[2]-center[2]).toFixed(1) : null,
          toDcenter: center ? +Math.hypot(to[0]-center[0], to[1]-center[1], to[2]-center[2]).toFixed(1) : null,
          cam: [cr.x, cr.y, cr.z].map((v) => +v.toFixed(1)),
          cw: camWorld ? camWorld.map((v) => +v.toFixed(1)) : null,
          prevCam: u.prevCam ? u.prevCam.map((v) => +v.toFixed(1)) : null,
          dt: +(dt ?? 0).toFixed(5),
          physDt: +(physDt ?? 0).toFixed(5),
          envP: f.env.p.slice(),
          cubePos: c ? c.pos.slice() : null,
        };
        // 只保留：前 30 帧 + 之后每 15 帧，最多 80 帧
        if (arr.length < 30 || arr.length % 15 === 0) arr.push(fr);
        if (arr.length > 240) arr.splice(30, 1);
        if (u.state === 'burst' && rec) { rec.burstAt = +f.env.time.toFixed(3); rec.burstHead = head; }
        if (u.state === 'idle' && rec) { rec.doneAt = +f.env.time.toFixed(3); }
      }
    };

    // 同步抓一下 fa._tryFire 的调用（可选：确认 camRender 引用与调用时刻）
    window.__f= f; window.__fa = fa;
    return true;
  })()`);
  log('tracer installed');

  // 环绕 + 全员攻击
  await cdp.eval(`(() => { const f = window.__flight, fa = window.__fleetAI, c = window.__D.cube(); fa.setAttackMode('orbit'); if (c) f.combat.lockTarget(c); return true; })()`);
  // 等第一发鱼雷
  let waited = 0;
  while (waited < 30000) {
    const n = await cdp.eval(`window.__D.fired.length`);
    if (n > 0) break;
    if (waited % 5000 === 0) {
      const st = await cdp.eval(`(() => { const f = window.__flight, fa = window.__fleetAI, c = window.__D.cube(); const fl = f.aiShips.filter(s => s.playerFleet); const d = fl.map(s => Math.round(window.__D.dist(s.pos, c.pos))); return { n: fl.length, dCubeMin: Math.min(...d), dCubeMax: Math.max(...d), inRange: d.filter(x => x < 18000).length, torpCd0: fa.states ? [...fa.states.values()].filter(s => s.torpCd <= 0).length : null }; })()`);
      log('  waiting torp:', JSON.stringify(st));
    }
    await sleep(300); waited += 300;
  }
  log('first torpedo fired?', await cdp.eval(`window.__D.fired.length`));
  await sleep(TRACE_SECONDS * 1000);

  const out = await cdp.eval(`(() => {
    const D = window.__D;
    return { fired: D.fired.map(({ ...r }) => r), traces: D.traces };
  })()`);
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
  const fp = path.join(OUT, `torp_diag_${stamp}.json`);
  fs.writeFileSync(fp, JSON.stringify(out, null, 1));
  log('saved', fp);

  // 打印每个 unit 的关键信息
  for (const rec of out.fired) {
    log('--- fired seq', rec.seq, 't', rec.t, 'unit', rec.unit, 'speed', rec.speed);
    log('   from', rec.from.map((v) => Math.round(v)), 'aim', rec.aim.map((v) => Math.round(v)), 'aimTrack', rec.aimTrack?.map((v) => Math.round(v)));
    log('   centerFire', rec.centerFire?.map((v) => Math.round(v)), 'dAimCenter', rec.distAimCenter, 'renderRel', rec.cube?.renderRel, 'renderCamRel', rec.cube?.renderCamRel);
    log('   cam', rec.cam ? [rec.cam.x, rec.cam.y, rec.cam.z].map((v) => Math.round(v)) : null, 'spawnCam', rec.spawnCam?.map((v) => Math.round(v)));
    log('   inherit', rec.inherit?.map((v) => Math.round(v)), 'cubeVel', rec.cube?.vel?.map((v) => Math.round(v)));
    const tr = out.traces[rec.unitKey] || [];
    for (const fr of tr.slice(0, 14)) {
      log('   ', JSON.stringify({ t: fr.t, st: fr.state, age: fr.age, remain: fr.remain, dot: fr.approachDot, dC: fr.dCenter, toC: fr.toDcenter, head: fr.head.map((v) => Math.round(v)), to: fr.to.map((v) => Math.round(v)), pdt: fr.physDt, dt: fr.dt }));
    }
    const last = tr[tr.length - 1];
    if (last && tr.length > 14) log('    ... last', JSON.stringify({ t: last.t, st: last.state, age: last.age, remain: last.remain, dot: last.approachDot, dC: last.dCenter, toC: last.toDcenter }));
  }
  log('DONE');
}

main()
  .catch((e) => { console.error('FAIL', e); process.exitCode = 1; })
  .finally(async () => { await sleep(300); try { child?.kill(); } catch {} process.exit(process.exitCode ?? 0); });
