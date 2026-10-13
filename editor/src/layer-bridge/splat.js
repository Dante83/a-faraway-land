//layer-bridge/splat.js — Splat compositor (texture op logs) and the live texture-paint preview.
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
  LBP._activeTexPlanEntry = _activeTexPlanEntry;
  LBP._buildTextureFoldPlan = _buildTextureFoldPlan;
  LBP._opFootprintTiles = _opFootprintTiles;
  LBP._scheduleTextureRecompute = _scheduleTextureRecompute;
  LBP._scheduleTextureTiles = _scheduleTextureTiles;
  LBP._texReplayCtx = _texReplayCtx;
  LBP._textureDependsOnHeight = _textureDependsOnHeight;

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
      if(l.kind !== 'texture' || !l.visible || !LBP._ancestorsVisible(stack, l)) continue;
      var ops = [];
      for(var j = 0; j < l.opLog.ops.length; j++){ if(!l.opLog.ops[j].baked) ops.push({ op: l.opLog.ops[j] }); }
      var tx = l.texture || {}, tfc = LBP._foldCtx(stack, l), tg = LBP._gateOf(l.maskRef);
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
                      mine[jm].z.toFixed(1) + ',' + LBP._boundarySig(mine[jm]) + ';';
            }
          }
        }
        entry.routes = routes;
        entry.routesSig = rsig;
      }
      plan.push(entry);
    }
    plan.reverse();
    return LBP._planGroups(stack, plan);
  }

  //True when some visible texture layer's coverage depends on the terrain surface —
  //a procedural fill or a layer with an active mask (both read the heightfield). When
  //so, a terrain height edit must also re-fold the textures (else slope/height masks
  //keep using stale heights — the "rock won't appear on new hills until I toggle it" bug).
  function _textureDependsOnHeight(){
    var ls = B.layers._stack.layers;
    for(var i = 0; i < ls.length; i++){
      var l = ls[i];
      if(l.kind !== 'texture' || !l.visible || !LBP._ancestorsVisible(B.layers._stack, l)) continue;
      var tx = l.texture || {};
      if(tx.fill || LBP._gateSpecs(l.maskRef).length) return true;
      //…or sits in an isolating folder whose mask reads the ground.
      var p = l.parentId, guard = 0;
      while(p && guard++ < 64){
        var g = B.layers._stack.find(p); if(!g) break;
        if(g.kind === 'group' && !g.root && LBP._gateSpecs(g.maskRef).length) return true;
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
  LBP._texLayersSettled = true;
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
    if(!LBP._texLayersSettled){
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
    if(_textureDependsOnHeight() && (LBP._foldRunning || LBP._pending)){
      if(!_texDeferStart) _texDeferStart = _now();
      if(_now() - _texDeferStart < TEX_DEFER_MAX){
        (window.setTimeout)(_runTextureRecompute, 60);
        return;   // _texPending stays true → _arm() is a no-op while we wait
      }
    }
    _texDeferStart = 0;
    var full = _texFull, dirty = _texDirty;
    LBP._syncSeaLevelN();                            //shoreline/water masks read the waterline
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
    var layerId = LBP._targetLayerId();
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
})();
