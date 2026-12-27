// 武器特效共用件：辉光贴图 / 火花群 / 护盾 / 相位汇聚球
import {
  Group, Mesh, SphereGeometry, MeshBasicMaterial, AdditiveBlending, DoubleSide,
  Sprite, SpriteMaterial, CanvasTexture, SRGBColorSpace, Vector3, Vector4, Color,
  RepeatWrapping,
} from 'three';
import { NodeMaterial } from 'three/webgpu';
import {
  Fn, uniform, positionGeometry, positionLocal, normalWorld, positionWorld, cameraPosition,
  vec3, vec4, float, mix, clamp, dot, normalize, length, distance, exp, pow,
  floor, fract, max, smoothstep, abs, fwidth, sqrt, select, sin,
} from 'three/tsl';

/** 径向辉光贴图 */
export function radialTexture(stops, size = 128) {
  const cv = document.createElement('canvas');
  cv.width = cv.height = size;
  const ctx = cv.getContext('2d');
  const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  for (const [p, c] of stops) g.addColorStop(p, c);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  const t = new CanvasTexture(cv);
  t.colorSpace = SRGBColorSpace;
  return t;
}

/** 护盾六边形网格贴图（透明底 + 细线） */
export function hexTexture() {
  const w = 256, h = 128;
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  const ctx = cv.getContext('2d');
  ctx.clearRect(0, 0, w, h);
  ctx.strokeStyle = 'rgba(190, 230, 255, 0.55)';
  ctx.lineWidth = 0.8;
  const R = 7;
  const dx = R * 1.5;
  const dy = R * Math.sqrt(3);
  for (let col = -1; col * dx < w + dx; col++) {
    for (let row = -1; row * dy < h + dy; row++) {
      const cx = col * dx;
      const cy = row * dy + (col % 2 ? dy / 2 : 0);
      ctx.beginPath();
      for (let i = 0; i < 6; i++) {
        const a = Math.PI / 3 * i + Math.PI / 6;
        const x = cx + Math.cos(a) * R;
        const y = cy + Math.sin(a) * R;
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.stroke();
    }
  }
  const t = new CanvasTexture(cv);
  t.colorSpace = SRGBColorSpace;
  t.wrapS = t.wrapT = RepeatWrapping;
  t.repeat.set(5, 3);
  return t;
}

/**
 * 火花群：参考实现用 THREE.Points，WebGPU 没有点精灵，这里换成等量 Sprite。
 * 行为保持一致：出生在同一点、速度随机、每帧阻尼衰减、超过寿命后隐藏。
 */
export class SparkSwarm extends Group {
  constructor({ count, size, texture, color, blending = AdditiveBlending }) {
    super();
    this.material = new SpriteMaterial({
      map: texture, color, blending, transparent: true,
      depthWrite: false, opacity: 0,
    });
    this.size = size;
    this.life = new Float32Array(count).fill(-1);
    this.vel = [];
    this.sprites = [];
    for (let i = 0; i < count; i++) {
      const s = new Sprite(this.material);
      s.visible = false;
      s.scale.setScalar(size);
      this.add(s);
      this.sprites.push(s);
      this.vel.push(new Vector3());
    }
  }

  /** 全部火花从 origin 出生；makeVelocity(i) 返回速度 */
  spawn(origin, makeVelocity, lifeSpread) {
    for (let i = 0; i < this.sprites.length; i++) {
      this.life[i] = Math.random() * lifeSpread;
      this.vel[i].copy(makeVelocity(i));
      this.sprites[i].position.copy(origin);
      this.sprites[i].visible = true;
    }
  }

  hideAll() {
    this.life.fill(-1);
    for (const s of this.sprites) s.visible = false;
  }

  /** 整体平移仍在飞行中的火花：场景坐标是「锚点相对 − 相机偏移」，
   *  相机一动（飞行/拖动视角）或命中点移动时，火花也必须跟着补偿，否则会留在原地。*/
  shiftLive(dx, dy, dz) {
    for (let i = 0; i < this.sprites.length; i++) {
      if (this.life[i] < 0) continue;
      const p = this.sprites[i].position;
      p.x += dx; p.y += dy; p.z += dz;
    }
  }

  update(dt, maxLife, damping) {
    for (let i = 0; i < this.sprites.length; i++) {
      if (this.life[i] < 0) continue;
      this.life[i] += dt;
      const s = this.sprites[i];
      s.position.addScaledVector(this.vel[i], dt);
      this.vel[i].multiplyScalar(damping);
      if (this.life[i] > maxLife) {
        this.life[i] = -1;
        s.visible = false;
      }
    }
  }
}

// ============================================================
//  护盾颗粒层：按 /Users/zhj/Desktop/临时文件/WebGPU护盾/shield.wgsl
//  的逻辑 1:1 移植到 TSL（哈希点阵颗粒 / 局部圆帽 / 尘云 / 鼓包）。
//  亮斑的角半径固定，与护盾尺寸无关 → 打在椭圆空间站上也是标准圆形。
// ============================================================

const shieldHash13 = Fn(([p0]) => {
  const p1 = fract(p0.mul(0.1031));
  const p2 = p1.add(dot(p1, vec3(p1.y, p1.z, p1.x).add(33.33)));
  return fract(p2.x.add(p2.y).mul(p2.z));
});

const shieldHash33 = Fn(([p0]) => {
  const hx = dot(p0, vec3(127.1, 311.7, 74.7));
  const hy = dot(p0, vec3(269.5, 183.3, 246.1));
  const hz = dot(p0, vec3(113.5, 271.9, 124.6));
  return fract(sin(vec3(hx, hy, hz)).mul(43758.5453));
});

/** 三维抖动点阵：每个小立方体里一颗随机颗粒，取最近一颗的距离 */
const shieldGrain = Fn(([q, r]) => {
  const gi = floor(q);
  const gf = fract(q);
  const md = float(9.0).toVar();
  const hb = vec3(0, 0, 0).toVar();
  for (let x = -1; x <= 1; x++) {
    for (let y = -1; y <= 1; y++) {
      for (let z = -1; z <= 1; z++) {
        const o = vec3(x, y, z);
        const h = shieldHash33(gi.add(o));
        const c = o.add(h).sub(gf);
        const dd = dot(c, c);
        const closer = dd.lessThan(md);
        md.assign(select(closer, dd, md));
        hb.assign(select(closer, h, hb));
      }
    }
  }
  const dist = sqrt(md);
  const aa = fwidth(dist).mul(1.2).add(1e-4);
  const soft = exp(dist.mul(dist).div(r.mul(r).mul(0.55)).negate());
  const core = float(1.0).sub(smoothstep(float(0.0), r.mul(0.30).add(aa), dist));
  const dotV = soft.add(core.mul(0.30));
  const dust = exp(dist.mul(dist).div(r.mul(r).mul(6.0)).negate());
  return dotV.mul(hb.x.mul(0.40).add(0.80)).add(dust.mul(0.05));
});

let _shieldBubbleGeo = null;
function shieldBubbleGeometry() {
  if (!_shieldBubbleGeo) _shieldBubbleGeo = new SphereGeometry(1, 96, 64);
  return _shieldBubbleGeo;
}

const SHIELD_MAX_SPOTS = 6;      // 同时保留的受击亮斑数（多舰从不同方向命中时各亮各的，不再共用一个点来回跳）
const SHIELD_BEAM_FADE_S = 0.18; // 光束停止命中后的淡出时间（按秒衰减，不受帧率影响）
const _shieldP = new Vector3();
const _shieldDir = new Vector3();

// 颗粒护盾材质全舰队共享一个（原先每艘舰第一次挨打时各自 new 一个 NodeMaterial，
// 节点 cacheKey 含节点实例 id → 每艘新挨打的舰都要同步编译一遍这个大着色器，
// 战斗中每隔一会儿就出现 30~50ms 卡顿）。每艘舰的 time/base/亮斑状态存在
// bubble.userData.__shieldBubble 里，渲染前由 onObjectUpdate 写入共享 uniform。
let _shieldBubbleMat = null;

function makeShieldBubble() {
  if (_shieldBubbleMat) return _shieldBubbleMat;

  const uTime = uniform(0);
  const uBase = uniform(0);
  const uColA = uniform(new Color(0.18, 0.46, 1.0));   // 远处：淡蓝
  const uColB = uniform(new Color(0.55, 0.82, 1.0));   // 命中：更白
  // 每个亮斑一个 vec4 uniform：xyz = 单位球上的命中方向，w = 当前亮度
  const uH = [];
  for (let i = 0; i < SHIELD_MAX_SPOTS; i++) uH.push(uniform(new Vector4(0, 1, 0, 0)));
  const px = float(3.0);

  const mat = new NodeMaterial();
  mat.transparent = true;
  mat.blending = AdditiveBlending;
  mat.depthWrite = false;
  mat.depthTest = true;
  mat.side = DoubleSide;

  // 撞击鼓包：各处亮斑在命中点附近沿法线微微鼓起（按亮度叠加）
  mat.positionNode = Fn(() => {
    const bulge = float(0).toVar();
    for (let i = 0; i < SHIELD_MAX_SPOTS; i++) {
      const h = uH[i];
      const d = distance(positionGeometry, h.xyz);
      bulge.addAssign(exp(d.mul(d).mul(-2.0)).mul(h.w));
    }
    return positionGeometry.add(normalize(positionGeometry).mul(bulge.mul(0.035)));
  })();

  mat.colorNode = Fn(() => {
    const n = normalize(normalWorld);
    const v = normalize(cameraPosition.sub(positionWorld));
    const ndv = abs(dot(n, v));
    const fres = pow(float(1.0).sub(ndv), 2.0);

    // 颗粒尺寸按像素反算：护盾多大、镜头多近，颗粒屏幕大小都不变
    const worldPerPx = max(length(fwidth(positionLocal)), float(1e-5));
    const cellW = worldPerPx.mul(px);
    const g = shieldGrain(positionLocal.div(cellW), float(0.50));

    // 大尺度尘云，让亮斑浓淡不均
    const clouds = clamp(
      shieldGrain(positionLocal.div(cellW.mul(26.0)), float(0.95)),
      float(0.0), float(1.6),
    );

    const a = float(0).toVar();
    const hot = float(0).toVar();
    for (let i = 0; i < SHIELD_MAX_SPOTS; i++) {
      const h = uH[i];
      const fl = h.w;
      // 到命中点的球面距离（单位球，比例固定）
      const dn = clamp(distance(positionLocal, h.xyz), float(0.0), float(2.0));
      const fq = floor(uTime.mul(22.0).add(shieldHash13(h.xyz.mul(7.3)).mul(9.0)));
      const twinkle = float(0.75).add(
        float(0.40).mul(shieldHash13(vec3(fq, float(3.7), float(1.1)))),
      );
      // 受击区：角半径固定，保证是"一片圆斑"而不是大半个护盾；
      // 整体亮度调低，避免护盾命中时过曝刺眼（比原来略大一点点）
      const cap = exp(dn.mul(dn).mul(-11.5));
      const edge = float(1.0).sub(smoothstep(float(0.05), float(0.33), dn));
      const fall = cap.mul(edge).mul(float(0.34).add(clouds.mul(0.72)));
      a.addAssign(fl.mul(g).mul(fall).mul(0.68).mul(twinkle));
      a.addAssign(fl.mul(pow(cap, float(2.4))).mul(0.16).mul(twinkle));
      hot.addAssign(fl.mul(clamp(cap.mul(1.0).sub(0.30), float(0.0), float(1.0))));
    }
    a.addAssign(uBase.mul(fres.mul(0.75).add(0.25)).mul(0.5));
    a.mulAssign(mix(float(0.45), float(1.0), smoothstep(float(0.0), float(0.30), ndv)));

    return vec4(mix(uColA, uColB, clamp(hot, float(0.0), float(1.0))).mul(a), float(1.0));
  })();

  uTime.onObjectUpdate((frame) => {
    const st = frame?.object?.userData?.__shieldBubble;
    if (!st) return;
    uTime.value = st.time;
    uBase.value = st.base;
    for (let i = 0; i < SHIELD_MAX_SPOTS; i++) uH[i].value.copy(st.spots[i]);
  });

  _shieldBubbleMat = { mat, u: { uH, uTime, uBase, uColA, uColB } };
  return _shieldBubbleMat;
}

/** 护盾：平时不可见，被击中时只在命中一侧出现原版颗粒圆斑（可同时显示多处弹着点） */
let _shieldShellGeo = null;
function _shellGeo() {
  if (!_shieldShellGeo) _shieldShellGeo = new SphereGeometry(1, 48, 32);
  return _shieldShellGeo;
}
const _shellMats = new Map();
function _shellMaterial(color) {
  const key = String(color ?? '');
  let m = _shellMats.get(key);
  if (!m) {
    m = new MeshBasicMaterial({
      map: hexTexture(),
      color: new Color(color),
      transparent: true,
      opacity: 0,
      blending: AdditiveBlending,
      depthWrite: false,
      side: DoubleSide,
    });
    _shellMats.set(key, m);
  }
  return m;
}

export class ShieldEffect extends Group {
  constructor({ radius = [200, 100, 300], color = '#4d8dff', base = 0.0 } = {}) {
    super();
    this.base = base;
    this.flash = 0;
    this.time = 0;
    this.radius = radius.slice();
    // 护盾被击破后置 true：不再接受新的受击亮斑，直到整艘舰重建新的 ShieldEffect
    this.down = false;

    // 每个亮斑槽位：dir 单位球方向；t 一次性命中后的衰减计时；beamEnv 光束持续命中包络
    this.spots = [];
    for (let i = 0; i < SHIELD_MAX_SPOTS; i++) {
      this.spots.push({
        dir: new Vector3(0, 1, 0),
        used: false,
        t: 99,
        strength: 1,
        flash: 0,
        beamEnv: 0,
        beamStrength: 1,
        beamSeen: false,
      });
    }

    // 旧六边形壳保留对象但不再参与显示（原版没有整圈亮）
    // 几何/贴图/同色材质全舰队共享：大舰队每舰一份独立 48×32 球 + 256×128 画布贴图纯属浪费
    this.shell = new Mesh(_shellGeo(), _shellMaterial(color));
    this.shell.scale.set(radius[0], radius[1], radius[2]);
    this.shell.renderOrder = 8;
    this.shell.visible = false;
    this.add(this.shell);

    // 颗粒护盾材质较重：第一次被击中时才创建，舰队里没挨打的船不付这份开销
    this.bubble = null;
    this.bubbleU = null;

    this._t = 99;
    this._strength = 1;
  }

  /** 命中点 → 单位球方向（按椭球半径缩放）：亮斑边界就是护盾表面上的圆，整圆正好包住飞船 */
  _dirOf(worldPoint) {
    this.updateWorldMatrix(true, false);
    const p = this.worldToLocal(_shieldP.copy(worldPoint));
    const r = this.radius;
    const d = _shieldDir.set(
      p.x / Math.max(1e-6, r[0]),
      p.y / Math.max(1e-6, r[1]),
      p.z / Math.max(1e-6, r[2]),
    );
    if (d.lengthSq() < 1e-9) d.set(0, 1, 0);
    else d.normalize();
    return _shieldDir;
  }

  _ensureBubble() {
    if (this.bubble) return;
    const b = makeShieldBubble();
    const spots = [];
    for (let i = 0; i < SHIELD_MAX_SPOTS; i++) spots.push(new Vector4(0, 1, 0, 0));
    this.bubbleState = { time: 0, base: this.base, spots };
    this.bubbleU = b.u;
    this.bubble = new Mesh(shieldBubbleGeometry(), b.mat);
    this.bubble.userData.__shieldBubble = this.bubbleState;
    // 特效就长在这层护盾椭球上：与 ship.json 的护盾同尺寸，包住飞船
    this.bubble.scale.set(this.radius[0], this.radius[1], this.radius[2]);
    this.bubble.renderOrder = 9;
    this.bubble.visible = false;
    this.add(this.bubble);
  }

  /** 选亮斑槽位：同一方向复用（持续命中不跳槽），否则占空闲槽，最后替换最弱的非光束槽 */
  _pickSpot(dir) {
    const spots = this.spots;
    let near = -1;
    let nearDot = 0.94;
    let free = -1;
    let freeScore = Infinity;
    let weak = -1;
    let weakScore = Infinity;
    let weakest = 0;
    let weakestScore = Infinity;
    for (let i = 0; i < spots.length; i++) {
      const sp = spots[i];
      const score = Math.max(sp.flash, sp.beamEnv);
      if (sp.used) {
        const dd = sp.dir.dot(dir);
        if (dd > nearDot) { nearDot = dd; near = i; }
      }
      if (!sp.used || (sp.t >= 1.5 && sp.beamEnv <= 0)) {
        if (score < freeScore) { freeScore = score; free = i; }
        continue;
      }
      if (score < weakestScore) { weakestScore = score; weakest = i; }
      if (sp.beamEnv > 0) continue;          // 优先不动持续照射中的亮斑
      if (score < weakScore) { weakScore = score; weak = i; }
    }
    if (near >= 0) return spots[near];
    if (free >= 0) return spots[free];
    if (weak >= 0) return spots[weak];
    return spots[weakest];
  }

  /** 立刻清掉所有受击亮斑并隐藏护盾受击层（不改护盾本身的 base/几何） */
  clearSpots() {
    for (const sp of this.spots) {
      sp.used = false;
      sp.t = 99;
      sp.strength = 0;
      sp.flash = 0;
      sp.beamEnv = 0;
      sp.beamSeen = false;
    }
    this.flash = 0;
    this._t = 99;
    this._strength = 0;
    if (this.bubble) {
      this.bubble.visible = false;
      if (this.bubbleState) {
        for (const v of this.bubbleState.spots) v.set(0, 1, 0, 0);
      }
    }
  }

  /** 护盾被击破：立即隐藏所有护盾内侧亮块，并拒绝之后的光束/碰撞亮斑 */
  breakShield() {
    this.down = true;
    this.clearSpots();
  }

  /** 一次性命中（鱼雷 / 脉冲弹 / 碰撞）：亮起后自然衰减 */
  impact(worldPoint, strength = 1) {
    if (this.down) return;
    this._ensureBubble();
    const sp = this._pickSpot(this._dirOf(worldPoint));
    sp.dir.copy(_shieldDir);
    sp.used = true;
    sp.t = 0;
    if (sp.beamEnv <= 0) sp.strength = strength;
    this._t = 0;
    this._strength = strength;
    this.flash = Math.max(this.flash, strength);
    this.bubble.visible = true;
  }

  /**
   * 光束持续命中：每帧调用一次，亮斑保持连续明亮（亮度按「本帧是否仍被命中」推进，帧率低也不熄）；
   * 击中停止后 0.18 秒内淡出，不会中途闪烁。
   */
  beamHit(worldPoint, strength = 1) {
    if (this.down) return;
    this._ensureBubble();
    const sp = this._pickSpot(this._dirOf(worldPoint));
    sp.dir.copy(_shieldDir);
    sp.used = true;
    sp.beamEnv = 1;
    sp.beamStrength = strength;
    sp.beamSeen = true;
    this.bubble.visible = true;
  }

  update(dt) {
    this.time += dt;
    this._t += dt;
    if (this.down) {
      this.flash = 0;
      if (this.bubble) this.bubble.visible = false;
      return;
    }
    if (!this.bubble) return;
    const spots = this.spots;
    const st = this.bubbleState;
    const uH = st.spots;
    let maxFlash = 0;
    let any = false;
    for (let i = 0; i < spots.length; i++) {
      const sp = spots[i];
      // 关键：空闲/已熄灭槽位每帧把 uniform 清零，否则槽位释放后最后一次亮度会一直残留在护盾上，
      // 只要还有别的亮斑撑着 bubble.visible，就会看到“旧亮块永远不灭”。
      if (!sp.used) {
        uH[i].set(0, 1, 0, 0);
        continue;
      }
      sp.t += dt;
      if (sp.beamSeen) {
        sp.beamSeen = false;
      } else if (sp.beamEnv > 0) {
        sp.beamEnv = Math.max(0, sp.beamEnv - dt / SHIELD_BEAM_FADE_S);
      }
      let env = 0;
      if (sp.beamEnv > 0) {
        // 持续命中：稳定亮度 + 轻微闪烁（不会熄）
        const flick = 0.5 + 0.5 * (0.5 + 0.5 * Math.sin(this.time * 43))
          * (0.5 + 0.5 * Math.sin(this.time * 17 + 1.1));
        env = sp.beamStrength * (0.90 + 0.10 * flick) * sp.beamEnv;
      } else if (sp.t < 1.5) {
        const decay = Math.exp(-sp.t * 1.9);
        const flick = 0.5 + 0.5 * (0.5 + 0.5 * Math.sin(sp.t * 61))
          * (0.5 + 0.5 * Math.sin(sp.t * 23 + 1.1));
        env = (sp.strength || 1) * decay * (0.55 + 0.5 * flick);
      } else {
        sp.used = false;
        sp.flash = 0;
        sp.strength = 0;
        sp.beamEnv = 0;
        uH[i].set(0, 1, 0, 0);
        continue;
      }
      sp.flash = env;
      uH[i].set(sp.dir.x, sp.dir.y, sp.dir.z, env);
      if (env > 0.002) any = true;
      if (env > maxFlash) maxFlash = env;
    }
    this.flash = maxFlash;
    st.time = this.time;
    st.base = this.base;
    this.bubble.visible = any || this.base > 0;
  }
}

const smooth01 = (x) => {
  const k = Math.max(0, Math.min(1, x));
  return k * k * (3 - 2 * k);
};

/**
 * 曲速启动：两个引擎点亮起白热光球（位置来自 ship.json 手工标的引擎点）。
 * 不是瞬间满亮：0.2 s 快速渐亮 → 保持 → 0.28 s 淡出，共 0.6 s；
 * 这段时间船体不拉伸（与 CONFIG.warpFx.charge_s 对齐），闪完才开始拉长、飞走。
 */
export class WarpFlash extends Group {
  constructor(nacelles = []) {
    super();
    const tex = radialTexture([
      [0, 'rgba(255,255,255,1)'],
      [0.22, 'rgba(255,255,255,0.96)'],
      [0.45, 'rgba(205,232,255,0.55)'],
      [0.72, 'rgba(110,175,255,0.16)'],
      [1, 'rgba(30,80,255,0)'],
    ]);
    const mk = (color, hdr) => {
      const sprite = new Sprite(new SpriteMaterial({
        map: tex,
        color: hdr ? new Color(1, 1, 1).multiplyScalar(hdr) : new Color(color),
        blending: AdditiveBlending, transparent: true,
        depthWrite: false, depthTest: true, opacity: 0, toneMapped: false,
      }));
      this.add(sprite);
      return sprite;
    };
    this.items = nacelles.map((n) => ({
      core: mk(0xffffff, 2.6),          // 白热核心
      halo: mk(n.color ?? 0x6fb6ff, 0), // 引擎色外晕
      local: new Vector3().fromArray(n.position),
      radius: n.radius_m ?? 6,
    }));
    this.t = 99;
    this.visible = false;
  }

  flash() {
    this.t = 0;
  }

  /** 中止启动：立刻熄灭，避免两团光留在原地 */
  cancel() {
    this.t = 99;
    this.visible = false;
  }

  update(dt, shipRoot) {
    this.t += dt;
    const t = this.t;
    // 0.6 s 内完成：快速渐亮 → 短保持 → 淡出；此时船体还没开始拉伸
    const RISE = 0.2, HOLD = 0.12, FADE = 0.28;
    let env = 0;
    if (t < RISE) env = smooth01(t / RISE);
    else if (t < RISE + HOLD) env = 1;
    else if (t < RISE + HOLD + FADE) env = 1 - smooth01((t - RISE - HOLD) / FADE);
    this.visible = env > 0.002 && this.items.length > 0;
    if (!this.visible) return;
    const grow = 0.6 + 0.4 * smooth01(t / RISE);   // 亮起时略微长大
    for (const it of this.items) {
      it.core.position.copy(it.local).applyMatrix4(shipRoot.matrixWorld);
      it.halo.position.copy(it.core.position);
      it.core.material.opacity = env;
      it.halo.material.opacity = env * 0.5;
      it.core.scale.setScalar(it.radius * 2.4 * grow);
      it.halo.scale.setScalar(it.radius * 4.6 * grow);
    }
  }
}

/** 环上滑动的两颗汇聚球（环面本身不可见，靠这两颗球的轨迹读出环） */
export class PhaserBalls extends Group {
  constructor({ diameter = 10, color = '#ffd66b' } = {}) {
    super();
    const tex = radialTexture([
      [0, 'rgba(255,255,245,1)'],
      [0.35, 'rgba(255,236,165,0.95)'],
      [0.7, 'rgba(255,180,60,0.35)'],
      [1, 'rgba(255,120,0,0)'],
    ]);
    // 球在远处只有几个像素，靠 HDR 亮度把 bloom 带出来，否则读不出"两颗亮球在滑"
    const hdr = new Color(color).multiplyScalar(2.6);
    const mk = () => {
      const s = new Sprite(new SpriteMaterial({
        map: tex, color: hdr, blending: AdditiveBlending,
        transparent: true, depthWrite: false, opacity: 1,
      }));
      s.scale.setScalar(diameter);
      this.add(s);
      return s;
    };
    this.a = mk();
    this.b = mk();
    this.visible = false;
  }
}
