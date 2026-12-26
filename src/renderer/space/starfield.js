// 星空背景：生成等距圆柱（equirectangular）星空贴图，作为 scene.background。
//
// 为什么不用 THREE.Points：本项目跑在 WebGPU 上，WebGPU 没有 point size 概念，
// Points 无论设多大 size 都只画成 1 像素点，几乎不可见（"背景没有星空"的根因）。
// equirect 背景由 three 的 background 通道渲染成天空盒，永远可见且随相机朝向变化。
import { CanvasTexture, EquirectangularReflectionMapping, SRGBColorSpace } from 'three';
import { CONFIG } from '../../shared/config.js';

function rand(seedRef) {
  // xorshift32：确定性随机，保证每次启动星空一致
  let x = seedRef.s;
  x ^= x << 13; x >>>= 0;
  x ^= x >>> 17;
  x ^= x << 5; x >>>= 0;
  seedRef.s = x;
  return x / 4294967296;
}

/**
 * @param {number} w 贴图宽（经度方向）
 * @param {number} h 贴图高（纬度方向）
 * @returns {CanvasTexture}
 */
export function createStarfieldTexture(w = 2048, h = 1024) {
  const cfg = CONFIG.starfield ?? {};
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  const seed = { s: 0x9e3779b9 };

  // 1. 底色：深空蓝黑 + 极轻的星际尘埃明暗
  const bg = ctx.createLinearGradient(0, 0, 0, h);
  bg.addColorStop(0, '#02030a');
  bg.addColorStop(0.5, '#04060f');
  bg.addColorStop(1, '#02030a');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  // 2. 银河带：沿一条倾斜大圆分布的弥散光带（先画光晕，再撒密集星点）
  const tilt = ((cfg.bandTilt_deg ?? 62) * Math.PI) / 180;
  const bandY = h * 0.5;
  const bandTiltPx = Math.tan(tilt) * (h / 2) * 0.35;
  ctx.save();
  ctx.translate(w / 2, bandY);
  ctx.rotate(tilt);
  const halo = ctx.createLinearGradient(0, -h * 0.22, 0, h * 0.22);
  halo.addColorStop(0, 'rgba(40,60,110,0)');
  halo.addColorStop(0.45, 'rgba(120,140,190,0.16)');
  halo.addColorStop(0.55, 'rgba(160,170,210,0.20)');
  halo.addColorStop(1, 'rgba(40,60,110,0)');
  ctx.fillStyle = halo;
  ctx.fillRect(-w, -h * 0.22, w * 2, h * 0.44);
  ctx.restore();

  // 星点：针尖星核 + 极紧的光晕。
  // 以前光晕半径放到星核的 2.6 倍、大星半径到 1.3px，2048 宽的等距图铺满 360° 后
  // 每颗星在屏幕上被放成 10~30px 的虚焦圆斑（"星空像屏保"的主因）。
  const drawStar = (x, y, radius, alpha, color) => {
    const halo = radius * 1.5;
    const g = ctx.createRadialGradient(x, y, 0, x, y, halo);
    g.addColorStop(0, `rgba(${color},${alpha * 0.55})`);
    g.addColorStop(0.45, `rgba(${color},${alpha * 0.18})`);
    g.addColorStop(1, `rgba(${color},0)`);
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(x, y, halo, 0, Math.PI * 2);
    ctx.fill();
    // 星核：约 0.42×半径的实心亮点，保证在天球上读得出"一颗星"而不是一团雾
    ctx.fillStyle = `rgba(255,255,255,${Math.min(1, alpha * 1.5)})`;
    ctx.beginPath();
    ctx.arc(x, y, Math.max(0.3, radius * 0.42), 0, Math.PI * 2);
    ctx.fill();
  };

  // 3. 银河带内的密集暗星
  const bandCount = cfg.bandCount ?? 4200;
  for (let i = 0; i < bandCount; i++) {
    const u = rand(seed);
    const x = u * w;
    const spread = (rand(seed) + rand(seed) + rand(seed) - 1.5) * h * 0.16;
    const y = bandY + spread + bandTiltPx * Math.sin((u - 0.5) * Math.PI * 2);
    const r = 0.24 + rand(seed) * 0.3;
    const a = 0.12 + rand(seed) * 0.34;
    const warm = rand(seed);
    const color = warm > 0.82 ? '255,214,170' : warm > 0.6 ? '255,246,232' : '214,228,255';
    drawStar(x, ((y % h) + h) % h, r, a, color);
  }

  // 4. 全天散布的恒星：按亮度分三档，少量大亮星 + 多小星
  //    用分层采样（经度 × cos 纬度 分格抖动）而不是纯随机：既不增加密度，又不会出现大片空白区。
  const count = cfg.count ?? 18000;
  const cols = Math.max(1, Math.ceil(Math.sqrt(count * 2)));
  const rows = Math.max(1, Math.ceil(count / cols));
  for (let i = 0; i < count; i++) {
    const c = i % cols;
    const rr = Math.floor(i / cols) % rows;
    const x = ((c + rand(seed)) / cols) * w;
    // 纬度按 sin 分布，让球面分布均匀（避免两极聚集）
    const y = (Math.acos(1 - 2 * ((rr + rand(seed)) / rows)) / Math.PI) * h;
    const m = rand(seed);
    let r, a;
    if (m > 0.985) { r = 0.58 + rand(seed) * 0.3; a = 0.95; }
    else if (m > 0.89) { r = 0.34 + rand(seed) * 0.2; a = 0.5 + rand(seed) * 0.3; }
    else { r = 0.2 + rand(seed) * 0.16; a = 0.2 + rand(seed) * 0.34; }
    const warm = rand(seed);
    const color = warm > 0.86 ? '255,206,158' : warm > 0.62 ? '255,244,224' : '206,224,255';
    drawStar(x, y, r, a, color);
  }

  const tex = new CanvasTexture(canvas);
  tex.mapping = EquirectangularReflectionMapping;
  tex.colorSpace = SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * IBL 环境贴图（低亮度深空）：给 MeshStandardMaterial 当 scene.environment（经 PMREM 预滤波）。
 * 它不是背景，只负责两件事：
 *  1. 让金属/光滑舰壳在背光面也有"星光/银河带"可反射（没 env map 时高光只能在太阳一个点上，暗面像塑料）；
 *  2. 充当唯一的全局环境补光——亮度刻意压得很低（平均线性亮度 ~0.03），
 *     真正拉开对比的仍是太阳主光 + 轮廓光，环境只负责"不黑成一块"。
 * 颜色构成：深蓝底 → 斜向银河带（给反射一条可读的亮暗梯度）→ 冷蓝/暖橙两团星云色（反射的冷暖变化）。
 */
export function createSpaceEnvTexture(w = 1024, h = 512) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  const seed = { s: 0x51ed270b };

  // 1) 底色：上冷下暗，整体压得很低
  const bg = ctx.createLinearGradient(0, 0, 0, h);
  bg.addColorStop(0, '#3b465e');
  bg.addColorStop(0.5, '#2b3345');
  bg.addColorStop(1, '#12161e');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  // 2) 斜向银河带：三层叠加的软光带（中央最亮），给金属反射一条横向亮带
  ctx.save();
  ctx.translate(w * 0.5, h * 0.5);
  ctx.rotate(-0.52);
  const bandGrad = ctx.createLinearGradient(0, -h * 0.24, 0, h * 0.24);
  bandGrad.addColorStop(0, 'rgba(170,182,210,0)');
  bandGrad.addColorStop(0.35, 'rgba(190,200,224,0.42)');
  bandGrad.addColorStop(0.5, 'rgba(240,244,255,0.78)');
  bandGrad.addColorStop(0.65, 'rgba(190,200,224,0.42)');
  bandGrad.addColorStop(1, 'rgba(170,182,210,0)');
  ctx.fillStyle = bandGrad;
  ctx.fillRect(-w, -h * 0.24, w * 2, h * 0.48);
  ctx.restore();

  // 3) 两团星云色团：冷蓝（左）与暖橙（右），让反射有冷暖倾向而不是死蓝
  const blob = (cx, cy, r, rgba) => {
    const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
    g.addColorStop(0, rgba);
    g.addColorStop(1, rgba.replace(/[\d.]+\)$/, '0)'));
    ctx.fillStyle = g;
    ctx.fillRect(cx - r, cy - r, r * 2, r * 2);
  };
  blob(w * 0.24, h * 0.42, w * 0.26, 'rgba(60,108,196,0.46)');
  blob(w * 0.74, h * 0.58, w * 0.22, 'rgba(200,132,72,0.40)');

  // 4) 少量暗星点：让高光反射里有一点碎闪
  for (let i = 0; i < 520; i++) {
    const x = rand(seed) * w;
    const y = (Math.acos(1 - 2 * rand(seed)) / Math.PI) * h;
    const r = 0.4 + rand(seed) * 0.8;
    const a = 0.25 + rand(seed) * 0.5;
    ctx.fillStyle = `rgba(230,238,255,${a})`;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }

  const tex = new CanvasTexture(canvas);
  tex.mapping = EquirectangularReflectionMapping;
  tex.colorSpace = SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}
