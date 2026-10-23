//LayerMask — procedural masks that gate a terrain layer's contribution per texel.
//
//A mask multiplies into a layer's fold weight: where the mask is 0 the layer does
//nothing, where 1 it applies fully, feathered between. Two terrain-native kinds, both
//derived from the surface BELOW the layer (the accumulator) — so they need no painted
//buffer and serialize as a handful of numbers:
//  height    — gate by underlying elevation     (e.g. snow only above a height).
//  slope     — gate by underlying steepness (°)  (e.g. rock only on cliffs).
//  aspect    — gate by the direction the slope FACES (e.g. snow on north faces only).
//  curvature — gate by concave/convex shape       (e.g. sediment in valleys, scour on ridges).
//  insolation— gate by SOLAR exposure (slope + aspect vs a sun position; e.g. snow on shady faces).
//  wind      — gate by WIND exposure (windward/convex exposed, lee/concave sheltered).
//A 'painted' kind is the planned next type (needs a paint-to-buffer pass) — best built
//as the on-ramp to texture painting; the procedural four live here.
//
//Units (so a slider drag is stable regardless of world scale):
//  height    min/max NORMALIZED 0..1 (fraction of world verticalRange = the stored values).
//  slope     min/max DEGREES 0..90.
//  aspect    min = FACING azimuth 0..360 (0 = downhill faces North); max = SPREAD half-width
//            0..180; flat ground (no real aspect) fades out via a slope gate.
//  curvature min/max NORMALIZED −1..1 (−1 = concave / valley, +1 = convex / ridge), scaled
//            by vScale/spacing² so it tracks real surface shape across LODs.
//  insolation min/max NORMALIZED 0..1 direct-beam exposure (1 = normal points at the sun);
//            azimuth = sun compass dir 0..360 (0 = N), altitude = sun elevation 0..90.
//  wind      min/max NORMALIZED 0..1 exposure (0.5 = flat/neutral, →1 windward+convex,
//            →0 lee+concave); azimuth = wind SOURCE compass dir 0..360 (0 = from N).
//  shoreline min = INLAND reach (m), max = OFFSHORE reach (m): weight 1 within that band
//            around the waterline, feather (m) easing both edges. Distance is the local
//            estimate (height−sea)/slope — flat ground near sea level reads as shoreline,
//            a cliff top a metre inland does not. Needs a sea level (geom.seaLevelN /
//            opts.seaLevelM); without one the mask is 0 everywhere.
//  water     min/max DEPTH below the waterline in METERS (0..min..max band + feather m):
//            e.g. 0..∞ = everything submerged; 5..∞ = only below the shallows. Needs a
//            sea level like shoreline.
//
//Classic ES5.

ALand.runtime = ALand.runtime || {};
ALand.runtime.layers = ALand.runtime.layers || {};

(function(){
  var L = ALand.runtime.layers;

  L.MASK_TYPES = ['none', 'height', 'slope', 'aspect', 'curvature', 'insolation', 'wind', 'shoreline', 'water'];

  //Starting bounds when the user first picks a type, chosen so the mask visibly does
  //something immediately (and teaches the control): height = upper half; slope = steep;
  //aspect = north-ish faces; curvature = concave (valleys).
  L.maskDefaults = function(type){
    if(type === 'height')    return { type: 'height',    min: 0.5,  max: 1.0,  feather: 0.05, invert: false };
    if(type === 'slope')     return { type: 'slope',     min: 25,   max: 90,   feather: 8,    invert: false };
    if(type === 'aspect')    return { type: 'aspect',    min: 0,    max: 60,   feather: 20,   invert: false, azimuth: 180, altitude: 45 };
    if(type === 'curvature') return { type: 'curvature', min: -1.0, max: -0.15, feather: 0.15, invert: false, azimuth: 180, altitude: 45 };
    //insolation = sunny faces (south-ish, mid sun); wind = windward (westerly source).
    if(type === 'insolation') return { type: 'insolation', min: 0.55, max: 1.0, feather: 0.1, invert: false, azimuth: 180, altitude: 45 };
    if(type === 'wind')       return { type: 'wind',       min: 0.55, max: 1.0, feather: 0.1, invert: false, azimuth: 270, altitude: 45 };
    //shoreline: a 25 m band each side of the waterline; water: everything submerged.
    if(type === 'shoreline')  return { type: 'shoreline',  min: 25,   max: 25,   feather: 10,  invert: false };
    if(type === 'water')      return { type: 'water',      min: 0,    max: 200,  feather: 2,   invert: false };
    return { type: 'none', min: 0, max: 1, feather: 0, invert: false, azimuth: 180, altitude: 45 };
  };

  //Coerce any stored/partial mask into a full, valid shape. Idempotent. azimuth/altitude are
  //carried for every type (only insolation/wind read them) so a type switch round-trips cleanly.
  L.normalizeMask = function(m){
    if(!m || L.MASK_TYPES.indexOf(m.type) < 0) return { type: 'none', min: 0, max: 1, feather: 0, invert: false, azimuth: 180, altitude: 45 };
    return {
      type:     m.type,
      min:      +m.min || 0,
      max:      (m.max == null ? 1 : +m.max),
      feather:  +m.feather || 0,
      //featherHi = the HIGH-edge fade width; defaults to `feather` so a mask stays a symmetric
      //trapezoid unless something (the insolation 4-point band) sets the two edges apart.
      featherHi: (m.featherHi == null ? (+m.feather || 0) : +m.featherHi),
      invert:   !!m.invert,
      azimuth:  (m.azimuth == null ? 180 : +m.azimuth),
      altitude: (m.altitude == null ? 45 : +m.altitude)
    };
  };

  L.maskActive = function(m){ return !!m && m.type && m.type !== 'none'; };

  //smoothstep across [e0, e1] → 0..1.
  function _ramp(x, e0, e1){
    if(e1 <= e0) return x >= e1 ? 1 : 0;
    var t = (x - e0) / (e1 - e0); t = t < 0 ? 0 : (t > 1 ? 1 : t);
    return t * t * (3 - 2 * t);
  }
  //Trapezoid window: 0 below min, ramps up over `f` to 1, holds, ramps down over `fHi` to 0
  //at max. min/max are the outer (zero) bounds; the two feathers ease each edge INWARD and may
  //differ (asymmetric fade — e.g. fade sun-minutes in over one range, out over another). fHi
  //omitted → symmetric (= f). _ramp treats a zero-width edge as a hard step, so f/fHi = 0 work.
  function _band(x, min, max, f, fHi){
    if(fHi == null) fHi = f;
    var lo = _ramp(x, min, min + f);
    var hi = 1 - _ramp(x, max - fHi, max);
    var v = lo < hi ? lo : hi;
    return v < 0 ? 0 : v;
  }
  //Smallest angular distance (degrees) between two azimuths on the 0..360 circle.
  function _angDist(a, b){ var d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; }

  //Sensitivity for the curvature mask: raw surface curvature (1/m) → the −1..1 slider
  //space. One knob; the user dials the min/max band by eye on top of it.
  var CURV_GAIN = 3.0;

  //Compute a Float32 weight per texel for `spec` over the underlying surface `surf`
  //(the accumulator below this layer). `geom` = { width, height, spacingWorld, vScale }:
  //spacingWorld = world units between adjacent texels; vScale = world height for a
  //normalized 0..1 height. Returns null when inactive (caller treats null as all-ones).
  L.LayerMask = {
    compute: function(spec, surf, geom){
      if(!L.maskActive(spec) || !surf) return null;
      var n = surf.length, out = new Float32Array(n);
      var inv = spec.invert, mn = spec.min, mx = spec.max, f = spec.feather;
      var fHi = (spec.featherHi != null ? spec.featherHi : f);   //asymmetric high-edge fade (insolation).

      if(spec.type === 'height'){
        for(var i = 0; i < n; i++){ var m = _band(surf[i], mn, mx, f); out[i] = inv ? 1 - m : m; }
        return out;
      }

      //water: depth band (m) below the sea level. Purely per-texel like height. No sea
      //level in geom → 0 everywhere (no water, nothing is below it).
      if(spec.type === 'water'){
        if(geom.seaLevelN == null){ return out; }          //already all zeros
        var vsw = geom.vScale || 1;
        for(var iw = 0; iw < n; iw++){
          var mwd = _band((geom.seaLevelN - surf[iw]) * vsw, mn, mx, f, fHi);
          out[iw] = inv ? 1 - mwd : mwd;
        }
        return out;
      }

      //slope / aspect / curvature all read the local gradient (and, for curvature, the
      //Laplacian) of the underlying surface, so they share one neighbour-sampling loop.
      var w = geom.width, h = geom.height, sp = geom.spacingWorld || 1, vs = geom.vScale || 1;
      var DEG = 180 / Math.PI, RAD = Math.PI / 180;
      var isSlope = spec.type === 'slope', isAspect = spec.type === 'aspect', isCurv = spec.type === 'curvature';
      var isInsol = spec.type === 'insolation', isWind = spec.type === 'wind';
      var isShore = spec.type === 'shoreline';
      if(isShore && geom.seaLevelN == null) return out;    //no waterline → all zeros
      if(!isSlope && !isAspect && !isCurv && !isInsol && !isWind && !isShore) return null;

      //Sun unit vector in (east, north, up) — constant over the field, so build it once.
      var sunE = 0, sunN = 0, sunU = 1;
      if(isInsol){ var A = (spec.azimuth || 0) * RAD, al = (spec.altitude || 0) * RAD, ca = Math.cos(al);
        sunE = Math.sin(A) * ca; sunN = Math.cos(A) * ca; sunU = Math.sin(al); }
      //Horizontal unit toward the wind SOURCE (windward faces align with it).
      var winE = 0, winN = 1;
      if(isWind){ var W = (spec.azimuth || 0) * RAD; winE = Math.sin(W); winN = Math.cos(W); }

      //geom.nbr = { l, r, u, d } neighbour tiles' surfaces (same size, edge-aligned), each optional.
      //l/r = tile x-1/x+1, u/d = tile z-1/z+1 (u is row 0's side).
      var nb = geom.nbr || null;
      for(var y = 0; y < h; y++){
        for(var x = 0; x < w; x++){
          var idx = y * w + x;
          //The four taps. Inside the tile they are the neighbouring texels; on its border they
          //come from the ADJACENT TILE (geom.nbr, edge-aligned: our texel w-1 IS its texel 0, so
          //one step past it is its texel 1) when it is resident, which makes both tiles take the
          //same central difference at the shared texel. Without a neighbour the tap clamps to
          //this texel and the slope is one-sided (cellsX 1), which is what each side used to do
          //on its own, so a slope-gated mask flipped at every tile seam.
          var sl = surf[idx], sr = sl, su = sl, sd = sl, cellsX = 1, cellsY = 1;
          if(x > 0){ sl = surf[idx - 1]; cellsX++; }
          else if(nb && nb.l){ sl = nb.l[y * w + w - 2]; cellsX++; }
          if(x < w - 1){ sr = surf[idx + 1]; cellsX++; }
          else if(nb && nb.r){ sr = nb.r[y * w + 1]; cellsX++; }
          if(y > 0){ su = surf[idx - w]; cellsY++; }
          else if(nb && nb.u){ su = nb.u[(h - 2) * w + x]; cellsY++; }
          if(y < h - 1){ sd = surf[idx + w]; cellsY++; }
          else if(nb && nb.d){ sd = nb.d[w + x]; cellsY++; }
          cellsX = cellsX > 1 ? cellsX - 1 : 1; cellsY = cellsY > 1 ? cellsY - 1 : 1;   //2 with both sides, 1 with one
          //rise/run: world height delta over world horizontal distance.
          var dzdx = ((sr - sl) * vs) / (sp * cellsX);
          var dzdy = ((sd - su) * vs) / (sp * cellsY);
          var m;

          if(isSlope){
            var slope = Math.atan(Math.sqrt(dzdx * dzdx + dzdy * dzdy)) * DEG;
            m = _band(slope, mn, mx, f);
            if(inv) m = 1 - m;

          } else if(isAspect){
            //Azimuth of the downhill-facing direction, 0..360 (0 = faces North/−Z).
            var az = (Math.atan2(-dzdx, -dzdy) * DEG + 360) % 360;
            //In-band by angular distance from the facing centre (mn), spread = mx.
            var dw = 1 - _ramp(_angDist(az, mn), mx, mx + f);
            if(inv) dw = 1 - dw;
            //Flat ground has no real aspect → fade the mask out over the first few degrees.
            var slopeDeg = Math.atan(Math.sqrt(dzdx * dzdx + dzdy * dzdy)) * DEG;
            m = dw * _ramp(slopeDeg, 0, 3);

          } else if(isShore){
            //Signed horizontal distance to the waterline, estimated locally:
            //(height − sea) / slope. Slope floors at 2% so flat ground near sea level
            //reads as shoreline (it is) without the estimate exploding. Band spans
            //[−offshore reach (max) .. +inland reach (min)], feather in meters.
            var sg = Math.sqrt(dzdx * dzdx + dzdy * dzdy);
            var dh = (surf[idx] - geom.seaLevelN) * vs / (sg > 0.02 ? sg : 0.02);
            m = _band(dh, -mx, mn, f, fHi);
            if(inv) m = 1 - m;

          } else if(isCurv){ //curvature: Laplacian (concave −, convex +), normalised to −1..1.
            var lap = ((sl + sr + su + sd) - 4 * surf[idx]) * vs / (sp * sp);
            var c = lap * CURV_GAIN; c = c < -1 ? -1 : (c > 1 ? 1 : c);
            m = _band(c, mn, mx, f);
            if(inv) m = 1 - m;

          } else if(isInsol){ //insolation: direct-beam exposure = max(0, surfaceNormal · sun).
            var nx = -dzdx, nv = -dzdy, nl = Math.sqrt(nx * nx + nv * nv + 1);
            var ins = (nx * sunE + nv * sunN + sunU) / nl; if(ins < 0) ins = 0;
            m = _band(ins, mn, mx, f, fHi);
            if(inv) m = 1 - m;

          } else { //wind: 0.5 + windward facing (slope-weighted) + convexity, all 0..1.
            var g = Math.sqrt(dzdx * dzdx + dzdy * dzdy);
            var sf = g / Math.sqrt(1 + g * g);                       //0 flat → ~1 steep
            var fac = g > 1e-6 ? (-dzdx * winE - dzdy * winN) / g : 0; //−1 lee → +1 windward
            var lapw = ((sl + sr + su + sd) - 4 * surf[idx]) * vs / (sp * sp);
            var cw = lapw * CURV_GAIN; cw = cw < -1 ? -1 : (cw > 1 ? 1 : cw);
            var ex = 0.5 + 0.5 * (0.7 * fac * sf + 0.3 * cw); ex = ex < 0 ? 0 : (ex > 1 ? 1 : ex);
            m = _band(ex, mn, mx, f);
            if(inv) m = 1 - m;
          }

          out[idx] = m < 0 ? 0 : (m > 1 ? 1 : m);
        }
      }
      return out;
    },

    //Per-POINT weight (0..1) at a single world (x,z) — the scatter/line/path analogue of
    //`compute` (which works over a texel grid). `getHeight(x,z)` returns WORLD height; opts:
    //  vr0/vRange  map world height → the normalized 0..1 the height mask expects,
    //  epsilon     world distance for the finite-difference gradient/Laplacian (default 2 m).
    //Mirrors the grid math exactly so a slider tuned on terrain reads the same here. Returns 1
    //(fully open) when the mask is inactive — callers gate placement by `random() < weight`.
    weightAtPoint: function(spec, getHeight, x, z, opts){
      if(!L.maskActive(spec)) return 1;
      opts = opts || {};
      var vr0 = opts.vr0 || 0, vRange = opts.vRange || 1, e = opts.epsilon || 2.0;
      var inv = spec.invert, mn = spec.min, mx = spec.max, f = spec.feather, DEG = 180 / Math.PI, m;
      var fHi = (spec.featherHi != null ? spec.featherHi : f);

      if(spec.type === 'height'){
        m = _band((getHeight(x, z) - vr0) / vRange, mn, mx, f);
        return inv ? 1 - m : m;
      }
      if(spec.type === 'water'){ //depth band in meters; no sea level → 0 (nothing is submerged)
        if(opts.seaLevelM == null) return 0;
        m = _band(opts.seaLevelM - getHeight(x, z), mn, mx, f, fHi);
        return inv ? 1 - m : m;
      }
      if(spec.type === 'shoreline'){ //mirror the grid: (height − sea) / slope, floored at 2%.
        if(opts.seaLevelM == null) return 0;
        var shC = getHeight(x, z);
        var shg = Math.sqrt(
          Math.pow((getHeight(x + e, z) - getHeight(x - e, z)) / (2 * e), 2) +
          Math.pow((getHeight(x, z + e) - getHeight(x, z - e)) / (2 * e), 2));
        var sdh = (shC - opts.seaLevelM) / (shg > 0.02 ? shg : 0.02);
        m = _band(sdh, -mx, mn, f, fHi);
        return inv ? 1 - m : m;
      }
      //slope/aspect/curvature read the local gradient (and Laplacian) of the surface.
      var hC = getHeight(x, z);
      var hL = getHeight(x - e, z), hR = getHeight(x + e, z);
      var hD = getHeight(x, z - e), hU = getHeight(x, z + e);
      var dzdx = (hR - hL) / (2 * e), dzdy = (hU - hD) / (2 * e);
      var slopeDeg = Math.atan(Math.sqrt(dzdx * dzdx + dzdy * dzdy)) * DEG;

      if(spec.type === 'slope'){
        m = _band(slopeDeg, mn, mx, f); return inv ? 1 - m : m;
      }
      if(spec.type === 'aspect'){
        var az = (Math.atan2(-dzdx, -dzdy) * DEG + 360) % 360;
        var dw = 1 - _ramp(_angDist(az, mn), mx, mx + f);
        if(inv) dw = 1 - dw;
        return dw * _ramp(slopeDeg, 0, 3);   //flat ground has no real aspect → fade out
      }
      if(spec.type === 'insolation'){ //mirror the grid: max(0, normal · sun).
        var sRAD = Math.PI / 180, sA = (spec.azimuth || 0) * sRAD, sAl = (spec.altitude || 0) * sRAD, sCa = Math.cos(sAl);
        var sE = Math.sin(sA) * sCa, sN = Math.cos(sA) * sCa, sU = Math.sin(sAl);
        var inx = -dzdx, inv2 = -dzdy, inl = Math.sqrt(inx * inx + inv2 * inv2 + 1);
        var ins = (inx * sE + inv2 * sN + sU) / inl; if(ins < 0) ins = 0;
        m = _band(ins, mn, mx, f, fHi); return inv ? 1 - m : m;
      }
      if(spec.type === 'wind'){ //mirror the grid: 0.5 + windward facing + convexity.
        var wRAD = Math.PI / 180, wA = (spec.azimuth || 0) * wRAD, wE = Math.sin(wA), wN = Math.cos(wA);
        var wg = Math.sqrt(dzdx * dzdx + dzdy * dzdy), wsf = wg / Math.sqrt(1 + wg * wg);
        var wfac = wg > 1e-6 ? (-dzdx * wE - dzdy * wN) / wg : 0;
        var wlap = (hL + hR + hD + hU - 4 * hC) / (e * e); var wcw = wlap * CURV_GAIN; wcw = wcw < -1 ? -1 : (wcw > 1 ? 1 : wcw);
        var wex = 0.5 + 0.5 * (0.7 * wfac * wsf + 0.3 * wcw); wex = wex < 0 ? 0 : (wex > 1 ? 1 : wex);
        m = _band(wex, mn, mx, f); return inv ? 1 - m : m;
      }
      //curvature: Laplacian (concave/convex), normalised to −1..1 with the same gain as the grid.
      var lap = (hL + hR + hD + hU - 4 * hC) / (e * e);
      var c = lap * CURV_GAIN; c = c < -1 ? -1 : (c > 1 ? 1 : c);
      m = _band(c, mn, mx, f); return inv ? 1 - m : m;
    }
  };
})();
