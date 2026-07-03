//check-valley.js — the stream-power valley pass must carve a CONNECTED dendritic
//network (sparse, spanning, trunk depth ≈ the meters slider), stay resolution-
//invariant in world units, emit the drainage byproduct, and be a byte-exact no-op
//when off. Droplet count is minimal throughout — this isolates the valley pass.
//
//Terrain note: structure assertions run on makeHills (CONVERGENT drainage). On
//makeTerrain's tilted plane, sheet flow never merges, so "channels" tile the whole
//slope — a pathology of that synthetic, not of the pass. Pit/width assertions run
//at 2 m cells (the editor's regime), where a valley cone spans many cells; at 16 m
//cells a 20 m valley is legitimately narrower than one cell.
const { loadEngine, makeHills, largestCutComponent, checkStability, check, finish } = require('./common');

const Bake = loadEngine();
const VSCALE = 200, DEPTH_M = 20;

function run(world, n, extra){
  const geom = { spacingWorld: world / n, vScale: VSCALE };
  const src = makeHills(n, 9);
  const res = Bake.run({ grid: src, w: n, h: n, geom,
    params: Object.assign({ valleyDepthMeters: DEPTH_M, droplets: 2000, thermalIterations: 1, seed: 7 }, extra || {}) });
  return { src, out: res.grid, maps: res.maps, n, world };
}
function stats(r){
  const { src, out, n, world } = r;
  const cellArea = (world / n) * (world / n);
  let maxCut = 0, carved = 0, vol = 0;
  for(let i = 0; i < n * n; i++){
    const c = src[i] - out[i];
    if(c > 1e-4){ carved++; vol += c; }
    if(c > maxCut) maxCut = c;
  }
  return { maxCutM: maxCut * VSCALE, frac: carved / (n * n), volM3: vol * VSCALE * cellArea,
           comp: largestCutComponent(src, out, n, 2 / VSCALE) };
}

//--- structure at the editor's cell size: 1024 m world at 512² = 2 m cells ---------
console.log(`carving ${DEPTH_M} m valleys on convergent hills, 2 m cells (1024 m @ 512²) …`);
const fine = run(1024, 512);
const sf = stats(fine);
console.log(`fine: maxCut=${sf.maxCutM.toFixed(1)} m carved=${(sf.frac * 100).toFixed(1)}% span=${sf.comp.xSpan}×${sf.comp.ySpan}`);

check(sf.maxCutM >= DEPTH_M * 0.7 && sf.maxCutM <= DEPTH_M * 1.15,
      'trunk cut ≈ the meters slider', `${sf.maxCutM.toFixed(1)} m for ${DEPTH_M} m`);
//Carved fraction includes the talus-angle WALLS, which legitimately dominate a small
//world (a 20 m valley is ~57 m wide wall-to-wall) — sparsity of the network itself is
//asserted on the drainage skeleton below. This only guards against planing everything.
check(sf.frac > 0.005 && sf.frac < 0.7,
      'map is not planed flat (walls may be broad on a small world)', `${(sf.frac * 100).toFixed(1)}% carved`);
check(Math.max(sf.comp.xSpan, sf.comp.ySpan) >= 512 / 3,
      'deep network is connected and spanning', `largest >2 m component ${sf.comp.xSpan}×${sf.comp.ySpan}`);
const s = checkStability(fine.out, 512);
check(s.nans === 0 && s.outOfRange === 0, 'valley output in range', `${s.nans} NaN / ${s.outOfRange} OOR`);
check(s.pits <= 3, 'no needle pits at resolvable cell size', `${s.pits} pits`);

//--- resolution invariance in world units: 4096 m world at 256² vs 512² -----------
console.log('resolution invariance: 4096 m world at 256² vs 512² …');
const a = run(4096, 256), b = run(4096, 512);
const sa = stats(a), sb = stats(b);
console.log(`256²: vol=${(sa.volM3 / 1e6).toFixed(2)}e6 m³  512²: vol=${(sb.volM3 / 1e6).toFixed(2)}e6 m³`);
//Coarse grids overestimate wall volume (a one-cell slot is already 16 m wide), so the
//band is generous; exact depth invariance is the trunk-cut check above.
check(sb.volM3 / sa.volM3 > 0.5 && sb.volM3 / sa.volM3 < 2.0,
      'carved volume is resolution-invariant', `ratio=${(sb.volM3 / sa.volM3).toFixed(2)}`);

//--- drainage byproduct -------------------------------------------------------------
const dr = fine.maps.drainage;
let drMax = 0, drBig = 0;
if(dr){ for(const v of dr){ if(v > drMax) drMax = v; if(v > 0.01) drBig++; } }
check(!!dr, 'drainage byproduct emitted');
check(dr && Math.abs(drMax - 1) < 1e-6, 'drainage normalized to trunk=1', `max=${drMax}`);
check(dr && drBig < 512 * 512 * 0.1, 'drainage concentrates into a skeleton', `${drBig} cells >1%`);

//--- determinism + off-state purity ------------------------------------------------
const fine2 = run(1024, 512);
let identical = true;
for(let i = 0; i < fine.out.length; i++){ if(fine.out[i] !== fine2.out[i]){ identical = false; break; } }
check(identical, 'same seed → byte-identical valleys');

const off = run(1024, 512, { valleyDepthMeters: 0 });
const plain = Bake.run({ grid: makeHills(512, 9), w: 512, h: 512,
  geom: { spacingWorld: 2, vScale: VSCALE },
  params: { droplets: 2000, thermalIterations: 1, seed: 7 } });
let sameOff = true;
for(let i = 0; i < off.out.length; i++){ if(off.out[i] !== plain.grid[i]){ sameOff = false; break; } }
check(sameOff, 'valley 0 is byte-identical to a bake without the pass');
check(off.maps.drainage === null && plain.maps.drainage === null, 'no drainage map when off');

finish();
