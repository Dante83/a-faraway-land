//TerrainCompositor — folds the terrain layer stack into the live render heightfield.
//
//Model: the displayed terrain is the deterministic replay of every VISIBLE terrain op,
//in global action order, over the pristine base. That makes the heightfield a pure
//function of the op logs — so hiding a layer (drop its ops), changing opacity (scale its
//strength), or deleting an op all just trigger a recompute: reset to base, then replay.
//
//"Base" is captured directly: the BrushEngine fires director._onTilePreEdit the first
//time any stroke touches a tile, and the editor snapshots that tile's pristine data into
//director._compBase (see layer-bridge). Reset = restore those snapshots verbatim; the
//replay then re-paints the surviving ops through the real BrushEngine, rebuilding the
//live tiles + journal together. (Earlier journal-subtraction math was replaced by this
//snapshot restore — exact and noise-free.) Normal painting keeps its fast incremental
//path and never calls in here.
//
//Classic ES5. Operates on a director; the editor's layer-bridge supplies the op order.

ALand.runtime = ALand.runtime || {};
ALand.runtime.layers = ALand.runtime.layers || {};

(function(){
  var L = ALand.runtime.layers;

  L.TerrainCompositor = {
    //Restore every tile that has a pristine snapshot back to base, then clear the
    //journal + modified set so the replay rebuilds them from scratch.
    resetHeightToBase: function(director){
      if(!director || !director._ready) return;
      var base = director._compBase;
      var cache = director.heightCache;
      if(base && cache){
        for(var key in base){
          if(!base.hasOwnProperty(key)) continue;
          var tile = cache.get(Number(key));
          if(tile && tile.data && tile.data.length === base[key].length){
            tile.data.set(base[key]);
            if(tile.texture) tile.texture.needsUpdate = true;
          }
        }
      }
      director._heightJournal.clear();
      if(director._modifiedHeightTiles) director._modifiedHeightTiles.clear();
    },

    //Full recompute with per-layer blend folding. `plan` is bottom-to-top:
    //  [{ layerId, blend, opacity, mask, ops:[{op}] }]
    //Each layer is replayed in isolation over the base to get its absolute height, then
    //folded into the accumulator with its blend op + opacity + procedural mask. The
    //result is written to the live tiles and the journal is rebuilt (= result − base) so
    //far/uncached tiles compose correctly when they stream in.
    //
    //Tier-1 perf (2026-06-14): two scopings keep this off the main thread's critical path.
    //  • Per-layer result cache — a layer's replay (base + its ops) depends ONLY on its op
    //    log, never on blend/opacity/mask/visibility/order. So we cache each layer's
    //    absolute-height tiles + coverage keyed by its op-action signature; a blend/opacity/
    //    mask tweak then re-folds WITHOUT re-replaying any layer. Only a layer whose ops
    //    actually changed pays a replay. Streaming is handled per-layer (NOT a global nuke):
    //    a cached layer only re-replays when a tile NEWLY inside ITS painted footprint loads
    //    (see _cacheValid), so swimming over empty/already-painted terrain keeps the cache.
    //  • Dirty-region scoping — a layer's coverage keys ARE its touched-tile set, so base/acc/
    //    fold/commit/journal all iterate only the union of touched tiles, not the whole world.
    //  • Undo checkpoints — each computed result is stashed in a small per-layer ring keyed by
    //    op-signature, so undo (sig shrinks → not an append) and redo-to-a-seen-state restore a
    //    prior result with zero replay instead of re-running the whole log (see _findCkpt).
    recompute: function(director, plan, ctx){
      if(!director || !director._ready) return;
      var cache = director.heightCache;
      if(!cache || !cache.map) return;

      //World scales for procedural masks (height needs vScale; slope needs both).
      //The encoding: masks band over stored heights, so their thresholds must not
      //drift when the author changes the ceiling.
      var vr = ALand.core.heightEncoding(director.mapJson);
      var vScale = vr[1] - vr[0];
      var tileSize = director.heightSource ? director.heightSource.tileSize : 256;

      var lc = director._layerCache || (director._layerCache = {});

      //Debug profiling (director._texProfile, from the editor's B._debug): split resolve vs
      //fold and record per-layer path (hit/ckpt/append/FULL + op count), so the console
      //pinpoints a streaming-invalidation FULL replay (the large-brush 3s spike). _layerResult
      //writes its path into _compProf.paths.
      var PROF = (director._texProfile && typeof performance !== 'undefined' && performance.now) ? performance : null;
      var _t0 = PROF ? PROF.now() : 0;
      director._compProf = PROF ? { paths: [] } : null;

      //1. Resolve every layer's absolute-height result (cached or replayed) and collect the
      //   union of touched tiles. Empty-op layers contribute nothing.
      var results = [], touched = {}, anyGrid = false;
      for(var k = 0; k < plan.length; k++){
        var layer = plan[k];
        if(!layer.ops || !layer.ops.length){ results.push(null); continue; }
        var res = _layerResult(this, director, layer, ctx, tileSize);
        results.push(res);
        if(res.grid) anyGrid = true;
        for(var ct in res.cov){ if(res.cov.hasOwnProperty(ct)) touched[ct] = true; }
      }

      //STEP-4 SYMMETRY. The commit below reverts every tile holding a _compBase snapshot
      //and then writes back only `touched`. When those two sets disagree, the difference is
      //a tile pushed all the way back to pristine and left there — against neighbours
      //carrying the full bake. On a whole-world grid layer that is a full-amplitude step at
      //a tile boundary, and on a 4096 m world the LOD-3 quadrant boundary IS the world
      //centre: Dante's stair-stepped tear down the middle of the volcano.
      //
      //`touched` is the union of the layers' COVERAGE, which for a cache hit is the coverage
      //from an older resident set, so the two sets can and do drift apart. Close it from the
      //other side: anything the reset will touch must be in `touched`. Only for grid plans —
      //a stroke-only plan's coverage is genuinely local, and widening it there would clone
      //every resident tile for nothing.
      if(anyGrid && director._compBase){
        for(var bk in director._compBase){
          if(!director._compBase.hasOwnProperty(bk)) continue;
          if(director.heightCache.map.has(Number(bk))) touched[bk] = true;
        }
      }
      var _tResolve = PROF ? PROF.now() : 0;

      //2. base = pristine snapshot per touched tile (immutable, held by ref); acc = clone.
      var base = {}, acc = {}, compBase = director._compBase || {};
      for(var tid in touched){
        if(!touched.hasOwnProperty(tid)) continue;
        var bsrc = compBase[tid];
        if(!bsrc){
          //Fallback for a tile with no pre-edit snapshot (pristine by the _onTilePreEdit
          //invariant). SNAPSHOT it — never hold the live buffer by reference, because the
          //commit below writes acc into that same buffer and would silently turn base
          //into acc — and register it so the next fold reuses the same base.
          var em = cache.map.get(Number(tid));
          var liveData = em && em.tile && em.tile.data;
          if(liveData){ bsrc = liveData.slice(); compBase[tid] = bsrc; }
        }
        if(!bsrc){ delete touched[tid]; continue; }
        base[tid] = bsrc; acc[tid] = bsrc.slice();
      }

      //3. Fold each layer over the touched tiles only.
      for(var k2 = 0; k2 < plan.length; k2++){
        var res2 = results[k2]; if(!res2) continue;
        var layer2 = plan[k2];
        var blend = L.normalizeBlend(layer2.blend), op = (layer2.opacity != null ? layer2.opacity : 1);
        var mspec = L.normalizeMask(layer2.mask), masked = L.maskActive(mspec);
        var lvTiles = res2.tiles, covTiles = res2.cov;
        for(var tid2 in acc){
          if(!acc.hasOwnProperty(tid2)) continue;
          var lv = lvTiles[tid2];
          //No result for this tile. For a stroke layer that is the truth — the brush never
          //reached here. For a GRID layer it is a gap in the cached result, not a statement
          //about the world: a whole-world bake covers every tile, so skipping it here drops
          //hundreds of metres from this one tile while its neighbours keep them. Derive it
          //instead, through the same applyBakeAssetToTile every other path uses, so the
          //result is byte-identical to a cold replay rather than merely close.
          if(!lv && res2.grid) lv = _deriveGridTile(director, layer2, ctx, tid2, base[tid2]);
          if(!lv) continue;
          var a = acc[tid2], b = base[tid2]; if(lv.length !== a.length) continue;
          var cb = covTiles[tid2];
          //Procedural mask gates this layer per texel, read from the underlying surface
          //(`a`, the accumulation below) BEFORE this layer writes into it.
          var msk = null;
          if(masked){
            var em2 = cache.map.get(Number(tid2)), t = em2 && em2.tile;
            if(t){
              var spacing = tileSize * Math.pow(2, t.lod) / (t.width > 1 ? (t.width - 1) : 1);
              msk = L.LayerMask.compute(mspec, a, { width: t.width, height: t.height, spacingWorld: spacing, vScale: vScale, seaLevelN: director._seaLevelN });
            }
          }
          for(var i = 0; i < a.length; i++){
            var mw = msk ? msk[i] : 1;
            if(mw <= 0) continue;
            if(blend === 'add'){
              //Add: offset relief. The brush already feathered the delta, so no extra
              //coverage masking — just scale by opacity (and the procedural mask).
              var d = lv[i] - b[i];
              if(d !== 0){ var na = a[i] + d * op * mw; a[i] = na < 0 ? 0 : (na > 1 ? 1 : na); }
              continue;
            }
            //Absolute modes (replace/raise/lower) blend toward the layer's height by the
            //SOFT coverage mask × opacity × procedural mask, so edges feather instead of
            //cliffing. Where the layer didn't paint, coverage is 0 → transparent.
            var c = (cb ? cb[i] : (lv[i] !== b[i] ? 1 : 0)) * op * mw;
            if(c <= 0) continue;
            var v;
            if(blend === 'replace')    v = lv[i];
            else if(blend === 'raise') v = lv[i] > a[i] ? lv[i] : a[i];   //union: never sink below
            else if(blend === 'lower') v = lv[i] < a[i] ? lv[i] : a[i];   //clamp: never raise above
            else                       v = lv[i];
            var nv = a[i] + (v - a[i]) * c;
            a[i] = nv < 0 ? 0 : (nv > 1 ? 1 : nv);
          }
        }
      }

      //4. Commit: live tiles back to base, then overwrite the touched ones with acc.
      this.resetHeightToBase(director);
      director._heightJournal.clear();
      if(director._modifiedHeightTiles) director._modifiedHeightTiles.clear();
      for(var tid3 in acc){
        if(!acc.hasOwnProperty(tid3)) continue;
        var em3 = cache.map.get(Number(tid3));
        if(em3 && em3.tile && em3.tile.data && em3.tile.data.length === acc[tid3].length){
          em3.tile.data.set(acc[tid3]);
          if(em3.tile.texture) em3.tile.texture.needsUpdate = true;
          if(em3.tile.lod === 0 && director._modifiedHeightTiles) director._modifiedHeightTiles.add(Number(tid3));
        }
      }
      _composeJournal(director, plan, results);

      //5. Prune cache entries for layers no longer in the plan (deleted/hidden away).
      var live = {};
      for(var p = 0; p < plan.length; p++) live[plan[p].layerId] = true;
      for(var ck in lc){ if(lc.hasOwnProperty(ck) && !live[ck]) delete lc[ck]; }
      var ckpt = director._layerCkpt;
      if(ckpt){ for(var ckk in ckpt){ if(ckpt.hasOwnProperty(ckk) && !live[ckk]) delete ckpt[ckk]; } }

      if(PROF){
        var _tEnd = PROF.now();
        console.info('[a-land terrain] resolve ' + (_tResolve - _t0).toFixed(1) + ' | fold ' +
          (_tEnd - _tResolve).toFixed(1) + 'ms; layers=[' + director._compProf.paths.join(', ') + ']');
        director._compProf = null;
      }
    },

    //True when this cached entry did NOT include `tile` at its replay AND the tile
    //matters to it: whole-world grid ops touch every tile, and a stroke layer's
    //state-dependent tools (smooth/erode/flatten) journal a non-resident tile through
    //the residency-independent fallback — computed against a DIFFERENT surface than
    //the resident path, so the cached journal mis-describes the tile it will later
    //stream-compose (the z=2048 tear). The editor's stream-in hook uses this to
    //trigger the recompute the validity rules (_spatiallyCovered) already demand.
    entryStaleForTile: function(entry, tile, tileSize){
      if(!entry || !entry.loadedAtReplay || !tile) return false;
      var id = ALand.core.tileMath.tileId(tile.lod, tile.x, tile.y);
      if(entry.loadedAtReplay[id]) return false;
      if(entry.grid) return true;
      var foot = entry.foot;
      if(!foot) return false;
      var lws = tileSize * Math.pow(2, tile.lod || 0);
      var x0 = tile.x * lws, z0 = tile.y * lws;
      return !(x0 + lws < foot.minX || x0 > foot.maxX ||
               z0 + lws < foot.minZ || z0 > foot.maxZ);
    },

    //Any layer whose resolve would be a FULL replay costing more than this many
    //dab-units goes to the worker instead of freezing the main thread (see recomputeAsync).
    ASYNC_REPLAY_THRESHOLD: 96,

    //Async recompute: classify the plan; layers whose resolve would be an expensive FULL
    //replay are replayed off-thread first (ctx.replayAsync — the editor wires a Web
    //Worker around LayerReplayJob), their results installed as cache + ckpt entries, and
    //then the ordinary sync recompute() runs as pure cache hits. Cache/ckpt hits, appends,
    //and small replays never touch the worker, so the common path completes synchronously
    //inside this call exactly like recompute() (the returned promise is just bookkeeping).
    //
    //The op log can change WHILE a job is in flight (another Ctrl+Z, a delete): each pass
    //re-fetches a fresh plan via opts.getPlan and re-classifies, so a stale job result is
    //simply ignored by the sig check and the changed layer gets a new job — bounded to a
    //few passes, then it falls back to the sync path (correct, just slow) rather than loop.
    //Resolves true when a worker was used.
    recomputeAsync: function(director, plan, ctx, opts){
      opts = opts || {};
      var self = this;
      if(!director || !director._ready) return Promise.resolve(false);
      if(!ctx || !ctx.replayAsync){ this.recompute(director, plan, ctx); return Promise.resolve(false); }
      var tileSize = director.heightSource ? director.heightSource.tileSize : 256;
      var threshold = (opts.threshold != null ? opts.threshold : this.ASYNC_REPLAY_THRESHOLD);
      var usedWorker = false;

      function classify(p){
        var lc = director._layerCache || (director._layerCache = {});
        var jobs = [];
        for(var k = 0; k < p.length; k++){
          var layer = p[k], ops = layer.ops || [];
          if(!ops.length) continue;
          var sig = _layerSig(layer);
          var entry = lc[layer.layerId];
          if(_cacheValid(director, entry, sig, tileSize)) continue;
          if(_findCkpt(director, layer.layerId, sig, tileSize)) continue;
          var append = !!entry && entry.sig && sig.length > entry.sig.length
                    && sig.lastIndexOf(entry.sig, 0) === 0
                    && _spatiallyCovered(director, entry, tileSize);
          if(append) continue;                   //appends replay only the tail — cheap, stays sync
          var cost = 0, JC = L.LayerReplayJob;
          for(var i = 0; i < ops.length; i++) cost += (JC ? JC.opCost(ops[i].op) : 1);
          if(cost > threshold) jobs.push({ layer: layer, ops: ops, cost: cost });
        }
        return jobs;
      }

      function attempt(p, triesLeft){
        var jobs = classify(p);
        if(!jobs.length || triesLeft <= 0){
          self.recompute(director, p, ctx);      //no heavy replays left (or gave up) → sync
          return Promise.resolve(usedWorker);
        }
        usedWorker = true;
        var totalCost = 0, doneBase = 0, j;
        for(j = 0; j < jobs.length; j++) totalCost += jobs[j].cost;
        //Sequential jobs → one honest progress bar (multi-job plans are rare anyway).
        var chain = Promise.resolve();
        jobs.forEach(function(job){
          chain = chain.then(function(){
            var plainOps = job.ops.map(function(e){ return e.op; });
            return ctx.replayAsync({
              layerId: job.layer.layerId,
              ops: plainOps,
              boundary: plainOps.length > 1,
              onProgress: function(done, total){
                if(opts.onProgress) opts.onProgress(doneBase + (total ? done / total : 1) * job.cost, totalCost);
              }
            }).then(function(res){
              doneBase += job.cost;
              _installEntry(director, job.layer.layerId, plainOps, res);
            });
          });
        });
        return chain.then(function(){
          //Fresh plan: the log may have moved while we replayed (sig checks make any
          //stale install harmless — it just sits in the ring until LRU'd out).
          var next = opts.getPlan ? opts.getPlan() : p;
          return attempt(next, triesLeft - 1);
        });
      }
      return attempt(plan, 4);
    }
  };

  //Install a worker replay result as this layer's cache entry + ckpt ring entries.
  //`res` = { final, boundary|null, loaded? } from LayerReplayJob.run (journal flattened).
  function _installEntry(director, layerId, plainOps, res){
    if(!res || !res.final) return;
    //A replay that couldn't resolve one of its grid assets produced base + nothing, not
    //this layer. Installing it would make it a permanent cache hit (the signature and the
    //spatial coverage both check out), so the bake would simply be gone from the fold
    //until something pruned the entry — a layer visibility toggle, say. Drop the result;
    //the next fold replays it, by then with the assets loaded.
    if(res.unresolved){
      console.warn('[a-land] layer ' + layerId + ' replayed with an unresolved grid asset — ' +
                   'result discarded rather than cached');
      return;
    }
    var loaded = res.loaded;
    if(!loaded){        //resident-set snapshot for the spatial-coverage validity checks
      loaded = {};
      director.heightCache.map.forEach(function(e, id){ loaded[id] = true; });
    }
    function toEntry(snap, count){
      var head = { ops: [] };
      for(var i = 0; i < count; i++) head.ops.push({ op: plainOps[i] });
      return { sig: _layerSig(head), tiles: snap.tiles, cov: snap.cov, foot: _layerFootprint(head), grid: _hasGridOps(head),
               loadedAtReplay: loaded, opCount: count, journal: _unflattenJournal(snap.journal) };
    }
    if(res.boundary) _pushCkpt(director, layerId, toEntry(res.boundary, plainOps.length - 1));
    var fin = toEntry(res.final, plainOps.length);
    var lc = director._layerCache || (director._layerCache = {});
    lc[layerId] = fin;
    _pushCkpt(director, layerId, fin);
  }

  //Rebuild the Map-form journal from LayerReplayJob's flattened wire format.
  function _unflattenJournal(flat){
    var out = new Map();
    if(!flat) return out;
    for(var i = 0; i < flat.length; i++){
      var e = flat[i], vals = new Map();
      for(var j = 0; j < e.texels.length; j++) vals.set(e.texels[j], e.deltas[j]);
      out.set(e.id, { x: e.x, y: e.y, w: e.w, h: e.h, vals: vals });
    }
    return out;
  }

  //Build a stable signature of a layer's replay inputs. The replay (base + ops) is a pure
  //function of the ordered op-action list — blend/opacity/mask/visibility/order don't enter
  //it — so this string fully determines the cached result.
  function _layerSig(layer){
    var ops = layer.ops || [], s = '';
    for(var i = 0; i < ops.length; i++){ var o = ops[i].op; s += (o && o.action != null ? o.action : '?') + '.'; }
    return s;
  }

  //Union AABB (source ∪ forward-mapped source, padded) of a parametric transform payload —
  //the same corner math as BrushEngine.applySelectionTransform. Null when unresolvable.
  function _transformBounds(p){
    var SM = ALand.runtime.tools && ALand.runtime.tools.SelectionMask;
    if(!SM || !p.selection) return null;
    var sb = SM.bounds(p.selection); if(!sb) return null;
    var px = p.pivotX, pz = p.pivotZ, dx = p.dx || 0, dz = p.dz || 0;
    var ang = p.angle || 0, scl = (p.scale != null ? p.scale : 1);
    var ca = Math.cos(ang), sa = Math.sin(ang);
    var minX = sb.minX, maxX = sb.maxX, minZ = sb.minZ, maxZ = sb.maxZ;
    var cs = [[sb.minX, sb.minZ], [sb.maxX, sb.minZ], [sb.maxX, sb.maxZ], [sb.minX, sb.maxZ]];
    for(var i = 0; i < 4; i++){
      var ox = cs[i][0] - px, oz = cs[i][1] - pz;
      var fx = px + scl * (ca * ox - sa * oz) + dx, fz = pz + scl * (sa * ox + ca * oz) + dz;
      if(fx < minX) minX = fx; if(fx > maxX) maxX = fx;
      if(fz < minZ) minZ = fz; if(fz > maxZ) maxZ = fz;
    }
    return { minX: minX - 2, minZ: minZ - 2, maxX: maxX + 2, maxZ: maxZ + 2 };
  }

  //World-space AABB the layer's ops cover: brush dabs (centre ± op radius) plus selection
  //transforms (their recorded delta region, or the parametric union AABB for legacy ops).
  //Null when nothing has a bounded footprint. Used to decide which streamed-in tiles could
  //affect this layer — a tile streaming into a transform's DESTINATION region must
  //invalidate the cache even though no dab ever landed there. (Whole-world bake layers
  //stay foot-null → trivially covered, the existing bake convention.)
  function _layerFootprint(layer){
    var ops = layer.ops || [], minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity, any = false;
    function grow(b){
      if(!b) return;
      any = true;
      if(b.minX < minX) minX = b.minX; if(b.maxX > maxX) maxX = b.maxX;
      if(b.minZ < minZ) minZ = b.minZ; if(b.maxZ > maxZ) maxZ = b.maxZ;
    }
    for(var i = 0; i < ops.length; i++){
      var op = ops[i].op, p = op && op.payload; if(!p) continue;
      if(op.kind === 'transform' && (!p.field || p.field === 'height')){
        grow(p.region || _transformBounds(p));
        continue;
      }
      var r = p.radius || 0, dabs = p.dabs || [];
      for(var d = 0; d < dabs.length; d++){
        var dx = dabs[d].worldX, dz = dabs[d].worldZ;
        if(dx == null || dz == null) continue;
        grow({ minX: dx - r, maxX: dx + r, minZ: dz - r, maxZ: dz + r });
      }
    }
    return any ? { minX: minX, maxX: maxX, minZ: minZ, maxZ: maxZ } : null;
  }

  //True when no tile NEW since the replay (absent from loadedAtReplay) overlaps the layer's
  //footprint — i.e. the cached result still spatially covers the loaded terrain. Panning over
  //empty/already-loaded terrain stays true; a fresh tile inside the painted area makes it
  //false. (Re-streamed/evicted tiles were loaded at replay → not "new" → still covered; they
  //recompose from the journal.) A layer with no dabs (no footprint) is trivially covered —
  //UNLESS it carries whole-world GRID ops (entry.grid: bake/smooth/noise). Those touch every
  //tile, so a cached result is stale the moment ANY new tile streams in: folding with it
  //authors the fresh tile WITHOUT the grid delta while its neighbours keep it — the sharp
  //tile-border cracks after "erosion bake, pan, shore bake" (they vanished on visibility
  //toggle only because toggling prunes the cache → full replay). Same rule as the texture
  //side's _texWholeWorld. The forced replay is cheap: a grid layer's replay is one asset
  //apply pass, no BrushEngine — which is why this module still INVALIDATES where the texture
  //side now REPAIRS (see TextureCompositor._ensureCovers): there, a full replay meant
  //re-rasterizing every dab of every layer across every resident tile, which is what made a
  //camera jump freeze the editor. If height-layer replays ever get expensive, the repair
  //shape ports over directly.
  function _spatiallyCovered(director, entry, tileSize){
    var loaded = entry.loadedAtReplay || {}, covered = true;
    if(entry.grid){
      var tiles = entry.tiles || {};
      director.heightCache.map.forEach(function(e, id){
        if(!loaded[id]){ covered = false; return; }
        //"Was resident at replay" is not the same as "this entry has a result for it", and
        //only the second is what the fold actually needs. An entry can claim a tile it has
        //no tiles/cov row for — and since a whole-world grid op covers every resident tile,
        //that gap is a defect, not a statement that the layer misses this tile. Believing
        //the claim left the tile reverted to pristine and never re-authored: a
        //full-amplitude step at a tile boundary, which on a 4096 m world lands on the
        //LOD-3 quadrant seam down the middle. Treat it as stale and replay.
        if(e.tile && e.tile.data && !tiles[id]) covered = false;
      });
      return covered;
    }
    var foot = entry.foot; if(!foot) return true;
    director.heightCache.map.forEach(function(e, id){
      if(!covered || loaded[id]) return;
      var t = e.tile, lws = tileSize * Math.pow(2, t.lod);
      var x0 = t.x * lws, x1 = x0 + lws, z0 = t.y * lws, z1 = z0 + lws;
      if(x1 < foot.minX || x0 > foot.maxX || z1 < foot.minZ || z0 > foot.maxZ) return;  //outside footprint
      covered = false;                                 //a new tile entered this layer's footprint
    });
    return covered;
  }

  //Rebuild ONE tile's isolated grid-layer result — base + this layer's resolvable grid
  //deltas at full strength — for a tile the cached result has no entry for. The fold then
  //treats it exactly like a cached lv (it applies blend/opacity/mask itself, which is why
  //opacity 1 is passed here).
  //
  //Stroke ops in the same layer are NOT reconstructed: they journal, so a re-streamed tile
  //already carries them, and re-running the BrushEngine over one tile out of the layer's
  //sequential order would not reproduce a cold replay anyway. Grid deltas are absolute and
  //position-addressed, so applying them alone IS exact — that is the whole reason
  //applyBakeAssetToTile is the single producer for live apply, replay and stream-in.
  //
  //Returns null when nothing resolved, which is the honest answer for a layer whose assets
  //are still loading (_layerResult has already refused to cache such a result).
  function _deriveGridTile(director, layer, ctx, tid, baseData){
    if(!ctx || !baseData) return null;
    var em = director.heightCache.map.get(Number(tid));
    var live = em && em.tile;
    if(!live || !live.data || live.data.length !== baseData.length) return null;

    var scratch = { data: baseData.slice(), width: live.width, height: live.height,
                    x: live.x, y: live.y, lod: live.lod, texture: null };
    var ops = layer.ops || [], applied = 0;
    for(var i = 0; i < ops.length; i++){
      var op = ops[i].op, p = op && op.payload;
      if(!op || !p) continue;
      var asset = null;
      if(op.kind === 'bake' || op.kind === 'smooth') asset = ctx.resolveBake ? ctx.resolveBake(p.bakeId) : null;
      else if(op.kind === 'noise') asset = ctx.resolveNoise ? ctx.resolveNoise(op) : null;
      else if(op.kind === 'transform' && (!p.field || p.field === 'height') && p.deltaId){
        asset = ctx.resolveBake ? ctx.resolveBake(p.deltaId) : null;
      }
      if(!asset || !asset.delta) continue;
      L.LayerReplay.applyBakeAssetToTile(director, scratch, Number(tid), asset, 1);
      applied++;
    }
    return applied ? scratch.data : null;
  }

  //Does this layer carry whole-world grid ops (bake/smooth/noise deltas)? Their replay
  //touches every resident tile, so cached results go stale on any stream-in (see above).
  function _hasGridOps(layer){
    var ops = layer.ops || [];
    for(var i = 0; i < ops.length; i++){
      var o = ops[i].op;
      if(o && (o.kind === 'bake' || o.kind === 'smooth' || o.kind === 'noise')) return true;
    }
    return false;
  }

  //A cached entry is reusable as-is when its op signature is unchanged AND it still covers the
  //loaded terrain (so blend/opacity/mask/visibility/order tweaks and benign panning are hits).
  function _cacheValid(director, entry, sig, tileSize){
    return !!entry && entry.sig === sig && _spatiallyCovered(director, entry, tileSize);
  }

  //Snapshot the touched tiles (coverage keys) out of the live tiles into a fresh map, plus the
  //set of currently-loaded tile ids — the spatial bookkeeping a cached entry carries.
  function _snapshotTouched(director, cov){
    var tiles = {}, loaded = {};
    director.heightCache.map.forEach(function(e, id){ loaded[id] = true; });
    for(var id in cov){
      if(!cov.hasOwnProperty(id)) continue;
      var e = director.heightCache.map.get(Number(id));
      if(e && e.tile && e.tile.data) tiles[id] = e.tile.data.slice();
    }
    return { tiles: tiles, loaded: loaded };
  }

  //--- undo checkpoints ------------------------------------------------------
  //Undo pops the active layer's last op, so its signature SHRINKS — that's neither a cache
  //hit nor a tail-append, so without help _layerResult would full-replay the whole remaining
  //log (the undo wait). But the result at op N−1 is exactly what we computed one stroke ago.
  //So every time _layerResult produces a result we stash that entry in a small per-layer ring
  //keyed by its op-signature; an undo (or a redo back to an already-seen state) then RESTORES
  //the matching entry with ZERO replay. Entries are immutable after creation, so the ring just
  //holds references. Bounded to the most-recent K — deeper undos fall back to replay (rare).
  var _CKPT_MAX = 6;
  function _ckptRing(director, layerId){
    var m = director._layerCkpt || (director._layerCkpt = {});
    return m[layerId] || (m[layerId] = []);
  }
  function _pushCkpt(director, layerId, entry){
    var ring = _ckptRing(director, layerId);
    for(var i = 0; i < ring.length; i++){ if(ring[i].sig === entry.sig){ ring.splice(i, 1); break; } }
    ring.push(entry);
    while(ring.length > _CKPT_MAX) ring.shift();
  }
  //Newest checkpoint whose signature matches AND still spatially covers the loaded terrain
  //(same validity test as the live cache, so a checkpoint from before you swam to a fresh
  //tile inside the footprint is correctly rejected).
  function _findCkpt(director, layerId, sig, tileSize){
    var ring = _ckptRing(director, layerId);
    for(var i = ring.length - 1; i >= 0; i--){
      if(ring[i].sig === sig && _spatiallyCovered(director, ring[i], tileSize)) return ring[i];
    }
    return null;
  }

  //Return { sig, tiles:{id→Float32 absolute height}, cov:{id→Float32 coverage}, foot,
  //loadedAtReplay, opCount } for a layer. Three paths, fastest first:
  //  • cache hit          — signature + spatial coverage both hold → reuse verbatim.
  //  • incremental append  — the op log only GREW at the tail (the painting case) and the cache
  //    still covers the terrain → restore the cached result into live + replay ONLY the new
  //    ops. Because replay is sequential (base→op1→…→opN), appending op N+1 over the cached
  //    base+op1..N is byte-identical to a full replay — so this is exact for every tool, and it
  //    turns each new stroke from O(history) back to O(1).
  //  • full replay         — anything else (delete-op, undo, edit in the middle, new footprint
  //    tile, cold) → reset to base + replay the whole log.
  function _layerResult(self, director, layer, ctx, tileSize){
    var lc = director._layerCache, sig = _layerSig(layer), ops = layer.ops || [];
    var prof = director._compProf;
    var entry = lc[layer.layerId];
    if(_cacheValid(director, entry, sig, tileSize)){ if(prof) prof.paths.push('hit'); return entry; }

    //Undo (or redo back to an already-seen state) rewinds the signature — not an append, so it
    //would full-replay. If we have a checkpoint for this exact sig, restore it: the fold reads
    //entry.tiles/entry.cov (never the live tiles), so making it current is enough — no replay,
    //no tile writes.
    var ck = _findCkpt(director, layer.layerId, sig, tileSize);
    if(ck){ lc[layer.layerId] = ck; if(prof) prof.paths.push('ckpt'); return ck; }

    //Pure tail-append? new sig has the old as a delimiter-terminated prefix (the trailing '.'
    //after each action# makes "1." not a prefix of "12."), and the cache still covers terrain.
    var append = !!entry && entry.sig && sig.length > entry.sig.length
              && sig.lastIndexOf(entry.sig, 0) === 0
              && _spatiallyCovered(director, entry, tileSize);
    if(prof){
      //Classify WHY we're replaying: a same-sig miss == streaming invalidation (a new tile
      //entered the footprint) — the expensive full-replay-on-pan/edit we're hunting.
      var nOps = append ? (ops.length - (entry.opCount || 0)) : ops.length;
      var kind = append ? 'append' : (entry && entry.sig === sig ? 'FULL(stream)' : 'FULL');
      prof.paths.push(kind + ':' + nOps + 'ops');
    }

    self.resetHeightToBase(director);                  //live tiles = base, journal cleared
    director._coverageAccum = {};
    L.LayerReplay.beginReplayScope();
    if(append){
      //Restore the cached layer result (base + old ops) into live, seed its coverage AND
      //its journal snapshot, then replay only the appended tail over it — sequential
      //replay's exact continuation (the tail's journal deltas accumulate on the old ones).
      for(var rid in entry.tiles){
        if(!entry.tiles.hasOwnProperty(rid)) continue;
        var re = director.heightCache.map.get(Number(rid));
        if(re && re.tile && re.tile.data && re.tile.data.length === entry.tiles[rid].length) re.tile.data.set(entry.tiles[rid]);
      }
      for(var cid in entry.cov){ if(entry.cov.hasOwnProperty(cid)) director._coverageAccum[cid] = entry.cov[cid].slice(); }
      _seedJournal(director, entry.journal);
      L.LayerReplay.replay(director, ops.slice(entry.opCount || 0), ctx);
    } else if(ops.length > 1){
      //Full replay — but pause one op short of the tail and checkpoint that boundary.
      //Undo pops exactly one op, so after ANY fallback full replay the next undo of
      //this layer finds sig(N−1) in the ring and restores it with zero replay. Without
      //this, a chain of undos re-replayed the whole (shrinking) log on every press —
      //each Ctrl+Z as slow as the first.
      L.LayerReplay.replay(director, ops.slice(0, ops.length - 1), ctx);
      _pushCkpt(director, layer.layerId, _snapshotEntry(director, layer, ops, ops.length - 1));
      L.LayerReplay.replay(director, ops.slice(ops.length - 1), ctx);
    } else {
      L.LayerReplay.replay(director, ops, ctx);        //live tiles = base + this layer (full)
    }
    var cov = director._coverageAccum; director._coverageAccum = null;

    //The isolated replay just re-recorded every stroke/transform op's LOD-0 deltas into
    //director._heightJournal over the layer's FULL footprint (residency-independent — the
    //journal pass has a snapshot fallback for uncached tiles). Snapshot it per layer: the
    //composite journal is rebuilt from these in _composeJournal, so edits over non-resident
    //regions survive the recompute instead of being rebuilt from resident tiles only.
    //Bake/smooth grid ops never journal — they re-apply from their delta assets at stream-in.
    var jsnap = _snapshotJournal(director);

    var snap = _snapshotTouched(director, cov);
    entry = { sig: sig, tiles: snap.tiles, cov: cov, foot: _layerFootprint(layer), grid: _hasGridOps(layer),
              loadedAtReplay: snap.loaded, opCount: ops.length, journal: jsnap };
    //A grid op whose asset didn't resolve replayed as a no-op, so `entry` is base + the
    //ops that DID resolve — not this layer. It is still returned (the fold has to use
    //something this frame) but it must never be cached: with the signature and the spatial
    //coverage both satisfied it would be a permanent hit, and the bake would stay missing
    //until a prune. See _installEntry for the same rule on the worker path.
    if(L.LayerReplay.unresolvedGrid){
      if(prof) prof.paths.push('UNRESOLVED');
      delete lc[layer.layerId];
      var ring = director._layerCkpt && director._layerCkpt[layer.layerId];
      if(ring) ring.length = 0;              //the split-boundary ckpt above is incomplete too
      return entry;
    }
    lc[layer.layerId] = entry;
    _pushCkpt(director, layer.layerId, entry);
    return entry;
  }

  //Snapshot the in-progress isolated replay as a ckpt entry for the first `count` ops.
  //Coverage is CLONED (the continuing replay keeps mutating the live accumulator arrays
  //in place); tiles/journal snapshots already copy.
  function _snapshotEntry(director, layer, ops, count){
    var head = { ops: ops.slice(0, count) };
    var covLive = director._coverageAccum || {}, cov = {};
    for(var c in covLive){ if(covLive.hasOwnProperty(c)) cov[c] = covLive[c].slice(); }
    var snap = _snapshotTouched(director, cov);
    return { sig: _layerSig(head), tiles: snap.tiles, cov: cov, foot: _layerFootprint(head), grid: _hasGridOps(head),
             loadedAtReplay: snap.loaded, opCount: count, journal: _snapshotJournal(director) };
  }

  //Deep-clone the director's LOD-0 height journal (Map<tileId, {x,y,w,h, vals:Map}>) —
  //the per-layer stroke-delta field captured right after that layer's isolated replay.
  function _snapshotJournal(director){
    var out = new Map();
    director._heightJournal.forEach(function(entry, tid){
      out.set(tid, { x: entry.x, y: entry.y, w: entry.w, h: entry.h, vals: new Map(entry.vals) });
    });
    return out;
  }

  //Seed the live journal from a per-layer snapshot (the append path's starting point).
  function _seedJournal(director, jsnap){
    if(!jsnap) return;
    jsnap.forEach(function(entry, tid){
      entry.vals.forEach(function(delta, texel){
        director.addHeightJournalDelta(Number(tid), entry.x, entry.y, texel, entry.w, entry.h, delta);
      });
    });
  }

  //Rebuild the composite LOD-0 height journal from every visible layer's journal snapshot,
  //scaled by layer opacity (isolated replays run at full strength; the fold plan carries
  //opacity separately). Residency-independent: a snapshot covers the layer's full stroke
  //footprint, so edits over non-resident tiles survive the recompute and land the moment
  //those tiles stream in — the old acc−base rebuild only saw resident LOD-0 tiles and
  //silently dropped everything else (the "LODs missing after a big edit" bug).
  //INVARIANT: the journal carries stroke-class deltas ONLY. Bake/smooth grid ops never
  //journal (LayerReplay._applyBakeDelta bypasses it); they re-apply from their delta
  //assets at tile stream-in (layer-bridge), else stream-in would double-apply them.
  //Approximation: procedural masks and non-add blends aren't modeled here — restreamed
  //tiles compose additively until their next full fold (exact for add/opacity-1 layers,
  //and strictly better than the old revert-to-pristine for the rest).
  function _composeJournal(director, plan, results){
    director._heightJournal.clear();
    for(var k = 0; k < plan.length; k++){
      var res = results[k]; if(!res || !res.journal) continue;
      var op = (plan[k].opacity != null ? plan[k].opacity : 1);
      if(op <= 0) continue;
      res.journal.forEach(function(entry, tid){
        entry.vals.forEach(function(delta, texel){
          director.addHeightJournalDelta(Number(tid), entry.x, entry.y, texel, entry.w, entry.h, delta * op);
        });
      });
    }
  }
})();
