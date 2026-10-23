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
//by coverage × opacity × procedural mask), accumulates each layer's weight into its
//MATERIAL, keeps that texel's strongest few materials, NORMALIZES, and writes the four
//RGBA splat tiles itself — so painting needs no GPU readback. Consequence (same as
//terrain): the op log is truth; the baked splat tiles on disk are runtime OUTPUT, not
//decomposed back into layers.
//
//Output per texel = SLOTS (id, weight) pairs, strongest first:
//  splat / splat2       → weights for slots 0..3 / 4..7 (normalized to sum 255)
//  splatIdx / splatIdx2 → the material id behind each of those slots (255 = unused)
//The stack itself is UNBOUNDED — the ceiling is how many materials meet at one point,
//not how many exist on the map.
//
//Classic ES5. Operates on a director; the editor's layer-bridge supplies the plan.

ALand.runtime = ALand.runtime || {};
ALand.runtime.layers = ALand.runtime.layers || {};

(function(){
  var L = ALand.runtime.layers;
  //How many materials may blend at ONE texel. Must match SPLAT_SLOTS in terrain.frag /
  //terrain.vert — the shader reads exactly this many (id, weight) pairs per texel.
  var SLOTS = 8;
  //Material id meaning "this slot is unused". 255 is reserved, so a material index of
  //255 or above cannot be painted; the plan builder drops such layers with a warning.
  var EMPTY_ID = 255;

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
    //
    //Returns TRUE when the fold actually ran. The caller clears its pending/dirty flags on
    //true and re-arms on false: these guards used to be silent, while layer-bridge had
    //already cleared the request before calling in, so a recompute that arrived a frame
    //early was simply lost and the tiles it would have authored stayed unpainted.
    recompute: function(director, plan, ctx, opts){
      if(!director || !director._ready) return false;
      var splatCache = director.splatCache;
      if(!splatCache || !splatCache.map) return false;
      var lib = director.materialLibrary;
      if(!lib || !lib.ready) return false;      //materials not loaded yet — caller re-arms

      //Spin up the Tier-3 GPU fold path once a renderer exists (editor only — the runtime
      //never recomputes). Absent/failed → director._splatGPU stays null → CPU fold below.
      if(director._ensureSplatGPU) director._ensureSplatGPU();

      //Debug profiling (director._texProfile, wired from the editor's B._debug): break the
      //recompute into resolve / author / bind phases, emit a console line AND User-Timing
      //'tex:*' measures so a DevTools flame-chart screenshot labels its own Timings lane.
      //_authorTile adds per-phase mask/fold ms + tile count into _prof.
      var PROF = (director._texProfile && !(opts && opts.previewLayerId != null) &&
                 typeof performance !== 'undefined' && performance.now) ? performance : null;
      var _prof = PROF ? { t0: PROF.now(), mask: 0, fold: 0, tiles: 0 } : null;
      director._texProf = _prof;

      var tileSize = director.heightSource ? director.heightSource.tileSize : 256;

      //Only layers whose material resolves to a real library index can be rendered. A
      //layer with no material assigned (or one missing from the library) would otherwise
      //take splat weight the shader can't paint — and the shader normalizes over the
      //surviving slots, so that dead weight would scale the valid materials toward black
      //(and at full coverage the fragment falls back to u_fallbackColor). Dropping such
      //layers makes an unassigned layer simply transparent: the layers below show through,
      //which is what "no material yet" should look like.
      //
      //There is no longer a layer-count ceiling here — the fold keeps the strongest SLOTS
      //materials PER TEXEL, so a stack of forty layers is fine as long as no single point
      //needs more than SLOTS of them at once. The one hard limit left is the id range: 255
      //is the empty-slot sentinel, so material index 255+ can't be encoded.
      var effPlan = [], effMat = [];
      for(var ep = 0; ep < plan.length; ep++){
        var emid = plan[ep].materialId;
        if(emid == null) continue;
        var eidx = lib.getIndex(emid);
        if(eidx === undefined) continue;
        if(eidx >= EMPTY_ID){
          if(!director._texIdWarned){
            director._texIdWarned = true;
            console.warn('[a-land] material index ' + eidx + ' is outside the paintable splat id ' +
                         'range (0..' + (EMPTY_ID - 1) + '); layers using it will not render');
          }
          continue;
        }
        effPlan.push(plan[ep]); effMat.push(eidx);
      }
      var nLayers = effPlan.length;

      //Every layer dropped, but the stack is not empty: the library does not (yet) know the
      //names this project's layers use. Authoring here would write all-255 ids over every
      //resident tile — the whole world blanks to u_fallbackColor — and the trigger is a
      //boot race, not a user action. An EMPTY stack is different: that genuinely means
      //"nothing painted" and must still be authored, else clearing the last layer would
      //leave the previous fold on screen. Report not-run so the caller re-arms.
      if(nLayers === 0 && plan.length > 0){
        if(!director._texPlanWarned){
          director._texPlanWarned = true;
          console.warn('[a-land] no texture layer resolved to a material (' + plan.length +
                       ' in the stack) — skipping the fold rather than blanking the world');
        }
        return false;
      }

      //1. Resolve each layer's painted coverage (cached or replayed — see _layerCoverage).
      //   Base + procedural-fill layers carry no painted buffer (their coverage is
      //   synthesized in the fold), so skip the replay. LIVE PREVIEW: while a texture stroke
      //   is in flight, opts.previewLayerId's coverage is supplied directly (cached coverage
      //   + the in-flight dabs, painted into a transient store outside the op log) so the
      //   active layer's REAL cache stays untouched until the stroke commits — the authoritative
      //   recompute on release then tail-appends the committed op cleanly (no double-paint).
      var previewLayerId = (opts && opts.previewLayerId != null) ? opts.previewLayerId : null;
      var previewCoverage = (opts && opts.previewCoverage) || null;
      var layerCov = [];
      for(var k = 0; k < nLayers; k++){
        if(effPlan[k].isBase || effPlan[k].fill){ layerCov.push(null); }
        else if(previewLayerId != null && effPlan[k].layerId === previewLayerId){ layerCov.push(previewCoverage || {}); }
        else if(effPlan[k].routes){ layerCov.push(_routesCoverage(director, effPlan[k], tileSize)); }
        else { layerCov.push(_layerCoverage(director, effPlan[k], ctx, tileSize)); }
      }

      var _tResolve = PROF ? PROF.now() : 0;

      //2. Author the target splat tiles from the folded coverage. Scoped to opts.tileIds
      //   when given (only loaded ones), else every loaded tile.
      var vr = ALand.core.heightEncoding(director.mapJson);
      var vScale = vr[1] - vr[0];
      var ids = [];
      if(opts && opts.tileIds){
        for(var s = 0; s < opts.tileIds.length; s++){ if(splatCache.map.has(opts.tileIds[s])) ids.push(opts.tileIds[s]); }
      } else {
        splatCache.map.forEach(function(e, id){ ids.push(id); });
      }
      //Coarse splat tiles are sharpened by downsampling their finer children (so distant /
      //morph-zone texturing matches the LOD-0 surface instead of the smoothed coarse height —
      //see _sharpenFromChildren in _authorTile). Two ordering requirements follow: (a) children
      //must be authored BEFORE their parents, and (b) editing or streaming a fine tile must
      //re-author its coarser ancestors (the dirty set otherwise carries only the changed tile).
      //So pull resident ancestors into a scoped set, then author bottom-up by LOD.
      if(opts && opts.tileIds) ids = _withResidentAncestors(splatCache, ids);
      ids.sort(function(a, b){ return _lodOf(splatCache, a) - _lodOf(splatCache, b); });
      //Isolated folders: the fold PROGRAM over the RENDERABLE layers (built after the material
      //filter, so a folder whose layers all dropped out simply never opens).
      var groups = plan.groups || null;
      var prog = (groups && L.foldProgram) ? L.foldProgram(effPlan) : null;
      if(prog && !L.hasGroups(prog)) prog = null;
      for(var t = 0; t < ids.length; t++){
        _authorTile(director, ids[t], effPlan, effMat, layerCov, nLayers, tileSize, vScale, ctx, prog, groups);
      }
      var _tAuthor = PROF ? PROF.now() : 0;

      //3. Re-bind the (possibly newly-swapped) splat textures onto every live patch. There
      //   is no channel→material map to push any more: the ids live in the tiles and every
      //   per-material scalar lives in MaterialLibrary.paramsTex, which setMaterials binds.
      if(director.refreshSplatBindings) director.refreshSplatBindings();

      if(PROF){
        var _tEnd = PROF.now();
        director._texProf = null;
        try {
          PROF.measure('tex:resolve', { start: _prof.t0, end: _tResolve });
          PROF.measure('tex:author',  { start: _tResolve, end: _tAuthor });
          PROF.measure('tex:bind',    { start: _tAuthor, end: _tEnd });
        } catch(e){}
        console.info('[a-land tex] resolve ' + (_tResolve - _prof.t0).toFixed(1) +
          ' | author ' + (_tAuthor - _tResolve).toFixed(1) + ' (mask ' + _prof.mask.toFixed(1) +
          ' + fold ' + _prof.fold.toFixed(1) + ' over ' + _prof.tiles + ' tiles) | bind ' +
          (_tEnd - _tAuthor).toFixed(1) + ' ms');
      }

      //4. Drop cache/checkpoint entries for layers no longer folded (deleted/hidden/
      //   material-cleared). Pruned against the FULL plan so a still-present layer that's
      //   only temporarily unrenderable keeps its cached coverage.
      _pruneTexCache(director, plan);
      return true;
    },

    //Pure fold (no THREE / director) — testable in isolation, and the reference the GPU
    //fold must reproduce. `layers` is bottom-to-top:
    //  [{ isBase, fill, coverage:Float32|null, opacity, mask:Float32|null, materialIdx:int }]
    //Per-texel alpha = coverage × opacity × mask, where coverage is:
    //  • isBase → 1 unconditionally (the floor; mask ignored),
    //  • fill   → 1 gated by the mask (auto-texture: material wherever the mask says),
    //  • else   → the painted coverage buffer (0 where this tile has none).
    //`n` = texel count.
    //
    //There is NO layer count limit. Layers accumulate top→bottom (painter's over) into
    //their MATERIAL — two layers naming the same material sum into one bucket, which is
    //why the accumulator is keyed by material index and not by fold order. Each texel then
    //keeps its SLOTS strongest materials, sorted descending.
    //
    //Returns { splat, splat2, idx, idx2 }, each Uint8(n*4):
    //  splat/splat2 = normalized weights for slots 0..3 / 4..7 (unchanged tile format)
    //  idx/idx2     = the material id behind each of those slots, EMPTY_ID where unused
    //Descending order matters to the shader: it lets one filtered tap on splat2 decide
    //whether the upper half needs fetching at all.
    foldTile: function(layers, n){
      var nLayers = layers.length;
      var splat = new Uint8Array(n * 4), splat2 = new Uint8Array(n * 4);
      var idx = new Uint8Array(n * 4), idx2 = new Uint8Array(n * 4);
      idx.fill(EMPTY_ID); idx2.fill(EMPTY_ID);

      //Per-material weight accumulator, sized to the largest material id in the stack.
      //`touched` lists the ids that took weight at this texel so the reset is O(distinct)
      //rather than O(materials) — the whole point of not clearing the array per texel.
      var maxMat = -1;
      for(var m0 = 0; m0 < nLayers; m0++){
        var mi0 = layers[m0].materialIdx;
        if(mi0 != null && mi0 > maxMat) maxMat = mi0;
      }
      if(maxMat < 0) return { splat: splat, splat2: splat2, idx: idx, idx2: idx2 };
      var acc = new Float32Array(maxMat + 1);
      var touched = new Int32Array(nLayers);
      var slotM = new Int32Array(SLOTS), slotW = new Float32Array(SLOTS);

      //Isolated folders: entries with `group` ('begin' = the folder's bottom, 'end' = its top;
      //L.foldProgram order). Walking top-down an END comes first: save (remaining, mul, s) and
      //let the folder's layers composite as if alone (remaining 1, their adds scaled by mul =
      //mul·remaining·s); at its BEGIN the folder's coverage 1 − remaining comes off what was
      //left, scaled by s = opacity × mask × linked mask. Exact Photoshop "over" for the folder,
      //with no per-folder material accumulator (contributions are linear). At depth 0 this is
      //bit-identical to the flat fold (mul = 1).
      var stR = [], stM = [], stS = [];
      for(var i = 0; i < n; i++){
        var nT = 0, remaining = 1, mul = 1, depth = 0;
        for(var k = nLayers - 1; k >= 0; k--){    //top → bottom (painter's over)
          var lay = layers[k];
          if(lay.group === 'begin'){
            if(depth > 0){
              depth--;
              var ag = 1 - remaining, rO = stR[depth];
              remaining = rO - rO * stS[depth] * ag;
              mul = stM[depth];
            }
            continue;
          }
          if(lay.group === 'end'){
            var s = (lay.opacity != null ? lay.opacity : 1) * (lay.mask ? lay.mask[i] : 1) * (lay.coverage ? (lay.coverage[i] || 0) : 1);
            s = s < 0 ? 0 : (s > 1 ? 1 : s);
            stR[depth] = remaining; stM[depth] = mul; stS[depth] = s; depth++;
            mul = mul * remaining * s; remaining = 1;
            continue;
          }
          var mi = lay.materialIdx;
          if(mi == null || mi < 0 || mi >= EMPTY_ID) continue;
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
          var add = mul * remaining * a;
          if(add > 0){
            if(acc[mi] === 0) touched[nT++] = mi;
            acc[mi] += add;
          }
          remaining -= remaining * a;
          if(depth === 0 && remaining <= 0.0001) break;
        }

        //Keep the SLOTS strongest materials, strongest first. Repeated max-pick: nT is the
        //number of DISTINCT materials at this texel, which is 1-3 almost everywhere.
        var used = 0, sum = 0;
        for(var s = 0; s < SLOTS && s < nT; s++){
          var best = -1, bestW = 0;
          for(var t = 0; t < nT; t++){
            var mt = touched[t];
            if(acc[mt] > bestW){ bestW = acc[mt]; best = mt; }
          }
          if(best < 0) break;
          slotM[used] = best; slotW[used] = bestW; used++; sum += bestW;
          acc[best] = -1;    //taken — negative can't win the max again
        }
        for(var r = 0; r < nT; r++) acc[touched[r]] = 0;

        var inv = sum > 0.0001 ? 255 / sum : 0;
        var o = i * 4;
        for(var s2 = 0; s2 < SLOTS; s2++){
          var wv = 0, mv = EMPTY_ID;
          if(s2 < used){
            wv = (slotW[s2] * inv + 0.5) | 0;
            if(wv > 255) wv = 255;
            mv = slotM[s2];
          }
          if(s2 < 4){ splat[o + s2] = wv; idx[o + s2] = mv; }
          else { splat2[o + s2 - 4] = wv; idx2[o + s2 - 4] = mv; }
        }
      }
      return { splat: splat, splat2: splat2, idx: idx, idx2: idx2 };
    },

    //--- live paint preview (Tier-3) -------------------------------------------
    //Seed a transient coverage store for an in-flight stroke: a deep clone of the layer's
    //CURRENT resolved coverage, so the preview shows existing coverage + new dabs without
    //touching the real per-layer cache. `layer` = a fold-plan entry ({ layerId, ops }).
    //Returns { tiles, covTiles }. covTiles is captured HERE, at clone time, because that is
    //what the cloned tiles actually cover — see promoteLayerCoverage for why taking it at
    //commit time instead was a bug.
    cloneLayerCoverage: function(director, layer, ctx, tiles){
      var tileSize = director.heightSource ? director.heightSource.tileSize : 256;
      var resolved = _layerCoverage(director, layer, ctx, tileSize);
      var lc = director._texLayerCache || {};
      var entry = lc[layer.layerId];
      var cov = {}, src = (entry && entry.covTiles) ? entry.covTiles : _loadedSplatSet(director);
      for(var id in src){ if(src.hasOwnProperty(id)) cov[id] = true; }
      return { tiles: _cloneTiles(resolved), covTiles: cov };
    },

    //Paint one in-flight dab into a preview store (see _paintOneDab). The bridge then calls
    //recompute({ tileIds, previewLayerId, previewCoverage: store.tiles }) to fold it live.
    paintPreviewDab: function(director, store, spec){ _paintOneDab(director, store, spec); },

    //A Fill record's per-point shape (gradient × pattern × frozen mask, NOT amount/selection)
    //as { at(wx,wz), bounds? }, null = 1 everywhere, false = fills nothing. The World
    //workspace's replay approximation uses it so both views of a fill agree to the bit.
    fillShape: function(fill, ctx, maskAsset){ return _fillShape(fill, ctx, maskAsset); },

    //Replay ONE plan entry's coverage into a fresh store over whatever `director.splatCache`
    //holds — the editor's Fill hands it a private, whole-extent tile set (editor/src/fill-mask.js)
    //so a flood can compare coverage the camera never streamed. Returns store.tiles.
    replayLayerCoverage: function(director, layer, ctx){ return _replayCoverage(director, layer, ctx, null, 0, null); },

    //Install an already-resolved coverage `tiles` map as the layer's cache entry for its
    //CURRENT op log — the commit shortcut. The live preview already painted (pre-stroke
    //coverage + this stroke's dabs) into its store, which is byte-identical to replaying the
    //just-committed op over the cache IF the preview used the committed brush params (the
    //bridge ensures this by capturing first-dab params). Promoting it means the post-commit
    //recompute is a CACHE HIT → zero replay (kills the "lag after painting on a new layer":
    //a fresh layer otherwise full-replays its whole log on commit). `layer` = a fold-plan
    //entry whose `ops` already include the committed stroke.
    //
    //`covTiles` MUST come from cloneLayerCoverage (the store's own), not from what is resident
    //now. The store was cloned at stroke START; a splat tile that streamed in DURING the drag
    //is resident at commit but never had the pre-stroke ops replayed into it. Claiming it as
    //covered made the layer silently vanish from that tile until some unrelated edit
    //invalidated the entry. Carrying the clone-time set instead leaves it correctly unresolved,
    //and the next resolve repairs just that tile.
    promoteLayerCoverage: function(director, layer, ctx, tiles, covTiles){
      if(!tiles) return;
      var lc = director._texLayerCache || (director._texLayerCache = {});
      var entry = {
        sig: _texSig(layer), tiles: tiles, opCount: (layer.ops || []).length,
        foot: _texFootprint(layer),
        covTiles: covTiles || {}
      };
      lc[layer.layerId] = entry;
      _pushTexCkpt(director, layer.layerId, entry);
    },

    //--- test seam ---------------------------------------------------------------
    //The coverage RESOLVE (replay + cache/checkpoint bookkeeping) is the half of this
    //module that has no THREE/GPU dependency and carries all the subtle invariants —
    //incremental repair must be byte-identical to a cold full replay, and the cache
    //must stay bounded by the resident tile set. recompute() can't reach it in a
    //headless test (it authors through MaterialLibrary + the GPU fold), so the private
    //functions are published here for tests/test-texture-coverage. Not used by the
    //editor or the runtime — treat as private.
    _test: {
      layerCoverage: function(d, l, c, ts){ return _layerCoverage(d, l, c, ts); },
      replayCoverage: function(d, l, c, s, o, a){ return _replayCoverage(d, l, c, s, o, a); },
      primeCoverage: function(d, s, lv, a){ return _primeCoverage(d, s, lv, a); },
      bucketFill: function(d, s, p, a, c){ return _bucketFill(d, s, p, a, c); },
      cloneTiles: function(t){ return _cloneTiles(t); },
      tileLocal: function(l){ return _texTileLocal(l); },
      wholeWorld: function(l){ return _texWholeWorld(l); },
      missing: function(d, e){ return _texMissing(d, e); },
      entryFor: function(d, layerId){
        var lc = d._texLayerCache || {};
        return lc[layerId] || null;
      },
      routesCoverage: function(d, l, ts){ return _routesCoverage(d, l, ts); },
      routesEntryFor: function(d, layerId){
        var rc = d._texRoutesCache || {};
        return rc[layerId] || null;
      }
    },

    //Drop every resolved-coverage cache. Coverage tiles mirror the SPLAT tile geometry
    //(width/height/x/y/lod copied at build time), so anything that changes that geometry —
    //a terrain resize, loading a different project into a live director — invalidates them
    //in a way no signature or tile-id check can see. _pruneTexCache only prunes by layer
    //identity, and entries now outlive individual tiles, so this needs to be explicit.
    dropCoverageCaches: function(director){
      if(!director) return;
      director._texLayerCache = null;
      director._texLayerCkpt = null;
      director._texRoutesCache = null;
    }
  };

  //Bucket flood-fill: set this layer's coverage to `level` across EVERY loaded splat
  //tile (allocating a coverage buffer mirroring each, as CoverageField would). Applied
  //in op order, so later erase/brush strokes cut into the fill; a tile that streams in
  //after a bucket op still primes here on the re-author replay (splatCache holds it).
  //`allow` (optional) restricts the flood to those tile ids — the incremental repair path.
  //Threaded explicitly because this walks director.splatCache DIRECTLY rather than going
  //through CoverageField, so the field's allow-set does not reach it.
  function _primeCoverage(director, store, level, allow){
    director.splatCache.map.forEach(function(e, id){
      if(allow && !allow[id]) return;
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

  //Paint Bucket (Fill). Walks every loaded splat tile like _primeCoverage, but per texel:
  //  w      = selection weight (feathered marquee/lasso; 1 with none) × amount × shape(x,z)
  //  target = 0 for an erase, else 1;   data += (target − data)·w
  //Selection is honoured for EVERY bucket op — the World workspace's preview already drew
  //old fills clipped to their selection, so this is the replay catching up to it, not a
  //change of meaning. Everything else is gated on payload.fill (filed by editors since
  //2026-10-11): pre-fill ops recorded a slider `strength` (default 60%) and the Shift state
  //that the replay never read, and honouring them now would quietly re-shade saved worlds.
  //So a legacy op always floods to full, and only a `fill` op reads the rest.
  //
  //Every term is a pure function of the WORLD POINT (plus the frozen mask grid), never of
  //which tiles are resident — so a fill is tile-local: a tile that streams in later replays
  //to exactly what it would have been, and the incremental repair path stays exact.
  //`ctx` resolves fill.maskId (resolveBake) and fill.pattern.tipId (resolveTip); the live
  //preview hands the in-memory mask straight in as p.fillMask.
  function _bucketFill(director, store, p, allow, ctx){
    p = p || {};
    var SM = ALand.runtime.tools.SelectionMask;
    var sel = (p.selection && SM && SM.isActive(p.selection)) ? p.selection : null;
    var fill = p.fill || null;
    if(!sel && !fill){ _primeCoverage(director, store, 1, allow); return; }
    var amount = fill ? Math.max(0, Math.min(1, fill.amount != null ? fill.amount : 1)) : 1;
    var target = (fill && fill.erase) ? 0 : 1;
    if(amount <= 0) return;
    var shape = fill ? _fillShape(fill, ctx, p.fillMask) : null;
    if(shape === false) return;                       //nothing to fill (e.g. mask asset gone)
    var bounds = sel ? SM.bounds(sel) : null;
    if(shape && shape.bounds) bounds = bounds ? _isect(bounds, shape.bounds) : shape.bounds;
    if(bounds && (bounds.maxX < bounds.minX || bounds.maxZ < bounds.minZ)) return;
    var gts = director.heightSource ? director.heightSource.tileSize : 256;
    director.splatCache.map.forEach(function(e, id){
      if(allow && !allow[id]) return;
      var splat = e.tile; if(!splat) return;
      var gw = splat.width, gh = splat.height;
      var lws = gts * Math.pow(2, splat.lod || 0);
      var gox = splat.x * lws, goz = splat.y * lws;
      //A tile wholly outside the fill's bounds is untouched — and isn't allocated either,
      //so an empty tile stays absent exactly as an unpainted one would.
      if(bounds && (gox > bounds.maxX || gox + lws < bounds.minX || goz > bounds.maxZ || goz + lws < bounds.minZ)) return;
      var t = store.tiles[id];
      if(!t){
        t = { data: new Float32Array(gw * gh), width: gw, height: gh,
              x: splat.x, y: splat.y, lod: splat.lod, texture: { needsUpdate: false } };
        store.tiles[id] = t;
      }
      var data = t.data;
      var spacing = lws / (gw > 1 ? (gw - 1) : 1);
      for(var py = 0; py < gh; py++){
        var wz = goz + py * spacing, row = py * gw;
        for(var px = 0; px < gw; px++){
          var wx = gox + px * spacing, w = amount;
          if(sel){ w *= SM.weightAt(sel, wx, wz); if(w <= 0) continue; }
          if(shape){ w *= shape.at(wx, wz); if(w <= 0) continue; }
          data[row + px] += (target - data[row + px]) * w;
        }
      }
    });
  }
  function _isect(a, b){
    return { minX: Math.max(a.minX, b.minX), minZ: Math.max(a.minZ, b.minZ),
             maxX: Math.min(a.maxX, b.maxX), maxZ: Math.min(a.maxZ, b.maxZ) };
  }

  //The fill's SHAPE: everything but amount + selection, as { at(wx,wz) → 0..1, bounds? }.
  //null = 1 everywhere (Solid with no mask). false = fills nothing.
  //  fill.type     'solid' | 'gradient' | 'pattern'
  //  fill.gradient { shape:'linear'|'radial', x0,z0 (start), x1,z1 (end), from, to }  (0..1)
  //  fill.pattern  { kind:'noise', scale (m), seed, cover, soft }                   (0..1)
  //                { kind:'image', tipId, scale (m, one tile), rotation (deg), hardness }
  //  fill.maskId   frozen 0..1 grid: region (contiguous / similar) × height/slope range,
  //                decided by the editor at click time. Outside its extent → 0.
  function _fillShape(fill, ctx, maskAsset){
    var terms = [], bounds = null;
    if(fill.maskId || maskAsset){
      var a = maskAsset || ((ctx && ctx.resolveBake) ? ctx.resolveBake(fill.maskId) : null);
      if(!a || !a.delta) return false;               //mask unresolvable → the op fills nothing
      var ms = _gridSource(a);
      var mox = a.originX || 0, moz = a.originZ || 0, msx = a.spanX || 1, msz = a.spanZ || 1;
      bounds = { minX: mox, minZ: moz, maxX: mox + msx, maxZ: moz + msz };
      terms.push(function(x, z){
        if(x < mox || z < moz || x > mox + msx || z > moz + msz) return 0;
        return ms.sample(x, z);
      });
    }
    if(fill.type === 'gradient' && fill.gradient) terms.push(_gradientFn(fill.gradient));
    else if(fill.type === 'pattern' && fill.pattern){
      var pf = _patternFn(fill.pattern, ctx);
      if(pf) terms.push(pf);
    }
    if(!terms.length) return null;
    var n = terms.length;
    return {
      bounds: bounds,
      at: function(x, z){
        var w = 1;
        for(var i = 0; i < n && w > 0; i++) w *= terms[i](x, z);
        return w;
      }
    };
  }

  //Linear: t is the projection onto start→end. Radial: t is the distance from the start over
  //the drag's length. Clamped either side, so the ends hold their value out to the world edge.
  function _gradientFn(g){
    var x0 = +g.x0 || 0, z0 = +g.z0 || 0, dx = (+g.x1 || 0) - x0, dz = (+g.z1 || 0) - z0;
    var from = g.from != null ? +g.from : 1, to = g.to != null ? +g.to : 0;
    var L2 = dx * dx + dz * dz, L = Math.sqrt(L2);
    if(!(L > 1e-6)) return function(){ return from; };
    var radial = g.shape === 'radial';
    return function(x, z){
      var t = radial ? Math.sqrt((x - x0) * (x - x0) + (z - z0) * (z - z0)) / L
                     : ((x - x0) * dx + (z - z0) * dz) / L2;
      if(t < 0) t = 0; else if(t > 1) t = 1;
      return from + (to - from) * t;
    };
  }

  function _patternFn(pt, ctx){
    var scale = Math.max(0.05, +pt.scale || 8);
    if(pt.kind === 'image'){
      var tip = (pt.tipId && ctx && ctx.resolveTip) ? ctx.resolveTip(pt.tipId) : null;
      var rot = (+pt.rotation || 0) * Math.PI / 180, c = Math.cos(rot), s = Math.sin(rot);
      var hard = Math.max(0, Math.min(0.999, +pt.hardness || 0)), half = scale * 0.5;
      return function(x, z){
        //Rotate the world into the pattern's frame, then wrap into one tile centred on 0.
        var u = (x * c + z * s) / scale, v = (-x * s + z * c) / scale;
        var du = (u - Math.floor(u) - 0.5) * scale, dv = (v - Math.floor(v) - 0.5) * scale;
        if(tip) return tip.weight(du, dv, half);
        //Procedural tip (Round): a disc per tile, Hardness = how much of it is solid.
        var r = Math.sqrt(du * du + dv * dv) / half;
        if(r >= 1) return 0;
        if(r <= hard) return 1;
        var f = 1 - (r - hard) / (1 - hard);
        return f * f * (3 - 2 * f);
      };
    }
    //Noise: 4-octave value-noise fBm, thresholded so Cover is how much of the ground it takes
    //and Soft how wide the edge is. cover 1 → everything, cover 0 → nothing, at any softness.
    var seed = (+pt.seed || 0) | 0, cover = Math.max(0, Math.min(1, pt.cover != null ? +pt.cover : 0.5));
    var soft = Math.max(0.001, Math.min(1, pt.soft != null ? +pt.soft : 0.2));
    var e0 = (1 - cover) * (1 + soft) - soft;
    return function(x, z){
      var n = _fbm(x / scale, z / scale, seed);
      var t = (n - e0) / soft;
      if(t <= 0) return 0; if(t >= 1) return 1;
      return t * t * (3 - 2 * t);
    };
  }
  //Integer hash → [0,1). Pure arithmetic, so the editor, the World preview and every replay
  //agree to the bit on any platform (Math.imul is exact 32-bit).
  function _hash2(ix, iz, seed){
    var h = Math.imul(ix, 374761393) + Math.imul(iz, 668265263) + Math.imul(seed, 1442695041);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
  }
  function _vnoise(x, z, seed){
    var ix = Math.floor(x), iz = Math.floor(z), fx = x - ix, fz = z - iz;
    var u = fx * fx * (3 - 2 * fx), v = fz * fz * (3 - 2 * fz);
    var a = _hash2(ix, iz, seed), b = _hash2(ix + 1, iz, seed);
    var c = _hash2(ix, iz + 1, seed), d = _hash2(ix + 1, iz + 1, seed);
    return (a + (b - a) * u) * (1 - v) + (c + (d - c) * u) * v;
  }
  function _fbm(x, z, seed){
    var sum = 0, amp = 0.5, norm = 0, f = 1;
    for(var o = 0; o < 4; o++){
      sum += amp * _vnoise(x * f + o * 17.31, z * f - o * 9.73, seed + o * 101);
      norm += amp; amp *= 0.5; f *= 2;
    }
    //Value-noise fBm bunches around 0.5; stretch it so Cover tracks area roughly linearly.
    var n = (sum / norm - 0.5) * 2.2 + 0.5;
    return n < 0 ? 0 : (n > 1 ? 1 : n);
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
  //Wrap a stored coverage grid asset as the frozen `source` applySelectionTransform
  //expects: bilinear sample over the region (cell centres at (i+0.5)/n of the span,
  //matching the editor's _captureCoverageSources), base/outsideMean = 0 (empty coverage).
  function _gridSource(asset){
    var g = asset.delta, w = asset.w, h = asset.h;
    var ox = asset.originX || 0, oz = asset.originZ || 0;
    var sx = asset.spanX || 1, sz = asset.spanZ || 1;
    return {
      outsideMean: 0,
      base: function(){ return 0; },
      sample: function(wx, wz){
        var fx = (wx - ox) / sx * w - 0.5, fz = (wz - oz) / sz * h - 0.5;
        if(fx < 0) fx = 0; else if(fx > w - 1) fx = w - 1;
        if(fz < 0) fz = 0; else if(fz > h - 1) fz = h - 1;
        var x0 = Math.floor(fx), z0 = Math.floor(fz);
        var x1 = x0 < w - 1 ? x0 + 1 : x0, z1 = z0 < h - 1 ? z0 + 1 : z0;
        var tx = fx - x0, tz = fz - z0;
        var a = g[z0 * w + x0], b = g[z0 * w + x1], c = g[z1 * w + x0], d = g[z1 * w + x1];
        return a * (1 - tx) * (1 - tz) + b * tx * (1 - tz) + c * (1 - tx) * tz + d * tx * tz;
      }
    };
  }

  //`allow` (optional) = { tileId: true }; when set, the replay only builds those tiles.
  //Every route into a coverage buffer must honour it — the CoverageField sites below get it
  //via the constructor, _primeCoverage and the covgrid walk take it explicitly because they
  //iterate director.splatCache themselves.
  function _replayCoverage(director, layer, ctx, store, startOp, allow){
    store = store || { tiles: {} };
    var ops = layer.ops || [];
    for(var i = (startOp || 0); i < ops.length; i++){
      var op = ops[i].op;
      if(!op) continue;
      //Selection transform on coverage: resample this layer's coverage by the affine and
      //re-deposit at the new location (survives recompute, same as the height path).
      //Clipboard paste ops carry a frozen copy-time coverage snapshot (payload.srcId →
      //grid asset): replaying against it means pasting AFTER the cut doesn't sample the
      //already-cleared region, and repeat pastes stay identical.
      if(op.kind === 'transform'){
        var tp = op.payload || {};
        if(tp.field && tp.field !== 'coverage') continue;
        var srcAsset = (tp.srcId && ctx && ctx.resolveBake) ? ctx.resolveBake(tp.srcId) : null;
        director.getBrushEngine().applySelectionTransform({
          field: new ALand.runtime.tools.CoverageField(director, store, allow),
          selection: tp.selection, pivotX: tp.pivotX, pivotZ: tp.pivotZ,
          dx: tp.dx, dz: tp.dz, angle: tp.angle, scale: tp.scale, scaleX: tp.scaleX, scaleZ: tp.scaleZ,
          mode: tp.mode, cutOnly: tp.cutOnly,
          source: srcAsset ? _gridSource(srcAsset) : null
        });
        continue;
      }
      //Whole-world GRID coverage ('covgrid'): a generated 0..1 weight grid
      //(payload.srcId → asset in the same store clipboard pastes use) deposited
      //across every loaded splat tile — the shore bake's beach band rides this.
      //Same tile walk as the routes coverage, same bilinear _gridSource sampler
      //as pastes; MAX-folds so it layers over (never erases) painted coverage,
      //and later eraser strokes still cut into it in op order.
      //mode 'set' (the World workspace's push): the grid REPLACES coverage wherever its
      //companion weight grid (payload.weightId) says it was painted — data·(1−m) + v·m — so a
      //world-scale eraser can lower coverage, which the MAX fold never could. m = 0 leaves
      //the texel exactly as the ops before it left it.
      if(op.kind === 'covgrid'){
        var gp = op.payload || {};
        var gAsset = (gp.srcId && ctx && ctx.resolveBake) ? ctx.resolveBake(gp.srcId) : null;
        var gSet = gp.mode === 'set';
        var mAsset = (gSet && gp.weightId && ctx && ctx.resolveBake) ? ctx.resolveBake(gp.weightId) : null;
        if(gSet && !(mAsset && mAsset.delta)) gAsset = null;   //a set without its weights is a no-op, never a flood
        if(gAsset && gAsset.delta){
          var gsrc = _gridSource(gAsset);
          var msrc = gSet ? _gridSource(mAsset) : null;
          var gts = director.heightSource ? director.heightSource.tileSize : 256;
          var rox = gAsset.originX || 0, roz = gAsset.originZ || 0;
          var rsx = gAsset.spanX || 1, rsz = gAsset.spanZ || 1;
          director.splatCache.map.forEach(function(e, id){
            if(allow && !allow[id]) return;
            var splat = e.tile; if(!splat) return;
            var lws = gts * Math.pow(2, splat.lod || 0);
            var gox = splat.x * lws, goz = splat.y * lws;
            if(gox > rox + rsx || gox + lws < rox || goz > roz + rsz || goz + lws < roz) return;
            var gw = splat.width, gh = splat.height;
            var spacing = lws / (gw > 1 ? (gw - 1) : 1);
            var t = store.tiles[id];
            if(!t){
              t = { data: new Float32Array(gw * gh), width: gw, height: gh,
                    x: splat.x, y: splat.y, lod: splat.lod, texture: { needsUpdate: false } };
              store.tiles[id] = t;
            }
            var data = t.data;
            for(var py = 0; py < gh; py++){
              var wz = goz + py * spacing, rowBase = py * gw;
              for(var px = 0; px < gw; px++){
                var gwx = gox + px * spacing;
                if(msrc){
                  if(gwx < rox || gwx > rox + rsx || wz < roz || wz > roz + rsz) continue;
                  var gm = msrc.sample(gwx, wz);
                  if(gm <= 0) continue;
                  if(gm > 1) gm = 1;
                  data[rowBase + px] = data[rowBase + px] * (1 - gm) + gsrc.sample(gwx, wz) * gm;
                  continue;
                }
                var v = gsrc.sample(gwx, wz);
                if(v > data[rowBase + px]) data[rowBase + px] = v;
              }
            }
          });
        }
        continue;
      }
      if(op.kind !== 'stroke') continue;
      var toolId = op.toolId;
      var p = op.payload || {};
      if(toolId === 'bucket'){ _bucketFill(director, store, p, allow, ctx); continue; }
      var dabs = p.dabs || [];
      var tip = (ctx && ctx.resolveTip) ? ctx.resolveTip(p.tipId) : null;
      for(var d = 0; d < dabs.length; d++){
        _paintOneDab(director, store, {
          toolId: toolId, worldX: dabs[d].worldX, worldZ: dabs[d].worldZ,
          radius: p.radius, strength: p.strength, invert: p.invert,
          hardness: p.hardness, squareness: p.squareness,
          tip: tip, tipRotation: dabs[d].rotation,
          selection: p.selection || null
        }, allow);
      }
    }
    return store.tiles;
  }

  //Paint ONE coverage dab into `store` — the unit op-log replay AND the live paint preview
  //share, so the preview is pixel-identical to what the committed stroke will replay to.
  //`spec` = { toolId, worldX, worldZ, radius, strength, invert (raw Shift state), hardness,
  //squareness, tip, tipRotation }. Bucket floods the whole stack (no dab geometry);
  //blur/smudge use the shared `smooth` kernel; brush/eraser use COVER (eraser flips sign,
  //Shift flips it back). Defaults match the prior inline replay exactly.
  function _paintOneDab(director, store, spec, allow){
    if(spec.toolId === 'bucket'){ _bucketFill(director, store, spec, allow, spec.ctx); return; }
    var smooth = ALand.runtime.tools.registry.get('smooth');
    var blur = (spec.toolId === 'blur' || spec.toolId === 'smudge') && smooth;
    var kernel = blur ? smooth : COVER;
    var invert = (spec.toolId === 'eraser') ? !spec.invert : !!spec.invert;
    director.paintStroke({
      tool: kernel,
      field: new ALand.runtime.tools.CoverageField(director, store, allow),
      worldX: spec.worldX, worldZ: spec.worldZ,
      radius: spec.radius,
      strength: (spec.strength != null ? spec.strength : 1),
      invert: invert,
      params: blur ? { passes: 4 } : {},
      hardness: spec.hardness || 0,
      squareness: spec.squareness || 0,
      tip: spec.tip || null,
      tipRotation: spec.tipRotation || 0,
      //Pixel-region selection clip (marquee/lasso); BrushEngine multiplies coverage
      //weight by SelectionMask, so coverage only deposits inside the region.
      selection: spec.selection || null,
      //Coverage is rebuilt from the op log, never undone through the BrushEngine — the
      //command this would return is discarded by every caller (op-log replay AND the live
      //preview). Telling the engine that skips the per-tile before/after copyRegion pair
      //and the retained undo patch, which dominated the replay's allocation.
      replay: true
    });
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

  //Two INDEPENDENT questions about a layer's op log, which used to be one function and had
  //to answer both with the same yes. Keep them together — every op kind _replayCoverage
  //branches on has to appear in one or the other, and tests/test-texture-coverage guards that.
  //
  //(1) Does a newly-streamed tile need work at all? A bucket floods EVERY loaded tile, and
  //'covgrid' (whole-world generated coverage, e.g. the shore band) covers its whole region,
  //so neither can be expressed as a dab footprint — any new tile inside the world may need
  //coverage. A transform can re-deposit anywhere too.
  function _texWholeWorld(layer){
    var ops = layer.ops || [];
    for(var i = 0; i < ops.length; i++){
      var o = ops[i].op;
      if(o && (o.toolId === 'bucket' || o.kind === 'transform' || o.kind === 'covgrid')) return true;
    }
    return false;
  }

  //(2) Can that work be done for ONE tile in isolation? Only if every op writes a tile from
  //data that is either world-space or already in that same tile. Two op kinds break it:
  //
  //  • 'transform' without a frozen srcId reads this layer's coverage at the SOURCE region
  //    (BrushEngine._buildRegionSource walks field.cache across the source AABB), which is a
  //    different tile than the one it writes.
  //  • blur / smudge run the shared `smooth` kernel, whose prepare() reads stroke.snapshot —
  //    and _buildSnapshot gathers cells across tile boundaries, filling unreadable ones with
  //    the window mean. Restricting the readable set would change the result INSIDE the tile
  //    (the 4 smoothing passes diffuse the substituted values inward), so a blur layer can
  //    only be replayed with its neighbours present.
  //
  //Those layers keep the full-replay path. Everything else — strokes, eraser, bucket,
  //covgrid, and clipboard-paste transforms (which sample a frozen copy-time grid, a pure
  //world-space function) — is genuinely per-tile independent.
  function _texTileLocal(layer){
    var ops = layer.ops || [];
    for(var i = 0; i < ops.length; i++){
      var o = ops[i].op;
      if(!o) continue;
      if(o.kind === 'transform'){
        var tp = o.payload || {};
        if(!tp.srcId) return false;              //in-place transform: reads other tiles
        continue;
      }
      if(o.toolId === 'blur' || o.toolId === 'smudge') return false;
    }
    return true;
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

  //Resident splat tiles this entry has NOT resolved coverage for — the repair list.
  //
  //`entry.covTiles` means "this entry's coverage is authoritative for this id", which is NOT
  //the same as "entry.tiles has a buffer for this id": a resident tile outside the layer's
  //footprint has no buffer and coverage 0, and that is a perfectly resolved state. Confusing
  //the two would make such tiles look permanently unresolved and replay forever.
  function _texMissing(director, entry){
    var have = entry.covTiles || {}, missing = [];
    director.splatCache.map.forEach(function(e, id){ if(!have[id]) missing.push(id); });
    return missing;
  }

  //Drop coverage for tiles that are no longer resident.
  //
  //This is load-bearing, not tidiness. The old full replay reset the store to {} every time,
  //and THAT was the only thing bounding memory. Growing an entry incrementally removes that
  //reset, so without pruning the set becomes "every tile ever resident this session" — 256 KB
  //of Float32 per tile per layer, unbounded on a large map.
  //
  //Consequence, deliberately inverting the old comment here: an evicted-then-re-streamed tile
  //is now treated as NEW. Its old coverage was still numerically valid (tile-local ops don't
  //depend on other tiles), but keeping it is what costs the memory, and re-resolving one tile
  //is exactly the cheap path this whole mechanism provides.
  function _texPrune(director, entry){
    var live = director.splatCache.map, id;
    var cov = entry.covTiles;
    if(cov){ for(id in cov){ if(cov.hasOwnProperty(id) && !live.has(Number(id))) delete cov[id]; } }
    var tiles = entry.tiles;
    if(tiles){ for(id in tiles){ if(tiles.hasOwnProperty(id) && !live.has(Number(id))) delete tiles[id]; } }
  }

  //True when none of `missing` can possibly take coverage from this layer — the layer paints
  //dabs only (no bucket/covgrid/transform) and no missing tile's world rect meets its
  //footprint. Then repair is just bookkeeping: mark them resolved, replay nothing. This is
  //the old `_texCovered → true` outcome, kept as a fast path rather than a validity gate.
  function _texOutsideFootprint(director, entry, missing, tileSize){
    var foot = entry.foot;
    if(!foot) return true;                                //no dabs at all → nothing to deposit
    for(var i = 0; i < missing.length; i++){
      var t = director.splatCache.get(missing[i]);
      if(!t) continue;
      var lws = tileSize * Math.pow(2, t.lod);
      var x0 = t.x * lws, x1 = x0 + lws, z0 = t.y * lws, z1 = z0 + lws;
      if(!(x1 < foot.minX || x0 > foot.maxX || z1 < foot.minZ || z0 > foot.maxZ)) return false;
    }
    return true;
  }

  //Bring `entry` up to date with the resident tile set, IN PLACE. Returns true on success,
  //false when the layer can't be repaired incrementally and the caller must full-replay.
  //
  //Mutating in place is required, not incidental: _pushTexCkpt stores the very same object
  //that lives in the layer cache, so rebinding entry.tiles would desynchronise the checkpoint
  //ring from the live entry.
  function _ensureCovers(director, layer, ctx, entry, tileSize){
    if(!entry.covTiles) entry.covTiles = {};               //an entry with no covered set covers nothing
    _texPrune(director, entry);                            //prune BEFORE computing the delta
    var missing = _texMissing(director, entry);
    if(!missing.length) return true;

    //Repair the state the ENTRY represents, which is not always the state `layer` describes.
    //On the tail-append path the caller passes the NEW (longer) op log while the entry still
    //holds the result of the first entry.opCount ops — it then replays the appended ops over
    //the repaired tiles itself. Replaying the full log here would paint those ops twice on
    //every newly streamed tile. Same on the checkpoint path after an undo.
    var ops = layer.ops || [];
    var view = (entry.opCount != null && entry.opCount < ops.length)
      ? { layerId: layer.layerId, ops: ops.slice(0, entry.opCount) }
      : layer;

    //Not repairable per tile → the caller replays the whole log with everything resident.
    if(!_texTileLocal(view)) return false;

    var i;
    //Nothing to deposit on the new tiles: mark them resolved (implicitly zero) and stop.
    if(!_texWholeWorld(view) && _texOutsideFootprint(director, entry, missing, tileSize)){
      for(i = 0; i < missing.length; i++) entry.covTiles[missing[i]] = true;
      return true;
    }

    //Replay the entry's op range, restricted to the missing tiles. Order still matters within
    //a tile (a later eraser must cut an earlier bucket), so this replays from op 0 — but only
    //ever writes the tiles that have no coverage yet, which is what makes it cheap.
    //A fresh store, then merge: the allow-set already prevents touching resolved tiles, and
    //building into a separate store makes that impossible to get wrong by construction.
    var fresh = {}, allow = {};
    for(i = 0; i < missing.length; i++) allow[missing[i]] = true;
    _replayCoverage(director, view, ctx, { tiles: fresh }, 0, allow);
    for(var id in fresh){ if(fresh.hasOwnProperty(id)) entry.tiles[id] = fresh[id]; }
    //Every missing tile is now resolved — including the ones the replay left empty.
    for(i = 0; i < missing.length; i++) entry.covTiles[missing[i]] = true;
    return true;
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
  //Signature only. Spatial coverage is no longer a match criterion — a checkpoint that is
  //behind on tiles gets REPAIRED by the caller, which also fixes "undo right after a
  //stream-in falls back to a full replay".
  function _findTexCkpt(director, layerId, sig){
    var ring = _texCkptRing(director, layerId);
    for(var i = ring.length - 1; i >= 0; i--){
      if(ring[i].sig === sig) return ring[i];
    }
    return null;
  }

  //Resolve a layer's coverage tiles (cached or replayed). Fastest path first:
  //  • cache hit       — signature matches → reuse verbatim.
  //  • checkpoint      — undo/redo to a seen signature → restore that entry.
  //  • tail-append     — op log only GREW at the tail (painting) → clone the cached tiles and
  //    replay ONLY the new ops over them. Coverage replay is sequential+accumulative, so this
  //    is byte-identical to a full replay.
  //  • full replay     — anything else (delete-op, mid-edit, cold).
  //
  //Whichever path wins, the result is then REPAIRED to the current resident tile set by
  //_ensureCovers. That is the fix for the camera-jump freeze: newly streamed tiles used to
  //INVALIDATE the whole entry, forcing a full replay of the op log across every resident tile
  //— per layer, and again on the next frame as more tiles landed. Now they are simply tiles
  //the entry doesn't cover yet, and only they get replayed. Layers that can't be repaired per
  //tile (see _texTileLocal) fall through to the full replay, which is the old behaviour.
  //Returns store.tiles (id → coverage tile).
  function _layerCoverage(director, layer, ctx, tileSize){
    var lc = director._texLayerCache || (director._texLayerCache = {});
    var sig = _texSig(layer), ops = layer.ops || [];
    var entry = lc[layer.layerId];

    if(entry && entry.sig === sig && _ensureCovers(director, layer, ctx, entry, tileSize)) return entry.tiles;

    //`ck !== entry` because the ring aliases the live entry: when the cache hit above already
    //failed to repair, re-testing the same object just repeats the work and fails again.
    var ck = _findTexCkpt(director, layer.layerId, sig);
    if(ck && ck !== entry && _ensureCovers(director, layer, ctx, ck, tileSize)){
      lc[layer.layerId] = ck;
      return ck.tiles;
    }

    //Tail-append needs a base entry that already covers the resident set; repairing it first
    //means a stream-in mid-painting doesn't demote the append into a full replay.
    var append = !!entry && entry.sig && sig.length > entry.sig.length
              && sig.lastIndexOf(entry.sig, 0) === 0
              && _ensureCovers(director, layer, ctx, entry, tileSize);

    var store = { tiles: append ? _cloneTiles(entry.tiles) : {} };
    _replayCoverage(director, layer, ctx, store, append ? (entry.opCount || 0) : 0);

    entry = {
      sig: sig, tiles: store.tiles, opCount: ops.length,
      foot: _texFootprint(layer),
      //Everything resident right now is resolved: the replay just ran over all of it.
      covTiles: _loadedSplatSet(director)
    };
    lc[layer.layerId] = entry;
    _pushTexCkpt(director, layer.layerId, entry);
    return entry.tiles;
  }

  //--- generated route-ribbon coverage (the Paths chunk's texture) ----------------
  //A fromRoutes texture layer paints no strokes: its coverage is GENERATED from the
  //route splines (plan entry carries `routes` — an array of PathSolve.ribbonSampler fns,
  //each with an .aabb — and `routesSig`, a fingerprint of the route geometry/params).
  //Evaluated per splat texel over tiles the routes touch; cached per layer keyed by
  //routesSig. Editing a route changes the sig → clean rebuild; there is no op-log
  //tail-append subtlety because there are no ops.
  //
  //Incremental for the same reason as the painted cache, and more simply: a tile's ribbon
  //coverage is a pure world-space function of the routes, so a newly streamed tile can be
  //built on its own. This used to discard the whole cache whenever any new tile landed in
  //any route AABB — an independent second source of the camera-jump stall.
  function _routesCoverage(director, layer, tileSize){
    var rc = director._texRoutesCache || (director._texRoutesCache = {});
    var routes = layer.routes || [];
    var entry = rc[layer.layerId];
    var sig = layer.routesSig || '';

    var tiles, covTiles, only = null;
    if(entry && entry.sig === sig){
      _texPrune(director, entry);                      //bound the cache to the resident set
      var missing = _texMissing(director, entry);
      if(!missing.length) return entry.tiles;
      tiles = entry.tiles; covTiles = entry.covTiles;  //grow IN PLACE (see _ensureCovers)
      only = {};
      for(var m = 0; m < missing.length; m++) only[missing[m]] = true;
    } else {
      tiles = {}; covTiles = {};
    }

    director.splatCache.map.forEach(function(e, id){
      if(only && !only[id]) return;
      covTiles[id] = true;                             //resolved, even if it takes no coverage
      var splat = e.tile; if(!splat) return;
      var lws = tileSize * Math.pow(2, splat.lod || 0);
      var ox = splat.x * lws, oz = splat.y * lws;
      var w = splat.width, h = splat.height;
      var spacing = lws / (w > 1 ? (w - 1) : 1);      //edge-aligned texels, like the height tiles
      //Cheap reject: tile outside every route's AABB → no coverage buffer at all. And only the
      //samplers whose AABB reaches THIS tile run per texel — each one is 0 outside its box,
      //and calling every route (and every junction's atan2) on every texel of every tile any
      //route touched was most of a multi-second stall while flying over a world with roads.
      var any = false, act = [];
      for(var r = 0; r < routes.length; r++){
        var bb = routes[r].aabb;
        if(!bb){ act.push(routes[r]); continue; }
        if(!(ox > bb.maxX || ox + lws < bb.minX || oz > bb.maxZ || oz + lws < bb.minZ)){ any = true; act.push(routes[r]); }
      }
      if(!any) return;
      //Then per BLOCK of texels: a ribbon whose segment bins miss the block (mayCover) or a
      //sampler whose AABB does is 0 on every texel in it, so it is not called there. A route
      //crossing a tile touches a thin band of its blocks; the rest now cost one bin scan each.
      var data = null, BLK = 16, blk = [];
      for(var by = 0; by < h; by += BLK){
        var py1 = Math.min(h, by + BLK) - 1;
        var bz0 = oz + by * spacing, bz1 = oz + py1 * spacing;
        for(var bxp = 0; bxp < w; bxp += BLK){
          var px1 = Math.min(w, bxp + BLK) - 1;
          var bx0 = ox + bxp * spacing, bx1 = ox + px1 * spacing;
          blk.length = 0;
          for(var a = 0; a < act.length; a++){
            var f = act[a], fb = f.aabb;
            if(fb && (bx0 > fb.maxX || bx1 < fb.minX || bz0 > fb.maxZ || bz1 < fb.minZ)) continue;
            if(f.mayCover && !f.mayCover(bx0, bz0, bx1, bz1)) continue;
            blk.push(f);
          }
          var nB = blk.length;
          if(!nB) continue;
          for(var py = by; py <= py1; py++){
            var wz = oz + py * spacing, rowBase = py * w;
            for(var px = bxp; px <= px1; px++){
              var wx = ox + px * spacing, best = 0;
              for(var q = 0; q < nB; q++){
                var v = blk[q](wx, wz);
                if(v > best){ best = v; if(best >= 1) break; }
              }
              if(best > 0){ (data || (data = new Float32Array(w * h)))[rowBase + px] = best; }
            }
          }
        }
      }
      if(data){
        tiles[id] = { data: data, width: w, height: h, x: splat.x, y: splat.y, lod: splat.lod,
                      texture: { needsUpdate: false } };
      }
    });
    rc[layer.layerId] = { sig: sig, tiles: tiles, covTiles: covTiles };
    return tiles;
  }

  //Drop cache + checkpoint entries for layers no longer painted in the plan.
  function _pruneTexCache(director, plan){
    var live = {};
    for(var p = 0; p < plan.length; p++) live[plan[p].layerId] = true;
    var lc = director._texLayerCache;
    if(lc){ for(var a in lc){ if(lc.hasOwnProperty(a) && !live[a]) delete lc[a]; } }
    var ck = director._texLayerCkpt;
    if(ck){ for(var b in ck){ if(ck.hasOwnProperty(b) && !live[b]) delete ck[b]; } }
    var rc = director._texRoutesCache;
    if(rc){ for(var c in rc){ if(rc.hasOwnProperty(c) && !live[c]) delete rc[c]; } }
  }

  //LOD of a resident splat tile (0 if missing) — used to author bottom-up.
  function _lodOf(splatCache, id){
    var e = splatCache.map.get(id);
    return (e && e.tile) ? e.tile.lod : 0;
  }

  //Expand a scoped tile-id list to include every resident coarser ancestor (parent,
  //grandparent, …) of each id. A coarse tile downsamples from its finer children, so a fine
  //tile changing (paint) or streaming in must re-author the coarse tiles built from it — but
  //the dirty set the editor passes carries only the changed/new tile. Walk up the quadtree
  //here, stopping at the first non-resident ancestor. Deduped; resident-only.
  function _withResidentAncestors(splatCache, ids){
    var TM = ALand.core.tileMath, seen = {}, out = [];
    function add(id){ if(!seen[id]){ seen[id] = 1; out.push(id); } }
    for(var i = 0; i < ids.length; i++){
      var id = ids[i]; add(id);
      var e = splatCache.map.get(id); if(!e || !e.tile) continue;
      var lod = e.tile.lod, x = e.tile.x, y = e.tile.y;
      for(var up = 0; up < 32; up++){
        lod += 1; x = x >> 1; y = y >> 1;
        var pid = TM.tileId(lod, x, y);
        if(!splatCache.map.has(pid)) break;
        add(pid);
      }
    }
    return out;
  }

  //Sharpen a coarse splat tile (lod ≥ 1) by overwriting each resident finer child's quadrant
  //with a box downsample of that child's already-folded full-resolution splat (SplatGPU.
  //downsampleChildrenInto). The coarse mask fold — computed from a smoothed coarse height tile
  //— underestimates slope/curvature, so slope-gated layers drift lighter at distance / in the
  //morph band than the LOD-0 surface shows up close; downsampling the children makes far match
  //near. Quadrants whose child isn't resident keep the coarse fold (full coverage always).
  //GPU-only (child textures live in render targets); the CPU fallback path skips this.
  function _sharpenFromChildren(director, halves){
    var gpu = director._splatGPU;
    if(!gpu || !gpu.downsampleChildrenInto) return;
    var TM = ALand.core.tileMath, splat = halves.splat;
    var clod = splat.lod - 1, bx = splat.x * 2, by = splat.y * 2;
    //A child contributes only when ALL FOUR of its halves are resident — the downsample
    //merges (id, weight) pairs, so a child missing its ids would fold the coarse tile
    //against material 0 for that quadrant.
    var kids = [];
    for(var dy = 0; dy < 2; dy++){
      for(var dx = 0; dx < 2; dx++){
        var cid = TM.tileId(clod, bx + dx, by + dy);
        var cs = director.splatCache.get(cid);
        var cs2 = director.splat2Cache ? director.splat2Cache.get(cid) : null;
        var ci = director.splatIdxCache ? director.splatIdxCache.get(cid) : null;
        var ci2 = director.splatIdx2Cache ? director.splatIdx2Cache.get(cid) : null;
        if(cs && cs.texture && cs2 && cs2.texture && ci && ci.texture && ci2 && ci2.texture){
          kids.push({ w: cs.texture, w2: cs2.texture, idx: ci.texture, idx2: ci2.texture, qx: dx, qy: dy });
        }
      }
    }
    if(kids.length) gpu.downsampleChildrenInto(halves, kids);
  }

  //The four halves of one splat tile: weights 0-3 / 4-7 and their material ids. splat2 and
  //the two index halves are CREATED on demand — a project written before per-texel ids has
  //no index tiles on disk (and a 4-material map may never have had a splat2 either), but the
  //fold produces all four together, so they have to exist before it runs. A freshly created
  //half starts empty (weights 0 / ids EMPTY), which the fold overwrites wholesale.
  //Under the GPU fold the initial CPU bytes and DataTexture are BOTH dead on arrival:
  //_ensureQuadRT reassigns tile.texture to the render-target attachment (disposing what it
  //replaces) and foldTile nulls tile.data, on the very next statement. Allocating them anyway
  //cost three 256 KB Uint8Arrays plus three full texture uploads for every tile that streamed
  //in — the churn that made a camera jump expensive independently of layer count. So when the
  //GPU compositor is live the half starts EMPTY (data null, texture null) and the fold fills
  //it in. Both consumers already handle that state: TerrainDirector._idxLayersFor falls back
  //to the legacy/empty index texture when a half has no texture (the same state as no cache
  //entry at all), and the save path pulls bytes back from the render target when data is null.
  //The CPU fallback still writes real bytes + a DataTexture through _writeSplat below, so the
  //headless path is unchanged.
  //A half created here is a PLACEHOLDER until the fold below actually writes it: it holds
  //either nothing (GPU path) or an empty/all-255 fill (CPU path), neither of which is what
  //the disk tile says. It still occupies the cache slot, which is what makes the streamer
  //skip the real fetch — so it is tagged, and TerrainDirector._enqueueTile re-enqueues over
  //a tagged entry. _clearPlaceholder drops the tag the moment real content lands.
  function _tileHalves(director, id, splat){
    var gpu = !!director._splatGPU;
    function ensure(cache, fillId){
      if(!cache) return null;
      var t = cache.get(id);
      if(t) return t;
      t = { width: splat.width, height: splat.height, lod: splat.lod, x: splat.x, y: splat.y,
            data: null, texture: null };
      if(!gpu){
        var bytes = new Uint8Array(splat.width * splat.height * 4);
        if(fillId) bytes.fill(EMPTY_ID);
        _writeSplat(t, bytes, !!fillId);
      }
      t._placeholder = true;
      cache.set(id, t);
      return t;
    }
    return {
      splat: splat,
      splat2: ensure(director.splat2Cache, false),
      idx:    ensure(director.splatIdxCache, true),
      idx2:   ensure(director.splatIdx2Cache, true)
    };
  }

  //Real content has been folded into these halves — they are no longer stand-ins for a
  //disk tile, so stop re-enqueueing them.
  function _clearPlaceholder(halves){
    var keys = ['splat', 'splat2', 'idx', 'idx2'];
    for(var i = 0; i < keys.length; i++){
      var t = halves[keys[i]];
      if(t && t._placeholder) t._placeholder = false;
    }
  }

  //Author one splat tile (all four halves) from the folded layer coverage.
  //A linked library mask (plan entry .maskRef) gates a layer's coverage: it is folded INTO the
  //coverage buffer here, so both folds (GPU and CPU) see it with no shader change. A fill
  //layer becomes "paint the mask" (fill = coverage 1, so cov × mask = mask); the base layer
  //is the floor and is never gated (same as its procedural mask). Returns the buffer to fold,
  //or undefined when the layer has no linked mask (use the plain path).
  function _rasterCoverage(entry, cov, splat, ctx, heightTile){
    if(entry.isBase || !entry.maskRef || !ctx || !ctx.maskTile) return undefined;
    //Live terrain steps in the mask read the height tile of the same id (shared lattice).
    var rm = ctx.maskTile(entry.maskRef, splat, heightTile && heightTile.data);
    var n = splat.width * splat.height;
    if(!rm || rm.length !== n) return undefined;
    var out = new Float32Array(n);
    if(entry.fill){ out.set(rm); return out; }
    if(!cov) return null;
    for(var i = 0; i < n; i++) out[i] = (cov[i] || 0) * rm[i];
    return out;
  }

  //A folder's per-tile fold entry (its END marker): opacity, procedural mask and linked mask.
  //`gpu` → mask SPEC (computed in the shader); else the CPU mask buffer over the height tile.
  function _groupEntry(g, splat, heightTile, w, h, spacing, vScale, director, ctx, gpu){
    var mspec = L.normalizeMask(g.mask), active = L.maskActive(mspec);
    var rm = (g.maskRef && ctx && ctx.maskTile) ? ctx.maskTile(g.maskRef, splat, heightTile && heightTile.data) : null;
    if(rm && rm.length !== w * h) rm = null;
    if(gpu) return { mode: 'gend', group: 'end', coverage: rm, opacity: (g.opacity != null ? g.opacity : 1),
                     maskSpec: active ? mspec : null, materialIdx: -1 };
    var mask = (active && heightTile && heightTile.data)
      ? L.LayerMask.compute(mspec, heightTile.data, { width: w, height: h, spacingWorld: spacing, vScale: vScale, seaLevelN: director._seaLevelN })
      : null;
    return { group: 'end', coverage: rm, opacity: (g.opacity != null ? g.opacity : 1), mask: mask, materialIdx: -1 };
  }

  function _authorTile(director, id, plan, planMat, layerCov, nLayers, tileSize, vScale, ctx, prog, groups){
    //The order layers (and folder markers) fold in. No isolating folder → the layers as-is.
    var seq = prog;
    if(!seq){ seq = []; for(var q = 0; q < nLayers; q++) seq.push({ op: 'layer', k: q }); }
    var splat = director.splatCache.get(id);
    if(!splat) return;

    //Procedural masks read the underlying terrain surface (the height tile of the
    //same id, shared geometry), so "rock on slopes" gates by real steepness.
    var heightTile = director.heightCache.get(id);
    //A tile's splat can stream in BEFORE its height. Authoring now would treat every
    //masked layer as unmasked — a `fill` layer (auto-texture) then covers the whole tile
    //(e.g. an all-rock square). Defer: skip this tile when a non-base masked layer needs
    //height we don't have yet; the editor re-authors it when the height tile lands.
    //
    //This bail runs BEFORE _tileHalves, and that ordering is load-bearing. _tileHalves
    //INSERTS placeholder entries into the idx caches, and TileStreamer.enqueue skips any
    //id the cache already holds — so bailing AFTER the insert poisoned that id for the
    //session: the real on-disk idx tile could never stream, _idxLayersFor handed the
    //shader the all-255 empty pair, splatResident still counted the tile as ready, and
    //the patch drew flat u_fallbackColor. That was "textures missing right after a
    //project load", concentrated on the masked fill layers (rock-on-slope,
    //snow-on-altitude) which are exactly the ones this bail exists for.
    if(!heightTile || !heightTile.data){
      //A linked mask with live terrain steps (ctx.maskIsLive) reads the height tile too.
      var liveRef = function(r){ return !!(r && ctx && ctx.maskIsLive && ctx.maskIsLive(r)); };
      for(var g = 0; g < nLayers; g++){
        if(!plan[g].isBase && (L.maskActive(L.normalizeMask(plan[g].mask)) || liveRef(plan[g].maskRef))) return;
      }
      if(groups) for(var gk in groups){ if(groups.hasOwnProperty(gk) && (L.maskActive(L.normalizeMask(groups[gk].mask)) || liveRef(groups[gk].maskRef))) return; }
    }

    var halves = _tileHalves(director, id, splat);
    var splat2 = halves.splat2, idxT = halves.idx, idxT2 = halves.idx2;
    var w = splat.width, h = splat.height, n = w * h;
    var spacing = tileSize * Math.pow(2, splat.lod) / (w > 1 ? (w - 1) : 1);
    var _prof = director._texProf;

    //Tier-3 GPU fold: masks are computed IN the fold shader from the height texture (a port
    //of LayerMask.compute), so the CPU passes only the mask SPECS — no per-tile
    //LayerMask.compute, no mask upload (that CPU mask compute was the dominant sculpt-recompute
    //cost). The CPU path below stays the headless fallback (computes masks the old way), so
    //the foldTile unit tests still exercise the reference implementation.
    if(director._splatGPU){
      var _pm = _prof ? performance.now() : 0;
      var gpuLayers = [];
      for(var si = 0; si < seq.length; si++){
        var ins = seq[si];
        if(ins.op === 'begin'){ gpuLayers.push({ mode: 'gbegin', group: 'begin', coverage: null, opacity: 1, maskSpec: null, materialIdx: -1 }); continue; }
        if(ins.op === 'end'){ gpuLayers.push(_groupEntry(groups[ins.gid] || {}, splat, heightTile, w, h, spacing, vScale, director, ctx, true)); continue; }
        var k = ins.k;
        var cov = layerCov[k];
        var mspec = L.normalizeMask(plan[k].mask);
        var cdata = cov === null ? null : (cov[id] ? cov[id].data : null);
        var rc = _rasterCoverage(plan[k], cdata, splat, ctx, heightTile);
        gpuLayers.push({
          mode: plan[k].isBase ? 'base' : ((plan[k].fill && rc === undefined) ? 'fill' : 'paint'),
          coverage: rc !== undefined ? rc : cdata,
          opacity: (plan[k].opacity != null ? plan[k].opacity : 1),
          maskSpec: L.maskActive(mspec) ? mspec : null,
          materialIdx: planMat[k]
        });
      }
      var geom = { heightTex: (heightTile && heightTile.texture) ? heightTile.texture : null, spacing: spacing, vScale: vScale, seaLevelN: director._seaLevelN };
      //The four edge neighbours' height textures (same lod), so the fold's slope/curvature at a
      //border texel is the same central difference the neighbour computes. See SplatGPU's FRAG.
      var tidT = ALand.core.tileMath.tileId, nlod = splat.lod || 0, nx = (id >> 12) & 0xfff, ny = id & 0xfff;
      geom.nbrHeight = [[-1, 0], [1, 0], [0, -1], [0, 1]].map(function(d){
        var gx = nx + d[0], gy = ny + d[1];
        if(gx < 0 || gy < 0) return null;
        var t = director.heightCache.get(tidT(nlod, gx, gy));
        return (t && t.texture) ? t.texture : null;
      });
      //Baked insolation field present → hand the GPU fold the whole-map texture plus this
      //tile's field-UV rect. The rect maps the fold's vUv (fragment centres at (i+0.5)/w)
      //onto the field's world-normalized UV, edge-aligned to the height texels so cast
      //shadows register against the same ground points the surface masks read.
      var insF = director._insolationField, insTex = director._insolationTex;
      var wsize = director.mapJson && director.mapJson.bounds && director.mapJson.bounds.size;
      if(insF && insTex && wsize){
        var b = ALand.core.tileMath.tileBounds((id >> 12) & 0xfff, id & 0xfff, splat.lod, tileSize);
        geom.insolationTex = insTex;
        geom.insolUV = [
          (b.minX - 0.5 * spacing) / wsize[0], (b.minZ - 0.5 * spacing) / wsize[1],
          (w * spacing) / wsize[0],            (h * spacing) / wsize[1]
        ];
      }
      var _okGpu = false;
      //Defensive: this GPU path's runtime execution is hard to verify headless, so a throw
      //(bad uniform/state) disables GPU and falls through to the CPU fold rather than aborting
      //the whole recompute (which would blank ALL texturing).
      try { _okGpu = director._splatGPU.foldTile(halves, gpuLayers, n, geom); }
      catch(e){ console.warn('[a-land] GPU splat fold failed → CPU fallback:', e); director._splatGPU = null; director._splatGPUFailed = true; }
      if(_okGpu){
        //recompute() calls refreshSplatBindings once after the tile loop, which rebinds
        //the (possibly first-time) render-target texture onto every live patch.
        if(_prof){ _prof.fold += performance.now() - _pm; _prof.tiles++; }
        if(splat.lod >= 1) _sharpenFromChildren(director, halves);
        _clearPlaceholder(halves);
        _markModified(director, id, splat.lod);
        return;
      }
    }

    //CPU fallback (headless / no renderer): compute masks on the CPU, then fold.
    var _pm2 = _prof ? performance.now() : 0;
    var layers = [];
    for(var si2 = 0; si2 < seq.length; si2++){
      var ins2 = seq[si2];
      if(ins2.op === 'begin'){ layers.push({ group: 'begin', materialIdx: -1 }); continue; }
      if(ins2.op === 'end'){ layers.push(_groupEntry(groups[ins2.gid] || {}, splat, heightTile, w, h, spacing, vScale, director, ctx, false)); continue; }
      var k2 = ins2.k;
      var cov2 = layerCov[k2];
      var mask = null;
      var mspec2 = L.normalizeMask(plan[k2].mask);
      if(L.maskActive(mspec2) && heightTile && heightTile.data){
        mask = L.LayerMask.compute(mspec2, heightTile.data, { width: w, height: h, spacingWorld: spacing, vScale: vScale, seaLevelN: director._seaLevelN });
      }
      var cdata2 = cov2 === null ? null : (cov2[id] ? cov2[id].data : null);
      var rc2 = _rasterCoverage(plan[k2], cdata2, splat, ctx, heightTile);
      layers.push({
        isBase: !!plan[k2].isBase,
        fill: !!plan[k2].fill && rc2 === undefined,
        coverage: rc2 !== undefined ? rc2 : cdata2,
        opacity: (plan[k2].opacity != null ? plan[k2].opacity : 1),
        mask: mask,
        materialIdx: planMat[k2]
      });
    }
    if(_prof){ _prof.mask += performance.now() - _pm2; _prof.tiles++; _pm2 = performance.now(); }
    var folded = L.TextureCompositor.foldTile(layers, n);
    _writeSplat(splat, folded.splat);
    if(splat2) _writeSplat(splat2, folded.splat2);
    if(idxT) _writeSplat(idxT, folded.idx, true);
    if(idxT2) _writeSplat(idxT2, folded.idx2, true);
    if(_prof) _prof.fold += performance.now() - _pm2;

    _clearPlaceholder(halves);
    _markModified(director, id, splat.lod);
  }

  //Only LOD 0 is the saved source (mirrors HeightField.markModified). All four halves are
  //marked together: the fold rewrites ids and weights in one pass, so saving one without
  //the other would leave a project that repaints itself on the next load.
  function _markModified(director, id, lod){
    if(lod !== 0) return;
    var sets = ['_modifiedSplatTiles', '_modifiedSplat2Tiles',
                '_modifiedSplatIdxTiles', '_modifiedSplatIdx2Tiles'];
    for(var i = 0; i < sets.length; i++){
      (director[sets[i]] || (director[sets[i]] = new Set())).add(id);
    }
  }

  //Install CPU bytes onto a splat tile + (re)bind a DataTexture so the GPU shows them.
  //The decoder uploads an ImageBitmap with no CPU copy; the first compose swaps that
  //for a DataTexture backed by tile.data, which later composes update in place.
  function _writeSplat(tile, bytes, isIndex){
    tile.data = bytes;
    var tex = tile.texture;
    if(tex && tex.isDataTexture){
      tex.image.data = bytes;
      ALand.runtime.streaming.tileTouched(tile);
      return;
    }
    var next = new THREE.DataTexture(bytes, tile.width, tile.height, THREE.RGBAFormat, THREE.UnsignedByteType);
    //Index tiles are read with texelFetch only, so filtering never applies — Nearest is the
    //honest declaration and stops any driver path from lerping a material id.
    var filt = isIndex ? THREE.NearestFilter : THREE.LinearFilter;
    next.minFilter = filt;
    next.magFilter = filt;
    next.wrapS = THREE.ClampToEdgeWrapping;
    next.wrapT = THREE.ClampToEdgeWrapping;
    next.generateMipmaps = false;
    next.premultiplyAlpha = false;
    next.colorSpace = THREE.NoColorSpace;
    next.needsUpdate = true;
    tile.texture = next;
    if(tex && tex.dispose) tex.dispose();
    //The tile keeps its LAYER across this swap -- the patches bound to it are holding an
    //integer, not a texture reference, so they need no re-binding at all. Only the pixels
    //behind that layer have to catch up.
    ALand.runtime.streaming.tileTouched(tile);
  }

})();
