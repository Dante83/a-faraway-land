//save — write modified tiles back to disk through the Vite dev-server endpoint.
//
//Same shape as the Phase E.1 saver, generalized over both fields: height tiles
//(24-bit RGB PNG) and splat tiles (RGBA PNG). Each modified LOD-0 tile is exported
//to a Blob by the director, base64-encoded, and POSTed to /editor-api/write-file,
//which writes it under the project root (see editor/vite.config.js). Electron
//(Phase F) swaps the POST for IPC; nothing else changes.

window.ALandEditor = window.ALandEditor || {};

(function(){
  var HEIGHT_PATH = 'examples/test-world/tiles/height';
  var SPLAT_PATH  = 'examples/test-world/tiles/splat';
  var SPLAT2_PATH = 'examples/test-world/tiles/splat2';
  var LAYERS_PATH = 'examples/test-world/layers.json';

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

  function postTile(path, base64){
    return fetch('/editor-api/write-file', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({path: path, base64: base64})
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

  //--- SAVE = project file (non-destructive) ---------------------------------
  //Save writes the LAYER PROJECT only: the full stack (groups, layers, settings) and
  //every layer's op log. It does NOT bake tiles — the on-disk height/splat tiles stay
  //pristine, and reopening replays the ops onto them (see layer-bridge). Baking is a
  //separate, explicit step (below). Returns Promise<1> (one project file written).
  window.ALandEditor.save = function(director){
    var B = window.ALandEditor;
    if(!B.layers || !B.layers.serialize) return Promise.resolve(0);
    return postTile(LAYERS_PATH, jsonToBase64(B.layers.serialize()))
      .then(function(){ return B.saveObjects ? B.saveObjects() : 0; })
      .then(function(){ return B.saveSounds ? B.saveSounds() : 0; })
      .then(function(){ return window.ALandEditor.saveGridAssets ? window.ALandEditor.saveGridAssets() : 0; })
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
  var ASSETS_DIR = 'examples/test-world/assets';
  var ASSETS_MANIFEST = 'examples/test-world/assets.json';

  //Every asset id referenced by any op in the layer stack.
  function _referencedAssetIds(B){
    var ids = {}, stack = B.layers && B.layers._stack;
    if(!stack || !stack.layers) return ids;
    for(var i = 0; i < stack.layers.length; i++){
      var log = stack.layers[i].opLog;
      if(!log || !log.ops) continue;
      for(var j = 0; j < log.ops.length; j++){
        var p = log.ops[j].payload || {};
        if(p.bakeId) ids[p.bakeId] = 1;
        if(p.deltaId) ids[p.deltaId] = 1;
        if(p.srcId) ids[p.srcId] = 1;
      }
    }
    return ids;
  }

  window.ALandEditor.saveGridAssets = function(){
    var B = window.ALandEditor;
    var store = B._bakeAssets || {};
    var refs = _referencedAssetIds(B), manifest = [], chain = Promise.resolve(), n = 0;
    for(var id in refs){
      if(!refs.hasOwnProperty(id)) continue;
      var a = store[id];
      if(!a || !a.delta) continue;   //unresolvable (e.g. pre-persistence project) → op stays a no-op
      manifest.push({ id: id, file: id + '.bin', w: a.w, h: a.h,
                      worldX: a.worldX, worldZ: a.worldZ,
                      originX: a.originX, originZ: a.originZ, spanX: a.spanX, spanZ: a.spanZ });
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
      .then(function(){ return n; });
  };

  //Reload persisted grid assets into B._bakeAssets so op replay can resolve them.
  //Best-effort: missing manifest/file → those ops replay as no-ops (same as before
  //persistence existed). Returns Promise<count>.
  window.ALandEditor.loadGridAssets = function(){
    var B = window.ALandEditor;
    B._bakeAssets = B._bakeAssets || {};
    return fetch('/' + ASSETS_MANIFEST)
      .then(function(r){ return r.ok ? r.json() : null; })
      .then(function(doc){
        if(!doc || !doc.assets || !doc.assets.length) return 0;
        var chain = Promise.resolve(), n = 0;
        doc.assets.forEach(function(entry){
          if(B._bakeAssets[entry.id]) return;   //already in memory this session
          chain = chain.then(function(){
            return fetch('/' + ASSETS_DIR + '/' + entry.file)
              .then(function(r){ return r.ok ? r.arrayBuffer() : null; })
              .then(function(buf){
                if(!buf) return;
                var a = { delta: new Float32Array(buf), w: entry.w, h: entry.h,
                          worldX: entry.worldX, worldZ: entry.worldZ, _persisted: true };
                if(entry.originX != null) a.originX = entry.originX;
                if(entry.originZ != null) a.originZ = entry.originZ;
                if(entry.spanX != null) a.spanX = entry.spanX;
                if(entry.spanZ != null) a.spanZ = entry.spanZ;
                B._bakeAssets[entry.id] = a; n++;
              })['catch'](function(){ /* skip a bad asset */ });
          });
        });
        return chain.then(function(){ return n; });
      })['catch'](function(){ return 0; });
  };

  //--- object asset persistence ----------------------------------------------
  //Placed-object instances ride the layer op log (in layers.json) by assetId; for those ids
  //to resolve on reload, the source models must live on disk too. Save copies each file-backed
  //import into examples/test-world/objects/<id>.<ext> (once per session) and writes an
  //objects.json manifest the editor reloads on boot. Split children (no source File) aren't
  //persisted in this pass — they don't survive reload.
  var OBJECTS_DIR = 'examples/test-world/objects';
  var OBJECTS_MANIFEST = 'examples/test-world/objects.json';

  window.ALandEditor.saveObjects = function(){
    var B = window.ALandEditor;
    if(!B.objects || !B.objects.getAssets) return Promise.resolve(0);
    var assets = B.objects.getAssets(), manifest = [], chain = Promise.resolve();
    assets.forEach(function(a){
      //Filename on disk: fresh import → <id>.<ext> from its File; reloaded asset → its kept name.
      var fileName = a._persistFile || (a.file ? (a.id + (/\.gltf$/i.test(a.file.name) ? '.gltf' : '.glb')) : null);
      if(!fileName) return;   //split child / non-file-backed → skip (documented limitation)
      manifest.push({ id: a.id, name: a.name, file: fileName, config: a.config || {},
                      folder: a.folder || null, size: a.size || null, format: a.format || null });
      a._persistFile = fileName;
      if(a._persisted || !a.file) return;   //already on disk this session (or reloaded asset)
      chain = chain.then(function(){
        return blobToBase64(a.file)
          .then(function(b64){ return postTile(OBJECTS_DIR + '/' + fileName, b64); })
          .then(function(){ a._persisted = true; });
      });
    });
    //Reusable asset GROUPS persist alongside the assets (lightweight — just id/name/assetIds).
    var groups = (B.objectGroups && B.objectGroups.getGroups) ? B.objectGroups.getGroups() : [];
    return chain
      .then(function(){ return postTile(OBJECTS_MANIFEST, jsonToBase64({ version: '1', assets: manifest, groups: groups })); })
      .then(function(){ return manifest.length; });
  };

  //Reload persisted object assets into the live ObjectLibrary (keeping their ids) so placed
  //instances render after a reopen. Returns Promise<count>. Best-effort: a missing manifest or
  //file just leaves those instances unresolved (they re-appear once the asset is re-imported).
  window.ALandEditor.loadObjects = function(){
    var B = window.ALandEditor;
    var lib = (B.objects && B.objects._get) ? B.objects._get() : null;
    if(!lib || !lib.importBuffer) return Promise.resolve(0);
    return fetch('/' + OBJECTS_MANIFEST)
      .then(function(r){ return r.ok ? r.json() : null; })
      .then(function(doc){
        if(!doc) return 0;
        //Restore reusable asset groups (their member ids resolve against the assets we reload below).
        if(doc.groups && B.objectGroups){
          B.objectGroups.list = doc.groups.map(function(g){ return { id: g.id, name: g.name, assetIds: (g.assetIds || []).slice() }; });
          var mx = 0; B.objectGroups.list.forEach(function(g){ var m = /(\d+)$/.exec(g.id || ''); if(m) mx = Math.max(mx, +m[1]); });
          B.objectGroups._seq = mx + 1;
          B.objectGroups._emit();
        }
        if(!doc.assets || !doc.assets.length) return 0;
        var existing = {}; lib.getAssets().forEach(function(a){ existing[a.id] = 1; });
        var chain = Promise.resolve(), n = 0;
        doc.assets.forEach(function(entry){
          if(existing[entry.id]) return;   //already imported this session
          chain = chain.then(function(){
            return fetch('/' + OBJECTS_DIR + '/' + entry.file)
              .then(function(r){ return r.ok ? r.arrayBuffer() : null; })
              .then(function(buf){
                if(!buf) return;
                return new Promise(function(resolve){ lib.importBuffer(buf, entry, function(ok){ if(ok) n++; resolve(); }); });
              })['catch'](function(){ /* skip a bad asset */ });
          });
        });
        return chain.then(function(){ return n; });
      })['catch'](function(){ return 0; });
  };

  //--- sound clip persistence + soundscape.json export -----------------------
  //Emitters ride the layer op log (layers.json) by clip id; the clips must live on disk to
  //resolve on reload (mirrors object assets). soundscape.json is echo-engine's FROZEN manifest,
  //written from the placed emitters + painted-material acoustics (SoundscapeExport.build).
  var SOUNDS_DIR = 'examples/test-world/sounds';
  var SOUNDS_MANIFEST = 'examples/test-world/sounds.json';
  var SOUNDSCAPE_PATH = 'examples/test-world/soundscape.json';
  //Baked acoustic probe field (echo-engine probe contract): raw little-endian Float32,
  //8 floats per probe in PROBE_FIELDS order; the manifest's probeField key carries the
  //grid header (bounds/dims/stride/fields) + this file's name (manifest-relative).
  var PROBES_FILE = 'soundscape-probes.bin';
  var PROBES_PATH = 'examples/test-world/' + PROBES_FILE;

  function _soundFileName(a){
    return a._persistFile || (a.file ? (a.id + '.' + String(a.format || 'ogg').replace(/[^a-z0-9]/gi, '')) : null);
  }

  window.ALandEditor.saveSounds = function(){
    var B = window.ALandEditor;
    if(!B.sounds || !B.sounds.getAssets) return Promise.resolve(0);
    var assets = B.sounds.getAssets(), manifest = [], chain = Promise.resolve();
    assets.forEach(function(a){
      var fileName = _soundFileName(a);
      if(!fileName) return;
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
    return chain
      .then(function(){ return postTile(SOUNDS_MANIFEST, jsonToBase64({ version: '1', assets: manifest })); })
      .then(function(){ return manifest.length; });
  };

  //Reload persisted clips into the live SoundLibrary (keeping ids) so emitters resolve on reopen.
  window.ALandEditor.loadSounds = function(){
    var B = window.ALandEditor;
    var lib = (B.sounds && B.sounds._get) ? B.sounds._get() : null;
    if(!lib || !lib.importBuffer) return Promise.resolve(0);
    return fetch('/' + SOUNDS_MANIFEST)
      .then(function(r){ return r.ok ? r.json() : null; })
      .then(function(doc){
        if(!doc || !doc.assets || !doc.assets.length) return 0;
        var existing = {}; lib.getAssets().forEach(function(a){ existing[a.id] = 1; });
        var chain = Promise.resolve(), n = 0;
        doc.assets.forEach(function(entry){
          if(existing[entry.id]) return;
          chain = chain.then(function(){
            return fetch('/' + SOUNDS_DIR + '/' + entry.file)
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
    var manifest = ALand.runtime.SoundscapeExport.build({
      bounds: mapJson.bounds,
      emitters: emitters,
      soundAssets: (B.sounds && B.sounds.getAssets) ? B.sounds.getAssets() : [],
      materials: mapJson.materials || [],
      heightAt: function(x, z){ return director.getHeightAt(x, z); },
      assetUrl: function(a){ var f = _soundFileName(a); return f ? ('sounds/' + f) : (a.url || a.id); },
      probeField: bakeRes ? {
        url: PROBES_FILE, version: bakeRes.version, bounds: bakeRes.bounds,
        dims: bakeRes.dims, stride: bakeRes.stride, fields: bakeRes.fields
      } : null
    });
    var writeProbes = bakeRes
      ? blobToBase64(new Blob([bakeRes.probes])).then(function(b64){ return postTile(PROBES_PATH, b64); })
      : Promise.resolve();
    return writeProbes
      .then(function(){ return postTile(SOUNDSCAPE_PATH, jsonToBase64(manifest)); })
      .then(function(){ return manifest.emitters.length; });
  };

  //--- BAKE = flatten the composite to tiles (for the runtime) ----------------
  //Export every modified tile across both fields. tile.data is the live composite, so
  //this writes the flattened result the runtime loads. Explicit (⌘B / Bake & Export),
  //never on Save. Clears the dirty sets on success. Returns Promise<count>.
  window.ALandEditor.bake = function(director){
    if(!director) return Promise.resolve(0);
    //Insolation is a DERIVED field (function of the terrain), so any sculpt/erosion since it
    //was last baked leaves it stale. Refresh + re-fold it BEFORE we snapshot the modified
    //tiles, so the exported splat can never ship a stale sun. No-op when insolation isn't used.
    var pre = window.ALandEditor.refreshInsolationForBake ? window.ALandEditor.refreshInsolationForBake() : Promise.resolve(false);
    return Promise.resolve(pre)
      .then(function(){ return _bakeTiles(director); })
      .then(function(count){
        //Sound is a bake output too: re-derive the acoustic probe field against the
        //just-baked terrain, then write soundscape.json (+ probes .bin) so the runtime's
        //audio artifacts are never stale. Projects with no sound authoring skip all of it.
        var B = window.ALandEditor, hasSound = false;
        var stack = B.layers && B.layers._stack;
        if(stack) stack.layers.forEach(function(l){ if(l.kind === 'sound') hasSound = true; });
        if(!hasSound && !(B.sounds && B.sounds.getAssets && B.sounds.getAssets().length)) return count;
        var ac = B.refreshAcousticsForBake ? B.refreshAcousticsForBake() : Promise.resolve(null);
        return Promise.resolve(ac)
          .then(function(){ return B.exportSoundscape ? B.exportSoundscape(director) : 0; })
          .then(function(){ return count; }, function(){ return count; });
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
    var maxLod = director.heightSource ? director.heightSource.maxLod : 0;
    var heightIds = director.getModifiedHeightTileIds();
    if(!B.composeCoherentHeightTile || !director.encodeHeightTilePng){
      //Editor booted without the bridge (tests, bare runtime): old cached-only export.
      return saveField(director, heightIds, 'exportHeightTilePng', HEIGHT_PATH)
        .then(function(){ return heightIds.length; });
    }
    var jobs = {};   //tileId -> {lod, x, y}, deduped across shared ancestors
    heightIds.forEach(function(id){
      var c = tileMath.tileIdCoords(id);
      if(c.lod !== 0) return;   //modified set is LOD-0 only; guard against strays
      for(var lod = 0; lod <= maxLod; lod++){
        var ax = c.x >> lod, ay = c.y >> lod;
        jobs[tileMath.tileId(lod, ax, ay)] = { lod: lod, x: ax, y: ay };
      }
    });
    var chain = Promise.resolve(), n = 0;
    Object.keys(jobs).forEach(function(key){
      var j = jobs[key];
      chain = chain.then(function(){
        return B.composeCoherentHeightTile(j.lod, j.x, j.y).then(function(tile){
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
    return chain.then(function(){ return n; });
  }

  function _bakeTiles(director){
    var splatIds  = director.getModifiedSplatTileIds  ? director.getModifiedSplatTileIds()  : [];
    var splat2Ids = director.getModifiedSplat2TileIds ? director.getModifiedSplat2TileIds() : [];
    return _bakeHeightPyramid(director)
      .then(function(nHeight){
        return saveField(director, splatIds,  'exportSplatTilePng',  SPLAT_PATH)
          .then(function(){ return saveField(director, splat2Ids, 'exportSplat2TilePng', SPLAT2_PATH); })
          .then(function(){
            director.clearModifiedHeightTiles();
            if(director.clearModifiedSplatTiles)  director.clearModifiedSplatTiles();
            if(director.clearModifiedSplat2Tiles) director.clearModifiedSplat2Tiles();
            return nHeight + splatIds.length + splat2Ids.length;
          });
      });
  };

  //Count of unbaked tiles, for status display.
  window.ALandEditor.dirtyCount = function(director){
    if(!director) return 0;
    var s  = director.getModifiedSplatTileIds  ? director.getModifiedSplatTileIds().length  : 0;
    var s2 = director.getModifiedSplat2TileIds ? director.getModifiedSplat2TileIds().length : 0;
    return director.getModifiedHeightTileIds().length + s + s2;
  };
})();
