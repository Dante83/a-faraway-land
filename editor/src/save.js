//save — write modified tiles back to disk through the Vite dev-server endpoint.
//
//Same shape as the Phase E.1 saver, generalized over both fields: height tiles
//(24-bit RGB PNG) and splat tiles (RGBA PNG). Each modified LOD-0 tile is exported
//to a Blob by the director, base64-encoded, and POSTed to /editor-api/write-file,
//which writes it under the PROJECTS root — outside the repo — as named by the `root`
//field on each request (see editor/vite.config.js). Electron (Phase F) swaps the POST
//for IPC; nothing else changes.
//
//Save also writes the .aland project file itself, last: see ALandEditor.save below.

window.ALandEditor = window.ALandEditor || {};

(function(){
  //Every path below is scoped to the project this session opened (see project.js).
  //Resolved once at load: switching projects is a reload, never an in-place swap.
  //
  //P() is the WRITE space (POST bodies), U() the FETCH space (URLs). They are not
  //interchangeable — see the note at the top of project.js. Anything that reads back
  //something this file wrote must use U(), never '/' + P().
  var P = window.ALandEditor.projectPath;
  var U = window.ALandEditor.projectUrl;

  var HEIGHT_PATH = P('tiles/height');
  //Write-once copy of each height tile as it was BEFORE the first bake overwrote it.
  //_bakeHeightPyramid composites into tiles/height, and composeCoherentHeightTile rebuilds a
  //non-resident tile as "disk + journal + grids" — which assumes the disk tile is pristine.
  //After one bake it is not, so a second bake re-applied every delta on top of the first
  //bake's own output and the pyramid drifted a vintage per bake. Preserving the pristine
  //bytes here is what makes the compose idempotent: it always starts from the same place.
  var HEIGHTSRC_PATH = P('tiles/height-src');
  var SPLAT_PATH  = P('tiles/splat');
  var SPLAT2_PATH = P('tiles/splat2');
  //The material id behind each splat weight slot. Written alongside the weights — the fold
  //produces both halves together, and a project whose weights moved but whose ids didn't
  //would repaint itself on the next load.
  var SPLATIDX_PATH  = P('tiles/splat-idx');
  var SPLATIDX2_PATH = P('tiles/splat-idx2');
  var LAYERS_PATH = P('layers.json');
  //Playlists + streams + their folders. A sidecar rather than a key inside layers.json
  //because it is a LIBRARY, not stack state: several layers reference one playlist, and a
  //playlist outlives every layer that ever used it.
  var AMBIENCE_PATH = P('ambience.json');
  var AMBIENCE_URL  = U('ambience.json');
  //Saved masks (MaskLibrary): names, folders and each mask's op log. A sidecar for the same
  //reason as ambience.json — a mask is a LIBRARY entry that several layers/folders link, and
  //it outlives any one of them. Snapshot grids live in the grid-asset store (srcId).
  var MASKS_PATH = P('masks.json');
  var MASKS_URL  = U('masks.json');
  //Endless-audio descriptors. Its own file because a grain table is two orders of magnitude
  //bigger than everything else in ambience.json, and it is derived data — losing it costs a
  //re-analysis, not authored work.
  var TEXTURES_PATH = P('textures.json');
  var TEXTURES_URL  = U('textures.json');

  function blobToBase64(blob){
    return new Promise(function(resolve, reject){
      var r = new FileReader();
      r.onerror = function(){ reject(r.error); };
      r.onload = function(){
        var s = r.result;                       //"data:image/png;base64,…"
        var comma = s.indexOf(',');
        resolve(comma >= 0 ? s.slice(comma + 1) : s);
      };
      r.readAsDataURL(blob);
    });
  }

  //Raw-bytes write for anything big (imported models): no base64, no JSON — see write-raw in
  //vite.config.js for the Firefox "allocation size overflow" this exists to avoid.
  function postBlob(path, blob){
    var q = 'path=' + encodeURIComponent(path) +
            '&root=' + encodeURIComponent(window.ALandEditor.projectWriteRoot || 'projects');
    return fetch('/editor-api/write-raw?' + q, {
      method: 'POST', headers: {'Content-Type': 'application/octet-stream'}, body: blob
    }).then(function(r){
      if(!r.ok) return r.text().then(function(t){ throw new Error(path + ': HTTP ' + r.status + ' ' + t); });
    });
  }
  window.ALandEditor._postBlob = postBlob;

  function postTile(path, base64){
    return fetch('/editor-api/write-file', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      //`root` names the server-side directory `path` is relative to ('repo' or
      //'projects'), so moving worlds out of the checkout is one constant in project.js
      //rather than a change at every write site.
      body: JSON.stringify({path: path, base64: base64, root: window.ALandEditor.projectWriteRoot})
    }).then(function(r){
      if(!r.ok) return r.text().then(function(t){ throw new Error(path + ': HTTP ' + r.status + ' ' + t); });
    });
  }

  //Export + POST every dirty tile of one field. Returns a Promise<count>.
  function saveField(director, ids, exportFn, basePath){
    var chain = Promise.resolve();
    ids.forEach(function(id){
      chain = chain.then(function(){
        var coords = director.getTileCoords(id);
        if(!coords) return;
        return director[exportFn](id)
          .then(blobToBase64)
          .then(function(b64){
            return postTile(basePath + '/' + coords.lod + '/' + coords.x + '_' + coords.y + '.png', b64);
          });
      });
    });
    return chain.then(function(){ return ids.length; });
  }

  //Encode a JS object as base64 UTF-8 JSON for the byte-writing endpoint.
  function jsonToBase64(obj){
    return btoa(unescape(encodeURIComponent(JSON.stringify(obj, null, 2))));
  }

  //Read one of the sidecar manifests.
  //
  //404 means "this project has never saved one" — normal, silent, returns null. ANY
  //other failure is real and gets said out loud, because the alternative is what this
  //used to do: `r.ok ? r.json() : null` turned a 500, a broken mount and a truncated
  //file all into "no objects in this project", so the assets quietly failed to come back
  //and the next save wrote that emptiness down as the truth.
  function loadManifestJson(url, label){
    return fetch(url)
      .then(function(r){
        if(r.status === 404) return null;
        if(!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      ['catch'](function(err){
        console.error('[a-faraway-land editor] could not read ' + label + ' (' + url + ') — ' +
                      'anything it holds will NOT be restored: ' + (err && err.message || err));
        return null;
      });
  }

  //--- SAVE = project file (non-destructive) ---------------------------------
  //Save writes the LAYER PROJECT only: the full stack (groups, layers, settings), every
  //layer's op log and redo stack, the asset manifests, and the .aland manifest itself.
  //It does NOT bake tiles — the on-disk height/splat tiles stay pristine, and reopening
  //replays the ops onto them (see layer-bridge). Baking is a separate, explicit step
  //(below). Returns Promise<1> (one project written).
  window.ALandEditor.save = function(director){
    var B = window.ALandEditor;
    //REJECT rather than resolve(0). This used to return 0 quietly, and the ⌘S handler
    //logs "saved project" on ANY resolution — so a save that wrote nothing at all still
    //reported success, and you only discovered it when the project came back empty.
    //If the layer store is missing there is no project to write, and that is an error.
    if(!B.layers || !B.layers.serialize){
      return Promise.reject(new Error('no layer store — nothing to save (did the editor finish booting?)'));
    }
    //The active layer is recorded HERE rather than on every select(): the manifest is a
    //whole-file write, and clicking through a layer stack would otherwise POST it once
    //per click. Save is the moment the session is meant to be captured.
    if(B.setProjectSession && B.layers.getActiveLayer){
      var active = B.layers.getActiveLayer();
      B._manifest.session.activeLayerId = active ? active.id : undefined;
    }
    //Where the camera is, so the next open starts there (applyStartCamera validates it).
    var cam = B.captureCamera && B.captureCamera();
    if(cam) B._manifest.session.camera = cam;
    return postTile(LAYERS_PATH, jsonToBase64(B.layers.serialize()))
      //Immediately after layers.json: a bed layer carries only a playlistId, so a save that
      //wrote the stack and then died would leave every ambience layer pointing at nothing.
      .then(function(){ return B.saveAmbience ? B.saveAmbience() : 0; })
      //Masks right after the stack too: layers carry only a maskRef id.
      .then(function(){ return B.saveMasks ? B.saveMasks() : 0; })
      .then(function(){ return B.saveTextures ? B.saveTextures() : 0; })
      .then(function(){ return B.saveObjects ? B.saveObjects() : 0; })
      .then(function(){ return B.saveSounds ? B.saveSounds() : 0; })
      .then(function(){ return B.saveCookies ? B.saveCookies() : 0; })
      .then(function(){ return B.saveBrushTips ? B.saveBrushTips() : 0; })
      .then(function(){ return window.ALandEditor.saveGridAssets ? window.ALandEditor.saveGridAssets() : 0; })
      //Imported textures: bytes into <project>/materials/, paths into map.json. Without
      //this an imported material reloads as a name with no pixels.
      .then(function(){ return B.saveMaterials ? B.saveMaterials(director) : 0; })
      //The .aland goes LAST: it is the marker that a complete project is on disk, so a
      //save that dies partway through leaves no manifest claiming the sidecars are good.
      //(For a legacy project this is also the write that creates it for the first time.)
      .then(function(){ return B.saveManifest ? B.saveManifest() : 0; })
      .then(function(){ return 1; });
  };

  //--- grid-asset persistence -------------------------------------------------
  //Ops that reference a frozen Float32 grid (erosion/smooth bakes via payload.bakeId,
  //selection-transform deltas via payload.deltaId, clipboard coverage sources via
  //payload.srcId) are only replayable while the asset bytes exist. Save writes each
  //REFERENCED asset to assets/<id>.bin (raw little-endian Float32) plus one assets.json
  //manifest carrying the grid metadata; load pulls them back before the op replay.
  //Unreferenced assets are simply not listed (natural GC on disk); already-written
  //bytes are skipped per session.
  var ASSETS_DIR = P('assets');
  var ASSETS_MANIFEST = P('assets.json');
  var ASSETS_DIR_URL = U('assets');
  var ASSETS_MANIFEST_URL = U('assets.json');

  //Every asset id referenced by any op in the layer stack — INCLUDING the redo stacks.
  //
  //The redo half is not an optimization. An op sitting on a redo stack still references
  //its frozen grid by id, but it is no longer in any op log; walking only the logs meant
  //that undoing an erosion bake and then saving wrote a manifest that omitted the .bin
  //that op depends on. The asset was GC'd on disk while the op that needed it was still
  //live, so the redo replayed as a NO-OP — you pressed Ctrl+Shift+Z and nothing happened,
  //with nothing in the console to say why. Now that redo stacks persist across reloads
  //(layer-store.serialize), that window would have widened from one session to forever.
  function _collectAssetIds(ops, ids){
    if(!ops) return;
    for(var j = 0; j < ops.length; j++){
      var p = (ops[j] && ops[j].payload) || {};
      if(p.bakeId) ids[p.bakeId] = 1;
      if(p.deltaId) ids[p.deltaId] = 1;
      if(p.srcId) ids[p.srcId] = 1;
      if(p.weightId) ids[p.weightId] = 1;   //World grid ops: the painted-weight companion of srcId
      if(p.fill && p.fill.maskId) ids[p.fill.maskId] = 1;   //Paint Bucket: frozen region/range mask
    }
  }

  function _referencedAssetIds(B){
    var ids = {}, stack = B.layers && B.layers._stack;
    if(!stack || !stack.layers) return ids;
    for(var i = 0; i < stack.layers.length; i++){
      var log = stack.layers[i].opLog;
      if(log && log.ops) _collectAssetIds(log.ops, ids);
    }
    var redo = (B.layers && B.layers._redo) || {};
    for(var id in redo){
      if(redo.hasOwnProperty(id)) _collectAssetIds(redo[id], ids);
    }
    //Saved masks reference grids too (generator snapshots via srcId, World pushes via
    //srcId/weightId, bucket region masks) — logs AND redo stacks, for the reason above.
    //Miss this and a save GCs the bytes: every snapshot step silently replays as nothing.
    if(B.masks && B.masks.assetOps){
      var mops = B.masks.assetOps();
      for(var mi = 0; mi < mops.length; mi++) _collectAssetIds(mops[mi], ids);
    }
    return ids;
  }

  window.ALandEditor.saveGridAssets = function(){
    var B = window.ALandEditor;
    var store = B._bakeAssets || {};
    var index = B._gridIndex || {};
    var refs = _referencedAssetIds(B), manifest = [], chain = Promise.resolve(), n = 0;
    for(var id in refs){
      if(!refs.hasOwnProperty(id)) continue;
      var a = store[id];
      //⚠ LAZY GRIDS (see loadGridAssets): a superseded grid nobody has needed this session is
      //on disk but NOT in memory. It is still referenced, so it MUST stay in the manifest —
      //dropping it here would let the prune below delete the bytes an undo will ask for.
      if((!a || !a.delta) && index[id]){ manifest.push(index[id]); continue; }
      if(!a || !a.delta) continue;   //unresolvable (e.g. pre-persistence project) → op stays a no-op
      manifest.push({ id: id, file: id + '.bin', w: a.w, h: a.h,
                      worldX: a.worldX, worldZ: a.worldZ,
                      originX: a.originX, originZ: a.originZ, spanX: a.spanX, spanZ: a.spanZ, sharp: a.sharp || undefined });
      if(a._persisted) continue;     //bytes already on disk this session (or loaded from disk)
      (function(asset, assetId){
        chain = chain.then(function(){
          return blobToBase64(new Blob([asset.delta.buffer]))
            .then(function(b64){ return postTile(ASSETS_DIR + '/' + assetId + '.bin', b64); })
            .then(function(){ asset._persisted = true; n++; });
        });
      })(a, id);
    }
    return chain
      .then(function(){ return postTile(ASSETS_MANIFEST, jsonToBase64({ version: '1', assets: manifest })); })
      //Only AFTER the manifest is on disk: delete the .bin files nothing references any more.
      //They used to stay for ever (sunken-shores: 54 files, 257 MB). The server also keeps any
      //id named in a layers*.json backup or masks.json beside the project, so a hand-made
      //backup of the stack can still be restored. Best-effort: a failed prune never fails a save.
      .then(function(){ return _pruneGridFiles(manifest); })
      .then(function(){ return n; });
  };
  function _pruneGridFiles(manifest){
    var keep = [];
    for(var i = 0; i < manifest.length; i++) keep.push(manifest[i].file);
    return fetch('/editor-api/prune-grid-assets', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({ path: ASSETS_DIR, root: window.ALandEditor.projectWriteRoot, keep: keep })
    }).then(function(r){ return r.ok ? r.json() : null; })
      .then(function(res){
        if(res && res.removed && res.removed.length){
          console.info('[a-faraway-land] save: removed ' + res.removed.length + ' unreferenced grid file(s), ' +
                       (res.bytes / 1048576).toFixed(1) + ' MB');
        }
      })['catch'](function(err){ console.warn('[a-faraway-land] grid file cleanup skipped:', err); });
  }

  //--- lazy grid loading ------------------------------------------------------
  //Route carves, object shaping and noise Flatten re-file a NEW grid on every change, and only
  //the newest per key folds (L.effectiveOps). The older ones exist ONLY for undo — and every
  //one of them used to be fetched and held in memory at boot (sunken-shores: 2,710 old shaping
  //grids, 533 MB, for 4 live ones). Now boot fetches everything EXCEPT superseded grids more
  //than one step back in their chain; ensureLiveGrids() tops the store up after any undo /
  //redo / history delete, so the next step back is always already in memory.
  //
  //Grids are kept in B._gridIndex (manifest entries by id) whether loaded or not: save needs
  //them to write a complete manifest.
  function _supKey(op){
    var p = op && op.payload;
    if(!p) return null;
    if(op.kind === 'bake' && p.routeId) return 'r:' + p.routeId;
    if(op.kind === 'bake' && p.shapeLayerId) return 's:' + p.shapeLayerId;
    if((op.kind === 'noise' || op.kind === 'bake') && p.noiseUid) return 'n:' + p.noiseUid;
    return null;
  }
  //Ids safe to leave on disk: grids referenced ONLY by superseded ops at least TWO back in
  //their chain. `logs` = arrays of ops (live logs or serialized ones); `redo` = arrays too.
  //Everything else — live grids, the one-undo-back grid, redo stacks, masks, transforms,
  //baked ops — is wanted, exactly as before.
  function _deferrableGridIds(logs, redo){
    var cand = {}, wanted = {}, i, j, k;
    for(i = 0; i < logs.length; i++){
      var ops = logs[i] || [], seen = {};
      for(j = ops.length - 1; j >= 0; j--){
        var op = ops[j], key = _supKey(op), ids = {};
        _collectAssetIds([op], ids);
        var deep = false;
        if(key && !op.baked){ seen[key] = (seen[key] || 0) + 1; deep = seen[key] > 2; }
        for(k in ids) if(ids.hasOwnProperty(k)){ if(deep) cand[k] = 1; else wanted[k] = 1; }
      }
    }
    for(i = 0; i < redo.length; i++) _collectAssetIds(redo[i], wanted);
    var out = {};
    for(k in cand) if(cand.hasOwnProperty(k) && !wanted[k]) out[k] = 1;
    return out;
  }
  function _fetchGrid(B, entry){
    return fetch(ASSETS_DIR_URL + '/' + entry.file)
      .then(function(r){ return r.ok ? r.arrayBuffer() : null; })
      .then(function(buf){
        if(!buf) return false;
        var a = { delta: new Float32Array(buf), w: entry.w, h: entry.h,
                  worldX: entry.worldX, worldZ: entry.worldZ, _persisted: true };
        if(entry.originX != null) a.originX = entry.originX;
        if(entry.originZ != null) a.originZ = entry.originZ;
        if(entry.spanX != null) a.spanX = entry.spanX;
        if(entry.spanZ != null) a.spanZ = entry.spanZ;
        if(entry.sharp) a.sharp = true;   //read bilinearly at LOD 0 (LayerReplay._gridRadius)
        B._bakeAssets[entry.id] = a;
        return true;
      })['catch'](function(){ return false; /* skip a bad asset */ });
  }
  //Fetch many with a small pool (they were strictly one-after-another), then retry whatever
  //failed ONE AT A TIME — boot fetches race ~5 GB of model downloads, and a grid that silently
  //fails to load is ground missing from the fold. Anything still missing is reported, because
  //that used to be invisible. Resolves to the ids loaded.
  function _fetchGrids(B, entries){
    var next = 0, got = [], failed = [];
    function worker(){
      if(next >= entries.length) return Promise.resolve();
      var e = entries[next++];
      return _fetchGrid(B, e).then(function(ok){ (ok ? got : failed).push(ok ? e.id : e); return worker(); });
    }
    var pool = [];
    for(var i = 0; i < Math.min(4, entries.length); i++) pool.push(worker());
    return Promise.all(pool).then(function(){
      var chain = Promise.resolve(), still = [];
      failed.forEach(function(e){
        chain = chain.then(function(){ return _fetchGrid(B, e); })
                     .then(function(ok){ if(ok) got.push(e.id); else still.push(e.id); });
      });
      return chain.then(function(){
        if(still.length) console.error('[a-faraway-land] ' + still.length + ' grid asset(s) could NOT be loaded — ' +
          'the terrain is missing their edits: ' + still.slice(0, 8).join(', ') + (still.length > 8 ? ', …' : ''));
        return got;
      });
    });
  }

  var _gridFlight = {};
  //Top up the store from the LIVE stack: anything now wanted (an undo just made an older grid
  //live, or one step from live) that is on disk but not in memory. A grid that turns out to be
  //LIVE already got folded without it, and the compositor caches a layer by its op list alone —
  //so that layer's cache is dropped and the terrain re-folded.
  window.ALandEditor.ensureLiveGrids = function(){
    var B = window.ALandEditor, index = B._gridIndex, stack = B.layers && B.layers._stack;
    if(!index || !stack || !stack.layers) return Promise.resolve(0);
    var logs = [], redo = [], i;
    for(i = 0; i < stack.layers.length; i++) logs.push((stack.layers[i].opLog && stack.layers[i].opLog.ops) || []);
    var rs = B.layers._redo || {};
    for(var rid in rs) if(rs.hasOwnProperty(rid)) redo.push(rs[rid]);
    var defer = _deferrableGridIds(logs, redo), refs = _referencedAssetIds(B), want = [];
    for(var id in refs){
      if(!refs.hasOwnProperty(id) || defer[id] || !index[id] || _gridFlight[id]) continue;
      var a = B._bakeAssets[id];
      if(a && a.delta) continue;
      _gridFlight[id] = 1; want.push(index[id]);
    }
    if(!want.length) return Promise.resolve(0);
    return _fetchGrids(B, want).then(function(got){
      for(var w = 0; w < want.length; w++) delete _gridFlight[want[w].id];
      if(!got.length) return 0;
      var arrived = {}, L = ALand.runtime.layers, d = B.director, dirty = false;
      for(w = 0; w < got.length; w++) arrived[got[w]] = 1;
      for(i = 0; i < stack.layers.length; i++){
        var l = stack.layers[i], eff = L.effectiveOps ? L.effectiveOps((l.opLog && l.opLog.ops) || []) : [];
        var ids = {};
        _collectAssetIds(eff, ids);
        var hit = false;
        for(var k in ids) if(ids.hasOwnProperty(k) && arrived[k]){ hit = true; break; }
        if(!hit) continue;
        if(d && d._layerCache) delete d._layerCache[l.id];
        if(d && d._layerCkpt) delete d._layerCkpt[l.id];
        dirty = true;
      }
      //⚠ The FOLD re-authors these layers — NOT LBP._recomposeStaleBakeTiles. That sweep is the
      //boot-time additive stand-in (base + journal + Σ grids): it cannot model Replace blends,
      //masks or opacity, and is only safe at boot because a full fold follows and overwrites
      //every tile it owns. Run mid-session it rewrote EVERY resident tile additively and the
      //next fold only repaired the tiles in its own footprint: whole tiles jutting tens of
      //metres up, absolute-Y objects (the lanterns) "sunk" — measured by Dante, 2026-12-02.
      if(dirty && B._afterDeltaCommit) B._afterDeltaCommit();
      return got.length;
    });
  };

  //Reload persisted grid assets into B._bakeAssets so op replay can resolve them.
  //Best-effort: missing manifest/file → those ops replay as no-ops (same as before
  //persistence existed). Returns Promise<count>.
  //`layersDoc` (optional): the parsed layers.json about to be loaded. With it, superseded grids
  //more than one undo back are indexed but not fetched (see lazy grid loading above); without
  //it everything loads, as it always did.
  window.ALandEditor.loadGridAssets = function(layersDoc){
    var B = window.ALandEditor;
    B._bakeAssets = B._bakeAssets || {};
    B._gridIndex = {};
    return loadManifestJson(ASSETS_MANIFEST_URL, 'assets.json')
      .then(function(doc){
        if(!doc || !doc.assets || !doc.assets.length) return 0;
        var defer = {};
        //Lazy by default. `?grids=all` loads every grid, as before lazy loading — the escape hatch.
        //(The first cut left tiles jutting and absolute-Y objects sunk: ensureLiveGrids ran the
        //additive boot sweep mid-session. Fixed and confirmed in Dante's browser, 2026-12-02 —
        //lanterns seated, edits + rapid Ctrl+Z + fly out/in all clean.)
        var lazy = true;
        try { lazy = !/[?&]grids=all\b/.test(window.location.search); } catch(e){}
        if(layersDoc && layersDoc.layers && lazy){
          var logs = [], redo = [];
          for(var i = 0; i < layersDoc.layers.length; i++){
            var ol = layersDoc.layers[i] && layersDoc.layers[i].opLog;
            logs.push((ol && ol.ops) || (Array.isArray(ol) ? ol : []));
          }
          var rs = layersDoc.redo || {};
          for(var rid in rs) if(rs.hasOwnProperty(rid) && Array.isArray(rs[rid])) redo.push(rs[rid]);
          defer = _deferrableGridIds(logs, redo);
        }
        var want = [], skipped = 0;
        doc.assets.forEach(function(entry){
          B._gridIndex[entry.id] = entry;
          if(B._bakeAssets[entry.id]) return;   //already in memory this session
          if(defer[entry.id]){ skipped++; return; }
          want.push(entry);
        });
        if(skipped) console.info('[a-faraway-land] grid assets: ' + want.length + ' loaded, ' + skipped +
                                 ' older undo-only grids left on disk until an undo needs them');
        return _fetchGrids(B, want).then(function(got){ return got.length; });
      })['catch'](function(){ return 0; });
  };

  //--- object asset persistence ----------------------------------------------
  //Placed-object instances ride the layer op log (in layers.json) by assetId; for those ids
  //to resolve on reload, the source models must live on disk too. Save copies each file-backed
  //import into <project>/objects/<id>.<ext> (once per session) and writes an
  //objects.json manifest the editor reloads on boot. Split children (no source File) aren't
  //persisted in this pass — they don't survive reload.
  var OBJECTS_DIR = P('objects');
  var OBJECTS_MANIFEST = P('objects.json');
  var OBJECTS_DIR_URL = U('objects');
  var OBJECTS_MANIFEST_URL = U('objects.json');

  window.ALandEditor.saveObjects = function(){
    var B = window.ALandEditor;
    if(!B.objects || !B.objects.getAssets) return Promise.resolve(0);
    var assets = B.objects.getAssets(), manifest = [], chain = Promise.resolve(), skipped = [],
        exportFailed = [];
    assets.forEach(function(a){
      //Already has a final on-disk name (reloaded this session, or persisted by an earlier
      //saveObjects call) — every persisted object asset is a GLB regardless of its original
      //import source (see the export branch below), so there's no format-guessing left to
      //redo; just re-describe it in the manifest and skip re-writing bytes.
      //
      //A NAME IS NOT BYTES. _persistFile is stamped synchronously when a write is QUEUED, so
      //this only trusts it once the write has landed (_persisted — also set on reload) or is
      //still in flight from an earlier save (_persistPending). It used to trust the name alone:
      //one failed write and every later save listed the asset in objects.json with no file
      //behind it — four boats in the manifest, no objects/ folder, every one a 404 in the build.
      if(a._persistFile && (a._persisted || a._persistPending)){
        manifest.push({ id: a.id, name: a.name, file: a._persistFile, config: a.config || {},
                        folder: a.folder || null, size: a.size || null, format: a.format || null,
                        split: a._split ? { parentId: a.parentId || null, mode: a._split.mode,
                                            rows: a._split.rows, cols: a._split.cols,
                                            index: a._split.index } : undefined });
        return;
      }

      var isGltfFamily = a.file && /\.(glb|gltf)$/i.test(a.file.name);

      //No glTF-family source bytes to copy verbatim — either a SPLIT CHILD (no file of its
      //own; its geometry was carved out of its parent) or a fresh FBX/OBJ import (a.file
      //exists but isn't glTF). Either way, EXPORT the live scene — already normalized to
      //MeshStandardMaterial by ObjectMaterial.normalizeScene on import — to a GLB via the
      //same _sceneToGLB trick, and treat it as a first-class asset from then on. For a split
      //child the split recipe rides along as provenance only; it is deliberately NOT what
      //restores the child, because the parent is routinely deleted right after a split.
      if(!isGltfFamily && a.scene){
        var childFile = a.id + '.glb';
        manifest.push({ id: a.id, name: a.name, file: childFile, config: a.config || {},
                        folder: a.folder || null, size: a.size || null, format: a.format || 'GLB',
                        split: a._split ? { parentId: a.parentId || null, mode: a._split.mode,
                                            rows: a._split.rows, cols: a._split.cols,
                                            index: a._split.index } : undefined });
        a._persistFile = childFile;   //set synchronously so a rapid second save() doesn't re-export
        a._persistPending = true;
        (function(asset, name){
          chain = chain.then(function(){
            return _sceneToGLB(asset.scene, asset._clips).then(function(buf){
              if(!buf){ exportFailed.push(asset.name || asset.id); _unclaim(asset); return; }
              return postBlob(OBJECTS_DIR + '/' + name, new Blob([buf]))
                .then(function(){ asset._persisted = true; asset._persistPending = false; });
            })['catch'](function(err){ _unclaim(asset); throw err; });
          });
        })(a, childFile);
        return;
      }
      if(!isGltfFamily){ skipped.push(a.name || a.id); return; }   //nothing to write and no geometry

      //glTF-family fresh import: copy the original bytes verbatim, no re-export needed.
      var fileName = a.id + (/\.gltf$/i.test(a.file.name) ? '.gltf' : '.glb');
      manifest.push({ id: a.id, name: a.name, file: fileName, config: a.config || {},
                      folder: a.folder || null, size: a.size || null, format: a.format || null });
      a._persistFile = fileName;
      a._persistPending = true;
      chain = chain.then(function(){
        return postBlob(OBJECTS_DIR + '/' + fileName, a.file)
          .then(function(){ a._persisted = true; a._persistPending = false; })
          ['catch'](function(err){ _unclaim(a); throw err; });
      });
    });
    //ATTACHED LOD LEVELS. Each level is a live scene with no source file of its own (the same
    //situation as a split child), so each is exported to its own GLB beside the base mesh. The
    //filename is written back onto config.customLods[i] SYNCHRONOUSLY, because `config` went
    //into the manifest by reference above and the manifest is only serialized at the end of the
    //chain — so the names are there by the time it is written, without a second pass.
    assets.forEach(function(a){
      var lods = a._lodScenes || [];
      var entries = (a.config && a.config.customLods) || [];
      if(!lods.length) return;
      for(var i = 0; i < lods.length; i++){
        if(!lods[i] || !entries[i]) continue;
        var name = a.id + '-lod' + (i + 1) + '.glb';
        var already = entries[i].file === name && entries[i]._persisted;
        entries[i].file = name;
        if(already) continue;
        (function(scene, entry, fileName, label){
          chain = chain.then(function(){
            //A KTX2 level (ObjectLibrary sets _alandSourceBytes for those) is written as the
            //bytes it was imported from: GLTFExporter cannot read a compressed texture back.
            var src = scene._alandSourceBytes;
            var out = src ? Promise.resolve(src) : _sceneToGLB(scene).then(function(b){ return b && new Blob([b]); });
            return out.then(function(blob){
              if(!blob){ exportFailed.push(label); return; }
              return postBlob(OBJECTS_DIR + '/' + fileName, blob)
                .then(function(){ entry._persisted = true; });
            });
          });
        })(lods[i], entries[i], name, (a.name || a.id) + ' ' + (entries[i].name || ('LOD' + (i + 1))));
      }
    });

    //UPLOADED COLLISION MESHES. Same situation as a LOD level: a live scene with no source file
    //of its own, exported to objects/<id>.collider.glb. The name goes onto config.colliderFile
    //synchronously for the same by-reference reason. `_colliderPersisted` (not in the config,
    //so not in the JSON) is cleared by loadColliderMesh whenever the user swaps the hull.
    assets.forEach(function(a){
      var c = a.config;
      if(!a._colliderScene || !c || c.collider !== 'mesh') return;
      var name = a.id + '.collider.glb';
      var already = c.colliderFile === name && a._colliderPersisted;
      c.colliderFile = name;
      if(already) return;
      (function(asset, fileName){
        chain = chain.then(function(){
          return _sceneToGLB(asset._colliderScene).then(function(buf){
            if(!buf){ exportFailed.push((asset.name || asset.id) + ' collider'); return; }
            return postBlob(OBJECTS_DIR + '/' + fileName, new Blob([buf]))
              .then(function(){ asset._colliderPersisted = true; });
          });
        });
      })(a, name);
    });

    //HAND-ASSIGNED MATERIAL TEXTURES, as loose files beside the meshes.
    //
    //Deliberately NOT re-baked into the asset's GLB, for two independent reasons. First, the
    //`a._persistFile` early-return above means an asset's bytes are written exactly once — there
    //is no dirty flag for object assets — so a texture assigned after the first save would never
    //reach disk at all. Second, GLTFExporter re-encodes every texture through a canvas, a
    //premultiplied-alpha round trip, and the alpha is precisely what a foliage cutout is made of.
    //
    //Shape mirrors saveCookies: the config already carries the filenames (it went into the
    //manifest by reference), so this only has to drain the library's pending-File pool.
    //
    //RAW BYTES, AND ONE FAILURE DOES NOT SINK THE REST. These used to go through postTile's
    //base64-in-JSON, which is exactly what overflows Firefox's string limit on a big file — and
    //a 4K PNG albedo/normal/ORM set is a big file. The rejection then broke the whole serial
    //chain: the texture never reached disk, every write queued after it was skipped, and the
    //editor kept showing it from memory while a compiled world asked for a file that was not
    //there (the white barrel). postBlob streams it like a model, and a failure is caught here,
    //named, and retried by the next save (rec.persisted stays false).
    var texPool = (B.objects._get && B.objects._get()._objTextures) || {};
    var texFailed = [];
    Object.keys(texPool).forEach(function(name){
      var rec = texPool[name];
      if(!rec || !rec.file || rec.persisted) return;
      chain = chain.then(function(){
        return postBlob(OBJECTS_DIR + '/textures/' + name, rec.file)
          .then(function(){ rec.persisted = true; }, function(err){
            texFailed.push(name);
            console.warn('[a-faraway-land editor] could not save object texture ' + name +
                         ' — it shows in this tab but is not on disk, so a reload or a build will lose it:', err);
          });
      });
    });

    //Reusable asset GROUPS persist alongside the assets (lightweight — just id/name/assetIds),
    //and so do the Paths chunk's mesh KITS (id/name/pieces/gapM — piece assetIds resolve
    //against the same reloaded assets).
    var groups = (B.objectGroups && B.objectGroups.getGroups) ? B.objectGroups.getGroups() : [];
    var kits = (B.pathKits && B.pathKits.getKits) ? B.pathKits.getKits() : [];
    //Saved linked objects (stamps: parts by assetId + offsets — see B.linkedSets).
    var linkedSets = (B.linkedSets && B.linkedSets.getSets) ? B.linkedSets.getSets() : [];
    //FOLDERS too. Each asset's `folder` id was already being written, but the folder LIST was
    //not — so a reopened project had every foldered asset pointing at a folder that no longer
    //existed, and they all read as unfiled.
    var folders = (B.objectFolders && B.objectFolders.getFolders) ? B.objectFolders.getFolders() : [];
    _warnSkipped('objects', skipped, assets.length);
    return chain
      .then(function(){
        if(exportFailed.length){
          console.error('[a-faraway-land editor] ' + exportFailed.length + ' mesh(es) could not be ' +
            'exported to GLB and will be MISSING when you reopen: ' + exportFailed.join(', '));
        }
      })
      .then(function(){ return postTile(OBJECTS_MANIFEST, jsonToBase64({ version: '1', assets: manifest, groups: groups, folders: folders, pathKits: kits, linkedSets: linkedSets })); })
      .then(function(){ return manifest.length; });
  };

  //Re-attach an asset's saved LOD levels. Each was exported as its own GLB, so this is just a
  //fetch + parse per level back into `_lodScenes` — the array ObjectInstancer renders from and
  //saveObjects exports again. Without it a reopened project shows the levels in the inspector
  //(they're in the manifest's config) while rendering only the base mesh, which is exactly the
  //kind of half-true state this whole pass exists to remove.
  function _loadLodLevels(lib, entry){
    var entries = (entry.config && entry.config.customLods) || [];
    if(!entries.length || !lib.attachLodScene) return Promise.resolve();
    var chain = Promise.resolve();
    entries.forEach(function(e, i){
      if(!e || !e.file) return;
      chain = chain.then(function(){
        return fetch(OBJECTS_DIR_URL + '/' + e.file)
          .then(function(r){ return r.ok ? r.arrayBuffer() : null; })
          .then(function(buf){
            if(!buf) return;
            return new Promise(function(resolve){ lib.attachLodScene(entry.id, i, buf, e.file, resolve); });
          })['catch'](function(){ /* a missing level just falls back to the base mesh */ });
      });
    });
    return chain;
  }

  //Re-attach an asset's saved collision mesh (objects/<id>.collider.glb). A missing file leaves
  //collider:'mesh' with no hull, which every consumer already treats as Auto.
  function _loadColliderMesh(lib, entry){
    var file = entry.config && entry.config.colliderFile;
    if(!file || !lib.attachColliderScene) return Promise.resolve();
    return fetch(OBJECTS_DIR_URL + '/' + file)
      .then(function(r){ return r.ok ? r.arrayBuffer() : null; })
      .then(function(buf){
        if(!buf) return;
        return new Promise(function(resolve){ lib.attachColliderScene(entry.id, buf, file, resolve); });
      })['catch'](function(){});
  }

  //Re-apply an asset's hand-assigned material textures. The GLB that was just parsed may or may
  //not carry a copy of them baked in (it depends on whether they were assigned before or after
  //the asset's first save) — either way the loose files are the authority, so they go on top and
  //the rendered result is the same. Cleared channels need no file and still have to be applied,
  //which is why this runs whenever materialTextures exists at all.
  function _loadMaterialTextures(lib, entry){
    var cfg = entry.config || {};
    var OL = ALand.runtime.ObjectLibrary;
    if(!OL.hasMaterialConfig(cfg) || !lib.applyMaterialTextures) return Promise.resolve();
    //ONLY the map channels are filenames (see ObjectLibrary.materialTextureNames) — the same
    //collector Compile Land ships from and a compiled world fetches with.
    var urls = {};
    OL.materialTextureNames(cfg).forEach(function(name){ urls[name] = OBJECTS_DIR_URL + '/textures/' + name; });
    return new Promise(function(resolve){ lib.applyMaterialTextures(entry.id, urls, resolve); });
  }

  //Reload persisted object assets into the live ObjectLibrary (keeping their ids) so placed
  //instances render after a reopen. Returns Promise<count>. Best-effort: a missing manifest or
  //file just leaves those instances unresolved (they re-appear once the asset is re-imported).
  window.ALandEditor.loadObjects = function(){
    var B = window.ALandEditor;
    var lib = (B.objects && B.objects._get) ? B.objects._get() : null;
    if(!lib || !lib.importBuffer) return Promise.resolve(0);
    return loadManifestJson(OBJECTS_MANIFEST_URL, 'objects.json')
      .then(function(doc){
        if(!doc) return 0;
        //Restore reusable asset groups (their member ids resolve against the assets we reload below).
        if(doc.groups && B.objectGroups){
          B.objectGroups.list = doc.groups.map(function(g){ return { id: g.id, name: g.name, assetIds: (g.assetIds || []).slice() }; });
          var mx = 0; B.objectGroups.list.forEach(function(g){ var m = /(\d+)$/.exec(g.id || ''); if(m) mx = Math.max(mx, +m[1]); });
          B.objectGroups._seq = mx + 1;
          B.objectGroups._emit();
        }
        //Restore object folders (mirrors groups: ids kept so each asset's saved `folder` keeps
        //resolving). Must land BEFORE the assets below, so the first _emit they trigger already
        //sees the folder list and the pickers render filed rather than unfiled.
        if(doc.folders && B.objectFolders){
          B.objectFolders.list = doc.folders.map(function(f){ return { id: f.id, name: f.name, collision: f.collision || 'auto' }; });
          var fx = 0; B.objectFolders.list.forEach(function(f){ var m = /(\d+)$/.exec(f.id || ''); if(m) fx = Math.max(fx, +m[1]); });
          B.objectFolders._seq = fx + 1;
          B.objectFolders._emit();
        }
        //Restore path kits (mirrors groups: ids kept so route defs' kitId keeps resolving).
        if(doc.pathKits && B.pathKits){
          B.pathKits.list = doc.pathKits.map(function(k){
            return { id: k.id, name: k.name, pieces: (k.pieces || []).slice(), gapM: k.gapM || 0 };
          });
          var kx = 0; B.pathKits.list.forEach(function(k){ var m = /(\d+)$/.exec(k.id || ''); if(m) kx = Math.max(kx, +m[1]); });
          B.pathKits._seq = kx + 1;
          B.pathKits._emit();
        }
        //Restore saved linked objects (part assetIds resolve against the assets reloaded below).
        if(doc.linkedSets && B.linkedSets){
          B.linkedSets.list = doc.linkedSets.map(function(s){
            var e = { id: s.id, name: s.name, parts: (s.parts || []).map(function(p){ return Object.assign({}, p); }),
                      lights: (s.lights || []).map(function(l){ return JSON.parse(JSON.stringify(l)); }) };
            if(s.srcLinkId != null) e.srcLinkId = s.srcLinkId;
            return e;
          });
          var lx = 0; B.linkedSets.list.forEach(function(s){ var m = /(\d+)$/.exec(s.id || ''); if(m) lx = Math.max(lx, +m[1]); });
          B.linkedSets._seq = lx + 1;
          B.linkedSets._emit();
        }
        if(!doc.assets || !doc.assets.length) return 0;
        var existing = {}; lib.getAssets().forEach(function(a){ existing[a.id] = 1; });
        var chain = Promise.resolve(), n = 0;
        //Pass 1: the file-backed assets. Split children are derived from these, so every
        //parent must be in the library before pass 2 runs.
        var splits = [];
        doc.assets.forEach(function(entry){
          //A split part written by a CURRENT save has its own GLB, so it loads like any
          //other asset and needs no parent. Only a part saved as a bare recipe (older
          //projects, before split children were exported) falls back to re-deriving.
          if(entry.split && !entry.file){ if(!existing[entry.id]) splits.push(entry); return; }
          if(existing[entry.id]) return;   //already imported this session
          chain = chain.then(function(){
            return fetch(OBJECTS_DIR_URL + '/' + entry.file)
              .then(function(r){ return r.ok ? r.arrayBuffer() : null; })
              .then(function(buf){
                if(!buf) return;
                return new Promise(function(resolve){ lib.importBuffer(buf, entry, function(ok){ if(ok) n++; resolve(); }); });
              })
              .then(function(){ return _loadLodLevels(lib, entry); })
              .then(function(){ return _loadColliderMesh(lib, entry); })
              .then(function(){ return _loadMaterialTextures(lib, entry); })['catch'](function(){ /* skip a bad asset */ });
          });
        });

        //Pass 2 (legacy only): re-run each distinct split ONCE and adopt the saved identities.
        //Reached only for projects saved before split parts were exported as real GLBs, and
        //only works if the parent still exists — which is exactly why exporting replaced it.
        //
        //splitAsset mints fresh ids, but placed instances reference the ORIGINAL child ids
        //in their op payloads — so the re-derived children must take the saved ids back or
        //every placed split part silently fails to resolve. Grouping is deterministic for a
        //given parent + spec, so `index` addresses the same piece it did when saved.
        chain = chain.then(function(){
          if(!splits.length || !lib.splitAsset) return;
          var byRecipe = {};
          splits.forEach(function(e){
            var k = e.split.parentId + '|' + e.split.mode + '|' + e.split.rows + '|' + e.split.cols;
            (byRecipe[k] = byRecipe[k] || []).push(e);
          });
          Object.keys(byRecipe).forEach(function(k){
            var entries = byRecipe[k], spec = entries[0].split;
            var all = lib.getAssets();
            var parent = null;
            for(var i = 0; i < all.length; i++){ if(all[i].id === spec.parentId){ parent = all[i]; break; } }
            if(!parent){
              console.warn('[a-faraway-land editor] cannot restore ' + entries.length + ' split part(s): parent ' +
                           spec.parentId + ' is missing from the library');
              return;
            }
            var before = lib.assets.length;
            var made = lib.splitAsset(spec.parentId, { mode: spec.mode, rows: spec.rows, cols: spec.cols });
            var produced = lib.assets.slice(before);
            if(!made || !produced.length){
              console.warn('[a-faraway-land editor] re-splitting "' + parent.name + '" produced nothing; ' +
                           entries.length + ' split part(s) not restored');
              return;
            }
            entries.forEach(function(e){
              var child = produced[e.split.index];
              if(!child){
                console.warn('[a-faraway-land editor] split part "' + e.name + '" (piece ' + e.split.index +
                             ' of ' + parent.name + ') no longer exists — the parent produced ' +
                             produced.length + ' piece(s) this time; not restored');
                return;
              }
              //Adopt the saved identity so instances, groups and path kits resolve.
              child.id = e.id;
              if(e.name) child.name = e.name;
              if(e.folder !== undefined) child.folder = e.folder;
              if(e.config) child.config = e.config;
              child._split = { mode: spec.mode, rows: spec.rows, cols: spec.cols, index: e.split.index };
              n++;
            });
            //Drop any piece this project did not have saved (e.g. the user deleted it), so a
            //reopen does not quietly repopulate the library with parts you removed.
            var keep = {};
            entries.forEach(function(e){ keep[e.split.index] = 1; });
            for(var j = produced.length - 1; j >= 0; j--){
              if(keep[j]) continue;
              var idx = lib.assets.indexOf(produced[j]);
              if(idx >= 0) lib.assets.splice(idx, 1);
            }
            //Keep the id sequence ahead of every restored id, or the next import collides.
            lib.assets.forEach(function(a){
              var m = /(\d+)$/.exec(a.id || ''); if(m && +m[1] > lib._seq) lib._seq = +m[1];
            });
            if(lib._changed) lib._changed();
          });
        });

        return chain.then(function(){ return n; });
      })['catch'](function(){ return 0; });
  };

  //--- sound clip persistence + soundscape.json export -----------------------
  //Emitters ride the layer op log (layers.json) by clip id; the clips must live on disk to
  //resolve on reload (mirrors object assets). soundscape.json is echo-engine's FROZEN manifest,
  //written from the placed emitters + painted-material acoustics (SoundscapeExport.build).
  var SOUNDS_DIR = P('sounds');
  var SOUNDS_MANIFEST = P('sounds.json');
  var SOUNDS_DIR_URL = U('sounds');
  var SOUNDS_MANIFEST_URL = U('sounds.json');
  var SOUNDSCAPE_PATH = P('soundscape.json');
  //Baked acoustic probe field (echo-engine probe contract): raw little-endian Float32,
  //8 floats per probe in PROBE_FIELDS order; the manifest's probeField key carries the
  //grid header (bounds/dims/stride/fields) + this file's name (manifest-relative).
  var PROBES_FILE = 'soundscape-probes.bin';
  var PROBES_PATH = P(PROBES_FILE);
  //Painted ambient-bed regions: grayscale PNG tiles, 256 m per tile at 1 texel/m, under
  //soundscape-masks/<maskId>/<tx>_<tz>.png. The manifest's `masks` key carries the header
  //(tile size, resolution, bounds, and per-bed empty/full/partial tile index).
  //
  //Only PARTIAL tiles are ever written: a bed's interior is a `full` flag and its exterior is
  //absence, so what ships is the region's BOUNDARY. That's what lets the resolution be metric
  //(1 m) instead of a fraction of the world — a 1 km² bed on an 8192 m world is ~38 kB total,
  //smaller than the single 32 m/texel whole-world plane this replaced.
  var TEXTURES_DIR_NAME = 'soundscape-textures';
  var MASKS_DIR = 'soundscape-masks';
  var MASKS_URL_TEMPLATE = MASKS_DIR + '/{maskId}/{x}_{y}.png';

  //Encode one raw coverage tile (Uint8, n²) as a PNG and post it.
  //
  //PaintRaster stays pure and hands us BYTES; the canvas lives here because encoding needs
  //the DOM. Coverage is a single channel, but canvas PNG is always RGBA — so we write the
  //value into RGB *and* A. Alpha alone would be lossy: the browser premultiplies, and a
  //getImageData round trip through alpha 0 destroys the colour underneath it. RGB carries the
  //truth and the read side takes the R channel.
  function _encodeMaskTilePNG(px, n){
    var cv = document.createElement('canvas');
    cv.width = n; cv.height = n;
    var ctx = cv.getContext('2d');
    var img = ctx.createImageData(n, n), d = img.data;
    for(var i = 0; i < px.length; i++){
      var v = px[i], o = i * 4;
      d[o] = v; d[o + 1] = v; d[o + 2] = v; d[o + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
    return new Promise(function(res, rej){
      cv.toBlob(function(b){ b ? res(b) : rej(new Error('mask tile PNG encode failed')); }, 'image/png');
    });
  }

  //Write every PARTIAL tile. Sequential rather than Promise.all: a big world can produce a
  //few hundred tiles and firing every canvas encode + POST at once starves the editor.
  function _writeMaskTiles(masks){
    var tiles = masks.tiles || [];
    var i = 0;
    function step(){
      if(i >= tiles.length) return Promise.resolve();
      var t = tiles[i++];
      return _encodeMaskTilePNG(t.pixels, t.n)
        .then(blobToBase64)
        .then(function(b64){
          return postTile(P(MASKS_DIR + '/' + t.maskId + '/' + t.tx + '_' + t.tz + '.png'), b64);
        })
        .then(step);
    }
    return step();
  }

  //Serialize a live THREE scene to a binary GLB.
  //
  //Needed because a SPLIT CHILD has no source file: splitAsset carves its meshes out of the
  //parent's geometry. Persisting only a recipe (parent + which piece) fails against the real
  //workflow — import a model of three trees, split it, DELETE the combined original — because
  //once the parent is gone there is nothing left to re-derive from. So each part is written
  //as a real asset in its own right, and stops depending on its parent existing at all.
  //
  //Resolves null (never throws) when the exporter is unavailable or the export fails, so a
  //save is never lost over one unexportable part; the caller reports it.
  //PRIVATE RUNTIME STATE MUST NOT BECOME FILE DATA.
  //
  //GLTFExporter writes userData straight into each node's / material's `extras`, and
  //GLTFLoader reads it back with `Object.assign(material.userData, extras)`. So anything the
  //runtime parks on userData is PERMANENT the moment an asset is re-exported — which happens
  //to every asset configured through the Materials tab.
  //
  //That already bit once. ObjectMaterial.adopt() used to guard on `userData._alandAdopted`,
  //so a re-exported asset came back off disk claiming it had already been patched and was
  //skipped forever: no world-position varying, no fog repair, no probe irradiance, no horizon
  //shadow. One object in the world shaded unlike every other and nothing errored. It also
  //dragged `_alandShader` — an entire serialized shader, source included — into the file.
  //
  //The naming rule is the contract, and it is worth keeping: a LEADING UNDERSCORE means
  //private to this session. `alandMatKey` (no underscore) is a deliberate persisted stamp and
  //MUST survive the round trip — the Materials tab keys its per-slot maps off it.
  //
  //Restores afterwards rather than deleting outright: this runs against the LIVE scene, whose
  //materials are still rendering and whose `_alandShader` handle addUniform() still needs.
  function _stripPrivateUserData(scene){
    var saved = [], once = false;
    var take = function(holder){
      if(!holder || !holder.userData) return;
      var ud = holder.userData, keys = null;
      for(var k in ud){
        if(k.indexOf('_aland') !== 0) continue;
        (keys || (keys = {}))[k] = ud[k];
      }
      if(!keys) return;
      for(var kk in keys) delete ud[kk];
      saved.push({ud: ud, keys: keys});
    };
    //A caller can hand us anything three's exporter accepts — including an Object3D-shaped
    //stub with no traverse (test-project-file drives _sceneToGLB with one). Nothing to strip
    //on such an object, and throwing here would abort a SAVE over a bookkeeping detail.
    if(!scene || typeof scene.traverse !== 'function'){ return function(){}; }
    scene.traverse(function(o){
      take(o);
      var m = o.material;
      if(!m) return;
      if(Array.isArray(m)){ for(var i = 0; i < m.length; i++) take(m[i]); }
      else take(m);
    });
    //Idempotent: the exporter has three exits (success, error, throw) and every one of them
    //must put the live scene back exactly once.
    return function restore(){
      if(once) return;
      once = true;
      for(var i = 0; i < saved.length; i++){
        var e = saved[i];
        for(var k in e.keys) e.ud[k] = e.keys[k];
      }
    };
  }

  //A queued object write that did not land: forget the on-disk name so the next save tries
  //again instead of describing a file that is not there.
  function _unclaim(a){
    a._persistPending = false;
    if(!a._persisted) a._persistFile = null;
  }

  //PREVIEW TEXTURES ARE NEVER EXPORTED. The editor shows objects with shrunken maps
  //(editor/src/texture-budget.js); every re-export swaps the full-size originals back in for
  //the duration of the export (ALand.runtime.withFullTextures). If an original cannot be
  //decoded the export fails rather than writing a preview-sized map as the real one.
  //`clips` (optional): the asset's AnimationClips. Without them an FBX import's animations were
  //simply absent from the GLB it is persisted as, and gone on the next reopen.
  function _sceneToGLB(scene, clips){
    var W = (typeof ALand !== 'undefined') && ALand.runtime && ALand.runtime.withFullTextures;
    if(!W) return _sceneToGLBRaw(scene, clips);
    return W(scene, function(){ return _sceneToGLBRaw(scene, clips); })['catch'](function(err){
      console.warn('[a-faraway-land editor] GLB export refused: a full-size texture could not be restored', err);
      return null;
    });
  }

  function _sceneToGLBRaw(scene, clips){
    return new Promise(function(resolve){
      if(!scene || !window.THREE || !THREE.GLTFExporter){ resolve(null); return; }
      var restore = _stripPrivateUserData(scene);
      try {
        //onlyVisible:false is NOT optional here, and it must not be "tidied" back to the default.
        //GLTFExporter defaults it to true (vendor/gltf-exporter.js:564) and enforces it at :2355
        //and :2409, so any node the source file happened to mark invisible is simply absent from
        //the GLB. Every FBX/OBJ import, every split child and every attached LOD level round-trips
        //through here, and ObjectInstancer._protosOf never checks `.visible` — so such a mesh
        //draws all session and is GONE when the project is reopened. glTF has no visibility flag
        //at all, so writing the node is the faithful record of what was on screen.
        new THREE.GLTFExporter().parse(scene, function(buf){
          restore();
          resolve(buf instanceof ArrayBuffer ? buf : null);
        }, function(err){
          restore();
          console.warn('[a-faraway-land editor] GLB export failed:', err);
          resolve(null);
        }, { binary: true, onlyVisible: false, animations: (clips && clips.length) ? clips : [] });
      } catch(err){
        restore();
        console.warn('[a-faraway-land editor] GLB export threw:', err);
        resolve(null);
      }
    });
  }

  //An asset with no source File and no prior on-disk name cannot be written. That is a
  //REAL limitation (split children, buffer-imported assets), but dropping it in silence
  //means the object simply is not there when you reopen, with nothing anywhere saying why.
  //Name them.
  function _warnSkipped(kind, skipped, total){
    if(!skipped.length) return;
    console.warn('[a-faraway-land editor] ' + skipped.length + ' of ' + total + ' ' + kind +
      ' could NOT be saved (no source file to copy into the project) and will be missing when ' +
      'you reopen: ' + skipped.join(', '));
  }

  function _soundFileName(a){
    return a._persistFile || (a.file ? (a.id + '.' + String(a.format || 'ogg').replace(/[^a-z0-9]/gi, '')) : null);
  }

  window.ALandEditor.saveSounds = function(){
    var B = window.ALandEditor;
    if(!B.sounds || !B.sounds.getAssets) return Promise.resolve(0);
    var assets = B.sounds.getAssets(), manifest = [], chain = Promise.resolve(), skipped = [];
    assets.forEach(function(a){
      //THIRD BRANCH: a live stream has no bytes to write — its url IS the asset. Without
      //this it falls through _soundFileName's null and gets reported as "could not be
      //saved", which is both wrong and alarming.
      if(a.config && a.config.stream){
        manifest.push({ id: a.id, name: a.name, url: a.url, stream: true,
                        config: a.config || {}, folder: a.folder || null, format: 'stream' });
        return;
      }
      var fileName = _soundFileName(a);
      if(!fileName){ skipped.push(a.name || a.id); return; }
      manifest.push({ id: a.id, name: a.name, file: fileName, config: a.config || {},
                      folder: a.folder || null, format: a.format || null, duration: a.duration || null });
      a._persistFile = fileName;
      if(a._persisted || !a.file) return;   //already on disk this session (or reloaded asset)
      chain = chain.then(function(){
        return blobToBase64(a.file)
          .then(function(b64){ return postTile(SOUNDS_DIR + '/' + fileName, b64); })
          .then(function(){ a._persisted = true; });
      });
    });
    //The folder LIST, like objects.json's: each clip's `folder` id is written above, and
    //without the list a reopened project showed every filed clip as unfiled.
    var folders = (B.soundFolders && B.soundFolders.getFolders) ? B.soundFolders.getFolders() : [];
    return chain
      .then(function(){ return postTile(SOUNDS_MANIFEST, jsonToBase64({ version: '1', folders: folders, assets: manifest })); })
      .then(function(){ return manifest.length; });
  };

  //Reload persisted clips into the live SoundLibrary (keeping ids) so emitters resolve on reopen.
  window.ALandEditor.loadSounds = function(){
    var B = window.ALandEditor;
    var lib = (B.sounds && B.sounds._get) ? B.sounds._get() : null;
    if(!lib || !lib.importBuffer) return Promise.resolve(0);
    return loadManifestJson(SOUNDS_MANIFEST_URL, 'sounds.json')
      .then(function(doc){
        //Folders first (ids kept, so each clip's saved `folder` resolves), and even when no
        //clips came back — an empty folder you made is still yours.
        if(doc && doc.folders && B.soundFolders){
          B.soundFolders.list = doc.folders.map(function(f){ return { id: f.id, name: f.name }; });
          var fx = 0; B.soundFolders.list.forEach(function(f){ var m = /(\d+)$/.exec(f.id || ''); if(m) fx = Math.max(fx, +m[1]); });
          B.soundFolders._seq = fx + 1;
          B.soundFolders._emit();
        }
        if(!doc || !doc.assets || !doc.assets.length) return 0;
        var existing = {}; lib.getAssets().forEach(function(a){ existing[a.id] = 1; });
        var chain = Promise.resolve(), n = 0;
        doc.assets.forEach(function(entry){
          if(existing[entry.id]) return;
          //Streams revive from their URL with no fetch at all — there is nothing on disk to
          //read, and hitting a radio endpoint just to reopen a project would be rude.
          if(entry.stream && entry.url){
            var s = lib.addStream({ name: entry.name, url: entry.url, folder: entry.folder });
            if(s){ s.id = entry.id; if(entry.config) s.config = entry.config; n++; }
            return;
          }
          chain = chain.then(function(){
            return fetch(SOUNDS_DIR_URL + '/' + entry.file)
              .then(function(r){ return r.ok ? r.arrayBuffer() : null; })
              .then(function(buf){
                if(!buf) return;
                return new Promise(function(resolve){ lib.importBuffer(buf, entry, function(ok){ if(ok) n++; resolve(); }); });
              })['catch'](function(){ /* skip a bad clip */ });
          });
        });
        return chain.then(function(){ return n; });
      })['catch'](function(){ return 0; });
  };

  //--- ambience library persistence ---------------------------------------------
  //Playlists, streams and their folders. Plain JSON — a playlist is references and numbers,
  //with no bytes of its own: its tracks name SoundLibrary clips that sounds.json already
  //persists, and a stream is a URL.
  window.ALandEditor.saveAmbience = function(){
    var B = window.ALandEditor;
    if(!B.ambience || !B.ambience.serialize) return Promise.resolve(0);
    var doc = B.ambience.serialize();
    return postTile(AMBIENCE_PATH, jsonToBase64(doc))
      .then(function(){ return (doc.playlists || []).length + (doc.streams || []).length; });
  };

  //Restore the library, THEN lift any pre-playlist bed's inline track list into a real
  //playlist. That order is the whole point of doing the migration here rather than in
  //layer-store.load: migrating first would mint playlists into an empty library that this
  //load then replaced wholesale, and every migrated bed would point at a dead id.
  //
  //A project with no ambience.json is the legacy case and lands here with an empty library,
  //which is exactly what the migration wants.
  window.ALandEditor.loadAmbience = function(){
    var B = window.ALandEditor;
    function migrate(){
      if(B.layers && B.layers._migrateBedPlaylists) B.layers._migrateBedPlaylists();
    }
    if(!B.ambience || !B.ambience.load){ migrate(); return Promise.resolve(0); }
    return loadManifestJson(AMBIENCE_URL, 'ambience.json')
      .then(function(doc){
        if(doc) B.ambience.load(doc);
        migrate();
        return doc ? ((doc.playlists || []).length + (doc.streams || []).length) : 0;
      })['catch'](function(){ migrate(); return 0; });
  };

  //--- saved masks persistence -----------------------------------------------------
  window.ALandEditor.saveMasks = function(){
    var B = window.ALandEditor;
    if(!B.masks || !B.masks.serialize) return Promise.resolve(0);
    var doc = B.masks.serialize();
    return postTile(MASKS_PATH, jsonToBase64(doc)).then(function(){ return (doc.masks || []).length; });
  };
  //Before layers.json loads (layer-bridge boot chain), so the first fold already resolves
  //every maskRef. A project with no masks.json just keeps an empty library.
  window.ALandEditor.loadMasks = function(){
    var B = window.ALandEditor;
    if(!B.masks || !B.masks.load) return Promise.resolve(0);
    return loadManifestJson(MASKS_URL, 'masks.json')
      .then(function(doc){ if(doc) B.masks.load(doc); return doc ? (doc.masks || []).length : 0; })
      ['catch'](function(){ return 0; });
  };

  //Endless-audio descriptors (grain tables / texture statistics). Derived from the clips, so
  //a project that loses this file simply re-analyses on next use — which is why it is written
  //separately rather than folded into ambience.json, where a large derived blob would be
  //re-uploaded on every save of an unrelated playlist rename.
  window.ALandEditor.saveTextures = function(){
    var B = window.ALandEditor;
    if(!B.textures || !B.textures.serialize) return Promise.resolve(0);
    var doc = B.textures.serialize();
    if(!doc.textures.length) return Promise.resolve(0);
    return postTile(TEXTURES_PATH, jsonToBase64(doc)).then(function(){ return doc.textures.length; });
  };

  window.ALandEditor.loadTextures = function(){
    var B = window.ALandEditor;
    if(!B.textures || !B.textures.load) return Promise.resolve(0);
    return loadManifestJson(TEXTURES_URL, 'textures.json')
      .then(function(doc){
        if(doc) B.textures.load(doc);
        return doc ? (doc.textures || []).length : 0;
      })['catch'](function(){ return 0; });
  };

  //--- spot-cookie persistence -------------------------------------------------
  //Spot lights reference projection textures by cookie id (spot.cookieId in the lighting
  //op log); the images must live on disk to resolve on reload (mirrors sound clips).
  var COOKIES_DIR = P('cookies');
  var COOKIES_MANIFEST = P('cookies.json');
  var COOKIES_DIR_URL = U('cookies');
  var COOKIES_MANIFEST_URL = U('cookies.json');

  function _cookieFileName(a){
    if(a._persistFile) return a._persistFile;
    if(!a.file) return null;
    var m = /\.(png|jpe?g|webp|gif)$/i.exec(a.file.name || '');
    return a.id + (m ? m[0].toLowerCase() : '.png');
  }

  window.ALandEditor.saveCookies = function(){
    var B = window.ALandEditor;
    if(!B.cookies || !B.cookies.getAssets) return Promise.resolve(0);
    var assets = B.cookies.getAssets(), manifest = [], chain = Promise.resolve(), skipped = [];
    assets.forEach(function(a){
      var fileName = _cookieFileName(a);
      if(!fileName){ skipped.push(a.name || a.id); return; }
      manifest.push({ id: a.id, name: a.name, file: fileName, width: a.width || 0, height: a.height || 0,
                      config: a.config || {} });
      a._persistFile = fileName;
      if(a._persisted || !a.file) return;   //already on disk this session (or reloaded asset)
      chain = chain.then(function(){
        return blobToBase64(a.file)
          .then(function(b64){ return postTile(COOKIES_DIR + '/' + fileName, b64); })
          .then(function(){ a._persisted = true; });
      });
    });
    return chain
      .then(function(){ return postTile(COOKIES_MANIFEST, jsonToBase64({ version: '1', assets: manifest })); })
      .then(function(){ return manifest.length; });
  };

  //Reload persisted cookies into B.cookies (keeping ids) so spot projections resolve on reopen.
  window.ALandEditor.loadCookies = function(){
    var B = window.ALandEditor;
    if(!B.cookies || !B.cookies._add) return Promise.resolve(0);
    return loadManifestJson(COOKIES_MANIFEST_URL, 'cookies.json')
      .then(function(doc){
        if(!doc || !doc.assets || !doc.assets.length) return 0;
        var existing = {}; B.cookies.getAssets().forEach(function(a){ existing[a.id] = 1; });
        var chain = Promise.resolve(), n = 0;
        doc.assets.forEach(function(entry){
          if(existing[entry.id]) return;
          chain = chain.then(function(){
            return fetch(COOKIES_DIR_URL + '/' + entry.file)
              .then(function(r){ return r.ok ? r.blob() : null; })
              .then(function(blob){
                if(!blob) return;
                var a = B.cookies._add(entry.id, entry.name || entry.id, blob, entry.config ? {config: entry.config} : null);
                a._persisted = true; a._persistFile = entry.file;
                n++;
              })['catch'](function(){ /* skip a bad cookie */ });
          });
        });
        return chain.then(function(){ return n; });
      })['catch'](function(){ return 0; });
  };

  //--- imported brush tips ------------------------------------------------------
  //Strokes record a tipId in the op log, so a tip you imported must come back with the
  //project or every stroke made with it replays as a plain Round. The seed tips ship
  //with the editor; only user tips (desc.user) are written. Ids are content hashes
  //(bridge/core.js importBrushFiles), so the file name is just the id.
  var TIPS_DIR = P('brush-tips');
  var TIPS_MANIFEST = P('brush-tips.json');
  var TIPS_DIR_URL = U('brush-tips');
  var TIPS_MANIFEST_URL = U('brush-tips.json');

  window.ALandEditor.saveBrushTips = function(){
    var B = window.ALandEditor;
    if(!B._tips) return Promise.resolve(0);
    var manifest = [], chain = Promise.resolve();
    ['terrain', 'texture'].forEach(function(kind){
      (B._tips[kind] || []).forEach(function(d){
        if(!d.user) return;
        var fileName = d._persistFile || (d.id + '.png');
        manifest.push({ id: d.id, name: d.name, kind: kind, file: fileName, decode: d.decode || 'luma' });
        d._persistFile = fileName;
        if(d._persisted || !d.file) return;
        chain = chain.then(function(){
          return blobToBase64(d.file)
            .then(function(b64){ return postTile(TIPS_DIR + '/' + fileName, b64); })
            .then(function(){ d._persisted = true; });
        });
      });
    });
    return chain
      .then(function(){ return postTile(TIPS_MANIFEST, jsonToBase64({ version: '1', tips: manifest })); })
      .then(function(){ return manifest.length; });
  };

  //Re-register the project's tips (keeping their ids), then wait until EVERY tip, seeds
  //included, has decoded. Boot runs this before layers.json replays.
  window.ALandEditor.loadBrushTips = function(){
    var B = window.ALandEditor;
    if(!B._addTip) return Promise.resolve(0);
    return loadManifestJson(TIPS_MANIFEST_URL, 'brush-tips.json')
      .then(function(doc){
        var n = 0;
        ((doc && doc.tips) || []).forEach(function(e){
          if(!e || !e.id || !e.file) return;
          B._addTip(e.kind === 'texture' ? 'texture' : 'terrain', {
            id: e.id, name: e.name || e.id, kind: 'Imported', decode: e.decode || 'luma', user: true,
            url: TIPS_DIR_URL + '/' + e.file, _persisted: true, _persistFile: e.file
          });
          n++;
        });
        return n;
      })
      ['catch'](function(err){ console.warn('[a-faraway-land editor] brush tips did not load:', err); return 0; })
      .then(function(n){ return B._whenTipsDecoded ? B._whenTipsDecoded().then(function(){ return n; }) : n; });
  };

  //Build + write soundscape.json (echo-engine's manifest). The pure builder lives in
  //SoundscapeExport; here we gather the live inputs. Returns Promise<emitterCount>.
  window.ALandEditor.exportSoundscape = function(director){
    var B = window.ALandEditor;
    director = director || B.director;
    if(!director || !ALand.runtime.SoundscapeExport) return Promise.resolve(0);
    var emitters = [], stack = B.layers && B.layers._stack;
    if(stack) stack.layers.forEach(function(l){
      if(l.kind !== 'sound') return;
      var list = ALand.runtime.layers.ObjectCompositor.fold(l);
      for(var i = 0; i < list.length; i++) emitters.push(list[i]);
    });
    var mapJson = director.mapJson || {};
    //Baked acoustic probes ride along when a bake has run (refreshAcousticsForBake at ⌘B):
    //the manifest carries the grid header, the raw floats land in a sibling .bin.
    var bakeRes = B._acousticBake && B._acousticBake.result;
    var masks = B.buildSoundMasks ? B.buildSoundMasks(MASKS_URL_TEMPLATE) : null;
    //Endless-audio descriptors for the clips some track asked to synthesise. Only the ones
    //ACTUALLY analysed are listed: a track set to Grain whose analysis has not finished (or
    //failed) exports without a descriptor and plays as an ordinary loop, which is the right
    //degradation — better a repeating bed than a silent one.
    var textures = [];
    if(B.ambience && B.ambience.synthRefs && B.textures){
      B.ambience.synthRefs().forEach(function(r){
        if(!B.textures.get(r.assetId, r.kind)) return;
        textures.push({ assetId: r.assetId, kind: r.kind,
                        url: TEXTURES_DIR_NAME + '/' + r.assetId + '.' + r.kind + '.json' });
      });
    }
    var manifest = ALand.runtime.SoundscapeExport.build({
      bounds: mapJson.bounds,
      emitters: emitters,
      beds: B.buildBedPlan ? B.buildBedPlan() : [],
      soundAssets: (B.sounds && B.sounds.getAssets) ? B.sounds.getAssets() : [],
      materials: mapJson.materials || [],
      heightAt: function(x, z){ return director.getHeightAt(x, z); },
      //Streams have no file: what ships is the URL the GAME should fetch, which is the
      //configured relay when there is one (see SoundLibrary.streamUrlFor). Without this a
      //build would carry the station's own address and be silent on any endpoint that
      //doesn't send CORS — i.e. nearly all of them.
      assetUrl: function(a){
        var f = _soundFileName(a);
        if(f) return 'sounds/' + f;
        if(a.config && a.config.stream){
          return ALand.runtime.SoundLibrary.streamUrlFor(a.url, a.config.proxy) || a.id;
        }
        return a.url || a.id;
      },
      probeField: bakeRes ? {
        url: PROBES_FILE, version: bakeRes.version, bounds: bakeRes.bounds,
        dims: bakeRes.dims, stride: bakeRes.stride, fields: bakeRes.fields
      } : null,
      masks: masks ? masks.header : null,
      textures: textures
    });
    var writeProbes = bakeRes
      ? blobToBase64(new Blob([bakeRes.probes])).then(function(b64){ return postTile(PROBES_PATH, b64); })
      : Promise.resolve();
    //The bed masks must ship or every painted bed is silent with nothing to explain it —
    //the emitters are in the manifest, they just sample a region that isn't there.
    var writeMasks = masks ? _writeMaskTiles(masks) : Promise.resolve();
    //One JSON per descriptor, beside the mask tiles. Separate files rather than inline in
    //soundscape.json because a grain table dwarfs the rest of the manifest, and the runtime
    //only needs one once a bed using it actually comes into range.
    var TA = ALand.runtime.TextureAnalysis;
    var writeTextures = textures.reduce(function(chain, t){
      return chain.then(function(){
        var desc = B.textures.get(t.assetId, t.kind);
        if(!desc) return;
        return postTile(P(t.url), jsonToBase64(TA.serialize(desc)));
      });
    }, Promise.resolve());
    return writeProbes
      .then(function(){ return writeMasks; })
      .then(function(){ return writeTextures; })
      .then(function(){ return postTile(SOUNDSCAPE_PATH, jsonToBase64(manifest)); })
      .then(function(){ return manifest.emitters.length; });
  };

  //--- the baked wind environment (runtime/terrain/WindEnv) -------------------------------
  //wind-env.bin beside map.json, and a pointer in map.json's `sound` block so a runtime only
  //fetches it when it exists. Self-describing binary: the header rides inside the file.
  var WIND_ENV_FILE = 'wind-env.bin';
  window.ALandEditor.exportWindEnv = function(director){
    var B = window.ALandEditor, WE = ALand.runtime.terrain && ALand.runtime.terrain.WindEnv;
    var res = B._windEnv && B._windEnv.result;
    director = director || B.director;
    if(!res || !WE || !director) return Promise.resolve(0);
    var buf = WE.encode(res);
    return blobToBase64(new Blob([buf])).then(function(b64){ return postTile(P(WIND_ENV_FILE), b64); })
      //A world's own recipes (wind-recipes.json in the project, exported from the bench): point
      //map.json at it when it exists, and drop the pointer when it has been deleted.
      .then(function(){
        return fetch(B.projectUrl('wind-recipes.json'), { method: 'HEAD', cache: 'no-store' })
          .then(function(r){ return r.ok; }, function(){ return false; });
      })
      .then(function(hasRecipes){
        var mapJson = director.mapJson;
        mapJson.sound = mapJson.sound || {};
        mapJson.sound.windEnv = { url: WIND_ENV_FILE, version: WE.VERSION, cellM: res.header.cellM };
        if(hasRecipes) mapJson.sound.windRecipes = 'wind-recipes.json';
        else delete mapJson.sound.windRecipes;
        return postTile(MAP_PATH, jsonToBase64(window.ALandEditor.cleanMapJson(mapJson)));
      })
      .then(function(){ return 1; });
  };

  //--- the baked water sound environment (runtime/terrain/WaterEnv) ----------------------
  //water-env.bin beside map.json + `sound.waterEnv` in map.json. ⚠ map.json is patched FROM
  //DISK, not from director.mapJson: this runs after the water export, which writes the fresh
  //`simulation` block to disk only, and writing the in-memory copy here would put the stale
  //one back. The pointer is mirrored into director.mapJson so the later steps that DO write
  //the in-memory copy (lighting, horizon) keep it.
  var WATER_ENV_FILE = 'water-env.bin';
  window.ALandEditor.exportWaterEnv = function(director){
    var B = window.ALandEditor, WE = ALand.runtime.terrain && ALand.runtime.terrain.WaterEnv;
    var res = B._waterEnv && B._waterEnv.result;
    director = director || B.director;
    if(!res || !WE || !director) return Promise.resolve(0);
    var spec = { url: WATER_ENV_FILE, version: WE.VERSION, cellM: res.header.cellM };
    return blobToBase64(new Blob([WE.encode(res)])).then(function(b64){ return postTile(P(WATER_ENV_FILE), b64); })
      .then(function(){ return loadManifestJson(MAP_URL, 'map.json'); })
      .then(function(mapJson){
        director.mapJson.sound = director.mapJson.sound || {};
        director.mapJson.sound.waterEnv = spec;
        if(!mapJson) return 1;
        mapJson.sound = mapJson.sound || {};
        mapJson.sound.waterEnv = spec;
        return postTile(MAP_PATH, jsonToBase64(window.ALandEditor.cleanMapJson(mapJson))).then(function(){ return 1; });
      });
  };

  //--- water tile stack + simulation block (a-water/a-land-water-contract.md §2) ---
  //The solve's fields export as three per-tile PNG pyramids (water-level / water-flow /
  //water-class) plus a `simulation` block in map.json. These tiles carry DATA in the
  //alpha channel (level.A = depth, flow.A = velocity-Z low byte), and the canvas
  //putImageData→toBlob path premultiplies — alpha<255 corrupts RGB irrecoverably. So
  //water tiles are encoded by hand: a minimal byte-exact PNG writer (filter-0 scanlines,
  //zlib via CompressionStream where available, stored deflate blocks otherwise). The
  //decoder side is already safe (createImageBitmap premultiplyAlpha:'none').
  var WATER_TILE_PATHS = {
    level: P('tiles/water-level'),
    flow:  P('tiles/water-flow'),
    cls:   P('tiles/water-class')
  };
  var NAVMESH_TILE_PATH = P('tiles/navmesh');
  var NAVMESH_JSON_PATH = P('navmesh.json');
  var NAVMESH_SURFACES_PATH = P('navmesh-surfaces.bin');
  var LIGHT_TILE_PATH = P('tiles/light');
  var LIGHTGI_TILE_PATH = P('tiles/light-gi');
  var LIGHT_PROBES_FILE = 'lighting-probes.bin';
  var LIGHT_PROBES_PATH = P(LIGHT_PROBES_FILE);
  var LIGHT_OBJECTS_FILE = 'lighting-objects.json';
  var LIGHT_OBJECTS_PATH = P(LIGHT_OBJECTS_FILE);
  var LIGHT_SKY_FILE = 'lighting-sky.bin';
  var LIGHT_SKY_PATH = P(LIGHT_SKY_FILE);
  var LIGHTS_JSON_FILE = 'lights.json';
  var LIGHTS_JSON_PATH = P(LIGHTS_JSON_FILE);
  var MAP_PATH = P('map.json');
  var MAP_URL = U('map.json');

  var _crcTable = (function(){
    var t = new Uint32Array(256);
    for(var n = 0; n < 256; n++){
      var c = n;
      for(var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return t;
  })();
  function _crc32(bytes, from, to){
    var c = 0xFFFFFFFF;
    for(var i = from; i < to; i++) c = _crcTable[(c ^ bytes[i]) & 255] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }
  function _adler32(bytes){
    var a = 1, b = 0;
    for(var i = 0; i < bytes.length; i++){ a = (a + bytes[i]) % 65521; b = (b + a) % 65521; }
    return ((b << 16) | a) >>> 0;
  }
  function _pngChunk(type, data){
    var out = new Uint8Array(12 + data.length);
    var dv = new DataView(out.buffer);
    dv.setUint32(0, data.length);
    for(var i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    dv.setUint32(8 + data.length, _crc32(out, 4, 8 + data.length));
    return out;
  }
  //zlib-wrap the filtered scanlines: CompressionStream('deflate') emits RFC1950 zlib
  //directly; the fallback writes stored (uncompressed) deflate blocks + adler32.
  function _zlib(raw){
    if(typeof CompressionStream !== 'undefined'){
      var cs = new CompressionStream('deflate');
      var stream = new Blob([raw]).stream().pipeThrough(cs);
      return new Response(stream).arrayBuffer().then(function(buf){ return new Uint8Array(buf); });
    }
    var blocks = [], MAXB = 65535, off = 0;
    blocks.push(new Uint8Array([0x78, 0x01]));
    while(off < raw.length){
      var len = Math.min(MAXB, raw.length - off), last = (off + len >= raw.length) ? 1 : 0;
      var hd = new Uint8Array(5);
      hd[0] = last; hd[1] = len & 255; hd[2] = len >> 8; hd[3] = ~len & 255; hd[4] = (~len >> 8) & 255;
      blocks.push(hd, raw.subarray(off, off + len));
      off += len;
    }
    var ad = new Uint8Array(4);
    new DataView(ad.buffer).setUint32(0, _adler32(raw));
    blocks.push(ad);
    var total = 0; blocks.forEach(function(b){ total += b.length; });
    var out = new Uint8Array(total), p = 0;
    blocks.forEach(function(b){ out.set(b, p); p += b.length; });
    return Promise.resolve(out);
  }
  function _encodePngRGBA(rgba, w, h){
    var raw = new Uint8Array(h * (1 + w * 4));
    for(var y = 0; y < h; y++){
      var ro = y * (1 + w * 4);
      raw[ro] = 0;                                     //filter: None
      raw.set(rgba.subarray(y * w * 4, (y + 1) * w * 4), ro + 1);
    }
    return _zlib(raw).then(function(idat){
      var ihdr = new Uint8Array(13);
      var dv = new DataView(ihdr.buffer);
      dv.setUint32(0, w); dv.setUint32(4, h);
      ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;   //8-bit RGBA
      var sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
      var parts = [sig, _pngChunk('IHDR', ihdr), _pngChunk('IDAT', idat), _pngChunk('IEND', new Uint8Array(0))];
      var total = 0; parts.forEach(function(b){ total += b.length; });
      var out = new Uint8Array(total), p = 0;
      parts.forEach(function(b){ out.set(b, p); p += b.length; });
      return out;
    });
  }
  function _bytesToBase64(u8){
    var s = '', CH = 0x8000;
    for(var i = 0; i < u8.length; i += CH) s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
    return btoa(s);
  }

  //--- material persistence ---------------------------------------------------
  //Imported PBR materials existed ONLY in the browser session. importMaterial (bridge.js)
  //decodes the picked files into HTMLImageElements, injects them into the MaterialLibrary
  //atlas, and mirrors nothing but {name, surfaceType, acoustic, movement} into map.json —
  //no albedo/normal/orm path at all. So you could import a texture, paint half the world
  //with it, save, reload, and get a material with a name and no pixels.
  //
  //This writes the bytes into the project, because a world must be self-contained: a path
  //to ~/Downloads/rock.png breaks the moment that file is moved, edited or renamed, and
  //can never be handed to anyone else.
  //
  //WHAT gets written is the material's RETAINED SOURCE IMAGE at its NATIVE resolution
  //(mat._sources — the decoded originals for an import, the decoded disk PNGs on reload).
  //
  //This used to write the rasterized ATLAS LAYER instead, at the library's _w/_h. That was
  //quietly catastrophic: the atlas sized itself to material 0, every scaffolded world ships
  //64x64 flat-colour placeholders as materials 0-3, so a 2048² import was downsampled to 64²
  //for display AND then written back over the project at 64², with entry.albedo repointed at
  //the 64² copy. One save and the original pixels were gone. (mountainpeak lost nine imported
  //materials that way before this was found.) The two reasons the old comment gave for
  //writing the atlas layer are both dead: MaterialLibrary.load no longer throws on mixed
  //resolutions, and normalFlipY/ormRouting now round-trip as real map.json fields rather than
  //having to be baked irreversibly into the bytes.
  //
  //raw RGBA → _encodePngRGBA (the same writer the water/navmesh tiles use) avoids the canvas
  //premultiplied-alpha round trip entirely.
  var MATERIALS_DIR = P('materials');

  //Decode a retained source image to raw RGBA bytes at its OWN size. Returns null when the
  //material never had that map (the caller then simply doesn't write it, and the runtime's
  //neutral fill applies on reload).
  function _sourceToRGBA(img){
    if(!img) return null;
    var w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
    if(!w || !h) return null;
    var cv = document.createElement('canvas');
    cv.width = w; cv.height = h;
    var ctx = cv.getContext('2d');
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0);
    return { data: ctx.getImageData(0, 0, w, h).data, w: w, h: h };
  }

  function _matSlug(name, taken){
    var s = String(name || 'material').toLowerCase()
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'material';
    if(!taken[s]){ taken[s] = 1; return s; }
    var k = 2; while(taken[s + '-' + k]) k++;
    taken[s + '-' + k] = 1; return s + '-' + k;
  }

  //A texture path is "ours" only if it is project-relative. '../shared/x.png' escapes the
  //project (it is what the pre-migration test-world used) and an absolute/protocol URL
  //points at someone else's disk or a server — both are exactly the fragility this fixes,
  //so both get copied in.
  function _pathIsInsideProject(p){
    if(typeof p !== 'string' || !p) return false;
    if(/^([a-z]+:)?\/\//i.test(p) || p.charAt(0) === '/') return false;   //absolute / protocol
    return p.indexOf('../') !== 0 && p.indexOf('..\\') !== 0;
  }

  //Write every material whose maps are not already inside the project, and record the
  //paths on mapJson. Returns Promise<count of materials written>.
  window.ALandEditor.saveMaterials = function(director){
    var B = window.ALandEditor;
    var d = director || B.director;
    var lib = d && d.materialLibrary;
    if(!lib || !lib.materials || !lib.materials.length) return Promise.resolve(0);

    var ML = window.ALand && ALand.runtime && ALand.runtime.MaterialLibrary;
    var mj = d.mapJson || (d.mapJson = {});
    var list = mj.materials || (mj.materials = []);

    //Reserve the slugs already on disk so a new material never lands on another's folder.
    var taken = {};
    list.forEach(function(e){
      var m = e && e.albedo;
      if(typeof m === 'string'){
        var seg = m.split('/');
        if(seg.length > 1 && seg[0] === 'materials') taken[seg[1]] = 1;
      }
    });

    var chain = Promise.resolve(), written = 0, changed = false;

    lib.materials.forEach(function(mat){
      if(!mat || !mat.name) return;
      //map.json entry for this material, by name (same matching _syncMaterialAcoustics uses).
      var entry = null;
      for(var i = 0; i < list.length; i++){ if(list[i] && list[i].name === mat.name){ entry = list[i]; break; } }
      if(!entry){ entry = { name: mat.name }; list.push(entry); changed = true; }

      //Two independent questions, and conflating them was a bug: are this material's PIXELS
      //stale on disk, and are its PARAMETERS stale? Editing only the tiling leaves the bytes
      //alone, and the authoring-field write used to sit inside the branch the pixel check
      //early-returned from — so a params-only edit wrote absolutely nothing and came back
      //reverted on the next open. mat._texDirty is set by the material editor whenever a
      //layer is re-rasterized.
      var pixelsStale = mat._texDirty || !_pathIsInsideProject(entry.albedo) ||
                        !_pathIsInsideProject(entry.normal) || !_pathIsInsideProject(entry.orm);

      if(pixelsStale){
        //_persistDir now round-trips through map.json (mat.persistDir), so a re-save
        //overwrites the material's own folder instead of slugging materials/rock-2/ next to
        //materials/rock/ once per session. Fall back to the slug already recorded on the
        //entry's path before minting a fresh one.
        var dir = mat._persistDir || _dirFromEntryPath(entry.albedo) || _matSlug(mat.name, taken);
        var src = mat._sources || {};
        var maps = [
          { key: 'albedo', img: src.albedo },
          { key: 'normal', img: src.normal },
          { key: 'orm',    img: src.orm }
        ];
        //Height and emissive are optional per material. Writing the atlas's flat-128 filler
        //for a material with no relief would turn "no height map" into "a real, flat one" —
        //which now also switches height BLENDING on, so it is worse than cosmetic.
        if(ML && ML.hasHeightImage(mat)   && src.height)   maps.push({ key: 'height',   img: src.height });
        if(ML && ML.hasEmissiveImage(mat) && src.emissive) maps.push({ key: 'emissive', img: src.emissive });

        maps.forEach(function(m){
          chain = chain.then(function(){
            //Native resolution, straight off the retained source — NOT the atlas layer.
            var rgba = _sourceToRGBA(m.img);
            if(!rgba) return null;
            return _encodePngRGBA(rgba.data, rgba.w, rgba.h)
              .then(function(png){ return postTile(MATERIALS_DIR + '/' + dir + '/' + m.key + '.png', _bytesToBase64(png)); })
              .then(function(){ entry[m.key] = 'materials/' + dir + '/' + m.key + '.png'; });
          });
        });

        chain = chain.then(function(){
          mat._persistDir = dir;
          mat.persistDir = dir;
          mat._texDirty = false;
          written++;
          changed = true;
        });
      }

      //Authoring fields, ALWAYS — a params-only edit has to reach disk too.
      chain = chain.then(function(){
        if(_syncMaterialEntry(mat, entry, ML)) changed = true;
      });
    });

    return chain.then(function(){
      if(!changed) return 0;
      //The paths only exist once map.json carries them.
      return B.writeMapJson(d).then(function(){
        //Only after the write landed: a failed write must leave every entry "changed".
        list.forEach(function(e){ if(e) e._savedSnap = _entrySnapshot(e); });
        return written;
      });
    });
  };

  //Slug a material was last written under, recovered from an existing map.json path. Lets a
  //re-save land on the same folder even if mat.persistDir was never recorded.
  function _dirFromEntryPath(p){
    if(typeof p !== 'string') return null;
    var seg = p.split('/');
    return (seg.length > 2 && seg[0] === 'materials') ? seg[1] : null;
  }

  //Mirror the material's authoring state onto its map.json entry. Returns true if anything
  //actually changed, so a save with nothing to do still writes nothing.
  //
  //normalFlipY / ormRouting are here because saveMaterials now writes the RAW source images:
  //the DX→GL green flip and the ORM channel routing are no longer baked into the bytes, so
  //they have to survive as data or the material reloads wrong. (They were previously stored
  //only on underscore fields, which cleanMapJson strips — so Configure reopened with the flip
  //unchecked, and the next Update re-rasterized the already-flipped source with flipY=false.)
  function _syncMaterialEntry(mat, entry, ML){
    var changed = false;
    function set(key, value){
      if(value === undefined || value === null){
        if(entry[key] !== undefined){ delete entry[key]; changed = true; }
      } else if(entry[key] !== value){
        entry[key] = value; changed = true;
      }
    }
    set('tiling', mat.tiling);
    //On the ENTRY, not just the material: the two are the same object in the live editor
    //(the library is handed mapJson.materials directly) but saveMaterials matches by name
    //and will mint a fresh entry when one is missing, and only the entry gets serialized.
    set('persistDir', mat._persistDir);
    set('heightBlend', mat._hbExplicit ? mat.heightBlend : undefined);
    set('displacementScale', mat.displacementScale);
    //Written only when OFF; absent = on (MaterialLibrary.stochasticOf).
    set('stochasticTiling', mat.stochasticTiling === false ? false : undefined);
    //Emissive strength in nits; absent = MaterialLibrary.DEFAULT_EMISSIVE_NITS.
    set('emissiveIntensity', (mat.emissiveIntensity != null) ? mat.emissiveIntensity : undefined);
    set('folder', (mat.folder != null) ? mat.folder : undefined);
    set('normalFlipY', mat._normalFlipY ? true : undefined);
    //Objects can't be compared with !==; serialize to decide.
    var routing = mat._ormRouting ? JSON.stringify(mat._ormRouting) : null;
    if(routing !== (entry.ormRouting ? JSON.stringify(entry.ormRouting) : null)){
      if(routing) entry.ormRouting = mat._ormRouting; else delete entry.ormRouting;
      changed = true;
    }
    var credit = mat.credit ? JSON.stringify(mat.credit) : null;
    if(credit !== (entry.credit ? JSON.stringify(entry.credit) : null)){
      if(credit) entry.credit = mat.credit; else delete entry.credit;
      changed = true;
    }
    //A material that lost its height map must lose the stale path too, or the next load
    //re-decodes it and thinks the relief is back.
    if(ML && !ML.hasHeightImage(mat) && entry.height !== undefined){ delete entry.height; changed = true; }
    if(ML && !ML.hasEmissiveImage(mat) && entry.emissive !== undefined){ delete entry.emissive; changed = true; }
    //The preview ball is cached as _thumb now; a `thumb` here is a data-URL PNG an older
    //editor persisted into map.json. Drop it.
    if(entry.thumb !== undefined){ delete entry.thumb; changed = true; }
    //THE ENTRY IS USUALLY THE MATERIAL. lib.materials is mapJson.materials in the live editor,
    //so every `set` above compares a field with ITSELF and never reports a change — a credit,
    //tiling or folder edit that didn't also touch pixels wrote no map.json and came back gone
    //on reopen. What actually answers "does disk differ?" is the entry as disk last saw it:
    //_savedSnap (stamped by saveMaterials after a successful write) or else _diskSnap (taken by
    //MaterialLibrary when it was built from map.json). Neither = an entry new this session.
    var onDisk = (entry._savedSnap !== undefined) ? entry._savedSnap : entry._diskSnap;
    if(onDisk !== _entrySnapshot(entry)) changed = true;
    return changed;
  }

  //What map.json holds for this entry — the library's definition, so the two can't disagree.
  function _entrySnapshot(entry){
    return ALand.runtime.MaterialLibrary.entrySnapshot(entry);
  }

  //Export the parked solve as the water tile stack + rewrite map.json's sources and
  //`simulation` block. Dry tiles are omitted (contract: missing tile = all-dry); the
  //simulation block carries a wetTiles index so consumers (and future saves) can tell
  //a never-written tile from a stale leftover. Returns Promise<tileCount>.
  //THE WATER MUST STAND ON THE GROUND THAT SHIPS. Compares the bed the solve ran on with the
  //terrain as it is now, over moving water (lakes and the sea keep their own levels). Rivers
  //1.5-2.5 m under the ground were how checkerboard-islands showed a solve whose carve never
  //reached the tiles (2026-12-16): water in patches, swirling where it surfaced. Loud, not
  //fatal: getHeightAt answers from the finest RESIDENT lod, which on a big world can be coarse.
  function _checkWaterBed(S, director){
    if(!S.bed || !S.depth || !director.getHeightAt) return;
    var w = S.w, h = S.h, n = w * h, cand = [], i;
    for(i = 0; i < n; i++) if(S.depth[i] > 0 && (!S.body || S.body[i] < 0) && (S.velX[i] || S.velZ[i])) cand.push(i);
    if(cand.length < 20) return;
    var step = Math.max(1, Math.floor(cand.length / 2000)), diffs = [];
    var vr0 = S.vr[0], cx = S.worldX / w, cz = S.worldZ / h;
    for(i = 0; i < cand.length; i += step){
      var c = cand[i], x = c % w, y = (c - x) / w;
      var g = director.getHeightAt((x + 0.5) * cx, (y + 0.5) * cz);
      if(g === g) diffs.push(vr0 + S.bed[c] * S.vScale - g);
    }
    if(diffs.length < 20) return;
    diffs.sort(function(a, b){ return a - b; });
    var med = diffs[diffs.length >> 1];
    if(Math.abs(med) > 0.3){
      console.error('[a-faraway-land editor] water export: the rivers\' bed sits ' + med.toFixed(2) + ' m ' +
                    (med < 0 ? 'under' : 'over') + ' the terrain (median of ' + diffs.length + ' samples): the water was solved on ' +
                    'other ground. Solve Water, then Compile again.');
    }
  }

  window.ALandEditor.exportWaterTiles = function(director){
    var B = window.ALandEditor, S = B._waterSolve;
    var X = window.ALand && ALand.runtime.terrain && ALand.runtime.terrain.WaterTileExport;
    if(!S || !X || !director || !director.heightSource) return Promise.resolve(0);
    //Water solved on ground that changed under it never ships (generateWaterSolve stamps it).
    if(S.groundGen === -1) return Promise.reject(new Error('the water was solved on terrain that changed during the solve — Solve Water again'));
    _checkWaterBed(S, director);
    var tileSize = director.heightSource.tileSize;
    var maxLod = director.heightSource.maxLod;
    var texels = tileSize;                             //height-tile convention: texels == tileSize

    //Physical ranges, rounded up to friendly numbers so re-bakes rarely re-scale.
    var maxDepth = 0, maxVel = 0, i;
    for(i = 0; i < S.depth.length; i++){
      if(S.depth[i] > maxDepth) maxDepth = S.depth[i];
      var vx = S.velX[i], vz = S.velZ[i];
      var v2 = vx * vx + vz * vz;
      if(v2 > maxVel) maxVel = v2;
    }
    maxDepth = Math.max(10, Math.ceil(maxDepth / 10) * 10);
    var velocityRange = Math.max(4, Math.ceil(Math.sqrt(maxVel)));

    var jobs = X.tileJobs(S.worldX, S.worldZ, tileSize, maxLod);
    var wetTiles = {};
    var chain = Promise.resolve(), count = 0;
    jobs.forEach(function(j){
      chain = chain.then(function(){
        var tile = X.buildTile(S, {
          texels: texels, tileMinX: j.minX, tileMinZ: j.minZ, tileSpan: j.span,
          worldX: S.worldX, worldZ: S.worldZ, maxDepth: maxDepth, velocityRange: velocityRange, lod: j.lod
        });
        if(!tile) return;                              //dry → omitted
        (wetTiles[j.lod] = wetTiles[j.lod] || []).push([j.x, j.y]);
        var suffix = '/' + j.lod + '/' + j.x + '_' + j.y + '.png';
        return _encodePngRGBA(tile.level, texels, texels)
          .then(function(png){ return postTile(WATER_TILE_PATHS.level + suffix, _bytesToBase64(png)); })
          .then(function(){ return _encodePngRGBA(tile.flow, texels, texels); })
          .then(function(png){ return postTile(WATER_TILE_PATHS.flow + suffix, _bytesToBase64(png)); })
          .then(function(){ return _encodePngRGBA(tile.cls, texels, texels); })
          .then(function(png){ return postTile(WATER_TILE_PATHS.cls + suffix, _bytesToBase64(png)); })
          .then(function(){ count += 3; });
      });
    });

    return chain.then(function(){
      //map.json: register the three sources + the simulation block (field already in
      //KNOWN_MAP_FIELDS). World-Y conversions happen here — the engine talked normalized.
      //A failure here means the water/navmesh sources never get registered in map.json,
      //so the baked tiles exist on disk but nothing loads them. Say so.
      return loadManifestJson(MAP_URL, 'map.json');
    }).then(function(mapJson){
      if(!mapJson) return count;
      var vr0 = S.vr[0], vScale = S.vScale;
      mapJson.sources = mapJson.sources || {};
      mapJson.sources.waterLevel = { type: 'water-level-png', url: 'tiles/water-level/{lod}/{x}_{y}.png', tileSize: tileSize, maxLod: maxLod };
      mapJson.sources.waterFlow  = { type: 'water-flow-png',  url: 'tiles/water-flow/{lod}/{x}_{y}.png',  tileSize: tileSize, maxLod: maxLod };
      mapJson.sources.waterClass = { type: 'water-class-png', url: 'tiles/water-class/{lod}/{x}_{y}.png', tileSize: tileSize, maxLod: maxLod };
      //A carved fall site (WaterSolve.carveChannels 1c) in world metres: the lip line at the
      //lip's bed height, the reach it faces (downstream), the step, the treads either side (bed
      //heights), the pool at the landing (its water level) and the site's place in its staircase.
      var _fallSiteJson = function(t, kx, kz){
        var r2 = function(v){ return +v.toFixed(2); };
        var X = function(cx){ return (cx + 0.5) * kx; }, Z = function(cy){ return (cy + 0.5) * kz; };
        var nx = t.fx * kx, nz = t.fy * kz, nl = Math.sqrt(nx * nx + nz * nz) || 1;
        nx /= nl; nz /= nl;
        var lx = X(t.x), lz = Z(t.y), ly = vr0 + t.level * vScale;
        return {
          lip: [[r2(lx + nz * t.halfW), r2(ly), r2(lz - nx * t.halfW)],
                [r2(lx - nz * t.halfW), r2(ly), r2(lz + nx * t.halfW)]],
          normal: [+nx.toFixed(4), +nz.toFixed(4)],
          drop: r2(t.drop), treadAbove: r2(ly), treadBelow: r2(vr0 + t.below * vScale),
          approach: r2(t.approach), landing: r2(t.landing), shoulder: r2(t.shoulder || 0), wetWidth: r2(t.wetWidth),
          depth: r2(t.depth), discharge: r2(t.discharge),
          pool: { centre: [r2(X(t.pool.x)), r2(vr0 + t.pool.level * vScale), r2(Z(t.pool.y))],
                  radius: r2(t.pool.radius), depth: r2(t.pool.depth), kind: t.pool.kind },
          cascade: t.cascade, step: t.step, steps: t.steps
        };
      };
      var _fallNormal = function(fx, fy, kx, kz){
        var nx = fx * kx, nz = fy * kz, nl = Math.sqrt(nx * nx + nz * nz) || 1;
        return [+(nx / nl).toFixed(4), +(nz / nl).toFixed(4)];
      };
      mapJson.simulation = {
        version: '0.2.1',                       //0.2.0: waterfalls[].site (carved fall sites); normal is optional; 0.2.1: one entry per site, drawn from it
        seaLevel: (S.seaLevel != null) ? +(vr0 + S.seaLevel * vScale).toFixed(2) : null,
        maxDepth: maxDepth,
        velocityRange: velocityRange,
        //Seed palette in solve-type order (0 ocean, 1 lake, 2 river, 3 whitewater);
        //the Look layer's paints refine these later.
        waterTypes: [
          { jerlov: 'IB', turbidity: 0.05 }, { jerlov: 'I',  turbidity: 0.02 },
          { jerlov: '1C', turbidity: 0.3 },  { jerlov: '3C', turbidity: 0.7 }
        ],
        bodies: S.bodies.map(function(b){
          return { kind: b.kind, level: +(vr0 + b.level * vScale).toFixed(2),
                   areaM2: Math.round(b.areaM2 || 0), outletM3s: b.outletM3s || undefined,
                   auto: b.auto || undefined };
        }),
        waterfalls: S.waterfalls.map(function(f){
          var kx = S.worldX / S.w, kz = S.worldZ / S.h;
          return { top:    [+(((f.cx0 + 0.5) * kx).toFixed(1)), +((vr0 + f.h0 * vScale).toFixed(1)), +(((f.cy0 + 0.5) * kz).toFixed(1))],
                   bottom: [+(((f.cx1 + 0.5) * kx).toFixed(1)), +((vr0 + f.h1 * vScale).toFixed(1)), +(((f.cy1 + 0.5) * kz).toFixed(1))],
                   width: +f.widthM.toFixed(1), discharge: +f.dischargeM3s.toFixed(2), drop: +f.dropM.toFixed(1),
                   //The way the water goes over (world XZ unit vector, along the reach): a-water
                   //heads the sheet by it, so a fall without a carved site no longer guesses from
                   //the slope round its lip (in a canyon, the walls).
                   normal: (f.nx != null) ? _fallNormal(f.nx, f.ny, kx, kz) : undefined,
                   site: f.site ? _fallSiteJson(f.site, kx, kz) : undefined };
        }),
        wetTiles: wetTiles
      };
      //cleanMapJson strips runtime bookkeeping (materials pick up a _sources cache once
      //their textures resolve, and it has already reached disk) — map.json is a contract.
      return postTile(MAP_PATH, jsonToBase64(window.ALandEditor.cleanMapJson(mapJson))).then(function(){ return count; });
    });
  };

  //--- navmesh tile stack + navmesh.json sidecar (a-land-avatar-contract) -----
  //Export the parked NavmeshBake as one RGBA pyramid (traction/slide/sink/zone|flags —
  //the A channel CARRIES DATA, so the byte-exact PNG writer is mandatory here too) plus
  //the navmesh.json sidecar map.json's `physics` block points at: the frozen contract
  //manifest (derivation law + reference profile, the movement table snapshot, spawns,
  //tile channel map, reserved weather block). Default tiles are omitted; a `wrote`
  //index marks which exist so the runtime never 404-hunts.
  window.ALandEditor.exportNavmeshTiles = function(director){
    var B = window.ALandEditor, bake = B._navmeshBake, R = bake && bake.result;
    var X = window.ALand && ALand.runtime.terrain && ALand.runtime.terrain.NavmeshTileExport;
    var MV = window.ALand && ALand.core && ALand.core.movement;
    if(!R || !X || !MV || !director || !director.heightSource) return Promise.resolve(0);
    var tileSize = director.heightSource.tileSize;
    var maxLod = director.heightSource.maxLod;
    var texels = tileSize;

    //maxSinkM: friendly ceiling over the field's actual max (re-bakes rarely re-scale).
    var maxSink = 0;
    for(var i = 0; i < R.sinkM.length; i++) if(R.sinkM[i] > maxSink) maxSink = R.sinkM[i];
    maxSink = Math.max(0.5, Math.ceil(maxSink * 2) / 2);

    var jobs = X.tileJobs(R.worldX, R.worldZ, tileSize, maxLod);
    var wrote = {};
    var chain = Promise.resolve(), count = 0;
    jobs.forEach(function(j){
      chain = chain.then(function(){
        var tile = X.buildTile(R, {
          texels: texels, tileMinX: j.minX, tileMinZ: j.minZ, tileSpan: j.span,
          maxSinkM: maxSink
        });
        if(!tile) return;                              //default open ground → omitted
        (wrote[j.lod] = wrote[j.lod] || []).push([j.x, j.y]);
        var suffix = '/' + j.lod + '/' + j.x + '_' + j.y + '.png';
        return _encodePngRGBA(tile.navmesh, texels, texels)
          .then(function(png){ return postTile(NAVMESH_TILE_PATH + suffix, _bytesToBase64(png)); })
          .then(function(){ count++; });
      });
    });

    return chain.then(function(){
      //Walkable surfaces: metadata rides the manifest, the height grids land in one
      //little-endian Float32 sidecar bin (byteOffset/byteLength per entry).
      var surfMeta = [], surfBufs = [], surfOff = 0;
      var surfs = R.surfaces || [];
      for(var si = 0; si < surfs.length; si++){
        var sp = surfs[si];
        surfMeta.push({
          id: sp.id, kind: sp.kind, tag: sp.tag, traction: sp.traction, flags: sp.flags || 0,
          originX: sp.originX, originZ: sp.originZ, spanX: sp.spanX, spanZ: sp.spanZ,
          w: sp.w, h: sp.h, edges: sp.edges,
          byteOffset: surfOff, byteLength: sp.y.byteLength
        });
        surfBufs.push(sp.y);
        surfOff += sp.y.byteLength;
      }
      var writeSurfaces = surfBufs.length
        ? blobToBase64(new Blob(surfBufs)).then(function(b64){ return postTile(NAVMESH_SURFACES_PATH, b64); })
        : Promise.resolve();

      //The sidecar: everything an avatar system needs to interpret the data, frozen.
      var mats = (director.mapJson && director.mapJson.materials) || [];
      var perMat = {};
      for(var m = 0; m < mats.length; m++){
        if(mats[m] && mats[m].name) perMat[mats[m].name] = MV.resolveMovement(mats[m]);
      }
      var manifest = {
        version: 1,
        contract: 'a-land-avatar-contract/1',
        bounds: { size: [R.worldX, R.worldZ], verticalRange: R.verticalRange },
        tiles: {
          url: 'tiles/navmesh', tileSize: tileSize, maxLod: maxLod,
          channels: { r: 'traction', g: 'slideMagG', b: 'sinkDepth', a: 'zoneFlags' },
          maxSinkM: maxSink,
          zones: ['walk', 'wade', 'swim', 'blocked', 'deepsink'],
          flags: { '8': 'painted', '16': 'path', '32': 'stairs', '64': 'deckAbove' },
          wrote: wrote
        },
        law: {
          referenceProfile: R.refProfile,
          referencePressurePa: MV.REFERENCE_PRESSURE_PA,
          traction: 'clamp01(1 - tan(slope)/muS)',
          slide: 'g*(sin(slope) - muK*cos(slope)) along -grad(h), when positive',
          sink: 'min(sinkDepthM * (massKg*9.81/footAreaM2)/referencePressurePa, maxSinkM)',
          wade: 'waterDepth < 0.55*profile.heightM (past 0.02 m)',
          swim: 'waterDepth >= 0.55*profile.heightM',
          buoyancy: 'mu *= 1 - 0.5*clamp01(depth/(0.55*heightM))',
          drag: 'vEff = v / (1 + drag*sink/0.1)',
          stepUp: 'a surface is reachable when surfaceY <= fromY + profile.stepUpM',
          deepsink: 'sink > 0.12*profile.heightM on standable ground',
          regime: 'slideKind = none | slide | tumble when tan(slope) > tan(50deg) | fall when tan(slope) > tan(75deg); engineered footing (painted/path/stairs) never tumbles'
        },
        movement: { version: MV.VERSION, surfaceTypes: MV.TABLE, materials: perMat },
        surfaces: surfMeta,
        surfacesBin: surfMeta.length ? 'navmesh-surfaces.bin' : null,
        spawns: R.spawns || [],
        stats: R.stats,
        weather: { reserved: true, fields: ['wetness', 'snowCoverM', 'iceFactor'],
                   note: 'contract-only this version — see a-land-avatar-contract §7' }
      };
      return writeSurfaces.then(function(){ return postTile(NAVMESH_JSON_PATH, jsonToBase64(manifest)); });
    }).then(function(){
      //A failure here means the water/navmesh sources never get registered in map.json,
      //so the baked tiles exist on disk but nothing loads them. Say so.
      return loadManifestJson(MAP_URL, 'map.json');
    }).then(function(mapJson){
      if(!mapJson) return count;
      mapJson.sources = mapJson.sources || {};
      mapJson.sources.navmesh = { type: 'navmesh-png', url: 'tiles/navmesh/{lod}/{x}_{y}.png', tileSize: tileSize, maxLod: maxLod };
      mapJson.physics = { url: 'navmesh.json', version: 1 };
      //cleanMapJson strips runtime bookkeeping (materials pick up a _sources cache once
      //their textures resolve, and it has already reached disk) — map.json is a contract.
      return postTile(MAP_PATH, jsonToBase64(window.ALandEditor.cleanMapJson(mapJson))).then(function(){ return count; });
    });
  };

  //--- the terrain's sun self-shadow (schema.js `lighting.horizon`) ------------
  //IT SHIPS AS A RECIPE, NOT AS A FILE. This used to write a 55.6 MB PNG of packed skyline
  //angles — the single largest file in a build, LARGER THAN THE HEIGHT PYRAMID IT IS
  //DERIVED FROM, and re-fetched on every load (serve.py sends `no-store`), leaving the
  //ground unshadowed for the whole download. But the horizon field is a pure function of
  //the heightfield and nothing else, which is exactly what layer-bridge's
  //`_horizonFingerprint` asserts — so the client can just recompute it, and
  //runtime/terrain/HorizonRuntime.js does, in a worker, in ~1.5 s.
  //
  //Measured before deleting the exporter (greenfield, 4096 m world, against the very PNG
  //this function used to write): a rebuild from lod-0 tiles differs by 0.003° mean, from
  //lod-2 tiles by 0.284° mean and ≤0.5 percentage-point of shadow coverage at every sun
  //altitude — invisible under a 0.03 rad penumbra, for 2.5 MB of tiles the streamer largely
  //wants anyway.
  //
  //So what goes in map.json is the PARAMETERS the sweep needs, and nothing else. They are
  //the editor's own `_horizonParams`, so a build reproduces what the Lighting panel
  //previewed. ⚠ This no longer depends on a parked atlas — the descriptor is writable
  //whether or not anyone ever pressed Bake, which is why ⌘B no longer forces a sweep first.
  //
  //Returns Promise<fileCount> (0 or 1) — 1 meaning map.json was rewritten.
  window.ALandEditor.exportHorizonShadow = function(){
    var B = window.ALandEditor;
    var size = B.getWorldSize && B.getWorldSize();
    //Not `P` — that is the module-level projectPath helper, and shadowing it here would be a
    //trap for the next edit that needs a path.
    var par = B._horizonParams || {};
    return loadManifestJson(MAP_URL, 'map.json').then(function(mapJson){
      if(!mapJson) return 0;
      //Rides INSIDE `lighting` rather than as a top-level key: it is an occlusion product of
      //the same family as tiles/light. Written non-destructively — a map with no light bake
      //still gets a horizon, and a light export afterwards must not drop it (exportLightTiles
      //rebuilds `lighting` wholesale, which is why it carries this key forward too).
      mapJson.lighting = mapJson.lighting || { version: 1 };
      var prev = mapJson.lighting.horizon || {};
      mapJson.lighting.horizon = {
        mode: 'runtime',
        //The grid the sweep runs on. Same expression generateHorizonShadow uses, so the
        //shipped sweep and the editor's are the same size over the same world.
        resolution: (par.resolution | 0) ||
                    (B.nativeBakeResolution ? Math.min(1024, B.nativeBakeResolution()) : 1024),
        azimuths: (par.azimuths | 0) || 24,
        //The penumbra half-width is a shader constant, not baked data — it ships so a build
        //looks like the editor did, and can be changed live with no re-bake.
        soft: (par.soft != null) ? par.soft : 0.03,
        //The bake frame IS the world frame; the extent is what maps worldXZ → uv.
        worldX: size ? size[0] : undefined, worldZ: size ? size[1] : undefined
      };
      //Only carried when someone set it deliberately: normally the source lod is DERIVED
      //from `resolution` (HorizonRuntime.pickSourceLod), and pinning it here would freeze a
      //choice that should follow the resolution.
      if(prev.sourceLod != null) mapJson.lighting.horizon.sourceLod = prev.sourceLod;
      return postTile(MAP_PATH, jsonToBase64(window.ALandEditor.cleanMapJson(mapJson)))
        .then(function(){ return 1; });
    });
  };

  //--- lighting tile stack + probes .bin + lights.json (schema.js `lighting`) ---
  //The round-2 light bake is the only baked subsystem whose product never reached disk: it
  //lived in memory, was uploaded straight to the renderer by TerrainDirector.setLightingBake,
  //and died with the tab. LightTileExport has always been able to slice it — it just had no
  //caller. This is that caller.
  //
  //TWO pyramids, ONE index. buildTile returns both payloads or neither (a footprint is either
  //worth storing or it is open-and-unlit), so `wrote` describes both and a listed tile always
  //has exactly two files. Alpha carries skyVis in one and a reserved 255 in the other, so the
  //byte-exact writer is mandatory here for the same reason as water and navmesh.
  //
  //Returns Promise<fileCount>.
  window.ALandEditor.exportLightTiles = function(director){
    var B = window.ALandEditor, park = B._lightingBake, bake = park && park.result;
    var X = window.ALand && ALand.runtime.terrain && ALand.runtime.terrain.LightTileExport;
    //SAY WHY, don't just return 0. refreshLightingForBake resolving true means "there is a
    //bake worth exporting", so arriving here with nothing is a contradiction worth printing —
    //and the parked bake is IN-MEMORY ONLY, so the overwhelmingly common cause is a tab
    //reload between baking the lighting and pressing ⌘B.
    if(!bake || !bake.surface || !X || !director || !director.heightSource){
      console.warn('[a-faraway-land editor] exportLightTiles: nothing to write — ' +
        (!bake ? 'no parked light bake (it lives in memory and dies with the tab: re-bake, then ⌘B in the SAME session)'
         : !bake.surface ? 'the parked bake has no surface field'
         : !X ? 'LightTileExport is not loaded'
         : 'no director/heightSource'));
      return Promise.resolve(0);
    }
    var S = bake.surface;
    var tileSize = director.heightSource.tileSize;
    var maxLod = director.heightSource.maxLod;
    var texels = tileSize;

    //The range the bake itself settled on (LightBake snaps it to a 1-2-5-10 ladder, so it is
    //already stable and re-rounding here would only risk disagreeing with the live texture
    //the editor is displaying from the SAME bake object).
    var range = S.irradianceRange || 64;

    //Enumerate against the SURFACE's own extent, not the map's: if the two ever disagree the
    //tiles would be sampled in one frame and addressed in another, and the error is a silent
    //offset rather than a crash. Water does the same with S.worldX.
    var jobs = X.tileJobs(S.worldX, S.worldZ, tileSize, maxLod);
    var wrote = {};
    var chain = Promise.resolve(), count = 0;
    jobs.forEach(function(j){
      chain = chain.then(function(){
        var tile = X.buildTile(S, {
          texels: texels, tileMinX: j.minX, tileMinZ: j.minZ, tileSpan: j.span,
          irradianceRange: range
        });
        if(!tile) return;                              //open and unlit → omitted
        (wrote[j.lod] = wrote[j.lod] || []).push([j.x, j.y]);
        var suffix = '/' + j.lod + '/' + j.x + '_' + j.y + '.png';
        return _encodePngRGBA(tile.light, texels, texels)
          .then(function(png){ return postTile(LIGHT_TILE_PATH + suffix, _bytesToBase64(png)); })
          .then(function(){ return _encodePngRGBA(tile.gi, texels, texels); })
          .then(function(png){ return postTile(LIGHTGI_TILE_PATH + suffix, _bytesToBase64(png)); })
          .then(function(){ count += 2; });
      });
    });

    return chain.then(function(){
      //Probe volume, in the shipped format: SH-L1 half floats + the terrain layout's column
      //bases (core/lights.encodeProbeFile — the reader decodes with its twin). The manifest
      //it returns is parked for the map.json write below, so the two cannot disagree.
      if(!bake.probes || !bake.probes.length) return null;
      var enc = ALand.core.lights.encodeProbeFile(bake);
      park.probeManifest = enc.manifest;
      var bytes = enc.bytes.byteLength;
      //Say the size out loud. A big world's probe grid can run to tens of MB, and "the dist
      //build is enormous" is a much harder thing to diagnose after the fact than a line here.
      console.log('[a-faraway-land lighting export] probes ' + bake.dims.nx + '×' + bake.dims.ny + '×' + bake.dims.nz +
                  ' · ' + enc.manifest.layout + ' layout · SH-L1 f16 · ' + (bytes / 1048576).toFixed(1) + ' MB');
      if(bytes > 64 * 1048576){
        console.warn('[a-faraway-land lighting export] lighting-probes.bin is ' + (bytes / 1048576).toFixed(0) +
                     ' MB — too big to ship comfortably. Use a coarser bake quality (probe spacing).');
      }
      return blobToBase64(new Blob([enc.bytes])).then(function(b64){ return postTile(LIGHT_PROBES_PATH, b64); });
    }).then(function(){
      //lighting-objects.json — every placed object's OWN sky (LightBake objectSky): three
      //samples up its box, occluded by the terrain and every other object, never by itself.
      //Keyed by instance id; ObjectInstancer packs them per instance. Rounded to 1/1000: it is
      //a smooth occlusion fraction, and 3 decimals keep a 100k-object world's file small.
      var OS = bake.objectSky;
      park.objectSkyManifest = null;
      if(!OS || !OS.ids || !OS.ids.length) return null;
      var byId = {}, n = 0;
      for(var i = 0; i < OS.ids.length; i++){
        if(OS.ids[i] == null) continue;
        byId[OS.ids[i]] = [+OS.vis[i * 3].toFixed(3), +OS.vis[i * 3 + 1].toFixed(3), +OS.vis[i * 3 + 2].toFixed(3),
                           +OS.bottom[i].toFixed(3), +OS.height[i].toFixed(3)];
        n++;
      }
      park.objectSkyManifest = {file: LIGHT_OBJECTS_FILE, count: n, heights: OS.heights, rays: OS.rays};
      return postTile(LIGHT_OBJECTS_PATH, jsonToBase64({version: 1, heights: OS.heights, rays: OS.rays,
        fields: ['skyBottom', 'skyMid', 'skyTop', 'bottomY', 'height'], byId: byId}));
    }).then(function(){
      //lighting-sky.bin — the same sky on a terrain-following grid, for MOVING receivers (an
      //avatar): LightBake.encodeSkyVolume's bytes, read back by ObjectMaterial.setSkyVolume.
      park.skyVolumeManifest = null;
      var LB = ALand.runtime.terrain && ALand.runtime.terrain.LightBake;
      var enc = (LB && LB.encodeSkyVolume) ? LB.encodeSkyVolume(bake.skyVolume) : null;
      if(!enc) return null;
      park.skyVolumeManifest = Object.assign({file: LIGHT_SKY_FILE}, enc.manifest);
      return blobToBase64(new Blob([enc.bytes])).then(function(b64){ return postTile(LIGHT_SKY_PATH, b64); });
    }).then(function(){
      //lights.json — the live/baked split, DECIDED rather than recomputed. A standalone
      //runtime cannot re-derive it: the rule needs the bake's own state (see
      //core/lights.bakeRole), and the op log that would let it re-fold the lights is
      //authoring history we deliberately do not ship. Written from the records the bake
      //actually saw (parked on B._lightingBake.lights), so it can never describe a different
      //world than the tiles beside it.
      var L = ALand.core.lights;
      var src = (park.lights || []), out = [], bakedAway = [];
      for(var i = 0; i < src.length; i++){
        var l = src[i], role = L.bakeRole(l);
        if(role.role === 'skip') continue;
        var isBaked = (role.role === 'baked');
        if(isBaked){ bakedAway.push(l.id); continue; }   //the bake owns it; never instantiate
        var rec = {};
        for(var k in l){ if(k.charAt(0) !== '_') rec[k] = l[k]; }
        //'both' = static point/spot: it stays a live shadow-mapped light, and ONLY its
        //bounce is in the GI tiles. The runtime must not scale it down to compensate.
        rec.bakedBounce = (role.role === 'both');
        out.push(rec);
      }
      var manifest = {
        version: 1,
        bakedAt: park.bakedAt || Date.now(),
        note: 'Instantiate every light in `lights`. Those in `bakedAway` are already in ' +
              'tiles/light-gi and lighting-probes.bin — instantiating one double-counts it. ' +
              'bakedBounce:true means only the INDIRECT half was baked; the direct half is ' +
              'this live light and is not double-counted. Rule: core/lights.bakeRole().',
        lights: out,
        bakedAway: bakedAway
      };
      return postTile(LIGHTS_JSON_PATH, jsonToBase64(manifest)).then(function(){ return manifest; });
    }).then(function(lightsManifest){
      return loadManifestJson(MAP_URL, 'map.json').then(function(mapJson){
        if(!mapJson) return count;
        //Registering the two sources is what makes director._urlForTile('light', …) work,
        //which is the whole reason LightReader can stay URL-agnostic.
        mapJson.sources = mapJson.sources || {};
        mapJson.sources.light   = { type: 'light-png',    url: 'tiles/light/{lod}/{x}_{y}.png',    tileSize: tileSize, maxLod: maxLod };
        mapJson.sources.lightGI = { type: 'light-gi-png', url: 'tiles/light-gi/{lod}/{x}_{y}.png', tileSize: tileSize, maxLod: maxLod };
        //`lighting` is rebuilt wholesale below, which would DROP any sibling key written by a
        //different exporter. The sun self-shadow is one: exportHorizonShadow owns
        //lighting.horizon and runs in its own bake step, so carry it across rather than
        //letting whichever step happens to run last win. (The bake orders horizon after
        //lighting today; this is what makes the order not matter.)
        var keepHorizon = mapJson.lighting && mapJson.lighting.horizon;
        mapJson.lighting = {
          version: 1,
          bakedAt: park.bakedAt || Date.now(),
          //The manifest encodeProbeFile wrote alongside the bytes (fields/dtype/stride/layout/
          //layers/baseOffset) — NESTED bounds, OBJECT dims, see schema.js.
          probes: (park.probeManifest && bake.probes && bake.probes.length)
            ? Object.assign({file: LIGHT_PROBES_FILE}, park.probeManifest) : null,
          tiles: {
            url: 'tiles/light', source: 'light', tileSize: tileSize, maxLod: maxLod,
            channels: { r: 'ao', g: 'bentNormalX', b: 'bentNormalZ', a: 'skyVisibility' },
            missing: 'open', wrote: wrote
          },
          giTiles: {
            url: 'tiles/light-gi', source: 'lightGI', tileSize: tileSize, maxLod: maxLod,
            channels: { rgb: 'irradiance' }, encoding: 'sqrt', irradianceRange: range,
            missing: 'unlit', wrote: wrote          //SAME index — both payloads or neither
          },
          //Per-object sky (lighting-objects.json): objects' sky-light occlusion, from everything
          //but themselves. Absent on a bake that predates it → objects take the terrain skyline.
          objectSky: park.objectSkyManifest || null,
          //The sky volume (lighting-sky.bin) for moving receivers. Absent → they take the terrain skyline.
          skyVolume: park.skyVolumeManifest || null,
          surface: { texels: S.n, extent: [S.worldX, S.worldZ] },
          //Mean linear ground albedo, for objects' analytic sun ground-bounce (see LightBake).
          groundAlbedo: bake.groundAlbedo ? bake.groundAlbedo.map(function(v){ return +v.toFixed(4); }) : null,
          lights: { file: LIGHTS_JSON_FILE, count: lightsManifest ? lightsManifest.lights.length : 0,
                    bakedAway: lightsManifest ? lightsManifest.bakedAway.length : 0 },
          stats: {
            statics: bake.stats.statics, gi: bake.stats.gi, probes: bake.stats.probes,
            peakIrradiance: +(bake.stats.peakIrradiance || 0).toFixed(2),
            quality: bake.stats.quality
          }
        };
        if(keepHorizon) mapJson.lighting.horizon = keepHorizon;
        //The terrain's MEASURED relief, hitchhiking on the one bake that already scans every
        //height texel (LightBake.run). It belongs under `bounds` and not under `lighting`
        //because it describes the WORLD, not this bake: the LOD ladder's altitude term and
        //the compiled build's camera spawn both need "how high is the ground" and were both
        //reading heightEncoding[1] — the storage ceiling, 4000 m over a 70 m hill — for want
        //of anything better. Absent on a world that has never been light-baked, so every
        //consumer must have a fallback.
        if(bake.relief && bake.relief.length === 2 &&
           isFinite(bake.relief[0]) && isFinite(bake.relief[1])){
          mapJson.bounds = mapJson.bounds || {};
          mapJson.bounds.relief = [+bake.relief[0].toFixed(3), +bake.relief[1].toFixed(3)];
        }
        return postTile(MAP_PATH, jsonToBase64(window.ALandEditor.cleanMapJson(mapJson))).then(function(){ return count; });
      });
    });
  };

  //--- the bake's own report card -------------------------------------------------------
  //Every derived subsystem below (sound, water, lighting, navmesh) used to end in a bare
  //`.then(ok, function(){ return count; })`. The intent was right — one failing subsystem
  //must not abandon a bake whose tiles are already on disk — but the effect was that a
  //subsystem which THREW, one which was SKIPPED because the world has no such authoring, and
  //one which ran and wrote ZERO files were all indistinguishable, and ⌘B reported success in
  //every case. That is how a project can carry four days of authoring, report a clean bake,
  //and still ship the flat scaffold.
  //
  //So each step now records what actually happened, and the bake prints a census at the end
  //(the same trick the light bake's per-emitter census uses). Non-aborting, as before.
  //`B._bakeReport` is left behind for the UI and for anyone debugging after the fact.
  function _stepReport(){
    return {steps: [], failed: 0, at: Date.now()};
  }
  //Wrap one subsystem step. `ran` is the refresh's verdict (false = the world has no such
  //authoring); `run` returns the export's file count. Always resolves to `count`.
  //`ran === 'reused'` = the refresh found its parked bake still current and did not re-bake;
  //the census says so, because "compile was quick" and "compile skipped a bake" look the same.
  function _step(rep, name, ran, run, count){
    if(!ran){ rep.steps.push({name: name, status: 'skipped', files: 0}); return Promise.resolve(count); }
    var reused = ran === 'reused', descriptor = ran === 'descriptor';
    return Promise.resolve()
      .then(run)
      .then(function(n){
        n = n | 0;
        rep.steps.push({name: name, status: n > 0 ? 'exported' : 'empty', files: n, reused: reused, descriptor: descriptor});
        //"Ran, and wrote nothing" is the case that used to hide. Say it out loud: it means
        //the refresh claimed there was something to export and the exporter disagreed.
        if(!n) console.warn('[a-faraway-land editor] bake: ' + name + ' ran but exported 0 files — ' +
                            'its source was empty or its guard declined. This world will ship without ' + name + '.');
        return count;
      }, function(e){
        rep.failed++;
        rep.steps.push({name: name, status: 'failed', files: 0, error: String((e && e.message) || e)});
        console.error('[a-faraway-land editor] bake: ' + name + ' FAILED — this world will ship without ' +
                      name + '. The tiles themselves are unaffected.', e);
        return count;
      });
  }

  //The shape every derived subsystem shares: refresh (which decides whether the world has
  //this kind of authoring at all), then export. Either half can throw; a falsy refresh means
  //"nothing to do here", which is legitimate and must read differently from a failure.
  //THE DERIVED SUBSYSTEMS REPORT PROGRESS TOO. After the tiles, the bake runs these one by one —
  //lighting alone can take minutes — and none of them used to tick the bar, so it sat on the last
  //tile phase ("textures", 100%) and read as hung. Each now announces itself as step k of the
  //list, so the bar moves and the label says what is actually running.
  var _DERIVED = ['sound', 'wind', 'water', 'water-sound', 'lighting', 'sunShadow', 'navmesh'];
  var _DERIVED_LABEL = {sound: 'sound', wind: 'wind', water: 'water', 'water-sound': 'water sounds',
                        lighting: 'lighting', sunShadow: 'sun shadows', navmesh: 'navmesh'};
  function _derived(rep, name, refresh, doExport, count){
    var di = _DERIVED.indexOf(name);
    _bakeJob(_DERIVED_LABEL[name] || name, di >= 0 ? di : 0, _DERIVED.length, 'steps');
    return Promise.resolve()
      .then(refresh)
      .then(function(ran){ return _step(rep, name, (ran === 'reused' || ran === 'descriptor') ? ran : !!ran, doExport, count); },
        function(e){
          rep.failed++;
          rep.steps.push({name: name, status: 'failed', files: 0,
                          error: 'refresh: ' + String((e && e.message) || e)});
          console.error('[a-faraway-land editor] bake: ' + name + ' refresh FAILED — shipping without ' +
                        name + '.', e);
          return count;
        });
  }

  //--- BAKE = flatten the composite to tiles (for the runtime) ----------------
  //Export every modified tile across both fields. tile.data is the live composite, so
  //this writes the flattened result the runtime loads. Explicit (⌘B / Bake & Export),
  //never on Save. Clears the dirty sets on success. Returns Promise<count>.
  //--- bake progress ------------------------------------------------------------------------
  //ONE overlay for the whole bake, instead of the fold overlay flashing per tile.
  //
  //B.foldJob is raised by every off-thread replay, which is right when you undo a stroke and
  //wait a moment. A whole-world bake triggers hundreds of them, so the "Rebuilding terrain
  //history…" card appeared and vanished over and over with no denominator — the one moment a
  //user actually needs "how far along am I", and the least informative thing on screen.
  //
  //The overlay prefers B.bakeJob when it is active, so a bake reads as a single labelled bar.
  //`onProgress(done, total, phase)` when the caller has somewhere to SHOW it — the compile
  //popover forwards it into its own bar, and BakePopover uses it directly. Only when nobody
  //is listening does this raise B.bakeJob for the standalone overlay, so a bake never stacks
  //a second card on top of a popover that is already reporting the same thing.
  var _bakeSink = null;
  //`unit` names what done/total count ('tiles' unless said otherwise; 'steps' for the derived
  //subsystems), so a popover can say "3 / 7 steps" instead of calling everything files.
  function _bakeJob(phase, done, total, unit){
    if(_bakeSink){ _bakeSink(done || 0, total || 0, phase, unit || 'tiles'); return; }
    window.ALandEditor.bakeJob = { active: true, phase: phase, done: done || 0, total: total || 0, unit: unit || 'tiles' };
  }
  function _bakeJobEnd(){
    _bakeSink = null;
    window.ALandEditor.bakeJob = null;
    window.ALandEditor.bakeActive = false;
  }
  //Exposed so the long loops below can tick it without threading a callback through each one.
  window.ALandEditor._bakeProgress = _bakeJob;

  window.ALandEditor.bake = function(director, opts){
    if(!director) return Promise.resolve(0);
    _bakeSink = (opts && typeof opts.onProgress === 'function') ? opts.onProgress : null;
    //SEPARATE FROM bakeJob, and that separation is the whole point. bakeJob is only raised
    //when nobody is consuming the progress — so during a compile (which does consume it) it
    //stays null, and anything gating on `bakeJob.active` sees nothing. That is exactly how
    //the fold overlay kept stacking itself on top of the compile popover. This flag says
    //"a bake owns the screen" regardless of who is drawing the bar.
    window.ALandEditor.bakeActive = true;
    _bakeJob('starting', 0, 0);
    //One nonce per bake. Every read-back of a tile this bake just wrote goes through
    //_cacheBust with it, so the pyramid derivations cannot be fed the browser's cached
    //copy of the level they are about to replace.
    _bakeNonce = Date.now();
    var rep = window.ALandEditor._bakeReport = _stepReport();
    //Insolation is a DERIVED field (function of the terrain), so any sculpt/erosion since it
    //was last baked leaves it stale. Refresh + re-fold it BEFORE we snapshot the modified
    //tiles, so the exported splat can never ship a stale sun. No-op when insolation isn't used.
    //A running Solve Water lands its Channels carve first (B.awaitWaterSolve): baked after it,
    //the tiles hold the carve the solve's water stands in.
    var B0 = window.ALandEditor;
    var pre = (B0.awaitWaterSolve ? B0.awaitWaterSolve() : Promise.resolve()).then(function(){
      return B0.refreshInsolationForBake ? B0.refreshInsolationForBake() : false;
    });
    return Promise.resolve(pre)
      //Materials first. Bake is a whole second entry point into "write this project to disk"
      //and it never persisted them, so importing or editing a material and then reaching for
      //Bake & Export instead of Save silently threw the work away — and the bake's own
      //map.json rewrites downstream would then persist the in-memory material objects in
      //whatever half-state they were in.
      .then(function(){
        var B = window.ALandEditor;
        return B.saveMaterials ? B.saveMaterials(director)['catch'](function(err){
          console.warn('[a-faraway-land editor] bake: saveMaterials failed', err);
          return 0;
        }) : 0;
      })
      .then(function(){ return _bakeTiles(director); })
      .then(function(count){
        //Sound is a bake output too: re-derive the acoustic probe field against the
        //just-baked terrain, then write soundscape.json (+ probes .bin) so the runtime's
        //audio artifacts are never stale. Projects with no sound authoring skip all of it.
        var B = window.ALandEditor, hasSound = false;
        var stack = B.layers && B.layers._stack;
        if(stack) stack.layers.forEach(function(l){ if(l.kind === 'sound' || l.kind === 'bed') hasSound = true; });
        if(!hasSound && !(B.sounds && B.sounds.getAssets && B.sounds.getAssets().length)){
          rep.steps.push({name: 'sound', status: 'skipped', files: 0});
          return count;
        }
        //hasSound already decided there IS authoring, so the refresh's own return value is
        //not a verdict here — force `ran` true and let the export report what it wrote.
        return _derived(rep, 'sound',
          function(){
            var ac = B.refreshAcousticsForBake ? B.refreshAcousticsForBake() : null;
            //Resolve to a literal true only AFTER the refresh settles — the export reads the
            //field the refresh just rebuilt, so it must not start early. ('reused' passes through.)
            return Promise.resolve(ac).then(function(r){ return r === 'reused' ? 'reused' : true; });
          },
          function(){ return B.exportSoundscape ? B.exportSoundscape(director) : 0; },
          count);
      })
      .then(function(count){
        //The wind environment: what the wind blows over, baked against the terrain and paint
        //that just settled. Any world with painted materials or swaying objects gets one —
        //it is cheap (a few seconds at most) and it is what lets a BUILD hear the wind
        //without decoding its own splat.
        var B = window.ALandEditor;
        var mats = (director.mapJson && director.mapJson.materials) || [];
        var sways = !!(B.objects && B.objects.getAssets && B.objects.getAssets().some(function(a){ return a && a.config && a.config.wind; }));
        if(!mats.length && !sways){
          rep.steps.push({name: 'wind', status: 'skipped', files: 0});
          return count;
        }
        return _derived(rep, 'wind',
          function(){ return B.refreshWindEnvForBake ? B.refreshWindEnvForBake() : (B.bakeWindEnv ? B.bakeWindEnv() : null); },
          function(){ return B.exportWindEnv ? B.exportWindEnv(director) : 0; },
          count);
      })
      .then(function(count){
        //Water is a derived field too (the terrain just changed under it): re-solve
        //against the freshly baked surface, then write the tile stack + simulation
        //block. Worlds with no water authoring skip everything (refresh returns false).
        var B = window.ALandEditor;
        return _derived(rep, 'water',
          function(){ return B.refreshWaterForBake ? B.refreshWaterForBake() : false; },
          function(){ return B.exportWaterTiles ? B.exportWaterTiles(director) : 0; },
          count);
      })
      .then(function(count){
        //WATER YOU CAN HEAR, right after the water step it reads: the solve that step just
        //parked, reduced to the moving-water cells and falls echo voices. No solve, no step.
        var B = window.ALandEditor;
        return _derived(rep, 'water-sound',
          function(){ return B.bakeWaterEnv ? B.bakeWaterEnv() : null; },
          function(){ return B.exportWaterEnv ? B.exportWaterEnv(director) : 0; },
          count);
      })
      .then(function(count){
        //Lighting after water, before navmesh. It must follow _bakeTiles (the tracer reads
        //the live height composite, so it needs the terrain settled) and it must not displace
        //navmesh from last place. Worlds with no lighting authoring skip everything; a fresh
        //parked bake is REUSED rather than re-traced (refreshLightingForBake explains why).
        var B = window.ALandEditor;
        return _derived(rep, 'lighting',
          function(){ return B.refreshLightingForBake ? B.refreshLightingForBake() : false; },
          function(){ return B.exportLightTiles ? B.exportLightTiles(director) : 0; },
          count);
      })
      .then(function(count){
        //The terrain's SUN SELF-SHADOW, right after lighting: it belongs to the same
        //`lighting` block and writes map.json, so running it adjacent keeps the two map
        //rewrites together.
        //
        //⚠ THE REFRESH IS NOW A PREDICATE, NOT A BAKE. This step used to force a full
        //horizon sweep — seconds on every ⌘B — because the exporter had to have an atlas in
        //memory to pack into a PNG. It ships a descriptor now and the client sweeps for
        //itself, so all that is left to ask is whether this world has terrain at all.
        var B = window.ALandEditor;
        return _derived(rep, 'sunShadow',
          //'descriptor': nothing is baked here — the build sweeps its own atlas at load.
          function(){ return (B.horizonAppliesToBake && B.horizonAppliesToBake()) ? 'descriptor' : false; },
          function(){ return B.exportHorizonShadow ? B.exportHorizonShadow() : 0; },
          count);
      })
      .then(function(count){
        //Navmesh LAST: its zones read the water solve that just refreshed, and its
        //field reads the just-baked terrain — so the avatar contract never ships stale.
        //Bare worlds (no navmesh authoring, no movement overrides, no prior bake) skip.
        var B = window.ALandEditor;
        return _derived(rep, 'navmesh',
          function(){ return B.refreshNavmeshForBake ? B.refreshNavmeshForBake() : false; },
          function(){ return B.exportNavmeshTiles ? B.exportNavmeshTiles(director) : 0; },
          count);
      })
      //The census. ⌘B reporting nothing but a tile count is what let a world ship its
      //flat scaffold while every subsystem quietly declined — so say, every time, which
      //subsystems ran, which were skipped for want of authoring, and which failed.
      .then(function(count){
        rep.tiles = count;
        rep.ms = Date.now() - rep.at;
        var parts = rep.steps.map(function(s){
          return s.name + '=' + s.status + (s.status === 'exported' ? '(' + s.files + ')' : '') +
                 (s.reused ? '[reused bake]' : '') + (s.descriptor ? '[descriptor only]' : '');
        });
        var line = '[a-faraway-land editor] bake: ' + count + ' tiles, ' + rep.ms + 'ms — ' +
                   (parts.length ? parts.join(' ') : 'no derived subsystems');
        if(rep.failed) console.error(line + '  ← ' + rep.failed + ' FAILED');
        else console.info(line);
        _bakeJobEnd();
        return count;
      }, function(err){
        //The overlay covers the app, so it MUST come down on the failure path too — a bake
        //that throws would otherwise leave the editor behind a modal with no way out.
        _bakeJobEnd();
        throw err;
      });
  };

  //Export every affected HEIGHT tile across the whole LOD pyramid. Only LOD 0 is
  //tracked as modified (it's the authoring source), but the disk pyramid must stay
  //on the LOD-coherence invariant (coarse texel == LOD-0 composite at its coincident
  //position) or the runtime — which streams disk tiles raw, no journal — renders a
  //stale far field with hard region edges at every residency boundary. So each
  //modified LOD-0 tile also re-exports its ancestor tile at every coarser lod.
  //Tiles come from B.composeCoherentHeightTile: resident render-cache tiles as-is,
  //anything else fetched pristine + journal + visible bake grids (the stream-in
  //path) — which also fixes never-streamed LOD-0 tiles painted from afar, which the
  //old cached-only export silently skipped.
  function _bakeHeightPyramid(director){
    var B = window.ALandEditor;
    var tileMath = ALand.core.tileMath;
    var mapJson = director.mapJson;
    var maxLod = director.heightSource ? director.heightSource.maxLod : 0;
    var heightIds = director.getModifiedHeightTileIds();
    if(!B.composeCoherentHeightTile || !director.encodeHeightTilePng){
      //Editor booted without the bridge (tests, bare runtime): old cached-only export.
      return saveField(director, heightIds, 'exportHeightTilePng', HEIGHT_PATH)
        .then(function(){ return heightIds.length; });
    }
    //LOD 0 ONLY through the compose. Every coarser level is DERIVED from the level below in
    //_deriveHeightPyramid, and the reason is worth stating because the old code walked every
    //ancestor through this same compose and it looked right:
    //
    //composeCoherentHeightTile's FIRST branch returns the render-cache tile as-is when one is
    //resident. For lod 0 that is correct — it is the authoring surface, the thing the user
    //just painted. For a COARSE tile it means the bake exports whatever the streamer loaded
    //plus whatever the live journal happened to apply, and nothing ever forces that to agree
    //with the lod-0 tiles underneath it. Measured on greenfield: lod 1 (64 tiles, rarely all
    //resident) was a box downsample of lod 0 to within 0.005 m, while lod 4 (ONE tile, always
    //resident) disagreed with its own children by up to 45 m over 71% of its texels. The
    //error rose monotonically with how few tiles a level has, i.e. with how certainly they
    //were resident. On screen that is a 20-40 m cliff along a tile boundary wherever a coarse
    //patch meets a fine one, plus a lit crease from macroNormalBlended mixing two heightmap
    //gradients that disagree by the whole relief.
    //WHOLE-WORLD OPS NEED A WHOLE-WORLD FOLD. The modified set is filled by the compositor,
    //which commits only into RESIDENT tiles — so it records where the camera has been, not
    //where the ops apply. A live noise layer, an erosion bake, a whole-world smooth: all of
    //them cover the map, and every tile the editor never streamed exported as untouched
    //scaffold. Measured on greenfield: the layer stack carried a 36-op noise layer over the
    //whole world and exactly 64 of 256 lod-0 tiles had ANY relief — the 64 that had been
    //resident. The editor was right, the disk was 25% of it.
    //
    //composeCoherentHeightTile already composes a correct NON-resident tile (pristine +
    //journal + the same grid assets _visibleBakeEntries hands the live fold), so the fix is
    //only to ask for every tile rather than the remembered ones.
    var jobs = {};
    var wholeWorld = B.hasWholeWorldTerrainOps && B.hasWholeWorldTerrainOps();
    if(wholeWorld){
      _densePyramidCoords(mapJson, director.heightSource).forEach(function(c){
        if(c[0] !== 0) return;                    //coarser levels are derived, not composed
        jobs[tileMath.tileId(0, c[1], c[2])] = { lod: 0, x: c[1], y: c[2] };
      });
      console.info('[a-faraway-land editor] terrain stack carries whole-world ops (noise/erosion/smooth) — ' +
                   'folding all ' + Object.keys(jobs).length + ' lod-0 tiles, not just the ' +
                   heightIds.length + ' the camera visited');
    } else {
      heightIds.forEach(function(id){
        var c = tileMath.tileIdCoords(id);
        if(c.lod !== 0) return;   //modified set is LOD-0 only; guard against strays
        jobs[id] = { lod: 0, x: c.x, y: c.y };
      });
    }
    var chain = Promise.resolve(), n = 0;
    var jobKeys = Object.keys(jobs), jobDone = 0;
    jobKeys.forEach(function(key){
      var j = jobs[key];
      chain = chain.then(function(){
        _bakeJob('terrain', jobDone++, jobKeys.length);
        //Preserve BEFORE composing: the compose reads tiles/height for a non-resident tile,
        //and this is the last moment those bytes are still the pristine ones.
        return _preservePristineHeight(j.lod, j.x, j.y)
          .then(function(){ return B.composeCoherentHeightTile(j.lod, j.x, j.y); })
          .then(function(tile){
            if(!tile || !tile.data) return;   //unfetchable tile → leave disk as-is
            return director.encodeHeightTilePng(tile)
              .then(blobToBase64)
              .then(function(b64){
                n++;
                return postTile(HEIGHT_PATH + '/' + j.lod + '/' + j.x + '_' + j.y + '.png', b64);
              });
          });
      });
    });
    return chain
      //PRISTINE COARSE FIRST, before the product derive overwrites tiles/height. It reads
      //tiles/height-src, which the lod-0 pass above has just finished filling, and it is the
      //only chance to reconstruct a pristine coarse tile from pristine inputs.
      .then(function(){ return _derivePristineHeightPyramid(director); })
      //Ancestors of what we ACTUALLY wrote, not of what was remembered as modified. With a
      //whole-world fold those differ by the whole map, and passing the old set would leave the
      //pyramid describing 64 tiles of a world whose lod 0 just changed everywhere.
      .then(function(){ return _deriveHeightPyramid(director, Object.keys(jobs).map(Number)); })
      //INDEX LAST, after BOTH phases have recorded their pristine copies. The derive preserves
      //coarse tiles too (see the note there), and saving the index before it ran wrote an index
      //that did not mention them.
      .then(function(nPyr){
        return B.savePristineHeightIndex().then(function(){ return n + nPyr; });
      });
  }

  //--- the height pyramid, derived bottom-up ------------------------------------------------
  //The sibling of _bakeSplatPyramid, and the same invariant: level N is a box downsample of
  //the level N-1 THIS BAKE just wrote, read back off disk so the two cannot drift apart.
  //
  //⚠ decodeHeightmapPng, NOT decodePngRGBA. Height tiles are 24-bit RGB packed and come in
  //BOTH colour types on disk (colorType 2 from the scaffold writer, 6 from the editor's
  //canvas export — measured 192 RGB / 64 RGBA at lod 0 on greenfield). PngDecode accepts
  //colorType 6 ONLY and rejects the rest outright, so using it here would silently skip three
  //quarters of the tiles. The image-decode path handles both.
  //A per-bake nonce, so every read-back inside a pyramid derivation misses the browser cache.
  //⚠ THIS IS LOAD-BEARING, NOT HYGIENE. The pyramid reads level N-1 back off disk immediately
  //after writing it, and decodeHeightmapPng goes through `new Image()` — which serves from the
  //image cache. The coarse tiles are exactly the ones the streamer keeps resident, so they are
  //exactly the ones already cached, and a stale read reproduces the very incoherence this
  //function exists to remove. Measured: without it lod 1-2 came out exact and lod 3-4 still
  //carried 36-40 m errors, the same monotonic-with-coarseness signature as the original bug.
  var _bakeNonce = 0;
  function _cacheBust(url){ return url + (url.indexOf('?') < 0 ? '?' : '&') + 'n=' + _bakeNonce; }

  function _loadHeightTile(lod, x, y){
    return ALand.runtime.streaming.decodeHeightmapPng(
        _cacheBust(U('tiles/height/' + lod + '/' + x + '_' + y + '.png')))
      .then(function(res){
        //Transient: the decoder builds a DataTexture we never render.
        if(res.texture && res.texture.dispose) res.texture.dispose();
        return res;
      }, function(){ return null; });
  }

  //The PRISTINE coarse pyramid, derived from the pristine lod 0 in tiles/height-src.
  //
  //Coarse tiles are pure products now, so "the pristine version of a coarse tile" is exactly a
  //box downsample of the pristine tiles beneath it — and that is computable, which matters
  //because the alternative is not. `_preservePristineHeight` is write-once: it snapshots
  //whatever tiles/height holds at the time. For a coarse tile the derive has already
  //overwritten, that snapshot would capture DERIVED bytes and lock the doubling in permanently.
  //
  //Only fills gaps (hasPristineHeight === null). A tile preserved by an earlier bake keeps the
  //real pre-bake bytes, which are better evidence than anything we can reconstruct — EXCEPT
  //once per project for the repair below.
  //
  //⚠ REPAIR (heightSrcDerive 2, 2026-10-13). Until then loadPristine read ONLY tiles/height-src,
  //but a lod-0 tile no bake ever touched has no sidecar: it is pristine where it already is,
  //in tiles/height (the same rule layer-bridge/boot.js routes stream-in reads by). Those reads
  //failed, the child's quarter of the parent stayed a zero-filled Float32Array — which decodes
  //to the BOTTOM of the height encoding (−200 m on a [−200, 4000] world) — and the result was
  //saved as the coarse tile's pristine copy and marked present. Every coarse tile that
  //straddled edited and untouched ground became a pit; the sea filled them; the editor showed
  //sheer cliffs around every edit after the first Bake / Compile, and kept showing them after
  //a reload (Dante's my-brush-test). Projects baked before the fix carry those copies with
  //index 1, which "only fill gaps" would never revisit — so one pass re-derives EVERY coarse
  //pristine tile from lod 0 and stamps baked.heightSrcDerive. Coarse tiles are pure products of
  //lod 0 (see _deriveHeightPyramid), so the derived copy is exact, not an approximation.
  var HEIGHT_SRC_DERIVE_VERSION = 2;
  function _derivePristineHeightPyramid(director){
    var B = window.ALandEditor;
    var mapJson = director && director.mapJson;
    var src = mapJson && mapJson.sources && mapJson.sources.height;
    var maxLod = (src && src.maxLod) || 0;
    if(maxLod < 1 || !B.hasPristineHeight) return Promise.resolve(0);
    var manifest = B.manifest ? B.manifest() : null;
    var baked = manifest ? (manifest.baked || (manifest.baked = {})) : null;
    var repair = !!baked && (baked.heightSrcDerive | 0) < HEIGHT_SRC_DERIVE_VERSION;

    var need = [];
    _densePyramidCoords(mapJson, src).forEach(function(c){
      if(c[0] < 1) return;
      var known = B.hasPristineHeight(c[0], c[1], c[2]);
      //Repair only re-derives tiles a previous derive could have written (index 1); a recorded
      //false means nothing existed pre-bake, and stays that way.
      if(known === null || (repair && known === true)) need.push({lod: c[0], x: c[1], y: c[2]});
    });
    var stamp = function(n){ if(baked) baked.heightSrcDerive = HEIGHT_SRC_DERIVE_VERSION; return n; };
    if(!need.length) return Promise.resolve(stamp(0));
    console.info('[a-faraway-land editor] ' + (repair
      ? 're-deriving all ' + need.length + ' coarse pristine height tiles (one-time repair of a derive that ' +
        'zero-filled untouched ground — see save.js _derivePristineHeightPyramid)'
      : need.length + ' coarse height tiles have no pristine copy — rebuilding it from the pristine lod 0 ' +
        'so the editor streams them un-doubled'));

    //Read a pristine tile from wherever its pristine bytes live — the SAME rule as stream-in:
    //a sidecar if a bake has recorded the tile, else tiles/height, which no bake has touched.
    //A recorded false (nothing on disk pre-bake) 404s by design and is legitimately absent.
    function loadPristine(lod, x, y){
      var dir = B.hasPristineHeight(lod, x, y) === null ? 'tiles/height/' : 'tiles/height-src/';
      return ALand.runtime.streaming.decodeHeightmapPng(
          _cacheBust(U(dir + lod + '/' + x + '_' + y + '.png')))
        .then(function(res){
          if(res.texture && res.texture.dispose) res.texture.dispose();
          return res;
        }, function(){ return null; });
    }

    var chain = Promise.resolve(), n = 0, prev = null;
    for(var lod = 1; lod <= maxLod; lod++){
      (function(lod){
        var here = {};
        var atLevel = need.filter(function(j){ return j.lod === lod; });
        //Every parent at this level must be built, not just the gaps, because a gap one level
        //up needs ITS children in memory.
        var nx = Math.max(1, Math.ceil(mapJson.bounds.size[0] / (src.tileSize * Math.pow(2, lod))));
        var ny = Math.max(1, Math.ceil(mapJson.bounds.size[1] / (src.tileSize * Math.pow(2, lod))));
        for(var yy = 0; yy < ny; yy++) for(var xx = 0; xx < nx; xx++){
          (function(x, y){
            chain = chain.then(function(){
              var kids = [[0, 0], [1, 0], [0, 1], [1, 1]];
              var base = null;
              return kids.reduce(function(p, q){
                return p.then(function(){
                  var kx = x * 2 + q[0], ky = y * 2 + q[1];
                  var mem = prev && prev[kx + '_' + ky];
                  var got = mem ? Promise.resolve(mem) : loadPristine(lod - 1, kx, ky);
                  return got.then(function(kid){
                    if(!kid || !kid.data) return;
                    if(!base) base = {data: new Float32Array(kid.width * kid.height),
                                      width: kid.width, height: kid.height};
                    //Edge-aligned tent, not the 2x2 box (see mipGenerator.heightmapEdgeQuadrant).
                    var half = ALand.core.mipGenerator.heightmapEdgeQuadrant(kid.data, kid.width, kid.height, q[0], q[1]);
                    var hw = kid.width >> 1, hh = kid.height >> 1;
                    for(var r = 0; r < hh; r++){
                      base.data.set(half.subarray(r * hw, r * hw + hw),
                                    (q[1] * hh + r) * base.width + q[0] * hw);
                    }
                  });
                });
              }, Promise.resolve()).then(function(){
                if(!base) return;
                here[x + '_' + y] = base;
                var wanted = atLevel.some(function(j){ return j.x === x && j.y === y; });
                if(!wanted) return;
                return director.encodeHeightTilePng(base)
                  .then(blobToBase64)
                  .then(function(b64){
                    n++;
                    return postTile(HEIGHTSRC_PATH + '/' + lod + '/' + x + '_' + y + '.png', b64)
                      .then(function(){ B._setPristineHeight(lod, x, y, true); });
                  });
              });
            });
          })(xx, yy);
        }
        chain = chain.then(function(){ prev = here; });
      })(lod);
    }
    return chain.then(function(){ return stamp(n); });
  }

  function _deriveHeightPyramid(director, heightIds){
    var B = window.ALandEditor;
    var mapJson = director && director.mapJson;
    var src = mapJson && mapJson.sources && mapJson.sources.height;
    if(!src || !director.encodeHeightTilePng) return Promise.resolve(0);
    if(!ALand.core.mipGenerator || !ALand.runtime.streaming.decodeHeightmapPng) return Promise.resolve(0);
    var tileMath = ALand.core.tileMath;
    var maxLod = src.maxLod || 0;
    if(maxLod < 1) return Promise.resolve(0);

    //ONE-TIME REPAIR, same rule as the splat pyramid's. The incremental path only revisits
    //ancestors of tiles edited in THIS session, which is right from here on — but every
    //coarse tile a previous bake exported from the render cache is already wrong, and no
    //future edit will visit it. So the first bake after this lands rebuilds the whole
    //pyramid and `heightPyramid: 1` records that it happened.
    //VERSION 3. Both earlier repairs read each level back off disk and got the copy from the
    //bake BEFORE, so correctness crawled up one level per run: v1 fixed lod 1, v2 fixed lod 2
    //and most of 3, and lod 4 was still 38 m out. A project stamped 1 or 2 is repaired-WRONG,
    //not repaired, and has to run again. That is what the version is for.
    //VERSION 5 (2026-09-15). 4 was the same fix as 5 — the 2x2 box sits half a child texel
    //off the edge-aligned tile grid, compounding to metres of height by lod 4 on steep ground
    //— but it POINT-SAMPLED, which aliased jagged ground into a crosshatch of spikes. 5 is
    //the same aligned position with the binomial low pass (mipGenerator.heightmapEdgeQuadrant).
    //A project stamped 3 or 4 runs the full repair once more.
    var full = src.heightPyramid !== 5;
    var perLevel = [];
    for(var l = 0; l <= maxLod; l++) perLevel.push({});
    if(full){
      _densePyramidCoords(mapJson, src).forEach(function(c){
        if(c[0] < 1) return;
        perLevel[c[0]][c[1] + '_' + c[2]] = {x: c[1], y: c[2]};
      });
      console.info('[a-faraway-land editor] height pyramid has never been DERIVED for this project ' +
                   '(coarse tiles came from the render cache) — rebuilding every one, this bake only');
    } else {
      (heightIds || []).forEach(function(id){
        var c = tileMath.tileIdCoords(id);
        if(c.lod !== 0) return;
        for(var lod = 1; lod <= maxLod; lod++){
          perLevel[lod][(c.x >> lod) + '_' + (c.y >> lod)] = {x: c.x >> lod, y: c.y >> lod};
        }
      });
    }

    //DERIVED LEVELS ARE HELD IN MEMORY AND HANDED STRAIGHT TO THE NEXT LEVEL. The first cut
    //wrote each level and read it back off disk, which was wrong three ways at once: the
    //browser's image cache served the copy from BEFORE this bake (that is what the nonce
    //below is still guarding for lod 0), the read raced the write it had just awaited, and a
    //child that failed to load left its quadrant silently stale. The symptom was correctness
    //propagating exactly ONE LEVEL PER BAKE — lod 1 right after the first run, lods 1-2 after
    //the second, lods 1-3 after the third — because each level was derived from the previous
    //bake's version of the level below. Keeping the bytes we just computed removes the whole
    //class: only lod 1 ever reads from disk, and only lod 0, which the compose path wrote.
    var chain = Promise.resolve(), n = 0, failedKids = 0;
    var derDone = 0, derTotal = 0;
    for(var dl = 1; dl <= maxLod; dl++) derTotal += Object.keys(perLevel[dl]).length;
    var prev = null;                 //lod-1 tiles from THIS bake, keyed 'x_y'
    for(var lod = 1; lod <= maxLod; lod++){
      (function(lod){
        var here = {};
        Object.keys(perLevel[lod]).forEach(function(k){
          var j = perLevel[lod][k];
          chain = chain.then(function(){
            _bakeJob('height pyramid', derDone++, derTotal);
            //PRESERVE THE PRISTINE COPY FIRST, exactly as the lod-0 path does, and for a
            //reason that has nothing to do with this function's own reads.
            //
            //The editor is not the runtime: every height tile that streams in gets the layer
            //stack's journal re-applied on top, because the op log is the authoring truth. So
            //the moment a bake writes composited heights into tiles/height, streaming from
            //there means baked + journal — every edited region at DOUBLE its intended height.
            //`_urlForTile` guards against that by routing height reads to tiles/height-src,
            //but ONLY for tiles that have a recorded pristine entry; `null` means "no bake has
            //touched this, tiles/height is still pristine" and reads straight through.
            //
            //The old code walked every ancestor through the compose path and preserved each
            //one. Moving the coarse levels onto this derive dropped that, so lods 1..maxLod
            //had no entry, fell through to tiles/height — which this function had just
            //overwritten with derived data — and came back doubled in the EDITOR while the
            //exported build stayed correct.
            return _preservePristineHeight(lod, j.x, j.y).then(function(){
              return _loadHeightTile(lod, j.x, j.y);
            }).then(function(base){
              if(!base || !base.data) return;
              var kids = [[0, 0], [1, 0], [0, 1], [1, 1]];
              return kids.reduce(function(p, q){
                return p.then(function(){
                  var kx = j.x * 2 + q[0], ky = j.y * 2 + q[1];
                  //In-memory first — that is the copy this bake just derived.
                  var mem = prev && prev[kx + '_' + ky];
                  var got = mem ? Promise.resolve(mem) : _loadHeightTile(lod - 1, kx, ky);
                  return got.then(function(kid){
                    if(!kid || !kid.data){
                      //LOUD. A silently skipped child leaves a whole quadrant of the parent
                      //holding the previous bake's heights, which is a cliff on a tile edge.
                      failedKids++;
                      console.warn('[a-faraway-land editor] height pyramid: child lod' + (lod - 1) +
                                   ' ' + kx + '_' + ky + ' could not be read; quadrant of lod' +
                                   lod + ' ' + j.x + '_' + j.y + ' keeps its previous heights');
                      return;
                    }
                    //Edge-aligned tent, not the 2x2 box (see mipGenerator.heightmapEdgeQuadrant).
                    var half = ALand.core.mipGenerator.heightmapEdgeQuadrant(kid.data, kid.width, kid.height, q[0], q[1]);
                    var hw = kid.width >> 1, hh = kid.height >> 1;
                    var ox = q[0] * hw, oy = q[1] * hh;
                    for(var yy = 0; yy < hh; yy++){
                      base.data.set(half.subarray(yy * hw, yy * hw + hw),
                                    (oy + yy) * base.width + ox);
                    }
                  });
                });
              }, Promise.resolve()).then(function(){
                here[j.x + '_' + j.y] = {data: base.data, width: base.width, height: base.height};
                return director.encodeHeightTilePng(
                    {data: base.data, width: base.width, height: base.height})
                  .then(blobToBase64)
                  .then(function(b64){
                    n++;
                    return postTile(HEIGHT_PATH + '/' + lod + '/' + j.x + '_' + j.y + '.png', b64);
                  });
              });
            });
          });
        });
        //Runs after every job queued for this level, so `here` is complete before the next
        //level starts consuming it.
        chain = chain.then(function(){ prev = here; });
      })(lod);
    }
    return chain.then(function(){
      if(n) console.info('[a-faraway-land editor] height pyramid: derived ' + n + ' coarse tiles from lod 0' +
                         (full ? ' (one-time full repair)' : '') +
                         (failedKids ? '  ⚠ ' + failedKids + ' child tiles unreadable' : ''));
      if(full && n){
        src.heightPyramid = 5;
        if(B.writeMapJson) return B.writeMapJson(director).then(function(){ return n; });
      }
      return n;
    });
  }

  //Copy a height tile's CURRENT disk bytes aside, once, before the bake overwrites them.
  //A tile with nothing on disk records a 0 so we never probe it again — and so the
  //compose knows to fall through to tiles/height rather than 404 on a sidecar.
  function _preservePristineHeight(lod, x, y){
    //`B` is per-function throughout this file — there is no module-scope binding. Omitting it
    //here threw a ReferenceError on the FIRST tile of every bake, which rejected the whole
    //_bakeHeightPyramid chain and with it Bake & Export: no tiles, and none of the derived
    //subsystems (sound/water/lighting/navmesh) that run after it. That is the real reason a
    //project could carry days of authoring and still ship the flat scaffold.
    var B = window.ALandEditor;
    var rel = lod + '/' + x + '_' + y + '.png';
    if(B.hasPristineHeight(lod, x, y) !== null) return Promise.resolve();
    return fetch(U('tiles/height/' + rel))
      .then(function(r){
        if(!r.ok){ B._setPristineHeight(lod, x, y, false); return; }
        return r.blob().then(blobToBase64).then(function(b64){
          return postTile(HEIGHTSRC_PATH + '/' + rel, b64)
            .then(function(){ B._setPristineHeight(lod, x, y, true); });
        });
      }, function(){ B._setPristineHeight(lod, x, y, false); });
  }

  //The four splat halves, in the order they must be written. All four move together.
  //
  //`half` names the director cache to pull RAW BYTES from; the encoding happens HERE, through
  //_encodePngRGBA. These used to call director.exportSplat*TilePng, which encoded via a 2D
  //canvas — and a canvas premultiplies, so every texel whose alpha WEIGHT was 0 was written as
  //(0,0,0,0). That is the same trap _encodePngRGBA was written for (see the water-tile note
  //above); the splat halves were simply never migrated onto it.
  var SPLAT_HALVES = [
    { ids: 'getModifiedSplatTileIds',      clear: 'clearModifiedSplatTiles',      half: 'splat',      path: SPLAT_PATH },
    { ids: 'getModifiedSplat2TileIds',     clear: 'clearModifiedSplat2Tiles',     half: 'splat2',     path: SPLAT2_PATH },
    { ids: 'getModifiedSplatIdxTileIds',   clear: 'clearModifiedSplatIdxTiles',   half: 'splatIdx',   path: SPLATIDX_PATH },
    { ids: 'getModifiedSplatIdx2TileIds',  clear: 'clearModifiedSplatIdx2Tiles',  half: 'splatIdx2',  path: SPLATIDX2_PATH }
  ];

  //saveField's sibling for the splat halves: bytes from the director, PNG from _encodePngRGBA.
  function saveSplatHalf(director, ids, half, basePath){
    var chain = Promise.resolve();
    ids.forEach(function(id){
      chain = chain.then(function(){
        var coords = director.getTileCoords(id);
        if(!coords) return;
        var b = director.splatHalfBytes(half, id);
        return _encodePngRGBA(b.data, b.width, b.height)
          .then(function(png){
            return postTile(basePath + '/' + coords.lod + '/' + coords.x + '_' + coords.y + '.png',
                            _bytesToBase64(png));
          });
      });
    });
    return chain.then(function(){ return ids.length; });
  }

  function _splatHalfIds(director){
    return SPLAT_HALVES.map(function(h){ return director[h.ids] ? director[h.ids]() : []; });
  }

  //--- the splat pyramid ------------------------------------------------------------------
  //THE SAME INVARIANT _bakeHeightPyramid EXISTS FOR, and for years only height honoured it.
  //The modified set is LOD-0 only (that is where painting lands), and saveSplatHalf wrote
  //exactly that set — so tiles/splat* above lod 0 kept whatever the project was scaffolded
  //with. Measured on greenfield: 245,181 non-grass texels at lod 0 and EXACTLY ZERO at every
  //coarser lod, in a world with a road, rock banks and two dirts. Since lod-0 tiles only
  //stream near the camera, every material but the first vanished at range and the far field
  //was one flat green — which reads as "the splat map is broken at distance" and is really
  //"there is no splat map at distance".
  //
  //Built bottom-up from what is ON DISK, one level at a time, so level N is always derived
  //from the level N-1 this same bake just wrote. That is what makes it coherent by
  //construction rather than by two producers agreeing.
  //
  //mipGenerator.splatSlots is the merge — NOT a per-channel average. Slot 2 of one texel and
  //slot 2 of its neighbour are routinely different materials, and the mean of two ids is an
  //unrelated third material. It merges by id, keeps the 8 strongest, renormalizes to 255, and
  //reduces to exactly a box average where the four children agree (which is what keeps a
  //uniform region byte-stable across lods).
  var SPLAT_URLS = {splat: 'tiles/splat', splat2: 'tiles/splat2',
                    splatIdx: 'tiles/splat-idx', splatIdx2: 'tiles/splat-idx2'};
  var SPLAT_WRITE = {splat: SPLAT_PATH, splat2: SPLAT2_PATH,
                     splatIdx: SPLATIDX_PATH, splatIdx2: SPLATIDX2_PATH};

  //One tile's four halves as raw RGBA, or null when any half is missing from disk.
  function _fetchSplatHalves(lod, x, y){
    var dec = ALand.runtime.streaming && ALand.runtime.streaming.decodePngRGBA;
    if(!dec) return Promise.resolve(null);
    var rel = '/' + lod + '/' + x + '_' + y + '.png';
    var names = ['splat', 'splat2', 'splatIdx', 'splatIdx2'];
    return Promise.all(names.map(function(nm){
      //Same nonce, same reason as _loadHeightTile: this reads back a level written moments
      //ago, and a cached hit silently derives the next level from stale bytes.
      return fetch(_cacheBust(U(SPLAT_URLS[nm] + rel)))
        .then(function(r){ return r.ok ? r.arrayBuffer() : null; })
        .then(function(buf){ return buf ? dec(new Uint8Array(buf)) : null; })
        ['catch'](function(){ return null; });
    })).then(function(p){
      if(!p[0] || !p[1] || !p[2] || !p[3]) return null;
      return {splat: p[0].data, splat2: p[1].data, idx: p[2].data, idx2: p[3].data,
              w: p[0].w, h: p[0].h};
    });
  }

  //`halfIds` is the SAME set saveSplatHalf just wrote, passed in rather than re-read: the
  //four halves are tracked separately and a tile can be dirty in one and not another, so the
  //ancestors to refine are the UNION. Re-reading here would also race the clear below.
  //`forceFull` when the whole-world texture pass just rewrote every lod-0 tile — the ancestors
  //of the remembered dirty set would then describe a fraction of a world that changed
  //everywhere, which is exactly how the height pyramid went stale.
  function _bakeSplatPyramid(director, halfIds, forceFull){
    //`B` is per-function throughout this file — there is NO module-scope binding. Omitting it
    //is what threw on the first tile of every bake once before (see _preservePristineHeight).
    var B = window.ALandEditor;
    var mapJson = director && director.mapJson;
    var s = mapJson && mapJson.sources && mapJson.sources.splat;
    if(!s || !ALand.core.mipGenerator || !ALand.core.mipGenerator.splatSlots) return Promise.resolve(0);
    var tileMath = ALand.core.tileMath;
    var maxLod = s.maxLod || 0;
    if(maxLod < 1) return Promise.resolve(0);

    //Which ancestors are affected, per level. Deduped — four siblings share one parent.
    var perLevel = [];
    for(var l = 0; l <= maxLod; l++) perLevel.push({});

    //ONE-TIME REPAIR, the same shape as _bakeSplatBaseline's format upgrade. The incremental
    //path below only touches ancestors of tiles painted in THIS session, which is right from
    //here on — but every project authored before this function existed has a pyramid that was
    //never built ONCE, and no future edit will ever visit those ancestors. So the first bake
    //after the upgrade rebuilds the whole pyramid, and `splatPyramid: 1` in map.json records
    //that it happened. Measured on greenfield: without this, one ⌘B repaired 4 of 64 lod-1
    //tiles (the session's own edits) and left the other 60 as scaffold grass.
    var full = forceFull || s.splatPyramid !== 1;
    if(full){
      _densePyramidCoords(mapJson, s).forEach(function(c){
        if(c[0] < 1) return;                     //lod 0 is the source, never derived
        perLevel[c[0]][c[1] + '_' + c[2]] = {x: c[1], y: c[2]};
      });
      console.info('[a-faraway-land editor] splat pyramid has never been built for this project — ' +
                   'rebuilding every coarse tile once (this bake only)');
    } else {
      var seen = {};
      (halfIds || []).forEach(function(ids){
        (ids || []).forEach(function(id){
          if(seen[id]) return;
          seen[id] = 1;
          var c = tileMath.tileIdCoords(id);
          if(c.lod !== 0) return;                //modified set is LOD-0 only
          for(var lod = 1; lod <= maxLod; lod++){
            perLevel[lod][(c.x >> lod) + '_' + (c.y >> lod)] = {x: c.x >> lod, y: c.y >> lod};
          }
        });
      });
    }

    var chain = Promise.resolve(), n = 0;
    for(var lod = 1; lod <= maxLod; lod++){
      (function(lod){
        var jobs = Object.keys(perLevel[lod]).map(function(k){ return perLevel[lod][k]; });
        jobs.forEach(function(j){
          chain = chain.then(function(){
            //Start from the parent already on disk, so a quadrant whose child could not be
            //read keeps what it had instead of being zeroed — the same rule
            //SplatGPU.downsampleChildrenInto follows for its resident-children sharpen.
            return _fetchSplatHalves(lod, j.x, j.y).then(function(base){
              if(!base) return;                  //no parent on disk at all → nothing to refine
              var kids = [[0, 0], [1, 0], [0, 1], [1, 1]];
              return kids.reduce(function(p, q){
                return p.then(function(){
                  return _fetchSplatHalves(lod - 1, j.x * 2 + q[0], j.y * 2 + q[1])
                    .then(function(kid){
                      if(!kid) return;            //missing child → quadrant keeps the parent's
                      var d = ALand.core.mipGenerator.splatSlots(
                        {splat: kid.splat, splat2: kid.splat2, idx: kid.idx, idx2: kid.idx2},
                        kid.w, kid.h);
                      var hw = kid.w >> 1, hh = kid.h >> 1;
                      var ox = q[0] * hw, oy = q[1] * hh;
                      //Blit the half-res child into its quadrant of the parent.
                      for(var yy = 0; yy < hh; yy++){
                        var so = (yy * hw) * 4, dof = ((oy + yy) * base.w + ox) * 4, len = hw * 4;
                        base.splat.set(d.splat.subarray(so, so + len), dof);
                        base.splat2.set(d.splat2.subarray(so, so + len), dof);
                        base.idx.set(d.idx.subarray(so, so + len), dof);
                        base.idx2.set(d.idx2.subarray(so, so + len), dof);
                      }
                    });
                });
              }, Promise.resolve()).then(function(){
                //Byte-exact writer, never a canvas: alpha is a WEIGHT in this format and a
                //canvas round trip premultiplies (the trap that flattened 65475 of 65536
                //texels the first time these tiles shipped).
                var out = [['splat', base.splat], ['splat2', base.splat2],
                           ['splatIdx', base.idx], ['splatIdx2', base.idx2]];
                return out.reduce(function(p, o){
                  return p.then(function(){
                    return _encodePngRGBA(o[1], base.w, base.h).then(function(png){
                      n++;
                      return postTile(SPLAT_WRITE[o[0]] + '/' + lod + '/' + j.x + '_' + j.y + '.png',
                                      _bytesToBase64(png));
                    });
                  });
                }, Promise.resolve());
              });
            });
          });
        });
      })(lod);
    }
    return chain.then(function(){
      if(n) console.info('[a-faraway-land editor] splat pyramid: rebuilt ' + n + ' coarse tiles from lod 0' +
                         (full ? ' (one-time full repair)' : ''));
      //Stamp only after the writes actually landed, so an interrupted repair runs again
      //rather than recording a rebuild that never finished.
      if(full && n){
        s.splatPyramid = 1;
        if(B.writeMapJson) return B.writeMapJson(director).then(function(){ return n; });
      }
      return n;
    });
  }

  //--- whole-world texture fold -------------------------------------------------------------
  //Approach: WALK THE WORLD THROUGH THE CACHE. A procedural texture layer (slope/height mask,
  //fill, routes) covers the map, but TextureCompositor authors by walking splatCache.map, so
  //it only ever reached tiles the camera had visited. Measured on greenfield: a Rock layer
  //masked to slope >= 24 degrees stopped dead at the boundary of the visited region, in a
  //world whose terrain now covers all of it.
  //
  //Rather than write a second fold that can composeCoherentSplatTile from disk, this makes
  //each tile RESIDENT and drives the real compositor. Slower — every tile streams — but it
  //cannot disagree with what the editor shows, and two producers of the same bytes disagreeing
  //is the failure this codebase keeps repeating (splatSlots vs DOWN_FRAG, live fold vs bake).
  //
  //Batched because the caches hold 192 entries and the exports must happen while the tiles are
  //still resident: splatHalfBytes THROWS on a tile that has been evicted.
  var TEXFOLD_BATCH = 32;

  function _bakeTextureWholeWorld(director){
    var B = window.ALandEditor;
    var mapJson = director && director.mapJson;
    var src = mapJson && mapJson.sources && mapJson.sources.splat;
    if(!src) return Promise.resolve(0);
    if(!B.hasWholeWorldTextureOps || !B.hasWholeWorldTextureOps()) return Promise.resolve(0);
    if(!B.ensureTilesResident || !B.refoldTextureTiles) return Promise.resolve(0);

    var tileMath = ALand.core.tileMath;
    var all = [];
    _densePyramidCoords(mapJson, src).forEach(function(c){
      if(c[0] !== 0) return;                       //coarse levels come from the pyramid derive
      all.push(tileMath.tileId(0, c[1], c[2]));
    });
    if(!all.length) return Promise.resolve(0);
    console.info('[a-faraway-land editor] texture stack carries whole-world ops (procedural mask / fill / ' +
                 'routes) — folding all ' + all.length + ' lod-0 tiles through the compositor');

    var chain = Promise.resolve(), wrote = 0, batches = 0;
    for(var i = 0; i < all.length; i += TEXFOLD_BATCH){
      (function(batch){
        chain = chain.then(function(){
          _bakeJob('textures', batches * TEXFOLD_BATCH, all.length);
          return B.ensureTilesResident(batch).then(function(){
            B.refoldTextureTiles(batch);
            //Export NOW, while they are still resident. Everything the fold authored lives in
            //the cache and nowhere else until this runs.
            var jobs = Promise.resolve();
            SPLAT_HALVES.forEach(function(h){
              jobs = jobs.then(function(){
                //Only ids the fold could actually author — a tile that never became resident
                //would throw in splatHalfBytes.
                var ok = batch.filter(function(id){
                  try { director.splatHalfBytes(h.half, id); return true; }
                  catch(e){ return false; }
                });
                return saveSplatHalf(director, ok, h.half, h.path).then(function(n){ wrote += n; });
              });
            });
            return jobs.then(function(){ batches++; });
          });
        });
      })(all.slice(i, i + TEXFOLD_BATCH));
    }
    return chain.then(function(){
      console.info('[a-faraway-land editor] whole-world texture fold: ' + wrote + ' half-tiles written across ' +
                   batches + ' batches');
      return wrote;
    });
  }

  function _bakeTiles(director){
    var B = window.ALandEditor;
    var halfIds = _splatHalfIds(director);
    //⚠ EVERY HEIGHT TILE THAT STREAMS IN DURING THIS IS SUSPECT. tiles/height is being
    //overwritten with the bake's output while the pristine index that would redirect reads to
    //tiles/height-src is only written at the end — so a tile fetched meanwhile arrives holding
    //the edits and then gets the journal and the carve grids applied on top of them. The flag
    //stops those tiles being stamped as pristine-sourced, and the sweep below re-sources exactly
    //them (idempotent, and a no-op when nothing streamed).
    B._heightBakeInFlight = true;
    return _bakeHeightPyramid(director)['catch'](function(err){
        B._heightBakeInFlight = false;      //a failed bake must not leave every tile unstamped
        throw err;
      })
      .then(function(nHeight){
        B._heightBakeInFlight = false;
        return (B._repristineHeightTiles ? B._repristineHeightTiles() : Promise.resolve(0))
          ['catch'](function(err){
            console.warn('[a-faraway-land editor] post-bake re-source failed — tiles that streamed in ' +
                         'during the bake may render at double height until reload:', err);
            return 0;
          })
          .then(function(){ return nHeight; });
      })
      .then(function(nHeight){
        //Baseline FIRST, so the per-tile writes below land on top of it with the real
        //per-texel ids rather than being flattened by the constant fill.
        return _bakeSplatBaseline(director).then(function(nBase){
          var chain = Promise.resolve();
          SPLAT_HALVES.forEach(function(h, i){
            chain = chain.then(function(){ return saveSplatHalf(director, halfIds[i], h.half, h.path); });
          });
          //Then the whole-world pass, if any texture layer's coverage is procedural. It runs
          //AFTER the dirty-tile writes above (those are already correct and cheap) and BEFORE
          //the pyramid, which reads lod 0 back off disk and must see the final bytes.
          return chain.then(function(){ return _bakeTextureWholeWorld(director); })
            .then(function(nWorld){
              return _bakeSplatPyramid(director, halfIds, nWorld > 0)
                .then(function(nPyr){
                  director.clearModifiedHeightTiles();
                  SPLAT_HALVES.forEach(function(h){ if(director[h.clear]) director[h.clear](); });
                  return halfIds.reduce(function(a, ids){ return a + ids.length; },
                                        nHeight + nBase + nWorld + nPyr);
                });
            });
        });
      });
  };

  //One-time upgrade: give a project written before per-texel material ids a COMPLETE index
  //pyramid, then declare the sources in map.json.
  //
  //Why a full sweep rather than just registering the sources: splat/splatIdx are DENSE
  //pyramids — every tile must exist, and the incremental save above only writes tiles the
  //user touched. Registering a source whose tiles are mostly absent would 404 the streamer
  //across the whole world.
  //
  //Why it's cheap: on a legacy project every untouched texel's ids are the SAME — the
  //whole-world layers[0].channelMap. So the baseline is one constant image per half,
  //encoded once and POSTed to every tile coordinate. The modified-tile writes then land on
  //top with the real per-texel ids. Same trick covers a 4-material map that never had a
  //splat2 half (its upper slots are all empty).
  //Through _encodePngRGBA, NOT a canvas. These bytes are material ids and weights: a baseline
  //of [id0,id1,id2,id3] whose fourth entry is 0 — which is the common case, an empty upper
  //slot — would come back (0,0,0,0) from a premultiplied canvas and take the other three ids
  //with it.
  function _splatBaselinePng(bytes4, tileSize){
    var px = new Uint8Array(tileSize * tileSize * 4);
    for(var i = 0; i < px.length; i += 4){
      px[i] = bytes4[0]; px[i+1] = bytes4[1]; px[i+2] = bytes4[2]; px[i+3] = bytes4[3];
    }
    return _encodePngRGBA(px, tileSize, tileSize).then(_bytesToBase64);
  }

  //Every (lod, x, y) of a dense pyramid — the same enumeration compile.js uses to plan a
  //dist build, so the two agree on what "complete" means.
  function _densePyramidCoords(mapJson, src){
    var size = mapJson.bounds.size, out = [];
    for(var lod = 0; lod <= src.maxLod; lod++){
      var span = src.tileSize * Math.pow(2, lod);
      var nx = Math.max(1, Math.ceil(size[0] / span));
      var ny = Math.max(1, Math.ceil(size[1] / span));
      for(var y = 0; y < ny; y++) for(var x = 0; x < nx; x++) out.push([lod, x, y]);
    }
    return out;
  }

  function _bakeSplatBaseline(director){
    var mapJson = director && director.mapJson;
    if(!mapJson || !mapJson.sources || !mapJson.sources.splat) return Promise.resolve(0);
    var s = mapJson.sources.splat;
    var ids = director._legacyIds;   //null once the project already has per-texel ids
    var missing = [];
    if(!mapJson.sources.splat2){
      missing.push({ name: 'splat2', path: SPLAT2_PATH, url: 'tiles/splat2/{lod}/{x}_{y}.png',
                     bytes: [0, 0, 0, 0] });
    }
    if(!mapJson.sources.splatIdx){
      missing.push({ name: 'splatIdx', path: SPLATIDX_PATH, url: 'tiles/splat-idx/{lod}/{x}_{y}.png',
                     bytes: ids ? [ids[0], ids[1], ids[2], ids[3]] : [255, 255, 255, 255] });
      missing.push({ name: 'splatIdx2', path: SPLATIDX2_PATH, url: 'tiles/splat-idx2/{lod}/{x}_{y}.png',
                     bytes: ids ? [ids[4], ids[5], ids[6], ids[7]] : [255, 255, 255, 255] });
    }
    if(!missing.length) return Promise.resolve(0);

    var coords = _densePyramidCoords(mapJson, s);
    console.info('[a-faraway-land] upgrading splat format: writing ' + (missing.length * coords.length) +
                 ' baseline tiles for ' + missing.map(function(m){ return m.name; }).join(', '));
    var chain = Promise.resolve(), n = 0;
    missing.forEach(function(m){
      chain = chain.then(function(){
        return _splatBaselinePng(m.bytes, s.tileSize).then(function(b64){
          var c2 = Promise.resolve();
          coords.forEach(function(c){
            c2 = c2.then(function(){
              n++;
              return postTile(m.path + '/' + c[0] + '/' + c[1] + '_' + c[2] + '.png', b64);
            });
          });
          return c2;
        });
      });
    });
    return chain.then(function(){
      missing.forEach(function(m){
        mapJson.sources[m.name] = { type: 'splatmap-rgba', url: m.url,
                                    tileSize: s.tileSize, maxLod: s.maxLod };
      });
      director.splat2Source   = mapJson.sources.splat2;
      director.splatIdxSource = mapJson.sources.splatIdx;
      director.splatIdx2Source = mapJson.sources.splatIdx2;
      //Per-texel ids now exist for every tile, so the whole-world fallback must stop
      //applying — otherwise a tile streaming in would read the old global mapping over
      //weights that no longer mean the same thing.
      director._legacyIds = null;
      return n;
    });
  }

  //Count of unbaked tiles, for status display.
  //Materials whose atlas bytes have been re-authored since the last save. Counted alongside
  //the tiles because a material edit IS unsaved work — it just doesn't touch a tile, so the
  //status UI used to show a clean project while an import sat only in browser memory.
  window.ALandEditor.dirtyMaterialCount = function(director){
    var lib = director && director.materialLibrary;
    if(!lib || !lib.materials) return 0;
    var n = 0;
    lib.materials.forEach(function(m){ if(m && m._texDirty) n++; });
    return n;
  };

  window.ALandEditor.dirtyCount = function(director){
    if(!director) return 0;
    return _splatHalfIds(director).reduce(function(a, ids){ return a + ids.length; },
                                          director.getModifiedHeightTileIds().length) +
           window.ALandEditor.dirtyMaterialCount(director);
  };

  //Shared with other bridge files that need to write a single JSON file through the
  //same dev-server endpoint (e.g. Project Properties patching map.json's bounds).
  window.ALandEditor._postFile = postTile;
  window.ALandEditor._jsonToBase64 = jsonToBase64;
  //The byte-exact data-tile writer, for bridge code that rewrites tiles outside a save (the
  //material-delete id sweep). A canvas encode premultiplies and wipes RGB wherever alpha is 0.
  window.ALandEditor._encodePngRGBA = _encodePngRGBA;
  window.ALandEditor._bytesToBase64 = _bytesToBase64;
})();
