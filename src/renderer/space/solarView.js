// 太阳系渲染层：太阳 + 八大行星 + 四颗矮行星（真实半径 / 真实轨道位置 / 真实自转 / 真实转轴倾角）+ 土星环。
//
// 渲染策略（避免 1e11~1e13 m 尺度下的深度精度问题）：
//   1. 「远景层」：所有天体放在压缩距离 FAR_D 上（角尺寸按真实距离等比换算），
//      depthTest 关闭 + 每帧按距离排序 renderOrder —— 永远画在背景，不参与深度竞争；
//   2. 距相机 NEAR_SWITCH 以内切到「真实距离球体」，保证贴近/着陆时比例正确；
//   3. 地球/月球仍由 PlanetSystem 精细地形渲染，这里跳过。
import {
  Group, Mesh, SphereGeometry, RingGeometry, PlaneGeometry,
  MeshBasicMaterial, MeshBasicNodeMaterial, CanvasTexture, SRGBColorSpace,
  AdditiveBlending, DoubleSide, Vector3, TextureLoader,
} from 'three';
import { texture, uv, positionWorld, uniform, normalize, dot, max, vec3, smoothstep, oneMinus } from 'three/tsl';
import { SOLAR_BODIES, SOLAR_BY_KEY } from '../../shared/solar/solarBodies.js';

const DEG = Math.PI / 180;
const TAU = Math.PI * 2;
const FAR_D_m = 4e8;          // 远景压缩距离（相机 far = 1e9 之内）
const NEAR_SWITCH_m = 5e7;    // 5 万公里内切到真实距离

const TMP_A = new Vector3();
const TMP_B = new Vector3();

function createGlowTexture(size = 256) {
  const cv = document.createElement('canvas');
  cv.width = cv.height = size;
  const ctx = cv.getContext('2d');
  const c = size / 2;
  const g = ctx.createRadialGradient(c, c, 0, c, c, c);
  g.addColorStop(0.00, 'rgba(255,255,255,1)');
  g.addColorStop(0.10, 'rgba(255,248,225,0.95)');
  g.addColorStop(0.24, 'rgba(255,228,175,0.40)');
  g.addColorStop(0.55, 'rgba(255,205,135,0.12)');
  g.addColorStop(1.00, 'rgba(255,190,120,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  const tex = new CanvasTexture(cv);
  tex.colorSpace = SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

// 昼夜明暗：与六星系视图同一套（夜面几乎全黑，向阳面提亮 + 大气边缘散射）
const DAY_GAIN = 1.45;                      // 直射面亮度增益
const NIGHT_FLOOR = 0.012;                  // 夜面地表残留（反照率倍数）
const NIGHT_TINT = [0.0025, 0.0035, 0.0065]; // 夜面偏冷的微光（空气辉光/星光反射）

/**
 * 各天体的「大气反射」参数（颜色 / 边缘散射强度 / 正面薄霾）。
 * 轻量球没有场景灯光，这一层近似大气：
 * 正对太阳时整面偏亮偏暖/偏蓝，视线越贴近球边缘菲涅尔越强 → 亮色描边。
 */
const SOLAR_ATMO = {
  mercury: { color: [0.74, 0.71, 0.66], strength: 0.12, haze: 0.01 },   // 几乎无大气，只留轮廓
  venus: { color: [0.98, 0.87, 0.6], strength: 0.85, haze: 0.10 },      // 硫酸云厚霾
  mars: { color: [0.92, 0.66, 0.48], strength: 0.32, haze: 0.025 },     // 稀薄含尘
  jupiter: { color: [0.94, 0.87, 0.74], strength: 0.7, haze: 0.09 },
  saturn: { color: [0.96, 0.91, 0.78], strength: 0.65, haze: 0.08 },
  uranus: { color: [0.66, 0.9, 0.98], strength: 0.6, haze: 0.07 },
  neptune: { color: [0.52, 0.72, 1.0], strength: 0.62, haze: 0.07 },
};
/** 矮行星 / 无大气天体：只给一点极弱的边缘轮廓光（与星系视图的默认档一致） */
function atmoForSolar(b) {
  if (SOLAR_ATMO[b.key]) return SOLAR_ATMO[b.key];
  const c = b.mapColor ?? [0.6, 0.6, 0.6];
  const lighten = (v) => v + (1 - v) * 0.3;
  return { color: [lighten(c[0]), lighten(c[1]), lighten(c[2])], strength: 0.14, haze: 0.012 };
}

/** 行星材质：贴图 + 朝向太阳的昼夜明暗 + 大气边缘散射（uSun 为相机系下的太阳方向） */
function makePlanetMaterial(tex, fallbackColor, atmo = null) {
  const uCenter = uniform(new Vector3(0, 0, 0));
  const uSun = uniform(new Vector3(1, 0, 0));
  const mat = new MeshBasicNodeMaterial();
  // 背景天体层：不参与深度竞争（远景压缩距离下深度精度不足，会产生针孔状黑点）
  mat.depthTest = false;
  mat.depthWrite = false;
  if (tex) {
    const albedo = texture(tex, uv());
    const n = normalize(positionWorld.sub(uCenter));
    // 相机在原点（相机相对渲染）：片元指向相机的方向
    const viewDir = normalize(positionWorld.negate());
    const ndl = dot(n, uSun);
    // 晨昏线：夜面迅速压暗到接近全黑；大气辉光的过渡略宽（晨昏线外侧还有薄霾）
    const day = smoothstep(-0.04, 0.30, ndl);
    const glowDay = smoothstep(-0.22, 0.48, ndl);
    let out = albedo.rgb.mul(day.mul(DAY_GAIN).add(NIGHT_FLOOR))
      .add(vec3(NIGHT_TINT[0], NIGHT_TINT[1], NIGHT_TINT[2]));
    if (atmo) {
      const fres = oneMinus(max(dot(n, viewDir), 0.0)).pow(2.4);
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

/** 星环楔形块：环形几何体的 uv.x 改成径向坐标（贴图是横向的环带图） */
function makeRingWedge(inner, outer, thetaStart, thetaLen, tex, color) {
  const geo = new RingGeometry(inner, outer, 10, 1, thetaStart, thetaLen);
  const pos = geo.attributes.position;
  const uvA = geo.attributes.uv;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i);
    const r = Math.hypot(x, y);
    uvA.setXY(i, (r - inner) / (outer - inner), 0.5);
  }
  uvA.needsUpdate = true;
  const mat = new MeshBasicMaterial({
    map: tex ?? null, color, transparent: false, alphaTest: 0.02,
    side: DoubleSide, depthTest: false, depthWrite: false, toneMapped: false,
  });
  const mesh = new Mesh(geo, mat);
  mesh.rotation.x = -Math.PI / 2;     // 铺在赤道面（XZ）
  mesh.frustumCulled = false;
  mesh.renderOrder = -1;
  return mesh;
}

export class SolarView {
  constructor({ scene, camera }) {
    this.camera = camera;
    this.group = new Group();
    this.group.name = 'solarBodies';
    scene.add(this.group);
    this.geo = new SphereGeometry(1, 96, 64);
    this.items = [];
    this.textures = {};      // key -> 已加载贴图（供 PlanetSystem 共享，避免重复占显存）
    this.simT = 0;
    this.glowPos = new Vector3();
  }

  /** 共享给 PlanetSystem 的全球贴图（没有则 null） */
  texOf(key) { return this.textures[key] ?? null; }

  async init() {
    const loader = new TextureLoader();
    const load = (p) => (p ? loader.loadAsync(p).catch((e) => {
      console.warn('SOLAR_TEX missing ' + p + ' :: ' + (e?.message || e));
      return null;
    }) : Promise.resolve(null));

    for (const b of SOLAR_BODIES) {
      if (b.key === 'earth' || b.key === 'moon') continue;   // 始终由精细地形 PlanetSystem 渲染
      const tex = await load(b.texture);
      if (tex) {
        tex.colorSpace = SRGBColorSpace;
        tex.anisotropy = 8;
      }
      this.textures[b.key] = tex;
      const isSun = b.key === 'sun';
      let mat, uCenter = null, uSun = null;
      if (isSun) {
        mat = new MeshBasicMaterial({ map: tex ?? null, color: 0xffffff, toneMapped: false });
        mat.depthTest = false;
        mat.depthWrite = false;
        if (!tex) mat.color.setHex(0xffdd88);
      } else {
        const m = makePlanetMaterial(tex, b.mapColor, atmoForSolar(b));
        mat = m.mat; uCenter = m.uCenter; uSun = m.uSun;
      }

      const pivot = new Group();
      pivot.rotation.z = (b.tilt_deg ?? 0) * DEG;
      const far = new Mesh(this.geo, mat);
      const near = new Mesh(this.geo, mat);
      far.frustumCulled = false;
      near.frustumCulled = false;
      far.visible = false;
      near.visible = false;
      pivot.add(far, near);
      this.group.add(pivot);

      const item = { b, pivot, far, near, mat, uCenter, uSun, isSun, rings: null, glow: null };
      this.items.push(item);

      if (b.ring) {
        const ringTex = await load(b.ring.texture);
        if (ringTex) ringTex.colorSpace = SRGBColorSpace;
        const inner = b.ring.innerR, outer = b.ring.outerR;
        // 把星环切成 24 个楔形块：每帧按"比星球中心更近/更远"排序，
        // 所有视角下都能正确区分环在星球前 / 星球后（两块半环在斜视角会出错）
        const WEDGES = 24;
        item.rings = [];
        item.ringC = (inner + outer) * 0.5;
        for (let i = 0; i < WEDGES; i++) {
          const theta = (i / WEDGES) * TAU;
          const m = makeRingWedge(inner, outer, theta, TAU / WEDGES, ringTex, b.ring.color ?? 0xcdbb9a);
          pivot.add(m);
          item.rings.push({ mesh: m, theta: theta + TAU / WEDGES * 0.5 });
        }
      }

      if (isSun) {
        // 两层光晕：近处耀眼、远处仍是一个亮星
        const glowTex = createGlowTexture();
        item.glow = [];
        for (const [k, op] of [[5.2, 0.85], [11.0, 0.28]]) {
          const gm = new MeshBasicMaterial({
            map: glowTex, transparent: true, opacity: op,
            blending: AdditiveBlending, depthTest: false, depthWrite: false,
            side: DoubleSide, toneMapped: false, fog: false,
          });
          const g = new Mesh(new PlaneGeometry(1, 1), gm);
          g.frustumCulled = false;
          g.userData.k = k;
          g.userData.op = op;
          this.group.add(g);
          item.glow.push(g);
        }
      }
    }
    console.log('SOLAR_BODIES_READY ' + this.items.map((i) => i.b.key).join(','));
  }

  /**
   * @param {Vector3} camWorld 相机 f64 世界坐标
   * @param {number} simT 模拟时间（秒，受时间倍率影响 → 行星自转可见）
   * @param {number[]} up 当地竖直（用于太阳光晕的地平线遮挡）
   * @param {number} alt 当地高度（米，仅低空时做遮挡）
   */
  update(camWorld, simT = 0, up = null, alt = Infinity) {
    this.simT = simT;
    const cam = camWorld;
    // 相机系下的太阳方向（太阳在地球相对坐标中的位置 = SUN_DIR × 1 AU）
    const sunPos = SOLAR_BY_KEY.sun.orbitPos_m;
    TMP_A.set((sunPos[0] - cam.ax) - cam.x, (sunPos[1] - cam.ay) - cam.y, (sunPos[2] - cam.az) - cam.z);
    if (TMP_A.lengthSq() < 1) TMP_A.set(1, 0, 0);
    TMP_A.normalize();
    const sunDirCam = TMP_A;
    // 低空时：太阳沉到地平线以下 → 光晕渐隐（球体本身会被行星/地形挡住）
    let sunGlowFade = 1;
    if (up && Number.isFinite(alt)) {
      const sinEl = sunDirCam.x * up[0] + sunDirCam.y * up[1] + sunDirCam.z * up[2];
      const t = Math.max(0, Math.min(1, (sinEl + 0.02) / 0.06));
      sunGlowFade = (alt < 5e6) ? t : 1;
    }

    const ordered = [];
    for (const it of this.items) {
      const b = it.b;
      const rel = TMP_B.set(
        (b.orbitPos_m[0] - cam.ax) - cam.x, (b.orbitPos_m[1] - cam.ay) - cam.y, (b.orbitPos_m[2] - cam.az) - cam.z,
      );
      const d = Math.max(1, rel.length());
      const R = b.radius_m;
      const switchD = Math.max(NEAR_SWITCH_m, R * 6);
      const useNear = d < switchD;
      const drawR = useNear ? R : R * (FAR_D_m / d);

      if (useNear) {
        it.pivot.position.copy(rel);
      } else {
        it.pivot.position.copy(rel).multiplyScalar(FAR_D_m / d);
      }
      it.far.visible = !useNear;
      it.near.visible = useNear;
      it.far.scale.setScalar(drawR);
      it.near.scale.setScalar(drawR);

      // 真实自转周期（负值 = 逆行）
      const spin = (simT / b.rotation_s) * TAU;
      it.far.rotation.y = spin;
      it.near.rotation.y = spin;

      if (it.uCenter) it.uCenter.value.copy(it.pivot.position);
      if (it.uSun) it.uSun.value.copy(sunDirCam);

      if (it.rings) {
        for (const r of it.rings) r.mesh.scale.setScalar(drawR);
      }
      if (it.glow) {
        for (const g of it.glow) {
          g.position.copy(it.pivot.position);
          g.quaternion.copy(this.camera.quaternion);
          g.scale.setScalar(drawR * g.userData.k);
          g.material.opacity = (g.userData.op ?? 0.8) * sunGlowFade;
          g.visible = sunGlowFade > 0.01;
        }
      }
      ordered.push({ it, d });
    }

    // 按距离从远到近分配 renderOrder：后面的（更近的）天体覆盖前面的
    ordered.sort((a, b) => b.d - a.d);
    let order = -1900;
    for (const { it, d } of ordered) {
      it.far.renderOrder = order;
      it.near.renderOrder = order;
      if (it.glow) for (const g of it.glow) g.renderOrder = order + 1;
      if (it.rings) {
        it.pivot.updateWorldMatrix(true, true);
        for (const r of it.rings) {
          // 楔形块中点变换到相机系：比星球中心更近的块画在星球之后（遮住星球）
          TMP_B.set(Math.cos(r.theta) * it.ringC, Math.sin(r.theta) * it.ringC, 0)
            .applyMatrix4(r.mesh.matrixWorld);
          const isNearWedge = TMP_B.length() < d;
          r.mesh.renderOrder = isNearWedge ? order + 1 : order - 1;
        }
      }
      order += 4;
    }
  }
}
