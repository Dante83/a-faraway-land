//TerrainDirector orchestrates one a-land terrain instance.
//Owns: WorldAuthority, MaterialExtensions registry, MaterialLibrary,
//per-source TileCaches + TileStreamers (height + splat), and the visible
//CDLODPatch pool.
//
//Each tick:
//  1. Read camera world position + compute motion factor.
//  2. For each LOD level, walk a ring of tiles around the camera. A tile is
//     "needed" iff in-bounds AND its distance-from-camera falls in this LOD
//     level's distance band (per ALand.core.tileMath.lodForDistance).
//  3. Enqueue any needed-but-not-cached tiles into BOTH streamers
//     (heightmap + splatmap if a splat source is declared).
//  4. Reconcile patches: a patch becomes visible only when BOTH its height
//     and (if splat source present) splat tiles are loaded. Per-LOD CDLOD
//     morph distances + camera position uniform-pushed each frame.
//
//All scene-state mutations route through this.worldAuthority.

ALand.runtime = ALand.runtime || {};
ALand.runtime.director = ALand.runtime.director || {};

ALand.runtime.director.TerrainDirector = function(opts){
  this.sceneEl = opts.sceneEl;
  this.parentObject3D = opts.parentObject3D;
  this.camera = opts.camera;
  this.mapUrl = opts.mapUrl;

  this.mapJson = null;
  this.heightSource = null;
  this.splatSource = null;

  this.worldAuthority = new ALand.core.WorldAuthority();
  this.materialExtensions = new ALand.core.MaterialExtensions();

  this.heightCache = new ALand.runtime.streaming.TileCache(64);
  this.heightStreamer = new ALand.runtime.streaming.TileStreamer({
    cache: this.heightCache,
    maxConcurrent: 4,
    decoder: ALand.runtime.streaming.decodeHeightmapPng
  });

  this.splatCache = new ALand.runtime.streaming.TileCache(64);
  this.splatStreamer = new ALand.runtime.streaming.TileStreamer({
    cache: this.splatCache,
    maxConcurrent: 4,
    decoder: ALand.runtime.streaming.decodeSplatmapPng
  });

  this.materialLibrary = null;
  this._channelLayers = null;

  //Distance bands for LOD selection. Index i = max distance for LOD i.
  //Tuned for the test world (512-unit square).
  this.lodBands = opts.lodBands || [200, 700];

  this.patches = [];
  this.patchPool = [];

  this._tmpCamPos = new THREE.Vector3();
  this._lastCamPos = new THREE.Vector3();
  this._motionFactor = 0;
  this._motionInitialized = false;

  this._ready = false;

  var self = this;
  if(this.mapUrl){
    fetch(this.mapUrl)
      .then(function(r){
        if(!r.ok) throw new Error('HTTP ' + r.status + ' for ' + self.mapUrl);
        return r.json();
      })
      .then(function(json){ self._onMapLoaded(json); })
      ['catch'](function(err){
        console.error('[a-land] failed to load map.json (' + self.mapUrl + '):', err.message);
      });
  } else {
    console.warn('[a-land] TerrainDirector created with no map URL');
  }
};

ALand.runtime.director.TerrainDirector.prototype._onMapLoaded = function(mapJson){
  var v = ALand.core.validateMap(mapJson);
  if(!v.valid){
    console.error('[a-land] map.json validation errors:', v.errors);
    return;
  }
  v.warnings.forEach(function(w){ console.warn('[a-land]', w); });

  this.mapJson = mapJson;
  this.heightSource = mapJson.sources && mapJson.sources.height;
  this.splatSource  = mapJson.sources && mapJson.sources.splat;

  if(!this.heightSource){
    console.warn('[a-land] map.json has no "height" source; nothing to render');
    return;
  }

  this._ready = true;
  console.info('[a-land] map.json loaded; world ' + mapJson.bounds.size + ', heightMaxLod ' + this.heightSource.maxLod + (this.splatSource ? ', splat present' : ', no splat'));

  //Kick off material library load.
  if(mapJson.materials && mapJson.materials.length > 0){
    var base = this.mapUrl.replace(/[^/]*$/, '');
    this.materialLibrary = new ALand.runtime.MaterialLibrary(mapJson.materials, base);
    var self = this;
    this.materialLibrary.load().then(function(){
      //Compute channel→layer index map from the first layer.
      if(mapJson.layers && mapJson.layers.length > 0){
        var l = mapJson.layers[0];
        self._channelLayers = {r: -1, g: -1, b: -1, a: -1};
        ['r', 'g', 'b', 'a'].forEach(function(ch){
          var matName = l.channelMap && l.channelMap[ch];
          if(matName){
            var idx = self.materialLibrary.getIndex(matName);
            if(idx !== undefined) self._channelLayers[ch] = idx;
          }
        });
      }
      //Push materials onto any patches already created (e.g., from earlier ticks).
      for(var i = 0; i < self.patches.length; i++){
        self.patches[i].setMaterials(self.materialLibrary, self._channelLayers);
      }
    })['catch'](function(err){
      console.error('[a-land] MaterialLibrary load failed:', err.message);
    });
  }
};

ALand.runtime.director.TerrainDirector.prototype._urlForTile = function(sourceName, lod, x, y){
  var src = this.mapJson.sources[sourceName];
  var base = this.mapUrl.replace(/[^/]*$/, '');
  return base + src.url
    .replace('{lod}', lod)
    .replace('{x}', x)
    .replace('{y}', y);
};

ALand.runtime.director.TerrainDirector.prototype._acquirePatch = function(){
  if(this.patchPool.length > 0){
    var p = this.patchPool.pop();
    this.patches.push(p);
    p.setVisible(true);
    if(this.materialLibrary && this.materialLibrary.ready){
      p.setMaterials(this.materialLibrary, this._channelLayers);
    }
    return p;
  }
  var self = this;
  var patch = new ALand.runtime.CDLODPatch(function(){
    var m = new ALand.runtime.TerrainMaterial({materialExtensions: self.materialExtensions});
    return m.material;
  });
  this.parentObject3D.add(patch.mesh);
  this.patches.push(patch);
  if(this.materialLibrary && this.materialLibrary.ready){
    patch.setMaterials(this.materialLibrary, this._channelLayers);
  }
  return patch;
};

ALand.runtime.director.TerrainDirector.prototype._releasePatch = function(patch){
  patch.setVisible(false);
  var i = this.patches.indexOf(patch);
  if(i !== -1) this.patches.splice(i, 1);
  this.patchPool.push(patch);
};

ALand.runtime.director.TerrainDirector.prototype.tick = function(time, timeDelta){
  if(!this._ready) return;

  this.camera.getWorldPosition(this._tmpCamPos);

  if(this._motionInitialized){
    var camDelta = this._tmpCamPos.distanceTo(this._lastCamPos);
    this._motionFactor = Math.min(1, this._motionFactor * 0.9 + camDelta * 0.01);
  } else {
    this._motionInitialized = true;
  }
  this._lastCamPos.copy(this._tmpCamPos);

  var camX = this._tmpCamPos.x;
  var camZ = this._tmpCamPos.z;

  var src = this.heightSource;
  var tileSize = src.tileSize;
  var maxLod = src.maxLod;
  var tileMath = ALand.core.tileMath;
  var bands = this.lodBands;
  var worldBounds = this.mapJson.bounds.size;

  var neededTiles = {};
  for(var lod = 0; lod <= maxLod; lod++){
    var camTile = tileMath.worldToTile(camX, camZ, lod, tileSize);
    var ringRadius = lod === maxLod ? 4 : 2;
    for(var dy = -ringRadius; dy <= ringRadius; dy++){
      for(var dx = -ringRadius; dx <= ringRadius; dx++){
        var tx = camTile.x + dx;
        var ty = camTile.y + dy;
        var b = tileMath.tileBounds(tx, ty, lod, tileSize);
        if(b.maxX <= 0 || b.maxZ <= 0 || b.minX >= worldBounds[0] || b.minZ >= worldBounds[1]) continue;
        var d = tileMath.tileDistance(camX, camZ, tx, ty, lod, tileSize);
        var desiredLod = tileMath.lodForDistance(d, bands);
        if(desiredLod !== lod) continue;
        var id = tileMath.tileId(lod, tx, ty);
        neededTiles[id] = {lod: lod, x: tx, y: ty, distance: d};
      }
    }
  }

  var self = this;
  Object.keys(neededTiles).forEach(function(id){
    var t = neededTiles[id];
    var idInt = parseInt(id, 10);
    var prio = 100 / (1 + t.distance);
    if(!self.heightCache.has(idInt)){
      self.heightStreamer.enqueue(idInt, self._urlForTile('height', t.lod, t.x, t.y), prio, t.lod, t.x, t.y);
    }
    if(self.splatSource && !self.splatCache.has(idInt)){
      self.splatStreamer.enqueue(idInt, self._urlForTile('splat', t.lod, t.x, t.y), prio, t.lod, t.x, t.y);
    }
  });
  this.heightStreamer.tick();
  this.splatStreamer.tick();

  //Reconcile visible patches.
  var stillNeeded = {};
  for(var i = this.patches.length - 1; i >= 0; i--){
    var p = this.patches[i];
    var pid = tileMath.tileId(p.lod, p.tileX, p.tileY);
    if(neededTiles[pid]){
      stillNeeded[pid] = true;
    } else {
      this._releasePatch(p);
    }
  }

  var vRange = this.mapJson.bounds.verticalRange || [0, 1];
  var vOffset = vRange[0];
  var vScale = vRange[1] - vRange[0];

  Object.keys(neededTiles).forEach(function(id){
    var idInt = parseInt(id, 10);
    if(stillNeeded[idInt]) return;
    var heightTile = self.heightCache.get(idInt);
    if(!heightTile) return; //wait for heightmap
    var splatTile = null;
    if(self.splatSource){
      splatTile = self.splatCache.get(idInt);
      if(!splatTile) return; //wait for splatmap too
    }
    var t = neededTiles[id];

    //Morph distances: last 30% of this LOD's distance band is the morph zone.
    //Max-LOD patches don't morph (no parent to collapse into) → leave defaults.
    var morphStart, morphEnd;
    if(t.lod < bands.length){
      var bandMax = bands[t.lod];
      var bandMin = (t.lod > 0) ? bands[t.lod - 1] : 0;
      var bandWidth = bandMax - bandMin;
      morphStart = bandMax - bandWidth * 0.3;
      morphEnd = bandMax;
    }

    var patch = self._acquirePatch();
    patch.setTile({
      lod: t.lod,
      tileX: t.x,
      tileY: t.y,
      tileSize: tileSize,
      heightmap: heightTile.texture,
      splatmap: splatTile ? splatTile.texture : null,
      verticalOffset: vOffset,
      verticalScale: vScale,
      morphStart: morphStart,
      morphEnd: morphEnd
    });
  });

  //Push camera position into uniforms for the morph calc.
  for(var k = 0; k < this.patches.length; k++){
    this.patches[k].setCameraPos(this._tmpCamPos);
  }
};

ALand.runtime.director.TerrainDirector.prototype.isReady = function(){
  return this._ready;
};

ALand.runtime.director.TerrainDirector.prototype.getHeightAt = function(worldX, worldZ){
  if(!this._ready) return 0;
  var src = this.heightSource;
  var tileMath = ALand.core.tileMath;
  for(var lod = 0; lod <= src.maxLod; lod++){
    var tp = tileMath.worldToTile(worldX, worldZ, lod, src.tileSize);
    var id = tileMath.tileId(lod, tp.x, tp.y);
    var tile = this.heightCache.get(id);
    if(tile){
      var b = tileMath.tileBounds(tp.x, tp.y, lod, src.tileSize);
      var u = (worldX - b.minX) / (b.maxX - b.minX);
      var v = (worldZ - b.minZ) / (b.maxZ - b.minZ);
      var px = Math.min(tile.width - 1,  Math.max(0, Math.floor(u * tile.width)));
      var py = Math.min(tile.height - 1, Math.max(0, Math.floor(v * tile.height)));
      var raw = tile.data[py * tile.width + px] / 255;
      var vr = this.mapJson.bounds.verticalRange || [0, 1];
      return vr[0] + raw * (vr[1] - vr[0]);
    }
  }
  return 0;
};
