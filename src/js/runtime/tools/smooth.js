//Smooth — the canonical NEIGHBOURHOOD tool. Copy this shape for any tool that
//reads nearby terrain (erode, sharpen, …).
//
//Neighbours MUST be read from ctx.stroke.snapshot (the pre-stroke, LOD-0-res copy
//of the brush area), never from the live tile — otherwise pixels painted earlier
//in the same stroke bias the ones painted later. snapshot.sample(worldX, worldZ)
//returns the pre-stroke normalized height at any world point; snapshot.worldPerPixel
//is one LOD-0 texel in world units, the natural neighbour spacing.
//
//"Iterations" (params.passes, 1..32) are REAL diffusion passes: prepare() bakes a
//private grid over the brush bbox from the snapshot, then runs `passes` 3x3 box
//blurs (ping-pong buffers). One pass = a 1-texel blur; N passes spread the
//smoothing ~N texels wide, the iterative-relaxation way (each pass feeds the next),
//which a single wider kernel can't match. value() just bilinear-samples that baked
//field and eases `current` toward it by strength*falloff — so strength controls how
//FAR toward smooth, passes controls how WIDE the smoothing reaches.

ALand.runtime.tools = ALand.runtime.tools || {};
(function(){
  var MAX_DIM = 96;   //cap the baked grid so a huge brush can't explode the blur cost

  ALand.runtime.tools.registry.register({
    id: 'smooth',
    label: 'Smooth',
    //prepare() reads stroke.snapshot, so the BrushEngine must build one (see
    //BrushEngine.applyStroke — kernels that never read it skip that whole pass).
    needsSnapshot: true,
    params: { passes: 4 },

    //Bake the multi-pass blurred field once per stroke. The grid spans the brush
    //bbox at (capped) LOD-0 resolution; cells come from the pre-stroke snapshot so
    //the result is stable regardless of paint order.
    prepare: function(stroke){
      var radius = stroke.radius;
      var snap = stroke.snapshot;
      var step = snap.worldPerPixel;
      //Grid covers [-radius,+radius] on each axis; clamp the dimension to MAX_DIM
      //(step grows to compensate — a big brush smooths big features, so that's fine).
      var span = 2 * radius;
      var n = Math.ceil(span / step) + 1;
      if(n < 2) n = 2;
      if(n > MAX_DIM){ n = MAX_DIM; step = span / (n - 1); }
      var originX = stroke.worldX - radius;
      var originZ = stroke.worldZ - radius;

      var a = new Float32Array(n * n);
      var b = new Float32Array(n * n);
      for(var gz = 0; gz < n; gz++){
        var wz = originZ + gz * step;
        for(var gx = 0; gx < n; gx++){
          a[gz * n + gx] = snap.sample(originX + gx * step, wz);
        }
      }

      //`passes` 3x3 box blurs, edge-clamped, ping-ponging a→b→a…
      var passes = Math.max(1, Math.min(32, Math.round((stroke.params && stroke.params.passes) || 4)));
      var srcG = a, dstG = b;
      for(var p = 0; p < passes; p++){
        for(var z = 0; z < n; z++){
          var z0 = z > 0 ? z - 1 : 0, z1 = z < n - 1 ? z + 1 : n - 1;
          for(var x = 0; x < n; x++){
            var x0 = x > 0 ? x - 1 : 0, x1 = x < n - 1 ? x + 1 : n - 1;
            dstG[z * n + x] = (
              srcG[z0 * n + x0] + srcG[z0 * n + x] + srcG[z0 * n + x1] +
              srcG[z  * n + x0] + srcG[z  * n + x] + srcG[z  * n + x1] +
              srcG[z1 * n + x0] + srcG[z1 * n + x] + srcG[z1 * n + x1]
            ) / 9;
          }
        }
        var t = srcG; srcG = dstG; dstG = t;
      }

      //Stash a bilinear sampler over the baked field for value().
      stroke.smoothGrid = srcG;
      stroke.smoothN = n;
      stroke.smoothStep = step;
      stroke.smoothOriginX = originX;
      stroke.smoothOriginZ = originZ;
    },

    value: function(ctx){
      var stroke = ctx.stroke;
      var g = stroke.smoothGrid, n = stroke.smoothN, st = stroke.smoothStep;
      var fx = (ctx.worldX - stroke.smoothOriginX) / st;
      var fz = (ctx.worldZ - stroke.smoothOriginZ) / st;
      if(fx < 0) fx = 0; else if(fx > n - 1) fx = n - 1;
      if(fz < 0) fz = 0; else if(fz > n - 1) fz = n - 1;
      var x0 = Math.floor(fx), z0 = Math.floor(fz);
      var x1 = x0 < n - 1 ? x0 + 1 : x0, z1 = z0 < n - 1 ? z0 + 1 : z0;
      var tx = fx - x0, tz = fz - z0;
      var s0 = g[z0 * n + x0], s1 = g[z0 * n + x1];
      var s2 = g[z1 * n + x0], s3 = g[z1 * n + x1];
      var smoothed = s0 * (1 - tx) * (1 - tz) + s1 * tx * (1 - tz) +
                     s2 * (1 - tx) * tz       + s3 * tx * tz;

      var w = ctx.strength * ctx.falloff;
      return ctx.current + (smoothed - ctx.current) * w;   //ease toward the smoothed field
    }
  });
})();
