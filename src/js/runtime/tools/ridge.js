//Ridge — a NEIGHBOURHOOD tool that sharpens ridgelines and creases.
//
//Intent: the opposite of Smooth. Where Smooth eases each pixel toward its
//neighbours, Ridge accentuates the medium-scale crests and gullies under the
//brush — peaks get peakier, valleys deeper, crease lines crisper.
//
//Algorithm — a DIFFERENCE OF BLURS (band-pass), done once per dab in prepare():
//  grid the snapshot over the brush (+ the wide scale as margin), each cell box-averaged;
//  narrow = blur(grid) at ~0.10·radius   (keeps medium ridge structure)
//  wide   = blur(grid) at ~0.32·radius   (removes it)
//  ridge  = narrow − wide                (the crest/gully signal)
//  ridge ×= slope brake → 0 as the local slope nears ~50° (see prepare: stops the ringing)
//  value  = current + sign · ridge(Catmull-Rom) · sharpness · strength · falloff · saturation,
//           capped. Saturation → 0 as the crest nears one wide-scale of relief (see prepare).
//
//⚠ WHY REAL BLURS (2026-10-06). It used to take each mean from FOUR points in a "+" at the
//two radii. A 4-point cross is a terrible low-pass: it passes (and aliases) detail far finer
//than its radius, so the "band-pass" still amplified lattice-scale wiggles. Ridge is a
//sharpener, and every dab sharpened what the last one had — across a drag those wiggles grew
//exponentially into a ripple field that the coarse tiles hid and LOD 0 revealed on approach
//(Dante: raise → ridge a lot → smooth → ripples). Measured: |Laplacian| at LOD 0 ≈ 13–53 m
//and a 72 m hill driven into the 1000 m ceiling. A box blur repeated three times is ~Gaussian,
//so detail finer than the narrow scale is genuinely attenuated and can't feed back.
//
//KERNEL CONTRACT REMINDERS (see registry.js / BrushEngine.js):
//  - value(ctx) returns an ABSOLUTE normalized height in [0,1]; engine clamps.
//  - Neighbour reads come from ctx.stroke.snapshot.sample(), NOT live tiles.
//  - prepare(stroke) caches stroke-global values; value() must stay cheap.
//  - ctx.sign is +1 normally, -1 when user holds Shift (inverts ridge → soften crease).
//  - Multiply effect by ctx.falloff and ctx.strength.

ALand.runtime.tools = ALand.runtime.tools || {};
(function(){
  var MAX_DIM = 128;

  //In-place-safe separable box blur of radius r (cells), edge-clamped; `passes` times.
  function boxBlur(src, n, r, passes){
    var a = src.slice(), b = new Float32Array(n * n);
    if(r < 1) return a;
    var inv = 1 / (2 * r + 1);
    for(var p = 0; p < passes; p++){
      for(var z = 0; z < n; z++){                       //horizontal: a → b
        var row = z * n, acc = 0, k;
        for(k = -r; k <= r; k++) acc += a[row + (k < 0 ? 0 : (k > n - 1 ? n - 1 : k))];
        for(var x = 0; x < n; x++){
          b[row + x] = acc * inv;
          var out = x - r, inn = x + r + 1;
          acc += a[row + (inn > n - 1 ? n - 1 : inn)] - a[row + (out < 0 ? 0 : out)];
        }
      }
      for(var x2 = 0; x2 < n; x2++){                    //vertical: b → a
        var acc2 = 0, k2;
        for(k2 = -r; k2 <= r; k2++) acc2 += b[(k2 < 0 ? 0 : (k2 > n - 1 ? n - 1 : k2)) * n + x2];
        for(var z2 = 0; z2 < n; z2++){
          a[z2 * n + x2] = acc2 * inv;
          var o2 = z2 - r, i2 = z2 + r + 1;
          acc2 += b[(i2 > n - 1 ? n - 1 : i2) * n + x2] - b[(o2 < 0 ? 0 : o2) * n + x2];
        }
      }
    }
    return a;
  }
  //Catmull-Rom (C1) sample of an n×n grid at float cell coords.
  function cr(p0, p1, p2, p3, t){
    return p1 + 0.5 * t * (p2 - p0 + t * (2 * p0 - 5 * p1 + 4 * p2 - p3 + t * (3 * (p1 - p2) + p3 - p0)));
  }
  function sampleCR(M, n, fx, fz){
    if(fx < 0) fx = 0; else if(fx > n - 1) fx = n - 1;
    if(fz < 0) fz = 0; else if(fz > n - 1) fz = n - 1;
    var x1 = Math.floor(fx), z1 = Math.floor(fz);
    if(x1 > n - 2) x1 = n - 2; if(z1 > n - 2) z1 = n - 2;
    var tx = fx - x1, tz = fz - z1, rows = [];
    for(var j = -1; j <= 2; j++){
      var zz = z1 + j; if(zz < 0) zz = 0; else if(zz > n - 1) zz = n - 1;
      var r = zz * n, xa = x1 - 1 < 0 ? 0 : x1 - 1, xd = x1 + 2 > n - 1 ? n - 1 : x1 + 2;
      rows.push(cr(M[r + xa], M[r + x1], M[r + x1 + 1], M[r + xd], tx));
    }
    return cr(rows[0], rows[1], rows[2], rows[3], tz);
  }

  ALand.runtime.tools.registry.register({
    id: 'ridge',
    label: 'Ridge',
    //Neighbour reads come from stroke.snapshot → the BrushEngine must build one.
    needsSnapshot: true,
    params: { sharpness: 0.7 },

    //Two scales (world units) define the band-pass, floored at a texel so a tiny brush still
    //has a valid one; otherwise they scale with the brush, so Ridge sharpens at the FEATURE
    //scale you're painting at.
    prepare: function(stroke){
      var snap = stroke.snapshot, R = stroke.radius, wpp = snap.worldPerPixel;
      var sn = Math.max(wpp, R * 0.10), sw = Math.max(wpp * 2, R * 0.32);
      var span = 2 * (R + sw);
      var g = Math.max(wpp, sn / 4);
      var n = Math.ceil(span / g) + 1;
      if(n > MAX_DIM){ n = MAX_DIM; g = span / (n - 1); }
      var ox = stroke.worldX - R - sw, oz = stroke.worldZ - R - sw;
      var sub = Math.max(1, Math.min(4, Math.ceil(g / wpp)));
      var H = new Float32Array(n * n);
      for(var gz = 0; gz < n; gz++){
        for(var gx = 0; gx < n; gx++){
          var acc = 0;
          for(var sz = 0; sz < sub; sz++){
            var wz = oz + gz * g + ((sz + 0.5) / sub - 0.5) * g;
            for(var sx = 0; sx < sub; sx++) acc += snap.sample(ox + gx * g + ((sx + 0.5) / sub - 0.5) * g, wz);
          }
          H[gz * n + gx] = acc / (sub * sub);
        }
      }
      //Three box passes ≈ Gaussian; a box of radius r three times has σ ≈ r, so r = scale.
      var narrow = boxBlur(H, n, Math.max(1, Math.round(sn / g)), 3);
      var wide = boxBlur(H, n, Math.max(1, Math.round(sw / g)), 3);
      //SLOPE BRAKE, per node. Sharpening is a feedback loop: a sharpened crest digs a gully
      //beside it, the next dab sharpens the gully's far bank into a new crest, and a drag rings
      //outward into a field of parallel ridges with near-vertical walls — the "ripples" (seen
      //at LOD 0: curvature ±15 m per texel, walls alternating every 20-30 m). Real crests stop
      //where rock can't stand any steeper, so sharpening fades out as the local slope (of the
      //narrow-scale surface) approaches SLOPE_MAX and is zero beyond it.
      var vs = stroke.encSpan || 1, SLOPE_MAX = 1.2;   //~50°
      var brake = new Float32Array(n * n);
      for(var bz = 0; bz < n; bz++){
        var za = bz > 0 ? bz - 1 : 0, zb = bz < n - 1 ? bz + 1 : n - 1;
        for(var bx = 0; bx < n; bx++){
          var xa = bx > 0 ? bx - 1 : 0, xb = bx < n - 1 ? bx + 1 : n - 1;
          var gxs = (H[bz * n + xb] - H[bz * n + xa]) * vs / ((xb - xa) * g);
          var gzs = (H[zb * n + bx] - H[za * n + bx]) * vs / ((zb - za) * g);
          var t = 1 - Math.sqrt(gxs * gxs + gzs * gzs) / SLOPE_MAX;
          brake[bz * n + bx] = t > 0 ? t * t : 0;
        }
      }
      var brakeS = boxBlur(brake, n, Math.max(1, Math.round(sn / g / 2)), 2);   //no hard brake edges
      for(var i = 0; i < n * n; i++) narrow[i] = (narrow[i] - wide[i]) * brakeS[i];
      stroke.ridgeGrid = narrow; stroke.ridgeN = n; stroke.ridgeStep = g;
      //SATURATION: a crest stops growing once it stands ~one wide-scale above its surroundings
      //(a 45° flank). Sharpening is exponential under repetition — each dab sharpens what the
      //last one did — so without a fixed point a long drag drives any ridge into the encoding
      //ceiling. With it, repeated dabs converge on a crisp ridge instead of running away.
      stroke.ridgeMax = sw / (stroke.encSpan || 1);
      stroke.ridgeOX = ox; stroke.ridgeOZ = oz;
    },

    value: function(ctx){
      var s = ctx.stroke;
      var ridge = sampleCR(s.ridgeGrid, s.ridgeN, (ctx.worldX - s.ridgeOX) / s.ridgeStep, (ctx.worldZ - s.ridgeOZ) / s.ridgeStep);
      //`ridge` comes from snapshot samples, so it is ALREADY in stored units. The cap is one
      //dab's amplitude — the runaway belt.
      var sat = 1 - Math.abs(ridge) / s.ridgeMax;
      if(sat < 0) sat = 0;
      //Shift (soften) needs no brake: it shrinks the signal it reads.
      var delta = ctx.sign * ridge * ctx.params.sharpness * ctx.strength * ctx.falloff * (ctx.sign > 0 ? sat : 1);
      var cap = ctx.amplitude;
      if(delta >  cap) delta =  cap;
      else if(delta < -cap) delta = -cap;
      return ctx.current + delta;
    }
  });
})();
