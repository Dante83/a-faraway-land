//ErosionBake — whole-field hydraulic + thermal erosion, run ONCE over a height
//grid to carve realistic channels, ridges and talus that no slope/altitude mask
//can fake. Unlike the per-stroke brush kernels (tools/erode.js, tools/smooth.js)
//this is a bake: it reads a full composited surface and returns a new eroded grid
//PLUS a set of byproduct "analysis maps" (flow, sediment, deposition, talus) that
//are the raw material for downstream auto-painting and scatter. Emitting those
//maps is the whole point — an erosion pass that only reshapes height throws away
//80% of its value.
//
//PURE COMPUTE. No DOM, no Three, no ALand director coupling. Inputs and outputs
//are plain Float32 grids so this can run on the main thread for small maps or be
//transferred into a Web Worker for big ones (Phase 4 wraps it; the engine itself
//does not care where it runs).
//
//TWO COMPLEMENTARY MODELS (see for_claub erosion paper, Area 1):
//  * Droplet / particle hydraulic erosion (Beyer 2015 ruleset; Sebastian Lague's
//    MIT implementation is the canonical readable port). Rain spawns discrete
//    water droplets at random cells; each carries water, velocity and sediment,
//    flows downhill along the interpolated gradient (blended with its previous
//    direction by `inertia`), erodes when under-loaded and deposits when over its
//    slope-dependent carrying capacity. Produces dendritic channels and fans.
//  * Thermal erosion / talus (angle-of-repose). Wherever the local slope exceeds a
//    material rest angle (~35° for rock debris) material slides downhill until the
//    slope relaxes to the rest angle, forming scree below cliffs. Trivial, cheap,
//    and — per Axel Paris — converges fine even when run race-tolerantly in a
//    single buffer, so we do exactly that.
//The geomorphologically sensible order is to INTERLEAVE the two: hydraulic carves,
//thermal relaxes the over-steepened banks each iteration so ridges don't grow
//arbitrarily deep (Nick McDonald notes this avalanching is essential for realism).
//
//UNITS. Heights are NORMALIZED 0..1 (a fraction of the world's vertical range),
//matching everything else in the layer model. The droplet sim runs in this
//normalized space, but its TRANSPORT budgets (carrying capacity, gravity coupling)
//are converted to the tuned referenceSpacing first: dHref = dH · refSpacing/
//spacingWorld is the one-cell drop the same WORLD slope would have at reference
//spacing. Without that, carrying is ∝ slope·spacingWorld — a fine grid of a big
//world (2 m cells of a 4096 m world) transports 4–8× less than the tuning
//resolution, the "aggressive settings carve nothing" failure. CUT depth per visit
//stays bounded by the REAL local drop plus an absolute meters overshoot
//(incisionOvershootMeters) — bounding it locally is what keeps fine grids stable
//(see _dropletBatch). The THERMAL talus angle is likewise a real-world angle and
//accounts for the grid's vertical exaggeration (vScale / spacingWorld) — see
//Tortho below.
//
//REGIONAL CONTROL (the "erode only the eastern half" case). Water must flow over
//the TOTAL surface to route correctly, so the sim always reads the whole grid. To
//scope WHERE the change lands, pass `applyMask` (0..1 per cell): the final height
//delta is multiplied by it, so unmasked cells keep their original height while the
//flow that shaped the masked region was still computed against the true surface.

ALand.runtime = ALand.runtime || {};
ALand.runtime.terrain = ALand.runtime.terrain || {};

(function(){
  var T = ALand.runtime.terrain;
  var DEG2RAD = Math.PI / 180;

  //Lague's popular-fork defaults for the droplet sim, plus thermal + schedule
  //knobs. All overridable via opts.params; _mergeParams fills any gaps.
  var DEFAULTS = {
    //--- droplet hydraulic ---
    droplets:               0,      //0 → auto (suggestDroplets); else absolute count.
    erosionRadius:          4,      //erosion is spread over this brush so it never digs spikes.
    inertia:                0.3,    //0 = water follows gradient exactly; 1 = ignores it (straight lines).
    sedimentCapacityFactor: 4,      //how much sediment a droplet can carry per unit slope·speed·water.
    minSedimentCapacity:    0.01,   //floor so slow water on flats still carries a little (avoids dead pooling).
    erodeSpeed:             0.8,    //fraction of the capacity deficit removed per step.
    depositSpeed:           0.8,    //fraction of the excess sediment dropped per step.
    evaporateSpeed:         0.01,   //water lost per step; ends the droplet's effectiveness.
    gravity:                10,     //couples height drop → speed gain (faster water carries more).
    maxDropletLifetime:     128,    //steps before a droplet is abandoned.
    //--- thermal ---
    talusAngle:             35,     //degrees; rest angle below which slopes are stable (~35–40° rock debris).
    thermalRate:            0.5,    //fraction of the excess slope relaxed per pass.
    thermalIterations:      8,      //thermal passes, interleaved one-per-droplet-batch.
    //--- valley carve (stream power) ---
    //Droplet erosion is LOCAL and slope-limited: it carves gully-scale detail but can
    //never dig the valley-scale dendritic networks a real drainage system does (each
    //droplet only sees its one-cell drop). The valley pass is the missing macro half:
    //priority-flood fill → D8 flow routing → drainage-area accumulation → stream-power
    //incision (depth ∝ area^valleyExponent, in METERS) cut relative to the FILLED
    //surface so riverbeds descend monotonically all the way off the map, then widened
    //to talus-angle walls. Runs BEFORE the droplet batches so storms detail the valleys
    //the rivers carved. 0 = off (byte-identical to a bake without the pass).
    valleyDepthMeters:      0,      //trunk-river incision depth in world meters; 0 = off.
    valleyThresholdM2:      20000,  //drainage area (m²) where channels initiate (~2 ha).
    valleyExponent:         0.4,    //depth ∝ (area/trunkArea)^exp — how fast tributaries shallow.
    //--- strength ---
    //One intuitive "how aggressive" knob (1 = the tuned defaults above). Scaling up lets each
    //droplet CARRY more (capacity), INCISE deeper (see incision below), REDEPOSIT less
    //(depositSpeed) and RELAX banks more gently (thermalRate) — so material is carried away
    //instead of dropped a few cells downhill, which is what turns timid surface-scratch
    //erosion into real incised channels. Applied in run(). (erodeSpeed is deliberately NOT
    //scaled: the old min(0.98, 0.8·√st) saturated at st≈1.5, deadening the slider.)
    strength:               1,
    //Channel incision: how far BELOW the downstream neighbour a droplet may cut per step
    //(maxCut = −dH + incision·incisionOvershootMeters, see _dropletBatch). 0 = pure Lague
    //(never cut below the downstream neighbour — stable but shallow). null → derived from
    //strength in run(); set explicitly (the modal's "Channel depth") to control depth
    //independently of sediment transport.
    incision:               null,
    //Meters a droplet may cut below its downstream neighbour PER incision unit PER visit.
    //ABSOLUTE (meters), not a multiple of the local drop: the earlier drop-proportional
    //overshoot (−dHref·(1+incision)) exceeded the LOCAL relief by ×kDepth·(1+incision) on
    //fine grids, drilling below the whole neighbourhood — the needle-pit/speckle churn at
    //native resolution. An absolute bound keeps the slope inversion small and uniform at
    //every resolution; depth still ratchets over many visits along the drainage.
    incisionOvershootMeters: 0.1,
    //Absolute stability ceiling on a single erode OR deposit event, in WORLD METERS
    //(divided by vScale into normalized height in run()). The incision overshoot is
    //slope-proportional, so this only bites on extreme cliffs — it keeps
    //incision×steep-drop from gouging (and a laden droplet from dumping) in one step.
    //Meters, not normalized: a normalized cap means a shallow world caps at
    //centimetres and a tall one at tens of metres for the same setting.
    maxStepCutMeters:       2,
    //--- schedule ---
    seed:                   1337,   //deterministic: same seed + inputs → identical bake.
    //--- resolution normalization ---
    //World units per cell the droplet params above are tuned for. The sim measures a
    //droplet's reach and evaporation in STEPS (= cells), so without this a finer grid
    //(smaller cells) makes the same "rain" erode far more weakly and over a much shorter
    //world distance. run() rescales maxDropletLifetime ∝ 1/spacing and evaporateSpeed ∝
    //spacing against this reference, so a given set of settings carves the same WORLD-scale
    //features at any bake resolution (and world size). ~4 ≈ a 1024² bake of a 4096 m world.
    referenceSpacing:       4.0
  };

  function _mergeParams(p){
    var out = {}; p = p || {};
    for(var k in DEFAULTS){ if(DEFAULTS.hasOwnProperty(k)){
      out[k] = (p[k] === undefined || p[k] === null) ? DEFAULTS[k] : p[k];
    }}
    return out;
  }

  //Mulberry32 — tiny, fast, well-distributed deterministic PRNG. Seeding makes a
  //bake reproducible (re-running with the same seed yields the same terrain),
  //which matters for undo/redo and for tweaking one param at a time.
  function _prng(seed){
    var s = seed >>> 0;
    return function(){
      s |= 0; s = (s + 0x6D2B79F5) | 0;
      var t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  //Bilinear height AND gradient at a float position (px,py) on grid g (w wide).
  //Gradient is the per-cell rise (∂h/∂x, ∂h/∂y) used to steer the droplet downhill.
  //Caller guarantees 0 <= px <= w-1 and 0 <= py <= h-1 before calling.
  function _heightGradient(g, w, h, px, py){
    var x = px | 0, y = py | 0;
    var u = px - x, v = py - y;
    var x1 = x + 1 < w ? x + 1 : x;
    var y1 = y + 1 < h ? y + 1 : y;
    var i = y * w, i1 = y1 * w;
    var nw = g[i + x],  ne = g[i + x1];
    var sw = g[i1 + x], se = g[i1 + x1];
    return {
      height: nw * (1 - u) * (1 - v) + ne * u * (1 - v) + sw * (1 - u) * v + se * u * v,
      gx: (ne - nw) * (1 - v) + (se - sw) * v,
      gy: (sw - nw) * (1 - u) + (se - ne) * u
    };
  }

  //Precompute the erosion brush: cell offsets within `radius` and weights that
  //fall off linearly to the rim, normalized to sum 1. Spreading each erode event
  //over this brush is what keeps droplets from drilling single-texel pits.
  function _buildBrush(radius){
    var r = Math.max(1, radius | 0);
    var dx = [], dy = [], wt = [], sum = 0;
    for(var y = -r; y <= r; y++){
      for(var x = -r; x <= r; x++){
        var d = Math.sqrt(x * x + y * y);
        if(d < r){ var ww = 1 - d / r; dx.push(x); dy.push(y); wt.push(ww); sum += ww; }
      }
    }
    for(var k = 0; k < wt.length; k++) wt[k] /= sum;
    return { dx: dx, dy: dy, wt: wt, r: r };
  }

  //Deposit `amt` at the four corners of cell (nx,ny), bilinearly weighted by the
  //sub-cell offset so material lands where the droplet actually was.
  function _deposit(g, w, h, nx, ny, ox, oy, amt){
    var i = ny * w + nx;
    var x1 = nx + 1 < w ? 1 : 0;
    var y1 = ny + 1 < h ? w : 0;
    g[i]           += amt * (1 - ox) * (1 - oy);
    g[i + x1]      += amt * ox * (1 - oy);
    g[i + y1]      += amt * (1 - ox) * oy;
    g[i + x1 + y1] += amt * ox * oy;
  }

  //Erode `amt` from grid g, spread over the precomputed brush around (nx,ny).
  //Out-of-bounds brush cells are skipped and the remaining weights renormalized so
  //edge cells still erode the full amount rather than under-cutting.
  function _erode(g, w, h, nx, ny, brush, amt){
    var dxs = brush.dx, dys = brush.dy, wts = brush.wt, n = wts.length;
    var valid = 0;
    for(var k = 0; k < n; k++){
      var x = nx + dxs[k], y = ny + dys[k];
      if(x >= 0 && x < w && y >= 0 && y < h) valid += wts[k];
    }
    if(valid <= 0){ g[ny * w + nx] -= amt; return; }
    var scale = amt / valid;
    for(var j = 0; j < n; j++){
      var ex = nx + dxs[j], ey = ny + dys[j];
      if(ex >= 0 && ex < w && ey >= 0 && ey < h) g[ey * w + ex] -= wts[j] * scale;
    }
  }

  //Simulate `count` droplets, mutating g in place and accumulating the flow and
  //sediment-transport byproduct maps. One macro-batch of the interleaved schedule.
  //`brush` spreads erode events; `depBrush` (smaller) spreads over-capacity deposits
  //so shed sediment builds fans instead of per-step bilinear speckle bumps.
  function _dropletBatch(g, w, h, count, P, brush, depBrush, rng, flow, sediment){
    var maxX = w - 1, maxY = h - 1;
    for(var drop = 0; drop < count; drop++){
      var posX = rng() * maxX, posY = rng() * maxY;
      var dirX = 0, dirY = 0, speed = 1, water = 1, sed = 0;
      for(var life = 0; life < P.maxDropletLifetime; life++){
        var nodeX = posX | 0, nodeY = posY | 0;
        var offX = posX - nodeX, offY = posY - nodeY;
        var hg = _heightGradient(g, w, h, posX, posY);

        //Steer: blend the old direction with the downhill gradient by inertia.
        dirX = dirX * P.inertia - hg.gx * (1 - P.inertia);
        dirY = dirY * P.inertia - hg.gy * (1 - P.inertia);
        var len = Math.sqrt(dirX * dirX + dirY * dirY);
        if(len !== 0){ dirX /= len; dirY /= len; }
        posX += dirX; posY += dirY;

        //Dead (sitting in a flat pit) or ran off the edge → this droplet is done.
        if((dirX === 0 && dirY === 0) || posX < 0 || posX > maxX || posY < 0 || posY > maxY) break;

        var newHeight = _heightGradient(g, w, h, posX, posY).height;
        var dH = newHeight - hg.height;   //negative downhill, positive uphill
        //The same drop expressed at the tuned reference spacing (see UNITS header):
        //all slope-derived budgets below use dHref so a given WORLD slope yields the
        //same world-meters cut/carry at any bake resolution.
        var dHref = dH * P._kDepth;

        flow[nodeY * w + nodeX] += water; //water passing through this node this step

        //Carrying capacity grows with downhill steepness, speed and remaining water.
        //The floor is slope-RELATIVE (a few % of a talus-steep drop, set in run()): the
        //old absolute 0.01 dwarfed typical normalized drops (~0.001-0.003), making
        //capacity nearly slope-independent and killing the slope→incision feedback.
        var capacity = Math.max(-dHref, P._capFloor) * speed * water * P.sedimentCapacityFactor;

        if(sed > capacity || dH > 0){
          if(dH > 0){
            //Flowed uphill into a pit: fill it — only enough to reach the new height,
            //never overflowing, and locally (bilinear) so the droplet can continue.
            var pitFill = Math.min(dH, sed);
            sed -= pitFill;
            _deposit(g, w, h, nodeX, nodeY, offX, offY, pitFill);
          } else {
            //Over capacity: shed sediment. Capped like erosion (a laden droplet sheds
            //over several steps instead of dumping a bump) and spread over the small
            //deposit brush — per-step 4-texel splats were the mottled-speckle artifact.
            var deposit = (sed - capacity) * P.depositSpeed;
            if(deposit > P._maxStepCut) deposit = P._maxStepCut;
            sed -= deposit;
            _erode(g, w, h, nodeX, nodeY, depBrush, -deposit);
          }
        } else {
          //Under capacity: erode. Lague's clamp (never more than the height drop, so the
          //slope can't invert) also pins channel depth to one cell-drop per visit — so we
          //allow a controlled ABSOLUTE overshoot below the downstream level (incision ×
          //incisionOvershootMeters; 0 = classic behaviour), under the per-step cap. The
          //overshoot uses the REAL local drop (−dH, not dHref): a scaled drop here would
          //invert slopes by ×kDepth·(1+incision) of the local relief on fine grids —
          //needle pits + speckle churn. Flats (−dH≈0) still can't be drilled deep, mild
          //overdig self-heals (a droplet entering the dip has dH>0 and deposits), and the
          //brush spread keeps it a channel, not a needle.
          var maxCut = (-dH) + P._incision * P._incisionOver;
          if(maxCut > P._maxStepCut) maxCut = P._maxStepCut;
          var erodeAmt = Math.min((capacity - sed) * P.erodeSpeed, maxCut);
          _erode(g, w, h, nodeX, nodeY, brush, erodeAmt);
          sed += erodeAmt;
        }

        //Faster on descents: a drop of −dH turns into speed (v² += 2g·drop, gravity folded in).
        //⚠ dH is NEGATIVE downhill, so it is speed² MINUS dH·g. Lague's original (and this
        //engine until 2026-10-06) wrote `+ dH·g`, which SLOWS water on every descent: 45 % of
        //downhill steps ran at speed < 0.05, and since capacity ∝ speed the water dropped its
        //load halfway down each slope instead of cutting a channel — the bake "didn't look
        //river-carved". Fixed: mean downhill speed 0.39 → 1.41, channels ~1.7× deeper.
        //A little water evaporates each step until the droplet peters out. Uses dHref so
        //the speed profile along a WORLD path is resolution-invariant too.
        speed = Math.sqrt(Math.max(0, speed * speed - dHref * P.gravity));
        water *= (1 - P.evaporateSpeed);
        sediment[nodeY * w + nodeX] += sed;
      }
    }
  }

  //One thermal-erosion pass: 8-neighbour angle-of-repose relaxation, single-buffer
  //(race-tolerant) per Axel Paris. `Tortho` is the max stable height drop to an
  //orthogonal neighbour (one cell away); diagonals are sqrt(2) cells away so their
  //threshold is scaled up by the neighbour distance. Accumulates moved material
  //into `talus` (the scree-depth byproduct that drives boulder/rock scatter).
  var _NB = [
    [-1, 0, 1], [1, 0, 1], [0, -1, 1], [0, 1, 1],
    [-1, -1, 1.41421356], [1, -1, 1.41421356], [-1, 1, 1.41421356], [1, 1, 1.41421356]
  ];
  //`flow`/`flowRef` (optional) shield carved channels from being refilled: interleaved
  //relaxation is what keeps banks from over-steepening, but unmasked it also collapses
  //every channel wall steeper than the rest angle back INTO the channel — the "no matter
  //the settings the channels stay shallow" failure. True channels carry flux orders of
  //magnitude above the mean, so a soft knee on flow/flowRef attenuates movement only
  //there; ordinary talus below cliffs (near-zero flux) is untouched. Pass flow=null (or
  //flowRef 0) for the classic unmasked pass.
  function _thermalPass(g, w, h, Tortho, rate, talus, flow, flowRef){
    var useFlow = !!flow && flowRef > 0;
    var invRef = useFlow ? 1 / flowRef : 0;
    for(var y = 0; y < h; y++){
      for(var x = 0; x < w; x++){
        var i = y * w + x, hc = g[i];
        var sumExcess = 0, maxExcess = 0;
        //Two passes over the 8 neighbours: first to measure excess, then to move it.
        for(var n = 0; n < 8; n++){
          var nx = x + _NB[n][0], ny = y + _NB[n][1];
          if(nx < 0 || nx >= w || ny < 0 || ny >= h){ _ex[n] = 0; continue; }
          var e = (hc - g[ny * w + nx]) - Tortho * _NB[n][2];
          if(e > 0){ _ex[n] = e; sumExcess += e; if(e > maxExcess) maxExcess = e; }
          else _ex[n] = 0;
        }
        if(sumExcess <= 0) continue;
        //Move half the largest excess this pass, shared among the unstable
        //neighbours in proportion to how far each is over the rest angle.
        var move = rate * maxExcess * 0.5;
        if(useFlow){
          var fm = flow[i] * invRef;
          //~1 off-channel, →0.2 in strong channels: mostly shields carved walls from
          //being avalanched back in, but keeps enough relaxation in the bed to heal
          //the needle artifacts deep incision can drill (fully shielded beds pit).
          move *= 0.2 + 0.8 / (1 + fm * fm);
        }
        g[i] -= move;
        if(talus) talus[i] += move;
        for(var m = 0; m < 8; m++){
          if(_ex[m] > 0){
            var mx = x + _NB[m][0], my = y + _NB[m][1];
            g[my * w + mx] += move * (_ex[m] / sumExcess);
          }
        }
      }
    }
  }
  var _ex = new Float64Array(8); //scratch reused across cells; avoids per-cell alloc.

  //Raise every interior cell that sits below ALL 8 neighbours to the lowest of them.
  function _fillCellSinks(g, w, h){
    for(var y = 1; y < h - 1; y++){
      for(var x = 1; x < w - 1; x++){
        var i = y * w + x, mn = Infinity;
        for(var k = 0; k < 8; k++){ var v = g[i + _NB[k][1] * w + _NB[k][0]]; if(v < mn) mn = v; }
        if(g[i] < mn) g[i] = mn;
      }
    }
  }

  //Reference flux for the thermal channel shield: 8× the mean nonzero flow, so the soft
  //knee (1/(1+(f/ref)²)) leaves cells near the mean untouched and only damps the strong
  //channels sitting far above it. 0 (no flow yet) disables the mask.
  function _flowRef(flow){
    var sum = 0, cnt = 0;
    for(var i = 0; i < flow.length; i++){ var f = flow[i]; if(f > 0){ sum += f; cnt++; } }
    return cnt ? 8 * (sum / cnt) : 0;
  }

  //--- valley carve (stream power) helpers -----------------------------------

  //Priority-flood depression fill (Barnes 2014): seed the border into a min-heap, pop
  //the lowest rim cell, claim unvisited neighbours at max(their height, rim + eps).
  //Result F is g with every pit raised to its spill level plus a tiny monotone gradient,
  //so EVERY cell has a strictly descending path to the border — the property the flow
  //router needs (unfilled pits truncate the drainage tree into disconnected fragments).
  function _priorityFlood(g, w, h){
    var n = w * h, EPS = 1e-6;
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

  //D8 steepest descent on the filled surface (distance-weighted so diagonals compete
  //fairly), then drainage-area accumulation in topological order (Kahn queue on the
  //in-degree of the flow graph — no sort). Returns { A, down }: A[i] = cells draining
  //through i (incl. itself), down[i] = downstream cell index or -1 (drains off-map).
  function _flowAccumulate(F, w, h){
    var n = w * h;
    var down = new Int32Array(n);
    var indeg = new Uint8Array(n);
    var i, x, y, k;
    for(y = 0; y < h; y++){
      for(x = 0; x < w; x++){
        i = y * w + x;
        var best = -1, bestDrop = 0, fi = F[i];
        for(k = 0; k < 8; k++){
          var nx = x + _NB[k][0], ny = y + _NB[k][1];
          if(nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
          var j = ny * w + nx;
          var drop = (fi - F[j]) / _NB[k][2];
          if(drop > bestDrop){ bestDrop = drop; best = j; }
        }
        down[i] = best;                       //-1 = local outlet (border cells draining off)
        if(best >= 0) indeg[best]++;
      }
    }
    var A = new Float32Array(n);
    for(i = 0; i < n; i++) A[i] = 1;
    var queue = new Uint32Array(n), head = 0, tail = 0;
    for(i = 0; i < n; i++){ if(indeg[i] === 0) queue[tail++] = i; }
    while(head < tail){
      i = queue[head++];
      var d = down[i];
      if(d >= 0){
        A[d] += A[i];
        if(--indeg[d] === 0) queue[tail++] = d;
      }
    }
    return { A: A, down: down };
  }

  //The valley pass. Mutates g in place; returns the normalized drainage map (A/Amax,
  //the water system's river skeleton) or null when the pass is inactive/degenerate.
  //Incision: bed = filled − depth(area) at channel cells (area > threshold), where
  //depth = valleyDepthMeters · (area/trunkArea)^exp, feathered near the channel-
  //initiation threshold so tributary heads taper in. Cutting relative to the FILLED
  //surface makes each riverbed strictly descending downstream (fill is non-increasing
  //along flow, depth is non-decreasing with area). Walls: two chamfer min-propagation
  //sweeps expand each bed cell into a talus-angle cone, so deep trunks get wide
  //V-valleys and shallow tributaries stay narrow — without planing any terrain the
  //cones don't reach (non-channel bed starts at +∞; g only ever moves DOWN via min).
  function _carveValleys(g, w, h, P, spacingWorld, vScale){
    var n = w * h;
    var cellArea = spacingWorld * spacingWorld;
    var A0 = P.valleyThresholdM2;
    var F = _priorityFlood(g, w, h);
    var fa = _flowAccumulate(F, w, h);
    var A = fa.A;
    var Amax = 0, i;
    for(i = 0; i < n; i++){ if(A[i] > Amax) Amax = A[i]; }
    var trunkArea = Amax * cellArea;
    if(trunkArea <= 2 * A0){                 //world smaller than a single catchment — nothing to carve
      for(i = 0; i < n; i++) A[i] /= (Amax || 1);
      return A;
    }
    var dMax = P.valleyDepthMeters / (vScale > 1e-6 ? vScale : 1);
    var exp = P.valleyExponent;
    var bed = new Float32Array(n);
    for(i = 0; i < n; i++){
      var area = A[i] * cellArea;
      if(area > A0){
        var t = (area - A0) / A0;            //smoothstep 0→1 over [A0, 2·A0]: feathered heads
        if(t > 1) t = 1;
        t = t * t * (3 - 2 * t);
        bed[i] = F[i] - dMax * Math.pow(area / trunkArea, exp) * t;
      } else {
        bed[i] = Infinity;
      }
    }
    //Chamfer wall expansion: forward + backward raster sweeps propagate min(bed + wall
    //slope · distance); two sweeps resolve monotone cones to within the usual chamfer
    //anisotropy (~5%), plenty for terrain walls the thermal pass will still relax.
    var ko = Math.tan(P.talusAngle * DEG2RAD) * spacingWorld / (vScale > 1e-6 ? vScale : 1);
    var kd = ko * 1.41421356;
    var x, y, b;
    for(y = 0; y < h; y++){
      var row = y * w, up = row - w;
      for(x = 0; x < w; x++){
        i = row + x; b = bed[i];
        if(x > 0             && bed[i - 1]      + ko < b) b = bed[i - 1] + ko;
        if(y > 0){
          if(bed[up + x]                        + ko < b) b = bed[up + x] + ko;
          if(x > 0     && bed[up + x - 1]       + kd < b) b = bed[up + x - 1] + kd;
          if(x < w - 1 && bed[up + x + 1]       + kd < b) b = bed[up + x + 1] + kd;
        }
        bed[i] = b;
      }
    }
    for(y = h - 1; y >= 0; y--){
      var row2 = y * w, dn = row2 + w;
      for(x = w - 1; x >= 0; x--){
        i = row2 + x; b = bed[i];
        if(x < w - 1         && bed[i + 1]      + ko < b) b = bed[i + 1] + ko;
        if(y < h - 1){
          if(bed[dn + x]                        + ko < b) b = bed[dn + x] + ko;
          if(x < w - 1 && bed[dn + x + 1]       + kd < b) b = bed[dn + x + 1] + kd;
          if(x > 0     && bed[dn + x - 1]       + kd < b) b = bed[dn + x - 1] + kd;
        }
        bed[i] = b;
      }
    }
    for(i = 0; i < n; i++){ if(bed[i] < g[i]) g[i] = bed[i]; }
    for(i = 0; i < n; i++) A[i] /= Amax;     //byproduct: normalized drainage (river skeleton)
    return A;
  }

  T.ErosionBake = {
    DEFAULTS: DEFAULTS,

    //A sensible droplet budget for a grid: ~half a droplet per cell. The paper cites
    //~32768 iterations for 1024² (≈0.03/cell) as adequate; 0.5/cell is a richer bake
    //that still finishes in a second or two of JS for editor-scale maps.
    suggestDroplets: function(w, h){ return Math.max(1000, Math.round(w * h * 0.5)); },

    //run(opts) — the bake.
    //  opts.grid        Float32Array|Array of normalized heights 0..1, length w*h, row-major.
    //  opts.w, opts.h   grid dimensions in cells.
    //  opts.geom        { spacingWorld, vScale } — world units per cell, world height of a full 0..1.
    //  opts.params      overrides for DEFAULTS (optional).
    //  opts.applyMask   Float32Array|Array of 0..1 weights, length w*h (optional; null = whole map).
    //  opts.onProgress  fn(fraction0to1, phaseLabel) (optional).
    //Returns { grid, maps:{ flow, sediment, deposition, talus, drainage }, w, h }.
    //`drainage` is null unless the valley pass ran (valleyDepthMeters > 0). `grid` is a
    //fresh array; the caller's input grid is never mutated.
    run: function(opts){
      opts = opts || {};
      var w = opts.w | 0, h = opts.h | 0, src = opts.grid;
      if(!src || !w || !h || src.length < w * h){
        throw new Error('[ErosionBake] opts.grid + opts.w + opts.h are required (grid length must be w*h)');
      }
      var geom = opts.geom || {};
      var spacingWorld = geom.spacingWorld || 1, vScale = geom.vScale || 1;
      var P = _mergeParams(opts.params);
      if(!P.droplets) P.droplets = this.suggestDroplets(w, h);

      //Resolution / world-scale normalization (see referenceSpacing in DEFAULTS). The droplet
      //sim counts reach + evaporation in STEPS (= cells), so on a finer grid the same settings
      //erode weakly and over too short a world distance. Stretch the per-droplet step budget by
      //refSpacing/spacing (finer cells → proportionally more, smaller steps to cover the same
      //ground) and shrink per-step evaporation to match, so a given "rain"/strength carves the
      //same WORLD features at any bake resolution. Clamped so an extreme grid can't blow up the
      //step count. (Thermal is already scale-correct via Tortho below, so it's untouched.)
      var refSpacing = P.referenceSpacing || 4.0;
      var kScale = refSpacing / (spacingWorld > 1e-6 ? spacingWorld : refSpacing);
      if(kScale < 0.25) kScale = 0.25; else if(kScale > 4) kScale = 4;
      P.maxDropletLifetime = Math.max(8, Math.round(P.maxDropletLifetime * kScale));
      P.evaporateSpeed = Math.min(0.5, P.evaporateSpeed / kScale);

      //Slope→budget conversion (see UNITS header): dHref = dH·kDepth is the one-cell
      //drop this world slope would have at reference spacing, so capacity/cut/gravity
      //budgets are resolution-invariant IN WORLD METERS. Wider clamp than kScale — this
      //one sets carving depth, and a 2 m-cell bake of a 4096 m world needs the full ×2.
      P._kDepth = refSpacing / (spacingWorld > 1e-6 ? spacingWorld : refSpacing);
      if(P._kDepth < 0.25) P._kDepth = 0.25; else if(P._kDepth > 8) P._kDepth = 8;

      //Per-event erode/deposit ceiling: meters → normalized (0.05 guards tiny-vScale
      //worlds where metres are a huge normalized fraction).
      P._maxStepCut = Math.min(0.05, P.maxStepCutMeters / (vScale > 1e-6 ? vScale : 1));

      //Strength: scale carry up, redeposit down, and bank relaxation down, so eroded material
      //actually leaves the slope instead of settling a few cells on. capacity grows linearly
      //(carry a lot more), deposit-speed shrinks (carry away), thermal-rate shrinks (carve
      //hard → refill banks gently). erodeSpeed stays put — its old min(0.98, ·√st) scaling
      //saturated at st≈1.5 and made the slider do nothing. Depth itself comes from incision
      //(derived below unless the caller sets it), which never clamp-saturates, so strength
      //1→8 stays monotone and visibly different. At strength 1 these are no-ops.
      var st = P.strength > 0 ? P.strength : 1;
      if(st !== 1){
        P.sedimentCapacityFactor *= st;
        P.depositSpeed = P.depositSpeed / Math.sqrt(st);
        P.thermalRate = P.thermalRate / Math.sqrt(st);
      }
      var incision = (P.incision != null) ? P.incision : (st - 1) * 0.5;
      if(incision < 0) incision = 0; else if(incision > 4) incision = 4;
      P._incision = incision;
      //Per-visit incision overshoot, meters → normalized (see incisionOvershootMeters).
      P._incisionOver = P.incisionOvershootMeters / (vScale > 1e-6 ? vScale : 1);

      var onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
      var rng = _prng(P.seed >>> 0);

      var g = Float32Array.from(src);          //working copy — leave caller's grid intact
      var flow = new Float32Array(w * h);
      var sediment = new Float32Array(w * h);
      var talus = new Float32Array(w * h);

      //Real talus angle → max stable NORMALIZED height drop over one orthogonal cell.
      //vexag = vertical exaggeration; a steep angle on a stretched grid is reached
      //by a smaller normalized delta, so we divide the slope ratio by it.
      //(Tortho is a normalized-height delta: the world drop tan(angle)*spacingWorld
      //expressed as a fraction of vScale, i.e. tan(angle)/vexag.)
      var vexag = vScale / spacingWorld;
      var Tortho = Math.tan(P.talusAngle * DEG2RAD) / vexag;

      //Slope-relative capacity floor: at most a few % of a talus-steep drop, so capacity is
      //slope-dominated on any world scale. Expressed in REFERENCE space (tan·refSpacing/
      //vScale) since it competes with dHref, not dH — so the floor is scale-invariant in
      //the same units as the budgets it floors. The configured minSedimentCapacity stays
      //an upper bound so explicit low overrides hold.
      var TorthoRef = Math.tan(P.talusAngle * DEG2RAD) * refSpacing / (vScale > 1e-6 ? vScale : 1);
      P._capFloor = Math.min(P.minSedimentCapacity, 0.05 * TorthoRef);

      var brush = _buildBrush(P.erosionRadius);
      //Smaller spread for over-capacity deposits (half the erode radius): wide enough to
      //kill per-step splat speckle, narrow enough that fans still read as landforms.
      var depBrush = _buildBrush(Math.max(1, P.erosionRadius >> 1));

      //Valley carve FIRST (stream power, see DEFAULTS): rivers dig the macro dendritic
      //network, then the droplet storms below detail it (their flow concentrates into
      //the fresh valleys, reinforcing the same drainage).
      var drainage = null;
      if(P.valleyDepthMeters > 0){
        if(onProgress) onProgress(0.02, 'valleys');
        drainage = _carveValleys(g, w, h, P, spacingWorld, vScale);
        if(onProgress) onProgress(0.08, 'valleys');
      }

      //Interleave: split the droplet budget into `thermalIterations` batches, each
      //followed by one flow-masked thermal relaxation pass so banks never over-steepen
      //but the channels the droplets just carved don't get refilled.
      var pBase = drainage ? 0.08 : 0, pSpan = 1 - pBase;
      var batches = Math.max(1, P.thermalIterations);
      var perBatch = Math.ceil(P.droplets / batches);
      for(var b = 0; b < batches; b++){
        _dropletBatch(g, w, h, perBatch, P, brush, depBrush, rng, flow, sediment);
        _thermalPass(g, w, h, Tortho, P.thermalRate, talus, flow, _flowRef(flow));
        if(onProgress) onProgress(pBase + pSpan * (b + 1) / (batches + 1), 'eroding');
      }
      //Final light settle so freshly deposited fans relax to the rest angle (unmasked:
      //half rate, and fans sit off-channel anyway).
      _thermalPass(g, w, h, Tortho, P.thermalRate * 0.5, talus, null, 0);

      //Fill SINGLE-CELL sinks up to their lowest neighbour. With water that actually speeds up
      //downhill (see the speed note in _dropletBatch) the bake cuts metres where it used to
      //scratch, and leaves the odd one-cell dimple ~1 m deep: below the talus angle, so the
      //settle above never touches it, but a texel lower than all 8 neighbours reads as a
      //speckle in the lighting. Real hollows wider than one cell are left alone.
      _fillCellSinks(g, w, h);

      //Clamp the eroded surface back into range.
      for(var i = 0; i < w * h; i++){ var v = g[i]; g[i] = v < 0 ? 0 : (v > 1 ? 1 : v); }

      //Signed deposition/erosion map: +added, −removed (paper's "delta" byproduct).
      var deposition = new Float32Array(w * h);
      for(var j = 0; j < w * h; j++) deposition[j] = g[j] - src[j];

      //Regional scope: keep the original height where the mask is 0, full erosion
      //where it is 1, feathered between. Flow was still routed over the true surface.
      var mask = opts.applyMask;
      if(mask){
        for(var k = 0; k < w * h; k++){
          var m = mask[k]; if(m < 0) m = 0; else if(m > 1) m = 1;
          g[k] = src[k] + (g[k] - src[k]) * m;
        }
      }

      if(onProgress) onProgress(1, 'done');
      //`drainage` (normalized accumulation, valley pass only) is the river skeleton —
      //the natural seed for the future water-bodies system and river auto-paint.
      return { grid: g, maps: { flow: flow, sediment: sediment, deposition: deposition, talus: talus, drainage: drainage }, w: w, h: h };
    }
  };
})();
