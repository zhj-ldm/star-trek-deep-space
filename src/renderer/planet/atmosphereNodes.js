// 共享大气光学 TSL 节点函数：天穹、地形表面、云层三方 import 同一组实现。
// 所有参数来自 profile.atmo（atmoPresets.js 统一生成），不按星球名特判，一套代码复用到所有类地/岩石行星。
// 原则：全部用解析公式（无内层光线步进循环），对 GPU 帧耗时友好。
import {
  vec3, float, dot, exp, max, abs, length, normalize, smoothstep, mix,
} from 'three/tsl';

/**
 * 斜交太阳空气质量倍数（相对垂直光柱）：am ≈ 1.028 / (max(sinElev, 0) + d)。
 * 数值积分拟合地球指数大气：天顶≈1.0，仰角 0.4 时≈2.4，地平线附近≈36（原垂直近似恒为 1，
 * 导致晨昏线蓝光不被滤掉、出不来金橙红晚霞带）。分母最小为 d，不会除零，上限自然有界。
 */
export function sunAirMass(sinElev, d = 0.016) {
  return float(1.05).div(max(sinElev, float(0)).add(float(d)));
}

/**
 * 到达某点的太阳光三通道透过率（Rayleigh 三通道分别滤光 + Mie 消光）。
 * 低太阳仰角处蓝通道衰减远快于红通道，天然得到金→橙→红的日落透过色。
 * upDir: 采样点相对行星中心的天顶单位方向；rhoR/rhoM: 采样点瑞利/米氏相对密度。
 */
export function sunTransmittance(upDir, uSun, A, rhoR, rhoM) {
  const am = sunAirMass(dot(upDir, uSun), A.sunAirMassD ?? 0.016);
  const sunTauR = rhoR.mul(A.hR_m).mul(am);
  const sunTauM = rhoM.mul(A.hM_m).mul(am);
  const tint = A.sunExtTint ?? [1, 1, 1];
  const mieKE = A.mieSunExtK ?? 0.5;
  const sunR = exp(sunTauR.mul(-A.betaR[0] * tint[0]).sub(sunTauM.mul(A.betaM * mieKE)));
  const sunG = exp(sunTauR.mul(-A.betaR[1] * tint[1]).sub(sunTauM.mul(A.betaM * mieKE)));
  const sunB = exp(sunTauR.mul(-A.betaR[2] * tint[2]).sub(sunTauM.mul(A.betaM * mieKE)));
  return vec3(sunR, sunG, sunB);
}

/**
 * 一段视线在大气壳内的光学厚度与单散射内散射（地表薄膜与云层包裹共用，零内层循环）。
 * 用 3 点 Simpson 积分直接对预设 betaR / betaM 积分密度，得到真实光学深度：
 *   海平面天顶红 τ≈0.046、蓝 τ≈0.26；临边切向 τ 蓝可达十几 → 圆盘内边缘自然亮起蓝色气辉，
 *   圆盘中心因 (1−T) 很小保持通透，绝不用“全路径×地表密度”那种把斜视线光程高估十几倍的近似。
 * 返回 { trans, scatter, midUp, meanAlt }：trans 为视线透过率（乘地表亮度），
 * scatter 为内散射光（加在 emissive 通道光照后），midUp 为路径中点方向（便于相光一致性）。
 */
export function pathAerial({ odR, odM, midUp, uSun, meanAlt, A }) {
  const tR = exp(odR.mul(-A.betaR[0]).sub(odM.mul(A.betaM)));
  const tG = exp(odR.mul(-A.betaR[1]).sub(odM.mul(A.betaM)));
  const tB = exp(odR.mul(-A.betaR[2]).sub(odM.mul(A.betaM)));
  const trans = vec3(tR, tG, tB);

  // 物理 Rayleigh 波长谱内散射（取代旧版 sunT^sunsetPow × (1-trans)：
  // 旧公式把蓝光先经 sunExtTint 多消一遍、再 pow、又乘 (1-trans)，散射光 R≈G≈B 偏橙黄，盖在海洋上变“焦黄地球”）。
  // 这里散射谱直接取 betaR 三通道比（地球 = [0.175, 0.41, 1.0] 纯蓝谱），厚度用蓝通道不透明度 (1 - exp(-τ蓝))，
  // 因此太空看圆盘：中心薄蓝膜、越往临边膜越厚越蓝；阳光色只做有限比例混合（sunTintMix），晚霞处自然带暖色而不泛黄。
  const bBlue = float(A.betaR[2]);
  const raySpec = vec3(Math.pow(A.betaR[0] / A.betaR[2], 1.35), Math.pow(A.betaR[1] / A.betaR[2], 1.35), 1.0);
  const thick = float(1).sub(exp(odR.mul(bBlue.negate()).sub(odM.mul(A.betaM))));
  const rhoMidR = exp(meanAlt.div(-A.hR_m));
  const rhoMidM = exp(meanAlt.div(-A.hM_m));
  const sunT = sunTransmittance(midUp, uSun, A, rhoMidR, rhoMidM);
  const sunSoft = mix(vec3(1, 1, 1), sunT, float(A.sunTintMix ?? 0.45));
  const sunVis = smoothstep(-0.10, 0.22, dot(midUp, uSun));
  const inScatter = raySpec.mul(thick).mul(sunSoft)
    .mul(sunVis)
    .mul(A.airGlowK ?? 1)
    .mul(A.skyGain ?? 1);
  return { trans, scatter: inScatter };
}

/**
 * 视线与大气壳相交弦长的通用 Simpson 积分（相机相对坐标：camU=相机相对行星中心，positionWorld=片元相对相机）。
 * 3 个采样点每点 1 次 length + 2 次 exp，对 GPU 负担极轻，却能把临边切向与斜向下的光程算准。
 */
export function integrateViewColumn({ camU, rdN, tA, tB, R, A }) {
  // 指数大气精确积分（按弦长中点分两段，每段用对数平均密度精确求和 ∫ exp(-h/H) dt）：
  // 旧版在几何弦长 1/6、1/2、5/6 采样会把采样点全放在 25 km 以上高空，
  // 而 99% 大气质量在 25 km 以下 → Rayleigh 光程少算约 4 倍、Mie 几乎为 0（圆盘大气膜变没的根因）。
  // 两段端点+中点精确求高，只用 3 次 length 与 6 次 exp、无循环，开销与旧版同量级。
  const seg = max(tB.sub(tA), float(0));
  const tM = tA.add(seg.mul(0.5));
  const pA = camU.add(rdN.mul(tA));
  const pM = camU.add(rdN.mul(tM));
  const pB = camU.add(rdN.mul(tB));
  const hA = max(length(pA).sub(float(R)), float(0));
  const hM = max(length(pM).sub(float(R)), float(0));
  const hB = max(length(pB).sub(float(R)), float(0));
  const segMeanCol = (h0, h1, L, H) => {
    // 偶函数形式：meanDensity = exp(-(h0+h1)/(2H)) * sinh(z)/z，z = |dh|/(2H) >= 0 恒成立
    // 绝不丢 dh 符号（旧写法分母用 abs(dh) 在下降段把光程算成负数 → emissive 变负减光，海洋被减黑、陆地变“焦黄/暗红”）
    const z = abs(h1.sub(h0)).div(H * 2);
    const sinhc = z.greaterThan(float(0.001)).select(
      exp(z).sub(exp(z.negate())).div(z.mul(2)),
      float(1)
    );
    return L.mul(exp(h0.add(h1).div(-2 * H))).mul(sinhc);
  };
  const halfL = seg.mul(0.5);
  return {
    odR: segMeanCol(hA, hM, halfL, A.hR_m).add(segMeanCol(hM, hB, halfL, A.hR_m)),
    odM: segMeanCol(hA, hM, halfL, A.hM_m).add(segMeanCol(hM, hB, halfL, A.hM_m)),
    meanAlt: hM,
    midVec: pM,
  };
}

/**
 * 太空背景侧的临边亮线（只在未命中星球的射线上调用）：在星球外轮廓外叠一条窄而饱和的
 * 大气临边辉光（蓝霾自动是宝蓝，尘埃霾自动是暖色），纯解析高斯峰，不跑积分循环、不碰地表像素。
 */
export function outerLimbGlow({ ro, rd, uSun, R, A }) {
  // ro 相对行星中心、rd 视线单位方向：最近接近点 pClosest = ro + rd·max(-ro·rd, 0)
  const b = dot(ro, rd);
  const tClosest = max(b.negate(), float(0));
  const pClosest = ro.add(rd.mul(tClosest));
  const hLimb = max(length(pClosest).sub(float(R)), float(0));
  const hCenter = A.hR_m * 1.2;
  const hWidth = A.hR_m * 1.7;
  const u = hLimb.sub(hCenter).div(hWidth);
  const band = exp(u.mul(u).negate());
  const upL = normalize(pClosest);
  const sunT = sunTransmittance(upL, uSun, A, float(0.55), float(0.35));
  const sunVis = smoothstep(-0.16, 0.24, dot(upL, uSun));
  // 临边细线保持自身高饱和色（不被暖色 sunT 漂白），只乘 0.35 权重的光源色温
  const tWarm = mix(vec3(1, 1, 1), sunT.pow(0.8), float(0.35));
  const col = vec3(...(A.rimLineColor ?? [0.1, 0.55, 1.0])).mul(tWarm);
  return col.mul(band).mul(sunVis).mul(A.rimLineK ?? 1).mul(0.85);
}
