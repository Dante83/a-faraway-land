//Per-LOD pyramid generator. Runs at bake time in the editor; the runtime
//NEVER generates mips (the LOD system is the mip system, per the streaming
//model in PLAN.md). Different downsample algorithms per layer kind to avoid
//muddy distant terrain that comes from naive bilinear averaging of masks.
//This is the differentiated piece of a-land — nobody in the three.js ecosystem
//ships custom-mip terrain masks correctly.
//
//Input pixel format conventions:
//  - heightmap:  Float32Array, 1 value per pixel (continuous)
//  - splatmap:   Uint8ClampedArray, 4 bytes per pixel (RGBA layer weights ~sum to 255)
//  - indexMap:   Uint8ClampedArray, 1 byte per pixel (integer class ID)

ALand.core = ALand.core || {};

ALand.core.mipGenerator = {

  //Downsample a heightmap by factor 2.
  //Default mode 'bilinear' averages each 2x2 footprint (right for continuous
  //terrain heights). Mode 'max' preserves sharp peaks/cliffs; 'min' preserves
  //valleys.
  heightmap: function(src, srcW, srcH, mode){
    var dstW = srcW >> 1;
    var dstH = srcH >> 1;
    var dst = new Float32Array(dstW * dstH);
    var di = 0;
    for(var y = 0; y < dstH; y++){
      for(var x = 0; x < dstW; x++){
        var sx = x << 1;
        var sy = y << 1;
        var a = src[sy * srcW + sx];
        var b = src[sy * srcW + sx + 1];
        var c = src[(sy + 1) * srcW + sx];
        var d = src[(sy + 1) * srcW + sx + 1];
        if(mode === 'max')      dst[di++] = Math.max(a, b, c, d);
        else if(mode === 'min') dst[di++] = Math.min(a, b, c, d);
        else                    dst[di++] = (a + b + c + d) * 0.25;
      }
    }
    return dst;
  },

  //Downsample an RGBA splatmap (each pixel's 4 channels are layer weights
  //summing to ~255) by factor 2.
  //
  //Algorithm: per-channel max within each 2x2 footprint, then renormalize the
  //4 channels so they sum to 255. This keeps the dominant layer crisp at coarser
  //LODs and avoids the grey-out that bilinear averaging causes for splatmaps.
  splatmap: function(src, srcW, srcH){
    var dstW = srcW >> 1;
    var dstH = srcH >> 1;
    var dst = new Uint8ClampedArray(dstW * dstH * 4);
    for(var y = 0; y < dstH; y++){
      for(var x = 0; x < dstW; x++){
        var sx = x << 1;
        var sy = y << 1;
        var i0 = (sy * srcW + sx) * 4;
        var i1 = i0 + 4;
        var i2 = ((sy + 1) * srcW + sx) * 4;
        var i3 = i2 + 4;
        var r = Math.max(src[i0],   src[i1],   src[i2],   src[i3]);
        var g = Math.max(src[i0+1], src[i1+1], src[i2+1], src[i3+1]);
        var b = Math.max(src[i0+2], src[i1+2], src[i2+2], src[i3+2]);
        var a = Math.max(src[i0+3], src[i1+3], src[i2+3], src[i3+3]);
        var sum = r + g + b + a;
        var di = (y * dstW + x) * 4;
        if(sum === 0){
          //All channels zero (no painted layers here) — default to channel 0.
          dst[di] = 255; dst[di+1] = 0; dst[di+2] = 0; dst[di+3] = 0;
        } else {
          var k = 255 / sum;
          dst[di]   = Math.round(r * k);
          dst[di+1] = Math.round(g * k);
          dst[di+2] = Math.round(b * k);
          dst[di+3] = Math.round(a * k);
        }
      }
    }
    return dst;
  },

  //Downsample a single-channel index map by factor 2.
  //
  //Algorithm: nearest-dominant — output pixel is the most-frequent index value
  //in the 2x2 footprint, ties resolved to the lowest index. Bilinear averaging
  //of an index map is wrong (averages index 0 and 4 → 2, a different material).
  indexMap: function(src, srcW, srcH){
    var dstW = srcW >> 1;
    var dstH = srcH >> 1;
    var dst = new Uint8ClampedArray(dstW * dstH);
    for(var y = 0; y < dstH; y++){
      for(var x = 0; x < dstW; x++){
        var sx = x << 1;
        var sy = y << 1;
        var a = src[sy * srcW + sx];
        var b = src[sy * srcW + sx + 1];
        var c = src[(sy + 1) * srcW + sx];
        var d = src[(sy + 1) * srcW + sx + 1];
        var counts = {};
        counts[a] = (counts[a] || 0) + 1;
        counts[b] = (counts[b] || 0) + 1;
        counts[c] = (counts[c] || 0) + 1;
        counts[d] = (counts[d] || 0) + 1;
        var best = -1, bestCount = 0;
        Object.keys(counts).forEach(function(k){
          var ki = parseInt(k, 10);
          var n = counts[k];
          if(n > bestCount || (n === bestCount && (best === -1 || ki < best))){
            best = ki;
            bestCount = n;
          }
        });
        dst[y * dstW + x] = best;
      }
    }
    return dst;
  },

  //Generate a full LOD pyramid for a layer.
  //Returns [{width, height, pixels}] from level 0 (the input) down to 2x2.
  //
  //layerKind: 'heightmap' | 'splatmap' | 'indexMap'
  //opts: {mode: 'bilinear'|'max'|'min'} (heightmap only)
  generatePyramid: function(srcPixels, srcW, srcH, layerKind, opts){
    opts = opts || {};
    var levels = [{width: srcW, height: srcH, pixels: srcPixels}];
    var w = srcW, h = srcH;
    var current = srcPixels;
    while(w > 1 && h > 1){
      var next;
      if(layerKind === 'heightmap')      next = ALand.core.mipGenerator.heightmap(current, w, h, opts.mode);
      else if(layerKind === 'splatmap')  next = ALand.core.mipGenerator.splatmap(current, w, h);
      else if(layerKind === 'indexMap')  next = ALand.core.mipGenerator.indexMap(current, w, h);
      else throw new Error('a-land mipGenerator: unknown layerKind "' + layerKind + '"');
      w = w >> 1;
      h = h >> 1;
      levels.push({width: w, height: h, pixels: next});
      current = next;
    }
    return levels;
  }
};
