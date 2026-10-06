//streaming/WaterReader — the first CPU read of the exported water tile stack: water
//depth/surface/velocity at a world point, for the navmesh bake's runtime twin
//(wade/swim zones), the avatar ground query, and anything else that needs to know
//"is there water here and how deep" without the shader.
//
//Reads the three water sources save.js exports (waterLevel/waterFlow/waterClass —
//a-land-water-contract §2) at LOD 0, decoding tiles ON DEMAND into a small LRU.
//Queries are SYNCHRONOUS and null-safe: an undecoded tile kicks off a background
//fetch and answers null (no water KNOWN yet) — per-frame callers warm the cache in a
//frame or two. A missing tile is all-dry by contract, and the `simulation.wetTiles`
//index lets us mark dry tiles without ever fetching a 404.
//
//DECODING NEVER TOUCHES CANVAS. Water tiles carry data in the alpha channel (level.A
//= depth mask), and a drawImage/getImageData round-trip premultiplies — RGB×A/255 and
//back — which destroys the 24-bit surface height wherever depth < 255. The hand-rolled
//decoder that avoids this now lives in streaming/PngDecode.js (three tile stacks share
//it); WaterReader re-exports it unchanged as WaterReader.decodePngRGBA.
//
//The scalar decoders mirror WaterTileExport.encode EXACTLY (the contract oracle —
//tests assert equality); they are duplicated here so the shipped runtime never needs
//the exporter loaded.

ALand.runtime = ALand.runtime || {};
ALand.runtime.streaming = ALand.runtime.streaming || {};

(function(){

  //--- PNG → RGBA decode ---------------------------------------------------------------
  //Hoisted to streaming/PngDecode.js once three tile stacks needed it (water, navmesh,
  //light). Resolved lazily rather than captured at load time so script order stays free,
  //and still re-exported below as WaterReader.decodePngRGBA — NavmeshRuntime and the water
  //tests reach for it there, and there is no reason to make them move.
  function decodePngRGBA(bytes){
    var d = ALand.runtime.streaming.decodePngRGBA;
    if(!d) return Promise.reject(new Error('WaterReader: streaming/PngDecode.js not loaded'));
    return d(bytes);
  }

  //--- scalar decoders — the exact inverse of WaterTileExport.encode ------------------
  function depthFromByte(b, maxDepth){ var t = b / 255; return t * t * maxDepth; }
  function velFrom16(raw, range){ return (raw - 32768) / 32767 * range; }
  function bodyFromByte(b){ return b > 0 ? b - 1 : null; }

  //Bilinear sample over one decoded tile trio (edge-aligned texels, texel 0 ON the min
  //edge — the height-tile convention). Mirrors WaterTileExport._sample's bilinear
  //branch: depth over all corners (dry = 0), level renormalised over WET corners only,
  //type and body from the wettest-weighted corner (body: index into simulation.bodies[],
  //null for rivers and pre-Phase-8 tiles, whose class.B is 0). Pure — Node tests drive it.
  function sampleTile(tile, fx, fy, ranges){
    var t = tile.w, L = tile.level, F = tile.flow, C = tile.cls;
    if(fx < 0) fx = 0; else if(fx > t - 1) fx = t - 1;
    if(fy < 0) fy = 0; else if(fy > t - 1) fy = t - 1;
    var x0 = fx | 0, y0 = fy | 0;
    var x1 = x0 < t - 1 ? x0 + 1 : x0, y1 = y0 < t - 1 ? y0 + 1 : y0;
    var tx = fx - x0, tz = fy - y0;
    var idx = [y0 * t + x0, y0 * t + x1, y1 * t + x0, y1 * t + x1];
    var wt  = [(1 - tx) * (1 - tz), tx * (1 - tz), (1 - tx) * tz, tx * tz];
    var out = { depth: 0, level: 0, vx: 0, vz: 0, energy: 0, type: 0, body: null };
    var wetW = 0, bestW = -1;
    for(var k = 0; k < 4; k++){
      var o = idx[k] * 4, wk = wt[k];
      if(!wk) continue;
      var db = L[o + 3];
      var d = depthFromByte(db, ranges.maxDepth);
      out.depth += d * wk;
      out.vx += velFrom16((F[o] << 8) | F[o + 1], ranges.velocityRange) * wk;
      out.vz += velFrom16((F[o + 2] << 8) | F[o + 3], ranges.velocityRange) * wk;
      out.energy += (C[o] / 255) * wk;
      if(db > 0){
        var n = ((L[o] << 16) | (L[o + 1] << 8) | L[o + 2]) / 16777215;
        out.level += (ranges.vr0 + n * ranges.vScale) * wk;
        wetW += wk;
        if(wk > bestW){ bestW = wk; out.type = C[o + 1]; out.body = bodyFromByte(C[o + 2]); }
      }
    }
    if(wetW > 0) out.level /= wetW; else return null;   //fully dry footprint
    if(!(out.depth > 0)) return null;
    return out;
  }

  //--- the reader ---------------------------------------------------------------------
  //new WaterReader(director) — null-safe forever: if the map has no water sources or
  //no simulation block, available === false and getWaterAt always answers null.
  function WaterReader(director){
    this.director = director;
    var mj = director && director.mapJson;
    var src = mj && mj.sources && mj.sources.waterLevel;
    this.sim = (mj && mj.simulation) || null;
    this.available = !!(src && this.sim && typeof fetch !== 'undefined');
    this.tileSize = src ? src.tileSize : 0;
    //wetTiles index (lod → [[x,y],…]) marks dry tiles without a 404 round-trip.
    this._wet = null;
    if(this.sim && this.sim.wetTiles && this.sim.wetTiles[0]){
      this._wet = {};
      var list = this.sim.wetTiles[0];
      for(var i = 0; i < list.length; i++) this._wet[list[i][0] + '_' + list[i][1]] = true;
    }
    this._cache = new Map();      //key → {level,flow,cls,w} | 'dry' | 'loading'
    this._max = 32;
  }

  //Is getWaterAt's answer here AUTHORITATIVE? null means "dry" only when this is true; while
  //a tile is loading (or not yet asked for) it means "not known yet". A scan that looks for the
  //EDGE of water (the lake-shore sound) must not read a loading tile as a shoreline.
  WaterReader.prototype.isKnownAt = function(worldX, worldZ){
    if(!this.available) return false;
    var span = this.tileSize;
    var x = Math.floor(worldX / span), y = Math.floor(worldZ / span);
    if(x < 0 || y < 0) return true;
    var key = x + '_' + y;
    if(this._wet && !this._wet[key]) return true;
    var entry = this._cache.get(key);
    if(!entry){ this._load(x, y, key); return false; }
    return entry !== 'loading';
  };

  WaterReader.prototype.getWaterAt = function(worldX, worldZ){
    if(!this.available) return null;
    var span = this.tileSize;                          //lod-0 tile span in metres
    var x = Math.floor(worldX / span), y = Math.floor(worldZ / span);
    if(x < 0 || y < 0) return null;
    var key = x + '_' + y;
    if(this._wet && !this._wet[key]) return null;      //indexed dry — free answer
    var entry = this._cache.get(key);
    if(entry === 'dry') return null;
    if(entry === 'loading') return null;
    if(!entry){ this._load(x, y, key); return null; }
    //Water level tiles are normalised against the same envelope as height tiles.
    var vr = ALand.core.heightEncoding(this.director.mapJson);
    var t = entry.w;
    var fx = (worldX - x * span) / span * (t - 1);
    var fy = (worldZ - y * span) / span * (t - 1);
    return sampleTile(entry, fx, fy, {
      maxDepth: this.sim.maxDepth || 60,
      velocityRange: this.sim.velocityRange || 16,
      vr0: vr[0], vScale: vr[1] - vr[0]
    });
  };

  WaterReader.prototype._load = function(x, y, key){
    var self = this;
    this._cache.set(key, 'loading');
    var urls = ['waterLevel', 'waterFlow', 'waterClass'].map(function(s){
      return self.director._urlForTile(s, 0, x, y);
    });
    Promise.all(urls.map(function(u){
      return fetch(u).then(function(r){
        if(!r.ok) return null;
        return r.arrayBuffer().then(function(buf){ return decodePngRGBA(new Uint8Array(buf)); });
      })['catch'](function(){ return null; });
    })).then(function(tiles){
      if(!tiles[0]){ self._cache.set(key, 'dry'); return; }   //missing level tile = all-dry
      var w = tiles[0].w;
      //Flow/class tiles should exist alongside level; degrade to still/empty if not
      //(flow's "still" is raw 32768 = hi-byte 128 per axis, class's empty is all-zero).
      var flow = tiles[1] ? tiles[1].data : new Uint8Array(w * w * 4);
      if(!tiles[1]) for(var i = 0; i < flow.length; i += 4){ flow[i] = 128; flow[i + 2] = 128; }
      var entry = { w: w, level: tiles[0].data, flow: flow,
                    cls: tiles[2] ? tiles[2].data : new Uint8Array(w * w * 4) };
      self._cache.set(key, entry);
      if(self._cache.size > self._max){
        for(var k of self._cache.keys()){
          if(self._cache.get(k) !== 'loading'){ self._cache['delete'](k); break; }
        }
      }
    })['catch'](function(){ self._cache.set(key, 'dry'); });
  };

  ALand.runtime.streaming.WaterReader = WaterReader;
  //Pure pieces exposed for Node tests (decode roundtrip vs WaterTileExport.encode).
  WaterReader.decodePngRGBA = decodePngRGBA;
  WaterReader.sampleTile = sampleTile;
  WaterReader.decode = { depthFromByte: depthFromByte, velFrom16: velFrom16, bodyFromByte: bodyFromByte };

  if(typeof module !== 'undefined' && module.exports) module.exports = WaterReader;
})();
