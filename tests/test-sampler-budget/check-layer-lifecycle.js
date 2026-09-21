//check-layer-lifecycle — a tile's LAYER must live exactly as long as the tile does.
//
//A layer index is not a texture reference, and the difference is the whole of this file.
//A patch holding a disposed THREE.Texture kept drawing the right ground, because dispose()
//frees only the GPU object and three re-uploads from image.data on the next bind. A patch
//holding a stale LAYER draws whatever tile was given that layer next — the world chops into
//squares with hard jumps at patch edges, and nothing is logged.
//
//Two real bugs are pinned here, both found in a browser on greenfield:
//  1. tiles already resident when the array is built never got a layer (the array needs a
//     renderer, streaming does not wait for one) — so they read the reserved ZERO layer and
//     rendered flat ground at u_verticalOffset while tile.data stayed correct.
//  2. a layer released by eviction was handed straight to another tile.
//
//Run: node tests/test-sampler-budget/check-layer-lifecycle.js   (exit 0 = all pass)

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');

let passed = 0, failed = 0;
function ok(cond, msg, detail){
  if(cond){ passed++; console.log('[ ok ] ' + msg); }
  else { failed++; console.log('[FAIL] ' + msg + (detail != null ? ' — ' + detail : '')); }
}

const ALand = {core: {}, runtime: {}};
new Function('ALand', 'THREE', 'console',
  fs.readFileSync(path.join(ROOT, 'src/js/runtime/streaming/TileCache.js'), 'utf8'))(ALand, {}, console);
const TileCache = ALand.runtime.streaming.TileCache;

//A TileTextureArray stand-in with the same contract: a free list, and a blit that records.
function fakeArray(capacity, reserved){
  const free = [];
  for(let i = capacity + reserved - 1; i >= reserved; i--) free.push(i);
  return {
    name: 'fake', depth: capacity + reserved, reserved,
    blits: [], cleared: [],
    allocate(){ return free.length ? free.pop() : -1; },
    release(l){ if(l >= reserved && free.indexOf(l) === -1) free.push(l); },
    blit(l, tex){ if(!tex) return false; this.blits.push([l, tex.id]); return true; },
    clearLayer(l){ this.cleared.push(l); return true; },
    free(){ return free.length; }
  };
}
let nextId = 0;
const tile = (texture = true) => ({ id: ++nextId, texture: texture ? {id: nextId, isDataTexture: true} : null });

//--- 1: a layer is allocated on set and RELEASED on evict, not leaked ---------------------
{
  const arr = fakeArray(4, 1);
  const c = new TileCache(4, arr);
  const ids = [10, 11, 12, 13];
  for(const id of ids) c.set(id, tile());
  ok(arr.free() === 0, 'four tiles take all four layers', 'free ' + arr.free());
  const layers = ids.map(id => c.get(id).layer);
  ok(new Set(layers).size === 4, 'and no two tiles share a layer', layers.join(','));
  ok(layers.every(l => l >= 1), '...none of them the reserved constant', layers.join(','));

  c.set(14, tile());                       //over capacity: one must be evicted
  ok(c.size() === 4, 'the cache stays at capacity', 'size ' + c.size());
  const live = [10, 11, 12, 13, 14].filter(id => c.has(id)).map(id => c.get(id).layer);
  ok(new Set(live).size === live.length,
     'and the evicted tile\'s layer went to the newcomer, not to two tiles at once',
     live.join(','));
}

//--- 2: an evicted tile's layer is surrendered -------------------------------------------
{
  const arr = fakeArray(2, 1);
  const c = new TileCache(2, arr);
  c.set(1, tile()); c.set(2, tile());
  const dead = c.get(1).layer;
  c.get(2);                                 //make 1 the LRU victim
  c.set(3, tile());
  ok(!c.has(1), 'the oldest tile was evicted');
  ok(c.get(3).layer === dead, 'and the newcomer reuses exactly its layer',
     'got ' + c.get(3).layer + ', freed ' + dead);
}

//--- 3: touch() keeps a BOUND tile off the eviction block --------------------------------
//The quadtree only re-resolves nodes whose assignment changed, so a stationary patch never
//touches its tiles through the normal path. Without this, compile's whole-world fold evicts
//tiles that are still being drawn.
{
  const arr = fakeArray(2, 1);
  const c = new TileCache(2, arr);
  c.set(1, tile()); c.set(2, tile());
  c.touch(1);                               //patch still drawing tile 1
  c.set(3, tile());
  ok(c.has(1), 'a touched tile survives the next eviction');
  ok(!c.has(2), '...and the untouched one is the victim instead');
  ok(c.touch(999) === false, 'touching an absent tile reports it rather than throwing');
}

//--- 4: adoptArray retro-fits layers onto tiles cached BEFORE the array existed -----------
//This is the dist-build bug: streaming starts at map load, the array needs a renderer, and
//everything that lands in the gap reads the reserved ZERO layer — flat ground on screen,
//correct heights in tile.data, so only the picture is wrong.
{
  const c = new TileCache(8);               //no array yet
  c.set(1, tile()); c.set(2, tile()); c.set(3, tile());
  ok(c.get(1).layer === undefined, 'without an array a tile carries no layer');

  const arr = fakeArray(8, 1);
  const adopted = c.adoptArray(arr);
  ok(adopted === 3, 'all three already-resident tiles are adopted', 'got ' + adopted);
  const layers = [1, 2, 3].map(id => c.get(id).layer);
  ok(layers.every(l => l >= 1), 'each gets a real layer, not the reserved constant', layers.join(','));
  ok(new Set(layers).size === 3, 'and they are distinct', layers.join(','));
  ok(arr.blits.length === 3, '...and each one\'s pixels were actually blitted in',
     arr.blits.length + ' blits');
  ok(c.adoptArray(arr) === 0, 'adopting twice is a no-op');
}

//--- 5: a tile with NO texture clears its layer instead of inheriting the last tenant -----
//TextureCompositor allocates placeholders as {data:null, texture:null}. Layers are recycled,
//so "nothing to blit" must mean "wipe it", not "leave it".
{
  const arr = fakeArray(4, 1);
  const c = new TileCache(4, arr);
  c.set(1, tile(false));                    //placeholder: no texture
  ok(arr.blits.length === 0, 'a placeholder blits nothing');
  ok(arr.cleared.length === 1, '...so its layer is cleared to the family constant',
     JSON.stringify(arr.cleared));
  ok(arr.cleared[0] === c.get(1).layer, 'and it is THIS tile\'s layer that was cleared');
}

console.log('');
console.log(failed ? ('✗ check-layer-lifecycle: ' + passed + ' passed, ' + failed + ' failed')
                   : ('✓ check-layer-lifecycle: ' + passed + ' passed, 0 failed'));
process.exit(failed ? 1 : 0);
