//ShoreBake — sculpt shorelines from the ACTUAL waterline: beach + offshore shelf.
//
//Unlike the noise archetypes (pure functions of world position), shores are a
//function of the CURRENT terrain and the water level — so this follows the
//erosion/smooth pattern: sample the composited surface once, compute a frozen
//whole-field height delta, commit it as a bake layer (non-destructive, undo =
//pop the op, re-run after resculpting for a fresh shoreline).
//
//WHAT IT BUILDS. The shoreline is wherever the sampled terrain crosses the sea
//level. A signed chamfer distance field to that contour drives two profiles,
//both pinned to 0 at the waterline (so they meet exactly at the water's edge):
//  · ONSHORE  (0..beachWidth): the terrain eases toward a beach plane rising
//    from the waterline at beachSlope — sand flats, cliffs combed back.
//  · OFFSHORE (0..shelfWidth): the floor eases toward a shallow shelf ramping
//    down to shelfDepth (concave: gentle shallows first, steepening seaward) —
//    the wade-then-drop of a real beach entry.
//`feather` (0..1) is the fraction of each band over which the blend fades back
//to the untouched terrain, so band edges never crease.
//  · SILT (the whole wet region, not a band): the submerged floor blends toward
//    a box-smoothed copy of itself — a drowned jagged mountain becomes a drowned
//    SILTED mountain. The pull is asymmetric (hollows fill ~2× harder than peaks
//    shave — deposition beats abrasion) and ramps in from 0 at the waterline to
//    full by the shelf edge, so it can never crease the shore profile. In lake
//    mode the wet region is the seeded basin, so each lake silts only its own bed.
//
//PURE COMPUTE, dependency-free: Float32 grids in/out, no DOM/Three/director —
//loads under a bare ALand namespace for Node tests, mirrors ErosionBake's shape.
//
//run(opts) → { delta: Float32Array(n²), cov: Float32Array(n²),
//              shoreline: <boundary texel count> } | null
//`cov` is a 0..1 BEACH-MATERIAL weight grid (sand): 1 across the beach fading at
//its back edge with the same blend the height sculpt uses, and fading seaward
//over the first ~70% of the shelf (wet sand visible through the shallows) — the
//editor turns it into a texture layer when a beach material is chosen.
//  opts.heights  Float32Array(n²) normalized [0,1] composited terrain (cell centres)
//  opts.n        grid resolution per side
//  opts.worldX/worldZ  world spans in meters
//  opts.vScale   vertical range span in meters
//  opts.seaN     waterline level, NORMALIZED (== (levelM - vr[0]) / vScale)
//  opts.seed     optional {x, y} grid texel: LAKE mode — the wet mask becomes the
//                connected basin (4-way flood over h < seaN) containing the seed,
//                so a lake sitting ABOVE sea level shores only its own banks and
//                never treats the rest of the world at that height as coast.
//                Null result if the seed cell isn't under the level (dry marker).
//  opts.params   { beachWidth m, beachSlope °, shelfWidth m, shelfDepth m, feather 0..1,
//                  silt 0..1 (blend toward the smoothed floor; 0 = off),
//                  siltReach m (smoothing radius — the feature size that survives) }
//  opts.onProgress fn(0..1) optional
//null when there is no shoreline (all land or all water) — nothing to sculpt.

ALand.runtime = ALand.runtime || {};
ALand.runtime.terrain = ALand.runtime.terrain || {};

(function(){

  var INF = 1e9;

  function smoothstep01(a, b, x){
    var t = (x - a) / (b - a);
    if(t < 0) t = 0; else if(t > 1) t = 1;
    return t * t * (3 - 2 * t);
  }

  //Unsigned chamfer distance (meters) to the land/water boundary. Seeds: any cell
  //with a 4-neighbour on the other side of the sea level sits half a cell from
  //the contour. Two 3×3 passes (1, √2 weights) — ~8% anisotropy, invisible at
  //beach scale and perfectly deterministic.
  function _chamfer(wet, n, cellM){
    var d = new Float32Array(n * n);
    var i, x, y;
    for(i = 0; i < n * n; i++) d[i] = INF;
    for(y = 0; y < n; y++){
      var row = y * n;
      for(x = 0; x < n; x++){
        i = row + x;
        var w = wet[i];
        if((x > 0     && wet[i - 1] !== w) || (x < n - 1 && wet[i + 1] !== w) ||
           (y > 0     && wet[i - n] !== w) || (y < n - 1 && wet[i + n] !== w)){
          d[i] = 0.5 * cellM;
        }
      }
    }
    var A = cellM, B = cellM * 1.41421356;
    for(y = 0; y < n; y++){                          //forward: W, N, NW, NE
      var r = y * n;
      for(x = 0; x < n; x++){
        i = r + x;
        var v = d[i];
        if(x > 0             && d[i - 1] + A < v) v = d[i - 1] + A;
        if(y > 0){
          if(d[i - n] + A < v) v = d[i - n] + A;
          if(x > 0     && d[i - n - 1] + B < v) v = d[i - n - 1] + B;
          if(x < n - 1 && d[i - n + 1] + B < v) v = d[i - n + 1] + B;
        }
        d[i] = v;
      }
    }
    for(y = n - 1; y >= 0; y--){                     //backward: E, S, SE, SW
      var r2 = y * n;
      for(x = n - 1; x >= 0; x--){
        i = r2 + x;
        var v2 = d[i];
        if(x < n - 1         && d[i + 1] + A < v2) v2 = d[i + 1] + A;
        if(y < n - 1){
          if(d[i + n] + A < v2) v2 = d[i + n] + A;
          if(x < n - 1 && d[i + n + 1] + B < v2) v2 = d[i + n + 1] + B;
          if(x > 0     && d[i + n - 1] + B < v2) v2 = d[i + n - 1] + B;
        }
        d[i] = v2;
      }
    }
    return d;
  }

  //Separable box blur, two iterations (≈ tent kernel), radius k cells, edge-clamped
  //sliding window. Returns a new grid; src untouched.
  function _blur(src, n, k){
    var a = src.slice(), b = new Float32Array(n * n);
    for(var it = 0; it < 2; it++){
      var x, y, sum, cnt, add, rem;
      for(y = 0; y < n; y++){                        //horizontal a → b
        var row = y * n;
        sum = 0; cnt = 0;
        for(x = 0; x <= k && x < n; x++){ sum += a[row + x]; cnt++; }
        for(x = 0; x < n; x++){
          b[row + x] = sum / cnt;
          add = x + k + 1; rem = x - k;
          if(add < n){ sum += a[row + add]; cnt++; }
          if(rem >= 0){ sum -= a[row + rem]; cnt--; }
        }
      }
      for(x = 0; x < n; x++){                        //vertical b → a
        sum = 0; cnt = 0;
        for(y = 0; y <= k && y < n; y++){ sum += b[y * n + x]; cnt++; }
        for(y = 0; y < n; y++){
          a[y * n + x] = sum / cnt;
          add = y + k + 1; rem = y - k;
          if(add < n){ sum += b[add * n + x]; cnt++; }
          if(rem >= 0){ sum -= b[rem * n + x]; cnt--; }
        }
      }
    }
    return a;
  }

  ALand.runtime.terrain.ShoreBake = {
    run: function(opts){
      var h = opts.heights, n = opts.n | 0;
      if(!h || !n) return null;
      var P = opts.params || {};
      var beachW = +P.beachWidth > 0 ? +P.beachWidth : 40;
      var slopeT = Math.tan((+P.beachSlope > 0 ? +P.beachSlope : 3) * Math.PI / 180);
      var shelfW = +P.shelfWidth > 0 ? +P.shelfWidth : 120;
      var shelfD = +P.shelfDepth > 0 ? +P.shelfDepth : 10;
      var feather = (P.feather != null ? +P.feather : 0.4);
      if(feather < 0.02) feather = 0.02; else if(feather > 0.95) feather = 0.95;
      var silt = (P.silt != null ? +P.silt : 0.35);
      if(silt < 0) silt = 0; else if(silt > 1) silt = 1;
      var siltReach = +P.siltReach > 0 ? +P.siltReach : 60;
      var seaN = +opts.seaN;
      var vScale = +opts.vScale || 1;
      var cellM = opts.worldX / n;
      var i, N = n * n;

      //Water mask + shoreline existence check.
      var wet = new Uint8Array(N);
      var wetCount = 0;
      for(i = 0; i < N; i++){ if(h[i] < seaN){ wet[i] = 1; wetCount++; } }
      if(wetCount === 0 || wetCount === N) return null;      //no shoreline anywhere
      //Lake mode: keep only the seed's connected basin. (If the basin leaks below
      //this level toward the ocean, the flood follows the leak — honest feedback
      //that the lake isn't contained at this height.)
      if(opts.seed){
        var sx = opts.seed.x | 0, sy = opts.seed.y | 0;
        if(sx < 0 || sy < 0 || sx >= n || sy >= n || !wet[sy * n + sx]) return null;
        var basin = new Uint8Array(N);
        var stack = [sy * n + sx];
        basin[sy * n + sx] = 1;
        wetCount = 1;
        while(stack.length){
          var c = stack.pop();
          var cx = c % n, cy = (c - cx) / n;
          if(cx > 0     && wet[c - 1] && !basin[c - 1]){ basin[c - 1] = 1; stack.push(c - 1); wetCount++; }
          if(cx < n - 1 && wet[c + 1] && !basin[c + 1]){ basin[c + 1] = 1; stack.push(c + 1); wetCount++; }
          if(cy > 0     && wet[c - n] && !basin[c - n]){ basin[c - n] = 1; stack.push(c - n); wetCount++; }
          if(cy < n - 1 && wet[c + n] && !basin[c + n]){ basin[c + n] = 1; stack.push(c + n); wetCount++; }
        }
        wet = basin;
      }
      if(opts.onProgress) opts.onProgress(0.15);

      var dist = _chamfer(wet, n, cellM);
      if(opts.onProgress) opts.onProgress(0.55);

      //Silt target: the floor smoothed at siltReach. Blurring the whole grid is
      //fine — near the shoreline the silt weight ramps to 0, so land heights
      //bleeding into the smoothed copy never reach the applied result.
      var smoothed = silt > 0 ? _blur(h, n, Math.max(1, Math.round(siltReach / cellM))) : null;
      if(opts.onProgress) opts.onProgress(0.75);

      //Profile + blend. Both targets are heights RELATIVE to sea level in meters,
      //0 at the waterline, converted to normalized against the terrain. The sand
      //coverage weight rides the same loop: onshore it IS the height-blend weight
      //(sand exactly where the beach plane dominates), offshore it fades out over
      //the first 70% of the shelf.
      var delta = new Float32Array(N);
      var cov = new Float32Array(N);
      var shoreline = 0;
      var invV = 1 / vScale;
      for(i = 0; i < N; i++){
        var d = dist[i];
        var isWet = wet[i];
        if(!isWet && d >= beachW) continue;                  //dry land beyond the beach
        if(d <= cellM) shoreline++;
        var nv;
        if(isWet){
          var a = d / shelfW;
          var base = h[i];
          if(a < 1){                                         //shelf band
            var w = 1 - smoothstep01(1 - feather, 1, a);
            cov[i] = 1 - smoothstep01(0, 0.7, a);
            base = base + (seaN + (-shelfD * Math.pow(a, 1.4)) * invV - base) * w;
          }
          if(smoothed){                                      //silt: the WHOLE wet region
            var ws = silt * smoothstep01(0, 1, a < 1 ? a : 1);
            var sv = smoothed[i];
            //Deposition beats abrasion: hollows (floor below the smoothed surface)
            //fill ~2× harder than peaks shave. The factor flips exactly where
            //sv == base, where the pulled term is 0 — continuous by construction.
            ws *= (sv > base) ? 1.35 : 0.7;
            if(ws > 1) ws = 1;
            base = base + (sv - base) * ws;
          }
          nv = base;
        } else {                                             //beach band
          var wb = 1 - smoothstep01(1 - feather, 1, d / beachW);
          cov[i] = wb;
          nv = h[i] + (seaN + (d * slopeT) * invV - h[i]) * wb;
        }
        if(nv < 0) nv = 0; else if(nv > 1) nv = 1;
        delta[i] = nv - h[i];
      }
      if(opts.onProgress) opts.onProgress(1);
      return { delta: delta, cov: cov, shoreline: shoreline };
    }
  };

})();
