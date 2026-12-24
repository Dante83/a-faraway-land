//layer-bridge/routes.js — Route solve cache and route carve (terrain shaping).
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
  LBP._allRouteCarveAssets = _allRouteCarveAssets;
  LBP._boundarySig = _boundarySig;
  LBP._ensureRouteCarveLayer = _ensureRouteCarveLayer;
  LBP._fileJunctionCarves = _fileJunctionCarves;
  LBP._junctionSurfaceOffset = _junctionSurfaceOffset;
  LBP._routeGroundSampler = _routeGroundSampler;
  LBP._routeJunctionMask = _routeJunctionMask;
  LBP._settleJunctions = _settleJunctions;
  LBP._spansSig = _spansSig;
  LBP._syncJunctionCarves = _syncJunctionCarves;

  //True while a road change is being filed (route-filing.js sets it, _syncJunctionCarves' drain clears it).
  LBP._routeChange = false;

  //--- route solve cache -------------------------------------------------------
  //PathSolve runs are cached per pathId keyed by a geometry+params signature, so plan
  //building (texture fold), the overlay, and node drags don't re-solve unchanged routes.
  B._routeSolves = B._routeSolves || {};
  //THE BALLAST TROUGH a mesh-kit route carves under itself (PathSolve troughM), derived — not
  //authored — from two things the def does not hold:
  //  width  the kit's widest piece as DRAWN (bounds × the asset's own scale, which
  //         RouteMeshBuilder applies), ending TROUGH_EDGE_M inside the ballast's outer edges so
  //         the cut never shows past the mesh;
  //  depth  half the deepest material relief in the world (displacement is zero-mean, so half of
  //         it rises above the heightfield) + the route's own sink + TROUGH_CLEAR_M. A railway's
  //         ballast is a slab a few cm thick between the rails (starry-desert's: 4-9 cm), and
  //         sunk 12 cm into flat ground it was simply below it — the sand showed through.
  //null for a painted route or a kit with nothing measurable: no trough, exactly as before.
  var TROUGH_EDGE_M = 0.15, TROUGH_FEATHER_M = 0.5, TROUGH_CLEAR_M = 0.05, TROUGH_MAX_M = 0.4;
  //The kit's widest surface piece as DRAWN (bounds × the asset's own scale), metres, or 0.
  function _routeKitWidth(p){
    if(!p || p.surface === 'texture' || !p.kitId || !B.pathKits || !B.objects) return 0;
    var kit = B.pathKits.getKit(p.kitId);
    if(!kit || !kit.pieces) return 0;
    var w = 0;
    for(var i = 0; i < kit.pieces.length; i++){
      var pc = kit.pieces[i];
      //Bridge decks fly (the carve skips their spans) and piers stand under them.
      if(pc.state === 'bridge' || pc.role === 'pier') continue;
      var a = B.objects.getAsset(pc.assetId);
      if(!a || !a.size) continue;
      var sc = (a.config && a.config.scale) || 1;
      if(a.size.x * sc > w) w = a.size.x * sc;
    }
    return w;
  }
  B._routeKitWidth = _routeKitWidth;
  //A kit's road pieces are SOLID seen from above when they cover at least this much of their
  //plan rectangle. Below it they are stones with gaps, and a trough under them is a visible pit.
  var TROUGH_SOLID_COVER = 0.9;
  //The least plan coverage among the kit's road pieces (RouteMeshBuilder.topCoverageFor), or
  //null when none could be measured. Measured once per piece and REMEMBERED on the kit piece
  //(`topCoverage`, saved with objects.json): the trough is part of the route signature, so a
  //value that only appeared once the model finished loading would re-solve and re-carve every
  //road on every boot.
  function _routeKitCoverage(p){
    if(!p || p.surface === 'texture' || !p.kitId || !B.pathKits || !B.objects) return null;
    var kit = B.pathKits.getKit(p.kitId), RMB = ALand.runtime.RouteMeshBuilder;
    if(!kit || !kit.pieces) return null;
    var least = null;
    for(var i = 0; i < kit.pieces.length; i++){
      var pc = kit.pieces[i];
      if(pc.state === 'bridge' || pc.state === 'stairs' || pc.role === 'pier') continue;
      var cov = (typeof pc.topCoverage === 'number') ? pc.topCoverage : null;
      if(cov == null && RMB && RMB.topCoverageFor){
        cov = RMB.topCoverageFor(B.objects.getAsset(pc.assetId));
        if(cov != null) pc.topCoverage = cov = +cov.toFixed(3);
      }
      if(cov != null && (least == null || cov < least)) least = cov;
    }
    return least;
  }
  B._routeKitCoverage = _routeKitCoverage;
  //params.troughMode: 'auto' (default — a trough only under solid pieces), 'on', 'off'.
  function _routeTrough(p){
    var mode = (p && p.troughMode) || 'auto';
    if(mode === 'off') return null;
    if(mode === 'auto'){
      //Unmeasured (model not loaded, never measured) keeps the old behaviour: a trough.
      var cov = _routeKitCoverage(p);
      if(cov != null && cov < TROUGH_SOLID_COVER) return null;
    }
    var w = _routeKitWidth(p);
    var full = w - 2 * (TROUGH_EDGE_M + TROUGH_FEATHER_M);
    if(!(full > 0)) return null;
    var mats = (B.director && B.director.mapJson && B.director.mapJson.materials) || [], relief = 0;
    for(var m = 0; m < mats.length; m++){
      var r = mats[m] && mats[m].displacementScale;
      if(typeof r === 'number' && r > relief) relief = r;
    }
    var depth = Math.min(TROUGH_MAX_M, relief / 2 + (p.sinkM || 0) + TROUGH_CLEAR_M);
    return { troughM: +depth.toFixed(3), troughWidthM: +full.toFixed(3), troughFeatherM: TROUGH_FEATHER_M };
  }
  B._routeTrough = _routeTrough;

  function _routeSig(def){
    //Joins are part of the signature now: they decide where junctions land, junctions trim
    //the ribbon and the carve, so a route whose joins changed must re-solve and re-file even
    //when its own points did not move.
    //Junction height anchors are part of the signature: they are an input to the roadbed, so a
    //route whose junction moved (or appeared) has to re-solve even though its own points did
    //not budge. This is also what drives the junction pass's second round to completion.
    var s = (def.curve || 'curve') + (def.closed ? ':loop' : '') +
            ';j' + JSON.stringify(def.joins || null) +
            ';a' + JSON.stringify((B._routeAnchors && B._routeAnchors[def.pathId]) || null) + ';';
    var pts = def.points || [];
    for(var i = 0; i < pts.length; i++) s += pts[i].x.toFixed(2) + ',' + (pts[i].y || 0).toFixed(2) + ',' + pts[i].z.toFixed(2) +
                                           (pts[i].sink ? '~' + pts[i].sink.toFixed(3) : '') + '|';
    //Every param is solve- or ribbon-relevant; fingerprint them all so a retarget always
    //re-solves (params are a small flat object built by _routeParams — stable key order).
    s += ';' + JSON.stringify(def.params || {});
    //The trough is derived from the kit's assets and the world's materials, neither of which is
    //in the def — so it has to be in the signature, or a wider kit piece or a deeper sand never
    //re-solves and re-carves.
    s += ';t' + JSON.stringify(_routeTrough(def.params || {}));
    return s;
  }
  //Ground sampler for a route's solve/carve: the live composite MINUS the carve delta of
  //EVERY route. Solving against already-carved ground would anchor the new roadbed to the old
  //one and creep downward on every edit; subtracting the stored deltas recovers the pre-carve
  //surface exactly (a delta IS what its carve added).
  //
  //⚠ EVERY route, not just this one. Subtracting only its own delta was correct while routes
  //were islands, and wrong the moment two of them share ground: route B solves against a
  //surface route A has already cut, sinks its bed to match, and cuts again from there — then
  //editing A reads B's cut and sinks further. Crossings ratcheted downward, a little more on
  //every edit. Junctions make shared ground the normal case rather than an accident, so the
  //sampler has to answer the question it was always meant to: what did this ground look like
  //before ANY road touched it.
  function _routeGroundSampler(routeId){
    var d = B.director;
    //Every stored route carve, this route's included. `routeId` is kept in the signature
    //because callers name the route they are solving, but the answer no longer depends on it:
    //the pre-carve surface is the same surface for everyone.
    var assets = _allRouteCarveAssets();
    if(!assets.length) return function(x, z){
      var h = B.ground0At(x, z, NaN);
      if(h !== h) B._ground0Stats.nan++;
      return h;
    };
    var vr = ALand.core.heightEncoding(d.mapJson);
    var vScale = (vr[1] - vr[0]) || 1;
    var LRep = ALand.runtime.layers.LayerReplay;
    //⚠ THIS SUBTRACTION MUST BE THE EXACT INVERSE OF THE WRITE, and for a long time it was not.
    //It read each delta grid bilinearly at (x, z) — the obvious thing, and wrong by metres. The
    //ground never received that field: applyBakeAssetToTile resampled the grid onto the TEXEL
    //LATTICE first, and getHeightAt reads that lattice back. A carve's creases do not survive
    //that resampling unchanged, so `getHeightAt − bilinear(delta)` recovers a pre-carve surface
    //with a groove down one side of the road and a ridge down the other (measured: 0.67 m on an
    //ordinary hillside), and the NEXT bake carves against that phantom. That is a re-bake moving
    //ground nobody touched. LayerReplay.appliedDeltaAt inverts the write instead, at the lod
    //getHeightAt actually answered from — see tests/test-paths/check-fixpoint.js, which bakes
    //three times and demands the same grid each time.
    //⚠⚠ BOTH HALVES READ THE LOD-0 LATTICE, AND THAT IS WHAT MAKES THEM INVERSES.
    //The subtraction was already residency-exact (appliedDeltaAt inverts the write at the lod
    //getHeightAt answered from), but the BASE TERM was `d.getHeightAt`, which answers off the
    //finest RESIDENT tile — a box-filtered derivation wherever the camera had not been. A road
    //solved against that is a road cut into a smoothed hill: measured 12-24% of a corridor off
    //by more than half a metre at lod 2, worst 3.8 m, and carveAudit had one road at
    //lod 0: 5% with drift +3.97 m while every lod-0 carve was a fixpoint. B.ground0At composes
    //the LOD-0 tile off disk instead of waiting for the camera, so the answer no longer
    //depends on where you flew — and the inversion is therefore pinned at lod 0 to match.
    return function(x, z){
      var hy = B.ground0At(x, z, NaN);
      if(hy !== hy){ B._ground0Stats.nan++; return NaN; }   //no ground: the caller must refuse
      var sub = 0;
      for(var a = 0; a < assets.length; a++){
        sub += LRep.appliedDeltaAt(d, assets[a], x, z, 1, 0);
      }
      return hy - sub * vScale;
    };
  }
  //EVERY junction in the world, resolved from the routes' `joins` records. Cached against a
  //signature of every route's shape, because the ribbon coverage rebuild asks for these per
  //tile and resolving them walks every solve.
  //
  //⚠ REENTRANCY. Building junctions needs every route SOLVED. The flag below stops a solve
  //triggered from inside the resolve from asking for the junctions it is in the middle of
  //computing. Solves themselves never depend on junctions (a junction only trims what a
  //route CARVES, never where its roadbed runs), so there is no fixed point to iterate toward.
  //The ribbon SAMPLER no longer depends on them either — a road paints through a junction,
  //and the disc's own paint is added beside it in the texture fold (PathJunction.discSampler)
  //rather than subtracted from every arm.
  var _junctionsBuilding = false;
  B._routeJunctions = function(){
    var PJ = ALand.runtime.terrain && ALand.runtime.terrain.PathJunction;
    if(!PJ || _junctionsBuilding || !B._allRouteDefs) return B._junctionCache ? B._junctionCache.list : [];
    var defs = B._allRouteDefs(), sig = '', i;
    for(i = 0; i < defs.length; i++) sig += _routeSig(defs[i].def) + '#';
    if(B._junctionCache && B._junctionCache.sig === sig) return B._junctionCache.list;

    _junctionsBuilding = true;
    var routes = [];
    try {
      for(i = 0; i < defs.length; i++){
        var def = defs[i].def;
        var e = B._ensureRouteSolve(def);
        if(!e || !e.solve) continue;
        //layerId rides along so the junction pass can treat a separate paths layer as
        //"this is its own piece of infrastructure" — an overpass, not a crossroads.
        routes.push({ pathId: def.pathId, solve: e.solve, params: def.params || {},
                      points: def.points || [], joins: def.joins || null,
                      layerId: defs[i].layerId });
      }
    } finally { _junctionsBuilding = false; }

    var list = PJ.build(routes);
    B._junctionCache = { sig: sig, list: list, solves: (function(){
      var m = {};
      for(var q = 0; q < routes.length; q++) m[routes[q].pathId] = routes[q].solve;
      return m;
    })() };

    //PASS TWO. The solves above knew nothing about junctions, so each arm arrived at its own
    //height and `list` holds the height they SHOULD share. Publishing those anchors changes
    //every incident route's signature (see _routeSig), so the next _ensureRouteSolve re-solves
    //it bending to meet the junction.
    //
    //This settles in one round rather than oscillating: once each arm lands exactly on yJ, the
    //width-weighted mean of the arms IS yJ, so the next build proposes the same anchors and
    //the signature stops moving.
    var anchors = {};
    for(i = 0; i < routes.length; i++){
      var aa = PJ.anchorsFor(routes[i].pathId, list);
      if(aa.length) anchors[routes[i].pathId] = aa;
    }
    var prevA = B._routeAnchors || {};
    B._routeAnchors = anchors;
    //Drop the solve of anything whose anchors moved (any amount: a re-solve is cheap).
    for(var k in B._routeSolves){
      if(!B._routeSolves.hasOwnProperty(k) || !B._routeSolves[k]) continue;
      if(JSON.stringify(prevA[k] || null) !== JSON.stringify(anchors[k] || null)) B._routeSolves[k].stale = true;
    }
    //RE-CUTTING THE GROUND is not cheap, and it is not the same question. A road's roadbed moved
    //because a junction anchor moved, so the terrain cut to the old one may be wrong: remember it
    //and _syncJunctionCarves re-files the carve. Without this, drawing a new road that meets an
    //existing one leaves the existing road's excavation at its old depth.
    //
    //⚠⚠ BUT ONLY FOR A MOVE A ROAD CHANGE CAUSED, AND ONLY PAST A CENTIMETRE (2026-12-01).
    //This compared against the PREVIOUS publish, by exact JSON — and the first publish of a
    //session compares against nothing, so it marked EVERY road with a junction dirty. Nothing
    //drained that until the user's first road edit, which then re-cut every such road on the
    //map to its current solve. On sunken-shores that was Dante editing route-1-740418 at
    //(525, 668) and the route-7/8 loop 150 m away being re-cut UP TO 10.1 m above the ground
    //(459 cells over 1 m; its previous carve was within ±0.85 m), routes 1-76139 / 3-257186 up
    //to 3.7 m: paint-only roads whose grade-limited beds no longer matched ground sculpted since.
    //"Whilst I'm away on some other part of the map, these other roads jump up to their blue
    //line." And the exact compare re-dirtied routes 17/18 on every later edit, from bit-level
    //wobble at their junction.
    //So: `_cutTo` is the anchor set each road's ground is cut to. Outside a road change
    //(load, the ground warming, a sculpt) a move is ABSORBED into it — the user did not ask for
    //those roads to be re-dug, and a world's shape must not depend on what they edit next. Inside
    //one (LBP._routeChange, held from the filed path op through the junction drain) a road whose
    //anchors are more than ANCHOR_SETTLE_M from what it is cut to is dirty; a carve re-bases it.
    var cutTo = B._routeCutTo || (B._routeCutTo = {});
    var during = !!LBP._routeChange;
    var ids = {};
    for(k in anchors) if(anchors.hasOwnProperty(k)) ids[k] = 1;
    for(k in cutTo) if(cutTo.hasOwnProperty(k)) ids[k] = 1;
    for(k in ids){
      if(!ids.hasOwnProperty(k)) continue;
      if(!during){ cutTo[k] = anchors[k] || null; continue; }
      if(_anchorsApart(cutTo[k] || null, anchors[k] || null) > ANCHOR_SETTLE_M){
        (B._anchorDirty || (B._anchorDirty = {}))[k] = true;
      }
    }
    return list;
  };
  //Largest height difference (m) between two anchor lists for one route; Infinity when they
  //are not the same set (a junction appeared or went).
  function _anchorsApart(a, b){
    a = a || []; b = b || [];
    if(a.length !== b.length) return Infinity;
    var worst = 0;
    for(var i = 0; i < a.length; i++){
      var dy = Math.abs((b[i].y || 0) - (a[i].y || 0));
      if(dy > worst) worst = dy;
    }
    return worst;
  }
  //A road's carve was just filed: its ground is now cut to the anchors it was solved with.
  B._routeCutToNow = function(pathId){
    var cutTo = B._routeCutTo || (B._routeCutTo = {});
    cutTo[pathId] = (B._routeAnchors && B._routeAnchors[pathId]) || null;
  };
  //The junction height anchors a route must honour, in the shape PathSolve.solve takes.
  function _routeAnchorsFor(pathId){
    return (B._routeAnchors && B._routeAnchors[pathId]) || null;
  }
  //The junction weight for ONE ROUTE'S CARVE: 0 inside the ground a junction owns, ramping
  //back to 1 across that junction's own feather. Null while junctions are being resolved (see
  //above) and for a route that meets nothing.
  //
  //⚠ CARVE ONLY. It used to multiply the ribbon's PAINT as well, and that was the bug behind
  //"no road texture at the crossings": the disc was masked out of every arm and painted by
  //nobody. Heights have to be cut exactly once (hence the complement); coverage is
  //max-combined, so it simply wants the union of every road that meets there plus the disc.
  function _routeJunctionMask(pathId){
    var PJ = ALand.runtime.terrain && ALand.runtime.terrain.PathJunction;
    if(!PJ || _junctionsBuilding) return null;
    return PJ.mask(pathId, B._routeJunctions());
  }
  B._routeJunctionMask = _routeJunctionMask;

  //Solve (or reuse) a route def. Returns { solve, sampler } or null (terrain not ready /
  //degenerate route). `sampler` is the texture ribbon weight fn (PathSolve.ribbonSampler).
  B._ensureRouteSolve = function(def){
    var PS = ALand.runtime.terrain && ALand.runtime.terrain.PathSolve;
    var d = B.director;
    if(!PS || !d || !d.getHeightAt || !def) return null;
    //The ground may have moved under every cached solve without an edit (the boot fold seeding
    //the height journal) — let ground.js notice before a stale solve is served.
    if(B._syncGround0Journal) B._syncGround0Journal();
    var sig = _routeSig(def);
    var e = B._routeSolves[def.pathId];
    if(e && e.sig === sig && !e.stale){
      //The solve stands; only its ribbon sampler may have been dropped, by a junction
      //resolve that had to build it before it knew where the junctions were. Rebuild that
      //alone — re-solving here would throw away a correct roadbed to recover a mask.
      if(!e.sampler){
        var pr = def.params || {};
        e.sampler = PS.ribbonSampler(e.solve, pr.widthM,
                                     (pr.blendM != null ? pr.blendM : pr.featherM));
      }
      return e;
    }
    var p = def.params || {}, tr = _routeTrough(p);
    //How much of this solve had to read the finest-RESIDENT tile instead of LOD-0 ground.
    var fell0 = B._ground0Stats.fallback;
    var solve = PS.solve({
      points: def.points, curve: def.curve || 'curve',
      closed: !!def.closed,
      //⚠⚠ THESE USED TO BE NULLED WHILE THE JUNCTION PASS WAS RUNNING, AND THAT IS WHY A ROAD
      //NETWORK NEVER SETTLED. Publishing anchors marks every incident solve stale, so the NEXT
      //junction build re-solves them — inside the build, where the anchors were being thrown
      //away. The build therefore always measured UN-ANCHORED roadbeds, always proposed the same
      //height, and the signature never moved again: a stable fixpoint at the wrong answer. The
      //junction sits at the height the roads had before they were told to meet it, and the plug
      //stands proud of every road leaving it — which is exactly what a new road joining an
      //established network looked like.
      //Measured on a three-road network over a hill: honouring the anchors settles the worst
      //arm-to-plane error from 1.885 m to 0.019 m in one round; nulling them holds it at
      //1.885 m for ever. tests/test-paths/check-settle.js pins both.
      //The reentrancy guard's job is to stop _routeJunctions() recursing (see the flag's own
      //note), not to discard the previous round's agreement — and on the very first pass there
      //are no anchors to read anyway, so "solve something first" still holds.
      anchors: _routeAnchorsFor(def.pathId),
      sampleHeight: _routeGroundSampler(def.pathId),
      //surfaceOffsetM is SIGNED (below grade for a worn dirt path, above for a road or
      //sidewalk on its own bed); carveDepthM rides along so PathSolve._params can migrate a
      //route drawn before the offset was signed. Both are forwarded because a def may carry
      //either — _params resolves which wins, and this whitelist must not be the thing that
      //decides it.
      params: { widthM: p.widthM, featherM: p.featherM, carveDepthM: p.carveDepthM,
                surfaceOffsetM: p.surfaceOffsetM, shoulderM: p.shoulderM, endFadeM: p.endFadeM,
                maxGradePct: p.maxGradePct, cutBias: p.cutBias,
                maxCutM: p.maxCutM, maxFillM: p.maxFillM, stepRiseM: p.stepRiseM,
                maxDeckM: p.maxDeckM,
                //A bridge is a promise of GEOMETRY. Without deck bits to lay, a "bridge"
                //span is just the surface flying on the solved chord — so the gate is
                //authored intent AND a mesh kit that can actually build one. Old routes
                //(no autoBridge key) land on the solver default, which is off.
                autoBridge: p.autoBridge === true && p.surface !== 'texture' &&
                            !!(B.kitHasState && B.kitHasState(p.kitId, 'bridge')),
                autoStairs: p.autoStairs !== false,
                //The Stairs / Bridge tools (one forced span), and piers under a deck.
                forceState: p.forceState || null, pierSpacingM: p.pierSpacingM,
                troughM: tr ? tr.troughM : 0, troughWidthM: tr ? tr.troughWidthM : 0,
                troughFeatherM: tr ? tr.troughFeatherM : null }
    });
    if(!solve) return null;
    var fell = B._ground0Stats.fallback;
    e = { sig: sig, covSig: sig + '#' + _spansSig(solve), solve: solve,
          //No junction mask: a road paints straight through a junction (see
          //_routeJunctionMask). The disc's own paint rides beside the ribbons in the fold.
          sampler: PS.ribbonSampler(solve, p.widthM, (p.blendM != null ? p.blendM : p.featherM)) };
    B._routeSolves[def.pathId] = e;
    //Bumped per fresh solve: the route overlay (bridge/cursor.js) draws its line FROM the solve,
    //so it must redraw when one is replaced, not only when the defs change.
    B._routeSolveSeq = (B._routeSolveSeq || 0) + 1;
    //⚠ THE WARM LIVES HERE, NOT IN THE UI. A solve is what every gesture funnels through —
    //selecting a route, dragging a node, drawing through one, retargeting params — so warming
    //from here covers all of them without a single hook in the tool layer, and it happens on the
    //FIRST solve of a gesture, which is hundreds of milliseconds before the user lets go.
    //Fire-and-forget: the fetch marks the solve stale when it lands and the overlay's next
    //pointermove re-solves on lod-0 ground, so the road does not visibly settle on release.
    if(fell > fell0) _warmSolveGround(def.pathId, sig, solve);
    return e;
  };

  //One corridor warm per route at a time, and only while it is still doing some good: a route
  //whose LOD-0 tiles are genuinely unreadable would otherwise re-request them on every
  //pointermove for ever. The "give up" flag is keyed by the route's SIGNATURE, not its id — drag
  //the road somewhere else and it is over new tiles, which deserve one more try.
  var _solveWarming = {}, _solveWarmDead = {};
  function _warmSolveGround(pathId, sig, solve){
    if(_solveWarming[pathId] || _solveWarmDead[pathId] === sig || !solve || !solve.x) return;
    var P = solve.params || {};
    var reach = (P.widthM || 3) / 2 + 1 +
                Math.max(0.01, P.shoulderM != null ? P.shoulderM : (P.featherM != null ? P.featherM : 2)) + 2;
    _solveWarming[pathId] = true;
    B.ensureGround0Along(solve.x, solve.z, reach).then(function(n){
      delete _solveWarming[pathId];
      if(!n){ _solveWarmDead[pathId] = sig; return; }    //nothing left to fetch; stop asking
      var e = B._routeSolves[pathId];
      if(e) e.stale = true;                              //re-solve on the ground we now have
      if(B.onChange) B.onChange();
    }, function(){ delete _solveWarming[pathId]; _solveWarmDead[pathId] = sig; });
  }
  //Cache key for the ribbon COVERAGE, which depends on the solved spans as well as the
  //geometry+params `sig` — the sampler masks itself off under bridge decks. A stale-flag
  //re-solve keeps the same sig (same points, same params) but can move or drop a deck
  //when the ground beneath changed, and without the spans in the key TextureCompositor
  //would hand back tiles painted through the old mask.
  function _spansSig(solve){
    var sp = (solve && solve.spans) || [], out = '';
    for(var i = 0; i < sp.length; i++){
      out += sp[i].state.charAt(0) + sp[i].s0.toFixed(1) + '-' + sp[i].s1.toFixed(1) + ',';
    }
    return out;
  }
  //A terrain edit under a route changes its ground → cached solves must re-run. Cheap
  //blanket invalidation (solves are fast); called from the terrain-edit hooks below.
  B._invalidateRouteSolves = function(){
    for(var k in B._routeSolves){ if(B._routeSolves.hasOwnProperty(k)) B._routeSolves[k].stale = true; }
    //The composed LOD-0 authoring ground is `pristine + journal + every visible grid asset`,
    //so a terrain edit stales it for exactly the same reason it stales a solve. Only the
    //COMPOSITION is dropped — the pristine bytes stay, so this costs a recompose, not I/O.
    B._invalidateGround0();
  };
  //Same, but scoped to a world box — for the streamer, which fires PER TILE. Flying the
  //camera lands dozens of tiles a second, and a blanket invalidation there re-solves every
  //route on every one of them: the route overlay calls _ensureRouteSolve from every
  //pointermove, so a 2.4 km route re-densifies + re-envelopes ~1200 samples per frame and
  //node dragging turns to treacle. A tile only changes the ground a route stands on if it
  //overlaps that route's AABB (the ribbon sampler already carries one).
  B._invalidateRouteSolvesIn = function(minX, minZ, maxX, maxZ){
    for(var k in B._routeSolves){
      if(!B._routeSolves.hasOwnProperty(k)) continue;
      var e = B._routeSolves[k];
      if(e.stale) continue;
      var bb = e.sampler && e.sampler.aabb;
      if(bb && (minX > bb.maxX || maxX < bb.minX || minZ > bb.maxZ || maxZ < bb.minZ)) continue;
      e.stale = true;
    }
  };

  //--- route carve (terrain shaping) -------------------------------------------
  //The auto-managed terrain layer all route carves file into (one layer, ops superseded
  //per routeId). Found by name+kind under the terrain root; created at the top of the
  //terrain group on first use so carves fold over everything sculpted below.
  var ROUTE_CARVE_LAYER = 'Route carves'; LBP.ROUTE_CARVE_LAYER = ROUTE_CARVE_LAYER;
  function _ensureRouteCarveLayer(){
    var stack = B.layers._stack, ls = stack.layers, i;
    for(i = 0; i < ls.length; i++){
      if(ls[i].kind === 'terrain' && ls[i].name === ROUTE_CARVE_LAYER) return ls[i].id;
    }
    var rootId = null;
    for(i = 0; i < ls.length; i++){
      if(ls[i].kind === 'group' && ls[i].root && ls[i].chunk === 'terrain'){ rootId = ls[i].id; break; }
    }
    var l = L.Layer({ kind: 'terrain', name: ROUTE_CARVE_LAYER, parentId: rootId, blend: 'add' });
    stack.add(l);
    if(B.layers._bump) B.layers._bump();
    return l.id;
  }
  //The newest carve asset for EVERY route that has one — the set the fold currently applies.
  //Mirrors the fold's own supersede rule (newest bake per routeId wins, Operation.effectiveOps
  //`lastByRoute`), so what this subtracts is exactly what the terrain carries.
  function _allRouteCarveAssets(){
    var stack = B.layers && B.layers._stack;
    if(!stack) return [];
    var newest = {}, order = [], ls = stack.layers;
    for(var i = 0; i < ls.length; i++){
      var l = ls[i];
      if(l.kind !== 'terrain' || l.name !== ROUTE_CARVE_LAYER || !l.opLog) continue;
      for(var j = 0; j < l.opLog.ops.length; j++){
        var op = l.opLog.ops[j], p = op && op.payload;
        if(!op || op.kind !== 'bake' || !p || !p.routeId) continue;
        if(!newest.hasOwnProperty(p.routeId)) order.push(p.routeId);
        newest[p.routeId] = p.bakeId || null;      //later ops supersede earlier ones
      }
    }
    var out = [];
    for(var k = 0; k < order.length; k++){
      var id = newest[order[k]];
      var a = (id && B._bakeAssets) ? B._bakeAssets[id] : null;
      //Label it with the route it belongs to. In-memory only (bake assets are rebuilt from the
      //op log on load), and it is what lets carveAudit name WHICH carve is ratcheting instead of
      //printing an anonymous list of grids.
      if(a && a.delta){ a._alandRouteId = order[k]; out.push(a); }
    }
    return out;
  }
  //The newest carve asset for a route (the one the fold currently applies), or null.
  function _routeCarveAsset(routeId){
    var stack = B.layers._stack, ls = stack.layers;
    for(var i = 0; i < ls.length; i++){
      var l = ls[i];
      if(l.kind !== 'terrain' || l.name !== ROUTE_CARVE_LAYER || !l.opLog) continue;
      for(var j = l.opLog.ops.length - 1; j >= 0; j--){
        var op = l.opLog.ops[j], p = op && op.payload;
        if(op && op.kind === 'bake' && p && p.routeId === routeId){
          return (p.bakeId && B._bakeAssets) ? B._bakeAssets[p.bakeId] : null;
        }
      }
    }
    return null;
  }
  //File the junctions' own earthworks, and retire the ones whose junction is gone.
  //
  //A junction carve rides the SAME 'Route carves' layer and the same supersede-by-routeId
  //rule as a route's, under the synthetic id 'junction:<id>' — so it folds, undoes, and gets
  //subtracted by the pre-carve sampler with no special cases anywhere downstream.
  //
  //Called after any route change, once the junctions have settled. Cheap when nothing moved:
  //a disc's grid is a few thousand cells and unchanged junctions are skipped by fingerprint.
  var JUNCTION_CARVE_PREFIX = 'junction:'; LBP.JUNCTION_CARVE_PREFIX = JUNCTION_CARVE_PREFIX;
  //A junction's SHAPE as a short string. The carve is re-filed (and the ribbon coverage
  //rebuilt) when this changes, so it has to describe the region rather than a radius — a
  //junction whose neighbouring road moved keeps its centre and its extent and covers quite
  //different ground.
  function _boundarySig(jn){
    //⚠ THE TILT IS PART OF THE SHAPE. A junction whose plane changed but whose outline did not
    //(a road either side of it re-graded) carves to a different SURFACE, and without this in
    //the key the old carve stands and the crossing keeps the step we just removed.
    var out = 'g' + (jn.gradeX || 0).toFixed(4) + ',' + (jn.gradeZ || 0).toFixed(4) + '|';
    for(var a = 0; a < (jn.arms || []).length; a++){
      out += (jn.arms[a].yTrim != null ? jn.arms[a].yTrim.toFixed(2) : '-') + ',';
    }
    out += '|';
    if(!jn.boundary || !jn.boundary.length) return out + 'r' + (jn.footprintM || jn.radiusM).toFixed(2);
    for(var i = 0; i < jn.boundary.length; i += 3) out += jn.boundary[i].r.toFixed(1) + '.';
    return out;
  }
  //Surface offset for a junction's own earthworks: the WIDEST arm's — the same road whose
  //material the cap wears, so the disc is dug to the depth that road is dug to.
  //
  //⚠ ONE DEFINITION. The carve fingerprint, the bake and carveAudit's re-solve all read this;
  //an audit that computes the depth itself is measuring its own arithmetic, not the bake's.
  function _junctionSurfaceOffset(jn){
    var widest = null;
    for(var a = 0; a < (jn.arms || []).length; a++){
      if(!widest || jn.arms[a].halfW > widest.halfW) widest = jn.arms[a];
    }
    var wDef = widest ? (B.allRouteDefsById()[widest.pathId] || null) : null;
    var off = (wDef && wDef.params && wDef.params.surfaceOffsetM);
    if(off == null && wDef && wDef.params && wDef.params.carveDepthM != null) off = -wDef.params.carveDepthM;
    if(off == null) off = -0.08;
    return off;
  }
  //PHASE A: the arms. Routes whose roadbed moved get re-cut here, synchronously, because their
  //carves are what the discs will be measured against — and then the discs themselves WAIT for
  //the fold (see the note at the end of this function).
  //Run the junction agreement to a FIXPOINT before anything is carved.
  //
  //One build publishes anchors and marks every incident route stale; the roads only actually
  //bend on the NEXT solve, and the junction only sees the bent beds on the build after that. Do
  //one round and stop — which is what happened — and the route carves are cut to round-1 beds
  //while the discs are cut to a round-2 plane, so every crossing carries the difference as a
  //step, and the leftover dirt is drained by whatever the user does next instead of by this
  //edit. Two rounds is the norm (the agreement is a mean, so once each arm lands on it the mean
  //is unchanged); the cap is a guard, not a budget.
  var SETTLE_ROUNDS = 5;
  //⚠⚠ THIS USED TO TEST `JSON.stringify(anchors)` FOR EXACT EQUALITY, WHICH CANNOT TELL A
  //METRE FROM A MICRON. On smooth ground the iteration lands on bit-identical doubles and the
  //test passes; the moment the ground has real detail under it — which is what solving against
  //LOD-0 rather than a box-filtered surface put back — the last bits wobble and the same test
  //says "did not settle" in a warning that names no number. A convergence check with no
  //tolerance and no measurement is exactly the kind of report this line of work keeps having to
  //retract: it cannot distinguish the failure it warns about from success.
  //So: converge on a TOLERANCE, and when it does not, say by how much and where.
  //⚠ 1 cm, NOT 0.1 mm, AND THE NUMBER IS MEASURED NOT GUESSED. The iteration converges
  //geometrically rather than terminating: measured in Dante's world it decayed 6.9 → 6.0 →
  //4.0 mm per round, so a 0.1 mm target needs ~15 rounds and each round re-solves every route
  //(127 000 ground samples). One centimetre is well inside the carve's own noise floor — the
  //grid is 1 m cells reconstructed bilinearly and the junction rows already carry ±4 cm from
  //that — and `drop 0.00 m` / `approach 0.0%` say the arms have arrived. The residual tail is
  //printed either way (B._settleTail), so it can never go quiet.
  var ANCHOR_SETTLE_M = 0.01;
  //The largest metres any junction anchor moved between two rounds. Infinity when the SET of
  //anchors changed (a junction appeared or a route stopped meeting one), because that is not a
  //small movement, it is a different problem.
  function _anchorDelta(a, b){
    var worst = 0, where = null, keys = {}, k;
    for(k in (a || {})) keys[k] = 1;
    for(k in (b || {})) keys[k] = 1;
    for(k in keys){
      if(!keys.hasOwnProperty(k)) continue;
      var A = (a && a[k]) || [], Bv = (b && b[k]) || [];
      if(A.length !== Bv.length) return { m: Infinity, where: k + ' gained/lost an anchor' };
      for(var i = 0; i < A.length; i++){
        var dy = Math.abs((Bv[i].y || 0) - (A[i].y || 0));
        if(dy > worst){ worst = dy; where = k + ' at s=' + (Bv[i].s || 0).toFixed(0) + ' m'; }
      }
    }
    return { m: worst, where: where };
  }
  function _settleJunctions(){
    var prev = B._routeAnchors || {}, moved = null;
    for(var r = 0; r < SETTLE_ROUNDS; r++){
      B._routeJunctions();                       //builds, publishes anchors, stales the solves
      var defs = B.allRouteDefsById();
      for(var id in defs){                       //…and re-solve NOW, so the next build sees the bend
        if(defs.hasOwnProperty(id)) B._ensureRouteSolve(defs[id]);
      }
      var now = B._routeAnchors || {};
      moved = _anchorDelta(prev, now);
      B._settleTail = moved;
      if(moved.m <= ANCHOR_SETTLE_M) return r;
      prev = now;
    }
    console.warn('[a-faraway-land] junction heights did not settle in ' + SETTLE_ROUNDS + ' rounds — the ' +
      'crossings are carved to a moving agreement. Worst anchor still moving ' +
      (moved && moved.m === Infinity ? 'a WHOLE ANCHOR (' + moved.where + ')'
                                     : (moved ? moved.m.toFixed(4) + ' m on ' + moved.where : '?')) +
      ' per round. Under a centimetre is a numerical tail and harmless; metres means an arm ' +
      'cannot reach the height it is being asked for — ALand.debug.junctionReport() `drop` and ' +
      '`cliff` name which one.');
    return SETTLE_ROUNDS;
  }
  B._settleJunctions = _settleJunctions;

  function _syncJunctionCarves(group){
    var PJ = ALand.runtime.terrain && ALand.runtime.terrain.PathJunction;
    var d = B.director, size = B.getWorldSize();
    if(!PJ || !d || !size || !B._routeJunctions){ LBP._routeChange = false; return; }

    //Agree on the heights BEFORE cutting anything to them; the settle marks every route whose
    //bed moved, which is what the drain below re-carves.
    _settleJunctions();

    //Routes whose roadbed moved because a junction anchor changed: re-cut the ground to the
    //bed they now have. _commitRouteCarve is deliberate here rather than _refileRoute — the
    //route's own definition has not changed, only its solved height, and _refileRoute would
    //re-enter this function.
    var dirty = B._anchorDirty || null;
    //The road change that brought us here is over once its neighbours are re-cut; anchor moves
    //after this (the ground warming, a sculpt) are absorbed, not queued for the next edit.
    LBP._routeChange = false;
    if(dirty){
      B._anchorDirty = null;
      var rdefs = B.allRouteDefsById();
      LBP._carveCascading = true;
      for(var dk in dirty){
        if(!dirty.hasOwnProperty(dk) || !rdefs[dk]) continue;
        var de = B._ensureRouteSolve(rdefs[dk]);
        if(de && de.solve) LBP._commitRouteCarve(rdefs[dk], de, group);
      }
      LBP._carveCascading = false;
    }

    //⚠⚠ THE JUNCTION CARVES WAIT FOR THE FOLD. THIS IS THE WHOLE BUG IN DANTE'S SCREENSHOT.
    //
    //Everything below samples the PRE-CARVE ground, which is `getHeightAt − Σ(filed deltas)`.
    //That subtraction is only meaningful while the terrain and the ledger agree — and the route
    //carve this function was called after has just been APPENDED, while the fold that applies it
    //is scheduled on a requestAnimationFrame and may run off-thread. So in this tick the ground
    //still holds the PREVIOUS carve (the unmasked one, cutting straight through the crossing)
    //while Σδ already counts the new masked one that gives the crossing away. `pre` comes back
    //low by the road's entire cut — measured at a junction whose recovered pre-carve ground was
    //13.87 m when the real one was 17.94 m — and the junction dutifully carves a disc that needs
    //no cutting at all. A frame later the fold lands, the crossing springs back up to the
    //original hill, and the cap rides up over it: a cobbled fin standing four metres above both
    //roads at the one place they are supposed to meet.
    //
    //So file the discs AFTER the fold. Deferred, not raced: the group id rides along so the
    //crossing still undoes with the road that made it.
    if(LBP._pending || LBP._foldRunning){
      LBP._pendingJunctionSync = { group: (group != null ? group : null) };
      return;
    }
    _fileJunctionCarves(group);
  }
  //Armed by _syncJunctionCarves when a fold is in flight; fired by _runRecompute's completion
  //hook. Null whenever no crossing is waiting on the ground to settle.
  LBP._pendingJunctionSync = null;
  //PHASE B: the discs themselves, against a ground that now matches the ledger.
  //Warm the LOD-0 ground under every disc first, for the same reason the arms do: a crossing
  //agreed on a box-filtered hill is a plug at the wrong height. Cheap — a junction is metres
  //across, so this is one or two tiles each and almost always already in hand from the arms.
  function _fileJunctionCarves(group){
    var PJ = ALand.runtime.terrain && ALand.runtime.terrain.PathJunction;
    var d = B.director;
    if(!PJ || !d || !B._routeJunctions) return;
    var list = B._routeJunctions() || [];
    var xs = [], zs = [], reach = 0;
    for(var w = 0; w < list.length; w++){
      var j = list[w];
      var ext = (j.footprintM > 0 ? j.footprintM : j.radiusM) + (j.featherM != null ? j.featherM : 2) + 2;
      xs.push(j.x); zs.push(j.z);
      if(ext > reach) reach = ext;
    }
    if(!xs.length){ _fileJunctionCarvesNow(group); return; }
    B.ensureGround0Along(xs, zs, reach).then(function(){ _fileJunctionCarvesNow(group); },
                                             function(){ _fileJunctionCarvesNow(group); });
  }
  function _fileJunctionCarvesNow(group){
    var PJ = ALand.runtime.terrain && ALand.runtime.terrain.PathJunction;
    var d = B.director, size = B.getWorldSize();
    if(!PJ || !d || !size || !B._routeJunctions) return;
    var list = B._routeJunctions() || [];
    var layerId = _ensureRouteCarveLayer();
    var vr = ALand.core.heightEncoding(d.mapJson);
    var vScale = (vr[1] - vr[0]) || 1;
    var held = {}, ls = B.layers._stack.layers;
    for(var li = 0; li < ls.length; li++){
      var l = ls[li];
      if(l.kind !== 'terrain' || l.name !== ROUTE_CARVE_LAYER || !l.opLog) continue;
      for(var oi = 0; oi < l.opLog.ops.length; oi++){
        var pl = l.opLog.ops[oi] && l.opLog.ops[oi].payload;
        if(pl && pl.routeId && pl.routeId.indexOf(JUNCTION_CARVE_PREFIX) === 0){
          held[pl.routeId] = !!pl.bakeId;
        }
      }
    }
    var prev = B._junctionCarveSig || {}, next = {};
    for(var j = 0; j < list.length; j++){
      var jn = list[j];
      var rid = JUNCTION_CARVE_PREFIX + jn.id;
      var off = _junctionSurfaceOffset(jn);
      //⚠ THE FEATHER COMES OFF THE JUNCTION RECORD, and it is not a free parameter here.
      //PathJunction.mask ramps each arm's carve 0->1 across the same band this ramps the disc
      //1->0 across, so the two sum to 1 and the ground is cut exactly once. This used to pass
      //the widest arm's shoulder while mask() used a hardcoded 1.5 m — and where those two
      //disagree the weights do not sum to 1, which put a ring of over-cut ground around every
      //junction exactly where the cap meets the ribbons. build() now settles ONE number (the
      //widest arm's shoulder, for the reason the old comment gives: the roads either side ramp
      //their earthworks out over shoulderM, and feathering over less leaves a step all the way
      //round the cap) and both halves read it from there.
      var feather = (jn.featherM != null ? jn.featherM : 2);
      var sig = jn.x.toFixed(2) + ',' + jn.z.toFixed(2) + ',' + jn.y.toFixed(3) + ',' +
                _boundarySig(jn) + ',' + off.toFixed(3) + ',' + feather.toFixed(2);
      next[rid] = sig;
      if(prev[rid] === sig && held[rid]) continue;          //unchanged and already filed

      //⚠ carveAudit re-runs this one too — see the note on the route carve above.
      var grid = PJ.rasterizeCarve(jn, {
        sampleHeight: _routeGroundSampler(rid), gridSpacing: 1, surfaceOffsetM: off
      });
      if(!grid) continue;
      for(var q = 0; q < grid.delta.length; q++) grid.delta[q] /= vScale;
      var bakeId = B._storeGridAsset({
        delta: grid.delta, w: grid.w, h: grid.h, worldX: size[0], worldZ: size[1],
        originX: grid.originX, originZ: grid.originZ, spanX: grid.spanX, spanZ: grid.spanZ
      }, 'route');
      B.layers.appendLayerOp(layerId, L.Operation({
        layerId: layerId, kind: 'bake', toolId: 'route', group: (group != null ? group : null),
        params: {}, payload: { routeId: rid, bakeId: bakeId,
                               region: { originX: grid.originX, originZ: grid.originZ,
                                         spanX: grid.spanX, spanZ: grid.spanZ } }
      }));
    }

    //Retire junctions that no longer exist: a null-bake supersede, the same way a deleted
    //route's carve stops folding. Without it, deleting one road leaves a disc of levelled
    //ground floating in the grass where the crossing used to be.
    for(var oldId in held){
      if(!held.hasOwnProperty(oldId) || next[oldId] || !held[oldId]) continue;
      B.layers.appendLayerOp(layerId, L.Operation({
        layerId: layerId, kind: 'bake', toolId: 'route', group: (group != null ? group : null),
        params: {}, payload: { routeId: oldId, bakeId: null }
      }));
    }
    B._junctionCarveSig = next;
    LBP._afterDeltaCommit();
  }
  B._syncJunctionCarves = _syncJunctionCarves;

  //--- debug host for the runtime's road readouts ------------------------------------------
  //ALand.debug.roadFooting / roadClearance (NavmeshRuntime) need the routes and the LOD-0
  //ground. In a build the navmesh holds the routes; in the editor they are this cache. The
  //runtime does not reach for the editor — the editor hands it this host.
  var NR = ALand.runtime.director && ALand.runtime.director.NavmeshRuntime;
  if(NR && NR.setDebugHost) NR.setDebugHost({
    routes: function(){
      var solves = B._routeSolves, defs = B.allRouteDefsById ? B.allRouteDefsById() : {}, out = [];
      if(!solves) return out;
      for(var rk in solves){
        if(!solves.hasOwnProperty(rk)) continue;
        var ent = solves[rk];
        if(!ent || !ent.solve) continue;
        out.push({ pathId: rk, solve: ent.solve, params: (defs[rk] && defs[rk].params) || {} });
      }
      return out;
    },
    ground0At: function(x, z, fb){ return B.ground0At ? B.ground0At(x, z, fb) : fb; }
  });
})();
