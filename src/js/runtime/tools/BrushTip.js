//BrushTip — an IMPORTED brush tip as a per-pixel weight field.
//
//A procedural tip is just a falloff curve (see BrushEngine.brushFalloff). An
//imported tip is an image: a Float32 grid in [0,1] where the value IS the brush
//weight at that spot (1 = full deposit, 0 = no touch). This factory wraps a decoded
//grid in a sampler the engine can ask "what's the weight at this brush-local point?"
//exactly where it would otherwise call brushFalloff — so any tool gets shaped tips
//for free, with zero kernel changes.
//
//The editor decodes the tip PNG (24-bit RGB-packed OR 8-bit grey — the same unpack
//handles both, since R=G=B packs to V/16777215 == R/255) into `data` and calls this
//once, then hands the result to the engine via opts.tip. The runtime never touches
//the DOM; decoding lives on the editor side, like the clone snapshot.
//
//  spec = { data:Float32Array, width, height, rotation? }   rotation in radians (def 0)
//
//Brush-local coords arrive as (dx,dz) world offsets from the brush centre; we
//normalize by radius to the tip's [-1,1] square, rotate, then bilinear-sample.
//Anything outside the square reads 0 (the engine's circular footprint already clips
//the corners, so authored tips just fade before the rim).

ALand.runtime.tools = ALand.runtime.tools || {};

ALand.runtime.tools.BrushTip = function(spec){
  var data = spec.data, W = spec.width, H = spec.height;
  var rot = spec.rotation || 0;
  var cosR = Math.cos(rot), sinR = Math.sin(rot);

  return {
    width: W, height: H, rotation: rot,
    data: data,   //raw weight grid, exposed so the replay worker can reconstruct this tip
    //Weight [0,1] at a point (dx,dz) world-offset from the brush centre, for a brush
    //of the given radius. 0 outside the tip square.
    weight: function(dx, dz, radius){
      if(!(radius > 0)) return 0;
      //Normalize to the tip's [-1,1] square, then rotate about centre.
      var nx = dx / radius, nz = dz / radius;
      var rx = nx * cosR - nz * sinR;
      var rz = nx * sinR + nz * cosR;
      if(rx < -1 || rx > 1 || rz < -1 || rz > 1) return 0;
      //[-1,1] → texel space [0,W-1]/[0,H-1]. +z maps downward in image rows.
      var fx = (rx * 0.5 + 0.5) * (W - 1);
      var fz = (rz * 0.5 + 0.5) * (H - 1);
      var x0 = Math.floor(fx), z0 = Math.floor(fz);
      var x1 = x0 < W - 1 ? x0 + 1 : x0, z1 = z0 < H - 1 ? z0 + 1 : z0;
      var tx = fx - x0, tz = fz - z0;
      var a = data[z0 * W + x0], b = data[z0 * W + x1];
      var c = data[z1 * W + x0], d = data[z1 * W + x1];
      return a * (1 - tx) * (1 - tz) + b * tx * (1 - tz) +
             c * (1 - tx) * tz       + d * tx * tz;
    }
  };
};

//Decode an RGBA byte buffer (canvas getImageData order) into a Float32 weight grid.
//Pure: no DOM, so it's unit-testable. Two modes:
//  'packed' (default) — the seed tips' 24-bit encoding, a smooth ramp hidden in R,G,B.
//      The same unpack serves 8-bit grey too (R=G=B → V/16777215 == R/255).
//  'luma' — a picture you imported: brightness × alpha, so a blue shape is as strong as
//      it looks and see-through parts paint nothing. On grey opaque images the two agree.
ALand.runtime.tools.decodeTipRGBA = function(rgba, width, height, mode){
  var n = width * height;
  var out = new Float32Array(n);
  var luma = (mode === 'luma');
  for(var i = 0; i < n; i++){
    var j = i * 4;
    if(luma){
      out[i] = (0.2126 * rgba[j] + 0.7152 * rgba[j + 1] + 0.0722 * rgba[j + 2]) / 255 * (rgba[j + 3] / 255);
    } else {
      var V = rgba[j] * 65536 + rgba[j + 1] * 256 + rgba[j + 2];
      out[i] = V / 16777215;
    }
  }
  return out;
};
