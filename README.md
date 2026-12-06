# Enterprise-D Flight · Star Trek: Deep Space

一个基于 **Electron + three.js（WebGPU / WebGL2）** 的《星际迷航》风格太空飞行 / 轨道战斗 / 飞船编辑器项目。

玩家可以驾驶星舰从地面起飞、进入行星轨道、曲速航行、拦截目标、与 AI 舰船交战；也可以使用内置编辑器导入自己的 GLB/GLTF/FBX/OBJ/STL 模型，标定相位炮、鱼雷、脉冲炮、护盾、曲速灯、对接口等位置并保存为可驾驶的飞船。

> 本项目是非商业的粉丝作品。Star Trek 及相关设定的版权归 Paramount / CBS 所有；仓库中的 Apache-2.0 许可证只覆盖本项目的代码与自制内容，不覆盖第三方 IP、模型、贴图和音效素材。

---

## 演示视频

https://github.com/user-attachments/assets/db435506-11d0-4f17-b1e8-bef49da7807d

> 如果上方播放器没有显示，可以直接下载仓库中的 [demo.mp4](docs/media/demo.mp4)（H.264，约 8.3 MB）。

---

## 功能概览

- **飞行**：姿态惯性、低速 RCS 档位、高速脉冲（6 档，最高 400 km/s）、曲速（TNG 公式）、圆轨道保持、自动拦截、速度同步。
- **行星**：真实比例地球、地形 LOD、海洋/大陆、云层、大气散射、月球及太阳系天体。
- **战斗**：锁定、相位炮（环/点发射阵列、精度散布）、光子鱼雷、前向手动瞄准脉冲炮、护盾/舰体 HP、护盾击破音效、舰体爆炸碎片。
- **敌舰 AI**：约 6000 m 内发现友舰/玩家后缓慢接近，相位炮为主武器、间歇发射单发鱼雷；低速接近保证能看清完整船体。
- **场景编辑器**：简化 3D 太阳系视图，编辑友舰/敌舰/空间站的轨道、星球旁定点、深空定点与曲速巡逻航线。
- **星图**：友舰绿色 / 敌舰红色标记，区域检测、全局搜索，巡逻舰以移动标记点显示。
- **曲速拦截**：以曲速追击目标舰，自动减速；低速目标转入速度同步，曲速目标进入曲速伴飞。
- **自动对接**：支持静态与移动目标（公转空间站/在轨舰），逐帧跟踪对接口并匹配目标速度。
- **摄像机**：刚性追尾 / 柔性延迟跟随（设置在本地持久化），鼠标环绕与滚轮缩放。
- **飞船编辑器**：模型导入、尺寸/船头/血量、发射环或发射点、鱼雷/脉冲炮发射口、护盾椭球、曲速灯、对接口、音频、武器伤害、同级舰实例与单舰覆盖。
- **外部飞船包**：安装包不带飞船，飞船以独立的 `ships/` 文件夹分发，放入用户数据目录即可识别。

---

## 下载与安装

在 GitHub **Releases** 页面下载：

| 资产 | 说明 |
| --- | --- |
| `Enterprise-D-Flight-<版本>-mac-arm64.dmg` | macOS（Apple Silicon）安装镜像 |
| `Enterprise-D-Flight-<版本>-mac-arm64.zip` | macOS 便携压缩包 |
| `Enterprise-D-Flight-<版本>-win-x64-setup.exe` | Windows 安装包（由 GitHub Actions 构建） |
| `Enterprise-D-Flight-ships-<版本>.zip` | 独立飞船包（必须另外放置） |

### 1. 安装程序

- **macOS**：打开 DMG，把 `Enterprise-D Flight.app` 拖入「应用程序」。首次打开若被 Gatekeeper 拦截，右键 →「打开」，或在终端执行：
  ```bash
  xattr -dr com.apple.quarantine "/Applications/Enterprise-D Flight.app"
  ```
- **Windows**：运行 `...-setup.exe`，按向导安装。

### 2. 放置飞船文件（重要）

安装包**不包含**飞船文件。首次启动开始界面会提示“未找到飞船”，并显示当前飞船目录。

1. 在开始界面点 **打开飞船文件夹**（或进入编辑器点「打开 ships/」）。
2. 解压 `Enterprise-D-Flight-ships-<版本>.zip`，把里面的 **index.json 和各个飞船类文件夹** 直接放进这个目录。
3. 回到开始界面点 **刷新列表**。

飞船目录位置：

| 系统 | 路径 |
| --- | --- |
| macOS | `~/Library/Application Support/Enterprise-D Flight/ships/` |
| Windows | `%APPDATA%\Enterprise-D Flight\ships\` |
| 开发模式（源码运行） | 项目根目录的 `ships/` |

也可以设置环境变量 `ENTERPRISE_SHIPS_DIR` 强制指定飞船目录（便携版/测试用）。

放置完成后目录结构应类似：

```
ships/
  index.json
  galaxy/
    ship.json
    enterprise.glb
    audio/
  Defiant/
    ship.json
    ...
  akira/
  danube/
  dderidex/
  ds9/
  earth-space-dock/
  excelsior-1/
```

---

## 场景编辑器（星系部署）

开始界面右上角点 **场景编辑器**，在简化 3D 太阳系里布置单位：

- 先在 3D 视图点一颗星球（顶部显示「部署星球」），再点左侧飞船类新建单位；
- **轨道放置**：选星球、正向/逆向轨道、轨道高度（每颗星球有推荐默认值）；
- **星球旁定点**：位置与轨道一致，但不绕星球公转；
- **深空定点**：日心坐标任意位置，可在黄道面点击取点；
- **巡逻航线**：自定义航点 + 曲速因子，单位在航点之间往返巡航；
- **对接**：右侧「停靠到」选择另一艘船/空间站与对接口，例如把新船停靠到空间站；
- **星球标注**：每个单位名称后显示最近星球（按距离计算），同名舰也能区分；
- **出生位置**：开始界面只列出已部署单位，并显示每艘船的星球/轨道/停靠信息；选择后直接在场景编辑器的位置开局（轨道、定点、巡逻或空间站对接口）。未部署的飞船不可驾驶，需要先在场景编辑器里部署；
- 友舰 / 敌舰用绿 / 红标记；保存后写入 `ships/index.json`，重新进入游戏生效。

敌舰会按 `role: "enemy"` 启用 AI：6000 m 内发现友舰后缓慢接近并用相位炮攻击，
间歇发射单发鱼雷。星图里友舰标记为绿色、敌舰为红色，并支持区域检测与巡逻移动标记。

详细步骤、字段格式与曲速拦截说明见
**[docs/操作指南.md](docs/操作指南.md)** 第 12 章。

---

## 快速按键

| 按键 | 功能 |
| --- | --- |
| `W / S` | 俯仰（船头下压 / 上抬） |
| `A / D` | 左 / 右滚转 |
| `K / P` | 左 / 右偏航 |
| `O / L` | 低速脉冲档位加 / 减；高速脉冲模式下为高速档位 |
| `B` | 切换低速脉冲 / 高速脉冲模式 |
| `V` | 高速脉冲：升档 / 停档 |
| `Z` | 曲速进入 / 退出 |
| `Space` | 相位炮 |
| `E` | 光子鱼雷（按住连发） |
| `Q` | 脉冲炮，前向手动瞄准 |
| `N` | 开关悬停 / 锁定标识 |
| `M` | 与锁定目标开启 / 取消长期速度同步 |
| 菜单 3 → 5 | 曲速拦截锁定目标（星图聚焦视图也有「曲速拦截」按钮） |
| `↑ ↓ ← →` | RCS 上 / 下 / 左 / 右平移 |
| `[ / ]` | RCS 前进 / 后退微调 |
| 鼠标左键拖动 / 滚轮 | 环绕视角 / 缩放 |
| `/` | 相机复位 |
| `1–9 / 0` | 顶部数字菜单（0 = 返回上级） |
| `C` | 碰撞代理显示开关 |
| `G` | 船头调试轴线 |
| `= / -` | 时间倍率加 / 减 |

完整键位、操作流程、HUD、菜单、编辑器教学、飞船文件格式与故障排查见：

**[docs/操作指南.md](docs/操作指南.md)**

---

## 从源码运行

需要 Node.js 20+。

```bash
npm install
npm start
```

其他命令：

```bash
npm run smoke          # Electron 实机加载 + 截图
npm run check          # 关键文件语法检查
npm run test:phase1    # 飞行/相机/物理验收
npm run test:phase2    # 行星/轨道/大气/LOD 验收
npm run selftest       # 真实键鼠事件端到端
bash tools/build_mac_app.sh             # 本地构建 macOS .app / DMG / ZIP
npx electron-builder --win nsis        # 构建 Windows 安装包（建议在 Windows/CI）
```

Windows 安装包由 GitHub Actions 自动构建并附加到 Release，见
[.github/workflows/build-windows.yml](.github/workflows/build-windows.yml)。

---

## 项目结构

```
src/
  main/           Electron 主进程、app:// 协议、飞船文件读写、打包入口
  preload.cjs     IPC 桥
  renderer/       游戏渲染、飞行、战斗、行星、开始界面、飞船编辑器、场景编辑器
  shared/         飞行控制、飞船配置、场景部署、星球/地形等共享逻辑
assets/           游戏内置音频与行星贴图
ships/            飞船文件夹（类级 ship.json + 模型 + 音频 + index.json）
docs/             操作指南与设计文档
tests/            验收脚本
tools/            构建与模型检查工具
```

### 飞船文件夹标准

每艘飞船是一个类文件夹，包含：

- `ship.json`：类级参数（模型、长度、朝向、标记点、武器、血量等）
- 模型文件（GLB/GLTF/FBX/OBJ/STL）
- 可选 `audio/`：该类自己的武器音效

`ships/index.json` 保存场景里的同级舰实例（名字、阵营、轨道、单舰覆盖参数）。

新建飞船的推荐方式：游戏开始界面 →「＋ 制作新飞船」→ 导入模型 → 在编辑器里标点/调参 →「保存类文件夹」。详细步骤见操作指南。

---

## 许可证

本项目使用 **Apache License 2.0**，见 [LICENSE](LICENSE)。

第三方模型、贴图、音效素材的版权归各自作者/权利方所有；Star Trek 相关名称与设定归 Paramount / CBS。
