// 3D 体积星云（真体积、可穿行）
// ------------------------------------------------------------------
// 做法：
//   1) 启动时用离屏 WebGL2 一次性烘焙 240×104×104 的 3D 体积：
//        RGB = 预先算好的线性发光色（调色板 + 受光 + 热度）
//        A   = 密度
//      烘焙结果读回 CPU（RGBA16F，不支持则退回 RGBA8），再交给 three 的 Data3DTexture。
//   2) 渲染：一个包围盒网格 + TSL 光线步进（每步只做 1 次 texture3D + exp 消光累积），
//      片元输出预乘发光色与 alpha=1-透射率，按 (One, OneMinusSrcAlpha) 混合叠加到主画面。
//      相机在盒外/盒内都走同一条解析求交，飞进星云内部无需切换 LOD。
//   3) 位置：太阳系柯伊伯带（日心距 40 AU，地球外侧同方向——从地球看正好在背日方向），
//      随 camRender 做相机相对定位；星图里作为合成导航目标可点击/搜索并曲速导航。
import {
  Vector3, Group, Mesh, BoxGeometry, MeshBasicNodeMaterial,
  BackSide, CustomBlending, AddEquation, OneFactor, OneMinusSrcAlphaFactor,
  RGBAFormat, UnsignedByteType, HalfFloatType, LinearFilter, ClampToEdgeWrapping,
  Data3DTexture,
} from 'three';
import {
  Fn, uniform, float, vec2, vec3, vec4, texture3D, normalize, positionWorld,
  Loop, If, Break, max, min, exp, sin, dot, fract, screenCoordinate,
} from 'three/tsl';

// 体积盒：近似立方，容纳一个巨大的不规则圆形/球状复合云团（不再是细长气带）
const BOX_X = 2.1, BOX_Y = 2.0, BOX_Z = 2.0;
// 消光系数（越小越透明）：内部更通透，从 3.4 降到 2.75
const SIGMA = 2.75;
// 体积分辨率（图集高度 NY×NZ = 15376 < 16384，宽度 176；三轴体素尺寸接近）
const NX = 176, NY = 124, NZ = 124;

// 世界尺寸：p 空间 1 单位 = SCALE_M 米
// 圆团直径约 2×1.55×SCALE ≈ 13.6 AU，体积约为原长条星云的十几倍，
// 由数十个互相缠绕的团簇与多组 3D 螺旋气带组成，整体呈不规则圆形/球状。
export const NEBULA_SCALE_M = 4.4e11;
export const NEBULA_HALF_LENGTH_M = BOX_X * NEBULA_SCALE_M;
export const NEBULA_HALF_WIDTH_M = BOX_Y * NEBULA_SCALE_M;
// 导航到达球半径：停在云体边缘外侧（星云就在眼前、四周被云气包住）
export const NEBULA_ARRIVE_RADIUS_M = NEBULA_SCALE_M * 1.72;
// 柯伊伯带位置：日心 40 AU、方向与地球日心方向一致（地球在 1 AU），
// 即游戏坐标（地球为原点）里距地球 39 AU、正对背日方向。
const NEBULA_AU = 1.495978707e11;
export const NEBULA_HELIO_RADIUS_AU = 40;
export const NEBULA_CENTER_OFFSET_M = (() => {
  const sun = [0.62, 0.32, 0.72];
  const l = Math.hypot(sun[0], sun[1], sun[2]);
  const dist = (NEBULA_HELIO_RADIUS_AU - 1) * NEBULA_AU;   // 地球 1 AU → 距地球 39 AU
  return [-sun[0] / l * dist, -sun[1] / l * dist, -sun[2] / l * dist];
})();
export const NEBULA_KEY = 'nebula';
// 星图/命名用中文名
export const NEBULA_LABEL = '体积星云';
const EARTH_KEY = 'earth';
const HIDE_DIST_M = 2.0e13;    // 相机 far = 4e13；从地球（39 AU ≈ 5.8e12 m）也能看到
const STEPS_MAX = 96;
const STEPS_DEFAULT = 80;
const STEPS_MIN = 44;

/* ============================ 烘焙（一次性） ============================ */
const VS = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

// 一次性烘焙：把 240×104×104 的 3D 体积压到一张 240×10816 的 2D 图集里一次画完
// （图集按 z 切片连续排布，行序与 Data3DTexture 完全一致，方便单次 readPixels 读回）
const BAKE_FS = `#version 300 es
precision highp float;
out vec4 fragColor;
uniform vec3 uN;
uniform float uColorScale;   // 16F 时为 1.0；RGBA8 回退时为 0.25（存 emis*0.25，步进时再乘回 4）

float hash31(vec3 p) {
  p = fract(p * vec3(0.1031, 0.1030, 0.0973));
  p += dot(p, p.yzx + 33.33);
  return fract((p.x + p.y) * p.z);
}
float vnoise3(vec3 x) {
  vec3 i = floor(x);
  vec3 f = fract(x);
  vec3 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float n000 = hash31(i);
  float n100 = hash31(i + vec3(1.0, 0.0, 0.0));
  float n010 = hash31(i + vec3(0.0, 1.0, 0.0));
  float n110 = hash31(i + vec3(1.0, 1.0, 0.0));
  float n001 = hash31(i + vec3(0.0, 0.0, 1.0));
  float n101 = hash31(i + vec3(1.0, 0.0, 1.0));
  float n011 = hash31(i + vec3(0.0, 1.0, 1.0));
  float n111 = hash31(i + vec3(1.0, 1.0, 1.0));
  return mix(mix(mix(n000, n100, u.x), mix(n010, n110, u.x), u.y),
             mix(mix(n001, n101, u.x), mix(n011, n111, u.x), u.y), u.z);
}
const mat3 M3 = mat3(0.00, 0.80, 0.60, -0.80, 0.36, -0.48, -0.60, -0.48, 0.64);
vec3 rot3(vec3 p) { return M3 * p; }
float fbm3(vec3 p, int oct) {
  float a = 0.5, s = 0.0;
  for (int i = 0; i < oct; i++) {
    s += a * vnoise3(p);
    p = rot3(p) * 2.03 + vec3(7.1, 3.3, 5.7);
    a *= 0.5;
  }
  return s;
}
float ridge3(vec3 p, int oct) {
  float a = 0.52, s = 0.0;
  for (int i = 0; i < oct; i++) {
    float n = vnoise3(p);
    float r = 1.0 - abs(2.0 * n - 1.0);
    s += a * r * r;
    p = rot3(p) * 2.07 + vec3(4.9, 9.3, 2.7);
    a *= 0.52;
  }
  return s;
}
vec3 vortex(vec3 p, vec3 c, vec3 n, float rad, float strength) {
  vec3 d = p - c;
  float w = exp(-dot(d, d) / (rad * rad));
  float ang = strength * w;
  float dp = dot(d, n);
  vec3 par = n * dp;
  vec3 perp = d - par;
  float cs = cos(ang), sn = sin(ang);
  return c + par + cs * perp + sn * cross(n, perp);
}

vec3 ramp3(vec3 a, vec3 b, vec3 c, float x) {
  x = clamp(x, 0.0, 1.0);
  return x < 0.5 ? mix(a, b, x * 2.0) : mix(b, c, (x - 0.5) * 2.0);
}
// 八色区：深蓝 / 青蓝 / 紫 / 玫红 / 翠绿 / 琥珀 / 冰蓝 / 洋红紫
vec3 nebulaPalette(float x, float tone) {
  vec3 c0 = ramp3(vec3(0.010, 0.045, 0.14), vec3(0.03, 0.20, 0.64), vec3(0.42, 0.70, 1.00), tone);
  vec3 c1 = ramp3(vec3(0.010, 0.070, 0.11), vec3(0.03, 0.30, 0.44), vec3(0.42, 0.82, 0.88), tone);
  vec3 c2 = ramp3(vec3(0.045, 0.035, 0.18), vec3(0.26, 0.13, 0.62), vec3(0.66, 0.55, 0.95), tone);
  vec3 c3 = ramp3(vec3(0.13, 0.015, 0.05), vec3(0.55, 0.11, 0.18), vec3(0.95, 0.48, 0.34), tone);
  vec3 c4 = ramp3(vec3(0.012, 0.075, 0.035), vec3(0.05, 0.38, 0.16), vec3(0.42, 0.92, 0.52), tone);
  vec3 c5 = ramp3(vec3(0.12, 0.055, 0.015), vec3(0.60, 0.28, 0.06), vec3(0.95, 0.72, 0.36), tone);
  vec3 c6 = ramp3(vec3(0.012, 0.060, 0.085), vec3(0.05, 0.34, 0.48), vec3(0.52, 0.88, 0.95), tone);
  vec3 c7 = ramp3(vec3(0.10, 0.02, 0.14), vec3(0.48, 0.14, 0.56), vec3(0.95, 0.62, 0.92), tone);
  float hw = 0.105;
  float w0 = 1.0 - smoothstep(0.0, hw, abs(x - 0.060));
  float w1 = 1.0 - smoothstep(0.0, hw, abs(x - 0.180));
  float w2 = 1.0 - smoothstep(0.0, hw, abs(x - 0.300));
  float w3 = 1.0 - smoothstep(0.0, hw, abs(x - 0.420));
  float w4 = 1.0 - smoothstep(0.0, hw, abs(x - 0.540));
  float w5 = 1.0 - smoothstep(0.0, hw, abs(x - 0.660));
  float w6 = 1.0 - smoothstep(0.0, hw, abs(x - 0.780));
  float w7 = 1.0 - smoothstep(0.0, hw, abs(x - 0.900));
  float sw = w0 + w1 + w2 + w3 + w4 + w5 + w6 + w7 + 1e-4;
  return (c0 * w0 + c1 * w1 + c2 * w2 + c3 * w3 + c4 * w4 + c5 * w5 + c6 * w6 + c7 * w7) / sw;
}

float lobe(vec3 x, vec3 c, float inv, float w) {
  return (1.0 - length((x - c) * inv)) * w;
}

// 大圆团：1 个近圆形主体 + 18 个互相重叠/缠绕的团簇 + 边缘不规则卫星团，整体呈不规则圆形/球状
float clusters(vec3 x) {
  float r = length(x);
  float m = (1.0 - r / 1.58) * 0.95;
  // 中心与中层团簇（彼此重叠成一大片）
  m = max(m, lobe(x, vec3( 0.00, 0.00, 0.00), 0.78, 1.00));
  m = max(m, lobe(x, vec3( 0.55, 0.40, 0.18), 1.35, 0.88));
  m = max(m, lobe(x, vec3(-0.52, 0.44,-0.25), 1.40, 0.86));
  m = max(m, lobe(x, vec3( 0.28,-0.58, 0.42), 1.32, 0.88));
  m = max(m, lobe(x, vec3(-0.38,-0.50,-0.52), 1.40, 0.84));
  m = max(m, lobe(x, vec3( 0.42, 0.52,-0.48), 1.38, 0.86));
  m = max(m, lobe(x, vec3(-0.60,-0.18, 0.52), 1.36, 0.86));
  m = max(m, lobe(x, vec3( 0.15, 0.25, 0.66), 1.42, 0.82));
  m = max(m, lobe(x, vec3(-0.18, 0.68, 0.30), 1.45, 0.82));
  m = max(m, lobe(x, vec3( 0.62,-0.10,-0.30), 1.35, 0.86));
  m = max(m, lobe(x, vec3(-0.15,-0.30, 0.62), 1.45, 0.80));
  m = max(m, lobe(x, vec3( 0.20,-0.66,-0.22), 1.42, 0.82));
  // 外圈团簇（把轮廓撑成不规则圆）
  m = max(m, lobe(x, vec3( 0.95, 0.25, 0.18), 1.85, 0.74));
  m = max(m, lobe(x, vec3(-0.92, 0.30,-0.22), 1.90, 0.72));
  m = max(m, lobe(x, vec3( 0.22, 0.96,-0.30), 1.85, 0.72));
  m = max(m, lobe(x, vec3(-0.28,-0.92, 0.22), 1.90, 0.72));
  m = max(m, lobe(x, vec3( 0.18,-0.25, 0.96), 1.85, 0.72));
  m = max(m, lobe(x, vec3(-0.22, 0.25,-0.92), 1.90, 0.70));
  m = max(m, lobe(x, vec3( 0.62, 0.62, 0.42), 1.70, 0.68));
  m = max(m, lobe(x, vec3(-0.64,-0.55,-0.38), 1.70, 0.68));
  return m;
}

// 多处恒星形成热核（亮结）：分布在圆团各处，交汇处出现更亮的核心
float knots(vec3 p) {
  float k = 0.0;
  vec3 d;
  d = p - vec3(-0.55, 0.18, 0.12); k += 0.58 * exp(-dot(d, d) / 0.075);
  d = p - vec3( 0.15, 0.42, 0.22); k += 0.74 * exp(-dot(d, d) / 0.060);
  d = p - vec3( 0.62,-0.25,-0.20); k += 0.60 * exp(-dot(d, d) / 0.070);
  d = p - vec3(-0.15,-0.35, 0.52); k += 0.56 * exp(-dot(d, d) / 0.060);
  d = p - vec3( 0.52, 0.48,-0.35); k += 0.52 * exp(-dot(d, d) / 0.072);
  d = p - vec3(-0.68,-0.42, 0.10); k += 0.50 * exp(-dot(d, d) / 0.055);
  d = p - vec3( 0.05,-0.62,-0.42); k += 0.48 * exp(-dot(d, d) / 0.058);
  d = p - vec3( 0.35,-0.05, 0.72); k += 0.50 * exp(-dot(d, d) / 0.052);
  d = p - vec3(-0.42, 0.62,-0.42); k += 0.44 * exp(-dot(d, d) / 0.050);
  d = p - vec3( 0.82, 0.18, 0.42); k += 0.42 * exp(-dot(d, d) / 0.048);
  d = p - vec3(-0.20, 0.10,-0.75); k += 0.42 * exp(-dot(d, d) / 0.048);
  return k;
}

void main() {
  // 图集：y 行 = z 切片 × NY + 层内行；uv 与 3D 纹理坐标一一对应
  float slice = floor(gl_FragCoord.y / uN.y);
  vec3 uv = vec3(gl_FragCoord.x / uN.x, mod(gl_FragCoord.y, uN.y) / uN.y, (slice + 0.5) / uN.z);
  vec3 p = (uv * 2.0 - 1.0) * vec3(` + BOX_X + `, ` + BOX_Y + `, ` + BOX_Z + `);

  // 1) 大尺度域扭曲
  vec3 pw = p * vec3(1.10, 1.15, 1.15);
  vec3 w = vec3(
    fbm3(pw + vec3(0.0, 1.7, 3.2), 2),
    fbm3(pw + vec3(4.3, 8.1, 2.5), 2),
    fbm3(pw + vec3(7.7, 3.9, 6.1), 2)
  ) - 0.5;
  vec3 q = p + 0.40 * w;

  // 2) 十二个 3D 涡旋（分布在圆团各处，方向各异）
  q = vortex(q, vec3( 0.02, 0.04, 0.00), normalize(vec3( 0.35, 1.00,  0.22)), 0.52, 2.5);
  q = vortex(q, vec3( 0.58, 0.30, 0.18), normalize(vec3( 1.00, 0.35,  0.45)), 0.22, 3.0);
  q = vortex(q, vec3(-0.55, 0.34,-0.18), normalize(vec3(-0.30, 0.95,  0.70)), 0.23, 2.7);
  q = vortex(q, vec3( 0.32,-0.52, 0.38), normalize(vec3( 0.75, 0.20,  0.95)), 0.21, 2.6);
  q = vortex(q, vec3(-0.42,-0.46,-0.42), normalize(vec3(-0.20, 0.85, -0.65)), 0.22, 2.8);
  q = vortex(q, vec3( 0.44, 0.50,-0.32), normalize(vec3( 0.85, 0.55, -0.50)), 0.20, 2.6);
  q = vortex(q, vec3(-0.58,-0.16, 0.46), normalize(vec3(-0.70, 0.45,  0.75)), 0.20, 2.6);
  q = vortex(q, vec3( 0.18, 0.56, 0.52), normalize(vec3( 0.45, 0.80,  0.65)), 0.19, 2.5);
  q = vortex(q, vec3(-0.20, 0.60,-0.48), normalize(vec3(-0.50, 0.90, -0.35)), 0.20, 2.6);
  q = vortex(q, vec3( 0.88, 0.20, 0.14), normalize(vec3( 0.85, 0.30,  0.60)), 0.17, 2.4);
  q = vortex(q, vec3(-0.88,-0.22, 0.16), normalize(vec3(-0.70, 0.40,  0.80)), 0.17, 2.4);
  q = vortex(q, vec3( 0.08,-0.84, 0.22), normalize(vec3( 0.25, 0.90, -0.45)), 0.18, 2.4);

  // 3) 多团块连成一大片（整体近圆形，边界不规则）
  float lump = fbm3(p * 1.12 + vec3(11.3, 2.1, 5.7), 3) - 0.5;
  float radial = clusters(p);
  float big = smoothstep(0.06, 0.46, radial + 1.0 * lump + 0.10);
  float limbs = smoothstep(0.00, 0.34, radial + 1.15 * lump);

  // 4) 云体结构（高频细节保持甚至更密）
  float cloud = fbm3(q * 3.35 + vec3(1.3, 5.1, 9.7), 4);
  float fil = ridge3(q * 3.95 + vec3(6.1, 2.7, 4.4), 3);
  float fine = fbm3(q * 8.40 + vec3(3.3, 8.8, 1.1), 2);
  float body = smoothstep(0.35, 0.82, cloud + 0.17 * (fil - 0.40) + 0.07 * (fine - 0.5));
  float wisp = pow(fil, 2.0) * (0.30 + 0.70 * cloud);
  float cav = fbm3(q * vec3(1.15, 1.25, 1.25) + vec3(9.1, 4.3, 2.2), 2);
  float region = big * smoothstep(0.22, 0.50, cav);
  float dMain = region * body * 0.88 + limbs * wisp * 0.68 * smoothstep(0.20, 0.56, cav);

  // 弥漫薄雾：把各团块/气带之间连成更延绵的一片（降低浓度，内部更通透）
  float hazeField = fbm3(q * vec3(0.92, 1.08, 1.08) + vec3(2.7, 6.1, 3.3), 3);
  float haze = smoothstep(0.30, 0.72, hazeField) * smoothstep(-0.05, 0.45, radial + 0.8 * lump + 0.12);
  dMain += haze * 0.18 * (0.6 + 0.4 * fil);

  // 尘埃暗带
  float dust = smoothstep(0.52, 0.76, fbm3(q * 2.20 + vec3(4.0, 1.0, 7.2), 2)) * smoothstep(0.2, 0.6, cloud);
  dMain *= 1.0 - 0.55 * dust;

  // 5) 多股 3D 缠绕气带：三组不同轴向的螺旋气带，在圆团里互相穿插缠绕
  vec3 qs = p + 0.26 * w;
  qs = vortex(qs, vec3(0.02, 0.04, 0.00), normalize(vec3(0.35, 1.00, 0.22)), 0.52, 1.3);
  float envX = 1.0 - smoothstep(1.16, 1.62, length(p));
  float dStr = 0.0, regStr = 0.0, litStr = 0.0, glowStr = 0.0;
  vec3 axArr[3];
  axArr[0] = normalize(vec3(0.16, 1.00, 0.24));
  axArr[1] = normalize(vec3(0.92, 0.22, 0.34));
  axArr[2] = normalize(vec3(0.28, 0.34, 0.90));
  for (int fam = 0; fam < 3; fam++) {
    vec3 A = axArr[fam];
    vec3 e1 = normalize(cross(A, vec3(0.31, 0.12, 0.94)));
    vec3 e2 = cross(A, e1);
    float t = dot(qs, A);
    float uu = dot(qs, e1);
    float vv = dot(qs, e2);
    int strands = fam == 2 ? 3 : 4;
    for (int k = 0; k < 4; k++) {
      if (k >= strands) break;
      float fk = float(k) + float(fam) * 1.7;
      float twist = fam == 0 ? 1.9 : (fam == 1 ? 2.2 : 1.6);
      float phase = fk * 2.39996 + float(fam) * 1.3;
      // 气带中心绕轴螺旋，粗细半径沿途起伏
      float swell = 0.60 + 0.55 * (0.5 + 0.5 * sin(t * 1.35 + fk * 1.7)) * (0.5 + 0.5 * cos(t * 2.1 - fk * 0.9));
      float rr = (0.26 + 0.05 * sin(t * 1.6 + fk * 2.1)) * (0.72 + 0.42 * swell);
      vec2 c2 = vec2(cos(t * twist + phase), sin(t * twist + phase)) * rr;
      vec2 d2 = vec2(uu, vv) - c2;
      float ww = (0.050 + 0.022 * sin(t * 2.35 + fk * 2.3)) * (0.80 + 0.30 * swell);
      float g = exp(-dot(d2, d2) / (ww * ww));
      float clump = 0.55 + 0.30 * sin(t * 2.2 + fk * 2.3) + 0.15 * sin(t * 5.0 + fk * 4.1);
      clump = max(clump, 0.0);
      float st = g * (0.42 + 0.58 * clump) * (0.58 + 0.72 * (fine - 0.30));
      st = max(st, 0.0);
      float colK = 0.055 + fk * 0.105 + float(fam) * 0.17;
      float seg = 0.30 * (0.5 + 0.5 * sin(t * 0.45 + fk * 1.3 + 0.7));
      regStr += st * fract(colK + seg);
      dStr += st;
      glowStr += st * clamp(0.34 + 0.58 * clump, 0.0, 1.0);
      vec2 sd = normalize(d2 + vec2(1e-5));
      litStr += st * (0.60 + 0.40 * dot(sd, normalize(vec2(-0.35, 0.60))));
    }
  }
  dStr *= envX; regStr *= envX; litStr *= envX; glowStr *= envX;

  // 6) 主体云受光 + 热度 + 亮结
  vec3 L = normalize(vec3(-0.45, 0.62, 0.55));
  vec3 pl = p + L * 0.10;
  float radialL = clusters(pl);
  float lumpL = fbm3(pl * 1.12 + vec3(11.3, 2.1, 5.7), 3) - 0.5;
  float bigL = smoothstep(0.06, 0.46, radialL + 1.0 * lumpL + 0.10);
  float shade = clamp(0.5 + 2.4 * (big - bigL) + 1.6 * (cloud - 0.5), 0.0, 1.0);
  float knot = knots(p) * smoothstep(0.20, 0.60, cloud);
  float litC = clamp(0.22 + 0.95 * shade + 0.35 * knot, 0.0, 1.0);
  float glowC = clamp(pow(fil, 1.8) * 0.62 + smoothstep(0.52, 0.94, cloud) * 0.48 + 0.10 * smoothstep(0.55, 0.9, big) + 0.55 * knot, 0.0, 1.0);
  // 主体云颜色在圆团内部形成多个渐变色调区域
  float regC = clamp(1.75 * fbm3(q * vec3(0.52, 0.58, 0.58) + vec3(13.1, 4.7, 8.3), 2) - 0.38
    + 0.22 * (fbm3(p * 0.72 + vec3(2.3, 8.1, 4.9), 2) - 0.5), 0.0, 1.0);
  dMain *= 1.0 + 0.35 * knot;

  // 内部更通透：中心区域云体密度进一步衰减，外缘保留厚度
  float rCore = length(p) / 1.58;
  dMain *= mix(0.50, 1.0, smoothstep(0.05, 0.80, rCore));

  // 盒子六面淡出：避免贴到包围盒边界出现平切面
  float edgeX = 1.0 - smoothstep(` + (BOX_X * 0.88) + `, ` + (BOX_X * 0.995) + `, abs(p.x));
  float edgeY = 1.0 - smoothstep(` + (BOX_Y * 0.88) + `, ` + (BOX_Y * 0.995) + `, abs(p.y));
  float edgeZ = 1.0 - smoothstep(` + (BOX_Z * 0.88) + `, ` + (BOX_Z * 0.995) + `, abs(p.z));
  float edge = edgeX * edgeY * edgeZ;
  dMain *= edge;
  dStr *= edge;

  // 7) 合并 → 线性发光色（整体密度略降、内部更透明；发光适当补偿保持亮度）
  float wMain = dMain;
  float wStr = dStr * 1.10;
  float wsum = wMain + wStr + 1e-5;
  float dens = clamp((wMain + wStr) * 0.82, 0.0, 1.0);
  float reg = (regC * wMain + regStr * 1.10) / wsum;
  float lit = (litC * wMain + litStr * 1.10) / wsum;
  float glow = (glowC * wMain + glowStr * 1.10) / wsum;

  float tone = clamp(0.04 + 0.50 * glow + 0.28 * dens, 0.0, 1.0);
  vec3 pal = nebulaPalette(reg, tone);
  float g2 = 0.10 + 0.92 * glow;
  vec3 emis = pal * g2 * (0.34 + 0.92 * lit) * 1.20;
  emis += mix(pal, vec3(1.0, 0.92, 0.82), 0.35) * pow(glow, 3.0) * lit * 0.12;

  fragColor = vec4(clamp(emis * uColorScale, 0.0, 4.0), dens);
}`;

/** float32 → float16（IEEE 754 位运算，含半数舍入与次正规数） */
const _f32 = new Float32Array(1);
const _u32 = new Uint32Array(_f32.buffer);
function toHalf(val) {
  _f32[0] = val;
  const x = _u32[0];
  const sign = (x >>> 16) & 0x8000;
  const exp = (x >>> 23) & 0xff;
  const mant = x & 0x7fffff;
  if (exp === 0xff) return sign | (mant ? 0x7e00 : 0x7c00);
  const e = exp - 127 + 15;
  if (e >= 31) return sign | 0x7c00;
  if (e <= 0) {
    if (e < -10) return sign;
    const m = (mant | 0x800000) >>> (1 - e);
    return sign | ((m + 0x1000) >>> 13);
  }
  return sign | (e << 10) | ((mant + 0x1000) >>> 13);
}

/**
 * 烘焙一次 3D 体积。
 * @param {boolean} wantHalf true → RGBA16F（读回 Float32 再转 half）；false → RGBA8
 * @returns {{ data: Uint16Array|Uint8Array, half: boolean } | null}
 */
function bakeOnce(wantHalf) {
  const canvas = document.createElement('canvas');
  canvas.width = 1; canvas.height = 1;
  const gl = canvas.getContext('webgl2', {
    antialias: false, alpha: false, depth: false, stencil: false,
    preserveDrawingBuffer: false, powerPreference: 'high-performance',
  });
  if (!gl) return null;

  const compile = (type, src) => {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(sh);
      gl.deleteShader(sh);
      throw new Error('NEBULA_SHADER_FAIL ' + log);
    }
    return sh;
  };
  const vs = compile(gl.VERTEX_SHADER, VS);
  const fs = compile(gl.FRAGMENT_SHADER, BAKE_FS);
  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  const cleanup = () => {
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  };
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    console.error('NEBULA_LINK_FAIL', gl.getProgramInfoLog(prog));
    cleanup();
    return null;
  }

  const half = !!wantHalf && !!gl.getExtension('EXT_color_buffer_float');
  const H = NY * NZ;
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texStorage2D(gl.TEXTURE_2D, 1, half ? gl.RGBA16F : gl.RGBA8, NX, H);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);

  const fbo = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
    cleanup();
    return null;
  }
  gl.viewport(0, 0, NX, H);
  gl.disable(gl.DEPTH_TEST);
  gl.disable(gl.BLEND);
  gl.useProgram(prog);
  gl.uniform3f(gl.getUniformLocation(prog, 'uN'), NX, NY, NZ);
  gl.uniform1f(gl.getUniformLocation(prog, 'uColorScale'), half ? 1.0 : 0.25);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  gl.finish();

  if (half) {
    const f32 = new Float32Array(NX * H * 4);
    gl.readPixels(0, 0, NX, H, gl.RGBA, gl.FLOAT, f32);
    const err = gl.getError();
    if (err !== gl.NO_ERROR) {
      cleanup();
      return null;          // 读回失败 → 调用方退回 RGBA8
    }
    const out = new Uint16Array(NX * H * 4);
    let nonzero = false;
    for (let i = 0; i < out.length; i++) {
      const v = f32[i];
      if (v !== 0) { nonzero = true; out[i] = toHalf(v); }
    }
    if (!nonzero) { cleanup(); return null; }
    cleanup();
    return { data: out, half: true };
  }

  const out = new Uint8Array(NX * H * 4);
  gl.readPixels(0, 0, NX, H, gl.RGBA, gl.UNSIGNED_BYTE, out);
  const err = gl.getError();
  if (err !== gl.NO_ERROR) { cleanup(); return null; }
  cleanup();
  return { data: out, half: false };
}

/* ============================ 渲染 ============================ */
function buildNebulaMaterial(tex, decode) {
  const uOrig = uniform(new Vector3(0, 0, 0));
  const uSteps = uniform(STEPS_DEFAULT, 'float');
  const uDecode = uniform(decode, 'float');

  // 光线步进：p 空间（世界坐标 / SCALE_M）里的盒子求交 + 密度/发光累积
  const nebColor = Fn(() => {
    const ro = uOrig;
    const rd = normalize(positionWorld);        // 相机在原点：像素方向即世界方向（盒子无旋转）
    // 安全倒数：避免分量为 0 时出现 0 × ∞ = NaN
    const safeInv = (c) => c.abs().lessThan(1e-6)
      .select(c.greaterThanEqual(0.0).select(float(1e6), float(-1e6)), c.reciprocal());
    const inv = vec3(safeInv(rd.x), safeInv(rd.y), safeInv(rd.z));
    const B = vec3(BOX_X, BOX_Y, BOX_Z);
    const ta = B.negate().sub(ro).mul(inv);
    const tb = B.sub(ro).mul(inv);
    const tmin = min(ta, tb);
    const tmax = max(ta, tb);
    const t0 = max(max(tmin.x, tmin.y), tmin.z);
    const t1 = min(min(tmax.x, tmax.y), tmax.z);

    const acc = vec3(0.0).toVar();
    const alpha = float(0.0).toVar();

    If(t1.greaterThan(max(t0, 0.0)), () => {
      const start = max(t0, 0.0);
      const stepLen = t1.sub(start).div(uSteps);
      // 起点抖动，打散分层条纹
      const jitter = fract(sin(dot(screenCoordinate.xy, vec2(12.9898, 78.233))).mul(43758.5453));
      const t = start.add(stepLen.mul(jitter)).toVar();
      const trans = float(1.0).toVar();
      Loop({ start: 0.0, end: STEPS_MAX, type: 'float', name: 'i' }, ({ i }) => {
        If(i.greaterThanEqual(uSteps), () => { Break(); });
        const p = ro.add(rd.mul(t));
        const uvw = p.div(B).mul(0.5).add(0.5);
        const s = texture3D(tex, uvw);
        const d = s.a;
        If(d.greaterThan(0.004), () => {
          const att = exp(d.mul(SIGMA).mul(stepLen).negate());
          acc.addAssign(trans.mul(s.rgb).mul(uDecode).mul(float(1.0).sub(att)));
          trans.mulAssign(att);
          If(trans.lessThan(0.02), () => { Break(); });
        });
        t.addAssign(stepLen);
      });
      alpha.assign(float(1.0).sub(trans));
    });
    return vec4(acc, alpha);
  });

  const px = nebColor();
  const mat = new MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
    side: BackSide,
    blending: CustomBlending,
    blendEquation: AddEquation,
    blendSrc: OneFactor,
    blendDst: OneMinusSrcAlphaFactor,
    toneMapped: false,
  });
  mat.colorNode = px.rgb;      // 已按透射率预乘的线性发光色
  mat.opacityNode = px.a;      // 1 − 透射率
  mat.fog = false;
  return { mat, uOrig, uSteps };
}

export class NebulaSystem {
  /**
   * @param {object} o
   * @param {import('three').Scene} o.scene
   * @param {object} o.env            flightEnv（取 earth 天体中心）
   */
  constructor({ scene, env }) {
    this.scene = scene;
    this.env = env;
    this.group = new Group();
    this.group.name = 'NebulaVolume';
    this.mesh = null;
    this.ready = false;
    this.dist = Infinity;        // 相机到星云中心距离（m）
    this.earth = env?.bodies?.find((b) => b.key === EARTH_KEY) ?? null;
    this.centerOffset = NEBULA_CENTER_OFFSET_M;
    this._uOrig = null;
    this._uSteps = null;
    this._steps = STEPS_DEFAULT;
    this._accT = 0;
    this._accN = 0;
    this._cool = 0;
  }

  /** 世界坐标下的星云中心（地球中心 + 固定偏移） */
  centerWorld(out = [0, 0, 0]) {
    const c = this.earth?.center ?? [0, 0, 0];
    out[0] = c[0] + this.centerOffset[0];
    out[1] = c[1] + this.centerOffset[1];
    out[2] = c[2] + this.centerOffset[2];
    return out;
  }

  /** 启动时调用一次：烘焙体积并建好渲染网格（烘焙耗时主要在 GPU 一次性计算） */
  async init() {
    const t0 = performance.now();
    let baked = null;
    try {
      baked = bakeOnce(true) ?? bakeOnce(false);
    } catch (err) {
      console.warn('NEBULA_BAKE_FAIL ' + (err?.message || err));
      return false;
    }
    if (!baked) {
      console.warn('NEBULA_BAKE_FAIL 无法生成体积数据');
      return false;
    }
    const tex = new Data3DTexture(baked.data, NX, NY, NZ);
    tex.format = RGBAFormat;
    tex.type = baked.half ? HalfFloatType : UnsignedByteType;
    tex.minFilter = LinearFilter;
    tex.magFilter = LinearFilter;
    tex.wrapS = ClampToEdgeWrapping;
    tex.wrapT = ClampToEdgeWrapping;
    tex.wrapR = ClampToEdgeWrapping;
    tex.unpackAlignment = 1;
    tex.generateMipmaps = false;
    tex.needsUpdate = true;
    tex.name = 'NebulaVolumeTex';

    const { mat, uOrig, uSteps } = buildNebulaMaterial(tex, baked.half ? 1.0 : 4.0);
    this._uOrig = uOrig;
    this._uSteps = uSteps;
    const mesh = new Mesh(new BoxGeometry(2, 2, 2), mat);
    mesh.name = 'NebulaBox';
    // 局部坐标 [-1,1]³ → p 空间（×BOX）→ 世界（×SCALE_M）
    mesh.scale.set(NEBULA_SCALE_M * BOX_X, NEBULA_SCALE_M * BOX_Y, NEBULA_SCALE_M * BOX_Z);
    mesh.frustumCulled = false;
    this.mesh = mesh;
    this.group.add(mesh);
    this.scene.add(this.group);
    this.ready = true;
    console.log('NEBULA_READY ' + JSON.stringify({
      bakeMs: Math.round(performance.now() - t0),
      format: baked.half ? 'RGBA16F' : 'RGBA8',
      dims: [NX, NY, NZ],
      scaleM: NEBULA_SCALE_M,
      fullLengthAu: +(NEBULA_HALF_LENGTH_M * 2 / NEBULA_AU).toFixed(2),
      widthAu: +(NEBULA_HALF_WIDTH_M * 2 / NEBULA_AU).toFixed(2),
      helioRadiusAu: NEBULA_HELIO_RADIUS_AU,
      centerOffsetM: this.centerOffset.map((v) => Math.round(v)),
    }));
    return true;
  }

  /** 每帧（在 placeCamera / 虫洞更新之后调用）：相机相对定位 + 自适应步数 */
  update(dt, camRender) {
    if (!this.ready || !this.mesh) return;
    const earth = this.earth;
    if (!earth) { this.mesh.visible = false; return; }
    // 与虫洞同一套「天体中心 → 相机锚点」两级减法，保高精度
    const ox = earth.center[0] - camRender.ax + this.centerOffset[0];
    const oy = earth.center[1] - camRender.ay + this.centerOffset[1];
    const oz = earth.center[2] - camRender.az + this.centerOffset[2];
    const rx = ox - camRender.x;
    const ry = oy - camRender.y;
    const rz = oz - camRender.z;
    const dist = Math.hypot(rx, ry, rz);
    this.dist = dist;
    const vis = dist < HIDE_DIST_M;
    this.mesh.visible = vis;
    if (!vis) return;
    this.mesh.position.set(rx, ry, rz);
    // 相机在 p 空间的位置 = -(星云中心相机相对坐标) / SCALE_M
    this._uOrig.value.set(-rx / NEBULA_SCALE_M, -ry / NEBULA_SCALE_M, -rz / NEBULA_SCALE_M);

    // 自适应步数：靠近/内部全屏占满时如果仍掉帧，降步数保帧率；富余时缓慢加回
    // （远处只占一小块时不动）
    if (!(dt > 0) || dt > 0.25) return;
    this._accT += dt;
    this._accN++;
    if (this._accT < 1.2) return;
    const avg = this._accT / this._accN;
    this._accT = 0; this._accN = 0;
    const near = dist < NEBULA_SCALE_M * 2.6;
    if (!near) {
      if (this._steps < STEPS_DEFAULT && this._cool <= 0) {
        this._steps = STEPS_DEFAULT;
        this._uSteps.value = this._steps;
      }
      return;
    }
    if (avg > 1 / 52 && this._steps > STEPS_MIN) {
      this._steps = Math.max(STEPS_MIN, this._steps - 12);
      this._uSteps.value = this._steps;
      this._cool = 2;
    } else if (avg < 1 / 58 && this._steps < STEPS_MAX) {
      if (this._cool > 0) { this._cool--; return; }
      this._steps = Math.min(STEPS_MAX, this._steps + 6);
      this._uSteps.value = this._steps;
    } else if (this._cool > 0) {
      this._cool--;
    }
  }
}
