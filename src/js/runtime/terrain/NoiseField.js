//NoiseField — CPU-authoritative procedural terrain archetype generator.
//
//Generates whole-world (or region-scoped) signed height-DELTA grids for the
//"Noise layer" feature: ten stylized terrain archetypes (dunes, hills,
//mountains, mesas, canyons, karst, badlands, glacial, volcanic, terraces),
//each a pure per-texel function of WORLD position. Everything is evaluated in
//world space from the texel's GLOBAL grid index, so a grid generated in one
//pass is byte-identical to the same grid assembled from any chunk layout —
//that is the seam story, there is no stitching anywhere.
//
//ROLE. This module is the authoritative reference implementation: it runs in
//Node tests, in workers, and as the in-editor fallback when no WebGL renderer
//exists. NoiseGenGPU mirrors these shapers in GLSL as the fast path; bit
//parity between the two is NOT required because a generated grid is cached
//and becomes the SINGLE producer for every downstream consumer (replay,
//stream-in, LOD box-filter) — float drift between CPU and GPU can never show
//up as a seam, only as a whole-field regenerate.
//
//UNITS. Shapers compute a delta in METERS; generate() divides by vScale (the
//world's verticalRange span) so the stored grid is in normalized height like
//every other bake asset. Amplitude-like params are therefore world-stable:
//the same payload carves the same meters on any world.
//
//GRID CONVENTION (matches bake assets / LayerReplay._sampleGridArea): the
//grid is n×n over world spans worldX×worldZ with origin (0,0); texel (gx,gy)
//sits at the CELL CENTRE ((gx+0.5)·worldX/n, (gy+0.5)·worldZ/n).
//
//API:
//  NoiseField.VERSION                   current algorithm version (new layers)
//  NoiseField.TYPES                     ordered archetype ids
//  NoiseField.defaults(type)            fresh param object for the type
//  NoiseField.normalize(type, params)   defaults merged + clamped copy
//  NoiseField.generate(opts) → Float32Array
//    opts.type/seed/params  archetype spec (params normalized internally)
//    opts.version           algorithm version (payload.v); missing = 1, the
//                           shapers every pre-versioning layer was saved under
//    opts.n                 full grid resolution (texels per side)
//    opts.worldX/worldZ     world spans in world units
//    opts.vScale            vertical range span in meters (delta divisor)
//    opts.x0/y0/w/h         optional region of the global grid (default full)
//    opts.out               optional Float32Array(w*h) to fill
//    opts.onProgress        optional fn(fraction0to1), called per row batch
//
//VERSIONING. A live noise layer saves only its spec, never its grid, so ANY
//change to a shaper's output silently reshapes every saved world on reload.
//Output changes therefore go behind payload.v: VERSION is what new layers are
//born with, and older versions keep their exact old code path forever.
//  v1 — the original shapers.
//  v2 — volcanic calderas may dig below the plain (calderaDepth > 100% used
//       to flatten the floor at 0 instead of deepening it).
//  v3 — rotated-octave fbm + gradient-noise ridged; octaves fill to the texel;
//       honest % sliders (mesas plateau/cliff, canyon width = map fractions);
//       honest heights (terraces relief, volcanic/strato rim = amplitude);
//       dune slip faces at the angle of repose; caldera radius ∝ cone; glacial
//       floor basins. Each shaper's comment names its v3 change.
//
//  NoiseField.fieldId(payload, vScale)  stable content hash of everything that
//                                       changes the output — the cache key.

ALand.runtime = ALand.runtime || {};
ALand.runtime.terrain = ALand.runtime.terrain || {};

(function(){

  //---------------------------------------------------------------------------
  //Noise primitives. hash2 is the same multiply-xor-shift mix as the Noise
  //brush (tools/noise.js) so the whole codebase shares one lattice hash idiom.
  //---------------------------------------------------------------------------

  function hash2(ix, iz, seed){
    var h = (Math.imul(ix, 73856093) ^ Math.imul(iz, 19349663) ^ Math.imul(seed, 83492791)) >>> 0;
    h = (h ^ (h >>> 16)) >>> 0;
    h = Math.imul(h, 0x45d9f3b) >>> 0;
    h = (h ^ (h >>> 16)) >>> 0;
    return h / 0xFFFFFFFF;
  }

  function fade(t){ return t * t * (3 - 2 * t); }

  function smoothstep01(a, b, x){
    var t = (x - a) / (b - a);
    if(t < 0) t = 0; else if(t > 1) t = 1;
    return t * t * (3 - 2 * t);
  }

  function clamp01(x){ return x < 0 ? 0 : (x > 1 ? 1 : x); }

  //Single-octave 2-D value noise at world-space fractional coords → [0,1].
  function vnoise(x, z, seed){
    var ix0 = Math.floor(x), iz0 = Math.floor(z);
    var ux = fade(x - ix0), uz = fade(z - iz0);
    var v00 = hash2(ix0, iz0, seed),     v10 = hash2(ix0 + 1, iz0, seed);
    var v01 = hash2(ix0, iz0 + 1, seed), v11 = hash2(ix0 + 1, iz0 + 1, seed);
    var vz0 = v00 + ux * (v10 - v00);
    var vz1 = v01 + ux * (v11 - v01);
    return vz0 + uz * (vz1 - vz0);
  }

  //Fractal Brownian motion → [0,1] (normalized by the geometric amplitude sum).
  //v1/v2: every octave on the same axis-aligned lattice.
  function fbm1(x, z, seed, octaves, persistence){
    var value = 0, amp = 1, freq = 1, norm = 0;
    for(var o = 0; o < octaves; o++){
      value += vnoise(x * freq, z * freq, seed + o * 127) * amp;
      norm += amp;
      freq *= 2;
      amp *= persistence;
    }
    return value / norm;
  }

  //Ridged multifractal → [0,1]. Classic |n|-fold with the previous octave's
  //signal gating the next octave's weight, so detail concentrates on ridges.
  //v1/v2: value noise, axis-aligned octaves.
  function ridged1(x, z, seed, octaves, sharpness){
    var sum = 0, amp = 0.5, freq = 1, norm = 0, weight = 1;
    for(var o = 0; o < octaves; o++){
      var n = vnoise(x * freq, z * freq, seed + o * 197) * 2 - 1;
      var r = 1 - (n < 0 ? -n : n);
      r = Math.pow(r < 0 ? 0 : r, sharpness) * weight;
      weight = clamp01(r * 2);
      sum += r * amp;
      norm += amp;
      freq *= 2;
      amp *= 0.5;
    }
    return sum / norm;
  }

  //v3 primitives. Every octave's lattice is ROTATED against the last (a 3-4-5
  //rotation, 36.87°, exact in float) — stacked axis-aligned octaves pile their
  //grid bias up into visibly N/S/E/W-aligned blobs. Ridged uses GRADIENT noise:
  //its ridges are the zero crossings, and value noise's are blobby and lattice-
  //shaped where gradient noise's run as clean sinuous lines.
  var RC = 0.8, RS = 0.6;

  function fbm3(x, z, seed, octaves, persistence){
    var value = 0, amp = 1, norm = 0;
    for(var o = 0; o < octaves; o++){
      value += vnoise(x, z, seed + o * 127) * amp;
      norm += amp;
      var nx = (x * RC - z * RS) * 2;
      z = (x * RS + z * RC) * 2; x = nx;
      amp *= persistence;
    }
    return value / norm;
  }

  function fade5(t){ return t * t * t * (t * (t * 6 - 15) + 10); }

  //Single-octave 2-D gradient (Perlin) noise → ≈[-1,1]. Gradient direction
  //per lattice point from the shared hash; the √2 brings the analytic ±√½ peak
  //of unit-gradient Perlin up to ±1.
  function gnoise(x, z, seed){
    var ix0 = Math.floor(x), iz0 = Math.floor(z);
    var fx = x - ix0, fz = z - iz0;
    var a00 = hash2(ix0, iz0, seed) * 6.283185307179586;
    var a10 = hash2(ix0 + 1, iz0, seed) * 6.283185307179586;
    var a01 = hash2(ix0, iz0 + 1, seed) * 6.283185307179586;
    var a11 = hash2(ix0 + 1, iz0 + 1, seed) * 6.283185307179586;
    var g00 = Math.cos(a00) * fx + Math.sin(a00) * fz;
    var g10 = Math.cos(a10) * (fx - 1) + Math.sin(a10) * fz;
    var g01 = Math.cos(a01) * fx + Math.sin(a01) * (fz - 1);
    var g11 = Math.cos(a11) * (fx - 1) + Math.sin(a11) * (fz - 1);
    var ux = fade5(fx), uz = fade5(fz);
    var v0 = g00 + ux * (g10 - g00), v1 = g01 + ux * (g11 - g01);
    return (v0 + uz * (v1 - v0)) * 1.4142135623730951;
  }

  function ridged3(x, z, seed, octaves, sharpness){
    var sum = 0, amp = 0.5, norm = 0, weight = 1;
    for(var o = 0; o < octaves; o++){
      var n = gnoise(x, z, seed + o * 197);
      var r = 1 - (n < 0 ? -n : n);
      r = Math.pow(r < 0 ? 0 : r, sharpness) * weight;
      weight = clamp01(r * 2);
      sum += r * amp;
      norm += amp;
      var nx = (x * RC - z * RS) * 2;
      z = (x * RS + z * RC) * 2; x = nx;
      amp *= 0.5;
    }
    return sum / norm;
  }

  //The fbm/ridged every shaper calls — bound per generate() to the layer's
  //version (generate is synchronous, so no two versions ever interleave).
  var fbm = fbm1, ridged = ridged1;

  //Octaves until the finest one's period reaches 2 texels (t = world units per
  //texel): more detail on big features, no sub-texel aliasing on small ones.
  function octFor(period, t, lo, hi){
    var n = Math.floor(Math.log(period / (2 * t)) / Math.LN2) + 1;
    return n < lo ? lo : (n > hi ? hi : n);
  }
  //0→1 fade as a feature's period grows from k to 2k texels (fades out
  //detail the grid can't hold instead of aliasing it into noise).
  function nyq(period, t, k){ return clamp01(period / (t * k) - 1); }

  //Quantile tables (v3) — the value below which fraction i/(len-1) of the
  //field lies, measured over many seeds by tests/test-noise-gen/
  //make-quantiles.js. They turn % sliders into honest areas.
  //Q_MESA: warpedFbm(5 oct, warp 0.35) under fbm3.
  //Q_CANYON: |F1| of the canyon shaper (meander-warped 4-oct fbm3·2−1).
  //@@TABLES@@
  var Q_MESA = [0.08544,0.23855,0.26723,0.28691,0.30266,0.31555,0.32691,0.33721,0.34676,0.35577,0.36419,0.37205,0.37965,0.38699,0.39404,0.40079,0.40749,0.41388,0.42026,0.42642,0.43257,0.43852,0.44444,0.45008,0.45569,0.46147,0.46712,0.47264,0.47826,0.48374,0.48902,0.49446,0.49981,0.5052,0.51065,0.51619,0.52171,0.52729,0.53282,0.53847,0.54404,0.54969,0.55561,0.56149,0.56743,0.57348,0.5798,0.58597,0.59234,0.59882,0.60574,0.61291,0.6201,0.62779,0.63579,0.64404,0.65293,0.66245,0.67264,0.68413,0.6975,0.71323,0.73299,0.76197,0.92141];
  var Q_CANYON = [0,0.00558,0.01121,0.0168,0.02243,0.0281,0.03375,0.03941,0.04515,0.05082,0.05646,0.06215,0.06775,0.07346,0.0792,0.08511,0.09094,0.09691,0.10258,0.10856,0.11463,0.12041,0.12638,0.13249,0.13856,0.14473,0.15083,0.157,0.1633,0.16974,0.17623,0.18276,0.18959,0.19624,0.20306,0.20997,0.21711,0.2242,0.23154,0.23897,0.24646,0.25418,0.2622,0.27021,0.27852,0.28714,0.29595,0.3049,0.31433,0.32406,0.33404,0.34466,0.35595,0.36738,0.37952,0.39232,0.40662,0.42238,0.43893,0.45796,0.48001,0.50618,0.54051,0.59032,0.87115];
  function quant(Q, f){
    var x = clamp01(f) * (Q.length - 1), i = Math.floor(x);
    if(i >= Q.length - 1) return Q[Q.length - 1];
    return Q[i] + (Q[i + 1] - Q[i]) * (x - i);
  }

  //Worley (cellular) noise over jittered cell feature points. Fills the shared
  //scratch (no per-texel allocation in a 16M-texel loop):
  //  f1/f2 : distance to nearest / second-nearest feature point (cell units)
  //  h1    : the nearest cell's own hash in [0,1) (per-feature selection/jitter)
  var _w = { f1: 0, f2: 0, h1: 0 };
  function worley(x, z, seed){
    var cx = Math.floor(x), cz = Math.floor(z);
    var f1 = 1e9, f2 = 1e9, h1 = 0;
    for(var dz = -1; dz <= 1; dz++){
      for(var dx = -1; dx <= 1; dx++){
        var ix = cx + dx, iz = cz + dz;
        var ha = hash2(ix, iz, seed);
        var hb = hash2(ix, iz, seed ^ 0x9e3779b9);
        var px = ix + 0.5 + (ha - 0.5) * 0.85;
        var pz = iz + 0.5 + (hb - 0.5) * 0.85;
        var ddx = x - px, ddz = z - pz;
        var d = Math.sqrt(ddx * ddx + ddz * ddz);
        if(d < f1){ f2 = f1; f1 = d; h1 = ha; }
        else if(d < f2){ f2 = d; }
      }
    }
    _w.f1 = f1; _w.f2 = f2; _w.h1 = h1;
    return _w;
  }

  //Domain-warped fbm → [0,1]. warp is in FEATURE-SCALE units (0..~1).
  function warpedFbm(x, z, seed, octaves, warp){
    if(warp > 0){
      x += (fbm(x * 0.5, z * 0.5, seed + 1013, 3, 0.5) * 2 - 1) * warp * 2;
      z += (fbm(x * 0.5, z * 0.5, seed + 2027, 3, 0.5) * 2 - 1) * warp * 2;
    }
    return fbm(x, z, seed, octaves, 0.5);
  }

  //Terrace quantizer: u in step units → quantized step count with a smooth
  //riser occupying the top `edge` fraction of each band (edge→0 = hard cliff).
  function terraceQ(u, edge){
    var b = Math.floor(u);
    return b + smoothstep01(1 - Math.max(1e-4, edge), 1, u - b);
  }

  //---------------------------------------------------------------------------
  //Archetype shapers. Each: (wx, wz, P, seed) → delta in METERS.
  //P is a normalized param object; every type shares P.scale (feature size in
  //world units) and P.amplitude (relief in meters). Sign conventions are per
  //type: builders (dunes/mesas/karst towers/volcanic) are mostly positive,
  //carvers (canyons/glacial) mostly negative, undulators (hills/terraces) are
  //centred — under the default 'add' blend that reads as raise/carve/undulate.
  //---------------------------------------------------------------------------

  var VERSION = 3;

  //v3 calibrations — [offset, scale] / [p1, p99] measured by
  //tests/test-noise-gen/make-quantiles.js so v3 spans what v1 did (mountains,
  //badlands) or what the slider says (terraces).
  //@@CALIB@@
  var MOUNT3 = [0.32525,1.04161], BAD3 = [0.08516,1.04949], TER3 = [0.22122,0.7779];

  var SHAPERS = {

    //Transverse dune field, Sahara-style cross-section: a long CONVEX windward
    //ramp rising to a sharp crest, a short straight slip face (angle of repose),
    //then an interdune FLAT — dunes are discrete bedforms on a floor, not a
    //sine field. Crests run sinuous (along-crest fbm warps the across-dune
    //coordinate), dune fields are patchy (low-freq mask opens sandy flats), and
    //small secondary ripples ride the windward slopes.
    //v3: the slip face sits at the ANGLE OF REPOSE (tan 34° ≈ 0.6745) for the
    //local dune height, instead of a fixed 10% of the period (47° at defaults,
    //74° for 40 m dunes); ripples fade out where the grid can't hold them.
    dunes: function(wx, wz, P, seed, W){
      var ca = Math.cos(P.orientation * Math.PI / 180);
      var sa = Math.sin(P.orientation * Math.PI / 180);
      var rx = (wx * ca + wz * sa) / P.scale;                    //across dunes
      var ry = (wz * ca - wx * sa) / P.scale;                    //along crests
      var u = rx + (fbm(rx * 0.35, ry * 0.35, seed + 7, 3, 0.5) * 2 - 1) * P.warp * 2.2;
      var t = u - Math.floor(u);
      var a = 0.45 + 0.35 * P.asymmetry;           //windward fraction of the period
      var s = 0.10;                                //slip-face fraction
      var fieldM = smoothstep01(0.32, 0.6, fbm(wx / (P.scale * 14), wz / (P.scale * 14), seed + 11, 3, 0.5));
      var hVar = 0.45 + 0.55 * fbm(wx / (P.scale * 4), wz / (P.scale * 4), seed + 19, 3, 0.5);
      var v3 = W.v >= 3;
      if(v3){
        s = fieldM * hVar * P.amplitude / (0.6745 * P.scale);
        if(s < 0.01) s = 0.01; else if(s > 1 - a) s = 1 - a;
      }
      var p;
      if(t < a) p = Math.pow(t / a, 1.7);                        //convex ramp → sharp crest
      else if(t < a + s) p = 1 - (t - a) / s;                    //straight slip face
      else p = 0;                                                //interdune flat
      var u2 = u * 5, t2 = u2 - Math.floor(u2);                  //secondary ripples
      var rip = (t2 < 0.7 ? Math.pow(t2 / 0.7, 1.5) : 1 - (t2 - 0.7) / 0.3) * 0.08;
      //v3: ripples ride the windward slope only (easing out just below the crest)
      //— on the slip face they steepened it ~5° past repose.
      if(v3) rip *= nyq(P.scale / 5, W.t, 4) * (t < a ? 1 - smoothstep01(a * 0.85, a, t) : 0);
      return p * (1 + rip) * fieldM * hVar * P.amplitude;
    },

    //Rolling hills: plain fbm re-centred to signed relief.
    //v3: the octave slider is a cap — octaves finer than 2 texels are dropped.
    hills: function(wx, wz, P, seed, W){
      var oct = W.v >= 3 ? Math.min(P.octaves, octFor(P.scale, W.t, 1, 8)) : P.octaves;
      return (fbm(wx / P.scale, wz / P.scale, seed, oct, P.persistence) * 2 - 1) * P.amplitude;
    },

    //Mountains: domain-warped ridged multifractal, lightly re-centred so
    //inter-range basins dip a little below the base surface.
    //v3: octaves fill down to the texel (a 4 km range kept 6 → 125 m finest
    //detail, so big ranges read smooth); MOUNT3 re-centres the gradient-noise
    //ridged field so its relief spans the same share of `amplitude` as v1.
    mountains: function(wx, wz, P, seed, W){
      var x = wx / P.scale, z = wz / P.scale;
      var v3 = W.v >= 3;
      if(P.warp > 0){
        x += (fbm(x * 0.4, z * 0.4, seed + 1013, 3, 0.5) * 2 - 1) * P.warp * 1.5;
        z += (fbm(x * 0.4, z * 0.4, seed + 2027, 3, 0.5) * 2 - 1) * P.warp * 1.5;
      }
      if(v3) return (ridged(x, z, seed, octFor(P.scale, W.t, 1, 12), P.sharpness) - MOUNT3[0]) * MOUNT3[1] * P.amplitude;
      return (ridged(x, z, seed, 6, P.sharpness) - 0.25) * P.amplitude;
    },

    //Mesas: a warped-fbm field thresholded into flat-topped plateaus with a
    //smoothstep cliff band, faint fbm roughness on the caprock only.
    //v3: Plateau area and Cliff width are true map fractions — the cliff band's
    //thresholds come from the field's quantiles (derive()), where v1's
    //`0.75 − 0.5·plateau` put 35% at 14.5% and let a wide edge outrun the field.
    mesas: function(wx, wz, P, seed, W){
      var f = warpedFbm(wx / P.scale, wz / P.scale, seed, 5, 0.35);
      var m;
      if(W.v >= 3) m = smoothstep01(P._d[0], P._d[1], f);
      else {
        var th = 0.75 - 0.5 * P.plateau;
        m = smoothstep01(th, th + P.edge, f);
      }
      var rough = (fbm(wx / P.scale * 9, wz / P.scale * 9, seed + 71, 3, 0.5) * 2 - 1);
      return m * P.amplitude * (1 + rough * P.roughness * 0.2);
    },

    //Canyons: channels are the ZERO LEVEL-SETS of smooth signed fields — the
    //contours of a continuous function are closed curves, so a channel can
    //meander and loop but can NEVER dead-end (the old ridged-threshold version
    //carved isolated pockets — Dante's disconnected-indents bug). Two contour
    //families at different scales union into a network; walls terrace-quantize
    //into strata. Pure negative carve.
    //v3: Channel width = the share of the map inside a main channel (derive()
    //reads it off the |F1| quantiles); v1's width past ~30% carved most of the map.
    canyons: function(wx, wz, P, seed, W){
      var x = wx / P.scale, z = wz / P.scale;
      x += (fbm(x * 0.6, z * 0.6, seed + 1013, 3, 0.5) * 2 - 1) * 0.55;   //meander warp
      z += (fbm(x * 0.6, z * 0.6, seed + 2027, 3, 0.5) * 2 - 1) * 0.55;
      var w1 = W.v >= 3 ? P._d[0] : Math.max(0.02, P.width) * 0.5;   //channel half-width in field units
      var F1 = fbm(x, z, seed, 4, 0.5) * 2 - 1;
      var F2 = fbm(x * 2.3 + 17.1, z * 2.3 - 8.7, seed + 901, 4, 0.5) * 2 - 1;
      var c1 = 1 - Math.abs(F1) / w1;              //main canyons
      var c2 = 1 - Math.abs(F2) / (w1 * 0.55);     //narrower tributary family
      var c = Math.max(c1 > 0 ? c1 : 0, 0.55 * (c2 > 0 ? c2 : 0));
      var q = terraceQ(clamp01(c) * P.steps, 0.45) / P.steps;
      return -clamp01(q) * P.amplitude;
    },

    //Karst, Guilin-style fenglin: fat rounded tower domes (steep flanks,
    //weathered summits) rising from a flat plain, in CLUSTERED fields, with
    //doline sinkholes between. POINT-SCATTER accumulation, not nearest-cell
    //worley: every selected lattice point contributes its own dome, folded by
    //max — a dome ends at its own radius, so nothing can jump where the
    //nearest cell switches (the straight Voronoi-edge cliff bug volcanic had;
    //this shaper had it latently too). The sampling domain is warped up front
    //so tower footprints go lumpy instead of circular.
    karst: function(wx, wz, P, seed){
      var px = wx / P.scale, pz = wz / P.scale;
      px += (fbm(px * 1.7, pz * 1.7, seed + 1013, 3, 0.5) * 2 - 1) * 0.22;
      pz += (fbm(px * 1.7, pz * 1.7, seed + 2027, 3, 0.5) * 2 - 1) * 0.22;
      var cluster = smoothstep01(0.34, 0.62, fbm(px * 0.22, pz * 0.22, seed + 23, 3, 0.5));
      var cx = Math.floor(px), cz = Math.floor(pz);
      var tower = 0, dx, dz;
      for(dz = -1; dz <= 1; dz++){
        for(dx = -1; dx <= 1; dx++){
          var ix = cx + dx, iz = cz + dz;
          if(hash2(ix, iz, seed + 3) >= P.density) continue;   //selection hash ≠ position hash
          var ha = hash2(ix, iz, seed), hb = hash2(ix, iz, seed ^ 0x9e3779b9);
          var fx = ix + 0.5 + (ha - 0.5) * 0.85, fz = iz + 0.5 + (hb - 0.5) * 0.85;
          var ddx = px - fx, ddz = pz - fz;
          var r = 0.34 + 0.28 * hash2(ix, iz, seed + 7);       //per-tower footprint
          var t = 1 - Math.sqrt(ddx * ddx + ddz * ddz) / r;
          if(t <= 0) continue;
          //Dome: near-cliff base (t^~0.9 slope blows up at the foot), rounded top.
          var prof = Math.pow(fade(clamp01(t)), 0.45);
          var h = prof * (0.55 + 0.45 * hash2(ix, iz, seed + 9));
          if(h > tower) tower = h;
        }
      }
      //Doline sinkholes: same scatter idiom, inverted, on an offset finer lattice.
      var sx = px * 1.25 + 37.7, sz = pz * 1.25 - 11.3;
      var scx = Math.floor(sx), scz = Math.floor(sz);
      var sink = 0;
      for(dz = -1; dz <= 1; dz++){
        for(dx = -1; dx <= 1; dx++){
          var jx = scx + dx, jz = scz + dz;
          if(hash2(jx, jz, seed + 5503) >= 0.4) continue;
          var sa = hash2(jx, jz, seed + 5501), sb = hash2(jx, jz, (seed + 5501) ^ 0x9e3779b9);
          var gx = jx + 0.5 + (sa - 0.5) * 0.85, gz = jz + 0.5 + (sb - 0.5) * 0.85;
          var ex = sx - gx, ez = sz - gz;
          var st = 1 - Math.sqrt(ex * ex + ez * ez) / 0.38;
          if(st <= 0) continue;
          var sh = fade(clamp01(st));
          if(sh > sink) sink = sh;
        }
      }
      var plain = (fbm(px * 3.1, pz * 3.1, seed + 907, 3, 0.5) * 2 - 1) * 0.05;
      return (tower * cluster - sink * P.sinkDepth * 0.5 + plain) * P.amplitude;
    },

    //Badlands: ridged relief hard-quantized into strata whose band heights
    //jitter per band, with high-frequency ridged fluting streaking the walls.
    //The band jitter INTERPOLATES across the riser (same blend as the terrace
    //itself) — keying it on floor(u) alone jumped at every stratum line, a
    //miniature of the Voronoi-cliff bug (caught by check-continuity).
    //v3: texel-aware octaves; fluting fades out where it would alias.
    badlands: function(wx, wz, P, seed, W){
      var v3 = W.v >= 3;
      var r = ridged(wx / P.scale, wz / P.scale, seed, v3 ? octFor(P.scale, W.t, 1, 8) : 5, 2.0);
      if(v3) r = (r - BAD3[0]) * BAD3[1];
      var h = r * P.amplitude;                       //meters before quantize
      var u = h / P.step;
      var band = Math.floor(u);
      var rp = smoothstep01(1 - 0.12, 1, u - band);  //riser progress (terraceQ's blend)
      var q = (band + rp) * P.step;
      var j0 = hash2(band, 977, seed + 31) - 0.5;
      var j1 = hash2(band + 1, 977, seed + 31) - 0.5;
      q += (j0 + (j1 - j0) * rp) * P.step * 0.35;
      var fp = P.scale * 0.06;
      var flute = ridged(wx / fp, wz / fp, seed + 613, v3 ? octFor(fp, W.t, 1, 3) : 3, 1.5);
      return q + (flute - 0.5) * P.fluting * P.step * (v3 ? nyq(fp, W.t, 2) : 1);
    },

    //Glacial: HIGHLANDS with U-troughs cut through them — the old version carved
    //dips into flatness, which read as nothing (Dante). Rounded upland mass
    //(fbm interfluves) is pulled down toward a SHARED floor level (glacial base
    //level) along a connected trough network (the same closed-contour trick as
    //canyons, so troughs never dead-end). Cross-section is parabolic (true U),
    //min-capped into a flat trough floor; where the upland was high the walls
    //get tall — hanging-valley shoulders for free.
    //v3: the trough floor is no longer one dead-level plane (which every sea
    //level drowned at once): a slow field lifts and drops it into rock steps and
    //overdeepened basins — ribbon lakes — scaled by Floor basins.
    glacial: function(wx, wz, P, seed, W){
      var x = wx / P.scale, z = wz / P.scale;
      var upland = fbm(x * 1.6, z * 1.6, seed, 4, 0.5);
      var base = (upland - 0.35) * P.relief * 2.2 * P.amplitude;
      var F = fbm(x + 31.7, z - 12.3, seed + 409, 3, 0.5) * 2 - 1;
      var w = Math.max(0.02, P.width) * 0.45;
      var q = Math.abs(F) / w; if(q > 1) q = 1;
      var fQ = Math.min(0.9, P.floor);               //flat fraction of the half-width
      var carve = Math.min(1, (1 - q * q) / Math.max(0.1, 1 - fQ * fQ));
      var floorL = -P.amplitude;
      if(W.v >= 3) floorL += (fbm(x * 0.35 + 7.3, z * 0.35 - 4.1, seed + 733, 3, 0.5) * 2 - 1) * P.amplitude * 0.3 * P.basins;
      return base + (floorL - base) * carve;         //mix toward the trough floor
    },

    //Volcanic: POINT-SCATTER cones — every selected lattice point contributes its
    //own radial edifice (concave flanks via pow, per-cone height jitter, caldera
    //bite at the summit), folded by max so overlapping volcanoes merge like real
    //shield fields. The old nearest-cell version cut cones off along straight
    //Voronoi edges wherever a selected cell bordered an unselected one — the
    //sharp diagonal cliff in Dante's screenshot. A cone now ends at its OWN
    //radius (≤1.05 cells, within the 3×3 scan's safe reach), so no boundary of
    //the scan can ever show.
    //v2: a caldera deeper than its cone digs BELOW the plain. v1 folded every
    //contribution by max from 0, so a negative caldera never won and depths past
    //100% only flattened the floor at 0. Raising and digging now fold
    //separately (max of the positives + min of the negatives) — a plain max from
    //-inf would jump wherever a pit met a neighbour cone's ~0 rim.
    volcanic: function(wx, wz, P, seed, W){
      var pits = W.v >= 2, v3 = W.v >= 3;
      var px = wx / P.scale, pz = wz / P.scale;
      var cx = Math.floor(px), cz = Math.floor(pz);
      var coneR = Math.min(1.05, P.coneRadius);
      var shape = 0, pit = 0;
      for(var dz = -1; dz <= 1; dz++){
        for(var dx = -1; dx <= 1; dx++){
          var ix = cx + dx, iz = cz + dz;
          if(hash2(ix, iz, seed + 3) >= P.density) continue;
          var ha = hash2(ix, iz, seed), hb = hash2(ix, iz, seed ^ 0x9e3779b9);
          var fx = ix + 0.5 + (ha - 0.5) * 0.85, fz = iz + 0.5 + (hb - 0.5) * 0.85;
          var ddx = px - fx, ddz = pz - fz;
          var d = Math.sqrt(ddx * ddx + ddz * ddz);
          if(d >= coneR) continue;
          var hm = 0.55 + 0.45 * hash2(ix, iz, seed + 17);
          var cone, caldera;
          if(v3){
            //v3: caldera radius is a FRACTION OF THE CONE (it was cells of spacing,
            //so a small cone could be eaten whole), and the flank rises to the RIM
            //at full height — v1 bit the caldera out of the summit, so "Cone height
            //100 m" topped out at a ~65 m rim.
            var cr = P.calderaRadius * coneR;
            cone = Math.pow(clamp01((coneR - d) / (coneR - cr)), 1.8);
            caldera = (1 - smoothstep01(cr * 0.35, cr, d)) * P.calderaDepth;
          } else {
            cone = Math.pow(clamp01(1 - d / coneR), 1.8);   //concave flanks
            caldera = (1 - smoothstep01(P.calderaRadius * 0.35, P.calderaRadius, d)) * P.calderaDepth;
          }
          var v = (cone - caldera * cone) * hm;
          if(v > shape) shape = v;
          else if(pits && v < pit) pit = v;
        }
      }
      var plains = (fbm(px * 0.7, pz * 0.7, seed + 907, 4, 0.5) * 2 - 1) * 0.06;
      return (shape + pit + plains) * P.amplitude;
    },

    //Terraces: warped fbm quantized into steps with a soft riser band,
    //re-centred so the field undulates around the base surface.
    //v3: f is stretched to fill [0,1] (TER3 = its p1/p99), so Relief is the
    //real p1–p99 span — v1's 70 m gave 34 m.
    terraces: function(wx, wz, P, seed, W){
      var f = warpedFbm(wx / P.scale, wz / P.scale, seed, 5, 0.4);
      if(W.v >= 3) f = clamp01((f - TER3[0]) / (TER3[1] - TER3[0]));
      var h = f * P.amplitude;
      var q = terraceQ(h / P.step, P.edge) * P.step;
      return q - P.amplitude * 0.5;
    },

    //Stratovolcano: ONE great edifice (San Francisco Peaks style), PLACED by the
    //centre sliders — each strato layer builds a single mountain, so several
    //layers make a range. Unlike every other archetype this is a landmark, not
    //a texture: concave flanks (steep summit cone easing into long aprons via
    //pow 2.4), a crater bite with its own depth, radial ravine gullying that
    //peaks mid-flank (angular noise is constant along each ray — the eroded-
    //strato drainage look, with a slight spiral so ravines meander), a lumpy
    //warped base outline, and an optional field of small straight-flanked
    //satellite cinder cones hugging the edifice (≤2.2R). Needs the world span
    //(W) to resolve the fractional centre — the only shaper that does.
    strato: function(wx, wz, P, seed, W){
      var cx = (W ? W.x : 4096) * P.centerX;
      var cz = (W ? W.z : 4096) * P.centerZ;
      var R = P.scale;
      var ox = wx - cx, oz = wz - cz;
      var nx = ox / R, nz = oz / R;                  //pre-warp offsets, both axes
      ox += (fbm(nx * 1.9 + 5.1, nz * 1.9 - 2.7, seed + 1013, 3, 0.5) * 2 - 1) * R * 0.12;
      oz += (fbm(nx * 1.9 - 3.3, nz * 1.9 + 4.9, seed + 2027, 3, 0.5) * 2 - 1) * R * 0.12;
      var d = Math.sqrt(ox * ox + oz * oz);
      var h = 0;
      if(d < R){
        var t = 1 - d / R;
        var flank = Math.pow(t, 2.4);                //steep summit, gentle apron
        //v3: the flank reaches full height AT THE CRATER RIM (then a flat plate the
        //crater bites into) — v1's crater ate the summit, so 160 m peaked at ~119.
        if(W.v >= 3){ flank /= Math.pow(1 - P.crater, 2.4); if(flank > 1) flank = 1; }
        //Radial ravines: periodic (unit-circle domain) so no seam at ±π; the
        //t(1-t) envelope bites mid-flank and fades at summit and base.
        var ang = Math.atan2(oz, ox) + 0.35 * (d / R);
        var v = fbm(Math.cos(ang) * 2 + 11.3, Math.sin(ang) * 2 - 7.7, seed + 53, 3, 0.5) * 2 - 1;
        var ravine = Math.pow(1 - Math.abs(v), 3);
        flank -= ravine * t * (1 - t) * 4 * P.gullies * 0.22 * flank;
        var crR = P.crater * R;
        var crater = (1 - smoothstep01(crR * 0.35, crR, d)) * P.craterDepth;
        h = flank * (1 - crater);
        h *= 1 + (fbm(wx / (R * 0.12), wz / (R * 0.12), seed + 71, 3, 0.5) * 2 - 1) * 0.06;
      }
      //Satellite cinder cones: straight repose flanks (linear cone), scattered on
      //an R·0.35 lattice, gated to the field around the peak. Gates are per-POINT
      //(a cone exists or it doesn't), so the field stays continuous.
      var ss = R * 0.35;
      var px = wx / ss, pz = wz / ss;
      var ccx = Math.floor(px), ccz = Math.floor(pz);
      var cone = 0;
      for(var dz = -1; dz <= 1; dz++){
        for(var dx = -1; dx <= 1; dx++){
          var ix = ccx + dx, iz = ccz + dz;
          if(hash2(ix, iz, seed + 3) >= P.satellites) continue;
          var ha = hash2(ix, iz, seed + 5), hb = hash2(ix, iz, (seed + 5) ^ 0x9e3779b9);
          var fx = ix + 0.5 + (ha - 0.5) * 0.85, fz = iz + 0.5 + (hb - 0.5) * 0.85;
          var gx = fx * ss - cx, gz = fz * ss - cz;
          if(gx * gx + gz * gz > 4.84 * R * R) continue;   //outside the volcanic field
          var cr = 0.16 + 0.14 * hash2(ix, iz, seed + 7);
          var ct = 1 - Math.sqrt((px - fx) * (px - fx) + (pz - fz) * (pz - fz)) / cr;
          if(ct <= 0) continue;
          var ch = clamp01(ct) * (0.05 + 0.06 * hash2(ix, iz, seed + 9));
          if(ch > cone) cone = ch;
        }
      }
      return (h + cone) * P.amplitude;
    }
  };

  //---------------------------------------------------------------------------
  //Param tables. defaults() feeds both normalize() and the editor's NOISE_UI;
  //normalize() merges + clamps so a shaper never sees NaN/0-division params.
  //---------------------------------------------------------------------------

  var DEFAULTS = {
    dunes:     { scale: 120,  amplitude: 12,  orientation: 0,  asymmetry: 0.7, warp: 0.5 },
    hills:     { scale: 300,  amplitude: 25,  octaves: 5,      persistence: 0.5 },
    mountains: { scale: 900,  amplitude: 120, sharpness: 2.0,  warp: 0.5 },
    mesas:     { scale: 500,  amplitude: 60,  plateau: 0.35,   edge: 0.08, roughness: 0.3 },
    canyons:   { scale: 700,  amplitude: 80,  width: 0.25,     steps: 4 },
    karst:     { scale: 300,  amplitude: 110, density: 0.45,   sinkDepth: 0.5 },
    badlands:  { scale: 250,  amplitude: 40,  step: 6,         fluting: 0.3 },
    glacial:   { scale: 1200, amplitude: 90,  width: 0.35,     floor: 0.35, relief: 0.5, basins: 0.5 },
    //calderaRadius is cells of spacing ≤v2, a fraction of the cone from v3 — no
    //saved volcanic layer lacks the key, so this default only reaches new (v3) ones.
    volcanic:  { scale: 600,  amplitude: 100, density: 0.5,    coneRadius: 0.45, calderaRadius: 0.27, calderaDepth: 0.35 },
    terraces:  { scale: 400,  amplitude: 70,  step: 8,         edge: 0.15 },
    strato:    { scale: 1000, amplitude: 160, centerX: 0.5,    centerZ: 0.5, crater: 0.12, craterDepth: 0.35, gullies: 0.8, satellites: 0.35 }
  };

  var TYPES = Object.keys(DEFAULTS);

  //Clamp ranges — the floor keeps shapers division-safe, the ceiling keeps a
  //typo from requesting a 1e9-meter mountain.
  var CLAMPS = {
    scale: [1, 100000], amplitude: [0, 2000], orientation: [-360, 360],
    asymmetry: [0, 1], warp: [0, 2], octaves: [1, 8], persistence: [0.1, 0.9],
    sharpness: [0.5, 6], plateau: [0.02, 0.95], edge: [0.01, 1], roughness: [0, 1],
    width: [0.02, 0.95], steps: [1, 16], density: [0.02, 1], sinkDepth: [0, 2],
    step: [0.25, 500], fluting: [0, 2], floor: [0.02, 0.95], relief: [0, 2],
    //coneRadius caps at 1.05 cells: the largest radial feature the 3×3 point scan
    //provably covers (nearest out-of-scan point is ≥1.075 cells away) — larger
    //would resurrect the Voronoi-edge cliff as a scan-window edge.
    coneRadius: [0.05, 1.05], calderaRadius: [0.01, 0.9], calderaDepth: [0, 2],
    centerX: [0, 1], centerZ: [0, 1],
    crater: [0.01, 0.6], craterDepth: [0, 1], gullies: [0, 2], satellites: [0, 1],
    basins: [0, 1]
  };

  //Counts — a shaper loops on them, and CPU (`o < 4.5` runs 5) and GPU
  //(int(4.5) runs 4) would otherwise disagree on a fractional value.
  var INT_KEYS = { octaves: true, steps: true };

  function defaults(type){
    var d = DEFAULTS[type] || DEFAULTS.hills;
    var out = {};
    for(var k in d) out[k] = d[k];
    return out;
  }

  function normalize(type, params){
    var out = defaults(type);
    if(params){
      for(var k in out){
        if(params[k] === undefined || params[k] === null) continue;
        var v = +params[k];
        if(v !== v) continue;
        var c = CLAMPS[k];
        if(c){ if(v < c[0]) v = c[0]; else if(v > c[1]) v = c[1]; }
        if(INT_KEYS[k]) v = Math.round(v);
        out[k] = v;
      }
    }
    return out;
  }

  //Per-field derived constants (v3) — the % sliders resolved through the
  //quantile tables ONCE per field, not per texel. → array (≤4), shared by the
  //CPU shapers (P._d) and the GPU (u_drv) so both read the same thresholds.
  function derive(type, P, version){
    var d = [0, 0, 0, 0];
    if(version < 3) return d;
    if(type === 'mesas'){
      var e = Math.min(P.edge, 0.9), hi = 1 - P.plateau + e * 0.5, lo = hi - e;
      if(hi > 1){ lo -= hi - 1; hi = 1; }
      if(lo < 0){ hi -= lo; lo = 0; }
      d[0] = quant(Q_MESA, lo);
      d[1] = Math.max(d[0] + 1e-4, quant(Q_MESA, hi));
    } else if(type === 'canyons'){
      d[0] = Math.max(0.002, quant(Q_CANYON, P.width));
    }
    return d;
  }

  //---------------------------------------------------------------------------
  //Grid generation.
  //---------------------------------------------------------------------------

  function generate(opts){
    var type = SHAPERS[opts.type] ? opts.type : 'hills';
    var shaper = SHAPERS[type];
    var P = normalize(type, opts.params);
    var version = (opts.version | 0) || 1;
    P._d = derive(type, P, version);
    fbm = version >= 3 ? fbm3 : fbm1;
    ridged = version >= 3 ? ridged3 : ridged1;
    var seed = (opts.seed | 0) || 1;
    var n = opts.n | 0;
    var x0 = opts.x0 | 0, y0 = opts.y0 | 0;
    var w = (opts.w | 0) || n, h = (opts.h | 0) || n;
    var sx = opts.worldX / n, sz = opts.worldZ / n;   //world units per texel
    var inv = 1 / Math.max(1e-6, opts.vScale);
    //Shaper context: world spans (strato's centre) + algorithm version.
    var W = { x: opts.worldX, z: opts.worldZ, v: version, t: Math.min(sx, sz) };
    var out = opts.out || new Float32Array(w * h);
    try {
    for(var j = 0; j < h; j++){
      var wz = (y0 + j + 0.5) * sz;
      var row = j * w;
      for(var i = 0; i < w; i++){
        out[row + i] = shaper((x0 + i + 0.5) * sx, wz, P, seed, W) * inv;
      }
      if(opts.onProgress && (j & 63) === 63) opts.onProgress((j + 1) / h);
    }
    } finally { fbm = fbm1; ridged = ridged1; }   //a throw must not leave v3 bound
    return out;
  }

  //Stable content hash (FNV-1a over a canonical string) of everything that
  //changes the generated grid — the noise-field cache key. Params serialize in
  //normalized+sorted form so key order and out-of-range junk can't split the
  //cache, and resolution/extent/vScale are included because they change texel
  //values (cell centres move; meters→normalized divisor changes).
  function fieldId(payload, vScale){
    var P = normalize(payload.type, payload.params);
    var keys = Object.keys(P).sort();
    var s = payload.type + '|' + (payload.seed | 0) + '|' + (payload.resolution | 0) +
            '|' + (+payload.worldX) + '|' + (+payload.worldZ) + '|' + (+vScale);
    for(var i = 0; i < keys.length; i++) s += '|' + keys[i] + ':' + P[keys[i]];
    var v = (payload.v | 0) || 1;
    if(v > 1) s += '|v' + v;   //v1 ids stay what they always were
    var hn = 0x811c9dc5;
    for(var c = 0; c < s.length; c++){
      hn = (hn ^ s.charCodeAt(c)) >>> 0;
      hn = Math.imul(hn, 0x01000193) >>> 0;
    }
    //Second pass with a different basis halves collision odds cheaply.
    var h2 = 0xcbf29ce4;
    for(var c2 = s.length - 1; c2 >= 0; c2--){
      h2 = (h2 ^ s.charCodeAt(c2)) >>> 0;
      h2 = Math.imul(h2, 0x01000193) >>> 0;
    }
    return 'nf' + hn.toString(16) + h2.toString(16);
  }

  ALand.runtime.terrain.NoiseField = {
    VERSION: VERSION,
    CALIB: { MOUNT3: MOUNT3, BAD3: BAD3, TER3: TER3 },   //v3 constants the GPU mirror needs as uniforms
    TYPES: TYPES,
    defaults: defaults,
    normalize: normalize,
    derive: derive,
    generate: generate,
    fieldId: fieldId,
    //Internals exported for the GLSL mirror + tests.
    _prims: { hash2: hash2, vnoise: vnoise, fbm: fbm1, ridged: ridged1, fbm3: fbm3, ridged3: ridged3, gnoise: gnoise,
              worley: worley, terraceQ: terraceQ, warpedFbm: warpedFbm, octFor: octFor,
              useVersion: function(v){ fbm = v >= 3 ? fbm3 : fbm1; ridged = v >= 3 ? ridged3 : ridged1; } }
  };

})();
