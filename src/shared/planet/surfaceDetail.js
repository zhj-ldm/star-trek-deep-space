// 全游戏统一的近景精细贴图层（细节亮度纹理 + 精细法线 + 合成参数），逐项与地球一致。
// 说明：
// - 只统一"近景精细层"（detail / normal / 平铺与对比度参数）；
//   全球颜色与大陆贴图 global 仍由各行星自己的 profile.textures.global 提供，不会把火星刷成地球。
// - 细节纹理只调制亮度（lum），不改变地表色相；法线与纹理均通过 loadSharedTexture 全局只加载一次。
// - 气态巨行星不挂岩石颗粒，与太阳系木星一致（detail = null、normal = null）。
// 本模块不 import 任何业务文件，供 profiles.js 与 galaxyProfiles.js 同时引用而不产生循环依赖。

export const SURFACE_DETAIL_DIFF = 'app://bundle/assets/textures/terrain_diff_4k.jpg';
export const SURFACE_DETAIL_NOR = 'app://bundle/assets/textures/terrain_nor_4k.jpg';

// 实验档位：近景细节层每面平铺次数 ×2（1024 → 2048），同一块地表更精细 2 倍；
// 必须是 2 的幂（区块局部 UV 无缝前提）。只改这一个常量即可回滚整个实验。
export const SURFACE_DETAIL_TILES_PER_FACE = 2048;

export const EARTH_DETAIL_PARAMS = Object.freeze({
  detail: SURFACE_DETAIL_DIFF,
  normal: SURFACE_DETAIL_NOR,
  tilesPerFace: SURFACE_DETAIL_TILES_PER_FACE,
  detailContrast: 0.45,
  detailBase: 0.78,
  tintWeight: 0.12,
  normalScale: 0.6,
});

/** 构造近景精细贴图配置（isGas = true 时与太阳系气态巨行星一致不挂岩石细节层） */
export function surfaceDetailTextures(isGas = false) {
  if (isGas) {
    return {
      detail: null,
      normal: null,
      procedural: null,
      tilesPerFace: SURFACE_DETAIL_TILES_PER_FACE,
      detailContrast: EARTH_DETAIL_PARAMS.detailContrast,
      detailBase: EARTH_DETAIL_PARAMS.detailBase,
      tintWeight: 0,
      normalScale: 0,
    };
  }
  return {
    ...EARTH_DETAIL_PARAMS,
    procedural: null,
  };
}
