//check-falls-autolakes — waterfall segment extraction and auto-lake pooling.
//  1. A river crossing a cliff terrace emits a waterfall segment with sane geometry.
//  2. A river routed through an unclaimed depression fills it to its spill (auto-lake),
//     the lake is still, and the river continues out the other side.
//  3. autoLakes:false leaves the depression dry (routing unaffected).
const { loadEngine, tiltedPlane, cliff, GEOM, assert } = require('./common');

const Solve = loadEngine();
const n = 128;

//--- 1: cliff waterfall --------------------------------------------------------------
{
  //60 m drop over 3 cells (12 m) ≈ 79° — way past the 30° threshold.
  const g = cliff(n, 64, 3, 0.6, 0.6 - 60 / GEOM.vScale);
  const res = Solve.run({ grid: g, w: n, h: n, geom: GEOM,
                          intents: { sources: [{ cx: 40, cy: 8, discharge: 5 }] } });
  assert(res.waterfalls.length >= 1, `cliff produces a waterfall segment (${res.waterfalls.length})`);
  if(res.waterfalls.length){
    const f = res.waterfalls[0];
    assert(f.dropM > 30, `segment drop is the cliff's (${f.dropM.toFixed(1)} m)`);
    assert(f.h0 > f.h1, 'segment top is above its foot');
    assert(f.cy0 >= 62 && f.cy1 <= 70, `segment brackets the cliff edge (rows ${f.cy0}→${f.cy1})`);
    assert(f.widthM > 0 && f.dischargeM3s > 0, 'segment carries width + discharge metadata');
  }
  //Fall cells read fully turbulent.
  let cliffEnergy = 0;
  for(let x = 0; x < n; x++) cliffEnergy = Math.max(cliffEnergy, res.energy[65 * n + x]);
  assert(cliffEnergy === 1, 'waterfall cells saturate the energy field');
}

//--- 2+3: auto-lake in a mid-slope depression -----------------------------------------
{
  const mk = () => {
    const g = tiltedPlane(n, 0.55, 0.4);
    //Depression at (64, 64): 20-cell radius, 12 m deep below the local plane.
    for(let y = 44; y <= 84; y++){
      for(let x = 44; x <= 84; x++){
        const d2 = ((x - 64) ** 2 + (y - 64) ** 2) / 400;
        if(d2 < 1) g[y * n + x] -= (12 / GEOM.vScale) * (1 - d2);
      }
    }
    return g;
  };
  const intents = { sources: [{ cx: 64, cy: 8, discharge: 4 }] };

  const withAuto = Solve.run({ grid: mk(), w: n, h: n, geom: GEOM, intents });
  const auto = withAuto.bodies.find(b => b.kind === 'lake' && b.auto);
  assert(!!auto && auto.cells > 100, `river pools in the depression (auto-lake, ${auto ? auto.cells : 0} cells)`);
  const c = 64 * n + 64;
  //Spill sits at the pit's DOWNHILL rim, which the plane tilt puts ~5 m below the plane
  //at the centre — so the pool is 12 − ~5 m deep there, not the full pit depth.
  assert(withAuto.depth[c] > 6, `auto-lake is deep where the pit is (${withAuto.depth[c].toFixed(1)} m)`);
  assert(withAuto.velX[c] === 0 && withAuto.velZ[c] === 0, 'auto-lake is still');
  let beyondWet = false;
  for(let x = 0; x < n; x++) if(withAuto.depth[(n - 4) * n + x] > 0) beyondWet = true;
  assert(beyondWet, 'river continues past the auto-lake to the map edge');

  const noAuto = Solve.run({ grid: mk(), w: n, h: n, geom: GEOM, intents, params: { autoLakes: false } });
  //The river still CHANNELS through the pit (thin stamped water along the D8 line) —
  //the toggle controls pooling, not routing. Thin channel ≠ the ~7 m pool.
  assert(noAuto.depth[c] < 1.5, `autoLakes:false leaves a channel, not a pool (${noAuto.depth[c].toFixed(2)} m)`);
  let stillReaches = false;
  for(let x = 0; x < n; x++) if(noAuto.depth[(n - 4) * n + x] > 0) stillReaches = true;
  assert(stillReaches, 'routing across the depression is unaffected by the toggle');
}

console.log(process.exitCode ? 'check-falls-autolakes: FAIL' : 'check-falls-autolakes: PASS');
