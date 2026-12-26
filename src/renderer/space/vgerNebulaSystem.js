// V'Ger 体积星云（游戏内版本，效果与 VGer星云_体积云.html 原版一致）
// ------------------------------------------------------------------
// 直接移植自 HTML 的 288×320×192 烘焙体积 + 96³ 颗粒纹理 + 同款光线步进/密度/发光公式；
// 不使用 GLB 网格。位置：沿地球→月球方向 4 倍地月距离，再沿垂直于地月连线的水平侧向偏 0.5 倍；
// 尺寸：从地球看与月球视直径/视面积相当（物理直径 4× 月球直径），直径:高 = 4:1。
// 与既有「体积星云」（柯伊伯带，nebulaSystem.js）并存，作为独立导航目标 VGER_KEY。
import {
  Vector3, Mesh, BoxGeometry, MeshBasicNodeMaterial,
  BackSide, CustomBlending, AddEquation, OneFactor, OneMinusSrcAlphaFactor,
  RGBAFormat, RedFormat, UnsignedByteType, HalfFloatType, LinearFilter,
  ClampToEdgeWrapping, RepeatWrapping, Data3DTexture,
} from 'three';
import {
  Fn, uniform, float, vec2, vec3, vec4, texture3D, normalize, positionWorld,
  Loop, If, Break, max, min, exp, sin, cos, dot, fract, screenCoordinate, smoothstep,
} from 'three/tsl';
import { SOLAR_BY_KEY } from '../../shared/solar/solarBodies.js';

const BOX_X = 1.72, BOX_Y = 1.05, BOX_Z = 1.72;
const WORLD_SCALE = 4;   // 整体世界尺度 ×4；体积密度/颗粒密度保持不变
const NX = 288, NY = 320, NZ = 192;
const SIGMA = 2.28;
const STEPS_DEFAULT = 124;
const STEPS_MIN = 72;
const STEPS_MAX = 160;

// 造型参数（世界/p 空间，BOX_X=BOX_Z）：
// 溜溜球体：上下两半镜像对接，共享中心的小轴圆盘（半径 RS，位于 y=0），
// 每个半体是一个向内鼓出的圆弧半球，沿圆弧张开到顶部/底部的大圆盘（半径 RW，位于 y=±H）。
// 体积纹理按“最厚可用状态”烘焙（直径:高 = 2:1，H = RW/2 = 0.75）；
// 运行时用滑块在 2:1 ~ 12:1 之间垂直压缩采样，密度与颗粒尺度随形体一起缩放。
// 总高在直径不变的前提下已整体加厚：新增高度 = 2×单盘（半体）高度，即总高翻倍。
// 原 5:1 体量 → 现在实际为 2.5:1（默认）。
const SHAPE = {
  H: 0.75,             // 烘焙态半厚度（对应 直径:高 = 2:1）
  RS: 0.34,            // 中心小圆盘半径
  RW: 1.50,            // 上/下大圆盘半径（直径 3.0）
};
const RATIO_MIN = 2, RATIO_MAX = 12, RATIO_DEFAULT = 2.5;
function yScaleForRatio(r) {
  r = Math.max(RATIO_MIN, Math.min(RATIO_MAX, r));
  return (SHAPE.RW / r) / SHAPE.H;   // 2:1 → 1.0，2.5:1 → 0.8，5:1 → 0.4，12:1 → 0.1667
}

const VS = `#version 300 es
void main() {
vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const BAKE_FS = `#version 300 es
precision highp float;
out vec4 fragColor;
uniform vec3 uN;
uniform float uSliceOff;
uniform float uColorScale;

float hash31(vec3 p) {
p = fract(p * vec3(0.1031, 0.1030, 0.0973));
p += dot(p, p.yzx + 33.33);
return fract((p.x + p.y) * p.z);
}
float vnoise3(vec3 x) {
vec3 i = floor(x);
vec3 f = fract(x);
vec3 u = f * f * (3.0 - 2.0 * f);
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

vec3 rampBlue(float x) {
x = clamp(x, 0.0, 1.0);
vec3 a = vec3(0.004, 0.012, 0.080);
vec3 b = vec3(0.018, 0.140, 0.700);
vec3 c = vec3(0.075, 0.520, 1.000);
vec3 d = vec3(0.740, 0.940, 1.000);
if (x < 0.36) return mix(a, b, x / 0.36);
if (x < 0.72) return mix(b, c, (x - 0.36) / 0.36);
return mix(c, d, (x - 0.72) / 0.28);
}

void main() {
float slice = floor(gl_FragCoord.y / uN.y) + uSliceOff;
vec3 uv = vec3(gl_FragCoord.x / uN.x, mod(gl_FragCoord.y, uN.y) / uN.y, (slice + 0.5) / uN.z);
vec3 p = (uv * 2.0 - 1.0) * vec3(${BOX_X.toFixed(3)}, ${BOX_Y.toFixed(3)}, ${BOX_Z.toFixed(3)});

const float H  = ${SHAPE.H.toFixed(4)};
const float RS = ${SHAPE.RS.toFixed(4)};
const float RW = ${SHAPE.RW.toFixed(4)};

// ---- 1) 域扭曲：云气边缘略软，但厚度/直径比保持在 1:12 ----
vec3 wv = vec3(
  fbm3(p * 1.95 + vec3(1.7, 4.3, 2.1), 2),
  fbm3(p * 1.95 + vec3(5.2, 2.8, 7.7), 2),
  fbm3(p * 1.95 + vec3(9.1, 6.4, 3.3), 2)
) - 0.5;
vec3 q = p + vec3(0.066 * wv.x, 0.026 * wv.y, 0.066 * wv.z);

// ---- 2) 陀螺包络：中心小圆盘（y=0, 半径 RS）→ 外凸弧面 → 上下大圆盘（y=±H, 半径 RW）----
float ay = abs(q.y);
float tRaw = ay / H;                       // 0 = 中心小圆盘，1 = 大圆盘
float tt = clamp(tRaw, 0.0, 1.0);
float prof = sqrt(max(1.0 - (1.0 - tt) * (1.0 - tt), 0.0)); // 溜溜球半球弧：两半向内鼓出、在中心收成小轴，向外圆顺接入大圆盘
float bodyR = RS + (RW - RS) * prof;
float rho = length(q.xz);
float sideIn = bodyR - rho;                // 到外凸弧面的内距
float capT = H - q.y;                      // 到上大圆盘面的内距
float capB = q.y + H;                      // 到下大圆盘面的内距
float capIn = min(capT, capB);
float inner = min(sideIn, capIn);
float edgeN = fbm3(p * 3.2 + vec3(2.2, 7.7, 1.9), 3) - 0.5;
float d = inner + 0.040 * edgeN;
float env = smoothstep(-0.015, 0.050, d);
float envSolid = smoothstep(0.000, 0.020, d);

float th = atan(q.z, q.x);
float wob = fbm3(p * 2.7 + vec3(4.4, 1.2, 8.8), 2) - 0.5;
float wob2 = fbm3(p * 5.4 + vec3(8.4, 3.1, 5.8), 2) - 0.5;
float v = tt;
float rr = rho / max(bodyR, 1e-3);

// ---- 3) 层叠梯田结构 ----
// 弧面侧壁：沿法向叠薄壳
float uS = sideIn * 8.5 + 0.48 * wob + 0.05 * sin(th * 3.0 + 1.2);
float fs = fract(uS);
float shellS = smoothstep(0.010, 0.048, fs) * (1.0 - smoothstep(0.11, 0.23, fs));
float rimS = exp(-pow((fs - 0.038) / 0.026, 2.0));
// 沿厚度堆叠的水平梯田带（上下各约 5 道）
float uA = tRaw * 5.0 + 0.45 * wob + 0.08 * sin(th * 2.0 + 0.8);
float fa = fract(uA);
float bandA = exp(-pow((fa - 0.065) / 0.075, 2.0));
float terrA = smoothstep(0.010, 0.090, fa) * (1.0 - smoothstep(0.18, 0.36, fa));
// 平行于大圆盘面的内部叠层（上下各约 3 层）
float uC = capIn * 24.0 + 0.35 * wob + 0.18 * wob2;
float fc = fract(uC);
float shellC = smoothstep(0.010, 0.060, fc) * (1.0 - smoothstep(0.14, 0.30, fc));
float rimC = exp(-pow((fc - 0.050) / 0.030, 2.0));
float wFace = max(1.0 - smoothstep(0.012, 0.095, capT), 1.0 - smoothstep(0.012, 0.095, capB));
float shellSurf = mix(shellS, shellC, wFace * 0.88);
float rim = mix(rimS, rimC, wFace * 0.88);

// ---- 4) 上下大圆盘：同心环 + 弧形扇骨 ----
float ringU = rho * 10.5 + 0.52 * wob + 0.22 * wob2 + 0.05 * v;
float ringMain = pow(clamp(1.0 - abs(2.0 * fract(ringU) - 1.0), 0.0, 1.0), 5.0);
float ringTerr = smoothstep(0.02, 0.085, fract(ringU)) * (1.0 - smoothstep(0.24, 0.44, fract(ringU)));
float ringFine = pow(clamp(1.0 - abs(2.0 * fract(rho * 23.0 + 0.80 * wob2 + 0.26 * wob) - 1.0), 0.0, 1.0), 6.0);

float spokeAngle = th * 24.0 + 2.8 * fbm3(p * 2.0 + vec3(3.1, 5.5, 2.2), 2) + 1.15 * rho + 0.9 * q.y * 8.0;
float spokeC = 0.5 + 0.5 * cos(spokeAngle);
float spokeWedge = pow(spokeC, 1.55);
float spokeThin = pow(spokeC, 5.5);
float spokeFine = pow(0.5 + 0.5 * cos(spokeAngle * 2.0 + 1.7 * wob), 6.0);
float spokePatch = 0.48 + 0.52 * smoothstep(0.26, 0.72, fbm3(p * 3.6 + vec3(1.7, 8.2, 3.3), 2));
float spokeRad = smoothstep(0.05, 0.90, rr) * spokePatch;
float spoke = (0.55 * spokeWedge + 0.45 * spokeThin) * spokeRad;

float capPattern = 0.12 + 0.52 * ringMain + 0.64 * ringTerr + 0.26 * ringFine * ringMain
                 + 0.72 * spokeWedge * spokeRad + 0.30 * spokeThin * spokeRad + 0.30 * spokeFine * spokeRad;
capPattern *= 0.72 + 0.44 * spokeWedge * spokeRad;

float axisW = 1.0 - 0.62 * wFace;
float sidePattern = 0.11 + 0.90 * rim + 0.52 * shellSurf + 0.55 * bandA * axisW
                  + 0.40 * terrA * axisW + 0.34 * spoke + 0.18 * spokeFine * axisW;

// ---- 5) 中心接缝（两半小圆盘对接的赤道棱）、核心、云团 ----
float seam = exp(-pow(q.y / 0.052, 2.0)) * smoothstep(0.105, 0.0, abs(sideIn - 0.030));
float core = exp(-rho * rho / (0.085 * 0.085)) * exp(-q.y * q.y / (0.150 * 0.150));
float coreSoft = exp(-rho * rho / (0.36 * 0.36)) * exp(-q.y * q.y / (0.24 * 0.24));
float beam = exp(-rho * rho / (0.05 * 0.05)) * exp(-q.y * q.y / (0.21 * 0.21)) * 0.55;
float halo = exp(-abs(d) * 14.0) * (0.24 + 0.76 * fbm3(vec3(q.x, q.y * 3.0, q.z) * 2.8 + vec3(6.6, 2.2, 4.4), 2));

// 云团噪声：y 方向放大，避免薄盘内出现竖直拉丝
vec3 cq = vec3(q.x, q.y * 3.8, q.z);
float cloud = fbm3(cq * 3.4 + vec3(1.3, 5.1, 9.7), 3);
float cloud2 = fbm3(cq * 6.8 + vec3(4.7, 2.9, 8.1), 2);
float cav = fbm3(cq * 1.6 + vec3(9.1, 4.3, 2.2), 2);

// ---- 6) 分层密度 ----
float dMist = env * (0.014 + 0.052 * smoothstep(0.30, 0.82, cloud));
float dFoam = envSolid * smoothstep(0.24, 0.76, cloud) * (0.44 + 0.56 * smoothstep(0.20, 0.68, cav)) * (0.32 + 0.22 * cloud2);
float dTop = envSolid * exp(-max(capT, 0.0) * 34.0) * clamp(capPattern, 0.0, 3.6) * 0.94;
float dBot = envSolid * exp(-max(capB, 0.0) * 34.0) * clamp(capPattern, 0.0, 3.6) * 0.94;
float dSide = envSolid * exp(-max(sideIn, 0.0) * 22.0) * clamp(sidePattern, 0.0, 3.2) * 0.76;
float dShell = envSolid * (0.58 * shellSurf + 0.88 * rim) * (0.44 + 0.56 * spokeWedge) * 0.64;
float dSeam = envSolid * seam * 0.74;
float dCore = 0.56 * core + 0.15 * coreSoft + 0.09 * beam;
float dens = dMist + dFoam + dTop + dBot + dSide + dShell + dSeam + dCore + 0.010 * halo;
dens *= 0.64 + 0.36 * smoothstep(0.18, 0.62, cav + 0.22 * cloud);
dens = clamp(dens * 1.10, 0.0, 1.0);

// ---- 7) 色彩与发光 ----
float vio = smoothstep(0.52, 0.92, fbm3(cq * 1.4 + vec3(3.7, 8.8, 1.6), 2));
float mag = smoothstep(0.62, 0.95, fbm3(cq * 2.1 + vec3(7.3, 1.8, 5.2), 2)) * smoothstep(0.12, 0.72, v);

// 绿色色带（V'Ger 云气的翠绿/青绿高光）
float grnA = smoothstep(0.40, 0.64, fbm3(cq * 1.8 + vec3(5.1, 1.7, 9.3), 2));
float grnB = smoothstep(0.44, 0.70, fbm3(cq * 2.6 + vec3(2.4, 7.6, 4.1), 2));
float grnR = smoothstep(0.10, 0.95, rr);
float capTone = clamp(0.15 + 0.30 * ringMain + 0.26 * ringTerr + 0.30 * spokeWedge * spokeRad
                    + 0.28 * spokeThin * spokeRad + 0.16 * ringFine * ringMain + 0.10 * spokeFine * spokeRad, 0.0, 1.0);
vec3 topCol = rampBlue(0.055 + 0.88 * capTone);
topCol = mix(topCol, vec3(0.34, 0.16, 0.95), 0.32 * vio * (0.30 + 0.55 * ringTerr));
topCol = mix(topCol, vec3(0.78, 0.30, 0.95), 0.20 * mag * ringTerr);
topCol = mix(topCol, vec3(0.04, 0.92, 0.42), 0.72 * grnA * grnR * (0.40 + 0.60 * max(ringTerr, spokeWedge)));
topCol = mix(topCol, vec3(0.42, 1.00, 0.24), 0.46 * grnB * grnR * max(ringMain, ringTerr));

float sideTone = clamp(0.13 + 0.31 * rim + 0.27 * bandA * axisW + 0.20 * shellSurf + 0.20 * spoke, 0.0, 1.0);
vec3 sideCol = rampBlue(0.045 + 0.84 * sideTone);
sideCol = mix(sideCol, vec3(0.28, 0.14, 0.90), 0.30 * vio);
sideCol = mix(sideCol, vec3(0.62, 0.24, 0.85), 0.18 * mag);
sideCol = mix(sideCol, vec3(0.03, 0.90, 0.42), 0.66 * grnA * (0.40 + 0.60 * bandA));
sideCol = mix(sideCol, vec3(0.40, 0.98, 0.24), 0.38 * grnB * (0.4 + 0.6 * max(bandA, shellSurf)));
vec3 shellCol = rampBlue(0.26 + 0.50 * rim + 0.24 * shellSurf);
shellCol = mix(shellCol, vec3(0.08, 0.96, 0.42), 0.68 * grnA * (0.4 + 0.6 * rim));

vec3 emis = vec3(0.026, 0.070, 0.23) * dMist * 0.9
          + mix(vec3(0.030, 0.095, 0.38), vec3(0.020, 0.30, 0.16), 0.78 * grnA) * dFoam * 2.4
          + topCol * dTop * 11.2
          + topCol * dBot * 11.2
          + sideCol * dSide * 9.2
          + shellCol * dShell * 7.2
          + vec3(0.32, 0.62, 1.00) * dSeam * 5.2
          + vec3(0.85, 0.95, 1.00) * core * 11.8
          + vec3(0.45, 0.72, 1.00) * beam * 1.6
          + vec3(0.20, 0.50, 1.00) * coreSoft * 0.82
          + mix(vec3(0.055, 0.18, 0.62), vec3(0.020, 0.30, 0.20), 0.80 * grnA) * halo * 1.38
          + vec3(0.04, 0.48, 0.22) * dShell * 3.4 * grnB;

// 盒子六面淡出
float edgeX = 1.0 - smoothstep(${(BOX_X * 0.90).toFixed(3)}, ${(BOX_X * 0.995).toFixed(3)}, abs(p.x));
float edgeY = 1.0 - smoothstep(${(BOX_Y * 0.88).toFixed(3)}, ${(BOX_Y * 0.995).toFixed(3)}, abs(p.y));
float edgeZ = 1.0 - smoothstep(${(BOX_Z * 0.90).toFixed(3)}, ${(BOX_Z * 0.995).toFixed(3)}, abs(p.z));
float edge = edgeX * edgeY * edgeZ;
dens *= edge;
emis *= edge;

fragColor = vec4(clamp(emis * uColorScale, 0.0, 16.0), dens);
}`;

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
      throw new Error('BAKE_SHADER_FAIL ' + log);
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
  const cleanup = () => { gl.getExtension('WEBGL_lose_context')?.loseContext(); };
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    console.error('BAKE_LINK_FAIL', gl.getProgramInfoLog(prog));
    cleanup();
    return null;
  }
  const half = !!wantHalf && !!gl.getExtension('EXT_color_buffer_float');
  const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096;
  const rowsPerPage = Math.max(1, Math.min(NZ, Math.floor(maxTex / NY)));
  const pages = Math.ceil(NZ / rowsPerPage);
  const total = NX * NY * NZ * 4;
  const out = half ? new Uint16Array(total) : new Uint8Array(total);
  let anyNonzero = false;
  const t0 = performance.now();
  gl.disable(gl.DEPTH_TEST);
  gl.disable(gl.BLEND);
  gl.useProgram(prog);
  gl.uniform3f(gl.getUniformLocation(prog, 'uN'), NX, NY, NZ);
  gl.uniform1f(gl.getUniformLocation(prog, 'uColorScale'), half ? 1.0 : 0.25);
  const uSlice = gl.getUniformLocation(prog, 'uSliceOff');

  for (let page = 0; page < pages; page++) {
    const z0 = page * rowsPerPage;
    const zc = Math.min(rowsPerPage, NZ - z0);
    const H = zc * NY;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, half ? gl.RGBA16F : gl.RGBA8, NX, H);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    if (!ok) { gl.deleteFramebuffer(fbo); gl.deleteTexture(tex); cleanup(); return null; }
    gl.viewport(0, 0, NX, H);
    gl.uniform1f(uSlice, z0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.finish();

    const dstOff = z0 * NY * NX * 4;
    if (half) {
      // 优先直接读 HALF_FLOAT；失败则退回 FLOAT + JS 半精度转换
      let page16 = new Uint16Array(NX * H * 4);
      gl.readPixels(0, 0, NX, H, gl.RGBA, gl.HALF_FLOAT, page16);
      let err = gl.getError();
      if (err !== gl.NO_ERROR) {
        const tmp = new Float32Array(NX * H * 4);
        gl.readPixels(0, 0, NX, H, gl.RGBA, gl.FLOAT, tmp);
        err = gl.getError();
        if (err !== gl.NO_ERROR) { gl.deleteFramebuffer(fbo); gl.deleteTexture(tex); cleanup(); return null; }
        page16 = new Uint16Array(NX * H * 4);
        for (let i = 0; i < tmp.length; i++) {
          const vv = tmp[i];
          if (vv !== 0) { anyNonzero = true; page16[i] = toHalf(vv); }
        }
      } else {
        for (let i = 0; i < page16.length; i += 97) { if (page16[i] !== 0) { anyNonzero = true; break; } }
      }
      out.set(page16, dstOff);
    } else {
      const page8 = new Uint8Array(NX * H * 4);
      gl.readPixels(0, 0, NX, H, gl.RGBA, gl.UNSIGNED_BYTE, page8);
      const err = gl.getError();
      if (err !== gl.NO_ERROR) { gl.deleteFramebuffer(fbo); gl.deleteTexture(tex); cleanup(); return null; }
      for (let i = 0; i < page8.length; i += 101) { if (page8[i] !== 0 || page8[i + 3] !== 0) { anyNonzero = true; break; } }
      out.set(page8, dstOff);
    }
    gl.deleteFramebuffer(fbo);
    gl.deleteTexture(tex);
  }
  const bakeMs = Math.round(performance.now() - t0);
  cleanup();
  if (!anyNonzero) return null;
  return { data: out, half, bakeMs, pages };
}

function makeGrainTexture() {
  const G = 96;
  const data = new Uint8Array(G * G * G);
  const hash = (i, j, k) => {
    let h = (Math.imul(i, 374761393) + Math.imul(j, 668265263) + Math.imul(k, 1274126177)) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967295;
  };
  const lat = (x, y, z, cell, F) => {
    const fx0 = x / cell, fy0 = y / cell, fz0 = z / cell;
    const ix = Math.floor(fx0), iy = Math.floor(fy0), iz = Math.floor(fz0);
    let tx = fx0 - ix, ty = fy0 - iy, tz = fz0 - iz;
    tx = tx * tx * (3 - 2 * tx); ty = ty * ty * (3 - 2 * ty); tz = tz * tz * (3 - 2 * tz);
    const w = (n, f) => ((n % f) + f) % f;
    const x0 = w(ix, F), x1 = w(ix + 1, F), y0 = w(iy, F), y1 = w(iy + 1, F), z0 = w(iz, F), z1 = w(iz + 1, F);
    const c00 = hash(x0, y0, z0) * (1 - tx) + hash(x1, y0, z0) * tx;
    const c10 = hash(x0, y1, z0) * (1 - tx) + hash(x1, y1, z0) * tx;
    const c01 = hash(x0, y0, z1) * (1 - tx) + hash(x1, y0, z1) * tx;
    const c11 = hash(x0, y1, z1) * (1 - tx) + hash(x1, y1, z1) * tx;
    const c0 = c00 * (1 - ty) + c10 * ty, c1 = c01 * (1 - ty) + c11 * ty;
    return c0 * (1 - tz) + c1 * tz;
  };
  let p = 0;
  for (let z = 0; z < G; z++) for (let y = 0; y < G; y++) for (let x = 0; x < G; x++) {
    const n = 0.46 * lat(x, y, z, 3, 32) + 0.34 * lat(x + 17, y + 9, z + 5, 1, 96) + 0.20 * lat(x, y, z, 6, 16);
    const vv = Math.max(0, Math.min(1, (n - 0.22) / 0.56));
    data[p++] = (vv * 255) | 0;
  }
  const t = new Data3DTexture(data, G, G, G);
  t.format = RedFormat;
  t.type = UnsignedByteType;
  t.minFilter = LinearFilter;
  t.magFilter = LinearFilter;
  t.wrapS = t.wrapT = t.wrapR = RepeatWrapping;
  t.unpackAlignment = 1;
  t.generateMipmaps = false;
  t.needsUpdate = true;
  return t;
}

// 固定为需求比例 4:1（HTML 滑块档位：yScale = (RW/4)/H = 0.5）
const VGER_RATIO = 4.0;
const Y_SCALE = yScaleForRatio(VGER_RATIO);

// ---------------- 位置 / 尺寸（与旧星云互不影响） ----------------
const EARTH_KEY = 'earth';
const MOON_KEY = 'moon';
const EARTH_MOON_DIST_M = (() => {
  const e = SOLAR_BY_KEY[EARTH_KEY]?.orbitPos_m ?? [0, 0, 0];
  const m = SOLAR_BY_KEY[MOON_KEY]?.orbitPos_m ?? [3.19e8, 0.88e8, 1.96e8];
  return Math.hypot(m[0] - e[0], m[1] - e[1], m[2] - e[2]);
})();
const EARTH_MOON_DIR = (() => {
  const e = SOLAR_BY_KEY[EARTH_KEY]?.orbitPos_m ?? [0, 0, 0];
  const m = SOLAR_BY_KEY[MOON_KEY]?.orbitPos_m ?? [3.19e8, 0.88e8, 1.96e8];
  const v = [m[0] - e[0], m[1] - e[1], m[2] - e[2]];
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
})();
const EARTH_MOON_SIDE = (() => {
  const v = [-EARTH_MOON_DIR[2], 0, EARTH_MOON_DIR[0]];
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
})();
const FORWARD_MULT = 4;
const LATERAL_MULT = 0.5;
export const VGER_CENTER_OFFSET_M = [
  EARTH_MOON_DIR[0] * EARTH_MOON_DIST_M * FORWARD_MULT + EARTH_MOON_SIDE[0] * EARTH_MOON_DIST_M * LATERAL_MULT,
  EARTH_MOON_DIR[1] * EARTH_MOON_DIST_M * FORWARD_MULT + EARTH_MOON_SIDE[1] * EARTH_MOON_DIST_M * LATERAL_MULT,
  EARTH_MOON_DIR[2] * EARTH_MOON_DIST_M * FORWARD_MULT + EARTH_MOON_SIDE[2] * EARTH_MOON_DIST_M * LATERAL_MULT,
];
const MOON_RADIUS_M = SOLAR_BY_KEY[MOON_KEY]?.radius_m ?? 1737.4e3;
const APPARENT_AREA_MULT = 4;
export const VGER_DIAMETER_M = MOON_RADIUS_M * 2 * APPARENT_AREA_MULT;   // ≈ 1.39e7 m
export const VGER_HEIGHT_M = VGER_DIAMETER_M / VGER_RATIO;                // 4:1
export const VGER_HALF_LENGTH_M = VGER_DIAMETER_M / 2;
export const VGER_HALF_WIDTH_M = VGER_HEIGHT_M / 2;
export const VGER_ARRIVE_RADIUS_M = VGER_DIAMETER_M * 0.68;
export const VGER_KEY = 'vger';
export const VGER_LABEL = "V'Ger 星云";
// HTML 世界单位：形状大圆盘半径 RW=1.5、WORLD_SCALE=4 → 云体直径 2*RW*WORLD_SCALE = 12 单位
const CLOUD_DIAMETER_UNITS = 2 * SHAPE.RW * WORLD_SCALE;
const METERS_PER_HTML_UNIT = VGER_DIAMETER_M / CLOUD_DIAMETER_UNITS;
const HIDE_DIST_M = 4.0e10;

/* ============================ 渲染（与 HTML 同款光线步进） ============================ */
export function buildVgerMaterial(volTex, grainTex, decode) {
  const uCamP = uniform(new Vector3(0, 0, 0));   // 相机在 p 空间坐标（已除以 WORLD_SCALE 与米/单位）
  const uSteps = uniform(STEPS_DEFAULT, 'float');
  const uSpin = uniform(0, 'float');
  const uDecode = uniform(decode, 'float');
  const uYScale = uniform(Y_SCALE, 'float');
  const B0 = vec3(BOX_X, BOX_Y, BOX_Z);
  const B = vec3(BOX_X, float(BOX_Y).mul(uYScale), BOX_Z);

  const rotY = (v, a) => {
    const c = cos(a), s = sin(a);
    return vec3(c.mul(v.x).add(s.mul(v.z)), v.y, c.mul(v.z).sub(s.mul(v.x)));
  };

  const vgerColor = Fn(() => {
    const ro = rotY(uCamP, uSpin);
    const rd = normalize(rotY(positionWorld, uSpin));
    // 安全倒数：避免分量为 0 时出现 0 × ∞ = NaN
    const safeInv = (c) => c.abs().lessThan(1e-6)
      .select(c.greaterThanEqual(0.0).select(float(1e6), float(-1e6)), c.reciprocal());
    const inv = vec3(safeInv(rd.x), safeInv(rd.y), safeInv(rd.z));
    const ta = B.negate().sub(ro).mul(inv);
    const tb = B.sub(ro).mul(inv);
    const tmin = min(ta, tb);
    const tmax = max(ta, tb);
    const t0 = max(max(tmin.x, tmin.y), tmin.z);
    const t1 = min(min(tmax.x, tmax.y), tmax.z);
    const acc = vec3(0.0).toVar();
    const trans = float(1.0).toVar();

    If(t1.greaterThan(max(t0, 0.0)), () => {
      const start = max(t0, 0.0);
      const stepLen = t1.sub(start).div(uSteps);
      const jitter = fract(sin(dot(screenCoordinate.xy, vec2(12.9898, 78.233))).mul(43758.5453));
      const t = start.add(stepLen.mul(jitter)).toVar();
      Loop({ start: 0.0, end: STEPS_MAX, type: 'float', name: 'i' }, ({ i }) => {
        If(i.greaterThanEqual(uSteps), () => { Break(); });
        const p = ro.add(rd.mul(t));
        const ps = vec3(p.x, p.y.div(uYScale), p.z);
        const uvw = ps.div(B0).mul(0.5).add(0.5);
        const s = texture3D(volTex, uvw);
        const d = s.a;
        If(d.greaterThan(0.0025), () => {
          // HTML 原版三层颗粒纹理（细砂砾 / 闪点 / 暗纹）
          const gp = vec3(ps.x, ps.y.mul(3.7), ps.z);
          const g1 = texture3D(grainTex, gp.mul(0.46)).r;
          const g2 = texture3D(grainTex, gp.mul(0.94).add(vec3(0.31, 0.57, 0.13))).r;
          const g3 = texture3D(grainTex, gp.mul(1.90).add(vec3(0.17, 0.43, 0.71))).r;
          const speck = smoothstep(0.36, 0.78, g1.mul(0.50).add(g2.mul(0.32)).add(g3.mul(0.18)));
          const fine = smoothstep(0.54, 0.86, g2.mul(0.62).add(g3.mul(0.38)));
          const lane = float(1.0).sub(smoothstep(0.10, 0.34, g1));   // 等价 smoothstep(0.34, 0.10, g1)
          const rgb = s.rgb.mul(uDecode)
            .mul(float(0.62).add(speck.mul(1.75)).add(fine))
            .mul(float(1.0).sub(lane.mul(0.32)));
          const att = exp(d.mul(SIGMA).mul(stepLen).negate());
          acc.addAssign(trans.mul(rgb).mul(float(1.0).sub(att)));
          trans.mulAssign(att);
          If(trans.lessThan(0.012), () => { Break(); });
        });
        t.addAssign(stepLen);
      });
    });
    return vec4(acc, float(1.0).sub(trans));
  });

  const px = vgerColor();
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
  mat.colorNode = px.rgb;      // 预乘线性发光色
  mat.opacityNode = px.a;      // 1 − 透射率
  mat.fog = false;
  return { mat, uCamP, uSteps, uSpin };
}

export class VGerNebulaSystem {
  constructor({ scene, env }) {
    this.scene = scene;
    this.env = env;
    this.mesh = null;
    this.ready = false;
    this.dist = Infinity;
    this.earth = env?.bodies?.find((b) => b.key === EARTH_KEY) ?? null;
    this.centerOffset = VGER_CENTER_OFFSET_M;
    this.volTex = null;
    this.grainTex = null;
    this._uCamP = null;
    this._uSteps = null;
    this._uSpin = null;
    this._steps = STEPS_DEFAULT;
    this._spin = 0;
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

  /** 启动时调用一次：按 HTML 原版参数烘焙 3D 体积 + 颗粒纹理，建立光线步进网格 */
  async init() {
    const t0 = performance.now();
    let baked = null;
    try {
      baked = bakeOnce(true) ?? bakeOnce(false);
    } catch (err) {
      console.warn('VGER_BAKE_FAIL ' + (err?.message || err));
      return false;
    }
    if (!baked) {
      console.warn('VGER_BAKE_FAIL 无法生成 V\'Ger 体积数据');
      return false;
    }
    const volTex = new Data3DTexture(baked.data, NX, NY, NZ);
    volTex.format = RGBAFormat;
    volTex.type = baked.half ? HalfFloatType : UnsignedByteType;
    volTex.minFilter = LinearFilter;
    volTex.magFilter = LinearFilter;
    volTex.wrapS = ClampToEdgeWrapping;
    volTex.wrapT = ClampToEdgeWrapping;
    volTex.wrapR = ClampToEdgeWrapping;
    volTex.unpackAlignment = 1;
    volTex.generateMipmaps = false;
    volTex.needsUpdate = true;
    this.volTex = volTex;

    const grainTex = makeGrainTexture();
    this.grainTex = grainTex;

    const { mat, uCamP, uSteps, uSpin } = buildVgerMaterial(volTex, grainTex, baked.half ? 1.0 : 4.0);
    this._uCamP = uCamP;
    this._uSteps = uSteps;
    this._uSpin = uSpin;
    this._steps = STEPS_DEFAULT;

    const mesh = new Mesh(new BoxGeometry(BOX_X * 2, BOX_Y * 2, BOX_Z * 2), mat);
    mesh.name = 'VGerNebulaVolume';
    mesh.frustumCulled = false;
    // p 空间盒子 → HTML 世界（×WORLD_SCALE，Y 按 4:1 压缩）→ 米（×METERS_PER_HTML_UNIT）
    mesh.scale.set(
      WORLD_SCALE * METERS_PER_HTML_UNIT,
      WORLD_SCALE * Y_SCALE * METERS_PER_HTML_UNIT,
      WORLD_SCALE * METERS_PER_HTML_UNIT,
    );
    this.mesh = mesh;
    this.scene.add(mesh);
    this.ready = true;
    console.log('VGER_NEBULA_READY ' + JSON.stringify({
      bakeMs: Math.round(performance.now() - t0),
      format: baked.half ? 'RGBA16F' : 'RGBA8',
      dims: [NX, NY, NZ],
      pages: baked.pages,
      diameterM: Math.round(VGER_DIAMETER_M),
      heightM: Math.round(VGER_HEIGHT_M),
      ratio: VGER_RATIO,
      yScale: Y_SCALE,
      centerOffsetM: this.centerOffset.map((v) => Math.round(v)),
    }));
    return true;
  }

  /** 每帧（在 placeCamera / 虫洞更新之后调用）：相机相对定位 + 自转 + 自适应步数 */
  update(dt, camRender) {
    if (!this.ready || !this.mesh) return;
    const earth = this.earth;
    if (!earth) { this.mesh.visible = false; return; }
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
    // HTML: ro = rotY(uCam / WS, uSpin)；uCam 为相机相对云心的 HTML 世界坐标
    const inv = 1 / (METERS_PER_HTML_UNIT * WORLD_SCALE);
    this._uCamP.value.set(-rx * inv, -ry * inv, -rz * inv);
    if (dt > 0) this._spin += Math.min(dt, 0.1) * 0.035;
    this._uSpin.value = this._spin;

    // 靠近/占满画面时按帧率自适应步数（与 HTML 同款 124 → 72..160）
    if (!(dt > 0) || dt > 0.25) return;
    this._accT += dt;
    this._accN++;
    if (this._accT < 1.2) return;
    const avg = this._accT / this._accN;
    this._accT = 0; this._accN = 0;
    const near = dist < VGER_DIAMETER_M * 6;
    if (!near) {
      if (this._steps < STEPS_DEFAULT && this._cool <= 0) {
        this._steps = STEPS_DEFAULT;
        this._uSteps.value = this._steps;
      }
      return;
    }
    if (avg > 1 / 52 && this._steps > STEPS_MIN) {
      this._steps = Math.max(STEPS_MIN, this._steps - 16);
      this._uSteps.value = this._steps;
      this._cool = 2;
    } else if (avg < 1 / 58 && this._steps < STEPS_MAX) {
      if (this._cool > 0) { this._cool--; return; }
      this._steps = Math.min(STEPS_MAX, this._steps + 4);
      this._uSteps.value = this._steps;
      this._cool = 2;
    } else if (this._cool > 0) {
      this._cool--;
    }
  }
}
