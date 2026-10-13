//layer-bridge — makes the runtime bridge layer-aware.
//
//The bridge (editor/src/bridge/) stays layer-agnostic: it turns gestures into strokes +
//byte patches. The layer-bridge is the seam that ties those strokes to the layer store:
//every completed stroke is recorded as an Operation tagged with the ACTIVE layer, and
//undo/redo become layer-scoped (Ctrl+Z undoes only the selected layer's last action). The
//history panel's delete-op, the compositors, and every bake also live here.
//
//Classic ES5, loaded after the bridge parts + layer-store.js. Split across
//editor/src/layer-bridge/*.js, loaded in this order (editor/index.html):
//
//  core                   layer targeting, live-command fast undo
//  terrain                terrain compositor, whole-world texture ops, erosion bake
//  ground                 LOD-0 authoring ground, pristine-height index, boot repair
//  heightmap-io           File → Import / Export Heightmap
//  sun                    insolation bake, horizon-map sun shadows, build preview
//  terrain-tools          layer Raise / Lower, shore bake, live noise layers
//  splat                  splat compositor, live texture-paint preview
//  instances              object / sound emitter / light compositors
//  water                  water intents, Solve Water, preview, Dry Zone paint
//  sound-light-selection  sound emitter + light selection and editing
//  ambience               acoustic probe bake, painted ambient-bed regions + overlay
//  lighting-bake          the GI / probe lighting bake
//  objects                object selection + transform, vector paths, route defs
//  routes                 route solve cache, route carve
//  route-audits           junction readout, carve / road-fit audits (ALand.debug.*)
//  route-filing           route ribbon, route filing, object ground shaping
//  navmesh                navmesh bake, overlays, live paint preview
//  boot                   cut/paste with coverage, boot progress + sequence, migrations
//
//PRIVATE NAMES SHARED BETWEEN PARTS go through one namespace object, LBP (=
//ALandEditor._layerBridge; not "P", which these files already use as a local). A part
//that DEFINES a shared function lists it as `LBP.f = f;` at its top (declarations hoist);
//a part that USES it calls `LBP.f(...)`. Shared constants are exported after their
//declaration. Shared STATE that is reassigned (the fold flags _pending / _foldRunning,
//_texLayersSettled, …) lives ONLY on LBP, so every part reads the one live value.
//Part ORDER matters only for load-time code, which may use LBP names from EARLIER parts.
//tests/test-project-file/check-bridge-parts.js enforces all of this statically.

(function(){
  var B = window.ALandEditor;
  if(!B || !B.layers){ console.warn('[a-faraway-land editor] layer-bridge: store missing'); return; }
  var L = window.ALand && ALand.runtime && ALand.runtime.layers;
  if(!L){ console.warn('[a-faraway-land editor] layer-bridge: layer namespace missing'); return; }
  var LBP = B._layerBridge = B._layerBridge || {};

  //Used by other layer-bridge parts, which reach them as LBP.<name> (see layer-bridge/core.js).
  LBP._sessInvalidate = _sessInvalidate;
  LBP._targetLayerId = _targetLayerId;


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
    LBP._scheduleObjectRedrop(); LBP._scheduleSoundRedrop(); LBP._scheduleLightingRedrop();
    if(LBP._textureDependsOnHeight()){
      var tids = LBP._opFootprintTiles(op);
      if(tids && tids.length) LBP._scheduleTextureTiles(tids); else LBP._scheduleTextureRecompute();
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
    var bakes = LBP._visibleBakeEntries();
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

  //The layer system's stroke filer (replaces the bridge's global-history default): build
  //the replayable Operation from the brush meta + dab list the bridge captured, tag it with
  //the active layer, and record both the op (authoring truth) and the command (render
  //cache) into that layer's history.
  B.setStrokeFiler(function(command, meta, dabs){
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
        var pentry = LBP._activeTexPlanEntry(layerId);
        //covTiles rides along from the seed clone (stroke START), not from what's resident
        //now — a tile that streamed in mid-drag never got the pre-stroke ops. See
        //TextureCompositor.promoteLayerCoverage.
        if(pentry) TC.promoteLayerCoverage(B.director, pentry, LBP._texReplayCtx(), pv.store.tiles, pv.store.covTiles);
      }
      B._texPreview = null;   //consume — the next drag re-seeds from the now-updated cache
      //Only the just-painted stroke's footprint changed — author just those tiles. Re-folding
      //every loaded tile here was the sudden lag right after a big-brush stroke. Bucket → full.
      var fids = LBP._opFootprintTiles(op);
      if(fids && fids.length) LBP._scheduleTextureTiles(fids); else LBP._scheduleTextureRecompute();
    }
    else {
      //A terrain height edit moves the ground under any placed objects/emitters → re-drop them.
      if(B.layers._stack.chunkOf(layer) === 'terrain'){ LBP._scheduleObjectRedrop(); LBP._scheduleSoundRedrop(); LBP._scheduleLightingRedrop(); if(B._invalidateRouteSolves) B._invalidateRouteSolves(); }
      if(B._needsFold && B._needsFold()) B._scheduleRecompute();
      //Terrain height just changed → re-fold textures so height/slope masks track it, but
      //ONLY over the sculpt stroke's footprint (height — and therefore the masks — changed
      //only there). Re-folding every loaded tile's masks here was the multi-hundred-ms hitch
      //on a sculpt stroke (mask recompute is the dominant cost; see profiling).
      if(LBP._textureDependsOnHeight()){
        var tfids = LBP._opFootprintTiles(op);
        if(tfids && tfids.length) LBP._scheduleTextureTiles(tfids); else LBP._scheduleTextureRecompute();
      }
    }
  });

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
  B.addUndoRoute({
    name: 'layers', priority: 10,
    active: function(){ return true; },
    undo: function(){ if(B._flushObjectShaping) B._flushObjectShaping();
    if(B.layers.undoActive() && B.onChange) B.onChange();
    if(B.ui && B.ui.mode === 'navmesh'){
      if(B._updateNavPaintOverlay) B._updateNavPaintOverlay();
      if(B._scheduleNavAutoRebake) B._scheduleNavAutoRebake();
    } },
    redo: function(){ if(B._flushObjectShaping) B._flushObjectShaping();
    if(B.layers.redoActive() && B.onChange) B.onChange();
    if(B.ui && B.ui.mode === 'navmesh'){
      if(B._updateNavPaintOverlay) B._updateNavPaintOverlay();
      if(B._scheduleNavAutoRebake) B._scheduleNavAutoRebake();
    } }
  });

  //History-panel entry points.
  B.openHistory = function(){ if(B.onOpenHistory) B.onOpenHistory(); };
  B.deleteOp = function(action){ if(B._flushObjectShaping) B._flushObjectShaping();
    B.layers.deleteOp(action); if(B.onChange) B.onChange(); };
})();
