// 兼容 KHR_materials_pbrSpecularGlossiness（Sketchfab 等旧导出常见）。
// three r150+ 的 GLTFLoader 已移除该扩展，模型会变成没有贴图的白模。
// 这里把高光-光泽材质近似成标准金属-粗糙材质：漫反射贴图 → map，粗糙度 = 1 - 光泽度。
import { MeshStandardMaterial, Color, SRGBColorSpace, LinearSRGBColorSpace } from 'three';

export function createSpecGlossPlugin(parser) {
  const materials = parser.json?.materials ?? [];
  const extOf = (index) => materials[index]?.extensions?.KHR_materials_pbrSpecularGlossiness;

  return {
    name: 'KHR_materials_pbrSpecularGlossiness',
    getMaterialType(materialIndex) {
      return extOf(materialIndex) ? MeshStandardMaterial : null;
    },
    extendMaterialParams(materialIndex, params) {
      const ext = extOf(materialIndex);
      if (!ext) return null;
      const pending = [];
      params.color = new Color(1, 1, 1);
      params.opacity = 1;
      if (Array.isArray(ext.diffuseFactor)) {
        const a = ext.diffuseFactor;
        params.color.setRGB(a[0], a[1], a[2], LinearSRGBColorSpace);
        params.opacity = a[3];
      }
      if (ext.diffuseTexture) {
        pending.push(parser.assignTexture(params, 'map', ext.diffuseTexture, SRGBColorSpace));
      }
      const gloss = Number.isFinite(ext.glossinessFactor) ? ext.glossinessFactor : 1;
      params.roughness = Math.min(1, Math.max(0.04, 1 - gloss));
      params.metalness = 0;
      return Promise.all(pending);
    },
  };
}

export function registerGltfCompat(loader) {
  loader.register((parser) => createSpecGlossPlugin(parser));
  return loader;
}
