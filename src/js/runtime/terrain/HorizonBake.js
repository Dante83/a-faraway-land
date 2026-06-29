//HorizonBake — per-texel azimuthal HORIZON ANGLES over a height grid. For each texel
//and each of K compass azimuths it ray-marches the heightfield outward and records the
//maximum elevation angle to the skyline in that direction. This is the shared occlusion
//primitive: a sun (or, later, a wind source) at azimuth Az and altitude alt is BLOCKED
//at a texel iff alt <= horizon(texel, Az). The same map answers "is this valley floor in
//the ridge's shadow right now?" for every sun sample in an insolation bake without
//re-marching the terrain per sample — march once (here), test O(1) per sample (there).
//
//PURE COMPUTE. No DOM, no Three, no director — plain Float32 grids in, Float32 horizon
//field out, so it runs on the main thread for small maps or drops into the insolation
//Web Worker for big ones (same split as ErosionBake.js).
//
//CONVENTIONS (locked to LayerMask.js so the bake and the live mask agree): the grid is
//row-major, idx = y*w + x, with grid +x = EAST and +y = NORTH; height is normalized
//0..1 and becomes a world height via vScale. Azimuth is a COMPASS bearing, 0 = North,
//increasing clockwise through East — so a step toward azimuth A advances (sin A) East
//and (cos A) North, i.e. (dx, dy) = (sin A, cos A) in grid space.
//
//COST. Naive per-texel marching is O(w·h·K·steps). To stay affordable on big maps we
//march with a GROWING step (stepBase texels, ×stepGrowth each hop): near terrain is
//sampled densely where it matters, far ridges coarsely (the skyline they subtend is
//small and the sun is a soft disk anyway). With the defaults a 512² bake is ~1e8 height
//taps — a few seconds in a worker. Bake at reduced resolution: the horizon field is far
//smoother spatially than the heightfield, so 512–1024² is plenty.

ALand.runtime = ALand.runtime || {};
ALand.runtime.terrain = ALand.runtime.terrain || {};

(function(){
  var T = ALand.runtime.terrain;

  var DEFAULTS = {
    azimuths:   24,     //K horizon bins around the compass. 24 → 15° resolution (smoother shadows).
    stepBase:   1.0,    //first march hop, in texels.
    stepGrowth: 1.3,    //each hop is this much longer than the last (1.0 = linear/exact-but-slow).
    maxRadius:  0       //0 → auto = full grid reach (min(w,h)); else cap in texels (cheaper).
  };

  function _merge(p){
    var o = {}; p = p || {};
    for(var k in DEFAULTS) o[k] = (p[k] != null) ? p[k] : DEFAULTS[k];
    return o;
  }

  //Bilinear height sample (NORMALIZED units) at fractional grid coords, edge-clamped.
  function _sampleH(grid, w, h, fx, fy){
    if(fx < 0) fx = 0; else if(fx > w - 1) fx = w - 1;
    if(fy < 0) fy = 0; else if(fy > h - 1) fy = h - 1;
    var x0 = fx | 0, y0 = fy | 0;
    var x1 = x0 < w - 1 ? x0 + 1 : x0, y1 = y0 < h - 1 ? y0 + 1 : y0;
    var tx = fx - x0, ty = fy - y0;
    var a = grid[y0 * w + x0], b = grid[y0 * w + x1];
    var c = grid[y1 * w + x0], d = grid[y1 * w + x1];
    return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;
  }
  T._horizonSampleH = _sampleH;

  //Sample a texel's horizon angle (radians) at an arbitrary azimuth (radians) from its K
  //stored bins, linearly interpolating between the two neighbouring bins (wrapping at 2π).
  //Shared with InsolationBake so the shadow test reads the field the same way it was built.
  T.horizonAngleAt = function(horizon, base, K, azimuthRad){
    var TWO_PI = Math.PI * 2;
    var fb = (azimuthRad % TWO_PI) / (TWO_PI / K);
    if(fb < 0) fb += K;
    var b0 = fb | 0, b1 = b0 + 1; if(b1 >= K) b1 -= K;
    var t = fb - b0;
    return horizon[base + b0] * (1 - t) + horizon[base + b1] * t;
  };

  //run({ grid, w, h, geom:{spacingWorld,vScale}, params, onProgress })
  //  → { horizon: Float32Array(w*h*K), K, w, h }   (horizon[idx*K + k] = max skyline angle, radians)
  T.HorizonBake = {
    run: function(opts){
      opts = opts || {};
      var grid = opts.grid, w = opts.w | 0, h = opts.h | 0;
      if(!grid || w <= 0 || h <= 0) throw new Error('HorizonBake.run: grid/w/h required');
      var geom = opts.geom || {};
      var sp = geom.spacingWorld || 1, vs = geom.vScale || 1;
      var P = _merge(opts.params);
      var K = Math.max(4, P.azimuths | 0);
      var maxR = P.maxRadius > 0 ? P.maxRadius : Math.min(w, h);
      var onProgress = opts.onProgress || null;

      //Precompute per-bin march directions in grid space (East = +x, North = +y).
      var TWO_PI = Math.PI * 2;
      var dirX = new Float64Array(K), dirY = new Float64Array(K);
      for(var k = 0; k < K; k++){
        var A = k * (TWO_PI / K);
        dirX[k] = Math.sin(A);   //East  → +x
        dirY[k] = Math.cos(A);   //North → +y
      }

      var horizon = new Float32Array(w * h * K);
      var progStep = Math.max(1, h >> 5);

      for(var y = 0; y < h; y++){
        for(var x = 0; x < w; x++){
          var idx = y * w + x, base = idx * K;
          var h0 = grid[idx] * vs;
          for(var kk = 0; kk < K; kk++){
            var dx = dirX[kk], dy = dirY[kk];
            var maxAng = -Math.PI;     //unobstructed below-horizon floor; ground can only raise it.
            var r = P.stepBase, step = P.stepBase;
            while(r <= maxR){
              var sx = x + dx * r, sy = y + dy * r;
              if(sx < 0 || sx > w - 1 || sy < 0 || sy > h - 1) break;
              var hs = _sampleH(grid, w, h, sx, sy) * vs;
              var horizDist = r * sp;
              var ang = Math.atan2(hs - h0, horizDist);
              if(ang > maxAng) maxAng = ang;
              step *= P.stepGrowth;
              r += step;
            }
            horizon[base + kk] = maxAng;
          }
        }
        if(onProgress && (y % progStep === 0)) onProgress(y / h, 'horizon');
      }
      if(onProgress) onProgress(1, 'horizon');
      return { horizon: horizon, K: K, w: w, h: h };
    }
  };
})();
