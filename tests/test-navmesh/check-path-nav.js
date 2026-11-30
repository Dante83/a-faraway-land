//check-path-nav — the paths↔navmesh seam: a road you can see is a road you can stand on.
//
//THE BUG THIS PINS. The editor gathered roadbed grids and deck chords out of its live solve
//cache; a compiled build has no such cache, and live derivation was explicitly terrain-only.
//So unless someone had exported a navmesh bake, every path in every shipped world was a
//ghost — the road drew, and you fell through it. PathNav is the shared answer both ends now
//go through, so these checks drive it the way each end does and assert they agree.
const { loadALand, assert, near, finish } = require('./common');
//⚠⚠ THE MESH BUILDER'S OWN BASE SAMPLER, DRIVEN FROM NODE. The checks below used to say the
//walk height is `solve.y + lift` — which is the navmesh's formula restated, so they could only
//ever confirm that PathNav agreed with itself. A road's DRAWN surface is
//`solve.y + surfaceOffsetM·endFade + lift`, and the middle term (DEFAULT −0.08 m) was missing
//from every navmesh product for as long as they existed: the avatar stood 8 cm over the stones
//on every road in every world and no test could see it. Pinning against RouteMeshBuilder's real
//`_baseSampler` — the function a compiled build reconstructs each ribbon with — is the same
//two-ends-one-identity trick check-route-export already uses for the carve.
const RMB = require('../test-paths/common').loadMeshBuilder();
const drawnBase = (sv) => RMB.baseSamplerForTest(sv, null);

//⚠ PathJunction GOES IN THE SAME NAMESPACE AS PathNav. PathNav reaches for it at call time
//(`ALand.runtime.terrain.PathJunction`) and null-checks it, so loading it into a namespace of
//its own — which this file used to do — leaves every junction branch in PathNav silently
//UNREACHABLE: the discs never fire in pointSampler and rasterizeGrids stamps a plain circle
//instead of the junction's region. The tests below passed either way, which is the tell.
const A = loadALand(['src/js/core/curve.js', 'src/js/runtime/terrain/PathSolve.js',
                     'src/js/runtime/terrain/PathJunction.js',
                     'src/js/runtime/terrain/PathNav.js']);
const PS = A.runtime.terrain.PathSolve;
const PN = A.runtime.terrain.PathNav;
const PJ = A.runtime.terrain.PathJunction;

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
  //A PAINTED road (textureAs 'paint', no kit) draws nothing above the ground, so the same bed
  //flying over the same dip is a stale solve, not an embankment: no invisible ramp (David,
  //2026-11-29, sunken-shores: "bounced up into the air as if the road pushed them up").
  const painted = [{ pathId: 'r1', solve: sv, params: { widthM: 6, surface: 'texture', textureAs: 'paint', materialId: 'Dirt' } }];
  assert(PN.paintOnly(painted[0]) && !PN.paintOnly(routes[0]), 'paintOnly tells a painted road from a drawn one');
  assert(PN.surfaceChords(painted, { terrainAt: dip }).length === 0,
    'a painted road whose bed stands clear of the ground earns NO patch');
  const ps = PN.pointSampler(painted)(130, 128);
  assert(ps && ps.paint === true && Math.abs(Math.hypot(ps.tx, ps.tz) - 1) < 1e-6,
    'its point samples say paint and carry the road\'s unit tangent');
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
  assert(decks.every(c => c.tag === 'wood'), 'an untagged deck still falls back to wood');

  //A DECK SOUNDS LIKE WHAT IT IS BUILT OF (David, 2026-11-26: running a bridge played dirt).
  //The route's own tags win over the constants, and a raised approach keeps the road's.
  const stoneDeck = PN.surfaceChords([Object.assign({}, routes[0], { tag: 'gravel', deckTag: 'stone' })],
                                     { terrainAt: (x, z) => gully(x, z) - 2 });
  assert(stoneDeck.filter(c => c.state === 'bridge').every(c => c.tag === 'stone'),
    'a stone kit\'s deck patches are tagged stone, not wood');
  const raised = stoneDeck.filter(c => c.state !== 'bridge');
  assert(raised.length > 0 && raised.every(c => c.tag === 'gravel'),
    `a raised approach carries the road material's tag, not 'default' (${raised.length} patches)`);
  const stripOnly = PN.surfaceChords([Object.assign({}, routes[0], { tag: 'stone' })], { terrainAt: () => 0 });
  assert(stripOnly.filter(c => c.state === 'bridge').every(c => c.tag === 'stone'),
    'a kit-less deck is made of its strip, so it takes the strip material\'s tag');

  //And footTagsFor — the one answer both the editor bake and a build ask — reads the kit.
  const RMBf = require('../test-paths/common').loadMeshBuilder();
  const dir = { materialLibrary: { materials: [{ name: 'cobble', surfaceType: 'gravel' }],
                                   getIndex: (n) => n === 'cobble' ? 0 : undefined } };
  const assets = { plank: { config: { surfaceType: 'stone' } }, pier: { config: { surfaceType: 'rock' } },
                   rail: { config: {} } };
  const ft = RMBf.footTagsFor(dir, { params: { materialId: 'cobble' },
    placements: [{ assetId: 'plank' }, { assetId: 'plank' }, { assetId: 'rail' }, { assetId: 'rail' },
                 { assetId: 'rail' }, { assetId: 'pier', pier: true }, { assetId: 'pier', pier: true },
                 { assetId: 'pier', pier: true }, { assetId: 'pier', pier: true }] }, (id) => assets[id]);
  assert(ft.tag === 'gravel', `the strip tag comes off the road material (${ft.tag})`);
  assert(ft.deckTag === 'stone', `the deck tag is the most-laid TAGGED, non-pier kit piece (${ft.deckTag})`);
  const ftMap = RMBf.footTagsFor({ mapJson: { materials: [{ name: 'cobble', surfaceType: 'gravel' }] } },
                                 { params: { materialId: 'cobble' } }, null);
  assert(ftMap.tag === 'gravel' && ftMap.deckTag === 'gravel',
    'no library: map.json answers, and a kit-less deck takes the strip tag');
  assert(ft.movement && ft.movement.animTag === 'gravel', 'and the road\'s FOOTING is its strip material\'s movement');
  const ftOver = RMBf.footTagsFor({ mapJson: { materials: [{ name: 'c', surfaceType: 'stone', movement: { sinkDepthM: 0.002 } }] } },
                                  { params: { materialId: 'c' } }, null);
  near(ftOver.movement.sinkDepthM, 0.002, 1e-12, 'with the material\'s own movement overrides honoured');
  const none = RMBf.footTagsFor(null, { params: {} }, null);
  assert(none.tag === null && none.deckTag === null && none.movement === null,
    'nothing set → null (PathNav falls back to its constants, the bake to the terrain)');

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
  //The cap is built at `PathJunction.heightAt + surfaceOffsetM + lift`, and the offset is the
  //WIDEST arm's — the trunk here (8 m against the branch's 5 m). It is the shipped default
  //−0.08 m, which is precisely the term the discs used to drop.
  const capOff = trunk.params.surfaceOffsetM;
  near(capOff, -0.08, 1e-9, 'setup: the widest arm is sunk by the default offset');
  const at = sample(js[0].x, js[0].z);
  assert(at != null, 'the centre of the junction reads as walkable ground');
  near(at.y, js[0].y + capOff, 1e-3,
    'and at the junction\'s own agreed SURFACE — heightAt plus the widest arm\'s offset, which ' +
    'is what _capArrays lays the cap at');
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
  assert(PN.rasterizeGrids(routes, { n, worldX: WORLD, worldZ: WORLD, junctions: [] }) !== null,
    'and an empty junction list is not a crash');
  //⚠ AND IT ADDS NO COVER ON THIS FIXTURE, WHICH IS CORRECT AND USED TO BE ASSERTED BACKWARDS.
  //A T of an 8 m road and a 5 m one has its whole REGION inside the arms' own full-cover
  //ribbons (rasterizeGrids does not trim the arms), so the disc changes ownership, not extent.
  //The old check demanded new cells and passed only because PathJunction was loaded into a
  //namespace PathNav could not see, so `contains` was skipped and a plain CIRCLE got stamped —
  //a control that measured the test's own wiring.
  let diff = 0;
  for(let i = 0; i < noJ.cover.length; i++) if(noJ.cover[i] !== withJ.cover[i]) diff++;
  assert(diff === 0, `the junction's region lies inside its own arms here (${diff} cells differ)`);
  //So prove ownership the way that cannot be confused with the arms: move the junction's
  //surface and watch the middle of the crossing follow IT, not the roads through it.
  const raised = PN.rasterizeGrids(routes, { n, worldX: WORLD, worldZ: WORLD,
    junctions: [Object.assign({}, js[0], { y: js[0].y + 3, gradeX: 0, gradeZ: 0 })] });
  const atR = PN.gridSampler(raised, { n, worldX: WORLD, worldZ: WORLD })(js[0].x, js[0].z);
  //Not exactly +3: PathJunction.heightAt WARPS the junction's surface back to each arm, so a
  //cell a metre off the hub is already easing toward the roads. Well clear of them is the
  //claim, and it is the whole claim.
  assert(atR.y > js[0].y + 2.5,
    `the cells inside the junction are written by the DISC, not by the arms crossing there ` +
    `(${atR.y.toFixed(2)} m against the arms' ${js[0].y.toFixed(2)} m)`);

  //⚠⚠ AND THE CAP CARRIES THE DRAW-LIFT, IN BOTH PRODUCTS. A cap is BUILT at `ground + lift`
  //(RouteMeshBuilder._capArrays.surfaceY) exactly as a ribbon is. rasterizeGrids stamped the
  //bare bed, so a world that BAKED its navmesh buried the avatar by the whole lift in the
  //middle of every crossing while the roads either side of it were right — and nothing here
  //could see it, because the fixture above passes no liftM at all and 0 == 0.
  //
  //The two products are pinned TOGETHER rather than each against a restatement of its own
  //formula: the bake grid and the live point sampler are two answers to one question, and the
  //failure was that they were two different answers.
  const LIFT_J = 0.245;
  const lifted = routes.map(r => Object.assign({}, r, { liftM: LIFT_J }));
  const gL = PN.rasterizeGrids(lifted, { n, worldX: WORLD, worldZ: WORLD, junctions: js });
  const sampleL = PN.gridSampler(gL, { n, worldX: WORLD, worldZ: WORLD });
  const atL = sampleL(js[0].x, js[0].z);
  assert(atL != null, 'the lifted junction is still walkable');
  near(atL.y, js[0].y + capOff + LIFT_J, 1e-3,
    `the BAKE stamps the cap's drawn surface (${atL.y.toFixed(3)} m), not its bed ` +
    `(${js[0].y.toFixed(3)} m) — the gap is the avatar's knees`);
  const liveJ = PN.pointSampler(lifted, { junctions: js })(js[0].x, js[0].z);
  assert(liveJ != null, 'and the live sampler answers there too');
  near(liveJ.y, atL.y, 1e-3,
    'and both products agree at the junction — a baked world and a bake-less one put the ' +
    'avatar on the same cap');

  //A route whose solve is degenerate is skipped when the lanes are built, so a lane index is
  //NOT a route index — the arm lookup used to walk `lanes.length` while indexing `routes[]`
  //and from the first skipped route onward it read the wrong road's lift (or none).
  //Put the lift on the LAST route only, so an off-by-one that stops short never sees it.
  const withDud = [{ pathId: 'dud', solve: { n: 0, x: [], z: [], y: [], s: [], length: 0 },
                     params: { widthM: 3 }, liftM: 0 },
                   Object.assign({}, routes[0], { liftM: 0 }),
                   Object.assign({}, routes[1], { liftM: LIFT_J })];
  const liveDud = PN.pointSampler(withDud, { junctions: js })(js[0].x, js[0].z);
  assert(liveDud != null, 'a degenerate route does not take the junction down with it');
  near(liveDud.y, js[0].y + capOff + LIFT_J, 1e-3,
    'and the junction still reads ITS OWN arms\' lift, not whichever route the index landed on');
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
  //The surface the ribbon is actually built at, from the builder itself.
  const drawnMid = drawnBase(sv)(sv.length / 2) + LIFT;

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
  near(drawnMid, carved(128, 120) + LIFT, 1e-6,
    'setup: the fixture\'s carved ground IS what the builder reconstructs — a road sunk by its ' +
    'own default surfaceOffsetM, which is what the terrain under a road really looks like');

  const p = pathAt(128, 120);
  assert(p, 'the sampler finds the road under the avatar');
  near(p.y, drawnMid, 1e-6,
    'and reports the road SURFACE, not its bed — the height the strip is actually drawn at');

  const g = QC.groundAt(ctx, 128, 120, { fromY: carved(128, 120) });
  assert(g, 'groundAt answers on the road');
  near(g.y, drawnMid, 1e-6,
    `you stand on the drawn road (${g.y.toFixed(3)} m), not on the carved bed under it ` +
    `(${carved(128, 120).toFixed(3)} m) — the difference is what buried the avatar to the knee`);

  //⚠ AND IT MUST NOT BE GATED BY THE STEP-UP. Measured on Dante's world the road's surface sat
  //0.50 m over the terrain, past the 0.45 m a reference profile may climb — and refusing it
  //there is a DEADLOCK, because from down in the road it is further above you than a step and
  //you could never accept it. A road is footing you are standing within the width of, not a
  //ledge you climb.
  const deep = QC.groundAt(ctx, 128, 120, { fromY: carved(128, 120) - 0.49 });
  near(deep.y, drawnMid, 1e-6,
    'even standing well below it, which is exactly where the bug leaves you');

  //Beside the road, the terrain is still the answer.
  const off = QC.groundAt(ctx, 160, 120, { fromY: carved(160, 120) });
  near(off.y, carved(160, 120), 1e-6, 'and off the road you stand on the ground, as before');

  //⚠ THE ROAD'S NORMAL, NOT THE CLIFF'S (2026-11-29: "a road on a steep incline … throws me
  //rapidly backwards as if it were the navmesh of the cliff"). The terrain normal under this road
  //is the 50° hillside it was benched into; a body standing on the road must be told the ROAD's
  //slope — level across, its own grade along — or it slides down the fall line off the road.
  {
    const rctx = Object.assign({}, ctx, { getRoadAt: pathAt });
    const gr = QC.groundAt(rctx, 128, 120, { fromY: carved(128, 120) });
    const rp = pathAt(128, 120);
    assert(rp && rp.gx != null && rp.gz != null, 'the road sampler carries the road\'s own gradient');
    const want = Math.hypot(rp.gx, 1, rp.gz);
    near(gr.normal.y, 1 / want, 1e-6,
      `on the road the normal is the road's (y ${gr.normal.y.toFixed(3)}), not the 50° hillside's (y ${(1 / nl).toFixed(3)})`);
    assert(Math.abs(gr.normal.x) < 0.05, 'and it does not lean down the fall line off the side of the road (x ' + gr.normal.x.toFixed(3) + ')');
    const go = QC.groundAt(rctx, 160, 120, { fromY: carved(160, 120) });
    near(go.normal.x, -SLOPE / nl, 1e-6, 'off the road the hillside\'s normal is untouched');
  }

  //STAIRS ARE THEIR TREADS, live as baked (2026-11-29: sliding off painted steps). A real Stairs
  //route straight up the 50° hillside: its profile between samples is the average climb.
  {
    const svS = PS.solve({ points: [{ x: 90, y: 0, z: 200 }, { x: 150, y: 0, z: 200 }], curve: 'line', sampleHeight: hill,
                           params: { widthM: 3, forceState: 'stairs', maxGradePct: 0, autoStairs: false, autoBridge: false } });
    assert(svS && svS.spans.some(sp => sp.state === 'stairs'), 'setup: the route solves as stairs');
    const smpS = PN.pointSampler([{ pathId: 'st', solve: svS, params: svS.params }]);
    const ps = smpS(120, 200);
    assert(ps && ps.state === 2, 'the sampler finds the stairs');
    assert(ps.tanT === 0 && ps.gx === 0 && ps.gz === 0, 'stairs report the slope of their treads: flat (tanT ' + ps.tanT + ')');
    const sctx = { getHeightAt: hill, getNormalAt: () => ({ x: -SLOPE / nl, y: 1 / nl, z: 0 }),
                   getMovementAt: () => MV.resolveMovement({ surfaceType: 'grass' }), getPathAt: smpS, getRoadAt: smpS,
                   surfaces: [], refProfile: MV.REFERENCE };
    const nvS = QC.navmeshAt(sctx, 120, 200);
    assert(nvS.traction > 0.9 && nvS.slideMag === 0, 'and the live navmesh lets you climb them (traction ' + nvS.traction.toFixed(2) + ', slide ' + nvS.slideMag + ')');
  }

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
    if(Math.abs(d) < 1.0) sawRoad = sawRoad || Math.abs(g2.y - drawnMid) < 1e-6;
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
      const base = drawnBase(sv);
      const bedAt = (x, zz) => { let bs = 0, bd = Infinity;
        for(let i = 0; i < sv.n; i++){ const d = Math.hypot(sv.x[i] - x, sv.z[i] - zz);
          if(d < bd){ bd = d; bs = sv.s[i]; } } return base(bs); };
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

  //A ROAD SOUNDS LIKE THE ROAD (David, 2026-11-26): the ground here is painted grass, the road
  //is cobbles. getRoadAt is offered even beside a bake, because a bake never says which road.
  {
    const roadAt = PN.pointSampler([Object.assign({}, routes[0], { tag: 'stone' })]);
    const rctx = Object.assign({}, ctx, { getRoadAt: roadAt });
    const plain = QC.groundAt(ctx, 128, 120, { fromY: carved(128, 120) });
    assert(plain.animTag === 'grass', `control: an untagged road still plays the paint under it (${plain.animTag})`);
    const onRoad = QC.groundAt(rctx, 128, 120, { fromY: carved(128, 120) });
    assert(onRoad.animTag === 'stone' && onRoad.roadTag === 'stone',
      `the middle of a stone road plays stone, not the grass it was cut through (${onRoad.animTag})`);
    near(onRoad.y, plain.y, 1e-9, 'and only the SOUND changes: the footing height is untouched');
    assert(onRoad.traction === plain.traction && onRoad.sinkM === plain.sinkM &&
           JSON.stringify(onRoad.movement) === JSON.stringify(plain.movement),
      'traction, sink and the movement struct are exactly what they were');
    //The strip dives into the dirt over its last PathNav.EDGE_M; the tag follows the dominant footing.
    const atLat = (d) => QC.groundAt(rctx, 128 + d, 120, { fromY: carved(128 + d, 120) }).animTag;
    assert(atLat(3 + PN.EDGE_M * 0.1) === 'stone', 'at the lip, still mostly road: stone');
    assert(atLat(3 + PN.EDGE_M * 0.9) === 'grass', 'where the strip has dived into the verge it is grass again');
    const off2 = QC.groundAt(rctx, 160, 120, { fromY: carved(160, 120) });
    assert(off2.animTag === 'grass' && off2.roadTag === undefined, 'off the road it is the paint, as ever');
    const underDeck = QC.groundAt(Object.assign({}, ctx, { getRoadAt: (x, z) => ({ state: 3, w: 1, tag: 'wood' }) }),
                                  128, 120, { fromY: carved(128, 120) });
    assert(underDeck.animTag === 'grass', 'standing UNDER a deck you hear the ground, not the planks overhead');
  }
}

console.log('--- every navmesh product agrees with the ribbon that is drawn ---');
{
  //⚠⚠ THE BUG DANTE SAW: Liam's boots in mid-air over the slabs, by 8 cm, on every road.
  //
  //A road's surface is `roadbed + surfaceOffsetM·endFade + lift`. `surfaceLiftFor` was made ONE
  //definition years of rounds ago; the OFFSET never was, and all three navmesh producers simply
  //used `solve.y`. surfaceOffsetM DEFAULTS TO −0.08 m — a road is sunk into its own bed unless
  //you say otherwise — so out of the box the walk surface stood 8 cm above the stones
  //everywhere, in the editor and in a build alike, independent of lod and of whether the carve
  //had landed. It is now PathSolve.surfaceOffsetAt and everyone reads it.
  //
  //Driven from BOTH ends: the wanted height comes from RouteMeshBuilder's own `_baseSampler`
  //(what a compiled build reconstructs every ribbon with), never from a restatement of PathNav's
  //arithmetic — which is the only reason this went unseen.
  const LIFT = 0.245;
  const gridWorst = [];
  for(const off of [-0.08, 0.3, 0]){
    const sv = PS.solve({
      points: [{ x: 128, y: 0, z: 20 }, { x: 128, y: 0, z: 120 }, { x: 128, y: 0, z: 220 }],
      curve: 'line', sampleHeight: (_x, z) => 0.06 * z,
      params: { widthM: 6, featherM: 2, surfaceOffsetM: off,
                maxGradePct: 15, maxCutM: 400, maxFillM: 400 }
    });
    const routes = [{ pathId: 'r', solve: sv, params: { widthM: 6 }, liftM: LIFT }];
    const base = RMB.baseSamplerForTest(sv, null);
    const pt = PN.pointSampler(routes);
    const n = 256;
    const grid = PN.gridSampler(PN.rasterizeGrids(routes, { n, worldX: WORLD, worldZ: WORLD }),
                                { n, worldX: WORLD, worldZ: WORLD });
    //Mid-route, where the end fade is 1 and the only term in play is the offset itself.
    let worstPt = 0, worstGrid = 0, took = 0;
    for(let at = 30; at < sv.length - 30; at += 1){
      const f = PS.frameAt(sv, at);
      const want = base(at) + LIFT;
      const a = pt(f.x, f.z), b = grid(f.x, f.z);
      if(a){ worstPt = Math.max(worstPt, Math.abs(a.y - want)); took++; }
      if(b) worstGrid = Math.max(worstGrid, Math.abs(b.y - want));
    }
    assert(took > 50, `setup: sampled the road in earnest at offset ${off} m (${took} points)`);
    assert(worstPt < 1e-4,
      `pointSampler puts the avatar on the drawn ribbon at surfaceOffsetM ${off} m ` +
      `(worst ${worstPt.toFixed(4)} m) — the live answer a bake-less build walks on`);
    //⚠ THE BAKE GRID CANNOT BE HELD TO THE SAME TOLERANCE — it is one value per cell on a
    //sloping road, so a couple of cells of stair-stepping is the floor and has nothing to do
    //with the offset. The cross-offset check below is what actually catches a bias.
    gridWorst.push(worstGrid);
    assert(worstGrid < 0.15,
      `and the BAKE writes the same surface (worst ${worstGrid.toFixed(4)} m, which is cell ` +
      `quantisation) at ${off} m`);
  }
  //⚠⚠ THE ONE THAT WOULD HAVE CAUGHT IT. A missing offset term is a CONSTANT bias, so it moves
  //with surfaceOffsetM while cell quantisation does not. Identical worst-cases across three very
  //different offsets means there is nothing offset-shaped left in the grid; before the fix these
  //read 0.080 / 0.300 / 0.000 — the setting itself, printed straight out.
  near(gridWorst[0], gridWorst[1], 1e-6,
    `the bake's error does not follow surfaceOffsetM (${gridWorst.map(v => v.toFixed(4)).join(' / ')} ` +
    `at −0.08 / +0.30 / 0 m) — quantisation is blind to it, a dropped term is not`);
  near(gridWorst[1], gridWorst[2], 1e-6, 'and the same at a zero offset, which is the trivial case');

  //THE CONTROL, and it is the shipped default: drop the term and the avatar floats by exactly
  //the offset. Stated as a measurement so a future reader knows what 8 cm looks like.
  {
    const sv = PS.solve({
      points: [{ x: 128, y: 0, z: 20 }, { x: 128, y: 0, z: 220 }],
      curve: 'line', sampleHeight: () => 10,
      params: { widthM: 6, featherM: 2, maxGradePct: 15, maxCutM: 400, maxFillM: 400 }
    });
    near(sv.params.surfaceOffsetM, -0.08, 1e-9,
      '(control: a road nobody configured is sunk 0.08 m into its own bed by default — this is ' +
      'not an exotic setting, it is every road)');
    const at = sv.length / 2;
    const drawn = RMB.baseSamplerForTest(sv, null)(at);
    near(PS.frameAt(sv, at).y - drawn, 0.08, 1e-6,
      '(control: so the old `solve.y` answer stood 0.080 m above the ribbon — the gap in the ' +
      'screenshot, on every road in the world)');
  }
}

console.log('--- a road runs out under the grass, and so does its footing ---');
{
  //⚠ THE RIBBON DIVES AT AN OPEN ROUTE'S ENDS by `(1 − endFade)·(STRIP_SKIRT + sinkM)` — 0.45 m
  //and up — so the road disappears under the terrain instead of stopping on a blunt full-width
  //cross-section. NO NAVMESH PRODUCT MODELLED THAT AT ALL, so for the whole life of the feature
  //the footing near every open road end stood up to half a metre over a ribbon that was already
  //buried. Closed loops have no ends, which is why Dante's world never showed it.
  const LIFT = 0.245, DIVE = 0.45;
  const sv = PS.solve({
    points: [{ x: 128, y: 0, z: 20 }, { x: 128, y: 0, z: 120 }, { x: 128, y: 0, z: 220 }],
    curve: 'line', sampleHeight: () => 10,
    params: { widthM: 6, featherM: 2, endFadeM: 12, maxGradePct: 15, maxCutM: 400, maxFillM: 400 }
  });
  assert(!sv.closed && PS.endFade(sv) != null, 'setup: an OPEN route, so it has ends to fade');
  const routes = [{ pathId: 'r', solve: sv, params: { widthM: 6 }, liftM: LIFT, diveM: DIVE }];
  const base = RMB.baseSamplerForTest(sv, null);
  const pt = PN.pointSampler(routes);

  //Mid-route nothing has changed: the dive is zero wherever endFade is 1.
  const mid = PS.frameAt(sv, sv.length / 2);
  near(pt(mid.x, mid.z).y, base(sv.length / 2) + LIFT, 1e-6,
    'away from the ends the footing is exactly where it was — the dive is zero there');

  //At the very end the ribbon is a full DIVE under its bed, and the footing goes with it.
  const end = PS.frameAt(sv, 0);
  const atEnd = pt(end.x, end.z);
  assert(atEnd, 'the sampler still answers at the route\'s end');
  near(atEnd.y, base(0) + LIFT - DIVE, 1e-6,
    `the footing dives with the ribbon (${atEnd.y.toFixed(3)} m, ${DIVE} m under its bed) — ` +
    `without this it stood ${DIVE.toFixed(2)} m over a road that is drawn below the grass`);

  //AND THAT IS THE POINT OF IT: once the road's surface is under the terrain, groundAt stops
  //preferring it and you simply walk onto the grass, which is what the ribbon is drawn as doing.
  const Q = loadALand(['src/js/core/movement.js', 'src/js/runtime/terrain/NavmeshQueryCore.js']);
  const MV = Q.core.movement;
  const ctx = {
    getHeightAt: () => 10, getNormalAt: () => ({ x: 0, y: 1, z: 0 }),
    getMovementAt: () => MV.resolveMovement({ surfaceType: 'grass' }),
    getPathAt: pt, surfaces: [], refProfile: MV.REFERENCE
  };
  const gEnd = Q.runtime.terrain.NavmeshQueryCore.groundAt(ctx, end.x, end.z, { fromY: 10 });
  near(gEnd.y, 10, 1e-6,
    'so at the very end you stand on the TERRAIN — the road has run out, and the footing knows it');
  const gMid = Q.runtime.terrain.NavmeshQueryCore.groundAt(ctx, mid.x, mid.z, { fromY: 10 });
  near(gMid.y, pt(mid.x, mid.z).y, 1e-6,
    `(control: and mid-route you are still ON the road, ${(gMid.y - 10).toFixed(3)} m over the ` +
    `same flat terrain — so the check above is the fade, not a sampler that stopped answering)`);

  //Sink deepens the tuck, and the navmesh takes it from the same function the mesh does.
  near(RMB.endDiveFor({ sinkM: 0.2 }) - RMB.endDiveFor({}), 0.2, 1e-9,
    'endDiveFor carries sinkM — one definition, read by the ribbon and the footing alike');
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
    const want = drawnBase(climb)(s2) + 0.245;
    const a = cFine(p.x, p.z), b = cCoarse(p.x, p.z);
    if(a) worstFine = Math.max(worstFine, Math.abs(a.y - want));
    if(b) worstCoarse = Math.max(worstCoarse, Math.abs(b.y - want));
    steps++;
  }
  assert(worstFine < 0.02,
    `and its height is the roadbed's own, everywhere along it (worst ${worstFine.toFixed(3)} m ` +
    `over ${steps} steps)`);
  //⚠ THIS CONTROL USED TO BE UNFAILABLE. It compared `b.y + 0.245` against a `want` that
  //already carried the lift, so a constant 0.245 m sat in `worstCoarse` whatever the grid did —
  //the control passed on the constant, not on the quantisation it names. Both sides read the
  //same surface now, so the number below is the cell-stepping and nothing else.
  assert(worstCoarse > worstFine * 3 && worstCoarse > 0.05,
    `(control: one value per ${cell} m cell is out by up to ${worstCoarse.toFixed(3)} m on the ` +
    `same road — a slope quantised into cell-sized steps, against ${worstFine.toFixed(3)} m ` +
    `asking the route directly)`);

  //③ And it is cheap enough to ask every frame: memory follows the ROADS, not the world.
  const t0 = Date.now();
  for(let k = 0; k < 20000; k++) fine(128 + (k % 9) - 4, 20 + (k % 200));
  assert(Date.now() - t0 < 250, `20k point queries in ${Date.now() - t0} ms`);
}

console.log('--- a road is its own ground: a stone street over a bog does not sink ---');
{
  //David, 2026-11-26: roads sounded right but still sank like the field under them, and took
  //its prints. Flat bog, a stone road straight across it.
  const Q = loadALand(['src/js/core/movement.js', 'src/js/runtime/terrain/NavmeshQueryCore.js']);
  const QC = Q.runtime.terrain.NavmeshQueryCore;
  const MV = Q.core.movement;
  const stone = MV.resolveMovement({ surfaceType: 'stone' });
  const flatAt = () => 0;
  const sv = PS.solve({ points: [{ x: 128, y: 0, z: 20 }, { x: 128, y: 0, z: 220 }], curve: 'line',
                        sampleHeight: flatAt, params: { widthM: 6, featherM: 2 } });
  const route = { pathId: 'st', solve: sv, params: { widthM: 6 }, tag: 'stone', footing: stone };
  const bogCtx = {
    getHeightAt: flatAt, getNormalAt: () => ({ x: 0, y: 1, z: 0 }),
    getMovementAt: () => MV.resolveMovement({ surfaceType: 'mud' }),
    surfaces: [], refProfile: MV.REFERENCE
  };
  const roadAt = PN.pointSampler([route]);
  const live = Object.assign({}, bogCtx, { getPathAt: roadAt, getRoadAt: roadAt });

  //LIVE (a build with no bake).
  const bare = QC.groundAt(bogCtx, 128, 120, { fromY: 0 });
  const onRoad = QC.groundAt(live, 128, 120, { fromY: 0 });
  assert(bare.sinkM > 0.15 && bare.movement.animTag === 'mud', `control: the bog sinks ${bare.sinkM.toFixed(3)} m`);
  near(onRoad.sinkM, MV.sinkFor(stone, MV.REFERENCE), 1e-9, 'live: on the road you sink like stone');
  assert(onRoad.movement.animTag === 'stone' && onRoad.movement.squish === stone.squish,
    'and the struct a footprint stamps from is the road\'s');
  assert(onRoad.zone === 0, `the road is walking ground, not deep-sink (zone ${onRoad.zone})`);
  const beside = QC.groundAt(live, 140, 120, { fromY: 0 });
  assert(beside.movement.animTag === 'mud' && beside.sinkM > 0.15, 'step off the road and it is bog again');
  const lip = QC.groundAt(live, 128 + 3 + PN.EDGE_M * 0.9, 120, { fromY: 0 });
  assert(lip.movement.animTag === 'mud', 'where the strip has dived into the verge the bog has it');

  //BAKED: the tile has the road's sink, but no material. A HEAVIER body rescales the sink — from
  //the road's movement, or it gets the bog back through the road.
  const big = Object.assign({}, MV.REFERENCE, { massKg: 140 });
  const tileSink = MV.sinkFor(stone, MV.REFERENCE);
  const navAt = () => ({ traction: 1, slideMag: 0, sinkM: tileSink, zone: 0, flags: 16 });
  const bakedNo = QC.navmeshAt(Object.assign({}, bogCtx, { navAt }), 128, 120, big);
  const baked = QC.navmeshAt(Object.assign({}, bogCtx, { navAt, getRoadAt: roadAt }), 128, 120, big);
  assert(bakedNo.sinkM > 0.15, `control: without the road's footing the rescale hands a big body the bog (${bakedNo.sinkM.toFixed(3)} m)`);
  near(baked.sinkM, MV.sinkFor(stone, big), 1e-9, 'with it, a big body sinks like a big body on stone');
  assert(baked.movement.animTag === 'stone', 'and stamps stone prints');

  //THE BAKE'S GRIDS carry the same footing, and a junction cap takes its widest arm's.
  const grids = PN.rasterizeGrids([route], { n: 128, worldX: WORLD, worldZ: WORLD });
  const ci = Math.floor(120 / 2) * 128 + Math.floor(128 / 2);
  near(grids.sink[ci], stone.sinkDepthM, 1e-9, 'rasterizeGrids writes the road\'s sink on its cells');
  assert(Number.isNaN(grids.sink[Math.floor(120 / 2) * 128 + 10]), 'and NaN off the road (keep the terrain\'s)');
  const bare2 = PN.rasterizeGrids([Object.assign({}, route, { footing: null })], { n: 128, worldX: WORLD, worldZ: WORLD });
  assert(Number.isNaN(bare2.sink[ci]), 'a road that names no footing writes NaN even on its own cells');
}

finish('check-path-nav');
