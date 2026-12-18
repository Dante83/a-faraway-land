//LayerReplay — re-executes recorded Operations through the REAL BrushEngine.
//
//Authoring truth lives in the op logs; the live heightfield is a cache of the last
//replay. To rebuild that cache (after delete-op, or a visibility/opacity change) we
//reset the height to base (see TerrainCompositor) and replay the surviving ops in
//global action order. A height stroke was recorded as an ordered DAB list, and the
//live editor applies one paintStroke per dab — so replaying dab-by-dab reproduces the
//exact same sequence the BrushEngine saw, which is what makes neighbour-reading kernels
//(smooth/erode/ridge) deterministic.
//
//Classic ES5. Drives director.paintStroke; reuses the tool registry + brush tips.

ALand.runtime = ALand.runtime || {};
ALand.runtime.layers = ALand.runtime.layers || {};

(function(){
  var L = ALand.runtime.layers;

  //Rebuild the per-dab stroke opts for one dab of a recorded stroke op. ctx supplies
  //a fresh field per call and a tip resolver (tipId → decoded BrushTip | null).
  function dabOpts(op, dab, opacity, ctx){
    var tools = ALand.runtime.tools;
    var p = op.payload || {};
    var opts = {
      tool: tools.registry.get(op.toolId),
      field: ctx.field(),
      worldX: dab.worldX, worldZ: dab.worldZ,
      radius: p.radius,
      //RAW slider position. Opacity rides separately (below) so the engine can apply it
      //once, linearly, to whichever weight the kernel actually uses.
      strength: (p.strength != null ? p.strength : 1),
      invert: !!p.invert,
      params: op.params || {},
      hardness: p.hardness || 0,
      squareness: p.squareness || 0,
      //Both linear amplitude scales, combined: the stroke's own flow (frozen at author
      //time) and the layer's opacity. The engine applies the product AFTER the log map —
      //folding either into `strength` would slide the position along the curve instead.
      opacity: (p.flow != null ? p.flow : 1) * (opacity != null ? opacity : 1),
      dabGain: p.dabGain || 1,
      //The layer folds with an absolute blend (ctx.absolute, per layer — TerrainCompositor):
      //level tools set the level in this isolated replay. See flatten.js.
      absolute: ctx.absolute ? 'set' : undefined,
      snapLod: (p.snapLod != null) ? p.snapLod : undefined,
      //Nobody undoes a replayed dab — the op log is the history. Without this every replayed
      //dab built before/after tile copies and a per-tile journal patch, and replay() held them
      //all until it returned: peak memory proportional to the layer's whole history.
      replay: true
    };
    var tip = ctx.resolveTip ? ctx.resolveTip(p.tipId) : null;
    if(tip){ opts.tip = tip; opts.tipRotation = dab.rotation || 0; }
    //Re-apply the stroke's pixel-region clip (marquee/lasso) so a replayed/undone height
    //edit stays inside the same region it was painted through.
    if(p.selection) opts.selection = p.selection;
    return opts;
  }

  //Replay an ordered list of [{op, opacity}] through the director. Returns the
  //fresh undo commands grouped by layerId so the caller can rebuild per-layer history.
  //Only height ('geom') strokes are replayed here; splat/object replay is a later seam.
  L.LayerReplay = {
    //Set to true by replay() whenever a grid op (bake/smooth/noise/captured transform)
    //could not resolve its delta asset, so the caller can tell "this layer contributes
    //nothing" apart from "this layer's assets weren't loaded yet". Caching the second as
    //if it were the first is how a whole bake silently vanished from part of the world:
    //at boot the worker replay is dispatched from _replayAsync, which only ships
    //B._bakeAssets[gid] if loadGridAssets() has already resolved it. Miss that window and
    //the layer replays to base + NOTHING, and the empty result is installed under the real
    //op signature — a permanent cache hit, since sig and spatial coverage both check out.
    //Hiding and re-showing the layer prunes the entry and fixes it, which is exactly the
    //symptom Dante saw. See TerrainCompositor._layerResult.
    //STICKY within a scope: a layer's resolve calls replay() several times (the append
    //tail, the checkpoint split), so replay only ever SETS the flag. Callers open a scope
    //with beginReplayScope() and read the flag once at the end.
    unresolvedGrid: false,
    beginReplayScope: function(){ L.LayerReplay.unresolvedGrid = false; },
    replay: function(director, orderedOps, ctx){
      var commandsByLayer = {};
      for(var i = 0; i < orderedOps.length; i++){
        var entry = orderedOps[i], op = entry.op;
        if(!op) continue;
        //Selection transform. Committed transforms carry a FROZEN delta grid (deltaId →
        //asset, captured against the on-screen composite at commit time) and replay
        //exactly like a bake: re-apply the delta over the current tiles. That's what
        //makes "cut what you see" survive a re-fold/reload — the parametric fallback
        //below (legacy ops, or an unresolvable asset id) rebuilds its source from the
        //replayed field and can only ever cut this layer's own contribution. Height
        //field only here; coverage transforms replay in TextureCompositor.
        if(op.kind === 'transform'){
          var tp = op.payload || {};
          if(tp.field && tp.field !== 'height') continue;
          var tAsset = (tp.deltaId && ctx.resolveBake) ? ctx.resolveBake(tp.deltaId) : null;
          if(tAsset && tAsset.delta){ _applyBakeDelta(director, tAsset); continue; }
          if(tp.deltaId){
            L.LayerReplay.unresolvedGrid = true;
            //Captured op whose asset is gone (old save without assets/): replaying the
            //parametric form would produce a DIFFERENT edit than the user committed —
            //skip instead, matching an unresolvable bake.
            console.warn('[a-land] transform delta ' + tp.deltaId + ' unresolved — op skipped');
            continue;
          }
          var tcmd = director.getBrushEngine().applySelectionTransform({
            field: ctx.field(), selection: tp.selection,
            pivotX: tp.pivotX, pivotZ: tp.pivotZ, dx: tp.dx, dz: tp.dz,
            angle: tp.angle, scale: tp.scale, scaleX: tp.scaleX, scaleZ: tp.scaleZ, scaleY: tp.scaleY,
            mode: tp.mode, cutOnly: tp.cutOnly
          });
          if(tcmd && tcmd.patches && tcmd.patches.length){
            (commandsByLayer[op.layerId] = commandsByLayer[op.layerId] || []).push(_composite(tcmd.patches));
          }
          continue;
        }
        //Erosion bake: NOT a dab replay. The bake was computed once against the
        //composited surface and stored as a full-field height delta (referenced by id;
        //resolved via ctx.resolveBake). Here we just re-apply that delta over the
        //base-reset tiles, so this layer's isolated result is base + delta. The fold
        //then adds it ('add' blend) — opacity/mask are applied there, NOT here, so we
        //write the FULL delta. Undo is op-log based (delete the op → re-fold without it),
        //so no per-stroke patches are produced.
        //Erosion bake AND whole-field Smooth are the SAME machinery: a frozen height delta
        //grid (referenced by id) re-applied over the base-reset tiles. Smooth's delta is a
        //relaxation (smoothed − surface); bake's is the erosion. Both fold via 'add'.
        if(op.kind === 'bake' || op.kind === 'smooth'){
          var asset = ctx.resolveBake ? ctx.resolveBake(op.payload && op.payload.bakeId) : null;
          if(asset && asset.delta) _applyBakeDelta(director, asset);
          else if(op.payload && op.payload.bakeId) L.LayerReplay.unresolvedGrid = true;
          continue;
        }
        //Live noise layer: the op carries only PARAMS ({type, seed, params, resolution…});
        //ctx.resolveNoise turns them into a whole-world delta grid (generated on demand
        //and cached by content hash — see the editor's _resolveNoiseField, or NoiseField
        //directly in tests/workers). From here it is bake machinery verbatim: the grid is
        //the single producer at every lod, so GPU/CPU generation differences can never
        //split live vs re-streamed tiles. Flattening a noise layer just swaps this op for
        //a kind:'bake' op referencing the frozen grid.
        if(op.kind === 'noise'){
          var nAsset = ctx.resolveNoise ? ctx.resolveNoise(op) : null;
          if(nAsset && nAsset.delta) _applyBakeDelta(director, nAsset);
          else L.LayerReplay.unresolvedGrid = true;
          continue;
        }
        //Clear: wipe everything this layer painted up to here. During an isolated layer
        //replay the live tiles hold ONLY this layer's edits, so restoring base = dropping
        //them; we also zero the coverage accumulator so the cleared region stops counting
        //as touched. Ops after the clear (paint-after-clear) then build back up from base.
        if(op.kind === 'clear'){
          _resetTilesToBase(director);
          var ca = director._coverageAccum;
          if(ca){ for(var ck in ca){ if(ca.hasOwnProperty(ck)) delete ca[ck]; } }
          //Wipe the in-replay journal too: the compositor snapshots the journal per layer
          //right after this replay, so it must reflect paint-after-clear only.
          director._heightJournal.clear();
          continue;
        }
        if(op.kind !== 'stroke') continue;
        if(op.payload && op.payload.mode && op.payload.mode !== 'geom') continue;
        if(!ALand.runtime.tools.registry.get(op.toolId)) continue;
        var dabs = (op.payload && op.payload.dabs) || [];
        var patches = [];
        //Clone: freeze this layer's surface over the SOURCE footprint (dabs + radius, shifted
        //by the drag's offset) before its own dabs rewrite it — the same pre-stroke layer
        //surface the live drag read. Offset 0: these tiles hold only this layer.
        var clone = null;
        if(op.toolId === 'stamp' && op.payload && op.payload.cloneOffset && dabs.length){
          clone = _cloneSourceFor(director, op.payload, ctx.field());
        }
        for(var d = 0; d < dabs.length; d++){
          var dop = dabOpts(op, dabs[d], entry.opacity, ctx);
          if(clone){ dop.cloneOffset = op.payload.cloneOffset; dop.cloneSourceSnapshot = clone; }
          var cmd = director.paintStroke(dop);
          if(cmd && cmd.patches){ for(var k = 0; k < cmd.patches.length; k++) patches.push(cmd.patches[k]); }
        }
        if(patches.length){
          (commandsByLayer[op.layerId] = commandsByLayer[op.layerId] || []).push(_composite(patches));
        }
      }
      return commandsByLayer;
    }
  };

  //A Clone op's frozen source (see stamp.js): copy the replayed tiles under the source
  //footprint, then sample them as the layer surface (no live composite ⇒ offset 0).
  function _cloneSourceFor(director, p, field){
    var off = p.cloneOffset, r = p.radius || 0, dabs = p.dabs;
    var minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for(var i = 0; i < dabs.length; i++){
      var x = dabs[i].worldX + off.x, z = dabs[i].worldZ + off.z;
      if(x < minX) minX = x; if(x > maxX) maxX = x; if(z < minZ) minZ = z; if(z > maxZ) maxZ = z;
    }
    var eng = director.getBrushEngine();
    var rows = eng.copyRowsInBox(field, minX - r - 2, minZ - r - 2, maxX + r + 2, maxZ + r + 2);
    return eng.buildLayerCloneSource(field, function(id){ return rows[id] || null; }, null);
  }

  //Bilinear sample of a grid (w×h) at float cell coords, edge-clamped.
  function _sampleGrid(g, w, h, fx, fy){
    if(fx < 0) fx = 0; else if(fx > w - 1) fx = w - 1;
    if(fy < 0) fy = 0; else if(fy > h - 1) fy = h - 1;
    var x0 = fx | 0, y0 = fy | 0;
    var x1 = x0 < w - 1 ? x0 + 1 : x0, y1 = y0 < h - 1 ? y0 + 1 : y0;
    var tx = fx - x0, ty = fy - y0;
    var a = g[y0 * w + x0], b = g[y0 * w + x1], c = g[y1 * w + x0], d = g[y1 * w + x1];
    return a * (1 - tx) * (1 - ty) + b * tx * (1 - ty) + c * (1 - tx) * ty + d * tx * ty;
  }

  //LOD-aware sample: the delta grid is authored at (≈)LOD-0 resolution, so a fine tile
  //reads it 1:1 (bilinear), but a COARSE tile whose texel spans many grid cells
  //BOX-AVERAGES that footprint — the band-limited downsample. Point-sampling a coarse
  //tile instead aliases (it grabs one of the N cells under the texel and misses the
  //channels/peaks), and the CDLOD morph sliding vertices across aliased data flickers.
  //Consistency, not the filter choice, is what kills seams: this function is the ONE
  //producer for grid deltas at every lod, on live apply, replay, and stream-in alike.
  //`r` is the texel's half-footprint in grid cells; r<0.75 → bilinear.
  //
  //A SHARP asset (water's Channels carve) is read bilinearly at LOD 0 however fine its grid.
  //The box suits a smooth field, but the carve is creases: a 0.25 m cut against uncut ground.
  //Boxed over the metre a texel spans, a cut 2.4 m deep at the texel came out 1.1 m, while the
  //ground it was added to is the texel's own height, not a box. So every steep cut edge kept a
  //fin of the old slope (spikes 0.5-1.4 m tall, and a lip smeared over a metre: checkerboard-
  //islands' crater outlet, 2026-12-17). Read at the texel, the 1 m ground holds exactly the
  //carved surface at every texel. Coarse lods still box (far away, and they must not alias).
  function _gridRadius(asset, wpp, lod){
    var gr = (wpp * asset.w) / (2 * (asset.spanX || asset.worldX || 1));
    return (asset.sharp && !(lod > 0)) ? 0.5 : gr;
  }
  L.LayerReplay._gridRadius = _gridRadius;
  function _sampleGridArea(g, w, h, fx, fy, r){
    if(r < 0.75) return _sampleGrid(g, w, h, fx, fy);
    var x0 = Math.round(fx - r), x1 = Math.round(fx + r);
    var y0 = Math.round(fy - r), y1 = Math.round(fy + r);
    if(x0 < 0) x0 = 0; if(x1 > w - 1) x1 = w - 1;
    if(y0 < 0) y0 = 0; if(y1 > h - 1) y1 = h - 1;
    var sum = 0, cnt = 0;
    for(var y = y0; y <= y1; y++){ var rb = y * w; for(var x = x0; x <= x1; x++){ sum += g[rb + x]; cnt++; } }
    return cnt ? sum / cnt : 0;
  }

  //Apply a stored bake/smooth delta grid to ONE cached tile. Shared by the layer replay
  //(over base-reset tiles, opacity 1 — the fold applies opacity/mask) and by the editor's
  //stream-in coherence hook (layer-bridge), which re-applies every visible bake grid —
  //scaled by its layer's opacity — to a freshly decoded tile. Bake deltas never enter the
  //height journal, so stream-in = journal (strokes) + these grids, applied exactly once.
  //The delta grid spans a world-space REGION with cell CENTRES at (i+0.5)/n of the span
  //(matching bridge.sampleHeightGrid): a whole-world bake omits originX/originZ/spanX/spanZ
  //(defaults cover [0..worldX]×[0..worldZ]), while a selection-transform delta carries its
  //union-AABB region so the grid maps across just that footprint. Each texel samples the
  //grid at its world position — bilinear at LOD-0, box-averaged on coarser tiles (the
  //band-limited downsample; see _sampleGridArea). Identical at live apply, replay, and
  //stream-in, so every lod's tiles agree with their re-streamed twins. Coverage is
  //written into director._coverageAccum only when set (replay); texels outside the
  //region are left untouched (no edge smear).
  //`isolated` (a layer's own replay over base: _applyBakeDelta, the compositor's grid derive)
  //writes UNCLAMPED. That result is never shown — the fold takes (result − base) and clamps the
  //composite — and clamping it there lost every lowering grid op wherever the pristine ground
  //sits on the encoding floor: a world built up from a flat −50 m seabed replayed a Height
  //Curve, a Lower, an erosion cut onto 0 and kept nothing. Everything else (stream-in onto the
  //composite, live apply) still clamps: those tiles ARE the ground.
  function applyBakeAssetToTile(director, t, id, asset, opacity, isolated){
    if(!t || !t.data || !asset || !asset.delta) return;
    var op = (opacity != null ? opacity : 1); if(op <= 0) return;
    var tileSize = director.heightSource ? director.heightSource.tileSize : 256;
    var dg = asset.delta, gw = asset.w, gh = asset.h;
    var worldX = asset.worldX || 1, worldZ = asset.worldZ || 1;
    var rox = asset.originX || 0, roz = asset.originZ || 0;
    var rsx = asset.spanX || worldX, rsz = asset.spanZ || worldZ;
    var lod = t.lod || 0, lodWorldSize = tileSize * (1 << lod);
    var wpp = lodWorldSize / (tileSize - 1);
    var originX = t.x * lodWorldSize, originZ = t.y * lodWorldSize;
    //Cheap reject: tile entirely outside the asset's region.
    if(originX > rox + rsx || originX + lodWorldSize < rox ||
       originZ > roz + rsz || originZ + lodWorldSize < roz) return;
    //Capture this tile's pristine base the first time the bake touches it (non-destructive).
    if(director._onTilePreEdit) director._onTilePreEdit(id, lod, t);
    var covAccum = director._coverageAccum;
    var W = t.width, H = t.height, data = t.data;
    var cb = covAccum ? (covAccum[id] || (covAccum[id] = new Float32Array(data.length))) : null;
    //Texel half-footprint in delta-grid cells: one tile texel spans `wpp` world units,
    //which is wpp/(spanX/gw) grid cells; half of that is the box-average radius. ~0.5 at
    //LOD-0 (1:1 → bilinear), grows with LOD so coarse tiles downsample the LOD-0 edit.
    var gr = _gridRadius(asset, wpp, lod);
    var touched = false;
    for(var py = 0; py < H; py++){
      var wz = originZ + py * wpp;
      if(wz < roz || wz > roz + rsz) continue;
      var fy = (wz - roz) / rsz * gh - 0.5, rowBase = py * W;
      for(var px = 0; px < W; px++){
        var wx = originX + px * wpp;
        if(wx < rox || wx > rox + rsx) continue;
        var dv = _sampleGridArea(dg, gw, gh, (wx - rox) / rsx * gw - 0.5, fy, gr) * op;
        if(dv > -1e-7 && dv < 1e-7) continue;
        var i = rowBase + px;
        var nv = data[i] + dv;
        if(!isolated){ if(nv < 0) nv = 0; else if(nv > 1) nv = 1; }
        data[i] = nv;
        if(cb) cb[i] = 1;
        touched = true;
      }
    }
    if(touched){
      ALand.runtime.streaming.tileTouched(t);
      if(lod === 0 && director._modifiedHeightTiles) director._modifiedHeightTiles.add(id);
      if(director.worldAuthority) director.worldAuthority.invalidateTile(lod, t.x, t.y, 'bake');
    }
  }
  L.LayerReplay.applyBakeAssetToTile = applyBakeAssetToTile;

  //THE INVERSE OF THE WRITE ABOVE, evaluated at a world point: what did this asset's delta
  //actually ADD to the ground here, as the ground can actually report it?
  //
  //⚠ THIS IS NOT "sample the delta grid at (x,z)", AND THE DIFFERENCE IS METRES.
  //applyBakeAssetToTile does not add a continuous field to a continuous surface. It adds the
  //grid, resampled onto the TEXEL LATTICE, to a heightfield that only exists at texels — and
  //getHeightAt then reads that lattice back bilinearly. A carve delta has creases in it (the
  //road's edge, the shoulder's shoulder), and a crease resampled from a 1 m carve grid onto a
  //~1 m texel lattice is NOT the crease you started with.
  //
  //So anyone recovering the pre-carve surface as `getHeightAt − delta` must subtract THE SAME
  //RESAMPLED FIELD, or the surface they recover is wrong by the resampling — measured at 0.67 m
  //on an ordinary hillside road, in a groove down one side and a ridge down the other. That
  //phantom ground is then what the next bake carves against. Hence tests/test-paths/check-fixpoint.js:
  //bake it twice, get the same grid.
  //
  //`lod` must be the lod getHeightAt would answer from here (director.residentLodAt), because
  //that is the lattice the height was read off; the box radius `gr` grows with it exactly as the
  //write's does, so the inversion is exact at any resolution — which is why residency stops
  //mattering rather than having to be forced.
  function appliedDeltaAt(director, asset, worldX, worldZ, opacity, lod){
    if(!asset || !asset.delta) return 0;
    var op = (opacity != null ? opacity : 1); if(op <= 0) return 0;
    var tileSize = (director && director.heightSource) ? director.heightSource.tileSize : 256;
    var L = lod > 0 ? lod : 0;
    var wpp = (tileSize * (1 << L)) / (tileSize - 1);
    var dg = asset.delta, gw = asset.w, gh = asset.h;
    var rox = asset.originX || 0, roz = asset.originZ || 0;
    var rsx = asset.spanX || asset.worldX || 1, rsz = asset.spanZ || asset.worldZ || 1;
    if(worldX < rox - wpp || worldX > rox + rsx + wpp ||
       worldZ < roz - wpp || worldZ > roz + rsz + wpp) return 0;
    var gr = _gridRadius(asset, wpp, L);
    //The texel lattice is GLOBAL: a tile's origin is tx*(tileSize-1)*wpp, so texel centres land
    //on multiples of wpp world-wide and a point's four neighbours are the same four whichever
    //tile answers for it.
    var fi = worldX / wpp, fj = worldZ / wpp;
    var i0 = Math.floor(fi), j0 = Math.floor(fj);
    var tx = fi - i0, tz = fj - j0, acc = 0;
    for(var dj = 0; dj <= 1; dj++){
      var wz = (j0 + dj) * wpp, wy = dj ? tz : 1 - tz;
      if(wy <= 0) continue;
      //A texel outside the asset's region was SKIPPED by the write (no edge smear), so it
      //contributes nothing here either — clamping into the grid instead would invent a delta the
      //ground never received.
      if(wz < roz || wz > roz + rsz) continue;
      var fy = (wz - roz) / rsz * gh - 0.5;
      for(var di = 0; di <= 1; di++){
        var wx = (i0 + di) * wpp, w = (di ? tx : 1 - tx) * wy;
        if(w <= 0 || wx < rox || wx > rox + rsx) continue;
        acc += w * _sampleGridArea(dg, gw, gh, (wx - rox) / rsx * gw - 0.5, fy, gr);
      }
    }
    return acc * op;
  }
  L.LayerReplay.appliedDeltaAt = appliedDeltaAt;

  //Take a world-covering asset back out of a uniform n x n grid sampled off the LOD-0 tiles
  //(BakeInputAssembler: cell centres, bilinear between texels). Same field as appliedDeltaAt,
  //which would box-sample the asset four times per cell: here each texel is resampled once and
  //the cells read the lattice.
  //
  //Water's Channels carve is stored at the solve's cells (0.25-0.5 m) and the terrain holds one
  //height a metre. Subtracting the carve itself left notches and spikes metres high along every
  //steep bank and fall, so each re-solve routed its rivers round the ghost of the last carve
  //(checkerboard-islands, 2026-12-17).
  function subtractAppliedDelta(director, asset, opacity, grid, n, worldX, worldZ){
    if(!asset || !asset.delta) return;
    var tileSize = (director && director.heightSource) ? director.heightSource.tileSize : 256;
    var wpp = tileSize / (tileSize - 1);
    var tw = Math.ceil(worldX / wpp) + 2, th = Math.ceil(worldZ / wpp) + 2;
    var tex = new Float32Array(tw * th);
    for(var j = 0; j < th; j++){
      for(var i = 0; i < tw; i++) tex[j * tw + i] = appliedDeltaAt(director, asset, i * wpp, j * wpp, opacity, 0);
    }
    for(var y = 0; y < n; y++){
      var fz = (y + 0.5) / n * worldZ / wpp, z0 = fz | 0, tz = fz - z0;
      for(var x = 0; x < n; x++){
        var fx = (x + 0.5) / n * worldX / wpp, x0 = fx | 0, tx = fx - x0, k = z0 * tw + x0;
        var v = (tex[k] * (1 - tx) + tex[k + 1] * tx) * (1 - tz) + (tex[k + tw] * (1 - tx) + tex[k + tw + 1] * tx) * tz;
        if(v) grid[y * n + x] -= v;
      }
    }
  }
  L.LayerReplay.subtractAppliedDelta = subtractAppliedDelta;

  //Apply a stored erosion delta grid over EVERY cached LOD tile, the layer-isolated way:
  //the tiles were just reset to base, so adding the delta yields base+delta (this layer's
  //absolute height).
  function _applyBakeDelta(director, asset){
    var cache = director.heightCache; if(!cache || !cache.map) return;
    cache.map.forEach(function(e, id){
      if(e.tile) applyBakeAssetToTile(director, e.tile, id, asset, 1, true);
    });
  }

  //Restore every snapshotted tile's height back to base (the 'clear' op's wipe). Mirrors
  //TerrainCompositor.resetHeightToBase but touches ONLY tile data — the 'clear' handler
  //above wipes the in-replay journal itself, and the modified-set is scratch the compositor
  //rebuilds after the full fold (this runs inside a single layer's isolated replay).
  function _resetTilesToBase(director){
    var base = director._compBase, cache = director.heightCache;
    if(!base || !cache) return;
    for(var key in base){
      if(!base.hasOwnProperty(key)) continue;
      var tile = cache.get(Number(key));
      if(tile && tile.data && tile.data.length === base[key].length){
        tile.data.set(base[key]);
        ALand.runtime.streaming.tileTouched(tile);
      }
    }
  }

  //One replayed op = one undo step (mirrors bridge._sessionCommand: dabs replay
  //forward on redo, reverse on undo).
  function _composite(patches){
    return {
      undo: function(){ for(var i = patches.length - 1; i >= 0; i--) patches[i].undo(); },
      redo: function(){ for(var i = 0; i < patches.length; i++) patches[i].redo(); }
    };
  }
})();
