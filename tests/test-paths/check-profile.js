//check-profile — the grade-limited roadbed: hugs flat ground, obeys the grade limit on
//steep ground, anchors to the terrain at both ends, floats over gullies (the bridge
//classifier's input), and degrades to "exactly the ground" when the limit is off.
const { loadSolver, flat, ramp, gully, assert, approx } = require('./common');

const PS = loadSolver();

function line(z0, z1){ return [{ x: 0, y: 0, z: z0 }, { x: 0, y: 0, z: (z0 + z1) / 2 }, { x: 0, y: 0, z: z1 }]; }

//1. Flat ground → the roadbed IS the ground.
{
  const sv = PS.solve({ points: line(0, 200), curve: 'line', sampleHeight: flat(12),
                        params: { maxGradePct: 8 } });
  let maxDev = 0;
  for(let i = 0; i < sv.n; i++) maxDev = Math.max(maxDev, Math.abs(sv.y[i] - sv.ground[i]));
  assert(maxDev < 1e-3, `flat ground: profile deviates ${maxDev.toFixed(6)} m (≈0 expected)`);
  assert(sv.spans.length === 1 && sv.spans[0].state === 'surface', 'flat ground: one all-surface span');
}

//2a. Gentle 10% ramp, 8% limit: the budget absorbs the excess — interior grade holds the
//limit, both endpoints meet the ground, and the roadbed never strays past the budget.
{
  const sv = PS.solve({ points: line(0, 200), curve: 'line', sampleHeight: ramp(0.10),
                        params: { maxGradePct: 8, maxCutFillM: 3 } });
  assert(approx(sv.y[0], sv.ground[0], 0.05), `start anchored (Δ=${Math.abs(sv.y[0] - sv.ground[0]).toFixed(3)} m)`);
  assert(approx(sv.y[sv.n - 1], sv.ground[sv.n - 1], 0.05), `end anchored (Δ=${Math.abs(sv.y[sv.n - 1] - sv.ground[sv.n - 1]).toFixed(3)} m)`);
  let worst = 0, worstDev = 0;
  for(let i = 1; i < sv.n; i++){
    worstDev = Math.max(worstDev, Math.abs(sv.y[i] - sv.ground[i]));
    if(sv.s[i] < 35 || sv.s[i] > sv.length - 35) continue;
    worst = Math.max(worst, Math.abs((sv.y[i] - sv.y[i - 1]) / (sv.s[i] - sv.s[i - 1])));
  }
  assert(worst <= 0.08 + 5e-3, `interior grade ≤ 8% (worst ${(worst * 100).toFixed(2)}%)`);
  assert(worstDev <= 3 + 0.05, `cut/fill stays inside the budget (worst ${worstDev.toFixed(2)} m)`);
}

//2b. 30% ramp: steeper than the budgeted limit can absorb → grade goes best-effort (the
//roadbed follows the ground within the budget) and the classifier flags stairs.
{
  const sv = PS.solve({ points: line(0, 300), curve: 'line', sampleHeight: ramp(0.30),
                        params: { maxGradePct: 8, stairsGradePct: 20, maxCutFillM: 3 } });
  let worstDev = 0;
  for(let i = 0; i < sv.n; i++) worstDev = Math.max(worstDev, Math.abs(sv.y[i] - sv.ground[i]));
  assert(worstDev <= 3 + 0.25, `unsatisfiable grade: deviation capped by the budget (worst ${worstDev.toFixed(2)} m)`);
  assert(sv.spans.some(sp => sp.state === 'stairs'), 'sustained 30% ground classifies a stairs span');
}

//3. Grade limit OFF → profile == ground everywhere (the "hug the terrain" trail).
{
  const sv = PS.solve({ points: line(0, 200), curve: 'line', sampleHeight: ramp(0.30),
                        params: { maxGradePct: 0 } });
  let maxDev = 0;
  for(let i = 0; i < sv.n; i++) maxDev = Math.max(maxDev, Math.abs(sv.y[i] - sv.ground[i]));
  assert(maxDev < 1e-6, 'maxGrade 0: profile is exactly the ground');
}

//4. Deep gully mid-route, DEFAULT budgets: the span classifies as a bridge and the
//roadbed CHORDS straight across it (the deck line) — while outside bridge spans the
//tight fill budget still forbids causeways.
{
  const sv = PS.solve({ points: line(0, 200), curve: 'line', sampleHeight: gully(100, 30, 12),
                        params: { maxGradePct: 8, bridgeClearM: 2.5 } });
  const br = sv.spans.find(sp => sp.state === 'bridge');
  assert(!!br, 'deep gully classifies a bridge span');
  const inBridge = (at) => br && at >= br.s0 && at <= br.s1;
  let maxFillOutside = 0;
  for(let i = 0; i < sv.n; i++){
    if(inBridge(sv.s[i])) continue;
    maxFillOutside = Math.max(maxFillOutside, sv.y[i] - sv.ground[i]);
  }
  assert(maxFillOutside <= 1.2 + 0.25, `fill outside bridges stays inside the budget (worst ${maxFillOutside.toFixed(2)} m)`);
  //Inside: linear chord (flat-ish over a symmetric gully) flying over the floor.
  let iMid = 0, worstDev = 0;
  for(let i = 0; i < sv.n; i++) if(Math.abs(sv.s[i] - 100) < Math.abs(sv.s[iMid] - 100)) iMid = i;
  if(br){
    const y0 = sv.y[Math.max(0, sv.s.findIndex(v => v >= br.s0))];
    for(let i = 0; i < sv.n; i++){
      if(!inBridge(sv.s[i])) continue;
      const t = (sv.s[i] - br.s0) / ((br.s1 - br.s0) || 1);
      const yEnd = sv.y[Math.min(sv.n - 1, sv.s.findIndex(v => v >= br.s1))];
      worstDev = Math.max(worstDev, Math.abs(sv.y[i] - (y0 + (yEnd - y0) * t)));
    }
  }
  assert(worstDev < 0.05, `bridge span is a straight chord (worst dev ${worstDev.toFixed(3)} m)`);
  assert(sv.y[iMid] - sv.ground[iMid] > 5, `deck flies the gully (clear ${(sv.y[iMid] - sv.ground[iMid]).toFixed(1)} m)`);
  //Deck ends take off from the terrain LIP, not from the cut-clamped roadbed bench.
  if(br){
    const iA = sv.s.findIndex(v => v >= br.s0), iB = sv.s.findIndex(v => v >= br.s1);
    assert(approx(sv.y[iA], sv.ground[iA], 0.3), `deck start sits on the rim ground (Δ=${(sv.y[iA] - sv.ground[iA]).toFixed(2)} m)`);
    assert(approx(sv.y[Math.min(sv.n - 1, iB)], sv.ground[Math.min(sv.n - 1, iB)], 0.3),
           `deck end sits on the rim ground (Δ=${(sv.y[Math.min(sv.n - 1, iB)] - sv.ground[Math.min(sv.n - 1, iB)]).toFixed(2)} m)`);
  }
  //The carve leaves the gully alone: delta ≈ 0 at the span's heart.
  const grid = PS.rasterizeCarve(sv, { sampleHeight: gully(100, 30, 12), gridSpacing: 0.5 });
  const px = Math.round((0 - grid.originX) / grid.spanX * grid.w - 0.5);
  const py = Math.round((100 - grid.originZ) / grid.spanZ * grid.h - 0.5);
  const dMid = grid.delta[py * grid.w + px];
  assert(Math.abs(dMid) < 1e-4, `no earthworks under the deck (delta ${dMid.toFixed(4)} m)`);
}

//4b. Cut/fill bias: pure cut never rises above the ground; pure fill never digs below.
{
  const bump = gully(100, 30, -6);    //negative depth = a 6 m bump in the plain
  const cut = PS.solve({ points: line(0, 200), curve: 'line', sampleHeight: bump,
                         params: { maxGradePct: 8, cutBias: 1 } });
  let worstUp = -1e9;
  for(let i = 0; i < cut.n; i++) worstUp = Math.max(worstUp, cut.y[i] - cut.ground[i]);
  assert(worstUp < 0.3, `cutBias 1: roadbed never rises above ground (worst +${worstUp.toFixed(2)} m)`);
  const fill = PS.solve({ points: line(0, 200), curve: 'line', sampleHeight: gully(100, 30, 3),
                          params: { maxGradePct: 8, cutBias: 0, maxFillM: 10 } });
  let worstDown = 1e9;
  for(let i = 0; i < fill.n; i++) worstDown = Math.min(worstDown, fill.y[i] - fill.ground[i]);
  assert(worstDown > -0.3, `cutBias 0: roadbed never digs below ground (worst ${worstDown.toFixed(2)} m)`);
  //Default bias digs a shallow bump away rather than banking over it.
  const dflt = PS.solve({ points: line(0, 200), curve: 'line', sampleHeight: gully(100, 40, -2),
                          params: { maxGradePct: 4 } });
  let sumDev = 0, cnt = 0;
  for(let i = 0; i < dflt.n; i++){ if(Math.abs(dflt.s[i] - 100) < 25){ sumDev += dflt.y[i] - dflt.ground[i]; cnt++; } }
  assert(cnt > 0 && sumDev / cnt < -0.1, `default bias CUTS through a bump (mean dev ${(sumDev / cnt).toFixed(2)} m)`);
}

//4d. Bridges are LOCAL leaps, not envelope artifacts: a flat basin beside a big climb
//has ENORMOUS fill demand (the envelope is dragged up by the distant hill) but no hole
//— no bridge. And a valley wider than maxDeckM offers no landing — no bridge either
//(the roadbed dips through on its budgets instead). The first browser test produced a
//1.2 km deck gliding over exactly this kind of terrain.
{
  const hillside = (x, z) => 20 + (z > 300 ? (z - 300) * 0.2 : 0);
  const sv = PS.solve({ points: line(0, 600), curve: 'line', sampleHeight: hillside,
                        params: { maxGradePct: 8 } });
  assert(!sv.spans.some(sp => sp.state === 'bridge'), 'flat basin beside a big climb: no bridge');
  const sv2 = PS.solve({ points: line(0, 600), curve: 'line', sampleHeight: gully(300, 200, 10),
                         params: { maxGradePct: 8 } });
  assert(!sv2.spans.some(sp => sp.state === 'bridge'), 'valley wider than Max Deck: no bridge');
  //A downhill hillside is not a launch ramp: no "ski-jump" decks gliding to the flat.
  const downhill = (x, z) => 60 - Math.min(60, Math.max(0, (z - 100) * 0.25));
  const sv3 = PS.solve({ points: line(0, 600), curve: 'line', sampleHeight: downhill,
                         params: { maxGradePct: 8 } });
  assert(!sv3.spans.some(sp => sp.state === 'bridge'), 'downhill run: no ski-jump deck');
}

//4c. Per-node vertical offsets: control-point y is an AUTHORED override, interpolated
//along the spline and added after all grade/budget machinery (a 2 m rise survives a
//0.5 m fill budget — budgets shape earthworks, not intent).
{
  const sv = PS.solve({ points: [{ x: 0, y: 0, z: 0 }, { x: 0, y: 2, z: 100 }, { x: 0, y: 0, z: 200 }],
                        curve: 'line', sampleHeight: flat(10),
                        params: { maxGradePct: 8, maxFillM: 0.5 } });
  let iMid = 0;
  for(let i = 0; i < sv.n; i++) if(Math.abs(sv.s[i] - 100) < Math.abs(sv.s[iMid] - 100)) iMid = i;
  assert(approx(sv.y[iMid] - sv.ground[iMid], 2, 0.1), `mid-node offset carries through (+${(sv.y[iMid] - sv.ground[iMid]).toFixed(2)} m, want +2)`);
  assert(approx(sv.y[0] - sv.ground[0], 0, 0.05) && approx(sv.y[sv.n - 1] - sv.ground[sv.n - 1], 0, 0.05),
         'zero-offset ends stay on the ground');
}

//5. Catmull-Rom densification: a curved route passes through its control points.
{
  const pts = [{ x: 0, y: 0, z: 0 }, { x: 40, y: 0, z: 60 }, { x: 0, y: 0, z: 120 }];
  const sv = PS.solve({ points: pts, curve: 'curve', sampleHeight: flat(5), params: {} });
  for(const p of pts){
    let best = 1e9;
    for(let i = 0; i < sv.n; i++) best = Math.min(best, Math.hypot(sv.x[i] - p.x, sv.z[i] - p.z));
    assert(best < 1.5, `curve passes through control (${p.x},${p.z}) (miss ${best.toFixed(2)} m)`);
  }
}

console.log(process.exitCode ? 'check-profile: FAILURES' : 'check-profile: all ok');
