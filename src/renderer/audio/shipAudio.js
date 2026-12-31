// 曲速音效层（纯 2D、不做距离衰减）：进入/退出一次性音 + 引擎巡航 / RCS 循环音
// 淡入淡出全部用 GainNode 包络实现，避免爆音；循环音重复调用 setLoop(true) 不会重启。
import { CONFIG } from '../../shared/config.js';
import { resolveShipAudioUrl } from '../../shared/ship/shipConfig.js';

const COMBAT_KEYS = ['phaser', 'phaserEmitter', 'torpedoLaunch', 'torpedoHit', 'pulse'];

export class ShipAudio {
  constructor(cfg = CONFIG.audio) {
    this.cfg = cfg;
    this.ctx = null;
    this.master = null;
    this.buffers = new Map();
    this.loops = new Map();      // name -> { src, gain, on }
    this.combat = new Map();     // 玩家舰的 phaser / torpedoLaunch / torpedoHit -> AudioBuffer|null
    this.combatSets = new Map(); // setKey -> Map(name -> AudioBuffer|null)：AI 舰按各自配置的武器音效集
    this._combatSetPromises = new Map();
    this._shipSetKeys = new WeakMap(); // def 对象 -> setKey（同一 URL 组合只解码一次）
    this._initPromise = null;
    this._urlCache = new Map();  // url -> AudioBuffer
    this.phaserSrc = null;
    this.torpedoSrc = null;
    this.pulseSrc = null;
    this._tractorNode = null;
    this._tractorBuf = null;
    this._tractorUrl = '';
    this._tractorToken = 0;
    this._tractorWanted = false;
    this.ready = false;
    this._warned = new Set();
  }

  init() {
    if (!this._initPromise) this._initPromise = this._initImpl();
    return this._initPromise;
  }

  async _initImpl() {
    if (!this.cfg?.enabled) return;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new Ctx({ latencyHint: 'interactive' });
      this.master = this.ctx.createGain();
      this.master.gain.value = this.cfg.masterVolume ?? 1;
      // 限幅器：鱼雷发射音量按设定可以 >1，这里防止叠加时爆音
      this.limiter = this.ctx.createDynamicsCompressor();
      this.limiter.threshold.value = -6;
      this.limiter.knee.value = 4;
      this.limiter.ratio.value = 16;
      this.limiter.attack.value = 0.003;
      this.limiter.release.value = 0.24;
      this.master.connect(this.limiter);
      this.limiter.connect(this.ctx.destination);
    } catch (e) {
      console.warn('AUDIO_CTX_FAIL ' + (e?.message || e));
      return;
    }
    const entries = Object.entries(this.cfg.sources || {});
    await Promise.all(entries.map(async ([name, url]) => {
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const buf = await this.ctx.decodeAudioData(await res.arrayBuffer());
        this.buffers.set(name, buf);
      } catch (e) {
        console.warn('AUDIO_LOAD_FAIL ' + name + ' :: ' + (e?.message || e));
      }
    }));
    this.ready = true;
    console.log('AUDIO_READY ' + JSON.stringify([...this.buffers.keys()]));
  }

  /** 浏览器自动播放策略：首次用户按键/点击后恢复 AudioContext */
  resume() {
    if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume();
  }

  /** 一次性音效（进入/退出）：淡入后自然播完，不截断；可覆盖音量/起音时间 */
  play(name, volOverride = null, fadeOverride = null) {
    if (!this.ctx || !this.buffers.has(name)) return;
    this.resume();
    const buf = this.buffers.get(name);
    const vol = volOverride ?? this.cfg.volume?.[name] ?? 0.8;
    const fade = fadeOverride ?? this.cfg.fade?.oneShotIn_s ?? 0.12;
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    const g = this.ctx.createGain();
    const t0 = this.ctx.currentTime;
    g.gain.setValueAtTime(0, t0);
    g.gain.linearRampToValueAtTime(vol, t0 + fade);
    src.connect(g).connect(this.master);
    src.start(t0);
    src.onended = () => { try { g.disconnect(); } catch { /* 已断开 */ } };
  }

  /** 循环音（engine / rcs）：同一时刻只有一条，重复 on 不重启 */
  setLoop(name, on) {
    if (!this.ctx || !this.buffers.has(name)) return;
    const cur = this.loops.get(name);
    if (on) {
      this.resume();
      if (cur?.on) return;
      if (cur) {                       // 正在淡出 → 取消停止并淡回
        cur.on = true;
        cur.gain.gain.cancelScheduledValues(this.ctx.currentTime);
        cur.gain.gain.setTargetAtTime(this.cfg.volume?.[name] ?? 0.4, this.ctx.currentTime, 0.12);
        return;
      }
      const buf = this.buffers.get(name);
      const src = this.ctx.createBufferSource();
      src.buffer = buf;
      src.loop = true;
      const g = this.ctx.createGain();
      const t0 = this.ctx.currentTime;
      const vol = this.cfg.volume?.[name] ?? 0.4;
      g.gain.setValueAtTime(0, t0);
      g.gain.linearRampToValueAtTime(vol, t0 + (this.cfg.fade?.loopIn_s ?? 0.3));
      src.connect(g).connect(this.master);
      src.start(t0);
      this.loops.set(name, { src, gain: g, on: true });
    } else if (cur?.on) {
      cur.on = false;
      const t0 = this.ctx.currentTime;
      const fade = this.cfg.fade?.loopOut_s ?? 0.25;
      cur.gain.gain.cancelScheduledValues(t0);
      cur.gain.gain.setValueAtTime(cur.gain.gain.value, t0);
      cur.gain.gain.linearRampToValueAtTime(0, t0 + fade);
      cur.src.stop(t0 + fade + 0.02);
      this.loops.delete(name);
    }
  }

  // ---------------------------------------------------------------- 牵引光束循环音（按舰配置取音效，首尾交叉淡化后无缝循环）
  _makeSeamlessLoopBuffer(buf) {
    const sr = buf.sampleRate;
    const N = buf.length;
    const F = Math.min(Math.floor(sr * 0.03), Math.floor(N / 4));
    if (F < 8) return buf;
    const out = this.ctx.createBuffer(buf.numberOfChannels, N - F, sr);
    for (let c = 0; c < buf.numberOfChannels; c++) {
      const src = buf.getChannelData(c);
      const dst = out.getChannelData(c);
      for (let i = 0; i < N - F; i++) {
        if (i < F) {
          // 等功率交叉淡化：尾部旧段淡出、头部新段淡入，首尾衔接处连续无爆音/无空隙
          const w = (i / F) * Math.PI * 0.5;
          dst[i] = src[i] * Math.sin(w) + src[N - F + i] * Math.cos(w);
        } else {
          dst[i] = src[i];
        }
      }
    }
    return out;
  }

  async _tractorBufferFor(def) {
    if (!this.ctx) return null;
    const url = resolveShipAudioUrl(def, 'tractor', (msg) => this._warnOnce('tractor', msg));
    if (this._tractorUrl === url && this._tractorBuf) return this._tractorBuf;
    const raw = await this._loadUrl(url);
    const buf = this._makeSeamlessLoopBuffer(raw);
    this._tractorUrl = url;
    this._tractorBuf = buf;
    return buf;
  }

  /** 开启牵引循环音：AudioBufferSourceNode.loop=true + 交叉淡化缓冲，循环处零间隙 */
  async startTractorLoop(def) {
    const token = ++this._tractorToken;
    this._tractorWanted = true;
    await this.init();
    if (!this.ctx || !this.master) return;
    this.resume();
    let buf = null;
    try {
      buf = await this._tractorBufferFor(def);
    } catch (e) {
      this._warnOnce('tractor:fail', 'AUDIO_TRACTOR_FAIL ' + (e?.message || e));
      return;
    }
    if (!buf || token !== this._tractorToken || !this._tractorWanted) return;
    this._stopTractorNode(0.08);
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    const g = this.ctx.createGain();
    const t0 = this.ctx.currentTime;
    const tv = Number(def?.audio?.tractorVolume);
    const vol = Number.isFinite(tv)
      ? Math.min(1, Math.max(0, tv))
      : (this.cfg.volume?.tractor ?? 0.55);
    g.gain.setValueAtTime(0, t0);
    g.gain.linearRampToValueAtTime(vol, t0 + 0.18);
    src.connect(g).connect(this.master);
    src.start(t0);
    this._tractorNode = { src, gain: g };
    src.onended = () => {
      if (this._tractorNode?.src === src) this._tractorNode = null;
    };
  }

  _stopTractorNode(fade = 0.25) {
    const node = this._tractorNode;
    if (!node || !this.ctx) return;
    this._tractorNode = null;
    const t0 = this.ctx.currentTime;
    try {
      node.gain.gain.cancelScheduledValues(t0);
      node.gain.gain.setValueAtTime(Math.max(0.0001, node.gain.gain.value), t0);
      node.gain.gain.linearRampToValueAtTime(0, t0 + fade);
      node.src.stop(t0 + fade + 0.03);
    } catch { /* 已停止 */ }
  }

  stopTractorLoop(fade = 0.25) {
    this._tractorToken++;
    this._tractorWanted = false;
    this._stopTractorNode(fade);
  }

  /** 一次性音效的实际时长（秒）：隐形过渡时长就按它算；没加载到音频时用兜底值 */
  clipDuration(name, fallback = 2.2) {
    return this.buffers.get(name)?.duration ?? fallback;
  }

  stopAll() {
    this.stopTractorLoop(0.05);
    for (const [name, l] of this.loops) {
      try { l.src.stop(); } catch { /* 已停止 */ }
      this.loops.delete(name);
    }
  }

  // ---------------------------------------------------------------- 武器音效
  _warnOnce(key, msg) {
    if (this._warned.has(key)) return;
    this._warned.add(key);
    console.warn(msg);
  }

  async _loadUrl(url) {
    if (this._urlCache.has(url)) return this._urlCache.get(url);
    const res = await fetch(url);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const buf = await this.ctx.decodeAudioData(await res.arrayBuffer());
    this._urlCache.set(url, buf);
    return buf;
  }

  /** 按飞船配置预载武器音效；失败/为空时静默回退，但只提示一次 */
  async prepareCombat(def, resolveUrl) {
    if (!this.ctx) return;
    const keys = ['phaser', 'phaserEmitter', 'torpedoLaunch', 'torpedoHit', 'pulse'];
    await Promise.all(keys.map(async (key) => {
      const url = resolveUrl(def, key, (msg) => this._warnOnce(key, msg));
      try {
        const buf = await this._loadUrl(url);
        this.combat.set(key, buf);
        console.log('COMBAT_AUDIO ' + key + ' ' + buf.duration.toFixed(3) + 's');
      } catch (e) {
        this.combat.set(key, null);
        this._warnOnce('fail:' + key, `AUDIO_COMBAT_FAIL ${key} :: ${e?.message || e}（使用兜底时长）`);
      }
    }));
  }

  /** 某艘舰的武器音效 URL 组合（与玩家舰同一套规则：编辑器没配的键回落到项目默认资源） */
  _combatUrlsOf(def) {
    const urls = {};
    for (const key of COMBAT_KEYS) urls[key] = resolveShipAudioUrl(def, key);
    return { urls, setKey: COMBAT_KEYS.map((k) => urls[k]).join('|') };
  }

  /**
   * 某艘 AI 舰的武器音效集 key（同步返回，可直接传给 playClip/playWeapon 的 set 参数）。
   * 首次见到该 def 时按需触发加载；URL 组合相同的舰（同型舰 / 都用默认资源）只解码一次。
   */
  combatSetFor(def) {
    if (!def) return null;
    let setKey = this._shipSetKeys.get(def);
    if (setKey === undefined) {
      setKey = this._combatUrlsOf(def).setKey;
      this._shipSetKeys.set(def, setKey);
      void this.prepareCombatFor(def);
    }
    return setKey;
  }

  /** 按某艘舰自己的配置预载武器音效集（AI 舰用；玩家舰仍走 prepareCombat 的 this.combat） */
  async prepareCombatFor(def) {
    if (!def) return null;
    await this.init();
    if (!this.ctx) return null;
    const { urls, setKey } = this._combatUrlsOf(def);
    if (this.combatSets.has(setKey)) return setKey;
    let p = this._combatSetPromises.get(setKey);
    if (!p) {
      p = (async () => {
        const set = new Map();
        await Promise.all(COMBAT_KEYS.map(async (key) => {
          try {
            set.set(key, await this._loadUrl(urls[key]));
          } catch (e) {
            set.set(key, null);
            this._warnOnce('fail:' + urls[key], `AUDIO_COMBAT_FAIL ${key} :: ${e?.message || e}（使用兜底时长）`);
          }
        }));
        this.combatSets.set(setKey, set);
        return setKey;
      })();
      this._combatSetPromises.set(setKey, p);
    }
    try {
      return await p;
    } finally {
      this._combatSetPromises.delete(setKey);
    }
  }

  /** 相位炮光束时长 = 音效长度；没有音效时 6 秒 */
  phaserDuration() {
    return this.combat.get('phaser')?.duration ?? 6;
  }

  /**
   * 通用一次性播放（AI 舰武器音效）：每次新建音源，可任意叠加、互不抢占，
   * 因此不会出现"某艘舰开火后别的舰就哑了"。
   * @param {string} name combat 音效名（phaser / torpedoLaunch / torpedoHit / pulse）
   * @param {number} vol 音量（已含距离衰减）
   * @param {number} cutAt >0 时在该秒数处淡出（相位炮用它压到与光束同长）
   * @param {string|null} setKey 开火舰自己的音效集（combatSetFor(def) 的返回值）；缺省用玩家舰那套
   */
  playClip(name, vol = 0.3, cutAt = 0, setKey = null) {
    const buf = (setKey && this.combatSets.get(setKey)?.get(name)) ?? this.combat.get(name);
    if (!this.ctx || !buf || vol <= 0.002) return null;
    this.resume();
    const t0 = this.ctx.currentTime;
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0, t0);
    g.gain.linearRampToValueAtTime(vol, t0 + 0.015);
    if (cutAt > 0 && cutAt < buf.duration) {
      const fadeStart = Math.max(0.02, cutAt - 0.15);
      g.gain.setValueAtTime(vol, t0 + fadeStart);
      g.gain.linearRampToValueAtTime(0, t0 + cutAt);
      src.start(t0);
      src.stop(t0 + cutAt + 0.02);
    } else {
      src.start(t0);
    }
    src.connect(g).connect(this.master);
    src.onended = () => { try { g.disconnect(); } catch { /* 已断开 */ } };
    // 返回时长与快速淡出句柄（并发预算满时被更高优先级的音效顶掉用）
    const stop = (fade = 0.05) => {
      try {
        const tn = this.ctx.currentTime;
        g.gain.cancelScheduledValues(tn);
        g.gain.setValueAtTime(Math.max(0.0001, g.gain.value), tn);
        g.gain.linearRampToValueAtTime(0, tn + fade);
        src.stop(tn + fade + 0.01);
      } catch { /* 已停止 */ }
    };
    return { duration: buf.duration, stop };
  }

  /**
   * 开始相位炮音效（播放/停止方式，和光束严格同长）。
   * 单点发射 / 相位阵列环现在共用同一个相位炮音效。
   * 音效只播一遍、不循环：循环时 3.9 秒的音频接不上整轮齐射的尾巴，
   * 第二遍刚起头就被收尾淡出，听起来就是「又播一遍却没播完」。
   */
  startPhaser() {
    const buf = this.combat.get('phaser');
    if (!this.ctx || !buf) return this.phaserDuration();
    this.resume();
    this.stopPhaser();
    const t0 = this.ctx.currentTime;
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0, t0);
    g.gain.linearRampToValueAtTime(0.4, t0 + 0.02);
    src.connect(g).connect(this.master);
    src.start(t0);
    // endAt：自然播完的时刻，收尾时用它决定还要不要淡出
    this.phaserSrc = { src, gain: g, endAt: t0 + buf.duration };
    return buf.duration;
  }

  stopPhaser() {
    if (!this.ctx || !this.phaserSrc) return;
    const { src, gain } = this.phaserSrc;
    this.phaserSrc = null;
    const t0 = this.ctx.currentTime;
    // 松手/光束结束：直接截断音频，不做淡出
    try {
      gain.gain.cancelScheduledValues(t0);
      gain.gain.setValueAtTime(0, t0);
      src.stop(t0);
    } catch { /* 已停止 */ }
  }

  /** 脉冲炮一轮时长 = 音效长度；没有音效返回 0（由调用方用配置兜底） */
  pulseDuration() {
    return this.combat.get('pulse')?.duration ?? 0;
  }

  /** 开始脉冲炮音效（整轮播放，返回音效时长；无音效返回 0） */
  startPulse() {
    const buf = this.combat.get('pulse');
    if (!this.ctx || !buf) return 0;
    this.resume();
    this.stopPulse();
    const t0 = this.ctx.currentTime;
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0, t0);
    g.gain.linearRampToValueAtTime(0.55, t0 + 0.02);
    src.connect(g).connect(this.master);
    src.start(t0);
    this.pulseSrc = { src, gain: g };
    return buf.duration;
  }

  stopPulse() {
    if (!this.ctx || !this.pulseSrc) return;
    const { src, gain } = this.pulseSrc;
    this.pulseSrc = null;
    const t0 = this.ctx.currentTime;
    try {
      gain.gain.cancelScheduledValues(t0);
      gain.gain.setValueAtTime(gain.gain.value, t0);
      gain.gain.linearRampToValueAtTime(0, t0 + 0.08);
      src.stop(t0 + 0.1);
    } catch { /* 已停止 */ }
  }

  /** 鱼雷发射：同一个音源复用，新一发打断上一发；音量 2.4 */
  playTorpedoLaunch() {
    const buf = this.combat.get('torpedoLaunch');
    if (!this.ctx || !buf) return;
    this.resume();
    if (this.torpedoSrc) {
      try { this.torpedoSrc.src.stop(); } catch { /* ignore */ }
    }
    const t0 = this.ctx.currentTime;
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0, t0);
    g.gain.linearRampToValueAtTime(2.4, t0 + 0.015);
    src.connect(g).connect(this.master);
    src.start(t0);
    this.torpedoSrc = { src, gain: g };
    src.onended = () => {
      if (this.torpedoSrc?.src === src) this.torpedoSrc = null;
    };
  }

  /** 鱼雷命中：一次性播放，允许叠加 */
  playTorpedoHit() {
    const buf = this.combat.get('torpedoHit');
    if (!this.ctx || !buf) return;
    this.resume();
    const t0 = this.ctx.currentTime;
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0, t0);
    g.gain.linearRampToValueAtTime(0.5, t0 + 0.015);
    src.connect(g).connect(this.master);
    src.start(t0);
    src.onended = () => { try { g.disconnect(); } catch { /* ignore */ } };
  }
}
