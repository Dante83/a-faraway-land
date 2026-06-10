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
  this._channelTiling = null;

  //Distance bands for LOD selection. Index i = max distance for LOD i;
  //anything beyond bands[N-1] falls into LOD N (= maxLod). Geometric ramp
  //out to ~5km horizon with dense near-LODs for close-up detail.
  this.lodBands = opts.lodBands || [150, 500, 1500, 3500];

  this.patches = [];
  this.patchPool = [];

  this._tmpCamPos = new THREE.Vector3();
  this._lastCamPos = new THREE.Vector3();
  this._motionFactor = 0;
  this._motionInitialized = false;

  this._ready = false;

  //Editor (Phase E) state: tileIds of height tiles that have been mutated by a
  //brush since last clearModified(). Keyed as integer tileIds; per-source
  //separation arrives when splat painting lands (Phase E.3).
  this._modifiedHeightTiles = new Set();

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
      //Compute channel→layer index map AND channel→tiling map from the first
      //layer. Tiling is stored in MaterialLibrary.tiling as the raw map.json
      //value (= "world units per texture repeat"); the shader wants the inverse
      //(UV-per-world-unit scale), so we invert here. Fallback 1/16 keeps
      //unbound channels at the previous global scale.
      if(mapJson.layers && mapJson.layers.length > 0){
        var l = mapJson.layers[0];
        self._channelLayers = {r: -1, g: -1, b: -1, a: -1};
        self._channelTiling = {r: 1/16, g: 1/16, b: 1/16, a: 1/16};
        ['r', 'g', 'b', 'a'].forEach(function(ch){
          var matName = l.channelMap && l.channelMap[ch];
          if(matName){
            var idx = self.materialLibrary.getIndex(matName);
            if(idx !== undefined){
              self._channelLayers[ch] = idx;
              var tilingValue = self.materialLibrary.tiling[idx];
              if(tilingValue > 0) self._channelTiling[ch] = 1 / tilingValue;
            }
          }
        });
      }
      //Push materials onto any patches already created (e.g., from earlier ticks).
      for(var i = 0; i < self.patches.length; i++){
        self.patches[i].setMaterials(self.materialLibrary, self._channelLayers, self._channelTiling);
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
      p.setMaterials(this.materialLibrary, this._channelLayers, this._channelTiling);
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
    patch.setMaterials(this.materialLibrary, this._channelLayers, this._channelTiling);
  }
  return patch;
};

ALand.runtime.director.TerrainDirector.prototype._releasePatch = function(patch){
  patch.setVisible(false);
  var i = this.patches.indexOf(patch);
  if(i !== -1) this.patches.splice(i, 1);
  this.patchPool.push(patch);
};

//Recursive CDLOD node selection. Visits a quadtree node; either marks it
//"needed" at its current LOD, or subdivides into its 4 children and recurses.
//Skips nodes whose footprint lies entirely outside the world bounds.
ALand.runtime.director.TerrainDirector.prototype._collectNeededTiles = function(
  neededTiles, lod, tx, ty, camX, camZ, tileSize, worldBounds, bands
){
  var tileMath = ALand.core.tileMath;
  var b = tileMath.tileBounds(tx, ty, lod, tileSize);
  if(b.maxX <= 0 || b.maxZ <= 0 || b.minX >= worldBounds[0] || b.minZ >= worldBounds[1]) return;
  var d = tileMath.tileDistance(camX, camZ, tx, ty, lod, tileSize);
  var desiredLod = tileMath.lodForDistance(d, bands);
  if(lod === 0 || desiredLod >= lod){
    var id = tileMath.tileId(lod, tx, ty);
    neededTiles[id] = {lod: lod, x: tx, y: ty, distance: d};
    return;
  }
  var cx = tx * 2, cy = ty * 2;
  this._collectNeededTiles(neededTiles, lod - 1, cx,     cy,     camX, camZ, tileSize, worldBounds, bands);
  this._collectNeededTiles(neededTiles, lod - 1, cx + 1, cy,     camX, camZ, tileSize, worldBounds, bands);
  this._collectNeededTiles(neededTiles, lod - 1, cx,     cy + 1, camX, camZ, tileSize, worldBounds, bands);
  this._collectNeededTiles(neededTiles, lod - 1, cx + 1, cy + 1, camX, camZ, tileSize, worldBounds, bands);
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

  //Quadtree LOD selection. Start at the maxLod "root" tile(s) covering the
  //world and recurse down: if the camera is far enough that this node's LOD
  //is acceptable (desiredLod >= node.lod), render it; otherwise split into
  //4 children at lod-1 and recurse. This guarantees exactly one LOD per world
  //region (no boundary holes) and naturally subdivides the camera-containing
  //subtree all the way to LOD 0 (no "tile contains camera → unrenderable").
  var neededTiles = {};
  var rootLodWorldSize = tileSize * (1 << maxLod);
  var rootCountX = Math.max(1, Math.ceil(worldBounds[0] / rootLodWorldSize));
  var rootCountZ = Math.max(1, Math.ceil(worldBounds[1] / rootLodWorldSize));
  for(var ry = 0; ry < rootCountZ; ry++){
    for(var rx = 0; rx < rootCountX; rx++){
      this._collectNeededTiles(neededTiles, maxLod, rx, ry, camX, camZ, tileSize, worldBounds, bands);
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

    //Look up the parent heightmap tile so the shader can blend across the
    //morph zone. Missing parent (max-LOD, not-yet-streamed) → null, and
    //CDLODPatch falls back to binding self as parent.
    var parentHeightTexture = null;
    if(t.lod < src.maxLod){
      var parentId = tileMath.tileId(t.lod + 1, t.x >> 1, t.y >> 1);
      var parentTile = self.heightCache.get(parentId);
      if(parentTile) parentHeightTexture = parentTile.texture;
    }

    var patch = self._acquirePatch();
    patch.setTile({
      lod: t.lod,
      tileX: t.x,
      tileY: t.y,
      tileSize: tileSize,
      heightmap: heightTile.texture,
      parentHeightmap: parentHeightTexture,
      splatmap: splatTile ? splatTile.texture : null,
      verticalOffset: vOffset,
      verticalScale: vScale,
      morphStart: morphStart,
      morphEnd: morphEnd,
      //LOD 0 only — see CDLODPatch.setTile for rationale. 2.0 = up to 2
      //world units of upward displacement when material height = 1.0.
      displacementScale: (t.lod === 0) ? 2.0 : 0.0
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

//Editor hook (Phase E). Raycast from normalized device coords against the
//currently-visible terrain patches. Returns {worldX, worldZ, point} or null
//if the ray missed all patches. Reuses a module-singleton Raycaster + Vector2
//to keep this allocation-free in a tight paint loop.
ALand.runtime.director._tmpRaycaster = new THREE.Raycaster();
ALand.runtime.director._tmpNDC = new THREE.Vector2();
ALand.runtime.director.TerrainDirector.prototype.raycastTerrain = function(ndcX, ndcY){
  if(this.patches.length === 0) return null;
  var rc = ALand.runtime.director._tmpRaycaster;
  var ndc = ALand.runtime.director._tmpNDC;
  ndc.set(ndcX, ndcY);
  rc.setFromCamera(ndc, this.camera);
  var meshes = [];
  for(var i = 0; i < this.patches.length; i++){
    if(this.patches[i].mesh.visible) meshes.push(this.patches[i].mesh);
  }
  var hits = rc.intersectObjects(meshes, false);
  if(hits.length === 0) return null;
  //Closest hit. Skirt vertices can sit far below the patch; if all we hit is
  //a skirt triangle, the world-space y is way underground but XZ is still on
  //the right tile, which is what the brush cares about.
  var hit = hits[0];
  return {worldX: hit.point.x, worldZ: hit.point.z, point: hit.point};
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
      //tile.data is now the decoded height already normalised to [0,1]
      //(HeightmapDecoder upgraded from Uint8 0..255 to Float32 0..1).
      var raw = tile.data[py * tile.width + px];
      var vr = this.mapJson.bounds.verticalRange || [0, 1];
      return vr[0] + raw * (vr[1] - vr[0]);
    }
  }
  return 0;
};

//Editor (Phase E). Apply a circular brush to the heightmap centred at world
//(worldX, worldZ). strength is in *byte units* (positive raises, negative
//lowers); the heightmap stores 0..255 → verticalRange world units, so a
//strength of +20 on a [0..64] world range raises by ~5 world units at the
//brush centre with smoothstep falloff to 0 at the edge.
//
//Mutates EVERY currently-cached height tile (all LODs) that overlaps the
//brush footprint. Saving only LOD 0 and re-baking the pyramid on save is the
//Right Thing™ once the mip generator is wired in (Phase E.4 bake button);
//for the E.1 thin slice we paint all cached LODs directly so the runtime
//re-renders correctly without a regen step.
ALand.runtime.director.TerrainDirector.prototype.applyHeightBrush = function(opts){
  if(!this._ready) return 0;
  var worldX = opts.worldX;
  var worldZ = opts.worldZ;
  var radius = opts.radius;
  var strength = opts.strength;
  if(radius <= 0) return 0;

  var src = this.heightSource;
  var tileSize = src.tileSize;
  var tileMath = ALand.core.tileMath;
  var radiusSq = radius * radius;
  var mutatedCount = 0;

  for(var lod = 0; lod <= src.maxLod; lod++){
    var lodWorldSize = tileSize * (1 << lod);
    //World-space step per pixel (edge-aligned bake, matches bake-test-world.py).
    var worldPerPixel = lodWorldSize / (tileSize - 1);

    //Which tiles overlap the brush footprint? Inclusive on both ends.
    var minTx = Math.floor((worldX - radius) / lodWorldSize);
    var maxTx = Math.floor((worldX + radius) / lodWorldSize);
    var minTy = Math.floor((worldZ - radius) / lodWorldSize);
    var maxTy = Math.floor((worldZ + radius) / lodWorldSize);

    for(var ty = minTy; ty <= maxTy; ty++){
      for(var tx = minTx; tx <= maxTx; tx++){
        var id = tileMath.tileId(lod, tx, ty);
        var tile = this.heightCache.get(id);
        if(!tile) continue;
        var tileOriginX = tx * lodWorldSize;
        var tileOriginZ = ty * lodWorldSize;

        //Pixel-space bounding box of the brush within this tile.
        var pxMin = Math.max(0, Math.floor((worldX - radius - tileOriginX) / worldPerPixel));
        var pxMax = Math.min(tileSize - 1, Math.ceil((worldX + radius - tileOriginX) / worldPerPixel));
        var pyMin = Math.max(0, Math.floor((worldZ - radius - tileOriginZ) / worldPerPixel));
        var pyMax = Math.min(tileSize - 1, Math.ceil((worldZ + radius - tileOriginZ) / worldPerPixel));

        var tileDirty = false;
        for(var py = pyMin; py <= pyMax; py++){
          var pwz = tileOriginZ + py * worldPerPixel;
          var dz = pwz - worldZ;
          var dz2 = dz * dz;
          if(dz2 > radiusSq) continue;
          var rowBase = py * tileSize;
          for(var px = pxMin; px <= pxMax; px++){
            var pwx = tileOriginX + px * worldPerPixel;
            var dx = pwx - worldX;
            var d2 = dx * dx + dz2;
            if(d2 > radiusSq) continue;
            //Smoothstep falloff: 1.0 at centre, 0.0 at radius.
            var t = 1.0 - d2 / radiusSq;
            var falloff = t * t * (3 - 2 * t);
            var delta = strength * falloff;
            var i = rowBase + px;
            //TODO(phase-e): tile.data is now Float32 in [0,1] (HeightmapDecoder
            //R32F upgrade), not Uint8 0..255 — `strength` and these clamps must
            //move to normalised units, and exportHeightTilePng must re-encode the
            //24-bit RGB pack instead of single-channel L. Editor brush is paused.
            var v = tile.data[i] + delta;
            if(v < 0) v = 0; else if(v > 255) v = 255;
            tile.data[i] = v;
            tileDirty = true;
          }
        }

        if(tileDirty){
          tile.texture.needsUpdate = true;
          //Track only the source-of-truth LOD for save. Higher LODs are
          //derived; once the mip-regen step lands, painting LOD 0 will
          //automatically dirty derived LODs via that pass.
          if(lod === 0) this._modifiedHeightTiles.add(id);
          mutatedCount++;
        }
      }
    }
  }
  return mutatedCount;
};

//Editor (Phase E). Return the list of tileIds (LOD 0 only) modified by brush
//strokes since last clearModifiedHeightTiles().
ALand.runtime.director.TerrainDirector.prototype.getModifiedHeightTileIds = function(){
  return Array.from(this._modifiedHeightTiles);
};

ALand.runtime.director.TerrainDirector.prototype.clearModifiedHeightTiles = function(){
  this._modifiedHeightTiles.clear();
};

//Editor (Phase E). Serialise an in-memory height tile back to a single-channel
//PNG Blob, matching the bake-test-world.py output format ('L' mode, edge-
//aligned). Throws if the tile isn't cached. Returns a Promise<Blob>.
ALand.runtime.director.TerrainDirector.prototype.exportHeightTilePng = function(tileId){
  var tile = this.heightCache.get(tileId);
  if(!tile) return Promise.reject(new Error('a-land: tile ' + tileId + ' not cached'));
  var w = tile.width;
  var h = tile.height;
  var canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  var ctx = canvas.getContext('2d');
  var img = ctx.createImageData(w, h);
  //Expand single-channel L → RGBA (R=G=B=L, A=255). PNG decoder collapses
  //back to L on load (we drop g/b/a in HeightmapDecoder.js).
  var src = tile.data;
  var dst = img.data;
  for(var i = 0, j = 0; i < src.length; i++, j += 4){
    var v = src[i];
    dst[j] = v; dst[j + 1] = v; dst[j + 2] = v; dst[j + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return new Promise(function(resolve, reject){
    canvas.toBlob(function(blob){
      if(blob) resolve(blob);
      else reject(new Error('a-land: canvas.toBlob returned null'));
    }, 'image/png');
  });
};

//Editor helper. Resolve an integer tileId to {lod, x, y} by walking the
//heightCache (a tileId already encodes those, but the encoder lives in
//ALand.core.tileMath and we want a stable decoder here for save paths).
ALand.runtime.director.TerrainDirector.prototype.getTileCoords = function(tileId){
  var tile = this.heightCache.get(tileId);
  if(!tile) return null;
  return {lod: tile.lod, x: tile.x, y: tile.y};
};
