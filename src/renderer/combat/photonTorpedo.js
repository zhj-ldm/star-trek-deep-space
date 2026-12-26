// 光子鱼雷：飞行形态照《光子鱼雷.html》示例移植到 WebGPU（TSL）。
// 示例的着色器（径向辉光 / 放射光带）与时序常量原样保留；示例按 1 单位写的尺寸统一乘 size*FX_SCALE。
// 本文件只管飞行弹体视觉；命中爆炸仍由外层 ExplosionPool 播放（不改）。
import {
  Group, Mesh, PlaneGeometry, AdditiveBlending, DoubleSide,
  Vector3, Quaternion, Color,
} from 'three';
import { NodeMaterial } from 'three/webgpu';
import {
  Fn, uniform, uv,
  vec3, vec4, float, sin, mix, clamp, pow, exp, max, abs, atan, length, smoothstep,
} from 'three/tsl';
import { DEFAULT_TORPEDO_COLOR } from '../../shared/ship/shipConfig.js';

export { DEFAULT_TORPEDO_COLOR };

const PI2 = 6.2831853;
// 鱼雷出膛速度 = 基础速度的 12%，缓慢加速到 26%；二次曲线保证起步更慢（全程肉眼能跟住）
const TORP_SPEED_START = 0.12;     // 出膛速度 = 配置速度的 12%（6000 → 720 m/s）
const TORP_SPEED_END = 0.26;       // 加速到配置速度的 26%（6000 → 1560 m/s）
const TORP_ACCEL_T_S = 0.8;        // 加速时间（秒）
const TORP_TURN_TAU_S = 0.12;      // 追踪转向的时间常数（越小越灵）
const TORP_MAX_LIFE_S = 40;        // 最长飞行时间（秒）：降速后仍能打到约 60 km 外
// 屏幕最小尺寸：镜头越远，弹体等比放大，保证画面里始终有约 13 px 的星芒（近距离保持原尺寸）
const TORP_MIN_DIST_M = 1500;      // 小于该距离用原尺寸
const TORP_MAX_VIS_SCALE = 90;     // 最大放大倍数（约 135 km 以外不再继续放大）
const _dirDesired = new Vector3();
const _eInvQ = new Quaternion();
const _eLocal = new Vector3();

/**
 * 椭球表面上离 from 欧氏距离最近的那一点（不是"沿中心放射投影"）。
 * 椭球 = 中心 center + 姿态 q + 三个半轴 radii，from 与返回值都在同一坐标系（场景相机相对坐标）。
 *
 * 发射口在椭球外时解拉格朗日乘子 λ：x_i = p_i·r_i²/(r_i²+λ)，且 Σ(x_i/r_i)² = 1；
 * f(λ)=Σ(p_i·r_i)²/(r_i²+λ)²-1 在 λ≥0 上单调递减，根唯一，二分即可。
 * 发射口落在椭球内（两船重叠）时 λ<0 分支数值不稳，退化为沿"心→发射口"放射投影。
 */
export function closestPointOnEllipsoid(from, center, q, radii, out = new Vector3()) {
  const rx = Math.max(1e-6, radii?.[0] ?? 1);
  const ry = Math.max(1e-6, radii?.[1] ?? 1);
  const rz = Math.max(1e-6, radii?.[2] ?? 1);
  _eInvQ.copy(q).invert();
  _eLocal.subVectors(from, center).applyQuaternion(_eInvQ);
  const px = _eLocal.x;
  const py = _eLocal.y;
  const pz = _eLocal.z;
  const pl = Math.hypot(px, py, pz);
  if (pl < 1e-6) {
    // 发射口正好在椭球心：方向无定义，取本地 +Z 轴上的表面点
    return out.set(0, 0, rz).applyQuaternion(q).add(center);
  }
  const f = (l) => (px * px * rx * rx) / ((rx * rx + l) ** 2)
    + (py * py * ry * ry) / ((ry * ry + l) ** 2)
    + (pz * pz * rz * rz) / ((rz * rz + l) ** 2) - 1;
  let lx;
  let ly;
  let lz;
  if (f(0) > 0) {
    // 椭球外：Σ p_i²r_i²/λ² ≤ |p|²·rmax²/λ²，λ=|p|·rmax 时 f≤0，据此定二分上界
    let lo = 0;
    let hi = pl * Math.max(rx, ry, rz) * 1.001 + 1e-6;
    for (let i = 0; i < 48; i++) {
      const mid = (lo + hi) * 0.5;
      if (f(mid) > 0) lo = mid; else hi = mid;
    }
    const l = (lo + hi) * 0.5;
    lx = (px * rx * rx) / (rx * rx + l);
    ly = (py * ry * ry) / (ry * ry + l);
    lz = (pz * rz * rz) / (rz * rz + l);
  } else {
    // 椭球内：沿"心→发射口"方向放射投影到表面
    const t = 1 / Math.hypot(px / rx, py / ry, pz / rz);
    lx = px * t;
    ly = py * t;
    lz = pz * t;
  }
  return out.set(lx, ly, lz).applyQuaternion(q).add(center);
}

// 示例尺寸 → 本实现：示例 4.8 单位的长光带 ≈ 旧星芒半径 0.66*size，取 0.14 保持整体观感大小
const FX_SCALE = 0.14;
// 旧默认色（示例橙 #ff8a33、更早的 #ff5a3c、上一版默认 #ff5c12）视作“未改色”→ 按当前默认色显示，兼容旧 ship.json / 旧存档里的覆盖值
const LEGACY_DEFAULT_COLORS = new Set(['#ff8a33', '#ff5a3c', '#ff5c12']);
// 默认鱼雷的 tint：乘在示例橙色底上（radial/streak 着色器配色保持不动），只压绿压蓝让默认弹体更偏红；
// 改过色的船仍走 setColor 里的归一化公式，画面不受影响
const DEFAULT_TINT = [1.0, 0.28, 0.10];

// 放射光带：与示例命中爆点同款的长短与粗细（角度在相机屏幕平面内，从中心向外延伸）
const TORP_RAY_DEFS = [
  { ang: Math.PI + 0.60, len: 4.8, wid: 0.95, alpha: 0.95, hot: 0.55 },     // 左下长光带
  { ang: -Math.PI / 2 + 0.02, len: 3.3, wid: 1.05, alpha: 0.88, hot: 0.50 }, // 正下光柱
  { ang: Math.PI - 0.42, len: 3.8, wid: 0.72, alpha: 0.80, hot: 0.45 },      // 左上光带
  { ang: 0.10, len: 2.6, wid: 0.72, alpha: 0.55, hot: 0.30 },                // 右侧淡光带
  { ang: Math.PI / 2 + 0.16, len: 2.3, wid: 0.55, alpha: 0.50, hot: 0.25 },  // 上方淡光带
];

// 单位公告板几何：中心在原点
const quadGeo = new PlaneGeometry(1, 1);
// 单位光带几何：从原点沿 +X 延伸到 1，宽 1（uv.x = 0 在中心端，1 在远端）
const streakGeo = new PlaneGeometry(1, 1);
streakGeo.translate(0.5, 0, 0);

// 材质全池共享（每枚鱼雷 new 一个 NodeMaterial 会让每枚首次发射都单独编译一次着色器
// → 战斗里陆续卡顿）。每枚鱼雷的 alpha/hot/seed/time/tint 存在 mesh.userData.__torpFx 里，
// 渲染前写入 uniform。
let _radialMat = null;

/** 径向辉光：带不规则云团状外晕 + 正圆白热核心（示例 radialFrag） */
function radialMaterial() {
  if (_radialMat) return _radialMat;

  const uInner = uniform(new Color(1.0, 0.64, 0.30));
  const uOuter = uniform(new Color(1.0, 0.24, 0.03));
  const uAlpha = uniform(0);
  const uHot = uniform(0);
  const uPower = uniform(2.8);
  const uIrreg = uniform(0.24);
  const uSeed = uniform(0);
  const uTime = uniform(0);
  const uTint = uniform(new Color(1, 1, 1));

  const material = new NodeMaterial();
  material.colorNode = Fn(() => {
    const p = uv().sub(0.5).mul(2.0);
    const r = length(p);
    const ang = atan(p.y, p.x);

    // 按角度扰动半径：外晕不是规整的圆，而是带起伏的云团状
    const w = float(1.0).add(uIrreg.mul(
      sin(ang.mul(3.0).add(uSeed).add(uTime.mul(0.85))).mul(0.55)
        .add(sin(ang.mul(5.0).sub(uSeed.mul(1.7)).sub(uTime.mul(1.25))).mul(0.34))
        .add(sin(ang.mul(8.0).add(uSeed.mul(2.3)).add(uTime.mul(1.8))).mul(0.22)),
    ));
    const rr = r.div(max(w, 0.5));

    const d = clamp(float(0.92).sub(rr), 0.0, 0.92).div(0.92);
    const win = float(1.0).sub(smoothstep(0.76, 0.95, r));   // 用原始半径收口：四边形边界内必定归零
    const act = clamp(uAlpha.mul(4.0), 0.0, 1.0);            // alpha 为 0 时白热核心一并隐藏

    const halo = pow(d, uPower).mul(win);
    const hot = exp(r.mul(r).mul(-30.0)).mul(uHot).mul(act); // 白热核心保持正圆
    const col = mix(uOuter, uInner, pow(d, 2.0)).add(vec3(1.0, 0.93, 0.80).mul(hot));
    const a = clamp(halo.mul(uAlpha).add(hot.mul(1.1)), 0.0, 1.0);
    return vec4(col.mul(uTint).mul(a), 1.0);
  })();
  material.transparent = true;
  material.blending = AdditiveBlending;
  material.depthWrite = false;
  // 特效层已把主场景真实深度拷进 RT：depthTest 让弹体被舰体/空间站遮住，不浮在遮挡物前面
  material.depthTest = true;
  material.side = DoubleSide;

  uTime.onObjectUpdate((frame) => {
    const st = frame?.object?.userData?.__torpFx;
    if (!st) return;
    uInner.value.copy(st.inner);
    uOuter.value.copy(st.outer);
    uAlpha.value = st.alpha;
    uHot.value = st.hot;
    uPower.value = st.power;
    uIrreg.value = st.irreg;
    uSeed.value = st.seed;
    uTime.value = st.time;
    uTint.value.copy(st.tint);
  });

  _radialMat = { material, u: { uAlpha, uHot } };
  return _radialMat;
}

let _streakMat = null;

/** 放射光带：根部圆头 + 沿长度衰减 + 横向柔化（示例 streakFrag） */
function streakMaterial() {
  if (_streakMat) return _streakMat;

  const uColorA = uniform(new Color(1.0, 0.64, 0.28));
  const uColorB = uniform(new Color(0.95, 0.25, 0.035));
  const uAlpha = uniform(0);
  const uHot = uniform(0);
  const uTint = uniform(new Color(1, 1, 1));

  const material = new NodeMaterial();
  material.colorNode = Fn(() => {
    const x = uv().x;
    const y = abs(uv().y.sub(0.5)).mul(2.0);
    const body = pow(max(float(1.0).sub(y), 0.0), 1.9);
    const capHead = smoothstep(0.0, 0.06, x);   // 根部也收成圆头，不出现硬边
    const along = exp(x.mul(-1.9)).mul(float(1.0).sub(smoothstep(0.66, 1.0, x))).mul(capHead);
    const a = clamp(body.mul(along).mul(uAlpha), 0.0, 1.0);
    const col = mix(uColorA, uColorB, smoothstep(0.0, 0.6, x))
      .add(vec3(1.0, 0.88, 0.66).mul(exp(x.mul(-9.0)).mul(uHot)));
    return vec4(col.mul(uTint).mul(a), 1.0);
  })();
  material.transparent = true;
  material.blending = AdditiveBlending;
  material.depthWrite = false;
  material.depthTest = true;
  material.side = DoubleSide;

  uAlpha.onObjectUpdate((frame) => {
    const st = frame?.object?.userData?.__torpFx;
    if (!st) return;
    uAlpha.value = st.alpha;
    uHot.value = st.hot;
    uTint.value.copy(st.tint);
  });

  _streakMat = { material, u: { uAlpha, uHot } };
  return _streakMat;
}

export class PhotonTorpedo extends Group {
  /**
   * @param {object} o
   * @param {number} o.speed  飞行速度（世界单位/秒）
   * @param {number} o.size   整体尺寸倍数
   */
  constructor({ speed = 6.5, size = 1, color = DEFAULT_TORPEDO_COLOR } = {}) {
    super();
    this.speed = speed;
    this.size = size;
    this.time = 0;
    this.state = 'idle';
    this.from = new Vector3();
    this.to = new Vector3();
    this.dir = new Vector3(0, 0, 1);   // 当前飞行方向（受转速限制转向）
    this.targetFn = null;
    this.targetVelFn = null;  // 命中目标的实时世界速度（起爆时交给爆炸特效继承）
    this.onHit = null;
    this.onBurst = null;      // 起爆回调：由外层特效池播放大爆炸
    this.v0 = 0;             // 出膛速度
    this.v1 = 0;             // 加速目标速度
    this.startTime = 0;
    this.burstAt = -1;
    this.prevCam = null;     // 上一帧相机世界坐标（用于相机位移补偿）

    // 颜色：默认 = 偏红默认橙（tint 按 DEFAULT_TINT 乘示例配色）；改色时由 setColor 写入 tint
    this.tint = new Color(1, 1, 1);
    this.colorHex = DEFAULT_TORPEDO_COLOR;

    // ---- 弹体（挂在 head 上，head 随位置移动）----
    this.head = new Group();
    this.add(this.head);

    // 中层辉光 + 大范围橙色薄雾：径向辉光公告板（任意角度都是正圆，边缘归零无硬边）
    const radial = radialMaterial();
    this.coreState = {
      inner: new Color(1.0, 0.64, 0.30), outer: new Color(1.0, 0.24, 0.03),
      alpha: 0, hot: 0, power: 2.8, irreg: 0.24, seed: 0, time: 0, tint: this.tint,
    };
    this.hazeState = {
      inner: new Color(1.0, 0.42, 0.14), outer: new Color(0.85, 0.16, 0.02),
      alpha: 0, hot: 0.08, power: 2.2, irreg: 0.34, seed: 0, time: 0, tint: this.tint,
    };
    this.core = new Mesh(quadGeo, radial.material);
    this.core.renderOrder = 5;
    this.core.frustumCulled = false;
    this.core.userData.__torpFx = this.coreState;
    this.head.add(this.core);

    this.haze = new Mesh(quadGeo, radial.material);
    this.haze.renderOrder = 1;
    this.haze.frustumCulled = false;
    this.haze.userData.__torpFx = this.hazeState;
    this.head.add(this.haze);

    // 放射光带：从发射起就完全散开（相机平面内按固定角度 + 缓慢旋转 + 各自摆动）
    const streak = streakMaterial();
    this.rays = TORP_RAY_DEFS.map((d) => {
      const state = { alpha: 0, hot: d.hot, tint: this.tint };
      const mesh = new Mesh(streakGeo, streak.material);
      mesh.renderOrder = 6;
      mesh.frustumCulled = false;
      mesh.userData.__torpFx = state;
      this.head.add(mesh);
      return { mesh, state, def: d };
    });

    this.setColor(color);
    this.visible = false;
  }

  /** 按飞船配置切换鱼雷颜色（池内复用：每次发射前调用，各枚互不影响） */
  setColor(color = DEFAULT_TORPEDO_COLOR) {
    let hex = String(color || DEFAULT_TORPEDO_COLOR).trim().toLowerCase();
    // 旧默认色 = 从未改过颜色（旧配置/旧存档里的值）→ 按当前默认色显示
    if (LEGACY_DEFAULT_COLORS.has(hex)) hex = DEFAULT_TORPEDO_COLOR;
    const base = new Color(DEFAULT_TORPEDO_COLOR);
    const c = new Color(hex);
    const isDefault = Math.abs(c.r - base.r) < 1e-4
      && Math.abs(c.g - base.g) < 1e-4
      && Math.abs(c.b - base.b) < 1e-4;
    if (isDefault) {
      // 默认色：套用偏红默认 tint（着色器配色不动，所以其他改过色的船完全不受影响）
      this.tint.set(DEFAULT_TINT[0], DEFAULT_TINT[1], DEFAULT_TINT[2]);
    } else {
      // 配置色按主通道归一后提亮一点：色相准确、各色亮度接近（最终乘到示例配色上）
      const m = Math.max(c.r, c.g, c.b, 1e-4);
      const k = 1.4 / m;
      this.tint.set(c.r * k, c.g * k, c.b * k);
    }
    this.colorHex = hex;
  }

  fire(from, to, speed = this.speed, targetFn = null, onHit = null, inheritVel = null, spawnCam = null, targetVelFn = null) {
    this.from.copy(from);
    this.to.copy(to);
    this.targetFn = targetFn;
    this.targetVelFn = targetVelFn;
    this.onHit = onHit;
    // 发射平台的世界速度：鱼雷应持续叠加发射舰当前速度（不是只继承出膛瞬间的快照）。
    // 高速脉冲/档位切换时飞船仍在加速或减速，若继承值定格在发射瞬间，镜头相对于飞船
    // 每帧多走的位移会把鱼雷越甩越后（看起来像没叠加飞船速度、飞速后退）。
    // 支持传数组（快照）或 getter（每帧读发射舰实时速度）。
    this.inheritGetter = typeof inheritVel === 'function' ? inheritVel : null;
    this.inherit = typeof inheritVel === 'function'
      ? null
      : (inheritVel ? [inheritVel[0], inheritVel[1], inheritVel[2]] : null);
    this.dir.subVectors(this.to, this.from);
    if (this.dir.lengthSq() < 1e-8) this.dir.set(0, 0, 1);
    else this.dir.normalize();

    // 出膛为配置速度的 12%，缓慢加速到 26%（前期加速度最小，看得清飞行过程）
    this.v0 = Math.max(10, speed) * TORP_SPEED_START;
    this.v1 = Math.max(10, speed) * TORP_SPEED_END;
    this.startTime = this.time;
    this.state = 'flying';
    this.burstAt = -1;
    // from/to 是在「发射当帧调用方手里的 camRender」坐标系里算的；若发射帧的相机帧比
    // 首次 update 的相机帧旧一帧（编队 AI 的开火在 placeCamera 之前），必须把发射帧的
    // 相机偏移作为 prevCam，首次 update 才能补上这一帧的相机位移，否则高速下鱼雷会
    // 直接偏出几公里。
    this.prevCam = spawnCam ? [spawnCam[0], spawnCam[1], spawnCam[2]] : null;

    // 视觉状态复位（池内复用时不能带着上一发的残留光斑）：从 alpha 0 淡入
    const seed = Math.random() * PI2;
    this.coreState.seed = seed;
    this.coreState.time = 0; this.coreState.alpha = 0; this.coreState.hot = 0;
    this.hazeState.seed = seed + 1.7;
    this.hazeState.time = 0; this.hazeState.alpha = 0;
    for (const ray of this.rays) { ray.state.alpha = 0; ray.state.hot = ray.def.hot; }

    this.head.position.copy(this.from);
    this.head.scale.setScalar(1);
    this.head.visible = true;
    this.visible = true;
  }

  update(dt, camera, camWorld = null, physDt = dt) {
    this.time += dt;

    if (this.state === 'flying') {
      // 1) 相机位移补偿：鱼雷在「世界」里惯性飞行，不能跟着相机一起平移
      //    （否则玩家一动，鱼雷就会在画面里"瞬移/跑到很远的地方炸开"）
      if (camWorld) {
        // 首帧若没有 spawnCam（例如同帧内先发射后 update 的 AI 鱼雷），用当前相机帧作为基准：
        // 本帧相机位移记 0，但速度继承照常叠加，不会丢掉第一帧的继承位移。
        if (!this.prevCam) this.prevCam = [camWorld[0], camWorld[1], camWorld[2]];
        const dx = camWorld[0] - this.prevCam[0];
        const dy = camWorld[1] - this.prevCam[1];
        const dz = camWorld[2] - this.prevCam[2];
        this.head.position.x -= dx;
        this.head.position.y -= dy;
        this.head.position.z -= dz;
        if (!this.targetFn) {
          this.to.x -= dx; this.to.y -= dy; this.to.z -= dz;
        }
        // 1b) 继承发射平台的世界速度：与相机位移补偿相抵，鱼雷相对本舰只按自身
        //     推进速度飞行（高速飞行/速度同步时观感与静止时一致）。
        //     每帧读取发射舰实时速度，飞船在鱼雷飞行途中继续加速/减速时也能同步跟上。
        // 注意用 physDt（本帧实际推进的物理/相机时间）而不是渲染帧 raw dt：
        // 玩家与相机按固定物理步长走，raw 的毫秒级抖动在高速下会变成每帧上百米的
        // 继承位移误差，鱼雷在画面里高频前后抖（看起来像一颗抖成好几颗）。
        let iv = this.inheritGetter ? this.inheritGetter() : this.inherit;
        if (iv) {
          this.head.position.x += iv[0] * physDt;
          this.head.position.y += iv[1] * physDt;
          this.head.position.z += iv[2] * physDt;
        }
      }
      // 2) 追踪：目标在动就每帧把落点修正到护盾表面最近点（由调用方提供）
      if (this.targetFn) {
        const p = this.targetFn(this.head.position);
        if (p) this.to.copy(p);
      }
      // 3) 平滑转向（不允许瞬间折线，也不会绕圈）
      _dirDesired.subVectors(this.to, this.head.position);
      if (_dirDesired.lengthSq() > 1e-6) {
        _dirDesired.normalize();
        this.dir.lerp(_dirDesired, 1 - Math.exp(-dt / TORP_TURN_TAU_S)).normalize();
      }

      // 发射时锁定最近的护盾/舰体表面点，之后沿直线飞过去（不再逐帧改向，不会绕圈）
      const ramp = Math.min(1, (this.time - this.startTime) / TORP_ACCEL_T_S);
      const vNow = this.v0 + (this.v1 - this.v0) * ramp * ramp;

      const step = vNow * dt;
      this.head.position.addScaledVector(this.dir, step);
      const remain = this.to.distanceTo(this.head.position);
      const passed = _dirDesired.subVectors(this.to, this.head.position).dot(this.dir) <= 0;
      const reached = remain <= Math.max(3, step) || passed;
      const timedOut = this.time - this.startTime > TORP_MAX_LIFE_S;

      if (reached || timedOut) {
        this.state = 'burst';
        this.burstAt = this.time;
        // 命中/引爆瞬间立刻隐藏飞行光迹（辉光/橙雾/放射光带），否则会在背景星空上
        // 留下一枚停滞的「光印」，要等整段爆炸播放完（约 3 s）才消失。
        this.head.visible = false;
        this._explode(reached ? this.to : this.head.position);
      } else {
        // 飞行形态（照示例）：发射后 0.10s 快速显形，之后全程保持“爆点散开”状态
        const tf = this.time - this.startTime;   // 发射后经过的时间（秒）
        const tIn = Math.min(tf / 0.10, 1);
        const pulse = 0.93 + 0.07 * Math.sin(tf * 23.0);
        const unit = this.size * FX_SCALE;

        // 中层辉光（核心公告板）：白热核心保持正圆，整体缓慢呼吸
        this.coreState.time = tf;
        this.coreState.alpha = tIn * 0.92 * pulse;
        this.coreState.hot = tIn * 0.85 * pulse;
        const coreS = (3.3 + 0.25 * Math.sin(tf * 17.0)) * unit;
        this.core.scale.set(coreS, coreS, 1);

        // 大范围橙色薄雾
        this.hazeState.time = tf;
        this.hazeState.alpha = tIn * 0.40 * pulse;
        const hazeS = (8.5 + 0.5 * Math.sin(tf * 11.0)) * unit;
        this.haze.scale.set(hazeS, hazeS, 1);

        // 自旋：整个弹体绕视线轴缓缓自转（放射光带转得明显些，核心/橙雾的云团跟着慢慢转）
        const spin = 1.0 * tf + 0.10 * Math.sin(tf * 4.6);
        const spinHalo = 0.36 * tf;
        for (let i = 0; i < this.rays.length; i++) {
          const ray = this.rays[i];
          const d = ray.def;
          const flick = 0.90 + 0.10 * Math.sin(tf * 15.0 + i * 1.9)
            + 0.04 * Math.sin(tf * 27.0 + i * 3.1);
          const jitter = 0.055 * Math.sin(tf * (2.1 + i * 0.37) + i * 1.3);
          const len = d.len * (0.92 + 0.08 * tIn) * flick * unit;
          const wid = d.wid * (0.9 + 0.12 * flick) * unit;
          ray.mesh.scale.set(len, wid, 1);
          if (camera) {
            // 光带在相机平面内：先对齐相机朝向，再绕视线轴转到固定角度
            ray.mesh.quaternion.copy(camera.quaternion);
            ray.mesh.rotateZ(d.ang + spin + jitter);
          }
          ray.state.alpha = tIn * d.alpha * (0.86 + 0.14 * flick);
          ray.state.hot = d.hot * flick;
        }

        // billboard：始终正对相机（再绕视线轴自旋）；并按镜头距离放大弹体，保证远处也看得见
        if (camera) {
          this.core.quaternion.copy(camera.quaternion);
          this.core.rotateZ(spinHalo);
          this.haze.quaternion.copy(camera.quaternion);
          this.haze.rotateZ(spinHalo);
          const camDist = this.head.position.length();   // 相机在原点（相机相对坐标）
          const q = Math.min(TORP_MAX_VIS_SCALE, Math.max(1, camDist / TORP_MIN_DIST_M));
          this.head.scale.setScalar(q);
        }
      }
    }

    if (this.state === 'burst') {
      const t = this.time - this.burstAt;
      // 爆炸观感由外层 ExplosionPool 播放；这里只等一段时间后回收弹体
      if (t > 3.0) {
        this.state = 'idle';
        this.visible = false;
      }
    }

    this.prevCam = camWorld ? [camWorld[0], camWorld[1], camWorld[2]] : null;
  }

  _explode(at = this.to) {
    // 大爆炸交给外层 ExplosionPool（fx 场景，带 bloom）；鱼雷把爆点、方向、目标速度交出去
    let vel = null;
    try { vel = this.targetVelFn ? this.targetVelFn() : null; } catch { vel = null; }
    this.onBurst?.(at, this.dir, vel);
    this.onHit?.(at, this.dir);
  }
}

/** 鱼雷在 t 秒内飞过的距离（与 update 里的加速曲线完全一致） */
export function torpedoDistanceAt(t, speed) {
  const v0 = Math.max(10, speed) * TORP_SPEED_START;
  const v1 = Math.max(10, speed) * TORP_SPEED_END;
  if (t <= 0) return 0;
  if (t <= TORP_ACCEL_T_S) {
    // v(t) = v0 + (v1-v0)(t/T)²  →  积分 = v0·t + (v1-v0)·t³/(3T²)
    return v0 * t + (v1 - v0) * (t * t * t) / (3 * TORP_ACCEL_T_S * TORP_ACCEL_T_S);
  }
  const dT = v0 * TORP_ACCEL_T_S + (v1 - v0) * TORP_ACCEL_T_S / 3;
  return dT + v1 * (t - TORP_ACCEL_T_S);
}

/** 飞完 dist 需要的时间（二分反解；超出寿命按寿命返回） */
export function torpedoFlightTime(dist, speed) {
  if (dist <= 0) return 0;
  if (torpedoDistanceAt(TORP_MAX_LIFE_S, speed) < dist) return TORP_MAX_LIFE_S;
  let lo = 0;
  let hi = TORP_MAX_LIFE_S;
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) * 0.5;
    if (torpedoDistanceAt(mid, speed) < dist) lo = mid;
    else hi = mid;
  }
  return hi;
}

/**
 * 鱼雷拦截点（AI / 玩家共用）：鱼雷继承发射舰速度，所以只用「目标相对发射舰的速度」求解。
 * r(t) = r0 + (tVel − sVel)·t，要求 |r(t)| = 鱼雷 t 秒飞过的距离（含出膛加速段）。
 * 不能做不动点迭代 base + rv·f(|p-from|)：目标迎面高速接近时会发散，瞄点甩到发射舰身后，
 * 鱼雷一出膛就判定"已越过瞄点"原地起爆。
 * from / base / 返回值必须同一坐标系（相机相对或世界系皆可，只要一致）。
 */
export function torpedoInterceptPoint(from, base, tVel, sVel, speed, out = new Vector3()) {
  out.copy(base);
  const rx = (tVel?.[0] ?? 0) - (sVel?.[0] ?? 0);
  const ry = (tVel?.[1] ?? 0) - (sVel?.[1] ?? 0);
  const rz = (tVel?.[2] ?? 0) - (sVel?.[2] ?? 0);
  const rv = Math.hypot(rx, ry, rz);
  if (rv < 0.5) return out;
  const r0x = base.x - from.x, r0y = base.y - from.y, r0z = base.z - from.z;
  const g = (t) => Math.hypot(r0x + rx * t, r0y + ry * t, r0z + rz * t)
    - torpedoDistanceAt(t, speed);
  const r0dotrv = r0x * rx + r0y * ry + r0z * rz;
  const tClose = r0dotrv < 0 ? -r0dotrv / (rv * rv) : -1;   // 最近接近时刻
  // 采样找 g 的首个正→非正区间，再二分精化；时间点近距离加密，覆盖到鱼雷寿命上限 40 s
  const ts = [];
  for (let i = 1; i <= 48; i++) ts.push(0.02 * Math.pow(40 / 0.02, i / 48));
  if (tClose > 0 && tClose < 40) ts.push(tClose);
  ts.sort((a, b) => a - b);
  let t = 0;
  let prevT = 0;
  for (const cur of ts) {
    if (g(cur) <= 0) {
      let lo = prevT, hi = cur;
      for (let i = 0; i < 24; i++) {
        const mid = (lo + hi) * 0.5;
        if (g(mid) > 0) lo = mid; else hi = mid;
      }
      t = (lo + hi) * 0.5;
      break;
    }
    prevT = cur;
  }
  if (t <= 0) {
    // 追不上（目标比鱼雷快 / 横向错过）：迎面目标瞄最近接近点，其余瞄当前护盾表面点，
    // 发射后的逐帧追踪会继续修正。
    t = tClose > 0 ? Math.min(tClose, 40) : 0;
  }
  if (t <= 0.01) return out;
  const x = base.x + rx * t, y = base.y + ry * t, z = base.z + rz * t;
  // 防御：瞄点必须仍在发射口视线前方，否则退回当前护盾表面点
  if ((x - from.x) * r0x + (y - from.y) * r0y + (z - from.z) * r0z <= 0) return out;
  return out.set(x, y, z);
}

/** 鱼雷池（同时多枚在飞） */
export class TorpedoPool extends Group {
  constructor(count = 10, size = 1, color = DEFAULT_TORPEDO_COLOR) {
    super();
    this.onBurst = null;      // 所有弹体共用的起爆特效回调
    this.units = [];
    for (let i = 0; i < count; i++) {
      const u = new PhotonTorpedo({ size, color });
      this.add(u);
      this.units.push(u);
    }
  }

  fire(from, to, speed, targetFn, onHit, color = null, inheritVel = null, spawnCam = null, targetVelFn = null) {
    const u = this.units.find((x) => x.state === 'idle') ?? this.units[0];
    if (color) u.setColor(color);
    u.onBurst = this.onBurst;
    u.fire(from, to, speed, targetFn, onHit, inheritVel, spawnCam, targetVelFn);
    return u;
  }

  /** 立即清空所有在飞/起爆中的鱼雷（冻结 AI 时用，不再造成伤害或残留画面） */
  clear() {
    for (const u of this.units) {
      u.onBurst = null;
      u.onHit = null;
      u.targetFn = null;
      u.targetVelFn = null;
      u.state = 'idle';
      u.burstAt = -1;
      u.prevCam = null;
      u.inherit = null;
      u.inheritGetter = null;
      u.visible = false;
      u.head.visible = false;
    }
  }

  update(dt, camera, camWorld = null, physDt = dt) {
    for (const u of this.units) u.update(dt, camera, camWorld, physDt);
  }
}
