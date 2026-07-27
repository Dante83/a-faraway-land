//LRU cache keyed by ALand.core.tileMath.tileId(lod, x, y). Stores decoded
//heightmap tile data + the THREE.DataTexture uploaded to the GPU. Evicts the
//least-recently-used entry when over capacity, disposing its texture.

ALand.runtime = ALand.runtime || {};
ALand.runtime.streaming = ALand.runtime.streaming || {};

//GPU splat fold gives a tile a resident render target (SplatGPU); free its framebuffer +
//textures too, else painted tiles leak GPU memory as the working set scrolls. The four splat
//halves (weights 0-3 / 4-7, ids 0-3 / 4-7) SHARE one multi-attachment target and evict
//independently, so the release is reference counted by SplatGPU — disposing here on the
//first eviction would blank three tiles that are still resident and still bound to patches.
function _releaseSplatRT(tile){
  if(!tile || !tile._splatRT) return;
  var SG = ALand.runtime.layers && ALand.runtime.layers.SplatGPU;
  if(SG && SG.releaseRT) SG.releaseRT(tile);
  else if(tile._splatRT.dispose){ tile._splatRT.dispose(); tile._splatRT = null; }
}

ALand.runtime.streaming.TileCache = function(maxEntries){
  this.maxEntries = maxEntries || 64;
  this.map = new Map();
  this._tick = 0;
};

ALand.runtime.streaming.TileCache.prototype.get = function(tileId){
  var entry = this.map.get(tileId);
  if(entry){
    entry.lastUsed = ++this._tick;
    return entry.tile;
  }
  return null;
};

ALand.runtime.streaming.TileCache.prototype.has = function(tileId){
  return this.map.has(tileId);
};

//True when this id holds a compositor PLACEHOLDER — a slot allocated by
//TextureCompositor._tileHalves that has never been folded, so its contents are an empty
//(or all-255) stand-in rather than anything the disk tile or a fold said. The streamer
//treats those as "not cached" so the real tile can still arrive. Peeks via `map` rather
//than `get` so a residency question never reorders the LRU.
ALand.runtime.streaming.TileCache.prototype.isPlaceholder = function(tileId){
  var e = this.map.get(tileId);
  return !!(e && e.tile && e.tile._placeholder);
};

ALand.runtime.streaming.TileCache.prototype.set = function(tileId, tile){
  //Replacing an id (a streamed tile landing over a placeholder) must free the old tile's
  //GPU resources — set() used to just drop the reference, and only _evictIfNeeded ever
  //disposed anything.
  var prev = this.map.get(tileId);
  if(prev && prev.tile && prev.tile !== tile){
    if(prev.tile.texture && prev.tile.texture.dispose) prev.tile.texture.dispose();
    _releaseSplatRT(prev.tile);
  }
  this.map.set(tileId, {tile: tile, lastUsed: ++this._tick});
  this._evictIfNeeded();
};

ALand.runtime.streaming.TileCache.prototype._evictIfNeeded = function(){
  if(this.map.size <= this.maxEntries) return;
  var oldestKey = null;
  var oldestTick = Infinity;
  this.map.forEach(function(entry, key){
    if(entry.lastUsed < oldestTick){
      oldestTick = entry.lastUsed;
      oldestKey = key;
    }
  });
  if(oldestKey !== null){
    var entry = this.map.get(oldestKey);
    if(entry.tile && entry.tile.texture && entry.tile.texture.dispose){
      entry.tile.texture.dispose();
    }
    //GPU splat fold gives a tile a resident render target (SplatGPU); free its framebuffer
    //+ texture too, else painted tiles leak GPU memory as the working set scrolls.
    _releaseSplatRT(entry.tile);
    //Let the owner drop per-tile side state (e.g. the editor's pristine-base
    //snapshots) alongside the tile itself.
    if(this.onEvict) this.onEvict(oldestKey, entry.tile);
    this.map.delete(oldestKey);
  }
};

ALand.runtime.streaming.TileCache.prototype.clear = function(){
  this.map.forEach(function(entry){
    if(entry.tile && entry.tile.texture && entry.tile.texture.dispose){
      entry.tile.texture.dispose();
    }
    _releaseSplatRT(entry.tile);
  });
  this.map.clear();
};

ALand.runtime.streaming.TileCache.prototype.size = function(){
  return this.map.size;
};
