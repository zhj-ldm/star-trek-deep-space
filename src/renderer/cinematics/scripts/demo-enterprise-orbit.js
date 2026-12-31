// 示例脚本：企业号地球轨道环绕（验证 时间轴 / 飞船位姿 / 三种相机模式 / 叠层）
// 复刻老《星际迷航》电影开场时，可复制本文件为新脚本，只改 update 里的镜头与飞船描述。
import { sampleKeys, ease, clamp01 } from '../tracks.js';

const norm = (v) => {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
};
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

// 绕 y 轴旋转向量（轨道前进）
function rotY(v, ang) {
  const c = Math.cos(ang), s = Math.sin(ang);
  return [v[0] * c + v[2] * s, v[1], -v[0] * s + v[2] * c];
}

const START_DIR = norm([0.42, 0.28, 0.86]);
const ALTITUDE = 900_000;      // 地表以上 900 km
const ORBIT_SPEED = 260;       // m/s（仅用于让画面有缓慢运动）
const DURATION = 22;

export default {
  id: 'demo-orbit',
  title: '示例：企业号轨道环绕',
  description: '22 秒演示：淡入/标题卡、绕企业号环绕镜头、地球背景、结尾淡出。展示脚本可控制的一切。',
  duration: DURATION,
  fadeIn: true,
  letterbox: true,

  update(api, t) {
    // 用玩家当前所在基准天体（默认地球；切到其它世界也能演示，不写死具体星球）
    const body = api.env?.relBase ?? api.body(null);
    if (!body) return;
    const R = body.R ?? 6.371e6;
    const bodyKey = body.key;
    const r = R + ALTITUDE;
    const ang = (ORBIT_SPEED * t) / r;              // 极慢的轨道弧
    const up = norm(rotY(START_DIR, ang));
    // 切向（前进方向）= 旋转导数方向
    const d0 = rotY(START_DIR, ang + 1e-3);
    const fwd = norm([d0[0] - up[0], d0[1] - up[1], d0[2] - up[2]]);
    // 保证 right = up × fwd 构成右手基（与相机换算一致）
    const right = norm(cross(up, fwd));
    const up2 = norm(cross(fwd, right));

    api.ship.pose({
      body: bodyKey,
      rel: [up[0] * r, up[1] * r, up[2] * r],
      forward: fwd,
      up: up2,
      roll: 0,
      vel: [fwd[0] * ORBIT_SPEED, fwd[1] * ORBIT_SPEED, fwd[2] * ORBIT_SPEED],
    });

    // 镜头：从远景缓推近景并绕船体扫过
    const dist = sampleKeys([
      { t: 0, v: 1500 },
      { t: 8, v: 900, e: 'inOutCubic' },
      { t: 16, v: 420, e: 'inOutSine' },
      { t: DURATION, v: 520, e: 'inOutSine' },
    ], t);
    const yawDeg = sampleKeys([
      { t: 0, v: -28 },
      { t: 12, v: 18, e: 'inOutSine' },
      { t: DURATION, v: 42, e: 'inOutSine' },
    ], t);
    const pitchDeg = sampleKeys([
      { t: 0, v: -9 },
      { t: 10, v: -3, e: 'inOutSine' },
      { t: DURATION, v: 4, e: 'inOutSine' },
    ], t);
    api.camera.orbit({
      target: 'player',
      anchor: bodyKey,
      targetOffset: [0, 0, 0],
      dist,
      yawDeg,
      pitchDeg,
      fov: 42,
      rollDeg: 0,
      worldUp: false,
    });

    // 叠层：淡入 → 标题卡 → 结尾淡出
    if (t < 0.05) api.overlay.fade(1, 0);
    if (t >= 0.05 && t < 1.4) api.overlay.fade(1 - clamp01((t - 0.05) / 1.35), 0);
    if (t > 1.0 && t < 1.1) api.overlay.title('ENTERPRISE-D', '演示影片 · 程序化镜头与飞船控制', 5.5);
    if (t > 19.0 && t < 19.1) api.overlay.fade(0, 0);
    if (t >= 19.0) api.overlay.fade(clamp01((t - 19.0) / 2.4), 0);
  },
};
