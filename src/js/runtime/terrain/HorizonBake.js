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
//COST / METHOD. Marching a ray out from every texel is O(w·h·K·steps), so it is only
//affordable if the step GROWS as it goes — and a growing step eventually steps clean OVER a
//ridge crest and records a skyline that isn't there. Neighbouring texels skip DIFFERENT
//crests, so the misses don't agree, and in a sun shadow that reads as thin LINES OF LIGHT
//lancing through solid shade. (Measured on sharp ridged terrain: the old ×1.3 march left
//0.6% of every shadow lit at 2–10° below the true skyline — too deep for any softness to
//hide. That was the artifact.) Shrinking the step just buys a slower version of the same bug.
//
//So don't march per texel. SWEEP. For one azimuth, resample the heightfield along parallel
//lines running that way. The skyline of EVERY sample on a line then falls out of one
//backward pass with a monotone stack: the point subtending the largest angle from a
//viewpoint is always a vertex of the UPPER CONVEX HULL of the points ahead of it, and that
//hull belongs to the terrain, not the viewer — so it is built once and shared by every
//viewpoint on the line. Each new sample either extends the hull or pops the samples it
//hides (amortized O(1)); the horizon is the tangent from the sample to the hull top.
//
//That removes the `steps` factor entirely — the cost is O(w·h·K·subSteps·subLines) with the
//sub-factors small constants — and, crucially, it cannot skip a crest between two samples
//on a ray, because the hull sees every sample.
//
//It is NOT exact, and the two ways it still errs are the two knobs below. A line is sampled
//at finite intervals (subSteps) and lands beside the texel centres it answers for
//(subLines); both were MEASURED against a brute-force reference before being set, and both
//matter more than they look — see their comments. At the defaults the leak that survives is
//0.01% of shadow and sits within 2° of the shadow's own edge, i.e. under the penumbra.
//Bake at reduced resolution regardless: the horizon field is far smoother spatially than the
//heightfield, so 512–1024² is plenty.

ALand.runtime = ALand.runtime || {};
ALand.runtime.terrain = ALand.runtime.terrain || {};

(function(){
  var T = ALand.runtime.terrain;

  var DEFAULTS = {
    azimuths:   24,     //K horizon bins around the compass. 24 → 15° resolution. The sweep is
                        //linear in K, so raising this is cheap if the bins ever band visibly.
    subLines:   2,      //lines per texel row (see the sweep): kills the half-texel sideways
                        //offset that would otherwise leak light through shadows. Cost is linear.
    subSteps:   4,      //samples per texel ALONG a line: refines the near field, where the
                        //skyline angle is most sensitive. Cost is linear.
    //Sweep only bins [kFrom, kFrom+kCount) of the K. null = the whole compass. See run().
    //They live here rather than being read off `params` directly because _merge copies
    //ONLY the keys it finds in this object — anything not listed is silently dropped.
    kFrom:      null,
    kCount:     null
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

  //Nothing ahead at all → never occluded. -PI/2 and not -PI, which this was: both mean
  //"never occluded" to the shadow test (the sun's altitude cannot reach -PI/2), but -PI is
  //OUT OF BAND for an angle that is defined on [-PI/2, +PI/2], and this value does not stay
  //a sentinel — HorizonShadow.buildAtlas packs it into a texture that is then BILINEARLY
  //FILTERED, on the GPU and in the reference sampler alike. An out-of-band value dragged
  //every interpolation against a real ridge angle a half-radian too low, widening the lit
  //band by a texel wherever open ground met a skyline.
  //
  //It also made the live editor and a compiled build disagree: save.js clamps to the
  //encodable range on the way to disk, so the shipped atlas already carried -PI/2 while the
  //editor's in-memory one carried -PI. Same value on both sides now, by construction.
  var NO_HORIZON = -Math.PI / 2;

  //One azimuth, one line of samples. `hs` holds the line's heights (world units) and `n`
  //its length; sample j sits at distance j*ds ahead of sample 0. Fills `out[j]` with the
  //skyline angle looking ALONG the line (toward increasing j).
  //
  //The stack holds the upper convex hull of the samples AHEAD of j, nearest on top. Adding
  //sample j at the near end, we pop every hull point it hides — point `a` (nearer) is hidden
  //when the line j→a passes below j→b (the next hull point out), because then `a` sits under
  //the segment jb and can never be anybody's skyline again. What survives on top is exactly
  //the tangent point from j, so its slope IS the horizon. Slopes, not angles, in the loop:
  //atan is monotone, so the max is the same and we pay for one atan per sample instead of
  //one per comparison.
  function _sweepLine(hs, n, ds, out){
    var stack = _stackBuf(n), top = -1;
    for(var j = n - 1; j >= 0; j--){
      while(top >= 1){
        var a = stack[top], b = stack[top - 1];
        //slope from j to a  vs  slope from j to b   (denominators are +ve, cross-multiply)
        if((hs[a] - hs[j]) * ((b - j) * ds) <= (hs[b] - hs[j]) * ((a - j) * ds)) top--;
        else break;
      }
      out[j] = (top >= 0)
        ? Math.atan2(hs[stack[top]] - hs[j], (stack[top] - j) * ds)
        : NO_HORIZON;
      stack[++top] = j;
    }
  }

  //Scratch stack, grown on demand (a bake calls _sweepLine hundreds of thousands of times).
  var _sb = null;
  function _stackBuf(n){
    if(!_sb || _sb.length < n) _sb = new Int32Array(Math.max(n, 1024));
    return _sb;
  }

  //run({ grid, w, h, geom:{spacingWorld,vScale}, params, onProgress })
  //  → { horizon: Float32Array(w*h*kCount), K, kFrom, kCount, w, h }
  //    (horizon[idx*kCount + (k - kFrom)] = max skyline angle toward bin k, radians)
  //
  //AZIMUTH RANGE (params.kFrom / params.kCount). Every bin is swept independently — the
  //k loop below shares nothing across iterations but the input grid — so a bake splits
  //cleanly by azimuth across workers, and 24 bins over four threads is the difference
  //between a 6-second stall and a 1.5-second one at load. `K` still fixes the BIN
  //GEOMETRY (bin k is always at k·2π/K, whoever computes it), so a sharded bake and a
  //whole one are the same numbers in the same places; only the output packing narrows,
  //to kCount slices starting at kFrom. Omit both and nothing changes: kFrom 0, kCount K,
  //the original [idx*K + k] layout.
  T.HorizonBake = {
    run: function(opts){
      opts = opts || {};
      var grid = opts.grid, w = opts.w | 0, h = opts.h | 0;
      if(!grid || w <= 0 || h <= 0) throw new Error('HorizonBake.run: grid/w/h required');
      var geom = opts.geom || {};
      var sp = geom.spacingWorld || 1, vs = geom.vScale || 1;
      var P = _merge(opts.params);
      var K = Math.max(4, P.azimuths | 0);
      var onProgress = opts.onProgress || null;

      var kFrom = (P.kFrom != null) ? (P.kFrom | 0) : 0;
      if(kFrom < 0) kFrom = 0; else if(kFrom > K - 1) kFrom = K - 1;
      var kCount = (P.kCount != null) ? (P.kCount | 0) : (K - kFrom);
      if(kCount < 1) kCount = 1; else if(kFrom + kCount > K) kCount = K - kFrom;

      //A line runs at an angle, so its samples land BESIDE the texel centres they answer for,
      //by up to half a texel sideways. That offset is not free: the skyline angle is measured
      //from the viewpoint's own height, and half a texel across a steep slope is metres of
      //height — enough to put a texel on the wrong side of a shadow edge. (Measured: it leaks
      //MORE than the ridge-skipping march it replaces.) So run several lines per texel row,
      //offset by a fraction of a texel, and let each texel keep the answer from the line that
      //passed CLOSEST to it. `subLines` is that oversampling; the residual offset is
      //1/(2*subLines) of a texel, and the cost is linear in it.
      var S = Math.max(1, P.subLines | 0);
      //And the samples ALONG a line are a whole texel apart, which is coarse where it matters
      //most: the skyline angle is atan(dh/d), so a near occluder swings it hardest, and the
      //nearest sample the sweep can see is one step out. Stepping the line in 1/subSteps of a
      //texel refines exactly that near field. (This is the bigger of the two errors — the
      //old marcher, for all its ridge-skipping, at least started its first hop close in.)
      var M = Math.max(1, P.subSteps | 0);

      var TWO_PI = Math.PI * 2;
      var horizon = new Float32Array(w * h * kCount);
      var maxLine = (w + h + 2) * M + 2;
      var hs = new Float64Array(maxLine), out = new Float64Array(maxLine);
      var xs = new Int32Array(maxLine), ys = new Int32Array(maxLine);
      var err = new Float64Array(maxLine);
      var best = new Float64Array(w * h);        //per-azimuth: how close the winning line came

      for(var ki = 0; ki < kCount; ki++){
        var k = kFrom + ki;                    //global bin index: the ANGLE is always k·2π/K
        var A = k * (TWO_PI / K);
        var dx = Math.sin(A);          //East  → +x
        var dy = Math.cos(A);          //North → +y
        best.fill(Infinity);

        //Walk the DOMINANT axis one texel at a time and let the other drift. Stepping the
        //dominant axis by exactly one keeps the samples one-per-column (or row), so a line
        //never skips a column of the grid — which is what makes the sweep exact along the ray.
        var alongX = Math.abs(dx) >= Math.abs(dy);
        var uMax   = alongX ? w : h;                       //steps along the dominant axis
        var vMax   = alongX ? h : w;
        var slope  = alongX ? dy / Math.abs(dx) : dx / Math.abs(dy);   //drift per step
        var uDir   = (alongX ? dx : dy) >= 0 ? 1 : -1;     //which way we look
        var du     = 1 / M;                                //dominant-axis step, in texels
        var ds     = Math.sqrt(1 + slope * slope) * sp * du;   //world metres between samples
        var drift  = Math.abs(slope) * (uMax - 1);
        var nSteps = Math.ceil(uMax * M);

        //Seed lines every 1/S of a texel, extended past both edges by the total drift so
        //every line that clips the grid at all gets swept.
        var v0Lo = Math.floor(-drift) - 1, v0Hi = Math.ceil(vMax + drift) + 1;
        var steps = Math.ceil((v0Hi - v0Lo) * S);
        for(var li = 0; li <= steps; li++){
          var v0 = v0Lo + li / S;
          var n = 0;
          for(var s = 0; s < nSteps; s++){
            //s counts steps in the LOOK direction; uf is the actual grid coordinate.
            var uf = (uDir > 0) ? s * du : (uMax - 1 - s * du);
            var vf = v0 + s * du * slope;
            if(uf < 0 || uf > uMax - 1 || vf < 0 || vf > vMax - 1){ if(n > 0) break; else continue; }
            var gx = alongX ? uf : vf, gy = alongX ? vf : uf;
            hs[n] = _sampleH(grid, w, h, gx, gy) * vs;
            //Claim the nearest texel, and record how far off it we landed — in BOTH axes now
            //that the along-step is fractional too. Closest sample wins the texel.
            var ur = Math.round(uf), vr = Math.round(vf);
            xs[n] = alongX ? ur : vr;
            ys[n] = alongX ? vr : ur;
            var eu = uf - ur, ev = vf - vr;
            err[n] = eu * eu + ev * ev;
            n++;
          }
          if(n === 0) continue;
          _sweepLine(hs, n, ds, out);
          for(var j = 0; j < n; j++){
            var tx2 = xs[j], ty2 = ys[j];
            if(tx2 < 0 || tx2 >= w || ty2 < 0 || ty2 >= h) continue;
            var ti = ty2 * w + tx2;
            if(err[j] >= best[ti]) continue;     //a closer sample already answered for this texel
            best[ti] = err[j];
            horizon[ti * kCount + ki] = out[j];  //LOCAL slot: the output holds kCount bins
          }
        }
        if(onProgress) onProgress((ki + 1) / kCount, 'horizon');
      }
      return { horizon: horizon, K: K, kFrom: kFrom, kCount: kCount, w: w, h: h };
    }
  };
})();
