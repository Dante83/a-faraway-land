//WaterSolve — steady-state hydrology bake: authored INTENTS in, water FIELDS out.
//
//This is the water system's keystone (see ../../../../../a-water/a-land-water-contract.md,
//§1): the user authors what they MEAN — a global sea level, lakes as "water surface at
//this height here" bits, sources that emit indefinitely, sinks that absorb — and the
//solve derives everything a renderer or exporter needs: where water is, how high it
//sits, how fast and which way it moves, how rough it is, and where it falls off cliffs.
//No transient CFD: every question here has a closed-form steady-state answer on a
//heightfield, which is why this runs in seconds, not on a supercomputer.
//
//PURE COMPUTE. No DOM, no Three, no director coupling — plain typed arrays in and out,
//same contract as ErosionBake so it drops into a classic Web Worker via importScripts.
//
//THE PIPELINE (each stage feeds the next):
//  1. Priority-flood fill (Barnes 2014) → F: every pit raised to its spill level with a
//     tiny monotone gradient, so all water has a strictly descending path off the map.
//     F is both the flow-routing surface AND the "how full can this basin get" oracle.
//  2. D8 steepest-descent routing on F + topological discharge accumulation. Unlike the
//     erosion bake (uniform rain, A[i]=1 per cell), discharge here is INJECTED: sources
//     add their authored m³/s, overflowing lakes add an outlet proportional to their
//     area, optional ambient runoff rains a little everywhere. Sinks and a gentle
//     per-km decay absorb — conservation is deliberately magical (see the contract:
//     water appears at the volume the author implied and excess quietly vanishes).
//  3. Body claiming: ocean = border flood at sea level; user lakes fill their basin to
//     min(requested, spill) — asking for MORE than the spill turns the excess into an
//     outlet river, which is exactly the "set it high and let it carve" behaviour;
//     natural depressions that a routed river flows into fill themselves (auto-lakes).
//  4. River hydraulics per channel cell: width from hydraulic geometry (w ∝ √Q,
//     Leopold–Maddock), depth from Manning's equation, velocity = Q/(w·d), and the
//     FROUDE number Fr = v/√(g·d) classifies the regime — Fr≪1 calm (FFT-plane water),
//     Fr≳1 whitewater (wave-particle water), bed slope past the threshold = waterfall.
//     Each channel cell stamps a stadium of wet surface `width` across so rivers have
//     bodies, not centrelines.
//
//UNITS. Heights are NORMALIZED 0..1 of geom.vScale (the world's vertical span), like
//every other bake input. Discharge is m³/s, velocities m/s, depths/widths meters —
//hydraulics live in physical units and only surface heights cross the normalized
//boundary. Intent positions are CELL coordinates (the caller converts from world; this
//engine never sees world XY), intent levels are normalized heights.

ALand.runtime = ALand.runtime || {};
ALand.runtime.terrain = ALand.runtime.terrain || {};

(function(){
  var T = ALand.runtime.terrain;
  var DEG2RAD = Math.PI / 180;
  var GRAVITY = 9.81;

  var DEFAULTS = {
    //--- discharge budget (the magical-conservation knobs) ---
    outletPerKm2:       2.0,    //m³/s of outlet river per km² of lake surface when the
                                //requested level tops the basin's spill (min floor below).
    outletFloorM3s:     0.4,    //smallest overflow outlet — a lake bit on a slope with no
                                //real basin still "produces water out of the lower areas".
    weirCrestM:         4.0,    //effective crest length (m) of the overflow notch for the
                                //broad-crested weir term: q ≈ 1.7·L·H^1.5 — raising the
                                //lake slider ABOVE the rim now widens its outlet river
                                //instead of only the area term deciding.
    weirHeadCapM:       6.0,    //head (m above spill) beyond which the weir term stops
                                //growing — a 40 m over-ask stays a river, not a flood.
    maxLakeOutlets:     6,      //a pressure lake pours from up to this many low edges
                                //(lowest crests first; the total is ONE weir at max head,
                                //split ∝ each notch's own head^1.5).
    outletSepM:         40,     //minimum spacing between those pour points, so a long low
                                //rim reads as a few distinct rivers, not a curtain.
    rainRunoffPerKm2:   0,      //m³/s ambient runoff per km² (0 = rivers only where authored).
    riverAbsorbPerKm:   0.02,   //fraction of discharge lost per km travelled — the soft
                                //absorption that keeps an accidental overflow from flooding
                                //the whole map ("it comes at the volume set... though we
                                //might want to make some of it get absorbed").
    //--- channel hydraulics ---
    minRiverDischarge:  0.05,   //m³/s below which a channel is damp ground, not water.
    manningN:           0.035,  //Manning roughness (natural channel, some stones/weeds).
    widthK:             4.0,    //width = widthK·√Q meters (Leopold–Maddock exponent 0.5).
    maxRiverWidthM:     80,     //hydraulic-geometry cap so a flood stays a river.
    minChannelSlope:    1e-4,   //slope floor for Manning (dead-flat reaches still flow).
    reachSlopeCells:    8,      //Manning slope is measured over this many cells down the flow
                                //path, not one D8 step: a single step reads any flat patch (a
                                //filled pit, a carved bed) as slope 0, and Manning then puts
                                //~2 m of water on a 0.3 m creek.
    //--- regime classification ---
    froudeWhitewater:   1.0,    //Fr where energy saturates to 1 (critical flow = whitewater).
    waterfallSlopeDeg:  30,     //bed slope along the channel beyond which a cell is a fall.
    waterfallMinDropM:  2,      //segments dropping less than this are culled (rapids, not falls).
    //--- routing ---
    routeWander:        0.5,    //0 = pure D8 (steepest neighbour always wins — parallel
                                //streams on a smooth planar slope NEVER merge, the classic
                                //D8 artifact), 1 = full ρ8-style stochastic descent
                                //(neighbour picked ∝ drop², deterministic per cell). The
                                //wander makes nearby streams random-walk laterally until
                                //they meet — and D8 paths that join never split again.
    //--- channel carving (carveChannels: the generated "Channels" terrain layer) ---
    carveMaxCutM:       3,      //deepest a creek trenches through a rise along its reach. Past
                                //this it stops carving and follows the ground, leaving the pit
                                //behind the rise for the re-solve to fill as a lake that spills
                                //over it ("trench small, lake big", decided with Dante
                                //2026-09-14). At 40 m the routes the solve takes through
                                //filled pits on a jagged mountain became 40-77 m slot canyons.
    carveMinSlope:      0.004,  //carved beds fall at least this much per metre along the flow.
                                //A flat trench floor makes the re-solve's Manning depth jump to
                                //its slope floor (1.96 m for a 12.5 m³/s creek) and the water
                                //dome over its banks.
    carveEdgeMarginM:   0.5,    //a disc may cut at most this much deeper than its own centre
                                //(keeps a fall's foot from trenching back up the fall face).
    carveMaxFillM:      1.0,    //most the ground may be RAISED (channel floor on a cross-slope,
                                //and the bank lip on the low side).
    carveBankK:         0.5,    //bank band width = max(2 cells, carveBankK · channel width).
    carveFreeboardM:    0.15,   //how far the bank lip stands above the water surface.
    carveSmoothPasses:  3,      //along-reach smoothing of the surface before carving (the
                                //ground under a D8 path zig-zags cell to cell).
    //--- body claiming ---
    minLakeDepthM:      0.05,   //ponds shallower than this are puddles — ignored.
    autoLakes:          true,   //rivers flowing into an unclaimed depression fill it to spill.
    //--- water-type seeds (indices into simulation.waterTypes; the Look layer paints over) ---
    typeOcean: 0, typeLake: 1, typeRiver: 2, typeWhitewater: 3,
    whitewaterTypeAt:   0.75    //energy above which a river cell seeds the whitewater type.
  };

  function _mergeParams(p){
    var out = {}; p = p || {};
    for(var k in DEFAULTS){ if(DEFAULTS.hasOwnProperty(k)){
      out[k] = (p[k] === undefined || p[k] === null) ? DEFAULTS[k] : p[k];
    }}
    return out;
  }

  //8-neighbourhood: dx, dy, distance-in-cells. Shared by flood, routing and stamping.
  var _NB = [
    [-1, 0, 1], [1, 0, 1], [0, -1, 1], [0, 1, 1],
    [-1, -1, 1.41421356], [1, -1, 1.41421356], [-1, 1, 1.41421356], [1, 1, 1.41421356]
  ];

  //Priority-flood depression fill (Barnes 2014) — same construction as the erosion
  //bake's: seed the border into a min-heap, claim inward at max(height, rim + eps).
  //The eps gradient matters twice here: it routes flow ACROSS filled ponds to their
  //spill (a river entering a lake exits at the outlet with no special casing), and it
  //keeps every riverbed strictly descending off the map.
  //
  //eps is a PARAMETER because the solve needs the fill twice: with eps for ROUTING,
  //and with eps = 0 for SPILL LEVELS. The eps chains accumulate along flats — on a
  //plateau the eps-filled surface sits eps·(run length) ABOVE the true ground, so a
  //lake claimed against it pours over its own rim and floods everything connected
  //below (round 7's drowned world). The eps-0 fill's values are exact ground heights,
  //so containment comparisons against it are float-exact.
  function _priorityFlood(g, w, h, eps){
    var n = w * h, EPS = eps;
    var F = Float32Array.from(g);
    var visited = new Uint8Array(n);
    var hIdx = new Uint32Array(n), hKey = new Float32Array(n), hs = 0;
    function hpush(i, k){
      var c = hs++; hIdx[c] = i; hKey[c] = k;
      while(c > 0){
        var p = (c - 1) >> 1;
        if(hKey[p] <= hKey[c]) break;
        var ti = hIdx[p], tk = hKey[p];
        hIdx[p] = hIdx[c]; hKey[p] = hKey[c]; hIdx[c] = ti; hKey[c] = tk; c = p;
      }
    }
    function hpop(){
      var top = hIdx[0]; hs--;
      if(hs > 0){
        hIdx[0] = hIdx[hs]; hKey[0] = hKey[hs];
        var c = 0;
        for(;;){
          var l = 2 * c + 1, r = l + 1, m = c;
          if(l < hs && hKey[l] < hKey[m]) m = l;
          if(r < hs && hKey[r] < hKey[m]) m = r;
          if(m === c) break;
          var ti = hIdx[m], tk = hKey[m];
          hIdx[m] = hIdx[c]; hKey[m] = hKey[c]; hIdx[c] = ti; hKey[c] = tk; c = m;
        }
      }
      return top;
    }
    var x, y, i;
    for(x = 0; x < w; x++){
      i = x;                 if(!visited[i]){ visited[i] = 1; hpush(i, F[i]); }
      i = (h - 1) * w + x;   if(!visited[i]){ visited[i] = 1; hpush(i, F[i]); }
    }
    for(y = 1; y < h - 1; y++){
      i = y * w;             if(!visited[i]){ visited[i] = 1; hpush(i, F[i]); }
      i = y * w + w - 1;     if(!visited[i]){ visited[i] = 1; hpush(i, F[i]); }
    }
    while(hs > 0){
      i = hpop();
      var cx = i % w, cy = (i - cx) / w, fi = F[i];
      for(var k = 0; k < 8; k++){
        var nx = cx + _NB[k][0], ny = cy + _NB[k][1];
        if(nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
        var j = ny * w + nx;
        if(visited[j]) continue;
        visited[j] = 1;
        var lim = fi + EPS;
        if(F[j] < lim) F[j] = lim;
        hpush(j, F[j]);
      }
    }
    return F;
  }

  //Integer hash → [0,1). Deterministic per cell, so re-solving the same terrain at the
  //same resolution reproduces the same rivers exactly (no reshuffle on Re-solve).
  function _hash01(i){
    i = Math.imul(i ^ (i >>> 16), 0x45d9f3b);
    i = Math.imul(i ^ (i >>> 16), 0x45d9f3b);
    i ^= i >>> 16;
    return (i >>> 0) / 4294967296;
  }

  //D8 descent on the filled surface + a topologically ordered cell list.
  //Returns { down, order }: down[i] = downstream index or -1 (drains off the border);
  //order = every cell, upstream before downstream (Kahn on flow-graph in-degree), so a
  //single forward pass over it can push any quantity downstream.
  //
  //`wander` blends pure D8 (0: steepest neighbour always wins) toward ρ8-style
  //stochastic descent (1: neighbour picked with probability ∝ drop², via the per-cell
  //hash). Pure D8 on a smooth planar slope locks every stream to the same one of 8
  //directions — parallel rivers a few cells apart run to the edge without ever meeting.
  //The weighted pick makes each path wander laterally (expectation still down the true
  //aspect); wandering neighbours meet, and once two D8 paths share a cell they are one
  //river forever. In carved valleys the trunk's drop dominates the weights, so real
  //channels barely feel it. Descent stays strictly downhill on F either way — the flow
  //graph is acyclic and every path still drains off the map.
  function _routeFlow(F, w, h, wander){
    var n = w * h;
    var down = new Int32Array(n);
    var indeg = new Uint16Array(n);
    var useWander = wander > 0.001;
    var wExp = useWander ? 2 / wander : 0;    //wander 1 → drop², 0.5 → drop⁴, → ∞ = argmax
    var cand = new Int32Array(8), cwt = new Float32Array(8);
    var i, x, y, k;
    for(y = 0; y < h; y++){
      for(x = 0; x < w; x++){
        i = y * w + x;
        var best = -1, bestDrop = 0, fi = F[i], nc = 0;
        for(k = 0; k < 8; k++){
          var nx = x + _NB[k][0], ny = y + _NB[k][1];
          if(nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
          var j = ny * w + nx;
          var drop = (fi - F[j]) / _NB[k][2];
          if(drop <= 0) continue;
          if(drop > bestDrop){ bestDrop = drop; best = j; }
          if(useWander){ cand[nc] = j; cwt[nc] = drop; nc++; }
        }
        if(useWander && nc > 1){
          var tot = 0;
          for(k = 0; k < nc; k++){ var t = Math.pow(cwt[k] / bestDrop, wExp); cwt[k] = t; tot += t; }
          var r = _hash01(i) * tot;
          for(k = 0; k < nc; k++){ r -= cwt[k]; if(r <= 0){ best = cand[k]; break; } }
        }
        down[i] = best;
        if(best >= 0) indeg[best]++;
      }
    }
    var order = new Uint32Array(n), head = 0, tail = 0;
    for(i = 0; i < n; i++){ if(indeg[i] === 0) order[tail++] = i; }
    while(head < tail){
      i = order[head++];
      var d = down[i];
      if(d >= 0 && --indeg[d] === 0) order[tail++] = d;
    }
    return { down: down, order: order };
  }

  //Slide a lake seed downhill to the pit below it (steepest descent on GROUND, so it
  //stops in the local hollow — descending the filled surface would walk clean off the
  //map). "Fill the hollow you pointed into", not "flood from the rim cell you happened
  //to hit": a lake bit dropped on a rim or slope has its own ground as its spill, so
  //it claims nothing and reads as broken (browser round 4 — the crater-rim lake).
  function _descendToPit(g, w, h, seed, mask){
    var i = seed, guard = 4 * (w + h);
    while(guard-- > 0){
      var x = i % w, y = (i - x) / w;
      var best = -1, bestH = g[i];
      for(var k = 0; k < 8; k++){
        var nx = x + _NB[k][0], ny = y + _NB[k][1];
        if(nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
        var j = ny * w + nx;
        if(mask && mask[j]) continue;
        if(g[j] < bestH){ bestH = g[j]; best = j; }
      }
      if(best < 0) return i;
      i = best;
    }
    return i;
  }

  //Standing-water labels — the pressure-lake containment oracle. Every cell resolves
  //to either a PIT it drains into (id ≥ 0: water placed here can STAND — some closed
  //basin holds it) or AWAY (-1: descent runs off the map — water here FLOWS). A
  //pressure lake claims "ground under my surface that can stand", which ends exactly
  //at the crest lines where pouring starts: no glass walls, no drowned worlds, and a
  //submerged saddle into a CLOSED neighbour valley joins the lake while an OPEN one
  //becomes a pour edge. Pit floors = no strictly-lower neighbour AND the eps-0 fill
  //sits above ground; a dry PLATEAU has F0 == g, so it resolves along the routed
  //descent and drains away (round 7's flat lesson, from the other side). Descent
  //prefers the steepest strictly-lower ground neighbour; flats follow down[].
  function _standingLabels(g, F0, down, w, h){
    var n = w * h;
    var label = new Int32Array(n);
    var i, k;
    for(i = 0; i < n; i++) label[i] = -2;                  //-2 unresolved · -3 on path
    var stack = new Int32Array(n);
    function isFloor(c){
      if(F0[c] - g[c] <= 1e-9) return false;
      var x = c % w, y = (c - x) / w, gc = g[c];
      for(var kk = 0; kk < 8; kk++){
        var nx = x + _NB[kk][0], ny = y + _NB[kk][1];
        if(nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
        if(g[ny * w + nx] < gc) return false;
      }
      return true;
    }
    //Pit-floor components first (BFS so a flat floor shares one id).
    var pits = 0;
    for(i = 0; i < n; i++){
      if(label[i] !== -2 || !isFloor(i)) continue;
      var id = pits++, head = 0, tail = 0;
      stack[tail++] = i; label[i] = id;
      while(head < tail){
        var c = stack[head++];
        var cx = c % w, cy = (c - cx) / w;
        for(k = 0; k < 8; k++){
          var nx = cx + _NB[k][0], ny = cy + _NB[k][1];
          if(nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
          var j = ny * w + nx;
          if(label[j] !== -2 || !isFloor(j)) continue;
          label[j] = id; stack[tail++] = j;
        }
      }
    }
    //Everyone else chases downhill (memoized: each cell resolved once).
    for(i = 0; i < n; i++){
      if(label[i] !== -2) continue;
      var plen = 0, cur = i, res = -1;
      for(;;){
        if(label[cur] === -3){ res = -1; break; }          //flat oddity looped → away
        if(label[cur] !== -2){ res = label[cur]; break; }
        label[cur] = -3; stack[plen++] = cur;
        var ccx = cur % w, ccy = (cur - ccx) / w;
        var best = -1, bestDrop = 0, gc2 = g[cur];
        for(k = 0; k < 8; k++){
          var nx2 = ccx + _NB[k][0], ny2 = ccy + _NB[k][1];
          if(nx2 < 0 || nx2 >= w || ny2 < 0 || ny2 >= h) continue;
          var j2 = ny2 * w + nx2;
          var drop = (gc2 - g[j2]) / _NB[k][2];
          if(drop > bestDrop){ bestDrop = drop; best = j2; }
        }
        if(best < 0) best = down[cur];                     //dry flat → routed descent
        if(best < 0){ res = -1; break; }                   //border → away
        cur = best;
      }
      for(k = 0; k < plen; k++) label[stack[k]] = res;
    }
    return label;
  }

  //Flood-claim a body: BFS from `seed` over UNCLAIMED cells with ground < level,
  //writing the surface into wl and the body id into body. The fill can't escape its
  //basin as long as level <= the basin's spill (the caller guarantees that via F).
  //`mask` (optional, Uint8) cells are unclaimable AND block the spread — a painted
  //strip across a bay mouth is a seawall: everything behind it stays dry (the Dry
  //Zone tool's whole point). Returns the claimed cell count.
  function _claimBody(g, w, h, seed, level, bodyId, wl, body, queue, mask){
    if(g[seed] >= level || body[seed] >= 0 || (mask && mask[seed])) return 0;
    var head = 0, tail = 0, count = 0;
    queue[tail++] = seed;
    body[seed] = bodyId; wl[seed] = level; count++;
    while(head < tail){
      var i = queue[head++];
      var cx = i % w, cy = (i - cx) / w;
      for(var k = 0; k < 8; k++){
        var nx = cx + _NB[k][0], ny = cy + _NB[k][1];
        if(nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
        var j = ny * w + nx;
        if(body[j] >= 0 || g[j] >= level || (mask && mask[j])) continue;
        body[j] = bodyId; wl[j] = level; count++;
        queue[tail++] = j;
      }
    }
    return count;
  }

  T.WaterSolve = {
    DEFAULTS: DEFAULTS,

    //run(opts) — the solve.
    //  opts.grid      Float32Array normalized heights 0..1, length w*h, row-major.
    //  opts.w/h       grid dimensions in cells.
    //  opts.geom      { spacingWorld, vScale } — meters per cell, meters of a full 0..1.
    //  opts.intents   { seaLevel:  normalized height or null,
    //                   lakes:   [{cx, cy, level, region?}] (cells + normalized height;
    //                            region = optional Uint8Array w·h authored lake PAINT —
    //                            the region is the authority: water exists only inside
    //                            it, paint-edge crossings below the level pour weirs.
    //                            Unpainted lakes keep pressure/contained behaviour.),
    //                   sources: [{cx, cy, discharge}]      (m³/s),
    //                   sinks:   [{cx, cy, radiusM, absorb}] (absorb 0..1),
    //                   dryMask: Uint8Array w·h or null    (1 = NO STANDING WATER here:
    //                              ocean, lakes and auto-lakes all refuse these cells,
    //                              and the mask blocks the claims' SPREAD too — a strip
    //                              across a bay mouth dries the bay, a strip through a
    //                              lake lobe is a painted shoreline. FLOWING water still
    //                              routes/stamps through: cut a lake and the pours from
    //                              its real crests run through the cut as rivers. The
    //                              legacy key `oceanMask` is accepted as an alias.) }
    //  opts.params    overrides for DEFAULTS (optional).
    //  opts.onProgress fn(fraction0to1, phaseLabel) (optional).
    //Returns {
    //  level     Float32Array — normalized water-surface height; -1 where dry.
    //  depth     Float32Array — meters of water; 0 where dry (the coverage mask).
    //  velX/velZ Float32Array — m/s, world axes; exactly 0 in ponds and oceans.
    //  energy    Float32Array — 0..1 Froude-derived turbulence (backend cross-fade field).
    //  type      Uint8Array   — waterTypes index seed (Look layer paints over).
    //  discharge Float32Array — m³/s routed through each cell (analysis byproduct).
    //  oceanDry  Uint8Array|null — 1 where ground < seaLevel but NOT ocean (Dry Zones,
    //            dammed bays, sub-sea lakes/rivers); null without a sea level.
    //  bodies    [{ kind:'ocean'|'lake', level, cells, areaM2, outletM3s?, auto? }]
    //  waterfalls[{ cx0,cy0,h0, cx1,cy1,h1, widthM, dischargeM3s, dropM }] (cells + normalized h)
    //  stats     { wetCells, riverCells, maxDischarge } }
    //The caller's grid is never mutated. The solve does not modify terrain: carveChannels
    //(below) derives the channel bed from a solve, and the editor lands it as a generated
    //"Channels" terrain layer before solving again.
    run: function(opts){
      opts = opts || {};
      var w = opts.w | 0, h = opts.h | 0, g = opts.grid;
      if(!g || !w || !h || g.length < w * h){
        throw new Error('[WaterSolve] opts.grid + opts.w + opts.h are required (grid length must be w*h)');
      }
      var geom = opts.geom || {};
      var spacing = geom.spacingWorld || 1, vScale = geom.vScale || 1;
      if(vScale <= 1e-6) vScale = 1;
      var P = _mergeParams(opts.params);
      var intents = opts.intents || {};
      var onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
      var n = w * h, i, k, x, y;

      var cellAreaM2 = spacing * spacing;
      var minDepthN = P.minLakeDepthM / vScale;

      //--- 1. fill + route --------------------------------------------------------
      //Two fills: F (eps-graded) routes flow; F0 (eps-0, exact ground heights) is the
      //spill oracle lakes are claimed against — see _priorityFlood's header.
      if(onProgress) onProgress(0.02, 'flood');
      var F = _priorityFlood(g, w, h, 1e-6);
      var F0 = _priorityFlood(g, w, h, 0);
      if(onProgress) onProgress(0.18, 'routing');
      var route = _routeFlow(F, w, h, P.routeWander);
      var down = route.down, order = route.order;

      //--- 2. discharge injection + absorption ------------------------------------
      if(onProgress) onProgress(0.3, 'discharge');
      var R = new Float32Array(n);          //injected m³/s per cell
      var keep = new Float32Array(n);       //per-cell pass-through after sinks
      for(i = 0; i < n; i++) keep[i] = 1;

      if(P.rainRunoffPerKm2 > 0){
        var rainPerCell = P.rainRunoffPerKm2 * cellAreaM2 / 1e6;
        for(i = 0; i < n; i++) R[i] += rainPerCell;
      }
      //Sources are COLLECTED here but injected after body claiming — a source dropped
      //INSIDE a lake needs the bodies to exist so it can be siphoned over the rim
      //(see stage 3½).
      var sources = intents.sources || [];
      var srcList = [];
      for(k = 0; k < sources.length; k++){
        var so = sources[k];
        var sc = _cellIndex(so.cx, so.cy, w, h);
        if(sc >= 0) srcList.push({ cell: sc, q: Math.max(0, +so.discharge || 0) });
      }
      var sinks = intents.sinks || [];
      for(k = 0; k < sinks.length; k++){
        var sk = sinks[k];
        var scx = Math.round(sk.cx), scy = Math.round(sk.cy);
        var rC = Math.max(0, (+sk.radiusM || 0) / spacing);
        var absorb = Math.min(1, Math.max(0, +sk.absorb || 0));
        var r0 = Math.max(0, Math.ceil(rC));
        for(y = scy - r0; y <= scy + r0; y++){
          if(y < 0 || y >= h) continue;
          for(x = scx - r0; x <= scx + r0; x++){
            if(x < 0 || x >= w) continue;
            var dx = x - scx, dy = y - scy;
            if(dx * dx + dy * dy > rC * rC && !(dx === 0 && dy === 0)) continue;
            keep[y * w + x] *= (1 - absorb);
          }
        }
      }
      //Soft downstream decay: the "accidental overflow gets absorbed a bit" clause.
      //Applied per cell traversal, so long rivers thin out unless replenished.
      var decayOrtho = Math.max(0, 1 - P.riverAbsorbPerKm * spacing / 1000);

      //--- 3. bodies: ocean, user lakes, (later) auto-lakes ------------------------
      if(onProgress) onProgress(0.38, 'bodies');
      var wl = new Float32Array(n);          //normalized surface; -1 = dry
      for(i = 0; i < n; i++) wl[i] = -1;
      var body = new Int32Array(n);          //body id per cell; -1 = none
      for(i = 0; i < n; i++) body[i] = -1;
      var bodies = [];
      var queue = new Uint32Array(n);

      //Ocean: flood inward from every border cell below sea level. Multiple disconnected
      //coasts share one body — they're the same sea. The Dry Zone mask makes cells
      //unclaimable and dams the spread (see _claimBody).
      var seaLevel = (intents.seaLevel != null) ? +intents.seaLevel : null;
      var dryMaskIn = intents.dryMask || intents.oceanMask;
      var dryMask = dryMaskIn && dryMaskIn.length >= n ? dryMaskIn : null;
      if(seaLevel != null){
        var ocean = { kind: 'ocean', level: seaLevel, cells: 0, areaM2: 0 };
        var oceanId = bodies.length; bodies.push(ocean);
        for(x = 0; x < w; x++){
          ocean.cells += _claimBody(g, w, h, x, seaLevel, oceanId, wl, body, queue, dryMask);
          ocean.cells += _claimBody(g, w, h, (h - 1) * w + x, seaLevel, oceanId, wl, body, queue, dryMask);
        }
        for(y = 1; y < h - 1; y++){
          ocean.cells += _claimBody(g, w, h, y * w, seaLevel, oceanId, wl, body, queue, dryMask);
          ocean.cells += _claimBody(g, w, h, y * w + w - 1, seaLevel, oceanId, wl, body, queue, dryMask);
        }
        ocean.areaM2 = ocean.cells * cellAreaM2;
        if(!ocean.cells) bodies.pop();       //sea level below all border terrain → no ocean
      }

      //User lakes, highest level first so an upper lake can't be swallowed by a lower
      //neighbour's fill.
      //
      //PRESSURE LAKES (round 9 — Dante: "water is this high! And the pressure it
      //creates tells us the volume leaving on any edge below the lake level"): the
      //surface stands at the REQUESTED level, full stop. Containment isn't the lowest
      //rim — it's the standing labels: the claim floods ground under the surface that
      //drains to SOME pit (still water can exist there) and stops exactly where
      //descent runs off the map — the crest lines. Every blocked crossing below the
      //surface is a POUR EDGE: the lake pours ONE weir at max head total
      //(q ≈ 1.7·L·H^1.5, head capped), split ∝ head^1.5 across up to maxLakeOutlets
      //lowest crests spaced outletSepM apart — raise the slider, every mouth widens.
      //An under-rim ask degenerates to the classic contained fill (float-exact against
      //F0 — the round-7 leak lesson). Submerged saddles cascade correctly: a CLOSED
      //neighbour valley below the surface joins the lake; an OPEN one becomes a pour.
      var lakes = (intents.lakes || []).slice().sort(function(a, b){ return b.level - a.level; });
      var labels = null;

      //Shared pour → outlet machinery (pressure AND painted lakes): one weir at the
      //deepest head total (max of floor / area term / q ≈ 1.7·L·H^1.5, head capped),
      //split ∝ head^1.5 across up to maxLakeOutlets lowest crests outletSepM apart.
      function _pourOutlets(pourList, lakeBody2, reqLevel2){
        pourList.sort(function(a, b){ return a.crest - b.crest; });
        var sepC = Math.max(1, Math.round(P.outletSepM / spacing));
        var picks = [];
        for(var pi = 0; pi < pourList.length && picks.length < P.maxLakeOutlets; pi++){
          var cand = pourList[pi], px2 = cand.cell % w, py2 = (cand.cell - px2) / w, okSep = true;
          for(var ps = 0; ps < picks.length; ps++){
            var qx2 = picks[ps].cell % w, qy2 = (picks[ps].cell - qx2) / w;
            if(Math.max(Math.abs(px2 - qx2), Math.abs(py2 - qy2)) < sepC){ okSep = false; break; }
          }
          if(okSep) picks.push(cand);
        }
        var headMaxM = Math.min(P.weirHeadCapM, Math.max(0, (reqLevel2 - picks[0].crest) * vScale));
        var total = Math.max(P.outletFloorM3s,
                             P.outletPerKm2 * lakeBody2.areaM2 / 1e6,
                             1.7 * P.weirCrestM * Math.pow(headMaxM, 1.5));
        var wSum = 0, wts = [];
        for(pi = 0; pi < picks.length; pi++){
          var hM2 = Math.max(0.05, Math.min(P.weirHeadCapM, (reqLevel2 - picks[pi].crest) * vScale));
          var wt2 = Math.pow(hM2, 1.5); wts.push(wt2); wSum += wt2;
        }
        for(pi = 0; pi < picks.length; pi++) R[picks[pi].cell] += total * (wts[pi] / wSum);
        lakeBody2.outletM3s = total;
        lakeBody2.outlets = picks.length;
      }
      for(k = 0; k < lakes.length; k++){
        var lk = lakes[k];
        var reqLevel = +lk.level;
        var lakeBody = { kind: 'lake', level: reqLevel, cells: 0, areaM2: 0, outletM3s: 0 };
        var lakeId = bodies.length;
        var pour = [];                       //{cell: outside cell, crest: lip height}
        //PAINTED LAKES (round 12 — "hand painting lakes isn't... bad"): lk.region
        //(Uint8Array w·h) is an AUTHORED region, and the region is the authority:
        //water exists ONLY inside the paint, so escape is impossible by construction
        //— no spills, no labels, no cleverness for terrain to outwit. The seed is the
        //region's lowest ground; every paint-edge crossing below the surface is a
        //pour edge feeding the shared weir machinery — "run the simulation to see how
        //much water they produce out that's part of an actual river flow".
        if(lk.region && lk.region.length >= n){
          var reg = lk.region;
          var rSeed = -1, rLow = Infinity;
          for(i = 0; i < n; i++){ if(reg[i] && g[i] < rLow && body[i] < 0){ rLow = g[i]; rSeed = i; } }
          if(rSeed >= 0 && reqLevel > g[rSeed] + minDepthN){
            var rHead = 0, rTail = 0;
            queue[rTail++] = rSeed; body[rSeed] = lakeId; wl[rSeed] = reqLevel; lakeBody.cells++;
            while(rHead < rTail){
              var ri = queue[rHead++];
              var rcx = ri % w, rcy = (ri - rcx) / w;
              for(var rk = 0; rk < 8; rk++){
                var rnx = rcx + _NB[rk][0], rny = rcy + _NB[rk][1];
                if(rnx < 0 || rnx >= w || rny < 0 || rny >= h) continue;
                var rj = rny * w + rnx;
                if(body[rj] >= 0 || g[rj] >= reqLevel) continue;
                if(!reg[rj]){
                  pour.push({ cell: rj, crest: g[rj] > g[ri] ? g[rj] : g[ri] });
                  continue;
                }
                body[rj] = lakeId; wl[rj] = reqLevel; lakeBody.cells++;
                queue[rTail++] = rj;
              }
            }
          }
          lakeBody.areaM2 = lakeBody.cells * cellAreaM2;
          if(pour.length) _pourOutlets(pour, lakeBody, reqLevel);
          if(lakeBody.cells || lakeBody.outletM3s) bodies.push(lakeBody);
          continue;
        }
        var seed = _cellIndex(lk.cx, lk.cy, w, h);
        if(seed < 0) continue;
        seed = _descendToPit(g, w, h, seed, dryMask);
        var spill = F0[seed];
        if(reqLevel <= spill){
          //Contained: the classic fill.
          if(reqLevel > g[seed] + minDepthN && body[seed] < 0){
            lakeBody.cells = _claimBody(g, w, h, seed, reqLevel, lakeId, wl, body, queue, dryMask);
          }
        } else if(body[seed] < 0 && reqLevel > g[seed] + minDepthN){
          if(!labels) labels = _standingLabels(g, F0, down, w, h);
          var headQ = 0, tailQ = 0;
          queue[tailQ++] = seed; body[seed] = lakeId; wl[seed] = reqLevel; lakeBody.cells++;
          while(headQ < tailQ){
            var ci = queue[headQ++];
            var ccx2 = ci % w, ccy2 = (ci - ccx2) / w;
            for(var ck = 0; ck < 8; ck++){
              var cnx = ccx2 + _NB[ck][0], cny = ccy2 + _NB[ck][1];
              if(cnx < 0 || cnx >= w || cny < 0 || cny >= h) continue;
              var cj = cny * w + cnx;
              if(body[cj] >= 0 || g[cj] >= reqLevel) continue;
              if(dryMask && dryMask[cj]) continue;   //painted shoreline: not lake, not a pour — flow may still cross
              if(labels[cj] < 0){
                //Water would FLOW here, not stand — a pour edge at this crest.
                pour.push({ cell: cj, crest: g[cj] > g[ci] ? g[cj] : g[ci] });
                continue;
              }
              body[cj] = lakeId; wl[cj] = reqLevel; lakeBody.cells++;
              queue[tailQ++] = cj;
            }
          }
        }
        lakeBody.areaM2 = lakeBody.cells * cellAreaM2;
        if(pour.length){
          _pourOutlets(pour, lakeBody, reqLevel);
        } else if(reqLevel > spill && !lakeBody.cells){
          //Lake bit on an open slope: nothing can stand, but it still starts a stream.
          lakeBody.outletM3s = P.outletFloorM3s;
          R[seed] += lakeBody.outletM3s;
        }
        if(lakeBody.cells || lakeBody.outletM3s) bodies.push(lakeBody);
      }

      //--- 3½. inject sources (siphoning lake-dropped ones over the rim) -----------
      //D8 gives a body exactly ONE exit, so a source dropped inside a lake would swim
      //across and leave by the same spill as the lake's own outlet. But an author who
      //drops a spring at the lake's south edge MEANS "a second river leaves here" —
      //so walk outward from the source, away from the body's centre, until we've left
      //the body and the ground stops rising (crested the rim), and pour there. A
      //magical siphon — the same magic sources already are. A walk that never crests
      //(map edge) falls back to the original cell.
      var cenX = null, cenY = null;
      for(k = 0; k < srcList.length; k++){
        var s = srcList[k];
        var b0 = body[s.cell];
        if(b0 >= 0 && bodies[b0] && bodies[b0].kind === 'lake'){
          if(cenX === null){
            cenX = new Float64Array(bodies.length); cenY = new Float64Array(bodies.length);
            var cenN = new Float64Array(bodies.length);
            for(i = 0; i < n; i++){
              if(body[i] < 0) continue;
              cenX[body[i]] += i % w; cenY[body[i]] += (i - i % w) / w; cenN[body[i]]++;
            }
            for(i = 0; i < bodies.length; i++){ if(cenN[i]){ cenX[i] /= cenN[i]; cenY[i] /= cenN[i]; } }
          }
          var sx0 = s.cell % w, sy0 = (s.cell - sx0) / w;
          var dirX0 = sx0 - cenX[b0], dirY0 = sy0 - cenY[b0];
          var dLen = Math.sqrt(dirX0 * dirX0 + dirY0 * dirY0);
          if(dLen < 0.5){ dirX0 = 1; dirY0 = 0; } else { dirX0 /= dLen; dirY0 /= dLen; }
          var prevG = g[s.cell], out = false;
          for(var st = 1; st < 2 * (w + h); st++){
            var wxC = Math.round(sx0 + dirX0 * st * 0.7), wyC = Math.round(sy0 + dirY0 * st * 0.7);
            if(wxC < 0 || wxC >= w || wyC < 0 || wyC >= h) break;
            var wc = wyC * w + wxC;
            if(body[wc] === b0){ prevG = g[wc]; continue; }
            //Outside the body: still climbing the rim → keep going; flat or falling →
            //we've crested, pour here.
            if(out && g[wc] <= prevG + 1e-7){ s.cell = wc; break; }
            out = true; prevG = g[wc];
          }
        }
        R[s.cell] += s.q;
      }

      //--- 4. discharge accumulation ----------------------------------------------
      if(onProgress) onProgress(0.48, 'accumulate');
      var Q = Float32Array.from(R);
      for(k = 0; k < n; k++){
        i = order[k];
        var d = down[i];
        if(d < 0 || Q[i] <= 0) continue;
        //Ocean cells swallow whatever reaches them — the sea is the sink of sinks.
        if(body[i] >= 0 && bodies[body[i]].kind === 'ocean'){ continue; }
        var stepKeep = keep[i] * (down[i] >= 0 ? decayOrtho : 1);
        Q[d] += Q[i] * stepKeep;
      }

      //Auto-lakes: a routed river that crosses an unclaimed depression pools there in
      //steady state — fill the pond to its spill (wl = F0, the eps-0 filled surface:
      //exact ground-height spills, so a long river flat can't read as a phantom
      //mm-deep pond the way the eps-graded F does; routing still runs on F, so the
      //outlet keeps flowing). Detection is cheap: pond cells are exactly where F0
      //meaningfully exceeds ground; claim connected runs carrying real discharge.
      if(P.autoLakes){
        for(i = 0; i < n; i++){
          if(body[i] >= 0 || F0[i] - g[i] <= minDepthN || Q[i] < P.minRiverDischarge || (dryMask && dryMask[i])) continue;
          //BFS this pond component: unclaimed cells with F0 > g (+depth floor), claiming
          //at each cell's own F0 (the pond surface is F0 by construction).
          var autoBody = { kind: 'lake', level: F0[i], cells: 0, areaM2: 0, auto: true };
          var autoId = bodies.length;
          var head = 0, tail = 0;
          queue[tail++] = i; body[i] = autoId; wl[i] = F0[i]; autoBody.cells++;
          while(head < tail){
            var pi = queue[head++];
            var pcx = pi % w, pcy = (pi - pcx) / w;
            for(var pk = 0; pk < 8; pk++){
              var pnx = pcx + _NB[pk][0], pny = pcy + _NB[pk][1];
              if(pnx < 0 || pnx >= w || pny < 0 || pny >= h) continue;
              var pj = pny * w + pnx;
              if(body[pj] >= 0 || F0[pj] - g[pj] <= minDepthN || (dryMask && dryMask[pj])) continue;
              body[pj] = autoId; wl[pj] = F0[pj]; autoBody.cells++;
              queue[tail++] = pj;
            }
          }
          autoBody.areaM2 = autoBody.cells * cellAreaM2;
          bodies.push(autoBody);
        }
      }

      //--- 5. river hydraulics + stamping ------------------------------------------
      if(onProgress) onProgress(0.6, 'rivers');
      var velX = new Float32Array(n), velZ = new Float32Array(n);
      var energy = new Float32Array(n);
      var type = new Uint8Array(n);
      var stampQ = new Float32Array(n);      //strongest channel that wetted each cell wins vel/energy
      var isFall = new Uint8Array(n);
      var fallW = new Float32Array(n), fallQ = new Float32Array(n);
      var riverCells = 0, maxQ = 0;

      var slopeFallTan = Math.tan(P.waterfallSlopeDeg * DEG2RAD);
      var sqrtHalf = Math.SQRT1_2;

      for(k = 0; k < n; k++){
        i = order[k];
        var q = Q[i];
        if(q > maxQ) maxQ = q;
        if(q < P.minRiverDischarge) continue;
        if(body[i] >= 0) continue;           //through-lake flow is already underwater — skip stamping
        var di = down[i];
        if(di < 0) continue;
        riverCells++;

        //Bed slope along the flow direction, on GROUND (F only routes; the bed is real).
        var cx2 = i % w, cy2 = (i - cx2) / w;
        var dxc = (di % w) - cx2, dyc = ((di - (di % w)) / w) - cy2;
        var stepM = spacing * ((dxc !== 0 && dyc !== 0) ? 1.41421356 : 1);
        var dropM = Math.max(0, (g[i] - g[di]) * vScale);
        //Manning on the reach slope; the one-step drop still classifies falls below.
        var S = _reachSlope(g, down, i, w, spacing, vScale, P.reachSlopeCells, P.minChannelSlope);

        //Hydraulic geometry + Manning: w ∝ √Q; Q = (1/n)·w·d^(5/3)·√S → d, then v = Q/(w·d).
        var widthM = Math.min(P.maxRiverWidthM, P.widthK * Math.sqrt(q));
        if(widthM < spacing * 0.5) widthM = spacing * 0.5;
        var depthM = Math.pow(q * P.manningN / (widthM * Math.sqrt(S)), 0.6);
        if(depthM < 0.02) depthM = 0.02;
        var vMs = q / (widthM * depthM);
        var Fr = vMs / Math.sqrt(GRAVITY * depthM);
        var e = Fr / P.froudeWhitewater; if(e > 1) e = 1;

        //Waterfall: the bed drops steeper than the threshold along the flow step.
        var fall = (dropM / stepM) > slopeFallTan && dropM >= 0.5;
        if(fall){ isFall[i] = 1; fallW[i] = widthM; fallQ[i] = q; e = 1; }

        //Flow direction, world axes (grid x → world X, grid y → world Z), normalized.
        var invLen = 1 / Math.sqrt(dxc * dxc + dyc * dyc);
        var dirX = dxc * invLen, dirZ = dyc * invLen;

        //Stamp the wet stadium: the water surface is horizontal ACROSS the channel (banks
        //flood up to the centreline's bed + depth) but follows the bed ALONG the flow —
        //each stamped cell's level caps at ITS OWN ground + the channel depth, otherwise
        //a stamp from one cell uphill juts `slope·cellsize` above the water on any steep
        //reach and max() keeps the bogus deep plate (the steeper-reads-DEEPER inversion
        //the check-rivers suite caught). min(bed here, bed at j) + depth gives both
        //behaviours in one expression. Velocity fades parabolically toward the banks;
        //the strongest stamping channel wins contested cells so confluences keep the
        //trunk's direction.
        var depthN = depthM / vScale;
        var surfN = g[i] + depthN;
        var rCells = Math.max(0, Math.ceil((widthM * 0.5) / spacing));
        var r2 = Math.pow(widthM * 0.5 / spacing + 0.5, 2);
        var seedType = e >= P.whitewaterTypeAt ? P.typeWhitewater : P.typeRiver;
        for(var sy = cy2 - rCells; sy <= cy2 + rCells; sy++){
          if(sy < 0 || sy >= h) continue;
          for(var sx = cx2 - rCells; sx <= cx2 + rCells; sx++){
            if(sx < 0 || sx >= w) continue;
            var ddx = sx - cx2, ddy = sy - cy2;
            var dr2 = ddx * ddx + ddy * ddy;
            if(dr2 > r2) continue;
            var j = sy * w + sx;
            if(body[j] >= 0) continue;                  //never restamp lakes/ocean
            var levelJ = (g[j] < g[i] ? g[j] : g[i]) + depthN;
            if(levelJ > surfN) levelJ = surfN;
            if(g[j] >= levelJ) continue;                //bank above the water line stays dry
            if(levelJ > wl[j]) wl[j] = levelJ;
            if(q > stampQ[j]){
              stampQ[j] = q;
              var fade = 1 - dr2 / (r2 + 1);
              var vCell = vMs * (0.35 + 0.65 * fade);
              velX[j] = dirX * vCell; velZ[j] = dirZ * vCell;
              energy[j] = e;
              type[j] = seedType;
            }
          }
        }
      }

      //--- 6. finalize fields: ponds/ocean fill in depth, zero velocity ------------
      if(onProgress) onProgress(0.85, 'fields');
      var depth = new Float32Array(n);
      var wetCells = 0;
      for(i = 0; i < n; i++){
        if(wl[i] < 0) continue;
        var dM = (wl[i] - g[i]) * vScale;
        if(dM <= 0){ wl[i] = -1; continue; }
        depth[i] = dM; wetCells++;
        if(body[i] >= 0){
          //Still water: exact zeros (the contract's bit-exact-still clause starts here).
          velX[i] = 0; velZ[i] = 0; energy[i] = 0;
          type[i] = bodies[body[i]].kind === 'ocean' ? P.typeOcean : P.typeLake;
        }
      }

      //oceanDry: cells that LOOK like sea by height (ground below sea level) but are
      //NOT ocean — painted Dry Zones, bays dammed off by them, and sub-sea lake/river
      //surfaces. The editor's sea-level plane (which stands in for the ocean body)
      //cuts alpha holes over exactly these, so "below sea level but no ocean" reads
      //true in the viewport. Null when there's no sea level.
      var oceanDry = null;
      if(seaLevel != null){
        oceanDry = new Uint8Array(n);
        for(i = 0; i < n; i++){
          if(g[i] >= seaLevel) continue;
          if(body[i] >= 0 && bodies[body[i]].kind === 'ocean') continue;
          oceanDry[i] = 1;
        }
      }

      //--- 7. waterfall segments: merge consecutive fall cells along the flow ------
      if(onProgress) onProgress(0.92, 'waterfalls');
      var waterfalls = [];
      var inSeg = new Uint8Array(n);
      for(i = 0; i < n; i++){
        if(!isFall[i] || inSeg[i]) continue;
        //Walk to this fall's head (no fall cell flows into it) is overkill — instead
        //start where we are and extend downstream; the outer loop's scan order plus the
        //inSeg mark still yields one segment per connected run.
        var top = i, bot = i, widthSum = fallW[i], qMax = fallQ[i], count = 1;
        inSeg[i] = 1;
        var cur = down[i];
        while(cur >= 0 && isFall[cur] && !inSeg[cur]){
          inSeg[cur] = 1; bot = cur;
          widthSum += fallW[cur]; if(fallQ[cur] > qMax) qMax = fallQ[cur];
          count++; cur = down[cur];
        }
        var botEnd = down[bot] >= 0 ? down[bot] : bot;   //foot = first non-fall cell below
        var dropMSeg = (g[top] - g[botEnd]) * vScale;
        if(dropMSeg < P.waterfallMinDropM) continue;
        waterfalls.push({
          cx0: top % w,    cy0: (top - top % w) / w,       h0: g[top],
          cx1: botEnd % w, cy1: (botEnd - botEnd % w) / w, h1: g[botEnd],
          widthM: widthSum / count, dischargeM3s: qMax, dropM: dropMSeg
        });
      }

      if(onProgress) onProgress(1, 'done');
      return {
        level: wl, depth: depth, velX: velX, velZ: velZ, energy: energy, type: type,
        discharge: Q, oceanDry: oceanDry, bodies: bodies, waterfalls: waterfalls, w: w, h: h,
        //Routing byproducts for carveChannels (not part of the tile contract).
        down: down, order: order, body: body,
        stats: { wetCells: wetCells, riverCells: riverCells, maxDischarge: maxQ }
      };
    }
  };

  //carveChannels(opts) — the channel bed the rivers of one solve would have cut.
  //  opts.grid/w/h/geom/params  exactly as passed to run() — the UNCARVED ground.
  //  opts.solve                 run()'s result on that same grid.
  //Returns { delta: Float32Array w·h (normalized height to ADD to the ground),
  //          stats: { riverCells, carvedCells, raisedCells, maxCutM, maxFillM } }.
  //
  //WHY. run() stamps each river as a disc of flat water per bed cell ON THE UNMODIFIED
  //ground: min(bed here, bed at the centre) + depth. Nothing ever cuts a channel, so a
  //creek is a film 0.15-0.35 m thick draped over the hillside. On a cross-slope its
  //level floats over the low bank, which draws hard polygon edges; on steep ground the
  //rendered terrain pokes through a film that thin. Real water sits in a bed it cut.
  //
  //WHAT. The ORIGINAL ground along each reach becomes the water surface, and the bed is
  //cut one channel depth below it. Re-running run() on ground + delta then stamps
  //level = bed + depth = that surface, with the waterline where the carved bank rises
  //through it, so the carve is a fixed point of the solve, not something that deepens
  //every time it runs (callers subtract their previous delta before re-carving).
  //  1. The surface along each reach: the ground, smoothed along the flow path (fall
  //     cells keep their step), made non-increasing downstream, so the creek trenches
  //     through a rise up to carveMaxCutM (3 m); past that it follows the ground and the
  //     pit behind the rise becomes a lake in the re-solve. Each disc cuts at most
  //     carveEdgeMarginM deeper than its centre.
  //  2. Hydraulics as run(): width widthK·√Q, Manning depth on the smoothed slope; the
  //     centreline bed (surface − depth) is then made non-increasing downstream.
  //  3. Per river cell, a disc: inside half the width a bed at full depth out to 60%
  //     of it, rising smoothly to the surface at the edge; then a bank band whose lip stands
  //     carveFreeboardM above the surface and blends back to the ground. Beds from all
  //     discs combine by min and win over banks; banks combine by max and only ever
  //     raise, by at most carveMaxFillM. Lakes and the ocean are never touched.
  function carveChannels(opts){
    var w = opts.w | 0, h = opts.h | 0, g = opts.grid, S = opts.solve;
    if(!g || !S || !S.down || !S.order || !S.body) throw new Error('[WaterSolve] carveChannels needs grid + a run() result (down/order/body)');
    var geom = opts.geom || {};
    var spacing = geom.spacingWorld || 1, vScale = geom.vScale || 1;
    if(vScale <= 1e-6) vScale = 1;
    var P = _mergeParams(opts.params);
    var n = w * h, i, j, k;
    var down = S.down, order = S.order, body = S.body, Q = S.discharge;
    var delta = new Float32Array(n);
    var stats = { riverCells: 0, carvedCells: 0, raisedCells: 0, maxCutM: 0, maxFillM: 0 };

    var isR = new Uint8Array(n);
    for(i = 0; i < n; i++){
      if(Q[i] >= P.minRiverDischarge && body[i] < 0 && down[i] >= 0){ isR[i] = 1; stats.riverCells++; }
    }
    if(!stats.riverCells) return { delta: delta, stats: stats };

    //Main upstream neighbour of each river cell (the one carrying the most discharge).
    var up = new Int32Array(n).fill(-1);
    for(i = 0; i < n; i++){
      if(!isR[i]) continue;
      j = down[i];
      if(j >= 0 && isR[j] && (up[j] < 0 || Q[i] > Q[up[j]])) up[j] = i;
    }
    var stepOf = function(a, b){
      var ax = a % w, bx = b % w;
      return (ax !== bx && (a - ax) !== (b - bx)) ? spacing * 1.41421356 : spacing;
    };
    var slopeFallTan = Math.tan(P.waterfallSlopeDeg * DEG2RAD);
    var isFall = new Uint8Array(n);
    for(i = 0; i < n; i++){
      if(!isR[i]) continue;
      var dropFM = (g[i] - g[down[i]]) * vScale;
      if(dropFM >= 0.5 && dropFM / stepOf(i, down[i]) > slopeFallTan) isFall[i] = 1;
    }

    //1. the surface along each reach
    var surf = new Float32Array(n), tmp = new Float32Array(n);
    for(i = 0; i < n; i++) surf[i] = g[i];
    for(var pass = 0; pass < P.carveSmoothPasses; pass++){
      for(i = 0; i < n; i++){
        if(!isR[i]){ tmp[i] = surf[i]; continue; }
        var dn = down[i], upc = up[i];
        //a fall keeps its step: neither it nor its neighbours average across it
        if(isFall[i] || (upc >= 0 && isFall[upc])){ tmp[i] = surf[i]; continue; }
        var sU = upc >= 0 ? surf[upc] : surf[i];
        var sD = isR[dn] ? surf[dn] : surf[i];
        tmp[i] = 0.25 * sU + 0.5 * surf[i] + 0.25 * sD;
      }
      var sw = surf; surf = tmp; tmp = sw;
    }
    var maxCutN = P.carveMaxCutM / vScale;
    for(k = 0; k < n; k++){
      i = order[k];
      if(!isR[i]) continue;
      j = down[i];
      if(isR[j] && surf[j] > surf[i]) surf[j] = surf[i];
    }
    for(i = 0; i < n; i++){
      if(isR[i] && surf[i] < g[i] - maxCutN) surf[i] = g[i] - maxCutN;
    }

    //2. hydraulics per river cell, then a centreline bed that never rises downstream.
    //Manning depth grows where a steep reach flattens, so surface − depth alone dips
    //below the bed just upstream: a pit, which the next solve fills as a little lake
    //(island-sholes grew 35 pockets along the long-island creek that way). Lower each
    //cell's bed to at most its upstream neighbour's; the depth there grows to match.
    var widthOf = new Float32Array(n), bedC = new Float32Array(n), bedFloor = new Float32Array(n);
    for(i = 0; i < n; i++){
      if(!isR[i]) continue;
      var slope = _reachSlope(surf, down, i, w, spacing, vScale, P.reachSlopeCells, P.minChannelSlope);
      var wM = Math.min(P.maxRiverWidthM, P.widthK * Math.sqrt(Q[i]));
      if(wM < spacing * 0.5) wM = spacing * 0.5;
      var dM = Math.pow(Q[i] * P.manningN / (wM * Math.sqrt(slope)), 0.6);
      if(dM < 0.02) dM = 0.02;
      widthOf[i] = wM;
      bedC[i] = surf[i] - dM / vScale;
      bedFloor[i] = g[i] - maxCutN - dM / vScale;
    }
    var minDropN = P.carveMinSlope / vScale;
    for(k = 0; k < n; k++){
      i = order[k];
      if(!isR[i]) continue;
      j = down[i];
      if(!isR[j]) continue;
      var capJ = bedC[i] - minDropN * stepOf(i, j);
      //...but never deeper than the cut limit: behind a taller rise the bed rises with the
      //ground, and the pit it leaves becomes a lake in the re-solve.
      if(capJ < bedFloor[j]) capJ = bedFloor[j];
      if(bedC[j] > capJ) bedC[j] = capJ;
    }
    //The level the NEXT run() will stamp on this bed: bed + Manning depth on the bed's
    //own slope along the flow, measured the way run() measures it (to the downstream
    //cell's ground, which is that cell's bed when it is a river cell). The channel and
    //its banks are built to this level, so the re-solve lands on it instead of doming
    //wherever the bed and the smoothed surface disagree about the slope.
    var levelC = new Float32Array(n);
    var bedAlong = new Float32Array(n);
    for(i = 0; i < n; i++) bedAlong[i] = isR[i] ? bedC[i] : g[i];
    for(i = 0; i < n; i++){
      if(!isR[i]) continue;
      //run() will measure this on the carved ground, whose channel centres are these beds.
      var bedSlope = _reachSlope(bedAlong, down, i, w, spacing, vScale, P.reachSlopeCells, P.minChannelSlope);
      var dBed = Math.pow(Q[i] * P.manningN / (widthOf[i] * Math.sqrt(bedSlope)), 0.6);
      if(dBed < 0.02) dBed = 0.02;
      levelC[i] = bedC[i] + dBed / vScale;
    }

    //3. stamp beds and banks
    var depthCapN = 0;                         //deepest channel stamped (normalized)
    var bed = new Float32Array(n).fill(Infinity);
    //Per cell, the deepest cut any disc covering it may make: that disc's own centre cut
    //plus carveEdgeMarginM. A disc at the foot of a fall reaches back up the fall face with
    //the foot's low bed; measured against the ground there, that cut is metres deeper than
    //the centre's, and the cap keeps the face. Through a rise in a reach the neighbours'
    //ground is close to the centre's, so the trench carries through.
    var cutCap = new Float32Array(n);
    var edgeMarginN = P.carveEdgeMarginM / vScale;
    var bank = new Float32Array(n).fill(-Infinity);
    var fbN = P.carveFreeboardM / vScale;
    for(i = 0; i < n; i++){
      if(!isR[i]) continue;
      var widthM = widthOf[i];
      var depthN = levelC[i] - bedC[i];
      if(depthN > depthCapN) depthCapN = depthN;
      var halfM = widthM * 0.5;
      var bankM = Math.max(2 * spacing, P.carveBankK * widthM);
      var outerM = halfM + bankM;
      var rC = Math.ceil(outerM / spacing);
      var cx = i % w, cy = (i - cx) / w;
      for(var y = cy - rC; y <= cy + rC; y++){
        if(y < 0 || y >= h) continue;
        for(var x = cx - rC; x <= cx + rC; x++){
          if(x < 0 || x >= w) continue;
          var rM = Math.sqrt((x - cx) * (x - cx) + (y - cy) * (y - cy)) * spacing;
          if(rM > outerM) continue;
          j = y * w + x;
          if(body[j] >= 0) continue;
          if(rM <= halfM){
            var capHere = (g[i] - bedC[i]) + edgeMarginN;
            if(capHere > cutCap[j]) cutCap[j] = capHere;
            //Flat bed to 60% of the half-width, then a smooth bank up to the surface at
            //the edge: the wet width stays the hydraulic width (a parabola wets only
            //the middle, its outer third centimetres deep and dried by the export).
            var u = (rM / halfM - 0.6) / 0.4;
            u = u < 0 ? 0 : u;
            var b = levelC[i] - depthN * (1 - u * u * (3 - 2 * u));
            if(b < bed[j]) bed[j] = b;
          } else {
            var t = (rM - halfM) / bankM;
            t = t * t * (3 - 2 * t);
            var lip = (levelC[i] + fbN) * (1 - t) + g[j] * t;
            if(lip > bank[j]) bank[j] = lip;
          }
        }
      }
    }
    var maxFillN = P.carveMaxFillM / vScale;
    for(j = 0; j < n; j++){
      var target;
      if(bed[j] !== Infinity){
        target = Math.min(Math.max(bed[j], g[j] - cutCap[j]), g[j] + maxFillN);
      } else if(bank[j] !== -Infinity){
        target = Math.max(g[j], Math.min(bank[j], g[j] + maxFillN));
      } else continue;
      var dN = target - g[j];
      if(dN === 0) continue;
      delta[j] = dN;
      var dM2 = dN * vScale;
      if(dM2 < 0){ stats.carvedCells++; if(-dM2 > stats.maxCutM) stats.maxCutM = -dM2; }
      else { stats.raisedCells++; if(dM2 > stats.maxFillM) stats.maxFillM = dM2; }
    }
    return { delta: delta, stats: stats };
  }
  T.WaterSolve.carveChannels = carveChannels;

  //Channel slope over up to `cells` steps down the flow path from i, on the height field
  //hN (normalized). Returns metres per metre, floored at minSlope.
  function _reachSlope(hN, down, i, w, spacing, vScale, cells, minSlope){
    var cur = i, len = 0, steps = 0;
    while(steps < cells){
      var nx = down[cur];
      if(nx < 0) break;
      var ax = cur % w, bx = nx % w;
      len += (ax !== bx && (cur - ax) !== (nx - bx)) ? spacing * 1.41421356 : spacing;
      cur = nx; steps++;
    }
    if(len <= 0) return minSlope;
    return Math.max(minSlope, Math.max(0, (hN[i] - hN[cur]) * vScale) / len);
  }

  function _cellIndex(cx, cy, w, h){
    var x = Math.round(cx), y = Math.round(cy);
    if(x < 0 || x >= w || y < 0 || y >= h) return -1;
    return y * w + x;
  }
})();
