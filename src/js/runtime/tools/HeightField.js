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
