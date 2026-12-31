# 程序化影片 / 开场动画导演（Cinematics）

用于在游戏内用**脚本**控制镜头、飞船、场景与 UI 显隐，自动播放开场动画或拍短片（例如复刻老《星际迷航》电影开场）。
影片模式与正常游戏完全隔离：不推进玩家物理/输入，AI 冻结，按键只交给导演。

## 开关（代码里可关）

`src/shared/config.js`：

```js
cinematics: {
  enabled: true,          // 总开关：false = 开始界面无入口、?cinematic 无效、不创建导演
  startScreenEntry: true, // 开始界面是否显示「影片 / 开场动画」入口
  defaultFov: 48,         // 脚本未指定 fov 时的默认视场角（度）
  devHotkeys: true,       // 播放中：Esc 退出 / R 重播 / 空格暂停 / ←→ 快退快进(Shift 0.1s) / H 显隐底部提示
},
```

## 启动方式

1. 开始界面「影片 / 开场动画」下拉选脚本 → 点「放映」；
2. 命令行/地址参数：`?cinematic=demo-orbit`（可加 `?ship=...` 指定船）；
3. 运行中（F12 控制台或脚本）：`window.__cinematic.start('demo-orbit')`；`window.__cinematic.stop()`。

## 脚本结构

放在 `src/renderer/cinematics/scripts/`，写一个导出对象并注册到 `scripts/index.js`：

```js
import { sampleKeys } from '../tracks.js';

export default {
  id: 'my-film',
  title: '我的开场',
  description: '……',
  duration: 30,            // 秒（播放完自动结束并回到驾驶舱）
  fadeIn: true,            // 开场黑幕淡入
  letterbox: true,         // 上下黑边（false 关闭）
  uiVisible: false,        // 开场时 UI 是否显示（默认 false=隐藏；播放中可用 api.ui 随时改）
  setup(api) {},           // 可选：开场一次性初始化
  update(api, t, dt) {},   // 每帧（暂停时 dt=0 仍会调用，保证画面不丢）
  teardown(api) {},        // 可选：结束清理
};
```

`tracks.js`：`sampleKeys([{t, v, e}], t)`（数值/数组关键帧）、`ease(name, u)`、`window01(...)`、`lerp`；缓动名见 `EASES`。

## api 参考

### 飞船
- `api.ship.pose({ body:'earth', rel:[x,y,z], forward:[..], up:[..], roll, vel:[..] })`：把玩家飞船摆到指定天体相对坐标。`rel` 米、相对天体中心；省略 `forward/up` 时自动取径向 + 轨道切向；`vel` 仅作状态值（影片里位置由脚本每帧摆）。
- `api.ship.attitude(forward, up, roll)`：只改姿态。
- `api.ship.velocity([x,y,z])`。
- `api.ship.warp(active, factor?)`：曲速开关（factor 为曲速档位）。
- `api.ship.impulse(active, level?)`：低速脉冲推进开关。
- `api.ship.setVisible(false|true)`：隐藏/显示本舰（例如纯环境镜头）。

### 相机（每帧调用一次，三种模式）
- `api.camera.orbit({ target:'player', anchor:'earth', targetOffset:[0,0,0], dist, yawDeg, pitchDeg, fov, rollDeg, worldUp })`
  绕飞船环绕。`yawDeg=0` 正后方、正值绕到右侧；`pitchDeg` 正值在上方；`worldUp=true` 以天体径向为上（地平线更稳）。
  `target` 也可填 AI 舰 `id`。
- `api.camera.local({ target:'player', pos:[x,y,z], lookAt:[x,y,z], fov, rollDeg })`
  固定在飞船局部坐标：x 右 / y 上 / z 前（沿船头）。适合驾驶舱/舰体特写镜头。
- `api.camera.anchor({ anchor:'earth', pos:[x,y,z], lookAt:[x,y,z], up:[..], fov, rollDeg })`
  显式指定相对天体中心的机位与看点，自由构图。

### UI / 画面叠层
- **UI 显隐（程序化控制）**：`api.ui.hide()`、`api.ui.show()`、`api.ui.set(true|false)`、`api.ui.toggle()`、`api.ui.visible()`。
  控制的是游戏 HUD/操作菜单（`#ops-menu`、`#ops-col`、`#foot-bar`、`#sm-panel`），不影响影片黑边/字幕叠层。也可直接 `window.__cinematic.setUiVisible(true/false)`。
- `api.overlay.fade(alpha, seconds)`：黑幕透明度（秒=0 立即）。
- `api.overlay.title('主标题', '副标题', 持续秒)`。
- `api.overlay.letterbox(false|true)`：上下黑边。
- `api.overlay.caption(false|true)`：底部调试提示条（脚本名/时间/热键）。
- `api.overlay.clear()`。

### 其它
- `api.body('earth')` / `api.bodyPos(key)` / `api.bodyRadius(key)`（`api.body('earth').R` 为半径）。
- `api.ai(id)`：按 id 拿 AI 舰；`api.aiShips`。
- `api.setAiFrozen(true|false)`（开场已自动冻结）；`api.setTimeScale(x)`。
- `api.env` / `api.controller`（高级直接用内部环境，尽量少用保证换版本不炸）。
- `api.listScripts()`。

## 快速迭代

- 改脚本 → 保存 → 播放中按 `R` 重播；按 `←/→`（Shift 0.1s/步）跳时间；`空格`暂停；`H` 显隐底部提示；`Esc` 退回驾驶舱。
- 用 `?cinematic=<id>` 直接进影片，省去点界面。
- 录屏/截图用系统 OBS 即可；画面逐帧只由 `t` 决定，暂停后拖时间可反复检查同一构图。

## 内置脚本：`ds9-intro`（游戏开场 · 深空九号）

- 位置：`src/renderer/cinematics/scripts/ds9-intro.js`，时长约 114 秒，音轨 `assets/audio/ds9-intro.m4a`。
- 内容：蓝色彗星（位移冰岩核 + 多层彗发 + 离子/尘埃双尾 + 流动粒子）掠过镜头 → 镜头原地**向右扭**一镜到底直接看到近景大 DS9（无行星背景，纯星空；影片期间屏蔽主世界物体）→ 多瑙河级穿梭机（`ships/danube`）从右下方飞入拉出尾迹奔向站体 → `STAR TREK / DEEP SPACE` 标题卡 → DS9 多机位环绕（按对接口停靠星云级[1→1]、挑战号[1→7]）+ 演职员字卡 → 低位环前景 + 复用游戏 `BajoranWormhole` 虫洞展开、挑战号带引擎拖尾飞入 → `Created By` 字卡淡出。
- 入口：开始界面最左侧 CONTROL 面板的「游戏开场 · 全屏播放」按钮（等价于 `?cinematic=ds9-intro`）；进入后窗口全屏，`Esc` 退出并恢复窗口模式。
- 舞台：放在远离主天体的独立锚点偏移（约 2e12 m），舞台根每帧移到 `-相机本地坐标`，相机用 `api.camera.anchor` 指向舞台偏移；模型来自 `ships/ds9` 与 `ships/danube`，加载后恢复 `CONFIG.ship`，不影响玩家舰船。
- 导演新增能力：异步 `setup()`（Promise 完成前黑场等待、不推进时间）、`api.scene`、`api.paused`、`api.overlay.custom(id)` 自管 DOM 叠层；影片期间自动静音游戏 BGM/舰船音效并在 `finishStop` 恢复。
