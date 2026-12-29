// 舰体表面损伤着色（统一燃烧斑：外圈焦黑 + 中心火焰；烟柱粒子见 burnSmokeFx.js）：焦黑与火焰都直接画在舰体材质上，不额外挂平面贴片。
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
import { Matrix4, Vector4, Vector3, DataTexture, RGBAFormat, FloatType, RepeatWrapping, LinearFilter, NearestFilter } from 'three';
import { MeshStandardNodeMaterial, MeshPhysicalNodeMaterial } from 'three/webgpu';
import {
  uniform, vec2, vec3, vec4, float, mix, smoothstep, Fn, If, Loop,
  time, positionWorld, materialEmissive, materialColor, materialRoughness, materialMetalness,
  color, mx_noise_float, abs, max, clamp, floor, fract, dot, length, normalize, cross,
  step, sin, cos, texture, textureLoad, ivec2, int, attribute,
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

/* ---------------- 逐实例燃烧数据纹理（每艘舰一行 RGBA32F） ---------------- */
// 实例化批次里同型舰共用一份受损材质 + 同一份几何，燃烧数据不能再用逐对象 uniform；
// 改成一张浮点纹理：每艘着火舰占一行，着色器用「行号」textureLoad 取出自己那份
// （行号：实例化舰走几何上的 instanced 属性 burnRow，独立 Mesh 走逐对象 uniform）。
// 行布局（单位 = vec4 texel，每行 BURN_TEX_W 个 texel）：
//   0  flags  = (active, scorchActive, dim, freqHeat)
//   1  flags2 = (freqDetail, -, -, -)
//   2..5      = shipInv 的 4 列（mat4 elements[0..15]，按列打包成 4 个 vec4）
//   6..15     = spots[10]（火焰槽）
//   16..25    = scorchA[10]（焦痕中心 xyz + 半径）
//   26..35    = scorchB[10]（旋转、拉伸、强度、seed）
//   36..45    = scorchN[10]（采样点法线 xyz）
const BURN_TEX_W = 48;
const BURN_TEX_ROWS = 256;        // 第 0 行保留为「无燃烧数据」，最多同时 255 艘着火舰
const COL_FLAGS = 0;
const COL_FLAGS2 = 1;
const COL_INV = 2;
const COL_SPOTS = 6;
const COL_SCORCH_A = 16;
const COL_SCORCH_B = 26;
const COL_SCORCH_N = 36;

const BURN_TEXTURE = (() => {
  const tex = new DataTexture(new Float32Array(BURN_TEX_W * BURN_TEX_ROWS * 4), BURN_TEX_W, BURN_TEX_ROWS, RGBAFormat, FloatType);
  tex.minFilter = NearestFilter;
  tex.magFilter = NearestFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
})();
const _burnTexData = BURN_TEXTURE.image.data;
const _burnRowFree = [];
for (let i = BURN_TEX_ROWS - 1; i >= 1; i--) _burnRowFree.push(i);

function allocBurnRow(st) {
  if (st.row) return st.row;
  const r = _burnRowFree.pop();
  if (!r) return 0;
  st.row = r;
  writeBurnRow(st);
  return r;
}

function freeBurnRow(st) {
  const r = st.row;
  if (!r) return;
  st.row = 0;
  // 清掉 flags，防止这一行被复用前残留旧数据被看到
  const o = r * BURN_TEX_W * 4;
  for (let i = 0; i < 8; i++) _burnTexData[o + i] = 0;
  BURN_TEXTURE.needsUpdate = true;
  _burnRowFree.push(r);
}

/** 把一艘舰当前的燃烧数据整行写进纹理（每帧着火舰的 shipInv 会变，所以由 updateHullBurns 每帧调） */
function writeBurnRow(st) {
  const row = st.row;
  if (!row) return;
  const d = _burnTexData;
  let o = row * BURN_TEX_W * 4;
  d[o] = st.active; d[o + 1] = st.scorchActive; d[o + 2] = st.dim; d[o + 3] = st.freqHeat; o += 4;
  d[o] = st.freqDetail; d[o + 1] = 0; d[o + 2] = 0; d[o + 3] = 0; o += 4;
  const e = st.shipInv.elements;
  for (let i = 0; i < 16; i++) d[o + i] = e[i];
  o += 16;
  const put = (arr) => {
    for (let i = 0; i < 10; i++) {
      const v = arr[i];
      d[o] = v.x; d[o + 1] = v.y; d[o + 2] = v.z; d[o + 3] = v.w;
      o += 4;
    }
  };
  put(st.spots); put(st.scorchA); put(st.scorchB); put(st.scorchN);
  BURN_TEXTURE.needsUpdate = true;
}

/** 供实例化批次写入 burnRow 实例属性：返回该舰当前在燃烧数据纹理里的行号（0 = 无燃烧数据） */
export function getHullBurnRow(frame) {
  return frame ? (states.get(frame)?.row ?? 0) : 0;
}

/* ---------------- 焦痕着色节点 ---------------- */

/**
 * 焦痕颜色节点：输入原底色，叠加所有焦痕层，返回 vec4(albedo.rgb, matte)。
 * 每个槽位用 If 做 3D 距离粗筛，远处片元不进噪声计算；整段包在 If(active) 里。
 * 焦痕数据：A = (中心xyz, 有效半径)，B = (旋转, 拉伸, 强度, seed)，N = 采样点法线。
 */
function buildScorchNode(rowNode, baseColor = null) {
  const scorch = Fn(() => {
    // 注意：带贴图的材质 materialColor 是 vec4（color(vec3) × map(vec4) 被提升成 vec4），
    // 必须显式取 .rgb 变成 vec3：否则末尾 vec4(col, 1-spec) 会拼出 5 个分量，
    // TSL 报 "Length of parameters exceeds maximum length of function 'vec4()'"：
    // 返回值退化成 vec4(col)，w 变成贴图 alpha(=1)，matte 恒为 1（粗糙度/金属度全错）。
    const col = (baseColor ?? materialColor).rgb.toVar();
    const spec = float(1.0).toVar();
    const rowI = int(rowNode);   // 该舰在燃烧数据纹理里的行号（0 = 未受损/无火）
    const fl = textureLoad(BURN_TEXTURE, ivec2(COL_FLAGS, rowI), 0);
    If(fl.y.greaterThan(0.5), () => {
      // 舰体局部坐标 = 逆矩阵（4 列打包在纹理 COL_INV.. 里）· 世界坐标
      const c0 = textureLoad(BURN_TEXTURE, ivec2(COL_INV, rowI), 0);
      const c1 = textureLoad(BURN_TEXTURE, ivec2(COL_INV + 1, rowI), 0);
      const c2 = textureLoad(BURN_TEXTURE, ivec2(COL_INV + 2, rowI), 0);
      const w4 = vec4(positionWorld, 1.0);
      const p = vec3(dot(c0, w4), dot(c1, w4), dot(c2, w4));
      Loop(MAX_SCORCH, ({ i }) => {
        const A = textureLoad(BURN_TEXTURE, ivec2(int(COL_SCORCH_A).add(i), rowI), 0);
        If(A.w.greaterThan(1e-4), () => {
          const B = textureLoad(BURN_TEXTURE, ivec2(int(COL_SCORCH_B).add(i), rowI), 0);
          If(B.z.greaterThan(0.001), () => {
            const N = textureLoad(BURN_TEXTURE, ivec2(int(COL_SCORCH_N).add(i), rowI), 0).xyz;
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
 * 损伤着色节点（所有舰共用同一套着色器程序，每艘舰的数据在燃烧数据纹理里按行区分）：
 *  - 实例化批次的舰：行号来自几何上的 instanced 属性 burnRow（顶点属性，attribute 节点在片元阶段自动转 varying）；
 *  - 独立 Mesh（玩家舰 / 单舰 / 摘出舰）：行号来自逐对象 uniform（onObjectUpdate 从 mesh.userData.__hullBurn 取）。
 * 两套行号来源 → 两个节点图（两个程序），其余着色代码完全一致。
 */
function buildDamageCore(rowNode) {
  // 燃烧计算整个包在 If(active) 里：本舰没有火斑时片元直接跳过噪声和 10 槽循环。
  const burn = Fn(() => {
    const glow = vec3(0.0).toVar();
    const mask = float(0.0).toVar();   // 火焰覆盖强度：既要加发光，也要把底色压暗（否则白舰上只剩一层淡色，被强光冲没）
    const rowI = int(rowNode);
    const fl = textureLoad(BURN_TEXTURE, ivec2(COL_FLAGS, rowI), 0);
    If(fl.x.greaterThan(0.5), () => {
      const fl2 = textureLoad(BURN_TEXTURE, ivec2(COL_FLAGS2, rowI), 0);
      const c0 = textureLoad(BURN_TEXTURE, ivec2(COL_INV, rowI), 0);
      const c1 = textureLoad(BURN_TEXTURE, ivec2(COL_INV + 1, rowI), 0);
      const c2 = textureLoad(BURN_TEXTURE, ivec2(COL_INV + 2, rowI), 0);
      const w4 = vec4(positionWorld, 1.0);
      // 片元 → 舰体局部坐标（与表面采样同一坐标系，火斑随舰体变换自动贴死在表面）
      const p = vec3(dot(c0, w4), dot(c1, w4), dot(c2, w4));
      const freqHeat = fl.w;
      const freqDetail = fl2.x;
      const dimK = fl.z;     // 隐形时把火一起压暗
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
        const s = textureLoad(BURN_TEXTURE, ivec2(COL_SPOTS + i, rowI), 0);   // xyz = 火斑中心，w = 有效半径（0 = 空槽）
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
      glow.assign(col.mul(flicker).mul(flicker).mul(cover).mul(dimK));
      // 炭化压暗用：把核心覆盖度拉饱和一点，火焰中心底色能彻底压黑，亮白舰体上也压得住
      mask.assign(clamp(cover.mul(1.7), 0.0, 1.0));
    });
    return vec4(glow, mask);
  });

  const res = burn();
  // 主场景走 ACES tonemap、没有 bloom，火焰发光提亮一些保持“烧穿装甲”的高亮感
  return { rowNode, glowOut: res.xyz.mul(3.2), burnMask: res.w };
}

let _damageCoreObj = null;
function damageCoreObj() {
  if (_damageCoreObj) return _damageCoreObj;
  const rowU = uniform(0);
  rowU.onObjectUpdate((frame) => {
    const st = frame?.object?.userData?.__hullBurn;
    rowU.value = st?.row ?? 0;
  });
  _damageCoreObj = buildDamageCore(rowU);
  return _damageCoreObj;
}

let _damageCoreInst = null;
function damageCoreInst() {
  if (_damageCoreInst) return _damageCoreInst;
  // InstancedBufferAttribute 'burnRow'（每实例一个 float）：片元阶段自动转成 varying
  _damageCoreInst = buildDamageCore(attribute('burnRow', 'float'));
  return _damageCoreInst;
}

/**
 * 损伤节点必须叠加在「材质原有的基准节点」之上：
 * shipModel 会给舰体材质挂 colorNode / roughnessNode / metalnessNode / specularIntensityNode / emissiveNode
 * （哑光粗糙度下限、金属度上限、高光倍率、表面调光、自发光缩放）。受损舰克隆材质时如果把这些节点丢掉，
 * 船壳会变成镜面高光 + 自发光过曝，主画面 Bloom 一过阈值就在表面炸出一片白色闪光斑。
 * 基准节点图相同的舰（同型舰共用 shipModel 的共享 uniform 节点）命中同一缓存 → 只生成一份、只编译一次。
 */
const _damageNodeSetsObj = new Map();
const _damageNodeSetsInst = new Map();
function damageNodesFor(base, instanced = false) {
  const map = instanced ? _damageNodeSetsInst : _damageNodeSetsObj;
  const ck = `${base.color.getCacheKey()}|${base.rough.getCacheKey()}|${base.metal.getCacheKey()}|${base.emissive.getCacheKey()}`;
  let set = map.get(ck);
  if (set) return set;
  const core = instanced ? damageCoreInst() : damageCoreObj();
  const scorchRes = buildScorchNode(core.rowNode, base.color);
  // 火焰区先炭化压暗底色（与焦痕一样哑光），发光才不会被亮白舰体的漫反射冲淡
  const matte = clamp(scorchRes.w.add(core.burnMask.mul(0.92)), 0.0, 1.0);
  set = {
    emissiveNode: base.emissive.add(core.glowOut),
    colorNode: scorchRes.xyz.mul(float(1.0).sub(core.burnMask.mul(0.9))),
    roughnessNode: mix(base.rough, float(1.0), matte),
    metalnessNode: base.metal.mul(float(1.0).sub(matte)),
  };
  map.set(ck, set);
  return set;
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

/* ---------------- 统一燃烧斑（外圈焦黑 + 中心火焰 + 烟柱）管理 ---------------- */

const BURN_LIFE = 300;      // 舰体没被击毁时，每处燃烧斑存活 5 分钟后熄灭（让实例化 AI 舰能回到批次渲染）
const BURN_FADE = 6;        // 熄灭前 6 秒整体淡出
const BURN_GROW = 0.35;     // 新生燃烧斑 0.35 秒内长开（焦黑与火焰一起长）
const FIRE_RATIO = 0.42;    // 中心火焰半径 / 焦黑半径

const states = new WeakMap();
const activeFrames = new Set();
// 受损材质全局共享：原始舰壳材质在同型舰之间本来就是同一个对象（GLTF 共享材质），
// 以前每艘船首次受损都各自克隆一份 → 111 艘舰队点一次打残会克隆出约 4000 份节点材质。
// 现在改成按「原材质」全局缓存一份受损克隆；instanced 版给实例化批次用（行号来自 burnRow 实例属性），
// 独立 Mesh 用 object 版（行号来自逐对象 uniform）。
const damagedMatCacheObj = new WeakMap();
const damagedMatCacheInst = new WeakMap();
const _p = new Vector3();

/** 取（或创建并缓存）某个舰壳材质的受损克隆：instanced=true 走 burnRow 实例属性，否则走逐对象 uniform */
export function damagedMaterialFor(m, instanced = false) {
  if (!isHullStdMaterial(m)) return m;
  const cache = instanced ? damagedMatCacheInst : damagedMatCacheObj;
  let c = cache.get(m);
  if (c) return c;
  if (m.userData && m.userData.__hullBurnDamaged) return m;   // 传入的本身就是受损材质（不要二次克隆）
  // 材质原有基准节点（shipModel 的调光/哑光/高光/自发光缩放节点），损伤节点要叠在它们之上
  const base = {
    color: m.colorNode ?? materialColor,
    rough: m.roughnessNode ?? materialRoughness,
    metal: m.metalnessNode ?? materialMetalness,
    emissive: m.emissiveNode ?? materialEmissive,
  };
  if (m.isNodeMaterial) {
    c = m.clone();
  } else {
    // 舰船 GLTF 材质是经典 MeshStandardMaterial：three 渲染时只是临时把它转成节点材质再编译，
    // 直接给经典材质挂 emissiveNode/colorNode 会被忽略（而且同型材质的节点缓存键相同 → 复用了
    // 没挂节点的旧程序，表现为“改了半天完全不显示”）。所以这里自己建真正的节点材质，
    // 按 NodeLibrary.fromMaterial 的口径把经典材质属性全搬过来，再挂损伤节点。
    c = new (m.isMeshPhysicalMaterial ? MeshPhysicalNodeMaterial : MeshStandardNodeMaterial)();
    for (const k in m) {
      if (k === 'uuid' || k === 'id' || k === 'version' || k === 'name' || k === 'userData') continue;
      // 这四个下面用损伤节点替换（已把原节点作为基准叠加）；其余属性/节点（specularIntensityNode 等）原样保留
      if (k === 'colorNode' || k === 'roughnessNode' || k === 'metalnessNode' || k === 'emissiveNode') continue;
      c[k] = m[k];
    }
  }
  const nodes = damageNodesFor(base, instanced);
  c.emissiveNode = nodes.emissiveNode;
  c.colorNode = nodes.colorNode;
  c.roughnessNode = nodes.roughnessNode;
  c.metalnessNode = nodes.metalnessNode;
  c.needsUpdate = true;
  // userData 不能共用原材质的对象（否则给原材质也打上受损标记，另一套变体就会取回原材质）
  c.userData = Object.assign({}, c.userData, { __hullBurnDamaged: true });
  cache.set(m, c);
  return c;
}

function swapObjectDamaged(o) {
  const mats = Array.isArray(o.material) ? o.material : [o.material];
  const next = mats.map((m) => damagedMaterialFor(m, false));
  if (Array.isArray(o.material)) o.material = next;
  else o.material = next[0];
}

/** 被实例化批次隐藏的原网格改回单舰渲染（摘出/接管/着火熄灭回退等）时，把其可见网格换成独立 Mesh 版受损材质 */
export function applyObjectDamagedMaterials(root) {
  if (!root) return;
  for (const { o } of collectHullMeshes(root)) {
    if (o.userData && o.userData.__hullBurn && !o.userData.__instancedHidden) swapObjectDamaged(o);
  }
}

function stateFor(frame, length_m = 300) {
  let st = states.get(frame);
  if (st) return st;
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
    row: 0,               // 燃烧数据纹理里的行号（0 = 未分配）
    active: 0,
    scorchActive: 0,
    dim: 1,
    freqHeat: 16 / L,
    freqDetail: 45 / L,
    burns: [],            // 统一燃烧斑：每项同时占一个火焰槽位 + 一个焦黑槽位（同中心/同法线）
    used: new Set(),
    samples: null,
    onExpire: null,
  };

  // 克隆舰壳材质并注入共享损伤节点：只克隆一次，之后永久保留（熄灭只把斑块清零），
  // 避免在“原材质 ↔ 损伤材质”之间反复替换导致渲染对象表累积。
  // 每艘舰的燃烧数据走燃烧数据纹理里自己的行（mesh.userData.__hullBurn.row），实例化批次与独立 Mesh 同型舰可共用一份材质。
  for (const { o } of collectHullMeshes(frame)) {
    o.userData.__hullBurn = st;
    // 实例化批次里隐藏的原网格不渲染（批次用自己的受损材质 + burnRow 实例属性），
    // 不用给它们克隆独立 Mesh 版受损材质；等这艘舰被摘出单舰渲染时再按需换（applyObjectDamagedMaterials）。
    if (o.userData.__instancedHidden) continue;
    swapObjectDamaged(o);
  }

  states.set(frame, st);
  return st;
}

/** 可注入损伤节点的舰体标准材质（经典 MeshStandardMaterial 或节点版 MeshStandardNodeMaterial / Physical） */
function isHullStdMaterial(m) {
  return !!m && !!(m.isMeshStandardMaterial || m.isMeshPhysicalMaterial
    || m.isMeshStandardNodeMaterial || m.isMeshPhysicalNodeMaterial);
}

/** 把舰体当前的世界矩阵逆写进着色器 uniform（斑块坐标 → 世界坐标的唯一桥梁） */
function syncShipInv(frame, st) {
  frame.updateWorldMatrix(true, false);
  st.shipInv.copy(frame.matrixWorld).invert();
}

/** 把统一燃烧斑写进着色器槽位：spots=火焰半径，scorch*=焦黑半径/参数；grow 控制长开，fade 控制淡出 */
function writeBurn(st, b) {
  const grow = Math.max(0.02, b.grow ?? 1);
  const fade = Math.max(0, b.fade ?? 1);
  st.spots[b.idx].set(b.pos.x, b.pos.y, b.pos.z, b.rf * grow * fade);
  st.scorchA[b.idx].set(b.pos.x, b.pos.y, b.pos.z, b.r * grow);
  st.scorchB[b.idx].set(b.rot, b.stretch, b.strength * fade, b.seed);
  st.scorchN[b.idx].set(b.nrm.x, b.nrm.y, b.nrm.z, 0);
}

/** 清空燃烧斑的着色器槽位（重排或全部结束时） */
function clearBurnSlotsFrom(st, from) {
  for (let i = from; i < MAX_PATCHES; i++) st.spots[i].set(0, 0, 0, 0);
  for (let i = from; i < MAX_SCORCH; i++) {
    st.scorchA[i].set(0, 0, 0, 0);
    st.scorchB[i].set(0, 0, 0, 0);
    st.scorchN[i].set(0, 0, 0, 0);
  }
}

/** 燃烧斑数组成员变少后重排下标并重写槽位 */
function reindexBurns(st) {
  for (let i = 0; i < st.burns.length; i++) {
    st.burns[i].idx = i;
    writeBurn(st, st.burns[i]);
  }
  clearBurnSlotsFrom(st, st.burns.length);
}

/** 燃烧斑全部结束：关掉开关并清空槽位，通知外部（用于把实例化 AI 舰放回批次） */
function deactivate(frame, st, notify) {
  st.active = 0;
  st.scorchActive = 0;
  clearBurnSlotsFrom(st, 0);
  freeBurnRow(st);      // 归还燃烧数据纹理行（flags 清零，着色器不再读这行）
  activeFrames.delete(frame);
  if (notify) {
    const cb = st.onExpire;
    st.onExpire = null;
    cb?.();
  }
}

/**
 * 在空闲采样点里随机挑一个，且尽量和已有燃烧斑错开（不挤在一起）。
 * 192 个采样点一般用不完；真的一个空闲点都没有时退回全表面随机。
 */
function pickFreeSample(st, pts, r) {
  const total = pts.length / 6;
  const free = [];
  for (let j = 0; j < total; j++) if (!st.used.has(j)) free.push(j);
  const clearOf = (j) => {
    const x = pts[j * 6], y = pts[j * 6 + 1], z = pts[j * 6 + 2];
    for (const b of st.burns) {
      const need = (b.r + r) * 1.15;
      const dx = b.pos.x - x, dy = b.pos.y - y, dz = b.pos.z - z;
      if (dx * dx + dy * dy + dz * dz < need * need) return false;
    }
    return true;
  };
  if (free.length) {
    for (let k = 0; k < 24; k++) {
      const j = free[(Math.random() * free.length) | 0];
      if (clearOf(j)) return j;
    }
    return free[(Math.random() * free.length) | 0];
  }
  return (Math.random() * total) | 0;
}

/**
 * 在舰体表面随机位置加一处「统一燃烧斑」：外圈焦黑 + 中间火焰 + 向外冒烟尘（烟柱粒子由 CombatSystem 驱动）。
 * 护盾破后舰体每掉 10% 调用一次（最多 10 处）。
 * @param {Object3D} frame 舰体局部坐标系的根（AI 为 ship.group，玩家为 shipRoot）
 * @param {{ key?: string, length_m?: number, onExpire?: Function }} opts
 *        onExpire = 燃烧斑全部自然结束后回调（舰体被击毁走 clearHullBurns 时不触发）
 * @returns {object|null} 新增/放大的燃烧斑记录（含 pos/nrm/r/rf/fade/grow，供烟柱特效定位）
 */
export function addHullBurnPatch(frame, {
  key, length_m = 300, onExpire = null,
} = {}) {
  if (!frame) return null;
  const st = stateFor(frame, length_m);
  if (onExpire) st.onExpire = onExpire;
  if (!st.samples) st.samples = samplesFor(frame, key);
  const pts = st.samples;

  // 焦黑半径按舰长 3%~6.5%（可见焦黑晕到约 1.5R），中心火焰半径 = 0.42R
  const r = Math.max(2.4, length_m * 0.036 * (0.85 + Math.random() * 0.55));
  const capR = Math.max(r, length_m * 0.085);

  const best = pickFreeSample(st, pts, r);
  _p.set(pts[best * 6], pts[best * 6 + 1], pts[best * 6 + 2]);

  st.active = 1;
  st.scorchActive = 1;
  activeFrames.add(frame);
  syncShipInv(frame, st);
  allocBurnRow(st);     // 首次着火分配一行燃烧数据纹理

  // 这一处已经有燃烧斑：原地放大，并重新计时（同一块装甲继续烧）
  for (const b of st.burns) {
    if (b.pos.distanceTo(_p) < Math.max(b.r, r) * 0.8) {
      b.r = Math.min(capR, b.r * 1.28);
      b.rf = b.r * FIRE_RATIO;
      b.t = 0;
      b.fade = 1;
      writeBurn(st, b);
      writeBurnRow(st);
      return b;
    }
  }
  // 满 10 处：丢掉最旧的一处，空出槽位给新斑（每掉 10% 一处，正常最多正好 10 处）
  if (st.burns.length >= MAX_PATCHES) {
    const old = st.burns.shift();
    st.used.delete(old.sample);
    reindexBurns(st);
  }

  let nx = pts[best * 6 + 3], ny = pts[best * 6 + 4], nz = pts[best * 6 + 5];
  const nl = Math.hypot(nx, ny, nz);
  if (nl > 1e-6) { nx /= nl; ny /= nl; nz /= nl; } else { nx = 0; ny = 1; nz = 0; }

  const burn = {
    idx: st.burns.length,
    pos: _p.clone(),
    nrm: new Vector3(nx, ny, nz),
    r,                          // 焦黑半径（同时是烟柱尺度基准）
    rf: r * FIRE_RATIO,         // 中心火焰半径
    rot: Math.random() * Math.PI * 2,
    stretch: 0.85 + Math.random() * 0.3,
    strength: 0.9 + Math.random() * 0.1,
    seed: Math.random() * 1000,
    sample: best,
    t: 0,
    grow: 0.02,
    fade: 1,
  };
  st.used.add(best);
  st.burns.push(burn);
  writeBurn(st, burn);
  writeBurnRow(st);
  return burn;
}

/**
 * 每帧推进燃烧斑生长/寿命并刷新 shipInv（舰体移动/旋转后焦黑与火焰仍贴死在表面）。
 * 舰体被击毁时走 clearHullBurns，不在这里处理。
 */
export function updateHullBurns(dt) {
  if (!activeFrames.size) return;
  for (const frame of activeFrames) {
    const st = states.get(frame);
    if (!st) { activeFrames.delete(frame); continue; }
    if (!st.burns.length) { deactivate(frame, st, false); continue; }
    syncShipInv(frame, st);

    let removed = false;
    for (let i = st.burns.length - 1; i >= 0; i--) {
      const b = st.burns[i];
      b.t += dt;
      let dirty = false;
      if (b.grow < 1) {
        const k = Math.min(1, b.t / BURN_GROW);
        b.grow = Math.max(0.02, k * k * (3 - 2 * k));
        dirty = true;
      }
      if (b.t > BURN_LIFE) {
        b.fade = 1 - (b.t - BURN_LIFE) / BURN_FADE;
        if (b.fade <= 0) {
          st.burns.splice(i, 1);
          st.used.delete(b.sample);
          removed = true;
          continue;
        }
        dirty = true;
      }
      if (dirty) writeBurn(st, b);
    }
    if (removed) reindexBurns(st);
    if (!st.burns.length) { deactivate(frame, st, true); continue; }
    // 每帧整行回写：舰体移动后 shipInv 变了，火斑/焦痕必须跟着动
    writeBurnRow(st);
  }
}

/** 取某艘舰当前所有统一燃烧斑（只读；供烟柱特效按位置喷烟、按 LOD 裁剪）。 */
export function getHullBurnPatches(frame) {
  return frame ? (states.get(frame)?.burns ?? null) : null;
}

/** 玩家隐形程度（0~1）：火焰与烟柱跟着舰体一起压暗，不剩一团火悬在隐形舰上 */
export function setHullBurnDim(frame, dim) {
  const st = frame && states.get(frame);
  if (st) st.dim = Math.max(0, Math.min(1, dim));
}

export function getHullBurnDim(frame) {
  return frame ? (states.get(frame)?.dim ?? 1) : 1;
}

/** 舰体被拆解/玩家换舰时清掉燃烧斑（舰壳材质上的节点保留但已归零，不再出效果） */
export function clearHullBurns(frame) {
  const st = frame && states.get(frame);
  if (!st) return;
  st.burns.length = 0;
  st.used.clear();
  st.onExpire = null;
  st.dim = 1;
  deactivate(frame, st, false);
  states.delete(frame);
}

/** 预热：开局就对玩家舰调用一次，让它在这一帧就把带燃烧节点的节点材质编译好（首次着火不再卡一下） */
export function prewarmHullBurn(frame, length_m = 300) {
  if (!frame) return;
  stateFor(frame, length_m);
}
