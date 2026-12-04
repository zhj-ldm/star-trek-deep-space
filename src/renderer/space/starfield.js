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

  const drawStar = (x, y, radius, alpha, color) => {
    const g = ctx.createRadialGradient(x, y, 0, x, y, radius * 2.6);
    g.addColorStop(0, `rgba(${color},${alpha})`);
    g.addColorStop(0.35, `rgba(${color},${alpha * 0.4})`);
    g.addColorStop(1, `rgba(${color},0)`);
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(x, y, radius * 2.6, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = `rgba(255,255,255,${Math.min(1, alpha * 1.25)})`;
    ctx.beginPath();
    ctx.arc(x, y, radius * 0.4, 0, Math.PI * 2);
    ctx.fill();
  };

  // 3. 银河带内的密集暗星
  const bandCount = cfg.bandCount ?? 4200;
  for (let i = 0; i < bandCount; i++) {
    const u = rand(seed);
    const x = u * w;
    const spread = (rand(seed) + rand(seed) + rand(seed) - 1.5) * h * 0.16;
    const y = bandY + spread + bandTiltPx * Math.sin((u - 0.5) * Math.PI * 2);
    const r = 0.3 + rand(seed) * 0.45;
    const a = 0.10 + rand(seed) * 0.35;
    const warm = rand(seed);
    const color = warm > 0.82 ? '255,214,170' : warm > 0.6 ? '255,246,232' : '214,228,255';
    drawStar(x, ((y % h) + h) % h, r, a, color);
  }

  // 4. 全天散布的恒星：按亮度分三档，少量大亮星 + 多小星
  const count = cfg.count ?? 9000;
  for (let i = 0; i < count; i++) {
    const x = rand(seed) * w;
    // 纬度按 sin 分布，让球面分布均匀（避免两极聚集）
    const y = (Math.acos(1 - 2 * rand(seed)) / Math.PI) * h;
    const m = rand(seed);
    let r, a;
    if (m > 0.985) { r = 0.85 + rand(seed) * 0.45; a = 0.9; }
    else if (m > 0.9) { r = 0.45 + rand(seed) * 0.3; a = 0.45 + rand(seed) * 0.25; }
    else { r = 0.22 + rand(seed) * 0.28; a = 0.12 + rand(seed) * 0.3; }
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
