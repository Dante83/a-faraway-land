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
  //shared SelectionMask weight. Vector-path instances are skipped (edit the path, not these).
  B._objectIdsInSelection = function(desc){
    var id = LBP._targetObjectLayerId(), layer = id ? B.layers._stack.find(id) : null;
    if(!layer || !desc) return [];
    var SM = ALand.runtime.tools.SelectionMask;
    var insts = L.ObjectCompositor.fold(layer), ids = [];
    for(var i = 0; i < insts.length; i++){
      if(insts[i].pathId) continue;
      if(SM.weightAt(desc, insts[i].x, insts[i].z) > 0.001) ids.push(insts[i].id);
    }
    return ids;
  };

  //Nearest non-path instance to a world point within maxDist metres (click-pick). id|null.
  B._objectIdAt = function(wx, wz, maxDist){
    var id = LBP._targetObjectLayerId(), layer = id ? B.layers._stack.find(id) : null;
    if(!layer) return null;
    var insts = L.ObjectCompositor.fold(layer), best = null, md = (maxDist || 4), bestD = md * md;
    for(var i = 0; i < insts.length; i++){
      if(insts[i].pathId) continue;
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

  //Folded instance objects for a set of ids (from the target objects layer), in id order.
  B._objectInstancesByIds = function(ids){
    var id = LBP._targetObjectLayerId(), layer = id ? B.layers._stack.find(id) : null;
    if(!layer || !ids || !ids.length) return [];
    var insts = L.ObjectCompositor.fold(layer), set = {}, out = [];
    for(var i = 0; i < ids.length; i++) set[ids[i]] = 1;
    for(var j = 0; j < insts.length; j++) if(set[insts[j].id]) out.push(insts[j]);
    return out;
  };

  //File a non-destructive transform of the selected instances as ONE 'xform' op (delta about
  //pivot). Undo/redo/save/reload come for free via the op log + ObjectCompositor fold.
  B._fileObjectTransform = function(payload){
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
  B._previewObjectTransform = function(ids, payload){
    if(!B.director || !B.director._ready) return;
    var targetId = LBP._targetObjectLayerId();
    var plan = LBP._buildObjectPlan(), set = {};
    for(var i = 0; i < (ids || []).length; i++) set[ids[i]] = 1;
    for(var p = 0; p < plan.length; p++){
      if(plan[p].layerId !== targetId) continue;
      var src = plan[p].instances, out = new Array(src.length);
      for(var j = 0; j < src.length; j++){
        out[j] = (set[src[j].id] && !src[j].pathId) ? L.ObjectCompositor.applyXform(src[j], payload) : src[j];
      }
      plan[p] = { layerId: plan[p].layerId, instances: out };
    }
    L.ObjectCompositor.recompute(B.director, plan, LBP._objectReplayCtx());
  };
  B._endObjectTransformPreview = function(){ LBP._runObjectRecompute(); };

  //Duplicate: file a 'place' op of CLONES (fresh ids) of the given instances, offset by
  //(dx,dz). The originals stay put; returns the new ids so the caller can select the copies.
  B._duplicateObjects = function(ids, dx, dz){
    var src = B._objectInstancesByIds(ids);
    if(!src.length) return [];
    var clones = [], newIds = [];
    for(var i = 0; i < src.length; i++){
      var c = {}; for(var k in src[i]) if(src[i].hasOwnProperty(k)) c[k] = src[i][k];
      delete c.pathId;                                  //a duplicate is a standalone instance
      c.id = 'inst-' + (B._instSeq = (B._instSeq || 0) + 1) + '-' + ((Math.random() * 1e6) | 0);
      c.x += (dx || 0); c.z += (dz || 0);
      clones.push(c); newIds.push(c.id);
    }
    B._placeObjects(clones, 'duplicate');
    return newIds;
  };

  //Re-place the given instances with per-instance property edits applied — for changes that
  //aren't a uniform affine DELTA (switching Y mode or tilt space, where each instance needs its
  //own captured value). Files a 'place' op of the patched clones (SAME ids → fold replaces them),
  //so the edit is one undo step and survives reload. `patch(clone, gy)` mutates the clone; gy =
  //the ground height under it (for freezing an absolute world Y).
  B._patchObjects = function(ids, patch){
    var src = B._objectInstancesByIds(ids);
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
  B._setObjectsYMode = function(ids, mode){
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
  B._setObjectsTiltSpace = function(ids, space){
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
                 points: newPoints.map(function(p){ return { x: p.x, y: p.y || 0, z: p.z }; }) };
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
  //The active paths layer's route defs ({pathId: def}), for the overlay + node editing.
  B._routeDefs = function(){
    var id = _targetPathsLayerId(), l = id ? B.layers._stack.find(id) : null;
    if(!l) return {};
    ALand.runtime.layers.ObjectCompositor.fold(l);
    return (l.paths && l.paths.paths) || {};
  };
})();
