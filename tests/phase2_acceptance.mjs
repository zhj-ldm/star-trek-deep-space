// 阶段 2 验收：星球约束 + A7 起飞（h=0 → 400 km，1 档，时间加速 ×20）
// 运行：npm run test:phase2
import fs from 'node:fs';
import { Vector3 } from 'three';
import { CONFIG } from '../src/shared/config.js';
import { FlightController } from '../src/shared/flightController.js';
import { PlanetFlight } from '../src/shared/planet/flightEnv.js';
import { R_PLANET, ATMO, SUN_DIR, gravityAt, PAD } from '../src/shared/planet/constants.js';
import { terrainHeight } from '../src/shared/planet/terrain.js';
import {
  keplerPropagate, keplerHandoff, altitudeOf, mag, sub, integrateGravity,
} from '../src/shared/planet/orbit.js';
import { singleScattering } from '../src/shared/planet/scattering.js';
import { selectChunks } from '../src/shared/planet/lod.js';
import { chunkSize } from '../src/shared/planet/cubesphere.js';

const results = [];
function check(id, name, ok, detail) {
  results.push({ id, name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}  ${name}\n      ${detail}`);
}

// ---------------------------------------------------------------- P1 星球基本约束
{
  const R = R_PLANET;
  // f64 世界坐标：在 6371 km 量级上 1 mm 必须可分辨
  const big = R + 400e3;
  const f64ok = Math.abs((big + 0.001) - big - 0.001) < 1e-6 && Math.fround(big + 0.001) === Math.fround(big);
  const g0 = gravityAt(0);
  const g400 = gravityAt(400e3);
  const gExpect = 9.81 * Math.pow(R / (R + 400e3), 2);
  const ok = R === 6371e3 && f64ok && Math.abs(g0 - 9.81) < 1e-9 && Math.abs(g400 - gExpect) < 1e-12;
  check('P1', '半径 6371 km 不缩放 / f64 世界坐标 / g=9.81×(R/(R+h))²', ok,
    `R=${R} m f64@400km+1mm=${((big + 0.001) - big).toFixed(6)} m（f32 同位为 0） ` +
    `g(0)=${g0.toFixed(6)} g(400km)=${g400.toFixed(6)}（期望 ${gExpect.toFixed(6)}）`);
}

// ---------------------------------------------------------------- P2 Kepler 交接与一致性
{
  // 用 400 km 高度、750 m/s 斜 30° 的状态做一致性对比
  const up = new Vector3(...PAD.dir);
  const alt = 400e3;
  const p = [up.x * (R_PLANET + alt), up.y * (R_PLANET + alt), up.z * (R_PLANET + alt)];
  const horiz = new Vector3(0, 0, 1).cross(up).normalize();
  const vdir = horiz.clone().multiplyScalar(Math.cos(Math.PI / 6)).addScaledVector(up, Math.sin(Math.PI / 6)).normalize();
  const v = [vdir.x * 750, vdir.y * 750, vdir.z * 750];

  const hd = keplerHandoff(p, v, 1 / 60);
  const kep60 = keplerPropagate(p, v, 60);
  let pn = p, vn = v;
  for (let i = 0; i < 3600; i++) { const r = integrateGravity(pn, vn, 1 / 60); pn = r.p; vn = r.v; }
  const posDiff = mag(sub(kep60.p, pn));
  const traveled = mag(sub(kep60.p, p));
  const ok = hd.dv < CONFIG.physics.keplerHandoffTolerance_mps && posDiff / traveled < 0.001;
  check('P2', '50 km 处 Kepler 交接 |Δv|<1 m/s；Kepler 与数值积分 60 s 一致', ok,
    `Δv=${hd.dv.toExponential(2)} m/s 60s 位置差=${posDiff.toFixed(3)} m（行程 ${traveled.toFixed(1)} m，相对 ${(posDiff / traveled * 100).toFixed(5)}%）`);
}

// ---------------------------------------------------------------- P3 大气
{
  const hs = [0, 1000, 5000, 20000, 50000, 100000];
  const lum = [];
  const rows = [];
  for (const h of hs) {
    const camPos = [PAD.dir[0] * (R_PLANET + h), PAD.dir[1] * (R_PLANET + h), PAD.dir[2] * (R_PLANET + h)];
    const c = singleScattering(camPos, [...PAD.dir], SUN_DIR, ATMO.steps);
    const L = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    lum.push(L);
    rows.push(`h=${h}m L=${L.toExponential(3)} RGB=(${c.map(v => v.toExponential(2)).join(',')})`);
  }
  const mono = lum.every((v, i) => i === 0 || v < lum[i - 1]);
  const nearZero = lum[lum.length - 1] < lum[0] * 0.05;
  const blue = (() => {
    const c = singleScattering([PAD.dir[0] * R_PLANET, PAD.dir[1] * R_PLANET, PAD.dir[2] * R_PLANET], [...PAD.dir], SUN_DIR, ATMO.steps);
    return c[2] > c[0];
  })();
  check('P3', 'Rayleigh/Mie 单次散射随高度连续变化（单调下降，100 km 近透明，天顶偏蓝）', mono && nearZero && blue,
    `${rows.join(' | ')} | 单调=${mono} 100km/地面=${(lum[lum.length - 1] / lum[0] * 100).toFixed(3)}% 蓝>红=${blue}`);
}

// ---------------------------------------------------------------- P4 LOD
{
  const camLow = [PAD.dir[0] * (R_PLANET + 800), PAD.dir[1] * (R_PLANET + 800), PAD.dir[2] * (R_PLANET + 800)];
  const camHigh = [PAD.dir[0] * (R_PLANET + 400e3), PAD.dir[1] * (R_PLANET + 400e3), PAD.dir[2] * (R_PLANET + 400e3)];
  const down = [-PAD.dir[0], -PAD.dir[1], -PAD.dir[2]];
  const low = selectChunks(camLow, down);
  const high = selectChunks(camHigh, down);
  const allInRange = [...low.chunks, ...high.chunks].every(c => c.level >= 0 && c.level <= 16);
  const ok = low.maxLevel > high.maxLevel && low.count <= 720 && high.count <= 720 && allInRange && high.count > 0;
  check('P4', 'cube-sphere 六叉树 LOD：低空更细、高空更粗、区块数受限', ok,
    `h=800m → level ${low.maxLevel} / ${low.count} 块（最细区块 ${chunkSize(low.maxLevel).toFixed(0)} m）；` +
    `h=400km → level ${high.maxLevel} / ${high.count} 块（最细区块 ${chunkSize(high.maxLevel).toFixed(0)} m）`);
}

// ---------------------------------------------------------------- A7 起飞
{
  const controller = new FlightController(CONFIG);
  const env = new PlanetFlight(controller, CONFIG);
  env.initParked();
  const h0 = env.altitude;
  controller.setThrottleLevel(3); // 1/4 档 = 0.25 × Vmax = 3000 m/s
  env.setPitchDeg(30);

  const rows = [];           // 逐物理子步
  const DT_RENDER = CONFIG.sim.fixedStep_s;
  const timeScale = CONFIG.planetScene.timeAccel;
  let frame = 0;
  let maxJumpRel = 0;        // 半隐式欧拉一致性误差（米）
  let maxJumpAbs = 0;
  let maxTeleport = 0;       // 超出 v·dt 的位移（瞬移）
  let emptyFrames = 0;
  let prev = null;
  let lodNow = 0;
  let chunkCount = 0;
  const dtSub = 1 / 60;

  while (env.altitude < 400e3 && env.time < 4000 && rows.length < 200000) {
    // 相机：船体上方 160 m 的追随机位（与渲染层一致的 LOD 采样点）
    const up = env.up;
    const camPos = [
      env.p[0] + up[0] * 160, env.p[1] + up[1] * 160, env.p[2] + up[2] * 160,
    ];
    const lod = env.updateLod(camPos, [-up[0], -up[1], -up[2]]);
    lodNow = lod.maxLevel; chunkCount = lod.count;

    env.advance(DT_RENDER, timeScale, {}, (obs) => {
      const h = obs.h;
      const lodV = lodNow;
      if (!Number.isFinite(h) || !Number.isFinite(obs.speed) || !Number.isFinite(obs.roll) || !Number.isFinite(lodV)) emptyFrames++;
      rows.push({
        t: +env.time.toFixed(4), h: +h.toFixed(3), speed: +obs.speed.toFixed(3),
        vVert: +obs.vVert.toFixed(3), vNose: +obs.vNose.toFixed(3),
        thrust: +obs.thrust.toFixed(3), drag: +obs.drag.toFixed(5),
        g: +obs.g.toFixed(4), roll: +obs.roll.toFixed(3),
        lod: lodV, mode: obs.mode, chunks: chunkCount,
      });
      if (prev) {
        // 连续性：用"地心距变化"判定（不含地表起伏噪声）
        const dr = obs.r - prev.r;
        // 半隐式欧拉：p_new = p + v_new·dt  ⇒  dr = v_new·up·dt = vVert·dt（严格）
        const err = Math.abs(dr - obs.vVert * dtSub);
        if (err > maxJumpRel) maxJumpRel = err;
        if (Math.abs(dr) > maxJumpAbs) maxJumpAbs = Math.abs(dr);
        // 瞬移：任何方向的位移都不应超过 |v|·dt
        const stepMove = Math.abs(obs.speed) * dtSub;
        const tExtra = Math.abs(dr) - stepMove;
        if (tExtra > maxTeleport) maxTeleport = tExtra;
      }
      prev = { r: obs.r, vVert: obs.vVert };
    });
    frame++;
  }

  const tReach = env.time;
  const hReach = env.altitude;
  const modes = new Set(rows.map(r => r.mode));
  const gMin = Math.min(...rows.map(r => r.g));
  const gMax = Math.max(...rows.map(r => r.g));

  // 到 400 km 后关油门：1/4 -> 0（熄火）
  const before = controller.speed;
  controller.stepThrottle(-1);
  const afterThrottle = controller.speed;
  for (let i = 0; i < 600; i++) env.step(dtSub, {}); // 10 s 物理：Kepler 滑行
  const hAfter10s = env.altitude;
  const handoffDv = env.keplerHandoffDv;
  const modeAfter = env.mode;

  const ok = Math.abs(h0 - terrainHeight(PAD.dir[0], PAD.dir[1], PAD.dir[2])) < 0.01
    && hReach >= 400e3
    && handoffDv !== null && handoffDv < 1 && maxJumpRel < 0.01 && emptyFrames === 0
    && maxTeleport < 1 && afterThrottle === 0 && modeAfter === 'kepler'
    && rows.every(r => r.lod >= 0 && r.lod <= 16)
    && rows.some(r => r.mode === 'thrust');

  check('A7', '起飞 h=0 → 400 km（1/4 档 + 重力 + 时间加速 ×20），逐子步记录 (h, speed, vVert, thrust, g, LOD)', ok,
    `起始 h=${h0.toFixed(3)} m 到达 h=${hReach.toFixed(1)} m 用时 ${tReach.toFixed(1)} s（×${timeScale} 墙钟 ${(tReach / timeScale).toFixed(1)} s） ` +
    `样本 ${rows.length} 条 最大径向步进 ${maxJumpAbs.toFixed(2)} m 积分一致性误差 ${maxJumpRel.toExponential(2)} m（阈值 0.01） ` +
    `超速位移 ${maxTeleport.toExponential(1)} m 空帧 ${emptyFrames} ` +
    `g ${gMin.toFixed(4)}→${gMax.toFixed(4)} m/s² 模式=${[...modes].join('/')} LOD=${rows[0].lod}→${rows[rows.length - 1].lod} ` +
    `关油门 ${before}→${afterThrottle} m/s 后 mode=${modeAfter} KeplerΔv=${handoffDv?.toExponential(2)} m/s，10 s 后 h=${hAfter10s.toFixed(0)} m`);

  // 写 CSV（逐物理子步）
  const dir = 'tests/output';
  fs.mkdirSync(dir, { recursive: true });
  const csv = ['t_s,h_m,speed_mps,vVert_mps,vNose_mps,thrust_mps2,drag_mps2,g_mps2,roll_deg,lod,chunks,mode'];
  for (const r of rows) csv.push(`${r.t},${r.h},${r.speed},${r.vVert},${r.vNose},${r.thrust},${r.drag},${r.g},${r.roll},${r.lod},${r.chunks},${r.mode}`);
  fs.writeFileSync(`${dir}/a7_takeoff.csv`, csv.join('\n'));
  console.log(`      CSV: ${dir}/a7_takeoff.csv（${rows.length} 行）`);
}

// ---------------------------------------------------------------- P5 重力 / 推力 / 阻力
{
  const DT = 1 / 60;
  // (a) 重力：熄火自由落体 2 s，与 g(h) 数值积分参考解一致（低空 → 数值积分分支）
  {
    const H = 2000;                 // 2 km：< 50 km，走 g(h) 数值积分分支
    const c = new FlightController(CONFIG);
    const env = new PlanetFlight(c, CONFIG);
    env.initParked();
    const up = env.up;
    env.p = [up[0] * (R_PLANET + H), up[1] * (R_PLANET + H), up[2] * (R_PLANET + H)];
    env.v = [0, 0, 0];
    c.setThrottleLevel(2);          // 0 档 = 熄火
    const p0 = env.p.slice();
    let o;
    for (let i = 0; i < 120; i++) o = env.step(DT, {});
    // 参考解：同一 g(h) 用 0.1 ms 步长从初始状态数值积分 2 s
    let rp = p0.slice(), rv = [0, 0, 0];
    for (let i = 0; i < 20000; i++) { const r = integrateGravity(rp, rv, 0.0001); rp = r.p; rv = r.v; }
    const refVert = rv[0] * up[0] + rv[1] * up[1] + rv[2] * up[2];
    const horiz = Math.hypot(env.v[0], env.v[1], env.v[2]) - Math.abs(o.vVert);
    const errPct = Math.abs(o.vVert - refVert) / Math.abs(refVert) * 100;
    // g 应等于当前地心距处的公式值（自由落体已下沉约 20 m）
    const hNow = Math.max(0, mag(env.p) - R_PLANET);
    const gRef = gravityAt(hNow);
    // flightEnv 在步首用当时高度算 g，步末已下沉约 0.3 m → g 差 ~1e-6 m/s²（相对 1e-7）
    const okG = errPct < 0.5 && Math.abs(o.g - gRef) / gRef < 1e-6 && horiz < 1e-9 && o.mode === 'coast';
    check('P5a', '重力：熄火自由落体 2 s，竖直速度与 g(h) 精确解一致（纯径向，无水平分量）', okG,
      `h0=${H} m → h=${hNow.toFixed(2)} m  vVert=${o.vVert.toFixed(5)} m/s  参考解=${refVert.toFixed(5)}  ` +
      `偏差=${errPct.toFixed(5)}%（阈值 0.5%）  g=${o.g.toFixed(9)}（当前高度公式值 ${gRef.toFixed(9)}）  ` +
      `水平速度分量=${horiz.toExponential(2)} m/s（应=0）  mode=${o.mode}`);
  }

  // (b) 推力伺服：档位切换后按 a=clamp((cmd-v)/τ, ±a_max) 逼近目标（非瞬跳）
  {
    const c = new FlightController(CONFIG);
    const env = new PlanetFlight(c, CONFIG);
    env.initParked();
    env.setPitchDeg(90);             // 垂直向上，隔离重力沿船头分量
    const target = 0.75 * CONFIG.throttle.Vmax_mps;
    const tau = CONFIG.throttle.responseTime_s;
    const maxA = CONFIG.throttle.maxAccel_mps2;
    c.setThrottleLevel(5);           // 3/4 档
    // 逐子步核对伺服律：a = clamp((cmd - v_nose_before)/τ, ±a_max)
    let worstModelErr = 0, maxAccelSeen = 0, v01 = 0, v1 = 0;
    let o;
    for (let i = 0; i < 60 * 12; i++) {
      // 步前的沿船头速度（flightEnv 内部用它算伺服输出）
      const f = c.forward;
      const vBefore = env.v[0] * f.x + env.v[1] * f.y + env.v[2] * f.z;
      o = env.step(DT, {});
      const aRef = Math.min((target - vBefore) / tau, maxA);
      worstModelErr = Math.max(worstModelErr, Math.abs(o.thrust - aRef));
      maxAccelSeen = Math.max(maxAccelSeen, o.thrust);
      if (i === 5) v01 = o.vNose;
      if (i === 59) v1 = o.vNose;
    }
    const notInstant = v01 < target * 0.5;                        // 0.1 s 时不应已到位
    const accelCapped = maxAccelSeen <= maxA * 1.001;             // 加速度不得超限
    const settled = Math.abs(o.vNose - target) / target < 0.02;   // 收敛到目标
    const okT = notInstant && accelCapped && settled && worstModelErr < 1e-6;
    check('P5b', `推力伺服：档位切换后按 a=clamp((cmd-v)/τ,±a_max) 逼近目标（非瞬跳），τ=${tau}s a_max=${maxA}`, okT,
      `目标=${target} m/s  v(0.1s)=${v01.toFixed(1)}  v(1s)=${v1.toFixed(1)}  v(12s)=${o.vNose.toFixed(1)}  ` +
      `误差=${(Math.abs(o.vNose - target) / target * 100).toFixed(3)}%  非瞬跳=${notInstant}  ` +
      `加速度上限内=${accelCapped}（峰值 ${maxAccelSeen.toFixed(1)}）  伺服模型偏差=${worstModelErr.toExponential(2)} m/s²`);
  }

  // (c) 大气阻力：低空有显著二次阻力，高空几乎无阻力
  {
    const mk = (h) => {
      const c = new FlightController(CONFIG);
      const env = new PlanetFlight(c, CONFIG);
      env.initParked();
      const up = env.up;
      env.p = [up[0] * (R_PLANET + h), up[1] * (R_PLANET + h), up[2] * (R_PLANET + h)];
      // 切向速度 3 km/s
      const t = [up[1], -up[0], 0];
      const L = Math.hypot(t[0], t[1]);
      env.v = [t[0] / L * 3000, t[1] / L * 3000, 0];
      c.setThrottleLevel(2);       // 熄火（h<50 km → 数值积分分支，会计阻力）
      return { c, env };
    };
    const lo = mk(2000);           // 2 km：低空
    let oLo;
    for (let i = 0; i < 60; i++) oLo = lo.env.step(DT, {});
    const dragLow = oLo.drag;

    const hi = mk(400e3);          // 400 km：稀薄
    let oHi;
    for (let i = 0; i < 60; i++) oHi = hi.env.step(DT, {});
    const dragHigh = oHi.drag;

    // 理论：a = k·ρ(h)·v²，k=3e-7，ρ=exp(-h/6000)
    const theory = (h) => CONFIG.physics.dragCoefficient * Math.exp(-h / CONFIG.physics.dragScaleHeight_m) * 3000 * 3000;
    const okD = dragLow > 1 && dragHigh < dragLow * 0.01
      && Math.abs(dragLow - theory(2000)) / theory(2000) < 0.02;
    check('P5c', '大气阻力：低空有显著二次阻力，高空几乎无阻力（a = k·ρ(h)·v²）', okD,
      `h=2km v=3000 m/s → 阻力 ${dragLow.toFixed(4)} m/s²（理论 ${theory(2000).toFixed(4)}）；` +
      `h=400km 同速 → ${dragHigh.toExponential(2)} m/s²（衰减比 ${(dragHigh / dragLow * 100).toExponential(2)}%）  ` +
      `mode 低空=${oLo.mode} 高空=${oHi.mode}`);
  }

  // (d) 最高速度：1 档应能达到 Vmax
  {
    const c = new FlightController(CONFIG);
    const env = new PlanetFlight(c, CONFIG);
    env.initParked();
    env.setPitchDeg(90);
    c.setThrottleLevel(6);           // 1 档 = Vmax
    let o;
    for (let i = 0; i < 60 * 30; i++) o = env.step(DT, {});
    const vmax = CONFIG.throttle.Vmax_mps;
    const okV = Math.abs(o.vNose - vmax) / vmax < 0.02 && vmax >= 10000;
    check('P5d', `最高速度：1 档可达 Vmax=${vmax} m/s`, okV,
      `30 s 后 vNose=${o.vNose.toFixed(1)} m/s  目标=${vmax}  误差=${(Math.abs(o.vNose - vmax) / vmax * 100).toFixed(3)}%  ` +
      `推力=${o.thrust.toFixed(2)} m/s² 阻力=${o.drag.toExponential(2)}`);
  }

  // (e) 档位表与 Vmax 的一致性（每个档位的目标速度）
  {
    const rows = [];
    let okL = true;
    for (const lv of CONFIG.throttle.levels) {
      const expect = lv.fraction * CONFIG.throttle.Vmax_mps;
      const c = new FlightController(CONFIG);
      c.setThrottleLevel(CONFIG.throttle.levels.indexOf(lv));
      const ok = Math.abs(c.speed - expect) < 1e-6;
      if (!ok) okL = false;
      rows.push(`${lv.label}→${c.speed} m/s${ok ? '' : '(期望' + expect + ')'}`);
    }
    check('P5e', '档位表：每档目标速度 = fraction × Vmax（含负档倒车）', okL,
      rows.join('  '));
  }
}

// ---------------------------------------------------------------- P6 真实感（惯性 / 下沉 / 地面）
{
  const DT = 1 / 60;
  // (a) 熄火保留惯性：档位 0（熄火）时速度不应瞬间归零
  {
    const c = new FlightController(CONFIG);
    const env = new PlanetFlight(c, CONFIG);
    env.initParked();
    env.setPitchDeg(90);
    c.setThrottleLevel(3);            // 1/4 档
    for (let i = 0; i < 60 * 5; i++) env.step(DT, {});
    const vBefore = env.speed;
    c.setThrottleLevel(2);             // 0 档 = 熄火
    const o = env.step(DT, {});
    const dv = Math.abs(o.speed - vBefore);
    check('P6a', '熄火（档位 0）保留惯性：单步内速度不突变', dv < 1 && o.mode === 'coast',
      `熄火前 ${vBefore.toFixed(1)} m/s → 熄火后 ${o.speed.toFixed(1)} m/s（Δv=${dv.toFixed(4)} m/s，阈值 1）  mode=${o.mode}`);
  }

  // (b) 平飞会缓慢下沉（重力真实感）：10 s 内高度下降且竖直速度为负
  {
    const c = new FlightController(CONFIG);
    const env = new PlanetFlight(c, CONFIG);
    env.initParked();
    const up = env.up;
    env.p = [up[0] * (R_PLANET + 5000), up[1] * (R_PLANET + 5000), up[2] * (R_PLANET + 5000)];
    env.v = [0, 0, 0];
    // 水平朝东（与 initParked 相同），无推力（熄火）
    c.setThrottleLevel(2);
    const h0 = env.altitude;
    let o;
    for (let i = 0; i < 60 * 10; i++) o = env.step(DT, {});
    const drop = h0 - o.h;
    // 自由落体 10 s 理论下沉 ≈ ½ g t² = 490 m（实际因 g 随高度减小略小）
    const theory = 0.5 * gravityAt(5000) * 100;
    check('P6b', '平飞缓慢下沉（重力持续作用，不做自动配平）', drop > 300 && drop < theory * 1.2 && o.vVert < 0,
      `h ${h0.toFixed(1)} → ${o.h.toFixed(1)} m（下沉 ${drop.toFixed(1)} m，理论 ${theory.toFixed(1)} m）  ` +
      `vVert=${o.vVert.toFixed(2)} m/s  g=${o.g.toFixed(3)} m/s²`);
  }

  // (c) 地面滚动限制 + 抬头离地
  {
    const c = new FlightController(CONFIG);
    const env = new PlanetFlight(c, CONFIG);
    env.initParked();
    c.setThrottleLevel(3);             // 1/4 档，推力沿水平船头
    let o;
    for (let i = 0; i < 60 * 5; i++) o = env.step(DT, {});
    const rollMax = CONFIG.physics.groundRollMax_mps;
    const vt = Math.hypot(
      env.v[0] - o.vVert * env.up[0], env.v[1] - o.vVert * env.up[1], env.v[2] - o.vVert * env.up[2],
    );
    const grounded = o.contact;
    // 抬头 30° 后应离地
    env.setPitchDeg(30);
    let o2;
    for (let i = 0; i < 60 * 3; i++) o2 = env.step(DT, {});
    check('P6c', '贴地时切向速度受限（跑道滑跑），抬头推力可离地', grounded && vt <= rollMax + 1e-6 && o2.h > 1,
      `地面滑跑切向速度 ${vt.toFixed(2)} m/s（上限 ${rollMax}）contact=${grounded}；抬头 30° 后 3 s 高度 ${o2.h.toFixed(1)} m`);
  }
}

// ---------------------------------------------------------------- 汇总
const failed = results.filter(r => !r.ok);
console.log(`\n===== 阶段 2 验收汇总：${results.length - failed.length}/${results.length} PASS =====`);
if (failed.length) console.log('未达标：' + failed.map(f => f.id).join(', '));
fs.writeFileSync('tests/output/phase2_metrics.json', JSON.stringify({ results }, null, 2));
process.exit(failed.length ? 1 : 0);
