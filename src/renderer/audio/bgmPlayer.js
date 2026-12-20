// 背景音乐播放器：循环播放 music/ 文件夹中的音频（多格式），独立音量与曲目选择持久化。
// 使用独立 AudioContext + GainNode，与舰船音效（ShipAudio）互不影响；
// 曲目列表由主进程扫描 music/ 返回，直接往文件夹添加文件后重新扫描即可识别。
import { L } from '../../shared/i18n.js';

const STORE_TRACK = 'bgmTrack';
const STORE_VOLUME = 'bgmVolume';
const DEFAULT_TRACK = '未知歌手 - Solar Serenity.ogg';
const DEFAULT_VOLUME = 0.5;
const AUDIO_URL_BASE = 'app://bundle/music/';

export class BgmPlayer {
  constructor({ onChange = null } = {}) {
    this.onChange = onChange;
    this.ctx = null;
    this.gain = null;
    this.tracks = [];           // [{ file, name }]
    this.dir = '';
    this.currentFile = null;
    this.src = null;            // { src, gain, file }
    this.buffers = new Map();   // file -> AudioBuffer
    this.volume = DEFAULT_VOLUME;
    this.playing = false;
    this.loading = false;
    this.error = '';
    this._token = 0;
    try {
      const raw = localStorage.getItem(STORE_VOLUME);
      if (raw != null && raw !== '') {
        const v = Number(raw);
        if (Number.isFinite(v)) this.volume = Math.max(0, Math.min(1, v));
      }
    } catch { /* localStorage 不可用时保持默认 */ }
  }

  get currentTrack() { return this.tracks.find((t) => t.file === this.currentFile) ?? null; }
  get currentName() { return this.currentTrack?.name ?? '—'; }
  get nextTrack() {
    if (!this.tracks.length) return null;
    const i = this.tracks.findIndex((t) => t.file === this.currentFile);
    if (i < 0) return this.tracks[0];
    return this.tracks[(i + 1) % this.tracks.length];
  }

  async init() {
    this._ensureCtx();
    await this.refresh({ start: true });
  }

  _ensureCtx() {
    if (this.ctx) return;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new Ctx({ latencyHint: 'playback' });
      this.gain = this.ctx.createGain();
      this.gain.gain.value = this.volume;
      this.gain.connect(this.ctx.destination);
    } catch (e) {
      console.warn('BGM_CTX_FAIL ' + (e?.message || e));
    }
  }

  /** 浏览器自动播放策略：首次用户交互后恢复 */
  resume() {
    if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
  }

  _saveTrack(file) {
    try { if (file) localStorage.setItem(STORE_TRACK, file); } catch { /* 忽略 */ }
  }

  _savedTrack() {
    try { return localStorage.getItem(STORE_TRACK); } catch { return null; }
  }

  /** 重新扫描 music/ 文件夹；默认保留当前曲目继续播放，不重启 */
  async refresh({ start = false } = {}) {
    let tracks = [];
    let dir = '';
    let error = '';
    try {
      const res = await window.musicAPI?.list?.();
      if (res?.ok) {
        tracks = Array.isArray(res.tracks) ? res.tracks : [];
        dir = res.dir || '';
      } else if (res?.error) {
        error = res.error;
      }
    } catch (e) {
      error = String(e?.message || e);
    }
    this.dir = dir;
    this.tracks = tracks;
    this.error = error;
    const prev = this.currentFile;
    let nextFile = null;
    if (prev && tracks.some((t) => t.file === prev)) nextFile = prev;
    if (!nextFile) {
      const saved = this._savedTrack();
      if (saved && tracks.some((t) => t.file === saved)) nextFile = saved;
    }
    if (!nextFile && tracks.length) {
      nextFile = tracks.some((t) => t.file === DEFAULT_TRACK)
        ? DEFAULT_TRACK
        : tracks[0].file;
    }
    this.currentFile = nextFile;
    if (!tracks.length) {
      this._stopCurrent(0);
      this.playing = false;
      this.loading = false;
      this.onChange?.();
      return;
    }
    if (nextFile !== prev || start) {
      this._saveTrack(nextFile);
      await this._playCurrent();
    } else {
      this.onChange?.();
    }
  }

  /** 切到下一首（先重新扫描，新放进文件夹的文件会直接进入列表） */
  async next() {
    await this.refresh();
    if (!this.tracks.length) return;
    const i = this.tracks.findIndex((t) => t.file === this.currentFile);
    if (this.tracks.length === 1) {
      this._saveTrack(this.currentFile);
      await this._playCurrent();
      return;
    }
    const nextFile = this.tracks[(i + 1 + this.tracks.length) % this.tracks.length].file;
    this.select(nextFile);
  }

  select(file) {
    if (!this.tracks.some((t) => t.file === file)) return;
    this.currentFile = file;
    this._saveTrack(file);
    void this._playCurrent();
    this.onChange?.();
  }

  /** 设置音量（0..1）；persist=true 时写入 localStorage 永久保存 */
  setVolume(v, persist = false) {
    const num = Number(v);
    const vol = Math.max(0, Math.min(1, Number.isFinite(num) ? num : 0));
    this.volume = vol;
    if (this.gain && this.ctx) {
      const t0 = this.ctx.currentTime;
      this.gain.gain.cancelScheduledValues(t0);
      this.gain.gain.setTargetAtTime(vol, t0, 0.02);
    }
    if (persist) {
      try { localStorage.setItem(STORE_VOLUME, String(vol)); } catch { /* 忽略 */ }
    }
    this.onChange?.();
  }

  _stopCurrent(fade = 0.15) {
    const cur = this.src;
    if (!cur) return;
    this.src = null;
    try {
      const t0 = this.ctx.currentTime;
      cur.gain.gain.cancelScheduledValues(t0);
      cur.gain.gain.setValueAtTime(cur.gain.gain.value, t0);
      if (fade > 0) {
        cur.gain.gain.linearRampToValueAtTime(0, t0 + fade);
        cur.src.stop(t0 + fade + 0.02);
      } else {
        cur.src.stop(t0);
      }
    } catch { /* 已停止 */ }
  }

  async _loadBuffer(file) {
    if (this.buffers.has(file)) return this.buffers.get(file);
    const url = AUDIO_URL_BASE + encodeURIComponent(file);
    const res = await fetch(url);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const buf = await this.ctx.decodeAudioData(await res.arrayBuffer());
    this.buffers.set(file, buf);
    // 只保留少量已解码曲目，避免曲库很大时占用过多内存
    if (this.buffers.size > 3) {
      for (const key of this.buffers.keys()) {
        if (key !== file && key !== this.currentFile) {
          this.buffers.delete(key);
          if (this.buffers.size <= 3) break;
        }
      }
    }
    return buf;
  }

  async _playCurrent() {
    this._ensureCtx();
    if (!this.ctx || !this.currentFile) return;
    this.resume();
    const file = this.currentFile;
    const token = ++this._token;
    this.loading = true;
    this.error = '';
    this._stopCurrent(0.12);
    this.playing = false;
    this.onChange?.();
    let buf;
    try {
      buf = await this._loadBuffer(file);
    } catch (e) {
      if (token !== this._token) return;
      this.loading = false;
      this.error = L(`加载失败：${file}`, `Load failed: ${file}`);
      console.warn('BGM_LOAD_FAIL ' + file + ' :: ' + (e?.message || e));
      this.onChange?.();
      return;
    }
    if (token !== this._token) return;   // 期间又切了歌
    this.loading = false;
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.loop = true;                     // 不断循环播放
    const g = this.ctx.createGain();
    const t0 = this.ctx.currentTime;
    g.gain.setValueAtTime(0, t0);
    g.gain.linearRampToValueAtTime(1, t0 + 0.35);
    src.connect(g).connect(this.gain);
    src.start(t0);
    this.src = { src, gain: g, file };
    this.playing = true;
    src.onended = () => {
      if (this.src?.src === src) {
        this.src = null;
        this.playing = false;
        this.onChange?.();
      }
    };
    console.log('BGM_PLAY ' + file);
    this.onChange?.();
  }
}
