//check-recovery — the ground query + the no-magic recovery path:
//  1. groundAt on terrain: zone/traction/animTag ride the navmesh; swimming supports
//     the body at the WATER level, not the bed
//  2. profile scaling through the query: the kid wades where the man walks; the man
//     sinks deeper in the same mud
//  3. nearestSafePoint: ring search crosses a painted moat to the nearest walkable,
//     answers null when nothing is safe within reach, and a safe start answers itself
const { loadALand, flat, ramp, assert, near, finish } = require('./common');

const ALand = loadALand([
  'src/js/core/movement.js',
  'src/js/runtime/terrain/NavmeshBake.js',
  'src/js/runtime/terrain/NavmeshQueryCore.js'
]);
const MV = ALand.core.movement;
const NB = ALand.runtime.terrain.NavmeshBake;
const QC = ALand.runtime.terrain.NavmeshQueryCore;

const n = 64, world = 256, vr = [0, 200], cellM = world / n;
const kid = { massKg: 32, heightM: 1.30, footAreaM2: 0.013, footLenM: 0.20, footWidthM: 0.08, stepUpM: 0.32, capsuleRadiusM: 0.22 };
const man = { massKg: 136, heightM: 1.90, footAreaM2: 0.026, footLenM: 0.29, footWidthM: 0.11, stepUpM: 0.50, capsuleRadiusM: 0.34 };

function ctxFor(field, over){
  const base = {
    getHeightAt: () => 100,
    getNormalAt: () => ({ x: 0, y: 1, z: 0 }),
    getMovementAt: () => MV.resolveMovement({ surfaceType: 'grass' }),
    getMaterialMaskAt: () => ({ grass: 1 }),
    getWaterAt: () => null,
    navAt: field ? QC.fieldSampler(field) : null,
    surfaces: [],
    refProfile: MV.REFERENCE
  };
  return Object.assign(base, over || {});
}

//--- 1: groundAt basics ----------------------------------------------------------------
{
  const g = QC.groundAt(ctxFor(null), 100, 100);
  assert(g.surfaceId === 'terrain' && g.zone === QC.ZONE.WALK, 'flat grass grounds on terrain, WALK');
  near(g.traction, 1, 1e-6, 'full traction');
  assert(g.animTag === 'grass', 'animTag carries the surface');
  near(g.y, 100, 0, 'y = terrain height');

  //Swimming: support = water surface.
  const swim = QC.groundAt(ctxFor(null, {
    getWaterAt: () => ({ depth: 3, level: 103, vx: 0, vz: 0 })
  }), 100, 100);
  assert(swim.zone === QC.ZONE.SWIM, 'deep water = SWIM');
  near(swim.y, 103, 1e-6, 'a swimmer floats at the water level, not the bed');
}

//--- 2: profile scaling ----------------------------------------------------------------
{
  //1.1 m of water: over the kid's swim line (0.715), under the man's (1.045).
  const waterCtx = ctxFor(null, { getWaterAt: () => ({ depth: 1.0, level: 101, vx: 0, vz: 0 }) });
  const gKid = QC.groundAt(waterCtx, 1, 1, { profile: kid });
  const gMan = QC.groundAt(waterCtx, 1, 1, { profile: man });
  assert(gKid.zone === QC.ZONE.SWIM, 'the kid swims in a metre of water');
  assert(gMan.zone === QC.ZONE.WADE, 'the big man still wades it');

  const mudCtx = ctxFor(null, { getMovementAt: () => MV.resolveMovement({ surfaceType: 'mud' }) });
  const sKid = QC.groundAt(mudCtx, 1, 1, { profile: kid }).sinkM;
  const sMan = QC.groundAt(mudCtx, 1, 1, { profile: man }).sinkM;
  assert(sMan > sKid, 'the heavier body sinks deeper through the query (' + sKid.toFixed(3) + ' vs ' + sMan.toFixed(3) + ')');
}

//--- 3: nearestSafePoint ---------------------------------------------------------------
{
  //A painted moat: blocked ring between r=20 m and r=40 m of world centre; safe inside
  //and outside. Field baked so navAt carries the zones.
  const N = n * n;
  const paint = { walk: new Float32Array(N), block: new Float32Array(N), sinkM: new Float32Array(N) };
  for(let z = 0; z < n; z++)
    for(let x = 0; x < n; x++){
      const wx = (x + 0.5) * cellM - 128, wz = (z + 0.5) * cellM - 128;
      const r = Math.hypot(wx, wz);
      if(r >= 20 && r <= 40) paint.block[z * n + x] = 1;
    }
  const field = NB.run({
    grid: flat(n, 0.5), w: n, h: n, worldX: world, worldZ: world, verticalRange: vr,
    movementGrid: NB.sampleMovementGrid(() => MV.resolveMovement({ surfaceType: 'grass' }), 16, world, world),
    paint
  });
  const ctx = ctxFor(field);

  //From inside the moat's blocked band: nearest safe is the inner island (~r<20).
  const fromBand = QC.nearestSafePoint(ctx, 128 + 30, 128);
  assert(!!fromBand, 'a point inside the moat finds safety');
  const dIn = Math.hypot(fromBand.x - 128, fromBand.z - 128);
  assert(dIn < 22 || dIn > 38, 'the found point is off the blocked band (r=' + dIn.toFixed(1) + ')');
  near(Math.hypot(fromBand.x - (128 + 30), fromBand.z - 128), 10, 4, 'and it is the NEAR side (~10 m away)');

  //A safe start answers itself.
  const self = QC.nearestSafePoint(ctx, 128, 128);
  near(Math.hypot(self.x - 128, self.z - 128), 0, 1e-6, 'already safe → the same point');

  //Radius-limited search inside the band fails honestly.
  const none = QC.nearestSafePoint(ctx, 128 + 30, 128, { maxRadiusM: 5 });
  assert(none === null, 'nothing safe within 5 m → null (no magic)');
}

finish('check-recovery');
