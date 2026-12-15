//layer-bridge/ground.js — LOD-0 authoring ground, the pristine-height index, boot repair of early tiles.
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
  LBP._afterDeltaCommit = _afterDeltaCommit;
  LBP._commitBake = _commitBake;
  LBP._composeHeightTileFromPristine = _composeHeightTileFromPristine;
  LBP._composedLod0Tile = _composedLod0Tile;
  LBP._ground0Fetch = _ground0Fetch;
  LBP._repristineHeightTiles = _repristineHeightTiles;
  LBP._storeBakeAsset = _storeBakeAsset;

  //--- LOD-0 AUTHORING GROUND ---------------------------------------------------------
  //⚠⚠ AN AUTHORING OP MUST NEVER READ A COARSE TILE. Every streamed lod above 0 is a
  //BOX-FILTERED derivation of lod 0 — correct to look at, wrong to solve against — and
  //`director.getHeightAt` answers from the FINEST RESIDENT lod, i.e. from wherever the
  //camera has been. A road carve writes `delta = roadbed − sampleHeight(x,z)` and the bake
  //applies that grid to the LOD-0 tiles, so if sampleHeight answered off a lod-2 tile the
  //finished ground lands at `H0 + (bed − Hcoarse)` = the roadbed plus `H0 − Hcoarse`. The
  //road sits at its bed; the ground under it does not, and WHICH road it happens to is
  //decided by where you flew.
  //
  //Measured on Dante's greenfield, lod-0 vs lod-2 ground along the three roads' corridors
  //(and, as a control that cannot inherit a road's own cut, in a band 40-80 m to either
  //side): rms 0.36-0.59 m, worst 2.7-8.7 m, 12-24% of points off by more than half a metre.
  //`ALand.debug.carveAudit()` had route-1-618227 at lod 0: 5% / lod 1: 43% / lod 2: 52%
  //with drift +3.97 m, and every carve that WAS lod-0 resident was a fixpoint.
  //
  //The cure is the one nine other bakes in this editor already use (erosion, insolation,
  //horizon, smooth, shore, water, acoustic, lighting, navmesh — all through
  //sampleHeightGridUniform → BakeInputAssembler, whose header names this exact failure):
  //do not wait for the camera, and do not force residency either. Fetch the tile pristine,
  //compose it the way a stream-in composes it, and keep it OUT of the render cache.
  //Forcing residency instead was considered and rejected: heightCache holds 192 tiles, a
  //diagonal corridor's AABB is up to 36 of them, and TileCache has no pin — they can be
  //evicted mid-operation.
  //
  //`_ground0Src` holds decoded PRISTINE bytes and is never invalidated (pristine is
  //write-once, and _urlForTile routes these reads to tiles/height-src). `_ground0` holds the
  //COMPOSED result and is stamped with `_ground0Gen`, which every terrain edit bumps —
  //because the composition is `pristine + journal + every visible grid asset`, and the carve
  //sampler subtracts exactly that grid set back out. If the two ever disagreed about which
  //grids are in play we would be back to recovering a phantom pre-carve surface.
  var _ground0Src = {};          //tileId -> { data, width, height } | null   (pristine, immutable)
  var _ground0 = {};             //tileId -> { tile, gen }                    (composed)
  var _ground0Pend = {};         //tileId -> Promise                          (fetch in flight)
  var _ground0Gen = 1;
  var _g0tp = { x: 0, y: 0 }, _g0b = { minX: 0, minZ: 0, maxX: 0, maxZ: 0 };
  //Whether the last run of samplers actually got lod-0 ground, so a report can say which
  //surface answered rather than which lod happens to be RESIDENT — those are different
  //questions now, and printing the second while meaning the first is how this line of work
  //has produced three reports that could not fail.
  //`nan` counts samples where NO tile answered at any lod. It is not decoration: a commit
  //compares it before and after rasterizing and REFUSES to file a carve that read a hole,
  //because the alternative is getHeightAt's default of 0 m and a road that digs a pit to
  //sea level through terrain nobody has loaded.
  B._ground0Stats = { lod0: 0, fallback: 0, worstFallbackLod: -1, nan: 0 };
  B.resetGround0Stats = function(){
    var st = B._ground0Stats;
    st.lod0 = 0; st.fallback = 0; st.worstFallbackLod = -1; st.nan = 0;
  };

  //Every terrain edit changes `journal + visible grids`, so every composed tile is stale.
  //Called from _invalidateRouteSolves, which the terrain-edit hooks already fire. The composed
  //buffers are dropped with the generation rather than left to accumulate — a 256-texel tile is
  //256 KB and a session that carves its way across a world would otherwise keep every stale
  //composition of every tile it ever touched.
  B._invalidateGround0 = function(){
    _ground0Gen++;
    _ground0 = {};
  };
  //The generation, for a consumer that keeps something DRAWN from this ground (the route
  //meshes) and must notice when it went stale without anyone asking it to redraw.
  B._ground0Gen = function(){ return _ground0Gen; };
  //Pristine bytes are worth keeping (they never change, and re-fetching is a network round trip),
  //but not without a bound: a 4096 m world is 256 lod-0 tiles and 64 MB of Float32. Oldest first,
  //which for this access pattern is "the corridor you finished editing longest ago".
  var GROUND0_SRC_CAP = 160, _ground0Order = [];
  function _ground0Park(id, rec){
    if(!_ground0Src.hasOwnProperty(id)) _ground0Order.push(id);
    _ground0Src[id] = rec;
    if(rec) _neighbourArrived(id);
    while(_ground0Order.length > GROUND0_SRC_CAP){
      var old = _ground0Order.shift();
      delete _ground0Src[old];
      delete _ground0[old];
    }
  }

  //Pristine LOD-0 bytes, fetched once per tile per session. Resolves null (and REMEMBERS
  //the null) when the tile is missing or corrupt on disk, so a hole is not re-fetched on
  //every sample. Same pristine ladder composeCoherentHeightTile uses, minus its resident
  //branch (see _ground0Tile for why): this session's pre-edit snapshot, then tiles/height-src,
  //then tiles/height — which is itself still pristine until a bake overwrites it.
  //⚠ `park` IS NOT AN OPTIMISATION KNOB. The carve sampler is synchronous and needs these bytes
  //to still be there on the next call, so its warms park them. The WHOLE-FIELD bake input
  //(sampleHeightGridUniform → erosion, navmesh, water …) walks every tile in the world once —
  //256 of them on a 4096 m map, 64 MB of Float32 — and has always streamed them transiently.
  //Parking those would trade a bounded transient for a lasting one, for a tile nothing will ask
  //about again.
  function _ground0Fetch(tx, ty, park){
    var d = B.director, id = ALand.core.tileMath.tileId(0, tx, ty);
    if(_ground0Src.hasOwnProperty(id)) return Promise.resolve(_ground0Src[id]);
    if(_ground0Pend[id]) return _ground0Pend[id];
    var ts = d.heightSource ? d.heightSource.tileSize : 0;
    var snap = d._compBase && d._compBase[id];
    if(snap && ts && snap.length === ts * ts){
      var srec = { data: snap, width: ts, height: ts };
      if(park) _ground0Park(id, srec);
      return Promise.resolve(srec);
    }
    var url = (B.hasPristineHeight && B.hasPristineHeight(0, tx, ty) === true)
      ? B.projectUrl('tiles/height-src/0/' + tx + '_' + ty + '.png')
      : d._urlForTile('height', 0, tx, ty);
    var p = ALand.runtime.streaming.decodeHeightmapPng(url)
      .then(function(res){
        //Transient decode: dispose the DataTexture the decoder makes (never rendered) and
        //do NOT insert into the render cache (no eviction churn, no side effects).
        if(res.texture && res.texture.dispose) res.texture.dispose();
        var rec = { data: res.data, width: res.width, height: res.height };
        if(park) _ground0Park(id, rec);
        delete _ground0Pend[id];
        return rec;
      }, function(){
        if(park) _ground0Park(id, null);
        delete _ground0Pend[id];
        return null;
      });
    _ground0Pend[id] = p;
    return p;
  }

  //A correct LOD-0 tile whether or not the camera ever went there. A resident tile IS the
  //live composite (the fold and the stream-in hook keep it on the LOD-coherence invariant),
  //so it is returned as-is; anything else is composed from pristine through
  //_composeHeightTileFromPristine — the SAME recipe the bake exporter uses. Returns a tile
  //synchronously, or a Promise of one (or null).
  //⚠ This is the WHOLE-FIELD bake input (erosion, navmesh, water …), where a resident tile is
  //the right answer and cheaper. The CARVE sampler must not take that branch — see _ground0Tile.
  function _composedLod0Tile(tx, ty){
    var d = B.director, id = ALand.core.tileMath.tileId(0, tx, ty);
    var live = d.heightCache.get(id);
    if(live && live.data) return live;
    return _ground0Fetch(tx, ty).then(function(rec){
      return rec ? _ground0Compose(rec, tx, ty) : null;
    });
  }

  function _ground0Compose(rec, tx, ty){
    var id = ALand.core.tileMath.tileId(0, tx, ty);
    //A non-additive stack (Replace/Raise/Lower, masks, fades …) folds; see _foldComposeTile.
    var folded = _ground0FoldCompose(rec, tx, ty);
    if(folded) return folded;
    return _composeAdditive(
      { data: new Float32Array(rec.data), width: rec.width, height: rec.height,
        lod: 0, x: tx, y: ty }, id);
  }

  //Synchronous: the composed LOD-0 tile if we already have its bytes, else null. Recomposes
  //(from bytes already in hand — no I/O) when the grid set has moved under it.
  //
  //⚠⚠ IT NEVER READS THE RENDER CACHE, AND THAT IS DELIBERATE. A resident tile looks like the
  //cheaper answer, and it is the answer sampleHeightGridUniform takes — but the carve sampler
  //subtracts `Σ(filed carve deltas)` off this surface, and the ledger of filed deltas moves the
  //instant an op is appended while the fold that applies it is a requestAnimationFrame away, or
  //in a worker. Mixing the two would leave tiles that happen to be resident behind the ledger
  //and tiles that are not exactly in step with it — a seam down the middle of a corridor, and
  //for the tiles that lag, the recovered pre-carve ground is low by an entire road cut. That is
  //the measured 13.87 m where the ground was really 17.94 m, and the cobbled fin four metres
  //above both roads at every crossing. Composing from pristine every time means this surface is
  //`pristine + journal + exactly the grids the ledger names`, always, fold or no fold.
  //⚠⚠ THE JOURNAL IS AN INPUT TOO, AND NOTHING USED TO SAY WHEN IT MOVED. The composition is
  //`pristine + journal + grids`, but only terrain EDITS bumped _ground0Gen — and the boot fold
  //fills the journal (TerrainCompositor seeds it with every stroke layer's replay) many seconds
  //after the first solve has already asked for ground. Those tiles were composed with an EMPTY
  //journal and kept for the whole session: starry-desert's railway was solved, drawn, audited
  //and RE-CARVED against ground missing its sculpted hills — 17 m low at (554, 129), the track
  //buried in every rise, and a carve that was right to 2.4 cm reported stale at rms 0.20 m.
  //So the journal's own version stamp (heightJournal._hjVer, bumped by every write and every
  //seed) is checked here, and a move drops every composed tile AND every route solve, exactly
  //as a terrain edit does. Identity too: a director swap brings a fresh Map whose stamp could
  //collide with the old one's.
  //Compared as numbers, not heightJournal.stamp()'s string: this runs once per ground SAMPLE,
  //and a carve takes hundreds of thousands of them.
  var _jRef = null, _jVer = -1, _jSize = -1;
  function _syncJournal(){
    var d = B.director, J = d && d._heightJournal;
    if(!J) return;
    var ver = J._hjVer | 0;
    if(J === _jRef && ver === _jVer && J.size === _jSize) return;
    var first = _jRef === null;
    _jRef = J; _jVer = ver; _jSize = J.size;
    if(first) return;                              //nothing was composed against an older one
    if(B._invalidateRouteSolves) B._invalidateRouteSolves(); else B._invalidateGround0();
  }

  //Also called by _ensureRouteSolve BEFORE it hands out a cached solve: a solve is cached by
  //its def's signature, and returning it does not sample the ground — so without this a solve
  //made before the journal landed would be served (to the mesh rebuild that follows the fold,
  //say) until something else happened to read the ground first.
  B._syncGround0Journal = _syncJournal;

  function _ground0Tile(tx, ty){
    _syncJournal();
    var id = ALand.core.tileMath.tileId(0, tx, ty);
    var e = _ground0[id];
    if(e && e.gen === _ground0Gen) return e.tile;
    var rec = _ground0Src[id];
    if(!rec) return null;
    var tile = _ground0Compose(rec, tx, ty);
    _ground0[id] = { tile: tile, gen: _ground0Gen };
    return tile;
  }

  //Warm the LOD-0 ground over a world box. Await this before FILING anything solved against
  //the ground; fire it (unawaited) when a drag starts so the preview is lod-0 too.
  //A road's corridor is a handful of tiles — route-1-618227 spans 817 x 1251 m, a 4x5 box of
  //256 m tiles — so this is ~12-20 PNG decodes once, against a commit that already spends
  //seconds in the fold.
  B.ensureGround0 = function(minX, minZ, maxX, maxZ){
    var d = B.director;
    if(!d || !d.heightSource || !d._ready) return Promise.resolve(0);
    var size = B.getWorldSize();
    if(!size) return Promise.resolve(0);
    var ts = d.heightSource.tileSize || 256;
    var nx = Math.max(1, Math.round(size[0] / ts)), nz = Math.max(1, Math.round(size[1] / ts));
    var x0 = Math.max(0, Math.floor(minX / ts)), x1 = Math.min(nx - 1, Math.floor(maxX / ts));
    var z0 = Math.max(0, Math.floor(minZ / ts)), z1 = Math.min(nz - 1, Math.floor(maxZ / ts));
    var jobs = [];
    for(var ty = z0; ty <= z1; ty++){
      for(var tx = x0; tx <= x1; tx++){
        var id = ALand.core.tileMath.tileId(0, tx, ty);
        if(_ground0Src.hasOwnProperty(id)) continue;
        jobs.push([tx, ty]);
      }
    }
    return _ground0Warm(jobs);
  };

  //Warm only the tiles a CORRIDOR actually touches. A road runs diagonally more often than
  //not, and its bounding box is then mostly empty — the same pathology _clusterTiles was
  //written to dodge in the fold ("ten tiles stepping across the map merged into one cluster
  //whose box wanted 195 of 341 tiles"). Walking the solve's own stations instead keeps a
  //1.2 km road to the dozen tiles it is actually on.
  B.ensureGround0Along = function(xs, zs, reachM){
    var d = B.director;
    if(!d || !d.heightSource || !d._ready || !xs || !xs.length) return Promise.resolve(0);
    var size = B.getWorldSize();
    if(!size) return Promise.resolve(0);
    var ts = d.heightSource.tileSize || 256, r = reachM > 0 ? reachM : 0;
    var nx = Math.max(1, Math.round(size[0] / ts)), nz = Math.max(1, Math.round(size[1] / ts));
    var seen = {}, jobs = [];
    for(var i = 0; i < xs.length; i++){
      //Corner-sample the station's reach box: a station is at most one tile wide, so its four
      //corners name every tile it can touch.
      for(var c = 0; c < 4; c++){
        var wx = xs[i] + ((c & 1) ? r : -r), wz = zs[i] + ((c & 2) ? r : -r);
        var tx = Math.floor(wx / ts), ty = Math.floor(wz / ts);
        if(tx < 0 || ty < 0 || tx >= nx || ty >= nz) continue;
        var id = ALand.core.tileMath.tileId(0, tx, ty);
        if(seen[id]) continue;
        seen[id] = 1;
        if(_ground0Src.hasOwnProperty(id)) continue;
        jobs.push([tx, ty]);
      }
    }
    return _ground0Warm(jobs);
  };

  function _ground0Warm(jobs){
    if(!jobs.length) return Promise.resolve(0);
    var next = 0, done = 0;
    return new Promise(function(resolve){
      function pump(){
        if(next >= jobs.length){ if(done >= jobs.length) resolve(jobs.length); return; }
        var j = jobs[next++];
        _ground0Fetch(j[0], j[1], true)['catch'](function(){ return null; }).then(function(){
          done++;
          if(done >= jobs.length) resolve(jobs.length); else pump();
        });
      }
      for(var c = 0; c < 4 && c < jobs.length; c++) pump();
    });
  }

  //THE AUTHORING GROUND READ. Bilinear over the LOD-0 tile, through the director's OWN
  //_alSampleTile (exported as ALand.runtime.director.sampleHeightTile) so this and
  //getHeightAt cannot drift apart by a reconstruction filter.
  //
  //⚠ `miss`. getHeightAt's default is 0 m, which TerrainDirector calls "a lie that looks
  //like data" — a finite, plausible height an aggregating caller cannot tell from real
  //ground at sea level. A carve that reads it targets y=0 and digs a pit. Callers here pass
  //NaN and refuse.
  B.ground0At = function(x, z, miss){
    var d = B.director;
    if(!d || !d.heightSource) return (miss === undefined ? 0 : miss);
    var tm = ALand.core.tileMath, ts = d.heightSource.tileSize || 256;
    tm.worldToTileInto(x, z, 0, ts, _g0tp);
    var tile = _ground0Tile(_g0tp.x, _g0tp.y);
    var S = ALand.runtime.director.sampleHeightTile;
    if(tile && S){
      tm.tileBoundsInto(_g0tp.x, _g0tp.y, 0, ts, _g0b);
      B._ground0Stats.lod0++;
      return S(tile, x, z, _g0b.minX, _g0b.minZ, _g0b.maxX, _g0b.maxZ,
               ALand.core.heightEncoding(d.mapJson));
    }
    //Not warmed (or unreadable on disk). Degrade to the old finest-resident read rather than
    //refuse — but COUNT it, and record how coarse it got, so the reports can say so.
    var st = B._ground0Stats;
    st.fallback++;
    var lod = d.residentLodAt ? d.residentLodAt(x, z) : null;
    if(lod != null && lod > st.worstFallbackLod) st.worstFallbackLod = lod;
    return d.getHeightAt(x, z, miss);
  };

  //Coherent height tile at ANY lod, for the bake exporter. A tile resident in the render
  //cache is returned as-is (live edits + stream-in coherence keep it on the LOD-coherence
  //invariant); anything else is fetched pristine from disk and run through the SAME
  //stream-in composition (journal + visible bake/transform grids) against a stub director,
  //so composing leaks zero state into the live session. Resolves null when the tile can't
  //be fetched (missing/corrupt on disk).
  //--- pristine-height index (bake idempotence) --------------------------------
  //Which height tiles have a write-once pristine copy under tiles/height-src, recorded in
  //the .aland manifest: 1 = a sidecar exists, 0 = there was nothing on disk to preserve,
  //absent = never looked. save.js writes the sidecars; the compose below reads them.
  function _pristineIndex(){
    var m = B.manifest ? B.manifest() : null;
    if(!m) return {};
    var b = m.baked || (m.baked = {});
    return b.heightSrc || (b.heightSrc = {});
  }
  B.hasPristineHeight = function(lod, x, y){
    var v = _pristineIndex()[lod + '/' + x + '_' + y];
    return v === undefined ? null : !!v;
  };
  B._setPristineHeight = function(lod, x, y, present){
    _pristineIndex()[lod + '/' + x + '_' + y] = present ? 1 : 0;
  };
  //Coalesced into one manifest write at the end of a bake — a per-tile save would be a
  //whole-file POST per tile.
  B.savePristineHeightIndex = function(){
    return B.saveManifest ? B.saveManifest() : Promise.resolve(false);
  };

  //--- boot repair: tiles fetched before the pristine index was known -------------------
  //THE RACE. The _urlForTile rule below routes height reads to tiles/height-src, but it can
  //only answer once the .aland manifest — which is where the index lives — has loaded. The
  //director starts streaming as soon as map.json parses, and loadManifest is a separate fetch
  //in onDirectorReady's chain; layer-bridge's own comment two screens down already says
  //"tiles have been streaming throughout the fetch above". At boot that window catches the
  //COARSE pyramid first, which for a baked world is exactly the tiles that changed.
  //
  //So the rule alone was not enough, and the terrain still came up doubled at load. The tiles
  //fetched inside the window came from the baked pyramid and then had the journal applied on
  //top. This re-fetches them from the correct source and recomposes, once, before grid assets
  //and layers.json land — so everything downstream composes from real pristine bytes.
  //
  //Suspect = fetched while the index was unknown. Precise rather than "everything resident":
  //a tile stamped at load time when B._manifestLoaded was already true came from the right
  //URL by construction. Idempotent (the stamp), so late in-flight arrivals get swept too.
  function _isSuspectHeightTile(t){
    return !!t && !!t.data && !t._pristineSrc;
  }
  //Ids whose fetch was ALREADY IN FLIGHT when the index arrived. They carry the pre-manifest
  //URL, so they will land holding baked bytes however late they are — the manifest being
  //loaded by then says nothing about where those bytes came from.
  var _staleHeightFetches = null;
  var _repristineAgain = null;
  //⚠ A BAKE IS THE SAME RACE AS BOOT, AND IT LASTS LONGER. The bake overwrites tiles/height with
  //its output as it goes but saves the pristine INDEX last, so for its whole duration
  //hasPristineHeight cannot say that a tile has a pristine copy — and a tile that streams in
  //meanwhile is fetched from tiles/height, which by then already contains the edits, and then has
  //the journal and every carve grid applied on top of them. Every edit lands TWICE: a road cut
  //five metres deep renders ten metres deep, and its shoulder is still only two metres wide, so
  //the cut bank becomes a vertical wall. That is Dante's canyon, from a bake he did not touch.
  //
  //Tiles fetched in that window are left UNSTAMPED, exactly like the boot-race ones, and
  //save.js sweeps them with _repristineHeightTiles once the index is written. Not swept during
  //the bake: tiles/height-src is still being filled, so there is nothing correct to re-source
  //from yet.
  B._heightBakeInFlight = false;
  B._stampHeightTileSource = function(tile, id){
    //Called from the streamer hook: record whether the index was knowable at FETCH time.
    if(!tile || !B._manifestLoaded) return;
    if(B._heightBakeInFlight) return;
    if(_staleHeightFetches && _staleHeightFetches.has(id)){
      _staleHeightFetches['delete'](id);
      //Left unstamped on purpose → the sweep will re-source it. Debounced, because these
      //arrive in bursts and each one is a fetch.
      if(!_repristineAgain){
        _repristineAgain = setTimeout(function(){ _repristineAgain = null; _repristineHeightTiles(); }, 60);
      }
      return;
    }
    tile._pristineSrc = true;
  };

  function _repristineHeightTiles(){
    var d = B.director;
    if(!d || !d.heightCache || !d.heightCache.map) return Promise.resolve(0);
    var idx = _pristineIndex(), any = false;
    for(var k in idx){ if(idx.hasOwnProperty(k)){ any = true; break; } }
    //A project that has never been baked has no sidecars, so tiles/height IS the pristine
    //source and there is nothing to repair. That is the overwhelmingly common case — leave it
    //completely untouched rather than paying a sweep for it.
    if(!any) return Promise.resolve(0);

    //Drop anything still QUEUED: those items were built with the pre-manifest URL, and the
    //director re-enqueues whatever it still needs on the next tick — now routed correctly.
    //In-flight fetches cannot be recalled, so remember them instead and refuse to trust the
    //tiles they deliver.
    if(d.heightStreamer && _staleHeightFetches === null){
      _staleHeightFetches = new Set();
      if(d.heightStreamer.inFlight) d.heightStreamer.inFlight.forEach(function(id){ _staleHeightFetches.add(id); });
      if(d.heightStreamer.clear) d.heightStreamer.clear();
    }

    var suspect = [];
    d.heightCache.map.forEach(function(e, id){
      var t = e.tile;
      if(!_isSuspectHeightTile(t)) return;
      if(B.hasPristineHeight(t.lod, t.x, t.y) === null){
        t._pristineSrc = true;   //no bake touched it; the tile it already holds is pristine
        return;
      }
      suspect.push({id: id, tile: t});
    });
    if(!suspect.length) return Promise.resolve(0);

    var decode = ALand.runtime.streaming.decodeHeightmapPng, fixed = [], absent = 0, pristineById = {};
    return Promise.all(suspect.map(function(s){
      var t = s.tile;
      //_urlForTile now routes to the sidecar. An index of 0 means there was nothing on disk
      //to preserve, so this 404s by design — see the rule below.
      return decode(d._urlForTile('height', t.lod, t.x, t.y)).then(function(res){
        if(res.texture && res.texture.dispose) res.texture.dispose();  //transient, never rendered
        if(!res.data || res.data.length !== t.data.length) return;
        t.data.set(res.data);
        //_compBase snapshotted the BAKED bytes as this tile's pre-edit state, which would
        //feed every later recompose the very data we are removing. Drop it and let
        //_onTilePreEdit re-record from the pristine bytes now in place.
        if(d._compBase) delete d._compBase[s.id];
        delete t._bakeSig;               //force _recomposeStaleBakeTiles to rebuild this tile
        t._pristineSrc = true;
        fixed.push(s.id);
        pristineById[s.id] = res.data.slice();
      }, function(){
        //Unreachable pristine tile. Index 0 (nothing existed pre-bake) lands here by design;
        //so does a deleted sidecar. Either way we cannot reconstruct the pre-bake bytes, so
        //stamp it and move on rather than re-fetching every sweep — and say so, because this
        //tile will render its baked height with the journal on top.
        absent++;
        t._pristineSrc = true;
      });
    })).then(function(){
      if(fixed.length){
        //Journal and grid deltas get re-applied by the recompose sweep that follows in the
        //boot chain (and by the layers fold after that); here we only restore the base and
        //let the tile redraw.
        fixed.forEach(function(id){
          var e = d.heightCache.map.get ? d.heightCache.map.get(id) : null;
          var t = e && e.tile;
          ALand.runtime.streaming.tileTouched(t);
          if(t && d.worldAuthority) d.worldAuthority.invalidateTile(t.lod, t.x, t.y, 'bake');
        });
        console.info('[a-faraway-land editor] re-sourced ' + fixed.length + ' height tile(s) from ' +
                     'tiles/height-src — they had streamed from the baked pyramid before the ' +
                     'project file loaded');
        //⚠ THE FOLD'S CACHED LAYER RESULTS WERE BUILT ON THE BAKED BYTES. A layer entry holds
        //ABSOLUTE tiles (base + that layer), and the fold takes each layer's change as
        //`entry − base`. Swap the base for the pristine bytes under a live entry and that
        //change becomes `layer + (baked − pristine)` = the layer PLUS every edit already in
        //the bake: the whole stack lands twice, on a tile stamped pristine, and every later
        //fold re-applies it from the cache. Only the LATE sweep can hit this (a baked fetch
        //still in flight when the project file loaded lands after a fold has run); the boot
        //sweep runs before layers.json. Dante's starry-desert, 2026-12-15: lod-2 root tile
        //54.8 m against its children's 32.1 m in Firefox, a ring of risen ground at the
        //morph distance. Drop those results and refold (terrain.js _baseReplaced).
        if(LBP._baseReplaced) LBP._baseReplaced(pristineById);
        if(B._invalidateGround0) B._invalidateGround0();
      }
      if(absent){
        console.warn('[a-faraway-land editor] ' + absent + ' height tile(s) have no pristine copy to ' +
                     'restore; they will render their BAKED height with edits re-applied on ' +
                     'top. Re-bake to bring tiles/height-src back in step.');
      }
      return fixed.length;
    });
  }
  B._repristineHeightTiles = _repristineHeightTiles;

  //Apply the stream-in composition to a freshly-sourced PRISTINE tile: journal first, then
  //every visible grid delta, against a stub so nothing leaks into the live session. The one
  //place that recipe lives for the bake path.
  //⚠⚠ THE ADDITIVE RECIPE BELOW IS ONLY THE TRUTH FOR AN ADDITIVE STACK. `pristine + journal +
  //grids` is what the fold does when every layer is Add at opacity 1 with no mask. The moment a
  //layer is Replace / Raise / Lower, masked, faded, waterline-split or inside an isolating
  //folder, the fold computes something else — TerrainCompositor._composeJournal says so in as
  //many words ("non-add blends aren't modeled here") — and the resident tiles are put right by
  //the next fold. A tile composed HERE never gets that fold. And this is where the road carve
  //reads its ground.
  //
  //Dante's Sunken Shores: a hill built up by Add and Replace layers stacked over a flat seabed.
  //The additive recipe stacked every Replace on top of everything beneath it instead of letting
  //it win, so the "ground" the road was solved against stood metres above the real hill. The
  //pre-carve subtraction is exact, but it was exact against the wrong surface: the road flew
  //over the real hill on its imaginary one, and the carve (roadbed − imaginary ground, applied
  //to the REAL ground) dug the hill out from under it. Every re-carve read the result back
  //and ratcheted further.
  //
  //So a non-additive stack composes through THE FOLD ITSELF: TerrainCompositor.recompute run
  //against a stub director holding only this tile (plus context), exactly as the
  //compositor tests drive it. No second implementation of blend semantics to drift.
  function _composeHeightTileFromPristine(tile, id){
    if(B._needsFold && B._needsFold()){
      var folded = _foldComposeTile(tile, LBP._buildFoldPlan());
      if(folded) return folded;
    }
    return _composeAdditive(tile, id);
  }
  function _composeAdditive(tile, id){
    var d = B.director;
    var stub = { _heightJournal: d._heightJournal, heightSource: d.heightSource };
    d._applyHeightJournalToTile.call(stub, tile);
    var bakes = LBP._visibleBakeEntries();
    for(var i = 0; i < bakes.length; i++){
      ALand.runtime.layers.LayerReplay.applyBakeAssetToTile(stub, tile, id, bakes[i].asset, bakes[i].opacity);
    }
    return tile;
  }

  //--- fold-correct composition --------------------------------------------------------------
  //Fold `plan` over pristine tiles, off to the side: a stub director whose height cache holds
  //`tiles` (the ones we want back), any `context` tiles (pristine, same lod: edge context for
  //neighbourhood brushes like Smooth whose window crosses a tile edge), and the coarser resident
  //tiles above them at their pristine bytes (a brush painted from afar froze its read window at
  //the pinned lod, see BrushEngine.chooseSnapLod, and without that lod in the cache it reads
  //nothing). Returns the folded data for each of `tiles`, in order, or null if the fold could
  //not run. Nothing here touches the live session: own cache, own journal, own layer cache.
  //
  //⚠ ONE FOLD FOR MANY TILES. A stroke's cost is its replay, not the tiles it lands on, so
  //folding a corridor tile by tile replays the whole stack once per tile. `_residentOnly` keeps
  //the brush from journaling the LOD-0 footprint the stub does not hold (BrushEngine).
  function _foldComposeTiles(tiles, plan, context){
    var d = B.director, TC = L.TerrainCompositor, T = ALand.runtime.tools;
    if(!d || !d.heightSource || !TC || !T || !T.BrushEngine || !LBP._replayCtx || !plan || !tiles.length) return null;
    var tm = ALand.core.tileMath, ts = d.heightSource.tileSize || 256;
    var map = new Map(), HJ = ALand.core.heightJournal;
    var stub = {
      _ready: true, _residentOnly: true, heightSource: d.heightSource, heightPinLod: d.heightPinLod,
      mapJson: d.mapJson, _seaLevelN: d._seaLevelN,
      heightCache: { map: map,
                     get: function(id){ var e = map.get(id); return e ? e.tile : null; },
                     has: function(id){ return map.has(id); } },
      worldAuthority: { invalidateTile: function(){} },
      _modifiedHeightTiles: new Set(), _modifiedSplatTiles: new Set(),
      _heightJournal: new Map(), _compBase: {},
      _onTilePreEdit: function(id, lod, t){
        if(stub._compBase[id] === undefined && t && t.data) stub._compBase[id] = t.data.slice();
      },
      addHeightJournalDelta: function(id, x, y, texel, w, h, delta){
        HJ.add(this._heightJournal, id, x, y, texel, w, h, delta);
      }
    };
    var eng = new T.BrushEngine(stub);
    stub.getBrushEngine = function(){ return eng; };
    stub.paintStroke = function(o){ return eng.applyStroke(o); };
    function put(t, lod){
      var id = tm.tileId(lod, t.x, t.y);
      if(map.has(id)) return map.get(id).tile;
      var copy = { data: new Float32Array(t.data), width: t.width, height: t.height, x: t.x, y: t.y, lod: lod };
      map.set(id, { tile: copy, lastUsed: 0 });
      return copy;
    }
    var lod = tiles[0].lod || 0, lws = ts * (1 << lod), out = [], i;
    var bx0 = Infinity, bz0 = Infinity, bx1 = -Infinity, bz1 = -Infinity;
    for(i = 0; i < tiles.length; i++){
      out.push(put(tiles[i], lod));
      bx0 = Math.min(bx0, (tiles[i].x - 1) * lws); bz0 = Math.min(bz0, (tiles[i].y - 1) * lws);
      bx1 = Math.max(bx1, (tiles[i].x + 2) * lws); bz1 = Math.max(bz1, (tiles[i].y + 2) * lws);
    }
    for(i = 0; context && i < context.length; i++) put(context[i], lod);
    //Coarse context, at PRISTINE bytes (the compositor's own base rule: a tile with no _compBase
    //snapshot was never edited).
    d.heightCache.map.forEach(function(e, id){
      var t = e.tile;
      if(!t || !t.data || !((t.lod || 0) > lod)) return;
      var b = tm.tileBounds(t.x, t.y, t.lod, ts);
      if(b.maxX < bx0 || b.minX > bx1 || b.maxZ < bz0 || b.minZ > bz1) return;
      var pristine = (d._compBase && d._compBase[id]) || t.data;
      if(pristine.length !== t.data.length) return;
      put({ data: pristine, width: t.width, height: t.height, x: t.x, y: t.y }, t.lod);
    });
    var ctx = Object.create(LBP._replayCtx());
    ctx.field = function(){ return new T.HeightField(stub); };
    var LR = L.LayerReplay, sticky = LR.unresolvedGrid;
    try {
      TC.recompute(stub, plan, ctx);
    } catch(err){
      console.warn('[a-faraway-land editor] off-screen fold of ' + tiles.length + ' tile(s) failed — composing ' +
                   'additively instead, which ignores Replace/Raise/Lower and masks:', err);
      return null;
    } finally { LR.unresolvedGrid = sticky; }
    for(i = 0; i < out.length; i++) out[i] = out[i].data;
    return out;
  }
  //One tile (the bake exporter's path: any lod, fetched one at a time).
  function _foldComposeTile(tile, plan){
    var r = _foldComposeTiles([tile], plan, null);
    if(!r) return null;
    tile.data = r[0];
    return tile;
  }

  //The fold plan with the route-carve layer taken out: the ground BEFORE ANY ROAD, which is what
  //every route solves and carves against. Folder table carried over (L.foldProgram reads it).
  function _routeCarveLayerIds(){
    var out = {}, ls = B.layers._stack.layers;
    for(var i = 0; i < ls.length; i++){
      if(ls[i].kind === 'terrain' && ls[i].name === LBP.ROUTE_CARVE_LAYER) out[ls[i].id] = true;
    }
    return out;
  }
  function _preCarvePlan(){
    var plan = LBP._buildFoldPlan(), rc = _routeCarveLayerIds(), out = [], carves = [];
    for(var i = 0; i < plan.length; i++){
      if(rc[plan[i].layerId]) carves.push(plan[i]); else out.push(plan[i]);
    }
    out.groups = plan.groups;
    return { plan: out, carves: carves, full: plan };
  }
  //What the pre-carve ground depends on: every non-carve layer's ops, blend, opacity, masks and
  //order; the folders; the mask library; the sea line; which grid assets have arrived. NOT the
  //route carves — so re-carving a road (the thing that happens on every road edit) reuses the
  //folded tiles and only re-adds the carve grids on top.
  function _preCarveSig(pc){
    var s = '', p = pc.plan;
    for(var i = 0; i < p.length; i++){
      var e = p[i];
      s += e.layerId + ':' + e.blend + ':' + e.opacity + ':' + e.aboveWater + ':' + e.belowWater + ':' +
           JSON.stringify(e.mask || null) + ':' + JSON.stringify(e.maskRef || null) + ':' +
           (e.gpath || []).join('/') + '[';
      for(var j = 0; j < e.ops.length; j++){ var o = e.ops[j].op; s += (o && o.action != null ? o.action : '?') + '.'; }
      s += ']';
    }
    s += '|g' + JSON.stringify(p.groups || null);
    s += '|m' + (B.masks && B.masks.rev ? B.masks.rev() : 0);
    s += '|s' + (B.director ? B.director._seaLevelN : '');
    s += '|x' + (B._groundGaps ? B._groundGaps() : 0);
    return s;
  }
  //tileId -> Float32Array: folded pre-carve LOD-0 ground, valid while _preCarveKey matches.
  var _preCarve0 = {}, _preCarveOrder = [], _preCarveKey = null, _preCarveGen = -1, _preCarveNow = null;
  //Once per _ground0Gen: rebuild the plan + signature, and drop the cache if anything under the
  //roads changed. Returns { plan, carves, sig } or null when the stack is additive (the old
  //recipe is exact there and needs no fold).
  function _preCarveState(){
    if(_preCarveGen === _ground0Gen) return _preCarveNow;
    _preCarveGen = _ground0Gen;
    if(!(B._needsFold && B._needsFold()) || !LBP._buildFoldPlan){ _preCarveNow = null; return null; }
    var pc = _preCarvePlan();
    pc.sig = _preCarveSig(pc);
    if(pc.sig !== _preCarveKey){ _preCarve0 = {}; _preCarveCtx = {}; _preCarveOrder = []; _preCarveKey = pc.sig; }
    _warnCarveNotOnTop(pc);
    _preCarveNow = pc;
    return pc;
  }
  //The carve is ADDED onto the pre-carve ground (that is what `ground0 − Σcarves = pre-carve`
  //assumes, and what the fold does when the carve layer is the top Add layer at full strength).
  //Anything absolute above it, or a fade/mask on it, and the terrain no longer carries the carve
  //the roads were cut to. Said once per stack shape, not per sample.
  var _carveTopWarned = null;
  function _warnCarveNotOnTop(pc){
    var full = pc.full, bad = null, seen = false;
    for(var i = 0; i < full.length; i++){
      var isCarve = false;
      for(var c = 0; c < pc.carves.length; c++) if(pc.carves[c] === full[i]) isCarve = true;
      if(isCarve){
        seen = true;
        if(full[i].blend !== 'add' || full[i].opacity < 0.999 || L.maskActive(full[i].mask) || full[i].maskRef)
          bad = 'the "' + LBP.ROUTE_CARVE_LAYER + '" layer is not a plain Add layer at 100% (blend, opacity or mask changed)';
      } else if(seen && full[i].ops.length && full[i].blend !== 'add'){
        bad = 'a ' + full[i].blend + ' layer sits ABOVE "' + LBP.ROUTE_CARVE_LAYER + '" and overwrites the road cuts';
      }
    }
    if(bad && _carveTopWarned !== bad){
      console.warn('[a-faraway-land editor] roads: ' + bad + '. Roads are solved against the ground under ' +
                   'that layer, so the terrain will not match them — keep "' + LBP.ROUTE_CARVE_LAYER +
                   '" at the top of the terrain stack, Add, 100%.');
    }
    _carveTopWarned = bad;
  }
  //⚠ A TILE FOLDED WITHOUT ITS NEIGHBOUR IS WRONG AT THAT EDGE, AND THE NEIGHBOUR WILL NOT AGREE.
  //Smooth, Flatten, Erode read a window that crosses tile edges. Fold tile A while B (next door)
  //is not in hand and A's edge is smoothed against nothing; fold B later WITH A as context and
  //B's edge is smoothed properly. The two copies of the shared edge then differ — a step exactly
  //on the tile boundary (1.7 cm from two small strokes in check-ground-fold §7; metres from a big
  //brush), and the road solved across it jutted up or down right there (Dante: "when the road
  //gets drawn over one of the region intersections … it juts hard up or down").
  //So each folded tile remembers which of its eight neighbours were in hand, and a neighbour that
  //arrives later drops it to be folded again — and stales the roads over it, which were solved on
  //the bad edge.
  var _preCarveCtx = {};       //tileId -> bitmask of the 8 neighbours present at fold time
  function _neighbourBit(dx, dz){ var b = (dz + 1) * 3 + (dx + 1); return b > 4 ? b - 1 : b; }
  function _neighbourMask(tx, ty){
    var m = 0;
    for(var dz = -1; dz <= 1; dz++) for(var dx = -1; dx <= 1; dx++){
      if(!dx && !dz) continue;
      if(_ground0Src[ALand.core.tileMath.tileId(0, tx + dx, ty + dz)]) m |= 1 << _neighbourBit(dx, dz);
    }
    return m;
  }
  function _neighbourArrived(id){
    var TM = ALand.core.tileMath, t = TM.tileIdCoords ? TM.tileIdCoords(id) : null;
    if(!t || t.lod !== 0) return;
    var ts = (B.director && B.director.heightSource) ? B.director.heightSource.tileSize : 256;
    for(var dz = -1; dz <= 1; dz++) for(var dx = -1; dx <= 1; dx++){
      if(!dx && !dz) continue;
      var nid = TM.tileId(0, t.x + dx, t.y + dz);
      if(!_preCarve0[nid]) continue;
      //The arriving tile sits at (−dx, −dz) as seen from the neighbour.
      if(_preCarveCtx[nid] & (1 << _neighbourBit(-dx, -dz))) continue;
      delete _preCarve0[nid]; delete _preCarveCtx[nid]; delete _ground0[nid];
      if(B._invalidateRouteSolvesIn){
        var x0 = (t.x + dx) * ts, z0 = (t.y + dz) * ts;
        B._invalidateRouteSolvesIn(x0, z0, x0 + ts, z0 + ts);
      }
    }
  }
  //LOD-0 ground for a NON-ADDITIVE stack: the folded pre-carve tile (cached across road edits),
  //with the route carves added on top the way the fold adds its top Add layer. Null → the
  //caller composes additively (an additive stack, or the fold could not run).
  //
  //A miss folds a BATCH: every pristine tile already in hand within FOLD_BATCH_R tiles that has
  //no folded copy yet, plus the ring around them as edge context. A road asks for its corridor
  //tile after tile, and they are warmed together (ensureGround0Along), so one replay of the
  //stack serves a neighbourhood instead of one tile.
  var FOLD_BATCH_R = 2;
  function _ground0FoldCompose(rec, tx, ty){
    var pc = _preCarveState();
    if(!pc) return null;
    var tm = ALand.core.tileMath;
    var id = tm.tileId(0, tx, ty);
    var pre = _preCarve0[id];
    if(!pre){
      var want = [{ data: rec.data, width: rec.width, height: rec.height, x: tx, y: ty }], ids = [id], inBatch = {};
      inBatch[id] = true;
      var R = FOLD_BATCH_R, dx, dz, nid, nrec;
      for(dz = -R; dz <= R; dz++) for(dx = -R; dx <= R; dx++){
        nid = tm.tileId(0, tx + dx, ty + dz);
        if(inBatch[nid] || _preCarve0[nid]) continue;
        nrec = _ground0Src[nid];
        if(!nrec) continue;
        inBatch[nid] = true; ids.push(nid);
        want.push({ data: nrec.data, width: nrec.width, height: nrec.height, x: tx + dx, y: ty + dz });
      }
      var context = [];
      for(dz = -R - 1; dz <= R + 1; dz++) for(dx = -R - 1; dx <= R + 1; dx++){
        nid = tm.tileId(0, tx + dx, ty + dz);
        if(inBatch[nid]) continue;
        nrec = _ground0Src[nid];
        if(nrec) context.push({ data: nrec.data, width: nrec.width, height: nrec.height, x: tx + dx, y: ty + dz });
      }
      var res = _foldComposeTiles(want, pc.plan, context);
      if(!res) return null;
      for(var k = 0; k < ids.length; k++){
        _preCarve0[ids[k]] = res[k];
        _preCarveCtx[ids[k]] = _neighbourMask(want[k].x, want[k].y);
        //Bounded like the pristine bytes: a whole-field bake walks every tile in the world.
        _preCarveOrder.push(ids[k]);
      }
      while(_preCarveOrder.length > GROUND0_SRC_CAP) delete _preCarve0[_preCarveOrder.shift()];
      pre = _preCarve0[id];
    }
    var tile = { data: new Float32Array(pre), width: rec.width, height: rec.height, lod: 0, x: tx, y: ty };
    var stub = { heightSource: B.director.heightSource };
    for(var i = 0; i < pc.carves.length; i++){
      var e = pc.carves[i];
      for(var j = 0; j < e.ops.length; j++){
        var op = e.ops[j].op, p = op && op.payload;
        if(!op || op.kind !== 'bake' || !p || !p.bakeId) continue;
        var a = B._bakeAssets ? B._bakeAssets[p.bakeId] : null;
        if(a && a.delta) L.LayerReplay.applyBakeAssetToTile(stub, tile, id, a, e.opacity);
      }
    }
    return tile;
  }

  B.composeCoherentHeightTile = function(lod, tx, ty){
    var d = B.director;
    if(!d || !d._ready) return Promise.resolve(null);
    var tileMath = ALand.core.tileMath;
    var id = tileMath.tileId(lod, tx, ty);
    var cached = d.heightCache.get(id);
    if(cached && cached.data) return Promise.resolve(cached);

    //PRISTINE SOURCE, most trustworthy first. The composition below is "pristine + journal +
    //grids", so feeding it anything already composited double-applies every delta — which is
    //exactly what a second Bake & Export used to do to every tile that wasn't resident at
    //the time (tiles/height holds the FIRST bake's output by then).
    //  • _compBase — this session's own pre-edit snapshot. Survives eviction, so it covers
    //    the common "edited while resident, evicted before the bake" case with no I/O.
    //  • tiles/height-src — the write-once copy save.js takes before it overwrites a tile.
    //  • tiles/height — untouched by any bake so far, so still pristine.
    var ts = d.heightSource ? d.heightSource.tileSize : 0;
    var snap = d._compBase && d._compBase[id];
    if(snap && ts && snap.length === ts * ts){
      return Promise.resolve(_composeHeightTileFromPristine(
        { data: snap.slice(), width: ts, height: ts, lod: lod, x: tx, y: ty }, id));
    }
    var url = (B.hasPristineHeight(lod, tx, ty) === true)
      ? B.projectUrl('tiles/height-src/' + lod + '/' + tx + '_' + ty + '.png')
      : d._urlForTile('height', lod, tx, ty);
    return ALand.runtime.streaming.decodeHeightmapPng(url)
      .then(function(res){
        //Transient decode: dispose the DataTexture the decoder makes (never rendered)
        //and do NOT insert into the render cache (no eviction churn, no side effects).
        if(res.texture && res.texture.dispose) res.texture.dispose();
        return _composeHeightTileFromPristine(
          { data: res.data, width: res.width, height: res.height, lod: lod, x: tx, y: ty }, id);
      }, function(){ return null; });
  };

  //Take the worker/sim output (applied height delta + analysis maps) and commit it: store the
  //delta asset, park the analysis maps, drop a new 'add' "Erosion bake" terrain layer carrying
  //a bake op, and schedule the fold. Returns the new layer id. Shared by the worker and the
  //synchronous fallback so both paths commit identically.
  //Park a frozen grid asset (bake/smooth delta, transform delta, coverage source) in the
  //store and hand back its id (the op carries the id; the asset holds the bytes).
  //asset = { delta: Float32Array, w, h, worldX, worldZ, originX?, originZ?, spanX?, spanZ? }
  //— origin/span default to the whole world in applyBakeAssetToTile (region-scoped grids
  //are the selection-transform case).
  B._storeGridAsset = function(asset, prefix){
    var id = (prefix || 'grid') + '-' + (++LBP._bakeSeq) + '-' + Date.now();
    B._bakeAssets[id] = asset;
    return id;
  };

  //Whole-world height-delta convenience used by erosion bake AND smooth.
  function _storeBakeAsset(delta, n, size){
    return B._storeGridAsset({ delta: delta, w: n, h: n, worldX: size[0], worldZ: size[1] }, 'bake');
  }

  //Store a committed selection-transform's frozen delta (BrushEngine cmd.deltaAsset,
  //region-scoped) and hand back its id for the transform op's payload.deltaId.
  B._storeTransformDelta = function(da){
    if(!da || !da.delta) return null;
    var size = B.getWorldSize();
    if(size){ da.worldX = size[0]; da.worldZ = size[1]; }
    return B._storeGridAsset(da, 'xform');
  };

  //Schedule the folds a height-delta op triggers: terrain re-fold, object re-drop (ground
  //moved), and a texture re-fold IF any texture layer's mask reads height/slope. Shared.
  function _afterDeltaCommit(){
    LBP._scheduleRecompute();
    LBP._scheduleObjectRedrop();
    LBP._scheduleSoundRedrop();
    LBP._scheduleLightingRedrop();
    if(LBP._textureDependsOnHeight()) LBP._scheduleTextureRecompute();
    if(B._invalidateRouteSolves) B._invalidateRouteSolves();   //ground moved → routes re-solve on next use
    if(B.onChange) B.onChange();
  }
  B._afterDeltaCommit = _afterDeltaCommit;   //the World workspace's push files bake ops too

  function _commitBake(delta, maps, n, size, vScale, params){
    var d = B.director;
    var bakeId = _storeBakeAsset(delta, n, size);
    d._analysisMaps = {
      flow: maps.flow, sediment: maps.sediment, deposition: maps.deposition, talus: maps.talus,
      drainage: maps.drainage || null,   //valley-pass river skeleton (water system seed)
      w: n, h: n, worldX: size[0], worldZ: size[1], vScale: vScale, seed: (params.seed != null ? params.seed : null)
    };
    var layerId = B.layers.addContentLayerWithOp('Erosion bake', function(lid){
      return L.Operation({
        layerId: lid, kind: 'bake', toolId: 'erode', params: params,
        payload: { bakeId: bakeId, resolution: n, worldX: size[0], worldZ: size[1] }
      });
    });
    _afterDeltaCommit();
    return layerId;
  }
})();
