// 战场开火调度（敌我共用）：
//   1) 按 key 分闸（舰队 id / 'npc' / 'campaign:xxx'）—— 每个战场分组独立错开，
//      任意两艘同组舰之间至少隔 GAP_S，不会再让一个全局闸门卡住整个战场；
//   2) 按「最久未开火」优先放行 —— 保证每艘舰最终都能开火，不会某舰一直轮不到；
//   3) 武器音效按开火舰自己的 ship.json audio 配置（set = 该舰的音效集；没配则回落到默认资源），
//      音量更小并按距离衰减；
//   4) 播放层做全局节流 + 并发预算：大编队互殴时同时最多响 MAX_VOICES 条 AI 武器音，
//      超出按「距离 + 类型权重」打分，留下最值得听的、低分的快速淡出顶掉；
//      被丢掉的只是不出声，开火本身照常进行。
export const GAP_S = 0.22;     // 同组两艘舰开火之间的最小间隔（约 220 ms，按 4 艘基准；大编队见 fleetAI 按舰数摊薄）
const REF_DIST_M = 3500;       // 距离衰减参考距离：3.5 km 处约为满音量的 1/2
const MAX_DIST_M = 32000;      // 超过该距离不再出声
const MAX_VOICES = 4;          // 全局同时最多响 4 条 AI 武器音
const MIN_GLOBAL_GAP_S = 0.07; // 任意两条 AI 武器音之间的全局最小间隔
// 各类型自身的全局最小间隔（鱼雷又响又长，单独压得更稀）
const TYPE_GAP_S = { phaser: 0.16, pulse: 0.16, torpedoHit: 0.35, torpedoLaunch: 0.6 };
// 抢占打分时的类型权重（同距离下鱼雷优先于相位炮）
const TYPE_WEIGHT = { phaser: 1, pulse: 1, torpedoHit: 1.4, torpedoLaunch: 1.6 };

const lastFireByKey = new Map();
const lastAnyByType = new Map();
let lastAny = -1e9;
const voices = [];   // 正在响的 AI 武器音：{ end, score, stop }
const nowS = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()) / 1000;

/** 本帧是否允许某个开火分组开火（调用方需按「最久未开火」顺序调用） */
export function allowFire(key = 'global', gap = GAP_S) {
  const t = nowS();
  const last = lastFireByKey.get(key) ?? -1e9;
  if (t - last < gap) return false;
  lastFireByKey.set(key, t);
  return true;
}

/**
 * 播放一次武器音效：与玩家同一音源。
 * dist = 该舰到相机的距离（米），越远越小声。
 * 全局最小间隔 / 类型间隔 / 并发预算任一不满足时直接不出声。
 */
export function playWeapon(audio, name, {
  dist = 0,
  volume = 0.2,
  cutAt = 0,
  refDist = REF_DIST_M,
  maxDist = MAX_DIST_M,
  set = null,
} = {}) {
  if (!audio || !Number.isFinite(dist) || dist > maxDist) return;
  const t = nowS();
  // 全局节流：多编队同时开火时防止声音扎堆
  if (t - lastAny < MIN_GLOBAL_GAP_S) return;
  const typeGap = TYPE_GAP_S[name] ?? 0.16;
  if (t - (lastAnyByType.get(name) ?? -1e9) < typeGap) return;
  // 清掉已经播完的
  for (let i = voices.length - 1; i >= 0; i--) {
    if (voices[i].end <= t) voices.splice(i, 1);
  }
  const att = 1 / (1 + (dist / refDist) ** 2);
  const score = att * (TYPE_WEIGHT[name] ?? 1);
  // 并发预算满：和正在响里分数最低的比，赢不了就丢弃；赢了就把最低分的快速淡出顶掉
  if (voices.length >= MAX_VOICES) {
    let lo = 0;
    for (let i = 1; i < voices.length; i++) if (voices[i].score < voices[lo].score) lo = i;
    if (score <= voices[lo].score) return;
    try { voices[lo].stop?.(0.05); } catch { /* 已停止 */ }
    voices.splice(lo, 1);
  }
  const res = audio.playClip(name, volume * att, cutAt, set);
  if (!res) return;
  lastAny = t;
  lastAnyByType.set(name, t);
  const dur = cutAt > 0 && cutAt < res.duration ? cutAt : res.duration;
  voices.push({ end: t + dur, score, stop: res.stop });
  return res;   // { duration, stop }：AI 充能取消时可提前截断
}
