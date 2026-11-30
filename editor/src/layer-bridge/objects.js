//layer-bridge/objects.js — Object selection + transform, editable vector paths, route defs.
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
  LBP._targetPathsLayerId = _targetPathsLayerId;

  //--- object selection + transform -------------------------------------------
  //Ids of the target objects layer's instances whose centre falls inside a SELECTION
  //descriptor (marquee/lasso) — the object analogue of _objectIdsInRegion, using the
  //shared SelectionMask weight. Pieces of a Line/Path run count too (selecting some is fine).
  B._objectIdsInSelection = function(desc){
    var id = LBP._targetObjectLayerId(), layer = id ? B.layers._stack.find(id) : null;
    if(!layer || !desc) return [];
    var SM = ALand.runtime.tools.SelectionMask;
    var insts = L.ObjectCompositor.fold(layer), ids = [];
    for(var i = 0; i < insts.length; i++){
      if(SM.weightAt(desc, insts[i].x, insts[i].z) > 0.001) ids.push(insts[i].id);
    }
    return ids;
  };

  //Nearest instance (run pieces included) to a world point within maxDist metres: the
  //click-pick's fallback when the ray misses every mesh. id|null.
  B._objectIdAt = function(wx, wz, maxDist){
    var id = LBP._targetObjectLayerId(), layer = id ? B.layers._stack.find(id) : null;
    if(!layer) return null;
    var insts = L.ObjectCompositor.fold(layer), best = null, md = (maxDist || 4), bestD = md * md;
    for(var i = 0; i < insts.length; i++){
      var dx = insts[i].x - wx, dz = insts[i].z - wz, d = dx * dx + dz * dz;
      if(d < bestD){ bestD = d; best = insts[i].id; }
    }
    return best;
  };

  //Nearest instance to a world point across ALL objects layers → {layerId, id}|null. The
  //light attach pick uses this (the anchor object may live on any layer, not just the target).
  B._objectItemAt = function(wx, wz, maxDist){
    var ls = B.layers._stack.layers, best = null, md = (maxDist || 4), bestD = md * md;
    for(var li = 0; li < ls.length; li++){
      if(ls[li].kind !== 'objects') continue;
      var insts = L.ObjectCompositor.fold(ls[li]);
      for(var i = 0; i < insts.length; i++){
        if(insts[i].pathId) continue;
        var dx = insts[i].x - wx, dz = insts[i].z - wz, d = dx * dx + dz * dz;
        if(d < bestD){ bestD = d; best = { layerId: ls[li].id, id: insts[i].id }; }
      }
    }
    return best;
  };

  B._targetObjectLayer = function(){ return LBP._targetObjectLayerId(); };

  //The objects layer an instance id lives on (any visible-or-not objects layer), or null.
  //Selection and transforms only ever act on the TARGET layer, so a click that lands on an
  //object from another layer has to make that layer the active one first (see SEL.objects.pick).
  B._objectLayerOf = function(id){
    var ls = B.layers._stack.layers;
    for(var li = 0; li < ls.length; li++){
      if(ls[li].kind !== 'objects') continue;
      var insts = L.ObjectCompositor.fold(ls[li]);
      for(var i = 0; i < insts.length; i++) if(insts[i].id === id) return ls[li].id;
    }
    return null;
  };

  //Every id in the Line/Path run that instance `id` belongs to (target objects layer), or null
  //when it is a loose object. Clicking one wall piece selects the whole wall through this.
  B._pathRunIds = function(id){
    var lid = LBP._targetObjectLayerId(), layer = lid ? B.layers._stack.find(lid) : null;
    if(!layer || id == null) return null;
    var insts = L.ObjectCompositor.fold(layer), pid = null, out = [], i;
    for(i = 0; i < insts.length; i++) if(insts[i].id === id){ pid = insts[i].pathId; break; }
    if(pid == null) return null;
    for(i = 0; i < insts.length; i++) if(insts[i].pathId === pid) out.push(insts[i].id);
    return out;
  };

  //True when EVERY id is a piece of a Line/Path run (the rotate gizmo turns such a selection rigidly).
  B._allRunPieces = function(ids){
    var insts = B.objectInstancesByIds(ids);
    if(!insts.length || insts.length < ids.length) return false;
    for(var i = 0; i < insts.length; i++) if(!insts[i].pathId) return false;
    return true;
  };

  //Detach: end the path ownership of every run the given ids belong to. The pieces stay put
  //(and keep any move/rotate/scale they have had) but become loose objects you can pick one at
  //a time. One 'path' op per run, so each is one undo step. Returns the number of runs freed.
  B._detachRuns = function(ids){
    var layerId = LBP._targetObjectLayerId();
    if(layerId == null || !ids || !ids.length) return 0;
    var layer = B.layers._stack.find(layerId), insts = L.ObjectCompositor.fold(layer), set = {}, runs = {}, n = 0, i;
    for(i = 0; i < ids.length; i++) set[ids[i]] = 1;
    for(i = 0; i < insts.length; i++) if(set[insts[i].id] && insts[i].pathId) runs[insts[i].pathId] = 1;
    LBP._flushObjectShaping();
    for(var pid in runs){
      if(!runs.hasOwnProperty(pid)) continue;
      B.layers.recordStroke(layerId, L.Operation({ layerId: layerId, kind: 'path', toolId: 'detach', payload: { pathId: pid, detach: true } }));
      n++;
    }
    if(n){
      L.ObjectCompositor.fold(layer);
      if(B.layers._bump) B.layers._bump();
      LBP._scheduleObjectRecompute();
      if(B.onChange) B.onChange();
    }
    return n;
  };

  //Folded instance objects for a set of ids (from the target objects layer), in id order.
  B.objectInstancesByIds = function(ids){
    var id = LBP._targetObjectLayerId(), layer = id ? B.layers._stack.find(id) : null;
    if(!layer || !ids || !ids.length) return [];
    var insts = L.ObjectCompositor.fold(layer), set = {}, out = [];
    for(var i = 0; i < ids.length; i++) set[ids[i]] = 1;
    for(var j = 0; j < insts.length; j++) if(set[insts[j].id]) out.push(insts[j]);
    return out;
  };

  //File a non-destructive transform of the selected instances as ONE 'xform' op (delta about
  //pivot). Undo/redo/save/reload come for free via the op log + ObjectCompositor fold.
  B.fileObjectTransform = function(payload){
    var layerId = LBP._targetObjectLayerId();
    if(layerId == null || !payload || !payload.ids || !payload.ids.length) return false;
    LBP._flushObjectShaping();       //the previous action's mound, filed under the previous action
    var op = L.Operation({ layerId: layerId, kind: 'xform', toolId: 'transform', payload: payload });
    B.layers.recordStroke(layerId, op);
    L.ObjectCompositor.fold(B.layers._stack.find(layerId));
    if(B.layers._bump) B.layers._bump();
    LBP._scheduleObjectRecompute();
    LBP._scheduleObjectShaping(layerId, op.action);   //a moved house takes its pad with it
    if(B.onChange) B.onChange();
    return true;
  };

  //Live preview of an in-progress transform (not recorded): rebuild the object plan but
  //replace the target layer's selected instances with their provisional transform, then sync
  //the instancer immediately. `_endObjectTransformPreview` just re-runs the committed recompute
  //(re-folds from the op log), so it doubles as the "revert preview" on cancel.
  B.previewObjectTransform = function(ids, payload){
    if(!B.director || !B.director._ready) return;
    var targetId = LBP._targetObjectLayerId();
    var plan = LBP._buildObjectPlan(), set = {};
    for(var i = 0; i < (ids || []).length; i++) set[ids[i]] = 1;
    for(var p = 0; p < plan.length; p++){
      if(plan[p].layerId !== targetId) continue;
      var src = plan[p].instances, out = new Array(src.length);
      for(var j = 0; j < src.length; j++){
        out[j] = set[src[j].id] ? L.ObjectCompositor.applyXform(src[j], payload) : src[j];
      }
      plan[p] = { layerId: plan[p].layerId, instances: out };
    }
    L.ObjectCompositor.recompute(B.director, plan, LBP._objectReplayCtx());
  };
  B._endObjectTransformPreview = function(){ LBP._runObjectRecompute(); };

  //Duplicate: file a 'place' op of CLONES (fresh ids) of the given instances, offset by
  //(dx,dz). The originals stay put; returns the new ids so the caller can select the copies.
  B._duplicateObjects = function(ids, dx, dz){
    var src = B.objectInstancesByIds(ids);
    if(!src.length) return [];
    return B._placeCopies(src, B._runDefsFor(src), dx, dz, 'duplicate');
  };

  //Snapshot the vector def of every Line/Path run that `insts` contains IN FULL (all of its
  //pieces). A run you copy whole stays a run; a handful of its pieces is just loose objects.
  //→ { pathId: {points, curve, seed, params, palette} }
  B._runDefsFor = function(insts){
    var lid = LBP._targetObjectLayerId(), layer = lid ? B.layers._stack.find(lid) : null, out = {};
    if(!layer || !insts || !insts.length) return out;
    var all = L.ObjectCompositor.fold(layer), total = {}, have = {}, defs = B._objectPaths(), i;
    for(i = 0; i < all.length; i++) if(all[i].pathId) total[all[i].pathId] = (total[all[i].pathId] || 0) + 1;
    for(i = 0; i < insts.length; i++) if(insts[i].pathId) have[insts[i].pathId] = (have[insts[i].pathId] || 0) + 1;
    for(var pid in have){
      if(!have.hasOwnProperty(pid) || have[pid] !== total[pid] || !defs[pid]) continue;
      var d = defs[pid];
      out[pid] = { points: (d.points || []).map(function(p){ return { x: p.x, y: p.y || 0, z: p.z, sink: p.sink }; }),
                   curve: d.curve, seed: d.seed, params: d.params, palette: d.palette };
    }
    return out;
  };

  //File copies of instance records, offset by (dx,dz), as NEW things with fresh ids. A run
  //whose def is in `paths` (see _runDefsFor) is filed again as a RUN — a new pathId, its own
  //control points moved with it, every piece keeping the transform it has now — so a pasted
  //wall is still one wall. Everything else lands as loose objects. Returns the new ids.
  B._placeCopies = function(copies, paths, dx, dz, toolId){
    var runs = {}, loose = [], ids = [], i, k;
    function rec(src){ var c = {}; for(k in src) if(src.hasOwnProperty(k)) c[k] = src[k]; c.x += (dx || 0); c.z += (dz || 0); return c; }
    for(i = 0; i < copies.length; i++){
      var pid = copies[i].pathId;
      if(pid && paths && paths[pid]) (runs[pid] = runs[pid] || []).push(copies[i]); else loose.push(copies[i]);
    }
    for(var rp in runs){
      if(!runs.hasOwnProperty(rp)) continue;
      var d = paths[rp], npid = 'path-' + (B._pathSeq = (B._pathSeq || 0) + 1) + '-' + ((Math.random() * 1e6) | 0), insts = [];
      for(i = 0; i < runs[rp].length; i++){
        var c = rec(runs[rp][i]); c.id = npid + ':' + i; c.pathId = npid;
        insts.push(c); ids.push(c.id);
      }
      B._placePath({ pathId: npid, curve: d.curve, seed: d.seed, params: d.params, palette: d.palette, instances: insts,
        points: d.points.map(function(p){ return { x: p.x + (dx || 0), y: p.y || 0, z: p.z + (dz || 0), sink: p.sink }; }) }, toolId);
    }
    if(loose.length){
      var made = [];
      for(i = 0; i < loose.length; i++){
        var l = rec(loose[i]); delete l.pathId;
        l.id = 'inst-' + (B._instSeq = (B._instSeq || 0) + 1) + '-' + ((Math.random() * 1e6) | 0);
        made.push(l); ids.push(l.id);
      }
      B._placeObjects(made, toolId);
    }
    return ids;
  };


  //Re-place the given instances with per-instance property edits applied — for changes that
  //aren't a uniform affine DELTA (switching Y mode or tilt space, where each instance needs its
  //own captured value). Files a 'place' op of the patched clones (SAME ids → fold replaces them),
  //so the edit is one undo step and survives reload. `patch(clone, gy)` mutates the clone; gy =
  //the ground height under it (for freezing an absolute world Y).
  B._patchObjects = function(ids, patch){
    var src = B.objectInstancesByIds(ids);
    if(!src.length || !B.director) return false;
    var out = [];
    for(var i = 0; i < src.length; i++){
      var c = {}; for(var k in src[i]) if(src[i].hasOwnProperty(k)) c[k] = src[i][k];
      patch(c, B.director.getHeightAt(c.x, c.z));
      out.push(c);
    }
    return B._placeObjects(out, 'edit');
  };

  //#3 Y mode. RELATIVE = ground-relative lift (yOffset); ABSOLUTE = frozen world Y (yAbs) that
  //ignores the terrain. Switching freezes/restores the current world height so nothing jumps.
  B.setObjectsYMode = function(ids, mode){
    return B._patchObjects(ids, function(c, gy){
      if(mode === 'absolute'){
        if(c.yMode !== 'absolute') c.yAbs = gy + (c.yOffset || 0);   //freeze current world Y
        c.yMode = 'absolute';
      } else {
        c.yMode = 'relative';        //Relative = glued to the ground: no manual height, so
        c.yOffset = 0;               //re-seat flush onto the surface (lift lives in Absolute)
        delete c.yAbs;
      }
    });
  };

  //#6 tilt space for the X/Z rotation axes: OBJECT = tilt in the object's local frame (post-yaw),
  //WORLD = tilt in world axes (pre-yaw). Carried per-instance so it renders consistently.
  B.setObjectsTiltSpace = function(ids, space){
    return B._patchObjects(ids, function(c){ c.tiltSpace = (space === 'world') ? 'world' : 'object'; });
  };

  //The active objects layer's scatter palette ([{assetId, weight, scaleMin, scaleMax}], maybe
  //empty). bridge.js scatter/place read this to draw weighted assets, falling back to the
  //single picked asset when empty.
  B._activeObjectPalette = function(){
    var id = LBP._targetObjectLayerId(), l = id ? B.layers._stack.find(id) : null;
    return (l && l.objects && l.objects.palette) || [];
  };

  //--- editable vector paths -------------------------------------------------
  //File a `path` op carrying the editable vector def + its baked instances (see bridge _commitPath/
  //_buildPathInstances). Folds like a place op but is replaceable by pathId (editing files a new one).
  B._placePath = function(def, toolId){
    var layerId = LBP._targetObjectLayerId();
    if(layerId == null || !def || !def.pathId) return false;
    var op = L.Operation({ layerId: layerId, kind: 'path', toolId: toolId || 'path', payload: def });
    B.layers.recordStroke(layerId, op);
    L.ObjectCompositor.fold(B.layers._stack.find(layerId));
    if(B.layers._bump) B.layers._bump();
    LBP._scheduleObjectRecompute();
    if(B.onChange) B.onChange();
    return true;
  };

  //The active objects layer's stored vector paths ({pathId: {points,curve,seed,params,palette}}),
  //for the bridge overlay and (later) the Selection editor.
  B._objectPaths = function(){
    var id = LBP._targetObjectLayerId(), l = id ? B.layers._stack.find(id) : null;
    return (l && l.objects && l.objects.paths) || {};
  };

  //Re-edit a stored path's control points → re-bake deterministically (stored seed/params/palette)
  //and file a new `path` op (same pathId, supersedes). The seam the Selection toolset's drag-handles
  //call; console-callable now: ALandEditor._editPath(pathId, [{x,z},...]). Returns true if re-filed.
  B._editPath = function(pathId, newPoints){
    var paths = B._objectPaths(), def = paths[pathId];
    if(!def || !newPoints || newPoints.length < 2) return false;
    var next = { pathId: pathId, curve: def.curve, seed: def.seed, params: def.params, palette: def.palette,
                 points: newPoints.map(function(p){ return { x: p.x, y: p.y || 0, z: p.z, sink: p.sink }; }) };
    if(!B._rebakePath) return false;                       //bridge supplies the deterministic baker
    next.instances = B._rebakePath(next);
    return B._placePath(next, 'path-edit');
  };

  //--- routes (the Paths chunk) ------------------------------------------------
  //A ROUTE is the Paths chunk's editable vector: the same re-editable `path` op the objects
  //chunk uses (ObjectCompositor supersedes by pathId), filed on a paths-kind layer — but a
  //route also SHAPES the world under itself:
  //  • terrain — PathSolve's grade-limited roadbed, rasterized as a region delta and filed
  //    as a 'bake' op (payload.routeId) on the auto-managed "Route carves" terrain layer.
  //    Re-editing supersedes by routeId (see _buildFoldPlan); path op + carve op share one
  //    cross-layer op GROUP, so a single undo reverts both together.
  //  • texture — a fromRoutes texture layer per material paints the ribbon (generated
  //    coverage; see TextureCompositor._routesCoverage). No ops — it re-derives from the
  //    live route defs, so undo/redo of the route op moves the ribbon automatically.
  //  • meshes — kit instances baked into the path op (absolute-Y, seated on the roadbed
  //    PROFILE so they stay flush with the carved ground), rendered by ObjectInstancer
  //    because _buildObjectPlan folds paths layers too.

  //The paths layer a route files under (mirrors _targetObjectLayerId).
  function _targetPathsLayerId(){
    var id = LBP._targetLayerId();
    var l = id ? B.layers._stack.find(id) : null;
    if(l && l.kind === 'paths') return id;
    var ls = B.layers._stack.layers;
    for(var i = 0; i < ls.length; i++) if(ls[i].kind === 'paths') return ls[i].id;
    return null;
  }
  B._targetPathsLayerId = _targetPathsLayerId;

  //Every visible paths layer's route defs: [{ layerId, def }] (defs from the fold cache,
  //which ObjectCompositor keeps on layer.paths.paths).
  B._allRouteDefs = function(){
    var stack = B.layers._stack, out = [];
    for(var i = 0; i < stack.layers.length; i++){
      var l = stack.layers[i];
      if(l.kind !== 'paths' || !l.visible || !LBP._ancestorsVisible(stack, l)) continue;
      ALand.runtime.layers.ObjectCompositor.fold(l);
      var defs = (l.paths && l.paths.paths) || {};
      for(var k in defs){ if(defs.hasOwnProperty(k)) out.push({ layerId: l.id, def: defs[k] }); }
    }
    return out;
  };
  //EVERY route def in the world ({pathId: def}), from every paths layer, hidden ones included —
  //for anything that starts from a road it already has the id of: a filed carve, a junction arm,
  //a dirty route. The carves all live in ONE terrain layer whichever paths layer drew the road,
  //and hiding a paths layer does not retire them, so asking only the ACTIVE layer (routeDefs
  //below) reported every carve of every other layer as "gone" — sunken-shores, three paths
  //layers: 20 false alarms per compile — and left those roads out of Re-carve, carve sharing,
  //the stale-road gate and the junction depth.
  B.allRouteDefsById = function(){
    var stack = B.layers._stack, out = {};
    for(var i = 0; i < stack.layers.length; i++){
      var l = stack.layers[i];
      if(l.kind !== 'paths') continue;
      ALand.runtime.layers.ObjectCompositor.fold(l);
      var defs = (l.paths && l.paths.paths) || {};
      for(var k in defs) if(defs.hasOwnProperty(k)) out[k] = defs[k];
    }
    return out;
  };
  //The active paths layer's route defs ({pathId: def}), for the overlay + node editing.
  B.routeDefs = function(){
    var id = _targetPathsLayerId(), l = id ? B.layers._stack.find(id) : null;
    if(!l) return {};
    ALand.runtime.layers.ObjectCompositor.fold(l);
    return (l.paths && l.paths.paths) || {};
  };
})();
