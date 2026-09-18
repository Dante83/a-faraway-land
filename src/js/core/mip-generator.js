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

  //One QUADRANT of a coarse height tile, from the child tile that covers it, for the
  //EDGE-ALIGNED tile layout every height tile uses (texel i sits at i/(size-1) of the
  //tile, so texel 0 and texel size-1 lie ON the tile edges and neighbours share them;
  //shaders.js tileUV, TileExport, getHeightAt all agree).
  //
  //WHY NOT heightmap() ABOVE. Its 2x2 box treats texels as cell CENTRES. On the
  //edge-aligned layout parent texel i is at child position 2i in the lower quadrant
  //(child texels 0,2,…,size-2) and 2i+1 in the upper one (1,3,…,size-1): the box
  //centres land half a child texel off, +1/2 in one quadrant and -1/2 in the other, and
  //that compounds level by level, ~7 lod-0 texels by lod 4. Measured on island-sholes
  //(2026-09-15): lod 2-4 tiles over the steep island 4.5-5.7 m off the lod-0 ground at
  //p99 and 9-12 m at worst, which morphed in and out as the camera approached, while the
  //water (exported from lod 0) stayed put and floated.
  //
  //So each parent texel is a symmetric [1 4 6 4 1]^2 binomial CENTRED on its coincident
  //child texel (qx, qy = which quadrant, 0 or 1). Centred keeps the position honest — a
  //symmetric kernel reproduces a plane exactly, so a parent texel still sits where it
  //says it does — and the binomial is the half-band low pass a 2x decimation needs.
  //
  //DO NOT POINT-SAMPLE. It was shipped for one bake (2026-09-15) because "a coarse texel
  //equals the lod-0 composite at its coincident position" reads like decimation, and it
  //ALIASES: on the steep island the rms laplacian went 0.26 m at lod 0 to 1.92 m at lod 1
  //(box 1.26, this filter 0.72) and the mountain rendered as a crosshatch of spikes.
  //A parent must be a LOW PASS of its child, not a sparse sample of it.
  //
  //NEAR A TILE EDGE the kernel SHRINKS SYMMETRICALLY (radius = distance to the edge), to
  //zero radius on the edge itself. The neighbour tile's texels are not here, and clamping
  //to the edge texel instead would weigh one side twice and bend the surface — 0.45 m on
  //the plane check. A symmetric subset still reproduces a plane exactly, and on the shared
  //edge row both parents read only that row, so their shared texels agree to the bit
  //(otherwise: a crack between two coarse patches).
  //Returns Float32Array (srcW/2) x (srcH/2), row-major, for the caller to blit.
  HEIGHT_MIP_KERNEL: [1, 4, 6, 4, 1],
  heightmapEdgeQuadrant: function(src, srcW, srcH, qx, qy){
    var dstW = srcW >> 1, dstH = srcH >> 1;
    var dst = new Float32Array(dstW * dstH);
    var K = ALand.core.mipGenerator.HEIGHT_MIP_KERNEL, r = K.length >> 1;
    for(var y = 0; y < dstH; y++){
      var cy = 2 * y + (qy ? 1 : 0);
      var ry = Math.min(r, cy, srcH - 1 - cy);
      for(var x = 0; x < dstW; x++){
        var cx = 2 * x + (qx ? 1 : 0);
        var rx = Math.min(r, cx, srcW - 1 - cx);
        var sum = 0, wsum = 0;
        for(var dy = -ry; dy <= ry; dy++){
          var wy = K[dy + r];
          var row = (cy + dy) * srcW;
          for(var dx = -rx; dx <= rx; dx++){
            var w = wy * K[dx + r];
            sum += w * src[row + cx + dx];
            wsum += w;
          }
        }
        dst[y * dstW + x] = sum / wsum;
      }
    }
    return dst;
  },

  //Downsample a splat tile by factor 2. A splat texel is SLOTS (material id, weight)
  //pairs — weights across the two weight halves sum to ~255, ids live in the two index
  //halves, 255 = unused slot. `src` = { splat, splat2, idx, idx2 } of Uint8 RGBA;
  //returns the same shape at half resolution.
  //
  //Algorithm: merge the 2x2 footprint BY MATERIAL ID, each child texel contributing a
  //quarter share, then keep the SLOTS strongest and renormalize to 255. A plain
  //per-channel average would be meaningless — slot 2 of one texel and slot 2 of its
  //neighbour are routinely different materials — and averaging the INDEX bytes is worse
  //still, since the mean of two ids is an unrelated third material.
  //
  //Where the four children agree on their materials this reduces to exactly the old box
  //average (the merge is linear in the weights), which is what keeps a uniform region
  //byte-stable across LODs. Reference implementation for SplatGPU's DOWN_FRAG.
  splatSlots: function(src, srcW, srcH){
    var SLOTS = 8, EMPTY = 255;
    var dstW = srcW >> 1, dstH = srcH >> 1;
    var out = {
      splat:  new Uint8Array(dstW * dstH * 4), splat2: new Uint8Array(dstW * dstH * 4),
      idx:    new Uint8Array(dstW * dstH * 4), idx2:   new Uint8Array(dstW * dstH * 4)
    };
    out.idx.fill(EMPTY); out.idx2.fill(EMPTY);
    var accId = new Int32Array(SLOTS), accW = new Float32Array(SLOTS);

    function accum(id, w){
      if(w <= 0 || id < 0 || id >= EMPTY) return;
      var weakest = 0, weakestW = Infinity;
      for(var i = 0; i < SLOTS; i++){
        if(accId[i] === id){ accW[i] += w; return; }
        if(accW[i] < weakestW){ weakestW = accW[i]; weakest = i; }
      }
      if(w > weakestW){ accId[weakest] = id; accW[weakest] = w; }
    }

    for(var y = 0; y < dstH; y++){
      for(var x = 0; x < dstW; x++){
        for(var s = 0; s < SLOTS; s++){ accId[s] = EMPTY; accW[s] = 0; }
        for(var dy = 0; dy < 2; dy++){
          for(var dx = 0; dx < 2; dx++){
            var cx = Math.min((x << 1) + dx, srcW - 1);
            var cy = Math.min((y << 1) + dy, srcH - 1);
            var ci = (cy * srcW + cx) * 4;
            for(var c = 0; c < 4; c++){
              accum(src.idx[ci + c],  src.splat[ci + c]  * 0.25);
              accum(src.idx2[ci + c], src.splat2[ci + c] * 0.25);
            }
          }
        }
        //Strongest first, matching the fold — the shader relies on that ordering to skip
        //the upper half when it is empty.
        var order = [], sum = 0;
        for(var o = 0; o < SLOTS; o++){ order.push(o); sum += accW[o]; }
        order.sort(function(a, b){ return accW[b] - accW[a]; });
        var k = sum > 0 ? 255 / sum : 0;
        var di = (y * dstW + x) * 4;
        for(var p = 0; p < SLOTS; p++){
          var src2 = order[p];
          var wv = accW[src2] > 0 ? Math.min(255, Math.round(accW[src2] * k)) : 0;
          var mv = accW[src2] > 0 ? accId[src2] : EMPTY;
          if(p < 4){ out.splat[di + p] = wv; out.idx[di + p] = mv; }
          else { out.splat2[di + p - 4] = wv; out.idx2[di + p - 4] = mv; }
        }
      }
    }
    return out;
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
