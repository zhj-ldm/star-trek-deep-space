// 布光/画面调参面板（开发工具，界面规范见 docs/ui-design.md：这是主动唤出的调试面板，不干扰飞行）
// 按 `（反引号）唤出/隐藏；所有参数实时生效；右上角"复制全部数据"把当前全部参数以 JSON 复制到剪贴板，
// 方便直接粘回来固化为 CONFIG.look / 跑回归。

export const LOOK_STORAGE_KEY = 'lookPanelParams.v1';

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
#look-panel h3 { margin: 0 0 6px; font-size: 12px; color: #7fc4ff; letter-spacing: .08em; font-weight: 700; display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
#look-panel button.lp-mini { padding: 1px 5px; font-size: 10px; }
#look-panel .lp-import { display: none; margin: 4px 0 6px; }
#look-panel .lp-import.open { display: block; }
#look-panel .lp-import textarea { width: 100%; height: 120px; box-sizing: border-box; resize: vertical; background: #0b1220; color: #cfe3f5; border: 1px solid rgba(255,184,107,0.45); border-radius: 4px; font: 10px/1.35 ui-monospace, Menlo, monospace; padding: 4px; }
#look-panel .lp-import .lp-import-row { display: flex; gap: 6px; margin-top: 4px; align-items: center; }
#look-panel .lp-import .lp-import-msg { font-size: 10px; color: #6f879e; flex: 1 1 auto; }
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
#look-panel .lp-toggle { flex: 1 1 auto; display: flex; align-items: center; gap: 6px; cursor: pointer; }
#look-panel .lp-toggle input[type=checkbox] { width: 15px; height: 15px; margin: 0; accent-color: #ffb86b; cursor: pointer; }
#look-panel .lp-toggle span { color: #ffb86b; }
#look-panel .lp-hint { color: #6f879e; font-size: 10px; margin-top: 6px; }
#look-panel .lp-vec { display: flex; gap: 4px; flex: 1 1 auto; }
#look-panel .lp-vec input { width: 100%; }
#look-panel select.lp-select {
  flex: 1 1 auto; min-width: 0; background: #0b1220; color: #ffd9a6;
  border: 1px solid rgba(255, 184, 107, 0.45); border-radius: 3px; font: inherit; padding: 2px 4px; cursor: pointer;
}
`;

// 船壳表面材质预设：选中即把 values 写进对应滑杆参数（之后可继续手动细调）
export const HULL_PRESETS = [
  {
    id: 'matte', name: '军规哑光漆',
    values: { hullMatte: 1, hullRoughPush: 0.85, hullRoughFlat: 0.3, hullRoughFloor: 0.9, hullMetalScale: 0.02, hullMetalCap: 0.05, hullSpecScale: 0.1, hullAlbedoScale: 0.92, hullTint: 0xffffff },
  },
  {
    id: 'satin', name: '缎面半光漆',
    values: { hullMatte: 1, hullRoughPush: 0.55, hullRoughFlat: 0.25, hullRoughFloor: 0.62, hullMetalScale: 0.06, hullMetalCap: 0.12, hullSpecScale: 0.32, hullAlbedoScale: 0.98, hullTint: 0xffffff },
  },
  {
    id: 'gloss', name: '亮光烤漆',
    values: { hullMatte: 1, hullRoughPush: 0, hullRoughFlat: 0.35, hullRoughFloor: 0.22, hullMetalScale: 0, hullMetalCap: 0, hullSpecScale: 0.8, hullAlbedoScale: 1, hullTint: 0xffffff },
  },
  {
    id: 'brushed', name: '拉丝裸金属',
    values: { hullMatte: 1, hullRoughPush: 0.25, hullRoughFlat: 0.35, hullRoughFloor: 0.38, hullMetalScale: 1, hullMetalCap: 0.7, hullSpecScale: 1, hullAlbedoScale: 1.1, hullTint: 0xe6ebf2 },
  },
  {
    id: 'aged', name: '做旧旧漆',
    values: { hullMatte: 1, hullRoughPush: 0.75, hullRoughFlat: 0, hullRoughFloor: 0.8, hullMetalScale: 0.03, hullMetalCap: 0.06, hullSpecScale: 0.08, hullAlbedoScale: 0.78, hullTint: 0xe9dcc4 },
  },
  {
    id: 'graphite', name: '石墨吸光',
    values: { hullMatte: 1, hullRoughPush: 0.95, hullRoughFlat: 0.85, hullRoughFloor: 0.95, hullMetalScale: 0, hullMetalCap: 0, hullSpecScale: 0.02, hullAlbedoScale: 0.32, hullTint: 0xb9c0cc },
  },
  {
    id: 'ceramic', name: '陶瓷白釉',
    values: { hullMatte: 1, hullRoughPush: 0.1, hullRoughFlat: 0.7, hullRoughFloor: 0.18, hullMetalScale: 0, hullMetalCap: 0, hullSpecScale: 0.9, hullAlbedoScale: 1.28, hullTint: 0xf3f5fa },
  },
  {
    id: 'titan', name: '钛灰金属（半哑）',
    values: { hullMatte: 1, hullRoughPush: 0.45, hullRoughFlat: 0.35, hullRoughFloor: 0.5, hullMetalScale: 0.8, hullMetalCap: 0.85, hullSpecScale: 0.55, hullAlbedoScale: 1.05, hullTint: 0xdfe6ee },
  },
  {
    id: 'darkhull', name: '深色战舰漆',
    values: { hullMatte: 1, hullRoughPush: 0.8, hullRoughFlat: 0.35, hullRoughFloor: 0.88, hullMetalScale: 0.03, hullMetalCap: 0.06, hullSpecScale: 0.12, hullAlbedoScale: 0.55, hullTint: 0xbfc6d2 },
  },
  {
    id: 'legacy', name: '旧版船壳（改造前）',
    values: { hullMatte: 0 },
  },
];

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
  { group: '船壳表面材质（只作用船壳，不动模型文件）' },
  { id: 'hullPreset', label: '材质预设', type: 'preset', options: HULL_PRESETS },
  { id: 'hullMatte', label: '新材质 开/关', type: 'toggle', onLabel: '新材质', offLabel: '旧版船壳' },
  { id: 'hullRoughPush', label: '粗糙度推高', min: 0, max: 1, step: 0.01 },
  { id: 'hullRoughFlat', label: '粗糙度抹平(去纹理)', min: 0, max: 1, step: 0.01 },
  { id: 'hullRoughFloor', label: '粗糙度下限', min: 0, max: 1, step: 0.01 },
  { id: 'hullMetalScale', label: '金属度倍率', min: 0, max: 1.5, step: 0.01 },
  { id: 'hullMetalCap', label: '金属度上限', min: 0, max: 1, step: 0.01 },
  { id: 'hullSpecScale', label: '高光倍率(specular)', min: 0, max: 1.5, step: 0.01 },
  { id: 'hullAlbedoScale', label: '明度倍率', min: 0, max: 1.6, step: 0.01 },
  { id: 'hullTint', label: '色调乘色', type: 'color' },
  { group: '表面调光（只压 飞船+空间站 表面，不动场景灯光/星空）' },
  { id: 'surfaceDim', label: '表面调光 开/关', type: 'toggle', onLabel: '已压暗', offLabel: '正常' },
  { id: 'surfaceExposure', label: '表面曝光倍率', min: 0, max: 1.5, step: 0.01 },
  { id: 'surfaceLight', label: '表面光照强度倍率', min: 0, max: 1.5, step: 0.01 },
];

export function createLookPanel({ params, onChange: onChangeProp, defaults, preset, canToggle, gfx: gfxApi }) {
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
  const btnImport = document.createElement('button');
  btnImport.textContent = '导入数据';
  btnImport.title = '把「复制全部数据」得到的 JSON 原样粘贴进来，直接套用（并永久保存）';
  btnImport.className = 'lp-mini';
  head.append(btnCopy, btnImport, btnReset, btnPreset);
  root.appendChild(head);

  // 导入框：粘贴「复制全部数据」输出，原封不动套用
  const importBox = document.createElement('div');
  importBox.className = 'lp-import';
  const importTa = document.createElement('textarea');
  importTa.placeholder = '把「复制全部数据」复制的 JSON 原样粘贴到这里…';
  importTa.spellcheck = false;
  const importRow = document.createElement('div');
  importRow.className = 'lp-import-row';
  const btnImportApply = document.createElement('button');
  btnImportApply.textContent = '应用导入';
  const btnImportClose = document.createElement('button');
  btnImportClose.textContent = '收起';
  const importMsg = document.createElement('span');
  importMsg.className = 'lp-import-msg';
  importRow.append(btnImportApply, btnImportClose, importMsg);
  importBox.append(importTa, importRow);
  root.appendChild(importBox);

  const onChangeRaw = onChangeProp;
  const persist = () => {
    try { localStorage.setItem(LOOK_STORAGE_KEY, JSON.stringify(params)); } catch (_) { /* 忽略存储异常 */ }
  };
  const onChange = (p) => { persist(); onChangeRaw(p); };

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

    if (item.type === 'preset') {
      // 材质预设下拉：选中即把预设里的一组参数值写进 params 并刷新对应滑杆，之后仍可手动细调
      const sel = document.createElement('select');
      sel.className = 'lp-select';
      for (const opt of item.options) {
        const op = document.createElement('option');
        op.value = opt.id; op.textContent = opt.name;
        sel.appendChild(op);
      }
      const custom = document.createElement('option');
      custom.value = '__custom'; custom.textContent = '自定义（保持当前值）';
      sel.appendChild(custom);
      const sameVal = (a, b) => (typeof b === 'number' && b > 1
        ? toHex(a).toLowerCase() === toHex(b).toLowerCase()
        : Math.abs(Number(a) - Number(b)) < 0.006);
      const matchId = () => {
        for (const opt of item.options) {
          if (Object.keys(opt.values).every((k) => sameVal(params[k], opt.values[k]))) return opt.id;
        }
        return '__custom';
      };
      sel.addEventListener('change', () => {
        const opt = item.options.find((o) => o.id === sel.value);
        if (!opt) return;
        for (const [k, v] of Object.entries(opt.values)) {
          params[k] = v;
          inputs.get(k)?.(v);
        }
        onChange(params);
        sel.value = matchId();
      });
      inputs.set(item.id, () => { sel.value = matchId(); });
      sel.value = matchId();
      row.appendChild(sel);
    } else if (item.type === 'toggle') {
      // 开关：params[id] 存 0/1；实时推送 onChange，并在旁边显示当前档位文字
      const wrap = document.createElement('label');
      wrap.className = 'lp-toggle';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = !!Number(params[item.id]);
      const stateTxt = document.createElement('span');
      stateTxt.textContent = cb.checked ? (item.onLabel || '开') : (item.offLabel || '关');
      cb.addEventListener('change', () => {
        params[item.id] = cb.checked ? 1 : 0;
        stateTxt.textContent = cb.checked ? (item.onLabel || '开') : (item.offLabel || '关');
        onChange(params);
      });
      inputs.set(item.id, (v) => {
        const on = !!Number(v);
        cb.checked = on;
        stateTxt.textContent = on ? (item.onLabel || '开') : (item.offLabel || '关');
      });
      wrap.append(cb, stateTxt);
      row.appendChild(wrap);
    } else if (item.type === 'color') {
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

  // ---------------- 渲染 / 画质设置（与光照面板合并到同一个入口） ----------------
  const gfxInputs = new Map();
  const addGfxGroup = (title) => {
    const g = document.createElement('div');
    g.className = 'lp-group';
    g.textContent = title;
    root.appendChild(g);
  };
  const addGfxSelect = (id, label, options, onChange) => {
    const row = document.createElement('div');
    row.className = 'lp-row';
    const lab = document.createElement('span');
    lab.className = 'lp-label';
    lab.textContent = label;
    const sel = document.createElement('select');
    sel.className = 'lp-select';
    for (const o of options) {
      const op = document.createElement('option');
      op.value = o.v; op.textContent = o.t;
      sel.appendChild(op);
    }
    const sync = () => { try { sel.value = String(onChange.get()); } catch (_) { /* ignore */ } };
    sel.addEventListener('change', () => { onChange.set(sel.value); sync(); });
    gfxInputs.set(id, sync);
    row.append(lab, sel);
    root.appendChild(row);
  };
  const addGfxToggle = (id, label, onLabel, offLabel, onChange) => {
    const row = document.createElement('div');
    row.className = 'lp-row';
    const lab = document.createElement('span');
    lab.className = 'lp-label';
    lab.textContent = label;
    const wrap = document.createElement('label');
    wrap.className = 'lp-toggle';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    const st = document.createElement('span');
    const paint = (on) => { cb.checked = !!on; st.textContent = on ? onLabel : offLabel; };
    const sync = () => { try { paint(onChange.get()); } catch (_) { /* ignore */ } };
    cb.addEventListener('change', () => { onChange.set(cb.checked); sync(); });
    gfxInputs.set(id, sync);
    wrap.append(cb, st);
    row.append(lab, wrap);
    root.appendChild(row);
    sync();
  };
  if (gfxApi && typeof gfxApi.get === 'function') {
    addGfxGroup('渲染 / 画质设置（即时生效）');
    addGfxToggle('unlit', '贴图直出（无光照）', '开启 · HDR关', '关闭', {
      get: () => gfxApi.get().unlit, set: (v) => gfxApi.set('unlit', v),
    });
    addGfxToggle('hdr', 'HDR 主画面管线', '开启（Bloom/FXAA）', '关闭（直出）', {
      get: () => gfxApi.get().hdr, set: (v) => gfxApi.set('hdr', v),
    });
    addGfxToggle('fxaa', 'FXAA 抗锯齿', '开', '关', {
      get: () => gfxApi.get().fxaa, set: (v) => gfxApi.set('fxaa', v),
    });
    addGfxSelect('samples', 'MSAA', [
      { v: '0', t: '关' }, { v: '2', t: 'MSAA 2x' }, { v: '4', t: 'MSAA 4x' },
    ], { get: () => gfxApi.get().samples, set: (v) => gfxApi.set('samples', Number(v)) });
    addGfxSelect('resMode', '3D 渲染分辨率', [
      { v: 'native', t: '原生 Retina' }, { v: 'low', t: 'CSS 1x' }, { v: 'half', t: '0.5x（省性能）' },
    ], { get: () => gfxApi.get().resMode, set: (v) => gfxApi.set('resMode', v) });
    addGfxSelect('tone', '色调映射', [
      { v: 'aces', t: 'ACES' }, { v: 'agx', t: 'AgX' }, { v: 'neutral', t: 'Neutral' },
      { v: 'reinhard', t: 'Reinhard' }, { v: 'linear', t: 'Linear' },
    ], { get: () => gfxApi.get().tone, set: (v) => gfxApi.set('tone', v) });
    addGfxToggle('farLod', '远距低模 LOD', '开（省性能）', '关（完整模型）', {
      get: () => gfxApi.get().farLod, set: (v) => gfxApi.set('farLod', v),
    });
    addGfxToggle('bloom', 'Bloom 泛光', '开', '关', {
      get: () => gfxApi.get().bloom, set: (v) => gfxApi.set('bloom', v),
    });
    addGfxGroup('光照与画面（布光参数）');
  }

  const refreshGfx = () => { for (const fn of gfxInputs.values()) { try { fn(); } catch (_) { /* ignore */ } } };

  const hint = document.createElement('div');
  hint.className = 'lp-hint';
  hint.textContent = '按 ` 或 F2（或点顶栏“画质·光照”按钮）呼出/隐藏 · 改完可点右上角复制全部数据';
  root.appendChild(hint);

  // 面板内按下鼠标/按键不传给游戏（避免拖到相机/触发快捷键）
  for (const ev of ['pointerdown', 'mousedown', 'click', 'wheel', 'keydown', 'keyup']) {
    root.addEventListener(ev, (e) => e.stopPropagation());
  }

  const copyAll = async () => {
    const data = {};
    for (const item of SCHEMA) {
      if (item.group || item.type === 'preset') continue;
      if (item.type === 'vec3') for (const k of item.keys) data[k] = +Number(params[k]).toFixed(3);
      else if (item.type === 'color') data[item.id] = toHex(params[item.id]);
      else if (item.type === 'toggle') data[item.id] = Number(params[item.id]) ? 1 : 0;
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
  btnImport.addEventListener('click', () => {
    const open = !importBox.classList.contains('open');
    importBox.classList.toggle('open', open);
    if (open) { importMsg.textContent = ''; importTa.focus(); }
  });
  btnImportClose.addEventListener('click', () => importBox.classList.remove('open'));
  btnImportApply.addEventListener('click', () => {
    try {
      const raw = importTa.value.trim();
      if (!raw) { importMsg.textContent = '请先粘贴 JSON'; return; }
      const data = JSON.parse(raw);
      if (!data || typeof data !== 'object' || Array.isArray(data)) { importMsg.textContent = '不是 JSON 对象'; return; }
      const merged = JSON.parse(JSON.stringify(params));
      let n = 0;
      for (const [k, v] of Object.entries(data)) {
        if (typeof v === 'string' && v.trim().startsWith('#')) {
          merged[k] = parseInt(v.trim().slice(1), 16);
          n++;
        } else if (typeof v === 'number' && Number.isFinite(v)) {
          merged[k] = v;
          n++;
        }
      }
      if (!n) { importMsg.textContent = '没识别到数据'; return; }
      applyPresetData(merged);
      importMsg.textContent = `已导入 ${n} 项并保存`;
      importBox.classList.remove('open');
    } catch (e) {
      importMsg.textContent = 'JSON 解析失败: ' + (e?.message || e);
    }
  });

  document.body.appendChild(root);

  const panel = {
    el: root,
    params,
    visible: false,
    show(v = true) { panel.visible = v; root.classList.toggle('open', v); if (v) refreshGfx(); },
    toggle() {
      if (canToggle && !canToggle()) return;
      if (!panel.visible) refreshGfx();
      panel.show(!panel.visible);
    },
    refreshGfx,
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
  btnTop.textContent = '画质·光照';
  btnTop.title = '画质 / 渲染 / 光照设置（快捷键 `）';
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
    if (canToggle && !canToggle()) return;   // 开发人员选项关闭时，` 不呼出布光面板
    e.preventDefault();
    e.stopPropagation();
    panel.toggle();
  }, true);

  return panel;
}