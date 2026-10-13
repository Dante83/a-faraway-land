//check-junction — roads that meet.
//
//`joins` records were written, persisted and folded for months and read by NOTHING. Two roads
//meeting rendered as two independent ribbons overlapping: each one's skirt slicing under the
//other, both carrying the same polygonOffset so the overlap z-fought, and — the one with
//lasting consequences — each carving the shared ground a SECOND time, so a crossing sank twice
//as deep as either road and deeper again on every re-edit.
//
//These drive the resolver the way the editor and a compiled build both do.
const { loadSolver, loadJunction, loadMeshBuilder, flat, assert, approx } = require('./common');

const PS = loadSolver();
const PJ = loadJunction();
const ground = flat(0);

//A straight route through the given points, plus the bookkeeping PathJunction reads.
function mk(pathId, pts, widthM, joins){
  const solve = PS.solve({ points: pts, curve: 'line', sampleHeight: ground,
                           params: { widthM, featherM: 2 } });
  return { pathId, solve, params: { widthM }, points: pts, joins: joins || null };
}
//The cap's vertex layout — READ OFF THE BUILT ARRAYS, never recomputed here.
//
//This used to be a hand-written mirror of _capArrays' ring sizing, and the editor's
//junctionReport carried a third copy. The copies drifted (the report's ring count was
//`ceil(footprint / 2)` against the builder's `ceil(footprint / 1.0)`), so the `under` column it
//printed never once sampled the RIM — the single place the cap meets the ribbons and the only
//place anyone has ever complained about. _capArrays returns its own layout now, and nothing
//downstream is allowed to guess at it.
function capLayout(A){
  return { nOut: A.rimCount, rimBase: A.rimStart, skirtBase: A.skirtStart,
           nSurfV: A.nSurface, nVerts: A.pos.length / 3, surfTris: A.surfaceTris };
}
//Arc position of a world point on a solve — how the editor turns a mid-span snap into `atS`.
function sAt(sv, x, z){
  let b = 0, bd = Infinity;
  for(let i = 0; i < sv.n; i++){
    const d = (sv.x[i] - x) ** 2 + (sv.z[i] - z) ** 2;
    if(d < bd){ bd = d; b = i; }
  }
  return sv.s[b];
}

//A T: a trunk running north with a branch leaving east from its middle.
function tee(){
  const trunkPts = [{ x: 100, y: 0, z: 50 }, { x: 100, y: 0, z: 150 }, { x: 100, y: 0, z: 250 }];
  const trunk = mk('trunk', trunkPts, 8);
  const atS = sAt(trunk.solve, 100, 150);
  const branch = mk('branch', [{ x: 100, y: 0, z: 150 }, { x: 170, y: 0, z: 150 }, { x: 240, y: 0, z: 150 }],
                    5, [{ node: 0, toPath: 'trunk', atS }]);
  return { trunk, branch, atS, routes: [trunk, branch] };
}

console.log('--- a branch is three arms, not two roads ---');
{
  const { routes, atS } = tee();
  const js = PJ.build(routes);
  assert(js.length === 1, `one junction resolves (got ${js.length})`);
  const j = js[0];
  assert(j.arms.length === 3,
    `a T is THREE arms (got ${j.arms.length}) — the trunk passes THROUGH, so from the ` +
    `junction's point of view it is two roads leaving in opposite directions, plus the branch`);
  assert(approx(j.x, 100, 0.5) && approx(j.z, 150, 0.5), `centred where they meet (${j.x.toFixed(1)}, ${j.z.toFixed(1)})`);

  const trunkArms = j.arms.filter(a => a.pathId === 'trunk');
  assert(trunkArms.length === 2 && trunkArms[0].sign !== trunkArms[1].sign,
    'the trunk contributes one arm each way');
  assert(j.arms.filter(a => a.pathId === 'branch').length === 1,
    'and the branch, which ENDS here, contributes one');
  //Arms leave in distinct directions, which is what makes the cap fan well-formed.
  const bearings = j.arms.map(a => Math.atan2(a.dirZ, a.dirX));
  for(let i = 1; i < bearings.length; i++){
    assert(bearings[i] > bearings[i - 1], 'arms come back sorted by bearing about the junction');
  }
  assert(j.radiusM >= 4 - 1e-6,
    `the junction covers the widest arm's half-width in every direction (inscribed radius ` +
    `${j.radiusM.toFixed(2)} m, half-width 4) — radiusM is the region's NARROWEST reach now, ` +
    `not a disc the junction is drawn as`);
  assert(j.boundary && j.boundary.length > 8,
    `and it carries a measured boundary rather than a radius (${j.boundary && j.boundary.length} samples)`);
  //Every arm sits at the junction's own arc position on its own route.
  assert(approx(trunkArms[0].s, atS, 2.1), 'the trunk arms sit at the join arc position');
}

console.log('--- roads that cross, cross — whether or not you clicked precisely ---');
{
  //A `joins` record is only written when a click lands inside the snap radius, which made the
  //whole feature depend on aim. Overshoot the road you meant to meet and the two are, as far
  //as anything downstream could tell, unrelated lines that happen to be near each other: no
  //junction, no shared height, no cap — just two ribbons crossing at whatever heights they
  //each solved for alone. Every route below has joins:null. Nothing was clicked.
  const mkBare = (id, pts, w) => ({
    pathId: id, points: pts, params: { widthM: w }, joins: null,
    solve: PS.solve({ points: pts, curve: 'line', sampleHeight: ground, params: { widthM: w, featherM: 2 } })
  });
  const A = mkBare('A', [{ x: 100, y: 0, z: 50 }, { x: 100, y: 0, z: 150 }, { x: 100, y: 0, z: 250 }], 3);

  //THE OVERSHOOT — drawn straight through and out the far side.
  const over = PJ.build([A, mkBare('B', [{ x: 60, y: 0, z: 150 }, { x: 140, y: 0, z: 150 }], 3)]);
  assert(over.length === 1, `a route drawn THROUGH another makes one junction (got ${over.length})`);
  assert(over[0].arms.length === 4, `and four arms, because both roads pass through (got ${over[0].arms.length})`);
  assert(approx(over[0].x, 100, 0.1) && approx(over[0].z, 150, 0.1),
    `centred on the actual crossing (${over[0].x.toFixed(1)}, ${over[0].z.toFixed(1)})`);

  //STOPPED SHORT — ends 2 m shy of the other centerline, inside half-widths plus a stride.
  const shortOf = PJ.build([A, mkBare('C', [{ x: 60, y: 0, z: 150 }, { x: 98, y: 0, z: 150 }], 3)]);
  assert(shortOf.length === 1 && shortOf[0].arms.length === 3,
    `a route that stops just short still connects, as a T (${shortOf.length} junction, ` +
    `${shortOf[0] && shortOf[0].arms.length} arms)`);

  //AND IT MUST NOT INVENT ONE. Two roads near each other are not a junction.
  const far = PJ.build([A, mkBare('D', [{ x: 60, y: 0, z: 150 }, { x: 80, y: 0, z: 150 }], 3)]);
  assert(far.length === 0, `a road ending 20 m away connects to nothing (got ${far.length})`);
  const para = PJ.build([A, mkBare('E', [{ x: 112, y: 0, z: 50 }, { x: 112, y: 0, z: 250 }], 3)]);
  assert(para.length === 0, `and neither do parallel neighbours 12 m apart (got ${para.length})`);

  //Reach scales with the ROADS: a wide road is met by ending anywhere on it, which is what it
  //looks like it should mean. Same 6 m gap, refused between lanes and accepted between
  //highways.
  const gap = (w) => PJ.build([
    mkBare('W', [{ x: 100, y: 0, z: 50 }, { x: 100, y: 0, z: 250 }], w),
    mkBare('X', [{ x: 60, y: 0, z: 150 }, { x: 94, y: 0, z: 150 }], w)
  ]).length;
  assert(gap(3) === 0, 'a 6 m gap between two 3 m lanes is a gap');
  assert(gap(10) === 1, '...and between two 10 m highways it is a join — the reach is the roads');

  //A click and a crossing at the same place stay ONE junction, not two stacked on each other.
  //This is what the editor really produces when you draw THROUGH a road and click on it on the
  //way past: a middle node snapped onto the other centerline, which is also a crossing.
  const clicked = mkBare('F', [{ x: 60, y: 0, z: 150 }, { x: 100, y: 0, z: 150 },
                               { x: 140, y: 0, z: 150 }], 3);
  clicked.joins = [{ node: 1, toPath: 'A', atS: sAt(A.solve, 100, 150) }];
  const both = PJ.build([A, clicked]);
  assert(both.length === 1, `an explicit join and a detected crossing agree rather than duplicating (got ${both.length})`);
  assert(both[0].arms.length === 4, `and still resolve to four arms (got ${both[0].arms.length})`);
}

console.log('--- a junction keeps its NAME as the world changes around it ---');
{
  //The id is not cosmetic. Each junction's terrain disc is filed as a bake op keyed
  //'junction:<id>' and superseded by that key, so if a junction can be RENAMED by something
  //unrelated — another road being drawn, or the layer fold returning in a different order —
  //then one crossing's carve supersedes another's. The renamed one ends up dug to somebody
  //else's height and the displaced one is never dug at all: left at original terrain level,
  //with the cap standing proud of the trenched roads either side. Which is what it did.
  const mk = (id, pts) => ({
    pathId: id, points: pts, params: { widthM: 6 }, joins: null,
    solve: PS.solve({ points: pts, curve: 'line', sampleHeight: ground, params: { widthM: 6, featherM: 2 } })
  });
  const A = mk('A', [{ x: 100, y: 0, z: 50 }, { x: 100, y: 0, z: 250 }]);
  const B = mk('B', [{ x: 40, y: 0, z: 150 }, { x: 160, y: 0, z: 150 }]);
  const C = mk('C', [{ x: 40, y: 0, z: 80 }, { x: 160, y: 0, z: 80 }]);
  const idsAt = (rs) => {
    const m = {};
    PJ.build(rs).forEach(j => { m[Math.round(j.x) + ',' + Math.round(j.z)] = j.id; });
    return m;
  };

  const one = idsAt([A, B]);
  const two = idsAt([A, B, C]);
  assert(one['100,150'] === two['100,150'],
    `drawing a second road does not rename the first junction (${one['100,150']} → ${two['100,150']})`);

  //Order-independent: the fold hands routes back in whatever order the layer stack gives.
  const orders = [[A, B, C], [C, A, B], [B, C, A], [C, B, A]];
  const ref = idsAt(orders[0]);
  for(const o of orders){
    const got = idsAt(o);
    for(const place in ref){
      assert(got[place] === ref[place],
        `the junction at ${place} is called ${ref[place]} whatever order the routes arrive in`);
    }
  }

  //Distinct places get distinct names — the id has to identify, not just be stable.
  const all = PJ.build([A, B, C]);
  const seen = {};
  all.forEach(j => { seen[j.id] = (seen[j.id] || 0) + 1; });
  assert(Object.keys(seen).length === all.length,
    `every junction has its own id (${all.length} junctions, ${Object.keys(seen).length} names)`);
  //Two junctions cannot be nearer than the cluster radius, so metre-rounded position is safe.
  for(let i = 0; i < all.length; i++){
    for(let k = i + 1; k < all.length; k++){
      assert(Math.hypot(all[i].x - all[k].x, all[i].z - all[k].z) > PJ.CLUSTER_M,
        'and distinct junctions are always further apart than the clustering radius');
    }
  }
}

console.log('--- a separate layer means "this passes OVER", not "join me" ---');
{
  //Two roads that cross usually mean a junction — but not always, and no amount of geometry
  //distinguishes a crossroads from an overpass. Rather than guess, the author's own filing
  //decides: same paths layer = one road network, different layers = separate infrastructure.
  const mkL = (id, pts, layerId) => ({
    pathId: id, points: pts, params: { widthM: 4 }, joins: null, layerId: layerId,
    solve: PS.solve({ points: pts, curve: 'line', sampleHeight: ground, params: { widthM: 4, featherM: 2 } })
  });
  const road = [{ x: 100, y: 0, z: 50 }, { x: 100, y: 0, z: 250 }];
  const over = [{ x: 40, y: 0, z: 150 }, { x: 160, y: 0, z: 150 }];

  assert(PJ.build([mkL('A', road, 'L1'), mkL('B', over, 'L1')]).length === 1,
    'two crossing roads on the SAME layer make a junction');
  assert(PJ.build([mkL('A', road, 'L1'), mkL('B', over, 'L2')]).length === 0,
    'the same two on DIFFERENT layers do not — that is how you say "this one flies over"');

  //An EXPLICIT join still wins: deliberately clicking one road onto another says what you
  //meant more loudly than which layer it happens to be filed on.
  const a = mkL('A', road, 'L1'), b = mkL('B', over, 'L2');
  b.joins = [{ node: 0, toPath: 'A', atS: sAt(a.solve, 100, 150) }];
  assert(PJ.build([a, b]).length === 1,
    'but an explicit join overrides the layer split, because it is the more deliberate act');

  //Routes with no layer at all (a hand-built list, or an older save) behave as before.
  const n1 = mkL('A', road, null), n2 = mkL('B', over, null);
  assert(PJ.build([n1, n2]).length === 1, 'and routes with no layer recorded still join as they always did');
}

console.log('--- a route may cross itself, but only really ---');
{
  //A figure-of-eight is a legitimate shape. Neighbouring samples wobbling past each other are
  //not, so a self-crossing only counts when the two passes are far apart along the route.
  const fig8 = {
    pathId: 'S', params: { widthM: 3 }, joins: null,
    points: [{ x: 0, y: 0, z: 0 }, { x: 80, y: 0, z: 80 }, { x: 0, y: 0, z: 160 },
             { x: -10, y: 0, z: 80 }, { x: 80, y: 0, z: 0 }],
    solve: null
  };
  fig8.solve = PS.solve({ points: fig8.points, curve: 'line', sampleHeight: ground,
                          params: { widthM: 3, featherM: 2 } });
  const js = PJ.build([fig8]);
  assert(js.length >= 1, `a route that crosses itself makes a junction (got ${js.length})`);
  if(js.length){
    assert(js[0].arms.length === 4,
      `with four arms, both pairs from the same road (got ${js[0].arms.length})`);
    assert(js[0].arms.every(a => a.pathId === 'S'), 'all of them its own');
  }

  //A plain road does NOT cross itself, however finely it is sampled.
  const straight = {
    pathId: 'T', params: { widthM: 3 }, joins: null,
    points: [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 200 }],
    solve: PS.solve({ points: [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 200 }], curve: 'line',
                      sampleHeight: ground, params: { widthM: 3, featherM: 2 } })
  };
  assert(PJ.build([straight]).length === 0, 'a straight road crosses itself nowhere');
  //Nor does a gentle curve, where consecutive samples are very nearly collinear.
  const bend = {
    pathId: 'U', params: { widthM: 3 }, joins: null,
    points: [{ x: 0, y: 0, z: 0 }, { x: 40, y: 0, z: 100 }, { x: 0, y: 0, z: 200 }],
    solve: null
  };
  bend.solve = PS.solve({ points: bend.points, curve: 'curve', sampleHeight: ground,
                          params: { widthM: 3, featherM: 2 } });
  assert(PJ.build([bend]).length === 0, 'and neither does a gentle curve back on itself');
}

console.log('--- what the arm gives up is exactly what the junction takes ---');
{
  const { routes } = tee();
  const js = PJ.build(routes);
  const j = js[0];

  //THE JUNCTION IS A SHAPE, NOT A RADIUS. `radiusM` is the region's narrowest reach and
  //`footprintM` its widest; neither IS the region, and every consumer asks PJ.outsideBy
  //instead. That is the point: a circle big enough to cover a shallow merge reaches out and
  //swallows unrelated roads, which is exactly what it was doing on screen.
  assert(j.footprintM > j.radiusM,
    `the junction is not round (inscribed ${j.radiusM.toFixed(2)} m, circumscribed ` +
    `${j.footprintM.toFixed(2)} m)`);
  for(const r of routes){
    const mask = PJ.mask(r.pathId, js);
    assert(mask, `${r.pathId} gets a junction mask`);
    assert(mask(j.x, j.z) === 0, `${r.pathId} paints and carves NOTHING at the junction centre`);
    assert(mask(j.x + j.radiusM * 0.5, j.z) === 0, '...nor anywhere inside the region');
    assert(mask(j.x + j.footprintM + j.featherM + 2, j.z) === 1, '...and full strength well outside it');
  }

  //THE PLATEAU BUG. The mask has to be RADIAL, because the disc that replaces it is a circle.
  //Measured along the route instead, "within r of the junction" is a band across the road's
  //FULL WIDTH — shoulders included — while the disc covers only the circle inscribed in it.
  //The corners of that band were then carved by nobody: the arm had given them up and the
  //junction never claimed them, so on a road cut into a hill they stayed at original terrain
  //height and left a plateau of untouched ground sitting in the middle of the crossing.
  //
  //Probe the corner: on the road, beside the centerline, level with the junction. It is inside
  //the arc-length band and outside the circle — precisely the region that used to fall
  //through the gap. The arm must still own it.
  const trunkMask = PJ.mask('trunk', js);
  const armS = j.arms.find(a => a.pathId === 'trunk');
  const f = PS.frameAt(routes[0].solve, armS.s);
  const corner = { x: f.x + f.rightX * (armS.halfW + 4), z: f.z + f.rightZ * (armS.halfW + 4) };
  const dCorner = Math.hypot(corner.x - j.x, corner.z - j.z);
  assert(dCorner > j.footprintM,
    `setup: the probe is outside the disc (${dCorner.toFixed(2)} m vs footprint ${j.footprintM.toFixed(2)})`);
  assert(trunkMask(corner.x, corner.z) > 0,
    `the road still carves its own shoulder beside the junction (weight ` +
    `${trunkMask(corner.x, corner.z).toFixed(3)}) — measured along the route this fell in the ` +
    `masked band, was outside the disc that replaced it, and got cut by nobody`);

  //Complementarity, stated plainly: at every distance the arm's weight and the junction's
  //claim account for the ground exactly once.
  //⚠ DRIVEN FROM THE RECORD'S OWN SHAPE, not from constants restated here. Restating them is
  //what let this pass for weeks while it was false in the editor: mask() used a hardcoded
  //1.5 m feather and the caller carved over the widest arm's shoulder, so in the band between
  //the two the weights summed to more than 1 and left a ring of over-cut ground exactly where
  //the cap meets the ribbons. Ask PJ.outsideBy — the same function both halves fall off
  //against — and the check fails the moment either stops agreeing with the other.
  //
  //Probed in every direction, not just along +X: the region is not round, so a radial sweep
  //would only ever test one bearing's worth of it.
  let worst = 0, F = j.featherM;
  for(let a = 0; a < Math.PI * 2; a += Math.PI / 12){
    for(let d = 0; d <= j.footprintM + F + 2; d += 0.25){
      const x = j.x + Math.cos(a) * d, z = j.z + Math.sin(a) * d;
      const over = PJ.outsideBy(j, x, z);
      const arm = trunkMask(x, z);
      const disc = over <= 0 ? 1 : (over >= F ? 0 : (() => {
        const t = 1 - over / F; return t * t * (3 - 2 * t);
      })());
      worst = Math.max(worst, Math.abs(arm + disc - 1));
    }
  }
  assert(worst < 1e-9,
    `arm weight + junction weight === 1 everywhere (worst error ${worst.toExponential(1)}, ` +
    `feather ${F} m) — cut both and a crossing digs twice, cut neither and it digs not at all`);
  //The carve has to agree WITHOUT being told: rasterizeCarve falls off against the same shape.
  const g = PJ.rasterizeCarve(j, { sampleHeight: () => 0, gridSpacing: 0.5, surfaceOffsetM: 0 });
  const gAt = (x, z) => {
    const fx = (x - g.originX) / g.spanX * g.w - 0.5, fz = (z - g.originZ) / g.spanZ * g.h - 0.5;
    const xi = Math.max(0, Math.min(g.w - 1, Math.round(fx)));
    const zi = Math.max(0, Math.min(g.h - 1, Math.round(fz)));
    return g.delta[zi * g.w + xi];
  };
  let flatOk = true, outOk = true;
  for(let a = 0; a < Math.PI * 2; a += Math.PI / 12){
    const rIn = 0.6, rr = j.radiusM * rIn;
    if(Math.abs(gAt(j.x + Math.cos(a) * rr, j.z + Math.sin(a) * rr) - j.y) > 1e-6) flatOk = false;
    const far = j.footprintM + F + 1.5;
    if(Math.abs(gAt(j.x + Math.cos(a) * far, j.z + Math.sin(a) * far)) > 1e-9) outOk = false;
  }
  assert(flatOk, 'the region is cut flat right across, in every direction');
  assert(outOk, 'and untouched beyond the feather');

  assert(PJ.mask('nobody', js) === null, 'a route with no junction gets no mask at all');
  assert(PJ.build([]).length === 0 && PJ.build(null).length === 0, 'no routes, no junctions, no throw');
}

console.log('--- a shallow merge gets a LONGER junction, not a bigger one ---');
{
  //Two roads leaving at a shallow angle overlap each other for a long way, and the junction has
  //to cover all of it or the two ribbons lie on top of each other beyond its edge.
  //
  //This used to be answered with the MITER LENGTH, halfW/tan(θ/2), used as a RADIUS. It is the
  //right distance and the wrong shape: a 6 m road merging at 17° got an 18 m radius, so the
  //junction flattened and paved a 1052 m² disc to cover the ~100 m² the two roads actually
  //share — and a circle that big reaches out and swallows unrelated roads passing nearby, which
  //is exactly what it was doing on screen.
  //
  //The region answers it directionally: as the merge gets shallower it runs FURTHER along the
  //roads and stays exactly as narrow across them.
  const mkA = (id, pts, w) => ({
    pathId: id, points: pts, params: { widthM: w }, joins: null,
    solve: PS.solve({ points: pts, curve: 'line', sampleHeight: ground, params: { widthM: w, featherM: 2 } })
  });
  const shapeFor = (tip) => {
    const A = mkA('A', [{ x: 100, y: 0, z: 50 }, { x: 100, y: 0, z: 250 }], 6);
    const B = mkA('B', [{ x: 100, y: 0, z: 150 }, tip], 6);
    const js = PJ.build([A, B]);
    const j = js.find(q => Math.abs(q.z - 150) < 6);
    if(!j) return null;
    let area = 0;
    const R = j.footprintM + 1;
    for(let x = j.x - R; x <= j.x + R; x += 0.2)
      for(let z = j.z - R; z <= j.z + R; z += 0.2)
        if(PJ.contains(j, x, z)) area += 0.04;
    //How far it reaches ALONG the merge vs ACROSS it.
    const along = Math.max(...j.arms.map(a => a.trimM));
    return { j, area, along, across: j.radiusM };
  };
  const wide  = shapeFor({ x: 40,  y: 0, z: 150 });   //a right angle
  const merge = shapeFor({ x: 200, y: 0, z: 250 });   //~45°
  const sharp = shapeFor({ x: 130, y: 0, z: 250 });   //~17°
  assert(wide && merge && sharp, 'setup: all three merges resolve');

  assert(merge.along > wide.along,
    `a 45° merge reaches further along the roads than a right angle (${merge.along.toFixed(1)} vs ${wide.along.toFixed(1)} m)`);
  assert(sharp.along > merge.along,
    `and a 17° one further still (${sharp.along.toFixed(1)} m)`);
  assert(Math.abs(sharp.across - wide.across) < 1.0,
    `while staying just as NARROW across (${sharp.across.toFixed(1)} vs ${wide.across.toFixed(1)} m) — ` +
    `this is the whole difference between a shape and a radius: the miter length was right about ` +
    `distance along the merge and catastrophically wrong in every other direction`);

  //And the area stays in the same order of magnitude instead of growing with 1/tan(θ/2)². A
  //disc of the miter radius would be ~1050 m² here.
  assert(sharp.area < 250,
    `a 17° merge covers ${sharp.area.toFixed(0)} m², not the ~1050 m² a miter-radius disc did`);
  assert(sharp.area > merge.area,
    `(it is still the biggest of the three, as it should be — ${sharp.area.toFixed(0)} vs ${merge.area.toFixed(0)} m²)`);

  //Capped, or two nearly-collinear roads overlap for an unbounded distance and the junction
  //swallows the whole road. The cap bounds a LENGTH now, not a radius.
  const hair = shapeFor({ x: 104, y: 0, z: 250 });    //~1°
  assert(hair.along <= 3 * 6 + 1e-6,
    `and the reach along a road is capped at 6 half-widths (${hair.along.toFixed(1)} m) rather than running away`);
  assert(hair.across < 6,
    `while a hair-angle merge still stays narrow (${hair.across.toFixed(1)} m across)`);
}

console.log('--- the cap: faces the sky, rides the ground, and buries its edge ---');
{
  const RMB = loadMeshBuilder();
  const { routes } = tee();
  const js = PJ.build(routes);
  const solves = {}; routes.forEach(r => solves[r.pathId] = r.solve);
  const outline = PJ.capOutline(js[0], solves);
  const widest = js[0].arms.reduce((a, b) => b.halfW > a.halfW ? b : a);
  const wf = PS.frameAt(solves[widest.pathId], widest.s);
  //⚠ `lift` IS THE WHOLE DRAW-LIFT NOW (RouteMeshBuilder.surfaceLiftFor returns STRIP_LIFT plus
  //half the worst terrain relief). It used to be the relief half alone with the builder adding
  //STRIP_LIFT itself, which is how four inline copies of `_dispM * 0.5` grew out of one
  //definition. 0.04 = 0.02 STRIP_LIFT + 0.02 of allowance, so this test's arithmetic is unchanged.
  const TIL = 8, LIFT = 0.04;
  const opts = {
    groundAt: null, lift: LIFT, surfaceOffsetM: -0.08, sinkM: 0.04, tilingM: TIL, uvRot: 0,
    frame: { x: wf.x, z: wf.z, s: widest.s, rightX: wf.rightX, rightZ: wf.rightZ,
             tanX: wf.tanX, tanZ: wf.tanZ }
  };
  const A = RMB.capArraysForTest(js[0], outline, opts);
  assert(!!A, 'the cap builds its arrays');

  const nOut = outline.length;
  const vx = (i) => [A.pos[i * 3], A.pos[i * 3 + 1], A.pos[i * 3 + 2]];
  //Vertex layout: the RIM (the outline's own vertices, in its own order), then the interior
  //lattice, then the skirt ring hung off the rim. Read off the arrays, never recomputed.
  const L = capLayout(A);
  const rimBase = L.rimBase, skirtBase = L.skirtBase, surfTris = L.surfTris;
  const nyOf = (t) => {
    const p0 = vx(A.idx[t]), p1 = vx(A.idx[t + 1]), p2 = vx(A.idx[t + 2]);
    const u = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
    const v = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]];
    return u[2] * v[0] - u[0] * v[2];
  };

  //── the fan still faces up ──
  let up = 0, down = 0;
  for(let t = 0; t < surfTris * 3; t += 3){ const ny = nyOf(t); if(ny > 1e-9) up++; else if(ny < -1e-9) down++; }
  assert(down === 0 && up === surfTris,
    `every cap surface triangle faces UP (${up} up, ${down} down, of ${surfTris}) — wound ` +
    `the other way, each junction renders as a hole you can see the road stop around`);

  //── the rim is the outline, vertex for vertex ──
  //⚠ THIS IS THE WATERTIGHT PROPERTY, and it is the one the old radial cap could not offer: its
  //boundary had to be monotone in bearing, so capOutline DELETED any vertex that was not — and
  //a deleted boundary vertex is a deleted place where a ribbon meets the cap.
  let rimOff = 0;
  for(let i = 0; i < nOut; i++){
    const r = vx(rimBase + i);
    const d = Math.hypot(r[0] - outline[i].x, r[2] - outline[i].z);
    if(d > rimOff) rimOff = d;
  }
  //Float32 positions, so "the same point" is sub-millimetre, not exact.
  assert(rimOff < 1e-3,
    `every rim vertex IS its outline point (worst ${(rimOff * 1000).toFixed(3)} mm off) — the cap ` +
    `and the ribbon share these, or they do not meet`);
  assert(A.rimCount === nOut, `every one of the ${nOut} outline points is a rim vertex`);
  //The INTERIOR lattice is what lets the cap FOLLOW the terrain. Joined straight across, the cap
  //is one long flat chord, and on anything but level ground the middle of a wide junction ends
  //up under the terrain it is supposed to cover. Even spacing, not radial rings — rings crowd
  //toward the middle and shade as a crumpled mess however exactly their heights are placed.
  assert(A.interiorCount > 0,
    `a junction ${(js[0].footprintM || js[0].radiusM).toFixed(1)} m across gets an interior ` +
    `lattice (${A.interiorCount} points at ${A.latticeM.toFixed(2)} m)`);
  assert(A.pos.length / 3 === L.nVerts,
    `rim + lattice + skirt (${A.pos.length / 3} vertices)`);
  assert(A.idx.length > nOut * 3, 'and a triangle band joining rim to skirt');
  let buried = 0, pushedOut = 0;
  for(let i = 0; i < nOut; i++){
    const rim = vx(rimBase + i), sk = vx(skirtBase + i);
    if(sk[1] < rim[1] - 0.3) buried++;
    const dRim = Math.hypot(rim[0] - js[0].x, rim[2] - js[0].z);
    const dSk = Math.hypot(sk[0] - js[0].x, sk[2] - js[0].z);
    if(dSk > dRim) pushedOut++;
  }
  assert(buried === nOut,
    `every skirt vertex is buried below its rim (${buried}/${nOut}) — without this ring the cap's ` +
    `outer boundary between the arms is a raw open edge you can see under`);
  assert(pushedOut === nOut, 'and pushed radially outward, so it hides behind the cap rather than under it');

  //THE SKIRT MUST FACE OUTWARD, or it is in the buffers and invisible on screen — which is
  //exactly how it looked. Same trap the cap fan fell into: with the outline in
  //increasing-bearing order, (rim, skirt, rim) faces INWARD and gets culled.
  const hub = [js[0].x, 0, js[0].z];
  let outward = 0, inward = 0, bandTris = 0;
  for(let t = surfTris * 3; t < A.idx.length; t += 3){
    bandTris++;
    const p0 = vx(A.idx[t]), p1 = vx(A.idx[t + 1]), p2 = vx(A.idx[t + 2]);
    const u = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
    const v = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]];
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    //Does it face away from the hub?
    const cx = (p0[0] + p1[0] + p2[0]) / 3 - hub[0];
    const cz = (p0[2] + p1[2] + p2[2]) / 3 - hub[2];
    if(n[0] * cx + n[2] * cz > 0) outward++; else inward++;
  }
  assert(bandTris > 0, `the skirt band emits triangles (${bandTris})`);
  assert(inward === 0,
    `and every one of them faces AWAY from the junction (${outward} out, ${inward} in) — wound ` +
    `the other way the lip is culled and the cap looks like it has no skirt at all`);

  //Only the OPEN sides. A segment between the two corners of the SAME arm is that arm's mouth:
  //the road carries on through there, and walling it off would block the opening the cap
  //exists to serve. Everything else — including every arc segment filling the gaps between
  //arms — faces bare terrain and wants the buried lip.
  //
  //capOutline says which is which (`edgeOpen`) rather than leaving it to be re-inferred from
  //vertex keys: where two arms OVERLAP their corners fuse into one point that belongs to both
  //mouths at once, and no per-vertex key can say that — keyed on armKey alone, both of those
  //mouths read as open and got skirted shut.
  let openSides = 0, mouthSides = 0;
  for(let i = 0; i < nOut; i++){
    if(outline[i].edgeOpen) openSides++; else mouthSides++;
  }
  //A mouth is the arm's whole cross-section, not just its two corners — one vertex per profile
  //column, so the cap meets the ribbon's edge row on every one of ITS vertices rather than only
  //the outer two. So each arm contributes (columns - 1) closed edges.
  const mouthCols = js[0].arms.map(a => PJ.mouthColumnsFor(solves[a.pathId], a).length);
  const expectClosed = mouthCols.reduce((n, c) => n + c - 1, 0);
  assert(mouthSides === expectClosed,
    `every arm keeps its whole mouth open (${mouthSides} closed sides = ` +
    `${mouthCols.map(c => c - 1).join(' + ')} column edges)`);
  assert(openSides === nOut - mouthSides && openSides > 0,
    `and the rest of the ring fills the gaps between them (${openSides} open sides of ${nOut}) — ` +
    `a polygon of corners alone chords across the flattened ground and leaves bare earth in the ` +
    `middle of the crossing`);

  //⚠ THE MOUTH COLUMNS ARE ONE IDENTITY, AND NOW THERE IS ONLY ONE OF IT. PathJunction used to
  //carry its own list of fractions (`MOUTH_FRACS`) which this test pinned against
  //_crossSection — a pin that held for a RECESSED road and said nothing at all about a raised
  //one, whose profile also carries two kerb columns the cap never reproduced. mouthColumnsFor
  //READS the profile now, so the two cannot disagree; what is left to check is that it reads it
  //correctly, in both shapes.
  {
    for(const off of [-0.08, 0.14]){
      const sv = { params: { widthM: 8, surfaceOffsetM: off } };
      const xs = RMB.crossSectionForTest(sv, { widthM: 8 }, 0);
      const cols = PJ.mouthColumnsFor(sv, { halfW: 4 });
      //Everything but the two buried SKIRT columns — the cap hangs its own skirt off its rim,
      //and two buried lips in the same place fight for the same pixels.
      const want = xs.lat.slice(1, -1);
      assert(cols.length === want.length &&
             cols.every((c, i) => Math.abs(c.lat - want[i]) < 1e-9 &&
                                  Math.abs(c.drop - xs.drop[i + 1]) < 1e-9),
        `the mouth's columns ARE the ribbon's profile at surfaceOffsetM ${off} ` +
        `(${cols.length} columns: [${cols.map(c => c.lat).join(', ')}])`);
    }
    //And the raised profile really does carry more than the recessed one, or the case above is
    //testing nothing: a kerbed road's mouth is 7 columns, not 5.
    const flatCols = PJ.mouthColumnsFor({ params: { widthM: 8, surfaceOffsetM: -0.08 } }, { halfW: 4 });
    const kerbCols = PJ.mouthColumnsFor({ params: { widthM: 8, surfaceOffsetM: 0.14 } }, { halfW: 4 });
    assert(kerbCols.length === flatCols.length + 2 &&
           kerbCols.some(c => c.drop > 0.1),
      `(control: a RAISED road's mouth carries its two kerb columns too — ${kerbCols.length} ` +
      `against ${flatCols.length} — which is what the old constant could never express)`);
  }
  assert(bandTris === openSides * 2,
    `the skirt covers the open sides only, not the arms' mouths (${bandTris / 2} of ${nOut} segments)`);

  //THE CAP STANDS ON THE FLAT. Every vertex — corners, arc fill and all — inside footprintM,
  //which is exactly the ground rasterizeCarve levels. This is the invariant that keeps the
  //cap out of the terrain, and it is one line because build() and capOutline share the number.
  //Tolerance is float32's, not the algorithm's: positions live in a Float32Array at world
  //coordinates, where one ulp is already ~1e-5 m.
  const F32 = 1e-3;
  let outside = 0, far = 0;
  for(let i = 1; i < L.nSurfV; i++){
    const d = Math.hypot(A.pos[i * 3] - js[0].x, A.pos[i * 3 + 2] - js[0].z);
    if(d > js[0].footprintM + F32){ outside++; far = Math.max(far, d); }
  }
  assert(outside === 0,
    `every cap vertex stands inside the flattened footprint (${outside} outside, worst ` +
    `${far.toFixed(2)} m vs ${js[0].footprintM.toFixed(2)} m) — a vertex beyond it is standing ` +
    `in the feather band, where the ground is still climbing back to grade`);

  //── it rides the REAL ground when there is one ──
  //This is what stops the cap sinking under the roads: the ribbons ride groundAt, so the cap
  //must too. Fed a sampler that says "the ground is 40 m up", every cap vertex follows.
  const HIGH = 40;
  const B2 = RMB.capArraysForTest(js[0], outline, Object.assign({}, opts, { groundAt: () => HIGH }));
  for(let i = 0; i < L.nSurfV; i++){
    assert(approx(B2.pos[i * 3 + 1], HIGH + LIFT, 1e-4),
      'every cap vertex sits on the live carved ground, exactly as the ribbons do');
  }
  //And with NO sampler it falls back to the solve — the compiled-build path.
  assert(approx(A.pos[1], js[0].y + (-0.08) + LIFT, 1e-4),
    'with no sampler it reconstructs from the solve, the identity _baseSampler uses');

  //── UVs continue the dominant arm ──
  //Two points that differ only ALONG the dominant road must differ only in V, by exactly the
  //distance over the tiling. That is what makes its courses run through the junction unbroken.
  const uvOf = (i) => [A.uv[i * 2], A.uv[i * 2 + 1]];
  let alongOk = true, acrossOk = true, checkedUV = 0;
  //EVERY surface vertex — rim and interior lattice alike. There is no hub any more, and there is
  //no ring structure to walk: the cap is a triangulated polygon, so the UV rule has to hold
  //pointwise or not at all.
  for(let i = 0; i < L.nSurfV; i++){
    const p = vx(i), uv = uvOf(i);
    const dx = p[0] - wf.x, dz = p[2] - wf.z;
    const wantU = (dx * wf.rightX + dz * wf.rightZ) / TIL;
    const wantV = (widest.s + dx * wf.tanX + dz * wf.tanZ) / TIL;
    if(Math.abs(uv[0] - wantU) > 1e-5) acrossOk = false;
    if(Math.abs(uv[1] - wantV) > 1e-5) alongOk = false;
    checkedUV++;
  }
  assert(checkedUV > 10 && acrossOk && alongOk,
    `cap UVs are the dominant arm's own (lateral, arc-length) frame at all ${checkedUV} surface ` +
    `vertices — so that road's pattern runs straight through the junction instead of the cap ` +
    `sitting in its own orientation`);
  //And they are CONTINUOUS with the ribbon, not merely parallel to it: a point on the dominant
  //arm's centreline at the trim carries that arm's own arc position as its V.
  {
    let best = null, bd = Infinity;
    for(let i = 0; i < L.nSurfV; i++){
      const p = vx(i);
      const dx = p[0] - wf.x, dz = p[2] - wf.z;
      const lat = Math.abs(dx * wf.rightX + dz * wf.rightZ);
      const along = Math.abs(dx * wf.tanX + dz * wf.tanZ);
      if(lat + along < bd){ bd = lat + along; best = i; }
    }
    const v = uvOf(best)[1];
    assert(Math.abs(v - widest.s / TIL) < 2e-3,
      `and the vertex on the dominant arm's centreline at its trim carries that arm's own arc ` +
      `position as V (${v.toFixed(4)} vs ${(widest.s / TIL).toFixed(4)})`);
  }

  assert(RMB.capArraysForTest(js[0], outline.slice(0, 2), opts) === null,
    'fewer than three boundary points builds nothing rather than a degenerate cap');
}

console.log('--- cap rim and ribbon end land on the SAME vertices ---');
{
  //"The edges are close, but the vertices aren't matching." They were close because both sit
  //at the same XZ; they missed because they asked DIFFERENT questions about height. A ribbon
  //lays each row flat at its CENTERLINE height — one ground sample for the whole
  //cross-section — while the cap sampled the ground under each rim corner, half a road-width
  //off to the side. On level ground identical; on any cross-slope, a step.
  const RMB = loadMeshBuilder();
  //Ground that falls away ACROSS the trunk, which is the case that separates the two.
  const cross = (x, _z) => -0.25 * x;
  const trunkPts = [{ x: 100, y: 0, z: 40 }, { x: 100, y: 0, z: 140 }, { x: 100, y: 0, z: 240 }];
  const trunk = { pathId: 'trunk', points: trunkPts, params: { widthM: 8 }, joins: null,
                  solve: PS.solve({ points: trunkPts, curve: 'line', sampleHeight: cross,
                                    params: { widthM: 8, featherM: 2 } }) };
  const atS = sAt(trunk.solve, 100, 140);
  const bPts = [{ x: 100, y: 0, z: 140 }, { x: 170, y: 0, z: 140 }];
  const branch = { pathId: 'branch', points: bPts, params: { widthM: 5 },
                   joins: [{ node: 0, toPath: 'trunk', atS }],
                   solve: PS.solve({ points: bPts, curve: 'line', sampleHeight: cross,
                                     params: { widthM: 5, featherM: 2 } }) };
  const routes = [trunk, branch];
  const js = PJ.build(routes);
  const solves = { trunk: trunk.solve, branch: branch.solve };
  const outline = PJ.capOutline(js[0], solves);
  const widest = js[0].arms.reduce((a, b) => b.halfW > a.halfW ? b : a);
  const wf = PS.frameAt(solves[widest.pathId], widest.s);

  //A stand-in for the carved terrain. Any function of (x,z) will do — what matters is that
  //cap and ribbon consult it at the SAME points.
  const groundAt = (x, z) => cross(x, z) + 0.02 * z;
  const LIFT = 0;
  const A = RMB.capArraysForTest(js[0], outline, {
    groundAt: groundAt, lift: LIFT, surfaceOffsetM: -0.08, sinkM: 0.04, tilingM: 8, uvRot: 0,
    frame: { x: wf.x, z: wf.z, s: widest.s, rightX: wf.rightX, rightZ: wf.rightZ,
             tanX: wf.tanX, tanZ: wf.tanZ }
  });

  //Now build each arm's ribbon and find its trimmed end row, then compare vertex for vertex.
  //Driven exactly as sync() drives it: the world sampler goes in too, so the rows that sit on a
  //junction's edge follow the junction's surface across the road instead of being laid flat.
  let worst = 0, checked = 0;
  for(const r of routes){
    const trims = PJ.trims(r.pathId, js);
    const geo = RMB.buildStripForTest(r.solve, r.params, 8, (at) => {
      const f = PS.frameAt(r.solve, at);
      return groundAt(f.x, f.z);            //exactly what _baseSampler does with a live sampler
    }, LIFT, trims, groundAt);
    const pos = geo.attributes.position.array;
    //Every cap rim vertex belonging to this arm must coincide with a ribbon vertex.
    for(let i = 0; i < outline.length; i++){
      if(outline[i].pathId !== r.pathId) continue;
      //The rim is the outline's own vertices, first in the buffer — read off the arrays.
      const rb = capLayout(A).rimBase;
      const cx = A.pos[(rb + i) * 3], cy = A.pos[(rb + i) * 3 + 1], cz = A.pos[(rb + i) * 3 + 2];
      let best = Infinity;
      for(let v = 0; v < pos.length; v += 3){
        const d = Math.hypot(pos[v] - cx, pos[v + 1] - cy, pos[v + 2] - cz);
        if(d < best) best = d;
      }
      worst = Math.max(worst, best); checked++;
    }
  }
  assert(checked >= 4, `compared every cap rim vertex against its own ribbon (${checked})`);
  assert(worst < 1e-4,
    `cap rim and ribbon end share vertices to ${worst.toExponential(1)} m across a 25% cross-slope`);

  //And prove the check bites: laid FLAT across, as every non-junction row rightly is, the
  //ribbon's edge row no longer meets the cap — because the junction's surface is warped to
  //greet each arm and is not flat across any of them.
  let flatWorst = 0;
  for(const r of routes){
    const trims = PJ.trims(r.pathId, js);
    const geo = RMB.buildStripForTest(r.solve, r.params, 8, (at) => {
      const f = PS.frameAt(r.solve, at);
      return groundAt(f.x, f.z);
    }, LIFT, trims);                       //no world sampler → flat rows, the old behaviour
    const pos = geo.attributes.position.array;
    const rb = capLayout(A).rimBase;
    for(let i = 0; i < outline.length; i++){
      if(outline[i].pathId !== r.pathId) continue;
      const cx = A.pos[(rb + i) * 3], cy = A.pos[(rb + i) * 3 + 1], cz = A.pos[(rb + i) * 3 + 2];
      let best = Infinity;
      for(let v = 0; v < pos.length; v += 3){
        best = Math.min(best, Math.hypot(pos[v] - cx, pos[v + 1] - cy, pos[v + 2] - cz));
      }
      flatWorst = Math.max(flatWorst, best);
    }
  }
  assert(flatWorst > 0.05,
    `(control: laid flat across, the edge row misses the cap by up to ${flatWorst.toFixed(3)} m — ` +
    `so the per-column edge rows are load-bearing, not decoration)`);
}

console.log('--- the ribbons STOP at the junction, they do not run under it ---');
{
  //Masking the paint and the carve is not enough on its own. The strip MESH has to be trimmed
  //too, or the two roads still cross each other underneath the cap — coplanar, both carrying
  //the same polygonOffset, each skirt slicing through the other. That was the whole original
  //complaint with a lid laid on top of it.
  const RMB = loadMeshBuilder();
  const { routes } = tee();
  const js = PJ.build(routes);
  const trunk = routes[0];
  const trims = PJ.trims('trunk', js);
  //ONE interval per junction, spanning both ways: the trunk passes through, so the junction
  //swallows a stretch of it either side of the crossing — and the two sides may be different
  //lengths, which a centre-and-radius could not express.
  assert(trims.length === 1, `the trunk is swallowed over one interval (got ${trims.length})`);
  assert(trims[0].s1 > trims[0].s0,
    `spanning ${trims[0].s0.toFixed(1)}…${trims[0].s1.toFixed(1)} m of its length`);

  const geo = RMB.crossSectionForTest && (function(){
    return { full: buildStrip(null), trimmed: buildStrip(trims) };
    function buildStrip(d){
      return RMB.buildStripForTest(trunk.solve, { widthM: 8 }, 8, () => 0, 0, d);
    }
  })();
  assert(!!geo.full && !!geo.trimmed, 'the strip builds either way');

  const triCount = (g) => g.index.array.length / 3;
  assert(triCount(geo.trimmed) < triCount(geo.full),
    `trimming really removes geometry (${triCount(geo.trimmed)} triangles vs ${triCount(geo.full)})`);

  //THE PROPERTY: no triangle of the trimmed strip has its centre inside a junction disc.
  const pos = geo.trimmed.attributes.position.array, idx = geo.trimmed.index.array;
  const sv = trunk.solve;
  //Nearest arc position to a world point, for checking where a triangle actually sits.
  const sNear = (x, z) => {
    let b = 0, bd = Infinity;
    for(let i = 0; i < sv.n; i++){
      const dd = (sv.x[i] - x) ** 2 + (sv.z[i] - z) ** 2;
      if(dd < bd){ bd = dd; b = i; }
    }
    return sv.s[b];
  };
  let inside = 0;
  for(let t = 0; t < idx.length; t += 3){
    let cx = 0, cz = 0;
    for(let k = 0; k < 3; k++){ cx += pos[idx[t + k] * 3]; cz += pos[idx[t + k] * 3 + 2]; }
    cx /= 3; cz /= 3;
    const s = sNear(cx, cz);
    for(const d of trims) if(s > d.s0 + 1.0 && s < d.s1 - 1.0) inside++;
  }
  assert(inside === 0,
    `no trimmed-strip triangle sits inside the junction (${inside} did) — a ribbon running ` +
    `under the cap is two coplanar road surfaces fighting for the same pixels`);

  //And the untrimmed one DOES, so the check above is measuring something real.
  const fpos = geo.full.attributes.position.array, fidx = geo.full.index.array;
  let fullInside = 0;
  for(let t = 0; t < fidx.length; t += 3){
    let cx = 0, cz = 0;
    for(let k = 0; k < 3; k++){ cx += fpos[fidx[t + k] * 3]; cz += fpos[fidx[t + k] * 3 + 2]; }
    cx /= 3; cz /= 3;
    const s = sNear(cx, cz);
    for(const d of trims) if(s > d.s0 + 1.0 && s < d.s1 - 1.0) fullInside++;
  }
  assert(fullInside > 0, `(control: untrimmed, ${fullInside} triangles do sit inside it)`);

  //The trim lands ON the rim, not at whichever row happened to fall nearest — otherwise road
  //and cap are separated by up to a whole 2 m row step.
  //
  //Measured against the rim's actual FRAME, not by projecting vertices back onto the nearest
  //solve sample: the solve is sampled every ~2 m, so that projection can only ever report
  //multiples of the sample spacing and could never see a row at 105 m however right it was.
  const rim = trims[0].s1;
  const rimF = PS.frameAt(sv, rim);
  const cols = 7;                               //a sunken route's cross-section; centre is col 3
  let best = Infinity;
  for(let row = 0; row * cols * 3 < pos.length; row++){
    const i = (row * cols + 3) * 3;
    best = Math.min(best, Math.hypot(pos[i] - rimF.x, pos[i + 2] - rimF.z));
  }
  assert(best < 1e-3,
    `a strip row lands exactly on the junction's edge (centre vertex within ${best.toExponential(1)} m ` +
    `of frameAt(${rim.toFixed(2)})) — so the road meets the cap instead of stopping a row short of it`);
}

console.log('--- the build gets the same junctions the editor drew ---');
{
  //A compiled build ships the RESOLVED junctions beside each route's packed solve, and caps
  //them against solves that have been through packSolve/unpackSolve. So the whole list has to
  //survive JSON, and capOutline has to give the same answer against an unpacked solve as
  //against the live one — otherwise a road looks right in the editor and splits in the build.
  const { routes } = tee();
  const live = PJ.build(routes);
  const liveSolves = {}; routes.forEach(r => liveSolves[r.pathId] = r.solve);
  const liveCap = PJ.capOutline(live[0], liveSolves);

  const shipped = JSON.parse(JSON.stringify(live));
  const shippedSolves = {};
  routes.forEach(r => { shippedSolves[r.pathId] = PS.unpackSolve(JSON.parse(JSON.stringify(PS.packSolve(r.solve)))); });
  const shippedCap = PJ.capOutline(shipped[0], shippedSolves);

  assert(shippedCap && shippedCap.length === liveCap.length,
    `the shipped junction caps with the same vertex count (${shippedCap && shippedCap.length} vs ${liveCap.length})`);
  let worst = 0;
  for(let i = 0; i < liveCap.length; i++){
    worst = Math.max(worst, Math.hypot(shippedCap[i].x - liveCap[i].x, shippedCap[i].z - liveCap[i].z),
                     Math.abs(shippedCap[i].y - liveCap[i].y));
  }
  assert(worst < 5e-3,
    `and in the same places, to packSolve's millimetre rounding (worst ${worst.toFixed(6)} m) — ` +
    `the build draws the junction the editor drew`);
  assert(approx(shipped[0].y, live[0].y, 1e-9) && approx(shipped[0].radiusM, live[0].radiusM, 1e-9),
    'the agreed height and disc radius survive the trip intact');
}

console.log('--- a shallow merge caps flat, instead of folding through itself ---');
{
  //THE HOLE AT EVERY Y-MERGE. A corner sits atan(halfW/radiusM) off its arm's bearing. Once the
  //miter is CAPPED — MITER_CAP is 6 half-widths, so any merge under ~19 degrees — that angle
  //exceeds half the angle between the arms, and two adjacent arms' corners land OUT OF ORDER.
  //Sorting raw corners by bearing then produced a self-intersecting polygon: the hub fan and
  //the ring bands folded back through themselves, and the junction rendered as a dark hole with
  //slivers around it. Sorting ARMS and keeping each arm's pair together makes the ring monotone
  //in bearing — star-shaped about the centre — which a hub fan cannot fold.
  const RMB = loadMeshBuilder();
  const mkA = (id, pts, w) => ({
    pathId: id, points: pts, params: { widthM: w }, joins: null,
    solve: PS.solve({ points: pts, curve: 'line', sampleHeight: ground, params: { widthM: w, featherM: 2 } })
  });
  for(const [label, tip] of [['a right angle', { x: 40, y: 0, z: 150 }],
                             ['a 45 degree merge', { x: 200, y: 0, z: 250 }],
                             ['a 17 degree merge', { x: 130, y: 0, z: 250 }],
                             ['a 1 degree merge (miter capped)', { x: 104, y: 0, z: 250 }]]){
    const A = mkA('A', [{ x: 100, y: 0, z: 50 }, { x: 100, y: 0, z: 250 }], 6);
    const B = mkA('B', [{ x: 100, y: 0, z: 150 }, tip], 6);
    const js = PJ.build([A, B]);
    const j = js.find(q => approx(q.z, 150, 3));
    assert(!!j, `${label}: the merge resolves a junction`);
    const outline = PJ.capOutline(j, { A: A.solve, B: B.solve });
    assert(!!outline, `${label}: and a cap outline`);

    //STAR-SHAPED: walking the ring, the bearing about the centre increases every step but one
    //(the wrap). More than one descent is a self-intersection.
    let descents = 0;
    for(let i = 0; i < outline.length; i++){
      const b0 = Math.atan2(outline[i].z - j.z, outline[i].x - j.x);
      const b1 = Math.atan2(outline[(i + 1) % outline.length].z - j.z,
                            outline[(i + 1) % outline.length].x - j.x);
      if(b1 - b0 < 0) descents++;
    }
    assert(descents === 1,
      `${label}: the cap boundary is star-shaped about the centre (${descents} bearing descents ` +
      `in ${outline.length} points) — two or more means adjacent arms' corners interleaved and ` +
      `the fan folds through itself`);

    //No duplicated vertices either: a fused corner belongs to two mouths, and emitting it once
    //per mouth turned every overlap into a fan of slivers.
    let dupes = 0;
    for(let i = 0; i < outline.length; i++){
      const n = outline[(i + 1) % outline.length];
      if(Math.hypot(outline[i].x - n.x, outline[i].z - n.z) < 1e-6) dupes++;
    }
    assert(dupes === 0, `${label}: no duplicated boundary vertex (${dupes})`);

    //And the geometry that comes out of it is all facing the sky.
    const wf = PS.frameAt(A.solve, j.arms[0].s);
    const arrays = RMB.capArraysForTest(j, outline, {
      groundAt: () => 0, lift: 0, tilingM: 8,
      frame: { x: wf.x, z: wf.z, s: j.arms[0].s, rightX: wf.rightX, rightZ: wf.rightZ,
               tanX: wf.tanX, tanZ: wf.tanZ }
    });
    const surfTris = capLayout(arrays).surfTris;
    let down = 0, degen = 0;
    for(let t = 0; t < surfTris * 3; t += 3){
      const g = (k) => [arrays.pos[arrays.idx[t + k] * 3], arrays.pos[arrays.idx[t + k] * 3 + 1],
                        arrays.pos[arrays.idx[t + k] * 3 + 2]];
      const p0 = g(0), p1 = g(1), p2 = g(2);
      const ny = (p1[2] - p0[2]) * (p2[0] - p0[0]) - (p1[0] - p0[0]) * (p2[2] - p0[2]);
      if(Math.abs(ny) < 1e-9) degen++; else if(ny < 0) down++;
    }
    assert(down === 0 && degen === 0,
      `${label}: every cap triangle faces up and none is degenerate (${down} down, ${degen} degenerate)`);
  }
}

console.log('--- the cap stands on the ground the carve actually leaves ---');
{
  //THE IDENTITY THAT WAS MISSING, and the one Dante's screenshot was showing: the cap rides
  //groundAt, and groundAt is whatever the carves left behind. Nothing checked those two against
  //each other — the cap tests fed it a synthetic sampler, and the carve tests only asked what
  //the carve wrote. So the cap could stand a metre under real terrain while both passed.
  //
  //Here the ground is CARVED for real (every arm's rasterizeCarve with its junction mask, plus
  //the junction's own disc) and the cap is built on the result. On a grade this fails hard the
  //moment the flattened disc stops covering the whole cap: an arm's corner stands half a road
  //width off the centerline, out where the ground is still climbing back to grade, while its
  //height comes from the centerline — buried by roughly 0.35 x grade x radiusM of hillside.
  const RMB = loadMeshBuilder();
  const GRADE = 0.08, OFF = -0.08, LIFT = 0;
  const base = (x, z) => GRADE * z + 0.03 * x;
  const P = { widthM: 8, featherM: 2, shoulderM: 2, surfaceOffsetM: OFF };
  const trunkPts = [{ x: 100, y: 0, z: 60 }, { x: 100, y: 0, z: 160 }, { x: 100, y: 0, z: 260 }];
  const trunk = { pathId: 'trunk', points: trunkPts, params: P, joins: null,
                  solve: PS.solve({ points: trunkPts, curve: 'line', sampleHeight: base, params: P }) };
  const bP = { widthM: 5, featherM: 2, shoulderM: 2, surfaceOffsetM: OFF };
  const bPts = [{ x: 100, y: 0, z: 160 }, { x: 175, y: 0, z: 160 }, { x: 250, y: 0, z: 160 }];
  const branch = { pathId: 'branch', points: bPts, params: bP,
                   joins: [{ node: 0, toPath: 'trunk', atS: sAt(trunk.solve, 100, 160) }],
                   solve: PS.solve({ points: bPts, curve: 'line', sampleHeight: base, params: bP }) };
  const routes = [trunk, branch];
  const js = PJ.build(routes);
  const j = js[0];
  const solves = { trunk: trunk.solve, branch: branch.solve };

  //Every carve the terrain would carry, laid down exactly as the editor files them.
  const grids = routes.map(r => PS.rasterizeCarve(r.solve, {
    sampleHeight: base, gridSpacing: 0.5, mask: PJ.mask(r.pathId, js)
  }));
  grids.push(PJ.rasterizeCarve(j, { sampleHeight: base, gridSpacing: 0.5, surfaceOffsetM: OFF }));
  const sample = (g, x, z) => {
    if(x < g.originX || x > g.originX + g.spanX || z < g.originZ || z > g.originZ + g.spanZ) return 0;
    const fx = (x - g.originX) / g.spanX * g.w - 0.5, fz = (z - g.originZ) / g.spanZ * g.h - 0.5;
    const x0 = Math.max(0, Math.min(g.w - 1, Math.floor(fx))), z0 = Math.max(0, Math.min(g.h - 1, Math.floor(fz)));
    const x1 = Math.min(g.w - 1, x0 + 1), z1 = Math.min(g.h - 1, z0 + 1);
    const tx = Math.max(0, Math.min(1, fx - x0)), tz = Math.max(0, Math.min(1, fz - z0));
    return g.delta[z0 * g.w + x0] * (1 - tx) * (1 - tz) + g.delta[z0 * g.w + x1] * tx * (1 - tz) +
           g.delta[z1 * g.w + x0] * (1 - tx) * tz + g.delta[z1 * g.w + x1] * tx * tz;
  };
  const carved = (x, z) => grids.reduce((acc, g) => acc + sample(g, x, z), base(x, z));

  //Sanity: the junction really is benched into the hill, or this proves nothing.
  const relief = base(j.x, j.z) - carved(j.x, j.z);
  //Measured along the TRUNK, which is the direction the grade runs and the direction the
  //junction reaches furthest — the region is not round, so a probe has to pick its axis.
  const span = j.radiusM * 0.8;
  assert(Math.abs(base(j.x, j.z + span) - base(j.x, j.z - span)) > 0.3,
    `setup: the junction sits on a real grade (${(base(j.x, j.z + span) - base(j.x, j.z - span)).toFixed(2)} m across it)`);

  //⚠ THE CARVE DOES NOT LEVEL IT, AND MUST NOT. A junction agrees on a SURFACE, not a height.
  //Levelling deletes the road's descent across the crossing — a 15% road through a 6 m junction
  //loses 0.9 m of it — leaving a flat plateau with a ramp at each end, which is the jump you
  //see where a road meets a crossing on a hill. What the carve owes us is that the ground
  //MATCHES the surface PathJunction says it built, whatever that surface is tilted like.
  let worstSurf = 0;
  for(let a = 0; a < Math.PI * 2; a += Math.PI / 12){
    for(let d = 0; d <= j.radiusM * 0.85; d += 0.5){
      const x = j.x + Math.cos(a) * d, z = j.z + Math.sin(a) * d;
      worstSurf = Math.max(worstSurf, Math.abs(carved(x, z) - (PJ.heightAt(j, x, z) + OFF)));
    }
  }
  assert(worstSurf < 0.02,
    `the carved ground IS the junction's own surface, to ${worstSurf.toFixed(3)} m, everywhere ` +
    `inside it (from ${relief.toFixed(2)} m of relief)`);
  //And that surface really is tilted — it carries the roads' grade through instead of levelling.
  const tilt = PJ.heightAt(j, j.x, j.z + span) - PJ.heightAt(j, j.x, j.z - span);
  assert(Math.abs(tilt) > 0.25,
    `and it is GRADED, not level (${tilt.toFixed(2)} m across it) — a level junction puts a ` +
    `plateau and two ramps in the middle of a hill`);

  const outline = PJ.capOutline(j, solves);
  const widest = j.arms.reduce((a, b) => b.halfW > a.halfW ? b : a);
  const wf = PS.frameAt(solves[widest.pathId], widest.s);
  const A = RMB.capArraysForTest(j, outline, {
    groundAt: carved, lift: LIFT, surfaceOffsetM: OFF, sinkM: 0, tilingM: 8, uvRot: 0,
    frame: { x: wf.x, z: wf.z, s: widest.s, rightX: wf.rightX, rightZ: wf.rightZ,
             tanX: wf.tanX, tanZ: wf.tanZ }
  });
  //Surface vertices only — the skirt ring is DELIBERATELY buried below the rim, so counting it
  //here reports the burial we asked for as if it were a fault.
  const nSurf = capLayout(A).nSurfV;
  let worst = 0, buriedAt = null;
  for(let i = 0; i < nSurf; i++){
    const x = A.pos[i * 3], y = A.pos[i * 3 + 1], z = A.pos[i * 3 + 2];
    const under = carved(x, z) - y;                  //positive = terrain over the cap
    if(under > worst){ worst = under; buriedAt = Math.hypot(x - j.x, z - j.z); }
  }
  assert(worst <= 1e-3,
    `no cap vertex is under the carved ground (worst ${worst.toFixed(3)} m` +
    (buriedAt != null ? `, ${buriedAt.toFixed(2)} m from the centre` : '') +
    `) — this is the whole complaint: the mesh sinking below the terrain the roads either ` +
    `side are cut into`);

  //AND THE CHECK BITES. Flatten only out to radiusM — what the carve used to do — and the cap's
  //corners, which stand at hypot(radiusM, halfW), are left in the feather band where the ground
  //is still climbing back to grade. Same cap, same routes, same everything else.
  const narrow = Object.assign({}, j, { footprintM: j.radiusM });
  const nGrids = routes.map(r => PS.rasterizeCarve(r.solve, {
    sampleHeight: base, gridSpacing: 0.5, mask: PJ.mask(r.pathId, [narrow])
  }));
  nGrids.push(PJ.rasterizeCarve(narrow, { sampleHeight: base, gridSpacing: 0.5, surfaceOffsetM: OFF }));
  const nCarved = (x, z) => nGrids.reduce((acc, g) => acc + sample(g, x, z), base(x, z));
  const nA = RMB.capArraysForTest(narrow, PJ.capOutline(narrow, solves), {
    groundAt: nCarved, lift: LIFT, surfaceOffsetM: OFF, sinkM: 0, tilingM: 8, uvRot: 0,
    frame: { x: wf.x, z: wf.z, s: widest.s, rightX: wf.rightX, rightZ: wf.rightZ,
             tanX: wf.tanX, tanZ: wf.tanZ }
  });
  let nWorst = 0;
  for(let i = 0; i < nA.pos.length / 3; i++){
    const under = nCarved(nA.pos[i * 3], nA.pos[i * 3 + 2]) - nA.pos[i * 3 + 1];
    if(under > nWorst) nWorst = under;
  }
  assert(nWorst > 0.1,
    `(control: carving only out to radiusM buries the cap by ${nWorst.toFixed(3)} m — so the ` +
    `check above is measuring something real, and the footprint is what fixes it)`);
}

console.log('--- and the junction PAINTS the ground it owns ---');
{
  //"Why don't we paint the texture underneath at those intersections?" Because the disc was
  //masked out of every arm's ribbon coverage and painted by nobody: the mask was doing the
  //CARVE's job (cut this ground exactly once) to the paint, which never needed it — coverage is
  //max-combined, not summed. So the roads paint straight through, and the disc paints itself.
  const { routes } = tee();
  routes.forEach(r => { r.params.materialId = 'cobble'; });
  const js = PJ.build(routes);
  const j = js[0];
  assert(j.materialId === 'cobble',
    'the junction knows which material to paint with — the widest arm\'s, the same road whose ' +
    'surface the cap wears');

  const paint = PJ.paintSampler(js);
  assert(paint, 'and hands out a coverage sampler for it');
  assert(paint(j.x, j.z) === 1, 'full coverage at the junction centre');
  assert(paint(j.x + j.radiusM * 0.9, j.z) === 1, '...all the way out across the region');
  const edge = paint(j.x + j.radiusM + j.paintBlendM * 0.5, j.z);
  assert(edge > 0 && edge < 1, `feathering out over the dominant road's own blend (${edge.toFixed(3)})`);
  assert(paint(j.x + j.footprintM + j.paintBlendM + 1, j.z) === 0, 'and nothing beyond it');

  //A FILLET — inside the disc, but in the gap BETWEEN two arms, where no ribbon reaches. This
  //is the ground that showed as grass in the middle of the crossing.
  const bearings = j.arms.map(a => Math.atan2(a.dirZ, a.dirX)).sort((p, q) => p - q);
  const gapAng = (bearings[0] + bearings[1]) / 2;
  const fx = j.x + Math.cos(gapAng) * j.radiusM * 0.7;
  const fz = j.z + Math.sin(gapAng) * j.radiusM * 0.7;
  assert(paint(fx, fz) === 1, 'including the fillets between the arms, where no ribbon reaches');

  //The ribbons are NOT masked any more: a road paints through the junction it meets.
  const through = PS.ribbonSampler(routes[0].solve, 8, 2);
  assert(through(j.x, j.z) === 1,
    'and the roads themselves paint straight through — masking their coverage here is what left ' +
    'a hole in the road texture with grass showing through it');

  assert(PJ.paintSampler([]) === null && PJ.paintSampler(null) === null,
    'no junctions, no sampler, no throw');
  const bb = paint.aabb;
  assert(bb && bb.minX < j.x && bb.maxX > j.x,
    'the sampler carries an .aabb, like a ribbon sampler, so the compositor can reject tiles cheaply');
}

console.log('--- a junction does not reach out and swallow the road next door ---');
{
  //DANTE'S COMPLAINT, ROUND 10: "the circles get a bit janky, they end up overlapping other
  //paths at some point." They did, and it was structural. A shallow merge's radius was the
  //MITER length — 18 m for a 6 m road at 17° — and a circle of that radius does not care that
  //the ground 18 m to the SIDE belongs to a completely different road. It flattened it, paved
  //it, and trimmed that road's ribbon out from under its own cap.
  //
  //The region only ever covers ground the incident roads share, so it cannot reach sideways
  //into anything.
  const mkA = (id, pts, w) => ({
    pathId: id, points: pts, params: { widthM: w }, joins: null,
    solve: PS.solve({ points: pts, curve: 'line', sampleHeight: ground, params: { widthM: w, featherM: 2 } })
  });
  //A and B merge at ~17°, which is the case that used to demand an 18 m radius.
  const A = mkA('A', [{ x: 100, y: 0, z: 50 }, { x: 100, y: 0, z: 250 }], 6);
  const B = mkA('B', [{ x: 100, y: 0, z: 150 }, { x: 130, y: 0, z: 250 }], 6);
  //C is an unrelated road running past 12 m to the west — well inside the old 18 m radius and
  //well outside anything A and B share.
  const C = mkA('C', [{ x: 88, y: 0, z: 60 }, { x: 88, y: 0, z: 240 }], 6);
  const js = PJ.build([A, B, C]);
  const j = js.find(q => Math.abs(q.z - 150) < 8 && Math.abs(q.x - 100) < 8);
  assert(!!j, 'setup: A and B still resolve a junction');

  assert(j.footprintM > 12,
    `setup: the junction is long enough to have reached C as a circle (${j.footprintM.toFixed(1)} m ` +
    `vs C at 12 m) — otherwise this proves nothing`);

  //Walk C's centerline past the junction: none of it may be inside.
  let swallowed = 0, worst = Infinity;
  for(let z = 60; z <= 240; z += 0.5){
    const over = PJ.outsideBy(j, 88, z);
    if(over <= 0) swallowed++;
    worst = Math.min(worst, over);
  }
  assert(swallowed === 0,
    `the junction does not cover ANY of the road 12 m away (${swallowed} points inside; nearest ` +
    `approach ${worst.toFixed(2)} m outside) — as a circle of radius ${j.footprintM.toFixed(1)} m ` +
    `it swallowed a 12 m stretch of it`);

  //And C keeps its ribbon: nothing trims a road that merely passes nearby.
  const cTrims = PJ.trims('C', js);
  assert(cTrims.length === 0, `and C is not trimmed by it at all (${cTrims.length} intervals)`);

  //The control: a circle of the same extent DOES swallow it, which is what was on screen.
  let circleAte = 0;
  for(let z = 60; z <= 240; z += 0.5){
    if(Math.hypot(88 - j.x, z - j.z) <= j.footprintM) circleAte++;
  }
  assert(circleAte > 20,
    `(control: a disc of the same reach covers ${circleAte} points of C — this is the bug, measured)`);
}

console.log('--- a road that stops short still meets the one it was aiming at ---');
{
  //"Make the path bend so that the lines intercept." A road drawn to within a stride of another
  //resolves a junction, but the two centrelines never touch — and the junction used to be
  //centred on the DANGLING END, which sits outside the other road's corridor. So the two roads
  //shared no ground at the centre at all, the region came back empty, and it fell back to a
  //plain circle: the one case where the old shape survived, and the one that looked worst.
  //
  //Now the meeting point is ON the road being joined, and the joining road's corridor is
  //carried on to reach it.
  const mkA = (id, pts, w) => ({
    pathId: id, points: pts, params: { widthM: w }, joins: null,
    solve: PS.solve({ points: pts, curve: 'line', sampleHeight: ground, params: { widthM: w, featherM: 2 } })
  });
  const thru = mkA('thru', [{ x: 0, y: 0, z: 100 }, { x: 200, y: 0, z: 100 }], 6);
  //Stops at z = 95: two metres short of the through road's own edge, five short of its centre.
  const stub = mkA('stub', [{ x: 100, y: 0, z: 60 }, { x: 100, y: 0, z: 95 }], 6);
  const js = PJ.build([thru, stub]);
  assert(js.length === 1, `they resolve one junction (got ${js.length})`);
  const j = js[0];

  assert(approx(j.z, 100, 0.6),
    `the junction sits ON the through road's centreline (z ${j.z.toFixed(2)}, road at 100) — ` +
    `not at the loose end it was drawn to (z 95)`);
  assert(j.boundary && j.boundary.length > 8,
    'so the two corridors genuinely share ground and a region resolves');
  assert(j.footprintM > j.radiusM,
    `and it is a shape, not the circle this case used to fall back to ` +
    `(${j.radiusM.toFixed(2)}…${j.footprintM.toFixed(2)} m)`);

  //The gap the road left is covered: the cap reaches back over it to the road's actual end.
  assert(PJ.contains(j, 100, 96), 'the region covers the gap the road stopped short of');
  assert(PJ.contains(j, 100, 100), 'and the through road it was aiming at');

  //Both roads are still trimmed by it, so neither draws under the cap.
  assert(PJ.trims('thru', js).length === 1 && PJ.trims('stub', js).length === 1,
    'and both roads are trimmed where the cap takes over');
}

console.log('--- a road on a grade runs THROUGH a junction, without a step in it ---');
{
  //DANTE, ROUND 11: "there are some jumps near where the road meets the midpoint."
  //
  //A junction agreed on one HEIGHT, and carved its ground dead level at it. A road descending
  //through it therefore had its descent deleted for the width of the crossing: a level plateau
  //with a ramp at each end, in the middle of a hill. The steeper the road and the wider the
  //junction, the bigger the step — a 15% road through a 6 m junction loses 0.9 m of descent and
  //has to find it again in the couple of metres of shoulder either side.
  //
  //A junction agrees on a SURFACE now. This walks the trunk's centreline straight through and
  //asserts the carved ground descends at a steady rate the whole way: no flat, no jump.
  const GRADE = 0.13, OFF = -0.08;
  const base = (x, z) => GRADE * z;
  const P = { widthM: 8, featherM: 2, shoulderM: 2, surfaceOffsetM: OFF, maxGradePct: 40 };
  const tp = [{ x: 300, y: 0, z: 60 }, { x: 300, y: 0, z: 160 }, { x: 300, y: 0, z: 260 }];
  const trunk = { pathId: 'trunk', points: tp, params: P, joins: null,
                  solve: PS.solve({ points: tp, curve: 'line', sampleHeight: base, params: P }) };
  const bP = { widthM: 6, featherM: 2, shoulderM: 2, surfaceOffsetM: OFF, maxGradePct: 40 };
  const bp = [{ x: 300, y: 0, z: 160 }, { x: 380, y: 0, z: 160 }];
  const branch = { pathId: 'branch', points: bp, params: bP,
                   joins: [{ node: 0, toPath: 'trunk', atS: sAt(trunk.solve, 300, 160) }],
                   solve: PS.solve({ points: bp, curve: 'line', sampleHeight: base, params: bP }) };
  const routes = [trunk, branch];
  const js = PJ.build(routes);
  const j = js[0];

  const grids = routes.map(r => PS.rasterizeCarve(r.solve, {
    sampleHeight: base, gridSpacing: 0.25, mask: PJ.mask(r.pathId, js)
  }));
  grids.push(PJ.rasterizeCarve(j, { sampleHeight: base, gridSpacing: 0.25, surfaceOffsetM: OFF }));
  const sample = (g, x, z) => {
    if(x < g.originX || x > g.originX + g.spanX || z < g.originZ || z > g.originZ + g.spanZ) return 0;
    const fx = (x - g.originX) / g.spanX * g.w - 0.5, fz = (z - g.originZ) / g.spanZ * g.h - 0.5;
    const x0 = Math.max(0, Math.min(g.w - 1, Math.floor(fx))), z0 = Math.max(0, Math.min(g.h - 1, Math.floor(fz)));
    const x1 = Math.min(g.w - 1, x0 + 1), z1 = Math.min(g.h - 1, z0 + 1);
    const tx = Math.max(0, Math.min(1, fx - x0)), tz = Math.max(0, Math.min(1, fz - z0));
    return g.delta[z0 * g.w + x0] * (1 - tx) * (1 - tz) + g.delta[z0 * g.w + x1] * tx * (1 - tz) +
           g.delta[z1 * g.w + x0] * (1 - tx) * tz + g.delta[z1 * g.w + x1] * tx * tz;
  };
  const carved = (x, z) => grids.reduce((acc, g) => acc + sample(g, x, z), base(x, z));

  //Walk the trunk's centreline across the junction and a good stretch either side.
  const STEP = 0.25;
  const zs = [], ys = [];
  for(let z = j.z - 14; z <= j.z + 14; z += STEP){ zs.push(z); ys.push(carved(300, z)); }

  //No FLAT: the junction must not delete the road's descent.
  let flattest = Infinity, flatAt = null;
  for(let i = 0; i + 1 < ys.length; i++){
    if(Math.abs(zs[i] - j.z) > j.radiusM * 0.8) continue;     //only inside the junction
    const slope = (ys[i + 1] - ys[i]) / STEP;
    if(Math.abs(slope) < flattest){ flattest = Math.abs(slope); flatAt = zs[i]; }
  }
  assert(flattest > GRADE * 0.5,
    `the road keeps descending across the junction (shallowest slope inside it ` +
    `${(flattest * 100).toFixed(1)}%, road grade ${(GRADE * 100).toFixed(0)}%, at z ` +
    `${flatAt && flatAt.toFixed(1)}) — a level junction flattens this to 0% and puts a plateau here`);

  //No JUMP: the second difference stays small the whole way through, so there is no kink where
  //the junction's ground hands back to the road's own.
  let worstKink = 0, kinkAt = null;
  for(let i = 1; i + 1 < ys.length; i++){
    const kink = Math.abs((ys[i + 1] - ys[i]) - (ys[i] - ys[i - 1])) / STEP;
    if(kink > worstKink){ worstKink = kink; kinkAt = zs[i]; }
  }
  assert(worstKink < 0.06,
    `and hands back to its own profile without a kink (worst change of slope ` +
    `${(worstKink * 100).toFixed(1)}% per metre at z ${kinkAt && kinkAt.toFixed(1)})`);

  //THE CONTROL: level the junction, as it used to be, and both properties fail.
  const level = Object.assign({}, j, { gradeX: 0, gradeZ: 0,
    arms: j.arms.map(a => Object.assign({}, a, { yTrim: j.y })) });
  const lgrids = routes.map(r => PS.rasterizeCarve(r.solve, {
    sampleHeight: base, gridSpacing: 0.25, mask: PJ.mask(r.pathId, [level])
  }));
  lgrids.push(PJ.rasterizeCarve(level, { sampleHeight: base, gridSpacing: 0.25, surfaceOffsetM: OFF }));
  const lcarved = (x, z) => lgrids.reduce((acc, g) => acc + sample(g, x, z), base(x, z));
  let lFlat = Infinity;
  for(let z = j.z - j.radiusM * 0.8; z <= j.z + j.radiusM * 0.8; z += STEP){
    lFlat = Math.min(lFlat, Math.abs((lcarved(300, z + STEP) - lcarved(300, z)) / STEP));
  }
  assert(lFlat < GRADE * 0.25,
    `(control: levelled, the same junction flattens the road to ${(lFlat * 100).toFixed(1)}% — ` +
    `this is the plateau, measured)`);
}

console.log('--- a road crossing one in a deep cutting DIVES to meet it, it does not funnel ---');
{
  //DANTE, ROUND 12: "if the former path carved into the mountain we get a problem. The other
  //path doesn't carve into it... both paths [should] stay a constant depth in the intersection.
  //So the other path would dive down to meet the old one."
  //
  //Two things were wrong, and they compounded.
  //
  //1. WHOSE HEIGHT. The agreed height was a WIDTH-weighted mean, so a road benched six metres
  //   into a mountain and a road running along the surface were equal claimants and the
  //   junction landed halfway between — a height neither road was at, dragging BOTH.
  //   They are not equal: moving the first means re-cutting the mountain, moving the second
  //   means a ramp. An arm's say is now its width times the earthworks it already represents.
  //
  //2. HOW FAR IT HAD TO RAMP. PathSolve's anchor decay was a fixed 14 m whatever the
  //   correction. Three metres over fourteen is a 32% grade — the terrain caving in around the
  //   crossing, which is what the funnel in the screenshot was. The ramp is now sized from the
  //   correction and the road's own grade limit.
  const ridge = (x, z) => 30 * Math.exp(-((z - 500) ** 2) / (2 * 120 * 120));
  const PP = (w) => ({ widthM: w, featherM: 2, shoulderM: 3, surfaceOffsetM: -0.08,
                       maxGradePct: 3, maxCutM: 60 });
  const mk2 = (id, pts, w) => ({ pathId: id, points: pts, params: PP(w), joins: null,
    solve: PS.solve({ points: pts, curve: 'line', sampleHeight: ridge, params: PP(w) }) });
  //One road cuts THROUGH the ridge; the other crosses it along the crest, on the surface.
  const cut = mk2('cut', [{ x: 500, y: 0, z: 380 }, { x: 500, y: 0, z: 500 }, { x: 500, y: 0, z: 620 }], 6);
  const cross = mk2('cross', [{ x: 380, y: 0, z: 500 }, { x: 500, y: 0, z: 500 }, { x: 620, y: 0, z: 500 }], 6);
  const js = PJ.build([cut, cross]);
  const j = js[0];
  assert(!!j, 'setup: the two roads resolve a junction');

  const yCut = PS.frameAt(cut.solve, cut.solve.length / 2).y;
  const yCross = PS.frameAt(cross.solve, cross.solve.length / 2).y;
  const depth = yCross - yCut;
  assert(depth > 4,
    `setup: one road really is benched into the hill (${depth.toFixed(2)} m below the other)`);

  //① The junction adopts the CUTTING, not the average.
  const offCut = Math.abs(j.y - yCut), offCross = Math.abs(j.y - yCross);
  assert(offCut < depth * 0.15,
    `the junction takes the cutting's height (${offCut.toFixed(2)} m off it, ${offCross.toFixed(2)} m ` +
    `off the surface road) — a width-weighted mean would sit ${(depth / 2).toFixed(2)} m from each ` +
    `and drag them both`);

  //② Every arm's approach is a ramp, not a cliff.
  let steepest = 0, who = null;
  for(const a of j.arms){
    const pk = 1.5 * Math.abs(j.y - a.y) / a.anchorDecayM;
    if(pk > steepest){ steepest = pk; who = a; }
  }
  assert(steepest < 0.06,
    `and every arm reaches it on a ramp (steepest ${(steepest * 100).toFixed(1)}% on ` +
    `${who && who.pathId}, over ${who && who.anchorDecayM.toFixed(0)} m)`);

  //THE CONTROL: the old rules — halfway between, over a fixed 14 m — are a cliff.
  const oldY = (yCut + yCross) / 2;
  const oldSteep = 1.5 * Math.abs(oldY - yCross) / 14;
  assert(oldSteep > 0.25,
    `(control: a width-weighted mean over the old fixed 14 m decay demands ` +
    `${(oldSteep * 100).toFixed(0)}% — that is the funnel, measured)`);
  assert(steepest < oldSteep / 4,
    `so the approach is at least four times gentler (${(steepest * 100).toFixed(1)}% vs ` +
    `${(oldSteep * 100).toFixed(0)}%)`);

  //③ AND THE SOLVED ROADBED ACTUALLY RAMPS. The junction publishes only a height; how much
  //road the correction gets to use is PathSolve's own call, from its un-anchored profile (see
  //there for why it cannot be the junction's). So re-solve the crossing road the way the editor
  //does and measure the bed it comes back with.
  const anchors = PJ.anchorsFor('cross', js);
  assert(anchors.length === 1 && anchors[0].decayM == null,
    'the junction publishes a height and no ramp length — that is PathSolve\'s to derive');
  const resolved = PS.solve({ points: cross.points, curve: 'line', sampleHeight: ridge,
                              params: PP(6), anchors: anchors });
  assert(approx(PS.frameAt(resolved, anchors[0].s).y, j.y, 0.05),
    `the re-solved road arrives at the junction's height (${PS.frameAt(resolved, anchors[0].s).y.toFixed(2)} vs ${j.y.toFixed(2)} m)`);
  let peak = 0;
  for(let i = 1; i < resolved.n; i++){
    const ds = resolved.s[i] - resolved.s[i - 1];
    if(ds > 1e-6) peak = Math.max(peak, Math.abs(resolved.y[i] - resolved.y[i - 1]) / ds);
  }
  assert(peak < 0.10,
    `and gets there on a ramp, not a cliff (steepest ${(peak * 100).toFixed(1)}% anywhere on the ` +
    `road, limit ${PP(6).maxGradePct}%) — over a fixed 14 m decay this same drop is a 33% wall`);
}

console.log('--- and width still carries: a lane bends to the highway ---');
{
  //The earthworks weighting must not quietly rewrite the rule it generalises. An arm's say is
  //its WIDTH times the earthworks it represents, so with the cutting held fixed, widening a
  //road must still pull the junction toward it — that is "a lane joining a highway bends to the
  //highway rather than the reverse", and it has to survive the new term.
  //
  //Tested by varying only the width, which isolates it: in real terrain a road's height and its
  //depth of cut are coupled (a road disagrees about the height here BECAUSE it is ramping), so
  //comparing two different roads would not separate the two effects.
  const ridge = (x, z) => 22 * Math.exp(-((z - 500) ** 2) / (2 * 110 * 110));
  const PP = (w) => ({ widthM: w, featherM: 2, shoulderM: 3, surfaceOffsetM: -0.08, maxGradePct: 3 });
  const mk3 = (id, pts, w) => ({ pathId: id, points: pts, params: PP(w), joins: null,
    solve: PS.solve({ points: pts, curve: 'line', sampleHeight: ridge, params: PP(w) }) });
  const heightFor = (crossW) => {
    const cut = mk3('cut', [{ x: 500, y: 0, z: 380 }, { x: 500, y: 0, z: 500 }, { x: 500, y: 0, z: 620 }], 6);
    const cross = mk3('cross', [{ x: 380, y: 0, z: 500 }, { x: 500, y: 0, z: 500 }, { x: 620, y: 0, z: 500 }], crossW);
    const j = PJ.build([cut, cross])[0];
    const a = j.arms.find(q => q.pathId === 'cut'), b = j.arms.find(q => q.pathId === 'cross');
    return { y: j.y, yCut: a.y, yCross: b.y };
  };
  const lane = heightFor(3);          //a narrow lane crossing the cutting
  const road = heightFor(30);         //a very wide road crossing the same cutting
  assert(Math.abs(lane.yCut - lane.yCross) > 3,
    `setup: the two roads disagree by ${Math.abs(lane.yCut - lane.yCross).toFixed(2)} m here`);
  assert(road.y > lane.y + 0.2,
    `widening the crossing road pulls the junction toward it (${lane.y.toFixed(2)} m with a 3 m ` +
    `lane, ${road.y.toFixed(2)} m with a 30 m road, the crossing road being the higher of the ` +
    `two at ${lane.yCross.toFixed(2)} m) — width still carries`);
  assert(lane.y < (lane.yCut + lane.yCross) / 2,
    `and the narrow lane does NOT drag the cutting halfway up to meet it (${lane.y.toFixed(2)} m ` +
    `vs a plain mean of ${((lane.yCut + lane.yCross) / 2).toFixed(2)} m)`);
}

console.log('--- the settle loop reaches a fixed point, and stays there ---');
{
  //THE GAP THAT LET A LAUNCH RAMP THROUGH. Junctions settle by iteration: solve the routes,
  //resolve the junctions, publish the agreed heights back as anchors, re-solve. Everything
  //upstream was tested on ONE pass — and one pass always looks right, because the arms have not
  //yet been pulled anywhere. Nothing ever ran the loop.
  //
  //It has to converge, and the reason it can fail is subtle: anything derived from how far the
  //arms DISAGREE is measured on roadbeds that have already been anchored, so it collapses after
  //the first round, changes the profile, moves the junction height, and round three disagrees
  //with round two. The junction then walks a little further on every pass — which on screen is
  //a road bent into a ramp at the crossing, getting worse each time anything is edited.
  const hill = (x, z) => 0.30 * x + 0.10 * z;              //a steep, tilted hillside
  const PP = { widthM: 3, featherM: 2, shoulderM: 2, surfaceOffsetM: -0.08,
               maxGradePct: 8, maxCutM: 60, maxFillM: 60 };
  const defs = [
    { pathId: 'A', points: [{ x: 400, y: 0, z: 300 }, { x: 500, y: 0, z: 500 }, { x: 640, y: 0, z: 660 }] },
    { pathId: 'B', points: [{ x: 520, y: 0, z: 300 }, { x: 500, y: 0, z: 500 }, { x: 460, y: 0, z: 760 }] }
  ];
  const settle = (anchors) => defs.map(d => ({
    pathId: d.pathId, points: d.points, params: PP, joins: null,
    solve: PS.solve({ points: d.points, curve: 'curve', sampleHeight: hill, params: PP,
                      anchors: (anchors && anchors[d.pathId]) || null })
  }));

  const ys = [], drops = [];
  let anchors = null;
  for(let round = 0; round < 8; round++){
    const routes = settle(anchors);
    const js = PJ.build(routes);
    assert(js.length >= 1 || round === 0, `round ${round}: the junction still resolves`);
    const j = js[0];
    let drop = 0;
    for(const a of j.arms) drop = Math.max(drop, Math.abs(j.y - a.y));
    ys.push(j.y); drops.push(drop);
    anchors = {};
    for(const r of routes){
      const a = PJ.anchorsFor(r.pathId, js);
      if(a.length) anchors[r.pathId] = a;
    }
  }

  assert(drops[0] > 2,
    `setup: the two roads start far apart at the crossing (${drops[0].toFixed(2)} m) — otherwise ` +
    `there is nothing to settle and this proves nothing`);
  assert(drops[1] < 0.1,
    `one round brings every arm to the agreed height (${drops[1].toFixed(3)} m apart after it)`);
  for(let i = 2; i < drops.length; i++){
    assert(drops[i] < 0.1,
      `and round ${i} keeps them there (${drops[i].toFixed(3)} m) — a drop that grows again means ` +
      `the loop is chasing its own tail`);
  }

  //THE JUNCTION HEIGHT HAS TO STOP MOVING. Not merely stay bounded: each round must move it
  //less than the last, or it is walking.
  const step = (i) => Math.abs(ys[i] - ys[i - 1]);
  assert(step(2) <= step(1) + 1e-6 && step(7) <= step(2) + 1e-6,
    `and the height settles rather than walking (steps ${step(1).toFixed(4)}, ${step(2).toFixed(4)}, ` +
    `… ${step(7).toFixed(4)} m)`);
  assert(Math.abs(ys[7] - ys[1]) < 0.5,
    `landing within half a metre of where the first round put it (${ys[1].toFixed(2)} → ${ys[7].toFixed(2)} m)`);

  //THE RAMP DERIVED FROM THE ARMS' DISAGREEMENT — the thing that looks obviously right, and
  //which used to be the bug.
  //
  //⚠ THIS WAS A CONTROL AND IS NOT ONE ANY MORE. It measured 3.42 m of walk against 0.04 m,
  //because the junction only ever sees roadbeds it has already moved, so its idea of the error
  //collapsed after round one and the ramp collapsed with it. That instability needed TWO moving
  //parts, and the second one is now nailed down: _armWeight reads each road's OWN pre-anchor
  //profile (arm.y0) instead of its anchored bed, so the weights no longer shift as the arms bend.
  //With the weights fixed the loop converges even when the decay is derived the naive way —
  //measured 0.02 m of walk, i.e. BETTER than the good path's 0.06 m.
  //
  //So this block now pins the fact rather than pretending to separate two behaviours it cannot:
  //both converge. The rule that the decay comes from the pre-anchor profile still stands (it is
  //what keeps the ramp LENGTH honest — see PathSolve), and the controls that still bite are in
  //check-settle.js: anchors thrown away during the build (1.885 m for ever), and depth measured
  //on the anchored bed (every arm equally deep, spread 0.01 m).
  let badAnchors = null, badYs = [];
  for(let round = 0; round < 8; round++){
    const routes = settle(badAnchors);
    const j = PJ.build(routes)[0];
    badYs.push(j.y);
    badAnchors = {};
    for(const r of routes){
      const a = PJ.anchorsFor(r.pathId, [j]);
      if(!a.length) continue;
      const arm = j.arms.find(q => q.pathId === r.pathId);
      const err = Math.abs(j.y - arm.y);
      a[0].decayM = Math.max(14, Math.min(1.5 * err / 0.08, r.solve.length));
      badAnchors[r.pathId] = a;
    }
  }
  const badWalk = Math.abs(badYs[7] - badYs[1]), goodWalk = Math.abs(ys[7] - ys[1]);
  assert(badWalk < 0.5 && goodWalk < 0.5,
    `with the weights pinned to each road's own earthworks the settle converges either way ` +
    `(naive decay ${badWalk.toFixed(2)} m of walk, derived decay ${goodWalk.toFixed(2)} m) — ` +
    `this used to be 3.42 m against 0.04 m, and closing the weighting's feedback is what fixed it`);
}

console.log('--- a NETWORK settles: routes through several junctions each, all of them honoured ---');
{
  //THE CASE THE SINGLE-JUNCTION SETTLE TEST MISSES. One junction on one route always settles,
  //because there is nothing for its correction to collide with. A real network is two long
  //paths crossing each other three or four times, so every route carries several anchors — and
  //an anchor whose ramp reaches a neighbour undoes it. The junctions that came out wrong in the
  //editor were exactly the ones sharing a route with another junction; the isolated ones were
  //fine, which is the shape of the evidence that pointed here.
  const hill = (x, z) => 12 * Math.sin(x / 220) + 9 * Math.cos(z / 180) + 0.02 * x;
  const PP = { widthM: 3, featherM: 2, shoulderM: 2, surfaceOffsetM: -0.08,
               maxGradePct: 8, maxCutM: 40, maxFillM: 40 };
  const defs = [
    { pathId: 'r1', points: [{ x: 200, y: 0, z: 200 }, { x: 500, y: 0, z: 420 },
                             { x: 800, y: 0, z: 300 }, { x: 1100, y: 0, z: 520 }] },
    { pathId: 'r2', points: [{ x: 250, y: 0, z: 520 }, { x: 520, y: 0, z: 250 },
                             { x: 820, y: 0, z: 520 }, { x: 1120, y: 0, z: 280 }] }
  ];
  const settle = (anchors) => defs.map(d => ({
    pathId: d.pathId, points: d.points, params: PP, joins: null,
    solve: PS.solve({ points: d.points, curve: 'curve', sampleHeight: hill, params: PP,
                      anchors: (anchors && anchors[d.pathId]) || null })
  }));

  let anchors = null, perRoute = 0, nJ = 0;
  const worsts = [];
  for(let round = 0; round < 8; round++){
    const routes = settle(anchors);
    const js = PJ.build(routes);
    nJ = js.length;
    let worst = 0;
    for(const j of js) for(const a of j.arms) worst = Math.max(worst, Math.abs(j.y - a.y));
    worsts.push(worst);
    anchors = {};
    for(const r of routes){
      const a = PJ.anchorsFor(r.pathId, js);
      if(a.length){ anchors[r.pathId] = a; perRoute = Math.max(perRoute, a.length); }
    }
  }

  assert(nJ >= 3, `setup: the two paths cross several times (${nJ} junctions)`);
  assert(perRoute >= 3,
    `setup: and each route therefore carries several anchors (${perRoute}) — one apiece would ` +
    `not exercise this at all`);
  for(let i = 1; i < worsts.length; i++){
    assert(worsts[i] < 0.05,
      `round ${i}: every junction has every arm at its agreed height (worst ${worsts[i].toFixed(3)} m)`);
  }
  assert(worsts[7] <= worsts[1] + 1e-6,
    `and it does not drift over rounds (${worsts[1].toFixed(3)} → ${worsts[7].toFixed(3)} m)`);
}

console.log('--- the cap is a well-shaped mesh, not just a correctly-wound one ---');
{
  //"The plug between them is the disaster." Every check up to here said the cap was right: the
  //winding, the vertex counts, the heights, every vertex flush with the ground. And it looked
  //terrible, because none of them asked about the SHAPE of the triangles.
  //
  //Two things made it a mess, both measurable. A mouth was a single edge between two corners
  //while the ribbon's edge row has seven, so a 3 m mouth edge sat next to a 2 cm gap edge — a
  //53:1 sliver. And all twenty-odd rim vertices ran inward to one hub as concentric copies, so
  //the innermost band was a fan of 5 cm slivers around a point while the radial step was still
  //60 cm. Sliver triangles each sample the warped junction surface for themselves and the
  //shading breaks into facets.
  const RMB = loadMeshBuilder();
  const hill = (x, z) => 12 * Math.sin(x / 220) + 9 * Math.cos(z / 180) + 0.02 * x;
  const PP = { widthM: 3, featherM: 2, shoulderM: 2, surfaceOffsetM: -0.08,
               maxGradePct: 8, maxCutM: 40, maxFillM: 40 };
  const defs = [
    { pathId: 'r1', points: [{ x: 200, y: 0, z: 200 }, { x: 500, y: 0, z: 420 },
                             { x: 800, y: 0, z: 300 }, { x: 1100, y: 0, z: 520 }] },
    { pathId: 'r2', points: [{ x: 250, y: 0, z: 520 }, { x: 520, y: 0, z: 250 },
                             { x: 820, y: 0, z: 520 }, { x: 1120, y: 0, z: 280 }] }
  ];
  const settle = (anchors) => defs.map(d => ({
    pathId: d.pathId, points: d.points, params: PP, joins: null,
    solve: PS.solve({ points: d.points, curve: 'curve', sampleHeight: hill, params: PP,
                      anchors: (anchors && anchors[d.pathId]) || null })
  }));
  let anchors = null, routes, js;
  for(let r = 0; r < 3; r++){
    routes = settle(anchors); js = PJ.build(routes);
    anchors = {};
    for(const rt of routes){ const a = PJ.anchorsFor(rt.pathId, js); if(a.length) anchors[rt.pathId] = a; }
  }
  const solves = {}; routes.forEach(r => solves[r.pathId] = r.solve);
  assert(js.length >= 2, `setup: a network with ${js.length} junctions to inspect`);

  let worstAspect = 0, shortest = Infinity, longest = 0, folded = 0, degenerate = 0, checked = 0;
  let worstUV = 0;
  for(const j of js){
    const outline = PJ.capOutline(j, solves);
    if(!outline) continue;
    const widest = j.arms.reduce((a, b) => b.halfW > a.halfW ? b : a);
    const wf = PS.frameAt(solves[widest.pathId], widest.s);
    const groundAt = (x, z) => PJ.contains(j, x, z) ? PJ.heightAt(j, x, z) : hill(x, z);
    const A = RMB.capArraysForTest(j, outline, {
      groundAt, lift: 0, surfaceOffsetM: -0.08, sinkM: 0, tilingM: 8, uvRot: 0,
      frame: { x: wf.x, z: wf.z, s: widest.s, rightX: wf.rightX, rightZ: wf.rightZ,
               tanX: wf.tanX, tanZ: wf.tanZ }
    });
    const L = capLayout(A);
    for(let t = 0; t < L.surfTris * 3; t += 3){
      const p = [0, 1, 2].map(k => {
        const v = A.idx[t + k];
        return [A.pos[v * 3], A.pos[v * 3 + 1], A.pos[v * 3 + 2]];
      });
      const e = [0, 1, 2].map(k => Math.hypot(p[k][0] - p[(k + 1) % 3][0],
                                              p[k][1] - p[(k + 1) % 3][1],
                                              p[k][2] - p[(k + 1) % 3][2]));
      const sp = (e[0] + e[1] + e[2]) / 2;
      const area = Math.sqrt(Math.max(0, sp * (sp - e[0]) * (sp - e[1]) * (sp - e[2])));
      const ny = (p[1][2] - p[0][2]) * (p[2][0] - p[0][0]) - (p[1][0] - p[0][0]) * (p[2][2] - p[0][2]);
      checked++;
      shortest = Math.min(shortest, ...e); longest = Math.max(longest, ...e);
      if(area < 1e-8){ degenerate++; continue; }
      if(ny < -1e-9) folded++;
      //Longest edge over the height dropped onto it: 1 is equilateral, large is a splinter.
      worstAspect = Math.max(worstAspect, Math.max(...e) / (2 * area / Math.max(...e)));
    }
    for(let v = 0; v < L.nSurfV; v++){
      if(!isFinite(A.uv[v * 2]) || !isFinite(A.uv[v * 2 + 1])) worstUV++;
    }
  }

  assert(checked > 100, `setup: ${checked} cap triangles inspected across ${js.length} junctions`);
  assert(folded === 0, `no cap triangle is folded back through the surface (${folded})`);
  assert(degenerate === 0, `and none is degenerate (${degenerate})`);
  assert(worstUV === 0,
    `every cap vertex has finite UVs (${worstUV} were not) — \`var\` is function-scoped, and a ` +
    `ring-fraction named \`fr\` once overwrote the UV FRAME before a single vertex was placed`);
  assert(longest / shortest < 15,
    `edge lengths stay within one order of magnitude (${shortest.toFixed(3)}…${longest.toFixed(3)} m, ` +
    `ratio ${(longest / shortest).toFixed(1)}) — a 3 m mouth edge beside a 2 cm gap edge is what ` +
    `a mouth of two corners and an un-deduped boundary produced`);
  assert(worstAspect < 12,
    `and no triangle is a splinter (worst aspect ${worstAspect.toFixed(1)}:1) — running every rim ` +
    `vertex inward to one hub reached 53:1, which shades as a crumpled mess however exactly the ` +
    `heights are placed`);
}


//--- THE DRAW-LIFT HAS EXACTLY ONE DEFINITION ------------------------------------------------
//
//`surfaceLiftFor` carries a ⚠ ONE DEFINITION banner because the mesh and the navmesh disagreeing
//about it is the bug where the avatar walked the macro heightfield under a road that looked
//perfectly solid — knee-deep in cobbles. It still grew four inline copies of `_dispM * 0.5`:
//two in RouteMeshBuilder.sync, two in the editor's junctionReport. Nothing in a unit test can
//see a duplicated expression, so this reads the sources.
//
//A grep, not a computation, and deliberately so: the failure mode is textual (someone writes the
//formula out again rather than calling the function), and no amount of driving the function
//catches that.
{
  const fs = require('fs'), path = require('path');
  const root = path.resolve(__dirname, '..', '..');
  const files = ['src/js/runtime/objects/RouteMeshBuilder.js',
                 'src/js/runtime/objects/RouteScene.js',
                 ...fs.readdirSync(path.join(root, 'editor/src/layer-bridge')).filter(f => f.endsWith('.js')).sort()
                   .map(f => 'editor/src/layer-bridge/' + f)];
  let copies = [];
  for(const rel of files){
    const src = fs.readFileSync(path.join(root, rel), 'utf8').split('\n');
    src.forEach((line, i) => {
      if(line.trim().startsWith('//')) return;
      //The formula itself, anywhere but inside surfaceLiftFor: `_dispM` next to a halving.
      if(/_dispM/.test(line) && /(\*\s*0\.5|\/\s*2)/.test(line)) copies.push(`${rel}:${i + 1}`);
    });
  }
  assert(copies.length === 0,
    `the draw-lift formula appears in no source but surfaceLiftFor` +
    (copies.length ? ` — found at ${copies.join(', ')}` : '') +
    ` (four copies of it is how the mesh and the navmesh drifted apart)`);

  //And the one definition still answers what the callers assume: the WHOLE lift, STRIP_LIFT
  //included, sized by the worst relief rather than the road's own.
  const RMB = loadMeshBuilder();
  const cobble = { _dispM: 0.15 };
  assert(approx(RMB.surfaceLiftFor(cobble), 0.02 + 0.075, 1e-9),
    `with no worst-relief given it falls back to the material's own (${RMB.surfaceLiftFor(cobble)})`);
  assert(approx(RMB.surfaceLiftFor(cobble, 0.45), 0.02 + 0.225, 1e-9),
    `and sizes for the WORST relief when told one — a 0.45 dirt beside a 0.15 cobble pokes ` +
    `0.225 m up, and 0.075 m of allowance is what let the terrain lap over the road's edge`);
  assert(approx(RMB.surfaceLiftFor({ _dispM: 0.6 }, 0.45), 0.02 + 0.3, 1e-9),
    `a road whose own relief is the deepest keeps its own allowance (never the smaller of the two)`);
}

console.log('--- the cap is SEALED: every side that faces dirt is buried, on every junction ---');
//
//An outline point that gets dropped must hand its `edgeOpen` flag to the point before it, or the
//survivor is left marked closed — and a closed side gets no skirt, i.e. an open edge you can see
//under and through. Two places used to get that wrong: the near-coincident dedupe did
//`prev.edgeOpen = prev.edgeOpen && dropped.edgeOpen` (an AND, when the answer is simply the
//dropped point's), and the monotone-bearing filter dropped points without transferring the flag
//at all, under a comment saying it did.
//
//⚠ BOTH WERE LATENT. Driving each of them both ways — over ordinary crossings and over 0.4 m
//paths where the dedupe really does fire — produced identical outlines, because at the points
//where either drop happens the two flags agree. They are fixed because they are wrong, not
//because a screenshot was traced to them. What this section pins is the PROPERTY, which is worth
//having whether or not any particular way of breaking it has been seen.
//
//⚠ THIS TEST DOES NOT RESTATE THE RULE. Asserting "closed sides == sum of mouth columns minus
//one" would just be capOutline's own arithmetic written twice, and would have passed throughout
//the bug. Ask the GEOMETRY instead: step off each boundary edge, outward, by the skirt's own
//reach — if you land on bare ground rather than on a road, that side needs burying.
{
  const RMB = loadMeshBuilder();
  const hill = (x, z) => 9 * Math.sin(x / 190) + 7 * Math.cos(z / 160);
  const PP = { widthM: 6, featherM: 2, shoulderM: 2, surfaceOffsetM: -0.08, maxGradePct: 9 };
  const defs = [
    { pathId: 'a', points: [{ x: -140, y: 0, z: -40 }, { x: -20, y: 0, z: 10 },
                            { x: 100, y: 0, z: 60 }, { x: 220, y: 0, z: 40 }] },
    { pathId: 'b', points: [{ x: 30, y: 0, z: -130 }, { x: 20, y: 0, z: -20 },
                            { x: 10, y: 0, z: 90 }, { x: 0, y: 0, z: 200 }] },
    { pathId: 'c', points: [{ x: -80, y: 0, z: 140 }, { x: -10, y: 0, z: 70 },
                            { x: 70, y: 0, z: 20 }, { x: 160, y: 0, z: -60 }] }
  ];
  const settle = (anchors) => defs.map(d => ({
    pathId: d.pathId, points: d.points, params: PP, joins: null,
    solve: PS.solve({ points: d.points, curve: 'curve', sampleHeight: hill, params: PP,
                      anchors: (anchors && anchors[d.pathId]) || null })
  }));
  let anchors = null, routes, js;
  for(let r = 0; r < 3; r++){
    routes = settle(anchors); js = PJ.build(routes);
    anchors = {};
    for(const rt of routes){ const a = PJ.anchorsFor(rt.pathId, js); if(a.length) anchors[rt.pathId] = a; }
  }
  const solves = {}; routes.forEach(r => solves[r.pathId] = r.solve);
  assert(js.length >= 2, `setup: ${js.length} junctions across ${routes.length} crossing roads`);

  //Is this world point on a ROAD (any arm's corridor, or inside the junction itself)? The road
  //corridor is what a mouth opens onto; anything else is dirt.
  function onRoad(j, x, z){
    if(PJ.contains(j, x, z)) return true;
    for(const rt of routes){
      const half = rt.params.widthM / 2;
      const sv = rt.solve;
      for(let i = 0; i + 1 < sv.n; i++){
        const ax = sv.x[i], az = sv.z[i], bx = sv.x[i + 1], bz = sv.z[i + 1];
        const ex = bx - ax, ez = bz - az, l2 = ex * ex + ez * ez;
        let t = l2 > 0 ? ((x - ax) * ex + (z - az) * ez) / l2 : 0;
        t = t < 0 ? 0 : (t > 1 ? 1 : t);
        if(Math.hypot(x - (ax + ex * t), z - (az + ez * t)) <= half) return true;
      }
    }
    return false;
  }

  let dirtSides = 0, dirtUnskirted = 0, roadSides = 0, roadWalled = 0, simple = 0, repaired = 0;
  let coveredWorst = 0, checkedJ = 0;
  for(const j of js){
    const outline = PJ.capOutline(j, solves);
    if(!outline) continue;
    checkedJ++;
    if(PJ.isSimpleRing(outline)) simple++;
    repaired += j._capRepaired || 0;
    const widest = j.arms.reduce((a, b) => b.halfW > a.halfW ? b : a);
    const wf = PS.frameAt(solves[widest.pathId], widest.s);
    const groundAt = (x, z) => PJ.contains(j, x, z) ? PJ.heightAt(j, x, z) : hill(x, z);
    const A = RMB.capArraysForTest(j, outline, {
      groundAt, lift: 0.04, surfaceOffsetM: -0.08, sinkM: 0, tilingM: 8, uvRot: 0,
      frame: { x: wf.x, z: wf.z, s: widest.s, rightX: wf.rightX, rightZ: wf.rightZ,
               tanX: wf.tanX, tanZ: wf.tanZ }
    });
    //Which sides actually got a skirt, read off the index buffer rather than off the flags: the
    //skirt bands are the triangles after the surface, and each one names its rim vertex.
    const skirted = new Set();
    for(let t = A.surfaceTris * 3; t < A.idx.length; t += 3){
      for(let k = 0; k < 3; k++) if(A.idx[t + k] < A.rimCount) skirted.add(A.idx[t + k]);
    }
    for(let i = 0; i < outline.length; i++){
      const nb = (i + 1) % outline.length;
      //Midpoint of this edge, stepped OUTWARD from the junction centre by the skirt's reach.
      const mx = (outline[i].x + outline[nb].x) / 2, mz = (outline[i].z + outline[nb].z) / 2;
      const ox = mx - j.x, oz = mz - j.z, ol = Math.hypot(ox, oz) || 1;
      const px = mx + (ox / ol) * 0.4, pz = mz + (oz / ol) * 0.4;
      const has = skirted.has(i) && skirted.has(nb);
      if(onRoad(j, px, pz)){ roadSides++; if(has) roadWalled++; }
      else { dirtSides++; if(!has) dirtUnskirted++; }
    }
    //And every outline vertex is used by the SURFACE, not merely present in the buffer — a rim
    //vertex no triangle references is a place the ribbon meets nothing at all.
    const used = new Set();
    for(let t = 0; t < A.surfaceTris * 3; t++) used.add(A.idx[t]);
    let unused = 0;
    for(let i = 0; i < A.rimCount; i++) if(!used.has(i)) unused++;
    coveredWorst = Math.max(coveredWorst, unused);
  }

  assert(dirtSides > 0 && roadSides > 0,
    `setup: ${dirtSides} boundary sides face dirt and ${roadSides} open onto a road, so both ` +
    `halves of the rule are actually exercised`);
  assert(dirtUnskirted === 0,
    `every side that faces bare terrain is buried (${dirtUnskirted} of ${dirtSides} were not) — ` +
    `an unskirted one is the hole you can see under the cap, and losing a single edgeOpen flag ` +
    `in the dedupe is all it takes`);
  assert(roadWalled === 0,
    `and no side that opens onto a road is walled off (${roadWalled} of ${roadSides}) — a buried ` +
    `lip across a mouth blocks the very opening the cap exists to serve`);
  assert(coveredWorst === 0,
    `every rim vertex is used by a surface triangle (worst junction left ${coveredWorst} ` +
    `unreferenced) — the cap and the ribbon share those vertices or they do not meet`);
  assert(simple === checkedJ,
    `every junction's boundary is a simple ring (${simple}/${checkedJ}) — which is all the ` +
    `triangulator needs, and far weaker than the bearing-monotone condition the old radial cap ` +
    `required and DELETED vertices to satisfy`);
  assert(repaired === 0,
    `and none of them needed the monotone repair (${repaired} vertices dropped across ` +
    `${checkedJ} junctions) — the repair is a fallback for nearly-parallel merges, not a ` +
    `routine part of building a cap`);
}


console.log('--- a buried lip REACHES the ground, it does not drop a fixed 45 cm at it ---');
//
//"The skirt doesn't even reach the ground" — a road running along an embankment, photographed
//with daylight under its edge. Both skirts (the ribbon's outer columns and the cap's ring) hung
//a FIXED distance below the surface they came off, which buries them only where the ground is
//roughly level with that surface. It is not, wherever a road is raised, on a shoulder, or on a
//crest — which is most of the places a skirt is the thing you notice.
{
  const RMB = loadMeshBuilder();
  const S = RMB.skirtYForTest;
  const LIFT = 0.245, DROP = 0.45 + LIFT;

  //Level ground: unchanged, byte for byte. The fixed drop already buries it, and a road on the
  //flat must not suddenly grow a longer lip.
  assert(approx(S(10 + LIFT, DROP, 10, LIFT), 10 + LIFT - DROP, 1e-12),
    `on level ground the lip drops exactly as it always did (${S(10 + LIFT, DROP, 10, LIFT).toFixed(3)})`);
  //No sampler at all (a compiled build reconstructing from the solve): also unchanged.
  assert(approx(S(10 + LIFT, DROP, null, LIFT), 10 + LIFT - DROP, 1e-12),
    'and with no ground to sample it falls back to the fixed drop rather than guessing');

  //Ground fallen away 1.2 m — an embankment. The fixed drop would leave the lip 0.5 m in the air.
  {
    const surf = 10 + LIFT, ground = 8.8;
    const fixed = surf - DROP, got = S(surf, DROP, ground, LIFT);
    assert(fixed > ground,
      `(control: the fixed drop really does end ${(fixed - ground).toFixed(2)} m ABOVE the ground ` +
      `here, so this case can actually fail)`);
    assert(got <= ground - LIFT + 1e-9,
      `the lip reaches under the fallen ground instead (${got.toFixed(3)} against ground ` +
      `${ground}) — and by the draw-lift, which is exactly the relief excursion that would ` +
      `otherwise expose it`);
  }

  //A cliff. The lip must NOT become a 40 m curtain of road texture: past a few metres the road is
  //on a structure and wants an embankment or a bridge, not a longer skirt.
  {
    const surf = 10 + LIFT, got = S(surf, DROP, -50, LIFT);
    assert(got > surf - DROP - 3.01 && got < surf - DROP - 2.99,
      `and stops reaching after ${(surf - DROP - got).toFixed(1)} m when the ground falls off a ` +
      `cliff (${got.toFixed(2)}) rather than hanging a curtain off it`);
  }

  //And it is the SAME rule in the real geometry, both places. A ribbon on a hillside whose
  //outboard side drops away, and a junction on a crest.
  const cross = (x, z) => 20 - 0.45 * x;          //45% side-slope
  const sv = PS.solve({ points: [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 60 }, { x: 0, y: 0, z: 120 }],
                        curve: 'line', sampleHeight: cross,
                        params: { widthM: 6, featherM: 2, surfaceOffsetM: -0.08, maxGradePct: 8 } });
  //A ribbon laid flat at its centreline over that slope: the downhill lip is the one at risk.
  const geo = RMB.buildStripForTest(sv, { widthM: 6 }, 8,
    (at) => PS.frameAt(sv, at).y, LIFT, null, (x, z) => cross(x, z));
  const pos = geo.attributes.position.array;
  let hanging = 0, lips = 0;
  for(let v = 0; v < pos.length; v += 3){
    const x = pos[v], y = pos[v + 1], z = pos[v + 2];
    //The buried columns sit at |lat| = half + 0.4 = 3.4 m.
    if(Math.abs(Math.abs(x) - 3.4) > 0.05) continue;
    lips++;
    if(y > cross(x, z) - 1e-6) hanging++;
  }
  assert(lips > 20, `setup: ${lips} buried lip vertices along a 45% side-slope`);
  assert(hanging === 0,
    `every one of them is under the ground it hangs over (${hanging} were not) — on a 45% ` +
    `cross-slope the downhill lip has 1.5 m of air to cross and a 0.7 m drop never made it`);
  //THE CONTROL, on the real geometry rather than on the rule: build the same ribbon with no world
  //sampler, which is the old fixed-drop behaviour, and count the lips left in the air.
  {
    const g2 = RMB.buildStripForTest(sv, { widthM: 6 }, 8,
      (at) => PS.frameAt(sv, at).y, LIFT, null, null);
    const p2 = g2.attributes.position.array;
    let air = 0;
    for(let v = 0; v < p2.length; v += 3){
      const x = p2[v], y = p2[v + 1], z = p2[v + 2];
      if(Math.abs(Math.abs(x) - 3.4) > 0.05) continue;
      if(y > cross(x, z) - 1e-6) air++;
    }
    assert(air > lips / 4,
      `(control: with only the fixed drop, ${air} of ${lips} lips hang above the ground — so the ` +
      `assertion above is measuring something)`);
  }
}

console.log(process.exitCode ? 'check-junction: FAILURES' : 'check-junction: all ok');
