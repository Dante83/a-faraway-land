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
      .then(function(){ return B.saveCookies ? B.saveCookies() : 0; })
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
    //Reusable asset GROUPS persist alongside the assets (lightweight — just id/name/assetIds),
    //and so do the Paths chunk's mesh KITS (id/name/pieces/gapM — piece assetIds resolve
    //against the same reloaded assets).
    var groups = (B.objectGroups && B.objectGroups.getGroups) ? B.objectGroups.getGroups() : [];
    var kits = (B.pathKits && B.pathKits.getKits) ? B.pathKits.getKits() : [];
    return chain
      .then(function(){ return postTile(OBJECTS_MANIFEST, jsonToBase64({ version: '1', assets: manifest, groups: groups, pathKits: kits })); })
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
        //Restore path kits (mirrors groups: ids kept so route defs' kitId keeps resolving).
        if(doc.pathKits && B.pathKits){
          B.pathKits.list = doc.pathKits.map(function(k){
            return { id: k.id, name: k.name, pieces: (k.pieces || []).slice(), gapM: k.gapM || 0 };
          });
          var kx = 0; B.pathKits.list.forEach(function(k){ var m = /(\d+)$/.exec(k.id || ''); if(m) kx = Math.max(kx, +m[1]); });
          B.pathKits._seq = kx + 1;
          B.pathKits._emit();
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

  //--- spot-cookie persistence -------------------------------------------------
  //Spot lights reference projection textures by cookie id (spot.cookieId in the lighting
  //op log); the images must live on disk to resolve on reload (mirrors sound clips).
  var COOKIES_DIR = 'examples/test-world/cookies';
  var COOKIES_MANIFEST = 'examples/test-world/cookies.json';

  function _cookieFileName(a){
    if(a._persistFile) return a._persistFile;
    if(!a.file) return null;
    var m = /\.(png|jpe?g|webp|gif)$/i.exec(a.file.name || '');
    return a.id + (m ? m[0].toLowerCase() : '.png');
  }

  window.ALandEditor.saveCookies = function(){
    var B = window.ALandEditor;
    if(!B.cookies || !B.cookies.getAssets) return Promise.resolve(0);
    var assets = B.cookies.getAssets(), manifest = [], chain = Promise.resolve();
    assets.forEach(function(a){
      var fileName = _cookieFileName(a);
      if(!fileName) return;
      manifest.push({ id: a.id, name: a.name, file: fileName, width: a.width || 0, height: a.height || 0 });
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
    return fetch('/' + COOKIES_MANIFEST)
      .then(function(r){ return r.ok ? r.json() : null; })
      .then(function(doc){
        if(!doc || !doc.assets || !doc.assets.length) return 0;
        var existing = {}; B.cookies.getAssets().forEach(function(a){ existing[a.id] = 1; });
        var chain = Promise.resolve(), n = 0;
        doc.assets.forEach(function(entry){
          if(existing[entry.id]) return;
          chain = chain.then(function(){
            return fetch('/' + COOKIES_DIR + '/' + entry.file)
              .then(function(r){ return r.ok ? r.blob() : null; })
              .then(function(blob){
                if(!blob) return;
                var a = B.cookies._add(entry.id, entry.name || entry.id, blob);
                a._persisted = true; a._persistFile = entry.file;
                n++;
              })['catch'](function(){ /* skip a bad cookie */ });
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

  //--- water tile stack + simulation block (a-water/a-land-water-contract.md §2) ---
  //The solve's fields export as three per-tile PNG pyramids (water-level / water-flow /
  //water-class) plus a `simulation` block in map.json. These tiles carry DATA in the
  //alpha channel (level.A = depth, flow.A = velocity-Z low byte), and the canvas
  //putImageData→toBlob path premultiplies — alpha<255 corrupts RGB irrecoverably. So
  //water tiles are encoded by hand: a minimal byte-exact PNG writer (filter-0 scanlines,
  //zlib via CompressionStream where available, stored deflate blocks otherwise). The
  //decoder side is already safe (createImageBitmap premultiplyAlpha:'none').
  var WATER_TILE_PATHS = {
    level: 'examples/test-world/tiles/water-level',
    flow:  'examples/test-world/tiles/water-flow',
    cls:   'examples/test-world/tiles/water-class'
  };
  var NAVMESH_TILE_PATH = 'examples/test-world/tiles/navmesh';
  var NAVMESH_JSON_PATH = 'examples/test-world/navmesh.json';
  var NAVMESH_SURFACES_PATH = 'examples/test-world/navmesh-surfaces.bin';
  var MAP_PATH = 'examples/test-world/map.json';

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

  //Export the parked solve as the water tile stack + rewrite map.json's sources and
  //`simulation` block. Dry tiles are omitted (contract: missing tile = all-dry); the
  //simulation block carries a wetTiles index so consumers (and future saves) can tell
  //a never-written tile from a stale leftover. Returns Promise<tileCount>.
  window.ALandEditor.exportWaterTiles = function(director){
    var B = window.ALandEditor, S = B._waterSolve;
    var X = window.ALand && ALand.runtime.terrain && ALand.runtime.terrain.WaterTileExport;
    if(!S || !X || !director || !director.heightSource) return Promise.resolve(0);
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
          worldX: S.worldX, worldZ: S.worldZ, maxDepth: maxDepth, velocityRange: velocityRange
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
      return fetch('/' + MAP_PATH).then(function(r){ return r.ok ? r.json() : null; });
    }).then(function(mapJson){
      if(!mapJson) return count;
      var vr0 = S.vr[0], vScale = S.vScale;
      mapJson.sources = mapJson.sources || {};
      mapJson.sources.waterLevel = { type: 'water-level-png', url: 'tiles/water-level/{lod}/{x}_{y}.png', tileSize: tileSize, maxLod: maxLod };
      mapJson.sources.waterFlow  = { type: 'water-flow-png',  url: 'tiles/water-flow/{lod}/{x}_{y}.png',  tileSize: tileSize, maxLod: maxLod };
      mapJson.sources.waterClass = { type: 'water-class-png', url: 'tiles/water-class/{lod}/{x}_{y}.png', tileSize: tileSize, maxLod: maxLod };
      mapJson.simulation = {
        version: '0.1.0',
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
                   width: +f.widthM.toFixed(1), discharge: +f.dischargeM3s.toFixed(2), drop: +f.dropM.toFixed(1) };
        }),
        wetTiles: wetTiles
      };
      return postTile(MAP_PATH, jsonToBase64(mapJson)).then(function(){ return count; });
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
          id: sp.id, kind: sp.kind, tag: sp.tag, traction: sp.traction,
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
      return fetch('/' + MAP_PATH).then(function(r){ return r.ok ? r.json() : null; });
    }).then(function(mapJson){
      if(!mapJson) return count;
      mapJson.sources = mapJson.sources || {};
      mapJson.sources.navmesh = { type: 'navmesh-png', url: 'tiles/navmesh/{lod}/{x}_{y}.png', tileSize: tileSize, maxLod: maxLod };
      mapJson.physics = { url: 'navmesh.json', version: 1 };
      return postTile(MAP_PATH, jsonToBase64(mapJson)).then(function(){ return count; });
    });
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
      })
      .then(function(count){
        //Water is a derived field too (the terrain just changed under it): re-solve
        //against the freshly baked surface, then write the tile stack + simulation
        //block. Worlds with no water authoring skip everything (refresh returns false).
        var B = window.ALandEditor;
        var wr = B.refreshWaterForBake ? B.refreshWaterForBake() : Promise.resolve(false);
        return Promise.resolve(wr)
          .then(function(ran){ return (ran && B.exportWaterTiles) ? B.exportWaterTiles(director) : 0; })
          .then(function(){ return count; }, function(){ return count; });
      })
      .then(function(count){
        //Navmesh LAST: its zones read the water solve that just refreshed, and its
        //field reads the just-baked terrain — so the avatar contract never ships stale.
        //Bare worlds (no navmesh authoring, no movement overrides, no prior bake) skip.
        var B = window.ALandEditor;
        var nr = B.refreshNavmeshForBake ? B.refreshNavmeshForBake() : Promise.resolve(false);
        return Promise.resolve(nr)
          .then(function(ran){ return (ran && B.exportNavmeshTiles) ? B.exportNavmeshTiles(director) : 0; })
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

  //Shared with other bridge files that need to write a single JSON file through the
  //same dev-server endpoint (e.g. Project Properties patching map.json's bounds).
  window.ALandEditor._postFile = postTile;
  window.ALandEditor._jsonToBase64 = jsonToBase64;
})();
