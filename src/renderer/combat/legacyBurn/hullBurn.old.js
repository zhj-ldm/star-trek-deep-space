// 舰体表面损伤着色（燃烧斑 + 焦黑痕）：都直接画在舰体材质上，不额外挂平面贴片。
// 设计要点：
//  - 火斑/焦痕用舰体局部坐标定义（片元世界坐标经 frame 的逆矩阵换算回舰体局部），
//    只在真实舰体片元上出效果：曲面/缝隙自动贴合，没有模型的地方不会冒出亮片；
//  - 火焰：两道 Perlin 噪声（热度 + 细节）驱动形变与闪烁，暗红 → 橙 → 黄白三段配色，
//    圆形径向衰减、纯发光叠加（只加进 emissiveNode，不改舰体底色）；
//  - 焦痕：与 scorch_preview.html 同一套六层程序化分层（热影响环 → 烟灰晕 → 放射喷溅
//    → 焦黑层 → 碳化核心 → 灰烬散点），挂在 colorNode 上压暗底色，并用 matte 提高粗糙度、
//    压低金属度，做出烧蚀后哑光发黑的质感；
//  - 每艘舰首次受损伤时把舰壳材质克隆一份并注入节点，之后永久保留这份克隆
//    （反复替换材质会在 three 的渲染对象表里累积旧 RenderObject），熄灭只把斑块清零；
//  - 火斑与焦痕位置都按舰体外壳三角形面积加权采样（按舰型缓存），全舰表面随机、
//    不跟随命中点，且新增时避开已有火斑/焦痕，不挤在同一处；寿命 5 分钟，末尾淡出。
import { Matrix4, Vector4, Vector3, DataTexture, RGBAFormat, RepeatWrapping, LinearFilter } from 'three';
import {
  uniform, uniformArray, vec2, vec3, vec4, float, mix, smoothstep, Fn, If, Loop,
  time, positionWorld, materialEmissive, materialColor, materialRoughness, materialMetalness,
  color, mx_noise_float, abs, max, clamp, floor, fract, dot, length, normalize, cross,
  step, sin, cos, texture,
} from 'three/tsl';

const MAX_PATCHES = 10;
const MAX_SCORCH = 10;
const SAMPLE_COUNT = 192;

/* ---------------- 焦痕用的 2D 噪声驱动 ---------------- */

const hash12 = Fn(([p]) => {
  const p3 = fract(vec3(p.x, p.y, p.x).mul(0.1031));
  const q = p3.add(vec3(dot(p3, p3.yzx.add(vec3(33.33)))));
  return fract(q.x.add(q.y).mul(q.z));
});

// 焦痕的六层图案需要大量 fbm/vnoise 采样，原先是逐片元内联 hash12 值噪声：
// 每槽位内联 ~140 次值噪声，整个材质生成的 WGSL 极大，每出现一种新的舰壳材质变体
// 都要同步编译几百毫秒（战斗中拖视角的大卡顿来源）。
// 改成 256×256 可平铺噪声纹理（R = 4 层 fbm，G = 单层值噪声，B = 另一 seed 的单层值噪声），
// 着色器里一次纹理采样替代整段 hash 运算；频率/外观与原子噪声一致（1 噪声单位 = 16 texel）。
const NOISE_SIZE = 256;
const NOISE_PERIOD = 16;            // 纹理平铺周期（噪声单位）
const NOISE_UV = 1 / NOISE_PERIOD;

function _latticeHash(ix, iy, seed) {
  let h = Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(seed, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function _latticeNoise(x, y, cells, seed) {
  // x/y ∈ [0, NOISE_SIZE)，按 cells×cells 周期格点做平滑值噪声
  const fx = (x / NOISE_SIZE) * cells;
  const fy = (y / NOISE_SIZE) * cells;
  const ix = Math.floor(fx), iy = Math.floor(fy);
  const tx = fx - ix, ty = fy - iy;
  const sx = tx * tx * (3 - 2 * tx);
  const sy = ty * ty * (3 - 2 * ty);
  const wrap = (v) => ((v % cells) + cells) % cells;
  const v00 = _latticeHash(wrap(ix), wrap(iy), seed);
  const v10 = _latticeHash(wrap(ix + 1), wrap(iy), seed);
  const v01 = _latticeHash(wrap(ix), wrap(iy + 1), seed);
  const v11 = _latticeHash(wrap(ix + 1), wrap(iy + 1), seed);
  const a = v00 + (v10 - v00) * sx;
  const b = v01 + (v11 - v01) * sx;
  return a + (b - a) * sy;
}

let _noiseTex = null;
function noiseTexture() {
  if (_noiseTex) return _noiseTex;
  const N = NOISE_SIZE;
  const data = new Uint8Array(N * N * 4);
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      // 与原 fbm2 相同的 4 层权重（0.5 / 0.25 / 0.125 / 0.0625）与倍频
      const fbm = _latticeNoise(x, y, 16, 1) * 0.5
        + _latticeNoise(x, y, 32, 2) * 0.25
        + _latticeNoise(x, y, 64, 3) * 0.125
        + _latticeNoise(x, y, 128, 4) * 0.0625;
      const i = (y * N + x) * 4;
      data[i] = Math.round(fbm * 255);
      data[i + 1] = Math.round(_latticeNoise(x, y, 16, 5) * 255);
      data[i + 2] = Math.round(_latticeNoise(x, y, 48, 6) * 255);
      data[i + 3] = 255;
    }
  }
  _noiseTex = new DataTexture(data, N, N, RGBAFormat);
  _noiseTex.wrapS = _noiseTex.wrapT = RepeatWrapping;
  _noiseTex.magFilter = _noiseTex.minFilter = LinearFilter;
  _noiseTex.generateMipmaps = false;
  _noiseTex.needsUpdate = true;
  return _noiseTex;
}

const fbm2 = (p) => texture(noiseTexture(), p.mul(NOISE_UV)).r;
const vnoise2 = (p) => texture(noiseTexture(), p.mul(NOISE_UV)).g;

/* ---------------- 焦痕着色节点 ---------------- */

/**
 * 焦痕颜色节点：输入原底色，叠加所有焦痕层，返回 vec4(albedo.rgb, matte)。
 * 每个槽位用 If 做 3D 距离粗筛，远处片元不进噪声计算；整段包在 If(active) 里。
 * 焦痕数据：A = (中心xyz, 有效半径)，B = (旋转, 拉伸, 强度, seed)，N = 采样点法线。
 */
function buildScorchNode(shipInv, scorchA, scorchB, scorchN, active, bindArray) {
  const aNode = uniformArray(scorchA, 'vec4');
  const bNode = uniformArray(scorchB, 'vec4');
  const nNode = uniformArray(scorchN, 'vec4');
  bindArray?.({ node: aNode, key: 'scorchA' });
  bindArray?.({ node: bNode, key: 'scorchB' });
  bindArray?.({ node: nNode, key: 'scorchN' });

  const scorch = Fn(() => {
    // 注意：带贴图的材质 materialColor 是 vec4（color(vec3) × map(vec4) 被提升成 vec4），
    // 必须显式取 .rgb 变成 vec3：否则末尾 vec4(col, 1-spec) 会拼出 5 个分量，
    // TSL 报 "Length of parameters exceeds maximum length of function 'vec4()'"：
    // 返回值退化成 vec4(col)，w 变成贴图 alpha(=1)，matte 恒为 1（粗糙度/金属度全错）。
    const col = materialColor.rgb.toVar();
    const spec = float(1.0).toVar();
    If(active.greaterThan(0.5), () => {
      const p = shipInv.mul(vec4(positionWorld, 1.0)).xyz;
      Loop(MAX_SCORCH, ({ i }) => {
        const A = aNode.element(i);
        const B = bNode.element(i);
        const N = nNode.element(i).xyz;
        If(A.w.greaterThan(1e-4), () => {
          If(B.z.greaterThan(0.001), () => {
            const d = p.sub(A.xyz);
            If(dot(d, d).lessThan(A.w.mul(A.w).mul(10.0)), () => {
              // 只烧在贴痕这一侧的表面：法线方向的偏移太大（背面/平行层）直接跳过
              If(abs(dot(d, N)).lessThan(A.w.mul(0.95)), () => {
                // 以采样点法线建切平面，焦痕图案投影在切平面上
                const nrm = normalize(N).toVar();
                const ref = mix(vec3(0.0, 1.0, 0.0), vec3(1.0, 0.0, 0.0), step(0.9, abs(nrm.y))).toVar();
                const tan = normalize(cross(nrm, ref)).toVar();
                const bit = normalize(cross(nrm, tan)).toVar();
                const q0 = vec2(dot(d, tan), dot(d, bit));
                const cr = cos(B.x);
                const sr = sin(B.x);
                const qx = q0.x.mul(cr).add(q0.y.mul(sr));
                const qy = q0.y.mul(cr).sub(q0.x.mul(sr));
                const u = vec2(qx.mul(B.y), qy.div(B.y)).div(A.w).toVar();
                const r = length(u).toVar();
                const dir = u.div(max(r, 1e-4)).toVar();
                const strength = B.z;
                const so = vec2(B.w.mul(17.13), B.w.mul(9.71)).toVar();

                const nLow = fbm2(u.mul(1.25).add(so)).toVar();
                const nMid = fbm2(u.mul(2.75).add(so.mul(1.7)).add(vec2(5.3, 5.3))).toVar();
                const nHi = fbm2(u.mul(7.2).add(so.mul(0.7)).add(vec2(9.1, 9.1))).toVar();
                const angA = vnoise2(dir.mul(3.3).add(so.mul(0.6)).add(vec2(1.3, 1.3))).toVar();
                const angB = vnoise2(dir.mul(7.6).add(so.mul(0.3)).add(vec2(4.2, 4.2))).toVar();
                const angC = vnoise2(dir.mul(19.0).add(so.mul(0.8)).add(vec2(11.0, 11.0))).toVar();

                // 1) 热影响环：高温氧化后的回火色（禾黄 → 暗褐紫 → 钢蓝灰）
                const rwT = r.add(nMid.sub(0.5).mul(0.62)).add(nLow.sub(0.5).mul(0.40))
                  .add(angA.sub(0.5).mul(0.34)).toVar();
                const ring = smoothstep(0.60, 1.00, rwT)
                  .mul(float(1.0).sub(smoothstep(1.06, 1.46, rwT))).toVar();
                const tp = clamp(rwT.sub(0.74).div(0.86), 0.0, 1.0).toVar();
                const temper0 = mix(vec3(0.34, 0.26, 0.13), vec3(0.22, 0.155, 0.175), smoothstep(0.0, 0.42, tp));
                const temper = mix(temper0, vec3(0.125, 0.155, 0.205), smoothstep(0.38, 0.85, tp)).toVar();
                const tA = ring.mul(float(0.18).add(float(0.82).mul(smoothstep(0.22, 0.78, nMid))))
                  .mul(0.66).mul(strength).toVar();
                col.assign(mix(col, col.mul(0.42).add(temper.mul(0.58)), tA));
                spec.assign(spec.mul(float(1.0).sub(tA.mul(0.35))));

                // 2) 烟灰晕：大范围云团状熏黑，外沿略微拖出烟舌
                const wS = fbm2(u.mul(1.45).add(so).add(vec2(2.1, 2.1))).sub(0.5).mul(1.05)
                  .add(fbm2(u.mul(3.1).add(so.mul(2.3)).add(vec2(1.7, 1.7))).sub(0.5).mul(0.50))
                  .add(angA.sub(0.5).mul(0.34)).toVar();
                const soot0 = float(1.0)
                  .sub(smoothstep(0.26, 1.55, r.add(wS.mul(smoothstep(0.05, 0.55, r))))).toVar();
                const soot = soot0.mul(float(0.45).add(float(0.55).mul(clamp(nMid.mul(1.45), 0.0, 1.0)))).toVar();
                const sootCol = mix(vec3(0.094, 0.076, 0.062), vec3(0.028, 0.023, 0.020), smoothstep(0.1, 1.0, r)).toVar();
                const sootA = clamp(soot, 0.0, 1.0).mul(0.72).mul(strength).toVar();
                col.assign(mix(col, sootCol, sootA));
                spec.assign(spec.mul(float(1.0).sub(sootA.mul(0.88))));

                // 3) 放射喷溅：贴着焦黑外缘甩出的短促烟尘拖痕，断续不连贯
                const streak = max(
                  smoothstep(0.66, 0.90, angC),
                  smoothstep(0.60, 0.86, angB).mul(0.50),
                ).toVar();
                const spRadial = smoothstep(0.60, 0.88, r)
                  .mul(float(1.0).sub(smoothstep(0.92, 1.50,
                    r.add(nMid.sub(0.5).mul(0.45)).add(angA.sub(0.5).mul(0.30))))).toVar();
                const spA = streak.mul(spRadial)
                  .mul(float(0.30).add(float(0.70).mul(smoothstep(0.30, 0.62, nHi))))
                  .mul(0.42).mul(strength).toVar();
                col.assign(mix(col, vec3(0.050, 0.039, 0.031), spA));
                spec.assign(spec.mul(float(1.0).sub(spA.mul(0.80))));

                // 4) 焦黑层：褐黑色烧蚀区，边缘用高频噪声撕出细碎毛边
                const nUltra = fbm2(u.mul(15.0).add(so.mul(2.1)).add(vec2(3.7, 3.7))).toVar();
                const eC = float(0.82)
                  .add(angA.sub(0.5).mul(0.24)).add(angB.sub(0.5).mul(0.20))
                  .add(nLow.sub(0.5).mul(0.28)).add(nMid.sub(0.5).mul(0.42))
                  .add(nHi.sub(0.5).mul(0.44)).add(nUltra.sub(0.5).mul(0.22)).toVar();
                const charM = float(1.0).sub(smoothstep(eC.sub(0.11), eC.add(0.07), r)).toVar();
                const charCol0 = mix(vec3(0.072, 0.055, 0.043), vec3(0.030, 0.024, 0.020), smoothstep(0.10, 0.92, charM));
                const charCol = charCol0.mul(float(0.74).add(float(0.52).mul(nMid))).toVar();
                const charA = charM.mul(float(0.92).add(float(0.08).mul(nHi))).mul(strength).toVar();
                col.assign(mix(col, charCol, charA));
                spec.assign(spec.mul(float(1.0).sub(charA.mul(0.94))));

                // 5) 碳化核心：近黑焦炭壳 + 灰烬浮灰 + 暗褐细裂纹，完全哑光
                const eK = float(0.50)
                  .add(angA.sub(0.5).mul(0.22)).add(nLow.sub(0.5).mul(0.40))
                  .add(nMid.sub(0.5).mul(0.52)).add(nHi.sub(0.5).mul(0.30)).toVar();
                const coreM = float(1.0).sub(smoothstep(eK.sub(0.15), eK.add(0.09), r)).toVar();
                const crust = fbm2(u.mul(6.8).add(so.mul(1.3)).add(vec2(2.7, 2.7))).toVar();
                const crackN = abs(fbm2(u.mul(4.4).add(so).add(vec2(8.0, 8.0)).add(u.mul(0.6)))
                  .mul(2.0).sub(1.0)).toVar();
                const cracks = float(1.0).sub(smoothstep(0.0, 0.045, crackN))
                  .mul(smoothstep(0.32, 0.78, crust)).toVar();
                const coreCol0 = vec3(0.009, 0.009, 0.010).mul(float(0.70).add(float(0.75).mul(crust)));
                const coreCol1 = coreCol0.add(vec3(0.040, 0.039, 0.038)
                  .mul(smoothstep(0.60, 0.92, crust)).mul(0.55));
                const coreCol = coreCol1.add(vec3(0.058, 0.044, 0.031).mul(cracks).mul(0.62)).toVar();
                const coreA = coreM.mul(float(0.96).add(float(0.04).mul(crust))).mul(strength).toVar();
                col.assign(mix(col, coreCol, coreA));
                spec.assign(spec.mul(float(1.0).sub(coreA.mul(0.99))));

                // 6) 灰烬散点：焦痕外圈零星的细灰烬点
                const ac = u.mul(26.0);
                const cell = floor(ac).toVar();
                const h1 = hash12(cell.add(so)).toVar();
                const h2 = hash12(cell.mul(1.7).add(so).add(vec2(4.1, 4.1))).toVar();
                const cf = fract(ac).sub(0.5).add(vec2(h2.sub(0.5), h1.sub(0.5)).mul(0.7)).toVar();
                const dotM = step(0.91, h1)
                  .mul(float(1.0).sub(smoothstep(0.03, float(0.11).add(float(0.07).mul(h2)), length(cf)))).toVar();
                const ashRing = smoothstep(0.60, 0.88, r)
                  .mul(float(1.0).sub(smoothstep(1.15, 1.75, r))).toVar();
                const ashA = dotM.mul(ashRing).mul(0.55).mul(strength).toVar();
                col.assign(mix(col, vec3(0.34, 0.32, 0.30), ashA));
              });
            });
          });
        });
      });
    });
    return vec4(col, float(1.0).sub(spec));
  });

  return scorch();
}

/* ---------------- 舰体材质上的燃烧 / 焦痕节点 ---------------- */

/**
 * 所有舰共用的一套损伤着色节点（同一个着色器程序）。
 * 每艘舰的火斑/焦痕/shipInv/噪声频率存在自己的状态对象里，渲染每个舰壳网格前由
 * onObjectUpdate 从 mesh.userData.__hullBurn 取当前舰的数据写入 uniform（object 组
 * uniform 在 three 里按渲染对象独立绑定/上传）。这样同型舰只编译一次着色器，
 * 避免原先每艘舰唯一 programKey 导致每艘首次着火都触发 40~140ms 管线编译卡顿。
 */
let _damageNodes = null;

function damageNodes() {
  if (_damageNodes) return _damageNodes;

  const makeSlots = (n) => {
    const a = [];
    for (let i = 0; i < n; i++) a.push(new Vector4(0, 0, 0, 0));
    return a;
  };
  const spots = makeSlots(MAX_PATCHES);
  const spotsNode = uniformArray(spots, 'vec4');
  const shipInv = uniform(new Matrix4());
  const active = uniform(0);   // 0 = 当前没有火斑（全部熄灭后不再出火）
  const dim = uniform(1);      // 玩家隐形时把火一起压暗
  // 噪声频率对齐旧贴片版：贴片 uv*3.2 / uv*9 覆盖宽 2r（r ≈ 0.1L）的整张方形贴片，
  // 换算到舰体局部坐标即 1.6/r ≈ 16/L、4.5/r ≈ 45/L；不同舰长通过 uniform 传入
  const freqHeat = uniform(16 / 300);
  const freqDetail = uniform(45 / 300);

  // 燃烧计算整个包在 If(active) 里：火斑全灭时片元直接跳过噪声和 10 槽循环，
  // 只有真正着火的舰体才付这笔片元开销（材质克隆会永久保留在舰体上）。
  const burn = Fn(() => {
    const glow = vec3(0.0).toVar();
    const mask = float(0.0).toVar();   // 火焰覆盖强度：既要加发光，也要把底色压暗（否则白舰上只剩一层淡色，被强光冲没）
    If(active.greaterThan(0.5), () => {
      // 片元 → 舰体局部坐标（与表面采样同一坐标系，火斑随舰体变换自动贴死在表面）
      const p = shipInv.mul(vec4(positionWorld, 1.0)).xyz;
      const t = time;
      // 与旧贴片着色器同一套公式：热度噪声 + 细节噪声，h 驱动配色与形状，
      // 细节噪声额外驱动闪烁；噪声整块舰体只算一遍，所有火斑共用（不再逐槽位算噪声）
      const heat = mx_noise_float(p.mul(freqHeat).add(vec3(0.0, 0.0, t.mul(1.9)))).mul(0.5).add(0.5);
      const detail = mx_noise_float(p.mul(freqDetail).add(vec3(0.0, 0.0, t.mul(4.6)))).mul(0.5).add(0.5);
      const h = heat.mul(0.68).add(detail.mul(0.32));
      const flicker = float(0.7).add(detail.mul(0.5));

      // 核心白黄 → 边缘暗红（与旧贴片完全相同的三段配色与阈值）
      let col = mix(color(0x5a1a08), color(0xff7a1e), smoothstep(0.28, 0.62, h));
      col = mix(col, color(0xffe6b0), smoothstep(0.66, 0.94, h));
      // 旧贴片是「圆盘 + 加色混合」：形状 = 噪声阈值 × 径向衰减，多个火斑叠加更亮
      const shape = smoothstep(0.2, 0.55, h);
      const radialSum = float(0.0).toVar();
      for (let i = 0; i < MAX_PATCHES; i++) {
        const s = spotsNode.element(i);         // xyz = 火斑中心，w = 有效半径（0 = 空槽）
        const r = s.w;
        // 归一化到火斑半径的距离（0 = 中心，1 = 贴片边缘中点），对应旧贴片 |uv-0.5| 的 2 倍
        const d = p.sub(s.xyz).length().div(r.add(1e-3));
        // 旧贴片 radial = 1 - smoothstep(0.26, 0.5, |uv-0.5|)，换算成 d 即 0.52..1.0；
        // r 归零时 d 极大，radial 自然为 0，空槽不贡献
        radialSum.addAssign(float(1.0).sub(smoothstep(0.52, 1.0, d)));
      }
      // 旧贴片加色混合：RGB = col * flicker * 2.6，alpha = burn * flicker，
      // 合起来加到画面上的量 = col * flicker² * 2.6 * shape * radial
      const cover = shape.mul(radialSum);
      glow.assign(col.mul(flicker).mul(flicker).mul(cover));
      // 炭化压暗用：把核心覆盖度拉饱和一点，火焰中心底色能彻底压黑，亮白舰体上也压得住
      mask.assign(clamp(cover.mul(1.7), 0.0, 1.0));
    });
    return vec4(glow, mask);
  });

  const res = burn();
  // 主场景走 ACES tonemap、没有 bloom，火焰发光提亮一些保持“烧穿装甲”的高亮感
  const glowOut = res.xyz.mul(dim).mul(3.2);
  const burnMask = res.w;

  // 数组 uniform（每舰独立 buffer）：渲染每个网格前切到该舰自己的 Vector4 数组并重写缓冲
  const bindArray = ({ node, key }) => {
    node.onObjectUpdate(function (frame) {
      const st = frame?.object?.userData?.__hullBurn;
      if (st) this.array = st[key];
    });
  };

  // ---- 焦痕 ----
  const scorchA = makeSlots(MAX_SCORCH);
  const scorchB = makeSlots(MAX_SCORCH);
  const scorchN = makeSlots(MAX_SCORCH);
  const scorchActive = uniform(0);
  const scorchRes = buildScorchNode(shipInv, scorchA, scorchB, scorchN, scorchActive, bindArray);
  // 火焰区先炭化压暗底色（与焦痕一样哑光），发光才不会被亮白舰体的漫反射冲淡
  const scorchMatte = scorchRes.w;
  const matte = clamp(scorchMatte.add(burnMask.mul(0.92)), 0.0, 1.0);
  const colorNode = scorchRes.xyz.mul(float(1.0).sub(burnMask.mul(0.9)));
  const roughnessNode = mix(materialRoughness, float(1.0), matte);
  const metalnessNode = materialMetalness.mul(float(1.0).sub(matte));

  // 每渲染一个舰壳网格前，把该舰状态写进共享 uniform
  const applyScalars = (frame) => {
    const st = frame?.object?.userData?.__hullBurn;
    if (!st) return;
    shipInv.value.copy(st.shipInv);
    active.value = st.active;
    dim.value = st.dim;
    freqHeat.value = st.freqHeat;
    freqDetail.value = st.freqDetail;
    scorchActive.value = st.scorchActive;
  };
  active.onObjectUpdate(applyScalars);
  bindArray({ node: spotsNode, key: 'spots' });

  _damageNodes = {
    emissiveNode: materialEmissive.add(glowOut),
    colorNode,
    roughnessNode,
    metalnessNode,
  };
  return _damageNodes;
}

/* ---------------- 舰壳网格收集 / 表面采样（按舰型缓存） ---------------- */

/**
 * 收集舰壳网格（排除特效环/光晕/护盾/碰撞代理/透明贴片/内部小件不在这里排除，由采样再按尺寸筛）。
 * 返回 [{ o, size, rel }]，size 是网格包围盒对角线在舰体局部空间的长度，rel 是 mesh→舰体局部矩阵。
 */
function collectHullMeshes(frame) {
  frame.updateWorldMatrix(true, true);
  const inv = new Matrix4().copy(frame.matrixWorld).invert();
  const meshes = [];
  frame.traverse((o) => {
    if (!o.isMesh || !o.geometry || o.isInstancedMesh) return;
    if (o.userData && o.userData.noFragment) return;
    // 特效环/光晕/护盾/碰撞代理之类不是舰壳，不能拿来采点或画火/焦痕
    if (/ring|glow|halo|aura|beam|trail|warp|light|shield|collider|proxy|helper/i.test(o.name || '')) return;
    let p = o;
    while (p && p !== frame) {
      if (p.name === 'colliderDebug') return;
      p = p.parent;
    }
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    if (!mats.length) return;
    for (const m of mats) {
      // cloakHull = 隐形系统克隆出来的舰体材质（transparent 只是为了做透明度渐变，
      // 仍然写深度、仍然是舰壳），照常参与采样与画火/焦痕
      if (!m || (m.transparent && m.userData?.cloakHull !== true) || m.depthWrite === false) return;
    }
    if (!o.geometry.getAttribute('position')) return;
    o.geometry.computeBoundingBox();
    const bb = o.geometry.boundingBox;
    // 尺寸用「变换到舰体局部后的包围盒对角线」衡量，避免某些特效网格自带超大缩放而误判
    const rel = new Matrix4().multiplyMatrices(inv, o.matrixWorld);
    const size = bb
      ? bb.min.clone().applyMatrix4(rel).distanceTo(bb.max.clone().applyMatrix4(rel))
      : 1;
    meshes.push({ o, size, rel });
  });
  return meshes;
}

const sampleCache = new Map();

/** 采样结果：每个点 6 个 float = 位置 xyz + 面法线 xyz（都在舰体局部坐标系） */
function buildSamples(frame, count) {
  const meshes = collectHullMeshes(frame);
  if (!meshes.length) return fallbackSamples(count);
  const maxSize = Math.max(...meshes.map((m) => m.size));
  // 只保留尺寸不小于最大网格 35% 的网格（主体船壳、机翼等），小零件/内部件全部排除
  const usable = meshes.filter((m) => m.size >= maxSize * 0.35);
  const pool = usable.length ? usable : meshes.slice(0, 1);

  const a = new Vector3();
  const b = new Vector3();
  const c = new Vector3();
  const rel = new Matrix4();
  const verts = [];
  const norms = [];
  const cum = [];
  let total = 0;
  for (const item of pool) {
    const o = item.o;
    const pos = o.geometry.getAttribute('position');
    const index = o.geometry.index;
    const triCount = Math.floor((index ? index.count : pos.count) / 3);
    const stride = Math.max(1, Math.floor(triCount / 90000));
    rel.copy(item.rel);
    for (let t = 0; t < triCount; t += stride) {
      const i0 = index ? index.getX(t * 3) : t * 3;
      const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
      a.fromBufferAttribute(pos, i0).applyMatrix4(rel);
      b.fromBufferAttribute(pos, i1).applyMatrix4(rel);
      c.fromBufferAttribute(pos, i2).applyMatrix4(rel);
      const e1x = b.x - a.x, e1y = b.y - a.y, e1z = b.z - a.z;
      const e2x = c.x - a.x, e2y = c.y - a.y, e2z = c.z - a.z;
      const nx = e1y * e2z - e1z * e2y;
      const ny = e1z * e2x - e1x * e2z;
      const nz = e1x * e2y - e1y * e2x;
      const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
      const area = 0.5 * len;
      if (area < 1e-5) continue;
      total += area;
      verts.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
      norms.push(nx / len, ny / len, nz / len);
      cum.push(total);
    }
  }
  if (!(total > 0)) return fallbackSamples(count);

  const out = new Float32Array(count * 6);
  for (let s = 0; s < count; s++) {
    // 按面积加权抽三角形
    const target = Math.random() * total;
    let lo = 0, hi = cum.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cum[mid] < target) lo = mid + 1; else hi = mid;
    }
    const v = lo * 9;
    const ax = verts[v], ay = verts[v + 1], az = verts[v + 2];
    const bx = verts[v + 3], by = verts[v + 4], bz = verts[v + 5];
    const cx2 = verts[v + 6], cy2 = verts[v + 7], cz2 = verts[v + 8];
    let u = Math.random(), w = Math.random();
    if (u + w > 1) { u = 1 - u; w = 1 - w; }
    out[s * 6] = ax + (bx - ax) * u + (cx2 - ax) * w;
    out[s * 6 + 1] = ay + (by - ay) * u + (cy2 - ay) * w;
    out[s * 6 + 2] = az + (bz - az) * u + (cz2 - az) * w;
    out[s * 6 + 3] = norms[lo * 3];
    out[s * 6 + 4] = norms[lo * 3 + 1];
    out[s * 6 + 5] = norms[lo * 3 + 2];
  }
  return out;
}

function fallbackSamples(count) {
  const out = new Float32Array(count * 6);
  for (let s = 0; s < count; s++) {
    out[s * 6] = (Math.random() - 0.5) * 10;
    out[s * 6 + 1] = (Math.random() - 0.5) * 10;
    out[s * 6 + 2] = (Math.random() - 0.5) * 10;
    let nx = Math.random() - 0.5, ny = Math.random() - 0.5, nz = Math.random() - 0.5;
    const l = Math.hypot(nx, ny, nz) || 1;
    nx /= l; ny /= l; nz /= l;
    out[s * 6 + 3] = nx;
    out[s * 6 + 4] = ny;
    out[s * 6 + 5] = nz;
  }
  return out;
}

function samplesFor(frame, key) {
  const k = key || 'default';
  let s = sampleCache.get(k);
  if (!s) {
    s = buildSamples(frame, SAMPLE_COUNT);
    sampleCache.set(k, s);
  }
  return s;
}

/* ---------------- 火斑 / 焦痕管理 ---------------- */

const PATCH_LIFE = 300;      // 舰体没被击毁时，每个火斑存活 5 分钟后熄灭
const PATCH_FADE = 4;        // 熄灭前用 4 秒慢慢缩掉，不是"啪"一下消失
const SCORCH_LIFE = 300;     // 焦痕同样 5 分钟后淡去（让实例化 AI 舰能回到批次渲染）
const SCORCH_FADE = 6;
const SCORCH_GROW = 0.3;     // 新生焦痕 0.3 秒内长开

const states = new WeakMap();
const activeFrames = new Set();
const _p = new Vector3();

function stateFor(frame, length_m = 300) {
  let st = states.get(frame);
  if (st) return st;
  const nodes = damageNodes();
  const L = Math.max(1, length_m);

  const makeSlots = (n) => {
    const a = [];
    for (let i = 0; i < n; i++) a.push(new Vector4(0, 0, 0, 0));
    return a;
  };
  st = {
    spots: makeSlots(MAX_PATCHES),
    scorchA: makeSlots(MAX_SCORCH),
    scorchB: makeSlots(MAX_SCORCH),
    scorchN: makeSlots(MAX_SCORCH),
    shipInv: new Matrix4(),
    active: 0,
    scorchActive: 0,
    dim: 1,
    freqHeat: 16 / L,
    freqDetail: 45 / L,
    patches: [],
    used: new Set(),
    n: 0,
    scorches: [],
    usedScorch: new Set(),
    samples: null,
    onExpire: null,
  };

  // 克隆舰壳材质并注入共享损伤节点：只克隆一次，之后永久保留（熄灭只把斑块清零），
  // 避免在“原材质 ↔ 损伤材质”之间反复替换导致渲染对象表累积。
  // 同型舰克隆材质属性一致且共用同一套节点图 → 命中同一个 NodeBuilderState（一次编译），
  // 每艘舰的数据由 mesh.userData.__hullBurn 在渲染前按对象写入 uniform。
  const clones = new Map();
  for (const { o } of collectHullMeshes(frame)) {
    o.userData.__hullBurn = st;
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    const next = mats.map((m) => {
      if (!m || !m.isMeshStandardMaterial) return m;
      let c = clones.get(m);
      if (!c) {
        c = m.clone();
        // m.clone() 不会复制自定义节点属性：隐形系统的 positionNode/opacityNode 要手动带上
        if (m.positionNode) c.positionNode = m.positionNode;
        if (m.opacityNode) c.opacityNode = m.opacityNode;
        c.emissiveNode = nodes.emissiveNode;
        c.colorNode = nodes.colorNode;
        c.roughnessNode = nodes.roughnessNode;
        c.metalnessNode = nodes.metalnessNode;
        c.needsUpdate = true;
        clones.set(m, c);
      }
      return c;
    });
    if (Array.isArray(o.material)) o.material = next;
    else o.material = next[0];
  }

  states.set(frame, st);
  return st;
}

/** 把舰体当前的世界矩阵逆写进着色器 uniform（斑块坐标 → 世界坐标的唯一桥梁） */
function syncShipInv(frame, st) {
  frame.updateWorldMatrix(true, false);
  st.shipInv.copy(frame.matrixWorld).invert();
}

/** 把火斑记录写进 uniform 槽位（放大 / 熄灭缩小时都走这里） */
function writePatch(st, p) {
  st.spots[p.idx].set(p.pos.x, p.pos.y, p.pos.z, p.r * (p.fade ?? 1));
}

/** 把焦痕记录写进 uniform 槽位 */
function writeScorch(st, s) {
  const grow = Math.max(0.02, s.grow ?? 1);
  st.scorchA[s.idx].set(s.pos.x, s.pos.y, s.pos.z, s.r * grow);
  st.scorchB[s.idx].set(s.rot, s.stretch, s.strength * (s.fade ?? 1), s.seed);
  st.scorchN[s.idx].set(s.nrm.x, s.nrm.y, s.nrm.z, 0);
}

/** 清空焦痕的着色器槽位（重排或全部结束时） */
function clearScorchSlotsFrom(st, from) {
  for (let i = from; i < MAX_SCORCH; i++) {
    st.scorchA[i].set(0, 0, 0, 0);
    st.scorchB[i].set(0, 0, 0, 0);
    st.scorchN[i].set(0, 0, 0, 0);
  }
}

/** 焦痕数组成员变少后重排下标并重写槽位 */
function reindexScorches(st) {
  for (let i = 0; i < st.scorches.length; i++) {
    st.scorches[i].idx = i;
    writeScorch(st, st.scorches[i]);
  }
  clearScorchSlotsFrom(st, st.scorches.length);
}

/** 火斑与焦痕全部结束：关掉开关并清空槽位，通知外部（用于把实例化 AI 舰放回批次） */
function deactivate(frame, st, notify) {
  st.active = 0;
  st.scorchActive = 0;
  for (const s of st.spots) s.set(0, 0, 0, 0);
  clearScorchSlotsFrom(st, 0);
  activeFrames.delete(frame);
  if (notify) {
    const cb = st.onExpire;
    st.onExpire = null;
    cb?.();
  }
}

/**
 * 在空闲采样点里随机挑一个，且尽量和已有火斑/焦痕错开（不挤在一起）。
 * 192 个采样点一般用不完；真的一个空闲点都没有时退回全表面随机。
 */
function pickFreeSample(st, pts, r) {
  const total = pts.length / 6;
  const free = [];
  for (let j = 0; j < total; j++) {
    if (!st.used.has(j) && !st.usedScorch.has(j)) free.push(j);
  }
  const clearOf = (j) => {
    const x = pts[j * 6], y = pts[j * 6 + 1], z = pts[j * 6 + 2];
    for (const p of st.patches) {
      const need = p.r * 1.1 + r * 0.9;
      const dx = p.pos.x - x, dy = p.pos.y - y, dz = p.pos.z - z;
      if (dx * dx + dy * dy + dz * dz < need * need) return false;
    }
    for (const s of st.scorches) {
      const need = (s.r + r) * 1.05;
      const dx = s.pos.x - x, dy = s.pos.y - y, dz = s.pos.z - z;
      if (dx * dx + dy * dy + dz * dz < need * need) return false;
    }
    return true;
  };
  if (free.length) {
    for (let k = 0; k < 24; k++) {
      const j = free[(Math.random() * free.length) | 0];
      if (clearOf(j)) return j;
    }
    // 实在错不开（舰体很小/斑块很多）：至少别用同一个采样点
    return free[(Math.random() * free.length) | 0];
  }
  return (Math.random() * total) | 0;
}

/**
 * 在舰体表面加一个燃烧斑。
 * @param {Object3D} frame 舰体局部坐标系的根（AI 为 ship.group，玩家为 shipRoot）
 * @param {{ key?: string, length_m?: number, onExpire?: Function }} opts
 *        onExpire = 火斑与焦痕都自然结束后回调（舰体被击毁走 clearHullBurns 时不触发）
 * @returns {boolean} 是否真的新增/放大了火斑
 */
export function addHullBurn(frame, {
  key, length_m = 300, onExpire = null,
} = {}) {
  if (!frame) return false;
  const st = stateFor(frame, length_m);
  if (onExpire) st.onExpire = onExpire;
  if (!st.samples) st.samples = samplesFor(frame, key);
  const pts = st.samples;
  const total = pts.length / 6;

  // 半径严格按舰体等比：舰长的 7%~13%（再小也有 4 m，免得小艇上出现针尖）
  const r = Math.max(4, length_m * 0.1 * (0.7 + Math.random() * 0.6));
  const capR = Math.max(r, length_m * 0.26);

  // 采样：火斑位置全舰表面随机（不跟命中点走），优先选还没用过的采样点并避开已有焦痕
  const best = pickFreeSample(st, pts, r);

  _p.set(pts[best * 6], pts[best * 6 + 1], pts[best * 6 + 2]);

  st.active = 1;
  activeFrames.add(frame);
  syncShipInv(frame, st);

  // 这一处已经有火斑：原地放大（同一块装甲继续烧，而不是旁边再贴一枚），并重新计时
  for (const p of st.patches) {
    if (p.pos.distanceTo(_p) < Math.max(p.r, r) * 0.85) {
      p.r = Math.min(capR, p.r * 1.32);
      p.t = 0;
      p.fade = 1;
      writePatch(st, p);
      return true;
    }
  }
  // 数量上限：把最后一个再放大一点，保持"越打越惨"的观感
  if (st.n >= MAX_PATCHES) {
    const last = st.patches[st.patches.length - 1];
    if (!last) return false;
    last.r = Math.min(Math.max(capR, last.r * 1.1), last.r * 1.32);
    last.t = 0;
    last.fade = 1;
    writePatch(st, last);
    return true;
  }

  st.used.add(best);
  const patch = {
    idx: st.n,
    pos: _p.clone(),
    r,
    sample: best,
    t: 0,
    fade: 1,
  };
  st.patches.push(patch);
  st.n += 1;
  writePatch(st, patch);
  return true;
}

/**
 * 在舰体表面加一枚焦痕（与火斑同一套随机表面采样，自动避开已有火斑/焦痕）。
 * @param {Object3D} frame 舰体局部坐标系的根
 * @param {{ key?: string, length_m?: number, onExpire?: Function }} opts
 * @returns {boolean} 是否真的新增/放大了焦痕
 */
export function addHullScorch(frame, {
  key, length_m = 300, onExpire = null,
} = {}) {
  if (!frame) return false;
  const st = stateFor(frame, length_m);
  if (onExpire) st.onExpire = onExpire;
  if (!st.samples) st.samples = samplesFor(frame, key);
  const pts = st.samples;

  // 焦痕半径按舰长取 6%~11%（焦黑核心约 0.8R，烟灰晕到 1.6R）
  const r = Math.max(3, length_m * 0.082 * (0.75 + Math.random() * 0.55));
  const capR = Math.max(r, length_m * 0.2);

  const best = pickFreeSample(st, pts, r);
  const px = pts[best * 6], py = pts[best * 6 + 1], pz = pts[best * 6 + 2];
  _p.set(px, py, pz);

  st.scorchActive = 1;
  activeFrames.add(frame);
  syncShipInv(frame, st);

  // 太靠近已有焦痕：叠在同一处略微扩大，而不是旁边再贴一枚
  for (const s of st.scorches) {
    if (s.pos.distanceTo(_p) < Math.max(s.r, r) * 0.7) {
      s.r = Math.min(capR, s.r * 1.25);
      s.t = 0;
      s.grow = 0.02;
      s.fade = 1;
      writeScorch(st, s);
      return true;
    }
  }
  // 满 10 枚：丢掉最旧的一枚，空出槽位给新焦痕
  if (st.scorches.length >= MAX_SCORCH) {
    const old = st.scorches.shift();
    st.usedScorch.delete(old.sample);
    reindexScorches(st);
  }

  let nx = pts[best * 6 + 3], ny = pts[best * 6 + 4], nz = pts[best * 6 + 5];
  const nl = Math.hypot(nx, ny, nz);
  if (nl > 1e-6) { nx /= nl; ny /= nl; nz /= nl; } else { nx = 0; ny = 1; nz = 0; }

  const patch = {
    idx: st.scorches.length,
    pos: _p.clone(),
    nrm: new Vector3(nx, ny, nz),
    r,
    rot: Math.random() * Math.PI * 2,
    stretch: 0.85 + Math.random() * 0.3,
    strength: 0.88 + Math.random() * 0.12,
    seed: Math.random() * 1000,
    sample: best,
    t: 0,
    grow: 0.02,
    fade: 1,
  };
  st.usedScorch.add(best);
  st.scorches.push(patch);
  writeScorch(st, patch);
  return true;
}

/**
 * 每帧推进火斑/焦痕寿命并刷新 shipInv（舰体移动/旋转后斑块仍贴死在表面）。
 * 舰体被击毁时走 clearHullBurns，不在这里处理。
 */
export function updateHullBurns(dt) {
  if (!activeFrames.size) return;
  for (const frame of activeFrames) {
    const st = states.get(frame);
    if (!st) { activeFrames.delete(frame); continue; }
    if (!st.patches.length && !st.scorches.length) { deactivate(frame, st, false); continue; }
    syncShipInv(frame, st);

    // ---- 火斑寿命 ----
    let removed = false;
    for (let i = st.patches.length - 1; i >= 0; i--) {
      const p = st.patches[i];
      p.t += dt;
      if (p.t <= PATCH_LIFE) continue;
      p.fade = 1 - (p.t - PATCH_LIFE) / PATCH_FADE;
      if (p.fade <= 0) {
        st.patches.splice(i, 1);
        st.used.delete(p.sample);
        removed = true;
      } else {
        writePatch(st, p);
      }
    }
    if (removed) {
      // 有火斑熄灭了：重排下标（最多 10 个，重建一次很便宜）
      st.n = st.patches.length;
      for (let i = 0; i < st.patches.length; i++) {
        st.patches[i].idx = i;
        writePatch(st, st.patches[i]);
      }
      for (let i = st.patches.length; i < MAX_PATCHES; i++) st.spots[i].set(0, 0, 0, 0);
    }
    if (!st.patches.length) st.active = 0;

    // ---- 焦痕生长 / 寿命 ----
    let removedS = false;
    for (let i = st.scorches.length - 1; i >= 0; i--) {
      const s = st.scorches[i];
      s.t += dt;
      let dirty = false;
      if (s.t < SCORCH_GROW) {
        const k = Math.min(1, s.t / SCORCH_GROW);
        s.grow = Math.max(0.02, k * k * (3 - 2 * k));
        dirty = true;
      }
      if (s.t > SCORCH_LIFE) {
        s.fade = 1 - (s.t - SCORCH_LIFE) / SCORCH_FADE;
        if (s.fade <= 0) {
          st.scorches.splice(i, 1);
          st.usedScorch.delete(s.sample);
          removedS = true;
          continue;
        }
        dirty = true;
      }
      if (dirty) writeScorch(st, s);
    }
    if (removedS) reindexScorches(st);
    if (!st.scorches.length) st.scorchActive = 0;

    if (!st.patches.length && !st.scorches.length) deactivate(frame, st, true);
  }
}

/** 取某艘舰当前所有燃烧斑（只读；供舰体燃烧爆炸特效按位置持续喷发）。 */
export function getHullBurnPatches(frame) {
  return frame ? (states.get(frame)?.patches ?? null) : null;
}

/** 玩家隐形程度（0~1）：火斑跟着舰体一起压暗，不剩一团火悬在隐形舰上 */
export function setHullBurnDim(frame, dim) {
  const st = frame && states.get(frame);
  if (st) st.dim = Math.max(0, Math.min(1, dim));
}

/** 舰体被拆解/玩家换舰时清掉火斑与焦痕（舰壳材质上的节点保留但已归零，不再出效果） */
export function clearHullBurns(frame) {
  const st = frame && states.get(frame);
  if (!st) return;
  for (const p of st.patches) st.used.delete(p.sample);
  st.patches.length = 0;
  st.n = 0;
  for (const s of st.scorches) st.usedScorch.delete(s.sample);
  st.scorches.length = 0;
  st.onExpire = null;
  st.dim = 1;
  deactivate(frame, st, false);
  states.delete(frame);
}
