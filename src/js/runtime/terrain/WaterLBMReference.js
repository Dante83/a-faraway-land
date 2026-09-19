//WaterLBMReference — the CPU reference for the lattice-Boltzmann shallow-water solver.
//
//WHAT THIS IS FOR. The river solver itself runs on the GPU (WaterLBM.js, milestone 2). This
//is the same method in plain JS on small grids, so that the physics can be tested in Node
//without a browser (tests/test-water-lbm/), and so the GPU passes have something to be
//checked against cell by cell. Keep the two in step: every equation here has a twin there.
//Design and references: WATER-LBM.md.
//
//THE METHOD (Zhou, "Lattice Boltzmann Methods for Shallow Water Flows", 2004). D2Q9: per
//cell, nine distributions f[a] travelling along the lattice directions c[a] at speed e =
//dx/dt. Depth h = sum f, momentum h*u = e * sum c[a] f[a]. Each step:
//  1. COLLIDE toward the shallow-water equilibrium (below), BGK with relaxation tau, raised
//     locally, optionally, by a SMAGORINSKY eddy viscosity (Hou et al. 1996, as Zhou uses it):
//     tau_eff = (tau + sqrt(tau^2 + 18 sqrt2 Cs^2 Q / (h e^2))) / 2, Q = |Pi_neq|, the
//     non-equilibrium momentum flux. Smooth flow keeps the low base viscosity (a channel
//     reaches Manning's depth); fronts and jumps get the viscosity they need (a dam break's
//     wake stops ringing).
//     Bed friction (Manning) and any body force enter by the exact-difference method: the
//     collided f gets feq(h, u*) - feq(h, u), which changes the momentum by exactly
//     h*(u* - u) and is stable for any friction, including the huge |u|/h^(4/3) of a film.
//  2. STREAM to the neighbours, adding the CENTRED bed-slope force on the way: a
//     distribution moving i -> j gains  -W * (g/e^2) * (h_i + h_j)/2 * (b_j - b_i),
//     W = 1/3 on the axes and 1/12 on the diagonals, twice the equilibrium's gh^2 weights.
//     That weighting is what makes still water over a bumpy bed stay EXACTLY still: at
//     rest, h_i - h_j = b_j - b_i, so the arriving population becomes w g h_j^2 / e^2, the
//     destination's own equilibrium, and the momentum sums to zero. (A single 1/6 weight
//     for all eight gives the same total force but leaves a residual current of
//     centimetres per second; the lake-at-rest test caught it.)
//     The term only moves momentum, and it cancels in pairs across a link, so it is applied
//     only where BOTH cells are wet; one-sided at a shoreline it creates water.
//  3. WET/DRY. A distribution heading into a DRY cell whose bed stands above the source
//     cell's surface is bounced back (the water meets a bank). Any other dry cell simply
//     receives it, which is how water climbs onto dry ground and ponds find shorelines.
//     Thin fronts are where this method breaks (a dam break over a dry bed put cells a
//     few mm deep at 16-19 m/s against e = 18.8, and neighbours flickered wet/dry), so:
//     - every cell's speed is capped at uCapFrac * e (default 0.5), mass-conserving, by
//       exact difference: flow that fast is outside what the lattice can represent;
//     - a DRY cell does not relax toward rest (that stalled fronts); it is reset to the
//       equilibrium of what arrived, with its momentum capped;
//     - a cell whose arrivals sum NEGATIVE (a neighbour's backward population at high
//       Froude) is zeroed, and that deficit is taken back from all wet cells in
//       proportion, so the total volume stays exact.
//  4. BOUNDARIES: fixed-level (Dirichlet) cells, mass sources, and the domain edge (wall,
//     open, or periodic).
//
//KNOWN LIMITS (tests/test-water-lbm/check-physics.js measures them):
//  - a transcritical point (flow speed = wave speed, e.g. at a dam) shows a local overshoot
//    and dip of ~20% while the far field, the middle state and the shock are right;
//  - a front advancing over DRY ground travels far slower than Ritter's 2 sqrt(g h0).
//  - banks bounce back (no-slip) while Manning's n already includes bank drag, so a narrow
//    channel runs deep: +15% in 6 cells, +7% in 12 (hero-creek's main channel).
//  The first two are transients. The steady state the river bake wants is set by the balances
//  (lake at rest, Manning, mass), which are exact or within a few percent.
//
//UNITS: SI throughout. Heights and depths in metres, velocities in m/s, discharge in m^3/s.
//PURE COMPUTE: typed arrays in and out, no DOM, no Three.

ALand.runtime = ALand.runtime || {};
ALand.runtime.terrain = ALand.runtime.terrain || {};

(function(){
  var CX = [0, 1, 0, -1, 0, 1, -1, -1, 1];
  var CY = [0, 0, 1, 0, -1, 1, 1, -1, -1];
  var OPP = [0, 3, 4, 1, 2, 7, 8, 5, 6];
  //Direction index from (cx, cy): DIR[(cy + 1) * 3 + (cx + 1)].
  var DIR = [7, 4, 8, 3, 0, 1, 6, 2, 5];
  var G = 9.81;

  //Zhou's shallow-water equilibrium for one cell. out[0..8].
  //  f0 = h - 5gh^2/(6e^2) - 2h|u|^2/(3e^2)
  //  axis (1-4):      gh^2/(6e^2)  + h(c.u)/(3e)  + h(c.u)^2/(2e^2) - h|u|^2/(6e^2)
  //  diagonal (5-8):  gh^2/(24e^2) + h(c.u)/(12e) + h(c.u)^2/(8e^2) - h|u|^2/(24e^2)
  //(c is the integer direction, so e_a.u = e * c.u.)
  function equilibrium(out, h, ux, uy, e, g){
    var e2 = e * e;
    var uu = ux * ux + uy * uy;
    var gh2 = g * h * h;
    out[0] = h - 5 * gh2 / (6 * e2) - 2 * h * uu / (3 * e2);
    for(var a = 1; a < 9; a++){
      var cu = CX[a] * ux + CY[a] * uy;
      if(a < 5) out[a] = gh2 / (6 * e2) + h * cu / (3 * e) + h * cu * cu / (2 * e2) - h * uu / (6 * e2);
      else      out[a] = gh2 / (24 * e2) + h * cu / (12 * e) + h * cu * cu / (8 * e2) - h * uu / (24 * e2);
    }
    return out;
  }

  //opts:
  //  w, h            grid size (cells)
  //  dx              cell size, m (default 1)
  //  bed             Float64Array(w*h), bed elevation, m
  //  depth0          initial depth, m (Float64Array or number; default 0)
  //  ux0, uy0        initial velocity, m/s (arrays or numbers; default 0)
  //  e               lattice speed, m/s. Default: max(2*sqrt(g*hMax), 3*uMax, 1) over the
  //                  initial state, `hMax` and `uMax` if given. Stability wants g*h/e^2 <= 1/4
  //                  AND the fastest flow well under e (a dam-break front at 2 sqrt(g h0)
  //                  with e = 2 sqrt(g h0) blows up): pass uMax for fast flows.
  //  uMax            fastest flow to plan the lattice speed for (m/s)
  //  hMax            deepest water to plan the lattice speed for (m)
  //  tau             BGK relaxation (default 0.515: viscosity e*dx*(2 tau - 1)/6, ~0.04 m^2/s at
  //                  e = 7.5, inside the eddy viscosity quoted for real rivers. At 0.55 the
  //                  lattice viscosity added about as much drag as Manning in a 6 m channel.)
  //  manningN        Manning n (default 0.035, the same as the D8 solve); 0 = frictionless
  //  hDry            below this a cell is dry (default 1e-3 m)
  //  hMin            film depth below which velocity is desingularized toward zero (default 0.01 m)
  //  uCapFrac        speed cap as a fraction of e (default 0.5)
  //  smagorinsky     Smagorinsky constant Cs (default 0 = plain BGK). Measured: Cs 0.15 made
  //                  the dam break's middle state WORSE (0.264 vs 0.316 m) and the dry front
  //                  slower; kept as an option, not a default.
  //  edge            'wall' (free-slip mirror) | 'open' (zero-gradient) | 'periodic' (default 'wall')
  //  accelX, accelY  uniform body acceleration, m/s^2 (the channel test's g*S)
  //  fixedLevel      Float64Array(w*h), NaN = free, otherwise the surface is held there
  //  sources         [{i: cell index, q: m^3/s}]: mass added in the cell each step. For a
  //                  spring. NOT for feeding a river into the domain: 23 m^3/s across 14
  //                  cells is 18 cm per cell per step, and the first real-terrain run blew
  //                  up at the inflow row. Use inlets for that.
  //  inlets          [{i, h, ux, uy}]: the cell is held at the equilibrium of that depth and
  //                  velocity every step (an equilibrium inlet). Mass enters by streaming.
  //                  Or a DISCHARGE inlet, [{i, q, dirX, dirY, next}]: the cell carries q m^3/s
  //                  (per its 1-cell width) along (dirX, dirY); its depth is the current depth
  //                  of cell `next` (just downstream), so the depth finds itself and only the
  //                  flux is imposed. Use this to feed a river: imposing D8's depth AND its
  //                  velocity asked 13 m/s of a lattice running at 9 (D8's stamped h*v across
  //                  a section is not its discharge).
  //  sinks           [{i: cell index}]: everything reaching the cell leaves the domain
  function create(opts){
    var w = opts.w, hN = opts.h, N = w * hN;
    var s = {
      w: w, h: hN, N: N,
      dx: opts.dx || 1,
      g: opts.g || G,
      tau: opts.tau || 0.515,
      manningN: (opts.manningN === undefined) ? 0.035 : opts.manningN,
      hDry: opts.hDry || 1e-3,
      hMin: opts.hMin || 0.01,
      uCapFrac: opts.uCapFrac || 0.5,
      smagorinsky: opts.smagorinsky || 0,
      edge: opts.edge || 'wall',
      accelX: opts.accelX || 0, accelY: opts.accelY || 0,
      bed: opts.bed,
      fixedLevel: opts.fixedLevel || null,
      sources: opts.sources || [],
      inlets: opts.inlets || [],
      sinks: opts.sinks || [],
      f: new Float64Array(9 * N),
      fNext: new Float64Array(9 * N),
      depth: new Float64Array(N), ux: new Float64Array(N), uy: new Float64Array(N),
      time: 0, steps: 0, sinkOut: 0, sourceIn: 0, _sinkOutByCell: {}
    };
    var arr = function(v, i){ return (v && v.length !== undefined) ? v[i] : (v || 0); };
    var hMax = opts.hMax || 0, uMax = opts.uMax || 0;
    for(var i = 0; i < N; i++){
      var d = Math.max(0, arr(opts.depth0, i));
      s.depth[i] = d; s.ux[i] = arr(opts.ux0, i); s.uy[i] = arr(opts.uy0, i);
      if(d > hMax) hMax = d;
      var sp = Math.sqrt(s.ux[i] * s.ux[i] + s.uy[i] * s.uy[i]);
      if(sp > uMax) uMax = sp;
    }
    s.e = opts.e || Math.max(2 * Math.sqrt(s.g * hMax), 3 * uMax, 1);
    s.dt = s.dx / s.e;
    var feq = new Float64Array(9);
    for(i = 0; i < N; i++){
      equilibrium(feq, s.depth[i], s.ux[i], s.uy[i], s.e, s.g);
      for(var a = 0; a < 9; a++) s.f[a * N + i] = feq[a];
    }
    return s;
  }

  //Recompute depth and velocity from f. Dry cells get u = 0.
  //DESINGULARIZED (Kurganov & Petrova 2007): u = sqrt2 h m / sqrt(h^4 + max(h^4, eps^4)),
  //eps = hMin. That is m/h for real water and goes smoothly to zero in a film. Plain m/h put
  //a 4 mm film on hero-creek's sloping bank at 10.4 m/s on the FIRST step (a whisper of
  //population imbalance divided by nothing), and that speed fed the next collision.
  function macroscopic(s){
    var N = s.N, f = s.f, e = s.e;
    var eps4 = Math.pow(s.hMin, 4);
    for(var i = 0; i < N; i++){
      var h = 0, mx = 0, my = 0;
      for(var a = 0; a < 9; a++){
        var v = f[a * N + i];
        h += v; mx += CX[a] * v; my += CY[a] * v;
      }
      if(h < s.hDry){ s.depth[i] = Math.max(h, 0); s.ux[i] = 0; s.uy[i] = 0; continue; }
      var h4 = h * h * h * h;
      var k = Math.SQRT2 * h / Math.sqrt(h4 + Math.max(h4, eps4));
      s.depth[i] = h; s.ux[i] = e * mx * k; s.uy[i] = e * my * k;
    }
  }

  function neighbour(s, x, y, a){
    var nx = x + CX[a], ny = y + CY[a];
    if(s.edge === 'periodic'){
      nx = (nx + s.w) % s.w; ny = (ny + s.h) % s.h;
      return ny * s.w + nx;
    }
    if(nx < 0 || ny < 0 || nx >= s.w || ny >= s.h) return -1;
    return ny * s.w + nx;
  }

  function step(s){
    var N = s.N, w = s.w, f = s.f, fn = s.fNext, e = s.e, g = s.g, dt = s.dt, tau = s.tau;
    var bed = s.bed, depth = s.depth;
    var feq = new Float64Array(9), feq2 = new Float64Array(9);
    var nG = g * s.manningN * s.manningN;
    macroscopic(s);

    //1. Collide (in place in f), with friction and body force by exact difference.
    for(var i = 0; i < N; i++){
      var h = depth[i];
      //A DRY cell does not collide: whatever streamed in keeps travelling. Relaxing it toward
      //u = 0 destroyed the momentum of an advancing front's thin tip every step, and a
      //Ritter dam break crawled at a fifth of its speed.
      if(h < s.hDry) continue;
      var ux = s.ux[i], uy = s.uy[i];
      equilibrium(feq, h, ux, uy, e, g);
      var vx = ux + dt * s.accelX, vy = uy + dt * s.accelY;
      if(nG > 0){
        //Implicit Manning: u* = u / (1 + dt g n^2 |u| / h^(4/3)). This IS the thin-film
        //damping (drag grows as h^(-4/3)); no separate film clamp, which double-counted.
        //The 0.1 mm floor only keeps the power finite.
        var sp = Math.sqrt(vx * vx + vy * vy);
        var k = 1 / (1 + dt * nG * sp / Math.pow(Math.max(h, 1e-4), 4 / 3));
        vx *= k; vy *= k;
      }
      var vCap = s.uCapFrac * e, vs = Math.sqrt(vx * vx + vy * vy);
      if(vs > vCap){ vx *= vCap / vs; vy *= vCap / vs; }
      equilibrium(feq2, h, vx, vy, e, g);
      var tauEff = tau;
      if(s.smagorinsky > 0){
        var pxx = 0, pyy = 0, pxy = 0;
        for(var a0 = 1; a0 < 9; a0++){
          var fneq = f[a0 * N + i] - feq[a0];
          pxx += CX[a0] * CX[a0] * fneq; pyy += CY[a0] * CY[a0] * fneq; pxy += CX[a0] * CY[a0] * fneq;
        }
        //Pi is e^2 * those sums; Q / (h e^2) leaves e out entirely.
        var Qn = Math.sqrt(pxx * pxx + pyy * pyy + 2 * pxy * pxy) / h;
        tauEff = 0.5 * (tau + Math.sqrt(tau * tau + 18 * Math.SQRT2 * s.smagorinsky * s.smagorinsky * Qn));
      }
      for(var a = 0; a < 9; a++){
        var fi = f[a * N + i];
        f[a * N + i] = fi - (fi - feq[a]) / tauEff + (feq2[a] - feq[a]);
      }
    }

    //2. Stream (push), with the centred bed force and wet/dry bounce-back.
    fn.fill(0);
    var sinkMask = s._sinkMask;
    if(!sinkMask){ sinkMask = s._sinkMask = new Uint8Array(N); for(var k2 = 0; k2 < s.sinks.length; k2++) sinkMask[s.sinks[k2].i] = 1; }
    var bedAxis = g / (3 * e * e), bedDiag = g / (12 * e * e);
    for(var y = 0; y < s.h; y++){
      for(var x = 0; x < w; x++){
        i = y * w + x;
        fn[i] += f[i];                            //rest particle stays
        var hi = depth[i], si = bed[i] + hi;
        for(a = 1; a < 9; a++){
          var fa = f[a * N + i];
          var j = neighbour(s, x, y, a);
          if(j < 0){
            //'wall' is FREE-SLIP: a mirror flips only the component that hits it. Full
            //bounce-back here (reversing both) made every domain edge a no-slip wall, and a
            //3-cell-wide test channel lost most of its momentum to its sides. River BANKS
            //(the wet/dry bounce below) stay full bounce-back: real banks are rough.
            if(s.edge === 'wall'){
              var ox = x + CX[a] < 0 || x + CX[a] >= w, oy = y + CY[a] < 0 || y + CY[a] >= s.h;
              var rx = ox ? -CX[a] : CX[a], ry = oy ? -CY[a] : CY[a];
              //The mirrored particle still travels along the wall: a diagonal reflecting off a
              //side wall lands one cell ALONG it, not back where it started (a corner is a
              //full bounce and stays).
              var tx = ox ? x : x + CX[a], ty = oy ? y : y + CY[a], tj = ty * w + tx;
              //That landing is a link i -> tj like any other, so it carries the bed force too
              //(without it still water along a bumpy wall drifted at centimetres per second).
              var wf = 0;
              if(tj !== i && hi >= s.hDry && depth[tj] >= s.hDry) wf = bedDiag * 0.5 * (hi + depth[tj]) * (bed[tj] - bed[i]);
              fn[DIR[(ry + 1) * 3 + (rx + 1)] * N + tj] += fa - wf;
            }
            //'open': it leaves the domain
            continue;
          }
          var hj = depth[j];
          if(hj < s.hDry && bed[j] > si){ fn[OPP[a] * N + i] += fa; continue; }   //a bank
          var force = 0;
          if(hi >= s.hDry && hj >= s.hDry) force = (a < 5 ? bedAxis : bedDiag) * 0.5 * (hi + hj) * (bed[j] - bed[i]);
          fn[a * N + j] += fa - force;
        }
      }
    }
    //Open edge: the populations that would have come from outside copy the edge cell's
    //own (zero-gradient), so water leaves without a reflection.
    if(s.edge === 'open'){
      for(y = 0; y < s.h; y++){
        for(x = 0; x < w; x++){
          if(x > 0 && y > 0 && x < w - 1 && y < s.h - 1) continue;
          i = y * w + x;
          for(a = 1; a < 9; a++){
            var sx = x - CX[a], sy = y - CY[a];
            if(sx < 0 || sy < 0 || sx >= w || sy >= s.h) fn[a * N + i] += f[a * N + i];
          }
        }
      }
    }

    //Swap, then boundaries on the new state.
    s.f = fn; s.fNext = f; f = s.f;
    macroscopic(s);
    var debt = 0, vCapD = s.uCapFrac * e;
    for(i = 0; i < N; i++){
      var hh = 0, mxx = 0, myy = 0;
      for(a = 0; a < 9; a++){ var fv = f[a * N + i]; hh += fv; mxx += CX[a] * fv; myy += CY[a] * fv; }
      if(hh < 0){ debt -= hh; for(a = 0; a < 9; a++) f[a * N + i] = 0; hh = 0; }
      else if(hh < s.hDry){
        var dux = 0, duy = 0;
        if(hh > 0){ dux = e * mxx / hh; duy = e * myy / hh; }
        var dsp = Math.sqrt(dux * dux + duy * duy);
        if(dsp > vCapD){ dux *= vCapD / dsp; duy *= vCapD / dsp; }
        equilibrium(feq, hh, dux, duy, e, g);
        for(a = 0; a < 9; a++) f[a * N + i] = feq[a];
      }
      if(sinkMask[i]){
        var outV = Math.max(hh, 0) * s.dx * s.dx;
        s.sinkOut += outV;
        s._sinkOutByCell[i] = (s._sinkOutByCell[i] || 0) + outV;
        for(a = 0; a < 9; a++) f[a * N + i] = 0;
      }
    }
    if(debt > 0){
      var wetVol = 0;
      for(i = 0; i < N; i++){ var hw = 0; for(a = 0; a < 9; a++) hw += f[a * N + i]; if(hw >= s.hDry) wetVol += hw; }
      if(wetVol > 0){
        var scale = 1 - debt / wetVol;
        for(i = 0; i < N; i++){ var hw2 = 0; for(a = 0; a < 9; a++) hw2 += f[a * N + i]; if(hw2 >= s.hDry) for(a = 0; a < 9; a++) f[a * N + i] *= scale; }
      }
    }
    if(s.fixedLevel){
      for(i = 0; i < N; i++){
        var L = s.fixedLevel[i];
        if(L !== L) continue;                     //NaN: free
        equilibrium(feq, Math.max(L - bed[i], 0), s.ux[i], s.uy[i], e, g);
        for(a = 0; a < 9; a++) f[a * N + i] = feq[a];
      }
    }
    for(var il = 0; il < s.inlets.length; il++){
      var inl = s.inlets[il];
      var hIn = 0; for(a = 0; a < 9; a++) hIn += f[a * N + inl.i];
      var hSet = inl.h, uxSet = inl.ux, uySet = inl.uy;
      if(inl.q !== undefined){
        hSet = Math.max(depth[inl.next], s.hMin);
        var uIn = Math.min(inl.q / (hSet * s.dx), s.uCapFrac * e);
        uxSet = inl.dirX * uIn; uySet = inl.dirY * uIn;
      }
      equilibrium(feq, hSet, uxSet, uySet, e, g);
      for(a = 0; a < 9; a++) f[a * N + inl.i] = feq[a];
      s.sourceIn += (hSet - hIn) * s.dx * s.dx;
    }
    for(var q = 0; q < s.sources.length; q++){
      var src = s.sources[q], ci = src.i;
      var dh = src.q * dt / (s.dx * s.dx);
      var h0 = 0; for(a = 0; a < 9; a++) h0 += f[a * N + ci];
      equilibrium(feq, Math.max(h0, 0), s.ux[ci], s.uy[ci], e, g);
      equilibrium(feq2, Math.max(h0, 0) + dh, s.ux[ci], s.uy[ci], e, g);
      for(a = 0; a < 9; a++) f[a * N + ci] += feq2[a] - feq[a];
      s.sourceIn += dh * s.dx * s.dx;
    }
    macroscopic(s);
    s.time += dt; s.steps++;
  }

  function run(s, nSteps){ for(var k = 0; k < nSteps; k++) step(s); return s; }

  //Volume that has left through the given sink cells so far, m^3.
  function sinkVolume(s, cells){
    var v = 0;
    for(var k = 0; k < cells.length; k++) v += s._sinkOutByCell[cells[k]] || 0;
    return v;
  }

  //Total water volume, m^3.
  function volume(s){
    var v = 0;
    for(var i = 0; i < s.N; i++) v += s.depth[i];
    return v * s.dx * s.dx;
  }

  ALand.runtime.terrain.WaterLBMReference = {
    create: create, step: step, run: run, macroscopic: macroscopic, volume: volume, sinkVolume: sinkVolume,
    equilibrium: equilibrium, CX: CX, CY: CY, OPP: OPP
  };
})();
