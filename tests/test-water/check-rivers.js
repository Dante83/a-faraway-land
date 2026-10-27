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


//--- 6: a canyon that forks splits its river (Dante 2026-10-24) -------------------
//A trunk canyon runs down the middle, then splits round a wedge into two arms. Single-
//path routing sent the whole creek down one arm (a coin flip under wander) and left the
//other dry. The fork rule splits it; a smooth hillside never forks.
{
  const segDist = (px, py, ax, ay, bx, by) => {
    const vx = bx - ax, vy = by - ay, t = Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / (vx * vx + vy * vy)));
    const dx = px - ax - t * vx, dy = py - ay - t * vy;
    return Math.sqrt(dx * dx + dy * dy);
  };
  const yCanyon = () => {
    const g = tiltedPlane(n, 0.6, 0.4);
    for(let y = 0; y < n; y++) for(let x = 0; x < n; x++){
      const d = Math.min(segDist(x, y, 64, 0, 64, 50), segDist(x, y, 64, 50, 30, n - 1), segDist(x, y, 64, 50, 98, n - 1));
      if(d < 5) g[y * n + x] -= 0.05 * (1 - (d / 5) ** 2);
    }
    return g;
  };
  const armQ = (res, lo, hi) => { let q = 0; for(let x = lo; x < hi; x++) q = Math.max(q, res.discharge[110 * n + x]); return q; };
  const armWet = (res, lo, hi) => { let c = 0; for(let x = lo; x < hi; x++) if(res.depth[110 * n + x] > 0) c++; return c; };
  const src = { sources: [{ cx: 64, cy: 2, discharge: 8 }] };
  for(const wander of [0, 0.5]){
    const res = Solve.run({ grid: yCanyon(), w: n, h: n, geom: GEOM, params: { routeWander: wander }, intents: src });
    const qa = armQ(res, 20, 64), qb = armQ(res, 64, 108);
    assert(res.stats.forks > 0, `wander ${wander}: the canyon fork is found (${res.stats.forks} fork cells)`);
    assert(qa > 2 && qb > 2, `wander ${wander}: both arms carry water (${qa.toFixed(2)} / ${qb.toFixed(2)} m³/s)`);
    assert(Math.abs(qa - qb) < 0.35 * (qa + qb), `wander ${wander}: a symmetric fork splits about evenly`);
    assert(armWet(res, 20, 64) > 0 && armWet(res, 64, 108) > 0, `wander ${wander}: both arms are stamped as water`);
  }
  {
    //The carve cuts a bed down BOTH arms, and no bank band dams the weaker one's mouth.
    const g = yCanyon();
    const res = Solve.run({ grid: g, w: n, h: n, geom: GEOM, intents: src });
    const cv = Solve.carveChannels({ grid: g, w: n, h: n, geom: GEOM, solve: res });
    const cutArm = (lo, hi) => { let m = 0; for(let x = lo; x < hi; x++) m = Math.min(m, cv.delta[110 * n + x]); return -m * GEOM.vScale; };
    assert(cutArm(20, 64) > 0.05 && cutArm(64, 108) > 0.05, `the carve cuts both arms (${cutArm(20, 64).toFixed(2)} / ${cutArm(64, 108).toFixed(2)} m)`);
    const g2 = g.map((v, i) => v + cv.delta[i]);
    const re = Solve.run({ grid: g2, w: n, h: n, geom: GEOM, intents: src });
    const qa = armQ(re, 20, 64), qb = armQ(re, 64, 108);
    assert(qa > 1.5 && qb > 1.5, `the re-solve on the carved ground still splits (${qa.toFixed(2)} / ${qb.toFixed(2)} m³/s)`);
  }
  {
    //The same fork on a face steeper than a fall (waterfallSlopeDeg) is one sheet, not two.
    //A gorge 16x deeper than the gentle one, down a 44° face.
    const steep = () => { const g = yCanyon(); for(let y = 0; y < n; y++) for(let x = 0; x < n; x++){
      const i = y * n + x, base = 0.6 - 0.2 * (y / (n - 1)); g[i] = base + 16 * (g[i] - base) - 2.0 * (y / (n - 1)); } return g; };
    const wetForks = (res) => { let c = 0; for(let i = 0; i < n * n; i++) if(res.down2[i] >= 0 && res.discharge[i] >= 0.05) c++; return c; };
    const off = Solve.run({ grid: steep(), w: n, h: n, geom: GEOM, params: { waterfallSlopeDeg: 89 }, intents: src });
    const on = Solve.run({ grid: steep(), w: n, h: n, geom: GEOM, intents: src });
    assert(wetForks(off) > 0, `(control) without the steep guard the gorge forks down the face (${wetForks(off)})`);
    assert(wetForks(on) === 0, `on a face steeper than a fall the water does not fork (${wetForks(on)} wet fork cells)`);
  }
  const plane = Solve.run({ grid: tiltedPlane(n, 0.6, 0.4), w: n, h: n, geom: GEOM, intents: src });
  assert(plane.stats.forks === 0, `a smooth hillside never forks (${plane.stats.forks})`);
  const off = Solve.run({ grid: yCanyon(), w: n, h: n, geom: GEOM, params: { forkMinShare: 0 }, intents: src });
  assert(off.stats.forks === 0 && Math.min(armQ(off, 20, 64), armQ(off, 64, 108)) < 0.05, 'forkMinShare 0 restores single-path routing (one arm dry)');
}

//--- a creek stepping into a pond does not drape water up the bank beside it ----------------------
//5b tilts the water beside each centreline cell along that cell's step. Unbounded, and measured
//against a step into a pond (1.5 m down), it raised bank cells far up the steep side of the valley
//by metres, and the water stood on the hillside at the 5b cap (sunken-shores 655,390, 2026-10-25).
{
  const nT = 160, G2 = { spacingWorld: 0.5, vScale: 562 }, Nm = m => (m + 50) / 562, Cy = 80, X0 = 100;
  const g = new Float32Array(nT * nT);
  for(let y = 0; y < nT; y++) for(let x = 0; x < nT; x++){
    let m = 6 - 0.01 * x;                                                     //valley floor falling east
    if(y > Cy) m += 0.35 * (y - Cy);                                          //steep south bank
    if(y < Cy) m += 0.15 * (Cy - y);
    const r = Math.hypot(x - (X0 + 14), y - (Cy - 14));
    if(r < 14) m = Math.min(m, 6 - 0.01 * X0 - 1.5 - 1.5 * (1 - r / 14));      //a pond NE of the valley's end
    if(x > X0 + 2 && r >= 14) m = Math.max(m, 9);
    if(Math.abs(x - (X0 + 14)) < 3 && y < Cy - 14) m = 6 - 0.01 * X0 - 1.6 - 0.05 * (Cy - 14 - y);   //its outlet
    if(x < 3) m = Math.max(m, 9);
    g[y * nT + x] = Nm(m);
  }
  const r = Solve.run({ grid: g, w: nT, h: nT, geom: G2, intents: { seaLevel: Nm(-40), sources: [{ cx: 4, cy: Cy, discharge: 9 }] },
                        params: { routeWander: 0 } });
  let worst = 0;
  for(let y = Cy + 2; y < nT; y++) for(let x = 60; x < nT; x++){
    const i = y * nT + x;
    if(r.depth[i] > 0.03 && r.body[i] < 0) worst = Math.max(worst, (r.level[i] - Nm(6 - 0.01 * x)) * 562);
  }
  assert(worst < 1.5, `bank water near the pond stands at most ${worst.toFixed(2)} m over the valley floor (was 4.23 m)`);
}

//--- a chute too short for a fall runs as one sloping sheet, not a stair of terraces ------------------
//A run of fall-steep steps stage 7 culls (under waterfallMinDropM) has no sheet over it. Held flat
//per step like a fall's, each step stamped a terrace of its own and the ground showed between them,
//"layered stripes of land in front of the water" (sunken-shores 670,384, 2026-10-25).
{
  const nT = 120, G2 = { spacingWorld: 0.5, vScale: 562 }, Nm = m => (m + 50) / 562, Cy = 60, XC = 60;
  const floor = x => 10 - 0.01 * x - (x <= XC ? 0 : Math.min(1.6, 0.4 * (x - XC)));   //1.6 m over 2 m: ~39°
  const g = new Float32Array(nT * nT);
  for(let y = 0; y < nT; y++) for(let x = 0; x < nT; x++){
    g[y * nT + x] = Nm(floor(x) + 0.08 * Math.abs(y - Cy) + (x < 3 ? 5 : 0));
  }
  const r = Solve.run({ grid: g, w: nT, h: nT, geom: G2, intents: { seaLevel: Nm(-40), sources: [{ cx: 4, cy: Cy, discharge: 3 }] },
                        params: { routeWander: 0 } });
  assert(r.waterfalls.length === 0, `the chute is rapids, not a fall (${r.waterfalls.length} falls)`);
  let gaps = 0;
  for(let y = Cy - 1; y <= Cy + 1; y++){                     //the core: the banks narrow at the brink
    let wetBefore = false, dryRun = 0;
    for(let x = XC - 10; x <= XC + 14; x++){
      const wet = r.depth[y * nT + x] > 0.005;
      if(wet){ if(wetBefore) gaps += dryRun; wetBefore = true; dryRun = 0; } else if(wetBefore) dryRun++;
    }
  }
  assert(gaps === 0, `down the chute the channel stays wet beside its centreline (${gaps} dry cells between wet ones)`);
}

//--- the current follows the creek, not its D8 steps ---
//A valley heading 1:2 off the grid: D8 alternates straight and diagonal steps down it, and a current
//taken from each one swung ±45° cell to cell, water seeming to come in from the sides (Dante,
//2026-10-26). The reach's chord heads it down the valley.
{
  const n = 96, fx = 1 / Math.sqrt(5), fy = 2 / Math.sqrt(5);
  const g = new Float32Array(n * n);
  for(let y = 0; y < n; y++) for(let x = 0; x < n; x++){
    const u = x * fx + y * fy, v = -x * fy + y * fx + 20;
    g[y * n + x] = 0.6 - 0.002 * u + 0.004 * Math.abs(v);
  }
  const intents = { sources: [{ cx: 30, cy: 15, discharge: 4 }] };     //on the thalweg (v = 0: y = 2x − 20√5)
  const heading = P => {
    const r = Solve.run({ grid: g, w: n, h: n, geom: GEOM, intents, params: Object.assign({ routeWander: 0 }, P) });
    const off = [];
    for(let i = 0; i < n * n; i++){
      const s = Math.hypot(r.velX[i], r.velZ[i]);
      if(!(r.depth[i] > 0) || r.body[i] >= 0 || s < 0.05) continue;
      off.push(Math.acos(Math.max(-1, Math.min(1, (r.velX[i] * fx + r.velZ[i] * fy) / s))) * 180 / Math.PI);
    }
    off.sort((a, b) => a - b);
    return { cells: off.length, median: off[off.length >> 1] || 0, wide: off.filter(a => a > 15).length / Math.max(1, off.length) };
  };
  const on = heading({}), off = heading({ flowTangentCells: 0 });
  assert(off.wide > 0.5, `(control) from single D8 steps the current swings: ${(100 * off.wide).toFixed(0)}% of ${off.cells} cells over 15° off the valley (median ${off.median.toFixed(1)}°)`);
  assert(on.cells > 100 && on.median < 8 && on.wide < 0.15, `the current runs down the valley: median ${on.median.toFixed(1)}° off, ${(100 * on.wide).toFixed(1)}% over 15° (${on.cells} cells)`);
}

console.log(process.exitCode ? 'check-rivers: FAIL' : 'check-rivers: PASS');
