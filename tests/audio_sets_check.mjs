#!/usr/bin/env node
// 校验：AI 舰（敌/友）武器音效按各自 ship.json 的 audio 配置加载（而非玩家那套/默认）。
// 只驱动应用做检查，不改游戏逻辑。用法: node tests/audio_sets_check.mjs [--port=9335]
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = Object.fromEntries(process.argv.slice(2).map((a) => {
  const m = /^--([^=]+)=(.*)$/.exec(a);
  return m ? [m[1], m[2]] : [a.replace(/^--/, ''), true];
}));
const PORT = Number(argv.port ?? 9335);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let child;
try {
  child = spawn(path.join(ROOT, 'node_modules/.bin/electron'), ['.', '--ship=odyssey', '--campaign=borg-incursion', `--remote-debugging-port=${PORT}`], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', () => {});
  child.stderr.on('data', () => {});

  let target = null;
  for (let i = 0; i < 90 && !target; i++) {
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

  // 等开局 + 模型/AI 舰就绪 + 音效预载
  for (let i = 0; i < 60; i++) {
    const ok = await evalPage(`!!(window.__flight && window.__flight.aiShips?.some(s => s.def?.audio) && window.__shipAudio?.combatSets)`).catch(() => false);
    if (ok) break;
    await sleep(500);
  }
  await sleep(2500);

  const out = await evalPage(`(() => {
    const a = window.__shipAudio;
    const byClass = {};
    for (const s of window.__flight.aiShips) {
      const d = s.def; if (!d) continue;
      const key = a.combatSetFor(d);
      byClass[d.classId + '/' + d.id] = {
        audioCfg: d.audio ? Object.fromEntries(Object.entries(d.audio).filter(([, v]) => v)) : {},
        setKey: key ? key.slice(-40) : null,
        loaded: !!(key && a.combatSets.get(key)),
        phaserDur: (key && a.combatSets.get(key)?.get('phaser')?.duration) ?? null,
        torpLaunchDur: (key && a.combatSets.get(key)?.get('torpedoLaunch')?.duration) ?? null,
      };
    }
    const playerDurs = {};
    for (const k of ['phaser', 'torpedoLaunch', 'torpedoHit']) playerDurs[k] = a.combat.get(k)?.duration ?? null;
    return {
      setsLoaded: a.combatSets.size,
      playerCombatDurs: playerDurs,
      activeShips: window.__flight.aiShips.length,
      byClass,
    };
  })()`);

  console.log('setsLoaded:', out.setsLoaded, '| activeShips:', out.activeShips);
  console.log('player combat durations:', JSON.stringify(out.playerCombatDurs));
  const want = ['Brel/akira', 'akira/akira', 'borgcube/borg-earth-cube', 'galaxy/enterprise-d', 'Defiant/Defiant'];
  let shown = 0;
  for (const [k, v] of Object.entries(out.byClass)) {
    const cfg = JSON.stringify(v.audioCfg || {});
    const isCustom = cfg !== '{}';
    if (want.includes(k) || (isCustom && shown < 12)) {
      shown++;
      console.log(' ', k, '| cfg:', cfg, '| loaded:', v.loaded, '| phaserDur:', v.phaserDur, '| torpLaunchDur:', v.torpLaunchDur);
    }
  }
  const missing = Object.entries(out.byClass).filter(([, v]) => !v.loaded);
  console.log(missing.length ? `NOT LOADED: ${missing.map(([k]) => k).join(', ')}` : 'all AI defs have loaded audio sets');
  ws.close();
} catch (e) {
  console.error('FAIL', e);
  process.exitCode = 1;
} finally {
  try { child?.kill(); } catch {}
}
