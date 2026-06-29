//InsolationBake — accumulate real, SHADOW-CAST solar exposure over a height grid into a
//single normalized 0..1 field. This is the single-state authoring driver (see roadmap):
//it upgrades the `insolation` LayerMask from its current instantaneous local-normal dot
//product to an integral over many sun positions WITH terrain self-shadowing, and is the
//shared input the AO / GI bakes will later draw on.
//
//PER TEXEL, PER SUN SAMPLE the contribution is
//      max(0, surfaceNormal · sunDir)  ·  visibility(horizon)  ·  atmosphere(altitude)
//  • surfaceNormal · sunDir  — Lambert: how square-on the surface faces the sun (the same
//    quantity the live mask computes for one sun; we sum it over the track). <0 means the
//    surface itself looks away → self-shadow by ORIENTATION.
//  • visibility — 0 if the sun sits below this texel's skyline in that azimuth (the ridge
//    casts a shadow), 1 if clear. Read from the precomputed HorizonBake field, so cast
//    shadows cost one interpolated compare per sample, not a fresh ray-march.
//  • atmosphere — optional clear-sky beam transmittance that fades the low, reddened sun
//    (long air mass) so dawn/dusk contribute less than noon. Toggle via params.atmosphere.
//
//NORMALIZATION. We divide the accumulated contribution by Σ atmosphere(alt) over the
//daylight samples — the exposure a hypothetical surface that ALWAYS faced the sun and was
//never shadowed would receive. So the field is 0..1 with 1 = "perfectly sun-facing and
//never shadowed" (matching the mask doc's "1 = normal points at the sun"). Flat ground
//lands below 1 because the sun is seldom at the zenith — which is physically the point.
//
//PURE COMPUTE, classic ES5, same worker-friendly contract as ErosionBake / HorizonBake.
//CONVENTIONS locked to LayerMask.js: row-major idx=y*w+x, grid +x = East, +y = North,
//normal = normalize(-dzdx, -dzdy, 1), sun = (sinA·cosAlt, cosA·cosAlt, sinAlt) in (E,N,U).

ALand.runtime = ALand.runtime || {};
ALand.runtime.terrain = ALand.runtime.terrain || {};

(function(){
  var T = ALand.runtime.terrain;

  //Clear-sky direct-beam transmittance vs solar altitude (Kasten-Young air mass + a
  //Meinel-style 0.7^AM^0.678 atmosphere). Cheap, monotonic, ~0 at the horizon → ~0.76 at
  //the zenith; good enough to weight a sun track. Returns 0 for a sub-horizon sun.
  function _atmosphere(sinAlt){
    if(sinAlt <= 0) return 0;
    var altDeg = Math.asin(sinAlt) * 180 / Math.PI;
    var am = 1 / (sinAlt + 0.50572 * Math.pow(altDeg + 6.07995, -1.6364)); //Kasten-Young
    return Math.pow(0.7, Math.pow(am, 0.678));
  }
  T._insolationAtmosphere = _atmosphere;

  //run({ grid, w, h, geom, sunTrack:Float32[alt,az,...], sunCount, sampleWeights:Float32|null,
  //      stepMinutes, horizon:{horizon,K}, params:{metric}, onProgress })
  //  → { insolation: Float32Array(w*h) 0..1, refMinutes, w, h, samples, metric }
  //
  //sunTrack is the union of sun (altitude, azimuth) samples across ALL days in the bake's
  //Gaussian window; sampleWeights[i] is that sample's day weight (the worker normalizes the
  //per-day Gaussian so Σ over days = 1, so refMinutes comes out as the window's EXPECTED
  //daylight length in minutes). Two metrics:
  //  'minutes' (default) — count a sample as lit when the sun clears BOTH the terrain skyline
  //     (cast shadow) AND the surface tangent plane (N·sun>0), worth stepMinutes·dayWeight.
  //     The field is lit-minutes / refMinutes ∈ [0,1]; flat unobstructed ground = 1.0, and
  //     real minutes = field·refMinutes. This is the legible "how long is this ground sunlit".
  //  'irradiance' — the old cos-incidence × clear-sky-atmosphere energy proxy (also 0..1,
  //     1 = always square-on and never shadowed). Kept for when total energy matters more
  //     than duration; refMinutes is 0 (not meaningful).
  T.InsolationBake = {
    run: function(opts){
      opts = opts || {};
      var grid = opts.grid, w = opts.w | 0, h = opts.h | 0;
      if(!grid || w <= 0 || h <= 0) throw new Error('InsolationBake.run: grid/w/h required');
      var geom = opts.geom || {};
      var sp = geom.spacingWorld || 1, vs = geom.vScale || 1;
      var track = opts.sunTrack, sunCount = opts.sunCount | 0;
      if(!track || sunCount <= 0) throw new Error('InsolationBake.run: sunTrack/sunCount required');
      var weights = opts.sampleWeights || null;          //per-sample day weight (null → all 1).
      var stepMinutes = opts.stepMinutes || 1;
      var P = opts.params || {};
      var minutesMetric = P.metric !== 'irradiance';     //default 'minutes'.
      //Soft shadow edges. A binary lit/unlit test against K quantized horizon bins gives the
      //stair-stepped shadow boundaries you see on a dune's lee; fading visibility over a small
      //angular penumbra (terrain skyline) and a grazing-incidence band (the surface's own
      //terminator) turns those hard jumps into smooth gradients. Both are linear ramps (cheap).
      var pen = P.penumbra != null ? P.penumbra : 0.017;          //~1° half-width around the skyline.
      var termSoft = P.terminatorSoftness != null ? P.terminatorSoftness : 0.08; //cos-incidence fade band.
      if(termSoft < 1e-4) termSoft = 1e-4;
      var onProgress = opts.onProgress || null;

      var hz = opts.horizon || null;
      var horizon = hz ? hz.horizon : null, K = hz ? hz.K : 0;

      //Precompute each daylight sample's UNIT sun vector (E,N,U), azimuth, altitude and its
      //"unit" weight (minutes·dayWeight, or atmosphere·dayWeight for irradiance). Skip night
      //once here. refUnits = the flat, unobstructed, never-self-shadowed total = what a level
      //sky-facing patch receives → the normalizer (and, for minutes, the window's daylight mins).
      var m = 0, refUnits = 0;
      var sE = new Float64Array(sunCount), sN = new Float64Array(sunCount),
          sU = new Float64Array(sunCount), sAz = new Float64Array(sunCount),
          sAlt = new Float64Array(sunCount), sWgt = new Float64Array(sunCount);
      for(var i = 0; i < sunCount; i++){
        var alt = track[i * 2], az = track[i * 2 + 1];
        var sinAlt = Math.sin(alt);
        if(sinAlt <= 0) continue;                        //night — contributes nothing.
        var dw = weights ? weights[i] : 1;
        var unit = minutesMetric ? (stepMinutes * dw) : (_atmosphere(sinAlt) * dw);
        if(unit <= 0) continue;
        var ca = Math.cos(alt);
        sE[m] = Math.sin(az) * ca; sN[m] = Math.cos(az) * ca; sU[m] = sinAlt;
        sAz[m] = az; sAlt[m] = alt; sWgt[m] = unit;
        refUnits += unit;
        m++;
      }
      var invRef = refUnits > 0 ? 1 / refUnits : 0;

      var out = new Float32Array(w * h);
      var progStep = Math.max(1, h >> 5);
      var HorizonAngleAt = T.horizonAngleAt;

      for(var y = 0; y < h; y++){
        for(var x = 0; x < w; x++){
          var idx = y * w + x;
          var xl = x > 0 ? idx - 1 : idx, xr = x < w - 1 ? idx + 1 : idx;
          var yu = y > 0 ? idx - w : idx, yd = y < h - 1 ? idx + w : idx;
          var cellsX = (x > 0 && x < w - 1) ? 2 : 1;
          var cellsY = (y > 0 && y < h - 1) ? 2 : 1;
          var dzdx = ((grid[xr] - grid[xl]) * vs) / (sp * cellsX);
          var dzdy = ((grid[yd] - grid[yu]) * vs) / (sp * cellsY);
          //Unnormalized normal (-dzdx, -dzdy, 1); for irradiance the cos term needs |N|.
          var nx = -dzdx, nv = -dzdy, invNl = 1 / Math.sqrt(nx * nx + nv * nv + 1);
          var hbase = idx * K;

          var acc = 0;
          for(var j = 0; j < m; j++){
            var d = nx * sE[j] + nv * sN[j] + sU[j];     //sign = N·sun (surface tangent test).
            if(d <= 0) continue;                         //sun fully behind the surface → self-shadow.
            var cosInc = d * invNl;
            //Soft self-shadow terminator: grazing incidence fades in over [0, termSoft].
            var visN = cosInc >= termSoft ? 1 : cosInc / termSoft;
            //Soft terrain shadow: fade across ±pen around the skyline angle (penumbra).
            var visT = 1;
            if(horizon){
              var dlt = sAlt[j] - HorizonAngleAt(horizon, hbase, K, sAz[j]);
              if(dlt <= -pen) continue;                  //fully behind the ridge.
              else if(dlt < pen) visT = (dlt + pen) / (2 * pen);
            }
            var vis = visT * visN;
            //minutes: stepMinutes·dayWeight × visibility. irradiance: cos·weight × terrain-vis.
            acc += minutesMetric ? (sWgt[j] * vis) : (cosInc * sWgt[j] * visT);
          }
          out[idx] = acc * invRef;
        }
        if(onProgress && (y % progStep === 0)) onProgress(y / h, 'insolation');
      }
      if(onProgress) onProgress(1, 'insolation');
      return { insolation: out, refMinutes: minutesMetric ? refUnits : 0,
               w: w, h: h, samples: m, metric: minutesMetric ? 'minutes' : 'irradiance' };
    }
  };
})();
