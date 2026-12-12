// 行星渲染系统：cube-sphere 六叉树 LOD 流式（Worker 生成高度场）+ 相机相对渲染 + 大气单次散射
import {
  Group, Mesh, BufferGeometry, BufferAttribute, MeshStandardMaterial, MeshBasicMaterial, DoubleSide, FrontSide,
  SphereGeometry, MeshBasicNodeMaterial, BackSide, AdditiveBlending, Vector3,
  TextureLoader, RepeatWrapping, ClampToEdgeWrapping, SRGBColorSpace,
} from 'three';
import {
  Fn, vec3, vec2, vec4, float, uniform, normalize, dot, max, min, exp, length, clamp, smoothstep,
  positionWorld, mix, equirectUV, oneMinus, fwidth, normalMap, modelWorldMatrix,
} from 'three/tsl';
import { selectChunks } from '../../shared/planet/lod.js';
import { chunkKey } from '../../shared/planet/cubesphere.js';
import { SUN_DIR } from '../../shared/planet/constants.js';
import { CONFIG } from '../../shared/config.js';
import { MeshStandardNodeMaterial, LightsNode } from 'three/webgpu';
import { texture, uv, attribute } from 'three/tsl';
import { makeCraterTexture } from './proceduralTexture.js';
import { createClouds, loadCloudTexture } from './clouds.js';

// 全局贴图缓存：同一张图（全球图 / 4K 细节 / 法线）只加载一次，多星球共享 → 省内存
const SHARED_TEX = new Map();
const sharedTexLoader = new TextureLoader();
function loadSharedTexture(url) {
  if (!SHARED_TEX.has(url)) {
    SHARED_TEX.set(url, sharedTexLoader.loadAsync(url).catch((e) => {
      console.warn('PLANET_TEX missing ' + url + ' :: ' + (e?.message || e));
      return null;
    }));
  }
  return SHARED_TEX.get(url);
}

// CDLOD 几何渐变：顶点按"到相机距离"从自身高度渐变到父级插值高度。
// 相机相对渲染下相机恒在原点，modelWorldMatrix 变换后的长度即视距。
// 层级切换瞬间子块表面已完全等于父块表面 → 无跳动；层级边界高度连续 → 无台阶。
function attachMorph(mat) {
  const pos = attribute('position', 'vec3');
  const dist = length(modelWorldMatrix.mul(vec4(pos, 1.0)).xyz);
  const range = attribute('morphRange', 'vec2');
  const m = smoothstep(range.x, range.y, dist);
  mat.positionNode = mix(pos, attribute('morphPos', 'vec3'), m);
}

function buildAtmosphere({ R, A, sunDir }) {  const RT = R + A.top_m;
  const uCam = uniform(new Vector3(0, R, 0));
  const uSun = uniform(new Vector3(...sunDir));
  // 大常量走 uniform（避免 TSL 常量打包精度问题）
  const uRt2 = uniform(RT * RT);
  const uRp2 = uniform(R * R);

  const colorNode = Fn(() => {
    const rd = normalize(positionWorld);
    const ro = uCam;

    // 与大气壳/地表求交
    const b = dot(ro, rd);
    const cA = dot(ro, ro).sub(uRt2);
    const discA = b.mul(b).sub(cA);
    const sqrtA = max(discA, 0.0).sqrt();
    const tExit = b.negate().add(sqrtA);        // 离开大气壳
    const tEnter = b.negate().sub(sqrtA);       // 进入大气壳
    const cG = dot(ro, ro).sub(uRp2);
    const discG = b.mul(b).sub(cG);
    const tGround = b.negate().sub(max(discG, 0.0).sqrt());
    const hitGround = discG.greaterThan(0.0).and(tGround.greaterThan(0.0));
    // 只在大气壳内部积分：相机远离星球时，若从 0 开始采样，
    // 16 个采样点会全部落在真空里（星球越远雾越淡的错误就是这个）。
    const tStart = max(tEnter, 0.0);
    const tFar = hitGround.select(tGround.min(tExit), tExit);
    const tEnd = max(tFar.sub(tStart), 0.0);
    const steps = 20;
    const ds = tEnd.div(steps);

    const cosT = dot(rd, uSun);
    const phaseR = cosT.mul(cosT).mul(3.0).add(3.0).mul(1.0 / (16 * Math.PI));
    const g = A.mieG;
    const phaseM = float(1 / (4 * Math.PI))
      .mul((1 - g * g))
      .div(max(float(1).add(g * g).sub(float(2 * g).mul(cosT)), 0.001).pow(1.5));

    let acc = vec3(0, 0, 0);
    let odR = float(0);
    let odM = float(0);
    for (let i = 0; i < steps; i++) {
      const t = tStart.add(ds.mul(i + 0.5));
      const p = ro.add(rd.mul(t));
      const h = max(length(p).sub(R), 0.0);
      const rhoR = exp(h.div(-A.hR_m));
      const rhoM = exp(h.div(-A.hM_m));
      // 相机 → 采样点 透过率
      const trR = exp(odR.mul(-A.betaR[0]).sub(odM.mul(A.betaM)));
      const trG = exp(odR.mul(-A.betaR[1]).sub(odM.mul(A.betaM)));
      const trB = exp(odR.mul(-A.betaR[2]).sub(odM.mul(A.betaM)));
      // 采样点 → 太阳（垂直近似 + 阴影）
      const sunTauR = rhoR.mul(A.hR_m);
      const sunTauM = rhoM.mul(A.hM_m);
      const sunR = exp(sunTauR.mul(-A.betaR[0]).sub(sunTauM.mul(1.1 * A.betaM)));
      const sunG = exp(sunTauR.mul(-A.betaR[1]).sub(sunTauM.mul(1.1 * A.betaM)));
      const sunB = exp(sunTauR.mul(-A.betaR[2]).sub(sunTauM.mul(1.1 * A.betaM)));
      // 行星阴影：用平滑过渡代替硬切，晨昏线附近形成柔和的分层
      const dotSun = dot(normalize(p), uSun);
      const shadow = smoothstep(-0.18, 0.24, dotSun);

      const wr = rhoR.mul(A.betaR[0]).mul(phaseR).add(rhoM.mul(1.1 * A.betaM).mul(phaseM));
      const wg = rhoR.mul(A.betaR[1]).mul(phaseR).add(rhoM.mul(1.1 * A.betaM).mul(phaseM));
      const wb = rhoR.mul(A.betaR[2]).mul(phaseR).add(rhoM.mul(1.1 * A.betaM).mul(phaseM));

      acc = acc.add(vec3(wr.mul(trR).mul(sunR), wg.mul(trG).mul(sunG), wb.mul(trB).mul(sunB)).mul(ds).mul(shadow));

      odR = odR.add(rhoR.mul(ds));
      odM = odM.add(rhoM.mul(ds));
    }
    // 命中地表的射线不在这里叠加（天穹是半径 200 km 的球，靠深度测试只覆盖远处，
    // 一旦对地表方向也加色，就会在地面上出现一个"200 km 圆"的硬边）。
    // 地表方向的蓝色空气透视完全由地形材质负责（见下面的 hazeN）。
    return hitGround.select(vec3(0, 0, 0), acc.mul(A.sunIntensity * 0.22));
  })();

  // 天穹材质：几何体只负责铺满屏幕，颜色完全由 shader 的解析求交决定。
  // 与 Unreal Sky Atmosphere / Hillaire 方案同一思路：不做"以行星为中心、
  // 随高度缩放的壳"，否则相机穿过壳边界时必然出现跳变。
  const mat = new MeshBasicNodeMaterial({
    side: BackSide,
    transparent: true,
    blending: AdditiveBlending,
    depthWrite: false,
    // 开深度测试：天穹放在 200 km 半径处，
    // 比它近的地形/飞船会把大气正确遮挡（不会把飞船糊白），
    // 比它远的远景则叠加空气透视（地平线蓝带、从太空看地球的蓝色薄雾）。
    depthTest: true,
  });
  mat.colorNode = colorNode;
  mat.fog = false;

  // 天穹半径：200 km。既能让近处地形/飞船正确遮挡大气，
  // 又能在高空俯瞰时叠加空气透视（比 150 km 壳更厚，视觉上"大气感"更明显）。
  const DOME_R = 200e3;
  const mesh = new Mesh(new SphereGeometry(DOME_R, 48, 24), mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = 1;       // 在太阳之后：地平线处大气会遮住太阳
  mesh.name = 'atmosphere';
  return { mesh, uCam, uSun };
}

export class PlanetSystem {
  constructor({ scene, renderer, camera, profile, key, lights = null }) {
    this.scene = scene;
    this.renderer = renderer;
    this.camera = camera;
    // 行星允许吃哪几盏灯（舰载补光不在其中：补光只给飞船打光，不许照亮星球）
    this.lights = lights;
    this.profile = profile;
    this.key = key;
    this.R = profile.radius_m;
    this.center = profile.orbitPos_m ?? [0, 0, 0];
    this.airless = (profile.atmo?.top_m ?? 0) <= 0;
    this.RT = this.R + (profile.atmo?.top_m ?? 0);
    this.root = new Group();
    this.root.name = 'planetRoot_' + key;
    scene.add(this.root);

    this.material = new MeshStandardMaterial({ vertexColors: true, roughness: 0.95, metalness: 0, side: DoubleSide });
    this.material.color.setScalar(1.25); // 贴图整体偏暗，提亮以保留细节
    this.cache = new Map();        // key -> Mesh
    this.pending = new Map();      // key -> true
    this.inQueue = [];             // worker 已完成、待主线程建几何的区块（分摊到多帧）
    this.selection = new Set();    // 当前帧需要的 key
    this.baseKeys = new Set();     // 常驻基础覆盖层（低级粗区块，内缩）
    this.workers = [];
    this.nextWorker = 0;
    this.lastSelectAt = 0;
    this.frameCount = 0;
    this.chunkCount = 0;
    this.maxLevel = 0;
    this.stats = { requested: 0, built: 0, evicted: 0 };
    // 巡检用：LOD 选择 / 主线程建区块的单帧最大耗时（毫秒）
    this.perfSelMax = 0;
    this.perfDrainMax = 0;
    this.atmo = buildAtmosphere({ R: this.R, A: profile.atmo, sunDir: SUN_DIR });
    this.planetName = key;
    // 无大气天体（月球等）：不加天穹，天空直接是星空
    if (!this.airless) this.root.add(this.atmo.mesh);

    // 性能/内存：每颗天体可覆盖 LOD 参数（远景天体基础层更粗、区块上限更小）
    this.lodCfg = { ...CONFIG.planetLod, ...(profile.lod ?? {}) };
    this.started = false;      // 区块流式是否已启动（远离时挂起）
    this.starting = false;
    this.texLoaded = false;
    this.texPromise = null;
    this.cloudsDone = false;
  }

  async init(workerCount = 3) {
    // 贴图只加载一次（与 SolarView 共享时直接用 profile.textures.globalTexture）
    if (!this.texLoaded) {
      if (!this.texPromise) this.texPromise = this.loadTextures();
      await this.texPromise;
      this.texLoaded = true;
    }
    // 云层只在 profile 声明了 clouds 的天体上创建一次（地球）
    const cc = this.profile.clouds;
    if (cc && !this.cloudsDone && !location.search.includes('nocloud')) {
      this.cloudsDone = true;
      try {
        const tex = await loadCloudTexture(cc.texture);
        this.clouds = createClouds({ R: this.R, cfg: cc, tex, sunU: this.atmo.uSun });
        // 云层和地表吃同一组灯：舰载补光同样不照云
        if (this.lights && this.clouds.mat) this.clouds.mat.lightsNode = new LightsNode().setLights(this.lights);
        this.root.add(this.clouds.mesh);
        console.log('PLANET_CLOUDS loaded ' + (tex.image?.width ?? '?') + 'x' + (tex.image?.height ?? '?'));
      } catch (e) {
        console.warn('PLANET_CLOUDS missing ' + (e?.message || e));
      }
    }
    if (this.started || this.starting) return;
    this.starting = true;
    for (let i = 0; i < workerCount; i++) {
      const w = new Worker(new URL('./terrainWorker.js', import.meta.url), { type: 'module' });
      w.onmessage = (e) => this._onChunk(e.data);
      w.onerror = (e) => console.error('terrainWorker error', e?.message || e);
      this.workers.push(w);
    }
    // 常驻基础覆盖层：所有面的低级粗区块，内缩后长期可见，保证 LOD 缺口不会露出天空
    const bl = this.lodCfg.baseLevel ?? 2;
    const n = 2 ** bl;
    for (let f = 0; f < 6; f++) {
      for (let iy = 0; iy < n; iy++) {
        for (let ix = 0; ix < n; ix++) {
          const key = chunkKey(f, bl, ix, iy);
          this.baseKeys.add(key);
          this._request({ key, face: f, level: bl, ix, iy });
        }
      }
    }
    this.root.visible = true;
    this.started = true;
    this.starting = false;
  }

  /** 靠近时按需启动（幂等） */
  ensureInit(workerCount = 1) {
    if (this.started || this.starting) return;
    this.init(workerCount).catch((e) => console.warn('PLANET_INIT_FAIL ' + this.key + ' :: ' + (e?.message || e)));
  }

  /** 远离时挂起：终止 worker、释放区块几何、隐藏根节点（贴图保留，便于再次靠近） */
  suspend() {
    if (!this.started) return;
    for (const w of this.workers) w.terminate();
    this.workers = [];
    for (const mesh of this.cache.values()) {
      mesh.geometry.dispose();
      this.root.remove(mesh);
    }
    this.cache.clear();
    this.pending.clear();
    this.inQueue.length = 0;
    this.baseKeys.clear();
    this.selection.clear();
    this._sel = null;
    this.root.visible = false;
    this.started = false;
  }

  /** 加载全球地图 + 无缝细节 + 法线（路径来自 profile；无贴图的天体直接用顶点色） */
  async loadTextures() {
    const cfg = this.profile.textures;
    if (!cfg) {
      // 无贴图的天体（月球等）：用节点材质 + 顶点色，保证与地球走同一条光照路径
      const mat = new MeshStandardNodeMaterial({ roughness: 0.95, metalness: 0, side: DoubleSide });
      mat.colorNode = attribute('color', 'vec3');
      attachMorph(mat);
      this.material = mat;
      console.log('PLANET_TEX none (vertex color only)');
      return;
    }
    // --- 贴图来源（可只有法线图：月球等无颜色贴图的天体）
    let [global, diff, nor] = await Promise.all([
      cfg.globalTexture ? Promise.resolve(cfg.globalTexture)
        : (cfg.global ? loadSharedTexture(cfg.global) : Promise.resolve(null)),
      cfg.detail ? loadSharedTexture(cfg.detail) : Promise.resolve(null),
      cfg.normal ? loadSharedTexture(cfg.normal) : Promise.resolve(null),
    ]);
    // 程序化细节贴图：实拍月面图在近景会糊，用生成的撞击坑补高频起伏
    if (cfg.procedural === 'craters') {
      diff = makeCraterTexture(1024);
      console.log('PLANET_TEX procedural craters');
    }
    if (!diff && !global && !nor) { console.warn('PLANET_TEX 无可用贴图，使用顶点色'); return; }

    // 各向异性拉满：掠射角（贴地平线看）下尽量保留纹理，减少闪烁
    const maxAniso = Math.min(16, this.renderer?.capabilities?.getMaxAnisotropy?.() ?? 8);
    if (diff) {
      diff.colorSpace = SRGBColorSpace;
      diff.wrapS = diff.wrapT = RepeatWrapping;
      diff.anisotropy = maxAniso;
    }
    if (global) {
      global.colorSpace = SRGBColorSpace;
      global.wrapS = RepeatWrapping;
      global.wrapT = ClampToEdgeWrapping;
      global.anisotropy = maxAniso;
    }
    if (nor) {
      nor.wrapS = nor.wrapT = RepeatWrapping;
      nor.anisotropy = maxAniso;
    }
    // 双图层材质：全球 8K 提供大陆/海洋色相，4K 细节提供近地高频亮度
    const mat = new MeshStandardNodeMaterial({ roughness: 0.92, metalness: 0, side: DoubleSide });
    // 只让恒星/半球/环境光参与行星着色：舰载补光（cameraFill）不照星球
    if (this.lights) mat.lightsNode = new LightsNode().setLights(this.lights);
    // 行星中心在"相机相对坐标"中的位置（= -cam），每帧更新；用于逐像素等距圆柱采样
    this.uCenter = uniform(new Vector3(1e12, 1e12, 1e12));
    const duv = uv();
    // 屏幕空间 UV 足迹：平铺细节贴图在远距离/掠射角会被严重缩小，
    // 采样混叠成来回闪的条带。按足迹把细节淡出到宏观贴图（全球图是逐像素采样，稳定）。
    const footprint = length(fwidth(duv));
    const detailFade = smoothstep(0.015, 0.35, footprint);
    const detail = diff ? texture(diff, duv) : null;
    const lum = detail
      ? mix(detail.r.mul(0.299).add(detail.g.mul(0.587)).add(detail.b.mul(0.114)), float(1), detailFade)
      : float(1);
    const tint = attribute('color', 'vec3');
    const w = cfg.tintWeight ?? 0.3;
    const tintSoft = tint.mul(w).add(1 - w);
    let albedo;
    let ocean = float(0);
    // 球面方向（相机相对坐标 → 以行星中心为原点），所有"按经纬"的效果共用
    const dirW = normalize(positionWorld.sub(this.uCenter));
    if (global) {
      // 逐像素采样全球贴图：低 LOD 顶点稀疏时，顶点插值的 uvG 会把大陆糊成斑块；
      // 改为按方向实时求等距圆柱 UV，任何高度都保持海岸线清晰。
      // 注意 z 取反：本工程 y=北、z=经度正方向，直接 atan2(z,x) 会得到左右镜像的地球。
      const dir = dirW;
      const uvG = equirectUV(vec3(dir.x, dir.y, dir.z.mul(-1))).add(vec2(cfg.globalUOffset ?? 0, 0));
      const macro = texture(global, uvG);
      albedo = macro.rgb.mul(lum.mul(cfg.detailContrast ?? 0.85).add(cfg.detailBase ?? 0.45)).mul(tintSoft);
      // 海洋遮罩：蓝色明显强于红/绿 → 降低粗糙度，形成太阳镜面反光
      ocean = clamp(macro.b.sub(max(macro.r, macro.g)).mul(6.0), 0.0, 1.0);
    } else {
      // 无全球图的天体（月球等）：远处淡出到顶点色，避免细节贴图缩小时闪烁
      albedo = detail ? mix(detail.rgb, tint, detailFade).mul(tintSoft) : tint;
    }
    mat.roughnessNode = mix(float(0.92), float(0.2), ocean);
    mat.metalnessNode = ocean.mul(0.05);
    // --- 空气透视：无大气天体（月球）跳过
    let surf;
    if (this.airless) {
      surf = albedo;
    } else {
      const camU = this.atmo.uCam;
      const distN = length(positionWorld);
      const rdN = normalize(positionWorld);
      const bN = dot(camU, rdN);
      const discAN = bN.mul(bN).sub(dot(camU, camU).sub(this.RT * this.RT));
      const tEnterN = max(bN.negate().sub(max(discAN, 0.0).sqrt()), 0.0);
      const airPathN = max(distN.sub(tEnterN), 0.0);          // 大气层内的光程
      const hgtN = max(length(positionWorld.add(camU)).sub(this.R), 0.0);
      // 指数消光：掠射角光程极长 → 接近全雾；天顶方向几乎无雾。
      // 用 1-exp(-tau) 保证早地平线处平滑过渡到大气辉光，不会出现硬边。
      const tauN = airPathN.mul(exp(hgtN.div(-8000.0))).mul(3.6e-7);
      const hazeN = min(oneMinus(exp(tauN.negate())), 0.85);
      surf = mix(albedo, vec3(0.44, 0.60, 0.90), hazeN);
    }
    // 夜面压暗：背对恒星的一侧只留一点点自发光级别的基础亮度，不是纯黑。
    // 把向阳系数乘进反照率，半球光/环境光/镜头补光的漫反射会一起衰减（云层单独算）。
    // uNight 由主循环按高度控制：轨道上=1 按恒星方向压到很低，贴地时淡出，
    // 免得夜间地表一片漆黑没有参照。
    // NIGHT_FLOOR：夜面残留反照率比例（0=全黑，0.15 约等于"白天亮度的 15%"）
    const NIGHT_FLOOR = 0.15;
    this.uNight = uniform(0);
    const sunDot = dot(normalize(positionWorld.sub(this.uCenter)), this.atmo.uSun);
    const dayMask = smoothstep(-0.02, 0.24, sunDot).mul(1 - NIGHT_FLOOR).add(NIGHT_FLOOR);
    mat.colorNode = surf.mul(mix(float(1), dayMask, this.uNight));
    if (nor) {
      // 法线扰动同样按足迹淡出：远距离/掠射角不参与高频光照，消除"亮暗条带闪"
      const ns = float(cfg.normalScale ?? 0.8).mul(oneMinus(detailFade));
      mat.normalNode = normalMap(texture(nor, duv), vec2(ns, ns));
    }
    attachMorph(mat);
    this.material = mat;
    console.log('PLANET_TEX loaded ' + JSON.stringify({
      global: global ? global.image?.width + 'x' + global.image?.height : 'none',
      detail: diff ? diff.image?.width + 'x' + diff.image?.height : 'none',
      normal: nor ? nor.image?.width + 'x' + nor.image?.height : 'none',
      tilesPerFace: cfg.tilesPerFace,
    }));
  }

  _request(chunk) {
    if (this.pending.has(chunk.key)) return;
    this.pending.set(chunk.key, true);
    const w = this.workers[this.nextWorker++ % this.workers.length];
    this.stats.requested++;
    w.postMessage({
      id: chunk.key, key: chunk.key, face: chunk.face, level: chunk.level,
      ix: chunk.ix, iy: chunk.iy,
      grid: this.baseKeys.has(chunk.key) ? (this.lodCfg.baseGrid ?? 64) : this.lodCfg.grid,
      uvTiles: this.profile.textures?.tilesPerFace ?? 2048,
      uvOffsetU: this.profile.textures?.globalUOffset ?? 0,
      planet: this.planetName ?? 'earth',
      // 基础层内缩量（沿用旧版公式：保持地球原来的地表观感与流式表现）
      baseDrop: this.baseKeys.has(chunk.key)
        ? Math.max(60, this.R * 1.4e-4) : 0,
    });
  }

  _onChunk(data) {
    this.inQueue.push(data);
  }

  /** 主线程建区块（受每帧时间预算限制，避免集中到一帧造成 50ms 级卡顿） */
  _buildChunk(data) {
    this.pending.delete(data.key);
    const geo = new BufferGeometry();
    geo.setAttribute('position', new BufferAttribute(data.positions, 3));
    geo.setAttribute('normal', new BufferAttribute(data.normals, 3));
    if (data.uvs) geo.setAttribute('uv', new BufferAttribute(data.uvs, 2));
    if (data.uvGs) geo.setAttribute('uvG', new BufferAttribute(data.uvGs, 2));
    if (data.morphPos) geo.setAttribute('morphPos', new BufferAttribute(data.morphPos, 3));
    if (data.morphRange) geo.setAttribute('morphRange', new BufferAttribute(data.morphRange, 2));
    geo.setAttribute('color', new BufferAttribute(data.colors, 3));
    geo.setIndex(new BufferAttribute(data.indices, 1));
    geo.computeBoundingSphere();
    const mesh = new Mesh(geo, this.material);
    mesh.matrixAutoUpdate = true;
    mesh.userData.origin = data.origin;
    mesh.userData.minH = data.minH;
    mesh.userData.maxH = data.maxH;
    // 记录四叉树信息，便于新块出现时立即隐藏被它覆盖的旧父块
    mesh.userData.face = data.face;
    mesh.userData.level = data.level;
    mesh.userData.ix = data.ix;
    mesh.userData.iy = data.iy;
    mesh.visible = false; // 等 update() 定位/选中后再显示
    mesh.frustumCulled = true;
    this.cache.set(data.key, mesh);
    this.stats.built++;
    this.root.add(mesh);
  }

  /** 每帧最多花约 ms 毫秒（且不超过 cap 个）建区块 */
  _drainQueue(ms, cap) {
    let n = 0;
    const deadline = performance.now() + ms;
    while (this.inQueue.length && n < cap && performance.now() < deadline) {
      this._buildChunk(this.inQueue.shift());
      n++;
    }
  }

  _evict(selected) {
    for (const [key, mesh] of this.cache) {
      if (selected.has(key) || this.baseKeys.has(key)) continue;
      mesh.geometry.dispose();
      this.root.remove(mesh);
      this.cache.delete(key);
      this.stats.evicted++;
    }
  }

  /** 每帧：LOD 选择 + 流式请求 + 相机相对定位 */
  update(camWorldPos, camForward) {
    if (!this.started || !this.workers.length) { this.root.visible = false; return; }
    this.root.visible = true;
    // 主线程建区块限时（接近段/传送后 worker 会集中返回，分摊到多帧）
    const tDrain = performance.now();
    this._drainQueue(this.lodCfg.chunkBuildMsPerFrame ?? 3.5, 10);
    this.perfDrainMax = Math.max(this.perfDrainMax, performance.now() - tDrain);
    // 相机相对渲染：本星球局部坐标 = 世界 - 星球中心 - 相机
    // cam=渲染相机帧（anchor+小偏移）：先减行星中心（精确），再加相机小偏移
    const cam = [
      (camWorldPos.ax - this.center[0]) + camWorldPos.x,
      (camWorldPos.ay - this.center[1]) + camWorldPos.y,
      (camWorldPos.az - this.center[2]) + camWorldPos.z,
    ];
    // LOD 选择限频（约 8 次/秒）：每帧重选会在缩放/移动时触发大量区块增删 → 卡顿
    const nowSel = performance.now();
    let sel = this._sel;
    if (!sel || nowSel - (this._selT ?? 0) > 120) {
      const tSel = performance.now();
      sel = selectChunks(cam, camForward, {
        maxLevel: this.lodCfg.maxLevel,
        threshold: this.lodCfg.threshold,
        maxChunks: this.lodCfg.maxChunks,
        radius: this.R,
      });
      this.perfSelMax = Math.max(this.perfSelMax, performance.now() - tSel);
      this._sel = sel;
      this._selT = nowSel;
      this.maxLevel = sel.maxLevel;
      this.selection = new Set(sel.chunks.map(c => c.key));
      this.chunkCount = sel.chunks.length;
      // 预计算每个选中区块的祖先 key 链（分组就绪/覆盖判断每帧复用，避免每帧大量字符串分配）
      this._anc = new Map();
      for (const c of sel.chunks) {
        const ks = [];
        for (let l = c.level - 1; l >= 0; l--) {
          const d = c.level - l;
          ks.push(chunkKey(c.face, l, c.ix >> d, c.iy >> d));
        }
        this._anc.set(c.key, ks);
      }
    }

    // 请求缺失区块（限频选择后配额可小一些，避免单帧生成过多区块造成卡顿）
    let budget = this.lodCfg.chunkBudgetPerFrame ?? 48;
    const missing = sel.chunks
      .filter(c => !this.cache.has(c.key) && !this.pending.has(c.key))
      .sort((a, b) => (a.dist ?? 0) - (b.dist ?? 0));
    for (const c of missing) {
      if (budget-- <= 0) break;
      this._request(c);
    }

    // 定位（相机相对）：所有缓存区块都要更新位置，否则过渡期保留的旧区块会随相机漂移
    for (const mesh of this.cache.values()) {
      const o = mesh.userData.origin;
      mesh.position.set(o[0] - cam[0], o[1] - cam[1], o[2] - cam[2]);
    }

    const now = performance.now();
    const staleMs = this.lodCfg.staleKeep_ms ?? 1200;
    // 四叉树分组就绪：新细节块必须等"父级区域下所有选中块都建好"才整组显现，
    // 与旧父块同帧交接 → 既不重叠（z-fighting 闪烁）也不留洞。
    const total = new Map();    // 祖先 key -> 其下选中叶子数
    const ready = new Map();    // 祖先 key -> 其中已建好的数量
    const visUnder = new Map(); // 祖先 key -> 其中已可见的数量
    const anc = this._anc ?? new Map();
    for (const c of sel.chunks) {
      const has = this.cache.has(c.key);
      for (const ak of anc.get(c.key) ?? []) {
        total.set(ak, (total.get(ak) ?? 0) + 1);
        if (has) ready.set(ak, (ready.get(ak) ?? 0) + 1);
      }
    }
    // 新显现区块限量：已经可见的不变；本帧只让少量新块首次渲染（GPU 上传分摊到多帧）
    let revealBudget = this.lodCfg.chunkRevealPerFrame ?? 24;
    const visSel = new Set();
    for (const c of sel.chunks) {
      const mesh = this.cache.get(c.key);
      if (!mesh) continue;
      if (!mesh.visible) {
        const pk = c.level > 0 ? chunkKey(c.face, c.level - 1, c.ix >> 1, c.iy >> 1) : null;
        const groupReady = !pk || (ready.get(pk) ?? 0) === (total.get(pk) ?? 0);
        if (!groupReady || revealBudget <= 0) continue;
        revealBudget--;
        mesh.visible = true;
      }
      if (mesh.visible) {
        visSel.add(c.key);
        for (const ak of anc.get(c.key) ?? []) visUnder.set(ak, (visUnder.get(ak) ?? 0) + 1);
      }
      mesh.userData.keepUntil = now + staleMs; // 过渡期：被替换后仍保留，填补 LOD 缺口
    }
    // 隐藏被新块覆盖的旧块（基础覆盖层除外）：
    // 1) 祖先块：其下所有选中叶子都已可见 → 整组交接完成，隐藏它
    // 2) 后代块：某个已可见的选中祖先覆盖了它 → 隐藏（远离时粗块接手）
    for (const [key, mesh] of this.cache) {
      if (this.baseKeys.has(key) || !mesh.visible || this.selection.has(key)) continue;
      const t = total.get(key) ?? 0;
      if (t > 0 && (visUnder.get(key) ?? 0) === t) { mesh.visible = false; continue; }
      const ud = mesh.userData;
      for (let l = ud.level - 1; l >= 0; l--) {
        const d = ud.level - l;
        if (visSel.has(chunkKey(ud.face, l, ud.ix >> d, ud.iy >> d))) { mesh.visible = false; break; }
      }
    }
    // 基础覆盖层只作为"兜底"：细节区块齐了（无缺失/无排队/未截断）就整体隐藏，
    // 避免粗基础层与细节层在同片地表上重叠 z-fighting（贴地时来回闪的根源之一）。
    let baseNeeded = this.pending.size > 0 || this.inQueue.length > 0
      || sel.chunks.length >= (this.lodCfg.maxChunks ?? 880);
    if (!baseNeeded) {
      for (const c of sel.chunks) {
        // 基础层区块被选中时由下方强制可见（它就是该区域的兜底覆盖），不算缺口
        if (this.baseKeys.has(c.key)) continue;
        const m = this.cache.get(c.key);
        if (!m || !m.visible) { baseNeeded = true; break; }
      }
    }
    for (const key of this.baseKeys) {
      const mesh = this.cache.get(key);
      if (!mesh) continue;
      if (this.selection.has(key)) {
        // 该粗块同时是当前选中块：恒可见，不能随兜底层开关，
        // 否则"隐藏→判定缺口→再显示"每帧自激振荡 → 地表来回闪。
        mesh.visible = true;
        mesh.userData.keepUntil = now + staleMs;
        continue;
      }
      mesh.visible = baseNeeded;
      mesh.userData.keepUntil = baseNeeded ? now + 1e9 : 0;
    }
    // 非选中区块：过渡期内继续显示，超时隐藏（避免长期叠加）
    for (const [key, mesh] of this.cache) {
      if (this.baseKeys.has(key)) continue;
      if (!this.selection.has(key) && mesh.visible && (mesh.userData.keepUntil ?? 0) <= now) {
        mesh.visible = false;
      }
    }

    // 大气天穹固定在相机原点（相机相对渲染下即世界原点），
    // 不再随高度缩放或位移：地面 → 大气层 → 太空全程用同一段解析积分，
    // 因此不存在任何高度阈值上的"咔嚓"跳变。
    // 天穹是"以相机为中心的 200 km 壳"（BackSide 铺满屏幕），颜色由 shader
    // 对相机与星球球体解析求交算出来 —— 所以几何体必须固定在相机原点。
    if (!this.airless) this.atmo.mesh.position.set(0, 0, 0);
    this.atmo.uCam.value.set(cam[0], cam[1], cam[2]);
    if (this.uCenter) this.uCenter.value.set(-cam[0], -cam[1], -cam[2]);

    // 云层：与地形同坐标系（相机相对），缓慢自转
    if (this.clouds) {
      this.clouds.mesh.position.set(-cam[0], -cam[1], -cam[2]);
      if (this.clouds.uCenter) this.clouds.uCenter.value.copy(this.clouds.mesh.position);
      const tNow = performance.now();
      const cdt = Math.min(0.1, (tNow - (this._cloudT ?? tNow)) / 1000);
      this._cloudT = tNow;
      this.clouds.mesh.rotation.y += cdt * (this.profile.clouds.speed_rad_s ?? 0);
    }

    if (this.cache.size > (this.lodCfg.cacheMax ?? 1400)) this._evict(this.selection);

    if (!this._dbgT || performance.now() - this._dbgT > 1000) {
      this._dbgT = performance.now();
      let vis = 0;
      for (const m of this.cache.values()) if (m.visible) vis++;
      const levels = {};
      for (const c of sel.chunks) levels[c.level] = (levels[c.level] || 0) + 1;
      console.log('PLANET_DBG ' + JSON.stringify({
        sel: sel.chunks.length, cache: this.cache.size, visible: vis, pending: this.pending.size,
        level: sel.maxLevel, levels, camAlt: Math.round(Math.hypot(cam[0], cam[1], cam[2]) - this.R),
        camFwd: camForward ? camForward.map(v => +v.toFixed(3)) : null,
        cam: cam.map(v => Math.round(v)),
        lodCfg: [this.lodCfg.maxLevel, this.lodCfg.threshold, this.lodCfg.maxChunks],
      }));
    }
  }
}
