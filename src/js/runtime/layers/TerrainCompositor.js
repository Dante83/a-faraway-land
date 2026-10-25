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
            ALand.runtime.streaming.tileTouched(tile);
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
    //    (see _missingForEntry), so swimming over empty/already-painted terrain keeps the
    //    cache — and when one does load, it is usually REPAIRED in place rather than
    //    replayed (Tier 2, see _repairEntry).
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

      //Which resident tiles does this fold actually CHANGE? A cheap per-tile checksum now, and
      //again after the commit; director._foldChangedTiles is the difference. The editor
      //re-authors those tiles' TEXTURES afterwards: height/slope masks read the height tile,
      //and a texture pass that ran before or during a long fold (it only waits TEX_DEFER_MAX)
      //painted them against the pre-fold ground — on load, a slope-masked stone layer simply
      //missing until the texture layers were re-run (Dante, island-sholes).
      var preSum = {};
      cache.map.forEach(function(e, id){ if(e.tile && e.tile.data) preSum[id] = _tileChecksum(e.tile.data); });

      //Debug profiling (director._texProfile, from the editor's B._debug): split resolve vs
      //fold and record per-layer path (hit/ckpt/append/FULL + op count), so the console
      //pinpoints a streaming-invalidation FULL replay (the large-brush 3s spike). _layerResult
      //writes its path into _compProf.paths.
      var PROF = (director._texProfile && typeof performance !== 'undefined' && performance.now) ? performance : null;
      var _t0 = PROF ? PROF.now() : 0;
      director._compProf = PROF ? { paths: [] } : null;

      //1. Resolve every layer's absolute-height result (cached or replayed) and collect the
      //   union of touched tiles. Empty-op layers contribute nothing.
      //   ABSOLUTE layers (replace/raise/lower) are the exception: they sculpt over the ground
      //   BELOW them, which only exists once the fold reaches them (step 3). Here they only
      //   claim their tiles — footprint ∪ last result's coverage — so acc has rows for them.
      var results = [], touched = {}, anyGrid = false, absFoot = {};
      for(var k = 0; k < plan.length; k++){
        var layer = plan[k];
        if(!layer.ops || !layer.ops.length){ results.push(null); continue; }
        if(_isAbs(layer)){
          results.push(null);
          var ft = absFoot[k] = _footTiles(director, layer, tileSize);
          for(var fk in ft){ if(ft.hasOwnProperty(fk)) touched[fk] = true; }
          if(_hasGridOps(layer)) anyGrid = true;
          continue;
        }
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

      //3. Fold each layer over the touched tiles only, running the fold PROGRAM so isolated
      //   folders composite their layers on their own first (L.foldProgram): 'begin' saves the
      //   accumulator and lets the folder's layers build on a copy of the ground below it;
      //   'end' blends that result back by the folder's opacity × procedural mask (read from
      //   the ground below the folder) × linked mask. No isolating folders → plain layers.
      var groups = plan.groups || null;
      var prog = (groups && L.foldProgram) ? L.foldProgram(plan) : null;
      if(!prog){ prog = []; for(var pk = 0; pk < plan.length; pk++) prog.push({ op: 'layer', k: pk }); }
      var gstack = {};
      for(var pi = 0; pi < prog.length; pi++){
        var ins = prog[pi];
        if(ins.op === 'begin'){
          for(var tb in acc){ if(!acc.hasOwnProperty(tb)) continue;
            (gstack[tb] || (gstack[tb] = [])).push(acc[tb]); acc[tb] = acc[tb].slice(); }
          continue;
        }
        if(ins.op === 'end'){
          _foldGroupEnd(groups[ins.gid] || {}, acc, gstack, cache, ctx, tileSize, vScale, director);
          continue;
        }
        var k2 = ins.k;
        var layer2 = plan[k2];
        if(absFoot[k2]){
          //Sculpt over the ground below: replay this layer over acc as it stands right now.
          results[k2] = _absResult(this, director, layer2, ctx, tileSize, acc, base, absFoot[k2]);
        }
        var res2 = results[k2]; if(!res2) continue;
        var blend = L.normalizeBlend(layer2.blend), op = (layer2.opacity != null ? layer2.opacity : 1);
        var mspec = L.normalizeMask(layer2.mask), masked = L.maskActive(mspec);
        //A linked library mask (layer.maskRef): per-tile weights from the editor (ctx.maskTile,
        //invert/amount already folded in), multiplied with the procedural gate. Its live terrain
        //steps read `a` (the surface below), so it is passed along.
        var rref = (layer2.maskRef && L.maskRefActive && L.maskRefActive(layer2.maskRef) && ctx && ctx.maskTile) ? layer2.maskRef : null;
        //Waterline strengths (layer.aboveWater/belowWater): each texel's change from the ground
        //below is split at sea level and each part scaled. Applied to the change as blended, so
        //it composes with every blend mode, opacity and mask. No sea → the 0 m line.
        var kA = (layer2.aboveWater != null ? layer2.aboveWater : 1), kB = (layer2.belowWater != null ? layer2.belowWater : 1);
        var split = kA !== 1 || kB !== 1;
        var seaN = (director._seaLevelN != null) ? director._seaLevelN : (vScale ? -vr[0] / vScale : 0);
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
          if(!lv && res2.grid) lv = _deriveGridTile(director, layer2, ctx, tid2, absFoot[k2] ? acc[tid2] : base[tid2]);
          if(!lv) continue;
          var a = acc[tid2], b = base[tid2]; if(lv.length !== a.length) continue;
          var cb = covTiles[tid2];
          //Procedural mask gates this layer per texel, read from the underlying surface
          //(`a`, the accumulation below) BEFORE this layer writes into it.
          var msk = null, rmk = null;
          if(masked || rref){
            var em2 = cache.map.get(Number(tid2)), t = em2 && em2.tile;
            if(t && masked){
              var spacing = tileSize * Math.pow(2, t.lod) / (t.width > 1 ? (t.width - 1) : 1);
              msk = L.LayerMask.compute(mspec, a, { width: t.width, height: t.height, spacingWorld: spacing, vScale: vScale, seaLevelN: director._seaLevelN });
            }
            if(t && rref){
              rmk = ctx.maskTile(rref, t, a);          //a live mask reads the ground below, as the rule does
              if(rmk && rmk.length !== a.length) rmk = null;
            }
          }
          for(var i = 0; i < a.length; i++){
            var mw = msk ? msk[i] : 1;
            if(rmk) mw *= rmk[i];
            if(mw <= 0) continue;
            var nv;
            if(blend === 'add'){
              //Add: offset relief. The brush already feathered the delta, so no extra
              //coverage masking — just scale by opacity (and the procedural mask).
              var d = lv[i] - b[i];
              if(d === 0) continue;
              nv = a[i] + d * op * mw;
            } else {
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
              nv = a[i] + (v - a[i]) * c;
            }
            if(split) nv = L.waterlineSplit(a[i], nv, seaN, kA, kB);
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
          ALand.runtime.streaming.tileTouched(em3.tile);
          if(em3.tile.lod === 0 && director._modifiedHeightTiles) director._modifiedHeightTiles.add(Number(tid3));
        }
      }
      _composeJournal(director, plan, results);

      var changed = [];
      cache.map.forEach(function(e, id){
        if(e.tile && e.tile.data && preSum[id] !== _tileChecksum(e.tile.data)) changed.push(id);
      });
      director._foldChangedTiles = changed;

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
    //trigger the recompute the validity rules (_missingForEntry) already demand.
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

    //Does a tile arriving into `entry` need a REPLAY (repair or full), as opposed to a cheap
    //derive (_deriveArrivals)? The editor's stream-in hook uses this: an arrival that only
    //needs deriving doesn't need a fold at all unless the plan has non-add blends/opacity/
    //masks — stream-in composition already IS the derived row.
    arrivalNeedsReplay: function(director, layer, entry, tile, tileSize){
      if(!L.TerrainCompositor.entryStaleForTile(entry, tile, tileSize)) return false;
      return !_arrivalDerivable(director, _entryView(layer, entry), tile, tileSize);
    },
    opResidencyIndependent: function(op, pinLod){ return _opRI(op, pinLod != null ? pinLod : Infinity); },

    //Any layer whose resolve would be a FULL replay costing more than this many
    //dab-units goes to the worker instead of freezing the main thread (see recomputeAsync).
    ASYNC_REPLAY_THRESHOLD: 96,

    //Multiplier on the scoped repair's harvest and scratch regions (see _repairRegion). 1 is
    //the proven extent; the guard suite widens it to 2 and asserts the harvested rows come
    //out byte-identical, which is the empirical confirmation that the footprint sweep really
    //does contain every kernel's reach. Also the knob to reach for if a future tool ever
    //reads outside its own dab bbox and the verify mode starts reporting a divergence.
    REPAIR_REGION_SCALE: 1,

    //Drop ops from a scoped repair's replay when they write to none of the scratch tiles.
    //Safe by construction (see the prefilter in _repairEntry) and the difference between a
    //repair costing what the REGION costs and one costing what the layer's whole painting
    //history costs. The guard suite A/Bs it off and asserts byte-identical rows; it is also
    //the kill switch if that assumption is ever broken.
    REPAIR_OP_PREFILTER: true,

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
          if(!ops.length || _isAbs(layer)) continue;     //absolute layers replay over the ground below, in the fold
          var sig = _layerSig(layer);
          var entry = lc[layer.layerId];
          //Same resolve ladder _layerResult walks, including the scoped repairs — a layer
          //whose only problem is newly-streamed tiles is repaired here (cheap, in-process)
          //and never becomes a worker job at all. Whatever a repair installs, _layerResult
          //picks up as a plain cache hit a moment later.
          if(entry && entry.sig === sig && _covering(director, layer, entry, ctx, tileSize)) continue;
          var ck = _findCkpt(director, layer.layerId, sig);
          if(ck && ck !== entry && _covering(director, layer, ck, ctx, tileSize)) continue;
          var append = !!entry && entry.sig && sig.length > entry.sig.length
                    && sig.lastIndexOf(entry.sig, 0) === 0
                    && !!_covering(director, layer, entry, ctx, tileSize);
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
              absolute: _absFlat(job.layer),
              boundary: plainOps.length > 1,
              onProgress: function(done, total){
                if(opts.onProgress) opts.onProgress(doneBase + (total ? done / total : 1) * job.cost, totalCost);
              }
            }).then(function(res){
              doneBase += job.cost;
              _installEntry(director, job.layer.layerId, plainOps, res, _absFlat(job.layer));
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
      //Scoped repairs FIRST, off-thread: each one turns a layer that would have needed a full
      //worker replay into a plain cache hit for the fold behind it. Whatever declines falls
      //through to classify() and is replayed the old way.
      return _repairAllAsync(director, plan, ctx, tileSize).then(function(){
        return attempt(opts.getPlan ? opts.getPlan() : plan, 4);
      });
    }
  };

  //Scale a change from `from` to `to` separately on each side of the waterline `sea`: the part
  //of the move that lies above sea level by kAbove, the part below by kBelow. Continuous, and
  //it pins the coastline — ground a full-strength layer brought exactly to sea level stays
  //there (its above part is zero), which is what plain opacity can't do: opacity shrinks the
  //whole lift, so every coast the layer raised out of the water sinks back under it.
  L.waterlineSplit = function(from, to, sea, kAbove, kBelow){
    if(to === from) return to;
    var lo = to < from ? to : from, hi = to < from ? from : to;
    var above = hi - (lo > sea ? lo : sea); if(above < 0) above = 0;
    var moved = above * kAbove + ((hi - lo) - above) * kBelow;
    return to > from ? from + moved : from - moved;
  };

  //Close an isolated folder on every touched tile: the folder's composited result G (acc)
  //blends onto the ground below it (popped) by opacity × procedural mask × linked mask. The
  //procedural mask reads the ground BELOW the folder, as a layer's mask reads the ground below
  //the layer.
  function _foldGroupEnd(g, acc, gstack, cache, ctx, tileSize, vScale, director){
    var op = (g.opacity != null ? g.opacity : 1);
    var mspec = L.normalizeMask(g.mask), masked = L.maskActive(mspec);
    var rref = (g.maskRef && L.maskRefActive && L.maskRefActive(g.maskRef) && ctx && ctx.maskTile) ? g.maskRef : null;
    for(var tid in acc){
      if(!acc.hasOwnProperty(tid)) continue;
      var G = acc[tid], st = gstack[tid], below = st && st.length ? st.pop() : null;
      if(!below){ continue; }
      var msk = null, rmk = null;
      if(masked || rref){
        var em = cache.map.get(Number(tid)), t = em && em.tile;
        if(t && masked){
          var spacing = tileSize * Math.pow(2, t.lod) / (t.width > 1 ? (t.width - 1) : 1);
          msk = L.LayerMask.compute(mspec, below, { width: t.width, height: t.height, spacingWorld: spacing, vScale: vScale, seaLevelN: director._seaLevelN });
        }
        if(t && rref){ rmk = ctx.maskTile(rref, t, below); if(rmk && rmk.length !== below.length) rmk = null; }
      }
      for(var i = 0; i < below.length; i++){
        var w = op * (msk ? msk[i] : 1) * (rmk ? rmk[i] : 1);
        if(w <= 0) continue;
        var v = below[i] + (G[i] - below[i]) * (w > 1 ? 1 : w);
        below[i] = v < 0 ? 0 : (v > 1 ? 1 : v);
      }
      acc[tid] = below;
    }
  }

  //Install a worker replay result as this layer's cache entry + ckpt ring entries.
  //`res` = { final, boundary|null, loaded? } from LayerReplayJob.run (journal flattened).
  function _installEntry(director, layerId, plainOps, res, absFlat){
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
      var head = { ops: [], absFlat: !!absFlat };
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

  //Rebuild the journal Map from LayerReplayJob's wire list (heightJournal.toWire shape). The
  //entries come back flagged SHARED: a cached entry's journal is immutable, and final +
  //boundary may hold the same buffer.
  function _unflattenJournal(flat){
    var J = ALand.core.heightJournal.fromWire(flat);
    J.forEach(function(e){ e.shared = true; });
    return J;
  }

  //Build a stable signature of a layer's replay inputs. The replay (base + ops) is a pure
  //function of the ordered op-action list — blend/opacity/mask/visibility/order don't enter
  //it — so this string fully determines the cached result.
  //ONE exception: a layer on an absolute blend whose ops include a level tool replays those
  //differently (flatten sets the level — see flatten.js), so its signature is prefixed 'A|'.
  //A PREFIX, so the tail-append test (old sig a prefix of the new) still holds within a blend,
  //and flipping the blend across add ↔ absolute is a miss → one re-replay. Layers without a
  //level tool keep a blend-free signature: their blend changes stay a pure re-fold.
  function _layerSig(layer){
    var ops = layer.ops || [], s = '';
    for(var i = 0; i < ops.length; i++){ var o = ops[i].op; s += (o && o.action != null ? o.action : '?') + '.'; }
    if(layer.belowSig) s = 'B' + layer.belowSig + '|' + s;
    return (layer.absFlat != null ? layer.absFlat : _absFlat(layer)) ? 'A|' + s : s;
  }
  //Absolute blends (replace/raise/lower) sculpt over the ground below the layer. NOT a layer
  //holding a terrain IMPORT (a region 'bake'): its delta is `imported − pristine`, an absolute
  //height by construction, so it must keep replaying over pristine — over the ground below,
  //two overlapping imports would stack instead of the top one winning.
  function _isAbs(layer){
    if(!layer || !layer.blend || L.normalizeBlend(layer.blend) === 'add') return false;
    var ops = layer.ops || [];
    for(var i = 0; i < ops.length; i++){ var o = ops[i].op; if(o && o.kind === 'bake' && o.payload && o.payload.region) return false; }
    return true;
  }

  //Resident tiles an absolute layer can reach: its footprint (every lod), its last result's
  //coverage, and — for whole-world grid ops (no footprint) — everything. → { tileId: true }.
  function _footTiles(director, layer, tileSize){
    var out = {}, foot = _layerFootprint(layer), whole = !foot && _hasGridOps(layer), TM = ALand.core.tileMath;
    director.heightCache.map.forEach(function(e, id){
      var t = e.tile; if(!t || !t.data) return;
      if(whole){ out[id] = true; return; }
      if(!foot) return;
      var b = TM.tileBounds(t.x, t.y, t.lod || 0, tileSize);
      if(b.maxX >= foot.minX && b.minX <= foot.maxX && b.maxZ >= foot.minZ && b.minZ <= foot.maxZ) out[id] = true;
    });
    var prev = director._layerCache && director._layerCache[layer.layerId];
    if(prev && prev.cov) for(var c in prev.cov){ if(prev.cov.hasOwnProperty(c) && director.heightCache.map.has(Number(c))) out[c] = true; }
    return out;
  }

  //An absolute layer's result over the ground below it (acc, mid-fold). Cached like any layer,
  //but keyed on that ground too (belowSig: a checksum of acc over the layer's tiles), so an edit
  //beneath it re-replays it and a stroke on it is still a cheap tail-append. Tiles its replay
  //reached that no layer below touched join acc here as pristine — which is what is below them.
  function _absResult(self, director, layer, ctx, tileSize, acc, base, foot){
    var below = {}, sig = '';
    var ids = Object.keys(foot).filter(function(id){ return acc.hasOwnProperty(id); }).sort();
    for(var i = 0; i < ids.length; i++){ below[ids[i]] = acc[ids[i]]; sig += ids[i] + ':' + _tileChecksum(acc[ids[i]]) + ','; }
    var view = Object.create(layer); view.belowSig = _hashStr(sig);
    var res = _layerResult(self, director, view, ctx, tileSize, below);
    var compBase = director._compBase || {};
    for(var cid in res.cov){
      if(!res.cov.hasOwnProperty(cid) || acc.hasOwnProperty(cid) || !compBase[cid]) continue;
      base[cid] = compBase[cid]; acc[cid] = compBase[cid].slice();
    }
    return res;
  }
  //Short stable hash of a long signature string (FNV-1a, two lanes) — keeps cache keys small.
  function _hashStr(str){
    var h1 = 0x811c9dc5, h2 = 0x01000193;
    for(var i = 0; i < str.length; i++){
      var c = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 16777619) >>> 0; h2 = Math.imul(h2 + c, 2246822519) >>> 0;
    }
    return h1.toString(36) + h2.toString(36) + str.length.toString(36);
  }
  //Does this plan layer's replay depend on its blend? Absolute blend + a flatten stroke with an
  //absolute target (Height, or the legacy stored `level`).
  function _absFlat(layer){
    if(!layer || !layer.blend || L.normalizeBlend(layer.blend) === 'add') return false;
    var ops = layer.ops || [];
    for(var i = 0; i < ops.length; i++){
      var o = ops[i].op, p = o && o.params;
      if(o && o.kind === 'stroke' && o.toolId === 'flatten' && p &&
         ((p.mode === 'height' && typeof p.levelM === 'number') || typeof p.level === 'number')) return true;
    }
    return false;
  }
  L.TerrainCompositor._absFlat = _absFlat;
  //The replay ctx for one layer: the shared ctx, plus `absolute` when its blend matters.
  function _layerCtx(layer, ctx){
    if(!ctx || !_absFlat(layer)) return ctx;
    var c = Object.create(ctx); c.absolute = true; return c;
  }

  //Union AABB (source ∪ forward-mapped source, padded) of a parametric transform payload —
  //the same corner math as BrushEngine.applySelectionTransform. Null when unresolvable.
  function _transformBounds(p){
    var SM = ALand.runtime.tools && ALand.runtime.tools.SelectionMask;
    if(!SM || !p.selection) return null;
    var sb = SM.bounds(p.selection); if(!sb) return null;
    var px = p.pivotX, pz = p.pivotZ, dx = p.dx || 0, dz = p.dz || 0;
    var ang = p.angle || 0, scl = (p.scale != null ? p.scale : 1);
    var sclX = (p.scaleX != null ? p.scaleX : scl), sclZ = (p.scaleZ != null ? p.scaleZ : scl);
    var ca = Math.cos(ang), sa = Math.sin(ang);
    var minX = sb.minX, maxX = sb.maxX, minZ = sb.minZ, maxZ = sb.maxZ;
    var cs = [[sb.minX, sb.minZ], [sb.maxX, sb.minZ], [sb.maxX, sb.maxZ], [sb.minX, sb.maxZ]];
    for(var i = 0; i < 4; i++){
      var ox = sclX * (cs[i][0] - px), oz = sclZ * (cs[i][1] - pz);
      var fx = px + (ca * ox - sa * oz) + dx, fz = pz + (sa * ox + ca * oz) + dz;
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
      //A Clone stroke also READS the layer at dab + cloneOffset — its source footprint is part
      //of its reach (a tile arriving there changes what it copied).
      var co = (op.kind === 'stroke' && op.toolId === 'stamp') ? p.cloneOffset : null;
      for(var d = 0; d < dabs.length; d++){
        var dx = dabs[d].worldX, dz = dabs[d].worldZ;
        if(dx == null || dz == null) continue;
        grow({ minX: dx - r, maxX: dx + r, minZ: dz - r, maxZ: dz + r });
        if(co) grow({ minX: dx + co.x - r, maxX: dx + co.x + r, minZ: dz + co.z - r, maxZ: dz + co.z + r });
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
  //side's _texWholeWorld.
  //
  //Returns the ids of the resident tiles the entry does NOT cover — which is also the
  //repair target set (see _repairEntry). Empty = the cached result still describes the
  //loaded terrain, i.e. the old boolean _spatiallyCovered, which is now a thin wrapper.
  function _missingForEntry(director, entry, tileSize){
    var out = [];
    if(!entry || !director.heightCache || !director.heightCache.map) return out;
    var loaded = entry.loadedAtReplay || {}, tiles = entry.tiles || {};
    director.heightCache.map.forEach(function(e, id){
      var t = e.tile; if(!t) return;
      if(loaded[id]){
        //"Was resident at replay" is not the same as "this entry has a result for it", and
        //only the second is what the fold actually needs. An entry can claim a tile it has
        //no tiles/cov row for — and since a whole-world grid op covers every resident tile,
        //that gap is a defect, not a statement that the layer misses this tile. Believing
        //the claim left the tile reverted to pristine and never re-authored: a
        //full-amplitude step at a tile boundary, which on a 4096 m world lands on the
        //LOD-3 quadrant seam down the middle. Treat it as stale.
        if(entry.grid && t.data && !tiles[id]) out.push(id);
        return;
      }
      if(L.TerrainCompositor.entryStaleForTile(entry, t, tileSize)) out.push(id);
    });
    return out;
  }

  //--- scoped REPAIR replay (Tier 2) ------------------------------------------------
  //When tiles stream in that a cached entry did not replay over, the entry used to be
  //INVALIDATED — a full replay of the layer's whole op log across every resident tile,
  //~7.7 s of worker time on mountainpeak, once per movement burst. The texture side already
  //moved from invalidate to REPAIR for the identical camera-jump freeze
  //(TextureCompositor._ensureCovers); this is that shape ported over, as the comment above
  //_spatiallyCovered used to promise.
  //
  //Repair = replay the layer over a SCRATCH WORLD holding just the arrived tiles and their
  //neighbourhood, then merge the produced rows + journal deltas back into the entry. What
  //makes that exact rather than merely close is that a brush op's reach is BOUNDED:
  //
  //  • BrushEngine._buildSnapshot builds its read window over exactly [worldX ± radius] —
  //    the dab's own bbox — walking fine→coarse per cell.
  //  • smooth.prepare bakes its blur grid over exactly that same ±radius bbox, edge-clamped,
  //    and value() only bilinear-samples the baked grid.
  //
  //So no tool reads outside its own dab bbox. A dab centred at c writes within r of c and
  //reads within r of c, hence its output at a point p depends on the prior surface at most
  //2r from p, and chains of ops add up. That gives the analytic margin below — one replay,
  //a provable bound, no fixed-point search.
  var REPAIR_MAX_GROWTH_TILES = 4;      //cone-growth cap, in LOD-0 tile widths
  //Scratch-world size caps. A repair is worth doing while the scratch stays a fraction of
  //the resident set; once it approaches it we are doing a full replay with extra steps, so
  //hand back to one. Small worlds (and the guard suite) sit under the floor and always
  //repair — there the whole map IS the region and the fraction test would be meaningless.
  var REPAIR_SCRATCH_FLOOR = 64;        //always allowed, whatever the resident count
  var REPAIR_SCRATCH_FRACTION = 0.5;    //above the floor: must still be under this share
  //Each arrival front costs its own scratch replay, but a compact pass is cheap (tens of ms
  //with the op prefilter on) where a full replay is seconds — so the budget is generous, and
  //the extent of any ONE cluster is what stays bounded.
  var REPAIR_MAX_CLUSTERS = 16;
  var REPAIR_MAX_CLUSTER_SPAN = 4;      //LOD-0 tile widths, per axis

  function _now(){
    return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  }

  //Why a repair declined, into the fold's own profile line (B._debug). A bail is always
  //CORRECT — the caller full-replays — but it is also the thing that makes the "Rebuilding
  //terrain history" overlay appear, so when someone reports that overlay still showing, this
  //is the field that says which limit they hit.
  function _bail(director, why){ _repairLog(director, 'repair-bail:' + why); return null; }

  //Repairs now run BEFORE the fold (off-thread), so director._compProf does not exist yet and
  //pushing into it would drop the line. Log to the console directly when profiling is on, and
  //still append to the profile when we are inside a fold (the sync path).
  function _repairLog(director, msg){
    if(director._compProf) director._compProf.paths.push(msg);
    else if(director._texProfile) console.info('[a-land terrain] ' + msg);
  }

  //The DEPENDENCY CONE of a world region: everything that has to be correct for the region
  //to come out exactly right. Walk the op list BACKWARDS, growing the region by 2·radius for
  //each state-dependent op that writes into it.
  //
  //Walking backwards is what makes this usable. Summing 2r over every state-dependent op in
  //the layer (the obvious reading of the bound) is correct but hopeless: a layer with a
  //dozen smooth strokes anywhere in the world would ask for a cone bigger than the map and
  //never be repairable. An op that writes nothing into the current cone cannot influence it
  //— replay is sequential, so a later op only reads what earlier ops left INSIDE the cone —
  //so distant strokes never widen it, and only a genuine chain marching toward the region
  //does. The cone only grows as we walk back, so an op skipped at step k would also miss the
  //(smaller) cone every later step saw.
  //
  //Additive tools (raise/lower/noise; a Clone with a source is handled above) never grow it: _recordJournalLod0 stores
  //delta = newVal − current, which for them is independent of `current` — precisely why only
  //the state-dependent tools produced the z=2048 tear. Grid ops are position-addressed.
  //
  //Returns null when the layer holds an op whose reach cannot be bounded, or when the cone
  //outgrows the cap → the caller falls back to a full replay.
  //
  //Caveat, deliberately not paid for: the 0..1 clamp on newVal makes even additive tools
  //weakly current-dependent at the very top and bottom of the encoding range. Widening the
  //cone for that would cost every repair; the byte-identity tests and the _verifyRepair
  //debug mode are what would surface it.
  //`backward` false: the TAINT of a region — everything the region's own contents could have
  //corrupted, walking the ops in order. `backward` true: the DEPENDENCY CONE — everything
  //that has to be correct for the region to come out exact, walking them in reverse.
  //
  //Both are the same sweep, because a snapshot-reading op's read window and its write window
  //are the SAME rectangle (BrushEngine._buildSnapshot spans exactly the dab bbox, and
  //smooth.prepare bakes its blur grid over that same bbox). So an op that overlaps the region
  //at all contributes its whole footprint, in either direction, and one that does not touch
  //it contributes nothing.
  //
  //Growing by the footprint UNION rather than inflating the bbox by 2·radius per op is what
  //keeps this usable. Summing 2r over every state-dependent op in the layer — the obvious
  //reading of the bound — is correct but hopeless: a layer with a dozen smooths anywhere in
  //the world would ask for a region bigger than the map and never be repairable. Ops that
  //write nothing into the region cannot influence it (replay is sequential, so a later op
  //only reads what earlier ops left INSIDE the region), so distant strokes never widen it and
  //only a genuine chain marching toward the region does. The region only grows as the sweep
  //proceeds, so an op skipped at step k would also have missed the smaller region every
  //earlier step saw.
  //
  //Additive tools (raise/lower/noise; a Clone with a source is handled above) are skipped entirely: _recordJournalLod0 stores
  //delta = newVal − current, which for them is independent of `current` — precisely why only
  //the state-dependent tools produced the z=2048 tear. Grid ops are position-addressed.
  //
  //Returns null when the layer holds an op whose reach cannot be bounded, or when the region
  //outgrows the cap → the caller falls back to a full replay.
  //
  //Caveat, deliberately not paid for: the 0..1 clamp on newVal makes even additive tools
  //weakly current-dependent at the very top and bottom of the encoding range. Widening the
  //region for that would cost every repair; the byte-identity tests and the _verifyRepair
  //debug mode are what would surface it.
  var _lastBail = null;
  function _bailWhy(why){ _lastBail = why; return null; }
  function _repairRegion(layer, region, backward, tileSize){
    var ops = layer.ops || [], reg = ALand.runtime.tools && ALand.runtime.tools.registry;
    var out = { minX: region.minX, maxX: region.maxX, minZ: region.minZ, maxZ: region.maxZ };
    var cap = REPAIR_MAX_GROWTH_TILES * tileSize;
    var span0X = region.maxX - region.minX, span0Z = region.maxZ - region.minZ;
    for(var n = 0; n < ops.length; n++){
      var i = backward ? (ops.length - 1 - n) : n;
      var op = ops[i].op, p = op && op.payload;
      if(!op || !p) continue;
      if(op.kind === 'transform'){
        if(p.field && p.field !== 'height') continue;      //coverage transform: not our field
        if(!p.deltaId) return _bailWhy('parametric-transform');                //unbounded read
        continue;                                          //frozen delta grid: position-addressed
      }
      if(op.kind !== 'stroke') continue;
      //Clone reads a source footprint elsewhere, through `current` — not a region-local op.
      if(op.toolId === 'stamp' && p.cloneOffset) return _bailWhy('clone-stroke');
      var tool = (reg && reg.get) ? reg.get(op.toolId) : null;
      if(!tool || !tool.needsSnapshot) continue;           //additive → residency-independent
      var foot = _layerFootprint({ ops: [ops[i]] });
      if(!foot) return _bailWhy('unplaceable-stroke');      //a snapshot read with no footprint
      if(foot.maxX < out.minX || foot.minX > out.maxX ||
         foot.maxZ < out.minZ || foot.minZ > out.maxZ) continue;   //no overlap: cannot participate
      if(foot.minX < out.minX) out.minX = foot.minX;
      if(foot.maxX > out.maxX) out.maxX = foot.maxX;
      if(foot.minZ < out.minZ) out.minZ = foot.minZ;
      if(foot.maxZ > out.maxZ) out.maxZ = foot.maxZ;
      if((out.maxX - out.minX) - span0X > 2 * cap || (out.maxZ - out.minZ) - span0Z > 2 * cap) return _bailWhy('region-outgrew-cap');
    }
    return out;
  }

  //Scale a region about its centre (the REPAIR_REGION_SCALE knob; 1 is a no-op).
  function _scaleRegion(R, k){
    if(k === 1) return R;
    var ex = (R.maxX - R.minX) * (k - 1) / 2, ez = (R.maxZ - R.minZ) * (k - 1) / 2;
    return { minX: R.minX - ex, maxX: R.maxX + ex, minZ: R.minZ - ez, maxZ: R.maxZ + ez };
  }

  //Does any individual stroke op in this layer write to this tile?
  //
  //Deliberately per-OP rather than against entry.foot, which is the union AABB of everything
  //the layer ever painted: on a layer touched in a few scattered places that union covers
  //most of the map, so testing against it classifies every arrival as needing a replay and
  //the cheap grid-only path never fires. The per-op test is what lets a burst of arrivals
  //away from the brushwork cost almost nothing.
  function _tileTouchedByStroke(layer, t, tileSize){
    var ops = layer.ops || [];
    for(var i = 0; i < ops.length; i++){
      var op = ops[i].op;
      if(!op || (op.kind !== 'stroke' && op.kind !== 'transform')) continue;
      var foot = _layerFootprint({ ops: [ops[i]] });
      if(!foot) return true;                      //can't place it → assume it reaches
      if(_tileOverlaps(t, tileSize, foot)) return true;
    }
    return false;
  }

  //Does a tile's world AABB overlap a region?
  function _tileOverlaps(t, tileSize, R){
    var lws = tileSize * Math.pow(2, t.lod || 0);
    var x0 = t.x * lws, z0 = t.y * lws;
    return !(x0 + lws < R.minX || x0 > R.maxX || z0 + lws < R.minZ || z0 > R.maxZ);
  }

  //--- repair: PLAN (sync, cheap) then EXECUTE (one replay) then APPLY ---------------
  //Split in three because the replay has to be able to run OFF the main thread. The first cut
  //ran LayerReplayJob in-process, which traded the worker's progress overlay for a frozen tab
  //("Firefox is saying a process is taking a long time") — strictly worse UX even though it
  //was less total work. Planning is pure arithmetic over tile bounds and op footprints, so it
  //stays sync; the single replay it produces goes through ctx.replayAsync exactly like a full
  //replay does; applying is a merge.
  //
  //A movement burst does NOT land one tile — it lands a scatter of them along the whole
  //leading edge of the view, and treating their bounding box as one region makes it span most
  //of the world, which busts the scratch cap and full-replays after all. So arrivals are sorted
  //into two kinds:
  //  • grid-only — outside every stroke footprint, so all they lack is the whole-world grid
  //    deltas, which are position-addressed and therefore exact from the replay with no
  //    neighbourhood at all. On a layer like mountainpeak's erosion bake this is MOST of a
  //    burst.
  //  • stroke — inside a footprint, so they need real neighbourhood. Clustered spatially, each
  //    cluster contributing its own scratch region, rather than one giant region spanning the
  //    empty gaps between separate arrival fronts.
  //Everything then rides ONE replay over the union of those scratch tiles, so a burst costs one
  //worker round-trip rather than one per cluster.
  function _planRepair(director, layer, entry, ctx, tileSize, missing){
    var cache = director.heightCache;
    if(!ctx || !cache || !cache.map) return _bailWhy('no-ctx');

    //Plan the state the ENTRY represents, which is not always what `layer` describes: on the
    //tail-append path the caller passes the NEW (longer) op log while the entry still holds the
    //result of the first opCount ops, and replays the appended tail itself. Replaying the full
    //log here would paint those ops twice on every arrived tile. Same on the checkpoint path
    //after an undo. (Mirrors TextureCompositor._ensureCovers' `view`.)
    var ops = layer.ops || [];
    var view = (entry.opCount != null && entry.opCount < ops.length)
      ? { layerId: layer.layerId, ops: ops.slice(0, entry.opCount) }
      : layer;

    var gridOnly = [], strokey = [], i, j;
    for(i = 0; i < missing.length; i++){
      var e0 = cache.map.get(Number(missing[i])), mt0 = e0 && e0.tile;
      if(!mt0 || !mt0.data) return _bailWhy('arrival-without-data');
      if(entry.grid && !_tileTouchedByStroke(view, mt0, tileSize)) gridOnly.push(missing[i]);
      else strokey.push(missing[i]);
    }

    var groups = _clusterTiles(director, strokey, tileSize);
    if(groups.length > REPAIR_MAX_CLUSTERS) return _bailWhy('too-many-clusters(' + groups.length + ')');

    //Per cluster: R = its tiles' bbox, H = TAINT(R) swept forward (every row the arrival's
    //absence could have falsified — more than the arrived tiles, since a smooth straddling the
    //seam read the fallback ACROSS it and its resident neighbour's journal is wrong too), and
    //S = CONE(H) swept backward (what must be present for H to come out exact). The forward
    //sweep for H is not optional: seeding the backward cone there under-covers by ~0.49 m.
    var scale = L.TerrainCompositor.REPAIR_REGION_SCALE || 1;
    var clusters = [], regionsS = [];
    for(i = 0; i < groups.length; i++){
      var g = groups[i];
      var H = _repairRegion(view, { minX: g.minX, maxX: g.maxX, minZ: g.minZ, maxZ: g.maxZ }, false, tileSize);
      if(!H) return null;                                //_repairRegion set the reason
      H = _scaleRegion(H, scale);
      var S = _repairRegion(view, H, true, tileSize);
      if(!S) return null;
      S = _scaleRegion(S, scale);
      clusters.push({ ids: g.ids, H: H, harvest: {} });
      regionsS.push(S);
    }

    //Union scratch world: every RESIDENT tile overlapping any cluster's S, at every lod, plus
    //the grid-only arrivals themselves. Coarse tiles matter twice over — _buildSnapshot's
    //fine→coarse walk must behave the way it does in the live session, and entry.tiles carries
    //rows at every lod (coverage keys, not just LOD-0). Bases are copies of _compBase where a
    //pre-edit snapshot exists, else the live bytes (pristine by the _onTilePreEdit invariant).
    var compBase = director._compBase || {}, specTiles = [], seen = {}, bail = false;
    var gridSet = {}, gridHarvest = {};
    for(i = 0; i < gridOnly.length; i++) gridSet[gridOnly[i]] = true;
    cache.map.forEach(function(e, id){
      var t = e.tile;
      if(bail || !t || !t.data) return;
      var want = !!gridSet[id];
      for(var k = 0; !want && k < regionsS.length; k++) want = _tileOverlaps(t, tileSize, regionsS[k]);
      if(!want) return;
      var src = compBase[id] || t.data;
      if(src.length !== t.data.length){ bail = true; return; }
      specTiles.push({ id: id, lod: t.lod, x: t.x, y: t.y, width: t.width, height: t.height, data: src.slice() });
      seen[id] = t;
      if(gridSet[id]) gridHarvest[id] = t;
      for(var c = 0; c < clusters.length; c++){
        if(_tileOverlaps(t, tileSize, clusters[c].H)) clusters[c].harvest[id] = t;
      }
    });
    if(bail) return _bailWhy('scratch-base-mismatch');
    if(!specTiles.length) return _bailWhy('empty-scratch');
    if(specTiles.length > REPAIR_SCRATCH_FLOOR &&
       specTiles.length > cache.map.size * REPAIR_SCRATCH_FRACTION){
      return _bailWhy('scratch-too-big(' + specTiles.length + '/' + cache.map.size + ')');
    }

    //Op prefilter. An op whose footprint misses every S writes to no texel we harvest, so it is
    //a genuine no-op here — drop it. This is what keeps a repair proportional to the REGION
    //rather than to the layer's whole painting history.
    //
    //Nothing that survives can read a texel a dropped op should have written: the backward
    //sweep unions in the footprint of every state-dependent op it touches, so any such op
    //overlapping an S has its whole footprint inside that S, and one that overlaps none is
    //dropped too. (Additive ops are NOT unioned into S — they can overlap one and spill outside
    //it. That spill lands on scratch-tile overhang we never harvest, and no surviving reader can
    //reach it, by the same argument.) Grid ops have no dab footprint and are always kept.
    var plain = [];
    for(i = 0; i < view.ops.length; i++){
      var oe = view.ops[i];
      if(L.TerrainCompositor.REPAIR_OP_PREFILTER && oe.op && oe.op.kind === 'stroke'){
        var f = _layerFootprint({ ops: [oe] });
        if(f){
          var hits = false;
          for(j = 0; j < regionsS.length && !hits; j++){
            var S2 = regionsS[j];
            hits = !(f.maxX < S2.minX || f.minX > S2.maxX || f.maxZ < S2.minZ || f.minZ > S2.maxZ);
          }
          if(!hits) continue;
        }
      }
      plain.push(oe.op);
    }

    return { view: view, gridOnly: gridOnly, gridHarvest: gridHarvest, strokey: strokey,
             clusters: clusters, specTiles: specTiles, plain: plain, seen: seen };
  }

  //Greedy spatial clustering of arrived tiles: absorb anything within a tile width of the
  //group's bounds, repeat to a fixed point — but never past REPAIR_MAX_CLUSTER_SPAN.
  //
  //That span cap is load-bearing. A cluster contributes its scratch region from its BOUNDING
  //BOX, and the bbox of a DIAGONAL arrival front is mostly empty: ten tiles stepping across the
  //map merged into one cluster whose box wanted 195 of 341 tiles, so the repair bailed and the
  //full replay ran anyway — the stall that survived the first cut of Tier 2. Several compact
  //clusters are much cheaper than one sprawling one, so cap the extent and let the count rise.
  function _clusterTiles(director, ids, tileSize){
    var boxes = [], i, j;
    for(i = 0; i < ids.length; i++){
      var em = director.heightCache.map.get(Number(ids[i])), t = em && em.tile;
      if(!t) continue;
      var lws = tileSize * Math.pow(2, t.lod || 0);
      boxes.push({ ids: [ids[i]], minX: t.x * lws, maxX: t.x * lws + lws,
                                  minZ: t.y * lws, maxZ: t.y * lws + lws });
    }
    var gap = tileSize, span = REPAIR_MAX_CLUSTER_SPAN * tileSize, merged = true;
    while(merged){
      merged = false;
      for(i = 0; i < boxes.length; i++){
        for(j = i + 1; j < boxes.length; j++){
          var a = boxes[i], b = boxes[j];
          if(a.maxX + gap < b.minX || b.maxX + gap < a.minX ||
             a.maxZ + gap < b.minZ || b.maxZ + gap < a.minZ) continue;
          var nx0 = Math.min(a.minX, b.minX), nx1 = Math.max(a.maxX, b.maxX);
          var nz0 = Math.min(a.minZ, b.minZ), nz1 = Math.max(a.maxZ, b.maxZ);
          if(nx1 - nx0 > span || nz1 - nz0 > span) continue;   //would sprawl — keep them apart
          a.minX = nx0; a.maxX = nx1; a.minZ = nz0; a.maxZ = nz1;
          a.ids = a.ids.concat(b.ids);
          boxes.splice(j, 1); j--; merged = true;
        }
      }
    }
    return boxes;
  }

  //The replay spec a plan turns into — shared by the sync path and ctx.replayAsync.
  function _repairSpec(director, plan, ctx, tileSize, layer){
    var assets = L.LayerReplayJob.collectAssets(plan.plain, ctx);
    return {
      absolute: _absFlat(layer),
      tileSize: tileSize,
      maxLod: director.heightSource ? director.heightSource.maxLod : 0,
      verticalRange: ALand.core.heightEncoding(director.mapJson),
      tiles: plan.specTiles, ops: plan.plain, tips: assets.tips, bakes: assets.bakes
    };
  }

  //Fold one replay snapshot into a NEW entry (entries are immutable and the ckpt ring aliases
  //them) and install it. Grid-only arrivals take their rows whole — no stroke reaches them, so
  //the whole row is authoritative; cluster tiles are spliced inside their own H.
  var _INFINITE = { minX: -Infinity, maxX: Infinity, minZ: -Infinity, maxZ: Infinity };
  function _applyRepair(director, layer, entry, plan, snap, tileSize, ms){
    var out = entry, i;
    _allHarvested = {};
    if(plan.gridOnly.length){
      out = _mergeRepair(out, snap, plan.gridHarvest, plan.gridOnly, _INFINITE, tileSize);
      for(var gk in plan.gridHarvest){ if(plan.gridHarvest.hasOwnProperty(gk)) _allHarvested[gk] = plan.gridHarvest[gk]; }
    }
    for(i = 0; i < plan.clusters.length; i++){
      var c = plan.clusters[i];
      out = _mergeRepair(out, snap, c.harvest, c.ids, c.H, tileSize);
      for(var hk in c.harvest){ if(c.harvest.hasOwnProperty(hk)) _allHarvested[hk] = c.harvest[hk]; }
    }
    if(out === entry) return null;

    //Install eagerly: several paths walk this ladder, and without this the next walk would
    //repair the very same gap all over again.
    (director._layerCache || (director._layerCache = {}))[layer.layerId] = out;
    _pushCkpt(director, layer.layerId, out);            //dedupes by sig: evicts the stale twin
    _repairLog(director, 'repair:' + plan.gridOnly.length + 'grid+' + plan.strokey.length +
      'stroke/' + plan.clusters.length + 'cl/' + plan.specTiles.length + 'scratch of ' +
      director.heightCache.map.size + '/' + ms.toFixed(1) + 'ms');
    if(director._verifyRepair) _verifyRepair(director, plan.view, ctxOf(director), tileSize, out, _allHarvested, ms);
    return out;
  }
  //_verifyRepair needs a ctx to re-resolve assets; the plan carries the one it was built with.
  var _planCtx = null;
  function ctxOf(){ return _planCtx; }

  //Which cached entry, if any, is the repair candidate for this layer — the same ladder
  //_layerResult walks (exact-sig hit, then a matching checkpoint, then a tail-append base).
  //Null means there is nothing to repair FROM and the caller owes a full replay.
  function _repairCandidate(director, layer, sig){
    var lc = director._layerCache || (director._layerCache = {});
    var entry = lc[layer.layerId];
    if(entry && entry.sig === sig) return entry;
    var ck = _findCkpt(director, layer.layerId, sig);
    if(ck) return ck;
    if(entry && entry.sig && sig.length > entry.sig.length && sig.lastIndexOf(entry.sig, 0) === 0) return entry;
    return null;
  }

  //Repair every repairable layer OFF-THREAD, before the synchronous fold runs. This is the
  //whole reason repair is split into plan/execute/apply: doing the replay in process turned a
  //slow-but-async worker job into a frozen tab (Firefox's slow-script dialog), which is a
  //worse trade even though it is less total work. One worker round-trip per layer.
  //
  //Anything that declines is simply left alone — the sync path behind us then resolves it the
  //old way (checkpoint, tail-append, or a full worker replay), so a bail is never a
  //correctness question, only a speed one.
  function _repairAllAsync(director, plan, ctx, tileSize){
    if(!ctx || !ctx.replayAsync) return Promise.resolve(false);
    var chain = Promise.resolve(), any = false;
    plan.forEach(function(layer){
      if(!layer.ops || !layer.ops.length || _isAbs(layer)) return;
      chain = chain.then(function(){
        var sig = _layerSig(layer);
        var cand = _repairCandidate(director, layer, sig);
        if(!cand) return;
        cand = _deriveArrivals(director, layer, cand, ctx, tileSize);
        var missing = _missingForEntry(director, cand, tileSize);
        if(!missing.length) return;                       //already covers the resident set
        _lastBail = null;
        var p = _planRepair(director, layer, cand, ctx, tileSize, missing);
        if(!p){ _bail(director, _lastBail || 'plan-failed'); return; }
        var t0 = _now(), spec = _repairSpec(director, p, ctx, tileSize, layer);
        return ctx.replayAsync({ layerId: layer.layerId, spec: spec }).then(function(res){
          if(!res || !res.final || res.unresolved){ _bail(director, 'unresolved-grid-asset'); return; }
          _planCtx = ctx;
          if(_applyRepair(director, layer, cand, p, res.final, tileSize, _now() - t0)) any = true;
        }, function(err){
          //Worker spawn/serialize failure: leave it to the sync path rather than retry here.
          console.warn('[a-land terrain] scoped repair worker failed — falling back:', err);
        });
      });
    });
    return chain.then(function(){ return any; });
  }

  //Synchronous repair — the no-Worker path (and the Node tests). Same plan, replayed in
  //process. recomputeAsync runs _repairAllAsync first so this does not jank the main thread.
  function _repairEntry(director, layer, entry, ctx, tileSize, missing){
    var JOB = L.LayerReplayJob;
    if(!JOB || !JOB.run) return null;
    var t0 = _now();
    _lastBail = null;
    var plan = _planRepair(director, layer, entry, ctx, tileSize, missing);
    if(!plan) return _bail(director, _lastBail || 'plan-failed');
    var res = JOB.run(_repairSpec(director, plan, ctx, tileSize, layer));
    //Same rule as _installEntry: a replay that couldn't resolve a grid asset is base + nothing,
    //not this layer, and must never be written into a cache entry.
    if(!res || !res.final || res.unresolved) return _bail(director, 'unresolved-grid-asset');
    _planCtx = ctx;
    return _applyRepair(director, layer, entry, plan, res.final, tileSize, _now() - t0);
  }

  //Per-repair tallies the passes above accumulate into: every tile harvested (for the
  //_verifyRepair sweep) and how many scratch tiles were built in total (the number that says
  //whether a repair actually stayed local). Reset by _repairEntry; module-scoped only so the
  //passes don't each have to thread them back out.
  var _allHarvested = {}, _scratchTiles = 0;

  //The texel sub-rectangle of a tile that lies inside a world region, or null when the tile
  //is wholly inside (caller can take the row verbatim) — {full:true} — or wholly outside.
  function _texelWindow(t, tileSize, R){
    var lws = tileSize * Math.pow(2, t.lod || 0), wpp = lws / (t.width > 1 ? t.width - 1 : 1);
    var ox = t.x * lws, oz = t.y * lws;
    var px0 = Math.ceil((R.minX - ox) / wpp), px1 = Math.floor((R.maxX - ox) / wpp);
    var py0 = Math.ceil((R.minZ - oz) / wpp), py1 = Math.floor((R.maxZ - oz) / wpp);
    if(px0 < 0) px0 = 0; if(py0 < 0) py0 = 0;
    if(px1 > t.width - 1) px1 = t.width - 1;
    if(py1 > t.height - 1) py1 = t.height - 1;
    if(px1 < px0 || py1 < py0) return null;
    if(px0 === 0 && py0 === 0 && px1 === t.width - 1 && py1 === t.height - 1) return { full: true };
    return { px0: px0, px1: px1, py0: py0, py1: py1 };
  }

  //Fold a scratch replay's snapshot into a NEW entry. Content inside the harvest region
  //comes from the scratch replay; everything outside keeps the original replay's values.
  //
  //That boundary is per-TEXEL, not per-row, and it has to be: a coarse tile reaches far
  //beyond H (a LOD-4 tile spans the whole world), so the scratch — which only replayed the
  //ops near the region — is authoritative for its H-portion and meaningless for the rest.
  //Swapping such a row wholesale left every lod≥2 ancestor of the arrival 0.2–0.6 m off a
  //cold replay, which is the tear in miniature: coarse tiles are exactly what the CDLOD
  //morph drags its children toward.
  function _mergeRepair(entry, snap, harvest, missing, H, tileSize){
    var tiles = {}, cov = {}, loaded = {}, journal = new Map(), k;
    for(k in entry.tiles){ if(entry.tiles.hasOwnProperty(k)) tiles[k] = entry.tiles[k]; }
    for(k in entry.cov){ if(entry.cov.hasOwnProperty(k)) cov[k] = entry.cov[k]; }
    for(k in entry.loadedAtReplay){ if(entry.loadedAtReplay.hasOwnProperty(k)) loaded[k] = entry.loadedAtReplay[k]; }
    if(entry.journal) entry.journal.forEach(function(v, id){ journal.set(id, v); });

    //Splice the window of `src` into `dst` (a copy of the old row), or take src whole.
    function splice(oldRow, src, t, win){
      if(win.full || !oldRow || oldRow.length !== src.length) return src;
      var out = oldRow.slice();
      for(var py = win.py0; py <= win.py1; py++){
        var rb = py * t.width;
        for(var px = win.px0; px <= win.px1; px++) out[rb + px] = src[rb + px];
      }
      return out;
    }

    var jnew = _unflattenJournal(snap.journal);
    for(var hid in harvest){
      if(!harvest.hasOwnProperty(hid)) continue;
      var t = harvest[hid], win = _texelWindow(t, tileSize, H);
      if(!win) continue;
      if(snap.tiles[hid]) tiles[hid] = splice(entry.tiles[hid], snap.tiles[hid], t, win);
      else if(win.full) delete tiles[hid];      //no op touched it: a real statement, drop the row
      if(snap.cov[hid]) cov[hid] = splice(entry.cov[hid], snap.cov[hid], t, win);
      else if(win.full) delete cov[hid];
      //The journal is LOD-0 only, so coarse harvest ids never match a key here. Replacing
      //(not merging) the deltas is the point: it evicts the inflated residency-fallback
      //values that mis-composed the tile at stream-in. Outside a partial window the old
      //deltas stand, so this splices per texel too.
      var nid = Number(hid), jo = journal.get(nid), jn = jnew.get(nid);
      if(win.full){
        if(jn) journal.set(nid, jn); else journal['delete'](nid);
      } else if(jo || jn){
        //Old deltas outside the window, the scratch's inside it.
        var tmpl = jn || jo, md = jo ? new Float64Array(jo.data) : new Float64Array(tmpl.w * tmpl.h);
        for(var wy = win.py0; wy <= win.py1; wy++){
          var wrb = wy * t.width;
          for(var wx = win.px0; wx <= win.px1; wx++) md[wrb + wx] = jn ? jn.data[wrb + wx] : 0;
        }
        var merged = ALand.core.heightJournal.recount({ x: tmpl.x, y: tmpl.y, w: tmpl.w, h: tmpl.h, data: md, nz: 0, shared: true });
        if(merged.nz) journal.set(nid, merged); else journal['delete'](nid);
      }
    }
    for(var i = 0; i < missing.length; i++) loaded[missing[i]] = true;

    return { sig: entry.sig, tiles: tiles, cov: cov, foot: entry.foot, grid: entry.grid,
             loadedAtReplay: loaded, opCount: entry.opCount, journal: journal };
  }

  //Order-sensitive checksum of a tile's bytes (detects any change for the fold's changed-set).
  function _tileChecksum(d){
    var a = 0, b = 0;
    for(var i = 0; i < d.length; i++){ a += d[i]; b += d[i] * ((i % 251) + 1); }
    return a + ':' + b;
  }

  //--- DERIVE: arrivals that need no replay at all ----------------------------------
  //A tile that streams in after a layer's replay only needs a REPLAY when some op that reaches
  //it reads the surface in a residency-dependent way. Every other op's contribution is already
  //exact in the entry's journal (strokes) or its grid assets (bake/smooth/noise/captured
  //transforms), so the row is just pristine + journal + grids — the same composition stream-in
  //uses — with no BrushEngine, no scratch world and no worker.
  //
  //Residency-INDEPENDENT ops (opResidencyIndependent): additive strokes (raise/lower/noise/
  //stamp — their delta never depended on `current`, bar the 0..1 clamp), neighbourhood strokes
  //whose frozen snapshot lod is pinned resident (snapLod >= director.heightPinLod; see
  //BrushEngine.chooseSnapLod and TerrainDirector.pinCoarseHeight), and every grid op. Before
  //this, a big additive stroke made each arrival inside its bbox plan a replay — and from
  //afar, coarse arrivals can't cluster, so it bailed to a FULL replay on every movement burst:
  //the endless "Rebuilding terrain history".
  //
  //Not modelled: a REPLACE/RAISE/LOWER layer's soft coverage on a derived tile is 1 wherever
  //the row changed (the fold's own no-coverage fallback), so its feathered edge is hard there
  //until the layer next replays.
  var _footCache = (typeof WeakMap !== 'undefined') ? new WeakMap() : null;
  //Keyed by the Operation itself (immutable once filed); plan wrappers are rebuilt per fold.
  function _opFoot(oe){
    var key = oe.op || oe;
    var f = _footCache && _footCache.get(key);
    if(f !== undefined) return f;
    f = _layerFootprint({ ops: [oe] });
    if(_footCache) _footCache.set(key, f);
    return f;
  }
  function _opRI(op, pinLod){
    var p = op.payload || {};
    if(op.kind === 'stroke'){
      if(p.mode && p.mode !== 'geom') return true;
      if(op.toolId === 'stamp' && p.cloneOffset) return false;   //copies whatever was resident at its source
      var reg = ALand.runtime.tools && ALand.runtime.tools.registry;
      var tool = (reg && reg.get) ? reg.get(op.toolId) : null;
      if(!tool || !tool.needsSnapshot) return true;
      return p.snapLod != null && p.snapLod >= pinLod;
    }
    if(op.kind === 'transform') return (p.field && p.field !== 'height') || !!p.deltaId;
    return true;                                      //bake/smooth/noise/clear/…: position-addressed
  }
  //Can tile `t` be derived for this op view (no residency-dependent op reaches it)?
  function _arrivalDerivable(director, view, t, tileSize){
    var ops = view.ops || [], pinLod = (director.heightPinLod != null) ? director.heightPinLod : Infinity;
    var clear = false, grid = false;
    for(var i = 0; i < ops.length; i++){
      var op = ops[i].op; if(!op) continue;
      if(op.kind === 'clear') clear = true;
      if(op.kind === 'bake' || op.kind === 'smooth' || op.kind === 'noise') grid = true;
      if(_opRI(op, pinLod)) continue;
      var f = _opFoot(ops[i]);
      if(!f || _tileOverlaps(t, tileSize, f)) return false;
    }
    //A clear drops the grid deltas painted before it, which the derive (journal + every grid)
    //can't express. Rare: just replay.
    return !(clear && grid);
  }
  //The op view an entry represents (an append base holds only its first opCount ops).
  function _entryView(layer, entry){
    var ops = layer.ops || [];
    return (entry.opCount != null && entry.opCount < ops.length)
      ? { layerId: layer.layerId, ops: ops.slice(0, entry.opCount) } : layer;
  }
  //pristine + the entry's journal + the view's grid assets, for one resident tile.
  function _deriveRow(director, view, entry, ctx, tid, baseData){
    var HJ = ALand.core.heightJournal;
    var em = director.heightCache.map.get(Number(tid)), live = em && em.tile;
    if(!live || !live.data || !baseData || live.data.length !== baseData.length) return null;
    var row = baseData.slice(), W = live.width;
    if(entry.journal && entry.journal.size){
      var res = HJ.filterToTile(HJ.index(HJ.journalSources(entry.journal, W)), live.lod, live.x, live.y, W);
      if(res){
        for(var y = res.y0; y <= res.y1; y++){
          for(var x = res.x0, i = y * W + res.x0; x <= res.x1; x++, i++){
            if(res.sums[i] === 0) continue;
            row[i] += res.sums[i] / res.denom;   //isolated, so unclamped (as the replay that journalled it)
          }
        }
        HJ.release(res);
      }
    }
    var g = _deriveGridTile(director, view, ctx, tid, row);
    return g || row;
  }
  //Fill in every derivable arrival of `entry` and return the (new, installed) entry — or the
  //same entry when there was nothing to derive. The rest is left for the repair/replay ladder.
  function _deriveArrivals(director, layer, entry, ctx, tileSize){
    var missing = _missingForEntry(director, entry, tileSize);
    if(!missing.length) return entry;
    var view = _entryView(layer, entry), compBase = director._compBase || {};
    var cache = director.heightCache, out = null, n = 0;
    for(var i = 0; i < missing.length; i++){
      var id = missing[i], em = cache.map.get(Number(id)), t = em && em.tile;
      if(!t || !t.data || !_arrivalDerivable(director, view, t, tileSize)) continue;
      var base = compBase[id] || t.data;          //pristine by the _onTilePreEdit invariant
      var row = _deriveRow(director, view, entry, ctx, id, base);
      if(!row) continue;
      if(!out){
        out = { sig: entry.sig, tiles: {}, cov: {}, foot: entry.foot, grid: entry.grid, loadedAtReplay: {},
                opCount: entry.opCount, journal: entry.journal };
        var k;
        for(k in entry.tiles){ if(entry.tiles.hasOwnProperty(k)) out.tiles[k] = entry.tiles[k]; }
        for(k in entry.cov){ if(entry.cov.hasOwnProperty(k)) out.cov[k] = entry.cov[k]; }
        for(k in entry.loadedAtReplay){ if(entry.loadedAtReplay.hasOwnProperty(k)) out.loadedAtReplay[k] = true; }
      }
      out.loadedAtReplay[id] = true;
      //Only a tile the layer actually changes gets a row (a replay leaves untouched tiles out
      //of its coverage too). Coverage = 1 where it changed; see the banner.
      var cov = null;
      for(var j = 0; j < row.length; j++){
        if(row[j] !== base[j]){ if(!cov) cov = new Float32Array(row.length); cov[j] = 1; }
      }
      if(cov){ out.tiles[id] = row; out.cov[id] = cov; }
      n++;
    }
    if(!out) return entry;
    (director._layerCache || (director._layerCache = {}))[layer.layerId] = out;
    _pushCkpt(director, layer.layerId, out);
    _repairLog(director, 'derived:' + n);
    return out;
  }

  //Return the entry to use: the original when it already covers the resident set, a repaired
  //replacement when the gap was closable, or null when the caller must replay. This is the
  //single decision point every resolve path routes through (cache hit, checkpoint, append).
  function _covering(director, layer, entry, ctx, tileSize){
    if(!entry) return null;
    entry = _deriveArrivals(director, layer, entry, ctx, tileSize);
    var missing = _missingForEntry(director, entry, tileSize);
    if(!missing.length) return entry;
    return _repairEntry(director, layer, entry, ctx, tileSize, missing);
  }

  //B._debug-gated proof: re-run the SAME op view as a full replay over every resident tile
  //and report how far the repaired rows and journal sit from it. The invariant is 0.00 m.
  function _verifyRepair(director, view, ctx, tileSize, repaired, harvest, repairMs){
    try {
      var JOB = L.LayerReplayJob, compBase = director._compBase || {}, all = [];
      director.heightCache.map.forEach(function(e, id){
        var t = e.tile; if(!t || !t.data) return;
        var src = compBase[id] || t.data;
        all.push({ id: id, lod: t.lod, x: t.x, y: t.y, width: t.width, height: t.height, data: src.slice() });
      });
      var plain = [], i;
      for(i = 0; i < view.ops.length; i++) plain.push(view.ops[i].op);
      var assets = JOB.collectAssets(plain, ctx);
      var vr = ALand.core.heightEncoding(director.mapJson), vScale = (vr[1] - vr[0]) || 1;
      var tF = _now();
      var full = JOB.run({ tileSize: tileSize, maxLod: director.heightSource ? director.heightSource.maxLod : 0,
                           verticalRange: vr, tiles: all, ops: plain, tips: assets.tips, bakes: assets.bakes });
      var fullMs = _now() - tF;
      var jFull = _unflattenJournal(full.final.journal), worstRow = 0, worstId = null, worstJ = 0;
      for(var hid in harvest){
        if(!harvest.hasOwnProperty(hid)) continue;
        var a = repaired.tiles[hid], b = full.final.tiles[hid];
        if(!a !== !b){ worstRow = Infinity; worstId = hid; continue; }
        if(a && b && a.length === b.length){
          for(i = 0; i < a.length; i++){
            var d = Math.abs(a[i] - b[i]);
            if(d > worstRow){ worstRow = d; worstId = hid; }
          }
        }
        var ja = repaired.journal.get(Number(hid)), jb = jFull.get(Number(hid));
        if(ja || jb){
          var nj = (ja || jb).data.length;
          for(var kk = 0; kk < nj; kk++){
            var dj = Math.abs((ja ? ja.data[kk] : 0) - (jb ? jb.data[kk] : 0));
            if(dj > worstJ) worstJ = dj;
          }
        }
      }
      console.info('[a-land terrain] repair verify: rows Δ' + (worstRow * vScale).toFixed(4) +
        ' m' + (worstId != null ? ' @' + worstId : '') + ', journal Δ' + (worstJ * vScale).toFixed(4) +
        ' m; repair ' + repairMs.toFixed(1) + 'ms vs full ' + fullMs.toFixed(1) + 'ms');
    } catch(err){
      console.warn('[a-land terrain] repair verify failed', err);
    }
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
      L.LayerReplay.applyBakeAssetToTile(director, scratch, Number(tid), asset, 1, true);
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
  //Newest checkpoint whose signature matches. Spatial coverage is no longer a match
  //criterion — a checkpoint that is behind on tiles gets REPAIRED by the caller (_covering),
  //so swimming to a fresh tile inside the footprint no longer costs an undo a full replay.
  //Mirrors TextureCompositor._findTexCkpt.
  function _findCkpt(director, layerId, sig){
    var ring = _ckptRing(director, layerId);
    for(var i = ring.length - 1; i >= 0; i--){
      if(ring[i].sig === sig) return ring[i];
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
  function _layerResult(self, director, layer, ctx, tileSize, below){
    var lc = director._layerCache, sig = _layerSig(layer), ops = layer.ops || [];
    //Over a ground below (absolute layers), a cached result is only as good as the tiles it was
    //replayed over: no scoped repair or derive — both rebuild from PRISTINE.
    var cover = below ? function(e){ return (e && !_missingForEntry(director, e, tileSize).length) ? e : null; }
                      : function(e){ return _covering(director, layer, e, ctx, tileSize); };
    var prof = director._compProf;
    var entry = lc[layer.layerId];
    //Cache hit — possibly only AFTER a scoped repair of the tiles that streamed in since the
    //replay. `hit === entry` means it already covered them.
    var hit = (entry && entry.sig === sig) ? cover(entry) : null;
    if(hit){ lc[layer.layerId] = hit; if(prof) prof.paths.push(hit === entry ? 'hit' : 'repaired'); return hit; }

    //Undo (or redo back to an already-seen state) rewinds the signature — not an append, so it
    //would full-replay. If we have a checkpoint for this exact sig, restore it: the fold reads
    //entry.tiles/entry.cov (never the live tiles), so making it current is enough — no replay,
    //no tile writes. Checkpoints are matched on signature alone and REPAIRED if they're behind
    //on tiles, which also fixes "undo right after a stream-in falls back to a full replay".
    //`ck !== entry` because the ring aliases the live entry: if the hit above already failed to
    //repair, re-testing the same object just repeats the work and fails again.
    var ck = _findCkpt(director, layer.layerId, sig);
    if(ck && ck !== entry){
      var ckFixed = cover(ck);
      if(ckFixed){ lc[layer.layerId] = ckFixed; if(prof) prof.paths.push(ckFixed === ck ? 'ckpt' : 'ckpt+repaired'); return ckFixed; }
    }

    //Pure tail-append? new sig has the old as a delimiter-terminated prefix (the trailing '.'
    //after each action# makes "1." not a prefix of "12."), and the cache still covers terrain
    //— repairing it first so a stream-in mid-painting doesn't demote the append into a full
    //replay. `entry` is rebound to the repaired object: the seeding below reads its rows.
    var append = false;
    if(entry && entry.sig && sig.length > entry.sig.length && sig.lastIndexOf(entry.sig, 0) === 0){
      var base = cover(entry);
      if(base){ entry = lc[layer.layerId] = base; append = true; }
    }
    if(prof){
      //Classify WHY we're replaying: a same-sig miss == streaming invalidation (a new tile
      //entered the footprint) — the expensive full-replay-on-pan/edit we're hunting.
      var nOps = append ? (ops.length - (entry.opCount || 0)) : ops.length;
      var kind = append ? 'append' : (entry && entry.sig === sig ? 'FULL(stream)' : 'FULL');
      prof.paths.push(kind + ':' + nOps + 'ops');
    }

    self.resetHeightToBase(director);                  //live tiles = base, journal cleared
    director._coverageAccum = {};
    ctx = _layerCtx(layer, ctx);                       //absolute blend: level tools set the level
    if(below){
      //The replay's starting surface is the ground below this layer, not pristine.
      for(var bid in below){
        if(!below.hasOwnProperty(bid)) continue;
        var bt = director.heightCache.map.get(Number(bid));
        if(bt && bt.tile && bt.tile.data && bt.tile.data.length === below[bid].length) bt.tile.data.set(below[bid]);
      }
    }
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
    var head = { ops: ops.slice(0, count), absFlat: _absFlat(layer), belowSig: layer.belowSig };
    var covLive = director._coverageAccum || {}, cov = {};
    for(var c in covLive){ if(covLive.hasOwnProperty(c)) cov[c] = covLive[c].slice(); }
    var snap = _snapshotTouched(director, cov);
    return { sig: _layerSig(head), tiles: snap.tiles, cov: cov, foot: _layerFootprint(head), grid: _hasGridOps(head),
             loadedAtReplay: snap.loaded, opCount: count, journal: _snapshotJournal(director) };
  }

  //Freeze the director's LOD-0 height journal — the per-layer stroke-delta field captured
  //right after that layer's isolated replay. Copy-on-write: O(tiles), not O(texels) (a deep
  //clone here, per stroke, per checkpoint, was the per-stroke slowdown that grew with
  //everything ever painted).
  function _snapshotJournal(director){
    return ALand.core.heightJournal.snapshot(director._heightJournal);
  }

  //Seed the live journal from a per-layer snapshot (the append path's starting point). The
  //live journal is empty here (resetHeightToBase cleared it), so seeding == sharing.
  function _seedJournal(director, jsnap){
    if(!jsnap) return;
    ALand.core.heightJournal.addScaled(director._heightJournal, jsnap, 1);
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
    var HJ = ALand.core.heightJournal;
    //Same inputs as last time (the same immutable per-layer journals at the same opacities)
    //→ re-seed the composite built then, by reference. A residency fold over unchanged layers
    //used to re-add every painted texel of every layer, every time.
    var key = [], k;
    for(k = 0; k < plan.length; k++){
      var r0 = results[k];
      key.push(r0 && r0.journal ? r0.journal : null, plan[k].opacity != null ? plan[k].opacity : 1);
    }
    var last = director._composedJournalKey, same = !!(last && last.length === key.length && director._composedJournal);
    for(k = 0; same && k < key.length; k++) if(last[k] !== key[k]) same = false;
    if(!same){
      var comp = new Map();
      for(k = 0; k < plan.length; k++){
        var res = results[k]; if(!res || !res.journal) continue;
        var op = (plan[k].opacity != null ? plan[k].opacity : 1);
        if(op <= 0) continue;
        HJ.addScaled(comp, res.journal, op);
      }
      director._composedJournal = HJ.snapshot(comp);
      director._composedJournalKey = key;
    }
    HJ.seed(director._heightJournal, director._composedJournal);
  }
})();
