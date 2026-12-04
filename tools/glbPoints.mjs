// 读取 GLB（未压缩 POSITION）并输出世界空间顶点/包围盒，供 Node 侧验收脚本使用。
// 与渲染层 three.js GLTFLoader 的结果一致性由 A1 的"最长轴 641±2 m"断言间接校验。
import fs from 'node:fs';

function mul(a, b) {
  const o = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    let s = 0;
    for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
    o[c * 4 + r] = s;
  }
  return o;
}

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function nodeMatrix(n) {
  if (n.matrix) return n.matrix.slice();
  const t = n.translation || [0, 0, 0];
  const q = n.rotation || [0, 0, 0, 1];
  const s = n.scale || [1, 1, 1];
  const [x, y, z, w] = q;
  return [
    (1 - 2 * (y * y + z * z)) * s[0], 2 * (x * y + z * w) * s[0], 2 * (x * z - y * w) * s[0], 0,
    2 * (x * y - z * w) * s[1], (1 - 2 * (x * x + z * z)) * s[1], 2 * (y * z + x * w) * s[1], 0,
    2 * (x * z + y * w) * s[2], 2 * (y * z - x * w) * s[2], (1 - 2 * (x * x + y * y)) * s[2], 0,
    t[0], t[1], t[2], 1,
  ];
}

export function loadGlbPoints(path, { sampleStride = 3 } = {}) {
  const buf = fs.readFileSync(path);
  const jsonLen = buf.readUInt32LE(12);
  const json = JSON.parse(buf.subarray(20, 20 + jsonLen).toString('utf8'));
  const bin = buf.subarray(20 + jsonLen + 8);

  const bbox = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
  const points = [];
  let vertexCount = 0;

  function* readPos(accIdx, stride) {
    const acc = json.accessors[accIdx];
    const bv = json.bufferViews[acc.bufferView];
    const off = (bv.byteOffset || 0) + (acc.byteOffset || 0);
    const byteStride = bv.byteStride || 12;
    for (let i = 0; i < acc.count; i += stride) {
      const p = i * byteStride + off;
      yield [bin.readFloatLE(p), bin.readFloatLE(p + 4), bin.readFloatLE(p + 8)];
    }
  }

  function walk(idx, parent) {
    const n = json.nodes[idx];
    const w = mul(parent, nodeMatrix(n));
    if (n.mesh !== undefined) {
      for (const prim of json.meshes[n.mesh].primitives) {
        for (const [x, y, z] of readPos(prim.attributes.POSITION, sampleStride)) {
          const wx = w[0] * x + w[4] * y + w[8] * z + w[12];
          const wy = w[1] * x + w[5] * y + w[9] * z + w[13];
          const wz = w[2] * x + w[6] * y + w[10] * z + w[14];
          points.push({ x: wx, y: wy, z: wz });
          bbox.min[0] = Math.min(bbox.min[0], wx);
          bbox.min[1] = Math.min(bbox.min[1], wy);
          bbox.min[2] = Math.min(bbox.min[2], wz);
          bbox.max[0] = Math.max(bbox.max[0], wx);
          bbox.max[1] = Math.max(bbox.max[1], wy);
          bbox.max[2] = Math.max(bbox.max[2], wz);
        }
      }
      for (const prim of json.meshes[n.mesh].primitives) vertexCount += json.accessors[prim.attributes.POSITION].count;
    }
    for (const c of n.children || []) walk(c, w);
  }

  walk(json.scenes[0].nodes[0], IDENTITY);
  return { points, bbox, vertexCount, json };
}
