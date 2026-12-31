// 程序化影片 / 开场动画导演（Cinematic Director）
// 设计目标：与主循环解耦——脚本只通过 api 描述「时间 t 时飞船在哪、镜头在哪、画面叠什么」，
// 主循环在影片模式跳过玩家输入与物理推进，只按导演给的相机 / 飞船位姿渲染，保证逐帧可复现。
import { Vector3 } from 'three';
import { CONFIG } from '../../shared/config.js';
import { getCinematicScript, CINEMATIC_SCRIPTS } from './scripts/index.js';

const _vF = new Vector3();
const _vU = new Vector3();

const finite = (v, d) => (Number.isFinite(v) ? v : d);
const deg = (r) => (r * Math.PI) / 180;

export class CinematicDirector {
  constructor(hooks = {}) {
    this.hooks = hooks;           // { env, controller, aiShips, ... , applyCameraSpec, prepareStart, finishStop }
    this.enabled = CONFIG.cinematics?.enabled !== false;
    this.active = false;
    this.paused = false;
    this.t = 0;
    this.speed = 1;
    this.script = null;
    this.scriptId = '';
    this.cameraSpec = null;
    this.shipVisible = true;
    this.uiVisible = false;       // 影片模式下 UI（HUD/菜单）是否显示，由脚本或 api.ui 随时控制
    this._lastTs = 0;
    this._ready = false;
    this._setupToken = 0;
    this._customEls = new Map();
    this._overlay = null;
    this._fade = { cur: 0, from: 0, to: 0, dur: 0, el: 0 };
    this._title = { el: null, textEl: null, subEl: null, hideAt: 0, visibleUntil: 0 };
    this._captionEl = null;
    this._captionShowUntil = 0;
    this.api = this._buildApi();
  }

  list() {
    return CINEMATIC_SCRIPTS.map((s) => ({ id: s.id, title: s.title, description: s.description, duration: s.duration }));
  }

  /** 启动一段影片；enabled=false 或脚本不存在返回 false */
  start(id) {
    if (!this.enabled) return false;
    const script = getCinematicScript(id);
    if (!script) return false;
    this._ensureOverlay();
    this.script = script;
    this.scriptId = script.id;
    this.t = 0;
    this.paused = false;
    this.speed = 1;
    this.cameraSpec = null;
    this.shipVisible = true;
    this.api.time = 0;
    this.api.duration = finite(script.duration, 10);
    this.hooks.prepareStart?.();
    document.body.classList.add('cinematic-mode');
    this.setUiVisible(script.uiVisible === true);
    this._overlay.root.style.display = 'block';
    this._overlay.bars.style.display = script.letterbox === false ? 'none' : 'block';
    this._setFade(script.fadeIn ? 1 : 0, 0);
    this._title.visibleUntil = 0;
    this._captionShowUntil = 4;
    // 清掉上一次脚本留下的自定义 DOM 叠层
    if (this._overlay) this._overlay.root.querySelectorAll('.cine-custom').forEach((el) => el.remove());
    this._customEls.clear();
    // 允许脚本异步 setup（例如先加载模型/贴图）：Promise 未完成前时间轴暂停推进，黑场遮住加载过程
    const token = ++this._setupToken;
    this._ready = false;
    let ret = null;
    try { ret = script.setup?.(this.api); } catch (err) { console.error('[cinematic] setup error:', err); }
    this.active = true;
    this._lastTs = performance.now();
    if (ret && typeof ret.then === 'function') {
      this._setupPromise = ret
        .then(() => { if (token === this._setupToken && this.active) this._ready = true; })
        .catch((err) => {
          console.error('[cinematic] async setup error:', err);
          if (token === this._setupToken && this.active) this.stop();
        });
    } else {
      this._ready = true;
      this._setupPromise = null;
    }
    return true;
  }

  /** 结束并回到正常游戏 */
  stop() {
    if (!this.active) return;
    const script = this.script;
    this.active = false;
    this.paused = false;
    this._setupToken++;
    this._ready = false;
    this._setupPromise = null;
    try { script?.teardown?.(this.api); } catch (err) { console.error('[cinematic] teardown error:', err); }
    this._setFade(0, 0);
    this._title.visibleUntil = 0;
    if (this._overlay) this._overlay.root.querySelectorAll('.cine-custom').forEach((el) => el.remove());
    this._customEls.clear();
    document.body.classList.remove('cinematic-mode', 'cinematic-ui-hidden');
    if (this._overlay) this._overlay.root.style.display = 'none';
    this.cameraSpec = null;
    this.shipVisible = true;
    this.hooks.finishStop?.();
  }

  restart() {
    if (!this.active) return;
    const id = this.scriptId;
    this.stop();
    this.start(id);
  }

  seek(to) {
    if (!this.active || !this.script) return;
    const dur = finite(this.script.duration, 10);
    this.t = Math.max(0, Math.min(dur, to));
    try { this.script.reset?.(this.api); } catch (err) { console.error('[cinematic] reset error:', err); }
  }

  togglePause() {
    if (!this.active) return;
    this.paused = !this.paused;
    this._captionShowUntil = Math.max(this._captionShowUntil, 2);
  }

  /** 每帧调用（即使暂停也只走 dt=0 的更新，保证相机与画面仍在） */
  update(rawDt) {
    if (!this.active || !this.script) return;
    const now = performance.now();
    const realDt = Math.max(0, Math.min(0.25, (now - this._lastTs) / 1000 || rawDt || 0));
    this._lastTs = now;
    // 异步脚本还在准备（加载模型等）：保持黑场，不推进时间
    if (!this._ready) {
      this._updateOverlay(realDt);
      return;
    }
    const sdt = this.paused ? 0 : realDt * this.speed;
    if (sdt > 0) this.t += sdt;
    const dur = finite(this.script.duration, 10);
    if (!this.paused && this.t >= dur) {
      if (this.script.loop) {
        this.t = this.script.loop === 'pingpong' ? 0 : this.t % dur;
      } else {
        try { this.script.onEnd?.(this.api); } catch (err) { console.error('[cinematic] onEnd error:', err); }
        this.stop();
        return;
      }
    }
    this.api.time = this.t;
    this.api.duration = dur;
    try { this.script.update?.(this.api, this.t, sdt); } catch (err) { console.error('[cinematic] update error:', err); }
    this._updateOverlay(realDt);
  }

  /** 程序化控制 UI（HUD/操作菜单）显隐：true=显示，false=隐藏 */
  setUiVisible(v) {
    this.uiVisible = !!v;
    document.body.classList.toggle('cinematic-ui-hidden', !this.uiVisible);
  }

  /** 把导演当前相机规格交给主循环换算为相机位姿 */
  applyCamera() {
    if (!this.active || !this.cameraSpec) return false;
    return this.hooks.applyCameraSpec?.(this.cameraSpec) ?? false;
  }

  /** 播放中拦截键盘；返回 true 表示已消费（主循环不再执行游戏热键） */
  onKeyDown(e) {
    if (!this.active) return false;
    const dev = CONFIG.cinematics?.devHotkeys !== false;
    const k = e.key;
    if (k === 'Escape') { this.stop(); return true; }
    if (!dev) return true;
    if (e.code === 'Space') { this.togglePause(); return true; }
    if (k === 'r' || k === 'R') { this.restart(); return true; }
    if (k === 'h' || k === 'H') {
      this._captionShowUntil = this._captionShowUntil > this.t ? 0 : 1e9;
      return true;
    }
    if (k === 'ArrowLeft' || k === 'ArrowRight') {
      const step = (e.shiftKey ? 0.1 : 1) * (k === 'ArrowLeft' ? -1 : 1);
      this.seek(this.t + step);
      this._captionShowUntil = Math.max(this._captionShowUntil, this.t + 2);
      return true;
    }
    return true;
  }

  // ------------------------------------------------------------------ API
  _buildApi() {
    const self = this;
    const env = this.hooks.env;
    const bodyOf = (ref) => {
      if (!ref) return env?.relBase ?? env?.primary ?? null;
      if (typeof ref === 'object') return ref;
      return env?.bodies?.find((b) => b.key === ref) ?? env?.primary ?? null;
    };
    return {
      time: 0,
      duration: 0,
      env,
      scene: this.hooks.scene ?? null,
      get paused() { return self.paused; },
      get active() { return self.active; },
      controller: this.hooks.controller,
      aiShips: this.hooks.aiShips ?? [],
      listScripts: () => self.list(),
      seconds: () => self.t,
      log: (...a) => console.log('[cinematic]', ...a),

      body(key) { return bodyOf(key); },
      bodyPos(key) { return bodyOf(key)?.center ?? [0, 0, 0]; },
      bodyRadius(key) { return bodyOf(key)?.R ?? 0; },
      setAiFrozen(v) { self.hooks.setAiFrozen?.(!!v); },
      setTimeScale(x) { self.hooks.setTimeScale?.(x); },
      ai(id) { return self.hooks.aiShips?.find((s) => s.id === id) ?? null; },

      camera: {
        /** 通用：直接给规格（mode: 'anchor' | 'shipOrbit' | 'shipLocal'） */
        set(spec) { self.cameraSpec = { ...spec }; },
        /** 相对锚点天体中心的显式机位 */
        anchor({ anchor = null, pos, lookAt, up = null, fov = null, rollDeg = 0 } = {}) {
          self.cameraSpec = { mode: 'anchor', anchor, pos, lookAt, up, fov, rollDeg };
        },
        /** 绕飞船环绕：yawDeg=0 正后方，正值绕到右侧；pitchDeg 正值在上方；worldUp=true 时用锚点径向为上 */
        orbit({ target = 'player', anchor = null, targetOffset = [0, 0, 0], dist = 800, yawDeg = 0, pitchDeg = 0, fov = null, rollDeg = 0, worldUp = false } = {}) {
          self.cameraSpec = { mode: 'shipOrbit', target, anchor, targetOffset, dist, yawDeg, pitchDeg, fov, rollDeg, worldUp };
        },
        /** 固定在飞船局部坐标系：x 右 / y 上 / z 前（沿船头） */
        local({ target = 'player', anchor = null, pos = [0, 10, -30], lookAt = [0, 0, 0], fov = null, rollDeg = 0 } = {}) {
          self.cameraSpec = { mode: 'shipLocal', target, anchor, pos, lookAt, fov, rollDeg };
        },
      },

      ship: {
        /**
         * 摆放玩家飞船：pose({ body:'earth', rel:[x,y,z], forward:[..], up:[..], roll:0, vel:[..] })
         * rel 为相对天体中心的坐标（米）；forward/up 省略时按 rel 自动取径向与切向。
         */
        pose({ body = null, rel = [0, 0, 0], forward = null, up = null, roll = 0, vel = [0, 0, 0] } = {}) {
          const B = bodyOf(body);
          if (!B || !env) return;
          env.setWarp?.(false);
          env.setImpulse?.(false, env.impulseLevel ?? 1);
          env.placeRel?.(B, rel);
          if (Array.isArray(vel)) env.v = [vel[0] || 0, vel[1] || 0, vel[2] || 0];
          else if (vel && typeof vel === 'object') env.v = [vel.x || 0, vel.y || 0, vel.z || 0];
          env.autoVel = null;
          env.orbitHold = null;
          env.thrustAccel = 0;
          env.dragAccel = 0;
          env.inKepler = false;
          env.warpFollowVel = null;
          const r = Math.hypot(rel[0], rel[1], rel[2]) || 1;
          const upV = Array.isArray(up) ? up : [rel[0] / r, rel[1] / r, rel[2] / r];
          let fwdV = forward;
          if (!fwdV) {
            // 默认沿轨道切向（垂直于 up 的某个方向）
            const ax = Math.abs(upV[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
            fwdV = [upV[1] * ax[2] - upV[2] * ax[1], upV[2] * ax[0] - upV[0] * ax[2], upV[0] * ax[1] - upV[1] * ax[0]];
          }
          _vF.set(fwdV[0], fwdV[1], fwdV[2]).normalize();
          _vU.set(upV[0], upV[1], upV[2]).normalize();
          self.hooks.controller?.setAttitude?.(_vF, _vU, roll || 0);
          self.hooks.controller?.position?.set?.(env.p[0], env.p[1], env.p[2]);
          self.hooks.afterPose?.();
        },
        velocity(v) {
          if (!env) return;
          if (Array.isArray(v)) env.v = [v[0] || 0, v[1] || 0, v[2] || 0];
          else if (v && typeof v === 'object') env.v = [v.x || 0, v.y || 0, v.z || 0];
        },
        attitude(forward, up, roll = 0) {
          if (!forward || !up) return;
          _vF.set(forward[0], forward[1], forward[2]).normalize();
          _vU.set(up[0], up[1], up[2]).normalize();
          self.hooks.controller?.setAttitude?.(_vF, _vU, roll || 0);
        },
        warp(active, factor = null) {
          if (!env) return;
          if (factor != null) env.warpFactor = factor;
          env.setWarp?.(!!active);
        },
        impulse(active, level = 1) {
          if (!env) return;
          env.setImpulse?.(!!active, level);
        },
        setVisible(v) { self.shipVisible = v !== false; },
        teleportNear(body, rel, vel = [0, 0, 0]) {
          const B = bodyOf(body);
          if (B && env?.teleportNear) env.teleportNear(B, rel, vel);
        },
      },

      // 程序化控制游戏 UI 显隐：脚本任意时刻可调用，不影响镜头与飞船控制
      ui: {
        hide() { self.setUiVisible(false); },
        show() { self.setUiVisible(true); },
        set(v) { self.setUiVisible(!!v); },
        toggle() { self.setUiVisible(!self.uiVisible); },
        visible() { return self.uiVisible; },
      },

      overlay: {
        fade(alpha, seconds = 0) { self._setFade(alpha, seconds); },
        title(text, sub = '', seconds = 4) {
          self._ensureOverlay();
          self._title.textEl.textContent = text || '';
          self._title.subEl.textContent = sub || '';
          self._title.visibleUntil = self.t + Math.max(0.1, seconds);
        },
        letterbox(on) {
          self._ensureOverlay();
          self._overlay.bars.style.display = on === false ? 'none' : 'block';
        },
        caption(on) {
          self._captionShowUntil = on === false ? 0 : 1e9;
        },
        /** 脚本自管的自定义 DOM 叠层：返回一个挂在导演叠层根节点里的绝对定位容器，退出影片自动清理 */
        custom(id) {
          self._ensureOverlay();
          let el = self._customEls.get(id);
          if (!el) {
            el = document.createElement('div');
            el.className = 'cine-custom';
            el.dataset.cineCustom = String(id);
            self._overlay.root.appendChild(el);
            self._customEls.set(String(id), el);
          }
          return el;
        },
        clear() {
          self._title.visibleUntil = 0;
          self._setFade(0, 0);
        },
      },
    };
  }

  // ------------------------------------------------------------------ overlay
  _ensureOverlay() {
    if (this._overlay) return;
    const root = document.createElement('div');
    root.id = 'cinematic-overlay';
    root.innerHTML = `
      <div class="cine-bars"><div class="cine-bar top"></div><div class="cine-bar bottom"></div></div>
      <div class="cine-fade"></div>
      <div class="cine-title"><div class="t"></div><div class="s"></div></div>
      <div class="cine-caption"></div>`;
    document.body.appendChild(root);
    this._overlay = {
      root,
      bars: root.querySelector('.cine-bars'),
      fade: root.querySelector('.cine-fade'),
      titleWrap: root.querySelector('.cine-title'),
    };
    this._title.el = root.querySelector('.cine-title');
    this._title.textEl = root.querySelector('.cine-title .t');
    this._title.subEl = root.querySelector('.cine-title .s');
    this._captionEl = root.querySelector('.cine-caption');
  }

  _setFade(alpha, seconds = 0) {
    this._ensureOverlay();
    const a = Math.max(0, Math.min(1, Number(alpha) || 0));
    if (seconds <= 0) {
      this._fade.cur = a; this._fade.from = a; this._fade.to = a; this._fade.dur = 0; this._fade.el = 0;
    } else {
      this._fade.from = this._fade.cur;
      this._fade.to = a;
      this._fade.dur = seconds;
      this._fade.el = 0;
    }
    this._overlay.fade.style.opacity = String(this._fade.cur);
  }

  _updateOverlay(dt) {
    if (!this._overlay) return;
    const f = this._fade;
    if (f.dur > 0 && f.el < f.dur) {
      f.el += dt;
      const u = Math.min(1, f.el / f.dur);
      f.cur = f.from + (f.to - f.from) * u;
      this._overlay.fade.style.opacity = String(f.cur);
    }
    const showTitle = this.t <= this._title.visibleUntil;
    this._title.el.style.opacity = showTitle ? '1' : '0';
    const showCaption = this._captionShowUntil > 0 && (this.t <= this._captionShowUntil || this.paused);
    this._captionEl.style.opacity = showCaption ? '1' : '0';
    if (showCaption) {
      const dur = finite(this.script?.duration, 10);
      const ts = `${this.t.toFixed(2)} / ${dur.toFixed(2)}s`;
      const p = this.paused ? '  ⏸ 已暂停' : '';
      this._captionEl.textContent = `🎬 ${this.script?.title ?? this.scriptId}  ·  ${ts}${p}  ·  [空格]暂停 [R]重播 [←/→]快退快进 [Esc]退出`;
    }
  }
}
