//check-settle — A ROAD NETWORK HAS TO AGREE WITH ITSELF.
//
//Two roads that meet must arrive at one height. The mechanism is a settle: PathJunction.build
//fits a plane through the arms' own roadbeds, PathJunction.anchorsFor publishes that height back
//to each route, and the routes re-solve BENDING to it. Because the agreement is a weighted mean,
//once every arm lands on it the mean is unchanged — so it is a fixpoint, reached in about one
//round.
//
//⚠ IT ONLY SETTLES IF THE RE-SOLVE ACTUALLY USES THE ANCHORS. The editor used to null them for
//the duration of a junction build (`_junctionsBuilding ? null : ...`), and publishing anchors is
//exactly what marks a solve stale — so the next build re-solved every incident route INSIDE the
//build, with the anchors thrown away, measured un-anchored roadbeds, and proposed the same height
//again. A stable fixpoint at the wrong answer, and nothing downstream could tell: the junction
//sits at the height the roads had BEFORE they were asked to meet it, and the plug stands proud of
//every road leaving it. Dante, from the screenshot: "the new road defined its height and the plug
//rose up to meet it rather than connect all the roads and then relax them".
//
//So this drives both, and the wrong one is the control.
const { loadPaths, assert } = require('./common');
const AL = loadPaths();
const PS = AL.runtime.terrain.PathSolve, PJ = AL.runtime.terrain.PathJunction;

//A hill, so the roads have something to disagree about: a road across it cuts, a road around it
//does not, and the junction has to reconcile them.
const ground = (x, z) => 20 + 14 * Math.exp(-((x * x + z * z) / 9000)) + 0.04 * z;
const P = { widthM: 3, featherM: 2, shoulderM: 2, carveDepthM: 0.08, maxGradePct: 8 };
const line = (ax, az, bx, bz, n) => Array.from({ length: n || 5 }, (_, i) => (
  { x: ax + (bx - ax) * i / ((n || 5) - 1), y: 0, z: az + (bz - az) * i / ((n || 5) - 1) }));

//Two established roads, and a third added across them later — the case that showed the fault.
function network(){
  return [
    { pathId: 'old1', points: line(-120, -40, 120, -40), params: P, layerId: 1 },
    { pathId: 'old2', points: line(-40, -120, -40, 120), params: P, layerId: 1 },
    { pathId: 'new',  points: line(-120, 60, 120, -90),  params: P, layerId: 1 }
  ];
}
//`honourAnchors` false reproduces the editor's old behaviour: a solve that runs while the
//junction pass is building gets no anchors.
function settle(defs, rounds, honourAnchors){
  let anchors = {}, worst = 0, worstId = null;
  const solveAll = () => defs.forEach(d => {
    d.solve = PS.solve({ points: d.points, curve: 'curve', sampleHeight: ground,
                         anchors: honourAnchors ? (anchors[d.pathId] || null) : null, params: P });
  });
  solveAll();
  for(let r = 0; r < rounds; r++){
    const J = PJ.build(defs.map(d => ({ pathId: d.pathId, solve: d.solve, params: P,
                                        points: d.points, layerId: 1 })));
    worst = 0; worstId = null;
    for(const jn of J) for(const a of jn.arms){
      const e = Math.abs(jn.y - a.y);
      if(e > worst){ worst = e; worstId = jn.id + '/' + a.pathId; }
    }
    const next = {};
    for(const d of defs){
      const aa = PJ.anchorsFor(d.pathId, J);
      if(aa.length) next[d.pathId] = aa;
    }
    anchors = next;
    solveAll();
  }
  return { worst: worst, at: worstId };
}

const good = settle(network(), 4, true);
const bad = settle(network(), 4, false);

//CONTROL FIRST. If nulling the anchors ever stops leaving a large error, either the roads stopped
//disagreeing or this harness stopped driving the settle, and the check below means nothing.
assert(bad.worst > 1.0, `CONTROL: with the anchors thrown away the network never converges — ` +
                        `worst arm-to-plane error still ${bad.worst.toFixed(3)} m at ${bad.at} ` +
                        `after 4 rounds`);
assert(good.worst < 0.1, `honouring the anchors settles the network ` +
                         `(worst ${good.worst.toFixed(3)} m at ${good.at}, was ${bad.worst.toFixed(3)} m)`);

//And it must be a FIXPOINT, not a slow drift: more rounds may not make it worse.
{
  const r2 = settle(network(), 2, true), r8 = settle(network(), 8, true);
  assert(Math.abs(r8.worst - r2.worst) < 0.05,
         `settled by round 2 and stays there (round 2 ${r2.worst.toFixed(3)} m, ` +
         `round 8 ${r8.worst.toFixed(3)} m) — the agreement is a mean, so once every arm lands ` +
         `on it the mean does not move`);
}

//A lone road that meets nothing must be untouched by any of this.
{
  const solo = [{ pathId: 'solo', points: line(-100, 300, 100, 300), params: P, layerId: 1 }];
  solo[0].solve = PS.solve({ points: solo[0].points, curve: 'curve', sampleHeight: ground, params: P });
  const J = PJ.build(solo.map(d => ({ pathId: d.pathId, solve: d.solve, params: P,
                                      points: d.points, layerId: 1 })));
  assert(J.length === 0 && PJ.anchorsFor('solo', J).length === 0,
         'a road that meets nothing gets no junction and no anchors');
}

//── WHOSE HEIGHT A JUNCTION TAKES, once the network has already settled ──────────────────────
//The agreement is weighted by how much hill each road has ALREADY MOVED (PathJunction._armWeight):
//a road benched deep into a hillside and a road drawn across the surface beside it are not equal
//claimants, because moving the first means re-cutting the mountain.
//
//⚠ THAT WEIGHTING USED TO DESTROY ITSELF. It measured depth against `arm.y`, the ANCHORED bed —
//but one settle drags every arm to the agreed height, so on every round after the first they all
//report the same depth below the natural ground and the weights come out equal (6.1 against 6.1
//on roads whose own cuts differ by two metres). What looked like an earthworks rule was a
//width-weighted mean. It now reads `arm.y0`, the road's own pre-anchor profile, which is the same
//on every round.
//
//The observable: add a shallow new road across a settled network and the junction must stay near
//the established road's own bed rather than splitting the difference.
{
  const settled = [
    { pathId: 'trunk', points: line(-120, -40, 120, -40), params: P, layerId: 1 },
    { pathId: 'branch', points: line(-40, -120, -40, 120), params: P, layerId: 1 }
  ];
  let anchors = {};
  const solveAll = () => settled.forEach(d => {
    d.solve = PS.solve({ points: d.points, curve: 'curve', sampleHeight: ground,
                         anchors: anchors[d.pathId] || null, params: P });
  });
  const build = () => PJ.build(settled.map(d => ({ pathId: d.pathId, solve: d.solve, params: P,
                                                   points: d.points, layerId: 1 })));
  const settle = rounds => { let J = build();
    for(let r = 0; r < rounds; r++){
      J = build(); const nx = {};
      for(const d of settled){ const a = PJ.anchorsFor(d.pathId, J); if(a.length) nx[d.pathId] = a; }
      anchors = nx; solveAll();
    }
    return build(); };
  solveAll(); settle(4);
  //…and NOW add a road across the shoulder of the hill, where it barely cuts at all.
  settled.push({ pathId: 'newcomer', points: line(-120, 60, 120, -90), params: P, layerId: 1 });
  solveAll();
  const J = settle(4);

  let checked = 0;
  for(const jn of J){
    const byId = {};
    for(const a of jn.arms) if(!byId[a.pathId]) byId[a.pathId] = a;
    if(!byId.newcomer) continue;
    const armsHere = Object.keys(byId);
    if(armsHere.length < 2) continue;
    //Every arm must carry its own pre-anchor bed, or the weighting has nothing to weigh.
    for(const id of armsHere){
      assert(byId[id].y0 != null, `${jn.id}/${id} carries its pre-anchor bed (y0)`);
    }
    //Depth measured on the ANCHORED bed is the same for every arm — that is the defect, and it
    //is what makes this test worth having rather than a restatement of the formula.
    const dAnch = armsHere.map(id => Math.abs(byId[id].y - byId[id].ground));
    const dOwn = armsHere.map(id => Math.abs(byId[id].y0 - byId[id].ground));
    const spreadAnch = Math.max(...dAnch) - Math.min(...dAnch);
    const spreadOwn = Math.max(...dOwn) - Math.min(...dOwn);
    assert(spreadAnch < 0.15, `CONTROL at ${jn.id}: measured on the anchored bed every arm looks ` +
                              `equally deep (spread ${spreadAnch.toFixed(3)} m) — the weighting ` +
                              `had nothing left to distinguish`);
    assert(spreadOwn > 0.5, `their OWN cuts really do differ (spread ${spreadOwn.toFixed(3)} m ` +
                            `at ${jn.id})`);
    checked++;
  }
  assert(checked > 0, `the newcomer meets the established network (${checked} junction(s))`);
}

//── THE AGREED HEIGHT MUST BE A HEIGHT SOME ROAD IS AT ───────────────────────────────────────
//Dante, from a screenshot of a junction standing proud of both roads leaving it: "an average is
//always going to be between road a and road b, not above road a and b. What is above both of
//those roads is land."
//
//⚠ AND THE FIT IS NOT AN AVERAGE. PathJunction fits a least-squares plane through the arms'
//MOUTHS and then reads it at the junction CENTRE — an extrapolation. `a0 = my − gx·mx − gz·mz`,
//so whenever the fit points sit off-centre (a T, a skew crossing, arms with different trims) and
//the plane is tilted, the centre lands outside the span of every point it was fitted to. On flat
//ground the gradient is zero and it cannot happen, which is exactly why this only ever appeared
//on a hillside. Measured across a sweep of grades and crossing angles: 20 of 25 junctions agreed
//on a height outside their own arms' range, worst 0.15 m above every arm.
//
//The fix clamps the intercept into the arms' own span, which shifts the plane bodily and leaves
//the TILT alone — so a road running through on a grade still carries its descent across.
{
  let outside = 0, tested = 0, worst = 0, worstAt = null;
  for(const grade of [0.05, 0.10, 0.18, 0.25, 0.35]){
    for(const angle of [20, 35, 50, 70, 90]){
      const slope = (x, z) => 20 + grade * z + 0.03 * x;
      const rad = angle * Math.PI / 180;
      const defs = [
        { pathId: 'through', points: line(-140, 0, 140, 0, 7) },
        { pathId: 'branch',  points: line(0, 0, 140 * Math.cos(rad), 140 * Math.sin(rad), 7) }
      ].map(d => ({ ...d, params: P, layerId: 1 }));
      let anchors = {};
      const solveAll = () => defs.forEach(d => {
        d.solve = PS.solve({ points: d.points, curve: 'curve', sampleHeight: slope,
                             anchors: anchors[d.pathId] || null, params: P });
      });
      const build = () => PJ.build(defs.map(d => ({ pathId: d.pathId, solve: d.solve, params: P,
                                                    points: d.points, layerId: 1 })));
      solveAll();
      for(let r = 0; r < 4; r++){
        const J = build(); const nx = {};
        for(const d of defs){ const a = PJ.anchorsFor(d.pathId, J); if(a.length) nx[d.pathId] = a; }
        anchors = nx; solveAll();
      }
      for(const jn of build()){
        tested++;
        const ys = jn.arms.map(a => a.y);
        const lo = Math.min(...ys), hi = Math.max(...ys);
        const over = jn.y > hi ? jn.y - hi : (jn.y < lo ? lo - jn.y : 0);
        if(over > 1e-3){
          outside++;
          if(over > worst){ worst = over; worstAt = `${(grade*100)|0}% slope, ${angle}° crossing`; }
        }
      }
    }
  }
  assert(tested >= 20, `swept ${tested} junctions across grades and crossing angles`);
  assert(outside === 0, `every junction agrees on a height BETWEEN its own arms ` +
                        `(${outside} of ${tested} outside` +
                        (worstAt ? `, worst ${worst.toFixed(3)} m at ${worstAt}` : '') + `) — ` +
                        `20 of 25 were outside before the intercept was clamped`);
  //The tilt must survive the clamp: a junction on a slope is still graded, not levelled.
  {
    const slope = (x, z) => 20 + 0.25 * z + 0.03 * x;
    const defs = [
      { pathId: 'through', points: line(-140, -140, 140, 140, 7) },
      { pathId: 'branch',  points: line(-140, 140, 140, -140, 7) }
    ].map(d => ({ ...d, params: P, layerId: 1 }));
    defs.forEach(d => { d.solve = PS.solve({ points: d.points, curve: 'curve',
                                             sampleHeight: slope, params: P }); });
    const J = PJ.build(defs.map(d => ({ pathId: d.pathId, solve: d.solve, params: P,
                                        points: d.points, layerId: 1 })));
    const g = Math.hypot(J[0].gradeX || 0, J[0].gradeZ || 0);
    assert(g > 0.02, `and it is still GRADED, not levelled by the clamp ` +
                     `(${(g * 100).toFixed(1)}% across the crossing) — clamping the intercept ` +
                     `shifts the plane, it must not flatten it`);
  }
}

console.log(process.exitCode ? '\ncheck-settle: FAILURES' : '\ncheck-settle: all ok');
