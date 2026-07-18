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
//  NoiseField.TYPES                     ordered archetype ids
//  NoiseField.defaults(type)            fresh param object for the type
//  NoiseField.normalize(type, params)   defaults merged + clamped copy
//  NoiseField.generate(opts) → Float32Array
//    opts.type/seed/params  archetype spec (params normalized internally)
//    opts.n                 full grid resolution (texels per side)
//    opts.worldX/worldZ     world spans in world units
//    opts.vScale            vertical range span in meters (delta divisor)
//    opts.x0/y0/w/h         optional region of the global grid (default full)
//    opts.out               optional Float32Array(w*h) to fill
//    opts.onProgress        optional fn(fraction0to1), called per row batch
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
  function fbm(x, z, seed, octaves, persistence){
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
  function ridged(x, z, seed, octaves, sharpness){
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

  var SHAPERS = {

    //Transverse dune field: crest lines perpendicular to the travel direction,
    //smooth windward ramp up to the crest, shorter (steeper) slip face after
    //it. Low-frequency fbm modulates dune height so the field breathes.
    dunes: function(wx, wz, P, seed){
      var ca = Math.cos(P.orientation * Math.PI / 180);
      var sa = Math.sin(P.orientation * Math.PI / 180);
      var rx = (wx * ca + wz * sa) / P.scale;
      var u = rx + (fbm(wx / P.scale * 0.5, wz / P.scale * 0.5, seed + 7, 3, 0.5) * 2 - 1) * P.warp * 1.6;
      var t = u - Math.floor(u);
      var a = 0.5 + 0.45 * P.asymmetry;            //crest position in the period
      var p = (t < a)
        ? 0.5 - 0.5 * Math.cos(Math.PI * t / a)                  //windward ramp
        : 0.5 + 0.5 * Math.cos(Math.PI * (t - a) / (1 - a));     //slip face
      var m = 0.35 + 0.65 * fbm(wx / (P.scale * 6), wz / (P.scale * 6), seed + 11, 3, 0.5);
      return p * m * P.amplitude;
    },

    //Rolling hills: plain fbm re-centred to signed relief.
    hills: function(wx, wz, P, seed){
      return (fbm(wx / P.scale, wz / P.scale, seed, P.octaves, P.persistence) * 2 - 1) * P.amplitude;
    },

    //Mountains: domain-warped ridged multifractal, lightly re-centred so
    //inter-range basins dip a little below the base surface.
    mountains: function(wx, wz, P, seed){
      var x = wx / P.scale, z = wz / P.scale;
      if(P.warp > 0){
        x += (fbm(x * 0.4, z * 0.4, seed + 1013, 3, 0.5) * 2 - 1) * P.warp * 1.5;
        z += (fbm(x * 0.4, z * 0.4, seed + 2027, 3, 0.5) * 2 - 1) * P.warp * 1.5;
      }
      return (ridged(x, z, seed, 6, P.sharpness) - 0.25) * P.amplitude;
    },

    //Mesas: a warped-fbm field thresholded into flat-topped plateaus with a
    //smoothstep cliff band, faint fbm roughness on the caprock only.
    mesas: function(wx, wz, P, seed){
      var f = warpedFbm(wx / P.scale, wz / P.scale, seed, 5, 0.35);
      var th = 0.75 - 0.5 * P.plateau;             //≈ plateau areal fraction
      var m = smoothstep01(th, th + P.edge, f);
      var rough = (fbm(wx / P.scale * 9, wz / P.scale * 9, seed + 71, 3, 0.5) * 2 - 1);
      return m * P.amplitude * (1 + rough * P.roughness * 0.2);
    },

    //Canyons: the thin loci where ridged noise approaches 1 become channel
    //centrelines; the carve depth through the channel mask is terrace-
    //quantized so the walls step like exposed strata. Pure negative carve.
    canyons: function(wx, wz, P, seed){
      var x = wx / P.scale, z = wz / P.scale;
      x += (fbm(x * 0.5, z * 0.5, seed + 1013, 3, 0.5) * 2 - 1) * 0.6;
      z += (fbm(x * 0.5, z * 0.5, seed + 2027, 3, 0.5) * 2 - 1) * 0.6;
      var r = ridged(x, z, seed, 5, 2.0);
      var c = smoothstep01(1 - P.width, 1, r);
      var q = terraceQ(c * P.steps, 0.45) / P.steps;
      return -clamp01(q) * P.amplitude;
    },

    //Karst: tower cones rise from a fraction of worley cells (pepper-pot
    //tower fields), a second offset worley layer punches sinkholes between.
    //NOTE: worley() returns a SHARED scratch — the first result must be fully
    //consumed (tower computed) before the second call overwrites it.
    karst: function(wx, wz, P, seed){
      var w1 = worley(wx / P.scale, wz / P.scale, seed);
      var tower = 0;
      if(w1.h1 < P.density){
        tower = Math.pow(clamp01(1 - w1.f1 / 0.55), 1.7);
      }
      var w2 = worley(wx / (P.scale * 0.8) + 37.7, wz / (P.scale * 0.8) - 11.3, seed + 5501);
      var sink = (w2.h1 < 0.4) ? (1 - smoothstep01(0, 0.33, w2.f1)) : 0;
      return (tower - sink * P.sinkDepth) * P.amplitude;
    },

    //Badlands: ridged relief hard-quantized into strata whose band heights
    //jitter per band, with high-frequency ridged fluting streaking the walls.
    badlands: function(wx, wz, P, seed){
      var r = ridged(wx / P.scale, wz / P.scale, seed, 5, 2.0);
      var h = r * P.amplitude;                       //meters before quantize
      var u = h / P.step;
      var band = Math.floor(u);
      var q = terraceQ(u, 0.12) * P.step;
      q += (hash2(band, 977, seed + 31) - 0.5) * P.step * 0.35;
      var flute = ridged(wx / (P.scale * 0.06), wz / (P.scale * 0.06), seed + 613, 3, 1.5);
      return q + (flute - 0.5) * P.fluting * P.step;
    },

    //Glacial: gentle macro relief cut by U-valleys — a ridged valley network
    //whose carve profile saturates (min-clamps) into a flat trough floor.
    glacial: function(wx, wz, P, seed){
      var macro = (fbm(wx / P.scale, wz / P.scale, seed, 4, 0.5) * 2 - 1) * P.relief * P.amplitude;
      var v = ridged(wx / P.scale, wz / P.scale, seed + 409, 4, 1.6);
      var m = smoothstep01(1 - P.width, 1, v);
      var floorAt = Math.max(0.05, 1 - P.floor);     //mask level where the floor flattens
      var carve = Math.min(1, (m * m) / (floorAt * floorAt));
      return macro - carve * P.amplitude;
    },

    //Volcanic: worley cells seed cones (density-selected, per-cone height
    //jitter), a caldera smoothstep bites the summit, low fbm basalt plains
    //undulate between the edifices.
    volcanic: function(wx, wz, P, seed){
      var w1 = worley(wx / P.scale, wz / P.scale, seed);
      var shape = 0;
      if(w1.h1 < P.density){
        var hm = 0.55 + 0.45 * hash2(Math.floor(w1.h1 * 65536), 331, seed + 17);
        var cone = smoothstep01(0, 1, clamp01(1 - w1.f1 / P.coneRadius));
        var caldera = (1 - smoothstep01(P.calderaRadius * 0.35, P.calderaRadius, w1.f1)) * P.calderaDepth;
        shape = (cone - caldera * cone) * hm;
      }
      var plains = (fbm(wx / P.scale * 0.7, wz / P.scale * 0.7, seed + 907, 4, 0.5) * 2 - 1) * 0.06;
      return (shape + plains) * P.amplitude;
    },

    //Terraces: warped fbm quantized into steps with a soft riser band,
    //re-centred so the field undulates around the base surface.
    terraces: function(wx, wz, P, seed){
      var f = warpedFbm(wx / P.scale, wz / P.scale, seed, 5, 0.4);
      var h = f * P.amplitude;
      var q = terraceQ(h / P.step, P.edge) * P.step;
      return q - P.amplitude * 0.5;
    }
  };

  //---------------------------------------------------------------------------
  //Param tables. defaults() feeds both normalize() and the editor's NOISE_UI;
  //normalize() merges + clamps so a shaper never sees NaN/0-division params.
  //---------------------------------------------------------------------------

  var DEFAULTS = {
    dunes:     { scale: 60,   amplitude: 8,   orientation: 0,  asymmetry: 0.7, warp: 0.35 },
    hills:     { scale: 300,  amplitude: 25,  octaves: 5,      persistence: 0.5 },
    mountains: { scale: 900,  amplitude: 120, sharpness: 2.0,  warp: 0.5 },
    mesas:     { scale: 500,  amplitude: 60,  plateau: 0.35,   edge: 0.08, roughness: 0.3 },
    canyons:   { scale: 700,  amplitude: 80,  width: 0.25,     steps: 4 },
    karst:     { scale: 120,  amplitude: 45,  density: 0.55,   sinkDepth: 0.4 },
    badlands:  { scale: 250,  amplitude: 40,  step: 6,         fluting: 0.3 },
    glacial:   { scale: 1200, amplitude: 90,  width: 0.35,     floor: 0.35, relief: 0.3 },
    volcanic:  { scale: 600,  amplitude: 100, density: 0.5,    coneRadius: 0.45, calderaRadius: 0.12, calderaDepth: 0.35 },
    terraces:  { scale: 400,  amplitude: 70,  step: 8,         edge: 0.15 }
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
    coneRadius: [0.05, 1.2], calderaRadius: [0.01, 0.9], calderaDepth: [0, 2]
  };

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
        out[k] = v;
      }
    }
    return out;
  }

  //---------------------------------------------------------------------------
  //Grid generation.
  //---------------------------------------------------------------------------

  function generate(opts){
    var type = SHAPERS[opts.type] ? opts.type : 'hills';
    var shaper = SHAPERS[type];
    var P = normalize(type, opts.params);
    var seed = (opts.seed | 0) || 1;
    var n = opts.n | 0;
    var x0 = opts.x0 | 0, y0 = opts.y0 | 0;
    var w = (opts.w | 0) || n, h = (opts.h | 0) || n;
    var sx = opts.worldX / n, sz = opts.worldZ / n;   //world units per texel
    var inv = 1 / Math.max(1e-6, opts.vScale);
    var out = opts.out || new Float32Array(w * h);
    for(var j = 0; j < h; j++){
      var wz = (y0 + j + 0.5) * sz;
      var row = j * w;
      for(var i = 0; i < w; i++){
        out[row + i] = shaper((x0 + i + 0.5) * sx, wz, P, seed) * inv;
      }
      if(opts.onProgress && (j & 63) === 63) opts.onProgress((j + 1) / h);
    }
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
    TYPES: TYPES,
    defaults: defaults,
    normalize: normalize,
    generate: generate,
    fieldId: fieldId,
    //Internals exported for the GLSL mirror + tests.
    _prims: { hash2: hash2, vnoise: vnoise, fbm: fbm, ridged: ridged, worley: worley, terraceQ: terraceQ }
  };

})();
