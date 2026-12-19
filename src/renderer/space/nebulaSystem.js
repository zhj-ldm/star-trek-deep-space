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

// 体积盒：X 方向拉得很长（贯穿多股长气带与多团云），Y/Z 为云团截面
const BOX_X = 3.2, BOX_Y = 1.0, BOX_Z = 1.0;
// 消光系数（越小越透明）：3.4
const SIGMA = 3.4;
// 体积分辨率
const NX = 240, NY = 104, NZ = 104;

// 世界尺寸：p 空间 1 单位 = SCALE_M 米
// 主云团直径约 3.1 AU（约 30 个地球直径），整条复合体长 2×3.2×SCALE ≈ 9.4 AU（约 11 亿公里，
// 约 110 个地球直径），宽约 2.9 AU —— 柯伊伯带里一个真正的巨型星云系统。
export const NEBULA_SCALE_M = 2.2e11;
export const NEBULA_HALF_LENGTH_M = BOX_X * NEBULA_SCALE_M;
export const NEBULA_HALF_WIDTH_M = NEBULA_SCALE_M;
// 导航到达球半径：停在云体边缘（星云就在眼前、四周被云气包住）
export const NEBULA_ARRIVE_RADIUS_M = NEBULA_SCALE_M * 1.05;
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

// 主团 + 左右团 + 过渡桥团 + 两端卫星团 + 偏离主带的孤云：共 8 团沿 X 连成一大片
float clusters(vec3 x) {
  float r0 = 1.0 - length(x * vec3(0.62, 0.95, 0.93));
  float r1 = 1.0 - length((x - vec3(-1.72, 0.12, -0.06)) * vec3(1.02, 1.28, 1.26));
  float r2 = 1.0 - length((x - vec3( 1.75,-0.10, 0.08)) * vec3(1.02, 1.28, 1.26));
  float r3 = (1.0 - length((x - vec3(-0.90, 0.40, 0.28)) * vec3(1.62, 1.82, 1.82))) * 0.92;
  float r4 = (1.0 - length((x - vec3( 0.92,-0.34,-0.26)) * vec3(1.62, 1.82, 1.82))) * 0.92;
  float r5 = (1.0 - length((x - vec3(-2.66, 0.34, 0.22)) * vec3(2.05, 2.25, 2.25))) * 0.86;
  float r6 = (1.0 - length((x - vec3( 2.68,-0.30, 0.26)) * vec3(2.05, 2.25, 2.25))) * 0.86;
  float r7 = (1.0 - length((x - vec3( 0.18, 0.56,-0.40)) * vec3(2.35, 2.45, 2.45))) * 0.78;
  return max(max(max(r0, max(r1, r2)), max(r3, r4)), max(max(r5, r6), r7));
}

// 几处恒星形成热核（亮结）：让长带和团块交汇处出现更亮的核心
float knots(vec3 p) {
  float k = 0.0;
  vec3 d;
  d = p - vec3(-1.62, 0.16,-0.04); k += 0.60 * exp(-dot(d, d) / 0.17);
  d = p - vec3(-0.10, 0.34, 0.26); k += 0.78 * exp(-dot(d, d) / 0.14);
  d = p - vec3( 0.95,-0.32,-0.24); k += 0.62 * exp(-dot(d, d) / 0.16);
  d = p - vec3( 1.72,-0.08, 0.08); k += 0.68 * exp(-dot(d, d) / 0.17);
  d = p - vec3( 2.66,-0.30, 0.26); k += 0.52 * exp(-dot(d, d) / 0.12);
  d = p - vec3(-2.64, 0.32, 0.22); k += 0.50 * exp(-dot(d, d) / 0.12);
  d = p - vec3( 0.18, 0.56,-0.40); k += 0.54 * exp(-dot(d, d) / 0.13);
  return k;
}

void main() {
  // 图集：y 行 = z 切片 × NY + 层内行；uv 与 3D 纹理坐标一一对应
  float slice = floor(gl_FragCoord.y / uN.y);
  vec3 uv = vec3(gl_FragCoord.x / uN.x, mod(gl_FragCoord.y, uN.y) / uN.y, (slice + 0.5) / uN.z);
  vec3 p = (uv * 2.0 - 1.0) * vec3(` + BOX_X + `, ` + BOX_Y + `, ` + BOX_Z + `);

  // 1) 大尺度域扭曲
  vec3 pw = p * vec3(0.82, 1.05, 1.05);
  vec3 w = vec3(
    fbm3(pw + vec3(0.0, 1.7, 3.2), 2),
    fbm3(pw + vec3(4.3, 8.1, 2.5), 2),
    fbm3(pw + vec3(7.7, 3.9, 6.1), 2)
  ) - 0.5;
  vec3 q = p + 0.62 * w;

  // 2) 九个 3D 涡旋（沿长带分布，大小不一）
  q = vortex(q, vec3(-0.08, 0.06, 0.00), normalize(vec3(0.35, 1.00, 0.22)), 0.85, 2.6);
  q = vortex(q, vec3( 0.98,-0.12, 0.10), normalize(vec3(1.00, 0.25, 0.30)), 0.30, 3.2);
  q = vortex(q, vec3(-1.05, 0.30,-0.15), normalize(vec3(0.20, 0.90, 1.00)), 0.34, 2.6);
  q = vortex(q, vec3( 1.88, 0.24,-0.26), normalize(vec3(0.80, 0.10, 1.00)), 0.38, 2.5);
  q = vortex(q, vec3(-1.92,-0.26, 0.20), normalize(vec3(0.30, 0.95,-0.40)), 0.34, 2.7);
  q = vortex(q, vec3( 2.58, 0.10, 0.02), normalize(vec3(0.70, 0.45, 0.80)), 0.28, 2.4);
  q = vortex(q, vec3(-2.56,-0.05,-0.04), normalize(vec3(0.55, 0.60,-0.85)), 0.28, 2.4);
  q = vortex(q, vec3( 2.32, 0.38,-0.18), normalize(vec3(0.60, 0.70, 0.40)), 0.30, 2.6);
  q = vortex(q, vec3(-2.30,-0.30, 0.22), normalize(vec3(0.70, 0.50, 0.50)), 0.30, 2.6);

  // 3) 多团块连成一片 + 沿长带延展的云脊
  float lump = fbm3(p * 0.55 + vec3(11.3, 2.1, 5.7), 2) - 0.5;
  float radial = clusters(p);
  float big = smoothstep(0.06, 0.46, radial + 1.0 * lump + 0.10);
  float limbs = smoothstep(0.00, 0.34, radial + 1.15 * lump);

  // 4) 云体结构
  float cloud = fbm3(q * 2.05 + vec3(1.3, 5.1, 9.7), 4);
  float fil = ridge3(q * 2.45 + vec3(6.1, 2.7, 4.4), 3);
  float fine = fbm3(q * 5.40 + vec3(3.3, 8.8, 1.1), 2);
  float body = smoothstep(0.35, 0.82, cloud + 0.17 * (fil - 0.40) + 0.07 * (fine - 0.5));
  float wisp = pow(fil, 2.0) * (0.30 + 0.70 * cloud);
  float cav = fbm3(q * vec3(0.72, 0.95, 0.95) + vec3(9.1, 4.3, 2.2), 2);
  float region = big * smoothstep(0.28, 0.55, cav);
  float dMain = region * body * 0.88 + limbs * wisp * 0.62 * smoothstep(0.22, 0.58, cav);

  // 弥漫薄雾：把各团块/气带之间连成更延绵的一片
  float hazeField = fbm3(q * vec3(0.52, 0.80, 0.80) + vec3(2.7, 6.1, 3.3), 3);
  float haze = smoothstep(0.30, 0.72, hazeField) * smoothstep(-0.05, 0.45, radial + 0.8 * lump + 0.12);
  dMain += haze * 0.26 * (0.6 + 0.4 * fil);

  // 尘埃暗带
  float dust = smoothstep(0.52, 0.76, fbm3(q * 1.35 + vec3(4.0, 1.0, 7.2), 2)) * smoothstep(0.2, 0.6, cloud);
  dMain *= 1.0 - 0.55 * dust;

  // 5) 沿 X 贯穿的多股绞缠气带：9 股（八色区沿途渐变）
  vec3 qs = p + 0.34 * w;
  qs = vortex(qs, vec3(-0.08, 0.06, 0.00), normalize(vec3(0.35, 1.00, 0.22)), 0.85, 1.5);
  qs = vortex(qs, vec3( 1.98,-0.14, 0.12), normalize(vec3(1.00, 0.25, 0.30)), 0.32, 2.0);
  qs = vortex(qs, vec3(-1.98, 0.22,-0.12), normalize(vec3(0.30, 0.90, 0.90)), 0.30, 1.8);
  float sx = qs.x;
  float envX = 1.0 - smoothstep(` + (BOX_X - 0.30) + `, ` + (BOX_X - 0.02) + `, abs(p.x));
  float along = fbm3(vec3(sx * 0.95 + 2.7, 5.3, 1.9), 2) - 0.5;
  float cy = 0.24 * sin(0.92 * sx + 0.6) + 0.34 * along;
  float cz = 0.22 * cos(0.78 * sx + 0.1) + 0.34 * along;
  // 气带粗细沿途起伏：团块之间收成细丝，靠近团块处变粗
  float swell = 0.55 + 0.75 * (0.5 + 0.5 * sin(sx * 0.85 + 0.4)) * (0.5 + 0.5 * cos(sx * 1.55 - 0.3));
  vec2 q2 = vec2(qs.y - cy, qs.z - cz);

  float dStr = 0.0, regStr = 0.0, litStr = 0.0, glowStr = 0.0;
  const vec2 L2 = vec2(-0.35, 0.60);
  for (int k = 0; k < 9; k++) {
    float fk = float(k);
    float tw = 0.94 * sx + fk * 2.39996;
    float rr = (0.082 + 0.032 * sin(sx * 1.3 + fk * 1.7)) * (0.70 + 0.48 * swell);
    vec2 c2 = vec2(cos(tw), sin(tw)) * rr;
    vec2 d2 = q2 - c2;
    float ww = (0.037 + 0.018 * sin(sx * 2.45 + fk * 2.3)) * (0.80 + 0.32 * swell);
    float g = exp(-dot(d2, d2) / (ww * ww));
    float clump = 0.55 + 0.30 * sin(sx * 2.1 + fk * 2.1 + along * 8.0) + 0.15 * sin(sx * 5.0 + fk * 4.3);
    clump = max(clump, 0.0);
    float st = g * (0.42 + 0.58 * clump) * (0.58 + 0.72 * (fine - 0.30));
    st = max(st, 0.0);
    float colK = 0.055 + fk * 0.105;
    // 沿长带缓慢换色：同一股气流飞一段就渐变成另一个色区，交汇处更丰富
    float seg = 0.30 * (0.5 + 0.5 * sin(sx * 0.34 + fk * 1.3 + 0.7));
    regStr += st * fract(colK + seg);
    dStr += st;
    glowStr += st * clamp(0.34 + 0.58 * clump, 0.0, 1.0);
    vec2 sd = normalize(d2 + vec2(1e-5));
    litStr += st * (0.60 + 0.40 * dot(sd, normalize(L2)));
  }
  dStr *= envX; regStr *= envX; litStr *= envX; glowStr *= envX;

  // 6) 主体云受光 + 热度 + 亮结
  vec3 L = normalize(vec3(-0.45, 0.62, 0.55));
  vec3 pl = p + L * 0.14;
  float radialL = clusters(pl);
  float lumpL = fbm3(pl * 0.55 + vec3(11.3, 2.1, 5.7), 2) - 0.5;
  float bigL = smoothstep(0.06, 0.46, radialL + 1.0 * lumpL + 0.10);
  float shade = clamp(0.5 + 2.4 * (big - bigL) + 1.6 * (cloud - 0.5), 0.0, 1.0);
  float knot = knots(p) * smoothstep(0.20, 0.60, cloud);
  float litC = clamp(0.22 + 0.95 * shade + 0.35 * knot, 0.0, 1.0);
  float glowC = clamp(pow(fil, 1.8) * 0.62 + smoothstep(0.52, 0.94, cloud) * 0.48 + 0.10 * smoothstep(0.55, 0.9, big) + 0.55 * knot, 0.0, 1.0);
  // 主体云颜色也沿 X 缓慢偏移：同一大片云里分出不同色调的区域
  float regC = clamp(1.75 * fbm3(q * vec3(0.30, 0.36, 0.36) + vec3(13.1, 4.7, 8.3), 2) - 0.38 + 0.14 * p.x, 0.0, 1.0);
  dMain *= 1.0 + 0.35 * knot;

  // 盒子六面淡出：避免贴到包围盒边界出现平切面
  float edgeX = 1.0 - smoothstep(` + (BOX_X - 0.16) + `, ` + (BOX_X - 0.005) + `, abs(p.x));
  float edgeY = 1.0 - smoothstep(0.88, 0.995, abs(p.y));
  float edgeZ = 1.0 - smoothstep(0.88, 0.995, abs(p.z));
  float edge = edgeX * edgeY * edgeZ;
  dMain *= edge;
  dStr *= edge;

  // 7) 合并 → 线性发光色（更透明、更暗的系数：0.08 + 0.80*glow）
  float wMain = dMain;
  float wStr = dStr * 1.05;
  float wsum = wMain + wStr + 1e-5;
  float dens = clamp(wMain + wStr, 0.0, 1.0);
  float reg = (regC * wMain + regStr * 1.05) / wsum;
  float lit = (litC * wMain + litStr * 1.05) / wsum;
  float glow = (glowC * wMain + glowStr * 1.05) / wsum;

  float tone = clamp(0.04 + 0.50 * glow + 0.28 * dens, 0.0, 1.0);
  vec3 pal = nebulaPalette(reg, tone);
  float g2 = 0.08 + 0.80 * glow;
  vec3 emis = pal * g2 * (0.30 + 0.80 * lit);
  emis += mix(pal, vec3(1.0, 0.92, 0.82), 0.35) * pow(glow, 3.0) * lit * 0.10;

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
