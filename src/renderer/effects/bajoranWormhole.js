// 巴久兰虫洞特效（Bajoran wormhole）
// ------------------------------------------------------------------
// 完整移植自 /Users/zhj/Doubao/chats/2026-12-12/new-chat-9/wormhole-effect-demo.html：
// 类体、着色器、参数通道、动画方法一字未改，只把「importmap + THREE.*」改成
// 工程内的裸模块导入（three/webgpu + three/tsl）。
//
// 约定（与 demo 一致）：
//   · 洞口位于 group 原点，盘面法线为 group 的 +Z；
//   · 隧道沿 group 的 -Z 延伸；
//   · 全部面片为 AdditiveBlending 自发光，不需要后处理。
//
// 用法：
//   const hole = new BajoranWormhole({ radius: 5000 });
//   scene.add(hole.group);
//   hole.ignite(1.6); hole.collapse(1.8); hole.enter(1.2);
//   hole.update(dt, camera);

import * as THREE from 'three/webgpu';
import {
  Fn, uniform, float, vec2, vec3, uv, sin, cos, atan, dot, mix, normalize,
  smoothstep, pow, exp, log, fract, floor, abs, length, positionLocal,
  positionWorld, normalWorld, cameraPosition,
} from 'three/tsl';

// WGSL 校验要求 smoothstep 的 low < high；demo 里有多处反向用法，这里统一翻转为 1 - smoothstep(high, low, x)
const sstep = (a, b, x) => (b > a ? smoothstep(a, b, x) : float(1.0).sub(smoothstep(b, a, x)));

/* ============================ 噪波 ============================ */
const hash3 = Fn(([v]) => fract(sin(dot(v, vec3(127.1, 311.7, 74.7))).mul(43758.5453123)));

const noise3 = Fn(([p]) => {
  const i = floor(p).toVar();
  const f = fract(p).toVar();
  const u = f.mul(f).mul(f.mul(-2.0).add(3.0)).toVar();
  const c000 = hash3(i);
  const c100 = hash3(i.add(vec3(1, 0, 0)));
  const c010 = hash3(i.add(vec3(0, 1, 0)));
  const c110 = hash3(i.add(vec3(1, 1, 0)));
  const c001 = hash3(i.add(vec3(0, 0, 1)));
  const c101 = hash3(i.add(vec3(1, 0, 1)));
  const c011 = hash3(i.add(vec3(0, 1, 1)));
  const c111 = hash3(i.add(vec3(1, 1, 1)));
  const x00 = mix(c000, c100, u.x);
  const x10 = mix(c010, c110, u.x);
  const x01 = mix(c001, c101, u.x);
  const x11 = mix(c011, c111, u.x);
  return mix(mix(x00, x10, u.y), mix(x01, x11, u.y), u.z);
});

const fbm3 = Fn(([p]) => {
  const q = p.toVar();
  return noise3(q).mul(0.56)
    .add(noise3(q.mul(2.06).add(vec3(11.3, 4.7, 8.9))).mul(0.30))
    .add(noise3(q.mul(4.13).add(vec3(3.9, 15.1, 2.3))).mul(0.14));
});

/* ============================ 缓动 ============================ */
const EASE = {
  linear: (x) => x,
  inCubic: (x) => x * x * x,
  outCubic: (x) => 1 - Math.pow(1 - x, 3),
  inOut: (x) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2),
  outQuint: (x) => 1 - Math.pow(1 - x, 5),
};

/* 盘面各层：z 是沿盘轴的层间距，s 是半径系数，gain 是亮度权重 */
const LAYERS = [
  { z: -0.70, s: 1.04, seed: 0.13, gain: 0.50, spin: 0.82 },
  { z: -0.34, s: 1.01, seed: 0.37, gain: 0.72, spin: 0.93 },
  { z: 0.02, s: 0.965, seed: 0.61, gain: 1.00, spin: 1.00 },
  { z: 0.40, s: 0.915, seed: 0.83, gain: 0.78, spin: 1.07 },
  { z: 0.82, s: 0.845, seed: 0.29, gain: 0.55, spin: 1.16 },
  { z: 1.30, s: 0.755, seed: 0.55, gain: 0.34, spin: 1.28 },
  { z: 1.85, s: 0.640, seed: 0.71, gain: 0.20, spin: 1.42 },
];

const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();

export class BajoranWormhole {
  /**
   * @param {object} o
   * @param {number} [o.radius=7.4]        盘面半径（世界单位）
   * @param {number} [o.tiltX=-0.88]       盘面倾角（rad），-0.88 ≈ 椭圆比 0.74
   * @param {number} [o.tiltY=0.14]
   * @param {number} [o.layers=5]          等离子层数 5｜7（7 更厚、更吃性能）
   * @param {number} [o.tunnelRadius=15]
   * @param {number} [o.tunnelLength=300]
   * @param {number} [o.scrollSpeed=26]    隧道前飞速度系数
   * @param {number} [o.smoothing=8]       参数平滑速度（1/s），0 = 立即生效
   */
  constructor(o = {}) {
    this.o = Object.assign({
      radius: 7.4, tiltX: -0.88, tiltY: 0.14, layers: 5,
      tunnelRadius: 15, tunnelLength: 300, scrollSpeed: 26, smoothing: 8,
    }, o);

    this.group = new THREE.Group();
    this.group.name = 'BajoranWormhole';

    this.time = 0;        // 着色器内部时间
    this.scroll = 0;      // 隧道滚动量

    /* 可外部驱动的 7 个通道：当前值 / 目标值（set 走目标值带平滑，animate 直接补间） */
    this.p = { open: 0, scale: 0.02, spin: 1, core: 0, flare: 0, tunnel: 0, exit: 0, dive: 0 };
    this.tgt = { ...this.p };
    this._tw = {};        // key -> 补间状态

    this.uTime = uniform(0);
    this.uScroll = uniform(0);

    this._buildMouth();
    this._buildTunnel();
    this.group.add(this.mouth, this.tunnel);
    this.tunnel.visible = false;
  }

  /* ------------------------------------------------------------
     虫洞口：真正的三维漏斗壳（3 层嵌套）+ 喉部亮核 + 星芒
     用 Lathe 旋成喇叭形，任何角度都是实体，不再依赖平面朝向
     ------------------------------------------------------------ */
  _buildMouth() {
    const R = this.o.radius;
    const kR = R / 7.4;

    this.mouth = new THREE.Group();
    this.vortex = new THREE.Group();
    this.mouth.add(this.vortex);

    this._geo = [];
    this._mats = [];
    this.layers = [];

    /* 每层：s 半径系数、flat z 向压扁比、gain 亮度、spin 转速倍率 */
    const SHELLS = [
      { s: 1.00, flat: 0.17, gain: 0.58, seed: 0.13, spin: 0.86 },
      { s: 0.94, flat: 0.23, gain: 0.44, seed: 0.47, spin: 1.06 },
      { s: 0.82, flat: 0.13, gain: 0.34, seed: 0.71, spin: 1.26 },
      { s: 1.12, flat: 0.10, gain: 0.20, seed: 0.29, spin: 0.72 },
    ];

    /* 单位球共用，靠 mesh.scale 压成扁椭球：任意视角都是实体曲面 */
    const ballGeo = new THREE.SphereGeometry(1, 192, 112);
    this._geo.push(ballGeo);

    for (const cfg of SHELLS) {
      const uOpen = uniform(0);
      const uSpin = uniform(0);
      const uGain = uniform(0);
      const uSeed = uniform(cfg.seed);

      const mat = new THREE.MeshBasicNodeMaterial({
        transparent: true, depthWrite: false, depthTest: true,
        blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
      });

      mat.colorNode = Fn(() => {
        const P = positionLocal.toVar();                             // 单位球 -1..1
        const rho = length(vec2(P.x, P.y)).max(0.0035).toVar();      // 到虫洞轴的距离
        const ang = atan(P.y, P.x).toVar();
        const lr = log(rho).toVar();                                 // 对数半径

        /* 差速旋转 + 对数螺旋剪切 */
        const rot = uSpin.add(lr.mul(-1.30)).add(uSeed.mul(6.2831)).toVar();
        const a2 = ang.sub(rot).toVar();

        const Q = vec3(cos(a2).mul(1.80), sin(a2).mul(1.80),
                       lr.mul(1.30).add(P.z.mul(1.15))).toVar();

        const w1 = noise3(Q.mul(1.30).add(vec3(0.0, 0.0, this.uTime.mul(0.14)))).toVar();
        const w2 = noise3(Q.mul(1.30).add(vec3(5.7, 2.3, this.uTime.mul(0.11)))).toVar();
        const Qw = Q.add(vec3(w1.sub(0.5).mul(0.70), w2.sub(0.5).mul(0.70), w1.sub(0.5).mul(0.45))).toVar();

        const n = fbm3(Qw.mul(1.95)).toVar();
        const fil = smoothstep(0.40, 0.86, n).pow(1.45).toVar();
        const hot = smoothstep(0.70, 0.94, n).pow(2.0).toVar();

        const macro = smoothstep(0.36, 0.68,
          noise3(Q.mul(0.60).add(vec3(11.0, 3.0, this.uTime.mul(0.06))))).toVar();

        /* 赤道一圈收干净，中轴保持最亮（中心由亮核接管） */
        const edge = sstep(1.0, 0.56, rho).toVar();
        const fall = pow(rho.mul(-1.0).add(1.0).max(0.0), 0.45).toVar();
        const shade = mix(mix(0.16, 1.0, macro), float(1.0), smoothstep(0.72, 0.97, rho)).toVar();

        const cDeep = vec3(0.012, 0.014, 0.10);
        const cViolet = vec3(0.26, 0.05, 0.74);
        const cBlue = vec3(0.06, 0.26, 1.00);
        const cCyan = vec3(0.46, 0.76, 1.00);
        const cWhite = vec3(1.00, 0.98, 1.00);

        let col = mix(cDeep, cViolet, smoothstep(0.22, 0.52, n));
        col = mix(col, cBlue, smoothstep(0.44, 0.74, n));
        col = mix(col, cCyan, smoothstep(0.66, 0.90, n));
        col = mix(col, cWhite, hot.mul(0.9));

        const rings = sin(lr.mul(9.0).add(this.uTime.mul(1.1)).add(uSeed.mul(12.0))).mul(0.5).add(0.5);

        /* 丝状主体 + 一层更宽的等离子底光 */
        const amp = fil.mul(0.92).add(0.14).mul(edge).mul(shade).mul(fall);
        const V = normalize(cameraPosition.sub(positionWorld)).toVar();
        const cosv = abs(dot(normalWorld, V)).toVar();
        /* 掠射角直接切掉：薄盘侧看时边缘那圈被压成硬线的面片不再累积亮度 */
        const edgeV = smoothstep(0.05, 0.34, cosv).toVar();
        const vw = pow(cosv, 0.35).mul(0.62).add(0.38).mul(edgeV).toVar();

        const body = col.mul(amp).mul(rings.mul(0.26).add(0.84)).mul(vw).mul(uOpen).mul(uGain);

        const haze = pow(rho.mul(-1.0).add(1.0).max(0.0), 2.1).mul(0.14);
        const halo = vec3(0.06, 0.15, 0.46).mul(haze).mul(vw).mul(uOpen).mul(uGain);

        return body.add(halo);
      })();

      const mesh = new THREE.Mesh(ballGeo, mat);
      const bx = R * cfg.s, bz = R * cfg.s * cfg.flat;
      mesh.scale.set(bx, bx, bz);
      mesh.frustumCulled = false;
      this.vortex.add(mesh);
      this._mats.push(mat);
      this.layers.push({
        mesh, uOpen, uSpin, uGain, spin: cfg.spin, baseGain: cfg.gain,
        phase: 0, bx, bz,
      });
    }
    this.setLayerCount(this.o.layers >= 7 ? 4 : 3);

    /* --- 中心亮核（朝向相机的柔光，镜头光晕本质如此） --- */
    const plane = new THREE.PlaneGeometry(1, 1);
    this._geo.push(plane);
    const coreMat = new THREE.MeshBasicNodeMaterial({
      transparent: true, depthWrite: false, depthTest: true, blending: THREE.AdditiveBlending,
    });
    this.uCoreI = uniform(0);
    coreMat.colorNode = Fn(() => {
      const pp = uv().sub(0.5).mul(2.0).toVar();
      const d = length(pp).max(0.0001).toVar();
      const ang = atan(pp.y, pp.x).toVar();
      const wob = noise3(vec3(cos(ang).mul(2.2), sin(ang).mul(2.2), this.uTime.mul(0.35))).sub(0.5).mul(0.22);
      const dd = d.add(wob).toVar();
      const eye = pow(dd.mul(-1.75).add(1.0).max(0.0), 3.5).toVar();
      const halo = exp(dd.mul(-2.6)).mul(0.26);
      const col = mix(vec3(1.0, 0.95, 0.99), vec3(0.62, 0.78, 1.0), smoothstep(0.02, 0.45, dd));
      const warm = vec3(1.0, 0.70, 0.45).mul(sstep(0.40, 0.14, dd).mul(0.18));
      const mask = sstep(0.74, 0.34, dd);
      return col.mul(eye.mul(2.10).add(halo)).add(warm).mul(mask).mul(this.uCoreI);
    })();
    this.core = new THREE.Mesh(plane, coreMat);
    this.core.scale.set(R, R, 1);
    this.core.position.z = -0.10 * R;
    this.core.frustumCulled = false;
    this.mouth.add(this.core);
    this._mats.push(coreMat);

    /* --- 镜头星芒 --- */
    const flareMat = new THREE.MeshBasicNodeMaterial({
      transparent: true, depthWrite: false, depthTest: true, blending: THREE.AdditiveBlending,
    });
    this.uFlareI = uniform(0);
    flareMat.colorNode = Fn(() => {
      const pp = uv().sub(0.5).mul(2.0).toVar();
      const d = length(pp).toVar();
      const ang = atan(pp.y, pp.x).toVar();
      const arms = pow(abs(sin(ang.mul(3.0).add(0.45))), 180.0).mul(exp(d.mul(-4.4))).mul(0.9);
      const arms2 = pow(abs(sin(ang.mul(5.0).add(1.1))), 300.0).mul(exp(d.mul(-5.2))).mul(0.5);
      const anam = exp(abs(pp.y).mul(-36.0)).mul(exp(abs(pp.x).mul(-1.6))).mul(0.35);
      const glow = exp(d.mul(-6.0)).mul(0.30);
      const win = sstep(1.0, 0.70, d);
      return vec3(0.86, 0.94, 1.0).mul(arms.add(arms2).add(anam).add(glow)).mul(win).mul(this.uFlareI);
    })();
    this.flare = new THREE.Mesh(plane, flareMat);
    this.flare.scale.set(17 * kR, 17 * kR, 1);
    this.flare.position.z = -0.10 * R;
    this.flare.frustumCulled = false;
    this.mouth.add(this.flare);
    this._mats.push(flareMat);

    /* --- 外圈柔光：压住椭球的几何轮廓，让它看起来是发光的而不是个球 --- */
    const hazeMat = new THREE.MeshBasicNodeMaterial({
      transparent: true, depthWrite: false, depthTest: true, blending: THREE.AdditiveBlending,
    });
    this.uHazeI = uniform(1);
    hazeMat.colorNode = Fn(() => {
      const pp = uv().sub(0.5).mul(2.0).toVar();
      const d = length(pp).toVar();
      const glow = pow(d.mul(-1.0).add(1.0).max(0.0), 2.6).toVar();
      const core = exp(d.mul(-3.4)).mul(0.22).toVar();
      return vec3(0.15, 0.24, 0.82).mul(glow.mul(0.20).add(core)).mul(this.uHazeI);
    })();
    this.hazeDisc = new THREE.Mesh(plane, hazeMat);
    this.hazeDisc.scale.set(R * 2.05, R * 2.05, 1);
    this.hazeDisc.position.z = -0.09 * R;
    this.hazeDisc.frustumCulled = false;
    this.vortex.add(this.hazeDisc);
    this._mats.push(hazeMat);
  }
  /* ------------------------------------------------------------
     内部通道：三层反向扭转的开口圆柱 + 出口辉光
     ------------------------------------------------------------ */
  _buildTunnel() {
    const L = this.o.tunnelLength, Rr = this.o.tunnelRadius;

    this.tunnel = new THREE.Group();
    this.uExitI = uniform(0);
    this.uTunMix = uniform(0);

    /* 不透光内壁：管壁必须挡住外面的星球和星空，否则"在通道里"的错觉立刻破掉。
       内壁在管线最外层，先当作不透明几何写深度，程序化的蓝色流光叠在它前面。 */
    const shellGeo = new THREE.CylinderGeometry(Rr * 1.02, Rr * 1.02, L, 96, 1, true);
    this._geo.push(shellGeo);
    const shellMat = new THREE.MeshBasicNodeMaterial({ side: THREE.BackSide });
    shellMat.colorNode = Fn(() => {
      const az = positionLocal.y.div(float(L)).add(0.5).toVar();      // 0=远端 1=近端
      const a = uv().x.mul(6.28318).toVar();
      const band = sin(a.mul(16.0).add(az.mul(-26.0)).add(this.uScroll.mul(0.5))).mul(0.5).add(0.5);
      const deep = vec3(0.010, 0.014, 0.045);
      const rim = vec3(0.035, 0.080, 0.200);
      return mix(deep, rim, band.mul(0.30).add(az.mul(0.22)));
    })();
    const shell = new THREE.Mesh(shellGeo, shellMat);
    shell.rotation.x = Math.PI / 2;
    shell.position.z = -L / 2 + 22;
    shell.frustumCulled = false;
    this.tunnel.add(shell);
    this.shell = shell;
    this._mats.push(shellMat);

    this._tunMats = [];
    const geo = new THREE.CylinderGeometry(Rr, Rr, L, 160, 1, true);
    this._geo.push(geo);

    const spec = [
      { rot: 0.0, w: 1.00, gain: 0.62, tint: 1.0, r: Rr },
      { rot: 2.1, w: 1.70, gain: 0.40, tint: 0.85, r: Rr * 0.86 },
      { rot: 4.2, w: 2.40, gain: 0.24, tint: 0.72, r: Rr * 0.72 },
    ];

    for (const cfg of spec) {
      const rot = cfg.rot, width = cfg.w, gain = cfg.gain, tint = cfg.tint;

      const mat = new THREE.MeshBasicNodeMaterial({
        transparent: true, depthWrite: false, depthTest: true,
        blending: THREE.AdditiveBlending, side: THREE.BackSide,
      });

      mat.colorNode = Fn(() => {
        const u = uv().x.toVar();
        const a = u.mul(6.28318).toVar();
        const az = positionLocal.y.div(float(L)).add(0.5).toVar();   // 0=远端 1=近端

        const twist = this.uScroll.mul(0.20).add(az.mul(-2.4)).add(rot).toVar();
        const a2 = a.add(twist).toVar();

        const Q = vec3(cos(a2).mul(width), sin(a2).mul(width), az.mul(-16.0).add(this.uScroll)).toVar();
        const w1 = noise3(Q.mul(0.95).add(vec3(0.0, 0.0, this.uScroll.mul(0.25)))).toVar();
        const Qw = Q.add(vec3(w1.sub(0.5).mul(2.0), w1.mul(0.8), w1.sub(0.5).mul(1.1))).toVar();

        const n = fbm3(Qw.mul(1.85)).toVar();
        const st = noise3(vec3(cos(a2).mul(width * 1.6), sin(a2).mul(width * 1.6),
                               az.mul(-44.0).add(this.uScroll.mul(3.2)))).toVar();

        const fil = smoothstep(0.46, 0.86, n).pow(1.5).toVar();
        const hot = smoothstep(0.68, 0.96, n).pow(2.0);
        const speed = smoothstep(0.75, 0.98, st).mul(0.45);

        const edgeFade = smoothstep(0.0, 0.10, az).toVar();
        const nearFade = sstep(1.0, 0.92, az).toVar();

        const cDeep = vec3(0.03, 0.04, 0.30);
        const cBlue = vec3(0.12, 0.34, 1.00);
        const cCyan = vec3(0.55, 0.82, 1.00);
        const cWhite = vec3(1.0, 0.99, 1.0);

        let col = mix(cDeep, cBlue, smoothstep(0.0, 0.55, n));
        col = mix(col, cCyan, smoothstep(0.52, 0.86, n));
        col = mix(col, cWhite, hot.mul(0.65));
        col = col.mul(tint).mul(vec3(0.90, 1.0, 1.10));

        /* 纵向速度条纹 */
        const stq = vec3(cos(a2).mul(7.5), sin(a2).mul(7.5), az.mul(-52.0).add(this.uScroll.mul(2.6)));
        const streak = smoothstep(0.80, 0.99, noise3(stq)).toVar();

        /* 环向细密螺纹：贴壁时不至于糊成一片 */
        const ribs = sin(a2.mul(26.0).add(az.mul(-38.0)).add(float(rot))).mul(0.5).add(0.5);
        const rib = pow(ribs, 11.0).mul(edgeFade).mul(nearFade).mul(0.042);

        const amp = fil.mul(edgeFade).mul(nearFade).mul(gain).mul(az.mul(0.20).add(0.78));
        return col.mul(amp.add(speed.mul(fil).mul(0.9)))
          .add(vec3(0.75, 0.90, 1.0).mul(streak.mul(fil).mul(gain).mul(1.4)))
          .add(vec3(0.45, 0.70, 1.0).mul(rib).mul(fil.mul(0.5).add(0.5)).mul(gain))
          .mul(this.uTunMix);
      })();

      const mesh = new THREE.Mesh(geo, mat);
      mesh.rotation.x = Math.PI / 2;
      mesh.position.z = -L / 2 + 22;
      mesh.scale.set(cfg.r / Rr, 1, cfg.r / Rr);
      mesh.frustumCulled = false;
      this.tunnel.add(mesh);
      this._tunMats.push(mat);
      this._mats.push(mat);
    }

    /* 出口辉光 */
    const exitMat = new THREE.MeshBasicNodeMaterial({
      transparent: true, depthWrite: false, depthTest: true, blending: THREE.AdditiveBlending,
    });
    exitMat.colorNode = Fn(() => {
      const p = uv().sub(0.5).mul(2.0);
      const d = length(p);
      const core = exp(d.mul(-3.0)).mul(1.15);
      const halo = exp(d.mul(-1.0)).mul(0.55);
      const win = sstep(1.0, 0.60, d);
      const col = mix(vec3(1.0, 0.98, 1.0), vec3(0.55, 0.72, 1.0), smoothstep(0.0, 0.9, d));
      return col.mul(core.add(halo)).mul(win).mul(this.uExitI);
    })();
    this.exitGlow = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), exitMat);
    // demo 按半径 15 写成 34，本项目隧道半径是它的 811 倍，必须同比放大
    const exitSc = Rr * (26 / 15);
    this.exitGlow.scale.set(exitSc, exitSc, 1);
    this.exitGlow.position.z = -L + 62;
    this.exitGlow.frustumCulled = false;
    this.tunnel.add(this.exitGlow);
    this._mats.push(exitMat);
  }

  /* ------------------------------------------------------------
     对外接口
     ------------------------------------------------------------ */

  /** 5 或 7 层 */
  setLayerCount(n) {
    this.o.layers = n;
    this.layers.forEach((l, i) => { l.mesh.visible = i < n; });
  }

  /** 立即设目标值（带 smoothing 平滑收敛） */
  set(key, v) {
    if (typeof key === 'object') { for (const k in key) this.set(k, key[k]); return this; }
    if (!(key in this.p)) return this;
    delete this._tw[key];
    this.tgt[key] = v;
    return this;
  }

  /** 立即生效：同时写当前值和目标值，不补间也不平滑（用于瞬间置位/传送） */
  jump(key, v) {
    if (typeof key === 'object') { for (const k in key) this.jump(k, key[k]); return this; }
    if (!(key in this.p)) return this;
    delete this._tw[key];
    this.p[key] = v; this.tgt[key] = v;
    return this;
  }

  /** 补间：把某个通道在 dur 秒内推到 to（会覆盖该通道的平滑） */
  animate(key, to, dur = 1, ease = 'inOut') {
    const from = this.p[key];
    const f = typeof ease === 'function' ? ease : (EASE[ease] || EASE.inOut);
    if (dur <= 0) { this.p[key] = to; this.tgt[key] = to; delete this._tw[key]; return this; }
    this._tw[key] = { a: from, b: to, t: 0, dur, ease: f };
    return this;
  }

  /** 一次瞬闪：星芒瞬间拉满，再按 smoothing 衰减 */
  flash(strength = 1.4) {
    this.p.flare = strength;
    if (this.o.smoothing > 0) { this.tgt.flare = 0; delete this._tw.flare; }
    else this.animate('flare', 0, 0.7, 'outCubic');   // smoothing=0 时用补间衰减
    return this;
  }

  /** 开启：开度 / 尺寸 / 转速 / 核心亮起 */
  ignite(dur = 1.6) {
    this.jump('spin', 3.2);                     // 一开就甩起来
    this.animate('spin', 1.3, dur * 1.6, 'outCubic');   // 回落后仍偏快
    this.animate('scale', 1, dur, 'outCubic');
    this.animate('open', 1, dur * 1.15, 'outQuint');
    this.animate('core', 1.0, dur * 0.9, 'outCubic');
    this.animate('flare', 0.02, dur, 'outCubic');
    return this;
  }

  /** 关闭：开度收缩，末段补一次终爆 */
  collapse(dur = 1.8) {
    this.animate('open', 0, dur, 'inCubic');
    this.animate('scale', 0.02, dur, 'inCubic');
    this.animate('core', 0, dur * 0.85, 'inCubic');
    this.animate('spin', 2.6, dur, 'outCubic');
    return this;
  }

  /** 钻进通道（0 → 1），盘面同时转正 */
  enter(dur = 1.2) {
    this.animate('dive', 1, dur, 'outCubic');
    this.animate('tunnel', 1, dur, 'inOut');
    return this;
  }

  /** 退出通道（1 → 0） */
  surface(dur = 0.9) {
    this.animate('tunnel', 0, dur, 'inOut');
    this.animate('dive', 0, dur * 1.2, 'outCubic');
    return this;
  }

  /** 隧道前飞（镜头不动时给点推进感，也用于重置滚动相位） */
  advanceTunnel(units = 0) { this.scroll += units; return this; }

  reset() {
    this._tw = {};
    Object.assign(this.p, { open: 0, scale: 0.02, spin: 1, core: 0, flare: 0, tunnel: 0, exit: 0, dive: 0 });
    Object.assign(this.tgt, this.p);
    this.scroll = 0;
    this.time = 0;
    return this;
  }

  /** 每帧调用。camera 可省略（只影响亮核/星芒 billboard 朝向） */
  update(dt, camera) {
    this.time += dt;

    /* 1. 补间 */
    for (const k in this._tw) {
      const tw = this._tw[k];
      tw.t += dt;
      const x = tw.dur > 0 ? Math.min(1, tw.t / tw.dur) : 1;
      this.p[k] = tw.a + (tw.b - tw.a) * tw.ease(x);
      if (x >= 1) { this.tgt[k] = tw.b; delete this._tw[k]; }
    }

    /* 2. 平滑（只作用于未被补间接管的通道） */
    if (this.o.smoothing > 0) {
      const k = 1 - Math.exp(-dt * this.o.smoothing);
      for (const key in this.p) {
        if (this._tw[key]) continue;
        this.p[key] += (this.tgt[key] - this.p[key]) * k;
      }
    }

    const p = this.p;
    const tm = p.tunnel < 0 ? 0 : p.tunnel > 1 ? 1 : p.tunnel;
    const R = this.o.radius;

    this.uTime.value = this.time;

    /* 3. 虫洞口 */
    const mouthOn = tm < 0.999;
    this.mouth.visible = mouthOn;
    // 管壁只在真正进入通道时出现（平时从外面看只是一个圆盘）
    if (this.shell) this.shell.visible = tm > 0.02;
    if (mouthOn) {
      const sc = Math.max(p.scale, 0.01);
      for (let i = 0; i < this.layers.length; i++) {
        const l = this.layers[i];
        l.uOpen.value = p.open;
        /* 角速度积分：改 spin 只影响之后的转速，不会跳相位或倒转 */
        l.phase += dt * p.spin * l.spin * 0.62;
        l.uSpin.value = l.phase;
        l.uGain.value = l.baseGain * (1 - tm);
        l.mesh.scale.set(l.bx * sc, l.bx * sc, l.bz * sc);
      }
      this.core.position.z = -0.10 * R * sc;
      this.flare.position.z = -0.10 * R * sc;
      this.vortex.rotation.x = this.o.tiltX * (1 - p.dive);
      this.vortex.rotation.y = this.o.tiltY * (1 - p.dive);

      const csc = R * Math.max(p.scale, 0.12);
      this.core.scale.set(csc, csc, 1);
      this.hazeDisc.scale.set(R * 2.05 * sc, R * 2.05 * sc, 1);
      this.hazeDisc.position.z = -0.09 * R * sc;
      this.uHazeI.value = p.open * (1 - tm);
      this.uCoreI.value = p.core * (1 - tm);
      this.uFlareI.value = p.flare * (1 - tm);
    }

    /* 4. 隧道 */
    // 管道只在真正"从虫洞口飞进去"之后才显示（由虫洞系统在捕获进洞时把 p.tunnel 拉到 1）；
    // 穿出那一刻 p.tunnel 归零，管道立刻隐藏——从外面永远看不到这根管子。
    this.uTunMix.value = tm;
    this.tunnel.visible = tm > 0.001;
    if (this.tunnel.visible) {
      this.scroll += dt * this.o.scrollSpeed;
      this.uScroll.value = this.scroll;
    }
    this.uExitI.value = p.exit;

    /* 5. billboard：让亮核 / 星芒在任意父级旋放下仍正对相机 */
    if (camera) {
      this.mouth.getWorldQuaternion(_q).invert();
      _q2.copy(camera.quaternion);
      _q.multiply(_q2);
      this.core.quaternion.copy(_q);
      this.flare.quaternion.copy(_q);
    }
    return this;
  }

  dispose() {
    this.group.removeFromParent();
    for (const g of this._geo) g.dispose();
    for (const m of this._mats) m.dispose();
    this._geo.length = 0;
    this._mats.length = 0;
  }
}

export default BajoranWormhole;
