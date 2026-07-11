//common.js — shared harness for the WaterSolve Node checks: engine loader and seeded
//synthetic terrains shaped to exercise specific hydrology (a bowl for lakes, a tilted
//plane for rivers, a cliff for waterfalls). The engine is pure compute, so it loads
//under a bare ALand namespace exactly like the erosion checks.
const fs = require('fs');
const path = require('path');

const ENGINE_PATH = path.resolve(__dirname, '../../src/js/runtime/terrain/WaterSolve.js');

function loadEngine(srcText){
  const src = srcText || fs.readFileSync(ENGINE_PATH, 'utf8');
  const ALand = {};
  new Function('ALand', src)(ALand);
  return ALand.runtime.terrain.WaterSolve;
}

//Mulberry32 (same family the engine uses) so synthetic terrain is reproducible.
function mulberry32(seed){
  let s = seed >>> 0;
  return function(){
    s |= 0; s = (s + 0x6D2B79F5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

//Tilted plane: drains toward +y (increasing row = downhill), from `hi` down to `lo`.
function tiltedPlane(n, hi, lo){
  const g = new Float32Array(n * n);
  for(let y = 0; y < n; y++){
    const v = hi - (hi - lo) * (y / (n - 1));
    for(let x = 0; x < n; x++) g[y * n + x] = v;
  }
  return g;
}

//Closed bowl in a high plain: a paraboloid depression centred at (cx, cy) of the given
//radius (cells) and depth (normalized), rim at `rim`. Everything outside stays at rim.
function bowl(n, cx, cy, radius, depth, rim){
  const g = new Float32Array(n * n).fill(rim);
  for(let y = 0; y < n; y++){
    for(let x = 0; x < n; x++){
      const d2 = ((x - cx) ** 2 + (y - cy) ** 2) / (radius * radius);
      if(d2 < 1) g[y * n + x] = rim - depth * (1 - d2);
    }
  }
  return g;
}

//A coastal shelf: high plateau on the top rows sloping down under sea level at the
//bottom rows — for ocean flood tests. Returns heights hi (row 0) → lo (row n-1).
const coast = (n, hi, lo) => tiltedPlane(n, hi, lo);

//Cliff terrace: upper plain sloping gently down TO the lip at row `edge`, sharp drop to
//`lo` across dropCells, then a gentle runout to the bottom border. The approach must end
//AT the lip's height — an approach that dips behind the lip forms a moat, and the D8
//router (correctly) drains rivers sideways along it instead of over the cliff.
function cliff(n, edge, dropCells, hi, lo){
  const g = new Float32Array(n * n);
  const vLip = hi - 0.05 * (hi - lo);                           //approach loses 5% of the relief
  for(let y = 0; y < n; y++){
    let v;
    if(y < edge) v = hi - (hi - vLip) * (y / edge);             //monotone downhill to the lip
    else if(y < edge + dropCells) v = vLip - (vLip - lo) * ((y - edge + 1) / dropCells);
    else v = lo - 0.02 * ((y - edge - dropCells) / n);          //gentle runout off the map
    for(let x = 0; x < n; x++) g[y * n + x] = v;
  }
  return g;
}

//Default physical frame used by most checks: 512 m world on a 128² grid (4 m cells),
//220 m of vertical range — the test-world's proportions at bake-test scale.
const GEOM = { spacingWorld: 4, vScale: 220 };

function assert(cond, msg){
  if(cond){ console.log('  ok —', msg); return true; }
  console.error('  FAIL —', msg);
  process.exitCode = 1;
  return false;
}

module.exports = { loadEngine, mulberry32, tiltedPlane, bowl, coast, cliff, GEOM, assert };
