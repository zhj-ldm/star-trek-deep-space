// 星图银河级视图：完整正圆银河 + α/β 象限划分，七个星系按真实相对位置标注。
// 星系 / 星球两级由主界面 drawSystemView / drawFocusView 统一绘制（与太阳系同款）。
//
// 性能设计：星空、银河圆盘等静态层缓存到离屏 canvas，尺寸变化才重建；
// 每帧只做 drawImage + 少量矢量（星系点 / 标签 / 悬停提示）。
import { GALAXY_SYSTEMS } from '../../shared/galaxy/galaxyData.js';

const TAU = Math.PI * 2;
const SANS = 'ui-sans-serif, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
const MONO = 'ui-monospace, Menlo, monospace';
const fSans = (px, weight = 400) => `${weight} ${px}px ${SANS}`;
const fMono = (px) => `${px}px ${MONO}`;

const ALPHA_COLOR = '#6fd3ff';   // 阿尔法象限
const BETA_COLOR = '#ffb36b';    // 贝塔象限
const SOL_COLOR = '#ffb86b';     // 太阳系 / 本舰
const TEXT = '#dfe9ff';
const DIM = 'rgba(150,182,214,0.82)';

// 坐标事实（00_银河坐标与相对位置.md）：太阳为原点，+X 指向银心，+Y 指向贝塔象限。
// 六个星系坐标原样投影，不做任何挪动。
function rgba(hex, a) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}
const fmtInt = (n) => Number(n).toLocaleString('en-US');
const fmtAu = (au) => (au < 1 ? au.toFixed(2) : au.toFixed(1));
const fmtPeriod = (d) => (d >= 3650 ? `${(d / 365).toFixed(1)} 年` : `${fmtInt(Math.round(d))} 天`);
const classLabel = (c) => (c === 'J' ? 'J 级气巨' : `${c} 级`);

// 供主界面的行星信息卡复用（保证画布与 DOM 的格式一致）
export const galaxyFmt = { int: fmtInt, au: fmtAu, period: fmtPeriod, cls: classLabel };

function overlap(a, b, pad = 4) {
  return a.x < b.x + b.w + pad && a.x + a.w + pad > b.x
    && a.y < b.y + b.h + pad && a.y + a.h + pad > b.y;
}

const COMPASS = [[0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1]];

export class GalaxyMap {
  constructor() {
    this.hover = null;
    this._hits = [];
    this._starsCache = null;
    this._disc = null;
    this._gp = null;
    this._glows = new Map();
    this._tw = new Map();
  }

  systems() { return GALAXY_SYSTEMS; }
  system(id) { return GALAXY_SYSTEMS.find((s) => s.id === id) ?? null; }
  planet(sysId, pid) { return this.system(sysId)?.planets.find((p) => p.id === pid) ?? null; }

  /** 鼠标命中：标记点优先，文字其次 */
  pick(x, y) {
    let label = null;
    for (const h of this._hits) {
      const inside = h.rx != null
        ? Math.abs(x - h.x) <= h.rx && Math.abs(y - h.y) <= h.ry
        : Math.hypot(x - h.x, y - h.y) <= h.r;
      if (!inside) continue;
      if (h.label) { if (!label) label = h; continue; }
      return h;
    }
    return label;
  }

  /** 返回悬停目标是否变化（变化才需要重绘） */
  setHover(x, y) {
    const h = this.pick(x, y);
    const key = h ? `${h.kind}:${h.id ?? ''}` : '';
    const old = this.hover ? `${this.hover.kind}:${this.hover.id ?? ''}` : '';
    this.hover = h;
    return key !== old;
  }

  // ---------------- 资源：星点 / 光晕
  _glow(color, size = 96) {
    const key = color + size;
    let cv = this._glows.get(key);
    if (!cv) {
      cv = document.createElement('canvas');
      cv.width = cv.height = size;
      const c = cv.getContext('2d');
      const r = size / 2;
      const g = c.createRadialGradient(r, r, 0, r, r, r);
      g.addColorStop(0, rgba(color, 0.85));
      g.addColorStop(0.28, rgba(color, 0.32));
      g.addColorStop(0.62, rgba(color, 0.08));
      g.addColorStop(1, rgba(color, 0));
      c.fillStyle = g;
      c.fillRect(0, 0, size, size);
      this._glows.set(key, cv);
    }
    return cv;
  }

  _stars(W, H) {
    const key = `${W}x${H}`;
    if (this._starsCache?.key === key) return this._starsCache.cv;
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const c = cv.getContext('2d');
    let seed = (0x9e3779b9 ^ (W * 73856093) ^ (H * 19349663)) >>> 0;
    const rnd = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    for (let i = 0; i < 260; i++) {
      const x = rnd() * W, y = rnd() * H;
      const a = 0.06 + rnd() * 0.42;
      const s = rnd() < 0.12 ? 1.6 : 1;
      c.fillStyle = `rgba(200,222,255,${a.toFixed(3)})`;
      c.fillRect(x, y, s, s);
    }
    // 少量亮星带十字星芒，给纯黑底一点层次
    for (let i = 0; i < 6; i++) {
      const x = rnd() * W, y = rnd() * H;
      c.fillStyle = 'rgba(190,220,255,0.5)';
      c.fillRect(x - 2, y, 5, 1);
      c.fillRect(x, y - 2, 1, 5);
    }
    this._starsCache = { key, cv };
    return cv;
  }

  _textW(ctx, text, font) {
    const key = `${font}\u0000${text}`;
    let w = this._tw.get(key);
    if (w == null) {
      ctx.font = font;
      w = ctx.measureText(text).width;
      if (this._tw.size > 800) this._tw.clear();
      this._tw.set(key, w);
    }
    return w;
  }

  /**
   * 标签排布：围绕节点按距离从近到远尝试 8 个方向。
   * 星系视图里几个星系挨得很近（贝久/卡达西/青托卡），必须允许标签排到更远处，
   * 再用引线连回节点，否则会叠在一起。
   */
  _labelBox(x, y, w, h, obstacles, W, H, opts = {}) {
    const dirs = opts.dirs ?? COMPASS;
    const minY = opts.minY ?? 24;
    const maxY = opts.maxY ?? H - 26;
    const pads = opts.pads ?? [14, 26, 42, 62, 86, 112];
    const pad = opts.pad ?? 3;
    for (const d of pads) {
      for (const [ux, uy] of dirs) {
        const bx = x + ux * d - (ux < 0 ? w : (ux === 0 ? w / 2 : 0));
        const by = y + uy * d - (uy < 0 ? h : (uy === 0 ? h / 2 : 0));
        const r = { x: bx, y: by, w, h };
        if (r.x < 3 || r.x + r.w > W - 3 || r.y < minY || r.y + r.h > maxY) continue;
        if (obstacles.some((o) => overlap(o, r, pad))) continue;
        return r;
      }
    }
    return null;
  }

  _roundRect(c, x, y, w, h, r) {
    c.beginPath();
    c.roundRect(x, y, w, h, r);
  }

  _drawTooltip(c, W, H, anchor, title, lines) {
    const titleFont = fSans(11.5, 600);
    const lineFont = fMono(10);
    c.font = titleFont;
    let w = this._textW(c, title, titleFont);
    for (const ln of lines) w = Math.max(w, this._textW(c, ln, lineFont));
    w += 20;
    const h = 22 + lines.length * 14;
    let x = anchor.x + 14;
    let y = anchor.y - h - 10;
    if (x + w > W - 6) x = anchor.x - w - 12;
    if (x < 6) x = 6;
    if (y < 6) y = anchor.y + 14;
    if (y + h > H - 6) y = H - h - 6;
    c.save();
    c.fillStyle = 'rgba(6,14,26,0.94)';
    c.strokeStyle = 'rgba(120,180,240,0.34)';
    c.lineWidth = 1;
    this._roundRect(c, x, y, w, h, 7);
    c.fill();
    c.stroke();
    c.textAlign = 'left';
    c.textBaseline = 'alphabetic';
    c.fillStyle = TEXT;
    c.font = titleFont;
    c.fillText(title, x + 10, y + 15);
    c.fillStyle = DIM;
    c.font = lineFont;
    for (let i = 0; i < lines.length; i++) c.fillText(lines[i], x + 10, y + 30 + i * 14);
    c.restore();
  }

  // ---------------- 一级：银河系视图（完整正圆 + α/β 象限，七个星系按真实相对位置落点）
  _galaxyProj(W, H) {
    const key = `${W}x${H}`;
    if (this._gp?.key === key) return this._gp;
    const cx = W / 2;
    const cy = H / 2;
    const R = Math.min(W, H) / 2 - 14;
    const xs = [0, ...GALAXY_SYSTEMS.map((s) => s.ly[0])];
    const ys = [0, ...GALAXY_SYSTEMS.map((s) => s.ly[1])];
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    const midX = (minX + maxX) / 2;
    const midY = (minY + maxY) / 2;
    // 所有星系必须落在银河圆圈内部：缩放额外受“离圆心最远的点”约束
    let maxDist = 1;
    for (let i = 0; i < xs.length; i++) {
      maxDist = Math.max(maxDist, Math.hypot(xs[i] - midX, ys[i] - midY));
    }
    const scale = Math.min(
      (W - 64) / (maxX - minX + 28),
      (H - 108) / (maxY - minY + 20),
      (R - 26) / maxDist,
    );
    const ox = cx - midX * scale;
    const oy = cy + midY * scale;
    this._gp = { key, scale, cx, cy, R, proj: (x, y) => [ox + x * scale, oy - y * scale] };
    return this._gp;
  }

  /** 银河系圆盘（示意）：完整正圆，静态层只生成一次，系统点/标签画在上面 */
  _galaxyDisc(W, H) {
    const key = `${W}x${H}`;
    if (this._disc?.key === key) return this._disc.cv;
    const { cx, cy, R } = this._galaxyProj(W, H);
    const cv = document.createElement('canvas');
    cv.width = W;
    cv.height = H;
    const c = cv.getContext('2d');
    c.save();
    c.translate(cx, cy);

    const disk = c.createRadialGradient(0, 0, 0, 0, 0, R);
    disk.addColorStop(0, 'rgba(255, 246, 226, 0.4)');
    disk.addColorStop(0.05, 'rgba(255, 226, 172, 0.2)');
    disk.addColorStop(0.18, 'rgba(200, 216, 255, 0.09)');
    disk.addColorStop(0.55, 'rgba(130, 170, 240, 0.035)');
    disk.addColorStop(1, 'rgba(90, 130, 205, 0)');
    c.fillStyle = disk;
    c.beginPath(); c.arc(0, 0, R, 0, TAU); c.fill();

    // 四条细旋臂 + 沿臂星点
    c.globalCompositeOperation = 'lighter';
    c.lineCap = 'round';
    const arms = 4;
    for (let k = 0; k < arms; k++) {
      const phase = (k * TAU) / arms + 0.5;
      c.beginPath();
      for (let i = 0; i <= 140; i++) {
        const t = i / 140;
        const r = R * (0.08 + 0.9 * t);
        const a = phase + t * 3.0;
        const x = Math.cos(a) * r;
        const y = Math.sin(a) * r;
        if (i === 0) c.moveTo(x, y); else c.lineTo(x, y);
      }
      c.strokeStyle = 'rgba(170, 205, 255, 0.12)';
      c.lineWidth = 1.4;
      c.stroke();
    }
    let seed = 0x2f9a31c7;
    const rnd = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    for (let i = 0; i < 420; i++) {
      const arm = Math.floor(rnd() * arms);
      const t = Math.pow(rnd(), 0.8);
      const r = R * (0.08 + 0.9 * t);
      const a = (arm * TAU) / arms + 0.5 + t * 3.0 + (rnd() - 0.5) * 0.28;
      c.fillStyle = `rgba(215, 230, 255, ${(0.08 + rnd() * 0.28).toFixed(3)})`;
      c.fillRect(Math.cos(a) * r, Math.sin(a) * r, rnd() < 0.1 ? 1.6 : 1, 1);
    }
    // 核球
    const core = c.createRadialGradient(0, 0, 0, 0, 0, R * 0.1);
    core.addColorStop(0, 'rgba(255, 250, 235, 0.48)');
    core.addColorStop(1, 'rgba(255, 220, 160, 0)');
    c.fillStyle = core;
    c.beginPath(); c.arc(0, 0, R * 0.1, 0, TAU); c.fill();
    c.restore();

    // 银盘外缘：给“银河系的圆”一个清楚的边界
    c.strokeStyle = 'rgba(150, 190, 240, 0.22)';
    c.lineWidth = 1.2;
    c.beginPath();
    c.arc(cx, cy, R, 0, TAU);
    c.stroke();
    this._disc = { key, cv };
    return cv;
  }

  _paintGalaxyBase(c, W, H) {
    const P = this._galaxyProj(W, H);
    const { cx, cy, R } = P;
    const [sx, sy] = P.proj(0, 0);
    // 银河系圆盘：真正的银河背景，系统点叠在上面
    c.drawImage(this._galaxyDisc(W, H), 0, 0);

    c.save();
    // 象限底色 / 距离圈 / 分界线全部裁剪在银河圆圈内部
    c.beginPath(); c.arc(cx, cy, R, 0, TAU); c.clip();

    // α / β 象限划分：过太阳的 X 轴，上方 β、下方 α
    c.fillStyle = rgba(BETA_COLOR, 0.035);
    c.fillRect(cx - R, cy - R, R * 2, Math.max(0, sy - (cy - R)));
    c.fillStyle = rgba(ALPHA_COLOR, 0.035);
    c.fillRect(cx - R, sy, R * 2, Math.max(0, (cy + R) - sy));

    c.setLineDash([3, 8]);
    c.strokeStyle = 'rgba(120, 170, 220, 0.13)';
    c.lineWidth = 1;
    c.font = fMono(9);
    c.fillStyle = 'rgba(130, 170, 210, 0.4)';
    for (const ly of [50, 100, 150]) {
      const r = ly * P.scale;
      c.beginPath(); c.arc(sx, sy, r, 0, TAU); c.stroke();
      const lx = sx + r * Math.cos(-Math.PI * 0.78);
      const lyy = sy + r * Math.sin(-Math.PI * 0.78);
      if (Math.hypot(lx - cx, lyy - cy) < R - 10) {
        c.textAlign = 'center';
        c.fillText(`${ly} ly`, lx, lyy);
        c.textAlign = 'left';
      }
    }
    // 分界线：过太阳的水平弦（两端收在圆上）
    const dy = sy - cy;
    const half = Math.sqrt(Math.max(0, R * R - dy * dy));
    c.setLineDash([5, 7]);
    c.strokeStyle = 'rgba(160, 195, 235, 0.3)';
    c.beginPath(); c.moveTo(cx - half, sy); c.lineTo(cx + half, sy); c.stroke();
    c.setLineDash([]);
    // 象限标签放在圆内右缘
    c.fillStyle = rgba(BETA_COLOR, 0.8);
    c.fillText('β 象限', cx + half - 58, sy - 7);
    c.fillStyle = rgba(ALPHA_COLOR, 0.8);
    c.fillText('α 象限', cx + half - 58, sy + 15);
    c.restore();
  }

  drawGalaxy(c, W, H) {
    c.clearRect(0, 0, W, H);
    c.drawImage(this._stars(W, H), 0, 0);
    this._paintGalaxyBase(c, W, H);
    const P = this._galaxyProj(W, H);

    // 只画 7 个点：太阳系 + 六个星系
    const nodes = [{
      kind: 'system', id: 'sol', name: '太阳系', sub: '本舰所在 · 0 ly',
      color: SOL_COLOR, q: 'α', isSol: true, x: P.proj(0, 0)[0], y: P.proj(0, 0)[1],
    }];
    for (const s of GALAXY_SYSTEMS) {
      const [x, y] = P.proj(s.ly[0], s.ly[1]);
      nodes.push({
        kind: 'system', id: s.id, name: s.name,
        sub: `${s.distance_ly} ly · ${s.planets.length} 颗`,
        color: s.star.color, q: s.quadrant, sys: s, x, y,
      });
    }

    // 标签排布：先占位，再画引线 / 节点 / 文字
    const hits = [];
    const labels = [];
    const obstacles = nodes.map((n) => ({ x: n.x - 10, y: n.y - 10, w: 20, h: 20 }));
    const nameFont = fSans(11);
    const subFont = fMono(9.5);
    for (const n of nodes) {
      const w = Math.max(this._textW(c, n.name, nameFont), this._textW(c, n.sub, subFont)) + 8;
      const h = 26;
      const box = this._labelBox(n.x, n.y, w, h, obstacles, W, H, {
        minY: 26, maxY: H - 24, pads: [14, 26, 42, 62, 88, 116],
      }) ?? {
        x: Math.max(4, Math.min(W - w - 4, n.x + 12)),
        y: Math.max(26, Math.min(H - h - 24, n.y + 16)), w, h,
      };
      obstacles.push(box);
      labels.push({ n, box });
    }
    for (const { n, box } of labels) {
      const lx = Math.max(box.x, Math.min(n.x, box.x + box.w));
      const ly = Math.max(box.y, Math.min(n.y, box.y + box.h));
      if (Math.hypot(lx - n.x, ly - n.y) > 13) {
        c.strokeStyle = rgba(n.color, 0.25);
        c.lineWidth = 1;
        c.beginPath(); c.moveTo(n.x, n.y); c.lineTo(lx, ly); c.stroke();
      }
    }
    for (const n of nodes) {
      const qc = n.q === 'β' ? BETA_COLOR : ALPHA_COLOR;
      const hovered = this.hover?.kind === 'system' && this.hover.id === n.id;
      c.strokeStyle = rgba(qc, hovered ? 0.9 : 0.45);
      c.lineWidth = hovered ? 1.8 : 1;
      c.beginPath(); c.arc(n.x, n.y, hovered ? 10 : 7.5, 0, TAU); c.stroke();
      const sz = hovered ? 44 : 34;
      c.globalAlpha = n.isSol ? 0.95 : 0.7;
      c.drawImage(this._glow(n.color), n.x - sz / 2, n.y - sz / 2, sz, sz);
      c.globalAlpha = 1;
      c.fillStyle = n.color;
      c.beginPath(); c.arc(n.x, n.y, n.isSol ? 3.4 : 2.8, 0, TAU); c.fill();
      c.fillStyle = '#fff';
      c.beginPath(); c.arc(n.x, n.y, 1.2, 0, TAU); c.fill();
      if (n.isSol) {
        // 本舰所在：细三角指向太阳系
        c.fillStyle = SOL_COLOR;
        c.beginPath();
        c.moveTo(n.x + 13, n.y - 5);
        c.lineTo(n.x + 20, n.y);
        c.lineTo(n.x + 13, n.y + 5);
        c.closePath();
        c.fill();
      }
      hits.push({ kind: 'system', id: n.id, x: n.x, y: n.y, r: 14 });
    }
    for (const { n, box } of labels) {
      c.fillStyle = 'rgba(5,12,22,0.5)';
      this._roundRect(c, box.x - 3, box.y - 1, box.w + 6, box.h + 2, 4);
      c.fill();
      c.font = nameFont;
      c.fillStyle = n.isSol ? '#ffd9a8' : TEXT;
      c.fillText(n.name, box.x + 1, box.y + 11);
      c.font = subFont;
      c.fillStyle = n.isSol ? 'rgba(255,190,130,0.8)' : DIM;
      c.fillText(n.sub, box.x + 1, box.y + 23);
      hits.push({
        kind: 'system', id: n.id, label: true,
        x: box.x + box.w / 2, y: box.y + box.h / 2, rx: box.w / 2 + 3, ry: box.h / 2 + 2,
      });
    }

    if (this.hover?.kind === 'system') {
      const n = nodes.find((x) => x.id === this.hover.id);
      if (n) {
        if (n.isSol) {
          this._drawTooltip(c, W, H, n, '太阳系 · 本舰所在', [
            'α 象限 · 太阳星区', '1 颗恒星 · 8 大行星', '当前所在星系',
          ]);
        } else {
          const s = n.sys;
          this._drawTooltip(c, W, H, n, `${s.name} · ${s.en}`, [
            `${s.quadrant} 象限 · ${s.sector}`,
            `距太阳 ${s.distance_ly} ly · ${s.planets.length} 颗行星`,
            `主星 ${s.star.name}（${s.star.label}）`,
            '点击进入星系视图',
          ]);
        }
      }
    }
    this._hits = hits;
    return hits;
  }
}
