//layer-bridge/route-filing.js — Route ribbon texture layer, route filing, object ground shaping.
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
  LBP._flushObjectShaping = _flushObjectShaping;
  LBP._scheduleObjectShaping = _scheduleObjectShaping;

  //--- route texture layer (the ribbon) ----------------------------------------
  //One auto-managed fromRoutes texture layer per material any route paints with, created
  //at the top of the texture group (the ribbon composites over the painted ground).
  B._ensureRouteTextureLayer = function(materialId){
    if(!materialId) return null;
    var stack = B.layers._stack, ls = stack.layers, i;
    for(i = 0; i < ls.length; i++){
      var l = ls[i];
      if(l.kind === 'texture' && l.texture && l.texture.fromRoutes && l.texture.materialId === materialId) return l.id;
    }
    var rootId = null;
    for(i = 0; i < ls.length; i++){
      if(ls[i].kind === 'group' && ls[i].root && ls[i].chunk === 'texture'){ rootId = ls[i].id; break; }
    }
    var nl = L.Layer({ kind: 'texture', name: 'Route — ' + materialId, parentId: rootId,
                       blend: 'height',   //road surfaces read best poking THROUGH the ground blend
                       texture: { materialId: materialId, tiling: 8, fromRoutes: true } });
    stack.add(nl);
    if(B.layers._bump) B.layers._bump();
    return nl.id;
  };

  //--- route filing --------------------------------------------------------------
  //Everything a route change must refresh: its meshes (object plan), its ribbon (texture
  //fold), and the panel. The carve path schedules the terrain side itself.
  function _afterRouteChange(){
    if(B.layers._bump) B.layers._bump();
    LBP._scheduleRouteMeshes();
    LBP._scheduleObjectRecompute();
    LBP._scheduleTextureRecompute();
    if(B.onChange) B.onChange();
  }
  //File a route def as a `path` op on the paths layer. Returns the op (its .action seeds
  //the undo group the carve op joins) or null.
  B._placeRoute = function(def, toolId){
    var layerId = LBP._targetPathsLayerId();
    if(layerId == null || !def || !def.pathId) return null;
    //A ROAD CHANGE starts here and ends at _syncJunctionCarves' drain: junction anchors that
    //move inside it dirty their roads for re-cutting; outside it they don't (routes.js _cutTo).
    LBP._routeChange = true;
    var op = L.Operation({ layerId: layerId, kind: 'path', toolId: toolId || 'road', payload: def });
    B.layers.recordStroke(layerId, op);
    ALand.runtime.layers.ObjectCompositor.fold(B.layers._stack.find(layerId));
    _afterRouteChange();
    return op;
  };
  //Re-file one route from an already-updated def skeleton: solve, spans, superseding
  //path op + grouped carve op, ribbon texture layer if the material asks. Surfaces
  //(kit meshes + texture strip) render via RouteMeshBuilder from the def + solve, so
  //ops carry NO baked instances. The single commit spine _editRoute / _patchRouteParams /
  //_transformRoutes / _duplicateRoutes all funnel through. `toolId` labels the history.
  function _refileRoute(next, toolId){
    var e = B._ensureRouteSolve(next);
    next.spans = e ? e.solve.spans : [];
    next.instances = [];
    var op = B._placeRoute(next, toolId);
    if(!op) return false;
    LBP._commitRouteCarve(next, e, op.action);
    //Junctions last: this route's arm carve has just been filed with the disc masked out of
    //it, so the disc has to be cut by its junction in the same undo group or the crossing is
    //left as a plug of untouched ground between two benched roads.
    LBP._syncJunctionCarves(op.action);
    if(next.params && next.params.materialId) B._ensureRouteTextureLayer(next.params.materialId);
    return true;
  }
  //Re-edit a stored route's control points (node drag / draw-through edit). `joins` —
  //optional endpoint-snap records ([{node, toPath, toNode}]) computed by the gesture.
  B._editRoute = function(pathId, newPoints, joins){
    var defs = B.routeDefs(), def = defs[pathId];
    if(!def || !newPoints || newPoints.length < 2) return false;
    var pts2 = newPoints.map(function(p){ return { x: p.x, y: p.y || 0, z: p.z, sink: p.sink }; });
    //Dragging a node until the two ends meet closes the ring. A ring STAYS closed though: a
    //loop closed by clicking its first point stores no duplicate end point, so its last node
    //sits a whole edge from its first and the geometry test alone would reopen it on the
    //first node drag. Only the Line/Loop toggle opens a loop.
    var next = { pathId: pathId, curve: def.curve, seed: def.seed, params: def.params, palette: def.palette,
                 joins: (joins !== undefined ? joins : def.joins) || null,
                 closed: !!def.closed || !!(B._shouldCloseRoute && B._shouldCloseRoute(pts2, def.params)),
                 points: pts2 };
    return _refileRoute(next, 'route-edit');
  };
  //Retarget selected routes: merge a params PATCH ({materialId} / {kitId} / {widthM…})
  //into each route's stored params and re-file — "make this path this texture / mesh set
  //instead". One undoable group per route.
  B.patchRouteParams = function(pathIds, patch){
    var defs = B.routeDefs(), n = 0;
    for(var i = 0; i < (pathIds || []).length; i++){
      var def = defs[pathIds[i]];
      if(!def) continue;
      var params = {}, k;
      for(k in def.params){ if(def.params.hasOwnProperty(k)) params[k] = def.params[k]; }
      for(k in patch){ if(patch.hasOwnProperty(k)) params[k] = patch[k]; }
      var next = { pathId: def.pathId, curve: def.curve, seed: def.seed, palette: def.palette,
                   joins: def.joins || null, closed: !!def.closed, params: params,
                   points: def.points.map(function(p){ return { x: p.x, y: p.y || 0, z: p.z, sink: p.sink }; }) };
      if(_refileRoute(next, 'route-retarget')) n++;
    }
    return n;
  };
  //Open or close selected routes: a ring instead of a line, or back again. Not a params
  //patch — `closed` is a property of the route's SHAPE, and the solver reads it off the def
  //to decide whether to wrap its grade envelopes and skip endpoint anchoring. Closing needs
  //three points; below that there is no shape to close.
  B.setRouteClosed = function(pathIds, closed){
    var defs = B.routeDefs(), n = 0;
    for(var i = 0; i < (pathIds || []).length; i++){
      var def = defs[pathIds[i]];
      if(!def) continue;
      var want = !!closed && (def.points || []).length >= 3;
      if(!!def.closed === want) continue;
      var next = { pathId: def.pathId, curve: def.curve, seed: def.seed, palette: def.palette,
                   params: def.params, closed: want,
                   //A ring has no free ends, so closing drops the joins its ends carried;
                   //re-opening leaves it to the next edit to find them again.
                   joins: want ? null : (def.joins || null),
                   points: def.points.map(function(p){ return { x: p.x, y: p.y || 0, z: p.z, sink: p.sink }; }) };
      if(_refileRoute(next, 'route-close')) n++;
    }
    return n;
  };
  //Transform selected routes: the shared SEL gesture payload (dx/dz/dAngle/dScale about a
  //pivot) applied to every CONTROL POINT, then a full re-file per route (the roadbed and
  //carve are functions of the points, so a moved route re-solves against its new ground).
  B._transformRoutes = function(pathIds, xp){
    var defs = B.routeDefs(), n = 0;
    var ca = Math.cos(xp.dAngle || 0), sa = Math.sin(xp.dAngle || 0);
    var sc = (xp.dScale != null ? xp.dScale : 1), pvx = xp.pivotX || 0, pvz = xp.pivotZ || 0;
    for(var i = 0; i < (pathIds || []).length; i++){
      var def = defs[pathIds[i]];
      if(!def) continue;
      var pts = def.points.map(function(p){
        var ox = p.x - pvx, oz = p.z - pvz;
        return { x: pvx + sc * (ca * ox - sa * oz) + (xp.dx || 0), y: p.y || 0,
                 z: pvz + sc * (sa * ox + ca * oz) + (xp.dz || 0), sink: p.sink };
      });
      var next = { pathId: def.pathId, curve: def.curve, seed: def.seed, params: def.params,
                   palette: def.palette, closed: !!def.closed, points: pts,
                   //A moved route's old joins name places it no longer touches, so they are
                   //RE-FOUND against its new position rather than dropped. Dropping them was
                   //fine while joins were inert; now it would silently dissolve the junction
                   //at the far end of a road you nudged by a metre.
                   joins: B._recomputeRouteJoins ? B._recomputeRouteJoins(pts, def.pathId) : null };
      if(_refileRoute(next, 'route-xform')) n++;
    }
    return n;
  };
  //Duplicate selected routes offset by (dx,dz): fresh pathId, same seed (identical look),
  //fresh solve/carve/ribbon. Returns the new ids for reselection.
  B._duplicateRoutes = function(pathIds, dx, dz){
    var defs = B.routeDefs(), out = [];
    for(var i = 0; i < (pathIds || []).length; i++){
      var def = defs[pathIds[i]];
      if(!def) continue;
      var next = { pathId: 'route-' + (B._routeSeq = (B._routeSeq || 0) + 1) + '-' + ((Math.random() * 1e6) | 0),
                   curve: def.curve, seed: def.seed, params: def.params, palette: def.palette,
                   closed: !!def.closed,
                   //Same as a transform: the copy sits somewhere else, so it finds its own.
                   joins: null,
                   points: def.points.map(function(p){ return { x: p.x + (dx || 0), y: p.y || 0, z: p.z + (dz || 0), sink: p.sink }; }) };
      if(_refileRoute(next, 'route-duplicate')) out.push(next.pathId);
    }
    return out;
  };
  //Route ids whose ANY control point falls inside a marquee/lasso selection descriptor.
  B._routeIdsInSelection = function(desc){
    var SM = ALand.runtime.tools.SelectionMask, defs = B.routeDefs(), out = [];
    if(!SM) return out;
    for(var k in defs){
      if(!defs.hasOwnProperty(k)) continue;
      var pts = defs[k].points || [];
      for(var i = 0; i < pts.length; i++){
        if(SM.weightAt(desc, pts[i].x, pts[i].z) > 0.001){ out.push(k); break; }
      }
    }
    return out;
  };
  //Delete a route: a `removed` path op (vector + instances fold away) + a grouped
  //null-carve supersede (terrain returns). One undo restores both.
  B._deleteRoute = function(pathId){
    var layerId = LBP._targetPathsLayerId();
    var defs = B.routeDefs(), def = defs[pathId];
    if(layerId == null || !def) return false;
    LBP._routeChange = true;   //the roads it met may need re-cutting (routes.js _cutTo)
    var op = L.Operation({ layerId: layerId, kind: 'path', toolId: 'route-delete',
                           payload: { pathId: pathId, removed: true } });
    B.layers.recordStroke(layerId, op);
    ALand.runtime.layers.ObjectCompositor.fold(B.layers._stack.find(layerId));
    LBP._commitRouteCarve({ pathId: pathId, params: def.params }, null, op.action);
    delete B._routeSolves[pathId];
    //The roads it met lose an arm: their junctions re-agree (or go) and those roads re-cut, in
    //this undo group — not on whatever road the user edits next.
    LBP._syncJunctionCarves(op.action);
    _afterRouteChange();
    return true;
  };
  //The full commit used by the drawing tool: file the def, carve, and make sure the
  //ribbon's texture layer exists. `def` arrives solved (bridge attaches instances/spans).
  B._commitRouteAll = function(def, solveEntry, toolId){
    var op = B._placeRoute(def, toolId);
    if(!op) return false;
    LBP._commitRouteCarve(def, solveEntry, op.action);
    //A freshly drawn route may have just CREATED a junction (that is what its joins are), so
    //the discs get cut in the same undo group as the road that made them.
    LBP._syncJunctionCarves(op.action);
    if(def.params && def.params.materialId) B._ensureRouteTextureLayer(def.params.materialId);
    return true;
  };

  //Re-sync placed instances (e.g. after an asset's import scale changed in the inspector) so the
  //new base scale takes effect immediately. Cheap — modest instance counts.
  B._refreshObjects = function(){
    if(B._routeMeshesOwed) B._routeMeshesOwed();   //a kit piece's config/material may have changed
    LBP._scheduleObjectRecompute(); _scheduleObjectShaping(null);
  };

  //--- object ground shaping ------------------------------------------------------------
  //Objects that declare a `shape` (a tree's root mound, a house's levelled pad) disturb the
  //ground they stand on, and that disturbance is REAL height data, not a decal: the navmesh, the
  //water solve, erosion and the exported tiles all read it. This is the route-carve machinery
  //applied to objects — one auto-managed terrain layer, one derived `bake` op per objects layer,
  //superseded by shapeLayerId, grouped with the placement op so one undo reverts both.
  //
  //ONE op per LAYER, not per instance: scatter-painting a wood files a single re-rasterized grid,
  //not three hundred stacked ops.
  var OBJECT_SHAPE_LAYER = 'Object shaping';
  function _ensureObjectShapeLayer(){
    var stack = B.layers._stack, ls = stack.layers, i;
    for(i = 0; i < ls.length; i++){
      if(ls[i].kind === 'terrain' && ls[i].name === OBJECT_SHAPE_LAYER) return ls[i].id;
    }
    var rootId = null;
    for(i = 0; i < ls.length; i++){
      if(ls[i].kind === 'group' && ls[i].root && ls[i].chunk === 'terrain'){ rootId = ls[i].id; break; }
    }
    var l = L.Layer({ kind: 'terrain', name: OBJECT_SHAPE_LAYER, parentId: rootId, blend: 'add' });
    stack.add(l);
    if(B.layers._bump) B.layers._bump();
    return l.id;
  }

  //The newest shaping op's payload for an objects layer (the one the fold currently applies), or
  //null. Undo pops ops off the log, so this always describes the ground as it stands.
  function _objectShapePayload(shapeLayerId){
    var ls = B.layers._stack.layers;
    for(var i = 0; i < ls.length; i++){
      var l = ls[i];
      if(l.kind !== 'terrain' || l.name !== OBJECT_SHAPE_LAYER || !l.opLog) continue;
      for(var j = l.opLog.ops.length - 1; j >= 0; j--){
        var op = l.opLog.ops[j], p = op && op.payload;
        if(op && op.kind === 'bake' && p && p.shapeLayerId === shapeLayerId) return p;
      }
    }
    return null;
  }
  //The newest shaping grid for an objects layer, or null.
  function _objectShapeAsset(shapeLayerId){
    var p = _objectShapePayload(shapeLayerId);
    return (p && p.bakeId && B._bakeAssets) ? B._bakeAssets[p.bakeId] : null;
  }
  //Everything a layer's shaping grid is rasterized FROM, as one string. Filed on the bake op
  //(payload.sig) so the next edit can tell whether it changed anything the ground cares about.
  //
  //WHY: every move/rotate/scale/place/erase on an objects layer used to re-rasterize the WHOLE
  //layer's shaping grid and file a new bake — even when the thing edited shapes nothing (a lamp
  //next to a house with a pad). That bake re-folds the terrain over the bbox of every shaped
  //object on the layer, force-re-drops every object, sound and light, re-folds height-masked
  //textures and throws every route solve away: seconds of work for an edit that changed no
  //ground. Rotation never changes a shape item either (reach is a radius), so turning even a
  //house is now free.
  function _objectShapeSig(items){
    var parts = new Array(items.length);
    for(var i = 0; i < items.length; i++){
      var it = items[i];
      parts[i] = it.kind + ':' + it.x.toFixed(3) + ',' + it.z.toFixed(3) + ',' + (+it.radiusM).toFixed(3) + ',' +
                 (+it.heightM).toFixed(3) + ',' + (+it.innerM).toFixed(3);
    }
    return parts.join(';');
  }
  //True when the grid currently folded for this layer was rasterized from exactly these items.
  function _objectShapeUnchanged(objectsLayerId, items){
    var p = _objectShapePayload(objectsLayerId);
    if(!p) return !items.length;                 //nothing filed and nothing to file
    if(p.sig == null) return false;               //filed before signatures existed: re-file once
    return p.sig === _objectShapeSig(items);
  }

  //The ground WITHOUT this layer's own shaping — the anti-creep sampler. Rasterizing against the
  //already-mounded ground would measure our own mound and raise it again on every recompute, so
  //we subtract the stored delta back out to recover the pre-shape surface exactly. (Identical in
  //spirit and in shape to _routeGroundSampler; same bug, same cure.)
  function _objectShapeGroundSampler(shapeLayerId){
    var d = B.director;
    var asset = _objectShapeAsset(shapeLayerId);
    if(!asset || !asset.delta) return function(x, z){
      var h = B.ground0At(x, z, NaN);
      if(h !== h) B._ground0Stats.nan++;
      return h;
    };
    var vr = ALand.core.heightEncoding(d.mapJson);
    var vScale = (vr[1] - vr[0]) || 1;
    var LRep = ALand.runtime.layers.LayerReplay;
    //Through the same inverse the route carve uses, and for the same reason: the mound the ground
    //received is the grid RESAMPLED ONTO THE TEXEL LATTICE, so subtracting a bilinear read of the
    //grid leaves a rim of residue around every shaped object — which the next recompute mounds
    //again. See LayerReplay.appliedDeltaAt and tests/test-paths/check-fixpoint.js.
    //Same LOD-0 pin as the route carve, for the same reason — and this one rasterizes at
    //0.5 m cells (ObjectShaping.rasterize below), so reading a surface that may be 16 m per
    //texel is the bug at four times the resolution.
    return function(x, z){
      var hy = B.ground0At(x, z, NaN);
      if(hy !== hy){ B._ground0Stats.nan++; return NaN; }
      return hy - LRep.appliedDeltaAt(d, asset, x, z, 1, 0) * vScale;
    };
  }

  //The shaping items an objects layer contributes: its instances, resolved through each asset's
  //shape config. Returns [] when nothing on the layer shapes anything (the common case — grass).
  function _objectShapeItems(layer){
    var out = [];
    var insts = (layer && layer.objects && layer.objects.instances) || [];
    var cache = {}, fpCache = {};
    for(var i = 0; i < insts.length; i++){
      var it = insts[i];
      if(!it || !it.assetId) continue;
      var sh = cache[it.assetId];
      if(sh === undefined){
        var a = B.objects.getAsset(it.assetId);
        sh = cache[it.assetId] = a ? ALand.runtime.ObjectLibrary.shapeOf(a.config) : null;
      }
      if(!sh || sh.kind === 'none') continue;
      //A bigger instance disturbs more ground — scale the reach with it, not the depth (a
      //sapling and an oak of the same species differ in spread more than in mound height).
      //Reach is a HORIZONTAL measure, so a stretched instance spreads by its widest ground
      //axis; heightM stays put (see the sapling/oak note above).
      var sA = ALand.runtime.ObjectLibrary.scaleAxesOf(it);
      var s = Math.max(sA[0], sA[2]);
      var radiusM = sh.radiusM * s, innerM = sh.innerM * s;
      //A pad with no Flat centre set levels the object's FOOTPRINT, not a point: with inner 0 the
      //ground is only fully level under the origin and the smoothstep is already half-way back to
      //the slope by the walls, so one side of a house on a hill hangs in the air. An explicit
      //Flat centre is the artist's call and is honoured exactly. The reach grows to keep a
      //blend skirt outside the flat zone.
      if(sh.kind === 'pad' && !(sh.innerM > 0)){
        var fp = fpCache[it.assetId];
        if(fp === undefined) fp = fpCache[it.assetId] = ALand.runtime.ObjectLibrary.footprintRadiusOf(B.objects.getAsset(it.assetId));
        innerM = fp * s;
        if(radiusM < innerM + 1) radiusM = innerM + 1;
      }
      out.push({ x: it.x, z: it.z, kind: sh.kind, radiusM: radiusM,
                 heightM: sh.heightM, innerM: innerM });
    }
    return out;
  }

  //Rasterize + file one objects layer's shaping. `group` ties it to the placement op so a single
  //undo reverts object and ground together. A layer with nothing left to shape files a null-bake
  //supersede — the previous grid stops folding, and the ground comes back.
  //`force` re-files even when the items are unchanged: the provisional-grid refile (same items,
  //better ground) and an asset config change (the caller can't vouch for what moved).
  function _commitObjectShaping(objectsLayerId, group, force){
    var OS = ALand.runtime.terrain && ALand.runtime.terrain.ObjectShaping;
    var d = B.director;
    var size = B.getWorldSize();
    if(!OS || !d || !size) return;
    var layer = B.layers._stack.find(objectsLayerId);
    if(!layer) return;
    var items = _objectShapeItems(layer);
    var had = !!_objectShapeAsset(objectsLayerId);
    if(!items.length && !had) return;          //nothing to shape and nothing to undo — no op
    if(!force && _objectShapeUnchanged(objectsLayerId, items)) return;   //edit touched no shaped ground

    var layerId = _ensureObjectShapeLayer();
    var payload = { shapeLayerId: objectsLayerId, bakeId: null, sig: _objectShapeSig(items) };
    var st = B._ground0Stats, fell0 = st.fallback, nan0 = st.nan;
    if(items.length){
      var grid = OS.rasterize(items, {
        sampleHeight: _objectShapeGroundSampler(objectsLayerId),
        gridSpacing: 0.5
      });
      //Same refusal as the route carve: a mound solved against getHeightAt's default of 0 m is
      //a crater, not a mound. See _commitRouteCarve.
      if(st.nan > nan0){
        console.warn('[a-faraway-land] object shaping on layer ' + objectsLayerId + ': ' + (st.nan - nan0) +
                     ' ground sample(s) found NO tile at any lod — NOT filed.');
        _warmObjectShapeGround(objectsLayerId, items, group, true);
        return;
      }
      if(grid){
        var vr = ALand.core.heightEncoding(d.mapJson);
        var vScale = (vr[1] - vr[0]) || 1;
        for(var i = 0; i < grid.delta.length; i++) grid.delta[i] /= vScale;   //world m → normalized
        payload.bakeId = B._storeGridAsset({
          delta: grid.delta, w: grid.w, h: grid.h, worldX: size[0], worldZ: size[1],
          originX: grid.originX, originZ: grid.originZ, spanX: grid.spanX, spanZ: grid.spanZ
        }, 'objshape');
        payload.region = { originX: grid.originX, originZ: grid.originZ, spanX: grid.spanX, spanZ: grid.spanZ };
      }
    }
    if(!payload.bakeId && !had) return;
    var op = L.Operation({ layerId: layerId, kind: 'bake', toolId: 'objshape',
                           group: (group != null ? group : null), params: {}, payload: payload });
    B.layers.appendLayerOp(layerId, op);
    //Provisional if any sample read a box-filtered tile — a 0.5 m shaping grid off a surface that
    //may be 16 m per texel. Warm the footprints and re-file into the same undo group.
    if(items.length && st.fallback > fell0) _warmObjectShapeGround(objectsLayerId, items, group, false);
    LBP._afterDeltaCommit();
  }

  //Fetch the LOD-0 ground under a layer's shaped footprints. `refile` re-runs the commit when it
  //lands (the provisional/refused case); otherwise this is the speculative warm fired from
  //_scheduleObjectShaping, which has the 250 ms debounce window to work in.
  var _shapeWarming = {};
  function _warmObjectShapeGround(objectsLayerId, items, group, refile){
    if(!items || !items.length) return;
    if(_shapeWarming[objectsLayerId]) return;
    var xs = [], zs = [], reach = 0;
    for(var i = 0; i < items.length; i++){
      xs.push(items[i].x); zs.push(items[i].z);
      var r = (items[i].radiusM || 0) + 2;
      if(r > reach) reach = r;
    }
    _shapeWarming[objectsLayerId] = true;
    B.ensureGround0Along(xs, zs, reach).then(function(n){
      delete _shapeWarming[objectsLayerId];
      if(refile && n) _commitObjectShaping(objectsLayerId, group, true);
    }, function(){ delete _shapeWarming[objectsLayerId]; });
  }

  //Coalesce: a scatter stroke files one op but an erase drag files several, and each re-rasterize
  //walks the layer's whole instance list. Debounced so a burst settles into one recompute.
  //
  //NOTE the loop this closes: shaping raises the ground → _afterDeltaCommit re-drops the objects
  //→ the tree rides up on its own mound. It converges only because the sampler above measures the
  //PRE-shape ground, so the mound is always the same height above the original surface.
  //
  //A pending grid belongs to exactly ONE user action — that is what makes the undo group exact —
  //so anything about to file a SECOND action must flush the first through
  //`_flushObjectShaping()` BEFORE it mutates the layer. Flushed AFTER the mutation instead, the
  //pending grid would rasterize the NEW instance list while still carrying the OLD action's
  //group — and undoing that older action would take the newer object's mound away with it.
  //_shapePending[id] = 1 (re-file only if the shape items changed) or 2 (force a re-file).
  var _shapeTimer = null, _shapePending = {}, _shapeGroup = null;
  function _flushObjectShaping(){
    if(_shapeTimer){ clearTimeout(_shapeTimer); _shapeTimer = null; }
    var pending = _shapePending, g = _shapeGroup, id;
    _shapePending = {}; _shapeGroup = null;
    for(id in pending){ if(pending.hasOwnProperty(id)) _commitObjectShaping(id, g, pending[id] === 2); }
  }
  function _scheduleObjectShaping(objectsLayerId, group){
    if(objectsLayerId){ if(!_shapePending[objectsLayerId]) _shapePending[objectsLayerId] = 1; }
    else {   //null = "whatever is out there" (an asset's shape config changed under us)
      var ls = B.layers._stack.layers;
      for(var i = 0; i < ls.length; i++) if(ls[i].kind === 'objects') _shapePending[ls[i].id] = 2;
    }
    if(group != null) _shapeGroup = group;
    if(_shapeTimer) clearTimeout(_shapeTimer);
    //Warm inside the debounce window, so the flush 250 ms from now reads LOD-0 ground rather than
    //filing a provisional grid and re-filing it. _flushObjectShaping stays SYNCHRONOUS — callers
    //flush it before mutating a layer, and an async flush would file the old action's grid against
    //the new instance list (see its own note).
    for(var pid in _shapePending){
      if(!_shapePending.hasOwnProperty(pid)) continue;
      var pl = B.layers._stack.find(pid);
      if(!pl) continue;
      var its = _objectShapeItems(pl);
      //No warm for an edit that will file nothing (see _objectShapeSig).
      if(_shapePending[pid] !== 2 && _objectShapeUnchanged(pid, its)) continue;
      _warmObjectShapeGround(pid, its, null, false);
    }
    _shapeTimer = setTimeout(_flushObjectShaping, 250);
  }
  B._scheduleObjectShaping = _scheduleObjectShaping;
  B._flushObjectShaping = _flushObjectShaping;

  //The active objects layer's procedural mask spec (or null when inactive). bridge.js scatter/
  //line/path gate each candidate point by it, so placement respects height/slope/aspect/curvature/insolation/wind.
  B._activeObjectMask = function(){
    var id = LBP._targetObjectLayerId(), l = id ? B.layers._stack.find(id) : null;
    if(!l) return null;
    var m = LBP._gateOf(l.maskRef).mask;
    return (m && L.maskActive && L.maskActive(m)) ? m : null;
  };
  //Every OTHER gate on the active objects layer's placement: its linked library mask, plus
  //each ancestor folder's procedural mask and linked mask (objects have no compositing — a
  //folder's masks simply gate everything placed under it). → { refs:[maskRef], procs:[spec] }.
  B._activeObjectGates = function(){
    var id = LBP._targetObjectLayerId(), stack = B.layers._stack, l = id ? stack.find(id) : null;
    var out = { refs: [], procs: [] };
    if(!l) return out;
    //The layer's own link: a one-step live mask already came back as _activeObjectMask's spec.
    var lg = LBP._gateOf(l.maskRef);
    if(lg.maskRef) out.refs.push(lg.maskRef);
    var p = l.parentId, guard = 0;
    while(p && guard++ < 64){
      var g = stack.find(p); if(!g) break;
      if(!g.root){
        var gg = LBP._gateOf(g.maskRef);
        if(gg.maskRef) out.refs.push(gg.maskRef);
        if(L.maskActive(gg.mask)) out.procs.push(gg.mask);
      }
      p = g.parentId;
    }
    return out;
  };

  //Ghost-preview a list of (uncommitted) instances on the live surface, and clear it.
  B._previewObjects = function(instances){
    if(!B.director || !B.director._objectInstancer) return;
    B.director._objectInstancer.setPreviewInstances(instances || [], LBP._objectReplayCtx().resolveAsset);
  };
  //ADD to the ghost preview instead of replacing it. Scatter is the only caller and the only
  //tool that needs it: it accumulates a stroke a few instances at a time, so replacing the whole
  //preview per dab made the brush quadratic in the number of tufts painted.
  B._previewObjectsAppend = function(instances){
    if(!B.director || !B.director._objectInstancer || !instances || !instances.length) return;
    B.director._objectInstancer.appendPreviewInstances(instances, LBP._objectReplayCtx().resolveAsset);
  };
  B._clearObjectPreview = function(){ if(B.director && B.director._objectInstancer) B.director._objectInstancer.clearPreview(); };

  //Binary test: is (ix,iz) inside the brush footprint at a dab? Honors the brush SHAPE — an
  //imported tip (alpha > threshold) or the procedural round↔square metric (shapeNd < 1). No soft
  //falloff: erase is all-or-nothing. shape = { squareness, tip } | null (null → plain round).
  function _instInBrush(ix, iz, dab, radius, shape){
    var dx = ix - dab.worldX, dz = iz - dab.worldZ;
    if(shape && shape.tip) return shape.tip.weight(dx, dz, radius) > 0.15;
    var sq = shape ? (shape.squareness || 0) : 0;
    return ALand.runtime.tools.shapeNd(dx / radius, dz / radius, sq) < 1;
  }
  //Instance ids in the target objects layer under the (shaped) brush at any dab. Path-owned
  //instances (carry a .pathId) are a re-editable unit — the Erase brush leaves them intact.
  function _objectIdsInRegion(layer, dabs, radius, shape){
    var insts = L.ObjectCompositor.fold(layer), ids = [];
    for(var i = 0; i < insts.length; i++){
      if(insts[i].pathId) continue;   //part of a vector path → reshape/remove the path, not erase
      var ix = insts[i].x, iz = insts[i].z;
      for(var j = 0; j < dabs.length; j++){
        if(_instInBrush(ix, iz, dabs[j], radius, shape)){ ids.push(insts[i].id); break; }
      }
    }
    return ids;
  }

  //Live Erase preview: hide (don't delete) the brushed instances as the drag moves, so they
  //vanish under the cursor. Transient — the commit (B._eraseObjects) or any sync clears it.
  B._previewEraseHide = function(dabs, radius, shape){
    var layerId = LBP._targetObjectLayerId();
    if(layerId == null || !B.director || !B.director._objectInstancer || !dabs || !dabs.length) return;
    var ids = _objectIdsInRegion(B.layers._stack.find(layerId), dabs, radius, shape), map = {};
    for(var i = 0; i < ids.length; i++) map[ids[i]] = 1;
    B.director._objectInstancer.setHiddenIds(map);
  };

  //Erase: from the target objects layer's instances, remove those under the (shaped) brush at
  //any dab. Files ONE 'erase' op (removedIds) — undoable like any other op. Returns count.
  B._eraseObjects = function(dabs, radius, shape){
    var layerId = LBP._targetObjectLayerId();
    if(layerId == null || !dabs || !dabs.length) return 0;
    var layer = B.layers._stack.find(layerId);
    var removed = _objectIdsInRegion(layer, dabs, radius, shape);
    //A linked object is ONE object: brushing any part of it erases all of it (as a pick or a
    //marquee takes all of it), and the lights attached to it go too, in the same undo step.
    if(removed.length && B._expandLinks) removed = B._expandLinks(removed);
    if(!removed.length){
      //Nothing hit — drop any live preview hide so the view is authoritative again.
      if(B.director && B.director._objectInstancer) B.director._objectInstancer.setHiddenIds(null);
      return 0;
    }
    _flushObjectShaping();       //the previous action's mound, filed under the previous action
    var hungE = B._lightsAttachedTo ? B._lightsAttachedTo(removed, layerId) : [];
    var op = L.Operation({ layerId: layerId, kind: 'erase', toolId: 'erase', payload: { removedIds: removed } });
    B.layers.recordStroke(layerId, op);
    B._lastObjectOp = op;
    if(hungE.length && B._deleteLightGroups) B._deleteLightGroups(hungE, op.action);
    L.ObjectCompositor.fold(layer);
    if(B.layers._bump) B.layers._bump();
    LBP._scheduleObjectRecompute();
    _scheduleObjectShaping(layerId, op.action);   //erasing a tree takes its mound with it
    if(B.onChange) B.onChange();
    return removed.length;
  };

  //Delete a known set of instance ids (the Delete/Backspace key on the Objects selection).
  //Same 'erase' op as the brush eraser, so undo/redo/save/reload come for free via the op log.
  //Returns the count removed.
  //`onLayerId` (optional): delete from that objects layer instead of the target one (a Cut made
  //in Light mode takes an attached light's parent from whatever layer it lives on).
  B._deleteObjectsByIds = function(ids, onLayerId){
    var layerId = onLayerId != null ? onLayerId : LBP._targetObjectLayerId();
    if(layerId == null || !ids || !ids.length) return 0;
    var layer = B.layers._stack.find(layerId);
    _flushObjectShaping();       //the previous action's mound, filed under the previous action
    //Lights ATTACHED to these objects are part of them (a lantern on a post): they go too, in
    //the same undo group, so one Ctrl+Z brings the post back with its lantern on it.
    var hung = B._lightsAttachedTo ? B._lightsAttachedTo(ids, layerId) : [];
    var op = L.Operation({ layerId: layerId, kind: 'erase', toolId: 'delete', payload: { removedIds: ids.slice() } });
    B.layers.recordStroke(layerId, op);
    B._lastObjectOp = op;
    if(hung.length && B._deleteLightGroups) B._deleteLightGroups(hung, op.action);
    L.ObjectCompositor.fold(layer);
    if(B.layers._bump) B.layers._bump();
    LBP._scheduleObjectRecompute();
    _scheduleObjectShaping(layerId, op.action);
    if(B.onChange) B.onChange();
    return ids.length;
  };

  //Recompute the chunk a change belongs to. Structural changes (move/delete with no
  //layer) touch both; texture recompute is idempotent so running it spuriously is safe.
  function _recomputeFor(layer, op){
    var chunk = layer ? B.layers._stack.chunkOf(layer) : null;
    if(chunk === 'objects'){ LBP._scheduleObjectRecompute(); return; }
    if(chunk === 'sound'){ LBP._scheduleSoundRecompute(); return; }
    //Ambience beds. Without this branch a bed fell through to the catch-all below and every
    //visibility toggle, opacity nudge and playlist assignment kicked a FULL terrain + texture
    //+ object + lighting recompute — seconds of work to change which clip a region plays, and
    //very visible mid-paint. A bed touches exactly two things: its painted overlay and the
    //soundscape.
    if(chunk === 'bed'){ LBP._scheduleSoundRecompute(); if(B._refreshAmbience) B._refreshAmbience(); return; }
    if(chunk === 'lighting'){ LBP._scheduleLightingRecompute(); return; }
    if(chunk === 'water'){ LBP._scheduleWaterRecompute(); return; }
    if(chunk === 'texture'){
      //Undo/redo/delete of one stroke → author just that op's footprint (the Ctrl-Z lag on
      //large brushes). Structural changes (no op: visibility/opacity/mask/reorder) re-fold all.
      var ids = op ? LBP._opFootprintTiles(op) : null;
      if(ids && ids.length) LBP._scheduleTextureTiles(ids); else LBP._scheduleTextureRecompute();
    }
    //Terrain first (it rewrites the height tiles), then textures so masks read the
    //updated surface — but only when a texture layer actually depends on height, and only
    //over the (undone/redone) sculpt op's footprint, not every loaded tile.
    else if(chunk === 'terrain'){
      LBP._scheduleRecompute();
      if(LBP._textureDependsOnHeight()){
        var tids = op ? LBP._opFootprintTiles(op) : null;
        if(tids && tids.length) LBP._scheduleTextureTiles(tids); else LBP._scheduleTextureRecompute();
      }
      //Visibility/opacity/blend/undo of a terrain layer moves the ground under any placed
      //objects → re-drop them onto the recomposed surface (scheduled AFTER the recompute's
      //rAF so it samples the updated heights). Without this, hiding a layer re-streamed tiles
      //(redropping via onTileLoaded) but showing it re-folded in place — so objects dropped on
      //hide and never rose again on show.
      LBP._scheduleObjectRedrop();
      LBP._scheduleSoundRedrop();                   //emitters drop onto the same moved ground
      LBP._scheduleLightingRedrop();                //…and ground-relative lights re-seat too
      //Routes need MORE than a re-drop: their cached solve is keyed on geometry + params
      //only, so the ground is not in the signature. A visibility toggle, opacity nudge,
      //reorder or undo re-folds the terrain and re-bends the meshes against a profile —
      //and a span classification — derived from the OLD surface. Solves are cheap and the
      //sig check keeps this from thrashing.
      if(B._invalidateRouteSolves) B._invalidateRouteSolves();
    }
    //Route meshes are asked for EXPLICITLY: they used to ride every object recompute, which no
    //longer rebuilds them unless an asset loaded (instances.js _assetReadyKey) — and a paths
    //layer's undo/visibility/delete lands here.
    else { LBP._scheduleRecompute(); LBP._scheduleTextureRecompute(); LBP._scheduleObjectRecompute(); LBP._scheduleSoundRecompute(); LBP._scheduleLightingRecompute(); LBP._scheduleRouteMeshes(); }
  }
  //Undo / redo / history delete can make an OLDER grid live (or one step from live). Old
  //undo-only grids stay on disk until then (save.js lazy grid loading), so top the store up —
  //coalesced, since one grouped undo recomposes several layers.
  var _gridTopUp = false;
  function _ensureLiveGridsSoon(){
    if(_gridTopUp || !B.ensureLiveGrids) return; _gridTopUp = true;
    setTimeout(function(){ _gridTopUp = false; B.ensureLiveGrids(); }, 0);
  }
  B.layers.onRecompose = function(layer, op){ _recomputeFor(layer || null, op || null); _ensureLiveGridsSoon(); };
  B.layers.onDeleteOp  = function(){ LBP._scheduleRecompute(); LBP._scheduleTextureRecompute(); LBP._scheduleObjectRecompute(); LBP._scheduleSoundRecompute(); LBP._scheduleLightingRecompute(); LBP._scheduleRouteMeshes(); _ensureLiveGridsSoon(); };

  //File a selection TRANSFORM as one replayable Operation (height or coverage). The live
  //tiles were already deformed by the gizmo's preview (height) or will be folded on the
  //scheduled recompute (coverage); recording the op is what makes it survive recompute,
  //undo (op-log pop + replay), save, and reload. Defaults to the active layer; `extra`
  //(optional) = { layerId, group } for the coverage ops a geometry cut/paste files on
  //the texture layers it carries along (group-tagged so undo treats them as one action).
  //Returns the filed Operation (its .action seeds the group id) or null.
  B._fileTransform = function(payload, extra){
    var layerId = (extra && extra.layerId != null) ? extra.layerId : LBP._targetLayerId();
    if(layerId == null) return null;
    var op = L.Operation({ layerId: layerId, kind: 'transform', toolId: 'transform', payload: payload,
                           group: extra && extra.group != null ? extra.group : null });
    B.layers.recordStroke(layerId, op);
    var layer = B.layers._stack.find(layerId);
    var chunk = layer && B.layers._stack.chunkOf(layer);
    if(chunk === 'texture'){
      LBP._scheduleTextureRecompute();              //coverage transform only shows once re-folded
    } else if(chunk === 'terrain'){
      if(B._needsFold && B._needsFold()) B._scheduleRecompute();   //else the live preview tiles stand
      if(LBP._textureDependsOnHeight()) LBP._scheduleTextureRecompute();   //masks track the moved surface
      LBP._scheduleObjectRedrop();                  //ground moved under any placed objects
      LBP._scheduleSoundRedrop();                   //…and under any placed emitters
      LBP._scheduleLightingRedrop();                //…and under any placed lights
    } else {
      LBP._scheduleRecompute(); LBP._scheduleTextureRecompute();
    }
    if(B.onChange) B.onChange();
    return op;
  };
})();
