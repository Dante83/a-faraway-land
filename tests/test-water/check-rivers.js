//check-rivers — source routing, hydraulics sanity, and the regime classification.
//  1. A source on a tilted plane produces a downhill river reaching the map edge.
//  2. Manning behaves: steeper slope → faster, shallower water; discharge decays with
//     the soft absorption; velocity points downhill.
//  3. Froude energy: steep reach reads more turbulent than a gentle one.
//  4. Sinks absorb; minRiverDischarge gates wetness.
//  5. routeWander: twin sources on a planar slope merge (pure D8 keeps them parallel).
const { loadEngine, tiltedPlane, GEOM, assert } = require('./common');

const Solve = loadEngine();
const n = 128;

//--- 1+2+3: one source, two slopes ------------------------------------------------
//Sections 1-4 sample the channel ON the seed column, so they pin routeWander:0 (a
//wandering channel leaves column 64 by design — section 5 covers that behaviour).
function riverOn(hi, lo, discharge, params){
  const g = tiltedPlane(n, hi, lo);
  return Solve.run({ grid: g, w: n, h: n, geom: GEOM,
                     params: Object.assign({ routeWander: 0 }, params),
                     intents: { sources: [{ cx: 64, cy: 8, discharge }] } });
}

{
  const res = riverOn(0.5, 0.35, 4);                //gentle: ~0.06 m/m over 512 m... world slope
  assert(res.stats.riverCells > 80, `source carves a channel (${res.stats.riverCells} river cells)`);

  //The channel must reach the bottom edge (bar the last routing cell).
  let reachedBottom = false;
  for(let x = 0; x < n; x++) if(res.depth[(n - 2) * n + x] > 0) reachedBottom = true;
  assert(reachedBottom, 'river flows off the downhill edge');

  //Velocity along the channel points downhill (+Z = +y rows).
  let velOk = true, wetChannel = 0;
  for(let y = 12; y < n - 4; y += 8){
    const i = y * n + 64;
    if(res.depth[i] <= 0) continue;
    wetChannel++;
    if(res.velZ[i] <= 0) velOk = false;
  }
  assert(wetChannel > 5 && velOk, 'flow velocity points downhill along the channel');

  //Soft absorption: discharge at the bottom is less than injected but still flowing.
  const qTop = res.discharge[16 * n + 64], qBot = res.discharge[(n - 4) * n + 64];
  assert(qBot < qTop && qBot > qTop * 0.5, `downstream decay is soft (${qTop.toFixed(2)} → ${qBot.toFixed(2)} m³/s)`);
}

{
  //Same discharge, gentle vs steep plane → Manning says steeper is faster & shallower,
  //and the Froude energy must read higher.
  const gentle = riverOn(0.40, 0.36, 3);            //~9 m drop over 512 m
  const steep  = riverOn(0.70, 0.20, 3);            //~110 m drop over 512 m
  const mid = 64 * n + 64;
  const pick = (res) => {
    //sample the wet channel cell nearest mid-map on the seed column
    for(let dy = 0; dy < 40; dy++){
      for(const y of [64 + dy, 64 - dy]){
        const i = y * n + 64;
        if(res.depth[i] > 0 && (res.velX[i] || res.velZ[i])) return i;
      }
    }
    return mid;
  };
  const ig = pick(gentle), is = pick(steep);
  const vg = Math.hypot(gentle.velX[ig], gentle.velZ[ig]);
  const vs = Math.hypot(steep.velX[is], steep.velZ[is]);
  assert(vs > vg, `steeper reach is faster (${vs.toFixed(2)} vs ${vg.toFixed(2)} m/s)`);
  assert(steep.depth[is] < gentle.depth[ig] + 1e-6, `steeper reach is shallower (${steep.depth[is].toFixed(2)} vs ${gentle.depth[ig].toFixed(2)} m)`);
  assert(steep.energy[is] > gentle.energy[ig], `steeper reach reads more turbulent (${steep.energy[is].toFixed(2)} vs ${gentle.energy[ig].toFixed(2)})`);
  assert(gentle.energy[ig] >= 0 && steep.energy[is] <= 1, 'energy stays in 0..1');
}

//--- 4: sinks + discharge gate ------------------------------------------------------
{
  const g = tiltedPlane(n, 0.5, 0.35);
  const withSink = Solve.run({ grid: g, w: n, h: n, geom: GEOM, params: { routeWander: 0 },
    intents: { sources: [{ cx: 64, cy: 8, discharge: 2 }],
               sinks:   [{ cx: 64, cy: 64, radiusM: 24, absorb: 0.95 }] } });
  const noSink = Solve.run({ grid: g, w: n, h: n, geom: GEOM, params: { routeWander: 0 },
    intents: { sources: [{ cx: 64, cy: 8, discharge: 2 }] } });
  const qAfterSink = withSink.discharge[(n - 8) * n + 64];
  const qFree      = noSink.discharge[(n - 8) * n + 64];
  assert(qAfterSink < qFree * 0.2, `sink absorbs the river (${qFree.toFixed(2)} → ${qAfterSink.toFixed(2)} m³/s past it)`);

  //A trickle below minRiverDischarge must not wet anything.
  const trickle = Solve.run({ grid: g, w: n, h: n, geom: GEOM,
    intents: { sources: [{ cx: 64, cy: 8, discharge: 0.01 }] } });
  assert(trickle.stats.wetCells === 0, 'sub-threshold trickle stays dry');
}

//--- 5: routeWander merges parallel streams -----------------------------------------
//Twin sources in a BROAD GENTLE VALLEY: the cross-slope toward the axis is real but
//smaller than D8's quantization threshold (inward diagonal beats straight only when
//cross > 0.414·downslope), so pure D8 sends both streams dead straight down their own
//columns — the twin-river artifact Dante saw. The ρ8 weighting FEELS the sub-threshold
//lateral gradient (inward diagonal gets a fatter weight), so both streams drift to the
//valley axis and merge — and merged D8 paths never split.
{
  const valley = () => {
    const g = tiltedPlane(n, 0.5, 0.35);
    const sy = 0.15 / (n - 1);          //down-slope per row
    const cross = 0.25 * sy;            //cross-slope toward x=64 — under the 0.414·sy threshold
    for(let y = 0; y < n; y++)
      for(let x = 0; x < n; x++) g[y * n + x] += cross * Math.abs(x - 64);
    return g;
  };
  const twins = { sources: [{ cx: 58, cy: 8, discharge: 3 }, { cx: 70, cy: 8, discharge: 3 }] };
  const maxQBottom = (res) => {
    let q = 0;
    for(let y = n - 12; y < n - 2; y++)
      for(let x = 0; x < n; x++) q = Math.max(q, res.discharge[y * n + x]);
    return q;
  };
  const d8 = Solve.run({ grid: valley(), w: n, h: n, geom: GEOM,
                         params: { routeWander: 0 }, intents: twins });
  const rho = Solve.run({ grid: valley(), w: n, h: n, geom: GEOM, intents: twins });
  //Merged bottom discharge ≈ both sources (minus decay); unmerged ≈ one source.
  assert(maxQBottom(d8) < 4, `pure D8 keeps valley twins apart (bottom max ${maxQBottom(d8).toFixed(2)} m³/s — documents the artifact)`);
  assert(maxQBottom(rho) > 4, `default wander merges them at the axis (bottom max ${maxQBottom(rho).toFixed(2)} m³/s)`);
}

console.log(process.exitCode ? 'check-rivers: FAIL' : 'check-rivers: PASS');
