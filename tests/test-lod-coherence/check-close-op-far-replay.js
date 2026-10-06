//check-close-op-far-replay.js — striations far from the camera (2026-10-06, fresh-happiness).
//
//A stroke painted UP CLOSE (snapLod 0) is replayed on every reload / fold / move — and for any
//area away from the camera LOD 0 isn't streamed then. Its non-resident texels took `current`
//from the original snapshot's sample(): nearest-of-a-nearest on a ~4.6 m grid, a STAIRCASE.
//Smooth/erode/flatten journal `f(...) − current`, so the staircase came back as dense
//striations when those tiles streamed in (35 m of |Laplacian| on Dante's slope). Now such
//texels read snapshot.fallback(): Catmull-Rom on the finest cached lod, across tile seams.
const fs = require('fs'), path = require('path');
const ROOT = path.resolve(__dirname, '../..');
const A = {};
for(const f of ['src/js/core/schema.js', 'src/js/core/tile-math.js', 'src/js/runtime/tools/registry.js',
  'src/js/runtime/tools/raise.js', 'src/js/runtime/tools/smooth.js', 'src/js/runtime/tools/erode.js',
  'src/js/runtime/tools/flatten.js', 'src/js/runtime/tools/SelectionMask.js', 'src/js/runtime/streaming/TileCache.js',
  'src/js/runtime/tools/HeightField.js', 'src/js/runtime/tools/BrushEngine.js']){
  new Function('ALand', fs.readFileSync(path.join(ROOT, f), 'utf8'))(A);
}
let failures = 0;
const check = (ok, label, detail) => { console.log(`[${ok ? ' ok ' : 'FAIL'}] ${label}${detail != null ? ' — ' + detail : ''}`); if(!ok) failures++; };

const S = 256, N = 8, maxLod = 3, VS = 4200, tm = A.core.tileMath, HJ = A.core.heightJournal;
const base = 190 / VS;
function world(lod0){
  const map = new Map();
  for(let L = lod0 ? 0 : 1; L <= maxLod; L++){ const n = N >> L; for(let y = 0; y < n; y++) for(let x = 0; x < n; x++)
    map.set(tm.tileId(L, x, y), { tile: { data: new Float32Array(S * S).fill(base), width: S, height: S, x, y, lod: L, texture: {} } }); }
  const dir = { _ready: true, heightSource: { tileSize: S, maxLod }, heightPinLod: 2,
    heightCache: { map, get: id => { const e = map.get(id); return e ? e.tile : null; } },
    mapJson: { bounds: { size: [S * N, S * N], heightEncoding: [-200, 4000] } }, worldAuthority: { invalidateTile(){} },
    _modifiedHeightTiles: new Set(), _heightJournal: new Map() };
  return { map, dir, be: new A.runtime.tools.BrushEngine(dir), field: new A.runtime.tools.HeightField(dir) };
}
const T = A.runtime.tools.registry;
function paint(W){
  const go = (tool, R, pts, snapLod, extra) => { for(const [x, z] of pts) W.be.applyStroke(Object.assign({ tool: T.get(tool), field: W.field,
    worldX: x, worldZ: z, radius: R, strength: 0.6, params: {}, snapLod, dabGain: 3, replay: true }, extra || {})); };
  const line = (x0, z0, x1, z1, n) => Array.from({ length: n }, (_, i) => [x0 + (x1 - x0) * i / (n - 1), z0 + (z1 - z0) * i / (n - 1)]);
  go('raise', 170, line(700, 900, 1300, 1100, 25), 2);                 //hills, from afar
  go('smooth', 293, line(800, 1000, 1200, 1050, 10), 0, { strength: 0.85 });   //close-range ops (snapLod 0)
  go('erode', 114, line(750, 950, 1250, 1100, 30), 0);
  go('flatten', 161, [[1000, 1000]], 0);
}
//Replayed with NO LOD 0 resident (an area away from the camera), then streamed in.
const W = world(false);
paint(W);
for(let y = 0; y < N; y++) for(let x = 0; x < N; x++){
  const d = new Float32Array(S * S).fill(base);
  HJ.picks(W.dir._heightJournal, 0, x, y, S).forEach((v, i) => { const nv = d[i] + v; d[i] = nv < 0 ? 0 : (nv > 1 ? 1 : nv); });
  W.map.set(tm.tileId(0, x, y), { tile: { data: d, width: S, height: S, x, y, lod: 0 } });
}
const hAt = (gx, gz) => { const tx = Math.min(N - 1, Math.floor(gx / (S - 1))), ty = Math.min(N - 1, Math.floor(gz / (S - 1)));
  return W.map.get(tm.tileId(0, tx, ty)).tile.data[(gz - ty * (S - 1)) * S + (gx - tx * (S - 1))] * VS; };
let mx = 0, at = '';
for(let z = 650; z < 1350; z++) for(let x = 500; x < 1500; x++){
  const l = Math.abs(4 * hAt(x, z) - hAt(x - 1, z) - hAt(x + 1, z) - hAt(x, z - 1) - hAt(x, z + 1));
  if(l > mx){ mx = l; at = x + ',' + z; }
}
check(mx < 1.5, 'close-range ops replayed without LOD 0, then streamed in: no striations', `max |Laplacian| ${mx.toFixed(2)} m @${at}`);
console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
