//PathJunction — where routes meet.
//
//THE DATA WAS ALWAYS THERE. Drawing or dragging a route endpoint within snapping range of
//another route already recorded a `joins` entry on the def — either onto that route's control
//point ({toPath, toNode}) or onto a position along its centerline ({toPath, atS}), the latter
//being literally a branch. Those records were computed, persisted, folded through
//ObjectCompositor and asserted by tests, and then read by NOTHING. Every consumer treated a
//route as an island: two roads meeting rendered as two independent ribbons overlapping, each
//one's skirt slicing under the other, each carving the terrain a second time.
//
//This is the pass that reads them. It stays PURE (arrays + the solves, no THREE, no editor)
//so the editor, the tests and a compiled build can all resolve the same junctions from the
//same inputs — a build must never re-solve a route, but it may re-derive where they meet.
//
//THE MODEL. A junction is a place, not a route: a centre, a height every incident route must
//agree on, a radius, and a list of ARMS. An arm is one road leaving the junction. A route
//that ENDS at the junction contributes one arm; a route the junction sits partway along —
//the branch case — contributes TWO, the stretch before and the stretch after, because from
//the junction's point of view a road passing through is two roads leaving in opposite
//directions. So a T is three arms, a crossroads four, and a dead-end join two.
//
//A JUNCTION IS A SHAPE, NOT A RADIUS. It was a circle once, and the radius had to be the miter
//length so that two roads meeting at a shallow angle were trimmed back far enough to stop
//overlapping — which is the right distance ALONG the merge and catastrophically wrong in every
//other direction. A 6 m road merging at 17 degrees got an 18 m radius: 1052 m² of hillside
//flattened and paved to cover the ~100 m² the two roads actually share, and a circle that big
//reaches out and swallows unrelated roads passing nearby.
//
//So the shape is MEASURED. Mark out the ground covered by two or more legs (one leg per pass of
//a road through here), march outward from the centre along each bearing until it runs out, and
//widen the result to include each arm's own mouth. A crossroads comes back as a square, a T as
//a rectangle, a shallow merge as the long thin lens it actually is. Taking the FIRST exit along
//each ray means the answer is star-shaped about the centre however odd the true union is, which
//is what lets a hub fan triangulate it and a bearing lookup test it.
//
//Everything that touches that ground asks the same question through _outsideBy — the carve
//levels it, mask() takes it back from every arm, paintSampler paints it, PathNav patches it and
//capOutline covers it. The moment those disagree about the shape, the difference shows on
//screen: ground flattened with no road over it, or road standing on ground nobody levelled.
//
//WHAT CONSUMERS DO WITH IT:
//  mask()        — a per-route weight over world position, 0 inside the region, ramping back
//                  over featherM. The terrain CARVE multiplies by it, so the ground is cut
//                  ONCE by the junction instead of once per arm (which is what dug crossings
//                  twice as deep as either road).
//  paintSampler()— the junction's own texture coverage, in ribbonSampler's shape. Coverage is
//                  max-combined, so this simply unions with the roads that meet here.
//  capOutline()  — the cap's boundary, in bearing order: each arm's own trimmed cross-section
//                  corners (so the cap is watertight against every ribbon) with the gaps
//                  between them following the measured region.
//  trims()       — the arc-length intervals a junction swallows on one route, so the ribbon
//                  stops where the cap starts. Asymmetric: a junction reaches a different
//                  distance along each way a road leaves it.
//  contains()    — the one shape test, for anyone who just needs in-or-out.
//  anchorsFor()  — the height every incident route must arrive at.
//
//Classic ES5, ALand namespace, module.exports for Node — the PathSolve convention.

ALand.runtime = ALand.runtime || {};
ALand.runtime.terrain = ALand.runtime.terrain || {};

(function(){

  //How far apart two join records may resolve and still be the same junction. Endpoint
  //snapping works to 3 m, so anything inside that is one place where roads meet.
  var CLUSTER_M = 3.5;
  //Margin beyond the widest arm's half-width, so the cap always reaches past the ribbons it
  //joins rather than ending flush with them.
  var RADIUS_MARGIN_M = 1.0;
  //How far past the junction radius the trim fades back to full strength — the paint and the
  //carve step abruptly otherwise, and a hard edge on a carve is a wall.
  var FEATHER_M = 1.5;

  //How much slack past the two roads' own half-widths still counts as "these meet". Ending a
  //road ON another road plainly connects them; ending it a stride short or a stride long is
  //the same intent and the same picture, so it connects too.
  var GRACE_M = 2.5;
  //A route may cross ITSELF (a figure-of-eight), but only where the two passes are genuinely
  //far apart along its own length — otherwise every bit of floating-point wobble between
  //neighbouring samples reads as a crossing.
  var SELF_MIN_SEP_M = 25;
  //Ceiling on how far a junction may reach ALONG a road, in half-widths. Two roads merging at
  //a hair's angle overlap each other for an unbounded distance, and a junction that swallowed
  //the whole road would be worse than the overlap it set out to fix. ⚠ This bounds a LENGTH,
  //not a radius — that distinction is the whole of the region model below.
  var REACH_CAP = 6;

  //── THE REGION ──────────────────────────────────────────────────────────────────────────
  //How finely the boundary is sampled, in degrees, and how the outward march finds it.
  var RAY_DEG = 5;
  var MARCH_STEP_M = 0.4, MARCH_BISECT = 7;
  //A hair of slack so the carve's flattened ground is a shade larger than the mesh standing
  //on it — the boundary is sampled in polar form and the cap's edges are chords between
  //those samples, which fall very slightly INSIDE the sampled radius.
  var REGION_SLACK_M = 0.15;

  //One LEG = one pass of one road through the junction. A road running straight through
  //contributes two arms but ONE leg (it does not overlap itself); a figure-of-eight crossing
  //itself contributes two legs, because the two passes are genuinely different stretches of
  //road. The leg carries the local centerline — only the stretch near the junction, so the
  //corridor tests below stay cheap and a distant loop of the same road cannot join in.
  function _legsFor(arms, byId, cx, cz, reach){
    var legs = [], seen = {};
    for(var i = 0; i < arms.length; i++){
      var arm = arms[i];
      var rt = byId[arm.pathId];
      if(!rt || !rt.solve) continue;
      var key = arm.pathId + ':' + Math.round(arm.s);
      if(seen[key]) continue;
      seen[key] = 1;
      var sv = rt.solve, W = reach + 2 * arm.halfW + 2;
      var s0 = Math.max(0, arm.s - W), s1 = Math.min(sv.length, arm.s + W);
      var xs = [], zs = [], k;
      for(k = 0; k < sv.n; k++){
        if(sv.s[k] < s0 || sv.s[k] > s1) continue;
        xs.push(sv.x[k]); zs.push(sv.z[k]);
      }
      if(xs.length < 2) continue;
      //⚠ THE STUB — this is "bend the road so the lines actually intercept". A road that stops
      //a stride SHORT of the one it meets has a corridor that never overlaps it, so the region
      //would come back empty and the junction would have no shape at all. Carry the centerline
      //on from its last point through the junction centre instead. The solve is deliberately
      //NOT touched: it is the roadbed, a build ships it packed, and the carve reads it back —
      //this is a local extension for working out where the roads share ground, and the cap
      //that covers the region is exactly what bridges the gap on screen.
      if(s0 <= 1e-3 || s1 >= sv.length - 1e-3){
        var ex = (s0 <= 1e-3) ? 0 : xs.length - 1;                 //which end lies in here
        var tipX = xs[ex], tipZ = zs[ex];
        var vx = cx - tipX, vz = cz - tipZ, vl = Math.sqrt(vx * vx + vz * vz);
        if(vl > 1e-6){
          var outX = cx + vx / vl * arm.halfW, outZ = cz + vz / vl * arm.halfW;
          if(ex === 0){ xs.unshift(outX); zs.unshift(outZ); }
          else { xs.push(outX); zs.push(outZ); }
        }
      }
      var dec = _decimate(xs, zs, DECIMATE_M);
      legs.push({ x: dec.x, z: dec.z, halfW: arm.halfW });
    }
    return legs;
  }
  //Drop centreline points a straight chord already describes. The solver samples every ~2 m,
  //but the corridor tests below only care about the SHAPE, and a straight road needs two
  //points, not thirteen. Every one of those points is a segment every corridor test walks, on
  //every ray, on every march step — decimating here is what makes the sweep affordable.
  function _decimate(xs, zs, eps){
    var n = xs.length;
    if(n <= 2) return { x: xs, z: zs };
    var ox = [xs[0]], oz = [zs[0]], a = 0;
    while(a < n - 1){
      var b = n - 1;
      for(; b > a + 1; b--){
        var ax = xs[a], az = zs[a], dx = xs[b] - ax, dz = zs[b] - az;
        var L = Math.sqrt(dx * dx + dz * dz) || 1;
        var ok = true;
        for(var k = a + 1; k < b; k++){
          //Perpendicular distance from the chord.
          var d = Math.abs((xs[k] - ax) * dz - (zs[k] - az) * dx) / L;
          if(d > eps){ ok = false; break; }
        }
        if(ok) break;
      }
      ox.push(xs[b]); oz.push(zs[b]);
      a = b;
    }
    return { x: ox, z: oz };
  }
  var DECIMATE_M = 0.05;

  function _distToLeg(leg, x, z){
    var best = Infinity;
    for(var i = 0; i < leg.x.length - 1; i++){
      var ax = leg.x[i], az = leg.z[i];
      var dx = leg.x[i + 1] - ax, dz = leg.z[i + 1] - az;
      var L2 = dx * dx + dz * dz;
      var t = L2 > 1e-12 ? ((x - ax) * dx + (z - az) * dz) / L2 : 0;
      if(t < 0) t = 0; else if(t > 1) t = 1;
      var px = ax + dx * t - x, pz = az + dz * t - z;
      var d = px * px + pz * pz;
      if(d < best) best = d;
    }
    return Math.sqrt(best);
  }
  //SHARED GROUND: covered by two or more legs. That is the whole definition of a junction —
  //the ground where the roads' own surfaces would otherwise lie on top of each other, which is
  //precisely the ground that has to be given to a cap instead of drawn twice.
  //
  //`mouths`, when present, widen it to the ground the CAP will actually cover: each arm's own
  //cross-section from the centre out to where its ribbon stops. Without that second clause the
  //region is measured along centrelines while the cap's mouth CORNERS sit half a road-width off
  //to the side — outside the flattened ground, in the feather band, which is precisely how the
  //cap sank into the hill in the first place. The carve has to cover what the cap covers; this
  //is the one place that can be stated.
  function _shared(legs, x, z, mouths){
    var n = 0, i;
    for(i = 0; i < legs.length; i++){
      if(_distToLeg(legs[i], x, z) <= legs[i].halfW){ n++; if(n >= 2) return true; }
    }
    if(mouths){
      for(i = 0; i < mouths.length; i++){
        var mo = mouths[i];
        //⚠ SQUARE-ENDED, not a capsule. _distToLeg measures to the polyline as a set of
        //segments, so a point beyond the last vertex still counts if it is within halfW of
        //that vertex — a rounded cap that pushed the region a whole half-width further along
        //every road than the cap covers. A mouth is cut square across the road; clip it there.
        if((x - mo.tipX) * mo.dirX + (z - mo.tipZ) * mo.dirZ > 0) continue;
        if(_distToLeg(mo, x, z) <= mo.halfW) return true;
      }
    }
    return false;
  }
  //Each arm's mouth stretch: the centreline from the junction out to that arm's trim. The cap
  //replaces exactly this much of every ribbon.
  function _mouthsFor(arms, byId){
    var out = [];
    for(var i = 0; i < arms.length; i++){
      var arm = arms[i], rt = byId[arm.pathId];
      if(!rt || !rt.solve || !(arm.trimM > 0)) continue;
      var sv = rt.solve;
      var a0 = Math.max(0, Math.min(sv.length, arm.s));
      var a1 = (arm.mouthS != null) ? arm.mouthS
             : Math.max(0, Math.min(sv.length, arm.s + arm.sign * arm.trimM));
      var lo = Math.min(a0, a1), hi = Math.max(a0, a1);
      var xs = [], zs = [], steps = Math.max(1, Math.ceil((hi - lo) / 2));
      for(var k = 0; k <= steps; k++){
        var f = PathSolve_frameAt(sv, lo + (hi - lo) * (k / steps));
        xs.push(f.x); zs.push(f.z);
      }
      if(xs.length < 2) continue;
      //The square end: the cross-section at the trim, and the outward normal to clip against.
      var tf = PathSolve_frameAt(sv, a1);
      var dm = _decimate(xs, zs, DECIMATE_M);
      out.push({ x: dm.x, z: dm.z, halfW: arm.halfW,
                 tipX: tf.x, tipZ: tf.z, dirX: arm.dirX, dirZ: arm.dirZ });
    }
    return out;
  }
  function PathSolve_frameAt(sv, at){ return ALand.runtime.terrain.PathSolve.frameAt(sv, at); }
  //How far the shared ground reaches along one bearing: march out from the centre and stop at
  //the FIRST exit, then bisect. Taking the first exit (rather than the furthest point that
  //happens to qualify) is what makes the result star-shaped about the centre by construction —
  //no matter how odd the true union is, what comes back is a region a hub fan can triangulate
  //and a bearing lookup can test. That is the property the whole downstream chain rests on.
  function _reachAlong(legs, cx, cz, ang, cap, mouths){
    var dx = Math.cos(ang), dz = Math.sin(ang);
    var lo = 0, hi = -1, d = 0;
    while(d < cap){
      var nd = Math.min(cap, d + MARCH_STEP_M);
      if(!_shared(legs, cx + dx * nd, cz + dz * nd, mouths)){ lo = d; hi = nd; break; }
      d = nd;
    }
    if(hi < 0) return cap;                      //still shared at the cap: bounded by the cap
    for(var b = 0; b < MARCH_BISECT; b++){
      var mid = (lo + hi) / 2;
      if(_shared(legs, cx + dx * mid, cz + dz * mid, mouths)) lo = mid; else hi = mid;
    }
    return lo;
  }
  //The boundary as [{a, r}] sorted by bearing, with a sample on every arm's own bearing (so
  //the trim each ribbon stops at is measured, not interpolated) and a ray every RAY_DEG in
  //between.
  function _boundary(legs, cx, cz, arms, cap, mouths){
    var angs = [], i;
    for(i = 0; i < 360 / RAY_DEG; i++) angs.push(-Math.PI + i * (RAY_DEG * Math.PI / 180));
    for(i = 0; i < arms.length; i++){
      var a = Math.atan2(arms[i].dirZ, arms[i].dirX);
      angs.push(a);
      //And on this arm's mouth CORNERS exactly, so the boundary is MEASURED where the cap's
      //own vertices are rather than interpolated between neighbouring rays. Where the region
      //tapers fast — the far end of a shallow merge — interpolating there left the corner
      //standing outside the flattened ground by a good half metre.
      var off = Math.atan2(arms[i].halfW, Math.max(0.5, arms[i].trimM != null ? arms[i].trimM
                                                                              : cap * 0.25));
      angs.push(a + off); angs.push(a - off);
      //A hair either side of each corner too: the boundary turns a right angle there, and a
      //single sample cannot express a corner — the chord across it cuts inside.
      angs.push(a + off * 1.06); angs.push(a - off * 1.06);
    }
    for(i = 0; i < angs.length; i++){
      while(angs[i] <= -Math.PI) angs[i] += 2 * Math.PI;
      while(angs[i] > Math.PI) angs[i] -= 2 * Math.PI;
    }
    angs.sort(function(p, q){ return p - q; });
    var out = [];
    for(i = 0; i < angs.length; i++){
      if(out.length && angs[i] - out[out.length - 1].a < 1e-4) continue;
      //Rounded: this rides in objects.json for every junction in the world, and four decimals
      //of bearing is a tenth of a milliradian — far finer than a 0.4 m march can justify.
      var rr = _reachAlong(legs, cx, cz, angs[i], cap, mouths) + REGION_SLACK_M;
      out.push({ a: Math.round(angs[i] * 1e4) / 1e4, r: Math.round(rr * 100) / 100 });
    }
    return out;
  }
  //The region's radius at one bearing, linearly interpolated between samples. Deliberately the
  //SAME function for the carve, the mask, the paint and the navmesh — if any of them had its
  //own idea of the shape we would be back to the disc's problem, one radius meaning four
  //different things.
  function _radiusAt(boundary, ang){
    var n = boundary.length;
    if(!n) return 0;
    if(n === 1) return boundary[0].r;
    var lo = 0, hi = n - 1;
    if(ang <= boundary[0].a || ang >= boundary[n - 1].a){
      //Across the +-pi seam.
      var span = boundary[0].a + 2 * Math.PI - boundary[n - 1].a;
      var t0 = (ang > boundary[n - 1].a ? ang - boundary[n - 1].a : ang + 2 * Math.PI - boundary[n - 1].a) / (span || 1);
      return boundary[n - 1].r + (boundary[0].r - boundary[n - 1].r) * t0;
    }
    while(hi - lo > 1){
      var mid = (lo + hi) >> 1;
      if(boundary[mid].a <= ang) lo = mid; else hi = mid;
    }
    var t = (ang - boundary[lo].a) / ((boundary[hi].a - boundary[lo].a) || 1);
    return boundary[lo].r + (boundary[hi].r - boundary[lo].r) * t;
  }
  //Distance from a junction's boundary at the bearing of (x,z): <=0 inside, >0 outside.
  function _outsideBy(jn, x, z){
    var dx = x - jn.x, dz = z - jn.z;
    var d = Math.sqrt(dx * dx + dz * dz);
    var r = (jn.boundary && jn.boundary.length) ? _radiusAt(jn.boundary, Math.atan2(dz, dx))
          : (jn.footprintM > 0 ? jn.footprintM : jn.radiusM);
    return d - r;
  }

  //A route param, read from the def first and the solve's own resolved params second — a def
  //carries what the author set, a solve what PathSolve._params decided (defaults, migrations).
  function _paramOf(rt, key){
    var p = rt.params || {}, sp = (rt.solve && rt.solve.params) || {};
    return p[key] != null ? p[key] : sp[key];
  }
  function _widthOf(rt){
    var w = _paramOf(rt, 'widthM');
    return (w != null ? w : 3) || 3;
  }
  //The band a route ramps its EARTHWORKS out over (cut bank / embankment), and the band it
  //blends its PAINT out over. Deliberately two different numbers — a road's shoulder is not
  //its texture feather — and the junction has to honour both to stay flush with its arms.
  function _shoulderOf(rt){
    var v = _paramOf(rt, 'shoulderM');
    if(v == null) v = _paramOf(rt, 'featherM');
    return v != null ? v : 2;
  }
  function _blendOf(rt){
    var v = _paramOf(rt, 'blendM');
    if(v == null) v = _paramOf(rt, 'featherM');
    return v != null ? v : 2;
  }

  //Arc position of a control-point index on a solve. Control points are not samples, so this
  //finds the nearest sample — exact enough at the 2 m sampling the solver uses, and the join
  //itself was only ever accurate to the 3 m snap radius.
  function _sAtNode(rt, nodeIndex){
    var pts = rt.points || [];
    if(!pts.length || !rt.solve) return null;
    var i = Math.max(0, Math.min(pts.length - 1, nodeIndex | 0));
    return _sAtPoint(rt.solve, pts[i].x, pts[i].z);
  }
  function _sAtPoint(sv, x, z){
    var best = -1, bd = Infinity;
    for(var i = 0; i < sv.n; i++){
      var dx = sv.x[i] - x, dz = sv.z[i] - z, d2 = dx * dx + dz * dz;
      if(d2 < bd){ bd = d2; best = i; }
    }
    return best < 0 ? null : sv.s[best];
  }

  //The outward tangent of a route at arc position `s`, on the side given by `sign`
  //(+1 = the stretch running toward increasing s, −1 = the stretch running back).
  function _armDir(sv, at, sign, reach){
    var PS = ALand.runtime.terrain.PathSolve;
    var a = PS.frameAt(sv, at);
    var b = PS.frameAt(sv, Math.max(0, Math.min(sv.length, at + sign * reach)));
    var dx = b.x - a.x, dz = b.z - a.z;
    var l = Math.sqrt(dx * dx + dz * dz);
    if(l < 1e-6) return { x: sign * a.tanX, z: sign * a.tanZ };
    return { x: dx / l, z: dz / l };
  }

  //XZ segment-segment intersection. Returns the two parameters (t along A, u along B) when
  //the segments genuinely cross, else null.
  function _segCross(ax, az, bx, bz, cx, cz, dx2, dz2){
    var r0 = bx - ax, r1 = bz - az, s0 = dx2 - cx, s1 = dz2 - cz;
    var den = r0 * s1 - r1 * s0;
    if(Math.abs(den) < 1e-12) return null;                //parallel or degenerate
    var qpx = cx - ax, qpz = cz - az;
    var t = (qpx * s1 - qpz * s0) / den;
    var u = (qpx * r1 - qpz * r0) / den;
    if(t < 0 || t > 1 || u < 0 || u > 1) return null;
    return { t: t, u: u };
  }

  //Nearest point on a solve's centerline to (x,z) → { s, d }.
  function _nearestOn(sv, x, z){
    var bs = 0, bd = Infinity;
    for(var i = 0; i < sv.n; i++){
      var dx = sv.x[i] - x, dz = sv.z[i] - z, d2 = dx * dx + dz * dz;
      if(d2 < bd){ bd = d2; bs = sv.s[i]; }
    }
    return { s: bs, d: Math.sqrt(bd) };
  }

  //Signed angular difference b - a, wrapped to (-pi, pi].
  function _delta(b, a){
    var d = b - a;
    while(d <= -Math.PI) d += 2 * Math.PI;
    while(d > Math.PI) d -= 2 * Math.PI;
    return d;
  }
  //THE EARTHWORKS SCALE. Two roads meeting must agree on a height, and the question is whose.
  //Width alone says a lane bends to a highway, which is right on the flat and badly wrong on a
  //hillside: a road already benched ten metres into a mountain and a road running along the
  //surface are NOT equal claimants, because moving the first one means re-cutting the mountain
  //and moving the second one means a ramp. So an arm's say is its width times how much
  //earthworks it already represents. On the flat every depth is ~0 and this reduces exactly to
  //the width-weighted mean it replaces.
  var DEPTH_REF_M = 1.5;
  //Floor on an approach ramp's length — PathSolve's own default, so a junction that needs no
  //correction behaves exactly as it always did.
  var ANCHOR_MIN_DECAY_M = 14;
  function _armWeight(arm){
    //⚠ THE ROAD'S OWN EARTHWORKS, NOT THE ONES A JUNCTION GAVE IT. Measured on `arm.y` (the
    //anchored bed) this weighting DESTROYS ITSELF: one settle drags every arm to the agreed
    //height, so they all report the same depth below the natural ground, and a road benched two
    //metres deeper than its neighbour scored 6.0 against 5.9 — a width-weighted mean wearing an
    //earthworks costume. `y0` is the pre-anchor profile (PathSolve keeps it for exactly this and
    //for the ramp length), so the answer is the same on every round and a road that has already
    //moved a mountain keeps its say. Falls back to the anchored bed for a shipped junction record
    //whose packed solve carries no y0 — a build re-agrees nothing, so the weight is never read.
    var bed = (arm.y0 != null) ? arm.y0 : arm.y;
    var depth = (arm.ground != null) ? Math.abs(bed - arm.ground) : 0;
    var k = depth / DEPTH_REF_M;
    return (arm.halfW > 0 ? arm.halfW : 1) * (1 + k * k);
  }

  //What an arm PROPOSES for the junction's height: its own roadbed before any junction bent it.
  //
  //⚠⚠ NOT `arm.y`, WHICH IS THE BED THE PREVIOUS ROUND'S ANCHOR ALREADY DRAGGED TO THE AGREED
  //HEIGHT — so agreeing on the mean of those agrees with itself, for ever, whatever it was. That
  //made a junction a memory: if its first agreement was taken on wrong ground it never let go.
  //sunken-shores (2026-12-01): j657_509 held 15.92 m with every arm's own bed at 5.33-5.49 m on
  //5.33 m of ground, and j534_253 held 8.72 m over 5.13 m — the first solve of a session lands in
  //the boot window, when the tiles still show their stream-in composition (tens of metres off),
  //and every later round re-agreed on the anchored beds. Route-8 was dragged up a 108% grade to a
  //plug ten metres in the air, and each re-carve built the walls to it.
  //Proposing from y0 makes the answer a function of the roads and the ground only: it is the
  //same on every round (so it also settles in one), and a bad round is forgotten the moment the
  //ground is right. Falls back to `y` for a shipped record whose packed solve has no y0.
  function _proposalY(arm){
    return (arm.y0 != null) ? arm.y0 : arm.y;
  }

  //Steepest tilt a junction may take, as a fraction. A fit through arms that disagree wildly
  //(a lane arriving on an embankment beside a sunken trunk) would otherwise produce a plane
  //steeper than any road leaving it.
  var MAX_JUNCTION_GRADE = 0.22;
  //Ridge term for the plane fit. Two collinear arms say nothing about the cross-slope, and the
  //normal equations are singular in that direction; this pulls the unconstrained slope to zero
  //instead of to whatever the floating point rounds to.
  var PLANE_RIDGE = 1e-3;

  //THE JUNCTION IS A PLANE, NOT A LEVEL. Every arm has to arrive at one agreed SURFACE or the
  //cap is a step — but "agreed" was read as "one height", and a single height is only right for
  //a junction on the flat. A road descending at 15% through a 6 m junction had 0.9 m of descent
  //deleted: a level plateau in the middle of the hill with a ramp at each end, which is exactly
  //the jump you see where the road meets the crossing.
  //
  //So fit a plane through what the arms' own roadbeds say at the point each one is trimmed,
  //weighted by width (a lane bends to a highway, not the reverse). A road running straight
  //through on a constant grade then has its own profile lying IN that plane, and passes through
  //the junction with no discontinuity at all; a crossroads of two different grades gets the
  //least-squares compromise, which is what a graded intersection is.
  function _fitPlane(arms, byId, cx, cz, fallbackY){
    var PS = ALand.runtime.terrain.PathSolve;
    var pts = [], i;
    for(i = 0; i < arms.length; i++){
      var arm = arms[i], rt = byId[arm.pathId];
      if(!rt || !rt.solve) continue;
      var reach = arm.trimM != null ? arm.trimM : 0;
      var at = Math.max(0, Math.min(rt.solve.length, arm.s + arm.sign * reach));
      var f = PS.frameAt(rt.solve, at);
      //The road's OWN profile (y0), not the bed a previous round anchored — see _proposalY.
      pts.push({ x: f.x - cx, z: f.z - cz, y: (f.y0 != null ? f.y0 : f.y), w: _armWeight(arm),
                 cap: (arm.maxGradePct != null ? arm.maxGradePct : 8) / 100 });
    }
    if(!pts.length) return { y: fallbackY, gx: 0, gz: 0 };
    //Weighted normal equations for y = a + b*x + c*z, centred on the junction.
    var Sw = 0, Sx = 0, Sz = 0, Sxx = 0, Szz = 0, Sxz = 0, Sy = 0, Sxy = 0, Szy = 0;
    for(i = 0; i < pts.length; i++){
      var P = pts[i], w = P.w > 0 ? P.w : 1;
      //(P.w is already the earthworks weight — see _armWeight.)
      Sw += w; Sx += w * P.x; Sz += w * P.z;
      Sxx += w * P.x * P.x; Szz += w * P.z * P.z; Sxz += w * P.x * P.z;
      Sy += w * P.y; Sxy += w * P.x * P.y; Szy += w * P.z * P.y;
    }
    var ridge = PLANE_RIDGE * (Sxx + Szz + 1);
    var m = [[Sw, Sx, Sz], [Sx, Sxx + ridge, Sxz], [Sz, Sxz, Szz + ridge]];
    var v = [Sy, Sxy, Szy];
    var sol = _solve3(m, v);
    if(!sol) return { y: fallbackY, gx: 0, gz: 0 };
    var gx = sol[1], gz = sol[2], a0 = sol[0];
    //⚠ A JUNCTION MAY NOT TILT STEEPER THAN THE ROADS THROUGH IT. A fixed ceiling was arbitrary
    //and, on narrow paths whose fit points are two metres from the centre, routinely hit: a
    //metre of disagreement over two metres asks for a 50% plane. Cap it at the steepest grade
    //any incident road is itself allowed, which is the only defensible answer — a junction is
    //a piece of those roads.
    var cap = 0;
    for(i = 0; i < pts.length; i++) if(pts[i].cap > cap) cap = pts[i].cap;
    if(!(cap > 0)) cap = MAX_JUNCTION_GRADE;
    cap = Math.min(cap, MAX_JUNCTION_GRADE);
    var g = Math.sqrt(gx * gx + gz * gz);
    if(g > cap){
      gx *= cap / g; gz *= cap / g;
      //⚠ AND THE CONSTANT HAS TO BE RE-DERIVED. A least-squares plane passes through the
      //weighted centroid of its data; scaling the gradient and keeping the old intercept moves
      //it off that centroid by (removed gradient x centroid offset) — metres, when the fit was
      //asking for a wild slope. The junction height then lands somewhere no road is, and every
      //arm gets dragged to it. Re-solve the intercept so the plane still passes through the
      //data's middle whatever the gradient ended up being.
      var mx = Sx / Sw, mz = Sz / Sw, my = Sy / Sw;
      a0 = my - gx * mx - gz * mz;
    }
    //⚠⚠ AND IT MAY NOT SIT ABOVE EVERY ROAD THAT MEETS IT, OR BELOW EVERY ONE.
    //
    //Dante, from a screenshot: "an average is always going to be between road a and road b, not
    //above road a and b. What is above both of those roads is land." Exactly so — and this fit is
    //not an average. The plane is least-squares through the arms' MOUTHS and then read at the
    //junction CENTRE, which is an extrapolation: `a0 = my − gx·mx − gz·mz`, so a tilted plane
    //whose fit points are off-centre (a T, a skew crossing, arms with different trims) lands the
    //centre outside the span of every point it was fitted to. On flat ground the gradient is zero
    //and it cannot happen, which is precisely why this only ever showed on a hillside.
    //Measured before this clamp: 20 of 25 junctions across a sweep of grades and crossing angles
    //agreed on a height outside their own arms' range — one with every arm at 20.69 m and the
    //junction at 20.84 m, a plug standing 15 cm proud of every road leaving it.
    //
    //Clamping the intercept shifts the plane bodily; the TILT is untouched, so a road running
    //through on a grade still carries its descent across the crossing. It is the one thing about
    //an agreed height that needs no argument: it has to be a height some road could be at.
    //⚠ BOUNDED BY THE ARMS AT THE CROSSING, NOT AT THEIR MOUTHS. The fit points are sampled out
    //at each arm's trim, so on a graded road they sit (grade x trim) away from where that road
    //actually is where the roads meet — clamping to those let the centre stay above every arm and
    //changed nothing. `arm.y` is each road's own bed AT the junction, which is the height Dante
    //is comparing when he says the plug stands above both roads.
    var yLo = Infinity, yHi = -Infinity;
    for(i = 0; i < arms.length; i++){
      var ay = _proposalY(arms[i]);
      if(ay == null) continue;
      if(ay < yLo) yLo = ay;
      if(ay > yHi) yHi = ay;
    }
    if(yLo <= yHi){
      if(a0 < yLo) a0 = yLo; else if(a0 > yHi) a0 = yHi;
    }
    return { y: a0, gx: gx, gz: gz };
  }
  //Gaussian elimination with partial pivoting on a 3x3. Null when singular.
  function _solve3(m, v){
    var a = [[m[0][0], m[0][1], m[0][2], v[0]],
             [m[1][0], m[1][1], m[1][2], v[1]],
             [m[2][0], m[2][1], m[2][2], v[2]]];
    for(var c = 0; c < 3; c++){
      var piv = c;
      for(var r = c + 1; r < 3; r++) if(Math.abs(a[r][c]) > Math.abs(a[piv][c])) piv = r;
      if(Math.abs(a[piv][c]) < 1e-12) return null;
      var t = a[c]; a[c] = a[piv]; a[piv] = t;
      for(r = c + 1; r < 3; r++){
        var f = a[r][c] / a[c][c];
        for(var k = c; k < 4; k++) a[r][k] -= f * a[c][k];
      }
    }
    var out = [0, 0, 0];
    for(var i = 2; i >= 0; i--){
      var sum = a[i][3];
      for(var j = i + 1; j < 3; j++) sum -= a[i][j] * out[j];
      out[i] = sum / a[i][i];
    }
    return out;
  }
  //The fitted plane at a world point. Falls back to the flat height for a record shipped
  //before junctions were graded.
  function _planeY(jn, x, z){
    if(!jn) return 0;
    return jn.y + (jn.gradeX || 0) * (x - jn.x) + (jn.gradeZ || 0) * (z - jn.z);
  }

  //How far past an arm's half-width its mouth's influence fades out.
  var MOUTH_FADE_M = 1.0;

  //THE JUNCTION SURFACE — the plane in the middle, WARPED back to each road's own cross-section
  //as it reaches that road's mouth.
  //
  //Why the plane alone is not enough: a ribbon in this engine has no cross-slope. _buildStrip
  //lays every row flat at its centreline height and rasterizeCarve shapes the ground under a
  //road the same way, so a road is a flat band by construction. A tilted junction plane
  //generally has some slope ACROSS a given arm, and where it meets that arm's mouth the two
  //disagree by (cross-slope x half-width) — a step of ~20 cm at every mouth on a crossroads of
  //two graded roads, and the cap's corners buried by exactly that.
  //
  //So the surface is the plane blended into each arm's own flat cross-section. At an arm's
  //mouth the blend is entirely that arm's — flat across, at the height its ribbon's last row
  //sits at, so cap and ribbon meet on the same vertices. At the centre it is entirely the
  //plane, which is what lets a road on a grade run through without a plateau. Between them it
  //is a smooth warp, which is what a graded junction actually is.
  function _surfaceY(jn, x, z){
    if(!jn) return 0;
    var base = _planeY(jn, x, z);
    var arms = jn.arms;
    if(!arms || !arms.length) return base;
    var dx = x - jn.x, dz = z - jn.z;
    var acc = 0, wsum = 0;
    for(var i = 0; i < arms.length; i++){
      var a = arms[i];
      if(!(a.trimM > 0) || a.yTrim == null) continue;
      //Along this arm, and across it. `right` is the tangent rotated -90 about Y, PathSolve's
      //own convention.
      var proj = dx * a.dirX + dz * a.dirZ;
      if(proj <= 0) continue;                       //behind this arm: it has no say here
      var lat = Math.abs(dx * a.dirZ - dz * a.dirX);
      var fade = a.halfW + MOUTH_FADE_M;
      if(lat >= fade) continue;
      var tAlong = proj / a.trimM;
      if(tAlong > 1) tAlong = 1;
      var wA = tAlong * tAlong * (3 - 2 * tAlong);
      var wL = lat <= a.halfW ? 1 : (function(){
        var u = 1 - (lat - a.halfW) / MOUTH_FADE_M;
        return u * u * (3 - 2 * u);
      })();
      var w = wA * wL;
      if(w <= 0) continue;
      //This arm's own surface here: flat across, and running at its own grade along. Two
      //points define it — the junction centre and its mouth — which is all a shipped record
      //needs to carry and all a near-straight approach requires.
      var h = jn.y + (a.yTrim - jn.y) * (proj / a.trimM);
      acc += w * h; wsum += w;
    }
    if(wsum <= 0) return base;
    var U = wsum > 1 ? 1 : wsum;
    return base * (1 - U) + (acc / wsum) * U;
  }

  //⚠ THE MOUTH'S OWN COLUMNS — ONE identity, not two copies of it. The cap's mouth has to carry
  //exactly the columns the ribbon's edge row carries, or the two meet on their corners only:
  //seven vertices on the ribbon against two on the cap, with a straight chord between them and a
  //warped surface underneath for the terrain to poke through.
  //
  //This used to be a local constant, `[-1, -0.5, 0, 0.5, 1]`, pinned against _crossSection by a
  //test. It held for a RECESSED road and was quietly wrong for a raised one, whose profile also
  //carries two KERB columns at ±(half+k) dropped by the full surface offset. So ask the profile
  //instead of restating it: there is one _crossSection and both ends read it.
  //
  //`lift` is passed as 0 because the cap applies its own; all this wants is the lateral offsets
  //and how far each hangs below the road top. The buried SKIRT columns (the outermost pair, at
  //±(half+0.4)) are excluded — the cap hangs its own skirt off its rim, and including the
  //ribbon's would put two buried lips in the same place fighting for the same pixels.
  function _mouthColumns(RMB, sv, arm){
    var half = arm.halfW > 0 ? arm.halfW : 1;
    var xs = (RMB && RMB.crossSectionForTest)
           ? RMB.crossSectionForTest(sv, { widthM: half * 2, sinkM: 0 }, 0) : null;
    if(!xs || !xs.lat || xs.lat.length < 3){
      //No mesh builder loaded (a partial runtime, or a Node caller driving the junction module
      //alone): the historical five road-top columns, which is what a recessed road has.
      return [{ lat: -half, drop: 0 }, { lat: -half / 2, drop: 0 }, { lat: 0, drop: 0 },
              { lat: half / 2, drop: 0 }, { lat: half, drop: 0 }];
    }
    var out = [];
    for(var i = 1; i < xs.lat.length - 1; i++) out.push({ lat: xs.lat[i], drop: xs.drop[i] });
    return out;
  }

  //Does this ring cross itself? O(n²) over a boundary of tens of points, which is nothing, and it
  //is the condition the triangulator actually requires — far weaker than the bearing-monotone
  //one the old radial cap needed, and that difference is what lets every boundary vertex survive.
  function _segHit(ax, az, bx, bz, cx2, cz2, dx2, dz2){
    function side(px, pz, qx, qz, rx, rz){
      var v = (qx - px) * (rz - pz) - (qz - pz) * (rx - px);
      return v > 1e-12 ? 1 : (v < -1e-12 ? -1 : 0);
    }
    var d1 = side(ax, az, bx, bz, cx2, cz2), d2 = side(ax, az, bx, bz, dx2, dz2);
    var d3 = side(cx2, cz2, dx2, dz2, ax, az), d4 = side(cx2, cz2, dx2, dz2, bx, bz);
    return d1 * d2 < 0 && d3 * d4 < 0;
  }
  function _isSimple(ring){
    var n = ring.length;
    if(n < 4) return true;
    for(var i = 0; i < n; i++){
      var i2 = (i + 1) % n;
      for(var j = i + 1; j < n; j++){
        var j2 = (j + 1) % n;
        if(j === i || j2 === i || i2 === j) continue;      //shares an endpoint
        if(_segHit(ring[i].x, ring[i].z, ring[i2].x, ring[i2].z,
                   ring[j].x, ring[j].z, ring[j2].x, ring[j2].z)) return false;
      }
    }
    return true;
  }
  //Boundary points nearer than this to their neighbour are the same point as far as a mesh is
  //concerned, and keeping both only buys a sliver.
  var MIN_EDGE_M = 0.12;

  //Angular difference b - a as a CCW sweep in [0, 2pi).
  function _wrap2pi(d){
    while(d < 0) d += 2 * Math.PI;
    while(d >= 2 * Math.PI) d -= 2 * Math.PI;
    return d;
  }
  function _rad(p, cx, cz){ return _dist(p.x, p.z, cx, cz); }
  function _dist(x, z, cx, cz){ return Math.sqrt((x - cx) * (x - cx) + (z - cz) * (z - cz)); }

  function _aabb(sv, pad){
    var x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for(var i = 0; i < sv.n; i++){
      if(sv.x[i] < x0) x0 = sv.x[i]; if(sv.x[i] > x1) x1 = sv.x[i];
      if(sv.z[i] < z0) z0 = sv.z[i]; if(sv.z[i] > z1) z1 = sv.z[i];
    }
    return { x0: x0 - pad, x1: x1 + pad, z0: z0 - pad, z1: z1 + pad };
  }
  function _aabbHit(a, b){ return !(a.x1 < b.x0 || b.x1 < a.x0 || a.z1 < b.z0 || b.z1 < a.z0); }

  var PathJunction = {

    CLUSTER_M: CLUSTER_M,

    //Resolve every junction in a set of routes.
    //  routes = [{ pathId, solve, params, points, joins, layerId }]
    //→ [{ id, x, z, y, radiusM, footprintM, featherM, paintBlendM, materialId, dominantHalfW,
    //     arms: [{ pathId, s, sign, dirX, dirZ, halfW, y, shoulderM, blendM, materialId }] }]
    //
    //TWO RADII, AND THEY ARE NOT INTERCHANGEABLE. `radiusM` is where the ARMS are trimmed —
    //how far back along each road its ribbon stops, and so where the cap's mouths are.
    //`footprintM` is the ground the junction OWNS: the carve levels it, mask() takes it back
    //from every arm, paintSampler paints it, the navmesh patches it and the cap covers it. It
    //is always the larger of the two, because a trimmed cross-section's corners stand half a
    //road-width off the centerline.
    //
    //`sign` is which way the arm leaves: +1 runs toward increasing arc length, −1 back
    //toward 0. A branch's trunk yields one of each at the same s, which is what makes a road
    //passing through a junction two arms rather than one.
    build: function(routes, opts){
      var PS = ALand.runtime.terrain.PathSolve;
      opts = opts || {};
      if(!PS || !routes || !routes.length) return [];
      var byId = {}, i, r;
      for(i = 0; i < routes.length; i++) if(routes[i] && routes[i].pathId) byId[routes[i].pathId] = routes[i];

      //── 1: every join record becomes a (place, arm, arm…) proposal ──
      var raw = [];
      for(i = 0; i < routes.length; i++){
        r = routes[i];
        if(!r || !r.solve || !r.joins) continue;
        //A loop has no free ends and records no joins; skip defensively.
        if(r.solve.closed) continue;
        for(var j = 0; j < r.joins.length; j++){
          var jn = r.joins[j];
          var other = byId[jn.toPath];
          if(!other || !other.solve) continue;
          var sA = _sAtNode(r, jn.node);
          if(sA == null) continue;
          var sB = (jn.atS != null) ? Math.max(0, Math.min(other.solve.length, jn.atS))
                                    : _sAtNode(other, jn.toNode || 0);
          if(sB == null) continue;
          var fA = PS.frameAt(r.solve, sA);
          raw.push({ x: fA.x, z: fA.z,
                     a: { rt: r, s: sA }, b: { rt: other, s: sB } });
        }
      }
      //── 1b: proposals the AUTHOR did not click for ──
      //
      //A `joins` record is only written when a click lands inside the snap radius. That makes
      //the whole junction system depend on aim: overshoot the road you meant to meet, or stop a
      //stride short of it, and the two roads are — as far as anything downstream can tell —
      //unrelated lines that happen to be near each other. No junction, no shared height, no
      //cap; just two ribbons crossing at whatever heights they each solved for alone.
      //
      //Roads that cross, cross. So the geometry is asked directly, and a click is treated as a
      //hint rather than the only evidence. Two ways a pair of routes can meet:
      //  • their centerlines INTERSECT — the overshoot case, and every X crossing;
      //  • one route's END lies within the two roads' half-widths (plus a stride of grace) of
      //    the other's centerline — the "stopped just short" and end-to-end cases.
      var boxes = [];
      for(i = 0; i < routes.length; i++){
        boxes.push(routes[i] && routes[i].solve ? _aabb(routes[i].solve, 40) : null);
      }
      for(i = 0; i < routes.length; i++){
        var ra = routes[i];
        if(!ra || !ra.solve || ra.solve.n < 2) continue;
        for(var k = i; k < routes.length; k++){
          var rb = routes[k];
          if(!rb || !rb.solve || rb.solve.n < 2) continue;
          if(!boxes[i] || !boxes[k] || !_aabbHit(boxes[i], boxes[k])) continue;
          //THE LAYER IS THE INTENT. Two roads that cross usually mean a junction, but not
          //always — sometimes one is meant to pass OVER the other, and no amount of geometry
          //can tell those apart. Rather than guess, the author's own filing says which:
          //routes on the SAME paths layer are a road network and get joined; routes on
          //DIFFERENT layers are separate pieces of infrastructure and are left alone. Put the
          //overpass on its own layer and it stops being levelled into what it crosses.
          //
          //An EXPLICIT join still wins wherever it was recorded (those are read in pass 1,
          //above, and are not filtered here) — deliberately clicking one road onto another
          //says what you meant more loudly than which layer it happens to live on.
          if(ra.layerId != null && rb.layerId != null && ra.layerId !== rb.layerId) continue;
          var selfPair = (i === k);
          var sa = ra.solve, sb = rb.solve;
          //Centerline crossings.
          for(var p = 0; p < sa.n - 1; p++){
            //Segment bounds once per outer step, so the inner loop rejects on four compares
            //instead of running the full intersection test. This pass is O(nA·nB) per pair of
            //routes and only reruns when a route actually changes, but a world of long roads
            //is a lot of segment pairs and almost none of them are anywhere near each other.
            var ax0 = sa.x[p] < sa.x[p + 1] ? sa.x[p] : sa.x[p + 1];
            var ax1 = sa.x[p] < sa.x[p + 1] ? sa.x[p + 1] : sa.x[p];
            var az0 = sa.z[p] < sa.z[p + 1] ? sa.z[p] : sa.z[p + 1];
            var az1 = sa.z[p] < sa.z[p + 1] ? sa.z[p + 1] : sa.z[p];
            for(var q = (selfPair ? p + 2 : 0); q < sb.n - 1; q++){
              if(sb.x[q] < ax0 && sb.x[q + 1] < ax0) continue;
              if(sb.x[q] > ax1 && sb.x[q + 1] > ax1) continue;
              if(sb.z[q] < az0 && sb.z[q + 1] < az0) continue;
              if(sb.z[q] > az1 && sb.z[q + 1] > az1) continue;
              var hit = _segCross(sa.x[p], sa.z[p], sa.x[p + 1], sa.z[p + 1],
                                  sb.x[q], sb.z[q], sb.x[q + 1], sb.z[q + 1]);
              if(!hit) continue;
              var sA = sa.s[p] + (sa.s[p + 1] - sa.s[p]) * hit.t;
              var sB = sb.s[q] + (sb.s[q + 1] - sb.s[q]) * hit.u;
              //A route crossing itself is a real shape (a figure-of-eight), but only when the
              //two passes are far apart along its own length.
              //
              //⚠⚠ ARC LENGTH ON A LOOP IS CYCLIC, AND READING IT LINEARLY INVENTS A JUNCTION AT
              //THE SEAM OF EVERY CLOSED ROUTE. s = 0 and s = length are the SAME PLACE; a plain
              //|sA − sB| calls them the whole perimeter apart, sails past this guard, and the
              //road's own start point is declared a crossing of the road with itself. Measured
              //in Dante's world: a 2549 m ring reported a fifth junction at (2126.4, 2368.0)
              //where its two "passes" were 0.04 m apart in space and 2.8° apart in bearing — the
              //fingerprint being **2 arms, 184° apart**, i.e. one road going straight on, where a
              //real crossing gives 4 and a T gives 3. It cut a disc, laid a cap and painted a
              //plug in the middle of an untroubled stretch of road. Dante counted the junctions
              //in his world and got four.
              var sepS = Math.abs(sA - sB);
              if(selfPair && sa.closed) sepS = Math.min(sepS, sa.length - sepS);
              if(selfPair && sepS < SELF_MIN_SEP_M) continue;
              //The crossing point, taken along A (t is A's parameter; B's u gives the same
              //place, which is what makes it a crossing).
              var fx = sa.x[p] + (sa.x[p + 1] - sa.x[p]) * hit.t;
              var fz = sa.z[p] + (sa.z[p + 1] - sa.z[p]) * hit.t;
              raw.push({ x: fx, z: fz, a: { rt: ra, s: sA }, b: { rt: rb, s: sB } });
            }
          }
          if(selfPair) continue;
          //Endpoint proximity, both ways.
          var reach = _widthOf(ra) / 2 + _widthOf(rb) / 2 + GRACE_M;
          _endNear(ra, rb, reach);
          _endNear(rb, ra, reach);
        }
      }

      function _endNear(rEnd, rOther, reach){
        if(rEnd.solve.closed) return;                     //a loop has no ends to offer
        var ends = [0, rEnd.solve.length];
        for(var e = 0; e < ends.length; e++){
          var f = PS.frameAt(rEnd.solve, ends[e]);
          var near = _nearestOn(rOther.solve, f.x, f.z);
          if(near.d > reach) continue;
          //⚠ THE JUNCTION SITS ON THE ROAD BEING JOINED, not on the dangling end of the road
          //doing the joining. Those differ by however far you stopped short (or overshot), and
          //placing it at the loose end put the centre OUTSIDE the other road's corridor — so
          //the two roads shared no ground at the centre, the region came back empty, and the
          //junction fell back to a plain disc. This is the "bend it so the lines intercept"
          //half: the meeting point is on the through road's centreline, and the joining road's
          //corridor is carried on to reach it (see the stub in _legsFor).
          var g = PS.frameAt(rOther.solve, near.s);
          raw.push({ x: g.x, z: g.z, a: { rt: rEnd, s: ends[e] }, b: { rt: rOther, s: near.s } });
        }
      }

      //Nothing clicked AND nothing geometric: these routes genuinely do not meet.
      //(This guard has to sit AFTER the pass above, not before it — the whole point of
      //detecting crossings is to catch the case where no join was ever recorded.)
      if(!raw.length) return [];

      //── 2: cluster proposals that resolve to the same place ──
      //A crossroads is drawn as two separate joins; without this it would resolve as two
      //junctions a metre apart, each trimming the other's arms and neither owning the ground.
      var clusters = [];
      for(i = 0; i < raw.length; i++){
        var p = raw[i], hit = null;
        for(var c = 0; c < clusters.length; c++){
          var dx = clusters[c].x - p.x, dz = clusters[c].z - p.z;
          if(dx * dx + dz * dz <= CLUSTER_M * CLUSTER_M){ hit = clusters[c]; break; }
        }
        if(!hit){ hit = { x: p.x, z: p.z, n: 0, members: [] }; clusters.push(hit); }
        //Running mean keeps the centre honest as more joins land on it.
        hit.n++;
        hit.x += (p.x - hit.x) / hit.n;
        hit.z += (p.z - hit.z) / hit.n;
        hit.members.push(p);
      }

      //── 3: each cluster becomes a junction with its arms ──
      var out = [];
      for(c = 0; c < clusters.length; c++){
        var cl = clusters[c];
        var arms = [], seen = {};
        for(i = 0; i < cl.members.length; i++){
          var m = cl.members[i];
          _addArms(arms, seen, m.a.rt, m.a.s);
          _addArms(arms, seen, m.b.rt, m.b.s);
        }
        if(arms.length < 2) continue;         //one road touching nothing is not a junction

        //Bearings first — the radius depends on the ANGLES between the arms, not just on how
        //wide they are.
        for(i = 0; i < arms.length; i++) arms[i].bearing = Math.atan2(arms[i].dirZ, arms[i].dirX);
        arms.sort(function(p1, p2){ return p1.bearing - p2.bearing; });

        var maxHalf = 0;
        for(i = 0; i < arms.length; i++) maxHalf = Math.max(maxHalf, arms[i].halfW);

        //── THE FOOTPRINT IS A SHAPE, NOT A RADIUS ──
        //
        //It used to be a circle, and its radius had to be the MITER length (halfW/tan(θ/2)) so
        //that two roads meeting at a shallow angle were trimmed back far enough to stop
        //overlapping. That number is right about how far the junction reaches ALONG the merge
        //and catastrophically wrong in every other direction: a 6 m road merging at 17° got an
        //18 m radius, so the junction flattened and paved 1052 m² of hillside to cover the
        //77 m² the two roads actually share — and a circle that big reaches out and swallows
        //unrelated roads that happen to pass nearby.
        //
        //So ask the geometry instead. The junction is the ground covered by TWO OR MORE legs
        //(one leg per pass of a road through here), found by marching outward from the centre
        //along each bearing until the shared ground runs out. A crossroads comes back as a
        //square, a T as a rectangle, a shallow merge as the long thin lens it actually is.
        //
        //The reach cap survives, but as what it always should have been: a bound on how far
        //the junction may run ALONG a road, not on a radius in all directions.
        var margin = (opts.marginM != null ? opts.marginM : RADIUS_MARGIN_M);
        var reachCap = maxHalf * REACH_CAP;
        var legs = _legsFor(arms, byId, cl.x, cl.z, reachCap);
        var boundary = null;
        if(legs.length >= 2 && _shared(legs, cl.x, cl.z, null)){
          boundary = _boundary(legs, cl.x, cl.z, arms, reachCap, null);
        }
        //FALLBACK. Legs that share no ground at all (two roads that resolve to a junction but
        //whose corridors never actually meet) get the old modest disc — never the miter one,
        //which is the shape this replaced. Something small and round beats nothing.
        var radius = maxHalf + margin;
        var footprint = radius;
        var minR = Infinity;
        if(boundary){
          footprint = 0;
          for(i = 0; i < boundary.length; i++){
            if(boundary[i].r > footprint) footprint = boundary[i].r;
            if(boundary[i].r < minR) minR = boundary[i].r;
          }
          //Degenerate sweep (everything collapsed to nothing) — fall back rather than ship a
          //cap with no area.
          if(!(footprint > 0.5)){ boundary = null; footprint = radius; }
          else radius = minR;             //the disc INSCRIBED in the region, for cheap tests
        }

        //PER-ARM TRIM: how far the region reaches along THIS arm, which is where that arm's
        //ribbon stops and where its mouth corners are cut. One number per arm, not one for the
        //junction — a shallow merge reaches ten metres one way and three the other, and that
        //asymmetry is the whole reason a shape beats a radius.
        for(i = 0; i < arms.length; i++){
          var ab = Math.atan2(arms[i].dirZ, arms[i].dirX);
          //Clamped to the reach cap: the boundary carries a hair of slack for the mesh's sake
          //(see REGION_SLACK_M), and the cap on how far a junction may run along a road is a
          //hard guard, not a target to overshoot by a slack.
          arms[i].trimM = Math.min(reachCap, boundary ? _radiusAt(boundary, ab) : radius);
          var tsv0 = byId[arms[i].pathId] && byId[arms[i].pathId].solve;
          if(!tsv0){ arms[i].mouthS = arms[i].s; arms[i].yTrim = arms[i].y; continue; }
          //⚠ THE TRIM IS A DISTANCE FROM THE CENTRE, BUT `s` IS AN ARC POSITION ON THE ROUTE, and
          //those two only share an origin when the centre lies on that route. For a road that
          //stops SHORT of the one it meets, the junction sits on the through road and this
          //arm's `s` is its own far-away endpoint — so `s + sign·trim` put the mouth trim metres
          //further out than the trim asked for, and the region grew a long spike down that road
          //(8.7 m where everything else was 3.2 m). A boundary with a spike like that stitches
          //into folded triangles however carefully the rings are built.
          //
          //Measure the offset along the arm and take it off. Clamped to the route, so a road
          //that ends before the trim simply ends there — and the cap bridges the gap, which is
          //the whole point of carrying its corridor on to the centre in the first place.
          var mf = PS.frameAt(tsv0, arms[i].s);
          var mOff = (mf.x - cl.x) * arms[i].dirX + (mf.z - cl.z) * arms[i].dirZ;
          arms[i].mouthS = Math.max(0, Math.min(tsv0.length,
                                    arms[i].s + arms[i].sign * (arms[i].trimM - mOff)));
          //And what this arm's own roadbed says AT that trim — the height its ribbon's last row
          //sits at, which is the height the junction surface has to arrive at to meet it. Rides
          //on the record so a build reconstructs the same surface without the solves.
          arms[i].yTrim = PS.frameAt(tsv0, arms[i].mouthS).y;
        }

        //── SWEEP TWICE ──
        //The first sweep answered "where do these roads stop sharing ground", which is what
        //sets each arm's trim. But the CAP is not that region: it is that region plus each
        //arm's own cross-section out to its trim, because a mouth is cut square across the
        //road and its corners stand half a road-width off the centreline the trim was measured
        //along. Sweeping again with the mouths included gives the shape the cap actually
        //covers — and it is the carve, the paint and the navmesh that must match the CAP, or
        //we are back to a mesh standing on ground nobody levelled.
        if(boundary){
          var mouths = _mouthsFor(arms, byId);
          boundary = _boundary(legs, cl.x, cl.z, arms, reachCap * 1.5, mouths);
          footprint = 0; minR = Infinity;
          for(i = 0; i < boundary.length; i++){
            if(boundary[i].r > footprint) footprint = boundary[i].r;
            if(boundary[i].r < minR) minR = boundary[i].r;
          }
          radius = minR;
        }
        //HEIGHT AGREEMENT. Every arm must arrive on one SURFACE or the cap is a step — and
        //that surface is a plane, not a level (see _fitPlane). The constant term of a centred
        //weighted fit is the width-weighted mean, so the height every route is anchored to at
        //the centre is exactly what it was before; what is new is that the surface tilts with
        //the roads instead of levelling them.
        var wsum = 0, ysum = 0;
        for(i = 0; i < arms.length; i++){
          var w = _armWeight(arms[i]);
          ysum += _proposalY(arms[i]) * w; wsum += w;
        }
        var yJ = wsum > 0 ? ysum / wsum : 0;
        var plane = _fitPlane(arms, byId, cl.x, cl.z, yJ);
        yJ = plane.y;

        //THE APPROACH RAMP. An arm that has to move to reach the agreed height needs room to do
        //it in — and how much room is a function of how far it has to move, which a fixed decay
        //cannot know. Dropping eleven metres over PathSolve's default fourteen is a 118% grade:
        //not a road diving to meet another road, but a funnel in the terrain, with the carve
        //dutifully following it down. A smoothstep ramp's steepest point is 1.5·err/decay, so
        //invert that against the road's own grade limit and give it that much length.
        //
        //Clamped to the route's own length: a road too short to make the descent cannot make
        //it, and junctionReport says so rather than this silently pretending otherwise.
        //⚠ FOR THE REPORT ONLY — never published as an anchor's decayM (see anchorsFor).
        //Mirrors PathSolve's own rule so junctionReport can say how steep an arm's approach is,
        //but it is an ESTIMATE: this sees the anchored roadbed, PathSolve sees the raw one.
        for(i = 0; i < arms.length; i++){
          var aErr = Math.abs(yJ - arms[i].y);
          var aGrade = Math.max(0.02, (arms[i].maxGradePct != null ? arms[i].maxGradePct : 8) / 100);
          var aNeed = 1.5 * aErr / aGrade;
          arms[i].anchorDecayM = Math.max(ANCHOR_MIN_DECAY_M,
                                          Math.min(aNeed, arms[i].routeLenM || aNeed));
        }

        //⚠ THE ID IS DERIVED FROM THE PLACE, NOT FROM THE LOOP COUNTER. It used to be 'j' +
        //cluster index, which depends on the order routes are visited — so drawing a new road,
        //or the layer fold coming back in a different order, silently renamed every junction.
        //Downstream that is not cosmetic: each junction's terrain carve is filed as a bake op
        //keyed 'junction:<id>' and superseded by that key, so a renamed junction's carve
        //replaced a DIFFERENT junction's. One crossing ended up dug to another's height and
        //others were never dug at all — left at original terrain height with the cap standing
        //proud of the trenched roads either side.
        //
        //Metre-rounded position is stable and unique: two junctions cannot be closer than
        //CLUSTER_M (3.5 m) or they would have clustered into one.
        var id = 'j' + Math.round(cl.x) + '_' + Math.round(cl.z);

        //⚠ ONE SHAPE, SETTLED HERE, READ BY EVERYONE. The carve levels it, mask() takes it
        //back from every arm, paintSampler paints it, PathNav patches it and capOutline covers
        //it — all through _outsideBy, one function. The moment any of them has its own idea of
        //the shape we are back to the disc's problem, which was one number meaning four
        //different things.
        //
        //`radiusM` is now only the INSCRIBED disc (the region's narrowest reach) and is kept
        //for cheap rejects and for reading a junction shipped before boundaries existed;
        //`footprintM` is the circumscribed one, for AABBs. Neither is the shape.
        //THE FEATHER IS THE JUNCTION'S, NOT THE CALLER'S. mask() ramps an arm's carve 0->1
        //across this band and rasterizeCarve ramps the region 1->0 across the same one, so the
        //two sum to 1 and the ground is cut exactly once. They only sum to 1 if they are the
        //SAME NUMBER, and they were not: mask() used a hardcoded 1.5 m while the editor
        //carved the region over the widest arm's shoulder. The difference was a ring of
        //over-cut ground right where the cap meets the ribbons. Carried on the record so no
        //caller can supply half of the pair again.
        var widest = arms[0];
        for(i = 1; i < arms.length; i++) if(arms[i].halfW > widest.halfW) widest = arms[i];

        out.push({ id: id, x: cl.x, z: cl.z, y: yJ, radiusM: radius,
                   footprintM: footprint,
                   //The measured shape: [{ a: bearing, r: metres }] sorted by bearing. Small
                   //enough to ship (a few dozen numbers), and shipping it means a build draws
                   //the junction the editor drew instead of re-deriving it and disagreeing.
                   boundary: boundary,
                   //And its TILT: the junction surface is y + gradeX·dx + gradeZ·dz. Zero on
                   //the flat; on a hill it carries the roads' own grade straight through, which
                   //is the difference between a crossing and a step in the middle of a hill.
                   gradeX: Math.round(plane.gx * 1e5) / 1e5,
                   gradeZ: Math.round(plane.gz * 1e5) / 1e5,
                   featherM: (widest.shoulderM != null ? widest.shoulderM : FEATHER_M),
                   //The paint blends out over the dominant road's OWN texture feather, so the
                   //junction's edge reads like that road's edge. (Coverage is max-combined, not
                   //summed, so this one needs no complement — only to look right.)
                   paintBlendM: (widest.blendM != null ? widest.blendM : FEATHER_M),
                   //The material the CAP wears, so the paint under it agrees with the mesh
                   //over it. Same widest-arm rule RouteMeshBuilder uses to pick the surface.
                   materialId: widest.materialId || null,
                   dominantHalfW: widest.halfW,
                   arms: arms });
      }
      return out;

      function _addArms(arms, seen, rt, at){
        var sv = rt.solve, half = _widthOf(rt) / 2;
        var reach = Math.max(2, half);
        //A route that ENDS here leaves one way; one that passes THROUGH leaves both ways.
        var atEnd = at <= 1e-3, atTail = at >= sv.length - 1e-3;
        var signs = atEnd ? [1] : atTail ? [-1] : [1, -1];
        for(var q = 0; q < signs.length; q++){
          var key = rt.pathId + ':' + Math.round(at) + ':' + signs[q];
          if(seen[key]) continue;
          seen[key] = 1;
          var d = _armDir(sv, at, signs[q], reach);
          var f = ALand.runtime.terrain.PathSolve.frameAt(sv, at);
          //shoulderM/blendM/materialId ride along so the junction can match the road it joins
          //without a second lookup — and so a SHIPPED junction record still knows them, which
          //is the whole reason the arm carries halfW rather than a routes lookup too.
          arms.push({ pathId: rt.pathId, s: at, sign: signs[q],
                      dirX: d.x, dirZ: d.z, halfW: half, y: f.y,
                      //The NATURAL ground here, beside the roadbed that sits on it: the
                      //difference is how much hill this road has already moved, which is what
                      //decides whose height a junction takes (see _armWeight).
                      ground: f.ground,
                      //The bed before any junction bent it — what _armWeight must weigh.
                      y0: (f.y0 != null ? f.y0 : null),
                      maxGradePct: _paramOf(rt, 'maxGradePct'),
                      routeLenM: sv.length,
                      shoulderM: _shoulderOf(rt), blendM: _blendOf(rt),
                      materialId: _paramOf(rt, 'materialId') || null });
        }
      }
    },

    //THE JUNCTION'S OWN EARTHWORKS — the half that makes "the junction owns this ground" true
    //rather than merely a claim.
    //
    //mask() trims the region out of every arm's carve so the shared ground is not cut once
    //per road. Without this to put it back, nothing cuts it at all: the junction stays at its
    //ORIGINAL height while the roads either side bench metres down into the hill, leaving a
    //plug of untouched terrain between them with the cap mesh floating over it.
    //
    //Flat at the junction's agreed height across the FOOTPRINT (not merely out to radiusM —
    //flatten less than the cap covers and the cap's corners stand in the feather band, on
    //ground still climbing back to grade, and sink under it), then feathered back to whatever
    //the surrounding ground is. The falloff is deliberately the COMPLEMENT of mask()'s: an
    //arm's carve ramps 0→1 from footprintM to footprintM+feather, this ramps 1→0 across the
    //same band, so in the overlap the two weights sum to 1 and the ground is cut exactly once
    //— no double depth, no step, no gap. ⚠ BOTH HALVES READ `featherM` OFF THE RECORD. They
    //used to be told separately (a hardcoded 1.5 m here, the widest arm's shoulder there), and
    //where the two numbers disagreed the weights did not sum to 1 — a ring of over-cut ground
    //around every junction, exactly where the cap meets the ribbons.
    //
    //  opts = { sampleHeight(x,z)→worldY (the PRE-CARVE surface, as PathSolve.rasterizeCarve
    //           wants), surfaceOffsetM, featherM, gridSpacing }
    //→ the same { delta, w, h, originX, originZ, spanX, spanZ } shape a route carve returns,
    //  so it stores and folds through exactly the same path.
    rasterizeCarve: function(junction, opts){
      opts = opts || {};
      if(!junction || !(junction.radiusM > 0)) return null;
      //THE JUNCTION'S OWN NUMBERS FIRST. An `opts` override is still honoured (the tests use
      //it), but the default is the record's, because mask() reads the same fields — and the
      //moment those two disagree the ground is cut 1.x times instead of once.
      var feather = opts.featherM != null ? opts.featherM
                  : (junction.featherM != null ? junction.featherM : FEATHER_M);
      var extent = (junction.footprintM > 0 ? junction.footprintM : junction.radiusM) + feather;
      var pad = 2;
      var spacing = opts.gridSpacing || 1;
      var originX = junction.x - extent - pad, originZ = junction.z - extent - pad;
      var span = 2 * (extent + pad);
      var w = Math.max(2, Math.ceil(span / spacing)), h = w;
      var off = (opts.surfaceOffsetM || 0);
      var delta = new Float32Array(w * h);
      for(var py = 0; py < h; py++){
        var wz = originZ + (py + 0.5) / h * span;
        for(var px = 0; px < w; px++){
          var wx = originX + (px + 0.5) / w * span;
          //ONE SHAPE TEST, shared with mask/paint/nav: how far outside the region this is.
          var over = _outsideBy(junction, wx, wz);
          if(over > feather) continue;
          var t = 1;
          if(over > 0){
            var u = 1 - over / feather;
            t = u * u * (3 - 2 * u);
          }
          //THE TARGET TILTS. A level target deletes the road's descent across the junction and
          //puts a plateau with a ramp at each end in the middle of a hill.
          delta[py * w + px] = (_surfaceY(junction, wx, wz) + off - opts.sampleHeight(wx, wz)) * t;
        }
      }
      return { delta: delta, w: w, h: h, originX: originX, originZ: originZ,
               spanX: span, spanZ: span };
    },

    //A weight for one route's CARVE over WORLD POSITION: 1 where the route still owns its own
    //surface, 0 inside a junction's footprint, smoothstepped between. Multiplied alongside the
    //bridge mask by PathSolve.rasterizeCarve.
    //
    //⚠ NOT THE PAINT, not any more. It used to multiply the ribbon's coverage too, and that is
    //what left crossings unpainted: the disc was masked out of every arm and painted by
    //nobody. Heights must be cut exactly once, which is what the complement below is for;
    //coverage is max-combined, so it wants the union of every road that meets there plus the
    //junction's own paint (paintSampler), and needs no mask at all.
    //
    //⚠ RADIAL, not arc-length, and that distinction is the whole thing. Measured along the
    //route, "within r of the junction" is a band across the FULL WIDTH of the road — shoulders
    //and all — while the region that replaces it is a compact shape about the crossing. The
    //corners of that band, inside the road but outside the region, were then carved by nobody:
    //the arm had given them up and the junction never claimed them, so they stayed at original
    //terrain height. On a road cut several metres into a hill that leaves a plateau of
    //untouched ground sitting in the middle of the crossing, which is what it looked like.
    //
    //Measured radially, the region the arm gives up IS the region the junction takes, and the
    //two are complementary by construction rather than by coincidence.
    mask: function(pathId, junctions, opts){
      opts = opts || {};
      var mine = [];
      for(var i = 0; i < (junctions || []).length; i++){
        var jn = junctions[i];
        for(var a = 0; a < jn.arms.length; a++){
          if(jn.arms[a].pathId !== pathId) continue;
          //⚠ EACH JUNCTION'S OWN SHAPE AND FEATHER — the two halves of the complement live on
          //the record (see build()), so an arm gives up exactly the ground the junction takes
          //and ramps back over exactly the band the junction ramps out over.
          mine.push({ jn: jn,
                      f: Math.max(0.01, opts.featherM != null ? opts.featherM
                                      : (jn.featherM != null ? jn.featherM : FEATHER_M)) });
          break;                       //one region per junction, even where the route runs through
        }
      }
      if(!mine.length) return null;
      return function(x, z){
        var w = 1;
        for(var k = 0; k < mine.length; k++){
          var over = _outsideBy(mine[k].jn, x, z);
          if(over >= mine[k].f) continue;
          if(over <= 0) return 0;
          var t = over / mine[k].f;
          var v = t * t * (3 - 2 * t);
          if(v < w) w = v;
        }
        return w;
      };
    },

    //THE JUNCTION'S PAINT — coverage over world position for the ground the region owns, in
    //exactly the shape PathSolve.ribbonSampler returns (a weight fn carrying an .aabb), so it
    //drops into the fromRoutes texture fold beside the ribbons with no new plumbing.
    //
    //WHY THIS HAD TO EXIST. Every arm's ribbon coverage was multiplied by mask(), which is 0
    //inside the junction — and then nothing painted it. The junction was masked out of every
    //road that met there and claimed by none of them, so a crossing was a hole in the road
    //texture with grass showing through it. The mask was doing the carve's job (cut this
    //ground once) to the paint, which never needed it: TextureCompositor combines route
    //coverage with MAX, not a sum, so overlapping road paint is simply road.
    //
    //  junctions — already filtered to the material this layer paints (see `materialId` on the
    //              record: the widest arm's, the same road whose surface the cap wears).
    //  opts      = { blendM } — override the per-junction paint feather.
    //→ fn(x, z) → 0..1, with .aabb, or null when no junction paints this material.
    paintSampler: function(junctions, opts){
      opts = opts || {};
      var mine = [], i;
      var minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for(i = 0; i < (junctions || []).length; i++){
        var jn = junctions[i];
        if(!jn) continue;
        var r = jn.footprintM > 0 ? jn.footprintM : jn.radiusM;
        if(!(r > 0)) continue;
        var b = Math.max(0.01, opts.blendM != null ? opts.blendM
                             : (jn.paintBlendM != null ? jn.paintBlendM : FEATHER_M));
        //reach2: past r + b no bearing can paint (r is the boundary's LARGEST radius), so the
        //per-texel loop rejects there on a squared distance, before the atan2 in _outsideBy.
        mine.push({ jn: jn, b: b, reach2: (r + b) * (r + b) });
        if(jn.x - r - b < minX) minX = jn.x - r - b;
        if(jn.x + r + b > maxX) maxX = jn.x + r + b;
        if(jn.z - r - b < minZ) minZ = jn.z - r - b;
        if(jn.z + r + b > maxZ) maxZ = jn.z + r + b;
      }
      if(!mine.length) return null;
      var fn = function(x, z){
        var best = 0;
        for(var k = 0; k < mine.length; k++){
          var jdx = x - mine[k].jn.x, jdz = z - mine[k].jn.z;
          if(jdx * jdx + jdz * jdz >= mine[k].reach2) continue;
          var over = _outsideBy(mine[k].jn, x, z);
          if(over >= mine[k].b) continue;
          if(over <= 0) return 1;
          var t = 1 - over / mine[k].b;
          var v = t * t * (3 - 2 * t);
          if(v > best) best = v;
        }
        return best;
      };
      fn.aabb = { minX: minX, maxX: maxX, minZ: minZ, maxZ: maxZ };
      return fn;
    },

    //The junction's surface at a world point — its agreed plane, not a level. Exported so the
    //navmesh, a build's cap reconstruction and the reports all read the same surface the carve
    //wrote, rather than each assuming the junction is flat.
    heightAt: function(junction, x, z){ return _surfaceY(junction, x, z); },

    //Is this world point inside the junction? The one shape test, exported so the navmesh (and
    //anything else) asks the same question the carve, the mask and the paint ask rather than
    //approximating it with a circle.
    contains: function(junction, x, z){
      return !!junction && _outsideBy(junction, x, z) <= 0;
    },

    //How far outside the junction a point lies, in metres (<=0 inside). Exported for reports
    //and tests — it is the quantity every consumer's falloff is built on.
    outsideBy: function(junction, x, z){
      return junction ? _outsideBy(junction, x, z) : Infinity;
    },

    //The height anchors one route must honour: [{ s, y }], one per junction it touches.
    //
    //This is the half that makes a junction a junction rather than an average. build() works
    //out the height every arm should arrive at; without feeding that BACK into each route's
    //solve, the arms keep their own heights, the cap spans between them, and a trunk benched
    //into a hillside meeting a branch at grade shows a metres-deep step with a lid over it.
    //PathSolve.solve applies these last, after the earthworks budgets, because a junction the
    //budget could veto would not be a junction.
    anchorsFor: function(pathId, junctions){
      var out = [];
      for(var i = 0; i < (junctions || []).length; i++){
        var jn = junctions[i];
        //One anchor per junction per route, even where the route passes THROUGH and so
        //contributes two arms — they share an arc position, and anchoring it twice would just
        //apply the same correction twice.
        var seen = false;
        for(var a = 0; a < jn.arms.length; a++){
          if(jn.arms[a].pathId !== pathId || seen) continue;
          seen = true;
          //⚠ NO decayM. How far the route ramps to reach this height is derived inside
          //PathSolve, from ITS OWN pre-anchor profile. Sending one from here is what broke the
          //settle loop: a junction only ever sees roadbeds that are already anchored, so its
          //idea of the error collapses to nothing after the first round, the ramp collapses
          //with it, the profile changes, the junction height moves — and it walks a little
          //further every pass instead of settling. PathSolve's `have` is the un-anchored
          //profile, identical on every round, so the ramp it derives is stable.
          out.push({ s: jn.arms[a].s, y: jn.y });
        }
      }
      return out;
    },

    //Where one route is SWALLOWED by a junction, as arc-length intervals { s0, s1 } in its own
    //length. The strip has to STOP there: the junction lays a cap over that ground, and a
    //ribbon that keeps running underneath it is the old two-roads-overlapping problem with a
    //lid on top — two coplanar surfaces carrying the same polygonOffset, z-fighting, with each
    //skirt slicing through the other road.
    //
    //⚠ INTERVALS, NOT A RADIUS, and asymmetric on purpose. A road running through a junction
    //leaves by two arms, and the region reaches a DIFFERENT distance along each of them — that
    //is the entire point of a shape rather than a circle. A shallow merge trims 10 m one way
    //and 3 m the other; one radius for both would either leave a ribbon lying under the cap or
    //cut a gap out of the road beyond it.
    trims: function(pathId, junctions){
      var out = [];
      for(var i = 0; i < (junctions || []).length; i++){
        var jn = junctions[i];
        var sv = null, lo = null, hi = null;
        for(var a = 0; a < jn.arms.length; a++){
          var arm = jn.arms[a];
          if(arm.pathId !== pathId) continue;
          var end = (arm.mouthS != null) ? arm.mouthS
                  : arm.s + arm.sign * (arm.trimM != null ? arm.trimM
                                        : (jn.footprintM > 0 ? jn.footprintM : jn.radiusM));
          if(arm.sign > 0) hi = (hi == null ? end : Math.max(hi, end));
          else lo = (lo == null ? end : Math.min(lo, end));
          if(sv == null) sv = arm.s;
        }
        if(sv == null) continue;
        //An arm the route does not contribute (it ENDS here) leaves that side at the junction
        //position itself — there is no ribbon that way to trim.
        out.push({ s0: (lo != null ? lo : sv), s1: (hi != null ? hi : sv) });
      }
      return out;
    },

    //The cap's boundary polygon, in bearing order about the junction centre.
    //
    //Each arm is trimmed at its own reach, and its cross-section there becomes part of the
    //boundary. Those points are the ribbons' OWN vertices, so where the cap meets a road it is
    //watertight — no alpha to feather and no coplanar overlap to z-fight (which is what two
    //ribbons crossing did, both carrying the same polygonOffset).
    //
    //⚠ THE MOUTH IS THE WHOLE CROSS-SECTION, READ FROM THE RIBBON'S OWN PROFILE. It used to be a
    //local copy of the column fractions (`MOUTH_FRACS = [-1,-0.5,0,0.5,1]`), pinned against
    //_crossSection by a test — which held for a RECESSED road and quietly failed for a raised
    //one, whose profile also carries two kerb columns at ±(half+k) dropped by the full offset.
    //The cap had no such columns, so a kerbed road's mouth met the cap on five vertices out of
    //seven with an open notch at each corner. Asking _crossSection directly cannot drift: there
    //is one profile and both ends read it.
    //
    //BETWEEN the arms the boundary is a FILLET, not a chord and not a circular arc. A chord from
    //one road's corner to the next passes far inside the flattened region, so the ground the
    //junction levelled (and now paints) has no road over it — bare earth in the middle of the
    //crossing. The fillet is a quadratic Bézier whose control point is chosen so the curve passes
    //exactly through the MEASURED region boundary at the gap's mid-bearing: for a quadratic,
    //B(0.5) = (a + 2c + b)/4, so c = 2P − (a+b)/2 puts B(0.5) on P with no knob to tune. (The
    //shape is the idea from Unity-SplineRoadUtils' intersection builder; sourcing P from the
    //measured region rather than from a per-corner slider is ours, because a-land already knows
    //where the shared ground actually reaches.)
    //
    //Sampled by ARC LENGTH at the mouth's own column spacing, so every boundary edge is about
    //the same length. Uneven edges are what made a cap of slivers: a 3 m gap edge beside a 2 cm
    //one is 53:1 however well the interior is triangulated.
    //
    //Each point carries `edgeOpen`: whether the edge from it to the NEXT point faces bare terrain
    //(and so wants a buried skirt) or is a road's mouth (and must stay open, or the cap walls off
    //the very road it exists to serve). Derived here, where the arms are known, rather than
    //re-inferred from vertex keys downstream — a merged corner belongs to two arms at once and no
    //key can say that.
    //
    //→ [{ x, z, cx, cz, y, dropM, pathId, armKey, s, edgeOpen }] or null when degenerate.
    capOutline: function(junction, solves){
      var PS = ALand.runtime.terrain.PathSolve;
      var RMB = ALand.runtime && ALand.runtime.RouteMeshBuilder;
      if(!junction || !junction.arms || junction.arms.length < 2) return null;
      var cx = junction.x, cz = junction.z;
      var i;
      var bnd = (junction.boundary && junction.boundary.length) ? junction.boundary : null;
      var fallbackR = junction.footprintM > 0 ? junction.footprintM : junction.radiusM;
      var radAt = function(ang){ return bnd ? _radiusAt(bnd, ang) : fallbackR; };

      //── each arm's mouth: the ribbon's own cross-section there, ordered by bearing ──
      var mouths = [], spacing = Infinity;
      for(i = 0; i < junction.arms.length; i++){
        var arm = junction.arms[i];
        var sv = solves[arm.pathId];
        if(!sv) continue;
        //Where this arm's ribbon stops: as far along it as the region reaches, away from the
        //junction. Per-arm, so a merge's two sides are trimmed by their own overlap — and
        //resolved to an arc position in build(), where the centre's offset along this arm is
        //known (`s` and the trim only share an origin when the centre is on this route, which a
        //road that stopped short is not).
        var at = (arm.mouthS != null) ? arm.mouthS
               : Math.max(0, Math.min(sv.length, arm.s + arm.sign * (arm.trimM != null ? arm.trimM : fallbackR)));
        var f = PS.frameAt(sv, at);
        //THE RIBBON'S PROFILE, not a copy of it. `lift` is 0 here on purpose: the cap applies its
        //own lift, and all this needs from the profile is the lateral columns and which of them
        //stand on the road top (drop 0) versus hang down a kerb face.
        var cols = _mouthColumns(RMB, sv, arm);
        //`armKey` identifies the ARM, not the route. A road passing THROUGH a junction has two
        //arms with the same pathId leaving in opposite directions, and the gap between them is an
        //open side of the cap like any other.
        var key = arm.pathId + '#' + arm.sign;
        var run = [], ci;
        for(ci = 0; ci < cols.length; ci++){
          var sx = f.x + f.rightX * cols[ci].lat, sz = f.z + f.rightZ * cols[ci].lat;
          run.push({ x: sx, z: sz, cx: f.x, cz: f.z, pathId: arm.pathId, armKey: key,
                     s: at, y: f.y, dropM: cols[ci].drop,
                     bearing: Math.atan2(sz - cz, sx - cx) });
        }
        if(run.length < 2) continue;
        //The rim's own vertex spacing, which is what the gap fills and the interior lattice both
        //match so that no edge is an order of magnitude off its neighbour.
        var sp = arm.halfW / 2;
        if(sp > 0.1 && sp < spacing) spacing = sp;
        var p0 = run[0], p1 = run[run.length - 1];
        var mb = Math.atan2(f.z - cz, f.x - cx);
        //Which corner LEADS: the one at the lower bearing about the centre. Both are compared as
        //signed offsets from the mouth's own bearing, so the ±pi wrap never picks the wrong one —
        //and so it still holds when the two do NOT straddle that bearing, which happens whenever
        //the centre sits off this arm's centerline (it is the running mean of the join proposals,
        //so two roads ending near each other put it between them).
        var d0 = _delta(p0.bearing, mb), d1 = _delta(p1.bearing, mb);
        if(d0 > d1){ run.reverse(); var dt = d0; d0 = d1; d1 = dt; }
        mouths.push({ b: mb, run: run, a: run[0], z2: run[run.length - 1], da: d0, dz: d1 });
      }
      if(mouths.length < 2) return null;
      if(!(spacing < Infinity)) spacing = 1;
      mouths.sort(function(p, q){ return p.b - q.b; });

      //── pass 1: fuse the mouths that overlap, and measure the gaps that remain ──
      //Two passes because a fusion is shared: the corner it produces belongs to the mouth before
      //it AND the mouth after it, so it has to be settled before either is emitted — emitting as
      //we walk pushed the shared corner twice and every duplicate became a sliver triangle.
      for(i = 0; i < mouths.length; i++){
        var m = mouths[i], nx = mouths[(i + 1) % mouths.length];
        //⚠ MEASURED FROM THE ARMS, NOT BETWEEN THE CORNERS. The corner-to-corner difference is
        //ambiguous once a gap exceeds half a turn — two roads leaving 30 degrees apart have a
        //330 degree gap on the other side — and wrapping it into (-pi, pi] reads that as an
        //overlap and fuses a corner across the wide-open side. Take the arms' own gap
        //(unambiguous, they are sorted) and subtract how far each corner splays off its arm.
        var gapArm = _wrap2pi(nx.b - m.b);
        var sweep = gapArm + nx.da - m.dz;
        var startAng = m.b + m.dz;
        if(sweep <= 1e-3){
          //THE ARMS OVERLAP (the capped-miter case, and any pair too close to separate). Their
          //corners are out of order. Fuse the two into ONE point between them: the shared corner
          //belongs to both mouths, so neither gets skirted shut.
          var mid = startAng + sweep / 2;
          var rr = Math.min(radAt(mid), Math.max(_rad(m.z2, cx, cz), _rad(nx.a, cx, cz)));
          m.fuse = { x: cx + Math.cos(mid) * rr, z: cz + Math.sin(mid) * rr,
                     cx: m.z2.cx, cz: m.z2.cz, pathId: m.z2.pathId, armKey: m.z2.armKey,
                     s: m.z2.s, y: m.z2.y, dropM: m.z2.dropM, bearing: mid, edgeOpen: false };
          m.run[m.run.length - 1] = m.fuse; m.z2 = m.fuse; m.dz = _delta(mid, m.b);
          nx.run[0] = m.fuse; nx.a = m.fuse; nx.da = _delta(mid, nx.b);
          nx.skipA = true;                          //emitted once, by this mouth
          continue;
        }
        m.gap = { at: startAng, sweep: sweep };
      }

      //── pass 2: emit the ring — mouth, fillet, mouth, fillet … ──
      var out = [];
      for(i = 0; i < mouths.length; i++){
        m = mouths[i];
        var nxm = mouths[(i + 1) % mouths.length];
        //The mouth's own columns. Every edge WITHIN the run is that road's mouth (closed); only
        //the last one can face bare ground.
        for(var ri = (m.skipA ? 1 : 0); ri < m.run.length; ri++){
          m.run[ri].edgeOpen = (ri === m.run.length - 1) ? !!m.gap : false;
          out.push(m.run[ri]);
        }
        if(!m.gap) continue;                        //fused: the next mouth starts here
        var A = m.z2, Bp = nxm.a;
        var midAng = m.gap.at + m.gap.sweep / 2, rmid = radAt(midAng);
        var Px = cx + Math.cos(midAng) * rmid, Pz = cz + Math.sin(midAng) * rmid;
        //c = 2P − (a+b)/2 puts the quadratic exactly through P at t = 0.5.
        var Cx = 2 * Px - (A.x + Bp.x) / 2, Cz = 2 * Pz - (A.z + Bp.z) / 2;
        //Steps from the control polygon's length — the standard cheap over-estimate of a
        //quadratic's arc length, so the samples are never sparser than the mouth's columns.
        var ctrlLen = Math.sqrt((Cx - A.x) * (Cx - A.x) + (Cz - A.z) * (Cz - A.z)) +
                      Math.sqrt((Bp.x - Cx) * (Bp.x - Cx) + (Bp.z - Cz) * (Bp.z - Cz));
        //⚠ max(1, …), NOT max(2, …). Forcing at least one interior sample means a 5 cm gap between
        //two arms gets a point planted in the middle of it, and the boundary grows a 2 cm spike —
        //two vertices that are neighbours-but-one and 4 cm apart, which the consecutive-pairs
        //dedupe below cannot see. Every triangle touching that spike is a splinter. A gap shorter
        //than the rim's own spacing wants no samples at all: it is one straight edge.
        var steps = Math.max(1, Math.min(48, Math.ceil(ctrlLen / spacing)));
        for(var k = 1; k < steps; k++){
          var t = k / steps, it = 1 - t, w = it * it, wc = 2 * it * t, wb = t * t;
          var fx = w * A.x + wc * Cx + wb * Bp.x, fz = w * A.z + wc * Cz + wb * Bp.z;
          out.push({ x: fx, z: fz,
                     //No arm to borrow a centreline from: a fillet point stands on the junction's
                     //own graded surface, which is what the carve levelled it to.
                     cx: null, cz: null, pathId: null, armKey: null, s: null, dropM: 0,
                     y: _surfaceY(junction, fx, fz),
                     bearing: Math.atan2(fz - cz, fx - cx), edgeOpen: true });
        }
      }

      //DEDUPE. Fused corners and fillet samples can land on top of each other, and a boundary
      //with a 2 cm edge beside a 3 m one triangulates into slivers whatever else is done. Drop
      //the later of any near-coincident pair, keeping whichever carries a mouth — an arm's own
      //vertex is the one that has to survive, because the ribbon meets the cap there.
      var packed = [];
      for(i = 0; i < out.length; i++){
        var prev = packed.length ? packed[packed.length - 1] : null;
        if(prev && _dist(out[i].x, out[i].z, prev.x, prev.z) < MIN_EDGE_M){
          if(out[i].armKey && !prev.armKey){
            out[i].edgeOpen = prev.edgeOpen;
            packed[packed.length - 1] = out[i];
          } else {
            //⚠ THE SURVIVOR INHERITS THE DROPPED POINT'S EDGE, IT DOES NOT AND IT WITH IT.
            //Dropping out[i] means the edge that used to run out[i] → next now runs prev → next,
            //and whether THAT faces bare ground is out[i]'s answer, not prev's. This was `&&`,
            //which can only ever close a side that should be open — and a closed side gets no
            //skirt, i.e. an open edge you can see under.
            //⚠ HONESTLY: latent, not observed. Driving it both ways over ordinary crossings and
            //over 0.4 m paths produced identical outlines — where the dedupe actually fires, the
            //two flags happen to agree, so `&&` and this were the same answer. It is fixed
            //because it is wrong, not because it was the bug in anyone's screenshot. Do not go
            //looking for a symptom that was never demonstrated.
            prev.edgeOpen = out[i].edgeOpen;
          }
          continue;
        }
        //AND THE SPIKES, which a consecutive-pairs test cannot see. A boundary point whose two
        //NEIGHBOURS are within MIN_EDGE_M of each other is a hairpin: the ring goes out and comes
        //straight back, and every triangle that touches it is a splinter however good the
        //triangulation is. Drop the middle one and let its edge fall to the point before it.
        if(packed.length >= 2 &&
           _dist(out[i].x, out[i].z, packed[packed.length - 2].x, packed[packed.length - 2].z) < MIN_EDGE_M){
          packed[packed.length - 2].edgeOpen = prev.edgeOpen && out[i].edgeOpen ? true : prev.edgeOpen;
          packed.pop();
          packed[packed.length - 1].edgeOpen = out[i].edgeOpen;
          continue;
        }
        packed.push(out[i]);
      }
      while(packed.length > 3 &&
            _dist(packed[0].x, packed[0].z,
                  packed[packed.length - 1].x, packed[packed.length - 1].z) < MIN_EDGE_M){
        packed[packed.length - 2].edgeOpen = packed[packed.length - 1].edgeOpen;
        packed.pop();
      }

      //⚠ SIMPLE, NOT STAR-SHAPED. The cap is triangulated as a polygon now, so nothing downstream
      //needs the ring's bearing to increase monotonically — it needs the ring not to cross
      //itself. That is a far weaker condition, and the difference matters: the old monotone
      //filter DELETED every point that failed it, and deleting a boundary vertex is deleting the
      //place a ribbon meets the cap. (It also dropped the point's `edgeOpen` on the floor, which
      //is the second half of the same hole.)
      //
      //So test for what is actually required. In the overwhelming majority of junctions the ring
      //is already simple and every vertex survives; only where two nearly-parallel roads merge
      //can a mouth column cross its neighbour's, and there the monotone filter comes back as a
      //REPAIR — carrying `edgeOpen` forward this time — because a cap that is merely coarse
      //there beats one that is inside out.
      var ring = packed;
      if(!_isSimple(packed)){
        var lo = 0, k2;
        for(k2 = 1; k2 < packed.length; k2++){
          if(Math.atan2(packed[k2].z - cz, packed[k2].x - cx) <
             Math.atan2(packed[lo].z - cz, packed[lo].x - cx)) lo = k2;
        }
        ring = []; var last = -Infinity, pending = null;
        for(k2 = 0; k2 < packed.length; k2++){
          var pt = packed[(lo + k2) % packed.length];
          var bg = Math.atan2(pt.z - cz, pt.x - cx);
          if(bg <= last + 1e-6){ pending = pt.edgeOpen; continue; }
          //A point dropped just before this one hands its edge to the point BEFORE it — the edge
          //that now spans the gap is the dropped one's.
          if(pending != null && ring.length){ ring[ring.length - 1].edgeOpen = pending; }
          pending = null;
          ring.push(pt); last = bg;
        }
        if(pending != null && ring.length) ring[ring.length - 1].edgeOpen = pending;
        junction._capRepaired = packed.length - ring.length;
      } else junction._capRepaired = 0;
      return ring.length >= 3 ? ring : null;
    },

    //The mouth's columns for one arm, exported so the identity with RouteMeshBuilder's own
    //cross-section can be pinned rather than trusted. (It used to be a bare list of fractions
    //here and a profile there; now there is one profile and this reads it.)
    mouthColumnsFor: function(sv, arm){
      return _mouthColumns(ALand.runtime && ALand.runtime.RouteMeshBuilder, sv, arm);
    },
    //Whether a ring crosses itself — the condition the cap's triangulator requires, exported so
    //a test can assert every junction's boundary meets it instead of assuming it.
    isSimpleRing: _isSimple
  };

  ALand.runtime.terrain.PathJunction = PathJunction;
  if(typeof module !== 'undefined' && module.exports) module.exports = PathJunction;
})();
