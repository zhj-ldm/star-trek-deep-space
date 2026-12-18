// 相位炮全链路巡检（仅 --phasertest 使用，不参与正常游戏）：
// 自动开火 + 全程拖动视角，逐帧核对「光束起点是否真的贴在舰体发射点上」，
// 并统计音效时长与光束/齐射时长是否匹配。结果打 PHASER_REPORT。

import { Vector3 } from 'three';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 单轮：开火 → 充能 → 逐束点亮 → 淡出，全程按余弦拖动视角。
 * @returns 帧级误差统计
 */
async function runRound(ctx, { salvo, ms, sweepDeg }) {
  const { combat, rig, camera } = ctx;
  combat.setSalvoLimit(salvo);
  const yawSens = rig.cfg.dragYawSensitivity_degPerPx || 0.35;
  const pitchSens = rig.cfg.dragPitchSensitivity_degPerPx || 0.28;

  const frames = [];
  let prevYaw = 0;
  let prevPitch = 0;
  let fired = false;
  let firedAt = 0;
  const t0 = performance.now();
  const expect = new Vector3();
  const ndc = new Vector3();
  // 音效时间线：记录 start/stop 相对本轮开始的秒数，用来核对是否覆盖整轮齐射
  const audioEv = [];
  const au = combat.audio;
  const origStart = au?.startPhaser?.bind(au);
  const origStop = au?.stopPhaser?.bind(au);
  if (au) {
    au.startPhaser = () => {
      const r = origStart?.();
      // loop 标记用来确认音效只播一遍（循环会出现「第二遍没播完」）
      audioEv.push(['start', +((performance.now() - t0) / 1000).toFixed(2), !!au.phaserSrc?.src?.loop]);
      return r;
    };
    au.stopPhaser = () => { audioEv.push(['stop', +((performance.now() - t0) / 1000).toFixed(2)]); return origStop?.(); };
  }

  await new Promise((resolve) => {
    const tick = () => {
      const now = performance.now();
      const el = (now - t0) / 1000;

      // 拖动视角：与鼠标左键拖动共用 rig.drag 这条路径
      const yaw = Math.sin(el * 1.6) * (sweepDeg * Math.PI / 180) / 2;
      const pitch = Math.sin(el * 1.1 + 0.7) * 0.05;
      rig.drag(
        -(yaw - prevYaw) * 180 / Math.PI / yawSens,
        (pitch - prevPitch) * 180 / Math.PI / pitchSens,
      );
      prevYaw = yaw;
      prevPitch = pitch;

      camera.updateMatrixWorld(true);
      if (!fired && el > 0.4) {
        fired = true;
        firedAt = el;
        combat.firePhaser();
      }

      // 逐帧核对每一束：起点 = 舰体当前发射点？屏幕位置是否随视角滑动？
      let worst = 0;
      let worstShot = -1;
      for (const shot of combat.shots ?? []) {
        if (!shot.lit || !shot.beam || shot.beam.active <= 0) continue;
        if (combat.emitterMode) combat._emitterScenePoint(shot.emitterPick, expect);
        else combat._ringPointOn(combat.chargeSide, combat._salvoAngle(shot.i, combat.salvoK), expect);
        const err = shot.beam.from.distanceTo(expect);
        if (err > worst) { worst = err; worstShot = shot.i; }
        ndc.copy(shot.beam.from).project(camera);
        frames.push({
          t: +el.toFixed(2),
          i: shot.i,
          err: +err.toFixed(2),
          from: [+shot.beam.from.x.toFixed(1), +shot.beam.from.y.toFixed(1), +shot.beam.from.z.toFixed(1)],
          ndc: [+ndc.x.toFixed(3), +ndc.y.toFixed(3)],
          active: +shot.beam.active.toFixed(2),
          phase: combat.phase,
          phaseT: +combat.phaseT.toFixed(2),
          shots: combat.shots.length,
          lit: shot.lit,
          sameBeam: shot.beam === combat._salvoBeams[shot.i],
          fireTarget: [+combat.fireTarget.x.toFixed(0), +combat.fireTarget.y.toFixed(0), +combat.fireTarget.z.toFixed(0)],
        });
      }
      if (el - firedAt > ms / 1000 && combat.phase !== 'charging') {
        resolve();
        return;
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });

  const errs = frames.map((f) => f.err);
  const ndcs = frames.map((f) => f.ndc);
  if (au) {
    au.startPhaser = origStart;
    au.stopPhaser = origStop;
  }
  // 起点在屏幕上的漂移量：说明光束根是否"粘在屏幕上"跟着视角走
  let ndcDrift = 0;
  for (let i = 1; i < ndcs.length; i++) {
    ndcDrift = Math.max(ndcDrift, Math.hypot(ndcs[i][0] - ndcs[i - 1][0], ndcs[i][1] - ndcs[i - 1][1]));
  }
  return {
    salvo,
    fired: fired,
    samples: frames.length,
    errAvg: +(errs.reduce((a, b) => a + b, 0) / Math.max(1, errs.length)).toFixed(2),
    errMax: +(Math.max(0, ...errs)).toFixed(2),
    ndcDrift: +ndcDrift.toFixed(3),
    audioEv,
    first: frames.slice(0, 3),
    worst: frames.slice().sort((a, b) => b.err - a.err).slice(0, 3),
  };
}

/** 相位炮音效时长 vs 整轮齐射时长（充能 1s + 光束 3s + 淡出 0.32s，末尾另加并发错开） */
function audioAudit(ctx) {
  const { combat } = ctx;
  const clip = combat.audio?.combat?.get('phaser')?.duration ?? 0;
  const k = Math.max(1, combat._salvoMax());
  const gap = combat.emitterMode ? combat._salvoGap() : 1;
  const total = (k - 1) * gap + 1 + 3 + 0.32;
  return {
    clip_s: +clip.toFixed(3),
    salvo_s: +total.toFixed(2),
    salvoK: k,
    verdict: clip > total ? 'cut' : 'mute_tail',
    cut_s: +(clip - total).toFixed(2),
  };
}

export async function runPhaserTest(ctx) {
  const { combat } = ctx;
  combat.manualAim = false;
  const target = ctx.aiShips?.find((s) => s?.group && s.def?.role === 'enemy')
    ?? ctx.aiShips?.find((s) => s?.group);
  if (target) combat.lockTarget(target);
  else combat.setManualAim(true);       // 没有 AI 舰时退化为手动瞄准（光标居中）

  const audio = audioAudit(ctx);
  const r1 = await runRound(ctx, { salvo: 1, ms: 5000, sweepDeg: 40 });
  await sleep(1500);
  const r2 = await runRound(ctx, { salvo: 3, ms: 6000, sweepDeg: 40 });
  return {
    locked: !!target,
    audio,
    salvo1: r1,
    salvo3: r2,
  };
}
