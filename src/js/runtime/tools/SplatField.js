//SplatField — the BrushEngine's adapter for painting material weights.
//
//Same read/write/copy interface as HeightField, but the datum is one channel of
//an RGBA splat tile (each channel = one material layer's weight). A SplatField is
//constructed for a specific channel (0=R … 3=A); the bridge picks the channel
//from the active material before each stroke. Writing renormalizes the other
//three channels so the four sum to 255 — painting a material "up" pushes the
//others "down", which is the intuitive bucket/brush behaviour.
//
//HISTORICAL SEAM (superseded — kept for the field abstraction):
//Direct CPU splat editing once needed a GPU readback of the decoder's ImageBitmap
//(it keeps no CPU copy, tile.data === null, since a 2D-canvas readback premultiplies
//and destroys RGB where alpha === 0). Texture authoring no longer takes that route:
//layers paint a TRANSIENT coverage buffer (CoverageField) via the op log, and the
//TextureCompositor folds coverage into the splat — on the GPU via SplatGPU (resident
//render target, readback deferred to save), or on the CPU as the headless fallback.
//So this field is off the paint path; ensureData() still throws a clear error if
//anything tries to CPU-edit a splat tile that was never given pixels.

ALand.runtime = ALand.runtime || {};
ALand.runtime.tools = ALand.runtime.tools || {};

ALand.runtime.tools.SplatField = function(director, channel){
  this.director = director;
  this.name = 'splat';
  this.cache = director.splatCache;
  this.components = 4;
  this.channel = channel | 0;        //0=R 1=G 2=B 3=A
};

//Ensure tile.data (Uint8 RGBA) exists. See the OPEN SEAM note above.
ALand.runtime.tools.SplatField.prototype.ensureData = function(tile){
  if(tile.data) return tile.data;
  throw new Error('a-land: SplatField needs CPU splat pixels (tile.data); ' +
    'GPU readback on first edit is not wired yet — see SplatField.js OPEN SEAM.');
};

ALand.runtime.tools.SplatField.prototype.read = function(tile, i){
  var data = this.ensureData(tile);
  return data[i * 4 + this.channel] / 255;
};

ALand.runtime.tools.SplatField.prototype.write = function(tile, i, value){
  var data = this.ensureData(tile);
  var o = i * 4, ch = this.channel;
  var v = Math.round(value * 255);
  if(v < 0) v = 0; else if(v > 255) v = 255;
  //Renormalize the other three channels to fill the remaining (255 - v).
  var others = 0;
  for(var c = 0; c < 4; c++) if(c !== ch) others += data[o + c];
  data[o + ch] = v;
  var remain = 255 - v;
  if(others > 0){
    var scale = remain / others;
    for(var c2 = 0; c2 < 4; c2++) if(c2 !== ch) data[o + c2] = Math.round(data[o + c2] * scale);
  }
};

ALand.runtime.tools.SplatField.prototype.copyRegion = function(tile, bbox){
  var data = this.ensureData(tile), W = tile.width;
  var out = new Uint8Array(bbox.w * bbox.h * 4), k = 0;
  for(var py = bbox.y; py < bbox.y + bbox.h; py++){
    var row = py * W * 4;
    for(var px = bbox.x; px < bbox.x + bbox.w; px++){
      var o = row + px * 4;
      out[k++] = data[o]; out[k++] = data[o + 1]; out[k++] = data[o + 2]; out[k++] = data[o + 3];
    }
  }
  return out;
};

ALand.runtime.tools.SplatField.prototype.writeRegion = function(tile, bbox, pixels){
  var data = this.ensureData(tile), W = tile.width, k = 0;
  for(var py = bbox.y; py < bbox.y + bbox.h; py++){
    var row = py * W * 4;
    for(var px = bbox.x; px < bbox.x + bbox.w; px++){
      var o = row + px * 4;
      data[o] = pixels[k++]; data[o + 1] = pixels[k++]; data[o + 2] = pixels[k++]; data[o + 3] = pixels[k++];
    }
  }
  ALand.runtime.streaming.tileTouched(tile);
};

ALand.runtime.tools.SplatField.prototype.markModified = function(tileId, lod){
  if(lod === 0){
    if(!this.director._modifiedSplatTiles) this.director._modifiedSplatTiles = new Set();
    this.director._modifiedSplatTiles.add(tileId);
  }
};
