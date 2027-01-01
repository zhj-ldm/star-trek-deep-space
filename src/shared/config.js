// 全局配置：所有可调参数集中在这里，禁止散落在业务代码中。
// 注意：ship.scaleFactor / ship.noseAxis / ship.bboxModel 由加载器在运行期写入。

export const CONFIG = {
  ship: {
    // 写死的模型路径（相对项目根目录；Electron 通过 app:// 协议读取）
    modelPath: 'assets/enterprise_ncc_1701_d.glb',
    realLength_m: 641,          // 银河级企业号 D 真实长度
    lengthTolerance_m: 2,       // A1 允许误差 ±2 m
    // 运行期由 loadShip 写入：
    bboxModel: null,            // { min:[x,y,z], max:[x,y,z] }
    bboxRaw_m: null,            // 原始单位下的尺寸
    scaleFactor: null,          // 模型单位 -> 米
    noseAxis: null,             // '+Z' | '-Z' | '+X' | '-X'（自动探测结果）
    noseAxisOverride: null,     // 配置级覆盖，用于人工修正
    noseConfidence: null,       // 探测置信度 0..1
    debugNoseAxis: false,       // 调试开关：船头 200 m 红色轴线（默认关闭，G 键切换）
    debugNoseAxisLength_m: 200,
    // 碰撞近似体：5 个代理（不使用整船凸包），单位：米，
    // 基于"居中 + 船头为 +Z + 上方为 +Y"的局部坐标系，数值由模型实测分块得到。
    colliders: [
      // 碟形主体（OBB）：z 20..321, x ±230, y 14..74
      { type: 'obb', center: [0, 44, 169.5], halfExtents: [230, 30, 150] },
      // 工程舱主体（OBB）：z -240..-60, x ±68, y -74..47
      { type: 'obb', center: [0, -13, -150], halfExtents: [68, 59, 90] },
      // 颈部 + 偏导仪（胶囊）：z 60..-80
      { type: 'capsule', a: [0, 10, 55], b: [0, -20, -70], radius: 46, orientation: 'y' },
      // 左短舱（胶囊）：x -130..-62, y -59..6, z -321..-90
      { type: 'capsule', a: [-96, -26, -116], b: [-96, -26, -286], radius: 34 },
      // 右短舱（胶囊）
      { type: 'capsule', a: [96, -26, -116], b: [96, -26, -286], radius: 34 },
    ],
  },

  collision: {
    // 舰船之间碰撞（护盾椭球互推 + 碰撞护盾亮斑）总开关：true 开启 / false 关闭（当前关闭）
    enabled: false,
  },

  camera: {
    fovDeg: 60,
    // 速度感：FOV 随速度从 fovDeg 线性扩张到 fovMaxDeg（高速时更"快"）
    fovMaxDeg: 78,
    fovSpeedRef_mps: 12000,
    // 轻微抖动（推力变化时的镜头抖动，幅度极小）
    shakeAmplitude_deg: 0.012,
    shakeSpeedGain: 0,
    near: 0.5,
    // 驾驶舱内第一人称自由视角（无人物模型）：按 U 解锁/锁定移动；解锁后 WASD 前后左右、N/M 上下、Shift 加速
    interiorMoveSpeed_mps: 1.5,
    interiorMoveFastMultiplier: 4,
    // 第一人称走路起伏：水平移动时镜头沿舱体上下的轻微浮动（振幅 m / 步频 Hz）
    interiorBobAmp_m: 0.035,
    interiorBobHz: 1.85,
    // 室内第一人称视角（坐姿眼高由舰桥模型自动归一化，见 interiorView.js）：
    // 默认竖直 FOV 比室外小（广角会把舰桥拉变形、显小），滚轮在 min~max 内平滑缩放
    interiorFovDeg: 50,
    interiorFovMinDeg: 22,
    interiorFovMaxDeg: 72,
    interiorZoomTau_s: 0.12,
    // 俯仰限幅（度，仿 Bridge Commander：不能翻到头顶正上方/脚底正下方）
    interiorPitchMin_deg: -38,
    interiorPitchMax_deg: 55,
    // 鼠标环视灵敏度（度/像素，按基准 FOV 计；拉近后按 FOV 比例自动变慢）
    interiorLookSensitivity_degPerPx: 0.22,
    // 视角平滑时间常数（秒）：0 = 完全跟手；小值只滤掉鼠标抖动
    interiorLookSmoothTau_s: 0.04,
    // reversedDepthBuffer（depth32float）下远平面可以开得很大且不损失精度：
    // 深度是"相对距离"精度（δ≈6e-8·d），与 far 无关，所以 far 直接开到 4e13：
    // 太阳系尺度（30 AU ≈ 4.5e12）内的天体全部按真实距离渲染，不需要任何压缩距离的远景层。
    far: 4e13,
    // 第三人称追尾：正后方 distance_m 米，朝向与船头一致
    // 相机贴地保护 / 距离（不设最大距离上限，仅保留最小距离防止退化）
    distance_m: 800,
    minDistance_m: 5,
    zoomExponentPerDelta: 0.0006,
    maxWheelDeltaPerEvent: 240,
    dragYawSensitivity_degPerPx: 0.35,
    dragPitchSensitivity_degPerPx: 0.28,
    // 延迟跟随视角：相机姿态以该时间常数向飞船姿态收敛（秒，越大越慢）
    followLagTau_s: 0.5,
    maxOrbitYaw_deg: null,
    minOrbitPitch_deg: null,
    maxOrbitPitch_deg: null,
  },

  // 画面/布光（look-dev）总参数：所有"剧集感"相关的调解都集中在这里，方便单项回退
  look: {
    // 主画面 HDR 管线（离屏 HalfFloat + 可选 Bloom）：开启，strength=0 时会自动旁路 Bloom 计算
    useMainPipeline: true,

    // ACES 色调映射曝光（略低于 1，给太阳高光留出肩部余量，避免亮面顶白）
    exposure: 0.95,

    // 主光（太阳方向光）：强暖白主光拉开明暗对比
    sunIntensity: 4.6,
    sunColor: 0xfff5e8,

    // 场景 hemi/ambient（行星与舰船共用）：压低补光让暗部深邃，色调用深空冷蓝
    hemiIntensity: 0.16,
    ambientIntensity: 0.10,
    hemiColor: 0x8fb8ff,
    groundColor: 0x0b1220,
    ambientColor: 0x1c2a40,

    // 从相机方向打向飞船的补光（只照舰船，不照地球）：给暗面一点可读性，又不至于像“手电筒正光”抹平立体感
    cameraFill: 0.4,
    cameraFillColor: 0xffffff,

    // 轮廓光（只照舰船）：一点冷蓝边缘光把暗面弧形从黑太空里勾出来
    rimColor: 0xbcd6ff,
    rimIntensity: 0.25,
    rimLocalOffset: [0.55, 0.55, 1.4],     // 舰体局部方向

    // IBL 环境贴图强度（只挂舰船/站点/内饰材质）：给暗面金属一点星光冷反射
    // 金属度拉满后船壳主要靠环境反射成像，强度太低会变成一片发黑的金属，故提到 1.0
    environmentIntensity: 1.0,

    // 自发光总倍率（乘模型原始 emissive 基准）：提亮窗灯与曲速格栅，形成“暗舰亮窗”
    emissiveScale: 0.25,

    // 舰体粗糙度下限：温和拆开尖锐点高光白斑，又保留金属光泽（0 = 不干预）
    minRoughness: 0.45,

    // 船壳表面材质（总开关 + 预设 + 细调；默认值 = "拉丝裸金属" 预设：金属度最高 0.7 + 中等粗糙度）
    // true = 新材质（按下面参数算）；false = 旧版船壳（金属度/高光/颜色贴图照旧，只保留上面的粗糙度下限）
    hullMatte: true,
    hullRoughPush: 0.25,       // 粗糙度往 1 推（0=保留贴图原样，1=全推成 1）
    hullRoughFlat: 0.35,       // 粗糙度抹平：贴图纹理向 0.5 收（0=保留纹理，1=全抹平）
    hullRoughFloor: 0.38,      // 粗糙度下限（仅新材质开时生效）
    hullMetalScale: 1,         // 金属度倍率：乘到材质/贴图原有金属度上
    hullMetalCap: 0.7,         // 金属度上限：0.7 = 成品金属度最高 0.7（原金属度低的部件保持原值；=1 才是无视原金属度直接拉满）
    hullSpecScale: 1,          // KHR_materials_specular 高光强度倍率（仅带该扩展的 MeshPhysicalMaterial）
    hullAlbedoScale: 1.1,      // 明度（反照率）倍率：<1 压暗，>1 提亮
    hullTint: 0xe6ebf2,        // 色调乘色（hex）

    // 表面调光开关（只压飞船 + 空间站模型表面，不影响场景灯光/行星/星空）
    surfaceDim: false,         // 开关：true = 按下面两个倍率压暗表面
    surfaceExposure: 0.7,      // 表面曝光倍率（0..1.5；同时压漫反射和高光）
    surfaceLight: 0.7,         // 表面光照强度倍率（0..1.5；压表面受光后的亮度）

    // 主画面 HDR Bloom：阈值 1.5 让普通舰面不进泛光，只有灯带/强高光轻微发光
    bloom: {
      enabled: true,
      samples: 0,            // 场景离屏目标不开 MSAA：HalfFloat 多重采样在 Retina 全屏下带宽太贵
      // （实测 2x 就把 7ms 的帧拖到 22ms；4x 在 M4 上把室内/室外全压到 30fps）。
      // 想要更干净的几何边缘可试 2，但帧率会明显下降；0 = GitHub 流畅版本的默认。
      // 抗锯齿走最终 LDR 画面上的一趟 FXAA（sRGB 空间，1 次全屏 pass，代价远低于 MSAA）
      aa: true,
      strength: 0.10,
      radius: 0.30,
      threshold: 1.5,
    },
  },

  throttle: {
    // 最高速度：12 km/s（≈ 逃逸速度量级；低轨速度 7.9 km/s 在 3/4 档 9 km/s 之上）
    Vmax_mps: 12000,
    // 推进器响应：一阶滞后时间常数（秒）。档位切换后速度按 (1-e^(-t/τ)) 逼近目标，
    // 避免瞬时跳变（手感），同时给出"加速/减速"的推力感。
    responseTime_s: 0.9,
    // 推力加速度上限（m/s²），限制档位跳变时的瞬时加速度
    maxAccel_mps2: 2500,
    // 档位表：latch 索引 0..6，fraction 为 Vmax 的倍数
    levels: [
      { index: -2, label: '-2', fraction: -0.30 },
      { index: -1, label: '-1', fraction: -0.10 },
      { index: 0, label: '0', fraction: 0.0 },
      { index: 1, label: '1/4', fraction: 0.25 },
      { index: 2, label: '1/2', fraction: 0.50 },
      { index: 3, label: '3/4', fraction: 0.75 },
      { index: 4, label: '1', fraction: 1.00 },
    ],
    startIndex: 2,              // 0 档
  },

  // 星空背景（相机相对渲染：星点固定在相机周围的大球壳上，不随相机平移）
  starfield: {
    count: 18000,
    radius_m: 2.9e6,            // 必须在相机 far 之内（3.2e6）
    // 银河带：额外的一圈密集星点，沿一个倾斜大圆分布
    bandCount: 7200,
    bandTilt_deg: 62,
    sizePx: 1.9,                // 屏幕空间像素尺寸（sizeAttenuation=false）
    brightSizePx: 2.9,
    color: 0xdfe9ff,
  },

  input: {
    // O/L 档位连发
    throttleRepeatDelay_s: 0.4, // 按住 0.4 s 后转连发
    throttleRepeatInterval_s: 0.15,
    // 姿态：按住加速、松开惯性滑行后停止（一阶平滑，无自动回正）
    pitchRateDeg_s: 40,         // W/S（原 60，缩到 2/3）
    rollRateDeg_s: 50,          // A/D（原 75，缩到 2/3）
    yawRateDeg_s: 40,           // K/P（原 60，缩到 2/3）
    // 角速度惯性时间常数（秒）：按下时角速度按 (1-e^(-t/τ)) 建立，
    // 松开后按 e^(-t/τ) 衰减（短暂滑行，不会一直转）
    attitudeTauUp_s: 0.32,
    attitudeTauDown_s: 0.28,
  },

  // ---------------- 高速脉冲（非曲速推进）
  // 7 档：第 1 档固定为标准第一宇宙速度 7.9 km/s（不随卡门线/高度变化）；
  // 原 1–6 档顺延为 2–7 档，最高第 7 档 = 400 km/s。
  // 倒档与前进完全对称：-1..-7 对应 1..7 档，速度大小相同、方向相反。
  // 有惯性，但侧向速度会快速衰减、沿船头方向推进（不是曲速，不是无惯性）。
  impulse: {
    levels: 7,
    Vmax_mps: 400e3,            // 第 7 档（原第 6 档）= 400 km/s
    firstCosmic_mps: 7900,      // 第 1 档固定值：标准第一宇宙速度 7.9 km/s（不随卡门线变化）
    karmanSpeedScale: 0.25,     // 卡门线以下第 2–7 档统一降到 1/4（第 1 档固定 7.9 km/s，不受影响）
    responseTime_s: 0.4,        // 沿船头速度建立时间常数
    maxAccel_mps2: 4e6,         // 推力加速度上限
    lateralTau_s: 0.35,         // 侧向惯性衰减时间常数（越快越"跟船头"）
    stopTimeSpace_s: 4,         // 太空停档：从当前速度平滑刹停的总时长
    stopTimeGround_s: 10,       // 地面/卡门线以下停档时长
    autoTau_s: 0.45,            // 自动驾驶速度跟踪时间常数
    autoMaxAccel_mps2: 6e6,     // 自动驾驶加速度上限
    // 常规脉冲（默认推进）：按住 O 正向全推力 / L 反向全推力，松手滑行（Orbiter 式微调）
    manualThrustAccel_mps2: 40,
  },

  // ---------------- 低速档位推进（O/L 脉冲档位）
  // O/L 锁存：前进 9 档 + 后退 9 档，目标速度沿船头。
  // 加速/刹车都有加速度上限（不会瞬间停住），目标 0 档时几秒内平滑刹停并保持；
  // 该分支不受重力影响，避免速度同步/解除对接后自己往下漂。
  rcsGear: {
    speeds_mps: [10, 80, 120, 180, 300, 460, 600, 800, 1000],   // 1 档 10 m/s；原 1–8 档顺延为 2–9 档
    accel_mps2: 150,          // 建立速度的加速度上限
    brake_mps2: 100,          // 常规刹车减速度上限
    slewTime_s: 3,            // 速度差较大时的收敛时间（几秒内刹停）
    lateralAccel_mps2: 40,    // ←/→ RCS 平移加速度
    lateralTau_s: 0.6,        // 侧向速度朝船头收敛的时间常数
  },

  // ---------------- 程序化影片 / 开场动画导演（cinematic director）
  // enabled=false 时整个系统关闭：开始界面无入口、?cinematic 不生效、热键不响应。
  // 脚本放在 src/renderer/cinematics/scripts/ 并在 scripts/index.js 注册。
  cinematics: {
    enabled: true,               // 总开关：是否启用程序化影片/开场动画
    startScreenEntry: true,      // 开始界面显示「影片 / 开场动画」下拉入口
    defaultFov: 48,              // 脚本未指定 fov 时的默认视场角（度）
    devHotkeys: true,            // 播放中允许 R 重播 / 空格暂停 / ←→ 快退快进 / Esc 退出
  },

  // ---------------- 地球轨道自动盘旋
  orbit: {
    defaultAlt_km: 400,
    minAlt_km: 200,
    maxAlt_km: 50000,
    maxDistFromEarth_m: 200e6,  // 离地球超过这个距离不允许进入轨道
    engageDist_m: 1500,         // 转移段结束：与轨道目标点距离
    engageDv_mps: 40,           // 转移段结束：与轨道速度差
    transferMaxSpeed_mps: 60e3, // 转移段接近速度上限
  },

  // ---------------- 拦截航线（标准流程：先入轨，再沿轨道追赶；不用曲速）
  intercept: {
    holdDist_m: 2200,           // 最终保持距离
    holdDv_mps: 30,             // 速度匹配容差
    holdTime_s: 1.2,            // 稳定保持多久后交还手动
    turnRateDeg_s: 22,          // 机头持续慢转（平滑圆弧，不折线）
    closeTime_s: 2.5,           // 速度匹配段闭合时间常数
    finalApproach_m: 60e3,      // 进入速度匹配的距离
    climbTime_s: 4,             // 爬升速度规划：高度差 / 该时间
    climbMaxSpeed_mps: 300e3,   // 爬升速度上限
    lateralFromAlt_m: 200e3,    // 该高度以上才展开横向转移（避免贴地飞）
    lateralTime_s: 1.2,         // 横向转移速度规划时间常数
    lateralMax_mps: 400e3,      // 横向转移速度上限
    insertSwitch_m: 200e3,      // 距插入点该值以内转入"圆轨道捕获"段
    // 圆轨道捕获（纯追踪）：瞄准轨道圆上当前相位前方一小段弧长的"胡萝卜"，
    // 越接近圆轨道，瞄准方向越贴近切向，入轨时不甩头、不侧飞。
    carrotLead_rad: 0.03,       // 前导角（弧度）
    captureTime_s: 0.5,         // 捕获段速度规划时间常数（距离 / 该值）
    captureSpeedMax_mps: 80e3,  // 捕获段速度上限
    engageCircle_m: 12e3,       // 与圆轨道的距离小于该值即接入轨道保持
    arriveDist_m: 5e3,          // 距轨道插入点该值以内即转入轨道追赶
    catchTime_s: 2.5,           // 沿轨道相位追赶时间常数
    catchRamp_s: 1.5,           // 追赶速度从轨道速度平滑建立的时间
    // 固定目标（空间站 / 停靠舰）直线接近：不追轨道，沿视线直接飞过去停住
    directCloseRate: 0.55,      // 接近速度 = 剩余距离 × 该系数（指数收敛）
    directMax_mps: 300e3,       // 接近速度上限
    directTurnRateDeg_s: 32,    // 直线接近时机头转向速率
    directHoldMin_m: 2200,      // 最小保持距离
    directHoldMargin: 0.8,      // 保持距离 ≥ 目标长度 × 该系数（空间站用）
  },

  // 锁定后速度同步（M）：保持相对位置，限时把相对速度降为 0
  velocityMatch: {
    time_s: 2,
  },

  // ---------------- 敌舰 AI（场景编辑器里的 enemy 单位）
  // 进入射程后主动攻击友舰/玩家；速度刻意放慢，保证能看清完整船体外形。
  aiCombat: {
    detectRange_m: 6000,        // 发现友舰的距离
    loseRange_m: 9000,          // 超出该距离放弃追击
    approachSpeed_mps: 420,     // 缓慢接近速度
    holdDistance_m: 2800,       // 停下开火的距离
    phaserCooldown_s: 5.5,      // 相位炮间隔
    torpedoCooldown_s: 20,      // 鱼雷间隔（不可连发）
    phaserShieldDamage: 450,
    phaserHullDamage: 350,
    torpedoShieldDamage: 2200,
    torpedoHullDamage: 1800,
    // T7：ship.json 武器伤害 → AI 实际伤害的换算系数（保持"银河级 > 穿梭机"的舰级差异；
    // 战役 aiProfiles 覆盖值为绝对值，不再乘该系数）
    shipDamageScale: 6,
    // T1：定点模式姿态/移动平滑（rad/s、m/s²）
    turnRate_rad_s: 0.8,
    accel_mps2: 150,
    torpedoSpeed_mps: 6000,
    // 战斗机模式（场景编辑器里敌方单位的 AI 模式可选"定点 / 战斗机"）
    fighter: {
      detectRange_m: 50000,       // 自主搜索范围：50 km 内视为可攻击目标
      fireRange_m: 9000,          // 进入该距离且船头对准后开始持续开火
      passDistance_m: 200,        // 必须冲到该距离以内才允许转弯脱离
      aimDot: 0.96,               // 船头与目标方向的最小夹角余弦（约 16°）才算对准
      egressTime_s: 6,            // 脱离持续时间（转弯飞走后）
      egressDist_m: 15000,        // 或脱离到该距离即重新选目标
      turnRate_rad_s: 1.9,        // 转向角速度上限（约 109°/s，平滑无停顿）
      accel_mps2: 150,            // 速度建立/收敛加速度（与低速脉冲一致）
      gearIndex: 5,               // 巡航用低速脉冲第 6 档（460 m/s，1 档为 10 m/s 后顺延）
      slowGearIndex: 3,           // 大角度转向时降到第 4 档（180 m/s）
    },
    // 六自由度慢速缠斗模式（aiMode = 'dogfight'）：小范围、慢速平移、慢转向，
    // 平移方向与船头朝向解耦（可侧移/上下漂移），绕目标缓慢盘旋并与玩家周旋。
    dogfight: {
      detectRange_m: 14000,       // 发现目标的距离
      loseRange_m: 18000,         // 超出该距离放弃目标
      fireRange_m: 5500,          // 进入该距离且船头大致对准后开火
      aimDot: 0.94,               // 船头与目标方向的最小余弦（约 20°）
      orbitRadius_m: 900,         // 期望绕目标盘旋半径（小范围）
      maxSpeed_mps: 150,          // 最大平移速度（明显慢于战斗机）
      accel_mps2: 55,             // 推进建立/收敛加速度（慢起慢停）
      turnRate_rad_s: 0.32,       // 机头转向角速度上限（约 18°/s，明显慢于战斗机 1.9）
      rollRate_rad_s: 0.45,       // 绕船头轴的缓慢滚转速度（6DOF 观感）
      radialGain: 0.35,           // 与盘旋半径偏差 → 径向速度的增益（1/s）
      weaveAmp_mps: 38,           // 上下/侧向缓慢起伏速度幅度（6DOF 灵活感）
      weavePeriod_s: 9,           // 起伏周期
      retargetCd_s: 1.0,          // 重选目标冷却
    },
  },

  // ---------------- 曲速（Warp）
  // 《星际迷航 TNG》技术手册标准曲速公式：v = w^(10/3) × c
  // 曲速 1 = 光速 c（299 792 458 m/s），其后每级严格按 10/3 次方外推。
  warp: {
    presets: [1, 2, 3, 4, 5, 6, 7, 8, 9, 9.975, 9.995],
    refSpeed_mps: 299792458,   // 曲速 1 的速度 = 光速
    exponent: 10 / 3,          // TNG 曲速公式指数
    defaultFactor: 0.5,         // 默认慢速曲速（小于 1 档）
    minFactor: 0.1,
    maxFactor: 9.9999,
    minAltitude_m: 300,        // 启动曲速的最低高度（贴地不能启动，避免镜头埋进地形）
  },

  // ---------------- 曲速表现层（纯视觉/听觉，不含任何玩法逻辑）
  // 所有可调参数集中在此（等价 Unity Inspector）；运行中也可改 window.__warpFx.cfg 立即生效。
  warpFx: {
    // 启动段卡点：charge 0.6（两个引擎光球亮起，船体不拉伸）
    // + stretch 0.95（快速拉长）+ launch 0.45 = 2.0 s，
    // 飞船正好在按下 Z 后第 2 秒"嗖"地飞走消失（与进入音效卡点对齐，总时长不可改）
    charge_s: 0.6,
    stretch_s: 0.95,
    stretchScale: 4,                // 沿船头方向拉长倍率（宽度/高度不变；8 → 4，拉伸长度减半）
    stretchPivot_m: 320,            // 船尾锚点：只向船头方向拉长
    pullForward_m: 45,              // 蓄力时轻微前拽的距离（米）
    // 启动镜头：蓄力/拉长期间相机原地不动；飞船"嗖"地飞远后镜头再跟上
    camera: {
      freeze: true,                 // 启动时相机钉在原地（false = 一直追尾）
      side_m: 0,                    // 启动机位侧移量（0 = 正后方；>0 会看到侧向漂移）
      sideUp_m: 0,                  // 启动机位抬高量
      launch_s: 0.45,               // "飞走"视觉时长（相机不动，飞船加速远离）
      launchDist_m: 12000,          // 飞走段视觉位移（不改物理位置，足够远才像"消失"）
      flashDelay_s: 0.2,            // 飞走后再等一小会才闪十字星芒
      postFlash_s: 0.45,            // 闪光之后再等多久让镜头跟上
    },
    // 巡航段
    cruiseFovDeg: 95,               // 视场角推到 95°
    fovOut_s: 3.0,                  // 退出后回落到 60° 的时间
    farSpeedFactor: 8,              // 远裁剪 = 曲速速率 × 该系数
    farMin_m: 2e9,
    farMax_m: 5e9,
    farOut_s: 3.0,                  // 退出后远裁剪回落时间
    streaks: {
      count: 60,                    // 灰白色细长光条数量（稀疏）
      color: 0xdfe3e8,              // 灰白色（不是蓝色）
      refDist_m: 800,               // 基准相机距离：以下尺寸均按 dist/refDist 等比自适应
      width_m: 2.4,
      minLen_m: 26,
      maxLen_m: 220,                // 每段不要太长（越靠近飞船越长）
      zFront_m: 9000,               // 前后延伸非常长：船头前方 9 km 仍有条（正常视角能看到掠过）
      zBack_m: -600,                // 回收面下限（实际取 -max(600, 相机距离×0.95)，不会跑到镜头后）
      zBackK: 0.95,
      spreadX_m: 900,               // 整片包住飞船：横向 ±900 m（基准距离下）
      spreadY_m: 700,               // 纵向 ±700 m（基准距离下）
      speed_mps: 2400,              // 相对飞船向后掠过（慢一点）
      opacity: 0.15,
      fadeIn_s: 0.25,
      // 室内视角：座舱贴着舰体中心，用固定“等效距离”算体积，拉丝才不会生成在座舱里；
      // interiorAhead_m = 光条最近也生成在舱前这么远（再配合深度测试，舱壁会挡住它们）
      interiorDist_m: 1200,
      interiorAhead_m: 40,
    },
    // 星芒：一次完整闪光（出现 → 峰值 → 整体往外放光并消散，约 1.4 s）
    burst: {
      refCamDist_m: 380,            // 基准：星芒距相机 380 m 时的尺寸
      behind_m: 420,                // 退出时生成点：船尾后方（米）
      yOffset_m: -70,               // 略微压低，落在引擎舱后方
      length_m: 340,                // 竖梁全长（= 横刺 ×2）
      width_m: 30,                  // 竖梁最大宽度（中间宽、两端收尖）
      spike_m: 170,                 // 横向光刺全长（= 竖梁 / 2）
      spikeW_m: 10,                 // 横向光刺宽度
      halo_m: 190,                  // 圆形多层光晕直径（饱满圆形、层次分明）
      needle_m: 300,                // 放射细针范围直径
      core_m: 34,                   // 核心亮点尺寸
      grow_s: 0.12,                 // 闪出时间
      hold_s: 0.38,                 // 峰值保持时间（退出闪光）
      expand: 0.55,                 // 消散时整体往外扩的比例（放光感）
      needleSpin_deg: 9,            // 细针缓慢旋转（度/秒）
      flyDur_s: 0.62,               // 启动闪光总时长：显示完后渐渐缩小消失
      flyHold_s: 0.14,              // 启动闪光显示（峰值）时间，之后开始缩小
      flyK: 0.3,                    // 远处星芒的角尺寸系数
      flyScale: 2,                  // 启动闪光额外放大倍数（退出闪光不受影响）
      exitDur_s: 1.4,               // 退出：完整走完出现 → 放光 → 消失
    },
    // 退出段：本舰拉丝收缩淡出；舰队各舰速度拖尾 + 拉长回弹 + 行尾星芒
    exit: {
      // 与退出音效 tng_warp_exit.mp3 时长一致（6.96 s）：
      // 从音效开始播放到结束，每条拉丝从正常长度慢慢缩成一个点，然后消失
      streakShrink_s: 6.96,
      streakFade_s: 0.3,            // 缩成点后再淡出
      // 编队舰退出曲速：玩家先退出（身边无僚舰），随后一艘艘从玩家身后远处
      // 以拉长态高速冲出来、刹进编队槽位（50~100 ms 随机错峰由 fleetAI 队列控制）
      arriveDist_m: 2600,           // 出场点距槽位的后方距离（米）
      arrive_s: 0.32,               // 从后方高速冲到槽位的时间（秒）
      arriveStretch: 2.6,           // 出场时沿船头方向的拉长倍率（宽度/高度不变）
      arriveRecover_from: 0.70,     // 滑回进度到这里后开始“瞬间缩回常长”
      arriveStretchHold: 0.80,      // 回缩前保持的拉伸比例（1 = 不衰减）
      playerRecover_s: 0.18,        // 玩家本舰退出时的拉长回弹时间（秒）
      trail_len_m: 1800,            // 速度拖尾长度（米）
      trail_width_m: 16,            // 速度拖尾宽度（米）
      trailOpacity: 0.75,           // 速度拖尾最高不透明度
    },
  },

  // ---------------- 音效（全部 2D）
  audio: {
    enabled: true,
    masterVolume: 0.9,
    sources: {
      warpEngage: 'app://bundle/assets/audio/tng_warp_engage.mp3',
      warpExit: 'app://bundle/assets/audio/tng_warp_exit.mp3',
      engine: 'app://bundle/assets/audio/tng_engine.mp3',
      rcs: 'app://bundle/assets/audio/RCS_Sustain.wav',
      opsButton: 'app://bundle/assets/audio/ds9_ops_button_1.mp3',
      shieldDown: 'app://bundle/assets/audio/TNGShieldHit.wav',
      shipExplode: 'app://bundle/assets/audio/Explo5aTNG.wav',
      // 隐形开关音效：过渡时长直接取这两段音频的长度
      cloakOn: 'app://bundle/assets/audio/cloak_on.wav',
      cloakOff: 'app://bundle/assets/audio/cloak_off.wav',
      // 警报 / 通信音效（只对玩家飞船触发）
      redAlert: 'app://bundle/assets/audio/COMMON_Red_Alert_TNG.wav',      // R 键开启红色警报时播一遍
      redAlertLoop: 'app://bundle/assets/audio/redalert.wav',             // 舰体 < 40% 持续警报（循环）
      redAlertDown: 'app://bundle/assets/audio/red.wav',                  // 护盾被打没时播一遍
      shieldHit10: 'app://bundle/assets/audio/console_explo_03.wav',      // 护盾每掉 10% 播一次
      yellowAlert: 'app://bundle/assets/audio/yellow.wav',                // 40 km 内出现敌舰播一次
      hail: 'app://bundle/assets/audio/hail.wav',                         // 菜单「通信 → 呼叫」播一次
    },
    volume: {
      warpEngage: 0.85, warpExit: 0.85, engine: 0.30, rcs: 0.42, opsButton: 0.55,
      shieldDown: 0.9, shipExplode: 1.0, cloakOn: 0.9, cloakOff: 0.9,
      redAlert: 0.9, redAlertLoop: 0.55, redAlertDown: 0.85, shieldHit10: 0.6, yellowAlert: 0.8, hail: 0.9,
    },
    fade: { oneShotIn_s: 0.12, loopIn_s: 0.3, loopOut_s: 0.25 },
  },

  physics: {
    // 第二阶段星球参数
    planetRadius_m: 6371e3,
    // 大气阻力（二次阻力系数，单位 m^-1）：a_d = k·ρ(h)·|v|·v，ρ 随高度指数衰减
    // 海平面 3 km/s → ≈2.7 m/s²；12 km/s → ≈43 m/s²
    dragCoefficient: 3e-7,
    dragScaleHeight_m: 6000,
    gravitySurface: 9.81,
    keplerSwitchAltitude_m: 50e3,
    keplerHandoffTolerance_mps: 1,
    // 地面滚动上限（m/s）：贴地时切向速度不超过此值（像跑道滑跑）；
    // 设为 0 表示完全锁死（必须抬头才能离地）。
    groundRollMax_mps: 60,
    // 地面滚动加速度上限（m/s²）：贴地时切向速度以此加速度缓慢建立，
    // 避免"一给油就瞬间到上限"的无反馈感（真实感：起跑滑跑需要时间）。
    groundRollAccel_mps2: 40,
    // 贴地无推力时的滚动阻力减速度（m/s²）
    groundRollDecel_mps2: 8,
  },

  planetLod: {
    // 光滑球面：几何只需解析球面曲率，level 8 网格弦高 < 0.1 m，再细无视觉收益
    maxLevel: 8,
    // 区块角尺寸阈值（越大区块越少）。0.85 时远处行星的轮廓只剩 6 个粗块，
    // 球缘能看出十几像素的直线段；0.5 会让中距离多细分一级，轮廓平滑一档。
    // 降负：0.5 → 0.7（整球切片块数约 -35%，渲染方式/水密切片完全不变）
    threshold: 0.7,
    // 配额必须盖住贴地峰值需求，否则截断 → 地平线空洞靠基础层补丁 → 闪烁
    maxChunks: 1200,
    // 整体预载（玩家进入 6×直径内）时"整球固定集"的层级：6 面 × 2^L × 2^L 块一次覆盖整球。
    // 4 → 1536 块（一次性全建齐、之后定死不再按相机换块，杜绝缺块）
    fullBaseLevel: 4,
    // 降负：单块网格 32 → 24 段（每块三角形 2048 → 1152，约 -44%；
    // 仍走同一套整球固定切片 + CDLOD morph，水密性不变，只是整体低模一档）
    grid: 24,           // 每区块网格段数（24 → 25×25 顶点 + 裙边）
    workers: 6,         // 全局共享的地形线程数（所有天体共用这一个池，见 planetSystem.js）
    chunkBudgetPerFrame: 48,
    // 在途请求上限：快速缩放/飞行时选择集每 120 ms 变一次，若不限制会把几百个已废弃区块
    // 塞进 worker 队列 → 建完就丢、白耗 CPU、帧率掉。限制在途数后吞吐稳定、丢弃大幅减少。
    maxPending: 64,
    // 主线程每帧建网格时间预算（ms）：2.5 ms 留足渲染/逻辑时间，避免加载期明显掉帧
    chunkBuildMsPerFrame: 2.5,
    // 新选中区块每帧最多显现多少个（分批上传 GPU，避免一帧里几百个区块同时上传造成卡顿）
    // 需容纳一个父级区域的整组子块（最多 16 个），保证同帧原子交接
    chunkRevealPerFrame: 24,
    cacheMax: 1800,
    staleKeep_ms: 1200,   // 被替换的区块保留时间（填补 LOD 缺口；太短会出现云层透出的空洞感）
    // 基础覆盖层：常驻的粗区块（内缩 baseDrop_m），保证任何 LOD 缺口都不会露出天空。
    // 全部天体都走这一套近景渲染后，基础层按"最粗一级（6 块）"给：
    // level 1/2 的 24/96 块乘上百颗天体是几 GB 显存，而远处天体本来也只需要最粗一级。
    baseLevel: 0,
    baseGrid: 16,        // 基础层网格（只做常驻兜底，16 段足够）
    baseDrop_m: 500,     // 内缩越浅，地平线处"黑色断崖"越不明显
  },

  planetScene: {
    cameraDistance_m: 800,      // 侧后方水平 800 m（阶段 0 验收口径）
    cameraHeight_m: 200,
    timeAccel: 20,              // A7 使用的时间加速
    sunIntensity: 3.0,
  },

  // 地表贴图：全球 8K 地图（宏观色）+ 4K 无缝细节（高频）+ 法线
  planetTexture: {
    globalPath: 'app://bundle/assets/textures/earth_day_8k.jpg',
    diffusePath: 'app://bundle/assets/textures/terrain_diff_4k.jpg',
    normalPath: 'app://bundle/assets/textures/terrain_nor_4k.jpg',
    tilesPerFace: 1024,         // 每个立方体面平铺次数；必须 2 的幂（区块局部 UV 无缝前提）
    globalUOffset: 0.1,         // 全球地图经度偏移：让着陆点（+X）落在陆地上而不是大洋
    normalScale: 0.8,
    detailContrast: 0.85,       // 细节亮度对宏观色的调制幅度
    detailBase: 0.45,           // 细节亮度基准（避免大面积过暗）
    tintWeight: 0.3,            // 高度分带顶点色对宏观色的影响权重
  },

  sim: {
    fixedStep_s: 1 / 60,
    assertVelocityAligned: true,
  },

  debug: {
    logBBox: true,
    logNoseAxis: true,
  },
};

export function getLevel(index) {
  const { levels } = CONFIG.throttle;
  const i = Math.max(0, Math.min(levels.length - 1, index));
  return levels[i];
}

export function levelIndexToFraction(i) {
  return getLevel(i).fraction;
}

/** 曲速因子 → 速度 (m/s)：v = w^(10/3) × c */
export function warpSpeed(factor) {
  const w = Math.max(0, Number(factor) || 0);
  const { refSpeed_mps, exponent } = CONFIG.warp;
  return refSpeed_mps * Math.pow(w, exponent);
}
