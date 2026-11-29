//check-derivation — NavmeshBake's terrain field against the laws at exact angles:
//  1. flat grass = full traction, no slide, WALK
//  2. traction hits 0 at the material's friction angle; slide starts past atan(μk)
//  3. 45°: ice slides near-freefall, rock barely creeps (μk brakes)
//  4. slide vector points downhill
//  5. blockPaint wins over everything; walkPaint rescues a steep face; sinkPaint
//     deepens past the material and flips a bog to DEEPSINK
//  6. path roadbed flattens a slope (cover substitutes the route profile) + flags;
//     stairs flag rides; a bridge deck flags DECK_ABOVE without touching ground slope
//  7. solid boxes block only what they stand through (walk-under clearance respected)
//  8. spawns validate against the finished field
const { loadALand, ramp, flat, assert, near, finish } = require('./common');

const ALand = loadALand([
  'src/js/core/movement.js',
  'src/js/runtime/terrain/NavmeshBake.js'
]);
const MV = ALand.core.movement;
const NB = ALand.runtime.terrain.NavmeshBake;

const n = 64, world = 256, vrange = 200, vr = [0, vrange];
const cellM = world / n;

function mgUniform(surfaceType){
  return NB.sampleMovementGrid(() => MV.resolveMovement({ surfaceType }), 16, world, world);
}
function bake(grid, extra){
  return NB.run(Object.assign({
    grid, w: n, h: n, worldX: world, worldZ: world, verticalRange: vr,
    movementGrid: mgUniform('grass')
  }, extra || {}));
}
const mid = (n / 2) * n + (n / 2);

//--- 1: flat grass ---------------------------------------------------------------------
{
  const r = bake(flat(n, 0.5));
  near(r.traction[mid], 1, 1e-6, 'flat grass = full traction');
  near(r.slideMag[mid], 0, 0, 'flat grass never slides');
  assert(r.zone[mid] === NB.ZONE.WALK, 'flat grass is WALK');
  near(r.stats.walkableFrac, 1, 1e-9, 'whole flat world walkable');
}

//--- 2: the friction angle exactly -----------------------------------------------------
{
  const grass = MV.TABLE.grass;
  const angle = Math.atan(grass.staticFriction) * 180 / Math.PI;
  const r = bake(ramp(n, angle, cellM, vrange));
  near(r.traction[mid], 0, 0.02, 'traction ≈ 0 at atan(μs)');
  assert(r.slideMag[mid] > 0, 'slide is already active past atan(μk)');
  const shallow = bake(ramp(n, Math.atan(grass.kineticFriction) * 180 / Math.PI - 2, cellM, vrange));
  near(shallow.slideMag[mid], 0, 0, 'below atan(μk) a slide rests');
  assert(shallow.traction[mid] > 0 && shallow.traction[mid] < 1, 'partial traction on a mild slope');
}

//--- 3 + 4: 45° ice vs rock, slide direction -------------------------------------------
{
  const g45 = ramp(n, 45, cellM, vrange);          //rises along +x
  const ice = bake(g45, { movementGrid: mgUniform('ice') });
  const rock = bake(g45, { movementGrid: mgUniform('rock') });
  near(ice.slideMag[mid], Math.SQRT1_2 * (1 - MV.TABLE.ice.kineticFriction), 1e-3, '45° ice slides at g·(sin−μk·cos)');
  assert(rock.slideMag[mid] < ice.slideMag[mid] * 0.35, 'rock brakes the same slope far harder');
  assert(ice.slideX[mid] < 0 && Math.abs(ice.slideZ[mid]) < 1e-6, 'slide vector points downhill (−x)');
  near(Math.hypot(ice.slideX[mid], ice.slideZ[mid]), ice.slideMag[mid], 1e-6, 'slide vector length = magnitude');
}

//--- 5: painted overrides --------------------------------------------------------------
{
  const N = n * n;
  const paint = { walk: new Float32Array(N), block: new Float32Array(N), sinkM: new Float32Array(N) };
  //Block a stripe on flat ground; walk-paint a 60° face; sink-paint a pit on grass.
  for(let z = 0; z < n; z++){
    paint.block[z * n + 10] = 1;
    paint.walk[z * n + 40] = 1;
    paint.sinkM[z * n + 50] = 0.5;
  }
  const steep = ramp(n, 60, cellM, vrange);
  const rs = bake(steep, { paint });
  const iSteep = mid - (n / 2) + 20;               //unpainted 60° grass cell
  near(rs.traction[iSteep], 0, 1e-6, 'unpainted 60° grass has no traction');
  const iWalk = mid - (n / 2) + 40;
  assert(rs.traction[iWalk] > 0.5, 'walkPaint rescues the 60° face (traction ' + rs.traction[iWalk].toFixed(2) + ')');
  assert(rs.slideMag[iWalk] === 0, 'walkPaint also stops the slide');
  assert((rs.flags[iWalk] & NB.FLAG.PAINTED) !== 0, 'walkPaint flags PAINTED');

  const rf = bake(flat(n, 0.5), { paint });
  const iBlock = mid - (n / 2) + 10;
  assert(rf.zone[iBlock] === NB.ZONE.BLOCKED && rf.traction[iBlock] === 0, 'blockPaint wins on flat ground');
  const iSink = mid - (n / 2) + 50;
  near(rf.sinkM[iSink], 0.5, 1e-6, 'sinkPaint deepens past the material');
  assert(rf.zone[iSink] === NB.ZONE.DEEPSINK, 'half-metre sink = DEEPSINK bog');
  assert(rf.sinkM[mid] < 0.05, 'grass sink stays shallow elsewhere');
}

//--- 6: path roadbed -------------------------------------------------------------------
{
  const N = n * n;
  const steep = ramp(n, 50, cellM, vrange);
  const pgFlat = { cover: new Float32Array(N), y: new Float32Array(N), state: new Uint8Array(N) };
  //A flat contour road crossing the 50° slope at constant height, 3 cells wide.
  for(let z = 0; z < n; z++)
    for(let x = 30; x <= 32; x++){
      const i = z * n + x;
      pgFlat.cover[i] = 1; pgFlat.y[i] = 100; pgFlat.state[i] = (z < n / 2) ? 1 : 2;
    }
  const r = bake(steep, { pathGrids: pgFlat });
  const iRoad = 10 * n + 31, iStairs = (n - 10) * n + 31;
  assert(r.traction[iRoad] > 0.9, 'flat roadbed across a 50° slope reads walkable');
  assert((r.flags[iRoad] & NB.FLAG.PATH) !== 0, 'road flags PATH');
  assert((r.flags[iRoad] & NB.FLAG.STAIRS) === 0, 'surface span not stairs');
  assert((r.flags[iStairs] & NB.FLAG.STAIRS) !== 0, 'stairs span flags STAIRS');
  assert(r.traction[10 * n + 20] < 0.05, 'off the road the 50° slope is still hostile');

  //STAIRS CLIMBING THE SLOPE (2026-11-29: "I still go sliding off the painted steps"). A stairs
  //span's profile reaches the grid as its AVERAGE climb (the treads are shorter than the solve's
  //samples), so pg.y here rises at the full 50°. Treads are flat: walkable, no slide. A SURFACE
  //road up the same face stays as hostile as its grade — only stairs are judged by their treads.
  const pgClimb = { cover: new Float32Array(N), y: new Float32Array(N), state: new Uint8Array(N) };
  for(let x = 4; x < n - 4; x++){
    for(const z of [20, 21, 22]){ const i = z * n + x; pgClimb.cover[i] = 1; pgClimb.y[i] = steep[i] * vrange; pgClimb.state[i] = 2; }
    for(const z of [40, 41, 42]){ const i = z * n + x; pgClimb.cover[i] = 1; pgClimb.y[i] = steep[i] * vrange; pgClimb.state[i] = 1; }
  }
  const rc = bake(steep, { pathGrids: pgClimb });
  const iUp = 21 * n + 30, iRamp = 41 * n + 30;
  assert(rc.traction[iUp] > 0.9 && rc.slideMag[iUp] === 0,
         'stairs straight up a 50° face are climbable, tread by tread (traction ' + rc.traction[iUp].toFixed(2) + ', slide ' + rc.slideMag[iUp] + ')');
  assert((rc.flags[iUp] & NB.FLAG.STAIRS) !== 0, '…and still flag STAIRS');
  assert(rc.traction[iRamp] < 0.3, 'a surface road up the same 50° face is as hostile as its grade (traction ' + rc.traction[iRamp].toFixed(2) + ')');

  //Bridge: deck above a valley — ground cells keep their own slope, flag DECK_ABOVE.
  const pgBridge = { cover: new Float32Array(N), y: new Float32Array(N), state: new Uint8Array(N) };
  for(let z = 0; z < n; z++){ const i = z * n + 31; pgBridge.cover[i] = 1; pgBridge.y[i] = 120; pgBridge.state[i] = 3; }
  const rb = bake(steep, { pathGrids: pgBridge });
  const iDeck = 10 * n + 31;
  assert((rb.flags[iDeck] & NB.FLAG.DECK_ABOVE) !== 0, 'bridge cell flags DECK_ABOVE');
  assert((rb.flags[iDeck] & NB.FLAG.PATH) === 0, 'bridge deck is NOT ground path');
  near(rb.traction[iDeck], bake(steep).traction[iDeck], 1e-6, 'ground under a deck keeps its own traction');

  //A ROAD IS ITS OWN GROUND (David, 2026-11-26): a stone road laid across a bog. The grids' sink
  //layer carries the road's footing; NaN means "this road names none — keep the terrain's".
  const stone = MV.resolveMovement({ surfaceType: 'stone' });
  const flatG = flat(n, 0.5);
  const pgStone = { cover: new Float32Array(N), y: new Float32Array(N), state: new Uint8Array(N),
                    sink: new Float32Array(N).fill(NaN), maxSink: new Float32Array(N).fill(NaN) };
  for(let z = 0; z < n; z++) for(let x = 30; x <= 32; x++){
    const i = z * n + x;
    pgStone.cover[i] = 1; pgStone.y[i] = 100; pgStone.state[i] = 1;
    pgStone.sink[i] = stone.sinkDepthM; pgStone.maxSink[i] = stone.maxSinkM;
  }
  const bog = bake(flatG, { movementGrid: mgUniform('mud') });
  const rs = bake(flatG, { movementGrid: mgUniform('mud'), pathGrids: pgStone });
  const iOn = 10 * n + 31, iOff = 10 * n + 20;
  assert(bog.sinkM[iOn] > 0.15, `control: bare bog sinks (${bog.sinkM[iOn].toFixed(3)} m)`);
  near(rs.sinkM[iOn], MV.sinkFor(stone, MV.REFERENCE), 1e-6, 'a stone road over the bog sinks like stone');
  near(rs.sinkM[iOff], bog.sinkM[iOff], 1e-6, 'beside the road the bog is still a bog');
  assert(bog.zone[iOn] === NB.ZONE.DEEPSINK && rs.zone[iOn] === NB.ZONE.WALK,
    `the bog is deep-sink ground and the road across it is plain walking (${bog.zone[iOn]} → ${rs.zone[iOn]})`);
  near(rs.traction[iOn], bake(flatG, { movementGrid: mgUniform('mud'), pathGrids: Object.assign({}, pgStone,
       { sink: null, maxSink: null }) }).traction[iOn], 1e-9, 'only sink changes: traction is what it was');
  const pgUntagged = Object.assign({}, pgStone, { sink: new Float32Array(N).fill(NaN), maxSink: new Float32Array(N).fill(NaN) });
  near(bake(flatG, { movementGrid: mgUniform('mud'), pathGrids: pgUntagged }).sinkM[iOn], bog.sinkM[iOn], 1e-6,
    'a road that names no footing keeps the old behaviour (the terrain\'s sink)');
  const paintSink = { walk: new Float32Array(N), block: new Float32Array(N), sinkM: new Float32Array(N) };
  paintSink.sinkM[iOn] = 0.3;
  near(bake(flatG, { movementGrid: mgUniform('mud'), pathGrids: pgStone, paint: paintSink }).sinkM[iOn], 0.3, 1e-6,
    'painted sink still wins over the road — paint is the author\'s explicit say');
}

//--- 7: solid boxes --------------------------------------------------------------------
{
  const g = flat(n, 0.5);                          //ground at 100 m
  const wall  = { x: 128, z: 128, y: 100, yaw: 0, sx: 20, sy: 3, sz: 4 };
  const arch  = { x: 64,  z: 64,  y: 102.5, yaw: 0, sx: 20, sy: 3, sz: 4 };  //2.5 m clearance
  const curb  = { x: 192, z: 192, y: 100, yaw: 0, sx: 20, sy: 0.3, sz: 4 };  //step-over
  const r = bake(g, { objects: [wall, arch, curb] });
  //(objects FLAG the cells they stand through; the zone stays the ground's - a placed object's own shape stops a body
  //exactly, and a metres-wide BLOCKED cell made phantom walls round it. objectsBlock: true zones them BLOCKED again.)
  const OBJ = NB.FLAG.OBJECT;
  assert((r.flags[mid] & OBJ) && r.zone[mid] === NB.ZONE.WALK, 'a wall flags the cells it stands through (and leaves their zone to the ground)');
  const rb = bake(g, { objects: [wall], objectsBlock: true });
  assert(rb.zone[mid] === NB.ZONE.BLOCKED, 'objectsBlock: true zones them BLOCKED, as before');
  const iArch = Math.floor(64 / cellM) * n + Math.floor(64 / cellM);
  assert(r.zone[iArch] === NB.ZONE.WALK && !(r.flags[iArch] & OBJ), '2.5 m clearance walks under');
  const iCurb = Math.floor(192 / cellM) * n + Math.floor(192 / cellM);
  assert(r.zone[iCurb] === NB.ZONE.WALK && !(r.flags[iCurb] & OBJ), 'a 30 cm curb steps over');
  //Yawed wall: the rotated footprint blocks, its swept AABB corners do not.
  const yawed = bake(g, { objects: [{ x: 128, z: 128, y: 100, yaw: Math.PI / 4, sx: 40, sy: 3, sz: 4 }] });
  //(along the wall AS DRAWN: the instancer's Ry(45°) runs its long axis along (1, 0, -1). The cell "at" the centre is
  //centred 2.8 m off along (1, 1), across the 4 m thick wall - it only blocked while the bake mirrored the yaw.)
  const along = (d) => Math.floor((128 - d * Math.SQRT1_2) / cellM) * n + Math.floor((128 + d * Math.SQRT1_2) / cellM);
  const across = (d) => Math.floor((128 + d * Math.SQRT1_2) / cellM) * n + Math.floor((128 + d * Math.SQRT1_2) / cellM);
  assert((yawed.flags[along(10)] & OBJ) && (yawed.flags[along(-10)] & OBJ), 'yawed wall flags along its length, as drawn');
  assert(!(yawed.flags[across(10)] & OBJ), '...and not along its mirror image');
  const iCorner = Math.floor((128 - 18) / cellM) + n * Math.floor((128 - 18) / cellM);
  assert(yawed.zone[iCorner] === NB.ZONE.WALK && !(yawed.flags[iCorner] & OBJ), 'AABB corner outside the rotated rect stays open');
}

//--- 8: spawns -------------------------------------------------------------------------
{
  const steep = ramp(n, 60, cellM, vrange);
  const g = flat(n, 0.5);
  const rGood = bake(g, { spawns: [{ id: 's1', x: 128, z: 128, kind: 'spawn', label: 'camp' }] });
  assert(rGood.spawns.length === 1 && rGood.spawns[0].valid, 'flat spawn validates');
  near(rGood.spawns[0].y, 100, 1e-3, 'spawn carries its ground height');
  const rBad = bake(steep, { spawns: [{ id: 's2', x: 128, z: 128 }] });
  assert(rBad.spawns[0].valid === false, 'a 60° spawn is flagged invalid');
}

finish('check-derivation');
