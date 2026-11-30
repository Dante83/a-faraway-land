//check-surfaces — the multi-level pass:
//  1. a yawed walkable-top box → a patch at box top, valid inside the rotated rect,
//     NaN at the swept-AABB corners; the ground beneath flags DECK_ABOVE
//  2. a collider soup (two-pitch roof with a hole) → top-most-y patch, hole preserved
//  3. a bridge deck chord → a ribbon lerping y0→y1, width respected
//  4. near-ground cells trimmed (terrain owns ramps/abutment feet)
//  5. edges: border runs annotated with dropM/landingY/climbable, merged into few runs
//  6. multi-level getGroundAt through NavmeshRuntime surfaces: fromY on the ground
//     stays on the ground beside a tall roof; fromY on the roof stands on the roof;
//     big step-up climbs, small can't
const { loadALand, flat, assert, near, finish } = require('./common');

global.THREE = new Proxy({}, { get: () => function(){ return { set(){ return this; } }; } });

const ALand = loadALand([
  'src/js/core/movement.js',
  'src/js/runtime/terrain/NavmeshBake.js',
  'src/js/runtime/terrain/NavmeshQueryCore.js',
  'src/js/runtime/director/NavmeshRuntime.js'
]);
const MV = ALand.core.movement;
const NB = ALand.runtime.terrain.NavmeshBake;
const QC = ALand.runtime.terrain.NavmeshQueryCore;
const NavmeshRuntime = ALand.runtime.director.NavmeshRuntime;

const n = 64, world = 256, vr = [0, 200];   //flat 0.5 → ground at 100 m
function bake(extra){
  return NB.run(Object.assign({
    grid: flat(n, 0.5), w: n, h: n, worldX: world, worldZ: world, verticalRange: vr,
    movementGrid: NB.sampleMovementGrid(() => MV.resolveMovement({ surfaceType: 'grass' }), 16, world, world)
  }, extra || {}));
}

//--- 1: yawed box top ------------------------------------------------------------------
{
  const box = { id: 'barn', x: 128, z: 128, y: 100, yaw: Math.PI / 4, sx: 20, sy: 6, sz: 10,
                walkable: 'top', tag: 'wood' };
  const r = bake({ objects: [box] });
  assert(r.surfaces.length === 1, 'one patch extracted');
  const p = r.surfaces[0];
  assert(p.kind === 'objectTop' && p.tag === 'wood', 'kind/tag carried');
  const cs = p.spanX / (p.w - 1);
  const yAt = (wx, wz) => {
    const gx = Math.round((wx - p.originX) / cs), gz = Math.round((wz - p.originZ) / (p.spanZ / (p.h - 1)));
    if(gx < 0 || gz < 0 || gx >= p.w || gz >= p.h) return NaN;
    return p.y[gz * p.w + gx];
  };
  near(yAt(128, 128), 106, 1e-6, 'roof height = box top');
  assert(Number.isNaN(yAt(128 + 10, 128 + 10)), 'swept-AABB corner outside the rotated rect is a hole');
  //Ground under the roof flags DECK_ABOVE.
  const ci = Math.floor(128 / (world / n)) * n + Math.floor(128 / (world / n));
  assert((r.flags[ci] & NB.FLAG.DECK_ABOVE) !== 0, 'ground under the roof flags DECK_ABOVE');
  assert(r.stats.surfaceCount === 1 && r.stats.edgeCount > 0, 'stats count surfaces + edges');
}

//--- 2: collider soup (pitched roof with a hole) ----------------------------------------
{
  //Two rectangles of triangles at y=105 and y=108 over adjacent spans, gap between.
  const tris = [];
  const quad = (x0, z0, x1, z1, y) => {
    tris.push(x0, y, z0, x1, y, z0, x0, y, z1);
    tris.push(x1, y, z0, x1, y, z1, x0, y, z1);
  };
  quad(100, 100, 110, 110, 105);
  quad(114, 100, 124, 110, 108);       //4 m gap at x 110-114
  const r = bake({ surfaceSoups: [{ id: 'roof', tris: new Float32Array(tris), tag: 'stone' }] });
  assert(r.surfaces.length === 1 && r.surfaces[0].kind === 'colliderPatch', 'soup → colliderPatch');
  const p = r.surfaces[0];
  const csx = p.spanX / (p.w - 1), csz = p.spanZ / (p.h - 1);
  const yAt = (wx, wz) => p.y[Math.round((wz - p.originZ) / csz) * p.w + Math.round((wx - p.originX) / csx)];
  near(yAt(105, 105), 105, 0.01, 'first pitch height');
  near(yAt(119, 105), 108, 0.01, 'second pitch height');
  assert(Number.isNaN(yAt(112, 105)), 'the gap stays a hole');
}

//--- 3: bridge deck --------------------------------------------------------------------
{
  const r = bake({ decks: [{ id: 'b0', x0: 100, z0: 128, y0: 104, x1: 140, z1: 128, y1: 108, widthM: 4 }] });
  assert(r.surfaces.length === 1 && r.surfaces[0].kind === 'bridgeDeck', 'deck patch made');
  const p = r.surfaces[0];
  const csx = p.spanX / (p.w - 1), csz = p.spanZ / (p.h - 1);
  const yAt = (wx, wz) => p.y[Math.round((wz - p.originZ) / csz) * p.w + Math.round((wx - p.originX) / csx)];
  near(yAt(120, 128), 106, 0.15, 'mid-deck lerps y0→y1');
  assert(Number.isNaN(yAt(141.5, 128)), 'beyond the chord end is a hole');
  //A straight deck's AABB hugs its ribbon (no lateral holes to see) — a DIAGONAL deck's
  //AABB corners are genuinely off-ribbon.
  const rd = bake({ decks: [{ id: 'b1', x0: 100, z0: 100, y0: 104, x1: 140, z1: 140, y1: 108, widthM: 4 }] });
  const pd = rd.surfaces[0];
  const dcsx = pd.spanX / (pd.w - 1), dcsz = pd.spanZ / (pd.h - 1);
  const dyAt = (wx, wz) => pd.y[Math.round((wz - pd.originZ) / dcsz) * pd.w + Math.round((wx - pd.originX) / dcsx)];
  near(dyAt(120, 120), 106, 0.15, 'diagonal mid-deck lerps');
  assert(Number.isNaN(dyAt(138, 102)), 'the diagonal AABB corner is off the ribbon (hole)');
  assert(p.tag === 'wood', 'decks default to wood underfoot');
}

//--- 4: near-ground trim ---------------------------------------------------------------
{
  //A walkable box only 0.2 m tall: its top hovers under the trim floor → fully trimmed.
  const r = bake({ objects: [{ x: 64, z: 64, y: 100, yaw: 0, sx: 10, sy: 0.2, sz: 10, walkable: 'top' }] });
  const p = r.surfaces[0];
  let valid = 0;
  for(let i = 0; i < p.y.length; i++) if(p.y[i] === p.y[i]) valid++;
  assert(valid === 0, 'a 20 cm platform belongs to the terrain (all trimmed)');
}

//--- 5: edges --------------------------------------------------------------------------
{
  const r = bake({ objects: [{ id: 'slab', x: 128, z: 128, y: 100, yaw: 0, sx: 20, sy: 4, sz: 10, walkable: 'top', tag: 'stone' }] });
  const p = r.surfaces[0];
  assert(p.edges.length > 0, 'edges emitted');
  let merged = 0, allDrop = true, climbNoted = 0;
  for(const e of p.edges){
    if(Math.hypot(e.x1 - e.x0, e.z1 - e.z0) > 2) merged++;
    if(Math.abs(e.dropM - 4) > 0.3) allDrop = false;
    near(e.landingY, 100, 0.3, 'landing is the ground');
    if(e.climbable) climbNoted++;
  }
  assert(merged >= 2, 'border cells merged into long runs (' + p.edges.length + ' runs, ' + merged + ' long)');
  assert(allDrop, 'every edge drop ≈ the 4 m roof height');
  assert(climbNoted === 0, '4 m > 1.2·height: not climbable for the reference body');
  //A low platform's edges ARE climbable.
  const low = bake({ objects: [{ x: 64, z: 64, y: 100, yaw: 0, sx: 10, sy: 1.5, sz: 10, walkable: 'top' }] });
  assert(low.surfaces[0].edges.every(e => e.climbable), 'a 1.5 m ledge is climbable');
}

//--- 6: multi-level getGroundAt --------------------------------------------------------
{
  const R = bake({ objects: [{ id: 'barn', x: 128, z: 128, y: 100, yaw: 0, sx: 20, sy: 6, sz: 10, walkable: 'top', tag: 'wood' }] });
  const fakeDir = {
    mapJson: { sources: {}, bounds: { verticalRange: vr } },
    getHeightAt: () => 100,
    getNormalAt: () => ({ x: 0, y: 1, z: 0 }),
    getMovementAt: () => MV.resolveMovement({ surfaceType: 'grass' }),
    getMaterialMaskAt: () => ({ grass: 1 }),
    getWaterAt: () => null,
    _urlForTile: () => 'x'
  };
  const nr = new NavmeshRuntime(fakeDir);
  nr.setLiveField(R);
  assert(nr.surfaces.length === 1, 'runtime built the surface sampler');

  //Standing on the ground BESIDE the barn footprint (barn blocks its own cells).
  const beside = nr.getGroundAt(128, 140, { fromY: 100 });
  assert(beside.surfaceId === 'terrain', 'beside the barn: terrain');
  //Dropped from above with no fromY: land on the roof.
  const dropped = nr.getGroundAt(128, 128, {});
  assert(dropped.surfaceId === 'top:barn', 'dropped in: the roof carries');
  near(dropped.y, 106, 0.01, 'roof y');
  assert(dropped.animTag === 'wood', 'roof sounds like wood');
  //From the ground the roof is unreachable (6 m > stepUp).
  const fromGround = nr.getGroundAt(128, 128, { fromY: 100 });
  assert(fromGround.surfaceId === 'terrain', '6 m of wall does not step up');
  //From the roof, stay on the roof.
  const onRoof = nr.getGroundAt(128, 128, { fromY: 106 });
  assert(onRoof.surfaceId === 'top:barn', 'standing on the roof stays on the roof');
}

//--- a flat road benched into a cliff holds you wherever the bake has no answer (2026-11-29) ----
//deriveLive used to be handed the roads only when no bake EXISTED. So the editor before its
//first bake (its roads arrive as _roadFooting, never _routeCover) and a build at any tile the
//bake could not answer (loading, failed, unwritten) derived the CLIFF's grip under a flat road.
{
  const S = Math.tan(50 * Math.PI / 180), nl = Math.hypot(S, 1);
  const cliffDir = {
    mapJson: { sources: {}, bounds: { verticalRange: vr } },
    getHeightAt: () => 100, getNormalAt: () => ({ x: -S / nl, y: 1 / nl, z: 0 }),
    getMovementAt: () => MV.resolveMovement({ surfaceType: 'grass' }),
    getMaterialMaskAt: () => ({ grass: 1 }), getWaterAt: () => null, _urlForTile: () => 'x'
  };
  const flatRoad = (x, z) => (Math.abs(x - 128) < 1.5 ? { state: 1, y: 100, w: 1, tanT: 0, gx: 0, gz: 0, tag: null, mov: null } : null);
  const bare = new NavmeshRuntime(cliffDir).getGroundAt(140, 128, { fromY: 100 });
  assert(bare.traction < 0.05, 'control: the bare 50° cliff has no grip (' + bare.traction.toFixed(2) + ')');

  const ed = new NavmeshRuntime(cliffDir);
  ed._roadFooting = flatRoad;                              //the editor's hand-over, before any bake
  const gEd = ed.getGroundAt(128, 128, { fromY: 100 });
  assert(gEd.traction > 0.9 && (!gEd.slide || gEd.slide.mag === 0) && (gEd.flags & 16),
         'editor, no bake yet: the flat road across the cliff holds you (traction ' + gEd.traction.toFixed(2) + ')');

  const build = new NavmeshRuntime(cliffDir);
  build._routeCover = flatRoad; build._wrote = { '9_9': true };   //a bake exists, but not for this tile
  const gB = build.getGroundAt(128, 128, { fromY: 100 });
  assert(gB.traction > 0.9 && (gB.flags & 16), 'build, the bake cannot answer here: still the road\'s grip (traction ' + gB.traction.toFixed(2) + ')');
}

//--- a STALE bake does not outrank the road underfoot (David, 2026-11-29, sunken-shores) ---------
//Its navmesh.json was baked before its roads were painted, so every tile answered with the
//cliff: no PATH flag, no grip, a slide. Where a road is underfoot and the tile does not know it,
//the road answers; a tile that does know it, a painted override, and a blocked cell still win.
{
  const S = Math.tan(50 * Math.PI / 180), nl = Math.hypot(S, 1);
  const cliffN = { x: -S / nl, y: 1 / nl, z: 0 };            //the cliff falls away along -x
  const road = (extra) => (x, z) => (Math.abs(x - 128) < 1.5 ? Object.assign({ state: 1, y: 100, w: 1, tanT: 0, gx: 0, gz: 0, tag: null, mov: null }, extra || {}) : null);
  const ctx = (tile, path, h) => ({
    getHeightAt: h || (() => 100), getNormalAt: () => cliffN,
    getMovementAt: () => MV.resolveMovement({ surfaceType: 'grass' }), getMaterialMaskAt: () => null,
    getWaterAt: () => null, navAt: () => tile, getPathAt: path, getRoadAt: path, surfaces: [], refProfile: MV.REFERENCE
  });
  const cliffTile = { traction: 0, slideMag: 0.3, sinkM: 0, zone: QC.ZONE.WALK, flags: 0 };
  const g = QC.groundAt(ctx(cliffTile, road()), 128, 128, { fromY: 100 });
  assert(g.traction > 0.9 && g.slide.mag === 0 && (g.flags & 16),
    'a tile baked before the road: the road\'s grip, not the cliff\'s (traction ' + g.traction.toFixed(2) + ', slide ' + g.slide.mag.toFixed(2) + ')');
  const off = QC.groundAt(ctx(cliffTile, road()), 140, 128, { fromY: 100 });
  assert(off.traction === 0 && off.slide.mag > 0.2, 'off the road the stale tile still answers (the cliff)');
  const known = { traction: 0.5, slideMag: 0.05, sinkM: 0, zone: QC.ZONE.WALK, flags: 16 };
  assert(QC.groundAt(ctx(known, road()), 128, 128, { fromY: 100 }).traction === 0.5, 'a tile that knows the road keeps its answer');
  const blocked = { traction: 0, slideMag: 0, sinkM: 0, zone: QC.ZONE.BLOCKED, flags: 0 };
  assert(QC.groundAt(ctx(blocked, road()), 128, 128, { fromY: 100 }).zone === QC.ZONE.BLOCKED, 'a blocked cell on a road stays blocked');

  //A PAINTED road is walked on the ground under the paint: its stale bed 3 m up is not a floor,
  //and its grade is the ground's ALONG the road (here level: the road runs along z, the cliff
  //falls across it), never the stale profile's 40 degrees.
  const stale = road({ y: 103, paint: true, tanT: Math.tan(40 * Math.PI / 180), gx: 0, gz: 0.84, tx: 0, tz: 1 });
  const gp = QC.groundAt(ctx(null, stale), 128, 128, { fromY: 100 });
  assert(gp.y === 100, 'a painted road stands you on the terrain, not its bed 3 m up (y ' + gp.y + ')');
  assert(gp.traction > 0.9 && gp.slide.mag === 0, 'and holds you across the cliff it was painted along (traction ' + gp.traction.toFixed(2) + ')');
  assert(Math.abs(gp.normal.x) < 1e-6 && Math.abs(gp.normal.z) < 1e-6, 'its footing normal is level along a level road');
  const drawn = QC.groundAt(ctx(null, road({ y: 100.5 })), 128, 128, { fromY: 100 });
  assert(Math.abs(drawn.y - 100.5) < 1e-9, 'a DRAWN road still stands you on its surface');
}

//--- an object's footing under water is a bed, not a floor (David, 2026-11-27) ------------
//A swimmer asks from the water's surface; a submerged rock's top used to come back as dry WALK
//footing, and the avatar stood up on it under water.
{
  const man = MV.REFERENCE;
  const ctx = (rockY, water) => ({
    getHeightAt: () => -10, getNormalAt: () => ({ x: 0, y: 1, z: 0 }), surfaces: [],
    getWaterAt: () => water, refProfile: man,
    objectGroundAt: (x, z, limit) => rockY <= limit ? { y: rockY, assetId: 'rock', tag: 'rock', normal: { x: 0, y: 1, z: 0 } } : null
  });
  const sea = { level: 0, depth: 10 };
  const deep = QC.groundAt(ctx(-3, sea), 5, 5, { profile: man, fromY: 0 });
  assert(deep.zone === QC.ZONE.SWIM && deep.y === 0 && near(deep.water.depth, 3, 1e-9, 'depth over the rock') !== false,
    'a deep rock top under the sea: swimming over it, y the water plane: ' + JSON.stringify({ zone: deep.zone, y: deep.y, water: deep.water }));
  assert(deep.surfaceId === 'object:rock', 'still the rock underfoot');
  assert(sea.depth === 10, 'the world\'s water object is not edited');
  const ledge = QC.groundAt(ctx(-0.3, sea), 5, 5, { profile: man, fromY: 0 });
  assert(ledge.zone === QC.ZONE.WADE && ledge.y === -0.3 && near(ledge.water.depth, 0.3, 1e-9, 'ledge depth') !== false, 'a shallow ledge: a wade, stood on it');
  const deck = QC.groundAt(ctx(1.5, sea), 5, 5, { profile: man, fromY: 1.5 });
  assert(deck.zone === QC.ZONE.WALK && deck.water === null, 'a deck clear of the water stays dry');
}

finish('check-surfaces');
