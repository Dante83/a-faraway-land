//Erode — a thermal-erosion (talus / rest-angle) brush.
//
//Material on a slope steeper than the talus angle is unstable and slumps downhill until the
//slope reaches the rest angle. One brush stamp applies one relaxation step of that.
//
//prepare() does the work ONCE per dab, on a private grid over the brush (the shape smooth.js
//uses), and value() only bilinear-samples the result:
//  1. Grid the pre-stroke snapshot over the brush (+ a sampling-distance margin), each cell
//     box-averaged (no aliasing against a nearest snapshot), then one
//     light 3×3 blur — so a coarse/nearest snapshot can't print its cells into the slope.
//  2. The sampling distance st = 12 % of the radius, floored at a texel: the feature scale, so
//     the kernel sees the real grade.
//  3. MASS-CONSERVING transfer between node pairs `st` apart (8 directions): the higher node
//     passes material to the lower in proportion to the pair's slope excess over the talus,
//     through a SOFT threshold (softplus) — tops slump, feet fill, sub-talus slopes stay put.
//  4. One 3×3 blur of that field, so the result is smooth at the grid scale.
//value() = current − field (B-spline sampled) × strength; the brush weight is applied inside
//each transfer, so slumped material lands inside the brush. Shift = deposit only.
//
//It used to evaluate that per TEXEL against 4 cardinal samples: `current` from the real tile,
//neighbours from a (often nearest-sampled, coarse) snapshot, a hard talus cut and a hard
//min-neighbour floor. Every one of those is a discontinuity, and together they printed little
//ledges along the contours (the grey splotches — the slope-masked rock outlining each lip).
//Measured on a smooth hill: 1,273 ledge texels from an r=40 brush, 33,056 from r=150.
//
//The result depends only on the snapshot, never on `current`, so the delta it journals is the
//same whether or not the LOD-0 tile was streamed (see BrushEngine._applyHeightStroke).
//
//Contract reminders (see BrushEngine.js + registry.js):
//  * value() must return an ABSOLUTE normalized height in [0,1]; engine clamps.
//  * All reads via ctx.stroke.snapshot (prepare) — NEVER live tiles.

ALand.runtime.tools = ALand.runtime.tools || {};
(function(){
  var MAX_DIM = 96;   //cap the grid so a huge brush can't explode the cost

  function blur3(src, dst, n){
    for(var z = 0; z < n; z++){
      var z0 = z > 0 ? z - 1 : 0, z1 = z < n - 1 ? z + 1 : n - 1;
      for(var x = 0; x < n; x++){
        var x0 = x > 0 ? x - 1 : 0, x1 = x < n - 1 ? x + 1 : n - 1;
        dst[z * n + x] = (src[z0 * n + x0] + src[z0 * n + x] + src[z0 * n + x1] +
                          src[z  * n + x0] + src[z  * n + x] + src[z  * n + x1] +
                          src[z1 * n + x0] + src[z1 * n + x] + src[z1 * n + x1]) / 9;
      }
    }
  }

  //Cubic B-SPLINE sample of an n×n grid at float cell coords: C2 (continuous curvature). The
  //grid is coarse (nodes one sampling distance apart, ~14-18 m), and Catmull-Rom — only C1 —
  //jumps in curvature at every node line: on a slump metres deep those jumps shaded as faint
  //parallel lines every node. A B-spline approximates rather than interpolates, which is fine
  //for a change-field (it just softens it a touch).
  function bs(p0, p1, p2, p3, t){
    var t2 = t * t, t3 = t2 * t;
    return ((1 - t) * (1 - t) * (1 - t) * p0 + (3 * t3 - 6 * t2 + 4) * p1 +
            (-3 * t3 + 3 * t2 + 3 * t + 1) * p2 + t3 * p3) / 6;
  }
  function catmullRom(M, n, fx, fz){
    var x1 = Math.floor(fx), z1 = Math.floor(fz);
    if(x1 > n - 2) x1 = n - 2; if(z1 > n - 2) z1 = n - 2;
    var tx = fx - x1, tz = fz - z1, rows = [];
    for(var j = -1; j <= 2; j++){
      var zz = z1 + j; if(zz < 0) zz = 0; else if(zz > n - 1) zz = n - 1;
      var r = zz * n, xa = x1 - 1 < 0 ? 0 : x1 - 1, xd = x1 + 2 > n - 1 ? n - 1 : x1 + 2;
      rows.push(bs(M[r + xa], M[r + x1], M[r + x1 + 1], M[r + xd], tx));
    }
    return bs(rows[0], rows[1], rows[2], rows[3], tz);
  }

  ALand.runtime.tools.registry.register({
    id: 'erode',
    label: 'Erode',
    //prepare() reads stroke.snapshot → the BrushEngine must build one.
    needsSnapshot: true,

    //talusM   — drop IN METRES over the sampling distance below which nothing moves: the
    //           rest angle. A material property, so NOT scaled by the amplitude slider nor
    //           by the storage envelope (converted via encSpan at use).
    //sediment — fraction of the excess slope that slumps per application [0..1].
    params: { talusM: 0.5, sediment: 0.5 },

    prepare: function(stroke){
      var snap = stroke.snapshot, R = stroke.radius;
      var st = Math.max(snap.worldPerPixel, R * 0.12);          //sampling distance (m)
      //Grid: nodes ONE SAMPLING DISTANCE apart (so neighbour transfers below are between
      //DIRECT neighbours), over the brush plus one `st` of margin so the rim's neighbours are
      //real terrain. ⚠ Not finer with partners k cells away: that splits the grid into k
      //sub-lattices that never exchange material, and on a long mountainside they drift apart
      //into parallel bands (Dante, happy-world 2026-10-06).
      var span = 2 * (R + st);
      var g = Math.max(snap.worldPerPixel, st);
      var n = Math.ceil(span / g) + 1;
      if(n > MAX_DIM){ n = MAX_DIM; g = span / (n - 1); }
      if(n < 3) n = 3;
      var ox = stroke.worldX - R - st, oz = stroke.worldZ - R - st;

      var H = new Float32Array(n * n), T = new Float32Array(n * n);
      //Box-average each cell from sub×sub snapshot reads. Point-sampling a (nearest, 1-texel)
      //snapshot at a non-multiple spacing ALIASES — it beat into a fine hatch at close range.
      var sub = Math.max(1, Math.min(16, Math.ceil(g / snap.worldPerPixel)));
      for(var gz = 0; gz < n; gz++){
        for(var gx = 0; gx < n; gx++){
          var acc = 0;
          for(var sz = 0; sz < sub; sz++){
            var wz = oz + gz * g + ((sz + 0.5) / sub - 0.5) * g;
            for(var sx = 0; sx < sub; sx++) acc += snap.sample(ox + gx * g + ((sx + 0.5) / sub - 0.5) * g, wz);
          }
          T[gz * n + gx] = acc / (sub * sub);
        }
      }
      blur3(T, H, n);

      var p = stroke.params || {};
      var talusM = (typeof p.talusM === 'number') ? p.talusM : 0.5;
      var sediment = (typeof p.sediment === 'number') ? p.sediment : 0.5;
      var talusSlope = (talusM / (stroke.encSpan || 1)) / st;      //stored units per metre
      var soft = Math.max(talusSlope * 0.25, 1e-9);                //softplus width
      var k = Math.max(1, Math.round(st / g));                     //sampling distance in cells
      //MASS-CONSERVING slump. For every node pair `k` cells apart (4 axis + 4 diagonal), the
      //higher node passes material to the lower one in proportion to how far that pair's slope
      //exceeds the rest angle. Each transfer leaves one node and lands on the other, so tops
      //slump and the material piles up at the foot — what talus does — and a uniform slope
      //below the rest angle doesn't move at all. (The old kernel only ever LOWERED, by slope:
      //on a long hillside that digs the whole slope down for ever.)
      //Weights: each node has 8 partners and one transfer moves ≤ W·drop, so with W = 1/16
      //a node can give at most half its largest drop per dab — never past level (stable).
      //The BRUSH WEIGHT goes INSIDE each transfer (× both ends' weight), not on the result: fading
      //the result instead let a top at the brush centre lose at full weight while its foot near
      //the rim gained at a fraction (or nothing, outside the radius) — the slumped material just
      //vanished (−93 % net at r=150). This way material only moves between points the brush
      //covers, and value() applies the field unfaded.
      var BW = new Float32Array(n * n), R2 = R * R, T0 = ALand.runtime.tools;
      for(var bz = 0; bz < n; bz++){
        for(var bx = 0; bx < n; bx++){
          var ddx0 = ox + bx * g - stroke.worldX, ddz0 = oz + bz * g - stroke.worldZ;
          var bw = T0.tipWeight(stroke, ddx0, ddz0, ddx0 * ddx0 + ddz0 * ddz0, R2);
          if(bw > 0 && stroke.selection) bw *= T0.SelectionMask.weightAt(stroke.selection, ox + bx * g, oz + bz * g);
          BW[bz * n + bx] = bw > 0 ? bw : 0;
        }
      }
      for(var c = 0; c < n * n; c++) T[c] = 0;
      var W = 1 / 16, PAIRS = [[k, 0], [0, k], [k, k], [k, -k]];
      for(var q = 0; q < PAIRS.length; q++){
        var ddx = PAIRS[q][0], ddz = PAIRS[q][1], dist = Math.sqrt(ddx * ddx + ddz * ddz) * g;
        for(var z = 0; z < n; z++){
          var z2 = z + ddz; if(z2 < 0 || z2 > n - 1) continue;
          for(var x = 0; x < n; x++){
            var x2 = x + ddx; if(x2 < 0 || x2 > n - 1) continue;
            var a = z * n + x, b = z2 * n + x2, wab = BW[a] * BW[b];
            if(wab <= 0) continue;
            var drop = H[a] - H[b];
            var sl = Math.abs(drop) / dist;
            if(sl <= 0) continue;
            var ex = sl - talusSlope;
            //softplus: 0 well below the rest angle, the excess well above, smooth between.
            var e = ex > 20 * soft ? ex : soft * Math.log(1 + Math.exp(ex / soft));
            var f = e / sl; if(f > 1) f = 1;              //fraction of this pair's drop that moves
            var t = W * sediment * 2 * f * drop * wab;   //sediment 0.5 → the full W. wab, not its sqrt:
            //sqrt has an infinite slope where the weight reaches 0, a crease at every dab rim.
            T[a] += t; T[b] -= t;                         //T = how much each node LOSES
          }
        }
      }
      var M = new Float32Array(n * n);
      blur3(T, M, n);

      stroke.erodeGrid = M; stroke.erodeN = n; stroke.erodeStep = g;
      stroke.erodeOX = ox; stroke.erodeOZ = oz;
    },

    value: function(ctx){
      var s = ctx.stroke, M = s.erodeGrid, n = s.erodeN, g = s.erodeStep;
      var fx = (ctx.worldX - s.erodeOX) / g, fz = (ctx.worldZ - s.erodeOZ) / g;
      if(fx < 0) fx = 0; else if(fx > n - 1) fx = n - 1;
      if(fz < 0) fz = 0; else if(fz > n - 1) fz = n - 1;
      var loss = catmullRom(M, n, fx, fz);       //(B-spline) > 0 where it slumps away, < 0 where it piles up
      //Shift (sign −1) = DEPOSIT only: the pile-up at the feet without the slumping above.
      if(ctx.sign < 0) loss = loss < 0 ? loss : 0;
      return ctx.current - loss * ctx.strength;   //brush weight is already inside the transfers
    }
  });
})();
