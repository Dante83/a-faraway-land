//tools/PaintRaster — rasterize `kind:'paint'` dab ops into a world-space grid.
//
//The editor's cheapest painted-region idiom: a drag files ONE op carrying its dabs, and the
//region is whatever you get by stamping those dabs in order. Undo, history and save come free
//because it's just the op log. Water's dry zones and the navmesh's walk/block/sink grids have
//both used it for a while; ambient sound beds and (later) painted acoustic zones are the
//third and fourth consumers, which is why it stopped being a private helper in layer-bridge
//and became a tested module.
//
//TWO OUTPUTS, because the consumers genuinely differ:
//
//  rasterU8    — hard-edged 0/1, LAST OP WINS. Byte-identical to the original
//                _rasterPaintOps. Water and navmesh depend on the overwrite semantics: an
//                erase stroke must actually cut a hole, not blend into one.
//  rasterF32   — feathered 0..1, MAX-BLENDED. Sound beds want a soft edge (a bed that snaps
//                on at a circle boundary sounds like a bug) and want overlapping dabs to
//                reinforce rather than flicker as the stroke doubles back. Erase still wins
//                outright, since "remove this" is not a blend.
//
//Pure — no DOM, no THREE — so it runs in Node tests and, later, a worker.

ALand.runtime = ALand.runtime || {};
ALand.runtime.tools = ALand.runtime.tools || {};

ALand.runtime.tools.PaintRaster = {

  //ops        : [{ toolId, payload:{ radius, dabs:[{worldX, worldZ}], ...extra } }]
  //eraseId    : toolId that means "remove" (its dabs write 0)
  //wq, hq     : grid resolution
  //ox, oz     : world-space origin of the rect being rasterized (metres)
  //spanX/spanZ: world-space size of that rect (metres)
  //Returns Uint8Array(wq*hq), or null when there is nothing to draw.
  rasterU8: function(ops, eraseId, wq, hq, ox, oz, spanX, spanZ){
    if(!ops || !ops.length) return null;
    var mask = new Uint8Array(wq * hq);
    _stamp(ops, eraseId, wq, hq, ox, oz, spanX, spanZ, 0, function(idx, w, isErase){
      //Hard edge, last op wins — `w` is ignored beyond the inside/outside test.
      mask[idx] = isErase ? 0 : 1;
    });
    return mask;
  },

  //featherM: metres of soft edge INSIDE the dab radius. 0 reproduces a hard circle (but
  //still max-blended, so it is NOT the same as rasterU8 for overlapping erases).
  //Returns Float32Array(wq*hq), or null when there is nothing to draw.
  rasterF32: function(ops, eraseId, wq, hq, ox, oz, spanX, spanZ, featherM){
    if(!ops || !ops.length) return null;
    var mask = new Float32Array(wq * hq);
    var cellM = spanX / wq;
    var feather = Math.max(0, (featherM == null ? 0 : featherM)) / cellM;   //→ cells
    _stamp(ops, eraseId, wq, hq, ox, oz, spanX, spanZ, feather, function(idx, w, isErase){
      if(isErase){ mask[idx] = 0; return; }   //an erase removes, it does not blend
      if(w > mask[idx]) mask[idx] = w;        //MAX: a doubled-back stroke reinforces
    });
    return mask;
  },

  //Pack N painted regions into the coverage atlas echo's Echo.core.masks reads: one Uint8
  //plane per region, plane-major.
  //
  //ONE PLANE PER REGION is a deliberate non-optimisation. Regions are big, blobby and
  //low-frequency, so at the default 256² a plane is 66 kB — ten beds is 655 kB against a
  //probe field that already ships ~14.7 MB. The two escape hatches, if that ever stops being
  //true: PNG-encode the planes (this shape compresses 10–30×; the runtime already
  //canvas-decodes the splat bitmap, so the precedent exists), or pack (id, weight) slots per
  //texel the way the terrain splat does — which only wins past EIGHT regions.
  //
  //regions: [{ maskId, ops:[paint ops], eraseId, featherM }]
  //Returns { header, bytes } where header is the manifest `masks` block.
  packRegions: function(regions, n, worldX, worldZ, url){
    if(!regions || !regions.length) return null;
    n = n | 0 || 256;
    var planes = [], keep = [];
    for(var i = 0; i < regions.length; i++){
      var r = regions[i];
      var g = this.rasterF32(r.ops, r.eraseId, n, n, 0, 0, worldX, worldZ, r.featherM);
      if(!g) continue;                          //nothing painted for this region
      planes.push(g);
      keep.push(r.maskId);
    }
    if(!planes.length) return null;
    var bytes = new Uint8Array(n * n * planes.length);
    for(var p = 0; p < planes.length; p++){
      var src = planes[p], base = p * n * n;
      for(var t = 0; t < src.length; t++){
        var v = src[t] * 255;
        bytes[base + t] = v < 0 ? 0 : (v > 255 ? 255 : v | 0);
      }
    }
    return {
      header: {
        url: url || 'soundscape-masks.bin',
        dims: [n, n],
        planes: keep,
        encoding: 'u8',
        bounds: { min: { x: 0, z: 0 }, max: { x: worldX, z: worldZ } }
      },
      bytes: bytes
    };
  },

  //Bilinear sample of a rasterized grid at a world position — the read side, so a consumer
  //never has to re-derive the indexing. Out of bounds reads 0 (unpainted).
  sampleAt: function(grid, wq, hq, ox, oz, spanX, spanZ, x, z){
    if(!grid) return 0;
    var fx = (x - ox) / spanX * wq - 0.5, fz = (z - oz) / spanZ * hq - 0.5;
    if(fx < -1 || fz < -1 || fx > wq || fz > hq) return 0;
    var x0 = Math.floor(fx), z0 = Math.floor(fz), tx = fx - x0, tz = fz - z0;
    function at(xi, zi){
      if(xi < 0 || zi < 0 || xi >= wq || zi >= hq) return 0;
      return grid[zi * wq + xi];
    }
    var a = at(x0, z0), b = at(x0 + 1, z0), c = at(x0, z0 + 1), d = at(x0 + 1, z0 + 1);
    return (a * (1 - tx) + b * tx) * (1 - tz) + (c * (1 - tx) + d * tx) * tz;
  }
};

//Shared dab walk. `write(idx, weight, isErase)` decides the blend policy, which is the only
//thing the two rasterizers disagree about — the geometry must not fork, or a bed and a
//dry-zone painted with the same stroke would cover different ground.
function _alPaintStamp(ops, eraseId, wq, hq, ox, oz, spanX, spanZ, featherCells, write){
  for(var o = 0; o < ops.length; o++){
    var op = ops[o];
    var isErase = op.toolId === eraseId;
    var p = op.payload || {};
    var dabs = p.dabs || [];
    var r = Math.max(0.5, (p.radius || 10) / (spanX / wq));    //radius in mask cells
    var r2 = r * r;
    var inner = Math.max(0, r - featherCells), inner2 = inner * inner;
    for(var d = 0; d < dabs.length; d++){
      var cx = (dabs[d].worldX - ox) / spanX * wq - 0.5;
      var cy = (dabs[d].worldZ - oz) / spanZ * hq - 0.5;
      var x0 = Math.max(0, Math.round(cx - r)), x1 = Math.min(wq - 1, Math.round(cx + r));
      var y0 = Math.max(0, Math.round(cy - r)), y1 = Math.min(hq - 1, Math.round(cy + r));
      for(var y = y0; y <= y1; y++){
        for(var x = x0; x <= x1; x++){
          var ddx = x - cx, ddy = y - cy, dd = ddx * ddx + ddy * ddy;
          if(dd > r2) continue;
          var w = 1;
          if(featherCells > 0 && dd > inner2){
            //Smoothstep across the feather band — a linear ramp reads as a visible cone edge.
            var t = 1 - (Math.sqrt(dd) - inner) / (r - inner);
            if(t < 0) t = 0; else if(t > 1) t = 1;
            w = t * t * (3 - 2 * t);
          }
          write(y * wq + x, w, isErase);
        }
      }
    }
  }
}
function _stamp(ops, eraseId, wq, hq, ox, oz, spanX, spanZ, featherCells, write){
  return _alPaintStamp(ops, eraseId, wq, hq, ox, oz, spanX, spanZ, featherCells, write);
}
