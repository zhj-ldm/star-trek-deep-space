// GLB 结构/包围盒/切片剖面检查工具（无第三方依赖，仅支持未压缩 POSITION）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const glbPath = process.argv[2] || path.join(REPO_ROOT, 'ships/galaxy/enterprise.glb');
const buf = fs.readFileSync(glbPath);
const jsonLen = buf.readUInt32LE(12);
const json = JSON.parse(buf.subarray(20, 20 + jsonLen).toString('utf8'));
const binStart = 20 + jsonLen + 8;
const bin = buf.subarray(binStart);

function mul(a, b) {
  const o = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    let s = 0;
    for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
    o[c * 4 + r] = s;
  }
  return o;
}
const I = [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1];
function trs(n) {
  if (n.matrix) return n.matrix.slice();
  const t = n.translation || [0,0,0], q = n.rotation || [0,0,0,1], s = n.scale || [1,1,1];
  const [x,y,z,w] = q;
  const m = [
    (1-2*(y*y+z*z))*s[0], (2*(x*y+z*w))*s[0], (2*(x*z-y*w))*s[0], 0,
    (2*(x*y-z*w))*s[1], (1-2*(x*x+z*z))*s[1], (2*(y*z+x*w))*s[1], 0,
    (2*(x*z+y*w))*s[2], (2*(y*z-x*w))*s[2], (1-2*(x*x+y*y))*s[2], 0,
    t[0], t[1], t[2], 1,
  ];
  return m;
}

const slices = { x: new Map(), y: new Map(), z: new Map() };
const BINS = 40;
const endPts = { xmin: [], xmax: [], zmin: [], zmax: [] };
let min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
let vertCount = 0;

function readPositions(accIdx) {
  const acc = json.accessors[accIdx];
  const bv = json.bufferViews[acc.bufferView];
  const off = (bv.byteOffset || 0) + (acc.byteOffset || 0);
  const stride = bv.byteStride || 12;
  const out = new Float32Array(acc.count * 3);
  for (let i = 0; i < acc.count; i++) {
    out[i*3+0] = bin.readFloatLE(off + i*stride);
    out[i*3+1] = bin.readFloatLE(off + i*stride + 4);
    out[i*3+2] = bin.readFloatLE(off + i*stride + 8);
  }
  return out;
}

function walk(idx, parent) {
  const n = json.nodes[idx];
  const world = mul(parent, trs(n));
  if (n.mesh !== undefined) {
    const positions = [];
    for (const prim of json.meshes[n.mesh].primitives) {
      const p = readPositions(prim.attributes.POSITION);
      for (let i = 0; i < p.length; i += 3) {
        const x = p[i], y = p[i+1], z = p[i+2];
        const wx = world[0]*x + world[4]*y + world[8]*z + world[12];
        const wy = world[1]*x + world[5]*y + world[9]*z + world[13];
        const wz = world[2]*x + world[6]*y + world[10]*z + world[14];
        positions.push([wx, wy, wz]);
        min = [Math.min(min[0], wx), Math.min(min[1], wy), Math.min(min[2], wz)];
        max = [Math.max(max[0], wx), Math.max(max[1], wy), Math.max(max[2], wz)];
      }
    }
    vertCount += positions.length;
    for (const [ax, k] of [['x',0],['y',1],['z',2]]) {
      for (const p of positions) {
        // 延迟 bin，用全局 min/max 归一（见下）
        void ax; void k;
      }
    }
    globalThis.__pts = globalThis.__pts || [];
    for (const p of positions) globalThis.__pts.push(p);
  }
  for (const c of n.children || []) walk(c, world);
}
walk(json.scenes[0].nodes[0], I);

const size = [max[0]-min[0], max[1]-min[1], max[2]-min[2]];
const pts = globalThis.__pts;
// 每轴切片：平均横向半径、垂直厚度
for (const [ax, k] of [['x',0],['y',1],['z',2]]) {
  const lo = min[k], hi = max[k], span = hi - lo;
  const bins = Array.from({length: BINS}, () => []);
  for (const p of pts) {
    let bi = Math.floor(((p[k]-lo)/span) * BINS);
    if (bi < 0) bi = 0; if (bi >= BINS) bi = BINS-1;
    bins[bi].push(p);
  }
  console.log(`\n=== axis ${ax.toUpperCase()} span=${span.toFixed(2)} ===`);
  bins.forEach((arr, i) => {
    if (!arr.length) return;
    const ext = [0,1,2].filter(d => d !== k);
    const a0 = Math.min(...arr.map(p=>p[ext[0]])), a1 = Math.max(...arr.map(p=>p[ext[0]]));
    const b0 = Math.min(...arr.map(p=>p[ext[1]])), b1 = Math.max(...arr.map(p=>p[ext[1]]));
    console.log(` bin ${String(i).padStart(2)} [${(lo+i*span/BINS).toFixed(0)}..${(lo+(i+1)*span/BINS).toFixed(0)}] n=${String(arr.length).padStart(6)} lateral=${(a1-a0).toFixed(0)} vert=${(b1-b0).toFixed(0)}`);
  });
}
console.log('\nworldMin', min.map(v=>v.toFixed(2)));
console.log('worldMax', max.map(v=>v.toFixed(2)));
console.log('size XYZ', size.map(v=>v.toFixed(2)), 'verts', vertCount);
console.log('center', min.map((v,i)=>((v+max[i])/2).toFixed(2)));
