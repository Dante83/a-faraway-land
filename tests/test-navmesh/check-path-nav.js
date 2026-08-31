//check-path-nav — the paths↔navmesh seam: a road you can see is a road you can stand on.
//
//THE BUG THIS PINS. The editor gathered roadbed grids and deck chords out of its live solve
//cache; a compiled build has no such cache, and live derivation was explicitly terrain-only.
//So unless someone had exported a navmesh bake, every path in every shipped world was a
//ghost — the road drew, and you fell through it. PathNav is the shared answer both ends now
//go through, so these checks drive it the way each end does and assert they agree.
const { loadALand, assert, near, finish } = require('./common');

const A = loadALand(['src/js/core/curve.js', 'src/js/runtime/terrain/PathSolve.js',
                     'src/js/runtime/terrain/PathNav.js']);
const PS = A.runtime.terrain.PathSolve;
const PN = A.runtime.terrain.PathNav;

const WORLD = 256;
//A hillside rising steeply along +x: tan 50° ≈ 1.19 m per metre. A road benched across it
//(constant x, running along z) is FLAT while the ground under it is a wall — the exact
//shape that used to slide the avatar off a road it was standing squarely on.
const SLOPE = Math.tan(50 * Math.PI / 180);
const hill = (x, _z) => x * SLOPE;

function road(params){
  return PS.solve({
    points: [{ x: 128, y: 0, z: 20 }, { x: 128, y: 0, z: 120 }, { x: 128, y: 0, z: 220 }],
    curve: 'line', sampleHeight: hill,
    params: Object.assign({ widthM: 6, featherM: 2, maxGradePct: 8, maxCutM: 400, maxFillM: 400 }, params)
  });
}

console.log('--- the roadbed grid is the ROAD, not the hill under it ---');
{
  const sv = road({});
  const routes = [{ pathId: 'r1', solve: sv, params: { widthM: 6 } }];
  const n = 128;
  const grids = PN.rasterizeGrids(routes, { n, worldX: WORLD, worldZ: WORLD });
  assert(!!grids, 'a solved route rasterizes to roadbed grids');

  const sample = PN.gridSampler(grids, { n, worldX: WORLD, worldZ: WORLD });
  const on = sample(128, 120);
  assert(on != null, 'the centre of the road reads as on-road');
  assert(on.state === 1, `a plain road classifies as surface (state ${on && on.state})`);

  //THE POINT. The ground here climbs at tan50 ≈ 1.19; the road is graded to 8%.
  assert(on.tanT < 0.15,
    `the road's own grade is what the sampler reports (tan ${on.tanT.toFixed(3)}), not the ` +
    `hillside's ${SLOPE.toFixed(2)} it is cut into — reading the terrain normal here is what ` +
    `slid the avatar off a flat switchback`);

  assert(sample(160, 120) === null, 'a point well off the road reads as off-road');
  assert(sample(-10, 120) === null, 'and a point outside the world is null, not a throw');

  //No routes, no grids — and no throw. A world may legitimately have none.
  assert(PN.rasterizeGrids([], { n, worldX: WORLD, worldZ: WORLD }) === null, 'no routes → no grids');
  assert(PN.gridSampler(null, { n, worldX: WORLD, worldZ: WORLD }) === null, 'no grids → no sampler');
}

console.log('--- elevated stretches, and ONLY elevated stretches, earn a patch ---');
{
  //A shallow dip the grade limit makes the roadbed FILL over rather than dive into — an
  //embankment, which is the ordinary way a road ends up standing off the ground. (The
  //benched road above is the opposite case and correctly earns nothing: it follows a
  //contour, so its centerline needs no earthworks at all and the cut it does need is
  //lateral, which the carve handles across the width.) Bridges stay off, so this fills.
  const dip = (x, _z) => (x > 100 && x < 160) ? -6 : 0;
  const sv = PS.solve({
    points: [{ x: 40, y: 0, z: 128 }, { x: 130, y: 0, z: 128 }, { x: 220, y: 0, z: 128 }],
    curve: 'line', sampleHeight: dip,
    params: { widthM: 6, featherM: 2, maxGradePct: 4, maxFillM: 20, autoBridge: false }
  });
  const routes = [{ pathId: 'r1', solve: sv, params: { widthM: 6 } }];
  //Setup check: the bed really does fly over the dip, or the rest of this proves nothing.
  let maxFill = 0;
  for(let i = 0; i < sv.n; i++) maxFill = Math.max(maxFill, sv.y[i] - dip(sv.x[i], sv.z[i]));
  //Well clear of the 0.3 m trim, though nothing like the dip's full 6 m — cutBias leans the
  //bed into the hollow and endpoint anchoring pulls it back toward the ground, which is the
  //solver behaving as designed. An embankment of a metre-odd is still an embankment.
  assert(maxFill > 1, `setup: the roadbed embanks over the dip (max fill ${maxFill.toFixed(2)} m)`);

  //Against the ground the carve leaves behind, the roadbed IS the terrain. Emitting patches
  //for that would be pure waste — and the bake's near-ground trim would delete them anyway.
  const carved = PN.surfaceChords(routes, { terrainAt: (x, z) => {
    const y = nearestRoadY(sv, x, z);
    return y != null ? y : dip(x, z);
  }});
  assert(carved.length === 0,
    `a road whose carve landed contributes no patches (got ${carved.length}) — the terrain ` +
    `height is already the right answer there, to well inside the 0.3 m nobody can feel`);

  //Against the ground as authored, the embankment stands metres clear, and those stretches
  //must become real surfaces or they are walked straight through.
  const proud = PN.surfaceChords(routes, { terrainAt: dip });
  assert(proud.length > 0, `an embankment standing clear of the ground does earn patches (${proud.length})`);
  assert(proud.every(c => c.widthM === 6), 'patches carry the route width');
  assert(proud.every(c => c.state === 'surface'), 'and are tagged surface, not bridge');
  //Only the stretches over the dip, not the whole route — a patch per segment of flat road
  //lying on flat ground would be the same waste in a different shape.
  assert(proud.length < Math.ceil(sv.length / 16),
    `and only the stretches that actually stand clear (${proud.length} of ` +
    `${Math.ceil(sv.length / 16)} possible segments)`);
  //Segmented, so the patch rasterizer keeps its native cell size instead of coarsening one
  //long diagonal into metre-scale sawtooth.
  const longest = Math.max(...proud.map(c => Math.hypot(c.x1 - c.x0, c.z1 - c.z0)));
  assert(longest <= 16.001, `chords are segmented to ~16 m (longest ${longest.toFixed(1)} m)`);

  //With NO ground sampler the comparison cannot be made, so only bridges come back — which
  //is exactly what this replaced, and what a caller with no director must not crash on.
  assert(PN.surfaceChords(routes, {}).length === 0, 'no ground sampler → no non-bridge patches');
  assert(PN.surfaceChords([], { terrainAt: dip }).length === 0, 'no routes → no patches, no throw');
}

console.log('--- a bridge deck is always a patch, and the gully under it stays a gully ---');
{
  //A gully the road must span: ground drops away sharply in the middle.
  const gully = (x, z) => (z > 90 && z < 150) ? -12 : 0;
  const sv = PS.solve({
    points: [{ x: 50, y: 0, z: 20 }, { x: 50, y: 0, z: 120 }, { x: 50, y: 0, z: 220 }],
    curve: 'line', sampleHeight: gully,
    params: { widthM: 6, featherM: 2, autoBridge: true, bridgeClearM: 2.5, maxDeckM: 120 }
  });
  const spans = sv.spans || [];
  const hasBridge = spans.some(s => s.state === 'bridge');
  assert(hasBridge, 'the gully classifies as a bridge span (setup check)');

  const routes = [{ pathId: 'r1', solve: sv, params: { widthM: 6 } }];
  //Even with a sampler that says "the ground is exactly the roadbed", a DECK still qualifies:
  //it flies over a hole the carve deliberately left open, so the ground below it never was
  //the walk surface.
  const chords = PN.surfaceChords(routes, { terrainAt: () => 0 });
  const decks = chords.filter(c => c.state === 'bridge');
  assert(decks.length > 0, `a bridge span always emits a deck patch (${decks.length}) regardless of what the ground says`);
  assert(decks.every(c => c.tag === 'wood'), 'decks carry the kit-ish tag; the roadbed keeps its own');

  //And the grid marks those cells state 3, which is how the bake knows to leave the ground
  //beneath hostile and flag DECK_ABOVE rather than paving the gully floor.
  const n = 128;
  const grids = PN.rasterizeGrids(routes, { n, worldX: WORLD, worldZ: WORLD });
  const sample = PN.gridSampler(grids, { n, worldX: WORLD, worldZ: WORLD });
  const mid = sample(50, 120);
  assert(mid && mid.state === 3, `the cells under a deck read state 3 / bridge (got ${mid && mid.state})`);
}

console.log('--- live derivation stands on the road (the bake-less build) ---');
{
  const Q = loadALand(['src/js/core/movement.js', 'src/js/runtime/terrain/NavmeshQueryCore.js']);
  const QC = Q.runtime.terrain.NavmeshQueryCore;
  const MV = Q.core.movement;

  const sv = road({});
  const routes = [{ pathId: 'r1', solve: sv, params: { widthM: 6 } }];
  const n = 128;
  const grids = PN.rasterizeGrids(routes, { n, worldX: WORLD, worldZ: WORLD });
  const pathAt = PN.gridSampler(grids, { n, worldX: WORLD, worldZ: WORLD });

  //The hillside's normal, everywhere — the only thing deriveLive used to have.
  const nl = Math.hypot(SLOPE, 1);
  const ctxBase = {
    getHeightAt: hill,
    getNormalAt: () => ({ x: -SLOPE / nl, y: 1 / nl, z: 0 }),
    getMovementAt: () => MV.resolveMovement({ surfaceType: 'grass' }),
    refProfile: MV.REFERENCE
  };

  const off = QC.navmeshAt(Object.assign({}, ctxBase), 160, 120);
  const on = QC.navmeshAt(Object.assign({}, ctxBase, { getPathAt: pathAt }), 128, 120);

  assert(off.traction < 0.35,
    `off the road the 50° hillside is barely walkable (traction ${off.traction.toFixed(3)}) — the control`);
  assert(on.traction > 0.9,
    `ON the road it is solid footing (traction ${on.traction.toFixed(3)}), derived from the ` +
    `roadbed's grade and the path friction floor — with no bake anywhere in sight`);
  assert(on.flags & 16, `and the cell is flagged PATH (flags ${on.flags}), which is what exempts ` +
    `engineered footing from tumbling`);
  assert(on.slideKind === 'none', `so a road across a 50° wall does not slide (slideKind '${on.slideKind}')`);

  //Same ctx, a point off the road: the path sampler must not leak its verdict sideways.
  const beside = QC.navmeshAt(Object.assign({}, ctxBase, { getPathAt: pathAt }), 160, 120);
  assert(beside.traction < 0.35 && !(beside.flags & 16),
    `and beside the road the hillside is still the hillside (traction ${beside.traction.toFixed(3)}, flags ${beside.flags})`);
}

//Nearest roadbed height to (x,z) within the road width, else null — stands in for a landed
//carve in the test above.
function nearestRoadY(sv, x, z){
  let best = null;
  for(let i = 0; i < sv.n; i++){
    const dx = sv.x[i] - x, dz = sv.z[i] - z, d2 = dx * dx + dz * dz;
    if(!best || d2 < best.d2) best = { d2, y: sv.y[i] };
  }
  return (best && best.d2 <= 25) ? best.y : null;
}

console.log('--- the junction cap is walkable too ---');
{
  //Every arm's ribbon is trimmed out of the junction disc so the junction can own that ground
  //and carve it once. That makes the cap the one piece of road at risk of having no navmesh
  //under it — you would walk the road fine and drop through the middle of the crossroads.
  const PJ = loadALand(['src/js/core/curve.js', 'src/js/runtime/terrain/PathSolve.js',
                        'src/js/runtime/terrain/PathJunction.js']).runtime.terrain.PathJunction;
  const flatG = () => 0;
  const trunkPts = [{ x: 100, y: 0, z: 40 }, { x: 100, y: 0, z: 128 }, { x: 100, y: 0, z: 216 }];
  const trunk = PS.solve({ points: trunkPts, curve: 'line', sampleHeight: flatG, params: { widthM: 8 } });
  let bi = 0, bd = Infinity;
  for(let i = 0; i < trunk.n; i++){
    const d = Math.hypot(trunk.x[i] - 100, trunk.z[i] - 128);
    if(d < bd){ bd = d; bi = i; }
  }
  const bPts = [{ x: 100, y: 0, z: 128 }, { x: 170, y: 0, z: 128 }];
  const branch = PS.solve({ points: bPts, curve: 'line', sampleHeight: flatG, params: { widthM: 5 } });
  const routes = [
    { pathId: 'trunk', solve: trunk, params: { widthM: 8 }, points: trunkPts, joins: null },
    { pathId: 'branch', solve: branch, params: { widthM: 5 }, points: bPts,
      joins: [{ node: 0, toPath: 'trunk', atS: trunk.s[bi] }] }
  ];
  const js = PJ.build(routes);
  assert(js.length === 1, 'setup: the T resolves to one junction');

  const n = 256;
  const withJ = PN.rasterizeGrids(routes, { n, worldX: WORLD, worldZ: WORLD, junctions: js });
  const sample = PN.gridSampler(withJ, { n, worldX: WORLD, worldZ: WORLD });
  const at = sample(js[0].x, js[0].z);
  assert(at != null, 'the centre of the junction reads as walkable ground');
  near(at.y, js[0].y, 1e-3, 'and at the junction\'s own agreed height — the height the cap is built at');
  assert(at.state === 1, `stamped as ordinary surface (state ${at && at.state})`);

  //And it really is the discs doing it, not the arms happening to cover the middle: the
  //junction fills a disc, so a point off the trunk's width but inside the radius is covered.
  const off = sample(js[0].x + 4.5, js[0].z + 1);
  assert(off != null, 'the disc covers ground just outside the arms\' own ribbons');

  //THE PATCH IS THE REGION, not a circle. A junction is a shape — a T is a rectangle, a shallow
  //merge a long lens — and footprintM is only the radius that bounds it. Stamp the circle and
  //the avatar walks on grass in the corners; stamp the inscribed one and there is visible
  //pavement, carved flat and painted as road, that they fall straight through.
  //
  //Checked BOTH ways round the boundary, against PathJunction's own shape test — the same
  //function the carve, the paint and the cap fall off against.
  const J = js[0];
  assert(J.footprintM > J.radiusM, `setup: the junction is not round (${J.radiusM.toFixed(2)}…${J.footprintM.toFixed(2)} m)`);
  let missing = 0, spilled = 0, probes = 0;
  for(let a = 0; a < Math.PI * 2; a += Math.PI / 16){
    for(let d = 0.5; d < J.footprintM + 2; d += 0.5){
      const x = J.x + Math.cos(a) * d, z = J.z + Math.sin(a) * d;
      const inRegion = PJ.contains(J, x, z);
      const walkable = sample(x, z) != null;
      probes++;
      //Inside the region must always be walkable. Outside it may still be walkable (an arm's
      //own ribbon runs on past the junction), so only the first direction is an error.
      if(inRegion && !walkable) missing++;
      if(!inRegion && d > J.footprintM + 1 && walkable && Math.abs(Math.cos(a)) > 0.9) spilled++;
    }
  }
  assert(missing === 0,
    `every point inside the junction is walkable (${missing} of ${probes} probes fell through) — ` +
    `the cap is drawn there, carved flat there and painted as road there`);
  void spilled;

  //Passing no junctions leaves the grids exactly as they were — this is additive.
  const noJ = PN.rasterizeGrids(routes, { n, worldX: WORLD, worldZ: WORLD });
  let diff = 0;
  for(let i = 0; i < noJ.cover.length; i++) if(noJ.cover[i] !== withJ.cover[i]) diff++;
  assert(diff > 0, `the junction really does add cover (${diff} cells)`);
  assert(PN.rasterizeGrids(routes, { n, worldX: WORLD, worldZ: WORLD, junctions: [] }) !== null,
    'and an empty junction list is not a crash');
}

console.log('--- you stand ON the road, not in it ---');
{
  //DANTE, WALKING peaceful-island: knee-deep in a road that looked perfectly solid.
  //
  //A road's surface is DRAWN above the ground it is carved into — the strip clears the
  //terrain's GPU relief by half its amplitude, which on a 0.45 relief material is a quarter of
  //a metre. deriveLive already read the roadbed for slope and friction and took the TERRAIN's
  //height alongside it, so the avatar walked the macro heightfield underneath the cobbles.
  //Nothing caught it because nothing asked what height you stand at when you are on a road.
  const Q = loadALand(['src/js/core/movement.js', 'src/js/runtime/terrain/NavmeshQueryCore.js']);
  const QC = Q.runtime.terrain.NavmeshQueryCore;
  const MV = Q.core.movement;
  const LIFT = 0.245;                       //STRIP_LIFT + 0.45/2, the Path material's own

  const sv = road({});
  const routes = [{ pathId: 'r1', solve: sv, params: { widthM: 6 }, liftM: LIFT }];
  const pathAt = PN.pointSampler(routes);
  assert(!!pathAt, 'the routes answer point queries directly');

  const bed = PS.frameAt(sv, sv.length / 2).y;

  //THE TERRAIN A ROAD ACTUALLY SITS ON. Not the raw hillside: rasterizeCarve cuts the ground
  //flat across the road's full width and ramps it back out over the shoulder, so the terrain
  //under a road IS the roadbed. Handing this the un-carved hill would model a road whose carve
  //never landed — a real case, but one that earns a surface patch and is answered in the branch
  //above, not here.
  const CARVE_OFF = -0.08, SHOULDER = 3;
  const carved = (x, z) => {
    const lat = Math.abs(x - 128);
    if(lat <= 3) return bed + CARVE_OFF;                     //the 6 m road, cut flat
    if(lat >= 3 + SHOULDER) return hill(x, z);
    const u = (lat - 3) / SHOULDER;
    return (bed + CARVE_OFF) + (hill(x, z) - (bed + CARVE_OFF)) * (u * u * (3 - 2 * u));
  };

  const nl = Math.hypot(SLOPE, 1);
  const ctx = {
    getHeightAt: carved,
    getNormalAt: () => ({ x: -SLOPE / nl, y: 1 / nl, z: 0 }),
    getMovementAt: () => MV.resolveMovement({ surfaceType: 'grass' }),
    getPathAt: pathAt,
    surfaces: [],
    refProfile: MV.REFERENCE
  };
  const p = pathAt(128, 120);
  assert(p, 'the sampler finds the road under the avatar');
  near(p.y, bed + LIFT, 1e-6,
    'and reports the road SURFACE, not its bed — the height the strip is actually drawn at');

  const g = QC.groundAt(ctx, 128, 120, { fromY: carved(128, 120) });
  assert(g, 'groundAt answers on the road');
  near(g.y, bed + LIFT, 1e-6,
    `you stand on the drawn road (${g.y.toFixed(3)} m), not on the carved bed under it ` +
    `(${carved(128, 120).toFixed(3)} m) — the difference is what buried the avatar to the knee`);

  //⚠ AND IT MUST NOT BE GATED BY THE STEP-UP. Measured on Dante's world the road's surface sat
  //0.50 m over the terrain, past the 0.45 m a reference profile may climb — and refusing it
  //there is a DEADLOCK, because from down in the road it is further above you than a step and
  //you could never accept it. A road is footing you are standing within the width of, not a
  //ledge you climb.
  const deep = QC.groundAt(ctx, 128, 120, { fromY: carved(128, 120) - 0.49 });
  near(deep.y, bed + LIFT, 1e-6,
    'even standing well below it, which is exactly where the bug leaves you');

  //Beside the road, the terrain is still the answer.
  const off = QC.groundAt(ctx, 160, 120, { fromY: carved(160, 120) });
  near(off.y, carved(160, 120), 1e-6, 'and off the road you stand on the ground, as before');

  //⚠ AND NO KERB OF ITS OWN. Reporting the road's height across a hard band and the terrain a
  //millimetre outside it builds a wall the height of the draw-lift around every road in the
  //world — "I can't get onto the road but I can fall through it. The block is only on one
  //side." The strip's outer columns dive into the dirt; the footing has to dive with them.
  //Walk clean across and check every step is something a person could take.
  //Scoped to the road and its kerb (|lat| <= 4). Beyond that the ground is the carve's own
  //shoulder climbing back onto a 50 degree hillside, which steps 0.35 m at a time all by itself
  //— real, steep, and nothing to do with the road's edge. Measuring across it would drown the
  //quantity under test in the terrain the test deliberately made hostile.
  const EDGE_ZONE = 4;
  let worst = 0, worstAt = 0, sawRoad = false, sawGround = false;
  let prev = null;
  for(let d = -EDGE_ZONE; d <= EDGE_ZONE + 1e-4; d += 0.1){
    const x = 128 + d, zz = 120;
    const g2 = QC.groundAt(ctx, x, zz, { fromY: carved(x, zz) });
    if(prev != null && Math.abs(g2.y - prev) > Math.abs(worst)){ worst = g2.y - prev; worstAt = d; }
    prev = g2.y;
    if(Math.abs(d) < 1.0) sawRoad = sawRoad || Math.abs(g2.y - (bed + LIFT)) < 1e-6;
    if(Math.abs(d) > 3.6) sawGround = sawGround || Math.abs(g2.y - carved(x, zz)) < 1e-6;
  }
  assert(sawRoad && sawGround, 'setup: the traverse crosses the road and reaches the ground beside it');
  assert(Math.abs(worst) < MV.REFERENCE.stepUpM,
    `crossing the road, no step exceeds what a person can climb (worst ${worst.toFixed(3)} m at ` +
    `${worstAt.toFixed(1)} m from the centre, limit ${MV.REFERENCE.stepUpM} m) — a hard-edged ` +
    `band puts the whole draw-lift into one step and walls the road off`);

  //The control: switch on the band instead of blending across its edge, and it IS a wall.
  const hard = (x, z) => { const r = pathAt(x, z); return r ? { state: r.state, y: r.y, tanT: r.tanT } : null; };
  let hardWorst = 0, hp = null;
  for(let d = -EDGE_ZONE; d <= EDGE_ZONE + 1e-4; d += 0.1){
    const x = 128 + d;
    const g3 = QC.groundAt(Object.assign({}, ctx, { getPathAt: hard }), x, 120, { fromY: carved(x, 120) });
    if(hp != null && Math.abs(g3.y - hp) > Math.abs(hardWorst)) hardWorst = g3.y - hp;
    hp = g3.y;
  }
  assert(Math.abs(hardWorst) > Math.abs(worst) * 1.5,
    `(control: without the edge blend the same crossing steps ${hardWorst.toFixed(3)} m in one ` +
    `go — that is the kerb, measured)`);

  //⚠ AND THE SURFACE PATCH BRANCH TOO — it is checked FIRST, so it decides the answer wherever
  //a stretch stands clear enough to earn one, and that is precisely the raised stretches where a
  //road is most obviously a road. Built from the roadbed it re-buried the avatar by the whole
  //draw-lift on exactly those, while the roadbed field beside it had the right answer and never
  //got asked: `via: route:route-2-370879:2:24, SUNK 0.292 m`, straight off Dante's readout.
  {
    const chords = PN.surfaceChords(routes, { terrainAt: () => bed - 2 });   //road stands clear
    assert(chords.length > 0, 'setup: a road standing clear of the ground earns surface chords');
    let worstChord = 0;
    for(const c of chords){
      worstChord = Math.max(worstChord, Math.abs(c.y0 - (PS.frameAt(sv, 0).y + LIFT)) > 1e9 ? 0 : 0);
      //Each chord end must sit at the DRAWN surface of the roadbed it came from.
      const bedAt = (x, zz) => { let b = 0, bd = Infinity;
        for(let i = 0; i < sv.n; i++){ const d = Math.hypot(sv.x[i] - x, sv.z[i] - zz);
          if(d < bd){ bd = d; b = sv.y[i]; } } return b; };
      worstChord = Math.max(worstChord, Math.abs(c.y0 - (bedAt(c.x0, c.z0) + LIFT)));
      worstChord = Math.max(worstChord, Math.abs(c.y1 - (bedAt(c.x1, c.z1) + LIFT)));
    }
    assert(worstChord < 0.05,
      `every surface chord carries the road's DRAWN height (worst ${worstChord.toFixed(3)} m off) ` +
      `— a patch built from the bed sinks you by the lift on every raised stretch`);
  }

  //A DECK IS NOT FOOTING. A bridge span reports state 3 and must never lift you onto itself
  //from underneath — that is a surface patch's job, and walking under a bridge is a thing.
  const deckAt = (x, z) => ({ state: 3, y: hill(x, z) + 8, tanT: 0 });
  const under = QC.groundAt(Object.assign({}, ctx, { getPathAt: deckAt }), 128, 120,
                            { fromY: carved(128, 120) });
  near(under.y, carved(128, 120), 1e-6,
    'you walk UNDER a deck, not on top of it — bridges answer through a surface patch');
}

console.log('--- the road you stand on is the road, to its own edge and its own height ---');
{
  //THE OTHER HALF of the same report. The live fallback rasterized the roadbed into a grid
  //sized to the WORLD (max extent / 4, capped at 1024) — 4 m cells on a 4 km world, describing
  //3 m paths. It does not leave holes along the road (it stamps halfW PLUS the paint blend, so
  //the band is generous, not sparse) and my first reading of it as "patchy" was wrong. What it
  //gets wrong is the two things that matter once the answer decides where your FEET go:
  //
  //  • it calls ground "road" for the whole paint feather, metres past the kerb, so standing on
  //    the grass beside a road would lift you onto the roadbed; and
  //  • its height is one value per cell, so a sloping road is quantised into 4 m steps.
  //
  //Asked of the route directly there is no resolution to lose: the edge is the edge and the
  //height is the profile's own.
  const narrow = PS.solve({
    points: [{ x: 128, y: 0, z: 20 }, { x: 128, y: 0, z: 120 }, { x: 128, y: 0, z: 220 }],
    curve: 'line', sampleHeight: hill,
    params: { widthM: 3, featherM: 2, maxGradePct: 8, maxCutM: 400, maxFillM: 400 }
  });
  const routes = [{ pathId: 'n1', solve: narrow, params: { widthM: 3 }, liftM: 0.245 }];
  const cell = 4, n = Math.round(WORLD / cell);
  const grids = PN.rasterizeGrids(routes, { n, worldX: WORLD, worldZ: WORLD });
  const coarse = PN.gridSampler(grids, { n, worldX: WORLD, worldZ: WORLD });
  const fine = PN.pointSampler(routes);

  //① THE EDGE. A 3 m road ends 1.5 m from its centre.
  const f = PS.frameAt(narrow, narrow.length / 2);
  const at = (d) => ({ x: f.x + f.rightX * d, z: f.z + f.rightZ * d });
  assert(fine(at(1.4).x, at(1.4).z), 'on the road 1.4 m from its centre');
  assert(!fine(at(2.2).x, at(2.2).z), 'and off it at 2.2 m, past the 1.5 m kerb');
  assert(!!coarse(at(2.2).x, at(2.2).z),
    '(control: the coarse grid still calls 2.2 m out "road" — it stamps the paint feather too, ' +
    'so standing on the grass beside a road would lift you onto the roadbed)');

  //② THE HEIGHT. Needs a road that CLIMBS — the one above is benched across the hillside and
  //runs dead level, which no amount of quantisation can get wrong. This one runs straight up a
  //10% ramp, which is an ordinary road on ordinary ground.
  const ramp = (_x, z) => 0.10 * z;
  const climb = PS.solve({
    points: [{ x: 128, y: 0, z: 20 }, { x: 128, y: 0, z: 120 }, { x: 128, y: 0, z: 220 }],
    curve: 'line', sampleHeight: ramp,
    params: { widthM: 3, featherM: 2, maxGradePct: 15, maxCutM: 400, maxFillM: 400 }
  });
  const cRoutes = [{ pathId: 'c1', solve: climb, params: { widthM: 3 }, liftM: 0.245 }];
  const cGrids = PN.rasterizeGrids(cRoutes, { n, worldX: WORLD, worldZ: WORLD });
  const cCoarse = PN.gridSampler(cGrids, { n, worldX: WORLD, worldZ: WORLD });
  const cFine = PN.pointSampler(cRoutes);
  let worstFine = 0, worstCoarse = 0, steps = 0;
  for(let s2 = 8; s2 < climb.length - 8; s2 += 0.5){
    const p = PS.frameAt(climb, s2);
    const want = p.y + 0.245;
    const a = cFine(p.x, p.z), b = cCoarse(p.x, p.z);
    if(a) worstFine = Math.max(worstFine, Math.abs(a.y - want));
    if(b) worstCoarse = Math.max(worstCoarse, Math.abs(b.y + 0.245 - want));
    steps++;
  }
  assert(worstFine < 0.02,
    `and its height is the roadbed's own, everywhere along it (worst ${worstFine.toFixed(3)} m ` +
    `over ${steps} steps)`);
  assert(worstCoarse > worstFine * 3,
    `(control: one value per ${cell} m cell is out by up to ${worstCoarse.toFixed(3)} m on the ` +
    `same road — a slope quantised into cell-sized steps)`);

  //③ And it is cheap enough to ask every frame: memory follows the ROADS, not the world.
  const t0 = Date.now();
  for(let k = 0; k < 20000; k++) fine(128 + (k % 9) - 4, 20 + (k % 200));
  assert(Date.now() - t0 < 250, `20k point queries in ${Date.now() - t0} ms`);
}

finish('check-path-nav');
