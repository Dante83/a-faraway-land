//common.js — shared harness for the texture-coverage resolve checks.
//
//WHAT IS UNDER TEST: TextureCompositor's coverage RESOLVE — the half that turns a texture
//layer's op log into per-tile Float32 coverage buffers, plus the cache/checkpoint
//bookkeeping around it. That resolve used to be all-or-nothing: any newly-streamed splat
//tile threw away a layer's whole cached coverage and full-replayed the op log across every
//resident tile (the camera-jump freeze). It is being changed to REPAIR — keep the cached
//tiles, replay only into the newly-resident ones.
//
//So the reference these checks are written against is: **a cold full replay with every tile
//resident**. Whatever the incremental path does, the resulting coverage must be byte-identical
//to that. Identity is asserted with === on Float32 elements, never a tolerance — bit-exactness
//is the entire claim, and a tolerance would hide exactly the drift we care about.
//
//The resolve has no THREE/GPU dependency (that lives in _authorTile / SplatGPU), but
//TextureCompositor as a file does — _writeSplat news up a DataTexture. So we load under a
//bare ALand namespace with the same minimal THREE stub the splat-index suite uses, and reach
//the private functions through TextureCompositor._test (the documented test seam).

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');

//Minimal THREE stub — only _writeSplat touches it, and no coverage check reads it back.
const THREE_STUB = {
  RGBAFormat: 'RGBAFormat', UnsignedByteType: 'UnsignedByteType', FloatType: 'FloatType',
  LinearFilter: 'LinearFilter', NearestFilter: 'NearestFilter',
  ClampToEdgeWrapping: 'ClampToEdgeWrapping', NoColorSpace: 'NoColorSpace',
  SRGBColorSpace: 'SRGBColorSpace',
  DataTexture: function(data, w, h){ this.image = {data: data, width: w, height: h}; this.isDataTexture = true; this.dispose = function(){}; },
  Vector2: function(){ this.set = function(){}; },
  Vector3: function(){ this.set = function(){}; this.copy = function(){}; }
};

//Load order matters: tools/registry before the kernels that register into it, and
//CoverageField before TextureCompositor news one up.
const FILES = [
  'src/js/core/schema.js',
  'src/js/core/tile-math.js',
  'src/js/runtime/tools/registry.js',
  //Every kernel: check-replay-cost drives all of them to prove the snapshot gate and the
  //replay flag are behaviour-neutral on the terrain path, not just on coverage.
  'src/js/runtime/tools/smooth.js',
  'src/js/runtime/tools/raise.js',
  'src/js/runtime/tools/lower.js',
  'src/js/runtime/tools/flatten.js',
  'src/js/runtime/tools/erode.js',
  'src/js/runtime/tools/ridge.js',
  'src/js/runtime/tools/noise.js',
  'src/js/runtime/tools/stamp.js',
  'src/js/runtime/tools/SelectionMask.js',
  'src/js/runtime/tools/BrushTip.js',
  'src/js/runtime/streaming/TileCache.js',   //owns streaming.tileTouched (every height write)
  'src/js/runtime/tools/HeightField.js',
  'src/js/runtime/tools/CoverageField.js',
  'src/js/runtime/tools/BrushEngine.js',
  'src/js/runtime/layers/LayerMask.js',
  'src/js/runtime/layers/TextureCompositor.js'
];

function loadALand(){
  const ALand = {core: {}, runtime: {}};
  for(const f of FILES){
    const p = path.join(ROOT, f);
    if(!fs.existsSync(p)) throw new Error('harness: missing ' + f);
    const src = fs.readFileSync(p, 'utf8');
    new Function('ALand', 'THREE', 'console', src)(ALand, THREE_STUB, console);
  }
  return ALand;
}

//--- stub world ----------------------------------------------------------------
//A splat cache of `tileSize`-square tiles over a 3x3 LOD-0 grid plus the LOD-1 parents,
//so replays exercise the BrushEngine's multi-LOD walk (kernelMaxLod = src.maxLod for
//non-height fields) and tile ids are real tileMath ids, as the caches key on.
//
//Tiles are added/removed explicitly — that IS the stream-in/eviction being modelled.
function makeWorld(ALand, opts){
  opts = opts || {};
  const tileSize = opts.tileSize || 32;      //small: these checks compare whole buffers
  const maxLod = opts.maxLod == null ? 1 : opts.maxLod;
  const tm = ALand.core.tileMath;
  const map = new Map();
  const splatCache = {
    map,
    get(id){ const e = map.get(id); return e ? e.tile : null; },
    has(id){ return map.has(id); }
  };
  const director = {
    _ready: true,
    heightSource: { tileSize, maxLod },
    splatCache,
    heightCache: { map: new Map(), get(){ return null; }, has(){ return false; } },
    mapJson: { bounds: { verticalRange: [0, 100], heightEncoding: [0, 100] } },
    worldAuthority: { invalidateTile(){} },
    paintStroke(o){ return director.getBrushEngine().applyStroke(o); }
  };
  const engine = new ALand.runtime.tools.BrushEngine(director);
  director.getBrushEngine = () => engine;

  //A splat tile only needs the geometry fields CoverageField/_primeCoverage mirror.
  function addTile(lod, tx, ty){
    const id = tm.tileId(lod, tx, ty);
    if(map.has(id)) return id;
    map.set(id, { tile: { width: tileSize, height: tileSize, x: tx, y: ty, lod, data: null, texture: null }, lastUsed: 0 });
    return id;
  }
  function removeTile(lod, tx, ty){ map.delete(tm.tileId(lod, tx, ty)); }

  return { ALand, director, engine, tileSize, maxLod, map, tm, splatCache, addTile, removeTile,
           TC: ALand.runtime.layers.TextureCompositor };
}

//The full LOD-0 + LOD-1 tile set the checks stream in from, split into two halves so
//"resolve with S1, stream S2, resolve" has something to be incremental about.
function tileSets(world){
  const S1 = [], S2 = [];
  for(let ty = 0; ty < 2; ty++){
    for(let tx = 0; tx < 2; tx++) S1.push([0, tx, ty]);
  }
  for(let tx = 0; tx < 3; tx++) S2.push([0, tx, 2]);
  for(let ty = 0; ty < 2; ty++) S2.push([0, 2, ty]);
  S1.push([1, 0, 0]);
  S2.push([1, 1, 0]); S2.push([1, 0, 1]); S2.push([1, 1, 1]);
  return { S1, S2 };
}
function addAll(world, set){ for(const t of set) world.addTile(t[0], t[1], t[2]); }

//--- op-log builders -----------------------------------------------------------
//Shapes match what the editor files: { op: { kind:'stroke', toolId, payload:{ dabs, … } } }.
function stroke(toolId, dabs, extra){
  return { op: Object.assign({ kind: 'stroke', toolId: toolId,
    payload: Object.assign({ radius: 40, strength: 0.8, dabs: dabs }, (extra && extra.payload) || {}) },
    (extra && extra.op) || {}) };
}
function dab(worldX, worldZ, rotation){
  const d = { worldX, worldZ };
  if(rotation != null) d.rotation = rotation;
  return d;
}
function bucket(){ return { op: { kind: 'stroke', toolId: 'bucket', payload: {} } }; }

//A covgrid / transform source asset, as ctx.resolveBake would return it.
function gridAsset(id, w, h, originX, originZ, spanX, spanZ, fn){
  const delta = new Float32Array(w * h);
  for(let y = 0; y < h; y++){
    for(let x = 0; x < w; x++) delta[y * w + x] = fn(x / (w - 1), y / (h - 1));
  }
  return { id, delta, w, h, originX, originZ, spanX, spanZ };
}

//Replay context: resolves imported brush tips and stored grid assets by id.
function makeCtx(assets, tips){
  return {
    resolveBake(id){ return (assets && assets[id]) || null; },
    resolveTip(id){ return (tips && tips[id]) || null; }
  };
}

//--- coverage comparison -------------------------------------------------------
//Normalize a store's tiles into id → Float32Array, treating "no buffer" as all-zero so an
//implicitly-covered tile compares equal to an explicitly-zeroed one. That distinction is
//exactly what covTiles exists to track, and it must NOT show up as a coverage difference.
function normalize(tiles, world){
  const out = new Map();
  world.map.forEach((e, id) => {
    const t = tiles[id];
    out.set(id, t ? t.data : new Float32Array(e.tile.width * e.tile.height));
  });
  return out;
}

//Byte-identity over every resident tile. Returns null when identical, else a description
//of the first divergence (tile id, texel index, both values) — enough to debug from.
function diffCoverage(a, b, world){
  const na = normalize(a, world), nb = normalize(b, world);
  if(na.size !== nb.size) return `tile count ${na.size} vs ${nb.size}`;
  for(const [id, av] of na){
    const bv = nb.get(id);
    if(!bv) return `tile ${id} missing from b`;
    if(av.length !== bv.length) return `tile ${id} length ${av.length} vs ${bv.length}`;
    for(let i = 0; i < av.length; i++){
      if(av[i] !== bv[i]) return `tile ${id} texel ${i}: ${av[i]} !== ${bv[i]}`;
    }
  }
  return null;
}

//Total coverage mass — a cheap "did anything actually get painted?" guard, so a check
//can't pass by comparing two empty results.
function totalMass(tiles){
  let m = 0;
  for(const id in tiles){
    if(!tiles.hasOwnProperty(id)) continue;
    const d = tiles[id].data;
    for(let i = 0; i < d.length; i++) m += d[i];
  }
  return m;
}

//The REFERENCE: a cold full replay of `layer` with every tile in `set` resident, computed
//in a throwaway world so no cache state can leak into it.
function coldReference(ALand, layer, ctx, set, opts){
  const w = makeWorld(ALand, opts);
  addAll(w, set);
  const tiles = w.TC._test.replayCoverage(w.director, layer, ctx, { tiles: {} }, 0);
  return { world: w, tiles };
}

//--- assertion harness (matches the other suites' output shape) ----------------
let passed = 0, failed = 0;
function ok(cond, msg, detail){
  if(cond){ passed++; console.log('[ ok ] ' + msg); }
  else { failed++; console.log('[FAIL] ' + msg + (detail != null ? ' — ' + detail : '')); }
}
function identical(a, b, world, msg){
  const d = diffCoverage(a, b, world);
  ok(d === null, msg, d);
}
function done(name){
  console.log((failed ? '✗ ' : '✓ ') + name + ': ' + passed + ' passed, ' + failed + ' failed');
  if(failed) process.exit(1);
}

module.exports = {
  ROOT, THREE_STUB, loadALand, makeWorld, tileSets, addAll,
  stroke, dab, bucket, gridAsset, makeCtx,
  normalize, diffCoverage, totalMass, coldReference,
  ok, identical, done
};
