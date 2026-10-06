//core/water-voices — the moving water near enough to hear, as a bounded list of spatialised
//sources. wind-voices' sibling, and the same idea: a LOD LADDER binned by DIRECTION, so what is
//lost with distance is detail, never the sense of where the water is.
//
//  clusters  the baked water cells (runtime/terrain/WaterEnv) binned by (class × azimuth
//            sector × distance ring), one voice at each bin's loudness-weighted centroid. A
//            creek beside you is a line of nearby voices; a river across the valley is one or
//            two directions; a distant torrent is a direction you can point at.
//  falls     each waterfall (or each STAIRCASE of falls: drops within fallMergeM are one
//            sound) is its own voice, nearest/loudest first.
//
//CLASSES, led by DEPTH, because depth is what decides how water sounds (Dante, 2026-10-05):
//the more water, the more low end; speed brings the highs. A film over the ground cannot roar
//whatever the solve says its speed is, and deep slow water is a low hush with no top at all.
//  trickle  depth < trickleDepthM — a film over the ground: quiet, high, sparse
//  rapids   energy ≥ rapidsEnergy AND depth ≥ rapidsDepthM — broken water, the roar
//  creek    depth < riverDepthM — the babbling brook
//  river    otherwise — deep, and the deeper the lower
//
//⚠ ENERGY IS NOT ENOUGH FOR RAPIDS. It is the Froude number, v/√(g·d), and for a film it is
//huge for nothing: 1 cm moving at 0.5 m/s is Fr 1.6, "fully broken". Supercritical is not
//whitewater; whitewater is AIR dragged under, which needs depth over the stones. Without the
//depth gate island-sholes' overbank spill (594 cells with no channel discharge, median 8 cm)
//was 77% of all its moving water, all of it rapids, and it drowned every other sound.
//
//⚠ NOT DISCHARGE either: `Q` is the D8 channel's, and the cells the finite-volume pass spills
//out of the channel carry Q = 0 whatever they are doing. Depth and speed are per cell and true.
//
//⚠ THE KEYS ARE STABLE BY CONSTRUCTION, as in wind-voices: a cluster is keyed by its BIN and a
//fall by its group, never by rank. A re-keyed voice restarts, and a restart is a click.
//
//Pure: no THREE, no director, no echo, no DOM. Node-testable (tests/test-water-sound).

ALand.core = ALand.core || {};

(function(){

  var WV = {};

  WV.DEFAULTS = {
    radiusM: 260,               //beyond this a river is not a voice (falls have their own reach)
    ringEdgesM: [20, 70, 260],  //distance rings: beside you / nearby / across the valley
    sectors: 8,
    //⚠ Shared with wind (~23) under echo's page cap; round 3's 10 + 4 falls + 6 surf ran
    //the adapter out of ids and it SILENTLY skipped whatever came last — the falls.
    maxVoices: 8,
    maxFalls: 4,
    fallRadiusM: 600,
    fallMergeM: 20,             //drops closer than this are one staircase, one sound…
    fallSpanM: 30,              //…unless that staircase would grow longer than this
    //Rapids = DEEP water at near-critical flow (round 3, 2026-10-05: at 0.45 / 15 cm, 240 of
    //island-sholes' 930 cells were rapids, and Dante's knee-deep 4 m stream ROARED).
    rapidsEnergy: 0.9,
    trickleDepthM: 0.05,
    rapidsDepthM: 0.25,
    riverDepthM: 0.5,
    //Below this unit discharge (speed × depth, m²/s) the water makes nothing worth a voice: a
    //1 cm film at 0.2 m/s. Above it a film is a trickle, quiet and kept.
    minUnitQ: 0.002,
    //FRICTION: the fastest water of a given depth can go, v ≤ frictionK·h^⅔ (Manning's depth
    //law, K = √S/n). K = 3 is a cobble stream (n ≈ 0.045) on a 2 % bed: 25 cm → 1.2 m/s,
    //50 cm → 1.9, 1 m → 3, 2 cm → 0.2. The solve's speeds for shallow water are not this;
    //heard, they turn a stream into a torrent.
    //⚠ 6.7 (a steep bed, round 2) let 20 cm run at 3–4 m/s: Froude ≈ 2.5, "whitewater"
    //everywhere. Under K = 3 the cap holds Froude at ≈ 0.96·h^⅙, so a capped cell only
    //reaches rapidsEnergy once it is deeper than ~0.7 m: rapids are deep AND fast by
    //construction, which is Dante's rule (the low rumble of deep fast water says DANGER).
    frictionK: 3,
    //A bin that was live ranks as if 1/hysteresis louder: without it a voice at the edge of the
    //budget starts and stops as the listener breathes.
    hysteresis: 0.6,
    //…and a CELL keeps its bin until it is this far past a ring edge or a sector boundary.
    //Without it, a cell sitting on a boundary flips bins as the listener shuffles, a bin
    //appears or vanishes, and its voice restarts: a click from standing still.
    binMarginM: 3,
    minDistM: 4
  };

  //depth in metres. (Q is unused, and kept in the signature so a caller reads like the cell.)
  WV.classify = function(Q, v, e, depth, o){
    o = o || WV.DEFAULTS;
    var h = +depth || 0;
    if(h < o.trickleDepthM) return 'trickle';
    if(e >= o.rapidsEnergy && h >= o.rapidsDepthM) return 'rapids';
    return h < o.riverDepthM ? 'creek' : 'river';
  };

  //Loudness PROXY for ranking only (the recipe decides real loudness from the drivers): the
  //kinetic energy the water carries past, per square metre ∝ unit discharge q = v·h times v²,
  //× (a floor + turbulence), spread over distance². It used to be area × v², which has no
  //depth in it: a 3 cm sheet ranked like a torrent of the same speed.
  WV.power = function(A, v, e, h, dist, minD){
    var dd = dist < minD ? minD : dist;
    return A * v * h * (0.1 + v * v) * (0.3 + e) / (dd * dd);
  };

  //Staircases: drops within mergeM of each other join one group, closest pairs first, but a
  //group never grows wider than maxSpanM end to end. Without that cap single-link chaining
  //turned island-sholes' nine-step cascade (55 m long) into ONE sound at its middle, heard from
  //the plunge pool as coming out of the hillside. Static — the falls never move — so the keys
  //it makes are fixed for the session.
  WV.groupFalls = function(falls, mergeM, maxSpanM){
    falls = falls || [];
    var span = maxSpanM > 0 ? maxSpanM : (WV.DEFAULTS.fallSpanM || 30);
    var n = falls.length, parent = [], members = [], i, j;
    for(i = 0; i < n; i++){ parent[i] = i; members[i] = [i]; }
    var find = function(a){ while(parent[a] !== a){ parent[a] = parent[parent[a]]; a = parent[a]; } return a; };
    var dist = function(p, q){ return Math.sqrt((falls[p].x - falls[q].x) * (falls[p].x - falls[q].x) + (falls[p].z - falls[q].z) * (falls[p].z - falls[q].z)); };
    var pairs = [];
    for(i = 0; i < n; i++) for(j = i + 1; j < n; j++){ var dd = dist(i, j); if(dd <= mergeM) pairs.push([dd, i, j]); }
    pairs.sort(function(p, q){ return p[0] - q[0] || p[1] - q[1] || p[2] - q[2]; });
    for(var pi = 0; pi < pairs.length; pi++){
      var a = find(pairs[pi][1]), b = find(pairs[pi][2]);
      if(a === b) continue;
      var ok = true;
      for(var x = 0; x < members[a].length && ok; x++)
        for(var y = 0; y < members[b].length; y++) if(dist(members[a][x], members[b][y]) > span){ ok = false; break; }
      if(!ok) continue;
      var lo = Math.min(a, b), hi = Math.max(a, b);
      parent[hi] = lo; members[lo] = members[lo].concat(members[hi]); members[hi] = null;
    }
    var groups = {}, order = [];
    for(i = 0; i < n; i++){
      var r = find(i), g = groups[r];
      if(!g){ g = groups[r] = { key: 'fall:' + r, members: 0, x: 0, y: 0, z: 0, wsum: 0, Q: 0, H: 0, Hmax: 0, width: 0 }; order.push(r); }
      var f = falls[i], w = f.Q * f.H;
      g.members++; g.wsum += w;
      g.x += w * f.x; g.y += w * f.y; g.z += w * f.z;
      if(f.Q > g.Q) g.Q = f.Q;
      g.H += f.H;                                   //same water falling again: the powers add
      if(f.H > g.Hmax) g.Hmax = f.H;
      if(f.width > g.width) g.width = f.width;
    }
    var out = [];
    for(i = 0; i < order.length; i++){
      var gg = groups[order[i]];
      gg.x /= gg.wsum; gg.y /= gg.wsum; gg.z /= gg.wsum;
      delete gg.wsum;
      out.push(gg);
    }
    return out;
  };

  WV.create = function(opts){
    var o = {}, k;
    for(k in WV.DEFAULTS) o[k] = WV.DEFAULTS[k];
    for(k in (opts || {})) if(opts.hasOwnProperty(k)) o[k] = opts[k];
    return new Voices(o);
  };

  function Voices(o){
    this.options = o;
    this._live = Object.create(null);   //keys live last update (hysteresis)
    this._near = [];
    this._cellBin = new Map();          //cell index -> ring*64 + sector, last update
  }

  //Ring and sector for a cell at distance d and azimuth ang, sticking to `prev` (ring*64+sec)
  //while within binMarginM of the boundary it would cross.
  Voices.prototype._bin = function(d, ang, prev){
    var o = this.options, edges = o.ringEdgesM, S = o.sectors, TAU = Math.PI * 2, M = o.binMarginM;
    var ring = 0; while(ring < edges.length - 1 && d > edges[ring]) ring++;
    var wsec = TAU / S, sec = Math.floor(ang / wsec) % S;
    if(prev !== undefined){
      var pr = (prev / 64) | 0, ps = prev % 64;
      if(pr !== ring && Math.abs(pr - ring) === 1){
        var edge = edges[Math.min(pr, ring)];
        if(Math.abs(d - edge) < M) ring = pr;
      }
      if(ps !== sec){
        //Angle to the nearer edge of the previous sector (circular), as an arc in metres.
        var lo = ps * wsec, hi = lo + wsec;
        var cd = function(a, b){ return Math.abs(((a - b + TAU * 1.5) % TAU) - Math.PI); };
        var off = Math.min(cd(ang, lo), cd(ang, hi));
        if(off * Math.max(d, 1) < M) sec = ps;
      }
    }
    return ring * 64 + sec;
  };

  //args: { listener: {x, z}, env (WaterEnv, or null), fallGroups (WV.groupFalls output) }
  //Returns [{ key, cls, tier, x, y, z, gain, Q, v, e, d, H, A, dist }]. `d` is DEPTH (m), the
  //power-weighted mean over the bin: the driver the recipes put the low end on.
  Voices.prototype.update = function(args){
    var o = this.options, out = [];
    var lx = args.listener.x, lz = args.listener.z;
    var WE = ALand.runtime && ALand.runtime.terrain && ALand.runtime.terrain.WaterEnv;
    var env = args.env, bins = Object.create(null), keys = [];

    if(env && WE){
      var near = WE.cellsNear(env, lx, lz, o.radiusM, this._near), F = WE.F, c = env.cells;
      var TAU = Math.PI * 2, prevBins = this._cellBin, bins2 = new Map();
      for(var n = 0; n < near.length; n++){
        var b = near[n] * F;
        var x = c[b], z = c[b + 1], A = c[b + 3], v = c[b + 4], e = c[b + 5], Q = c[b + 6], h = c[b + 7];
        //Shallow water cannot go fast: the bed holds it back in proportion to how little of it
        //there is (Dante: "it won't move fast because it can't, too much friction"). The solve
        //had 18 cm of island-sholes' spill at 4.3 m/s. Cap the speed to what the depth can
        //carry, and the Froude energy with it.
        var vMax = o.frictionK * Math.pow(h > 0 ? h : 0, 2 / 3);
        if(v > vMax){ v = vMax; var fr = h > 0 ? v / Math.sqrt(9.81 * h) : 0; if(fr < e) e = fr; }
        if(v * h < o.minUnitQ) continue;
        var dx = x - lx, dz = z - lz, d = Math.sqrt(dx * dx + dz * dz);
        var rb = this._bin(d, ((Math.atan2(dx, -dz) % TAU) + TAU) % TAU, prevBins.get(near[n]));
        bins2.set(near[n], rb);
        var ring = (rb / 64) | 0, sec = rb % 64;
        var cls = WV.classify(Q, v, e, h, o);
        var key = 'w:' + cls + ':' + sec + ':' + ring;
        var p = WV.power(A, v, e, h, d, o.minDistM);
        if(!(p > 0)) continue;
        var bn = bins[key];
        if(!bn){ bn = bins[key] = { key: key, cls: cls, ring: ring, P: 0, x: 0, y: 0, z: 0, A: 0, Q: 0, v: 0, e: 0, h: 0 }; keys.push(key); }
        bn.P += p; bn.x += p * x; bn.y += p * c[b + 2]; bn.z += p * z;
        bn.A += A; bn.v += p * v; bn.e += p * e; bn.h += p * h;
        if(Q > bn.Q) bn.Q = Q;
      }
    }
    this._cellBin = (env && WE) ? bins2 : new Map();
    //Rank and keep the budget. A bin that was live last time ranks at P / hysteresis, so a
    //newcomer has to be clearly louder to take its place: near-ties at the edge of the budget
    //do not swap voices back and forth as the listener walks.
    var prevLive = this._live, hy = o.hysteresis > 0 ? o.hysteresis : 1;
    var score = function(key){ var p = bins[key].P; return prevLive[key] ? p / hy : p; };
    keys.sort(function(a, b){ return score(b) - score(a); });
    var live = Object.create(null), kept = 0;
    for(var i = 0; i < keys.length && kept < o.maxVoices; i++){
      var bb = bins[keys[i]];
      if(!(bb.P > 0)) continue;
      kept++;
      live[bb.key] = true;
      var sx = bb.x / bb.P, sz = bb.z / bb.P;
      out.push({ key: bb.key, cls: bb.cls, tier: bb.ring === 0 ? 'near' : 'cluster',
                 x: sx, y: bb.y / bb.P, z: sz, gain: 1,
                 Q: bb.Q, v: bb.v / bb.P, e: bb.e / bb.P, d: bb.h / bb.P, H: 0, A: bb.A,
                 dist: Math.sqrt((sx - lx) * (sx - lx) + (sz - lz) * (sz - lz)) });
    }

    //Falls: their own small budget, nearest-loudest first.
    var groups = args.fallGroups || [], cand = [];
    for(var g = 0; g < groups.length; g++){
      var fg = groups[g], fx = fg.x - lx, fz = fg.z - lz, fd = Math.sqrt(fx * fx + fz * fz);
      if(fd > o.fallRadiusM) continue;
      var dd = fd < o.minDistM ? o.minDistM : fd;
      cand.push({ g: fg, d: fd, P: fg.Q * fg.H / (dd * dd) });
    }
    cand.sort(function(a, b){ return b.P - a.P; });
    for(var f = 0; f < cand.length && f < o.maxFalls; f++){
      var G = cand[f].g;
      live[G.key] = true;
      out.push({ key: G.key, cls: 'fall', tier: 'fall', x: G.x, y: G.y, z: G.z, gain: 1,
                 Q: G.Q, v: Math.sqrt(2 * 9.81 * G.Hmax), e: 1, d: 1, H: G.H, Hmax: G.Hmax, A: G.width * 4,
                 dist: cand[f].d, members: G.members });
    }
    this._live = live;
    return out;
  };

  ALand.core.WaterVoices = WV;

})();

if(typeof module !== 'undefined' && module.exports){ module.exports = ALand.core.WaterVoices; }
