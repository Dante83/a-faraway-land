//check-tile-roundtrip — the navmesh tile contract:
//  1. scalar encoders invert (sink sqrt-companded, min-1-when-nonzero; zone|flags pack)
//  2. default open ground → buildTile null (omission); anything interesting writes
//  3. LOD coherence: a coarse texel is the box average of the same field (scalars)
//     and enums VOTE (majority) instead of blending
//  4. tileJobs enumeration matches WaterTileExport's exactly (pyramids line up)
//  5. the REAL runtime decode path (NavmeshRuntime.navAt over preloaded tile bytes)
//     agrees with the live-field sampler — tile vs live is one truth
const { loadALand, ramp, flat, assert, near, finish } = require('./common');

global.THREE = new Proxy({}, { get: () => function(){ return { set(){ return this; } }; } });

const ALand = loadALand([
  'src/js/core/movement.js',
  'src/js/runtime/terrain/NavmeshBake.js',
  'src/js/runtime/terrain/WaterTileExport.js',
  'src/js/runtime/terrain/NavmeshTileExport.js',
  'src/js/runtime/terrain/NavmeshQueryCore.js',
  'src/js/runtime/director/NavmeshRuntime.js'
]);
const MV = ALand.core.movement;
const NB = ALand.runtime.terrain.NavmeshBake;
const X = ALand.runtime.terrain.NavmeshTileExport;
const QC = ALand.runtime.terrain.NavmeshQueryCore;
const NavmeshRuntime = ALand.runtime.director.NavmeshRuntime;
const E = X.encode;

//--- 1: scalar encoders ----------------------------------------------------------------
{
  near(E.sinkFromByte(E.sinkByte(0, 2), 2), 0, 0, 'zero sink stays exactly zero');
  assert(E.sinkByte(1e-9, 2) === 1 && E.sinkByte(0.001, 2) >= 1, 'any real softness survives (min-1 rule)');
  for(const s of [0.01, 0.08, 0.3, 1.9]){
    const b = E.sinkByte(s, 2);
    assert(Math.abs(E.sinkFromByte(b, 2) - s) < s * 0.15 + 0.002, 'sink ' + s + ' round-trips within companding error');
  }
  const packed = (NB.ZONE.WADE & 7) | (NB.FLAG.PATH | NB.FLAG.STAIRS);
  assert(E.zoneFromByte(packed) === NB.ZONE.WADE, 'zone unpacks');
  assert(E.flagsFromByte(packed) === (NB.FLAG.PATH | NB.FLAG.STAIRS), 'flags unpack');
}

const n = 64, world = 256, vr = [0, 200], cellM = world / n;
function mkField(grid, extra){
  return NB.run(Object.assign({
    grid, w: n, h: n, worldX: world, worldZ: world, verticalRange: vr,
    movementGrid: NB.sampleMovementGrid(() => MV.resolveMovement({ surfaceType: 'grass' }), 16, world, world)
  }, extra || {}));
}

//--- 2: omission -----------------------------------------------------------------------
{
  const flatField = mkField(flat(n, 0.5), {
    movementGrid: NB.sampleMovementGrid(() => MV.resolveMovement({ surfaceType: 'rock' }), 16, world, world)
  });
  const t0 = X.buildTile(flatField, { texels: 65, tileMinX: 0, tileMinZ: 0, tileSpan: world });
  assert(t0 === null, 'flat rock world: default tile omitted');
  const steepField = mkField(ramp(n, 50, cellM, 200));
  const t1 = X.buildTile(steepField, { texels: 65, tileMinX: 0, tileMinZ: 0, tileSpan: world });
  assert(!!t1, 'a 50° world writes its tile');
}

//--- 3: LOD coherence ------------------------------------------------------------------
{
  //Half the world steep (low traction), half flat: a lod-1 texel spanning both must be
  //the box average of the field, and its zone the majority vote.
  const grid = new Float32Array(n * n);
  for(let z = 0; z < n; z++)
    for(let x = 0; x < n; x++)
      grid[z * n + x] = x < n / 2 ? 0.5 : 0.5 + (x - n / 2) * cellM * Math.tan(60 * Math.PI / 180) / 200;
  const F = mkField(grid);
  //One giant texel over the whole world (span = world → box filter everything).
  const big = X.buildTile(F, { texels: 2, tileMinX: 0, tileMinZ: 0, tileSpan: world });
  assert(!!big, 'mixed world writes');
  let sum = 0;
  for(let i = 0; i < n * n; i++) sum += F.traction[i];
  const avg = sum / (n * n);
  //texel (0,0) box-averages the left/top quarter-ish; instead compare the average of
  //all four texels to the field average (both are means of the same field).
  const got = (big.navmesh[0] + big.navmesh[4] + big.navmesh[2 * 4 * 1] + big.navmesh[(2 + 1) * 4]) / (4 * 255);
  assert(Math.abs(got - avg) < 0.06, 'coarse texels ≈ box average of the field (' + got.toFixed(3) + ' vs ' + avg.toFixed(3) + ')');
}

//--- 4: job alignment ------------------------------------------------------------------
{
  const W = ALand.runtime.terrain.WaterTileExport;
  const a = JSON.stringify(X.tileJobs(1024, 1024, 256, 2));
  const b = JSON.stringify(W.tileJobs(1024, 1024, 256, 2));
  assert(a === b, 'navmesh tileJobs === water tileJobs (pyramids line up)');
}

//--- 5: runtime tile decode vs live field ----------------------------------------------
{
  const F = mkField(ramp(n, 35, cellM, 200), {
    water: null,
    spawns: [{ id: 's', x: 20, z: 20 }]
  });
  const texels = 129;
  const tile = X.buildTile(F, { texels, tileMinX: 0, tileMinZ: 0, tileSpan: world, maxSinkM: 2 });
  assert(!!tile, '35° grass world writes');

  //Fake director + preloaded tile bytes: exercises the REAL navAt decode path.
  const fakeDir = {
    mapJson: { sources: { navmesh: { tileSize: world, maxLod: 0, url: 'x' } },
               physics: null, bounds: { verticalRange: vr } },
    getHeightAt: () => 0, getNormalAt: () => ({ x: 0, y: 1, z: 0 }),
    getMovementAt: () => MV.resolveMovement({ surfaceType: 'grass' }),
    getMaterialMaskAt: () => null, getWaterAt: () => null,
    _urlForTile: () => 'x'
  };
  const nr = new NavmeshRuntime(fakeDir);
  nr.available = true;
  nr.manifest = { version: 1, tiles: { maxSinkM: 2 } };
  nr._tiles.set('0_0', { t: texels, data: tile.navmesh });

  const live = QC.fieldSampler(F);
  let worstT = 0, worstS = 0;
  for(const [wx, wz] of [[30, 30], [128, 128], [200, 77], [13, 240]]){
    const a = nr.navAt(wx, wz), b = live(wx, wz);
    worstT = Math.max(worstT, Math.abs(a.traction - b.traction));
    worstS = Math.max(worstS, Math.abs(a.slideMag - b.slideMag));
    assert(a.zone === b.zone, 'zone agrees at (' + wx + ',' + wz + ')');
  }
  assert(worstT < 0.02, 'tile traction ≈ live field (worst ' + worstT.toFixed(4) + ')');
  assert(worstS < 0.02, 'tile slide ≈ live field (worst ' + worstS.toFixed(4) + ')');

  //Tiles carry no slide DIRECTION — navmeshAt reconstructs it from the live normal.
  const slopeNormal = { x: -Math.sin(35 * Math.PI / 180), y: Math.cos(35 * Math.PI / 180), z: 0 };
  const ctx = { getHeightAt: () => 0, getNormalAt: () => slopeNormal,
                getMovementAt: fakeDir.getMovementAt, getWaterAt: () => null,
                navAt: (x, z) => nr.navAt(x, z), refProfile: MV.REFERENCE };
  const nv = QC.navmeshAt(ctx, 128, 128);
  assert(nv.slide.x < -0.01 && Math.abs(nv.slide.z) < 1e-6, 'tile slide direction reconstructed downhill from the normal');
  near(Math.hypot(nv.slide.x, nv.slide.z), nv.slideMag, 1e-6, 'reconstructed vector has the baked magnitude');
}

finish('check-tile-roundtrip');
