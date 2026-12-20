// 舰体燃烧斑（材质着色器版）：不额外挂平面贴片，火直接画在舰体材质上。
// 设计要点：
//  - 火斑用舰体局部坐标定义（片元世界坐标经 frame 的逆矩阵换算回舰体局部），
//    只在真实舰体片元上出火：曲面/缝隙自动贴合，没有模型的地方不会冒出亮片；
//  - 同时压暗烧焦底色（colorNode）并把火焰加进自发光（emissiveNode），
//    保留原材质的贴图/颜色/自发光，也保留隐形系统的 positionNode/opacityNode；
//  - 每艘舰首次着火时把舰壳材质克隆一份并注入节点，之后永久保留这份克隆
//    （反复替换材质会在 three 的渲染对象表里累积旧 RenderObject），熄灭只把火斑半径清零；
//  - 火斑位置按舰体外壳三角形面积加权采样（按舰型缓存），命中点附近优先、
//    同一处重复命中原地放大，最多 10 处；寿命 5 分钟，末尾 4 秒缩掉淡出。
import { Matrix4, Vector4, Vector3 } from 'three';
import {
  uniform, uniformArray, vec3, vec4, float, mix, smoothstep, sin, Fn, If,
  time, positionWorld, materialColor, materialEmissive, color,
} from 'three/tsl';

const MAX_PATCHES = 10;
const SAMPLE_COUNT = 192;

/* ---------------- 舰体材质上的燃烧节点 ---------------- */

/**
 * 为一艘舰建一套燃烧着色节点（所有舰壳材质克隆共享这一套节点与 uniforms）。
 * 返回的对象里：shipInv/spots/active/dim 是每帧可改的 uniform，
 * emissiveNode/colorNode 直接挂到材质克隆上。
 */
function buildBurnNodes(length_m) {
  const L = Math.max(1, length_m);
  const spots = [];
  for (let i = 0; i < MAX_PATCHES; i++) spots.push(new Vector4(0, 0, 0, 0));
  const spotsNode = uniformArray(spots, 'vec4');
  const shipInv = uniform(new Matrix4());
  const active = uniform(0);   // 0 = 当前没有火斑（全部熄灭后不再出火）
  const dim = uniform(1);      // 玩家隐形时把火一起压暗

  const freq = 10 / L;

  // 燃烧计算整个包在 If(active) 里：火斑全灭时片元直接跳过噪声和 10 槽循环，
  // 只有真正着火的舰体才付这笔片元开销（材质克隆会永久保留在舰体上）。
  const burn = Fn(() => {
    const glow = vec3(0.0).toVar();
    const charMask = float(0.0).toVar();
    const wEdge = float(0.0).toVar();
    const wMid = float(0.0).toVar();
    const wCore = float(0.0).toVar();
    If(active.greaterThan(0.5), () => {
      // 片元 → 舰体局部坐标（与表面采样同一坐标系，火斑随舰体变换自动贴死在表面）
      const p = shipInv.mul(vec4(positionWorld, 1.0)).xyz;
      // 火焰扰动：三组不同方向/频率的正弦波随时间流动叠加。
      // 原先用两道 MaterialX 3D Perlin（每片元 8 次哈希+梯度+三线性插值），
      // 整块舰体逐像素算太贵，换成 3 次 sin 便宜一个数量级，火舌观感基本一致。
      const q = p.mul(freq);
      const t = time;
      const w1 = sin(q.x.mul(1.7).add(q.y.mul(0.9)).add(q.z.mul(1.3)).add(t.mul(1.9)));
      const w2 = sin(q.x.mul(-2.3).add(q.y.mul(1.6)).add(q.z.mul(-0.7)).sub(t.mul(1.3)));
      const w3 = sin(q.x.mul(4.1).add(q.y.mul(-3.3)).add(q.z.mul(2.7)).add(t.mul(2.7)));
      const heatN = w1.add(w2).mul(0.2).add(w3.mul(0.14)).add(0.5);

      for (let i = 0; i < MAX_PATCHES; i++) {
        const s = spotsNode.element(i);         // xyz = 火斑中心，w = 有效半径（0 = 空槽）
        const r = s.w;
        // 半径归零时整枚火斑关闭；淡出末端也靠它平滑收掉
        const on = smoothstep(0.0, 0.05, r);
        // 归一化到火斑半径的距离（0 = 中心，1 = 边缘），再用噪声把边缘撕成参差的火舌
        const d = p.sub(s.xyz).length().div(r.add(1e-3));
        const edge = d.add(heatN.sub(0.5).mul(0.7));
        const rim = float(1.0).sub(smoothstep(0.18, 1.0, edge)).mul(on);
        const hot = float(1.0).sub(smoothstep(0.0, 0.68, edge)).mul(on);
        const hotMix = hot.mul(float(0.55).add(heatN.mul(0.85)));
        // 暗红边缘 → 橙 → 黄白核心：按标量权重累加，颜色混合挪到循环外只算一次
        const t1 = smoothstep(0.10, 0.46, hotMix);
        const t2 = smoothstep(0.50, 0.92, hotMix);
        const wt = rim.mul(float(0.65).add(heatN.mul(0.65)));
        wEdge.addAssign(wt.mul(float(1.0).sub(t1)));
        wMid.addAssign(wt.mul(t1.mul(float(1.0).sub(t2))));
        wCore.addAssign(wt.mul(t2));
        // 烧焦底色比火焰略大一圈
        const ce = d.add(heatN.sub(0.5).mul(0.45));
        const ch = float(1.0).sub(smoothstep(0.35, 1.25, ce)).mul(on);
        charMask.assign(charMask.max(ch));
      }
      glow.assign(
        color(0x5a1104).mul(wEdge)
          .add(color(0xff5a10).mul(wMid))
          .add(color(0xffd88a).mul(wCore)),
      );
    });
    return vec4(glow, charMask);
  });

  const res = burn();
  // 主场景走 ACES tonemap、没有 bloom，火焰发光提亮一些保持“烧穿装甲”的高亮感
  const glowOut = res.xyz.mul(dim).mul(2.3);
  const charOut = res.w.mul(dim).clamp(0.0, 1.0);
  return {
    spots,
    shipInv,
    activeNode: active,
    dimNode: dim,
    emissiveNode: materialEmissive.add(glowOut),
    colorNode: materialColor.mul(mix(float(1.0), float(0.2), charOut)),
  };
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
    // 特效环/光晕/护盾/碰撞代理之类不是舰壳，不能拿来采点或画火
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
      // 仍然写深度、仍然是舰壳），照常参与火斑采样与画火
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
      const area = 0.5 * Math.sqrt(nx * nx + ny * ny + nz * nz);
      if (area < 1e-5) continue;
      total += area;
      verts.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
      cum.push(total);
    }
  }
  if (!(total > 0)) return fallbackSamples(count);

  const out = new Float32Array(count * 3);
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
    out[s * 3] = ax + (bx - ax) * u + (cx2 - ax) * w;
    out[s * 3 + 1] = ay + (by - ay) * u + (cy2 - ay) * w;
    out[s * 3 + 2] = az + (bz - az) * u + (cz2 - az) * w;
  }
  return out;
}

function fallbackSamples(count) {
  const out = new Float32Array(count * 3);
  for (let s = 0; s < count; s++) {
    out[s * 3] = (Math.random() - 0.5) * 10;
    out[s * 3 + 1] = (Math.random() - 0.5) * 10;
    out[s * 3 + 2] = (Math.random() - 0.5) * 10;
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

/* ---------------- 燃烧斑管理 ---------------- */

const PATCH_LIFE = 300;    // 舰体没被击毁时，每个火斑存活 5 分钟后熄灭
const PATCH_FADE = 4;      // 熄灭前用 4 秒慢慢缩掉，不是"啪"一下消失

const states = new WeakMap();
const activeFrames = new Set();
const _inv = new Matrix4();
const _near = new Vector3();
const _p = new Vector3();

function stateFor(frame, length_m = 300) {
  let st = states.get(frame);
  if (st) return st;
  const nodes = buildBurnNodes(length_m);

  // 克隆舰壳材质并注入燃烧节点：只克隆一次，之后永久保留（熄灭只把半径清零），
  // 避免在“原材质 ↔ 燃烧材质”之间反复替换导致渲染对象表累积
  const clones = new Map();
  for (const { o } of collectHullMeshes(frame)) {
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    const next = mats.map((m) => {
      if (!m || !m.isMeshStandardMaterial) return m;
      let c = clones.get(m);
      if (!c) {
        c = m.clone();
        // m.clone() 不会复制自定义节点属性：隐形系统的 positionNode/opacityNode 要手动带上
        if (m.positionNode) c.positionNode = m.positionNode;
        if (m.opacityNode) c.opacityNode = m.opacityNode;
        c.emissiveNode = nodes.emissiveNode;
        c.colorNode = nodes.colorNode;
        c.needsUpdate = true;
        clones.set(m, c);
      }
      return c;
    });
    if (Array.isArray(o.material)) o.material = next;
    else o.material = next[0];
  }

  st = {
    nodes,
    spots: nodes.spots,
    patches: [],
    used: new Set(),
    n: 0,
    samples: null,
    onExpire: null,
  };
  states.set(frame, st);
  return st;
}

/** 命中点（场景坐标）→ 舰体局部坐标；没有命中点返回 null */
function nearLocal(frame, near) {
  if (!near) return null;
  frame.updateWorldMatrix(true, false);
  _inv.copy(frame.matrixWorld).invert();
  return _near
    .set(near.x ?? near[0], near.y ?? near[1], near.z ?? near[2])
    .applyMatrix4(_inv);
}

/** 把舰体当前的世界矩阵逆写进着色器 uniform（火斑坐标 → 世界坐标的唯一桥梁） */
function syncShipInv(frame, st) {
  frame.updateWorldMatrix(true, false);
  st.nodes.shipInv.value.copy(frame.matrixWorld).invert();
}

/** 把火斑记录写进 uniform 槽位（放大 / 熄灭缩小时都走这里） */
function writePatch(st, p) {
  st.spots[p.idx].set(p.pos.x, p.pos.y, p.pos.z, p.r * (p.fade ?? 1));
}

/** 全部熄灭：关掉出火开关并清空槽位，通知外部（用于把实例化 AI 舰放回批次） */
function deactivate(frame, st, notify) {
  st.nodes.activeNode.value = 0;
  for (const s of st.spots) s.set(0, 0, 0, 0);
  activeFrames.delete(frame);
  if (notify) {
    const cb = st.onExpire;
    st.onExpire = null;
    cb?.();
  }
}

/**
 * 在舰体表面加一个燃烧斑。
 * @param {Object3D} frame 舰体局部坐标系的根（AI 为 ship.group，玩家为 shipRoot）
 * @param {{ key?: string, length_m?: number, near?: object, onExpire?: Function }} opts
 *        near = 命中点（场景坐标，鱼雷/光束打到的位置）；给了就优先烧在它附近
 *        onExpire = 火斑全部自然熄灭后的回调（舰体被击毁走 clearHullBurns 时不触发）
 * @returns {boolean} 是否真的新增/放大了火斑
 */
export function addHullBurn(frame, {
  key, length_m = 300, near = null, onExpire = null,
} = {}) {
  if (!frame) return false;
  const st = stateFor(frame, length_m);
  if (onExpire) st.onExpire = onExpire;
  if (!st.samples) st.samples = samplesFor(frame, key);
  const pts = st.samples;
  const total = pts.length / 3;

  // 半径严格按舰体等比：舰长的 7%~13%（再小也有 4 m，免得小艇上出现针尖）
  const r = Math.max(4, length_m * 0.1 * (0.7 + Math.random() * 0.6));
  const capR = Math.max(r, length_m * 0.26);

  // 采样：命中点附近优先（鱼雷/脉冲打哪就烧哪），没有命中点就全舰随机
  const lp = nearLocal(frame, near);
  let best = -1;
  let bestW = -1;
  for (let j = 0; j < total; j++) {
    if (st.used.has(j)) continue;
    let w = 0.5 + Math.random();
    if (lp) {
      const dx = pts[j * 3] - lp.x;
      const dy = pts[j * 3 + 1] - lp.y;
      const dz = pts[j * 3 + 2] - lp.z;
      // 与命中点的距离越近权重越高（平方反比太尖，用 1/(0.03+d) 就够集中）
      w /= 0.03 + Math.sqrt(dx * dx + dy * dy + dz * dz);
    }
    if (w > bestW) { bestW = w; best = j; }
  }
  if (best < 0) best = (Math.random() * total) | 0;

  _p.set(pts[best * 3], pts[best * 3 + 1], pts[best * 3 + 2]);

  st.nodes.activeNode.value = 1;
  activeFrames.add(frame);
  syncShipInv(frame, st);

  // 这一处已经有火斑：原地放大（同一块装甲继续烧，而不是旁边再贴一枚），并重新计时
  for (const p of st.patches) {
    if (p.pos.distanceTo(_p) < Math.max(p.r, r) * 0.85) {
      p.r = Math.min(capR, p.r * 1.32);
      p.t = 0;
      p.fade = 1;
      writePatch(st, p);
      return true;
    }
  }
  // 数量上限：把最后一个再放大一点，保持"越打越惨"的观感
  if (st.n >= MAX_PATCHES) {
    const last = st.patches[st.patches.length - 1];
    if (!last) return false;
    last.r = Math.min(Math.max(capR, last.r * 1.1), last.r * 1.32);
    last.t = 0;
    last.fade = 1;
    writePatch(st, last);
    return true;
  }

  st.used.add(best);
  const patch = {
    idx: st.n,
    pos: _p.clone(),
    r,
    sample: best,
    t: 0,
    fade: 1,
  };
  st.patches.push(patch);
  st.n += 1;
  writePatch(st, patch);
  return true;
}

/**
 * 每帧推进火斑寿命：5 分钟后开始缩小并在 4 秒内熄灭，腾出的槽位可以再被新命中使用。
 * 同时刷新每艘着火舰的 shipInv（舰体移动/旋转后火斑仍贴死在表面）。
 * 舰体被击毁时走 clearHullBurns，不在这里处理。
 */
export function updateHullBurns(dt) {
  if (!activeFrames.size) return;
  for (const frame of activeFrames) {
    const st = states.get(frame);
    if (!st) { activeFrames.delete(frame); continue; }
    if (!st.patches.length) { deactivate(frame, st, false); continue; }
    syncShipInv(frame, st);

    let removed = false;
    for (let i = st.patches.length - 1; i >= 0; i--) {
      const p = st.patches[i];
      p.t += dt;
      if (p.t <= PATCH_LIFE) continue;
      p.fade = 1 - (p.t - PATCH_LIFE) / PATCH_FADE;
      if (p.fade <= 0) {
        st.patches.splice(i, 1);
        st.used.delete(p.sample);
        removed = true;
      } else {
        writePatch(st, p);
      }
    }
    if (removed) {
      // 有火斑熄灭了：重排下标（最多 10 个，重建一次很便宜）
      st.n = st.patches.length;
      for (let i = 0; i < st.patches.length; i++) {
        st.patches[i].idx = i;
        writePatch(st, st.patches[i]);
      }
      for (let i = st.patches.length; i < MAX_PATCHES; i++) st.spots[i].set(0, 0, 0, 0);
      if (!st.patches.length) deactivate(frame, st, true);
    }
  }
}

/** 玩家隐形程度（0~1）：火斑跟着舰体一起压暗，不剩一团火悬在隐形舰上 */
export function setHullBurnDim(frame, dim) {
  const st = frame && states.get(frame);
  if (st) st.nodes.dimNode.value = Math.max(0, Math.min(1, dim));
}

/** 舰体被拆解/玩家换舰时清掉燃烧斑（舰壳材质上的节点保留但已归零，不再出火） */
export function clearHullBurns(frame) {
  const st = frame && states.get(frame);
  if (!st) return;
  for (const p of st.patches) st.used.delete(p.sample);
  st.patches.length = 0;
  st.n = 0;
  st.onExpire = null;
  st.nodes.dimNode.value = 1;
  deactivate(frame, st, false);
  states.delete(frame);
}
