//layer-bridge/sound-light-selection.js — Sound emitter and light selection + editing.
//
//One of the editor/src/layer-bridge/*.js parts (load order: editor/index.html). Names shared
//between parts go through the private namespace LBP (= ALandEditor._layerBridge); see layer-bridge/core.js.


(function(){
  var B = window.ALandEditor;
  if(!B || !B.layers){ console.warn('[a-faraway-land editor] layer-bridge: store missing'); return; }
  var L = window.ALand && ALand.runtime && ALand.runtime.layers;
  if(!L){ console.warn('[a-faraway-land editor] layer-bridge: layer namespace missing'); return; }
  var LBP = B._layerBridge = B._layerBridge || {};

  //--- sound emitter selection + editing (the objects machinery, sound-flavored) -----------
  //Emitters ride the SAME ObjectCompositor op log as objects, so select/move/delete reuse its
  //op kinds ('xform'/'place'-with-same-id/'erase') — undo/redo/save come for free. Unlike
  //objects (target-layer-scoped), picking searches EVERY visible sound layer: emitters are
  //sparse and an author thinks "that marker", not "that layer". Ops file to the emitter's own
  //layer. The primary pick is the gizmo raycast (bridge.js); this is the ground-hit fallback.

  //Nearest emitter to a world point within maxDist metres, across visible sound layers.
  //Line emitters match on their closest NODE (nodeIndex tells the caller which). Returns
  //{ layerId, id, nodeIndex|null } or null.
  B._soundIdAt = function(wx, wz, maxDist){
    var plan = LBP._buildSoundPlan(), md = maxDist || 4, best = null, bestD = md * md;
    for(var p = 0; p < plan.length; p++){
      var insts = plan[p].instances || [];
      for(var i = 0; i < insts.length; i++){
        var inst = insts[i], d, dx, dz;
        if(inst.emitterKind === 'line' && inst.points){
          for(var n = 0; n < inst.points.length; n++){
            dx = inst.points[n][0] - wx; dz = inst.points[n][2] - wz; d = dx * dx + dz * dz;
            if(d < bestD){ bestD = d; best = { layerId: plan[p].layerId, id: inst.id, nodeIndex: n }; }
          }
        } else {
          dx = inst.x - wx; dz = inst.z - wz; d = dx * dx + dz * dz;
          if(d < bestD){ bestD = d; best = { layerId: plan[p].layerId, id: inst.id, nodeIndex: null }; }
        }
      }
    }
    return best;
  };

  //Folded instance records for a set of ids on ONE sound layer (id order preserved).
  B.soundInstancesByIds = function(layerId, ids){
    var layer = layerId != null ? B.layers._stack.find(layerId) : null;
    if(!layer || !ids || !ids.length) return [];
    var insts = LBP._foldSoundLayer(layer), set = {}, out = [];
    for(var i = 0; i < ids.length; i++) set[ids[i]] = 1;
    for(var j = 0; j < insts.length; j++) if(set[insts[j].id]) out.push(insts[j]);
    return out;
  };

  //File a non-destructive transform (dx/dz about a pivot — ObjectCompositor.applyXform) of
  //the given emitters as ONE 'xform' op on their layer. Mirrors B.fileObjectTransform.
  B._fileSoundTransform = function(layerId, payload){
    if(layerId == null || !payload || !payload.ids || !payload.ids.length) return false;
    var op = L.Operation({ layerId: layerId, kind: 'xform', toolId: 'transform', payload: payload });
    B.layers.recordStroke(layerId, op);
    LBP._foldSoundLayer(B.layers._stack.find(layerId));
    if(B.layers._bump) B.layers._bump();
    LBP._scheduleSoundRecompute();
    if(B.onChange) B.onChange();
    return true;
  };

  //Re-place patched clones (SAME ids → fold replaces them) — for per-instance edits that
  //aren't an affine delta, i.e. dragging one line NODE. Mirrors B._patchObjects.
  B.patchSoundInstances = function(layerId, ids, patch){
    var src = B.soundInstancesByIds(layerId, ids);
    if(!src.length) return false;
    var out = [];
    for(var i = 0; i < src.length; i++){
      var c = {}; for(var k in src[i]) if(src[i].hasOwnProperty(k)) c[k] = src[i][k];
      patch(c);
      out.push(c);
    }
    var op = L.Operation({ layerId: layerId, kind: 'place', toolId: 'edit', payload: { instances: out } });
    B.layers.recordStroke(layerId, op);
    LBP._foldSoundLayer(B.layers._stack.find(layerId));
    if(B.layers._bump) B.layers._bump();
    LBP._scheduleSoundRecompute();
    if(B.onChange) B.onChange();
    return true;
  };

  //Delete emitters by id (Delete/Backspace on the sound selection). Same 'erase' op as objects.
  B._deleteSoundByIds = function(layerId, ids){
    if(layerId == null || !ids || !ids.length) return 0;
    var op = L.Operation({ layerId: layerId, kind: 'erase', toolId: 'delete', payload: { removedIds: ids.slice() } });
    B.layers.recordStroke(layerId, op);
    LBP._foldSoundLayer(B.layers._stack.find(layerId));
    if(B.layers._bump) B.layers._bump();
    LBP._scheduleSoundRecompute();
    if(B.onChange) B.onChange();
    return ids.length;
  };

  //File a cross-layer transform: one 'xform' op per layer touched, same delta with ids scoped
  //to that layer (items = [{layerId,id}]). The gesture engine and the Sound inspector both
  //commit through here.
  B.fileSoundTransformItems = function(items, payload){
    var byLayer = {}, order = [], i;
    for(i = 0; i < (items || []).length; i++){
      var k = String(items[i].layerId);
      if(!byLayer[k]){ byLayer[k] = { layerId: items[i].layerId, ids: [] }; order.push(byLayer[k]); }
      byLayer[k].ids.push(items[i].id);
    }
    for(i = 0; i < order.length; i++){
      var pl = {}; for(var key in payload) if(payload.hasOwnProperty(key)) pl[key] = payload[key];
      pl.ids = order[i].ids;
      B._fileSoundTransform(order[i].layerId, pl);
    }
    return order.length;
  };

  //Delete a cross-layer selection: one 'erase' op per layer touched (items = [{layerId,id}]).
  B.deleteSoundItems = function(items){
    var byLayer = {}, order = [], i, n = 0;
    for(i = 0; i < (items || []).length; i++){
      var k = String(items[i].layerId);
      if(!byLayer[k]){ byLayer[k] = { layerId: items[i].layerId, ids: [] }; order.push(byLayer[k]); }
      byLayer[k].ids.push(items[i].id);
    }
    for(i = 0; i < order.length; i++) n += B._deleteSoundByIds(order[i].layerId, order[i].ids);
    return n;
  };

  //Duplicate a cross-layer selection: clones with fresh emit- ids, offset by (dx,dz), filed
  //as one 'place' op per layer (mirrors B._duplicateObjects). Returns the new [{layerId,id}]
  //items so the caller can select the copies. Line clones shift their points too.
  B._duplicateSounds = function(items, dx, dz){
    var newItems = [], byLayer = {}, order = [], i, j, k;
    for(i = 0; i < (items || []).length; i++){
      k = String(items[i].layerId);
      if(!byLayer[k]){ byLayer[k] = { layerId: items[i].layerId, ids: [] }; order.push(byLayer[k]); }
      byLayer[k].ids.push(items[i].id);
    }
    for(i = 0; i < order.length; i++){
      var layerId = order[i].layerId;
      var src = B.soundInstancesByIds(layerId, order[i].ids);
      if(!src.length) continue;
      var clones = [];
      for(j = 0; j < src.length; j++){
        var c = {}; for(k in src[j]) if(src[j].hasOwnProperty(k)) c[k] = src[j][k];
        c.id = 'emit-' + (B._emitSeq = (B._emitSeq || 0) + 1) + '-' + ((Math.random() * 1e6) | 0);
        c.x += (dx || 0); c.z += (dz || 0);
        if(c.points) c.points = c.points.map(function(p){ return [p[0] + (dx || 0), p[1], p[2] + (dz || 0)]; });
        clones.push(c); newItems.push({ layerId: layerId, id: c.id });
      }
      var op = L.Operation({ layerId: layerId, kind: 'place', toolId: 'duplicate', payload: { instances: clones } });
      B.layers.recordStroke(layerId, op);
      LBP._foldSoundLayer(B.layers._stack.find(layerId));
    }
    if(B.layers._bump) B.layers._bump();
    LBP._scheduleSoundRecompute();
    if(B.onChange) B.onChange();
    return newItems;
  };

  //Items ([{layerId,id}]) of every visible sound layer's emitters inside a SELECTION descriptor
  //(the sound analogue of B._objectIdsInSelection — spans layers, like picking). Points and
  //listeners match on their anchor; a line matches if ANY control node falls inside.
  B._soundItemsInSelection = function(desc){
    if(!desc) return [];
    var SM = ALand.runtime.tools.SelectionMask;
    var plan = LBP._buildSoundPlan(), out = [];
    for(var p = 0; p < plan.length; p++){
      var insts = plan[p].instances || [];
      for(var i = 0; i < insts.length; i++){
        var inst = insts[i], inSel = false;
        if(inst.emitterKind === 'line' && inst.points){
          for(var n = 0; n < inst.points.length && !inSel; n++){
            inSel = SM.weightAt(desc, inst.points[n][0], inst.points[n][2]) > 0.001;
          }
        } else {
          inSel = SM.weightAt(desc, inst.x, inst.z) > 0.001;
        }
        if(inSel) out.push({ layerId: plan[p].layerId, id: inst.id });
      }
    }
    return out;
  };

  //Live drag preview: rebuild the gizmo plan with the dragged emitters provisionally
  //transformed (nothing recorded). items = [{layerId,id}] (may span layers); patchOrXform =
  //{ xform: payload } for a whole-selection affine, or { patch: fn(clone) } for a node drag.
  //End = re-run the committed recompute.
  B.previewSoundTransform = function(items, patchOrXform){
    if(!B.director || !B.director._ready) return;
    var plan = LBP._buildSoundPlan(), byLayer = {};
    for(var i = 0; i < (items || []).length; i++){
      var k = String(items[i].layerId);
      (byLayer[k] = byLayer[k] || {})[items[i].id] = 1;
    }
    for(var p = 0; p < plan.length; p++){
      var set = byLayer[String(plan[p].layerId)];
      if(!set) continue;
      var src = plan[p].instances, out = new Array(src.length);
      for(var j = 0; j < src.length; j++){
        if(!set[src[j].id]){ out[j] = src[j]; continue; }
        if(patchOrXform.xform){
          out[j] = L.ObjectCompositor.applyXform(src[j], patchOrXform.xform);
        } else {
          var c = {}; for(var kk in src[j]) if(src[j].hasOwnProperty(kk)) c[kk] = src[j][kk];
          patchOrXform.patch(c);
          out[j] = c;
        }
      }
      plan[p] = { layerId: plan[p].layerId, instances: out };
    }
    if(ALand.runtime.EmitterGizmos) ALand.runtime.EmitterGizmos.recompute(B.director, plan, LBP._soundGizmoOpts());
  };
  B._endSoundTransformPreview = function(){ LBP._runSoundRecompute(); };

  //--- light selection + editing (the sound machinery, light-flavored) ----------
  //Lights ride the SAME ObjectCompositor op log, so every seam below is the sound
  //family with fold/recompute swapped — see the sound block above for the design
  //notes (cross-layer picking, per-layer op filing, preview-vs-commit).

  function _targetLightingLayerId(){
    var id = LBP._targetLayerId();
    var l = id ? B.layers._stack.find(id) : null;
    if(l && l.kind === 'lighting') return id;
    var ls = B.layers._stack.layers;
    for(var i = 0; i < ls.length; i++) if(ls[i].kind === 'lighting') return ls[i].id;
    return null;
  }

  B._placeLight = function(instance){ return instance ? B._placeLights([instance], 'place') : false; };
  B._placeLights = function(instances, toolId){
    var layerId = _targetLightingLayerId();
    if(layerId == null || !instances || !instances.length) return false;
    var op = L.Operation({ layerId: layerId, kind: 'place', toolId: toolId || 'place', payload: { instances: instances } });
    B.layers.recordStroke(layerId, op);
    LBP._foldLightingLayer(B.layers._stack.find(layerId));
    if(B.layers._bump) B.layers._bump();
    LBP._scheduleLightingRecompute();
    if(B.onChange) B.onChange();
    return true;
  };

  //Nearest light to a world point within maxDist metres, across visible lighting layers
  //(the ground-hit fallback; the primary pick is the gizmo raycast in bridge.js).
  B._lightIdAt = function(wx, wz, maxDist){
    var plan = LBP._buildLightingPlan(), md = maxDist || 4, best = null, bestD = md * md;
    for(var p = 0; p < plan.length; p++){
      var insts = plan[p].instances || [];
      for(var i = 0; i < insts.length; i++){
        var wp = B._lightWorldPos(insts[i]);   //an attached light is where its parent carries it
        var dx = wp.x - wx, dz = wp.z - wz, d = dx * dx + dz * dz;
        if(d < bestD){ bestD = d; best = { layerId: plan[p].layerId, id: insts[i].id, nodeIndex: null }; }
      }
    }
    return best;
  };

  B.lightInstancesByIds = function(layerId, ids){
    var layer = layerId != null ? B.layers._stack.find(layerId) : null;
    if(!layer || !ids || !ids.length) return [];
    var insts = LBP._foldLightingLayer(layer), set = {}, out = [];
    for(var i = 0; i < ids.length; i++) set[ids[i]] = 1;
    for(var j = 0; j < insts.length; j++) if(set[insts[j].id]) out.push(insts[j]);
    return out;
  };

  B._fileLightTransform = function(layerId, payload){
    if(layerId == null || !payload || !payload.ids || !payload.ids.length) return false;
    var op = L.Operation({ layerId: layerId, kind: 'xform', toolId: 'transform', payload: payload });
    B.layers.recordStroke(layerId, op);
    LBP._foldLightingLayer(B.layers._stack.find(layerId));
    if(B.layers._bump) B.layers._bump();
    LBP._scheduleLightingRecompute();
    if(B.onChange) B.onChange();
    return true;
  };

  //Re-place patched clones (SAME ids → fold replaces them) — the inspector's per-field
  //edits (intensity, temperature, aim pitch…) and the aim-handle drag commit here.
  B.patchLightInstances = function(layerId, ids, patch){
    var src = B.lightInstancesByIds(layerId, ids);
    if(!src.length) return false;
    var out = [];
    for(var i = 0; i < src.length; i++){
      var c = {}; for(var k in src[i]) if(src[i].hasOwnProperty(k)) c[k] = src[i][k];
      patch(c);
      out.push(c);
    }
    var op = L.Operation({ layerId: layerId, kind: 'place', toolId: 'edit', payload: { instances: out } });
    B.layers.recordStroke(layerId, op);
    LBP._foldLightingLayer(B.layers._stack.find(layerId));
    if(B.layers._bump) B.layers._bump();
    LBP._scheduleLightingRecompute();
    if(B.onChange) B.onChange();
    return true;
  };

  //File lights on a NAMED lighting layer (falls back to the target one), optionally as part of
  //another layer's action (`group` = that op's action → one Ctrl+Z takes both). Used when lights
  //travel with the objects they're attached to (paste, duplicate, a placed saved linked object).
  B._placeLightsOn = function(layerId, instances, toolId, group){
    var lay = layerId != null ? B.layers._stack.find(layerId) : null;
    if(!lay || lay.kind !== 'lighting') layerId = _targetLightingLayerId();
    if(layerId == null || !instances || !instances.length) return false;
    var op = L.Operation({ layerId: layerId, kind: 'place', toolId: toolId || 'place', group: group != null ? group : null,
                           payload: { instances: instances } });
    B.layers.recordStroke(layerId, op);
    LBP._foldLightingLayer(B.layers._stack.find(layerId));
    if(B.layers._bump) B.layers._bump();
    LBP._scheduleLightingRecompute();
    if(B.onChange) B.onChange();
    return layerId;
  };
  //Erase [{layerId, inst}] lights, grouped under `group` (see _placeLightsOn).
  B._deleteLightGroups = function(pairs, group){
    var by = {}, order = [];
    for(var i = 0; i < (pairs || []).length; i++){
      var k = String(pairs[i].layerId);
      if(!by[k]){ by[k] = { layerId: pairs[i].layerId, ids: [] }; order.push(by[k]); }
      by[k].ids.push(pairs[i].inst.id);
    }
    for(i = 0; i < order.length; i++){
      var op = L.Operation({ layerId: order[i].layerId, kind: 'erase', toolId: 'delete', group: group != null ? group : null,
                             payload: { removedIds: order[i].ids } });
      B.layers.recordStroke(order[i].layerId, op);
      LBP._foldLightingLayer(B.layers._stack.find(order[i].layerId));
    }
    if(order.length){ if(B.layers._bump) B.layers._bump(); LBP._scheduleLightingRecompute(); }
    return order.length;
  };

  B._deleteLightByIds = function(layerId, ids){
    if(layerId == null || !ids || !ids.length) return 0;
    var op = L.Operation({ layerId: layerId, kind: 'erase', toolId: 'delete', payload: { removedIds: ids.slice() } });
    B.layers.recordStroke(layerId, op);
    LBP._foldLightingLayer(B.layers._stack.find(layerId));
    if(B.layers._bump) B.layers._bump();
    LBP._scheduleLightingRecompute();
    if(B.onChange) B.onChange();
    return ids.length;
  };

  B.fileLightTransformItems = function(items, payload){
    var byLayer = {}, order = [], i;
    for(i = 0; i < (items || []).length; i++){
      var k = String(items[i].layerId);
      if(!byLayer[k]){ byLayer[k] = { layerId: items[i].layerId, ids: [] }; order.push(byLayer[k]); }
      byLayer[k].ids.push(items[i].id);
    }
    for(i = 0; i < order.length; i++){
      //ATTACHED lights can't take a world-space xform op: their own x/z live in the frame of
      //the parent as it stood at attach. They are re-based onto the parent's current pose
      //(world coordinates again), transformed, and filed as a patch. The rest keep the xform op.
      var src = B.lightInstancesByIds(order[i].layerId, order[i].ids), plain = [], att = [];
      for(var j = 0; j < src.length; j++) (src[j].attach ? att : plain).push(src[j].id);
      if(att.length){
        B.patchLightInstances(order[i].layerId, att, function(c){
          var r = L.ObjectCompositor.applyXform(B._rebaseLight(c), payload);
          for(var kk in r) if(r.hasOwnProperty(kk)) c[kk] = r[kk];
        });
      }
      if(!plain.length) continue;
      var pl = {}; for(var key in payload) if(payload.hasOwnProperty(key)) pl[key] = payload[key];
      pl.ids = plain;
      B._fileLightTransform(order[i].layerId, pl);
    }
    return order.length;
  };

  B._deleteLightItems = function(items){
    var byLayer = {}, order = [], i, n = 0;
    for(i = 0; i < (items || []).length; i++){
      var k = String(items[i].layerId);
      if(!byLayer[k]){ byLayer[k] = { layerId: items[i].layerId, ids: [] }; order.push(byLayer[k]); }
      byLayer[k].ids.push(items[i].id);
    }
    for(i = 0; i < order.length; i++) n += B._deleteLightByIds(order[i].layerId, order[i].ids);
    return n;
  };

  B._duplicateLights = function(items, dx, dz){
    var newItems = [], byLayer = {}, order = [], i, j, k;
    for(i = 0; i < (items || []).length; i++){
      k = String(items[i].layerId);
      if(!byLayer[k]){ byLayer[k] = { layerId: items[i].layerId, ids: [] }; order.push(byLayer[k]); }
      byLayer[k].ids.push(items[i].id);
    }
    for(i = 0; i < order.length; i++){
      var layerId = order[i].layerId;
      var src = B.lightInstancesByIds(layerId, order[i].ids);
      if(!src.length) continue;
      var clones = [];
      for(j = 0; j < src.length; j++){
        var sj = B._rebaseLight(src[j]);   //world coordinates, so the dx/dz offset lands true
        var c = {}; for(k in sj) if(sj.hasOwnProperty(k)) c[k] = sj[k];
        c.id = 'light-' + (B._lightSeq = (B._lightSeq || 0) + 1) + '-' + ((Math.random() * 1e6) | 0);
        c.x += (dx || 0); c.z += (dz || 0);
        clones.push(c); newItems.push({ layerId: layerId, id: c.id });
      }
      var op = L.Operation({ layerId: layerId, kind: 'place', toolId: 'duplicate', payload: { instances: clones } });
      B.layers.recordStroke(layerId, op);
      LBP._foldLightingLayer(B.layers._stack.find(layerId));
    }
    if(B.layers._bump) B.layers._bump();
    LBP._scheduleLightingRecompute();
    if(B.onChange) B.onChange();
    return newItems;
  };

  B._lightItemsInSelection = function(desc){
    if(!desc) return [];
    var SM = ALand.runtime.tools.SelectionMask;
    var plan = LBP._buildLightingPlan(), out = [];
    for(var p = 0; p < plan.length; p++){
      var insts = plan[p].instances || [];
      for(var i = 0; i < insts.length; i++){
        var wp = B._lightWorldPos(insts[i]);
        if(SM.weightAt(desc, wp.x, wp.z) > 0.001) out.push({ layerId: plan[p].layerId, id: insts[i].id });
      }
    }
    return out;
  };

  //Live drag preview (nothing recorded): gizmos AND the live lights track the drag, so
  //the terrain's pool of light slides with the marker. End = committed recompute.
  B.previewLightTransform = function(items, patchOrXform){
    if(!B.director || !B.director._ready) return;
    var plan = LBP._buildLightingPlan(), byLayer = {};
    for(var i = 0; i < (items || []).length; i++){
      var k = String(items[i].layerId);
      (byLayer[k] = byLayer[k] || {})[items[i].id] = 1;
    }
    for(var p = 0; p < plan.length; p++){
      var set = byLayer[String(plan[p].layerId)];
      if(!set) continue;
      var src = plan[p].instances, out = new Array(src.length);
      for(var j = 0; j < src.length; j++){
        if(!set[src[j].id]){ out[j] = src[j]; continue; }
        var sj = B._rebaseLight(src[j]);   //attached → world frame (see fileLightTransformItems)
        if(patchOrXform.xform){
          out[j] = L.ObjectCompositor.applyXform(sj, patchOrXform.xform);
        } else {
          var c = {}; for(var kk in sj) if(sj.hasOwnProperty(kk)) c[kk] = sj[kk];
          patchOrXform.patch(c);
          out[j] = c;
        }
      }
      plan[p] = { layerId: plan[p].layerId, instances: out };
    }
    if(ALand.runtime.LightGizmos) ALand.runtime.LightGizmos.recompute(B.director, plan, LBP._lightGizmoOpts());
    if(ALand.runtime.LightInstancer) ALand.runtime.LightInstancer.sync(B.director, plan, LBP._lightInstancerOpts());
  };
  B._endLightTransformPreview = function(){ LBP._runLightingRecompute(); };

  //Scale a light's NATURAL size in place — the Scale tool's per-type meaning: spot → cone
  //angle, point → range, area & GI rect/disc → panel W/H, GI sphere → radius, GI mesh → no-op
  //(its tagged object instances scale in Objects mode). `f` is the drag's size multiplier
  //applied to the COMMITTED size, so the preview never compounds. Mutates the clone `c`.
  function _applyLightSize(c, f){
    if(!(f > 0) || f === 1) return;
    var clamp = function(v, lo, hi){ return Math.max(lo, Math.min(hi, v)); };
    if(c.lightKind === 'gi'){
      var g = c.gi = Object.assign({}, c.gi);
      if(g.shape === 'rect' || g.shape === 'disc'){
        c.area = Object.assign({}, c.area);
        c.area.width = Math.max(0.01, (c.area.width || 1) * f);
        c.area.height = Math.max(0.01, (c.area.height || 1) * f);
      } else if(g.shape === 'sphere'){
        g.radius = Math.max(0.01, (g.radius || 1) * f);
      } //mesh: the tagged asset's instances carry their own scale — nothing to do here
      return;
    }
    if(c.kind === 'spot'){
      c.spot = Object.assign({}, c.spot);
      c.spot.angleDeg = clamp((c.spot.angleDeg || 45) * f, 1, 90);
    } else if(c.kind === 'area'){
      c.area = Object.assign({}, c.area);
      c.area.width = Math.max(0.01, (c.area.width || 1) * f);
      c.area.height = Math.max(0.01, (c.area.height || 1) * f);
    } else { //point
      c.range = Math.max(0.01, (c.range || 40) * f);
    }
  }
  B._applyLightSize = _applyLightSize;
  B._previewLightScale = function(items, f){
    B.previewLightTransform(items, { patch: function(c){ _applyLightSize(c, f); } });
  };
  B._commitLightScale = function(items, f){
    if(!(f > 0) || Math.abs(f - 1) < 1e-3){ B._endLightTransformPreview(); return 0; }
    var byLayer = {}, order = [], i;
    for(i = 0; i < (items || []).length; i++){
      var k = String(items[i].layerId);
      if(!byLayer[k]){ byLayer[k] = { layerId: items[i].layerId, ids: [] }; order.push(byLayer[k]); }
      byLayer[k].ids.push(items[i].id);
    }
    for(i = 0; i < order.length; i++){
      B.patchLightInstances(order[i].layerId, order[i].ids, function(c){ _applyLightSize(c, f); });
    }
    return order.length;
  };
})();
