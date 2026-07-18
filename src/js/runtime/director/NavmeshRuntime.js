//director/NavmeshRuntime — the runtime consumer of the navmesh bake (echo-engine
//style: every hook optional, null-safe degrade, bake-offline/answer-at-runtime).
//
//Data sources, in priority order:
//  1. a LIVE NavmeshBake result (the editor parks one after Bake Navmesh — freshest,
//     and the oracle the tile path must agree with),
//  2. exported navmesh tiles (map.json sources.navmesh + the navmesh.json sidecar
//     map.json's `physics` block points at), decoded on demand into a small LRU —
//     premultiply-safe (WaterReader's raw PNG decoder; A carries zone|flags),
//  3. LIVE DERIVATION through NavmeshQueryCore/movement.js — the missing-tile
//     contract: a missing tile is "derive it", never "unknown".
//
//All public queries ride NavmeshQueryCore with a ctx built over the director's own
//samplers, so editor and shipped runtime answer through the same code.

ALand.runtime = ALand.runtime || {};
ALand.runtime.director = ALand.runtime.director || {};

(function(){

  function NavmeshRuntime(director){
    this.director = director;
    this.manifest = null;
    this.available = false;                     //true once navmesh.json validated
    this.surfaces = [];                         //object walkable patches (multi-level pass)
    this._liveField = null;
    this._liveSampler = null;
    this._tiles = new Map();                    //tileKey → {t, data} | 'missing' | 'loading'
    this._max = 32;
    var mj = director && director.mapJson;
    if(mj && mj.physics && mj.physics.url && typeof fetch !== 'undefined') this._boot(mj.physics.url);
  }

  NavmeshRuntime.prototype._boot = function(url){
    var self = this, d = this.director;
    var base = (d.mapUrl || '').replace(/[^/]*$/, '');
    fetch(base + url).then(function(r){ return r.ok ? r.json() : null; }).then(function(m){
      if(!m) return;
      if(m.version !== 1){
        console.warn('[a-land] navmesh.json version ' + m.version + ' unsupported (want 1) — deriving live only');
        return;
      }
      self.manifest = m;
      self.available = true;
      //wrote-tile index (lod0) — dry-run 404s cost nothing.
      self._wrote = null;
      if(m.tiles && m.tiles.wrote && m.tiles.wrote[0]){
        self._wrote = {};
        var list = m.tiles.wrote[0];
        for(var i = 0; i < list.length; i++) self._wrote[list[i][0] + '_' + list[i][1]] = true;
      }
      //Walkable surfaces (roofs, decks): metadata in the manifest, height grids in the
      //sidecar bin (concatenated little-endian Float32; byteOffset/Length per entry).
      if(m.surfaces && m.surfaces.length && m.surfacesBin){
        fetch(base + m.surfacesBin).then(function(r){ return r.ok ? r.arrayBuffer() : null; })
          .then(function(buf){
            if(!buf || self._liveField) return;   //a live field outranks the export
            var built = [];
            for(var i = 0; i < m.surfaces.length; i++){
              var meta = m.surfaces[i];
              var y = new Float32Array(buf, meta.byteOffset, meta.byteLength / 4);
              built.push(_mkSurface(meta, y));
            }
            self.surfaces = built;
          })['catch'](function(){ /* surfaces stay empty */ });
      }
    })['catch'](function(){ /* stay live-derive */ });
  };

  //One walkable patch → a QueryCore surface: {id, kind, tag, traction, sampleY, edges}.
  //sampleY bilerps the local height grid; NaN holes degrade to the nearest valid corner
  //(a half-cell nibble at borders beats answering "no surface" a step early).
  function _mkSurface(meta, y){
    var w = meta.w, h = meta.h;
    var sampleY = function(x, z){
      var fx = (x - meta.originX) / meta.spanX * (w - 1);
      var fz = (z - meta.originZ) / meta.spanZ * (h - 1);
      if(fx < 0 || fz < 0 || fx > w - 1 || fz > h - 1) return null;
      var x0 = fx | 0, z0 = fz | 0;
      var x1 = x0 < w - 1 ? x0 + 1 : x0, z1 = z0 < h - 1 ? z0 + 1 : z0;
      var tx = fx - x0, tz = fz - z0;
      var v00 = y[z0 * w + x0], v10 = y[z0 * w + x1], v01 = y[z1 * w + x0], v11 = y[z1 * w + x1];
      if(v00 === v00 && v10 === v10 && v01 === v01 && v11 === v11){
        return v00 * (1 - tx) * (1 - tz) + v10 * tx * (1 - tz) + v01 * (1 - tx) * tz + v11 * tx * tz;
      }
      var nv = y[Math.round(fz) * w + Math.round(fx)];
      return nv === nv ? nv : null;
    };
    return { id: meta.id, kind: meta.kind, tag: meta.tag,
             traction: meta.traction != null ? meta.traction : 1,
             edges: meta.edges || [], sampleY: sampleY,
             originX: meta.originX, originZ: meta.originZ, spanX: meta.spanX, spanZ: meta.spanZ,
             w: w, h: h, y: y };
  }

  //The editor parks its fresh bake here (and the debug capsule reads through it).
  NavmeshRuntime.prototype.setLiveField = function(result){
    var QC = ALand.runtime.terrain.NavmeshQueryCore;
    this._liveField = result || null;
    this._liveSampler = (result && QC) ? QC.fieldSampler(result) : null;
    this.surfaces = [];
    if(result && result.surfaces){
      for(var i = 0; i < result.surfaces.length; i++){
        var p = result.surfaces[i];
        this.surfaces.push(_mkSurface(p, p.y));
      }
    }
  };

  //Baked navmesh texel at a world point, or null (missing/loading → derive live).
  NavmeshRuntime.prototype.navAt = function(x, z){
    if(this._liveSampler) return this._liveSampler(x, z);
    if(!this.available) return null;
    var d = this.director, mj = d.mapJson;
    var src = mj && mj.sources && mj.sources.navmesh;
    if(!src) return null;
    var span = src.tileSize;
    var tx = Math.floor(x / span), ty = Math.floor(z / span);
    if(tx < 0 || ty < 0) return null;
    var key = tx + '_' + ty;
    if(this._wrote && !this._wrote[key]) return null;     //indexed-unwritten: derive live
    var entry = this._tiles.get(key);
    if(entry === 'missing' || entry === 'loading') return null;
    if(!entry){ this._load(tx, ty, key); return null; }
    var X = ALand.runtime.terrain.NavmeshTileExport;
    var maxSink = (this.manifest.tiles && this.manifest.tiles.maxSinkM) || X.DEFAULT_MAX_SINK_M;
    var t = entry.t, data = entry.data;
    var fx = (x - tx * span) / span * (t - 1);
    var fy = (z - ty * span) / span * (t - 1);
    if(fx < 0) fx = 0; else if(fx > t - 1) fx = t - 1;
    if(fy < 0) fy = 0; else if(fy > t - 1) fy = t - 1;
    var x0 = fx | 0, y0 = fy | 0;
    var x1 = x0 < t - 1 ? x0 + 1 : x0, y1 = y0 < t - 1 ? y0 + 1 : y0;
    var sx = fx - x0, sy = fy - y0;
    var i00 = (y0 * t + x0) * 4, i10 = (y0 * t + x1) * 4, i01 = (y1 * t + x0) * 4, i11 = (y1 * t + x1) * 4;
    var w00 = (1 - sx) * (1 - sy), w10 = sx * (1 - sy), w01 = (1 - sx) * sy, w11 = sx * sy;
    var tr = (data[i00] * w00 + data[i10] * w10 + data[i01] * w01 + data[i11] * w11) / 255;
    var sm = (data[i00 + 1] * w00 + data[i10 + 1] * w10 + data[i01 + 1] * w01 + data[i11 + 1] * w11) / 255;
    var skB = data[i00 + 2] * w00 + data[i10 + 2] * w10 + data[i01 + 2] * w01 + data[i11 + 2] * w11;
    var ni = (Math.round(fy) * t + Math.round(fx)) * 4;
    return {
      traction: tr, slideMag: sm,
      sinkM: X.encode.sinkFromByte(skB, maxSink),
      zone: X.encode.zoneFromByte(data[ni + 3]),
      flags: X.encode.flagsFromByte(data[ni + 3])
      //slideX/slideZ absent: tiles store magnitude only; direction reconstructs from
      //the live normal in NavmeshQueryCore (the contract's slide-direction clause).
    };
  };

  NavmeshRuntime.prototype._load = function(tx, ty, key){
    var self = this, d = this.director;
    this._tiles.set(key, 'loading');
    var url = d._urlForTile('navmesh', 0, tx, ty);
    var WR = ALand.runtime.streaming && ALand.runtime.streaming.WaterReader;
    fetch(url).then(function(r){
      if(!r.ok) return null;
      return r.arrayBuffer().then(function(buf){ return WR.decodePngRGBA(new Uint8Array(buf)); });
    }).then(function(tile){
      if(!tile){ self._tiles.set(key, 'missing'); return; }
      self._tiles.set(key, { t: tile.w, data: tile.data });
      if(self._tiles.size > self._max){
        for(var k of self._tiles.keys()){
          if(self._tiles.get(k) !== 'loading'){ self._tiles['delete'](k); break; }
        }
      }
    })['catch'](function(){ self._tiles.set(key, 'missing'); });
  };

  //The QueryCore ctx over this director. Rebuilt per call (cheap: bound closures).
  NavmeshRuntime.prototype.ctx = function(){
    var d = this.director, self = this;
    var MV = ALand.core && ALand.core.movement;
    var ref = (this._liveField && this._liveField.refProfile)
           || (this.manifest && this.manifest.law && this.manifest.law.referenceProfile)
           || (MV && MV.REFERENCE);
    return {
      getHeightAt: function(x, z){ return d.getHeightAt(x, z); },
      getNormalAt: function(x, z){ return d.getNormalAt(x, z); },
      getMovementAt: function(x, z){ return d.getMovementAt(x, z); },
      getMaterialMaskAt: function(x, z){ return d.getMaterialMaskAt(x, z); },
      getWaterAt: function(x, z){ return d.getWaterAt(x, z); },
      navAt: function(x, z){ return self.navAt(x, z); },
      surfaces: this.surfaces,
      refProfile: ref
    };
  };

  NavmeshRuntime.prototype.getNavmeshAt = function(x, z, profile){
    var QC = ALand.runtime.terrain.NavmeshQueryCore;
    return QC ? QC.navmeshAt(this.ctx(), x, z, profile) : null;
  };
  NavmeshRuntime.prototype.getGroundAt = function(x, z, opts){
    var QC = ALand.runtime.terrain.NavmeshQueryCore;
    return QC ? QC.groundAt(this.ctx(), x, z, opts) : null;
  };
  NavmeshRuntime.prototype.nearestSafePoint = function(x, z, opts){
    var QC = ALand.runtime.terrain.NavmeshQueryCore;
    return QC ? QC.nearestSafePoint(this.ctx(), x, z, opts) : null;
  };
  NavmeshRuntime.prototype.getSpawnPoints = function(){
    if(this._liveField && this._liveField.spawns) return this._liveField.spawns.slice();
    if(this.manifest && this.manifest.spawns) return this.manifest.spawns.slice();
    return [];
  };
  NavmeshRuntime.prototype.getSpawnPoint = function(id){
    var all = this.getSpawnPoints();
    if(id != null){
      for(var i = 0; i < all.length; i++) if(all[i].id === id) return all[i];
      return null;
    }
    for(var j = 0; j < all.length; j++) if(all[j].valid !== false && all[j].kind !== 'trigger') return all[j];
    return all[0] || null;
  };

  ALand.runtime.director.NavmeshRuntime = NavmeshRuntime;
  if(typeof module !== 'undefined' && module.exports) module.exports = NavmeshRuntime;
})();
