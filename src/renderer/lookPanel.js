// 布光/画面调参面板（开发工具，界面规范见 docs/ui-design.md：这是主动唤出的调试面板，不干扰飞行）
// 按 `（反引号）唤出/隐藏；所有参数实时生效；右上角"复制全部数据"把当前全部参数以 JSON 复制到剪贴板，
// 方便直接粘回来固化为 CONFIG.look / 跑回归。

const CSS = `
#look-panel {
  position: fixed; top: 36px; right: 12px; width: 318px; max-height: calc(100vh - 56px);
  overflow: auto; z-index: 60; display: none;
  background: rgba(8, 13, 24, 0.92); border: 1px solid rgba(120, 170, 220, 0.28);
  border-radius: 8px; padding: 8px 10px 10px;
  font: 11px/1.35 ui-monospace, "SF Mono", Menlo, monospace; color: #cfe3f5;
  user-select: none; box-shadow: 0 8px 28px rgba(0, 0, 0, 0.5);
}
#look-panel.open { display: block; }
#look-panel h3 { margin: 0 0 6px; font-size: 12px; color: #7fc4ff; letter-spacing: .08em; font-weight: 700; display: flex; align-items: center; gap: 6px; }
#look-panel h3 .lp-sp { flex: 1; }
#look-panel button {
  background: rgba(127, 196, 255, 0.12); color: #cfe3f5; border: 1px solid rgba(120, 170, 220, 0.35);
  border-radius: 4px; padding: 2px 7px; font: inherit; cursor: pointer;
}
#look-panel button:hover { background: rgba(127, 196, 255, 0.25); }
#look-panel button.ok { background: rgba(90, 200, 130, 0.3); border-color: rgba(90, 200, 130, 0.6); }
#look-panel .lp-group { margin: 8px 0 2px; color: #ffb86b; font-size: 10.5px; letter-spacing: .08em; border-bottom: 1px solid rgba(120, 170, 220, 0.16); padding-bottom: 2px; }
#look-panel .lp-row { display: flex; align-items: center; gap: 6px; margin: 3px 0; }
#look-panel .lp-label { width: 104px; flex: none; color: #a8c0d8; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#look-panel input[type=range] { flex: 1 1 auto; min-width: 0; height: 14px; accent-color: #7fc4ff; }
#look-panel input[type=number] { width: 54px; flex: none; background: #0b1220; color: #cfe3f5; border: 1px solid rgba(120, 170, 220, 0.3); border-radius: 3px; font: inherit; padding: 1px 3px; }
#look-panel input[type=color] { width: 34px; height: 18px; padding: 0; border: 1px solid rgba(120, 170, 220, 0.35); border-radius: 3px; background: #0b1220; }
#look-panel .lp-hint { color: #6f879e; font-size: 10px; margin-top: 6px; }
#look-panel .lp-vec { display: flex; gap: 4px; flex: 1 1 auto; }
#look-panel .lp-vec input { width: 100%; }
`;

const SCHEMA = [
  { group: '曝光 / 太阳主光' },
  { id: 'exposure', label: 'exposure 曝光', min: 0.2, max: 2.5, step: 0.01 },
  { id: 'sunIntensity', label: 'sun 强度', min: 0, max: 8, step: 0.05 },
  { id: 'sunColor', label: 'sun 颜色', type: 'color' },
  { group: '场景补光 hemi / ambient（行星+舰船共用）' },
  { id: 'hemiIntensity', label: 'hemi 强度', min: 0, max: 2, step: 0.01 },
  { id: 'hemiColor', label: 'hemi 天光色', type: 'color' },
  { id: 'groundColor', label: 'hemi 地面色', type: 'color' },
  { id: 'ambientIntensity', label: 'ambient 强度', min: 0, max: 2, step: 0.01 },
  { id: 'ambientColor', label: 'ambient 颜色', type: 'color' },
  { group: '相机补光（从相机打向船）' },
  { id: 'cameraFill', label: 'cameraFill 强度', min: 0, max: 1.5, step: 0.01 },
  { id: 'cameraFillColor', label: 'cameraFill 颜色', type: 'color' },
  { group: '轮廓光 rim（船体局部方向，船头 +Z）' },
  { id: 'rimIntensity', label: 'rim 强度', min: 0, max: 4, step: 0.01 },
  { id: 'rimColor', label: 'rim 颜色', type: 'color' },
  { id: 'rimVec', label: 'rim 方向 xyz', type: 'vec3', keys: ['rimX', 'rimY', 'rimZ'], min: -3, max: 3, step: 0.05 },
  { group: '环境反射 IBL / 自发光 / Bloom' },
  { id: 'envIntensity', label: 'envMap 强度', min: 0, max: 30, step: 0.05 },
  { id: 'emissiveScale', label: '自发光倍率', min: 0, max: 4, step: 0.01 },
  { id: 'bloomStrength', label: 'bloom 强度', min: 0, max: 2, step: 0.01 },
  { id: 'bloomRadius', label: 'bloom 半径', min: 0, max: 1.5, step: 0.01 },
  { id: 'bloomThreshold', label: 'bloom 阈值', min: 0, max: 4, step: 0.01 },
  { group: '高光抑制（去局部白亮反光斑，只作用舰体）' },
  { id: 'minRoughness', label: '高光抑制(粗糙度下限)', min: 0, max: 1, step: 0.01 },
];

export function createLookPanel({ params, onChange, defaults, preset }) {
  if (!document.getElementById('look-panel-style')) {
    const st = document.createElement('style');
    st.id = 'look-panel-style';
    st.textContent = CSS;
    document.head.appendChild(st);
  }
  const root = document.createElement('div');
  root.id = 'look-panel';
  root.innerHTML = '';

  // 标题栏：复制 / 重置
  const head = document.createElement('h3');
  head.innerHTML = '<span>LOOK 布光面板</span><span class="lp-sp"></span>';
  const btnCopy = document.createElement('button');
  btnCopy.textContent = '复制全部数据';
  const btnReset = document.createElement('button');
  btnReset.textContent = '默认';
  btnReset.title = '恢复到进游戏时的布光（直接抓自启动时场景里各灯/曝光/Bloom/材质的生效值）';
  const btnPreset = document.createElement('button');
  btnPreset.textContent = '原版';
  btnPreset.title = '改造前游戏的原始布光/曝光';
  head.append(btnCopy, btnReset, btnPreset);
  root.appendChild(head);

  const inputs = new Map();   // id -> (v) => 把值写回控件
  const vecInputs = new Map(); // 分量 key -> input（预设套用时刷值）

  const toHex = (v) => (typeof v === 'number' ? '#' + v.toString(16).padStart(6, '0') : String(v));
  const fromHex = (s) => parseInt(s.replace('#', ''), 16);

  for (const item of SCHEMA) {
    if (item.group) {
      const g = document.createElement('div');
      g.className = 'lp-group';
      g.textContent = item.group;
      root.appendChild(g);
      continue;
    }
    const row = document.createElement('div');
    row.className = 'lp-row';
    const lab = document.createElement('span');
    lab.className = 'lp-label';
    lab.textContent = item.label;
    row.appendChild(lab);

    if (item.type === 'color') {
      const inp = document.createElement('input');
      inp.type = 'color';
      inp.value = toHex(params[item.id]);
      inp.addEventListener('input', () => {
        params[item.id] = fromHex(inp.value);
        onChange(params);
      });
      inputs.set(item.id, (v) => { inp.value = toHex(v); });
      row.appendChild(inp);
    } else if (item.type === 'vec3') {
      const wrap = document.createElement('div');
      wrap.className = 'lp-vec';
      const list = [];
      for (const k of item.keys) {
        const inp = document.createElement('input');
        inp.type = 'number'; inp.step = item.step; inp.min = item.min; inp.max = item.max;
        inp.value = params[k];
        inp.addEventListener('input', () => {
          const v = parseFloat(inp.value);
          if (Number.isFinite(v)) { params[k] = v; onChange(params); }
        });
        list.push([k, inp]);
        vecInputs.set(k, inp);
        wrap.appendChild(inp);
      }
      row.appendChild(wrap);
    } else {
      const rng = document.createElement('input');
      rng.type = 'range'; rng.min = item.min; rng.max = item.max; rng.step = item.step;
      rng.value = params[item.id];
      const num = document.createElement('input');
      num.type = 'number'; num.min = item.min; num.max = item.max; num.step = item.step;
      num.value = +Number(params[item.id]).toFixed(2);
      const set = (v, skipNum = false) => {
        const c = Math.min(item.max, Math.max(item.min, v));
        params[item.id] = c;
        rng.value = c;
        if (!skipNum) num.value = +c.toFixed(2);
        onChange(params);
      };
      rng.addEventListener('input', () => set(parseFloat(rng.value)));
      num.addEventListener('input', () => {
        const v = parseFloat(num.value);
        if (Number.isFinite(v)) set(v, true);
      });
      inputs.set(item.id, (v) => { rng.value = v; num.value = +Number(v).toFixed(2); });
      row.append(rng, num);
    }
    root.appendChild(row);
  }

  const hint = document.createElement('div');
  hint.className = 'lp-hint';
  hint.textContent = '按 ` 或 F2（或点顶栏“布光”按钮）呼出/隐藏 · 改完可点右上角复制全部数据';
  root.appendChild(hint);

  // 面板内按下鼠标/按键不传给游戏（避免拖到相机/触发快捷键）
  for (const ev of ['pointerdown', 'mousedown', 'click', 'wheel', 'keydown', 'keyup']) {
    root.addEventListener(ev, (e) => e.stopPropagation());
  }

  const copyAll = async () => {
    const data = {};
    for (const item of SCHEMA) {
      if (item.group) continue;
      if (item.type === 'vec3') for (const k of item.keys) data[k] = +Number(params[k]).toFixed(3);
      else if (item.type === 'color') data[item.id] = toHex(params[item.id]);
      else data[item.id] = +Number(params[item.id]).toFixed(4);
    }
    const text = JSON.stringify(data, null, 2);
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch (_) {
      try {
        const ta = document.createElement('textarea');
        ta.value = text; ta.style.position = 'fixed'; ta.style.left = '-9999px';
        document.body.appendChild(ta); ta.select();
        ok = document.execCommand('copy');
        document.body.removeChild(ta);
      } catch (_) { ok = false; }
    }
    if (!ok) console.log('LOOK_COPY_FAIL\n' + text);
    btnCopy.textContent = ok ? '已复制 ✓' : '复制失败(见日志)';
    btnCopy.classList.add('ok');
    setTimeout(() => { btnCopy.textContent = '复制全部数据'; btnCopy.classList.remove('ok'); }, 1400);
    return text;
  };
  const applyPresetData = (src) => {
    const data = JSON.parse(JSON.stringify(src));
    for (const k of Object.keys(params)) delete params[k];
    Object.assign(params, data);
    for (const item of SCHEMA) {
      if (item.group || item.type === 'vec3') continue;
      inputs.get(item.id)?.(params[item.id]);
    }
    for (const [k, inp] of vecInputs) inp.value = +Number(params[k]).toFixed(2);
    onChange(params);
  };
  btnCopy.addEventListener('click', copyAll);
  btnReset.addEventListener('click', () => applyPresetData(typeof defaults === 'function' ? defaults() : defaults));
  btnPreset.addEventListener('click', () => applyPresetData(preset));

  document.body.appendChild(root);

  const panel = {
    el: root,
    params,
    visible: false,
    show(v = true) { panel.visible = v; root.classList.toggle('open', v); },
    toggle() { panel.show(!panel.visible); },
    copyAll,
    sync() {
      for (const item of SCHEMA) {
        if (item.group) continue;
        if (item.type === 'vec3') continue;
        inputs.get(item.id)?.(params[item.id]);
      }
      for (const [k, inp] of vecInputs) inp.value = +Number(params[k]).toFixed(2);
    },
  };

  // 顶栏也放一个可点的小按钮（鼠标用户 / 键盘布局差异时兜底）
  const btnTop = document.createElement('button');
  btnTop.id = 'look-toggle';
  btnTop.textContent = '布光`';
  btnTop.title = '布光调参面板（快捷键 `）';
  btnTop.style.cssText = 'flex:none;margin-left:8px;background:rgba(127,196,255,0.12);color:#cfe3f5;'
    + 'border:1px solid rgba(120,170,220,0.35);border-radius:4px;padding:2px 7px;font:10.5px/1 ui-monospace,Menlo,monospace;cursor:pointer;';
  for (const ev of ['pointerdown', 'mousedown']) btnTop.addEventListener(ev, (e) => e.stopPropagation());
  btnTop.addEventListener('click', (e) => { e.stopPropagation(); panel.toggle(); });
  (document.getElementById('ops-menu') || document.body).appendChild(btnTop);
  window.__lookToggleBtn = btnTop;

  // 呼出/隐藏：` / ~ / F2 都认（用 event.code 兼容不同键盘布局与中文输入法）；捕获阶段监听，先于游戏按键处理
  const isToggleKey = (e) => e.code === 'Backquote' || e.key === '`' || e.key === '~' || e.code === 'F2' || e.key === 'F2';
  window.addEventListener('keydown', (e) => {
    if (!isToggleKey(e)) return;
    const tag = e.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    e.preventDefault();
    e.stopPropagation();
    panel.toggle();
  }, true);

  return panel;
}