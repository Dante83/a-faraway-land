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
//
//Classic ES5.

ALand.runtime = ALand.runtime || {};
ALand.runtime.layers = ALand.runtime.layers || {};

(function(){
  var L = ALand.runtime.layers;

  L.MASK_TYPES = ['none', 'height', 'slope', 'aspect', 'curvature'];

  //Starting bounds when the user first picks a type, chosen so the mask visibly does
  //something immediately (and teaches the control): height = upper half; slope = steep;
  //aspect = north-ish faces; curvature = concave (valleys).
  L.maskDefaults = function(type){
    if(type === 'height')    return { type: 'height',    min: 0.5,  max: 1.0,  feather: 0.05, invert: false };
    if(type === 'slope')     return { type: 'slope',     min: 25,   max: 90,   feather: 8,    invert: false };
    if(type === 'aspect')    return { type: 'aspect',    min: 0,    max: 60,   feather: 20,   invert: false };
    if(type === 'curvature') return { type: 'curvature', min: -1.0, max: -0.15, feather: 0.15, invert: false };
    return { type: 'none', min: 0, max: 1, feather: 0, invert: false };
  };

  //Coerce any stored/partial mask into a full, valid shape. Idempotent.
  L.normalizeMask = function(m){
    if(!m || L.MASK_TYPES.indexOf(m.type) < 0) return { type: 'none', min: 0, max: 1, feather: 0, invert: false };
    return {
      type:    m.type,
      min:     +m.min || 0,
      max:     (m.max == null ? 1 : +m.max),
      feather: +m.feather || 0,
      invert:  !!m.invert
    };
  };

  L.maskActive = function(m){ return !!m && m.type && m.type !== 'none'; };

  //smoothstep across [e0, e1] → 0..1.
  function _ramp(x, e0, e1){
    if(e1 <= e0) return x >= e1 ? 1 : 0;
    var t = (x - e0) / (e1 - e0); t = t < 0 ? 0 : (t > 1 ? 1 : t);
    return t * t * (3 - 2 * t);
  }
  //Trapezoid window: 0 below min, ramps up over `f` to 1, holds to (max-f), ramps to 0
  //at max. min/max are therefore hard bounds; the feather eases the edges inward.
  function _band(x, min, max, f){
    if(f <= 0) return (x >= min && x <= max) ? 1 : 0;
    var lo = _ramp(x, min, min + f);
    var hi = 1 - _ramp(x, max - f, max);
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

      if(spec.type === 'height'){
        for(var i = 0; i < n; i++){ var m = _band(surf[i], mn, mx, f); out[i] = inv ? 1 - m : m; }
        return out;
      }

      //slope / aspect / curvature all read the local gradient (and, for curvature, the
      //Laplacian) of the underlying surface, so they share one neighbour-sampling loop.
      var w = geom.width, h = geom.height, sp = geom.spacingWorld || 1, vs = geom.vScale || 1;
      var DEG = 180 / Math.PI;
      var isSlope = spec.type === 'slope', isAspect = spec.type === 'aspect', isCurv = spec.type === 'curvature';
      if(!isSlope && !isAspect && !isCurv) return null;

      for(var y = 0; y < h; y++){
        for(var x = 0; x < w; x++){
          var idx = y * w + x;
          var xl = x > 0 ? idx - 1 : idx, xr = x < w - 1 ? idx + 1 : idx;
          var yu = y > 0 ? idx - w : idx, yd = y < h - 1 ? idx + w : idx;
          var cellsX = (x > 0 && x < w - 1) ? 2 : 1;
          var cellsY = (y > 0 && y < h - 1) ? 2 : 1;
          //rise/run: world height delta over world horizontal distance.
          var dzdx = ((surf[xr] - surf[xl]) * vs) / (sp * cellsX);
          var dzdy = ((surf[yd] - surf[yu]) * vs) / (sp * cellsY);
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

          } else { //curvature: Laplacian (concave −, convex +), normalised to −1..1.
            var lap = ((surf[xl] + surf[xr] + surf[yu] + surf[yd]) - 4 * surf[idx]) * vs / (sp * sp);
            var c = lap * CURV_GAIN; c = c < -1 ? -1 : (c > 1 ? 1 : c);
            m = _band(c, mn, mx, f);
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

      if(spec.type === 'height'){
        m = _band((getHeight(x, z) - vr0) / vRange, mn, mx, f);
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
      //curvature: Laplacian (concave/convex), normalised to −1..1 with the same gain as the grid.
      var lap = (hL + hR + hD + hU - 4 * hC) / (e * e);
      var c = lap * CURV_GAIN; c = c < -1 ? -1 : (c > 1 ? 1 : c);
      m = _band(c, mn, mx, f); return inv ? 1 - m : m;
    }
  };
})();
