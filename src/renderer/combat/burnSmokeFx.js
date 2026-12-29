// 舰体「统一燃烧斑」的烟柱粒子：从燃烧斑中心沿表面法线向外冒出的烟尘柱
// （外圈焦黑 + 中心火焰画在舰壳材质上，见 hullBurn.js；本文件只负责往外冒的烟尘）。
//
// 视觉目标（对齐参考截图）：火点正上方一股连续的橙褐色烟尘被火焰照亮——
//   根部窄、亮黄橙（紧贴火点的烟被烧得发亮）→ 中段橙褐、略散 → 上段被风吹弯成弧线、
//   越往上越粗越淡，尾段变成暗灰褐的稀薄烟，边缘被湍流撕成絮状。
//
// 连续性/层次做法（之前“一团一团”的根因是 40 颗互相分开的烟团 + 每团随机相位）：
//  - 相位用黄金比例分层（fract(i * 0.618)）：任意 LOD 前缀都均匀铺满 0..1 的整条生命周期，
//    不会结成团；颗数提高到 PLUME_PUFFS，单颗透明度压低、尺寸放大到互相叠压 4~6 层 → 连续体积烟柱；
//  - 每颗烟团用高斯式径向衰减 + 双频滚动噪声做花絮与撕边，叠起来自然出现明暗层次，而不是硬边圆球；
//  - 颜色沿生命周期连续四段渐变（亮黄橙 → 橙 → 橙褐 → 暗灰褐），并叠加噪声明暗，
//    形成“被火照亮的根部 / 暖橙主体 / 暗烟尾段”三层。
//
// 性能 / LOD 约定：
//  - 所有燃烧斑共用「一个材质 + 每斑一个实例化 Sprite（count=PLUME_PUFFS，1 次 draw call）」，
//    着色器用 TSL range()（逐实例随机）生成整根持续烟柱，不需要 JS 每帧逐粒子更新；
//  - 全局池上限 170 根：视野内每艘燃烧舰至少 1 根主烟柱，近舰再补副烟柱（LOD 见 CombatSystem._updateBurnFx）；
//  - 烟柱 Sprite 的 object.scale 直接设成该斑的焦黑半径 R（米），着色器里的位移/尺寸都以 R 为单位；
//  - 每根烟柱的尺寸/种子/强度/法线/弯曲方向走 uniform.onObjectUpdate 从 sprite.userData 读取。
import { Sprite, Vector3, NormalBlending } from 'three';
import { SpriteNodeMaterial } from 'three/webgpu';
import {
  uniform, range, uv, color, vec3, float, mix, smoothstep, sin, cos, time,
  mx_noise_float, fract, instanceIndex, step, length, clamp, abs,
} from 'three/tsl';

export const PLUME_PUFFS = 88;      // 每根烟柱的烟团实例数（单次 draw call；密度高 + 低单颗透明度 → 连续烟柱）
const PLUME_PERIOD = 2.4;           // 一颗烟团从火点飘到消散的周期（秒）

let _plumeMat = null;

function plumeMaterial() {
  if (_plumeMat) return _plumeMat;

  // 每根烟柱（= 一个 Sprite 对象）独立的数据，由 onObjectUpdate 在渲染前写入
  const seedU = uniform(0);
  const powerU = uniform(1);
  const nrmU = uniform(new Vector3(0, 1, 0));   // 舰体局部法线（= 烟柱喷出方向）
  const bendU = uniform(0);                     // 烟柱整体弯曲方位角（绕法线）
  const countU = uniform(PLUME_PUFFS);          // LOD：只显示前 countU 个烟团

  // ---- 逐实例随机（同一 Sprite 的 count 个实例各有一套固定随机数）----
  const instId = float(instanceIndex);
  const keep = step(instId, countU.sub(0.5));
  // 黄金比例分层相位：前 N 个实例在整条生命周期上也近似均匀分布 → 任何 LOD 档位都不结团
  const ph = fract(instId.mul(0.61803398875).add(range(0, 1).mul(0.035)));
  const rLat = range(0.35, 0.95);      // 侧向散开倍数（根部收拢，顶部散开）
  const rTh = range(0, 6.2831853);     // 侧向方位角
  const rSz = range(0.80, 1.14);       // 烟团大小倍数
  const rRot = range(0, 6.2831853);    // 每颗烟团纹理的随机旋转角（避免 88 颗纹理同向而糊成均匀雾）
  const rSp = range(0.86, 1.16);       // 上升速度倍数
  const rBend = range(0.86, 1.08);     // 随风弯曲程度倍数（偏差收小，整柱一起弯成弧线）

  // 周期 t ∈ [0,1)：0 = 刚从火里冒出，1 = 完全消散（两端透明都压到 0，循环无缝）
  const t = fract(time.div(PLUME_PERIOD).add(ph));

  // ---- 位移（单位 = 焦黑半径 R；Sprite 对象 scale = R，由 modelMatrix 统一缩放）----
  // 缓出上升：起步快、越往上越慢
  const rise = float(1).sub(float(1).sub(t).pow(1.6)).mul(6.4).mul(rSp);
  // 切平面基：由法线构造稳定的两根正交切向
  const nrm = nrmU.normalize();
  const ref = mix(vec3(0.0, 1.0, 0.0), vec3(1.0, 0.0, 0.0), step(0.9, abs(nrm.y)));
  const tan = nrm.cross(ref).normalize();
  const bit = nrm.cross(tan).normalize();
  const th = rTh.add(seedU.mul(6.2831853));
  const latDir = tan.mul(cos(th)).add(bit.mul(sin(th)));
  const bendDir = tan.mul(cos(bendU)).add(bit.mul(sin(bendU)));
  // 根部紧贴火点、往上才慢慢散开
  const lat = t.pow(2.1).mul(2.5).mul(rLat);
  // 整体弯曲：向上飘时被“风”带向一侧（截图里烟柱是斜弯着飘走的弧线）
  // 整柱像被风吹歪：弯曲更早出现、幅度更大，且每根烟柱的歪斜程度按 seed 随机（0.7~1.6 倍）
  const leanAmt = float(0.7).add(fract(seedU.mul(7.31).add(0.17)).mul(0.9));
  const bend = t.pow(1.3).mul(8.6).mul(rBend).mul(leanAmt);
  // 整柱一起缓慢左右摆动的弧线（相位只跟 seed/t 有关，不按烟团随机 → 不抖不扭成 S 形）
  const wobPh = seedU.mul(11.7);
  const wob = tan.mul(sin(t.mul(4.2).add(wobPh)).mul(0.11).mul(t))
    .add(bit.mul(cos(t.mul(3.3).add(wobPh.mul(1.3))).mul(0.09).mul(t)));

  const offset = nrm.mul(rise)
    .add(latDir.mul(lat))
    .add(bendDir.mul(bend))
    .add(wob);

  const mat = new SpriteNodeMaterial();
  mat.positionNode = offset;

  // 烟团从小长大：根部直径 ≈ 1.05R（略宽于火点），尾段 ≈ 4.2R；keep 控制 LOD 实例开关
  const grow = smoothstep(0.0, 0.055, t);
  const puffSize = float(1.24).add(t.pow(0.9).mul(3.16)).mul(rSz).mul(keep).mul(grow);
  mat.scaleNode = puffSize;

  // ---- 颜色：根部亮黄橙（被火照亮）→ 橙 → 橙褐 → 尾段暗灰褐烟 ----
  // fx 层是加色合成回主画面的，根部不能过亮发白（多颗叠压会糊成白炽光盖住舰壳火斑）
  let col = mix(color(0xffd486), color(0xe5852f), smoothstep(0.02, 0.18, t));
  col = mix(col, color(0xa05a2b), smoothstep(0.18, 0.50, t));
  col = mix(col, color(0x3d2e29), smoothstep(0.50, 1.0, t));

  // ---- 透明度：高斯式径向衰减 + 双频噪声做絮状层次与撕边（不是硬边圆球）----
  const uv2 = uv();
  const duv = uv2.sub(0.5);
  const cr = cos(rRot);
  const sr = sin(rRot);
  // 每颗烟团按自己的角度旋转纹理坐标
  const suv = vec3(duv.x.mul(cr).sub(duv.y.mul(sr)).add(0.5), duv.x.mul(sr).add(duv.y.mul(cr)).add(0.5), 0.0);
  const rr = length(duv).mul(2.0);               // 0 = 中心，1 = 贴片边缘
  const soft = clamp(float(1.0).sub(rr), 0.0, 1.0).pow(1.35);
  const n1 = mx_noise_float(suv.mul(3.6).add(vec3(0.0, 0.0, 1.0)).add(vec3(
    0.0, 0.0, time.mul(0.6).add(seedU.mul(31.7)).add(ph.mul(17.0)),
  ))).mul(0.5).add(0.5);
  const n2 = mx_noise_float(suv.mul(8.2).add(vec3(3.7, 1.3, 0.0)).add(vec3(
    0.0, 0.0, time.mul(1.05).add(seedU.mul(19.3)).add(ph.mul(29.0)),
  ))).mul(0.5).add(0.5);
  const n = n1.mul(0.6).add(n2.mul(0.4));
  // 噪声把外圈撕成絮状：边缘处噪声低的地方直接透明；对比度拉高 → 团絮感明显而不是均匀雾
  const ragged = smoothstep(0.16, 0.86,
    float(1.0).sub(rr).add(n1.sub(0.5).mul(0.78)).add(n2.sub(0.5).mul(0.42)));
  const mask = soft.mul(float(0.16).add(float(1.12).mul(ragged)));
  const fadeIn = smoothstep(0.0, 0.05, t);
  const fadeOut = float(1.0).sub(smoothstep(0.42, 1.0, t));
  // 根部被火照亮：更浓更亮，往上逐渐稀薄
  const rootBoost = float(1.0).add(float(0.55).mul(float(1.0).sub(smoothstep(0.0, 0.24, t))));
  const env = fadeIn.mul(fadeOut).mul(mask).mul(rootBoost).mul(powerU).mul(keep).mul(0.15);
  mat.opacityNode = env;
  // 烟尘翻滚明暗：中心略亮、絮边略暗，叠出层次
  const shade = float(0.42).add(n.mul(1.05)).add(float(0.16).mul(float(1.0).sub(rr)));
  mat.colorNode = col.mul(shade).mul(rootBoost.mul(0.35).add(0.85));

  mat.blending = NormalBlending;   // fx 层渲染是加色合成回主画面（暗烟不会压黑背景）
  mat.transparent = true;
  mat.depthWrite = false;
  mat.depthTest = true;

  seedU.onObjectUpdate((frame) => {
    const st = frame?.object?.userData?.__burnPlume;
    if (!st) return;
    seedU.value = st.seed;
    powerU.value = st.power;
    nrmU.value.copy(st.nrm);
    bendU.value = st.bend;
    countU.value = st.puffs;
  });

  _plumeMat = { mat };
  return _plumeMat;
}

/**
 * 统一燃烧斑烟柱池（全局共享，挂在 fx 场景里）。
 * 每帧由 CombatSystem._updateBurnFx 调 sync() 重新分配：最近的燃烧斑优先拿到烟柱，其余隐藏。
 */
export class BurnSmokeFx {
  constructor({ parent, count = 24 } = {}) {
    this.parent = parent || null;
    this.count = count;
    const { mat } = plumeMaterial();
    this.mat = mat;
    this.sprites = [];
    for (let i = 0; i < count; i++) {
      const sp = new Sprite(mat);
      sp.count = PLUME_PUFFS;                  // 实例化烟团（固定，避免运行时重建管线）
      sp.frustumCulled = false;                // 位移在着色器里算，包围球不可靠
      sp.renderOrder = 2;
      sp.visible = false;
      sp.userData.__burnPlume = {
        seed: 0, power: 0, puffs: PLUME_PUFFS, bend: 0, nrm: new Vector3(0, 1, 0),
      };
      this.parent?.add(sp);
      this.sprites.push(sp);
    }
    this._n = 0;
  }

  /**
   * @param {Array<{ pos: Vector3, quat: Quaternion, nrm: Vector3, r: number, seed: number, power: number, puffs: number }>} list
   */
  sync(list) {
    const n = Math.min(list.length, this.sprites.length);
    for (let i = 0; i < this.sprites.length; i++) {
      const sp = this.sprites[i];
      if (i >= n) {
        if (sp.visible) sp.visible = false;
        continue;
      }
      const it = list[i];
      const st = sp.userData.__burnPlume;
      sp.position.copy(it.pos);
      sp.quaternion.copy(it.quat);
      sp.scale.setScalar(Math.max(0.5, it.r));   // 着色器内偏移/尺寸以 R 为单位
      st.seed = it.seed;
      st.power = it.power;
      st.nrm.copy(it.nrm);
      st.bend = it.bend ?? 0;
      st.puffs = it.puffs;
      sp.visible = it.power > 0.01 && it.puffs > 0;
    }
    this._n = n;
  }

  hideAll() {
    for (const sp of this.sprites) sp.visible = false;
    this._n = 0;
  }
}

// 每个 fx 场景只建一套烟柱池（切换玩家舰重建 CombatSystem 时复用，不重复加对象）
const _burnSmokeByFx = new WeakMap();
export function getBurnSmokeFx(fx) {
  if (!fx) return null;
  let inst = _burnSmokeByFx.get(fx);
  if (!inst) {
    inst = new BurnSmokeFx({ parent: fx.scene ?? fx, count: 170 });   // 对齐 CombatSystem.BURN_PLUME_MAX：每艘着火舰都有烟
    _burnSmokeByFx.set(fx, inst);
  }
  return inst;
}
