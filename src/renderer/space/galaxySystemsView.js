// 六星系的 3D 渲染层：6 颗主星 + 88 颗行星。
//
// 渲染策略与 SolarView 一致（避免 1e18 m 尺度的深度精度问题）：
//   1. 远景层：所有天体放在压缩距离 FAR_D 上（角尺寸按真实距离等比换算），
//      depthTest 关闭 + 按距离排序 renderOrder —— 永远画在背景；
//   2. 距相机 NEAR_SWITCH 以内切到真实距离球体；
//   3. 行星贴图懒加载：进入某个星系/设为导航目标时才解码它的 albedo，
//      平时只是等级色小球，不会在开局把 88 张图全塞进显存。
import {
  Group, Mesh, SphereGeometry, PlaneGeometry,
  MeshBasicMaterial, MeshBasicNodeMaterial, CanvasTexture, SRGBColorSpace,
  AdditiveBlending, DoubleSide, Vector3, TextureLoader, ClampToEdgeWrapping, RepeatWrapping,
} from 'three';
import {
  texture, uv, positionWorld, uniform, normalize, dot, max, vec3, vec2,
  cross, fwidth, length, smoothstep, mix, float, oneMinus,
} from 'three/tsl';
import { GALAXY_SYSTEM_RENDER, GALAXY_DETAIL_TEX } from '../../shared/galaxy/galaxyProfiles.js';

const FAR_D_m = 4e8;          // 远景压缩距离（与 SolarView 同一套）
const NEAR_SWITCH_m = 5e7;    // 5 万公里内切真实距离
const VIS_LIMIT_m = 2e13;     // 超过 ~130 AU 的天体不画（星系之间距离是 ly 级）
const TEX_PRELOAD_D_m = 6e11; // 进入 4 AU 内开始解码该星系行星贴图

function createGlowTexture(size = 256) {
  const cv = document.createElement('canvas');
  cv.width = cv.height = size;
  const ctx = cv.getContext('2d');
  const c = size / 2;
  const g = ctx.createRadialGradient(c, c, 0, c, c, c);
  g.addColorStop(0.0, 'rgba(255,255,255,1)');
  g.addColorStop(0.1, 'rgba(255,248,225,0.95)');
  g.addColorStop(0.24, 'rgba(255,228,175,0.4)');
  g.addColorStop(0.55, 'rgba(255,205,135,0.12)');
  g.addColorStop(1.0, 'rgba(255,190,120,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  const tex = new CanvasTexture(cv);
  tex.colorSpace = SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

// 细节平铺倍数：太阳系按立方体面平铺 tilesPerFace=2048（见 galaxyProfiles.textures），
// SphereGeometry 的 u 绕球一周跨 4 个面、v 极到极跨 2 个面 → 8192 × 4096，
// 使近景细节颗粒尺度与太阳系行星一致。
const DETAIL_TILES_U = 8192;
const DETAIL_TILES_V = 4096;
// 细节调制参数：与 galaxyProfiles.textures 的 detailContrast/detailBase/normalScale 一致
const DETAIL_CONTRAST = 0.45;
const DETAIL_BASE = 0.78;
const NORMAL_SCALE = 0.6;

// 昼夜明暗：夜面几乎全黑（只留一点点冷调微光），向阳面提亮
const DAY_GAIN = 1.45;                      // 直射面亮度增益
const NIGHT_FLOOR = 0.012;                  // 夜面地表残留（反照率倍数）
const NIGHT_TINT = [0.0025, 0.0035, 0.0065]; // 夜面偏冷的微光（空气辉光/星光反射）

// 云层：直接复用地球那张卫星云图（白=云、黑=晴）。
// 远景轻量球用 2K 版（88 颗行星共用一张，省显存/解码），
// 近景 cube-sphere 走 PlanetSystem，用与地球同档的 8K 版（见 galaxyProfiles.clouds）。
const GALAXY_CLOUD_TEX = 'app://bundle/assets/textures/earth_clouds_2k.jpg';
const CLOUD_ALT_K = 1.004;     // 云壳半径倍率（地球 11 km/6371 km≈1.0017，这里稍放大避开 48×32 网格弦高）
const CLOUD_SPIN = 0.0008;     // 云的漂移角速度（rad/s，与地球云层同速）
const CLOUD_ALPHA_MIN = 0.04;  // 与地球云层同一套云量阈值
const CLOUD_ALPHA_MAX = 0.46;

/** 云量按行星分类给：类地/海洋最厚，贫瘠/气态按比例，无大气岩体（D 类等）不挂云 */
function cloudDensityFor(cls) {
  switch (cls) {
    case 'M': case 'O': case 'T': return 1.0;
    case 'L': return 0.6;
    case 'K': return 0.4;
    case 'J': case 'I': case 'H': return 0.85;
    case 'P': return 0.35;
    default: return 0;
  }
}

/**
 * 按行星分类给大气：颜色 + 边缘散射强度 + 正面薄霾。
 * 轻量球没有场景灯光，这一层用来近似"向阳面大气反射"：
 * 正对恒星时整面偏亮偏蓝，视线越接近球边缘菲涅尔越强 → 亮蓝色描边。
 */
function atmoFor(cls, color) {
  const lighten = (k) => [
    color[0] + (1 - color[0]) * k,
    color[1] + (1 - color[1]) * k,
    color[2] + (1 - color[2]) * k,
  ];
  switch (cls) {
    case 'M': case 'O': case 'T':   // 类地/海洋行星：厚氮氧大气
      return { color: [0.38, 0.60, 1.0], strength: 1.0, haze: 0.05 };
    case 'L':                       // 浅海/干旱但有大气
      return { color: [0.45, 0.62, 0.95], strength: 0.65, haze: 0.04 };
    case 'K':                       // 贫瘠/沙漠：稀薄大气
      return { color: lighten(0.55), strength: 0.35, haze: 0.03 };
    case 'J': case 'I': case 'H':   // 气态巨行星：自身色相的厚霾
      return { color: lighten(0.45), strength: 0.70, haze: 0.10 };
    case 'P':                       // 冰质天体
      return { color: [0.72, 0.82, 1.0], strength: 0.50, haze: 0.04 };
    default:                        // 无大气岩体：只留一点边缘轮廓光
      return { color: lighten(0.35), strength: 0.14, haze: 0.012 };
  }
}

function makePlanetMaterial(tex, fallbackColor, detailTex = null, normalTex = null, atmo = null) {
  const uCenter = uniform(new Vector3(0, 0, 0));
  const uSun = uniform(new Vector3(1, 0, 0));
  const mat = new MeshBasicNodeMaterial();
  mat.depthTest = true;
  if (tex) {
    const albedo = texture(tex, uv());
    const n = normalize(positionWorld.sub(uCenter));
    // 相机在原点（相机相对渲染），片元指向相机的方向
    const viewDir = normalize(positionWorld.negate());
    let color = albedo.rgb;
    let shadeN = n;
    if (detailTex || normalTex) {
      // 与 planetSystem.loadTextures 同款：按屏幕空间 UV 足迹把高频细节淡出，
      // 远看退化为纯大贴图，避免平铺细节缩小采样的摩尔纹/闪烁。
      const duv = uv().mul(vec2(DETAIL_TILES_U, DETAIL_TILES_V));
      const footprint = length(fwidth(duv));
      const detailFade = smoothstep(0.015, 0.35, footprint);
      if (detailTex) {
        const d = texture(detailTex, duv);
        const lum = mix(
          d.r.mul(0.299).add(d.g.mul(0.587)).add(d.b.mul(0.114)),
          float(1), detailFade,
        );
        color = color.mul(lum.mul(DETAIL_CONTRAST).add(DETAIL_BASE));
      }
      if (normalTex) {
        // 轻量球没有场景灯光，保持 MeshBasicNodeMaterial + uSun 昼夜 shade：
        // 用采样法线在解析切线帧里扰动球面法线，再算 N·L，视觉等效法线贴图光照。
        // 加微小偏移避免极点处 cross(上方向, n) 为零向量导致 NaN。
        const t = normalize(cross(vec3(0, 1, 0), n).add(vec3(1e-6, 0, 0)));
        const b = cross(n, t);
        const tn = texture(normalTex, duv).xyz.mul(2).sub(1);
        const ns = float(NORMAL_SCALE).mul(oneMinus(detailFade));
        shadeN = normalize(t.mul(tn.x.mul(ns)).add(b.mul(tn.y.mul(ns))).add(n.mul(tn.z)));
      }
    }
    const ndl = dot(shadeN, uSun);
    // 晨昏线：夜面迅速压暗到接近全黑；大气辉光的过渡略宽（晨昏线外侧还有薄霾）
    const day = smoothstep(-0.04, 0.30, ndl);
    const glowDay = smoothstep(-0.22, 0.48, ndl);
    let out = color.mul(day.mul(DAY_GAIN).add(NIGHT_FLOOR))
      .add(vec3(NIGHT_TINT[0], NIGHT_TINT[1], NIGHT_TINT[2]));
    if (atmo) {
      // 菲涅尔边缘：视线越贴近球边缘散射越强 → 向阳侧形成亮蓝描边（大气反射）
      const fres = oneMinus(max(dot(shadeN, viewDir), 0.0)).pow(2.4);
      const rim = fres.mul(glowDay).mul(atmo.strength).mul(1.5);
      const veil = day.mul(atmo.haze);   // 向阳面整体一层薄霾，避免"贴图贴纸感"
      out = out.add(vec3(atmo.color[0], atmo.color[1], atmo.color[2]).mul(rim.add(veil)));
    }
    mat.colorNode = out;
  } else {
    const c = fallbackColor ?? [0.6, 0.6, 0.6];
    mat.colorNode = vec3(c[0], c[1], c[2]);
  }
  return { mat, uCenter, uSun };
}

/**
 * 云层球壳材质：与地表共用同一个 uSun / uCenter，所以昼夜分界、晨昏线位置完全对齐；
 * 夜面云层直接熄灭（不用反照率压暗，避免"黑云盖在黑地上"）。
 */
function makeCloudMaterial(tex, density) {
  const uCenter = uniform(new Vector3(0, 0, 0));
  const uSun = uniform(new Vector3(1, 0, 0));
  const mat = new MeshBasicNodeMaterial({ transparent: true, depthWrite: false, side: DoubleSide });
  const n = normalize(positionWorld.sub(uCenter));
  const densityTex = texture(tex, uv()).r;
  const cut = smoothstep(CLOUD_ALPHA_MIN, CLOUD_ALPHA_MAX, densityTex);
  const ndl = dot(n, uSun);
  // 向阳面接近纯白；晨昏线过渡到暖色（低角度日照），夜面完全不可见
  const lit = smoothstep(-0.10, 0.32, ndl);
  const sunset = oneMinus(smoothstep(0.02, 0.32, ndl));
  mat.colorNode = mix(vec3(1.22, 1.24, 1.3), vec3(1.3, 0.86, 0.62), sunset);
  mat.opacityNode = cut.mul(lit).mul(float(density * 0.95));
  return { mat, uCenter, uSun };
}

export class GalaxySystemsView {
  constructor({ scene, camera }) {
    this.camera = camera;
    this.group = new Group();
    this.group.name = 'galaxySystems';
    scene.add(this.group);
    this.geo = new SphereGeometry(1, 48, 32);
    this.glowTex = createGlowTexture();
    this.loader = new TextureLoader();
    // 细节贴图所有 gx 行星共用，只加载一次；就绪后重建已加载大贴图的行星材质
    this.detailTex = null;
    this.loader.load(GALAXY_DETAIL_TEX, (t) => {
      t.colorSpace = SRGBColorSpace;
      t.wrapS = t.wrapT = RepeatWrapping;
      t.anisotropy = 8;
      this.detailTex = t;
      for (const b of this.bodies) {
        if (b.kind === 'planet' && b.texLoaded) this._applyPlanetMaterial(b);
      }
    }, undefined, () => console.warn('GALAXY_DETAIL_TEX missing ' + GALAXY_DETAIL_TEX));
    // 云层贴图所有行星共用一张（复用地球云图），首次预载星系时才开始解码
    this.cloudTex = null;
    this.cloudTexLoading = false;
    this.bodies = [];     // 渲染项
    this.detailActive = new Set();  // 已由 cube-sphere 精细地表接管的行星 key（不再画轻量球）
    this.systems = new Map(); // sysId -> { star, planets: [], preloaded }
    this.simT = 0;
    this._tmp = new Vector3();

    for (const sys of GALAXY_SYSTEM_RENDER) {
      const starMat = new MeshBasicMaterial({ toneMapped: false });
      starMat.color.setRGB(sys.star.color[0], sys.star.color[1], sys.star.color[2]);
      const starMesh = new Mesh(this.geo, starMat);
      starMesh.frustumCulled = false;
      starMesh.visible = false;
      this.group.add(starMesh);
      const glows = [];
      for (const [k, op] of [[5.2, 0.85], [11.0, 0.26]]) {
        const gm = new MeshBasicMaterial({
          map: this.glowTex, transparent: true, opacity: op,
          blending: AdditiveBlending, depthTest: false, depthWrite: false,
          side: DoubleSide, toneMapped: false, fog: false,
        });
        const g = new Mesh(new PlaneGeometry(1, 1), gm);
        g.frustumCulled = false;
        g.userData.k = k;
        g.userData.op = op;
        g.visible = false;
        this.group.add(g);
        glows.push(g);
      }
      const star = {
        kind: 'star', sysId: sys.id, key: sys.star.key,
        pos: sys.star.pos, radius: sys.star.radius, color: sys.star.color,
        mesh: starMesh, mat: starMat, glows, uCenter: null, uSun: null,
      };
      this.bodies.push(star);

      const planets = [];
      for (const p of sys.planets) {
        const atmo = atmoFor(p.cls, p.color);
        const { mat, uCenter, uSun } = makePlanetMaterial(null, p.color, null, null, atmo);
        const mesh = new Mesh(this.geo, mat);
        mesh.frustumCulled = false;
        mesh.visible = false;
        this.group.add(mesh);
        // 行星→主星方向（给昼夜明暗用）
        const sx = sys.star.pos[0] - p.pos[0];
        const sy = sys.star.pos[1] - p.pos[1];
        const sz = sys.star.pos[2] - p.pos[2];
        const sl = Math.hypot(sx, sy, sz) || 1;
        uSun.value.set(sx / sl, sy / sl, sz / sl);
        const body = {
          kind: 'planet', sysId: sys.id, key: p.key, planetId: p.id,
          pos: p.pos, radius: p.radius, color: p.color, tex: p.tex,
          atmo, cls: p.cls, cloudDensity: cloudDensityFor(p.cls),
          cloudMesh: null, cloudMat: null, cloudU: null,
          mesh, mat, uCenter, uSun, sunDir: uSun.value.clone(),
          texLoading: false, texLoaded: false,
          period_s: Math.max(60, (p.period_days ?? 1) * 86400),
        };
        this.bodies.push(body);
        planets.push(body);
      }
      this.systems.set(sys.id, { star, planets, preloaded: false });
    }
  }

  /** 行星近景交给 cube-sphere LOD 后，轻量球要一起隐藏，否则两套会互相穿插 */
  setDetailActive(key, active) {
    if (active) this.detailActive.add(key);
    else this.detailActive.delete(key);
  }

  /** 预载某个星系所有行星的 albedo（进入星系/设为导航目标时调用） */
  preloadSystem(sysId) {
    const sys = this.systems.get(sysId);
    if (!sys || sys.preloaded) return;
    sys.preloaded = true;
    this._ensureCloudTexture();
    for (const p of sys.planets) this._loadPlanetTexture(p);
  }

  /** 云层贴图只解码一次，就绪后给所有该有云的行星补上云壳 */
  _ensureCloudTexture() {
    if (this.cloudTexLoading || this.cloudTex) return;
    this.cloudTexLoading = true;
    this.loader.load(GALAXY_CLOUD_TEX, (t) => {
      t.colorSpace = SRGBColorSpace;
      t.wrapS = RepeatWrapping;
      t.wrapT = ClampToEdgeWrapping;
      t.anisotropy = 8;
      this.cloudTex = t;
      for (const b of this.bodies) this._ensureCloud(b);
    }, undefined, () => console.warn('GALAXY_CLOUD_TEX missing ' + GALAXY_CLOUD_TEX));
  }

  /** 给单颗行星建云壳（与地表同一套几何/昼夜 uniform，材质就绪后才建一次） */
  _ensureCloud(body) {
    if (!this.cloudTex || body.cloudMesh || !(body.cloudDensity > 0)) return;
    const { mat, uCenter, uSun } = makeCloudMaterial(this.cloudTex, body.cloudDensity);
    uSun.value.copy(body.sunDir);
    const mesh = new Mesh(this.geo, mat);
    mesh.name = 'gxClouds';
    mesh.frustumCulled = false;
    mesh.visible = false;
    this.group.add(mesh);
    body.cloudMesh = mesh;
    body.cloudMat = mat;
    body.cloudU = { uCenter, uSun };
  }

  _loadPlanetTexture(body) {
    if (body.texLoading || body.texLoaded) return;
    body.texLoading = true;
    const url = `app://bundle/${body.tex}/albedo.webp`;
    this.loader.load(url, (tex) => {
      tex.colorSpace = SRGBColorSpace;
      tex.anisotropy = 8;
      tex.wrapS = tex.wrapT = ClampToEdgeWrapping;
      body.albedoTex = tex;
      body.texLoaded = true;
      body.texLoading = false;
      this._applyPlanetMaterial(body);
    }, undefined, () => {
      body.texLoading = false;
      console.warn('GALAXY_PLANET_TEX missing ' + url);
    });
    // 法线图独立加载：失败只损失细节光照，不影响大贴图与 fallback
    const nurl = `app://bundle/${body.tex}/normal.webp`;
    this.loader.load(nurl, (ntex) => {
      ntex.wrapS = ntex.wrapT = RepeatWrapping;
      ntex.anisotropy = 8;
      body.normalTex = ntex;
      if (body.texLoaded) this._applyPlanetMaterial(body);
    }, undefined, () => console.warn('GALAXY_PLANET_NOR missing ' + nurl));
  }

  /** 用当前已就绪的贴图（大贴图 + 共享细节 + 法线）重建行星材质，保持昼夜方向 */
  _applyPlanetMaterial(body) {
    if (!body.albedoTex) return;
    const { mat, uCenter, uSun } = makePlanetMaterial(
      body.albedoTex, body.color, this.detailTex, body.normalTex ?? null, body.atmo,
    );
    if (body.mat) body.mat.dispose();
    body.mesh.material = mat;
    body.mat = mat;
    body.uCenter = uCenter;
    body.uSun = uSun;
    // 保持当前昼夜方向
    body.uSun.value.copy(body.sunDir);
  }

  /**
   * @param {object} camWorld f64 相机世界坐标 {x,y,z}
   * @param {number} simT 模拟时间（秒）
   */
  update(camWorld, simT = 0) {
    this.simT = simT;
    const cam = camWorld;
    const visible = [];
    for (const body of this.bodies) {
      if (this.detailActive.has(body.key)) {
        body.mesh.visible = false;
        if (body.cloudMesh) body.cloudMesh.visible = false;
        if (body.glows) for (const g of body.glows) g.visible = false;
        continue;
      }
      // 两段精确减法（cam=渲染相机帧：anchor+小偏移），避免 1e18 处量化抖动
      const dx = (body.pos[0] - cam.ax) - cam.x;
      const dy = (body.pos[1] - cam.ay) - cam.y;
      const dz = (body.pos[2] - cam.az) - cam.z;
      const d = Math.hypot(dx, dy, dz);
      if (d > VIS_LIMIT_m || !Number.isFinite(d)) {
        body.mesh.visible = false;
        if (body.cloudMesh) body.cloudMesh.visible = false;
        if (body.glows) for (const g of body.glows) g.visible = false;
        continue;
      }
      // 进入 4 AU 内自动预载该星系（导航到行星前贴图就绪）
      if (d < TEX_PRELOAD_D_m && body.sysId) this.preloadSystem(body.sysId);

      const useNear = d < Math.max(NEAR_SWITCH_m, body.radius * 8);
      const k = useNear ? 1 : FAR_D_m / d;
      const drawR = body.radius * k;
      body.mesh.position.set(dx * k, dy * k, dz * k);
      body.mesh.scale.setScalar(drawR);
      body.mesh.visible = true;
      body.mat.depthTest = useNear;
      body.mat.depthWrite = useNear;
      if (body.kind === 'planet') {
        const spin = (simT / body.period_s) * Math.PI * 2;
        body.mesh.rotation.y = spin;
        if (body.uCenter) body.uCenter.value.copy(body.mesh.position);
        if (body.uSun) body.uSun.value.copy(body.sunDir);
        // 云壳只在近景画：远景层 depthTest 关闭时，透明云会盖住更近的天体，
        // 而且那时云本来也只有一个像素。漂移略快于地表自转，能看出云在流动。
        if (body.cloudMesh) {
          body.cloudMesh.visible = useNear;
          if (useNear) {
            body.cloudMesh.position.copy(body.mesh.position);
            body.cloudMesh.scale.setScalar(drawR * CLOUD_ALT_K);
            body.cloudMesh.rotation.y = spin + simT * CLOUD_SPIN;
            body.cloudU.uCenter.value.copy(body.mesh.position);
            body.cloudU.uSun.value.copy(body.sunDir);
          }
        }
      }
      if (body.glows) {
        for (const g of body.glows) {
          g.position.copy(body.mesh.position);
          g.quaternion.copy(this.camera.quaternion);
          g.scale.setScalar(drawR * g.userData.k);
          g.material.opacity = (g.userData.op ?? 0.8) * (body.kind === 'star' ? 1 : 0.5);
          g.visible = true;
        }
      }
      visible.push({ body, d });
    }
    // 远景层 depthTest 关闭，必须按真实距离从远到近分配 renderOrder
    visible.sort((a, b) => b.d - a.d);
    let order = -1900;
    for (const { body } of visible) {
      body.mesh.renderOrder = order;
      // 云是透明物体（在透明队列），单独排同一距离序，远先近后
      if (body.cloudMesh) body.cloudMesh.renderOrder = order + 2;
      if (body.glows) for (const g of body.glows) g.renderOrder = order + 1;
      order += 4;
    }
  }
}
