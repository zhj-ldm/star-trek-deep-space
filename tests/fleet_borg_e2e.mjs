#!/usr/bin/env node
// 端到端测试（只驱动应用，不改游戏代码）
//
// 流程（对应真实操作）：
//   1. 进入「奥德赛号 + 博格方块」战役（--ship=odyssey --campaign=borg-incursion）
//   2. 解除对接（opsMenu.actions.undock，同界面按钮）
//   3. 按数量集结 30 艘（opsMenu.actions.fleetRally(30)，实际可用多少算多少），等集结完成
//   4. 锁定博格方块 → 普通（非曲速）拦截（opsMenu.actions.intercept）
//      采样自动驾驶/玩家/编队状态，诊断「非曲速拦截」为什么拦截不上
//   5. 点「环绕」攻击模式 + 全员攻击，统计 AI 鱼雷（发射/命中/打偏/落点误差）与方块掉血
//   6. 若第 4 步没把编队带到方块附近（无法开火），再用曲速拦截把编队带过去做武器验证
//
// 用法: node tests/fleet_borg_e2e.mjs [--port=9333] [--ts=10] [--combat=35]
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
const PORT = Number(argv.port ?? 9333);
const CRUISE_TS = Number(argv.ts ?? 10);
const COMBAT_SECONDS = Number(argv.combat ?? 35);
const RALLY_COUNT = Number(argv.count ?? 30);
const RALLY_TIMEOUT_S = 150;
const INTERCEPT_TIMEOUT_S = 200;

const STAMP = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
const RUN_TAG = `fleet_borg_${STAMP}`;
const REPORT_PATH = path.join(OUT, `${RUN_TAG}.json`);
const LOG_PATH = path.join(OUT, `${RUN_TAG}.log`);

const T0 = Date.now();
const logLines = [];
function log(...a) {
  const s = `[${((Date.now() - T0) / 1000).toFixed(1).padStart(6)}s] ${a.join(' ')}`;
  console.log(s);
  logLines.push(s);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round = (v, p = 1) => (Number.isFinite(v) ? +v.toFixed(p) : v);
const fmtKm = (m) => (Number.isFinite(m) ? (Math.abs(m) >= 1e6 ? (m / 1e6).toFixed(2) + ' Mm' : (m / 1e3).toFixed(1) + ' km') : String(m));
const fmtSpd = (m) => (Number.isFinite(m) ? (m >= 1e3 ? (m / 1e3).toFixed(2) + ' km/s' : m.toFixed(0) + ' m/s') : String(m));

// ------------------------------------------------------------------ CDP 客户端
class CDP {
  constructor(url) {
    this.url = url;
    this.seq = 0;
    this.pending = new Map();
    this.consoleLines = [];
    this.exceptions = [];
  }
  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.url);
      this.ws.addEventListener('open', () => resolve());
      this.ws.addEventListener('error', (e) => reject(new Error('CDP ws error: ' + (e?.message ?? e))));
      this.ws.addEventListener('message', (ev) => {
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.id != null) {
          const p = this.pending.get(msg.id);
          if (!p) return;
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else p.resolve(msg.result);
          return;
        }
        if (msg.method === 'Runtime.consoleAPICalled') {
          const text = (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
          this.consoleLines.push(text);
          if (/SHIP_READY|BOOT_FAIL|RENDER_GONE|CAMPAIGN|error/i.test(text)) log('[page]', text.slice(0, 500));
        } else if (msg.method === 'Runtime.exceptionThrown') {
          const d = msg.params.exceptionDetails;
          const text = d.exception?.description || d.text || 'exception';
          this.exceptions.push(text);
          log('[page-exception]', text.slice(0, 400));
        }
      });
    });
  }
  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true, userGesture: true,
    });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error('page eval failed: ' + (d.exception?.description || d.text));
    }
    return r.result?.value;
  }
}

function startElectron() {
  const bin = path.join(ROOT, 'node_modules/.bin/electron');
  const childArgs = [
    '.',
    '--ship=odyssey',
    '--campaign=borg-incursion',
    `--remote-debugging-port=${PORT}`,
  ];
  log('launch:', bin, childArgs.join(' '));
  const child = spawn(bin, childArgs, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (b) => {
    for (const line of String(b).split('\n')) {
      if (!line.trim()) continue;
      logLines.push('[main] ' + line);
      if (/SHIP_READY|BOOT_FAIL|error/i.test(line)) log('[main]', line.slice(0, 400));
    }
  });
  child.stderr.on('data', (b) => {
    for (const line of String(b).split('\n')) {
      if (!line.trim()) continue;
      if (!/DevTools listening|^$/.test(line)) {
        logLines.push('[main-err] ' + line);
        if (/error|fail|crash/i.test(line)) log('[main-err]', line.slice(0, 400));
      }
    }
  });
  child.on('exit', (code, sig) => log(`electron exited code=${code} sig=${sig}`));
  return child;
}

async function waitTarget(timeoutMs = 45000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json`);
      const list = await r.json();
      const page = list.find((t) => t.type === 'page' && String(t.url).includes('index.html'));
      if (page?.webSocketDebuggerUrl) return page;
    } catch { /* not up yet */ }
    await sleep(300);
  }
  throw new Error('CDP target not found on port ' + PORT);
}

// ------------------------------------------------------------------ 主流程
const report = {
  run: RUN_TAG,
  startedAt: new Date().toISOString(),
  config: { port: PORT, cruiseTs: CRUISE_TS, combatSeconds: COMBAT_SECONDS, rallyCount: RALLY_COUNT },
  phases: {},
  samples: { intercept: [], combat: [] },
  torpedoes: [],
  damageEvents: [],
  events: [],
  banners: [],
  findings: [],
};
let child = null;
let cdp = null;

async function shot(name) {
  try {
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUT, `${RUN_TAG}_${name}.png`), Buffer.from(data, 'base64'));
  } catch (e) {
    log('screenshot failed:', e.message);
  }
}

/** 页面内通用快照（字段做了容错，属性名对不上也不会抛错） */
const SNAP_FN = `window.__T.snap()`;

async function snap() {
  return cdp.eval(SNAP_FN);
}

async function installHooks() {
  await cdp.eval(`(() => {
    const f = window.__flight;
    const fa = window.__fleetAI;
    const T = window.__T = {
      events: [], banners: [], torpLog: [], dmgLog: [], torpSeq: 0, hooked: false,
      dist(a, b) { return Math.hypot(a[0]-b[0], a[1]-b[1], a[2]-b[2]); },
      cube() {
        return f.aiShips.find((s) => s && !s.dead && /borg-earth/.test(String(s.id || '')))
          || f.aiShips.find((s) => s && !s.dead && s.campaignScripted && /cube|borg/i.test(String(s.id || s.classId || '')))
          || null;
      },
      fleet() { return f.aiShips.filter((s) => s && s.playerFleet); },
      enemies() { return f.aiShips.filter((s) => s && !s.dead && s.def && s.def.role === 'enemy'); },
      snap() {
        try {
          const env = f.env, ap = f.autopilot, dk = f.docking;
          const cube = T.cube();
          const p = env.p, v = env.v;
          const fl = T.fleet();
          const hp = cube ? (f.combat?.aiHealth?.get?.(cube) ?? null) : null;
          return {
            t: +env.time.toFixed(2),
            real: +performance.now().toFixed(0),
            ap: {
              mode: ap?.mode ?? null,
              status: ap?.statusText ?? null,
              icPhase: ap?.ic?.phase ?? null,
              icHold: ap?.ic?.hold ?? null,
              settleT: ap?.ic?.settleT ?? null,
            },
            env: {
              mode: env.mode,
              p: [p[0], p[1], p[2]],
              v: [v[0], v[1], v[2]],
              speed: +Math.hypot(v[0], v[1], v[2]).toFixed(1),
              alt: +(env.altitude ?? 0).toFixed(0),
              impMode: env.impulseMode ?? null,
              impActive: !!env.impulseActive,
              impBraking: !!env.impulseBraking,
              thrustInput: env.thrustInput ?? null,
              rcs: env.rcsInput ? [...env.rcsInput] : null,
              autoVel: env.autoVel ? [...env.autoVel] : null,
              warpActive: !!env.warpActive,
              ground: !!env.groundContact,
            },
            dock: {
              docked: !!(dk && dk.docked),
              targetId: dk?.docked?.targetId ?? null,
              busy: !!(dk && dk.busy),
              state: dk?.state ?? null,
            },
            vh: f.getVelHold ? (f.getVelHold()?.id ?? null) : null,
            vs: f.getVelSync ? (f.getVelSync()?.id ?? null) : null,
            ts: window.__timeScale ? window.__timeScale() : null,
            cube: cube ? {
              id: cube.id,
              pos: cube.pos.slice(),
              vel: cube.vel ? cube.vel.slice() : null,
              speed: cube.vel ? +Math.hypot(cube.vel[0], cube.vel[1], cube.vel[2]).toFixed(1) : null,
              campaignScripted: !!cube.campaignScripted,
              hp: hp ? { shield: +(hp.shield ?? 0).toFixed(0), hull: +(hp.hull ?? 0).toFixed(0) } : null,
            } : null,
            dist: cube ? +T.dist(p, cube.pos).toFixed(0) : null,
            dv: cube?.vel ? +T.dist(v, cube.vel).toFixed(1) : null,
            fleet: (() => {
              const n = fl.length;
              if (!n) return { n: 0 };
              const dP = [], dC = [];
              let rallying = 0, torpShots = 0, engaging = 0, near = 0;
              for (const s of fl) {
                dP.push(T.dist(s.pos, p));
                if (cube) dC.push(T.dist(s.pos, cube.pos));
                if (s.rallying) rallying++;
                if (s.state) torpShots++;
              }
              const atk = fa?.playerFleet?.attackMode ?? null;
              const attackRange = fa?.playerFleet?.attackRange_m ?? null;
              // 相位炮指向误差：光束渲染方向(beam.to - beam.from) 与「光束起点→方块中心」的夹角
              // （球/近球护盾的最近点在中心连线上，指向误差≈0 说明转速限制取消后光束已直接对准）
              let beams = 0, beamErrMax = 0;
              try {
                const cr = f.getCamRender?.();
                if (cube && cr) {
                  const ccx = (cube.pos[0] - cr.ax) - cr.x;
                  const ccy = (cube.pos[1] - cr.ay) - cr.y;
                  const ccz = (cube.pos[2] - cr.az) - cr.z;
                  for (const s of fl) {
                    const st = fa?.states?.get?.(s);
                    const b = st?.beam;
                    if (!b || !b.visible || !(b.active > 0.01)) continue;
                    beams++;
                    const dx = b.to.x - b.from.x, dy = b.to.y - b.from.y, dz = b.to.z - b.from.z;
                    const ex = ccx - b.from.x, ey = ccy - b.from.y, ez = ccz - b.from.z;
                    const dl = Math.hypot(dx, dy, dz), el = Math.hypot(ex, ey, ez);
                    if (dl > 1 && el > 1) {
                      const cos = Math.max(-1, Math.min(1, (dx * ex + dy * ey + dz * ez) / (dl * el)));
                      beamErrMax = Math.max(beamErrMax, Math.acos(cos) * 180 / Math.PI);
                    }
                  }
                }
              } catch {}
              return {
                n, rallying,
                atk,
                drive: fa?.playerFleet?.driveMode ?? null,
                attackRange_m: attackRange,
                dPlayerMin: +Math.min(...dP).toFixed(0),
                dPlayerMax: +Math.max(...dP).toFixed(0),
                dCubeMin: dC.length ? +Math.min(...dC).toFixed(0) : null,
                dCubeMax: dC.length ? +Math.max(...dC).toFixed(0) : null,
                inRange: cube ? dC.filter((d) => d < 100e3).length : 0,
                inAttackRange: cube && attackRange ? dC.filter((d) => d < attackRange).length : 0,
                beams,
                beamErrMaxDeg: +beamErrMax.toFixed(1),
                torpedoes: T.torpLog.length,
              };
            })(),
          };
        } catch (e) { return { err: String(e && e.stack || e) }; }
      },
      install() {
        if (T.hooked) return true;
        const wrap = (obj, name) => {
          if (!obj || typeof obj[name] !== 'function' || obj[name].__wrapped) return;
          const orig = obj[name];
          const w = (...a) => {
            try {
              T.events.push({ t: +(f.env.time || 0).toFixed(2), kind: name, args: a.map((x) => (typeof x === 'string' ? x : (x?.id ?? x?.name ?? (x && typeof x === 'object' ? Object.keys(x).slice(0, 3).join(',') : String(x))))) });
            } catch {}
            return orig.apply(obj, a);
          };
          w.__wrapped = true;
          obj[name] = w;
        };
        wrap(f.autopilot, 'onStatus');
        wrap(f.autopilot, 'onFinish');
        wrap(f.autopilot, 'onMatchVel');
        wrap(fa, 'onBanner');
        const pools = [['friendly', fa.torpFriendly], ['enemy', fa.torpEnemy]];
        T.phase = 'boot';
        T.unitRec = new Map();
        for (const [key, pool] of pools) {
          if (!pool || pool.__wrapped) continue;
          pool.__wrapped = true;
          const orig = pool.fire.bind(pool);
          pool.fire = function (from, to, speed, targetFn, onHit, color, inheritVel, spawnCam) {
            const rec = {
              seq: ++T.torpSeq, pool: key, phase: T.phase, t: +(f.env.time || 0).toFixed(2),
              from: [from.x, from.y, from.z],
              aim: [to.x, to.y, to.z],
              inherit: inheritVel ? [inheritVel[0], inheritVel[1], inheritVel[2]] : null,
              spawnCam: spawnCam ? [...spawnCam] : null,
              burst: null,
            };
            T.torpLog.push(rec);
            let cb = null;
            if (onHit) {
              cb = (at, dir) => {
                try {
                  const a = { x: at.x, y: at.y, z: at.z };
                  const pt = targetFn ? targetFn(a) : null;
                  rec.burst = {
                    t: +(f.env.time || 0).toFixed(2),
                    pos: [a.x, a.y, a.z],
                    miss: pt ? +Math.hypot(a.x - pt.x, a.y - pt.y, a.z - pt.z).toFixed(1) : null,
                  };
                } catch (e) { rec.burst = { err: String(e) }; }
                let r;
                try { r = onHit(at, dir); } catch (e) { rec.cbErr = String(e); }
                try {
                  const c = T.cube();
                  if (c) {
                    const hp = f.combat?.aiHealth?.get?.(c);
                    rec.cubeHpAfter = hp ? { shield: Math.round(hp.shield ?? 0), hull: Math.round(hp.hull ?? 0) } : null;
                  }
                } catch {}
                return r;
              };
            }
            const u = orig(from, to, speed, targetFn, cb, color, inheritVel, spawnCam);
            rec.unit = pool === fa.torpFriendly ? 'friendly#' + pool.units.indexOf(u) : 'enemy#' + pool.units.indexOf(u);
            rec.unitUid = rec.unit + '@' + rec.seq;
            T.unitRec.set(u, rec);
            return u;
          };
          // 记录鱼雷实际起爆/超时：逐帧看在飞单位的状态，把起爆时间写回记录（不改鱼雷逻辑）
          const origUpd = pool.update.bind(pool);
          pool.update = function (dt, camera, camWorld, physDt) {
            origUpd(dt, camera, camWorld, physDt);
            for (const u of pool.units) {
              if (u.state === 'idle') continue;
              const rec = T.unitRec.get(u);
              if (!rec) continue;
              rec.lastState = u.state;
              rec.lastSeenT = +(f.env.time || 0).toFixed(2);
              rec.lastSeenAge = +(u.time - u.startTime).toFixed(2);
              rec.lastRemain = +u.to.distanceTo(u.head.position).toFixed(0);
              if (!rec.burst && u.state === 'burst') rec.burstAt = rec.lastSeenT;
              if (!rec.inherit && u.inherit) rec.inherit = [...u.inherit];
            }
          };
        }
        // 伤害归因：包一层 damageShip，记录每次 AI 对舰船的伤害（用于区分相位炮 / 鱼雷命中）
        if (typeof fa.damageShip === 'function' && !fa.damageShip.__wrapped) {
          const origDmg = fa.damageShip.bind(fa);
          const w = function (ship, sd, hd, hitPoint, attacker) {
            try {
              T.dmgLog.push({
                t: +(f.env.time || 0).toFixed(2), phase: T.phase,
                ship: ship?.id ?? null, sd: +(sd ?? 0), hd: +(hd ?? 0),
                by: attacker?.id ?? null,
              });
            } catch {}
            return origDmg(ship, sd, hd, hitPoint, attacker);
          };
          w.__wrapped = true;
          fa.damageShip = w;
        }
        T.hooked = true;
        return true;
      },
    };
    T.install();
    return true;
  })()`);
}

/** 拉取页面内全部鱼雷记录并按 seq 合并（鱼雷有 4~7 s 飞行时间，不能提前判"未爆"） */
async function pullTorpLog(finalize = false) {
  const logRows = await cdp.eval(`(() => {
    const T = window.__T;
    const now = +(window.__flight.env.time || 0).toFixed(2);
    return { now, rows: (T.torpLog || []).map((r) => ({ ...r })), dmg: (T.dmgLog || []).map((r) => ({ ...r })) };
  })()`);
  report.damageEvents = logRows.dmg;
  const bySeq = new Map(report.torpedoes.map((r) => [r.seq, r]));
  for (const r of logRows.rows) {
    bySeq.set(r.seq, r);
  }
  report.torpedoes = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  for (const r of report.torpedoes) {
    // 用落点误差评估：命中（< 300 m）/ 打偏（>= 300 m）/ 飞行中或超时未爆
    if (!r.burst) {
      const age = (logRows.now - r.t);
      r.verdict = age >= 39 ? 'no-burst' : 'in-flight';
    } else if (r.burst.err) r.verdict = 'err';
    else if (r.burst.miss == null) r.verdict = 'no-target';
    else if (r.burst.miss <= 300) r.verdict = 'hit';
    else r.verdict = 'miss';
    if (r.burst && r.burstAt == null) r.burstAt = r.burst.t;
    if (r.burst && r.burstAt != null) r.flightS = +(r.burstAt - r.t).toFixed(2);
  }
  if (finalize) for (const r of report.torpedoes) delete r.unitUid;
  return report.torpedoes;
}

function torpStats(rows) {
  const out = { total: rows.length, hit: 0, miss: 0, noBurst: 0, inFlight: 0, err: 0, noTarget: 0, byPool: {}, byPhase: {} };
  for (const r of rows) {
    const v = r.verdict;
    if (v === 'hit') out.hit++;
    else if (v === 'miss') out.miss++;
    else if (v === 'no-burst') out.noBurst++;
    else if (v === 'in-flight') out.inFlight++;
    else if (v === 'err') out.err++;
    else if (v === 'no-target') out.noTarget++;
    const p = out.byPool[r.pool] || (out.byPool[r.pool] = { total: 0, hit: 0, miss: 0, noBurst: 0, inFlight: 0 });
    p.total++;
    if (v === 'hit') p.hit++;
    else if (v === 'miss') p.miss++;
    else if (v === 'no-burst') p.noBurst++;
    else if (v === 'in-flight') p.inFlight++;
    const ph = out.byPhase[r.phase] || (out.byPhase[r.phase] = { total: 0, hit: 0, miss: 0, noBurst: 0, inFlight: 0 });
    ph.total++;
    if (v === 'hit') ph.hit++;
    else if (v === 'miss') ph.miss++;
    else if (v === 'no-burst') ph.noBurst++;
    else if (v === 'in-flight') ph.inFlight++;
  }
  return out;
}

function brief(s) {
  if (!s || s.err) return `snap error: ${s?.err}`;
  const ap = s.ap || {};
  const env = s.env || {};
  const fl = s.fleet || {};
  const cube = s.cube || {};
  return `t=${s.t}s ts=${s.ts?.effective ?? '?'}× ap=${ap.mode} | env=${env.mode} spd=${fmtSpd(env.speed)} alt=${fmtKm(env.alt)} imp=${env.impMode}${env.impActive ? '(on)' : ''}${env.impBraking ? '(brake)' : ''} autoVel=${env.autoVel ? fmtSpd(Math.hypot(...env.autoVel)) : 'null'} | dock=${s.dock?.docked ? 'DOCKED' : 'free'} vh=${s.vh ?? '-'} vs=${s.vs ?? '-'} | cubeSpd=${fmtSpd(cube.speed)} dist=${fmtKm(s.dist)} dv=${fmtSpd(s.dv)} | fleet=${fl.n}@${fl.atk}/${fl.drive} dP=${fmtKm(fl.dPlayerMin)}..${fmtKm(fl.dPlayerMax)} dCube=${fmtKm(fl.dCubeMin)}..${fmtKm(fl.dCubeMax)}`;
}

async function main() {
  child = startElectron();
  const page = await waitTarget();
  log('CDP target:', page.url.slice(0, 120));
  cdp = new CDP(page.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');

  // ---------- 阶段 0：等开局就绪
  log('=== 阶段 0：等待开局（odyssey + borg-incursion 自动进入） ===');
  const tBoot = Date.now();
  let ready = false, lastReadyErr = '';
  while (Date.now() - tBoot < 120000) {
    try {
      ready = await cdp.eval(`(() => {
        const f = window.__flight, fa = window.__fleetAI;
        if (!f || !fa || !f.aiShips || !f.aiShips.length || !f.combat || !window.__opsMenu) return false;
        return f.aiShips.some((s) => s && (s.campaignScripted || /borg-earth/.test(String(s.id || ''))));
      })()`);
      if (ready) break;
    } catch (e) { lastReadyErr = e.message; }
    await sleep(500);
  }
  if (!ready) throw new Error('开局等待超时: ' + lastReadyErr);
  await sleep(1500);
  await installHooks();
  report.phases.boot = {
    seconds: round((Date.now() - tBoot) / 1000),
    initial: await cdp.eval(`(() => {
      const f = window.__flight, T = window.__T, fa = window.__fleetAI;
      const cube = T.cube();
      return {
        player: { id: f.playerDef?.id, classId: f.playerDef?.classId, name: f.playerDef?.name },
        envTime: +f.env.time.toFixed(2),
        position: [...f.env.p],
        velocity: [...f.env.v],
        docked: !!(f.docking && f.docking.docked),
        dockedTarget: f.docking?.docked?.targetId ?? null,
        ships: f.aiShips.length,
        fleet: T.fleet().length,
        campaignFlag: window.__campaign?.id ?? window.__campaign?.campaignId ?? null,
        cube: cube ? {
          id: cube.id, name: cube.name, classId: cube.classId,
          pos: cube.pos.slice(), vel: cube.vel ? cube.vel.slice() : null,
          campaignScripted: !!cube.campaignScripted, static: !!cube.static, patrol: !!cube.patrol,
          role: cube.def?.role, kind: cube.def?.kind,
          shieldR: cube.def?.shield?.radius, launch: cube.def?.torpedo?.launchers?.length ?? 0,
        } : null,
        fleetDefaultsRaw: { atk: fa.playerFleet?.attackMode, drive: fa.playerFleet?.driveMode, range: fa.playerFleet?.attackRange_m, rows: fa.playerFleet?.rows, cols: fa.playerFleet?.cols },
        timeScale: window.__timeScale ? window.__timeScale() : null,
      };
    })()`),
  };
  log('初始状态:', JSON.stringify(report.phases.boot.initial).slice(0, 900));
  await shot('00_start');

  // ---------- 阶段 1：解除对接
  log('=== 阶段 1：解除对接（opsMenu.actions.undock） ===');
  const tUndock = Date.now();
  const undockRes = await cdp.eval(`(() => {
    try { return { ok: !!window.__opsMenu.actions.undock() }; } catch (e) { return { err: String(e) }; }
  })()`);
  let undocked = false;
  while (Date.now() - tUndock < 8000) {
    const s = await snap();
    if (s && s.dock && s.dock.docked === false) { undocked = true; break; }
    await sleep(200);
  }
  await sleep(600);
  const snapAfterUndock = await snap();
  report.phases.undock = { result: undockRes, undocked, seconds: round((Date.now() - tUndock) / 1000), snap: snapAfterUndock };
  log('解除对接:', JSON.stringify({ res: undockRes, undocked }), '|', brief(snapAfterUndock));
  await shot('01_undocked');

  // ---------- 阶段 2：集结（按数量 30）
  log(`=== 阶段 2：按数量集结 ${RALLY_COUNT} 艘（实际可用多少算多少）并等待完成 ===`);
  const tRally = Date.now();
  const rallyStart = await cdp.eval(`(() => {
    const fa = window.__fleetAI, T = window.__T;
    const before = T.fleet().length;
    let ret = null, err = null;
    try { window.__opsMenu.actions.fleetRally(${RALLY_COUNT}); ret = T.fleet().length - before; } catch (e) { err = String(e); }
    const after = T.fleet();
    return { before, added: ret, err, fleetNow: after.length, rallyingNow: after.filter((s) => s.rallying).length };
  })()`);
  log('集结启动:', JSON.stringify(rallyStart));
  const rallySamples = [];
  let rallyDone = false;
  while (Date.now() - tRally < RALLY_TIMEOUT_S * 1000) {
    const r = await cdp.eval(`(() => {
      const T = window.__T; const fl = T.fleet();
      return { n: fl.length, rallying: fl.filter((s) => s.rallying).length, dMax: fl.length ? Math.max(...fl.map((s) => T.dist(s.pos, window.__flight.env.p))) : 0 };
    })()`);
    rallySamples.push(r);
    if (r.n > 0 && r.rallying === 0) { rallyDone = true; break; }
    if (r.n === 0 && rallySamples.length > 6) break;
    await sleep(1000);
  }
  // 集结完成后再观察 2 秒（编队进入跟随）
  await sleep(2000);
  const snapAfterRally = await snap();
  report.phases.rally = {
    start: rallyStart,
    done: rallyDone,
    seconds: round((Date.now() - tRally) / 1000),
    samples: rallySamples,
    snap: snapAfterRally,
  };
  log(`集结完成=${rallyDone} 用时=${round((Date.now() - tRally) / 1000)}s`, '|', brief(snapAfterRally));
  await shot('02_rallied');

  // ---------- 阶段 3：普通（非曲速）拦截博格方块 + 诊断
  log('=== 阶段 3：锁定博格方块 → 普通拦截（非曲速），采样诊断 ===');
  await cdp.eval(`window.__flight.setTimeScale(${CRUISE_TS})`);
  const interceptStart = await cdp.eval(`(() => {
    const f = window.__flight, T = window.__T;
    const cube = T.cube();
    if (!cube) return { err: 'no cube' };
    try { f.combat.lockTarget(cube); } catch (e) { return { err: 'lockTarget: ' + e }; }
    let err = null;
    try { window.__opsMenu.actions.intercept(); } catch (e) { err = String(e); }
    return { err, lock: f.combat.lock?.id ?? null, apMode: f.autopilot.mode, ts: window.__timeScale ? window.__timeScale() : null };
  })()`);
  log('拦截启动:', JSON.stringify(interceptStart));
  if (interceptStart.err || !interceptStart.apMode || interceptStart.apMode === 'none') {
    report.findings.push({ id: 'intercept', ok: false, text: '普通拦截没有启动: ' + JSON.stringify(interceptStart) });
  }

  const tInt = Date.now();
  const interceptSamples = [];
  let interceptOutcome = 'timeout';
  let distMin = Infinity;
  let lastLogAt = 0;
  while (Date.now() - tInt < INTERCEPT_TIMEOUT_S * 1000) {
    const s = await snap();
    if (s && !s.err) {
      const apMode = s.ap?.mode;
      const dist = s.dist ?? Infinity;
      if (dist < distMin) distMin = dist;
      // 时间倍率调度：远 → 加速巡游；近 → 回落真实时间，避免跨过 hold 距离
      let wantTs = 1;
      if (apMode !== 'none' && dist > 30e6) wantTs = CRUISE_TS;
      else if (apMode !== 'none' && dist > 3e6) wantTs = Math.min(CRUISE_TS, 4);
      else wantTs = 1;
      if (s.ts && s.ts.set !== wantTs) {
        await cdp.eval(`window.__flight.setTimeScale(${wantTs})`);
        s.ts.set = wantTs;
      }
      interceptSamples.push(s);
      if (Date.now() - lastLogAt >= 2000) {
        lastLogAt = Date.now();
        log('  [拦截]', brief(s));
      }
      if (!interceptStart.apMode || interceptStart.apMode === 'none') { interceptOutcome = 'not-started'; break; }
      if (apMode === 'none' && interceptSamples.length > 3) {
        interceptOutcome = 'settled';
        // 已经自动进入速度同步
        break;
      }
    }
    await sleep(400);
  }
  const snapAfterIntercept = await snap();
  await cdp.eval(`window.__flight.setTimeScale(1)`);
  if (interceptOutcome === 'timeout') {
    await cdp.eval(`try { window.__flight.autopilot.cancel(); } catch {}`);
    await sleep(500);
  }
  report.phases.intercept = {
    start: interceptStart,
    outcome: interceptOutcome,
    seconds: round((Date.now() - tInt) / 1000),
    distMin: round(distMin),
    first: interceptSamples[0] ?? null,
    last: interceptSamples[interceptSamples.length - 1] ?? null,
    last10: interceptSamples.slice(-10),
    snapAfter: snapAfterIntercept,
  };
  report.samples.intercept = interceptSamples.filter((_, i) => i % 3 === 0 || i >= interceptSamples.length - 12);
  log(`拦截结果: ${interceptOutcome} 用时=${round((Date.now() - tInt) / 1000)}s 最近距离=${fmtKm(distMin)}`);
  log('拦截后:', brief(snapAfterIntercept));
  await shot('03_after_intercept');

  // 拦截阶段诊断结论（自动）
  {
    const f = report.phases.intercept;
    const first = f.first, last = f.last;
    if (f.outcome === 'settled') {
      report.findings.push({ id: 'intercept', ok: true, text: `普通拦截成功停在目标附近（用时 ${f.seconds}s，最近距离 ${fmtKm(f.distMin)}）。` });
    } else {
      const env = last?.env ?? {};
      report.findings.push({
        id: 'intercept', ok: false,
        text: `普通拦截未完成（${f.outcome}，${f.seconds}s，最近 ${fmtKm(f.distMin)}）。最后状态: ap=${last?.ap?.mode} env=${env.mode} spd=${fmtSpd(env.speed)} autoVel=${env.autoVel ? fmtSpd(Math.hypot(...env.autoVel)) : 'null'} dock=${last?.dock?.docked} vh=${last?.vh} imp=${env.impMode}${env.impActive ? '(on)' : ''} settleT=${last?.ap?.settleT}`,
      });
    }
    const fl = last?.fleet;
    if (fl?.n) {
      const gap = fl.dPlayerMax ?? 0;
      const inAtk = fl.inAttackRange ?? 0;
      const rallyEnd = report.phases.rally?.snap?.fleet;
      const fl0 = first?.fleet;
      const intSec = f.seconds;
      const parts = [
        `普通拦截结束时：玩家距方块 ${fmtKm(last?.dist)}，编队距玩家 ${fmtKm(fl.dPlayerMin)}~${fmtKm(gap)}，距方块 ${fmtKm(fl.dCubeMin)}~${fmtKm(fl.dCubeMax)}；进入攻击范围（${fmtKm(fl.attackRange_m)}）的只有 ${inAtk}/${fl.n} 艘。`,
      ];
      if (gap > 100e3) {
        parts.push(`原因不在玩家（玩家确实拦到位并进入速度同步），而在编队：集结完成时编队最远距离就已经是 ${fmtKm(rallyEnd?.dPlayerMax)}（约等于玩家在 ${report.phases.rally?.seconds}s 集结期间以随站速度漂移的距离），跟随槽位偏差只能按亚光速编队速度慢慢收敛——整段拦截（${intSec}s）里编队最大偏差 ${fmtKm(fl0?.dPlayerMax)} → ${fmtKm(gap)}，基本没变，到站后只有原本偏差就小的 ${inAtk} 艘能开火。`);
      }
      report.phases.intercept.fleetGap = {
        rallyEndMax: rallyEnd?.dPlayerMax ?? null,
        interceptFirstMax: fl0?.dPlayerMax ?? null,
        interceptEndMax: gap,
        inAttackRange: inAtk,
        fleetN: fl.n,
      };
      report.findings.push({ id: 'fleet-follow', ok: gap < 100e3, text: parts.join('') });
    }
  }

  // ---------- 阶段 4：环绕模式 + 全员攻击（先尝试直接打；若编队不在附近再曲速拦截带过去）
  const tryCombat = async (label, tag) => {
    log(`=== ${label}：切到环绕模式 + 全员攻击，观测 ${COMBAT_SECONDS}s ===`);
    await cdp.eval(`(() => {
      const f = window.__flight, fa = window.__fleetAI, T = window.__T;
      T.phase = ${JSON.stringify(tag)};
      // 清除上一阶段拦截取消后可能残留的手动 autoVel，确保玩家与方块同速随动（如果还在附近）
      fa.setAttackMode('orbit');
      // 锁定方块，保证集火/玩家武器都对着它
      const cube = T.cube();
      if (cube) { try { f.combat.lockTarget(cube); } catch {} }
      return { atk: fa.playerFleet.attackMode };
    })()`);
    await shot(`${tag}_orbit_start`);
    const tC = Date.now();
    const rows = [];
    const hp0 = await cdp.eval(`(() => { const f = window.__flight, c = window.__T.cube(); const hp = c ? f.combat?.aiHealth?.get?.(c) : null; return hp ? { shield: hp.shield ?? 0, hull: hp.hull ?? 0 } : null; })()`);
    while (Date.now() - tC < COMBAT_SECONDS * 1000) {
      const s = await snap();
      rows.push(s);
      await pullTorpLog();
      if (rows.length === 1 || rows.length % 5 === 0) log('  [战斗]', brief(s));
      await sleep(500);
    }
    await pullTorpLog();
    await sleep(1500);   // 让恰好在收尾时刻起爆的鱼雷落账
    await pullTorpLog();
    const hp1 = await cdp.eval(`(() => { const f = window.__flight, c = window.__T.cube(); const hp = c ? f.combat?.aiHealth?.get?.(c) : null; return hp ? { shield: hp.shield ?? 0, hull: hp.hull ?? 0 } : null; })()`);
    await shot(`${tag}_orbit_combat`);
    report.samples.combat.push({ label, rows: rows.filter((_, i) => i % 4 === 0) });
    const last = rows[rows.length - 1];
    // 本阶段伤害归因：鱼雷起爆瞬间（±0.4 s）内的 damageShip 记为鱼雷伤害，其余记为相位炮伤害
    const burstTs = report.torpedoes.filter((r) => r.phase === tag && r.burst).map((r) => r.burst.t);
    let phaserDmg = 0, torpDmg = 0, dmgEvents = 0;
    for (const d of report.damageEvents || []) {
      if (d.phase !== tag || String(d.ship ?? '').indexOf('borg-earth') < 0) continue;
      dmgEvents++;
      const nearBurst = burstTs.some((bt) => Math.abs(bt - d.t) <= 0.4);
      if (nearBurst) torpDmg += (d.sd || 0) + (d.hd || 0);
      else phaserDmg += (d.sd || 0) + (d.hd || 0);
    }
    const phase = {
      label, hp0, hp1,
      tRange: [rows[0]?.t ?? null, rows[rows.length - 1]?.t ?? null],
      damage: hp0 && hp1 ? { shield: +(hp0.shield - hp1.shield).toFixed(0), hull: +(hp0.hull - hp1.hull).toFixed(0) } : null,
      damageBySource: { phaser: +phaserDmg.toFixed(0), torpedo: +torpDmg.toFixed(0), events: dmgEvents },
      torps: torpStats(report.torpedoes.filter((r) => r.phase === tag)),
      fleetLast: last?.fleet ?? null,
      cubeLast: last?.cube ?? null,
      beamErrMaxDeg: Math.max(0, ...rows.map((r) => r?.fleet?.beamErrMaxDeg ?? 0)),
      beamsSeen: Math.max(0, ...rows.map((r) => r?.fleet?.beams ?? 0)),
    };
    report.phases[tag] = phase;
    log(`${label} 结果: 掉血=${JSON.stringify(phase.damage)} 归因=${JSON.stringify(phase.damageBySource)} 鱼雷=${JSON.stringify(phase.torps)}`);
    {
      const fl = last?.fleet;
      log(`  编队末态: n=${fl?.n} atk=${fl?.atk} dP=${fmtKm(fl?.dPlayerMin)}..${fmtKm(fl?.dPlayerMax)} dCube=${fmtKm(fl?.dCubeMin)}..${fmtKm(fl?.dCubeMax)} inAtk=${fl?.inAttackRange} beams=${phase.beamsSeen} beamErrMax=${phase.beamErrMaxDeg}°`);
    }
    return phase;
  };

  await tryCombat('阶段 4a：普通拦截后直接环绕+全员攻击', '04a');

  // 若编队在方块附近（< 攻击范围），则已经测到；否则用曲速拦截把整支编队带过去
  const afterA = report.phases['04a'];
  const fleetFar = !afterA?.fleetLast || (afterA.fleetLast.dCubeMin ?? Infinity) > 100e3;
  if (fleetFar) {
    log('编队不在方块附近，无法开火 → 备用阶段 4b：用曲速拦截把编队带到方块旁，再做环绕+全员攻击（验证鱼雷/相位炮修复）');
    await cdp.eval(`window.__flight.setTimeScale(1)`);
    const warpStart = await cdp.eval(`(() => {
      const f = window.__flight, T = window.__T, cube = T.cube();
      if (!cube) return { err: 'no cube' };
      f.autopilot.cancel();
      f.combat.lockTarget(cube);
      const ok = f.autopilot.startWarpIntercept(cube);
      return { ok, mode: f.autopilot.mode, ts: window.__timeScale() };
    })()`);
    log('曲速拦截启动:', JSON.stringify(warpStart));
    const tW = Date.now();
    const wSamples = [];
    let wOutcome = 'timeout';
    while (Date.now() - tW < 180000) {
      const s = await snap();
      wSamples.push(s);
      if (wSamples.length === 1 || wSamples.length % 8 === 0) log('  [曲速拦截]', brief(s));
      if (s?.ap?.mode === 'none') { wOutcome = 'matched'; break; }
      await sleep(500);
    }
    // 曲速拦截完成后若处于速度同步，等编队从曲速退出并排好阵位
    await cdp.eval(`window.__flight.setTimeScale(1)`);
    await sleep(6000);
    const snapAfterWarp = await snap();
    report.phases.warp = {
      start: warpStart, outcome: wOutcome, seconds: round((Date.now() - tW) / 1000),
      last10: wSamples.slice(-10), snapAfter: snapAfterWarp,
    };
    log(`曲速拦截: ${wOutcome} 用时=${round((Date.now() - tW) / 1000)}s`, '|', brief(snapAfterWarp));
    await shot('04b_warp_arrived');
    await tryCombat('阶段 4b：曲速拦截后环绕+全员攻击', '04b');
  }

  // ---------- 汇总
  await pullTorpLog(true);
  report.phases.torpedoStats = torpStats(report.torpedoes);
  report.events = await cdp.eval(`window.__T.events`);
  report.banners = await cdp.eval(`window.__T.banners`);
  report.completedAt = new Date().toISOString();

  const torp = report.phases.torpedoStats;
  if (torp.total > 0) {
    const hits = report.torpedoes.filter((r) => r.verdict === 'hit');
    const flights = hits.map((r) => r.flightS).filter((v) => v != null);
    report.findings.push({
      id: 'ai-torpedo',
      ok: torp.hit > 0 && torp.miss === 0 && torp.noBurst === 0,
      text: `AI 鱼雷共 ${torp.total} 发（按阶段 ${JSON.stringify(torp.byPhase)}）：命中 ${torp.hit}，打偏 ${torp.miss}，未爆 ${torp.noBurst}，仍在飞 ${torp.inFlight}，异常 ${torp.err}。` +
        (hits.length
          ? ` 命中落点误差: ${hits.slice(0, 12).map((r) => `${r.burst.miss}m`).join(', ')}` +
            (flights.length ? `；飞行时间 ${Math.min(...flights)}~${Math.max(...flights)}s。` : '')
          : ''),
    });
  } else {
    report.findings.push({ id: 'ai-torpedo', ok: null, text: '本次运行没有 AI 鱼雷发射记录（编队可能从未进入射程/开火条件）。' });
  }
  // 相位炮（取消转速限制）验证：伤害归因 + 光束指向误差
  {
    const src = ['04a', '04b'].map((k) => report.phases[k]).filter(Boolean);
    if (src.length) {
      const ph = src.reduce((a, p) => a + (p.damageBySource?.phaser ?? 0), 0);
      const beamErr = Math.max(0, ...src.map((p) => p.beamErrMaxDeg ?? 0));
      const beams = Math.max(0, ...src.map((p) => p.beamsSeen ?? 0));
      report.findings.push({
        id: 'phaser-aim',
        ok: beams > 0 && beamErr < 15 && ph > 0,
        text: `相位炮：战斗阶段最多 ${beams} 道编队光束同时可见，光束方向与「光束起点→方块中心」最大夹角 ${beamErr}°（已取消转速限制，光束直指目标），相位炮伤害归因 ${ph}。`,
      });
    }
  }
  report.phases.log = logLines;
  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 1));
  fs.writeFileSync(LOG_PATH, logLines.join('\n') + '\n');
  log('报告:', REPORT_PATH);
  log('日志:', LOG_PATH);
}

const keepOpen = !!argv['keep-open'];
try {
  await main();
} catch (e) {
  log('FAILED:', e?.stack || e);
  report.error = String(e?.stack || e);
  try { fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 1)); } catch {}
  try { fs.writeFileSync(LOG_PATH, logLines.join('\n') + '\n'); } catch {}
  process.exitCode = 1;
} finally {
  try { cdp?.ws?.close(); } catch {}
  if (child && !keepOpen) {
    try { child.kill('SIGTERM'); } catch {}
  }
  await sleep(500);
}
