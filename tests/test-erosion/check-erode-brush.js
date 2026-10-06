//check-erode-brush.js — the Erode BRUSH (src/js/runtime/tools/erode.js), 2026-10-06.
//
//The old kernel pulled each texel toward the lowest of 4 cardinal samples, mixing the real
//tile with a coarse/nearest snapshot behind a hard talus cut: it printed ledges along the
//contours (Dante's grey splotches) — 1,273 ledge texels from an r=40 brush on a smooth hill,
//33,056 from r=150 — and, only ever lowering, dug whole hillsides down by 128 m. Its first
//replacement traded with partners 3 grid cells away: the grid split into 3 sub-lattices that
//never exchanged material, and on a long mountainside they drifted into parallel bands (Dante,
//happy-world). Now direct neighbours on a grid one sampling distance apart, B-spline sampled.
//
//Checks, on a smooth hill, 120 dabs, at r=40 and r=150:
//  1. no ledges: max LOD-0 |Laplacian| < 0.3 m (ledge kernel: 0.33 / 0.89 m);
//  2. it does something: a visible amount of material moves;
//  3. it MOVES material rather than deleting it: net volume change is small next to the
//     volume moved (talus slumps tops onto feet).
const fs = require('fs'), path = require('path');
const ROOT = path.resolve(__dirname, '../..');
const A = {};
for(const f of ['src/js/core/schema.js', 'src/js/core/tile-math.js', 'src/js/runtime/tools/registry.js',
  'src/js/runtime/tools/erode.js', 'src/js/runtime/tools/SelectionMask.js', 'src/js/runtime/streaming/TileCache.js',
  'src/js/runtime/tools/HeightField.js', 'src/js/runtime/tools/BrushEngine.js']){
  new Function('ALand', fs.readFileSync(path.join(ROOT, f), 'utf8'))(A);
}
let failures = 0;
const check = (ok, label, detail) => { console.log(`[${ok ? ' ok ' : 'FAIL'}] ${label}${detail != null ? ' — ' + detail : ''}`); if(!ok) failures++; };

const S = 256, VS = 600, tm = A.core.tileMath;
const hill = (x, z) => { const dx = x - 512, dz = z - 512; return 0.05 + 0.4 * Math.exp(-(dx * dx + dz * dz) / (2 * 220 * 220)) + 0.01 * Math.sin(x * 0.05) * Math.cos(z * 0.04); };

function run(R){
  const map = new Map();
  for(let L = 0; L <= 2; L++){
    const n = 4 >> L, lws = S << L, w = lws / (S - 1);
    for(let y = 0; y < n; y++) for(let x = 0; x < n; x++){
      const d = new Float32Array(S * S);
      for(let py = 0; py < S; py++) for(let px = 0; px < S; px++) d[py * S + px] = hill(x * lws + px * w, y * lws + py * w);
      map.set(tm.tileId(L, x, y), { tile: { data: d, width: S, height: S, x, y, lod: L, texture: {} } });
    }
  }
  const dir = { _ready: true, heightSource: { tileSize: S, maxLod: 2 }, heightPinLod: 1,
    heightCache: { map, get: id => { const e = map.get(id); return e ? e.tile : null; } },
    mapJson: { bounds: { size: [1024, 1024], heightEncoding: [0, VS] } }, worldAuthority: { invalidateTile(){} },
    _modifiedHeightTiles: new Set(), _heightJournal: new Map() };
  const be = new A.runtime.tools.BrushEngine(dir), field = new A.runtime.tools.HeightField(dir);
  const tool = A.runtime.tools.registry.get('erode');
  const before = new Map();
  map.forEach((e, id) => { if(e.tile.lod === 0) before.set(id, e.tile.data.slice()); });
  const snapLod = be.chooseSnapLod(R, 400, 400);
  for(let s = 0; s < 6; s++) for(let k = 0; k < 20; k++){
    be.applyStroke({ tool, field, worldX: 330 + k * 18, worldZ: 380 + s * 25 + Math.sin(k) * 10, radius: R,
                     strength: 0.8, params: {}, snapLod, replay: true });
  }
  let maxLap = 0, ledges = 0, moved = 0, net = 0, gross = 0;
  for(let ty = 0; ty < 4; ty++) for(let tx = 0; tx < 4; tx++){
    const id = tm.tileId(0, tx, ty), d = map.get(id).tile.data, b = before.get(id);
    for(let y = 1; y < S - 1; y++) for(let x = 1; x < S - 1; x++){
      const i = y * S + x, l = Math.abs(4 * d[i] - d[i - 1] - d[i + 1] - d[i - S] - d[i + S]) * VS;
      if(l > maxLap) maxLap = l;
      if(l > 0.05) ledges++;
      const dd = (d[i] - b[i]) * VS;
      net += dd; gross += Math.abs(dd);
      if(Math.abs(dd) > moved) moved = Math.abs(dd);
    }
  }
  return { snapLod, maxLap, ledges, moved, net, gross };
}

for(const R of [40, 150]){
  const r = run(R);
  //Max curvature, not a count over a fixed threshold: a 20 m slump from 120 overlapping dabs
  //legitimately carries dab-rim curvature (every brush does). The ledge kernel measured 0.33 m
  //(r=40) and 0.89 m (r=150); the slump kernel ≈ 0.06 / 0.22 m.
  check(r.maxLap < 0.3, `r=${R} (snapLod ${r.snapLod}): no ledges`, `max |Laplacian| ${r.maxLap.toFixed(3)} m (${r.ledges} texels over 5 cm)`);
  check(r.moved > 0.25, `r=${R}: the brush visibly moves ground`, `max ${r.moved.toFixed(2)} m`);
  check(Math.abs(r.net) < 0.2 * r.gross, `r=${R}: material is MOVED, not deleted`,
        `net ${(r.net / r.gross * 100).toFixed(1)} % of the volume moved`);
}
console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
