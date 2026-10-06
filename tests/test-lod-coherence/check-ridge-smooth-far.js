//check-ridge-smooth-far.js — Dante's ripple field (2026-10-06).
//
//Raise a hill, ridge it a lot, smooth over it — from afar — then fly in (LOD 0 streams in as
//pristine + journal). It came out as a field of parallel ripples with near-vertical walls that
//got worse on approach. Two causes, both guarded here:
//  • Ridge was a 4-point "+" band-pass: it amplified lattice-scale detail and, repeated, rang
//    outward into parallel crests (alone it drove a 72 m hill into the 1000 m ceiling). Now a
//    difference of real blurs with a slope brake + relief saturation.
//  • From afar, the snapshot was BILINEAR and Smooth re-gridded it at a second spacing: the
//    kinks / moiré went into LOD 0 and back through the coarse tiles into the next dab. Now the
//    snapshot is Catmull-Rom and far Smooth works on the snapshot's own lattice.
//Measured |Laplacian| max at LOD 0 over the edit: ~2200 m before, ~0.6 m after.
const fs = require('fs'), path = require('path');
const ROOT = path.resolve(__dirname, '../..');
const A = {};
for(const f of ['src/js/core/schema.js', 'src/js/core/tile-math.js', 'src/js/runtime/tools/registry.js',
  'src/js/runtime/tools/raise.js', 'src/js/runtime/tools/ridge.js', 'src/js/runtime/tools/smooth.js',
  'src/js/runtime/tools/SelectionMask.js', 'src/js/runtime/streaming/TileCache.js',
  'src/js/runtime/tools/HeightField.js', 'src/js/runtime/tools/BrushEngine.js']){
  new Function('ALand', fs.readFileSync(path.join(ROOT, f), 'utf8'))(A);
}
let failures = 0;
const check = (ok, label, detail) => { console.log(`[${ok ? ' ok ' : 'FAIL'}] ${label}${detail != null ? ' — ' + detail : ''}`); if(!ok) failures++; };

const S = 128, TILES = 8, maxLod = 3, VS = 1000, tm = A.core.tileMath, HJ = A.core.heightJournal;
const pr = (x, z) => 0.45 + 0.02 * Math.sin(x * 0.01) * Math.cos(z * 0.013);

function world(lod0){
  const map = new Map();
  const mk = (L, tx, ty) => { const lws = S << L, w = lws / (S - 1), d = new Float32Array(S * S);
    for(let py = 0; py < S; py++) for(let px = 0; px < S; px++) d[py * S + px] = pr(tx * lws + px * w, ty * lws + py * w);
    map.set(tm.tileId(L, tx, ty), { tile: { data: d, width: S, height: S, x: tx, y: ty, lod: L, texture: {} } }); };
  for(let L = lod0 ? 0 : 1; L <= maxLod; L++){ const n = TILES >> L; for(let y = 0; y < n; y++) for(let x = 0; x < n; x++) mk(L, x, y); }
  const dir = { _ready: true, heightSource: { tileSize: S, maxLod }, heightPinLod: 2,
    heightCache: { map, get: id => { const e = map.get(id); return e ? e.tile : null; } },
    mapJson: { bounds: { size: [1024, 1024], heightEncoding: [0, VS] } }, worldAuthority: { invalidateTile(){} },
    _modifiedHeightTiles: new Set(), _heightJournal: new Map() };
  return { map, mk, dir, be: new A.runtime.tools.BrushEngine(dir), field: new A.runtime.tools.HeightField(dir) };
}
const line = (x0, z0, x1, z1, n) => Array.from({ length: n }, (_, i) => [x0 + (x1 - x0) * i / (n - 1), z0 + (z1 - z0) * i / (n - 1)]);

function paint(W){
  const T = A.runtime.tools.registry;
  const stroke = (tool, R, pts, extra) => {
    const snapLod = W.be.chooseSnapLod(R, pts[0][0], pts[0][1]);
    for(const [x, z] of pts) W.be.applyStroke(Object.assign({ tool: T.get(tool), field: W.field, worldX: x, worldZ: z, radius: R,
      strength: 0.7, params: {}, snapLod, dabGain: 3 }, extra || {}));
  };
  stroke('raise', 220, line(350, 500, 650, 520, 12), { strength: 0.35 });
  stroke('raise', 160, line(450, 380, 560, 640, 10), { strength: 0.35 });
  for(let k = 0; k < 6; k++) stroke('ridge', 150, line(330 + k * 10, 420 + k * 25, 680 - k * 8, 560 - k * 10, 16), { params: { sharpness: 0.9 } });
  for(let k = 0; k < 3; k++) stroke('smooth', 200, line(360, 450 + k * 30, 640, 540 + k * 20, 14), { params: { passes: 4 } });
}
function measure(W){
  const hAt = (gx, gz) => { const tx = Math.min(TILES - 1, Math.floor(gx / (S - 1))), ty = Math.min(TILES - 1, Math.floor(gz / (S - 1)));
    return W.map.get(tm.tileId(0, tx, ty)).tile.data[(gz - ty * (S - 1)) * S + (gx - tx * (S - 1))] * VS; };
  let mx = 0, peak = 0;
  for(let z = 330; z < 680; z++) for(let x = 280; x < 720; x++){
    const h = hAt(x, z); if(h > peak) peak = h;
    const l = Math.abs(4 * h - hAt(x - 1, z) - hAt(x + 1, z) - hAt(x, z - 1) - hAt(x, z + 1));
    if(l > mx) mx = l;
  }
  return { mx, peak };
}

//From afar: no LOD 0 while painting, then fly in.
const Wf = world(false);
paint(Wf);
for(let ty = 0; ty < TILES; ty++) for(let tx = 0; tx < TILES; tx++){
  Wf.mk(0, tx, ty);
  const t = Wf.map.get(tm.tileId(0, tx, ty)).tile;
  HJ.picks(Wf.dir._heightJournal, 0, tx, ty, S).forEach((d, i) => { const nv = t.data[i] + d; t.data[i] = nv < 0 ? 0 : (nv > 1 ? 1 : nv); });
}
const far = measure(Wf);
check(far.mx < 2, 'from afar → flown in: no ripple field at LOD 0', `max |Laplacian| ${far.mx.toFixed(2)} m (was ~2200 m)`);
check(far.peak < 700, 'repeated ridge converges instead of running away', `peak ${far.peak.toFixed(0)} m (hill ~470 m; was the 1000 m ceiling)`);

//Up close: everything resident.
const Wc = world(true);
paint(Wc);
const close = measure(Wc);
check(close.mx < 2, 'up close: no ripple field', `max |Laplacian| ${close.mx.toFixed(2)} m`);

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
