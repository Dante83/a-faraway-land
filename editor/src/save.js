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
    return postTile(LAYERS_PATH, jsonToBase64(B.layers.serialize())).then(function(){ return 1; });
  };

  //--- BAKE = flatten the composite to tiles (for the runtime) ----------------
  //Export every modified tile across both fields. tile.data is the live composite, so
  //this writes the flattened result the runtime loads. Explicit (⌘B / Bake & Export),
  //never on Save. Clears the dirty sets on success. Returns Promise<count>.
  window.ALandEditor.bake = function(director){
    if(!director) return Promise.resolve(0);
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
