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
 * 颜色：默认是银河级等“黄色光束”的金色（DEFAULT_COLOR），其他舰船通过 setColor 按比例染色，行为与以前一致。
 */
import {
  Group, Mesh, BufferGeometry, BufferAttribute, Vector3, Quaternion, Color,
  AdditiveBlending, DoubleSide,
} from 'three';
import { NodeMaterial } from 'three/webgpu';
import {
  Fn, uniform, uv, vec2, vec3, vec4, float, mix, exp, abs, smoothstep,
  fract, floor, dot, sin,
} from 'three/tsl';

/** 默认光束色（原黄色 #ffd66b 改为截图里的纯正金琥珀色；各舰仍可用 ship.json 的 phaser.color 覆盖） */
export const DEFAULT_BEAM_COLOR = '#ffb43c';
const _DEFAULT_TINT = new Color(DEFAULT_BEAM_COLOR);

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
const hash21 = Fn(([p]) => {
  const q = vec2(
    dot(p, vec2(127.1, 311.7)),
    dot(p, vec2(269.5, 183.3)),
  );
  return fract(sin(q).mul(43758.5453123));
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
  const uSide = uniform(new Vector3(1, 0, 0));
  const uHalfW = uniform(1);
  const uLen = uniform(1);
  const uGrain = uniform(1);
  // 金色系三档：白热芯 / 金黄中段 / 琥珀外晕（叠加混合 + 泛光后呈现截屏的质感）
  const uColorCore = uniform(new Color('#fff2cc'));
  const uColorMid = uniform(new Color('#ffc95e'));
  const uColorOuter = uniform(new Color('#e28c1f'));
  const uTint = uniform(new Color(1, 1, 1));

  const material = new NodeMaterial();
  material.transparent = true;
  material.blending = AdditiveBlending;
  material.depthWrite = false;
  material.depthTest = true;
  material.side = DoubleSide;

  // 顶点：展成一条从 from 到 to、沿 side 展开 ±halfW 的相机朝向条带（世界即相机相对坐标）
  material.positionNode = mix(uFrom, uTo, uv().x).add(uSide.mul(uv().y.mul(uHalfW)));

  material.colorNode = Fn(() => {
    const u = uv().x;
    const v = uv().y;
    const r = abs(v);          // 0（轴心）.. 1（光晕外缘）
    const r2 = r.mul(r);

    // 颗粒噪声：沿世界长度取样（颗粒大小不随光束长度变化），纵向缓慢流动
    const gx = u.mul(uLen).div(uGrain).sub(uTime.mul(2.4));
    const fine = vnoise(vec2(gx.mul(2.6), v.mul(4.6).add(uTime.mul(0.6))));
    const coarse = fbm(vec2(gx.mul(0.55), v.mul(1.5).sub(uTime.mul(0.35))));

    // 径向剖面：细亮芯 + 柔和内晕 + 宽光晕；光晕在 r=1 前平滑归零，无硬边
    const core = exp(r2.mul(-170.0));
    const inner = exp(r2.mul(-20.0));
    const halo = exp(r2.mul(-4.4)).mul(float(1.0).sub(smoothstep(0.55, 1.0, r)));

    // 远处（uLod→0）高频颗粒退化为常量，避免亚像素闪烁
    const grainCore = mix(float(1.0), fine.mul(1.75).add(0.18), uLod);
    const grainInner = mix(float(1.0), coarse.mul(0.62).add(0.69), uLod);
    const grainHalo = mix(float(1.0), coarse.mul(0.5).add(0.75), uLod.mul(0.7));

    // 前端生长遮罩
    const headMask = float(1.0).sub(smoothstep(uHead.sub(0.06), uHead, u));

    const energy = core.mul(grainCore).mul(1.9)
      .add(inner.mul(grainInner).mul(0.55))
      .add(halo.mul(grainHalo).mul(0.28))
      .mul(headMask)
      .mul(uIntensity);

    // 颜色随半径过渡：白热芯 → 金黄 → 琥珀外晕
    const warm = mix(uColorOuter, uColorMid, float(1.0).sub(smoothstep(0.08, 0.48, r)));
    const col = mix(warm, uColorCore, float(1.0).sub(smoothstep(0.02, 0.16, r))).mul(uTint);
    return vec4(col.mul(energy), 1.0);
  })();

  return {
    material,
    u: {
      uTime, uIntensity, uHead, uLod, uFrom, uTo, uSide, uHalfW, uLen, uGrain,
      uColorCore, uColorMid, uColorOuter, uTint,
    },
  };
}

// 单条带几何：4 个顶点（沿 uv.x 0..1，横跨 uv.y -1..1），位置在顶点着色器里算
const BEAM_GEO = new BufferGeometry();
BEAM_GEO.setAttribute('position', new BufferAttribute(new Float32Array(12), 3));
BEAM_GEO.setAttribute('uv', new BufferAttribute(new Float32Array([
  0, -1, 1, -1, 1, 1, 0, 1,
]), 2));
BEAM_GEO.setIndex([0, 1, 2, 0, 2, 3]);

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
    this._tintColor = new Color(DEFAULT_BEAM_COLOR);

    const { material, u } = createBeamMaterial();
    this._u = u;
    this.material = material;
    this.mesh = new Mesh(BEAM_GEO, material);
    this.mesh.frustumCulled = false;    // 位置在顶点着色器里算，包围球不可靠
    this.add(this.mesh);

    this._applyColor();
    this.visible = false;
  }

  /** 设置光束颜色（如 '#ffb43c'、'#25cc0f'）；未传则用默认金色 */
  setColor(hex) {
    this._tintColor.set(hex || DEFAULT_BEAM_COLOR);
    this._applyColor();
  }

  _applyColor() {
    const c = this._tintColor;
    this._u.uTint.value.setRGB(
      Math.min(4, c.r / Math.max(1e-4, _DEFAULT_TINT.r)),
      Math.min(4, c.g / Math.max(1e-4, _DEFAULT_TINT.g)),
      Math.min(4, c.b / Math.max(1e-4, _DEFAULT_TINT.b)),
    );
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

  /** 每帧跟随移动的起点 / 终点（光束根部沿环面滑动追目标 / 转向限速） */
  setEndpoints(from, to) {
    this.from.copy(from);
    this.to.copy(to);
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
    U.uGrain.value = Math.max(0.05, this.width * 0.30);

    // 相机位于场景原点：取原点到线段的最近点作为视线参考，构造与相机朝向垂直的侧向量
    let sx = 0, sy = 0, sz = 0, near = 1;
    if (len2 > 1e-10) {
      let tt = -(f.x * dx + f.y * dy + f.z * dz) / len2;
      tt = tt < 0 ? 0 : tt > 1 ? 1 : tt;
      const nx = f.x + dx * tt, ny = f.y + dy * tt, nz = f.z + dz * tt;
      near = Math.max(1, Math.sqrt(nx * nx + ny * ny + nz * nz));
      const ix = dx / len, iy = dy / len, iz = dz / len;
      const vx = nx / near, vy = ny / near, vz = nz / near;
      sx = iy * vz - iz * vy;
      sy = iz * vx - ix * vz;
      sz = ix * vy - iy * vx;
      let sl = Math.sqrt(sx * sx + sy * sy + sz * sz);
      if (sl < 1e-3) {
        // 光束几乎沿视线方向：改用与 X 轴的叉积（仍退化则用与 Y 轴的叉积）
        sx = 0; sy = iz; sz = -iy;
        sl = Math.sqrt(sx * sx + sy * sy + sz * sz);
        if (sl < 1e-3) {
          sx = -iz; sy = 0; sz = ix;
          sl = Math.sqrt(sx * sx + sy * sy + sz * sz);
        }
      }
      if (sl > 1e-6) { sx /= sl; sy /= sl; sz /= sl; }
    }
    U.uSide.value.set(sx, sy, sz);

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
