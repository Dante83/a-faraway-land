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
    recompute: function(director, plan, ctx, opts){
      if(!director || !director._ready) return;
      var splatCache = director.splatCache;
      if(!splatCache || !splatCache.map) return;
      var lib = director.materialLibrary;
      if(!lib || !lib.ready) return;            //materials not loaded yet — retried on next trigger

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
      for(var t = 0; t < ids.length; t++){
        _authorTile(director, ids[t], effPlan, effMat, layerCov, nLayers, tileSize, vScale);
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

      for(var i = 0; i < n; i++){
        var nT = 0, remaining = 1;
        for(var k = nLayers - 1; k >= 0; k--){    //top → bottom (painter's over)
          var lay = layers[k];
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
          var add = remaining * a;
          if(add > 0){
            if(acc[mi] === 0) touched[nT++] = mi;
            acc[mi] += add;
            remaining -= add;
          }
          if(remaining <= 0.0001) break;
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
    cloneLayerCoverage: function(director, layer, ctx){
      var tileSize = director.heightSource ? director.heightSource.tileSize : 256;
      return { tiles: _cloneTiles(_layerCoverage(director, layer, ctx, tileSize)) };
    },

    //Paint one in-flight dab into a preview store (see _paintOneDab). The bridge then calls
    //recompute({ tileIds, previewLayerId, previewCoverage: store.tiles }) to fold it live.
    paintPreviewDab: function(director, store, spec){ _paintOneDab(director, store, spec); },

    //Install an already-resolved coverage `tiles` map as the layer's cache entry for its
    //CURRENT op log — the commit shortcut. The live preview already painted (pre-stroke
    //coverage + this stroke's dabs) into its store, which is byte-identical to replaying the
    //just-committed op over the cache IF the preview used the committed brush params (the
    //bridge ensures this by capturing first-dab params). Promoting it means the post-commit
    //recompute is a CACHE HIT → zero replay (kills the "lag after painting on a new layer":
    //a fresh layer otherwise full-replays its whole log on commit). `layer` = a fold-plan
    //entry whose `ops` already include the committed stroke.
    promoteLayerCoverage: function(director, layer, ctx, tiles){
      if(!tiles) return;
      var lc = director._texLayerCache || (director._texLayerCache = {});
      var entry = {
        sig: _texSig(layer), tiles: tiles, opCount: (layer.ops || []).length,
        foot: _texFootprint(layer), hasBucket: _texHasBucket(layer),
        loadedAtReplay: _loadedSplatSet(director)
      };
      lc[layer.layerId] = entry;
      _pushTexCkpt(director, layer.layerId, entry);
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

  function _replayCoverage(director, layer, ctx, store, startOp){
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
          field: new ALand.runtime.tools.CoverageField(director, store),
          selection: tp.selection, pivotX: tp.pivotX, pivotZ: tp.pivotZ,
          dx: tp.dx, dz: tp.dz, angle: tp.angle, scale: tp.scale, mode: tp.mode, cutOnly: tp.cutOnly,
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
      if(op.kind === 'covgrid'){
        var gp = op.payload || {};
        var gAsset = (gp.srcId && ctx && ctx.resolveBake) ? ctx.resolveBake(gp.srcId) : null;
        if(gAsset && gAsset.delta){
          var gsrc = _gridSource(gAsset);
          var gts = director.heightSource ? director.heightSource.tileSize : 256;
          var rox = gAsset.originX || 0, roz = gAsset.originZ || 0;
          var rsx = gAsset.spanX || 1, rsz = gAsset.spanZ || 1;
          director.splatCache.map.forEach(function(e, id){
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
                var v = gsrc.sample(gox + px * spacing, wz);
                if(v > data[rowBase + px]) data[rowBase + px] = v;
              }
            }
          });
        }
        continue;
      }
      if(op.kind !== 'stroke') continue;
      var toolId = op.toolId;
      if(toolId === 'bucket'){ _primeCoverage(director, store, 1); continue; }
      var p = op.payload || {};
      var dabs = p.dabs || [];
      var tip = (ctx && ctx.resolveTip) ? ctx.resolveTip(p.tipId) : null;
      for(var d = 0; d < dabs.length; d++){
        _paintOneDab(director, store, {
          toolId: toolId, worldX: dabs[d].worldX, worldZ: dabs[d].worldZ,
          radius: p.radius, strength: p.strength, invert: p.invert,
          hardness: p.hardness, squareness: p.squareness,
          tip: tip, tipRotation: dabs[d].rotation,
          selection: p.selection || null
        });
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
  function _paintOneDab(director, store, spec){
    if(spec.toolId === 'bucket'){ _primeCoverage(director, store, 1); return; }
    var smooth = ALand.runtime.tools.registry.get('smooth');
    var blur = (spec.toolId === 'blur' || spec.toolId === 'smudge') && smooth;
    var kernel = blur ? smooth : COVER;
    var invert = (spec.toolId === 'eraser') ? !spec.invert : !!spec.invert;
    director.paintStroke({
      tool: kernel,
      field: new ALand.runtime.tools.CoverageField(director, store),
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
      selection: spec.selection || null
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

  //True if any op is a bucket flood-fill — those touch EVERY loaded tile, so the entry
  //must re-replay whenever any new tile streams in (a per-dab footprint can't express that).
  function _texHasBucket(layer){
    var ops = layer.ops || [];
    //A transform can re-deposit coverage onto ANY tile (not just its source footprint),
    //so — like a bucket — it must force a re-replay whenever a new tile streams in.
    //'covgrid' (whole-world generated coverage, e.g. the shore band) is the same shape:
    //a fresh tile inside the grid's region needs its coverage authored on arrival.
    for(var i = 0; i < ops.length; i++){ var o = ops[i].op; if(o && (o.toolId === 'bucket' || o.kind === 'transform' || o.kind === 'covgrid')) return true; }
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

  //--- generated route-ribbon coverage (the Paths chunk's texture) ----------------
  //A fromRoutes texture layer paints no strokes: its coverage is GENERATED from the
  //route splines (plan entry carries `routes` — an array of PathSolve.ribbonSampler fns,
  //each with an .aabb — and `routesSig`, a fingerprint of the route geometry/params).
  //Evaluated per splat texel over tiles the routes touch; cached per layer keyed by
  //routesSig + the loaded-tile set (a new tile inside a route's AABB rebuilds, same
  //spatial rule as the painted cache). Editing a route changes the sig → clean rebuild;
  //there is no op-log tail-append subtlety because there are no ops.
  function _routesCoverage(director, layer, tileSize){
    var rc = director._texRoutesCache || (director._texRoutesCache = {});
    var routes = layer.routes || [];
    var entry = rc[layer.layerId];
    var sig = layer.routesSig || '';
    if(entry && entry.sig === sig && _routesCovered(director, entry, routes, tileSize)) return entry.tiles;
    var tiles = {};
    director.splatCache.map.forEach(function(e, id){
      var splat = e.tile; if(!splat) return;
      var lws = tileSize * Math.pow(2, splat.lod || 0);
      var ox = splat.x * lws, oz = splat.y * lws;
      var w = splat.width, h = splat.height;
      var spacing = lws / (w > 1 ? (w - 1) : 1);      //edge-aligned texels, like the height tiles
      //Cheap reject: tile outside every route's AABB → no coverage buffer at all.
      var any = false;
      for(var r = 0; r < routes.length; r++){
        var bb = routes[r].aabb;
        if(bb && !(ox > bb.maxX || ox + lws < bb.minX || oz > bb.maxZ || oz + lws < bb.minZ)){ any = true; break; }
      }
      if(!any) return;
      var data = new Float32Array(w * h), touched = false;
      for(var py = 0; py < h; py++){
        var wz = oz + py * spacing, rowBase = py * w;
        for(var px = 0; px < w; px++){
          var wx = ox + px * spacing, best = 0;
          for(var q = 0; q < routes.length; q++){
            var v = routes[q](wx, wz);
            if(v > best){ best = v; if(best >= 1) break; }
          }
          if(best > 0){ data[rowBase + px] = best; touched = true; }
        }
      }
      if(touched){
        tiles[id] = { data: data, width: w, height: h, x: splat.x, y: splat.y, lod: splat.lod,
                      texture: { needsUpdate: false } };
      }
    });
    rc[layer.layerId] = { sig: sig, tiles: tiles, loadedAtBuild: _loadedSplatSet(director) };
    return tiles;
  }

  //Spatial validity for the generated coverage: any splat tile NEW since the build that
  //overlaps a route AABB means the cache no longer covers the loaded terrain.
  function _routesCovered(director, entry, routes, tileSize){
    var loaded = entry.loadedAtBuild || {}, covered = true;
    director.splatCache.map.forEach(function(e, id){
      if(!covered || loaded[id] || !e.tile) return;
      var t = e.tile, lws = tileSize * Math.pow(2, t.lod || 0);
      var x0 = t.x * lws, x1 = x0 + lws, z0 = t.y * lws, z1 = z0 + lws;
      for(var r = 0; r < routes.length; r++){
        var bb = routes[r].aabb;
        if(bb && !(x0 > bb.maxX || x1 < bb.minX || z0 > bb.maxZ || z1 < bb.minZ)){ covered = false; return; }
      }
    });
    return covered;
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
  function _tileHalves(director, id, splat){
    function ensure(cache, fillId){
      if(!cache) return null;
      var t = cache.get(id);
      if(t) return t;
      var bytes = new Uint8Array(splat.width * splat.height * 4);
      if(fillId) bytes.fill(EMPTY_ID);
      t = { width: splat.width, height: splat.height, lod: splat.lod, x: splat.x, y: splat.y,
            data: bytes, texture: null };
      _writeSplat(t, bytes, !!fillId);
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

  //Author one splat tile (all four halves) from the folded layer coverage.
  function _authorTile(director, id, plan, planMat, layerCov, nLayers, tileSize, vScale){
    var splat = director.splatCache.get(id);
    if(!splat) return;
    var halves = _tileHalves(director, id, splat);
    var splat2 = halves.splat2, idxT = halves.idx, idxT2 = halves.idx2;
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
      for(var k = 0; k < nLayers; k++){
        var cov = layerCov[k];
        var mspec = L.normalizeMask(plan[k].mask);
        gpuLayers.push({
          mode: plan[k].isBase ? 'base' : (plan[k].fill ? 'fill' : 'paint'),
          coverage: cov === null ? null : (cov[id] ? cov[id].data : null),
          opacity: (plan[k].opacity != null ? plan[k].opacity : 1),
          maskSpec: L.maskActive(mspec) ? mspec : null,
          materialIdx: planMat[k]
        });
      }
      var geom = { heightTex: (heightTile && heightTile.texture) ? heightTile.texture : null, spacing: spacing, vScale: vScale, seaLevelN: director._seaLevelN };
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
        _markModified(director, id, splat.lod);
        return;
      }
    }

    //CPU fallback (headless / no renderer): compute masks on the CPU, then fold.
    var _pm2 = _prof ? performance.now() : 0;
    var layers = [];
    for(var k2 = 0; k2 < nLayers; k2++){
      var cov2 = layerCov[k2];
      var mask = null;
      var mspec2 = L.normalizeMask(plan[k2].mask);
      if(L.maskActive(mspec2) && heightTile && heightTile.data){
        mask = L.LayerMask.compute(mspec2, heightTile.data, { width: w, height: h, spacingWorld: spacing, vScale: vScale, seaLevelN: director._seaLevelN });
      }
      layers.push({
        isBase: !!plan[k2].isBase,
        fill: !!plan[k2].fill,
        coverage: cov2 === null ? null : (cov2[id] ? cov2[id].data : null),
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
      tex.needsUpdate = true;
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
  }

})();
