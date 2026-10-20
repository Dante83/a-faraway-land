//check-closed — routes that come back to where they started.
//
//A loop is not "a line whose ends happen to touch". Three things in the solver assume two
//ends and have to be taught otherwise, and each has a visible failure if it isn't:
//  * the grade envelopes are distance-transform sweeps, and a one-pass sweep never carries a
//    constraint across s=0 — the profile meets itself at a STEP;
//  * endpoint anchoring drags both ends to the ground, which on a ring is a DENT at an
//    arbitrary seam;
//  * the surface tiling advances in world metres, so after a perimeter that isn't a whole
//    number of repeats the pattern lands mid-brick against its own start.
//  * and — the one that ships a visible defect rather than a subtle one — arc length on a ring
//    is CYCLIC, so any code that measures "how far apart are these two places along the road"
//    with a plain subtraction thinks s=0 and s=length are a whole perimeter apart when they are
//    the same point. PathJunction's self-crossing guard did exactly that (§seam below).
const { loadSolver, loadPaths, loadMeshBuilder, flat, ramp, assert, approx } = require('./common');

const PS = loadPaths().runtime.terrain.PathSolve;

//A ring of `n` control points on a circle of radius R about (cx, cz).
function ring(n, R, cx, cz){
  const pts = [];
  for(let i = 0; i < n; i++){
    const t = i / n * 2 * Math.PI;
    pts.push({ x: cx + R * Math.cos(t), y: 0, z: cz + R * Math.sin(t) });
  }
  return pts;
}
//Rolling ground with no symmetry, so a seam that misbehaves has nowhere to hide.
const rolling = (x, z) => 4 * Math.sin(x / 37) + 3 * Math.cos(z / 23) + 0.02 * x;

function solveRing(params, closed){
  return PS.solve({ points: ring(8, 90, 200, 200), curve: 'curve', sampleHeight: rolling,
                    closed: closed !== false,
                    params: Object.assign({ widthM: 5, maxGradePct: 8 }, params) });
}

console.log('--- the ring closes, in position AND in profile ---');
{
  const sv = solveRing();
  assert(sv.closed === true, 'the solve reports itself closed');
  assert(sv.n > 50, `and is densified all the way round (${sv.n} samples over ${sv.length.toFixed(1)} m)`);

  assert(approx(sv.x[0], sv.x[sv.n - 1], 1e-3) && approx(sv.z[0], sv.z[sv.n - 1], 1e-3),
    `the last sample lands on the first (${sv.x[sv.n - 1].toFixed(4)},${sv.z[sv.n - 1].toFixed(4)} vs ${sv.x[0].toFixed(4)},${sv.z[0].toFixed(4)})`);
  assert(approx(sv.y[0], sv.y[sv.n - 1], 1e-4),
    `and at the SAME roadbed height (gap ${(sv.y[sv.n - 1] - sv.y[0]).toFixed(6)} m) — a loop that ` +
    `meets itself at a step is what an unwrapped grade envelope looks like`);

  //Arc length really is the perimeter, so every arc-length consumer wraps for free.
  const circ = 2 * Math.PI * 90;
  assert(sv.length > circ * 0.9 && sv.length < circ * 1.1,
    `arc length is the full perimeter (${sv.length.toFixed(1)} m vs a ${circ.toFixed(1)} m circle)`);

  //frameAt(length) is frameAt(0): the two ends of the parameter are one place on the ground.
  const f0 = PS.frameAt(sv, 0), fL = PS.frameAt(sv, sv.length);
  assert(approx(f0.x, fL.x, 1e-3) && approx(f0.z, fL.z, 1e-3) && approx(f0.y, fL.y, 1e-3),
    'frameAt(0) and frameAt(length) are the same frame');
}

console.log('--- no anchor dent, and no crease at the seam ---');
{
  const sv = solveRing();
  //The give-away for endpoint anchoring on a ring: the profile is pulled to the GROUND at
  //s=0 while the rest of the loop is graded away from it. Compare the seam's deviation to
  //the loop's typical one — anchoring would make the seam conspicuously the flattest point.
  const dev = [];
  for(let i = 0; i < sv.n; i++) dev.push(Math.abs(sv.y[i] - sv.ground[i]));
  const mean = dev.reduce((a, b) => a + b, 0) / dev.length;
  assert(mean > 0.05, `setup: the grade limit really is holding the bed off the ground (mean |Δ| ${mean.toFixed(3)} m)`);
  assert(dev[0] > mean * 0.25,
    `the seam is not pinned to the ground (seam |Δ| ${dev[0].toFixed(3)} m vs mean ${mean.toFixed(3)} m) — ` +
    `endpoint anchoring on a ring is a dent at an arbitrary place`);

  //Curvature across the seam should look like curvature anywhere else on the loop. Second
  //difference of the profile against arc length, seam vs the loop's own distribution.
  const d2 = [];
  for(let i = 0; i < sv.n - 1; i++){
    const a = (i - 1 + (sv.n - 1)) % (sv.n - 1), b = (i + 1) % (sv.n - 1);
    d2.push(Math.abs(sv.y[a] - 2 * sv.y[i] + sv.y[b]));
  }
  const sorted = d2.slice().sort((p, q) => p - q);
  const p95 = sorted[Math.floor(sorted.length * 0.95)];
  assert(d2[0] <= p95,
    `and the seam's profile curvature is unremarkable (${d2[0].toExponential(2)} vs 95th pct ${p95.toExponential(2)}) — ` +
    `a crease here is the one artefact closing the loop exists to remove`);
}

console.log('--- wrapping the envelopes did not abandon them ---');
{
  //NOT "every step obeys maxGradePct": the solver has never promised that, on any route.
  //The earthworks budgets are re-clamped AFTER the grade limit and deliberately win ("the
  //budgets are hard"), and endpoint anchoring bends the ends to meet the ground. On this
  //rolling terrain the same control points solved OPEN reach ~24%, and a plain line ~14%,
  //against a 6% cap. Asserting the cap would be asserting a bug in the assertion.
  //
  //What the wrap has to deliver is that a loop is no worse disciplined than the open route
  //through the same points — that going round changed the boundary condition, not the law.
  const closed = solveRing({ maxGradePct: 6 });
  const open = solveRing({ maxGradePct: 6 }, false);
  const worst = (sv) => {
    let w = 0, at = -1;
    for(let i = 1; i < sv.n; i++){
      const ds = sv.s[i] - sv.s[i - 1];
      if(ds < 1e-6) continue;
      const g = Math.abs(sv.y[i] - sv.y[i - 1]) / ds;
      if(g > w){ w = g; at = i; }
    }
    return { w, at };
  };
  const wc = worst(closed), wo = worst(open);
  assert(wc.w <= wo.w + 1e-9,
    `the loop is at least as grade-disciplined as the same points left open ` +
    `(loop ${(wc.w * 100).toFixed(2)}% vs open ${(wo.w * 100).toFixed(2)}%)`);

  //And the steepness must not be CONCENTRATED at the seam, which is what an unwrapped
  //envelope looks like: one uncontrolled step where the sweep never reached.
  const seamStep = Math.abs(closed.y[closed.n - 1] - closed.y[closed.n - 2]) /
                   Math.max(1e-6, closed.s[closed.n - 1] - closed.s[closed.n - 2]);
  assert(seamStep <= wc.w * 0.75 + 1e-9,
    `and the seam is not the steepest step on the ring (seam ${(seamStep * 100).toFixed(2)}% ` +
    `vs the loop's worst ${(wc.w * 100).toFixed(2)}%) — before the wrap it was, by construction, ` +
    `because the closing step was the one the sweeps never constrained`);

  //Same story for the typical step rather than the worst: comparative, not absolute, because
  //an absolute threshold here would just be a second guess at a guarantee the solver does
  //not make. The loop must be no more often over the cap than the open route through the
  //same points.
  const overFrac = (sv) => {
    let over = 0, total = 0;
    for(let i = 1; i < sv.n; i++){
      const ds = sv.s[i] - sv.s[i - 1];
      if(ds < 1e-6) continue;
      total++;
      if(Math.abs(sv.y[i] - sv.y[i - 1]) / ds > 0.06 + 1e-6) over++;
    }
    return { frac: over / total, over, total };
  };
  const oc = overFrac(closed), oo = overFrac(open);
  assert(oc.frac <= oo.frac + 1e-9,
    `and is over the cap no more often than the open route is (loop ${oc.over}/${oc.total}, ` +
    `open ${oo.over}/${oo.total})`);
}

console.log('--- tiling divides the perimeter exactly ---');
{
  const sv = solveRing();
  for(const til of [3, 4, 8, 12, 20]){
    const q = PS.tilingFor(sv, til);
    const reps = sv.length / q;
    assert(Math.abs(reps - Math.round(reps)) < 1e-9,
      `tiling ${til} m → ${q.toFixed(4)} m gives a WHOLE ${Math.round(reps)} repeats round the loop`);
    //And it is a nudge, not a redesign — the pattern must still read at its authored scale.
    assert(Math.abs(q - til) / til < 0.5 / Math.max(1, Math.round(sv.length / til)) + 1e-9,
      `...within half a repeat of the authored ${til} m (got ${q.toFixed(4)} m)`);
  }
  //An OPEN route has two ends and no seam to satisfy: leave its tiling alone.
  const open = solveRing({}, false);
  assert(PS.tilingFor(open, 8) === 8, 'an open route keeps the material tiling exactly as authored');
  assert(PS.tilingFor(null, 8) === 8 && PS.tilingFor(open, 0) === 8, 'and the fallbacks are safe');
}

console.log('--- the strip closes where the UVs do ---');
{
  const RMB = loadMeshBuilder();
  const sv = solveRing();
  const til = PS.tilingFor(sv, 8);
  const xs = RMB.crossSectionForTest(sv, { widthM: 5 }, 0);
  const cols = xs.lat.length;
  //Mirror _buildStrip's row math: a whole number of rows per repeat, so the last row lands
  //exactly on s = length and its V is a whole number of repeats.
  const reps = Math.max(1, Math.round(sv.length / til));
  const perRep = Math.max(1, Math.ceil((sv.length / reps) / 2));
  const nRows = reps * perRep + 1;
  const rowStep = sv.length / (nRows - 1);
  assert(approx((nRows - 1) * rowStep, sv.length, 1e-6),
    `the final strip row lands exactly on the seam (${((nRows - 1) * rowStep).toFixed(6)} of ${sv.length.toFixed(6)} m)`);
  const vFirst = 0, vLast = ((nRows - 1) * rowStep) / til;
  assert(Math.abs(vLast - Math.round(vLast)) < 1e-9,
    `and its V is a whole number of repeats (${vLast.toFixed(6)}) — so the pattern meets itself instead of jumping mid-brick`);
  assert(cols === 7, 'a sunken loop still uses the ordinary cross-section');
}

console.log('--- closed survives the compile round trip ---');
{
  //A build must never re-solve, so `closed` has to ride the PACKED solve — otherwise the
  //shipped loop rebuilds its strip with open-route row math and splits at the seam.
  const sv = solveRing();
  const back = PS.unpackSolve(JSON.parse(JSON.stringify(PS.packSolve(sv))));
  assert(back.closed === true, 'packSolve/unpackSolve carry the closed flag');
  assert(PS.tilingFor(back, 8) === PS.tilingFor(sv, 8),
    'so the shipped route quantizes its tiling to the same repeat length the editor drew');
  const open = solveRing({}, false);
  assert(PS.unpackSolve(PS.packSolve(open)).closed === false, 'and an open route stays open');
}

console.log('--- an open route is untouched by any of this ---');
{
  const ground = ramp(0.08);
  const pts = [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 60 }, { x: 0, y: 0, z: 120 }];
  const mk = () => PS.solve({ points: pts, curve: 'curve', sampleHeight: ground,
                              params: { widthM: 4, maxGradePct: 8 } });
  const a = mk(), b = PS.solve({ points: pts, curve: 'curve', sampleHeight: ground, closed: false,
                                 params: { widthM: 4, maxGradePct: 8 } });
  assert(a.n === b.n && a.closed === false && b.closed === false, 'closed:false is the default and changes nothing');
  let worst = 0;
  for(let i = 0; i < a.n; i++) worst = Math.max(worst, Math.abs(a.y[i] - b.y[i]));
  assert(worst === 0, `an open route's roadbed is byte-identical either way (worst Δ ${worst})`);
  //Still anchored to the ground at both ends, which is the behaviour a loop opts OUT of.
  assert(Math.abs(a.y[0] - a.ground[0]) < 0.05 && Math.abs(a.y[a.n - 1] - a.ground[a.n - 1]) < 0.05,
    'and still meets the terrain at both of its ends');
}

//A closed route with too few points is a line drawn twice; it must not become a degenerate ring.
console.log('--- degenerate closures are refused, not built ---');
{
  const two = PS.solve({ points: [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 50 }], curve: 'line',
                         sampleHeight: flat(5), closed: true, params: { widthM: 4 } });
  assert(two && two.closed === false, 'two points cannot make a ring (stays open rather than folding on itself)');
}

//── a ring drawn as a ring behaves as one ──
//Clicking round to the start leaves TWO nodes on top of each other and an OPEN route: both
//ends anchored to the ground independently, both faded out over endFadeM, and no tiling
//quantization. That is a seam with a height step, a pair of vanishing ends, and a half-brick
//jump in the pattern — at the one place a loop has no excuse for any of them. The editor
//closes such a route automatically (bridge._shouldCloseRoute); this pins what closing buys.
{
  const pts = ring(8, 90, 200, 200);
  const solve = (closed) => PS.solve({ points: pts, curve: 'curve', sampleHeight: rolling,
                                       closed: closed, params: { widthM: 5, maxGradePct: 8, endFadeM: 3 } });
  const open = solve(false), shut = solve(true);

  //1. No height step across the seam.
  const openGap = Math.abs(open.y[open.n - 1] - open.y[0]);
  const shutGap = Math.abs(shut.y[shut.n - 1] - shut.y[0]);
  assert(shutGap < 1e-4 && shutGap < openGap,
    `closed, the two sides of the seam meet at one height (${shutGap.toFixed(6)} m vs ${openGap.toFixed(3)} m open)`);

  //2. No fading ends — a loop has none to fade, so the road does not thin out and vanish
  //   where it meets itself.
  assert(PS.endFade(shut) === null, 'and there are no ends to fade out');
  assert(PS.endFade(open) !== null, '(the open one does fade, which is what made the gap visible)');

  //3. The pattern meets itself: the repeat is stretched by less than half a tile so that a
  //   whole number of them fits the perimeter. This is the "squash the UV ever so slightly"
  //   part — and it only happens for a closed route.
  const til = PS.tilingFor(shut, 8);
  const reps = shut.length / til;
  assert(Math.abs(reps - Math.round(reps)) < 1e-9,
    `the texture divides the loop exactly (${Math.round(reps)} repeats of ${til.toFixed(4)} m)`);
  assert(Math.abs(til - 8) < 8 * 0.5 / Math.round(reps) + 1e-9,
    `by stretching each tile under half a repeat (${til.toFixed(4)} m vs the authored 8 m)`);
  assert(PS.tilingFor(open, 8) === 8, 'while the open route keeps the authored tiling and its seam');
}

//--- THE SEAM IS NOT A JUNCTION ----------------------------------------------------------------
//⚠ A LOOP'S START POINT IS AN ARBITRARY PLACE ON AN OTHERWISE UNREMARKABLE ROAD. PathJunction
//looks for a route crossing itself (a figure-of-eight is a real shape) and rejects passes that
//are close together along the road — with `Math.abs(sA - sB) < SELF_MIN_SEP_M`. On a ring the
//densified centreline's last sample IS its first, so that subtraction returns the whole
//perimeter, the guard lets it through, and the road's own seam is declared a crossing of the
//road with itself: a disc carved, a cap laid and a plug painted in the middle of a straight run.
//Measured in Dante's world on a 2549 m ring — a fifth junction at (2126.4, 2368.0) whose two
//"passes" were 0.04 m apart and 2.8° apart in bearing.
//⚠ THE FINGERPRINT IS THE ARM COUNT: a crossing gives 4 arms, a T gives 3, and this gave **2,
//184° apart** — which is what a road going straight on looks like.
{
  const PJ = loadPaths().runtime.terrain.PathJunction;
  function junctionsFor(defs){
    const routes = defs.map(d => ({
      pathId: d.pathId, layerId: 1, def: { params: d.params },
      solve: PS.solve({ points: d.points, curve: 'curve', closed: !!d.closed,
                        sampleHeight: rolling, params: d.params })
    }));
    return PJ.build(routes, { groundAt: rolling }) || [];
  }
  const P = { widthM: 5, maxGradePct: 8 };

  //A plain ring. It meets nothing, and it does not meet itself.
  const loop = junctionsFor([{ pathId: 'loop', points: ring(8, 90, 200, 200), closed: true, params: P }]);
  assert(loop.length === 0,
    `a closed route's seam is not a junction (got ${loop.length}: ` +
    `${loop.map(j => j.id + ' with ' + j.arms.length + ' arm(s)').join(', ') || 'none'})`);

  //The control, and it is what makes the assertion above mean something: a route that really
  //does cross itself still gets its junction. A figure-of-eight, open so no seam is involved.
  const eight = [];
  for(let i = 0; i <= 32; i++){
    const t = i / 32 * 2 * Math.PI;
    eight.push({ x: 200 + 90 * Math.sin(t), y: 0, z: 200 + 90 * Math.sin(t) * Math.cos(t) });
  }
  const fig = junctionsFor([{ pathId: 'eight', points: eight, closed: false, params: P }]);
  assert(fig.length === 1 && fig[0].arms.length === 4,
    `(control: a figure-of-eight DOES cross itself and still builds one 4-arm junction — ` +
    `got ${fig.length} junction(s), ${fig.length ? fig[0].arms.length : 0} arm(s) — so the ` +
    `check above is not passing just because self-crossings stopped working)`);
}

//--- kit walk on a loop --------------------------------------------------------------------
//A railroad is a route with a mesh kit. On a loop the walk used to treat s=0 and s=length as
//two route ENDS: it capped both with the kit's start/end pieces and stopped the repeat run as
//soon as the next piece didn't fit, leaving up to a whole piece of bare ground at the seam —
//"my railroad never connects back together, it just stops on both ends".
{
  const { mulberry32 } = require('./common');
  const sv = PS.solve({ points: ring(12, 80, 200, 200), curve: 'curve', closed: true,
                        sampleHeight: flat(10), params: { widthM: 4 } });
  assert(sv.closed, '(kit) the ring solves closed');
  const kit = { start: { key: 'S', lenM: 3 }, end: { key: 'E', lenM: 3 },
                repeat: [{ key: 'A', lenM: 7, weight: 1 }, { key: 'B', lenM: 5, weight: 1 }] };
  for(const gapM of [0, 0.25]){
    const out = PS.layoutKit(sv, kit, { gapM, rand: mulberry32(9) });
    assert(!out.some(p => p.key === 'S' || p.key === 'E'),
      `(kit, gap ${gapM}) a loop places no start/end caps — it has no ends`);
    //Every piece spans [s - lenM·scaleZ/2, s + lenM·scaleZ/2]; together with the stretched
    //gaps they must tile the whole perimeter, the last one meeting the first at the seam.
    const len = { A: 7, B: 5 };
    let covered = 0;
    for(const p of out) covered += (len[p.key] + gapM) * p.scaleZ;
    assert(approx(covered, sv.length, 1e-6),
      `(kit, gap ${gapM}) pieces + gaps fill the perimeter exactly (${covered.toFixed(3)} vs ${sv.length.toFixed(3)} m)`);
    const last = out[out.length - 1];
    const lastEnd = last.s + len[last.key] * last.scaleZ / 2 + gapM * last.scaleZ;
    assert(approx(lastEnd, sv.length, 1e-6), `(kit, gap ${gapM}) the last piece ends on the seam`);
    assert(out.every(p => p.scaleZ > 0.75 && p.scaleZ < 1.34),
      `(kit, gap ${gapM}) the fit stretches pieces gently, never squashing one past half its length`);
  }
  //A piece straddling the seam bends ON ROUND past s=0, not onto a pinched last frame.
  const a = PS.frameAt(sv, sv.length + 2), b = PS.frameAt(sv, 2);
  assert(approx(a.x, b.x, 1e-6) && approx(a.z, b.z, 1e-6), '(kit) frameAt wraps past the seam on a loop');
  const c = PS.frameAt(sv, -2), d = PS.frameAt(sv, sv.length - 2);
  assert(approx(c.x, d.x, 1e-6) && approx(c.z, d.z, 1e-6), '(kit) frameAt wraps before s=0 on a loop');
}

console.log(process.exitCode ? 'check-closed: FAILURES' : 'check-closed: all ok');
