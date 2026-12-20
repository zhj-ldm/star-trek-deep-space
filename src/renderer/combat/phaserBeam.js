/**
 * 相位光束（PhaserBeam）——整段重写。
 *
 * 视觉设计（参考截屏）：
 *  - 一根笔直的光柱：极细的颗粒亮芯 + 柔和的内晕 + 宽而平滑的外侧光晕，径向亮度连续衰减，
 *    在带宽边缘自然归零，没有任何硬边/分层台阶。
 *  - 芯部带纵向流动的细颗粒（噪点），远处按屏幕像素保底加宽并对高频颗粒做 LOD 退化，避免闪烁与过细。
 *  - 一条朝相机的条带（billboard ribbon）由顶点着色器按端点/侧向量展开，单次 draw call、零逐帧几何重建。
 *  - 深度测试开启：光柱伸进舰体的部分会被 FxLayer 的舰体深度代理在模型表面遮挡截断。
 *
 * 颜色：默认是银河级等“黄色光束”的金琥珀色（DEFAULT_BEAM_COLOR）；
 *       其他舰船通过 setColor 传入自己的颜色，由基色直接派生同色相三档（亮芯/中段/外晕），
 *       不再用金色底乘比例染色，所以紫/红/绿等自定义颜色不会被带成金色。
 */
import {
  Group, Mesh, BufferGeometry, BufferAttribute, Vector3, Quaternion, Color,
  AdditiveBlending, DoubleSide,
} from 'three';
import { NodeMaterial } from 'three/webgpu';
import {
  Fn, uniform, uv, vec2, vec3, vec4, float, mix, exp, smoothstep,
  fract, floor, dot, sin, cos, sqrt, max, abs, normalize, cross, length, varying,
} from 'three/tsl';

/** 默认光束色：与环上两颗汇聚光点一致的高亮暖黄；各舰仍可用 ship.json 的 phaser.color 覆盖 */
export const DEFAULT_BEAM_COLOR = '#ffd147';

// 屏幕空间保底 / LOD 常量
const MIN_OUTER_PX = 3.0;     // 光晕可见最小半径（像素），远处按住这个下限
const LOD_FULL_PX = 5.0;      // 超过这个像素半径后颗粒噪声完全恢复
const MAX_BOOST = 80;

// 由 FxLayer.render 每帧写入：focalPx = (高/2) / tan(fov/2)，相机在场景原点
const VIEW = { focalPx: 0 };

/** FxLayer 每帧渲染前调用，告诉光束当前视口的像素焦距（用于屏幕空间保底加宽） */
export function setBeamView(heightPx, fovDeg) {
  VIEW.focalPx = (heightPx * 0.5) / Math.tan((fovDeg * Math.PI) / 360);
}

// 视觉光束延伸用的临时量（避开逐帧分配）
const _extDir = new Vector3();
const _extInvQ = new Quaternion();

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

// ---------- 噪声（片元里做纵向颗粒） ----------
// 注意：必须返回标量；若返回 vec2，能量会变成 vec2，乘到 vec3 颜色上会逐通道错位（蓝紫光被染成橙色）
const hash21 = Fn(([p]) => {
  const x = dot(p, vec2(127.1, 311.7));
  return fract(sin(x).mul(43758.5453123));
});

/** 2D 值噪声，返回 0..1 */
const vnoise = Fn(([p]) => {
  const i = floor(p);
  const f = fract(p);
  const u = f.mul(f).mul(f.mul(-2.0).add(3.0));
  const a = hash21(i);
  const b = hash21(i.add(vec2(1.0, 0.0)));
  const c = hash21(i.add(vec2(0.0, 1.0)));
  const d = hash21(i.add(vec2(1.0, 1.0)));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
});

/** 4 阶分形噪声，返回 0..1 */
const fbm = Fn(([p]) => {
  let x = float(0);
  let y = float(0);
  let amp = float(0.5);
  let q = p;
  for (let i = 0; i < 4; i++) {
    x = x.add(vnoise(q).mul(amp));
    y = y.add(amp);
    q = q.mul(2.03).add(vec2(17.3, 9.1));
    amp = amp.mul(0.5);
  }
  return x.div(y);
});

/** 创建单条带的相位光束材质（每个光束一个实例，uniform 各自独立） */
function createBeamMaterial() {
  const uTime = uniform(0);
  const uIntensity = uniform(0);
  const uHead = uniform(0);
  const uLod = uniform(1);
  const uFrom = uniform(new Vector3());
  const uTo = uniform(new Vector3());
  const uDir = uniform(new Vector3(0, 0, 1));    // 光束轴向（单位向量）
  const uAxisA = uniform(new Vector3(1, 0, 0));  // 圆柱横截面两条正交轴
  const uAxisB = uniform(new Vector3(0, 1, 0));
  const uHalfW = uniform(1);
  const uLen = uniform(1);
  const uGrain = uniform(1);
  // 三档同色相颜色（亮芯 / 中段 / 外晕），线性 RGB 向量，由 setColor 的基色直接派生
  const uColorCore = uniform(new Vector3(1, 1, 1));
  const uColorMid = uniform(new Vector3(1, 1, 1));
  const uColorOuter = uniform(new Vector3(1, 1, 1));

  const material = new NodeMaterial();
  material.transparent = true;
  material.blending = AdditiveBlending;
  material.depthWrite = false;
  material.depthTest = true;
  material.side = DoubleSide;

  // 顶点：真正的圆柱面——沿轴从 from 到 to，横截面绕轴展开半径 halfW 的圆（世界即相机相对坐标）
  const ang = uv().y.mul(Math.PI * 2);
  const radial = uAxisA.mul(cos(ang)).add(uAxisB.mul(sin(ang))).mul(uHalfW);
  const worldPos = mix(uFrom, uTo, uv().x).add(radial);
  const vWorld = varying(worldPos);           // 传给片元，插值后得到圆柱表面每点的真实位置
  material.positionNode = worldPos;

  material.colorNode = Fn(() => {
    const t = uv().x;

    // 视线（相机在原点，指向片元）到光束轴线的最近距离 → 半径 0（轴心）.. 1（圆柱轮廓边缘）：
    // 用视线-轴线异面距离着色，任意视角下截面都是正圆，真正的圆柱体积感（不是平面条带）
    const viewDir = normalize(vWorld);
    const cr = cross(viewDir, uDir);
    const cl = length(cr);
    const wRaw = cr.div(max(cl, 1e-4));
    const wFallback = normalize(cross(viewDir, uAxisA));   // 视线几乎与光轴平行时的兜底
    const w = mix(wFallback, wRaw, smoothstep(0.0, 1e-4, cl));
    const r = abs(dot(uFrom, w)).div(uHalfW);
    const r2 = r.mul(r);

    // 颗粒噪声：沿世界长度取样（颗粒大小不随光束长度变化），纵向缓慢流动
    const s = t.mul(uLen);                     // 沿轴距离（世界单位）
    const gx = s.div(uGrain).sub(uTime.mul(2.4));
    const angC = uv().y.mul(4.0);              // 绕圆周相位：让雾团有环向变化
    const fine = vnoise(vec2(gx.mul(3.6), angC.mul(4.0).add(uTime.mul(0.6))));
    const coarse = fbm(vec2(gx.mul(0.55), angC.mul(1.8).sub(uTime.mul(0.35))));

    // 外晕雾状流动：第二层低频噪声漂移，与 coarse 叠加成缓慢起伏的雾团，光晕明暗轻微流动
    const drift = vnoise(vec2(gx.mul(0.30).add(uTime.mul(1.1)), angC.mul(2.4).add(uTime.mul(0.45))));
    const wisp = coarse.mul(0.55).add(drift.mul(0.45));

    // 径向剖面：细亮芯 + 柔和内晕 + 宽光晕；外缘按 sqrt(1-r²) 平滑收束到 0（圆柱体积感，无硬边）
    const core = exp(r2.mul(-190.0));
    const inner = exp(r2.mul(-18.0));
    const edge = sqrt(max(float(1.0).sub(r2), 0.0));
    const halo = exp(r2.mul(-2.4)).mul(edge);

    // 远处（uLod→0）高频颗粒退化为常量，避免亚像素闪烁；亮芯颗粒加密（更高频率与基底），中间看着密实
    const grainCore = mix(float(1.0), fine.mul(1.0).add(0.34), uLod);
    const grainInner = mix(float(1.0), coarse.mul(0.70).add(0.60), uLod);
    const grainHalo = mix(float(1.0), wisp.mul(0.95).add(0.52), uLod.mul(0.9));

    // 前端生长遮罩
    const headMask = float(1.0).sub(smoothstep(uHead.sub(0.06), uHead, t));

    // 双面圆柱前后面都会叠加（加色混合），系数按双层折半
    const energy = core.mul(grainCore).mul(0.34)
      .add(inner.mul(grainInner).mul(0.14))
      .add(halo.mul(grainHalo).mul(0.10))
      .mul(headMask)
      .mul(uIntensity);

    // 颜色随半径过渡：亮芯 → 中段 → 外晕（同色相，仅亮度递减）
    const warm = mix(uColorOuter, uColorMid, float(1.0).sub(smoothstep(0.08, 0.48, r)));
    const col = mix(warm, uColorCore, float(1.0).sub(smoothstep(0.02, 0.16, r)));
    return vec4(col.mul(energy), 1.0);
  })();

  return {
    material,
    u: {
      uTime, uIntensity, uHead, uLod, uFrom, uTo, uDir, uAxisA, uAxisB, uHalfW, uLen, uGrain,
      uColorCore, uColorMid, uColorOuter,
    },
  };
}

// 圆柱光束几何：uv.x 为轴向 0..1，uv.y 为绕圆周 0..1；真正的顶点位置在顶点着色器里算
const BEAM_SEG = 28;
const BEAM_GEO = new BufferGeometry();
{
  const pos = new Float32Array((BEAM_SEG + 1) * 2 * 3);
  const uvs = new Float32Array((BEAM_SEG + 1) * 2 * 2);
  const idx = [];
  for (let i = 0; i <= BEAM_SEG; i++) {
    const o = i * 2;
    uvs[o * 2] = 0; uvs[o * 2 + 1] = i / BEAM_SEG;
    uvs[(o + 1) * 2] = 1; uvs[(o + 1) * 2 + 1] = i / BEAM_SEG;
    if (i < BEAM_SEG) {
      const a = o, b = o + 1, c = o + 2, d = o + 3;
      idx.push(a, c, d, a, d, b);
    }
  }
  BEAM_GEO.setAttribute('position', new BufferAttribute(pos, 3));
  BEAM_GEO.setAttribute('uv', new BufferAttribute(uvs, 2));
  BEAM_GEO.setIndex(idx);
}

export class PhaserBeam extends Group {
  constructor({ width = 0.24, duration = 1.15 } = {}) {
    super();
    this.width = width;                 // 光晕半径（世界单位）；外部可随时改，下一帧生效
    this.defaultDuration = duration;
    this.from = new Vector3();
    this.to = new Vector3();
    this.time = -1000;
    this.fireTime = -1000;
    this.duration = 0;
    this.active = 0;
    this._boost = 1;
    this._baseColor = new Color(DEFAULT_BEAM_COLOR);

    const { material, u } = createBeamMaterial();
    this._u = u;
    this.material = material;
    this.mesh = new Mesh(BEAM_GEO, material);
    this.mesh.frustumCulled = false;    // 位置在顶点着色器里算，包围球不可靠
    this.add(this.mesh);

    this._applyColor();
    this.visible = false;
  }

  /** 设置光束颜色（如 '#ffd147'、'#8b3ffd'）；未传则用默认金色 */
  setColor(hex) {
    this._baseColor.set(hex || DEFAULT_BEAM_COLOR);
    this._applyColor();
  }

  /** 由基色派生同色相三档：亮芯略提亮（最大通道封顶 1 保色相）/ 中段 = 基色 / 外晕更暗 */
  _applyColor() {
    const c = this._baseColor;
    const mx = Math.max(c.r, c.g, c.b, 1e-4);
    const kCore = Math.min(1.16, 1 / mx);
    this._u.uColorCore.value.set(c.r * kCore, c.g * kCore, c.b * kCore);
    this._u.uColorMid.value.set(c.r * 0.94, c.g * 0.94, c.b * 0.94);
    this._u.uColorOuter.value.set(c.r * 0.62, c.g * 0.62, c.b * 0.62);
  }

  /** 发射。from / to 为场景坐标（相机相对，to 可延伸进舰体，由模型深度遮挡截断）。 */
  fire(from, to, duration = this.defaultDuration) {
    this.from.copy(from);
    this.to.copy(to);
    this.duration = duration;
    this.fireTime = this.time;
    this.active = 1;
    this.visible = true;
    this._sync();
    this._u.uHead.value = 0;
    this._u.uIntensity.value = 0;
  }

  /** 每帧跟随移动的起点 / 终点（光束根部沿环面滑动追目标 / 转向限速）
   *  调用方在 update() 之后才 setEndpoints，这里必须立即 _sync()，否则 uniform 落后一帧，拖视角时发射点会飘 */
  setEndpoints(from, to) {
    this.from.copy(from);
    this.to.copy(to);
    this._sync();
  }

  stopNow() {
    this.fireTime = -1e9;
    this.active = 0;
    this.visible = false;
    this._u.uIntensity.value = 0;
  }

  /** 把端点/宽度/视口状态同步到 uniform（无几何重建、无对象分配） */
  _sync() {
    const f = this.from, t = this.to;
    const dx = t.x - f.x, dy = t.y - f.y, dz = t.z - f.z;
    const len2 = dx * dx + dy * dy + dz * dz;
    const len = Math.sqrt(len2);
    const U = this._u;
    U.uFrom.value.copy(f);
    U.uTo.value.copy(t);
    U.uLen.value = Math.max(len, 1e-3);
    U.uGrain.value = Math.max(0.05, this.width * 0.16);

    // 圆柱轴向 + 横截面两正交轴（圆柱旋转对称，两轴朝向任取）
    let ix = 0, iy = 0, iz = 1;
    if (len2 > 1e-10) { ix = dx / len; iy = dy / len; iz = dz / len; }
    let ax, ay, az;
    if (Math.abs(iy) < 0.9) { ax = -iz; ay = 0; az = ix; }
    else { ax = 0; ay = -iz; az = iy; }
    let al = Math.sqrt(ax * ax + ay * ay + az * az);
    if (al < 1e-6) { ax = 1; ay = 0; az = 0; al = 1; }
    ax /= al; ay /= al; az /= al;
    const bx = iy * az - iz * ay;
    const by = iz * ax - ix * az;
    const bz = ix * ay - iy * ax;
    U.uDir.value.set(ix, iy, iz);
    U.uAxisA.value.set(ax, ay, az);
    U.uAxisB.value.set(bx, by, bz);

    // 视距：取原点到线段的最近点，仅用于屏幕空间保底与颗粒 LOD
    let near = 1;
    if (len2 > 1e-10) {
      let tt = -(f.x * dx + f.y * dy + f.z * dz) / len2;
      tt = tt < 0 ? 0 : tt > 1 ? 1 : tt;
      const nx = f.x + dx * tt, ny = f.y + dy * tt, nz = f.z + dz * tt;
      near = Math.max(1, Math.sqrt(nx * nx + ny * ny + nz * nz));
    }

    // 屏幕空间保底：光晕半径太小时按距离加宽；颗粒按屏幕像素做 LOD
    let boost = 1, lod = 1;
    if (VIEW.focalPx > 0) {
      const pxPerUnit = VIEW.focalPx / near;
      const outerPx = this.width * pxPerUnit;
      boost = Math.min(MAX_BOOST, Math.max(1, MIN_OUTER_PX / Math.max(outerPx, 1e-4)));
      lod = Math.min(1, Math.max(0, (outerPx * boost - MIN_OUTER_PX) / LOD_FULL_PX));
    }
    this._boost = boost;
    U.uHalfW.value = this.width * boost;
    U.uLod.value = lod;
  }

  update(dt) {
    this.time += dt;
    if (!this.visible) return;
    this._sync();
    const t = this.time - this.fireTime;
    if (t < 0) return;

    const grow = 0.08;                     // 从炮口向外生长到目标
    const fade = 0.32;                     // 末端淡出
    const head = grow > 0 ? Math.min(1, t / grow) : 1;
    const fadeOut = Math.max(0, (t - this.duration) / fade);

    let env;
    if (fadeOut < 0.3) env = 1;
    else if (fadeOut < 0.7) env = 1 - (fadeOut - 0.3) / 0.4;
    else env = 0;
    env *= 1 - 0.12 * Math.min(1, fadeOut / 0.3);   // 淡出前段轻微衰减

    const U = this._u;
    U.uTime.value = this.time;
    U.uHead.value = head;
    U.uIntensity.value = env * Math.pow(1 / Math.max(1, this._boost), 0.30);
    this.active = Math.max(0, env);

    if (t > this.duration + fade + 0.2) {
      this.visible = false;
      this.active = 0;
      U.uIntensity.value = 0;
    }
  }
}
