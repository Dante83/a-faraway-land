//Bandwidth-budgeted tile downloader with a priority queue. Tiles enqueued by
//the director each tick get fetched in priority order (closer + higher LOD
//gap = higher priority). On completion, decoded tiles land in the TileCache.
//
//Phase C MVP: fetches happen on the main thread via the decoder. Phase D may
//move decoding into a Web Worker with transferable typed arrays for the
//heightmap data (pattern borrowed from A-Terra-Incognito but with one
//worker, not two).

ALand.runtime = ALand.runtime || {};
ALand.runtime.streaming = ALand.runtime.streaming || {};

ALand.runtime.streaming.TileStreamer = function(opts){
  opts = opts || {};
  this.cache = opts.cache;
  this.maxConcurrent = opts.maxConcurrent || 4;
  //Decoder fn(url) → Promise<{texture, width, height, data}>. Different
  //sources use different decoders (heightmap PNG = single-channel; splatmap
  //PNG = RGBA; future PNG16 / KTX2 = their own).
  this.decoder = opts.decoder || ALand.runtime.streaming.decodeHeightmapPng;
  this.activeFetches = 0;
  this.queue = [];
  this.inFlight = new Set();
  //Negative cache: tile ids whose fetch failed (404 / network error). Stops
  //the director's per-tick re-enqueue from re-hammering missing URLs forever.
  //Cleared by clearFailed() or by WorldAuthority.invalidateTile (Phase D).
  this.failed = new Set();
};

//A cached PLACEHOLDER does not count as cached: TextureCompositor allocates empty splat/idx
//halves to fold into, and those used to occupy the slot forever — the real on-disk tile could
//never be fetched, so the shader got the all-255 empty index pair and drew fallback colour.
ALand.runtime.streaming.TileStreamer.prototype._cached = function(tileId){
  if(!this.cache.has(tileId)) return false;
  return !(this.cache.isPlaceholder && this.cache.isPlaceholder(tileId));
};

ALand.runtime.streaming.TileStreamer.prototype.enqueue = function(tileId, url, priority, lod, x, y){
  if(this._cached(tileId) || this.inFlight.has(tileId) || this.failed.has(tileId)) return;
  for(var i = 0; i < this.queue.length; i++){
    if(this.queue[i].tileId === tileId){
      //Bump priority if it's a closer call this tick.
      if(priority > this.queue[i].priority) this.queue[i].priority = priority;
      return;
    }
  }
  this.queue.push({tileId: tileId, url: url, priority: priority, lod: lod, x: x, y: y});
};

ALand.runtime.streaming.TileStreamer.prototype.tick = function(){
  if(this.queue.length === 0 || this.activeFetches >= this.maxConcurrent) return;
  this.queue.sort(function(a, b){ return b.priority - a.priority; });
  while(this.activeFetches < this.maxConcurrent && this.queue.length > 0){
    var item = this.queue.shift();
    this._fetch(item);
  }
};

ALand.runtime.streaming.TileStreamer.prototype._fetch = function(item){
  var self = this;
  this.activeFetches++;
  this.inFlight.add(item.tileId);
  this.decoder(item.url).then(function(tile){
    //A live fold may have authored this id while the fetch was in flight (only possible for
    //the placeholder re-enqueue above). The fold is the authoritative content — it carries
    //this session's edits, the disk tile does not — so drop what we just downloaded.
    if(self._cached(item.tileId)){
      if(tile.texture && tile.texture.dispose) tile.texture.dispose();
      self.inFlight['delete'](item.tileId);
      self.activeFetches--;
      return;
    }
    tile.lod = item.lod;
    tile.x = item.x;
    tile.y = item.y;
    self.cache.set(item.tileId, tile);
    //Editor (Phase E) coherence hook: a freshly decoded tile is pristine
    //from disk, but the session may hold brush edits that overlap it (the
    //director's edit journal). Re-apply them here so an edit survives tile
    //streaming + LRU eviction — without this a hill painted from afar snaps
    //back (and tears against its neighbours) the moment a finer LOD streams
    //in. No-op when no hook is attached (pure runtime, no editor).
    if(self.onTileLoaded) self.onTileLoaded(tile, item.tileId);
    self.inFlight['delete'](item.tileId);
    self.activeFetches--;
  })['catch'](function(err){
    //One log per tile (negative cache silences future enqueues).
    console.warn('[a-land] tile fetch failed (will not retry):', item.url, err && err.message);
    self.failed.add(item.tileId);
    self.inFlight['delete'](item.tileId);
    self.activeFetches--;
  });
};

ALand.runtime.streaming.TileStreamer.prototype.pendingCount = function(){
  return this.queue.length + this.activeFetches;
};

ALand.runtime.streaming.TileStreamer.prototype.clear = function(){
  this.queue.length = 0;
};

//Forget that a tile failed. Director / WorldAuthority can call this when a
//tile is invalidated (e.g., editor just painted it) or after a connection
//hiccup is suspected.
ALand.runtime.streaming.TileStreamer.prototype.clearFailed = function(tileId){
  if(tileId === undefined) this.failed.clear();
  else this.failed['delete'](tileId);
};
