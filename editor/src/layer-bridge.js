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
  if(!B || !B.layers){ console.warn('[a-faraway-land editor] layer-bridge: store missing'); return; }
  var L = window.ALand && ALand.runtime && ALand.runtime.layers;
  if(!L){ console.warn('[a-faraway-land editor] layer-bridge: layer namespace missing'); return; }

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
  B._targetLayer = _targetLayerId;   //bridge.js needs it to tag clipboard coverage sources

  //--- live-command fast undo --------------------------------------------------------
  //bridge.js hands _fileStroke the stroke's live command (before/after tile patches +
  //the journal deltas). The op log stays the only durable truth — but as long as nothing
  //has rewritten the live tiles since (no fold, no terrain op filed on top), that command
  //byte-reverts the stroke EXACTLY. So we keep a stack of them mirroring the terrain op
  //tail: Ctrl+Z of the freshest stroke = cmd.undo() and NO recompute. Without this, undo
  //on a linear scene (cold layer cache — painting never folds) full-replayed the layer's
  //entire op log through the BrushEngine: the multi-second freeze. Anything that breaks
  //byte-liveness (a fold, a terrain op with no live command, a re-streamed tile) clears
  //or bypasses the stack and undo falls back to the compositor as before.
  var _sessCmds = { stack: [], redo: [] };
  var _SESS_MAX = 50;                        //before/after patches aren't free — cap the tail
  //…and cap it by BYTES too: one 512 m stroke from afar holds tens of MB of patches, so 50 of
  //them was the out-of-memory. Strokes that fall off the tail undo through the compositor
  //(checkpoint / replay), which is slower but correct.
  var _SESS_MAX_BYTES = 256 * 1024 * 1024;
  function _cmdBytes(c){ return (c && c.bytes) ? c.bytes() : 0; }
  function _sessInvalidate(){ _sessCmds.stack.length = 0; _sessCmds.redo.length = 0; }
  B._sessInvalidate = _sessInvalidate;

  //Any terrain op landing WITHOUT a live command (transform/bake/smooth/clear/program)
  //writes tiles the stack's byte patches know nothing about → the stack is no longer
  //the byte tail; drop it. Non-terrain chunks never touch height tiles.
  B.layers.onOpFiled = function(layer, op){
    if(B.layers._stack.chunkOf(layer) !== 'terrain') return;
    var top = _sessCmds.stack[_sessCmds.stack.length - 1];
    if(!top || top.action !== op.action) _sessInvalidate();
    else _sessCmds.redo.length = 0;          //a new stroke invalidates redo (mirrors op logs)
  };

  //Attempt the byte-exact fast path for undo/redo of `op`. Returns true when handled —
  //live tiles + journal are already exact, so the caller skips the terrain recompute;
  //only the moved-ground side effects (redrops + height-mask refold) still run.
  B.layers.onFastRevert = function(dir, layer, op){
    if(!B.director || !B.director._ready) return false;
    if(B.layers._stack.chunkOf(layer) !== 'terrain') return false;
    if(op.kind !== 'stroke' || (op.payload && op.payload.mode && op.payload.mode !== 'geom')) return false;
    var from = dir === 'undo' ? _sessCmds.stack : _sessCmds.redo;
    var to   = dir === 'undo' ? _sessCmds.redo  : _sessCmds.stack;
    var top = from[from.length - 1];
    if(!top || top.action !== op.action) return false;
    //Every patched tile must still be the resident object it was recorded against; an
    //evicted-then-re-streamed twin holds journal-composed bytes the patch can't revert.
    //(Evicted-and-gone is fine: the corrected journal recomposes it at stream-in.)
    var patches = top.cmd.patches || [], cache = B.director.heightCache;
    for(var i = 0; i < patches.length; i++){
      var p = patches[i];
      if(!p.tile || p.id == null) continue;                //journal patch — always applies
      var e = cache.map.get(p.id);
      if(e && e.tile !== p.tile){ _sessInvalidate(); return false; }
    }
    from.pop();
    if(dir === 'undo') top.cmd.undo(); else top.cmd.redo();
    to.push(top);
    _recomposeUnpatchedTiles(op, top.cmd);
    //Same side effects _recomputeFor('terrain') runs, minus the fold itself.
    _scheduleObjectRedrop(); _scheduleSoundRedrop(); _scheduleLightingRedrop();
    if(_textureDependsOnHeight()){
      var tids = _opFootprintTiles(op);
      if(tids && tids.length) _scheduleTextureTiles(tids); else _scheduleTextureRecompute();
    }
    return true;
  };

  //A footprint tile that was NOT resident when the stroke painted carries no patch — it
  //received the stroke via journal-apply when it streamed in, and the command's journal
  //flip alone won't update its bytes. Rebuild any such resident tile from its pristine
  //base + the (just-corrected) journal + the visible bake grids — the exact stream-in
  //composition, scoped to the stroke's footprint. Tiles with no base snapshot were never
  //edited by anything, so there is nothing stale to fix.
  function _recomposeUnpatchedTiles(op, cmd){
    var d = B.director, p = op.payload || {};
    var dabs = p.dabs || [], r = p.radius || 0;
    if(!dabs.length) return;
    var minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for(var i = 0; i < dabs.length; i++){
      var dx = dabs[i].worldX, dz = dabs[i].worldZ;
      if(dx == null || dz == null) continue;
      if(dx - r < minX) minX = dx - r; if(dx + r > maxX) maxX = dx + r;
      if(dz - r < minZ) minZ = dz - r; if(dz + r > maxZ) maxZ = dz + r;
    }
    if(minX === Infinity) return;
    var patched = {}, ps = cmd.patches || [];
    for(var j = 0; j < ps.length; j++){ if(ps[j].tile && ps[j].id != null) patched[ps[j].id] = true; }
    var tileSize = d.heightSource.tileSize, base = d._compBase || {};
    var bakes = _visibleBakeEntries();
    d.heightCache.map.forEach(function(e, id){
      if(patched[id] || !e.tile || !e.tile.data) return;
      var t = e.tile, lws = tileSize * Math.pow(2, t.lod || 0);
      //Half-a-coarse-texel pad, mirroring the journal apply's box-filter kernel reach.
      var pad = (t.lod > 0 ? (1 << (t.lod - 1)) : 0) * (tileSize / (tileSize - 1));
      var x0 = t.x * lws, z0 = t.y * lws;
      if(x0 + lws < minX - pad || x0 > maxX + pad || z0 + lws < minZ - pad || z0 > maxZ + pad) return;
      var b = base[id];
      if(!b || b.length !== t.data.length) return;
      t.data.set(b);
      d._applyHeightJournalToTile(t);
      for(var k = 0; k < bakes.length; k++){
        ALand.runtime.layers.LayerReplay.applyBakeAssetToTile(d, t, id, bakes[k].asset, bakes[k].opacity);
      }
      ALand.runtime.streaming.tileTouched(t);
      d.worldAuthority.invalidateTile(t.lod, t.x, t.y, 'paint');
    });
  }

  //Override the stroke-filing hook: build the replayable Operation from the brush
  //meta + dab list bridge.js captured, tag it with the active layer, and record both
  //the op (authoring truth) and the command (render cache) into that layer's history.
  B._fileStroke = function(command, meta, dabs){
    B._sculptLive = false;                   //the release refold reads the ground fresh
    var layerId = _targetLayerId();
    var op = L.Operation({
      layerId: layerId,
      kind: 'stroke',
      toolId: meta ? meta.toolId : null,
      params: meta ? meta.params : {},
      payload: meta ? {
        radius: meta.radius, strength: meta.strength, flow: meta.flow, invert: meta.invert,
        hardness: meta.hardness, squareness: meta.squareness, tipId: meta.tipId, mode: meta.mode, matIdx: meta.matIdx,
        //Pixel-region selection this stroke was clipped through (marquee/lasso), so the
        //replay re-applies the same clip. Absent for unclipped strokes.
        selection: meta.selection || undefined,
        //Sculpt amplitude per dab for SPACED strokes (absent on per-event strokes → 1).
        dabGain: meta.dabGain || undefined,
        //The lod neighbourhood tools read (BrushEngine.chooseSnapLod), frozen per stroke.
        snapLod: (meta.snapLod != null) ? meta.snapLod : undefined,
        //Clone: the drag's source offset (source − first dab); replay rebuilds the source from it.
        cloneOffset: meta.cloneOffset || undefined,
        //Paint Bucket's fill record (amount, erase, …) — see TextureCompositor._bucketFill.
        fill: meta.fill || undefined,
        dabs: dabs || []
      } : { dabs: dabs || [] }
    });
    var layer = B.layers._stack.find(layerId);
    //Terrain height strokes keep their live command for the byte-exact fast tail-undo
    //(pushed BEFORE recordStroke so onOpFiled sees this op as the stack top and doesn't
    //invalidate). Texture/other modes revert through their own compositors.
    if(command && command.patches && command.patches.length &&
       layer && B.layers._stack.chunkOf(layer) === 'terrain' &&
       (!meta || !meta.mode || meta.mode === 'geom')){
      _sessCmds.stack.push({ action: op.action, cmd: command, bytes: _cmdBytes(command) });
      if(_sessCmds.stack.length > _SESS_MAX) _sessCmds.stack.shift();
      var held = 0;
      for(var si = 0; si < _sessCmds.stack.length; si++) held += _sessCmds.stack[si].bytes || 0;
      while(held > _SESS_MAX_BYTES && _sessCmds.stack.length > 1) held -= _sessCmds.stack.shift().bytes || 0;
      _sessCmds.redo.length = 0;
    }
    B.layers.recordStroke(layerId, op);
    //Texture strokes only become visible once their coverage is folded into the splat,
    //so they always recompute. Terrain keeps its fast path: a plain single add layer is
    //already correct (the live tiles were painted linearly) — only blends/multi-layer fold.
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
        //covTiles rides along from the seed clone (stroke START), not from what's resident
        //now — a tile that streamed in mid-drag never got the pre-stroke ops. See
        //TextureCompositor.promoteLayerCoverage.
        if(pentry) TC.promoteLayerCoverage(B.director, pentry, _texReplayCtx(), pv.store.tiles, pv.store.covTiles);
      }
      B._texPreview = null;   //consume — the next drag re-seeds from the now-updated cache
      //Only the just-painted stroke's footprint changed — author just those tiles. Re-folding
      //every loaded tile here was the sudden lag right after a big-brush stroke. Bucket → full.
      var fids = _opFootprintTiles(op);
      if(fids && fids.length) _scheduleTextureTiles(fids); else _scheduleTextureRecompute();
    }
    else {
      //A terrain height edit moves the ground under any placed objects/emitters → re-drop them.
      if(B.layers._stack.chunkOf(layer) === 'terrain'){ _scheduleObjectRedrop(); _scheduleSoundRedrop(); _scheduleLightingRedrop(); if(B._invalidateRouteSolves) B._invalidateRouteSolves(); }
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
  //
  //Settle any debounced ground shaping FIRST. A Ctrl+Z inside that 250 ms window would
  //otherwise pop the placement op and then let the timer file the mound it owed under a group
  //id that no longer names anything — the tree gone, its mound left standing.
  B.undo = function(){ if(B._flushObjectShaping) B._flushObjectShaping();
    if(B.layers.undoActive() && B.onChange) B.onChange();
    if(B.ui && B.ui.mode === 'navmesh'){
      if(B._updateNavPaintOverlay) B._updateNavPaintOverlay();
      if(B._scheduleNavAutoRebake) B._scheduleNavAutoRebake();
    } };
  B.redo = function(){ if(B._flushObjectShaping) B._flushObjectShaping();
    if(B.layers.redoActive() && B.onChange) B.onChange();
    if(B.ui && B.ui.mode === 'navmesh'){
      if(B._updateNavPaintOverlay) B._updateNavPaintOverlay();
      if(B._scheduleNavAutoRebake) B._scheduleNavAutoRebake();
    } };

  //History-panel entry points.
  B.openHistory = function(){ if(B.onOpenHistory) B.onOpenHistory(); };
  B.deleteOp = function(action){ if(B._flushObjectShaping) B._flushObjectShaping();
    B.layers.deleteOp(action); if(B.onChange) B.onChange(); };

  //--- compositor: recompute the terrain from the op logs --------------------
  //The displayed terrain is the replay of every VISIBLE terrain op in action order.
  //Visibility/opacity/blend changes + delete-op trigger a recompute; normal painting
  //keeps the fast incremental path and never lands here.
  function _replayCtx(){
    return {
      field: function(){ return new ALand.runtime.tools.HeightField(B.director); },
      resolveTip: function(tipId){ return B._resolveTip ? B._resolveTip(tipId) : null; },
      //Resolve a grid-asset op's stored delta (LayerReplay applies it): erosion/smooth
      //bakes AND selection-transform deltas. Referenced assets persist on save
      //(save.saveGridAssets) and reload before the eager replay (loadGridAssets in
      //onDirectorReady); an unresolvable id (old project) replays as a no-op.
      resolveBake: function(bakeId){ return (B._bakeAssets && bakeId) ? B._bakeAssets[bakeId] : null; },
      //Resolve a live noise op's whole-world delta grid: generated on demand (GPU fast
      //path, CPU reference fallback) and cached by content hash, so replay/undo/reload
      //all reproduce the exact same grid from the params alone.
      resolveNoise: function(op){ return B._resolveNoiseField ? B._resolveNoiseField(op) : null; },
      //A linked library mask's per-tile gate weights (layer.maskRef → B.masks), or null.
      maskTile: function(ref, tile, surf){ return B.masks ? B.masks.refTileFor(ref, tile, surf) : null; },
      //Does a linked mask hold live terrain steps (so it needs the tile's height surface)?
      maskIsLive: function(ref){ return !!(ref && B.masks && B.masks.isLive && B.masks.isLive(ref.id)); }
    };
  }

  //Is a node visible, with every ancestor group visible too?
  function _ancestorsVisible(stack, l){
    var p = l.parentId, guard = 0;
    while(p && guard++ < 64){ var g = stack.find(p); if(!g || !g.visible) return false; p = g.parentId; }
    return true;
  }
  //Folder compositing context of a node (layer OR folder): the opacity it folds with — its own
  //× every PASS-THROUGH folder above it, up to the nearest ISOLATING one (whose opacity is
  //applied once, to the folder's composited result) — and its isolating folders, outermost
  //first (`gpath`, what L.foldProgram nests by). With no isolating folder anywhere this is
  //exactly _effectiveOpacity and an empty gpath, i.e. the old flat fold.
  function _foldCtx(stack, l){
    var o = (l.opacity != null ? l.opacity : 1), gpath = [], cut = false, p = l.parentId, guard = 0;
    while(p && guard++ < 64){
      var g = stack.find(p); if(!g) break;
      if(L.groupIsolates(g)){ gpath.unshift(g.id); cut = true; }
      else if(!cut) o *= (g.opacity != null ? g.opacity : 1);
      p = g.parentId;
    }
    return { opacity: o, gpath: gpath };
  }
  //A layer/folder's linked mask, resolved for a fold plan entry → { mask, maskRef }
  //(B.masks.resolveRef): a mask that is just one live terrain step comes back as the plan's
  //procedural `mask` spec (the compositors' fast path, GPU included); anything else stays a
  //maskRef (the per-tile path).
  function _gateOf(ref){
    var r = (B.masks && B.masks.resolveRef) ? B.masks.resolveRef(ref) : { spec: null, ref: L.maskRefActive(ref) ? ref : null };
    return { mask: r.spec || L.normalizeMask(null), maskRef: r.ref };
  }
  B._gateOf = _gateOf;
  //The live terrain specs a linked mask reads, so callers can ask "does it read the ground /
  //the waterline / the insolation field?".
  function _gateSpecs(ref){
    return (L.maskRefActive(ref) && B.masks && B.masks.liveSpecs) ? B.masks.liveSpecs(ref.id) : [];
  }
  B._gateSpecs = _gateSpecs;

  //The isolating folders a plan's entries name → { gid: {opacity, mask, maskRef} }, the
  //per-folder half of the fold program. Attached to the plan array as plan.groups.
  function _planGroups(stack, plan){
    var groups = {}, any = false;
    for(var i = 0; i < plan.length; i++){
      var gp = plan[i].gpath;
      for(var j = 0; gp && j < gp.length; j++){
        var gid = gp[j];
        if(groups[gid]) continue;
        var g = stack.find(gid); if(!g) continue;
        var gg = _gateOf(g.maskRef);
        groups[gid] = { opacity: _foldCtx(stack, g).opacity, mask: gg.mask, maskRef: gg.maskRef };
        any = true;
      }
    }
    plan.groups = any ? groups : null;
    return plan;
  }
  B._foldCtx = _foldCtx;

  //Bottom-to-top fold plan: each visible terrain layer with its (non-baked) ops, its
  //blend mode, and its effective opacity. The compositor folds these over the base.
  //
  //Superseding (route re-carves per payload.routeId, noise spec edits + flatten per
  //payload.noiseUid) is L.effectiveOps — the ONE shared filter, applied here because
  //everything downstream derives from this plan (sync fold, worker replay,
  //_visibleBakeEntries → stream-in coherence + uniform bake sampling), so one
  //exclusion covers every path. Undoing the newest superseding op un-supersedes the
  //previous one automatically (it re-enters the filtered plan).
  function _buildFoldPlan(){
    var stack = B.layers._stack, layers = stack.layers, plan = [];
    for(var i = 0; i < layers.length; i++){
      var l = layers[i];
      if(l.kind !== 'terrain' || !l.visible || !_ancestorsVisible(stack, l)) continue;
      var eff = L.effectiveOps(l.opLog.ops), ops = [];
      for(var j = 0; j < eff.length; j++) ops.push({ op: eff[j] });
      var fc = _foldCtx(stack, l), gt = _gateOf(l.maskRef);
      plan.push({ layerId: l.id, blend: L.normalizeBlend(l.blend), opacity: fc.opacity, mask: gt.mask,
                  maskRef: gt.maskRef, gpath: fc.gpath, ops: ops });
    }
    plan.reverse();                          //display is top-to-bottom; fold bottom-to-top
    return _planGroups(stack, plan);
  }

  //Every visible grid-asset op (bake/smooth deltas AND committed transform deltas) in
  //fold (bottom-to-top) order, with its layer's effective opacity. Stream-in coherence
  //for grid ops: these deltas never enter the height journal (a whole-world bake would
  //be a delta at literally every texel; a captured transform must not double-apply), so
  //a freshly decoded tile gets them re-applied directly from the asset instead
  //(LayerReplay.applyBakeAssetToTile — the same box-average sampler as the replay, so all
  //LODs agree). Unresolved assets (old save without assets/) are skipped, matching the
  //replay's no-op.
  //How many VISIBLE grid ops the ground cannot apply yet: a live noise layer whose field the
  //generator has not produced, or a bake/smooth/transform whose delta asset has not loaded. Until
  //this is 0, anything composed off pristine (B.ground0At, the bake input) is missing those
  //metres — which is how a road-fit check run a few seconds after boot flagged a road that fits.
  function _groundGaps(){
    var plan = _buildFoldPlan(), n = 0;
    for(var i = 0; i < plan.length; i++){
      var ops = plan[i].ops;
      for(var j = 0; j < ops.length; j++){
        var op = ops[j].op, p = op && op.payload;
        if(!op || !p) continue;
        if(op.kind === 'noise'){
          var na = B._resolveNoiseField ? B._resolveNoiseField(op) : null;
          if(!(na && na.delta)) n++;
          continue;
        }
        var gid = null;
        if(op.kind === 'bake' || op.kind === 'smooth') gid = p.bakeId;
        else if(op.kind === 'transform' && (!p.field || p.field === 'height')) gid = p.deltaId;
        if(!gid) continue;
        var asset = B._bakeAssets ? B._bakeAssets[gid] : null;
        if(!(asset && asset.delta)) n++;
      }
    }
    return n;
  }
  B._groundGaps = _groundGaps;

  function _visibleBakeEntries(){
    var plan = _buildFoldPlan(), out = [];
    for(var i = 0; i < plan.length; i++){
      var ops = plan[i].ops;
      for(var j = 0; j < ops.length; j++){
        var op = ops[j].op, p = op && op.payload;
        if(!op || !p) continue;
        //Live noise layers are grid ops too — the grid just comes from the generator
        //cache instead of the asset store, so stream-in coherence + uniform sampling
        //see exactly what the replay applied.
        if(op.kind === 'noise'){
          var na = B._resolveNoiseField ? B._resolveNoiseField(op) : null;
          if(na && na.delta) out.push({ asset: na, opacity: plan[i].opacity });
          continue;
        }
        var gid = null;
        if(op.kind === 'bake' || op.kind === 'smooth') gid = p.bakeId;
        else if(op.kind === 'transform' && (!p.field || p.field === 'height')) gid = p.deltaId;
        if(!gid) continue;
        var asset = B._bakeAssets ? B._bakeAssets[gid] : null;
        if(asset && asset.delta) out.push({ asset: asset, opacity: plan[i].opacity });
      }
    }
    return out;
  }

  //Does the VISIBLE terrain stack carry whole-world grid ops — a live noise layer, an erosion
  //or smooth bake, a whole-world transform? Those apply everywhere, but the fold only commits
  //them into tiles that are RESIDENT (TerrainCompositor writes through cache.map, and only
  //those tiles land in _modifiedHeightTiles). So the bake's modified set describes where the
  //CAMERA has been, not where the ops apply, and every tile the editor never streamed exports
  //as untouched scaffold.
  //
  //save.js uses this to widen the lod-0 fold to the whole world when it is true.
  //composeCoherentHeightTile already builds a correct non-resident tile — pristine + journal +
  //these same grid assets — so nothing else has to change; the bake just has to ASK for them.
  B.hasWholeWorldTerrainOps = function(){
    try { return _visibleBakeEntries().length > 0; }
    catch(e){ return false; }
  };

  //--- whole-world TEXTURE ops ------------------------------------------------------------
  //The texture twin of hasWholeWorldTerrainOps, and it exists for the same reason:
  //TextureCompositor authors by walking splatCache.map, so a layer whose coverage is
  //PROCEDURAL — a slope mask, a height mask, a `fill`, a routes layer — only reaches the
  //tiles that happened to be resident. greenfield's Rock layer is exactly this: one bucket
  //op plus `mask {type:'slope', min:24}`, i.e. "rock on anything steeper than 24 degrees,
  //everywhere". On disk it stopped dead at the edge of the region the camera had visited.
  //
  //A stroke-only layer is NOT whole-world: its dabs are its extent, and the existing dirty-
  //tile path already covers them exactly.
  B.hasWholeWorldTextureOps = function(){
    try {
      var plan = _buildTextureFoldPlan();
      for(var i = 0; i < plan.length; i++){
        var p = plan[i];
        if(p.isBase) continue;
        if(p.fill || p.routes) return true;
        if(L.maskActive(L.normalizeMask(p.mask))) return true;
        if(p.maskRef && B.masks && B.masks.isLive && B.masks.isLive(p.maskRef.id)) return true;
      }
    } catch(e){}
    return false;
  };

  //Re-author a specific set of tile ids through the ONE fold path the editor uses live.
  //Deliberately not a second implementation: the reason this repo keeps getting bitten is
  //two producers of the same bytes disagreeing, so the bake drives the real compositor.
  B.refoldTextureTiles = function(ids){
    if(!ids || !ids.length) return false;
    return ALand.runtime.layers.TextureCompositor.recompute(
      B.director, _buildTextureFoldPlan(), _texReplayCtx(), { tileIds: ids });
  };

  //Ask the streamers for these tiles and resolve once every cache the fold reads has them.
  //_authorTile needs the splat halves AND the height tile (procedural masks gate on real
  //steepness, and it BAILS on a masked layer when height is missing — which is precisely
  //the "all rock square" trap documented there). So residency means all of them.
  B.ensureTilesResident = function(ids, timeoutMs){
    var d = B.director, tm = ALand.core.tileMath;
    if(!d) return Promise.resolve(false);
    ids.forEach(function(id){
      var c = tm.tileIdCoords(id);
      d._enqueueTile(c.lod, c.x, c.y, 0);
    });
    var deadline = Date.now() + (timeoutMs || 20000);
    return new Promise(function(resolve){
      (function poll(){
        var missing = 0;
        for(var i = 0; i < ids.length; i++){
          var id = ids[i];
          if(!d.heightCache.has(id)) { missing++; continue; }
          if(d.splatSource && !d._streamCached(d.splatCache, id)) missing++;
          else if(d.splatIdxSource && !d._streamCached(d.splatIdxCache, id)) missing++;
        }
        if(!missing) return resolve(true);
        if(Date.now() > deadline){
          console.warn('[a-faraway-land editor] whole-world texture fold: ' + missing + ' of ' + ids.length +
                       ' tiles never became resident; those keep their previous coverage');
          return resolve(false);
        }
        (window.setTimeout)(poll, 50);
      })();
    });
  };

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
      if(plan[i].maskRef) nonAdditive = true;
    }
    //An isolating folder that actually changes anything (a mask, or opacity < 1) makes the
    //live add-only fast path wrong: its result is gated as a whole.
    var gs = plan.groups;
    if(gs) for(var gid in gs){
      var g = gs[gid];
      if(g.opacity < 0.999 || L.maskActive(g.mask) || g.maskRef) nonAdditive = true;
    }
    return nonAdditive;
  }

  //Ship one layer's full replay to the worker (see layer-replay-worker.js). Base tiles
  //are COPIES (compBase where edited, live bytes where pristine — the _onTilePreEdit
  //invariant), transferred zero-copy; tips/bake grids ride structured clone (small next
  //to the tiles). Fresh worker per job, erosion-style — no state to leak, and
  //terminate() is the whole cleanup story.
  function _replayAsync(job){
    var d = B.director;
    return new Promise(function(resolve, reject){
      var worker;
      try { worker = new Worker('/editor/src/layer-replay-worker.js'); }
      catch(err){ reject(err); return; }
      //A SCOPED REPAIR arrives with its spec already built (TerrainCompositor planned which
      //tiles and which ops it needs) — ship that verbatim. Otherwise this is a full replay and
      //the shipment is every resident tile.
      var tiles = [], xfer = [], loaded = {}, i;
      if(job.spec){
        tiles = job.spec.tiles;
        for(i = 0; i < tiles.length; i++){ loaded[tiles[i].id] = true; xfer.push(tiles[i].data.buffer); }
      } else {
        d.heightCache.map.forEach(function(e, id){
          var t = e.tile; if(!t || !t.data) return;
          loaded[id] = true;
          var src = (d._compBase && d._compBase[id]) || t.data;
          var copy = src.slice();
          tiles.push({ id: id, lod: t.lod, x: t.x, y: t.y, width: t.width, height: t.height, data: copy });
          xfer.push(copy.buffer);
        });
      }
      //Tips + grid assets: resolved through the shared shipment builder, which is also what
      //the compositor's scoped repair uses — one place decides which ops carry an asset and
      //how noise grids are keyed. (Noise is pre-resolved HERE on the main thread because a
      //worker has no GPU.) A repair spec already carries its own.
      var ops = job.spec ? job.spec.ops : job.ops;
      var tips, bakes;
      if(job.spec){ tips = job.spec.tips; bakes = job.spec.bakes; }
      else {
        var A = ALand.runtime.layers.LayerReplayJob.collectAssets(ops, _replayCtx());
        tips = A.tips; bakes = A.bakes;
      }
      var vr = ALand.core.heightEncoding(d.mapJson);
      //A scoped repair does NOT raise the progress overlay: it is a fraction of a full replay
      //and blocking the app behind a modal for it would be worse than the wait.
      if(!job.spec && !B.foldJob) B.foldJob = { active: true, done: 0, total: 1 };
      worker.onmessage = function(e){
        var m = e.data || {};
        if(m.type === 'progress'){ if(job.onProgress) job.onProgress(m.done, m.total); return; }
        if(m.type === 'done'){
          worker.terminate();
          resolve({ final: m.final, boundary: m.boundary, loaded: loaded, unresolved: !!m.unresolved });
          return;
        }
        if(m.type === 'error'){ worker.terminate(); reject(new Error(m.message)); }
      };
      worker.onerror = function(err){ worker.terminate(); reject(err); };
      worker.postMessage({
        cmd: 'replay', tileSize: d.heightSource.tileSize, maxLod: d.heightSource.maxLod,
        verticalRange: vr, tiles: tiles, ops: ops, tips: tips, bakes: bakes, boundary: !!job.boundary
      }, xfer);
    });
  }

  //The project's sea level in world meters (settings.water.seaLevelM in the .aland), or null
  //when the world has no sea — the one source everything reads (ocean-plane preview, shore
  //bake, shoreline/water masks, Solve Water). It is a PROJECT setting, set at New Project and
  //in Project Properties; it used to be a Water-mode tool slider, which made a world-wide
  //constant look like something you paint, and only existed while that tool was held.
  B._seaLevelM = function(){
    var s = B.waterSettings ? B.waterSettings() : {};
    return (s.seaLevelM != null) ? +s.seaLevelM : null;
  };
  //Publish it NORMALIZED on the director so fold-time mask computes (terrain fold,
  //texture CPU fold, SplatGPU uniform) can read it without bridge coupling. Called at
  //the head of every recompute — cheap, and it keeps the masks live when the sea
  //level slider moves.
  function _syncSeaLevelN(){
    var d = B.director; if(!d) return;
    var seaM = B._seaLevelM();
    if(seaM == null){ d._seaLevelN = null; return; }
    var vr = ALand.core.heightEncoding(d.mapJson);
    d._seaLevelN = (seaM - vr[0]) / ((vr[1] - vr[0]) || 1);
  }
  B._syncSeaLevelN = _syncSeaLevelN;

  var _pending = false, _foldRunning = false, _foldDirty = false;
  function _runRecompute(){
    _pending = false;
    if(!B.director || !B.director._ready) return;
    _syncSeaLevelN();
    if(_foldRunning){ _foldDirty = true; return; }   //join the in-flight job; rerun after
    //The fold rewrites live tiles + rebuilds the journal — the live stroke commands'
    //byte patches no longer describe the tail. Undo falls back to the compositor.
    _sessInvalidate();
    var TC = ALand.runtime.layers.TerrainCompositor;
    var ctx = _replayCtx();
    //Heavy full replays go off-thread (recomputeAsync classifies; cache/ckpt hits,
    //appends and small replays complete synchronously inside this call, same as ever).
    if(typeof Worker !== 'undefined') ctx.replayAsync = _replayAsync;
    var _t0 = (B._debug && window.performance) ? performance.now() : 0;
    _foldRunning = true; _foldDirty = false;
    TC.recomputeAsync(B.director, _buildFoldPlan(), ctx, {
      getPlan: _buildFoldPlan,
      onProgress: function(done, total){
        B.foldJob = { active: true, done: done, total: total };
      }
    }).then(function(usedWorker){
      if(_t0) console.info('[a-faraway-land terrain] recompute ' + (performance.now() - _t0).toFixed(1) + 'ms' + (usedWorker ? ' (worker replay)' : ''));
    }, function(err){
      //Worker path failed (spawn/serialize/engine error) → sync fallback: correct, just slow.
      console.warn('[a-faraway-land terrain] worker replay failed — sync fallback:', err);
      try { TC.recompute(B.director, _buildFoldPlan(), _replayCtx()); }
      catch(e2){ console.error('[a-faraway-land terrain] sync recompute failed:', e2); }
    }).then(function(){
      _foldRunning = false;
      B.foldJob = null;
      _stampFoldedTilesCurrent();   //fold owns what it authored; the sweep owns the rest
      //Re-author the TEXTURES of every tile this fold actually changed. Height/slope masks read
      //the height tile; a texture pass that ran before or during the fold (it waits at most
      //TEX_DEFER_MAX for one) painted against the PRE-fold ground. On load that's every masked
      //layer over every edited tile — island-sholes came up with its slope-masked stone layer
      //missing until the texture layers were re-run. Scoped to the changed set, so an ordinary
      //stroke fold re-authors just its footprint (which _fileStroke already queued: coalesced).
      var fch = B.director && B.director._foldChangedTiles;
      if(fch && fch.length && _textureDependsOnHeight()) _scheduleTextureTiles(fch);
      //The fold just rewrote the ground — route surfaces conform to the REAL terrain, so
      //they must re-bend now (a fresh carve commits, the mesh sync runs immediately, and
      //without this hook it conformed to the PRE-fold ground and sat wrong until the next
      //unrelated rebuild — the floating/buried strips in Dante's screenshots).
      if(B._scheduleRouteMeshes) B._scheduleRouteMeshes();
      //And the crossings, for the same reason one step further on: a junction's disc is carved
      //from `getHeightAt − Σ(filed deltas)`, which only means anything once the ground the
      //ledger describes is the ground that is loaded. _syncJunctionCarves defers to here rather
      //than reading a terrain that is a fold behind its own op log.
      //⚠ Only once the ground has actually stopped moving. `_foldDirty` means more ops landed
      //while this fold was in flight, so the terrain is behind its ledger AGAIN and carving a
      //disc against it now would file exactly the wrong grid this deferral exists to prevent.
      //Stay armed; the rerun below fires us.
      if(_pendingJunctionSync && !_foldDirty){
        var pjs = _pendingJunctionSync; _pendingJunctionSync = null;
        try { _fileJunctionCarves(pjs.group); }
        catch(eJ){ console.error('[a-faraway-land] junction carve after fold failed:', eJ); }
      }
      if(B.onChange) B.onChange();
      if(_foldDirty){ _foldDirty = false; _scheduleRecompute(); }
    });
  }
  //Identity of the grid-delta set a tile was composed under. Cheap and order-sensitive:
  //what matters is only "is this the same set, applied the same way, as right now".
  function _bakeSig(bakes){
    var s = '';
    for(var i = 0; i < bakes.length; i++){
      var a = bakes[i].asset;
      s += (a && (a.id || a._uid) ? (a.id || a._uid) : ('?' + a.w + 'x' + a.h)) + '@' + bakes[i].opacity + ';';
    }
    return s || '-';
  }

  //THE STALE-COARSE-TILE SWEEP. Bake/smooth deltas never enter the height journal, so a
  //streamed tile gets them re-applied directly from their assets by the heightStreamer hook.
  //But loadGridAssets() resolves ASYNCHRONOUSLY, and coarse tiles (LOD 3/4) are enqueued
  //first — so the first arrivals are composed against an EMPTY bake set and stay pristine,
  //and nothing ever re-examines them. That is invisible at distance, because the coarse tile
  //is all you are looking at. It bites as you approach: terrain.vert blends a node's geometry
  //toward its parent AND grandparent tile heights (h = mix(mix(hThis, hParent, morphT),
  //hGrand, morphT2)), so once a correct fine node enters the morph zone of a pristine coarse
  //one it gets dragged hundreds of metres — a stair-stepped wall along that coarse tile's
  //edge. On a 4096 m world the LOD-3 quadrants meet at exactly (2048, 2048), which is why it
  //appeared down the middle of the volcano, and why a recompute cleared it.
  //
  //So: stamp every tile with the bake set it was composed under, and re-compose any tile
  //whose stamp is stale. A tile with a _compBase snapshot resets to that first; one without
  //has never been edited, so its live bytes ARE pristine (and we record them as the base).
  function _recomposeStaleBakeTiles(){
    var d = B.director;
    if(!d || !d.heightCache || !d.heightCache.map) return 0;
    var bakes = _visibleBakeEntries(), sig = _bakeSig(bakes), base = d._compBase || {}, n = 0;
    var fixed = [];
    d.heightCache.map.forEach(function(e, id){
      var t = e.tile;
      if(!t || !t.data || t._bakeSig === sig) return;
      fixed.push(id);
      var b = base[id];
      if(b && b.length === t.data.length) t.data.set(b);
      else if(d._onTilePreEdit) d._onTilePreEdit(id, t.lod, t);   //live is pristine — record it
      d._applyHeightJournalToTile(t);
      for(var k = 0; k < bakes.length; k++){
        ALand.runtime.layers.LayerReplay.applyBakeAssetToTile(d, t, id, bakes[k].asset, bakes[k].opacity);
      }
      t._bakeSig = sig;
      ALand.runtime.streaming.tileTouched(t);
      if(d.worldAuthority) d.worldAuthority.invalidateTile(t.lod, t.x, t.y, 'bake');
      n++;
    });
    //The height these tiles carried was ALSO what their texture masks were evaluated
    //against, and it was flat. A slope mask reads 0 on flat ground and a height mask reads
    //the pristine floor, so exactly the masked layers dropped out — Dante's "rocky soil and
    //snow bits are missing", which is the same defect wearing a different hat. Re-author
    //them now that the surface underneath is real.
    if(n && _textureDependsOnHeight()) _scheduleTextureTiles(fixed);
    if(n && B._debug) console.info('[a-faraway-land terrain] recomposed ' + n + ' tile(s) on a stale bake set');
    return n;
  }
  B._recomposeStaleBakeTiles = _recomposeStaleBakeTiles;

  //A completed fold is authoritative for the tiles it AUTHORED — it applied the current bake
  //set plus blends/masks the additive sweep cannot model, so those must be stamped current or
  //the sweep would undo it.
  //
  //Only those, though. The fold writes `touched`, which is driven by the layers' coverage
  //plus the tiles holding a _compBase snapshot; a tile that is still pristine has neither, so
  //the fold never touches it. Stamping it anyway (which this function used to do, for every
  //resident tile) permanently hid exactly the tiles the sweep exists for: a coarse tile that
  //streamed in before loadGridAssets resolved is pristine, has no snapshot, and is never
  //written by any fold. That left the textures fixed — those tiles DO get snapshots — while
  //the mesh kept tearing, because the CDLOD morph still blends children toward that flat
  //coarse parent. A snapshot is the honest marker of "the fold owns this tile".
  function _stampFoldedTilesCurrent(){
    var d = B.director;
    if(!d || !d.heightCache || !d.heightCache.map) return;
    var sig = _bakeSig(_visibleBakeEntries()), base = d._compBase || {};
    d.heightCache.map.forEach(function(e, id){
      if(e.tile && base[id] !== undefined) e.tile._bakeSig = sig;
    });
    //Anything the fold did not own is the sweep's job. Idempotent: tiles already carrying
    //this sig are skipped, so this is a no-op once the world has settled.
    _recomposeStaleBakeTiles();
  }

  //Coalesce bursts (e.g. an opacity-slider drag) into one recompute per frame.
  function _scheduleRecompute(){
    if(_pending) return; _pending = true;
    (window.requestAnimationFrame || window.setTimeout)(_runRecompute, 0);
  }
  B._scheduleRecompute = _scheduleRecompute;
  B._needsFold = _needsFold;

  //The field a height SELECTION TRANSFORM must edit: the target terrain layer's ISOLATED
  //surface (LayerHeightField), so move/rotate/scale moves that layer's relief and nothing
  //else. Reading the composite captured every other layer into the active layer's delta.
  //Needs the compositor's cached result for the layer to be CURRENT — plain painting never
  //folds, so the entry can lag the op log (or miss tiles streamed in since): fold
  //synchronously first when it does. Returns { layerId, field } or { error } when the
  //transform can't be layer-scoped right now (fold in flight, hidden/non-terrain layer).
  B._transformLayerField = function(){
    var r = _freshLayerEntry(_targetLayerId());
    if(r.error) return r;
    var Field = ALand.runtime.tools.LayerHeightField;
    return { layerId: r.layerId, field: new Field(B.director, r.entry ? r.entry.tiles : {}) };
  };

  //A terrain layer's compositor cache entry, folded first if it lags the op log (see
  //_transformLayerField). { layerId, item, entry } — entry null for an empty layer — or { error }.
  function _freshLayerEntry(layerId){
    var d = B.director;
    if(!d || !d._ready) return { error: 'not ready' };
    var layer = layerId != null ? B.layers._stack.find(layerId) : null;
    if(!layer || layer.kind !== 'terrain') return { error: 'the active layer is not a terrain layer' };
    if(_foldRunning || _pending) return { error: 'terrain is still recomputing — try again in a moment' };
    var plan = _buildFoldPlan(), item = null;
    for(var i = 0; i < plan.length; i++) if(plan[i].layerId === layerId){ item = plan[i]; break; }
    if(!item) return { error: 'the active layer is hidden' };
    if(!item.ops.length) return { layerId: layerId, item: item, entry: null };   //empty layer
    var TC = ALand.runtime.layers.TerrainCompositor;
    var sig = ''; for(var k = 0; k < item.ops.length; k++){ var o = item.ops[k].op; sig += (o && o.action != null ? o.action : '?') + '.'; }
    var lc = d._layerCache || {}, entry = lc[layerId], stale = !entry || entry.sig !== sig;
    if(!stale){
      var ts = d.heightSource ? d.heightSource.tileSize : 256;
      d.heightCache.map.forEach(function(e){ if(!stale && e.tile && TC.entryStaleForTile(entry, e.tile, ts)) stale = true; });
    }
    if(stale){
      _sessInvalidate();                       //the fold rewrites live tiles (see _runRecompute)
      TC.recompute(d, plan, _replayCtx());
      _stampFoldedTilesCurrent();
      entry = (d._layerCache || {})[layerId];
    }
    return { layerId: layerId, item: item, entry: entry || null };
  }

  //Residency-staleness recompute (a tile streamed in that a cached layer result did not
  //replay over — see the stream-in hook), COALESCED on stream-settle: a camera move lands
  //dozens of such tiles and a full fold costs seconds, so wait until the streamer goes
  //quiet (or the cap) and fold ONCE for the whole burst. Correctness is unaffected —
  //until the fold runs, the affected tiles simply keep their stream-in composition, which
  //is the pre-fix status quo for a bounded moment instead of forever.
  var _resPending = false, _resDeferStart = 0;
  var RES_STREAM_SETTLE = 4;      //pending tiles below this = burst over, fold now
  var RES_DEFER_MAX = 1500;       //ms: never defer the coherence fold longer than this
  function _scheduleResidencyRecompute(){
    if(_resPending) return;
    _resPending = true; _resDeferStart = 0;
    var poll = function(){
      var d = B.director;
      var pending = (d && d.heightStreamer && d.heightStreamer.pendingCount) ? d.heightStreamer.pendingCount() : 0;
      var now = (window.performance && performance.now) ? performance.now() : Date.now();
      if(pending > RES_STREAM_SETTLE){
        if(!_resDeferStart) _resDeferStart = now;
        if(now - _resDeferStart < RES_DEFER_MAX){ window.setTimeout(poll, 120); return; }
      }
      _resPending = false; _resDeferStart = 0;
      _scheduleRecompute();
    };
    window.setTimeout(poll, 120);
  }

  //--- erosion bake (Terrain ▸ Generate) -------------------------------------
  //In-memory store of baked height-delta grids, keyed by bakeId (the op references it).
  //Not serialized yet — re-baking is cheap and the analysis maps are session state.
  B._bakeAssets = B._bakeAssets || {};
  var _bakeSeq = 0;

  //Derived erosion analysis maps (flow / sediment / deposition / talus) from the most
  //recent bake, parked on the director so downstream consumers (auto-paint masks, scatter
  //density) can read them. Phase-3 storage; nothing consumes it yet. Returns null until a bake.
  B.getAnalysisMaps = function(){ return B.director ? (B.director._analysisMaps || null) : null; };

  //LOD-0 native bake resolution = roughly one grid cell per LOD-0 texel across the world, so
  //the delta grid IS the LOD-0 edit (coarser LODs box-downsample it — see
  //LayerReplay.applyBakeAssetToTile, one producer for every lod on live/replay/stream-in).
  //Capped so a giant world can't ask for an unbacked allocation; rounded to a tidy value.
  B.nativeBakeResolution = function(){
    var d = B.director, size = B.getWorldSize();
    if(!d || !d.heightSource || !size) return 1024;
    var tileSize = d.heightSource.tileSize || 256;
    var wpp0 = tileSize / (tileSize - 1);            //LOD-0 world units per texel (edge-aligned)
    var n = Math.round(size[0] / wpp0);
    n = Math.max(256, Math.min(4096, n));
    return n;
  };

  //Noise-layer native resolution: same one-cell-per-LOD-0-texel formula, but the noise
  //generator renders in ≤2048² GPU chunks so it is NOT bound by the erosion sim's 4096
  //allocation cap — big worlds generate at true native res. Still capped (a 16384² grid
  //is a 1 GB Float32) with a console warning past 8192².
  B.nativeNoiseResolution = function(){
    var d = B.director, size = B.getWorldSize();
    if(!d || !d.heightSource || !size) return 1024;
    var tileSize = d.heightSource.tileSize || 256;
    var wpp0 = tileSize / (tileSize - 1);
    var n = Math.round(size[0] / wpp0);
    n = Math.max(256, Math.min(16384, n));
    if(n > 8192) console.warn('[a-faraway-land editor] noise grid ' + n + '² is ' + Math.round(n * n * 4 / 1048576) + ' MB per field — expect slow regenerates');
    return n;
  };

  //UNIFORM bake-input sampler — the seam-free replacement for bridge.sampleHeightGrid as
  //the whole-field bake input (erosion, smooth). sampleHeightGrid point-samples
  //director.getHeightAt, which nearest-samples whatever mixed-LOD tiles the camera
  //happened to leave in the render LRU — a stair-stepped patchwork with hard seams that
  //the erosion sim then "erodes" (the mottled-mess-with-LOD-lines bake). This one hands
  //BakeInputAssembler a guaranteed-LOD-0 tile source: resident LOD-0 tiles are the live
  //composite already (journal + bake grids applied on stream-in / live edit); anything
  //else is fetched pristine from disk and run through the SAME stream-in coherence
  //composition (journal + visible bake grids) against a stub director, so composing
  //leaks zero state into the live session. Returns Promise<Float32Array n×n | null>.
  B.sampleHeightGridUniform = function(n, onProgress){
    var d = B.director;
    if(!d || !B._heightReady || !B._heightReady()) return Promise.resolve(null);
    var size = B.getWorldSize(); if(!size) return Promise.resolve(null);
    var A = ALand.runtime.terrain && ALand.runtime.terrain.BakeInputAssembler;
    if(!A){
      console.warn('[a-faraway-land editor] BakeInputAssembler not loaded — falling back to LRU-sampled grid');
      return Promise.resolve(B.sampleHeightGrid(n));
    }
    n = n | 0; if(n < 8) n = 128;
    var tileMath = ALand.core.tileMath;
    var src = d.heightSource, tileSize = src.tileSize;

    //ONE recipe, shared with the route carve's lod-0 ground (see _composedLod0Tile below).
    var getTile = function(tx, ty){ return _composedLod0Tile(tx, ty); };

    //Failed-fetch fallback: best-cached-LOD clamped bilinear (soft, but only ever used
    //where the LOD-0 tile itself is unreadable). −1 = unknown, assembler diffuses.
    var fallbackAt = function(wx, wz){
      for(var lod = 0; lod <= src.maxLod; lod++){
        var tp = tileMath.worldToTile(wx, wz, lod, tileSize);
        var t = d.heightCache.get(tileMath.tileId(lod, tp.x, tp.y));
        if(!t || !t.data) continue;
        var b = tileMath.tileBounds(tp.x, tp.y, lod, tileSize);
        var fx = (wx - b.minX) / (b.maxX - b.minX) * (t.width - 1);
        var fy = (wz - b.minZ) / (b.maxZ - b.minZ) * (t.height - 1);
        if(fx < 0) fx = 0; else if(fx > t.width - 1) fx = t.width - 1;
        if(fy < 0) fy = 0; else if(fy > t.height - 1) fy = t.height - 1;
        var x0 = fx | 0, y0 = fy | 0;
        var x1 = x0 < t.width - 1 ? x0 + 1 : x0, y1 = y0 < t.height - 1 ? y0 + 1 : y0;
        var u = fx - x0, v = fy - y0, g = t.data, w0 = t.width;
        return g[y0 * w0 + x0] * (1 - u) * (1 - v) + g[y0 * w0 + x1] * u * (1 - v) +
               g[y1 * w0 + x0] * (1 - u) * v       + g[y1 * w0 + x1] * u * v;
      }
      return -1;
    };

    return A.assemble({
      n: n, worldX: size[0], worldZ: size[1], tileSize: tileSize,
      getTile: getTile, fallbackAt: fallbackAt, concurrency: 4, onProgress: onProgress || null
    });
  };

  //--- LOD-0 AUTHORING GROUND ---------------------------------------------------------
  //⚠⚠ AN AUTHORING OP MUST NEVER READ A COARSE TILE. Every streamed lod above 0 is a
  //BOX-FILTERED derivation of lod 0 — correct to look at, wrong to solve against — and
  //`director.getHeightAt` answers from the FINEST RESIDENT lod, i.e. from wherever the
  //camera has been. A road carve writes `delta = roadbed − sampleHeight(x,z)` and the bake
  //applies that grid to the LOD-0 tiles, so if sampleHeight answered off a lod-2 tile the
  //finished ground lands at `H0 + (bed − Hcoarse)` = the roadbed plus `H0 − Hcoarse`. The
  //road sits at its bed; the ground under it does not, and WHICH road it happens to is
  //decided by where you flew.
  //
  //Measured on Dante's greenfield, lod-0 vs lod-2 ground along the three roads' corridors
  //(and, as a control that cannot inherit a road's own cut, in a band 40-80 m to either
  //side): rms 0.36-0.59 m, worst 2.7-8.7 m, 12-24% of points off by more than half a metre.
  //`ALand.debug.carveAudit()` had route-1-618227 at lod 0: 5% / lod 1: 43% / lod 2: 52%
  //with drift +3.97 m, and every carve that WAS lod-0 resident was a fixpoint.
  //
  //The cure is the one nine other bakes in this editor already use (erosion, insolation,
  //horizon, smooth, shore, water, acoustic, lighting, navmesh — all through
  //sampleHeightGridUniform → BakeInputAssembler, whose header names this exact failure):
  //do not wait for the camera, and do not force residency either. Fetch the tile pristine,
  //compose it the way a stream-in composes it, and keep it OUT of the render cache.
  //Forcing residency instead was considered and rejected: heightCache holds 192 tiles, a
  //diagonal corridor's AABB is up to 36 of them, and TileCache has no pin — they can be
  //evicted mid-operation.
  //
  //`_ground0Src` holds decoded PRISTINE bytes and is never invalidated (pristine is
  //write-once, and _urlForTile routes these reads to tiles/height-src). `_ground0` holds the
  //COMPOSED result and is stamped with `_ground0Gen`, which every terrain edit bumps —
  //because the composition is `pristine + journal + every visible grid asset`, and the carve
  //sampler subtracts exactly that grid set back out. If the two ever disagreed about which
  //grids are in play we would be back to recovering a phantom pre-carve surface.
  var _ground0Src = {};          //tileId -> { data, width, height } | null   (pristine, immutable)
  var _ground0 = {};             //tileId -> { tile, gen }                    (composed)
  var _ground0Pend = {};         //tileId -> Promise                          (fetch in flight)
  var _ground0Gen = 1;
  var _g0tp = { x: 0, y: 0 }, _g0b = { minX: 0, minZ: 0, maxX: 0, maxZ: 0 };
  //Whether the last run of samplers actually got lod-0 ground, so a report can say which
  //surface answered rather than which lod happens to be RESIDENT — those are different
  //questions now, and printing the second while meaning the first is how this line of work
  //has produced three reports that could not fail.
  //`nan` counts samples where NO tile answered at any lod. It is not decoration: a commit
  //compares it before and after rasterizing and REFUSES to file a carve that read a hole,
  //because the alternative is getHeightAt's default of 0 m and a road that digs a pit to
  //sea level through terrain nobody has loaded.
  B._ground0Stats = { lod0: 0, fallback: 0, worstFallbackLod: -1, nan: 0 };
  B.resetGround0Stats = function(){
    var st = B._ground0Stats;
    st.lod0 = 0; st.fallback = 0; st.worstFallbackLod = -1; st.nan = 0;
  };

  //Every terrain edit changes `journal + visible grids`, so every composed tile is stale.
  //Called from _invalidateRouteSolves, which the terrain-edit hooks already fire. The composed
  //buffers are dropped with the generation rather than left to accumulate — a 256-texel tile is
  //256 KB and a session that carves its way across a world would otherwise keep every stale
  //composition of every tile it ever touched.
  B._invalidateGround0 = function(){
    _ground0Gen++;
    _ground0 = {};
  };
  //Pristine bytes are worth keeping (they never change, and re-fetching is a network round trip),
  //but not without a bound: a 4096 m world is 256 lod-0 tiles and 64 MB of Float32. Oldest first,
  //which for this access pattern is "the corridor you finished editing longest ago".
  var GROUND0_SRC_CAP = 160, _ground0Order = [];
  function _ground0Park(id, rec){
    if(!_ground0Src.hasOwnProperty(id)) _ground0Order.push(id);
    _ground0Src[id] = rec;
    while(_ground0Order.length > GROUND0_SRC_CAP){
      var old = _ground0Order.shift();
      delete _ground0Src[old];
      delete _ground0[old];
    }
  }

  //Pristine LOD-0 bytes, fetched once per tile per session. Resolves null (and REMEMBERS
  //the null) when the tile is missing or corrupt on disk, so a hole is not re-fetched on
  //every sample. Same pristine ladder composeCoherentHeightTile uses, minus its resident
  //branch (see _ground0Tile for why): this session's pre-edit snapshot, then tiles/height-src,
  //then tiles/height — which is itself still pristine until a bake overwrites it.
  //⚠ `park` IS NOT AN OPTIMISATION KNOB. The carve sampler is synchronous and needs these bytes
  //to still be there on the next call, so its warms park them. The WHOLE-FIELD bake input
  //(sampleHeightGridUniform → erosion, navmesh, water …) walks every tile in the world once —
  //256 of them on a 4096 m map, 64 MB of Float32 — and has always streamed them transiently.
  //Parking those would trade a bounded transient for a lasting one, for a tile nothing will ask
  //about again.
  function _ground0Fetch(tx, ty, park){
    var d = B.director, id = ALand.core.tileMath.tileId(0, tx, ty);
    if(_ground0Src.hasOwnProperty(id)) return Promise.resolve(_ground0Src[id]);
    if(_ground0Pend[id]) return _ground0Pend[id];
    var ts = d.heightSource ? d.heightSource.tileSize : 0;
    var snap = d._compBase && d._compBase[id];
    if(snap && ts && snap.length === ts * ts){
      var srec = { data: snap, width: ts, height: ts };
      if(park) _ground0Park(id, srec);
      return Promise.resolve(srec);
    }
    var url = (B.hasPristineHeight && B.hasPristineHeight(0, tx, ty) === true)
      ? B.projectUrl('tiles/height-src/0/' + tx + '_' + ty + '.png')
      : d._urlForTile('height', 0, tx, ty);
    var p = ALand.runtime.streaming.decodeHeightmapPng(url)
      .then(function(res){
        //Transient decode: dispose the DataTexture the decoder makes (never rendered) and
        //do NOT insert into the render cache (no eviction churn, no side effects).
        if(res.texture && res.texture.dispose) res.texture.dispose();
        var rec = { data: res.data, width: res.width, height: res.height };
        if(park) _ground0Park(id, rec);
        delete _ground0Pend[id];
        return rec;
      }, function(){
        if(park) _ground0Park(id, null);
        delete _ground0Pend[id];
        return null;
      });
    _ground0Pend[id] = p;
    return p;
  }

  //A correct LOD-0 tile whether or not the camera ever went there. A resident tile IS the
  //live composite (the fold and the stream-in hook keep it on the LOD-coherence invariant),
  //so it is returned as-is; anything else is composed from pristine through
  //_composeHeightTileFromPristine — the SAME recipe the bake exporter uses. Returns a tile
  //synchronously, or a Promise of one (or null).
  //⚠ This is the WHOLE-FIELD bake input (erosion, navmesh, water …), where a resident tile is
  //the right answer and cheaper. The CARVE sampler must not take that branch — see _ground0Tile.
  function _composedLod0Tile(tx, ty){
    var d = B.director, id = ALand.core.tileMath.tileId(0, tx, ty);
    var live = d.heightCache.get(id);
    if(live && live.data) return live;
    return _ground0Fetch(tx, ty).then(function(rec){
      return rec ? _ground0Compose(rec, tx, ty) : null;
    });
  }

  function _ground0Compose(rec, tx, ty){
    var id = ALand.core.tileMath.tileId(0, tx, ty);
    return _composeHeightTileFromPristine(
      { data: new Float32Array(rec.data), width: rec.width, height: rec.height,
        lod: 0, x: tx, y: ty }, id);
  }

  //Synchronous: the composed LOD-0 tile if we already have its bytes, else null. Recomposes
  //(from bytes already in hand — no I/O) when the grid set has moved under it.
  //
  //⚠⚠ IT NEVER READS THE RENDER CACHE, AND THAT IS DELIBERATE. A resident tile looks like the
  //cheaper answer, and it is the answer sampleHeightGridUniform takes — but the carve sampler
  //subtracts `Σ(filed carve deltas)` off this surface, and the ledger of filed deltas moves the
  //instant an op is appended while the fold that applies it is a requestAnimationFrame away, or
  //in a worker. Mixing the two would leave tiles that happen to be resident behind the ledger
  //and tiles that are not exactly in step with it — a seam down the middle of a corridor, and
  //for the tiles that lag, the recovered pre-carve ground is low by an entire road cut. That is
  //the measured 13.87 m where the ground was really 17.94 m, and the cobbled fin four metres
  //above both roads at every crossing. Composing from pristine every time means this surface is
  //`pristine + journal + exactly the grids the ledger names`, always, fold or no fold.
  function _ground0Tile(tx, ty){
    var id = ALand.core.tileMath.tileId(0, tx, ty);
    var e = _ground0[id];
    if(e && e.gen === _ground0Gen) return e.tile;
    var rec = _ground0Src[id];
    if(!rec) return null;
    var tile = _ground0Compose(rec, tx, ty);
    _ground0[id] = { tile: tile, gen: _ground0Gen };
    return tile;
  }

  //Warm the LOD-0 ground over a world box. Await this before FILING anything solved against
  //the ground; fire it (unawaited) when a drag starts so the preview is lod-0 too.
  //A road's corridor is a handful of tiles — route-1-618227 spans 817 x 1251 m, a 4x5 box of
  //256 m tiles — so this is ~12-20 PNG decodes once, against a commit that already spends
  //seconds in the fold.
  B.ensureGround0 = function(minX, minZ, maxX, maxZ){
    var d = B.director;
    if(!d || !d.heightSource || !d._ready) return Promise.resolve(0);
    var size = B.getWorldSize();
    if(!size) return Promise.resolve(0);
    var ts = d.heightSource.tileSize || 256;
    var nx = Math.max(1, Math.round(size[0] / ts)), nz = Math.max(1, Math.round(size[1] / ts));
    var x0 = Math.max(0, Math.floor(minX / ts)), x1 = Math.min(nx - 1, Math.floor(maxX / ts));
    var z0 = Math.max(0, Math.floor(minZ / ts)), z1 = Math.min(nz - 1, Math.floor(maxZ / ts));
    var jobs = [];
    for(var ty = z0; ty <= z1; ty++){
      for(var tx = x0; tx <= x1; tx++){
        var id = ALand.core.tileMath.tileId(0, tx, ty);
        if(_ground0Src.hasOwnProperty(id)) continue;
        jobs.push([tx, ty]);
      }
    }
    return _ground0Warm(jobs);
  };

  //Warm only the tiles a CORRIDOR actually touches. A road runs diagonally more often than
  //not, and its bounding box is then mostly empty — the same pathology _clusterTiles was
  //written to dodge in the fold ("ten tiles stepping across the map merged into one cluster
  //whose box wanted 195 of 341 tiles"). Walking the solve's own stations instead keeps a
  //1.2 km road to the dozen tiles it is actually on.
  B.ensureGround0Along = function(xs, zs, reachM){
    var d = B.director;
    if(!d || !d.heightSource || !d._ready || !xs || !xs.length) return Promise.resolve(0);
    var size = B.getWorldSize();
    if(!size) return Promise.resolve(0);
    var ts = d.heightSource.tileSize || 256, r = reachM > 0 ? reachM : 0;
    var nx = Math.max(1, Math.round(size[0] / ts)), nz = Math.max(1, Math.round(size[1] / ts));
    var seen = {}, jobs = [];
    for(var i = 0; i < xs.length; i++){
      //Corner-sample the station's reach box: a station is at most one tile wide, so its four
      //corners name every tile it can touch.
      for(var c = 0; c < 4; c++){
        var wx = xs[i] + ((c & 1) ? r : -r), wz = zs[i] + ((c & 2) ? r : -r);
        var tx = Math.floor(wx / ts), ty = Math.floor(wz / ts);
        if(tx < 0 || ty < 0 || tx >= nx || ty >= nz) continue;
        var id = ALand.core.tileMath.tileId(0, tx, ty);
        if(seen[id]) continue;
        seen[id] = 1;
        if(_ground0Src.hasOwnProperty(id)) continue;
        jobs.push([tx, ty]);
      }
    }
    return _ground0Warm(jobs);
  };

  function _ground0Warm(jobs){
    if(!jobs.length) return Promise.resolve(0);
    var next = 0, done = 0;
    return new Promise(function(resolve){
      function pump(){
        if(next >= jobs.length){ if(done >= jobs.length) resolve(jobs.length); return; }
        var j = jobs[next++];
        _ground0Fetch(j[0], j[1], true)['catch'](function(){ return null; }).then(function(){
          done++;
          if(done >= jobs.length) resolve(jobs.length); else pump();
        });
      }
      for(var c = 0; c < 4 && c < jobs.length; c++) pump();
    });
  }

  //THE AUTHORING GROUND READ. Bilinear over the LOD-0 tile, through the director's OWN
  //_alSampleTile (exported as ALand.runtime.director.sampleHeightTile) so this and
  //getHeightAt cannot drift apart by a reconstruction filter.
  //
  //⚠ `miss`. getHeightAt's default is 0 m, which TerrainDirector calls "a lie that looks
  //like data" — a finite, plausible height an aggregating caller cannot tell from real
  //ground at sea level. A carve that reads it targets y=0 and digs a pit. Callers here pass
  //NaN and refuse.
  B.ground0At = function(x, z, miss){
    var d = B.director;
    if(!d || !d.heightSource) return (miss === undefined ? 0 : miss);
    var tm = ALand.core.tileMath, ts = d.heightSource.tileSize || 256;
    tm.worldToTileInto(x, z, 0, ts, _g0tp);
    var tile = _ground0Tile(_g0tp.x, _g0tp.y);
    var S = ALand.runtime.director.sampleHeightTile;
    if(tile && S){
      tm.tileBoundsInto(_g0tp.x, _g0tp.y, 0, ts, _g0b);
      B._ground0Stats.lod0++;
      return S(tile, x, z, _g0b.minX, _g0b.minZ, _g0b.maxX, _g0b.maxZ,
               ALand.core.heightEncoding(d.mapJson));
    }
    //Not warmed (or unreadable on disk). Degrade to the old finest-resident read rather than
    //refuse — but COUNT it, and record how coarse it got, so the reports can say so.
    var st = B._ground0Stats;
    st.fallback++;
    var lod = d.residentLodAt ? d.residentLodAt(x, z) : null;
    if(lod != null && lod > st.worstFallbackLod) st.worstFallbackLod = lod;
    return d.getHeightAt(x, z, miss);
  };

  //Coherent height tile at ANY lod, for the bake exporter. A tile resident in the render
  //cache is returned as-is (live edits + stream-in coherence keep it on the LOD-coherence
  //invariant); anything else is fetched pristine from disk and run through the SAME
  //stream-in composition (journal + visible bake/transform grids) against a stub director,
  //so composing leaks zero state into the live session. Resolves null when the tile can't
  //be fetched (missing/corrupt on disk).
  //--- pristine-height index (bake idempotence) --------------------------------
  //Which height tiles have a write-once pristine copy under tiles/height-src, recorded in
  //the .aland manifest: 1 = a sidecar exists, 0 = there was nothing on disk to preserve,
  //absent = never looked. save.js writes the sidecars; the compose below reads them.
  function _pristineIndex(){
    var m = B.manifest ? B.manifest() : null;
    if(!m) return {};
    var b = m.baked || (m.baked = {});
    return b.heightSrc || (b.heightSrc = {});
  }
  B.hasPristineHeight = function(lod, x, y){
    var v = _pristineIndex()[lod + '/' + x + '_' + y];
    return v === undefined ? null : !!v;
  };
  B._setPristineHeight = function(lod, x, y, present){
    _pristineIndex()[lod + '/' + x + '_' + y] = present ? 1 : 0;
  };
  //Coalesced into one manifest write at the end of a bake — a per-tile save would be a
  //whole-file POST per tile.
  B.savePristineHeightIndex = function(){
    return B.saveManifest ? B.saveManifest() : Promise.resolve(false);
  };

  //--- boot repair: tiles fetched before the pristine index was known -------------------
  //THE RACE. The _urlForTile rule below routes height reads to tiles/height-src, but it can
  //only answer once the .aland manifest — which is where the index lives — has loaded. The
  //director starts streaming as soon as map.json parses, and loadManifest is a separate fetch
  //in onDirectorReady's chain; layer-bridge's own comment two screens down already says
  //"tiles have been streaming throughout the fetch above". At boot that window catches the
  //COARSE pyramid first, which for a baked world is exactly the tiles that changed.
  //
  //So the rule alone was not enough, and the terrain still came up doubled at load. The tiles
  //fetched inside the window came from the baked pyramid and then had the journal applied on
  //top. This re-fetches them from the correct source and recomposes, once, before grid assets
  //and layers.json land — so everything downstream composes from real pristine bytes.
  //
  //Suspect = fetched while the index was unknown. Precise rather than "everything resident":
  //a tile stamped at load time when B._manifestLoaded was already true came from the right
  //URL by construction. Idempotent (the stamp), so late in-flight arrivals get swept too.
  function _isSuspectHeightTile(t){
    return !!t && !!t.data && !t._pristineSrc;
  }
  //Ids whose fetch was ALREADY IN FLIGHT when the index arrived. They carry the pre-manifest
  //URL, so they will land holding baked bytes however late they are — the manifest being
  //loaded by then says nothing about where those bytes came from.
  var _staleHeightFetches = null;
  var _repristineAgain = null;
  //⚠ A BAKE IS THE SAME RACE AS BOOT, AND IT LASTS LONGER. The bake overwrites tiles/height with
  //its output as it goes but saves the pristine INDEX last, so for its whole duration
  //hasPristineHeight cannot say that a tile has a pristine copy — and a tile that streams in
  //meanwhile is fetched from tiles/height, which by then already contains the edits, and then has
  //the journal and every carve grid applied on top of them. Every edit lands TWICE: a road cut
  //five metres deep renders ten metres deep, and its shoulder is still only two metres wide, so
  //the cut bank becomes a vertical wall. That is Dante's canyon, from a bake he did not touch.
  //
  //Tiles fetched in that window are left UNSTAMPED, exactly like the boot-race ones, and
  //save.js sweeps them with _repristineHeightTiles once the index is written. Not swept during
  //the bake: tiles/height-src is still being filled, so there is nothing correct to re-source
  //from yet.
  B._heightBakeInFlight = false;
  B._stampHeightTileSource = function(tile, id){
    //Called from the streamer hook: record whether the index was knowable at FETCH time.
    if(!tile || !B._manifestLoaded) return;
    if(B._heightBakeInFlight) return;
    if(_staleHeightFetches && _staleHeightFetches.has(id)){
      _staleHeightFetches['delete'](id);
      //Left unstamped on purpose → the sweep will re-source it. Debounced, because these
      //arrive in bursts and each one is a fetch.
      if(!_repristineAgain){
        _repristineAgain = setTimeout(function(){ _repristineAgain = null; _repristineHeightTiles(); }, 60);
      }
      return;
    }
    tile._pristineSrc = true;
  };

  function _repristineHeightTiles(){
    var d = B.director;
    if(!d || !d.heightCache || !d.heightCache.map) return Promise.resolve(0);
    var idx = _pristineIndex(), any = false;
    for(var k in idx){ if(idx.hasOwnProperty(k)){ any = true; break; } }
    //A project that has never been baked has no sidecars, so tiles/height IS the pristine
    //source and there is nothing to repair. That is the overwhelmingly common case — leave it
    //completely untouched rather than paying a sweep for it.
    if(!any) return Promise.resolve(0);

    //Drop anything still QUEUED: those items were built with the pre-manifest URL, and the
    //director re-enqueues whatever it still needs on the next tick — now routed correctly.
    //In-flight fetches cannot be recalled, so remember them instead and refuse to trust the
    //tiles they deliver.
    if(d.heightStreamer && _staleHeightFetches === null){
      _staleHeightFetches = new Set();
      if(d.heightStreamer.inFlight) d.heightStreamer.inFlight.forEach(function(id){ _staleHeightFetches.add(id); });
      if(d.heightStreamer.clear) d.heightStreamer.clear();
    }

    var suspect = [];
    d.heightCache.map.forEach(function(e, id){
      var t = e.tile;
      if(!_isSuspectHeightTile(t)) return;
      if(B.hasPristineHeight(t.lod, t.x, t.y) === null){
        t._pristineSrc = true;   //no bake touched it; the tile it already holds is pristine
        return;
      }
      suspect.push({id: id, tile: t});
    });
    if(!suspect.length) return Promise.resolve(0);

    var decode = ALand.runtime.streaming.decodeHeightmapPng, fixed = [], absent = 0;
    return Promise.all(suspect.map(function(s){
      var t = s.tile;
      //_urlForTile now routes to the sidecar. An index of 0 means there was nothing on disk
      //to preserve, so this 404s by design — see the rule below.
      return decode(d._urlForTile('height', t.lod, t.x, t.y)).then(function(res){
        if(res.texture && res.texture.dispose) res.texture.dispose();  //transient, never rendered
        if(!res.data || res.data.length !== t.data.length) return;
        t.data.set(res.data);
        //_compBase snapshotted the BAKED bytes as this tile's pre-edit state, which would
        //feed every later recompose the very data we are removing. Drop it and let
        //_onTilePreEdit re-record from the pristine bytes now in place.
        if(d._compBase) delete d._compBase[s.id];
        delete t._bakeSig;               //force _recomposeStaleBakeTiles to rebuild this tile
        t._pristineSrc = true;
        fixed.push(s.id);
      }, function(){
        //Unreachable pristine tile. Index 0 (nothing existed pre-bake) lands here by design;
        //so does a deleted sidecar. Either way we cannot reconstruct the pre-bake bytes, so
        //stamp it and move on rather than re-fetching every sweep — and say so, because this
        //tile will render its baked height with the journal on top.
        absent++;
        t._pristineSrc = true;
      });
    })).then(function(){
      if(fixed.length){
        //Journal and grid deltas get re-applied by the recompose sweep that follows in the
        //boot chain (and by the layers fold after that); here we only restore the base and
        //let the tile redraw.
        fixed.forEach(function(id){
          var e = d.heightCache.map.get ? d.heightCache.map.get(id) : null;
          var t = e && e.tile;
          ALand.runtime.streaming.tileTouched(t);
          if(t && d.worldAuthority) d.worldAuthority.invalidateTile(t.lod, t.x, t.y, 'bake');
        });
        console.info('[a-faraway-land editor] re-sourced ' + fixed.length + ' height tile(s) from ' +
                     'tiles/height-src — they had streamed from the baked pyramid before the ' +
                     'project file loaded');
      }
      if(absent){
        console.warn('[a-faraway-land editor] ' + absent + ' height tile(s) have no pristine copy to ' +
                     'restore; they will render their BAKED height with edits re-applied on ' +
                     'top. Re-bake to bring tiles/height-src back in step.');
      }
      return fixed.length;
    });
  }
  B._repristineHeightTiles = _repristineHeightTiles;

  //Apply the stream-in composition to a freshly-sourced PRISTINE tile: journal first, then
  //every visible grid delta, against a stub so nothing leaks into the live session. The one
  //place that recipe lives for the bake path.
  function _composeHeightTileFromPristine(tile, id){
    var d = B.director;
    var stub = { _heightJournal: d._heightJournal, heightSource: d.heightSource };
    d._applyHeightJournalToTile.call(stub, tile);
    var bakes = _visibleBakeEntries();
    for(var i = 0; i < bakes.length; i++){
      ALand.runtime.layers.LayerReplay.applyBakeAssetToTile(stub, tile, id, bakes[i].asset, bakes[i].opacity);
    }
    return tile;
  }

  B.composeCoherentHeightTile = function(lod, tx, ty){
    var d = B.director;
    if(!d || !d._ready) return Promise.resolve(null);
    var tileMath = ALand.core.tileMath;
    var id = tileMath.tileId(lod, tx, ty);
    var cached = d.heightCache.get(id);
    if(cached && cached.data) return Promise.resolve(cached);

    //PRISTINE SOURCE, most trustworthy first. The composition below is "pristine + journal +
    //grids", so feeding it anything already composited double-applies every delta — which is
    //exactly what a second Bake & Export used to do to every tile that wasn't resident at
    //the time (tiles/height holds the FIRST bake's output by then).
    //  • _compBase — this session's own pre-edit snapshot. Survives eviction, so it covers
    //    the common "edited while resident, evicted before the bake" case with no I/O.
    //  • tiles/height-src — the write-once copy save.js takes before it overwrites a tile.
    //  • tiles/height — untouched by any bake so far, so still pristine.
    var ts = d.heightSource ? d.heightSource.tileSize : 0;
    var snap = d._compBase && d._compBase[id];
    if(snap && ts && snap.length === ts * ts){
      return Promise.resolve(_composeHeightTileFromPristine(
        { data: snap.slice(), width: ts, height: ts, lod: lod, x: tx, y: ty }, id));
    }
    var url = (B.hasPristineHeight(lod, tx, ty) === true)
      ? B.projectUrl('tiles/height-src/' + lod + '/' + tx + '_' + ty + '.png')
      : d._urlForTile('height', lod, tx, ty);
    return ALand.runtime.streaming.decodeHeightmapPng(url)
      .then(function(res){
        //Transient decode: dispose the DataTexture the decoder makes (never rendered)
        //and do NOT insert into the render cache (no eviction churn, no side effects).
        if(res.texture && res.texture.dispose) res.texture.dispose();
        return _composeHeightTileFromPristine(
          { data: res.data, width: res.width, height: res.height, lod: lod, x: tx, y: ty }, id);
      }, function(){ return null; });
  };

  //Take the worker/sim output (applied height delta + analysis maps) and commit it: store the
  //delta asset, park the analysis maps, drop a new 'add' "Erosion bake" terrain layer carrying
  //a bake op, and schedule the fold. Returns the new layer id. Shared by the worker and the
  //synchronous fallback so both paths commit identically.
  //Park a frozen grid asset (bake/smooth delta, transform delta, coverage source) in the
  //store and hand back its id (the op carries the id; the asset holds the bytes).
  //asset = { delta: Float32Array, w, h, worldX, worldZ, originX?, originZ?, spanX?, spanZ? }
  //— origin/span default to the whole world in applyBakeAssetToTile (region-scoped grids
  //are the selection-transform case).
  B._storeGridAsset = function(asset, prefix){
    var id = (prefix || 'grid') + '-' + (++_bakeSeq) + '-' + Date.now();
    B._bakeAssets[id] = asset;
    return id;
  };

  //Whole-world height-delta convenience used by erosion bake AND smooth.
  function _storeBakeAsset(delta, n, size){
    return B._storeGridAsset({ delta: delta, w: n, h: n, worldX: size[0], worldZ: size[1] }, 'bake');
  }

  //Store a committed selection-transform's frozen delta (BrushEngine cmd.deltaAsset,
  //region-scoped) and hand back its id for the transform op's payload.deltaId.
  B._storeTransformDelta = function(da){
    if(!da || !da.delta) return null;
    var size = B.getWorldSize();
    if(size){ da.worldX = size[0]; da.worldZ = size[1]; }
    return B._storeGridAsset(da, 'xform');
  };

  //Schedule the folds a height-delta op triggers: terrain re-fold, object re-drop (ground
  //moved), and a texture re-fold IF any texture layer's mask reads height/slope. Shared.
  function _afterDeltaCommit(){
    _scheduleRecompute();
    _scheduleObjectRedrop();
    _scheduleSoundRedrop();
    _scheduleLightingRedrop();
    if(_textureDependsOnHeight()) _scheduleTextureRecompute();
    if(B._invalidateRouteSolves) B._invalidateRouteSolves();   //ground moved → routes re-solve on next use
    if(B.onChange) B.onChange();
  }
  B._afterDeltaCommit = _afterDeltaCommit;   //the World workspace's push files bake ops too

  function _commitBake(delta, maps, n, size, vScale, params){
    var d = B.director;
    var bakeId = _storeBakeAsset(delta, n, size);
    d._analysisMaps = {
      flow: maps.flow, sediment: maps.sediment, deposition: maps.deposition, talus: maps.talus,
      drainage: maps.drainage || null,   //valley-pass river skeleton (water system seed)
      w: n, h: n, worldX: size[0], worldZ: size[1], vScale: vScale, seed: (params.seed != null ? params.seed : null)
    };
    var layerId = B.layers.addContentLayerWithOp('Erosion bake', function(lid){
      return L.Operation({
        layerId: lid, kind: 'bake', toolId: 'erode', params: params,
        payload: { bakeId: bakeId, resolution: n, worldX: size[0], worldZ: size[1] }
      });
    });
    _afterDeltaCommit();
    return layerId;
  }

  //--- Terrain import (File → Import Heightmap…) --------------------------------
  //Each imported file becomes its own terrain layer carrying ONE region-scoped grid op — the
  //route carve's machinery, so save/load, the replay worker, stream-in coherence and the dist
  //bake all handle it without knowing imports exist. Two decisions live here:
  //
  //  • A grid op is a DELTA over pristine (replay = base + delta), but a heightmap is ABSOLUTE.
  //    So the stored grid is `imported − pristine`, sampled at the grid's own cell centres:
  //    replayed, the layer's isolated result is the imported surface.
  //  • The layer blends 'replace' and is inserted at the BOTTOM of the Terrain group. Replace
  //    makes the import the ground inside its footprint (coverage is exactly the footprint);
  //    the bottom keeps every sculpt/carve layer above it folding over the new ground instead
  //    of being buried under it — on top, it would replace the route carves.
  //⚠ Stream-in composes grids ADDITIVELY until the next fold (_composeHeightTileFromPristine's
  //documented approximation for non-add blends). Over a pristine base with nothing beneath the
  //import — the case this exists for — additive and replace are the same number.
  var _hmWorker = null, _hmSeq = 0, _hmPend = {};
  function _hmDecode(name, buf){
    var HD = ALand.core.heightmapDecode;
    if(_hmWorker === null){
      try {
        _hmWorker = new Worker('/editor/src/heightmap-decode-worker.js');
        _hmWorker.onmessage = function(e){
          var m = e.data, p = _hmPend[m.id]; if(!p) return;
          delete _hmPend[m.id];
          if(m.ok) p.resolve(m); else p.reject(new Error(m.error));
        };
        _hmWorker.onerror = function(){
          //A worker that can't even load: fail everything in flight over to the main thread.
          var pend = _hmPend; _hmPend = {}; _hmWorker = false;
          for(var k in pend) if(pend.hasOwnProperty(k)) pend[k].fallback();
        };
      } catch(e){ _hmWorker = false; }
    }
    if(!_hmWorker) return new Promise(function(res){ res(HD.decode(new Uint8Array(buf), name)); });
    return new Promise(function(resolve, reject){
      var id = ++_hmSeq, keep = buf.slice(0);        //the worker takes `buf`; keep a copy for fallback
      _hmPend[id] = { resolve: resolve, reject: reject, fallback: function(){
        try { resolve(HD.decode(new Uint8Array(keep), name)); } catch(err){ reject(err); }
      } };
      _hmWorker.postMessage({ id: id, name: name, bytes: buf }, [buf]);
    });
  }

  //Greyscale thumbnail, stretched over the tile's own min..max so a flat-ish tile still reads.
  function _hmPreview(r){
    var S = 96, c = document.createElement('canvas'); c.width = c.height = S;
    var g = c.getContext('2d'), img = g.createImageData(S, S), span = (r.hi - r.lo) || 1;
    for(var y = 0; y < S; y++){
      var sy = Math.min(r.h - 1, Math.floor((y + 0.5) * r.h / S));
      for(var x = 0; x < S; x++){
        var sx = Math.min(r.w - 1, Math.floor((x + 0.5) * r.w / S));
        var v = Math.round((r.data[sy * r.w + sx] - r.lo) / span * 255), o = (y * S + x) * 4;
        img.data[o] = img.data[o + 1] = img.data[o + 2] = v; img.data[o + 3] = 255;
      }
    }
    g.putImageData(img, 0, 0);
    return c.toDataURL('image/png');
  }

  //Area-average a w×h grid down to gw×gh (only ever used to shrink).
  function _hmBoxDown(src, w, h, gw, gh){
    var out = new Float32Array(gw * gh);
    for(var j = 0; j < gh; j++){
      var y0 = Math.floor(j * h / gh), y1 = Math.max(y0 + 1, Math.floor((j + 1) * h / gh));
      for(var i = 0; i < gw; i++){
        var x0 = Math.floor(i * w / gw), x1 = Math.max(x0 + 1, Math.floor((i + 1) * w / gw)), s = 0;
        for(var y = y0; y < y1; y++) for(var x = x0; x < x1; x++) s += src[y * w + x];
        out[j * gw + i] = s / ((x1 - x0) * (y1 - y0));
      }
    }
    return out;
  }

  //Pristine LOD-0 height (normalized) at the CELL CENTRES of a gw×gh grid spanning the region —
  //(i+0.5)/gw of the span, the same lattice applyBakeAssetToTile reads the grid on. Walks only
  //the lod-0 tiles the region touches, transiently (never parked: see _ground0Fetch).
  //Resolves { base, missing } — `missing` counts tiles with no pristine bytes (base 0 there).
  function _hmSamplePristine(ox, oz, sx, sz, gw, gh){
    var d = B.director, size = B.getWorldSize();
    var T = d.heightSource.tileSize, wpp = T / (T - 1);
    var ntx = Math.ceil(size[0] / T), ntz = Math.ceil(size[1] / T);
    var colT = new Int32Array(gw), colF = new Float32Array(gw), rowT = new Int32Array(gh), rowF = new Float32Array(gh);
    function axis(o, s, n, worldN, nt, tIdx, tF){
      for(var i = 0; i < n; i++){
        var w = o + (i + 0.5) * s / n;
        if(w < 0) w = 0; else if(w > worldN) w = worldN;
        var t = Math.min(nt - 1, Math.floor(w / T));
        tIdx[i] = t; tF[i] = (w - t * T) / wpp;
      }
    }
    axis(ox, sx, gw, size[0], ntx, colT, colF);
    axis(oz, sz, gh, size[1], ntz, rowT, rowF);
    var base = new Float32Array(gw * gh), missing = 0, jobs = [];
    for(var ty = rowT[0]; ty <= rowT[gh - 1]; ty++) for(var tx = colT[0]; tx <= colT[gw - 1]; tx++) jobs.push([tx, ty]);
    function run(job){
      var tx = job[0], ty = job[1];
      return _ground0Fetch(tx, ty, false).then(function(rec){
        if(!rec){ missing++; return; }
        var W = rec.width, H = rec.height, data = rec.data;
        for(var j = 0; j < gh; j++){
          if(rowT[j] !== ty) continue;
          var fy = Math.min(H - 1, rowF[j]), y0 = Math.floor(fy), y1 = Math.min(H - 1, y0 + 1), ty_ = fy - y0;
          for(var i = 0; i < gw; i++){
            if(colT[i] !== tx) continue;
            var fx = Math.min(W - 1, colF[i]), x0 = Math.floor(fx), x1 = Math.min(W - 1, x0 + 1), tx_ = fx - x0;
            base[j * gw + i] =
              (data[y0 * W + x0] * (1 - tx_) + data[y0 * W + x1] * tx_) * (1 - ty_) +
              (data[y1 * W + x0] * (1 - tx_) + data[y1 * W + x1] * tx_) * ty_;
          }
        }
      });
    }
    //Four decodes in flight: enough to hide fetch latency without a 256-tile burst.
    var next = 0;
    function lane(){ return next < jobs.length ? run(jobs[next++]).then(lane) : Promise.resolve(); }
    return Promise.all([lane(), lane(), lane(), lane()]).then(function(){ return { base: base, missing: missing }; });
  }

  //A new 'replace' terrain layer at the BOTTOM of the Terrain group (see the header above).
  //Successive calls with the same `at` stack upward: each lands above the one before.
  function _hmBottomOfTerrain(){
    var stack = B.layers._stack, ls = stack.layers, rootId = null, i;
    for(i = 0; i < ls.length; i++){
      if(ls[i].kind === 'group' && ls[i].root && ls[i].chunk === 'terrain'){ rootId = ls[i].id; break; }
    }
    function under(l){
      for(var p = l.parentId, guard = 0; p && guard < 64; guard++){
        if(p === rootId) return true;
        var pl = stack.find(p); p = pl ? pl.parentId : null;
      }
      return false;
    }
    var at = rootId ? stack.indexOf(rootId) + 1 : ls.length;
    while(rootId && at < ls.length && under(ls[at])) at++;
    //…but above the default stack's 'Base Heightmap' (isBase), which stays the floor.
    while(at > 0 && ls[at - 1].isBase && ls[at - 1].parentId === rootId) at--;
    return { rootId: rootId, at: at };
  }

  B.terrainImport = {
    ACCEPT: ALand.core.heightmapDecode ? ALand.core.heightmapDecode.ACCEPT : '',
    //Decode one File → an import item: the grid, its footprint in metres (1 px = 1 m, 2^n+1
    //edges span 2^n, shrunk uniformly to fit a world it would overflow) and a thumbnail.
    decodeFile: function(file){
      var HD = ALand.core.heightmapDecode;
      return file.arrayBuffer().then(function(buf){ return _hmDecode(file.name, buf); }).then(function(r){
        var lo = Infinity, hi = -Infinity;
        for(var i = 0; i < r.data.length; i++){ var v = r.data[i]; if(v < lo) lo = v; if(v > hi) hi = v; }
        var size = B.getWorldSize() || [4096, 4096];
        var fx = HD.edgeMetres(r.w), fz = HD.edgeMetres(r.h);
        var s = Math.min(1, size[0] / fx, size[1] / fz);
        var item = { name: file.name.replace(/\.[^.]+$/, ''), file: file.name,
                     w: r.w, h: r.h, data: r.data, metres: !!r.metres, format: r.format, bits: r.bits,
                     lo: lo, hi: hi, sizeX: fx * s, sizeZ: fz * s, scale: s };
        item.preview = _hmPreview(item);
        return item;
      });
    },

    //File the imports. `tiles` is BOTTOM→TOP (the canvas z-order): [{ item, x, z }] with x/z
    //the footprint's top-left in world metres (+X right, +Z down the canvas). Normalized items
    //map 0..1 through opts.blackM..opts.whiteM; metres items are used as-is. One undo group.
    //Resolves the new layer ids (bottom→top).
    commit: function(tiles, opts){
      var d = B.director, size = B.getWorldSize();
      if(!d || !d._ready || !size || !B.layers || !B.layers._stack) return Promise.reject(new Error('terrain is not loaded yet'));
      if(!tiles || !tiles.length) return Promise.resolve([]);
      opts = opts || {};
      var enc = ALand.core.heightEncoding(d.mapJson), span = (enc[1] - enc[0]) || 1;
      var black = +opts.blackM || 0, white = (opts.whiteM != null) ? +opts.whiteM : 500;
      var built = [], clipped = 0, missing = 0;
      var chain = Promise.resolve();
      tiles.forEach(function(t){
        chain = chain.then(function(){
          var it = t.item, gw = it.w, gh = it.h, src = it.data;
          if(it.scale < 1){
            gw = Math.max(2, Math.round(it.w * it.scale)); gh = Math.max(2, Math.round(it.h * it.scale));
            src = _hmBoxDown(it.data, it.w, it.h, gw, gh);
          }
          return _hmSamplePristine(t.x, t.z, it.sizeX, it.sizeZ, gw, gh).then(function(res){
            missing += res.missing;
            var delta = new Float32Array(gw * gh), base = res.base;
            for(var i = 0; i < delta.length; i++){
              var m = it.metres ? src[i] : black + src[i] * (white - black);
              var hn = (m - enc[0]) / span;
              if(hn < 0){ hn = 0; clipped++; } else if(hn > 1){ hn = 1; clipped++; }
              delta[i] = hn - base[i];
            }
            built.push({ item: it, x: t.x, z: t.z, gw: gw, gh: gh, delta: delta });
          });
        });
      });
      return chain.then(function(){
        //All assets built before ANY layer is filed: a failure above files nothing.
        //ONE undo group, and its PRIMARY is the TOP import — the layer left active. A group
        //unwinds from its primary's end (_popGroup matches `group`, which the primary doesn't
        //carry), and Ctrl+Z right after an import starts from the active layer.
        var pos = _hmBottomOfTerrain(), ids = [];
        var primaryAction = L.nextActionNumber();
        built.forEach(function(b, bi){
          var region = { originX: b.x, originZ: b.z, spanX: b.item.sizeX, spanZ: b.item.sizeZ };
          var bakeId = B._storeGridAsset({ delta: b.delta, w: b.gw, h: b.gh, worldX: size[0], worldZ: size[1],
                                           originX: region.originX, originZ: region.originZ,
                                           spanX: region.spanX, spanZ: region.spanZ }, 'import');
          var l = L.Layer({ kind: 'terrain', name: b.item.name, parentId: pos.rootId, blend: 'replace' });
          B.layers._stack.layers.splice(pos.at, 0, l);
          var top = bi === built.length - 1;
          var op = L.Operation({
            layerId: l.id, kind: 'bake', toolId: 'import',
            action: top ? primaryAction : undefined,
            group: top ? null : primaryAction,
            params: { file: b.item.file, format: b.item.format, bits: b.item.bits, metres: b.item.metres,
                      blackM: b.item.metres ? null : black, whiteM: b.item.metres ? null : white },
            payload: { bakeId: bakeId, resolution: b.gw, worldX: size[0], worldZ: size[1], region: region }
          });
          l.opLog.append(op);
          if(B.layers.onOpFiled) B.layers.onOpFiled(l, op);
          ids.push(l.id);
        });
        if(ids.length) B.layers._activeId = ids[ids.length - 1];
        if(B.layers._bump) B.layers._bump();
        if(clipped) console.warn('[a-faraway-land] terrain import: ' + clipped + ' sample(s) fell outside the world\'s height encoding [' +
                                 enc[0] + ', ' + enc[1] + '] m and were clamped');
        if(missing) console.warn('[a-faraway-land] terrain import: ' + missing + ' lod-0 tile(s) had no pristine height; treated as 0');
        _afterDeltaCommit();
        return ids;
      });
    }
  };

  //--- Terrain export (File → Export Heightmap…) --------------------------------
  //The composited LOD-0 terrain — every layer, exactly what the renderer shows at LOD 0 — read
  //through sampleHeightGridUniform (the bake-input path, so it never reads a coarse tile and
  //never depends on where the camera has been), then written by core/heightmapEncode at
  //1 px = 1 m. Every output decodes back through File → Import Heightmap… onto the same footprint.
  var _hxMaxN = 8192;                   //256 MB of Float32 — past this the sampler is the problem
  B.terrainExport = {
    FORMATS: ALand.core.heightmapEncode ? ALand.core.heightmapEncode.FORMATS : {},

    //Sample the whole world once. Resolves { grid: Float32Array n×n METRES (cell centres,
    //row 0 = −Z), n, lo, hi } | null when the terrain isn't ready.
    sample: function(onProgress){
      var d = B.director, size = B.getWorldSize();
      if(!d || !size) return Promise.resolve(null);
      var n = Math.min(_hxMaxN, Math.max(8, Math.round(Math.max(size[0], size[1]))));
      var enc = ALand.core.heightEncoding(d.mapJson), span = enc[1] - enc[0];
      return B.sampleHeightGridUniform(n, onProgress || null).then(function(g){
        if(!g) return null;
        var lo = Infinity, hi = -Infinity;
        for(var i = 0; i < g.length; i++){ var m = g[i] = enc[0] + g[i] * span; if(m < lo) lo = m; if(m > hi) hi = m; }
        return { grid: g, n: n, lo: lo, hi: hi, enc: enc };
      });
    },

    //The pixel sizes on offer for a format: [{ id, label, w, h, vertex }]. 'native' is one cell
    //per metre (centres); 'vertex' is the 2^n+1 lattice Unity's terrain wants (square pow-2
    //worlds only); SL/OpenSim regions must be whole multiples of 256.
    sizes: function(format){
      var size = B.getWorldSize() || [4096, 4096], wx = Math.round(size[0]), wz = Math.round(size[1]);
      var k = Math.min(1, _hxMaxN / Math.max(wx, wz)), nx = Math.round(wx * k), nz = Math.round(wz * k);
      if(format === 'sl-raw'){
        var sx = Math.max(256, Math.round(nx / 256) * 256), sz = Math.max(256, Math.round(nz / 256) * 256);
        return [{ id: 'native', label: sx + ' × ' + sz, w: sx, h: sz }];
      }
      var out = [{ id: 'native', label: nx + ' × ' + nz + ' · 1 px = ' + (k < 1 ? (1 / k).toFixed(2) + ' m' : '1 m'), w: nx, h: nz }];
      if(wx === wz && k === 1 && (wx & (wx - 1)) === 0) out.push({ id: 'vertex', label: (wx + 1) + ' × ' + (wz + 1) + ' · Unity', w: wx + 1, h: wz + 1, vertex: true });
      for(var f = 2; f <= 4; f *= 2) if(nx / f >= 128) out.push({ id: 'half' + f, label: Math.round(nx / f) + ' × ' + Math.round(nz / f), w: Math.round(nx / f), h: Math.round(nz / f) });
      return out;
    },

    //Encode a sample. opts: { format, size (a sizes() id), range: 'fit' | 'encoding' }.
    //Resolves { bytes, filename, w, h, blackM, whiteM } (black/white null for metres formats).
    build: function(s, opts){
      var HE = ALand.core.heightmapEncode, F = HE.FORMATS[opts.format];
      if(!F) return Promise.reject(new Error('unknown format ' + opts.format));
      var sz = B.terrainExport.sizes(opts.format).filter(function(z){ return z.id === opts.size; })[0] ||
               B.terrainExport.sizes(opts.format)[0];
      return new Promise(function(res){ setTimeout(res, 0); }).then(function(){   //let the "Writing…" paint
        var grid = _hxResample(s.grid, s.n, sz.w, sz.h, !!sz.vertex);
        var black = null, white = null;
        if(!F.metres){
          if(opts.range === 'encoding'){ black = s.enc[0]; white = s.enc[1]; }
          else { black = Math.floor(s.lo); white = Math.ceil(s.hi); if(white <= black) white = black + 1; }
        }
        var sea = B._seaLevelM ? B._seaLevelM() : null;
        var bytes = HE.encode(opts.format, grid, sz.w, sz.h, { blackM: black, whiteM: white, waterM: sea != null ? sea : 20 });
        var name = String((B._manifest && B._manifest.name) || B.projectId || 'terrain').replace(/[^\w\-]+/g, '_');
        var filename = name + '-heightmap' + (F.metres ? '' : '_' + black + '_' + white + 'm') + '.' + F.ext;
        return { bytes: bytes, filename: filename, w: sz.w, h: sz.h, blackM: black, whiteM: white };
      });
    },

    download: function(r){
      var url = URL.createObjectURL(new Blob([r.bytes], { type: 'application/octet-stream' }));
      var a = document.createElement('a'); a.href = url; a.download = r.filename;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function(){ URL.revokeObjectURL(url); }, 10000);
    }
  };

  //n×n cell-centred source → gw×gh. Cell lattice samples at (i+0.5)/gw of the world, vertex
  //lattice at i/(gw−1) (edges ON the world border). Shrinking ≥1.5× box-averages (no aliasing);
  //otherwise clamped bilinear.
  function _hxResample(src, n, gw, gh, vertex){
    if(!vertex && gw === n && gh === n) return src;
    if(!vertex && gw * 1.5 <= n && gh * 1.5 <= n) return _hmBoxDown(src, n, n, gw, gh);
    var out = new Float32Array(gw * gh);
    function at(i, g){ var u = vertex ? i / (g - 1) : (i + 0.5) / g, f = u * n - 0.5; return f < 0 ? 0 : f > n - 1 ? n - 1 : f; }
    for(var j = 0; j < gh; j++){
      var fy = at(j, gh), y0 = fy | 0, y1 = Math.min(n - 1, y0 + 1), ty = fy - y0;
      for(var i = 0; i < gw; i++){
        var fx = at(i, gw), x0 = fx | 0, x1 = Math.min(n - 1, x0 + 1), tx = fx - x0;
        out[j * gw + i] = (src[y0 * n + x0] * (1 - tx) + src[y0 * n + x1] * tx) * (1 - ty) +
                          (src[y1 * n + x0] * (1 - tx) + src[y1 * n + x1] * tx) * ty;
      }
    }
    return out;
  }

  //Run a whole-field erosion bake against the LIVE composited terrain and drop the result in
  //as a new 'add' terrain layer (non-destructive + undoable via the op log). Runs the sim in a
  //Web Worker so native-res bakes don't freeze the editor and progress is real; falls back to a
  //(blocking) main-thread run only where Workers are unavailable.
  //  params    — ErosionBake params + optional { resolution } (grid size; default = native LOD-0).
  //  applyMask  — optional 0..1 grid (resolution²) scoping WHERE the erosion lands (region/folder/
  //               selection); flow is still routed over the full surface. null = whole map.
  //  onProgress — fn(fraction0to1, phase) for the UI's progress bar.
  //Returns a Promise<layerId|null> (null = terrain not ready / no height sampled).
  B.generateErosionBake = function(params, applyMask, onProgress){
    //One bake at a time: a bake COMMITS A LAYER on completion, so re-entry (a double-click
    //racing the modal's busy state) would commit two identical layers. Unlike insolation's
    //terminate-and-restart (idempotent field), just hand back the in-flight promise.
    if(B._erosionBakePromise){
      console.warn('[a-faraway-land editor] erosion bake already running — ignoring re-entry');
      return B._erosionBakePromise;
    }
    var d = B.director;
    if(!d || !B._heightReady || !B._heightReady()) return Promise.resolve(null);
    var size = B.getWorldSize(); if(!size) return Promise.resolve(null);
    params = params || {};
    var n = (params.resolution | 0) || B.nativeBakeResolution();
    var vr = ALand.core.heightEncoding(d.mapJson);
    var vScale = (vr[1] - vr[0]) || 1;
    var geom = { spacingWorld: size[0] / n, vScale: vScale };

    //Sampling (uniform LOD-0 assembly, may fetch tiles) owns the first 15% of the
    //progress bar; the sim's own 0..1 is remapped into the remaining 85%.
    var simProgress = onProgress ? function(frac, phase){ onProgress(0.15 + 0.85 * frac, phase); } : null;
    var p = B.sampleHeightGridUniform(n, onProgress ? function(frac){ onProgress(frac * 0.15, 'sampling'); } : null)
      .then(function(grid){
        if(!grid){ console.warn('[a-faraway-land editor] erosion bake: no height sampled (terrain not streamed?)'); return null; }
        return _runSim(grid);
      });
    //Release the guard on every terminal path (done, error, worker failure, inline).
    p = p.then(function(r){ B._erosionBakePromise = null; return r; },
               function(e){ B._erosionBakePromise = null; throw e; });
    B._erosionBakePromise = p;
    return p;

    //Worker path — preferred. Transfer the sampled grid in (we don't reuse it; the worker
    //computes the applied delta against it), stream progress, commit on done.
    function _runSim(grid){
      if(typeof Worker === 'undefined') return _runInline(grid);
      return new Promise(function(resolve){
        var worker;
        try { worker = new Worker('/editor/src/erosion-worker.js'); }
        catch(err){ console.warn('[a-faraway-land editor] erosion worker spawn failed, running inline:', err); resolve(_runInline(grid)); return; }
        worker.onmessage = function(ev){
          var m = ev.data || {};
          if(m.type === 'progress'){ if(simProgress) simProgress(m.frac, m.phase); return; }
          if(m.type === 'error'){ console.error('[a-faraway-land editor] erosion bake failed:', m.message); worker.terminate(); resolve(null); return; }
          if(m.type === 'done'){
            worker.terminate();
            resolve(_commitBake(m.delta, m.maps, m.w, size, vScale, params));
          }
        };
        worker.onerror = function(err){ console.error('[a-faraway-land editor] erosion worker error:', err.message); worker.terminate(); resolve(null); };
        worker.postMessage({ cmd: 'bake', grid: grid, w: n, h: n, geom: geom, params: params, applyMask: applyMask || null },
                           applyMask ? [grid.buffer, applyMask.buffer] : [grid.buffer]);
      });
    }

    //Synchronous fallback (no Worker support): blocks the main thread for the bake.
    function _runInline(grid){
      var Bake = ALand.runtime.terrain && ALand.runtime.terrain.ErosionBake;
      if(!Bake){ console.warn('[a-faraway-land editor] ErosionBake not loaded'); return null; }
      var res = Bake.run({ grid: grid, w: n, h: n, geom: geom, params: params, applyMask: applyMask || null, onProgress: simProgress });
      var delta = new Float32Array(n * n);
      for(var i = 0; i < n * n; i++) delta[i] = res.grid[i] - grid[i];
      return _commitBake(delta, res.maps, n, size, vScale, params);
    }
  };

  //--- insolation bake (Terrain ▸ Generate) — PHASE 1 SKELETON --------------------
  //Last-used solar inputs for the bake UI (Phase 3 surfaces these in a modal). The world
  //has no location yet, so we default to a temperate northern site and the current year.
  B._insolationParams = B._insolationParams || { lat: 45, lon: 0, year: (new Date()).getUTCFullYear(), stepMinutes: 30 };

  //Sample the Sun's track over a window via the off-thread WASM engine. PHASE 1: this only
  //returns the (altitude, azimuth) track — it proves the vendored A-Starry-Sky engine loads
  //and runs IN-BROWSER and is the inner loop the real bake will accumulate over. PHASE 2/3
  //grow this into generateInsolationBake proper (horizon map + annual integration + DFT fit,
  //committed as a baked insolation mask the LayerMask 'insolation' type samples).
  //  params — { lat, lon, year, stepMinutes, startISO?, endISO? }; window defaults to the
  //           whole `year`. Returns Promise<{track:Float32Array[alt,az,...], count}|null>.
  B.sampleSunTrack = function(params, onProgress){
    params = Object.assign({}, B._insolationParams, params || {});
    B._insolationParams = { lat: params.lat, lon: params.lon, year: params.year, stepMinutes: params.stepMinutes };
    var startISO = params.startISO || (params.year + '-01-01T00:00:00Z');
    var endISO   = params.endISO   || (params.year + '-12-31T23:59:59Z');
    if(typeof Worker === 'undefined'){
      console.warn('[a-faraway-land editor] insolation: Web Workers unavailable'); return Promise.resolve(null);
    }
    return new Promise(function(resolve){
      var worker;
      try { worker = new Worker('/editor/src/insolation-worker.js'); }
      catch(err){ console.warn('[a-faraway-land editor] insolation worker spawn failed:', err); resolve(null); return; }
      worker.onmessage = function(ev){
        var m = ev.data || {};
        if(m.type === 'progress'){ if(onProgress) onProgress(m.frac, m.phase); return; }
        if(m.type === 'error'){ console.error('[a-faraway-land editor] insolation worker:', m.message); worker.terminate(); resolve(null); return; }
        if(m.type === 'done'){
          console.log('[a-faraway-land editor] sun track:', m.count, 'samples; first sun alt=' + m.firstAltDeg + '° az=' + m.firstAzDeg + '°');
          worker.terminate();
          resolve({ track: m.track, count: m.count });
        }
      };
      worker.onerror = function(err){ console.error('[a-faraway-land editor] insolation worker error:', err.message); worker.terminate(); resolve(null); };
      worker.postMessage({ cmd: 'sun-track', lat: params.lat, lon: params.lon,
                           startISO: startISO, endISO: endISO, stepMinutes: params.stepMinutes, progressEvery: 256 });
    });
  };

  //Single-state shadow-cast insolation bake. Samples the LIVE composited terrain, runs the
  //horizon + accumulation off-thread, and PARKS the resulting 0..1 field on the director as
  //`_insolationField` (same pattern as erosion's `_analysisMaps`) so downstream consumers can
  //read it. Authoring-time DRIVER only — it ships NOTHING new to the runtime reader; the next
  //sub-phase routes it into the `insolation` LayerMask (instantaneous → real cast shadows) and
  //it'll feed the AO / GI bakes. Returns Promise<{w,h,min,max,mean}|null>.
  //  params — { lat, lon, year, stepMinutes, startISO?, endISO?, resolution?, atmosphere?, azimuths? };
  //           window defaults to the summer-solstice day at the given lat (a sensible single state).
  //Read the modal's Saved settings (the .aland manifest) mapped into generateInsolationField's
  //input shape, so a bare Bake (panel button, even right after an editor reload) uses what was
  //Saved — for THIS project. They were a global localStorage key and leaked between worlds.
  function _savedInsolationDefaults(){
    var s = B.projectSettings('insolation');
    if(!s || !Object.keys(s).length) return null;
    var out = { lat: s.lat, lon: s.lon, spreadDays: s.spread, maxDays: s.maxDays,
                resolution: s.res, azimuths: s.azimuths, stepMinutes: s.step };
    if(s.doy != null){
      var yr = (new Date()).getUTCFullYear();
      var dd = new Date(Date.UTC(yr, 0, 1) + (s.doy - 1) * 86400000);
      var p = function(x){ x = '' + x; return x.length < 2 ? '0' + x : x; };
      out.date = dd.getUTCFullYear() + '-' + p(dd.getUTCMonth() + 1) + '-' + p(dd.getUTCDate());
    }
    return out;
  }

  B.generateInsolationField = function(params, onProgress){
    var d = B.director;
    if(!d || !B._heightReady || !B._heightReady()) return Promise.resolve(null);
    var size = B.getWorldSize(); if(!size) return Promise.resolve(null);
    //Priority: explicit params > Saved defaults (localStorage) > last-used (_insolationParams).
    params = Object.assign({}, B._insolationParams, _savedInsolationDefaults() || {}, params || {});
    B._insolationParams = { lat: params.lat, lon: params.lon, year: params.year, stepMinutes: params.stepMinutes };
    if(typeof Worker === 'undefined'){ console.warn('[a-faraway-land editor] insolation: Web Workers unavailable'); return Promise.resolve(null); }

    //Insolation/horizon fields are spatially smooth, so a reduced resolution is plenty and
    //keeps the horizon ray-march affordable (capped well under the native erosion res).
    var n = (params.resolution | 0) || Math.min(1024, B.nativeBakeResolution());
    var vr = ALand.core.heightEncoding(d.mapJson);
    var vScale = (vr[1] - vr[0]) || 1;
    var geom = { spacingWorld: size[0] / n, vScale: vScale };

    //Centre DAY of the Gaussian season window (default = the hemisphere's summer solstice).
    //spreadDays = σ: the field averages ±2σ days around the centre, Gaussian-weighted, so it
    //reads as "expected minutes of sun for a day around this date" rather than one exact day.
    var solDate = (params.lat >= 0 ? '-06-21' : '-12-21');
    var centerISO = params.centerISO || params.date || (params.year + solDate);
    var spreadDays = (params.spreadDays != null) ? params.spreadDays : 5;
    var stepMinutes = params.stepMinutes || 30;
    var maxDays = (params.maxDays | 0) || 31;        //day-sample budget for wide windows.
    var seed = (params.seed | 0) || 1337;            //jitter seed (deterministic bakes).

    //Remember the exact recipe so a one-click Rebake (and the auto-refresh before a full
    //bake) reproduces THIS field against the current terrain.
    B._lastInsolationParams = { lat: params.lat, lon: params.lon, year: params.year, stepMinutes: stepMinutes,
                                resolution: n, azimuths: params.azimuths || null, maxDays: maxDays, seed: seed,
                                centerISO: centerISO, spreadDays: spreadDays, metric: params.metric || 'minutes' };

    //Uniform LOD-0 input (see sampleHeightGridUniform): the old sampleHeightGrid read the
    //mixed-LOD render LRU, so a bake while zoomed out ray-marched horizons over stair-step
    //plateaus. Sampling owns the first 10% of progress; the worker's 0..1 fills the rest.
    return B.sampleHeightGridUniform(n, onProgress ? function(frac){ onProgress(frac * 0.1, 'sampling'); } : null)
      .then(function(grid){
        if(!grid){ console.warn('[a-faraway-land editor] insolation: no height sampled (terrain not streamed?)'); return null; }
        return _runBake(grid);
      });

    function _runBake(grid){
      return new Promise(function(resolve){
      //Guard overlapping bakes: a still-running worker (rapid Rebake clicks, or the pre-export
      //auto-refresh racing a manual bake) would run CONCURRENTLY and thrash CPU/GPU — exactly the
      //"gets slower the more I bake" symptom. Kill any in-flight bake before starting this one.
      if(B._insolationWorker){ try { B._insolationWorker.terminate(); } catch(e){} B._insolationWorker = null; }
      var worker;
      try { worker = new Worker('/editor/src/insolation-worker.js'); }
      catch(err){ console.warn('[a-faraway-land editor] insolation worker spawn failed:', err); resolve(null); return; }
      B._insolationWorker = worker;
      worker.onmessage = function(ev){
        var m = ev.data || {};
        if(m.type === 'progress'){ if(onProgress) onProgress(0.1 + 0.9 * m.frac, m.phase); return; }
        if(m.type === 'error'){ console.error('[a-faraway-land editor] insolation bake:', m.message); worker.terminate(); B._insolationWorker = null; resolve(null); return; }
        if(m.type === 'done' && m.cmd === 'bake'){
          worker.terminate(); B._insolationWorker = null;
          //Park the raw field (CPU consumers) and build an R8 GPU texture (the splat fold
          //samples it). 8-bit is ample for a 0..1 mask and stays linear-filterable; the
          //Float32 stays on _insolationField for any CPU/headless path.
          var fld = m.insolation, u8 = new Uint8Array(m.w * m.h);
          for(var pi = 0; pi < u8.length; pi++){ var vv = (fld[pi] * 255 + 0.5) | 0; u8[pi] = vv < 0 ? 0 : (vv > 255 ? 255 : vv); }
          var tex = new THREE.DataTexture(u8, m.w, m.h, THREE.RedFormat, THREE.UnsignedByteType);
          tex.minFilter = THREE.LinearFilter; tex.magFilter = THREE.LinearFilter;
          tex.wrapS = THREE.ClampToEdgeWrapping; tex.wrapT = THREE.ClampToEdgeWrapping;
          tex.generateMipmaps = false; tex.colorSpace = THREE.NoColorSpace; tex.needsUpdate = true;
          if(d._insolationTex && d._insolationTex.dispose) d._insolationTex.dispose();
          d._insolationField = { data: fld, w: m.w, h: m.h, worldX: size[0], worldZ: size[1],
                                 lat: params.lat, lon: params.lon, centerISO: centerISO, spreadDays: spreadDays,
                                 refMinutes: m.refMinutes || 0, metric: m.metric || 'minutes' };
          d._insolationTex = tex;
          //Persist the recipe that made this field, so Compile Land after a reload re-bakes
          //THIS sun rather than whatever is in memory (see refreshInsolationForBake).
          if(B.setBakeSetting) B.setBakeSetting('insolation', B._lastInsolationParams);
          //refMinutes = window's expected daylight length, so field·refMinutes = real minutes.
          var maxMin = (m.refMinutes || 0) * m.max, meanMin = (m.refMinutes || 0) * m.mean;
          console.log('[a-faraway-land editor] insolation ' + m.w + '×' + m.h + ' · ' + m.days + ' days · ' + m.sunSamples +
                      ' samples · refMinutes=' + Math.round(m.refMinutes || 0) +
                      ' → sun minutes/day max=' + Math.round(maxMin) + ' mean=' + Math.round(meanMin));
          //Re-fold the splat so any `insolation` mask now samples the baked field (GPU path).
          _scheduleTextureRecompute();
          if(B.onChange) B.onChange();
          resolve({ w: m.w, h: m.h, min: m.min, max: m.max, mean: m.mean, refMinutes: m.refMinutes || 0 });
        }
      };
      worker.onerror = function(err){ console.error('[a-faraway-land editor] insolation worker error:', err.message); worker.terminate(); B._insolationWorker = null; resolve(null); };
      worker.postMessage({ cmd: 'bake', grid: grid, w: n, h: n, geom: geom,
                           lat: params.lat, lon: params.lon, centerISO: centerISO, spreadDays: spreadDays,
                           stepMinutes: stepMinutes, maxDays: maxDays, seed: seed,
                           params: { metric: params.metric || 'minutes' },
                           horizonParams: params.azimuths ? { azimuths: params.azimuths } : null },
                          [grid.buffer]);
      });
    }
  };

  //--- sun shadows: the horizon map ---------------------------------------------
  //Bakes the terrain's own sun shadow. NOT a shadow map: it stores, per texel, the
  //skyline angle in K directions around the compass, and the shader shadows a texel
  //whenever the sun's altitude drops below the skyline toward the sun's azimuth. So
  //ONE bake covers every sun position there will ever be — dawn, noon, midwinter — and
  //moving the sun costs nothing. It also needs no light in the scene and no astronomy;
  //it is a property of the terrain alone, which is why it lives on the terrain's own
  //worker rather than the lighting bake's.
  //Returns Promise<{texW,texH,K,ms}|null>. Object casters are NOT in here (a heightfield
  //can't represent them) — that's the shadow map's job, and the two multiply.
  //`resolution` is carried here (not just derived per call) because the SHIPPED descriptor
  //quotes it: exportHorizonShadow writes these three numbers into map.json and the client
  //sweeps with them, so what the panel previewed is what a build recomputes.
  B._horizonParams = B._horizonParams || { azimuths: 24, soft: 0.03, resolution: 0 };

  B.generateHorizonShadow = function(params, onProgress){
    var d = B.director;
    if(!d || !B._heightReady || !B._heightReady()) return Promise.resolve(null);
    var size = B.getWorldSize(); if(!size) return Promise.resolve(null);
    if(typeof Worker === 'undefined'){ console.warn('[a-faraway-land editor] sun shadow: Web Workers unavailable'); return Promise.resolve(null); }
    params = Object.assign({}, B._horizonParams, params || {});

    //A skyline angle is a smooth field, so the bake resolution is about how sharp a
    //CONTACT shadow reads, not about whether a distant ridge lands in the right place.
    //~4 m texels (1024 over a 4 km world) is the plan's call: a far ridge's penumbra is
    //metres wide anyway, so only shadows cast right at the foot of a cliff soften.
    var n = (params.resolution | 0) || Math.min(1024, B.nativeBakeResolution());
    B._horizonParams = { azimuths: params.azimuths, soft: params.soft, resolution: n };
    var vr = ALand.core.heightEncoding(d.mapJson);
    var geom = { spacingWorld: size[0] / n, vScale: (vr[1] - vr[0]) || 1 };
    var t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());

    //Uniform LOD-0 input, same as insolation: sampling the mixed-LOD render LRU would
    //march horizons over stair-stepped plateaus wherever the camera happened to be.
    return B.sampleHeightGridUniform(n, onProgress ? function(f){ onProgress(f * 0.1, 'sampling'); } : null)
      .then(function(grid){
        if(!grid){ console.warn('[a-faraway-land editor] sun shadow: no height sampled (terrain not streamed?)'); return null; }
        return new Promise(function(resolve){
          if(B._horizonWorker){ try { B._horizonWorker.terminate(); } catch(e){} B._horizonWorker = null; }
          var worker;
          try { worker = new Worker('/editor/src/insolation-worker.js'); }
          catch(err){ console.warn('[a-faraway-land editor] sun shadow worker spawn failed:', err); resolve(null); return; }
          B._horizonWorker = worker;
          worker.onmessage = function(ev){
            var m = ev.data || {};
            if(m.type === 'progress'){ if(onProgress) onProgress(0.1 + 0.9 * m.frac, m.phase); return; }
            if(m.type === 'error'){ console.error('[a-faraway-land editor] sun shadow:', m.message); worker.terminate(); B._horizonWorker = null; resolve(null); return; }
            if(m.type === 'done' && m.cmd === 'horizon'){
              worker.terminate(); B._horizonWorker = null;
              var ms = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
              //Stamp the world extent onto the atlas: the shader maps worldXZ -> uv with it,
              //and the atlas itself only knows about texels.
              var atlas = { data: m.data, texW: m.texW, texH: m.texH, cols: m.cols, rows: m.rows,
                            K: m.K, w: m.w, h: m.h, worldX: size[0], worldZ: size[1], ms: ms,
                            //Stamped here rather than by the ⌘B refresh that used to own it:
                            //the panel needs to know when the LAND has moved under a bake.
                            fingerprint: _horizonFingerprint() };
              B._horizonShadow = atlas;
              B.ui = B.ui || {};
              if(B.ui.horizonPreview == null) B.ui.horizonPreview = true;
              B.ui.horizonSource = 'bake';       //a fresh bake is what you want to look at
              if(d.setHorizonShadow) d.setHorizonShadow(atlas, { soft: params.soft });
              if(d.setHorizonShadowPreview) d.setHorizonShadowPreview(B.ui.horizonPreview);
              console.log('[a-faraway-land editor] sun shadow ' + m.w + '×' + m.h + ' × ' + m.K + ' azimuths → ' +
                          m.texW + '×' + m.texH + ' atlas in ' + (ms / 1000).toFixed(1) + 's');
              if(B.onChange) B.onChange();
              resolve({ texW: m.texW, texH: m.texH, K: m.K, ms: ms });
            }
          };
          worker.onerror = function(err){ console.error('[a-faraway-land editor] sun shadow worker error:', err.message); worker.terminate(); B._horizonWorker = null; resolve(null); };
          worker.postMessage({ cmd: 'horizon', grid: grid, w: n, h: n, geom: geom,
                               horizonParams: { azimuths: params.azimuths } }, [grid.buffer]);
        });
      });
  };

  B.setHorizonShadowPreview = function(on){
    B.ui = B.ui || {};
    B.ui.horizonPreview = !!on;
    if(B.director && B.director.setHorizonShadowPreview) B.director.setHorizonShadowPreview(!!on);
    if(B.onChange) B.onChange();
  };

  //The horizon field is a function of the HEIGHTFIELD and nothing else — no lights, no
  //materials, no astronomy — so its fingerprint is narrower than the lighting bake's: only
  //layers that can move the ground count, plus the world size the sweep ran over.
  function _horizonFingerprint(){
    var parts = [], stack = B.layers && B.layers._stack;
    if(stack) for(var i = 0; i < stack.layers.length; i++){
      var l = stack.layers[i];
      if(l.kind !== 'terrain' && l.kind !== 'paths') continue;   //paths carve
      parts.push(l.id + ':' + ((l.opLog && l.opLog.ops) ? l.opLog.ops.length : 0) + ':' + (l.visible ? 1 : 0));
    }
    var size = B.getWorldSize();
    parts.push('w:' + (size ? size[0] + 'x' + size[1] : '?'));
    parts.push('k:' + (B._horizonParams && B._horizonParams.azimuths));
    return parts.join('|');
  }

  //True when the world's sun-shadow descriptor is worth writing at ⌘B — i.e. there is
  //ground to shadow. THE SUN SHADOW IS NOT OPTIONAL AUTHORING: every world with terrain
  //wants it, and once it was generated only by a button in this panel and lived only in this
  //tab's memory, so no build shipped one and `u_horizonOn` was permanently 0 in every dist
  //scene. Compiled terrain read flat for exactly that reason.
  //
  //⚠ THIS USED TO SWEEP (as refreshHorizonForBake), because the exporter had to have an
  //atlas in memory to pack into a 55.6 MB PNG. It ships a descriptor now — resolution,
  //azimuths, softness — and the client recomputes the atlas for itself in a worker, so ⌘B
  //has nothing to bake here and this is a plain predicate. The panel's Bake button still
  //calls generateHorizonShadow directly for the VIEWPORT's copy.
  B.horizonAppliesToBake = function(){
    var stack = B.layers && B.layers._stack;
    if(stack) for(var t = 0; t < stack.layers.length; t++){
      if(stack.layers[t].kind === 'terrain') return true;
    }
    return !!B._horizonShadow;
  };

  //--- what a BUILD will show, previewed in the editor -----------------------------
  //The same rebuild a compiled runtime performs (HorizonRuntime), run here so the two can be
  //compared side by side and so the Softness slider is tuned against the atlas that actually
  //ships. The director runs this by itself at map load (adoptExportedLighting) — this is the
  //on-demand re-run, for after a save or a parameter change.
  //
  //⚠ IT READS TILES FROM DISK, so it reflects the last SAVE, not unsaved terrain edits.
  //That is the point (it is what a build would fetch), but it means the two atlases can
  //legitimately disagree — see horizonSourcesDiffer.
  B.rebuildHorizonLikeRuntime = function(){
    var d = B.director;
    var HR = window.ALand && ALand.runtime.terrain && ALand.runtime.terrain.HorizonRuntime;
    if(!d || !HR) return Promise.resolve(null);
    var P = B._horizonParams || {};
    return HR.build(d, {
      resolution: P.resolution || undefined,
      azimuths: P.azimuths, soft: P.soft
    }).then(function(atlas){
      if(!atlas) return null;
      B._horizonShadowShipped = atlas;
      if(B.onChange) B.onChange();
      return atlas;
    });
  };

  //The rebuilt atlas, wherever it came from. At map load the DIRECTOR runs the rebuild on
  //its own and installs the result, so on a cold open the shipped atlas exists before this
  //bridge ever asks for one — recognisable because only HorizonRuntime stamps `sourceLod`.
  B.horizonShipped = function(){
    if(B._horizonShadowShipped) return B._horizonShadowShipped;
    var a = B.director && B.director._horizonAtlas;
    if(a && a.sourceLod != null){
      B._horizonShadowShipped = a;
      //The Preview checkbox reads B.ui.horizonPreview, which used to be initialised ONLY by
      //the bake-completion handler — so a shadow adopted at boot rendered with the box
      //UNCHECKED, and the first click set it true and appeared to do nothing. There is now
      //always a boot-time shadow, so that trap would be the normal case.
      B.ui = B.ui || {};
      if(B.ui.horizonPreview == null) B.ui.horizonPreview = (B.director._horizonPreview !== false);
      return a;
    }
    return null;
  };

  //Which atlas the viewport is actually showing. Falls back rather than reporting a
  //preference nobody can see: on a cold open there is no editor bake at all, and the panel
  //must describe the rebuild it IS looking at.
  B.horizonSourceActive = function(){
    var wanted = (B.ui && B.ui.horizonSource) || 'bake';
    if(wanted === 'shipped') return B.horizonShipped() ? 'shipped' : (B._horizonShadow ? 'bake' : 'shipped');
    return B._horizonShadow ? 'bake' : (B.horizonShipped() ? 'shipped' : 'bake');
  };

  //Which atlas the viewport is showing: the editor's own LOD-0 bake, or the rebuild a build
  //will do. Both are the same shape, so this is a straight swap — no re-bake, no reload.
  B.setHorizonSource = function(which){
    B.ui = B.ui || {};
    var atlas = (which === 'shipped') ? B.horizonShipped() : B._horizonShadow;
    if(!atlas) return false;
    B.ui.horizonSource = (which === 'shipped') ? 'shipped' : 'bake';
    if(B.director && B.director.setHorizonShadow)
      B.director.setHorizonShadow(atlas, { soft: B._horizonParams.soft });
    if(B.onChange) B.onChange();
    return true;
  };

  //The A/B readout: how far apart the two atlases are, in the two units that matter — mean
  //skyline angle, and the fraction of the world each one shadows AT THE CURRENT SUN. The
  //second is the one that settles arguments, because this kind of terrain shadows nothing
  //above ~25° of sun altitude: a comparison made at midday reads 0.00% on both sides no
  //matter what is wrong with either. Returns null until both atlases exist.
  //
  //⚠ MEMOISED, and it has to be. The panel calls this from a React render, which happens on
  //every frame of a sun-slider drag, and the honest mean walks 26 MILLION floats (~50 ms).
  //It only changes when an atlas is REPLACED, so it is keyed on identity; the coverage half
  //is strided and re-runs only when the sun has actually moved a tenth of a degree.
  B.horizonSourcesDiffer = function(){
    var a = B._horizonShadow, b = B.horizonShipped();
    var HS = window.ALand && ALand.runtime.terrain && ALand.runtime.terrain.HorizonShadow;
    if(!a || !b || !HS) return null;
    var st = B.sunState;
    var soft = (B._horizonParams && B._horizonParams.soft != null) ? B._horizonParams.soft : 0.03;
    var altKey = st ? Math.round(st.altitude * 573) : 0;      //~0.1° buckets
    var azKey = st ? Math.round(st.azimuth * 573) : 0;
    var c = B._horizonDiffCache;
    if(c && c.a === a && c.b === b && c.alt === altKey && c.az === azKey && c.soft === soft){
      c.out.staleTiles = a.fingerprint !== _horizonFingerprint();
      return c.out;
    }

    var out = { staleTiles: a.fingerprint !== _horizonFingerprint() };
    if(c && c.a === a && c.b === b){
      out.meanAngleDeg = c.out.meanAngleDeg;                  //same pair: the mean cannot have moved
    } else if(a.data.length === b.data.length){
      var sum = 0, n = a.data.length;
      for(var i = 0; i < n; i++) sum += Math.abs(a.data[i] - b.data[i]);
      out.meanAngleDeg = +(sum / n * 180 / Math.PI).toFixed(3);
    }
    if(st){
      out.sunAltitudeDeg = +(st.altitude * 180 / Math.PI).toFixed(1);
      out.bakePct = _shadowedPct(a, st.azimuth, st.altitude);
      out.shippedPct = _shadowedPct(b, st.azimuth, st.altitude);
    }
    B._horizonDiffCache = { a: a, b: b, alt: altKey, az: azKey, soft: soft, out: out };
    return out;
  };

  function _shadowedPct(atlas, az, alt){
    var HS = ALand.runtime.terrain.HorizonShadow;
    var soft = (B._horizonParams && B._horizonParams.soft != null) ? B._horizonParams.soft : 0.03;
    var step = Math.max(1, Math.floor(atlas.w / 256)), shadowed = 0, total = 0;
    for(var j = 0; j < atlas.h; j += step){
      for(var i = 0; i < atlas.w; i += step){
        if(HS.sampleShadow(atlas, (i + 0.5) / atlas.w, (j + 0.5) / atlas.h, az, alt, soft) < 0.5) shadowed++;
        total++;
      }
    }
    return +(shadowed / total * 100).toFixed(2);
  }

  //The OBJECTS' sun shadow (TerrainSunCSM's cascades). Nothing to bake — it is rasterized
  //live and re-rendered only when something changes — so this is just an on/off, for A/B'ing
  //it against the terrain's horizon shadow when one of them looks wrong.
  B.setSunObjectShadows = function(on){
    B.ui = B.ui || {};
    B.ui.sunObjectShadows = !!on;
    if(B.director) B.director._sunCsmEnabled = !!on;   //may be toggled before the CSM exists
    if(B.director && B.director.sunCSM) B.director.sunCSM.setEnabled(!!on);
    if(B.onChange) B.onChange();
  };

  B.sunObjectShadowsOn = function(){
    return !(B.ui && B.ui.sunObjectShadows === false);   //default ON
  };

  //Penumbra width, live — no re-bake (the softness is a shader constant, not baked data).
  //Re-hands whichever atlas is CURRENTLY selected: dragging this while previewing the
  //shipped rebuild must not silently swap the viewport back to the editor's own bake, or
  //the blur you tuned is not the blur that ships.
  B.setHorizonShadowSoft = function(rad){
    B._horizonParams.soft = rad;
    B.setBakeSetting('horizonSoft', rad);
    var active = (B.ui && B.ui.horizonSource === 'shipped') ? B.horizonShipped() : B._horizonShadow;
    if(!active) active = B._horizonShadow || B.horizonShipped();
    if(B.director && B.director.setHorizonShadow && active)
      B.director.setHorizonShadow(active, { soft: rad });
    if(B.onChange) B.onChange();
  };

  //True when any visible texture layer gates on an insolation mask — i.e. the baked field
  //actually affects the output and so must be kept fresh.
  B._insolationInUse = function(){
    if(!B.director) return false;
    var plan = _buildTextureFoldPlan();
    for(var i = 0; i < plan.length; i++){
      var ms = L.normalizeMask(plan[i].mask), sp = _gateSpecs(plan[i].maskRef);
      if(L.maskActive(ms)) sp.push(ms);
      for(var k = 0; k < sp.length; k++) if(sp[k].type === 'insolation') return true;
    }
    return false;
  };

  //Whether an insolation field has been baked at least once this session.
  B.hasInsolationField = function(){ return !!(B.director && B.director._insolationField); };

  //Re-derive the insolation field against the CURRENT terrain using the last recipe, then
  //synchronously re-fold the splat so the result is live immediately. The field is a function
  //of the surface, so erosion/sculpting since the last bake leaves it stale; this refreshes it.
  //Called on demand (the mask's Rebake button) and unconditionally before a full bake/export so
  //the shipped maps can never carry a stale sun. No-op (resolves false) when insolation isn't used.
  B.refreshInsolationForBake = function(onProgress){
    if(!B._insolationInUse()) return Promise.resolve(false);
    //The last recipe (restored from the .aland after a reload), else NOTHING explicit — so
    //generateInsolationField falls to the Saved settings. This used to fall back to
    //B._insolationParams, which is never empty (lat 45, lon 0 from boot) and is passed as
    //EXPLICIT params, the highest priority: after any reload Compile Land re-baked the sun
    //for 45°N 0°E and overrode the place/date you had saved.
    var p = B._lastInsolationParams || {};
    return B.generateInsolationField(p, onProgress).then(function(info){
      if(!info) return false;
      //Force a full re-fold NOW (don't wait on the rAF-debounced schedule) so the modified
      //splat tiles the exporter reads already carry the fresh field.
      ALand.runtime.layers.TextureCompositor.recompute(B.director, _buildTextureFoldPlan(), _texReplayCtx());
      return true;
    });
  };

  //Smooth a terrain layer: a whole-field multi-pass relaxation, recorded as a frozen height
  //delta op on the TARGET layer (so it's per-layer, non-destructive, and undoable like any
  //op). Reuses the bake delta path — _applyBakeDelta box-averages the grid onto coarse LODs,
  //so the smoothing stays consistent across LODs. The delta is computed against the LIVE
  //composited surface (same input as the bake), so it flattens what you currently see and
  //attributes the change to `layerId`.
  //  params — { resolution, passes (blur WIDTH 1..32), strength (0..1 ease toward smooth) }
  //  Returns Promise<layerId|null>. Blur is cheap → runs inline (no worker).
  B.generateSmooth = function(layerId, params, onProgress){
    var d = B.director;
    if(!d || !B._heightReady || !B._heightReady()) return Promise.resolve(null);
    if(!layerId){ var al = B.layers.getActiveLayer(); layerId = al && al.id; }
    var target = layerId && B.layers._stack ? B.layers._stack.find(layerId) : null;
    if(!target || target.kind !== 'terrain' || target.root){
      console.warn('[a-faraway-land editor] smooth: needs an active terrain layer'); return Promise.resolve(null);
    }
    var size = B.getWorldSize(); if(!size) return Promise.resolve(null);
    params = params || {};
    var n = (params.resolution | 0) || 1024;       //smoothing is low-frequency; 1024² is plenty
    if(n < 8) n = 1024;
    var passes = Math.max(1, Math.min(32, Math.round(params.passes || 6)));
    var strength = params.strength != null ? Math.max(0, Math.min(1, params.strength)) : 0.6;

    return B.sampleHeightGridUniform(n, onProgress ? function(frac){ onProgress(frac * 0.05, 'sample'); } : null)
      .then(function(grid){
        if(!grid){ console.warn('[a-faraway-land editor] smooth: no height sampled (terrain not streamed?)'); return null; }
        if(onProgress) onProgress(0.05, 'sample');
        //Keep an untouched reference for the delta — the ping-pong below overwrites the
        //`grid` buffer in-place on even pass counts (one copy beats re-assembling the grid).
        var original = grid.slice();

        //`passes` 3×3 box blurs, edge-clamped, ping-ponging a→b→a… (same relaxation as the
        //brush Smooth tool, applied over the whole field).
        var a = grid, b = new Float32Array(n * n);
        for(var p = 0; p < passes; p++){
          for(var y = 0; y < n; y++){
            var y0 = y > 0 ? y - 1 : 0, y1 = y < n - 1 ? y + 1 : n - 1, rb = y * n;
            for(var x = 0; x < n; x++){
              var x0 = x > 0 ? x - 1 : 0, x1 = x < n - 1 ? x + 1 : n - 1;
              b[rb + x] = (
                a[y0 * n + x0] + a[y0 * n + x] + a[y0 * n + x1] +
                a[y  * n + x0] + a[y  * n + x] + a[y  * n + x1] +
                a[y1 * n + x0] + a[y1 * n + x] + a[y1 * n + x1]
              ) / 9;
            }
          }
          var t = a; a = b; b = t;
          if(onProgress) onProgress(0.1 + 0.8 * (p + 1) / passes, 'relax');
        }

        //delta = (smoothed − original) × strength.
        var smoothed = a;
        var delta = new Float32Array(n * n);
        for(var i = 0; i < n * n; i++){ var dv = (smoothed[i] - original[i]) * strength; delta[i] = dv; }
        if(onProgress) onProgress(0.95, 'commit');

        var bakeId = _storeBakeAsset(delta, n, size);
        //appendLayerOp recomposes the terrain (full re-fold + object re-drop + texture refold),
        //so we don't call _afterDeltaCommit here — just refresh the status UI.
        B.layers.appendLayerOp(layerId, L.Operation({
          layerId: layerId, kind: 'smooth', toolId: 'smooth', params: { passes: passes, strength: strength, resolution: n },
          payload: { bakeId: bakeId, resolution: n, passes: passes, worldX: size[0], worldZ: size[1] }
        }));
        if(B.onChange) B.onChange();
        if(onProgress) onProgress(1, 'done');
        return layerId;
      });
  };

  //--- raise / lower a layer (the layer ⋯ menu's "Raise / Lower…" popover) ------------
  //Shift ONE terrain layer up or down by a number of metres — but only where that layer has
  //drawn something. "Too high" imported heightmap: sink just that import, nothing around it.
  //
  //Filed as an ordinary frozen grid op (kind 'bake', toolId 'offset'): delta = metres × weight,
  //where weight is "this layer drew here" (0..1). So replay, stream-in coherence, the replay
  //worker, save and compile all handle it with no new code — a new op KIND would have to be
  //taught to every one of those, and the ones it was not taught to would silently drop it on
  //far tiles.
  //
  //"Drew here" must be RESIDENCY-INDEPENDENT (an import far from the camera is still drawing),
  //so it is not read off the layer's cached tiles. It is built from the same two sources
  //stream-in composes a tile from: the layer's stroke journal snapshot (LOD-0 deltas over its
  //full footprint) and its grid ops' delta assets (after its last 'clear'). What is kept per
  //cell is HOW FAR the layer moved the ground there (|net delta|, metres), so the popover's
  //Tolerance can say what counts as nothing — a soft brush's falloff tail moves the ground by
  //fractions of a millimetre over metres of extra footprint. An import's whole region counts
  //regardless (`whole`): imported − pristine is not a measure of drawing, and under 'replace'
  //any texel left out would be a pinhole at the old height.
  //
  //Feather ramps the weight INWARD from the edge of what is left (chamfer distance). Never
  //outward: a texel outside the drawing that received a delta would gain coverage, and under
  //'replace' that band would wipe the layers below. The world's border is not an edge.
  //
  //The grid is TEXEL-ALIGNED: one cell per LOD-0 texel, cell centres on the global texel
  //lattice (k·wpp, see LayerReplay.appliedDeltaAt), so at LOD 0 every texel reads exactly its
  //cell — no bilinear ramp at the edge spilling past the drawing. Footprints wider than
  //OFFSET_MAX_CELLS texels fall back to coarser cells (each the MEAN of its texels); those
  //layers are whole-world add-style ops where a 1-cell ramp is moot.
  //
  //One popover session = ONE op: dragging re-files the same op with a fresh asset and a fresh
  //action number (the noise gesture's trick — a new layer signature makes the compositor
  //re-replay), so the history gets one "Raise / Lower" entry and one Ctrl+Z removes it.
  var OFFSET_MAX_CELLS = 4096;
  var _offsetSess = null;

  //What a layer drew, per cell. → { amp:Float32Array (|net delta| m), whole:Uint8Array, nx, ny,
  //s, k0, j0, wpp, edge:{l,r,t,b} (true = that side is a real edge, not the world border) } |
  //{ error } | { empty:true }.
  function _layerDrawnField(layerId){
    var r = _freshLayerEntry(layerId);
    if(r.error) return r;
    var d = B.director, T = d.heightSource ? d.heightSource.tileSize : 256, T1 = T - 1;
    var wpp = T / T1, size = B.getWorldSize() || [T, T];
    var enc = ALand.core.heightEncoding(d.mapJson), span = (enc[1] - enc[0]) || 1;
    //Grid ops that still contribute: those after the layer's last 'clear' (journal already
    //starts over at a clear — LayerReplay wipes it there).
    var ops = r.item ? r.item.ops : [], from = 0, i;
    for(i = 0; i < ops.length; i++) if(ops[i].op && ops[i].op.kind === 'clear') from = i + 1;
    var grids = [];
    for(i = from; i < ops.length; i++){
      var op = ops[i].op, p = op && op.payload, a = null;
      if(!op || !p) continue;
      if(op.kind === 'noise') a = B._resolveNoiseField ? B._resolveNoiseField(op) : null;
      else if(op.kind === 'bake' || op.kind === 'smooth') a = B._bakeAssets ? B._bakeAssets[p.bakeId] : null;
      else if(op.kind === 'transform' && p.deltaId && (!p.field || p.field === 'height')) a = B._bakeAssets ? B._bakeAssets[p.deltaId] : null;
      else continue;   //strokes + legacy parametric transforms: the journal has them
      if(!(a && a.delta)) return { error: 'this layer\'s data is still loading — try again in a moment' };
      var rox = a.originX || 0, roz = a.originZ || 0;
      var rsx = a.spanX || a.worldX || size[0], rsz = a.spanZ || a.worldZ || size[1];
      grids.push({ a: a, whole: !!(op.kind === 'bake' && p.region), rox: rox, roz: roz, rsx: rsx, rsz: rsz,
                   k0: Math.max(0, Math.ceil(rox / wpp)), k1: Math.floor((rox + rsx) / wpp),
                   j0: Math.max(0, Math.ceil(roz / wpp)), j1: Math.floor((roz + rsz) / wpp) });
    }
    var J = r.entry && r.entry.journal;
    //Footprint bounds in global texel indices.
    var K0 = Infinity, K1 = -Infinity, J0 = Infinity, J1 = -Infinity;
    if(J) J.forEach(function(e){
      if(!e || !e.nz) return;
      var kx = e.x * T1, jy = e.y * T1;
      if(kx < K0) K0 = kx; if(kx + e.w - 1 > K1) K1 = kx + e.w - 1;
      if(jy < J0) J0 = jy; if(jy + e.h - 1 > J1) J1 = jy + e.h - 1;
    });
    grids.forEach(function(g){
      if(g.k0 < K0) K0 = g.k0; if(g.k1 > K1) K1 = g.k1;
      if(g.j0 < J0) J0 = g.j0; if(g.j1 > J1) J1 = g.j1;
    });
    if(K1 < K0 || J1 < J0) return { empty: true };
    var s = Math.max(1, Math.ceil(Math.max(K1 - K0 + 1, J1 - J0 + 1) / OFFSET_MAX_CELLS));
    var nx = Math.floor((K1 - K0) / s) + 1, ny = Math.floor((J1 - J0) / s) + 1;
    var net = new Float32Array(nx * ny), whole = new Uint8Array(nx * ny);
    var inv = span / (s * s);   //normalized → metres, averaged over the cell's texels
    //Strokes: the journal's net LOD-0 delta per texel. ⚠ Neighbouring tiles SHARE their edge
    //row/column (tile x's px = T−1 is tile x+1's px = 0 — the same global texel k), and the
    //journal keeps a copy in each. Count a shared texel ONCE: an entry's last column/row is
    //skipped whenever the neighbour holding the other copy is journalled too. Summing both
    //doubled every stroke along the 256 m tile seams — harmless alone, but a layer whose moves
    //(transform grids, counted once) cancel its strokes then read as "drawn" exactly along the
    //seams, and a 65 m offset stood them up as walls.
    var TM = ALand.core.tileMath;
    if(J) J.forEach(function(e){
      if(!e || !e.nz) return;
      var dd = e.data, w = e.w, h = e.h, kx = e.x * T1 - K0, jy = e.y * T1 - J0;
      var skipR = J.has(TM.tileId(0, e.x + 1, e.y)), skipB = J.has(TM.tileId(0, e.x, e.y + 1));
      var skipC = skipR || skipB || J.has(TM.tileId(0, e.x + 1, e.y + 1));
      for(var t = 0; t < dd.length; t++){
        if(dd[t] === 0) continue;
        var px = t % w, py = (t / w) | 0;
        if(px === w - 1 && py === h - 1){ if(skipC) continue; }
        else if((px === w - 1 && skipR) || (py === h - 1 && skipB)) continue;
        net[(((jy + py) / s) | 0) * nx + (((kx + px) / s) | 0)] += dd[t] * inv;
      }
    });
    //Grids: sampled at each texel's world point — bilinear at the cell centres, exactly what
    //applyBakeAssetToTile writes at LOD 0. Region ops (imports) also flag their whole region.
    grids.forEach(function(g){
      var a = g.a, dg = a.delta, gw = a.w, gh = a.h;
      for(var j = g.j0; j <= g.j1; j++){
        var row = (((j - J0) / s) | 0) * nx;
        var fy = (j * wpp - g.roz) / g.rsz * gh - 0.5;
        if(fy < 0) fy = 0; else if(fy > gh - 1) fy = gh - 1;
        var y0 = fy | 0, y1 = y0 < gh - 1 ? y0 + 1 : y0, ty = fy - y0;
        for(var k = g.k0; k <= g.k1; k++){
          var c = row + (((k - K0) / s) | 0);
          if(g.whole) whole[c] = 1;
          var fx = (k * wpp - g.rox) / g.rsx * gw - 0.5;
          if(fx < 0) fx = 0; else if(fx > gw - 1) fx = gw - 1;
          var x0 = fx | 0, x1 = x0 < gw - 1 ? x0 + 1 : x0, tx = fx - x0;
          net[c] += ((dg[y0 * gw + x0] * (1 - tx) + dg[y0 * gw + x1] * tx) * (1 - ty) +
                     (dg[y1 * gw + x0] * (1 - tx) + dg[y1 * gw + x1] * tx) * ty) * inv;
        }
      }
    });
    var any = false;
    for(i = 0; i < net.length; i++){ net[i] = Math.abs(net[i]); if(whole[i] || net[i] > 1e-6) any = true; }
    if(!any) return { empty: true };
    var kMax = Math.round(size[0] / wpp), jMax = Math.round(size[1] / wpp);
    return { amp: net, whole: whole, nx: nx, ny: ny, s: s, k0: K0, j0: J0, wpp: wpp,
             edge: { l: K0 > 0, r: K0 + (nx - 1) * s < kMax, t: J0 > 0, b: J0 + (ny - 1) * s < jMax } };
  }

  //Weights 0..1 from a drawn field: in = whole or |delta| > tolM; then an inward smoothstep ramp
  //over featherM metres of chamfer distance from the nearest outside cell. → { w, cells }.
  function _offsetWeights(F, tolM, featherM){
    var nx = F.nx, ny = F.ny, n = nx * ny, w = new Float32Array(n), cells = 0, i;
    var tol = Math.max(1e-6, +tolM || 0);
    for(i = 0; i < n; i++) if(F.whole[i] || F.amp[i] > tol){ w[i] = 1; cells++; }
    var cellM = F.s * F.wpp, fc = (+featherM || 0) / cellM;   //feather in cells
    if(fc < 0.5 || !cells) return { w: w, cells: cells };
    //Two-pass chamfer (1, √2) distance, in cells, to the nearest OUTSIDE cell. Off-grid counts as
    //outside on a real edge and as inside on the world border. Capped at the feather: nothing
    //farther in is ramped, so the passes never have to carry larger values.
    var D2 = Math.SQRT2, big = fc + 2, dist = new Float32Array(n);
    for(i = 0; i < n; i++) dist[i] = w[i] ? big : 0;
    var E = F.edge;
    function at(x, y){
      if(x < 0) return E.l ? 0 : big; if(x >= nx) return E.r ? 0 : big;
      if(y < 0) return E.t ? 0 : big; if(y >= ny) return E.b ? 0 : big;
      return dist[y * nx + x];
    }
    var x, y, c, v;
    for(y = 0; y < ny; y++) for(x = 0; x < nx; x++){
      c = y * nx + x; if(!dist[c]) continue;
      v = dist[c];
      v = Math.min(v, at(x - 1, y) + 1, at(x, y - 1) + 1, at(x - 1, y - 1) + D2, at(x + 1, y - 1) + D2);
      dist[c] = v;
    }
    for(y = ny - 1; y >= 0; y--) for(x = nx - 1; x >= 0; x--){
      c = y * nx + x; if(!dist[c]) continue;
      v = dist[c];
      v = Math.min(v, at(x + 1, y) + 1, at(x, y + 1) + 1, at(x + 1, y + 1) + D2, at(x - 1, y + 1) + D2);
      dist[c] = v;
    }
    //Distance is to the outside cell's CENTRE, so the first inside cell sits at 1: shift by ½ so
    //the ramp starts at the drawing's edge, not half a cell in.
    for(i = 0; i < n; i++){
      if(!w[i]) continue;
      var t = (dist[i] - 0.5) / fc; if(t >= 1) continue;
      if(t < 0) t = 0;
      w[i] = t * t * (3 - 2 * t);
    }
    return { w: w, cells: cells };
  }

  //Re-file the session's op from its current metres + weights (drag = live coalesced re-fold;
  //commit = also re-drop objects/sounds/lights onto the moved ground). 0 m with no op files nothing.
  function _fileOffset(S, phase){
    var l = B.layers._stack.find(S.layerId);
    if(!l){ _offsetSess = null; return; }
    var gi = S.action != null ? l.opLog.indexOfAction(S.action) : -1;
    var op = gi >= 0 ? l.opLog.ops[gi] : null;
    if(!op && !S.metres) return;
    var F = S.F, W = S.W.w, n = W.length, dv = S.metres / S.span, delta = new Float32Array(n);
    for(var i = 0; i < n; i++) if(W[i]) delta[i] = dv * W[i];
    var size = B.getWorldSize();
    var asset = { delta: delta, w: F.nx, h: F.ny, worldX: size[0], worldZ: size[1],
                  originX: (F.k0 - 0.5) * F.wpp, originZ: (F.j0 - 0.5) * F.wpp,
                  spanX: F.nx * F.s * F.wpp, spanZ: F.ny * F.s * F.wpp };
    var bakeId = B._storeGridAsset(asset, 'offset');
    asset._uid = bakeId;   //_bakeSig tells successive drag frames apart (same w×h otherwise)
    if(S.bakeId && B._bakeAssets) delete B._bakeAssets[S.bakeId];   //nothing else names it
    S.bakeId = bakeId;
    var params = { metres: S.metres, toleranceM: S.tol, featherM: S.feather };
    var payload = { bakeId: bakeId, resolution: Math.max(F.nx, F.ny), worldX: size[0], worldZ: size[1] };
    if(!op){
      op = L.Operation({ layerId: S.layerId, kind: 'bake', toolId: 'offset', params: params, payload: payload });
      B.layers.recordStroke(S.layerId, op);
    } else {
      op.params = params;
      op.payload = payload;
      op.action = L.nextActionNumber();      //fresh layer signature → the compositor re-replays
    }
    S.action = op.action;
    if(phase === 'drag') _scheduleRecompute();
    else _afterDeltaCommit();
    B.layers._bump();
  }

  function _offsetArea(S){ var c = S.F.s * S.F.wpp; return S.W.cells * c * c; }

  //Open a session on a layer: read what it drew once (every drag re-uses it).
  //opts { toleranceM, featherM }. → { ok, areaM2, spanM } | { error } | { empty:true }.
  B.beginLayerOffset = function(layerId, opts){
    if(_offsetSess) B.endLayerOffset(true);
    var target = layerId != null ? B.layers._stack.find(layerId) : null;
    if(!target || target.kind !== 'terrain' || target.root) return { error: 'select a terrain layer' };
    var F = _layerDrawnField(layerId);
    if(F.error || F.empty) return F;
    opts = opts || {};
    var enc = ALand.core.heightEncoding(B.director.mapJson);
    var S = _offsetSess = { layerId: layerId, F: F, span: (enc[1] - enc[0]) || 1, action: null, bakeId: null, metres: 0,
                            tol: opts.toleranceM != null ? +opts.toleranceM : 0.01, feather: +opts.featherM || 0 };
    S.W = _offsetWeights(F, S.tol, S.feather);
    return { ok: true, areaM2: _offsetArea(S), spanM: S.span };
  };

  //Set the offset in metres. phase 'drag' | 'commit'.
  B.setLayerOffset = function(metres, phase){
    var S = _offsetSess; if(!S) return;
    S.metres = +metres || 0;
    _fileOffset(S, phase);
  };

  //Change what counts as drawn: { toleranceM, featherM } (either). Re-files the op if one is
  //live. → the new drawn area in m² (0 = the tolerance excludes everything).
  B.setLayerOffsetShape = function(shape, phase){
    var S = _offsetSess; if(!S) return 0;
    shape = shape || {};
    if(shape.toleranceM != null) S.tol = Math.max(0, +shape.toleranceM);
    if(shape.featherM != null) S.feather = Math.max(0, +shape.featherM);
    S.W = _offsetWeights(S.F, S.tol, S.feather);
    if(S.action != null || S.metres) _fileOffset(S, phase);
    return _offsetArea(S);
  };

  //Close the session. keep=false (Escape) or a final 0 m removes the op it filed.
  B.endLayerOffset = function(keep){
    var S = _offsetSess; _offsetSess = null;
    if(!S || S.action == null) return;
    if(keep && S.metres) return;
    B.layers.deleteOp(S.action);
    if(S.bakeId && B._bakeAssets) delete B._bakeAssets[S.bakeId];
    _afterDeltaCommit();
  };

  //--- shore bake: sculpt beaches + offshore shelf from the ACTUAL waterline ---
  //Erosion-pattern one-shot (shores depend on the current terrain, so this can't
  //be a live noise op): uniform LOD-0 sample → ShoreBake (signed chamfer distance
  //to the sea-level contour → beach plane onshore, shallow shelf offshore) → new
  //'add' "Shore" layer carrying a frozen bake delta. Sea level is the project's
  //(B._seaLevelM) — the same one the ocean-plane preview draws. Returns a
  //Promise<layerId|null> (null = no sea level set, or no shoreline to sculpt).
  //params.waterline picks WHICH water gets shored:
  //  { kind:'ocean' } (default)               — global sea level, whole-world coast.
  //  { kind:'lake', x, z, levelM }            — one placed lake intent: only its
  //    connected basin is sculpted (ShoreBake floods from the marker), so a lake
  //    above sea level shores its own banks and nothing else. Lakes typically get
  //    steeper/narrower params than the ocean — the modal presets differ per kind.
  B.generateShoreBake = function(params, onProgress){
    var d = B.director;
    if(!d || !B._heightReady || !B._heightReady()) return Promise.resolve(null);
    var size = B.getWorldSize(); if(!size) return Promise.resolve(null);
    var SB = ALand.runtime.terrain && ALand.runtime.terrain.ShoreBake;
    if(!SB){ console.warn('[a-faraway-land editor] ShoreBake not loaded'); return Promise.resolve(null); }
    params = params || {};
    var wl = params.waterline || { kind: 'ocean' };
    var seaM, layerName;
    if(wl.kind === 'lake'){
      if(wl.levelM == null){ console.warn('[a-faraway-land editor] shore bake: lake has no level'); return Promise.resolve(null); }
      seaM = +wl.levelM;
      layerName = 'Lake shore';
    } else {
      seaM = (params.seaLevelM != null) ? +params.seaLevelM : B._seaLevelM();
      layerName = 'Shore';
    }
    if(seaM == null){ console.warn('[a-faraway-land editor] shore bake: no sea level set'); return Promise.resolve(null); }
    var vr = ALand.core.heightEncoding(d.mapJson);
    var vScale = (vr[1] - vr[0]) || 1;
    var n = (params.resolution | 0) || Math.min(2048, B.nativeBakeResolution());
    return B.sampleHeightGridUniform(n, onProgress ? function(f){ onProgress(f * 0.4, 'sampling'); } : null)
      .then(function(grid){
        if(!grid){ console.warn('[a-faraway-land editor] shore bake: no height sampled'); return null; }
        var seed = (wl.kind === 'lake')
          ? { x: Math.floor(wl.x / size[0] * n), y: Math.floor(wl.z / size[1] * n) }
          : null;
        var res = SB.run({
          heights: grid, n: n, worldX: size[0], worldZ: size[1],
          vScale: vScale, seaN: (seaM - vr[0]) / vScale, seed: seed, params: params,
          onProgress: onProgress ? function(f){ onProgress(0.4 + f * 0.55, 'shoring'); } : null
        });
        if(!res || !res.shoreline){
          console.warn('[a-faraway-land editor] shore bake: no shoreline at ' + seaM + 'm' +
            (seed ? ' (is the lake marker under its level?)' : ' (all land or all water)'));
          return null;
        }
        var bakeId = _storeBakeAsset(res.delta, n, size);
        var layerId = B.layers.addContentLayerWithOp(layerName, function(lid){
          return L.Operation({
            layerId: lid, kind: 'bake', toolId: 'shore', params: params,
            payload: { bakeId: bakeId, resolution: n, worldX: size[0], worldZ: size[1] }
          });
        });
        //Beach material: the terrain reshapes but the dressing must follow — grass
        //running into the water reads wrong. When a material is chosen, the band's
        //sand-weight grid (computed in the same pass, pinned to the same shoreline)
        //becomes a texture layer with one whole-world 'covgrid' coverage op. The
        //grid asset persists via save.js's payload.srcId scan, and the compositor
        //re-authors fresh tiles on stream-in (covgrid rides the transform/bucket
        //re-replay rule).
        if(params.materialId && res.cov){
          var covId = B._storeGridAsset({
            delta: res.cov, w: n, h: n,
            originX: 0, originZ: 0, spanX: size[0], spanZ: size[1]
          }, 'shorecov');
          var stack = B.layers._stack, ls = stack.layers, rootId = null;
          for(var li = 0; li < ls.length; li++){
            if(ls[li].kind === 'group' && ls[li].root && ls[li].chunk === 'texture'){ rootId = ls[li].id; break; }
          }
          var tl = L.Layer({
            kind: 'texture', name: layerName + ' — ' + params.materialId, parentId: rootId,
            texture: { materialId: params.materialId, tiling: 8 }
          });
          stack.add(tl);
          tl.opLog.append(L.Operation({
            layerId: tl.id, kind: 'covgrid', toolId: 'shore',
            payload: { srcId: covId, resolution: n, worldX: size[0], worldZ: size[1] }
          }));
          B.layers._bump();
          _scheduleTextureRecompute();
        }
        _afterDeltaCommit();
        if(onProgress) onProgress(1, 'done');
        return layerId;
      });
  };

  //--- noise layers: live procedural terrain (the "Noise…" generator) ----------
  //A noise layer is an ordinary terrain layer whose op log carries ONE live
  //kind:'noise' op — payload is just the generator spec ({noiseUid, type, seed,
  //params, resolution, worldX, worldZ}). Replay resolves it here to a whole-world
  //delta grid (GPU fast path via NoiseGenGPU, CPU NoiseField fallback), cached by
  //content hash; from there it is bake machinery verbatim (fold, LOD box-filter,
  //stream-in via _visibleBakeEntries, worker shipment in _replayAsync). Param
  //edits supersede the previous op per noiseUid (L.effectiveOps); Flatten swaps
  //the live op for a kind:'bake' op over the frozen grid, which persists like any
  //erosion bake. The LIVE op persists as params only — a reload regenerates the
  //identical grid from the payload.

  var _noiseCacheOrder = [];                 //fieldId LRU, newest last
  //Spare slots ON TOP of the pinned fields (see _noisePinned): undo neighbour + previews.
  var NOISE_CACHE_MAX = 3;
  B._noiseFieldCache = {};

  //fieldIds the visible stack folds RIGHT NOW — never evicted. A flat LRU of 3 thrashed:
  //every fold walk resolves every visible noise layer in order, so 4 live layers missed
  //on EVERY lookup (cyclic access over 3 slots) and regenerated each whole-world field on
  //every walk; with just 2, each preview tick of a slider drag pushed the OTHER layer's
  //native field out and it regenerated at native res on the next tick.
  function _noisePinned(vScale){
    var NF = ALand.runtime.terrain && ALand.runtime.terrain.NoiseField, pinned = {};
    if(!NF || !B.layers || !B.layers._stack) return pinned;
    var plan = _buildFoldPlan();
    for(var i = 0; i < plan.length; i++){
      var ops = plan[i].ops;
      for(var j = 0; j < ops.length; j++){
        var op = ops[j].op;
        if(op && op.kind === 'noise' && op.payload && op.payload.type) pinned[NF.fieldId(op.payload, vScale)] = true;
      }
    }
    return pinned;
  }

  function _ensureNoiseGPU(){
    if(B._noiseGPU) return B._noiseGPU;
    if(B._noiseGPUFailed) return null;
    var d = B.director, renderer = d && d.sceneEl && d.sceneEl.renderer;
    var NG = ALand.runtime.terrain && ALand.runtime.terrain.NoiseGenGPU;
    if(!renderer || !NG) return null;
    try { B._noiseGPU = new NG(renderer); }
    catch(err){ B._noiseGPUFailed = true; console.warn('[a-faraway-land editor] NoiseGenGPU unavailable — CPU generation:', err); return null; }
    return B._noiseGPU;
  }
  B._ensureNoiseGPU = _ensureNoiseGPU;     //mask-store's noise generator shares the one GPU path

  //fieldId → { delta, w, h, worldX, worldZ }, generating on miss. The cached grid is
  //the SINGLE producer for every consumer of this spec (sync fold, worker shipment,
  //stream-in, flatten), so GPU/CPU float drift can never split live vs re-streamed.
  B._resolveNoiseField = function(op){
    var p = op && op.payload;
    var NF = ALand.runtime.terrain && ALand.runtime.terrain.NoiseField;
    var d = B.director;
    if(!p || !p.type || !NF || !d) return null;
    var vr = ALand.core.heightEncoding(d.mapJson);
    var vScale = (vr[1] - vr[0]) || 1;
    var fid = NF.fieldId(p, vScale);
    var hit = B._noiseFieldCache[fid];
    if(hit){
      var oi = _noiseCacheOrder.indexOf(fid);
      if(oi >= 0) _noiseCacheOrder.splice(oi, 1);
      _noiseCacheOrder.push(fid);
      return hit;
    }
    var size = B.getWorldSize();
    var n = (p.resolution | 0) || B.nativeNoiseResolution();
    var spec = {
      type: p.type, seed: p.seed, params: p.params, n: n,
      worldX: p.worldX || (size ? size[0] : 1), worldZ: p.worldZ || (size ? size[1] : 1),
      vScale: vScale
    };
    var t0 = window.performance ? performance.now() : 0;
    var gpu = _ensureNoiseGPU();
    var delta = gpu ? gpu.generate(spec) : null;
    var how = delta ? 'gpu' : 'cpu';
    if(!delta){
      try { delta = NF.generate(spec); }
      catch(err){ console.warn('[a-faraway-land editor] noise generate failed:', err); return null; }
    }
    if(t0) console.info('[a-faraway-land editor] noise field ' + p.type + ' ' + n + '² (' + how + ') ' + (performance.now() - t0).toFixed(0) + 'ms');
    var asset = { delta: delta, w: n, h: n, worldX: spec.worldX, worldZ: spec.worldZ, _uid: p.noiseUid || null };
    B._noiseFieldCache[fid] = asset;
    _noiseCacheOrder.push(fid);
    if(_noiseCacheOrder.length > NOISE_CACHE_MAX){
      //Oldest UNPINNED first; the field just made is kept even if nothing folds it yet.
      var pinned = _noisePinned(vScale), nPinned = 0, k;
      for(k = 0; k < _noiseCacheOrder.length; k++) if(pinned[_noiseCacheOrder[k]]) nPinned++;
      for(k = 0; k < _noiseCacheOrder.length - 1 && _noiseCacheOrder.length > NOISE_CACHE_MAX + nPinned; ){
        var old = _noiseCacheOrder[k];
        if(pinned[old]){ k++; continue; }
        _noiseCacheOrder.splice(k, 1);
        delete B._noiseFieldCache[old];
      }
    }
    return asset;
  };

  //Drop every cached field belonging to one noise spec (flatten filed the frozen copy in
  //the asset store — keeping the preview/native generator grids alive would double the
  //memory for a layer that no longer generates).
  function _evictNoiseFields(uid){
    if(!uid) return;
    for(var i = _noiseCacheOrder.length - 1; i >= 0; i--){
      var fid = _noiseCacheOrder[i], a = B._noiseFieldCache[fid];
      if(a && a._uid === uid){
        _noiseCacheOrder.splice(i, 1);
        delete B._noiseFieldCache[fid];
      }
    }
  }

  //Create a new noise terrain layer with defaults and fold it in. Returns the layer id.
  B.addNoiseLayer = function(type){
    var NF = ALand.runtime.terrain && ALand.runtime.terrain.NoiseField;
    if(!NF || !B.director || !B.layers) return null;
    var size = B.getWorldSize(); if(!size) return null;
    if(NF.TYPES.indexOf(type) < 0) type = 'hills';
    var uid = 'n' + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36);
    var layerId = B.layers.addContentLayerWithOp('Noise — ' + type, function(lid){
      return L.Operation({
        layerId: lid, kind: 'noise', toolId: 'noise-gen',
        payload: {
          noiseUid: uid, type: type,
          seed: ((Math.random() * 0x7fffffff) | 0) || 1,   //rolled once, then deterministic forever
          params: NF.defaults(type),
          resolution: B.nativeNoiseResolution(),
          worldX: size[0], worldZ: size[1]
        }
      });
    });
    _afterDeltaCommit();
    return layerId;
  };

  //The ACTIVE (last effective) live noise spec on a layer, or null (not a noise layer /
  //flattened). Returns plain data for the UI plus the op reference for the bridge.
  B.getNoiseSpec = function(layerId){
    if(!B.layers || !B.layers._stack) return null;
    var l = B.layers._stack.find(layerId);
    if(!l || l.kind !== 'terrain' || !l.opLog) return null;
    var eff = L.effectiveOps(l.opLog.ops);
    for(var i = eff.length - 1; i >= 0; i--){
      var op = eff[i];
      if(op.kind === 'noise' && op.payload) {
        //Normalized, so a key the saved payload predates shows its default (what the
        //generator actually uses) instead of the UI's 0 fallback.
        var p = op.payload, NF = ALand.runtime.terrain && ALand.runtime.terrain.NoiseField;
        var params = NF ? NF.normalize(p.type, p.params) : {};
        return { op: op, noiseUid: p.noiseUid, type: p.type, seed: p.seed, params: params, resolution: p.resolution };
      }
      if(op.kind === 'bake' && op.payload && op.payload.noiseUid) return null;   //flattened
    }
    return null;
  };

  //Edit a live noise spec. patch = { type } | { seed } | { params: {k: v} } (a type
  //switch resets params to the new type's defaults). Gesture phases:
  //  'begin'  — pointer-down: file ONE superseding op (a clone of the current spec) so
  //             the whole drag is a single undo step. No recompute yet.
  //  'drag'   — mutate that op in place at PREVIEW resolution (≤2048 — one GPU pass,
  //             bilinearly upsampled by the apply, so the silhouette is live) and bump
  //             its action number (fresh compositor sig) + debounced recompute.
  //  'commit' — final values at native resolution + the full after-delta fold (object
  //             re-drop etc). Called alone (no begin) for one-shot edits like a type
  //             switch or seed reroll — it files the superseding op itself then.
  var _noiseGesture = null;   //{ layerId, action } while a slider drag is open
  B.setNoiseParams = function(layerId, patch, phase){
    var NF = ALand.runtime.terrain && ALand.runtime.terrain.NoiseField;
    var spec = B.getNoiseSpec(layerId);
    if(!NF || !spec) return;
    phase = phase || 'commit';

    function clonePayload(p){
      var params = {};
      for(var k in p.params){ if(p.params.hasOwnProperty(k)) params[k] = p.params[k]; }
      return { noiseUid: p.noiseUid, type: p.type, seed: p.seed, params: params,
               resolution: p.resolution, worldX: p.worldX, worldZ: p.worldZ };
    }
    function applyPatch(p){
      if(!patch) return;
      if(patch.type && NF.TYPES.indexOf(patch.type) >= 0 && patch.type !== p.type){
        p.type = patch.type;
        p.params = NF.defaults(patch.type);   //params are per-type — switching resets
      }
      if(patch.seed != null) p.seed = (patch.seed | 0) || 1;
      if(patch.params){
        for(var k in patch.params){ if(patch.params.hasOwnProperty(k)) p.params[k] = patch.params[k]; }
      }
    }

    if(phase === 'begin'){
      var gop = L.Operation({ layerId: layerId, kind: 'noise', toolId: 'noise-gen', payload: clonePayload(spec.op.payload) });
      B.layers.recordStroke(layerId, gop);   //silent append — recompute comes with the first drag
      _noiseGesture = { layerId: layerId, action: gop.action };
      return;
    }

    //Target op: the open gesture's op, else a fresh superseding op (one-shot commit).
    var l = B.layers._stack.find(layerId), op = null;
    if(_noiseGesture && _noiseGesture.layerId === layerId && l){
      var gi = l.opLog.indexOfAction(_noiseGesture.action);
      if(gi >= 0) op = l.opLog.ops[gi];
    }
    if(!op){
      op = L.Operation({ layerId: layerId, kind: 'noise', toolId: 'noise-gen', payload: clonePayload(spec.op.payload) });
      B.layers.recordStroke(layerId, op);
    }

    applyPatch(op.payload);
    if(phase === 'drag'){
      op.payload.resolution = Math.min(2048, B.nativeNoiseResolution());
      op.action = L.nextActionNumber();      //fresh _layerSig → the compositor regenerates
      _scheduleRecompute();
      B.layers._bump();
      return;
    }
    //commit
    op.payload.resolution = B.nativeNoiseResolution();
    op.action = L.nextActionNumber();
    _noiseGesture = null;
    _afterDeltaCommit();
    B.layers._bump();
  };

  //Freeze the live spec into an ordinary bake-grid layer: generate at native res, park
  //the grid in the asset store (persists via saveGridAssets), and file a superseding
  //'bake' op carrying the noiseUid. Undo (pop) restores the live spec. Returns the
  //bake op's action number, or null.
  B.flattenNoiseLayer = function(layerId){
    var spec = B.getNoiseSpec(layerId);
    if(!spec) return null;
    var p = spec.op.payload;
    //Resolve at NATIVE resolution regardless of any preview state on the live op.
    var native = B.nativeNoiseResolution();
    var full = { payload: {
      noiseUid: p.noiseUid, type: p.type, seed: p.seed, params: p.params,
      resolution: native, worldX: p.worldX, worldZ: p.worldZ
    } };
    var asset = B._resolveNoiseField(full);
    if(!asset || !asset.delta) return null;
    var bakeId = B._storeGridAsset({ delta: asset.delta, w: asset.w, h: asset.h, worldX: asset.worldX, worldZ: asset.worldZ }, 'bake');
    var op = L.Operation({
      layerId: layerId, kind: 'bake', toolId: 'noise-gen',
      params: { type: p.type, seed: p.seed },
      payload: { bakeId: bakeId, noiseUid: p.noiseUid, resolution: asset.w, worldX: p.worldX, worldZ: p.worldZ }
    });
    B.layers.appendLayerOp(layerId, op);     //recomposes; supersedes the live op via noiseUid
    _evictNoiseFields(p.noiseUid);           //the frozen asset is the field now
    if(B.onChange) B.onChange();
    return op.action;
  };

  //--- compositor: recompute the SPLAT from the texture op logs ----------------
  //The displayed material mix is the replay of every visible texture layer's coverage,
  //folded + normalized into the two splat tiles (see TextureCompositor). Texture layers
  //have no incremental fast path, so any texture change recomputes.
  function _texReplayCtx(){
    return {
      resolveTip: function(tipId){ return B._resolveTip ? B._resolveTip(tipId) : null; },
      //Frozen coverage snapshots for clipboard paste ops (payload.srcId) live in the same
      //grid-asset store as the height deltas.
      resolveBake: function(id){ return (B._bakeAssets && id) ? B._bakeAssets[id] : null; },
      //A linked library mask's per-tile gate weights (layer.maskRef → B.masks), or null.
      maskTile: function(ref, tile, surf){ return B.masks ? B.masks.refTileFor(ref, tile, surf) : null; },
      //Does a linked mask hold live terrain steps (so it needs the tile's height surface)?
      maskIsLive: function(ref){ return !!(ref && B.masks && B.masks.isLive && B.masks.isLive(ref.id)); }
    };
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
      var tx = l.texture || {}, tfc = _foldCtx(stack, l), tg = _gateOf(l.maskRef);
      var entry = {
        layerId: l.id, materialId: tx.materialId || null, tiling: tx.tiling || 8,
        isBase: !!l.isBase, fill: !!tx.fill, blend: L.normalizeTexBlend(l.blend),
        opacity: tfc.opacity, mask: tg.mask,
        maskRef: tg.maskRef, gpath: tfc.gpath, ops: ops
      };
      //fromRoutes layer: generated coverage — attach the ribbon samplers of every visible
      //route painting with this material, plus a geometry fingerprint (the compositor's
      //cache key). No routes → an empty sig, and the layer folds as transparent.
      if(tx.fromRoutes){
        var routes = [], rsig = '', all = B._allRouteDefs ? B._allRouteDefs() : [];
        //Junctions FIRST: resolving them can publish new height anchors and stale the very
        //solves this loop is about to cache samplers from. Settle them, then read the solves.
        var PJm = ALand.runtime.terrain && ALand.runtime.terrain.PathJunction;
        var jl = (PJm && B._routeJunctions) ? (B._routeJunctions() || []) : [];
        for(var r = 0; r < all.length; r++){
          var rd = all[r].def, rp = rd.params || {};
          if(rp.materialId !== tx.materialId) continue;
          var se = B._ensureRouteSolve(rd);
          if(!se) continue;
          routes.push(se.sampler);
          rsig += rd.pathId + '@' + (se.covSig || se.sig) + ';';
        }
        //AND THE GROUND WHERE THEY MEET. A junction owns its disc — the arms are trimmed out
        //of it and the cap is laid over it — so without a sampler of its own that ground is
        //painted by nobody, and a crossing is a hole in the road texture with grass showing
        //through. It goes in as one more coverage source because the compositor combines them
        //with MAX: the disc simply unions with the roads that reach it, no complement needed.
        //The disc paints with the material its CAP wears (the widest arm's), so the mesh and
        //the ground under it agree.
        if(PJm && jl.length){
          var mine = [];
          for(var jq = 0; jq < jl.length; jq++){
            if(jl[jq] && jl[jq].materialId === tx.materialId) mine.push(jl[jq]);
          }
          var ds = mine.length ? PJm.paintSampler(mine) : null;
          if(ds){
            routes.push(ds);
            for(var jm = 0; jm < mine.length; jm++){
              //The SHAPE is part of the key: two junctions can share a centre and a footprint
              //and still cover different ground once the roads around them move.
              rsig += 'j' + mine[jm].id + '@' + mine[jm].x.toFixed(1) + ',' +
                      mine[jm].z.toFixed(1) + ',' + _boundarySig(mine[jm]) + ';';
            }
          }
        }
        entry.routes = routes;
        entry.routesSig = rsig;
      }
      plan.push(entry);
    }
    plan.reverse();
    return _planGroups(stack, plan);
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
      if(tx.fill || _gateSpecs(l.maskRef).length) return true;
      //…or sits in an isolating folder whose mask reads the ground.
      var p = l.parentId, guard = 0;
      while(p && guard++ < 64){
        var g = B.layers._stack.find(p); if(!g) break;
        if(g.kind === 'group' && !g.root && _gateSpecs(g.maskRef).length) return true;
        p = g.parentId;
      }
    }
    return false;
  }

  //A pending recompute is either FULL (author every loaded tile — paint/mask/material/
  //visibility changed the fold itself) or SCOPED to a set of just-streamed tile ids
  //(a region crossing only needs the NEW tiles authored, not the whole screen — folding
  //every loaded tile per crossing was the ~100ms stall). A full request supersedes scope.
  var _texPending = false, _texFull = false, _texDirty = null;
  //False only during boot, between onDirectorReady and the layers.json step resolving (on
  //404, error, or success alike — what matters is that the stack has stopped being the
  //default one). Defaults true so any path that never runs the boot chain is unaffected.
  var _texLayersSettled = true;
  // Camera jumps enqueue hundreds of tiles that stream in 4-at-a-time over many frames, and
  // each arrival schedules a re-author. The defer coalesces that burst into one pass instead
  // of one per rAF.
  //
  // It used to be doing a second, much heavier job. The coverage RESOLVE was invalidated by
  // every newly streamed tile and full-replayed the whole op log across every resident tile
  // — per layer, and stale again on the next frame. Deferring only spaced those full replays
  // out; a jump still cost one every TEX_DEFER_MAX ms, which is the freeze that scaled with
  // layer count. That is fixed at the source now (TextureCompositor._ensureCovers repairs
  // only the tiles that actually arrived), so what's left here is genuine coalescing of the
  // AUTHORING work, which is proportional to the dirty tiles either way.
  //
  // So the cap comes down: with resolve bounded, waiting 1.5s only delayed textures appearing
  // on newly streamed terrain for no benefit. It stays non-zero because folding 4 tiles at a
  // time as they trickle in is still worse than folding 40 once.
  var _texDeferStart = 0;
  var STREAM_SETTLE = 8;      // pending tiles below this = "settled", author now
  var TEX_DEFER_MAX = 400;    // ms: never defer authoring longer than this
  var _now = function(){ return (window.performance && performance.now) ? performance.now() : Date.now(); };
  function _texStreamPending(){
    var d = B.director; if(!d) return 0;
    var n = 0;
    if(d.splatStreamer  && d.splatStreamer.pendingCount)  n += d.splatStreamer.pendingCount();
    if(d.splat2Streamer && d.splat2Streamer.pendingCount) n += d.splat2Streamer.pendingCount();
    if(d.heightStreamer && d.heightStreamer.pendingCount) n += d.heightStreamer.pendingCount();
    return n;
  }
  //Keep the auto-managed fromRoutes texture layers in LOCKSTEP with the live routes: one
  //layer per material any route paints with, orphans dropped. Runs at the head of every
  //texture recompute (not at commit time), so retargeting a route's material never leaves
  //a dead "Route — X" layer behind, and undo/redo of a route op always finds its layer
  //recreated. Returns true when the layer set changed (forces a full re-fold).
  function _syncRouteTextureLayers(){
    if(!B._allRouteDefs || !B._ensureRouteTextureLayer) return false;
    var defs = B._allRouteDefs(), used = {}, changed = false, i;
    for(i = 0; i < defs.length; i++){
      var mid = defs[i].def.params && defs[i].def.params.materialId;
      if(mid) used[mid] = 1;
    }
    var stack = B.layers._stack, doomed = [], have = {};
    for(i = 0; i < stack.layers.length; i++){
      var l = stack.layers[i];
      if(l.kind !== 'texture' || !l.texture || !l.texture.fromRoutes) continue;
      if(used[l.texture.materialId]) have[l.texture.materialId] = 1;
      else doomed.push(l.id);
    }
    for(i = 0; i < doomed.length; i++){ B.layers.deleteLayer(doomed[i]); changed = true; }
    for(var m in used){ if(used.hasOwnProperty(m) && !have[m]){ B._ensureRouteTextureLayer(m); changed = true; } }
    return changed;
  }
  function _runTextureRecompute(){
    if(!B.director || !B.director._ready){
      _texPending = false; _texFull = false; _texDirty = null; _texDeferStart = 0;
      return;
    }
    //Boot: the stack is LayerStack.defaultStack() (hardcoded rock/dirt/grass) until
    //layers.json lands, and B.layers.load does not recompose. Folding that stack over a
    //project whose materials are named anything else drops EVERY layer — TextureCompositor
    //silently skips a layer whose materialId doesn't resolve — and authors empty ids across
    //the resident tiles. onMaterialsReady fires independently of the layers.json chain and
    //used to do exactly that. Hold the request until the stack is the project's own.
    if(!_texLayersSettled){
      (window.setTimeout)(_runTextureRecompute, 120);
      return;   // _texPending stays true → _arm() is a no-op while we wait
    }
    // Hold off while the stream is still bursting (coalesce, don't spin). Keep _texFull /
    // _texDirty accumulating so the eventual single recompute covers everything, and keep
    // _texPending true so nothing else re-arms in parallel. Bail to authoring once the
    // stream settles OR we've waited TEX_DEFER_MAX.
    var pending = _texStreamPending();
    if(pending > STREAM_SETTLE){
      if(!_texDeferStart) _texDeferStart = _now();
      if(_now() - _texDeferStart < TEX_DEFER_MAX){
        (window.setTimeout)(_runTextureRecompute, 120);
        return;   // _texPending stays true → _arm() is a no-op while we wait
      }
    }
    //A terrain fold in flight (or armed) is about to MOVE the ground this fold's masks
    //read. Height/slope masks sample the height tile, so authoring first paints
    //rock-on-slope and dirt-in-valleys against the PRE-fold surface — and nothing re-runs
    //the texture fold afterwards (the terrain fold's completion hook re-bends route meshes
    //but has never re-authored textures). A route edit is the visible case: it commits a
    //carve and a texture refold together, the texture one won the race, and the shoulder
    //dirt stayed painted along where the groove USED to be — one ghost per edit, until any
    //unrelated toggle folded the textures again over correct ground.
    //Deferring rather than re-authoring afterwards keeps it to ONE fold: these are ~1 s on
    //a big world, and re-running every one of them after every sculpt stroke would be
    //worse than the bug.
    if(_textureDependsOnHeight() && (_foldRunning || _pending)){
      if(!_texDeferStart) _texDeferStart = _now();
      if(_now() - _texDeferStart < TEX_DEFER_MAX){
        (window.setTimeout)(_runTextureRecompute, 60);
        return;   // _texPending stays true → _arm() is a no-op while we wait
      }
    }
    _texDeferStart = 0;
    var full = _texFull, dirty = _texDirty;
    _syncSeaLevelN();                            //shoreline/water masks read the waterline
    if(_syncRouteTextureLayers()) full = true;   //layer set changed → author everything
    //tileIds are numeric (tileMath.tileId) and the cache Map is keyed by number, so the
    //dirty set MUST stay numeric — a plain-object/Object.keys round-trip would stringify
    //the ids and match nothing.
    var opts = full ? null : { tileIds: dirty ? Array.from(dirty) : [] };
    var _t0 = (B._debug && window.performance) ? performance.now() : 0;
    var ran = ALand.runtime.layers.TextureCompositor.recompute(B.director, _buildTextureFoldPlan(), _texReplayCtx(), opts);
    //Only now is the request satisfied. recompute() bails on its own guards (materials not
    //loaded, no splat cache) and clearing beforehand DISCARDED the request — the tiles it
    //would have authored then waited for some unrelated later trigger.
    if(!ran){ _texFull = full; _texDirty = dirty; (window.setTimeout)(_runTextureRecompute, 120); return; }
    _texPending = false; _texFull = false; _texDirty = null;
    if(_t0){
      console.info('[a-faraway-land tex] recompute ' + (full ? 'FULL' : ('scoped ' + (opts.tileIds ? opts.tileIds.length : 0) + ' tiles')) +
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
  B._scheduleTextureTiles = _scheduleTextureTiles;   //mask-edit re-folds a live mask stroke's footprint

  //Live auto-texture WHILE sculpting: each height dab changes the height-dependent texture
  //masks (rock-on-slopes, dirt-in-valleys), so re-fold the dab's footprint tiles. The GPU
  //mask samples the live-updated height texture, so the material mix tracks the surface as you
  //sculpt — not just on release. Cheap because it reuses the footprint-scoped GPU fold (mask
  //is free on the GPU) and only fires when a visible texture layer actually depends on height.
  //Coalesced per-frame via _scheduleTextureTiles; the release recompute is the authoritative
  //fold. Needs the GPU compositor (mask on CPU would make this a per-frame stall).
  B._onSculptDab = function(hit, opts){
    //Marks a sculpt drag in flight: CPU-folded live masks hold their last tile result until
    //the stroke files (mask-store _runTile). Cleared in _fileStroke.
    B._sculptLive = true; B._sculptDabAt = performance.now();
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
  function _copyCovTiles(tiles){
    var out = {};
    for(var id in tiles){
      var t = tiles[id];
      out[id] = { data: t.data.slice(), width: t.width, height: t.height, x: t.x, y: t.y, lod: t.lod, texture: { needsUpdate: false } };
    }
    return out;
  }
  //Fill's click-time mask (editor/src/fill-mask.js) folds the same plan + replay context.
  B._texFoldPlan = function(){ return _buildTextureFoldPlan(); };
  B._texReplayCtxPublic = function(){ return _texReplayCtx(); };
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
    //A transform op has no dabs but carries its union-AABB region (delta commits record
    //it; see bridge._deltaPayload) — scope to that instead of a full recompute. Legacy
    //transform ops without a region fall through to the dab scan → null → full recompute.
    if(op.kind === 'transform' && p.region){
      return _texTilesForAABB(p.region.minX, p.region.maxX, p.region.minZ, p.region.maxZ);
    }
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
        console.info('[a-faraway-land tex] preview seed clone ' + (performance.now() - _cs).toFixed(1) + 'ms'); }
      pv = B._texPreview = {
        session: session, layerId: layerId,
        store: seeded,
        meta: { toolId: B.ui.toolId, radius: opts.radius, strength: opts.strength,
                invert: !!opts.invert, hardness: opts.hardness, squareness: opts.squareness,
                tip: opts.tip || null, selection: opts.selection || null, fill: opts.fill || null,
                fillMask: opts.fillMask || null }
      };
    }
    var m = pv.meta;
    //A fill is ONE application per op (the replay runs it once, whatever the dab count), so
    //the preview fills once and ignores further dabs — at an amount < 100% re-filling per
    //pointer move would compound, and _fileStroke PROMOTES this store. A GRADIENT re-fills
    //as its end point moves, so it restores the pre-fill seed first (kept on first apply).
    if(m.toolId === 'bucket'){
      var grad = m.fill && m.fill.type === 'gradient';
      if(!grad){ if(pv.filled) return; }
      else if(pv.seedTiles) pv.store.tiles = _copyCovTiles(pv.seedTiles);
      else pv.seedTiles = _copyCovTiles(pv.store.tiles);
      pv.filled = true;
    }
    TC.paintPreviewDab(d, pv.store, {
      toolId: m.toolId, worldX: hit.worldX, worldZ: hit.worldZ,
      radius: m.radius, strength: m.strength, invert: m.invert,
      hardness: m.hardness, squareness: m.squareness,
      tip: m.tip, tipRotation: opts.tipRotation || 0,
      selection: m.selection || null, fill: m.fill || null,
      fillMask: m.fillMask || null, ctx: _texReplayCtx()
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
  //Paths layers are NOT in this plan: route surfaces render via RouteMeshBuilder (bent
  //along the roadbed), never as rigid instances — including any instances baked into old
  //saves' path ops, which fold but deliberately don't reach a renderer.
  function _buildObjectPlan(){
    var stack = B.layers._stack, layers = stack.layers, plan = [];
    for(var i = 0; i < layers.length; i++){
      var l = layers[i];
      if(l.kind !== 'objects' || !l.visible || !_ancestorsVisible(stack, l)) continue;
      plan.push({ layerId: l.id, instances: ALand.runtime.layers.ObjectCompositor.fold(l) });
    }
    return plan;
  }
  //Rebuild every route's bent surface meshes (kit pieces + texture strips) from the live
  //defs + solves. Coalesced like the other recomputes; triggered by route changes, ground
  //changes (the solve/profile moved), and the object recompute (kits reference assets).
  var _routeMeshPending = false;
  function _runRouteMeshSync(){
    _routeMeshPending = false;
    var RMB = ALand.runtime.RouteMeshBuilder;
    if(!RMB || !B.director || !B.director._ready) return;
    var defs = B._allRouteDefs ? B._allRouteDefs() : [];
    var routes = [];
    for(var i = 0; i < defs.length; i++){
      var def = defs[i].def, p = def.params || {};
      var e = B._ensureRouteSolve ? B._ensureRouteSolve(def) : null;
      if(!e || !e.solve) continue;
      routes.push({
        pathId: def.pathId, solve: e.solve, params: p,
        placements: (p.kitId && B._routePlacements) ? B._routePlacements(def, e) : null,
        surface: (p.materialId && B._routeSurfaceMaterial) ? B._routeSurfaceMaterial(p.materialId) : null
      });
    }
    var ctx = _objectReplayCtx();
    //⚠⚠ THE RIBBON RIDES LOD-0 GROUND, NOT THE RENDER CACHE. This was `getHeightAt`, which
    //answers from the FINEST RESIDENT lod — and route meshes are rebuilt on a route change, a
    //fold, or an asset load, NEVER on tile stream-in. So a road whose corridor was resident at
    //lod 2 when it was last synced keeps a box-filtered surface for ever: it is DRAWN at
    //`H_coarse + lift` while the carve, the navmesh, the paint and every compiled build ride
    //`H0 + lift`. The gap is the avatar floating over (or sunk into) a road that looks solid,
    //and on this world H0 − H_lod2 was measured at rms 0.59 m, worst 3.76 m — which is a great
    //deal more than the 0.245 m lift the whole footing argument is about.
    //Same read the carve was moved onto in `2b58783`, and RouteScene's own comment already
    //names this exact hole ("the hole that lets a coarse lod decide a road's geometry").
    //⚠ A MESH MUST ALWAYS HAVE A NUMBER: ground0At is asked with NaN so an unwarmed tile is
    //visible rather than silently plausible, but a vertex cannot be NaN, so the last resort is
    //the old answer. The warm below re-runs this sync once the pristine tiles land.
    ctx.groundAt = function(x, z){
      var h = B.ground0At ? B.ground0At(x, z, NaN) : NaN;
      return h === h ? h : B.director.getHeightAt(x, z);
    };
    //Where the roads meet, so the builder can cap the discs its ribbons were trimmed out of.
    ctx.junctions = B._routeJunctions ? B._routeJunctions() : null;
    RMB.sync(B.director, routes, ctx);
    _warmRouteMeshGround(routes, ctx.junctions);
  }

  //Compose the lod-0 tiles every route (and every junction cap) needs, then rebuild once they
  //land. Fire-and-forget: the sync above has already drawn with whatever was warm, so this is
  //the settle, not the draw. Same shape as `_ensureRouteSolve`'s warm — one flight at a time,
  //and a rebuild only when tiles were ACTUALLY newly composed, which is what terminates it.
  var _routeMeshWarming = false;
  function _warmRouteMeshGround(routes, junctions){
    if(_routeMeshWarming || !B.ensureGround0Along) return;
    var xs = [], zs = [], reach = 0, i;
    for(i = 0; i < routes.length; i++){
      var sv = routes[i].solve, p = routes[i].params || {};
      if(!sv || !sv.n) continue;
      //The ribbon's own reach: half-width, the shoulder its buried columns sample across, and
      //a metre of slack. The cap needs more, which the junctions below ask for.
      var r = ((p.widthM || 3) / 2) + Math.max(p.blendM || 0, p.featherM || 0, 2) + 1;
      if(r > reach) reach = r;
      for(var k = 0; k < sv.n; k++){ xs.push(sv.x[k]); zs.push(sv.z[k]); }
    }
    for(i = 0; i < (junctions || []).length; i++){
      var jn = junctions[i];
      if(!jn) continue;
      xs.push(jn.x); zs.push(jn.z);
      var jr = (jn.footprintM || jn.radiusM || 0) + 1;
      if(jr > reach) reach = jr;
    }
    if(!xs.length) return;
    _routeMeshWarming = true;
    B.ensureGround0Along(xs, zs, reach).then(function(n){
      _routeMeshWarming = false;
      if(n > 0) _scheduleRouteMeshes();
    }, function(){ _routeMeshWarming = false; });
  }
  function _scheduleRouteMeshes(){
    if(_routeMeshPending) return; _routeMeshPending = true;
    (window.requestAnimationFrame || window.setTimeout)(_runRouteMeshSync, 0);
  }
  B._scheduleRouteMeshes = _scheduleRouteMeshes;

  var _objPending = false;
  function _runObjectRecompute(){
    _objPending = false;
    if(!B.director || !B.director._ready) return;
    ALand.runtime.layers.ObjectCompositor.recompute(B.director, _buildObjectPlan(), _objectReplayCtx());
    _scheduleRouteMeshes();   //kit assets may have (re)loaded with the objects
    //Objects are line-of-sight blockers, so a live audition needs the new box list. Unlike
    //the probe field this costs no bake — move a wall, hear it move.
    if(B.audition && B.audition.active && B.audition._worldChanged) B.audition._worldChanged();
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
      _scheduleRouteMeshes();   //ground moved under the routes → re-solve + re-bend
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
    _flushObjectShaping();       //the previous action's mound, filed under the previous action
    var op = L.Operation({ layerId: layerId, kind: 'place', toolId: toolId || 'place', payload: { instances: instances } });
    B.layers.recordStroke(layerId, op);
    L.ObjectCompositor.fold(B.layers._stack.find(layerId));   //refresh the cached instance list now
    if(B.layers._bump) B.layers._bump();                       //re-render the layers panel with the new count
    _scheduleObjectRecompute();
    //Anything that declares a ground shape has just changed the terrain. Grouping on this op's
    //action means one Ctrl+Z takes the tree and its mound away together.
    _scheduleObjectShaping(layerId, op.action);
    if(B.onChange) B.onChange();
    return true;
  };

  //--- compositor: sound emitters (placed instances, rendered as gizmos) -------
  //A sound layer's render is the replay of its place/erase ops into an emitter list
  //(ObjectCompositor.fold is kind-agnostic over the op log), drawn as marker gizmos by
  //EmitterGizmos — NOT ObjectInstancer meshes (emitters are non-visual). fold() caches its
  //result on layer.objects only, so we mirror it to layer.sound.instances for the right-panel
  //count. Emitters drop onto the LIVE surface, so a terrain sculpt schedules a re-drop.
  function _foldSoundLayer(layer){
    var list = ALand.runtime.layers.ObjectCompositor.fold(layer);
    if(layer && layer.sound) layer.sound.instances = list;
    return list;
  }
  function _buildSoundPlan(){
    var stack = B.layers._stack, layers = stack.layers, plan = [];
    for(var i = 0; i < layers.length; i++){
      var l = layers[i];
      if(l.kind !== 'sound' || !l.visible || !_ancestorsVisible(stack, l)) continue;
      plan.push({ layerId: l.id, instances: _foldSoundLayer(l) });
    }
    return plan;
  }
  B._buildSoundPlan = _buildSoundPlan;   //audition.js builds its in-memory manifest from this
  //Gizmo options: the audible-range ring radius comes from the CLIP's config × the emitter's
  //volume trim (mirrors echo's distance-gain math — see SoundLibrary.audibleRadius); the
  //selection tint mirrors B.soundSelection (sound-mode click-pick, bridge.js).
  function _soundGizmoOpts(){
    return {
      radiusFor: function(inst){
        return (B.sounds && B.sounds.audibleRadius) ? B.sounds.audibleRadius(inst.assetId, inst.volume) : 0;
      },
      selectedIds: (B.soundSelection && B.soundSelection.ids) ? B.soundSelection.ids : null
    };
  }
  B._soundGizmoOpts = _soundGizmoOpts;
  var _sndPending = false;
  function _runSoundRecompute(){
    _sndPending = false;
    if(!B.director || !B.director._ready) return;
    if(ALand.runtime.EmitterGizmos) ALand.runtime.EmitterGizmos.recompute(B.director, _buildSoundPlan(), _soundGizmoOpts());
    //Live audition hot-reload: a committed emitter change re-syncs the playing engine
    //(emitters don't touch the probe field, so no re-bake and no stale flag).
    if(B.audition && B.audition.active && B.audition._soundsChanged) B.audition._soundsChanged();
    if(B.onChange) B.onChange();
  }
  function _scheduleSoundRecompute(){
    if(_sndPending) return; _sndPending = true;
    (window.requestAnimationFrame || window.setTimeout)(_runSoundRecompute, 0);
  }
  B._scheduleSoundRecompute = _scheduleSoundRecompute;
  B._refreshSounds = function(){ _scheduleSoundRecompute(); };

  //A bed's APPEARANCE changed without a stroke: a playlist was assigned, recoloured, or
  //deleted out from under a layer. The draped overlay bakes the colour into its canvas, so
  //nothing short of re-rasterizing it moves — and until this existed, ambience-store called a
  //hook that was never defined, which is why a region kept the colour it had when you last
  //painted it and a newly-assigned bed stayed in the fallback hue.
  B._refreshAmbience = function(){
    if(B._updateBedPaintOverlay) B._updateBedPaintOverlay();
    if(B.onChange) B.onChange();               //minimap + layer thumbnails read the same colour
  };

  var _sndRedropPending = false;
  function _scheduleSoundRedrop(){
    if(_sndRedropPending) return; _sndRedropPending = true;
    (window.requestAnimationFrame || window.setTimeout)(function(){
      _sndRedropPending = false;
      if(ALand.runtime.EmitterGizmos) ALand.runtime.EmitterGizmos.redrop(B.director);
    }, 0);
  }
  B._scheduleSoundRedrop = _scheduleSoundRedrop;

  //--- compositor: lights (placed instances → gizmos + LIVE THREE lights) -------
  //A lighting layer's render is the replay of its place/erase ops into a light list
  //(the same kind-agnostic ObjectCompositor.fold sound rides), drawn twice: LightGizmos
  //for the authoring handles (marker/ring/aim cone) and LightInstancer for the actual
  //THREE.PointLight/SpotLight objects lighting the viewport. Records normalize through
  //core/lights.normalizeLight at fold time so old saves revive with current defaults.
  function _foldLightingLayer(layer){
    var list = ALand.runtime.layers.ObjectCompositor.fold(layer);
    var LT = ALand.core.lights;
    for(var i = 0; i < list.length; i++) LT.normalizeLight(list[i]);
    if(layer && layer.lighting) layer.lighting.instances = list;
    return list;
  }
  function _buildLightingPlan(){
    var stack = B.layers._stack, layers = stack.layers, plan = [];
    for(var i = 0; i < layers.length; i++){
      var l = layers[i];
      if(l.kind !== 'lighting' || !l.visible || !_ancestorsVisible(stack, l)) continue;
      plan.push({ layerId: l.id, instances: _foldLightingLayer(l) });
    }
    return plan;
  }
  B._buildLightingPlan = _buildLightingPlan;
  function _lightGizmoOpts(){
    return { selectedIds: (B.lightSelection && B.lightSelection.ids) ? B.lightSelection.ids : null };
  }
  B._lightGizmoOpts = _lightGizmoOpts;
  //A light parented to a placed object rides at that instance's live world position
  //(the same ground-drop math ObjectInstancer applies). Null when the parent is gone —
  //the light falls back to its own stored transform.
  function _resolveLightAttach(layerId, instanceId){
    var layer = layerId != null ? B.layers._stack.find(layerId) : null;
    if(!layer) return null;
    var insts = ALand.runtime.layers.ObjectCompositor.fold(layer);
    for(var i = 0; i < insts.length; i++){
      if(insts[i].id !== instanceId) continue;
      var o = insts[i];
      var y = o.yMode === 'absolute' ? (o.yAbs || 0)
            : (B.director && B.director.getHeightAt ? B.director.getHeightAt(o.x, o.z) : 0) + (o.yOffset || 0);
      return { x: o.x, y: y, z: o.z };
    }
    return null;
  }
  function _lightInstancerOpts(){
    return {
      //A live bake has ABSORBED every static area light (shadowed direct + bounce), so
      //they must leave the real-time scene or their unshadowed LTC direct lands on top of
      //the shadowed direct we just baked — the same light, twice, one of them leaking
      //through hills. keepLive is the per-light opt-out (LightInstancer honours it).
      bakeActive: !!(B._lightingBake && B.ui && B.ui.lightingBakePreview !== false),
      resolveAttach: _resolveLightAttach,
      resolveCookie: function(cookieId){ return (B.cookies && B.cookies.getTexture) ? B.cookies.getTexture(cookieId) : null; },
      getCamera: function(){
        if(!B.director || !B.director.camera || !window.THREE) return null;
        var v = new THREE.Vector3(); B.director.camera.getWorldPosition(v);
        return { x: v.x, y: v.y, z: v.z };
      }
    };
  }
  var _lgtPending = false;
  function _runLightingRecompute(){
    _lgtPending = false;
    if(!B.director || !B.director._ready) return;
    var plan = _buildLightingPlan();
    if(ALand.runtime.LightGizmos) ALand.runtime.LightGizmos.recompute(B.director, plan, _lightGizmoOpts());
    if(ALand.runtime.LightInstancer) ALand.runtime.LightInstancer.sync(B.director, plan, _lightInstancerOpts());
    if(B.onChange) B.onChange();
  }
  function _scheduleLightingRecompute(){
    if(_lgtPending) return; _lgtPending = true;
    (window.requestAnimationFrame || window.setTimeout)(_runLightingRecompute, 0);
  }
  B._scheduleLightingRecompute = _scheduleLightingRecompute;
  B._refreshLights = function(){ _scheduleLightingRecompute(); };

  var _lgtRedropPending = false;
  function _scheduleLightingRedrop(){
    if(_lgtRedropPending) return; _lgtRedropPending = true;
    (window.requestAnimationFrame || window.setTimeout)(function(){
      _lgtRedropPending = false;
      if(ALand.runtime.LightGizmos) ALand.runtime.LightGizmos.redrop(B.director);
      if(ALand.runtime.LightInstancer) ALand.runtime.LightInstancer.redrop(B.director);
    }, 0);
  }
  B._scheduleLightingRedrop = _scheduleLightingRedrop;

  //--- water: intents, the Solve Water bake, preview -------------------------------------
  //Water authoring is INTENTS (a-water/a-land-water-contract.md §1): sea level, lakes as
  //height bits, sources/sinks — placed markers riding the SAME ObjectCompositor op log as
  //sound emitters (undo/redo/save for free). The Solve Water bake (WaterSolve engine, off
  //thread) derives the actual water: extent, surface height, velocity, Froude energy,
  //waterfalls. Results park on B._waterSolve (the erosion _analysisMaps pattern) for the
  //viewport preview and the bake-time tile export; they are DERIVED state — intents are
  //the durable authoring, the solve re-runs against the current terrain at every bake.

  function _foldWaterLayer(layer){
    var list = ALand.runtime.layers.ObjectCompositor.fold(layer);
    if(layer && layer.water) layer.water.instances = list;
    return list;
  }
  function _buildWaterPlan(){
    var stack = B.layers._stack, layers = stack.layers, plan = [];
    for(var i = 0; i < layers.length; i++){
      var l = layers[i];
      if(l.kind !== 'water' || !l.visible || !_ancestorsVisible(stack, l)) continue;
      plan.push({ layerId: l.id, instances: _foldWaterLayer(l) });
    }
    return plan;
  }
  B._buildWaterPlan = _buildWaterPlan;

  //The water layer a placement should file under (mirrors _targetSoundLayerId).
  function _targetWaterLayerId(){
    var id = _targetLayerId();
    var l = id ? B.layers._stack.find(id) : null;
    if(l && l.kind === 'water') return id;
    var ls = B.layers._stack.layers;
    for(var i = 0; i < ls.length; i++) if(ls[i].kind === 'water') return ls[i].id;
    return null;
  }

  B._placeWaterIntent = function(instance){
    if(!instance) return false;
    var layerId = _targetWaterLayerId();
    if(layerId == null) return false;
    if(instance.waterKind === 'lake'){ B._lastLakeIntent = instance.id; B._lakeLiveLevel = null; }
    var op = L.Operation({ layerId: layerId, kind: 'place', toolId: 'place', payload: { instances: [instance] } });
    B.layers.recordStroke(layerId, op);
    _foldWaterLayer(B.layers._stack.find(layerId));
    if(B.layers._bump) B.layers._bump();
    _scheduleWaterRecompute();
    if(B.onChange) B.onChange();
    return true;
  };

  //Nearest water intent to a world point within maxDist metres, across visible water
  //layers (mirrors _soundIdAt). Returns { layerId, id, inst } or null.
  B._waterIntentAt = function(wx, wz, maxDist){
    var plan = _buildWaterPlan(), md = maxDist || 6, best = null, bestD = md * md;
    for(var p = 0; p < plan.length; p++){
      var insts = plan[p].instances || [];
      for(var i = 0; i < insts.length; i++){
        var inst = insts[i];
        if(!inst || !inst.waterKind) continue;
        var dx = inst.x - wx, dz = inst.z - wz, d = dx * dx + dz * dz;
        if(d < bestD){ bestD = d; best = { layerId: plan[p].layerId, id: inst.id, inst: inst }; }
      }
    }
    return best;
  };
  //Every placed lake intent that has a COMMITTED level, across visible water layers —
  //the Shore bake modal's waterline choices (a lake without a level yet only previews
  //at ground+2 and isn't a bakeable waterline).
  B.listLakeIntents = function(){
    var plan = _buildWaterPlan(), out = [];
    for(var p = 0; p < plan.length; p++){
      var insts = plan[p].instances || [];
      for(var i = 0; i < insts.length; i++){
        var inst = insts[i];
        if(inst && inst.waterKind === 'lake' && inst.levelM != null){
          out.push({ id: inst.id, x: inst.x, z: inst.z, levelM: inst.levelM });
        }
      }
    }
    return out;
  };

  //Retune an existing intent: a 'place' op with the SAME id replaces it in the fold
  //(the ObjectCompositor convention sound editing rides), so undo pops back cleanly.
  B._updateWaterIntent = function(layerId, inst){
    if(layerId == null || !inst) return false;
    if(inst.waterKind === 'lake'){ B._lastLakeIntent = inst.id; B._lakeLiveLevel = null; }
    var op = L.Operation({ layerId: layerId, kind: 'place', toolId: 'retune', payload: { instances: [inst] } });
    B.layers.recordStroke(layerId, op);
    _foldWaterLayer(B.layers._stack.find(layerId));
    if(B.layers._bump) B.layers._bump();
    _scheduleWaterRecompute();
    if(B.onChange) B.onChange();
    return true;
  };
  B._eraseWaterIntent = function(layerId, id){
    if(layerId == null || !id) return false;
    var op = L.Operation({ layerId: layerId, kind: 'erase', toolId: 'delete', payload: { removedIds: [id] } });
    B.layers.recordStroke(layerId, op);
    _foldWaterLayer(B.layers._stack.find(layerId));
    if(B.layers._bump) B.layers._bump();
    _scheduleWaterRecompute();
    if(B.onChange) B.onChange();
    return true;
  };

  //--- Dry Zone paint: "no ocean here, even below sea level" ------------------------------
  //Strokes file as 'paint' ops on the water layer (ObjectCompositor skips unknown op
  //kinds, so masks and markers share one op log — undo/history/save for free). The
  //rasterized mask feeds the solve as intents.dryMask ("no STANDING water" — ocean,
  //lakes and auto-lakes all refuse painted cells; flowing water still crosses, so a
  //cut lake pours through the cut as rivers): painted cells are unclaimable
  //AND dam the flood's spread, so a strip across a bay mouth dries the whole bay
  //behind it — dikes, polders, magically drained trenches.
  //Two paint families ride this: 'dryZone' (no standing water — ocean + lakes) and
  //'lakePaint' (round 12: an AUTHORED lake region — the region is the authority, so a
  //hand-painted lake can never escape; its layer's lake marker carries the level).
  B._fileWaterPaintStroke = function(baseId, dabs, radiusM, erase){
    if(!dabs || !dabs.length) return false;
    var layerId = _targetWaterLayerId();
    if(layerId == null) return false;
    var op = L.Operation({ layerId: layerId, kind: 'paint',
                           toolId: erase ? baseId + 'Erase' : baseId,
                           payload: { radius: radiusM, dabs: dabs } });
    B.layers.recordStroke(layerId, op);
    if(B.layers._bump) B.layers._bump();
    _scheduleWaterRecompute();
    if(B.onChange) B.onChange();
    return true;
  };

  //Visible water layers' dry-zone ops, stack + log order (a later erase re-wets).
  function _dryZoneOps(){
    var stack = B.layers._stack, layers = stack.layers, out = [];
    for(var i = 0; i < layers.length; i++){
      var l = layers[i];
      if(l.kind !== 'water' || !l.visible || !_ancestorsVisible(stack, l) || !l.opLog) continue;
      var ops = l.opLog.ops;
      for(var j = 0; j < ops.length; j++){
        var op = ops[j];
        if(op.kind === 'paint' && (op.toolId === 'dryZone' || op.toolId === 'dryZoneErase')) out.push(op);
      }
    }
    return out;
  }
  //ONE layer's lake-paint ops (a lake region is per-layer: base = ocean, each other
  //water layer = one hand-painted lake).
  function _lakePaintOps(layer){
    var out = [];
    if(!layer || !layer.opLog) return out;
    var ops = layer.opLog.ops;
    for(var j = 0; j < ops.length; j++){
      var op = ops[j];
      if(op.kind === 'paint' && (op.toolId === 'lakePaint' || op.toolId === 'lakePaintErase')) out.push(op);
    }
    return out;
  }

  //Rasterize paint ops into a wq×hq bitmap over the rect [ox, oz, spanX, spanZ] in
  //world metres (1 = painted). Whole-world callers pass 0,0,worldX,worldZ; the lake
  //preview passes its 480 m window. Returns null when nothing is painted.
  //Delegates to runtime/tools/PaintRaster — same geometry, now shared with sound beds (and
  //later painted acoustic zones) and covered by a Node test that asserts this path stays
  //byte-identical, because water's dry zones and the navmesh grids ride it.
  function _rasterPaintOps(ops, eraseId, wq, hq, ox, oz, spanX, spanZ){
    return ALand.runtime.tools.PaintRaster.rasterU8(ops, eraseId, wq, hq, ox, oz, spanX, spanZ);
  }
  function _rasterDryMask(wq, hq, ox, oz, spanX, spanZ){
    return _rasterPaintOps(_dryZoneOps(), 'dryZoneErase', wq, hq, ox, oz, spanX, spanZ);
  }
  function _rasterLakeRegion(layer, wq, hq, ox, oz, spanX, spanZ){
    return _rasterPaintOps(_lakePaintOps(layer), 'lakePaintErase', wq, hq, ox, oz, spanX, spanZ);
  }

  //"This is what a lake looks like here at this level": a local flood-fill preview on
  //the LIVE heightfield, no solve needed. Samples a window around the marker with
  //getHeightAt (bilinear), runs a mini priority-flood to learn the basin's SPILL level
  //(the solve's clamp — round 3's escaped-basin fix: the raw BFS flooded everything in
  //the window below the slider), then BFS-fills to min(slider, spill) and meshes the wet
  //cells at the surface height. Returns { mesh, level, clipped, spill } or null when the
  //level is under the clicked ground: `spill` = world point where an over-asked lake
  //pours out ("overflow → river here" — the solve turns the excess into an outlet
  //river there). When the spill the window found is its own frame, the basin continues
  //outside — fill to the slider like before ("keeps going"; the solve is the authority).
  var _LAKE_PREV_N = 96, _LAKE_PREV_W = 480;   //96² samples over a 480 m window (5 m cells)

  //Mini priority-flood over the window (heights in METERS, 4-connected to match the
  //fill BFS). Border cells are open drains seeded at their own ground. Returns
  //{ F, gate }: F[i] = fill level (max(ground, lowest exit + eps)); gate[i] = the cell
  //that SET that level — the saddle the water pours over (a border gate = the frame
  //faked the spill). Same heap construction as WaterSolve's, window-sized.
  function _lakePrevFlood(hts, N){
    var n = N * N, EPS = 1e-4;
    var F = Float32Array.from(hts);
    var gate = new Int32Array(n);
    var visited = new Uint8Array(n);
    var hIdx = new Int32Array(n), hKey = new Float32Array(n), hs = 0;
    function hpush(i, k){
      var c = hs++; hIdx[c] = i; hKey[c] = k;
      while(c > 0){
        var p = (c - 1) >> 1;
        if(hKey[p] <= hKey[c]) break;
        var ti = hIdx[p], tk = hKey[p];
        hIdx[p] = hIdx[c]; hKey[p] = hKey[c]; hIdx[c] = ti; hKey[c] = tk; c = p;
      }
    }
    function hpop(){
      var top = hIdx[0]; hs--;
      if(hs > 0){
        hIdx[0] = hIdx[hs]; hKey[0] = hKey[hs];
        var c = 0;
        for(;;){
          var l = 2 * c + 1, r = l + 1, m = c;
          if(l < hs && hKey[l] < hKey[m]) m = l;
          if(r < hs && hKey[r] < hKey[m]) m = r;
          if(m === c) break;
          var ti = hIdx[m], tk = hKey[m];
          hIdx[m] = hIdx[c]; hKey[m] = hKey[c]; hIdx[c] = ti; hKey[c] = tk; c = m;
        }
      }
      return top;
    }
    var i;
    for(i = 0; i < N; i++){
      var seeds = [i, (N - 1) * N + i, i * N, i * N + N - 1];
      for(var s = 0; s < 4; s++){
        var b = seeds[s];
        if(!visited[b]){ visited[b] = 1; gate[b] = b; hpush(b, F[b]); }
      }
    }
    while(hs > 0){
      i = hpop();
      var cx = i % N, cy = (i - cx) / N, fi = F[i];
      for(var nb = 0; nb < 4; nb++){
        var nx = cx + (nb === 0 ? 1 : nb === 1 ? -1 : 0);
        var ny = cy + (nb === 2 ? 1 : nb === 3 ? -1 : 0);
        if(nx < 0 || nx >= N || ny < 0 || ny >= N) continue;
        var j = ny * N + nx;
        if(visited[j]) continue;
        visited[j] = 1;
        if(F[j] < fi + EPS){ F[j] = fi + EPS; gate[j] = gate[i]; }
        else gate[j] = j;    //own ground rules — this cell is the high point of its exit
        hpush(j, F[j]);
      }
    }
    return { F: F, gate: gate };
  }

  function _lakeFillMesh(x, z, levelM, mat, layer){
    var d = B.director;
    var N = _LAKE_PREV_N, W = _LAKE_PREV_W, cs = W / N;
    var x0 = x - W / 2, z0 = z - W / 2;
    var hts = new Float32Array(N * N);
    var i, j;
    for(j = 0; j < N; j++){
      for(i = 0; i < N; i++){
        hts[j * N + i] = d.getHeightAt(x0 + (i + 0.5) * cs, z0 + (j + 0.5) * cs);
      }
    }
    //PAINTED lake (the layer has Lake Paint ops): the region is the authority — fill
    //painted cells under the level, pour cones at paint-edge crossings below it, and
    //skip all the basin cleverness (no descend, no flood, no monotone rules).
    var region = layer ? _rasterLakeRegion(layer, N, N, x0, z0, W, W) : null;
    if(region){
      var rWet = new Uint8Array(N * N);
      var rQueue = new Int32Array(N * N), rHead = 0, rTail = 0;
      var rSeed = -1, rLow = Infinity;
      for(i = 0; i < N * N; i++){ if(region[i] && hts[i] < rLow){ rLow = hts[i]; rSeed = i; } }
      if(rSeed < 0 || hts[rSeed] >= levelM) return null;
      rWet[rSeed] = 1; rQueue[rTail++] = rSeed;
      var rPourLip = Infinity, rPourAt = -1;
      while(rHead < rTail){
        var rc = rQueue[rHead++], rx2 = rc % N, ry2 = (rc - rx2) / N;
        for(var rb = 0; rb < 4; rb++){
          var rnx = rx2 + (rb === 0 ? 1 : rb === 1 ? -1 : 0);
          var rny = ry2 + (rb === 2 ? 1 : rb === 3 ? -1 : 0);
          if(rnx < 0 || rnx >= N || rny < 0 || rny >= N) continue;
          var rnk = rny * N + rnx;
          if(rWet[rnk] || hts[rnk] >= levelM) continue;
          if(!region[rnk]){
            var rLip = hts[rnk] > hts[rc] ? hts[rnk] : hts[rc];
            if(rLip < rPourLip){ rPourLip = rLip; rPourAt = rnk; }
            continue;
          }
          rWet[rnk] = 1; rQueue[rTail++] = rnk;
        }
      }
      return _meshWetCells(rWet, N, x0, z0, cs, levelM, mat,
        rPourAt >= 0
          ? { x: x0 + ((rPourAt % N) + 0.5) * cs, z: z0 + (((rPourAt - rPourAt % N) / N) + 0.5) * cs, levelM: levelM }
          : null,
        rPourAt >= 0);
    }
    //Painted Dry Zones in this window: the fill refuses them like the solve does
    //("no standing water here" — a painted shoreline right through a lobe).
    var dry = _rasterDryMask(N, N, x0, z0, W, W);
    var ci = (N >> 1), c = ci * N + ci;
    //Slide the seed downhill to the pit below the marker (mirrors the solve's
    //_descendToPit): a lake bit on a crater rim fills the crater, instead of "its own
    //ground is its spill → nothing to see" (browser round 4).
    var NB8X = [-1, 0, 1, -1, 1, -1, 0, 1], NB8Y = [-1, -1, -1, 0, 0, 1, 1, 1];
    for(var dGuard = 4 * N; dGuard-- > 0;){
      var dx0 = c % N, dy0 = (c - dx0) / N, bestC = -1, bestH = hts[c];
      for(var nb0 = 0; nb0 < 8; nb0++){
        var nx0 = dx0 + NB8X[nb0], ny0 = dy0 + NB8Y[nb0];
        if(nx0 < 0 || nx0 >= N || ny0 < 0 || ny0 >= N) continue;
        var j0 = ny0 * N + nx0;
        if(dry && dry[j0]) continue;
        if(hts[j0] < bestH){ bestH = hts[j0]; bestC = j0; }
      }
      if(bestC < 0) break;
      c = bestC;
    }
    if(hts[c] >= levelM) return null;

    var flood = _lakePrevFlood(hts, N);
    var spillLvl = flood.F[c], gateC = flood.gate[c];
    var gx = gateC % N, gy = (gateC - gx) / N;
    var gateOnFrame = (gx === 0 || gx === N - 1 || gy === 0 || gy === N - 1);

    //PRESSURE-LAKE fill (matches the solve): the surface stands at the SLIDER, always.
    //The fill may cross submerged basin ground (Fw within slack of the spill — the eps
    //chains of the window flood) and may CLIMB (monotone-up along walls), but never
    //steps DOWNHILL past a crest — those blocked crossings are pour edges: amber patch
    //+ the cone at the lowest lip ("a river leaves here"). A basin bigger than the
    //window (gate on the frame) falls back to the plain sheet — the solve is the
    //authority out there.
    var effLevel = levelM;
    var overAsk = levelM > spillLvl + 0.05;
    var plainFill = gateOnFrame;
    var guard = spillLvl - 0.02;
    var wet = new Uint8Array(N * N);
    var queue = new Int32Array(N * N), head = 0, tail = 0;
    var pourLip = Infinity, pourAt = -1;
    wet[c] = 1; queue[tail++] = c;
    while(head < tail){
      var k = queue[head++], kx = k % N, ky = (k - kx) / N;
      for(var nb = 0; nb < 4; nb++){
        var nx = kx + (nb === 0 ? 1 : nb === 1 ? -1 : 0);
        var ny = ky + (nb === 2 ? 1 : nb === 3 ? -1 : 0);
        if(nx < 0 || nx >= N || ny < 0 || ny >= N) continue;
        var nk = ny * N + nx;
        if(wet[nk] || hts[nk] >= effLevel) continue;
        if(dry && dry[nk]) continue;         //painted shoreline: not lake, not a pour
        if(!plainFill && flood.F[nk] < guard && hts[nk] <= hts[k] + 1e-4){
          //Downhill OR flat past the crest: that water pours/drains, it doesn't stand
          //(matches the solve's labels — a flat bench outside the basin drains away;
          //only strictly-climbing ground holds a standing face).
          var lip = hts[nk] > hts[k] ? hts[nk] : hts[k];
          if(lip < pourLip){ pourLip = lip; pourAt = nk; }
          continue;
        }
        wet[nk] = 1; queue[tail++] = nk;
      }
    }
    var clipped = overAsk && pourAt >= 0;
    var spill = clipped
      ? { x: x0 + ((pourAt % N) + 0.5) * cs, z: z0 + (((pourAt - pourAt % N) / N) + 0.5) * cs, levelM: effLevel }
      : null;

    return _meshWetCells(wet, N, x0, z0, cs, effLevel, mat, spill, clipped);
  }

  //Mesh a wet-cell bitmap as flat quads at the surface level (shared by the basin fill
  //and the painted-region fill). Returns { mesh, level, clipped, spill } or null.
  function _meshWetCells(wet, N, x0, z0, cs, effLevel, mat, spill, clipped){
    var pos = [], idx = [], map = new Int32Array((N + 1) * (N + 1));
    var i, j;
    for(i = 0; i < map.length; i++) map[i] = -1;
    function corner(cx, cy){
      var mi = cy * (N + 1) + cx;
      if(map[mi] < 0){
        map[mi] = pos.length / 3;
        pos.push(x0 + cx * cs, effLevel + 0.12, z0 + cy * cs);
      }
      return map[mi];
    }
    for(j = 0; j < N; j++){
      for(i = 0; i < N; i++){
        if(!wet[j * N + i]) continue;
        var a = corner(i, j), b = corner(i + 1, j), cc = corner(i, j + 1), dd = corner(i + 1, j + 1);
        idx.push(a, cc, b, b, cc, dd);
      }
    }
    var mesh = null;
    if(idx.length){
      var geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
      geo.setIndex(idx);
      mesh = new THREE.Mesh(geo, mat);
    }
    if(!mesh && !spill) return null;
    return { mesh: mesh, level: effLevel, clipped: !!clipped, spill: spill };
  }

  //Intent markers: one THREE group, rebuilt on any water-layer change. Deliberately dumb
  //(no selection/gizmos yet — that's the sound SEL-provider treatment, later): a lake bit
  //is a blue sphere at ITS authored level plus the flood-fill patch above, a source is a
  //cyan up-cone, a sink a dark flattened sphere. Cheap enough to rebuild wholesale.
  //While the Lake tool's slider moves, the LAST-touched lake previews the live value
  //(B._lakeLiveLevel, set by the setToolValues wrap) — click the marker to commit it.
  var _waterMarkerGroup = null;
  function _syncWaterMarkers(){
    var d = B.director;
    if(!d || !d.parentObject3D || typeof THREE === 'undefined') return;
    if(_waterMarkerGroup){ d.parentObject3D.remove(_waterMarkerGroup); _disposeGroup(_waterMarkerGroup); }
    _waterMarkerGroup = new THREE.Group();
    _waterMarkerGroup.name = 'water-intents';
    var plan = _buildWaterPlan();
    var mats = {
      lake:   new THREE.MeshBasicMaterial({ color: 0x3f8fe8, transparent: true, opacity: 0.9 }),
      source: new THREE.MeshBasicMaterial({ color: 0x4fd8d0, transparent: true, opacity: 0.95 }),
      sink:   new THREE.MeshBasicMaterial({ color: 0x1c3550, transparent: true, opacity: 0.9 })
    };
    for(var p = 0; p < plan.length; p++){
      var insts = plan[p].instances || [];
      var planLayer = B.layers._stack.find(plan[p].layerId);
      for(var i = 0; i < insts.length; i++){
        var inst = insts[i];
        if(!inst || !inst.waterKind) continue;
        //Mid-drag ghost: the grabbed marker (and its lake fill) previews at the cursor;
        //the retune op files on release (bridge waterDragSession).
        var drag = (B._waterDragPreview && B._waterDragPreview.id === inst.id) ? B._waterDragPreview : null;
        var ix = drag ? drag.x : inst.x, iz = drag ? drag.z : inst.z;
        var m;
        if(inst.waterKind === 'lake'){
          m = new THREE.Mesh(new THREE.SphereGeometry(2.2, 14, 12), mats.lake);
          var live = (B._lakeLiveLevel != null && B._lastLakeIntent === inst.id);
          var lakeY = live ? B._lakeLiveLevel
                    : (inst.levelM != null) ? inst.levelM : (d.getHeightAt(ix, iz) + 2);
          m.position.set(ix, lakeY, iz);
          //Flood-fill patch at the authored (or live-slider) level: the lake this
          //intent would make, drawn from the real heightfield before any solve. The
          //fill clamps to the basin's spill; asking for more shows the pour point
          //(orange cone = "overflow → the solve starts a river here"). Shown only
          //while the LAKE TOOL is active — with other tools the solved preview is the
          //truth, and stacking both translucent surfaces read as "an ocean inside my
          //lake" (round 6). Once a solve exists the patch dims to a faint authoring
          //hint even on the Lake tool.
          if(B.ui && B.ui.toolId === 'lake'){
            var patchOp = B._waterSolve ? 0.16 : 0.38;
            var patchMat = new THREE.MeshBasicMaterial({ color: live ? 0x5fb4ff : 0x3f8fe8,
              transparent: true, opacity: live ? 0.38 : patchOp, depthWrite: false, side: THREE.DoubleSide,
              polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
            var fill = _lakeFillMesh(ix, iz, lakeY, patchMat, planLayer);
            //AMBER = pouring: the surface stands at the slider but tops some crest, so
            //rivers leave at the low edges (cone = lowest lip). Blue = fully contained.
            if(fill && fill.clipped) patchMat.color.setHex(0xd99a3f);
            if(fill && fill.mesh){ fill.mesh.renderOrder = 995; _waterMarkerGroup.add(fill.mesh); }
            if(fill && fill.spill){
              var pour = new THREE.Mesh(new THREE.ConeGeometry(1.4, 3.2, 10),
                new THREE.MeshBasicMaterial({ color: 0xff9a3d, transparent: true, opacity: 0.95 }));
              pour.rotation.x = Math.PI;                  //tip down: water pours out HERE
              pour.position.set(fill.spill.x, fill.spill.levelM + 1.8, fill.spill.z);
              pour.renderOrder = 996;
              _waterMarkerGroup.add(pour);
            }
          }
        } else if(inst.waterKind === 'source'){
          m = new THREE.Mesh(new THREE.ConeGeometry(1.6, 4.2, 12), mats.source);
          m.position.set(ix, d.getHeightAt(ix, iz) + 2.1, iz);
        } else {
          m = new THREE.Mesh(new THREE.SphereGeometry(1.8, 12, 10), mats.sink);
          m.scale.y = 0.35;
          m.position.set(ix, d.getHeightAt(ix, iz) + 0.6, iz);
        }
        m.renderOrder = 996;
        _waterMarkerGroup.add(m);
      }
    }
    //Paint drapes (round 11: "I need a texture on the ground"): while a water brush is
    //active its mask drapes over the terrain — RED = Dry Zone (no standing water,
    //unpainted ground implicitly allowed), BLUE = the target layer's Lake Paint (the
    //authored lake region). 256² sample (~16 m quads on a 4 km world): coarse but
    //instantly readable, rebuilt on stroke commit / tool switch.
    function _drapeMask(dmask, wsz, colorHex, opacity){
      var M = 256;
      var cw = wsz[0] / M, ch = wsz[1] / M;
      var dpos = [], didx = [], dmap = new Int32Array((M + 1) * (M + 1));
      for(var mi = 0; mi < dmap.length; mi++) dmap[mi] = -1;
      var cornerD = function(cx3, cy3){
        var mi2 = cy3 * (M + 1) + cx3;
        if(dmap[mi2] < 0){
          dmap[mi2] = dpos.length / 3;
          var wx3 = cx3 * cw, wz3 = cy3 * ch;
          dpos.push(wx3, d.getHeightAt(wx3, wz3) + 0.4, wz3);
        }
        return dmap[mi2];
      };
      for(var my = 0; my < M; my++){
        for(var mx = 0; mx < M; mx++){
          if(!dmask[my * M + mx]) continue;
          var da = cornerD(mx, my), db = cornerD(mx + 1, my), dc = cornerD(mx, my + 1), dd2 = cornerD(mx + 1, my + 1);
          didx.push(da, dc, db, db, dc, dd2);
        }
      }
      if(!didx.length) return;
      var dgeo = new THREE.BufferGeometry();
      dgeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(dpos), 3));
      dgeo.setIndex(didx);
      var dmat = new THREE.MeshBasicMaterial({ color: colorHex, transparent: true, opacity: opacity,
        depthWrite: false, side: THREE.DoubleSide,
        polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
      var dmesh = new THREE.Mesh(dgeo, dmat);
      dmesh.renderOrder = 994;
      _waterMarkerGroup.add(dmesh);
    }
    var wsz0 = B.getWorldSize();
    if(wsz0 && B.ui && B.ui.toolId === 'dryZone'){
      var dryFull = _rasterDryMask(256, 256, 0, 0, wsz0[0], wsz0[1]);
      if(dryFull) _drapeMask(dryFull, wsz0, 0xd94545, 0.28);
    }
    if(wsz0 && B.ui && B.ui.toolId === 'lakePaint'){
      var tgtId = _targetWaterLayerId();
      var tgtLyr = tgtId != null ? B.layers._stack.find(tgtId) : null;
      var lakeFull = tgtLyr ? _rasterLakeRegion(tgtLyr, 256, 256, 0, 0, wsz0[0], wsz0[1]) : null;
      if(lakeFull) _drapeMask(lakeFull, wsz0, 0x3f8fe8, 0.25);
    }
    d.parentObject3D.add(_waterMarkerGroup);
  }
  function _disposeGroup(g){
    g.traverse(function(o){
      if(o.geometry) o.geometry.dispose();
      if(o.material && o.material.dispose) o.material.dispose();
    });
  }

  //WHO DECIDES WHETHER WATER IS DRAWN. In Water mode the Water panel's Preview checkbox
  //owns the solved surface and the sea sheet is always up (it is what you are authoring
  //against). Everywhere else it is the viewport's "Display water" toggle (View popover),
  //which shows both — so you can sculpt or place objects and see what ends up above or
  //below the waterline. Off by default: a world-sized sheet is noise when you don't want it.
  //It's a viewer preference, not project data, so it lives in localStorage.
  var DISPLAY_WATER_KEY = 'aland.view.displayWater';
  try { B.ui.displayWater = window.localStorage.getItem(DISPLAY_WATER_KEY) === '1'; }
  catch(e){ B.ui.displayWater = false; }
  B.setDisplayWater = function(on){
    B.ui.displayWater = !!on;
    try { window.localStorage.setItem(DISPLAY_WATER_KEY, on ? '1' : '0'); } catch(e){}
    if(B._syncWaterPreviewVisible) B._syncWaterPreviewVisible();
    B._updateSeaPreview();
    if(B.onChange) B.onChange();
  };
  function _inWaterMode(){ return !!(B.ui && B.ui.mode === 'water'); }

  //The project's sea level (settings.water.seaLevelM). null = this world has no sea.
  //Applies live — the plane moves and any shoreline/water-depth layer masks refold —
  //because unlike the height envelope nothing on disk has to be rewritten.
  B.getSeaLevel = function(){ return B._seaLevelM(); };
  B.setSeaLevel = function(m){
    var v = (m == null || m === '' || !isFinite(+m)) ? null : +m;
    var s = Object.assign({}, B.waterSettings() || {});
    if(s.seaLevelM === v || (s.seaLevelM == null && v == null)) return;
    if(v == null) delete s.seaLevelM; else s.seaLevelM = v;
    B.saveWaterSettings(s);
    _syncSeaLevelN();
    B._updateSeaPreview();
    //Only refold what actually reads the waterline.
    var seaMask = function(ref){
      return _gateSpecs(ref).some(function(m){ return m.type === 'water' || m.type === 'shoreline'; });
    };
    var ls = (B.layers && B.layers._stack && B.layers._stack.layers) || [];
    var terr = false, tex = false;
    for(var i = 0; i < ls.length; i++){
      if(ls[i].kind === 'texture'){ if(seaMask(ls[i].maskRef)) tex = true; }
      else if(seaMask(ls[i].maskRef)) terr = true;
    }
    if(terr) _scheduleRecompute();
    if(tex || terr) _scheduleTextureRecompute();
    if(B.onChange) B.onChange();
  };

  //Sea-level preview: one world-sized translucent plane at the project's sea level.
  //Lives BEFORE any solve so "where would the ocean sit" needs no bake.
  var _seaPreviewMesh = null;
  B._updateSeaPreview = function(){
    var d = B.director;
    if(!d || !d.parentObject3D || typeof THREE === 'undefined') return;
    var sea = B._seaLevelM();
    //The plane IS the ocean's preview (round 5: the mesh builder skips ocean cells —
    //the plane∩terrain depth intersection draws a pixel-exact coastline that
    //solve-cell quads never could, and the ocean no longer eats the river preview's
    //vertex budget). Gating: see WHO DECIDES above.
    var show = sea != null && (_inWaterMode() || !!B.ui.displayWater);
    if(!show){ if(_seaPreviewMesh) _seaPreviewMesh.visible = false; return; }
    if(!_seaPreviewMesh){
      var size = B.getWorldSize(); if(!size) return;
      var geo = new THREE.PlaneGeometry(size[0], size[1]);
      var mat = new THREE.MeshBasicMaterial({ color: 0x2e6fb8, transparent: true, opacity: 0.30,
                                              depthWrite: false, side: THREE.DoubleSide,
                                              polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
      _seaPreviewMesh = new THREE.Mesh(geo, mat);
      _seaPreviewMesh.rotation.x = -Math.PI / 2;
      _seaPreviewMesh.position.set(size[0] / 2, 0, size[1] / 2);
      _seaPreviewMesh.renderOrder = 994;
      _seaPreviewMesh.frustumCulled = false;
      d.parentObject3D.add(_seaPreviewMesh);
    }
    _seaPreviewMesh.position.y = +sea;
    _seaPreviewMesh.visible = true;
    _updateSeaPlaneAlpha();
  };

  //Alpha holes in the sea plane: the solved oceanDry field (exact — includes bays
  //dammed off by a painted strip) unioned with the raw painted Dry Zones (live
  //feedback the moment a stroke commits, before any solve). Everywhere else stays
  //alpha 1, so the depth-intersection coastline keeps its pixel-exact edge. 512²
  //RGBA DataTexture (alphaMap reads the green channel; we fill all four).
  var _seaAlphaSolve, _seaAlphaSig;
  function _updateSeaPlaneAlpha(){
    if(!_seaPreviewMesh) return;
    var S = B._waterSolve;
    var ops = _dryZoneOps();
    var dabTotal = 0;
    for(var oi = 0; oi < ops.length; oi++) dabTotal += ((ops[oi].payload || {}).dabs || []).length;
    var sig = ops.length + ':' + dabTotal;
    if(S === _seaAlphaSolve && sig === _seaAlphaSig) return;
    _seaAlphaSolve = S; _seaAlphaSig = sig;
    var mat = _seaPreviewMesh.material;
    var hasDry = !!(S && S.oceanDry) || ops.length > 0;
    if(!hasDry){
      if(mat.alphaMap){ mat.alphaMap.dispose(); mat.alphaMap = null; mat.needsUpdate = true; }
      return;
    }
    var size = B.getWorldSize(); if(!size) return;
    var T = 512;
    var painted = _rasterDryMask(T, T, 0, 0, size[0], size[1]);   //may be null
    var data = new Uint8Array(4 * T * T);
    for(var zi = 0; zi < T; zi++){
      //PlaneGeometry v=0 lands on world z = max after the -π/2 X rotation → flip rows.
      var row = T - 1 - zi;
      for(var tx = 0; tx < T; tx++){
        var a = 255;
        if(painted && painted[zi * T + tx]) a = 0;
        else if(S && S.oceanDry){
          //Box-max the solve's dry field over this texel: a thin dammed channel or
          //painted sliver must survive the downsample.
          var sx0 = Math.floor(tx / T * S.w), sx1 = Math.min(S.w - 1, Math.floor((tx + 1) / T * S.w));
          var sz0 = Math.floor(zi / T * S.h), sz1 = Math.min(S.h - 1, Math.floor((zi + 1) / T * S.h));
          for(var sz2 = sz0; sz2 <= sz1 && a; sz2++){
            for(var sx2 = sx0; sx2 <= sx1; sx2++){
              if(S.oceanDry[sz2 * S.w + sx2]){ a = 0; break; }
            }
          }
        }
        var o4 = 4 * (row * T + tx);
        data[o4] = a; data[o4 + 1] = a; data[o4 + 2] = a; data[o4 + 3] = 255;
      }
    }
    var tex = new THREE.DataTexture(data, T, T, THREE.RGBAFormat);
    tex.magFilter = THREE.LinearFilter; tex.minFilter = THREE.LinearFilter;
    tex.needsUpdate = true;
    if(mat.alphaMap) mat.alphaMap.dispose();
    mat.alphaMap = tex;
    mat.needsUpdate = true;                 //program change when alphaMap toggles on
  }
  //Mode changes gate the sea plane and the solved surface; wrap setMode the same way
  //setToolValues is wrapped.
  if(B.setMode && !B._waterModeWrap){
    B._waterModeWrap = B.setMode;
    B.setMode = function(mode){
      var r = B._waterModeWrap.apply(B, arguments);
      if(B._syncWaterPreviewVisible) B._syncWaterPreviewVisible();
      if(B._updateSeaPreview) B._updateSeaPreview();
      return r;
    };
  }
  //Tool changes re-gate the lake fill patches (Lake tool only — see _syncWaterMarkers).
  if(B.setTool && !B._waterToolWrap){
    B._waterToolWrap = B.setTool;
    B.setTool = function(toolId){
      var r = B._waterToolWrap.apply(B, arguments);
      if(B.ui && B.ui.mode === 'water') _scheduleWaterRecompute();
      return r;
    };
  }

  var _wtrPending = false;
  function _runWaterRecompute(){
    _wtrPending = false;
    if(!B.director || !B.director._ready) return;
    _syncWaterMarkers();
    B._updateSeaPreview();
    if(B.onChange) B.onChange();
  }
  function _scheduleWaterRecompute(){
    if(_wtrPending) return; _wtrPending = true;
    (window.requestAnimationFrame || window.setTimeout)(_runWaterRecompute, 0);
  }
  B._scheduleWaterRecompute = _scheduleWaterRecompute;

  //Lake tool's live level. (Sea level used to be captured here from a Sea Level tool
  //slider; it is a project setting now — B.setSeaLevel.)
  if(B.setToolValues && !B._waterSeaWrap){
    B._waterSeaWrap = B.setToolValues;
    B.setToolValues = function(v){
      //Lake slider: preview the level live on the last-touched lake (rAF-coalesced
      //marker rebuild — no ops filed; clicking the marker commits via retune).
      if(v && v.lakeLevel != null && B.ui && B.ui.mode === 'water' && B._lastLakeIntent){
        if(B._lakeLiveLevel !== v.lakeLevel){ B._lakeLiveLevel = v.lakeLevel; _scheduleWaterRecompute(); }
      }
      return B._waterSeaWrap.apply(B, arguments);
    };
  }
  //Water settings live in the .aland manifest, NOT localStorage. They used to be a
  //global key, which meant a sea level set in one world was inherited by every other
  //one opened afterwards — a regression that multi-project exposed rather than caused.
  //project-file.js seeds from the old key once, for projects that predate the manifest.
  B.waterSettings = function(){ return B.projectSettings('water'); };
  B.saveWaterSettings = function(s){ return B.setProjectSettings('water', s); };

  //BAKE SETTINGS — the panel values a bake reads (lighting/acoustic quality, horizon softness,
  //the sun row, the last insolation recipe), persisted in the .aland as settings.bakes.
  //They used to live only in memory (B.ui.lightingBakeQuality, B.acousticQuality, …), so the
  //panel was right for the session you set them in and Compile Land after a RELOAD quietly
  //baked the defaults instead. The in-memory fields stay the source every bake reads; this only
  //mirrors them to disk and restores them at boot (applyBakeSettings, after the manifest loads).
  //Writes are debounced: two of these are sliders, and a manifest POST per drag frame is silly.
  var _bakeSetPending = null, _bakeSetTimer = null;
  B.bakeSettings = function(){ return B.projectSettings('bakes'); };
  B.setBakeSetting = function(key, value){
    if(B._applyingBakeSettings) return;
    //Before the .aland has loaded, the in-memory manifest is an empty placeholder — writing
    //would save THAT over the real project file. The value still applies in memory.
    if(!B._manifestLoaded) return;
    _bakeSetPending = Object.assign({}, _bakeSetPending || B.bakeSettings());
    _bakeSetPending[key] = value;
    if(_bakeSetTimer) clearTimeout(_bakeSetTimer);
    _bakeSetTimer = setTimeout(function(){
      var v = _bakeSetPending; _bakeSetPending = null; _bakeSetTimer = null;
      B.setProjectSettings('bakes', v);
    }, 400);
  };
  B.applyBakeSettings = function(){
    var s = B.bakeSettings();
    B._applyingBakeSettings = true;
    try {
      if(s.lightingQuality) B.ui.lightingBakeQuality = s.lightingQuality;
      if(s.acousticQuality) B.acousticQuality = s.acousticQuality;
      if(s.insolation) B._lastInsolationParams = s.insolation;
      if(s.horizonSoft != null){
        if(B.setHorizonShadowSoft) B.setHorizonShadowSoft(s.horizonSoft);
        else B._horizonParams.soft = s.horizonSoft;
      }
      if(s.sun && B.setSun) B.setSun(s.sun);
    } finally { B._applyingBakeSettings = false; }
    if(B.onChange) B.onChange();
  };
  B.setLightingBakeQuality = function(q){
    B.ui.lightingBakeQuality = q;
    B.setBakeSetting('lightingQuality', q);
  };
  B.setAcousticQuality = function(q){
    B.acousticQuality = q;
    B.setBakeSetting('acousticQuality', q);
  };

  //The one switch the shallow-water pass hangs on (settings.water.params.lbm). It lives in the
  //project, so it survives a reload and travels with the world; `opts` may be an options object
  //(see WaterFVBake's header) instead of true. It says so out loud, because a pass that stays
  //quiet when it is off is impossible to tell apart from one that is broken.
  B.setShallowWater = function(on, opts){
    var cfg = B.waterSettings() || {};
    var params = Object.assign({}, cfg.params || {});
    if(on) params.lbm = opts || true; else delete params.lbm;
    B.saveWaterSettings(Object.assign({}, cfg, { params: params }));
    var FV = ALand.runtime.terrain && ALand.runtime.terrain.WaterFVBake;
    var d = B.director, renderer = d && d.sceneEl && d.sceneEl.renderer;
    var ready = !!(FV && FV.available(renderer));
    console.log('[a-faraway-land] shallow-water pass ' + (on ? 'ON' : 'off') + ' for this project' +
                (on ? (ready ? ' — Solve Water to use it' : ' — BUT this context has no WebGL2 float render targets, so it will decline') : ''));
    return params.lbm || false;
  };

  //Gather engine intents from the placed markers + the project's sea level. World →
  //solve-grid cells; world-Y meters → normalized heights. Discharge: the Water Source
  //tool's Flow Volume % maps linearly onto 0..10 m³/s (50% default = a healthy creek).
  function _gatherWaterIntents(n, size, vr){
    var vScale = (vr[1] - vr[0]) || 1;
    var toCellX = function(x){ return x / size[0] * n - 0.5; };
    var toCellY = function(z){ return z / size[1] * n - 0.5; };
    var toNorm = function(m){ return (m - vr[0]) / vScale; };
    var intents = { seaLevel: null, lakes: [], sources: [], sinks: [], dryMask: null };
    var sea = B._seaLevelM();
    if(sea != null) intents.seaLevel = toNorm(+sea);
    intents.dryMask = _rasterDryMask(n, n, 0, 0, size[0], size[1]);
    var _lakeRegionCache = {};               //layerId → Uint8Array|null (one raster per layer)
    var plan = _buildWaterPlan();
    for(var p = 0; p < plan.length; p++){
      var insts = plan[p].instances || [];
      for(var i = 0; i < insts.length; i++){
        var it = insts[i];
        if(!it || !it.waterKind) continue;
        if(it.waterKind === 'lake'){
          //A layer with Lake Paint ops makes its lakes PAINTED (region = the paint,
          //rasterized once per layer at solve res — the region is the authority).
          var rlid = plan[p].layerId;
          if(!(rlid in _lakeRegionCache)){
            var rLyr = B.layers._stack.find(rlid);
            _lakeRegionCache[rlid] = rLyr ? _rasterLakeRegion(rLyr, n, n, 0, 0, size[0], size[1]) : null;
          }
          intents.lakes.push({ cx: toCellX(it.x), cy: toCellY(it.z),
                               level: toNorm(it.levelM != null ? it.levelM : 8),
                               region: _lakeRegionCache[rlid] });
        } else if(it.waterKind === 'source'){
          //Cubic Flow Volume curve (round 5: "how do we get rivers of different
          //sizes"): 20% ≈ 0.8 m³/s brook, 50% ≈ 12.5 creek, 100% = 100 m³/s river —
          //width 4·√Q then spans ~3.6 m to 40 m instead of everything being a creek.
          var fv = (it.flowVolume != null ? it.flowVolume : 50) / 100;
          intents.sources.push({ cx: toCellX(it.x), cy: toCellY(it.z), discharge: 100 * fv * fv * fv });
        } else if(it.waterKind === 'sink'){
          intents.sinks.push({ cx: toCellX(it.x), cy: toCellY(it.z),
                               radiusM: it.radiusM || 12, absorb: (it.absorbRate != null ? it.absorbRate : 50) / 100 });
        }
      }
    }
    return intents;
  }
  B._gatherWaterIntents = _gatherWaterIntents;
  B.waterIntentCount = function(){
    var plan = _buildWaterPlan(), c = 0;
    for(var p = 0; p < plan.length; p++) c += (plan[p].instances || []).length;
    return c;
  };

  //Solve Water — the global bake (design call: it's a WORLD bit, not a per-layer
  //recompute). Samples the live composited terrain at native/requested resolution,
  //runs WaterSolve off-thread, parks the fields + metadata on B._waterSolve, refreshes
  //the preview. Returns Promise<stats|null>.
  B.generateWaterSolve = function(params, onProgress){
    if(B._waterSolvePromise){
      console.warn('[a-faraway-land editor] water solve already running — ignoring re-entry');
      return B._waterSolvePromise;
    }
    var d = B.director;
    if(!d || !B._heightReady || !B._heightReady()) return Promise.resolve(null);
    var size = B.getWorldSize(); if(!size) return Promise.resolve(null);
    //Round 11 ("the solve doesn't respect my slider"): the Lake slider previews LIVE
    //on the last-touched lake, but only a marker CLICK committed it — so drag-then-
    //Solve quietly solved the stale level (amber patch at 158, water at the old
    //number). Commit the live level as a normal retune op right before gathering:
    //drag → Solve now just works, and the commit is undoable like any click.
    if(B._lakeLiveLevel != null && B._lastLakeIntent){
      var livePlan = _buildWaterPlan();
      for(var lp = 0; lp < livePlan.length; lp++){
        var lIn = livePlan[lp].instances || [];
        for(var li = 0; li < lIn.length; li++){
          var lInst = lIn[li];
          if(!lInst || lInst.id !== B._lastLakeIntent || lInst.waterKind !== 'lake') continue;
          if(lInst.levelM !== B._lakeLiveLevel){
            var lUpd = Object.assign({}, lInst);
            lUpd.levelM = B._lakeLiveLevel;
            B._updateWaterIntent(livePlan[lp].layerId, lUpd);
          }
          lp = livePlan.length; break;
        }
      }
    }
    params = params || {};
    var n = (params.resolution | 0) || B.nativeBakeResolution();
    //CHANNEL CARVING (WaterSolve.carveChannels). An interactive Solve carves: it solves on the
    //ground WITHOUT the current Channels layer, derives the bed those rivers cut, replaces the
    //Channels layer with it, and solves again on the carved ground (the carve is a fixed point
    //of that second solve). The Bake & Export refresh passes carve:false — its height tiles are
    //already written, so it must solve the terrain as exported, which already holds the carve.
    var carve = params.carve !== false;
    var channelLayers = _channelLayers();
    var vrOk = !!(d.mapJson && d.mapJson.bounds &&
                  (d.mapJson.bounds.heightEncoding || d.mapJson.bounds.verticalRange));
    if(!vrOk) console.warn('[a-faraway-land editor] water solve: map.json has no bounds.heightEncoding — ' +
                           'levels, depths and river physics will be WRONG (vertical scale defaults to 1 m).');
    var vr = ALand.core.heightEncoding(d.mapJson);
    var vScale = (vr[1] - vr[0]) || 1;
    var geom = { spacingWorld: size[0] / n, vScale: vScale };
    var intents = _gatherWaterIntents(n, size, vr);
    var engineParams = Object.assign({}, B.waterSettings().params || {}, params.params || {});
    if(engineParams.carveChannels === false) carve = false;

    var simProgress = onProgress ? function(frac, phase){ onProgress(0.15 + 0.85 * frac, phase); } : null;
    var p = B.sampleHeightGridUniform(n, onProgress ? function(frac){ onProgress(frac * 0.15, 'sampling'); } : null)
      .then(function(grid){
        if(!grid){ console.warn('[a-faraway-land editor] water solve: no height sampled (terrain not streamed?)'); return null; }
        if(carve) _subtractChannels(grid, n, channelLayers);
        if(carve && engineParams.lbm && ALand.runtime.terrain && ALand.runtime.terrain.WaterCarveLoop) return _runCarveLoop(grid);
        return _runSolve(grid);
      });
    p = p.then(function(r){ B._waterSolvePromise = null; return r; },
               function(e){ B._waterSolvePromise = null; throw e; });
    B._waterSolvePromise = p;
    return p;

    //MILESTONE 3: the shallow-water pass (WaterFVBake). It sits between the D8 result and the
    //park, takes D8's fields as its initial state and hands back the same arrays in the same
    //units, so nothing downstream — preview, export, tiles, a-water — knows it ran. Behind
    //`settings.water.params.lbm`; without the flag, or without a GPU, this resolves untouched.
    //`bedGrid` is the grid the solve ACTUALLY ran on, which is the carved one when carving.
    //`inLoop`: a round of the carve loop, which reports its own progress and its own spill (an
    //early round spilling 5x is what the loop is there to fix, not something to warn about).
    function _refineFV(m, bedGrid, inLoop){
      var FV = ALand.runtime.terrain && ALand.runtime.terrain.WaterFVBake;
      var d2 = B.director, renderer = d2 && d2.sceneEl && d2.sceneEl.renderer;
      if(!engineParams.lbm) return Promise.resolve(m);        //off by default; stays quiet
      if(!FV){ console.warn('[a-faraway-land] settings.water.params.lbm is set but WaterFVBake is not loaded'); return Promise.resolve(m); }
      if(!bedGrid){ console.warn('[a-faraway-land] shallow-water pass skipped: the solve returned no bed grid'); return Promise.resolve(m); }
      console.log('[a-faraway-land] shallow water: solving (' + n + '\u00b2 grid)\u2026');
      var solve = { level: m.level, depth: m.depth, velX: m.velX, velZ: m.velZ,
                    energy: m.energy, type: m.waterType || m.type };
      var fvParams = engineParams;
      if(inLoop){
        fvParams = Object.assign({}, engineParams, {
          lbm: Object.assign({}, typeof engineParams.lbm === 'object' ? engineParams.lbm : {}, { spillWarn: Infinity }) });
      }
      return FV.refine({
        grid: bedGrid, w: n, h: n, geom: geom, solve: solve, intents: intents,
        params: fvParams, renderer: renderer,
        onProgress: (onProgress && !inLoop) ? function(f, phase){ onProgress(f, phase || 'shallow water'); } : null
      }).then(function(st){
        if(st){
          m.fvStats = st;
          if(m.stats){ m.stats.fv = st; m.stats.wetCells = st.wetAfter + (m.stats.wetCells - st.wetBefore); }
          console.log('[a-faraway-land] shallow water: ' + st.boxes.length + ' domain(s)' +
                      (st.grown ? ' (' + st.grown + ' grown to hold the spill)' : '') + ', ' +
                      st.wetBefore + ' -> ' + st.wetAfter + ' wet cells (spill ' + st.spillRatio + 'x), ' +
                      (st.ms / 1000).toFixed(1) + ' s, converged ' + st.converged);
        }
        return m;
      }, function(err){
        console.error('[a-faraway-land] shallow-water pass failed — keeping the D8 solve:', err);
        return m;
      });
    }
    function _park(m){
      if(carve && m.carveDelta) _commitChannels(m.carveDelta, m.carveStats, m.fallSites);
      //FALL SITES (carveChannels 1c): each segment that drops over a carved site's lip carries
      //it to the export. A carving solve made them just now; the Bake & Export refresh
      //(carve:false) solves the ground as exported, so it reads them back from the Channels
      //layer that carved them (they live and die with it).
      var Ssv = ALand.runtime.terrain && ALand.runtime.terrain.WaterSolve;
      var sites = carve ? (m.fallSites || []) : _savedFallSites();
      if(Ssv && Ssv.attachFallSites){
        var hit = Ssv.attachFallSites(m.waterfalls, sites, geom.spacingWorld);
        if(sites.length) console.log('[a-faraway-land] fall sites: ' + sites.length + ' carved, ' + hit + ' of ' +
                                     (m.waterfalls || []).length + ' waterfalls drop over one');
      }
      B._waterSolve = {
        level: m.level, depth: m.depth, velX: m.velX, velZ: m.velZ,
        //worker messages carry the per-cell type as `waterType` (a `type` key would
        //collide with the message discriminator); the inline path keeps `type`.
        energy: m.energy, type: m.waterType || m.type, discharge: m.discharge,
        oceanDry: m.oceanDry || null,
        //Per-cell body id (-1 = none: rivers and creeks). The export writes it to
        //waterClass.B; FV leaves it alone (its extra wet cells read as no body).
        body: m.body || null,
        bodies: m.bodies, waterfalls: m.waterfalls, fallSites: sites, stats: m.stats,
        w: m.w, h: m.h, worldX: size[0], worldZ: size[1],
        vr: vr, vScale: vScale, seaLevel: intents.seaLevel,
        intentCounts: { lakes: intents.lakes.length, sources: intents.sources.length, sinks: intents.sinks.length }
      };
      B._updateWaterPreview();
      B._updateSeaPreview();     //solved ocean now stands in for the slider sheet
      if(B.onChange) B.onChange();
      return m.stats;
    }
    function _runSolve(grid){
      if(typeof Worker === 'undefined') return _runInline(grid);
      return _workerSolve(grid, carve, false, simProgress, carve ? null : _savedFallSites()).then(function(m){
        if(m === 'inline') return _runInline(grid);
        return m ? _refineFV(m, m.bed).then(_park) : null;
      });
    }
    //One D8 solve in the worker. Resolves to its done message, null on failure, or 'inline' when
    //no worker could be spawned. `grid` is transferred (the caller loses it).
    function _workerSolve(grid, carveIt, routing, progress, fallSites){
      return new Promise(function(resolve){
        var worker;
        try { worker = new Worker('/editor/src/water-solve-worker.js'); }
        catch(err){ console.warn('[a-faraway-land editor] water worker spawn failed, running inline:', err); resolve('inline'); return; }
        worker.onmessage = function(ev){
          var m = ev.data || {};
          if(m.type === 'progress'){ if(progress) progress(m.frac, m.phase); return; }
          if(m.type === 'error'){ console.error('[a-faraway-land editor] water solve failed:', m.message); worker.terminate(); resolve(null); return; }
          if(m.type === 'done'){ worker.terminate(); resolve(m); }
        };
        worker.onerror = function(err){ console.error('[a-faraway-land editor] water worker error:', err.message); worker.terminate(); resolve(null); };
        //The loop solves several times, so the dry mask goes as a copy: transferring it would
        //leave the next round without one.
        var sendIntents = intents;
        if(intents.dryMask && routing) sendIntents = Object.assign({}, intents, { dryMask: intents.dryMask.slice() });
        var transfers = [grid.buffer];
        if(sendIntents.dryMask) transfers.push(sendIntents.dryMask.buffer);
        worker.postMessage({ cmd: 'solve', grid: grid, w: n, h: n, geom: geom, intents: sendIntents, params: engineParams,
                             carve: carveIt, routing: routing, fallSites: fallSites || null }, transfers);
      });
    }
    //THE CARVE LOOP (WaterCarveLoop.js). With the shallow-water pass on, the carve has to hold
    //ITS water, not D8's: carve, solve the shallow water, wall off (or keep as a side channel)
    //whatever leaves the channel, and again, and ship the round that holds best. D8 runs in the
    //worker each round; the loop itself and the shallow water run here. One Channels layer lands
    //at the end, carrying the whole delta (carve, pools and walls).
    function _runCarveLoop(grid){
      var Loop = ALand.runtime.terrain.WaterCarveLoop;
      var Solve = ALand.runtime.terrain.WaterSolve;
      var solveD8 = function(g, fallSites){
        var copy = g.slice();                     //the loop keeps its grids; the worker takes a copy
        if(typeof Worker === 'undefined') return Promise.resolve(Solve.run({ grid: copy, w: n, h: n, geom: geom, intents: intents, params: engineParams, fallSites: fallSites }));
        return _workerSolve(copy, false, true, null, fallSites).then(function(m){
          if(m === 'inline') return Solve.run({ grid: g.slice(), w: n, h: n, geom: geom, intents: intents, params: engineParams, fallSites: fallSites });
          if(!m) throw new Error('the D8 solve failed');
          return m;
        });
      };
      return Loop.run({
        grid: grid, w: n, h: n, geom: geom, intents: intents, params: engineParams,
        solveD8: solveD8,
        refineFV: function(bed, m){ return _refineFV(m, bed, true).then(function(mm){ return mm.fvStats || null; }); },
        onProgress: simProgress,
        log: function(line){ console.log(line); }
      }).then(function(out){
        var m = out.solve;
        m.carveDelta = out.carveDelta; m.carveStats = out.carveStats; m.fallSites = out.fallSites;
        if(isFinite(out.carveStats.loopSpill) && out.carveStats.loopSpill > 2.5)
          console.warn('[a-faraway-land] carve loop: the best round still wets ' + out.carveStats.loopSpill.toFixed(2) +
                       'x the ground D8 predicted. Lower the sources, or raise carveIterations.');
        return _park(m);
      }, function(err){
        console.error('[a-faraway-land] carve loop failed, falling back to a plain carve:', err);
        return _runSolve(grid);
      });
    }
    function _runInline(grid){
      var Solve = ALand.runtime.terrain && ALand.runtime.terrain.WaterSolve;
      if(!Solve){ console.warn('[a-faraway-land editor] WaterSolve not loaded'); return null; }
      var res = Solve.run({ grid: grid, w: n, h: n, geom: geom, intents: intents, params: engineParams, onProgress: simProgress,
                            fallSites: carve ? null : _savedFallSites() });
      if(!carve) return _refineFV(res, grid).then(_park);
      var c = Solve.carveChannels({ grid: grid, w: n, h: n, geom: geom, params: engineParams, solve: res });
      var carved = new Float32Array(grid.length);
      for(var ci = 0; ci < carved.length; ci++){ var cv = grid[ci] + c.delta[ci]; carved[ci] = cv < 0 ? 0 : (cv > 1 ? 1 : cv); }
      var res2 = Solve.run({ grid: carved, w: n, h: n, geom: geom, intents: intents, params: engineParams, onProgress: simProgress,
                             fallSites: c.fallSites });
      res2.carveDelta = c.delta; res2.carveStats = c.stats; res2.fallSites = c.fallSites;
      return _refineFV(res2, carved).then(_park);
    }
    //Every visible-or-not terrain layer holding a Channels bake op, with its asset.
    function _channelLayers(){
      var out = [], ls = B.layers._stack.layers;
      for(var i = 0; i < ls.length; i++){
        var l = ls[i];
        if(l.kind !== 'terrain' || !l.opLog || !l.opLog.ops) continue;
        for(var j = 0; j < l.opLog.ops.length; j++){
          var op = l.opLog.ops[j];
          if(op && op.kind === 'bake' && op.toolId === 'channels' && op.payload){
            out.push({ layer: l, op: op, asset: B._bakeAssets ? B._bakeAssets[op.payload.bakeId] : null });
          }
        }
      }
      return out;
    }
    //The sampled grid includes the current carve; take it back out so re-solving never deepens
    //the channels. BILINEAR, the way the terrain applied it (LayerReplay.applyBakeAssetToTile:
    //cell centres at (i + 0.5) / n, bilinear at LOD 0). This used to take the NEAREST cell, which
    //agrees with that only when the carve was made at the solve's own resolution: a 2048 carve
    //taken out of a 4096 solve left ridges and grooves decimetres high along both edges of every
    //old channel, and the shallow water ran down them as side streams beside each river (the
    //"triplets", island-sholes 2026-09-22).
    function _subtractChannels(grid, gn, layers){
      for(var k = 0; k < layers.length; k++){
        var a = layers[k].asset, l = layers[k].layer;
        if(!a || !a.delta || l.visible === false) continue;
        var op = (l.opacity != null ? l.opacity : 1);
        var aw = a.w, ah = a.h, D = a.delta;
        for(var y = 0; y < gn; y++){
          var fy = (y + 0.5) / gn * ah - 0.5;
          if(fy < 0) fy = 0; else if(fy > ah - 1) fy = ah - 1;
          var y0 = fy | 0, y1 = y0 < ah - 1 ? y0 + 1 : y0, ty = fy - y0;
          for(var x = 0; x < gn; x++){
            var fx = (x + 0.5) / gn * aw - 0.5;
            if(fx < 0) fx = 0; else if(fx > aw - 1) fx = aw - 1;
            var x0 = fx | 0, x1 = x0 < aw - 1 ? x0 + 1 : x0, tx = fx - x0;
            var v = (D[y0 * aw + x0] * (1 - tx) + D[y0 * aw + x1] * tx) * (1 - ty)
                  + (D[y1 * aw + x0] * (1 - tx) + D[y1 * aw + x1] * tx) * ty;
            grid[y * gn + x] -= op * v;
          }
        }
      }
    }
    //The fall sites the visible Channels layer was carved with, at this solve's resolution.
    function _savedFallSites(){
      var Ssv = ALand.runtime.terrain.WaterSolve;
      for(var k = 0; k < channelLayers.length; k++){
        var cl = channelLayers[k], pl = cl.op && cl.op.payload;
        if(cl.layer.visible === false || !pl || !pl.fallSites) continue;
        return Ssv.rescaleFallSites(pl.fallSites, pl.resolution || n, n);
      }
      return [];
    }
    //Replace the Channels layer with this solve's carve and re-fold the terrain.
    function _commitChannels(delta, stats, fallSites){
      for(var k = 0; k < channelLayers.length; k++) B.layers.deleteLayer(channelLayers[k].layer.id);
      var bakeId = _storeBakeAsset(delta, n, size);
      B.layers.addContentLayerWithOp('Channels', function(lid){
        return L.Operation({
          layerId: lid, kind: 'bake', toolId: 'channels', params: {},
          payload: { bakeId: bakeId, resolution: n, worldX: size[0], worldZ: size[1], fallSites: fallSites || [] }
        });
      });
      if(stats) console.log('[a-faraway-land editor] channels carved: ' + stats.carvedCells + ' cut / ' + stats.raisedCells +
        ' raised cells, deepest cut ' + stats.maxCutM.toFixed(2) + ' m, highest fill ' + stats.maxFillM.toFixed(2) + ' m');
      _afterDeltaCommit();
    }
  };

  //Water is a DERIVED field like insolation/acoustics: terrain sculpts stale it, so a
  //full Bake & Export re-solves before exporting (no-op for worlds with no water intents
  //and no sea level). Returns Promise<bool ran>.
  B.refreshWaterForBake = function(){
    var hasSea = B._seaLevelM() != null;
    if(!hasSea && !B.waterIntentCount() && !B._waterSolve) return Promise.resolve(false);
    //carve:false — the height tiles are already exported (see generateWaterSolve's note).
    //AT THE LAST SOLVE'S RESOLUTION. This used to re-solve at native (4096 on island-sholes)
    //while Solve Water ran at the panel's 2048: the carve loop's walls and pools, placed for a
    //2 m grid, then met a different routing and an unlooped shallow-water pass, and the tiles
    //shipped the spill the loop had removed (2026-09-22). One resolution end to end: raise
    //Solve Water's resolution to get a native bake, and the loop runs there too.
    var res = (B._waterSolve && B._waterSolve.w) || (B.waterSettings() || {}).resolution || 2048;
    return B.generateWaterSolve({ carve: false, resolution: res }, null).then(function(r){ return !!r; });
  };

  //Viewport preview: one translucent surface mesh built from the solved level field at
  //a decimated resolution (≤512 cells per side; vertices only where wet, so cost scales
  //with water area, not world area — and rivers a few cells wide survive decimation).
  //This is a preview; the shader-quality water is a-water's job. Wet cells become quads
  //at their surface height, tinted by energy (deep blue → white-water). Rebuilt on every
  //solve; toggleable.
  var _waterPreviewMesh = null;
  B.ui.waterPreview = (B.ui.waterPreview !== false);
  function _waterPreviewVisible(){ return _inWaterMode() ? !!B.ui.waterPreview : !!B.ui.displayWater; }
  B._syncWaterPreviewVisible = function(){
    var on = _waterPreviewVisible();
    if(_waterPreviewMesh) _waterPreviewMesh.visible = on;
    else if(on && B._waterSolve) B._updateWaterPreview();
  };
  B.setWaterPreview = function(on){
    B.ui.waterPreview = !!on;
    B._syncWaterPreviewVisible();
    B._updateSeaPreview();
  };
  B._updateWaterPreview = function(){
    var d = B.director, S = B._waterSolve;
    if(!d || !d.parentObject3D || typeof THREE === 'undefined') return;
    if(_waterPreviewMesh){
      d.parentObject3D.remove(_waterPreviewMesh);
      _waterPreviewMesh.geometry.dispose();
      [].concat(_waterPreviewMesh.material).forEach(function(m){ m.dispose(); });
      _waterPreviewMesh = null;
    }
    if(!S || !S.stats || !S.stats.wetCells) return;
    //OCEAN CELLS ARE NOT MESHED: the sea-level plane stands in for the ocean body
    //(see _updateSeaPreview) — its depth intersection with terrain IS the coastline,
    //exact at render precision. Everything else (rivers, lakes) meshes here, and the
    //vertex budget below counts only those cells, so a flooded world no longer drags
    //the rivers down to coarse steps (round 5's "chunky at 4096").
    var OCEAN_T = 0;                          //WaterSolve DEFAULTS.typeOcean
    var nonOcean = 0, nAll = S.w * S.h;
    for(var pi = 0; pi < nAll; pi++){ if(S.depth[pi] > 0 && S.type[pi] !== OCEAN_T) nonOcean++; }
    if(!nonOcean) return;                     //ocean-only world: the plane is the whole preview
    //Adaptive decimation: vertex cost scales with meshed wet cells (≈ cells/step²), so
    //a couple of small ponds render at FULL solve resolution (step 1 — a 3-cell pond
    //survives) while a river-laced world coarsens itself to stay ~≤250k verts.
    var step = Math.max(1, Math.ceil(Math.sqrt(nonOcean / 250000)));
    var gw = Math.floor(S.w / step), gh = Math.floor(S.h / step);
    var vr0 = S.vr[0], vScale = S.vScale;
    var sx = S.worldX / S.w, sz = S.worldZ / S.h;
    //Wet mask, then a 1-cell dilation ring: quads render when ANY corner is truly wet,
    //with the dry ring corners lifted to their wettest neighbour's level — so a
    //one-cell river still draws and every shoreline runs to the bank instead of
    //stopping a cell short (the "can't tell what the river width is" fix).
    var i, x, y, k;
    var wetM = new Uint8Array(gw * gh);
    var mov = new Uint8Array(gw * gh);    //moving water (rivers) — still water is EXACT zero vel
    var lvl = new Float32Array(gw * gh), eng = new Float32Array(gw * gh);
    for(y = 0; y < gh; y++){
      for(x = 0; x < gw; x++){
        var si = (y * step) * S.w + (x * step);
        k = y * gw + x;
        if(S.depth[si] > 0 && S.type[si] !== OCEAN_T){   //ocean = the sea plane's job
          wetM[k] = 1; lvl[k] = S.level[si]; eng[k] = S.energy[si];
          if(S.velX[si] !== 0 || S.velZ[si] !== 0) mov[k] = 1;
        }
      }
    }
    var vert = new Uint8Array(gw * gh);   //wet ∪ dilation ring gets a vertex
    var nbr = new Int32Array(gw * gh);    //ring vert → its wettest neighbour (shoreline snap target)
    var ringCount = 0;
    for(i = 0; i < nbr.length; i++) nbr[i] = -1;
    for(y = 0; y < gh; y++){
      for(x = 0; x < gw; x++){
        k = y * gw + x;
        if(wetM[k]){ vert[k] = 1; continue; }
        var bestL = -1, bestE = 0, bestN = -1, bestMov = 0;
        for(var dy = -1; dy <= 1; dy++){
          for(var dx = -1; dx <= 1; dx++){
            var nx = x + dx, ny = y + dy;
            if(nx < 0 || nx >= gw || ny < 0 || ny >= gh) continue;
            var nk = ny * gw + nx;
            if(wetM[nk] && lvl[nk] > bestL){ bestL = lvl[nk]; bestE = eng[nk]; bestN = nk; bestMov = mov[nk]; }
          }
        }
        if(bestL >= 0){ vert[k] = 1; lvl[k] = bestL; eng[k] = bestE; nbr[k] = bestN; mov[k] = bestMov; ringCount++; }
      }
    }
    //Round-3 shoreline fix: snap STILL-water ring verts to the true waterline (bisect
    //the live heightfield between the dry vert and its wet neighbour) so lake/ocean
    //shores stop stair-stepping at solve resolution. Skipped when the shore is huge —
    //the budget keeps a world-sized coast from stalling the rebuild.
    var snapShore = ringCount <= 40000;
    var lift = 0.15;
    var pos = [], col = [], idx = [], map = new Int32Array(gw * gh);
    for(i = 0; i < map.length; i++) map[i] = -1;
    for(y = 0; y < gh; y++){
      for(x = 0; x < gw; x++){
        k = y * gw + x;
        if(!vert[k]) continue;
        var e = eng[k];
        var wx = (x * step + 0.5) * sx, wz = (y * step + 0.5) * sz;
        var levelY = vr0 + lvl[k] * vScale;
        var yOut = levelY + lift;
        //Ring verts (shorelines AND river banks) snap laterally to the true waterline —
        //bisect the live heightfield toward the wet neighbour — so wet edges follow the
        //real contour instead of stair-stepping at solve cells.
        //STILL water skips all of this and sits exactly AT its level: its ring verts stay on the
        //dry cell centres and the terrain's depth test cuts the waterline, like the sea plane.
        //Snapped + lifted, the shore vert sat where ground == level but was drawn `lift` above
        //it, so every lake edge hovered 15 cm over the bank however deep the lake was, and on
        //flat ground that read as metres of sheet floating in the air (2026-09-17).
        if(!mov[k]) yOut = levelY;
        else if(nbr[k] >= 0 && snapShore){
          var g0 = d.getHeightAt(wx, wz);
          if(g0 > levelY){
            var nk2 = nbr[k];
            var wxN = ((nk2 % gw) * step + 0.5) * sx, wzN = (((nk2 - nk2 % gw) / gw) * step + 0.5) * sz;
            var lo = 0, hi = 1;   //0 = dry vert, 1 = wet neighbour's centre
            for(var it = 0; it < 4; it++){
              var mid = (lo + hi) * 0.5;
              if(d.getHeightAt(wx + (wxN - wx) * mid, wz + (wzN - wz) * mid) > levelY) lo = mid; else hi = mid;
            }
            var t = (lo + hi) * 0.5;
            wx += (wxN - wx) * t; wz += (wzN - wz) * t;
          }
        }
        if(mov[k]){
          //Rivers hug the ground until the carve pass lands: on steep reaches the
          //stamped surface (and a ring vert's UPSTREAM neighbour level) sits below the
          //local bed — clamp rather than draw the water underground. Still water is
          //exempt: lifting a lake's ring vert up a cliff bank would drape the surface
          //over the wall.
          var gY = d.getHeightAt(wx, wz);
          if(yOut < gY + lift) yOut = gY + lift;
          //A ring vert sits on a DRY cell. Where that ground is below the water beside it
          //(a bank the water is not held by), carrying the wet level out to it hung a sheet
          //in the air over the lower ground, metres of it on steep banks (2026-09-18). Put it
          //on its own ground, so the edge quad slopes down to the bank.
          if(nbr[k] >= 0) yOut = gY + lift;
        }
        map[k] = pos.length / 3;
        pos.push(wx, yOut, wz);
        //deep-water blue → aerated white by energy
        col.push(0.15 + 0.75 * e, 0.35 + 0.55 * e, 0.65 + 0.3 * e);
      }
    }
    //Quads split by kind: any moving corner → the river group (lifted, depth-offset), else the
    //still group, drawn at its true level with no offset so the terrain clips the shore.
    var idxStill = [];
    for(y = 0; y < gh - 1; y++){
      for(x = 0; x < gw - 1; x++){
        k = y * gw + x;
        var a = map[k], b = map[k + 1], c = map[k + gw], e2 = map[k + gw + 1];
        if(a < 0 || b < 0 || c < 0 || e2 < 0) continue;
        if(!(wetM[k] || wetM[k + 1] || wetM[k + gw] || wetM[k + gw + 1])) continue;   //ring-only quad = no water
        if(mov[k] || mov[k + 1] || mov[k + gw] || mov[k + gw + 1]) idx.push(a, c, b, b, c, e2);
        else idxStill.push(a, c, b, b, c, e2);
      }
    }
    //Waterfall cascades: the flat field can't show a fall (its cells are a cliff face),
    //so each solved segment gets a white ribbon from lip to plunge pool — round 5's
    //"I made sharp drops and can't tell if falls form" (they do; now they're visible).
    var falls = S.waterfalls || [];
    for(i = 0; i < falls.length; i++){
      var f = falls[i];
      var fx0 = (f.cx0 + 0.5) * sx, fz0 = (f.cy0 + 0.5) * sz;
      var fx1 = (f.cx1 + 0.5) * sx, fz1 = (f.cy1 + 0.5) * sz;
      var fy0 = vr0 + f.h0 * vScale + 0.3, fy1 = vr0 + f.h1 * vScale + 0.3;
      var fdx = fx1 - fx0, fdz = fz1 - fz0;
      var flen = Math.sqrt(fdx * fdx + fdz * fdz);
      var px = flen > 1e-6 ? -fdz / flen : 1, pz = flen > 1e-6 ? fdx / flen : 0;   //across the fall
      var hw = Math.max(1.5, (f.widthM || 2) * 0.5);
      if(f.site){
        //a carved site: the ribbon runs from its straight lip (full wet width, square to the
        //reach) to its pool, so the canonical shape can be checked by eye before any export
        var t = f.site;
        fx0 = (t.x + 0.5) * sx; fz0 = (t.y + 0.5) * sz; fy0 = vr0 + t.level * vScale + 0.3;
        fx1 = (t.pool.x + 0.5) * sx; fz1 = (t.pool.y + 0.5) * sz; fy1 = vr0 + t.pool.level * vScale + 0.3;
        px = -t.fy; pz = t.fx; hw = t.halfW;
      }
      var base = pos.length / 3;
      pos.push(fx0 + px * hw, fy0, fz0 + pz * hw,  fx0 - px * hw, fy0, fz0 - pz * hw,
               fx1 + px * hw, fy1, fz1 + pz * hw,  fx1 - px * hw, fy1, fz1 - pz * hw);
      for(var fc = 0; fc < 4; fc++){
        if(f.site) col.push(0.80, 1.0, 0.90);                                        //carved site: mint
        else col.push(0.94, 0.97, 1.0);                                              //aerated white
      }
      idx.push(base, base + 2, base + 1,  base + 1, base + 2, base + 3);
    }
    if(!idx.length && !idxStill.length) return;
    var geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
    geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(col), 3));
    geo.setIndex(idxStill.concat(idx));
    geo.addGroup(0, idxStill.length, 0);
    geo.addGroup(idxStill.length, idx.length, 1);
    //Rivers: polygonOffset pulls the surface toward the camera in DEPTH only — the geometric
    //lift can stay small without the far-distance shimmer against coplanar terrain. Still
    //water has no offset: at a grazing view the factor term pushed lake edges through the bank.
    var matStill = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.55,
                                                 depthWrite: false, side: THREE.DoubleSide });
    var mat = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.55,
                                            depthWrite: false, side: THREE.DoubleSide,
                                            polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
    _waterPreviewMesh = new THREE.Mesh(geo, [matStill, mat]);
    _waterPreviewMesh.name = 'water-solve-preview';
    _waterPreviewMesh.renderOrder = 995;
    _waterPreviewMesh.frustumCulled = false;
    _waterPreviewMesh.visible = _waterPreviewVisible();
    d.parentObject3D.add(_waterPreviewMesh);
  };

  //The sound layer a placement should file under: the active layer if it's a sound layer,
  //else the first sound layer in the stack (so an emitter always has a home).
  function _targetSoundLayerId(){
    var id = _targetLayerId();
    var l = id ? B.layers._stack.find(id) : null;
    if(l && l.kind === 'sound') return id;
    var ls = B.layers._stack.layers;
    for(var i = 0; i < ls.length; i++) if(ls[i].kind === 'sound') return ls[i].id;
    return null;
  }

  //File emitter placements: append a 'place' op + recompute (mirrors B._placeObjects).
  B._placeEmitter = function(instance){ return instance ? B._placeEmitters([instance], 'place') : false; };
  B._placeEmitters = function(instances, toolId){
    var layerId = _targetSoundLayerId();
    if(layerId == null || !instances || !instances.length) return false;
    var op = L.Operation({ layerId: layerId, kind: 'place', toolId: toolId || 'place', payload: { instances: instances } });
    B.layers.recordStroke(layerId, op);
    _foldSoundLayer(B.layers._stack.find(layerId));
    if(B.layers._bump) B.layers._bump();
    _scheduleSoundRecompute();
    if(B.onChange) B.onChange();
    return true;
  };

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
    var plan = _buildSoundPlan(), md = maxDist || 4, best = null, bestD = md * md;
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
  B._soundInstancesByIds = function(layerId, ids){
    var layer = layerId != null ? B.layers._stack.find(layerId) : null;
    if(!layer || !ids || !ids.length) return [];
    var insts = _foldSoundLayer(layer), set = {}, out = [];
    for(var i = 0; i < ids.length; i++) set[ids[i]] = 1;
    for(var j = 0; j < insts.length; j++) if(set[insts[j].id]) out.push(insts[j]);
    return out;
  };

  //File a non-destructive transform (dx/dz about a pivot — ObjectCompositor.applyXform) of
  //the given emitters as ONE 'xform' op on their layer. Mirrors B._fileObjectTransform.
  B._fileSoundTransform = function(layerId, payload){
    if(layerId == null || !payload || !payload.ids || !payload.ids.length) return false;
    var op = L.Operation({ layerId: layerId, kind: 'xform', toolId: 'transform', payload: payload });
    B.layers.recordStroke(layerId, op);
    _foldSoundLayer(B.layers._stack.find(layerId));
    if(B.layers._bump) B.layers._bump();
    _scheduleSoundRecompute();
    if(B.onChange) B.onChange();
    return true;
  };

  //Re-place patched clones (SAME ids → fold replaces them) — for per-instance edits that
  //aren't an affine delta, i.e. dragging one line NODE. Mirrors B._patchObjects.
  B._patchSoundInstances = function(layerId, ids, patch){
    var src = B._soundInstancesByIds(layerId, ids);
    if(!src.length) return false;
    var out = [];
    for(var i = 0; i < src.length; i++){
      var c = {}; for(var k in src[i]) if(src[i].hasOwnProperty(k)) c[k] = src[i][k];
      patch(c);
      out.push(c);
    }
    var op = L.Operation({ layerId: layerId, kind: 'place', toolId: 'edit', payload: { instances: out } });
    B.layers.recordStroke(layerId, op);
    _foldSoundLayer(B.layers._stack.find(layerId));
    if(B.layers._bump) B.layers._bump();
    _scheduleSoundRecompute();
    if(B.onChange) B.onChange();
    return true;
  };

  //Delete emitters by id (Delete/Backspace on the sound selection). Same 'erase' op as objects.
  B._deleteSoundByIds = function(layerId, ids){
    if(layerId == null || !ids || !ids.length) return 0;
    var op = L.Operation({ layerId: layerId, kind: 'erase', toolId: 'delete', payload: { removedIds: ids.slice() } });
    B.layers.recordStroke(layerId, op);
    _foldSoundLayer(B.layers._stack.find(layerId));
    if(B.layers._bump) B.layers._bump();
    _scheduleSoundRecompute();
    if(B.onChange) B.onChange();
    return ids.length;
  };

  //File a cross-layer transform: one 'xform' op per layer touched, same delta with ids scoped
  //to that layer (items = [{layerId,id}]). The gesture engine and the Sound inspector both
  //commit through here.
  B._fileSoundTransformItems = function(items, payload){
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
  B._deleteSoundItems = function(items){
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
      var src = B._soundInstancesByIds(layerId, order[i].ids);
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
      _foldSoundLayer(B.layers._stack.find(layerId));
    }
    if(B.layers._bump) B.layers._bump();
    _scheduleSoundRecompute();
    if(B.onChange) B.onChange();
    return newItems;
  };

  //Items ([{layerId,id}]) of every visible sound layer's emitters inside a SELECTION descriptor
  //(the sound analogue of B._objectIdsInSelection — spans layers, like picking). Points and
  //listeners match on their anchor; a line matches if ANY control node falls inside.
  B._soundItemsInSelection = function(desc){
    if(!desc) return [];
    var SM = ALand.runtime.tools.SelectionMask;
    var plan = _buildSoundPlan(), out = [];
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
  B._previewSoundTransform = function(items, patchOrXform){
    if(!B.director || !B.director._ready) return;
    var plan = _buildSoundPlan(), byLayer = {};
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
    if(ALand.runtime.EmitterGizmos) ALand.runtime.EmitterGizmos.recompute(B.director, plan, _soundGizmoOpts());
  };
  B._endSoundTransformPreview = function(){ _runSoundRecompute(); };

  //--- light selection + editing (the sound machinery, light-flavored) ----------
  //Lights ride the SAME ObjectCompositor op log, so every seam below is the sound
  //family with fold/recompute swapped — see the sound block above for the design
  //notes (cross-layer picking, per-layer op filing, preview-vs-commit).

  function _targetLightingLayerId(){
    var id = _targetLayerId();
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
    _foldLightingLayer(B.layers._stack.find(layerId));
    if(B.layers._bump) B.layers._bump();
    _scheduleLightingRecompute();
    if(B.onChange) B.onChange();
    return true;
  };

  //Nearest light to a world point within maxDist metres, across visible lighting layers
  //(the ground-hit fallback; the primary pick is the gizmo raycast in bridge.js).
  B._lightIdAt = function(wx, wz, maxDist){
    var plan = _buildLightingPlan(), md = maxDist || 4, best = null, bestD = md * md;
    for(var p = 0; p < plan.length; p++){
      var insts = plan[p].instances || [];
      for(var i = 0; i < insts.length; i++){
        var dx = insts[i].x - wx, dz = insts[i].z - wz, d = dx * dx + dz * dz;
        if(d < bestD){ bestD = d; best = { layerId: plan[p].layerId, id: insts[i].id, nodeIndex: null }; }
      }
    }
    return best;
  };

  B._lightInstancesByIds = function(layerId, ids){
    var layer = layerId != null ? B.layers._stack.find(layerId) : null;
    if(!layer || !ids || !ids.length) return [];
    var insts = _foldLightingLayer(layer), set = {}, out = [];
    for(var i = 0; i < ids.length; i++) set[ids[i]] = 1;
    for(var j = 0; j < insts.length; j++) if(set[insts[j].id]) out.push(insts[j]);
    return out;
  };

  B._fileLightTransform = function(layerId, payload){
    if(layerId == null || !payload || !payload.ids || !payload.ids.length) return false;
    var op = L.Operation({ layerId: layerId, kind: 'xform', toolId: 'transform', payload: payload });
    B.layers.recordStroke(layerId, op);
    _foldLightingLayer(B.layers._stack.find(layerId));
    if(B.layers._bump) B.layers._bump();
    _scheduleLightingRecompute();
    if(B.onChange) B.onChange();
    return true;
  };

  //Re-place patched clones (SAME ids → fold replaces them) — the inspector's per-field
  //edits (intensity, temperature, aim pitch…) and the aim-handle drag commit here.
  B._patchLightInstances = function(layerId, ids, patch){
    var src = B._lightInstancesByIds(layerId, ids);
    if(!src.length) return false;
    var out = [];
    for(var i = 0; i < src.length; i++){
      var c = {}; for(var k in src[i]) if(src[i].hasOwnProperty(k)) c[k] = src[i][k];
      patch(c);
      out.push(c);
    }
    var op = L.Operation({ layerId: layerId, kind: 'place', toolId: 'edit', payload: { instances: out } });
    B.layers.recordStroke(layerId, op);
    _foldLightingLayer(B.layers._stack.find(layerId));
    if(B.layers._bump) B.layers._bump();
    _scheduleLightingRecompute();
    if(B.onChange) B.onChange();
    return true;
  };

  B._deleteLightByIds = function(layerId, ids){
    if(layerId == null || !ids || !ids.length) return 0;
    var op = L.Operation({ layerId: layerId, kind: 'erase', toolId: 'delete', payload: { removedIds: ids.slice() } });
    B.layers.recordStroke(layerId, op);
    _foldLightingLayer(B.layers._stack.find(layerId));
    if(B.layers._bump) B.layers._bump();
    _scheduleLightingRecompute();
    if(B.onChange) B.onChange();
    return ids.length;
  };

  B._fileLightTransformItems = function(items, payload){
    var byLayer = {}, order = [], i;
    for(i = 0; i < (items || []).length; i++){
      var k = String(items[i].layerId);
      if(!byLayer[k]){ byLayer[k] = { layerId: items[i].layerId, ids: [] }; order.push(byLayer[k]); }
      byLayer[k].ids.push(items[i].id);
    }
    for(i = 0; i < order.length; i++){
      var pl = {}; for(var key in payload) if(payload.hasOwnProperty(key)) pl[key] = payload[key];
      pl.ids = order[i].ids;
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
      var src = B._lightInstancesByIds(layerId, order[i].ids);
      if(!src.length) continue;
      var clones = [];
      for(j = 0; j < src.length; j++){
        var c = {}; for(k in src[j]) if(src[j].hasOwnProperty(k)) c[k] = src[j][k];
        c.id = 'light-' + (B._lightSeq = (B._lightSeq || 0) + 1) + '-' + ((Math.random() * 1e6) | 0);
        c.x += (dx || 0); c.z += (dz || 0);
        clones.push(c); newItems.push({ layerId: layerId, id: c.id });
      }
      var op = L.Operation({ layerId: layerId, kind: 'place', toolId: 'duplicate', payload: { instances: clones } });
      B.layers.recordStroke(layerId, op);
      _foldLightingLayer(B.layers._stack.find(layerId));
    }
    if(B.layers._bump) B.layers._bump();
    _scheduleLightingRecompute();
    if(B.onChange) B.onChange();
    return newItems;
  };

  B._lightItemsInSelection = function(desc){
    if(!desc) return [];
    var SM = ALand.runtime.tools.SelectionMask;
    var plan = _buildLightingPlan(), out = [];
    for(var p = 0; p < plan.length; p++){
      var insts = plan[p].instances || [];
      for(var i = 0; i < insts.length; i++){
        if(SM.weightAt(desc, insts[i].x, insts[i].z) > 0.001) out.push({ layerId: plan[p].layerId, id: insts[i].id });
      }
    }
    return out;
  };

  //Live drag preview (nothing recorded): gizmos AND the live lights track the drag, so
  //the terrain's pool of light slides with the marker. End = committed recompute.
  B._previewLightTransform = function(items, patchOrXform){
    if(!B.director || !B.director._ready) return;
    var plan = _buildLightingPlan(), byLayer = {};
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
    if(ALand.runtime.LightGizmos) ALand.runtime.LightGizmos.recompute(B.director, plan, _lightGizmoOpts());
    if(ALand.runtime.LightInstancer) ALand.runtime.LightInstancer.sync(B.director, plan, _lightInstancerOpts());
  };
  B._endLightTransformPreview = function(){ _runLightingRecompute(); };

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
    B._previewLightTransform(items, { patch: function(c){ _applyLightSize(c, f); } });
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
      B._patchLightInstances(order[i].layerId, order[i].ids, function(c){ _applyLightSize(c, f); });
    }
    return order.length;
  };

  //--- acoustic probe bake (Sound ▸ derived, echo-engine contract) -------------
  //Bake the world's acoustics into echo-engine's frozen probe field (SoundProbeBake):
  //terrain heights via the same uniform LOD-0 assembly the erosion bake uses, placed
  //objects as absorbing boxes, painted-surface absorption via getMaterialMaskAt. Runs in
  //a Web Worker (sound-probe-worker.js) so the editor stays live; falls back inline.
  //The result is a DERIVED artifact (like insolation): stashed on B._acousticBake and
  //written next to soundscape.json at Bake & Export — never precious, always rebuildable.

  //Blend the painted-material mask at (wx,wz) into one full acoustic struct
  //{ absorption:{low,mid,high}, scattering, transmission:{low,mid,high} } — the ABRDF-lite
  //surface the bake's bounce/transmission census consumes.
  function _surfaceAcousticsAt(wx, wz){
    var d = B.director, AC = ALand.core && ALand.core.acoustics;
    if(!d || !d.getMaterialMaskAt || !AC || !AC.resolveAcoustics) return null;
    var mask = d.getMaterialMaskAt(wx, wz);
    if(!mask) return null;
    var mats = (d.mapJson && d.mapJson.materials) || [];
    if(!B._matByName || B._matByName._src !== mats){
      var byName = { _src: mats };
      for(var i = 0; i < mats.length; i++) if(mats[i] && mats[i].name) byName[mats[i].name] = mats[i];
      B._matByName = byName;
    }
    var aL = 0, aM = 0, aH = 0, sc = 0, tL = 0, tM = 0, tH = 0, wSum = 0;
    for(var name in mask){
      var wgt = mask[name]; if(!(wgt > 0)) continue;
      var ac = AC.resolveAcoustics(B._matByName[name]);
      aL += ac.absorption.low * wgt; aM += ac.absorption.mid * wgt; aH += ac.absorption.high * wgt;
      sc += ac.scattering * wgt;
      tL += ac.transmission.low * wgt; tM += ac.transmission.mid * wgt; tH += ac.transmission.high * wgt;
      wSum += wgt;
    }
    if(!(wSum > 0)) return null;
    return {
      absorption:   { low: aL / wSum, mid: aM / wSum, high: aH / wSum },
      scattering:   sc / wSum,
      transmission: { low: tL / wSum, mid: tM / wSum, high: tH / wSum }
    };
  }

  //Every visible placed object as an acoustic box: asset bounds × instance scale, yaw-rotated,
  //resting on the live surface (+ yOffset). Acoustics come from ObjectLibrary.acousticsOf —
  //the ONE definition of how an asset sounds — and an asset that resolves to null is
  //acoustically TRANSPARENT and contributes no box at all, so a fern doesn't wall off a room.
  function _gatherAcousticBoxes(){
    var d = B.director, OL = ALand.runtime.ObjectLibrary, out = [];
    var plan = _buildObjectPlan();
    for(var p = 0; p < plan.length; p++){
      var insts = plan[p].instances || [];
      for(var i = 0; i < insts.length; i++){
        var inst = insts[i];
        var a = (B.objects && B.objects.getAsset) ? B.objects.getAsset(inst.assetId) : null;
        if(!a || !a.size) continue;
        var ac = OL.acousticsOf(a.config);
        if(!ac) continue;                       //acoustically transparent — not an occluder
        var sA = OL.scaleAxesOf(inst);
        out.push({
          x: inst.x, z: inst.z,
          y: (d && d.getHeightAt) ? d.getHeightAt(inst.x, inst.z) + (inst.yOffset || 0) : null,
          yaw: inst.rotationY || 0,
          sx: a.size.x * sA[0], sy: a.size.y * sA[1], sz: a.size.z * sA[2],
          acoustics: ac
        });
      }
    }
    return out;
  }

  //Exposed for the live audition's line-of-sight: the same boxes the bake voxelizes, so a
  //wall you can see between you and a source is the same wall echo tests against.
  B.getAcousticBoxes = _gatherAcousticBoxes;

  //--- painted ambient-bed regions ------------------------------------------------------
  //Beds ride the SAME op log as emitters (ObjectCompositor ignores op kinds it doesn't know),
  //so a painted region gets undo, history and save for free — the water dry-zone and navmesh
  //idiom, third time out. The bed's id travels in the payload as `regionId`, which is what
  //lets one sound layer hold several independently-painted beds.
  //`brush` carries the stroke's own shape — hardness, squareness, tip, strength. SOFTNESS IS
  //PER STROKE, not per layer: the old layer-wide "edge softness" re-feathered every stroke on
  //the layer at once, so a hard cave mouth and a soft forest fringe could never coexist.
  //Layer OPACITY is the layer-level control, and it always was the right one — it sets how
  //strongly the bed sits in the mix against the layers under it.
  B._fileSoundPaintStroke = function(layerId, dabs, radiusM, erase, brush){
    if(!dabs || !dabs.length || layerId == null) return false;
    var payload = { radius: radiusM, dabs: dabs };
    if(brush){
      //Only write what differs from the default, so an untouched brush files exactly the
      //stroke it always did and old op logs stay comparable.
      if(brush.hardness) payload.hardness = brush.hardness;
      if(brush.squareness) payload.squareness = brush.squareness;
      if(brush.tipId) payload.tipId = brush.tipId;
      if(brush.strength != null && brush.strength !== 1) payload.strength = brush.strength;
      //A brush-shaped stroke must SAY so, or it falls back to the legacy feather band and the
      //cursor ring stops telling the truth about a fully-soft (hardness 0) brush.
      if(payload.hardness == null && !payload.tipId) payload.hardness = 0;
    }
    var op = L.Operation({
      layerId: layerId, kind: 'paint',
      toolId: erase ? 'bedPaintErase' : 'bedPaint',
      payload: payload
    });
    B.layers.recordStroke(layerId, op);
    if(B.layers._bump) B.layers._bump();
    if(B._updateBedPaintOverlay) B._updateBedPaintOverlay();
    _scheduleSoundRecompute();
    if(B.onChange) B.onChange();
    return true;
  };

  //Every bed-paint op on ONE bed layer, oldest first (order matters — a later erase must
  //win). "Which bed am I painting?" is now answered the way every other tool answers it:
  //the layer. That's the whole point of the restructure, and it's why the op no longer
  //carries a regionId.
  function _bedPaintOps(layerId){
    var l = B.layers._stack.find(layerId);
    if(!l || !l.opLog) return [];
    var ops = l.opLog.ops, out = [];
    for(var j = 0; j < ops.length; j++){
      var op = ops[j];
      if(op.kind !== 'paint') continue;
      if(op.toolId !== 'bedPaint' && op.toolId !== 'bedPaintErase') continue;
      out.push(op);
    }
    return out;
  }

  //Bucket: cover the whole layer in one undoable op. Filed as a normal paint op with `fill`
  //instead of dabs, so it orders against the strokes around it — a later erase still cuts a
  //hole in it, which a layer-level "audible everywhere" flag could never express.
  B._fileSoundFill = function(layerId, erase, strength){
    if(layerId == null) return false;
    var payload = { fill: true };
    if(strength != null && strength !== 1) payload.strength = strength;
    var op = L.Operation({
      layerId: layerId, kind: 'paint',
      toolId: erase ? 'bedPaintErase' : 'bedPaint',
      payload: payload
    });
    B.layers.recordStroke(layerId, op);
    if(B.layers._bump) B.layers._bump();
    if(B._updateBedPaintOverlay) B._updateBedPaintOverlay();
    _scheduleSoundRecompute();
    if(B.onChange) B.onChange();
    return true;
  };

  //Imported brush tips for the bed rasterizer. PaintRaster is pure (no DOM), so a decoded tip
  //has to be handed in; the editor already owns the decode cache for terrain/texture tips and
  //this is the same resolver, so a tip painted with is the tip replayed with.
  //Also hands in the grid-asset resolver: a World-workspace push files a bed op carrying a
  //frozen value grid + its painted weight (payload.srcId / weightId), and PaintRaster is pure.
  function _bedTipOpts(){
    return {
      resolveTip: B._resolveTip || null,
      resolveGrid: function(id){ return (B._bakeAssets && id) ? B._bakeAssets[id] || null : null; }
    };
  }
  B._bedTipOpts = _bedTipOpts;
  B._bedPaintOps = _bedPaintOps;

  //Every visible bed LAYER, bottom-to-top (stack order is reversed: layers[0] is topmost).
  //Visibility-gated like every other painted layer, so hiding a bed silences it.
  function _bedLayers(){
    var stack = B.layers._stack, layers = stack.layers, out = [];
    for(var i = layers.length - 1; i >= 0; i--){
      var l = layers[i];
      if(l.kind !== 'bed' || !l.visible || !_ancestorsVisible(stack, l)) continue;
      if(!l.bed || !l.bed.params || l.bed.params.maskId == null) continue;
      out.push(l);
    }
    return out;
  }
  B._bedLayers = _bedLayers;

  //The resolved playlist/stream a bed layer plays, or null. One helper so the overlay, the
  //minimap, the layer subtitle and the export all agree about what a bed IS.
  function _bedEntry(layer){
    return (B.ambience && B.ambience.forLayer) ? B.ambience.forLayer(layer) : null;
  }
  B._bedEntry = _bedEntry;

  //The colour a bed paints in, as '#rrggbb' — from its playlist, falling back to the legacy
  //hue wheel for a bed with nothing assigned yet.
  function _bedColor(layer){
    var p = layer && layer.bed && layer.bed.params;
    return ALand.runtime.layers.bedColor(p, _bedEntry(layer));
  }
  B._bedColor = _bedColor;

  //…and as [r,g,b] 0-255, for the canvas overlays. Hex rather than hue because the curated
  //palette is deliberately desaturated in places — Cave is a near-grey — and a hue-only
  //encoding forces every swatch back to full saturation, so a cave region would paint blue.
  function _bedRgb(layer){
    var hex = _bedColor(layer);
    return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
  }
  B._bedRgb = _bedRgb;

  //Bed layers in SoundscapeExport shape. Deliberately the same _bedLayers() set that
  //buildSoundMasks packs, so the manifest and the mask tiles can never disagree about which
  //beds exist — a bed listed without its mask is silent with nothing on screen to explain it.
  //
  //THIS IS THE RESOLUTION SEAM. A layer stores only a playlistId (or a streamId); the export
  //wants the flat bed params it has always wanted. Resolving here — rather than teaching
  //SoundscapeExport about playlists — is what keeps the manifest shape frozen, and with it
  //the byte-identity guarantee that a migrated world exports exactly as it did before.
  B.buildBedPlan = function(){
    var beds = _bedLayers(), out = [];
    for(var i = 0; i < beds.length; i++){
      var l = beds[i], params = _resolveBedParams(l);
      if(params) out.push({ id: l.id, name: l.name, params: params });
    }
    return out;
  };

  //A bed layer's params with its playlist/stream folded in. Returns null for a bed with
  //nothing assigned — an unassigned bed is a painted region that plays nothing, which is a
  //legitimate work-in-progress state, not an error.
  function _resolveBedParams(layer){
    var p = layer.bed.params, entry = _bedEntry(layer);
    //Everything the LAYER owns: where it is, how big, how the region is shaped.
    var base = {
      maskId: p.maskId, hue: p.hue, bedRadius: p.bedRadius, featherM: p.featherM, pool: p.pool
    };
    if(!entry) return null;

    //A STREAM resolves to a one-track `mix` bed: one area emitter pointing at the clip the
    //stream entry owns. A radio needs none of the sequence machinery — there is nothing to
    //order, crossfade or advance past — and this way it exports through a path echo has
    //played since streams landed, with no new manifest surface at all.
    if(entry.url !== undefined){
      if(!entry.assetId) return null;                       //no clip minted yet (empty URL)
      base.playback  = 'mix';
      base.tracks    = [{ assetId: entry.assetId, volume: entry.volume }];
      base.acoustics = !!entry.acoustics;
      base.condition = _condOrNull(entry.condition);
      base.order = 'ordered'; base.crossfadeSec = 0; base.gapSec = [0, 0];
      return ALand.runtime.layers.normalizeBedParams(base);
    }

    //A PLAYLIST. `together`/`through` is the same split `mix`/`sequence` always was — the
    //vocabulary changed at the authoring boundary, not in the manifest.
    base.playback     = entry.mode === 'through' ? 'sequence' : 'mix';
    base.order        = entry.order;
    base.crossfadeSec = entry.crossfadeSec;
    base.gapSec       = entry.gapSec;
    base.acoustics    = !!entry.acoustics;
    base.condition    = _condOrNull(entry.condition);
    base.tracks       = entry.tracks.map(_exportTrack);
    return ALand.runtime.layers.normalizeBedParams(base);
  }

  //Author units → manifest units. The panel edits SEMITONES because that is what a musician
  //(or anyone) can reason about; the manifest's `pitch` has always been a PLAYBACK RATE, and
  //that meaning is frozen. Zero semitones must produce no key at all, or every existing bed's
  //bytes change the moment it is re-exported.
  function _exportTrack(t){
    var out = { assetId: t.assetId };
    if(t.volume != null && t.volume !== 1) out.volume = t.volume;
    if(t.semitones) out.pitch = ALand.runtime.AmbienceLibrary.rateFromSemitones(t.semitones);
    if(t.advanceAfterSec != null) out.advanceAfterSec = t.advanceAfterSec;
    if(t.synth && t.synth !== 'none') out.synth = t.synth;
    return out;
  }
  B._resolveBedParams = _resolveBedParams;

  //A gate that constrains nothing must not be written into the manifest — an empty condition
  //block and no condition block mean the same thing to echo, and emitting one would churn
  //the export bytes for every playlist that simply plays always.
  function _condOrNull(c){
    var A = ALand.runtime.AmbienceLibrary;
    return (!c || (A && A.conditionIsEmpty(c))) ? null : c;
  }

  //--- bed paint overlay (you cannot paint what you cannot see) --------------------------
  //Same recipe as the navmesh paint sheet: fold the ops into a canvas, drape it on a coarse
  //ground-following mesh. Each bed layer carries its own hue so overlapping regions stay
  //tellable apart, and that SAME hue drives the minimap and the Ambience view mode.
  //
  //This is a preview, so it rasterizes one whole-world sheet — it only has to be legible on
  //screen, not audible, and it is deliberately independent of the shipped tile resolution.
  //
  //It IS sized in metres, though (≈1 texel per 2 m, power-of-two, 512…1024). A fixed 512²
  //meant 8 m per texel on a 4 km world: a 5 m brush stamped a single blocky square, which is
  //part of why the overlay read as "a different LOD" from the terrain under it.
  //
  //The 1024 ceiling is a cost decision, not a quality one: the whole sheet is re-rasterized
  //per bed layer on every stroke commit, and each doubling quadruples that. 1024² is 4 MB of
  //coverage + one image round trip per layer, which stays imperceptible; 2048² does not.
  var BEDPAINT_MIN = 512, BEDPAINT_MAX = 1024, BEDPAINT_METRES_PER_TEXEL = 2;
  var _bedPaintCanvas = null, _bedPaintTex = null, _bedPaintMesh = null, _bedPaintN = BEDPAINT_MIN;

  function _bedPaintRes(size){
    var want = Math.max(size[0], size[1]) / BEDPAINT_METRES_PER_TEXEL;
    var n = BEDPAINT_MIN;
    while(n < want && n < BEDPAINT_MAX) n *= 2;
    return n;
  }

  B._updateBedPaintOverlay = function(){
    var d = B.director;
    if(!d || !d.parentObject3D || typeof THREE === 'undefined') return;
    //The overlay channel is shared with the saved masks (mask-edit.js): a selected mask, a
    //layer previewing its linked mask, or the Masks view mode own it. Hand it over rather
    //than clearing it, or every mode switch would wipe the red off the ground.
    if(B.maskEdit && B.maskEdit.wantsOverlay && B.maskEdit.wantsOverlay()){
      if(_bedPaintMesh) _bedPaintMesh.visible = false;
      B.maskEdit.refresh();
      return;
    }
    //Shown while a bed tool is up, and pinned on by the Ambience view mode so you can see
    //every region without holding a brush.
    var show = !!(B.ui && (B.ui.mode === 'ambience' || B.ui.viewMode === 'ambience'));
    if(!show){
      if(_bedPaintMesh) _bedPaintMesh.visible = false;
      //Clear the material path too, or leaving Ambience leaves the regions painted on the
      //ground — the sheet has a `visible` flag, a uniform does not.
      if(B._pushBedOverlay) B._pushBedOverlay(null, [0, 0], [1, 1], 0);
      return;
    }
    var size = B.getWorldSize(); if(!size) return;
    //Re-drape on re-entry (heights may have moved); while visible, commits only re-texture.
    if(_bedPaintMesh && !_bedPaintMesh.visible){
      d.parentObject3D.remove(_bedPaintMesh);
      _bedPaintMesh.geometry.dispose(); _bedPaintMesh.material.dispose();
      _bedPaintMesh = null;
    }
    //Resolution follows the world, so opening a bigger project rebuilds the sheet rather
    //than stretching the old one over it.
    var N = _bedPaintRes(size);
    if(!_bedPaintCanvas || _bedPaintN !== N){
      _bedPaintCanvas = document.createElement('canvas');
      _bedPaintCanvas.width = N; _bedPaintCanvas.height = N;
      _bedPaintN = N;
      if(_bedPaintTex){ _bedPaintTex.dispose(); _bedPaintTex = null; }
      //The sheet holds the old texture; drop it too or it renders a disposed map.
      if(_bedPaintMesh){
        d.parentObject3D.remove(_bedPaintMesh);
        _bedPaintMesh.geometry.dispose(); _bedPaintMesh.material.dispose();
        _bedPaintMesh = null;
      }
    }
    var c2 = _bedPaintCanvas.getContext('2d');
    c2.clearRect(0, 0, N, N);
    var beds = _bedLayers(), PR = ALand.runtime.tools.PaintRaster;
    var selId = B.layers._activeId || null;
    for(var b = 0; b < beds.length; b++){
      var bed = beds[b], bp = bed.bed.params;
      var g = PR.rasterF32(_bedPaintOps(bed.id), 'bedPaintErase', N, N,
                           0, 0, size[0], size[1], bp.featherM, _bedTipOpts());
      if(!g) continue;
      //The active bed layer is drawn brighter, so painting into a crowded map is legible.
      var strong = (selId === bed.id) ? 1 : 0.55;
      var img = c2.getImageData(0, 0, N, N), px = img.data;
      var rgb = _bedRgb(bed);
      for(var i = 0; i < g.length; i++){
        var cov = g[i]; if(cov <= 0.002) continue;
        var a = Math.min(200, cov * 190 * strong);
        var o = i * 4;
        //STRONGEST wins here, unlike the minimap where the TOP layer wins. Deliberate: the
        //active bed is drawn brighter, so this rule keeps what you're painting visible even
        //under a layer stacked above it. Top-wins is right for the overview, wrong for a brush.
        if(a <= px[o + 3]) continue;
        px[o] = rgb[0]; px[o + 1] = rgb[1]; px[o + 2] = rgb[2]; px[o + 3] = a;
      }
      c2.putImageData(img, 0, 0);
    }
    //flipY MUST be false. The canvas is written in FIELD order (row 0 = world z 0, matching
    //rasterF32's z*wq+x), and the sheet's uv.v is wz/size — so the two already agree. THREE's
    //default flipY:true then mirrors the texture in v and the overlay lands mirrored about the
    //world's Z centre line: you paint in one place and the colour appears in another. The
    //strokes were always filed correctly; only the display was wrong.
    if(!_bedPaintTex){
      _bedPaintTex = new THREE.CanvasTexture(_bedPaintCanvas);
      _bedPaintTex.flipY = false;
    }
    _bedPaintTex.needsUpdate = true;

    //PREFERRED PATH: hand the canvas to the terrain's own material, which composites it onto
    //the displaced, CDLOD-morphed surface — the only place that surface actually exists. The
    //dedicated Ambience view mode asks for mode 2, which REPLACES the terrain look with a
    //neutral soundscape map; painting with any other view up asks for mode 1, a composite.
    var mapView = !!(B.ui && B.ui.viewMode === 'ambience');
    if(B._pushBedOverlay && B._pushBedOverlay(_bedPaintTex, [0, 0], [size[0], size[1]], mapView ? 2 : 1)){
      if(_bedPaintMesh) _bedPaintMesh.visible = false;
      return;
    }

    //FALLBACK: the shader regen carrying the u_bedOn block has not landed yet (create-shader.py
    //is the author's to run). A draped sheet cannot match the morphed surface — that mismatch
    //is the whole reason for the path above — but a slightly-off overlay beats no overlay while
    //the regen is pending.
    //0.08 m of lift, not 0.5: the sheet hugs the terrain now, and half a metre is visible
    //parallax at a walking-height camera — the region slides against the ground as you move.
    if(!_bedPaintMesh){
      _bedPaintMesh = _makeDrapedSheet(d, size, _bedPaintTex, 0.08, 891);
      if(!_bedPaintMesh) return;
    }
    _bedPaintMesh.visible = true;
  };

  //Mid-drag feedback: stamp straight onto the canvas so the brush doesn't lag the pointer.
  //The commit rebuild corrects it a moment later.
  B._bedPaintDab = function(layer, worldX, worldZ, radiusM, erase){
    if(!_bedPaintCanvas || !B.ui || B.ui.mode !== 'ambience') return;
    var size = B.getWorldSize(); if(!size) return;
    var c2 = _bedPaintCanvas.getContext('2d');
    var px = worldX / size[0] * _bedPaintN, pz = worldZ / size[1] * _bedPaintN;
    var pr = Math.max(1, radiusM / size[0] * _bedPaintN);
    var rgb = _bedRgb(layer);
    c2.save();
    if(erase) c2.globalCompositeOperation = 'destination-out';
    c2.fillStyle = erase ? 'rgba(0,0,0,1)' : 'rgba(' + rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ',0.72)';
    c2.beginPath(); c2.arc(px, pz, pr, 0, Math.PI * 2); c2.fill();
    c2.restore();
    if(_bedPaintTex) _bedPaintTex.needsUpdate = true;
  };

  //(_hsvToRgb lived here to turn a bed's hue into overlay pixels. Bed colour is a hex on the
  //playlist now — see _bedRgb — and nothing else needed it.)

  //A ground-HUGGING sheet carrying `tex` — the paint you see lying on the terrain.
  //
  //⚠ This is deliberately NOT _drapeY. That helper takes the MAX of a 3×3 neighbourhood and
  //adds up to 6 m of relief bias, which is right for the navmesh overlay (a walkability sheet
  //must clear the geometry it describes) and wrong here: it lifted the bed colour metres off
  //the ground, so on any slope the region visibly detached from the land and read as a second,
  //coarser surface hovering above the terrain. Painted regions are a DECAL — they belong on
  //the ground, at the resolution the ground is drawn at.
  //
  //Three things together make that hold up:
  //  · the exact terrain height, with only a token lift;
  //  · a cell size in METRES rather than a fixed 192², so a 4 km world isn't sampled 20× more
  //    coarsely than a 1 km one (that is the "different LOD" tell — the sheet's silhouette
  //    stepped where the terrain's didn't);
  //  · polygonOffset, so the remaining sub-cell error resolves toward the camera instead of
  //    z-fighting. Without it a hugging sheet stipples along every ridge.
  var DRAPE_CELL_M = 6, DRAPE_MIN = 192, DRAPE_MAX = 385;
  function _makeDrapedSheet(d, size, tex, lift, order){
    var want = Math.round(Math.max(size[0], size[1]) / DRAPE_CELL_M) + 1;
    var g = Math.max(DRAPE_MIN, Math.min(DRAPE_MAX, want));
    var cs = size[0] / (g - 1), cz = size[1] / (g - 1);
    var pos = new Float32Array(g * g * 3), uv = new Float32Array(g * g * 2), k = 0;
    for(var gy = 0; gy < g; gy++){
      for(var gx = 0; gx < g; gx++){
        var wx = gx * cs, wz = gy * cz;
        pos[k * 3] = wx; pos[k * 3 + 1] = d.getHeightAt(wx, wz) + lift; pos[k * 3 + 2] = wz;
        uv[k * 2] = wx / size[0]; uv[k * 2 + 1] = wz / size[1];
        k++;
      }
    }
    var idx = [];
    for(gy = 0; gy < g - 1; gy++){
      for(gx = 0; gx < g - 1; gx++){
        var a0 = gy * g + gx;
        idx.push(a0, a0 + g, a0 + 1, a0 + 1, a0 + g, a0 + g + 1);
      }
    }
    var geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setIndex(idx);
    var mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({
      map: tex, transparent: true, depthWrite: false, side: THREE.DoubleSide,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 }));
    mesh.renderOrder = order;
    mesh.frustumCulled = false;
    d.parentObject3D.add(mesh);
    return mesh;
  }

  //Every visible bed layer → the streamed mask tile set (see PaintRaster.packRegionTiles).
  //Returns { header, tiles } with RAW tile pixels; save.js PNG-encodes them, the live
  //audition feeds them to echo as-is. Layer OPACITY multiplies coverage — the free win that
  //falls out of beds being layers, and it means fading a bed out is just the opacity slider.
  B.buildSoundMasks = function(url){
    var size = B.getWorldSize();
    if(!size) return null;
    var beds = _bedLayers(), regions = [];
    for(var i = 0; i < beds.length; i++){
      var b = beds[i], p = b.bed.params;
      regions.push({
        maskId: p.maskId,
        //Both, deliberately: `hue` is what every shipped mask header has carried, and `color`
        //is the authored truth. Metadata either way — nothing samples them — so writing both
        //costs a few bytes and keeps an older reader working.
        hue: L.bedHue(p),
        color: _bedColor(b),
        ops: _bedPaintOps(b.id),
        eraseId: 'bedPaintErase',
        featherM: p.featherM,
        tipOpts: _bedTipOpts(),
        opacity: (typeof b.opacity === 'number') ? b.opacity : 1
      });
    }
    return ALand.runtime.tools.PaintRaster.packRegionTiles(regions, {
      worldX: size[0], worldZ: size[1],
      texelsPerMetre: B.soundMaskTexelsPerMetre(),
      url: url
    });
  };

  //Authorable, because the right answer scales with the world: 1 texel/m is right for a
  //hand-painted 1-4 km world, and a 16 km world may want 0.5. It is NOT pegged to world
  //size — that was the bug in the old whole-world plane.
  B.soundMaskTexelsPerMetre = function(){
    var mj = B.director && B.director.mapJson;
    var v = mj && mj.soundscape && mj.soundscape.maskTexelsPerMetre;
    return (typeof v === 'number' && v > 0) ? v : 1;
  };

  //Minimap / Ambience-map source: each visible bed layer's coverage at N², with its hue.
  //Top layer wins (the stack's own order), matching how the layers actually read.
  B.sampleBedRegions = function(n){
    var size = B.getWorldSize(); if(!size) return null;
    n = n | 0 || 144;
    var beds = _bedLayers(), PR = ALand.runtime.tools.PaintRaster, out = [];
    for(var i = 0; i < beds.length; i++){
      var b = beds[i], p = b.bed.params;
      var g = PR.rasterF32(_bedPaintOps(b.id), 'bedPaintErase', n, n, 0, 0, size[0], size[1], p.featherM, _bedTipOpts());
      if(!g) continue;
      var op = (typeof b.opacity === 'number') ? b.opacity : 1;
      if(op !== 1) for(var k = 0; k < g.length; k++) g[k] *= op;
      out.push({ id: b.id, name: b.name, hue: L.bedHue(p), color: _bedColor(b), coverage: g });
    }
    return out;
  };

  //Cheap fingerprint of every acoustics-RELEVANT input: non-sound layer edits (terrain/
  //objects/paint reshape the voxel + absorption world), material acoustic properties, and
  //the world size. Emitter edits are deliberately EXCLUDED — they hot-reload into a live
  //audition and never touch the probe field. Undo shrinks an op log back, so a reverted
  //edit correctly un-stales the bake.
  function _acousticFingerprint(){
    var parts = [], stack = B.layers && B.layers._stack;
    if(stack) for(var i = 0; i < stack.layers.length; i++){
      var l = stack.layers[i];
      //Sound emitters hot-reload, and an ambience bed is a painted REGION, not geometry —
      //neither reshapes the voxel world, so neither stales the probes.
      if(l.kind === 'sound' || l.kind === 'bed') continue;
      parts.push(l.id + ':' + ((l.opLog && l.opLog.ops) ? l.opLog.ops.length : 0) + ':' + (l.visible ? 1 : 0));
    }
    var mats = (B.director && B.director.mapJson && B.director.mapJson.materials) || [];
    for(var m = 0; m < mats.length; m++){
      var mt = mats[m] || {};
      parts.push(mt.name + '|' + (mt.surfaceType || '') + '|' + JSON.stringify(mt.acoustic || null));
    }
    //Object ASSET acoustics, for the same reason materials are here: retagging a tree from
    //'solid' to 'foliage' (or to acoustically transparent) changes what the bake voxelizes
    //without touching a single op log, so without this the world would silently disagree
    //with its bake.
    var objs = (B.objects && B.objects.getAssets) ? B.objects.getAssets() : [];
    for(var o = 0; o < objs.length; o++){
      var oc = (objs[o] && objs[o].config) || {};
      parts.push(objs[o].id + '|' + (oc.acousticMode || '') + '|' + (oc.surfaceType || '') +
                 '|' + JSON.stringify(oc.acoustic || null));
    }
    var size = B.getWorldSize && B.getWorldSize();
    if(size) parts.push('w' + size[0] + 'x' + size[1]);
    return parts.join(';');
  }
  //True when the world has drifted from what the last probe bake saw (drives the leftrail
  //"Bake stale" chip). No bake at all → false ("no bake yet" is a different message).
  B._acousticBakeStale = function(){
    return !!(B._acousticBake && B._acousticBake.fingerprint !== _acousticFingerprint());
  };

  //Run the acoustic probe bake against the LIVE world. params → SoundProbeBake params +
  //optional { resolution } (height-grid input size; default 512). Returns Promise<result
  //|null> and stashes the result on B._acousticBake for Bake & Export to write.
  //Every early exit below used to `return Promise.resolve(null)` with nothing said, so four
  //different failures ("terrain hasn't streamed", "this project's bounds are malformed",
  //"the module didn't load", "no height came back") all reached the author as the same
  //silence: press Bake, watch the progress bar, still read "no acoustic bake". The reason is
  //now recorded on B._acousticBakeError and shown in the Listen panel.
  //`why` is what the AUTHOR reads — short, plain, and about what to do next. `detail` is the
  //engineering truth, which goes to the console where it belongs. Mixing the two gives you a
  //panel full of field names nobody can act on.
  function _bakeFail(why, detail){
    B._acousticBakeError = why;
    console.warn('[a-faraway-land editor] acoustic bake skipped: ' + (detail || why));
    return Promise.resolve(null);
  }

  //Chosen bake quality (a SoundProbeBake.QUALITY key) plus any per-knob overrides on top.
  //Session state — deliberately not persisted into map.json, which is the SHIPPED map; the
  //quality you baked at is recorded on the bake result itself instead.
  B.acousticQuality = 'normal';
  B.acousticParamOverrides = null;

  //The effective params for a given quality name (+ overrides). One place, so the cost
  //preview and the bake itself can't drift.
  B.acousticBakeParams = function(quality, overrides){
    var Bake = ALand.runtime.terrain && ALand.runtime.terrain.SoundProbeBake;
    if(!Bake) return {};
    var q = Bake.QUALITY[quality || B.acousticQuality] || Bake.QUALITY.normal;
    var out = {};
    for(var k in q) out[k] = q[k];
    var ov = overrides !== undefined ? overrides : B.acousticParamOverrides;
    if(ov) for(var j in ov) if(ov[j] != null) out[j] = ov[j];
    return out;
  };

  //ACTUAL vertical relief of the terrain — highest point minus lowest — cached.
  //
  //The cost preview used mapJson's authoring verticalRange for this, which is the envelope
  //heights are CLAMPED to, not what the world contains: a project allowed to build from
  //−947 m to 1989 m reported a ~3 km span even when the terrain is a few gentle hills. That
  //made the preview claim probe layers hundreds of metres apart and warn about caves smaller
  //than 384 m, which is nonsense. The bake itself has always measured the real grid; this
  //makes the preview agree with it.
  //
  //Coarse 24×24 sample — the answer only needs to be right to a few metres, and the panel
  //re-renders on a timer, so it is cached and refreshed lazily.
  var _reliefCache = null;
  function _terrainRelief(){
    var d = B.director, size = B.getWorldSize();
    if(!d || !d.getHeightAt || !size) return 0;
    var now = Date.now();
    if(_reliefCache && _reliefCache.w === size[0] && _reliefCache.h === size[1] &&
       (now - _reliefCache.at) < 3000) return _reliefCache.span;
    var N = 24, lo = Infinity, hi = -Infinity;
    for(var iz = 0; iz <= N; iz++){
      for(var ix = 0; ix <= N; ix++){
        var y = d.getHeightAt(ix / N * size[0], iz / N * size[1]);
        if(y == null || y !== y) continue;
        if(y < lo) lo = y;
        if(y > hi) hi = y;
      }
    }
    var span = (hi > lo) ? (hi - lo) : 0;
    _reliefCache = { w: size[0], h: size[1], span: span, at: now };
    return span;
  }
  B._terrainRelief = _terrainRelief;

  //What a setting would actually COST, before spending the time. Returns planGrid's answer
  //(true spacing, probe count, shipped bytes, whether a cap overrode the request) plus a
  //time estimate derived from the LAST REAL BAKE on this machine — the only honest source
  //for that number. Null estimate until one has been run.
  B.planAcousticBake = function(quality, overrides){
    var Bake = ALand.runtime.terrain && ALand.runtime.terrain.SoundProbeBake;
    var size = B.getWorldSize();
    if(!Bake || !size) return null;
    var P = B.acousticBakeParams(quality, overrides);
    var span = Math.max(16, _terrainRelief() + (P.headroom || 24));
    var plan = Bake.planGrid(size[0], size[1], span, P);
    plan.cost = Bake.costOf(plan);
    plan.estimateMs = null;
    var ref = B._acousticBakeRate;   //{ cost, ms } from the last completed bake
    if(ref && ref.cost > 0 && ref.ms > 0) plan.estimateMs = plan.cost * (ref.ms / ref.cost);
    return plan;
  };

  B.generateAcousticBake = function(params, onProgress){
    if(B._acousticBakePromise) return B._acousticBakePromise;   //idempotent re-entry
    var d = B.director;
    B._acousticBakeError = null;
    if(!d) return _bakeFail('the world isn\'t open yet', 'no terrain director');
    if(!B._heightReady || !B._heightReady()) return _bakeFail('the terrain hasn\'t loaded yet — move around the world, then bake', 'height not ready');
    var size = B.getWorldSize();
    if(!size) return _bakeFail('this world has no valid size set', 'map.json bounds.size missing or malformed (expected [width, depth])');
    //Fingerprint the inputs NOW (bake start) — edits landing mid-bake must read as stale.
    var bakeFp = _acousticFingerprint();
    //No explicit params ⇒ the chosen quality preset (+ overrides). Passing params directly
    //still wins, so callers and tests can drive the bake without touching editor state.
    params = params || B.acousticBakeParams();
    var n = (params.resolution | 0) || 512;
    var bakeStart = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    var vr = ALand.core.heightEncoding(d.mapJson);
    var Bake = ALand.runtime.terrain && ALand.runtime.terrain.SoundProbeBake;
    if(!Bake) return _bakeFail('the sound baker didn\'t load — try reloading the editor', 'SoundProbeBake module missing');

    var simProgress = onProgress ? function(frac, phase){ onProgress(0.15 + 0.85 * frac, phase); } : null;
    var p = B.sampleHeightGridUniform(n, onProgress ? function(frac){ onProgress(frac * 0.15, 'sampling'); } : null)
      .then(function(grid){
        if(!grid){ _bakeFail('couldn\'t read the terrain — move around the world, then bake again', 'sampleHeightGridUniform returned null'); return null; }
        //Thread-bound inputs, sampled main-side: painted surface acoustics + object boxes.
        var acGrid = Bake.sampleAcousticGrid(_surfaceAcousticsAt, 128, size[0], size[1]);
        var objects = _gatherAcousticBoxes();
        return _runProbes(grid, acGrid, objects);
      })
      .then(function(res){
        if(res){
          //Record what this machine actually managed, so the next cost preview can turn a
          //relative cost into real seconds instead of guessing at hardware.
          var ms = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - bakeStart;
          var dims = res.dims;
          if(dims){
            B._acousticBakeRate = {
              cost: dims.nx * dims.ny * dims.nz * (params.rayCount || 48) * Math.max(1, params.maxBounces || 1),
              ms: ms
            };
          }
          B._acousticBake = { result: res, bakedAt: Date.now(), fingerprint: bakeFp,
                              quality: B.acousticQuality, durationMs: ms };
          //A live audition adopts the fresh field immediately (walk into the cave, hear it).
          if(B.audition && B.audition._onBake) B.audition._onBake();
          if(B.onChange) B.onChange();
        }
        return res;
      });
    p = p.then(function(r){ B._acousticBakePromise = null; return r; },
               function(e){ B._acousticBakePromise = null; throw e; });
    B._acousticBakePromise = p;
    return p;

    function _runProbes(grid, acGrid, objects){
      if(typeof Worker === 'undefined') return _runInline(grid, acGrid, objects);
      return new Promise(function(resolve){
        var worker;
        try { worker = new Worker('/editor/src/sound-probe-worker.js'); }
        catch(err){ console.warn('[a-faraway-land editor] sound-probe worker spawn failed, running inline:', err); resolve(_runInline(grid, acGrid, objects)); return; }
        worker.onmessage = function(ev){
          var m = ev.data || {};
          if(m.type === 'progress'){ if(simProgress) simProgress(m.frac, m.phase); return; }
          if(m.type === 'error'){ _bakeFail('the bake ran into a problem — see the console', 'worker: ' + m.message); worker.terminate(); resolve(null); return; }
          if(m.type === 'done'){ worker.terminate(); resolve(m.result || null); }
        };
        worker.onerror = function(err){ _bakeFail('the bake stopped unexpectedly — see the console', 'worker crashed: ' + (err && err.message)); worker.terminate(); resolve(null); };
        worker.postMessage(
          { cmd: 'bake', grid: grid, w: n, h: n, worldX: size[0], worldZ: size[1],
            verticalRange: vr, objects: objects, acousticGrid: acGrid, params: params },
          [grid.buffer,
           acGrid.absLow.buffer, acGrid.absMid.buffer, acGrid.absHigh.buffer,
           acGrid.scatter.buffer,
           acGrid.transLow.buffer, acGrid.transMid.buffer, acGrid.transHigh.buffer]);
      });
    }
    function _runInline(grid, acGrid, objects){
      return Bake.run({ grid: grid, w: n, h: n, worldX: size[0], worldZ: size[1],
                        verticalRange: vr, objects: objects, acousticGrid: acGrid,
                        params: params, onProgress: simProgress });
    }
  };

  //Bake-time refresh (the insolation pattern): acoustics are a function of the terrain +
  //objects + paint, so ⌘B re-derives them whenever the project HAS any sound authoring —
  //that way soundscape.json never ships with stale (or missing) probes. No sound layers →
  //no probe field, and the export simply omits it.
  window.ALandEditor.refreshAcousticsForBake = function(){
    var stack = B.layers && B.layers._stack;
    var hasSound = false;
    //Ambience beds ride the same probe field (a playlist with acoustics on is reverberated
    //by it), so an ambience-only world needs the bake as much as one with placed emitters.
    if(stack) for(var i = 0; i < stack.layers.length; i++){
      var k = stack.layers[i].kind;
      if(k === 'sound' || k === 'bed'){ hasSound = true; break; }
    }
    if(!hasSound) return Promise.resolve(null);
    //Reuse a bake that still describes this world AT THE PANEL'S QUALITY — re-casting every
    //probe ray on each compile cost minutes for a byte-identical result.
    var AB = B._acousticBake;
    if(AB && AB.result && !B._acousticBakeStale() && AB.quality === B.acousticQuality){
      console.info('[a-faraway-land editor] bake: acoustics REUSED — the ' + AB.quality + ' probe bake still matches this world');
      return Promise.resolve('reused');
    }
    return B.generateAcousticBake().then(null, function(e){
      console.error('[a-faraway-land editor] acoustic bake at export failed:', e);
      return null;
    });
  };

  //THE WIND ENVIRONMENT BAKE (runtime/terrain/WindEnv): what the wind blows over, where —
  //surface types, swaying canopy energy, gorge walls — reduced to a coarse grid so a build
  //never decodes the splat or walks every instance to know it. Same inputs the editor already
  //trusts: the uniform height grid the probe bake uses, the live material mask, the instancer.
  //Resolves the bake result (stashed on B._windEnv for exportWindEnv) or null.
  //
  //⚠ getMaterialMaskAt answers null for a tile whose bytes are still in flight, so the
  //surface is sampled in WARM-UP passes until the number of unknown cells stops falling (or
  //three passes): the first pass is what asks for the bytes. Whatever is still unknown ships
  //as unknown, and the runtime reads those cells live — never a guessed surface.
  B.bakeWindEnv = function(onProgress){
    var d = B.director, WE = ALand.runtime.terrain && ALand.runtime.terrain.WindEnv;
    var WSS = ALand.runtime.WindSourceScan;
    if(!d || !WE) return Promise.resolve(null);
    var size = B.getWorldSize();
    if(!size) return Promise.resolve(null);
    var n = 512;
    return B.sampleHeightGridUniform(n).then(function(grid){
      if(!grid) return null;
      var vr = ALand.core.heightEncoding(d.mapJson), lo = +vr[0], sc = (+vr[1] - lo) || 1;
      var X = size[0], Z = size[1];
      var heightAt = function(wx, wz){
        var fx = wx / X * (n - 1), fy = wz / Z * (n - 1);
        if(fx < 0) fx = 0; else if(fx > n - 1) fx = n - 1;
        if(fy < 0) fy = 0; else if(fy > n - 1) fy = n - 1;
        var x0 = fx | 0, y0 = fy | 0, x1 = x0 < n - 1 ? x0 + 1 : x0, y1 = y0 < n - 1 ? y0 + 1 : y0;
        var u = fx - x0, v = fy - y0;
        var g = grid[y0 * n + x0] * (1 - u) * (1 - v) + grid[y0 * n + x1] * u * (1 - v) +
                grid[y1 * n + x0] * (1 - u) * v + grid[y1 * n + x1] * u * v;
        return lo + g * sc;
      };
      var mats = (d.mapJson && d.mapJson.materials) || [], typeOf = {};
      for(var i = 0; i < mats.length; i++) if(mats[i] && mats[i].name) typeOf[mats[i].name] = mats[i].surfaceType || 'default';
      var surfaceAt = function(wx, wz){
        var m = d.getMaterialMaskAt ? d.getMaterialMaskAt(wx, wz) : null;
        if(!m) return null;
        var out = {}, any = false;
        for(var name in m){
          if(!m.hasOwnProperty(name) || !(m[name] > 0)) continue;
          var t = typeOf[name] || 'default';
          out[t] = (out[t] || 0) + m[name]; any = true;
        }
        return any ? out : null;
      };
      var cellM = WE.cellFor(X, Z), nx = Math.ceil(X / cellM), nz = Math.ceil(Z / cellM);
      var unknownCount = function(){
        var u = 0;
        for(var z = 0; z < nz; z++) for(var x = 0; x < nx; x++)
          if(!surfaceAt((x + 0.5) * cellM, (z + 0.5) * cellM)) u++;
        return u;
      };
      var wait = function(ms){ return new Promise(function(r){ setTimeout(r, ms); }); };
      var pass = 0, last = Infinity;
      var warm = function(){
        var u = unknownCount();
        if(u === 0 || u >= last || ++pass >= 3) return Promise.resolve(u);
        last = u;
        return wait(400).then(warm);
      };
      return warm().then(function(unknown){
        var cands = WSS ? WSS.create(d).scanObjects(X / 2, Z / 2, 1e9, true).slice() : [];
        var res = WE.bake({ worldX: X, worldZ: Z, cellM: cellM, surfaceAt: surfaceAt,
                            heightAt: heightAt, candidates: cands, onProgress: onProgress });
        res.unknownSurfaceCells = unknown;
        res.instances = cands.length;
        B._windEnv = { result: res, bakedAt: Date.now(), fingerprint: _windEnvFingerprint() };
        console.info('[a-faraway-land editor] wind environment baked: ' + nx + '×' + nz + ' cells of ' + cellM +
                     ' m, ' + cands.length + ' swaying instances, ' + unknown + ' cells of unknown surface');
        return res;
      });
    });
  };

  //What the wind bake reads: the ground's height and paint (terrain + texture layer edits),
  //the swaying instances (objects layers), what each material counts as (surfaceType), which
  //assets sway, and the world size. Same op-count idea as _acousticFingerprint.
  function _windEnvFingerprint(){
    var parts = [], stack = B.layers && B.layers._stack;
    if(stack) for(var i = 0; i < stack.layers.length; i++){
      var l = stack.layers[i];
      if(l.kind !== 'terrain' && l.kind !== 'texture' && l.kind !== 'objects' && l.kind !== 'group') continue;
      parts.push(l.id + ':' + ((l.opLog && l.opLog.ops) ? l.opLog.ops.length : 0) + ':' + (l.visible ? 1 : 0));
    }
    var mats = (B.director && B.director.mapJson && B.director.mapJson.materials) || [];
    for(var m = 0; m < mats.length; m++) parts.push((mats[m] && mats[m].name) + '|' + ((mats[m] && mats[m].surfaceType) || ''));
    var objs = (B.objects && B.objects.getAssets) ? B.objects.getAssets() : [];
    for(var o = 0; o < objs.length; o++) parts.push(objs[o].id + '|' + JSON.stringify((objs[o].config && objs[o].config.wind) || null));
    var size = B.getWorldSize && B.getWorldSize();
    if(size) parts.push('w' + size[0] + 'x' + size[1]);
    return parts.join(';');
  }
  //Compile's wind step: reuse the parked bake when nothing it reads has moved. Not when it
  //shipped cells of UNKNOWN surface (tiles still in flight) — a fresh pass may fill them in.
  B.refreshWindEnvForBake = function(){
    var W = B._windEnv;
    if(W && W.result && W.fingerprint === _windEnvFingerprint() && !(W.result.unknownSurfaceCells > 0)){
      console.info('[a-faraway-land editor] bake: wind environment REUSED — nothing it reads has changed');
      return Promise.resolve('reused');
    }
    return B.bakeWindEnv();
  };

  //THE WATER SOUND ENVIRONMENT (runtime/terrain/WaterEnv): which moving water is where and how
  //much, reduced from the water solve to a sparse list of noisy cells + the falls, so a build
  //never decodes a water tile to hear a river. Reads the solve the ⌘B water step just parked
  //(B._waterSolve), so it must run AFTER that step. Resolves the result (stashed on
  //B._waterEnv for exportWaterEnv) or null when the world has no solve.
  B.bakeWaterEnv = function(){
    var S = B._waterSolve, WE = ALand.runtime.terrain && ALand.runtime.terrain.WaterEnv;
    if(!S || !WE || !S.depth || !S.w) return Promise.resolve(null);
    var vr0 = +S.vr[0], vS = +S.vScale || 1, kx = S.worldX / S.w, kz = S.worldZ / S.h;
    //Falls in world metres. The plunge (bottom) is where a fall is loudest.
    var falls = (S.waterfalls || []).map(function(f){
      return { x: (f.cx1 + 0.5) * kx, z: (f.cy1 + 0.5) * kz, y: vr0 + f.h1 * vS,
               topY: vr0 + f.h0 * vS, Q: f.dischargeM3s, H: f.dropM, width: f.widthM };
    });
    var res = WE.bake({ level: S.level, depth: S.depth, velX: S.velX, velZ: S.velZ,
                        energy: S.energy, discharge: S.discharge, w: S.w, h: S.h,
                        worldX: S.worldX, worldZ: S.worldZ, vr0: vr0, vScale: vS, falls: falls });
    B._waterEnv = { result: res, bakedAt: Date.now() };
    var classes = { trickle: 0, creek: 0, river: 0, rapids: 0 }, WV = ALand.core.WaterVoices, F = WE.F, c = res.cells;
    if(WV) for(var i = 0; i < res.header.count; i++) classes[WV.classify(c[i * F + 6], c[i * F + 4], c[i * F + 5], c[i * F + 7])]++;
    console.info('[a-faraway-land editor] water sound environment baked: ' + res.header.count + ' moving-water cells of ' +
                 res.header.cellM + ' m (' + classes.trickle + ' trickle, ' + classes.creek + ' creek, ' +
                 classes.river + ' river, ' + classes.rapids + ' rapids), ' + res.header.falls.length + ' falls');
    return Promise.resolve(res.header.count || res.header.falls.length ? res : null);
  };

  //Is there a light bake worth exporting, and is it current? Resolves truthy when
  //exportLightTiles should run.
  //
  //UNLIKE water and navmesh, this does NOT unconditionally re-bake. A high-quality light
  //bake is minutes of path tracing, ⌘B is a reflex, and _lightingFingerprint already knows
  //exactly when the parked result is still valid (it covers the lighting layers, the
  //materials that colour the bounce, and the world size). Re-tracing a bake we can prove is
  //current would turn every save into a coffee break. So: reuse when fresh, re-bake when
  //stale, skip entirely when the world has no lighting authoring at all.
  window.ALandEditor.refreshLightingForBake = function(){
    var stack = B.layers && B.layers._stack;
    var hasLighting = false;
    if(stack) for(var i = 0; i < stack.layers.length; i++){
      if(stack.layers[i].kind === 'lighting'){ hasLighting = true; break; }
    }
    //A LIGHTING LAYER IS NOT THE ONLY REASON TO BAKE. The bake produces two independent
    //things, and only one of them involves placed lights:
    //  · irradiance from area/GI/point/spot emitters — genuinely needs a lighting layer
    //  · AO, bent normal and SKY VISIBILITY — pure terrain geometry, no lights involved
    //The terrain shader's sun ground bounce (sunGroundBounce) and the objects' equivalent
    //read ONLY the second group, and both are identically zero without it — so a world with
    //no placed lights at all still wants this bake, purely for the visibility fields. Gating
    //on hasLighting alone meant a daylit outdoor world could never get sun bounce.
    //
    //`terrain` is the cheapest sufficient condition: if there is terrain to occlude anything,
    //there is a skyVis field worth having.
    var hasTerrain = false;
    if(stack) for(var t = 0; t < stack.layers.length; t++){
      if(stack.layers[t].kind === 'terrain'){ hasTerrain = true; break; }
    }
    //Nothing to light, nothing to occlude, and nothing previously baked → nothing to export.
    if(!hasLighting && !hasTerrain && !B._lightingBake) return Promise.resolve(false);
    var lq = (B.ui && B.ui.lightingBakeQuality) || 'medium';
    //Reuse only at the panel's quality: a fresh Draft bake is not what an Ultra panel means.
    //(stats.quality is unset on bakes from before quality was recorded — accept those.)
    var LBs = B._lightingBake && B._lightingBake.stats;
    if(B._lightingBake && !B._lightingBakeStale() && (!LBs || !LBs.quality || LBs.quality === lq)){
      console.info('[a-faraway-land editor] bake: lighting REUSED — the ' + ((LBs && LBs.quality) || lq) + ' bake still matches this world');
      return Promise.resolve('reused');
    }
    return B.generateLightingBake({quality: lq})
      .then(function(r){ return !!r; }, function(e){
        //Rethrow rather than swallow. The caller (save.js `_derived`) records this as a real
        //failure and the bake census prints it — returning false here made a crashed bake
        //look exactly like a world that simply had no lighting to bake, which is how a
        //project shipped its flat scaffold with ⌘B reporting success.
        console.error('[a-faraway-land editor] lighting bake at export failed:', e);
        throw e;
      });
  };

  //--- lighting bake (round 2) -------------------------------------------------
  //Bake static lights + GI sources into an SH-L2 probe grid (objects) and a terrain
  //surface field (irradiance lightmap + AO + bent normal + sky visibility). Same rails as
  //the acoustic bake: uniform LOD-0 heights, placed objects as solid boxes, a painted-
  //surface sampler pre-flattened for the worker. Derived artifact — stashed on
  //B._lightingBake, written next to the tiles at Bake & Export, always rebuildable.

  //Diffuse albedo of the painted ground at (wx,wz): the blend of every material's colour
  //under the splat mask. This is what decides the COLOUR of the bounce — red rock throws
  //red light — so it reads the same material list the terrain shader renders from.
  function _surfaceAlbedoAt(wx, wz){
    var d = B.director, LB = ALand.runtime.terrain && ALand.runtime.terrain.LightBake;
    if(!d || !d.getMaterialMaskAt || !LB) return null;
    var mask = d.getMaterialMaskAt(wx, wz);
    if(!mask) return null;
    var mats = (d.mapJson && d.mapJson.materials) || [];
    if(!B._matAlbedo || B._matAlbedo._src !== mats){
      var byName = {_src: mats};
      for(var i = 0; i < mats.length; i++){
        var m = mats[i];
        if(!m || !m.name) continue;
        //An imported material's average colour if it has one, else the neutral ground.
        byName[m.name] = _hex01(m.albedoColor || m.color) || LB.DEFAULT_ALBEDO;
      }
      B._matAlbedo = byName;
    }
    var r = 0, g = 0, b = 0, wSum = 0;
    for(var name in mask){
      var wgt = mask[name]; if(!(wgt > 0)) continue;
      var c = B._matAlbedo[name] || LB.DEFAULT_ALBEDO;
      r += c[0] * wgt; g += c[1] * wgt; b += c[2] * wgt;
      wSum += wgt;
    }
    if(!(wSum > 0)) return null;
    return [r / wSum, g / wSum, b / wSum];
  }
  function _hex01(hex){
    if(typeof hex !== 'string' || !hex) return null;
    var h = hex.replace('#', '');
    if(h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    if(h.length !== 6 || /[^0-9a-fA-F]/.test(h)) return null;
    return [parseInt(h.slice(0, 2), 16) / 255, parseInt(h.slice(2, 4), 16) / 255, parseInt(h.slice(4, 6), 16) / 255];
  }

  //Every placed light, world-Y resolved (the bake is pure — it cannot call getHeightAt).
  //An attached light rides its parent object, exactly as LightInstancer places it.
  function _gatherBakeLights(){
    var d = B.director, plan = _buildLightingPlan(), out = [];
    for(var p = 0; p < plan.length; p++){
      var insts = plan[p].instances || [];
      for(var i = 0; i < insts.length; i++){
        var inst = insts[i];
        var pos = null;
        if(inst.attach) pos = _resolveLightAttach(inst.attach.layerId, inst.attach.instanceId);
        var rec = {};
        for(var k in inst) rec[k] = inst[k];
        if(pos){ rec.x = pos.x; rec.z = pos.z; rec.y = pos.y + (inst.yOffset || 0); }
        else if(inst.yMode === 'absolute') rec.y = inst.yAbs || 0;
        else rec.y = ((d && d.getHeightAt) ? d.getHeightAt(inst.x, inst.z) : 0) + (inst.yOffset || 0);
        out.push(rec);
      }
    }
    return out;
  }

  //Placed objects as solid boxes + their albedo (they occlude light AND bounce it).
  //WHAT THE BAKE ACTUALLY SAW. A light that ends up contributing nothing is almost never a
  //tracing bug — it is a light the bake either never received (dynamic, keepLive, conditional)
  //or received with a shape and a radiance nobody expected (a GI source silently defaulting to
  //a 1 m sphere at 100 nits, say, when the inspector's own Intensity slider edits a DIFFERENT
  //field). Neither is visible from a screenshot, and neither shows up in the peak-irradiance
  //number except as "dark". So the bake says it out loud, every time.
  function _logEmitterCensus(emitters, lights){
    var i, e, took = {};
    for(i = 0; i < (emitters || []).length; i++){
      e = emitters[i];
      var L = Math.max(e.r, e.g, e.b);
      var shape = (e.type === 'quad' || e.type === 'disc') ? e.area.toFixed(1) + ' m² panel'
                : e.type === 'sphere' ? 'r=' + e.radius.toFixed(2) + ' m sphere'
                : e.type;
      console.log('[a-faraway-land lighting bake]   ✓ "' + e.id + '" ' + e.type + '/' + e.mode +
                  ' · ' + shape + ' · radiance ' + L.toFixed(1) +
                  ' · at (' + e.x.toFixed(0) + ', ' + e.y.toFixed(0) + ', ' + e.z.toFixed(0) + ')' +
                  ' · cull ' + (e.cull || 0).toFixed(0) + ' m' +
                  ' · shadow ' + (e.shadow !== false ? 'on' : 'OFF'));
      took[String(e.id).split(':')[0]] = 1;
    }
    //And the ones it declined — the silent hole. The rules (and this copy) live in
    //core/lights.bakeRole(); a light that SHOULD have entered but produced no emitter
    //falls through to the shape/intensity hint, which is the genuinely surprising case.
    for(i = 0; i < (lights || []).length; i++){
      var l = lights[i];
      if(!l || took[l.id]) continue;
      var role = ALand.core.lights.bakeRole(l);
      var why = (role.role === 'baked' || role.role === 'both')
              ? 'not baked (no emitter built — check its shape/intensity)'
              : role.reason;
      console.warn('[a-faraway-land lighting bake]   ✗ "' + l.id + '" ' + (l.lightKind === 'gi' ? 'GI/' + ((l.gi && l.gi.shape) || '?') : l.kind) +
                   ' → ' + why);
    }
  }

  function _gatherLightBoxes(){
    var d = B.director, out = [], byAsset = {};
    var plan = _buildObjectPlan();
    for(var p = 0; p < plan.length; p++){
      var insts = plan[p].instances || [];
      for(var i = 0; i < insts.length; i++){
        var inst = insts[i];
        var a = (B.objects && B.objects.getAsset) ? B.objects.getAsset(inst.assetId) : null;
        if(!a || !a.size) continue;
        var sA = ALand.runtime.ObjectLibrary.scaleAxesOf(inst);
        var cfg = a.config || {};
        //An asset's bounding box is what the bake gets to trace, and a tree's box is mostly
        //air — bake it as an opaque brick and a scattered wood turns the ground under it into
        //a bunker (ao/skyVis → 0, and those two occlude the AMBIENT, so the forest floor goes
        //black while the canopy stays lit). `occlusion` lets the asset say what it is —
        //ONE definition, shared with the real-time shadow cutout (ObjectLibrary.occlusionOf).
        var occ = ALand.runtime.ObjectLibrary.occlusionOf(cfg);
        var box = {
          x: inst.x, z: inst.z,
          y: (d && d.getHeightAt) ? d.getHeightAt(inst.x, inst.z) + (inst.yOffset || 0) : null,
          yaw: inst.rotationY || 0,
          sx: a.size.x * sA[0], sy: a.size.y * sA[1], sz: a.size.z * sA[2],
          albedo: _hex01(cfg.albedoColor || null),
          occlusion: occ
        };
        out.push(box);
        //A GI 'mesh' source names an ASSET; the bake needs every instance of it.
        (byAsset[inst.assetId] = byAsset[inst.assetId] || []).push(box);
      }
    }
    return {boxes: out, byAsset: byAsset};
  }

  //How many lights would actually enter a bake right now (drives the panel's copy before
  //you press the button). Mirrors LightBake's own emitter rules — see core/lights.js.
  B.lightingBakeCounts = function(){
    var lights = _gatherBakeLights(), statics = 0, gi = 0;
    for(var i = 0; i < lights.length; i++){
      //'baked' (GI sources + static area panels) is what the bake calls a full emitter;
      //'both' (static point/spot) contributes bounce only. Roles from core/lights.bakeRole().
      var role = ALand.core.lights.bakeRole(lights[i]).role;
      if(role === 'baked') gi++;
      else if(role === 'both') statics++;
    }
    var LB = ALand.runtime.terrain && ALand.runtime.terrain.LightBake;
    var size = B.getWorldSize && B.getWorldSize();
    var probes = 0;
    if(LB && size){
      //THE BAKE'S OWN sizing rule (LightBake.probeDims), not a mirror of it — a hand copy
      //here drifted twice (a flat maxProbeLayers, then the encoding's storage envelope in
      //place of the real relief). The terrain layout's layer count is fixed, so no relief
      //is needed; the box layout would want it, and gets the encoding as a stand-in.
      var P = LB.resolveQuality({quality: (B.ui && B.ui.lightingBakeQuality) || 'medium'});
      var vr = B.director ? ALand.core.heightEncoding(B.director.mapJson) : null;
      var D = LB.probeDims(size[0], size[1], P, vr ? Math.max(0, +vr[1] - +vr[0]) + P.headroom : 0);
      probes = D.nx * D.ny * D.nz;
    }
    return {statics: statics, gi: gi, probes: probes};
  };

  //Fingerprint of every LIGHTING-relevant input: geometry (terrain/objects reshape the
  //voxel world), materials (albedo tints the bounce), AND the lighting layers themselves —
  //unlike sound, moving a light DOES invalidate the bake.
  function _lightingFingerprint(){
    var parts = [], stack = B.layers && B.layers._stack;
    if(stack) for(var i = 0; i < stack.layers.length; i++){
      var l = stack.layers[i];
      if(l.kind === 'sound' || l.kind === 'water' || l.kind === 'paths') continue;
      parts.push(l.id + ':' + ((l.opLog && l.opLog.ops) ? l.opLog.ops.length : 0) + ':' + (l.visible ? 1 : 0));
    }
    var mats = (B.director && B.director.mapJson && B.director.mapJson.materials) || [];
    for(var m = 0; m < mats.length; m++){
      var mt = mats[m] || {};
      parts.push(mt.name + '|' + (mt.albedoColor || mt.color || ''));
    }
    var size = B.getWorldSize && B.getWorldSize();
    if(size) parts.push('w' + size[0] + 'x' + size[1]);
    return parts.join(';');
  }
  B._lightingBakeStale = function(){
    return !!(B._lightingBake && B._lightingBake.fingerprint !== _lightingFingerprint());
  };

  //Run the lighting bake against the LIVE world. params → LightBake params + optional
  //{ resolution } (height-grid input size; default 512). Promise<result|null>, stashed on
  //B._lightingBake. THIS is the function rightpanel's "Bake Lighting" button waits for —
  //its presence is what flips the panel out of its round-2 "not wired yet" copy.
  B.generateLightingBake = function(params, onProgress){
    if(B._lightingBakePromise) return B._lightingBakePromise;
    var d = B.director;
    if(!d || !B._heightReady || !B._heightReady()) return Promise.resolve(null);
    var size = B.getWorldSize(); if(!size) return Promise.resolve(null);
    var Bake = ALand.runtime.terrain && ALand.runtime.terrain.LightBake;
    if(!Bake){ console.warn('[a-faraway-land editor] LightBake not loaded'); return Promise.resolve(null); }
    var bakeFp = _lightingFingerprint();
    //One dial (draft/medium/high/ultra) expands into the whole param set; anything the caller
    //pins explicitly still wins. See LightBake.QUALITY.
    params = Bake.resolveQuality(params);
    //The height grid IS the geometry the bake's rays hit (LightBake traces the heightfield
    //directly now — there is no voxel staircase in between), so this number is the resolution
    //of every shadow edge it draws. 512 over a 4 km world means an 8 m terrain.
    var n = (params.resolution | 0) || 1024;
    var bakeT0 = Date.now();
    var vr = ALand.core.heightEncoding(d.mapJson);

    var simProgress = onProgress ? function(frac, phase){ onProgress(0.15 + 0.85 * frac, phase); } : null;
    var bakeLights = null;                 //kept for the census below (what the bake was HANDED)
    var p = B.sampleHeightGridUniform(n, onProgress ? function(frac){ onProgress(frac * 0.15, 'sampling'); } : null)
      .then(function(grid){
        if(!grid){ console.warn('[a-faraway-land editor] lighting bake: no height sampled (terrain not streamed?)'); return null; }
        var albedoGrid = Bake.sampleAlbedoGrid(_surfaceAlbedoAt, 256, size[0], size[1]);
        var g = _gatherLightBoxes();
        var lights = bakeLights = _gatherBakeLights();
        return _runLightBake(grid, albedoGrid, g.boxes, g.byAsset, lights);
      })
      .then(function(res){
        if(res){
          //Field census, always logged: a bake that darkens the world is either bad FIELDS
          //(ao/skyVis collapsed) or a bad SHADER read, and these two lines say which — no
          //guessing from a screenshot.
          var S = res.surface, N = S.n * S.n, i;
          var aoMin = 1, aoSum = 0, svMin = 1, svSum = 0, irrMax = 0;
          for(i = 0; i < N; i++){
            if(S.ao[i] < aoMin) aoMin = S.ao[i];
            if(S.skyVis[i] < svMin) svMin = S.skyVis[i];
            aoSum += S.ao[i]; svSum += S.skyVis[i];
            //All three channels: a blue light peaks in B, and scanning only R reported it dark.
            if(S.irrR[i] > irrMax) irrMax = S.irrR[i];
            if(S.irrG[i] > irrMax) irrMax = S.irrG[i];
            if(S.irrB[i] > irrMax) irrMax = S.irrB[i];
          }
          console.log('[a-faraway-land lighting bake] surface ' + S.n + '² — ao mean ' + (aoSum / N).toFixed(3) +
                      ' (min ' + aoMin.toFixed(3) + ') · skyVis mean ' + (svSum / N).toFixed(3) +
                      ' (min ' + svMin.toFixed(3) + ') · peak irradiance ' + irrMax.toFixed(2) + ' lx');
          //Quality + wall time, so the dial can be turned on evidence instead of vibes.
          res.stats.quality = params.quality || 'medium';
          res.stats.ms = Date.now() - bakeT0;
          console.log('[a-faraway-land lighting bake] emitters:', res.stats.statics, 'bounce-only,', res.stats.gi,
                      'fully-baked · terrain ' + res.stats.heightGrid + ' (' + res.stats.terrainCellM.toFixed(2) + 'm/cell)' +
                      (res.stats.objectCount ? ' · ' + res.stats.objectCount + ' objects (exact boxes)' : '') +
                      ' · probes ' + res.stats.probes +
                      ' · ' + res.stats.quality + ' in ' + (res.stats.ms / 1000).toFixed(1) + 's');
          _logEmitterCensus(res.emitters, bakeLights);
          //`lights` is stashed alongside the result because lights.json must describe the
          //SAME world the tiles describe: these are the gathered records with world-Y already
          //resolved (attachments followed, yMode applied) — exactly what the tracer saw.
          //Re-gathering at export time would re-read live authoring state that may have moved
          //since, and ship a manifest that disagrees with the baked pixels.
          B._lightingBake = {result: res, bakedAt: Date.now(), fingerprint: bakeFp,
                             stats: res.stats, lights: bakeLights || []};
          //The viewport adopts it immediately: terrain lightmap + the area lights the bake
          //has now taken over (they must leave the live scene, or we double-count them).
          B._applyLightingBake(res);
          if(B.onChange) B.onChange();
        }
        return res;
      });
    p = p.then(function(r){ B._lightingBakePromise = null; return r; },
               function(e){ B._lightingBakePromise = null; throw e; });
    B._lightingBakePromise = p;
    return p;

    function _runLightBake(grid, albedoGrid, boxes, byAsset, lights){
      if(typeof Worker === 'undefined') return _inline(grid, albedoGrid, boxes, byAsset, lights);
      return new Promise(function(resolve){
        var worker;
        try { worker = new Worker('/editor/src/light-bake-worker.js'); }
        catch(err){ console.warn('[a-faraway-land editor] light-bake worker spawn failed, running inline:', err); resolve(_inline(grid, albedoGrid, boxes, byAsset, lights)); return; }
        worker.onmessage = function(ev){
          var m = ev.data || {};
          if(m.type === 'progress'){ if(simProgress) simProgress(m.frac, m.phase); return; }
          if(m.type === 'error'){ console.error('[a-faraway-land editor] lighting bake failed:', m.message); worker.terminate(); resolve(null); return; }
          if(m.type === 'done'){ worker.terminate(); resolve(m.result || null); }
        };
        worker.onerror = function(err){ console.error('[a-faraway-land editor] light-bake worker error:', err.message); worker.terminate(); resolve(null); };
        worker.postMessage(
          {cmd: 'bake', grid: grid, w: n, h: n, worldX: size[0], worldZ: size[1],
           verticalRange: vr, objects: boxes, meshBoxes: byAsset, lights: lights,
           albedoGrid: albedoGrid, params: params},
          [grid.buffer, albedoGrid.r.buffer, albedoGrid.g.buffer, albedoGrid.b.buffer]);
      });
    }
    function _inline(grid, albedoGrid, boxes, byAsset, lights){
      return Bake.run({grid: grid, w: n, h: n, worldX: size[0], worldZ: size[1],
                       verticalRange: vr, objects: boxes, lights: lights,
                       meshInstances: function(id){ return byAsset[id] || []; },
                       albedoGrid: albedoGrid, params: params, onProgress: simProgress});
    }
  };

  //Adopt a bake into the live viewport. Two halves, and the second is the one that keeps
  //the maths honest: the static AREA lights the bake just absorbed must LEAVE the live
  //scene (LightInstancer re-syncs, and its emitter rule drops them), or their unshadowed
  //LTC direct would sit on top of the shadowed direct we just baked.
  B._applyLightingBake = function(res){
    B.ui = B.ui || {};
    //A fresh bake shows itself: it IS the scene's lighting now, not an optional overlay.
    //(The checkbox then turns it back off for an A/B look.)
    if(res && B.ui.lightingBakePreview === undefined) B.ui.lightingBakePreview = true;
    if(B.director && B.director.setLightingBake) B.director.setLightingBake(res || null);
    if(B.director && B.director.setLightingBakePreview) B.director.setLightingBakePreview(B.ui.lightingBakePreview !== false);
    if(ALand.runtime.ObjectMaterial && ALand.runtime.ObjectMaterial.setProbePreview)
      ALand.runtime.ObjectMaterial.setProbePreview(B.ui.lightingBakePreview !== false);
    _scheduleLightingRecompute();
  };

  //Preview toggle (the panel's checkbox): show/hide the baked contribution in the viewport.
  B.setLightingBakePreview = function(on){
    B.ui = B.ui || {};
    B.ui.lightingBakePreview = !!on;
    if(B.director && B.director.setLightingBakePreview) B.director.setLightingBakePreview(!!on);
    //Objects don't read the terrain's lightmap — they read the SH probe volume, which is a
    //different uniform on a different material. Gating only the terrain left the bake half
    //on: objects stayed baked with the preview off, so the A/B this checkbox exists to make
    //was lying in one direction.
    if(ALand.runtime.ObjectMaterial && ALand.runtime.ObjectMaterial.setProbePreview)
      ALand.runtime.ObjectMaterial.setProbePreview(!!on);
    _scheduleLightingRecompute();
    if(B.onChange) B.onChange();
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
    _flushObjectShaping();       //the previous action's mound, filed under the previous action
    var op = L.Operation({ layerId: layerId, kind: 'xform', toolId: 'transform', payload: payload });
    B.layers.recordStroke(layerId, op);
    L.ObjectCompositor.fold(B.layers._stack.find(layerId));
    if(B.layers._bump) B.layers._bump();
    _scheduleObjectRecompute();
    _scheduleObjectShaping(layerId, op.action);   //a moved house takes its pad with it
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
    var id = _targetLayerId();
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
      if(l.kind !== 'paths' || !l.visible || !_ancestorsVisible(stack, l)) continue;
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

  //--- route solve cache -------------------------------------------------------
  //PathSolve runs are cached per pathId keyed by a geometry+params signature, so plan
  //building (texture fold), the overlay, and node drags don't re-solve unchanged routes.
  B._routeSolves = B._routeSolves || {};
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
    for(var i = 0; i < pts.length; i++) s += pts[i].x.toFixed(2) + ',' + (pts[i].y || 0).toFixed(2) + ',' + pts[i].z.toFixed(2) + '|';
    //Every param is solve- or ribbon-relevant; fingerprint them all so a retarget always
    //re-solves (params are a small flat object built by _routeParams — stable key order).
    s += ';' + JSON.stringify(def.params || {});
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
    //Drop the solve of anything whose anchors moved.
    for(var k in B._routeSolves){
      if(!B._routeSolves.hasOwnProperty(k) || !B._routeSolves[k]) continue;
      if(JSON.stringify(prevA[k] || null) !== JSON.stringify(anchors[k] || null)){
        B._routeSolves[k].stale = true;
        //Its ROADBED just moved, so the terrain cut to the old one is now wrong. Remember it;
        //_syncJunctionCarves re-files the carve. Without this, drawing a new road that meets
        //an existing one silently leaves the existing road's excavation at its old depth —
        //the new junction agrees on a height that only one of the two roads is dug to.
        (B._anchorDirty || (B._anchorDirty = {}))[k] = true;
      }
    }
    return list;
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
    var p = def.params || {};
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
                            !!(B._kitHasState && B._kitHasState(p.kitId, 'bridge')),
                autoStairs: p.autoStairs !== false }
    });
    if(!solve) return null;
    var fell = B._ground0Stats.fallback;
    e = { sig: sig, covSig: sig + '#' + _spansSig(solve), solve: solve,
          //No junction mask: a road paints straight through a junction (see
          //_routeJunctionMask). The disc's own paint rides beside the ribbons in the fold.
          sampler: PS.ribbonSampler(solve, p.widthM, (p.blendM != null ? p.blendM : p.featherM)) };
    B._routeSolves[def.pathId] = e;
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
  var ROUTE_CARVE_LAYER = 'Route carves';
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
  var JUNCTION_CARVE_PREFIX = 'junction:';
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
    var wDef = widest ? (B._routeDefs()[widest.pathId] || null) : null;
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
      var defs = B._routeDefs();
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
    if(!PJ || !d || !size || !B._routeJunctions) return;

    //Agree on the heights BEFORE cutting anything to them; the settle marks every route whose
    //bed moved, which is what the drain below re-carves.
    _settleJunctions();

    //Routes whose roadbed moved because a junction anchor changed: re-cut the ground to the
    //bed they now have. _commitRouteCarve is deliberate here rather than _refileRoute — the
    //route's own definition has not changed, only its solved height, and _refileRoute would
    //re-enter this function.
    var dirty = B._anchorDirty || null;
    if(dirty){
      B._anchorDirty = null;
      var rdefs = B._routeDefs();
      _carveCascading = true;
      for(var dk in dirty){
        if(!dirty.hasOwnProperty(dk) || !rdefs[dk]) continue;
        var de = B._ensureRouteSolve(rdefs[dk]);
        if(de && de.solve) _commitRouteCarve(rdefs[dk], de, group);
      }
      _carveCascading = false;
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
    if(_pending || _foldRunning){
      _pendingJunctionSync = { group: (group != null ? group : null) };
      return;
    }
    _fileJunctionCarves(group);
  }
  //Armed by _syncJunctionCarves when a fold is in flight; fired by _runRecompute's completion
  //hook. Null whenever no crossing is waiting on the ground to settle.
  var _pendingJunctionSync = null;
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
    _afterDeltaCommit();
  }
  B._syncJunctionCarves = _syncJunctionCarves;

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
    var defs = B._routeDefs ? B._routeDefs() : {};

    //Which junction carves the fold is currently applying (newest bake op per routeId wins,
    //null-bake = retired), so "the disc was never dug" is visible instead of inferred.
    var filed = {}, ls = B.layers._stack.layers;
    for(var li = 0; li < ls.length; li++){
      var l = ls[li];
      if(l.kind !== 'terrain' || l.name !== ROUTE_CARVE_LAYER || !l.opLog) continue;
      for(var oi = 0; oi < l.opLog.ops.length; oi++){
        var pl = l.opLog.ops[oi] && l.opLog.ops[oi].payload;
        if(pl && pl.routeId && pl.routeId.indexOf(JUNCTION_CARVE_PREFIX) === 0){
          filed[pl.routeId.slice(JUNCTION_CARVE_PREFIX.length)] = !!pl.bakeId;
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
        lift: RMB.surfaceLiftFor(mat, RMB.worstReliefFor(d)),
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
      var lift = RMB.surfaceLiftFor(mat, RMB.worstReliefFor(d));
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
    var assets0 = _allRouteCarveAssets();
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
    var assets = _allRouteCarveAssets();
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
      if(routeId.indexOf(JUNCTION_CARVE_PREFIX) === 0){
        if(!PJ || !B._routeJunctions) return null;
        var jid = routeId.slice(JUNCTION_CARVE_PREFIX.length);
        var list = B._routeJunctions() || [], jn = null;
        for(var i = 0; i < list.length; i++) if(String(list[i].id) === jid) jn = list[i];
        if(!jn) return { gone: true };
        return PJ.rasterizeCarve(jn, { sampleHeight: _routeGroundSampler(routeId), gridSpacing: 1,
                                       surfaceOffsetM: _junctionSurfaceOffset(jn) });
      }
      if(!PS || !B._routeDefs) return null;
      var def = B._routeDefs()[routeId] || null;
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
      ((_pending || _foldRunning)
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
    if(!B.director || !PS || !B._routeDefs || !B._ensureRouteSolve) return Promise.resolve(null);
    function collect(){
      var defs = B._routeDefs(), out = [], id;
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
        var sv = list[k].sv, off = PS.surfaceOffsetAt(sv), deck = PS.bridgeWeight(sv);
        B.resetGround0Stats();
        var n = 0, sq = 0, worst = 0, at = null;
        for(var i = 0; i < sv.x.length; i++){
          var s = sv.s[i];
          if(deck(s) < 0.999) continue;
          var g = B.ground0At(sv.x[i], sv.z[i], NaN);
          if(!(g === g)) continue;
          var r = g - (sv.y[i] + off(s));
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
        if(_pending || _foldRunning || _pendingJunctionSync || _groundGaps()) quiet = 0; else quiet++;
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
    var assets = _allRouteCarveAssets();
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
      if(PJ && id.indexOf(JUNCTION_CARVE_PREFIX) !== 0){
        var mf = PJ.mask(id, junctions);
        maskNow = mf ? mf(x, z).toFixed(3) : '1.000 (meets nothing)';
      }
      rows.push({ carve: id, contributes: dv.toFixed(3) + ' m', 'mask now': maskNow,
                  suspect: (PJ && id.indexOf(JUNCTION_CARVE_PREFIX) !== 0 && Math.abs(dv) > 0.05 &&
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
      var off = _junctionSurfaceOffset(jn);
      var target = PJ.heightAt(jn, x, z) + off;
      var t = 1;
      if(over > 0){ var u = 1 - over / feather; t = u * u * (3 - 2 * u); }
      //What the junction's own FILED carve is contributing right here, so the two can be read
      //against each other: if `cut from pre` and `filed` disagree by metres while `pre` is
      //steady, it is the junction's PLANE that moved since the carve was filed, not the ground.
      var mine = null;
      for(var q = 0; q < assets.length; q++){
        if(assets[q]._alandRouteId === JUNCTION_CARVE_PREFIX + jn.id) mine = assets[q];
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
      ((_pending || _foldRunning)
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
      var rebuilt = _composeHeightTileFromPristine(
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
        ((_pending || _foldRunning) ? '  ⚠ A FOLD IS IN FLIGHT — re-run once it settles.' : ''));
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
    if(!d || !B.layers || !B._routeDefs){ console.warn('[a-faraway-land] recarveRoutes: no director'); return Promise.resolve(0); }
    var defs = B._routeDefs(), ids = [], id;
    for(id in defs) if(defs.hasOwnProperty(id)) ids.push(id);
    if(!ids.length){ console.log('[a-faraway-land] recarveRoutes: no routes.'); return Promise.resolve(0); }
    //Agree on the heights FIRST, so every carve is cut to a settled bed rather than to one that
    //the junction pass is about to move. (The settle solves against the ground too, so it runs
    //again below once the corridors are warm — the second pass is cheap and it is the one that
    //counts.)
    _settleJunctions();
    return _warmRouteCorridors(ids).then(function(warmed){
      return _recarveRoutesNow(ids, warmed);
    });
  };

  //Warm the LOD-0 ground under every named route's corridor.
  function _warmRouteCorridors(ids){
    var defs = B._routeDefs(), chain = Promise.resolve(0), total = 0;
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
    var defs = B._routeDefs();
    //Re-settle on the ground we now have: the first settle ran against whatever was resident.
    var rounds = _settleJunctions();
    B.resetGround0Stats();
    var group = null, n = 0;
    //One group so the whole re-cut is a single Ctrl+Z, and the cascade guard is on because we
    //are already re-carving everything — letting each commit dirty its neighbours would just
    //re-file the same roads again behind us.
    _carveCascading = true;
    try {
      for(var i = 0; i < ids.length; i++){
        var def = defs[ids[i]];
        var e = B._ensureRouteSolve(def);
        if(!e || !e.solve) continue;
        _commitRouteCarve(def, e, group);
        n++;
      }
    } finally { _carveCascading = false; }
    //And the discs, which wait for the fold (see _syncJunctionCarves).
    _syncJunctionCarves(group);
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
    if(!PS || !PS.carveWeight || !B._routeDefs) return null;
    var defs = B._routeDefs(), out = [];
    for(var id in defs){
      if(!defs.hasOwnProperty(id) || id === pathId) continue;
      var e = B._ensureRouteSolve(defs[id]);
      if(!e || !e.solve) continue;
      out.push(PS.carveWeight(e.solve, { gridSpacing: 1, mask: _routeJunctionMask(id) }));
    }
    return out.length ? out : null;
  }
  //⚠ THE SHARE IS ONLY RIGHT IF BOTH SIDES KNOW ABOUT IT. Road A carved with B as a peer takes
  //half the lens; if B's own grid is a stale one that still takes all of it, the pair sum to 1.5
  //and the ground is over-cut by half instead of by all. So a carve that lands on ground another
  //route also reaches makes that route dirty, and phase A re-cuts it in the same commit.
  //`_carveCascading` stops the favour being returned forever: the re-cut routes do not re-dirty
  //the one that asked.
  var _carveCascading = false;
  function _dirtyOverlappingRoutes(pathId, solve){
    var PS = ALand.runtime.terrain && ALand.runtime.terrain.PathSolve;
    if(_carveCascading || !PS || !PS.carveWeight || !solve || !B._routeDefs) return;
    var mine = PS.carveWeight(solve, { gridSpacing: 1 }).aabb;
    var defs = B._routeDefs();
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
      sampleHeight: _routeGroundSampler(pathId), gridSpacing: 1,
      mask: _routeJunctionMask(pathId),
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
    var layerId = _ensureRouteCarveLayer();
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
    if(solveEntry && solveEntry.solve){
      _dirtyOverlappingRoutes(def.pathId, solveEntry.solve);
      //Provisional if any sample fell through to the finest-RESIDENT read: that is a road cut
      //into a box-filtered hill, which is the bug this whole path exists to stop. Warm the
      //corridor and re-file into the same undo group.
      if(st.fallback > fell0) _armGroundRecarve(def.pathId, group, solveEntry.solve);
    }
    _afterDeltaCommit();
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
        var def = B._routeDefs()[pathId];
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
        _syncJunctionCarves(group);
      } finally { delete _groundRecarving[pathId]; }
    }, function(){ delete _groundRecarving[pathId]; });
  }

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
    _scheduleRouteMeshes();
    _scheduleObjectRecompute();
    _scheduleTextureRecompute();
    if(B.onChange) B.onChange();
  }
  //File a route def as a `path` op on the paths layer. Returns the op (its .action seeds
  //the undo group the carve op joins) or null.
  B._placeRoute = function(def, toolId){
    var layerId = _targetPathsLayerId();
    if(layerId == null || !def || !def.pathId) return null;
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
    _commitRouteCarve(next, e, op.action);
    //Junctions last: this route's arm carve has just been filed with the disc masked out of
    //it, so the disc has to be cut by its junction in the same undo group or the crossing is
    //left as a plug of untouched ground between two benched roads.
    _syncJunctionCarves(op.action);
    if(next.params && next.params.materialId) B._ensureRouteTextureLayer(next.params.materialId);
    return true;
  }
  //Re-edit a stored route's control points (node drag / draw-through edit). `joins` —
  //optional endpoint-snap records ([{node, toPath, toNode}]) computed by the gesture.
  B._editRoute = function(pathId, newPoints, joins){
    var defs = B._routeDefs(), def = defs[pathId];
    if(!def || !newPoints || newPoints.length < 2) return false;
    var pts2 = newPoints.map(function(p){ return { x: p.x, y: p.y || 0, z: p.z }; });
    //Dragging a node until the two ends meet closes the ring, and dragging one away reopens
    //it — the shape follows the geometry rather than whatever it was when it was drawn. An
    //explicit Line/Loop choice still overrides, since it is stored on the def.
    var next = { pathId: pathId, curve: def.curve, seed: def.seed, params: def.params, palette: def.palette,
                 joins: (joins !== undefined ? joins : def.joins) || null,
                 closed: !!(B._shouldCloseRoute && B._shouldCloseRoute(pts2, def.params)),
                 points: pts2 };
    return _refileRoute(next, 'route-edit');
  };
  //Retarget selected routes: merge a params PATCH ({materialId} / {kitId} / {widthM…})
  //into each route's stored params and re-file — "make this path this texture / mesh set
  //instead". One undoable group per route.
  B._patchRouteParams = function(pathIds, patch){
    var defs = B._routeDefs(), n = 0;
    for(var i = 0; i < (pathIds || []).length; i++){
      var def = defs[pathIds[i]];
      if(!def) continue;
      var params = {}, k;
      for(k in def.params){ if(def.params.hasOwnProperty(k)) params[k] = def.params[k]; }
      for(k in patch){ if(patch.hasOwnProperty(k)) params[k] = patch[k]; }
      var next = { pathId: def.pathId, curve: def.curve, seed: def.seed, palette: def.palette,
                   joins: def.joins || null, closed: !!def.closed, params: params,
                   points: def.points.map(function(p){ return { x: p.x, y: p.y || 0, z: p.z }; }) };
      if(_refileRoute(next, 'route-retarget')) n++;
    }
    return n;
  };
  //Open or close selected routes: a ring instead of a line, or back again. Not a params
  //patch — `closed` is a property of the route's SHAPE, and the solver reads it off the def
  //to decide whether to wrap its grade envelopes and skip endpoint anchoring. Closing needs
  //three points; below that there is no shape to close.
  B._setRouteClosed = function(pathIds, closed){
    var defs = B._routeDefs(), n = 0;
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
                   points: def.points.map(function(p){ return { x: p.x, y: p.y || 0, z: p.z }; }) };
      if(_refileRoute(next, 'route-close')) n++;
    }
    return n;
  };
  //Transform selected routes: the shared SEL gesture payload (dx/dz/dAngle/dScale about a
  //pivot) applied to every CONTROL POINT, then a full re-file per route (the roadbed and
  //carve are functions of the points, so a moved route re-solves against its new ground).
  B._transformRoutes = function(pathIds, xp){
    var defs = B._routeDefs(), n = 0;
    var ca = Math.cos(xp.dAngle || 0), sa = Math.sin(xp.dAngle || 0);
    var sc = (xp.dScale != null ? xp.dScale : 1), pvx = xp.pivotX || 0, pvz = xp.pivotZ || 0;
    for(var i = 0; i < (pathIds || []).length; i++){
      var def = defs[pathIds[i]];
      if(!def) continue;
      var pts = def.points.map(function(p){
        var ox = p.x - pvx, oz = p.z - pvz;
        return { x: pvx + sc * (ca * ox - sa * oz) + (xp.dx || 0), y: p.y || 0,
                 z: pvz + sc * (sa * ox + ca * oz) + (xp.dz || 0) };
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
    var defs = B._routeDefs(), out = [];
    for(var i = 0; i < (pathIds || []).length; i++){
      var def = defs[pathIds[i]];
      if(!def) continue;
      var next = { pathId: 'route-' + (B._routeSeq = (B._routeSeq || 0) + 1) + '-' + ((Math.random() * 1e6) | 0),
                   curve: def.curve, seed: def.seed, params: def.params, palette: def.palette,
                   closed: !!def.closed,
                   //Same as a transform: the copy sits somewhere else, so it finds its own.
                   joins: null,
                   points: def.points.map(function(p){ return { x: p.x + (dx || 0), y: p.y || 0, z: p.z + (dz || 0) }; }) };
      if(_refileRoute(next, 'route-duplicate')) out.push(next.pathId);
    }
    return out;
  };
  //Route ids whose ANY control point falls inside a marquee/lasso selection descriptor.
  B._routeIdsInSelection = function(desc){
    var SM = ALand.runtime.tools.SelectionMask, defs = B._routeDefs(), out = [];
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
    var layerId = _targetPathsLayerId();
    var defs = B._routeDefs(), def = defs[pathId];
    if(layerId == null || !def) return false;
    var op = L.Operation({ layerId: layerId, kind: 'path', toolId: 'route-delete',
                           payload: { pathId: pathId, removed: true } });
    B.layers.recordStroke(layerId, op);
    ALand.runtime.layers.ObjectCompositor.fold(B.layers._stack.find(layerId));
    _commitRouteCarve({ pathId: pathId, params: def.params }, null, op.action);
    delete B._routeSolves[pathId];
    _afterRouteChange();
    return true;
  };
  //The full commit used by the drawing tool: file the def, carve, and make sure the
  //ribbon's texture layer exists. `def` arrives solved (bridge attaches instances/spans).
  B._commitRouteAll = function(def, solveEntry, toolId){
    var op = B._placeRoute(def, toolId);
    if(!op) return false;
    _commitRouteCarve(def, solveEntry, op.action);
    //A freshly drawn route may have just CREATED a junction (that is what its joins are), so
    //the discs get cut in the same undo group as the road that made them.
    _syncJunctionCarves(op.action);
    if(def.params && def.params.materialId) B._ensureRouteTextureLayer(def.params.materialId);
    return true;
  };

  //Re-sync placed instances (e.g. after an asset's import scale changed in the inspector) so the
  //new base scale takes effect immediately. Cheap — modest instance counts.
  B._refreshObjects = function(){ _scheduleObjectRecompute(); _scheduleObjectShaping(null); };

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

  //The newest shaping grid for an objects layer (the one the fold currently applies), or null.
  function _objectShapeAsset(shapeLayerId){
    var ls = B.layers._stack.layers;
    for(var i = 0; i < ls.length; i++){
      var l = ls[i];
      if(l.kind !== 'terrain' || l.name !== OBJECT_SHAPE_LAYER || !l.opLog) continue;
      for(var j = l.opLog.ops.length - 1; j >= 0; j--){
        var op = l.opLog.ops[j], p = op && op.payload;
        if(op && op.kind === 'bake' && p && p.shapeLayerId === shapeLayerId){
          return (p.bakeId && B._bakeAssets) ? B._bakeAssets[p.bakeId] : null;
        }
      }
    }
    return null;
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
    var cache = {};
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
      out.push({ x: it.x, z: it.z, kind: sh.kind, radiusM: sh.radiusM * s,
                 heightM: sh.heightM, innerM: sh.innerM * s });
    }
    return out;
  }

  //Rasterize + file one objects layer's shaping. `group` ties it to the placement op so a single
  //undo reverts object and ground together. A layer with nothing left to shape files a null-bake
  //supersede — the previous grid stops folding, and the ground comes back.
  function _commitObjectShaping(objectsLayerId, group){
    var OS = ALand.runtime.terrain && ALand.runtime.terrain.ObjectShaping;
    var d = B.director;
    var size = B.getWorldSize();
    if(!OS || !d || !size) return;
    var layer = B.layers._stack.find(objectsLayerId);
    if(!layer) return;
    var items = _objectShapeItems(layer);
    var had = !!_objectShapeAsset(objectsLayerId);
    if(!items.length && !had) return;          //nothing to shape and nothing to undo — no op

    var layerId = _ensureObjectShapeLayer();
    var payload = { shapeLayerId: objectsLayerId, bakeId: null };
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
    _afterDeltaCommit();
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
      if(refile && n) _commitObjectShaping(objectsLayerId, group);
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
  var _shapeTimer = null, _shapePending = {}, _shapeGroup = null;
  function _flushObjectShaping(){
    if(_shapeTimer){ clearTimeout(_shapeTimer); _shapeTimer = null; }
    var pending = _shapePending, g = _shapeGroup, id;
    _shapePending = {}; _shapeGroup = null;
    for(id in pending){ if(pending.hasOwnProperty(id)) _commitObjectShaping(id, g); }
  }
  function _scheduleObjectShaping(objectsLayerId, group){
    if(objectsLayerId) _shapePending[objectsLayerId] = 1;
    else {   //null = "whatever is out there" (an asset's shape config changed under us)
      var ls = B.layers._stack.layers;
      for(var i = 0; i < ls.length; i++) if(ls[i].kind === 'objects') _shapePending[ls[i].id] = 1;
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
      if(pl) _warmObjectShapeGround(pid, _objectShapeItems(pl), null, false);
    }
    _shapeTimer = setTimeout(_flushObjectShaping, 250);
  }
  B._scheduleObjectShaping = _scheduleObjectShaping;
  B._flushObjectShaping = _flushObjectShaping;

  //The active objects layer's procedural mask spec (or null when inactive). bridge.js scatter/
  //line/path gate each candidate point by it, so placement respects height/slope/aspect/curvature/insolation/wind.
  B._activeObjectMask = function(){
    var id = _targetObjectLayerId(), l = id ? B.layers._stack.find(id) : null;
    if(!l) return null;
    var m = _gateOf(l.maskRef).mask;
    return (m && L.maskActive && L.maskActive(m)) ? m : null;
  };
  //Every OTHER gate on the active objects layer's placement: its linked library mask, plus
  //each ancestor folder's procedural mask and linked mask (objects have no compositing — a
  //folder's masks simply gate everything placed under it). → { refs:[maskRef], procs:[spec] }.
  B._activeObjectGates = function(){
    var id = _targetObjectLayerId(), stack = B.layers._stack, l = id ? stack.find(id) : null;
    var out = { refs: [], procs: [] };
    if(!l) return out;
    //The layer's own link: a one-step live mask already came back as _activeObjectMask's spec.
    var lg = _gateOf(l.maskRef);
    if(lg.maskRef) out.refs.push(lg.maskRef);
    var p = l.parentId, guard = 0;
    while(p && guard++ < 64){
      var g = stack.find(p); if(!g) break;
      if(!g.root){
        var gg = _gateOf(g.maskRef);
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
    B.director._objectInstancer.setPreviewInstances(instances || [], _objectReplayCtx().resolveAsset);
  };
  //ADD to the ghost preview instead of replacing it. Scatter is the only caller and the only
  //tool that needs it: it accumulates a stroke a few instances at a time, so replacing the whole
  //preview per dab made the brush quadratic in the number of tufts painted.
  B._previewObjectsAppend = function(instances){
    if(!B.director || !B.director._objectInstancer || !instances || !instances.length) return;
    B.director._objectInstancer.appendPreviewInstances(instances, _objectReplayCtx().resolveAsset);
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
    _flushObjectShaping();       //the previous action's mound, filed under the previous action
    var op = L.Operation({ layerId: layerId, kind: 'erase', toolId: 'erase', payload: { removedIds: removed } });
    B.layers.recordStroke(layerId, op);
    L.ObjectCompositor.fold(layer);
    if(B.layers._bump) B.layers._bump();
    _scheduleObjectRecompute();
    _scheduleObjectShaping(layerId, op.action);   //erasing a tree takes its mound with it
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
    _flushObjectShaping();       //the previous action's mound, filed under the previous action
    var op = L.Operation({ layerId: layerId, kind: 'erase', toolId: 'delete', payload: { removedIds: ids.slice() } });
    B.layers.recordStroke(layerId, op);
    L.ObjectCompositor.fold(layer);
    if(B.layers._bump) B.layers._bump();
    _scheduleObjectRecompute();
    _scheduleObjectShaping(layerId, op.action);
    if(B.onChange) B.onChange();
    return ids.length;
  };

  //Recompute the chunk a change belongs to. Structural changes (move/delete with no
  //layer) touch both; texture recompute is idempotent so running it spuriously is safe.
  function _recomputeFor(layer, op){
    var chunk = layer ? B.layers._stack.chunkOf(layer) : null;
    if(chunk === 'objects'){ _scheduleObjectRecompute(); return; }
    if(chunk === 'sound'){ _scheduleSoundRecompute(); return; }
    //Ambience beds. Without this branch a bed fell through to the catch-all below and every
    //visibility toggle, opacity nudge and playlist assignment kicked a FULL terrain + texture
    //+ object + lighting recompute — seconds of work to change which clip a region plays, and
    //very visible mid-paint. A bed touches exactly two things: its painted overlay and the
    //soundscape.
    if(chunk === 'bed'){ _scheduleSoundRecompute(); if(B._refreshAmbience) B._refreshAmbience(); return; }
    if(chunk === 'lighting'){ _scheduleLightingRecompute(); return; }
    if(chunk === 'water'){ _scheduleWaterRecompute(); return; }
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
      _scheduleSoundRedrop();                   //emitters drop onto the same moved ground
      _scheduleLightingRedrop();                //…and ground-relative lights re-seat too
      //Routes need MORE than a re-drop: their cached solve is keyed on geometry + params
      //only, so the ground is not in the signature. A visibility toggle, opacity nudge,
      //reorder or undo re-folds the terrain and re-bends the meshes against a profile —
      //and a span classification — derived from the OLD surface. Solves are cheap and the
      //sig check keeps this from thrashing.
      if(B._invalidateRouteSolves) B._invalidateRouteSolves();
    }
    else { _scheduleRecompute(); _scheduleTextureRecompute(); _scheduleObjectRecompute(); _scheduleSoundRecompute(); _scheduleLightingRecompute(); }
  }
  B.layers.onRecompose = function(layer, op){ _recomputeFor(layer || null, op || null); };
  B.layers.onDeleteOp  = function(){ _scheduleRecompute(); _scheduleTextureRecompute(); _scheduleObjectRecompute(); _scheduleSoundRecompute(); _scheduleLightingRecompute(); };

  //File a selection TRANSFORM as one replayable Operation (height or coverage). The live
  //tiles were already deformed by the gizmo's preview (height) or will be folded on the
  //scheduled recompute (coverage); recording the op is what makes it survive recompute,
  //undo (op-log pop + replay), save, and reload. Defaults to the active layer; `extra`
  //(optional) = { layerId, group } for the coverage ops a geometry cut/paste files on
  //the texture layers it carries along (group-tagged so undo treats them as one action).
  //Returns the filed Operation (its .action seeds the group id) or null.
  B._fileTransform = function(payload, extra){
    var layerId = (extra && extra.layerId != null) ? extra.layerId : _targetLayerId();
    if(layerId == null) return null;
    var op = L.Operation({ layerId: layerId, kind: 'transform', toolId: 'transform', payload: payload,
                           group: extra && extra.group != null ? extra.group : null });
    B.layers.recordStroke(layerId, op);
    var layer = B.layers._stack.find(layerId);
    var chunk = layer && B.layers._stack.chunkOf(layer);
    if(chunk === 'texture'){
      _scheduleTextureRecompute();              //coverage transform only shows once re-folded
    } else if(chunk === 'terrain'){
      if(B._needsFold && B._needsFold()) B._scheduleRecompute();   //else the live preview tiles stand
      if(_textureDependsOnHeight()) _scheduleTextureRecompute();   //masks track the moved surface
      _scheduleObjectRedrop();                  //ground moved under any placed objects
      _scheduleSoundRedrop();                   //…and under any placed emitters
      _scheduleLightingRedrop();                //…and under any placed lights
    } else {
      _scheduleRecompute(); _scheduleTextureRecompute();
    }
    if(B.onChange) B.onChange();
    return op;
  };

  //--- navmesh (the avatar↔world interface) ------------------------------------
  //Bake the traction field NavmeshBake derives (slope × material movement × water ×
  //painted overrides × path roadbeds × solid objects) — the terrain side of the
  //a-land-avatar-contract. Same rails as the acoustic bake: uniform LOD-0 heights,
  //thread-bound samplers pre-flattened for the worker, result parked on B._navmeshBake
  //with a staleness fingerprint, written at Bake & Export. Painting (walk/block/sink)
  //files 'paint' dab ops on navmesh layers exactly like the water masks — undo/history/
  //save for free; spawn markers ride the same op log as 'place' instances.

  function _targetNavmeshLayerId(){
    var id = _targetLayerId();
    var l = id ? B.layers._stack.find(id) : null;
    if(l && l.kind === 'navmesh') return id;
    var ls = B.layers._stack.layers;
    for(var i = 0; i < ls.length; i++) if(ls[i].kind === 'navmesh') return ls[i].id;
    return null;
  }

  //File one navmesh paint stroke (walkPaint/blockPaint/sinkPaint) as ONE undoable op.
  //sinkPaint carries its authored depth (m) in the payload — the fold reads it back.
  B._fileNavPaintStroke = function(baseId, dabs, radiusM, erase, extra){
    if(!dabs || !dabs.length) return false;
    var layerId = _targetNavmeshLayerId();
    if(layerId == null) return false;
    var payload = { radius: radiusM, dabs: dabs };
    if(extra) for(var k in extra){ if(extra.hasOwnProperty(k)) payload[k] = extra[k]; }
    var op = L.Operation({ layerId: layerId, kind: 'paint',
                           toolId: erase ? baseId + 'Erase' : baseId,
                           payload: payload });
    B.layers.recordStroke(layerId, op);
    if(B.layers._bump) B.layers._bump();
    if(B.onChange) B.onChange();
    if(B._updateNavPaintOverlay) B._updateNavPaintOverlay();
    _scheduleNavAutoRebake();
    return true;
  };

  //All visible navmesh layers' paint ops for one tool family, stack + log order.
  function _navPaintOps(baseId){
    var stack = B.layers._stack, layers = stack.layers, out = [];
    for(var i = 0; i < layers.length; i++){
      var l = layers[i];
      if(l.kind !== 'navmesh' || !l.visible || !_ancestorsVisible(stack, l) || !l.opLog) continue;
      var ops = l.opLog.ops;
      for(var j = 0; j < ops.length; j++){
        var op = ops[j];
        if(op.kind === 'paint' && (op.toolId === baseId || op.toolId === baseId + 'Erase')) out.push(op);
      }
    }
    return out;
  }

  //Fold the painted overrides into bake-resolution float grids { walk, block, sinkM }.
  //walk/block are 0/1 coverage (the _rasterPaintOps idiom); sinkM writes each op's
  //authored depth in metres (later ops overwrite — erase restores 0). Null when nothing
  //is painted at all.
  function _foldNavmeshPaint(nq, size){
    var walkOps = _navPaintOps('walkPaint'), blockOps = _navPaintOps('blockPaint');
    var sinkOps = _navPaintOps('sinkPaint');
    if(!walkOps.length && !blockOps.length && !sinkOps.length) return null;
    var N = nq * nq;
    var out = { walk: new Float32Array(N), block: new Float32Array(N), sinkM: new Float32Array(N) };
    var wMask = _rasterPaintOps(walkOps, 'walkPaintErase', nq, nq, 0, 0, size[0], size[1]);
    var bMask = _rasterPaintOps(blockOps, 'blockPaintErase', nq, nq, 0, 0, size[0], size[1]);
    var i;
    if(wMask) for(i = 0; i < N; i++) out.walk[i] = wMask[i];
    if(bMask) for(i = 0; i < N; i++) out.block[i] = bMask[i];
    for(var o = 0; o < sinkOps.length; o++){
      var op = sinkOps[o], p = op.payload || {};
      var v = op.toolId === 'sinkPaintErase' ? 0 : (p.sinkDepthM != null ? +p.sinkDepthM : 0.2);
      var dabs = p.dabs || [];
      var r = Math.max(0.5, (p.radius || 10) / (size[0] / nq)), r2 = r * r;
      for(var d = 0; d < dabs.length; d++){
        var cx = dabs[d].worldX / size[0] * nq - 0.5, cy = dabs[d].worldZ / size[1] * nq - 0.5;
        var x0 = Math.max(0, Math.round(cx - r)), x1 = Math.min(nq - 1, Math.round(cx + r));
        var y0 = Math.max(0, Math.round(cy - r)), y1 = Math.min(nq - 1, Math.round(cy + r));
        for(var y = y0; y <= y1; y++){
          for(var x = x0; x <= x1; x++){
            var ddx = x - cx, ddy = y - cy;
            if(ddx * ddx + ddy * ddy <= r2) out.sinkM[y * nq + x] = v;
          }
        }
      }
    }
    return out;
  }

  //Spawn markers: 'place' instances with navKind on navmesh layers.
  B._placeNavMarker = function(instance){
    var layerId = _targetNavmeshLayerId();
    if(layerId == null || !instance) return false;
    var op = L.Operation({ layerId: layerId, kind: 'place', toolId: 'spawn',
                           payload: { instances: [instance] } });
    B.layers.recordStroke(layerId, op);
    if(B.layers._bump) B.layers._bump();
    if(B.onChange) B.onChange();
    if(B._updateNavPaintOverlay) B._updateNavPaintOverlay();
    _scheduleNavAutoRebake();
    return true;
  };
  function _gatherNavSpawns(){
    var stack = B.layers._stack, layers = stack.layers, out = [];
    for(var i = 0; i < layers.length; i++){
      var l = layers[i];
      if(l.kind !== 'navmesh' || !l.visible || !_ancestorsVisible(stack, l)) continue;
      var insts = ALand.runtime.layers.ObjectCompositor.fold(l);
      for(var j = 0; j < insts.length; j++){
        var it = insts[j];
        if(it && it.navKind) out.push({ id: it.id, x: it.x, z: it.z, kind: it.navKind, label: it.label || '' });
      }
    }
    return out;
  }
  B._navSpawns = _gatherNavSpawns;

  //Solid placed objects as navmesh blockers + walkable-top surfaces. Own gather (not
  //the light one) because navmesh needs the walkable/tag annotations, but the same
  //one-definition rules: occlusionOf says what blocks (solid walls yes, foliage no),
  //walkableOf says what carries ('top' = box top; 'collider' rides the soup gather
  //below and keeps the box itself walkable:'none').
  function _gatherNavmeshBoxes(){
    var d = B.director, out = [];
    var plan = _buildObjectPlan();
    for(var p = 0; p < plan.length; p++){
      var insts = plan[p].instances || [];
      for(var i = 0; i < insts.length; i++){
        var inst = insts[i];
        var a = (B.objects && B.objects.getAsset) ? B.objects.getAsset(inst.assetId) : null;
        if(!a || !a.size) continue;
        var cfg = a.config || {};
        if(ALand.runtime.ObjectLibrary.occlusionOf(cfg) !== 'solid') continue;
        var sA = ALand.runtime.ObjectLibrary.scaleAxesOf(inst);
        var wk = ALand.runtime.ObjectLibrary.walkableOf(cfg);
        if(wk === 'collider' && !a._colliderScene) wk = 'top';   //degrade without a hull
        out.push({
          id: inst.id, x: inst.x, z: inst.z,
          y: (d && d.getHeightAt) ? d.getHeightAt(inst.x, inst.z) + (inst.yOffset || 0) : null,
          yaw: inst.rotationY || 0,
          sx: a.size.x * sA[0], sy: a.size.y * sA[1], sz: a.size.z * sA[2],
          walkable: wk === 'top' ? 'top' : 'none',
          tag: cfg.surfaceType || 'default'
        });
      }
    }
    return out;
  }

  //Collision-hull triangle soups for walkable:'collider' instances — EDITOR-ONLY input
  //(the parsed hull lives on asset._colliderScene for this session; the bake exports
  //derived patches, so the runtime never needs the hull itself). World-space Float32
  //triangles, pre-filtered to upward faces (n.y ≥ cos 50°), capped per instance.
  var SOUP_MAX_TRIS = 20000, SOUP_UP_COS = Math.cos(50 * Math.PI / 180);
  function _gatherSurfaceSoups(){
    var out = [];
    if(typeof THREE === 'undefined') return out;
    var d = B.director;
    var plan = _buildObjectPlan();
    for(var p = 0; p < plan.length; p++){
      var insts = plan[p].instances || [];
      for(var i = 0; i < insts.length; i++){
        var inst = insts[i];
        var a = (B.objects && B.objects.getAsset) ? B.objects.getAsset(inst.assetId) : null;
        if(!a || !a._colliderScene) continue;
        var cfg = a.config || {};
        if(ALand.runtime.ObjectLibrary.walkableOf(cfg) !== 'collider') continue;
        //Per-axis scale is applied in the ASSET-LOCAL frame and then yawed, matching
        //ObjectInstancer's M = T · Ry(yaw) · S — scale first, spin second. (`sy` below is
        //sin(yaw), which is why the scale factors are sAx/sAy/sAz.)
        var sA = ALand.runtime.ObjectLibrary.scaleAxesOf(inst);
        var sAx = sA[0], sAy = sA[1], sAz = sA[2];
        var yaw = inst.rotationY || 0, cy = Math.cos(yaw), sy = Math.sin(yaw);
        //Ground the hull the way the instancer grounds the render mesh: lowest point
        //of the RENDER scene sits on the terrain (yRef − minY·s) — a VERTICAL measure,
        //so it follows the vertical factor.
        if(a._navMinY == null){
          try { a._navMinY = new THREE.Box3().setFromObject(a.scene || a._colliderScene).min.y; }
          catch(e){ a._navMinY = 0; }
        }
        var baseY = ((d && d.getHeightAt) ? d.getHeightAt(inst.x, inst.z) : 0)
                  + (inst.yOffset || 0) - a._navMinY * sAy;
        var tris = [];
        a._colliderScene.updateMatrixWorld(true);
        a._colliderScene.traverse(function(node){
          if(tris.length >= SOUP_MAX_TRIS * 9) return;
          if(!node.isMesh || !node.geometry || !node.geometry.attributes.position) return;
          var pos = node.geometry.attributes.position, idx = node.geometry.index;
          var mw = node.matrixWorld;
          var va = new THREE.Vector3(), vb = new THREE.Vector3(), vc = new THREE.Vector3();
          var count = idx ? idx.count : pos.count;
          for(var t = 0; t + 2 < count && tris.length < SOUP_MAX_TRIS * 9; t += 3){
            var ia = idx ? idx.getX(t) : t, ib = idx ? idx.getX(t + 1) : t + 1, ic = idx ? idx.getX(t + 2) : t + 2;
            va.fromBufferAttribute(pos, ia).applyMatrix4(mw);
            vb.fromBufferAttribute(pos, ib).applyMatrix4(mw);
            vc.fromBufferAttribute(pos, ic).applyMatrix4(mw);
            //asset-local → world: scale, yaw about Y, translate to the instance.
            var axw = inst.x + (va.x * sAx * cy + va.z * sAz * sy), ayw = baseY + va.y * sAy, azw = inst.z + (-va.x * sAx * sy + va.z * sAz * cy);
            var bxw = inst.x + (vb.x * sAx * cy + vb.z * sAz * sy), byw = baseY + vb.y * sAy, bzw = inst.z + (-vb.x * sAx * sy + vb.z * sAz * cy);
            var cxw = inst.x + (vc.x * sAx * cy + vc.z * sAz * sy), cyw = baseY + vc.y * sAy, czw = inst.z + (-vc.x * sAx * sy + vc.z * sAz * cy);
            var ux = bxw - axw, uy = byw - ayw, uz = bzw - azw;
            var vx = cxw - axw, vyy = cyw - ayw, vz = czw - azw;
            var nx = uy * vz - uz * vyy, ny = uz * vx - ux * vz, nz = ux * vyy - uy * vx;
            var nl = Math.sqrt(nx * nx + ny * ny + nz * nz);
            if(!(nl > 0) || Math.abs(ny) / nl < SOUP_UP_COS) continue;   //keep walkable pitches
            tris.push(axw, ayw, azw, bxw, byw, bzw, cxw, cyw, czw);
          }
        });
        if(tris.length >= 9) out.push({ id: inst.id, tris: new Float32Array(tris),
                                        tag: cfg.surfaceType || 'default' });
      }
    }
    return out;
  }

  //Every solved route in the shape PathNav consumes. This is the editor's half of the
  //editor/build split: here the solves come from the live cache, and in a shipped world
  //NavmeshRuntime builds the same array from the packed solves in objects.json — so both
  //ends put the SAME geometry into the navmesh instead of the build putting none.
  function _navRoutes(){
    if(!B._allRouteDefs || !B._ensureRouteSolve) return [];
    var out = [], defs = B._allRouteDefs();
    for(var r = 0; r < defs.length; r++){
      var def = defs[r].def;
      var e = B._ensureRouteSolve(def);
      if(!e || !e.solve) continue;
      //How far this road's surface is DRAWN above its bed. The bake writes walk heights, so
      //without it a baked world puts the avatar under its own roads — the same identity the
      //runtime honours, read from the same function the mesh lays its vertices with.
      var RMBn = ALand.runtime && ALand.runtime.RouteMeshBuilder;
      var mat = (def.params && def.params.materialId && B._routeSurfaceMaterial)
              ? B._routeSurfaceMaterial(def.params.materialId) : null;
      out.push({ pathId: def.pathId, solve: e.solve, params: def.params || {},
                 liftM: (RMBn && RMBn.surfaceLiftFor)
                          ? RMBn.surfaceLiftFor(mat, RMBn.worstReliefFor(B.director)) : 0,
                 //...and the end dive, so the footing runs out under the grass exactly where
                 //the ribbon does instead of standing half a metre over a buried road.
                 diveM: (RMBn && RMBn.endDiveFor) ? RMBn.endDiveFor(def.params || {}) : 0 });
    }
    return out;
  }

  //Elevated ribbons from the solved routes — the stretches that need a real multi-level
  //surface patch because they do NOT coincide with the ground. PathNav owns the rule; this
  //just hands it the live solves and a ground sampler to measure against.
  function _gatherNavDecks(){
    var PN = ALand.runtime.terrain && ALand.runtime.terrain.PathNav;
    var d = B.director;
    if(!PN) return [];
    //Give PathNav a real ground sampler so it can catch stretches that stand OFF the
    //terrain — not just bridge decks, but any roadbed the carve has not (or cannot) put
    //the ground under. Without one it emits bridges only, which is what this used to do.
    return PN.surfaceChords(_navRoutes(), {
      terrainAt: (d && d.getHeightAt) ? function(x, z){ return d.getHeightAt(x, z); } : null
    });
  }

  //The roadbed grids { cover, y, state } the bake reads slope and flags from. PathNav owns
  //the rasterization (see there for why y is the roadbed profile and not the heightfield).
  function _rasterizeNavPathGrids(nq, size){
    var PN = ALand.runtime.terrain && ALand.runtime.terrain.PathNav;
    if(!PN) return null;
    return PN.rasterizeGrids(_navRoutes(), { n: nq, worldX: size[0], worldZ: size[1],
                                            junctions: B._routeJunctions ? B._routeJunctions() : null });
  }

  //Fingerprint of every navmesh-RELEVANT input: all layer op logs + visibility (navmesh
  //layers INCLUDED — paint and markers stale the bake), material surfaceType/movement,
  //world size, and the water solve stamp (zones ride its depth field).
  function _navmeshFingerprint(){
    var parts = [], stack = B.layers && B.layers._stack;
    if(stack) for(var i = 0; i < stack.layers.length; i++){
      var l = stack.layers[i];
      parts.push(l.id + ':' + ((l.opLog && l.opLog.ops) ? l.opLog.ops.length : 0) + ':' + (l.visible ? 1 : 0));
    }
    var mats = (B.director && B.director.mapJson && B.director.mapJson.materials) || [];
    for(var m = 0; m < mats.length; m++){
      var mt = mats[m] || {};
      parts.push(mt.name + '|' + (mt.surfaceType || '') + '|' + JSON.stringify(mt.movement || null));
    }
    var size = B.getWorldSize && B.getWorldSize();
    if(size) parts.push('w' + size[0] + 'x' + size[1]);
    var S = B._waterSolve;
    parts.push('water:' + (S && S.stats ? (S.stats.wetCells || 0) + ',' + (S.bodies ? S.bodies.length : 0) : 'none'));
    //Routes by their SOLVED ROADBED, not by their layer's op count. The roadbed is a
    //function of the ground under it, so sculpting terrain beneath a road moves where the
    //road walks while the paths layer's op log — and _routeSig, which only sees points and
    //params — stay byte-identical. The bake went stale and nothing said so, and the heatmap
    //kept drawing the old roadbed until someone re-baked by hand.
    //
    //Digest the profile itself rather than the def: it is the one thing that changes in
    //every case that matters (edited route, retargeted params, re-sculpted ground). Strided
    //so a 4 km route costs a few dozen adds, and the solve is cached, so a fingerprint check
    //that finds nothing stale does no solving at all.
    if(B._allRouteDefs && B._ensureRouteSolve){
      var rdefs = B._allRouteDefs();
      for(var q = 0; q < rdefs.length; q++){
        var re = B._ensureRouteSolve(rdefs[q].def);
        if(!re || !re.solve){ parts.push('route:none'); continue; }
        var rsv = re.solve, acc = 0, stride = Math.max(1, rsv.n >> 5);
        for(var t = 0; t < rsv.n; t += stride) acc += Math.round(rsv.y[t] * 100);
        parts.push('route:' + rdefs[q].def.pathId + ':' + rsv.n + ':' + acc +
                   ':' + _spansSig(rsv));
      }
    }
    return parts.join(';');
  }
  B._navmeshBakeStale = function(){
    return !!(B._navmeshBake && B._navmeshBake.fingerprint !== _navmeshFingerprint());
  };

  //Auto re-bake: painting should not require pressing Re-bake to see the heatmap catch
  //up. Debounced so a flurry of strokes files ONE bake; only once a first bake exists
  //(baking at all stays an explicit choice) and only while working in navmesh mode.
  //If strokes landed DURING a bake, the chain re-checks staleness and goes again.
  var _navRebakeTimer = null;
  function _scheduleNavAutoRebake(){
    if(!B._navmeshBake || !B.ui || B.ui.mode !== 'navmesh') return;
    if(_navRebakeTimer) clearTimeout(_navRebakeTimer);
    _navRebakeTimer = setTimeout(function(){
      _navRebakeTimer = null;
      if(!B._navmeshBakeStale || !B._navmeshBakeStale()) return;
      B.generateNavmeshBake({}).then(function(){
        if(B._navmeshBakeStale && B._navmeshBakeStale()) _scheduleNavAutoRebake();
      });
    }, 1200);
  }
  B._scheduleNavAutoRebake = _scheduleNavAutoRebake;

  //Run the navmesh bake against the LIVE world. params: { resolution } (default the
  //native bake res capped at 1024 — worker transfer stays ~50 MB). Returns Promise<
  //result|null>; parks the result on B._navmeshBake for Bake & Export + overlays.
  B.generateNavmeshBake = function(params, onProgress){
    if(B._navmeshBakePromise) return B._navmeshBakePromise;
    var d = B.director;
    if(!d || !B._heightReady || !B._heightReady()) return Promise.resolve(null);
    var size = B.getWorldSize(); if(!size) return Promise.resolve(null);
    var bakeFp = _navmeshFingerprint();
    params = params || {};
    var n = (params.resolution | 0) || Math.min(1024, B.nativeBakeResolution());
    var vr = ALand.core.heightEncoding(d.mapJson);
    var Bake = ALand.runtime.terrain && ALand.runtime.terrain.NavmeshBake;
    if(!Bake){ console.warn('[a-faraway-land editor] NavmeshBake not loaded'); return Promise.resolve(null); }

    var simProgress = onProgress ? function(frac, phase){ onProgress(0.2 + 0.8 * frac, phase); } : null;
    var p = B.sampleHeightGridUniform(n, onProgress ? function(frac){ onProgress(frac * 0.15, 'sampling'); } : null)
      .then(function(grid){
        if(!grid){ console.warn('[a-faraway-land editor] navmesh bake: no height sampled (terrain not streamed?)'); return null; }
        if(onProgress) onProgress(0.16, 'gathering');
        //Thread-bound inputs, sampled main-side.
        var mvGrid = Bake.sampleMovementGrid(function(wx, wz){ return d.getMovementAt(wx, wz); }, 256, size[0], size[1]);
        var paint = _foldNavmeshPaint(n, size);
        var pathGrids = _rasterizeNavPathGrids(n, size);
        var objects = _gatherNavmeshBoxes();
        var soups = _gatherSurfaceSoups();
        var decks = _gatherNavDecks();
        var spawns = _gatherNavSpawns();
        //Water: the parked solve's own fields (the tiles are its export — one producer).
        var S = B._waterSolve, water = null;
        if(S && S.depth) water = { w: S.w, h: S.h, level: S.level, depth: S.depth };
        return _runBake(grid, mvGrid, paint, water, pathGrids, objects, soups, decks, spawns);
      })
      .then(function(res){
        if(res){
          B._navmeshBake = { result: res, bakedAt: Date.now(), fingerprint: bakeFp };
          //The live field IS the freshest navmesh — the runtime queries (and the debug
          //capsule riding them) adopt it immediately, no export round-trip needed.
          var nr = d.getNavmesh && d.getNavmesh();
          if(nr && nr.setLiveField) nr.setLiveField(res);
          if(B._updateNavOverlays) B._updateNavOverlays();
          if(B.onChange) B.onChange();
        }
        return res;
      });
    p = p.then(function(r){ B._navmeshBakePromise = null; return r; },
               function(e){ B._navmeshBakePromise = null; throw e; });
    B._navmeshBakePromise = p;
    return p;

    function _runBake(grid, mvGrid, paint, water, pathGrids, objects, soups, decks, spawns){
      var msg = { cmd: 'bake', grid: grid, w: n, h: n, worldX: size[0], worldZ: size[1],
                  verticalRange: vr, movementGrid: mvGrid, paint: paint, water: water,
                  pathGrids: pathGrids, objects: objects, surfaceSoups: soups, decks: decks,
                  spawns: spawns, params: params };
      if(typeof Worker === 'undefined') return _runInline(msg);
      return new Promise(function(resolve){
        var worker;
        try { worker = new Worker('/editor/src/navmesh-worker.js'); }
        catch(err){ console.warn('[a-faraway-land editor] navmesh worker spawn failed, running inline:', err); resolve(_runInline(msg)); return; }
        worker.onmessage = function(ev){
          var m = ev.data || {};
          if(m.type === 'progress'){ if(simProgress) simProgress(m.frac, m.phase); return; }
          if(m.type === 'error'){ console.error('[a-faraway-land editor] navmesh bake failed:', m.message); worker.terminate(); resolve(null); return; }
          if(m.type === 'done'){ worker.terminate(); resolve(m.result || null); }
        };
        worker.onerror = function(err){ console.error('[a-faraway-land editor] navmesh worker error:', err.message); worker.terminate(); resolve(null); };
        var transfers = [msg.grid.buffer,
          mvGrid.muS.buffer, mvGrid.muK.buffer, mvGrid.sink.buffer, mvGrid.maxSink.buffer,
          mvGrid.drag.buffer, mvGrid.suction.buffer, mvGrid.rest.buffer, mvGrid.squish.buffer,
          mvGrid.rebound.buffer, mvGrid.wet.buffer, mvGrid.soil.buffer, mvGrid.tag.buffer];
        if(paint){ transfers.push(paint.walk.buffer, paint.block.buffer, paint.sinkM.buffer); }
        if(pathGrids){ transfers.push(pathGrids.cover.buffer, pathGrids.y.buffer, pathGrids.state.buffer); }
        for(var si = 0; si < soups.length; si++) transfers.push(soups[si].tris.buffer);
        //Water fields are NOT transferred — the live solve keeps them (structured clone copies).
        worker.postMessage(msg, transfers);
      });
    }
    function _runInline(msg){
      msg.onProgress = simProgress;
      try { return Promise.resolve(Bake.run(msg)); }
      catch(e){ console.error('[a-faraway-land editor] navmesh bake failed:', e); return Promise.resolve(null); }
    }
  };

  //Bake-time refresh (the water/acoustics pattern): the traction field is a function of
  //terrain + materials + water + paint, so ⌘B re-derives it whenever the project has any
  //navmesh authoring, any material movement override, or a previous bake to keep fresh.
  //Bare worlds skip it (resolves false) — the runtime derives live instead.
  window.ALandEditor.refreshNavmeshForBake = function(){
    var wants = !!B._navmeshBake;
    var stack = B.layers && B.layers._stack;
    if(!wants && stack) for(var i = 0; i < stack.layers.length; i++){
      var l = stack.layers[i];
      if(l.kind === 'navmesh' && l.opLog && l.opLog.ops && l.opLog.ops.length){ wants = true; break; }
    }
    if(!wants){
      var mats = (B.director && B.director.mapJson && B.director.mapJson.materials) || [];
      for(var m = 0; m < mats.length; m++) if(mats[m] && mats[m].movement){ wants = true; break; }
    }
    if(!wants) return Promise.resolve(false);
    //A bake whose fingerprint still matches the world is reused — nothing it reads has moved.
    if(B._navmeshBake && B._navmeshBake.result && !B._navmeshBakeStale()){
      console.info('[a-faraway-land editor] bake: navmesh REUSED — the last bake still matches this world');
      return Promise.resolve('reused');
    }
    return B.generateNavmeshBake().then(function(r){ return !!r; }, function(e){
      console.error('[a-faraway-land editor] navmesh bake at export failed:', e);
      return false;
    });
  };

  //--- navmesh overlays (traction heatmap + slide arrows) ----------------------
  //Editor-only debug view of the parked bake: a decimated quad sheet draped 0.15 m over
  //the terrain, vertex-colored green→amber→red by traction (blue tints wade/swim, near-
  //black = blocked, violet = deepsink), plus slide arrows (line segments with chevron
  //heads) where the field slides. Rebuilt on bake; toggled from the navmesh panel.
  var _navHeatMesh = null, _navArrowLines = null, _navSurfMesh = null, _navEdgeLines = null;
  B.ui.navHeatmap = !!B.ui.navHeatmap;
  B.ui.navArrows = !!B.ui.navArrows;
  B.ui.navSurfaces = !!B.ui.navSurfaces;
  B.setNavOverlay = function(which, on){
    if(which === 'heatmap') B.ui.navHeatmap = !!on;
    if(which === 'arrows') B.ui.navArrows = !!on;
    if(which === 'surfaces') B.ui.navSurfaces = !!on;
    B._updateNavOverlays();
  };
  //Drape helper: a linearly-interpolated sheet dips under convex terrain between its
  //vertices, and material vertex displacement rises above getHeightAt entirely — both
  //poked dashes through the first heatmap. Each vertex rides the HIGHEST ground in its
  //cell neighbourhood instead of the point sample.
  //Height for one vertex of a draped overlay sheet.
  //
  //THE GHOST-OUTLINE BUG THIS FIXES: a draped sheet is a COARSE proxy (192² across the whole
  //world — 43 m cells on an 8192 m world) for a surface with metre-scale detail. Place each
  //vertex at its own ground height and the sheet's triangles cut straight through every ridge
  //between vertices, so you see a thin scribble of overlay wherever it surfaces — an outline
  //traced over the terrain that looks like a low-res heightmap ghost. Two defences:
  //
  //  · MAX over a neighbourhood, not the point height, so the sheet is an upper ENVELOPE.
  //    The radius is a full `span` (not span/2) so adjacent vertices' samples OVERLAP — both
  //    ends of an edge see the peak between them, so the chord clears it too. Sampling only
  //    its own cell lets a peak be caught by one endpoint and missed by the other, and the
  //    interpolated edge still dives under the ridge.
  //  · A margin proportional to the cell's RELIEF, because the sheet interpolates linearly
  //    while the ground curves. Flat ground gets ~0 and keeps hugging the surface; broken
  //    ground gets enough clearance to stay above it. Capped so a cliff doesn't launch the
  //    overlay into the sky.
  function _drapeY(d, wx, wz, span){
    var s = span;
    var hi = -Infinity, lo = Infinity;
    for(var j = -1; j <= 1; j++){
      for(var i = -1; i <= 1; i++){
        var h = d.getHeightAt(wx + i * s, wz + j * s);
        if(h > hi) hi = h;
        if(h < lo) lo = h;
      }
    }
    if(hi === -Infinity) return 0;
    var relief = hi - lo;
    return hi + (relief < 12 ? relief * 0.5 : 6);
  }

  B._updateNavOverlays = function(){
    var d = B.director;
    if(!d || !d.parentObject3D || typeof THREE === 'undefined') return;
    if(_navHeatMesh){ d.parentObject3D.remove(_navHeatMesh); _navHeatMesh.geometry.dispose();
      if(_navHeatMesh.material.map) _navHeatMesh.material.map.dispose();
      _navHeatMesh.material.dispose(); _navHeatMesh = null; }
    if(_navArrowLines){ d.parentObject3D.remove(_navArrowLines); _navArrowLines.geometry.dispose(); _navArrowLines.material.dispose(); _navArrowLines = null; }
    if(_navSurfMesh){ d.parentObject3D.remove(_navSurfMesh); _navSurfMesh.geometry.dispose(); _navSurfMesh.material.dispose(); _navSurfMesh = null; }
    if(_navEdgeLines){ d.parentObject3D.remove(_navEdgeLines); _navEdgeLines.geometry.dispose(); _navEdgeLines.material.dispose(); _navEdgeLines = null; }
    var R = B._navmeshBake && B._navmeshBake.result;
    if(!R) return;
    var ZONE = ALand.runtime.terrain.NavmeshBake.ZONE;
    var n = R.n, lift = 0.5;
    var step = Math.max(1, Math.ceil(n / 512));
    var g = Math.floor(n / step);
    var sx = R.worldX / n, sz = R.worldZ / n;

    if(B.ui.navHeatmap){
      var FLG = ALand.runtime.terrain.NavmeshBake.FLAG;
      //FIELD COLORS RIDE A TEXTURE AT FULL BAKE RESOLUTION, not the mesh vertices.
      //With vertex colors the field was resampled at the sheet's ~8 m vertex grid — a
      //4 m red cliff band could fall BETWEEN vertices and the face interpolated green
      //flat-top to green flat-bottom (the "the cliff is the only walkable thing"
      //illusion). The geometry only has to follow the terrain's SHAPE; the texel grid
      //carries every field cell.
      var hcv = document.createElement('canvas');
      hcv.width = n; hcv.height = n;
      var hctx = hcv.getContext('2d');
      var himg = hctx.createImageData(n, n), hpx = himg.data;
      for(var i = 0; i < n * n; i++){
        var t = R.traction[i], z = R.zone[i], r, gg, b;
        if(z === ZONE.BLOCKED){ r = 0.05; gg = 0.05; b = 0.05; }
        else if(z === ZONE.SWIM){ r = 0.1; gg = 0.25; b = 0.9; }
        else if(z === ZONE.WADE){ r = 0.2; gg = 0.55; b = 0.85; }
        else if(z === ZONE.DEEPSINK){ r = 0.55; gg = 0.15; b = 0.6; }
        else { r = 1 - t; gg = 0.2 + 0.7 * t; b = 0.08; }   //green→amber→red by traction
        hpx[i * 4] = (r * 255) | 0; hpx[i * 4 + 1] = (gg * 255) | 0;
        hpx[i * 4 + 2] = (b * 255) | 0; hpx[i * 4 + 3] = 255;
      }
      hctx.putImageData(himg, 0, 0);
      var htex = new THREE.CanvasTexture(hcv);
      htex.flipY = false;                        //canvas row = field z row, v = wz/world
      var cellSpan = Math.max(step * sx, step * sz);
      var pos = new Float32Array(g * g * 3), huv = new Float32Array(g * g * 2);
      var k = 0;
      for(var gy = 0; gy < g; gy++){
        for(var gx = 0; gx < g; gx++){
          var fi = (gy * step) * n + (gx * step);
          var wx = (gx * step + 0.5) * sx, wz = (gy * step + 0.5) * sz;
          //Route strips render as their own meshes ABOVE getHeightAt — without the
          //extra lift the sheet hides under the road and "the heatmap skips the path".
          var pLift = (R.flags[fi] & FLG.PATH) ? 0.6 : 0;
          pos[k * 3] = wx; pos[k * 3 + 1] = _drapeY(d, wx, wz, cellSpan) + lift + pLift; pos[k * 3 + 2] = wz;
          huv[k * 2] = wx / R.worldX; huv[k * 2 + 1] = wz / R.worldZ;
          k++;
        }
      }
      var idx = [];
      for(gy = 0; gy < g - 1; gy++){
        for(gx = 0; gx < g - 1; gx++){
          var a = gy * g + gx;
          idx.push(a, a + g, a + 1, a + 1, a + g, a + g + 1);
        }
      }
      var geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      geo.setAttribute('uv', new THREE.BufferAttribute(huv, 2));
      geo.setIndex(idx);
      var mat = new THREE.MeshBasicMaterial({ map: htex, transparent: true, opacity: 0.55,
                                              depthWrite: false, side: THREE.DoubleSide });
      _navHeatMesh = new THREE.Mesh(geo, mat);
      _navHeatMesh.renderOrder = 900;
      _navHeatMesh.frustumCulled = false;
      d.parentObject3D.add(_navHeatMesh);
    }

    if(B.ui.navArrows){
      //One arrow per decimated cell with a real slide, pointing downhill, length 1–4 m
      //by magnitude, red-shifting as it grows. TRIANGLE meshes, not lines — GL ignores
      //line width, so the round-1 lines read hairline at any distance. Shaft quad +
      //head triangle per arrow; denser than round 1 (n/256 vs n/160).
      var astep = Math.max(step, Math.ceil(n / 256));
      var apos = [], acols = [];
      var pushV = function(x, y, z, cr, cg, cb){ apos.push(x, y, z); acols.push(cr, cg, cb); };
      for(var az = 0; az < n; az += astep){
        for(var ax = 0; ax < n; ax += astep){
          var ai = az * n + ax;
          var mag = R.slideMag[ai];
          if(mag < 0.05) continue;
          var dx = R.slideX[ai] / mag, dz = R.slideZ[ai] / mag;
          var wx2 = (ax + 0.5) * sx, wz2 = (az + 0.5) * sz;
          var len = 1 + 3 * mag;
          var px = -dz, pz = dx;                       //lateral unit
          var wS = Math.max(0.12, 0.06 * len);         //shaft half-width
          var wH = Math.max(0.3, 0.16 * len);          //head half-width
          var nkX = wx2 + dx * len * 0.62, nkZ = wz2 + dz * len * 0.62;   //shaft→head neck
          var tipX = wx2 + dx * len, tipZ = wz2 + dz * len;
          var y0 = d.getHeightAt(wx2, wz2) + lift + 0.1;
          var y1 = d.getHeightAt(nkX, nkZ) + lift + 0.1;
          var y2 = d.getHeightAt(tipX, tipZ) + lift + 0.1;
          var cr = 0.4 + 0.6 * mag, cg = 0.9 - 0.7 * mag, cb = 0.1;
          //shaft quad (two tris)
          pushV(wx2 + px * wS, y0, wz2 + pz * wS, cr, cg, cb);
          pushV(wx2 - px * wS, y0, wz2 - pz * wS, cr, cg, cb);
          pushV(nkX + px * wS, y1, nkZ + pz * wS, cr, cg, cb);
          pushV(nkX + px * wS, y1, nkZ + pz * wS, cr, cg, cb);
          pushV(wx2 - px * wS, y0, wz2 - pz * wS, cr, cg, cb);
          pushV(nkX - px * wS, y1, nkZ - pz * wS, cr, cg, cb);
          //head triangle
          pushV(nkX + px * wH, y1, nkZ + pz * wH, cr, cg, cb);
          pushV(nkX - px * wH, y1, nkZ - pz * wH, cr, cg, cb);
          pushV(tipX, y2, tipZ, cr, cg, cb);
        }
      }
      if(apos.length){
        var ageo = new THREE.BufferGeometry();
        ageo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(apos), 3));
        ageo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(acols), 3));
        var amat = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.9,
                                                 depthTest: false, side: THREE.DoubleSide });
        _navArrowLines = new THREE.Mesh(ageo, amat);
        _navArrowLines.renderOrder = 1000;
        _navArrowLines.frustumCulled = false;
        d.parentObject3D.add(_navArrowLines);
      }
    }

    if(B.ui.navSurfaces && R.surfaces && R.surfaces.length){
      //Walkable patches as translucent sheets (cyan tops, amber decks) + their EDGE
      //runs as lines: green = climbable drop, red = a real fall.
      var spos = [], sidx = [], scol = [];
      var epos = [], ecol = [];
      for(var so = 0; so < R.surfaces.length; so++){
        var sp = R.surfaces[so];
        var cw = sp.w, ch = sp.h;
        var csx = sp.spanX / (cw - 1), csz = sp.spanZ / (ch - 1);
        var tint = sp.kind === 'bridgeDeck' ? [0.95, 0.7, 0.2] : (sp.kind === 'colliderPatch' ? [0.3, 0.85, 0.95] : [0.35, 0.7, 0.95]);
        var vmap = new Int32Array(cw * ch);
        for(var vi = 0; vi < vmap.length; vi++) vmap[vi] = -1;
        for(var vz = 0; vz < ch; vz++){
          for(var vx = 0; vx < cw; vx++){
            var vy = sp.y[vz * cw + vx];
            if(vy !== vy) continue;
            vmap[vz * cw + vx] = spos.length / 3;
            spos.push(sp.originX + vx * csx, vy + 0.06, sp.originZ + vz * csz);
            scol.push(tint[0], tint[1], tint[2]);
          }
        }
        for(var qz = 0; qz < ch - 1; qz++){
          for(var qx = 0; qx < cw - 1; qx++){
            var a0 = vmap[qz * cw + qx], a1 = vmap[qz * cw + qx + 1];
            var a2 = vmap[(qz + 1) * cw + qx], a3 = vmap[(qz + 1) * cw + qx + 1];
            if(a0 < 0 || a1 < 0 || a2 < 0 || a3 < 0) continue;
            sidx.push(a0, a2, a1, a1, a2, a3);
          }
        }
        var eds = sp.edges || [];
        for(var ee = 0; ee < eds.length; ee++){
          var ed = eds[ee];
          var yE = ed.landingY + ed.dropM + 0.1;   //the lip the run annotates
          epos.push(ed.x0, yE, ed.z0, ed.x1, yE, ed.z1);
          var ec = ed.climbable ? [0.2, 0.9, 0.35] : [0.95, 0.25, 0.2];
          ecol.push(ec[0], ec[1], ec[2], ec[0], ec[1], ec[2]);
        }
      }
      if(sidx.length){
        var sgeo = new THREE.BufferGeometry();
        sgeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(spos), 3));
        sgeo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(scol), 3));
        sgeo.setIndex(sidx);
        var smat = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.45,
                                                 depthWrite: false, side: THREE.DoubleSide });
        _navSurfMesh = new THREE.Mesh(sgeo, smat);
        _navSurfMesh.renderOrder = 920;
        _navSurfMesh.frustumCulled = false;
        d.parentObject3D.add(_navSurfMesh);
      }
      if(epos.length){
        var egeo = new THREE.BufferGeometry();
        egeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(epos), 3));
        egeo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(ecol), 3));
        var emat = new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.95, depthTest: false });
        _navEdgeLines = new THREE.LineSegments(egeo, emat);
        _navEdgeLines.renderOrder = 1001;
        _navEdgeLines.frustumCulled = false;
        d.parentObject3D.add(_navEdgeLines);
      }
    }
  };

  //--- navmesh paint preview (live, pre-bake) ----------------------------------
  //What you painted, visible the moment you paint it — no bake needed. A canvas draped
  //over the terrain: green = walkPaint rescue, red = blockPaint, violet = sinkPaint
  //(block drawn on top — it wins at bake too). Shown whenever the editor is in navmesh
  //mode; mid-drag dabs stamp the canvas directly (B._navPaintDab) and the committed
  //fold rebuilds it authoritatively on release/undo. Spawn markers show as orange pins.
  //Layer eye toggles are honoured (the fold walks visible navmesh layers only).
  var _navPaintMesh = null, _navPaintTex = null, _navPaintCanvas = null, _navPaintPins = null;
  var NAVPAINT_N = 512;
  B._navPaintDab = function(baseId, worldX, worldZ, radiusM, erase){
    if(!_navPaintCanvas || !B.ui || B.ui.mode !== 'navmesh') return;
    var size = B.getWorldSize(); if(!size) return;
    var c2 = _navPaintCanvas.getContext('2d');
    var px = worldX / size[0] * NAVPAINT_N, pz = worldZ / size[1] * NAVPAINT_N;
    var pr = Math.max(1, radiusM / size[0] * NAVPAINT_N);
    c2.save();
    //Mid-drag erase clears every family under the brush; the commit rebuild corrects
    //it to family-scoped a half-second later. Fine for live feedback.
    if(erase) c2.globalCompositeOperation = 'destination-out';
    c2.fillStyle = erase ? 'rgba(0,0,0,1)'
                 : baseId === 'walkPaint' ? 'rgba(60,220,110,0.59)'
                 : baseId === 'blockPaint' ? 'rgba(230,50,40,0.63)'
                 : 'rgba(170,80,230,0.55)';
    c2.beginPath(); c2.arc(px, pz, pr, 0, Math.PI * 2); c2.fill();
    c2.restore();
    if(_navPaintTex) _navPaintTex.needsUpdate = true;
  };
  B._updateNavPaintOverlay = function(){
    var d = B.director;
    if(!d || !d.parentObject3D || typeof THREE === 'undefined') return;
    var show = !!(B.ui && B.ui.mode === 'navmesh');
    if(_navPaintPins){
      d.parentObject3D.remove(_navPaintPins);
      _navPaintPins.traverse(function(o){ if(o.geometry) o.geometry.dispose(); if(o.material) o.material.dispose(); });
      _navPaintPins = null;
    }
    if(!show){
      if(_navPaintMesh) _navPaintMesh.visible = false;
      return;
    }
    var size = B.getWorldSize(); if(!size) return;
    //Entering navmesh mode re-drapes the sheet (heights may have changed since last
    //time); while it stays visible, stroke commits only re-texture it.
    if(_navPaintMesh && !_navPaintMesh.visible){
      d.parentObject3D.remove(_navPaintMesh);
      _navPaintMesh.geometry.dispose(); _navPaintMesh.material.dispose();
      _navPaintMesh = null;
    }
    if(!_navPaintCanvas){
      _navPaintCanvas = document.createElement('canvas');
      _navPaintCanvas.width = NAVPAINT_N; _navPaintCanvas.height = NAVPAINT_N;
    }
    var c2 = _navPaintCanvas.getContext('2d');
    c2.clearRect(0, 0, NAVPAINT_N, NAVPAINT_N);
    var fold = _foldNavmeshPaint(NAVPAINT_N, size);
    if(fold){
      var img = c2.createImageData(NAVPAINT_N, NAVPAINT_N);
      var px = img.data;
      for(var i = 0; i < NAVPAINT_N * NAVPAINT_N; i++){
        var r = 0, gg = 0, bl = 0, a = 0;
        if(fold.sinkM[i] > 0){ r = 170; gg = 80; bl = 230; a = 140; }
        if(fold.walk[i] > 0){ r = 60; gg = 220; bl = 110; a = 150; }
        if(fold.block[i] > 0){ r = 230; gg = 50; bl = 40; a = 160; }   //block wins — as at bake
        px[i * 4] = r; px[i * 4 + 1] = gg; px[i * 4 + 2] = bl; px[i * 4 + 3] = a;
      }
      c2.putImageData(img, 0, 0);
    }
    //Same flipY story as the bed overlay (see _updateBedPaintOverlay): canvas row 0 is world
    //z 0 and uv.v is wz/size, so the default flipY:true mirrors this sheet about the world's
    //Z centre. Navmesh paint has had this since it was written — the walk/block/sink colours
    //have been drawing on the wrong side of the world, while the bake used the ops directly
    //and was right all along.
    if(!_navPaintTex){
      _navPaintTex = new THREE.CanvasTexture(_navPaintCanvas);
      _navPaintTex.flipY = false;
    }
    _navPaintTex.needsUpdate = true;
    if(!_navPaintMesh){
      var g = 192;
      var cs = size[0] / (g - 1), cz = size[1] / (g - 1), span = Math.max(cs, cz);
      var pos = new Float32Array(g * g * 3), uv = new Float32Array(g * g * 2);
      var k = 0;
      for(var gy = 0; gy < g; gy++){
        for(var gx = 0; gx < g; gx++){
          var wx = gx * cs, wz = gy * cz;
          pos[k * 3] = wx; pos[k * 3 + 1] = _drapeY(d, wx, wz, span) + 0.45; pos[k * 3 + 2] = wz;
          uv[k * 2] = wx / size[0]; uv[k * 2 + 1] = wz / size[1];
          k++;
        }
      }
      var idx = [];
      for(gy = 0; gy < g - 1; gy++){
        for(gx = 0; gx < g - 1; gx++){
          var a0 = gy * g + gx;
          idx.push(a0, a0 + g, a0 + 1, a0 + 1, a0 + g, a0 + g + 1);
        }
      }
      var geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
      geo.setIndex(idx);
      var mat = new THREE.MeshBasicMaterial({ map: _navPaintTex, transparent: true,
                                              depthWrite: false, side: THREE.DoubleSide });
      _navPaintMesh = new THREE.Mesh(geo, mat);
      _navPaintMesh.renderOrder = 890;
      _navPaintMesh.frustumCulled = false;
      d.parentObject3D.add(_navPaintMesh);
    }
    _navPaintMesh.visible = true;
    var spawns = _gatherNavSpawns();
    if(spawns.length){
      _navPaintPins = new THREE.Group();
      for(var s = 0; s < spawns.length; s++){
        var sp = spawns[s];
        var cone = new THREE.Mesh(new THREE.ConeGeometry(0.6, 2.2, 8),
          new THREE.MeshBasicMaterial({ color: 0xffaa33, transparent: true, opacity: 0.9, depthTest: false }));
        cone.position.set(sp.x, d.getHeightAt(sp.x, sp.z) + 1.6, sp.z);
        cone.rotation.x = Math.PI;
        cone.renderOrder = 1002;
        cone.frustumCulled = false;
        _navPaintPins.add(cone);
      }
      d.parentObject3D.add(_navPaintPins);
    }
  };

  //--- geometry cut/paste carrying texture coverage ---------------------------
  //A geometry-mode cut/paste moves the painted splat along with the heights. Copy
  //captures, per visible texture layer intersecting the selection, a compact frozen
  //grid of that layer's ISOLATED coverage (≤COV_SRC_MAX cells/axis) stored as a grid
  //asset — the paste op replays against this snapshot (payload.srcId), so pasting
  //after the cut doesn't sample the already-cleared region. `onlyLayerId` (optional)
  //scopes the capture to one layer (paint-mode copy). Returns [{layerId, srcId}].
  var COV_SRC_MAX = 256;
  B._captureCoverageSources = function(bounds, onlyLayerId){
    var d = B.director, TC = ALand.runtime.layers.TextureCompositor;
    if(!d || !TC || !TC.cloneLayerCoverage) return [];
    var tileMath = ALand.core.tileMath;
    var tileSize = d.heightSource ? d.heightSource.tileSize : 256;
    var maxLod = d.heightSource ? d.heightSource.maxLod : 0;
    var plan = _buildTextureFoldPlan(), out = [];
    var pad = 4;
    var ox = bounds.minX - pad, oz = bounds.minZ - pad;
    var w = (bounds.maxX - bounds.minX) + 2 * pad, h = (bounds.maxZ - bounds.minZ) + 2 * pad;
    var step = Math.max(tileSize / (tileSize - 1), Math.max(w, h) / COV_SRC_MAX);
    var nx = Math.max(2, Math.ceil(w / step) + 1), nz = Math.max(2, Math.ceil(h / step) + 1);
    var hit = {}, hitIds = B._texLayersIntersecting(bounds);
    for(var hi = 0; hi < hitIds.length; hi++) hit[hitIds[hi]] = 1;
    for(var i = 0; i < plan.length; i++){
      var entry = plan[i];
      if(!entry.ops || !entry.ops.length || !hit[entry.layerId]) continue;   //nothing painted here
      if(onlyLayerId != null && entry.layerId !== onlyLayerId) continue;
      var store = TC.cloneLayerCoverage(d, entry, _texReplayCtx());
      var tiles = store.tiles, grid = new Float32Array(nx * nz), any = false;
      for(var gz = 0; gz < nz; gz++){
        var wz = oz + gz * step;
        for(var gx = 0; gx < nx; gx++){
          var wx = ox + gx * step;
          //Best-resolution coverage read (fine→coarse over the layer's coverage tiles).
          var val = 0;
          for(var lod = 0; lod <= maxLod; lod++){
            var tp = tileMath.worldToTile(wx, wz, lod, tileSize);
            var t = tiles[tileMath.tileId(lod, tp.x, tp.y)];
            if(!t) continue;
            var tb = tileMath.tileBounds(tp.x, tp.y, lod, tileSize);
            var u = (wx - tb.minX) / (tb.maxX - tb.minX), v = (wz - tb.minZ) / (tb.maxZ - tb.minZ);
            var pxi = Math.min(t.width - 1, Math.max(0, Math.round(u * (t.width - 1))));
            var pyi = Math.min(t.height - 1, Math.max(0, Math.round(v * (t.height - 1))));
            val = t.data[pyi * t.width + pxi];
            break;
          }
          if(val > 0){ grid[gz * nx + gx] = val; any = true; }
        }
      }
      if(!any) continue;                              //this layer has no coverage here
      var srcId = B._storeGridAsset({ delta: grid, w: nx, h: nz,
        originX: ox - step * 0.5, originZ: oz - step * 0.5, spanX: nx * step, spanZ: nz * step }, 'covsrc');
      out.push({ layerId: entry.layerId, srcId: srcId });
    }
    return out;
  };

  //Visible texture layers whose painted coverage could intersect `bounds` — the set a
  //geometry drag-transform files parametric coverage ops on (no snapshot needed there:
  //a single move/rotate/scale replays correctly against the layer's own log). Bucket
  //fills and prior transforms have unbounded footprints, so those layers always count.
  B._texLayersIntersecting = function(bounds){
    var plan = _buildTextureFoldPlan(), out = [];
    for(var i = 0; i < plan.length; i++){
      var ops = plan[i].ops || [];
      var minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      var any = false, unbounded = false;
      for(var j = 0; j < ops.length && !unbounded; j++){
        var op = ops[j].op, p = op && op.payload; if(!op) continue;
        if(op.toolId === 'bucket' || op.kind === 'transform'){ unbounded = true; break; }
        if(!p) continue;
        var r = p.radius || 0, dabs = p.dabs || [];
        for(var k = 0; k < dabs.length; k++){
          var x = dabs[k].worldX, z = dabs[k].worldZ;
          if(x == null || z == null) continue;
          any = true;
          if(x - r < minX) minX = x - r; if(x + r > maxX) maxX = x + r;
          if(z - r < minZ) minZ = z - r; if(z + r > maxZ) maxZ = z + r;
        }
      }
      if(unbounded ||
         (any && !(maxX < bounds.minX || minX > bounds.maxX || maxZ < bounds.minZ || minZ > bounds.maxZ))){
        out.push(plan[i].layerId);
      }
    }
    return out;
  };

  //--- boot progress -----------------------------------------------------------
  //Start Page's Loading screen (editor-sketch/startpage.jsx) observes this instead
  //of driving its own timers — same 5 real steps every boot already runs, just
  //narrated. Subscribers get the current snapshot immediately on subscribe (so a
  //Loading screen mounted after boot already finished still renders correctly),
  //then again on every step change.
  B._bootState = {
    steps: [
      { key: 'map',        label: 'Reading project (map.json)',         status: 'pending' },
      { key: 'manifest',   label: 'Reading project file (.aland)',      status: 'pending' },
      { key: 'grid',       label: 'Loading grid assets',                status: 'pending' },
      { key: 'layers',     label: 'Loading layers (layers.json)',       status: 'pending' },
      { key: 'manifests',  label: 'Loading objects / sounds / cookies', status: 'pending' },
      { key: 'recompute',  label: 'Recomputing terrain',                status: 'pending' },
    ],
    error: null,
  };
  var _bootListeners = [];
  B.subscribeBoot = function(fn){
    _bootListeners.push(fn);
    fn(B._bootState);
    return function(){ var i = _bootListeners.indexOf(fn); if(i >= 0) _bootListeners.splice(i, 1); };
  };
  function _bootStep(key, status, detail){
    var st = B._bootState.steps.filter(function(s){ return s.key === key; })[0];
    if(st){ st.status = status; if(detail) st.detail = detail; }
    if(status === 'error') B._bootState.error = { step: key, detail: detail || '' };
    _bootListeners.slice().forEach(function(fn){ fn(B._bootState); });
  }

  //--- heightEncoding migration ----------------------------------------------
  //A project authored before the encoding/authoring split carries only
  //bounds.verticalRange, which was doing double duty: the [0,1] decode denominator
  //AND the authoring clamp. That coupling is exactly why raising the ceiling used to
  //re-scale the whole world (a texel at 0.5 went from 110m to 1000m).
  //
  //Seed heightEncoding from verticalRange — deliberately EQUAL, so the decode is
  //bit-identical to what produced every height tile, journal delta, and op payload
  //already on disk. Nothing moves. From here the two fields diverge: the encoding is
  //frozen forever, the authoring range is free.
  function _migrateHeightEncoding(d){
    if(!d || !d.mapJson || !d.mapJson.bounds) return Promise.resolve(false);
    var b = d.mapJson.bounds;
    if(Array.isArray(b.heightEncoding) && b.heightEncoding.length === 2) return Promise.resolve(false);
    if(!Array.isArray(b.verticalRange) || b.verticalRange.length !== 2){
      console.warn('[a-faraway-land editor] map.bounds has neither heightEncoding nor verticalRange; heights decode as [0,1]');
      return Promise.resolve(false);
    }
    b.heightEncoding = b.verticalRange.slice();
    console.info('[a-faraway-land editor] migrated map.bounds.heightEncoding =', b.heightEncoding, '(seeded from verticalRange; no height data changed)');
    //Persist once so the migration is not re-derived every boot. Headless/test loads
    //have no mapUrl and simply keep the in-memory default.
    if(!B._postFile || !B._jsonToBase64 || !d.mapUrl) return Promise.resolve(true);
    return B.writeMapJson(d)
      .then(function(){ return true; })
      ['catch'](function(err){
        console.error('[a-faraway-land editor] failed to persist heightEncoding migration:', err);
        return false;
      });
  }

  //--- base capture + load-then-replay once the director is ready ------------
  //Project save stores the layers + op logs (NOT baked tiles); the height tiles on
  //disk stay pristine. So on load we replay the ops onto the streamed terrain to
  //reconstruct the working state. The BrushEngine snapshots each tile's pristine data
  //on first touch (director._onTilePreEdit) so later recomputes restore-to-base exactly.
  B.onDirectorReady = function(){
    var d = B.director;
    //map.json is already fetched + validated by the time TerrainDirector calls this
    //(see TerrainDirector._onMapLoaded) — nothing left to await for this step.
    _bootStep('map', 'done');
    //Everything below streams and folds concurrently with the manifest→grid→layers chain,
    //so texture folds are held until that chain has settled the layer stack (see
    //_runTextureRecompute). Height folds are not gated: they have no equivalent
    //default-stack hazard, and holding them would leave the terrain flat for longer.
    _texLayersSettled = false;
    _migrateHeightEncoding(d);
    d._texProfile = !!B._debug;   //texture recompute phase breakdown in the console + flame chart
    //Scoped-repair self-check: every repair ALSO runs the full replay it replaced, over every
    //resident tile, and logs how far apart the two came out (the invariant is 0.00 m).
    //Deliberately NOT on B._debug — that is the flag you reach for to READ the fold profile
    //when things are slow, and quietly making every repair do a full replay on top would be
    //the worst possible response to "it's slow". Opt in explicitly:
    //  ALandEditor._verifyRepairOn = true   (then reload or trigger a fold)
    d._verifyRepair = !!B._verifyRepairOn;
    d._compBase = d._compBase || {};
    d._onTilePreEdit = function(id, lod, tile){
      if(d._compBase[id] === undefined && tile && tile.data) d._compBase[id] = tile.data.slice();
    };

    //THE EDITOR STREAMS HEIGHT FROM THE PRISTINE SIDECAR, NEVER FROM THE BAKED PYRAMID.
    //
    //tiles/height and tiles/height-src are two different things and only one of them is an
    //input. tiles/height is the flattened PRODUCT the runtime streams raw; tiles/height-src
    //is the write-once pristine copy save.js takes before a bake overwrites a tile. The
    //editor is not the runtime: every height tile that lands here gets the layer stack's
    //stroke journal re-applied on top of it (TerrainDirector's heightStreamer.onTileLoaded),
    //because the op log — not the tile — is the authoring truth.
    //
    //So the moment a bake writes composited heights into tiles/height, streaming from there
    //means baked + journal: every edited region DOUBLE its intended height, with hard seams
    //against the untouched tiles next door. That is precisely the "terrain broken and
    //exaggerated" report, and it stayed hidden only because Bake & Export had been throwing
    //on its first tile since d939386 — tiles/height never changed, so the double never
    //happened. Fixing the bake exposed this immediately. See [bake_never_ran] notes.
    //
    //composeCoherentHeightTile already follows this rule for the bake's own reads; this is
    //the same rule for the stream-in path and for sampleHeightGridUniform, which both went
    //through _urlForTile. One choke point, so they cannot disagree.
    //
    //⚠ A RECORDED `false` MUST ALSO GO TO height-src, even though nothing is there. It means
    //"there was no tile on disk to preserve" — so the pristine state of that tile is ABSENT,
    //and the honest thing is a URL that 404s, exactly as it did before the bake. Falling
    //back to tiles/height would hand back the bake's output and double it. `null` (never
    //looked at) is the only case that legitimately reads tiles/height, because no bake has
    //touched it and the disk tile IS still pristine.
    if(!d._pristineHeightUrls){
      d._pristineHeightUrls = true;
      var _baseUrlForTile = d._urlForTile;
      d._urlForTile = function(sourceName, lod, x, y){
        if(sourceName === 'height' && B.hasPristineHeight(lod, x, y) !== null){
          return B.projectUrl('tiles/height-src/' + lod + '/' + x + '_' + y + '.png');
        }
        return _baseUrlForTile.call(this, sourceName, lod, x, y);
      };
    }
    //A freshly streamed splat tile is the pristine BAKED disk data, not the current
    //texture stack — so re-author it (debounced full recompute) the moment it lands,
    //the splat analogue of the height journal's stream-in coherence.
    if(d.splatStreamer)  d.splatStreamer.onTileLoaded  = function(tile, id){ _scheduleTextureTiles([id]); };
    if(d.splat2Streamer) d.splat2Streamer.onTileLoaded = function(tile, id){ _scheduleTextureTiles([id]); };
    //The INDEX halves need the same treatment, and had no hook at all: a splatIdx tile
    //that lands after its weights (or that replaces a compositor placeholder) changes
    //which material every slot names, so the patches bound to the old texture must be
    //rebound and the tile re-authored from the live stack.
    var _idxLoaded = function(tile, id){
      if(d.refreshSplatBindings) d.refreshSplatBindings();
      _scheduleTextureTiles([id]);
    };
    if(d.splatIdxStreamer)  d.splatIdxStreamer.onTileLoaded  = _idxLoaded;
    if(d.splatIdx2Streamer) d.splatIdx2Streamer.onTileLoaded = _idxLoaded;
    //Height can stream in AFTER the splat for the same id; the director already applies
    //the edit journal here, so CHAIN (don't clobber) and also re-author that splat tile —
    //its slope/height masks were deferred (or wrong) until this height existed.
    if(d.heightStreamer){
      var _prevHeightLoaded = d.heightStreamer.onTileLoaded;
      d.heightStreamer.onTileLoaded = function(tile, id){
        //FIRST, before the journal goes on: record whether this tile's URL was chosen with the
        //pristine index available. A tile fetched before the .aland loaded may have come from
        //the baked pyramid, and _repristineHeightTiles sweeps exactly those.
        B._stampHeightTileSource(tile, id);
        if(_prevHeightLoaded) _prevHeightLoaded(tile, id);
        //Grid-op stream-in coherence: the director's journal apply (just ran, and captured
        //this tile's pristine base if it mutated) restores stroke edits; bake/smooth deltas
        //live outside the journal, so re-apply every visible one from its asset here.
        var bakes = _visibleBakeEntries();
        for(var bi = 0; bi < bakes.length; bi++){
          ALand.runtime.layers.LayerReplay.applyBakeAssetToTile(d, tile, id, bakes[bi].asset, bakes[bi].opacity);
        }
        //Record WHICH bake set this tile was composed under. At boot that set is often empty
        //(loadGridAssets is still in flight) and the tile stays pristine; the stamp is what
        //lets _recomposeStaleBakeTiles find it again once the real assets arrive, instead of
        //leaving a flat coarse tile for the CDLOD morph to drag its children down into.
        tile._bakeSig = _bakeSig(bakes);
        //A cached layer result is a FUNCTION OF THE TILE SET it replayed over: state-
        //dependent stroke tools (smooth/erode/flatten) read the surface and its
        //neighbours, and for a tile that was NOT resident their journal deltas come from
        //the residency-independent fallback — computed against a DIFFERENT surface than
        //the resident path (measured: 9.93 m vs 6.06 m on mountainpeak's rim smooth).
        //_spatiallyCovered already calls such an entry stale the moment this tile lands —
        //but nothing RAN a recompute until the user poked a layer, so the stale journal
        //kept stream-composing this tile metres away from its fold-committed neighbours:
        //the z=2048 tear. Trigger the recompute — but COALESCED on stream-settle
        //(_scheduleResidencyRecompute): a movement burst lands dozens of stale-making
        //tiles, and one fold per burst is an order of magnitude cheaper than one per tile.
        //
        //Only for arrivals that genuinely need a REPLAY, though (TC.arrivalNeedsReplay): one
        //that every reaching op handles residency-independently — additive strokes, filters
        //whose snapshot lod is pinned, grid ops — was just composed EXACTLY by the stream-in
        //above, so a fold is owed only if the plan has something stream-in can't express
        //(non-add blend / opacity / mask). From afar with big brushes that is nearly every
        //arrival, and it used to cost a fold — often a full replay — per movement burst.
        var TC = ALand.runtime.layers.TerrainCompositor;
        var lc = d._layerCache || {}, foldOwed = null, fplan = null;
        for(var lk in lc){
          if(!lc.hasOwnProperty(lk)) continue;
          var ent = lc[lk];
          if(!TC.entryStaleForTile(ent, tile, d.heightSource.tileSize)) continue;
          if(!fplan) fplan = _buildFoldPlan();
          var lay = null;
          for(var fp = 0; fp < fplan.length; fp++){ if(fplan[fp].layerId === lk){ lay = fplan[fp]; break; } }
          if(!lay) continue;                          //hidden/deleted: pruned at the next fold
          if(TC.arrivalNeedsReplay(d, lay, ent, tile, d.heightSource.tileSize)){ foldOwed = true; break; }
          if(foldOwed === null) foldOwed = !!(B._needsFold && B._needsFold());
          if(foldOwed) break;
        }
        if(foldOwed) _scheduleResidencyRecompute();
        if(_textureDependsOnHeight()) _scheduleTextureTiles([id]);
        _scheduleObjectRedrop();   //new ground under placed objects → re-drop onto it
        _scheduleSoundRedrop();    //…and under placed emitters
        _scheduleLightingRedrop(); //…and under placed lights
        //…and route solves, which sampled getHeightAt BEFORE this tile existed. That
        //sampler returns 0 where nothing is resident, so a route solved during boot can
        //be shaped against a flat void — and nothing else marks it stale, because the
        //solve signature is geometry + params, never the terrain. Scoped to THIS tile's
        //footprint: this hook is per-tile and re-solving every route per tile is a
        //pointermove-rate cost (see _invalidateRouteSolvesIn).
        if(B._invalidateRouteSolvesIn && ALand.core && ALand.core.tileMath && d.heightSource){
          var rtb = ALand.core.tileMath.tileBounds(tile.x, tile.y, tile.lod || 0, d.heightSource.tileSize);
          B._invalidateRouteSolvesIn(rtb.minX, rtb.minZ, rtb.maxX, rtb.maxZ);
        }
      };
    }
    //PBR maps load asynchronously; the first recompute can run before they're ready and
    //bail. Re-fold the moment they land (and immediately if they already are).
    d.onMaterialsReady = function(){ _scheduleTextureRecompute(); };
    if(d._materialsReady) _scheduleTextureRecompute();
    //The project file BEFORE anything reads a setting from it: water settings feed the
    //water solve, insolation settings feed the bake, and both are read synchronously.
    //A missing .aland is normal (legacy/new project); a malformed one is not, and must
    //not present as "a project with default settings" — that would silently discard the
    //real ones on the next save.
    _bootStep('manifest', 'active');
    var manifestReady = B.loadManifest ? B.loadManifest(d.mapJson) : Promise.resolve(null);
    //Keep the coarse height pyramid resident for good (TerrainDirector.pinCoarseHeight) —
    //after the manifest, so the tiles are fetched from the pristine source when there is one.
    manifestReady.then(function(){ if(B.applyStartCamera) B.applyStartCamera(); },
                       function(){ if(B.applyStartCamera) B.applyStartCamera(); });
    manifestReady.then(function(){ if(B.applyBakeSettings) B.applyBakeSettings(); }, function(){});
    manifestReady.then(function(){ if(d.pinCoarseHeight) d.pinCoarseHeight(); },
                       function(){ if(d.pinCoarseHeight) d.pinCoarseHeight(); });
    manifestReady
      .then(function(){ _bootStep('manifest', 'done'); })
      ['catch'](function(err){
        _bootStep('manifest', 'error', String(err && err.message || err));
        console.error('[a-faraway-land editor] could not read ' + (B.manifestName ? B.manifestName() : '.aland') + ':', err);
      })
      //The pristine index has only just become readable, and height tiles have been streaming
      //since map.json parsed — any that landed in that window came from the BAKED pyramid and
      //will double once the journal goes on. Re-source them BEFORE grid assets and layers.json
      //compose against them. No-op on a project that has never been baked.
      .then(function(){ return _repristineHeightTiles(); })
      ['catch'](function(err){
        console.error('[a-faraway-land editor] could not re-source height tiles from tiles/height-src ' +
                      '— edited regions may render at double height until reload:', err);
      })
      //Grid assets NEXT: bake/transform ops resolve their frozen delta grids by id at
      //replay time, so the bytes must be in B._bakeAssets before layers.load replays.
      .then(function(){
        _bootStep('grid', 'active');
        return B.loadGridAssets ? B.loadGridAssets() : Promise.resolve(0);
      })
      //Saved masks right after their grid assets and before the stack: a layer's maskRef
      //must resolve on the very first fold.
      .then(function(){ return B.loadMasks ? B.loadMasks() : 0; })
      .then(function(){
        _bootStep('grid', 'done');
        //Tiles have been streaming throughout the fetch above and were composed against an
        //EMPTY bake set. Bring them up now rather than waiting for the boot fold — the
        //coarse ones are already parents in the morph chain.
        _recomposeStaleBakeTiles();
        _bootStep('layers', 'active');
        return fetch(B.projectUrl('layers.json'));
      })
      .then(function(r){
        //404 means this project has never been saved — a normal, silent case. Any other
        //failure is real, and used to be swallowed into the same branch: a broken mount
        //or a 500 presented as an EMPTY PROJECT, which is the worst possible way to
        //report it (you'd repaint the world and save over the layers you still had).
        if(r.status === 404) return null;
        if(!r.ok) throw new Error('HTTP ' + r.status + ' reading layers.json');
        return r.json();
      })
      .then(function(doc){
        if(doc) B.layers.load(doc);
        //A never-saved project runs the default stack: give its Rock / Dirt their starter
        //masks (steep slopes / low ground) before the first fold reads the stack.
        else if(B.masks && B.masks.seedDefaults) B.masks.seedDefaults();
      })
      ['catch'](function(err){
        _bootStep('layers', 'error', String(err && err.message || err));
        console.error('[a-faraway-land editor] could not load layers.json — the layer stack is NOT what is on disk:', err);
      })
      .then(function(){
        _bootStep('layers', 'done');
        //The stack is now the project's own (or confirmed absent). Release any texture fold
        //that has been waiting, and force a full one so the tiles that streamed in during
        //the chain are authored from the real stack.
        _texLayersSettled = true;
        //The stack the sweep reads its bake set from just changed too — run it again before
        //releasing the texture fold, so masks are evaluated against the real surface.
        _recomposeStaleBakeTiles();
        _scheduleTextureRecompute();
        _bootStep('manifests', 'active');
        //Re-import any persisted object + sound + cookie assets (so placed instances/
        //emitters/spot projections resolve), then fold everything.
        var done = function(){
          _bootStep('manifests', 'done');
          _bootStep('recompute', 'active');
          _scheduleRecompute(); _scheduleTextureRecompute(); _scheduleObjectRecompute(); _scheduleSoundRecompute(); _scheduleLightingRecompute();
          //The fold itself runs debounced/off-thread (B.foldJob) — poll its flag the
          //same way FoldProgressOverlay does rather than guess a fixed delay.
          var waited = 0;
          var poll = setInterval(function(){
            waited += 150;
            var active = B.foldJob && B.foldJob.active;
            if(!active || waited > 20000){ clearInterval(poll); _bootStep('recompute', 'done'); }
          }, 150);
        };
        var afterTextures = function(){ if(B.loadCookies) B.loadCookies().then(done, done); else done(); };
        var afterAmbience = function(){ if(B.loadTextures) B.loadTextures().then(afterTextures, afterTextures); else afterTextures(); };
        //Ambience AFTER sounds: a stream entry re-points at the SoundLibrary clip that
        //loadSounds just revived, and the bed→playlist migration reads track assetIds.
        var afterSounds = function(){ if(B.loadAmbience) B.loadAmbience().then(afterAmbience, afterAmbience); else afterAmbience(); };
        var afterObjects = function(){ if(B.loadSounds) B.loadSounds().then(afterSounds, afterSounds); else afterSounds(); };
        if(B.loadObjects) B.loadObjects().then(afterObjects, afterObjects); else afterObjects();
      });
  };

  //--- Project Properties: the authoring range --------------------------------
  //Sets how high the brushes may build and where the level sliders sit. That is ALL
  //it does — it is metadata, not geometry.
  //
  //It used to be geometry: verticalRange was also the [0,1] decode denominator, so
  //moving the ceiling re-read every stored texel at a new scale and the terrain
  //visibly jumped (220 -> 2000 made a 110 m hill a 1000 m mountain). The decode now
  //lives on the immutable bounds.heightEncoding, so nothing here needs to re-fold:
  //no _scheduleRecompute, no _scheduleTextureRecompute. If you ever find yourself
  //adding one back, something has started reading the authoring range as a scale.
  //
  //Brush amplitude is in absolute metres and does not consult this range at all, so
  //strokes painted before and after are unaffected either way.
  B.setAuthoringRange = function(min, max){
    var d = B.director;
    if(!d || !d.mapJson || !d.mapJson.bounds) return Promise.resolve(false);
    if(!(isFinite(min) && isFinite(max) && max > min)) return Promise.resolve(false);
    d.mapJson.bounds.verticalRange = [min, max];
    var enc = ALand.core.heightEncoding(d.mapJson);
    if(min < enc[0] || max > enc[1]){
      console.warn('[a-faraway-land editor] authoring range [' + min + ',' + max + '] exceeds the height ' +
                   'encoding envelope [' + enc[0] + ',' + enc[1] + '] — brushes clamp at the envelope.');
    }
    if(!B._postFile || !B._jsonToBase64 || !d.mapUrl) return Promise.resolve(true);
    return B.writeMapJson(d)
      .then(function(){ return true; })
      ['catch'](function(err){ console.error('[a-faraway-land editor] failed to persist map.json bounds:', err); return false; });
  };
  //Kept for callers that predate the rename (editor-sketch app.jsx).
  B.setVerticalRange = function(min, max){ return B.setAuthoringRange(min, max); };

  //The storage envelope, for UI that needs to show the real ceiling.
  B.getHeightEncoding = function(){
    var d = B.director;
    return (d && d.mapJson) ? ALand.core.heightEncoding(d.mapJson).slice() : null;
  };

  //--- Changing the storage envelope ------------------------------------------
  //THE REAL CEILING. Stored heights are [0,1] against bounds.heightEncoding, and every
  //writer clamps there — so the envelope, not the authoring range, is what noise, paint
  //and every brush actually stop at.
  //
  //Raising it therefore cannot be a metadata poke: the number is a denominator, so
  //changing it alone would rescale the whole world (the exact bug this system exists to
  //prevent). The DATA has to move with it:
  //
  //    stored' = (oldLo + stored*oldSpan - newLo) / newSpan
  //
  //applied to every tile at every LOD, which leaves elevations bit-identical in metres
  //and simply re-denominates them. Stroke ops need no migration — brush amplitude is in
  //absolute metres and re-derives against whatever envelope is current at replay.
  //
  //Mirrors src/python/reencode-height.py exactly (same math, same refusal, same tile
  //enumeration); that script is the offline twin and the place this logic was verified.
  //
  //Tiles are rewritten ON DISK and then the page reloads, rather than surgically
  //patching heightCache/_compBase/journal/patch-uniforms in place — every in-memory
  //structure is a cache of disk truth after a clean save, so reload is both simpler and
  //safer than a dozen invalidation seams.
  function _enumerateHeightTiles(d){
    var src = d.mapJson.sources && d.mapJson.sources.height;
    if(!src) return [];
    var size = (d.mapJson.bounds && d.mapJson.bounds.size) || [4096, 4096];
    var out = [];
    for(var lod = 0; lod <= src.maxLod; lod++){
      var span = src.tileSize * (1 << lod);
      var nx = Math.max(1, Math.ceil(size[0] / span));
      var nz = Math.max(1, Math.ceil(size[1] / span));
      for(var y = 0; y < nz; y++){
        for(var x = 0; x < nx; x++){
          out.push({ lod: lod, x: x, y: y,
                     url: src.url.replace('{lod}', lod).replace('{x}', x).replace('{y}', y) });
        }
      }
    }
    return out;
  }

  //onProgress(fraction, phase) — 'scanning' then 'rewriting'.
  //opts.allowClip — proceed even when terrain does not fit, flattening whatever sticks
  //out to the new floor/ceiling. Destructive and irreversible; the caller must opt in
  //after being shown what it costs (the rejection carries err.clip with the numbers).
  B.setHeightEnvelope = function(newLo, newHi, onProgress, opts){
    var d = B.director;
    if(!d || !d.mapJson || !d.mapJson.bounds) return Promise.reject(new Error('no world loaded'));
    if(!(isFinite(newLo) && isFinite(newHi) && newHi > newLo)) return Promise.reject(new Error('envelope needs max > min'));

    var old = ALand.core.heightEncoding(d.mapJson);
    var oldSpan = (old[1] - old[0]) || 1, newSpan = newHi - newLo;
    if(Math.abs(old[0] - newLo) < 1e-9 && Math.abs(old[1] - newHi) < 1e-9){
      return Promise.resolve({ changed: false });
    }

    //Directory the tiles are written to, in WRITE space (see project.js). Derived from
    //mapUrl rather than projectPath() so a director pointed at some other map still
    //re-encodes next to that map, not next to the session's project.
    var base = B.writePathFromUrl((d.mapUrl || '').replace(/\/[^/]*$/, '/'));
    if(base == null) return Promise.reject(new Error('cannot derive a write path from mapUrl ' + d.mapUrl));
    var tiles = _enumerateHeightTiles(d);
    if(!tiles.length) return Promise.reject(new Error('no height tiles found to re-encode'));

    //Unbaked edits live only in memory, and this operation rewrites tiles on disk and
    //then reloads — so they would be lost. BAKE them down first rather than refusing:
    //refusing was a deadlock, because ⌘S (ALandEditor.save) writes the op log and is
    //documented "no tile bake", so it can never clear this counter. Only ALandEditor.bake
    //calls clearModifiedHeightTiles. Baking first is also the semantically right order:
    //the composite lands in the tiles, then every tile gets re-denominated together.
    var prelude = Promise.resolve();
    var dirty = (B.dirtyCount ? B.dirtyCount(d) : 0);
    if(dirty > 0){
      if(!(window.ALandEditor && window.ALandEditor.bake)){
        return Promise.reject(new Error(dirty + ' unbaked tile(s) and no bake available — bake (⌘B) before changing the elevation range'));
      }
      if(onProgress) onProgress(0, 'baking ' + dirty + ' edited tile(s)');
      prelude = window.ALandEditor.bake(d);
    }

    //Decode one tile to a plain Float32Array. The decoder also builds a GPU texture for
    //the streamer's benefit; we have no use for it here and there are hundreds of tiles,
    //so dispose it immediately rather than leaking VRAM across the whole rewrite.
    function decodeBare(url){
      return ALand.runtime.streaming.decodeHeightmapPng('/' + base + url).then(function(res){
        if(res.texture && res.texture.dispose) res.texture.dispose();
        return { data: res.data, w: res.width, h: res.height };
      });
    }

    //Does the new envelope CONTAIN the old one? Then every stored value maps strictly
    //inside [0,1] by construction and no scan is needed — which covers the usual case of
    //giving yourself more room. Only a narrowing envelope can clip, and only that pays
    //for a full read-through.
    var contains = (newLo <= old[0] + 1e-9 && newHi >= old[1] - 1e-9);

    var scan;
    if(contains){
      scan = prelude.then(function(){ return null; });
    } else {
      //Scan WITHOUT retaining pixels — holding every decoded tile would be hundreds of
      //megabytes on a real world. Pass 2 decodes again; the re-read is far cheaper than
      //the memory.
      //Also COUNT the texels that would clip, not just the extent. "Your peak is 631 m"
      //says nothing about whether that is one summit or half the map — and that is the
      //difference between an acceptable trim and losing the terrain.
      var loM = Infinity, hiM = -Infinity, nOver = 0, nUnder = 0, nTotal = 0;
      var loN = (newLo - old[0]) / oldSpan, hiN = (newHi - old[0]) / oldSpan;
      scan = prelude;
      tiles.forEach(function(t, i){
        scan = scan.then(function(){
          return decodeBare(t.url).then(function(res){
            var data = res.data;
            //LOD 0 only for the counts: coarser levels re-describe the same ground, so
            //counting them all would weight the pyramid instead of the terrain.
            var count = (t.lod === 0);
            for(var k = 0; k < data.length; k++){
              var v = data[k];
              if(v < loM) loM = v;
              if(v > hiM) hiM = v;
              if(count){
                nTotal++;
                if(v > hiN) nOver++;
                else if(v < loN) nUnder++;
              }
            }
            if(onProgress) onProgress((i + 1) / tiles.length * 0.3, 'scanning');
          })['catch'](function(){ /* absent tile: far field, nothing to re-encode */ });
        });
      });
      scan = scan.then(function(){
        if(loM === Infinity) throw new Error('no height tiles could be read');
        return {
          lo: old[0] + loM * oldSpan, hi: old[0] + hiM * oldSpan,
          over: nOver, under: nUnder, total: nTotal || 1
        };
      });
    }

    var wrote = 0, clipped = null;
    return scan.then(function(extent){
      if(extent){
        var eps = 1e-6;
        if(extent.lo < newLo - eps || extent.hi > newHi + eps){
          //Narrowing past the terrain FLATTENS whatever sticks out — peaks to the new
          //ceiling, hollows to the new floor — and that is unrecoverable. So it is never
          //the default, but it IS a legitimate thing to want (deliberately capping a world,
          //or trading headroom back for precision). Refuse once with everything needed to
          //decide, and let the caller say yes.
          if(!(opts && opts.allowClip)){
            var err = new Error('terrain spans ' + extent.lo.toFixed(1) + '..' + extent.hi.toFixed(1) + ' m, ' +
                                'which does not fit inside [' + newLo + ', ' + newHi + '].');
            err.clip = {
              lo: extent.lo, hi: extent.hi, newLo: newLo, newHi: newHi,
              overPct: extent.over / extent.total * 100,
              underPct: extent.under / extent.total * 100
            };
            throw err;
          }
          clipped = {
            overPct: extent.over / extent.total * 100,
            underPct: extent.under / extent.total * 100,
            lostAbove: Math.max(0, extent.hi - newHi),
            lostBelow: Math.max(0, newLo - extent.lo)
          };
          console.warn('[a-faraway-land editor] elevation range narrowed WITH CLIPPING: ' +
                       clipped.overPct.toFixed(2) + '% of ground flattened to ' + newHi + ' m, ' +
                       clipped.underPct.toFixed(2) + '% raised to ' + newLo + ' m.');
        }
      }

      //Remap and write, one tile at a time so peak memory is a single tile.
      var t0 = contains ? 0 : 0.3;
      var chain = Promise.resolve();
      tiles.forEach(function(t, i){
        chain = chain.then(function(){
          return decodeBare(t.url).then(function(res){
            var out = new Float32Array(res.data.length);
            for(var k = 0; k < res.data.length; k++){
              out[k] = (old[0] + res.data[k] * oldSpan - newLo) / newSpan;
            }
            return d.encodeHeightTilePng({ data: out, width: res.w, height: res.h })
              .then(B._blobToBase64 || _blobToBase64)
              .then(function(b64){ return B._postFile(base + t.url, b64); })
              .then(function(){ wrote++; });
          })['catch'](function(){ /* absent tile: nothing to rewrite */ })
            .then(function(){ if(onProgress) onProgress(t0 + (i + 1) / tiles.length * (0.95 - t0), 'rewriting'); });
        });
      });
      return chain;
    }).then(function(){
      if(!wrote) throw new Error('no height tiles could be rewritten');
      d.mapJson.bounds.heightEncoding = [newLo, newHi];
      //Keep the authoring clamp inside the envelope so it can never promise unreachable height.
      var vr = d.mapJson.bounds.verticalRange;
      if(!vr || vr.length !== 2 || vr[0] < newLo || vr[1] > newHi) d.mapJson.bounds.verticalRange = [newLo, newHi];
      if(onProgress) onProgress(0.98, 'saving');
      return B.writeMapJson(d);
    }).then(function(){
      if(onProgress) onProgress(1, 'done');
      return { changed: true, tiles: wrote, from: old, to: [newLo, newHi], clipped: clipped };
    });
  };

  function _blobToBase64(blob){
    return new Promise(function(resolve, reject){
      var fr = new FileReader();
      fr.onerror = function(){ reject(new Error('blob read failed')); };
      fr.onload = function(){ resolve(String(fr.result).split(',')[1]); };
      fr.readAsDataURL(blob);
    });
  }
})();
