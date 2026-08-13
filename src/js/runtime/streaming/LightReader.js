//streaming/LightReader — the CPU read of the exported lighting bake: how open the sky is
//at a world point, how occluded it is, and how much baked irradiance sits on the ground.
//
//The sibling of WaterReader, over the two pyramids exportLightTiles writes (schema.js
//`lighting`): `tiles/light` (ao / bent normal XZ / sky visibility) and `tiles/light-gi`
//(sqrt-encoded irradiance). Decoded on demand at LOD 0 into a small LRU, with the `wrote`
//index consulted first so a tile that was never written costs nothing. Two whole-world
//sidecars ride along beside the pyramids — the SH probe volume (loadProbes) and the terrain's
//sun self-shadow atlas (loadHorizon) — each fetched once and memoised.
//
//ONE SEMANTIC DIFFERENCE FROM WaterReader, and it matters. Water's "no tile" means null —
//there is no water, and the caller asked a question with no answer. Light's "no tile" means
//a VALUE: open and unlit (ao 1, bent normal up, skyVis 1, zero irradiance), which is the
//dry-tile rule from the exporter's own omission test. So a known-absent tile returns
//DEFAULT_OPEN, and `null` is reserved strictly for "not loaded yet, ask again next frame".
//A caller that treats null as darkness will flash black on every tile boundary; a caller
//that treats DEFAULT_OPEN as darkness has misread the contract.
//
//DECODING NEVER TOUCHES CANVAS — the light tile's alpha carries sky visibility, and a
//canvas round-trip premultiplies. streaming/PngDecode.js is the shared hand-rolled decoder.
//
//The scalar decoders mirror LightTileExport.encode EXACTLY (tests assert byte-for-byte
//equality across the whole 0..255 domain); they are duplicated here so a shipped runtime
//never has to load the exporter, which is bake-time-only code.

ALand.runtime = ALand.runtime || {};
ALand.runtime.streaming = ALand.runtime.streaming || {};

(function(){

  //--- scalar decoders — the exact inverse of LightTileExport.encode -------------------
  function irrFromByte(b, range){ var t = b / 255; return t * t * range; }
  function snFromByte(b){ return (b / 255) * 2 - 1; }

  //And the inverse of save.js exportHorizonShadow's packing: a skyline angle in
  //[-PI/2, +PI/2] as 16 bits big-endian across R (high) and G (low). ~4.8e-5 rad per step,
  //far finer than u_horizonSoft's penumbra, so the quantisation is invisible.
  function angleFromRG(r, g){ return (((r << 8) | g) / 65535) * Math.PI - Math.PI / 2; }

  //What a texel means where no tile was written. Frozen: callers compare against it, and
  //one mutated field would silently relight a world.
  var DEFAULT_OPEN = { ao: 1, bentX: 0, bentZ: 1, skyVis: 1, irrR: 0, irrG: 0, irrB: 0 };
  if(Object.freeze) Object.freeze(DEFAULT_OPEN);

  //Bilinear sample over one decoded tile pair (edge-aligned texels, texel 0 ON the min
  //edge — matching LightTileExport.buildTile's step = span/(t-1)). Simpler than water's:
  //every channel is unconditional, there is no wet/dry renormalisation to do. Pure, so
  //Node tests drive it directly.
  function sampleTile(tile, fx, fy, range){
    var t = tile.w, L = tile.light, G = tile.gi;
    if(fx < 0) fx = 0; else if(fx > t - 1) fx = t - 1;
    if(fy < 0) fy = 0; else if(fy > t - 1) fy = t - 1;
    var x0 = fx | 0, y0 = fy | 0;
    var x1 = x0 < t - 1 ? x0 + 1 : x0, y1 = y0 < t - 1 ? y0 + 1 : y0;
    var tx = fx - x0, tz = fy - y0;
    var idx = [y0 * t + x0, y0 * t + x1, y1 * t + x0, y1 * t + x1];
    var wt  = [(1 - tx) * (1 - tz), tx * (1 - tz), (1 - tx) * tz, tx * tz];
    var out = { ao: 0, bentX: 0, bentZ: 0, skyVis: 0, irrR: 0, irrG: 0, irrB: 0 };
    for(var k = 0; k < 4; k++){
      var o = idx[k] * 4, w = wt[k];
      if(!w) continue;
      out.ao     += (L[o] / 255) * w;
      out.bentX  += snFromByte(L[o + 1]) * w;
      out.bentZ  += snFromByte(L[o + 2]) * w;
      out.skyVis += (L[o + 3] / 255) * w;
      //Irradiance interpolates in DECODED lux, not in encoded bytes: the encoding is
      //sqrt-companded, so blending bytes would bend the falloff toward the bright end.
      out.irrR += irrFromByte(G[o], range) * w;
      out.irrG += irrFromByte(G[o + 1], range) * w;
      out.irrB += irrFromByte(G[o + 2], range) * w;
    }
    return out;
  }

  //--- the reader ---------------------------------------------------------------------
  //new LightReader(director) — null-safe forever: with no `lighting` block in map.json,
  //available === false and every query answers the open-and-unlit default.
  function LightReader(director){
    this.director = director;
    var mj = director && director.mapJson;
    var cfg = (mj && mj.lighting) || null;
    this.cfg = cfg;
    var src = mj && mj.sources && mj.sources.light;
    this.available = !!(cfg && cfg.tiles && src && typeof fetch !== 'undefined');
    this.tileSize = src ? src.tileSize : 0;
    this.range = (cfg && cfg.giTiles && cfg.giTiles.irradianceRange) || 64;
    //The `wrote` index (lod → [[x,y],…]) tells us a tile is open WITHOUT a 404. On a
    //static host that is not an optimisation: TileStreamer negative-caches failures
    //permanently, so 404-hunting would poison tiles for the session.
    this._wrote = null;
    var list = cfg && cfg.tiles && cfg.tiles.wrote && cfg.tiles.wrote[0];
    if(list){
      this._wrote = {};
      for(var i = 0; i < list.length; i++) this._wrote[list[i][0] + '_' + list[i][1]] = true;
    }
    this._cache = new Map();      //key → {light,gi,w} | 'open' | 'loading'
    this._max = 32;
    this._probes = null;          //resolved probe volume, once loadProbes() lands
    this._probePromise = null;
    this._horizon = null;         //likewise for the sun self-shadow atlas
    this._horizonPromise = null;
  }

  //Full lighting at a world point. Returns DEFAULT_OPEN where no tile was written, a
  //sampled record where one is decoded, and null ONLY while a tile is still in flight.
  LightReader.prototype.getLightAt = function(worldX, worldZ){
    if(!this.available) return DEFAULT_OPEN;
    var span = this.tileSize;
    var x = Math.floor(worldX / span), y = Math.floor(worldZ / span);
    if(x < 0 || y < 0) return DEFAULT_OPEN;               //outside the map is open sky
    var key = x + '_' + y;
    if(this._wrote && !this._wrote[key]) return DEFAULT_OPEN;   //indexed open — free answer
    var entry = this._cache.get(key);
    if(entry === 'open') return DEFAULT_OPEN;
    if(entry === 'loading') return null;
    if(!entry){ this._load(x, y, key); return null; }
    var t = entry.w;
    var fx = (worldX - x * span) / span * (t - 1);
    var fy = (worldZ - y * span) / span * (t - 1);
    return sampleTile(entry, fx, fy, this.range);
  };

  //Scalar conveniences — what vegetation, weather and avatar code actually asks for.
  //These answer the OPEN default rather than null while a tile loads, because a caller
  //asking "how much sky is here" every frame wants a usable number, not a flicker.
  LightReader.prototype.getSkyVisibilityAt = function(x, z){
    var s = this.getLightAt(x, z); return s ? s.skyVis : DEFAULT_OPEN.skyVis;
  };
  LightReader.prototype.getAOAt = function(x, z){
    var s = this.getLightAt(x, z); return s ? s.ao : DEFAULT_OPEN.ao;
  };
  //Baked irradiance in LUX, [r,g,b]. Zero where nothing was baked.
  LightReader.prototype.getIrradianceAt = function(x, z){
    var s = this.getLightAt(x, z);
    return s ? [s.irrR, s.irrG, s.irrB] : [0, 0, 0];
  };

  //Warm every lod-0 tile within radiusM of a point. The object streamer and the future
  //per-patch light path both need exactly this call; having it now means adding them later
  //does not mean touching every caller.
  LightReader.prototype.prefetch = function(worldX, worldZ, radiusM){
    if(!this.available) return 0;
    var span = this.tileSize, n = 0;
    var x0 = Math.floor((worldX - radiusM) / span), x1 = Math.floor((worldX + radiusM) / span);
    var y0 = Math.floor((worldZ - radiusM) / span), y1 = Math.floor((worldZ + radiusM) / span);
    for(var y = Math.max(0, y0); y <= y1; y++) for(var x = Math.max(0, x0); x <= x1; x++){
      var key = x + '_' + y;
      if(this._wrote && !this._wrote[key]) continue;
      if(this._cache.get(key)) continue;
      this._load(x, y, key); n++;
    }
    return n;
  };

  LightReader.prototype._load = function(x, y, key){
    var self = this;
    this._cache.set(key, 'loading');
    var d = this.director;
    var urls = [d._urlForTile('light', 0, x, y), d._urlForTile('lightGI', 0, x, y)];
    var dec = ALand.runtime.streaming.decodePngRGBA;
    Promise.all(urls.map(function(u){
      return fetch(u).then(function(r){
        if(!r.ok) return null;
        return r.arrayBuffer().then(function(buf){ return dec(new Uint8Array(buf)); });
      })['catch'](function(){ return null; });
    })).then(function(tiles){
      if(!tiles[0]){ self._cache.set(key, 'open'); return; }   //missing light tile = open
      var w = tiles[0].w;
      //Both payloads are written together or not at all, so a present light tile with a
      //missing GI sibling is a corrupt export, not a valid state. Degrade to unlit and say
      //so once — silently zeroing it would present a broken build as a dark one.
      if(!tiles[1] && !self._warnedGI){
        self._warnedGI = true;
        console.warn('[a-land LightReader] tiles/light/0/' + key + '.png exists but its ' +
                     'tiles/light-gi sibling does not — the export is incomplete (buildTile ' +
                     'emits both payloads or neither). Treating baked irradiance as zero.');
      }
      self._cache.set(key, { w: w, light: tiles[0].data,
                             gi: tiles[1] ? tiles[1].data : new Uint8Array(w * w * 4) });
      if(self._cache.size > self._max){
        for(var k of self._cache.keys()){
          if(self._cache.get(k) !== 'loading'){ self._cache['delete'](k); break; }
        }
      }
    })['catch'](function(){ self._cache.set(key, 'open'); });
  };

  //Fetch the SH probe volume. Resolves to an object shaped EXACTLY like the subset
  //ObjectMaterial.setProbeVolume reads off a live bake — {probes, dims, bounds, stride} —
  //so the disk path and the in-editor path hand it the same thing and no adapter exists
  //to drift. Resolves null when the world shipped no probes.
  LightReader.prototype.loadProbes = function(){
    if(this._probePromise) return this._probePromise;
    var cfg = this.cfg && this.cfg.probes;
    if(!cfg || !cfg.file || typeof fetch === 'undefined') return Promise.resolve(null);
    var self = this;
    var url = this.director._urlForFile ? this.director._urlForFile(cfg.file) : cfg.file;
    this._probePromise = fetch(url).then(function(r){
      if(!r.ok) throw new Error('probes ' + r.status);
      return r.arrayBuffer();
    }).then(function(buf){
      //Float32Array over a host ArrayBuffer is host-endian; every platform we target is
      //little-endian, which is what the manifest declares. Check rather than assume — a
      //big-endian host would read plausible-looking garbage, which is the worst failure.
      if(cfg.endian && cfg.endian !== 'little'){
        console.warn('[a-land LightReader] probe file declares endian "' + cfg.endian + '"; only little is supported');
        return null;
      }
      var out = {
        probes: new Float32Array(buf),
        dims: cfg.dims,           //OBJECT {nx,ny,nz} — see schema.js
        bounds: cfg.bounds,       //NESTED {min,max}  — see schema.js
        stride: cfg.stride || 27
      };
      var d = out.dims || {};
      var want = (d.nx | 0) * (d.ny | 0) * (d.nz | 0) * out.stride;
      if(want && out.probes.length !== want){
        console.warn('[a-land LightReader] lighting-probes.bin has ' + out.probes.length +
                     ' floats, manifest describes ' + want + ' (' + d.nx + '×' + d.ny + '×' + d.nz +
                     ' × stride ' + out.stride + ') — refusing to sample a mismatched grid');
        return null;
      }
      self._probes = out;
      return out;
    })['catch'](function(e){
      console.warn('[a-land LightReader] probe load failed:', e);
      return null;
    });
    return this._probePromise;
  };

  //Fetch the terrain's sun self-shadow atlas: per-texel skyline angles, one slice per
  //compass azimuth, tiled cols×rows into one image. Resolves an object shaped EXACTLY like
  //the live one layer-bridge stamps after an insolation bake, so TerrainDirector's disk path
  //and its editor path hand setHorizonShadow the same thing and no adapter exists to drift.
  //Resolves null when the world shipped no atlas.
  //
  //DELIBERATELY INDEPENDENT OF `this.available`, which needs light TILES. The horizon is a
  //separate bake product: a world can ship a sun shadow and no light tiles, and that world
  //still deserves its shadows.
  //
  //One lossy edge, documented so it isn't mistaken for a bug: HorizonBake's NO_HORIZON
  //sentinel is -PI, outside the encodable range, so the exporter clamps it and it decodes
  //back as -PI/2. Both mean "nothing ever occludes this texel" — the sun's elevation cannot
  //reach -PI/2 — so the two are indistinguishable in use.
  LightReader.prototype.loadHorizon = function(){
    if(this._horizonPromise) return this._horizonPromise;
    var cfg = this.cfg && this.cfg.horizon;
    if(!cfg || !cfg.file || typeof fetch === 'undefined') return Promise.resolve(null);
    var self = this;
    var url = this.director._urlForFile ? this.director._urlForFile(cfg.file) : cfg.file;
    this._horizonPromise = fetch(url).then(function(r){
      if(!r.ok) throw new Error('horizon ' + r.status);
      return r.arrayBuffer();
    }).then(function(buf){
      //Hand-rolled decode, never a canvas: the angle lives across two channels and a
      //drawImage round-trip premultiplies by alpha. Same rule as the light tiles above.
      return ALand.runtime.streaming.decodePngRGBA(new Uint8Array(buf));
    }).then(function(png){
      if(cfg.encoding && cfg.encoding !== 'rg16-halfpi'){
        console.warn('[a-land LightReader] horizon atlas declares encoding "' + cfg.encoding +
                     '"; only rg16-halfpi is supported');
        return null;
      }
      //The atlas layout is derivable from the slice size and the grid, so a manifest that
      //disagrees with the pixels it describes means a stale map.json next to a fresh PNG
      //(or the reverse). Sampling that would smear one azimuth's skyline over another's.
      var texW = cfg.texW | 0, texH = cfg.texH | 0;
      var cols = cfg.cols | 0, rows = cfg.rows | 0, w = cfg.w | 0, h = cfg.h | 0;
      if(png.w !== texW || png.h !== texH || cols * w !== texW || rows * h !== texH){
        console.warn('[a-land LightReader] horizon.png is ' + png.w + '×' + png.h +
                     ', manifest describes ' + texW + '×' + texH + ' (' + cols + '×' + rows +
                     ' slices of ' + w + '×' + h + ') — refusing to sample a mismatched atlas');
        return null;
      }
      var src = png.data, n = texW * texH, data = new Float32Array(n);
      for(var i = 0; i < n; i++){
        var o = i * 4;
        data[i] = angleFromRG(src[o], src[o + 1]);
      }
      var out = { data: data, texW: texW, texH: texH, cols: cols, rows: rows,
                  K: cfg.K | 0, w: w, h: h,
                  worldX: cfg.worldX, worldZ: cfg.worldZ };
      self._horizon = out;
      return out;
    })['catch'](function(e){
      console.warn('[a-land LightReader] horizon load failed:', e);
      return null;
    });
    return this._horizonPromise;
  };

  //Cosine-convolved irradiance from the probe volume for a surface normal, once probes
  //have landed. [0,0,0] before that — same "ask again next frame" contract as the tiles.
  LightReader.prototype.getProbeIrradiance = function(x, y, z, nx, ny, nz){
    if(!this._probes) return [0, 0, 0];
    return ALand.core.lights.sampleProbes(this._probes, x, y, z, nx, ny, nz);
  };

  ALand.runtime.streaming.LightReader = LightReader;
  //Pure pieces exposed for Node tests (decode equality vs LightTileExport.encode).
  LightReader.sampleTile = sampleTile;
  LightReader.DEFAULT_OPEN = DEFAULT_OPEN;
  LightReader.decode = { irrFromByte: irrFromByte, snFromByte: snFromByte,
                         angleFromRG: angleFromRG };
  if(typeof module !== 'undefined' && module.exports) module.exports = LightReader;
})();
