// Electron 主进程：本地 app:// 协议 + WebGPU 启用 + 冒烟截图模式
import { app, BrowserWindow, protocol, net } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const SMOKE = process.argv.includes('--smoke');
const SELFTEST = process.argv.includes('--selftest');
const SHOTS = process.argv.includes('--shots');
const WARPDEMO = process.argv.includes('--warpdemo');
const SOLARSHOTS = process.argv.includes('--solarshots');
const VIEW = process.argv.includes('--view');
const FLY = process.argv.includes('--fly');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } },
]);

// WebGPU（macOS/Metal）。若环境不支持，three 的 WebGPURenderer 会自动回退 WebGL2。
app.commandLine.appendSwitch('enable-unsafe-webgpu');
app.commandLine.appendSwitch('ignore-gpu-blocklist');

function serveAppProtocol() {
  protocol.handle('app', (request) => {
    const url = new URL(request.url);
    const filePath = path.join(ROOT, decodeURIComponent(url.pathname));
    return net.fetch(pathToFileURL(filePath).toString());
  });
}

function outDir() {
  const dir = path.join(ROOT, 'tests/output');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function captureAndExit(win, logs, metrics, name = 'smoke') {
  try {
    await sleep(8000);
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(outDir(), `${name}.png`), img.toPNG());
    fs.writeFileSync(path.join(outDir(), `${name}_log.txt`), logs.join('\n'));
    if (metrics) fs.writeFileSync(path.join(outDir(), `${name}.json`), metrics);
    console.log(`SMOKE_OK tests/output/${name}.png`);
  } catch (err) {
    console.error('SMOKE_CAPTURE_FAIL', err);
  }
  app.exit(0);
}

// 端到端自检：用真实键盘/鼠标事件驱动渲染进程，验证输入→飞行模型→HUD 链路
async function runSelfTest(win, logs) {
  const js = (code) => win.webContents.executeJavaScript(code);
  const state = () => js(`(() => {
    const f = window.__flight;
    const c = f.controller;
    const att = c.getAttitude(new (f.controller.forward.constructor)(...f.env.up));
    const D = 180 / Math.PI;
    return {
      level: c.level.label,
      speed: +c.speed.toFixed(3),
      rollDeg: +(c.roll * D).toFixed(3),
      pitchDeg: +att.pitch.toFixed(3),
      forward: [c.forward.x, c.forward.y, c.forward.z].map(v => +v.toFixed(6)),
      velocity: [c.velocity.x, c.velocity.y, c.velocity.z].map(v => +v.toFixed(6)),
      pos: f.env.p.map(v => +v.toFixed(3)),
      alt: +f.env.altitude.toFixed(2),
      mode: f.env.mode,
      rig: f.rig.state,
      throttleText: document.getElementById('hud-throttle').textContent,
    };
  })()`);
  const key = async (type, keyCode) => win.webContents.sendInputEvent({ type, keyCode });
  const tap = async (keyCode) => { await key('keyDown', keyCode); await sleep(60); await key('keyUp', keyCode); await sleep(140); };

  const report = { logs: [], steps: [] };
  try {
    await sleep(1200);
    // 1) O ×3 -> 3/4 档；等 10 s 验证锁存
    await tap('O'); await tap('O'); await tap('O');
    await sleep(600);
    const afterO = await state();
    report.steps.push({ step: 'O×3', level: afterO.level, speed: afterO.speed });
    await sleep(10000);
    const afterWait = await state();
    report.steps.push({ step: 'O×3 +10s', level: afterWait.level, speed: afterWait.speed, alt: afterWait.alt });

    // 2) W 按住 1 s -> 俯角约 60°（此时 roll=0，避免滚转削弱俯仰分量）
    const wBefore = await state();
    await key('keyDown', 'W');
    await sleep(1000);
    await key('keyUp', 'W');
    const wAfter = await state();
    await sleep(1000);
    const wHold = await state();
    report.steps.push({
      step: 'W 1s',
      pitchBefore: wBefore.pitchDeg, pitchMid: wAfter.pitchDeg, pitchHold: wHold.pitchDeg,
    });

    // 3) K 按住 1 s -> 水平偏航约 60°，roll 不变
    const kBefore = await state();
    await key('keyDown', 'K');
    await sleep(1000);
    await key('keyUp', 'K');
    const kAfter = await state();
    report.steps.push({
      step: 'K 1s',
      forwardBefore: kBefore.forward, forwardAfter: kAfter.forward,
      rollBefore: kBefore.rollDeg, rollAfter: kAfter.rollDeg,
    });

    // 4) A 按住 0.5 s -> roll ≈ 60°，forward 变化 < 1°
    const aBefore = await state();
    await key('keyDown', 'A');
    await sleep(500);
    await key('keyUp', 'A');
    const aAfter = await state();
    await sleep(1000);
    const aHold = await state();
    report.steps.push({
      step: 'A 0.5s',
      rollBefore: aBefore.rollDeg, rollMid: aAfter.rollDeg, rollHold: aHold.rollDeg,
      forwardBefore: aBefore.forward, forwardAfter: aAfter.forward,
    });
    const imgRoll = await win.webContents.capturePage();
    fs.writeFileSync(path.join(outDir(), 'e2e_roll.png'), imgRoll.toPNG());

    // 5) L 连按 4 次：3/4 → 1/2 → 1/4 → 0 → -1，速度方向与船头夹角 180°
    for (let i = 0; i < 4; i++) await tap('L');
    await sleep(400);
    const l1 = await js(`(() => {
      const c = window.__flight.controller;
      const D = 180 / Math.PI;
      const dot = c.velocity.x * c.forward.x + c.velocity.y * c.forward.y + c.velocity.z * c.forward.z;
      const ang = Math.acos(Math.max(-1, Math.min(1, dot / (c.velocity.length() * c.forward.length() || 1)))) * D;
      return { level: c.level.label, speed: +c.speed.toFixed(3), angleDeg: +ang.toFixed(3) };
    })()`);
    report.steps.push({ step: 'L×4 → -1', ...l1 });
    await sleep(600);
    const imgThrottle = await win.webContents.capturePage();
    fs.writeFileSync(path.join(outDir(), 'e2e_throttle.png'), imgThrottle.toPNG());

    // 6) 鼠标左键拖动 90° 环绕；再按 "/" 复位
    const camBefore = await state();
    const cx = 720, cy = 450;
    const dx = Math.round(90 / 0.35); // dragYawSensitivity_degPerPx = 0.35
    await win.webContents.sendInputEvent({ type: 'mouseDown', x: cx, y: cy, button: 'left', clickCount: 1 });
    for (let i = 1; i <= 10; i++) {
      await win.webContents.sendInputEvent({ type: 'mouseMove', x: cx + (dx * i) / 10, y: cy, button: 'left' });
      await sleep(20);
    }
    await win.webContents.sendInputEvent({ type: 'mouseUp', x: cx + dx, y: cy, button: 'left', clickCount: 1 });
    await sleep(400);
    const camDragged = await state();
    const imgDrag = await win.webContents.capturePage();
    fs.writeFileSync(path.join(outDir(), 'e2e_camera.png'), imgDrag.toPNG());
    await tap('/');
    await sleep(200);
    const camReset = await state();
    report.steps.push({
      step: 'camera drag 90° + / reset',
      rigBefore: camBefore.rig, rigDragged: camDragged.rig, rigReset: camReset.rig,
      forwardUnchanged: camBefore.forward, forwardAfterDrag: camDragged.forward,
    });
    const img2 = await win.webContents.capturePage();
    fs.writeFileSync(path.join(outDir(), 'e2e_camera_reset.png'), img2.toPNG());

    fs.writeFileSync(path.join(outDir(), 'e2e_report.json'), JSON.stringify(report, null, 2));
    fs.writeFileSync(path.join(outDir(), 'e2e_log.txt'), logs.join('\n'));
    console.log('SELFTEST_OK ' + JSON.stringify(report.steps));
  } catch (err) {
    console.error('SELFTEST_FAIL', err?.stack || err);
  }
  app.exit(0);
}

// 视觉巡检：在不同高度/视角截图，定位地形黑洞与贴图问题
async function runShots(win) {
  const js = (code) => win.webContents.executeJavaScript(code);
  const shot = async (name) => {
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(outDir(), `${name}.png`), img.toPNG());
    console.log('SHOT ' + name);
  };
  const setAlt = (alt_m) => js(`(() => {
    const f = window.__flight;
    const V = f.controller.forward.constructor;
    const b = f.env.nearestBody().body;      // 当前星球（地球或月球）
    const up = f.env.up;
    const r0 = b.R + ${alt_m};
    f.env.p = [b.center[0] + up[0] * r0, b.center[1] + up[1] * r0, b.center[2] + up[2] * r0];
    f.env.v = [0, 0, 0];
    f.controller.setThrottleLevel(2);
    // 姿态复位为水平（否则上一次巡检的抬头姿态会带到后续截图）
    const fw = [f.controller.forward.x, f.controller.forward.y, f.controller.forward.z];
    const d = fw[0] * up[0] + fw[1] * up[1] + fw[2] * up[2];
    let h = [fw[0] - d * up[0], fw[1] - d * up[1], fw[2] - d * up[2]];
    const hl = Math.hypot(h[0], h[1], h[2]) || 1;
    h = [h[0] / hl, h[1] / hl, h[2] / hl];
    f.controller.setAttitude(new V(...h), new V(...up), 0);
    f.rig.reset();
    return f.env.altitude;
  })()`);
  try {
    await sleep(9000);
    await shot('probe_ground');
    // 低空抬头：相机在船后下方，容易被地形遮挡/钻入地下（历史黑圆高发场景）
    await js(`(() => {
      const f = window.__flight;
      const V = f.controller.forward.constructor;
      for (let i = 0; i < 60; i++) f.controller.update(1 / 60, { pitchDir: -1, upRef: new V(...f.env.up), integrate: false });
      f.rig.zoom(4000);
      for (let i = 0; i < 25; i++) f.rig.zoom(240);
    })()`);
    await sleep(3000); await shot('probe_low_pitchup_camfar');
    await js(`(() => { window.__flight.rig.reset(); })()`);
    await setAlt(2000); await sleep(6000); await shot('probe_2km');
    await setAlt(20000); await sleep(6000); await shot('probe_20km');
    await setAlt(120000); await sleep(6000); await shot('probe_120km');
    await setAlt(149000); await sleep(5000); await shot('probe_149km');
    await setAlt(151000); await sleep(5000); await shot('probe_151km');
    // 相机环绕 120°，检查是否有黑色圆环/缺口
    await js(`window.__flight.rig.drag(120 / 0.35, 0)`);
    await sleep(2500); await shot('probe_120km_orbit');
    // 超远缩放（2000 万米）：星球必须仍然被渲染出来（可以降 LOD，不能消失/中间空洞）
    await js(`(() => {
      const f = window.__flight;
      const b = f.env.nearestBody().body;
      const up = f.env.up;
      const r0 = b.R + 800;
      f.env.p = [b.center[0] + up[0] * r0, b.center[1] + up[1] * r0, b.center[2] + up[2] * r0];
      f.env.v = [0, 0, 0];
      f.rig.reset();
      f.rig.distance = 2.0e7;
    })()`);
    await sleep(7000); await shot('probe_farzoom');
  } catch (err) {
    console.error('SHOTS_FAIL', err?.stack || err);
  }
  app.exit(0);
}

// 曲速表现巡检：自动进入/退出曲速，在关键时间点截图
/** 巡检：从四个方向看星球正面（用于核对贴图经纬度/大陆位置是否镜像） */
async function runPlanetView(win) {
  const js = (code) => win.webContents.executeJavaScript(code);
  const shot = async (name) => {
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(outDir(), `${name}.png`), img.toPNG());
    console.log('SHOT ' + name);
  };
  const face = (d) => js(`(() => {
    const f = window.__flight; const V = f.controller.forward.constructor;
    const b = f.env.nearestBody().body;
    const d = [${d}];
    const len = Math.hypot(d[0], d[1], d[2]) || 1;
    const u = [d[0] / len, d[1] / len, d[2] / len];
    const h = b.R * 2.6;
    f.env.p = [b.center[0] + u[0] * h, b.center[1] + u[1] * h, b.center[2] + u[2] * h];
    f.env.v = [0, 0, 0];
    f.controller.setThrottleLevel(2);
    // 船头指向星球中心；up 取世界 +Y，并正交化（避免与 forward 平行时基向量退化）
    const fwd = [-u[0], -u[1], -u[2]];
    let upR = Math.abs(fwd[1]) > 0.95 ? [1, 0, 0] : [0, 1, 0];
    const proj = fwd[0] * upR[0] + fwd[1] * upR[1] + fwd[2] * upR[2];
    upR = [upR[0] - proj * fwd[0], upR[1] - proj * fwd[1], upR[2] - proj * fwd[2]];
    const ul = Math.hypot(upR[0], upR[1], upR[2]) || 1;
    upR = [upR[0] / ul, upR[1] / ul, upR[2] / ul];
    f.controller.setAttitude(new V(...fwd), new V(...upR), 0);
    f.rig.reset();
    f.rig.distance = 5000;
  })()`);
  await sleep(9000);
  await face([1, 0, 0]); await sleep(5000); await shot('view_plusX');
  await face([0, 0, 1]); await sleep(5000); await shot('view_plusZ');
  await face([-1, 0, 0]); await sleep(5000); await shot('view_minusX');
  await face([0, 0, -1]); await sleep(5000); await shot('view_minusZ');
  await face([0, 1, 0]); await sleep(5000); await shot('view_northPole');
  app.exit(0);
}

async function runWarpDemo(win) {
  const js = (code) => win.webContents.executeJavaScript(code);
  const shot = async (name) => {
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(outDir(), `${name}.png`), img.toPNG());
    console.log('SHOT ' + name + ' ' + JSON.stringify(await js('window.__warpState && window.__warpState()')));
  };
  try {
    await sleep(2500);
    // 先抬到 2 km 再曲速，避免贴地时一步撞到前方地形直接退出
    await js(`(() => {
      const f = window.__flight;
      const b = f.env.nearestBody().body;
      const up = f.env.up;
      const r0 = b.R + 15000;
      f.env.p = [b.center[0] + up[0] * r0, b.center[1] + up[1] * r0, b.center[2] + up[2] * r0];
      f.env.v = [0, 0, 0];
      f.controller.setThrottleLevel(2);
    })()`);
    await sleep(400);
    await js('window.__warpToggle()');
    // 只为截图放慢拉伸（真实 2 s 节奏由 charge 0.35 + stretch 1.2 + launch 0.45 保证）
    await js('window.__warpFx.cfg.stretch_s = 6');
    await sleep(2200); await shot('warp_stretch');
    console.log('STRETCH_STATE ' + JSON.stringify(await js('window.__warpState()')));
    await js('window.__warpFx.cfg.stretch_s = 0.05');
    await sleep(800); await shot('warp_launch_catchup');
    await sleep(1300); await shot('warp_flyaway');
    // 轮询到"飞走"那一帧（进入 cruising）立刻截图，抓远处十字星芒
    for (let i = 0; i < 120; i++) {
      const st = await js('window.__warpState()');
      if (st.state === 'cruising') break;
      await sleep(40);
    }
    await shot('warp_fly');                               // 飞走：远处十字星芒
    await sleep(500); await shot('warp_cruise');          // 进入曲速：拉丝 + 镜头已跟上
    await js('window.__flight.rig.distance = 220');
    await sleep(500); await shot('warp_zoom_in');          // 拉近：体积应自适应
    await js('window.__flight.rig.distance = 5000');
    await sleep(500); await shot('warp_zoom_out');         // 拉远：体积应自适应
    await js('window.__flight.rig.distance = 800');
    await sleep(200);
    await js('window.__warpToggle()');
    const streakProbe = `(() => {
      const fx = window.__warpFx;
      let mn = 1e9, mx = -1e9;
      for (const m of fx.streaks) { if (m.scale.z < mn) mn = m.scale.z; if (m.scale.z > mx) mx = m.scale.z; }
      return { st: fx.state, dropT: +(fx.dropT || 0).toFixed(2), op: +fx.streakMat.opacity.toFixed(3),
               mn: +mn.toFixed(1), mx: +mx.toFixed(1), burst: !!fx.burstGroup.visible };
    })()`;
    for (const [ms, name] of [[150, 'warp_exit_a'], [350, 'warp_exit_b'], [400, 'warp_exit_c'],
      [400, 'warp_exit_d'], [1700, 'warp_exit_e'], [1700, 'warp_exit_f'],
      [1700, 'warp_exit_g'], [600, 'warp_exit_h']]) {
      await sleep(ms);
      await shot(name);
      console.log('STREAK ' + name + ' ' + JSON.stringify(await js(streakProbe)));
    }
  } catch (err) {
    console.error('WARPDEMO_FAIL', err?.stack || err);
  }
  app.exit(0);
}

// 太阳系巡检：传送到火星/土星/木星附近截图，检查行星贴图、土星环与日照
async function runSolarShots(win) {
  const js = (code) => win.webContents.executeJavaScript(code);
  const shot = async (name) => {
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(outDir(), `${name}.png`), img.toPNG());
    console.log('SHOT ' + name);
  };
  const gotoBody = (key, distMul, elev, azX = 0.78, azZ = 0.62) => js(`(() => {
    const f = window.__flight;
    const V = f.controller.forward.constructor;
    const info = window.__solarInfo('${key}');
    const R = info.R;
    const d = R * ${distMul};
    const h = Math.hypot(${azX}, ${azZ}) || 1;
    const p = [
      info.pos[0] + d * ${azX} / h,
      info.pos[1] + d * ${elev},
      info.pos[2] + d * ${azZ} / h,
    ];
    f.env.p = p;
    f.env.v = [0, 0, 0];
    f.env.setWarp(false);
    const dir = new V(info.pos[0] - p[0], info.pos[1] - p[1], info.pos[2] - p[2]).normalize();
    const up = new V(p[0] - info.pos[0], p[1] - info.pos[1], p[2] - info.pos[2]).normalize();
    f.controller.setAttitude(dir, up, 0);
    f.rig.reset();
    return { name: info.name, d };
  })()`);
  try {
    await sleep(3500);
    // 地面朝太阳方向：验证太阳本体/光晕与地平线遮挡
    await js(`(() => {
      const f = window.__flight;
      const V = f.controller.forward.constructor;
      const info = window.__solarInfo('sun');
      const p = f.env.p;
      const dir = new V(info.pos[0] - p[0], info.pos[1] - p[1], info.pos[2] - p[2]).normalize();
      const up = new V(...f.env.up);
      f.controller.setAttitude(dir, up, 0);
      f.rig.reset();
    })()`);
    await sleep(1200); await shot('solar_sun_earth');
    console.log('GOTO mars ' + JSON.stringify(await gotoBody('mars', 3.2, 0.25)));
    await sleep(4200); await shot('solar_mars');
    // 火星近地：检查全球贴图 + 4K 细节/法线在地表是否可见
    await js(`(() => {
      const f = window.__flight;
      const V = f.controller.forward.constructor;
      const info = window.__solarInfo('mars');
      f.env.p = [info.pos[0], info.pos[1] + info.R + 2500, info.pos[2]];
      f.env.v = [0, 0, 0];
      f.env.setWarp(false);
      f.controller.setAttitude(new V(1, 0, 0), new V(0, 1, 0), 0);
      f.rig.reset();
    })()`);
    await sleep(8000); await shot('solar_mars_low');
    console.log('GOTO saturn ' + JSON.stringify(await gotoBody('saturn', 4.8, 0.35)));
    await sleep(4200); await shot('solar_saturn');
    // 侧视：相机几乎落在土星赤道面内，检查星环与星球的前后遮挡
    console.log('GOTO saturn_edge ' + JSON.stringify(await gotoBody('saturn', 4.8, 0.01, 0.0, 1.0)));
    await sleep(2500); await shot('solar_saturn_edge');
    console.log('GOTO jupiter ' + JSON.stringify(await gotoBody('jupiter', 3.6, 0.2)));
    await sleep(4200); await shot('solar_jupiter');
    // 诊断：挂起该行星的精细地形，只留 SolarView 球体，判断黑点来自哪一层
    await js(`(() => { window.__planetSystems && window.__planetSystems.get('jupiter').suspend(); })()`);
    await sleep(800); await shot('solar_jupiter_sphere');
    // 星图 + 搜索
    await js(`document.getElementById('starmap-btn').click()`);
    await sleep(400);
    await js(`(() => {
      const i = document.getElementById('starmap-search');
      i.value = '土星';
      i.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await sleep(400); await shot('solar_starmap_search');
  } catch (err) {
    console.error('SOLARSHOTS_FAIL', err?.stack || err);
  }
  app.exit(0);
}

// 高速低空巡航压力测试：检查 LOD 流式缺口/蓝圆圈
async function runFly(win) {
  const js = (code) => win.webContents.executeJavaScript(code);
  const shot = async (name) => {
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(outDir(), `${name}.png`), img.toPNG());
    console.log('SHOT ' + name);
  };
  try {
    await sleep(9000);
    await js(`(() => {
      const f = window.__flight;
      const V = f.controller.forward.constructor;
      const up = f.env.up;
      f.env.p = [up[0] * (6371000 + 5000), up[1] * (6371000 + 5000), up[2] * (6371000 + 5000)];
      f.env.v = [0, 0, 0];
      const fw = [f.controller.forward.x, f.controller.forward.y, f.controller.forward.z];
      const d = fw[0] * up[0] + fw[1] * up[1] + fw[2] * up[2];
      let h = [fw[0] - d * up[0], fw[1] - d * up[1], fw[2] - d * up[2]];
      const hl = Math.hypot(h[0], h[1], h[2]) || 1;
      h = [h[0] / hl, h[1] / hl, h[2] / hl];
      f.controller.setAttitude(new V(...h), new V(...up), 0);
      f.controller.setThrottleLevel(3);
      f.rig.reset();
    })()`);
    for (let i = 0; i < 6; i++) {
      await sleep(3500);
      await shot('fly_' + i);
    }
  } catch (err) {
    console.error('FLY_FAIL', err?.stack || err);
  }
  app.exit(0);
}

async function createWindow() {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    backgroundColor: '#05070d',
    show: !SMOKE ? true : true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  const logs = [];
  // 自检期间屏蔽物理鼠标（真实拖动/滚轮会污染相机指标）；webContents.sendInputEvent 注入的事件仍生效。
  if (SELFTEST || SHOTS || FLY) win.setIgnoreMouseEvents(true);
  win.webContents.on('console-message', (_e, level, message) => {
    logs.push(message);
    console.log(`[renderer] ${message}`);
    if (message.startsWith('SHIP_READY')) {
      if (SELFTEST) runSelfTest(win, logs);
      else if (SHOTS) runShots(win);
      else if (WARPDEMO) runWarpDemo(win);
      else if (SOLARSHOTS) runSolarShots(win);
      else if (VIEW) runPlanetView(win);
      else if (FLY) runFly(win);
      else if (SMOKE) captureAndExit(win, logs, message.slice('SHIP_READY '.length));
    }
  });

  win.webContents.on('render-process-gone', (_e, d) => {
    console.error('RENDER_GONE', JSON.stringify(d));
    if (SMOKE) app.exit(2);
  });

  // --planet=moon 选择星球（默认地球）
  const planetArg = (process.argv.find((a) => a.startsWith('--planet=')) || '').split('=')[1];
  const q = [];
  if (SMOKE || SHOTS || FLY || WARPDEMO || VIEW || SOLARSHOTS) q.push('noinput=1');
  if (process.argv.includes('--nocloud')) q.push('nocloud=1');
  if (process.argv.includes('--starmap')) q.push('starmap=1');
  if (planetArg) q.push('planet=' + encodeURIComponent(planetArg));
  await win.loadURL('app://bundle/src/renderer/index.html' + (q.length ? '?' + q.join('&') : ''));
  if (SMOKE) {
    // 兜底：20 s 未就绪则失败退出
    setTimeout(() => {
      console.error('SMOKE_TIMEOUT');
      fs.mkdirSync(path.join(ROOT, 'tests/output'), { recursive: true });
      fs.writeFileSync(path.join(ROOT, 'tests/output/smoke_log.txt'), logs.join('\n'));
      app.exit(3);
    }, 90000);
  }
  return win;
}

app.whenReady().then(async () => {
  serveAppProtocol();
  await createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' || SMOKE) app.quit();
});
