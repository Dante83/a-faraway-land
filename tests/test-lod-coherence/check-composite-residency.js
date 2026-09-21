//check-composite-residency — TerrainCompositor.recompute must produce the SAME heightfield
//no matter which tiles happened to be resident when each layer's result was cached.
//
//DANTE'S BUG: "right down the middle of our volcano we seem to have generated a tear.
//The mesh on one tile is completely separated from the other." A visibility toggle made it
//vanish, which is the signature of a stale layer-cache entry: hiding a layer prunes its
//entry (recompute step 5) and showing it again forces a cold full replay.
//
//THE ASYMMETRY UNDER TEST. recompute reverts and re-authors two different sets:
//
//   step 2   acc  is built only for tiles in `touched` = union of each layer's res.cov
//   step 4   resetHeightToBase() reverts EVERY tile that has a _compBase snapshot,
//            then only `touched` is written back from acc
//
//`res.cov` on a cache HIT is the coverage set from an older resident set, and the height
//cache is smaller than a full-size world's tile count (192 slots vs 341 tiles at
//4096 m / tileSize 256), so eviction and re-streaming are continuous. Any tile that is
//resident now but absent from a grid layer's cached cov was therefore either reverted to
//pristine and never re-authored, or folded without that layer's delta while its neighbours
//kept it. On a whole-world bake that is a full-amplitude step — hundreds of metres — landing
//exactly on a tile boundary. At LOD 3 on a 4096 m world that boundary IS the world centre,
//with 8 m texels: a stair-stepped cliff wall down the middle.
//
//THE REFERENCE, as everywhere else in this suite: a cold fold with every tile resident and
//no cache state at all. Whatever residency the incremental path saw, the committed tiles
//must be byte-identical to that.
const C = require('./common');
const fs = require('fs');
const path = require('path');

const ALand = C.loadRuntime();
//TerrainCompositor and the mask/blend helpers it folds through aren't in common's FILES
//(that harness is about the per-tile producers); load them over the same namespace.
for(const f of ['src/js/runtime/layers/LayerMask.js',
                'src/js/runtime/layers/Layer.js',
                'src/js/runtime/streaming/TileCache.js',   //owns streaming.tileTouched (every height write)
                'src/js/runtime/layers/TerrainCompositor.js']){
  const p = path.resolve(C.ROOT, f);
  if(!fs.existsSync(p)) throw new Error('harness: missing ' + f);
  new Function('ALand', 'THREE', 'console', fs.readFileSync(p, 'utf8'))(ALand, {}, console);
}

const TCo = ALand.runtime.layers.TerrainCompositor;
const pristine = (wx, wz) => 0.30 + 0.02 * Math.sin(wx * 0.05) + 0.0003 * wz;

//--- three whole-world bake layers, mountainpeak's shape ------------------------
//A cone centred on the world centre (the volcano), a ridge field (erosion), and a low
//shore lift. Amplitudes are large enough that dropping any one of them from a single tile
//is unmistakable rather than a rounding difference.
function grid(n, worldSize, fn){
  const delta = new Float32Array(n * n);
  for(let j = 0; j < n; j++){
    for(let i = 0; i < n; i++){
      delta[j * n + i] = fn((i + 0.5) / n * worldSize, (j + 0.5) / n * worldSize);
    }
  }
  return { delta, w: n, h: n, worldX: worldSize, worldZ: worldSize };
}
const WORLD = 256;
const cone = grid(160, WORLD, (wx, wz) => {
  const r = Math.hypot(wx - WORLD / 2, wz - WORLD / 2);
  return 0.40 * Math.max(0, 1 - r / (WORLD * 0.42));
});
const ridges = grid(160, WORLD, (wx, wz) => 0.03 * Math.sin(wx * 0.31) * Math.cos(wz * 0.27));
const shore  = grid(160, WORLD, (wx) => 0.02 * Math.max(0, 1 - wx / WORLD));
const ASSETS = { 'bake-1': cone, 'bake-2': ridges, 'bake-3': shore };

function bakeOp(action, bakeId){ return { op: { kind: 'bake', action, payload: { bakeId } } }; }
function makePlan(){
  return [
    { layerId: 'noise',   blend: 'add', opacity: 1, ops: [bakeOp(1, 'bake-1')] },
    { layerId: 'erosion', blend: 'add', opacity: 1, ops: [bakeOp(2, 'bake-2')] },
    { layerId: 'shore',   blend: 'add', opacity: 1, ops: [bakeOp(3, 'bake-3')] }
  ];
}
//One ctx shape, bound to whichever world is folding — ctx.field() must hand the BrushEngine
//that world's director, and stroke ops go through it.
let CURRENT = null;
const ctx = {
  resolveBake(id){ return ASSETS[id] || null; },
  resolveTip(){ return null; },
  field(){ return new ALand.runtime.tools.HeightField(CURRENT.director); }
};
function fold(world, plan){
  CURRENT = world;
  //common.makeWorld's director has no paintStroke (its checks drive the BrushEngine
  //directly); LayerReplay's stroke path goes through it.
  if(!world.director.paintStroke){
    world.director.paintStroke = function(o){ return world.engine.applyStroke(o); };
  }
  return TCo.recompute(world.director, plan, ctx);
}

//--- world helpers --------------------------------------------------------------
//common.makeWorld installs LOD 0 (2x2), 1 and 2. The LOD-1/LOD-2 tiles are the ones whose
//quadrant boundaries land on the world centre, which is where Dante's tear is.
const ALL = [[0, 0, 0], [0, 1, 0], [0, 1, 1], [0, 0, 1], [1, 0, 0], [2, 0, 0]];

function evict(world, lod, tx, ty){
  const id = world.tm.tileId(lod, tx, ty);
  world.map.delete(id);
  delete world.director._compBase[id];        //TerrainDirector.heightCache.onEvict does this
}
//Re-stream: a pristine tile from disk, then the layer-bridge stream-in hook, which re-applies
//every visible bake asset (grid ops never journal — they re-apply from their assets here).
function restream(world, lod, tx, ty){
  const id = world.tm.tileId(lod, tx, ty);
  const t = world.buildTile(lod, tx, ty);
  world.map.set(id, { tile: t, lastUsed: 0 });
  for(const gid of ['bake-1', 'bake-2', 'bake-3']){
    ALand.runtime.layers.LayerReplay.applyBakeAssetToTile(world.director, t, id, ASSETS[gid], 1);
  }
}

//The reference: a throwaway world, every tile resident, no cache state.
function coldFold(){
  const w = C.makeWorld(ALand, pristine);
  fold(w, makePlan());
  const out = new Map();
  w.map.forEach((e, id) => out.set(id, e.tile.data.slice()));
  return out;
}
const REF = coldFold();

//Compare every resident tile against the cold reference. Byte-exact: both sides run the
//same producer over the same grids, so any difference at all is a dropped or doubled layer.
function diffVsRef(world){
  let worst = 0, where = null;
  world.map.forEach((e, id) => {
    const ref = REF.get(id);
    if(!ref) return;
    const live = e.tile.data;
    for(let i = 0; i < live.length; i++){
      const d = Math.abs(live[i] - ref[i]);
      if(d > worst){ worst = d; where = `lod${e.tile.lod} (${e.tile.x},${e.tile.y}) texel ${i}`; }
    }
  });
  return { worst, where };
}

//--- 0. the reference is not trivially flat ------------------------------------
{
  const t = REF.get(ALand.core.tileMath.tileId(0, 0, 0));
  let lo = Infinity, hi = -Infinity;
  for(const v of t) { if(v < lo) lo = v; if(v > hi) hi = v; }
  C.check(hi - lo > 0.1, 'the three bakes actually build relief to compare against',
          `range ${lo.toFixed(3)}..${hi.toFixed(3)}`);
}

//--- 1. cold fold, then a second fold with the cache warm ----------------------
//The plain cache-hit path with a stable resident set. This has always worked; it is here so
//a regression in the hit path is not mistaken for the residency bug below.
{
  const w = C.makeWorld(ALand, pristine);
  fold(w, makePlan());
  fold(w, makePlan());
  const d = diffVsRef(w);
  C.check(d.worst < 1e-9, 'a second fold over an unchanged resident set is idempotent', d.where);
}

//--- 2. THE BUG: evict + re-stream between folds -------------------------------
//The tile is in `loadedAtReplay` (it was resident when the layers were replayed), so
//_spatiallyCovered reports the grid entries as still covering — no invalidation. Whether
//the fold then reproduces the cold reference is the whole question.
{
  const w = C.makeWorld(ALand, pristine);
  fold(w, makePlan());

  evict(w, 0, 1, 1);
  restream(w, 0, 1, 1);
  fold(w, makePlan());

  const d = diffVsRef(w);
  C.check(d.worst < 1e-9, 'an evicted + re-streamed tile folds to the cold reference',
          `maxDiff ${d.worst.toExponential(3)} at ${d.where}`);
}

//--- 3. a tile that streams in AFTER the layers were replayed ------------------
//It is absent from every cached cov, so `touched` misses it — while resetHeightToBase
//reverts it (the stream-in hook gave it a _compBase snapshot). This is the boot shape:
//tiles keep arriving while the erosion layer's replay is still running.
{
  const w = C.makeWorld(ALand, pristine);
  evict(w, 0, 1, 1);                          //fold with this tile NOT resident
  fold(w, makePlan());

  restream(w, 0, 1, 1);                       //…then it arrives
  fold(w, makePlan());

  const d = diffVsRef(w);
  C.check(d.worst < 1e-9, 'a tile that streams in after the replay folds to the cold reference',
          `maxDiff ${d.worst.toExponential(3)} at ${d.where}`);
}

//--- 4. the neighbour test — is there a STEP across a tile boundary? -----------
//The rendered symptom, measured directly: LOD-0 tiles (0,0) and (1,0) share the world
//column x = 128, and edge-aligned tiles store that column in both. A tear is those two
//copies disagreeing.
{
  const w = C.makeWorld(ALand, pristine);
  fold(w, makePlan());
  evict(w, 0, 1, 0);
  restream(w, 0, 1, 0);
  fold(w, makePlan());

  const ts = w.tileSize;
  const left  = w.director.heightCache.get(w.tm.tileId(0, 0, 0));
  const right = w.director.heightCache.get(w.tm.tileId(0, 1, 0));
  let step = 0;
  for(let py = 0; py < ts; py++){
    const d = Math.abs(left.data[py * ts + (ts - 1)] - right.data[py * ts + 0]);
    if(d > step) step = d;
  }
  //Scaled to metres by the harness's verticalRange [0,100] so the number reads the way the
  //editor's HUD does.
  C.check(step < 1e-9, 'no height step across the shared tile border',
          `${(step * 100).toFixed(1)} m`);
}

//--- 5. eviction alone (no re-stream) must not disturb the survivors -----------
{
  const w = C.makeWorld(ALand, pristine);
  fold(w, makePlan());
  evict(w, 0, 0, 1);
  fold(w, makePlan());

  const d = diffVsRef(w);
  C.check(d.worst < 1e-9, 'evicting a tile leaves every remaining tile correct',
          `maxDiff ${d.worst.toExponential(3)} at ${d.where}`);
}

//--- 6. churn: several evict/re-stream rounds -----------------------------------
//The steady state of flying around a world whose tile count exceeds the cache.
{
  const w = C.makeWorld(ALand, pristine);
  fold(w, makePlan());
  const cycle = [[0, 0, 0], [0, 1, 0], [1, 0, 0], [0, 1, 1], [2, 0, 0], [0, 0, 1]];
  for(let round = 0; round < 3; round++){
    for(const [lod, tx, ty] of cycle){
      evict(w, lod, tx, ty);
      restream(w, lod, tx, ty);
      fold(w, makePlan());
    }
  }
  const d = diffVsRef(w);
  C.check(d.worst < 1e-9, 'sustained evict/re-stream churn stays on the cold reference',
          `maxDiff ${d.worst.toExponential(3)} at ${d.where}`);
  C.check(w.map.size === ALL.length, 'and the full tile set is still resident', `${w.map.size}`);
}

//--- 7. a MIXED layer: grid bake + brush strokes -------------------------------
//mountainpeak's "Erosion bake" layer is exactly this — one `bake` op (bake-2) followed by
//two `smooth` strokes of 157 and 158 dabs. The two op classes recompose by different
//routes: grid deltas re-apply from their assets at stream-in, strokes come back through the
//height journal. A layer carrying both has to survive residency churn on both routes at
//once, and _hasGridOps sends the whole entry down the grid branch of _spatiallyCovered.
function strokeOp(action, toolId, dabs, radius){
  return { op: { action, kind: 'stroke', toolId,
                 payload: { radius: radius || 40, strength: 0.6, dabs } } };
}
const MIXED_DABS = [];
for(let i = 0; i < 12; i++) MIXED_DABS.push({ worldX: 40 + i * 14, worldZ: 96 + (i % 3) * 20 });

function mixedPlan(){
  return [
    { layerId: 'noise',   blend: 'add', opacity: 1, ops: [bakeOp(1, 'bake-1')] },
    { layerId: 'erosion', blend: 'add', opacity: 1,
      ops: [bakeOp(2, 'bake-2'), strokeOp(3, 'raise', MIXED_DABS, 30), strokeOp(4, 'smooth', MIXED_DABS, 48)] },
    { layerId: 'shore',   blend: 'add', opacity: 1, ops: [bakeOp(5, 'bake-3')] }
  ];
}
//Re-stream under the mixed plan: the journal carries the strokes, the assets carry the grids
//(mirrors layer-bridge's heightStreamer.onTileLoaded, which runs the journal apply first).
function restreamMixed(world, lod, tx, ty){
  const id = world.tm.tileId(lod, tx, ty);
  const t = world.buildTile(lod, tx, ty);
  world.map.set(id, { tile: t, lastUsed: 0 });
  world.director._applyHeightJournalToTile(t);
  for(const gid of ['bake-1', 'bake-2', 'bake-3']){
    ALand.runtime.layers.LayerReplay.applyBakeAssetToTile(world.director, t, id, ASSETS[gid], 1);
  }
}
function mixedRef(){
  const w = C.makeWorld(ALand, pristine);
  fold(w, mixedPlan());
  const out = new Map();
  w.map.forEach((e, id) => out.set(id, e.tile.data.slice()));
  return out;
}
const MIXED_REF = mixedRef();
function diffVsMixedRef(world){
  let worst = 0, where = null;
  world.map.forEach((e, id) => {
    const ref = MIXED_REF.get(id);
    if(!ref) return;
    for(let i = 0; i < e.tile.data.length; i++){
      const d = Math.abs(e.tile.data[i] - ref[i]);
      if(d > worst){ worst = d; where = `lod${e.tile.lod} (${e.tile.x},${e.tile.y}) texel ${i}`; }
    }
  });
  return { worst, where };
}
{
  const w = C.makeWorld(ALand, pristine);
  fold(w, mixedPlan());
  evict(w, 0, 1, 1);
  restreamMixed(w, 0, 1, 1);
  fold(w, mixedPlan());
  const d = diffVsMixedRef(w);
  C.check(d.worst < 1e-9, 'a mixed grid+stroke layer survives evict/re-stream',
          `maxDiff ${d.worst.toExponential(3)} at ${d.where}`);
}

//--- 8. BOOT: tiles that arrive before the grid assets load ---------------------
//layers.json and the assets/ blobs load asynchronously while tiles are already streaming, so
//_visibleBakeEntries() is EMPTY for the first arrivals: they land pristine and, because
//nothing edited them, with no _compBase snapshot either. Coarse tiles are enqueued first, so
//the LOD-1/LOD-2 quadrants — whose boundaries are the world centre — are the likeliest to
//land in that window. The boot-final fold has to bring them all the way up.
{
  const w = C.makeWorld(ALand, pristine);
  //Early arrivals: pristine, untouched, no snapshot. (makeWorld already leaves them so.)
  C.check(Object.keys(w.director._compBase).length === 0, 'boot: no tile has a base snapshot yet');
  fold(w, mixedPlan());
  const d = diffVsMixedRef(w);
  C.check(d.worst < 1e-9, 'boot: the first fold lifts every pristine tile to the reference',
          `maxDiff ${d.worst.toExponential(3)} at ${d.where}`);
}
{
  //…and the half-and-half case: fold with two tiles missing, then they arrive.
  const w = C.makeWorld(ALand, pristine);
  evict(w, 1, 0, 0); evict(w, 2, 0, 0);
  fold(w, mixedPlan());
  restreamMixed(w, 1, 0, 0); restreamMixed(w, 2, 0, 0);
  fold(w, mixedPlan());
  const d = diffVsMixedRef(w);
  C.check(d.worst < 1e-9, 'boot: coarse tiles arriving after the first fold reach the reference',
          `maxDiff ${d.worst.toExponential(3)} at ${d.where}`);
}

//--- 9. a cache entry that CLAIMS a tile it has no result for ------------------
//_spatiallyCovered's grid branch only asks whether every resident id appears in
//`loadedAtReplay`. It never asks whether the entry actually produced a result for that id —
//so an entry can report "still covering" while `tiles`/`cov` are missing the tile. The fold
//then reverts it (resetHeightToBase reverts everything with a snapshot) and never writes it
//back, because `touched` is built from the covs. That is the tear: one tile at pristine
//height against neighbours carrying 400 m of bake.
//
//Rather than assume which caller can produce that state, poke it directly: the module must
//be robust to it, not merely lucky in the callers it has today.
{
  const w = C.makeWorld(ALand, pristine);
  fold(w, mixedPlan());

  const victim = w.tm.tileId(0, 1, 1);
  const lc = w.director._layerCache;
  for(const layerId in lc){
    if(!lc.hasOwnProperty(layerId)) continue;
    const e = lc[layerId];
    delete e.tiles[victim];                 //no result for this tile…
    delete e.cov[victim];                   //…and it contributes nothing to `touched`
    e.loadedAtReplay[victim] = true;        //…but the entry still claims to cover it
  }
  fold(w, mixedPlan());

  const d = diffVsMixedRef(w);
  C.check(d.worst < 1e-9, 'a cache entry missing a tile it claims must not leave that tile behind',
          `maxDiff ${d.worst.toExponential(3)} at ${d.where}`);
}

//--- 10. THE BOOT RACE: a fold that runs before the grid assets have loaded -----
//layer-bridge._replayAsync ships an op's delta only `if(B._bakeAssets[gid])`, and
//loadGridAssets() resolves asynchronously while tiles are already streaming and
//onMaterialsReady/stream-in hooks are already scheduling folds. Miss that window and the
//layer replays to base + NOTHING — yet the result carries the layer's real op signature,
//so _cacheValid (signature + spatial coverage) accepts it forever after. The bake is then
//simply absent from the fold, and only a prune brings it back: hide the layer, show it
//again, and it reappears. That is precisely what Dante saw.
{
  const w = C.makeWorld(ALand, pristine);
  let assetsLoaded = false;
  const bootCtx = {
    resolveBake(id){ return assetsLoaded ? (ASSETS[id] || null) : null; },
    resolveTip(){ return null; },
    field(){ return new ALand.runtime.tools.HeightField(w.director); }
  };
  w.director.paintStroke = o => w.engine.applyStroke(o);

  TCo.recompute(w.director, mixedPlan(), bootCtx);      //assets not loaded yet
  const cachedWhileMissing = Object.keys(w.director._layerCache || {}).length;
  C.check(cachedWhileMissing === 0,
          'a replay with unresolved grid assets is NOT cached', `${cachedWhileMissing} entries`);

  assetsLoaded = true;
  TCo.recompute(w.director, mixedPlan(), bootCtx);      //…and now they are
  const d = diffVsMixedRef(w);
  C.check(d.worst < 1e-9, 'the next fold once the assets land reaches the reference',
          `maxDiff ${d.worst.toExponential(3)} at ${d.where}`);
  C.check(Object.keys(w.director._layerCache).length === 3,
          'and only then are the layer results cached');
}

C.finish();
