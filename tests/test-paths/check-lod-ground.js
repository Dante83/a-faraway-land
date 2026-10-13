//check-lod-ground — WHICH LOD DID THE ROAD READ THE GROUND OFF?
//
//`director.getHeightAt` answers from the FINEST RESIDENT tile, and every lod above 0 is a
//BOX-FILTERED derivation of lod 0. A carve writes `delta = roadbed − sampleHeight(x,z)` and the
//bake applies that grid to the LOD-0 tiles, so a road solved against a lod-2 tile leaves the
//ground at
//
//    H0 + (bed − Hcoarse)  =  bed + (H0 − Hcoarse)
//
//— the road sits at its bed and the ground under it does not, by exactly the sub-texel relief the
//coarse tile could not hold. Which road it happens to is decided by where the camera flew.
//
//Measured in the browser (ALand.debug.carveAudit, Dante's greenfield): route-1-618227 at
//lod 0: 5% / lod 1: 43% / lod 2: 52% with drift +3.97 m, while every lod-0-resident carve was a
//fixpoint. Measured offline on the same project's tiles, lod 0 vs lod 2 along the corridors:
//rms 0.36–0.59 m, worst 2.7–8.7 m, 12–24% of points off by more than half a metre.
//
//⚠ THIS FILE EXISTS BECAUSE NOTHING IN tests/ COULD ASK THE QUESTION. test-paths had no
//director, no tile cache and maxLod 0; nothing anywhere passed lod > 0 to appliedDeltaAt or
//called residentLodAt at all. §1 and §3's controls are the point: they must FAIL, or §2 and §4
//are passing for some reason other than the fix.
const { loadCarveStack, makeLodWorld } = require('./common');

const AL = loadCarveStack();
const PS = AL.runtime.terrain.PathSolve;
const LR = AL.runtime.layers.LayerReplay;

let failures = 0;
function check(ok, label, detail){
  console.log(`[${ok ? ' ok ' : 'FAIL'}] ${label}${detail != null ? ' — ' + detail : ''}`);
  if(!ok) failures++;
}

//Relief with a ~12.6 m wavelength: three samples per period at lod 2's ~4 m texels, so the
//coarse tile genuinely cannot represent it — which is the whole point. Amplitude 6 m on a
//gentle 5% cross-grade, i.e. an ordinary hillside, not a contrived spike.
const GROUND = (x, z) => 60 + 6 * Math.sin(x * 0.5) + 0.05 * z + 3 * Math.sin(z * 0.31);
const ROUTE = [{ x: 40, y: 0, z: 250 }, { x: 250, y: 0, z: 250 }, { x: 460, y: 0, z: 250 }];
const PARAMS = { widthM: 6, featherM: 2, shoulderM: 2, carveDepthM: 0.3, maxGradePct: 8 };

//--- the two samplers under comparison -------------------------------------------------------
//OLD: the ground as getHeightAt reports it (finest resident), with the delta inverted at that
//same lod. Correct as an inverse, and reading a box-filtered surface is the bug.
function residentSampler(w, filed){
  const d = w.director;
  return function(x, z){
    let sub = 0;
    const lod = d.residentLodAt(x, z) || 0;
    for(const A of filed) sub += LR.appliedDeltaAt(d, A, x, z, 1, lod) * w.VS;
    return d.getHeightAt(x, z) - sub;
  };
}
//NEW: the LOD-0 ground whatever is resident (the editor composes it off disk — B.ground0At),
//with the inversion pinned to lod 0 so both halves live on the same lattice.
function lod0Sampler(w, filed){
  const d = w.director;
  return function(x, z){
    let sub = 0;
    for(const A of filed) sub += LR.appliedDeltaAt(d, A, x, z, 1, 0) * w.VS;
    return w.ground0At(x, z) - sub;
  };
}

//One bake: solve + rasterize against the recovered pre-carve ground, file it (superseding the
//last carve for this route), then rebuild every tile from pristine and re-apply — the editor's
//fold, and the bake's export, in the shape a test can drive.
function bake(w, filed, sampler){
  const pre = sampler(w, filed);
  const sv = PS.solve({ points: ROUTE, curve: 'line', sampleHeight: pre, params: PARAMS });
  const grid = PS.rasterizeCarve(sv, { sampleHeight: pre, gridSpacing: 1 });
  const norm = new Float32Array(grid.delta.length);
  for(let i = 0; i < grid.delta.length; i++) norm[i] = grid.delta[i] / w.VS;
  const asset = { delta: norm, w: grid.w, h: grid.h, worldX: w.world, worldZ: w.world,
                  originX: grid.originX, originZ: grid.originZ, spanX: grid.spanX, spanZ: grid.spanZ };
  filed.length = 0; filed.push(asset);
  w.resetTiles();
  for(const rec of w.all){
    const t = w.live.get(rec.id);
    for(const A of filed) LR.applyBakeAssetToTile(w.director, t, rec.id, A, 1);
  }
  return { sv, grid };
}

//THE NUMBER THAT MATTERS: after the bake, how far is the LOD-0 ground under the road's centre
//from the roadbed the mesh is drawn at? Zero means the road sits on the ground. This is read off
//the LOD-0 tiles deliberately — they are the authoring surface and the thing the bake exports.
function bedError(w, sv){
  let worst = 0, at = null;
  for(let i = 0; i < sv.n; i++){
    const x = sv.x[i], z = sv.z[i];
    if(x < 60 || x > 440) continue;            //skip the end fades, where the road dives under
    const e = w.ground0At(x, z) - (sv.y[i] + sv.params.surfaceOffsetM);
    if(Math.abs(e) > Math.abs(worst)){ worst = e; at = [x.toFixed(0), z.toFixed(0)]; }
  }
  return { m: worst, at: at ? at.join(', ') : '-' };
}

function gridDiff(a, b){
  if(a.w !== b.w || a.h !== b.h || a.originX !== b.originX) return { m: Infinity, at: 'REGRIDDED' };
  let worst = 0;
  for(let i = 0; i < a.delta.length; i++){
    const d = Math.abs(b.delta[i] - a.delta[i]);
    if(d > worst) worst = d;
  }
  return { m: worst };
}

//--- 0. The premise: lod 2 really is a different surface --------------------------------------
//If it were not, every check below would pass trivially and prove nothing. This is the control
//for the whole file.
{
  const w = makeLodWorld(AL, GROUND);
  w.setResident([2]);
  let worst = 0;
  for(let x = 40; x <= 460; x += 1.7){
    const e = w.ground0At(x, 250) - w.director.getHeightAt(x, 250);
    if(Math.abs(e) > Math.abs(worst)) worst = e;
  }
  check(Math.abs(worst) > 1.0,
        `PREMISE: with only lod 2 resident, getHeightAt differs from the lod-0 ground ` +
        `(worst ${worst.toFixed(3)} m — it must be large, or nothing below measures anything)`);
}

//--- 1. THE BUG, REPRODUCED -------------------------------------------------------------------
{
  const w = makeLodWorld(AL, GROUND);
  w.setResident([2]);                          //the camera never flew this corridor
  const filed = [];
  const { sv } = bake(w, filed, residentSampler);
  const e = bedError(w, sv);
  check(Math.abs(e.m) > 0.5,
        `CONTROL: solved against the resident (lod-2) ground, the ground under the road misses ` +
        `the roadbed by ${e.m.toFixed(3)} m at ${e.at} — it must be large`);
}

//--- 2. THE FIX: THE FINISHED GROUND STOPS DEPENDING ON WHERE THE CAMERA WENT -------------------
//⚠ THE CLAIM HERE IS INVARIANCE, NOT ZERO, AND THE DIFFERENCE IS NOT A FUDGE. The carve grid is
//SAMPLED at cell centres and reconstructed BILINEARLY onto the texel lattice, which is then read
//back bilinearly again — three resamplings of a curved surface — so on relief this rough the
//ground lands a few tens of centimetres off the bed even with the whole world at lod 0. That
//floor is pre-existing, independent of this work (it is unchanged by grid spacing, road width
//and shoulder, and check-carve pins the same reconstruction to 1 cm on the LINEAR cross-slope
//where bilinear is exact). It is printed below so it can never be mistaken for a pass.
//What this fix owns is the OTHER term: whether flying to the road changes the ground under it.
{
  const ref = (function(){
    const w = makeLodWorld(AL, GROUND);
    w.setResident([0, 1, 2]);
    return bedError(w, bake(w, [], lod0Sampler).sv);
  })();
  console.log(`       (reconstruction floor with the whole world at lod 0: ${ref.m.toFixed(4)} m ` +
              `at ${ref.at} — pre-existing, not what this file is about)`);
  for(const lods of [[2], [1, 2]]){
    const w = makeLodWorld(AL, GROUND);
    w.setResident(lods);
    const e = bedError(w, bake(w, [], lod0Sampler).sv);
    check(Math.abs(e.m - ref.m) < 1e-3,
          `resident ${JSON.stringify(lods)}: solved against lod-0 ground, the finished ground is ` +
          `the SAME as with the world fully streamed in (${e.m.toFixed(4)} m vs ${ref.m.toFixed(4)} m)`);
  }
  //The control. Same measurement, the old sampler: the ground under the road moves by metres
  //depending on nothing but where the camera has been.
  const oldRef = (function(){
    const w = makeLodWorld(AL, GROUND);
    w.setResident([0, 1, 2]);
    return bedError(w, bake(w, [], residentSampler).sv);
  })();
  const wC = makeLodWorld(AL, GROUND);
  wC.setResident([2]);
  const oldCoarse = bedError(wC, bake(wC, [], residentSampler).sv);
  check(Math.abs(oldCoarse.m - oldRef.m) > 0.5,
        `CONTROL: with the resident-ground sampler it moves ` +
        `${(oldCoarse.m - oldRef.m).toFixed(3)} m between the two — it must be large`);
}

//--- 3. RESIDENCE-INDEPENDENCE ----------------------------------------------------------------
//The invariant that actually matters, and the one that cannot come out right by algebra: the
//SAME road over the SAME terrain must produce the SAME carve however much of the world the
//camera has visited.
{
  function gridFor(lods, sampler){
    const w = makeLodWorld(AL, GROUND);
    w.setResident(lods);
    return bake(w, [], sampler).grid;
  }
  const fine = gridFor([0, 1, 2], lod0Sampler);
  const coarse = gridFor([2], lod0Sampler);
  const d = gridDiff(fine, coarse);
  check(d.m === 0,
        `lod-0 ground: the carve is bit-identical whether the corridor is streamed in or not ` +
        `(worst Δ ${d.m === Infinity ? 'REGRIDDED' : d.m.toExponential(2)} m)`);

  const oldFine = gridFor([0, 1, 2], residentSampler);
  const oldCoarse = gridFor([2], residentSampler);
  const od = gridDiff(oldFine, oldCoarse);
  check(od.m > 0.5,
        `CONTROL: the resident-ground sampler does NOT — flying there changes the world's shape ` +
        `(worst Δ ${od.m === Infinity ? 'REGRIDDED' : od.m.toFixed(3)} m)`);
}

//--- 4. STILL A FIXPOINT ----------------------------------------------------------------------
//Pinning the read at lod 0 must not break the other half: appliedDeltaAt inverts the write on
//the texel lattice, and it is now always asked for lod 0. Bake three times over a world whose
//corridor is only coarse-resident and demand the same grid each time — the question
//check-fixpoint asks, in the residency check-fixpoint's single-tile world cannot express.
{
  const w = makeLodWorld(AL, GROUND);
  w.setResident([2]);
  const filed = [];
  const g1 = bake(w, filed, lod0Sampler).grid;
  const g2 = bake(w, filed, lod0Sampler).grid;
  const g3 = bake(w, filed, lod0Sampler).grid;
  const d12 = gridDiff(g1, g2), d23 = gridDiff(g2, g3);
  check(d12.m < 0.01, `coarse-resident world: bake 2 reproduces bake 1 (worst Δ ${d12.m.toExponential(2)} m)`);
  check(d23.m < 0.01 && d23.m <= d12.m + 1e-3,
        `and it is not compounding (bake 3 Δ ${d23.m.toExponential(2)} m)`);
}

//--- 5. THE EDITOR'S OWN SAMPLERS, BY SOURCE GREP ----------------------------------------------
//Everything above proves the RULE. This proves the editor still follows it — and it has to be a
//grep, because _routeGroundSampler and _objectShapeGroundSampler live in editor/src/layer-bridge.js
//behind a browser-only director and no Node check can drive them. The regression this guards is
//one word long: putting `d.getHeightAt` back as the base term, which would pass every test above
//because none of them import that file.
{
  const fs = require('fs');
  const path = require('path');
  const LB = path.resolve(__dirname, '../../editor/src/layer-bridge');   //every part, concatenated
  const src = fs.readdirSync(LB).filter(f => f.endsWith('.js')).sort().map(f => fs.readFileSync(path.join(LB, f), 'utf8')).join('\n');
  function body(name){
    const i = src.indexOf('function ' + name + '(');
    if(i < 0) return null;
    //To the next top-level `function ` at the same indent — enough to bound one sampler.
    const j = src.indexOf('\n  function ', i + 10);
    return src.slice(i, j < 0 ? src.length : j);
  }
  //⚠ ONE OPTION SET FOR A ROUTE CARVE. The bake and carveAudit both rasterize a route's carve,
  //and for months a comment asked whoever changed one to change the other. They drifted anyway —
  //the bake passed `peers` (what makes two overlapping corridors share a cut instead of each
  //taking the whole difference) and the audit did not, so the audit re-solved a deeper carve than
  //the one on disk and reported the gap as drift, concentrated around exactly the junctions where
  //a real fault would also show. A comment is not a guard; this is.
  {
    const calls = src.match(/PS\.rasterizeCarve\(/g) || [];
    const viaOpts = src.match(/PS\.rasterizeCarve\([^,]+,\s*_routeCarveOpts\(/g) || [];
    check(calls.length > 0 && calls.length === viaOpts.length,
          `every route rasterizeCarve in editor/src/layer-bridge/ goes through _routeCarveOpts ` +
          `(${viaOpts.length} of ${calls.length}) — the bake and the audit cannot cut differently`);
  }

  for(const name of ['_routeGroundSampler', '_objectShapeGroundSampler']){
    const b = body(name);
    check(b != null, `${name} still exists in editor/src/layer-bridge/`);
    if(!b) continue;
    check(/B\.ground0At\(/.test(b),
          `${name} reads the LOD-0 authoring ground (B.ground0At)`);
    check(!/\bd\.getHeightAt\(/.test(b),
          `${name} does NOT read director.getHeightAt — that is the finest-RESIDENT surface, and ` +
          `solving a road or a mound against it is the whole bug this file measures`);
    check(!/residentLodAt/.test(b),
          `${name} does NOT invert the delta at the resident lod — B.ground0At answers off the ` +
          `LOD-0 lattice, so appliedDeltaAt must be asked for lod 0 or the two stop being inverses`);
    check(/appliedDeltaAt\([^)]*,\s*1,\s*0\)/.test(b) || !/appliedDeltaAt/.test(b),
          `${name}'s appliedDeltaAt is pinned to lod 0`);
  }

  //⚠⚠ AND THE ROAD THAT IS DRAWN, NOT ONLY THE ROAD THAT IS SOLVED. The carve moved to lod-0
  //ground; the MESH did not, and it is the half you can see. `_runRouteMeshSync` handed
  //RouteMeshBuilder `ctx.groundAt = getHeightAt` — the finest RESIDENT surface — and route
  //meshes are rebuilt on a route change, a fold or an asset load, NEVER on tile stream-in. So a
  //ribbon built while its corridor sat at lod 2 keeps a box-filtered surface for ever: DRAWN at
  //`H_coarse + lift` while the navmesh, the carve and every compiled build ride `H0 + lift`.
  //That gap is the avatar floating over a road that looks solid, and on this world H0 − H_lod2
  //was measured at rms 0.59 m — several times the lift the whole footing argument is about.
  {
    const b = body('_runRouteMeshSync');
    check(b != null, '_runRouteMeshSync still exists in editor/src/layer-bridge/');
    if(b){
      check(/ctx\.groundAt\s*=/.test(b),
            '_runRouteMeshSync gives RouteMeshBuilder a ground sampler at all');
      check(/B\.ground0At\(/.test(b),
            'the DRAWN route surface is laid on the LOD-0 authoring ground (B.ground0At) — the ' +
            'same surface the carve, the navmesh and a compiled build all use');
      //getHeightAt survives only as the last resort behind a NaN test: a vertex must have a
      //number even where no pristine tile could be composed. Anything else is the bug back.
      const gh = (b.match(/getHeightAt\(/g) || []).length;
      check(gh <= 1,
            `and reaches for director.getHeightAt at most once, as the no-tile fallback ` +
            `(${gh} occurrence(s))`);
      check(/ensureGround0Along|_warmRouteMeshGround/.test(b),
            'and warms the corridor so the fallback is transient rather than permanent');
    }
  }
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
