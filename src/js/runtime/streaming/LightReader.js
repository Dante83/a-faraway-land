//streaming/LightReader — the CPU read of the exported lighting bake: how open the sky is
//at a world point, how occluded it is, and how much baked irradiance sits on the ground.
//
//The sibling of WaterReader, over the two pyramids exportLightTiles writes (schema.js
//`lighting`): `tiles/light` (ao / bent normal XZ / sky visibility) and `tiles/light-gi`
//(sqrt-encoded irradiance). Decoded on demand at LOD 0 into a small LRU, with the `wrote`
//index consulted first so a tile that was never written costs nothing. One whole-world
//sidecar rides along beside the pyramids — the SH probe volume (loadProbes) — fetched once
//and memoised.
//
//THE SUN SELF-SHADOW IS NOT HERE ANY MORE. `lighting.horizon` used to name a 55.6 MB atlas
//PNG that loadHorizon fetched and unpacked; it is now a DESCRIPTOR and the atlas is
//recomputed on the client by runtime/terrain/HorizonRuntime.js. Nothing in this file reads
//that key — TerrainDirector.adoptExportedLighting hands it straight to the rebuilder.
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

  //What a texel means where no tile was written. Frozen: callers compare against it, and
  //one mutated field would silently relight a world.
  //bentX/bentZ are the XZ COMPONENTS of the unit bent normal (Y is reconstructed), so "up"
  //is (0, 0). It read bentZ 1 until 2026-10-06 — a normal lying flat along +Z, whose
  //reconstructed Y is 0, which bled into the ground bounce at every written/unwritten edge.
  var DEFAULT_OPEN = { ao: 1, bentX: 0, bentZ: 0, skyVis: 1, irrR: 0, irrG: 0, irrB: 0 };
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
      //⚠ THE GPU DOES THE OTHER ONE. terrain.frag's hardware bilinear filters the sqrt
      //BYTES and squares after, so between texels the shader reads a little darker than
      //this (the square of a mean is at most the mean of the squares). Exact at texel
      //centres, small between them, and only fixable on the GPU with float textures — so
      //documented, not chased. Don't "fix" this side to match; it is the correct one.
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

  //Fetch the SH probe volume. Resolves to a probe volume (core/lights.decodeProbeFile) that
  //ObjectMaterial.setProbeVolume and lights.sampleProbes both take — the same shape a live
  //bake has, with `packedHalf`/`packed` in place of L2 `probes` for the shipped format.
  //Resolves null when the world shipped no probes.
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
      //Typed arrays over a host ArrayBuffer are host-endian; every platform we target is
      //little-endian, which is what the manifest declares. Check rather than assume — a
      //big-endian host would read plausible-looking garbage, which is the worst failure.
      if(cfg.endian && cfg.endian !== 'little'){
        console.warn('[a-land LightReader] probe file declares endian "' + cfg.endian + '"; only little is supported');
        return null;
      }
      //Both the shipped L1/half format and the older L2/float32 one (core/lights.decodeProbeFile).
      var out;
      try { out = ALand.core.lights.decodeProbeFile(buf, cfg); }
      catch(e){
        console.warn('[a-land LightReader] lighting-probes.bin does not match its manifest (' + e.message +
                     ') — refusing to sample a mismatched grid');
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

  //Which lod of the light pyramid to stitch into the runtime's one world-space lightmap
  //(TerrainDirector.setLightingFromDisk): the COARSEST whose texel pitch still matches the
  //bake's own (surface.texels over surface.extent). Coarser throws resolution away; finer
  //only multiplies fetches and bytes, because every tile was resampled from that one bake
  //and cannot hold more than it did. A tile of tileSize texels at lod L spans tileSize·2^L m,
  //edge-aligned, so its pitch is tileSize·2^L/(tileSize-1); 5% slack lets a 4.016 m lod
  //stand in for a 4 m bake. Capped so the atlas stays under STITCH_MAX_TEXELS a side.
  //No surface block (a map from before it was written) → maxLod, the old behaviour.
  LightReader.STITCH_MAX_TEXELS = 8192;
  LightReader.stitchLod = function(cfg){
    var tiles = (cfg && cfg.tiles) || {}, surf = (cfg && cfg.surface) || {};
    var maxLod = tiles.maxLod || 0, ts = tiles.tileSize || 0;
    var ext = surf.extent, n = surf.texels;
    if(!(ts > 1) || !ext || !(n > 0)) return maxLod;
    var worldM = Math.max(ext[0], ext[1]), bakePitch = worldM / n;
    for(var L = maxLod; L >= 0; L--){
      var span = ts * Math.pow(2, L);
      if(Math.ceil(worldM / span) * (ts - 1) + 1 > LightReader.STITCH_MAX_TEXELS) return Math.min(maxLod, L + 1);
      if(span / (ts - 1) <= bakePitch * 1.05) return L;
    }
    return 0;
  };
  LightReader.decode = { irrFromByte: irrFromByte, snFromByte: snFromByte };
  if(typeof module !== 'undefined' && module.exports) module.exports = LightReader;
})();
