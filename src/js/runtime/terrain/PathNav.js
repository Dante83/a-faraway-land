//PathNav — the ONE place a solved route becomes navmesh input.
//
//It exists because the editor and a compiled build had two different answers to "can Liam
//walk on this road", and the build's answer was "no". The editor gathered roadbed grids and
//bridge chords straight out of its live solve cache (B._allRouteDefs / B._ensureRouteSolve);
//a build has neither, so every path in every shipped world was a ghost — you fell through
//the road you could see. A build DOES ship the packed solve for each route (compile.js
//routeRecords → objects.json.routes), which is exactly the input this needs, so the fix is
//to make the gathering pure and feed it from both ends.
//
//Pure compute: plain arrays, callbacks, typed arrays. No DOM, no THREE, no editor bridge —
//it takes [{ pathId, solve, params }] and nothing else, so it runs headless under Node in
//tests/test-navmesh and inside the navmesh worker alike.
//
//Two products, because a route is walkable in two different ways:
//  rasterizeGrids() — the roadbed as { cover, y, state } bake-resolution grids. This is the
//                     GROUND answer: a carved road IS the terrain, so the bake reads the
//                     roadbed's slope and flags rather than the coarse heightfield's.
//  surfaceChords()  — the elevated answer: ribbons for the stretches that stand OFF the
//                     terrain and therefore need a real multi-level surface patch. Bridges
//                     always (a deck flies by definition); anything else only where the
//                     roadbed actually measures clear of the ground, so a road whose carve
//                     landed costs nothing and a road whose carve did not is caught.
//
//Classic ES5, ALand namespace, module.exports for Node — the PathSolve/WaterSolve convention.

ALand.runtime = ALand.runtime || {};
ALand.runtime.terrain = ALand.runtime.terrain || {};

(function(){

  var STATE_CODE = { surface: 1, stairs: 2, bridge: 3 };

  //Longest chord segment. One rim-to-rim chord straight-lines under a CURVED route, and a
  //long diagonal ribbon blows the patch rasterizer's 256-cell cap so its cells coarsen to
  //metre-scale sawtooth. ~16 m keeps the native cell size and follows the centerline.
  var SEG_M = 16;

  //How far a stretch must stand off the ground before it earns a surface patch. Matches
  //NavmeshBake's SURF_TRIM_M, which deletes patch cells closer to the terrain than this —
  //emitting them anyway would just make work for the trimmer. Below this the terrain height
  //is already the right answer to within the tolerance the avatar cannot feel.
  var LIFT_M = 0.3;

  //How far past a road's own half-width its footing eases back down to the terrain. Matches the
  //strip's outer columns, which sit 0.4 m outboard and bend down into the dirt — the point is
  //that the walkable surface has the same edge the drawn one has, and no kerb of its own.
  var EDGE_M = 0.4;

  function _routeSpans(rt){
    var sv = rt.solve;
    return (sv && sv.spans && sv.spans.length) ? sv.spans
         : [{ s0: 0, s1: (sv && sv.length) || 0, state: 'surface' }];
  }

  //Route width: the def's own params win (they are what the editor edits), falling back to
  //the solve's resolved params (which have been through PathSolve._params).
  function _widthOf(rt){
    var p = rt.params || {}, sp = (rt.solve && rt.solve.params) || {};
    return (p.widthM != null ? p.widthM : sp.widthM) || 3;
  }
  function _blendOf(rt){
    var p = rt.params || {}, sp = (rt.solve && rt.solve.params) || {};
    var b = (p.blendM != null) ? p.blendM : (p.featherM != null ? p.featherM : sp.featherM);
    return Math.max(0.01, b || 2);
  }

  //The draw-lift a junction's CAP is built with: the largest of its arms'. RouteMeshBuilder
  //gives every surface it lays in one sync the SAME lift (sized for the worst relief anywhere
  //in the world), so on a real world these are all equal and the max is simply the one of them
  //that exists; taking the max is what keeps a cap from being laid under an arm if they ever
  //are not.
  //⚠ WALK THE ROUTES, NOT A PARALLEL ARRAY. pointSampler used to index `routes[q]` while
  //looping `lanes.length` — and a route with a degenerate solve is SKIPPED when lanes are
  //built, so from the first such route onward the two are off by one and an arm's lift reads
  //as some other road's, or as zero.
  function _junctionLift(jn, routes){
    var lift = 0;
    for(var a = 0; a < (jn.arms || []).length; a++){
      for(var q = 0; q < routes.length; q++){
        var rq = routes[q];
        if(rq && rq.pathId === jn.arms[a].pathId && (rq.liftM || 0) > lift) lift = rq.liftM || 0;
      }
    }
    return lift;
  }

  //⚠ AND THE CAP'S OWN surfaceOffsetM, which the discs dropped exactly as the arms did.
  //`_capArrays.surfaceY` is `(PathJunction.heightAt + surfaceOffsetM) + lift` and the offset it
  //uses is the WIDEST arm's — the same arm whose material gives the cap its look and its lift
  //(RouteMeshBuilder.sync picks it by halfW). So the middle of every crossing was 8 cm out on a
  //default world even after the arms were fixed. No end fade here: a junction is never at a
  //route's end, and _capArrays applies the raw offset.
  function _junctionOffset(jn, routes){
    var widest = null, arms = jn.arms || [];
    for(var a = 0; a < arms.length; a++){
      if(!widest || arms[a].halfW > widest.halfW) widest = arms[a];
    }
    if(!widest) return 0;
    for(var q = 0; q < routes.length; q++){
      var rq = routes[q];
      if(rq && rq.pathId === widest.pathId){
        return (rq.solve && rq.solve.params && rq.solve.params.surfaceOffsetM) || 0;
      }
    }
    return 0;
  }

  //WHAT A JUNCTION CAP IS MADE OF: the widest arm's road tag — the same arm whose material the
  //cap is drawn in (RouteMeshBuilder.sync), so a crossing sounds like the road it looks like.
  //...and its FOOTING (the route's resolved movement, RouteMeshBuilder.footTagsFor), same arm.
  function _widestArmRoute(jn, routes){
    var widest = null, arms = jn.arms || [];
    for(var a = 0; a < arms.length; a++){
      if(!widest || arms[a].halfW > widest.halfW) widest = arms[a];
    }
    if(!widest) return null;
    for(var q = 0; q < routes.length; q++){
      if(routes[q] && routes[q].pathId === widest.pathId) return routes[q];
    }
    return null;
  }
  //A ROAD THAT IS ONLY PAINT (David, 2026-11-29, sunken-shores: "my avatar got bounced up into the
  //air as if the road pushed them up with an invisible navmesh"). textureAs 'paint' with no kit draws
  //NO geometry at all: the road is the terrain, coloured. Its solved bed is where the road WOULD stand
  //if the carve had landed, and where the carve is stale that bed floats over the ground you can see —
  //by 10 m on sunken-shores' loop at (657, 509). Taking it as footing (a surface patch, or the
  //roadbed height in groundAt) built invisible ramps and kerbs out of thin air. A painted road's
  //walk surface is the ground under the paint; only its engineering (friction, level across,
  //never tumbles) is the road's.
  function _paintOnly(rt){
    var p = (rt && rt.params) || {};
    return p.textureAs === 'paint' && !p.kitId && p.surface !== 'kit' && p.surface !== 'both';
  }
  //A junction is paint when every arm it joins is.
  function _junctionPaint(jn, routes){
    var arms = jn.arms || [];
    if(!arms.length) return false;
    for(var a = 0; a < arms.length; a++){
      var hit = null;
      for(var q = 0; q < routes.length; q++) if(routes[q] && routes[q].pathId === arms[a].pathId){ hit = routes[q]; break; }
      if(!hit || !_paintOnly(hit)) return false;
    }
    return true;
  }
  function _junctionTag(jn, routes){ var r = _widestArmRoute(jn, routes); return (r && r.tag) || null; }
  function _junctionFooting(jn, routes){ var r = _widestArmRoute(jn, routes); return (r && r.footing) || null; }

  var PathNav = {

    STATE_CODE: STATE_CODE,
    LIFT_M: LIFT_M,

    //Rasterize every solved route into bake-resolution roadbed grids.
    //  routes = [{ pathId, solve, params, footing? }]   (solve = a PathSolve solve or unpackSolve output)
    //  opts   = { n, worldX, worldZ, junctions }
    //→ { cover, y, state, sink, maxSink } each n×n, or null when no route contributes.
    //  sink/maxSink: the ROAD's own sinkDepthM/maxSinkM (its `footing`) where the road that won
    //  the cell has one, NaN where it does not — NavmeshBake then keeps the terrain's.
    //
    //Walks each centerline at half-cell steps stamping a widthM/2 (+blend) disc —
    //O(length·width), no per-cell nearest-segment search. `y` is the ROADBED profile
    //(terraced stairs, chorded decks), which is exactly what the walk surface is.
    rasterizeGrids: function(routes, opts){
      var PS = ALand.runtime.terrain.PathSolve;
      if(!PS || !routes || !routes.length) return null;
      var n = opts.n, N = n * n;
      var cellX = opts.worldX / n, cellZ = opts.worldZ / n;
      var out = { cover: new Float32Array(N), y: new Float32Array(N), state: new Uint8Array(N),
                  sink: new Float32Array(N).fill(NaN), maxSink: new Float32Array(N).fill(NaN) };
      var any = false;
      for(var r = 0; r < routes.length; r++){
        var rt = routes[r], sv = rt.solve;
        if(!sv || sv.n < 2) continue;
        any = true;
        var halfW = _widthOf(rt) / 2, blend = _blendOf(rt);
        var reach = halfW + blend;
        var fSink = rt.footing ? rt.footing.sinkDepthM : NaN, fMax = rt.footing ? rt.footing.maxSinkM : NaN;
        //THE DRAWN SURFACE = roadbed + surfaceOffsetAt + lift. Two terms, and for a long time
        //only the second was here: `solve.y` is the ROADBED, and what is drawn on it sits
        //`surfaceOffsetM·endFade` away (DEFAULT −0.08 m — a road is sunk into its bed unless you
        //say otherwise). See PathSolve.surfaceOffsetAt.
        var drawnY = rt.liftM || 0;
        var offAt = PS.surfaceOffsetAt(sv);
        //...and the END DIVE, the other way the ribbon leaves its bed. See PathSolve.endDiveAt.
        var diveAt = PS.endDiveAt(sv, rt.diveM || 0);
        var stepS = Math.min(cellX, cellZ) * 0.5;
        var spans = _routeSpans(rt), si = 0;
        for(var s = 0; s <= sv.length; s += stepS){
          while(si < spans.length - 1 && s > spans[si].s1) si++;
          var state = STATE_CODE[(spans[si] && spans[si].state) || 'surface'] || 1;
          var f = PS.frameAt(sv, s);
          var cx0 = Math.max(0, Math.floor((f.x - reach) / cellX - 0.5));
          var cx1 = Math.min(n - 1, Math.ceil((f.x + reach) / cellX - 0.5));
          var cz0 = Math.max(0, Math.floor((f.z - reach) / cellZ - 0.5));
          var cz1 = Math.min(n - 1, Math.ceil((f.z + reach) / cellZ - 0.5));
          for(var cz = cz0; cz <= cz1; cz++){
            for(var cx = cx0; cx <= cx1; cx++){
              var dx = (cx + 0.5) * cellX - f.x, dz = (cz + 0.5) * cellZ - f.z;
              var dist = Math.sqrt(dx * dx + dz * dz);
              if(dist > reach) continue;
              var t = dist <= halfW ? 1 : 1 - (dist - halfW) / blend;
              var w = dist <= halfW ? 1 : t * t * (3 - 2 * t);
              var i = cz * n + cx;
              if(w > out.cover[i]){
                out.cover[i] = w;
                out.y[i] = f.y + offAt(s) - diveAt(s) + drawnY;
                out.state[i] = state;
                out.sink[i] = fSink; out.maxSink[i] = fMax;
              }
            }
          }
        }
      }

      //JUNCTIONS. Every arm's ribbon is trimmed out of the junction so it can own that ground
      //and carve it once — which means that without this the cap would be the one piece of road
      //with no navmesh under it, and the avatar would fall through the middle of every
      //crossroads they walked into. Stamped at the junction's agreed height, which is exactly
      //the height the cap mesh is built at.
      var jns = opts.junctions || [];
      for(var jq = 0; jq < jns.length; jq++){
        var jn = jns[jq];
        var jLift = _junctionLift(jn, routes), jOff = _junctionOffset(jn, routes);
        var jFoot = _junctionFooting(jn, routes);
        //THE REGION, not a circle. footprintM is only the circumscribed radius — it bounds the
        //cells worth testing; PathJunction.contains says which of them the cap actually covers.
        //Stamp the circle instead and the avatar walks on a ring of grass around every junction
        //(and, on a shallow merge whose footprint is long, a lot of it).
        var PJ = ALand.runtime.terrain && ALand.runtime.terrain.PathJunction;
        var jr = jn.footprintM || jn.radiusM || 0;
        if(!(jr > 0)) continue;
        any = true;
        var jx0 = Math.max(0, Math.floor((jn.x - jr) / cellX - 0.5));
        var jx1 = Math.min(n - 1, Math.ceil((jn.x + jr) / cellX - 0.5));
        var jz0 = Math.max(0, Math.floor((jn.z - jr) / cellZ - 0.5));
        var jz1 = Math.min(n - 1, Math.ceil((jn.z + jr) / cellZ - 0.5));
        for(var jz = jz0; jz <= jz1; jz++){
          for(var jx = jx0; jx <= jx1; jx++){
            var jwx = (jx + 0.5) * cellX, jwz = (jz + 0.5) * cellZ;
            var jdx = jwx - jn.x, jdz = jwz - jn.z;
            if(jdx * jdx + jdz * jdz > jr * jr) continue;
            if(PJ && PJ.contains && !PJ.contains(jn, jwx, jwz)) continue;
            var ji = jz * n + jx;
            //The cap wins over the arms it replaced: it is the surface actually drawn there.
            //Its GRADED height, not the junction's centre height — a junction on a hill tilts
            //with the roads through it, and walking a level patch across a sloping crossing is
            //the same bug the carve had.
            //⚠ PLUS THE DRAW-LIFT, exactly as the arms above get theirs. A cap is BUILT at
            //`ground + lift` (RouteMeshBuilder._capArrays.surfaceY) and pointSampler answers
            //`heightAt + lift` live — this line alone wrote the bare bed, so every world that
            //took the trouble to BAKE its navmesh buried the avatar by the whole lift in the
            //middle of every crossing while the roads on either side of it were right. The
            //comment here used to claim this was "exactly the height the cap mesh is built at";
            //it was not, and a claim in a comment is not a measurement.
            out.cover[ji] = 1; out.state[ji] = 1;
            out.sink[ji] = jFoot ? jFoot.sinkDepthM : NaN; out.maxSink[ji] = jFoot ? jFoot.maxSinkM : NaN;
            out.y[ji] = ((PJ && PJ.heightAt) ? PJ.heightAt(jn, jwx, jwz) : jn.y) + jOff + jLift;
          }
        }
      }
      return any ? out : null;
    },

    //A point sampler over rasterizeGrids output: "is (x,z) on a road, and if so what is the
    //ROAD's surface like there". Answers { state, y, tanT } or null.
    //
    //This is what lets a build's live derivation stop reading a switchback as the hillside it
    //is cut into. Without it, a bake-less world derives traction from the terrain normal, so
    //a flat road benched across a 50° slope reports the SLOPE's traction and slides the
    //avatar off a road it is standing squarely on. Slope comes from the roadbed's own
    //neighbours exactly as NavmeshBake computes it, so the two agree by construction.
    //
    //  grids = rasterizeGrids output, opts = { n, worldX, worldZ }
    //THE LIVE ANSWER: "is (x,z) on a road, and what is its walk surface there" — asked of the
    //ROUTES THEMSELVES, with no grid in between.
    //
    //⚠ WHY NOT rasterizeGrids + gridSampler. That pair exists for the BAKE, which needs a field
    //to write into tiles, and it is sized to the bake's cell scale. Used live it inherits that
    //resolution: on a 4096 m world the fallback grid lands on 4 m cells, and a 3 m path is
    //NARROWER THAN ONE CELL — so a road stamps a sparse dotted line and the avatar is on it or
    //off it depending on where they happen to stand (84 of 533 probes around one standing
    //figure). Asking the route directly has no resolution at all, costs memory proportional to
    //the roads rather than to the world, and gives the road's true grade instead of a
    //finite-difference over cells.
    //
    //  routes = [{ pathId, solve, params, liftM }]   liftM: how far this road's SURFACE is
    //           drawn above its roadbed (RouteMeshBuilder.surfaceLiftFor) — the avatar stands
    //           on what is drawn, not on the bed under it.
    //  opts   = { junctions }
    //→ fn(x, z) → { state, y, tanT, w, tag, mov } or null, with .aabb. (`tag`: the route's footing
    //  tag; `mov`: its resolved movement, `footing`, or null.)
    //
    //⚠ `w` IS NOT OPTIONAL, AND IT IS THE EDGE. A road's surface is drawn a little above the
    //ground (see liftM), so reporting it as the footing across a hard band and the terrain one
    //millimetre outside builds a KERB the height of that lift around every road in the world —
    //a wall you cannot step up on the uphill side, and on the other side a quarter-metre drop
    //into ground that still has road drawn over it, which is falling through the road you were
    //just standing on. The strip has no such edge: its outer columns bend DOWN into the dirt
    //(STRIP_SKIRT) so the surface dives under the grass. `w` is that dive — 1 across the road
    //top, easing to 0 by the time the strip is buried — and the caller blends the road's height
    //to the terrain's by it, which is the shape that is actually drawn.
    EDGE_M: EDGE_M,
    paintOnly: _paintOnly,
    pointSampler: function(routes, opts){
      var PS = ALand.runtime.terrain.PathSolve;
      opts = opts || {};
      if(!PS || !routes || !routes.length) return null;
      var PJ = ALand.runtime.terrain.PathJunction;
      var junctions = opts.junctions || [];
      var lanes = [], i;
      var minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for(i = 0; i < routes.length; i++){
        var rt = routes[i], sv = rt.solve;
        if(!sv || sv.n < 2) continue;
        var halfW = _widthOf(rt) / 2;
        var lift = rt.liftM || 0;
        var edge = halfW + EDGE_M;              //where the strip has finished burying itself
        //One bucket grid per route, sized to its own width: every segment is filed into the
        //cells its reach touches, so a query tests a handful of segments however long the road.
        var cell = Math.max(2, edge * 2);
        var bx0 = Infinity, bx1 = -Infinity, bz0 = Infinity, bz1 = -Infinity, k;
        for(k = 0; k < sv.n; k++){
          if(sv.x[k] < bx0) bx0 = sv.x[k]; if(sv.x[k] > bx1) bx1 = sv.x[k];
          if(sv.z[k] < bz0) bz0 = sv.z[k]; if(sv.z[k] > bz1) bz1 = sv.z[k];
        }
        bx0 -= edge + cell; bz0 -= edge + cell; bx1 += edge + cell; bz1 += edge + cell;
        var gw = Math.max(1, Math.ceil((bx1 - bx0) / cell));
        var gh = Math.max(1, Math.ceil((bz1 - bz0) / cell));
        var bins = new Array(gw * gh);
        for(k = 0; k < sv.n - 1; k++){
          var ax = Math.min(sv.x[k], sv.x[k + 1]) - edge, ax2 = Math.max(sv.x[k], sv.x[k + 1]) + edge;
          var az = Math.min(sv.z[k], sv.z[k + 1]) - edge, az2 = Math.max(sv.z[k], sv.z[k + 1]) + edge;
          var i0 = Math.max(0, Math.floor((ax - bx0) / cell)), i1 = Math.min(gw - 1, Math.floor((ax2 - bx0) / cell));
          var j0 = Math.max(0, Math.floor((az - bz0) / cell)), j1 = Math.min(gh - 1, Math.floor((az2 - bz0) / cell));
          for(var jj = j0; jj <= j1; jj++) for(var ii = i0; ii <= i1; ii++){
            var bi = jj * gw + ii;
            (bins[bi] || (bins[bi] = [])).push(k);
          }
        }
        lanes.push({ sv: sv, halfW: halfW, edge: edge, lift: lift, spans: _routeSpans(rt), paint: _paintOnly(rt),
                     tag: rt.tag || null, footing: rt.footing || null,
                     pieces: rt.pieces || null,
                     offAt: PS.surfaceOffsetAt(sv),
                     diveAt: PS.endDiveAt(sv, rt.diveM || 0),
                     bx0: bx0, bz0: bz0, gw: gw, gh: gh, cell: cell, bins: bins });
        if(bx0 < minX) minX = bx0; if(bx1 > maxX) maxX = bx1;
        if(bz0 < minZ) minZ = bz0; if(bz1 > maxZ) maxZ = bz1;
      }
      if(!lanes.length) return null;

      //Junction discs, so the cap is walkable too — the arms' ribbons are trimmed out of it, so
      //without this the middle of every crossing is the one piece of road with nothing under it.
      var discs = [];
      for(i = 0; i < junctions.length; i++){
        var jn = junctions[i];
        if(!jn) continue;
        discs.push({ jn: jn, lift: _junctionLift(jn, routes), off: _junctionOffset(jn, routes),
                     r: (jn.footprintM > 0 ? jn.footprintM : jn.radiusM),
                     tag: _junctionTag(jn, routes), footing: _junctionFooting(jn, routes),
                     paint: _junctionPaint(jn, routes) });
      }

      var fn = function(x, z){
        //A junction owns its ground outright: it is drawn as one cap at one agreed surface.
        for(var d = 0; d < discs.length; d++){
          var D = discs[d];
          if(Math.abs(x - D.jn.x) > D.r || Math.abs(z - D.jn.z) > D.r) continue;
          if(!PJ || !PJ.contains || !PJ.contains(D.jn, x, z)) continue;
          var g = PJ.heightAt ? PJ.heightAt(D.jn, x, z) : D.jn.y;
          var gx = Math.hypot ? 0 : 0;
          //Grade straight off the junction's own plane — no finite differences needed.
          var tj = Math.sqrt((D.jn.gradeX || 0) * (D.jn.gradeX || 0) +
                             (D.jn.gradeZ || 0) * (D.jn.gradeZ || 0));
          void gx;
          return { state: 1, y: g + D.off + D.lift, w: 1, tanT: tj, tag: D.tag, mov: D.footing,
                   gx: D.jn.gradeX || 0, gz: D.jn.gradeZ || 0, paint: D.paint };
        }
        var best = null, bestD = Infinity;
        for(var L = 0; L < lanes.length; L++){
          var ln = lanes[L];
          var ci = Math.floor((x - ln.bx0) / ln.cell), cj = Math.floor((z - ln.bz0) / ln.cell);
          if(ci < 0 || cj < 0 || ci >= ln.gw || cj >= ln.gh) continue;
          var list = ln.bins[cj * ln.gw + ci];
          if(!list) continue;
          var sv2 = ln.sv;
          for(var m = 0; m < list.length; m++){
            var k2 = list[m];
            var px = sv2.x[k2], pz = sv2.z[k2];
            var dx = sv2.x[k2 + 1] - px, dz = sv2.z[k2 + 1] - pz;
            var L2 = dx * dx + dz * dz;
            var t = L2 > 1e-12 ? ((x - px) * dx + (z - pz) * dz) / L2 : 0;
            if(t < 0) t = 0; else if(t > 1) t = 1;
            var qx = px + dx * t - x, qz = pz + dz * t - z;
            var dist = Math.sqrt(qx * qx + qz * qz);
            if(dist > ln.edge || dist >= bestD) continue;
            bestD = dist;
            //Across the road top it is entirely the road; over the last EDGE_M the strip is
            //diving into the dirt and so is the footing.
            var wEdge = 1;
            if(dist > ln.halfW){
              var u = 1 - (dist - ln.halfW) / EDGE_M;
              wEdge = u * u * (3 - 2 * u);
            }
            //The roadbed at this arc position, and the road's OWN grade there — read off the
            //profile rather than differenced across cells, so a flat road never reads as a
            //cliff at its own edge however coarse anything else is.
            var s0 = sv2.s[k2], s1 = sv2.s[k2 + 1];
            var y0 = sv2.y[k2], y1 = sv2.y[k2 + 1];
            var ds = s1 - s0;
            var sAt = s0 + (ds * t);
            var st = 1, sp = ln.spans;
            for(var q2 = 0; q2 < sp.length; q2++){
              if(sAt >= sp[q2].s0 && sAt <= sp[q2].s1){ st = STATE_CODE[sp[q2].state] || 1; break; }
            }
            //STONE OR GAP. A kit road used to sound like its paint everywhere (the pieces' own
            //tag only reached bridge decks), so walking on the cobbles played the dirt between
            //them. On a piece its asset's sound and footing win; in a gap the road's paint (or,
            //with none, the terrain) answers, exactly as before.
            var tagHere = ln.tag, movHere = ln.footing;
            if(ln.pieces && st !== 3 && L2 > 1e-12){
              var sl = Math.sqrt(L2);
              var lat = (x - (px + dx * t)) * (dz / sl) + (z - (pz + dz * t)) * (-dx / sl);
              var pc = ln.pieces.at(sAt, lat);
              if(pc){ if(pc.tag) tagHere = pc.tag; if(pc.mov) movHere = pc.mov; }
            }
            //The road's own GRADIENT (dy/dx, dy/dz): its grade along the tangent, level across.
            //The footing's normal and slide direction come from this on a road — the terrain's
            //normal there is the hillside the road was benched into, which points downhill OFF
            //the road and slid you back as if you were on the cliff.
            //…except on STAIRS, whose walk surface is their treads: flat. The profile between
            //samples is the average climb, steep by definition on a stairs span (NavmeshBake).
            var gr = (ds > 1e-6 && st !== 2) ? (y1 - y0) / ds : 0, sl2 = Math.sqrt(L2);
            //`paint` + the unit tangent (tx, tz): a painted road is walked on the TERRAIN, so its
            //grade is the ground's along this tangent, level across (NavmeshQueryCore.paintFooting).
            best = { state: st, w: wEdge, tag: tagHere, mov: movHere,
                     y: y0 + (y1 - y0) * t + ln.offAt(sAt) - ln.diveAt(sAt) + ln.lift,
                     tanT: Math.abs(gr),
                     gx: sl2 > 1e-9 ? gr * dx / sl2 : 0, gz: sl2 > 1e-9 ? gr * dz / sl2 : 0,
                     paint: ln.paint,
                     tx: sl2 > 1e-9 ? dx / sl2 : 0, tz: sl2 > 1e-9 ? dz / sl2 : 0 };
          }
        }
        return best;
      };
      fn.aabb = { minX: minX, maxX: maxX, minZ: minZ, maxZ: maxZ };
      return fn;
    },

    gridSampler: function(grids, opts){
      if(!grids) return null;
      var n = opts.n, worldX = opts.worldX, worldZ = opts.worldZ;
      var cellX = worldX / n, cellZ = worldZ / n;
      var cover = grids.cover, gy = grids.y, gs = grids.state;
      return function(x, z){
        var cx = Math.floor(x / cellX), cz = Math.floor(z / cellZ);
        if(cx < 0 || cz < 0 || cx >= n || cz >= n) return null;
        var i = cz * n + cx;
        if(!(cover[i] > 0.5)) return null;
        //Central differences over cells that are ALSO road — stepping onto an off-road
        //neighbour would measure the shoulder's drop, not the road's grade, and read a
        //perfectly flat road as a cliff at its own edge.
        var xm = (cx > 0 && cover[i - 1] > 0.5) ? gy[i - 1] : gy[i];
        var xp = (cx < n - 1 && cover[i + 1] > 0.5) ? gy[i + 1] : gy[i];
        var zm = (cz > 0 && cover[i - n] > 0.5) ? gy[i - n] : gy[i];
        var zp = (cz < n - 1 && cover[i + n] > 0.5) ? gy[i + n] : gy[i];
        var dhdx = (xp - xm) / (2 * cellX), dhdz = (zp - zm) / (2 * cellZ);
        return { state: gs[i], y: gy[i], tanT: Math.sqrt(dhdx * dhdx + dhdz * dhdz) };
      };
    },

    //Ribbons for the stretches that need a multi-level SURFACE patch, i.e. the ones that do
    //not coincide with the ground.
    //  routes = [{ pathId, solve, params, tag?, deckTag? }]  (tags: RouteMeshBuilder.footTagsFor)
    //  opts   = { terrainAt(x,z)→worldY | null, liftM, segM, tag }
    //→ [{ id, x0,z0,y0, x1,z1,y1, widthM, tag, state, flags }]
    //
    //Bridge spans always qualify: a deck flies over a gully the carve deliberately left
    //open, so the ground under it is not the walk surface and never was.
    //
    //Every OTHER span qualifies only where it MEASURES clear of the terrain by liftM. On a
    //road whose carve landed, the roadbed IS the ground and this emits nothing — the terrain
    //height was already the right answer. Where the carve did not land (still async, clamped
    //by the earthworks budget, or an embankment the heightfield's cells are too coarse to
    //hold) the stretch stands proud and gets a real patch instead of being walked through.
    //With no terrainAt sampler the comparison cannot be made, so only bridges are emitted —
    //which is exactly the behaviour this replaced.
    surfaceChords: function(routes, opts){
      var PS = ALand.runtime.terrain.PathSolve;
      opts = opts || {};
      if(!PS || !routes || !routes.length) return [];
      var terrainAt = opts.terrainAt || null;
      var lift = opts.liftM != null ? opts.liftM : LIFT_M;
      var segM = opts.segM || SEG_M;
      var out = [];
      for(var r = 0; r < routes.length; r++){
        var rt = routes[r], sv = rt.solve;
        if(!sv || sv.n < 2) continue;
        var wM = _widthOf(rt);
        //⚠ THE PATCH CARRIES THE ROAD'S DRAWN SURFACE, NOT ITS BED — the same identity
        //pointSampler honours, and for the same reason. A patch is checked BEFORE the roadbed
        //field (groundAt takes the highest surface first), so a stretch that earns one answers
        //for that ground entirely: putting the bed's height in it re-buries the avatar by the
        //whole draw-lift on exactly the raised stretches where a road is most obviously a road.
        //That is where Dante was standing — `via: route:...:2:24`, sunk 0.29 m — while the
        //roadbed field beside it had the right answer and never got asked.
        var drawn = rt.liftM || 0;
        var offAt = PS.surfaceOffsetAt(sv);
        var diveAt = PS.endDiveAt(sv, rt.diveM || 0);
        var spans = _routeSpans(rt), paint = _paintOnly(rt);
        for(var i = 0; i < spans.length; i++){
          var isBridge = spans[i].state === 'bridge';
          //A painted road draws nothing to stand on above the ground, so a bed that measures
          //clear of it is a STALE solve, not an embankment (see _paintOnly).
          if(!isBridge && (!terrainAt || paint)) continue;
          var s0 = spans[i].s0, s1 = spans[i].s1;
          if(!(s1 > s0)) continue;
          var nSeg = Math.max(1, Math.ceil((s1 - s0) / segM));
          for(var k = 0; k < nSeg; k++){
            var sa = s0 + (s1 - s0) * (k / nSeg), sb = s0 + (s1 - s0) * ((k + 1) / nSeg);
            var f0 = PS.frameAt(sv, sa), f1 = PS.frameAt(sv, sb);
            //A segment is elevated if EITHER end clears the ground — a ramp onto an
            //embankment is airborne at its high end and flush at its low one, and dropping
            //it because the average is small is how you fall through the far half of it.
            //⚠ MEASURE THE BED THE CARVE ACTUALLY WROTE, not the raw profile: a sunken road's
            //ground is `y + off`, so comparing `y` against it reports every default road as
            //standing 8 cm proud of its own carve and hands out patches nobody needs.
            var o0 = offAt(sa) - diveAt(sa), o1 = offAt(sb) - diveAt(sb);
            if(!isBridge){
              var d0 = f0.y + o0 - terrainAt(f0.x, f0.z), d1 = f1.y + o1 - terrainAt(f1.x, f1.z);
              if(!(d0 > lift || d1 > lift)) continue;
            }
            out.push({ id: rt.pathId + ':' + i + ':' + k,
                       x0: f0.x, z0: f0.z, y0: f0.y + o0 + drawn,
                       x1: f1.x, z1: f1.z, y1: f1.y + o1 + drawn,
                       widthM: wM,
                       //A deck is built of the kit's material; a raised roadbed is still the
                       //road's own surface, so it keeps the path's footing rather than
                       //borrowing a bridge's. Both come off the ROUTE (RouteMeshBuilder.
                       //footTagsFor): these used to be the constants 'wood' and 'default',
                       //so a stone bridge rang hollow and its raised approaches sounded like
                       //bare dirt. The constants are now only what an untagged road falls to.
                       tag: isBridge ? (rt.deckTag || rt.tag || opts.tag || 'wood')
                                     : (rt.tag || 'default'),
                       state: spans[i].state || 'surface' });
          }
        }
      }
      return out;
    }
  };

  ALand.runtime.terrain.PathNav = PathNav;
  if(typeof module !== 'undefined' && module.exports) module.exports = PathNav;
})();
