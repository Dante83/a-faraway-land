//PathSolve — the Paths chunk's route solver: authored control points in, a buildable
//route out. Pure compute (no DOM/THREE/director — plain arrays + callbacks), so it runs
//headless under Node in tests/test-paths and could ride a Worker later like WaterSolve.
//
//A route is a spline over the terrain that ALSO shapes the terrain under itself:
//  solve()          — densify the control polyline (core/curve Catmull-Rom), sample the
//                     ground, derive a GRADE-LIMITED height profile (the "roadbed": cuts
//                     small rises, fills small dips, anchored to the ground at both ends),
//                     tangent frames, and state spans (surface | stairs | bridge — the
//                     classifier runs now; stairs/bridge SHAPING is a later round).
//  rasterizeCarve() — the roadbed as a region-scoped height-delta grid (world units),
//                     flat across the route width, feathered to zero at the shoulders.
//                     The editor stores it as a bake asset + 'bake' op (erosion's path).
//  ribbonSampler()  — distance-to-centerline coverage weight fn for the texture ribbon,
//                     masked off under bridge decks (a deck's shadow is not a road).
//  layoutKit()      — deterministic mesh-kit walk: ordered pieces laid end-to-end along
//                     arc length, seated on the PROFILE (not the raw ground).
//
//The grade-limited profile is two Lipschitz envelopes (distance-transform style, O(n)):
//  cut  U[i] = min over j of (g[j] + maxSlope·|s_i−s_j|)   — largest profile ≤ ground
//  fill L[i] = max over j of (g[j] − maxSlope·|s_i−s_j|)   — smallest profile ≥ ground
//profile = (U+L)/2 → balanced cut/fill, |dy/ds| ≤ maxSlope everywhere. Endpoints are
//then pulled back onto the ground with a decaying correction so a route always MEETS
//the terrain where it starts and ends.
//
//Classic ES5. Uses ALand.core.curve for densification (THREE-free, Node-safe).

ALand.runtime = ALand.runtime || {};
ALand.runtime.terrain = ALand.runtime.terrain || {};

(function(){

  var DEFAULTS = {
    widthM: 3,           //walkable surface width (metres)
    //BALLAST TROUGH, for routes that lay a mesh kit: the carve sinks the ground this much
    //further under the kit's footprint, so a thin ballast slab sits ABOVE the terrain instead
    //of being poked through by it (and by its materials' displacement relief). Full depth
    //across troughWidthM, smoothstepping back to grade over troughFeatherM — sized by the
    //editor to end inside the ballast's own edges, so the cut is never seen. 0 = none. Only
    //the GROUND moves: the mesh still sits on `y + surfaceOffsetM`, so the trough is the gap
    //between them (troughDepthAt).
    troughM: 0,
    troughWidthM: 0,
    troughFeatherM: 0.5,
    featherM: 2,         //carve shoulder: metres beyond the half-width to blend back to ground
    //Where the finished surface sits relative to the roadbed profile, SIGNED. Negative =
    //recessed (a dirt path worn into a hollow, which is what every route used to be);
    //positive = raised (a road or sidewalk crowned above grade on its own bed). This is a
    //surface TREATMENT laid on top of the solved profile, not part of it — the earthworks
    //budgets above shape the profile, this rides it — so a deliberate raise is never eaten
    //by maxFillM and a deliberate sink never spends cut budget.
    surfaceOffsetM: -0.08,
    carveDepthM: 0.08,   //LEGACY: a def with no surfaceOffsetM reads -carveDepthM (see _params)
    //Width of the earthworks bank either side of the surface: the cut bank when recessed,
    //the embankment when raised. Null falls back to featherM — which is ALSO the ribbon's
    //paint blend, so old routes keep their exact shoulder while new ones can shape a wide
    //embankment without smearing paint that far out.
    shoulderM: null,
    //How far from each end the road peters OUT instead of stopping dead. A route used to end
    //on a blunt cross-section: full-width cobbles one row, bare grass the next. Over this
    //distance the paint fades, the carve relaxes back to untouched ground, and the surface
    //dives under the terrain — so the road runs out beneath the grass instead of being
    //guillotined. 0 disables it. A closed route has no ends and ignores it entirely.
    endFadeM: 3,
    maxGradePct: 8,      //profile grade limit (%): 0 = hug the ground exactly
    //Earthworks budgets — ASYMMETRIC, because paths mostly SINK: you dig a bench and feet
    //wear the dirt away; nobody hauls much dirt IN. Cutting is cheap (a deep bench through
    //a rise is believable), filling is precious (an embankment reads as "we piled dirt
    //under the road"). Terrain steeper than the grade limit can absorb within these
    //budgets goes best-effort (the stairs/bridge states own those spans).
    maxCutM: 4,          //how deep the roadbed may cut below the ground
    maxFillM: 1.2,       //how high it may fill above the ground (small — see above)
    maxCutFillM: null,   //legacy symmetric budget: when set, overrides BOTH of the above
    //How the roadbed sits between the cut envelope (largest grade-limited profile UNDER
    //the ground) and the fill envelope (smallest one OVER it). 0.5 = balanced midpoint;
    //higher = prefer cutting. The default leans hard into cut for the worn-path look.
    cutBias: 0.75,
    //State classification is OPT-IN per state. Bridges default OFF: the gap test below is
    //a local one, and on rolling ground every ordinary dale clears it — a road across
    //grassland came back as five viaducts. A deck is also a promise of GEOMETRY (the
    //editor only enables this when the route's kit actually has bridge bits); without one
    //the surface just flies. Stairs default ON — they only fire above stairsGradePct and
    //terracing a 45% slope is what you wanted anyway.
    autoBridge: false,
    autoStairs: true,
    stairsGradePct: 45,  //ground steeper than this (sustained) classifies a stairs span
    bridgeClearM: 2.5,   //a gap must drop this far below the deck line to warrant a bridge
    maxDeckM: 120,       //longest single bridge leap the gap-finder will propose
    stepRiseM: 0.17,     //stairs: riser height the span's climb quantizes into (treads = flats)
    pierSpacingM: 12,    //bridge: roughly how far apart piers stand (needs a Pier bit in the kit)
    //The Stairs / Bridge tools: 'stairs' | 'bridge' makes the WHOLE route that one state (see
    //solve). null = the road's own auto-detection.
    forceState: null,
    stepM: 2,            //centerline sample spacing (metres)
    maxSamples: 4096     //centerline sample budget (a 4 km route still samples ≈ every metre)
  };

  //Merge opts over DEFAULTS (shallow; missing/NaN falls back), then migrate the legacy
  //carve depth. Routes authored before the surface offset was signed carry only
  //carveDepthM (always an INDENT, i.e. downward), so a def that names carveDepthM without
  //surfaceOffsetM means -carveDepthM. An explicit surfaceOffsetM always wins. This is the
  //ONE place the migration lives, so live solves, packSolve round-trips and old saves all
  //land on the same bed — unpackSolve runs its stored params back through here.
  function _params(p){
    var out = {}, k, gave = {};
    for(k in DEFAULTS) if(DEFAULTS.hasOwnProperty(k)) out[k] = DEFAULTS[k];
    if(p) for(k in p) if(p.hasOwnProperty(k) && p[k] != null && !(typeof p[k] === 'number' && isNaN(p[k]))){ out[k] = p[k]; gave[k] = 1; }
    if(!gave.surfaceOffsetM && gave.carveDepthM) out.surfaceOffsetM = -out.carveDepthM;
    //Keep the legacy field consistent with the offset so anything still reading
    //carveDepthM (an old packed solve replayed by an old build) sees the sunken depth.
    out.carveDepthM = out.surfaceOffsetM < 0 ? -out.surfaceOffsetM : 0;
    if(out.shoulderM == null || !(out.shoulderM > 0)) out.shoulderM = out.featherM;
    return out;
  }

  //Densify control points ([{x,y,z}]) into an ~stepM-spaced centerline. 'curve' runs the
  //shared centripetal Catmull-Rom (core/curve); 'line' walks the straight segments. Both
  //return [[x,y,z], …] including both endpoints.
  function _densify(points, curveKind, stepM, cap, closed){
    var raw = [], i;
    for(i = 0; i < points.length; i++) raw.push([points[i].x, points[i].y || 0, points[i].z]);
    if(curveKind === 'curve' && raw.length >= 3){
      return ALand.core.curve.catmullRom(raw, stepM, cap, closed);
    }
    var out = [];
    //A closed polyline walks one extra segment, last → first, and ends back on the start.
    //(nSegs, not nSeg — the inner subdivision count below already owns that name, and `var`
    //is function-scoped, so sharing it silently rewrites this loop's bound mid-flight.)
    var nSegs = (closed && raw.length >= 3) ? raw.length : raw.length - 1;
    for(i = 0; i < nSegs; i++){
      var a = raw[i], b = raw[(i + 1) % raw.length];
      var dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
      var len = Math.sqrt(dx * dx + dy * dy + dz * dz);
      var nSeg = Math.max(1, Math.ceil(len / stepM));
      for(var k = 0; k < nSeg; k++){
        var t = k / nSeg;
        out.push([a[0] + dx * t, a[1] + dy * t, a[2] + dz * t]);
      }
    }
    out.push(((closed && raw.length >= 3) ? raw[0] : raw[raw.length - 1]).slice());
    return out;
  }

  //Point→segment distance² helper (xz plane). Writes the closest-point params into `hit`:
  //  hit.t (0..1 along the segment), hit.d2.
  function _segDist2(px, pz, ax, az, bx, bz, hit){
    var dx = bx - ax, dz = bz - az;
    var len2 = dx * dx + dz * dz;
    var t = len2 > 1e-12 ? ((px - ax) * dx + (pz - az) * dz) / len2 : 0;
    if(t < 0) t = 0; else if(t > 1) t = 1;
    var cx = ax + dx * t - px, cz = az + dz * t - pz;
    hit.t = t; hit.d2 = cx * cx + cz * cz;
  }

  //Spatial bins over the centerline SEGMENTS (i → i+1), so per-texel nearest-segment
  //queries stay O(candidates in one bin) instead of O(n). Each segment is filed into every
  //bin within `reach` of it, so any point within `reach` of a segment finds it in its own bin.
  //Numeric bin key: exact while |bz| < 2^20 bins, i.e. any world under ~8000 km at the 8 m floor.
  var BIN_KEY_STRIDE = 2097152;
  function _binSegments(sv, reach){
    var bin = Math.max(8, reach * 2);
    var map = new Map(), i;
    for(i = 0; i < sv.n - 1; i++){
      var x0 = Math.min(sv.x[i], sv.x[i + 1]), x1 = Math.max(sv.x[i], sv.x[i + 1]);
      var z0 = Math.min(sv.z[i], sv.z[i + 1]), z1 = Math.max(sv.z[i], sv.z[i + 1]);
      var bx0 = Math.floor((x0 - reach) / bin), bx1 = Math.floor((x1 + reach) / bin);
      var bz0 = Math.floor((z0 - reach) / bin), bz1 = Math.floor((z1 + reach) / bin);
      for(var bz = bz0; bz <= bz1; bz++){
        for(var bx = bx0; bx <= bx1; bx++){
          var k = bx * BIN_KEY_STRIDE + bz, list = map.get(k);
          if(list) list.push(i); else map.set(k, [i]);
        }
      }
    }
    var hit = { t: 0, d2: 0 };
    return {
      bin: bin,
      //Nearest segment to (wx,wz) WITHIN REACH. Returns null when nothing is, else
      //{ i, t, d } (segment index, param along it, distance); a farther result may come back
      //too, and every caller rejects d > reach.
      //
      //ONE BIN, NOT THE 3×3 AROUND IT. A segment is filed into every bin its bbox touches
      //grown by `reach`, so any segment within reach of a point is already in that point's
      //own bin — the neighbours could only ever add segments the caller throws away. This is
      //the per-texel inner loop of the fromRoutes texture fold (TextureCompositor
      //_routesCoverage, every streamed splat tile inside a route's AABB), where nine
      //string-keyed lookups per texel were multi-second stalls while flying over a road.
      nearest: function(wx, wz){
        var list = map.get(Math.floor(wx / bin) * BIN_KEY_STRIDE + Math.floor(wz / bin));
        if(!list) return null;
        var bi = -1, bt = 0, bd2 = Infinity;
        for(var q = 0; q < list.length; q++){
          var i = list[q];
          _segDist2(wx, wz, sv.x[i], sv.z[i], sv.x[i + 1], sv.z[i + 1], hit);
          if(hit.d2 < bd2){ bi = i; bt = hit.t; bd2 = hit.d2; }
        }
        if(bi < 0) return null;
        return { i: bi, t: bt, d: Math.sqrt(bd2) };
      },
      //Could any point in this world rect be within reach of a segment? False only when every
      //bin the rect touches is empty (exact by the filing rule above); conservatively true
      //when the rect spans too many bins to be worth scanning.
      anyIn: function(minX, minZ, maxX, maxZ){
        var bx0 = Math.floor(minX / bin), bx1 = Math.floor(maxX / bin);
        var bz0 = Math.floor(minZ / bin), bz1 = Math.floor(maxZ / bin);
        if((bx1 - bx0 + 1) * (bz1 - bz0 + 1) > 256) return true;
        for(var bz = bz0; bz <= bz1; bz++){
          for(var bx = bx0; bx <= bx1; bx++){
            if(map.has(bx * BIN_KEY_STRIDE + bz)) return true;
          }
        }
        return false;
      }
    };
  }

  //Arc position on a closed solve, wrapped into [0, length). Open routes pass through.
  function _wrapAt(sv, at){
    if(!sv.closed || !(sv.length > 0)) return at;
    at = at % sv.length;
    return at < 0 ? at + sv.length : at;
  }

  //How much of the ballast trough applies at lateral distance `d` from the centreline, 0..1.
  function _troughT(P, d){
    if(!(P.troughM > 0)) return 0;
    var full = (P.troughWidthM || 0) / 2, f = P.troughFeatherM > 0 ? P.troughFeatherM : 0.5;
    if(d <= full) return 1;
    var t = 1 - (d - full) / f;
    if(t <= 0) return 0;
    return t * t * (3 - 2 * t);
  }

  //Interpolate a per-sample array at segment (i, t).
  function _lerpAt(arr, i, t){ return arr[i] + (arr[i + 1] - arr[i]) * t; }

  //Locate arc position `at` in a solve's s[] (binary search) → { i, t }.
  function _locate(sv, at){
    if(at <= 0) return { i: 0, t: 0 };
    if(at >= sv.length) return { i: sv.n - 2, t: 1 };
    var lo = 0, hi = sv.n - 1;
    while(hi - lo > 1){ var mid = (lo + hi) >> 1; if(sv.s[mid] <= at) lo = mid; else hi = mid; }
    var span = sv.s[hi] - sv.s[lo] || 1;
    return { i: lo, t: (at - sv.s[lo]) / span };
  }

  //Ground-weight mask for bridge spans: 1 where the route meets the earth, 0 under a
  //deck, crossfading over BR_FEATHER metres either side of each span boundary so the
  //abutment blends instead of stepping. THE one place "is this stretch airborne?" is
  //answered — the carve and the texture ribbon must agree, or the ground under a deck
  //ends up painted like a road while being shaped like a gully (which is exactly what
  //it did before ribbonSampler learned about spans).
  //Floor on how far a junction anchor's correction is spread along the route. Long enough that
  //a metre-odd of reconciliation is a ramp rather than a step; short enough that a junction
  //does not restate the whole road's profile. Bigger corrections buy more length — see below.
  var ANCHOR_DECAY_M = 14;

  var BR_FEATHER = 2;
  function _bridgeMask(spans){
    var bridges = [];
    for(var i = 0; i < (spans || []).length; i++){
      if(spans[i].state === 'bridge') bridges.push(spans[i]);
    }
    if(!bridges.length) return function(){ return 1; };
    return function(at){
      var wgt = 1;
      for(var b = 0; b < bridges.length; b++){
        var d0 = at - bridges[b].s0, d1 = bridges[b].s1 - at;
        if(d0 > -BR_FEATHER && d1 > -BR_FEATHER){
          var edge = Math.min(d0, d1);                      //distance INTO the span (− = outside)
          var t = 1 - Math.max(0, Math.min(1, (edge + BR_FEATHER) / (2 * BR_FEATHER)));
          if(t < wgt) wgt = t;
        }
      }
      return wgt;
    };
  }

  //How sharply a road's surface out-votes a neighbour's shoulder when two corridors overlap.
  //Not a look knob: it is set by the requirement that a road's own top stays at its own bed. At
  //8, a full surface against a mid-shoulder resolves 99.6% to the surface (4 mm on a 1 m bed
  //difference — under the carve grid's own precision), while two shoulders of equal weight still
  //meet exactly halfway. Lower it and roads steal each other's surfaces; raise it and nothing
  //improves, because the case it governs is already resolved.
  var ARBITRATE_P = 8;

  //ONE definition of the carve's cross-section falloff: full cut out to the road's edge plus
  //one grid cell (see the plateau note in rasterizeCarve), then a smoothstepped shoulder.
  //rasterizeCarve writes it and carveWeight reports it; a copy in either would put a seam
  //exactly where two roads have to agree.
  function _carveT(d, halfW, plateau, feather){
    var t = d <= halfW + plateau ? 1 : 1 - (d - halfW - plateau) / feather;
    if(t <= 0) return 0;
    if(t >= 1) return 1;
    return t * t * (3 - 2 * t);
  }

  //Each control point's arc position (the nearest densified sample, searched FORWARD from the
  //previous node so a route that crosses itself cannot send a node back to the wrong pass) with
  //its sink. Null when no node has one — the common case costs nothing downstream.
  function _nodeSinks(points, x, z, s, n){
    var any = false, k;
    for(k = 0; k < points.length; k++) if(points[k] && points[k].sink) any = true;
    if(!any) return null;
    var out = [], from = 0;
    for(k = 0; k < points.length; k++){
      var p = points[k], best = from, bd = Infinity;
      for(var i = from; i < n; i++){
        var dx = x[i] - p.x, dz = z[i] - p.z, d = dx * dx + dz * dz;
        if(d < bd){ bd = d; best = i; }
      }
      out.push([+s[best].toFixed(3), +(p.sink || 0)]);
      from = best;
    }
    return out;
  }

  var PathSolve = {
    DEFAULTS: DEFAULTS,

    //fn(at) → the per-node sink at arc position `at` (metres; + deeper), linear between nodes
    //and held past the ends. Returns null for a route with no per-node sink, so callers can skip
    //the per-vertex call entirely.
    nodeSinkAt: function(sv){
      var ns = sv && sv.params && sv.params.nodeSinks;
      if(!ns || !ns.length) return null;
      return function(at){
        if(at <= ns[0][0]) return ns[0][1];
        for(var i = 1; i < ns.length; i++){
          if(at <= ns[i][0]){
            var span = ns[i][0] - ns[i - 1][0];
            return span > 1e-6 ? ns[i - 1][1] + (ns[i][1] - ns[i - 1][1]) * (at - ns[i - 1][0]) / span : ns[i][1];
          }
        }
        return ns[ns.length - 1][1];
      };
    },

    //Solve one route.
    //  opts = { points:[{x,y,z}], curve:'curve'|'line', sampleHeight(x,z)→worldY,
    //           params:{ widthM, featherM, carveDepthM, maxGradePct, … } }
    //Returns { n, s, x, z, ground, y, tanX, tanZ, spans, length, params } — all Float32
    //per-sample arrays over the densified centerline; y is the roadbed profile.
    solve: function(opts){
      var P = _params(opts.params);
      //A CLOSED route is a loop: it has no ends to anchor, its grade envelopes wrap, and its
      //arc length is a full perimeter that the surface tiling has to divide evenly.
      var closed = !!opts.closed && (opts.points || []).length >= 3;
      var pts = _densify(opts.points || [], opts.curve || 'curve', P.stepM, P.maxSamples, closed);
      var n = pts.length;
      if(n < 2) return null;
      var x = new Float32Array(n), z = new Float32Array(n), s = new Float32Array(n);
      var g = new Float32Array(n), off = new Float32Array(n), i;
      //Control-point y is an AUTHORED VERTICAL OFFSET (default 0 = on the ground): the
      //densifier interpolates it along the spline, and it's added onto the roadbed at
      //the very end — after grade limiting, budgets and anchoring — so "raise this
      //stretch a bit" is an override the solver never argues with.
      for(i = 0; i < n; i++){ x[i] = pts[i][0]; z[i] = pts[i][2]; off[i] = pts[i][1]; }
      for(i = 1; i < n; i++){
        var dx = x[i] - x[i - 1], dz = z[i] - z[i - 1];
        s[i] = s[i - 1] + Math.sqrt(dx * dx + dz * dz);
      }
      var length = s[n - 1];
      if(length < 1e-3) return null;
      //PER-NODE SINK → a profile along the arc ([[s, metres], …] in P.nodeSinks, read back by
      //PathSolve.nodeSinkAt). It rides in params because params is what packSolve ships, so a
      //build lays the same stones the editor did. Only kit PIECES read it — not the carve, not
      //the bed — so it is a placement tweak, never an earthworks change.
      P.nodeSinks = _nodeSinks(opts.points || [], x, z, s, n);
      for(i = 0; i < n; i++) g[i] = opts.sampleHeight(x[i], z[i]);

      //Grade-limited roadbed: two O(n) Lipschitz envelopes (see header), blended by
      //cutBias — the worn-path default digs into rises far more than it banks over dips.
      var maxSlope = Math.max(0, P.maxGradePct) / 100;
      var y = new Float32Array(n);
      var bridgeAt = null;
      if(maxSlope <= 0){
        y.set(g);                            //grade limit off → the roadbed IS the ground
      } else {
        var U = Float64Array.from(g), Lo = Float64Array.from(g);
        //ON A LOOP THE ENVELOPES MUST WRAP. These sweeps are a distance transform: each pass
        //propagates a constraint forward, and the backward pass brings it home. On an open
        //route that is the whole story, but on a loop a rise just past the seam has to
        //constrain the samples just BEFORE it, and a one-pass sweep never carries a
        //constraint across s=0 — the profile would meet itself at a step exactly where the
        //route is meant to be seamless.
        //
        //Sweeping the array THREE TIMES round and keeping the middle lap gives periodicity
        //for free: by the time the middle lap runs, every constraint has already travelled a
        //full perimeter from either direction. Still O(n), still the same two sweeps, and it
        //reduces to the existing behaviour exactly when the route is open (laps = 1).
        //⚠ THE SEAM SAMPLE IS A DUPLICATE. A closed densification ends ON its start point, so
        //index n−1 and index 0 are the same place. The sample BEFORE 0 is therefore n−2, not
        //n−1 — wrapping to n−1 makes index 0 its own predecessor, the closing step never gets
        //constrained at all, and the grade cap silently fails on exactly one step: the seam.
        //`m` is the count of DISTINCT samples, and the duplicate is restored at the end.
        var m = closed ? n - 1 : n;
        var seamDs = closed ? (s[n - 1] - s[n - 2]) : 0;   //length of the closing step
        if(closed){
          for(var lap = 0; lap < 3; lap++){
            for(i = 0; i < m; i++){
              var ip = (i === 0) ? m - 1 : i - 1;
              var up = maxSlope * ((i === 0) ? seamDs : (s[i] - s[i - 1]));
              if(U[i] > U[ip] + up) U[i] = U[ip] + up;
              if(Lo[i] < Lo[ip] - up) Lo[i] = Lo[ip] - up;
            }
            for(i = m - 1; i >= 0; i--){
              var iq = (i === m - 1) ? 0 : i + 1;
              var dn = maxSlope * ((i === m - 1) ? seamDs : (s[i + 1] - s[i]));
              if(U[i] > U[iq] + dn) U[i] = U[iq] + dn;
              if(Lo[i] < Lo[iq] - dn) Lo[i] = Lo[iq] - dn;
            }
          }
          U[n - 1] = U[0]; Lo[n - 1] = Lo[0];
        } else {
          for(i = 1; i < n; i++){
            var up2 = maxSlope * (s[i] - s[i - 1]);
            if(U[i] > U[i - 1] + up2) U[i] = U[i - 1] + up2;
            if(Lo[i] < Lo[i - 1] - up2) Lo[i] = Lo[i - 1] - up2;
          }
          for(i = n - 2; i >= 0; i--){
            var dn2 = maxSlope * (s[i + 1] - s[i]);
            if(U[i] > U[i + 1] + dn2) U[i] = U[i + 1] + dn2;
            if(Lo[i] < Lo[i + 1] - dn2) Lo[i] = Lo[i + 1] - dn2;
          }
        }
        var bias = Math.max(0, Math.min(1, P.cutBias != null ? P.cutBias : 0.75));
        for(i = 0; i < n; i++) y[i] = bias * U[i] + (1 - bias) * Lo[i];
        //Bridge detection is LOCAL gap-finding, not envelope arithmetic. The raw fill
        //envelope is a Lipschitz cone dragged up by DISTANT peaks — near any big hill,
        //"fill demand is huge" holds across whole basins, and the first browser test
        //duly proposed a kilometre of deck gliding slowly back to the ground. A real
        //bridge instead wants a LIP: a falling edge whose terrain drops ≥ bridgeClearM
        //below the straight deck line and comes back UP to a landing — a flat-or-crest
        //sample within maxDeckM arc length and ~2·clear of the take-off height. The
        //chord test keeps the deck honest: real air at the deepest point, and nothing
        //rising up through it.
        //
        //Each accepted gap is its OWN deck, so bridgeAt stores a 1-based DECK ID, not a
        //flag. Two back-to-back gullies used to produce one contiguous run of set flags;
        //the run-length merge below fused them into a single span and the chord shaping
        //then flew the roadbed straight over the crest between them — that is how a
        //greenfield road ended up with a 277 m "bridge" against its own 154 m Max Deck.
        //With ids, spans break where the deck changes and each chord anchors on its own
        //rims. The scan also resumes PAST the landing so two decks can't both claim (and
        //overwrite each other on) the rim sample they meet at.
        bridgeAt = P.autoBridge === true ? new Uint16Array(n) : null;
        var deckId = 0;
        var maxDeck = P.maxDeckM != null ? P.maxDeckM : 120;
        var clearM = P.bridgeClearM;
        var iC = 0;
        while(bridgeAt && iC < n - 2){
          if(!(g[iC + 1] < g[iC] - 1e-3)){ iC++; continue; }   //not a falling edge
          var landed = -1;
          for(var kk = iC + 1; kk < n && s[kk] - s[iC] <= maxDeck; kk++){
            if(g[kk] > g[iC] + 1) break;                       //wall above the take-off
            var flatMax = g[kk] >= g[kk - 1] - 1e-3 && (kk + 1 >= n || g[kk] >= g[kk + 1] - 1e-3);
            if(!flatMax || g[kk] < g[iC] - 2 * clearM) continue;
            var maxUnder = 0, minOver = 1e9, gMin = 1e9, cLen = (s[kk] - s[iC]) || 1;
            for(var jj = iC + 1; jj < kk; jj++){
              var cy = g[iC] + (g[kk] - g[iC]) * ((s[jj] - s[iC]) / cLen) - g[jj];
              if(cy > maxUnder) maxUnder = cy;
              if(cy < minOver) minOver = cy;
              if(g[jj] < gMin) gMin = g[jj];
            }
            //A deck crosses a HOLE: the interior must dip below BOTH ends, or a chord
            //grazing down a hillside ("ski-jump" to flat ground) would qualify.
            if(maxUnder >= clearM && minOver > -0.5 &&
               gMin < Math.min(g[iC], g[kk]) - 0.5 * clearM){ landed = kk; break; }
          }
          if(landed > 0){
            deckId++;
            for(var mm = iC; mm <= landed; mm++) bridgeAt[mm] = deckId;
            iC = landed + 1;                                   //past the rim — decks stay separate
          } else iC++;
        }
        //Earthworks budgets: on terrain the grade limit can't absorb, the raw envelope
        //drifts arbitrarily far from the ground (a 30% climb with an 8% limit floats the
        //roadbed tens of metres). Clamp asymmetrically — deep cuts read as benches worn
        //into the land, tall fills read as fake dirt pedestals, so fill is much tighter.
        //Grade goes best-effort where the clamp bites (stairs/switchbacks own it later).
        var cutBudget = Math.max(0, P.maxCutFillM != null ? P.maxCutFillM : P.maxCutM);
        var fillBudget = Math.max(0, P.maxCutFillM != null ? P.maxCutFillM : P.maxFillM);
        for(i = 0; i < n; i++){
          var dev = y[i] - g[i];
          if(dev > fillBudget) y[i] = g[i] + fillBudget;
          else if(dev < -cutBudget) y[i] = g[i] - cutBudget;
        }
        //Anchor the ends to the ground with a decaying correction (a route must meet the
        //terrain where it starts/ends; mid-route the envelopes own the shape).
        //
        //A LOOP HAS NO ENDS, so it gets none of this. Anchoring a closed route would drag
        //the profile toward the ground on both sides of an arbitrary seam and put a visible
        //dent in a road that is supposed to run round without a start.
        var anchor = closed ? 0 : Math.min(length / 2, 30);
        var c0 = g[0] - y[0], c1 = g[n - 1] - y[n - 1];
        if(anchor > 1e-3){
          for(i = 0; i < n; i++){
            var w0 = 1 - s[i] / anchor, w1 = 1 - (length - s[i]) / anchor;
            if(w0 > 0) y[i] += c0 * w0;
            if(w1 > 0) y[i] += c1 * w1;
          }
        }
        //Soften the clamp/anchor creases: two 3-sample box passes. Endpoints are pinned on an
        //open route (they are anchored to the ground and must stay there); on a loop the
        //filter wraps instead, or the one sample at the seam keeps a crease the whole point
        //of closing the route was to remove.
        for(var pass = 0; pass < 2; pass++){
          if(closed){
            //Same duplicate-seam rule as the envelopes: smooth the m DISTINCT samples with
            //modular neighbours, then restore the duplicate.
            var mS = n - 1, firstS = y[0], prevC = y[mS - 1];
            for(i = 0; i < mS; i++){
              var curC = y[i];
              y[i] = (prevC + curC + (i === mS - 1 ? firstS : y[i + 1])) / 3;
              prevC = curC;
            }
            y[n - 1] = y[0];              //the seam is one place; keep it one value
          } else {
            var prev = y[0];
            for(i = 1; i < n - 1; i++){
              var cur = y[i];
              y[i] = (prev + cur + y[i + 1]) / 3;
              prev = cur;
            }
          }
        }
        //Re-clamp: smoothing across steep gully/bench walls averages the roadbed back
        //OUTSIDE the budgets (an 80% wall lifts a smoothed point ~a metre over the fill
        //cap — the very embankment the budget exists to forbid). The budgets are hard.
        for(i = 0; i < n; i++){
          var dev2 = y[i] - g[i];
          if(dev2 > fillBudget) y[i] = g[i] + fillBudget;
          else if(dev2 < -cutBudget) y[i] = g[i] - cutBudget;
        }
      }
      //Authored per-node offsets last — an explicit "this stretch rises/sinks" the
      //grade/budget machinery must never eat (see the header note on control-point y).
      for(i = 0; i < n; i++) if(off[i]) y[i] += off[i];

      //Tangent frames (xz, normalized central differences).
      var tanX = new Float32Array(n), tanZ = new Float32Array(n);
      for(i = 0; i < n; i++){
        var i0 = i > 0 ? i - 1 : i, i1 = i < n - 1 ? i + 1 : i;
        var tx = x[i1] - x[i0], tz = z[i1] - z[i0];
        var tl = Math.sqrt(tx * tx + tz * tz) || 1;
        tanX[i] = tx / tl; tanZ[i] = tz / tl;
      }

      //State classification: per-sample, then merged into spans with runts absorbed.
      //Bridge comes from the gap-finder above (null when bridges are off, or when the
      //grade limit is off — an unlimited "hug the terrain" trail never bridges); stairs
      //from sustained ground grade beyond stairsGradePct, unless autoStairs is off.
      var stairsSlope = P.stairsGradePct / 100;
      var wantStairs = P.autoStairs !== false;
      var state = new Uint8Array(n);           //0 surface, 1 stairs, 2 bridge
      for(i = 0; i < n; i++){
        var i0g = i > 0 ? i - 1 : i, i1g = i < n - 1 ? i + 1 : i;
        var gg = Math.abs((g[i1g] - g[i0g]) / ((s[i1g] - s[i0g]) || 1));
        if(bridgeAt && bridgeAt[i]) state[i] = 2;
        else if(wantStairs && gg > stairsSlope) state[i] = 1;
      }
      //Runs break on state AND on deck id: two decks meeting at a shared rim are two
      //bridges, and fusing them would chord straight over that rim (see the gap-finder).
      function _sameRun(a, b){
        if(state[a] !== state[b]) return false;
        return state[a] !== 2 || !bridgeAt || bridgeAt[a] === bridgeAt[b];
      }
      var MIN_RUN = 3, spans = [], runStart = 0;
      for(i = 1; i <= n; i++){
        if(i < n && _sameRun(i, runStart)) continue;
        spans.push({ i0: runStart, i1: i - 1, state: state[runStart],
                     deck: bridgeAt ? bridgeAt[runStart] : 0 });
        runStart = i;
      }
      //Absorb runts into the previous span (or the next, for a leading runt) — but NEVER
      //into a bridge. A deck's boundaries ARE its abutments: stretching one to swallow a
      //stray sample lengthens the chord past the rim ground it was anchored to, and a
      //short surface run between two decks is precisely the rim they share. A runt DECK
      //is demoted instead — a 4 m span over a ditch is a step, not a bridge.
      var merged = [];
      for(i = 0; i < spans.length; i++){
        var sp = spans[i];
        if(sp.i1 - sp.i0 + 1 < MIN_RUN){
          if(sp.state === 2){ sp.state = 0; sp.deck = 0; }
          var prevSp = merged.length ? merged[merged.length - 1] : null;
          if(prevSp && prevSp.state !== 2){ prevSp.i1 = sp.i1; continue; }
          if(i + 1 < spans.length && spans[i + 1].state !== 2){ spans[i + 1].i0 = sp.i0; continue; }
          //Both neighbours are decks (or there are none) — the runt stands on its own.
        }
        if(merged.length && merged[merged.length - 1].state === sp.state &&
           merged[merged.length - 1].deck === sp.deck) merged[merged.length - 1].i1 = sp.i1;
        else merged.push({ i0: sp.i0, i1: sp.i1, state: sp.state, deck: sp.deck });
      }
      //FORCED STATE — the Stairs and Bridge tools. The whole route is ONE span of that state,
      //whatever the ground says: the two ends you drew are the stair landings, or the
      //bridge's abutments. Detection above still ran (it is cheap) and is simply overruled.
      //A loop has no ends to land on, so it is never forced.
      var force = (!closed && (P.forceState === 'stairs' || P.forceState === 'bridge')) ? P.forceState : null;
      if(force) merged = [{ i0: 0, i1: n - 1, state: force === 'bridge' ? 2 : 1, deck: force === 'bridge' ? 1 : 0 }];
      var NAMES = ['surface', 'stairs', 'bridge'], outSpans = [];
      for(i = 0; i < merged.length; i++){
        outSpans.push({ s0: s[merged[i].i0], s1: s[merged[i].i1], state: NAMES[merged[i].state] });
      }

      //STATE SHAPING — the spans now own their stretch of the roadbed:
      //  bridge — the deck CHORDS straight in elevation between the span's boundary
      //           heights (a deck doesn't undulate; the carve skips these spans too,
      //           so the gully below stays a gully).
      //  stairs — the climb QUANTIZES into treads: flats of stepRiseM risers. The carve
      //           digs these terraces into the slope, so everything that conforms to
      //           the ground (strip, kit pieces) inherits real steps.
      //Runs after offsets so authored rises shape the chord/steps like everything else.
      //Bridges go FIRST and re-anchor their chord ends to the RIM GROUND: the roadbed at
      //the rims is envelope-dragged and cut-clamped a full budget below the lip, and a
      //deck takes off from the terrain surface, not from a sunken bench. The end
      //corrections then decay outward along the approaches so the roadbed climbs to
      //meet the abutments instead of stepping up at the span edge. Stairs terrace in a
      //second pass so they read the corrected boundary heights.
      var BR_ANCHOR = 12;
      for(i = 0; i < merged.length; i++){
        var mSpan = merged[i];
        if(mSpan.state !== 2 || mSpan.i1 <= mSpan.i0) continue;
        var iA = mSpan.i0, iB = mSpan.i1;
        var yA = g[iA] + (off[iA] || 0), yB = g[iB] + (off[iB] || 0);
        var cA = yA - y[iA], cB = yB - y[iB];
        var sA = s[iA], sB = s[iB], spanLen = (sB - sA) || 1;
        for(var b = iA; b <= iB; b++) y[b] = yA + (yB - yA) * ((s[b] - sA) / spanLen);
        if(Math.abs(cA) > 1e-6){
          for(var jA = iA - 1; jA >= 0; jA--){
            var wA = 1 - (sA - s[jA]) / BR_ANCHOR;
            if(wA <= 0) break;
            y[jA] += cA * wA;
          }
        }
        if(Math.abs(cB) > 1e-6){
          for(var jB = iB + 1; jB < n; jB++){
            var wB = 1 - (s[jB] - sB) / BR_ANCHOR;
            if(wB <= 0) break;
            y[jB] += cB * wB;
          }
        }
      }
      for(i = 0; i < merged.length; i++){
        var tSpan = merged[i];
        if(tSpan.state !== 1 || tSpan.i1 <= tSpan.i0) continue;
        var tyA = y[tSpan.i0], tyB = y[tSpan.i1];
        var tsA = s[tSpan.i0], tsB = s[tSpan.i1], tLen = (tsB - tsA) || 1;
        var rise = tyB - tyA;
        var nSteps = Math.max(1, Math.ceil(Math.abs(rise) / Math.max(0.05, P.stepRiseM)));
        var stepH = rise / nSteps, treadLen = tLen / nSteps;
        for(var q = tSpan.i0 + 1; q < tSpan.i1; q++){
          var idxStep = Math.min(nSteps - 1, Math.floor((s[q] - tsA) / treadLen));
          y[q] = tyA + idxStep * stepH;
        }
      }
      //Budgets are hard for everything that touches earth — the shaping passes are no
      //exception. A stairs span across a V-shaped gully has ~zero NET rise, so it
      //terraces into a single tread and lays a flat bench at rim height: the roadbed
      //ends up floating over the floor by the whole depth of the hole, which is another
      //way for a road to leave the ground (7 m on the check-profile gully). Re-clamp,
      //skipping only bridges — a deck is the one span that is MEANT to be airborne.
      if(maxSlope > 0){
        var bClamp = new Uint8Array(n);
        for(i = 0; i < merged.length; i++){
          if(merged[i].state !== 2) continue;
          for(var bq = merged[i].i0; bq <= merged[i].i1; bq++) bClamp[bq] = 1;
        }
        for(i = 0; i < n; i++){
          if(bClamp[i]) continue;
          var dev3 = y[i] - (g[i] + (off[i] || 0));
          if(dev3 > fillBudget) y[i] = g[i] + (off[i] || 0) + fillBudget;
          else if(dev3 < -cutBudget) y[i] = g[i] + (off[i] || 0) - cutBudget;
        }
      }

      //── junction anchors ── the LAST word on the roadbed, after grade, budgets, endpoint
      //anchoring and state shaping have all had theirs.
      //
      //Where roads meet they must arrive at ONE height. A trunk benched 4 m into a hillside
      //and a branch starting at grade on the lip above it are each individually correct and
      //together are a 4 m step — the junction cap then spans the gap and reads as a gash. So
      //the junction computes an agreed height and hands it back here as an anchor, and each
      //incident route bends to meet it over `decayM`, exactly as bridge decks re-anchor to
      //their rims.
      //
      //Applied after the budget clamps ON PURPOSE, alongside the authored per-node offsets:
      //both are authored intent, and a junction that the earthworks budget was allowed to
      //veto would simply not be a junction. The correction decays to nothing, so it costs
      //grade only where it is spent.
      //⚠ KEEP THE PRE-ANCHOR PROFILE. This is the roadbed this route arrives at on its OWN —
      //its own earthworks, before any junction told it where to be — and two things downstream
      //have to read it rather than the bent result:
      //  · the ramp length below, which is sized from the error it has to remove; and
      //  · PathJunction._armWeight, which decides WHOSE height a junction takes by how much hill
      //    each road has already moved.
      //Both are unstable measured on the anchored bed, and the second was: after one settle every
      //arm has been dragged to the same height, so every arm reports the SAME depth below natural
      //ground, the earthworks weighting cancels itself out completely (5.9 against 6.0 on a road
      //cut two metres deeper than its neighbour) and the agreement collapses to the width-weighted
      //mean it was written to replace. A road benched deep into a hillside then gets no more say
      //than one drawn across the surface beside it.
      var y0 = y.slice();
      var anchors = opts.anchors || null;
      if(anchors && anchors.length){
        //── HOW MUCH ROAD EACH ANCHOR MAY CLAIM ──
        //
        //⚠ ANCHORS ARE APPLIED IN SEQUENCE, so an anchor whose ramp reaches another anchor's
        //position UNDOES IT. With a fixed 14 m decay that almost never happened; once the ramp
        //is sized to the correction it happens constantly, because a metre of reconciliation at
        //8% buys nineteen metres of road and several metres buys hundreds. A route through four
        //junctions then has four global corrections fighting, the last one written wins near
        //its own point, and every earlier junction is left metres out — which is a road that
        //arrives at a crossing at the wrong height and folds to get there.
        //
        //A road between two junctions is SHARED, so neither may spend more of it than the
        //distance to its neighbour. At exactly that distance the smoothstep weight is zero, so
        //each anchor has no influence whatever at any other's position, every `err` below is
        //measured on ground no other anchor has moved, and the order stops mattering.
        var ord = [];
        for(var oi = 0; oi < anchors.length; oi++){
          if(anchors[oi] && anchors[oi].s != null && anchors[oi].y != null) ord.push(anchors[oi]);
        }
        ord.sort(function(p, q){ return p.s - q.s; });
        var span = [];
        for(oi = 0; oi < ord.length; oi++){
          var before = (oi > 0) ? ord[oi].s - ord[oi - 1].s
                     : (closed && ord.length > 1 ? length - (ord[ord.length - 1].s - ord[oi].s) : Infinity);
          var after = (oi < ord.length - 1) ? ord[oi + 1].s - ord[oi].s
                    : (closed && ord.length > 1 ? length - (ord[oi].s - ord[0].s) : Infinity);
          span.push(Math.max(1, Math.min(before, after)));
        }
        anchors = ord;
        for(var an = 0; an < anchors.length; an++){
          var aS = anchors[an].s, aY = anchors[an].y;
          if(aS == null || aY == null) continue;
          //What the roadbed says there now — the error we have to remove at s, and only there.
          var loc = _locate({ n: n, s: s, length: length }, Math.max(0, Math.min(length, aS)));
          var have = _lerpAt(y, loc.i, loc.t);
          var err = aY - have;
          if(!err) continue;
          //── HOW MUCH ROAD THE CORRECTION GETS TO USE ──
          //
          //A fixed decay is wrong in both directions: a centimetre of reconciliation does not
          //need fourteen metres, and eleven metres of it needs far more than fourteen — that is
          //a 118% grade, which is not a road diving to meet another road but a funnel in the
          //terrain, since the carve follows the roadbed down. A smoothstep ramp's steepest
          //point is 1.5·err/decay, so invert that against the route's own grade limit.
          //
          //⚠ DERIVED HERE, FROM THIS SOLVE'S OWN PRE-ANCHOR PROFILE — and that is the whole
          //point. The obvious place to compute it is PathJunction, which knows how far apart
          //the arms are; but the junction only sees roadbeds that have ALREADY been anchored,
          //so its error shrinks to nothing after the first round and the decay it derives
          //collapses from hundreds of metres to the floor. That changes the profile, which
          //moves the junction height, which changes the error again: the settle loop stops
          //converging and the junction walks uphill a little further on every pass. `have` here
          //is the un-anchored profile, which is the same every round, so this is stable by
          //construction. An explicit decayM still overrides, for callers that know better.
          var decay = anchors[an].decayM;
          if(!(decay > 0)){
            var lim = Math.max(0.02, maxSlope > 0 ? maxSlope : 0.08);
            decay = Math.max(ANCHOR_DECAY_M, Math.min(1.5 * Math.abs(err) / lim, length));
          }
          //Never past a neighbouring anchor, whatever the correction wants (see above). Two
          //junctions close together simply leave each other less road to ramp in, which is the
          //truth about the road rather than something this can paper over.
          decay = Math.min(decay, span[an]);
          if(!(decay > 0)) continue;
          for(i = 0; i < n; i++){
            var dS = Math.abs(s[i] - aS);
            //On a loop the short way round may be across the seam.
            if(closed) dS = Math.min(dS, length - dS);
            if(dS >= decay) continue;
            var w = 1 - dS / decay;
            y[i] += err * (w * w * (3 - 2 * w));   //smoothstep, so the ramp has no kink at either end
          }
        }
      }

      return { n: n, s: s, x: x, z: z, ground: g, y: y, y0: y0, tanX: tanX, tanZ: tanZ,
               spans: outSpans, length: length, closed: closed, params: P };
    },

    //Rasterize the roadbed as a region-scoped height-DELTA grid (world units — the caller
    //normalizes by vScale before storing it as a bake asset). Cell centres at (i+0.5)/w of
    //the span, matching LayerReplay.applyBakeAssetToTile's sampling.
    //  opts = { sampleHeight(x,z)→worldY  — the surface the delta is measured against
    //           (pass the PRE-CARVE surface on a re-edit, or the carve creeps),
    //           gridSpacing (default 1 m), capCells (default 4 M),
    //           mask(s)→0..1        — an extra per-arc-length weight (PathJunction.mask):
    //                                 0 inside a junction disc, so the junction cuts that
    //                                 ground once instead of every arm cutting it again }
    //THE CARVE'S OWN FALLOFF at a world point, 0..1 — the exact weight rasterizeCarve applies,
    //exported so one road can ask how much of a point another road already speaks for. It is the
    //same shape as ribbonSampler is for the PAINT, and it exists for the same reason the junction
    //mask does: ground must be cut exactly once, and that can only be arranged if each carve can
    //see the others. Pass `mask` (the route's junction complement) so the answer matches what
    //that route's own grid actually wrote.
    carveWeight: function(sv, opts){
      opts = opts || {};
      var P = sv.params;
      var halfW = P.widthM / 2, feather = Math.max(0.01, P.shoulderM != null ? P.shoulderM : P.featherM);
      //The plateau is one grid cell, exactly as rasterizeCarve sizes it — a peer that measured a
      //narrower road than the one that got written would leave a seam one cell wide.
      var plateau = opts.gridSpacing || 1;
      var reach = halfW + plateau + feather;
      var bins = _binSegments(sv, reach);
      var carveW = _bridgeMask(sv.spans);
      var extraW = opts.mask || null;
      var minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for(var i = 0; i < sv.n; i++){
        if(sv.x[i] < minX) minX = sv.x[i]; if(sv.x[i] > maxX) maxX = sv.x[i];
        if(sv.z[i] < minZ) minZ = sv.z[i]; if(sv.z[i] > maxZ) maxZ = sv.z[i];
      }
      var fn = function(x, z){
        if(x < minX - reach || x > maxX + reach || z < minZ - reach || z > maxZ + reach) return 0;
        var hit = bins.nearest(x, z);
        if(!hit || hit.d > reach) return 0;
        var t = _carveT(hit.d, halfW, plateau, feather);
        t *= carveW(_lerpAt(sv.s, hit.i, hit.t));
        if(extraW) t *= extraW(x, z);
        return t > 0 ? t : 0;
      };
      fn.aabb = { minX: minX - reach, maxX: maxX + reach, minZ: minZ - reach, maxZ: maxZ + reach };
      return fn;
    },

    rasterizeCarve: function(sv, opts){
      opts = opts || {};
      var P = sv.params;
      //The carve bank is the SHOULDER (cut bank when recessed, embankment when raised) —
      //deliberately not featherM, which is the ribbon's paint blend. _params defaults the
      //shoulder to featherM, so a route that never set one is unchanged.
      var halfW = P.widthM / 2, feather = Math.max(0.01, P.shoulderM != null ? P.shoulderM : P.featherM);
      var pad = 2, i;
      var minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for(i = 0; i < sv.n; i++){
        if(sv.x[i] < minX) minX = sv.x[i]; if(sv.x[i] > maxX) maxX = sv.x[i];
        if(sv.z[i] < minZ) minZ = sv.z[i]; if(sv.z[i] > maxZ) maxZ = sv.z[i];
      }
      var capCells = opts.capCells || 4194304;
      //⚠ THE FULL-CUT PLATEAU RUNS ONE CELL PAST THE ROAD'S EDGE, and that is not slack.
      //This grid is a SAMPLED field: applyBakeAssetToTile reconstructs it BILINEARLY between
      //cell centres. Hold t = 1 only out to halfW, as this did, and the last full cell sits
      //half a cell INSIDE the road while the first shoulder cell sits half a cell outside — so
      //the reconstruction is already ramping down before it reaches the road's own edge, and the
      //ground there is left standing by (cross-slope x half a cell). On a 6 m road across a 30%
      //slope that is 8 cm of un-cut hillside along the uphill shoulder, which is precisely the
      //terrain seen lapping over the outer metre of the ribbon.
      //
      //Extending the plateau by one cell puts a fully-cut sample on BOTH sides of d = halfW, so
      //the reconstruction is flat right through it. The shoulder keeps its whole length — it
      //starts one cell further out rather than being compressed — so the bank's shape is
      //unchanged, and the extra metre of flattening lives under the strip's buried edge where
      //nothing can see it.
      //
      //Sizing is a fixpoint: the plateau is one cell, the reach includes the plateau, the grid
      //extent follows the reach, and a giant route's grid coarsens to fit the cell cap — which
      //makes the cell bigger again. Two rounds settle it (coarsening only ever grows the cell,
      //and a bigger cell shrinks the count), and the loop is cheap.
      var spacing = opts.gridSpacing || 1, plateau = spacing, reach = halfW + plateau + feather;
      var originX, originZ, spanX, spanZ, w, h;
      for(var pass = 0; pass < 3; pass++){
        originX = minX - reach - pad; originZ = minZ - reach - pad;
        spanX = (maxX - minX) + 2 * (reach + pad); spanZ = (maxZ - minZ) + 2 * (reach + pad);
        w = Math.ceil(spanX / spacing); h = Math.ceil(spanZ / spacing);
        if(w * h <= capCells) break;                 //giant route → coarser grid, never a giant alloc
        spacing *= Math.sqrt((w * h) / capCells);
        plateau = spacing; reach = halfW + plateau + feather;
      }
      var bins = _binSegments(sv, reach);
      //Bridge spans do NO earthworks — a deck flies over the gully, it doesn't fill it.
      var carveW = _bridgeMask(sv.spans);
      var extraW = opts.mask || null;
      //Other routes' carve weights at a world point (PathSolve.carveWeight). Null for a lone
      //road, and for every caller that has not been taught to pass them — in which case this
      //behaves exactly as it always did.
      var peers = (opts.peers && opts.peers.length) ? opts.peers : null;
      var fadeW = PathSolve.endFade(sv);
      var delta = new Float32Array(w * h);
      for(var py = 0; py < h; py++){
        var wz = originZ + (py + 0.5) / h * spanZ;
        for(var px = 0; px < w; px++){
          var wx = originX + (px + 0.5) / w * spanX;
          var hit = bins.nearest(wx, wz);
          if(!hit || hit.d > reach) continue;
          //SIGNED: negative sinks the finished surface into the bed (a worn dirt rut),
          //positive crowns it above (a road or sidewalk on its own bed). The delta below is
          //signed either way, so a positive offset simply fills instead of cutting and the
          //shoulder smoothstep becomes an embankment rather than a bank.
          //
          //⚠ THE END FADE SCALES THE OFFSET, NOT THE WHOLE DELTA. Fading the delta would mean
          //the terrain stops being shaped to the roadbed near an end — and a compiled build
          //could then never reconstruct the bed, because working out how much shaping was
          //skipped needs the PRE-CARVE ground, which packSolve deliberately does not ship.
          //Scaling the offset keeps `carved == roadbed + offset·fade` exactly, which is a
          //closed form _baseSampler can evaluate from the packed solve alone. It is also the
          //truer reading: what should fade out is the road's SURFACE treatment, not the
          //earthworks — and the roadbed is already anchored to the ground at its endpoints, so
          //the cut relaxes to nothing there on its own.
          var atSp = _lerpAt(sv.s, hit.i, hit.t);
          var profY = _lerpAt(sv.y, hit.i, hit.t) +
                      (P.surfaceOffsetM - P.troughM * _troughT(P, hit.d)) * (fadeW ? fadeW(atSp) : 1);
          var t = _carveT(hit.d, halfW, plateau, feather);
          var atS = _lerpAt(sv.s, hit.i, hit.t);
          t *= carveW(atS);
          //The junction mask is RADIAL — it takes world position, not arc length, so that the
          //ground an arm gives up is exactly the ground the junction's disc claims back.
          if(extraW) t *= extraW(wx, wz);
          if(t <= 0) continue;
          //⚠⚠ SHARE THE POINT WITH EVERY OTHER ROAD THAT REACHES IT. Each route's delta is an
          //ABSOLUTE instruction — "bring the ground from where it is to MY bed" — but the grids
          //are applied by ADDING them. So two corridors that overlap each subtract the whole
          //difference and the ground ends up cut twice: measured 2.37 m BELOW both roadbeds
          //eight metres from a shallow crossing, in the lens where the two corridors overlap.
          //That lens is long and elliptical at a shallow angle, and it is the "weird ellipse"
          //of over-cut ground around every junction.
          //
          //The junction's complementary mask solves this INSIDE the disc only — outside it,
          //nothing did. Normalising by the total weight makes every point cut exactly once and
          //lands overlapping roads on the weighted mean of their beds, which is what a merge
          //looks like. Where one road is alone the sum is ≤ 1 and nothing changes at all.
          if(peers){
            //⚠ SHARING BY RAW WEIGHT GIVES A ROAD'S OWN SURFACE AWAY. A point ON road A's top
            //(w = 1) that is also inside road B's SHOULDER (w = 0.5) would split two-to-one and
            //land a third of the way toward B's bed — 0.36 m out, measured. But `carved ground ==
            //roadbed + surfaceOffsetM` is not a nicety: it is the identity a compiled build
            //reconstructs every road mesh from (_baseSampler, pinned by check-route-export), so a
            //surface that is only approximately at its bed floats or sinks in a build.
            //
            //So arbitrate on a SHARPENED weight while blending with the real one: a surface beats
            //a shoulder outright, two shoulders still meet in the middle, and a road on its own is
            //untouched (its own share is the whole of the sum). Continuous everywhere — the
            //sharpening changes who wins, never the shape of the bank.
            var ai = t, sum;
            for(var q2 = 1; q2 < ARBITRATE_P; q2++) ai *= t;
            sum = ai;
            for(var pk = 0; pk < peers.length; pk++){
              var pw = peers[pk](wx, wz);
              if(pw <= 0) continue;
              var ap = pw;
              for(var q3 = 1; q3 < ARBITRATE_P; q3++) ap *= pw;
              sum += ap;
            }
            if(sum > ai) t *= ai / sum;
          }
          delta[py * w + px] = (profY - opts.sampleHeight(wx, wz)) * t;
        }
      }
      return { delta: delta, w: w, h: h, originX: originX, originZ: originZ, spanX: spanX, spanZ: spanZ };
    },

    //Coverage weight fn for the texture ribbon: 1 on the surface (d ≤ width/2), smooth-
    //stepped to 0 across blendM beyond it, and masked to 0 under bridge spans — the
    //ground beneath a deck is whatever it was, not road (the carve has always skipped
    //those spans; the paint used to be a pure distance function and didn't).
    //Carries .aabb so callers can cheap-reject tiles.
    //`mask(x, z)` is the same optional junction weight rasterizeCarve takes — world position,
    //not arc length. The paint and the carve must agree about which ground the junction owns,
    //or the disc ends up shaped like a road and painted like a field (or the reverse).
    //How present the road is at arc position `at`: 1 through the middle, smoothstepping to 0
    //over endFadeM at each end, or null when there is nothing to fade. ONE function, shared by
    //the paint, the carve and the mesh — three separate falloffs would drift, and you would
    //get paint with no road under it or a cut with no road in it.
    //⚠⚠ THE SECOND HALF OF "HOW HIGH IS THIS ROAD". The first half — the DRAW-LIFT — was made
    //one definition long ago (RouteMeshBuilder.surfaceLiftFor); this half never was, and it is
    //why the avatar walks above his own roads.
    //
    //A road's finished surface is `solve.y + surfaceOffsetAt(at) + lift`. The middle term is
    //the identity this whole subsystem is built on and states three times over in this file:
    //`carved == roadbed + surfaceOffsetM·endFade`, off a deck. `surfaceOffsetM` DEFAULTS TO
    //−0.08 m (a road is sunk into its bed unless you say otherwise), and every navmesh product
    //— pointSampler, rasterizeGrids, surfaceChords — simply used `solve.y`, so on a default
    //road the walk surface stood 8 cm over the stones on every road in every world, always.
    //Nothing caught it because each end tested itself against a restatement of its own formula.
    //
    //Three factors, and each is load-bearing:
    //  off        signed — negative sinks the surface into the bed, positive crowns it.
    //  endFade    the offset fades out toward an open route's ends, because the SURFACE
    //             treatment fades there while the earthworks do not (see rasterizeCarve).
    //  bridgeMask 0 under a deck: the carve writes nothing there, so the chord `solve.y` IS
    //             the surface and no offset applies. THE SAME MASK THE CARVE USES — a second
    //             copy with its own feather constant is how the abutments end up disagreeing.
    //The deck mask itself, so a caller that needs "is this stretch airborne" (the mesh
    //crossfading onto a chord, say) reads the same answer the carve did instead of keeping a
    //copy with its own feather. 1 on the earth, 0 under a deck.
    bridgeWeight: function(sv){ return _bridgeMask(sv && sv.spans); },

    //How far the carved ground sits BELOW the surface on the centreline at arc position `at`:
    //the ballast trough, faded and masked exactly as rasterizeCarve applies it (end fade on the
    //treatment, nothing under a deck). The carved centreline is
    //`y + surfaceOffsetAt(at) − troughDepthAt(at)`; anything that checks the ground against a
    //road (roadFitAudit) must subtract it, or every kit route reads as sunk by its trough.
    //The trough at arc position `at` AND lateral distance `d` (metres, unsigned) — the full
    //cross-section rasterizeCarve cut. RouteMeshBuilder's edge blend adds it back onto the
    //ground it samples, so a kit edge reaching into the trough's ramp is not pulled down into
    //the clearance the trough exists to make.
    troughAt: function(sv){
      var depth = PathSolve.troughDepthAt(sv), P = (sv && sv.params) || {};
      if(!(P.troughM > 0)) return function(){ return 0; };
      return function(at, d){ return depth(at) * _troughT(P, d); };
    },

    troughDepthAt: function(sv){
      var tr = (sv && sv.params && sv.params.troughM) || 0;
      if(!(tr > 0)) return function(){ return 0; };
      var fade = PathSolve.endFade(sv);
      var mask = _bridgeMask(sv.spans);
      return function(at){ return tr * (fade ? fade(at) : 1) * mask(at); };
    },

    surfaceOffsetAt: function(sv){
      var off = (sv && sv.params && sv.params.surfaceOffsetM) || 0;
      if(!off) return function(){ return 0; };
      var fade = PathSolve.endFade(sv);
      var mask = _bridgeMask(sv.spans);
      return function(at){
        return off * (fade ? fade(at) : 1) * mask(at);
      };
    },

    //THE OTHER WAY A RIBBON LEAVES ITS BED: near an open route's ends the drawn surface DIVES,
    //so the road runs out beneath the grass instead of stopping on a blunt full-width
    //cross-section. Geometry, not alpha (_buildStrip). It is `(1 − endFade)·diveM`, and `diveM`
    //is the ribbon's own burial depth — `RouteMeshBuilder.endDiveFor(params)`, passed in rather
    //than known here, because how deep a strip tucks its edge is a DRAWING decision and this
    //module owns the roadbed, not the mesh.
    //
    //⚠ IT IS NOT PART OF THE CARVE IDENTITY. `carved == roadbed + surfaceOffsetM·endFade` stays
    //exactly as it was — the ground is still shaped to the bed at the ends; it is the SURFACE
    //that ducks under it. So this is deliberately NOT folded into surfaceOffsetAt (which
    //_baseSampler reads to reconstruct the bed), and a caller wanting the walk surface adds both.
    //
    //Nothing in the navmesh modelled this at all, so for the whole life of the feature the
    //footing near an open road's end stood up to `STRIP_SKIRT + sinkM` (0.45 m and up) over a
    //ribbon that had already dived under the terrain. Closed loops have no ends and never showed
    //it. Once the footing dives too it falls below the terrain, groundAt stops preferring it, and
    //you simply walk onto the grass — which is what the road is drawn as doing.
    endDiveAt: function(sv, diveM){
      if(!(diveM > 0)) return function(){ return 0; };
      var fade = PathSolve.endFade(sv);
      if(!fade) return function(){ return 0; };
      return function(at){ return (1 - fade(at)) * diveM; };
    },

    endFade: function(sv, fadeM){
      var f = (fadeM != null ? fadeM : (sv.params && sv.params.endFadeM));
      if(!sv || sv.closed || !(f > 0) || !(sv.length > 0)) return null;
      var L = sv.length;
      f = Math.min(f, L / 2);          //a short route fades from both ends, never past its middle
      return function(at){
        var d = Math.min(at, L - at);
        if(d >= f) return 1;
        if(d <= 0) return 0;
        var t = d / f;
        return t * t * (3 - 2 * t);
      };
    },

    ribbonSampler: function(sv, widthM, blendM, mask){
      var halfW = (widthM != null ? widthM : sv.params.widthM) / 2;
      var blend = Math.max(0.01, blendM != null ? blendM : sv.params.featherM);
      var reach = halfW + blend;
      var bins = _binSegments(sv, reach);
      var deckW = _bridgeMask(sv.spans);
      var fadeW = PathSolve.endFade(sv);
      var minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for(var i = 0; i < sv.n; i++){
        if(sv.x[i] < minX) minX = sv.x[i]; if(sv.x[i] > maxX) maxX = sv.x[i];
        if(sv.z[i] < minZ) minZ = sv.z[i]; if(sv.z[i] > maxZ) maxZ = sv.z[i];
      }
      var fn = function(wx, wz){
        var hit = bins.nearest(wx, wz);
        if(!hit || hit.d > reach) return 0;
        var atS = _lerpAt(sv.s, hit.i, hit.t);
        var air = deckW(atS);
        if(mask) air *= mask(wx, wz);
        if(fadeW) air *= fadeW(atS);
        if(air <= 0) return 0;
        if(hit.d <= halfW) return air;
        var t = 1 - (hit.d - halfW) / blend;
        return t * t * (3 - 2 * t) * air;
      };
      fn.aabb = { minX: minX - reach, maxX: maxX + reach, minZ: minZ - reach, maxZ: maxZ + reach };
      //Block-level cull for the texture fold: false = fn is 0 everywhere in this rect.
      fn.mayCover = bins.anyIn;
      return fn;
    },

    //The centerline frame at arc position `at` (clamped to the route): position on the
    //roadbed profile, unit tangent, and the RIGHT vector (tangent rotated -90° about Y —
    //matches the rotationY = atan2(tanX, tanZ) convention, so a mesh's local +X maps
    //along it). THE seam for anything that bends geometry along a route: the mesh
    //builder maps local +Z to arc length through this, one vertex at a time.
    //A LOOP has no ends to clamp to: arc length is cyclic, so `at` wraps. A kit piece that
    //straddles the seam bends its far half on round past s=0 instead of pinching onto the
    //last frame.
    frameAt: function(sv, at){
      var loc = _locate(sv, _wrapAt(sv, at));
      var tx = _lerpAt(sv.tanX, loc.i, loc.t), tz = _lerpAt(sv.tanZ, loc.i, loc.t);
      var tl = Math.sqrt(tx * tx + tz * tz) || 1; tx /= tl; tz /= tl;
      return {
        x: _lerpAt(sv.x, loc.i, loc.t), z: _lerpAt(sv.z, loc.i, loc.t),
        y: _lerpAt(sv.y, loc.i, loc.t), ground: _lerpAt(sv.ground, loc.i, loc.t),
        //The bed BEFORE any junction anchor bent it — absent on a packed solve (a build ships
        //the finished roadbed and re-agrees nothing), so every reader must tolerate null.
        y0: sv.y0 ? _lerpAt(sv.y0, loc.i, loc.t) : null,
        tanX: tx, tanZ: tz,
        rightX: tz, rightZ: -tx
      };
    },

    //Deterministic, SPAN-AWARE kit walk. `kits` maps state → kit shape:
    //  { surface?, stairs?, bridge? } each { start?:{key,lenM}, end?:{key,lenM},
    //    repeat:[{key,lenM,weight}] }   (a bare {repeat,…} means surface-only — legacy).
    //Per span:
    //  surface — pieces tile end-to-end at their natural length (route-level start/end
    //            caps land only at the route's absolute ends).
    //  stairs  — ONE piece per tread, stretched to the tread length (the same step count
    //            the solver terraced the profile with, so pieces land on the flats).
    //  bridge  — pieces STRETCH to fit the span exactly (a deck meets its abutments;
    //            it doesn't stop short), with optional start/end abutment caps, and an
    //            optional `pier` piece stood under the deck about every pierSpacingM.
    //  A state with no kit of its own falls back to the surface kit — the pieces conform
    //  to the terraced/chorded base anyway, so the route never goes bare.
    //opts = { gapM (default 0), rand (seeded 0..1 fn — pass mulberry32 for re-bake) }.
    //Returns [{ key, s, scaleZ, x, z, y, yaw, pitch }] ordered by s. A pier also carries
    //{ pier:true, topY, baseY }: the deck height and the ground under it at that s.
    layoutKit: function(sv, kits, opts){
      opts = opts || {};
      var gap = opts.gapM || 0, rand = opts.rand || Math.random;
      if(kits && (kits.repeat || kits.start || kits.end)) kits = { surface: kits };
      kits = kits || {};
      var out = [];
      function repOf(kit){ return (kit && kit.repeat) ? kit.repeat.filter(function(p){ return p && p.lenM > 0.01; }) : []; }
      function pickFrom(rep){
        if(!rep.length) return null;
        var total = 0, k;
        for(k = 0; k < rep.length; k++) total += (rep[k].weight != null ? rep[k].weight : 1);
        if(total <= 0) return rep[0];
        var r = rand() * total, acc = 0;
        for(k = 0; k < rep.length; k++){ acc += (rep[k].weight != null ? rep[k].weight : 1); if(r <= acc) return rep[k]; }
        return rep[rep.length - 1];
      }
      function place(key, at, scaleZ){
        at = _wrapAt(sv, at);
        var lo = 0, hi = sv.n - 1;
        while(hi - lo > 1){ var mid = (lo + hi) >> 1; if(sv.s[mid] <= at) lo = mid; else hi = mid; }
        var span = sv.s[hi] - sv.s[lo] || 1, t = (at - sv.s[lo]) / span;
        var grade = (sv.y[hi] - sv.y[lo]) / span;
        out.push({
          key: key, s: at, scaleZ: (scaleZ && scaleZ > 0) ? scaleZ : 1,
          x: _lerpAt(sv.x, lo, t), z: _lerpAt(sv.z, lo, t), y: _lerpAt(sv.y, lo, t),
          yaw: Math.atan2(_lerpAt(sv.tanX, lo, t), _lerpAt(sv.tanZ, lo, t)),
          pitch: Math.atan(grade)
        });
      }
      var spans = (sv.spans && sv.spans.length) ? sv.spans : [{ s0: 0, s1: sv.length, state: 'surface' }];
      var CAP = 4000;
      for(var si = 0; si < spans.length && out.length < CAP; si++){
        var sp = spans[si];
        var kit = kits[sp.state] || kits.surface;
        var asSurface = !kits[sp.state] || sp.state === 'surface';
        if(!kit) continue;
        var rep = repOf(kit);
        var len = sp.s1 - sp.s0;
        if(len < 0.05) continue;
        if(!asSurface && sp.state === 'stairs'){
          //One stretched piece per tread — mirror the solver's terracing exactly.
          var loc0 = _locate(sv, sp.s0), loc1 = _locate(sv, sp.s1);
          var rise = _lerpAt(sv.y, loc1.i, loc1.t) - _lerpAt(sv.y, loc0.i, loc0.t);
          var nSteps = Math.max(1, Math.ceil(Math.abs(rise) / Math.max(0.05, sv.params.stepRiseM)));
          var treadLen = len / nSteps;
          for(var st = 0; st < nSteps && out.length < CAP; st++){
            var piece = pickFrom(rep);
            if(!piece) break;
            place(piece.key, sp.s0 + (st + 0.5) * treadLen, treadLen / piece.lenM);
          }
        } else if(!asSurface && sp.state === 'bridge'){
          //Stretch-fit: pick a nominal run of pieces, then scale the whole run so the
          //deck meets both ends exactly. Abutment caps (start/end) sit unstretched.
          var a0 = sp.s0, a1 = sp.s1;
          if(kit.start && kit.start.lenM > 0.01 && kit.start.lenM < len / 2){
            place(kit.start.key, a0 + kit.start.lenM / 2); a0 += kit.start.lenM;
          }
          if(kit.end && kit.end.lenM > 0.01 && kit.end.lenM < len / 2){
            place(kit.end.key, a1 - kit.end.lenM / 2); a1 -= kit.end.lenM;
          }
          var deckLen = a1 - a0;
          if(deckLen > 0.05 && rep.length){
            var slots = [], cur = 0, guard = 0;
            while(cur < deckLen - 1e-6 && guard++ < CAP){
              var dp = pickFrom(rep);
              if(!dp) break;
              slots.push({ key: dp.key, mid: cur + dp.lenM / 2, lenM: dp.lenM });
              cur += dp.lenM;
            }
            var factor = slots.length ? deckLen / cur : 1;
            for(var dq = 0; dq < slots.length && out.length < CAP; dq++){
              place(slots[dq].key, a0 + slots[dq].mid * factor, factor);
            }
          }
          //Piers: evenly spaced, none at the abutments themselves (the banks hold those
          //ends). Ground is sampled from the solve, which is the terrain BEFORE any carve —
          //exactly the ground under a deck, since bridges carve nothing. A pier shorter
          //than PIER_MIN would be a stub poking out of the bank, so it is left out.
          var spacing = sv.params && sv.params.pierSpacingM;
          if(kit.pier && spacing > 0.5){
            var nPier = Math.max(0, Math.round(len / spacing) - 1), PIER_MIN = 0.5;
            for(var pk = 1; pk <= nPier && out.length < CAP; pk++){
              var atP = sp.s0 + len * pk / (nPier + 1);
              var fr = PathSolve.frameAt(sv, atP);
              if(fr.y - fr.ground < PIER_MIN) continue;
              out.push({ key: kit.pier.key, s: atP, scaleZ: 1, x: fr.x, z: fr.z, y: fr.y,
                         yaw: Math.atan2(fr.tanX, fr.tanZ), pitch: 0,
                         pier: true, topY: fr.y, baseY: fr.ground });
            }
          }
        } else {
          //Surface tiling (also every fallback): natural lengths, route-end caps only.
          //A LOOP has no route ends — no caps — and nothing to stop short of: its run is
          //stretched to fill the span exactly, as a bridge deck is, so the last piece meets
          //the first at the seam instead of leaving up to a whole piece of bare ground.
          if(sv.closed){
            var runs = [], run = 0, guard3 = 0;
            while(rep.length && guard3++ < CAP && runs.length + out.length < CAP){
              var lp = pickFrom(rep);
              if(!lp) break;
              //Stop at whichever count lands nearest the span length — never squash a piece
              //past half its own length just to avoid stretching the previous one.
              if(run > 0 && run + lp.lenM + gap > len && (run + lp.lenM + gap) - len > len - run) break;
              runs.push({ key: lp.key, mid: run + lp.lenM / 2 });
              run += lp.lenM + gap;
            }
            var fit = run > 0 ? len / run : 1;
            for(var lr = 0; lr < runs.length && out.length < CAP; lr++){
              place(runs[lr].key, sp.s0 + runs[lr].mid * fit, fit);
            }
            continue;
          }
          var cursor = sp.s0, guard2 = 0;
          var isFirst = sp.s0 < 0.05, isLast = sp.s1 > sv.length - 0.05;
          var endLen = (isLast && kit.end && kit.end.lenM > 0.01) ? kit.end.lenM : 0;
          var stop = sp.s1 - endLen - (endLen ? gap : 0);
          if(isFirst && kit.start && kit.start.lenM > 0.01 && kit.start.lenM <= stop - sp.s0){
            place(kit.start.key, sp.s0 + kit.start.lenM / 2);
            cursor = sp.s0 + kit.start.lenM + gap;
          }
          //⚠ THE SLACK GOES INTO THE JOINTS, NOT BEFORE THE END CAP. This used to lay pieces at
          //their natural length until the next one did not fit, then drop the end cap at the
          //route's very end — so everything left over, up to a whole piece, was bare ground
          //between the last stone and the cap (Dante's cobbles: the end cluster sat a metre and
          //more off the run). Choose the count that lands NEAREST the span instead (one more
          //piece when overrunning by it is closer than stopping short), then share the
          //difference across every joint: a few cm each, invisible, and the pieces keep their
          //own shapes — stretching stones the way a bridge deck stretches would not.
          var run2 = [], used = 0, avail = stop - cursor;
          while(rep.length && guard2++ < CAP && out.length + run2.length < CAP){
            var rp = pickFrom(rep);
            if(!rp) break;
            var next = used + (run2.length ? gap : 0) + rp.lenM;
            if(next > avail + 1e-6){
              //Overrun with this piece, or stop short without it — whichever misses by less,
              //and never squeeze a joint by more than a quarter of the piece.
              var over = next - avail, under = avail - used;
              if(run2.length && over < under && over / (run2.length + 1) < rp.lenM / 4){ run2.push(rp); used = next; }
              else if(!run2.length && avail > rp.lenM * 0.75){ run2.push(rp); used = next; }
              break;
            }
            run2.push(rp); used = next;
          }
          //Joints that share the slack: between pieces, plus the one before the end cap. With no
          //end cap the run simply spreads to the span's end.
          var joints = (run2.length - 1) + (endLen ? 1 : 0);
          var extra = (run2.length && joints > 0) ? (avail - used) / joints : 0;
          for(var rq = 0; rq < run2.length && out.length < CAP; rq++){
            place(run2[rq].key, cursor + run2[rq].lenM / 2);
            cursor += run2[rq].lenM + gap + extra;
          }
          if(endLen) place(kit.end.key, sp.s1 - endLen / 2);
        }
      }
      return out;
    },

    //--- shipping a solve --------------------------------------------------------------
    //A compiled build must NOT re-solve. solve() measures the roadbed against the ground it
    //is given, and a dist build's terrain has ALREADY been carved to that roadbed — so
    //re-solving there would anchor the new profile to the old one and creep downward (the
    //editor dodges exactly this by subtracting the route's own carve delta first, see
    //layer-bridge's _routeGroundSampler; a build has no delta to subtract). It would also
    //re-run the gap-finder against a gully the carve may have partly filled, so a route
    //could gain or lose a bridge between the editor and the build. Ship the ANSWER.
    //
    //Cheap enough to be uninteresting: samples sit stepM (2 m) apart, so a 1 km road is ~500
    //of them — a few KB of JSON, against a mesh that would otherwise not exist at all.
    //`ground` is NOT packed: nothing downstream of the solve reads it (frameAt exposes it,
    //no caller uses it), and it is the one array that is purely an input record.
    //
    //Rounding is deliberate and asymmetric: positions to the millimetre (any finer is below
    //THE TILING A CLOSED ROUTE MUST USE, so its surface pattern meets itself at the seam.
    //
    //A strip's V runs in world metres over the repeat length, so after a loop of length L the
    //pattern has advanced L/tilingM repeats — a fraction, almost always, which lands the last
    //row mid-brick against the first and puts a visible jump at the one place a loop has no
    //excuse for one. Rounding the repeat COUNT to a whole number and dividing back gives a
    //repeat length that divides L exactly; the pattern stretches by at most half a repeat,
    //which nobody can see, and the seam closes, which everybody can.
    //
    //Open routes are returned unchanged: they have two ends and no seam to satisfy.
    tilingFor: function(sv, tilingM){
      var til = (tilingM > 0) ? tilingM : 8;
      if(!sv || !sv.closed || !(sv.length > 0)) return til;
      var reps = Math.max(1, Math.round(sv.length / til));
      return sv.length / reps;
    },

    //what the height pyramid itself resolves), tangents to 1e-4 (they are unit vectors — 4
    //decimals is ~0.006° of heading, invisible across a 2 m sample).
    packSolve: function(sv){
      if(!sv || !sv.n) return null;
      function r(arr, dp){
        var m = Math.pow(10, dp), out = new Array(sv.n);
        for(var i = 0; i < sv.n; i++) out[i] = Math.round(arr[i] * m) / m;
        return out;
      }
      return {
        n: sv.n, length: sv.length, closed: !!sv.closed,
        s: r(sv.s, 3), x: r(sv.x, 3), z: r(sv.z, 3), y: r(sv.y, 3),
        tanX: r(sv.tanX, 4), tanZ: r(sv.tanZ, 4),
        spans: (sv.spans || []).map(function(sp){
          return { state: sp.state, s0: sp.s0, s1: sp.s1, deck: sp.deck || 0 };
        }),
        params: sv.params
      };
    },

    //Rebuild a packed solve into the shape frameAt/layoutKit/rasterizeCarve consume. The
    //arrays go back to Float32Array so every consumer sees the same types it would have from
    //a live solve — `ground` is restored as an alias of `y` rather than left undefined, so a
    //caller reading frameAt().ground gets the roadbed instead of NaN.
    unpackSolve: function(doc){
      if(!doc || !doc.n || !doc.x) return null;
      function f(arr){ return arr ? Float32Array.from(arr) : new Float32Array(doc.n); }
      var y = f(doc.y);
      return {
        n: doc.n, length: doc.length, closed: !!doc.closed,
        s: f(doc.s), x: f(doc.x), z: f(doc.z), y: y, ground: y,
        tanX: f(doc.tanX), tanZ: f(doc.tanZ),
        spans: doc.spans || [],
        params: _params(doc.params)
      };
    }
  };

  ALand.runtime.terrain.PathSolve = PathSolve;
  //Node (tests) — mirror the WaterSolve loading convention.
  if(typeof module !== 'undefined' && module.exports) module.exports = PathSolve;
})();
