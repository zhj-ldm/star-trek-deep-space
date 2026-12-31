// 数字键多级菜单：所有操作与设置只通过 1–9 与 0 完成，不使用鼠标、不创建输入框。
// 规则（长期规范，见 docs/ui-design.md）：
//   - 主菜单按大类分组，数字进入；任意子级按 0 返回上一级。
//   - 数值项：按对应数字进入输入状态，直接敲数字；第一位后自动带小数点（decimal 模式）。
//     退格删除，Enter 确认，Esc 取消。输入状态下 0 也是数字。Z 只做标准曲速开关，不参与菜单。
//   - 档位类（脉冲 1–7、倒档 1–7 子页、曲速 1–9）直接输入对应数字。
//   - 按键音效由调用方在 keydown 统一播放（每按一次一次）。
import { CONFIG, warpSpeed } from '../shared/config.js';
import { L } from '../shared/i18n.js';

const fmtKm = (m) => (m >= 1e6 ? `${(m / 1e6).toFixed(2)} Mm` : `${(m / 1e3).toFixed(0)} km`);
const fmtSpeed = (v) => {
  const a = Math.abs(v);
  if (a >= 1e6) return `${(a / 1e3).toLocaleString('en-US', { maximumFractionDigits: 0 })} km/s`;
  if (a >= 1e3) return `${(a / 1e3).toFixed(2)} km/s`;
  return `${a.toFixed(0)} m/s`;
};

export class OpsMenu {
  /**
   * @param {object} opts
   * @param {HTMLElement} opts.root 菜单容器
   * @param {object} opts.actions 动作集合（见 main.js 装配处）
   * @param {() => object} opts.state 只读状态快照
   */
  constructor({ root, actions, state }) {
    this.root = root;
    this.actions = actions;
    this.state = state;
    this.stack = ['main'];
    this.input = null;       // { item, raw }
    this.el = {
      crumb: root.querySelector('#ops-crumb'),
      items: root.querySelector('#ops-items'),
      foot: root.querySelector('#ops-foot'),
    };
    this.render();
  }

  get pageId() { return this.stack[this.stack.length - 1]; }
  get inInput() { return !!this.input; }

  /** 开发人员选项总开关：按一下开启并进入开发页，再按一下关闭并退回系统页 */
  _toggleDev(s) {
    const on = !s.dev?.enabled;
    this.actions.toggleDev?.(on);
    if (on) {
      if (this.pageId === 'system') this.stack.push('dev');
    } else if (this.pageId === 'dev') {
      this.stack.pop();
    }
  }

  /** 键盘入口：返回 true 表示本次按键已被菜单消费 */
  handleKey(k) {
    if (this.input) {
      if (k >= '0' && k <= '9' && k.length === 1) { this.input.raw += k; this.render(); return true; }
      if (k === 'backspace') { this.input.raw = this.input.raw.slice(0, -1); this.render(); return true; }
      if (k === 'enter') { this._commit(); return true; }
      if (k === 'escape') { this.input = null; this.render(); return true; }
      return false;      // 其余按键（飞行键、Z 曲速）照常生效
    }
    if (k < '0' || k > '9' || k.length !== 1) return false;
    // 数字键一律归菜单所有，避免落到游戏快捷键
    if (k === '0') {
      if (this.stack.length > 1) { this.stack.pop(); this.render(); }
      return true;
    }
    const page = this._pages(this.state())[this.pageId];
    const item = page.items.find((it) => it.k === k);
    if (!item) return true;
    if (typeof item.to === 'function') {
      const to = item.to();
      if (to) this.stack.push(to);
    } else if (item.to) this.stack.push(item.to);
    else if (item.input) this.input = { item, raw: '' };
    else item.run?.();
    this.render();
    return true;
  }

  /** 每帧刷新（低频）：状态标记 / 读数 */
  render() {
    const s = this.state();
    const pages = this._pages(s);
    const page = pages[this.pageId];
    // 顶部通栏：面包屑 + 横向排列的数字项
    this.el.crumb.textContent = this.stack.map((id) => pages[id].title).join(' › ');

    const wrap = this.el.items;
    wrap.textContent = '';
    wrap.classList.toggle('ports', page.items.some((it) => (it.cls ?? '').includes('ops-port')));
    if (this.input) {
      const it = this.input.item;
      const row = document.createElement('div');
      row.className = 'ops-item input';
      const k = document.createElement('b');
      k.textContent = it.k;
      const t = document.createElement('span');
      t.textContent = it.input.label;
      const v = document.createElement('em');
      const raw = this.input.raw;
      const num = this._parse();
      v.textContent = raw
        ? `${raw}${it.input.mode === 'decimal' ? '  →  ' + (num ?? '') : ''}`
        : (it.input.def != null ? L(`默认 ${it.input.def}`, `Default ${it.input.def}`) : '—');
      row.append(k, t, v);
      wrap.appendChild(row);
      if (it.input.mode === 'decimal' && num) {
        const hint = document.createElement('div');
        hint.className = 'ops-hint';
        hint.textContent = `WARP ${num} · ${fmtSpeed(warpSpeed(num))}`;
        wrap.appendChild(hint);
      }
      this.el.foot.textContent = L(
        `数字录入 · ⌫ 删除 · Enter ${it.input.confirm ?? '确认'} · Esc 取消`,
        `Type number · ⌫ delete · Enter ${it.input.confirm ?? 'OK'} · Esc cancel`,
      );
      return;
    }

    for (const it of page.items) {
      const row = document.createElement('div');
      row.className = 'ops-item' + (it.on ? ' on' : '') + (it.dot ? ' dot' : '') + (it.cls ? ' ' + it.cls : '');
      if (it.title) row.title = it.title;
      const k = document.createElement('b');
      k.textContent = it.k;
      const t = document.createElement('span');
      t.textContent = it.label;
      row.append(k, t);
      wrap.appendChild(row);
    }
    if (page.note) {
      const note = document.createElement('div');
      note.className = 'ops-note';
      note.textContent = page.note;
      wrap.appendChild(note);
    }
    this.el.foot.textContent = this.stack.length > 1
      ? L('0 = 返回上一级', '0 = Back')
      : L('数字进入 · 0 = 返回', 'Number to open · 0 = Back');
  }

  // ---------------------------------------------------------------- 解析
  _parse() {
    const raw = this.input?.raw;
    if (!raw) return null;
    if (this.input.item.input.mode === 'int') return Number(raw);
    // 第一位是整数位，其余全部是小数位（9 9 7 5 → 9.975）
    return Number(raw[0]) + (raw.length > 1 ? Number('0.' + raw.slice(1)) : 0);
  }

  _commit() {
    const it = this.input.item;
    const v = this._parse() ?? it.input.def ?? null;
    if (v == null) { this.render(); return; }
    this.input = null;
    it.input.commit(v);
    this.render();
  }

  // ---------------------------------------------------------------- 页面
  _pages(s) {
    const gear = s.impulseLevel;
    const levelText = gear === 0
      ? L('停档', 'All stop')
      : (gear < 0 ? L(`倒档第 ${-gear} 档`, `Reverse gear ${-gear}`) : L(`第 ${gear} 档`, `Gear ${gear}`));
    const rcsVal = Math.round(s.rcsGear || 0);
    const rcsText = rcsVal > 0 ? L(`前进 ${rcsVal} m/s`, `Ahead ${rcsVal} m/s`)
      : (rcsVal < 0 ? L(`后退 ${-rcsVal} m/s`, `Astern ${-rcsVal} m/s`) : L('0 · 保持', '0 · Hold'));
    const engineNow = s.warpActive
      ? `WARP ${s.warpFactor}`
      : (s.warpPending ? L('曲速蓄力中', 'Warp charging')
        : (s.impulseMode === 'high'
          ? L(`高速脉冲 · ${levelText}`, `High impulse · ${levelText}`)
          : L(`低速脉冲 · ${rcsText}`, `Low impulse · ${rcsText}`)));
    const warpNow = s.warpActive
      ? L('航行中', 'Engaged')
      : (s.warpPending ? L('蓄力 / 拉长中', 'Charging / stretching') : L('待命', 'Standby'));
    // 目标条目（选择后进入对方对接口选择）
    const targetItem = (t) => ({
      label: `${t.name} · ${fmtKm(t.dist)} · ${L(`${t.ports}口`, `${t.ports} ports`)}`
        + (t.kind === 'station' ? L(' · 空间站', ' · Station') : ''),
      to: () => { this.actions.dockSelect(t.id); return 'dockPorts'; },
    });
    return {
      main: {
        title: L('主菜单', 'Main Menu'),
        items: [
          { k: '1', label: L('引擎', 'Engines'), to: 'engine' },
          { k: '2', label: L('武器', 'Weapons'), to: 'weapons' },
          { k: '3', label: L('导航', 'Navigation'), to: 'nav' },
          { k: '4', label: L('系统', 'Systems'), to: 'system' },
          { k: '5', label: L('对接', 'Docking'), to: 'dock', on: !!s.dock?.docked },
          // 通信：呼叫（暂时只播音效）+ 红色警报开关（切换飞船放到「5 对接」页里，保持 7 虫洞 / 8 舰队 / 9 战役 的数字不变）
          { k: '6', label: L('通信', 'Communications'), to: 'comm', on: !!s.redAlert },
          // 虫洞：进到 1000 km 内才出现，选中后自动驾驶对准盘面飞过去（不会提前开启）
          ...(s.wormhole?.visible
            ? [{
              k: '7',
              label: L(
                `虫洞 · ${fmtKm(s.wormhole.dist)} · ${s.wormhole.open ? '已开启' : '关闭'}`,
                `Wormhole · ${fmtKm(s.wormhole.dist)} · ${s.wormhole.open ? 'Open' : 'Closed'}`,
              ),
              run: () => this.actions.wormholeGo?.(),
            }]
            : []),
          // 直接集结：在顶栏用数字键选数量（星图只保留手动选舰）
          { k: '8', label: L('舰队', 'Fleet'), to: 'fleet' },
          // 战役：可在游戏内即时加载/切换/关闭（叠加在当前世界场景上）
          ...(s.campaign
            ? [{
              k: '9',
              label: L(
                `战役 · ${s.campaign.active ? s.campaign.name : '无'}`,
                `Campaign · ${s.campaign.active ? s.campaign.name : 'none'}`,
              ),
              to: 'campaign',
            }]
            : []),
        ],
      },
      campaign: {
        title: L('战役', 'Campaign'),
        note: L('战役 = 在当前世界场景上即时叠加飞船 / AI 行为 / 舰队 HUD（JSON 文件，可随时切换或关闭）',
          'Campaign = hot-load ships / AI behavior / fleet HUD on top of the current world (JSON, switchable anytime)'),
        items: [
          {
            k: '1',
            label: L('无（关闭战役，恢复默认）', 'None (disable campaign, defaults)'),
            on: !s.campaign?.active,
            run: () => this.actions.campaignApply?.(null),
          },
          ...(s.campaign?.list ?? []).slice(0, 8).map((c, i) => ({
            k: String(i + 2),
            label: `${c.name} · +${c.missingCount ? (c.installedCount ?? c.shipCount) : c.shipCount} ${L('艘', 'ships')}${c.missingCount ? L(`（缺 ${c.missingCount} 跳过）`, ` (${c.missingCount} skipped)`) : ''}`,
            on: s.campaign?.activeId === c.id,
            dot: true,
            title: c.description || '',
            run: () => this.actions.campaignApply?.(c.id),
          })),
        ],
      },
      comm: {
        title: L('通信', 'Communications'),
        note: L(
          `呼叫（暂仅音效）· 红色警报 ${s.redAlert ? '开' : '关'}（R）· 舰体低于 40% 自动循环红警 · 40 km 内出现敌舰自动黄警`,
          `Hail (sound only) · Red alert ${s.redAlert ? 'on' : 'off'} (R) · hull <40% auto red-alert loop · enemy within 40 km auto yellow alert`,
        ),
        items: [
          { k: '1', label: L('呼叫', 'Hail'), run: () => this.actions.hail?.() },
          {
            k: '2',
            label: s.redAlert ? L('红色警报 · 开（R）', 'Red alert · on (R)') : L('红色警报 · 关（R）', 'Red alert · off (R)'),
            on: !!s.redAlert,
            run: () => this.actions.redAlert?.(),
          },
        ],
      },
      fleet: {
        title: L('舰队', 'Fleet'),
        note: L('输入要集结的友舰数量后按回车（自动选最近的 N 艘）；要手动挑哪几艘请在星图点「选舰」',
          'Type how many ships to rally, then Enter (nearest N); to hand-pick, use "Select" on the star map'),
        items: [
          {
            k: '1',
            label: L('集结数量（回车确认）', 'Rally count (Enter to confirm)'),
            input: {
              mode: 'int', label: L('集结数量', 'Rally count'), def: 3,
              confirm: L('集结', 'Rally'), commit: (v) => this.actions.fleetRally?.(v),
            },
          },
          { k: '2', label: L('解散编队', 'Disband fleet'), run: () => this.actions.fleetDisband?.() },
        ],
      },
      engine: {
        title: L('引擎', 'Engines'),
        note: L(`当前：${engineNow}`, `Current: ${engineNow}`),
        items: [
          { k: '1', label: L('停档 / 制动', 'All stop / brake'), run: () => this.actions.stop() },
          { k: '2', label: L('脉冲驱动（O/L 档位）', 'Impulse drive (O/L gears)'), run: () => this.actions.mode('normal'), on: s.impulseMode !== 'high' },
          { k: '3', label: L('高速脉冲', 'High impulse'), to: 'impulse', on: s.impulseMode === 'high' },
          { k: '4', label: L('曲速', 'Warp'), to: 'warp', on: s.warpActive || s.warpPending },
          { k: '5', label: L('自动降落（最近星球）', 'Auto-land (nearest body)'), run: () => this.actions.land?.() },
        ],
      },
      impulse: {
        title: L('高速脉冲', 'High Impulse'),
        note: L(`当前：${levelText}${s.braking ? '（制动中）' : ''} · 1–7 前进档 · 8 倒档 · 9 停档 · O 加 / L 减`,
          `Current: ${levelText}${s.braking ? ' (braking)' : ''} · 1–7 ahead · 8 reverse · 9 stop · O up / L down`),
        items: [
          ...[1, 2, 3, 4, 5, 6, 7].map((n) => ({
            k: String(n), label: L(`第 ${n} 档`, `Gear ${n}`),
            on: s.impulseMode === 'high' && s.impulseActive && gear === n,
            run: () => this.actions.gear(n),
          })),
          { k: '8', label: L('倒档（1–7 档对称）', 'Reverse (gears 1–7)'), to: 'impulseRev' },
          { k: '9', label: L('停档 / 制动', 'All stop / brake'), on: s.impulseMode === 'high' && gear === 0, run: () => this.actions.gear(0) },
        ],
      },
      impulseRev: {
        title: L('高速脉冲 · 倒档', 'High Impulse · Reverse'),
        note: L(`当前：${levelText}${s.braking ? '（制动中）' : ''} · 与前进 1–7 档同速反向 · O 加 / L 减`,
          `Current: ${levelText}${s.braking ? ' (braking)' : ''} · same speed as ahead 1–7, reversed · O up / L down`),
        items: [
          ...[1, 2, 3, 4, 5, 6, 7].map((n) => ({
            k: String(n), label: L(`倒档第 ${n} 档`, `Reverse gear ${n}`),
            on: s.impulseMode === 'high' && s.impulseActive && gear === -n,
            run: () => this.actions.gear(-n),
          })),
          { k: '9', label: L('停档 / 制动', 'All stop / brake'), on: s.impulseMode === 'high' && gear === 0, run: () => this.actions.gear(0) },
        ],
      },
      warp: {
        title: L('曲速', 'Warp'),
        note: L(`因子 ${s.warpFactor} · ${fmtSpeed(warpSpeed(s.warpFactor))} · ${warpNow}`,
          `Factor ${s.warpFactor} · ${fmtSpeed(warpSpeed(s.warpFactor))} · ${warpNow}`),
        items: [
          {
            k: '1', label: L('曲速因子', 'Warp factor'),
            input: { mode: 'decimal', confirm: L('保存', 'Save'), commit: (v) => this.actions.warpFactor(v) },
          },
          {
            k: '2',
            label: (s.warpActive || s.warpPending) ? L('退出曲速（Z）', 'Exit warp (Z)') : L('启动曲速（Z）', 'Engage warp (Z)'),
            on: s.warpActive || s.warpPending,
            run: () => this.actions.warpToggle(),
          },
        ],
      },
      weapons: {
        title: L('武器', 'Weapons'),
        note: L(
          `${s.manualAim ? '手动瞄准 · 鼠标指向即射向' : (s.lock ? `锁定：${s.lockName} · ${fmtKm(s.lockDist)}` : '未锁定目标（在视野中点击飞船即可锁定）')}`
            + ` · 脉冲${!s.hasPulse ? '未安装' : (s.pulseState === 'burst' ? '点射中' : (s.pulseState === 'cooldown' ? `冷却 ${s.pulseCd.toFixed(1)}s` : `能量 ${s.pulseEnergy}`))}`,
          `${s.manualAim ? 'Manual aim · fire toward the cursor' : (s.lock ? `Locked: ${s.lockName} · ${fmtKm(s.lockDist)}` : 'No target locked (click a ship in view to lock)')}`
            + ` · Pulse ${!s.hasPulse ? 'not installed' : (s.pulseState === 'burst' ? 'bursting' : (s.pulseState === 'cooldown' ? `cooldown ${s.pulseCd.toFixed(1)}s` : `energy ${s.pulseEnergy}`))}`,
        ),
        items: [
          { k: '1', label: s.hasPhaser ? L('相位炮（Space）', 'Phasers (Space)') : L('相位炮 · 未安装', 'Phasers · not installed'), run: () => this.actions.phaser() },
          { k: '2', label: s.hasTorpedo ? L('鱼雷（E）', 'Torpedoes (E)') : L('鱼雷 · 未安装', 'Torpedoes · not installed'), run: () => this.actions.torpedo() },
          { k: '3', label: s.hasPulse ? L('脉冲炮（Q）· 前向点射', 'Pulse cannon (Q) · forward burst') : L('脉冲炮 · 未安装', 'Pulse cannon · not installed'), run: () => this.actions.pulse() },
          { k: '4', label: L('解除锁定（`）', 'Clear lock (`)'), run: () => this.actions.clearLock() },
          { k: '5', label: s.manualAim ? L('关闭手动瞄准（N）', 'Manual aim off (N)') : L('开启手动瞄准（N）', 'Manual aim on (N)'), on: s.manualAim, run: () => this.actions.manualAim() },
          {
            k: '6',
            label: s.emitterMode
              ? L(`并发光束（回车确认）· ${s.salvoLimit} · 本舰上限 ${s.salvoMaxPoints}（发射点）`,
                `Concurrent beams (Enter) · ${s.salvoLimit} · ship cap ${s.salvoMaxPoints} (emitter points)`)
              : L(`并发光束（回车确认）· ${s.salvoLimit} · 本舰上限 ${s.salvoMaxPoints}（环阵列）`,
                `Concurrent beams (Enter) · ${s.salvoLimit} · ship cap ${s.salvoMaxPoints} (ring array)`),
            input: {
              mode: 'int', label: L('并发光束数', 'Concurrent beams'), def: s.salvoLimit,
              confirm: L('保存', 'Save'), commit: (v) => this.actions.salvoLimit(v),
            },
          },
          { k: '7', label: L(`强制友军交火（测试）${s.allowFriendlyFire ? ' · 开' : ' · 关'}`, `Forced friendly fire (test) ${s.allowFriendlyFire ? '· on' : '· off'}`), on: !!s.allowFriendlyFire, run: () => this.actions.allowFriendlyFire?.() },
          { k: '8', label: L('一键打残队友（测试 · 舰体 10%）', 'Cripple fleet ships (test · 10% hull)'), run: () => this.actions.crippleFleet?.() },
          { k: '9', label: L('一键导出日志', 'Export log'), run: () => this.actions.exportLog?.() },
        ],
      },
      nav: {
        title: L('导航', 'Navigation'),
        note: L(
          `${s.orbitHold ? `${s.orbitPinned ? '定点锚泊' : '当前圆轨道'} ${Math.round(s.orbitAltKm)} km · ` : ''}`
            + `自动选择最近星球（${s.orbitBody ?? '星球'}） · 默认 ${CONFIG.orbit.defaultAlt_km} km`
            + ` · 最低 ${CONFIG.orbit.minAlt_km} km`
            + (s.autoText ? ` · ${s.autoText}` : ''),
          `${s.orbitHold ? `${s.orbitPinned ? 'Pinned' : 'Orbit'} ${Math.round(s.orbitAltKm)} km · ` : ''}`
            + `Auto-select nearest body (${s.orbitBody ?? 'planet'}) · default ${CONFIG.orbit.defaultAlt_km} km`
            + ` · min ${CONFIG.orbit.minAlt_km} km`
            + (s.autoText ? ` · ${s.autoText}` : ''),
        ),
        items: [
          { k: '1', label: L(`进入星球轨道（${s.orbitBody ?? '最近星球'} · ${s.orbitSetKm} km）`, `Enter orbit (${s.orbitBody ?? 'nearest body'} · ${s.orbitSetKm} km)`), run: () => this.actions.orbitStart() },
          {
            k: '2', label: L('设定轨道高度', 'Set orbit altitude'),
            input: { mode: 'int', confirm: L('保存', 'Save'), def: s.orbitSetKm, commit: (v) => this.actions.orbitAlt(v) },
          },
          { k: '3', label: L('脱离轨道', 'Leave orbit'), run: () => this.actions.orbitStop() },
          { k: '4', label: L('拦截锁定目标（高速脉冲）', 'Intercept target (high impulse)'), run: () => this.actions.intercept() },
          { k: '5', label: L('曲速拦截锁定目标', 'Warp-intercept target'), run: () => this.actions.warpIntercept?.() },
          { k: '6', label: s.velSync ? L(`取消速度同步（M）· ${s.velSync.name}`, `Cancel velocity sync (M) · ${s.velSync.name}`) : L('速度同步（M）', 'Velocity sync (M)'), on: !!s.velSync, run: () => this.actions.matchVel() },
          // 虫洞：1000 km 内出现，自动驾驶只负责对准盘面并飞入（开启由距离决定）
          ...(s.wormhole?.visible
            ? [{
              k: '7',
              label: L(`自动驾驶穿越虫洞（${fmtKm(s.wormhole.dist)}）`, `Auto-fly through wormhole (${fmtKm(s.wormhole.dist)})`),
              run: () => this.actions.wormholeGo?.(),
            }]
            : []),
        ],
      },
      system: {
        title: L('系统', 'Systems'),
        note: L(
          `时间 ${s.timeAccel}× · 按键音效 ${s.soundOn ? '开' : '关'} · AI ${s.dev?.frozen ? '已冻结' : '运行中'}`
            + (s.dev?.worldName ? ` · 世界 ${s.dev.worldName}` : ''),
          `Time ${s.timeAccel}× · Key sounds ${s.soundOn ? 'on' : 'off'} · AI ${s.dev?.frozen ? 'frozen' : 'running'}`
            + (s.dev?.worldName ? ` · World ${s.dev.worldName}` : ''),
        ),
        items: [
          { k: '1', label: L('时间倍率（= / -）', 'Time scale (= / -)'), input: { mode: 'int', commit: (v) => this.actions.time(v) } },
          { k: '2', label: L('相机复位（/）', 'Reset camera (/)'), run: () => this.actions.camReset() },
          { k: '3', label: L(`碰撞代理 ${s.colliders ? '开' : '关'}`, `Colliders ${s.colliders ? 'on' : 'off'}`), on: s.colliders, run: () => this.actions.colliders() },
          { k: '4', label: L(`船头轴线 ${s.noseAxis ? '开' : '关'}（G）`, `Nose axis ${s.noseAxis ? 'on' : 'off'} (G)`), on: s.noseAxis, run: () => this.actions.noseAxis() },
          { k: '5', label: L(`按键音效 ${s.soundOn ? '开' : '关'}`, `Key sounds ${s.soundOn ? 'on' : 'off'}`), on: s.soundOn, run: () => this.actions.sound() },
          { k: '6', label: L(`视角 · ${s.cameraMode === 'lag' ? '柔性跟随' : s.cameraMode === 'free' ? '不跟随姿态' : '刚性跟随'}`, `Camera · ${s.cameraMode === 'lag' ? 'Lag follow' : s.cameraMode === 'free' ? 'No attitude follow' : 'Rigid follow'}`), on: s.cameraMode === 'lag', run: () => this.actions.cameraMode() },
          {
            k: '7',
            label: s.interior?.available
              ? (s.interior.on ? L('室内视角 · 室内（I）', 'Interior view · inside (I)') : L('室内视角 · 室外（I）', 'Interior view · outside (I)'))
              : L('室内视角 · 本舰未配置内饰', 'Interior view · not configured'),
            on: !!s.interior?.on,
            run: () => this.actions.interiorView?.(),
          },
          {
            k: '8',
            label: s.dev?.enabled
              ? L('开发人员选项 · 开（再按关闭）', 'Developer options · on (press again to close)')
              : L('开发人员选项 · 关', 'Developer options · off'),
            on: !!s.dev?.enabled,
            run: () => this._toggleDev(s),
          },
          {
            k: '9',
            cls: 'ops-trunc',
            label: s.bgm?.count
              ? L(`背景音乐 · ${s.bgm.current}`, `Music · ${s.bgm.current}`)
              : L('背景音乐 · 无曲目', 'Music · no tracks'),
            title: s.bgm?.current ? L(`当前背景音乐：${s.bgm.current}`, `Current BGM: ${s.bgm.current}`) : '',
            on: !!s.bgm?.playing,
            to: () => { this.actions.bgmRefresh?.(); return 'music'; },
          },
        ],
      },
      dev: {
        title: L('开发人员选项', 'Developer options'),
        note: (() => {
          const d = s.dev ?? {};
          const parts = [
            L(`当前世界：${d.worldName || '未命名'}`, `World: ${d.worldName || 'untitled'}`),
            d.frozen
              ? L('AI 已冻结（轨道公转继续）', 'AI frozen (orbits continue)')
              : L('AI 运行中', 'AI running'),
          ];
          if (d.saveConfirm) parts.push(L('再按 2 确认覆盖当前世界', 'Press 2 again to overwrite'));
          if (d.busy) parts.push(L('正在保存…', 'Saving…'));
          parts.push(L('再按 8 关闭开发人员选项', 'Press 8 again to turn developer options off'));
          return parts.join(' · ');
        })(),
        items: [
          {
            k: '1',
            label: s.dev?.frozen
              ? L('冻结所有 AI 行为 · 开（停在原地，轨道照常）', 'Freeze all AI · on (hold position, orbits continue)')
              : L('冻结所有 AI 行为 · 关', 'Freeze all AI · off'),
            on: !!s.dev?.frozen,
            run: () => this.actions.toggleFreeze?.(),
          },
          {
            k: '2',
            cls: 'ops-trunc',
            label: s.dev?.saveConfirm
              ? L('再次按 2 确认覆盖当前世界', 'Press 2 again to overwrite current world')
              : L('保存场景到当前世界（需二次确认）', 'Save scene to current world (confirm required)'),
            on: !!s.dev?.saveConfirm,
            run: () => this.actions.saveCurrent?.(),
          },
          {
            k: '3',
            label: L('另存为世界…', 'Save scene as world…'),
            run: () => this.actions.saveAs?.(),
          },
          {
            k: '4',
            label: L(`锁定友舰 ${s.allowLockFriendly ? '开' : '关'}（永久保存）`, `Lock friendly ${s.allowLockFriendly ? 'on' : 'off'} (saved)`),
            on: !!s.allowLockFriendly,
            run: () => this.actions.allowLockFriendly?.(),
          },
          {
            k: '5',
            label: s.dev?.hudTools
              ? L('帧率显示与布光按钮 · 开', 'FPS readout & lighting button · on')
              : L('帧率显示与布光按钮 · 关', 'FPS readout & lighting button · off'),
            on: !!s.dev?.hudTools,
            run: () => this.actions.toggleDevHud?.(),
          },
          {
            k: '6',
            label: L('一键打残队友（测试 · 舰体 10%）', 'Cripple fleet ships (test · 10% hull)'),
            run: () => this.actions.crippleFleet?.(),
          },
          {
            k: '7',
            label: L('一键导出日志', 'Export log'),
            run: () => this.actions.exportLog?.(),
          },
          {
            k: '9',
            label: L('地形诊断（导出日志到桌面）', 'Terrain diagnostics (export log)'),
            run: () => this.actions.exportLog?.(),
          },
          {
            k: '8',
            label: L('开发人员选项 · 开（再按关闭）', 'Developer options · on (press again to close)'),
            on: true,
            run: () => this._toggleDev(s),
          },
        ],
      },
      music: {
        title: L('背景音乐', 'Music'),
        note: (() => {
          const b = s.bgm ?? {};
          const pct = Math.round((b.volume ?? 0) * 100);
          if (b.error) return L(`♪ ${b.error}`, `♪ ${b.error}`);
          if (!b.count) {
            return L(`♪ music 文件夹为空 · 放入音频文件后按 4 刷新 · ${b.dir || 'music'}`,
              `♪ music folder is empty · drop audio files then press 4 to rescan · ${b.dir || 'music'}`);
          }
          return L(
            `♪ 正在播放：${b.current}${b.loading ? '（加载中…）' : ''} · 共 ${b.count} 首 · 音量 ${pct}%`,
            `♪ Now playing: ${b.current}${b.loading ? ' (loading…)' : ''} · ${b.count} tracks · Volume ${pct}%`,
          );
        })(),
        items: [
          {
            k: '1',
            cls: 'ops-trunc',
            label: s.bgm?.next
              ? L(`下一首 · ${s.bgm.next}`, `Next · ${s.bgm.next}`)
              : L('下一首（无可切换曲目）', 'Next (no track)'),
            title: s.bgm?.next ? L(`切到下一首：${s.bgm.next}`, `Play next: ${s.bgm.next}`) : '',
            run: () => this.actions.bgmNext?.(),
          },
          {
            k: '2',
            label: L(`音量 ${Math.round((s.bgm?.volume ?? 0) * 100)}%`, `Volume ${Math.round((s.bgm?.volume ?? 0) * 100)}%`),
            title: L('弹出滑动条调节背景音乐音量', 'Open slider to adjust BGM volume'),
            run: () => this.actions.bgmVolumeOpen?.(),
          },
          {
            k: '3',
            label: L('打开音乐文件夹', 'Open music folder'),
            title: s.bgm?.dir || '',
            run: () => this.actions.bgmOpenFolder?.(),
          },
          {
            k: '4',
            label: L('重新扫描', 'Rescan'),
            title: L('重新扫描 music 文件夹（新放入的音频会直接识别）', 'Rescan music folder (picks up newly added files)'),
            run: () => this.actions.bgmRefresh?.(),
          },
        ],
      },
      dock: {
        title: L('对接', 'Docking'),
        note: (() => {
          const d = s.dock ?? {};
          if (d.docked) {
            return L(
              `停靠于 ${d.docked.name} · 对方 ${d.docked.portIndex + 1}号口`
                + (d.docked.myPortName ? ` · 本舰 ${d.docked.myPortName}` : ''),
              `Docked at ${d.docked.name} · their port ${d.docked.portIndex + 1}`
                + (d.docked.myPortName ? ` · this ship: ${d.docked.myPortName}` : ''),
            );
          }
          if (d.approaching) return L('自动对接中 · 手动姿态键可中止', 'Auto-docking · any attitude key cancels');
          const ports = d.myPorts ?? [];
          if (ports.length) {
            const used = ports.filter((p) => p.occupied).length;
            return L(`本舰 ${ports.length} 口 · 已用 ${used} · 绿点空闲 / 红点占用 · 先选口再选目标`,
              `${ports.length} ports · ${used} in use · green free / red busy · pick a port, then a target`);
          }
          if (d.targets?.length) return L(`本舰无对接口 · 船头贴靠 · 5000 m 内 ${d.targets.length} 个目标`,
            `No ports on this ship · nose docking · ${d.targets.length} targets within 5000 m`);
          if (d.nearest) return L(`5000 m 内无目标 · 最近 ${d.nearest.name} ${fmtKm(d.nearest.dist)}`,
            `No targets within 5000 m · nearest ${d.nearest.name} ${fmtKm(d.nearest.dist)}`);
          return L('5000 m 内无可对接目标', 'No dockable target within 5000 m');
        })(),
        items: (() => {
          const d = s.dock ?? {};
          const items = [];
          // 对接双方都能解除：本舰停靠于母舰 → 解除自己；子船停靠在本舰（含空间站）→ 按口逐个放出
          if (d.docked) {
            items.push({
              label: L(
                `解除对接（${d.docked.name}${d.docked.myPortName ? ` · 本舰${d.docked.myPortName}` : ''}）`,
                `Undock (${d.docked.name}${d.docked.myPortName ? ` · this ship: ${d.docked.myPortName}` : ''})`,
              ),
              run: () => this.actions.undock(),
            });
          }
          for (const c of d.children ?? []) {
            items.push({
              label: L(`${c.portName} · 解除对接（${c.name}）`, `${c.portName} · Undock (${c.name})`),
              run: () => this.actions.undockChild(c.id),
            });
          }
          if (d.approaching) items.push({ label: L('中止自动对接', 'Cancel auto-docking'), run: () => this.actions.dockCancel() });
          if (!d.docked && !d.approaching) {
            const ports = d.myPorts ?? [];
            if (ports.length) {
              // 每个口只占一个紧凑芯片：编号 + 绿点（空闲）/ 红点（占用），一排尽量多塞；
              // 空闲 → 选目标；被子船占用 → 按对应数字直接解除。详情都在悬停提示里
              for (const p of ports) {
                if (p.occupied) {
                  items.push({
                    label: String(p.index + 1),
                    cls: 'ops-port busy',
                    title: L(`${p.name} · 已停靠 ${p.occupied.name}（按对应数字解除对接）`,
                      `${p.name} · docked with ${p.occupied.name} (press its number to undock)`),
                    run: () => this.actions.undockChild(p.occupied.id),
                  });
                } else {
                  items.push({
                    label: String(p.index + 1),
                    cls: 'ops-port free',
                    title: L(`${p.name} · 空闲 → 选择对接目标`, `${p.name} · Free → choose a target`),
                    to: () => { this.actions.dockPickMyPort(p.index); return 'dockTargets'; },
                  });
                }
              }
            } else {
              for (const t of d.targets ?? []) items.push(targetItem(t));
            }
          }
          if (s.switchOptions?.length && !d.approaching) items.push({ label: L('切换飞船', 'Switch Ship'), to: 'switch' });
          return items.slice(0, 9).map((it, i) => ({ ...it, k: String(i + 1) }));
        })(),
      },
      dockTargets: {
        title: L(`对接目标 · 本舰 ${s.dock?.myPort?.name ?? '船头'}`,
          `Docking target · this ship: ${s.dock?.myPort?.name ?? 'nose'}`),
        note: (() => {
          const d = s.dock ?? {};
          if (d.targets?.length) return L(`5000 m 内 ${d.targets.length} 个目标 · 选目标后再选对方对接口`,
            `${d.targets.length} targets within 5000 m · pick a target, then their port`);
          if (d.nearest) return L(`5000 m 内无目标 · 最近 ${d.nearest.name} ${fmtKm(d.nearest.dist)}`,
            `No targets within 5000 m · nearest ${d.nearest.name} ${fmtKm(d.nearest.dist)}`);
          return L('5000 m 内无可对接目标', 'No dockable target within 5000 m');
        })(),
        items: (s.dock?.targets ?? []).slice(0, 9).map((t, i) => ({
          ...targetItem(t),
          k: String(i + 1),
        })),
      },
      dockPorts: {
        title: L(`对接口 · ${s.dock?.selected?.name ?? '—'}`, `Docking port · ${s.dock?.selected?.name ?? '—'}`),
        note: s.dock?.selected
          ? L(`本舰 ${s.dock?.myPort?.name ?? '船头'} → ${fmtKm(s.dock.selected.dist)} · 绿点空闲 / 红点占用 · 选口后自动平滑接近`,
            `This ship ${s.dock?.myPort?.name ?? 'nose'} → ${fmtKm(s.dock.selected.dist)} · green free / red busy · pick a port for a smooth auto-approach`)
          : L('返回上一级重新选择目标', 'Go back and pick a target again'),
        // 对方每个口同样只显示「编号 + 红绿点」，详情（口名 / 占用者 / 半径）在悬停提示里
        items: (s.dock?.selected?.ports ?? []).slice(0, 9).map((p, i) => ({
          k: String(i + 1),
          label: String(p.index + 1),
          cls: 'ops-port ' + (p.occupied ? 'busy' : 'free'),
          title: p.occupied
            ? L(`${p.name} · 已停靠 ${p.occupied.name}（不可用）`, `${p.name} · occupied by ${p.occupied.name} (unavailable)`)
            : L(`${p.name} · 空闲 · 半径 ${Math.round(p.radius_m ?? 0)} m`, `${p.name} · free · radius ${Math.round(p.radius_m ?? 0)} m`),
          run: () => this.actions.dockStart(p.index),
        })),
      },
      switch: {
        title: L('切换飞船', 'Switch Ship'),
        note: L('可切到母船，以及停靠在本舰上的子船', 'Switch to the parent ship or any child docked to this ship'),
        items: (s.switchOptions ?? []).slice(0, 9).map((o, i) => ({
          k: String(i + 1),
          label: L(`${o.role === 'parent' ? '母船' : '子船'} · ${o.name}`,
            `${o.role === 'parent' ? 'Parent' : 'Child'} · ${o.name}`)
            + (o.role === 'child' ? L(`（${(o.port ?? 0) + 1}号口）`, ` (port ${(o.port ?? 0) + 1})`) : ''),
          run: () => this.actions.switchTo(o.id),
        })),
      },
    };
  }
}
