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
//matching everything else in the layer model. The droplet sim is scale-relative
//and runs in this normalized / unit-cell space exactly like Lague's reference, so
//its published default params apply unchanged. The THERMAL talus angle, however,
//is a real-world angle, so it must account for the grid's vertical exaggeration
//(vScale / spacingWorld) — see Tortho below.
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
    //--- strength ---
    //One intuitive "how aggressive" knob (1 = the tuned defaults above). Scaling up lets each
    //droplet CARRY more (capacity), CUT faster (erodeSpeed) and REDEPOSIT less (depositSpeed) —
    //so material is carried away instead of dropped a few cells downhill, which is what turns
    //timid surface-scratch erosion into real incised channels. Applied in run().
    strength:               1,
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
  function _dropletBatch(g, w, h, count, P, brush, rng, flow, sediment){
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

        flow[nodeY * w + nodeX] += water; //water passing through this node this step

        //Carrying capacity grows with downhill steepness, speed and remaining water.
        var capacity = Math.max(-dH, P.minSedimentCapacity) * speed * water * P.sedimentCapacityFactor;

        if(sed > capacity || dH > 0){
          //Over capacity, or flowed uphill into a pit: drop sediment. Filling a pit
          //(dH>0) deposits only enough to reach the new height, never overflowing.
          var deposit = (dH > 0) ? Math.min(dH, sed) : (sed - capacity) * P.depositSpeed;
          sed -= deposit;
          _deposit(g, w, h, nodeX, nodeY, offX, offY, deposit);
        } else {
          //Under capacity: erode, but never more than the height drop (don't invert
          //the slope). Spread over the brush so it carves a channel, not a needle.
          var erodeAmt = Math.min((capacity - sed) * P.erodeSpeed, -dH);
          _erode(g, w, h, nodeX, nodeY, brush, erodeAmt);
          sed += erodeAmt;
        }

        //Faster on descents (dH<0 with the +gravity coupling is Lague's convention),
        //and a little water evaporates each step until the droplet peters out.
        speed = Math.sqrt(Math.max(0, speed * speed + dH * P.gravity));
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
  function _thermalPass(g, w, h, Tortho, rate, talus){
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
    //Returns { grid, maps:{ flow, sediment, deposition, talus }, w, h }. `grid` is a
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

      //Strength: scale carry/cut up and redeposit down so eroded material actually leaves the
      //slope instead of settling a few cells on. capacity grows linearly (carry a lot more),
      //erode-speed sub-linearly (don't over-spike), deposit-speed shrinks (carry away). At
      //strength 1 these are no-ops.
      var st = P.strength > 0 ? P.strength : 1;
      if(st !== 1){
        P.sedimentCapacityFactor *= st;
        P.erodeSpeed = Math.min(0.98, P.erodeSpeed * Math.sqrt(st));
        P.depositSpeed = P.depositSpeed / Math.sqrt(st);
      }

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

      var brush = _buildBrush(P.erosionRadius);

      //Interleave: split the droplet budget into `thermalIterations` batches, each
      //followed by one thermal relaxation pass so banks never over-steepen.
      var batches = Math.max(1, P.thermalIterations);
      var perBatch = Math.ceil(P.droplets / batches);
      for(var b = 0; b < batches; b++){
        _dropletBatch(g, w, h, perBatch, P, brush, rng, flow, sediment);
        _thermalPass(g, w, h, Tortho, P.thermalRate, talus);
        if(onProgress) onProgress((b + 1) / (batches + 1), 'eroding');
      }
      //Final light settle so freshly deposited fans relax to the rest angle.
      _thermalPass(g, w, h, Tortho, P.thermalRate * 0.5, talus);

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
      return { grid: g, maps: { flow: flow, sediment: sediment, deposition: deposition, talus: talus }, w: w, h: h };
    }
  };
})();
