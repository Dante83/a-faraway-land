//check-carve — WaterSolve.carveChannels, the generated "Channels" layer.
//  1. On a hillside with a cross-slope, the uncarved solve floats its creek over the low
//     bank (level above the ground on dry cells beside the channel); carved, it does not.
//  2. The carve is a fixed point: the re-solved surface along the channel sits where the
//     ORIGINAL ground was, within a few centimetres.
//  3. Bounded: no cell is cut deeper than carveMaxCutM + a channel depth, nor raised more
//     than carveMaxFillM; standing water (a lake) is never touched.
//  4. Re-carving from (carved ground − previous delta) reproduces the same delta.
//  5. A ridge taller than carveMaxCutM is not trenched into a canyon; water pools behind it.
const { loadEngine, GEOM, assert } = require('./common');

const Solve = loadEngine();
const n = 128;
const vScale = GEOM.vScale;

//Tilted plane draining +y, with a gentle cross-slope in x so one bank is lower.
function hillside(){
  const g = new Float32Array(n * n);
  for(let y = 0; y < n; y++){
    for(let x = 0; x < n; x++){
      const along = 0.45 - 0.08 * (y / (n - 1));
      const across = 0.0004 * (x - 64);                 //~0.4 m per 10 cells at vScale 1000-ish
      g[y * n + x] = along + across;
    }
  }
  return g;
}
const opts = { w: n, h: n, geom: GEOM, params: { routeWander: 0 },
               intents: { sources: [{ cx: 64, cy: 6, discharge: 12.5 }] } };

function floatingBeside(res, ground){
  let floating = 0;
  for(let y = 2; y < n - 2; y++){
    for(let x = 2; x < n - 2; x++){
      const i = y * n + x;
      if(res.depth[i] > 0) continue;
      let lvl = -1;
      for(const [dx, dy] of [[1,0],[-1,0],[0,1],[0,-1]]){
        const j = (y + dy) * n + (x + dx);
        if(res.depth[j] > 0 && res.velX[j] * res.velX[j] + res.velZ[j] * res.velZ[j] > 0.0025) lvl = Math.max(lvl, res.level[j]);
      }
      if(lvl >= 0 && (lvl - ground[i]) * vScale > 0.05) floating++;
    }
  }
  return floating;
}

const g0 = hillside();
const plain = Solve.run(Object.assign({ grid: g0 }, opts));
const floatPlain = floatingBeside(plain, g0);

const c = Solve.carveChannels(Object.assign({ grid: g0, solve: plain }, opts));
const g1 = new Float32Array(g0.length);
for(let i = 0; i < g0.length; i++) g1[i] = g0[i] + c.delta[i];
const carved = Solve.run(Object.assign({ grid: g1 }, opts));
const floatCarved = floatingBeside(carved, g1);
assert(floatPlain > 20, `uncarved creek floats over its low bank (${floatPlain} cells)`);
assert(floatCarved * 5 <= floatPlain, `carved creek sits in its bed (${floatPlain} → ${floatCarved} floating cells)`);

//2. surface ≈ original ground along the channel centre
let checked = 0, worst = 0;
for(let y = 20; y < n - 20; y += 4){
  let best = -1, bestV = 0;
  for(let x = 0; x < n; x++){
    const i = y * n + x, v = carved.velX[i] * carved.velX[i] + carved.velZ[i] * carved.velZ[i];
    if(carved.depth[i] > 0 && v > bestV){ bestV = v; best = i; }
  }
  if(best < 0) continue;
  checked++;
  worst = Math.max(worst, Math.abs(carved.level[best] - g0[best]) * vScale);
}
//Tolerance: these cells are 4 m, and on the 0.09 m-per-cell cross-slope the re-solved
//centreline may sit one cell off the original path.
assert(checked > 10 && worst < 0.2, `re-solved surface follows the original ground (${checked} rows, worst ${worst.toFixed(3)} m)`);

//3. bounds
const P = Solve.DEFAULTS;
let maxCut = 0, maxFill = 0;
for(let i = 0; i < c.delta.length; i++){
  const m = c.delta[i] * vScale;
  if(-m > maxCut) maxCut = -m;
  if(m > maxFill) maxFill = m;
}
//Banks have their own, larger cap (carveMaxBankFillM): a 1 m lip cannot hold a creek that
//crosses a slope, which is how creeks ended up floating over their low bank in a-water.
assert(maxFill <= P.carveMaxBankFillM + 1e-4, `fill bounded (${maxFill.toFixed(3)} m ≤ ${P.carveMaxBankFillM})`);
assert(maxCut <= P.carveMaxCutM + 1.0, `cut bounded (${maxCut.toFixed(3)} m)`);
assert(c.stats.carvedCells > 0 && c.stats.riverCells > 50, `carve touched the channel (${JSON.stringify(c.stats)})`);

//3b. a lake is never carved: a bowl the river runs into
{
  const g = hillside();
  const cx = 64, cy = 90, R = 12;
  for(let y = 0; y < n; y++) for(let x = 0; x < n; x++){
    const d2 = ((x - cx) ** 2 + (y - cy) ** 2) / (R * R);
    if(d2 < 1) g[y * n + x] -= 0.05 * (1 - d2);
  }
  //An authored lake filling the bowl, fed by the creek.
  const lakeLevel = (0.45 - 0.08 * (cy / (n - 1))) - 0.01;
  const lakeOpts = Object.assign({}, opts, { intents: { sources: opts.intents.sources, lakes: [{ cx: cx, cy: cy, level: lakeLevel }] } });
  const res = Solve.run(Object.assign({ grid: g }, lakeOpts));
  const cc = Solve.carveChannels(Object.assign({ grid: g, solve: res }, lakeOpts));
  let touched = 0, lakeCells = 0;
  for(let i = 0; i < g.length; i++){ if(res.body[i] >= 0 && res.bodies[res.body[i]].kind === 'lake'){ lakeCells++; if(cc.delta[i] !== 0) touched++; } }
  assert(lakeCells > 20 && touched === 0, `standing water is never carved (${lakeCells} lake cells, ${touched} touched)`);
}

//4. re-carving from the carved ground minus the previous delta reproduces it
{
  const back = new Float32Array(g1.length);
  for(let i = 0; i < g1.length; i++) back[i] = g1[i] - c.delta[i];
  const again = Solve.carveChannels(Object.assign({ grid: back, solve: Solve.run(Object.assign({ grid: back }, opts)) }, opts));
  let diff = 0;
  for(let i = 0; i < back.length; i++) diff = Math.max(diff, Math.abs(again.delta[i] - c.delta[i]) * vScale);
  assert(diff < 1e-3, `re-carve is stable (max diff ${diff.toExponential(2)} m)`);
}
//5. a ridge taller than carveMaxCutM across the reach. The worst case is a route through
//   the filled pit behind it that the solve does NOT claim as a lake (autoLakes off here;
//   on island-sholes' jagged steep island such routes were trenched 40-77 m deep).
function ridgeCase(maxCut){
  //A 12 m ring around the source: an enclosed pit whose only way out is over the rim
  //(an open ridge just spills round its ends or off the map edge).
  const g = hillside();
  for(let y = 0; y < n; y++) for(let x = 0; x < n; x++){
    const r = Math.hypot(x - 64, y - 22);
    if(r >= 16 && r <= 20) g[y * n + x] += 12 / vScale;
  }
  const p = { routeWander: 0, autoLakes: false, carveMaxCutM: maxCut };
  const o = { w: n, h: n, geom: GEOM, params: p, intents: opts.intents };
  const res = Solve.run(Object.assign({ grid: g }, o));
  const cc = Solve.carveChannels(Object.assign({ grid: g, solve: res }, o));
  let deepest = 0;
  for(let i = 0; i < cc.delta.length; i++) deepest = Math.max(deepest, -cc.delta[i] * vScale);
  const g2 = new Float32Array(g.length);
  for(let i = 0; i < g.length; i++) g2[i] = g[i] + cc.delta[i];
  const res2 = Solve.run(Object.assign({ grid: g2 }, opts));   //default autoLakes on
  let pooled = 0;
  for(let y = 0; y < n; y++) for(let x = 0; x < n; x++){ if(Math.hypot(x - 64, y - 22) >= 15) continue; const i = y * n + x; if(res2.depth[i] > 0.5) pooled++; }
  return { deepest, pooled };
}
{
  const capped = ridgeCase(Solve.DEFAULTS.carveMaxCutM);
  const open = ridgeCase(40);
  assert(open.deepest > 6, `(control) an uncapped carve trenches the ridge (${open.deepest.toFixed(1)} m)`);
  assert(capped.deepest <= Solve.DEFAULTS.carveMaxCutM + 2.0, `the capped carve does not (${capped.deepest.toFixed(2)} m, limit ${Solve.DEFAULTS.carveMaxCutM} m + depth)`);
  assert(capped.pooled > 10, `the creek pools behind the ridge instead (${capped.pooled} cells deeper than 0.5 m inside the ring)`);
}
console.log(process.exitCode ? 'check-carve: FAIL' : 'check-carve: PASS');
