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

//--- 4: a steep chute that D8 can only zig-zag down (falls-lab D, 2026-09-22) ------------
//  A 32° chute dropping ~4.5 m, in a 10 m channel running at atan(1/2) off the grid axes
//  (1 m cells), so D8 must alternate straight and diagonal steps. Straight steps measure
//  only 32°·(2/√5) ≈ 29°: the old per-step test failed every one of them, split the run
//  into pieces under waterfallMinDropM and culled them all, leaving the water on the face
//  as a flowing surface (island-sholes' steep island). The bed gradient along the flow
//  keeps it one fall.
{
  const m = 160, geom = { spacingWorld: 1, vScale: 140 }, vr0 = -20;
  const s5 = Math.sqrt(5), tanC = Math.tan(32 * Math.PI / 180), u0 = 70, L = 4.5 / tanC;
  const floorAt = u => u < u0 ? 40 - 0.01 * u
                     : (u < u0 + L ? 40 - 0.01 * u0 - tanC * (u - u0) : 40 - 0.01 * u0 - 4.5 - 0.01 * (u - u0 - L));
  const g = new Float32Array(m * m);
  for(let y = 0; y < m; y++){
    for(let x = 0; x < m; x++){
      const px = x + 0.5 - 20, py = y + 0.5 - 10;           //the axis passes (20, 10)
      const u = (px + 2 * py) / s5, d = Math.abs(-2 * px + py) / s5, t = d / 5;
      const rise = 0.02 * d + 0.6 * 6 * Math.log1p(Math.exp((d - 20) / 6));
      g[y * m + x] = (floorAt(u) + rise - 0.5 * Math.max(0, 1 - t * t) - vr0) / geom.vScale;
    }
  }
  const res = Solve.run({ grid: g, w: m, h: m, geom: geom,
                          intents: { sources: [{ cx: 24, cy: 18, discharge: 6.4 }] } });
  //The chute's cells: u in [u0 - 2, u0 + L + 2] along the axis.
  const onChute = s => { const u = (s.cx0 + 0.5 - 20 + 2 * (s.cy0 + 0.5 - 10)) / s5; return u > u0 - 2 && u < u0 + L + 2; };
  const f = res.waterfalls.filter(onChute);
  const desc = res.waterfalls.map(s => `(${s.cx0},${s.cy0}) ${s.dropM.toFixed(1)} m`).join(', ') || 'none';
  assert(f.length >= 1, `the zig-zag chute is a waterfall (${desc})`);
  if(f.length) assert(Math.max(...f.map(s => s.dropM)) >= 3.0, `as one segment, with most of the face's drop (${Math.max(...f.map(s => s.dropM)).toFixed(2)} m of 4.5)`);
}

//--- 5: the exported water carries its discharge, right up to the lip (2026-09-22) -------
//  depth × speed summed across a section must be the reach's Q. It carried 1/7 of it on
//  falls-lab: speed from the first (farthest) disc, a Manning slope measured across the fall,
//  and an edge ramp + surface smoothing that walked up from the fall's foot and flattened
//  the creek to a 15 cm film for 180 m above an 18 m drop.
{
  const Qs = 5;
  const g = cliff(n, 64, 3, 0.6, 0.6 - 60 / GEOM.vScale);
  const res = Solve.run({ grid: g, w: n, h: n, geom: GEOM,
                          intents: { sources: [{ cx: 40, cy: 8, discharge: Qs }] } });
  const sp = GEOM.spacingWorld;
  const section = row => {
    let f = 0, dMax = 0;
    for(let x = 0; x < n; x++){
      const i = row * n + x, d = res.depth[i];
      if(d > 0){ f += d * Math.abs(res.velZ[i]) * sp; dMax = Math.max(dMax, d); }
    }
    return { f, dMax };
  };
  for(const row of [30, 50, 60]){
    const s5 = section(row);
    assert(Math.abs(s5.f - Qs) < 0.25 * Qs, `row ${row}: the section carries Q (±25%: one row across a D8 zig-zag on 4 m cells) (${s5.f.toFixed(2)} of ${Qs} m³/s, ${s5.dMax.toFixed(2)} m deep)`);
  }
}


//--- 4: coherent falls (Dante 2026-10-24: "sprouting and firing every which way") ------
{
  const drop = 0.6 - 60 / GEOM.vScale;
  const flip = (g) => { const o = new Float32Array(n * n); for(let y = 0; y < n; y++) for(let x = 0; x < n; x++) o[y * n + x] = g[(n - 1 - y) * n + x]; return o; };
  //a. A trickle over the cliff is a steep creek, not a fall.
  const trickle = Solve.run({ grid: cliff(n, 64, 3, 0.6, drop), w: n, h: n, geom: GEOM, params: { riverAbsorbPerKm: 0 },
                              intents: { sources: [{ cx: 40, cy: 8, discharge: 0.2 }] } });
  assert(trickle.waterfalls.length === 0, `a 0.2 m³/s trickle over the cliff makes no fall (${trickle.waterfalls.length})`);
  //b. The same cliff with the water running toward −y: still ONE fall, not stacked pieces.
  const up = Solve.run({ grid: flip(cliff(n, 64, 3, 0.6, drop)), w: n, h: n, geom: GEOM, params: { routeWander: 0 },
                         intents: { sources: [{ cx: 40, cy: n - 9, discharge: 5 }] } });
  assert(up.waterfalls.length === 1, `flowing toward −y the cliff is one fall (${up.waterfalls.map(f => f.cy0 + '→' + f.cy1).join(', ')})`);
  if(up.waterfalls.length) assert(up.waterfalls[0].dropM > 50, `...carrying the whole drop (${up.waterfalls[0].dropM.toFixed(1)} m)`);
  //c. Two creeks a few metres apart over one edge: one fall, both discharges, both widths.
  const twin = Solve.run({ grid: cliff(n, 64, 3, 0.6, drop), w: n, h: n, geom: GEOM, params: { routeWander: 0 },
                           intents: { sources: [{ cx: 40, cy: 8, discharge: 3 }, { cx: 42, cy: 8, discharge: 3 }] } });
  assert(twin.waterfalls.length === 1, `two creeks side by side over one edge make one fall (${twin.waterfalls.length})`);
  if(twin.waterfalls.length) assert(twin.waterfalls[0].dischargeM3s > 5.5, `...carrying both (${twin.waterfalls[0].dischargeM3s.toFixed(2)} m³/s)`);
  //c2. Strands meeting ON the face, in a funnel cut into the cliff. Two that went over the lip
  //side by side and met partway down are one fall carrying their water once (the lower cells'
  //Q already holds both): the joining strand ended on the cliff, and merged side by side its
  //discharge was counted twice (9 m³/s of 6) and the foot slid off the funnel (sunken-shores,
  //2026-10-25). Two from lips far apart that meet on the way down stay two falls.
  const funnel = (gm, a, b) => {
    const g = cliff(n, 64, 16, 0.6, drop);
    for(let y = 64; y < n; y++) for(let x = 0; x < n; x++) g[y * n + x] -= (5 / GEOM.vScale) * Math.max(0, 14 - Math.abs(x - 40)) * Math.min(1, (y - 63) / 16);
    return Solve.run({ grid: g, w: n, h: n, geom: gm, params: { routeWander: 0 },
                       intents: { sources: [{ cx: a, cy: 8, discharge: 3 }, { cx: b, cy: 8, discharge: 3 }] } }).waterfalls;
  };
  const near = funnel({ spacingWorld: 1, vScale: GEOM.vScale }, 38, 42);
  assert(near.length === 1 && Math.abs(near[0].dischargeM3s - 6) < 0.1 && near[0].cx1 === 40,
         `two strands over one lip meeting on the face are one fall, its water counted once (${near.map(f => f.cx0 + '→' + f.cx1 + ' ' + f.dischargeM3s.toFixed(1) + ' m³/s').join(', ')})`);
  const far = funnel(GEOM, 31, 49);
  assert(far.length === 2, `two from lips 72 m apart that meet on the way down stay two falls (${far.length})`);
  //d. Every fall says which way the water goes over: down the reach (+y here, −y flipped).
  const f0 = Solve.run({ grid: cliff(n, 64, 3, 0.6, drop), w: n, h: n, geom: GEOM, intents: { sources: [{ cx: 40, cy: 8, discharge: 5 }] } }).waterfalls[0];
  assert(f0 && f0.ny > 0.9, `the fall's normal runs down the reach (${f0 ? f0.nx.toFixed(2) + ', ' + f0.ny.toFixed(2) : '-'})`);
  if(up.waterfalls.length) assert(up.waterfalls[0].ny < -0.9, `...and up the grid when the water runs that way (${up.waterfalls[0].ny.toFixed(2)})`);
  //e. A canyon whose creek runs diagonally down the cliff: the normal follows the creek, not
  //the cliff face (the walls are what the old lip-slope heading read).
  const can = cliff(n, 64, 3, 0.6, drop);
  for(let y = 0; y < n; y++) for(let x = 0; x < n; x++){
    const d = Math.abs((x - 20) - 0.6 * y) / Math.sqrt(1 + 0.36);
    if(d < 4) can[y * n + x] -= (8 / GEOM.vScale) * (1 - (d / 4) ** 2);
  }
  const cf = Solve.run({ grid: can, w: n, h: n, geom: GEOM, params: { routeWander: 0 }, intents: { sources: [{ cx: 21, cy: 2, discharge: 5 }] } }).waterfalls;
  const cl = Math.sqrt(1 + 0.36), ex = 0.6 / cl, ey = 1 / cl;
  assert(cf.length >= 1 && cf.every(f => f.nx * ex + f.ny * ey > 0.9), `a fall in a diagonal canyon faces along the canyon (${cf.map(f => f.nx.toFixed(2) + ',' + f.ny.toFixed(2)).join(' ')})`);
}

console.log(process.exitCode ? 'check-falls-autolakes: FAIL' : 'check-falls-autolakes: PASS');
