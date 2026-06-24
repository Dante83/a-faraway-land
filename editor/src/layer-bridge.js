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
        //Pixel-region selection this stroke was clipped through (marquee/lasso), so the
        //replay re-applies the same clip. Absent for unclipped strokes.
        selection: meta.selection || undefined,
        dabs: dabs || []
      } : { dabs: dabs || [] }
    });
    B.layers.recordStroke(layerId, op);
    //Texture strokes only become visible once their coverage is folded into the splat,
    //so they always recompute. Terrain keeps its fast path: a plain single add layer is
    //already correct (the live tiles were painted linearly) — only blends/multi-layer fold.
    var layer = B.layers._stack.find(layerId);
    if(layer && B.layers._stack.chunkOf(layer) === 'texture'){
      //Promote the live-preview coverage (pre-stroke + this stroke's dabs, already painted)
      //into the layer cache so the recompute below is a CACHE HIT — no re-replay of the
      //stroke (the residual post-paint lag, worst on a freshly-painted layer that would
      //otherwise full-replay its whole log). _activeTexPlanEntry runs AFTER recordStroke, so
      //its ops include the committed op → the promoted sig matches what _layerCoverage wants.
      var TC = ALand.runtime.layers.TextureCompositor;
      var pv = B._texPreview;
      if(pv && pv.layerId === layerId && TC.promoteLayerCoverage){
        var pentry = _activeTexPlanEntry(layerId);
        if(pentry) TC.promoteLayerCoverage(B.director, pentry, _texReplayCtx(), pv.store.tiles);
      }
      B._texPreview = null;   //consume — the next drag re-seeds from the now-updated cache
      //Only the just-painted stroke's footprint changed — author just those tiles. Re-folding
      //every loaded tile here was the sudden lag right after a big-brush stroke. Bucket → full.
      var fids = _opFootprintTiles(op);
      if(fids && fids.length) _scheduleTextureTiles(fids); else _scheduleTextureRecompute();
    }
    else {
      //A terrain height edit moves the ground under any placed objects → re-drop them.
      if(B.layers._stack.chunkOf(layer) === 'terrain') _scheduleObjectRedrop();
      if(B._needsFold && B._needsFold()) B._scheduleRecompute();
      //Terrain height just changed → re-fold textures so height/slope masks track it, but
      //ONLY over the sculpt stroke's footprint (height — and therefore the masks — changed
      //only there). Re-folding every loaded tile's masks here was the multi-hundred-ms hitch
      //on a sculpt stroke (mask recompute is the dominant cost; see profiling).
      if(_textureDependsOnHeight()){
        var tfids = _opFootprintTiles(op);
        if(tfids && tfids.length) _scheduleTextureTiles(tfids); else _scheduleTextureRecompute();
      }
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

  //True when the live (linear, incremental) terrain differs from the folded result, so a
  //paint stroke must trigger a re-fold. Plain-ADD layers compose LINEARLY — the live tiles
  //you painted incrementally already EQUAL the fold (base + ΣdeltaA + ΣdeltaB), so re-folding
  //(replaying every layer's whole stroke history through the BrushEngine) is pure wasted work
  //and was the multi-second hitch with 2+ layers. Only a genuine non-linearity — a non-add
  //blend, opacity<1, or an active mask — makes live diverge from the fold and needs one.
  //(Non-paint changes — visibility/opacity/blend/mask/delete/undo — recompute via onRecompose,
  //not here. Cross-layer smooth/flatten on add layers stays as the live composite result,
  //consistent with the deferred fork: keep what the user painted; don't snap to isolated replay.)
  function _needsFold(){
    var plan = _buildFoldPlan(), nonAdditive = false;
    for(var i = 0; i < plan.length; i++){
      if(plan[i].blend !== 'add') nonAdditive = true;
      if(plan[i].opacity < 0.999) nonAdditive = true;
      if(L.maskActive(plan[i].mask)) nonAdditive = true;
    }
    return nonAdditive;
  }

  var _pending = false;
  function _runRecompute(){
    _pending = false;
    if(!B.director || !B.director._ready) return;
    var _t0 = (B._debug && window.performance) ? performance.now() : 0;
    ALand.runtime.layers.TerrainCompositor.recompute(B.director, _buildFoldPlan(), _replayCtx());
    if(_t0) console.info('[a-land terrain] recompute ' + (performance.now() - _t0).toFixed(1) + 'ms');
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
    var _t0 = (B._debug && window.performance) ? performance.now() : 0;
    ALand.runtime.layers.TextureCompositor.recompute(B.director, _buildTextureFoldPlan(), _texReplayCtx(), opts);
    if(_t0){
      console.info('[a-land tex] recompute ' + (full ? 'FULL' : ('scoped ' + (opts.tileIds ? opts.tileIds.length : 0) + ' tiles')) +
        ' in ' + (performance.now() - _t0).toFixed(1) + 'ms');
    }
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

  //Live auto-texture WHILE sculpting: each height dab changes the height-dependent texture
  //masks (rock-on-slopes, dirt-in-valleys), so re-fold the dab's footprint tiles. The GPU
  //mask samples the live-updated height texture, so the material mix tracks the surface as you
  //sculpt — not just on release. Cheap because it reuses the footprint-scoped GPU fold (mask
  //is free on the GPU) and only fires when a visible texture layer actually depends on height.
  //Coalesced per-frame via _scheduleTextureTiles; the release recompute is the authoritative
  //fold. Needs the GPU compositor (mask on CPU would make this a per-frame stall).
  B._onSculptDab = function(hit, opts){
    var d = B.director;
    if(!d || !d._splatGPU || !_textureDependsOnHeight()) return;
    var ids = _texTilesForDab(hit.worldX, hit.worldZ, opts.radius);
    if(ids && ids.length) _scheduleTextureTiles(ids);
  };

  //--- live texture-paint preview (Tier-3) -----------------------------------
  //Texture coverage only shows once it's folded into the splat, so a stroke used to be
  //invisible until release. With the GPU compositor we fold the in-flight dabs live: each
  //dab is painted into a TRANSIENT coverage store (cloned from the active layer's current
  //coverage, kept OUTSIDE the op log) and the touched splat tiles are re-folded with that
  //store overriding the active layer. The store/session is re-seeded per drag (keyed on the
  //bridge's session object); the authoritative recompute on release (_fileStroke) folds the
  //now-committed op and supersedes the preview. The real per-layer cache is never touched
  //mid-stroke, so the release tail-append stays clean (no double-paint).
  function _activeTexPlanEntry(layerId){
    var plan = _buildTextureFoldPlan();
    for(var i = 0; i < plan.length; i++) if(plan[i].layerId === layerId) return plan[i];
    return null;
  }
  //Loaded splat tile ids whose world rect intersects a dab's AABB (centre ± radius), so the
  //live fold is scoped to just the tiles the dab can touch (mirrors TextureCompositor's
  //footprint test). Ids stay numeric to match the cache Map keys.
  function _texTilesForAABB(minX, maxX, minZ, maxZ){
    var d = B.director, ids = [];
    if(!d || !d.splatCache || !d.splatCache.map) return ids;
    var tileSize = d.heightSource ? d.heightSource.tileSize : 256;
    d.splatCache.map.forEach(function(e, id){
      var t = e.tile; if(!t) return;
      var lws = tileSize * Math.pow(2, t.lod);
      var x0 = t.x * lws, x1 = x0 + lws, z0 = t.y * lws, z1 = z0 + lws;
      if(x1 < minX || x0 > maxX || z1 < minZ || z0 > maxZ) return;
      ids.push(id);
    });
    return ids;
  }
  function _texTilesForDab(worldX, worldZ, radius){
    return _texTilesForAABB(worldX - radius, worldX + radius, worldZ - radius, worldZ + radius);
  }
  //Loaded splat tile ids a committed/undone/deleted stroke can have changed = union of its
  //dab AABBs (centre ± radius). Lets commit + undo author just the footprint instead of
  //re-folding every loaded tile (the post-paint / Ctrl-Z lag on large brushes). Bucket
  //floods every loaded tile → null, so the caller falls back to a full recompute.
  function _opFootprintTiles(op){
    if(!op || op.toolId === 'bucket') return null;
    var p = op.payload || {}, dabs = p.dabs || [], r = p.radius || 0;
    var minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity, any = false;
    for(var i = 0; i < dabs.length; i++){
      var x = dabs[i].worldX, z = dabs[i].worldZ;
      if(x == null || z == null) continue;
      any = true;
      if(x - r < minX) minX = x - r;
      if(x + r > maxX) maxX = x + r;
      if(z - r < minZ) minZ = z - r;
      if(z + r > maxZ) maxZ = z + r;
    }
    return any ? _texTilesForAABB(minX, maxX, minZ, maxZ) : null;
  }
  B._previewTextureDab = function(hit, opts, session){
    var d = B.director;
    if(!d || !d._ready || !d._splatGPU) return;   //no GPU compositor → no live preview (release still folds)
    var TC = ALand.runtime.layers.TextureCompositor;
    if(!TC || !TC.cloneLayerCoverage) return;
    var layerId = _targetLayerId();
    if(layerId == null) return;
    //(Re)seed the transient store at the start of each drag, or if the target layer changed.
    //Capture the brush params from the FIRST dab and reuse them for every dab of the stroke,
    //so the preview is pixel-identical to the committed op's replay (which records one param
    //set + per-dab positions) — which is what lets _fileStroke PROMOTE this store on commit.
    var pv = B._texPreview;
    if(!pv || pv.session !== session || pv.layerId !== layerId){
      var entry = _activeTexPlanEntry(layerId);
      var _cs = (B._debug && window.performance) ? performance.now() : 0;   //seed clone can be the start-of-stroke hitch
      var seeded = entry ? TC.cloneLayerCoverage(d, entry, _texReplayCtx()) : { tiles: {} };
      if(_cs){ try{ performance.measure('tex:seedClone', { start: _cs, end: performance.now() }); }catch(e){}
        console.info('[a-land tex] preview seed clone ' + (performance.now() - _cs).toFixed(1) + 'ms'); }
      pv = B._texPreview = {
        session: session, layerId: layerId,
        store: seeded,
        meta: { toolId: B.ui.toolId, radius: opts.radius, strength: opts.strength,
                invert: !!opts.invert, hardness: opts.hardness, squareness: opts.squareness,
                tip: opts.tip || null, selection: opts.selection || null }
      };
    }
    var m = pv.meta;
    TC.paintPreviewDab(d, pv.store, {
      toolId: m.toolId, worldX: hit.worldX, worldZ: hit.worldZ,
      radius: m.radius, strength: m.strength, invert: m.invert,
      hardness: m.hardness, squareness: m.squareness,
      tip: m.tip, tipRotation: opts.tipRotation || 0,
      selection: m.selection || null
    });
    var ids = (B.ui.toolId === 'bucket') ? null : _texTilesForDab(hit.worldX, hit.worldZ, opts.radius);
    TC.recompute(d, _buildTextureFoldPlan(), _texReplayCtx(),
      { tileIds: ids, previewLayerId: layerId, previewCoverage: pv.store.tiles });
    if(B.onChange) B.onChange();
  };

  //--- compositor: objects (placed instances) --------------------------------
  //An objects layer's render is the replay of its place/erase ops into a concrete instance
  //list (ObjectCompositor.fold), drawn as InstancedMeshes by the ObjectInstancer. Unlike the
  //terrain/texture fields there's no incremental fast path: any objects change recomputes.
  //Instances drop onto the LIVE surface, so a terrain sculpt schedules a (cheap) re-drop.
  function _objectReplayCtx(){
    return { resolveAsset: function(id){ return (B.objects && B.objects.getAsset) ? B.objects.getAsset(id) : null; } };
  }
  //Visible objects layers (ancestor groups visible too) with their folded instance lists.
  function _buildObjectPlan(){
    var stack = B.layers._stack, layers = stack.layers, plan = [];
    for(var i = 0; i < layers.length; i++){
      var l = layers[i];
      if(l.kind !== 'objects' || !l.visible || !_ancestorsVisible(stack, l)) continue;
      plan.push({ layerId: l.id, instances: ALand.runtime.layers.ObjectCompositor.fold(l) });
    }
    return plan;
  }
  var _objPending = false;
  function _runObjectRecompute(){
    _objPending = false;
    if(!B.director || !B.director._ready) return;
    ALand.runtime.layers.ObjectCompositor.recompute(B.director, _buildObjectPlan(), _objectReplayCtx());
    if(B.onChange) B.onChange();
  }
  function _scheduleObjectRecompute(){
    if(_objPending) return; _objPending = true;
    (window.requestAnimationFrame || window.setTimeout)(_runObjectRecompute, 0);
  }
  B._scheduleObjectRecompute = _scheduleObjectRecompute;

  //Coalesced re-drop: rewrite existing instance matrices for the new surface (no rebuild).
  var _objRedropPending = false;
  function _scheduleObjectRedrop(){
    if(_objRedropPending) return; _objRedropPending = true;
    (window.requestAnimationFrame || window.setTimeout)(function(){
      _objRedropPending = false;
      ALand.runtime.layers.ObjectCompositor.redrop(B.director);
    }, 0);
  }
  B._scheduleObjectRedrop = _scheduleObjectRedrop;

  //The objects layer a placement should file under: the active layer if it's an objects
  //layer, else the first objects layer in the stack (so the Objects→Scatter layer is the
  //default target even when some other chunk is active).
  function _targetObjectLayerId(){
    var id = _targetLayerId();
    var l = id ? B.layers._stack.find(id) : null;
    if(l && l.kind === 'objects') return id;
    var ls = B.layers._stack.layers;
    for(var i = 0; i < ls.length; i++) if(ls[i].kind === 'objects') return ls[i].id;
    return null;
  }

  //File a single placement: append a 'place' op + recompute. bridge.js builds the instance
  //(asset/scale/rotation from the tool); we own the op log + render seam.
  B._placeObject = function(instance){ return instance ? B._placeObjects([instance], 'place') : false; };

  //Batch place: file ONE place op carrying many instances (Line/Path lay a whole run at once).
  //toolId tags the op for the history label. Returns true if anything was filed.
  B._placeObjects = function(instances, toolId){
    var layerId = _targetObjectLayerId();
    if(layerId == null || !instances || !instances.length) return false;
    var op = L.Operation({ layerId: layerId, kind: 'place', toolId: toolId || 'place', payload: { instances: instances } });
    B.layers.recordStroke(layerId, op);
    L.ObjectCompositor.fold(B.layers._stack.find(layerId));   //refresh the cached instance list now
    if(B.layers._bump) B.layers._bump();                       //re-render the layers panel with the new count
    _scheduleObjectRecompute();
    if(B.onChange) B.onChange();
    return true;
  };

  //--- object selection + transform -------------------------------------------
  //Ids of the target objects layer's instances whose centre falls inside a SELECTION
  //descriptor (marquee/lasso) — the object analogue of _objectIdsInRegion, using the
  //shared SelectionMask weight. Vector-path instances are skipped (edit the path, not these).
  B._objectIdsInSelection = function(desc){
    var id = _targetObjectLayerId(), layer = id ? B.layers._stack.find(id) : null;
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
    var id = _targetObjectLayerId(), layer = id ? B.layers._stack.find(id) : null;
    if(!layer) return null;
    var insts = L.ObjectCompositor.fold(layer), best = null, md = (maxDist || 4), bestD = md * md;
    for(var i = 0; i < insts.length; i++){
      if(insts[i].pathId) continue;
      var dx = insts[i].x - wx, dz = insts[i].z - wz, d = dx * dx + dz * dz;
      if(d < bestD){ bestD = d; best = insts[i].id; }
    }
    return best;
  };

  //Folded instance objects for a set of ids (from the target objects layer), in id order.
  B._objectInstancesByIds = function(ids){
    var id = _targetObjectLayerId(), layer = id ? B.layers._stack.find(id) : null;
    if(!layer || !ids || !ids.length) return [];
    var insts = L.ObjectCompositor.fold(layer), set = {}, out = [];
    for(var i = 0; i < ids.length; i++) set[ids[i]] = 1;
    for(var j = 0; j < insts.length; j++) if(set[insts[j].id]) out.push(insts[j]);
    return out;
  };

  //File a non-destructive transform of the selected instances as ONE 'xform' op (delta about
  //pivot). Undo/redo/save/reload come for free via the op log + ObjectCompositor fold.
  B._fileObjectTransform = function(payload){
    var layerId = _targetObjectLayerId();
    if(layerId == null || !payload || !payload.ids || !payload.ids.length) return false;
    var op = L.Operation({ layerId: layerId, kind: 'xform', toolId: 'transform', payload: payload });
    B.layers.recordStroke(layerId, op);
    L.ObjectCompositor.fold(B.layers._stack.find(layerId));
    if(B.layers._bump) B.layers._bump();
    _scheduleObjectRecompute();
    if(B.onChange) B.onChange();
    return true;
  };

  //Live preview of an in-progress transform (not recorded): rebuild the object plan but
  //replace the target layer's selected instances with their provisional transform, then sync
  //the instancer immediately. `_endObjectTransformPreview` just re-runs the committed recompute
  //(re-folds from the op log), so it doubles as the "revert preview" on cancel.
  B._previewObjectTransform = function(ids, payload){
    if(!B.director || !B.director._ready) return;
    var targetId = _targetObjectLayerId();
    var plan = _buildObjectPlan(), set = {};
    for(var i = 0; i < (ids || []).length; i++) set[ids[i]] = 1;
    for(var p = 0; p < plan.length; p++){
      if(plan[p].layerId !== targetId) continue;
      var src = plan[p].instances, out = new Array(src.length);
      for(var j = 0; j < src.length; j++){
        out[j] = (set[src[j].id] && !src[j].pathId) ? L.ObjectCompositor.applyXform(src[j], payload) : src[j];
      }
      plan[p] = { layerId: plan[p].layerId, instances: out };
    }
    L.ObjectCompositor.recompute(B.director, plan, _objectReplayCtx());
  };
  B._endObjectTransformPreview = function(){ _runObjectRecompute(); };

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
    var id = _targetObjectLayerId(), l = id ? B.layers._stack.find(id) : null;
    return (l && l.objects && l.objects.palette) || [];
  };

  //--- editable vector paths -------------------------------------------------
  //File a `path` op carrying the editable vector def + its baked instances (see bridge _commitPath/
  //_buildPathInstances). Folds like a place op but is replaceable by pathId (editing files a new one).
  B._placePath = function(def, toolId){
    var layerId = _targetObjectLayerId();
    if(layerId == null || !def || !def.pathId) return false;
    var op = L.Operation({ layerId: layerId, kind: 'path', toolId: toolId || 'path', payload: def });
    B.layers.recordStroke(layerId, op);
    L.ObjectCompositor.fold(B.layers._stack.find(layerId));
    if(B.layers._bump) B.layers._bump();
    _scheduleObjectRecompute();
    if(B.onChange) B.onChange();
    return true;
  };

  //The active objects layer's stored vector paths ({pathId: {points,curve,seed,params,palette}}),
  //for the bridge overlay and (later) the Selection editor.
  B._objectPaths = function(){
    var id = _targetObjectLayerId(), l = id ? B.layers._stack.find(id) : null;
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

  //Re-sync placed instances (e.g. after an asset's import scale changed in the inspector) so the
  //new base scale takes effect immediately. Cheap — modest instance counts.
  B._refreshObjects = function(){ _scheduleObjectRecompute(); };

  //The active objects layer's procedural mask spec (or null when inactive). bridge.js scatter/
  //line/path gate each candidate point by it, so placement respects height/slope/aspect/curvature.
  B._activeObjectMask = function(){
    var id = _targetObjectLayerId(), l = id ? B.layers._stack.find(id) : null;
    var m = l && l.objects && l.objects.mask;
    return (m && L.maskActive && L.maskActive(m)) ? m : null;
  };

  //Ghost-preview a list of (uncommitted) instances on the live surface, and clear it.
  B._previewObjects = function(instances){
    if(!B.director || !B.director._objectInstancer) return;
    B.director._objectInstancer.setPreviewInstances(instances || [], _objectReplayCtx().resolveAsset);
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
    var layerId = _targetObjectLayerId();
    if(layerId == null || !B.director || !B.director._objectInstancer || !dabs || !dabs.length) return;
    var ids = _objectIdsInRegion(B.layers._stack.find(layerId), dabs, radius, shape), map = {};
    for(var i = 0; i < ids.length; i++) map[ids[i]] = 1;
    B.director._objectInstancer.setHiddenIds(map);
  };

  //Erase: from the target objects layer's instances, remove those under the (shaped) brush at
  //any dab. Files ONE 'erase' op (removedIds) — undoable like any other op. Returns count.
  B._eraseObjects = function(dabs, radius, shape){
    var layerId = _targetObjectLayerId();
    if(layerId == null || !dabs || !dabs.length) return 0;
    var layer = B.layers._stack.find(layerId);
    var removed = _objectIdsInRegion(layer, dabs, radius, shape);
    if(!removed.length){
      //Nothing hit — drop any live preview hide so the view is authoritative again.
      if(B.director && B.director._objectInstancer) B.director._objectInstancer.setHiddenIds(null);
      return 0;
    }
    var op = L.Operation({ layerId: layerId, kind: 'erase', toolId: 'erase', payload: { removedIds: removed } });
    B.layers.recordStroke(layerId, op);
    L.ObjectCompositor.fold(layer);
    if(B.layers._bump) B.layers._bump();
    _scheduleObjectRecompute();
    if(B.onChange) B.onChange();
    return removed.length;
  };

  //Delete a known set of instance ids (the Delete/Backspace key on the Objects selection).
  //Same 'erase' op as the brush eraser, so undo/redo/save/reload come for free via the op log.
  //Returns the count removed.
  B._deleteObjectsByIds = function(ids){
    var layerId = _targetObjectLayerId();
    if(layerId == null || !ids || !ids.length) return 0;
    var layer = B.layers._stack.find(layerId);
    var op = L.Operation({ layerId: layerId, kind: 'erase', toolId: 'delete', payload: { removedIds: ids.slice() } });
    B.layers.recordStroke(layerId, op);
    L.ObjectCompositor.fold(layer);
    if(B.layers._bump) B.layers._bump();
    _scheduleObjectRecompute();
    if(B.onChange) B.onChange();
    return ids.length;
  };

  //Recompute the chunk a change belongs to. Structural changes (move/delete with no
  //layer) touch both; texture recompute is idempotent so running it spuriously is safe.
  function _recomputeFor(layer, op){
    var chunk = layer ? B.layers._stack.chunkOf(layer) : null;
    if(chunk === 'objects'){ _scheduleObjectRecompute(); return; }
    if(chunk === 'texture'){
      //Undo/redo/delete of one stroke → author just that op's footprint (the Ctrl-Z lag on
      //large brushes). Structural changes (no op: visibility/opacity/mask/reorder) re-fold all.
      var ids = op ? _opFootprintTiles(op) : null;
      if(ids && ids.length) _scheduleTextureTiles(ids); else _scheduleTextureRecompute();
    }
    //Terrain first (it rewrites the height tiles), then textures so masks read the
    //updated surface — but only when a texture layer actually depends on height, and only
    //over the (undone/redone) sculpt op's footprint, not every loaded tile.
    else if(chunk === 'terrain'){
      _scheduleRecompute();
      if(_textureDependsOnHeight()){
        var tids = op ? _opFootprintTiles(op) : null;
        if(tids && tids.length) _scheduleTextureTiles(tids); else _scheduleTextureRecompute();
      }
      //Visibility/opacity/blend/undo of a terrain layer moves the ground under any placed
      //objects → re-drop them onto the recomposed surface (scheduled AFTER the recompute's
      //rAF so it samples the updated heights). Without this, hiding a layer re-streamed tiles
      //(redropping via onTileLoaded) but showing it re-folded in place — so objects dropped on
      //hide and never rose again on show.
      _scheduleObjectRedrop();
    }
    else { _scheduleRecompute(); _scheduleTextureRecompute(); _scheduleObjectRecompute(); }
  }
  B.layers.onRecompose = function(layer, op){ _recomputeFor(layer || null, op || null); };
  B.layers.onDeleteOp  = function(){ _scheduleRecompute(); _scheduleTextureRecompute(); _scheduleObjectRecompute(); };

  //File a selection TRANSFORM as one replayable Operation on the active layer (height or
  //coverage). The live tiles were already deformed by the gizmo's preview (height) or will
  //be folded on the scheduled recompute (coverage); recording the op is what makes it
  //survive recompute, undo (op-log pop + replay), save, and reload.
  B._fileTransform = function(payload){
    var layerId = _targetLayerId();
    if(layerId == null) return;
    var op = L.Operation({ layerId: layerId, kind: 'transform', toolId: 'transform', payload: payload });
    B.layers.recordStroke(layerId, op);
    var layer = B.layers._stack.find(layerId);
    var chunk = layer && B.layers._stack.chunkOf(layer);
    if(chunk === 'texture'){
      _scheduleTextureRecompute();              //coverage transform only shows once re-folded
    } else if(chunk === 'terrain'){
      if(B._needsFold && B._needsFold()) B._scheduleRecompute();   //else the live preview tiles stand
      if(_textureDependsOnHeight()) _scheduleTextureRecompute();   //masks track the moved surface
      _scheduleObjectRedrop();                  //ground moved under any placed objects
    } else {
      _scheduleRecompute(); _scheduleTextureRecompute();
    }
    if(B.onChange) B.onChange();
  };

  //--- base capture + load-then-replay once the director is ready ------------
  //Project save stores the layers + op logs (NOT baked tiles); the height tiles on
  //disk stay pristine. So on load we replay the ops onto the streamed terrain to
  //reconstruct the working state. The BrushEngine snapshots each tile's pristine data
  //on first touch (director._onTilePreEdit) so later recomputes restore-to-base exactly.
  B.onDirectorReady = function(){
    var d = B.director;
    d._texProfile = !!B._debug;   //texture recompute phase breakdown in the console + flame chart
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
        _scheduleObjectRedrop();   //new ground under placed objects → re-drop onto it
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
      .then(function(){
        //Re-import any persisted object assets (so placed instances resolve), then fold.
        var done = function(){ _scheduleRecompute(); _scheduleTextureRecompute(); _scheduleObjectRecompute(); };
        if(B.loadObjects) B.loadObjects().then(done, done); else done();
      });
  };
})();
