// 程序化星体表面贴图（无需外部资源）：
//   「月面」= 可平铺的分形底噪 + 碗状撞击坑（暗底 + 亮环）+ 细颗粒
// 用途：给没有颜色贴图的岩质天体提供近景细节（地球用的是 8K/4K 实拍贴图）。
import { CanvasTexture, RepeatWrapping, SRGBColorSpace } from 'three';

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 周期值噪声（晶格环绕，保证贴图可无缝平铺） */
function sampleGrid(g, n, u, v) {
  const x = u * n, y = v * n;
  const x0 = Math.floor(x) % n, y0 = Math.floor(y) % n;
  const x1 = (x0 + 1) % n, y1 = (y0 + 1) % n;
  const fx = x - Math.floor(x), fy = y - Math.floor(y);
  const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
  const a = g[y0 * n + x0], b = g[y0 * n + x1], c = g[y1 * n + x0], d = g[y1 * n + x1];
  return (a + (b - a) * sx) * (1 - sy) + (c + (d - c) * sx) * sy;
}

function drawCrater(ctx, x, y, r, dark, light) {
  const g = ctx.createRadialGradient(x, y, 0, x, y, r);
  g.addColorStop(0, `rgba(40,40,44,${dark})`);
  g.addColorStop(0.70, `rgba(58,58,62,${dark * 0.72})`);
  g.addColorStop(0.86, `rgba(240,238,232,${light})`);
  g.addColorStop(1, 'rgba(240,238,232,0)');
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fill();
}

/** 生成月面贴图（默认 1024²，可平铺） */
export function makeCraterTexture(size = 1024, seed = 20260601) {
  const cv = document.createElement('canvas');
  cv.width = cv.height = size;
  const ctx = cv.getContext('2d');
  const rnd = mulberry32(seed);

  // 1. 分形底噪（4 个倍频）
  const octaves = [
    { n: 24, a: 0.50 }, { n: 48, a: 0.27 }, { n: 96, a: 0.15 }, { n: 192, a: 0.08 },
  ];
  const grids = octaves.map((o) => {
    const g = new Float32Array(o.n * o.n);
    for (let i = 0; i < g.length; i++) g[i] = rnd();
    return g;
  });
  const img = ctx.createImageData(size, size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let v = 0;
      for (let k = 0; k < octaves.length; k++) v += sampleGrid(grids[k], octaves[k].n, x / size, y / size) * octaves[k].a;
      // 基准亮度 ~0.8（与顶点色相乘后不至于发黑），起伏 ±0.16
      const lum = Math.max(0, Math.min(255, 205 + (v - 0.5) * 82));
      const i = (y * size + x) * 4;
      img.data[i] = lum;
      img.data[i + 1] = lum;
      img.data[i + 2] = lum * 0.985;
      img.data[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);

  // 2. 撞击坑：大小幂律分布，9 次环绕绘制保证接缝处连续
  const count = Math.round(size * size / 4200);
  for (let c = 0; c < count; c++) {
    const cx = rnd() * size, cy = rnd() * size;
    const r = 4 + Math.pow(rnd(), 2.4) * size * 0.09;
    const dark = 0.18 + rnd() * 0.32;
    const light = 0.12 + rnd() * 0.28;
    for (let ox = -1; ox <= 1; ox++) {
      for (let oy = -1; oy <= 1; oy++) {
        drawCrater(ctx, cx + ox * size, cy + oy * size, r, dark, light);
      }
    }
  }

  // 3. 细颗粒
  const dots = Math.round(size * size / 900);
  for (let i = 0; i < dots; i++) {
    const g = Math.round(150 + rnd() * 105);
    ctx.fillStyle = `rgba(${g},${g},${g},${0.10 + rnd() * 0.22})`;
    ctx.fillRect(rnd() * size, rnd() * size, 1 + rnd() * 1.6, 1 + rnd() * 1.6);
  }

  const tex = new CanvasTexture(cv);
  tex.wrapS = tex.wrapT = RepeatWrapping;
  tex.colorSpace = SRGBColorSpace;
  tex.anisotropy = 8;
  tex.needsUpdate = true;
  return tex;
}
