// 相位光束：照 phaser-demo/PhaserBeam.js 移植到 WebGPU（TSL）。
// 着色器、层参数、时序常量都原样保留，只把绝对尺寸按 width / 0.24 等比放大到游戏尺度。
import {
  Group, Mesh, TubeGeometry, LineCurve3,
  Vector3, Quaternion, Color, AdditiveBlending,
} from 'three';
import { NodeMaterial } from 'three/webgpu';
import {
  Fn, uniform, uv, positionLocal, normalLocal, positionView, normalView,
  vec2, vec3, vec4, float, sin, cos, dot, mix, smoothstep, clamp, pow, fract, floor,
} from 'three/tsl';

const hash3 = Fn(([p]) => fract(sin(dot(p, vec3(127.1, 311.7, 74.7))).mul(43758.5453123)));

const vnoise = Fn(([p]) => {
  const i = floor(p);
  const f = fract(p);
  const u = f.mul(f).mul(float(3).sub(f.mul(2)));
  const n000 = hash3(i);
  const n100 = hash3(i.add(vec3(1, 0, 0)));
  const n010 = hash3(i.add(vec3(0, 1, 0)));
  const n110 = hash3(i.add(vec3(1, 1, 0)));
  const n001 = hash3(i.add(vec3(0, 0, 1)));
  const n101 = hash3(i.add(vec3(1, 0, 1)));
  const n011 = hash3(i.add(vec3(0, 1, 1)));
  const n111 = hash3(i.add(vec3(1, 1, 1)));
  const nx00 = mix(n000, n100, u.x);
  const nx10 = mix(n010, n110, u.x);
  const nx01 = mix(n001, n101, u.x);
  const nx11 = mix(n011, n111, u.x);
  const nxy0 = mix(nx00, nx10, u.y);
  const nxy1 = mix(nx01, nx11, u.y);
  return mix(nxy0, nxy1, u.z);
});

const fbm = Fn(([p]) => {
  const q = vec3(p).toVar();
  const a = float(0.5).toVar();
  const s = float(0).toVar();
  for (let i = 0; i < 4; i++) {
    s.addAssign(a.mul(vnoise(q)));
    q.assign(q.mul(2.03).add(vec3(7.13, 3.71, 5.27)));
    a.mulAssign(0.5);
  }
  return s;
});

const DEFAULT_TINT = new Color('#ffd66b');

// 屏幕空间视口参数：焦距（设备像素）= 绘制缓冲高度 / (2·tan(fov/2))。
// 用于把远处亚像素的光柱/命中点保底到最小像素宽度，消除「远看像一串珠子 + 来回闪」。
const VIEW = { focalPx: 0 };
const MIN_OUTER_PX = 3.0;   // 外层光晕半径保底像素（保证远处光柱整条连续可见）
const MAX_BOOST = 80;       // 上限只作极端数值保护，正常距离不再截断（截断会残留亚像素串珠）
const LOD_FULL_PX = 5.0;    // 从保底像素到完整细节的过渡宽度（远处直接归 0：均匀光柱）

/** 由 FxLayer 每帧调用：同步当前绘制缓冲高度与相机垂直 fov */
export function setBeamView(heightPx, fovDeg) {
  const h = +heightPx, f = +fovDeg;
  if (h > 0 && f > 0) VIEW.focalPx = h / (2 * Math.tan(f * Math.PI / 360));
}

// 每层光柱材质按层配置共享（整个场景只有 4 个光束着色器程序）：
// 原先每次 new PhaserBeam 都新建 4 个 NodeMaterial，而 Node 的 cacheKey 含节点实例 id，
// 每艘舰第一次开火都会触发 4 次同步着色器编译（战斗中拖视角的卡顿来源之一）。
// 光束的逐帧状态（时间/强度/前沿/lod/扰动/染色）仍在 PhaserBeam 里，渲染每个光柱网格前
// 由 onObjectUpdate 从 mesh.userData.__beamLayer 写进共享 uniform（object 组按对象独立上传）。
const _matCache = new Map();

/** 一层光柱的材质（顶点扰动 + 噪声条带），按 cfg 缓存复用 */
function beamMaterial(cfg) {
  const cached = _matCache.get(cfg);
  if (cached) return cached;

  const uTime = uniform(0);
  const uIntensity = uniform(0);
  const uHead = uniform(0);
  const uFlicker = uniform(0);
  const uLod = uniform(1);
  const uNoiseScale = uniform(cfg.noise);
  const uSpeed = uniform(cfg.speed);
  const uWobble = uniform(cfg.wobble);
  const uEdgePow = uniform(cfg.edge);
  const uBandMix = uniform(cfg.bandMix);
  const uColorA = uniform(new Color(cfg.a));
  const uColorB = uniform(new Color(cfg.b));
  // 舰船配置里的武器颜色：相对默认黄色做比值，默认时保持不变
  const uTint = uniform(new Color(1, 1, 1));

  const material = new NodeMaterial();
  // 沿轴向的高频扰动：让柱体轮廓像流动的火焰，而不是一根塑料管
  material.positionNode = positionLocal.add(normalLocal.mul(
    sin(uv().x.mul(41).sub(uTime.mul(29))).mul(0.55)
      .add(sin(uv().x.mul(17).add(uTime.mul(11))).mul(0.45))
      .mul(uWobble),
  ));

  const t = uTime.mul(uSpeed);
  // 用 (cos, sin) 代替 uv.y，保证柱体周向采样无缝
  const ang = uv().y.mul(6.2831853);
  const circ = vec2(cos(ang), sin(ang)).mul(1.35);
  const q = vec3(uv().x.mul(uNoiseScale).sub(t), circ.x, circ.y.add(t.mul(0.18)));

  // domain warp：用另一层噪声扭曲采样坐标 -> 湍流感
  const warp = vec3(
    fbm(q.mul(1.7).add(vec3(11, 0, 0))),
    fbm(q.mul(1.7).add(vec3(0, 9, 0))),
    fbm(q.mul(1.7).add(vec3(0, 0, 13))),
  );
  // 远处（uLod→0）噪声混到常量，避免亚像素采样混叠成闪烁颗粒
  const n = mix(float(0.5), fbm(q.add(warp.mul(1.6)).sub(vec3(t.mul(0.35), 0, 0))), uLod);

  // 前端推进遮罩（0 -> 1）：生长阶段保留 5% 软前沿；完全展开后撤掉末端渐隐，
  // 否则光束命中舰船时最后 5% 长度会逐渐变暗，被 bloom 扩散后看起来末端收细。
  const revealMask = float(1).sub(smoothstep(uHead.sub(0.05), uHead, uv().x));
  const headMask = mix(revealMask, float(1), smoothstep(0.98, 1.0, uHead));
  // 体积感：视线穿过柱体中心的路程最长 -> 中心亮、轮廓淡
  const body = pow(clamp(dot(normalView.normalize(), positionView.normalize().negate()), 0, 1), uEdgePow);
  // 丝带状亮纹：核心层几乎不断，外层越碎
  const band = mix(float(1), smoothstep(0.30, 0.78, n), uBandMix);
  const flow = mix(
    float(0.72),
    float(0.72).add(sin(uv().x.mul(13).sub(uTime.mul(9)).add(n.mul(3))).mul(0.28)),
    uLod,
  );
  const a = body.mul(headMask).mul(float(0.34).add(band.mul(0.95))).mul(float(0.62).add(flow.mul(0.38)));

  const col = mix(uColorB, uColorA, smoothstep(0.30, 0.95, n))
    .mul(float(0.75).add(n.mul(0.95)))
    .mul(float(1).add(uFlicker.mul(0.25)));

  material.colorNode = vec4(col.mul(uTint).mul(a).mul(uIntensity), 1);
  material.transparent = true;
  material.blending = AdditiveBlending;
  material.depthWrite = false;

  // 渲染每层光柱网格前，把该光束的逐帧状态写进共享 uniform
  uTime.onObjectUpdate((frame) => {
    const st = frame?.object?.userData?.__beamLayer;
    if (!st) return;
    uTime.value = st.time;
    uIntensity.value = st.intensity;
    uHead.value = st.head;
    uFlicker.value = st.flicker;
    uLod.value = st.lod;
    uWobble.value = st.wobble;
    uTint.value.copy(st.tint);
  });

  const entry = { material };
  _matCache.set(cfg, entry);
  return entry;
}

// 每层半径 = width * k；强度刻意压低，靠 bloom 出光，而不是自己糊成一片白
const LAYERS = [
  { k: 0.10, a: '#fffdf6', b: '#ffe2a0', intensity: 1.45, noise: 28, speed: 2.4,
    wobble: 0.008, edge: 0.80, bandMix: 0.10, radial: 8, seg: 150 },
  { k: 0.26, a: '#ffe0a8', b: '#ffa634', intensity: 1.55, noise: 20, speed: 1.8,
    wobble: 0.014, edge: 1.05, bandMix: 0.34, radial: 10, seg: 150 },
  { k: 0.56, a: '#ffc468', b: '#ff8618', intensity: 0.50, noise: 13, speed: 1.2,
    wobble: 0.022, edge: 1.45, bandMix: 0.70, radial: 12, seg: 130 },
  { k: 1.00, a: '#ff9636', b: '#ff5a08', intensity: 0.06, noise: 8, speed: 0.8,
    wobble: 0.034, edge: 2.40, bandMix: 0.88, radial: 14, seg: 110 },
];

// 视觉光束延伸用的临时量（避开逐帧分配）
const _extDir = new Vector3();
const _extInvQ = new Quaternion();

// 共享单位圆管几何缓存：沿 +Z 长 1、半径 1，按 (seg, radial) 复用。
// 每束光只改 mesh 的位置/朝向/缩放（半径 = width*k*boost，长度 = |to-from|），
// 不再每帧为每层光束销毁重建 TubeGeometry（战斗里每束每帧重建 4 个几何是掉帧主因）。
const _unitTubes = new Map();
function sharedUnitTube(seg, radial) {
  const key = `${seg}:${radial}`;
  let g = _unitTubes.get(key);
  if (!g) {
    g = new TubeGeometry(new LineCurve3(new Vector3(0, 0, 0), new Vector3(0, 0, 1)), seg, 1, radial, false);
    _unitTubes.set(key, g);
  }
  return g;
}

const _zAxis = new Vector3(0, 0, 1);
const _beamDir = new Vector3();
const _beamQuat = new Quaternion();

/**
 * 视觉光束终点：实际瞄准/伤害仍落在护盾表面 hitAt 上，只把可见光柱沿射线再往前延伸一段，
 * 伸进舰体内部后由 FxLayer 的舰体深度代理在模型表面遮挡截断（不做 CPU 射线求交）。
 * e：目标护盾椭球 { r: [rx,ry,rz], q: Quaternion }，按射线方向上的有效半径给延伸量；
 * 没有椭球（没打中任何舰）时不延伸，终点就是 hitAt 本身。
 */
export function extendBeamEnd(from, hitAt, e, out) {
  out.subVectors(hitAt, from);
  const d = out.length();
  if (d < 1e-6) return out.copy(hitAt);
  const r = e?.r;
  if (r && e.q) {
    _extDir.copy(out).multiplyScalar(1 / d).applyQuaternion(_extInvQ.copy(e.q).invert());
    const rx = Math.max(1e-6, r[0]), ry = Math.max(1e-6, r[1]), rz = Math.max(1e-6, r[2]);
    const k = Math.hypot(_extDir.x / rx, _extDir.y / ry, _extDir.z / rz);
    // rEff = 该射线方向上的椭球半径（世界单位）；延伸约 0.4 rEff：
    // 越过护盾-舰壳间隙（约 0.2r）进入舰体内部，又不会从舰体背面穿出
    const rEff = 1 / Math.max(k, 1e-6);
    return out.multiplyScalar(1 + (rEff * 0.40) / d).add(from);
  }
  return out.copy(hitAt);
}

export class PhaserBeam extends Group {
  /**
   * @param {object} o
   * @param {number} o.width    外层光晕半径（世界单位），默认 0.24
   * @param {number} o.duration 默认开火时长（秒），默认 1.15
   */
  constructor({ width = 0.24, duration = 1.15 } = {}) {
    super();
    this.width = width;
    this.defaultDuration = duration;
    this.time = 0;
    this.fireTime = -1e9;
    this.duration = duration;
    this.active = 0;
    this.from = new Vector3();
    this.to = new Vector3();
    this._scale = width / 0.24;
    this._boost = 1;
    this._lod = 1;

    const mk = (L) => {
      const { material } = beamMaterial(L);
      const mesh = new Mesh(sharedUnitTube(L.seg, L.radial), material);
      mesh.frustumCulled = false;
      mesh.visible = false;
      // 每光束每层的逐帧状态（object 组 uniform 按网格对象取用）
      const state = {
        time: 0, intensity: 0, head: 0, flicker: 0, lod: 1, wobble: L.wobble, tint: new Color(1, 1, 1),
      };
      mesh.userData.__beamLayer = state;
      this.add(mesh);
      return { mesh, L, state };
    };
    this._layers = LAYERS.map(mk);
    this._viewFocal = -1;

    this.visible = false;
    this._tint = new Color(1, 1, 1);
  }

  /** 舰船配置的光束颜色（默认黄色不加偏移） */
  setColor(hex) {
    const c = new Color(hex || '#ffd66b');
    this._tint.setRGB(
      c.r / Math.max(1e-4, DEFAULT_TINT.r),
      c.g / Math.max(1e-4, DEFAULT_TINT.g),
      c.b / Math.max(1e-4, DEFAULT_TINT.b),
    );
    for (const l of this._layers) l.state.tint.copy(this._tint);
  }

  /**
   * 发射。from / to 为场景坐标（to 可延伸进舰体，由模型深度遮挡截断）。
   */
  fire(from, to, duration = this.defaultDuration) {
    this.from.copy(from);
    this.to.copy(to);
    this.duration = duration;
    this._scale = this.width / 0.24;
    this._rebuild();

    this.fireTime = this.time;
    this.visible = true;
  }

  /** 每帧跟随移动的起点 / 终点（光束根部沿环面滑动追目标） */
  setEndpoints(from, to) {
    this.from.copy(from);
    this.to.copy(to);
    this._rebuild();
  }

  _rebuild() {
    // 屏幕空间保底：远处光柱半径只有亚像素时按比例放大几何半径，并用 lod 淡化高频细节
    let boost = 1;
    let lod = 1;
    if (VIEW.focalPx > 0) {
      const dx = this.to.x - this.from.x;
      const dy = this.to.y - this.from.y;
      const dz = this.to.z - this.from.z;
      const len2 = dx * dx + dy * dy + dz * dz;
      // 相机位于场景原点：求原点到线段 from→to 的最近距离
      let tt = len2 > 1e-9
        ? -(this.from.x * dx + this.from.y * dy + this.from.z * dz) / len2
        : 0;
      tt = Math.max(0, Math.min(1, tt));
      const nx = this.from.x + dx * tt;
      const ny = this.from.y + dy * tt;
      const nz = this.from.z + dz * tt;
      const near = Math.max(1, Math.hypot(nx, ny, nz));
      const pxPerUnit = VIEW.focalPx / near;
      const outerPx = this.width * pxPerUnit;
      boost = Math.max(1, Math.min(MAX_BOOST, MIN_OUTER_PX / Math.max(outerPx, 1e-4)));
      const boostedPx = outerPx * boost;
      lod = Math.max(0, Math.min(1, (boostedPx - MIN_OUTER_PX) / LOD_FULL_PX));
    }
    this._boost = boost;
    this._lod = lod;
    this._viewFocal = VIEW.focalPx;

    // 只更新每层 mesh 的变换（共享单位圆管几何沿 +Z / 半径 1）；材质里的顶点扰动
    // 按半径归一化，保持与原先「世界单位 wobble」一致的外观
    const dx = this.to.x - this.from.x;
    const dy = this.to.y - this.from.y;
    const dz = this.to.z - this.from.z;
    const len = Math.hypot(dx, dy, dz);
    if (len > 1e-6) {
      _beamDir.set(dx / len, dy / len, dz / len);
      _beamQuat.setFromUnitVectors(_zAxis, _beamDir);
    } else {
      _beamQuat.identity();
    }
    const zScale = Math.max(len, 1e-4);
    for (const l of this._layers) {
      const r = Math.max(1e-5, this.width * l.L.k * boost);
      const m = l.mesh;
      m.position.copy(this.from);
      m.quaternion.copy(_beamQuat);
      m.scale.set(r, r, zScale);
      m.visible = true;
      l.state.wobble = (l.L.wobble * this._scale * lod) / r;
    }
  }

  update(dt) {
    this.time += dt;
    // 视口分辨率 / fov 变化后按最新焦距重建几何与保底（不依赖端点是否每帧刷新）
    if (VIEW.focalPx > 0 && VIEW.focalPx !== this._viewFocal && this.visible) this._rebuild();

    const t = this.time - this.fireTime;
    const grow = 0.08;
    const fade = 0.32;
    let head = 0, env = 0;

    if (t >= 0 && t < grow) {
      head = t / grow;
      env = t / grow;
    } else if (t >= grow && t < this.duration) {
      head = 1; env = 1;
    } else if (t >= this.duration && t < this.duration + fade) {
      head = 1;
      env = 1 - (t - this.duration) / fade;
    }

    this.active = Math.max(0, env);
    this.visible = env > 0.002;

    const lod = this._lod;
    // 亮度不再做逐帧随机抖动（那会让光束看起来来回闪），只保留噪声条纹自身的流动
    const flicker = 0;
    // 几何被放大后单像素亮度略降，避免远处反而更刺眼
    const boostGain = Math.pow(this._boost, -0.3);

    for (const l of this._layers) {
      const r = Math.max(1e-5, this.width * l.L.k * this._boost);
      const s = l.state;
      s.time = this.time;
      s.intensity = l.L.intensity * env * boostGain;
      s.head = head;
      s.flicker = flicker;
      s.lod = lod;
      s.wobble = (l.L.wobble * this._scale * lod) / r;
    }

    // 结束后自动隐藏（几何为共享实例，不销毁）
    if (t > this.duration + fade + 0.25) {
      this.visible = false;
      this._hideLayers();
    }
  }

  /** 立即停火（不等淡出） */
  stopNow() {
    this.fireTime = -1e9;
    this.active = 0;
    this.visible = false;
    this._hideLayers();
  }

  _hideLayers() {
    for (const l of this._layers) l.mesh.visible = false;
  }
}
