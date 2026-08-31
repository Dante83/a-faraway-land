//check-overlap — TWO ROADS THAT CROSS MUST CUT THE GROUND ONCE, NOT TWICE.
//
//Each route's carve grid is an ABSOLUTE instruction: "bring the ground from where it is to my
//bed". The grids are applied by ADDING them. So wherever two corridors overlap, both subtract
//the whole difference and the ground is cut twice — a pit in the lens between two roads, which
//at a shallow crossing angle is long and elliptical. Dante saw it as "a weird ellipse at the
//edge" and could smooth it out by hand, which is the tell: hand-filling a hole nothing dug on
//purpose.
//
//The junction's complementary mask solves this INSIDE the disc — an arm gives up exactly the
//ground the junction claims back. Outside the disc nothing did, and the corridors overlap far
//beyond it: half-width plus shoulder plus feather each side, divided by the sine of the crossing
//angle.
//
//The fix is `opts.peers` — every other route's PathSolve.carveWeight — and the arbitration rule
//it applies. The two things this file has to hold down are in tension:
//  · a road's OWN SURFACE stays exactly at its own bed (a compiled build reconstructs every road
//    mesh from `roadbed + surfaceOffsetM`, so "approximately" means floating roads), and
//  · two SHOULDERS that meet still blend, rather than one winning and leaving a step.
const { loadPaths, assert } = require('./common');
const AL = loadPaths();
const PS = AL.runtime.terrain.PathSolve, PJ = AL.runtime.terrain.PathJunction;

//A tilted plane, so both roads have real earthworks to do (on flat ground a carve is 8 cm and
//nothing can double-cut visibly — a control that passes for want of anything to measure).
const ground = (x, z) => 20 + 0.10 * x + 0.10 * z;
const P = { widthM: 3, featherM: 2, shoulderM: 2, carveDepthM: 0.08, maxGradePct: 4 };
const line = (ax, az, bx, bz) =>
  [{ x: ax, y: 0, z: az }, { x: (ax + bx) / 2, y: 0, z: (az + bz) / 2 }, { x: bx, y: 0, z: bz }];

//~25° crossing at the origin: shallow enough that the overlap lens runs tens of metres.
const routes = [
  { pathId: 'A', points: line(-80, 0, 80, 0), params: P, layerId: 1 },
  { pathId: 'B', points: line(-80, -37, 80, 37), params: P, layerId: 1 }
];
for(const r of routes) r.solve = PS.solve({ points: r.points, curve: 'line', sampleHeight: ground, params: P });
const junctions = PJ.build(routes.map(r => ({ pathId: r.pathId, solve: r.solve, params: P,
                                              points: r.points, layerId: 1 })));
assert(junctions.length === 1, `the two roads make one junction (got ${junctions.length})`);
const jn = junctions[0];
const jReach = (jn.footprintM || jn.radiusM) + (jn.featherM != null ? jn.featherM : 2);

function carve(withPeers){
  const weights = {};
  for(const r of routes){
    weights[r.pathId] = PS.carveWeight(r.solve, { gridSpacing: 1, mask: PJ.mask(r.pathId, junctions) });
  }
  const grids = {};
  for(const r of routes){
    grids[r.pathId] = PS.rasterizeCarve(r.solve, {
      sampleHeight: ground, gridSpacing: 1, mask: PJ.mask(r.pathId, junctions),
      peers: withPeers ? routes.filter(o => o.pathId !== r.pathId).map(o => weights[o.pathId]) : null
    });
  }
  return grids;
}
function gridAt(g, x, z){
  if(x < g.originX || x > g.originX + g.spanX || z < g.originZ || z > g.originZ + g.spanZ) return 0;
  let fx = (x - g.originX) / g.spanX * g.w - 0.5, fz = (z - g.originZ) / g.spanZ * g.h - 0.5;
  fx = Math.max(0, Math.min(g.w - 1, fx)); fz = Math.max(0, Math.min(g.h - 1, fz));
  const x0 = fx | 0, z0 = fz | 0, x1 = Math.min(g.w - 1, x0 + 1), z1 = Math.min(g.h - 1, z0 + 1);
  const tx = fx - x0, tz = fz - z0, a = g.delta;
  return a[z0 * g.w + x0] * (1 - tx) * (1 - tz) + a[z0 * g.w + x1] * tx * (1 - tz) +
         a[z1 * g.w + x0] * (1 - tx) * tz + a[z1 * g.w + x1] * tx * tz;
}
//Walk road A's centreline OUTSIDE the junction's own region (inside it the disc does the cutting
//and these two grids are deliberately masked to nothing) and ask how far the summed carves put
//the ground below the bed road A is drawn at.
function worstOverCut(grids){
  let worst = 0, at = null;
  for(let x = jReach + 1; x <= 70; x += 0.5){
    const final = ground(x, 0) + gridAt(grids.A, x, 0) + gridAt(grids.B, x, 0);
    //The bed EXACTLY, off the solve's own frame — road A is the straight line x ∈ [−80, 80] at
    //z = 0, so its arc position is x + 80. Picking the nearest stored sample instead reads up to
    //half a sample spacing off the point and reported 4 cm of phantom error on a 4% grade, which
    //is the kind of harness noise that gets mistaken for a finding.
    const bed = PS.frameAt(routes[0].solve, x + 80).y;
    const over = (bed - P.carveDepthM) - final;
    if(over > worst){ worst = over; at = x; }
  }
  return { m: worst, at: at };
}

const bad = worstOverCut(carve(false));
const good = worstOverCut(carve(true));
//CONTROL FIRST: without peers the two carves stack, and by metres. If this ever stops failing,
//either the geometry stopped overlapping or the harness stopped measuring, and the check below
//is passing for free.
assert(bad.m > 1.0, `CONTROL: summed carves cut ${bad.m.toFixed(3)} m below road A's own bed ` +
                    `at x=${bad.at} — the pit Dante was smoothing out by hand`);
assert(good.m < 0.15, `sharing the overlap keeps road A's surface at its bed ` +
                      `(worst ${good.m.toFixed(3)} m below, was ${bad.m.toFixed(3)} m)`);

//And the blend has to stay a blend: where two SHOULDERS meet with no surface in play, neither
//road may win outright — the ground between them lands between their beds.
{
  const grids = carve(true);
  //A point off both centrelines but inside both shoulders, well outside the junction.
  let found = null;
  const wA = PS.carveWeight(routes[0].solve, { gridSpacing: 1 }),
        wB = PS.carveWeight(routes[1].solve, { gridSpacing: 1 });
  for(let x = jReach + 2; x < 60 && !found; x += 0.5){
    for(let z = -12; z <= 12; z += 0.5){
      const a = wA(x, z), b = wB(x, z);
      if(a > 0.2 && a < 0.8 && b > 0.2 && b < 0.8){ found = [x, z, a, b]; break; }
    }
  }
  if(found){
    const [x, z] = found;
    const final = ground(x, z) + gridAt(grids.A, x, z) + gridAt(grids.B, x, z);
    const cut = ground(x, z) - final;
    assert(cut > 0.05, `two shoulders that meet still both cut (${cut.toFixed(3)} m at ` +
                       `${x.toFixed(1)}, ${z.toFixed(1)}; weights ${found[2].toFixed(2)}/${found[3].toFixed(2)}) — ` +
                       `sharpening the arbitration must not turn a blend into a winner-takes-all step`);
  } else {
    assert(false, 'found no point where two shoulders overlap — the geometry stopped testing this');
  }
}

//A LONE road is untouched: peers sum to nothing, so the carve is bit-identical to the old one.
{
  const solo = PS.solve({ points: line(-60, 200, 60, 200), curve: 'line', sampleHeight: ground, params: P });
  const a = PS.rasterizeCarve(solo, { sampleHeight: ground, gridSpacing: 1 });
  const b = PS.rasterizeCarve(solo, { sampleHeight: ground, gridSpacing: 1, peers: [] });
  const c = PS.rasterizeCarve(solo, { sampleHeight: ground, gridSpacing: 1,
                                      peers: [PS.carveWeight(routes[0].solve, { gridSpacing: 1 })] });
  let same = a.delta.length === b.delta.length && a.delta.length === c.delta.length, worst = 0;
  for(let i = 0; same && i < a.delta.length; i++){
    worst = Math.max(worst, Math.abs(a.delta[i] - b.delta[i]), Math.abs(a.delta[i] - c.delta[i]));
  }
  assert(same && worst === 0, `a road nothing overlaps carves exactly as before (worst Δ ${worst})`);
}

console.log(process.exitCode ? '\ncheck-overlap: FAILURES' : '\ncheck-overlap: all ok');
