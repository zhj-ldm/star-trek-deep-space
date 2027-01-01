// 星图银河级视图：完整正圆银河 + 四象限划分，星系按 assets/galaxies 里的数据标注。
// 星系 / 星球两级由主界面 drawSystemView / drawFocusView 统一绘制（与太阳系同款）。
//
// 性能设计：星空、银河圆盘等静态层缓存到离屏 canvas，尺寸变化才重建；
// 每帧只做 drawImage + 少量矢量（星系点 / 标签 / 悬停提示）。
import { GALAXY_SYSTEMS, GALAXY_GALAXIES } from '../../shared/galaxy/galaxyData.js';
import { L } from '../../shared/i18n.js';

const TAU = Math.PI * 2;
const SANS = 'ui-sans-serif, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
const MONO = 'ui-monospace, Menlo, monospace';
const fSans = (px, weight = 400) => `${weight} ${px}px ${SANS}`;
const fMono = (px) => `${px}px ${MONO}`;

const ALPHA_COLOR = '#6fd3ff';   // 阿尔法象限
const BETA_COLOR = '#ffb36b';    // 贝塔象限
const GAMMA_COLOR = '#b48ce0';   // 伽玛象限
const DELTA_COLOR = '#8f9bb3';   // 德尔塔象限（未探索，压暗）
const SOL_COLOR = '#ffb86b';     // 太阳系 / 本舰
const Q_COLOR = { α: ALPHA_COLOR, β: BETA_COLOR, γ: GAMMA_COLOR, δ: DELTA_COLOR };
const TEXT = '#dfe9ff';
const DIM = 'rgba(150,182,214,0.82)';

// 本星区半径：距太阳 500 ly 内的星系在同一张图上做局部放大，更远的直接按象限摆位
const LOCAL_CLUSTER_LY = 500;

// 坐标事实（00_银河坐标与相对位置.md）：太阳为原点，+X 指向银心，+Y 指向贝塔象限。
// 星系坐标来自 assets/galaxies/ 下的 JSON，本星区按真实相对位置投影。
function rgba(hex, a) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}
const fmtInt = (n) => Number(n).toLocaleString('en-US');
const fmtAu = (au) => (au < 1 ? au.toFixed(2) : au.toFixed(1));
const fmtPeriod = (d) => (d >= 3650
  ? L(`${(d / 365).toFixed(1)} 年`, `${(d / 365).toFixed(1)} years`)
  : L(`${fmtInt(Math.round(d))} 天`, `${fmtInt(Math.round(d))} days`));
const classLabel = (c) => (c === 'J'
  ? L('J 级气巨', 'Class J gas giant')
  : L(`${c} 级`, `Class ${c}`));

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
    this.selectedKey = null;   // 当前曲速导航目标（恒星 profile key，高亮显示）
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

  // ---------------- 一级：银河系视图（银心居中 + 四象限，本星区按真实相对位置放大）
  //
  // 朝向对齐正史星图：十字分界过银心，γ 左上 / δ 右上 / α 左下 / β 右下；
  // 太阳在 5 点钟方向、离银心 26,000 ly（银盘半径按 50,000 ly 画），
  // 紧贴竖直中线即 α/β 分界（太阳在 α 象限一侧，与正史一致）。
  // 局部坐标轴沿用数据约定：+X 指向银心、+Y 指向 β，所以 +Y 在画面上偏向右侧。
  // 本星区（距太阳 LOCAL_CLUSTER_LY 内）的星系在银河尺度下不足 1 像素，故在太阳处放大（倍数标在图上）；
  // 更远的星系按「所属象限 + 距太阳距离」直接摆到银盘对应位置。
  _galaxyProj(W, H) {
    const key = `${W}x${H}`;
    if (this._gp?.key === key) return this._gp;
    const cx = W / 2;
    const cy = H / 2;
    const R = Math.min(W, H) / 2 - 14;
    const meta = GALAXY_GALAXIES[0] ?? {};
    const discR = meta.discRadius_ly || 50000;
    const solFromCore = meta.sol?.fromCore_ly || 26000;
    const galK = R / discR;              // 银河尺度：1 ly → px
    const solAngle = Math.PI * 0.35;     // 5 点钟方向
    const solR = solFromCore * galK;
    const solX = cx + Math.cos(solAngle) * solR;
    const solY = cy + Math.sin(solAngle) * solR;
    // 数据显示轴：+X（指向银心）是太阳→银心方向，+Y 由其顺时针 90° 得到（画面右上）
    const exX = Math.cos(solAngle + Math.PI);
    const exY = Math.sin(solAngle + Math.PI);
    const eyX = -exY;
    const eyY = exX;

    const nearby = GALAXY_SYSTEMS.filter((s) => s.distance_ly <= LOCAL_CLUSTER_LY);
    const far = GALAXY_SYSTEMS.filter((s) => s.distance_ly > LOCAL_CLUSTER_LY);
    let maxD = 1;
    for (const s of nearby) maxD = Math.max(maxD, Math.hypot(s.ly[0], s.ly[1]));
    const localK = (R * 0.30) / maxD;    // 本星区放大后最远星系落在 0.30R 内

    // 远域星系：落在声明象限的角域里，同一象限多个时沿半径与角度错开，避免重合
    const Q_ANGLE = { γ: Math.PI * 1.25, δ: Math.PI * 1.75, α: Math.PI * 0.75, β: Math.PI * 0.25 };
    const farPos = new Map();
    const groups = new Map();
    for (const s of far) {
      const a = Q_ANGLE[s.quadrant] ?? Q_ANGLE['γ'];
      if (!groups.has(a)) groups.set(a, []);
      groups.get(a).push(s);
    }
    for (const [base, list] of groups) {
      list.sort((a, b) => a.distance_ly - b.distance_ly);
      list.forEach((s, i) => {
        // 距太阳越远越靠银盘外沿，最多到 0.94R
        const out = Math.min(0.94, Math.max(0.62, s.distance_ly / 76000));
        const k = list.length > 1 ? (i - (list.length - 1) / 2) : 0;
        const a = base + k * 0.17;
        const rr = R * Math.min(0.96, out + Math.abs(k) * 0.04);
        farPos.set(s.id, [cx + Math.cos(a) * rr, cy + Math.sin(a) * rr]);
      });
    }

    this._gp = {
      key, cx, cy, R, solX, solY, localK, galK, farPos,
      clusterR: maxD * localK + 16,
      zoom: Math.round(localK / galK),
      projLocal: (x, y) => [
        solX + (x * exX + y * eyX) * localK,
        solY + (x * exY + y * eyY) * localK,
      ],
      // 星系点在画布上的落点：本星区用放大投影，远域用象限摆位
      nodePos: (s) => farPos.get(s.id) ?? [
        solX + (s.ly[0] * exX + s.ly[1] * eyX) * localK,
        solY + (s.ly[0] * exY + s.ly[1] * eyY) * localK,
      ],
    };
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
    disk.addColorStop(0, 'rgba(255, 246, 226, 0.5)');
    disk.addColorStop(0.05, 'rgba(255, 226, 172, 0.26)');
    disk.addColorStop(0.18, 'rgba(200, 216, 255, 0.13)');
    disk.addColorStop(0.55, 'rgba(130, 170, 240, 0.06)');
    disk.addColorStop(0.86, 'rgba(108, 148, 216, 0.028)');
    disk.addColorStop(1, 'rgba(90, 130, 205, 0)');
    c.fillStyle = disk;
    c.beginPath(); c.arc(0, 0, R, 0, TAU); c.fill();

    // 两条主旋臂 + 两条次旋臂：分段绘制，宽度与亮度由内向外递减，像真实银河系的旋臂
    c.globalCompositeOperation = 'lighter';
    c.lineCap = 'round';
    const armDefs = [
      { phase: 0.35, pitch: 2.1, width: 9, alpha: 0.2 },
      { phase: 0.35 + Math.PI, pitch: 2.1, width: 9, alpha: 0.2 },
      { phase: 0.35 + Math.PI * 0.5, pitch: 1.75, width: 5.5, alpha: 0.12 },
      { phase: 0.35 + Math.PI * 1.5, pitch: 1.75, width: 5.5, alpha: 0.12 },
    ];
    for (const arm of armDefs) {
      const segs = 60;
      for (let i = 0; i < segs; i++) {
        const t0 = i / segs;
        const t1 = (i + 1) / segs;
        const r0 = R * (0.07 + 0.9 * t0);
        const r1 = R * (0.07 + 0.9 * t1);
        const a0 = arm.phase + t0 * arm.pitch;
        const a1 = arm.phase + t1 * arm.pitch;
        c.beginPath();
        c.moveTo(Math.cos(a0) * r0, Math.sin(a0) * r0);
        c.lineTo(Math.cos(a1) * r1, Math.sin(a1) * r1);
        c.lineWidth = arm.width * (1 - t0 * 0.8);
        c.strokeStyle = `rgba(176, 208, 255, ${(arm.alpha * (1 - t0 * 0.45)).toFixed(3)})`;
        c.stroke();
        c.lineWidth = Math.max(0.5, arm.width * 0.22 * (1 - t0 * 0.8));
        c.strokeStyle = `rgba(235, 244, 255, ${(arm.alpha * 0.9 * (1 - t0 * 0.5)).toFixed(3)})`;
        c.stroke();
      }
    }
    // 沿臂星点：让旋臂有颗粒感（不是纯线条）
    let seed = 9173;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    for (let i = 0; i < 900; i++) {
      const arm = armDefs[i % armDefs.length];
      const t = Math.pow(rnd(), 0.75);
      const r = R * (0.07 + 0.9 * t);
      const a = arm.phase + t * arm.pitch + (rnd() - 0.5) * 0.2;
      c.fillStyle = `rgba(214, 230, 255, ${(0.1 + rnd() * 0.38).toFixed(3)})`;
      c.beginPath();
      c.arc(Math.cos(a) * r, Math.sin(a) * r, 0.5 + rnd() * 1.1, 0, TAU);
      c.fill();
    }
    // 中央棒：银河系是棒旋星系，横向拉长的核球
    c.save();
    c.rotate(0.42);
    c.scale(1, 0.34);
    const bar = c.createRadialGradient(0, 0, 0, 0, 0, R * 0.3);
    bar.addColorStop(0, 'rgba(255,244,222,0.42)');
    bar.addColorStop(0.45, 'rgba(255,208,150,0.14)');
    bar.addColorStop(1, 'rgba(255,190,120,0)');
    c.fillStyle = bar;
    c.beginPath(); c.arc(0, 0, R * 0.3, 0, TAU); c.fill();
    c.restore();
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
    const { cx, cy, R, solX, solY } = P;
    // 银河系圆盘：真正的银河背景，系统点叠在上面
    c.drawImage(this._galaxyDisc(W, H), 0, 0);

    c.save();
    // 象限底色 / 距离圈 / 分界线全部裁剪在银河圆圈内部
    c.beginPath(); c.arc(cx, cy, R, 0, TAU); c.clip();

    // 每个象限里的星系数量由注册表统计，没有星系的象限标「未探索」
    const qCount = new Map();
    for (const s of GALAXY_SYSTEMS) qCount.set(s.quadrant, (qCount.get(s.quadrant) || 0) + 1);
    const qText = (q) => (qCount.get(q)
      ? L(`${q} 象限 · ${qCount.get(q)} 个星系`, `${q} Quadrant · ${qCount.get(q)} systems`)
      : L(`${q} 象限 · 未探索`, `${q} Quadrant · Unexplored`));
    const qAlpha = (q) => (qCount.get(q) ? 0.032 : 0.014);

    // 四象限底色（画布角度：0=右、0.5π=下）：γ 左上 / δ 右上 / α 左下 / β 右下
    const wedge = (a0, a1, color, alpha) => {
      c.fillStyle = rgba(color, alpha);
      c.beginPath();
      c.moveTo(cx, cy);
      c.arc(cx, cy, R, a0, a1);
      c.closePath();
      c.fill();
    };
    wedge(Math.PI, Math.PI * 1.5, GAMMA_COLOR, qAlpha('γ'));  // γ 左上
    wedge(Math.PI * 1.5, TAU, DELTA_COLOR, qAlpha('δ'));      // δ 右上
    wedge(Math.PI * 0.5, Math.PI, ALPHA_COLOR, qAlpha('α'));  // α 左下（太阳一侧）
    wedge(0, Math.PI * 0.5, BETA_COLOR, qAlpha('β'));         // β 右下（太阳一侧）

    // 绕银心的真实距离圈：10/20/30/40 kly
    c.setLineDash([3, 8]);
    c.strokeStyle = 'rgba(120, 170, 220, 0.13)';
    c.lineWidth = 1;
    c.font = fMono(9);
    c.fillStyle = 'rgba(130, 170, 210, 0.42)';
    c.textAlign = 'center';
    for (const kly of [10, 20, 30, 40]) {
      const r = kly * 1000 * P.galK;
      c.beginPath(); c.arc(cx, cy, r, 0, TAU); c.stroke();
      // 标在 γ 一侧（左上空白区），避免压住本星区的星系标签
      const a = Math.PI * 1.28;
      c.fillText(`${kly}k ly`, cx + Math.cos(a) * r, cy + Math.sin(a) * r + 3);
    }

    // 象限分界：竖直中线 = α/β 分界（太阳紧贴其左侧），水平中线 = 已探索/未探索分界
    c.strokeStyle = 'rgba(160, 195, 235, 0.32)';
    c.beginPath();
    c.moveTo(cx, cy - R); c.lineTo(cx, cy + R);
    c.moveTo(cx - R, cy); c.lineTo(cx + R, cy);
    c.stroke();
    c.setLineDash([]);

    // 象限标签（贴近圆缘内侧，位置与正史星图一致）；矩形记下来给星系标签避让
    const qRects = [];
    // 有远域星系的象限：星系点就落在角平分线附近，计数文字沿角向挪开避让
    const qFar = new Set(
      GALAXY_SYSTEMS.filter((s) => s.distance_ly > LOCAL_CLUSTER_LY).map((s) => s.quadrant),
    );
    const qLabel = (a, text, color, alpha) => {
      c.font = fSans(11, 600);
      c.fillStyle = rgba(color, alpha);
      c.textAlign = 'center';
      const q = text[0];
      const off = qFar.has(q) ? (Math.cos(a) < 0 ? 0.4 : -0.4) : 0;
      const rr = R * (qFar.has(q) ? 0.80 : 0.82);
      const x = cx + Math.cos(a + off) * rr;
      const y = cy + Math.sin(a + off) * rr;
      c.fillText(text, x, y);
      const w = c.measureText(text).width;
      qRects.push({ x: x - w / 2 - 4, y: y - 12, w: w + 8, h: 17 });
    };
    qLabel(Math.PI * 1.25, qText('γ'), GAMMA_COLOR, qCount.get('γ') ? 0.7 : 0.5);
    qLabel(Math.PI * 1.75, qText('δ'), DELTA_COLOR, qCount.get('δ') ? 0.7 : 0.5);
    qLabel(Math.PI * 0.75, qText('α'), ALPHA_COLOR, 0.85);
    qLabel(Math.PI * 0.25, qText('β'), BETA_COLOR, 0.85);
    c.textAlign = 'left';
    this._qRects = qRects;

    // 太阳（本舰所在）位置 + 本星区放大框
    c.setLineDash([2, 6]);
    c.strokeStyle = 'rgba(175, 208, 245, 0.34)';
    c.beginPath(); c.arc(solX, solY, P.clusterR, 0, TAU); c.stroke();
    c.setLineDash([]);
    c.font = fMono(9);
    c.fillStyle = 'rgba(175, 208, 245, 0.62)';
    c.textAlign = 'center';
    c.fillText(L(`本星区 · 局部放大 ×${P.zoom}`, `Local sector · zoomed ×${P.zoom}`), solX, solY + P.clusterR + 14);
    c.fillText(
      L(
        `太阳离银心 ${fmtInt(GALAXY_GALAXIES[0]?.sol?.fromCore_ly || 26000)} ly`,
        `Sun ${fmtInt(GALAXY_GALAXIES[0]?.sol?.fromCore_ly || 26000)} ly from core`,
      ),
      solX,
      solY + P.clusterR + 27,
    );
    c.textAlign = 'left';
    c.restore();
  }

  drawGalaxy(c, W, H) {
    c.clearRect(0, 0, W, H);
    c.drawImage(this._stars(W, H), 0, 0);
    this._paintGalaxyBase(c, W, H);
    const P = this._galaxyProj(W, H);

    // 太阳系 + 注册表里的全部星系（本星区放大坐标，远域按象限摆位）
    const nodes = [{
      kind: 'system', id: 'sol', starKey: 'sun', name: L('太阳系', 'Sol System'), sub: L('本舰所在', 'Your ship'),
      color: SOL_COLOR, q: 'α', isSol: true, x: P.solX, y: P.solY,
    }];
    for (const s of GALAXY_SYSTEMS) {
      const [x, y] = P.nodePos(s);
      nodes.push({
        kind: 'system', id: s.id, starKey: `gx:${s.id}:star`, name: s.name,
        sub: `${fmtInt(s.distance_ly)} ly`,
        color: s.star.color, q: s.quadrant, sys: s, x, y,
      });
    }

    // 标签排布：先占位，再画引线 / 节点 / 文字（单行紧凑，避免本星区挤在一起）
    const hits = [];
    const labels = [];
    const obstacles = nodes.map((n) => ({ x: n.x - 10, y: n.y - 10, w: 20, h: 20 }));
    for (const r of this._qRects ?? []) obstacles.push(r);
    const nameFont = fSans(10.5);
    const subFont = fMono(9);
    for (const n of nodes) {
      const nameW = this._textW(c, n.name, nameFont);
      const subW = this._textW(c, n.sub, subFont);
      const w = nameW + subW + 12;
      const h = 15;
      // 远域星系在银盘外沿：优先把标签朝圆外引出去，避免压住象限文字和别的星系
      let dirs = COMPASS;
      if (P.farPos.has(n.id)) {
        const dx = n.x - P.cx;
        const dy = n.y - P.cy;
        const l = Math.hypot(dx, dy) || 1;
        dirs = [[dx / l, dy / l], ...COMPASS];
      }
      const box = this._labelBox(n.x, n.y, w, h, obstacles, W, H, {
        minY: 26, maxY: H - 24, pads: [12, 22, 34, 48, 64, 82, 104], dirs,
      }) ?? {
        x: Math.max(4, Math.min(W - w - 4, n.x + 12)),
        y: Math.max(26, Math.min(H - h - 24, n.y + 16)), w, h,
      };
      obstacles.push(box);
      labels.push({ n, box, nameW });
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
      const qc = Q_COLOR[n.q] ?? ALPHA_COLOR;
      const hovered = this.hover?.kind === 'system' && this.hover.id === n.id;
      const selected = this.selectedKey === n.starKey;
      c.strokeStyle = selected ? '#f7d480' : rgba(qc, hovered ? 0.9 : 0.45);
      c.lineWidth = selected ? 2.2 : (hovered ? 1.8 : 1);
      c.beginPath(); c.arc(n.x, n.y, selected ? 11.5 : (hovered ? 10 : 7.5), 0, TAU); c.stroke();
      if (selected) {
        c.setLineDash([2, 4]);
        c.strokeStyle = 'rgba(247,212,128,0.55)';
        c.lineWidth = 1;
        c.beginPath(); c.arc(n.x, n.y, 15.5, 0, TAU); c.stroke();
        c.setLineDash([]);
      }
      const sz = (hovered || selected) ? 44 : 34;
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
    for (const { n, box, nameW } of labels) {
      c.fillStyle = 'rgba(5,12,22,0.55)';
      this._roundRect(c, box.x - 3, box.y - 2, box.w + 6, box.h + 3, 4);
      c.fill();
      c.font = nameFont;
      c.fillStyle = n.isSol ? '#ffd9a8' : TEXT;
      c.fillText(n.name, box.x + 1, box.y + 11);
      c.font = subFont;
      c.fillStyle = n.isSol ? 'rgba(255,190,130,0.75)' : DIM;
      c.fillText(n.sub, box.x + nameW + 7, box.y + 11);
      hits.push({
        kind: 'system', id: n.id, label: true,
        x: box.x + box.w / 2, y: box.y + box.h / 2, rx: box.w / 2 + 3, ry: box.h / 2 + 2,
      });
    }

    if (this.hover?.kind === 'system') {
      const n = nodes.find((x) => x.id === this.hover.id);
      if (n) {
        if (n.isSol) {
          this._drawTooltip(c, W, H, n, L('太阳系 · 本舰所在', 'Sol System · Your ship'), [
            L('α 象限 · 太阳星区', 'α Quadrant · Solar Sector'),
            L('1 颗恒星 · 8 大行星', '1 star · 8 planets'),
            L('当前所在星系', 'Current system'),
            L('点击：设为曲速导航目标（按 Z 曲速）', 'Click: set warp nav target (press Z to warp)'),
            L('双击：进入星系视图', 'Double-click: enter system view'),
          ]);
        } else {
          const s = n.sys;
          this._drawTooltip(c, W, H, n, `${s.name} · ${s.en}`, [
            L(`${s.quadrant} 象限 · ${s.sector}`, `${s.quadrant} Quadrant · ${s.sector}`),
            L(
              `距太阳 ${fmtInt(s.distance_ly)} ly · ${s.planets.length} 颗行星`,
              `${fmtInt(s.distance_ly)} ly from Sol · ${s.planets.length} planets`,
            ),
            L(`主星 ${s.star.name}（${s.star.label}）`, `Primary ${s.star.name} (${s.star.label})`),
            L('点击：设为曲速导航目标（按 Z 曲速）', 'Click: set warp nav target (press Z to warp)'),
            L('双击：进入星系视图', 'Double-click: enter system view'),
          ]);
        }
      }
    }
    this._hits = hits;
    return hits;
  }
}
