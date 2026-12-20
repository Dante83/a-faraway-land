//layer-bridge/boot.js — Cut/paste with coverage, boot progress, height-encoding migration, boot sequence, storage envelope.
//
//One of the editor/src/layer-bridge/*.js parts (load order: editor/index.html). Names shared
//between parts go through the private namespace LBP (= ALandEditor._layerBridge); see layer-bridge/core.js.


(function(){
  var B = window.ALandEditor;
  if(!B || !B.layers){ console.warn('[a-faraway-land editor] layer-bridge: store missing'); return; }
  var L = window.ALand && ALand.runtime && ALand.runtime.layers;
  if(!L){ console.warn('[a-faraway-land editor] layer-bridge: layer namespace missing'); return; }
  var LBP = B._layerBridge = B._layerBridge || {};

  //--- geometry cut/paste carrying texture coverage ---------------------------
  //A geometry-mode cut/paste moves the painted splat along with the heights. Copy
  //captures, per visible texture layer intersecting the selection, a compact frozen
  //grid of that layer's ISOLATED coverage (≤COV_SRC_MAX cells/axis) stored as a grid
  //asset — the paste op replays against this snapshot (payload.srcId), so pasting
  //after the cut doesn't sample the already-cleared region. `onlyLayerId` (optional)
  //scopes the capture to one layer (paint-mode copy). Returns [{layerId, srcId}].
  var COV_SRC_MAX = 256;
  B._captureCoverageSources = function(bounds, onlyLayerId){
    var d = B.director, TC = ALand.runtime.layers.TextureCompositor;
    if(!d || !TC || !TC.cloneLayerCoverage) return [];
    var tileMath = ALand.core.tileMath;
    var tileSize = d.heightSource ? d.heightSource.tileSize : 256;
    var maxLod = d.heightSource ? d.heightSource.maxLod : 0;
    var plan = LBP._buildTextureFoldPlan(), out = [];
    var pad = 4;
    var ox = bounds.minX - pad, oz = bounds.minZ - pad;
    var w = (bounds.maxX - bounds.minX) + 2 * pad, h = (bounds.maxZ - bounds.minZ) + 2 * pad;
    var step = Math.max(tileSize / (tileSize - 1), Math.max(w, h) / COV_SRC_MAX);
    var nx = Math.max(2, Math.ceil(w / step) + 1), nz = Math.max(2, Math.ceil(h / step) + 1);
    var hit = {}, hitIds = B._texLayersIntersecting(bounds);
    for(var hi = 0; hi < hitIds.length; hi++) hit[hitIds[hi]] = 1;
    for(var i = 0; i < plan.length; i++){
      var entry = plan[i];
      if(!entry.ops || !entry.ops.length || !hit[entry.layerId]) continue;   //nothing painted here
      if(onlyLayerId != null && entry.layerId !== onlyLayerId) continue;
      var store = TC.cloneLayerCoverage(d, entry, LBP._texReplayCtx());
      var tiles = store.tiles, grid = new Float32Array(nx * nz), any = false;
      for(var gz = 0; gz < nz; gz++){
        var wz = oz + gz * step;
        for(var gx = 0; gx < nx; gx++){
          var wx = ox + gx * step;
          //Best-resolution coverage read (fine→coarse over the layer's coverage tiles).
          var val = 0;
          for(var lod = 0; lod <= maxLod; lod++){
            var tp = tileMath.worldToTile(wx, wz, lod, tileSize);
            var t = tiles[tileMath.tileId(lod, tp.x, tp.y)];
            if(!t) continue;
            var tb = tileMath.tileBounds(tp.x, tp.y, lod, tileSize);
            var u = (wx - tb.minX) / (tb.maxX - tb.minX), v = (wz - tb.minZ) / (tb.maxZ - tb.minZ);
            var pxi = Math.min(t.width - 1, Math.max(0, Math.round(u * (t.width - 1))));
            var pyi = Math.min(t.height - 1, Math.max(0, Math.round(v * (t.height - 1))));
            val = t.data[pyi * t.width + pxi];
            break;
          }
          if(val > 0){ grid[gz * nx + gx] = val; any = true; }
        }
      }
      if(!any) continue;                              //this layer has no coverage here
      var srcId = B._storeGridAsset({ delta: grid, w: nx, h: nz,
        originX: ox - step * 0.5, originZ: oz - step * 0.5, spanX: nx * step, spanZ: nz * step }, 'covsrc');
      out.push({ layerId: entry.layerId, srcId: srcId });
    }
    return out;
  };

  //Visible texture layers whose painted coverage could intersect `bounds` — the set a
  //geometry drag-transform files parametric coverage ops on (no snapshot needed there:
  //a single move/rotate/scale replays correctly against the layer's own log). Bucket
  //fills and prior transforms have unbounded footprints, so those layers always count.
  B._texLayersIntersecting = function(bounds){
    var plan = LBP._buildTextureFoldPlan(), out = [];
    for(var i = 0; i < plan.length; i++){
      var ops = plan[i].ops || [];
      var minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      var any = false, unbounded = false;
      for(var j = 0; j < ops.length && !unbounded; j++){
        var op = ops[j].op, p = op && op.payload; if(!op) continue;
        if(op.toolId === 'bucket' || op.kind === 'transform'){ unbounded = true; break; }
        if(!p) continue;
        var r = p.radius || 0, dabs = p.dabs || [];
        for(var k = 0; k < dabs.length; k++){
          var x = dabs[k].worldX, z = dabs[k].worldZ;
          if(x == null || z == null) continue;
          any = true;
          if(x - r < minX) minX = x - r; if(x + r > maxX) maxX = x + r;
          if(z - r < minZ) minZ = z - r; if(z + r > maxZ) maxZ = z + r;
        }
      }
      if(unbounded ||
         (any && !(maxX < bounds.minX || minX > bounds.maxX || maxZ < bounds.minZ || minZ > bounds.maxZ))){
        out.push(plan[i].layerId);
      }
    }
    return out;
  };

  //--- boot progress -----------------------------------------------------------
  //Start Page's Loading screen (editor/ui/startpage.jsx) observes this instead
  //of driving its own timers — same 5 real steps every boot already runs, just
  //narrated. Subscribers get the current snapshot immediately on subscribe (so a
  //Loading screen mounted after boot already finished still renders correctly),
  //then again on every step change.
  B._bootState = {
    steps: [
      { key: 'map',        label: 'Reading project (map.json)',         status: 'pending' },
      { key: 'manifest',   label: 'Reading project file (.aland)',      status: 'pending' },
      { key: 'grid',       label: 'Loading grid assets',                status: 'pending' },
      { key: 'layers',     label: 'Loading layers (layers.json)',       status: 'pending' },
      { key: 'manifests',  label: 'Loading objects / sounds / cookies', status: 'pending' },
      { key: 'recompute',  label: 'Recomputing terrain',                status: 'pending' },
    ],
    error: null,
  };
  var _bootListeners = [];
  B.subscribeBoot = function(fn){
    _bootListeners.push(fn);
    fn(B._bootState);
    return function(){ var i = _bootListeners.indexOf(fn); if(i >= 0) _bootListeners.splice(i, 1); };
  };
  function _bootStep(key, status, detail){
    var st = B._bootState.steps.filter(function(s){ return s.key === key; })[0];
    if(st){ st.status = status; if(detail) st.detail = detail; }
    if(status === 'error') B._bootState.error = { step: key, detail: detail || '' };
    _bootListeners.slice().forEach(function(fn){ fn(B._bootState); });
  }

  //--- heightEncoding migration ----------------------------------------------
  //A project authored before the encoding/authoring split carries only
  //bounds.verticalRange, which was doing double duty: the [0,1] decode denominator
  //AND the authoring clamp. That coupling is exactly why raising the ceiling used to
  //re-scale the whole world (a texel at 0.5 went from 110m to 1000m).
  //
  //Seed heightEncoding from verticalRange — deliberately EQUAL, so the decode is
  //bit-identical to what produced every height tile, journal delta, and op payload
  //already on disk. Nothing moves. From here the two fields diverge: the encoding is
  //frozen forever, the authoring range is free.
  function _migrateHeightEncoding(d){
    if(!d || !d.mapJson || !d.mapJson.bounds) return Promise.resolve(false);
    var b = d.mapJson.bounds;
    if(Array.isArray(b.heightEncoding) && b.heightEncoding.length === 2) return Promise.resolve(false);
    if(!Array.isArray(b.verticalRange) || b.verticalRange.length !== 2){
      console.warn('[a-faraway-land editor] map.bounds has neither heightEncoding nor verticalRange; heights decode as [0,1]');
      return Promise.resolve(false);
    }
    b.heightEncoding = b.verticalRange.slice();
    console.info('[a-faraway-land editor] migrated map.bounds.heightEncoding =', b.heightEncoding, '(seeded from verticalRange; no height data changed)');
    //Persist once so the migration is not re-derived every boot. Headless/test loads
    //have no mapUrl and simply keep the in-memory default.
    if(!B._postFile || !B._jsonToBase64 || !d.mapUrl) return Promise.resolve(true);
    return B.writeMapJson(d)
      .then(function(){ return true; })
      ['catch'](function(err){
        console.error('[a-faraway-land editor] failed to persist heightEncoding migration:', err);
        return false;
      });
  }

  //The terrain sun-shadow rebuild (HorizonRuntime) previews what a BUILD shows, so in the
  //editor it must read tiles/height from disk — never the resident tiles (pristine until the
  //fold) or the pristine-sidecar routing below. Set at script load: the director starts that
  //rebuild the moment map.json parses, before onDirectorReady.
  if(window.ALand && ALand.runtime) ALand.runtime.horizonReadsDisk = true;

  //--- base capture + load-then-replay once the director is ready ------------
  //Project save stores the layers + op logs (NOT baked tiles); the height tiles on
  //disk stay pristine. So on load we replay the ops onto the streamed terrain to
  //reconstruct the working state. The BrushEngine snapshots each tile's pristine data
  //on first touch (director._onTilePreEdit) so later recomputes restore-to-base exactly.
  B.onDirectorReady = function(){
    var d = B.director;
    //map.json is already fetched + validated by the time TerrainDirector calls this
    //(see TerrainDirector._onMapLoaded) — nothing left to await for this step.
    _bootStep('map', 'done');
    //Everything below streams and folds concurrently with the manifest→grid→layers chain,
    //so texture folds are held until that chain has settled the layer stack (see
    //_runTextureRecompute). Height folds are not gated: they have no equivalent
    //default-stack hazard, and holding them would leave the terrain flat for longer.
    LBP._texLayersSettled = false;
    _migrateHeightEncoding(d);
    d._texProfile = !!B._debug;   //texture recompute phase breakdown in the console + flame chart
    //Scoped-repair self-check: every repair ALSO runs the full replay it replaced, over every
    //resident tile, and logs how far apart the two came out (the invariant is 0.00 m).
    //Deliberately NOT on B._debug — that is the flag you reach for to READ the fold profile
    //when things are slow, and quietly making every repair do a full replay on top would be
    //the worst possible response to "it's slow". Opt in explicitly:
    //  ALandEditor._verifyRepairOn = true   (then reload or trigger a fold)
    d._verifyRepair = !!B._verifyRepairOn;
    d._compBase = d._compBase || {};
    d._onTilePreEdit = function(id, lod, tile){
      if(d._compBase[id] === undefined && tile && tile.data) d._compBase[id] = tile.data.slice();
    };

    //THE EDITOR STREAMS HEIGHT FROM THE PRISTINE SIDECAR, NEVER FROM THE BAKED PYRAMID.
    //
    //tiles/height and tiles/height-src are two different things and only one of them is an
    //input. tiles/height is the flattened PRODUCT the runtime streams raw; tiles/height-src
    //is the write-once pristine copy save.js takes before a bake overwrites a tile. The
    //editor is not the runtime: every height tile that lands here gets the layer stack's
    //stroke journal re-applied on top of it (TerrainDirector's heightStreamer.onTileLoaded),
    //because the op log — not the tile — is the authoring truth.
    //
    //So the moment a bake writes composited heights into tiles/height, streaming from there
    //means baked + journal: every edited region DOUBLE its intended height, with hard seams
    //against the untouched tiles next door. That is precisely the "terrain broken and
    //exaggerated" report, and it stayed hidden only because Bake & Export had been throwing
    //on its first tile since d939386 — tiles/height never changed, so the double never
    //happened. Fixing the bake exposed this immediately. See [bake_never_ran] notes.
    //
    //composeCoherentHeightTile already follows this rule for the bake's own reads; this is
    //the same rule for the stream-in path and for sampleHeightGridUniform, which both went
    //through _urlForTile. One choke point, so they cannot disagree.
    //
    //⚠ A RECORDED `false` MUST ALSO GO TO height-src, even though nothing is there. It means
    //"there was no tile on disk to preserve" — so the pristine state of that tile is ABSENT,
    //and the honest thing is a URL that 404s, exactly as it did before the bake. Falling
    //back to tiles/height would hand back the bake's output and double it. `null` (never
    //looked at) is the only case that legitimately reads tiles/height, because no bake has
    //touched it and the disk tile IS still pristine.
    if(!d._pristineHeightUrls){
      d._pristineHeightUrls = true;
      var _baseUrlForTile = d._urlForTile;
      d._urlForTile = function(sourceName, lod, x, y){
        if(sourceName === 'height' && B.hasPristineHeight(lod, x, y) !== null){
          return B.projectUrl('tiles/height-src/' + lod + '/' + x + '_' + y + '.png');
        }
        return _baseUrlForTile.call(this, sourceName, lod, x, y);
      };
    }
    //A freshly streamed splat tile is the pristine BAKED disk data, not the current
    //texture stack — so re-author it (debounced full recompute) the moment it lands,
    //the splat analogue of the height journal's stream-in coherence.
    if(d.splatStreamer)  d.splatStreamer.onTileLoaded  = function(tile, id){ LBP._scheduleTextureTiles([id]); };
    if(d.splat2Streamer) d.splat2Streamer.onTileLoaded = function(tile, id){ LBP._scheduleTextureTiles([id]); };
    //The INDEX halves need the same treatment, and had no hook at all: a splatIdx tile
    //that lands after its weights (or that replaces a compositor placeholder) changes
    //which material every slot names, so the patches bound to the old texture must be
    //rebound and the tile re-authored from the live stack.
    var _idxLoaded = function(tile, id){
      if(d.refreshSplatBindings) d.refreshSplatBindings();
      LBP._scheduleTextureTiles([id]);
    };
    if(d.splatIdxStreamer)  d.splatIdxStreamer.onTileLoaded  = _idxLoaded;
    if(d.splatIdx2Streamer) d.splatIdx2Streamer.onTileLoaded = _idxLoaded;
    //Height can stream in AFTER the splat for the same id; the director already applies
    //the edit journal here, so CHAIN (don't clobber) and also re-author that splat tile —
    //its slope/height masks were deferred (or wrong) until this height existed.
    if(d.heightStreamer){
      var _prevHeightLoaded = d.heightStreamer.onTileLoaded;
      d.heightStreamer.onTileLoaded = function(tile, id){
        //FIRST, before the journal goes on: record whether this tile's URL was chosen with the
        //pristine index available. A tile fetched before the .aland loaded may have come from
        //the baked pyramid, and _repristineHeightTiles sweeps exactly those.
        B._stampHeightTileSource(tile, id);
        if(_prevHeightLoaded) _prevHeightLoaded(tile, id);
        //Grid-op stream-in coherence: the director's journal apply (just ran, and captured
        //this tile's pristine base if it mutated) restores stroke edits; bake/smooth deltas
        //live outside the journal, so re-apply every visible one from its asset here.
        var bakes = LBP._visibleBakeEntries();
        for(var bi = 0; bi < bakes.length; bi++){
          ALand.runtime.layers.LayerReplay.applyBakeAssetToTile(d, tile, id, bakes[bi].asset, bakes[bi].opacity);
        }
        //Record WHICH bake set this tile was composed under. At boot that set is often empty
        //(loadGridAssets is still in flight) and the tile stays pristine; the stamp is what
        //lets _recomposeStaleBakeTiles find it again once the real assets arrive, instead of
        //leaving a flat coarse tile for the CDLOD morph to drag its children down into.
        tile._bakeSig = LBP._bakeSig(bakes);
        //A cached layer result is a FUNCTION OF THE TILE SET it replayed over: state-
        //dependent stroke tools (smooth/erode/flatten) read the surface and its
        //neighbours, and for a tile that was NOT resident their journal deltas come from
        //the residency-independent fallback — computed against a DIFFERENT surface than
        //the resident path (measured: 9.93 m vs 6.06 m on mountainpeak's rim smooth).
        //_spatiallyCovered already calls such an entry stale the moment this tile lands —
        //but nothing RAN a recompute until the user poked a layer, so the stale journal
        //kept stream-composing this tile metres away from its fold-committed neighbours:
        //the z=2048 tear. Trigger the recompute — but COALESCED on stream-settle
        //(_scheduleResidencyRecompute): a movement burst lands dozens of stale-making
        //tiles, and one fold per burst is an order of magnitude cheaper than one per tile.
        //
        //Only for arrivals that genuinely need a REPLAY, though (TC.arrivalNeedsReplay): one
        //that every reaching op handles residency-independently — additive strokes, filters
        //whose snapshot lod is pinned, grid ops — was just composed EXACTLY by the stream-in
        //above, so a fold is owed only if the plan has something stream-in can't express
        //(non-add blend / opacity / mask). From afar with big brushes that is nearly every
        //arrival, and it used to cost a fold — often a full replay — per movement burst.
        var TC = ALand.runtime.layers.TerrainCompositor;
        var lc = d._layerCache || {}, foldOwed = null, fplan = null;
        for(var lk in lc){
          if(!lc.hasOwnProperty(lk)) continue;
          var ent = lc[lk];
          if(!TC.entryStaleForTile(ent, tile, d.heightSource.tileSize)) continue;
          if(!fplan) fplan = LBP._buildFoldPlan();
          var lay = null;
          for(var fp = 0; fp < fplan.length; fp++){ if(fplan[fp].layerId === lk){ lay = fplan[fp]; break; } }
          if(!lay) continue;                          //hidden/deleted: pruned at the next fold
          if(TC.arrivalNeedsReplay(d, lay, ent, tile, d.heightSource.tileSize)){ foldOwed = true; break; }
          if(foldOwed === null) foldOwed = !!(B._needsFold && B._needsFold());
          if(foldOwed) break;
        }
        if(foldOwed) LBP._scheduleResidencyRecompute();
        if(LBP._textureDependsOnHeight()) LBP._scheduleTextureTiles([id]);
        LBP._scheduleObjectRedrop();   //new ground under placed objects → re-drop onto it
        LBP._scheduleSoundRedrop();    //…and under placed emitters
        LBP._scheduleLightingRedrop(); //…and under placed lights
        //…and route solves, which sampled getHeightAt BEFORE this tile existed. That
        //sampler returns 0 where nothing is resident, so a route solved during boot can
        //be shaped against a flat void — and nothing else marks it stale, because the
        //solve signature is geometry + params, never the terrain. Scoped to THIS tile's
        //footprint: this hook is per-tile and re-solving every route per tile is a
        //pointermove-rate cost (see _invalidateRouteSolvesIn).
        if(B._invalidateRouteSolvesIn && ALand.core && ALand.core.tileMath && d.heightSource){
          var rtb = ALand.core.tileMath.tileBounds(tile.x, tile.y, tile.lod || 0, d.heightSource.tileSize);
          B._invalidateRouteSolvesIn(rtb.minX, rtb.minZ, rtb.maxX, rtb.maxZ);
        }
      };
    }
    //PBR maps load asynchronously; the first recompute can run before they're ready and
    //bail. Re-fold the moment they land (and immediately if they already are).
    d.onMaterialsReady = function(){ LBP._scheduleTextureRecompute(); };
    if(d._materialsReady) LBP._scheduleTextureRecompute();
    //The project file BEFORE anything reads a setting from it: water settings feed the
    //water solve, insolation settings feed the bake, and both are read synchronously.
    //A missing .aland is normal (legacy/new project); a malformed one is not, and must
    //not present as "a project with default settings" — that would silently discard the
    //real ones on the next save.
    _bootStep('manifest', 'active');
    var _layersDoc = null;   //layers.json, read ahead of the grid assets (see below)
    var manifestReady = B.loadManifest ? B.loadManifest(d.mapJson) : Promise.resolve(null);
    //Keep the coarse height pyramid resident for good (TerrainDirector.pinCoarseHeight) —
    //after the manifest, so the tiles are fetched from the pristine source when there is one.
    manifestReady.then(function(){ if(B.applyStartCamera) B.applyStartCamera(); },
                       function(){ if(B.applyStartCamera) B.applyStartCamera(); });
    manifestReady.then(function(){ if(B.applyBakeSettings) B.applyBakeSettings(); }, function(){});
    manifestReady.then(function(){ if(B.applyDisplayWater) B.applyDisplayWater(); }, function(){});
    manifestReady.then(function(){ if(d.pinCoarseHeight) d.pinCoarseHeight(); },
                       function(){ if(d.pinCoarseHeight) d.pinCoarseHeight(); });
    manifestReady
      .then(function(){ _bootStep('manifest', 'done'); })
      ['catch'](function(err){
        _bootStep('manifest', 'error', String(err && err.message || err));
        console.error('[a-faraway-land editor] could not read ' + (B.manifestName ? B.manifestName() : '.aland') + ':', err);
      })
      //The pristine index has only just become readable, and height tiles have been streaming
      //since map.json parsed — any that landed in that window came from the BAKED pyramid and
      //will double once the journal goes on. Re-source them BEFORE grid assets and layers.json
      //compose against them. No-op on a project that has never been baked.
      .then(function(){ return LBP._repristineHeightTiles(); })
      ['catch'](function(err){
        console.error('[a-faraway-land editor] could not re-source height tiles from tiles/height-src ' +
                      '— edited regions may render at double height until reload:', err);
      })
      //Read layers.json FIRST (parse only — it is loaded into the store below, after the
      //grids/masks/tips it replays against): the grid loader uses it to leave old undo-only
      //grids on disk (save.js, lazy grid loading). A failure is held and re-thrown at the
      //load step, so it is reported exactly where it always was.
      .then(function(){
        _bootStep('grid', 'active');
        return fetch(B.projectUrl('layers.json')).then(function(r){
          //404 means this project has never been saved — a normal, silent case. Any other
          //failure is real, and used to be swallowed into the same branch: a broken mount
          //or a 500 presented as an EMPTY PROJECT, which is the worst possible way to
          //report it (you'd repaint the world and save over the layers you still had).
          if(r.status === 404) return null;
          if(!r.ok) throw new Error('HTTP ' + r.status + ' reading layers.json');
          return r.json();
        }).then(function(doc){ _layersDoc = { doc: doc }; }, function(err){ _layersDoc = { err: err }; });
      })
      //Grid assets NEXT: bake/transform ops resolve their frozen delta grids by id at
      //replay time, so the bytes must be in B._bakeAssets before layers.load replays.
      .then(function(){
        return B.loadGridAssets ? B.loadGridAssets(_layersDoc && _layersDoc.doc) : Promise.resolve(0);
      })
      //Saved masks right after their grid assets and before the stack: a layer's maskRef
      //must resolve on the very first fold.
      .then(function(){ return B.loadMasks ? B.loadMasks() : 0; })
      //Brush tips before the stack too: a stroke whose tip has not decoded replays as a
      //plain Round, so imported AND seed tips must be decoded before the first fold.
      .then(function(){ return B.loadBrushTips ? B.loadBrushTips() : 0; })
      .then(function(){
        _bootStep('grid', 'done');
        //Tiles have been streaming throughout the fetch above and were composed against an
        //EMPTY bake set. Bring them up now rather than waiting for the boot fold — the
        //coarse ones are already parents in the morph chain.
        LBP._recomposeStaleBakeTiles();
        _bootStep('layers', 'active');
        var held = _layersDoc || { doc: null }; _layersDoc = null;
        if(held.err) throw held.err;
        return held.doc;
      })
      .then(function(doc){
        if(doc) B.layers.load(doc);
        //A never-saved project runs the default stack: give its Rock / Dirt their starter
        //masks (steep slopes / low ground) before the first fold reads the stack.
        else if(B.masks && B.masks.seedDefaults) B.masks.seedDefaults();
      })
      ['catch'](function(err){
        _bootStep('layers', 'error', String(err && err.message || err));
        console.error('[a-faraway-land editor] could not load layers.json — the layer stack is NOT what is on disk:', err);
      })
      .then(function(){
        _bootStep('layers', 'done');
        if(B.applyDisplayWater) B.applyDisplayWater();   //again: painted Dry Zones cut the sea sheet
        //The stack is now the project's own (or confirmed absent). Release any texture fold
        //that has been waiting, and force a full one so the tiles that streamed in during
        //the chain are authored from the real stack.
        LBP._texLayersSettled = true;
        //The stack the sweep reads its bake set from just changed too — run it again before
        //releasing the texture fold, so masks are evaluated against the real surface.
        LBP._recomposeStaleBakeTiles();
        LBP._scheduleTextureRecompute();
        //⚠ AND FOLD THE HEIGHT NOW, NOT AFTER THE MANIFESTS. The height fold reads only what is
        //already in hand here (ops, grid assets, masks, tips). It used to wait for every object,
        //sound, ambience, texture and cookie manifest — 110 s on sunken-shores (5 GB of objects)
        //— and all that while the tiles showed their STREAM-IN composition, which is additive
        //only: Replace layers, masks and fades do not exist in it. Measured there: 47.3 m where
        //the saved terrain is 8.2 m, 18.6 where it is 26.3, with no progress overlay and the
        //editor fully live. Roads solved, the route overlay drawn and lights seated in that
        //window all stood on ground that then moved by tens of metres. done() below schedules
        //again; by then the layer cache answers it.
        LBP._scheduleRecompute();
        _bootStep('manifests', 'active');
        //Re-import any persisted object + sound + cookie assets (so placed instances/
        //emitters/spot projections resolve), then fold everything.
        var done = function(){
          _bootStep('manifests', 'done');
          _bootStep('recompute', 'active');
          LBP._scheduleRecompute(); LBP._scheduleTextureRecompute(); LBP._scheduleObjectRecompute(); LBP._scheduleSoundRecompute(); LBP._scheduleLightingRecompute(); LBP._scheduleRouteMeshes();
          //The fold itself runs debounced/off-thread (B.foldJob) — poll its flag the
          //same way FoldProgressOverlay does rather than guess a fixed delay.
          var waited = 0;
          var poll = setInterval(function(){
            waited += 150;
            var active = B.foldJob && B.foldJob.active;
            if(!active || waited > 20000){ clearInterval(poll); _bootStep('recompute', 'done'); }
          }, 150);
        };
        var afterTextures = function(){ if(B.loadCookies) B.loadCookies().then(done, done); else done(); };
        var afterAmbience = function(){ if(B.loadTextures) B.loadTextures().then(afterTextures, afterTextures); else afterTextures(); };
        //Ambience AFTER sounds: a stream entry re-points at the SoundLibrary clip that
        //loadSounds just revived, and the bed→playlist migration reads track assetIds.
        var afterSounds = function(){ if(B.loadAmbience) B.loadAmbience().then(afterAmbience, afterAmbience); else afterAmbience(); };
        var afterObjects = function(){ if(B.loadSounds) B.loadSounds().then(afterSounds, afterSounds); else afterSounds(); };
        if(B.loadObjects) B.loadObjects().then(afterObjects, afterObjects); else afterObjects();
      });
  };

  //The storage envelope, for UI that needs to show the real ceiling.
  B.getHeightEncoding = function(){
    var d = B.director;
    return (d && d.mapJson) ? ALand.core.heightEncoding(d.mapJson).slice() : null;
  };

  //--- Changing the storage envelope ------------------------------------------
  //THE REAL CEILING. Stored heights are [0,1] against bounds.heightEncoding, and every
  //writer clamps there — so the envelope, not the authoring range, is what noise, paint
  //and every brush actually stop at.
  //
  //Raising it therefore cannot be a metadata poke: the number is a denominator, so
  //changing it alone would rescale the whole world (the exact bug this system exists to
  //prevent). The DATA has to move with it:
  //
  //    stored' = (oldLo + stored*oldSpan - newLo) / newSpan
  //
  //applied to every tile at every LOD, which leaves elevations bit-identical in metres
  //and simply re-denominates them. Stroke ops need no migration — brush amplitude is in
  //absolute metres and re-derives against whatever envelope is current at replay.
  //
  //Mirrors src/python/reencode-height.py exactly (same math, same refusal, same tile
  //enumeration); that script is the offline twin and the place this logic was verified.
  //
  //Tiles are rewritten ON DISK and then the page reloads, rather than surgically
  //patching heightCache/_compBase/journal/patch-uniforms in place — every in-memory
  //structure is a cache of disk truth after a clean save, so reload is both simpler and
  //safer than a dozen invalidation seams.
  function _enumerateHeightTiles(d){
    var src = d.mapJson.sources && d.mapJson.sources.height;
    if(!src) return [];
    var size = (d.mapJson.bounds && d.mapJson.bounds.size) || [4096, 4096];
    var out = [];
    for(var lod = 0; lod <= src.maxLod; lod++){
      var span = src.tileSize * (1 << lod);
      var nx = Math.max(1, Math.ceil(size[0] / span));
      var nz = Math.max(1, Math.ceil(size[1] / span));
      for(var y = 0; y < nz; y++){
        for(var x = 0; x < nx; x++){
          out.push({ lod: lod, x: x, y: y,
                     url: src.url.replace('{lod}', lod).replace('{x}', x).replace('{y}', y) });
        }
      }
    }
    return out;
  }

  //onProgress(fraction, phase) — 'scanning' then 'rewriting'.
  //opts.allowClip — proceed even when terrain does not fit, flattening whatever sticks
  //out to the new floor/ceiling. Destructive and irreversible; the caller must opt in
  //after being shown what it costs (the rejection carries err.clip with the numbers).
  B.setHeightEnvelope = function(newLo, newHi, onProgress, opts){
    var d = B.director;
    if(!d || !d.mapJson || !d.mapJson.bounds) return Promise.reject(new Error('no world loaded'));
    if(!(isFinite(newLo) && isFinite(newHi) && newHi > newLo)) return Promise.reject(new Error('envelope needs max > min'));

    var old = ALand.core.heightEncoding(d.mapJson);
    var oldSpan = (old[1] - old[0]) || 1, newSpan = newHi - newLo;
    if(Math.abs(old[0] - newLo) < 1e-9 && Math.abs(old[1] - newHi) < 1e-9){
      return Promise.resolve({ changed: false });
    }

    //Directory the tiles are written to, in WRITE space (see project.js). Derived from
    //mapUrl rather than projectPath() so a director pointed at some other map still
    //re-encodes next to that map, not next to the session's project.
    var base = B.writePathFromUrl((d.mapUrl || '').replace(/\/[^/]*$/, '/'));
    if(base == null) return Promise.reject(new Error('cannot derive a write path from mapUrl ' + d.mapUrl));
    var tiles = _enumerateHeightTiles(d);
    if(!tiles.length) return Promise.reject(new Error('no height tiles found to re-encode'));

    //Unbaked edits live only in memory, and this operation rewrites tiles on disk and
    //then reloads — so they would be lost. BAKE them down first rather than refusing:
    //refusing was a deadlock, because ⌘S (ALandEditor.save) writes the op log and is
    //documented "no tile bake", so it can never clear this counter. Only ALandEditor.bake
    //calls clearModifiedHeightTiles. Baking first is also the semantically right order:
    //the composite lands in the tiles, then every tile gets re-denominated together.
    var prelude = Promise.resolve();
    var dirty = (B.dirtyCount ? B.dirtyCount(d) : 0);
    if(dirty > 0){
      if(!(window.ALandEditor && window.ALandEditor.bake)){
        return Promise.reject(new Error(dirty + ' unbaked tile(s) and no bake available — bake (⌘B) before changing the elevation range'));
      }
      if(onProgress) onProgress(0, 'baking ' + dirty + ' edited tile(s)');
      prelude = window.ALandEditor.bake(d);
    }

    //Decode one tile to a plain Float32Array. The decoder also builds a GPU texture for
    //the streamer's benefit; we have no use for it here and there are hundreds of tiles,
    //so dispose it immediately rather than leaking VRAM across the whole rewrite.
    function decodeBare(url){
      return ALand.runtime.streaming.decodeHeightmapPng('/' + base + url).then(function(res){
        if(res.texture && res.texture.dispose) res.texture.dispose();
        return { data: res.data, w: res.width, h: res.height };
      });
    }

    //Does the new envelope CONTAIN the old one? Then every stored value maps strictly
    //inside [0,1] by construction and no scan is needed — which covers the usual case of
    //giving yourself more room. Only a narrowing envelope can clip, and only that pays
    //for a full read-through.
    var contains = (newLo <= old[0] + 1e-9 && newHi >= old[1] - 1e-9);

    var scan;
    if(contains){
      scan = prelude.then(function(){ return null; });
    } else {
      //Scan WITHOUT retaining pixels — holding every decoded tile would be hundreds of
      //megabytes on a real world. Pass 2 decodes again; the re-read is far cheaper than
      //the memory.
      //Also COUNT the texels that would clip, not just the extent. "Your peak is 631 m"
      //says nothing about whether that is one summit or half the map — and that is the
      //difference between an acceptable trim and losing the terrain.
      var loM = Infinity, hiM = -Infinity, nOver = 0, nUnder = 0, nTotal = 0;
      var loN = (newLo - old[0]) / oldSpan, hiN = (newHi - old[0]) / oldSpan;
      scan = prelude;
      tiles.forEach(function(t, i){
        scan = scan.then(function(){
          return decodeBare(t.url).then(function(res){
            var data = res.data;
            //LOD 0 only for the counts: coarser levels re-describe the same ground, so
            //counting them all would weight the pyramid instead of the terrain.
            var count = (t.lod === 0);
            for(var k = 0; k < data.length; k++){
              var v = data[k];
              if(v < loM) loM = v;
              if(v > hiM) hiM = v;
              if(count){
                nTotal++;
                if(v > hiN) nOver++;
                else if(v < loN) nUnder++;
              }
            }
            if(onProgress) onProgress((i + 1) / tiles.length * 0.3, 'scanning');
          })['catch'](function(){ /* absent tile: far field, nothing to re-encode */ });
        });
      });
      scan = scan.then(function(){
        if(loM === Infinity) throw new Error('no height tiles could be read');
        return {
          lo: old[0] + loM * oldSpan, hi: old[0] + hiM * oldSpan,
          over: nOver, under: nUnder, total: nTotal || 1
        };
      });
    }

    var wrote = 0, clipped = null;
    return scan.then(function(extent){
      if(extent){
        var eps = 1e-6;
        if(extent.lo < newLo - eps || extent.hi > newHi + eps){
          //Narrowing past the terrain FLATTENS whatever sticks out — peaks to the new
          //ceiling, hollows to the new floor — and that is unrecoverable. So it is never
          //the default, but it IS a legitimate thing to want (deliberately capping a world,
          //or trading headroom back for precision). Refuse once with everything needed to
          //decide, and let the caller say yes.
          if(!(opts && opts.allowClip)){
            var err = new Error('terrain spans ' + extent.lo.toFixed(1) + '..' + extent.hi.toFixed(1) + ' m, ' +
                                'which does not fit inside [' + newLo + ', ' + newHi + '].');
            err.clip = {
              lo: extent.lo, hi: extent.hi, newLo: newLo, newHi: newHi,
              overPct: extent.over / extent.total * 100,
              underPct: extent.under / extent.total * 100
            };
            throw err;
          }
          clipped = {
            overPct: extent.over / extent.total * 100,
            underPct: extent.under / extent.total * 100,
            lostAbove: Math.max(0, extent.hi - newHi),
            lostBelow: Math.max(0, newLo - extent.lo)
          };
          console.warn('[a-faraway-land editor] elevation range narrowed WITH CLIPPING: ' +
                       clipped.overPct.toFixed(2) + '% of ground flattened to ' + newHi + ' m, ' +
                       clipped.underPct.toFixed(2) + '% raised to ' + newLo + ' m.');
        }
      }

      //Remap and write, one tile at a time so peak memory is a single tile.
      var t0 = contains ? 0 : 0.3;
      var chain = Promise.resolve();
      tiles.forEach(function(t, i){
        chain = chain.then(function(){
          return decodeBare(t.url).then(function(res){
            var out = new Float32Array(res.data.length);
            for(var k = 0; k < res.data.length; k++){
              out[k] = (old[0] + res.data[k] * oldSpan - newLo) / newSpan;
            }
            return d.encodeHeightTilePng({ data: out, width: res.w, height: res.h })
              .then(B._blobToBase64 || _blobToBase64)
              .then(function(b64){ return B._postFile(base + t.url, b64); })
              .then(function(){ wrote++; });
          })['catch'](function(){ /* absent tile: nothing to rewrite */ })
            .then(function(){ if(onProgress) onProgress(t0 + (i + 1) / tiles.length * (0.95 - t0), 'rewriting'); });
        });
      });
      return chain;
    }).then(function(){
      if(!wrote) throw new Error('no height tiles could be rewritten');
      d.mapJson.bounds.heightEncoding = [newLo, newHi];
      //Keep the authoring clamp inside the envelope so it can never promise unreachable height.
      var vr = d.mapJson.bounds.verticalRange;
      if(!vr || vr.length !== 2 || vr[0] < newLo || vr[1] > newHi) d.mapJson.bounds.verticalRange = [newLo, newHi];
      if(onProgress) onProgress(0.98, 'saving');
      return B.writeMapJson(d);
    }).then(function(){
      if(onProgress) onProgress(1, 'done');
      return { changed: true, tiles: wrote, from: old, to: [newLo, newHi], clipped: clipped };
    });
  };

  function _blobToBase64(blob){
    return new Promise(function(resolve, reject){
      var fr = new FileReader();
      fr.onerror = function(){ reject(new Error('blob read failed')); };
      fr.onload = function(){ resolve(String(fr.result).split(',')[1]); };
      fr.readAsDataURL(blob);
    });
  }
})();
