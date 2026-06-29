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
      .then(function(){ return 1; });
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
    return Promise.resolve(pre).then(function(){ return _bakeTiles(director); });
  };

  function _bakeTiles(director){
    var heightIds = director.getModifiedHeightTileIds();
    var splatIds  = director.getModifiedSplatTileIds  ? director.getModifiedSplatTileIds()  : [];
    var splat2Ids = director.getModifiedSplat2TileIds ? director.getModifiedSplat2TileIds() : [];
    return saveField(director, heightIds, 'exportHeightTilePng', HEIGHT_PATH)
      .then(function(){ return saveField(director, splatIds,  'exportSplatTilePng',  SPLAT_PATH); })
      .then(function(){ return saveField(director, splat2Ids, 'exportSplat2TilePng', SPLAT2_PATH); })
      .then(function(){
        director.clearModifiedHeightTiles();
        if(director.clearModifiedSplatTiles)  director.clearModifiedSplatTiles();
        if(director.clearModifiedSplat2Tiles) director.clearModifiedSplat2Tiles();
        return heightIds.length + splatIds.length + splat2Ids.length;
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
