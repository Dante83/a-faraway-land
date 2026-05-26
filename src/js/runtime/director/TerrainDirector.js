//TerrainDirector orchestrates one a-land terrain instance.
//Owns: WorldAuthority, MaterialExtensions registry, TileCache, TileStreamer,
//and the visible CDLODPatch pool.
//
//Each tick:
//  1. Read camera world position + compute motion factor.
//  2. For each LOD level, walk a ring of tiles around the camera. A tile is
//     "needed" at LOD L iff its distance-from-camera falls in LOD L's distance
//     band (per ALand.core.tileMath.lodForDistance).
//  3. Enqueue any needed-but-not-cached tiles into the streamer.
//  4. Reconcile visible patches against needed tiles: release patches no
//     longer needed; acquire patches for newly-loaded tiles.
//
//All scene-state mutations route through this.worldAuthority. Editor preview,
//inter-component integration, and future sandboxed scripting all hook there.

ALand.runtime = ALand.runtime || {};
ALand.runtime.director = ALand.runtime.director || {};

ALand.runtime.director.TerrainDirector = function(opts){
  this.sceneEl = opts.sceneEl;
  this.parentObject3D = opts.parentObject3D;
  this.camera = opts.camera;
  this.mapUrl = opts.mapUrl;

  this.mapJson = null;
  this.heightSource = null;

  this.worldAuthority = new ALand.core.WorldAuthority();
  this.materialExtensions = new ALand.core.MaterialExtensions();
  this.cache = new ALand.runtime.streaming.TileCache(64);
  this.streamer = new ALand.runtime.streaming.TileStreamer({
    cache: this.cache,
    maxConcurrent: 4
  });

  //Distance bands for LOD selection. Index i = max distance for LOD i.
  //Tuned for the test-world (512-unit square, ~64 unit verticalRange).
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
  if(!this.heightSource){
    console.warn('[a-land] map.json has no "height" source; nothing to render');
    return;
  }
  this._ready = true;
  console.info('[a-land] map.json loaded; world ' + mapJson.bounds.size + ', maxLod ' + this.heightSource.maxLod);
};

ALand.runtime.director.TerrainDirector.prototype._urlForTile = function(lod, x, y){
  var base = this.mapUrl.replace(/[^/]*$/, '');
  return base + this.heightSource.url
    .replace('{lod}', lod)
    .replace('{x}', x)
    .replace('{y}', y);
};

ALand.runtime.director.TerrainDirector.prototype._acquirePatch = function(){
  if(this.patchPool.length > 0){
    var p = this.patchPool.pop();
    this.patches.push(p);
    p.setVisible(true);
    return p;
  }
  var self = this;
  var patch = new ALand.runtime.CDLODPatch(function(){
    var m = new ALand.runtime.TerrainMaterial({materialExtensions: self.materialExtensions});
    return m.material;
  });
  this.parentObject3D.add(patch.mesh);
  this.patches.push(patch);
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

  //Motion factor: smoothed distance-per-frame. Used by upgrade-priority math.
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

  //Decide which tiles cover the visible area at the appropriate LOD.
  //Skip tiles whose footprint is entirely outside the painted bounds — the
  //v0.1 world is finite (per the World Coordinate Model in PLAN.md). Future
  //versions may extend infinitely (wrap, procedural, streaming-chain map
  //files); at that point this bounds check becomes per-source policy.
  var worldBounds = this.mapJson.bounds.size; //[width, depth]
  var neededTiles = {};
  for(var lod = 0; lod <= maxLod; lod++){
    var camTile = tileMath.worldToTile(camX, camZ, lod, tileSize);
    //Ring radius: larger for higher LODs (coarse covers more world per tile).
    var ringRadius = lod === maxLod ? 4 : 2;
    for(var dy = -ringRadius; dy <= ringRadius; dy++){
      for(var dx = -ringRadius; dx <= ringRadius; dx++){
        var tx = camTile.x + dx;
        var ty = camTile.y + dy;
        //Out-of-bounds tile? Skip — its file was never baked.
        var b = tileMath.tileBounds(tx, ty, lod, tileSize);
        if(b.maxX <= 0 || b.maxZ <= 0 || b.minX >= worldBounds[0] || b.minZ >= worldBounds[1]) continue;
        var d = tileMath.tileDistance(camX, camZ, tx, ty, lod, tileSize);
        var desiredLod = tileMath.lodForDistance(d, bands);
        //Each tile claims itself only at its desired LOD — ensures one LOD owns each region.
        if(desiredLod !== lod) continue;
        var id = tileMath.tileId(lod, tx, ty);
        neededTiles[id] = {lod: lod, x: tx, y: ty, distance: d};
      }
    }
  }

  //Enqueue not-yet-cached tiles. Priority: closer first.
  var self = this;
  Object.keys(neededTiles).forEach(function(id){
    var t = neededTiles[id];
    var idInt = parseInt(id, 10);
    if(!self.cache.has(idInt)){
      var prio = 100 / (1 + t.distance);
      self.streamer.enqueue(idInt, self._urlForTile(t.lod, t.x, t.y), prio, t.lod, t.x, t.y);
    }
  });
  this.streamer.tick();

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
    var tile = self.cache.get(idInt);
    if(!tile) return; //not loaded yet — will appear on a future tick
    var t = neededTiles[id];
    var patch = self._acquirePatch();
    patch.setTile(t.lod, t.x, t.y, tileSize, tile.texture, vOffset, vScale);
  });
};

//Public api surface exposed via sceneEl.components['land-terrain'].api.
//Called by sibling a-* components (a-starry-sky, a-water, ...).
ALand.runtime.director.TerrainDirector.prototype.isReady = function(){
  return this._ready;
};

ALand.runtime.director.TerrainDirector.prototype.getHeightAt = function(worldX, worldZ){
  if(!this._ready) return 0;
  var src = this.heightSource;
  var tileMath = ALand.core.tileMath;
  //Walk from highest detail to coarsest looking for a loaded tile.
  for(var lod = 0; lod <= src.maxLod; lod++){
    var tp = tileMath.worldToTile(worldX, worldZ, lod, src.tileSize);
    var id = tileMath.tileId(lod, tp.x, tp.y);
    var tile = this.cache.get(id);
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
