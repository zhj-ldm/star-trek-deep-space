// 影片脚本注册表：新增脚本后在这里 import + 加入数组，开始界面与 ?cinematic=id 立即可用。
import demoOrbit from './demo-enterprise-orbit.js';
import ds9Intro from './ds9-intro.js';
import voyagerIntro from './voyager-intro.js';

export const CINEMATIC_SCRIPTS = [
  ds9Intro,
  voyagerIntro,
  demoOrbit,
];

export function getCinematicScript(id) {
  return CINEMATIC_SCRIPTS.find((s) => s.id === id) ?? null;
}
