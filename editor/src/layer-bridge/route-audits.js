//layer-bridge/route-audits.js — Junction readout and the carve / road-fit audits (ALand.debug.*).
//
//One of the editor/src/layer-bridge/*.js parts (load order: editor/index.html). Names shared
//between parts go through the private namespace LBP (= ALandEditor._layerBridge); see layer-bridge/core.js.


(function(){
  var B = window.ALandEditor;
  if(!B || !B.layers){ console.warn('[a-faraway-land editor] layer-bridge: store missing'); return; }
  var L = window.ALand && ALand.runtime && ALand.runtime.layers;
  if(!L){ console.warn('[a-faraway-land editor] layer-bridge: layer namespace missing'); return; }
  var LBP = B._layerBridge = B._layerBridge || {};

  //Used by other layer-bridge parts, which reach them as LBP.<name> (see layer-bridge/core.js).
  LBP._commitRouteCarve = _commitRouteCarve;

  //--- the junction readout -----------------------------------------------------------
  //ALand.debug.junctionReport()  — every junction, on numbers.
  //
  //Junctions have now been debugged twice from screenshots, and both rounds turned on
  //quantities nobody could see: how far the cap reaches versus how far the carve flattens,
  //and whether a disc's carve was actually filed. A screenshot cannot distinguish "the cap is
  //30 cm under the terrain" from "the cap is missing", and it certainly cannot say which of
  //eleven junctions is the bad one. So the same rule the csmTune rounds ended on applies here:
  //a knob must be falsifiable from its own report.
  //
  //The line that matters is `under` — how far the terrain stands OVER the cap, sampled at
  //every cap vertex against the live carved ground. It should be ~0 everywhere. Anything
  //positive is the mesh sinking into the hill; anything strongly negative is the cap floating.
  ALand.debug = ALand.debug || {};
  ALand.debug.junctionReport = function(){
    var PJ = ALand.runtime.terrain && ALand.runtime.terrain.PathJunction;
    var RMB = ALand.runtime.RouteMeshBuilder;
    var PS = ALand.runtime.terrain && ALand.runtime.terrain.PathSolve;
    var d = B.director;
    if(!PJ || !RMB || !PS || !d || !B._routeJunctions){
      console.warn('[a-faraway-land] junctionReport: routes/junctions not loaded'); return null;
    }
    var list = B._routeJunctions() || [];
    var solves = (B._junctionCache && B._junctionCache.solves) || {};
    var defs = B.allRouteDefsById ? B.allRouteDefsById() : {};

    //Which junction carves the fold is currently applying (newest bake op per routeId wins,
    //null-bake = retired), so "the disc was never dug" is visible instead of inferred.
    var filed = {}, ls = B.layers._stack.layers;
    for(var li = 0; li < ls.length; li++){
      var l = ls[li];
      if(l.kind !== 'terrain' || l.name !== LBP.ROUTE_CARVE_LAYER || !l.opLog) continue;
      for(var oi = 0; oi < l.opLog.ops.length; oi++){
        var pl = l.opLog.ops[oi] && l.opLog.ops[oi].payload;
        if(pl && pl.routeId && pl.routeId.indexOf(LBP.JUNCTION_CARVE_PREFIX) === 0){
          filed[pl.routeId.slice(LBP.JUNCTION_CARVE_PREFIX.length)] = !!pl.bakeId;
        }
      }
    }
    //Which materials actually have a route texture layer to paint into.
    var painted = {};
    for(li = 0; li < ls.length; li++){
      var tl = ls[li];
      if(tl.kind === 'texture' && tl.texture && tl.texture.fromRoutes && tl.visible){
        painted[tl.texture.materialId] = tl.id;
      }
    }

    var rows = [], worstUnder = -Infinity, worstId = null;
    for(var i = 0; i < list.length; i++){
      var jn = list[i];
      var outline = PJ.capOutline(jn, solves);
      var row = {
        id: jn.id,
        at: jn.x.toFixed(1) + ', ' + jn.z.toFixed(1) + ' @ ' + jn.y.toFixed(2) + ' m',
        arms: jn.arms.length,
        //A junction is a SHAPE. These two only bound it: the narrowest and widest reach of
        //the measured boundary. A big gap between them is a shallow merge (long and thin),
        //which is correct; what would be wrong is a `shape` of DISC, meaning the region came
        //back empty and it fell back to a circle.
        shape: (jn.boundary && jn.boundary.length) ? 'region (' + jn.boundary.length + ')' : 'DISC fallback',
        narrow: +jn.radiusM.toFixed(2),
        wide: +(jn.footprintM || jn.radiusM).toFixed(2),
        //The junction's own tilt. A junction on a hill MUST be graded — level it and the road's
        //descent across the crossing is deleted, leaving a plateau with a ramp at each end.
        //0.0% on a junction that sits on a visible slope is the bug, not the fix.
        grade: (Math.sqrt((jn.gradeX || 0) * (jn.gradeX || 0) +
                          (jn.gradeZ || 0) * (jn.gradeZ || 0)) * 100).toFixed(1) + '%',
        feather: +(jn.featherM != null ? jn.featherM : 0).toFixed(2),
        carve: filed[jn.id] === true ? 'filed' : (filed[jn.id] === false ? 'RETIRED' : 'MISSING'),
        material: jn.materialId || '(none)',
        paint: jn.materialId ? (painted[jn.materialId] ? 'layer ' + painted[jn.materialId] : 'NO LAYER')
                             : 'n/a'
      };
      //Per arm: which way it leaves, how wide it is, and how far the junction swallows it.
      //The trims being DIFFERENT on the two arms of one road is the point of a shape — that
      //asymmetry is exactly what a radius could not express.
      row.arms_detail = jn.arms.map(function(a){
        return a.pathId + (a.sign > 0 ? '+' : '-') + ' ' +
               Math.round(Math.atan2(a.dirZ, a.dirX) * 180 / Math.PI) + '°/' +
               a.halfW.toFixed(1) + 'm/trim ' + (a.trimM != null ? a.trimM.toFixed(1) : '?') + 'm';
      }).join('  ');

      //THE APPROACH. How far each arm has to move to reach the agreed height, and how steep the
      //ramp that gets it there is. This is the funnel detector: a road meeting one in a deep
      //cutting used to be dragged metres over a fixed 14 m of decay — a 30%+ grade, which reads
      //as the terrain caving in around the crossing rather than as a road descending to meet
      //another. `over limit` means the route is too SHORT to make its own descent at its own
      //grade limit; the road wants more length, not a different junction.
      var steep = 0, steepArm = null, moved = 0;
      for(var ai = 0; ai < jn.arms.length; ai++){
        var ar = jn.arms[ai];
        var err = Math.abs(jn.y - ar.y);
        var dec = ar.anchorDecayM || 14;
        var pk = 1.5 * err / dec;
        if(err > moved) moved = err;
        if(pk > steep){ steep = pk; steepArm = ar; }
      }
      row.drop = moved.toFixed(2) + ' m';
      row.approach = (steep * 100).toFixed(1) + '%' +
        (steepArm && steepArm.maxGradePct != null && steep > steepArm.maxGradePct / 100 + 1e-6
          ? ' (over limit ' + steepArm.maxGradePct + '%)' : '');

      if(!outline){ row.cap = 'NO OUTLINE'; rows.push(row); continue; }
      row.capPts = outline.length;

      //⚠ NOT A STAR-SHAPE TEST ANY MORE. This used to count bearing descents around the ring and
      //call anything but one "SELF-INTERSECTING", because the old radial cap genuinely required a
      //monotone boundary. The cap is a triangulated polygon now and requires only that the ring
      //not cross itself — a far weaker condition — so the descent count would flag perfectly good
      //boundaries. `row.boundary` below asks the question that is actually load-bearing.
      var q, turn = 0;
      for(q = 0; q < outline.length; q++){
        var b0 = Math.atan2(outline[q].z - jn.z, outline[q].x - jn.x);
        var b1 = Math.atan2(outline[(q + 1) % outline.length].z - jn.z,
                            outline[(q + 1) % outline.length].x - jn.x);
        var dd = b1 - b0;
        while(dd > Math.PI) dd -= 2 * Math.PI;
        while(dd < -Math.PI) dd += 2 * Math.PI;
        turn += dd;
      }
      //One full turn about the centre: the ring encloses it exactly once, which is what the cap
      //covering the junction means. Anything else is a ring that doubles back on itself.
      row.cap = Math.abs(Math.abs(turn) - 2 * Math.PI) < 0.2
              ? 'encloses the centre once'
              : 'WINDS ' + (turn / (2 * Math.PI)).toFixed(2) + ' TURNS';

      //THE MEASUREMENT. Build the cap exactly as sync() does — same sampler, same lift — and
      //ask the live ground how far it stands over each vertex.
      var widest = jn.arms[0];
      for(q = 1; q < jn.arms.length; q++) if(jn.arms[q].halfW > widest.halfW) widest = jn.arms[q];
      var oSolve = solves[widest.pathId];
      var mat = (widest.materialId && B._routeSurfaceMaterial) ? B._routeSurfaceMaterial(widest.materialId) : null;
      if(!oSolve){ row.under = 'no solve'; rows.push(row); continue; }
      var of2 = PS.frameAt(oSolve, widest.s);
      var wDef2 = defs[widest.pathId] || null;
      var A = RMB.capArraysForTest(jn, outline, {
        groundAt: function(x, z){ return d.getHeightAt(x, z); },
        lift: RMB.surfaceLiftFor(mat, RMB.worstReliefFor(d), (wDef2 && wDef2.params) || null),
        surfaceOffsetM: (oSolve.params && oSolve.params.surfaceOffsetM) || 0,
        sinkM: (wDef2 && wDef2.params && wDef2.params.sinkM) || 0,
        tilingM: 8, uvRot: 0,
        frame: { x: of2.x, z: of2.z, s: widest.s, rightX: of2.rightX, rightZ: of2.rightZ,
                 tanX: of2.tanX, tanZ: of2.tanZ }
      });
      if(!A){ row.under = 'no cap'; rows.push(row); continue; }
      //⚠ THE LAYOUT COMES FROM THE CAP, NOT FROM A COPY OF ITS SIZING RULE. This used to
      //recompute the ring count here — `ceil(footprint / 2)` against the builder's
      //`ceil(footprint / 1.0)`, and blind to the fact that inner rings carried fewer vertices
      //than the rim. So `nSurf` was wrong twice over and the walk below never reached the RIM:
      //the one place the cap meets the ribbons, and the only place anyone has ever complained
      //about. The report agreed with itself for months while measuring the wrong vertices.
      //_capArrays returns its own layout now and this reads it.
      var nSurf = A.nSurface;
      //⚠ SUBTRACT THE LIFT THE CAP IS SUPPOSED TO HAVE. Every road surface rides STRIP_LIFT plus
      //half the worst terrain relief above the ground on purpose (the terrain's GPU relief is
      //zero-mean around what getHeightAt reports, so without the allowance it pokes through).
      //Reporting the raw difference made a perfectly placed cap read as "floating by 0.245 m" on
      //every junction in the world — the same number every time, which is the tell: a constant
      //is a convention, not a measurement.
      var lift = RMB.surfaceLiftFor(mat, RMB.worstReliefFor(d), (wDef2 && wDef2.params) || null);
      //⚠⚠ THIS USED TO BE A TAUTOLOGY, AND IT REPORTED −0.000 … 0.000 m ON A JUNCTION BURIED
      //UNDER FOUR METRES OF HILL. The cap above is built with `groundAt: getHeightAt`, so every
      //vertex y IS `getHeightAt + lift` — and subtracting the lift back off and comparing to
      //getHeightAt gives zero at every vertex of every junction in every world, forever. Zero
      //spread across four junctions and 180 vertices was the tell; it is a convention, not a
      //measurement, and it is why the caps passed clean while the crossings looked wrong.
      //
      //The question worth asking is whether the GROUND arrived where the junction asked it to:
      //terrain minus the junction's own solved surface (PathJunction.heightAt + the arm's
      //surface offset), which is exactly what the carve writes. Positive means the crossing is
      //still buried in the hill the carve was supposed to take out of it — and because the cap
      //and the ribbons both ride the live ground here, the whole crossing simply rides up over
      //the hill with it rather than cutting through, which is what "icky" has been all along.
      var offW = (oSolve.params && oSolve.params.surfaceOffsetM) || 0;
      var lo = Infinity, hi = -Infinity, rimLo = Infinity, rimHi = -Infinity;
      for(q = 0; q < nSurf; q++){
        var vxq = A.pos[q * 3], vzq = A.pos[q * 3 + 2];
        var u = d.getHeightAt(vxq, vzq) - (PJ.heightAt(jn, vxq, vzq) + offW);
        if(u < lo) lo = u; if(u > hi) hi = u;
        //Called out separately because the rim is where the complaint lives: a cap whose middle
        //is perfect and whose rim is 20 cm under the hill is three ribbon ends around a hole.
        if(q >= A.rimStart && q < A.rimStart + A.rimCount){
          if(u < rimLo) rimLo = u; if(u > rimHi) rimHi = u;
        }
      }
      row.under = lo.toFixed(3) + ' … ' + hi.toFixed(3) + ' m';
      row.underRim = rimLo.toFixed(3) + ' … ' + rimHi.toFixed(3) + ' m';
      //THE CLIFF INSIDE THE JUNCTION. _surfaceY warps from the agreed plane at the centre to
      //each arm's own roadbed at its mouth, over that arm's trim — a couple of metres. So an arm
      //that never came to meet the agreed height does not just read as a big `drop`: it puts
      //that whole difference INSIDE the crossing, as a ramp `drop / trim` steep. 3.7 m over
      //2.1 m of trim is a 176% grade in the middle of a junction, and no amount of triangulation
      //quality makes that look like a road. Read this beside `approach`: `approach` is the ramp
      //OUTSIDE the junction that was supposed to remove the difference, and `cliff` is what is
      //left inside it because that ramp did not.
      var cliff = 0, cliffArm = null;
      for(var ci = 0; ci < jn.arms.length; ci++){
        var ca = jn.arms[ci];
        if(!(ca.trimM > 0) || ca.yTrim == null) continue;
        var g2 = Math.abs(ca.yTrim - jn.y) / ca.trimM;
        if(g2 > cliff){ cliff = g2; cliffArm = ca; }
      }
      //⚠ WHICH LOD THE GROUND UNDER THIS CROSSING WAS READ OFF. A carve delta is applied to every
      //resident tile at that tile's own resolution — bilinear at lod 0, BOX-AVERAGED above it
      //(LayerReplay._sampleGridArea, radius growing with lod). A junction's disc is only a few
      //metres across, so box-averaging it over a coarse tile flattens the very peak of the cut:
      //the crossing comes out shallower than it was carved, buried by a fraction of its own
      //depth, and only where there is real relief to lose. That is one of exactly two ways
      //`under` can be positive; the other is that the disc was never re-cut to a plane that has
      //since moved. This column separates them without another round trip.
      //⚠ THIS IS ABOUT THE WRITE, NOT THE SOLVE. Since B.ground0At, a junction is SOLVED against
      //LOD-0 ground composed off disk whatever the cache holds (carveAudit's `ground` column is
      //the one that reports that). What this still measures is the other half: the disc's delta
      //being box-averaged INTO a coarse resident tile, which flattens the peak of a cut only a
      //few metres across and buries the crossing under a fraction of its own depth — visible
      //here, gone on a re-bake, since the export composes lod 0.
      row.lod = (d.residentLodAt ? d.residentLodAt(jn.x, jn.z) : null);
      row.lod = (row.lod == null) ? '(nothing resident)'
              : (row.lod === 0 ? '0' : row.lod + ' ⚠ delta BOX-FILTERED into a coarse tile');
      row.cliff = (cliff * 100).toFixed(0) + '%' +
        (cliffArm && cliff > 0.30 ? ' ⚠ ' + cliffArm.pathId + ' meets the plane ' +
          Math.abs(cliffArm.yTrim - jn.y).toFixed(2) + ' m out over ' + cliffArm.trimM.toFixed(1) + ' m'
         : '');
      //── mesh SHAPE, which no report has ever carried and which is what "icky" actually meant ──
      //Correct is not the same as well-shaped: every junction can pass winding, height and
      //watertightness and still read as a crumpled mess if its triangles are splinters.
      var worstAsp = 0, folded = 0;
      for(q = 0; q < A.surfaceTris * 3; q += 3){
        var i0 = A.idx[q], i1 = A.idx[q + 1], i2 = A.idx[q + 2];
        var ax = A.pos[i0 * 3], az = A.pos[i0 * 3 + 2];
        var bx = A.pos[i1 * 3], bz = A.pos[i1 * 3 + 2];
        var cx2 = A.pos[i2 * 3], cz2 = A.pos[i2 * 3 + 2];
        var ny = (bz - az) * (cx2 - ax) - (bx - ax) * (cz2 - az);
        if(ny < -1e-9) folded++;
        var e0 = Math.hypot(bx - ax, bz - az), e1 = Math.hypot(cx2 - bx, cz2 - bz),
            e2 = Math.hypot(ax - cx2, az - cz2);
        var area = Math.abs(ny) / 2, lng = Math.max(e0, e1, e2);
        if(area > 1e-9){
          var asp = lng * lng / (2 * area);
          if(asp > worstAsp) worstAsp = asp;
        }
      }
      row.tris = A.surfaceTris + ' surf / ' + A.rimCount + ' rim / ' + A.interiorCount +
                 ' lattice @ ' + A.latticeM.toFixed(2) + ' m';
      row.slivers = worstAsp.toFixed(1) + ':1' + (folded ? '  ⚠ ' + folded + ' FOLDED' : '');
      //Is the ring simple, and did the outline have to be repaired to make it so? A repair drops
      //boundary vertices, and a dropped boundary vertex is a place a ribbon no longer meets the cap.
      row.boundary = (PJ.isSimpleRing && PJ.isSimpleRing(outline) ? 'simple' : 'SELF-INTERSECTING') +
                     (jn._capRepaired ? ' (repaired, ' + jn._capRepaired + ' dropped)' : '');
      //Every open side must carry a skirt, or you can see under the cap. This is the invariant
      //the two edgeOpen bugs broke, and it is one subtraction.
      var openSides = 0;
      for(q = 0; q < outline.length; q++) if(outline[q].edgeOpen) openSides++;
      row.skirt = (A.skirtTris / 2) + ' of ' + openSides + ' open sides' +
                  (A.skirtTris / 2 === openSides ? '' : '  ⚠ UNSKIRTED');
      if(hi > worstUnder){ worstUnder = hi; worstId = jn.id; }
      rows.push(row);
    }

    if(console.table) console.table(rows); else console.log(rows);
    void 0;
    console.log('[a-faraway-land] ' + list.length + ' junction(s). `under` is the LIVE TERRAIN minus the ' +
      'junction\'s own solved surface, at every cap vertex: ~0 means the carve landed, positive ' +
      'means the crossing is still buried in the hill it was supposed to cut through (and since ' +
      'cap and ribbons both ride the live ground, the whole crossing rides up over that hill ' +
      'rather than cutting it). `underRim` is the same at the RIM alone, where the cap meets the ' +
      'ribbons. ⚠ THIS USED TO COMPARE THE CAP TO THE GROUND IT WAS BUILT FROM and so read ' +
      '−0.000 … 0.000 m on a junction buried under four metres. `cliff` is the grade INSIDE the ' +
      'crossing: the junction surface warps from the agreed plane at its centre to each arm\'s ' +
      'own roadbed at its mouth, so an arm that never came to meet the agreed height leaves that ' +
      'whole difference as a ramp a couple of metres long. Over ~30% is not a junction, it is a ' +
      'step. ' +
      '`slivers` is the worst triangle aspect (under ~8:1 reads as a surface; 50:1 reads as a ' +
      'crumpled mess however exactly the heights are placed). `skirt` must cover every open ' +
      'side or you can see under the cap. `boundary` repaired means outline vertices were ' +
      'DROPPED to make the ring simple, and a dropped one is a place a ribbon no longer meets ' +
      'the cap. `shape` should read region — DISC fallback means the roads shared no ground and ' +
      'it drew a circle instead. `grade` 0.0% on a junction that sits on a visible slope is a ' +
      'bug. `approach` is the ramp the worst arm needs to reach the agreed height — tens of ' +
      'percent there is the funnel, not a road.' +
      (worstId ? ' Worst: ' + worstId + ' at +' + worstUnder.toFixed(3) + ' m.' : ''));
    return rows;
  };
  //--- the carve audit -----------------------------------------------------------------
  //ALand.debug.carveAudit()  — WOULD THE NEXT BAKE MOVE THE GROUND?
  //
  //A road that rendered correctly grew a trench down one side and a fin out of the middle after
  //nothing but a REBUILD. The solve did not change and the mesh did not move, so the suspect is
  //the carve failing to be a fixpoint: bake it twice, get two different grounds.
  //
  //⚠⚠ THE FIRST VERSION OF THIS MEASURED NOTHING AND REPORTED 0.0000 m OVER 24 139 PROBES.
  //It computed `residual = getHeightAt − (preCarve + Σδ)` with `preCarve` supplied by
  //_routeGroundSampler, which IS `getHeightAt − Σδ` read by a bilinear copy of the same loop.
  //So it evaluated `h − (h − Σδ + Σδ)`: zero by algebra, on any world, however hard the carve
  //ratchets. That zero was written up as a falsified hypothesis. It was an untested one.
  //A CONTROL THAT CANNOT FAIL IS NOT A CONTROL — the same trap check-carve fell into.
  //
  //What is measured now is the question the next ⌘B actually asks: re-solve every filed carve
  //against the ground AS IT STANDS, and compare the delta grid that comes out with the delta
  //grid that is filed. Identical grids mean a re-bake is a no-op. Where they differ, `drift` is
  //exactly the metres the next bake will add, and `driftAt` is where to fly. A signed drift band
  //along one side of a road is what shot 4's trench-and-fin looks like from above.
  //
  //It is a FIXPOINT test, deliberately: each carve is re-solved against the current sum rather
  //than against the sum as it would stand mid-bake. If every carve reproduces itself here, the
  //whole set is a fixpoint and the order does not matter.
  //⚠ ASYNC, AND FOR A REASON THAT MATTERS: this re-solves every filed carve, and a solve reads
  //the LOD-0 authoring ground. On a fresh page load none of that is fetched yet, so an audit that
  //ran straight away would report every carve as having fallen back to the resident read — a
  //verdict about the AUDIT'S OWN COLD CACHE, printed in a column that looks like a verdict about
  //the world. Warm each carve's own region first. `await ALand.debug.carveAudit()`.
  ALand.debug.carveAudit = function(opts){
    var assets0 = LBP._allRouteCarveAssets();
    var chain = Promise.resolve();
    assets0.forEach(function(A){
      chain = chain.then(function(){
        return B.ensureGround0(A.originX || 0, A.originZ || 0,
                               (A.originX || 0) + (A.spanX || 0), (A.originZ || 0) + (A.spanZ || 0));
      });
    });
    return chain.then(function(){ return _carveAuditNow(opts); },
                      function(){ return _carveAuditNow(opts); });
  };
  function _carveAuditNow(opts){
    opts = opts || {};
    var d = B.director;
    if(!d || !B.layers){ console.warn('[a-faraway-land] carveAudit: no director'); return null; }
    var PS = ALand.runtime.terrain && ALand.runtime.terrain.PathSolve;
    var PJ = ALand.runtime.terrain && ALand.runtime.terrain.PathJunction;
    var assets = LBP._allRouteCarveAssets();
    if(!assets.length){ console.log('[a-faraway-land] carveAudit: no route carves filed.'); return []; }
    var vr = ALand.core.heightEncoding(d.mapJson);
    var vScale = (vr[1] - vr[0]) || 1;
    //A carve grid is ~1 m, so 2 m of stride is plenty and keeps a long road to a few thousand
    //probes. Pass { strideM: 1 } to walk every cell of a suspect carve.
    var stride = opts.strideM > 0 ? opts.strideM : 2;

    //Bilinear read of a delta grid at a world point, in world metres. `scale` is 1 for a grid
    //the rasterizer just handed back (already metres) and vScale for a filed one (normalised).
    //Outside the grid's own region the answer is 0 — a point the new carve no longer reaches is
    //a real difference, not a clamp.
    function gridAt(g, x, z, scale){
      var ox = g.originX || 0, oz = g.originZ || 0, sx = g.spanX || 1, sz = g.spanZ || 1;
      if(x < ox || x > ox + sx || z < oz || z > oz + sz) return 0;
      var gw = g.w, gh = g.h, a = g.delta;
      var fx = (x - ox) / sx * gw - 0.5, fz = (z - oz) / sz * gh - 0.5;
      if(fx < 0) fx = 0; else if(fx > gw - 1) fx = gw - 1;
      if(fz < 0) fz = 0; else if(fz > gh - 1) fz = gh - 1;
      var x0 = fx | 0, z0 = fz | 0;
      var x1 = x0 < gw - 1 ? x0 + 1 : x0, z1 = z0 < gh - 1 ? z0 + 1 : z0;
      var tx = fx - x0, tz = fz - z0;
      return (a[z0 * gw + x0] * (1 - tx) * (1 - tz) + a[z0 * gw + x1] * tx * (1 - tz) +
              a[z1 * gw + x0] * (1 - tx) * tz       + a[z1 * gw + x1] * tx * tz) * scale;
    }

    //Re-run the rasterizer for one filed carve exactly as the bake runs it — same sampler, same
    //spacing, same mask, same junction depth (via _junctionSurfaceOffset, which the bake reads
    //too). Returns a grid in WORLD METRES, or { gone: true } for a carve whose route or junction
    //no longer exists (which is a bookkeeping finding of its own: it is still being subtracted).
    //⚠ WHICH LOD IS RESIDENT AND WHICH GROUND THE SOLVE READ ARE NOW DIFFERENT QUESTIONS.
    //The carve is solved against LOD-0 ground composed off disk (B.ground0At), so the render
    //cache can be all coarse under a perfectly-cut road. Reporting `resident` while MEANING
    //"what did the solve read" is exactly the kind of column that reads as a verdict and
    //measures nothing — so `ground` below reports the sampler's own tally, and `resident`
    //keeps its literal meaning as context.
    function resolveCarve(routeId){
      if(routeId.indexOf(LBP.JUNCTION_CARVE_PREFIX) === 0){
        if(!PJ || !B._routeJunctions) return null;
        var jid = routeId.slice(LBP.JUNCTION_CARVE_PREFIX.length);
        var list = B._routeJunctions() || [], jn = null;
        for(var i = 0; i < list.length; i++) if(String(list[i].id) === jid) jn = list[i];
        if(!jn) return { gone: true };
        return PJ.rasterizeCarve(jn, { sampleHeight: LBP._routeGroundSampler(routeId), gridSpacing: 1,
                                       surfaceOffsetM: LBP._junctionSurfaceOffset(jn) });
      }
      if(!PS || !B.routeDefs) return null;
      var def = B.allRouteDefsById()[routeId] || null;
      if(!def) return { gone: true };
      var e = B._ensureRouteSolve(def);
      if(!e || !e.solve) return { gone: true };
      return PS.rasterizeCarve(e.solve, _routeCarveOpts(routeId));
    }

    //Which lod actually answered here — asked the way getHeightAt asks it, off the director's own
    //tileMath and heightCache, rather than guessing at a tile store's key shape the way the first
    //version did (it found nothing and printed `(unknown)` on every row of a real world, which
    //reads as a clean column and is not one).
    var tileMath = ALand.core.tileMath, hsrc = d.heightSource, hcache = d.heightCache;
    var lodLive = !!(tileMath && hsrc && hcache && hcache.get);
    var _tp = { x: 0, y: 0 };
    function lodAt(x, z){
      if(!lodLive) return null;
      for(var lod = 0; lod <= hsrc.maxLod; lod++){
        tileMath.worldToTileInto(x, z, lod, hsrc.tileSize, _tp);
        if(hcache.get(tileMath.tileId(lod, _tp.x, _tp.y))) return lod;
      }
      return null;
    }

    var rows = [], worst = 0, worstAt = null, worstId = null, coarse = 0, probes = 0, gone = 0;
    var railedAll = 0, fellBackAll = 0;
    for(var a2 = 0; a2 < assets.length; a2++){
      var A2 = assets[a2], id = A2._alandRouteId || ('#' + a2);
      var fresh = null, note = '', isGone = false;
      B.resetGround0Stats();
      try { fresh = resolveCarve(id); }
      catch(err){ note = 'RE-SOLVE THREW: ' + (err && err.message ? err.message : err); }
      var g0 = B._ground0Stats, gTotal = g0.lod0 + g0.fallback;
      var groundStr = !gTotal ? '(not re-solved)'
        : (!g0.fallback ? 'lod 0: 100%'
           : ('lod 0: ' + Math.round(g0.lod0 / gTotal * 100) + '%, ⚠ FELL BACK ' +
              Math.round(g0.fallback / gTotal * 100) + '% (worst lod ' + g0.worstFallbackLod + ')'));
      if(g0.nan) groundStr += ' ⚠ ' + g0.nan + ' NO-TILE';
      if(g0.fallback) fellBackAll++;
      if(fresh && fresh.gone){ gone++; isGone = true; note = '⚠ still filed, but its route/junction is GONE'; fresh = null; }
      else if(fresh && !fresh.delta){ note = 're-solve produced no grid'; fresh = null; }
      else if(fresh && (fresh.originX !== A2.originX || fresh.spanX !== A2.spanX ||
                        fresh.w !== A2.w || fresh.h !== A2.h)){
        note = 'REGRIDDED ' + A2.w + 'x' + A2.h + ' → ' + fresh.w + 'x' + fresh.h;
      }
      var dLo = Infinity, dHi = -Infinity, lods = {}, n = 0, wLocal = 0, wLocalAt = null, over = 0;
      var railed = 0;
      for(var wz = A2.originZ; wz <= A2.originZ + A2.spanZ; wz += stride){
        for(var wx = A2.originX; wx <= A2.originX + A2.spanX; wx += stride){
          var stored = gridAt(A2, wx, wz, vScale);
          var now = fresh ? gridAt(fresh, wx, wz, 1) : 0;
          if(stored > -1e-6 && stored < 1e-6 && now > -1e-6 && now < 1e-6) continue;  //untouched
          if(stored < dLo) dLo = stored; if(stored > dHi) dHi = stored;
          if(fresh){
            var dr = now - stored;
            if(Math.abs(dr) > 0.01) over++;
            if(Math.abs(dr) > Math.abs(wLocal)){ wLocal = dr; wLocalAt = [wx, wz]; }
          }
          //⚠ THE ENCODING RAIL. applyBakeAssetToTile writes `data[i] + dv` CLAMPED to [0,1]
          //(LayerReplay.js), so a cut that would drive the ground below the encoding floor is
          //silently truncated. The height that comes back is then NOT (pre-carve + delta), and
          //_routeGroundSampler recovers a pre-carve surface too HIGH by exactly what was
          //truncated — so the next bake cuts deeper from it, clips again, and ratchets. Ground
          //sitting on either rail under a non-zero carve is that mechanism firing.
          var norm = (d.getHeightAt(wx, wz) - vr[0]) / vScale;
          if(norm <= 1e-5 || norm >= 1 - 1e-5) railed++;
          var L = lodAt(wx, wz);
          if(L != null){ lods[L] = (lods[L] || 0) + 1; if(L > 0) coarse++; }
          n++; probes++;
        }
      }
      if(!n) continue;
      var lodStr = Object.keys(lods).sort().map(function(k){
        return 'lod ' + k + ': ' + Math.round(lods[k] / n * 100) + '%';
      }).join(', ');
      rows.push({
        carve: id,
        cells: A2.w + 'x' + A2.h,
        probes: n,
        delta: dLo.toFixed(2) + ' … ' + dHi.toFixed(2) + ' m',
        drift: fresh ? (wLocal >= 0 ? '+' : '') + wLocal.toFixed(4) + ' m' : '(not re-solved)',
        over1cm: fresh ? Math.round(over / n * 100) + '%' : '-',
        driftAt: wLocalAt ? wLocalAt[0].toFixed(0) + ', ' + wLocalAt[1].toFixed(0) : '-',
        railed: railed ? railed + ' (' + Math.round(railed / n * 100) + '%)' : '0',
        ground: groundStr,
        resident: lodLive ? (lodStr || '(no tile answered)') : '⚠ PROBE DEAD',
        note: note,
        //The same verdict as NUMBERS, for a caller that has to act on it (compile's stale-carve
        //guard) rather than read it. null = not re-solved, which is not the same as 0.
        driftM: fresh ? wLocal : null,
        driftAtXZ: wLocalAt,
        gone: isGone
      });
      railedAll += railed;
      if(Math.abs(wLocal) > Math.abs(worst)){ worst = wLocal; worstAt = wLocalAt; worstId = id; }
    }

    if(opts.quiet) return rows;
    if(console.table) console.table(rows); else console.log(rows);
    console.log('[a-faraway-land] carveAudit: ' + assets.length + ' filed carve(s), ' + probes + ' probes. ' +
      '`drift` is the filed carve re-solved against the ground as it stands MINUS the carve that ' +
      'is filed: 0 means the next bake is a no-op, and anything else is the metres it will move ' +
      'the ground. `ground` is what the SOLVE read — it should say lod 0: 100%; anything else is ' +
      'a road being cut into a box-filtered hill, and `await recarveRoutes()` once the tiles are warm is ' +
      'the cure. `resident` is a different question (what the RENDER cache holds) and is context ' +
      'only: a road solved off disk is correct however coarse the cache is. ' +
      (worstAt ? 'Worst drift ' + worst.toFixed(4) + ' m on ' + worstId + ' at ' +
                 worstAt[0].toFixed(0) + ', ' + worstAt[1].toFixed(0) + ' — fly there.'
               : 'No drift: every carve reproduced itself.') +
      (fellBackAll ? '  ⚠ ' + fellBackAll + ' carve(s) FELL BACK to the resident read for part of ' +
                     'their length — see `ground`. Those stretches are solved against box-filtered ' +
                     'terrain; re-run `await recarveRoutes()` (it warms every corridor first).' : '') +
      (coarse ? '  (' + coarse + ' probe(s) sit over a coarse render tile — context, not a fault.)' : '') +
      (railedAll ? '  ⚠ ' + railedAll + ' probe(s) sit ON THE ENCODING RAIL under a carve: the ' +
                   'height write clamps to [0,1], so those metres were never applied and the ' +
                   'pre-carve surface recovered by subtraction is too high by the truncation. ' +
                   'That ratchets every bake.' : '') +
      (gone ? '  ⚠ ' + gone + ' carve(s) are still filed and still subtracted, but their route or ' +
              'junction no longer exists.' : '') +
      (lodLive ? '' : '  ⚠ THE RESIDENCY COLUMN IS DEAD: no tileMath/heightCache on this director, ' +
                      'so `resident` says NOTHING — it is not a pass.') +
      ((LBP._pending || LBP._foldRunning)
        ? '  ⚠ A FOLD IS IN FLIGHT: the loaded terrain is behind its own op log right now, so ' +
          'every figure above is provisional. Re-run once it settles.' : ''));
    return rows;
  }
  B.carveAudit = ALand.debug.carveAudit;

  //ALand.debug.roadFitAudit()  — DOES THE GROUND UNDER EACH ROAD SIT WHERE THE ROAD IS DRAWN?
  //
  //The question a COMPILED build actually asks. A build draws every road from its solve alone
  //(RouteMeshBuilder._baseSampler, no ground sampler) at `solve.y + surfaceOffsetAt(s)`, and the
  //ground under it comes out of the fold. If those disagree the road sinks, or the ground
  //crumples up through it; the editor never shows it, because there the ribbon drapes.
  //
  //⚠ NOT carveAudit, and the difference is what made it a bad compile gate. carveAudit re-solves
  //every carve and reports the single worst cell ANYWHERE in the grid, shoulders and feather
  //included. On greenfield, straight after a clean recarveRoutes(), it still flagged 4 carves
  //(worst −0.61 m, 5 m off an 8 m road's centreline) while every centreline station of all three
  //roads sat within 1–3 cm rms of the ideal. It is the right tool for "would a re-carve change
  //anything"; this is the right tool for "is the build's road on its ground".
  //
  //Reads B.ground0At (LOD-0 composed off disk + the filed ops = what the bake folds), warmed
  //first. Deck stretches are skipped: under a bridge the ground is not the road by design.
  //Resolves to rows {route, stations, rmsM, worstM, at, fellBack, provisional, stale}; `await` it.
  ALand.debug.roadFitAudit = function(opts){
    opts = opts || {};
    var PS = ALand.runtime.terrain && ALand.runtime.terrain.PathSolve;
    if(!B.director || !PS || !B.routeDefs || !B._ensureRouteSolve) return Promise.resolve(null);
    function collect(){
      var defs = B.allRouteDefsById(), out = [], id;
      for(id in defs) if(defs.hasOwnProperty(id)){
        var e = B._ensureRouteSolve(defs[id]);
        if(e && e.solve && e.solve.x && e.solve.x.length) out.push({id: id, sv: e.solve});
      }
      return out;
    }
    function nextFrame(){
      return new Promise(function(r){ (typeof requestAnimationFrame === 'function' ? requestAnimationFrame : setTimeout)(r); });
    }
    //⚠⚠ MEASURE THE SETTLED SOLVE, NOT THE FIRST ONE. At boot a road is first solved against
    //whatever COARSE ground is resident, and _ensureRouteSolve re-solves it once its lod-0
    //corridor has been fetched (a fresh solve object). A check run then measured route-2 at rms
    //0.96 m / worst 3.87 m — the provisional solve — against ground that was correct from the
    //first frame; the settled solve fits to 4.6 cm. So: wait for the terrain, warm every
    //corridor, re-ask for the solves, and go round again until none of them changes. If they
    //never settle, rows come back `provisional` and are never called stale.
    var settled = false, list = [];
    function round(n){
      var before = collect();
      var c = Promise.resolve();
      before.forEach(function(r){
        c = c.then(function(){ return B.ensureGround0Along(r.sv.x, r.sv.z, 1); });
      });
      return c.then(nextFrame).then(nextFrame).then(function(){
        list = collect();
        var moved = list.length !== before.length || list.some(function(r, i){ return r.sv !== before[i].sv; });
        if(!moved) return true;
        return n > 1 ? round(n - 1) : false;
      });
    }
    var chain = Promise.resolve(opts.noWait ? true : B.whenTerrainSettled(opts.timeoutMs || 60000))
      .then(function(ok){ return round(5).then(function(stable){ settled = !!ok && stable; }); });
    return chain.then(function(){
      var rows = [];
      for(var k = 0; k < list.length; k++){
        var sv = list[k].sv, off = PS.surfaceOffsetAt(sv), deck = PS.bridgeWeight(sv),
            trough = PS.troughDepthAt(sv);
        B.resetGround0Stats();
        var n = 0, sq = 0, worst = 0, at = null;
        for(var i = 0; i < sv.x.length; i++){
          var s = sv.s[i];
          if(deck(s) < 0.999) continue;
          var g = B.ground0At(sv.x[i], sv.z[i], NaN);
          if(!(g === g)) continue;
          var r = g - (sv.y[i] + off(s) - trough(s));
          n++; sq += r * r;
          if(Math.abs(r) > Math.abs(worst)){ worst = r; at = [sv.x[i], sv.z[i]]; }
        }
        if(!n) continue;
        var rms = Math.sqrt(sq / n);
        rows.push({route: list[k].id, stations: n, rmsM: rms, worstM: worst, at: at,
                   fellBack: B._ground0Stats.fallback | 0, provisional: !settled,
                   stale: settled && (rms > B.ROAD_FIT.rmsM || Math.abs(worst) > B.ROAD_FIT.worstM)});
      }
      if(!opts.quiet){
        if(console.table) console.table(rows.map(function(r){
          return {route: r.route, stations: r.stations, rms: r.rmsM.toFixed(3) + ' m',
                  worst: (r.worstM >= 0 ? '+' : '') + r.worstM.toFixed(3) + ' m',
                  at: r.at ? r.at[0].toFixed(0) + ', ' + r.at[1].toFixed(0) : '-',
                  fellBack: r.fellBack, provisional: r.provisional};
        }));
        console.log('[a-faraway-land] roadFitAudit: ground − (solve.y + surfaceOffset) under every road ' +
                    'station, off LOD-0 authoring ground. ~0 = a compiled build draws each road ' +
                    'on its ground. `fellBack` > 0 means some stations read a coarser tile.');
      }
      return rows;
    });
  };
  B.roadFitAudit = ALand.debug.roadFitAudit;

  //WHEN IS A ROAD "STALE"? One definition, read by roadFitAudit's `stale`, compile's gate and both
  //Re-carve buttons. Set from greenfield's two measured states: STALE (carves filed before the
  //Aug 31 rule fixes) route-2 was rms 0.94 m / worst 3.45 m; FRESH (straight after
  //recarveRoutes) the worst road is rms 0.046 m / worst 0.24 m — and that 0.24 m sits 3–4 m out
  //from a junction centre, where the arm's carve blends into the junction disc (the centres fit to
  //a centimetre). rms catches a road that is off along its length; the worst-case cap catches one
  //bad stretch. Both leave a wide gap either side. A 15 cm worst-case gate flagged that seam on a
  //correct build.
  B.ROAD_FIT = { rmsM: 0.10, worstM: 0.5 };

  //Resolves once the terrain has caught up with its op log: no fold scheduled or running, no
  //junction discs waiting on one (_syncJunctionCarves defers those until the fold lands, and filing
  //them schedules ANOTHER fold), and no visible grid op still waiting on its data (_groundGaps —
  //noise fields and delta assets arrive asynchronously after boot). Idle for a few consecutive
  //frames, because each of those hands off to the next on a requestAnimationFrame. Resolves false
  //on timeout rather than hanging a button forever.
  B.whenTerrainSettled = function(timeoutMs){
    var limit = Date.now() + (timeoutMs > 0 ? timeoutMs : 120000), quiet = 0;
    var tick = (typeof requestAnimationFrame === 'function')
      ? requestAnimationFrame : function(f){ return setTimeout(f, 16); };
    return new Promise(function(resolve){
      (function poll(){
        if(LBP._pending || LBP._foldRunning || LBP._pendingJunctionSync || LBP._groundGaps()) quiet = 0; else quiet++;
        if(quiet >= 3) return resolve(true);
        if(Date.now() > limit) return resolve(false);
        tick(poll);
      })();
    });
  };

  //THE BUTTON. Re-cut every road to the current rules (one undo step), wait for the ground to
  //settle, then check that each road now sits on it. Writes nothing to disk — Save stays the
  //user's call. Resolves {recarved, settled, rows, stale}.
  B.fixRoads = function(){
    if(!B.recarveRoutes) return Promise.reject(new Error('route carving is not loaded'));
    var out = {recarved: 0, settled: false, rows: null, stale: []};
    return Promise.resolve(B.recarveRoutes())
      .then(function(n){ out.recarved = n | 0; return B.roadFitAudit({quiet: true}); })
      .then(function(rows){
        out.rows = rows || [];
        out.settled = !out.rows.some(function(r){ return r.provisional; });
        out.stale = out.rows.filter(function(r){ return r.stale; });
        return out;
      });
  };

  //ALand.debug.carvePoint(x, z) — EVERY TERM THAT DECIDES THE GROUND AT ONE POINT.
  //
  //carveAudit says which carve will move and by how much; this says why. The scheme is that the
  //ground is cut EXACTLY ONCE: inside a junction's region the arms' carves ramp to zero and the
  //junction's own carve does the whole cut, and the two weights sum to 1 across the feather. If
  //that ever stops holding — an arm's FILED grid still cutting ground its mask now gives away,
  //say — then the junction's carve is computed against a surface something else already lowered,
  //and each re-bake claims the same metres again. `mask now` against `contributes` is that check:
  //a route with a zero mask here and a non-zero contribution is a stale grid, and the difference
  //is the ratchet.
  //⚠ ASYNC for the same reason carveAudit is: it reports the ground the SOLVE reads, and on a
  //cold cache that would be the resident read wearing the solve ground's label.
  //`await ALand.debug.carvePoint(x, z)`.
  ALand.debug.carvePoint = function(x, z){
    return B.ensureGround0(x - 1, z - 1, x + 1, z + 1)
      .then(function(){ return _carvePointNow(x, z); },
            function(){ return _carvePointNow(x, z); });
  };
  function _carvePointNow(x, z){
    var d = B.director;
    if(!d || !B.layers){ console.warn('[a-faraway-land] carvePoint: no director'); return null; }
    var PJ = ALand.runtime.terrain && ALand.runtime.terrain.PathJunction;
    var LRep = ALand.runtime.layers.LayerReplay;
    var vr = ALand.core.heightEncoding(d.mapJson), vScale = (vr[1] - vr[0]) || 1;
    var assets = LBP._allRouteCarveAssets();
    var lod = d.residentLodAt ? d.residentLodAt(x, z) : 0;
    var macro = d.getHeightAt(x, z);
    //⚠ TWO GROUNDS, AND THEY ARE NOT THE SAME QUESTION. `macro` is what you are LOOKING at —
    //the finest resident tile, box-filtered wherever the camera has not been. `ground0` is what
    //the carve SOLVES against: the LOD-0 tile, composed off disk. Where they differ, that
    //difference is the metres a re-bake would move the ground if the solve read `macro` —
    //which is exactly the bug B.ground0At exists to close, so seeing a gap here is expected
    //and is not itself a fault.
    B.resetGround0Stats();
    var ground0 = B.ground0At(x, z, NaN);
    var g0Fell = B._ground0Stats.fallback > 0;
    var junctions = (B._routeJunctions && B._routeJunctions()) || [];

    //What each filed carve is contributing here, and — for a route — what weight its mask says
    //it should be carrying at this point at all.
    var rows = [], sum = 0;
    for(var a = 0; a < assets.length; a++){
      var A = assets[a], id = A._alandRouteId || ('#' + a);
      //At LOD 0, because that is the lattice ground0 reads and the two must stay inverses.
      var dv = LRep.appliedDeltaAt(d, A, x, z, 1, 0) * vScale;
      sum += dv;
      var maskNow = '-';
      if(PJ && id.indexOf(LBP.JUNCTION_CARVE_PREFIX) !== 0){
        var mf = PJ.mask(id, junctions);
        maskNow = mf ? mf(x, z).toFixed(3) : '1.000 (meets nothing)';
      }
      rows.push({ carve: id, contributes: dv.toFixed(3) + ' m', 'mask now': maskNow,
                  suspect: (PJ && id.indexOf(LBP.JUNCTION_CARVE_PREFIX) !== 0 && Math.abs(dv) > 0.05 &&
                            maskNow !== '-' && parseFloat(maskNow) < 0.05)
                           ? '⚠ CUTS GROUND ITS MASK GAVE AWAY' : '' });
    }
    var pre = (ground0 === ground0 ? ground0 : macro) - sum;
    if(console.table) console.table(rows); else console.log(rows);

    //Every junction that reaches this point: what surface it is cutting to, and what that costs
    //from the recovered pre-carve ground versus from the ground as it stands.
    var jrows = [];
    for(var j = 0; j < junctions.length; j++){
      var jn = junctions[j];
      var over = PJ.outsideBy(jn, x, z);
      var feather = (jn.featherM != null ? jn.featherM : 2);
      if(over > feather) continue;
      var off = LBP._junctionSurfaceOffset(jn);
      var target = PJ.heightAt(jn, x, z) + off;
      var t = 1;
      if(over > 0){ var u = 1 - over / feather; t = u * u * (3 - 2 * u); }
      //What the junction's own FILED carve is contributing right here, so the two can be read
      //against each other: if `cut from pre` and `filed` disagree by metres while `pre` is
      //steady, it is the junction's PLANE that moved since the carve was filed, not the ground.
      var mine = null;
      for(var q = 0; q < assets.length; q++){
        if(assets[q]._alandRouteId === LBP.JUNCTION_CARVE_PREFIX + jn.id) mine = assets[q];
      }
      var filedHere = mine ? LRep.appliedDeltaAt(d, mine, x, z, 1, lod) * vScale : null;
      //And how far each arm's own roadbed sits from the height they were made to agree on: the
      //same `drop` junctionReport prints. A junction whose arms never came to meet it is cutting
      //ground toward a plane no road actually uses.
      var drop = 0;
      for(var ai = 0; ai < jn.arms.length; ai++){
        var e2 = Math.abs(jn.y - jn.arms[ai].y);
        if(e2 > drop) drop = e2;
      }
      jrows.push({ junction: jn.id, outsideBy: over.toFixed(2) + ' m', weight: t.toFixed(3),
                   'plane y': jn.y.toFixed(3) + ' m', 'arm drop': drop.toFixed(2) + ' m',
                   surface: target.toFixed(3) + ' m',
                   'cut from pre': ((target - pre) * t).toFixed(3) + ' m',
                   filed: filedHere == null ? '(not filed)' : filedHere.toFixed(3) + ' m',
                   'cut from live': ((target - macro) * t).toFixed(3) + ' m' });
    }
    if(jrows.length){ if(console.table) console.table(jrows); else console.log(jrows); }

    console.log('[a-faraway-land] carvePoint ' + x.toFixed(1) + ', ' + z.toFixed(1) +
      ': live ground ' + macro.toFixed(3) + ' m (read off lod ' + lod + '), SOLVE ground ' +
      (ground0 === ground0 ? ground0.toFixed(3) + ' m' : 'NO TILE') +
      (g0Fell ? ' ⚠ (lod-0 tile not warm — this fell back to the resident read, which is the bug)'
              : ' (lod 0)') +
      (ground0 === ground0 && Math.abs(ground0 - macro) > 0.01
        ? ', a ' + (ground0 - macro).toFixed(3) + ' m gap between what you see and what the carve ' +
          'solves against — expected wherever the render cache is coarse here'
        : '') +
      '. Filed carves sum to ' + sum.toFixed(3) + ' m, so the recovered PRE-CARVE ground is ' +
      pre.toFixed(3) + ' m. ' +
      'A junction re-solve cuts from the PRE-CARVE figure — so if an arm is still contributing ' +
      'metres here while its mask reads 0, those metres get cut a second time, every bake.' +
      ((LBP._pending || LBP._foldRunning)
        ? '  ⚠ A FOLD IS IN FLIGHT: the ground is behind its own op log, so `pre` is provisional.'
        : ''));
    return { macro: macro, lod: lod, ground0: ground0, ground0FellBack: g0Fell,
             sum: sum, pre: pre, carves: rows, junctions: jrows };
  }
  B.carvePoint = ALand.debug.carvePoint;

  //ALand.debug.tileAudit(x, z)  — IS THE GROUND ON SCREEN THE GROUND THE OP LOG DESCRIBES?
  //
  //Every report so far has taken the loaded terrain as the truth and asked whether the roads sit
  //on it correctly. This asks the other question, and it is the one behind "just the bake did
  //this": rebuild the tile under a point from PRISTINE bytes plus the journal plus every visible
  //grid — the exact composition composeCoherentHeightTile uses for a tile that is not resident,
  //and therefore the composition the bake itself exports — and compare it with the tile that is
  //actually loaded.
  //
  //⚠ THE FAILURE THIS IS FOR. `tiles/height` holds the LAST BAKE'S OUTPUT (pristine + Σδ), while
  //`tiles/height-src` holds the write-once pristine copy. A tile that streams in from the baked
  //pyramid and then has the journal and the carve grids applied on top carries every edit TWICE:
  //a road cut five metres deep renders ten metres deep, and its shoulder — still only two metres
  //wide — becomes a vertical wall. There is a boot repair for the load-time version of this race
  //(_repristineHeightTiles); a tile that re-streams around a BAKE, mid-session, is the same race
  //with no such sweep. `live − rebuilt ≈ −(the carve)` at a road is that, and `pristine` names
  //which source answered, which is the thing to fix.
  ALand.debug.tileAudit = function(x, z, opts){
    opts = opts || {};
    var d = B.director;
    if(!d || !d._ready){ console.warn('[a-faraway-land] tileAudit: no director'); return null; }
    var tileMath = ALand.core.tileMath, src = d.heightSource;
    var lod = opts.lod != null ? opts.lod : (d.residentLodAt ? d.residentLodAt(x, z) : 0);
    if(lod == null){ console.warn('[a-faraway-land] tileAudit: nothing resident at ' + x + ', ' + z); return null; }
    var tp = { x: 0, y: 0 };
    tileMath.worldToTileInto(x, z, lod, src.tileSize, tp);
    var id = tileMath.tileId(lod, tp.x, tp.y);
    var live = d.heightCache.get(id);
    if(!live || !live.data){ console.warn('[a-faraway-land] tileAudit: tile ' + id + ' is not loaded'); return null; }
    var vr = ALand.core.heightEncoding(d.mapJson), vScale = (vr[1] - vr[0]) || 1;
    var ts = src.tileSize;

    //The same pristine ladder composeCoherentHeightTile walks, reported rather than assumed —
    //which source answered is half the finding.
    var snap = d._compBase && d._compBase[id];
    var got;
    if(snap && snap.length === ts * ts){
      got = Promise.resolve({ data: snap.slice(), from: '_compBase (this session\'s pre-edit snapshot)' });
    } else {
      var hasSrc = B.hasPristineHeight(lod, tp.x, tp.y) === true;
      var url = hasSrc ? B.projectUrl('tiles/height-src/' + lod + '/' + tp.x + '_' + tp.y + '.png')
                       : d._urlForTile('height', lod, tp.x, tp.y);
      got = ALand.runtime.streaming.decodeHeightmapPng(url).then(function(res){
        if(res.texture && res.texture.dispose) res.texture.dispose();
        return { data: res.data, from: (hasSrc ? 'tiles/height-src' : 'tiles/height ⚠ NO PRISTINE COPY — ' +
                 'if this world has been baked, these bytes ALREADY CONTAIN the edits') };
      });
    }
    return got.then(function(pris){
      var rebuilt = LBP._composeHeightTileFromPristine(
        { data: pris.data, width: ts, height: ts, lod: lod, x: tp.x, y: tp.y }, id);
      var lo = Infinity, hi = -Infinity, worst = 0, wi = -1, n = 0;
      for(var i = 0; i < live.data.length; i++){
        var dv = (live.data[i] - rebuilt.data[i]) * vScale;
        if(dv < lo) lo = dv; if(dv > hi) hi = dv;
        if(Math.abs(dv) > Math.abs(worst)){ worst = dv; wi = i; }
        if(Math.abs(dv) > 0.01) n++;
      }
      var lws = ts * (1 << lod), wpp = lws / (ts - 1);
      var wx = tp.x * lws + (wi % ts) * wpp, wz = tp.y * lws + ((wi / ts) | 0) * wpp;
      var out = {
        tile: 'lod ' + lod + ' / ' + tp.x + ', ' + tp.y,
        pristine: pris.from,
        'live − rebuilt': lo.toFixed(3) + ' … ' + hi.toFixed(3) + ' m',
        worst: worst.toFixed(3) + ' m at ' + wx.toFixed(0) + ', ' + wz.toFixed(0),
        'texels off by >1cm': n + ' of ' + live.data.length +
                              ' (' + Math.round(n / live.data.length * 100) + '%)'
      };
      console.table ? console.table([out]) : console.log(out);
      console.log('[a-faraway-land] tileAudit: the loaded tile minus the same tile rebuilt from pristine ' +
        'bytes + journal + every visible grid — which is what the BAKE exports. Zero means the ' +
        'screen and the op log agree. A band of negative metres along a road means the carve is ' +
        'in there TWICE: the tile streamed from tiles/height (which holds the last bake\'s output) ' +
        'and then had the grids applied on top again. Fly to `worst` to see it.' +
        ((LBP._pending || LBP._foldRunning) ? '  ⚠ A FOLD IS IN FLIGHT — re-run once it settles.' : ''));
      return out;
    }, function(err){
      console.warn('[a-faraway-land] tileAudit: could not read the pristine tile:', err);
      return null;
    });
  };
  B.tileAudit = ALand.debug.tileAudit;

  //ALand.debug.recarveRoutes()  — re-cut every road to the CURRENT rules, once.
  //
  //A route's carve is only re-filed when that route is edited or a junction moves its bed. So a
  //world carved under older rules keeps those grids indefinitely: the roads look settled, every
  //junction reports `drop 0.00 m`, and the ground beside them is still shaped the old way. It
  //shows up as carveAudit `drift` on the ROUTE rows — the metres the next bake would move — while
  //the junction rows sit at 0.0000, and as junctionReport `under` going positive at exactly the
  //junctions whose arms drifted, because the cap rides the live ground and the live ground is
  //whatever the arms last cut.
  //
  //This re-files every route in ONE undo group and then re-agrees and re-cuts the crossings, so
  //the whole network lands on one set of rules. Verify with carveAudit: every row should come back
  //to ~0 drift afterwards, and that is the check, not this function's own say-so.
  //⚠ ASYNC NOW, and it has to be: a road is solved against LOD-0 ground fetched off disk, not
  //against whatever the camera left in the render cache, so the corridors have to be warm before
  //anything is cut. `await ALand.debug.recarveRoutes()`.
  ALand.debug.recarveRoutes = function(){
    var d = B.director;
    if(!d || !B.layers || !B.routeDefs){ console.warn('[a-faraway-land] recarveRoutes: no director'); return Promise.resolve(0); }
    var defs = B.allRouteDefsById(), ids = [], id;
    for(id in defs) if(defs.hasOwnProperty(id)) ids.push(id);
    if(!ids.length){ console.log('[a-faraway-land] recarveRoutes: no routes.'); return Promise.resolve(0); }
    //Agree on the heights FIRST, so every carve is cut to a settled bed rather than to one that
    //the junction pass is about to move. (The settle solves against the ground too, so it runs
    //again below once the corridors are warm — the second pass is cheap and it is the one that
    //counts.)
    LBP._settleJunctions();
    return _warmRouteCorridors(ids).then(function(warmed){
      return _recarveRoutesNow(ids, warmed);
    });
  };

  //Warm the LOD-0 ground under every named route's corridor.
  function _warmRouteCorridors(ids){
    var defs = B.allRouteDefsById(), chain = Promise.resolve(0), total = 0;
    ids.forEach(function(id){
      chain = chain.then(function(){
        var def = defs[id];
        if(!def) return 0;
        var e = B._ensureRouteSolve(def);
        if(!e || !e.solve) return 0;
        var P = e.solve.params || {};
        var reach = (P.widthM || 3) / 2 + 1 +
                    Math.max(0.01, P.shoulderM != null ? P.shoulderM : (P.featherM != null ? P.featherM : 2)) + 2;
        return B.ensureGround0Along(e.solve.x, e.solve.z, reach);
      }).then(function(n){ total += (n || 0); return total; });
    });
    return chain;
  }

  function _recarveRoutesNow(ids, warmed){
    var defs = B.allRouteDefsById();
    //Re-settle on the ground we now have: the first settle ran against whatever was resident.
    var rounds = LBP._settleJunctions();
    B.resetGround0Stats();
    var group = null, n = 0;
    //One group so the whole re-cut is a single Ctrl+Z, and the cascade guard is on because we
    //are already re-carving everything — letting each commit dirty its neighbours would just
    //re-file the same roads again behind us.
    LBP._carveCascading = true;
    try {
      for(var i = 0; i < ids.length; i++){
        var def = defs[ids[i]];
        var e = B._ensureRouteSolve(def);
        if(!e || !e.solve) continue;
        _commitRouteCarve(def, e, group);
        n++;
      }
    } finally { LBP._carveCascading = false; }
    //And the discs, which wait for the fold (see _syncJunctionCarves).
    LBP._syncJunctionCarves(group);
    var st = B._ground0Stats;
    console.log('[a-faraway-land] recarveRoutes: re-cut ' + n + ' route(s) to the current rules ' +
      '(fetched ' + warmed + ' NEW lod-0 tile(s) — 0 is normal, carveAudit warms the same ' +
      'corridors; junction heights settled in ' + rounds + ' round(s)); ' +
      'the crossings follow once the fold lands. Anchor tail ' +
      ((B._settleTail && B._settleTail.m !== Infinity) ? (B._settleTail.m * 1000).toFixed(1) + ' mm' : 'n/a') +
      '. Ground read: ' + st.lod0 + ' sample(s) off lod 0, ' +
      st.fallback + ' fell back' +
      (st.fallback ? ' (worst lod ' + st.worstFallbackLod + ') ⚠ those stretches are still solved ' +
                     'against box-filtered ground' : '') + '. ' +
      'Re-run `await ALand.debug.carveAudit()` when it settles — every row should read ~0 drift, ' +
      'and junctionReport\'s `under` should come back to ~0 wherever the arms were the cause.');
    return n;
  }
  B.recarveRoutes = ALand.debug.recarveRoutes;

  //The same report under the editor's own namespace. `ALand.debug` is shared with the runtime
  //modules and is the documented home, but ALandEditor is what is already in reach in an editor
  //console — and a diagnostic nobody can find is a diagnostic that does not exist.
  B.junctionReport = ALand.debug.junctionReport;

  //Every OTHER route's carve weight (PathSolve.carveWeight), junction masks included, so
  //rasterizeCarve can SHARE a point rather than cutting it once per road that reaches it.
  //
  //⚠ Without this two crossing roads each subtract the whole difference to their own bed and the
  //deltas ADD: measured 2.37 m of ground cut below BOTH roadbeds eight metres from a shallow
  //crossing. The over-cut region is the lens where the corridors overlap, which at a shallow
  //angle is long and elliptical — the "weird ellipse" Dante was smoothing out by hand.
  function _carvePeersFor(pathId){
    var PS = ALand.runtime.terrain && ALand.runtime.terrain.PathSolve;
    if(!PS || !PS.carveWeight || !B.routeDefs) return null;
    var defs = B.allRouteDefsById(), out = [];
    for(var id in defs){
      if(!defs.hasOwnProperty(id) || id === pathId) continue;
      var e = B._ensureRouteSolve(defs[id]);
      if(!e || !e.solve) continue;
      out.push(PS.carveWeight(e.solve, { gridSpacing: 1, mask: LBP._routeJunctionMask(id) }));
    }
    return out.length ? out : null;
  }
  //⚠ THE SHARE IS ONLY RIGHT IF BOTH SIDES KNOW ABOUT IT. Road A carved with B as a peer takes
  //half the lens; if B's own grid is a stale one that still takes all of it, the pair sum to 1.5
  //and the ground is over-cut by half instead of by all. So a carve that lands on ground another
  //route also reaches makes that route dirty, and phase A re-cuts it in the same commit.
  //`_carveCascading` stops the favour being returned forever: the re-cut routes do not re-dirty
  //the one that asked.
  LBP._carveCascading = false;
  function _dirtyOverlappingRoutes(pathId, solve){
    var PS = ALand.runtime.terrain && ALand.runtime.terrain.PathSolve;
    if(LBP._carveCascading || !PS || !PS.carveWeight || !solve || !B.routeDefs) return;
    var mine = PS.carveWeight(solve, { gridSpacing: 1 }).aabb;
    var defs = B.allRouteDefsById();
    for(var id in defs){
      if(!defs.hasOwnProperty(id) || id === pathId) continue;
      var e = B._routeSolves[id];
      if(!e || !e.solve) continue;
      var box = PS.carveWeight(e.solve, { gridSpacing: 1 }).aabb;
      if(box.maxX < mine.minX || box.minX > mine.maxX ||
         box.maxZ < mine.minZ || box.minZ > mine.maxZ) continue;
      (B._anchorDirty || (B._anchorDirty = {}))[id] = true;
    }
  }

  //⚠⚠ ONE OPTION SET FOR A ROUTE'S CARVE, AND IT HAS TO BE ONE FUNCTION, NOT ONE COMMENT.
  //The old code said "carveAudit RE-RUNS THIS CALL — change the options here and change
  //resolveCarve with them, or the audit measures a carve nobody bakes", and then the two drifted
  //anyway: the bake passed `peers` and the audit did not. `peers` is what makes two overlapping
  //corridors SHARE a cut instead of each subtracting the whole difference (the 3.96 m double-cut
  //lens), so an audit without it re-solves a deeper carve than the one on disk and reports the
  //difference as drift — concentrated in the overlap lens, i.e. exactly around the junctions,
  //which is precisely where a real fault would show too. Measured in Dante's world: −1.31 m and
  //−1.33 m of "drift" on the two routes that meet others, with `over1cm` at 1-7%, on carves that
  //had just been re-cut. Two callers, one function; there is nothing left to keep in step.
  //
  //The junction mask belongs here too, and it must be the SAME mask the ribbon paint uses: the
  //disc a junction owns has to be cut once and painted once, by the junction. Cut it per-arm and
  //a crossing sinks twice; paint it per-arm and the shapes disagree.
  function _routeCarveOpts(pathId){
    return {
      sampleHeight: LBP._routeGroundSampler(pathId), gridSpacing: 1,
      mask: LBP._routeJunctionMask(pathId),
      peers: _carvePeersFor(pathId)
    };
  }

  //Rasterize + file one route's carve. `group` ties the op to the route's path op so a
  //single undo reverts vector + terrain together. An entry with no solve (route deleted)
  //files a null-bake supersede — the previous carve stops folding.
  function _commitRouteCarve(def, solveEntry, group){
    var PS = ALand.runtime.terrain && ALand.runtime.terrain.PathSolve;
    var d = B.director, size = B.getWorldSize();
    if(!PS || !d || !size) return;
    var layerId = LBP._ensureRouteCarveLayer();
    var payload = { routeId: def.pathId, bakeId: null };
    //What the sampler had to fall back on, measured across THIS rasterize (see the note on
    //_armGroundRecarve). Snapshot, not reset: a caller may be measuring a whole batch.
    var st = B._ground0Stats, fell0 = st.fallback, nan0 = st.nan;
    if(solveEntry && solveEntry.solve){
      var vr = ALand.core.heightEncoding(d.mapJson);
      var vScale = (vr[1] - vr[0]) || 1;
      var grid = PS.rasterizeCarve(solveEntry.solve, _routeCarveOpts(def.pathId));
      //⚠ A HOLE IS NOT GROUND. ground0At was asked with miss = NaN precisely so this could
      //not quietly become getHeightAt's default of 0 m — a carve solved against that digs the
      //road down to sea level through terrain nobody has loaded. Refuse; the route keeps
      //whatever carve it had and the arm below re-files it once the ground is in.
      if(st.nan > nan0){
        console.warn('[a-faraway-land] route ' + def.pathId + ': ' + (st.nan - nan0) + ' ground sample(s) ' +
                     'found NO tile at any lod — carve NOT filed. Re-run once the world is loaded ' +
                     '(`await ALand.debug.recarveRoutes()`).');
        _armGroundRecarve(def.pathId, group, solveEntry.solve);
        return;
      }
      for(var i = 0; i < grid.delta.length; i++) grid.delta[i] /= vScale;   //world m → normalized height
      payload.bakeId = B._storeGridAsset({
        delta: grid.delta, w: grid.w, h: grid.h, worldX: size[0], worldZ: size[1],
        originX: grid.originX, originZ: grid.originZ, spanX: grid.spanX, spanZ: grid.spanZ
      }, 'route');
      payload.region = { originX: grid.originX, originZ: grid.originZ, spanX: grid.spanX, spanZ: grid.spanZ };
    }
    var op = L.Operation({ layerId: layerId, kind: 'bake', toolId: 'route', group: (group != null ? group : null),
                           params: def.params || {}, payload: payload });
    B.layers.appendLayerOp(layerId, op);
    //Its ground is now cut to the junction heights it was solved with (routes.js _cutTo).
    if(B._routeCutToNow) B._routeCutToNow(def.pathId);
    if(solveEntry && solveEntry.solve){
      _dirtyOverlappingRoutes(def.pathId, solveEntry.solve);
      //Provisional if any sample fell through to the finest-RESIDENT read: that is a road cut
      //into a box-filtered hill, which is the bug this whole path exists to stop. Warm the
      //corridor and re-file into the same undo group.
      if(st.fallback > fell0) _armGroundRecarve(def.pathId, group, solveEntry.solve);
    }
    LBP._afterDeltaCommit();
  }

  //⚠ A CARVE FILED AGAINST GROUND THAT WAS NOT WARM IS PROVISIONAL, AND SAYING SO IS NOT
  //ENOUGH — a world's shape must not depend on how long the user waited. So: file it (the
  //gesture stays responsive), fetch the corridor's LOD-0 tiles, and re-file into the SAME undo
  //group when they land. Exactly the shape _pendingJunctionSync uses for the discs, and for the
  //same reason: a reading taken before the world agrees with itself is not a reading.
  //Once per route per commit — the retry itself must find the ground warm, and if it somehow
  //does not, one warning beats an unbounded loop.
  var _groundRecarving = {};
  function _armGroundRecarve(pathId, group, solve){
    if(_groundRecarving[pathId] || !solve) return;
    var P = solve.params || {};
    var halfW = (P.widthM || 3) / 2;
    var feather = Math.max(0.01, P.shoulderM != null ? P.shoulderM : (P.featherM != null ? P.featherM : 2));
    var reach = halfW + 1 + feather + 2;          //+plateau (one 1 m cell) +pad, as rasterizeCarve sizes it
    _groundRecarving[pathId] = true;
    B.ensureGround0Along(solve.x, solve.z, reach).then(function(n){
      try {
        var def = B.allRouteDefsById()[pathId];
        if(!def) return;
        var e = B._routeSolves[pathId];
        if(e) e.stale = true;                     //the ground moved under it; re-solve on the new one
        e = B._ensureRouteSolve(def);
        if(!e || !e.solve) return;
        var st = B._ground0Stats, fell = st.fallback;
        _commitRouteCarve(def, e, group);
        if(st.fallback > fell){
          console.warn('[a-faraway-land] route ' + pathId + ' still read non-LOD-0 ground after warming ' +
                       n + ' tile(s) — its carve is provisional. `await ALand.debug.carveAudit()` `ground` ' +
                       'says how much of it, and recarveRoutes() re-cuts once the tiles are readable.');
        }
        LBP._syncJunctionCarves(group);
      } finally { delete _groundRecarving[pathId]; }
    }, function(){ delete _groundRecarving[pathId]; });
  }
})();
