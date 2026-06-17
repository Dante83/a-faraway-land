//TextureCompositor — folds the texture layer stack into the live splat tiles.
//
//Model (mirrors TerrainCompositor): the displayed material mix is the deterministic
//replay of every VISIBLE texture layer's coverage strokes, bottom-to-top, over a
//full-coverage base. That makes the splat a pure function of the op logs — hiding a
//layer, changing its opacity/mask, or deleting a stroke all just trigger a recompute.
//
//Each layer owns a COVERAGE field (where + how much its material shows), painted by
//the same BrushEngine the terrain uses (see CoverageField). The compositor replays
//each layer's coverage, then OVER-composites the layers per texel (top wins, feathered
//by coverage × opacity × procedural mask), assigns each layer to a splat channel by
//fold order, NORMALIZES across channels, and writes the two RGBA splat tiles itself —
//so painting needs no GPU readback. Consequence (same as terrain): the op log is truth;
//the baked splat tiles on disk are runtime OUTPUT, not decomposed back into layers.
//
//Eight channels: fold-order index 0..3 → splat tile R,G,B,A; 4..7 → splat2 R,G,B,A.
//
//Classic ES5. Operates on a director; the editor's layer-bridge supplies the plan.

ALand.runtime = ALand.runtime || {};
ALand.runtime.layers = ALand.runtime.layers || {};

(function(){
  var L = ALand.runtime.layers;
  var CHANS = ['r', 'g', 'b', 'a', 'r2', 'g2', 'b2', 'a2'];

  //Coverage deposit kernel — eases toward full coverage (deposit) or toward 0
  //(erase, when the stroke was inverted). The Paint-mode tool the stroke was drawn
  //with (op.toolId) selects which kernel _replayCoverage runs (see below):
  //  brush  → COVER deposit      eraser → COVER erase (sign forced negative)
  //  bucket → flood-fill to 1    blur   → the shared `smooth` kernel (neighbour avg)
  var COVER = {
    id: 'cover',
    value: function(ctx){
      var w = ctx.strength * ctx.falloff;
      if(w <= 0) return ctx.current;
      if(ctx.sign < 0) return ctx.current * (1 - w);     //erase toward 0
      return ctx.current + (1 - ctx.current) * w;        //deposit toward 1
    }
  };

  L.TextureCompositor = {
    //Recompute. `plan` is bottom-to-top:
    //  [{ layerId, materialId, tiling, isBase, blend, opacity, mask, ops:[{op}] }]
    //ctx supplies resolveTip(tipId) for imported brush tips (same as terrain replay).
    //opts.tileIds (optional) restricts authoring to those tiles — the dirty-region fast
    //path for stream-in: a freshly loaded tile only needs ITSELF re-authored, not the
    //whole screen (re-folding every loaded tile per region crossing is the stall). When
    //omitted, every loaded splat tile is authored (paint / mask / material / visibility).
    recompute: function(director, plan, ctx, opts){
      if(!director || !director._ready) return;
      var splatCache = director.splatCache;
      if(!splatCache || !splatCache.map) return;
      var lib = director.materialLibrary;
      if(!lib || !lib.ready) return;            //materials not loaded yet — retried on next trigger

      var tileSize = director.heightSource ? director.heightSource.tileSize : 256;

      //Only layers whose material resolves to a real library index can be rendered. A
      //layer with no material assigned (or one missing from the library) would otherwise
      //take splat weight the shader can't paint — and the shader normalizes over ALL
      //channel weights, so that dead weight scales the valid layers toward black (and at
      //full coverage the fragment falls back to u_fallbackColor). Drop such layers from
      //BOTH the fold and the channel map (kept in lockstep, channel = fold index) so an
      //unassigned layer is simply transparent: the layers below show through, which is
      //what "no material yet" should look like.
      var effPlan = [];
      for(var ep = 0; ep < plan.length && effPlan.length < CHANS.length; ep++){
        var emid = plan[ep].materialId;
        if(emid != null && lib.getIndex(emid) !== undefined) effPlan.push(plan[ep]);
      }
      var nLayers = effPlan.length;

      //1. Resolve each layer's painted coverage (cached or replayed — see _layerCoverage).
      //   Base + procedural-fill layers carry no painted buffer (their coverage is
      //   synthesized in the fold), so skip the replay.
      var layerCov = [];
      for(var k = 0; k < nLayers; k++){
        layerCov.push((effPlan[k].isBase || effPlan[k].fill) ? null : _layerCoverage(director, effPlan[k], ctx, tileSize));
      }

      //2. Author the target splat tiles from the folded coverage. Scoped to opts.tileIds
      //   when given (only loaded ones), else every loaded tile.
      var vr = (director.mapJson && director.mapJson.bounds && director.mapJson.bounds.verticalRange) || [0, 1];
      var vScale = vr[1] - vr[0];
      var ids = [];
      if(opts && opts.tileIds){
        for(var s = 0; s < opts.tileIds.length; s++){ if(splatCache.map.has(opts.tileIds[s])) ids.push(opts.tileIds[s]); }
      } else {
        splatCache.map.forEach(function(e, id){ ids.push(id); });
      }
      for(var t = 0; t < ids.length; t++){
        _authorTile(director, ids[t], effPlan, layerCov, nLayers, tileSize, vScale);
      }

      //3. Push channel→material maps so the shader indexes the right PBR layer, and
      //   re-bind the (possibly newly-swapped) splat textures onto every live patch.
      _applyChannelMaps(director, effPlan, nLayers, lib);
      if(director.refreshSplatBindings) director.refreshSplatBindings();

      //4. Drop cache/checkpoint entries for layers no longer folded (deleted/hidden/
      //   material-cleared). Pruned against the FULL plan so a still-present layer that's
      //   only temporarily unrenderable keeps its cached coverage.
      _pruneTexCache(director, plan);
    },

    //Pure fold (no THREE / director) — testable in isolation. `layers` is bottom-to-top:
    //  [{ isBase:bool, fill:bool, coverage:Float32|null, opacity, mask:Float32|null }]
    //Per-texel alpha = coverage × opacity × mask, where coverage is:
    //  • isBase → 1 unconditionally (the floor; mask ignored),
    //  • fill   → 1 gated by the mask (auto-texture: material wherever the mask says),
    //  • else   → the painted coverage buffer (0 where this tile has none).
    //`n` = texel count. Returns { splat:Uint8(n*4), splat2:Uint8(n*4) } of normalized
    //weights, channel = fold index (0..3 → splat, 4..7 → splat2).
    foldTile: function(layers, n){
      var nLayers = Math.min(layers.length, CHANS.length);
      var splat = new Uint8Array(n * 4), splat2 = new Uint8Array(n * 4);
      var weights = new Float32Array(CHANS.length);
      for(var i = 0; i < n; i++){
        for(var c = 0; c < CHANS.length; c++) weights[c] = 0;
        var remaining = 1;
        for(var k = nLayers - 1; k >= 0; k--){    //top → bottom (painter's over)
          var lay = layers[k];
          var op = (lay.opacity != null ? lay.opacity : 1);
          var a;
          if(lay.isBase){
            a = op;                                //unconditional floor
          } else {
            a = (lay.fill ? 1 : (lay.coverage ? (lay.coverage[i] || 0) : 0)) * op;
            if(lay.mask) a *= lay.mask[i];
          }
          if(a <= 0) continue;
          if(a > 1) a = 1;
          var add = remaining * a;
          weights[k] += add;
          remaining -= add;
          if(remaining <= 0.0001) break;
        }
        var sum = 0;
        for(var c2 = 0; c2 < CHANS.length; c2++) sum += weights[c2];
        var inv = sum > 0.0001 ? 1 / sum : 0;
        var o = i * 4;
        splat[o]      = (weights[0] * inv * 255 + 0.5) | 0;
        splat[o + 1]  = (weights[1] * inv * 255 + 0.5) | 0;
        splat[o + 2]  = (weights[2] * inv * 255 + 0.5) | 0;
        splat[o + 3]  = (weights[3] * inv * 255 + 0.5) | 0;
        splat2[o]     = (weights[4] * inv * 255 + 0.5) | 0;
        splat2[o + 1] = (weights[5] * inv * 255 + 0.5) | 0;
        splat2[o + 2] = (weights[6] * inv * 255 + 0.5) | 0;
        splat2[o + 3] = (weights[7] * inv * 255 + 0.5) | 0;
      }
      return { splat: splat, splat2: splat2 };
    }
  };

  //Bucket flood-fill: set this layer's coverage to `level` across EVERY loaded splat
  //tile (allocating a coverage buffer mirroring each, as CoverageField would). Applied
  //in op order, so later erase/brush strokes cut into the fill; a tile that streams in
  //after a bucket op still primes here on the re-author replay (splatCache holds it).
  function _primeCoverage(director, store, level){
    director.splatCache.map.forEach(function(e, id){
      var splat = e.tile; if(!splat) return;            //map value is {tile,lastUsed}, not the tile
      var t = store.tiles[id];
      if(!t){
        t = {
          data: new Float32Array(splat.width * splat.height),
          width: splat.width, height: splat.height,
          x: splat.x, y: splat.y, lod: splat.lod,
          texture: { needsUpdate: false }
        };
        store.tiles[id] = t;
      }
      var data = t.data;
      for(var i = 0; i < data.length; i++) data[i] = level;
    });
  }

  //Replay a layer's coverage strokes into a per-tile coverage store, through the real
  //BrushEngine (so hardness/squareness/imported tips match what was painted). The Paint
  //tool each stroke was drawn with (op.toolId) picks the kernel:
  //  bucket → flood-fill to 1 (no dabs);  eraser → COVER erase;  brush → COVER deposit;
  //  blur/smudge → the shared height `smooth` kernel (it's field-agnostic — neighbours
  //  come from the BrushEngine snapshot, so it averages coverage just as well as height).
  //Unknown/legacy toolIds (e.g. a sculpt tool recorded before texture painting moved
  //onto the Paint tools) fall back to COVER deposit, preserving existing coverage.
  //`store` (default fresh) and `startOp` (default 0) let _layerCoverage continue a
  //restored store for the incremental tail-append. Returns store.tiles: id → {data,…}.
  function _replayCoverage(director, layer, ctx, store, startOp){
    store = store || { tiles: {} };
    var ops = layer.ops || [];
    var smooth = ALand.runtime.tools.registry.get('smooth');
    for(var i = (startOp || 0); i < ops.length; i++){
      var op = ops[i].op;
      if(!op || op.kind !== 'stroke') continue;
      var toolId = op.toolId;
      if(toolId === 'bucket'){ _primeCoverage(director, store, 1); continue; }
      var p = op.payload || {};
      var blur = (toolId === 'blur' || toolId === 'smudge') && smooth;
      var kernel = blur ? smooth : COVER;
      //Eraser erases (sign -1); Shift (payload.invert) flips it back to deposit. Brush
      //deposits; Shift flips it to erase. Blur ignores sign.
      var invert = (toolId === 'eraser') ? !p.invert : !!p.invert;
      var dabs = p.dabs || [];
      var tip = (ctx && ctx.resolveTip) ? ctx.resolveTip(p.tipId) : null;
      for(var d = 0; d < dabs.length; d++){
        director.paintStroke({
          tool: kernel,
          field: new ALand.runtime.tools.CoverageField(director, store),
          worldX: dabs[d].worldX, worldZ: dabs[d].worldZ,
          radius: p.radius,
          strength: (p.strength != null ? p.strength : 1),
          invert: invert,
          params: blur ? { passes: 4 } : {},
          hardness: p.hardness || 0,
          squareness: p.squareness || 0,
          tip: tip || null,
          tipRotation: dabs[d].rotation || 0
        });
      }
    }
    return store.tiles;
  }

  //--- per-layer coverage cache (Tier-1 perf; mirrors TerrainCompositor) ---------
  //A layer's coverage replay (its dab list, fed through the BrushEngine) is a pure
  //function of its ordered op log — NOT of opacity/mask/material/tiling/visibility/order,
  //all of which enter only at fold time (foldTile + _authorTile's mask compute). So we
  //cache each layer's coverage tiles keyed by its op signature: a mask-slider drag or a
  //material swap then re-folds with ZERO replays (the common case now that texture layers
  //have a mask UI). Only a layer whose ops actually changed pays a replay — and painting a
  //new stroke replays just the appended op (tail-append), not the whole history.

  //Ordered op-action signature, '.'-delimited so "1." isn't a prefix of "12.".
  function _texSig(layer){
    var ops = layer.ops || [], s = '';
    for(var i = 0; i < ops.length; i++){ var o = ops[i].op; s += (o && o.action != null ? o.action : '?') + '.'; }
    return s;
  }

  //True if any op is a bucket flood-fill — those touch EVERY loaded tile, so the entry
  //must re-replay whenever any new tile streams in (a per-dab footprint can't express that).
  function _texHasBucket(layer){
    var ops = layer.ops || [];
    for(var i = 0; i < ops.length; i++){ var o = ops[i].op; if(o && o.toolId === 'bucket') return true; }
    return false;
  }

  //World-space AABB the layer's dabs cover (centre ± op radius), or null when it has none.
  function _texFootprint(layer){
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

  //Currently-loaded splat tile id set (the spatial bookkeeping a cached entry carries).
  function _loadedSplatSet(director){
    var loaded = {};
    director.splatCache.map.forEach(function(e, id){ loaded[id] = true; });
    return loaded;
  }

  //True when no splat tile NEW since the replay (absent from loadedAtReplay) overlaps the
  //layer's footprint — i.e. the cached coverage still spatially covers the loaded terrain.
  //A bucket layer touches every tile, so ANY new tile breaks coverage; a no-dab/no-bucket
  //layer is trivially covered. (Evicted+re-streamed tiles were loaded at replay → not new.)
  function _texCovered(director, entry, tileSize){
    if(!entry.hasBucket && !entry.foot) return true;
    var foot = entry.foot, loaded = entry.loadedAtReplay || {}, covered = true;
    director.splatCache.map.forEach(function(e, id){
      if(!covered || loaded[id]) return;
      if(entry.hasBucket){ covered = false; return; }
      var t = e.tile, lws = tileSize * Math.pow(2, t.lod);
      var x0 = t.x * lws, x1 = x0 + lws, z0 = t.y * lws, z1 = z0 + lws;
      if(x1 < foot.minX || x0 > foot.maxX || z1 < foot.minZ || z0 > foot.maxZ) return;  //outside footprint
      covered = false;                                  //a new tile entered this layer's footprint
    });
    return covered;
  }

  function _texCacheValid(director, entry, sig, tileSize){
    return !!entry && entry.sig === sig && _texCovered(director, entry, tileSize);
  }

  //Deep-clone a coverage store map (so a restored entry isn't mutated by the tail replay).
  function _cloneTiles(tiles){
    var out = {};
    for(var id in tiles){
      if(!tiles.hasOwnProperty(id)) continue;
      var s = tiles[id];
      out[id] = { data: s.data.slice(), width: s.width, height: s.height, x: s.x, y: s.y, lod: s.lod, texture: { needsUpdate: false } };
    }
    return out;
  }

  //--- undo checkpoints (mirror TerrainCompositor) -------------------------------
  //Undo pops the active layer's tail op → its signature SHRINKS, which is neither a cache
  //hit nor a tail-append, so without help we'd full-replay the remaining log (the undo
  //wait). But the result at op N−1 is what we computed one stroke ago. So every entry is
  //also pushed into a small per-layer ring keyed by signature; undo (or redo back to a
  //seen state) then restores it with zero replay.
  var _CKPT_MAX = 6;
  function _texCkptRing(director, layerId){
    var m = director._texLayerCkpt || (director._texLayerCkpt = {});
    return m[layerId] || (m[layerId] = []);
  }
  function _pushTexCkpt(director, layerId, entry){
    var ring = _texCkptRing(director, layerId);
    for(var i = 0; i < ring.length; i++){ if(ring[i].sig === entry.sig){ ring.splice(i, 1); break; } }
    ring.push(entry);
    while(ring.length > _CKPT_MAX) ring.shift();
  }
  function _findTexCkpt(director, layerId, sig, tileSize){
    var ring = _texCkptRing(director, layerId);
    for(var i = ring.length - 1; i >= 0; i--){
      if(ring[i].sig === sig && _texCovered(director, ring[i], tileSize)) return ring[i];
    }
    return null;
  }

  //Resolve a layer's coverage tiles (cached or replayed). Three paths, fastest first:
  //  • cache hit       — signature + spatial coverage hold → reuse verbatim (zero replay).
  //  • checkpoint      — undo/redo to a seen signature → restore that entry (zero replay).
  //  • tail-append     — op log only GREW at the tail (painting) and the cache still covers
  //    the terrain → clone the cached tiles and replay ONLY the new ops over them. Coverage
  //    replay is sequential+accumulative, so this is byte-identical to a full replay.
  //  • full replay     — anything else (delete-op, mid-edit, new footprint tile, cold).
  //Returns store.tiles (id → coverage tile).
  function _layerCoverage(director, layer, ctx, tileSize){
    var lc = director._texLayerCache || (director._texLayerCache = {});
    var sig = _texSig(layer), ops = layer.ops || [];
    var entry = lc[layer.layerId];
    if(_texCacheValid(director, entry, sig, tileSize)) return entry.tiles;

    var ck = _findTexCkpt(director, layer.layerId, sig, tileSize);
    if(ck){ lc[layer.layerId] = ck; return ck.tiles; }

    var append = !!entry && entry.sig && sig.length > entry.sig.length
              && sig.lastIndexOf(entry.sig, 0) === 0
              && _texCovered(director, entry, tileSize);

    var store = { tiles: append ? _cloneTiles(entry.tiles) : {} };
    _replayCoverage(director, layer, ctx, store, append ? (entry.opCount || 0) : 0);

    entry = {
      sig: sig, tiles: store.tiles, opCount: ops.length,
      foot: _texFootprint(layer), hasBucket: _texHasBucket(layer),
      loadedAtReplay: _loadedSplatSet(director)
    };
    lc[layer.layerId] = entry;
    _pushTexCkpt(director, layer.layerId, entry);
    return entry.tiles;
  }

  //Drop cache + checkpoint entries for layers no longer painted in the plan.
  function _pruneTexCache(director, plan){
    var live = {};
    for(var p = 0; p < plan.length; p++) live[plan[p].layerId] = true;
    var lc = director._texLayerCache;
    if(lc){ for(var a in lc){ if(lc.hasOwnProperty(a) && !live[a]) delete lc[a]; } }
    var ck = director._texLayerCkpt;
    if(ck){ for(var b in ck){ if(ck.hasOwnProperty(b) && !live[b]) delete ck[b]; } }
  }

  //Author one splat tile (+ its splat2 half) from the folded layer coverage.
  function _authorTile(director, id, plan, layerCov, nLayers, tileSize, vScale){
    var splat = director.splatCache.get(id);
    if(!splat) return;
    var splat2 = director.splat2Cache ? director.splat2Cache.get(id) : null;
    var w = splat.width, h = splat.height, n = w * h;

    //Procedural masks read the underlying terrain surface (the height tile of the
    //same id, shared geometry), so "rock on slopes" gates by real steepness.
    var heightTile = director.heightCache.get(id);
    //A tile's splat can stream in BEFORE its height. Authoring now would treat every
    //masked layer as unmasked — a `fill` layer (auto-texture) then covers the whole tile
    //(e.g. an all-rock square). Defer: skip this tile when a non-base masked layer needs
    //height we don't have yet; the editor re-authors it when the height tile lands.
    if(!heightTile || !heightTile.data){
      for(var g = 0; g < nLayers; g++){
        if(!plan[g].isBase && L.maskActive(L.normalizeMask(plan[g].mask))) return;
      }
    }
    var layers = [];
    for(var k = 0; k < nLayers; k++){
      var cov = layerCov[k];
      var mask = null;
      var mspec = L.normalizeMask(plan[k].mask);
      if(L.maskActive(mspec) && heightTile && heightTile.data){
        var spacing = tileSize * Math.pow(2, splat.lod) / (w > 1 ? (w - 1) : 1);
        mask = L.LayerMask.compute(mspec, heightTile.data, { width: w, height: h, spacingWorld: spacing, vScale: vScale });
      }
      layers.push({
        isBase: !!plan[k].isBase,
        fill: !!plan[k].fill,
        coverage: cov === null ? null : (cov[id] ? cov[id].data : null),
        opacity: (plan[k].opacity != null ? plan[k].opacity : 1),
        mask: mask
      });
    }

    var folded = L.TextureCompositor.foldTile(layers, n);
    _writeSplat(splat, folded.splat);
    if(splat2) _writeSplat(splat2, folded.splat2);

    //Only LOD 0 is the saved source (mirrors HeightField.markModified).
    if(splat.lod === 0){
      (director._modifiedSplatTiles || (director._modifiedSplatTiles = new Set())).add(id);
      if(splat2) (director._modifiedSplat2Tiles || (director._modifiedSplat2Tiles = new Set())).add(id);
    }
  }

  //Install CPU bytes onto a splat tile + (re)bind a DataTexture so the GPU shows them.
  //The decoder uploads an ImageBitmap with no CPU copy; the first compose swaps that
  //for a DataTexture backed by tile.data, which later composes update in place.
  function _writeSplat(tile, bytes){
    tile.data = bytes;
    var tex = tile.texture;
    if(tex && tex.isDataTexture){
      tex.image.data = bytes;
      tex.needsUpdate = true;
      return;
    }
    var next = new THREE.DataTexture(bytes, tile.width, tile.height, THREE.RGBAFormat, THREE.UnsignedByteType);
    next.minFilter = THREE.LinearFilter;
    next.magFilter = THREE.LinearFilter;
    next.wrapS = THREE.ClampToEdgeWrapping;
    next.wrapT = THREE.ClampToEdgeWrapping;
    next.generateMipmaps = false;
    next.premultiplyAlpha = false;
    next.colorSpace = THREE.NoColorSpace;
    next.needsUpdate = true;
    tile.texture = next;
    if(tex && tex.dispose) tex.dispose();
  }

  //Map each fold-order channel to its layer's material index + tiling, leaving unused
  //channels at -1 / the default scale, then push to the director (and its live patches).
  function _applyChannelMaps(director, plan, nLayers, lib){
    var channelLayers = {}, channelTiling = {};
    for(var c = 0; c < CHANS.length; c++){ channelLayers[CHANS[c]] = -1; channelTiling[CHANS[c]] = 1 / 16; }
    for(var k = 0; k < nLayers; k++){
      var idx = plan[k].materialId != null ? lib.getIndex(plan[k].materialId) : undefined;
      if(idx !== undefined){
        channelLayers[CHANS[k]] = idx;
        if(plan[k].tiling > 0) channelTiling[CHANS[k]] = 1 / plan[k].tiling;
      }
    }
    director.setChannelMaps(channelLayers, channelTiling);
  }
})();
