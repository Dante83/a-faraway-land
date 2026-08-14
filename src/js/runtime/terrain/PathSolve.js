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
    featherM: 2,         //carve shoulder: metres beyond the half-width to blend back to ground
    carveDepthM: 0.08,   //indent below the roadbed profile ("carved out" look; ≈ paver depth)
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
    stepM: 2,            //centerline sample spacing (metres)
    maxSamples: 4096     //centerline sample budget (a 4 km route still samples ≈ every metre)
  };

  //Merge opts over DEFAULTS (shallow; missing/NaN falls back).
  function _params(p){
    var out = {}, k;
    for(k in DEFAULTS) if(DEFAULTS.hasOwnProperty(k)) out[k] = DEFAULTS[k];
    if(p) for(k in p) if(p.hasOwnProperty(k) && p[k] != null && !(typeof p[k] === 'number' && isNaN(p[k]))) out[k] = p[k];
    return out;
  }

  //Densify control points ([{x,y,z}]) into an ~stepM-spaced centerline. 'curve' runs the
  //shared centripetal Catmull-Rom (core/curve); 'line' walks the straight segments. Both
  //return [[x,y,z], …] including both endpoints.
  function _densify(points, curveKind, stepM, cap){
    var raw = [], i;
    for(i = 0; i < points.length; i++) raw.push([points[i].x, points[i].y || 0, points[i].z]);
    if(curveKind === 'curve' && raw.length >= 3){
      return ALand.core.curve.catmullRom(raw, stepM, cap);
    }
    var out = [];
    for(i = 0; i < raw.length - 1; i++){
      var a = raw[i], b = raw[i + 1];
      var dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
      var len = Math.sqrt(dx * dx + dy * dy + dz * dz);
      var nSeg = Math.max(1, Math.ceil(len / stepM));
      for(var k = 0; k < nSeg; k++){
        var t = k / nSeg;
        out.push([a[0] + dx * t, a[1] + dy * t, a[2] + dz * t]);
      }
    }
    out.push(raw[raw.length - 1].slice());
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
  //queries stay O(candidates in 3×3 bins) instead of O(n). Bin size covers the query
  //radius, so any point within `reach` of a segment finds it in its neighbourhood.
  function _binSegments(sv, reach){
    var bin = Math.max(8, reach * 2);
    var map = {}, i;
    function key(bx, bz){ return bx + ':' + bz; }
    for(i = 0; i < sv.n - 1; i++){
      var x0 = Math.min(sv.x[i], sv.x[i + 1]), x1 = Math.max(sv.x[i], sv.x[i + 1]);
      var z0 = Math.min(sv.z[i], sv.z[i + 1]), z1 = Math.max(sv.z[i], sv.z[i + 1]);
      var bx0 = Math.floor((x0 - reach) / bin), bx1 = Math.floor((x1 + reach) / bin);
      var bz0 = Math.floor((z0 - reach) / bin), bz1 = Math.floor((z1 + reach) / bin);
      for(var bz = bz0; bz <= bz1; bz++){
        for(var bx = bx0; bx <= bx1; bx++){
          var k = key(bx, bz);
          (map[k] || (map[k] = [])).push(i);
        }
      }
    }
    return {
      bin: bin,
      //Nearest segment to (wx,wz) among the local bins. Returns null when nothing is
      //within reach, else { i, t, d } (segment index, param along it, distance).
      nearest: function(wx, wz){
        var bx = Math.floor(wx / bin), bz = Math.floor(wz / bin);
        var best = null, hit = { t: 0, d2: 0 };
        for(var dz = -1; dz <= 1; dz++){
          for(var dx = -1; dx <= 1; dx++){
            var list = map[(bx + dx) + ':' + (bz + dz)];
            if(!list) continue;
            for(var q = 0; q < list.length; q++){
              var i = list[q];
              _segDist2(wx, wz, sv.x[i], sv.z[i], sv.x[i + 1], sv.z[i + 1], hit);
              if(!best || hit.d2 < best.d2) best = { i: i, t: hit.t, d2: hit.d2 };
            }
          }
        }
        if(!best) return null;
        return { i: best.i, t: best.t, d: Math.sqrt(best.d2) };
      }
    };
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

  var PathSolve = {
    DEFAULTS: DEFAULTS,

    //Solve one route.
    //  opts = { points:[{x,y,z}], curve:'curve'|'line', sampleHeight(x,z)→worldY,
    //           params:{ widthM, featherM, carveDepthM, maxGradePct, … } }
    //Returns { n, s, x, z, ground, y, tanX, tanZ, spans, length, params } — all Float32
    //per-sample arrays over the densified centerline; y is the roadbed profile.
    solve: function(opts){
      var P = _params(opts.params);
      var pts = _densify(opts.points || [], opts.curve || 'curve', P.stepM, P.maxSamples);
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
        for(i = 1; i < n; i++){
          var up = maxSlope * (s[i] - s[i - 1]);
          if(U[i] > U[i - 1] + up) U[i] = U[i - 1] + up;
          if(Lo[i] < Lo[i - 1] - up) Lo[i] = Lo[i - 1] - up;
        }
        for(i = n - 2; i >= 0; i--){
          var dn = maxSlope * (s[i + 1] - s[i]);
          if(U[i] > U[i + 1] + dn) U[i] = U[i + 1] + dn;
          if(Lo[i] < Lo[i + 1] - dn) Lo[i] = Lo[i + 1] - dn;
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
        var anchor = Math.min(length / 2, 30);
        var c0 = g[0] - y[0], c1 = g[n - 1] - y[n - 1];
        if(anchor > 1e-3){
          for(i = 0; i < n; i++){
            var w0 = 1 - s[i] / anchor, w1 = 1 - (length - s[i]) / anchor;
            if(w0 > 0) y[i] += c0 * w0;
            if(w1 > 0) y[i] += c1 * w1;
          }
        }
        //Soften the clamp/anchor creases: two 3-sample box passes, endpoints pinned.
        for(var pass = 0; pass < 2; pass++){
          var prev = y[0];
          for(i = 1; i < n - 1; i++){
            var cur = y[i];
            y[i] = (prev + cur + y[i + 1]) / 3;
            prev = cur;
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

      return { n: n, s: s, x: x, z: z, ground: g, y: y, tanX: tanX, tanZ: tanZ,
               spans: outSpans, length: length, params: P };
    },

    //Rasterize the roadbed as a region-scoped height-DELTA grid (world units — the caller
    //normalizes by vScale before storing it as a bake asset). Cell centres at (i+0.5)/w of
    //the span, matching LayerReplay.applyBakeAssetToTile's sampling.
    //  opts = { sampleHeight(x,z)→worldY  — the surface the delta is measured against
    //           (pass the PRE-CARVE surface on a re-edit, or the carve creeps),
    //           gridSpacing (default 1 m), capCells (default 4 M) }
    rasterizeCarve: function(sv, opts){
      opts = opts || {};
      var P = sv.params;
      var halfW = P.widthM / 2, feather = Math.max(0.01, P.featherM);
      var reach = halfW + feather;
      var pad = 2, i;
      var minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for(i = 0; i < sv.n; i++){
        if(sv.x[i] < minX) minX = sv.x[i]; if(sv.x[i] > maxX) maxX = sv.x[i];
        if(sv.z[i] < minZ) minZ = sv.z[i]; if(sv.z[i] > maxZ) maxZ = sv.z[i];
      }
      var originX = minX - reach - pad, originZ = minZ - reach - pad;
      var spanX = (maxX - minX) + 2 * (reach + pad), spanZ = (maxZ - minZ) + 2 * (reach + pad);
      var spacing = opts.gridSpacing || 1;
      var capCells = opts.capCells || 4194304;
      var w = Math.ceil(spanX / spacing), h = Math.ceil(spanZ / spacing);
      if(w * h > capCells){                          //giant route → coarser grid, never a giant alloc
        var scale = Math.sqrt((w * h) / capCells);
        spacing *= scale;
        w = Math.ceil(spanX / spacing); h = Math.ceil(spanZ / spacing);
      }
      var bins = _binSegments(sv, reach);
      //Bridge spans do NO earthworks — a deck flies over the gully, it doesn't fill it.
      var carveW = _bridgeMask(sv.spans);
      var delta = new Float32Array(w * h);
      for(var py = 0; py < h; py++){
        var wz = originZ + (py + 0.5) / h * spanZ;
        for(var px = 0; px < w; px++){
          var wx = originX + (px + 0.5) / w * spanX;
          var hit = bins.nearest(wx, wz);
          if(!hit || hit.d > reach) continue;
          var profY = _lerpAt(sv.y, hit.i, hit.t) - P.carveDepthM;
          var t = hit.d <= halfW ? 1 : 1 - (hit.d - halfW) / feather;
          t = t * t * (3 - 2 * t);                   //smoothstep the shoulder
          t *= carveW(_lerpAt(sv.s, hit.i, hit.t));
          if(t <= 0) continue;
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
    ribbonSampler: function(sv, widthM, blendM){
      var halfW = (widthM != null ? widthM : sv.params.widthM) / 2;
      var blend = Math.max(0.01, blendM != null ? blendM : sv.params.featherM);
      var reach = halfW + blend;
      var bins = _binSegments(sv, reach);
      var deckW = _bridgeMask(sv.spans);
      var minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for(var i = 0; i < sv.n; i++){
        if(sv.x[i] < minX) minX = sv.x[i]; if(sv.x[i] > maxX) maxX = sv.x[i];
        if(sv.z[i] < minZ) minZ = sv.z[i]; if(sv.z[i] > maxZ) maxZ = sv.z[i];
      }
      var fn = function(wx, wz){
        var hit = bins.nearest(wx, wz);
        if(!hit || hit.d > reach) return 0;
        var air = deckW(_lerpAt(sv.s, hit.i, hit.t));
        if(air <= 0) return 0;
        if(hit.d <= halfW) return air;
        var t = 1 - (hit.d - halfW) / blend;
        return t * t * (3 - 2 * t) * air;
      };
      fn.aabb = { minX: minX - reach, maxX: maxX + reach, minZ: minZ - reach, maxZ: maxZ + reach };
      return fn;
    },

    //The centerline frame at arc position `at` (clamped to the route): position on the
    //roadbed profile, unit tangent, and the RIGHT vector (tangent rotated -90° about Y —
    //matches the rotationY = atan2(tanX, tanZ) convention, so a mesh's local +X maps
    //along it). THE seam for anything that bends geometry along a route: the mesh
    //builder maps local +Z to arc length through this, one vertex at a time.
    frameAt: function(sv, at){
      var loc = _locate(sv, at);
      var tx = _lerpAt(sv.tanX, loc.i, loc.t), tz = _lerpAt(sv.tanZ, loc.i, loc.t);
      var tl = Math.sqrt(tx * tx + tz * tz) || 1; tx /= tl; tz /= tl;
      return {
        x: _lerpAt(sv.x, loc.i, loc.t), z: _lerpAt(sv.z, loc.i, loc.t),
        y: _lerpAt(sv.y, loc.i, loc.t), ground: _lerpAt(sv.ground, loc.i, loc.t),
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
    //            it doesn't stop short), with optional start/end abutment caps.
    //  A state with no kit of its own falls back to the surface kit — the pieces conform
    //  to the terraced/chorded base anyway, so the route never goes bare.
    //opts = { gapM (default 0), rand (seeded 0..1 fn — pass mulberry32 for re-bake) }.
    //Returns [{ key, s, scaleZ, x, z, y, yaw, pitch }] ordered by s.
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
        } else {
          //Surface tiling (also every fallback): natural lengths, route-end caps only.
          var cursor = sp.s0, guard2 = 0;
          var isFirst = sp.s0 < 0.05, isLast = sp.s1 > sv.length - 0.05;
          var endLen = (isLast && kit.end && kit.end.lenM > 0.01) ? kit.end.lenM : 0;
          var stop = sp.s1 - endLen - (endLen ? gap : 0);
          if(isFirst && kit.start && kit.start.lenM > 0.01 && kit.start.lenM <= stop - sp.s0){
            place(kit.start.key, sp.s0 + kit.start.lenM / 2);
            cursor = sp.s0 + kit.start.lenM + gap;
          }
          while(rep.length && guard2++ < CAP && out.length < CAP){
            var rp = pickFrom(rep);
            if(!rp || cursor + rp.lenM > stop + 1e-6) break;
            place(rp.key, cursor + rp.lenM / 2);
            cursor += rp.lenM + gap;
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
        n: sv.n, length: sv.length,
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
        n: doc.n, length: doc.length,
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
