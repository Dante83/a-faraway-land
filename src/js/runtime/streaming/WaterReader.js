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
//back — which destroys the 24-bit surface height wherever depth < 255. So this file
//carries a minimal PNG decoder for exactly what save.js's _encodePngRGBA writes (8-bit
//RGBA, non-interlaced; all five scanline filters accepted for safety), inflating via
//DecompressionStream (browsers + Node ≥18).
//
//The scalar decoders mirror WaterTileExport.encode EXACTLY (the contract oracle —
//tests assert equality); they are duplicated here so the shipped runtime never needs
//the exporter loaded.

ALand.runtime = ALand.runtime || {};
ALand.runtime.streaming = ALand.runtime.streaming || {};

(function(){

  //--- minimal PNG → RGBA decode (pure, Promise) --------------------------------------
  function decodePngRGBA(bytes){
    try {
      var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      var p = 8, w = 0, h = 0, idat = [], idatLen = 0;
      while(p + 8 <= bytes.length){
        var len = dv.getUint32(p);
        var type = String.fromCharCode(bytes[p + 4], bytes[p + 5], bytes[p + 6], bytes[p + 7]);
        var dataOff = p + 8;
        if(type === 'IHDR'){
          w = dv.getUint32(dataOff); h = dv.getUint32(dataOff + 4);
          var bitDepth = bytes[dataOff + 8], colorType = bytes[dataOff + 9], interlace = bytes[dataOff + 12];
          if(bitDepth !== 8 || colorType !== 6 || interlace !== 0)
            return Promise.reject(new Error('WaterReader: unsupported PNG layout (want 8-bit RGBA non-interlaced)'));
        } else if(type === 'IDAT'){
          idat.push(bytes.subarray(dataOff, dataOff + len)); idatLen += len;
        } else if(type === 'IEND'){ break; }
        p = dataOff + len + 4;
      }
      if(!w || !h || !idatLen) return Promise.reject(new Error('WaterReader: malformed PNG'));
      var z = new Uint8Array(idatLen), zo = 0;
      for(var i = 0; i < idat.length; i++){ z.set(idat[i], zo); zo += idat[i].length; }
      if(typeof DecompressionStream === 'undefined')
        return Promise.reject(new Error('WaterReader: DecompressionStream unavailable'));
      var ds = new DecompressionStream('deflate');
      var stream = new Blob([z]).stream().pipeThrough(ds);
      return new Response(stream).arrayBuffer().then(function(buf){
        var raw = new Uint8Array(buf);
        var stride = w * 4, out = new Uint8Array(w * h * 4);
        for(var y = 0; y < h; y++){
          var ro = y * (stride + 1), oo = y * stride, filter = raw[ro], x;
          var po = oo - stride;                       //previous (up) scanline in out
          switch(filter){
            case 0:
              out.set(raw.subarray(ro + 1, ro + 1 + stride), oo);
              break;
            case 1: //Sub
              for(x = 0; x < stride; x++)
                out[oo + x] = (raw[ro + 1 + x] + (x >= 4 ? out[oo + x - 4] : 0)) & 255;
              break;
            case 2: //Up
              for(x = 0; x < stride; x++)
                out[oo + x] = (raw[ro + 1 + x] + (y > 0 ? out[po + x] : 0)) & 255;
              break;
            case 3: //Average
              for(x = 0; x < stride; x++){
                var a3 = x >= 4 ? out[oo + x - 4] : 0, b3 = y > 0 ? out[po + x] : 0;
                out[oo + x] = (raw[ro + 1 + x] + ((a3 + b3) >> 1)) & 255;
              }
              break;
            case 4: //Paeth
              for(x = 0; x < stride; x++){
                var a4 = x >= 4 ? out[oo + x - 4] : 0, b4 = y > 0 ? out[po + x] : 0,
                    c4 = (x >= 4 && y > 0) ? out[po + x - 4] : 0;
                var pp = a4 + b4 - c4, pa = Math.abs(pp - a4), pb = Math.abs(pp - b4), pc = Math.abs(pp - c4);
                out[oo + x] = (raw[ro + 1 + x] + ((pa <= pb && pa <= pc) ? a4 : (pb <= pc ? b4 : c4))) & 255;
              }
              break;
            default:
              throw new Error('WaterReader: bad PNG filter ' + filter);
          }
        }
        return { w: w, h: h, data: out };
      });
    } catch(e){ return Promise.reject(e); }
  }

  //--- scalar decoders — the exact inverse of WaterTileExport.encode ------------------
  function depthFromByte(b, maxDepth){ var t = b / 255; return t * t * maxDepth; }
  function velFrom16(raw, range){ return (raw - 32768) / 32767 * range; }

  //Bilinear sample over one decoded tile trio (edge-aligned texels, texel 0 ON the min
  //edge — the height-tile convention). Mirrors WaterTileExport._sample's bilinear
  //branch: depth over all corners (dry = 0), level renormalised over WET corners only,
  //type from the wettest-weighted corner. Pure — Node tests drive it directly.
  function sampleTile(tile, fx, fy, ranges){
    var t = tile.w, L = tile.level, F = tile.flow, C = tile.cls;
    if(fx < 0) fx = 0; else if(fx > t - 1) fx = t - 1;
    if(fy < 0) fy = 0; else if(fy > t - 1) fy = t - 1;
    var x0 = fx | 0, y0 = fy | 0;
    var x1 = x0 < t - 1 ? x0 + 1 : x0, y1 = y0 < t - 1 ? y0 + 1 : y0;
    var tx = fx - x0, tz = fy - y0;
    var idx = [y0 * t + x0, y0 * t + x1, y1 * t + x0, y1 * t + x1];
    var wt  = [(1 - tx) * (1 - tz), tx * (1 - tz), (1 - tx) * tz, tx * tz];
    var out = { depth: 0, level: 0, vx: 0, vz: 0, energy: 0, type: 0 };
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
        if(wk > bestW){ bestW = wk; out.type = C[o + 1]; }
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
  WaterReader.decode = { depthFromByte: depthFromByte, velFrom16: velFrom16 };

  if(typeof module !== 'undefined' && module.exports) module.exports = WaterReader;
})();
