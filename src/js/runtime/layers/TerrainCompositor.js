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
      var vr = (director.mapJson && director.mapJson.bounds && director.mapJson.bounds.verticalRange) || [0, 1];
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
      var results = [], touched = {};
      for(var k = 0; k < plan.length; k++){
        var layer = plan[k];
        if(!layer.ops || !layer.ops.length){ results.push(null); continue; }
        var res = _layerResult(this, director, layer, ctx, tileSize);
        results.push(res);
        for(var ct in res.cov){ if(res.cov.hasOwnProperty(ct)) touched[ct] = true; }
      }
      var _tResolve = PROF ? PROF.now() : 0;

      //2. base = pristine snapshot per touched tile (immutable, held by ref); acc = clone.
      var base = {}, acc = {}, compBase = director._compBase || {};
      for(var tid in touched){
        if(!touched.hasOwnProperty(tid)) continue;
        var bsrc = compBase[tid];
        if(!bsrc){ var em = cache.map.get(Number(tid)); bsrc = em && em.tile && em.tile.data; }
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
          var lv = lvTiles[tid2]; if(!lv) continue;            //this layer didn't touch this tile
          var a = acc[tid2], b = base[tid2]; if(lv.length !== a.length) continue;
          var cb = covTiles[tid2];
          //Procedural mask gates this layer per texel, read from the underlying surface
          //(`a`, the accumulation below) BEFORE this layer writes into it.
          var msk = null;
          if(masked){
            var em2 = cache.map.get(Number(tid2)), t = em2 && em2.tile;
            if(t){
              var spacing = tileSize * Math.pow(2, t.lod) / (t.width > 1 ? (t.width - 1) : 1);
              msk = L.LayerMask.compute(mspec, a, { width: t.width, height: t.height, spacingWorld: spacing, vScale: vScale });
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
        }
      }
      _rebuildJournal(director, acc, base, touched);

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
    }
  };

  //Build a stable signature of a layer's replay inputs. The replay (base + ops) is a pure
  //function of the ordered op-action list — blend/opacity/mask/visibility/order don't enter
  //it — so this string fully determines the cached result.
  function _layerSig(layer){
    var ops = layer.ops || [], s = '';
    for(var i = 0; i < ops.length; i++){ var o = ops[i].op; s += (o && o.action != null ? o.action : '?') + '.'; }
    return s;
  }

  //World-space AABB the layer's dabs cover (each dab = centre ± its op radius). Null when
  //the layer has no dabs. Used to decide which streamed-in tiles could affect this layer.
  function _layerFootprint(layer){
    var ops = layer.ops || [], minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity, any = false;
    for(var i = 0; i < ops.length; i++){
      var op = ops[i].op, p = op && op.payload; if(!p) continue;
      var r = p.radius || 0, dabs = p.dabs || [];
      for(var d = 0; d < dabs.length; d++){
        var dx = dabs[d].worldX, dz = dabs[d].worldZ;
        if(dx == null || dz == null) continue;
        any = true;
        if(dx - r < minX) minX = dx - r;
        if(dx + r > maxX) maxX = dx + r;
        if(dz - r < minZ) minZ = dz - r;
        if(dz + r > maxZ) maxZ = dz + r;
      }
    }
    return any ? { minX: minX, maxX: maxX, minZ: minZ, maxZ: maxZ } : null;
  }

  //True when no tile NEW since the replay (absent from loadedAtReplay) overlaps the layer's
  //footprint — i.e. the cached result still spatially covers the loaded terrain. Panning over
  //empty/already-loaded terrain stays true; a fresh tile inside the painted area makes it
  //false. (Re-streamed/evicted tiles were loaded at replay → not "new" → still covered; they
  //recompose from the journal.) A layer with no dabs (no footprint) is trivially covered.
  function _spatiallyCovered(director, entry, tileSize){
    var foot = entry.foot; if(!foot) return true;
    var loaded = entry.loadedAtReplay || {}, covered = true;
    director.heightCache.map.forEach(function(e, id){
      if(!covered || loaded[id]) return;
      var t = e.tile, lws = tileSize * Math.pow(2, t.lod);
      var x0 = t.x * lws, x1 = x0 + lws, z0 = t.y * lws, z1 = z0 + lws;
      if(x1 < foot.minX || x0 > foot.maxX || z1 < foot.minZ || z0 > foot.maxZ) return;  //outside footprint
      covered = false;                                 //a new tile entered this layer's footprint
    });
    return covered;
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

    self.resetHeightToBase(director);                  //live tiles = base
    director._coverageAccum = {};
    if(append){
      //Restore the cached layer result (base + old ops) into live, seed its coverage, then
      //replay only the appended tail over it — sequential replay's exact continuation.
      for(var rid in entry.tiles){
        if(!entry.tiles.hasOwnProperty(rid)) continue;
        var re = director.heightCache.map.get(Number(rid));
        if(re && re.tile && re.tile.data && re.tile.data.length === entry.tiles[rid].length) re.tile.data.set(entry.tiles[rid]);
      }
      for(var cid in entry.cov){ if(entry.cov.hasOwnProperty(cid)) director._coverageAccum[cid] = entry.cov[cid].slice(); }
      L.LayerReplay.replay(director, ops.slice(entry.opCount || 0), ctx);
    } else {
      L.LayerReplay.replay(director, ops, ctx);        //live tiles = base + this layer (full)
    }
    var cov = director._coverageAccum; director._coverageAccum = null;

    var snap = _snapshotTouched(director, cov);
    entry = { sig: sig, tiles: snap.tiles, cov: cov, foot: _layerFootprint(layer), loadedAtReplay: snap.loaded, opCount: ops.length };
    lc[layer.layerId] = entry;
    _pushCkpt(director, layer.layerId, entry);
    return entry;
  }

  //Rebuild the LOD-0 height journal from the composited delta (acc − base) over the touched
  //tiles so tiles that stream in later get the composite via _applyHeightJournalToTile.
  function _rebuildJournal(director, acc, base, touched){
    var cache = director.heightCache;
    for(var tid in touched){
      if(!touched.hasOwnProperty(tid)) continue;
      var e = cache.map.get(Number(tid)); if(!e || !e.tile) continue;
      var t = e.tile; if(t.lod !== 0) continue;
      var a = acc[tid], b = base[tid]; if(!a || !b) continue;
      var w = t.width, h = t.height;
      for(var i = 0; i < a.length; i++){
        var d = a[i] - b[i];
        if(d > 1e-7 || d < -1e-7) director.addHeightJournalDelta(Number(tid), t.x, t.y, i, w, h, d);
      }
      if(director._modifiedHeightTiles) director._modifiedHeightTiles.add(Number(tid));
    }
  }
})();
