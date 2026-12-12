// 巴久兰虫洞系统（Bajoran wormhole）
// ------------------------------------------------------------------
// 正典位置：虫洞在 Bajor 星系（B'hava'el）的 Denorios 带，另一端在 7 万光年外
// Gamma 象限的 Idran 星系。工程里 bajor / idran 两个星系的数据都已存在，本模块只负责：
//   1) 把 demo 的虫洞特效摆到两端（Bajor 侧在 DS9 外侧 180 km，留出转向/看开启动画的距离）；
//   2) 开合状态机：有船靠近才打开，飞出后一段时间自动关闭；
//   3) 穿越判定与跨星系传送（带高精度相对坐标落位，不走绝对坐标）。
//
// 坐标约定：远域星系（Idran 距太阳 6e20 m）的绝对坐标 ULP ≈ 131 km，
// 任何"米级"运算都必须用「天体中心 + 相对偏移」两级减法，否则洞口与飞船会错开上百公里。
// 本模块所有位置一律存「相对某个基准天体的偏移」，渲染与判定都用 camRender / env.rel 的相对量。
import { Vector3 } from 'three';
import { BajoranWormhole } from '../effects/bajoranWormhole.js';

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

const MOUTH_R = 8000;                       // 洞口半径（m）：直径 16 km，肉眼在 Bajor 附近就能看见
const TUNNEL_R = MOUTH_R * 15 / 7.4;        // 沿 demo 比例换算
const TUNNEL_L = MOUTH_R * 300 / 7.4;
const OPEN_RANGE = 42e3;                    // 进到这个距离内才开洞（留出时间看开启动画）
const KEEP_RANGE = 90e3;                    // 离开这个距离后才开始计时关闭
const CLOSE_DELAY = 8;                      // 飞出后多少秒关闭
const MENU_RANGE = 1200e3;                  // 顶部栏出现虫洞条目的距离：很远就能识别并导航过去
const ORBIT_M = 12e6;                       // 洞口距母星中心约 12000 km（Bajor 半径 5223 km）
const DS9_GAP = 180e3;                      // DS9 与洞口的距离：留足转向与看开启动画的时间
const REARM_DIST = 60e3;                    // 刚出洞后离洞口这么远之前不再判定进洞（防引力拽回去来回穿）
const AUTO_CLOSE_S = 12;                    // 穿出后多少秒开始关合（"飞一段再关"）
const AUTO_CLOSE_DIST = OPEN_RANGE * 1.25;  // 关合时船必须已经离开这么远：关完不会马上又满足"靠近开启"
const DEPART_S = 9;                         // 出洞后自动飞离的时长（之后把控制权交还玩家）
const DEPART_SPEED = 6300;                  // 出洞飞离速度（m/s）：约 57 km，足够离开开启半径看关合动画
// 穿越演出：进洞 0.9 s 收敛到轴线 → 隧道里飞 10 s → 白光 → 从对端洞口飞出
const DIVE_S = 0.9;                         // 进洞段（横向偏移收敛到隧道轴线）
const TUNNEL_FLY_S = 10;                    // 隧道内飞行时长
const TUNNEL_END_GAP = 140;                 // 隧道末端留出的余量（m）

export class BajoranWormholeSystem {
  constructor({ scene, camera, env, controller, ships, onBanner, onEnter, onPass }) {
    this.scene = scene;
    this.camera = camera;
    this.env = env;
    this.controller = controller;
    this.ships = ships ?? [];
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
    let offA;
    if (ds9) {
      const rel = sub(ds9.pos, bajor.center);
      offA = add(rel, scale(n3(rel), DS9_GAP));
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
    let up = sub([0, 1, 0], scale(n, dot([0, 1, 0], n)));
    if (mag(up) < 0.2) up = sub([1, 0, 0], scale(n, n[0]));
    return n3(up);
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

    // ① 穿出之后：先飞一段（AUTO_CLOSE_S），并且已经飞出开启半径，就带塌缩动画关合。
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
  _passageCheck() {
    if (this.openness < 0.6) return;
    for (const s of this.sites) {
      if (this.time < (s.graceUntil ?? 0)) continue;   // 刚从这个洞口飞出来，别立刻又被吸回去
      // 刚出洞的一段距离内不判定：出洞速度衰减 + 行星引力会让船在洞口附近漂，
      // 以前会漂回盘面触发反向穿越，于是两端来回循环
      if (s.rearmDist > 0) {
        if (s.dist <= s.rearmDist) continue;
        s.rearmDist = 0;
      }
      const along = dot(s.rel, s.normal);   // 洞口相对船的法向坐标（s.rel = 洞口 - 船）
      const radial = mag(sub(s.rel, scale(s.normal, along)));
      // 不是"擦过盘面就算"，而是真正进到洞口圆盘正前方的一小片空间才吸入：
      // 这样进洞轨迹一定收敛到圆心，不会从盘边斜着切进去
      const near = Math.abs(along) < s.radius * 1.6 && radial < s.radius * 1.2;
      // 正在朝盘面靠近（允许从两侧任意方向进洞），且要有真正的迎面速度分量。
      // 注意：along 是"洞口相对船"的坐标，洞口在 +n 侧时，靠近它 = 速度沿 +n
      const vn = dot(this.env.v, s.normal);
      const vNeed = Math.max(50, mag(this.env.v) * 0.2);
      const toward = along >= 0 ? vn > vNeed : vn < -vNeed;
      if (near && toward) {
        this._enterHole(s);
        return;
      }
    }
  }

  _tunnelSpeed() {
    return (TUNNEL_L - TUNNEL_END_GAP) / TUNNEL_FLY_S;   // ≈ 32.4 km/s（隧道 324 km / 10 s）
  }

  _enterHole(from) {
    const to = this.sites.find((s) => s !== from);
    // 从当前位置平滑收到圆心：进洞段沿直线插值到 (0,0,0)，横向偏移同时归零
    const startRel = sub(this.env.rel, from.offset);
    this.transit = {
      t: 0, from, to, done: false, startRel, v0: mag(this.env.v),
    };
    this.env.autoVel = null;
    from.hole.p.exit = 0;
    from.hole.tgt.exit = 0;
    const axis = scale(from.normal, -1);
    const up = this._upFor(from.normal);
    this.controller.setAttitude(new Vector3(axis[0], axis[1], axis[2]), new Vector3(up[0], up[1], up[2]), 0);
    from.hole.enter(DIVE_S);
    this.onEnter?.(from);
  }

  _transitTick(dt) {
    const tr = this.transit;
    tr.t += dt;
    const flyEnd = DIVE_S + TUNNEL_FLY_S;
    if (!tr.done) {
      if (tr.t <= flyEnd) this._tunnelPose(tr);
      else this._emerge(tr);
    }
    if (tr.t > flyEnd + 0.9) this.transit = null;
  }

  /** 隧道内飞行：进洞段沿直线平滑收到圆心，之后沿 -normal 一路飞 10 s */
  _tunnelPose(tr) {
    const site = tr.from;
    const n = site.normal;
    let rel;
    if (tr.t < DIVE_S) {
      // smoothstep 缓入缓出：从当前点直线插值到圆心 (0,0,0)，横向偏移同时归零
      const x = clamp(tr.t / DIVE_S, 0, 1);
      const k = x * x * (3 - 2 * x);
      rel = add(site.offset, scale(tr.startRel, 1 - k));
    } else {
      const u = clamp((tr.t - DIVE_S) / TUNNEL_FLY_S, 0, 1);
      rel = add(site.offset, scale(n, -u * (TUNNEL_L - TUNNEL_END_GAP)));
    }
    const k = clamp(tr.t / DIVE_S, 0, 1);
    const speed = tr.v0 + (this._tunnelSpeed() - tr.v0) * k;
    this.env.teleportNear(site.anchor, rel, scale(n, -speed));
    const u = clamp((tr.t - DIVE_S) / TUNNEL_FLY_S, 0, 1);
    // 越接近出口，远端的那团光越亮：飞向亮处而不是飞进黑洞
    site.hole.tgt.exit = u * u * u * 1.1;
    // 船头始终朝隧道深处；缓慢滚转，让 10 秒隧道段有"绕着通道飞"的感觉
    const axis = scale(n, -1);
    const up = this._upFor(n);
    const roll = Math.sin(u * Math.PI * 1.1) * 0.42;
    this.controller.setAttitude(new Vector3(axis[0], axis[1], axis[2]), new Vector3(up[0], up[1], up[2]), roll);
  }

  _emerge(tr) {
    tr.done = true;
    const { from, to } = tr;
    from.hole.surface(0.9);        // 入口洞口恢复成盘面
    from.hole.p.exit = 0;
    from.hole.tgt.exit = 0;
    const n = to.normal;
    // 从出口圆盘圆心附近冒出来，然后顺着法线持续飞离（不让 0 档立刻刹停、也不给引力拉回去的机会）
    const rel = add(to.offset, scale(n, to.radius * 0.35));
    const speed = DEPART_SPEED;
    const vel = scale(n, speed);
    const up = this._upFor(n);

    this.env.teleportNear(to.anchor, rel, vel);
    this.controller.setAttitude(new Vector3(n[0], n[1], n[2]), new Vector3(up[0], up[1], up[2]), 0);
    this.depart = { t: 0, dir: n };

    to.hole.ignite(0.9);
    to.hole.flash(1.6);
    // 出口刚穿过：先飞出去，rearm 距离内不再判进洞（否则引力会让船漂回盘面来回穿）
    to.graceUntil = this.time + 3;
    from.graceUntil = this.time + 1;
    to.rearmDist = REARM_DIST;
    from.rearmDist = REARM_DIST;
    this.lastNear = this.time;
    // 飞一段之后再关合：保持开启 AUTO_CLOSE_S 秒，让玩家看见关闭动画
    this.autoCloseAt = this.time + AUTO_CLOSE_S;
    this.onPass?.(to);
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
    if (!this.transit) {
      if (this.flashEl && this.flashEl.style.opacity !== '0') this.flashEl.style.opacity = '0';
      return;
    }
    const t = this.transit.t;
    const flyEnd = DIVE_S + TUNNEL_FLY_S;
    // 隧道里保持干净（不压白），只在冲出洞口前后 0.5 s 压白再褪掉
    let a = 0;
    if (t > flyEnd - 0.5) a = clamp((t - (flyEnd - 0.5)) / 0.5, 0, 1);
    if (t > flyEnd) a = Math.max(0, 1 - (t - flyEnd) / 0.75);
    this._ensureFlash().style.opacity = a.toFixed(3);
  }
}
