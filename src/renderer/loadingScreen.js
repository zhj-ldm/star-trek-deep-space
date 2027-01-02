// 全局加载等待页面：全屏遮罩 + LCARS 风格进度条。
// 在进入场景前的耗时阶段（舰船/舰队加载、实例化合批、远距低模烘焙、地形、星云、贴图烘焙、管线预编译）
// 显示当前阶段文字与百分比；进度条用 rAF 平滑逼近目标值，避免阶段跳变时卡顿感。
let host = null;
let fillEl = null;
let pctEl = null;
let stageEl = null;
let detailEl = null;
let errEl = null;
let target = 0;
let shown = 0;
let rafId = 0;
let visible = false;
let currentLabel = '';

const STYLE_ID = 'loading-screen-style';
const CSS = `
#loading-screen {
  position: fixed; inset: 0; z-index: 99999;
  display: none; align-items: stretch; justify-content: center;
  background:
    radial-gradient(1200px 700px at 50% 42%, rgba(34, 54, 92, .55), rgba(4, 7, 14, .96) 68%),
    #03060c;
  color: #eaf2ff;
  font-family: var(--font, "Barlow Condensed", "Arial Narrow", "PingFang SC", "Microsoft YaHei", sans-serif);
  letter-spacing: .06em;
  opacity: 0; transition: opacity .28s ease;
  pointer-events: auto; user-select: none;
}
#loading-screen.visible { display: flex; }
#loading-screen.in { opacity: 1; }
#loading-screen .lds-wrap {
  width: min(860px, 82vw); align-self: center;
  display: flex; flex-direction: column; gap: 14px;
}
#loading-screen .lds-brand {
  display: flex; align-items: baseline; gap: 14px;
  font-style: italic; font-weight: 800;
  color: #ffb454; font-size: clamp(18px, 2vw, 26px); letter-spacing: .18em;
}
#loading-screen .lds-brand small {
  font-style: normal; font-weight: 600; font-size: 12px; letter-spacing: .28em;
  color: #79b8ff; opacity: .85;
}
#loading-screen .lds-frame {
  display: flex; align-items: stretch; gap: 10px;
  background: #0b1220; border: 1px solid rgba(121, 184, 255, .22);
  border-radius: 18px 6px 18px 6px; padding: 14px 16px;
  box-shadow: 0 18px 60px rgba(0, 0, 0, .55), inset 0 0 0 1px rgba(255, 255, 255, .02);
}
#loading-screen .lds-cap {
  width: 14px; flex: 0 0 14px; border-radius: 8px;
  background: linear-gradient(180deg, #ffb454 0 34%, #cc6a2b 34% 52%, #79b8ff 52% 100%);
  opacity: .9;
}
#loading-screen .lds-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 10px; }
#loading-screen .lds-row { display: flex; align-items: baseline; justify-content: space-between; gap: 16px; }
#loading-screen .lds-stage {
  font-size: clamp(16px, 1.7vw, 22px); font-weight: 700; color: #f2f7ff;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
#loading-screen .lds-pct {
  font-size: clamp(22px, 2.6vw, 34px); font-weight: 800; font-style: italic;
  color: #ffb454; font-variant-numeric: tabular-nums; min-width: 3.6em; text-align: right;
}
#loading-screen .lds-bar {
  position: relative; height: 12px; border-radius: 999px; overflow: hidden;
  background: rgba(121, 184, 255, .14); box-shadow: inset 0 1px 2px rgba(0, 0, 0, .5);
}
#loading-screen .lds-fill {
  position: absolute; inset: 0; transform-origin: left center; transform: scaleX(0);
  background: linear-gradient(90deg, #79b8ff 0%, #8fd0ff 45%, #ffb454 100%);
  border-radius: 999px;
}
#loading-screen .lds-detail {
  min-height: 1.2em; font-size: 12px; letter-spacing: .08em;
  color: #9fb6d6; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
#loading-screen .lds-tip { font-size: 12px; color: #6e86a8; letter-spacing: .12em; }
#loading-screen .lds-err {
  display: none; white-space: pre-wrap; color: #ff8b8b; font-size: 13px; line-height: 1.5;
  background: rgba(120, 20, 20, .25); border: 1px solid rgba(255, 110, 110, .35);
  border-radius: 10px; padding: 10px 12px;
}
#loading-screen.error .lds-err { display: block; }
`;

function ensureDom() {
  if (host) return;
  if (!document.getElementById(STYLE_ID)) {
    const st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = CSS;
    document.head.appendChild(st);
  }
  host = document.createElement('div');
  host.id = 'loading-screen';
  host.innerHTML = `
    <div class="lds-wrap">
      <div class="lds-brand">STAR TREK DEEP SPACE <small>SYSTEM LOADING</small></div>
      <div class="lds-frame">
        <div class="lds-cap"></div>
        <div class="lds-main">
          <div class="lds-row">
            <div class="lds-stage"></div>
            <div class="lds-pct">0%</div>
          </div>
          <div class="lds-bar"><div class="lds-fill"></div></div>
          <div class="lds-detail"></div>
        </div>
      </div>
      <div class="lds-tip">正在预处理资源 · 请稍候</div>
      <div class="lds-err"></div>
    </div>`;
  document.body.appendChild(host);
  fillEl = host.querySelector('.lds-fill');
  pctEl = host.querySelector('.lds-pct');
  stageEl = host.querySelector('.lds-stage');
  detailEl = host.querySelector('.lds-detail');
  errEl = host.querySelector('.lds-err');
}

function loop() {
  rafId = 0;
  if (!visible) return;
  const d = target - shown;
  if (Math.abs(d) > 0.0004) shown += d * 0.16;
  else shown = target;
  const pct = Math.max(0, Math.min(100, shown * 100));
  fillEl.style.transform = `scaleX(${(shown).toFixed(4)})`;
  pctEl.textContent = `${Math.floor(pct)}%`;
  if (d === 0 && shown >= 1) return;   // 到 100% 后停下，等 hideLoading 关闭
  rafId = requestAnimationFrame(loop);
}

export function showLoading() {
  ensureDom();
  host.classList.remove('error');
  target = 0; shown = 0;
  host.classList.add('visible');
  requestAnimationFrame(() => host.classList.add('in'));
  visible = true;
  if (!rafId) rafId = requestAnimationFrame(loop);
}

/** 更新加载进度：fraction 0..1；label 当前阶段；detail 可选细节（如 12/48） */
export function setLoading(fraction, label, detail = '') {
  if (!host) ensureDom();
  const f = Number.isFinite(fraction) ? Math.max(0, Math.min(1, fraction)) : target;
  if (f > target) target = f;
  if (label && label !== currentLabel) {
    currentLabel = label;
    stageEl.textContent = label;
  }
  if (detail != null && detailEl) detailEl.textContent = detail;
  if (!visible) {
    visible = true;
    host.classList.add('visible');
    requestAnimationFrame(() => host.classList.add('in'));
  }
  if (!rafId) rafId = requestAnimationFrame(loop);
}

/** 结束加载：平滑推到 100% 后淡出并移除遮罩 */
export function hideLoading() {
  if (!host) return;
  target = 1;
  const finish = () => {
    if (shown < 0.999) { setTimeout(finish, 40); return; }
    fillEl.style.transform = 'scaleX(1)';
    pctEl.textContent = '100%';
    visible = false;
    host.classList.remove('in');
    setTimeout(() => { if (host) host.classList.remove('visible'); }, 300);
  };
  finish();
}

/** 加载中断：显示错误信息（保留在屏幕上，方便用户截图反馈） */
export function loadingError(msg) {
  if (!host) ensureDom();
  host.classList.add('visible', 'in', 'error');
  visible = true;
  if (errEl) errEl.textContent = String(msg || '加载失败');
}

/** 让出两帧给进度条刷新（耗时的同步阶段之间调用，避免界面冻结） */
export function yieldForPaint() {
  return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
}
