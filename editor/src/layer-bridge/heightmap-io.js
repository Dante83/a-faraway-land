//layer-bridge/heightmap-io.js — File → Import / Export Heightmap.
//
//One of the editor/src/layer-bridge/*.js parts (load order: editor/index.html). Names shared
//between parts go through the private namespace LBP (= ALandEditor._layerBridge); see layer-bridge/core.js.


(function(){
  var B = window.ALandEditor;
  if(!B || !B.layers){ console.warn('[a-faraway-land editor] layer-bridge: store missing'); return; }
  var L = window.ALand && ALand.runtime && ALand.runtime.layers;
  if(!L){ console.warn('[a-faraway-land editor] layer-bridge: layer namespace missing'); return; }
  var LBP = B._layerBridge = B._layerBridge || {};

  //--- Terrain import (File → Import Heightmap…) --------------------------------
  //Each imported file becomes its own terrain layer carrying ONE region-scoped grid op — the
  //route carve's machinery, so save/load, the replay worker, stream-in coherence and the dist
  //bake all handle it without knowing imports exist. Two decisions live here:
  //
  //  • A grid op is a DELTA over pristine (replay = base + delta), but a heightmap is ABSOLUTE.
  //    So the stored grid is `imported − pristine`, sampled at the grid's own cell centres:
  //    replayed, the layer's isolated result is the imported surface.
  //  • The layer blends 'replace' and is inserted at the BOTTOM of the Terrain group. Replace
  //    makes the import the ground inside its footprint (coverage is exactly the footprint);
  //    the bottom keeps every sculpt/carve layer above it folding over the new ground instead
  //    of being buried under it — on top, it would replace the route carves.
  //⚠ Stream-in composes grids ADDITIVELY until the next fold (_composeHeightTileFromPristine's
  //documented approximation for non-add blends). Over a pristine base with nothing beneath the
  //import — the case this exists for — additive and replace are the same number.
  var _hmWorker = null, _hmSeq = 0, _hmPend = {};
  function _hmDecode(name, buf){
    var HD = ALand.core.heightmapDecode;
    if(_hmWorker === null){
      try {
        _hmWorker = new Worker('/editor/src/heightmap-decode-worker.js');
        _hmWorker.onmessage = function(e){
          var m = e.data, p = _hmPend[m.id]; if(!p) return;
          delete _hmPend[m.id];
          if(m.ok) p.resolve(m); else p.reject(new Error(m.error));
        };
        _hmWorker.onerror = function(){
          //A worker that can't even load: fail everything in flight over to the main thread.
          var pend = _hmPend; _hmPend = {}; _hmWorker = false;
          for(var k in pend) if(pend.hasOwnProperty(k)) pend[k].fallback();
        };
      } catch(e){ _hmWorker = false; }
    }
    if(!_hmWorker) return new Promise(function(res){ res(HD.decode(new Uint8Array(buf), name)); });
    return new Promise(function(resolve, reject){
      var id = ++_hmSeq, keep = buf.slice(0);        //the worker takes `buf`; keep a copy for fallback
      _hmPend[id] = { resolve: resolve, reject: reject, fallback: function(){
        try { resolve(HD.decode(new Uint8Array(keep), name)); } catch(err){ reject(err); }
      } };
      _hmWorker.postMessage({ id: id, name: name, bytes: buf }, [buf]);
    });
  }

  //Greyscale thumbnail, stretched over the tile's own min..max so a flat-ish tile still reads.
  function _hmPreview(r){
    var S = 96, c = document.createElement('canvas'); c.width = c.height = S;
    var g = c.getContext('2d'), img = g.createImageData(S, S), span = (r.hi - r.lo) || 1;
    for(var y = 0; y < S; y++){
      var sy = Math.min(r.h - 1, Math.floor((y + 0.5) * r.h / S));
      for(var x = 0; x < S; x++){
        var sx = Math.min(r.w - 1, Math.floor((x + 0.5) * r.w / S));
        var v = Math.round((r.data[sy * r.w + sx] - r.lo) / span * 255), o = (y * S + x) * 4;
        img.data[o] = img.data[o + 1] = img.data[o + 2] = v; img.data[o + 3] = 255;
      }
    }
    g.putImageData(img, 0, 0);
    return c.toDataURL('image/png');
  }

  //Area-average a w×h grid down to gw×gh (only ever used to shrink).
  function _hmBoxDown(src, w, h, gw, gh){
    var out = new Float32Array(gw * gh);
    for(var j = 0; j < gh; j++){
      var y0 = Math.floor(j * h / gh), y1 = Math.max(y0 + 1, Math.floor((j + 1) * h / gh));
      for(var i = 0; i < gw; i++){
        var x0 = Math.floor(i * w / gw), x1 = Math.max(x0 + 1, Math.floor((i + 1) * w / gw)), s = 0;
        for(var y = y0; y < y1; y++) for(var x = x0; x < x1; x++) s += src[y * w + x];
        out[j * gw + i] = s / ((x1 - x0) * (y1 - y0));
      }
    }
    return out;
  }

  //Pristine LOD-0 height (normalized) at the CELL CENTRES of a gw×gh grid spanning the region —
  //(i+0.5)/gw of the span, the same lattice applyBakeAssetToTile reads the grid on. Walks only
  //the lod-0 tiles the region touches, transiently (never parked: see _ground0Fetch).
  //Resolves { base, missing } — `missing` counts tiles with no pristine bytes (base 0 there).
  function _hmSamplePristine(ox, oz, sx, sz, gw, gh){
    var d = B.director, size = B.getWorldSize();
    var T = d.heightSource.tileSize, wpp = T / (T - 1);
    var ntx = Math.ceil(size[0] / T), ntz = Math.ceil(size[1] / T);
    var colT = new Int32Array(gw), colF = new Float32Array(gw), rowT = new Int32Array(gh), rowF = new Float32Array(gh);
    function axis(o, s, n, worldN, nt, tIdx, tF){
      for(var i = 0; i < n; i++){
        var w = o + (i + 0.5) * s / n;
        if(w < 0) w = 0; else if(w > worldN) w = worldN;
        var t = Math.min(nt - 1, Math.floor(w / T));
        tIdx[i] = t; tF[i] = (w - t * T) / wpp;
      }
    }
    axis(ox, sx, gw, size[0], ntx, colT, colF);
    axis(oz, sz, gh, size[1], ntz, rowT, rowF);
    var base = new Float32Array(gw * gh), missing = 0, jobs = [];
    for(var ty = rowT[0]; ty <= rowT[gh - 1]; ty++) for(var tx = colT[0]; tx <= colT[gw - 1]; tx++) jobs.push([tx, ty]);
    function run(job){
      var tx = job[0], ty = job[1];
      return LBP._ground0Fetch(tx, ty, false).then(function(rec){
        if(!rec){ missing++; return; }
        var W = rec.width, H = rec.height, data = rec.data;
        for(var j = 0; j < gh; j++){
          if(rowT[j] !== ty) continue;
          var fy = Math.min(H - 1, rowF[j]), y0 = Math.floor(fy), y1 = Math.min(H - 1, y0 + 1), ty_ = fy - y0;
          for(var i = 0; i < gw; i++){
            if(colT[i] !== tx) continue;
            var fx = Math.min(W - 1, colF[i]), x0 = Math.floor(fx), x1 = Math.min(W - 1, x0 + 1), tx_ = fx - x0;
            base[j * gw + i] =
              (data[y0 * W + x0] * (1 - tx_) + data[y0 * W + x1] * tx_) * (1 - ty_) +
              (data[y1 * W + x0] * (1 - tx_) + data[y1 * W + x1] * tx_) * ty_;
          }
        }
      });
    }
    //Four decodes in flight: enough to hide fetch latency without a 256-tile burst.
    var next = 0;
    function lane(){ return next < jobs.length ? run(jobs[next++]).then(lane) : Promise.resolve(); }
    return Promise.all([lane(), lane(), lane(), lane()]).then(function(){ return { base: base, missing: missing }; });
  }

  //A new 'replace' terrain layer at the BOTTOM of the Terrain group (see the header above).
  //Successive calls with the same `at` stack upward: each lands above the one before.
  function _hmBottomOfTerrain(){
    var stack = B.layers._stack, ls = stack.layers, rootId = null, i;
    for(i = 0; i < ls.length; i++){
      if(ls[i].kind === 'group' && ls[i].root && ls[i].chunk === 'terrain'){ rootId = ls[i].id; break; }
    }
    function under(l){
      for(var p = l.parentId, guard = 0; p && guard < 64; guard++){
        if(p === rootId) return true;
        var pl = stack.find(p); p = pl ? pl.parentId : null;
      }
      return false;
    }
    var at = rootId ? stack.indexOf(rootId) + 1 : ls.length;
    while(rootId && at < ls.length && under(ls[at])) at++;
    //…but above the default stack's 'Base Heightmap' (isBase), which stays the floor.
    while(at > 0 && ls[at - 1].isBase && ls[at - 1].parentId === rootId) at--;
    return { rootId: rootId, at: at };
  }

  B.terrainImport = {
    ACCEPT: ALand.core.heightmapDecode ? ALand.core.heightmapDecode.ACCEPT : '',
    //Decode one File → an import item: the grid, its footprint in metres (1 px = 1 m, 2^n+1
    //edges span 2^n, shrunk uniformly to fit a world it would overflow) and a thumbnail.
    decodeFile: function(file){
      var HD = ALand.core.heightmapDecode;
      return file.arrayBuffer().then(function(buf){ return _hmDecode(file.name, buf); }).then(function(r){
        var lo = Infinity, hi = -Infinity;
        for(var i = 0; i < r.data.length; i++){ var v = r.data[i]; if(v < lo) lo = v; if(v > hi) hi = v; }
        var size = B.getWorldSize() || [4096, 4096];
        var fx = HD.edgeMetres(r.w), fz = HD.edgeMetres(r.h);
        var s = Math.min(1, size[0] / fx, size[1] / fz);
        var item = { name: file.name.replace(/\.[^.]+$/, ''), file: file.name,
                     w: r.w, h: r.h, data: r.data, metres: !!r.metres, format: r.format, bits: r.bits,
                     lo: lo, hi: hi, sizeX: fx * s, sizeZ: fz * s, scale: s };
        item.preview = _hmPreview(item);
        return item;
      });
    },

    //File the imports. `tiles` is BOTTOM→TOP (the canvas z-order): [{ item, x, z }] with x/z
    //the footprint's top-left in world metres (+X right, +Z down the canvas). Normalized items
    //map 0..1 through opts.blackM..opts.whiteM; metres items are used as-is. One undo group.
    //Resolves the new layer ids (bottom→top).
    commit: function(tiles, opts){
      var d = B.director, size = B.getWorldSize();
      if(!d || !d._ready || !size || !B.layers || !B.layers._stack) return Promise.reject(new Error('terrain is not loaded yet'));
      if(!tiles || !tiles.length) return Promise.resolve([]);
      opts = opts || {};
      var enc = ALand.core.heightEncoding(d.mapJson), span = (enc[1] - enc[0]) || 1;
      var black = +opts.blackM || 0, white = (opts.whiteM != null) ? +opts.whiteM : 500;
      var built = [], clipped = 0, missing = 0;
      var chain = Promise.resolve();
      tiles.forEach(function(t){
        chain = chain.then(function(){
          var it = t.item, gw = it.w, gh = it.h, src = it.data;
          if(it.scale < 1){
            gw = Math.max(2, Math.round(it.w * it.scale)); gh = Math.max(2, Math.round(it.h * it.scale));
            src = _hmBoxDown(it.data, it.w, it.h, gw, gh);
          }
          return _hmSamplePristine(t.x, t.z, it.sizeX, it.sizeZ, gw, gh).then(function(res){
            missing += res.missing;
            var delta = new Float32Array(gw * gh), base = res.base;
            for(var i = 0; i < delta.length; i++){
              var m = it.metres ? src[i] : black + src[i] * (white - black);
              var hn = (m - enc[0]) / span;
              if(hn < 0){ hn = 0; clipped++; } else if(hn > 1){ hn = 1; clipped++; }
              delta[i] = hn - base[i];
            }
            built.push({ item: it, x: t.x, z: t.z, gw: gw, gh: gh, delta: delta });
          });
        });
      });
      return chain.then(function(){
        //All assets built before ANY layer is filed: a failure above files nothing.
        //ONE undo group, and its PRIMARY is the TOP import — the layer left active. A group
        //unwinds from its primary's end (_popGroup matches `group`, which the primary doesn't
        //carry), and Ctrl+Z right after an import starts from the active layer.
        var pos = _hmBottomOfTerrain(), ids = [];
        var primaryAction = L.nextActionNumber();
        built.forEach(function(b, bi){
          var region = { originX: b.x, originZ: b.z, spanX: b.item.sizeX, spanZ: b.item.sizeZ };
          var bakeId = B._storeGridAsset({ delta: b.delta, w: b.gw, h: b.gh, worldX: size[0], worldZ: size[1],
                                           originX: region.originX, originZ: region.originZ,
                                           spanX: region.spanX, spanZ: region.spanZ }, 'import');
          var l = L.Layer({ kind: 'terrain', name: b.item.name, parentId: pos.rootId, blend: 'replace' });
          B.layers._stack.layers.splice(pos.at, 0, l);
          var top = bi === built.length - 1;
          var op = L.Operation({
            layerId: l.id, kind: 'bake', toolId: 'import',
            action: top ? primaryAction : undefined,
            group: top ? null : primaryAction,
            params: { file: b.item.file, format: b.item.format, bits: b.item.bits, metres: b.item.metres,
                      blackM: b.item.metres ? null : black, whiteM: b.item.metres ? null : white },
            payload: { bakeId: bakeId, resolution: b.gw, worldX: size[0], worldZ: size[1], region: region }
          });
          l.opLog.append(op);
          if(B.layers.onOpFiled) B.layers.onOpFiled(l, op);
          ids.push(l.id);
        });
        if(ids.length) B.layers._activeId = ids[ids.length - 1];
        if(B.layers._bump) B.layers._bump();
        if(clipped) console.warn('[a-faraway-land] terrain import: ' + clipped + ' sample(s) fell outside the world\'s height encoding [' +
                                 enc[0] + ', ' + enc[1] + '] m and were clamped');
        if(missing) console.warn('[a-faraway-land] terrain import: ' + missing + ' lod-0 tile(s) had no pristine height; treated as 0');
        LBP._afterDeltaCommit();
        return ids;
      });
    }
  };

  //--- Terrain export (File → Export Heightmap…) --------------------------------
  //The composited LOD-0 terrain — every layer, exactly what the renderer shows at LOD 0 — read
  //through sampleHeightGridUniform (the bake-input path, so it never reads a coarse tile and
  //never depends on where the camera has been), then written by core/heightmapEncode at
  //1 px = 1 m. Every output decodes back through File → Import Heightmap… onto the same footprint.
  var _hxMaxN = 8192;                   //256 MB of Float32 — past this the sampler is the problem
  B.terrainExport = {
    FORMATS: ALand.core.heightmapEncode ? ALand.core.heightmapEncode.FORMATS : {},

    //Sample the whole world once. Resolves { grid: Float32Array n×n METRES (cell centres,
    //row 0 = −Z), n, lo, hi } | null when the terrain isn't ready.
    sample: function(onProgress){
      var d = B.director, size = B.getWorldSize();
      if(!d || !size) return Promise.resolve(null);
      var n = Math.min(_hxMaxN, Math.max(8, Math.round(Math.max(size[0], size[1]))));
      var enc = ALand.core.heightEncoding(d.mapJson), span = enc[1] - enc[0];
      return B.sampleHeightGridUniform(n, onProgress || null).then(function(g){
        if(!g) return null;
        var lo = Infinity, hi = -Infinity;
        for(var i = 0; i < g.length; i++){ var m = g[i] = enc[0] + g[i] * span; if(m < lo) lo = m; if(m > hi) hi = m; }
        return { grid: g, n: n, lo: lo, hi: hi, enc: enc };
      });
    },

    //The pixel sizes on offer for a format: [{ id, label, w, h, vertex }]. 'native' is one cell
    //per metre (centres); 'vertex' is the 2^n+1 lattice Unity's terrain wants (square pow-2
    //worlds only); SL/OpenSim regions must be whole multiples of 256.
    sizes: function(format){
      var size = B.getWorldSize() || [4096, 4096], wx = Math.round(size[0]), wz = Math.round(size[1]);
      var k = Math.min(1, _hxMaxN / Math.max(wx, wz)), nx = Math.round(wx * k), nz = Math.round(wz * k);
      if(format === 'sl-raw'){
        var sx = Math.max(256, Math.round(nx / 256) * 256), sz = Math.max(256, Math.round(nz / 256) * 256);
        return [{ id: 'native', label: sx + ' × ' + sz, w: sx, h: sz }];
      }
      var out = [{ id: 'native', label: nx + ' × ' + nz + ' · 1 px = ' + (k < 1 ? (1 / k).toFixed(2) + ' m' : '1 m'), w: nx, h: nz }];
      if(wx === wz && k === 1 && (wx & (wx - 1)) === 0) out.push({ id: 'vertex', label: (wx + 1) + ' × ' + (wz + 1) + ' · Unity', w: wx + 1, h: wz + 1, vertex: true });
      for(var f = 2; f <= 4; f *= 2) if(nx / f >= 128) out.push({ id: 'half' + f, label: Math.round(nx / f) + ' × ' + Math.round(nz / f), w: Math.round(nx / f), h: Math.round(nz / f) });
      return out;
    },

    //Encode a sample. opts: { format, size (a sizes() id), range: 'fit' | 'encoding' }.
    //Resolves { bytes, filename, w, h, blackM, whiteM } (black/white null for metres formats).
    build: function(s, opts){
      var HE = ALand.core.heightmapEncode, F = HE.FORMATS[opts.format];
      if(!F) return Promise.reject(new Error('unknown format ' + opts.format));
      var sz = B.terrainExport.sizes(opts.format).filter(function(z){ return z.id === opts.size; })[0] ||
               B.terrainExport.sizes(opts.format)[0];
      return new Promise(function(res){ setTimeout(res, 0); }).then(function(){   //let the "Writing…" paint
        var grid = _hxResample(s.grid, s.n, sz.w, sz.h, !!sz.vertex);
        var black = null, white = null;
        if(!F.metres){
          if(opts.range === 'encoding'){ black = s.enc[0]; white = s.enc[1]; }
          else { black = Math.floor(s.lo); white = Math.ceil(s.hi); if(white <= black) white = black + 1; }
        }
        var sea = B._seaLevelM ? B._seaLevelM() : null;
        var bytes = HE.encode(opts.format, grid, sz.w, sz.h, { blackM: black, whiteM: white, waterM: sea != null ? sea : 20 });
        var name = String((B._manifest && B._manifest.name) || B.projectId || 'terrain').replace(/[^\w\-]+/g, '_');
        var filename = name + '-heightmap' + (F.metres ? '' : '_' + black + '_' + white + 'm') + '.' + F.ext;
        return { bytes: bytes, filename: filename, w: sz.w, h: sz.h, blackM: black, whiteM: white };
      });
    },

    download: function(r){
      var url = URL.createObjectURL(new Blob([r.bytes], { type: 'application/octet-stream' }));
      var a = document.createElement('a'); a.href = url; a.download = r.filename;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function(){ URL.revokeObjectURL(url); }, 10000);
    }
  };

  //n×n cell-centred source → gw×gh. Cell lattice samples at (i+0.5)/gw of the world, vertex
  //lattice at i/(gw−1) (edges ON the world border). Shrinking ≥1.5× box-averages (no aliasing);
  //otherwise clamped bilinear.
  function _hxResample(src, n, gw, gh, vertex){
    if(!vertex && gw === n && gh === n) return src;
    if(!vertex && gw * 1.5 <= n && gh * 1.5 <= n) return _hmBoxDown(src, n, n, gw, gh);
    var out = new Float32Array(gw * gh);
    function at(i, g){ var u = vertex ? i / (g - 1) : (i + 0.5) / g, f = u * n - 0.5; return f < 0 ? 0 : f > n - 1 ? n - 1 : f; }
    for(var j = 0; j < gh; j++){
      var fy = at(j, gh), y0 = fy | 0, y1 = Math.min(n - 1, y0 + 1), ty = fy - y0;
      for(var i = 0; i < gw; i++){
        var fx = at(i, gw), x0 = fx | 0, x1 = Math.min(n - 1, x0 + 1), tx = fx - x0;
        out[j * gw + i] = (src[y0 * n + x0] * (1 - tx) + src[y0 * n + x1] * tx) * (1 - ty) +
                          (src[y1 * n + x0] * (1 - tx) + src[y1 * n + x1] * tx) * ty;
      }
    }
    return out;
  }

  //Run a whole-field erosion bake against the LIVE composited terrain and drop the result in
  //as a new 'add' terrain layer (non-destructive + undoable via the op log). Runs the sim in a
  //Web Worker so native-res bakes don't freeze the editor and progress is real; falls back to a
  //(blocking) main-thread run only where Workers are unavailable.
  //  params    — ErosionBake params + optional { resolution } (grid size; default = native LOD-0).
  //  applyMask  — optional 0..1 grid (resolution²) scoping WHERE the erosion lands (region/folder/
  //               selection); flow is still routed over the full surface. null = whole map.
  //  onProgress — fn(fraction0to1, phase) for the UI's progress bar.
  //Returns a Promise<layerId|null> (null = terrain not ready / no height sampled).
  B.generateErosionBake = function(params, applyMask, onProgress){
    //One bake at a time: a bake COMMITS A LAYER on completion, so re-entry (a double-click
    //racing the modal's busy state) would commit two identical layers. Unlike insolation's
    //terminate-and-restart (idempotent field), just hand back the in-flight promise.
    if(B._erosionBakePromise){
      console.warn('[a-faraway-land editor] erosion bake already running — ignoring re-entry');
      return B._erosionBakePromise;
    }
    var d = B.director;
    if(!d || !B._heightReady || !B._heightReady()) return Promise.resolve(null);
    var size = B.getWorldSize(); if(!size) return Promise.resolve(null);
    params = params || {};
    var n = (params.resolution | 0) || B.nativeBakeResolution();
    var vr = ALand.core.heightEncoding(d.mapJson);
    var vScale = (vr[1] - vr[0]) || 1;
    var geom = { spacingWorld: size[0] / n, vScale: vScale };

    //Sampling (uniform LOD-0 assembly, may fetch tiles) owns the first 15% of the
    //progress bar; the sim's own 0..1 is remapped into the remaining 85%.
    var simProgress = onProgress ? function(frac, phase){ onProgress(0.15 + 0.85 * frac, phase); } : null;
    var p = B.sampleHeightGridUniform(n, onProgress ? function(frac){ onProgress(frac * 0.15, 'sampling'); } : null)
      .then(function(grid){
        if(!grid){ console.warn('[a-faraway-land editor] erosion bake: no height sampled (terrain not streamed?)'); return null; }
        return _runSim(grid);
      });
    //Release the guard on every terminal path (done, error, worker failure, inline).
    p = p.then(function(r){ B._erosionBakePromise = null; return r; },
               function(e){ B._erosionBakePromise = null; throw e; });
    B._erosionBakePromise = p;
    return p;

    //Worker path — preferred. Transfer the sampled grid in (we don't reuse it; the worker
    //computes the applied delta against it), stream progress, commit on done.
    function _runSim(grid){
      if(typeof Worker === 'undefined') return _runInline(grid);
      return new Promise(function(resolve){
        var worker;
        try { worker = new Worker('/editor/src/erosion-worker.js'); }
        catch(err){ console.warn('[a-faraway-land editor] erosion worker spawn failed, running inline:', err); resolve(_runInline(grid)); return; }
        worker.onmessage = function(ev){
          var m = ev.data || {};
          if(m.type === 'progress'){ if(simProgress) simProgress(m.frac, m.phase); return; }
          if(m.type === 'error'){ console.error('[a-faraway-land editor] erosion bake failed:', m.message); worker.terminate(); resolve(null); return; }
          if(m.type === 'done'){
            worker.terminate();
            resolve(LBP._commitBake(m.delta, m.maps, m.w, size, vScale, params));
          }
        };
        worker.onerror = function(err){ console.error('[a-faraway-land editor] erosion worker error:', err.message); worker.terminate(); resolve(null); };
        worker.postMessage({ cmd: 'bake', grid: grid, w: n, h: n, geom: geom, params: params, applyMask: applyMask || null },
                           applyMask ? [grid.buffer, applyMask.buffer] : [grid.buffer]);
      });
    }

    //Synchronous fallback (no Worker support): blocks the main thread for the bake.
    function _runInline(grid){
      var Bake = ALand.runtime.terrain && ALand.runtime.terrain.ErosionBake;
      if(!Bake){ console.warn('[a-faraway-land editor] ErosionBake not loaded'); return null; }
      var res = Bake.run({ grid: grid, w: n, h: n, geom: geom, params: params, applyMask: applyMask || null, onProgress: simProgress });
      var delta = new Float32Array(n * n);
      for(var i = 0; i < n * n; i++) delta[i] = res.grid[i] - grid[i];
      return LBP._commitBake(delta, res.maps, n, size, vScale, params);
    }
  };
})();
