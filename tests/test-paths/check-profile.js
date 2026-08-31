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

//4. Deep gully mid-route, DEFAULT budgets, bridges ON: the span classifies as a bridge
//and the roadbed CHORDS straight across it (the deck line) — while outside bridge spans
//the tight fill budget still forbids causeways. (autoBridge is opt-in — see 4e.)
{
  const sv = PS.solve({ points: line(0, 200), curve: 'line', sampleHeight: gully(100, 30, 12),
                        params: { maxGradePct: 8, bridgeClearM: 2.5, autoBridge: true } });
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
                        params: { maxGradePct: 8, autoBridge: true } });
  assert(!sv.spans.some(sp => sp.state === 'bridge'), 'flat basin beside a big climb: no bridge');
  const sv2 = PS.solve({ points: line(0, 600), curve: 'line', sampleHeight: gully(300, 200, 10),
                         params: { maxGradePct: 8, autoBridge: true } });
  assert(!sv2.spans.some(sp => sp.state === 'bridge'), 'valley wider than Max Deck: no bridge');
  //A downhill hillside is not a launch ramp: no "ski-jump" decks gliding to the flat.
  const downhill = (x, z) => 60 - Math.min(60, Math.max(0, (z - 100) * 0.25));
  const sv3 = PS.solve({ points: line(0, 600), curve: 'line', sampleHeight: downhill,
                         params: { maxGradePct: 8, autoBridge: true } });
  assert(!sv3.spans.some(sp => sp.state === 'bridge'), 'downhill run: no ski-jump deck');
}

//4e. Auto-states are OPT-IN. Bridges default OFF because the gap test above is a local
//one: on rolling ground every ordinary dale clears it, and a 2.4 km grassland road came
//back as five viaducts totalling 650 m. With bridges off the same gully is DIPPED
//through on the cut/fill budgets, and the carve fills it in like any other span.
{
  const ground = gully(100, 30, 12);
  const off = PS.solve({ points: line(0, 200), curve: 'line', sampleHeight: ground,
                         params: { maxGradePct: 8, bridgeClearM: 2.5 } });
  assert(!off.spans.some(sp => sp.state === 'bridge'), 'deep gully, default params: NO bridge');
  let iMid = 0;
  for(let i = 0; i < off.n; i++) if(Math.abs(off.s[i] - 100) < Math.abs(off.s[iMid] - 100)) iMid = i;
  assert(off.y[iMid] - off.ground[iMid] <= 1.2 + 0.25,
         `bridges off: the roadbed dips through on its fill budget (dev ${(off.y[iMid] - off.ground[iMid]).toFixed(2)} m)`);
  //…and the carve is no longer suppressed there.
  const grid = PS.rasterizeCarve(off, { sampleHeight: ground, gridSpacing: 0.5 });
  const px = Math.round((0 - grid.originX) / grid.spanX * grid.w - 0.5);
  const py = Math.round((100 - grid.originZ) / grid.spanZ * grid.h - 0.5);
  assert(Math.abs(grid.delta[py * grid.w + px]) > 0.1,
         `bridges off: the gully floor is carved like any other span (delta ${grid.delta[py * grid.w + px].toFixed(2)} m)`);
  //Stairs are the other half of the pair: on by default, silenced by autoStairs:false.
  const steep = { maxGradePct: 8, stairsGradePct: 20, stepRiseM: 0.2, maxCutFillM: 3, stepM: 0.25 };
  const onS = PS.solve({ points: line(0, 200), curve: 'line', sampleHeight: ramp(0.35), params: steep });
  assert(onS.spans.some(sp => sp.state === 'stairs'), 'stairs default on: 35% ramp terraces');
  const offS = PS.solve({ points: line(0, 200), curve: 'line', sampleHeight: ramp(0.35),
                          params: Object.assign({}, steep, { autoStairs: false }) });
  assert(!offS.spans.some(sp => sp.state === 'stairs'), 'autoStairs false: no stairs span');
  //With no terracing the profile climbs monotonically instead of holding flats.
  let flats = 0;
  for(let i = 1; i < offS.n; i++) if(Math.abs(offS.y[i] - offS.y[i - 1]) < 1e-4) flats++;
  assert(flats < offS.n * 0.1, `autoStairs false: profile ramps, it doesn't hold treads (${flats} flat samples)`);
}

//4f. Back-to-back gullies are TWO decks, not one long one. The scan used to resume at
//the landing, so the flags ran together, the run-length merge fused them, and the chord
//flew straight over the rim between — a greenfield road grew a 277 m "bridge" against
//its own 154 m Max Deck. Decks now carry ids and break the run.
{
  //Two 30 m gullies with a rim between them, well inside a 120 m Max Deck each but
  //~200 m end-to-end together.
  const twin = (x, z) => Math.min(gully(100, 30, 12)(x, z), gully(220, 30, 12)(x, z));
  const sv = PS.solve({ points: line(0, 320), curve: 'line', sampleHeight: twin,
                        params: { maxGradePct: 8, autoBridge: true, maxDeckM: 120 } });
  const decks = sv.spans.filter(sp => sp.state === 'bridge');
  assert(decks.length === 2, `two gullies → two decks (got ${decks.length})`);
  decks.forEach((d, k) => assert(d.s1 - d.s0 <= 120 + 1e-6,
    `deck ${k + 1} stays inside Max Deck (${(d.s1 - d.s0).toFixed(1)} m)`));
  //The rim between them is ground, not deck: the roadbed comes back down to it.
  const iRim = sv.s.reduce((best, v, i) => Math.abs(v - 160) < Math.abs(sv.s[best] - 160) ? i : best, 0);
  assert(sv.y[iRim] - sv.ground[iRim] < 1.5,
         `the rim between decks is landed on, not flown over (dev ${(sv.y[iRim] - sv.ground[iRim]).toFixed(2)} m)`);
  //Every deck's length is bounded no matter how many gullies there are.
  const worst = decks.reduce((m, d) => Math.max(m, d.s1 - d.s0), 0);
  assert(worst <= 120 + 1e-6, `no deck exceeds Max Deck (worst ${worst.toFixed(1)} m)`);
}

//4g. The texture ribbon does not paint the ground under a deck. The carve has always
//skipped bridge spans; ribbonSampler was a pure distance-to-centerline function, so the
//gully floor came out shaped like a gully and painted like a road.
{
  const ground = gully(100, 30, 12);
  const sv = PS.solve({ points: line(0, 200), curve: 'line', sampleHeight: ground,
                        params: { maxGradePct: 8, widthM: 8, autoBridge: true } });
  const br = sv.spans.find(sp => sp.state === 'bridge');
  assert(!!br, 'ribbon check: the gully still classifies a bridge');
  const cov = PS.ribbonSampler(sv, 8, 2);
  const mid = (br.s0 + br.s1) / 2;
  assert(cov(0, mid) === 0, `no paint on the centerline under the deck (got ${cov(0, mid)})`);
  assert(approx(cov(0, 5), 1, 1e-6), `full paint on the centerline where the road meets the earth (got ${cov(0, 5)})`);
  //Feathered, not stepped: the abutment blends over the same 2 m the carve uses.
  const edge = cov(0, br.s0 - 1);
  assert(edge > 0 && edge < 1, `the paint feathers into the abutment (got ${edge.toFixed(3)})`);
  //Bridges off → the same ground is painted end to end.
  const svOff = PS.solve({ points: line(0, 200), curve: 'line', sampleHeight: ground,
                           params: { maxGradePct: 8, widthM: 8 } });
  const covOff = PS.ribbonSampler(svOff, 8, 2);
  assert(approx(covOff(0, mid), 1, 1e-6), `bridges off: the gully floor is painted like any other span (got ${covOff(0, mid)})`);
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

//Junction anchors: EVERY one is honoured, not just the last one written.
//
//An anchor bends the roadbed to a height a junction agreed on, over a ramp long enough that the
//correction is a grade rather than a step. Anchors are applied in SEQUENCE, so the moment a
//ramp is long enough to reach a neighbouring anchor it undoes it — and once the ramp is sized
//to the correction (a metre at 8% buys nineteen metres of road; several metres buys hundreds)
//that is the normal case, not an edge case. A road through four junctions had four global
//corrections fighting: whichever was written last won near its own point and every earlier
//junction was left metres out, which on screen is a road arriving at a crossing at the wrong
//height and folding to get there.
{
  const ground = (x, z) => 0.10 * z;
  const P = { widthM: 3, featherM: 2, shoulderM: 2, surfaceOffsetM: -0.08, maxGradePct: 8 };
  const pts = [{ x: 500, y: 0, z: 0 }, { x: 500, y: 0, z: 200 }, { x: 500, y: 0, z: 400 }];

  for(const gap of [400, 150, 60, 25]){
    const s0 = 200 - gap / 2, s1 = 200 + gap / 2;
    //Two junctions pulling in opposite directions: one wants the road 4 m down, the other 3 m up.
    const anchors = [{ s: s0, y: ground(500, s0) - 4 }, { s: s1, y: ground(500, s1) + 3 }];
    const sv = PS.solve({ points: pts, curve: 'line', sampleHeight: ground, params: P, anchors });
    const miss0 = Math.abs(PS.frameAt(sv, s0).y - anchors[0].y);
    const miss1 = Math.abs(PS.frameAt(sv, s1).y - anchors[1].y);
    assert(miss0 < 0.05 && miss1 < 0.05,
      `two anchors ${gap} m apart are BOTH honoured (missed by ${miss0.toFixed(2)} / ` +
      `${miss1.toFixed(2)} m) — unbounded, the second one's ramp sweeps over the first and the ` +
      `road arrives at that junction metres out`);
  }

  //And the clamp is load-bearing: at 25 m apart, each correction WANTS far more road than it
  //can have, so without a bound they would overlap heavily.
  const want = 1.5 * 4 / 0.08;
  assert(want > 25 * 2,
    `(a 4 m correction at an 8% limit asks for ${want.toFixed(0)} m of ramp, so at 25 m apart ` +
    `the bound is what stops them fighting)`);

  //Order must not matter once they cannot reach each other.
  const a = [{ s: 140, y: ground(500, 140) - 3 }, { s: 260, y: ground(500, 260) + 2 }];
  const fwd = PS.solve({ points: pts, curve: 'line', sampleHeight: ground, params: P, anchors: a });
  const rev = PS.solve({ points: pts, curve: 'line', sampleHeight: ground, params: P,
                         anchors: a.slice().reverse() });
  let worst = 0;
  for(let i = 0; i < fwd.n; i++) worst = Math.max(worst, Math.abs(fwd.y[i] - rev.y[i]));
  assert(worst < 1e-9,
    `and the order they are applied in stops mattering (${worst.toExponential(1)} m difference) — ` +
    `which is the real statement of "they no longer interfere"`);
}

console.log(process.exitCode ? 'check-profile: FAILURES' : 'check-profile: all ok');
