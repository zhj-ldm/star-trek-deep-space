// 战场开火调度（敌我共用）：
//   1) 按 key 分闸（舰队 id / 'npc' / 'campaign:xxx'）—— 每个战场分组独立错开，
//      任意两艘同组舰之间至少隔 GAP_S，不会再让一个全局闸门卡住整个战场；
//   2) 按「最久未开火」优先放行 —— 保证每艘舰最终都能开火，不会某舰一直轮不到；
//   3) 武器音效与玩家同一套资源，只是音量更小并按距离衰减。
const GAP_S = 0.22;          // 同组两艘舰开火之间的最小间隔（约 220 ms）
const REF_DIST_M = 8000;     // 距离衰减参考距离：8 km 处约为满音量的 1/2
const MAX_DIST_M = 90000;    // 超过该距离不再出声

const lastFireByKey = new Map();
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
 * 播放一次武器音效：与玩家同一音源，可叠加、互不抢占。
 * dist = 该舰到相机的距离（米），越远越小声。
 */
export function playWeapon(audio, name, {
  dist = 0,
  volume = 0.2,
  cutAt = 0,
  refDist = REF_DIST_M,
  maxDist = MAX_DIST_M,
} = {}) {
  if (!audio || !Number.isFinite(dist) || dist > maxDist) return;
  const att = 1 / (1 + (dist / refDist) ** 2);
  audio.playClip(name, volume * att, cutAt);
}
