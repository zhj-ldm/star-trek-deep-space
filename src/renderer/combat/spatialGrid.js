// 均匀空间网格（AI 软分离 / 舰船碰撞共用）：每帧重建，按格子分桶，邻居查询近似 O(1)。
// 键用字符串（远星系坐标 ~1e17，整数位运算会溢出），格子边界按 cellSize 取整。
export class SpatialGrid {
  constructor(cellSize = 4000) {
    this.cellSize = Math.max(100, cellSize);
    this.cells = new Map();
    this.items = [];
    this.maxLen = 0;      // 入格对象的最大舰长（米）：分离查询半径按它放大
    this.maxR = 0;        // 入格对象的最大碰撞半径（米）
    this.count = 0;
  }

  clear() {
    this.cells.clear();
    this.items = [];
    this.maxLen = 0;
    this.maxR = 0;
    this.count = 0;
  }

  insert(item, x, y, z, len = 0, r = 0) {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;
    const cs = this.cellSize;
    const k = `${Math.floor(x / cs)},${Math.floor(y / cs)},${Math.floor(z / cs)}`;
    let arr = this.cells.get(k);
    if (!arr) { arr = []; this.cells.set(k, arr); }
    arr.push(item);
    this.items.push(item);
    if (len > this.maxLen) this.maxLen = len;
    if (r > this.maxR) this.maxR = r;
    this.count++;
  }

  /** 查询以 (x,y,z) 为球心、半径 r 内的候选对象（写入 out 并返回） */
  query(x, y, z, r, out = []) {
    out.length = 0;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)
      || !Number.isFinite(r) || r <= 0) return out;
    const cs = this.cellSize;
    const x0 = Math.floor((x - r) / cs), x1 = Math.floor((x + r) / cs);
    const y0 = Math.floor((y - r) / cs), y1 = Math.floor((y + r) / cs);
    const z0 = Math.floor((z - r) / cs), z1 = Math.floor((z + r) / cs);
    // 异常大半径（坐标 ULP 吞掉 r / 数值退化）时退化为全量扫描，避免跨格数量爆炸
    const nx = x1 - x0 + 1, ny = y1 - y0 + 1, nz = z1 - z0 + 1;
    if (!(nx > 0) || !(ny > 0) || !(nz > 0) || nx * ny * nz > 4096) {
      for (let i = 0; i < this.items.length; i++) out.push(this.items[i]);
      return out;
    }
    // 注意：格号在远星系数值可达 1e17，直接 ix++ 会因浮点 ULP（>32）原地打转死循环，
    // 必须按「偏移量」循环（x0 + k，k 很小），不能用巨大格号自增。
    for (let kx = 0; kx < nx; kx++) {
      const ix = x0 + kx;
      for (let ky = 0; ky < ny; ky++) {
        const iy = y0 + ky;
        for (let kz = 0; kz < nz; kz++) {
          const iz = z0 + kz;
          const arr = this.cells.get(`${ix},${iy},${iz}`);
          if (!arr) continue;
          for (let i = 0; i < arr.length; i++) out.push(arr[i]);
        }
      }
    }
    return out;
  }
}
