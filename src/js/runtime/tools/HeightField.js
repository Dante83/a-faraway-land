//HeightField — the BrushEngine's adapter for editing the heightmap.
//
//A "field" is the thing a brush edits. It hides the data-type specifics (scalar
//float vs RGBA splat channel) behind a small read/write/copy surface so the
//engine's footprint traversal, snapshot, falloff, and undo capture are written
//once and shared by every tool. HeightField edits the per-tile Float32 height
//array (normalized [0,1]); SplatField (separate file) edits one channel of an
//RGBA splat tile through the same interface.
//
//Pixel index convention matches the rest of the runtime: i = py * tile.width + px,
//edge-aligned bake (pixel 0 on the tile's min edge, pixel N-1 on the max edge).

ALand.runtime = ALand.runtime || {};
ALand.runtime.tools = ALand.runtime.tools || {};

ALand.runtime.tools.HeightField = function(director){
  this.director = director;
  this.name = 'height';
  this.cache = director.heightCache;
  //Components per pixel in the raw data buffer (1 float for height). The engine
  //uses this to size before/after undo patches.
  this.components = 1;
};

//Scalar [0,1] at pixel i. Heights are already stored normalized.
ALand.runtime.tools.HeightField.prototype.read = function(tile, i){
  return tile.data[i];
};

//Write a normalized [0,1] scalar at pixel i. The engine has already clamped.
ALand.runtime.tools.HeightField.prototype.write = function(tile, i, value){
  tile.data[i] = value;
};

//Copy the raw data for a pixel-space bbox into a fresh typed array (for the
//PaintCommand before/after snapshots). Row-major, `components` values per pixel.
ALand.runtime.tools.HeightField.prototype.copyRegion = function(tile, bbox){
  var out = new Float32Array(bbox.w * bbox.h);
  var data = tile.data, W = tile.width, k = 0;
  for(var py = bbox.y; py < bbox.y + bbox.h; py++){
    var row = py * W;
    for(var px = bbox.x; px < bbox.x + bbox.w; px++) out[k++] = data[row + px];
  }
  return out;
};

//Restore a bbox from a snapshot (undo/redo). Inverse of copyRegion.
ALand.runtime.tools.HeightField.prototype.writeRegion = function(tile, bbox, pixels){
  var data = tile.data, W = tile.width, k = 0;
  for(var py = bbox.y; py < bbox.y + bbox.h; py++){
    var row = py * W;
    for(var px = bbox.x; px < bbox.x + bbox.w; px++) data[row + px] = pixels[k++];
  }
  ALand.runtime.streaming.tileTouched(tile);
};

//Track a LOD-0 tile as modified-since-save. Higher LODs are painted live for
//immediate visual feedback but are derived — only LOD 0 is the saved source.
ALand.runtime.tools.HeightField.prototype.markModified = function(tileId, lod){
  if(lod === 0) this.director._modifiedHeightTiles.add(tileId);
};

//LayerHeightField — a HeightField that READS one terrain layer's ISOLATED surface (base +
//that layer's ops only, as the TerrainCompositor caches it) and WRITES the change into the
//live composited tiles as an offset. The selection transform runs through it so a move/
//rotate/scale moves only the ACTIVE layer's relief: the captured delta is relative to the
//layer (so its replay over the layer's isolated result reproduces it exactly) and the live
//tiles get composite += (new − old). Reading the composite instead filed every OTHER layer's
//relief into the active layer's delta — hide that other layer and its negative image stayed.
//  layerTiles — tileId → Float32Array of the layer's isolated absolute heights (the cache
//  entry's `tiles`). A tile the layer never touched reads its pristine base (_compBase, or
//  the live bytes when no snapshot exists: an unsnapshotted tile was never edited at all).
//Only valid for 'add'-style folding (a non-add plan re-folds right after the commit anyway).
ALand.runtime.tools.LayerHeightField = function(director, layerTiles){
  ALand.runtime.tools.HeightField.call(this, director);
  this.layerTiles = layerTiles || {};
};
ALand.runtime.tools.LayerHeightField.prototype = Object.create(ALand.runtime.tools.HeightField.prototype);
ALand.runtime.tools.LayerHeightField.prototype.constructor = ALand.runtime.tools.LayerHeightField;
ALand.runtime.tools.LayerHeightField.prototype._row = function(tile){
  var id = ALand.core.tileMath.tileId(tile.lod, tile.x, tile.y);
  var r = this.layerTiles[id] || (this.director._compBase && this.director._compBase[id]);
  return (r && r.length === tile.data.length) ? r : null;
};
ALand.runtime.tools.LayerHeightField.prototype.read = function(tile, i){
  var r = this._row(tile);
  return r ? r[i] : tile.data[i];
};
ALand.runtime.tools.LayerHeightField.prototype.write = function(tile, i, value){
  var v = tile.data[i] + (value - this.read(tile, i));
  tile.data[i] = v < 0 ? 0 : (v > 1 ? 1 : v);
};
