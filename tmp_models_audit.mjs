globalThis.self = globalThis;
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import fs from 'node:fs';
import path from 'node:path';

const dir = 'ships';
const out = [];
for (const cls of fs.readdirSync(dir)) {
  const p = path.join(dir, cls, 'ship.json');
  if (!fs.existsSync(p)) continue;
  let def;
  try { def = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { continue; }
  const model = def.model;
  if (!model) continue;
  const file = path.join(dir, cls, model);
  if (!fs.existsSync(file)) { out.push({ cls, model, err: 'missing' }); continue; }
  try {
    const buf = fs.readFileSync(file);
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    const gltf = await new GLTFLoader().parseAsync(ab, '');
    const root = gltf.scene;
    root.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(root);
    const s = box.getSize(new THREE.Vector3());
    let meshes = 0; let tris = 0; let doubleSide = 0; const mats = new Set();
    root.traverse((o) => {
      if (!o.isMesh) return;
      meshes++;
      tris += (o.geometry.index ? o.geometry.index.count : o.geometry.attributes.position.count) / 3;
      const ms = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of ms) {
        if (!m) continue;
        if (m.side === THREE.DoubleSide) doubleSide++;
        mats.add(m.type + ':' + (m.map ? 'map' : 'nomap') + ':' + (m.emissiveMap ? 'emi' : 'noEmi') + ':side' + m.side);
      }
    });
    const zUp = s.z < s.x && s.z < s.y;
    out.push({
      cls,
      model,
      size: [s.x, s.y, s.z].map((v) => +v.toFixed(1)),
      zUp,
      meshes,
      tris: Math.round(tris),
      doubleSide,
      mats: [...mats].slice(0, 3),
    });
  } catch (e) {
    out.push({ cls, model, err: String(e?.message || e).slice(0, 80) });
  }
}
console.log(JSON.stringify(out, null, 1));
