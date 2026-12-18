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

//2. surface ≈ original ground along the channel centre, less the incision (1d: the river runs
//carveIncisionK x its width under the land, at most carveIncisionMaxM; 14 m wide here, so 1 m)
const D0 = Solve.DEFAULTS, incM = Math.min(D0.carveIncisionMaxM, D0.carveIncisionK * D0.widthK * Math.sqrt(12.5));
let checked = 0, worst = 0;
for(let y = 20; y < n - 20; y += 4){
  let best = -1, bestV = 0;
  for(let x = 0; x < n; x++){
    const i = y * n + x, v = carved.velX[i] * carved.velX[i] + carved.velZ[i] * carved.velZ[i];
    if(carved.depth[i] > 0 && v > bestV){ bestV = v; best = i; }
  }
  if(best < 0) continue;
  checked++;
  worst = Math.max(worst, Math.abs(carved.level[best] - g0[best] + incM / vScale) * vScale);
}
//Tolerance: these cells are 4 m, and on the 0.09 m-per-cell cross-slope the re-solved
//centreline may sit one cell off the original path.
assert(checked > 10 && worst < 0.2, `re-solved surface follows the original ground, ${incM.toFixed(2)} m under it (${checked} rows, worst ${worst.toFixed(3)} m)`);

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
  //the plain carve's cap (a fall site over the rim has its own, carveFallMaxCutM: check-fall-sites)
  const p = { routeWander: 0, autoLakes: false, carveMaxCutM: maxCut, carveFallSites: false };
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
//6. A steep chute is carved into STEPS (carveStepChutes, Dante 2026-09-22: fast water cuts a
//   steep face into falls and pools). 1 m cells: a creek in a parabolic channel drops 12 m
//   over 12 m (45°). Carved and re-solved, the face is ≥ 3 falls, each ≥ waterfallMinDropM,
//   together carrying most of the drop; with the option off it stays one chute. The carve
//   never raises the bed of the face.
{
  const m = 96, geom = { spacingWorld: 1, vScale: 100 }, vr0 = -20;
  const floorAt = y => y < 40 ? 50 - 0.01 * y : (y < 52 ? 49.6 - (y - 40) : 37.6 - 0.01 * (y - 52));
  const g = new Float32Array(m * m);
  for(let y = 0; y < m; y++) for(let x = 0; x < m; x++){
    const d = Math.abs(x + 0.5 - 48.5), t = d / 5;
    g[y * m + x] = (floorAt(y + 0.5) + 0.02 * d + 0.6 * 6 * Math.log1p(Math.exp((d - 20) / 6)) - 0.5 * Math.max(0, 1 - t * t) - vr0) / geom.vScale;
  }
  const intents = { sources: [{ cx: 48, cy: 4, discharge: 6.4 }] };
  const carved = (on, sites = false) => {
    //(carveIncisionK 0: the incision eases to nothing at every fall cell, and on an unstepped face
    //that is a step of its own; this guards the stepping, not the incision)
    const params = { carveStepChutes: on, carveFallSites: sites, routeWander: 0, carveIncisionK: 0 };
    const r1 = Solve.run({ grid: g, w: m, h: m, geom, intents, params });
    const c = Solve.carveChannels({ grid: g, w: m, h: m, geom, solve: r1, params });
    const g2 = Float32Array.from(g, (v, i) => v + c.delta[i]);
    const r2 = Solve.run({ grid: g2, w: m, h: m, geom, intents, params });
    return { falls: r2.waterfalls.filter(f => f.cy0 >= 36 && f.cy0 <= 56), c };
  };
  const on = carved(true), off = carved(false), site = carved(true, true);
  const desc = f => f.map(s => `${s.cy0}→${s.cy1} ${s.dropM.toFixed(1)} m`).join(', ');
  assert(off.falls.length === 1, `(control) unstepped, the face is one chute (${desc(off.falls)})`);
  assert(on.falls.length >= 3 && on.falls.every(f => f.dropM >= Solve.DEFAULTS.waterfallMinDropM),
         `stepped, it is a staircase of falls (${desc(on.falls)})`);
  const total = on.falls.reduce((a, f) => a + f.dropM, 0);
  assert(total > 8, `the steps carry most of the 12 m (${total.toFixed(1)} m)`);
  assert(on.c.stats.steppedCells > 0, `cells were stepped (${on.c.stats.steppedCells})`);
  //With fall sites (1c) the same chute is re-planned: the most steps whose treads hold the
  //jet's landing and its pool (5 m: half this creek's width) in the chute's 12 m. That is 2.
  assert(site.c.stats.fallSites >= 2 && site.falls.length >= 2 &&
         site.falls.every(f => f.dropM >= Solve.DEFAULTS.waterfallMinDropM),
         `with fall sites, a staircase of ${site.c.stats.fallSites} sites (${desc(site.falls)})`);
}
//--- the carve keeps an authored lake's rim (carveLakeRimM) ----------------------------------
//checkerboard-islands (2026-12-16): the creek out of a small crater lake was trenched from the
//lake's edge on, lowering the crest the lake pours over (6.00 -> 5.24 m), so the re-solve poured
//1.7x harder, and at full size drained the crater. A crater on a cone, notched north, 0.5 m cells.
{
  const n = 160, geom = { spacingWorld: 0.5, vScale: 320 }, N = (m) => m / 320, base = 0.25;
  const g = new Float32Array(n * n);
  for(let y = 0; y < n; y++) for(let x = 0; x < n; x++){
    const r = Math.hypot(x - 80, y - 80) * 0.5;                                  //metres
    let v = base + N(10) - N(0.35) * Math.max(0, r - 9);                          //cone, top 10 m
    if(r < 7) v = base + N(5) + N(3) * (r / 7) ** 2;                               //crater floor 5..8 m
    if(x >= 78 && x <= 82 && y < 80 && r >= 6 && r <= 10) v = Math.min(v, base + N(8.6));   //notch north, crest 8.6 m
    g[y * n + x] = Math.max(0, v);
  }
  const intents = { seaLevel: base, lakes: [{ cx: 80, cy: 80, level: base + N(9.5), pours: true }] };
  const trial = (params) => {
    const r1 = Solve.run({ grid: g, w: n, h: n, geom, intents, params });
    const c = Solve.carveChannels({ grid: g, w: n, h: n, geom, params, solve: r1 });
    const cg = new Float32Array(n * n);
    for(let i = 0; i < n * n; i++) cg[i] = Math.min(1, Math.max(0, g[i] + c.delta[i]));
    const r2 = Solve.run({ grid: cg, w: n, h: n, geom, intents, params, fallSites: c.fallSites, spillForks: c.spillForks });
    const lk = (r) => r.bodies.find((b) => b.kind === 'lake' && !b.auto) || { cells: 0, outletM3s: 0 };
    return { a: lk(r1), b: lk(r2), held: c.stats.lakeRimCells };
  };
  const on = trial({}), off = trial({ carveLakeRimM: 0 });
  assert(on.held > 0 && on.b.cells >= 0.9 * on.a.cells && on.b.outletM3s <= 2 * on.a.outletM3s,
         `the carve keeps the lake's rim: ${on.a.cells} -> ${on.b.cells} cells, outlet ${on.a.outletM3s.toFixed(2)} -> ${on.b.outletM3s.toFixed(2)} m³/s (${on.held} rim cells held)`);
  assert(off.b.outletM3s > 4 * off.a.outletM3s,
         `control (carveLakeRimM 0): the trench lowers the crest (outlet ${off.a.outletM3s.toFixed(2)} -> ${off.b.outletM3s.toFixed(2)} m³/s)`);
}

console.log(process.exitCode ? 'check-carve: FAIL' : 'check-carve: PASS');
