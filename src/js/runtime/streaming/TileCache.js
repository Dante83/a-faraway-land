//LRU cache keyed by ALand.core.tileMath.tileId(lod, x, y). Stores decoded
//heightmap tile data + the THREE.DataTexture uploaded to the GPU. Evicts the
//least-recently-used entry when over capacity, disposing its texture.
//
//AND, when handed a TileTextureArray, it is also the LAYER ALLOCATOR for it. A resident tile
//owns one layer of its family's sampler2DArray; `tile.layer` is what the shader is given
//instead of a sampler. Read TileTextureArray.js's banner for why eleven tile samplers had to
//become three. The two lifetimes are deliberately the same one: a layer is allocated where a
//tile becomes resident and released where it stops being, so there is no second place that
//can leak or double-free one.
//
//⚠⚠ THE PER-TILE TEXTURE STAYS. It is tempting to throw it away once its bytes are in the
//array, and it would halve tile VRAM. It is wrong: `tile.texture` is the UPLOAD VEHICLE for
//every live edit in the editor. A brush writes tile.data on the CPU and raises
//texture.needsUpdate; three re-uploads at the next bind. With an array in the picture the
//array holds a COPY, so that flag alone no longer reaches the pixels the shader reads --
//every one of those sites must also re-blit. `ALand.runtime.streaming.tileTouched(tile)` is
//that pair, and it is the ONLY correct way to say "this tile's bytes changed".
//
//⚠ The ORDER inside tileTouched is not arbitrary and it is not obvious. needsUpdate is lazy:
//three re-uploads when the texture is next BOUND. The blit binds it (it is a render), so the
//upload happens first and the blit reads the new bytes. Doing it the other way round -- or
//"optimising" the blit into a copy that does not bind -- silently blits the previous frame.

ALand.runtime = ALand.runtime || {};
ALand.runtime.streaming = ALand.runtime.streaming || {};

//GPU splat fold gives a tile a resident render target (SplatGPU); free its framebuffer +
//textures too, else painted tiles leak GPU memory as the working set scrolls. The four splat
//halves (weights 0-3 / 4-7, ids 0-3 / 4-7) SHARE one multi-attachment target and evict
//independently, so the release is reference counted by SplatGPU — disposing here on the
//first eviction would blank three tiles that are still resident and still bound to patches.
//Free a tile's own texture: dispose it (unless it is an attachment of the shared splat render
//target, which only _releaseSplatRT may free, reference-counted) and close a decoded
//ImageBitmap so its pixels go now rather than whenever the GC gets to it.
function _disposeTileTexture(tile){
  var tex = tile && tile.texture;
  if(!tex) return;
  var rt = tile._splatRT;
  if(rt && rt.textures && rt.textures.indexOf(tex) >= 0) return;
  if(tex.dispose) tex.dispose();
  var img = tex.image;
  if(img && typeof ImageBitmap !== 'undefined' && img instanceof ImageBitmap && img.close) img.close();
}

function _releaseSplatRT(tile){
  if(!tile || !tile._splatRT) return;
  var SG = ALand.runtime.layers && ALand.runtime.layers.SplatGPU;
  if(SG && SG.releaseRT) SG.releaseRT(tile);
  else if(tile._splatRT.dispose){ tile._splatRT.dispose(); tile._splatRT = null; }
}

ALand.runtime.streaming.TileCache = function(maxEntries, array){
  this.maxEntries = maxEntries || 64;
  this.map = new Map();
  this._tick = 0;
  //Optional TileTextureArray. Without one the cache behaves exactly as it always did, which
  //is what keeps a pre-array caller (and every test) working unchanged.
  this.array = array || null;
  //What an empty layer of THIS cache holds, when its array is shared with a family that means
  //something else by empty (splat weights: 0, splat ids: 255). null = the array's own.
  this.emptyFill = null;
};

//Retro-fit layers onto tiles that were ALREADY RESIDENT when the array appeared.
//
//⚠⚠ THE ARRAY CANNOT BE BUILT AT MAP LOAD. It needs a renderer, and in a standalone runtime
//the scene has none yet — so the director builds it on the first tick. Streaming, meanwhile,
//starts at map load. Every tile that lands in that gap was cached with no layer, and a tile
//with no layer reads as layer 0, the reserved ZERO constant: the GPU renders flat ground at
//u_verticalOffset while tile.data (which the navmesh and getHeightAt use) stays perfectly
//correct. That is the "collision is right but the terrain is far below" shape, and in a dist
//build it is most of what you see at spawn.
ALand.runtime.streaming.TileCache.prototype.adoptArray = function(array){
  this.array = array || this.array;
  if(!this.array) return 0;
  var self = this, adopted = 0;
  this.map.forEach(function(entry){
    var tile = entry.tile;
    if(!tile || tile.layer >= 0) return;
    tile.layer = self.array.allocate();
    if(tile.layer < 0) return;              //full; the LRU will sort it out on the next set
    tile._array = self.array;
    if(!self.array.blit(tile.layer, tile.texture)) self.array.clearLayer(tile.layer, self.emptyFill);
    adopted++;
  });
  if(adopted) this.version = (this.version || 0) + 1;
  return adopted;
};

//Bump a resident tile's LRU position without any other side effect.
//
//⚠ A PATCH BOUND TO A TILE IS A REASON NOT TO EVICT IT. The quadtree only re-resolves nodes
//whose assignment CHANGED, so a stationary patch never touches its tiles again and they drift
//to the front of the eviction queue while still being drawn. That used to be survivable: the
//patch held a THREE.Texture, and dispose() frees only the GPU object, so three quietly
//re-uploaded it from image.data. A LAYER INDEX has no such safety net — the layer is handed
//to the next tile and the patch renders somebody else's ground.
ALand.runtime.streaming.TileCache.prototype.touch = function(tileId){
  var entry = this.map.get(tileId);
  if(entry) entry.lastUsed = ++this._tick;
  return !!entry;
};

//Put this tile's pixels into its layer. Called when the tile is made resident, and again by
//the editor after a fold re-authors the same tile in place (the layer index does not change,
//so every patch already bound to it picks the new contents up with no re-binding at all).
ALand.runtime.streaming.TileCache.prototype.refreshLayer = function(tileId){
  if(!this.array) return false;
  var entry = this.map.get(tileId);
  if(!entry || !entry.tile || !(entry.tile.layer >= 0) || !entry.tile.texture) return false;
  return this.array.blit(entry.tile.layer, entry.tile.texture);
};

//"This tile's pixels changed" -- the one call that keeps the CPU buffer, the per-tile texture
//and the array layer in step. Every place that used to write `tile.texture.needsUpdate = true`
//calls this instead. Safe on a tile with no layer (no array configured), which is what keeps
//the node tests and any pre-array caller working unchanged.
ALand.runtime.streaming.tileTouched = function(tile){
  if(!tile) return;
  //CONTENT VERSION. `version` (residency) deliberately ignores in-place writes, but a reader that
  //caches something DERIVED from the pixels needs them: ObjectInstancer drops every object on
  //the ground, and an editor fold rewrites resident height tiles in place — composing sculpt
  //layers over the pristine base that objects were first dropped on. Without this the drop
  //never heard about it and objects hung metres off the ground until the camera wandered close
  //enough for the near sweep to catch them. Per cache, so a texture-paint dab (splat cache)
  //never sends the height readers looking.
  if(tile._cache) tile._cache.contentVersion = (tile._cache.contentVersion || 0) + 1;
  if(!tile.texture) return;
  //⚠ NOT on a render-target attachment. A GPU-folded half's texture has no image.data to
  //re-upload FROM; raising needsUpdate on one asks three to upload nothing over a live
  //attachment. Its pixels are already current the moment the fold's render returned -- all
  //that is owed is the copy into the layer.
  if(!tile.texture.isRenderTargetTexture) tile.texture.needsUpdate = true;
  if(tile._array && tile.layer >= 0) tile._array.blit(tile.layer, tile.texture);
};

ALand.runtime.streaming.TileCache.prototype._releaseLayer = function(tile){
  if(!this.array || !tile || !(tile.layer >= 0)) return;
  this.array.release(tile.layer);
  tile.layer = -1;
  tile._array = null;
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
    if(prev.tile.texture !== (tile && tile.texture)) _disposeTileTexture(prev.tile);
    _releaseSplatRT(prev.tile);
    this._releaseLayer(prev.tile);
  }
  //LAYER FIRST, RESIDENCY SECOND. A tile with no layer must not become resident: the shader
  //would be handed some other tile's layer index and would draw its contents, which reads as
  //terrain that is subtly, plausibly wrong rather than as an error. If the array is full,
  //evict to make room and try once more; only then give up.
  if(this.array){
    //Re-setting the SAME tile object (a fold landing over its own placeholder) keeps its
    //layer: allocating a second one would leak the first and, worse, move the tile out from
    //under every patch already bound to it.
    if(!(tile.layer >= 0)) tile.layer = this.array.allocate();
    if(tile.layer < 0){
      this._evictOldest();
      tile.layer = this.array.allocate();
    }
    if(tile.layer < 0){
      console.warn('[a-land] TileCache: no free layer in "' + this.array.name
                 + '" — tile ' + tileId + ' not made resident.');
      return;
    }
    tile._array = this.array;
    //⚠ A PLACEHOLDER HAS NO TEXTURE. TextureCompositor allocates slots as
    //{data: null, texture: null} and fills them on the first fold, so there is genuinely
    //nothing to copy — and a layer is RECYCLED, so leaving it alone would render the
    //previous tenant's ground under this tile. Clear it to the family's empty constant.
    if(!this.array.blit(tile.layer, tile.texture)) this.array.clearLayer(tile.layer, this.emptyFill);
  }
  this.map.set(tileId, {tile: tile, lastUsed: ++this._tick});
  tile._cache = this;     //so tileTouched can bump THIS cache's contentVersion (below)
  //RESIDENCY VERSION. Bumped whenever the id→tile mapping changes — a tile arriving, replacing a
  //placeholder, or being evicted. Readers that memoise a tile REFERENCE (TerrainDirector's
  //getHeightAt keeps the last one it resolved, because every caller samples tight clusters) watch
  //this instead of trying to hook every writer, so a stale memo cannot outlive the tile it points
  //at. In-place edits to a resident tile's data deliberately do NOT bump it: the memo holds the
  //same buffer the editor just wrote into, so it is already current.
  this.version = (this.version || 0) + 1;
  this._evictIfNeeded();
};

//PINS. A pinned id is never chosen for eviction, whether or not it is resident yet — pin
//first, then stream it in. Reference counted, so independent pinners compose. Over capacity
//is tolerated while everything eligible is pinned; unpin() trims back down.
//
//The editor pins the COARSE height pyramid (TerrainDirector.pinCoarseHeight): brush filters
//painted from afar read their neighbourhood at a coarse lod, and a replay must find that lod
//resident to reproduce the stroke exactly. (Design from the parked water-worx-stash commit.)
ALand.runtime.streaming.TileCache.prototype.pin = function(tileIds){
  var pins = this._pins || (this._pins = new Map());
  for(var i = 0; i < tileIds.length; i++) pins.set(tileIds[i], (pins.get(tileIds[i]) || 0) + 1);
};
ALand.runtime.streaming.TileCache.prototype.unpin = function(tileIds){
  var pins = this._pins;
  if(!pins) return;
  for(var i = 0; i < tileIds.length; i++){
    var c = pins.get(tileIds[i]);
    if(c > 1) pins.set(tileIds[i], c - 1);
    else pins['delete'](tileIds[i]);
  }
  while(this.map.size > this.maxEntries && this._evictOldest()){}
};
ALand.runtime.streaming.TileCache.prototype.isPinned = function(tileId){
  return !!(this._pins && this._pins.has(tileId));
};

ALand.runtime.streaming.TileCache.prototype._evictIfNeeded = function(){
  if(this.map.size <= this.maxEntries) return;
  this._evictOldest();
};

//Evict the least-recently-used UNPINNED tile. Returns false when there was none.
ALand.runtime.streaming.TileCache.prototype._evictOldest = function(){
  var oldestKey = null;
  var oldestTick = Infinity;
  var pins = this._pins;
  this.map.forEach(function(entry, key){
    if(pins && pins.has(key)) return;
    if(entry.lastUsed < oldestTick){
      oldestTick = entry.lastUsed;
      oldestKey = key;
    }
  });
  if(oldestKey !== null){
    var entry = this.map.get(oldestKey);
    _disposeTileTexture(entry.tile);
    //GPU splat fold gives a tile a resident render target (SplatGPU); free its framebuffer
    //+ texture too, else painted tiles leak GPU memory as the working set scrolls.
    _releaseSplatRT(entry.tile);
    this._releaseLayer(entry.tile);
    //Let the owner drop per-tile side state (e.g. the editor's pristine-base
    //snapshots) alongside the tile itself.
    if(this.onEvict) this.onEvict(oldestKey, entry.tile);
    this.map.delete(oldestKey);
    this.version = (this.version || 0) + 1;   //see set(): residency changed
    return true;
  }
  return false;
};

ALand.runtime.streaming.TileCache.prototype.clear = function(){
  var self = this;
  this.map.forEach(function(entry){
    _disposeTileTexture(entry.tile);
    _releaseSplatRT(entry.tile);
    self._releaseLayer(entry.tile);
  });
  this.map.clear();
  this.version = (this.version || 0) + 1;   //see set(): residency changed
};

ALand.runtime.streaming.TileCache.prototype.size = function(){
  return this.map.size;
};
