//layer-bridge — makes the runtime bridge layer-aware.
//
//bridge.js stays layer-agnostic (it just turns gestures into strokes + byte patches).
//This file is the seam that ties those strokes to the layer store: every completed
//stroke is recorded as an Operation tagged with the ACTIVE layer, and undo/redo become
//layer-scoped (Ctrl+Z undoes only the selected layer's last action). The history panel's
//delete-op + the compositor hooks (Phase 3/4) also land here.
//
//Classic ES5, loaded after bridge.js + layer-store.js.

(function(){
  var B = window.ALandEditor;
  if(!B || !B.layers){ console.warn('[a-land editor] layer-bridge: store missing'); return; }
  var L = window.ALand && ALand.runtime && ALand.runtime.layers;
  if(!L){ console.warn('[a-land editor] layer-bridge: layer namespace missing'); return; }

  //The layer a stroke should be filed under: the active content layer, else the
  //first content child of the active group, else the first content layer overall.
  function _targetLayerId(){
    var s = B.layers, a = s.getActiveLayer();
    if(a && L.isContent(a)) return a.id;
    if(a && L.isGroup(a)){
      var kids = s._stack.children(a.id);
      for(var i = 0; i < kids.length; i++) if(L.isContent(kids[i])) return kids[i].id;
    }
    var f = s._firstContent && s._firstContent();
    return f ? f.id : null;
  }

  //Override the stroke-filing hook: build the replayable Operation from the brush
  //meta + dab list bridge.js captured, tag it with the active layer, and record both
  //the op (authoring truth) and the command (render cache) into that layer's history.
  B._fileStroke = function(command, meta, dabs){
    var layerId = _targetLayerId();
    var op = L.Operation({
      layerId: layerId,
      kind: 'stroke',
      toolId: meta ? meta.toolId : null,
      params: meta ? meta.params : {},
      payload: meta ? {
        radius: meta.radius, strength: meta.strength, invert: meta.invert,
        hardness: meta.hardness, squareness: meta.squareness, tipId: meta.tipId, mode: meta.mode, matIdx: meta.matIdx,
        dabs: dabs || []
      } : { dabs: dabs || [] }
    });
    B.layers.recordStroke(layerId, op);
    //Texture strokes only become visible once their coverage is folded into the splat,
    //so they always recompute. Terrain keeps its fast path: a plain single add layer is
    //already correct (the live tiles were painted linearly) — only blends/multi-layer fold.
    var layer = B.layers._stack.find(layerId);
    if(layer && B.layers._stack.chunkOf(layer) === 'texture'){ _scheduleTextureRecompute(); }
    else {
      if(B._needsFold && B._needsFold()) B._scheduleRecompute();
      //Terrain height just changed → re-fold textures so height/slope masks track it.
      if(_textureDependsOnHeight()) _scheduleTextureRecompute();
    }
  };

  //True when the active node lives in the Texture chunk — bridge.js reads this to route
  //a stroke to coverage (no live paint) instead of the heightfield.
  B._isTextureStroke = function(){
    var a = B.layers.getActiveLayer();
    return !!a && B.layers._stack.chunkOf(a) === 'texture';
  };

  //Layer-scoped undo/redo (keyboard + Edit menu both call these).
  B.undo = function(){ if(B.layers.undoActive() && B.onChange) B.onChange(); };
  B.redo = function(){ if(B.layers.redoActive() && B.onChange) B.onChange(); };

  //History-panel entry points.
  B.openHistory = function(){ if(B.onOpenHistory) B.onOpenHistory(); };
  B.deleteOp = function(action){ B.layers.deleteOp(action); if(B.onChange) B.onChange(); };

  //--- compositor: recompute the terrain from the op logs --------------------
  //The displayed terrain is the replay of every VISIBLE terrain op in action order.
  //Visibility/opacity/blend changes + delete-op trigger a recompute; normal painting
  //keeps the fast incremental path and never lands here.
  function _replayCtx(){
    return {
      field: function(){ return new ALand.runtime.tools.HeightField(B.director); },
      resolveTip: function(tipId){ return B._resolveTip ? B._resolveTip(tipId) : null; }
    };
  }

  //Is a node visible, with every ancestor group visible too?
  function _ancestorsVisible(stack, l){
    var p = l.parentId, guard = 0;
    while(p && guard++ < 64){ var g = stack.find(p); if(!g || !g.visible) return false; p = g.parentId; }
    return true;
  }
  //Effective opacity = product of the node's + all ancestor groups' opacities.
  function _effectiveOpacity(stack, l){
    var o = (l.opacity != null ? l.opacity : 1), p = l.parentId, guard = 0;
    while(p && guard++ < 64){ var g = stack.find(p); if(!g) break; o *= (g.opacity != null ? g.opacity : 1); p = g.parentId; }
    return o;
  }

  //Bottom-to-top fold plan: each visible terrain layer with its (non-baked) ops, its
  //blend mode, and its effective opacity. The compositor folds these over the base.
  function _buildFoldPlan(){
    var stack = B.layers._stack, layers = stack.layers, plan = [];
    for(var i = 0; i < layers.length; i++){
      var l = layers[i];
      if(l.kind !== 'terrain' || !l.visible || !_ancestorsVisible(stack, l)) continue;
      var ops = [];
      for(var j = 0; j < l.opLog.ops.length; j++){ if(!l.opLog.ops[j].baked) ops.push({ op: l.opLog.ops[j] }); }
      plan.push({ layerId: l.id, blend: L.normalizeBlend(l.blend), opacity: _effectiveOpacity(stack, l), mask: L.normalizeMask(l.mask), ops: ops });
    }
    plan.reverse();                          //display is top-to-bottom; fold bottom-to-top
    return plan;
  }

  //True when the live (linear, incremental) terrain differs from the folded result —
  //i.e. more than one visible terrain layer has strokes, or a layer uses a blend mode
  //other than plain add. The single-add-layer case needs no recompute (fast path).
  function _needsFold(){
    var plan = _buildFoldPlan(), withOps = 0, nonAdditive = false;
    for(var i = 0; i < plan.length; i++){
      if(plan[i].ops.length) withOps++;
      if(plan[i].blend !== 'add') nonAdditive = true;
      if(plan[i].opacity < 0.999) nonAdditive = true;
      if(L.maskActive(plan[i].mask)) nonAdditive = true;
    }
    return withOps > 1 || nonAdditive;
  }

  var _pending = false;
  function _runRecompute(){
    _pending = false;
    if(!B.director || !B.director._ready) return;
    ALand.runtime.layers.TerrainCompositor.recompute(B.director, _buildFoldPlan(), _replayCtx());
    if(B.onChange) B.onChange();
  }
  //Coalesce bursts (e.g. an opacity-slider drag) into one recompute per frame.
  function _scheduleRecompute(){
    if(_pending) return; _pending = true;
    (window.requestAnimationFrame || window.setTimeout)(_runRecompute, 0);
  }
  B._scheduleRecompute = _scheduleRecompute;
  B._needsFold = _needsFold;

  //--- compositor: recompute the SPLAT from the texture op logs ----------------
  //The displayed material mix is the replay of every visible texture layer's coverage,
  //folded + normalized into the two splat tiles (see TextureCompositor). Texture layers
  //have no incremental fast path, so any texture change recomputes.
  function _texReplayCtx(){
    return { resolveTip: function(tipId){ return B._resolveTip ? B._resolveTip(tipId) : null; } };
  }

  //Bottom-to-top fold plan of visible texture layers: material, tiling, base flag,
  //blend, effective opacity, procedural mask, and the layer's (non-baked) coverage ops.
  function _buildTextureFoldPlan(){
    var stack = B.layers._stack, layers = stack.layers, plan = [];
    for(var i = 0; i < layers.length; i++){
      var l = layers[i];
      if(l.kind !== 'texture' || !l.visible || !_ancestorsVisible(stack, l)) continue;
      var ops = [];
      for(var j = 0; j < l.opLog.ops.length; j++){ if(!l.opLog.ops[j].baked) ops.push({ op: l.opLog.ops[j] }); }
      var tx = l.texture || {};
      plan.push({
        layerId: l.id, materialId: tx.materialId || null, tiling: tx.tiling || 8,
        isBase: !!l.isBase, fill: !!tx.fill, blend: L.normalizeTexBlend(l.blend),
        opacity: _effectiveOpacity(stack, l), mask: L.normalizeMask(tx.mask), ops: ops
      });
    }
    plan.reverse();
    return plan;
  }

  //True when some visible texture layer's coverage depends on the terrain surface —
  //a procedural fill or a layer with an active mask (both read the heightfield). When
  //so, a terrain height edit must also re-fold the textures (else slope/height masks
  //keep using stale heights — the "rock won't appear on new hills until I toggle it" bug).
  function _textureDependsOnHeight(){
    var ls = B.layers._stack.layers;
    for(var i = 0; i < ls.length; i++){
      var l = ls[i];
      if(l.kind !== 'texture' || !l.visible || !_ancestorsVisible(B.layers._stack, l)) continue;
      var tx = l.texture || {};
      if(tx.fill || L.maskActive(L.normalizeMask(tx.mask))) return true;
    }
    return false;
  }

  //A pending recompute is either FULL (author every loaded tile — paint/mask/material/
  //visibility changed the fold itself) or SCOPED to a set of just-streamed tile ids
  //(a region crossing only needs the NEW tiles authored, not the whole screen — folding
  //every loaded tile per crossing was the ~100ms stall). A full request supersedes scope.
  var _texPending = false, _texFull = false, _texDirty = null;
  function _runTextureRecompute(){
    var full = _texFull, dirty = _texDirty;
    _texPending = false; _texFull = false; _texDirty = null;
    if(!B.director || !B.director._ready) return;
    //tileIds are numeric (tileMath.tileId) and the cache Map is keyed by number, so the
    //dirty set MUST stay numeric — a plain-object/Object.keys round-trip would stringify
    //the ids and match nothing.
    var opts = full ? null : { tileIds: dirty ? Array.from(dirty) : [] };
    ALand.runtime.layers.TextureCompositor.recompute(B.director, _buildTextureFoldPlan(), _texReplayCtx(), opts);
    if(B.onChange) B.onChange();
  }
  function _arm(){
    if(_texPending) return; _texPending = true;
    (window.requestAnimationFrame || window.setTimeout)(_runTextureRecompute, 0);
  }
  //Full re-fold: the layer stack itself changed.
  function _scheduleTextureRecompute(){ _texFull = true; _arm(); }
  //Scoped re-author: these tile ids just streamed in (no fold change). Coalesces with
  //any pending full recompute (which already covers them).
  function _scheduleTextureTiles(ids){
    if(!ids || !ids.length) return;
    _texDirty = _texDirty || new Set();
    for(var i = 0; i < ids.length; i++) _texDirty.add(ids[i]);
    _arm();
  }
  B._scheduleTextureRecompute = _scheduleTextureRecompute;

  //Recompute the chunk a change belongs to. Structural changes (move/delete with no
  //layer) touch both; texture recompute is idempotent so running it spuriously is safe.
  function _recomputeFor(layer){
    var chunk = layer ? B.layers._stack.chunkOf(layer) : null;
    if(chunk === 'texture'){ _scheduleTextureRecompute(); }
    //Terrain first (it rewrites the height tiles), then textures so masks read the
    //updated surface — but only when a texture layer actually depends on height.
    else if(chunk === 'terrain'){ _scheduleRecompute(); if(_textureDependsOnHeight()) _scheduleTextureRecompute(); }
    else { _scheduleRecompute(); _scheduleTextureRecompute(); }
  }
  B.layers.onRecompose = function(layer){ _recomputeFor(layer || null); };
  B.layers.onDeleteOp  = function(){ _scheduleRecompute(); _scheduleTextureRecompute(); };

  //--- base capture + load-then-replay once the director is ready ------------
  //Project save stores the layers + op logs (NOT baked tiles); the height tiles on
  //disk stay pristine. So on load we replay the ops onto the streamed terrain to
  //reconstruct the working state. The BrushEngine snapshots each tile's pristine data
  //on first touch (director._onTilePreEdit) so later recomputes restore-to-base exactly.
  B.onDirectorReady = function(){
    var d = B.director;
    d._compBase = d._compBase || {};
    d._onTilePreEdit = function(id, lod, tile){
      if(d._compBase[id] === undefined && tile && tile.data) d._compBase[id] = tile.data.slice();
    };
    //A freshly streamed splat tile is the pristine BAKED disk data, not the current
    //texture stack — so re-author it (debounced full recompute) the moment it lands,
    //the splat analogue of the height journal's stream-in coherence.
    if(d.splatStreamer)  d.splatStreamer.onTileLoaded  = function(tile, id){ _scheduleTextureTiles([id]); };
    if(d.splat2Streamer) d.splat2Streamer.onTileLoaded = function(tile, id){ _scheduleTextureTiles([id]); };
    //Height can stream in AFTER the splat for the same id; the director already applies
    //the edit journal here, so CHAIN (don't clobber) and also re-author that splat tile —
    //its slope/height masks were deferred (or wrong) until this height existed.
    if(d.heightStreamer){
      var _prevHeightLoaded = d.heightStreamer.onTileLoaded;
      d.heightStreamer.onTileLoaded = function(tile, id){
        if(_prevHeightLoaded) _prevHeightLoaded(tile, id);
        if(_textureDependsOnHeight()) _scheduleTextureTiles([id]);
      };
    }
    //PBR maps load asynchronously; the first recompute can run before they're ready and
    //bail. Re-fold the moment they land (and immediately if they already are).
    d.onMaterialsReady = function(){ _scheduleTextureRecompute(); };
    if(d._materialsReady) _scheduleTextureRecompute();
    fetch('/examples/test-world/layers.json')
      .then(function(r){ return r.ok ? r.json() : null; })
      .then(function(doc){ if(doc) B.layers.load(doc); })
      ['catch'](function(){ /* no saved project yet — keep the default stack */ })
      .then(function(){ _scheduleRecompute(); _scheduleTextureRecompute(); });
  };
})();
