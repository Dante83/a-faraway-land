//WaterCarveLoop — channels that hold the water that ships.
//
//THE GAP IT CLOSES. carveChannels (WaterSolve.js) cuts a bed that is a fixed point of the D8
//solve: D8 re-solved on it lands exactly in it. But with `settings.water.params.lbm` the
//shallow-water pass (WaterFVBake) runs on that bed afterwards, and ITS answer is what the
//tiles ship. Nothing made the channel hold that answer. On island-sholes (2026-09-22) the
//shallow water wetted 4.55x the ground D8 did, and 8.3x on the oval island: two sources on a
//dome's flat cap went down six gullies, and a 2-3 cm sheet fanned across the east slope,
//which a-water drops below 3 cm. The rivers were there and invisible.
//
//THE LOOP (decided with Dante, "hybrid"):
//  round 0   D8 on the ground, carve (with spring pools at the sources), D8 again on the
//            carved bed, shallow water on it. This is what the editor did before, plus pools.
//  analyze   where did the shallow water leave the channel? Every connected patch of water
//            outside it is a BRANCH; its discharge is measured as a flux across a contour a
//            few metres out from the channel.
//  decide    a branch carrying >= carveKeepShare of the channel's discharge, and running at
//            least carveKeepMinDepthM deep, is KEPT: its thalweg is traced and carved as a side
//            channel (carveChannels' own disc stamping, via opts.extraReaches). Every other
//            branch is WALLED: a crest at the channel's water level plus freeboard, across
//            where it broke out, blended back to the ground.
//  repeat    until the spill is under carveSpillTarget, carveIterations rounds have run, or a
//            round stops helping (< 5 %). The round with the least spill ships, its whole
//            delta (carve + walls) as the one Channels layer, so the editor's
//            _subtractChannels still removes it cleanly and re-solving never deepens it.
//
//Every round recarves from the ORIGINAL ground and the round-0 routing (with the kept reaches
//added), and the walls only ever grow, so a round is a pure function of what the loop has
//learned so far, not of the previous round's terrain.
//
//PURE COMPUTE apart from the two hooks the caller passes, so the editor (worker D8, GPU
//shallow water) and the headless test page (inline D8) run the same loop:
//  solveD8(grid, fallSites?, spillForks?) -> Promise<WaterSolve.run() result, WITH down/order/body>;
//                          the first call (no spillForks) finds the forks the carve then cuts
//  refineFV(bed, solve) -> Promise<WaterFVBake stats | null>; mutates solve's arrays in place
//
//Classic ES5.

ALand.runtime = ALand.runtime || {};
ALand.runtime.terrain = ALand.runtime.terrain || {};

(function(){
  var T = ALand.runtime.terrain;
  var SQRT2 = Math.SQRT2;
  var WET = 0.001;                  //m; the shallow-water pass's own "wet" threshold
  var T_LAKE = 1;                   //WaterSolve's lake type

  //Two-pass 8-neighbour chamfer distance (in cells) to the nearest seed. Anything farther than
  //`cap` reads cap + 1.
  function chamfer(seed, w, h, cap){
    var n = w * h, d = new Float32Array(n), BIG = cap + 1, x, y, i, v;
    for(i = 0; i < n; i++) d[i] = seed[i] ? 0 : BIG;
    for(y = 0; y < h; y++) for(x = 0; x < w; x++){
      i = y * w + x; v = d[i];
      if(v === 0) continue;
      if(x > 0 && d[i - 1] + 1 < v) v = d[i - 1] + 1;
      if(y > 0){
        if(d[i - w] + 1 < v) v = d[i - w] + 1;
        if(x > 0 && d[i - w - 1] + SQRT2 < v) v = d[i - w - 1] + SQRT2;
        if(x < w - 1 && d[i - w + 1] + SQRT2 < v) v = d[i - w + 1] + SQRT2;
      }
      d[i] = v;
    }
    for(y = h - 1; y >= 0; y--) for(x = w - 1; x >= 0; x--){
      i = y * w + x; v = d[i];
      if(v === 0) continue;
      if(x < w - 1 && d[i + 1] + 1 < v) v = d[i + 1] + 1;
      if(y < h - 1){
        if(d[i + w] + 1 < v) v = d[i + w] + 1;
        if(x < w - 1 && d[i + w + 1] + SQRT2 < v) v = d[i + w + 1] + SQRT2;
        if(x > 0 && d[i + w - 1] + SQRT2 < v) v = d[i + w - 1] + SQRT2;
      }
      d[i] = v > BIG ? BIG : v;
    }
    return d;
  }

  //8-connected components of `mask`. Returns { label: Int32Array (-1 outside), count }.
  function label8(mask, w, h){
    var n = w * h, label = new Int32Array(n).fill(-1), stack = [], count = 0;
    for(var s = 0; s < n; s++){
      if(!mask[s] || label[s] >= 0) continue;
      label[s] = count; stack.length = 0; stack.push(s);
      while(stack.length){
        var i = stack.pop(), x = i % w, y = (i - x) / w;
        for(var dy = -1; dy <= 1; dy++){
          var yy = y + dy; if(yy < 0 || yy >= h) continue;
          for(var dx = -1; dx <= 1; dx++){
            var xx = x + dx; if(xx < 0 || xx >= w) continue;
            var j = yy * w + xx;
            if(mask[j] && label[j] < 0){ label[j] = count; stack.push(j); }
          }
        }
      }
      count++;
    }
    return { label: label, count: count };
  }

  function median(arr){
    if(!arr.length) return 0;
    var a = arr.slice().sort(function(p, q){ return p - q; });
    return a[a.length >> 1];
  }

  //analyze(o) — where did the shallow water leave the channel, and how much of it?
  //  o.w/h, o.geom {spacingWorld}, o.params (merged WaterSolve params)
  //  o.channelMask  carveChannels' channelMask for this round
  //  o.d8           { depth, type, body, discharge } — D8's fields BEFORE the shallow-water pass
  //  o.fv           { depth, velX, velZ } — the same solve's arrays AFTER it
  //Returns { spillRatio, fvWet, d8Flow, spill, branches[], chan, distC, label }.
  //spillRatio is flowing cells only (bodies, the sea and lakes, are neither side's spill),
  //the same quantity WaterFVBake's warning reports.
  function analyze(o){
    var w = o.w, h = o.h, n = w * h, dx = (o.geom && o.geom.spacingWorld) || 1, P = o.params;
    var D = o.d8, F = o.fv, cm = o.channelMask, i, k;
    var chan = new Uint8Array(n), fvWet = new Uint8Array(n);
    var nFv = 0, nD8 = 0;
    for(i = 0; i < n; i++){
      var flowD8 = D.depth[i] > 0 && D.body[i] < 0;
      if(flowD8) nD8++;
      //A lake is where the water is MEANT to be too: a pond D8 finds in a carved channel (a pit
      //the bed could not cut through) is part of the river, and water pouring over its rim
      //anywhere but its outlet is spill to wall off, at the pond's level (island-sholes' long
      //island lost most of its creek that way, the channel below the pond running dry).
      var lakeD8 = D.type && D.type[i] === T_LAKE && D.depth[i] > 0;
      if(flowD8 || lakeD8 || (cm && cm[i])) chan[i] = 1;
      if(F.depth[i] > WET && D.body[i] < 0){ fvWet[i] = 1; nFv++; }
    }
    var distC = chamfer(chan, w, h, 64);
    var spill = new Uint8Array(n), nSpill = 0;
    for(i = 0; i < n; i++) if(fvWet[i] && !chan[i] && distC[i] > 1.5){ spill[i] = 1; nSpill++; }
    var L = label8(spill, w, h), lab = L.label;

    var br = [];
    for(k = 0; k < L.count; k++) br.push({ id: k, cells: 0, depths: [], roots: [], flux: [0, 0, 0], fluxN: [0, 0, 0],
                                           Q: 0, Qref: 0, share: 0, medianDepth: 0, bestRoot: -1, bestRootQ: -1, keep: false });
    //The contours the flux is measured across: a few metres out, past the root ring.
    var k0 = Math.max(3, Math.round(4 / dx));
    for(i = 0; i < n; i++){
      var b = lab[i];
      if(b < 0) continue;
      var B = br[b], di = distC[i], d = F.depth[i];
      if(!B.cells) B.first = i;
      B.cells++;
      B.depths.push(d);
      if(di <= 2.5){
        B.roots.push(i);
        var sp = d * Math.hypot(F.velX[i], F.velZ[i]);
        if(sp > B.bestRootQ){ B.bestRootQ = sp; B.bestRoot = i; }
      }
      var c = Math.floor(di) - k0;
      if(c < 0 || c > 2) continue;
      //outward normal = the distance field's gradient (one-sided where a neighbour is off-grid)
      var x = i % w, y = (i - x) / w;
      var gx = (x > 0 && x < w - 1) ? (distC[i + 1] - distC[i - 1]) * 0.5 : 0;
      var gy = (y > 0 && y < h - 1) ? (distC[i + w] - distC[i - w]) * 0.5 : 0;
      var gl = Math.hypot(gx, gy);
      if(gl < 1e-6) continue;
      var un = (F.velX[i] * gx + F.velZ[i] * gy) / gl;
      if(un > 0) B.flux[c] += d * un * dx;
      B.fluxN[c]++;
    }
    for(k = 0; k < br.length; k++){
      var Bk = br[k], sum = 0, cnt = 0;
      for(var c2 = 0; c2 < 3; c2++) if(Bk.fluxN[c2] > 0){ sum += Bk.flux[c2]; cnt++; }
      Bk.Q = cnt ? sum / cnt : 0;
      Bk.medianDepth = median(Bk.depths);
      Bk.depths = null;
      //The discharge it broke away from: the most D8 routed through the channel beside its roots.
      var qref = 0;
      for(var r = 0; r < Bk.roots.length; r++){
        var ri = Bk.roots[r], rx = ri % w, ry = (ri - rx) / w;
        for(var yy = Math.max(0, ry - 3); yy <= Math.min(h - 1, ry + 3); yy++){
          for(var xx = Math.max(0, rx - 3); xx <= Math.min(w - 1, rx + 3); xx++){
            var j = yy * w + xx;
            if(chan[j] && D.discharge[j] > qref) qref = D.discharge[j];
          }
        }
      }
      //A branch that leaves a spring pool finds no discharge beside it: D8 claims the pool as a
      //little lake, and bodies route nothing. Look farther along the channel, then fall back to
      //the biggest source, so a pool's breakout is still measured against the water it holds.
      if(!qref && Bk.bestRoot >= 0){
        var bx = Bk.bestRoot % w, by = (Bk.bestRoot - bx) / w;
        for(var y2 = Math.max(0, by - 12); y2 <= Math.min(h - 1, by + 12); y2++){
          for(var x2 = Math.max(0, bx - 12); x2 <= Math.min(w - 1, bx + 12); x2++){
            var j2 = y2 * w + x2;
            if(chan[j2] && D.discharge[j2] > qref) qref = D.discharge[j2];
          }
        }
      }
      if(!qref && o.sources) for(var s = 0; s < o.sources.length; s++) qref = Math.max(qref, o.sources[s].discharge || 0);
      Bk.Qref = qref;
      Bk.share = qref > 0 ? Bk.Q / qref : 0;
      Bk.keep = Bk.roots.length > 0 && Bk.share >= P.carveKeepShare &&
                Bk.medianDepth >= P.carveKeepMinDepthM && Bk.cells >= 20;
    }
    return { spillRatio: nD8 ? nFv / nD8 : 0, fvWet: nFv, d8Flow: nD8, spill: nSpill,
             branches: br, chan: chan, distC: distC, label: lab };
  }

  //The thalweg of a kept branch: from its strongest root, step to the lower wet neighbour
  //carrying the deepest water, until the sea, a lake, or (after a few cells) a channel.
  //Returns carveChannels' extraReaches entry, or null when it is too short to carve.
  function traceReach(o, a, B){
    var w = o.w, h = o.h, bed = o.bed, F = o.fv, body = o.d8.body, chan = a.chan;
    if(B.bestRoot < 0) return null;
    var cells = [B.bestRoot], seen = {}, cur = B.bestRoot;
    seen[cur] = 1;
    for(var step = 0; step < 8192; step++){
      var x = cur % w, y = (cur - x) / w, best = -1, bestD = -1;
      for(var dy = -1; dy <= 1; dy++){
        var yy = y + dy; if(yy < 0 || yy >= h) continue;
        for(var dx = -1; dx <= 1; dx++){
          var xx = x + dx; if((!dx && !dy) || xx < 0 || xx >= w) continue;
          var j = yy * w + xx;
          if(seen[j] || !(bed[j] < bed[cur])) continue;
          if(chan[j] && cells.length < 3) continue;          //leaving its own channel, not rejoining
          var dj = F.depth[j];
          if(!(dj > WET) && body[j] < 0 && !chan[j]) continue;
          if(dj > bestD){ bestD = dj; best = j; }
        }
      }
      if(best < 0) break;
      cells.push(best); seen[best] = 1;
      if(body[best] >= 0 || chan[best]) break;             //the sea, a lake, another channel
      cur = best;
    }
    return cells.length >= 5 ? { cells: cells, Q: B.Q } : null;
  }

  //Raise a crest across where each walled branch broke out: at the channel's own water level
  //(the highest within reach) plus freeboard, over carveWallM, blended back to the ground over
  //the same again. Grows `wallT` (normalized absolute heights; -Infinity = no wall).
  function stampWalls(o, a, walled, keepCells, wallT){
    var w = o.w, h = o.h, n = w * h, dx = (o.geom && o.geom.spacingWorld) || 1, P = o.params;
    var vScale = (o.geom && o.geom.vScale) || 1, fbN = P.carveFreeboardM / vScale;
    var bed = o.bed, F = o.fv, D = o.d8, chan = a.chan, distC = a.distC;
    var wc = Math.max(2, Math.round(P.carveWallM / dx));
    var seed = new Uint8Array(n), any = false, i;
    for(var b = 0; b < walled.length; b++){
      var rs = walled[b].roots;
      for(var r = 0; r < rs.length; r++){ seed[rs[r]] = 1; any = true; }
    }
    if(!any) return 0;
    var dS = chamfer(seed, w, h, 2 * wc + 2);
    var dK = keepCells ? chamfer(keepCells, w, h, wc + 2) : null;
    //The channel's water level, where the shallow water ran in it (D8's otherwise).
    var chanLevel = function(j){
      if(F.depth[j] > WET) return F.level[j];
      if(D.depth[j] > 0) return D.level[j];
      return -Infinity;
    };
    var R = 2 * wc + 2, stamped = 0;
    for(i = 0; i < n; i++){
      if(chan[i] || D.body[i] >= 0) continue;
      var dc = distC[i];
      if(dc > 2 * wc || dS[i] > dc + wc + 1) continue;
      if(dK && dK[i] <= wc + 1) continue;                  //never across a kept side channel
      var x = i % w, y = (i - x) / w, L = -Infinity;
      for(var yy = Math.max(0, y - R); yy <= Math.min(h - 1, y + R); yy++){
        for(var xx = Math.max(0, x - R); xx <= Math.min(w - 1, x + R); xx++){
          var j = yy * w + xx;
          if(!chan[j]) continue;
          var lj = chanLevel(j);
          if(lj > L) L = lj;
        }
      }
      if(L === -Infinity) continue;
      var t = dc <= wc ? 0 : (dc - wc) / wc;
      t = t * t * (3 - 2 * t);
      var tgt = (L + fbN) * (1 - t) + bed[i] * t;
      if(tgt > wallT[i]){ wallT[i] = tgt; stamped++; }
    }
    return stamped;
  }

  //The ground a round solves on: the carve, then the walls wherever the carve did not stamp a
  //bed, each capped at carveMaxBankFillM over the ORIGINAL ground. Returns the total delta.
  function compose(G0, carve, wallT, P, vScale){
    var n = G0.length, delta = new Float32Array(n), cap = P.carveMaxBankFillM / vScale;
    for(var i = 0; i < n; i++){
      var base = G0[i] + carve.delta[i];
      if(!carve.channelMask[i] && wallT[i] > base){
        var t = Math.min(wallT[i], G0[i] + cap);
        if(t > base) base = t;
      }
      delta[i] = base - G0[i];
    }
    return delta;
  }

  //run(o) — the loop. o = { grid (the UNCARVED ground, normalized), w, h, geom, intents, params,
  //solveD8, refineFV, onProgress?(frac, phase), log?(line), onRound?({round, bed, delta, solve,
  //analysis, carve}) — the last for harnesses that want to look at every round }.
  //Resolves to { solve, bed, carveDelta, carveStats, fvStats, fallSites, spillForks, rounds } for the best round.
  function run(o){
    var Solve = T.WaterSolve;
    var w = o.w, h = o.h, n = w * h, G0 = o.grid, geom = o.geom;
    var vScale = geom.vScale || 1;
    var P = Solve._mergeParams(o.params, geom);
    var log = o.log || function(){};
    var sources = (o.intents && o.intents.sources) || [];
    var reaches = [], wallT = new Float32Array(n).fill(-Infinity), keepCells = null;
    var rounds = [], best = null, res0 = null;
    var maxRounds = 1 + Math.max(0, P.carveIterations | 0);
    var prog = function(r, f, ph){ if(o.onProgress) o.onProgress(Math.min(0.99, (r + f) / maxRounds), ph); };

    function carveNow(){
      return Solve.carveChannels({ grid: G0, w: w, h: h, geom: geom, params: o.params, solve: res0,
                                   sources: sources, extraReaches: reaches });
    }

    function round(r, prevSpill){
      var c = carveNow();
      var delta = compose(G0, c, wallT, P, vScale);
      var bed = new Float32Array(n);
      for(var i = 0; i < n; i++){ var v = G0[i] + delta[i]; bed[i] = v < 0 ? 0 : (v > 1 ? 1 : v); }
      prog(r, 0.05, 'carve loop ' + (r + 1) + ': routing');
      return o.solveD8(bed, c.fallSites, c.spillForks || []).then(function(d8){
        var before = { depth: d8.depth.slice(), level: d8.level.slice(), type: (d8.waterType || d8.type).slice(),   //a worker message's own `type` is 'done'
                       body: d8.body, discharge: d8.discharge };
        prog(r, 0.3, 'carve loop ' + (r + 1) + ': shallow water');
        return o.refineFV(bed, d8).then(function(st){
          var rec = { round: r, solve: d8, bed: bed, delta: delta, carve: c, fvStats: st };
          if(!st){                                          //no shallow water: nothing to loop on
            log('[a-land] carve loop: the shallow-water pass did not run, keeping the plain carve');
            rec.spill = Infinity; best = rec; return best;
          }
          var ctx = { w: w, h: h, geom: geom, params: P, bed: bed, channelMask: c.channelMask, d8: before, sources: sources,
                      fv: { depth: d8.depth, level: d8.level, velX: d8.velX, velZ: d8.velZ } };
          var a = analyze(ctx);
          rec.spill = a.spillRatio;
          var kept = [], walled = [];
          a.branches.forEach(function(B){ (B.keep ? kept : walled).push(B); });
          var summary = { round: r, spill: +a.spillRatio.toFixed(2), fvWet: a.fvWet, d8Flow: a.d8Flow,
                          branches: a.branches.length, kept: kept.length, walled: walled.length,
                          sideChannels: reaches.length, pools: c.stats.pools,
                          //the biggest branches, for whoever has to tune this (cell coords)
                          top: a.branches.slice().sort(function(p, q){ return q.cells - p.cells; }).slice(0, 6).map(function(B){
                            var at = B.bestRoot >= 0 ? B.bestRoot : B.first;
                            return { cells: B.cells, roots: B.roots.length, Q: +B.Q.toFixed(2), share: +B.share.toFixed(2),
                                     median: +B.medianDepth.toFixed(3), at: at >= 0 ? [at % w, (at - at % w) / w] : null };
                          }) };
          rounds.push(summary);
          if(o.onRound) o.onRound({ round: r, bed: bed, delta: delta, solve: d8, analysis: a, carve: c });
          if(!best || rec.spill < best.spill) best = rec;
          var stop = a.spillRatio <= P.carveSpillTarget || r + 1 >= maxRounds ||
                     (prevSpill !== undefined && a.spillRatio > prevSpill * 0.95);
          var line = '[a-land] carve loop round ' + (r + 1) + ': spill ' + summary.spill + 'x (' + a.fvWet +
                     ' wet vs ' + a.d8Flow + ' D8), ' + a.branches.length + ' branch(es) outside the channel';
          if(stop){ log(line + (a.spillRatio <= P.carveSpillTarget ? ' - holds' : ' - stopping, best round ' + (best.round + 1))); return best; }

          //Plan the next round: kept branches become side channels, the rest are walled.
          var newKept = [];
          kept.forEach(function(B){
            var near = reaches.some(function(R){
              var a0 = R.cells[0], ax = a0 % w, ay = (a0 - ax) / w, bx = B.bestRoot % w, by = (B.bestRoot - bx) / w;
              return Math.abs(ax - bx) <= 3 && Math.abs(ay - by) <= 3;
            });
            if(near) return;
            var reach = traceReach(ctx, a, B);
            if(reach){ reaches.push(reach); newKept.push(B); }
            else walled.push(B);
          });
          if(reaches.length){
            keepCells = new Uint8Array(n);
            reaches.forEach(function(R){ R.cells.forEach(function(ci){ keepCells[ci] = 1; }); });
          }
          var stamped = stampWalls(ctx, a, walled, keepCells, wallT);
          log(line + ': ' + newKept.length + ' kept as side channel(s)' +
              (newKept.length ? ' (' + newKept.map(function(B){ return Math.round(100 * B.share) + '% of ' + B.Qref.toFixed(1) + ' m3/s'; }).join(', ') + ')' : '') +
              ', ' + walled.length + ' walled (' + stamped + ' cells)');
          if(rec !== best){ rec.solve = null; rec.bed = null; }   //let the losing round's arrays go
          return round(r + 1, a.spillRatio);
        });
      });
    }

    prog(0, 0, 'carve loop: routing');
    return o.solveD8(G0).then(function(r0){
      res0 = r0;
      return round(0);
    }).then(function(b){
      var cs = b.carve.stats;
      cs.loopRounds = rounds.length;
      cs.loopSpill = b.spill;
      cs.sideChannels = reaches.length;
      return { solve: b.solve, bed: b.bed, carveDelta: b.delta, carveStats: cs, fvStats: b.fvStats,
               fallSites: b.carve.fallSites || [], spillForks: b.carve.spillForks || [], rounds: rounds, best: b.round };
    });
  }

  T.WaterCarveLoop = { run: run, analyze: analyze, traceReach: traceReach, stampWalls: stampWalls,
                       compose: compose, chamfer: chamfer };
})();
