import fs from 'node:fs';
import path from 'node:path';

const dir = 'ships';
const rows = [];
for (const cls of fs.readdirSync(dir)) {
  const p = path.join(dir, cls, 'ship.json');
  if (!fs.existsSync(p)) continue;
  let def;
  try { def = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { continue; }
  if (!def.model) continue;
  const file = path.join(dir, cls, def.model);
  if (!fs.existsSync(file)) continue;
  const buf = fs.readFileSync(file);
  // GLB: 12 字节头 + chunk0(JSON)
  const jsonLen = buf.readUInt32LE(12);
  const json = JSON.parse(buf.subarray(20, 20 + jsonLen).toString('utf8'));
  const mats = json.materials ?? [];
  const exts = new Set();
  for (const m of mats) for (const e of Object.keys(m.extensions ?? {})) exts.add(e);
  const useExt = json.extensionsUsed ?? [];
  const texKinds = new Set();
  for (const m of mats) {
    for (const k of ['baseColorTexture', 'emissiveTexture', 'normalTexture', 'metallicRoughnessTexture', 'occlusionTexture']) {
      if (m.pbrMetallicRoughness?.[k] || m[k]) texKinds.add(k);
    }
    if (m.emissiveFactor && (m.emissiveFactor[0] + m.emissiveFactor[1] + m.emissiveFactor[2]) > 0) texKinds.add('emissiveFactor');
    if (m.extensions?.KHR_materials_emissive_strength) texKinds.add('emissiveStrength');
  }
  rows.push({
    cls,
    mats: mats.length,
    textures: json.textures?.length ?? 0,
    images: json.images?.length ?? 0,
    matExt: [...exts],
    fileExt: useExt,
    texKinds: [...texKinds],
    doubleSided: mats.filter((m) => m.doubleSided).length,
  });
}
console.log(JSON.stringify(rows, null, 1));
