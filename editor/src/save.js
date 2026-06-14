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

  //Save all modified tiles across both fields. Clears the dirty sets on success.
  window.ALandEditor.save = function(director){
    if(!director) return Promise.resolve(0);
    var heightIds = director.getModifiedHeightTileIds();
    var splatIds  = director.getModifiedSplatTileIds ? director.getModifiedSplatTileIds() : [];
    return saveField(director, heightIds, 'exportHeightTilePng', HEIGHT_PATH)
      .then(function(){ return saveField(director, splatIds, 'exportSplatTilePng', SPLAT_PATH); })
      .then(function(){
        director.clearModifiedHeightTiles();
        if(director.clearModifiedSplatTiles) director.clearModifiedSplatTiles();
        return heightIds.length + splatIds.length;
      });
  };

  //Count of unsaved tiles, for status display.
  window.ALandEditor.dirtyCount = function(director){
    if(!director) return 0;
    var s = director.getModifiedSplatTileIds ? director.getModifiedSplatTileIds().length : 0;
    return director.getModifiedHeightTileIds().length + s;
  };
})();
