// 阶段 1 验收（新版操作逻辑）：A1 模型 / A2 俯仰 / A3 滚转 / A4 偏航 / A5 档位 / A6 相机
// 运行：npm run test:phase1
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Vector3 } from 'three';
import { CONFIG } from '../src/shared/config.js';
import { detectNoseAxis, noseAxisToYaw } from '../src/shared/noseDetect.js';
import { FlightController } from '../src/shared/flightController.js';
import { ThrottleLatch } from '../src/shared/throttleLatch.js';
import { OrbitCameraRig } from '../src/shared/cameraRig.js';
import { collidersOverflowMeters } from '../src/shared/colliders.js';
import { loadGlbPoints } from '../tools/glbPoints.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GLB = process.env.GLB_PATH || path.join(REPO_ROOT, 'ships/galaxy/enterprise.glb');
const DT = CONFIG.sim.fixedStep_s;
const UP = new Vector3(0, 1, 0);
const results = [];
const raw = {};

function check(id, name, ok, detail) {
  results.push({ id, name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}  ${name}\n      ${detail}`);
}
function makeShip() {
  const s = new FlightController(CONFIG);
  s.setForward(new Vector3(0, 0, 1));
  s.setThrottleLevel(CONFIG.throttle.startIndex);
  return s;
}
function run(ship, seconds, input) {
  const n = Math.round(seconds / DT);
  for (let i = 0; i < n; i++) ship.update(DT, typeof input === 'function' ? input(i) : input);
}
const horizAngleDeg = (a, b) => {
  const ha = new Vector3(a.x, 0, a.z).normalize();
  const hb = new Vector3(b.x, 0, b.z).normalize();
  return Math.acos(Math.max(-1, Math.min(1, ha.dot(hb)))) * 180 / Math.PI;
};
const angleDeg = (a, b) => Math.acos(Math.max(-1, Math.min(1, a.dot(b)))) * 180 / Math.PI;

// ---------------------------------------------------------------- A1 模型
{
  const { points, bbox, vertexCount } = loadGlbPoints(GLB, { sampleStride: 5 });
  const size = [bbox.max[0] - bbox.min[0], bbox.max[1] - bbox.min[1], bbox.max[2] - bbox.min[2]];
  const longest = Math.max(...size);
  const scale = CONFIG.ship.realLength_m / longest;
  const scaled = size.map((v) => v * scale);
  const nose = detectNoseAxis(points, bbox);
  const axisVec = new Vector3(nose.axisKey === 'x' ? nose.sign : 0, 0, nose.axisKey === 'z' ? nose.sign : 0).normalize();
  const localNose = axisVec.clone().applyAxisAngle(UP, noseAxisToYaw(nose.axis));
  const dotZ = localNose.dot(new Vector3(0, 0, 1));
  const halfLocal = [scaled[0] / 2, scaled[1] / 2, scaled[2] / 2];
  const overflow = collidersOverflowMeters(CONFIG.ship.colliders, halfLocal);
  const ok = Math.abs(Math.max(...scaled) - 641) <= 2 && nose.axis === '+Z' && dotZ > 0.9999 && overflow <= 1;
  check('A1', '模型最长轴 641±2 m / noseAxis=+Z / 红色轴线沿 +Z / 5 个碰撞代理不越界', ok,
    `顶点=${vertexCount} scale=${scale.toFixed(6)} X×Y×Z=${scaled.map(v => v.toFixed(1)).join('×')} m ` +
    `noseAxis=${nose.axis} conf=${nose.confidence.toFixed(3)} localNose·+Z=${dotZ.toFixed(6)} ` +
    `代理=${CONFIG.ship.colliders.length} 个 越界=${overflow.toFixed(2)} m`);
  raw.A1 = { scaled, scale, nose: nose.axis, overflow };
}

// ---------------------------------------------------------------- 姿态惯性参考模型
// 与 FlightController 的一阶平滑一致：按住建立 (1-e^(-t/τup))，松开衰减 e^(-t/τdown)
const TAU_UP = CONFIG.input.attitudeTauUp_s ?? 0.28;
const TAU_DOWN = CONFIG.input.attitudeTauDown_s ?? 0.16;
const holdAngle = (rate, t) => rate * (t - TAU_UP * (1 - Math.exp(-t / TAU_UP)));
const coastAngle = (rate, tHold, T) =>
  rate * (1 - Math.exp(-tHold / TAU_UP)) * TAU_DOWN * (1 - Math.exp(-T / TAU_DOWN));

// ---------------------------------------------------------------- A2 俯仰 W/S
{
  const ship = makeShip();
  const f0 = ship.forward.clone();
  const rate = CONFIG.input.pitchRateDeg_s;
  run(ship, 1.0, { pitchDir: +1, upRef: UP });
  const pitchW = ship.getAttitude(UP).pitch;   // 负数 = 船头下压
  const yawDriftW = horizAngleDeg(f0, ship.forward);
  run(ship, 1.0, { upRef: UP });               // 松开 1 s：惯性滑行
  const pitchAfterRelease = ship.getAttitude(UP).pitch;
  run(ship, 1.0, { upRef: UP });               // 再 1 s：必须完全停住
  const pitchStopped = ship.getAttitude(UP).pitch;

  const ship2 = makeShip();
  run(ship2, 1.0, { pitchDir: -1, upRef: UP });
  const pitchS = ship2.getAttitude(UP).pitch;

  const expHold = holdAngle(rate, 1.0);
  const expCoast = coastAngle(rate, 1.0, 1.0);
  const ok = Math.abs(-pitchW - expHold) <= 1 && Math.abs(pitchS - expHold) <= 1
    && Math.abs((pitchAfterRelease - pitchW) + expCoast) <= 1
    && Math.abs(pitchStopped - pitchAfterRelease) < 0.05 && yawDriftW < 1;
  check('A2', 'W 按住 1 s → 俯角按惯性模型；S 反向；松开滑行后停住', ok,
    `W→俯角 ${(-pitchW).toFixed(2)}°（期望 ${expHold.toFixed(2)}） 滑行 ${ (pitchAfterRelease - pitchW).toFixed(2)}°（期望 ${expCoast.toFixed(2)}） ` +
    `再 1 s 漂移 ${(pitchStopped - pitchAfterRelease).toFixed(4)}° 航向漂移 ${yawDriftW.toFixed(4)}°；S→${pitchS.toFixed(2)}°`);
  raw.A2 = { pitchW, pitchS, pitchAfterRelease, pitchStopped, yawDriftW };
}

// ---------------------------------------------------------------- A3 滚转 A/D
{
  const ship = makeShip();
  const f0 = ship.forward.clone();
  const rate = CONFIG.input.rollRateDeg_s;
  run(ship, 0.5, { rollDir: +1, upRef: UP });
  const roll = ship.roll * 180 / Math.PI;
  const fChange = angleDeg(f0, ship.forward);
  run(ship, 1.0, { upRef: UP });
  const rollAfter = ship.roll * 180 / Math.PI;
  run(ship, 1.0, { upRef: UP });
  const rollStopped = ship.roll * 180 / Math.PI;
  const expHold = holdAngle(rate, 0.5);
  const expCoast = coastAngle(rate, 0.5, 1.0);
  const ok = Math.abs(roll - expHold) <= 1 && fChange < 1
    && Math.abs((rollAfter - roll) - expCoast) <= 1
    && Math.abs(rollStopped - rollAfter) < 0.05;
  check('A3', 'A 按住 0.5 s → roll 按惯性模型；forward 变化<1°；松开滑行后停住、不回正', ok,
    `roll=${roll.toFixed(2)}°（期望 ${expHold.toFixed(2)}） forward变化=${fChange.toFixed(6)}° ` +
    `滑行 ${(rollAfter - roll).toFixed(2)}°（期望 ${expCoast.toFixed(2)}） 再 1 s 漂移 ${(rollStopped - rollAfter).toFixed(4)}°`);
  raw.A3 = { roll, fChange, rollAfter, rollStopped };
}

// ---------------------------------------------------------------- A4 偏航 K/P
{
  const ship = makeShip();
  const f0 = ship.forward.clone();
  const roll0 = ship.roll;
  run(ship, 1.0, { yawDir: +1, upRef: UP });
  const turn = horizAngleDeg(f0, ship.forward);
  const elev = ship.getAttitude(UP).pitch;
  const rollDrift = Math.abs(ship.roll - roll0) * 180 / Math.PI;
  // 船头 +Z、上方 +Y 时，飞行员左手边是 +X：K(+1) 应转向 +X
  const leftward = ship.forward.x > 0;
  const expTurn = holdAngle(CONFIG.input.yawRateDeg_s, 1.0);

  const ship2 = makeShip();
  run(ship2, 1.0, { yawDir: -1, upRef: UP });
  const turnRight = horizAngleDeg(f0, ship2.forward);
  const ok = Math.abs(turn - expTurn) <= 1 && elev < 1 && rollDrift < 1e-6
    && Math.abs(turnRight - expTurn) <= 1 && ship2.forward.x < 0;
  check('A4', 'K 按住 1 s → 水平偏转按惯性模型，roll 不变；P 反向', ok,
    `K: 水平偏转 ${turn.toFixed(2)}°（期望 ${expTurn.toFixed(2)}） 俯仰 ${elev.toFixed(4)}° roll 漂移 ${rollDrift.toExponential(1)}° 向${leftward ? '左' : '右'}｜` +
    `P: ${turnRight.toFixed(2)}° 向${ship2.forward.x < 0 ? '右' : '左'}`);
  raw.A4 = { turn, elev, rollDrift, turnRight };
}

// ---------------------------------------------------------------- A5 档位 O/L
{
  const ship = makeShip();
  const latch = new ThrottleLatch(CONFIG);
  const tap = (dir) => {
    const d = latch.keyDown(dir);
    if (d) ship.stepThrottle(d);
    run(ship, 0.08, { upRef: UP });
    latch.keyUp(dir);
    for (let i = 0; i < 12; i++) { const dd = latch.update(DT); if (dd) ship.stepThrottle(dd); run(ship, DT, { upRef: UP }); }
  };
  tap(+1); tap(+1); tap(+1); // O ×3 -> 3/4
  const levelAfter = ship.level.label;
  const v0 = ship.position.clone();
  run(ship, 10, { upRef: UP });
  const target = 0.75 * CONFIG.throttle.Vmax_mps;
  const speed10 = ship.speed;
  const errPct = Math.abs(speed10 - target) / target * 100;
  const traveled = ship.position.distanceTo(v0);

  // L 四次：3/4 → 1/2 → 1/4 → 0 → -1
  for (let i = 0; i < 4; i++) { const d = latch.keyDown(-1); if (d) ship.stepThrottle(d); latch.keyUp(-1); }
  const levelRev = ship.level.label;
  const p0 = ship.position.clone();
  run(ship, 5, { upRef: UP });
  const delta = ship.position.clone().sub(p0);
  const revAngle = angleDeg(delta.clone().normalize(), ship.forward);
  const ok = levelAfter === '3/4' && errPct < 0.1 && Math.abs(traveled - target * 10) < 1
    && levelRev === '-1' && Math.abs(revAngle - 180) <= 2;
  check('A5', 'O 连按三下→3/4 档，10 s 后仍 0.75×Vmax；L 到 -1 档位移与船头 180°±2°', ok,
    `档位=${levelAfter} speed@10s=${speed10.toFixed(1)} m/s 误差=${errPct.toFixed(5)}% 位移=${traveled.toFixed(1)} m | ` +
    `L→${levelRev} 速度=${ship.speed.toFixed(0)} m/s 反向夹角=${revAngle.toFixed(3)}°`);
  raw.A5 = { levelAfter, errPct, traveled, levelRev, revAngle };
}

// ---------------------------------------------------------------- A6 相机
{
  const rig = new OrbitCameraRig(CONFIG.camera);
  const forward = new Vector3(0, 0, 1);
  const initial = rig.getOffset(forward, UP);
  const behind = initial.clone().normalize();
  const okBehind = behind.distanceTo(new Vector3(0, 0, -1)) < 1e-9 && Math.abs(rig.distance - 800) < 1e-9;

  // 向右拖动 90°（水平）：反向环绕，相机向左移动（+X）
  const px = 90 / CONFIG.camera.dragYawSensitivity_degPerPx;
  rig.drag(px, 0);
  const draggedYaw = rig.state.yawDeg;
  const offsetAfter = rig.getOffset(forward, UP);
  const kept = Math.abs(draggedYaw + 90) < 0.01;
  // 相机偏移应指向船体左侧（+X）
  const movedRight = offsetAfter.x > 1;

  // 滚轮：不设最大距离，只有 5 m 最小距离
  for (let i = 0; i < 100; i++) rig.zoom(+120);
  const maxDist = rig.distance;
  for (let i = 0; i < 400; i++) rig.zoom(-120);
  const minDist = rig.distance;
  // 拖动不设限：俯仰/偏航都可连续超过旧限幅（±180° / ±80°）
  rig.drag(0, 100000);
  const pitchMax = rig.state.pitchDeg;
  rig.drag(0, -100000);
  const pitchBack = rig.state.pitchDeg;
  rig.drag(100000, 0);
  const yawBig = rig.state.yawDeg;

  // "/" 复位：0.2 s 内回到正后方 800 m（实现为即时）
  rig.reset();
  const resetOffset = rig.getOffset(forward, UP);
  const resetOk = Math.abs(rig.state.yawDeg) < 1e-9 && Math.abs(rig.state.pitchDeg) < 1e-9
    && Math.abs(rig.distance - 800) < 1e-9
    && resetOffset.clone().normalize().distanceTo(new Vector3(0, 0, -1)) < 1e-9;

  const noZoomCap = maxDist > 1e5;
  const minOk = Math.abs(minDist - 5) < 1e-9;
  const noDragClamp = pitchMax > 1000 && Math.abs(pitchBack) < 1e-6 && Math.abs(yawBig) > 1000;
  const ok = okBehind && kept && movedRight && noZoomCap && minOk && noDragClamp && resetOk;
  check('A6', '默认正后方 800 m；右拖 90°→相机向左绕；缩放/拖动不设上限（仅最小 5 m）；/ 立即复位', ok,
    `初始偏移=${initial.length().toFixed(1)} m 方向=${behind.toArray().map(v => v.toFixed(3)).join(',')} ` +
    `拖动后 yaw=${draggedYaw.toFixed(2)}° 偏移=${offsetAfter.toArray().map(v => v.toFixed(1)).join(',')} ` +
    `拖动不限幅：pitch=${pitchMax.toFixed(0)}°→${pitchBack.toFixed(0)}°，yaw=${yawBig.toFixed(0)}° ` +
    `复位后 yaw=${rig.state.yawDeg}° dist=${rig.distance} m`);
  raw.A6 = { draggedYaw, maxDist, minDist, pitchMax, pitchBack, yawBig, reset: rig.state };
}

console.log('SKIP  A7  起飞 0→400 km 逐帧记录（阶段 2 覆盖，见 npm run test:phase2）');

const failed = results.filter((r) => !r.ok);
console.log(`\n===== 阶段 1 验收汇总（新操作逻辑）：${results.length - failed.length}/${results.length} PASS =====`);
if (failed.length) console.log('未达标：' + failed.map((f) => f.id).join(', '));

const outDir = 'tests/output';
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(`${outDir}/phase1_metrics.json`, JSON.stringify({ results, raw, config: {
  vmax: CONFIG.throttle.Vmax_mps, levels: CONFIG.throttle.levels,
  pitchRate: CONFIG.input.pitchRateDeg_s, rollRate: CONFIG.input.rollRateDeg_s, yawRate: CONFIG.input.yawRateDeg_s,
  camera: CONFIG.camera,
}, scaleFactor: CONFIG.ship.scaleFactor, noseAxis: CONFIG.ship.noseAxis }, null, 2));
console.log(`原始数据：${outDir}/phase1_metrics.json`);
process.exit(failed.length ? 1 : 0);
