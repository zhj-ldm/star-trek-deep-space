// 巴久兰虫洞系统（Bajoran wormhole）
// ------------------------------------------------------------------
// 正典位置：虫洞在 Bajor 星系（B'hava'el）的 Denorios 带，另一端在 7 万光年外
// Gamma 象限的 Idran 星系。工程里 bajor / idran 两个星系的数据都已存在，本模块只负责：
//   1) 把 demo 的虫洞特效摆到两端（Bajor 侧在 DS9 旁约 40 km、略高于空间站（约 +3 km））；
//   2) 开合状态机：有船靠近才打开，飞出后一段时间自动关闭；
//   3) 穿越判定与跨星系传送（带高精度相对坐标落位，不走绝对坐标）。
//
// 坐标约定：远域星系（Idran 距太阳 6e20 m）的绝对坐标 ULP ≈ 131 km，
// 任何"米级"运算都必须用「天体中心 + 相对偏移」两级减法，否则洞口与飞船会错开上百公里。
// 本模块所有位置一律存「相对某个基准天体的偏移」，渲染与判定都用 camRender / env.rel 的相对量。
import { Vector3 } from 'three';
import { BajoranWormhole } from '../effects/bajoranWormhole.js';
import { helioToGame } from '../../shared/scenario/scenario.js';

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const mag = (a) => Math.hypot(a[0], a[1], a[2]);
const n3 = (a) => { const l = mag(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

const MOUTH_R = 8000;                       // 洞口半径（m）：直径 16 km
const TUNNEL_R = MOUTH_R * 1.35;            // 通道半径：略大于洞口，从外面看是一根实实在在的管子
const TUNNEL_L = 120e3;                     // 通道长度 120 km：从洞口往母星方向伸出去的一根管子
const OPEN_RANGE = 25e3;                    // 飞到 25 km 内虫洞就打开
const KEEP_RANGE = 25e3;                    // 离开 25 km 后才开始计时关闭
const CLOSE_DELAY = 8;                      // 飞出后多少秒关闭
const MENU_RANGE = 1000e3;                  // 顶部栏出现虫洞条目的距离：进入 1000 km 内才显示
const ORBIT_M = 12e6;                       // 洞口距母星中心约 12000 km（Bajor 半径 5223 km）
const DS9_GAP = 40e3;                       // DS9 与洞口的水平距离：约 40 km，按用户手动摆放的 DS9 位置定位
const DS9_LIFT = 3e3;                       // 洞口比 DS9 略高：沿世界 +Y 抬高约 3 km（DS9 本体长约 1.5 km）
const REARM_DIST = 20e3;                    // 刚出洞后离洞口这么远之前不再判定进洞（防引力拽回去来回穿）
const AUTO_CLOSE_S = 12;                    // 穿出后多少秒开始关合（"飞一段再关"）
const AUTO_CLOSE_DIST = 25e3;               // 关合时船必须已经离开这么远（25 km 外才关）
const DEPART_S = 9;                         // 出洞后自动飞离的时长（之后把控制权交还玩家）
const DEPART_SPEED = 6300;                  // 出洞飞离速度（m/s）：约 57 km，足够离开 50 km 看关合动画
// 通道内飞行：真的把船当实体推进通道（位置由正常飞行物理积分，不是每帧瞬移）
const TRANSIT_S = 10;                       // 管道内固定飞 10 秒，然后自动飞出
const TUNNEL_END_GAP = 500;                 // 飞到管尾前多少米触发跨星系（m）
const TUBE_SPEED = TUNNEL_L / TRANSIT_S;    // 通道内速度（m/s）：120 km / 10 s = 12 km/s
const CAPTURE_RANGE = 16e3;                 // 盘面前后这么近以内开始"捕获"（进入扇形入口即自动拖入管道）
const CAPTURE_ALIGN = 0.9;                  // 横向收敛速率（1/s）
const FLASH_DUR = 0.9;                      // 跨星系白光过场时长（s）

export class BajoranWormholeSystem {
  constructor({ scene, camera, env, controller, ships, ds9Def, onBanner, onEnter, onPass }) {
    this.scene = scene;
    this.camera = camera;
    this.env = env;
    this.controller = controller;
    this.ships = ships ?? [];
    this.ds9Def = ds9Def ?? null;   // 玩家选 DS9 开局时 DS9 不在 aiShips 里，用场景定义兜底定位虫洞
    this.onBanner = onBanner;
    this.onEnter = onEnter;     // 钻进洞口（自动驾驶在这里交还）
    this.onPass = onPass;       // 已抵达另一端
    this.time = 0;
    this.state = 'closed';      // closed | open
    this.lastNear = -Infinity;
    this.autoCloseAt = 0;       // 穿出后自动关合的时刻（<=0 表示不计时）
    this.transit = null;
    this.depart = null;         // 出洞后的自动飞离段（避免刚出洞就被 0 档刹停、被引力拽回洞口）
    this.flashEl = null;
    this.nearest = null;
    this.nearestDist = Infinity;
    this.sites = [];
    this.ready = this._buildSites();
  }

  // ---------------------------------------------------------------- 建造
  _buildSites() {
    const env = this.env;
    const bajor = env.bodies.find((b) => b.key === 'gx:bajor:bajor');
    const newBajor = env.bodies.find((b) => b.key === 'gx:idran:new-bajor');
    if (!bajor || !newBajor) return false;

    // Bajor 侧：以 DS9 为锚，洞口摆在 DS9 之外 DS9_GAP 处；没有 DS9 实体时退回固定方位
    const ds9 = this.ships.find((s) => s.id === 'ds9-bajor');
    let ds9Pos = ds9?.pos ?? null;
    if (!ds9Pos && this.ds9Def?.fixed && !this.ds9Def.fixed.bodyKey && this.ds9Def.fixed.position_helio_m) {
      ds9Pos = helioToGame(this.ds9Def.fixed.position_helio_m);
    }
    let offA;
    if (ds9Pos) {
      const rel = sub(ds9Pos, bajor.center);
      offA = add(add(rel, scale(n3(rel), DS9_GAP)), [0, DS9_LIFT, 0]);
    } else {
      offA = scale(n3([0.42, 0.16, -0.89]), ORBIT_M);
    }
    const siteA = this._makeSite('bajor', '巴久兰虫洞 · Bajor', bajor, offA);

    // Idran 侧：Gamma 象限的对端洞口，摆在 New Bajor 附近（同样 12000 km）
    const dirB = n3([-0.62, 0.24, 0.75]);
    const siteB = this._makeSite('idran', '巴久兰虫洞 · Idran', newBajor, scale(dirB, ORBIT_M));

    this.sites = [siteA, siteB];
    return true;
  }

  _makeSite(key, label, anchor, offset) {
    const radial = n3(offset);
    const site = {
      key,
      label,
      anchor,
      offset,
      normal: this._faceNormal(radial),
      radius: MOUTH_R,
      hole: null,
      group: null,
      prevAlong: null,
      dist: Infinity,
      rel: [0, 0, 0],
      rearmDist: 0,       // >0 表示"刚从这个洞口出来"，这个距离内不再判进洞
    };
    const hole = new BajoranWormhole({
      radius: MOUTH_R,
      tunnelRadius: TUNNEL_R,
      tunnelLength: TUNNEL_L,
      layers: 5,
      scrollSpeed: 26,
      smoothing: 8,
      // 盘面法线 = 本地 +Z：倾角交给外层 quaternion，玩法判定面与视觉面严格一致
      tiltX: 0,
      tiltY: 0,
    });
    hole.group.quaternion.setFromUnitVectors(
      new Vector3(0, 0, 1),
      new Vector3(site.normal[0], site.normal[1], site.normal[2]),
    );
    hole.group.visible = false;
    site.hole = hole;
    site.group = hole.group;
    this.scene.add(hole.group);
    return site;
  }

  /** 盘面朝向：径向为主、切向与世界上方各垫一点，从母星方向看是个漂亮的斜椭圆 */
  _faceNormal(radial) {
    const up = [0, 1, 0];
    let t = cross(radial, up);
    if (mag(t) < 0.15) t = cross(radial, [1, 0, 0]);
    t = n3(t);
    return n3(add(add(scale(radial, 0.55), scale(t, 0.62)), scale(up, 0.55)));
  }

  /** 与洞口法线垂直、尽量贴着世界上方的 up 向量 */
  _upFor(n) {
    // 飞船头部朝向：直接用世界 +Y，让碟盘水平（前进轴几乎水平时最自然）。
    // 若前进轴接近竖直，退化用 +Z，避免与 forward 共线导致姿态抖动。
    if (Math.abs(n[1]) > 0.95) return n3([0, 0, 1]);
    return n3([0, 1, 0]);
  }

  // ---------------------------------------------------------------- 查询（供顶部栏）
  /** 最近的洞口（顶部栏 / 自动驾驶都用它） */
  primarySite() {
    return this.ready ? this.nearest : null;
  }

  menuState() {
    if (!this.ready) return null;
    return {
      visible: this.nearestDist < MENU_RANGE,
      dist: this.nearestDist,
      open: this.openness > 0.55,
      label: this.nearest?.label ?? '虫洞',
    };
  }

  get openness() {
    return this.sites[0]?.hole.p.open ?? 0;
  }

  // ---------------------------------------------------------------- 每帧
  update(dt, camRender, camera) {
    if (!this.ready) return;
    this.time += dt;

    for (const s of this.sites) {
      // 洞口相对"相机锚点"的偏移：两级减法（相机锚点 = env.relBase 的中心）
      const ox = s.anchor.center[0] - camRender.ax + s.offset[0];
      const oy = s.anchor.center[1] - camRender.ay + s.offset[1];
      const oz = s.anchor.center[2] - camRender.az + s.offset[2];
      const rx = ox - camRender.x;
      const ry = oy - camRender.y;
      const rz = oz - camRender.z;
      const distCam = Math.hypot(rx, ry, rz);
      s.group.visible = distCam < 3e8;      // 相机 far = 1e9，超出就没必要画
      if (s.group.visible) {
        s.group.position.set(rx, ry, rz);
        s.hole.update(dt, camera);
      }
      // 船相对洞口（船也是相对同一个锚点存的）
      s.rel = [ox - camRender.sx, oy - camRender.sy, oz - camRender.sz];
      s.dist = mag(s.rel);
    }

    // 最近洞口
    this.nearest = this.sites[0].dist <= this.sites[1].dist ? this.sites[0] : this.sites[1];
    this.nearestDist = this.nearest.dist;

    if (!this.transit) {
      this._passageCheck(dt);
      this._openClose();
    } else {
      this._transitTick(dt);
    }
    this._departTick(dt);
    this._flashTick();
  }

  // ---------------------------------------------------------------- 出洞飞离
  /** 穿出后沿出口法线继续飞 DEPART_S 秒，随后把速度交还飞行物理（0 档会平稳停住） */
  _departTick(dt) {
    const d = this.depart;
    if (!d) return;
    d.t += dt;
    if (d.t < DEPART_S) {
      this.env.autoVel = scale(d.dir, DEPART_SPEED);
    } else {
      this.env.autoVel = null;
      this.depart = null;
    }
  }

  // ---------------------------------------------------------------- 开合状态机
  _openClose() {
    const near = this.nearestDist;
    const closeNow = () => {
      for (const s of this.sites) s.hole.collapse(1.8);
      this.state = 'closed';
      this.autoCloseAt = 0;
      this.onBanner?.('巴久兰虫洞 · 已关闭');
    };

    // ① 穿出之后：飞到 50 km 之外且过了 AUTO_CLOSE_S 就带塌缩动画关合。
    //    关合点必须在 OPEN_RANGE 之外，否则关完的下一帧又会被"靠近即开启"重新点亮
    if (this.state === 'open' && this.autoCloseAt > 0
      && this.time > this.autoCloseAt && near > AUTO_CLOSE_DIST) {
      closeNow();
      return;
    }

    if (near < OPEN_RANGE) {
      if (this.state !== 'open') {
        for (const s of this.sites) { s.hole.ignite(1.6); s.hole.flash(1.2); }
        this.state = 'open';
        this.autoCloseAt = 0;             // 重新靠近开启：取消上一次的"穿出后自动关合"
        this.onBanner?.(this.nearest.key === 'bajor'
          ? '巴久兰虫洞 · 已开启'
          : '巴久兰虫洞 · Idran 端已开启');
      }
      this.lastNear = this.time;
    } else if (this.state === 'open' && near > KEEP_RANGE && this.time - this.lastNear > CLOSE_DELAY) {
      // ② 平时：远离超过 KEEP_RANGE 且静置 CLOSE_DELAY 秒才关
      closeNow();
    }
  }

  // ---------------------------------------------------------------- 穿越
  /**
   * 捕获判定：只要船进入任意一端洞口的"扇形入口区域"（盘面范围内、盘面前后一段距离内，
   * 正面背面都算）就自动捕获，不再要求必须正对盘心冲。
   * 捕获后由 _enterHole 负责：把机头摆正、横向拉到洞口中心轴上，再从洞口正中飞进去。
   */
  _passageCheck() {
    if (this.openness < 0.6) return;
    for (const s of this.sites) {
      if (this.time < (s.graceUntil ?? 0)) continue;   // 刚从这个洞口飞出来，短时间内不判定，避免来回穿
      // 刚出洞、还在 rearm 距离内：不判定。等船真正飞离（>rearmDist）后才恢复接受捕获。
      if (s.rearmDist > 0) {
        if (s.dist <= s.rearmDist) continue;
        s.rearmDist = 0;
      }
      const along = dot(s.rel, s.normal);   // 洞口相对船的法向坐标
      const radial = mag(sub(s.rel, scale(s.normal, along)));
      // 扇形入口：横向落在盘面内（略放宽），纵向在盘面前后 CAPTURE_RANGE 内
      const inDisc = radial < s.radius * 1.05;
      const close = Math.abs(along) < CAPTURE_RANGE;
      if (inDisc && close) {
        // s.rel = 洞口 − 船；along = dot(s.rel, n)。
        // 船在 +n 侧 ⇔ along < 0；船在 -n 侧 ⇔ along > 0。side 表示"船在哪一侧"。
        this._enterHole(s, along > 0 ? -1 : 1);
        return;
      }
    }
  }

  _tunnelSpeed() {
    return TUBE_SPEED;   // 通道内恒速（m/s）
  }

  /** 通道内飞行中（此时视角/操控被锁定，不能拖动缩放） */
  get inTransit() { return !!this.transit; }

  /** 是否已经真正进了管子（approach 阶段还不算，视角仍可自由转动） */
  get inTube() { return this.transit?.phase === 'tube'; }

  /**
   * 捕获进洞：船已经对准洞口并正在朝它飞。这里只做两件事：
   *   1) 把飞行方向锁成"沿洞口法线正对盘心"，并给一个朝洞口中心线的横向收敛，
   *      保证船是从**打开的虫洞口正中**穿进去，而不是从侧面擦过管道；
   *   2) 把推进交给物理（env.autoVel），位置由正常飞行积分，而不是每帧瞬移。
   * 通道是一根实实在在的几何管子（120 km 长），船从洞口盘面中心穿进去，
   * 沿轴线一路飞到管子另一端，才跨星系落到对端洞口。
   * @param {number} side +1 = 船从正面（+normal 侧）进，-1 = 从背面进。
   *        通道轴永远指向"船所在一面的反面"，即船顺着自己前进方向钻进管子。
   */
  _enterHole(from, side = 1) {
    const to = this.sites.find((s) => s !== from);
    // 通道轴：从入口盘面指向通道深处（船所在一面的反方向）
    const axis = scale(from.normal, -side);
    this.transit = {
      phase: 'approach',   // approach → tube
      from, to, axis, side,
      along: 0,            // 相对洞口盘面的轴坐标（负=还在盘面前，正=已越过盘面）
      t: 0,
      tubeT: null,         // 越过盘面的时刻（进入管道计时起点）
      approachT: 0,        // 摆正/拉入阶段用时
      speed: TUBE_SPEED,
    };
    this.env.autoVel = null;
    this.env.warpActive = false;
    this.env.lockRelBase = true;   // 通道内固定基准天体，避免中途切换导致相对坐标镜像/跳跃
    from.hole.p.exit = 0;
    from.hole.tgt.exit = 0;
    // 管道几何从洞口沿「本地 -Z = -法线」伸出；通道轴是 -side·normal。
    // 正面进（side=+1）方向一致；背面进（side=-1）时必须把管道组绕本地 Y 翻转 180°，
    // 否则船朝管子的反方向飞 —— 表现为"直接飞出洞、管道留在船身后"。
    from.hole.tunnel.rotation.y = side > 0 ? 0 : Math.PI;
    // 捕获阶段：管道先不显示，等船真的飞进洞口中心那一刻再点亮
    from.hole.jump({ tunnel: 0, dive: 0 });
    this.onEnter?.(from);
  }

  /**
   * 通道飞行，两段式，全程自动：
   *  phase=approach：船已进入洞口扇形区域。平滑把机头摆正到通道轴、把横向位置拉到洞口中心轴上，
   *                  并以通道速度推进。此时视角仍可自由转动（还没进管子）。
   *  phase=tube    ：船越过入口盘面、真正进了管子。点亮管道，锁定视角与机头，
   *                  沿轴正着飞满 TRANSIT_S 秒，然后从对端洞口穿出。
   */
  _transitTick(dt) {
    const tr = this.transit;
    tr.t += dt;
    const env = this.env;
    const from = tr.from;

    // 洞口中心相对物理基准天体的偏移
    const base = env.relBase.center;
    const anchor = from.anchor.center;
    const holeRel = [
      from.offset[0] + (anchor[0] - base[0]),
      from.offset[1] + (anchor[1] - base[1]),
      from.offset[2] + (anchor[2] - base[2]),
    ];
    const relFromHole = sub(env.rel, holeRel);        // 船相对洞口中心
    const along = dot(relFromHole, tr.axis);          // 沿通道轴坐标（<0 在盘面前）
    const perp = sub(relFromHole, scale(tr.axis, along));
    const up = this._upFor(from.normal);

    if (tr.phase === 'approach') {
      // 横向：平滑收敛到洞口中心轴（指数收敛，稳、不甩）
      const k = Math.exp(-CAPTURE_ALIGN * dt);
      const newPerp = scale(perp, k);
      const delta = sub(newPerp, perp);
      env.rel = add(env.rel, delta);
      env._p = add(env.relBase.center, env.rel);
      env.controller.position.set(env._p[0], env._p[1], env._p[2]);

      // 机头摆正到通道轴，同时保持推进（自动把飞船拖向洞口正中）
      env.autoVel = scale(tr.axis, tr.speed);
      this.controller.setAttitude(
        new Vector3(tr.axis[0], tr.axis[1], tr.axis[2]),
        new Vector3(up[0], up[1], up[2]),
        0,
      );
      tr.along = along;
      // 越过盘面 → 进入管道：点亮管道，开始 10 秒计时
      if (along > 0) {
        tr.phase = 'tube';
        tr.tubeT = tr.t;
        from.hole.jump('tunnel', 1);
      }
      return;
    }

    // phase === 'tube'：管子内
    tr.along = along;
    // 横向继续死锁在轴线（保证从管子正中穿过，不会蹭壁）
    if (mag(perp) > 1e-6) {
      env.rel = sub(env.rel, perp);
      env._p = add(env.relBase.center, env.rel);
      env.controller.position.set(env._p[0], env._p[1], env._p[2]);
    }
    env.autoVel = scale(tr.axis, tr.speed);
    this.controller.setAttitude(
      new Vector3(tr.axis[0], tr.axis[1], tr.axis[2]),
      new Vector3(up[0], up[1], up[2]),
      0,
    );
    // 越接近尽头，前方出口辉光越亮（"飞向亮处"）
    const u = clamp(tr.along / Math.max(TUNNEL_L - TUNNEL_END_GAP, 1), 0, 1);
    from.hole.tgt.exit = u * u * u * 1.2;

    // 管子里飞满 10 秒 → 从对端洞口穿出
    if (tr.t - tr.tubeT >= TRANSIT_S) this._emerge(tr);
  }

  _emerge(tr) {
    const { from, to } = tr;
    // 穿出那一刻：入口管道立刻隐藏（不再来回闪那根管子），盘面立即恢复
    from.hole.jump({ tunnel: 0, dive: 0 });
    from.hole.tunnel.rotation.y = 0;   // 复位管道朝向，避免下一次从另一面进洞时方向相反
    from.hole.p.exit = 0;
    from.hole.tgt.exit = 0;
    // 出口端同样保证管道是隐藏的：船是从"洞口盘面"里飞出来的，从外面看不到管子
    to.hole.jump({ tunnel: 0, dive: 0 });
    to.hole.p.exit = 0;
    to.hole.tgt.exit = 0;
    const n = to.normal;
    // 从对端洞口冒出：与入口同侧规则——从正面进就从对端正面出来，从背面进就从背面出来。
    // 落点放在盘面**外侧**（远离天体那一侧），相机在外面看到的是虫洞口盘面本身，
    // 而不是从管道内部看出去的隧道涡流。
    const s = tr.side ?? 1;
    const outDir = scale(n, s);                        // 出洞前进方向（朝外）
    const rel = add(to.offset, scale(outDir, to.radius * 0.35));
    const speed = DEPART_SPEED;
    const vel = scale(outDir, speed);
    const up = this._upFor(n);

    this.env.teleportNear(to.anchor, rel, vel);
    this.env.lockRelBase = false;   // 穿出后交还物理层，恢复正常的基准天体自适应
    this.controller.setAttitude(new Vector3(outDir[0], outDir[1], outDir[2]), new Vector3(up[0], up[1], up[2]), 0);
    this.depart = { t: 0, dir: outDir };

    to.hole.ignite(0.9);
    to.hole.flash(1.6);
    // 出口刚穿过：先飞出去，rearm 距离内不再判进洞（否则引力会让船漂回盘面来回穿）
    to.graceUntil = this.time + 3;
    from.graceUntil = this.time + 1;
    to.rearmDist = REARM_DIST;
    from.rearmDist = REARM_DIST;
    this.lastNear = this.time;
    // 穿出瞬间的白光过场
    this.flash = { t: 0 };
    // 飞一段之后再关合：保持开启 AUTO_CLOSE_S 秒，让玩家看见关闭动画
    this.autoCloseAt = this.time + AUTO_CLOSE_S;
    this.onPass?.(to);
    // 通道飞行结束：交还控制权（此后由正常飞行物理接管）
    this.transit = null;
  }

  // ---------------------------------------------------------------- 白光过场
  _ensureFlash() {
    if (this.flashEl) return this.flashEl;
    let el = document.getElementById('wormhole-flash');
    if (!el) {
      el = document.createElement('div');
      el.id = 'wormhole-flash';
      el.style.cssText = 'position:fixed;inset:0;pointer-events:none;opacity:0;z-index:40;'
        + 'background:radial-gradient(circle at 50% 50%,#f4f9ff 0%,#a8caff 34%,'
        + 'rgba(64,124,255,0.35) 62%,rgba(0,0,0,0) 82%);mix-blend-mode:screen;';
      document.body.appendChild(el);
    }
    this.flashEl = el;
    return el;
  }

  _flashTick() {
    const fl = this.flash;
    if (!fl) {
      if (this.flashEl && this.flashEl.style.opacity !== '0') this.flashEl.style.opacity = '0';
      return;
    }
    fl.t += 1 / 60;   // 只做视觉衰减，帧率差异对 0.9 s 的过场无感
    // 前 0.25 s 迅速压白，之后平滑褪掉
    const a = fl.t < 0.25 ? clamp(fl.t / 0.25, 0, 1) : clamp(1 - (fl.t - 0.25) / (FLASH_DUR - 0.25), 0, 1);
    this._ensureFlash().style.opacity = a.toFixed(3);
    if (fl.t >= FLASH_DUR) this.flash = null;
  }
}
