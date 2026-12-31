// 行星飞行环境：把 FlightController（姿态/档位）接到真实行星物理上。
//
// 物理模型（本轮"真实感"改造后的版本）：
//   1. 姿态：完全由玩家控制（W/S 俯仰、A/D 滚转、K/P 偏航），无自动回正。
//      所有姿态轴都是船体轴（相对飞船当前姿态），与当地竖直无关。
//   2. 推力：严格沿船头（没有任何侧向推力分量）。档位给出"沿船头的目标速度"
//      cmd = fraction × Vmax；实际沿船头速度按一阶滞后逼近 cmd
//      （时间常数 responseTime_s，加速度受 maxAccel_mps2 限制）→ 档位切换不再瞬跳，
//      有真实的"推力建立"过程。
//   3. 重力：始终存在，a_g = -g(h)·up，g(h) = 9.81×(R/(R+h))²。
//      因此：平飞会缓慢下沉、爬升会减速、俯冲会加速 —— 这是"真实感"的核心。
//      重力不改变姿态（用户规则：太空可任意朝向）。
//   4. 阻力：低空有稀薄大气阻力（随高度指数衰减），太空无阻力。
//   5. 熄火（档位 0 = 熄火滑行，保留惯性）：
//        h < 50 km → g(h) 数值积分；h ≥ 50 km → Kepler 解析推进（两体无摄动），
//        交接处 |Δv| < 1 m/s。
//   6. 地面：5 个碰撞代理的联合 AABB 最低点不得穿地。
//
// 说明：阶段 1 的硬规则"velocity = forward × throttleSpeed"在 FlightController
// （纯逻辑层）保持不变；本层在其之上叠加真实外力（重力/阻力），总世界速度不再
// 严格沿船头，这是刻意的真实感升级。
import { Vector3 } from 'three';
import { CONFIG, warpSpeed } from '../config.js';
import {
  R_PLANET, PAD, START_ALTITUDE_m, PROFILE, PLANET_KEY,
} from './constants.js';
import { PROFILES, karmanAltitudeOf } from './profiles.js';
import { terrainHeight } from './terrain.js';
import {
  altitudeOf, gravityAt, integrateGravity, keplerPropagate, keplerHandoff,
  mag, normalize as n3, scale, add, dot, sub, cross,
} from './orbit.js';
import { collidersLocalAABB, colliderSamplePoints } from '../colliders.js';
import { selectChunks } from './lod.js';

const UP = new Vector3(0, 1, 0);
const ZERO3 = [0, 0, 0];
const _cp = new Vector3();   // 姿态化船体代理采样点的临时向量

export class PlanetFlight {
  constructor(controller, config = CONFIG) {
    this.cfg = config;
    this.controller = controller;
    this.p = [0, 0, 0];   // 构造末尾按主天体中心 + 起始高度设置
    this.v = [0, 0, 0];
    this.mode = 'surface';
    this.keplerHandoffDv = null;
    this.orbit = null;
    this.lastVerticalSpeed = 0;
    this.timeScale = 1;
    this.time = 0;
    this.lodLevel = 0;
    this.chunkCount = 0;
    this.groundClampCount = 0;
    this.groundContact = false;
    this.thrustAccel = 0;        // 当前沿船头的推力加速度 (m/s²)
    this.gLocal = gravityAt(0);  // 当前当地重力加速度 (m/s²)
    this.dragAccel = 0;          // 当前阻力加速度大小 (m/s²)
    this.vNose = 0;              // 速度在船头方向的分量
    this.inKepler = false;
    // 曲速状态：开启后速度严格沿船头，无惯性、不受重力/阻力
    this.warpActive = false;
    this.warpFactor = config.warp?.defaultFactor ?? 1;
    this.warpSpeedNow = 0;
    // 导航接近减速用：曲速实际速度不得高于此上限（Infinity = 不限制）
    this.warpSpeedLimit = Infinity;
    // 曲速伴飞基准速度：非 null 时曲速位移 = 该基准速度 + 正常脉冲/RCS 相对速度
    this.warpFollowVel = null;
    // 导航到达保护：高时间倍率下一次子步可能走几光年，必须按目标距离逐子步判断
    this.navTargetPos = null;
    // 高精度导航目标（虫洞口等小半径目标）：锚天体 + 相对偏移。
    // 远域星系绝对坐标 ULP ≈ 131 km，100 km 到达半径必须换到 rel 空间做减法才不失准。
    this.navTargetBody = null;
    this.navTargetOffset = null;
    this.navArrive = Infinity;
    this.navReached = false;
    // 高速脉冲（7 档，最高 = 半个地球直径/秒；倒档 -1..-7 与前进对称）
    this.impulseActive = false;
    this.impulseLevel = 0;
    // 停档制动：高速模式下按固定时长（太空 4s / 地面 10s）平滑刹到 0
    this.impulseBraking = false;
    this.brakeTime = 4;
    this.brakeSpeed0 = 0;
    // 脉冲引擎模式：high = 高速 7 档；normal = 低速 RCS 档位推进（↑/↓ 锁存档）
    this.impulseMode = 'normal';
    this.thrustInput = 0;       // 保留字段：历史 O/L 按住推力（现已由 rcsGear 接管）
    this.rcsInput = [0, 0, 0];  // [右, 上, 前] RCS 平移（-1..1，按住生效）
    // 低速档位（RCS 家族）：rcsGear = 旧离散档位（AI/兼容用）；rcsLever = 玩家连续推杆目标速度（m/s，-1000..+1000），非 null 时优先
    this.rcsGear = null;
    this.rcsLever = null;
    // 速度同步参考系：低速 RCS 档位与高速脉冲都叠加在这个速度之上
    this.syncFrameVel = null;
    // 自动驾驶速度指令（世界系，m/s）：非 null 时接管推进（轨道转移 / 拦截接近）
    this.autoVel = null;
    // 圆轨道运动学保持（自动驾驶进入轨道后）
    this.orbitHold = null;
    this.restHeight = -collidersLocalAABB(config.ship.colliders).min[1]; // 中心到最低点（米）
    // 船体代理采样点（局部坐标）+ 胶囊半径：用于按当前姿态算"朝地面"的真实伸出距离
    this._colliderPts = (config.ship.colliders ?? []).flatMap((c) => {
      const r = c.type === 'obb' ? 0 : (c.radius ?? 0);
      return colliderSamplePoints(c).map((p) => ({ p, r }));
    });
    this._colliderSpan = this._colliderPts.reduce((m, it) => Math.max(m, Math.hypot(it.p.x, it.p.y, it.p.z) + it.r), 0);

    // 多天体：所有星球同时存在，p 是"星系世界坐标"（地球中心 = 原点）
    this.bodies = Object.keys(PROFILES).map((key) => {
      const prof = PROFILES[key];
      return {
        key, profile: prof, center: prof.orbitPos_m ?? [0, 0, 0],
        R: prof.radius_m,
        // μ 由"表面重力 × R²"导出，保证 g(h)=g0·(R/(R+h))² 与 HUD/验收完全一致
        mu: (prof.gravity_surface ?? 9.81) * prof.radius_m * prof.radius_m,
      };
    });
    this.primary = this.bodies.find((b) => b.key === PLANET_KEY) ?? this.bodies[0];
    // 位置用「基准天体中心 + 相对偏移 rel」表示：
    //   银河系行星在 1e17~1e19 m，f64 在该量级的 ULP 是 64~2048 m，
    //   直接对绝对坐标做亚米级积分会被量化成台阶 → 飞船贴地时卡住不动、
    //   地表相对镜头来回跳（疯狂闪烁）。rel 是小量，始终是毫米级精度。
    this.relBase = this.primary;
    this.rel = [0, 0, 0];
    this._p = [0, 0, 0];
    this._relDirty = false;
    this.p = add(
      scale(PAD.dir, this.primary.R + START_ALTITUDE_m),
      this.primary.center,
    );
    this.resyncRel();
  }

  /** 绝对坐标 p（供 HUD/导航/相机使用）。外部直接赋值时标记 rel 需要重建 */
  get p() { return this._p; }
  set p(v) { this._p = v; this._relDirty = true; }

  /** 外部改写 p（出生/传送/停靠同步）后，以最近天体为基准重建高精度相对位置 */
  resyncRel() {
    const nb = this.nearestBody(this._p);
    this.relBase = nb.body;
    this.rel = sub(this._p, nb.body.center);
    this._relDirty = false;
  }

  /**
   * 跨星系瞬移（虫洞）：直接落位到某天体附近的相对坐标。
   * 远域星系的绝对坐标在 6e20 m 量级 ULP ≈ 131 km，走 p = ... + resyncRel() 会把落点
   * 甩出上百公里（还可能被最近天体判到别的行星上），所以这里显式指定 relBase，
   * 用 rel 精确定位，p 只做粗判据（HUD / LOD）。
   */
  teleportNear(body, relVec, velVec = [0, 0, 0]) {
    this.setWarp(false);
    this.autoVel = null;
    this.orbitHold = null;
    this.rcsGear = null;
    this.rcsLever = null;
    this.impulseActive = false;
    this.impulseBraking = false;
    this.impulseLevel = 0;
    this.syncFrameVel = false;
    this.placeRel(body, relVec);
    this.v = [velVec[0], velVec[1], velVec[2]];
    this.controller.position.set(this._p[0], this._p[1], this._p[2]);
  }

  /**
   * 高精度落位（不清任何推进/曲速状态）：对接同步、自动驾驶贴靠等每帧写位置的场景
   * 必须走这里，不能走 p = 绝对坐标（远域星系会被量化成 64 m~131 km 台阶，
   * resyncRel 再把台阶误差烘焙进 rel → 飞船来回颤）。
   */
  placeRel(body, relVec) {
    this.relBase = body;
    this.rel = [relVec[0], relVec[1], relVec[2]];
    this._p = add(body.center, this.rel);
    this._relDirty = false;
  }

  /** 小步位移：在当前 relBase 的 rel 空间积分（全精度），避免绝对坐标量化 */
  nudgeRel(dx, dy, dz) {
    this.rel = [this.rel[0] + dx, this.rel[1] + dy, this.rel[2] + dz];
    this._p = add(this.relBase.center, this.rel);
    this._relDirty = false;
  }

  /**
   * 最近天体（用于 up / 高度 / 地面）。
   * 默认按「基准天体中心 + 高精度相对偏移 rel」计算：远域星系绝对坐标在 6e20 m 量级的
   * f64 ULP 约 131 km，拿绝对坐标算距离会被量化成上百公里的台阶（贴地判定错位、
   * 飞船被按在半空、开推力也不动）。只有显式传入绝对坐标时才走绝对值分支。
   */
  nearestBody(p = null) {
    if (p) {
      let best = this.bodies[0], bestD = Infinity;
      for (const b of this.bodies) {
        const d = mag(sub(p, b.center));
        if (d < bestD) { bestD = d; best = b; }
      }
      return { body: best, dist: bestD, offset: sub(p, best.center) };
    }
    if (this._relDirty) this.resyncRel();
    const base = this.relBase;
    const rel = this.rel;
    // 纯标量计算：高时间倍率下一帧有几百个物理子步、每步都会调这里，
    // 原先每个天体都 new 一个数组（100+ 个星系天体 × 600 步）会把 GC 直接压满。
    let best = base;
    let bestD = Math.sqrt(rel[0] * rel[0] + rel[1] * rel[1] + rel[2] * rel[2]);
    let ox = rel[0], oy = rel[1], oz = rel[2];
    const bc = base.center;
    for (const b of this.bodies) {
      if (b === base) continue;
      // 天体中心差值本身是小量纲（行星间距离），误差远小于绝对坐标的台阶
      const dx = b.center[0] - bc[0] - rel[0];
      const dy = b.center[1] - bc[1] - rel[1];
      const dz = b.center[2] - bc[2] - rel[2];
      const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
      // offset 统一为「天体中心 → 飞船」（p − center），与基准天体分支一致；
      // 这里 dx 是 center − p，必须取反。否则基准天体切换时 rel 会被镜像到天体另一侧，
      // 高速穿越行星际时表现为位置突然跳到反方向（曲速 "飞不准/冲过头"）。
      if (len < bestD) { bestD = len; best = b; ox = -dx; oy = -dy; oz = -dz; }
    }
    return { body: best, dist: bestD, offset: [ox, oy, oz] };
  }

  /** 表面半径（含地形） */
  surfaceRadiusOf(body, dir) {
    return body.R + terrainHeight(dir[0], dir[1], dir[2], body.profile, body.R);
  }

  get up() { return n3(this.nearestBody().offset); }

  /** 高度 h：船体最低点相对当地地表（含预烘焙地形；停放时 = 0） */
  get altitude() {
    const { body, dist, offset } = this.nearestBody();
    const dir = n3(offset);
    return dist - this.surfaceRadiusOf(body, dir) - this.restHeight;
  }

  get centerClearance() { const { body, dist } = this.nearestBody(); return dist - body.R; }

  get camAltitude() { const { body, dist } = this.nearestBody(); return dist - body.R; }

  /** 实际总速率 (m/s) */
  get speed() { return mag(this.v); }

  /** 当前脉冲档位对应的沿船头速度（m/s）；-1 = 倒档 */
  get impulseSpeed() {
    if (!this.impulseActive) return 0;
    return this._impulseCmd();
  }

  /** 档位 → 沿船头速度指令；正档 1..L 前进，负档 -1..-L 倒档（与前进同速反向） */
  _impulseCmd() {
    const ip = this.cfg.impulse ?? {};
    const L = Math.max(2, ip.levels ?? 7);
    const lv = this.impulseLevel;
    if (!lv) return 0;
    const n = Math.min(L, Math.max(1, Math.abs(Math.round(lv))));
    const Vmax = ip.Vmax_mps ?? 400e3;
    // 卡门线以下：所有档位按同一比例降速（默认降到 1/4）；边界 5% 高度带平滑过渡。
    const near = this.nearestBody();
    const karman = karmanAltitudeOf(near.body.profile);
    const low = Math.max(0.01, Math.min(1, ip.karmanSpeedScale ?? 0.25));
    let scale = 1;
    if (karman > 0) {
      const alt = near.dist - near.body.R;
      const lo = karman * 0.95;
      const hi = karman * 1.05;
      const t = Math.min(1, Math.max(0, (alt - lo) / (hi - lo)));
      scale = low + (1 - low) * t;
    }
    // 第 1 档：定死为标准第一宇宙速度 7.9 km/s，不随卡门线/高度做任何缩放。
    if (n === 1) return (lv < 0 ? -1 : 1) * (ip.firstCosmic_mps ?? 7900);
    // 第 2..L 档 = 原 1..6 档：(n-1)/(L-1) × Vmax，卡门线以下按 scale 统一降速。
    const stepBase = Vmax / (L - 1);
    const base = (n - 1) * stepBase;
    return (lv < 0 ? -1 : 1) * base * scale;
  }

  /** 初始姿态：船头沿东向水平，up=当地径向 */
  initParked() {
    const up = this.up;
    // 选一条切向作为船头（东向）
    let east = [up[1] * 0 - up[2] * 1, up[2] * 0 - up[0] * 0, up[0] * 1 - up[1] * 0];
    east = n3(east);
    if (!Number.isFinite(east[0]) || mag(east) < 0.5) east = n3([0, 0, 1]);
    this.controller.setAttitude(new Vector3(...east), new Vector3(...up), 0);
    this.initialEast = east.slice();
    // 停放：船体最低点正好贴地（代理体联合 AABB 最低点 = restHeight）。
    // 有预烘焙地形时按各碰撞采样点脚下的真实地形取最高需求，避免机翼/机腹埋进山坡。
    const c = this.primary.center;
    let cR = this.surfaceRadiusOf(this.primary, up) + this.restHeight;
    if (this.primary.profile?.__terrainMap) {
      const R = this.primary.R;
      const q = this.controller.quaternion;
      for (const it of this._colliderPts) {
        _cp.copy(it.p).applyQuaternion(q);
        const dx = up[0] * R + _cp.x, dy = up[1] * R + _cp.y, dz = up[2] * R + _cp.z;
        const d = Math.hypot(dx, dy, dz) || 1;
        const sr = R + terrainHeight(dx / d, dy / d, dz / d, this.primary.profile, R);
        const need = sr + it.r - (_cp.x * up[0] + _cp.y * up[1] + _cp.z * up[2]);
        if (need > cR) cR = need;
      }
    }
    this.p = add(scale(up, cR), c);
    this.v = [0, 0, 0];
    this.controller.position.set(this.p[0], this.p[1], this.p[2]);
  }

  setPitchDeg(deg, headingEast = true) {
    void headingEast;
    const up = this.up;
    const f = [this.controller.forward.x, this.controller.forward.y, this.controller.forward.z];
    // 去掉竖直分量后作为水平基，再按俯仰角抬起
    const horiz = n3(sub(f, scale(up, dot(f, up))));
    const pitch = deg * Math.PI / 180;
    const nf = n3(add(scale(horiz, Math.cos(pitch)), scale(up, Math.sin(pitch))));
    this.controller.setAttitude(new Vector3(...nf), new Vector3(...up), this.controller.roll);
  }

  /**
   * 单步物理（固定步长）。返回本步观测值。
   */
  step(dt, input = {}) {
    // 本步之内位置全部在「基准天体 + rel」空间里积分（rel 是小量，全精度），
    // 每写一次就同步回绝对坐标 this._p 供外部读取。
    if (this._relDirty) this.resyncRel();
    let base = this.relBase.center;
    let rel = this.rel;
    const absOf = () => [base[0] + rel[0], base[1] + rel[1], base[2] + rel[2]];
    const applyRel = () => { this._p = absOf(); };
    const moveBy = (d) => { rel = add(rel, d); applyRel(); };
    // 绝对坐标写回：仍然换算成相对 base 的偏移，避免绝对量化
    const placeAbs = (abs) => { rel = sub(abs, base); applyRel(); };

    // 最近天体每子步只求一次：up / altitude / g 都用它，
    // 高倍率下一帧几百子步，重复遍历 100+ 天体是主要的卡顿来源。
    const nb0 = this.nearestBody();
    const upArr = n3(nb0.offset);
    const upVec = new Vector3(...upArr);
    const hStart = nb0.dist - nb0.body.R - this.restHeight;

    // 1. 姿态（按住生效、松开立即停止、无自动回正）；位置由本类积分
    this.controller.update(dt, {
      pitchDir: input.pitchDir || 0,
      rollDir: input.rollDir || 0,
      yawDir: input.yawDir || 0,
      upRef: upVec,
      integrate: false,
    });

    const cmd = this.controller.speed;            // 沿船头的目标速度（负数 = 倒车）
    const fwd = [this.controller.forward.x, this.controller.forward.y, this.controller.forward.z];
    const rcs = input.rcs ?? this.rcsInput ?? [0, 0, 0];
    const rcsOn = Math.abs(rcs[0]) > 1e-9 || Math.abs(rcs[1]) > 1e-9 || Math.abs(rcs[2] || 0) > 1e-9;
    const thrustOn = Math.abs(cmd) > 1e-9;
    // 多体引力：对所有星球求和 a_i = μ_i · (c_i − p) / |c_i − p|³
    // g（报告值）取主导天体，保证与 g(h)=9.81×(R/(R+h))² 一致（HUD/验收用）
    const near = nb0;
    const hPhys = Math.max(0, near.dist - near.body.R);
    const g = (near.body.mu ?? 0) / (near.dist * near.dist);
    this.gLocal = g;
    // 多体引力：纯标量累加（不做数组分配）。高倍率下这段每帧要跑几百次 × 上百天体。
    let ax = 0, ay = 0, az = 0;
    for (const b of this.bodies) {
      // 太阳：本作物理是「行星相对参考系」（地球 = 原点），太阳引力在日常飞行尺度下
      // 会被行星公转的离心效应抵消，因此不计入；其余天体按真实 μ 求和。
      if (b.key === 'sun') continue;
      // 方向用「基准天体 + rel」算：绝对坐标 p 在远域星系会被量化成上百公里的台阶，
      // 贴地时引力方向会来回跳，把船往下按。
      let dx, dy, dz;
      if (b === this.relBase) {
        dx = -rel[0]; dy = -rel[1]; dz = -rel[2];
      } else {
        dx = b.center[0] - base[0] - rel[0];
        dy = b.center[1] - base[1] - rel[1];
        dz = b.center[2] - base[2] - rel[2];
      }
      const r2 = Math.max(1, dx * dx + dy * dy + dz * dz);
      const k = (b.mu ?? 0) / (r2 * Math.sqrt(r2));
      ax += dx * k; ay += dy * k; az += dz * k;
    }
    const gAcc = [ax, ay, az];

    const wasKepler = this.inKepler;

    if (this.warpActive) {
      // 曲速：速度严格沿船头，直接位移（无惯性、不受重力/阻力影响）。
      // 但必须防"穿透"：一步位移可能跨过整个星球体，所以这里做线段-球体求交，
      // 命中地表就落回地面并自动退出曲速（否则会出现"飞到星球下面"）。
      const prevR = near.dist;
      const follow = this.warpFollowVel;
      let ws = 0;
      let vNoseWarp = 0;
      let thrustWarp = 0;
      if (follow) {
        // 曲速伴飞：基准 = 目标曲速速度；正常脉冲档位/RCS 相对速度叠加在曲速速度上
        // （O/L 档位、[ ] 前后微调、←→↑↓ 平移，与常规脉冲手感一致）。
        const rg = this.cfg.rcsGear ?? {};
        const speeds = rg.speeds_mps ?? [10, 80, 120, 180, 300, 460, 600, 800, 1000];
        const g = Math.max(-speeds.length, Math.min(speeds.length, Math.round(this.rcsGear ?? 0)));
        const lever = this.rcsLever;
        const target = (lever !== null && lever !== undefined)
          ? Math.max(-1000, Math.min(1000, lever))
          : (g === 0 ? 0 : Math.sign(g) * speeds[Math.abs(g) - 1]);
        const relV = sub(this.v, follow);
        const cur = dot(relV, fwd);
        const speeding = target !== 0
          && (Math.abs(cur) < 1e-9 || (Math.sign(cur) === Math.sign(target) && Math.abs(target) > Math.abs(cur)));
        const dvN = target - cur;
        const aN = Math.max(Math.abs(dvN) / Math.max((rg.slewTime_s ?? 3) / 4, 0.1),
          speeding ? (rg.accel_mps2 ?? 150) : (rg.brake_mps2 ?? 100));
        const stepN = Math.sign(dvN) * Math.min(Math.abs(dvN), aN * dt);
        const upC = [this.controller.up.x, this.controller.up.y, this.controller.up.z];
        const right = n3(cross(fwd, upC));
        const rcsA = rg.lateralAccel_mps2 ?? 40;
        const rcsFwd = rcs[2] || 0;
        let vPerp = sub(relV, scale(fwd, cur));
        if (!rcsFwd) {
          if (rcs[0] !== 0) vPerp = add(vPerp, scale(right, rcs[0] * rcsA * dt));
          if (rcs[1] !== 0) vPerp = add(vPerp, scale(upC, rcs[1] * rcsA * dt));
        }
        vPerp = scale(vPerp, Math.exp(-dt / Math.max(rg.lateralTau_s ?? 0.6, 1e-4)));
        const curNext = rcsFwd ? cur + rcsFwd * rcsA * dt : cur + stepN;
        this.v = add(follow, add(scale(fwd, curNext), vPerp));
        moveBy(scale(this.v, dt));
        ws = mag(follow);
        this.warpSpeedNow = ws;
        vNoseWarp = curNext;
        thrustWarp = (curNext - cur) / Math.max(dt, 1e-6);
      } else {
        ws = Math.min(warpSpeed(this.warpFactor), this.warpSpeedLimit);
        const tgt = this.navTargetPos;
        let dist = 0, dx = 0, dy = 0, dz = 0;
        if (tgt) {
          if (this.navTargetBody) {
            // 高精度目标：目标 = 锚天体中心 + 偏移，先换到当前 relBase 的 rel 空间再减，
            // 全程小量运算（靠近后 relBase 即锚天体，误差毫米级）
            const bc = this.navTargetBody.center;
            const tx = this.navTargetOffset[0] + (bc[0] - base[0]);
            const ty = this.navTargetOffset[1] + (bc[1] - base[1]);
            const tz = this.navTargetOffset[2] + (bc[2] - base[2]);
            dx = tx - rel[0];
            dy = ty - rel[1];
            dz = tz - rel[2];
          } else {
            dx = tgt[0] - this._p[0];
            dy = tgt[1] - this._p[1];
            dz = tgt[2] - this._p[2];
          }
          dist = Math.hypot(dx, dy, dz);
          // 子步硬限速：一步最多消耗剩余距离的一半。
          // 上层（updateNav）的限速是每帧算一次的，高时间倍率下一帧有几百个子步，
          // 它们共用同一个"很大"的限速 → 单步位移直接跨过目标（或瞬移贴上去）。
          // 这里按**本子步**的 dt 与实时剩余距离收缩速度，任何倍率/任何转向误差下
          // 都不会跨过到达球面，后续子步自然收敛到 arr。
          const rem = dist - this.navArrive;
          if (rem > 0) ws = Math.min(ws, rem / Math.max(dt * 2, 1e-6));
        }
        this.warpSpeedNow = ws;
        // 高时间倍率（10 万倍）下一子步可能位移上光年：逐子步检查到目标的真实距离，
        // 一旦这一步会进入到达球面，就直接落到球面上并退出曲速；否则会飞过目标几十光年。
        const stepLen = ws * dt;
        if (tgt) {
          if (dist <= this.navArrive + stepLen) {
            if (dist > this.navArrive && dist > 1e-9) {
              const s = (dist - this.navArrive) / dist;
              moveBy([dx * s, dy * s, dz * s]);
            }
            this.navReached = true;
            this.warpActive = false;
            this.warpSpeedNow = 0;
            this.v = [0, 0, 0];
            this.mode = 'space';
          } else {
            // 导航曲速：位移方向直接朝目标，不再只沿船头。
            // 高倍率下一帧要飞过目标周围几十度甚至掉头，靠姿态转向（有转速上限）永远追不上，
            // 会以一条偏差极大的直线掠过目标 → 距离开始变大 → 被判"冲过头"停在半路。
            // 船身姿态仍由 controller 继续转向，只是不再决定轨迹。
            moveBy([(dx / dist) * stepLen, (dy / dist) * stepLen, (dz / dist) * stepLen]);
          }
        } else {
          moveBy(scale(fwd, stepLen));
        }
        vNoseWarp = ws;
      }
      const near2 = this.nearestBody();
      const upW = n3(near2.offset);
      // 离地表还有 50 km 以上时不必逐子步求地形高度（噪声函数开销大），直接用球半径：
      // 高倍率下一帧几百子步 × 地形噪声是曲速卡顿的另一半来源。
      const surfR = near2.dist > near2.body.R + 5e4
        ? near2.body.R
        : this.surfaceRadiusOf(near2.body, upW);
      if (near2.dist <= surfR + this.restHeight && prevR > surfR) {
        // 撞地：放到地表、清空速度、退出曲速（同样用高精度相对量，避免绝对量化）
        if (near2.body === this.relBase) {
          rel = add(rel, scale(upW, surfR + this.restHeight - near2.dist));
          applyRel();
        } else {
          this.relBase = near2.body;
          base = near2.body.center;
          rel = scale(upW, surfR + this.restHeight);
          applyRel();
        }
        this.v = [0, 0, 0];
        this.warpActive = false;
        this.warpFollowVel = null;
        this.warpSpeedNow = 0;
        this.mode = 'surface';
        this.landed = true;
      }
      this.thrustAccel = thrustWarp;
      this.dragAccel = 0;
      this.vNose = vNoseWarp;
      this.mode = this.warpActive ? 'warp' : 'surface';
      this.inKepler = false;
    } else if (this.orbitHold) {
      // 圆轨道运动学保持：位置/速度严格沿轨道面匀速盘旋；
      // 姿态不再强制对齐，玩家可在轨道上自由调整（W/S/A/D/K/P）
      const oh = this.orbitHold;
      oh.angle += oh.omega * dt;
      const c = Math.cos(oh.angle), sn = Math.sin(oh.angle);
      const relOrbit = add(scale(oh.e1, oh.R * c), scale(oh.e2, oh.R * sn));
      placeAbs(add(oh.center, relOrbit));
      this.v = add(scale(oh.e1, -oh.R * oh.omega * sn), scale(oh.e2, oh.R * oh.omega * c));
      this.thrustAccel = 0;
      this.dragAccel = 0;
      this.vNose = dot(this.v, fwd);
      this.mode = 'orbit';
      this.inKepler = false;
    } else if (this.autoVel) {
      // 自动驾驶：高权限速度跟踪（快速抵消惯性，朝指令速度收敛）
      const ip = this.cfg.impulse ?? {};
      const tau = ip.autoTau_s ?? 0.45;
      const maxA = ip.autoMaxAccel_mps2 ?? 6e6;
      const dv = sub(this.autoVel, this.v);
      const dvLen = mag(dv);
      const aMag = Math.min(dvLen / Math.max(tau, 1e-4), maxA);
      if (dvLen > 1e-9) this.v = add(this.v, scale(dv, (aMag * dt) / dvLen));
      moveBy(scale(this.v, dt));
      this.thrustAccel = aMag;
      this.dragAccel = 0;
      this.vNose = dot(this.v, fwd);
      this.mode = 'auto';
      this.inKepler = false;
    } else if (this.rcsGear !== null || this.rcsLever !== null) {
      // 低速档位推进（RCS 家族）：目标速度 = 参考系速度 + 船头 × 档位速度。
      // 参考系为 0 时是普通飞行；速度同步时 = 目标舰速度，0 档就自动保持与目标同速。
      const rg = this.cfg.rcsGear ?? {};
      const speeds = rg.speeds_mps ?? [10, 80, 120, 180, 300, 460, 600, 800, 1000];
      const frame = this.syncFrameVel ?? ZERO3;
      const g = Math.max(-speeds.length, Math.min(speeds.length, Math.round(this.rcsGear ?? 0)));
      const lever = this.rcsLever;
      const target = (lever !== null && lever !== undefined)
        ? Math.max(-1000, Math.min(1000, lever))
        : (g === 0 ? 0 : Math.sign(g) * speeds[Math.abs(g) - 1]);
      const relV = sub(this.v, frame);
      const cur = dot(relV, fwd);
      const speeding = target !== 0
        && (Math.abs(cur) < 1e-9 || (Math.sign(cur) === Math.sign(target) && Math.abs(target) > Math.abs(cur)));
      // 常规加减速有固定加速度上限；速度差很大时（如刚脱离速度同步）按
      // slewTime_s 秒（指数收敛，时间常数为 T/4）快速归拢，避免几十秒缓慢漂移。
      const dvN = target - cur;
      const aN = Math.max(Math.abs(dvN) / Math.max((rg.slewTime_s ?? 3) / 4, 0.1),
        speeding ? (rg.accel_mps2 ?? 150) : (rg.brake_mps2 ?? 100));
      const stepN = Math.sign(dvN) * Math.min(Math.abs(dvN), aN * dt);
      // RCS 微调：↑↓ 上下 / ←→ 左右 / [ ] 前后（按住生效，松开回归档位目标）
      const upC = [this.controller.up.x, this.controller.up.y, this.controller.up.z];
      const right = n3(cross(fwd, upC));   // 屏幕右侧（追尾视角的“右”）
      const rcsA = rg.lateralAccel_mps2 ?? 40;
      const rcsFwd = rcs[2] || 0;
      let vPerp = sub(relV, scale(fwd, cur));
      if (!rcsFwd) {
        if (rcs[0] !== 0) vPerp = add(vPerp, scale(right, rcs[0] * rcsA * dt));
        if (rcs[1] !== 0) vPerp = add(vPerp, scale(upC, rcs[1] * rcsA * dt));
      }
      // 侧向/纵向分量：朝船头方向快速收敛（飞行方向以船头为准）
      vPerp = scale(vPerp, Math.exp(-dt / Math.max(rg.lateralTau_s ?? 0.6, 1e-4)));
      // [ ] 前后微调时直接沿船头加减速，不跟档位目标；松开后回到档位速度
      const curNext = rcsFwd ? cur + rcsFwd * rcsA * dt : cur + stepN;
      this.v = add(frame, add(scale(fwd, curNext), vPerp));
      moveBy(scale(this.v, dt));
      this.thrustAccel = (curNext - cur) / Math.max(dt, 1e-6);
      this.dragAccel = 0;
      this.vNose = dot(this.v, fwd);
      this.mode = 'rcs';
      this.inKepler = false;
    } else if (this.impulseBraking) {
      // 停档：按“入档速度 / 目标时长”算恒定减速度，保证 4s（太空）/10s（地面）停稳
      const frame = this.syncFrameVel ?? ZERO3;
      const rel = sub(this.v, frame);
      const spd = mag(rel);
      const dec = Math.max(1e-3, this.brakeSpeed0 / Math.max(0.1, this.brakeTime ?? 4));
      if (spd > dec * dt) {
        this.v = add(frame, scale(rel, (spd - dec * dt) / spd));
        this.thrustAccel = -dec;
      } else {
        this.v = frame.slice();
        this.impulseBraking = false;
        this.thrustAccel = 0;
      }
      moveBy(scale(this.v, dt));
      this.dragAccel = 0;
      this.vNose = dot(this.v, fwd);
      this.mode = 'impulse';
      this.inKepler = false;
    } else if (this.impulseActive || (this.syncFrameVel && this.impulseMode === 'high')) {
      // 高速脉冲：沿船头速度按档位目标快速建立，侧向惯性快速衰减；不受重力/阻力。
      // 有速度同步参考系时，档位速度是“相对目标”的速度；0 档保持与目标同速。
      const ip = this.cfg.impulse ?? {};
      const frame = this.syncFrameVel ?? ZERO3;
      let rel = sub(this.v, frame);
      const cmdI = this.impulseActive ? this._impulseCmd() : 0;   // 无档位 = 相对速度为 0
      const vNose = dot(rel, fwd);
      const tau = ip.responseTime_s ?? 0.4;
      const maxA = ip.maxAccel_mps2 ?? 4e6;
      const aMag = clamp((cmdI - vNose) / Math.max(tau, 1e-4), -maxA, maxA);
      // RCS 平移（上下左右）：持续推力、带惯性；按住时暂缓侧向速度衰减
      if (rcsOn) {
        const upC = [this.controller.up.x, this.controller.up.y, this.controller.up.z];
        const right = n3(cross(fwd, upC));   // 屏幕右侧
        const rcsA = ip.manualThrustAccel_mps2 ?? 40;
        rel = add(rel, scale(
          add(scale(right, rcs[0]), scale(upC, rcs[1])), rcsA * dt,
        ));
      }
      const vPerp = sub(rel, scale(fwd, vNose));
      const latK = rcsOn ? 0 : 1 - Math.exp(-dt / Math.max(ip.lateralTau_s ?? 0.35, 1e-4));
      this.v = add(frame, add(add(rel, scale(fwd, aMag * dt)), scale(vPerp, -latK)));
      moveBy(scale(this.v, dt));
      this.thrustAccel = aMag;
      this.dragAccel = 0;
      this.vNose = dot(this.v, fwd);
      this.mode = 'impulse';
      this.inKepler = false;
    } else if (!thrustOn && this.thrustInput === 0 && !rcsOn && hStart >= this.cfg.physics.keplerSwitchAltitude_m) {
      // 熄火 + 高空：Kepler 解析推进（两体无摄动，保留惯性）
      // 相对位置直接用高精度 offset（绝对坐标在远域星系误差可达上百公里）
      const c = near.body.center;
      const kep = keplerPropagate(near.offset, this.v, dt);
      if (near.body === this.relBase) { rel = kep.p; applyRel(); } else placeAbs(add(kep.p, c));
      this.v = kep.v;
      this.thrustAccel = 0;
      this.dragAccel = 0;
      this.vNose = 0;
      this.mode = 'kepler';
      this.inKepler = true;
    } else {
      // 推进段 / 近地熄火段：牛顿积分（推力沿船头 + 重力径向 + 大气阻力）
      const vNose = dot(this.v, fwd);
      let aMag = 0;
      if (thrustOn) {
        const tau = this.cfg.throttle.responseTime_s ?? 1.0;
        const maxA = this.cfg.throttle.maxAccel_mps2 ?? 2000;
        aMag = clamp((cmd - vNose) / tau, -maxA, maxA);
      }
      // 常规脉冲：按住 O/L 正向或反向全推力（位置/速度按真实惯性叠加）
      if (this.thrustInput !== 0) {
        aMag += this.thrustInput * (this.cfg.impulse?.manualThrustAccel_mps2 ?? 40);
      }
      this.thrustAccel = aMag;

      // RCS 平移（上下左右）：与本船轴向对齐的持续推力，带惯性、松手保留速度
      let rcsAccel = [0, 0, 0];
      if (rcsOn) {
        const upC = [this.controller.up.x, this.controller.up.y, this.controller.up.z];
        const right = n3(cross(upC, fwd));
        const rcsA = this.cfg.impulse?.manualThrustAccel_mps2 ?? 40;
        rcsAccel = add(scale(right, rcs[0] * rcsA), scale(upC, rcs[1] * rcsA));
      }

      // 大气阻力（二次阻力）：a_d = -k · ρ(h) · |v| · v，ρ 随高度指数衰减
      // k 单位 m^-1：海平面 v=3 km/s 时约 2.7 m/s²（可感知但不致命），
      // v=12 km/s 时约 43 m/s²（顶速附近才开始明显拉低最高速度）。
      const spd = mag(this.v);
      let dragMag = 0;
      const dragK = this.cfg.physics.dragCoefficient ?? 0;
      if (dragK > 0 && spd > 1e-6) {
        const H = this.cfg.physics.dragScaleHeight_m ?? 8500;
        const rho = Math.exp(-Math.max(0, hPhys) / H);
        const a = dragK * rho * spd * spd;
        dragMag = a;
        this.v = sub(this.v, scale(this.v, (a * dt) / spd));
      }
      this.dragAccel = dragMag;

      const a = add(add(scale(fwd, aMag), gAcc), rcsAccel);
      this.v = add(this.v, scale(a, dt));
      moveBy(scale(this.v, dt));
      this.vNose = dot(this.v, fwd);
      this.mode = (thrustOn || this.thrustInput !== 0 || rcsOn) ? 'thrust' : 'coast';
      this.inKepler = false;
    }

    // 2. Kepler 交接检查：从数值段切入 Kepler 解析段时记录 |Δv|
    if (!wasKepler && this.inKepler) {
      const hd = keplerHandoff(this.nearestBody().offset, this.v, dt);
      this.keplerHandoffDv = hd.dv;
    }

    // 3. 地面接触：代理体最低点不得穿地。
    //    地面滚动模型（跑道滑跑）：
    //      - 切向速度上限 groundRollMax_mps
    //      - 切向加速度上限 groundRollAccel_mps2：滑跑速度缓慢建立（有推力反馈）
    //      - 无推力时按滚动阻力衰减
    //      - 垂直速度不得为负；离地必须靠抬头让推力产生向上分量
    const groundBody = this.nearestBody();
    const upNow = n3(groundBody.offset);
    const gProf = groundBody.body.profile;
    const gMap = gProf?.__terrainMap || null;
    const surfaceR = this.surfaceRadiusOf(groundBody.body, upNow);
    const centerR = groundBody.dist;
    const minCenterR = surfaceR + this.restHeight;
    const wasOnGround = this.groundContact;
    this.groundContact = false;
    // 有预烘焙地形的星球：只在接近地表的高度带内，用船体碰撞代理多点（OBB 角点/胶囊端点 + 半径）
    // 沿各自径向查地表高度，取最大穿透量把船体中心沿当地 up 顶出 —— 山头/斜坡/姿态倾斜都能正确落点。
    let contactPen = -1e9; // 无地形/远高于地形带：不接触
    let contactDir = upNow;
    if (gMap) {
      const band = gMap.maxH + this._colliderSpan + this.restHeight + 80;
      if (centerR - groundBody.body.R <= band) {
        const q = this.controller.quaternion;
        const cRel = groundBody.body === this.relBase ? rel : sub(this.p, groundBody.body.center);
        const R = groundBody.body.R;
        let worst = -1e9;
        for (const it of this._colliderPts) {
          _cp.copy(it.p).applyQuaternion(q);
          const wx = cRel[0] + _cp.x, wy = cRel[1] + _cp.y, wz = cRel[2] + _cp.z;
          const d = Math.hypot(wx, wy, wz) || 1;
          const dx = wx / d, dy = wy / d, dz = wz / d;
          const sr = R + terrainHeight(dx, dy, dz, gProf, R);
          const pen = sr + it.r - d;
          if (pen > worst) { worst = pen; contactDir = [dx, dy, dz]; }
        }
        contactPen = worst;
      }
    } else {
      contactPen = minCenterR - centerR;
    }
    if (!this.warpActive && contactPen >= -1e-4) {
      const lift = contactPen > 0 ? contactPen / Math.max(0.5, dot(contactDir, upNow)) : 0;
      // 贴地：只修正径向，保留本步的切向位移。
      // 旧实现把位置直接重置成「纯径向 × 地表半径」，贴地时每帧都把切向位移抹掉，
      // 于是发动机再推也走不动（远域星系绝对坐标量化还会让它上下弹一个台阶后定住）。
      if (groundBody.body === this.relBase) {
        rel = add(rel, scale(upNow, lift));
        applyRel();
      } else {
        // 贴到别的天体：把基准切到它，之后 rel 直接是高精度小量
        this.relBase = groundBody.body;
        base = groundBody.body.center;
        rel = scale(upNow, centerR + lift);
        applyRel();
      }
      const vUp = dot(this.v, upNow);
      const vt = sub(this.v, scale(upNow, vUp));
      const vtLen = mag(vt);
      const rollMax = this.cfg.physics.groundRollMax_mps ?? 0;
      const rollAcc = this.cfg.physics.groundRollAccel_mps2 ?? 0;
      const rollDec = this.cfg.physics.groundRollDecel_mps2 ?? 0;

      // 推力在切平面（地面）上的分量方向（含常规脉冲 O/L 推力）
      const tSign = (thrustOn ? Math.sign(cmd) : 0) + this.thrustInput;
      const t = sub(fwd, scale(upNow, dot(fwd, upNow)));
      const tLen = mag(t);
      const thrustTangent = Math.abs(tSign) > 1e-9 && tLen > 1e-9;

      // 硬撞地：从空中首次触地且切向速度超过地面滚动上限（或垂直撞击很快）时，
      // 切向速度也一并刹停。否则只清径向速度、保留切向惯性，飞船会贴着地表继续
      // 以原速度滑行很远（相机相对渲染下船体看着“停住了”，地形/视角却还在往前冲）。
      // 轻触地（低速下滑）仍保留滚动，方便地面滑跑/起飞；持续贴地时也不重复刹停，
      // 因此地面推力 O/L 仍可从静止重新起步。
      const hardImpact = !wasOnGround && (vtLen > rollMax * 1.05 || vUp < -25);
      let vtNew = vt;
      if (rollMax <= 0 || hardImpact) {
        vtNew = scale(vt, 0);                 // 无滚动能力 / 硬撞地 → 完全锁死
      } else if (thrustTangent && vtLen > 1e-6) {
        // 有推力且已有切向速度：保持原方向，速度以 rollAcc 建立/收敛到 rollMax
        const dir = scale(vt, 1 / vtLen);
        let next = vtLen + rollAcc * dt;
        if (next > rollMax) next = Math.max(rollMax, vtLen - rollDec * dt);
        vtNew = scale(dir, Math.min(rollMax, next));
      } else if (thrustTangent) {
        // 有推力但无切向速度：从静止沿推力切向分量起步
        const dir = scale(t, (tSign >= 0 ? 1 : -1) / tLen);
        vtNew = scale(dir, Math.min(rollMax, rollAcc * dt));
      } else if (vtLen > 1e-6) {
        // 滚动阻力：缓慢减速
        const next = Math.max(0, vtLen - rollDec * dt);
        vtNew = scale(vt, next / vtLen);
      }
      this.v = add(vtNew, scale(upNow, Math.max(0, vUp)));
      this.groundClampCount++;
      this.groundContact = true;
      this.mode = 'ground';
    }

    // 本步结束：把高精度相对位置存回去
    this.rel = rel;
    // 基准天体切换（进入别的天体引力范围）：换成更近的天体，保持 rel 是小量。
    // 用 rel 高精度判断，避免绝对坐标量化让开关来回抖（远域星系 ULP 上百公里）。
    // 穿越虫洞期间锁定基准天体：中途切换会让通道内的相对坐标"镜像"，位置跳跃。
    if (!this.lockRelBase) {
      const nbEnd = this.nearestBody();
      if (nbEnd.body !== this.relBase && nbEnd.dist < mag(this.rel) * 0.5) {
        this.relBase = nbEnd.body;
        this.rel = nbEnd.offset;
      }
    }

    this.controller.position.set(this.p[0], this.p[1], this.p[2]);
    this.lastVerticalSpeed = dot(this.v, upNow);
    this.time += dt;
    return {
      h: this.altitude,
      r: groundBody.dist,              // 最近天体中心距（连续性判定用，不含地形起伏）
      cmd,
      speed: mag(this.v),
      vNose: this.vNose,
      vVert: this.lastVerticalSpeed,
      g,
      thrust: this.thrustAccel,
      drag: this.dragAccel,
      roll: this.controller.roll * 180 / Math.PI,
      mode: this.mode,
      contact: this.groundContact,
      warp: this.warpActive,
    };
  }

  /** 曲速开/关。关闭时把速度还原为当前档位速度（沿船头），不保留曲速惯性。 */
  setWarp(active) {
    if (this.warpActive === active) return;
    this.warpActive = active;
    this.warpSpeedLimit = Infinity;   // 每次开关曲速都重置接近减速上限
    this.warpFollowVel = null;
    if (active) {
      // 曲速优先：接管所有其他推进/自动驾驶
      this.impulseActive = false;
      this.impulseBraking = false;
      this.autoVel = null;
      this.orbitHold = null;
      this.rcsGear = null;
      this.rcsLever = null;
    }
    if (!active) {
      const f = [this.controller.forward.x, this.controller.forward.y, this.controller.forward.z];
      const cmd = this.controller.speed;
      this.v = scale(f, cmd);
      this.vNose = cmd;
      this.inKepler = false;
      this.thrustAccel = 0;
      this.dragAccel = 0;
      this.warpSpeedNow = 0;
      this.mode = Math.abs(cmd) > 1e-9 ? 'thrust' : 'coast';
    }
  }

  /** 高速脉冲开关 / 档位（1..7 前进；-1..-7 倒档；0 = 关） */
  setImpulse(active, level = this.impulseLevel) {
    const max = this.cfg.impulse?.levels ?? 7;
    this.impulseLevel = Math.max(-max, Math.min(max, Math.round(level)));
    this.impulseActive = !!active && this.impulseLevel !== 0 && !this.warpActive;
    this.impulseBraking = false;
    if (this.impulseActive) {
      this.autoVel = null;
      this.orbitHold = null;
      this.rcsGear = null;
      this.rcsLever = null;
    }
  }

  /** 停档：高速模式下用固定时长把速度平滑刹到 0（太空 4s / 地面 10s） */
  stopImpulse() {
    this.impulseLevel = 0;
    this.impulseActive = false;
    this.autoVel = null;
    this.impulseBraking = this.impulseMode === 'high' && !this.warpActive && this.speed > 1;
    if (this.impulseBraking) {
      const ip = this.cfg.impulse ?? {};
      const near = this.nearestBody();
      const karman = karmanAltitudeOf(near.body.profile);
      const alt = near.dist - near.body.R;
      // 地面/卡门线以下用 10 秒，太空 4 秒
      const onGround = this.groundContact || (karman > 0 && alt < karman);
      this.brakeTime = Math.max(0.1,
        onGround ? (ip.stopTimeGround_s ?? 10) : (ip.stopTimeSpace_s ?? 4));
      const frame = this.syncFrameVel ?? ZERO3;
      this.brakeSpeed0 = Math.max(1, mag(sub(this.v, frame)));
    }
  }

  /** 脉冲引擎模式：'high'（高速 7 档）/ 'normal'（常规脉冲：O/L 全推力） */
  setImpulseMode(mode) {
    this.impulseMode = mode === 'high' ? 'high' : 'normal';
    if (this.impulseMode === 'high') this.thrustInput = 0;
    else this.setImpulse(false);
  }

  /** 切换飞船时更新碰撞代理与停放高度（不同飞船可以有不同的代理体） */
  applyColliders(colliders) {
    if (!Array.isArray(colliders) || !colliders.length) return;
    this.cfg.ship.colliders = colliders;
    this.restHeight = -collidersLocalAABB(colliders).min[1];
    this._colliderPts = colliders.flatMap((c) => {
      const r = c.type === 'obb' ? 0 : (c.radius ?? 0);
      return colliderSamplePoints(c).map((p) => ({ p, r }));
    });
    this._colliderSpan = this._colliderPts.reduce((m, it) => Math.max(m, Math.hypot(it.p.x, it.p.y, it.p.z) + it.r), 0);
  }

  /**
   * 当前姿态下，船体代理点沿 up 反方向相对中心的最大伸出距离（米）。
   * 平飞时等于 restHeight；俯冲/上仰时按真实姿态算，
   * 避免固定用机腹高度导致机头/翼尖先钻进地表（贴地蹭行）。
   */
  orientedRestHeight(upArr) {
    const q = this.controller.quaternion;
    let m = 0;
    for (const it of this._colliderPts) {
      _cp.copy(it.p).applyQuaternion(q);
      const d = -(_cp.x * upArr[0] + _cp.y * upArr[1] + _cp.z * upArr[2]) + it.r;
      if (d > m) m = d;
    }
    return m > 0 ? m : this.restHeight;
  }

  /** 进入圆轨道运动学保持 */
  startOrbitHold({ center, R, e1, e2, angle, omega, bodyR = null, bodyName = '' }) {
    this.orbitHold = {
      center: center.slice(), R, e1: e1.slice(), e2: e2.slice(), angle, omega,
      bodyR, bodyName,
    };
    this.autoVel = null;
    this.impulseActive = false;
    this.impulseBraking = false;
    this.rcsGear = null;
    this.rcsLever = null;
    // 入轨时船头对齐切向、机腹朝地（只对齐一次；之后姿态交给玩家自由调整）
    const c = Math.cos(angle), s = Math.sin(angle);
    const rel = add(scale(e1, R * c), scale(e2, R * s));
    const tang = add(scale(e1, -s), scale(e2, c));
    this.controller.setAttitude(
      new Vector3(...n3(tang)),
      new Vector3(...n3(rel)),
      0,
    );
  }

  stopOrbitHold() {
    this.orbitHold = null;
  }

  /** 时间加速：把 dt*timeScale 拆成固定子步，逐子步回调（用于 A7 记录） */
  advance(dt, timeScale, input, onSubstep) {
    const sim = dt * timeScale;
    // 子步上限 600 个：低倍率保持 1/60 s 精度；高倍率放大子步，
    // 否则 10 万倍会被固定子步数量截断成几百倍（时间倍率就"失效"了）。
    // 子步最大 2.5 s，避免一步直接跨过地表。
    let sub = Math.min(2.5, Math.max(1 / 60, sim / 600));
    // 高速脉冲 / 自动驾驶：每步位移限制在 40 km 内，避免一步穿过星球
    if (this.impulseActive || this.impulseBraking || this.autoVel) {
      const vmax = Math.max(mag(this.v), this.impulseSpeed, 1);
      sub = Math.min(sub, Math.max(1 / 240, 4e4 / vmax));
    }
    let remaining = sim;
    const maxSteps = Math.ceil(sim / sub) + 1;
    let n = 0;
    while (remaining > 1e-9 && n < maxSteps) {
      const stepDt = Math.min(sub, remaining);
      const obs = this.step(stepDt, input);
      remaining -= stepDt;
      n++;
      // 曲速到达到达球面：本帧剩余子步不能再让重力把船拉走，否则下一帧会判成"冲过头"
      if (this.navReached) break;
      if (onSubstep) onSubstep(obs, this.time);
    }
  }

  /** 当前 LOD（与渲染层同一函数）：返回 {maxLevel, count} */
  updateLod(camPos, camForward) {
    const r = selectChunks(camPos, camForward, {
      maxLevel: this.cfg.planetLod?.maxLevel ?? 13,
      threshold: this.cfg.planetLod?.threshold ?? 0.7,
      maxChunks: this.cfg.planetLod?.maxChunks ?? 700,
      radius: this.nearestBody(camPos).body.R,
    });
    this.lodLevel = r.maxLevel;
    this.chunkCount = r.count;
    return r;
  }
}

function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }

export { UP, gravityAt };
