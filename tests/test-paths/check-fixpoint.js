//check-fixpoint — BAKE IT TWICE. Does the ground come back to the same place?
//
//Dante's shot 4: a road that rendered correctly grew a trench down one side and a fin out of the
//middle after nothing but a REBUILD. Nothing about the route changed, so the suspect is the carve
//round trip:
//
//   pre-carve ground  =  live height − Σ (every filed carve's delta)      (_routeGroundSampler)
//   delta             =  rasterizeCarve(solve, sampleHeight: pre-carve)   (PathSolve)
//   live height       =  pristine + Σ delta                               (applyBakeAssetToTile)
//
//If those invert each other the second bake produces the delta the first one did and the ground
//is a FIXPOINT. If they do not, every bake moves it further, which is what "artifacts on rebuild"
//means.
//
//⚠ THE EDITOR'S carveAudit COULD NOT ANSWER THIS AND SAID 0.0000 m ANYWAY: it compared
//`live − (pre + Σδ)` where `pre` is `live − Σδ`, which is zero by algebra on any world. This
//check has no such escape — it runs the REAL PathSolve and the REAL LayerReplay write, bakes
//three times, and compares grid to grid.
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const AL = {};
for(const f of ['src/js/core/schema.js', 'src/js/core/tile-math.js',
                //TileCache owns streaming.tileTouched, which LayerReplay's write calls now.
                'src/js/runtime/streaming/TileCache.js',
                'src/js/runtime/layers/LayerReplay.js', 'src/js/core/curve.js',
                'src/js/runtime/terrain/PathSolve.js']){
  new Function('ALand', fs.readFileSync(path.join(ROOT, f), 'utf8'))(AL);
}
const LR = AL.runtime.layers.LayerReplay;
const PS = AL.runtime.terrain.PathSolve;

let failures = 0;
function check(ok, label, detail){
  console.log(`[${ok ? ' ok ' : 'FAIL'}] ${label}${detail != null ? ' — ' + detail : ''}`);
  if(!ok) failures++;
}

//--- the world: ONE lod-0 tile, 128 m square, heights encoded into [0, VS] ---------------
//Same shape as a real tile (Float32 normalised 0..1, texel centres wpp apart) so the clamp,
//the reconstruction filter and the texel lattice are all the production ones.
const TS = 128, WORLD = 128, VS = 200;
const wpp = WORLD / (TS - 1);
const stub = { heightSource: { tileSize: TS, maxLod: 0 } };

function makeWorld(groundFn){
  const pristine = new Float32Array(TS * TS);
  for(let py = 0; py < TS; py++) for(let px = 0; px < TS; px++){
    pristine[py * TS + px] = groundFn(px * wpp, py * wpp) / VS;
  }
  const tile = { data: new Float32Array(pristine), width: TS, height: TS, x: 0, y: 0, lod: 0 };
  //getHeightAt, as TerrainDirector._alSampleTile does it: bilinear over the tile's own bounds.
  function heightAt(x, z){
    let fx = x / WORLD * (TS - 1), fy = z / WORLD * (TS - 1);
    if(fx < 0) fx = 0; else if(fx > TS - 1) fx = TS - 1;
    if(fy < 0) fy = 0; else if(fy > TS - 1) fy = TS - 1;
    const x0 = fx | 0, y0 = fy | 0;
    const x1 = x0 < TS - 1 ? x0 + 1 : x0, y1 = y0 < TS - 1 ? y0 + 1 : y0;
    const tx = fx - x0, ty = fy - y0, g = tile.data;
    return (g[y0 * TS + x0] * (1 - tx) * (1 - ty) + g[y0 * TS + x1] * tx * (1 - ty) +
            g[y1 * TS + x0] * (1 - tx) * ty       + g[y1 * TS + x1] * tx * ty) * VS;
  }
  return { pristine, tile, heightAt };
}

//_routeGroundSampler, to the letter: the live height minus what every filed delta ACTUALLY
//added to the ground. The subtraction is LayerReplay.appliedDeltaAt — the shipping inverse of
//the shipping write — because a hand-rolled bilinear read of the grid here is precisely the bug
//this file exists to catch, and a test that reimplements the thing under test proves nothing.
function groundSampler(w, filed){
  return function(x, z){
    let sub = 0;
    for(const A of filed) sub += LR.appliedDeltaAt(stub, A, x, z, 1, 0);
    return w.heightAt(x, z) - sub * VS;
  };
}

//The naive recovery this replaced — a plain bilinear read of the delta grid — kept as the
//CONTROL. It must fail the fixpoint test, or the fix is not the reason the fix passes.
function naiveSampler(w, filed){
  return function(x, z){
    let sub = 0;
    for(const A of filed){
      const ox = A.originX, oz = A.originZ, sx = A.spanX, sz = A.spanZ, gw = A.w, gh = A.h;
      if(x < ox || x > ox + sx || z < oz || z > oz + sz) continue;
      let fx = (x - ox) / sx * gw - 0.5, fz = (z - oz) / sz * gh - 0.5;
      if(fx < 0) fx = 0; else if(fx > gw - 1) fx = gw - 1;
      if(fz < 0) fz = 0; else if(fz > gh - 1) fz = gh - 1;
      const x0 = fx | 0, z0 = fz | 0;
      const x1 = x0 < gw - 1 ? x0 + 1 : x0, z1 = z0 < gh - 1 ? z0 + 1 : z0;
      const tx = fx - x0, tz = fz - z0, g = A.delta;
      sub += g[z0 * gw + x0] * (1 - tx) * (1 - tz) + g[z0 * gw + x1] * tx * (1 - tz) +
             g[z1 * gw + x0] * (1 - tx) * tz       + g[z1 * gw + x1] * tx * tz;
    }
    return w.heightAt(x, z) - sub * VS;
  };
}

//One bake: solve against the recovered pre-carve ground, rasterize, file (superseding the last
//carve for this route), then recompose the tile as the editor does — pristine, then every
//visible grid delta.
function bake(w, filed, points, params, sampler){
  const pre = (sampler || groundSampler)(w, filed);
  const sv = PS.solve({ points, curve: 'line', sampleHeight: pre, params });
  const grid = PS.rasterizeCarve(sv, { sampleHeight: pre, gridSpacing: 1 });
  const norm = new Float32Array(grid.delta.length);
  for(let i = 0; i < grid.delta.length; i++) norm[i] = grid.delta[i] / VS;
  const asset = { delta: norm, w: grid.w, h: grid.h, worldX: WORLD, worldZ: WORLD,
                  originX: grid.originX, originZ: grid.originZ, spanX: grid.spanX, spanZ: grid.spanZ };
  filed.length = 0; filed.push(asset);
  w.tile.data.set(w.pristine);
  for(const A of filed) LR.applyBakeAssetToTile(stub, w.tile, 0, A, 1);
  return grid;
}

//Worst |Δ| in metres between two carve grids of the same layout.
function drift(a, b){
  if(a.w !== b.w || a.h !== b.h || a.originX !== b.originX) return { m: Infinity, at: 'REGRIDDED' };
  let worst = 0, at = null;
  for(let i = 0; i < a.delta.length; i++){
    const dv = Math.abs(b.delta[i] - a.delta[i]);
    if(dv > worst){
      worst = dv;
      at = [(a.originX + ((i % a.w) + 0.5) / a.w * a.spanX).toFixed(1),
            (a.originZ + ((i / a.w | 0) + 0.5) / a.h * a.spanZ).toFixed(1)];
    }
  }
  return { m: worst, at: at ? at.join(', ') : '-' };
}

const ROUTE = [{ x: 10, y: 0, z: 64 }, { x: 64, y: 0, z: 64 }, { x: 118, y: 0, z: 64 }];
const PARAMS = { widthM: 5, featherM: 2, shoulderM: 2, carveDepthM: 0.3, maxGradePct: 8 };

//--- 1. Mid-range ground: the round trip must close ---------------------------------------
//A hillside sitting in the middle of the encoding range, where nothing can clamp. This is the
//control: if the carve is not a fixpoint even here, the mechanism is the reconstruction and not
//the rail, and the next section's number means nothing.
{
  const w = makeWorld((x, z) => 60 + 12 * Math.sin(x * 0.05) + 0.10 * z);
  const filed = [];
  const g1 = bake(w, filed, ROUTE, PARAMS);
  const g2 = bake(w, filed, ROUTE, PARAMS);
  const g3 = bake(w, filed, ROUTE, PARAMS);
  const d12 = drift(g1, g2), d23 = drift(g2, g3);
  check(d12.m < 0.01, `mid-range ground: bake 2 reproduces bake 1 (worst Δ ${d12.m.toFixed(4)} m at ${d12.at})`);
  check(d23.m <= d12.m + 1e-6, `mid-range ground: it is not compounding (bake 3 Δ ${d23.m.toFixed(4)} m)`);
}

//--- 2. The naive recovery, as a CONTROL -----------------------------------------------------
//The same world and the same road, recovered the way it used to be: a plain bilinear read of the
//delta grid. If this passed, section 1 would be passing for some reason other than the fix.
{
  const w = makeWorld((x, z) => 60 + 12 * Math.sin(x * 0.05) + 0.10 * z);
  const filed = [];
  const g1 = bake(w, filed, ROUTE, PARAMS, naiveSampler);
  const g2 = bake(w, filed, ROUTE, PARAMS, naiveSampler);
  const d12 = drift(g1, g2);
  check(d12.m > 0.05, `CONTROL: the old bilinear recovery does NOT reproduce itself ` +
                      `(worst Δ ${d12.m.toFixed(4)} m at ${d12.at} — it must be large)`);
}

//--- 3. Low ground, still inside the encoding range ------------------------------------------
//A road cut into ground a metre or two off the bottom of the encoding range. Nothing clamps here;
//this is coverage of the low end, where the next section's limit starts to bite.
{
  const w = makeWorld((x, z) => 6 + 9 * Math.max(0, Math.sin(x * 0.05)) + 0.02 * z);
  const filed = [];
  const g1 = bake(w, filed, ROUTE, PARAMS);
  const g2 = bake(w, filed, ROUTE, PARAMS);
  let clipped = 0;
  for(let i = 0; i < w.tile.data.length; i++) if(w.tile.data[i] <= 1e-7) clipped++;
  const d12 = drift(g1, g2);
  check(clipped === 0, `low ground: nothing reaches the encoding floor (${clipped} texels clamped)`);
  check(d12.m < 0.01, `low ground: bake 2 reproduces bake 1 (worst Δ ${d12.m.toFixed(4)} m)`);
}

//--- 4. THE ENCODING RAIL: a known limit, pinned so it stays known ---------------------------
//⚠ THIS SECTION ASSERTS A BUG, ON PURPOSE. applyBakeAssetToTile writes `data[i] + dv` CLAMPED to
//[0,1], so a cut that would drive the ground below the bottom of the encoding range is silently
//truncated. Those metres never landed, so `getHeightAt − appliedDelta` recovers a pre-carve
//surface too HIGH by exactly what was truncated, and the next bake cuts deeper from the phantom.
//No inverse can fix this: the information is gone at the write. The cures are elsewhere — widen
//the world's verticalRange, or teach the carve not to ask for ground the encoding cannot hold —
//and until one of them is chosen, ALand.debug.carveAudit's `railed` column is what says whether
//this is firing in a real world. If this check starts FAILING, the rail was fixed; delete it and
//say so.
{
  const w = makeWorld((x, z) => 0.6 + 14 * Math.max(0, Math.sin(x * 0.05)));
  const filed = [];
  const deep = { widthM: 5, featherM: 2, shoulderM: 2, carveDepthM: 1.5, maxGradePct: 4 };
  const g1 = bake(w, filed, ROUTE, deep);
  const g2 = bake(w, filed, ROUTE, deep);
  let clipped = 0;
  for(let i = 0; i < w.tile.data.length; i++) if(w.tile.data[i] <= 1e-7) clipped++;
  const d12 = drift(g1, g2);
  check(clipped > 0, `the cut really does reach the encoding floor (${clipped} texels clamped)`);
  check(d12.m > 0.01, `KNOWN LIMIT: a clamped write cannot be inverted, so it ratchets ` +
                      `(worst Δ ${d12.m.toFixed(4)} m at ${d12.at}) — see the note above`);
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
