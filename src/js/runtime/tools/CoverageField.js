//CoverageField — the BrushEngine's adapter for painting a texture layer's COVERAGE.
//
//Coverage is "how much of this layer's material shows here", a scalar [0,1] per
//texel — the texture analogue of HeightField's height. It shares the same
//read/write/copyRegion/writeRegion/markModified surface so the BrushEngine paints
//it with NO changes; the TextureCompositor then folds every layer's coverage into
//the two RGBA splat tiles (see TextureCompositor).
//
//Unlike HeightField (whose tiles ARE the persisted heightmap), coverage is
//TRANSIENT: it's rebuilt from the op log on every recompute and never saved. So a
//CoverageField owns a private per-tile buffer store, lazily allocating a Float32
//buffer that mirrors the geometry of the matching splat tile the first time the
//brush touches it. The store is supplied by the compositor (one per layer) so all
//of a layer's dabs accumulate into the same buffers, then it reads them back.
//
//Geometry note: coverage buffers mirror the SPLAT tile grid (same tileId, width,
//height), and the BrushEngine indexes texels with the height source's tileSize —
//these are equal in a-land maps (both 256), which is what keeps texel i aligned
//across the height, splat, and coverage grids.
//
//Classic ES5.

ALand.runtime = ALand.runtime || {};
ALand.runtime.tools = ALand.runtime.tools || {};

//`store` = { tiles: {} }, a map tileId → coverage tile shared across one layer's
//dabs (so consecutive dabs accumulate). The compositor reads store.tiles back.
//
//`allow` (optional) = { tileId: true } restricting which tiles this field may touch. The
//compositor uses it to REPAIR a cached layer incrementally: when new splat tiles stream in,
//it replays the op log with `allow` set to just those tiles, so the dabs rebuild the new
//tiles and leave the already-resolved ones alone. Null/absent → unrestricted (every caller
//outside that repair path). Excluded tiles cost nothing: BrushEngine.applyStroke skips a
//null cache.get, exactly as it does for a tile that isn't streamed.
ALand.runtime.tools.CoverageField = function(director, store, allow){
  this.director = director;
  this.name = 'coverage';
  this.components = 1;
  this.store = store;
  this.allow = allow || null;
  var self = this;
  //A cache shaped like TileCache.get(id): returns a coverage tile mirroring the
  //LOADED splat tile of the same id, or null when that splat tile isn't streamed
  //(so the brush simply skips LODs/tiles that aren't on screen).
  this.cache = {
    get: function(id){
      //ORDER IS LOAD-BEARING: the allow-set is checked BEFORE the store lookup. A repair
      //replay runs the whole op log, so if an already-resolved tile could be returned from
      //the store here, every dab would paint over it a second time and the tile would end
      //up with more coverage than a cold replay produced. Gating first makes an excluded
      //tile invisible to the brush entirely, which is the whole point.
      if(self.allow && !self.allow[id]) return null;
      var t = self.store.tiles[id];
      if(t) return t;
      var splat = director.splatCache.get(id);
      if(!splat) return null;
      t = {
        data: new Float32Array(splat.width * splat.height),
        width: splat.width, height: splat.height,
        x: splat.x, y: splat.y, lod: splat.lod,
        texture: { needsUpdate: false }   //dummy: coverage never uploads to the GPU
      };
      self.store.tiles[id] = t;
      return t;
    }
  };
};

//Scalar [0,1] coverage at pixel i.
ALand.runtime.tools.CoverageField.prototype.read = function(tile, i){
  return tile.data[i];
};

ALand.runtime.tools.CoverageField.prototype.write = function(tile, i, value){
  tile.data[i] = value;
};

ALand.runtime.tools.CoverageField.prototype.copyRegion = function(tile, bbox){
  var out = new Float32Array(bbox.w * bbox.h);
  var data = tile.data, W = tile.width, k = 0;
  for(var py = bbox.y; py < bbox.y + bbox.h; py++){
    var row = py * W;
    for(var px = bbox.x; px < bbox.x + bbox.w; px++) out[k++] = data[row + px];
  }
  return out;
};

ALand.runtime.tools.CoverageField.prototype.writeRegion = function(tile, bbox, pixels){
  var data = tile.data, W = tile.width, k = 0;
  for(var py = bbox.y; py < bbox.y + bbox.h; py++){
    var row = py * W;
    for(var px = bbox.x; px < bbox.x + bbox.w; px++) data[row + px] = pixels[k++];
  }
};

//Coverage is transient (rebuilt each recompute), so there's nothing to flag as
//modified-since-save — no-op.
ALand.runtime.tools.CoverageField.prototype.markModified = function(){};
