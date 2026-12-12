// 轻量双语（中 / 英）。
//
// 用法约定：
//   1) JS 里的用户可见文案一律写成 L('中文', 'English')，按当前语言返回；
//   2) HTML 里的静态文案加 data-en="English"（占位符用 data-en-placeholder，
//      悬停提示用 data-en-title），页面加载与切换语言时由 applyDomLang() 统一替换；
//   3) 首次启动跟随系统语言（navigator.language），手动切换后记在 localStorage。
//
// 语言只影响显示，不影响任何逻辑；切换时会触发 onLangChange 回调，
// 由各模块自行重渲染（菜单、开始界面、星图、HUD 等）。

const STORAGE_KEY = 'edf.lang';
const hasDom = typeof window !== 'undefined' && typeof document !== 'undefined';

let lang = null;
const listeners = new Set();

function detect() {
  try {
    const saved = hasDom ? window.localStorage.getItem(STORAGE_KEY) : null;
    if (saved === 'zh' || saved === 'en') return saved;
  } catch { /* 隐私模式等场景读不到，忽略 */ }
  const nav = String((hasDom && navigator.language) || 'zh').toLowerCase();
  return nav.startsWith('zh') ? 'zh' : 'en';
}

export function getLang() {
  if (!lang) lang = detect();
  return lang;
}

export function isEn() {
  return getLang() === 'en';
}

/** 取当前语言文案 */
export function L(zh, en) {
  return isEn() ? en : zh;
}

export function onLangChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function syncHtmlLang() {
  if (hasDom) document.documentElement.lang = isEn() ? 'en' : 'zh-CN';
}

export function setLang(next) {
  if (next !== 'zh' && next !== 'en') return;
  if (next === getLang()) return;
  lang = next;
  try {
    if (hasDom) window.localStorage.setItem(STORAGE_KEY, next);
  } catch { /* 忽略写入失败 */ }
  syncHtmlLang();
  applyDomLang();
  for (const fn of listeners) {
    try { fn(lang); } catch (e) { console.warn('i18n listener failed', e); }
  }
}

export function toggleLang() {
  setLang(isEn() ? 'zh' : 'en');
}

/** HTML 静态文案：把带 data-en 的节点按当前语言切回来（首次执行缓存原文） */
export function applyDomLang() {
  if (!hasDom) return;
  for (const el of document.querySelectorAll('[data-en]')) {
    if (el.dataset.zh == null) el.dataset.zh = el.textContent;
    el.textContent = isEn() ? el.dataset.en : el.dataset.zh;
  }
  for (const el of document.querySelectorAll('[data-en-placeholder]')) {
    if (el.dataset.zhPlaceholder == null) el.dataset.zhPlaceholder = el.placeholder || '';
    el.placeholder = isEn() ? el.dataset.enPlaceholder : el.dataset.zhPlaceholder;
  }
  for (const el of document.querySelectorAll('[data-en-title]')) {
    if (el.dataset.zhTitle == null) el.dataset.zhTitle = el.title || '';
    el.title = isEn() ? el.dataset.enTitle : el.dataset.zhTitle;
  }
}

// 页面加载时先应用一次：HTML 里写的是中文原文，英文环境下要立刻换成英文
if (hasDom) {
  syncHtmlLang();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', applyDomLang);
  } else {
    applyDomLang();
  }
}
