// 贴地飞行巡检（仅 --hugtest 使用，不参与正常游戏）：
// 把飞船放到地表上方定高巡航，全程持续拖动视角（等价鼠标左键环绕），
// 同时采集帧时分布、长帧、行星区块流式指标与绘制调用数，用于定位低空卡顿。
// 结果打到控制台 HUG_REPORT，主进程据此退出。

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const norm = (v) => {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
};
const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const scale = (a, k) => [a[0] * k, a[1] * k, a[2] * k];

/** 罗德里格旋转：dir 绕单位轴 axis 转 ang（弧度） */
function rotate(dir, axis, ang) {
  const c = Math.cos(ang);
  const s = Math.sin(ang);
  const k = cross(axis, dir);
  const d = axis[0] * dir[0] + axis[1] * dir[1] + axis[2] * dir[2];
  return [
    dir[0] * c + k[0] * s + axis[0] * d * (1 - c),
    dir[1] * c + k[1] * s + axis[1] * d * (1 - c),
    dir[2] * c + k[2] * s + axis[2] * d * (1 - c),
  ];
}

function frameStats(times) {
  const a = times.slice().sort((x, y) => x - y);
  const q = (p) => a[Math.min(a.length - 1, Math.max(0, Math.round((a.length - 1) * p)))] ?? 0;
  const avg = a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0;
  return {
    frames: a.length,
    avgMs: +avg.toFixed(2),
    p50: +q(0.5).toFixed(2),
    p95: +q(0.95).toFixed(2),
    p99: +q(0.99).toFixed(2),
    maxMs: +a[a.length - 1].toFixed(2),
    over33: a.filter((v) => v > 33.4).length,
    over50: a.filter((v) => v > 50).length,
    over100: a.filter((v) => v > 100).length,
  };
}

/**
 * 单段贴地巡航：clearance_m 定高（altFrom 给定时从该高度平滑压到 clearance_m）、
 * speed_mps 巡航速度、ms 持续时长；pitchBiasDeg 用来压低/抬高视线。
 * 全程用 rig.drag() 模拟鼠标环绕（左右扫视 + 上下俯仰）。
 */
function segment(ctx, { label, clearance_m, altFrom = null, speed_mps, ms, pitchBiasDeg = 0 }) {
  const { env, controller, rig } = ctx;
  const body = env.nearestBody().body;
  // 起始点：当前所在方位；航向取该处切向（避开与 z 轴平行的退化情况）
  let dir = norm(env.nearestBody().offset);
  let tangent = cross(dir, [0, 0, 1]);
  if (Math.hypot(tangent[0], tangent[1], tangent[2]) < 0.2) tangent = cross(dir, [0, 1, 0]);
  tangent = norm(tangent);

  const yawSens = rig.cfg.dragYawSensitivity_degPerPx || 0.35;
  const pitchSens = rig.cfg.dragPitchSensitivity_degPerPx || 0.28;
  const times = [];
  const samples = { chunks: 0, cache: 0, pending: 0, queue: 0 };
  const calls = [];
  const tris = [];
  const ps = ctx.planet;
  const stats0 = { ...ps.stats };

  let prev = performance.now();
  const t0 = prev;
  let prevYaw = Math.sin(0) * 0.5;
  let prevPitch = Math.sin(1) * 0.2;

  return new Promise((resolve) => {
    const tick = () => {
      const now = performance.now();
      const dt = Math.min(0.1, (now - prev) / 1000);
      times.push(now - prev);
      prev = now;
      const el = (now - t0) / 1000;
      const k = Math.min(1, el / (ms / 1000));
      const clearance = altFrom == null ? clearance_m : altFrom + (clearance_m - altFrom) * k;

      // ---- 定高巡航：沿切向走角步长，高度按当地地形重算（等价贴地跟随） ----
      const ang = (speed_mps * dt) / (body.R + clearance);
      const axis = norm(cross(dir, tangent));
      dir = rotate(dir, axis, ang);
      tangent = norm(cross(axis, dir));
      const r = env.surfaceRadiusOf(body, dir) + clearance;
      env.teleportNear(body, scale(dir, r), scale(tangent, speed_mps));
      controller.setAttitude(
        { x: tangent[0], y: tangent[1], z: tangent[2] },
        { x: dir[0], y: dir[1], z: dir[2] },
        0.18 * Math.sin(el * 0.7),           // 轻微压坡度，贴近真实贴地飞行
      );

      // ---- 持续拖动视角：与鼠标左键拖动走同一条代码路径 ----
      const yaw = Math.sin(el * 1.05) * 0.5;                            // ±28°
      const pitch = pitchBiasDeg * Math.PI / 180 + Math.sin(el * 0.73 + 1) * 0.2;
      const dYawDeg = (yaw - prevYaw) * 180 / Math.PI;
      const dPitchDeg = (pitch - prevPitch) * 180 / Math.PI;
      prevYaw = yaw;
      prevPitch = pitch;
      rig.drag(-dYawDeg / yawSens, dPitchDeg / pitchSens);

      // ---- 区块流式指标（取整段峰值） ----
      samples.chunks = Math.max(samples.chunks, ps.chunkCount ?? 0);
      samples.cache = Math.max(samples.cache, ps.cache?.size ?? 0);
      samples.pending = Math.max(samples.pending, ps.pending?.size ?? 0);
      samples.queue = Math.max(samples.queue, ps.inQueue?.length ?? 0);
      const rc = ctx.renderer.info?.render;
      if (rc?.calls != null) calls.push(rc.calls);
      if (rc?.triangles != null) tris.push(rc.triangles);

      if (now - t0 >= ms) {
        // 最慢的 5 帧（帧序号 + 毫秒）：判断卡顿是起始一次性还是全程持续
        const slow = times
          .map((v, i) => [i, v])
          .sort((x, y) => y[1] - x[1])
          .slice(0, 5)
          .map(([i, v]) => [i, +v.toFixed(1)]);
        resolve({
          label,
          clearance_m,
          speed_mps,
          frame: frameStats(times),
          slow,
          planet: {
            ...samples,
            built: ps.stats.built - stats0.built,
            evicted: ps.stats.evicted - stats0.evicted,
            selMsMax: +(ps.perfSelMax ?? 0).toFixed(1),
            drainMsMax: +(ps.perfDrainMax ?? 0).toFixed(1),
          },
          draw: { calls: calls.length ? Math.max(...calls) : null, tris: tris.length ? Math.max(...tris) : null },
          perf: window.__perf?.log?.() ?? [],
        });
        return;
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

/** 贴地飞行巡检入口：等区块就绪 → 低空 → 贴地 → 高速掠地 → 俯冲进场 → 消融 */
export async function runHugFlight(ctx) {
  // 等首帧与地形区块建起来（worker 异步，boot 结束时只保证请求已发）
  for (let i = 0; i < 60; i++) {
    if (ctx.planet.chunkCount > 0 && (ctx.planet.cache?.size ?? 0) > 0) break;
    await sleep(250);
  }
  ctx.rig.reset();
  const nb = ctx.env.nearestBody();
  const planetName = ctx.planet.planetName ?? nb.body?.profileName ?? nb.body?.name ?? 'unknown';
  window.__perf?.reset?.();
  // 主测试段：贴着地球地表长航（25 m 定高、持续 20 秒、全程拖动视角），
  // 也就是玩家反馈「贴地一直不流畅」的那种状态。
  const huglong = await segment(ctx, { label: 'hug_ground', clearance_m: 25, speed_mps: 220, ms: 20000 });
  window.__perf?.reset?.();
  const low = await segment(ctx, { label: 'low', clearance_m: 400, speed_mps: 320, ms: 9000 });
  window.__perf?.reset?.();
  const hug = await segment(ctx, { label: 'hug', clearance_m: 90, speed_mps: 170, ms: 9000 });
  window.__perf?.reset?.();
  const fast = await segment(ctx, { label: 'fast_low', clearance_m: 400, speed_mps: 2500, ms: 8000 });
  window.__perf?.reset?.();
  // 俯冲进场：从 20 km 一路压到 150 m，视线压低看地面（也就是用户“靠近地面会卡”的那段）
  const dive = await segment(ctx, {
    label: 'dive', clearance_m: 150, altFrom: 20000, speed_mps: 700, ms: 8000, pitchBiasDeg: -12,
  });
  // 高度阶梯扫描：从轨道一路压到 30 m，量化"越贴地越重"的曲线
  const scan = [];
  for (const alt of [200000, 50000, 20000, 8000, 3000, 1000, 400, 150, 60, 30]) {
    window.__perf?.reset?.();
    const r = await segment(ctx, { label: 'scan', clearance_m: alt, speed_mps: 260, ms: 2000 });
    const avg = (key) => {
      const v = (r.perf ?? []).map((p) => p.ms?.[key]).filter((x) => typeof x === 'number');
      return v.length ? +(v.reduce((a, b) => a + b, 0) / v.length).toFixed(2) : null;
    };
    scan.push({
      alt_m: alt,
      draw: r.draw,
      render: avg('render'),
      world: avg('world'),
      fps: r.frame.frames ? +(1000 / (r.frame.avgMs || 1)).toFixed(0) : null,
      p95: r.frame.p95,
      maxMs: r.frame.maxMs,
      chunks: r.planet.chunks,
      queue: r.planet.queue,
      built: r.planet.built,
    });
  }

  // 消融：同一个贴地航段逐项屏蔽，定位渲染开销来源（每项 3.5 s，跑完恢复）
  const ps = ctx.planet;
  const renderer = ctx.renderer;
  const ablate = async (label, off, restore) => {
    off();
    const r = await segment(ctx, { label, clearance_m: 90, speed_mps: 170, ms: 3500 });
    restore();
    return { frame: r.frame, draw: r.draw, perf: r.perf };
  };
  const atmo = ps.atmo?.mesh;
  const noAtmo = atmo
    ? await ablate('no_atmo', () => { atmo.visible = false; }, () => { atmo.visible = true; })
    : null;
  const dpr1 = await ablate('dpr1',
    () => { renderer.setPixelRatio(1); renderer.setSize(window.innerWidth, window.innerHeight); },
    () => { renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2)); renderer.setSize(window.innerWidth, window.innerHeight); });
  const noPlanet = await ablate('no_planet',
    () => { ps.root.visible = false; }, () => { ps.root.visible = true; });
  const noShip = ctx.shipRoot
    ? await ablate('no_ship',
      () => { ctx.shipRoot.visible = false; }, () => { ctx.shipRoot.visible = true; })
    : null;
  return { planet: String(planetName), huglong, low, hug, fast, dive, scan, noAtmo, dpr1, noPlanet, noShip };
}
