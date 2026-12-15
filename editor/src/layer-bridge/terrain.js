//layer-bridge/terrain.js — Terrain compositor (recompute from op logs), whole-world texture ops, erosion bake.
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
  LBP._ancestorsVisible = _ancestorsVisible;
  LBP._bakeSig = _bakeSig;
  LBP._buildFoldPlan = _buildFoldPlan;
  LBP._foldCtx = _foldCtx;
  LBP._freshLayerEntry = _freshLayerEntry;
  LBP._gateOf = _gateOf;
  LBP._gateSpecs = _gateSpecs;
  LBP._groundGaps = _groundGaps;
  LBP._planGroups = _planGroups;
  LBP._recomposeStaleBakeTiles = _recomposeStaleBakeTiles;
  LBP._replayCtx = _replayCtx;
  LBP._scheduleRecompute = _scheduleRecompute;
  LBP._scheduleResidencyRecompute = _scheduleResidencyRecompute;
  LBP._syncSeaLevelN = _syncSeaLevelN;
  LBP._visibleBakeEntries = _visibleBakeEntries;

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
                  maskRef: gt.maskRef, gpath: fc.gpath, ops: ops,
                  aboveWater: L.normalizeWaterStrength(l.aboveWater), belowWater: L.normalizeWaterStrength(l.belowWater) });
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
      var plan = LBP._buildTextureFoldPlan();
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
      B.director, LBP._buildTextureFoldPlan(), LBP._texReplayCtx(), { tileIds: ids });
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
  //blend, opacity<1, an active mask, or a waterline strength — makes live diverge from the
  //fold and needs one.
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
      if(plan[i].aboveWater !== 1 || plan[i].belowWater !== 1) nonAdditive = true;   //split at the waterline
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
        verticalRange: vr, tiles: tiles, ops: ops, tips: tips, bakes: bakes, boundary: !!job.boundary,
        absolute: !!(job.spec ? job.spec.absolute : job.absolute)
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

  LBP._pending = false;
  LBP._foldRunning = false;
  var _foldDirty = false;

  //--- a tile's BASE was replaced under the fold's cache ---------------------------------
  //The compositor caches each layer as ABSOLUTE tiles (base + that layer) and folds by taking
  //`entry − base`. When a tile's pre-edit bytes are swapped (ground.js _repristineHeightTiles:
  //a tile that streamed from the BAKED pyramid gets its pristine bytes back), every cached
  //entry holding that tile still carries the old base inside it, and the fold reads the
  //difference as part of the layer — the bake's edits land twice. Drop every entry and
  //checkpoint that holds such a tile and refold.
  //
  //A fold IN FLIGHT is the same hazard a moment later: its layer replays started from the
  //old base and it will install those entries and commit their result when it lands. So the
  //pristine bytes are held until it does, put back as the tile's base (and live bytes), its
  //fresh entries dropped too, and the rerun folds from the right ground.
  var _rebasePending = null;
  function _entryHoldsAny(e, ids){
    if(!e) return false;
    for(var k in ids){
      if(!ids.hasOwnProperty(k)) continue;
      if((e.tiles && e.tiles[k]) || (e.cov && e.cov[k])) return true;
    }
    return false;
  }
  function _dropLayerResultsFor(ids){
    var d = B.director, n = 0;
    if(!d) return 0;
    var lc = d._layerCache || {};
    for(var lid in lc){
      if(lc.hasOwnProperty(lid) && _entryHoldsAny(lc[lid], ids)){ delete lc[lid]; n++; }
    }
    var ck = d._layerCkpt || {};
    for(var cid in ck){
      if(!ck.hasOwnProperty(cid)) continue;
      var ring = ck[cid] || [];
      for(var i = ring.length - 1; i >= 0; i--) if(_entryHoldsAny(ring[i], ids)){ ring.splice(i, 1); n++; }
    }
    return n;
  }
  function _applyRebase(pristineById){
    var d = B.director;
    if(!d || !d.heightCache) return;
    d._compBase = d._compBase || {};
    for(var id in pristineById){
      if(!pristineById.hasOwnProperty(id)) continue;
      var e = d.heightCache.map.get(Number(id)), t = e && e.tile, p = pristineById[id];
      if(!t || !t.data || !p || p.length !== t.data.length) continue;
      d._compBase[id] = p.slice();    //the pre-edit snapshot IS these bytes
      t.data.set(p);
      delete t._bakeSig;
      ALand.runtime.streaming.tileTouched(t);
    }
  }
  LBP._baseReplaced = function(pristineById){
    var any = false;
    for(var k in pristineById){ if(pristineById.hasOwnProperty(k)){ any = true; break; } }
    if(!any) return;
    if(LBP._foldRunning){
      _rebasePending = _rebasePending || {};
      for(var id in pristineById) if(pristineById.hasOwnProperty(id)) _rebasePending[id] = pristineById[id];
      _dropLayerResultsFor(pristineById);
      _foldDirty = true;                //rerun once the in-flight fold lands (see below)
      return;
    }
    //Nothing cached from before the swap (the boot sweep, ahead of layers.json): nothing to do.
    if(_dropLayerResultsFor(pristineById)){
      _applyRebase(pristineById);
      _scheduleRecompute();
    }
  };

  function _runRecompute(){
    LBP._pending = false;
    if(!B.director || !B.director._ready) return;
    _syncSeaLevelN();
    if(LBP._foldRunning){ _foldDirty = true; return; }   //join the in-flight job; rerun after
    //The fold rewrites live tiles + rebuilds the journal — the live stroke commands'
    //byte patches no longer describe the tail. Undo falls back to the compositor.
    LBP._sessInvalidate();
    var TC = ALand.runtime.layers.TerrainCompositor;
    var ctx = _replayCtx();
    //Heavy full replays go off-thread (recomputeAsync classifies; cache/ckpt hits,
    //appends and small replays complete synchronously inside this call, same as ever).
    if(typeof Worker !== 'undefined') ctx.replayAsync = _replayAsync;
    var _t0 = (B._debug && window.performance) ? performance.now() : 0;
    LBP._foldRunning = true; _foldDirty = false;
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
      LBP._foldRunning = false;
      B.foldJob = null;
      //A base swapped while this fold was in flight (LBP._baseReplaced): what it just cached
      //and committed was built on the old bytes. Restore the pristine base, drop its entries,
      //and let the _foldDirty rerun below fold from the right ground.
      if(_rebasePending){
        var rb = _rebasePending; _rebasePending = null;
        _dropLayerResultsFor(rb);
        _applyRebase(rb);
        _foldDirty = true;
      }
      _stampFoldedTilesCurrent();   //fold owns what it authored; the sweep owns the rest
      //Re-author the TEXTURES of every tile this fold actually changed. Height/slope masks read
      //the height tile; a texture pass that ran before or during the fold (it waits at most
      //TEX_DEFER_MAX for one) painted against the PRE-fold ground. On load that's every masked
      //layer over every edited tile — island-sholes came up with its slope-masked stone layer
      //missing until the texture layers were re-run. Scoped to the changed set, so an ordinary
      //stroke fold re-authors just its footprint (which _fileStroke already queued: coalesced).
      var fch = B.director && B.director._foldChangedTiles;
      if(fch && fch.length && LBP._textureDependsOnHeight()) LBP._scheduleTextureTiles(fch);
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
      if(LBP._pendingJunctionSync && !_foldDirty){
        var pjs = LBP._pendingJunctionSync; LBP._pendingJunctionSync = null;
        try { LBP._fileJunctionCarves(pjs.group); }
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
    if(n && LBP._textureDependsOnHeight()) LBP._scheduleTextureTiles(fixed);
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
    if(LBP._pending) return; LBP._pending = true;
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
    var r = _freshLayerEntry(LBP._targetLayerId());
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
    if(LBP._foldRunning || LBP._pending) return { error: 'terrain is still recomputing — try again in a moment' };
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
      LBP._sessInvalidate();                       //the fold rewrites live tiles (see _runRecompute)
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
  LBP._bakeSeq = 0;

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
    if(!d || !B.heightReady || !B.heightReady()) return Promise.resolve(null);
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
    var getTile = function(tx, ty){ return LBP._composedLod0Tile(tx, ty); };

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
})();
