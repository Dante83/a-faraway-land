//check-zones — water-driven zone classification against the reference profile:
//  1. wade begins past ankle depth, swim at 0.55·height, boundaries land where the
//     depth field says they should
//  2. buoyancy derates bed friction progressively through the wade band
//  3. swim cells: no traction, no slide (buoyant), stats count them
//  4. DEEPSINK needs ground you can stand on (a bog, not a lake bottom)
const { loadALand, ramp, flat, assert, near, finish } = require('./common');

const ALand = loadALand([
  'src/js/core/movement.js',
  'src/js/runtime/terrain/NavmeshBake.js'
]);
const MV = ALand.core.movement;
const NB = ALand.runtime.terrain.NavmeshBake;

const n = 64, world = 256, vr = [0, 200];
const cellM = world / n;
const ref = MV.REFERENCE;
const swimDepth = MV.swimDepthFor(ref);            //0.9625 m

function mg(surfaceType){
  return NB.sampleMovementGrid(() => MV.resolveMovement({ surfaceType }), 16, world, world);
}

//Water field: depth ramps linearly along +x from 0 to 2 m across the world (a beach).
const W = { w: n, h: n, level: new Float32Array(n * n), depth: new Float32Array(n * n) };
for(let z = 0; z < n; z++)
  for(let x = 0; x < n; x++)
    W.depth[z * n + x] = (x + 0.5) / n * 2;

const r = NB.run({
  grid: flat(n, 0.5), w: n, h: n, worldX: world, worldZ: world, verticalRange: vr,
  movementGrid: mg('sand'), water: W
});

//--- 1: band boundaries ----------------------------------------------------------------
{
  const row = 32 * n;
  const xFor = (depth) => Math.min(n - 1, Math.floor(depth / 2 * n));
  assert(r.zone[row + 0] === NB.ZONE.WALK, 'dry shore is WALK');
  assert(r.zone[row + xFor(0.5)] === NB.ZONE.WADE, 'half a metre is WADE');
  assert(r.zone[row + xFor(1.5)] === NB.ZONE.SWIM, 'a metre and a half is SWIM');
  //The wade→swim line sits at swimDepth ± one cell of depth ramp.
  const xSwim = xFor(swimDepth);
  assert(r.zone[row + xSwim - 2] === NB.ZONE.WADE && r.zone[row + xSwim + 2] === NB.ZONE.SWIM,
    'wade→swim boundary lands at 0.55·height');
}

//--- 2: buoyancy derating --------------------------------------------------------------
{
  //Same beach on a mild slope: traction in the wade band must fall with depth
  //(unloaded feet grip less on the same grade). 10° keeps some grip even chest-deep;
  //on a 20° sandy bank the unloading rightly zeroes it — that emergent "you lose your
  //footing wading a steep bank" is the law working, not a bug.
  const slope = ramp(n, 10, cellM, 200);
  const rs = NB.run({ grid: slope, w: n, h: n, worldX: world, worldZ: world, verticalRange: vr,
                      movementGrid: mg('sand'), water: W });
  const row = 32 * n;
  const tDryish = rs.traction[row + 2], tDeepWade = rs.traction[row + Math.floor(0.85 / 2 * n)];
  assert(tDryish > tDeepWade && tDeepWade > 0, 'deeper wading = less traction on the same grade ('
    + tDryish.toFixed(2) + ' → ' + tDeepWade.toFixed(2) + ')');
  const steepBank = NB.run({ grid: ramp(n, 20, cellM, 200), w: n, h: n, worldX: world, worldZ: world,
                             verticalRange: vr, movementGrid: mg('sand'), water: W });
  assert(steepBank.traction[row + Math.floor(0.85 / 2 * n)] === 0,
    'chest-deep on a 20° sandy bank: footing gone (emergent)');
}

//--- 3: swim cells ---------------------------------------------------------------------
{
  const row = 32 * n, xDeep = n - 2;
  assert(r.traction[row + xDeep] === 0, 'swimming: feet grip nothing');
  assert(r.slideMag[row + xDeep] === 0, 'swimming: no slide (buoyant)');
  assert(r.stats.swimFrac > 0.4 && r.stats.swimFrac < 0.6, 'about half this beach world is swimmable');
  assert(r.stats.wadeFrac > 0.3, 'a healthy wade band');
}

//--- 4: DEEPSINK vs water --------------------------------------------------------------
{
  //Mud everywhere: dry mud is DEEPSINK (sink past the knee), but underwater cells stay
  //WADE/SWIM — the water zone wins the byte, sink still reported for the avatar.
  const rm = NB.run({ grid: flat(n, 0.5), w: n, h: n, worldX: world, worldZ: world, verticalRange: vr,
                      movementGrid: mg('mud'), water: W });
  const row = 32 * n;
  assert(rm.zone[row + 0] === NB.ZONE.DEEPSINK, 'dry mud bog reads DEEPSINK');
  assert(rm.zone[row + Math.floor(0.5 / 2 * n)] === NB.ZONE.WADE, 'flooded mud stays WADE (water zone wins)');
  assert(rm.sinkM[row + Math.floor(0.5 / 2 * n)] > 0.2, 'sink still reported under the wade');
}

finish('check-zones');
