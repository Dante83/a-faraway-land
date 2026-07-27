//check-author-ordering — a splat tile that arrives before its height tile must not poison
//the index caches, and a fold that resolves no materials must not blank the world.
//
//DANTE'S BUG: "when I first load a project the textures for all the tiles don't seem to get
//compiled or viewed right away… sections where our rock terrain seems missing. Oddly this
//mostly seems to impact rocky soil and snow bits but not everything."
//
//Mechanism. _authorTile defers a tile whose height hasn't streamed yet, because procedural
//masks (rock-on-slope, snow-on-altitude) read that height and a `fill` layer authored
//without its mask covers the whole tile. But it used to allocate the splat2/idx/idx2 halves
//BEFORE taking that bail, and TileStreamer.enqueue skips any id its cache already holds. So
//the deferral permanently blocked the real on-disk index tile: _idxTexturesFor handed the
//shader the 1x1 all-255 empty pair, splatAccum rejected every slot, and the patch drew flat
//u_fallbackColor. Only the MASKED layers hit the bail, which is why it read as "rocky soil
//and snow are missing" rather than "everything is missing".
//
//Second failure in the same window: at boot the layer stack is LayerStack.defaultStack()
//(hardcoded rock/dirt/grass) until layers.json lands, and onMaterialsReady fires a full fold
//independently of that chain. TextureCompositor drops a layer whose materialId doesn't
//resolve, so folding a foreign project's stack resolved NOTHING and authored all-255 ids
//over every resident tile.
//
//Pure Node over the REAL TextureCompositor / TileCache / TileStreamer with the suite's THREE
//stub. The CPU fold path runs (no _splatGPU), which is the reference implementation anyway.

const fs = require('fs');
const path = require('path');
const H = require('./common.js');

const ROOT = H.ROOT;
const ALand = H.loadALand();

//TileCache + TileStreamer are the pieces that decide "is this id already cached", so they
//must be the real ones, not the plain Maps makeWorld uses.
for(const f of ['src/js/runtime/streaming/TileCache.js', 'src/js/runtime/streaming/TileStreamer.js']){
  new Function('ALand', 'THREE', 'console', fs.readFileSync(path.join(ROOT, f), 'utf8'))
    (ALand, H.THREE_STUB, console);
}

const tm = ALand.core.tileMath;
const TC = ALand.runtime.layers.TextureCompositor;
const EMPTY_ID = 255;
const TILE = 8;                     //tiny: these checks read whole byte buffers back

//--- a director with real caches ------------------------------------------------
//Only the fields recompute()/_authorTile touch. No _splatGPU → the CPU fold, whose bytes we
//can read directly off tile.data.
function makeDirector(materials){
  const C = ALand.runtime.streaming.TileCache;
  const d = {
    _ready: true,
    heightSource: { tileSize: TILE, maxLod: 0 },
    mapJson: { bounds: { verticalRange: [0, 100], heightEncoding: [0, 100] } },
    worldAuthority: { invalidateTile(){} },
    splatCache: new C(64), splat2Cache: new C(64),
    splatIdxCache: new C(64), splatIdx2Cache: new C(64),
    heightCache: new C(64),
    splatSource: {}, splat2Source: {}, splatIdxSource: {}, splatIdx2Source: {},
    materialLibrary: {
      ready: true,
      materials: materials.map(n => ({ name: n })),
      getIndex(name){ const i = materials.indexOf(name); return i < 0 ? undefined : i; }
    },
    refreshSplatBindings(){ d._bindCount = (d._bindCount || 0) + 1; }
  };
  const engine = new ALand.runtime.tools.BrushEngine(d);
  d.getBrushEngine = () => engine;
  d.paintStroke = o => engine.applyStroke(o);
  return d;
}

function addSplat(d, id){
  d.splatCache.set(id, { width: TILE, height: TILE, x: 0, y: 0, lod: 0, data: null, texture: null });
}
//A height tile with real relief, so a slope mask has something to gate on.
function addHeight(d, id){
  const data = new Float32Array(TILE * TILE);
  for(let i = 0; i < data.length; i++) data[i] = (i % TILE) / TILE;
  d.heightCache.set(id, { width: TILE, height: TILE, x: 0, y: 0, lod: 0, data, texture: null });
}

//Bottom-to-top plan: a base layer plus one masked `fill` layer — the rock-on-slope shape
//that is exactly what the height bail exists for.
function plan(baseMat, maskedMat){
  return [
    { layerId: 'base', materialId: baseMat, isBase: true, opacity: 1, ops: [] },
    { layerId: 'rock', materialId: maskedMat, fill: true, opacity: 1, ops: [],
      mask: { type: 'slope', min: 0, max: 90, feather: 5 } }
  ];
}
const ctx = H.makeCtx({}, {});

//--- 1. the bail must not touch the index caches --------------------------------
{
  const d = makeDirector(['sand', 'rock']);
  const id = tm.tileId(0, 0, 0);
  addSplat(d, id);                                   //splat arrived, height did NOT

  const ran = TC.recompute(d, plan('sand', 'rock'), ctx, null);

  H.ok(ran === true, 'the fold runs (it is the tile that is deferred, not the recompute)');
  H.ok(!d.splatIdxCache.has(id),  'a deferred tile leaves splatIdxCache untouched');
  H.ok(!d.splatIdx2Cache.has(id), 'and splatIdx2Cache');
  H.ok(!d.splat2Cache.has(id),    'and splat2Cache');
  H.ok(d.splatCache.get(id).data === null, 'and never writes the weight half either');

  //The whole point of not inserting: the streamer can still fetch the real tile.
  const s = new ALand.runtime.streaming.TileStreamer({ cache: d.splatIdxCache, decoder: () => Promise.resolve({}) });
  s.enqueue(id, '/splatIdx/0/0/0.png', 1, 0, 0, 0);
  H.ok(s.queue.length === 1, 'so the on-disk splatIdx tile is still enqueued');
}

//--- 2. a placeholder does not count as cached ----------------------------------
{
  const C = ALand.runtime.streaming.TileCache;
  const cache = new C(64);
  const id = tm.tileId(0, 1, 1);
  cache.set(id, { width: TILE, height: TILE, x: 1, y: 1, lod: 0, data: null, texture: null, _placeholder: true });

  const s = new ALand.runtime.streaming.TileStreamer({ cache, decoder: () => Promise.resolve({}) });
  s.enqueue(id, '/splatIdx/0/1/1.png', 1, 0, 1, 1);
  H.ok(cache.isPlaceholder(id) === true, 'isPlaceholder sees the compositor stand-in');
  H.ok(s.queue.length === 1, 'and the streamer fetches over it');

  cache.get(id)._placeholder = false;                //…the fold filled it in
  const s2 = new ALand.runtime.streaming.TileStreamer({ cache, decoder: () => Promise.resolve({}) });
  s2.enqueue(id, '/splatIdx/0/1/1.png', 1, 0, 1, 1);
  H.ok(s2.queue.length === 0, 'real content is cached content — no redundant fetch');
}

//--- 3. once height lands, the tile authors real ids ----------------------------
{
  const d = makeDirector(['sand', 'rock']);
  const id = tm.tileId(0, 0, 0);
  addSplat(d, id);
  TC.recompute(d, plan('sand', 'rock'), ctx, null);   //deferred

  addHeight(d, id);
  TC.recompute(d, plan('sand', 'rock'), ctx, null);   //now authorable

  const idx = d.splatIdxCache.get(id);
  H.ok(!!idx && !!idx.data, 'the index half exists once the height tile is there');
  H.ok(d.splatIdxCache.isPlaceholder(id) === false, 'and is no longer a placeholder');

  const w = d.splatCache.get(id).data;
  let named = 0;
  for(let i = 0; i < TILE * TILE; i++){
    if(w[i * 4] > 0 && idx.data[i * 4] !== EMPTY_ID) named++;
  }
  H.ok(named === TILE * TILE, 'every weighted texel names a real material id, not 255',
       `${named}/${TILE * TILE}`);
}

//--- 4. an unresolvable stack must not blank tiles ------------------------------
{
  const d = makeDirector(['sand', 'rock']);
  const id = tm.tileId(0, 0, 0);
  addSplat(d, id); addHeight(d, id);
  TC.recompute(d, plan('sand', 'rock'), ctx, null);
  const before = d.splatIdxCache.get(id).data.slice();

  //Boot shape: the default stack's names against this project's library.
  const ran = TC.recompute(d, plan('grass', 'dirt'), ctx, null);
  const after = d.splatIdxCache.get(id).data;

  H.ok(ran === false, 'a fold that resolves NO material reports not-run so the caller re-arms');
  H.ok(Buffer.compare(Buffer.from(before), Buffer.from(after)) === 0,
       'and leaves the previously authored ids alone');

  //An empty stack is a different statement and must still author.
  H.ok(TC.recompute(d, [], ctx, null) === true, 'an empty stack still folds (clearing is real)');
}

//--- 5. guards report not-run rather than silently dropping the request ---------
{
  const d = makeDirector(['sand', 'rock']);
  d.materialLibrary.ready = false;
  H.ok(TC.recompute(d, plan('sand', 'rock'), ctx, null) === false,
       'materials not loaded → not-run');
  d.materialLibrary.ready = true;
  d._ready = false;
  H.ok(TC.recompute(d, plan('sand', 'rock'), ctx, null) === false, 'director not ready → not-run');
}

H.done('check-author-ordering');
