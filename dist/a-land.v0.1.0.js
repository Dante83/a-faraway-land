//a-land — A-Frame terrain library.
//Namespace root. Loaded first in the concat order so all subsequent files
//can attach to window.ALand.
if(typeof AFRAME === 'undefined'){
  throw new Error('a-land requires A-Frame; load A-Frame before a-land.');
}

window.ALand = {
  VERSION: '0.1.0'
};

//Version parsing + comparison helpers used by core/schema.js to detect
//map.json/runtime version mismatches (per the additive-format policy).

ALand.core = ALand.core || {};

ALand.core.parseVersion = function(versionString){
  var match = /^(\d+)\.(\d+)\.(\d+)$/.exec(versionString);
  if(!match){
    throw new Error('a-land: invalid version string "' + versionString + '" (expected major.minor.patch)');
  }
  return {
    major: parseInt(match[1], 10),
    minor: parseInt(match[2], 10),
    patch: parseInt(match[3], 10)
  };
};

//Returns -1, 0, or 1 (a < b, a === b, a > b).
ALand.core.compareVersions = function(a, b){
  var pa = typeof a === 'string' ? ALand.core.parseVersion(a) : a;
  var pb = typeof b === 'string' ? ALand.core.parseVersion(b) : b;
  if(pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if(pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if(pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  return 0;
};

//map.json schema validation. The format is versioned and additive — a map
//with version <= runtime version loads silently; a map with version > runtime
//version loads but emits a warning listing unrecognised top-level fields
//(the runtime renders what it understands and ignores the rest).

ALand.core = ALand.core || {};

//Top-level fields recognised by this runtime version.
//When new first-class fields are added in future versions (objects, scripts,
//lighting, simulation, ...) add their names here.
ALand.core.KNOWN_MAP_FIELDS = [
  'version', 'bounds', 'sources', 'materials', 'layers'
];

//Validate a parsed map.json object.
//Returns {valid: boolean, errors: [string], warnings: [string]}.
ALand.core.validateMap = function(mapJson){
  var errors = [];
  var warnings = [];

  if(!mapJson || typeof mapJson !== 'object'){
    return {valid: false, errors: ['map must be an object'], warnings: []};
  }

  if(typeof mapJson.version !== 'string'){
    errors.push('map.version (string) is required');
  } else {
    try {
      var mapV = ALand.core.parseVersion(mapJson.version);
      var runtimeV = ALand.core.parseVersion(ALand.VERSION);
      if(ALand.core.compareVersions(mapV, runtimeV) > 0){
        var unknown = Object.keys(mapJson).filter(function(k){
          return ALand.core.KNOWN_MAP_FIELDS.indexOf(k) === -1;
        });
        warnings.push(
          'map.json version ' + mapJson.version + ' is newer than a-land runtime ' + ALand.VERSION +
          (unknown.length ? '; unrecognised fields ignored: ' + unknown.join(', ') : '')
        );
      }
    } catch(e){
      errors.push('map.version: ' + e.message);
    }
  }

  if(!mapJson.bounds || typeof mapJson.bounds !== 'object'){
    errors.push('map.bounds is required');
  } else if(!Array.isArray(mapJson.bounds.size) || mapJson.bounds.size.length !== 2){
    errors.push('map.bounds.size must be [width, depth]');
  }

  if(!mapJson.sources || typeof mapJson.sources !== 'object'){
    errors.push('map.sources is required');
  } else {
    Object.keys(mapJson.sources).forEach(function(name){
      var src = mapJson.sources[name];
      if(typeof src.type !== 'string')     errors.push('sources.' + name + '.type required');
      if(typeof src.url !== 'string')      errors.push('sources.' + name + '.url required');
      if(typeof src.tileSize !== 'number') errors.push('sources.' + name + '.tileSize required');
      if(typeof src.maxLod !== 'number')   errors.push('sources.' + name + '.maxLod required');
    });
  }

  //Materials: array of {name, albedo, normal, orm, [height], [tiling], [heightBlend], [color]}.
  //`height` is the optional material-scale heightmap for parallax-occlusion
  //mapping. Missing → MaterialLibrary substitutes a flat 128 layer (no POM).
  //Names get cross-referenced from layer channelMaps below.
  var materialNames = {};
  if(!Array.isArray(mapJson.materials)){
    errors.push('map.materials must be an array');
  } else {
    mapJson.materials.forEach(function(m, i){
      if(typeof m !== 'object' || m === null){
        errors.push('materials[' + i + '] must be an object');
        return;
      }
      var label = 'materials[' + i + ']' + (typeof m.name === 'string' ? '("' + m.name + '")' : '');
      if(typeof m.name !== 'string')   errors.push(label + '.name required (string)');
      else                              materialNames[m.name] = i;
      if(typeof m.albedo !== 'string') errors.push(label + '.albedo required (string)');
      if(typeof m.normal !== 'string') errors.push(label + '.normal required (string)');
      if(typeof m.orm    !== 'string') errors.push(label + '.orm required (string)');
      if(m.height      !== undefined && typeof m.height      !== 'string') errors.push(label + '.height must be a string path');
      if(m.tiling      !== undefined && typeof m.tiling      !== 'number') errors.push(label + '.tiling must be a number');
      if(m.heightBlend !== undefined && typeof m.heightBlend !== 'number') errors.push(label + '.heightBlend must be a number');
    });
  }

  //Layers: array of {source: sourceName, channelMap: {r,g,b,a: materialName}}.
  //Cross-validates against sources + materials defined above.
  if(!Array.isArray(mapJson.layers)){
    errors.push('map.layers must be an array');
  } else {
    var sourceNames = (mapJson.sources && typeof mapJson.sources === 'object') ? Object.keys(mapJson.sources) : [];
    mapJson.layers.forEach(function(l, i){
      if(typeof l !== 'object' || l === null){
        errors.push('layers[' + i + '] must be an object');
        return;
      }
      if(typeof l.source !== 'string'){
        errors.push('layers[' + i + '].source required (string)');
      } else if(sourceNames.indexOf(l.source) === -1){
        errors.push('layers[' + i + '].source "' + l.source + '" not in map.sources');
      }
      if(!l.channelMap || typeof l.channelMap !== 'object'){
        errors.push('layers[' + i + '].channelMap required (object with r/g/b/a keys)');
      } else {
        ['r', 'g', 'b', 'a'].forEach(function(ch){
          var name = l.channelMap[ch];
          if(name === undefined) return; //optional per channel
          if(typeof name !== 'string'){
            errors.push('layers[' + i + '].channelMap.' + ch + ' must be a material name (string)');
          } else if(!(name in materialNames)){
            errors.push('layers[' + i + '].channelMap.' + ch + ' "' + name + '" not in map.materials');
          }
        });
      }
    });
  }

  return {valid: errors.length === 0, errors: errors, warnings: warnings};
};

//Tile coordinate math, bucket hashing, LOD selection, and streaming priority.
//
//Coordinate convention: world space is XZ plane (A-Frame). Tile (x, y) at LOD L
//covers a square region of size (tileSize * 2^L) world units. LOD 0 is the
//highest-detail (closest); LOD N is the lowest-detail (farthest). Each LOD
//level lives in a separate file (no in-file mip chains — the LOD system IS
//the mip system).

ALand.core = ALand.core || {};

ALand.core.tileMath = {

  //World-size multiplier for a lod level. Negative lods are RENDER nodes
  //smaller than a streamed tile (the CDLOD quadtree subdivides below tile
  //level near the camera, binding sub-regions of the LOD-0 textures); a
  //plain (1 << lod) breaks for those, hence Math.pow.
  lodScale: function(lod){
    return Math.pow(2, lod);
  },

  //Pack (lod, x, y) into a single 32-bit integer for hash storage.
  //Layout: 8 bits lod | 12 bits x | 12 bits y. Supports 256 LODs and tile
  //coords up to 4095 per LOD — far beyond v0.1 needs. STREAMED TILES ONLY
  //(lod >= 0): render nodes with negative lods use string keys in the
  //director, never tileIds.
  tileId: function(lod, x, y){
    return ((lod & 0xff) << 24) | ((x & 0xfff) << 12) | (y & 0xfff);
  },

  //World XZ → tile coord at a given LOD.
  worldToTile: function(worldX, worldZ, lod, tileSize){
    var lodSize = tileSize * ALand.core.tileMath.lodScale(lod);
    return {
      x: Math.floor(worldX / lodSize),
      y: Math.floor(worldZ / lodSize)
    };
  },

  //Tile coord → world-space bounds of that tile.
  tileBounds: function(tileX, tileY, lod, tileSize){
    var lodSize = tileSize * ALand.core.tileMath.lodScale(lod);
    return {
      minX: tileX * lodSize,
      minZ: tileY * lodSize,
      maxX: (tileX + 1) * lodSize,
      maxZ: (tileY + 1) * lodSize
    };
  },

  //Shortest XZ distance from camera to the tile's axis-aligned footprint.
  //Used by the streamer to decide which tiles need which LOD.
  tileDistance: function(camX, camZ, tileX, tileY, lod, tileSize){
    var b = ALand.core.tileMath.tileBounds(tileX, tileY, lod, tileSize);
    var dx = Math.max(b.minX - camX, 0, camX - b.maxX);
    var dz = Math.max(b.minZ - camZ, 0, camZ - b.maxZ);
    return Math.sqrt(dx * dx + dz * dz);
  },

  //Given LOD distance bands [d0, d1, ..., dN-1] (sorted ascending) and a
  //distance, return the LOD level to use.
  //  distance < d0          → LOD 0 (highest detail)
  //  d0 <= distance < d1    → LOD 1
  //  ...
  //  distance >= d(N-1)     → LOD N (lowest detail; horizon)
  lodForDistance: function(distance, lodBands){
    for(var i = 0; i < lodBands.length; i++){
      if(distance < lodBands[i]) return i;
    }
    return lodBands.length;
  },

  //Priority for upgrading a tile from its currently-loaded LOD to its target
  //LOD. Higher = upgrade sooner. Returns 0 if no upgrade needed (target is
  //coarser than or equal to current).
  //
  //Factors (per streaming model in PLAN.md):
  //  - distance: closer tiles get higher priority
  //  - LOD gap: bigger upgrade gap = more visible improvement = higher priority
  //  - motion: motionFactor [0..1] (0 = stationary, 1 = fast); fast camera
  //    suppresses upgrades for distant tiles you'll be past in 2 seconds
  upgradePriority: function(distance, currentLod, targetLod, motionFactor){
    if(targetLod === null || targetLod === undefined) return 0;
    if(targetLod >= currentLod) return 0;
    var lodGap = currentLod - targetLod;
    var distFactor = 1.0 / (1.0 + distance * 0.01);
    var motionPenalty = (motionFactor || 0) * distance * 0.005;
    return Math.max(0, distFactor * lodGap - motionPenalty);
  }
};

//Per-LOD pyramid generator. Runs at bake time in the editor; the runtime
//NEVER generates mips (the LOD system is the mip system, per the streaming
//model in PLAN.md). Different downsample algorithms per layer kind to avoid
//muddy distant terrain that comes from naive bilinear averaging of masks.
//This is the differentiated piece of a-land — nobody in the three.js ecosystem
//ships custom-mip terrain masks correctly.
//
//Input pixel format conventions:
//  - heightmap:  Float32Array, 1 value per pixel (continuous)
//  - splatmap:   Uint8ClampedArray, 4 bytes per pixel (RGBA layer weights ~sum to 255)
//  - indexMap:   Uint8ClampedArray, 1 byte per pixel (integer class ID)

ALand.core = ALand.core || {};

ALand.core.mipGenerator = {

  //Downsample a heightmap by factor 2.
  //Default mode 'bilinear' averages each 2x2 footprint (right for continuous
  //terrain heights). Mode 'max' preserves sharp peaks/cliffs; 'min' preserves
  //valleys.
  heightmap: function(src, srcW, srcH, mode){
    var dstW = srcW >> 1;
    var dstH = srcH >> 1;
    var dst = new Float32Array(dstW * dstH);
    var di = 0;
    for(var y = 0; y < dstH; y++){
      for(var x = 0; x < dstW; x++){
        var sx = x << 1;
        var sy = y << 1;
        var a = src[sy * srcW + sx];
        var b = src[sy * srcW + sx + 1];
        var c = src[(sy + 1) * srcW + sx];
        var d = src[(sy + 1) * srcW + sx + 1];
        if(mode === 'max')      dst[di++] = Math.max(a, b, c, d);
        else if(mode === 'min') dst[di++] = Math.min(a, b, c, d);
        else                    dst[di++] = (a + b + c + d) * 0.25;
      }
    }
    return dst;
  },

  //Downsample an RGBA splatmap (each pixel's 4 channels are layer weights
  //summing to ~255) by factor 2.
  //
  //Algorithm: per-channel max within each 2x2 footprint, then renormalize the
  //4 channels so they sum to 255. This keeps the dominant layer crisp at coarser
  //LODs and avoids the grey-out that bilinear averaging causes for splatmaps.
  splatmap: function(src, srcW, srcH){
    var dstW = srcW >> 1;
    var dstH = srcH >> 1;
    var dst = new Uint8ClampedArray(dstW * dstH * 4);
    for(var y = 0; y < dstH; y++){
      for(var x = 0; x < dstW; x++){
        var sx = x << 1;
        var sy = y << 1;
        var i0 = (sy * srcW + sx) * 4;
        var i1 = i0 + 4;
        var i2 = ((sy + 1) * srcW + sx) * 4;
        var i3 = i2 + 4;
        var r = Math.max(src[i0],   src[i1],   src[i2],   src[i3]);
        var g = Math.max(src[i0+1], src[i1+1], src[i2+1], src[i3+1]);
        var b = Math.max(src[i0+2], src[i1+2], src[i2+2], src[i3+2]);
        var a = Math.max(src[i0+3], src[i1+3], src[i2+3], src[i3+3]);
        var sum = r + g + b + a;
        var di = (y * dstW + x) * 4;
        if(sum === 0){
          //All channels zero (no painted layers here) — default to channel 0.
          dst[di] = 255; dst[di+1] = 0; dst[di+2] = 0; dst[di+3] = 0;
        } else {
          var k = 255 / sum;
          dst[di]   = Math.round(r * k);
          dst[di+1] = Math.round(g * k);
          dst[di+2] = Math.round(b * k);
          dst[di+3] = Math.round(a * k);
        }
      }
    }
    return dst;
  },

  //Downsample a single-channel index map by factor 2.
  //
  //Algorithm: nearest-dominant — output pixel is the most-frequent index value
  //in the 2x2 footprint, ties resolved to the lowest index. Bilinear averaging
  //of an index map is wrong (averages index 0 and 4 → 2, a different material).
  indexMap: function(src, srcW, srcH){
    var dstW = srcW >> 1;
    var dstH = srcH >> 1;
    var dst = new Uint8ClampedArray(dstW * dstH);
    for(var y = 0; y < dstH; y++){
      for(var x = 0; x < dstW; x++){
        var sx = x << 1;
        var sy = y << 1;
        var a = src[sy * srcW + sx];
        var b = src[sy * srcW + sx + 1];
        var c = src[(sy + 1) * srcW + sx];
        var d = src[(sy + 1) * srcW + sx + 1];
        var counts = {};
        counts[a] = (counts[a] || 0) + 1;
        counts[b] = (counts[b] || 0) + 1;
        counts[c] = (counts[c] || 0) + 1;
        counts[d] = (counts[d] || 0) + 1;
        var best = -1, bestCount = 0;
        Object.keys(counts).forEach(function(k){
          var ki = parseInt(k, 10);
          var n = counts[k];
          if(n > bestCount || (n === bestCount && (best === -1 || ki < best))){
            best = ki;
            bestCount = n;
          }
        });
        dst[y * dstW + x] = best;
      }
    }
    return dst;
  },

  //Generate a full LOD pyramid for a layer.
  //Returns [{width, height, pixels}] from level 0 (the input) down to 2x2.
  //
  //layerKind: 'heightmap' | 'splatmap' | 'indexMap'
  //opts: {mode: 'bilinear'|'max'|'min'} (heightmap only)
  generatePyramid: function(srcPixels, srcW, srcH, layerKind, opts){
    opts = opts || {};
    var levels = [{width: srcW, height: srcH, pixels: srcPixels}];
    var w = srcW, h = srcH;
    var current = srcPixels;
    while(w > 1 && h > 1){
      var next;
      if(layerKind === 'heightmap')      next = ALand.core.mipGenerator.heightmap(current, w, h, opts.mode);
      else if(layerKind === 'splatmap')  next = ALand.core.mipGenerator.splatmap(current, w, h);
      else if(layerKind === 'indexMap')  next = ALand.core.mipGenerator.indexMap(current, w, h);
      else throw new Error('a-land mipGenerator: unknown layerKind "' + layerKind + '"');
      w = w >> 1;
      h = h >> 1;
      levels.push({width: w, height: h, pixels: next});
      current = next;
    }
    return levels;
  }
};

//Per-image PaintCommand + History primitives. The editor is fundamentally
//a drawing application — each editable image (heightmap, each splat mask,
//each future mask type) owns its OWN undo/redo stack. Undoing on the
//heightmap does not unstroke a brush on a splat mask.
//
//Phase B scaffolds the API. Phase E (paint mode) builds on top — every paint
//operation MUST go through a PaintCommand, no direct pixel writes.

ALand.core = ALand.core || {};

//A PaintCommand captures a paint operation as a before/after bbox patch.
//  image: the editable image (must expose writeRegion(bbox, pixels)).
//  bbox: {x, y, w, h} of the affected region.
//  beforePixels, afterPixels: typed-array snapshots of bbox at the two states.
ALand.core.PaintCommand = function(image, bbox, beforePixels, afterPixels){
  this.image = image;
  this.bbox = bbox;
  this.beforePixels = beforePixels;
  this.afterPixels = afterPixels;
};

ALand.core.PaintCommand.prototype.undo = function(){
  this.image.writeRegion(this.bbox, this.beforePixels);
};

ALand.core.PaintCommand.prototype.redo = function(){
  this.image.writeRegion(this.bbox, this.afterPixels);
};

//Per-image undo/redo stack with LRU cap on the undo side.
//New commands invalidate the redo stack (standard editor behaviour).
ALand.core.History = function(maxCommands){
  this.undoStack = [];
  this.redoStack = [];
  this.maxCommands = maxCommands || 100;
};

ALand.core.History.prototype.push = function(command){
  this.undoStack.push(command);
  this.redoStack.length = 0;
  if(this.undoStack.length > this.maxCommands){
    this.undoStack.shift();
  }
};

ALand.core.History.prototype.undo = function(){
  if(this.undoStack.length === 0) return false;
  var cmd = this.undoStack.pop();
  cmd.undo();
  this.redoStack.push(cmd);
  return true;
};

ALand.core.History.prototype.redo = function(){
  if(this.redoStack.length === 0) return false;
  var cmd = this.redoStack.pop();
  cmd.redo();
  this.undoStack.push(cmd);
  return true;
};

ALand.core.History.prototype.canUndo = function(){ return this.undoStack.length > 0; };
ALand.core.History.prototype.canRedo = function(){ return this.redoStack.length > 0; };
ALand.core.History.prototype.clear = function(){
  this.undoStack.length = 0;
  this.redoStack.length = 0;
};

//Single mutation surface for the scene's world state. Anything that changes
//world state (height at a point, material parameter, light intensity, future
//object position) routes through here so the streaming layer, editor preview,
//inter-component integration, and future sandboxed scripting all hook in
//through one well-defined surface.
//
//Phase B: event-emitter scaffold + canonical mutation method names.
//Phase C: routes mutations to real tile invalidation + scene state.
//Phase E: editor paint commands publish through here for live preview.
//Phase 0.3+: sandboxed scripts use this as their ONLY world I/O.

ALand.core = ALand.core || {};

ALand.core.WorldAuthority = function(){
  this.listeners = [];
};

ALand.core.WorldAuthority.prototype.subscribe = function(listener){
  this.listeners.push(listener);
  var self = this;
  return function unsubscribe(){
    var i = self.listeners.indexOf(listener);
    if(i !== -1) self.listeners.splice(i, 1);
  };
};

ALand.core.WorldAuthority.prototype._emit = function(event){
  for(var i = 0; i < this.listeners.length; i++){
    this.listeners[i](event);
  }
};

//Canonical mutation methods. Phase C wires these to real state; until then
//they just fan out events so subscribers can be developed in parallel.

ALand.core.WorldAuthority.prototype.setHeightAt = function(x, z, value){
  this._emit({type: 'heightChange', x: x, z: z, value: value});
};

ALand.core.WorldAuthority.prototype.setMaskAt = function(x, z, channel, value){
  this._emit({type: 'maskChange', x: x, z: z, channel: channel, value: value});
};

ALand.core.WorldAuthority.prototype.invalidateTile = function(lod, tileX, tileY, source){
  this._emit({type: 'tileInvalidate', lod: lod, x: tileX, y: tileY, source: source});
};

//Registry for shader-chunk extensions. Sibling a-* components register GLSL
//fragments against named injection points in a-land's terrain shader; a-land
//also publishes reusable chunks (custom-mip mask sampling, height-blend) that
//siblings can borrow for their own materials.
//
//Phase B: registry surface. Phase D: terrain shader runs applyTo() to splice
//registered chunks into "// @inject:foo" lines at material-creation time.

ALand.core = ALand.core || {};

ALand.core.MaterialExtensions = function(){
  //injection point name → array of {glsl, source}
  this.chunks = {};
  //named chunks a-land publishes for siblings to borrow into their materials
  this.published = {};
};

//Register a GLSL chunk to be injected at "// @inject:<name>" in a-land's
//shaders. source: name of the registering component (e.g., 'a-starry-sky'),
//annotated into the spliced output for debugging.
ALand.core.MaterialExtensions.prototype.register = function(injectionPoint, glslChunk, source){
  if(!this.chunks[injectionPoint]) this.chunks[injectionPoint] = [];
  this.chunks[injectionPoint].push({glsl: glslChunk, source: source || 'unknown'});
};

ALand.core.MaterialExtensions.prototype.getChunksFor = function(injectionPoint){
  return this.chunks[injectionPoint] || [];
};

//Replace all "// @inject:foo" lines in a shader source with the concatenated
//registered chunks for each name. Lines with no registered chunks become a
//no-op comment so the shader stays syntactically valid + greppable.
ALand.core.MaterialExtensions.prototype.applyTo = function(shaderSource){
  var self = this;
  return shaderSource.replace(/\/\/ @inject:(\w+)/g, function(match, name){
    var chunks = self.getChunksFor(name);
    if(chunks.length === 0) return '// (no chunks injected at ' + name + ')';
    return chunks.map(function(c){
      return '// from: ' + c.source + '\n' + c.glsl;
    }).join('\n');
  });
};

//Publish a reusable chunk that siblings can borrow into their own materials.
ALand.core.MaterialExtensions.prototype.publish = function(name, glslChunk){
  this.published[name] = glslChunk;
};

ALand.core.MaterialExtensions.prototype.getPublished = function(name){
  return this.published[name] || null;
};

//AUTO-GENERATED from src/glsl/terrain/{terrain.vert,terrain.frag} by
//src/python/create-shader.py. **Edit the .glsl sources, not this file.**
//
//Three.js auto-prepends: precision, in vec3 position, in vec3 normal, in
//vec2 uv, modelViewMatrix, projectionMatrix, etc. We declare our extra
//attributes (skirt) and uniforms in the GLSL sources.
//
//GLSL3 is mandatory because we use sampler2DArray for the per-material PBR
//DataArrayTextures. Three.js expands `#include <chunk>` directives inside
//ShaderMaterial during compile, so the GLSL can pull in standard fog /
//tonemapping / colorspace chunks like a MeshStandardMaterial would.

ALand.runtime = ALand.runtime || {};
ALand.runtime.shaders = ALand.runtime.shaders || {};

ALand.runtime.shaders.terrainVert = [
    'in float skirt;',

    '// Node (geometry) rect vs tile (texture) rect. They coincide for lod >= 0',
    '// nodes; for SUB-TILE nodes (negative lods — the quadtree recursing below',
    '// streamed-tile level near the camera) the node is a quarter/sixteenth/...',
    '// of its LOD-0 tile, so heightmap/splatmap UVs must be derived from the',
    '// tile rect, not the patch rect.',
    'uniform vec2 u_patchOrigin;',
    'uniform float u_patchSize;',
    'uniform vec2 u_tileOrigin;',
    'uniform float u_tileSize;',
    'uniform sampler2D u_heightmap;',
    'uniform float u_heightmapTexelSize;',
    'uniform float u_verticalOffset;',
    'uniform float u_verticalScale;',
    'uniform float u_skirtDepth;',

    '// CDLOD morph between current LOD and its parent LOD. Snaps odd verts',
    '// to the nearest even vert as morphT approaches 1, so the patch geometry',
    '// collapses to match the parent vertex layout right before the LOD swap.',
    '// Height is also blended from this-LOD → parent-LOD heightmap across the',
    '// morph zone so the heightmap detail decays smoothly to match what the',
    '// parent patch will render after the swap (instead of popping coarser).',
    '// When the parent tile is not in cache, director binds this heightmap as',
    '// the parent fallback, making the mix a no-op.',
    'uniform float u_morphStart;',
    'uniform float u_morphEnd;',
    'uniform float u_patchResolution;',
    'uniform vec3 u_cameraPos;',

    'uniform sampler2D u_parentHeightmap;',
    'uniform vec2 u_parentOrigin;',
    'uniform float u_parentSize;',

    '// Per-material vertex displacement: sample the splatmap + per-channel',
    '// material height at this vertex, weighted-blend, and add to worldY. Director',
    '// sets u_displacementScale to 0 on nodes whose vertex spacing is too coarse',
    '// to resolve material-scale features, AND the morph zone blends toward the',
    '// PARENT node\'s amplitude (u_parentDisplacementScale) — fading to zero only',
    '// when the parent really has none — so LOD swaps have no pop in elevation.',
    '//',
    '// Height comes from the dedicated u_heightArray (the real *_height.png maps),',
    '// the SAME source the fragment POM uses — so geometry and parallax agree. (It',
    '// previously read the ORM alpha channel, but that was a lossy re-pack with',
    '// wildly inconsistent per-material ranges, e.g. grass only spanned 63..133,',
    '// so grass barely displaced while its full-detail height map went unused.)',
    'uniform sampler2D u_splatmap;',
    'uniform sampler2DArray u_heightArray;',
    'uniform int u_layerR;',
    'uniform int u_layerG;',
    'uniform int u_layerB;',
    'uniform int u_layerA;',
    'uniform vec4 u_layerTiling;',
    'uniform float u_displacementScale;',
    'uniform float u_parentDisplacementScale;',

    'out vec3 v_worldPos;',
    'out vec2 v_worldXZ;',
    'out float v_morphT;',

    '#include <common>',
    '#include <fog_pars_vertex>',

    '// Tile textures are baked EDGE-ALIGNED (texel 0 ON the tile\'s min edge,',
    '// texel N-1 ON the max edge; adjacent tiles share their boundary sample —',
    '// see bake-test-world.py), so a [0,1] patch-local coordinate maps to texel',
    '// CENTERS spanning [0.5/N, 1 - 0.5/N]. Mirrors tileUV in terrain.frag;',
    '// sampling with the raw coordinate drifts up to half a texel across the',
    '// tile, which desynced vertex heights from the fragment-stage maps.',
    'vec2 tileUV(vec2 local01, float texelSize) {',
      'return local01 * (1.0 - texelSize) + 0.5 * texelSize;',
    '}',

    '// Hex stochastic tiling — vertex-stage twin of the fragment shader\'s',
    '// sampleHex* helpers (same triangle grid, same hash, so displaced geometry',
    '// agrees with the parallax + shading the fragment stage computes). Each',
    '// sample point blends 3 taps of the same texture at per-grid-cell random UV',
    '// OFFSETS, which destroys the periodic repeat without rotating the content.',
    'const float HEX_GRID_SCALE = 3.4641016; // 2*sqrt(3): grid cells per UV unit',
    'vec2 hexHash22(vec2 p) {',
      'p = vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3)));',
      'return fract(sin(p) * 43758.5453);',
    '}',
    'void hexGrid(vec2 uv, out float w1, out float w2, out float w3,',
                 'out vec2 v1, out vec2 v2, out vec2 v3) {',
      'const mat2 skew = mat2(1.0, 0.0, -0.5773502692, 1.1547005384); // column-major',
      'vec2 skewed = skew * (uv * HEX_GRID_SCALE);',
      'vec2 base = floor(skewed);',
      'vec3 t = vec3(fract(skewed), 0.0);',
      't.z = 1.0 - t.x - t.y;',
      'if (t.z > 0.0) {',
        'w1 = t.z; w2 = t.y; w3 = t.x;',
        'v1 = base; v2 = base + vec2(0.0, 1.0); v3 = base + vec2(1.0, 0.0);',
      '} else {',
        'w1 = -t.z; w2 = 1.0 - t.y; w3 = 1.0 - t.x;',
        'v1 = base + vec2(1.0, 1.0); v2 = base + vec2(1.0, 0.0); v3 = base + vec2(0.0, 1.0);',
      '}',
    '}',
    '// No screen-space derivatives in the vertex stage, so the caller passes an',
    '// explicit mip level chosen from the vertex grid\'s spacing (see main).',
    'float sampleHexHeight(vec2 uv, int layer, float mip) {',
      'float w1, w2, w3; vec2 v1, v2, v3;',
      'hexGrid(uv, w1, w2, w3, v1, v2, v3);',
      'float s1 = textureLod(u_heightArray, vec3(uv + hexHash22(v1), float(layer)), mip).r;',
      'float s2 = textureLod(u_heightArray, vec3(uv + hexHash22(v2), float(layer)), mip).r;',
      'float s3 = textureLod(u_heightArray, vec3(uv + hexHash22(v3), float(layer)), mip).r;',
      'vec3 w = pow(vec3(w1, w2, w3), vec3(3.0));',
      'w /= (w.x + w.y + w.z);',
      'return s1 * w.x + s2 * w.y + s3 * w.z;',
    '}',
    '// shadowmap_pars_vertex declares vDirectionalShadowCoord[] etc. so the',
    '// fragment shader can sample shadow maps. shadowmap_vertex (in main) fills',
    '// them in from worldPosition × directionalShadowMatrix[i] per directional',
    '// shadow-casting light. Three.js sizes the arrays via NUM_DIR_LIGHT_SHADOWS',
    '// + friends, defined automatically when lights: true is set on the material.',
    '#include <shadowmap_pars_vertex>',

    'void main() {',
      'vec2 localXZ = position.xz;',
      'vec2 preWorldXZ = u_patchOrigin + localXZ * u_patchSize;',

      '// Morph factor (0 = full detail, 1 = collapsed to parent grid). The',
      '// distance includes camera altitude ABOVE the terrain\'s max height, the',
      '// same metric the director\'s quadtree selection uses — both sides must',
      '// agree or patches sit in the wrong band and morph seams open up.',
      'float dXZ = distance(u_cameraPos.xz, preWorldXZ);',
      'float dy = max(u_cameraPos.y - (u_verticalOffset + u_verticalScale), 0.0);',
      'float distToCam = sqrt(dXZ * dXZ + dy * dy);',
      'float morphT = clamp((distToCam - u_morphStart) / max(0.001, u_morphEnd - u_morphStart), 0.0, 1.0);',
      'float parentRes = u_patchResolution * 0.5;',
      'vec2 parentXZ = floor(localXZ * parentRes + 0.5) / parentRes;',
      'vec2 morphedXZ = mix(localXZ, parentXZ, morphT);',

      'vec2 worldXZ = u_patchOrigin + morphedXZ * u_patchSize;',

      '// Heightmap + splatmap UVs come from the TILE rect, not the node rect:',
      '// sub-tile nodes render a sub-region of their LOD-0 tile\'s textures.',
      'vec2 tileLocal = (worldXZ - u_tileOrigin) / u_tileSize;',

      '// Sample both heightmaps at the morphed world position and blend.',
      '// Parent UV is computed in world space so it lines up correctly with',
      '// the parent tile (which covers 2x the world area at the same texel',
      '// count). For sub-tile nodes the parent rect is usually this same tile,',
      '// making the height blend a no-op — by design.',
      'float hThis = texture(u_heightmap, tileUV(tileLocal, u_heightmapTexelSize)).r;',
      'vec2 parentUV = (worldXZ - u_parentOrigin) / u_parentSize;',
      'float hParent = texture(u_parentHeightmap, tileUV(parentUV, u_heightmapTexelSize)).r;',
      'float h = mix(hThis, hParent, morphT);',
      'float worldY = u_verticalOffset + h * u_verticalScale;',

      '// Per-material vertex displacement. Skips entirely when neither this node',
      '// nor its parent displaces. The morph zone blends this node\'s amplitude',
      '// toward the parent\'s so the LOD swap has no elevation pop.',
      'float dispScale = mix(u_displacementScale, u_parentDisplacementScale, morphT);',
      'if (max(u_displacementScale, u_parentDisplacementScale) > 0.0) {',
        '// Splat tiles share the height tiles\' resolution + edge-aligned bake.',
        'vec4 sw = texture(u_splatmap, tileUV(tileLocal, u_heightmapTexelSize));',
        'float wsum = sw.r + sw.g + sw.b + sw.a;',
        'if (wsum > 0.001) sw /= wsum;',

        '// Band-limit the displacement field to the vertex grid. At material',
        '// tiling scales one vertex step crosses HUNDREDS of height-map texels;',
        '// point-sampling mip 0 at that stride aliases, and because the morph',
        '// slides sample positions as the camera moves, the aliased heights',
        '// crawl frame-to-frame — the near-field shimmer. Pick the mip whose',
        '// texel pitch matches the (morph-widened) vertex spacing: the grid',
        '// carries only frequencies it can represent, and POM + normal maps',
        '// restore the rest per-fragment. The morph factor also doubles the',
        '// spacing toward the parent\'s, so the mip matches the parent\'s at the',
        '// swap — no height pop.',
        'float vertexSpacing = (u_patchSize / u_patchResolution) * (1.0 + morphT);',
        'float heightTexSize = float(textureSize(u_heightArray, 0).x);',
        'float hDisp = 0.0;',
        'if (u_layerR >= 0 && sw.r > 0.001) {',
          'hDisp += sampleHexHeight(worldXZ * u_layerTiling.r, u_layerR,',
                     'log2(max(vertexSpacing * u_layerTiling.r * heightTexSize, 1.0))) * sw.r;',
        '}',
        'if (u_layerG >= 0 && sw.g > 0.001) {',
          'hDisp += sampleHexHeight(worldXZ * u_layerTiling.g, u_layerG,',
                     'log2(max(vertexSpacing * u_layerTiling.g * heightTexSize, 1.0))) * sw.g;',
        '}',
        'if (u_layerB >= 0 && sw.b > 0.001) {',
          'hDisp += sampleHexHeight(worldXZ * u_layerTiling.b, u_layerB,',
                     'log2(max(vertexSpacing * u_layerTiling.b * heightTexSize, 1.0))) * sw.b;',
        '}',
        'if (u_layerA >= 0 && sw.a > 0.001) {',
          'hDisp += sampleHexHeight(worldXZ * u_layerTiling.a, u_layerA,',
                     'log2(max(vertexSpacing * u_layerTiling.a * heightTexSize, 1.0))) * sw.a;',
        '}',
        'worldY += hDisp * dispScale;',
      '}',

      'worldY -= skirt * u_skirtDepth;',

      'v_worldPos = vec3(worldXZ.x, worldY, worldXZ.y);',
      'v_worldXZ = worldXZ;',
      'v_morphT = morphT;',

      '// Three.js stock fog_vertex wants `mvPosition`; shadowmap_vertex wants',
      '// `worldPosition`; a-starry-sky\'s fog_vertex override wants `transformed`',
      '// (the local-space post-skinning position it then multiplies by modelMatrix',
      '// to get world). Our terrain mesh sits at identity modelMatrix and we\'ve',
      '// already done the patch→world math, so `transformed` and `worldPosition`',
      '// both collapse to v_worldPos. Provide all three so any combination of',
      '// chunk overrides finds what it expects.',
      'vec3 transformed = v_worldPos;',
      'vec4 worldPosition = vec4(v_worldPos, 1.0);',
      'vec4 mvPosition = modelViewMatrix * worldPosition;',
      'gl_Position = projectionMatrix * mvPosition;',

      '#include <fog_vertex>',
      '#include <shadowmap_vertex>',
    '}',
].join('\n');

ALand.runtime.shaders.terrainFrag = [
    'precision highp float;',
    'precision highp sampler2DArray;',

    'in vec3 v_worldPos;',
    'in vec2 v_worldXZ;',
    'in float v_morphT;',

    '// Tile (texture) rect — the world-space square the bound heightmap/splatmap',
    '// tiles cover. NOT the node/patch rect: sub-tile nodes (negative lods)',
    '// render a sub-region of their LOD-0 tile, so all texture UVs derive from',
    '// the tile rect.',
    'uniform vec2 u_tileOrigin;',
    'uniform float u_tileSize;',

    '// Heightmaps re-bound at fragment stage so we can derive the macro normal',
    '// at fragment frequency (per-pixel) instead of at the LOD-tessellated',
    '// vertex frequency. Both this-LOD and parent-LOD heightmaps are sampled',
    '// so the gradient (and therefore lighting) blends smoothly across the',
    '// morph zone, matching what the vertex shader does for positions.',
    'uniform sampler2D u_heightmap;',
    'uniform float u_heightmapTexelSize;',
    'uniform float u_verticalScale;',

    'uniform sampler2D u_parentHeightmap;',
    'uniform vec2 u_parentOrigin;',
    'uniform float u_parentSize;',

    'uniform sampler2D u_splatmap;',
    'uniform sampler2D u_parentSplatmap;',
    'uniform sampler2DArray u_albedoArray;',
    'uniform sampler2DArray u_normalArray;',
    'uniform sampler2DArray u_ormArray;',
    'uniform sampler2DArray u_heightArray;',

    '// Parallax-occlusion mapping. u_pomDepth is how deep (in world units) the',
    '// material height field appears below the geometric surface; the Y projection',
    '// gets a UV offset ray-marched against that field. Faded by distance so far',
    '// fragments don\'t pay for taps they can\'t resolve.',
    'uniform float u_pomDepth;',
    'uniform float u_pomFadeStart;',
    'uniform float u_pomFadeEnd;',

    '// Splatmap channel → array layer index. -1 = channel unused.',
    'uniform int u_layerR;',
    'uniform int u_layerG;',
    'uniform int u_layerB;',
    'uniform int u_layerA;',

    '// Per-channel world-space UV scale, one entry per splatmap channel R/G/B/A.',
    '// Director computes this from MaterialLibrary.tiling (map.json "tiling"',
    '// field) as `1.0 / tiling` → "world units per texture repeat".',
    'uniform vec4 u_layerTiling;',

    'uniform vec3 u_fallbackColor;',

    '// Camera position is already in vertex; binding again in frag so we can',
    '// compute view vector (PBR) and distance-from-camera (detail fade).',
    'uniform vec3 u_cameraPos;',

    '// Detail-normal distance fade. Material normal perturbations are useful',
    '// up close and turn into noise/shimmer at range; we lerp the tangent-',
    '// space detail toward (0,0,1) between these two world-space distances.',
    'uniform float u_detailFadeStart;',
    'uniform float u_detailFadeEnd;',

    '// Albedo repeat suppression at range: past these distances the splat-blended',
    '// albedo fades toward each material\'s average colour (its top mip level).',
    '// Real ground stops reading as a pattern at range; a tiled texture doesn\'t —',
    '// the lattice survives every anti-repeat trick because both blend scales are',
    '// still periodic. Killing the variation (not the lighting) is the honest fix.',
    'uniform float u_repeatFadeStart;',
    'uniform float u_repeatFadeEnd;',

    '// Diagnostic view selector, driven by the aland-debug-render HUD. 0 = normal',
    '// shading; non-zero overrides fragColor with an isolated channel so we can',
    '// inspect the pieces (albedo, macro normal, final normal, ORM, material',
    '// height, triplanar weights, POM offset) and a neutral-lit pass that shades',
    '// the real surface normal with a fixed white sun — bypassing the scene\'s HDR',
    '// lights so we can judge the normals without the tone-mapped blowout.',
    'uniform int u_debugView;',

    'out vec4 fragColor;',

    '// Three.js fog + lights + shadow uniforms arrive via the merged',
    '// UniformsLib chunks and the material\'s fog/lights flags. The _pars_',
    '// chunks below declare uniforms + structs + helpers; the corresponding',
    '// non-pars chunks have gl_FragColor refs (illegal under GLSL3 — `gl_` is',
    '// reserved), so we inline the equivalent math at the bottom of main()',
    '// against our `fragColor` output instead.',
    '//',
    '// Three.js auto-prepends the DECLARATIONS for tone mapping and output',
    '// colorspace (toneMapping(), linearToOutputTexel()) for any non-raw',
    '// ShaderMaterial — but unlike stock materials it never CALLS them for us,',
    '// so main() applies both explicitly after lighting.',
    '#include <common>',
    '#include <packing>',
    '#include <fog_pars_fragment>',
    '#include <lights_pars_begin>',
    '#include <shadowmap_pars_fragment>',

    '// Tile textures (heightmap, splatmap) are baked EDGE-ALIGNED: texel 0 sits',
    '// exactly ON the tile\'s min edge and texel N-1 ON the max edge, so adjacent',
    '// tiles share their boundary sample (see bake-test-world.py). Texel CENTERS',
    '// therefore span [0.5/N, 1 - 0.5/N] in UV space, and a raw [0,1] patch-local',
    '// coordinate must be remapped onto that span before sampling. Sampling with',
    '// the raw coordinate instead drifts by up to half a texel across the tile',
    '// (twice that through the parent-LOD blend, which covers 2x the world per',
    '// texel) — that drift is what made heightmap, splatmap, and geometry all',
    '// look subtly misaligned with each other.',
    'vec2 tileUV(vec2 local01, float texelSize) {',
      'return local01 * (1.0 - texelSize) + 0.5 * texelSize;',
    '}',

    '// Triplanar projection: sample the same world-space material from three',
    '// cardinal-axis-aligned UV projections (YZ for X-facing surfaces, XZ for',
    '// Y-facing surfaces, XY for Z-facing surfaces) and blend by weights',
    '// derived from |macroN|. Eliminates the UV stretching that plain world-XZ',
    '// projection has on cliffs (where the surface normal is mostly horizontal).',
    '//',
    '// Cost: 3x texture taps per map per channel. For 4 splat channels with 3',
    '// maps (albedo/normal/ORM) that\'s 36 taps per fragment in worst case,',
    '// vs 12 with the old single-projection sampling. Worth it.',

    '// Triplanar weights, sharpened so we don\'t get too much smear in the 45°',
    '// transition regions. Renormalized to sum to 1 so blended results are',
    '// energy-preserving.',
    'vec3 triplanarWeights(vec3 macroN) {',
      'vec3 w = pow(abs(macroN), vec3(4.0));',
      'return w / (w.x + w.y + w.z + 0.0001);',
    '}',

    '// ----- hex stochastic tiling ---------------------------------------------',
    '//',
    '// Anti-repeat for the ground-facing (Y) projection. The texture plane is',
    '// partitioned into a triangle grid; each fragment blends 3 taps of the same',
    '// texture, one per surrounding grid vertex, each at a random UV OFFSET',
    '// hashed from that vertex. Every grid cell therefore shows a different',
    '// window into the texture and the periodic lattice never survives — unlike',
    '// the previous two-scale rotated blend, where both scales were still',
    '// periodic and the repeat re-emerged at range. Offsets only (no rotation):',
    '// rotated normal-map taps would need per-tap vector unrotation, and',
    '// rotation isn\'t needed once the lattice is broken.',
    '//',
    '// Sampling goes through textureGrad with derivatives computed ONCE in',
    '// main() (uniform control flow — dFdx inside the splat-channel branches is',
    '// undefined) and scaled per-layer, so mip selection ignores the random',
    '// offsets and stays seam-free across triangle-grid boundaries.',
    'const float HEX_GRID_SCALE = 3.4641016; // 2*sqrt(3): grid cells per UV unit',
    'vec2 hexHash22(vec2 p) {',
      'p = vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3)));',
      'return fract(sin(p) * 43758.5453);',
    '}',
    'void hexGrid(vec2 uv, out float w1, out float w2, out float w3,',
                 'out vec2 v1, out vec2 v2, out vec2 v3) {',
      'const mat2 skew = mat2(1.0, 0.0, -0.5773502692, 1.1547005384); // column-major',
      'vec2 skewed = skew * (uv * HEX_GRID_SCALE);',
      'vec2 base = floor(skewed);',
      'vec3 t = vec3(fract(skewed), 0.0);',
      't.z = 1.0 - t.x - t.y;',
      'if (t.z > 0.0) {',
        'w1 = t.z; w2 = t.y; w3 = t.x;',
        'v1 = base; v2 = base + vec2(0.0, 1.0); v3 = base + vec2(1.0, 0.0);',
      '} else {',
        'w1 = -t.z; w2 = 1.0 - t.y; w3 = 1.0 - t.x;',
        'v1 = base + vec2(1.0, 1.0); v2 = base + vec2(1.0, 0.0); v3 = base + vec2(0.0, 1.0);',
      '}',
    '}',
    'vec3 sampleHexArray(sampler2DArray smp, vec2 uv, int layer, vec2 duvdx, vec2 duvdy) {',
      'float w1, w2, w3; vec2 v1, v2, v3;',
      'hexGrid(uv, w1, w2, w3, v1, v2, v3);',
      'vec3 s1 = textureGrad(smp, vec3(uv + hexHash22(v1), float(layer)), duvdx, duvdy).rgb;',
      'vec3 s2 = textureGrad(smp, vec3(uv + hexHash22(v2), float(layer)), duvdx, duvdy).rgb;',
      'vec3 s3 = textureGrad(smp, vec3(uv + hexHash22(v3), float(layer)), duvdx, duvdy).rgb;',
      '// Sharpen the barycentric weights so most of each triangle shows a single',
      '// tap; broad 3-way averaging visibly lowers contrast ("ghosting").',
      'vec3 w = pow(vec3(w1, w2, w3), vec3(3.0));',
      'w /= (w.x + w.y + w.z);',
      'return s1 * w.x + s2 * w.y + s3 * w.z;',
    '}',

    '// ----- triplanar sampling --------------------------------------------------',
    '//',
    '// All triplanar samplers take `yProjXZ` as the world-XZ to use for the',
    '// Y-projection sample. For non-POM callers it\'s just worldPos.xz; for POM',
    '// callers it\'s worldPos.xz + parallax_offset, so micro-displacement only',
    '// affects ground-facing samples and not X/Z (cliff) projections.',
    '//',
    '// Only the Y projection is hex-tiled: it covers nearly all visible ground,',
    '// it\'s where the repeat reads, and cliffs (X/Z) get natural variation from',
    '// the macro normal anyway. 5 taps per map per channel (3 hex + 2 plain) vs',
    '// 6 with the old two-scale blend. dWdx/dWdy are dFdx/dFdy of world XZ from',
    '// main(); scaled by uvScale here to become UV-space derivatives.',
    'vec3 triplanarAlbedo(int layer, vec3 worldPos, vec2 yProjXZ, vec3 w, float uvScale, vec2 dWdx, vec2 dWdy) {',
      'vec3 sX = texture(u_albedoArray, vec3(worldPos.yz * uvScale, float(layer))).rgb;',
      'vec3 sY = sampleHexArray(u_albedoArray, yProjXZ * uvScale, layer, dWdx * uvScale, dWdy * uvScale);',
      'vec3 sZ = texture(u_albedoArray, vec3(worldPos.xy * uvScale, float(layer))).rgb;',
      'return sX * w.x + sY * w.y + sZ * w.z;',
    '}',

    '// ORM convention: R = ambient occlusion, G = roughness, B = metalness.',
    'vec3 triplanarORM(int layer, vec3 worldPos, vec2 yProjXZ, vec3 w, float uvScale, vec2 dWdx, vec2 dWdy) {',
      'vec3 sX = texture(u_ormArray, vec3(worldPos.yz * uvScale, float(layer))).rgb;',
      'vec3 sY = sampleHexArray(u_ormArray, yProjXZ * uvScale, layer, dWdx * uvScale, dWdy * uvScale);',
      'vec3 sZ = texture(u_ormArray, vec3(worldPos.xy * uvScale, float(layer))).rgb;',
      'return sX * w.x + sY * w.y + sZ * w.z;',
    '}',

    '// Triplanar normal in WORLD space. Each projection\'s tangent-space sample',
    '// (RGB in [0,1] → XYZ in [-1,+1]) is swizzled into world space according',
    '// to which axis was its "out of surface" direction. macroN\'s sign per axis',
    '// flips the projection direction when the surface faces -X / -Y / -Z.',
    '// Result is the world-space perturbation including the macro alignment;',
    '// downstream code uses it directly (no extra TBN math needed).',
    '// Hex taps blend the encoded [0,1] normals linearly before decoding —',
    '// valid because the offsets don\'t rotate the tangent frame.',
    'vec3 triplanarNormalWorld(int layer, vec3 worldPos, vec2 yProjXZ, vec3 macroN, vec3 w, float uvScale, vec2 dWdx, vec2 dWdy) {',
      'vec3 nX = texture(u_normalArray, vec3(worldPos.yz * uvScale, float(layer))).xyz * 2.0 - 1.0;',
      'vec3 nY = sampleHexArray(u_normalArray, yProjXZ * uvScale, layer, dWdx * uvScale, dWdy * uvScale) * 2.0 - 1.0;',
      'vec3 nZ = texture(u_normalArray, vec3(worldPos.xy * uvScale, float(layer))).xyz * 2.0 - 1.0;',
      '// X-projection: tangent plane = YZ. (nx,ny,nz) in TS → (z * sign, x, y) in world.',
      '// Y-projection: tangent plane = XZ. (nx,ny,nz) in TS → (x, z * sign, y) in world.',
      '// Z-projection: tangent plane = XY. (nx,ny,nz) in TS → (x, y, z * sign) in world.',
      'vec3 wX = vec3(nX.z * sign(macroN.x), nX.x, nX.y);',
      'vec3 wY = vec3(nY.x, nY.z * sign(macroN.y), nY.y);',
      'vec3 wZ = vec3(nZ.x, nZ.y, nZ.z * sign(macroN.z));',
      'return wX * w.x + wY * w.y + wZ * w.z;',
    '}',

    '// PBR — Cook-Torrance microfacet specular with GGX (Trowbridge-Reitz)',
    '// distribution, Smith-Schlick geometry, Schlick Fresnel. Energy-conserving',
    '// against a Lambertian diffuse. Standard formulation; nothing exotic.',
    '// metalness = 0 → dielectric (sand, dirt, grass, rock); F0 ≈ 0.04.',
    '// metalness = 1 → conductor; F0 = albedo, diffuse cancels out.',
    'vec3 ggxBRDF(vec3 N, vec3 V, vec3 L, vec3 albedo, float roughness, float metalness) {',
      'vec3 H = normalize(V + L);',
      'float NoL = max(dot(N, L), 0.0);',
      'float NoV = max(dot(N, V), 0.001);',
      'float NoH = max(dot(N, H), 0.0);',
      'float VoH = max(dot(V, H), 0.0);',

      'vec3 F0 = mix(vec3(0.04), albedo, metalness);',
      'float alpha = roughness * roughness;',
      'float alpha2 = alpha * alpha;',

      'float denom = NoH * NoH * (alpha2 - 1.0) + 1.0;',
      'float D = alpha2 / (3.14159265 * denom * denom);',

      'float k = (roughness + 1.0) * (roughness + 1.0) / 8.0;',
      'float gV = NoV / (NoV * (1.0 - k) + k);',
      'float gL = NoL / (NoL * (1.0 - k) + k);',
      'float G = gV * gL;',

      'vec3 F = F0 + (1.0 - F0) * pow(1.0 - VoH, 5.0);',

      'vec3 spec = (D * G * F) / max(4.0 * NoV * NoL, 0.001);',
      'vec3 kd = (1.0 - F) * (1.0 - metalness);',
      'vec3 diff = kd * albedo / 3.14159265;',

      'return (diff + spec) * NoL;',
    '}',

    '// ----- material-height sampling + POM -----------------------------------',
    '//',
    '// Height for parallax-occlusion is sampled Y-projection only (the ground-',
    '// facing direction). We don\'t run POM on the X/Z projections because (a) it',
    '// quickly becomes incoherent across triplanar projections — different',
    '// projections want different offset directions — and (b) cliffs are usually',
    '// rendered far enough below the macro-normal threshold that they fall',
    '// outside the close-distance POM window anyway. Cliffs end up sampling the',
    '// material height map indirectly via the regular albedo/normal/ORM blend.',

    '// Hex-tiled, same grid + hash as albedo/normal/ORM. If the height field',
    '// kept plain sampling while the colour/normal break up the repeat, the POM',
    '// displacement would tile on its own lattice and visibly disagree with the',
    '// surface drawn over it. 3 taps per active channel per POM step.',
    'float triplanarHeight(int layer, vec2 yProjXZ, float uvScale, vec2 dWdx, vec2 dWdy) {',
      'return sampleHexArray(u_heightArray, yProjXZ * uvScale, layer, dWdx * uvScale, dWdy * uvScale).r;',
    '}',

    '// Splat-weighted material height at a given world XZ. The POM ray-march hits',
    '// this once per step. uvScale + splatWeights + derivatives match the dispatch',
    '// site so the height agrees with what the surface samplers will see at the',
    '// same XZ.',
    'float sampleBlendedMaterialHeight(vec2 worldXZ, vec4 splatWeights, vec4 layerTiling, vec2 dWdx, vec2 dWdy) {',
      'float total = 0.0;',
      'float wsum  = 0.0;',
      'if (u_layerR >= 0 && splatWeights.r > 0.001) {',
        'total += triplanarHeight(u_layerR, worldXZ, layerTiling.r, dWdx, dWdy) * splatWeights.r;',
        'wsum  += splatWeights.r;',
      '}',
      'if (u_layerG >= 0 && splatWeights.g > 0.001) {',
        'total += triplanarHeight(u_layerG, worldXZ, layerTiling.g, dWdx, dWdy) * splatWeights.g;',
        'wsum  += splatWeights.g;',
      '}',
      'if (u_layerB >= 0 && splatWeights.b > 0.001) {',
        'total += triplanarHeight(u_layerB, worldXZ, layerTiling.b, dWdx, dWdy) * splatWeights.b;',
        'wsum  += splatWeights.b;',
      '}',
      'if (u_layerA >= 0 && splatWeights.a > 0.001) {',
        'total += triplanarHeight(u_layerA, worldXZ, layerTiling.a, dWdx, dWdy) * splatWeights.a;',
        'wsum  += splatWeights.a;',
      '}',
      'return (wsum > 0.0) ? total / wsum : 1.0;',
    '}',

    '// Ray-march the splat-weighted material height field along the view ray',
    '// (transformed into Y-projection tangent space) and return the world-XZ',
    '// offset where the ray crosses the surface. 6-step linear search +',
    '// 1-step lerp refinement; quality is OK for ~5cm depth.',
    '//',
    '// Result is faded by macroN.y (skip on cliffs) and by camera distance (POM',
    '// taps don\'t resolve past the close ring). When both fades are zero, we',
    '// fast-path return vec2(0) before sampling any heights.',

    '// Parallax offset limiting: cap the lateral material-shift to the height-',
    '// field depth. At grazing view angles the perspective term (1/depthRate)',
    '// explodes toward ~20x the depth with the 0.05 floor, smearing the material',
    '// by many texels — and because albedo/normal/ORM all sample at this same',
    '// offset, that smear shows up as directional streaking in the surface, not',
    '// just in the POM silhouette. Clamping length to u_pomDepth keeps the fake',
    '// displacement to a believable ~45-degree-max shift.',
    'vec2 limitParallax(vec2 off) {',
      'float m = length(off);',
      'return (m > u_pomDepth) ? off * (u_pomDepth / m) : off;',
    '}',

    'vec2 computeParallaxOffset(',
      'vec3 worldPos, vec3 macroN, vec4 splatWeights, vec4 layerTiling, vec3 cameraPos, vec2 dWdx, vec2 dWdy',
    '){',
      'float groundness = smoothstep(0.4, 0.85, max(macroN.y, 0.0));',
      'if (groundness < 0.001) return vec2(0.0);',

      'float dist = distance(worldPos, cameraPos);',
      'float distFade = 1.0 - smoothstep(u_pomFadeStart, u_pomFadeEnd, dist);',
      'if (distFade < 0.001) return vec2(0.0);',

      '// Tangent-space view (Y projection): TS = (world.x, world.z, world.y), so',
      '// ray.ts = (ray.x, ray.z, ray.y). Surface normal is +Y (world); ray goes',
      '// INTO surface when ray.y is negative. Convert to positive "depth into".',
      'vec3 ray = normalize(worldPos - cameraPos);',
      'float depthRate = max(-ray.y, 0.05);    // clamp grazing angles',
      'vec2 perDepthXZ = vec2(ray.x, ray.z) / depthRate;',

      '// March from depth=0 (geometric surface, height=1) to depth=u_pomDepth',
      '// (deepest valley, height=0). Stop when ray depth exceeds (1 - h) at the',
      '// sampled XZ — that\'s the surface intersection.',
      'const int STEPS = 6;',
      'float layerStep = 1.0 / float(STEPS);',
      'float rayDepth   = 0.0;',
      'float prevRayDepth = 0.0;',
      'float prevH      = 1.0;',
      'vec2  prevOffset = vec2(0.0);',
      'for (int i = 0; i < STEPS; i++) {',
        'rayDepth += layerStep;',
        'vec2 offsetXZ = perDepthXZ * rayDepth * u_pomDepth;',
        'float h = sampleBlendedMaterialHeight(worldPos.xz + offsetXZ, splatWeights, layerTiling, dWdx, dWdy);',
        'if (rayDepth >= 1.0 - h) {',
          '// Linear interpolation between prev (above surface) and curr (below).',
          '// Solves for the parametric point where the two depth lines cross.',
          'float beforeGap = (1.0 - prevH) - prevRayDepth;       // > 0 (above)',
          'float afterGap  = rayDepth - (1.0 - h);               // > 0 (below)',
          'float t = beforeGap / (beforeGap + afterGap + 0.0001);',
          'vec2 refinedOffset = mix(prevOffset, offsetXZ, t);',
          'return limitParallax(refinedOffset) * groundness * distFade;',
        '}',
        'prevRayDepth = rayDepth;',
        'prevH        = h;',
        'prevOffset   = offsetXZ;',
      '}',
      'return limitParallax(perDepthXZ * u_pomDepth) * groundness * distFade;',
    '}',

    '// Macro normal from 4-tap heightmap gradient on a single heightmap.',
    '// Stencil width: 2 texels each side (gradient spans 4 texels). Wider',
    '// stencil averages over more 8-bit height steps to wash out quantization',
    '// banding cheaply; the proper fix is a 16-bit heightmap decoder.',
    '// worldSize is the world-space extent the heightmap covers (patch size for',
    '// this-LOD, parent tile size for parent-LOD).',
    'vec3 macroNormalFromHmap(sampler2D hmap, vec2 local01, float worldSize) {',
      'float stencil = 2.0;',
      'vec2 uv = tileUV(local01, u_heightmapTexelSize);',
      'vec2 e = vec2(u_heightmapTexelSize * stencil, 0.0);',
      'float hL = texture(hmap, clamp(uv - e.xy, 0.0, 1.0)).r;',
      'float hR = texture(hmap, clamp(uv + e.xy, 0.0, 1.0)).r;',
      'float hD = texture(hmap, clamp(uv - e.yx, 0.0, 1.0)).r;',
      'float hU = texture(hmap, clamp(uv + e.yx, 0.0, 1.0)).r;',
      '// Edge-aligned texel pitch is worldSize/(N-1): one texel of UV offset',
      '// covers texelSize/(1-texelSize) of the tile\'s world extent.',
      'float worldStep = 2.0 * stencil * worldSize * u_heightmapTexelSize / (1.0 - u_heightmapTexelSize);',
      'return normalize(vec3(',
        '(hL - hR) * u_verticalScale,',
        'worldStep,',
        '(hD - hU) * u_verticalScale',
      '));',
    '}',

    '// Blended macro normal: this-LOD and parent-LOD gradients mixed by morphT.',
    '// Outside the morph zone (morphT = 0) only this-LOD contributes; inside,',
    '// the lighting transitions smoothly to what the parent patch will render',
    '// after the LOD swap. 8 taps total per fragment.',
    'vec3 macroNormalBlended(vec2 thisUV) {',
      'vec3 nThis = macroNormalFromHmap(u_heightmap, thisUV, u_tileSize);',
      'vec2 parentUV = (v_worldXZ - u_parentOrigin) / u_parentSize;',
      'vec3 nParent = macroNormalFromHmap(u_parentHeightmap, parentUV, u_parentSize);',
      'return normalize(mix(nThis, nParent, v_morphT));',
    '}',

    '// One splat channel\'s contribution: hex-tiled triplanar albedo, normal, AND',
    '// ORM, weighted by the channel weight and accumulated into the out params.',
    '// All three maps share the same grid + hash so they stay coherent — if the',
    '// albedo picks one offset and the normal another in the same fragment, the',
    '// lighting disagrees with the colour and the trick breaks. yProjXZ is the',
    '// world-XZ to sample the Y projection at (POM pre-offsets it; non-POM',
    '// callers pass worldPos.xz).',
    'void blendChannel(',
      'int layer, float weight, float uvScale, vec2 dWdx, vec2 dWdy,',
      'vec3 macroN, vec3 tpW, vec3 worldPos, vec2 yProjXZ,',
      'inout vec3 albedo, inout vec3 worldN, inout vec3 orm, inout vec3 avgAlbedo',
    '){',
      'albedo += triplanarAlbedo(layer, worldPos, yProjXZ, tpW, uvScale, dWdx, dWdy) * weight;',
      '// Layer average colour (top mip ≈ the whole texture box-filtered to one',
      '// texel; UV is irrelevant there). Used by the distance repeat fade.',
      'avgAlbedo += textureLod(u_albedoArray, vec3(0.5, 0.5, float(layer)), 16.0).rgb * weight;',
      'worldN += triplanarNormalWorld(layer, worldPos, yProjXZ, macroN, tpW, uvScale, dWdx, dWdy) * weight;',
      'orm    += triplanarORM(layer, worldPos, yProjXZ, tpW, uvScale, dWdx, dWdy) * weight;',
    '}',

    'void main() {',
      '// Splatmap weights at this fragment\'s TILE-local UV (node-local would be',
      '// wrong on sub-tile nodes, which render a sub-region of the tile\'s',
      '// textures). Splat tiles share the height tiles\' resolution and edge-',
      '// aligned bake, so the same texel-center remap applies. Weights morph',
      '// toward the PARENT tile\'s splat across the morph zone, exactly like',
      '// heights and the macro normal — without this the material boundaries',
      '// jumped to the new tile\'s resolution at every LOD swap (the last',
      '// non-morphing data source, and it popped right on the band distance).',
      'vec2 localUV = (v_worldXZ - u_tileOrigin) / u_tileSize;',
      'vec4 weights = texture(u_splatmap, tileUV(localUV, u_heightmapTexelSize));',
      'vec2 splatParentUV = (v_worldXZ - u_parentOrigin) / u_parentSize;',
      'vec4 parentWeights = texture(u_parentSplatmap, tileUV(splatParentUV, u_heightmapTexelSize));',
      'weights = mix(weights, parentWeights, v_morphT);',
      'float wsum = weights.r + weights.g + weights.b + weights.a;',
      'if (wsum > 0.001) weights /= wsum;',

      '// Macro normal from blended heightmaps, then triplanar weights derived',
      '// from it. Sharpened |macroN| keeps the projection blend tight enough',
      '// that nearly-horizontal cliff faces show the XY/YZ projection cleanly',
      '// instead of smearing across all three.',
      'vec3 macroN = macroNormalBlended(localUV);',
      'vec3 tpW = triplanarWeights(macroN);',

      '// World-XZ screen-space derivatives for the hex-tiled samplers, computed',
      '// here ONCE — dFdx/dFdy are undefined inside the non-uniform splat-channel',
      '// branches below. Each sampler scales these by its layer\'s uvScale to get',
      '// UV-space gradients for textureGrad.',
      'vec2 dWdx = dFdx(v_worldXZ);',
      'vec2 dWdy = dFdy(v_worldXZ);',

      '// Parallax-occlusion offset for the Y projection (ground-facing samples).',
      '// Ray-marches the splat-weighted material height field along the view ray',
      '// and returns the world-XZ offset where the ray hits the surface. Faded',
      '// out on cliffs (|macroN.y| low) and past u_pomFadeEnd. yProjXZ is what',
      '// every triplanar sampler uses for its Y-projection UV from here on.',
      'vec2 pomOffset = computeParallaxOffset(v_worldPos, macroN, weights, u_layerTiling, u_cameraPos, dWdx, dWdy);',
      'vec2 yProjXZ   = v_worldPos.xz + pomOffset;',

      '// Splat-weighted triplanar blend across the active channels. Detail normal',
      '// is accumulated in world space (triplanar already swizzled it), so no',
      '// separate TBN frame construction is needed. Albedo, normal, and ORM all',
      '// go through the same hex grid so they stay coherent per fragment.',
      'vec3 albedo = vec3(0.0);',
      'vec3 worldN = vec3(0.0);',
      'vec3 orm    = vec3(0.0);',
      'vec3 avgAlbedo = vec3(0.0);',
      'bool any = false;',
      'if (u_layerR >= 0 && weights.r > 0.001) {',
        'blendChannel(u_layerR, weights.r, u_layerTiling.r, dWdx, dWdy, macroN, tpW, v_worldPos, yProjXZ, albedo, worldN, orm, avgAlbedo);',
        'any = true;',
      '}',
      'if (u_layerG >= 0 && weights.g > 0.001) {',
        'blendChannel(u_layerG, weights.g, u_layerTiling.g, dWdx, dWdy, macroN, tpW, v_worldPos, yProjXZ, albedo, worldN, orm, avgAlbedo);',
        'any = true;',
      '}',
      'if (u_layerB >= 0 && weights.b > 0.001) {',
        'blendChannel(u_layerB, weights.b, u_layerTiling.b, dWdx, dWdy, macroN, tpW, v_worldPos, yProjXZ, albedo, worldN, orm, avgAlbedo);',
        'any = true;',
      '}',
      'if (u_layerA >= 0 && weights.a > 0.001) {',
        'blendChannel(u_layerA, weights.a, u_layerTiling.a, dWdx, dWdy, macroN, tpW, v_worldPos, yProjXZ, albedo, worldN, orm, avgAlbedo);',
        'any = true;',
      '}',
      'if (!any) {',
        '// No splat weights yet — fallback colour, no perturbation, dielectric.',
        'albedo = u_fallbackColor;',
        'worldN = macroN;',
        'orm    = vec3(1.0, 0.6, 0.0);',
        'avgAlbedo = u_fallbackColor;',
      '}',

      '// Distance-fade the detail-perturbed normal back toward pure macroN so',
      '// material detail dies out before mip aliasing kicks in and texture',
      '// repetition becomes visible.',
      'float distFromCam = distance(v_worldPos, u_cameraPos);',
      'float fadeT = smoothstep(u_detailFadeStart, u_detailFadeEnd, distFromCam);',
      'vec3 N = normalize(mix(normalize(worldN), macroN, fadeT));',

      '// Repeat suppression: fade the albedo toward the splat-weighted material',
      '// average at range. Shape (macro normal), splat transitions, fog, and sun',
      '// still vary out there — only the tiled micro-pattern goes away.',
      'float repeatFade = smoothstep(u_repeatFadeStart, u_repeatFadeEnd, distFromCam);',
      'albedo = mix(albedo, avgAlbedo, repeatFade);',

      '// PBR shading. AO modulates ambient; GGX BRDF for each scene light\'s',
      '// direct contribution. Roughness floor avoids the singularity at perfect',
      '// smoothness (which also gives chalky-shiny artifacts on materials whose',
      '// ORM is a placeholder).',
      'float ao        = orm.r;',
      'float roughness = max(orm.g, 0.05);',
      'float metalness = orm.b;',

      'vec3 V = normalize(u_cameraPos - v_worldPos);',

      '// Three.js puts light directions in VIEW space (transformDirection by',
      '// viewMatrix in WebGLLights.uploadLight). Our shading is in WORLD space',
      '// (v_worldPos, world-space N from triplanar), so we rotate each light\'s',
      '// direction back: world = (viewMatrix^T) * view. viewMatrix is pure',
      '// rotation+translation, so the transpose of its 3×3 rotation IS the',
      '// inverse for direction vectors. One mat3 build per fragment, reused',
      '// across every light loop.',
      'mat3 invViewRot = transpose(mat3(viewMatrix));',

      '// Ambient/hemisphere light colors are IRRADIANCE; the Lambertian surface',
      '// response is albedo/PI (BRDF_Lambert — what every stock Three.js material',
      '// applies in RE_IndirectDiffuse). Multiplying irradiance by bare albedo',
      '// overshoots by PI (~3.14x). a-starry-sky calibrates its HDR intensities',
      '// against stock materials, so without the 1/PI the terrain looks fine at',
      '// noon (sun-dominated; our direct GGX path already has the 1/PI) but blows',
      '// out to white at dusk/dawn when the bright-sky ambient fill takes over.',
      'vec3 lit = ambientLightColor * RECIPROCAL_PI * ao * albedo;',

      '// Three.js\'s unroll preprocessor:',
      '//   (a) requires the loop variable named literally `i`,',
      '//   (b) substitutes NUM_DIR_LIGHTS → a digit before unrolling, so the',
      '//       loop is always fully unrolled,',
      '//   (c) only rewrites `[i]` and `UNROLLED_LOOP_INDEX` per iteration; bare',
      '//       `i` outside an index is left as an undefined identifier, so we',
      '//       use `#if UNROLLED_LOOP_INDEX < N` for any per-iteration logic',
      '//       instead of `if (i < N)`,',
      '//   (d) emits the loop body N times in the SAME block scope (no inner',
      '//       braces wrapping each iteration), so locals declared inside the',
      '//       loop collide across iterations. The cure that Three.js\'s own',
      '//       lighting code uses: declare locals OUTSIDE the loop and reassign',
      '//       inside.',
      '#if NUM_DIR_LIGHTS > 0',
        'DirectionalLight dl;',
        'vec3 dirL;',
        'float dirShadow;',
        '#if defined(USE_SHADOWMAP) && NUM_DIR_LIGHT_SHADOWS > 0',
          'DirectionalLightShadow ds;',
        '#endif',
        '#pragma unroll_loop_start',
        'for (int i = 0; i < NUM_DIR_LIGHTS; i++) {',
          'dl = directionalLights[i];',
          '// Three.js\'s directionalLights[i].direction is ALREADY the direction',
          '// toward the light (computed as lightPos - targetPos, view-space), and',
          '// Three\'s own BRDF uses it directly as L in dot(N, L) with no negation.',
          '// We only rotate it view->world here. (The earlier negation flipped L',
          '// away from the sun, which zeroed direct sunlight on up-facing terrain',
          '// and left it lit by ambient/hemisphere fill only — dim and stepped.)',
          'dirL = invViewRot * dl.direction;',
          'dirShadow = 1.0;',
          '#if defined(USE_SHADOWMAP) && UNROLLED_LOOP_INDEX < NUM_DIR_LIGHT_SHADOWS',
            'ds = directionalLightShadows[i];',
            'dirShadow = getShadow(directionalShadowMap[i], ds.shadowMapSize, ds.shadowBias, ds.shadowRadius, vDirectionalShadowCoord[i]);',
          '#endif',
          'lit += ggxBRDF(N, V, dirL, albedo, roughness, metalness) * dl.color * dirShadow;',
        '}',
        '#pragma unroll_loop_end',
      '#endif',

      '// Hemisphere lights: sky/ground colour blend driven by surface-normal',
      '// alignment with the hemisphere axis. a-starry-sky adds three of these',
      '// (its SH ambient probe), so we have to honour them or the scene goes',
      '// black at night. Same declare-outside-reassign-inside pattern.',
      '#if NUM_HEMI_LIGHTS > 0',
        'HemisphereLight hl;',
        'vec3 hemiDir;',
        'float hemiBlend;',
        'vec3 hemiContrib;',
        '#pragma unroll_loop_start',
        'for (int i = 0; i < NUM_HEMI_LIGHTS; i++) {',
          'hl = hemisphereLights[i];',
          'hemiDir = invViewRot * hl.direction;',
          'hemiBlend = 0.5 * dot(N, hemiDir) + 0.5;',
          'hemiContrib = mix(hl.groundColor, hl.skyColor, hemiBlend);',
          'lit += hemiContrib * RECIPROCAL_PI * ao * albedo;',
        '}',
        '#pragma unroll_loop_end',
      '#endif',

      '// Tone-map the HDR lighting result. a-starry-sky drives the scene lights',
      '// with physically-scaled HDR intensities (the sun is hundreds of "intensity"',
      '// units), expecting the renderer\'s tone mapping to compress them into the',
      '// displayable [0,1] range — every stock material does this via the',
      '// toneMapping() function Three.js auto-injects into the fragment prefix.',
      '// Our ShaderMaterial has to opt in by calling it. Guarded by TONE_MAPPING',
      '// (defined only when renderer.toneMapping != NoToneMapping, which is also',
      '// the only time toneMapping()/toneMappingExposure are injected) so the',
      '// shader still links under NoToneMapping.',
      '//',
      '// Clamp negatives first: at twilight the sky lib\'s directional/ambient',
      '// light-colour fit can drive a channel slightly below zero; without this it',
      '// survives the frame-buffer clamp as a saturated magenta cast on the',
      '// terrain once the sun drops below the horizon.',
      'lit = max(lit, 0.0);',
      '#ifdef TONE_MAPPING',
        'lit = toneMapping(lit);',
      '#endif',

      'fragColor = vec4(lit, 1.0);',

      '// Encode linear → output colorspace (sRGB under A-Frame\'s default color',
      '// management), exactly where stock materials run colorspace_fragment:',
      '// after tone mapping, before fog. Three.js declares linearToOutputTexel',
      '// in the fragment prefix but never calls it for a ShaderMaterial. NOTE:',
      '// this pairs with MaterialLibrary tagging the albedo array SRGBColorSpace',
      '// (decode on sample) — the two errors used to partially cancel; fixing',
      '// either one alone shifts the terrain\'s brightness.',
      'fragColor = linearToOutputTexel(fragColor);',

      '// Inline Three.js fog. `vFogDepth` comes from fog_vertex (declared by',
      '// fog_pars_fragment as a varying). USE_FOG + FOG_EXP2 are defined by',
      '// Three.js based on scene.fog type. Stock materials run fog AFTER tone',
      '// mapping + colorspace encode, so we do too.',
      '//',
      '// ALAND_STARRY_FOG is defined by TerrainMaterial (onBeforeCompile) when',
      '// a-starry-sky\'s "advanced" atmospheric perspective has replaced the fog',
      '// shader chunks. In that mode the standard fog uniforms are a DATA SIDE-',
      '// CHANNEL, not a color: fogColor = (sunAltitude, sunAzimuth, moonAltitude)',
      '// in radians, fogNear = moonAzimuth, fogFar = -moonIntensity. Running the',
      '// standard mix() against those values painted the terrain with literal sun',
      '// angles — cyan by day, magenta at night — and because fogFar < fogNear',
      '// the smoothstep inverted, hitting fragments CLOSEST to the camera.',
      '// Our vertex shader\'s <fog_vertex> include (their override) already decoded',
      '// the side-channel into vSunDirection/vSunE/vMoonDirection/vMoonE/',
      '// vMoonLightColor/vFogWorldPosition; this block inlines their fog_fragment',
      '// chunk (which we can\'t #include — it writes gl_FragColor, illegal in',
      '// GLSL3): single-scatter in-scatter along the view ray plus extinction of',
      '// the (tone-mapped, sRGB-encoded) surface color, re-graded through their',
      '// filmic curve. A non-negative fogFar means the app swapped in a plain',
      '// THREE.Fog, which their chunk (and ours) sends down the standard path.',
      '#ifdef USE_FOG',
        '#ifdef FOG_EXP2',
          'float fogFactor = 1.0 - exp(-fogDensity * fogDensity * vFogDepth * vFogDepth);',
          'fragColor.rgb = mix(fragColor.rgb, fogColor, clamp(fogFactor, 0.0, 1.0));',
        '#elif defined(ALAND_STARRY_FOG)',
          'if (fogFar <= 0.0) {',
            'vec3 fogInscatter = max(atmosphericFogMethod(), 0.0);',
            'vec3 groundColor = fogsRGBToLinear(fragColor).rgb;',
            'float distToGround = length(vFogWorldPosition - cameraPosition) * groundFexDistanceMultiplier;',
            'vec3 fexGround = clamp(exp(-betaExt * distToGround), 0.0, 1.0);',
            'fragColor.rgb = fogLinearTosRGB(vec4(MyAESFilmicToneMapping(fogInscatter + groundColor * fexGround), 1.0)).rgb;',
          '} else {',
            'float fogFactor = smoothstep(fogNear, fogFar, vFogDepth);',
            'fragColor.rgb = mix(fragColor.rgb, fogColor, clamp(fogFactor, 0.0, 1.0));',
          '}',
        '#else',
          'float fogFactor = smoothstep(fogNear, fogFar, vFogDepth);',
          'fragColor.rgb = mix(fragColor.rgb, fogColor, clamp(fogFactor, 0.0, 1.0));',
        '#endif',
      '#endif',

      '// ----- diagnostic overrides ------------------------------------------',
      '// Overwrites the shaded result (and skips fog/tonemapping) so each piece',
      '// can be inspected in isolation. Cycled from the aland-debug-render HUD.',
      'if (u_debugView != 0) {',
        'vec3 dbg = vec3(0.0);',
        'if (u_debugView == 1) {',
          'dbg = albedo;                                   // raw albedo, unlit',
        '} else if (u_debugView == 2) {',
          'dbg = macroN * 0.5 + 0.5;                        // terrain (heightmap) normal',
        '} else if (u_debugView == 3) {',
          'dbg = N * 0.5 + 0.5;                             // final normal (macro + material detail)',
        '} else if (u_debugView == 4) {',
          'dbg = orm;                                       // R=AO G=roughness B=metalness',
        '} else if (u_debugView == 5) {',
          '// Splat-weighted material height sampled at the POM-offset XZ. Shows the',
          '// parallax offset + the triplanar Y-projection feeding it.',
          'float h = sampleBlendedMaterialHeight(yProjXZ, weights, u_layerTiling, dWdx, dWdy);',
          'dbg = vec3(h);',
        '} else if (u_debugView == 6) {',
          '// Neutral-lit: shade the real surface normal with a fixed white sun so',
          '// the normals are judgeable independent of a-starry-sky\'s HDR lights.',
          'vec3 Ld = normalize(vec3(0.4, 0.8, 0.45));',
          'float nl = max(dot(N, Ld), 0.0);',
          'dbg = albedo * (nl * 0.9 + 0.1);',
        '} else if (u_debugView == 7) {',
          'dbg = tpW;                                       // triplanar projection weights',
        '} else if (u_debugView == 8) {',
          'dbg = vec3(length(pomOffset) * 40.0);            // POM offset magnitude (scaled to be visible)',
        '}',
        'fragColor = vec4(dbg, 1.0);',
      '}',
    '}',
].join('\n');

//TerrainMaterial wraps a THREE.ShaderMaterial built from the GLSL3 shaders
//in shading/shaders.js. Each CDLODPatch instance gets its own material so it
//can hold per-patch heightmap/splatmap textures and per-LOD morph distances.
//
//Per-director state (material DataArrayTextures, splatmap channel → layer
//mapping, camera position) is uniform-updated by the director rather than
//set at construct time, since materials load asynchronously.

ALand.runtime = ALand.runtime || {};

ALand.runtime.TerrainMaterial = function(opts){
  opts = opts || {};

  //Merge Three.js's standard fog AND lights uniforms with our terrain-
  //specific ones. The lights merge (combined with `lights: true` on the
  //ShaderMaterial below) is what makes scene.add(directionalLight) flow
  //through to directionalLights[] / ambientLightColor / hemisphereLights[]
  //in the fragment shader, plus the shadow map + shadow matrix uniforms.
  //Terrain is library-agnostic: whether the sun comes from a-starry-sky,
  //aframe-sun-sky, a manual <a-light>, or torch point lights, the shader
  //sees them all here without per-source bridge code.
  this.uniforms = THREE.UniformsUtils.merge([
    THREE.UniformsLib.fog,
    THREE.UniformsLib.lights,
    {
      //Node (geometry) rect — the world-space square this patch tessellates.
      u_patchOrigin:        {value: new THREE.Vector2(0, 0)},
      u_patchSize:          {value: 256},

      //Tile (texture) rect — the world-space square the bound heightmap +
      //splatmap tiles cover. Same as the node rect for lod >= 0 nodes;
      //LARGER than the node rect for sub-tile nodes (negative lods), which
      //render a sub-region of their LOD-0 tile.
      u_tileOrigin:         {value: new THREE.Vector2(0, 0)},
      u_tileSize:           {value: 256},

      u_heightmap:          {value: null},
      u_heightmapTexelSize: {value: 1 / 256},
      u_verticalOffset:     {value: 0},
      u_verticalScale:      {value: 64},
      u_skirtDepth:         {value: 20.0},

      //CDLOD morph (defaults: morph never triggers — very large distances).
      u_morphStart:         {value: 1e9},
      u_morphEnd:           {value: 1e9 + 1.0},
      u_patchResolution:    {value: ALand.runtime.PATCH_RESOLUTION},
      u_cameraPos:          {value: new THREE.Vector3()},

      //Parent-LOD heightmap, used during the morph zone so height + lighting
      //transition smoothly to what the parent patch will render. Director binds
      //self as the parent fallback when no parent tile is cached, which makes
      //the mix(thisHeight, parentHeight, morphT) collapse to a no-op.
      u_parentHeightmap:    {value: null},
      u_parentOrigin:       {value: new THREE.Vector2(0, 0)},
      u_parentSize:         {value: 256},

      //Splatmap + per-material DataArrayTextures (set by director once loaded).
      //Parent splat rides along so material weights morph with heights and
      //normals across the morph zone (shares u_parentOrigin/u_parentSize).
      u_splatmap:           {value: null},
      u_parentSplatmap:     {value: null},
      u_albedoArray:        {value: null},
      u_normalArray:        {value: null},
      u_ormArray:           {value: null},
      u_heightArray:        {value: null},

      //Splatmap channel → array layer index. -1 = unused channel.
      u_layerR: {value: -1},
      u_layerG: {value: -1},
      u_layerB: {value: -1},
      u_layerA: {value: -1},

      //Per-channel material UV scale, one slot per splatmap channel R/G/B/A.
      //Each entry = 1.0 / tiling (i.e. world units per texture repeat). Director
      //fills this in from MaterialLibrary.tiling once materials load; default
      //(1/16) is the previous global value so unbound channels still look sane.
      u_layerTiling:        {value: new THREE.Vector4(1/16, 1/16, 1/16, 1/16)},

      //Per-material vertex displacement scale (world units at h=1.0).
      //Director enables it only on nodes whose vertex spacing resolves
      //material-scale features. The parent node's scale rides along so the
      //morph zone blends displacement toward the parent's amplitude instead
      //of always fading to zero. Defaults 0 = no displacement.
      u_displacementScale:        {value: 0.0},
      u_parentDisplacementScale:  {value: 0.0},

      //Distance over which material normal detail fades to flat. Tuned for the
      //test world; raise both with bigger material textures or larger worlds.
      u_detailFadeStart:    {value: 80.0},
      u_detailFadeEnd:      {value: 300.0},

      //Distance over which the albedo's tiled pattern fades toward each
      //material's average colour (top-mip sample). Tiling repeats survive the
      //two-scale blend at range because both scales are still periodic;
      //removing the variation entirely is what real ground does visually.
      u_repeatFadeStart:    {value: 150.0},
      u_repeatFadeEnd:      {value: 700.0},

      //Parallax-occlusion mapping. u_pomDepth is the world-space depth of the
      //fake heightfield — how far below the surface the deepest "valley" of
      //the material height map appears to sit. ~5cm gives visible sticks/pebbles
      //without obvious 3D-letterboxing at grazing angles. Faded out by
      //distance because POM costs ~6 height taps/fragment and isn't visible
      //past mid-range anyway.
      u_pomDepth:           {value: 0.05},
      u_pomFadeStart:       {value: 30.0},
      u_pomFadeEnd:         {value: 100.0},

      //Used when no splatmap or no materials are bound yet (initial frames).
      u_fallbackColor:      {value: new THREE.Color(0.45, 0.55, 0.4)},

      //Diagnostic view selector (aland-debug-render HUD). 0 = normal shading;
      //non-zero isolates a single channel (albedo / normals / ORM / material
      //height / triplanar weights / POM offset / neutral-lit) for debugging.
      u_debugView:          {value: 0}
    }
  ]);

  var vertexSrc = ALand.runtime.shaders.terrainVert;
  var fragmentSrc = ALand.runtime.shaders.terrainFrag;

  if(opts.materialExtensions){
    vertexSrc = opts.materialExtensions.applyTo(vertexSrc);
    fragmentSrc = opts.materialExtensions.applyTo(fragmentSrc);
  }

  this.material = new THREE.ShaderMaterial({
    uniforms: this.uniforms,
    vertexShader: vertexSrc,
    fragmentShader: fragmentSrc,
    side: THREE.FrontSide,
    glslVersion: THREE.GLSL3,  //needed for sampler2DArray + in/out keywords
    fog: true,                 //let Three.js auto-bind scene.fog → our uniforms
    lights: true               //and scene lights → directionalLights[] etc.
  });

  //Switch the fragment shader's fog block to a-starry-sky's atmospheric
  //in-scatter math when that lib's chunk override is installed (see
  //starryFogActive below). Done at compile time rather than construct time:
  //the override lands asynchronously (after sky assets load), but it lands in
  //the same synchronous step that sets scene.fog — and a scene.fog change
  //makes Three.js recompile every fog:true material, re-running this hook
  //with the chunk state it will actually #include. The cache-key override
  //keeps the two variants from colliding in the program cache.
  this.material.onBeforeCompile = function(shader){
    if(ALand.runtime.TerrainMaterial.starryFogActive()){
      shader.fragmentShader = '#define ALAND_STARRY_FOG\n' + shader.fragmentShader;
    }
  };
  this.material.customProgramCacheKey = function(){
    return ALand.runtime.TerrainMaterial.starryFogActive() ? 'aland-starry-fog' : 'aland-std-fog';
  };
};

//True when a-starry-sky's "advanced" atmospheric perspective has replaced the
//Three.js fog shader chunks (its FogRenderer mutates THREE.ShaderChunk and
//repurposes the fog uniforms as a data side-channel: fogColor = sun/moon
//ANGLES in radians, fogNear = moon azimuth, fogFar = -moon intensity — not a
//color and not distances). The terrain shader must NOT run standard fog math
//against those values: doing so painted the terrain with literal sun angles
//(cyan by day, magenta at night), strongest NEAR the camera because
//fogFar < fogNear inverts the smoothstep ramp.
ALand.runtime.TerrainMaterial.starryFogActive = function(){
  return typeof THREE.ShaderChunk.fog_pars_fragment === 'string' &&
         THREE.ShaderChunk.fog_pars_fragment.indexOf('atmosphericFogMethod') !== -1;
};

//Loads all materials referenced in map.json and packs them into three
//THREE.DataArrayTextures (one per map type: albedo, normal, ORM). The
//splatmap shader samples these by layer-index — splatmap channel R/G/B/A
//maps to material name (via map.json layers[].channelMap) which maps to
//array layer index (via this library's indexByName).
//
//v0.1 constraint: all materials must share the same resolution. Phase D.2
//or later can lift this via either resize-on-load or per-material textures.

ALand.runtime = ALand.runtime || {};

ALand.runtime.MaterialLibrary = function(materials, baseUrl){
  this.materials = materials || [];
  this.baseUrl = baseUrl;
  this.indexByName = {};
  for(var i = 0; i < this.materials.length; i++){
    this.indexByName[this.materials[i].name] = i;
  }

  this.ready = false;
  this.albedoArray = null;
  this.normalArray = null;
  this.ormArray = null;
  //Optional 4th map. Materials with no "height" entry get a flat 128 layer
  //in this array, which the POM path interprets as "no displacement". Means
  //a half-set material library doesn't break the shader; height is purely
  //additive on top of albedo/normal/ORM.
  this.heightArray = null;

  //Per-material parameters as Float32Arrays — passed as uniform arrays to the shader.
  this.tiling      = new Float32Array(this.materials.length);
  this.heightBlend = new Float32Array(this.materials.length);
  for(var j = 0; j < this.materials.length; j++){
    this.tiling[j]      = (this.materials[j].tiling      !== undefined) ? this.materials[j].tiling      : 4.0;
    this.heightBlend[j] = (this.materials[j].heightBlend !== undefined) ? this.materials[j].heightBlend : 0.3;
  }
};

ALand.runtime.MaterialLibrary.prototype.getIndex = function(name){
  return this.indexByName[name];
};

ALand.runtime.MaterialLibrary.prototype._loadImage = function(url){
  return new Promise(function(resolve, reject){
    var img = new Image();
    img.crossOrigin = 'anonymous';
    img.onerror = function(){ reject(new Error('a-land: failed to load ' + url)); };
    img.onload = function(){ resolve(img); };
    img.src = url;
  });
};

ALand.runtime.MaterialLibrary.prototype.load = function(){
  var self = this;
  var n = this.materials.length;
  if(n === 0){
    this.ready = true;
    return Promise.resolve();
  }

  //Load all PBR maps in parallel. Height is optional per material; an
  //unset/missing entry resolves to null and gets a flat 128 fill below.
  var sets = this.materials.map(function(m){
    var loaders = [
      self._loadImage(self.baseUrl + m.albedo),
      self._loadImage(self.baseUrl + m.normal),
      self._loadImage(self.baseUrl + m.orm)
    ];
    if(m.height){
      loaders.push(self._loadImage(self.baseUrl + m.height)['catch'](function(err){
        console.warn('[a-land] MaterialLibrary: height load failed for ' + m.name + ', using flat (' + err.message + ')');
        return null;
      }));
    } else {
      loaders.push(Promise.resolve(null));
    }
    return Promise.all(loaders).then(function(imgs){
      return {albedo: imgs[0], normal: imgs[1], orm: imgs[2], height: imgs[3]};
    });
  });

  return Promise.all(sets).then(function(imageSets){
    var w = imageSets[0].albedo.width;
    var h = imageSets[0].albedo.height;

    //v0.1: enforce uniform resolution.
    for(var i = 0; i < imageSets.length; i++){
      var s = imageSets[i];
      if(s.albedo.width !== w || s.albedo.height !== h ||
         s.normal.width !== w || s.normal.height !== h ||
         s.orm.width    !== w || s.orm.height    !== h ||
         (s.height && (s.height.width !== w || s.height.height !== h))){
        throw new Error('a-land MaterialLibrary: all material textures must share resolution; ' +
          self.materials[i].name + ' differs from material 0 (' + w + 'x' + h + ')');
      }
    }

    var bytesPerLayer = w * h * 4;
    var albedoData = new Uint8Array(bytesPerLayer * n);
    var normalData = new Uint8Array(bytesPerLayer * n);
    var ormData    = new Uint8Array(bytesPerLayer * n);
    var heightData = new Uint8Array(bytesPerLayer * n);

    var canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    var ctx = canvas.getContext('2d');

    var extract = function(img){
      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0);
      return ctx.getImageData(0, 0, w, h).data;
    };

    //Mid-grey fill for materials without a height map. 128 = "neutral surface"
    //in the POM convention (1.0 = at the surface, 0.0 = deepest valley); 0.5
    //means the parallax offset always lands at a constant depth → no visible
    //sticks/rocks, just a uniform shift you won't notice.
    var flatHeight = new Uint8Array(bytesPerLayer);
    for(var f = 0; f < bytesPerLayer; f += 4){
      flatHeight[f] = 128; flatHeight[f+1] = 128; flatHeight[f+2] = 128; flatHeight[f+3] = 255;
    }

    var heightsUsed = 0;
    for(var k = 0; k < imageSets.length; k++){
      albedoData.set(extract(imageSets[k].albedo), k * bytesPerLayer);
      normalData.set(extract(imageSets[k].normal), k * bytesPerLayer);
      ormData.set(   extract(imageSets[k].orm),    k * bytesPerLayer);
      if(imageSets[k].height){
        heightData.set(extract(imageSets[k].height), k * bytesPerLayer);
        heightsUsed++;
      } else {
        heightData.set(flatHeight, k * bytesPerLayer);
      }
    }

    self.albedoArray = ALand.runtime.MaterialLibrary._makeArrayTex(albedoData, w, h, n);
    //Albedo PNGs are sRGB-encoded; tag the array so the GPU decodes to linear
    //on sample (SRGB8_ALPHA8). Without this the shader lights inflated sRGB
    //values as if they were linear — too bright, and it was silently masking
    //the missing linear→sRGB encode on the shader's output. Normal/ORM/height
    //are non-color data and stay NoColorSpace.
    self.albedoArray.colorSpace = THREE.SRGBColorSpace;
    self.normalArray = ALand.runtime.MaterialLibrary._makeArrayTex(normalData, w, h, n);
    self.ormArray    = ALand.runtime.MaterialLibrary._makeArrayTex(ormData,    w, h, n);
    self.heightArray = ALand.runtime.MaterialLibrary._makeArrayTex(heightData, w, h, n);

    self.ready = true;
    console.info('[a-land] MaterialLibrary loaded ' + n + ' materials (' + w + 'x' + h + ' each)' +
                 ', heights: ' + heightsUsed + '/' + n);
  });
};

ALand.runtime.MaterialLibrary._makeArrayTex = function(data, w, h, depth){
  var tex = new THREE.DataArrayTexture(data, w, h, depth);
  tex.format = THREE.RGBAFormat;
  tex.type = THREE.UnsignedByteType;
  //Trilinear sampling between mip levels. Mipmaps cut shimmer at distance
  //and let the GPU pick a sane LOD per fragment based on UV derivatives.
  //Anisotropy keeps grazing-angle texels (cliff faces, distant ground)
  //from blurring more than they need to.
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = 8;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
};

//A single CDLOD terrain patch. Reusable mesh — a (PATCH_RESOLUTION+1)² grid
//of vertices in XZ over [0, 1] plus a perimeter ring of skirt vertices.
//Geometry is module-cached so all patch instances share one BufferGeometry;
//per-patch state lives in the ShaderMaterial uniforms only.

ALand.runtime = ALand.runtime || {};

//Vertex grid resolution per patch. Small on purpose: classic CDLOD spends
//its triangle budget by SHRINKING THE NODE near the camera (the quadtree
//recurses below tile level), not by inflating one patch's grid. The old
//value (256, matching the heightmap tile) made every patch cost ~131k tris
//regardless of LOD — a horizon patch burned as much geometry as the ground
//underfoot, while near-field vertex spacing could never drop below one
//heightmap texel. 64² ≈ 8k tris per patch.
ALand.runtime.PATCH_RESOLUTION = 64;

ALand.runtime._patchGeometryCache = null;

ALand.runtime.getPatchGeometry = function(){
  if(ALand.runtime._patchGeometryCache) return ALand.runtime._patchGeometryCache;

  var res = ALand.runtime.PATCH_RESOLUTION;
  var perSide = res + 1;
  var nMain = perSide * perSide;
  var nSkirt = 4 * perSide;
  var nVerts = nMain + nSkirt;

  var positions = new Float32Array(nVerts * 3);
  var skirtAttr = new Float32Array(nVerts);

  var idx = 0;
  for(var y = 0; y <= res; y++){
    for(var x = 0; x <= res; x++){
      positions[idx * 3 + 0] = x / res;
      positions[idx * 3 + 1] = 0;
      positions[idx * 3 + 2] = y / res;
      skirtAttr[idx] = 0;
      idx++;
    }
  }

  var skirtTopStart = idx;
  for(var x1 = 0; x1 <= res; x1++){
    positions[idx * 3 + 0] = x1 / res;
    positions[idx * 3 + 1] = 0;
    positions[idx * 3 + 2] = 0;
    skirtAttr[idx] = 1;
    idx++;
  }
  var skirtBotStart = idx;
  for(var x2 = 0; x2 <= res; x2++){
    positions[idx * 3 + 0] = x2 / res;
    positions[idx * 3 + 1] = 0;
    positions[idx * 3 + 2] = 1;
    skirtAttr[idx] = 1;
    idx++;
  }
  var skirtLeftStart = idx;
  for(var z1 = 0; z1 <= res; z1++){
    positions[idx * 3 + 0] = 0;
    positions[idx * 3 + 1] = 0;
    positions[idx * 3 + 2] = z1 / res;
    skirtAttr[idx] = 1;
    idx++;
  }
  var skirtRightStart = idx;
  for(var z2 = 0; z2 <= res; z2++){
    positions[idx * 3 + 0] = 1;
    positions[idx * 3 + 1] = 0;
    positions[idx * 3 + 2] = z2 / res;
    skirtAttr[idx] = 1;
    idx++;
  }

  var indices = [];

  for(var y2 = 0; y2 < res; y2++){
    for(var x3 = 0; x3 < res; x3++){
      var a = y2 * perSide + x3;
      var b = a + 1;
      var c = a + perSide;
      var d = c + 1;
      indices.push(a, c, b, b, c, d);
    }
  }

  for(var sx1 = 0; sx1 < res; sx1++){
    var m1 = sx1;
    var m2 = sx1 + 1;
    var s1 = skirtTopStart + sx1;
    var s2 = skirtTopStart + sx1 + 1;
    indices.push(m1, m2, s1, m2, s2, s1);
  }
  for(var sx2 = 0; sx2 < res; sx2++){
    var m1b = res * perSide + sx2;
    var m2b = m1b + 1;
    var s1b = skirtBotStart + sx2;
    var s2b = skirtBotStart + sx2 + 1;
    indices.push(m2b, m1b, s1b, m2b, s1b, s2b);
  }
  for(var sz1 = 0; sz1 < res; sz1++){
    var m1l = sz1 * perSide;
    var m2l = m1l + perSide;
    var s1l = skirtLeftStart + sz1;
    var s2l = skirtLeftStart + sz1 + 1;
    indices.push(m2l, m1l, s1l, m2l, s1l, s2l);
  }
  for(var sz2 = 0; sz2 < res; sz2++){
    var m1r = sz2 * perSide + res;
    var m2r = m1r + perSide;
    var s1r = skirtRightStart + sz2;
    var s2r = skirtRightStart + sz2 + 1;
    indices.push(m1r, m2r, s1r, m2r, s2r, s1r);
  }

  var geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geom.setAttribute('skirt', new THREE.BufferAttribute(skirtAttr, 1));
  geom.setIndex(indices);

  ALand.runtime._patchGeometryCache = geom;
  return geom;
};

ALand.runtime.CDLODPatch = function(materialFactory){
  this.geometry = ALand.runtime.getPatchGeometry();
  this.material = materialFactory();
  this.mesh = new THREE.Mesh(this.geometry, this.material);
  this.mesh.frustumCulled = false;
  //Receive shadows from scene lights (sun, etc.). Cast is left off — a depth
  //pass over thousands of terrain patches is expensive and contact shadows
  //within the surface are handled by AO + normal-map self-shadowing instead.
  this.mesh.receiveShadow = true;
  this.lod = -1;
  this.tileX = 0;
  this.tileY = 0;
};

//Per-node uniform update. Called when the director assigns this patch to a
//quadtree NODE (lod may be negative = sub-tile node) and the node's backing
//heightmap (+ splatmap) TILE is loaded. The geometry rect (node) and the
//texture rect (tile) are now independent: a sub-tile node renders a quarter/
//eighth/... of its tile's world area, so the shader needs both. All rects
//are computed by the director; the patch just forwards them to uniforms.
//morphStart/morphEnd are world distances chosen by the director per-LOD.
ALand.runtime.CDLODPatch.prototype.setTile = function(opts){
  this.lod = opts.lod;
  this.tileX = opts.x;
  this.tileY = opts.y;
  var u = this.material.uniforms;
  u.u_patchOrigin.value.set(opts.nodeOrigin[0], opts.nodeOrigin[1]);
  u.u_patchSize.value = opts.nodeSize;
  u.u_tileOrigin.value.set(opts.tileOrigin[0], opts.tileOrigin[1]);
  u.u_tileSize.value = opts.tileWorldSize;
  u.u_heightmap.value = opts.heightmap;
  u.u_heightmapTexelSize.value = opts.texelSize;
  u.u_verticalOffset.value = opts.verticalOffset;
  u.u_verticalScale.value = opts.verticalScale;
  u.u_splatmap.value = opts.splatmap || null;
  u.u_morphStart.value = (opts.morphStart !== undefined) ? opts.morphStart : 1e9;
  u.u_morphEnd.value   = (opts.morphEnd   !== undefined) ? opts.morphEnd   : 1e9 + 1.0;

  //Parent-LOD heightmap binding for the morph zone. The director passes the
  //parent NODE's backing tile + rect (for sub-tile nodes that's the same
  //tile as ours, which correctly makes the height blend a no-op while the
  //vertex grid still collapses to the parent layout). Missing parent (max
  //LOD, not yet streamed) → fall back to self so the mix is a no-op.
  if(opts.parentHeightmap){
    u.u_parentHeightmap.value = opts.parentHeightmap;
    u.u_parentOrigin.value.set(opts.parentOrigin[0], opts.parentOrigin[1]);
    u.u_parentSize.value = opts.parentWorldSize;
  } else {
    u.u_parentHeightmap.value = opts.heightmap;
    u.u_parentOrigin.value.set(opts.tileOrigin[0], opts.tileOrigin[1]);
    u.u_parentSize.value = opts.tileWorldSize;
  }

  //Parent splat for the morph-zone material blend — heights and normals
  //already morph toward the parent, but without this the SPLAT WEIGHTS
  //jumped to the finer tile's resolution at the swap, visibly sharpening
  //every material boundary at a fixed distance. Same self-fallback rule.
  u.u_parentSplatmap.value = opts.parentSplatmap || opts.splatmap || null;

  //Material vertex displacement, enabled by the director only on nodes whose
  //vertex spacing is fine enough to resolve it. The PARENT's scale rides
  //along so the morph zone can blend displacement toward what the parent
  //node will render (fading to zero only when the parent really has none).
  u.u_displacementScale.value = opts.displacementScale || 0.0;
  u.u_parentDisplacementScale.value = opts.parentDisplacementScale || 0.0;
};

//Per-director material assignment. Called once when the MaterialLibrary
//finishes loading; thereafter on each LOD reassignment in case a new patch
//is acquired from the pool.
ALand.runtime.CDLODPatch.prototype.setMaterials = function(library, channelLayers, channelTiling){
  if(!library || !library.ready) return;
  var u = this.material.uniforms;
  u.u_albedoArray.value = library.albedoArray;
  u.u_normalArray.value = library.normalArray;
  u.u_ormArray.value    = library.ormArray;
  u.u_heightArray.value = library.heightArray;
  u.u_layerR.value = (channelLayers && channelLayers.r !== undefined) ? channelLayers.r : -1;
  u.u_layerG.value = (channelLayers && channelLayers.g !== undefined) ? channelLayers.g : -1;
  u.u_layerB.value = (channelLayers && channelLayers.b !== undefined) ? channelLayers.b : -1;
  u.u_layerA.value = (channelLayers && channelLayers.a !== undefined) ? channelLayers.a : -1;
  if(channelTiling){
    u.u_layerTiling.value.set(
      channelTiling.r, channelTiling.g, channelTiling.b, channelTiling.a
    );
  }
};

ALand.runtime.CDLODPatch.prototype.setCameraPos = function(camPos){
  this.material.uniforms.u_cameraPos.value.copy(camPos);
};

ALand.runtime.CDLODPatch.prototype.setVisible = function(visible){
  this.mesh.visible = visible;
};

ALand.runtime.CDLODPatch.prototype.dispose = function(){
  this.material.dispose();
};

//Decode a heightmap PNG URL into a single-channel float array + THREE.DataTexture.
//
//Encoding (Phase D+): heights are RGB-packed 24-bit. The bake writes a normalised
//height h in [0,1] as a 24-bit integer V = round(h * 16777215) split big-endian
//across R(hi) G(mid) B(lo); alpha is unused (the canvas premultiply/unpremultiply
//round-trip corrupts non-colour data stored in alpha, so we never pack into it).
//
//We decode that back to a real float on the CPU and upload an R32F (FloatType)
//texture, rather than uploading the packed bytes and decoding in the shader. The
//reason is filtering: a packed-byte texture can only be NearestFiltered — hardware
//linear interpolation blends R/G/B independently and produces garbage at texel
//boundaries. A float texture linear-filters correctly, which the per-vertex height
//sampling and per-fragment macro-normal gradient both depend on. Net: zero shader
//changes (it still reads `.r`), full precision, correct filtering.
//
//Back-compat: a legacy 8-bit grayscale tile has R=G=B=h8, which decodes to
//h8*(65536+256+1)/16777215 = h8/255 exactly — i.e. identical to the old
//normalised-byte value. So existing tiles render unchanged until they are
//re-baked with real 24-bit packing.
//
//NOTE (Phase E editor): `data` is now Float32 in [0,1] (was Uint8 0..255). The
//editor height-brush, raycast height lookup, and exportHeightTilePng all assume
//the old 0..255 single-channel representation and must be updated to read/write
//floats + re-encode the 24-bit RGB pack on export when that work resumes.

ALand.runtime = ALand.runtime || {};
ALand.runtime.streaming = ALand.runtime.streaming || {};

//R32F linear filtering needs OES_texture_float_linear in WebGL2. Enabled once
//from land-terrain.js against the live renderer; without it a float texture
//sampled with LinearFilter reads back as (0,0,0,1) and the terrain goes flat.
ALand.runtime.streaming.HEIGHT_INV_24BIT = 1 / 16777215;

ALand.runtime.streaming.decodeHeightmapPng = function(url){
  return new Promise(function(resolve, reject){
    var img = new Image();
    img.crossOrigin = 'anonymous';
    img.onerror = function(){ reject(new Error('a-land: failed to load ' + url)); };
    img.onload = function(){
      var canvas = document.createElement('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      var ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      var imageData = ctx.getImageData(0, 0, img.width, img.height);
      var px = imageData.data;
      var n = img.width * img.height;
      var inv = ALand.runtime.streaming.HEIGHT_INV_24BIT;
      var heights = new Float32Array(n);
      for(var i = 0; i < n; i++){
        var o = i * 4;
        //Big-endian 24-bit: R is the high byte, B the low byte.
        heights[i] = (px[o] * 65536 + px[o + 1] * 256 + px[o + 2]) * inv;
      }
      var tex = new THREE.DataTexture(
        heights, img.width, img.height,
        THREE.RedFormat, THREE.FloatType
      );
      tex.minFilter = THREE.LinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.wrapS = THREE.ClampToEdgeWrapping;
      tex.wrapT = THREE.ClampToEdgeWrapping;
      tex.needsUpdate = true;
      resolve({texture: tex, width: img.width, height: img.height, data: heights});
    };
    img.src = url;
  });
};

//Decode an RGBA splatmap PNG into a THREE.Texture. Unlike the heightmap
//decoder (which collapses to a single channel), this preserves all 4 channels
//— each is a per-layer weight 0..255 (renormalised in shader to sum to 1).
//
//IMPORTANT: must NOT round-trip through a <canvas>. The canvas spec stores
//pixels in premultiplied-alpha form, so any source pixel with alpha=0 loses
//its RGB irrecoverably on the (drawImage → getImageData) round-trip. Our
//splatmaps routinely have alpha=0 (the alpha channel is layer-A weight, often
//zero across most of the map). We use createImageBitmap with
//premultiplyAlpha: 'none' to keep the raw bytes intact, and upload the
//ImageBitmap directly to WebGL with the unpack-premultiply flag off
//(texture.premultiplyAlpha defaults to false in three.js).
ALand.runtime = ALand.runtime || {};
ALand.runtime.streaming = ALand.runtime.streaming || {};

ALand.runtime.streaming.decodeSplatmapPng = function(url){
  return fetch(url).then(function(r){
    if(!r.ok) throw new Error('a-land: failed to load ' + url + ' (HTTP ' + r.status + ')');
    return r.blob();
  }).then(function(blob){
    return createImageBitmap(blob, {
      premultiplyAlpha: 'none',
      colorSpaceConversion: 'none'
    });
  }).then(function(bitmap){
    var tex = new THREE.Texture(bitmap);
    tex.format = THREE.RGBAFormat;
    tex.type = THREE.UnsignedByteType;
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.premultiplyAlpha = false;
    tex.colorSpace = THREE.NoColorSpace;
    tex.generateMipmaps = false;
    tex.needsUpdate = true;
    return {texture: tex, width: bitmap.width, height: bitmap.height, data: null};
  });
};

//LRU cache keyed by ALand.core.tileMath.tileId(lod, x, y). Stores decoded
//heightmap tile data + the THREE.DataTexture uploaded to the GPU. Evicts the
//least-recently-used entry when over capacity, disposing its texture.

ALand.runtime = ALand.runtime || {};
ALand.runtime.streaming = ALand.runtime.streaming || {};

ALand.runtime.streaming.TileCache = function(maxEntries){
  this.maxEntries = maxEntries || 64;
  this.map = new Map();
  this._tick = 0;
};

ALand.runtime.streaming.TileCache.prototype.get = function(tileId){
  var entry = this.map.get(tileId);
  if(entry){
    entry.lastUsed = ++this._tick;
    return entry.tile;
  }
  return null;
};

ALand.runtime.streaming.TileCache.prototype.has = function(tileId){
  return this.map.has(tileId);
};

ALand.runtime.streaming.TileCache.prototype.set = function(tileId, tile){
  this.map.set(tileId, {tile: tile, lastUsed: ++this._tick});
  this._evictIfNeeded();
};

ALand.runtime.streaming.TileCache.prototype._evictIfNeeded = function(){
  if(this.map.size <= this.maxEntries) return;
  var oldestKey = null;
  var oldestTick = Infinity;
  this.map.forEach(function(entry, key){
    if(entry.lastUsed < oldestTick){
      oldestTick = entry.lastUsed;
      oldestKey = key;
    }
  });
  if(oldestKey !== null){
    var entry = this.map.get(oldestKey);
    if(entry.tile && entry.tile.texture && entry.tile.texture.dispose){
      entry.tile.texture.dispose();
    }
    this.map.delete(oldestKey);
  }
};

ALand.runtime.streaming.TileCache.prototype.clear = function(){
  this.map.forEach(function(entry){
    if(entry.tile && entry.tile.texture && entry.tile.texture.dispose){
      entry.tile.texture.dispose();
    }
  });
  this.map.clear();
};

ALand.runtime.streaming.TileCache.prototype.size = function(){
  return this.map.size;
};

//Bandwidth-budgeted tile downloader with a priority queue. Tiles enqueued by
//the director each tick get fetched in priority order (closer + higher LOD
//gap = higher priority). On completion, decoded tiles land in the TileCache.
//
//Phase C MVP: fetches happen on the main thread via the decoder. Phase D may
//move decoding into a Web Worker with transferable typed arrays for the
//heightmap data (pattern borrowed from A-Terra-Incognito but with one
//worker, not two).

ALand.runtime = ALand.runtime || {};
ALand.runtime.streaming = ALand.runtime.streaming || {};

ALand.runtime.streaming.TileStreamer = function(opts){
  opts = opts || {};
  this.cache = opts.cache;
  this.maxConcurrent = opts.maxConcurrent || 4;
  //Decoder fn(url) → Promise<{texture, width, height, data}>. Different
  //sources use different decoders (heightmap PNG = single-channel; splatmap
  //PNG = RGBA; future PNG16 / KTX2 = their own).
  this.decoder = opts.decoder || ALand.runtime.streaming.decodeHeightmapPng;
  this.activeFetches = 0;
  this.queue = [];
  this.inFlight = new Set();
  //Negative cache: tile ids whose fetch failed (404 / network error). Stops
  //the director's per-tick re-enqueue from re-hammering missing URLs forever.
  //Cleared by clearFailed() or by WorldAuthority.invalidateTile (Phase D).
  this.failed = new Set();
};

ALand.runtime.streaming.TileStreamer.prototype.enqueue = function(tileId, url, priority, lod, x, y){
  if(this.cache.has(tileId) || this.inFlight.has(tileId) || this.failed.has(tileId)) return;
  for(var i = 0; i < this.queue.length; i++){
    if(this.queue[i].tileId === tileId){
      //Bump priority if it's a closer call this tick.
      if(priority > this.queue[i].priority) this.queue[i].priority = priority;
      return;
    }
  }
  this.queue.push({tileId: tileId, url: url, priority: priority, lod: lod, x: x, y: y});
};

ALand.runtime.streaming.TileStreamer.prototype.tick = function(){
  if(this.queue.length === 0 || this.activeFetches >= this.maxConcurrent) return;
  this.queue.sort(function(a, b){ return b.priority - a.priority; });
  while(this.activeFetches < this.maxConcurrent && this.queue.length > 0){
    var item = this.queue.shift();
    this._fetch(item);
  }
};

ALand.runtime.streaming.TileStreamer.prototype._fetch = function(item){
  var self = this;
  this.activeFetches++;
  this.inFlight.add(item.tileId);
  this.decoder(item.url).then(function(tile){
    tile.lod = item.lod;
    tile.x = item.x;
    tile.y = item.y;
    self.cache.set(item.tileId, tile);
    //Editor (Phase E) coherence hook: a freshly decoded tile is pristine
    //from disk, but the session may hold brush edits that overlap it (the
    //director's edit journal). Re-apply them here so an edit survives tile
    //streaming + LRU eviction — without this a hill painted from afar snaps
    //back (and tears against its neighbours) the moment a finer LOD streams
    //in. No-op when no hook is attached (pure runtime, no editor).
    if(self.onTileLoaded) self.onTileLoaded(tile, item.tileId);
    self.inFlight['delete'](item.tileId);
    self.activeFetches--;
  })['catch'](function(err){
    //One log per tile (negative cache silences future enqueues).
    console.warn('[a-land] tile fetch failed (will not retry):', item.url, err && err.message);
    self.failed.add(item.tileId);
    self.inFlight['delete'](item.tileId);
    self.activeFetches--;
  });
};

ALand.runtime.streaming.TileStreamer.prototype.pendingCount = function(){
  return this.queue.length + this.activeFetches;
};

ALand.runtime.streaming.TileStreamer.prototype.clear = function(){
  this.queue.length = 0;
};

//Forget that a tile failed. Director / WorldAuthority can call this when a
//tile is invalidated (e.g., editor just painted it) or after a connection
//hiccup is suspected.
ALand.runtime.streaming.TileStreamer.prototype.clearFailed = function(tileId){
  if(tileId === undefined) this.failed.clear();
  else this.failed['delete'](tileId);
};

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

  //Capacity sized for the quadtree working set: ~40-60 tiles visible across
  //the LOD pyramid, plus parent (morph-target) tiles, plus split prefetch.
  //The old 64 was tight enough that the LRU could evict tiles still in use,
  //and the resulting re-fetch loop delayed LOD swaps past their morph zone
  //(visible as patches popping mid-morph). 192 height tiles ≈ 50MB of R32F.
  this.heightCache = new ALand.runtime.streaming.TileCache(192);
  this.heightStreamer = new ALand.runtime.streaming.TileStreamer({
    cache: this.heightCache,
    maxConcurrent: 4,
    decoder: ALand.runtime.streaming.decodeHeightmapPng
  });

  this.splatCache = new ALand.runtime.streaming.TileCache(192);
  this.splatStreamer = new ALand.runtime.streaming.TileStreamer({
    cache: this.splatCache,
    maxConcurrent: 4,
    decoder: ALand.runtime.streaming.decodeSplatmapPng
  });

  this.materialLibrary = null;
  this._channelLayers = null;
  this._channelTiling = null;

  //Render-node LOD range. Nodes are quadtree squares; lod >= 0 nodes map
  //1:1 onto streamed tiles, NEGATIVE lods are sub-tile nodes that render a
  //sub-region of their LOD-0 tile with the same 64² patch grid — that's how
  //near-field vertex spacing gets below one heightmap texel (where material
  //displacement supplies the detail). minLod -3 → 0.5m spacing underfoot
  //with the 256-unit tiles.
  this.minLod = (opts.minLod !== undefined) ? opts.minLod : -3;

  //Distance bands for node-LOD selection. Index i = max distance for node
  //lod (minLod + i); beyond the last band falls to maxLod. Geometric 2×
  //ramp: each ring renders roughly constant on-screen triangle density,
  //instead of the old flat bands that spent 131k-tri patches on the horizon.
  //Base 40 (was 24): the tighter ramp put every morph zone within arm's
  //reach, so the LOD transitions read as a shimmer/wave directly in front
  //of the camera. ~2.8x the triangle count of base 24 — still a fraction of
  //the old uniform-grid budget.
  this.lodBands = opts.lodBands || [40, 80, 160, 320, 640, 1280, 2560];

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

  //Editor (Phase E) edit journal — the authoritative, resolution-independent
  //record of every brush edit this session, expressed at LOD-0 texel
  //granularity. Map<lod0TileId, {x, y, w, h, vals:Map<texelIndex, deltaHeight>}>.
  //Stored as DELTAS (added on top of whatever the streamed tile's real base is),
  //not absolutes: when you paint a hill from a distance the LOD-0 tile isn't
  //cached, so we don't yet know its true height — but an additive sculpt's delta
  //is base-independent, so it lands correctly the moment the real tile decodes
  //in. The BrushEngine records into it; _applyHeightJournalToTile re-applies it
  //to any tile entering the cache, so edits survive streaming + LRU eviction at
  //every LOD (no more snap-back/tear over a hill painted from afar). LOD 0 is the
  //saved source; coarser tiles take the nearest LOD-0 delta (matching the shader's
  //nearest height sampling, so neighbours agree at the morph seam).
  this._heightJournal = new Map();

  var self = this;
  //Re-apply overlapping journal edits to every tile the streamer decodes.
  this.heightStreamer.onTileLoaded = function(tile){ self._applyHeightJournalToTile(tile); };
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
//"needed" at its current LOD, or subdivides into its 4 children and recurses
//(down to minLod, which may be negative = sub-tile nodes). Skips nodes whose
//footprint lies entirely outside the world bounds. Node keys are strings
//('lod:x:y') because tileId's bit packing can't hold negative lods.
//
//Distance includes the camera's altitude ABOVE the terrain's maximum height
//(vTop): a camera flying 500m up doesn't need 0.5m tessellation directly
//below it — without the dy term the high-altitude view tessellated the
//ground underfoot as if standing on it.
ALand.runtime.director.TerrainDirector.prototype._collectNeededNodes = function(
  neededNodes, lod, tx, ty, camX, camY, camZ, tileSize, worldBounds, bands, vTop
){
  var tileMath = ALand.core.tileMath;
  var b = tileMath.tileBounds(tx, ty, lod, tileSize);
  if(b.maxX <= 0 || b.maxZ <= 0 || b.minX >= worldBounds[0] || b.minZ >= worldBounds[1]) return;
  var dXZ = tileMath.tileDistance(camX, camZ, tx, ty, lod, tileSize);
  var dy = Math.max(0, camY - vTop);
  var d = Math.sqrt(dXZ * dXZ + dy * dy);
  var desiredLod = this.minLod + tileMath.lodForDistance(d, bands);
  if(lod === this.minLod || desiredLod >= lod){
    neededNodes[lod + ':' + tx + ':' + ty] = {lod: lod, x: tx, y: ty, distance: d};
    return;
  }
  var cx = tx * 2, cy = ty * 2;
  this._collectNeededNodes(neededNodes, lod - 1, cx,     cy,     camX, camY, camZ, tileSize, worldBounds, bands, vTop);
  this._collectNeededNodes(neededNodes, lod - 1, cx + 1, cy,     camX, camY, camZ, tileSize, worldBounds, bands, vTop);
  this._collectNeededNodes(neededNodes, lod - 1, cx,     cy + 1, camX, camY, camZ, tileSize, worldBounds, bands, vTop);
  this._collectNeededNodes(neededNodes, lod - 1, cx + 1, cy + 1, camX, camY, camZ, tileSize, worldBounds, bands, vTop);
};

//The streamed tile backing a render node: the node itself for lod >= 0,
//its LOD-0 ancestor tile for sub-tile nodes.
ALand.runtime.director.TerrainDirector.prototype._tileForNode = function(node){
  var shift = Math.max(0, -node.lod);
  return {
    lod: Math.max(node.lod, 0),
    x: node.x >> shift,
    y: node.y >> shift
  };
};

//Vertex displacement amplitude for a node lod. Enabled out to lod 0 (4m
//vertex spacing): the vertex shader band-limits the height field to the
//grid's spacing (mip selection), so coarse grids carry the properly
//low-passed relief instead of aliasing — and the relief decays GRADUALLY
//across LOD rings via successive mips. Cutting displacement off at the
//finest lods instead (the old spacing <= 1m rule) melted 2m of bumps to
//zero across one morph ring at ~60-80m, a visible shimmer band that swept
//with the camera. Past lod 0 the residual band-limited amplitude is tiny,
//so the final fade to 0 (in lod 0's morph zone, ~300m out) is sub-pixel.
ALand.runtime.director.TerrainDirector.prototype._displacementForLod = function(lod, tileSize){
  var spacing = tileSize * ALand.core.tileMath.lodScale(lod) / ALand.runtime.PATCH_RESOLUTION;
  return (spacing <= 4.01) ? 2.0 : 0.0;
};

//Enqueue one streamed tile (height + splat) if not already cached. The
//streamer dedupes repeat enqueues and bumps priority on the later ones.
ALand.runtime.director.TerrainDirector.prototype._enqueueTile = function(lod, x, y, prio){
  var id = ALand.core.tileMath.tileId(lod, x, y);
  if(!this.heightCache.has(id)){
    this.heightStreamer.enqueue(id, this._urlForTile('height', lod, x, y), prio, lod, x, y);
  }
  if(this.splatSource && !this.splatCache.has(id)){
    this.splatStreamer.enqueue(id, this._urlForTile('splat', lod, x, y), prio, lod, x, y);
  }
};

//The streamed tile backing a node's PARENT node — i.e. the node's morph
//target — or null when the morph needs no second tile: sub-tile nodes
//(parent backs onto the same LOD-0 tile), nodes past the last morph band,
//and maxLod nodes (no parent at all). A node is only "ready" to render
//once this tile is cached too: the shader blends heights/normals/splat
//toward it across the morph zone, and binding a self-fallback instead
//(because the parent tile happened not to be cached at creation time) made
//the morph a silent no-op — the patch then POPPED at the LOD swap it was
//supposed to be easing into.
ALand.runtime.director.TerrainDirector.prototype._parentTileForNode = function(node){
  if(node.lod >= this.heightSource.maxLod) return null;
  if(node.lod - this.minLod >= this.lodBands.length) return null;
  var own = this._tileForNode(node);
  var pt = this._tileForNode({lod: node.lod + 1, x: node.x >> 1, y: node.y >> 1});
  if(pt.lod === own.lod && pt.x === own.x && pt.y === own.y) return null;
  return pt;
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

  //Quadtree node selection. Start at the maxLod "root" node(s) covering the
  //world and recurse down: if the camera is far enough that this node's LOD
  //is acceptable (desiredLod >= node.lod), render it; otherwise split into
  //4 children at lod-1 and recurse — continuing BELOW lod 0 into sub-tile
  //nodes (negative lods) so near-field vertex density keeps doubling without
  //inflating the per-patch grid. Guarantees exactly one node per world
  //region (no boundary holes).
  var camY = this._tmpCamPos.y;
  var vRange = this.mapJson.bounds.verticalRange || [0, 1];
  var vOffset = vRange[0];
  var vScale = vRange[1] - vRange[0];

  var neededNodes = {};
  var rootLodWorldSize = tileSize * (1 << maxLod);
  var rootCountX = Math.max(1, Math.ceil(worldBounds[0] / rootLodWorldSize));
  var rootCountZ = Math.max(1, Math.ceil(worldBounds[1] / rootLodWorldSize));
  for(var ry = 0; ry < rootCountZ; ry++){
    for(var rx = 0; rx < rootCountX; rx++){
      this._collectNeededNodes(neededNodes, maxLod, rx, ry, camX, camY, camZ, tileSize, worldBounds, bands, vRange[1]);
    }
  }

  //Stream each needed node's backing tile (sub-tile nodes share their LOD-0
  //ancestor tile) AND its parent node's tile — the morph blend target,
  //required before the node may render (see _parentTileForNode).
  var self = this;
  Object.keys(neededNodes).forEach(function(key){
    var n = neededNodes[key];
    var tile = self._tileForNode(n);
    var prio = 100 / (1 + n.distance);
    self._enqueueTile(tile.lod, tile.x, tile.y, prio);
    var ptile = self._parentTileForNode(n);
    if(ptile) self._enqueueTile(ptile.lod, ptile.x, ptile.y, prio * 0.9);
  });

  //Prefetch ahead of quadtree splits. When a node crosses its split
  //distance its four children need their backing tiles IMMEDIATELY — the
  //atomic swap holds the parent until they load, and by then the camera is
  //inside the finer band, so the children spawn mid-morph instead of
  //collapsed: the visible "approach, then pop" artifact. Fetching the
  //children's tiles at 1.5x the split distance hides the download latency.
  //Only lod >= 1 splits fetch anything new (children of lod <= 0 nodes all
  //share their LOD-0 ancestor tile, already cached). Half priority so
  //prefetches never starve tiles needed for current coverage.
  Object.keys(neededNodes).forEach(function(key){
    var n = neededNodes[key];
    if(n.lod < 1) return;
    var bandIdx = n.lod - self.minLod;
    if(bandIdx - 1 >= bands.length) return;
    var splitDist = bands[bandIdx - 1];
    if(n.distance >= splitDist * 1.5) return;
    var prio = 50 / (1 + n.distance);
    for(var cy = 0; cy <= 1; cy++){
      for(var cx = 0; cx <= 1; cx++){
        var child = {lod: n.lod - 1, x: n.x * 2 + cx, y: n.y * 2 + cy};
        var cb = tileMath.tileBounds(child.x, child.y, child.lod, tileSize);
        if(cb.maxX <= 0 || cb.maxZ <= 0 || cb.minX >= worldBounds[0] || cb.minZ >= worldBounds[1]) continue;
        var ct = self._tileForNode(child);
        self._enqueueTile(ct.lod, ct.x, ct.y, prio);
      }
    }
  });

  this.heightStreamer.tick();
  this.splatStreamer.tick();

  //Reconcile visible patches — ATOMICALLY per region. A naive reconcile
  //releases a stale patch the moment the quadtree re-partitions, but its
  //replacement nodes' backing tiles may still be streaming; the region then
  //renders as a hole (sky shows through) for a few frames — visible as
  //terrain "flashing" during camera motion. Instead, group each stale patch
  //with the pending nodes that overlap its footprint and swap the whole
  //group only once EVERY pending node in it is loaded: release + create
  //happen in the same tick, so no rendered frame ever lacks coverage.
  //Pending nodes overlapping no stale patch are fresh horizon coverage and
  //create as soon as they load (nothing was there to flicker).
  var stillNeeded = {};
  var stalePatches = [];
  for(var i = this.patches.length - 1; i >= 0; i--){
    var p = this.patches[i];
    var pid = p.lod + ':' + p.tileX + ':' + p.tileY;
    if(neededNodes[pid]){
      stillNeeded[pid] = true;
    } else {
      stalePatches.push({
        patch: p,
        bounds: tileMath.tileBounds(p.tileX, p.tileY, p.lod, tileSize),
        comp: -1
      });
    }
  }

  var pendingNodes = [];
  Object.keys(neededNodes).forEach(function(key){
    if(stillNeeded[key]) return;
    var n = neededNodes[key];
    var tile = self._tileForNode(n);
    var tileIdInt = tileMath.tileId(tile.lod, tile.x, tile.y);
    //"Loaded" = this node's backing tile AND its morph-target (parent) tile,
    //both with their splat halves. Rendering without the parent tile would
    //force a self-fallback morph that pops at the LOD swap.
    var parentTile = self._parentTileForNode(n);
    var parentIdInt = parentTile ? tileMath.tileId(parentTile.lod, parentTile.x, parentTile.y) : null;
    var loaded = !!self.heightCache.get(tileIdInt) &&
                 (!self.splatSource || !!self.splatCache.get(tileIdInt)) &&
                 (parentIdInt === null ||
                   (!!self.heightCache.get(parentIdInt) &&
                    (!self.splatSource || !!self.splatCache.get(parentIdInt))));
    pendingNodes.push({
      node: n,
      tile: tile,
      tileIdInt: tileIdInt,
      parentTile: parentTile,
      parentIdInt: parentIdInt,
      loaded: loaded,
      comp: -1,
      bounds: tileMath.tileBounds(n.x, n.y, n.lod, tileSize)
    });
  });

  var rectsOverlap = function(a, b){
    return a.minX < b.maxX && a.maxX > b.minX && a.minZ < b.maxZ && a.maxZ > b.minZ;
  };

  //Connected components over the stale↔pending overlap graph. Both sets are
  //quadtree partitions of the world, so a component is a small subtree
  //region (1 parent ↔ its 4 children, or a chain where the re-tiling crosses
  //LOD boundaries); patch counts are a few dozen, so the O(S·P) sweeps are
  //negligible.
  var nComp = 0;
  for(var s0 = 0; s0 < stalePatches.length; s0++){
    if(stalePatches[s0].comp !== -1) continue;
    var comp = nComp++;
    stalePatches[s0].comp = comp;
    var compQueue = [stalePatches[s0]];
    while(compQueue.length > 0){
      var sp = compQueue.pop();
      for(var q = 0; q < pendingNodes.length; q++){
        var pt = pendingNodes[q];
        if(pt.comp !== -1 || !rectsOverlap(sp.bounds, pt.bounds)) continue;
        pt.comp = comp;
        for(var r = 0; r < stalePatches.length; r++){
          if(stalePatches[r].comp === -1 && rectsOverlap(pt.bounds, stalePatches[r].bounds)){
            stalePatches[r].comp = comp;
            compQueue.push(stalePatches[r]);
          }
        }
      }
    }
  }

  var compLoaded = [];
  for(var c = 0; c < nComp; c++) compLoaded.push(true);
  for(var q1 = 0; q1 < pendingNodes.length; q1++){
    if(pendingNodes[q1].comp !== -1 && !pendingNodes[q1].loaded){
      compLoaded[pendingNodes[q1].comp] = false;
    }
  }

  //Release stale patches whose entire replacement region is ready; the loop
  //below creates those replacements in this same tick.
  for(var s1 = 0; s1 < stalePatches.length; s1++){
    if(compLoaded[stalePatches[s1].comp]) this._releasePatch(stalePatches[s1].patch);
  }

  pendingNodes.forEach(function(pn){
    if(!pn.loaded) return; //backing tiles still streaming
    if(pn.comp !== -1 && !compLoaded[pn.comp]) return; //stale patch still covers this region
    var heightTile = self.heightCache.get(pn.tileIdInt);
    var splatTile = self.splatSource ? self.splatCache.get(pn.tileIdInt) : null;
    var n = pn.node;

    //Morph distances. Bands are indexed from minLod; nodes past the last
    //band (top LOD) don't morph — no parent to collapse into — so leave the
    //1e9 defaults. The morph COMPLETES 8% inside the swap distance: between
    //morphEnd and the band edge the node renders fully collapsed (already
    //identical to the parent), so a swap that lands a few frames late —
    //streaming hiccup, cache miss — still exchanges matching geometry.
    //Ending the morph exactly AT the swap distance left zero tolerance: any
    //delay spawned the children mid-morph, a visible density/shape pop.
    var morphStart, morphEnd;
    var bandIdx = n.lod - self.minLod;
    if(bandIdx < bands.length){
      var bandMax = bands[bandIdx];
      var bandMin = (bandIdx > 0) ? bands[bandIdx - 1] : 0;
      morphEnd = bandMax * 0.92;
      morphStart = morphEnd - (bandMax - bandMin) * 0.3;
    }

    //Parent NODE's backing tile + rect for the morph-zone blend (heights,
    //macro normal, AND splat weights). Guaranteed cached by the loaded
    //check above whenever _parentTileForNode returned one. Null = the morph
    //target is this node's own tile (sub-tile nodes) or the node doesn't
    //morph (top band / maxLod); CDLODPatch then binds self, which is the
    //CORRECT target for sub-tile nodes — their parent shares the tile.
    var parentHeightTexture = null;
    var parentSplatTexture = null;
    var parentOrigin = null;
    var parentWorldSize = 0;
    if(pn.parentTile){
      var parentTile = self.heightCache.get(pn.parentIdInt);
      if(parentTile){
        var pb = tileMath.tileBounds(pn.parentTile.x, pn.parentTile.y, pn.parentTile.lod, tileSize);
        parentHeightTexture = parentTile.texture;
        parentOrigin = [pb.minX, pb.minZ];
        parentWorldSize = pb.maxX - pb.minX;
        if(self.splatSource){
          var pSplat = self.splatCache.get(pn.parentIdInt);
          if(pSplat) parentSplatTexture = pSplat.texture;
        }
      }
    }

    var tb = tileMath.tileBounds(pn.tile.x, pn.tile.y, pn.tile.lod, tileSize);
    var patch = self._acquirePatch();
    patch.setTile({
      lod: n.lod,
      x: n.x,
      y: n.y,
      nodeOrigin: [pn.bounds.minX, pn.bounds.minZ],
      nodeSize: pn.bounds.maxX - pn.bounds.minX,
      tileOrigin: [tb.minX, tb.minZ],
      tileWorldSize: tb.maxX - tb.minX,
      texelSize: 1 / tileSize,
      heightmap: heightTile.texture,
      parentHeightmap: parentHeightTexture,
      parentOrigin: parentOrigin,
      parentWorldSize: parentWorldSize,
      splatmap: splatTile ? splatTile.texture : null,
      parentSplatmap: parentSplatTexture,
      verticalOffset: vOffset,
      verticalScale: vScale,
      morphStart: morphStart,
      morphEnd: morphEnd,
      displacementScale: self._displacementForLod(n.lod, tileSize),
      parentDisplacementScale: self._displacementForLod(n.lod + 1, tileSize)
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
//We do NOT use THREE.Raycaster.intersectObjects here: terrain elevation is
//applied entirely in the vertex shader (the CPU BufferGeometry is a flat y=0
//grid — see CDLODPatch + shaders.js v_worldPos), so a mesh raycast would hit
//"sea level" and drift in XZ over raised ground (the classic "GPU displacement
//is invisible to the raycaster" problem). Instead we sphere-trace the camera
//ray against the REAL heightfield via getHeightAt() (decoded CPU heights).
ALand.runtime.director._tmpRayPos = new THREE.Vector3();
ALand.runtime.director.TerrainDirector.prototype.raycastTerrain = function(ndcX, ndcY){
  if(!this._ready || this.patches.length === 0) return null;
  var rc = ALand.runtime.director._tmpRaycaster;
  var ndc = ALand.runtime.director._tmpNDC;
  ndc.set(ndcX, ndcY);
  rc.setFromCamera(ndc, this.camera);   //pure camera math → ray origin + dir
  var o = rc.ray.origin, d = rc.ray.direction;

  var MAX_DIST = 30000, MIN_STEP = 1.0, EPS = 0.25, MAX_ITERS = 400;
  var t = 0, prevT = 0, prevDiff = o.y - this.getHeightAt(o.x, o.z);
  if(prevDiff < 0) return null;   //camera already below the surface
  for(var i = 0; i < MAX_ITERS && t < MAX_DIST; i++){
    var px = o.x + d.x * t, py = o.y + d.y * t, pz = o.z + d.z * t;
    var h = this.getHeightAt(px, pz);
    var diff = py - h;
    if(diff <= EPS){
      //Crossed the surface between prevT and t — bisect for a clean XZ/Y.
      var lo = prevT, hi = t;
      for(var b = 0; b < 12; b++){
        var mt = (lo + hi) * 0.5;
        var mx = o.x + d.x * mt, mz = o.z + d.z * mt;
        if((o.y + d.y * mt) - this.getHeightAt(mx, mz) > 0) lo = mt; else hi = mt;
      }
      var ft = (lo + hi) * 0.5;
      var p = ALand.runtime.director._tmpRayPos;
      p.set(o.x + d.x * ft, this.getHeightAt(o.x + d.x * ft, o.z + d.z * ft), o.z + d.z * ft);
      return {worldX: p.x, worldZ: p.z, point: p};
    }
    prevT = t; prevDiff = diff;
    //Sphere-trace: step a fraction of the height gap (halved to stay
    //conservative on up-slopes), never below one heightmap texel.
    t += Math.max(diff * 0.5, MIN_STEP);
  }
  return null;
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
      //Edge-aligned bake: pixel 0 sits ON the tile's min edge, pixel N-1 ON
      //the max edge, so the nearest sample is round(u * (N-1)) — matching the
      //tileUV() texel-center remap the shaders use.
      var px = Math.min(tile.width - 1,  Math.max(0, Math.round(u * (tile.width - 1))));
      var py = Math.min(tile.height - 1, Math.max(0, Math.round(v * (tile.height - 1))));
      //tile.data is now the decoded height already normalised to [0,1]
      //(HeightmapDecoder upgraded from Uint8 0..255 to Float32 0..1).
      var raw = tile.data[py * tile.width + px];
      var vr = this.mapJson.bounds.verticalRange || [0, 1];
      return vr[0] + raw * (vr[1] - vr[0]);
    }
  }
  return 0;
};

//Editor (Phase E). Brush strokes route through the BrushEngine + a Field adapter
//(see runtime/tools/). The director just owns a lazily-built engine singleton and
//forwards strokes; all footprint/falloff/snapshot/undo logic lives in the engine,
//and the per-tool behaviour lives in one-file kernels under runtime/tools/.
ALand.runtime.director.TerrainDirector.prototype.getBrushEngine = function(){
  if(!this._brushEngine) this._brushEngine = new ALand.runtime.tools.BrushEngine(this);
  return this._brushEngine;
};

//Apply one stroke. opts = { tool, field, worldX, worldZ, radius, strength,
//invert, params } — see BrushEngine.applyStroke. Returns the composite command
//(for the editor's history) or null. strength is NORMALIZED [0,1].
ALand.runtime.director.TerrainDirector.prototype.paintStroke = function(opts){
  if(!this._ready) return null;
  return this.getBrushEngine().applyStroke(opts);
};

//Editor (Phase E) streaming-coherence. Re-apply every journal edit that overlaps
//`tile` onto its decoded data + texture. Called by the height streamer the moment
//a tile lands in the cache (fresh stream OR re-stream after eviction), so an edit
//painted earlier is never lost when a finer/coarser LOD tile arrives pristine from
//disk. LOD 0 overrides map 1:1; coarser tiles take the nearest LOD-0 override
//(matching the vertex shader's nearest height sampling, so neighbours agree at the
//morph seam). Sub-tile (negative-LOD) nodes share their LOD-0 tile's texture and so
//are covered automatically once that LOD-0 tile carries the edit.
ALand.runtime.director.TerrainDirector.prototype._applyHeightJournalToTile = function(tile){
  if(!tile || this._heightJournal.size === 0) return;
  var tileMath = ALand.core.tileMath;
  var tileSize = this.heightSource.tileSize;
  var tw = tile.width, th = tile.height;
  var tb = tileMath.tileBounds(tile.x, tile.y, tile.lod, tileSize);
  var tSpanX = tb.maxX - tb.minX, tSpanZ = tb.maxZ - tb.minZ;
  var dirty = false;

  this._heightJournal.forEach(function(entry){
    var lb = tileMath.tileBounds(entry.x, entry.y, 0, tileSize);
    //Skip whole LOD-0 tiles whose footprint can't touch this tile.
    if(lb.maxX <= tb.minX || lb.minX >= tb.maxX || lb.maxZ <= tb.minZ || lb.minZ >= tb.maxZ) return;
    var lw = lb.maxX - lb.minX, lz = lb.maxZ - lb.minZ;
    var ew = entry.w, eh = entry.h;
    entry.vals.forEach(function(delta, texel){
      var lpx = texel % ew, lpy = (texel - lpx) / ew;
      //World position of this LOD-0 delta texel (edge-aligned bake).
      var wx = lb.minX + (lpx / (ew - 1)) * lw;
      var wz = lb.minZ + (lpy / (eh - 1)) * lz;
      var u = (wx - tb.minX) / tSpanX, v = (wz - tb.minZ) / tSpanZ;
      if(u < 0 || u > 1 || v < 0 || v > 1) return;
      var px = Math.min(tw - 1, Math.max(0, Math.round(u * (tw - 1))));
      var py = Math.min(th - 1, Math.max(0, Math.round(v * (th - 1))));
      var i = py * tw + px;
      //Add the edit on top of the tile's real (streamed) base height, then clamp.
      var nv = tile.data[i] + delta;
      tile.data[i] = nv < 0 ? 0 : (nv > 1 ? 1 : nv);
      dirty = true;
    });
  });

  if(dirty && tile.texture) tile.texture.needsUpdate = true;
};

//Editor (Phase E) journal mutation, used by the BrushEngine (and its undo/redo).
//Accumulate a height DELTA into one LOD-0 texel (so overlapping strokes stack,
//and undo can subtract its own contribution). Prunes the texel — and the inner
//map — once the accumulated delta returns to ~0.
ALand.runtime.director.TerrainDirector.prototype.addHeightJournalDelta = function(lod0TileId, x, y, texel, w, h, delta){
  if(!delta) return;
  var entry = this._heightJournal.get(lod0TileId);
  if(!entry){ entry = {x: x, y: y, w: w, h: h, vals: new Map()}; this._heightJournal.set(lod0TileId, entry); }
  var sum = (entry.vals.get(texel) || 0) + delta;
  if(sum > -1e-7 && sum < 1e-7){
    entry.vals['delete'](texel);
    if(entry.vals.size === 0) this._heightJournal['delete'](lod0TileId);
  } else {
    entry.vals.set(texel, sum);
  }
};

//Editor (Phase E). Return the list of tileIds (LOD 0 only) modified by brush
//strokes since last clearModifiedHeightTiles().
ALand.runtime.director.TerrainDirector.prototype.getModifiedHeightTileIds = function(){
  return Array.from(this._modifiedHeightTiles);
};

ALand.runtime.director.TerrainDirector.prototype.clearModifiedHeightTiles = function(){
  this._modifiedHeightTiles.clear();
};

//Editor (Phase E). Serialise an in-memory height tile back to a 24-bit RGB-packed
//PNG Blob — the exact inverse of HeightmapDecoder's decode, so a saved tile reloads
//bit-identically. The decoder reads V = R*65536 + G*256 + B, height = V/16777215;
//here we pack V = round(h * 16777215) big-endian across R(hi) G(mid) B(lo), A=255.
//Throws if the tile isn't cached. Returns a Promise<Blob>.
ALand.runtime.director.TerrainDirector.prototype.exportHeightTilePng = function(tileId){
  var tile = this.heightCache.get(tileId);
  if(!tile) return Promise.reject(new Error('a-land: tile ' + tileId + ' not cached'));
  var w = tile.width, h = tile.height;
  var canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  var ctx = canvas.getContext('2d');
  var img = ctx.createImageData(w, h);
  var src = tile.data, dst = img.data;
  for(var i = 0, j = 0; i < src.length; i++, j += 4){
    var hv = src[i];
    if(hv < 0) hv = 0; else if(hv > 1) hv = 1;
    var V = Math.round(hv * 16777215);
    dst[j]     = (V >> 16) & 255;   //R = high byte
    dst[j + 1] = (V >> 8)  & 255;   //G = mid byte
    dst[j + 2] =  V        & 255;   //B = low byte
    dst[j + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return new Promise(function(resolve, reject){
    canvas.toBlob(function(blob){
      if(blob) resolve(blob);
      else reject(new Error('a-land: canvas.toBlob returned null'));
    }, 'image/png');
  });
};

//Editor (Phase E). Serialise an in-memory splat tile (Uint8 RGBA) back to PNG.
//Requires tile.data (CPU splat pixels) — see SplatField OPEN SEAM. Must avoid the
//premultiply round-trip the decoder warns about, so we write straight into the
//ImageData buffer (which is un-premultiplied) and toBlob.
ALand.runtime.director.TerrainDirector.prototype.exportSplatTilePng = function(tileId){
  var tile = this.splatCache.get(tileId);
  if(!tile) return Promise.reject(new Error('a-land: splat tile ' + tileId + ' not cached'));
  if(!tile.data) return Promise.reject(new Error('a-land: splat tile ' + tileId + ' has no CPU data'));
  var w = tile.width, h = tile.height;
  var canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  var ctx = canvas.getContext('2d');
  var img = ctx.createImageData(w, h);
  img.data.set(tile.data);
  ctx.putImageData(img, 0, 0);
  return new Promise(function(resolve, reject){
    canvas.toBlob(function(blob){
      if(blob) resolve(blob);
      else reject(new Error('a-land: canvas.toBlob returned null'));
    }, 'image/png');
  });
};

//Editor (Phase E). Splat modified-tile tracking, mirroring the height set. The
//set is created lazily by SplatField.markModified on first splat edit.
ALand.runtime.director.TerrainDirector.prototype.getModifiedSplatTileIds = function(){
  return this._modifiedSplatTiles ? Array.from(this._modifiedSplatTiles) : [];
};
ALand.runtime.director.TerrainDirector.prototype.clearModifiedSplatTiles = function(){
  if(this._modifiedSplatTiles) this._modifiedSplatTiles.clear();
};

//Editor helper. Resolve an integer tileId to {lod, x, y} by walking the
//heightCache (a tileId already encodes those, but the encoder lives in
//ALand.core.tileMath and we want a stable decoder here for save paths).
ALand.runtime.director.TerrainDirector.prototype.getTileCoords = function(tileId){
  var tile = this.heightCache.get(tileId);
  if(!tile) return null;
  return {lod: tile.lod, x: tile.x, y: tile.y};
};

//Brush-tool registry. Every paint tool (raise, lower, smooth, …) lives in its
//own file under runtime/tools/ and self-registers here at load time. The editor
//enumerates the registry to build its tool palette; the BrushEngine resolves the
//active tool by id and drives its kernel. This is the seam that lets each tool be
//a tiny, independent file — adding a tool means dropping in one more registrant,
//touching nothing else.
//
//A tool is a plain object:
//  { id, label, params?, prepare?(stroke), value(ctx) -> normalized [0,1] }
//See BrushEngine.js for the stroke/ctx contract and runtime/tools/raise.js for the
//canonical example.

ALand.runtime = ALand.runtime || {};
ALand.runtime.tools = ALand.runtime.tools || {};

ALand.runtime.tools.registry = {
  _byId: {},
  _order: [],

  register: function(tool){
    if(!tool || typeof tool.id !== 'string' || typeof tool.value !== 'function'){
      console.warn('[a-land tools] ignoring invalid tool (needs id + value()):', tool);
      return;
    }
    if(this._byId[tool.id]){
      console.warn('[a-land tools] duplicate tool id "' + tool.id + '" ignored');
      return;
    }
    this._byId[tool.id] = tool;
    this._order.push(tool.id);
  },

  get: function(id){
    return this._byId[id] || null;
  },

  //Tools in registration order (load order). The editor maps its own palette
  //layout; this is just "what exists".
  list: function(){
    var out = [];
    for(var i = 0; i < this._order.length; i++) out.push(this._byId[this._order[i]]);
    return out;
  }
};

//BrushEngine — the shared core every paint tool runs on.
//
//A tool kernel answers exactly one question: "given the brush weight and the
//surrounding terrain, what should this one pixel become?" The engine owns
//everything else, once, for all tools:
//
//  * footprint traversal — which cached tiles, across which LODs, and which
//    pixels within each, fall under the brush circle (reused from the proven
//    applyHeightBrush math);
//  * falloff — smoothstep brush weight, 1 at centre → 0 at the radius;
//  * snapshot — a pre-stroke, LOD-0-resolution read window over the brush bbox,
//    so neighbourhood tools (smooth) and aggregate tools (flatten) read a stable
//    source that this stroke's own writes can't bias;
//  * undo capture — before/after typed-array patches per affected tile, wrapped
//    in one composite command the editor pushes onto its history;
//  * propagation — texture.needsUpdate, save-dirty tracking (via the field), and
//    worldAuthority invalidation so subscribers see the change.
//
//Tools never touch tiles, textures, history, or the director. See the kernel
//contract in registry.js and the canonical example in raise.js.

ALand.runtime = ALand.runtime || {};
ALand.runtime.tools = ALand.runtime.tools || {};

//Smoothstep brush weight for a squared distance inside a squared radius.
//Shared so tools and any external caller evaluate falloff identically.
ALand.runtime.tools.smoothstepFalloff = function(d2, radiusSq){
  if(d2 >= radiusSq) return 0;
  var t = 1 - d2 / radiusSq;
  return t * t * (3 - 2 * t);
};

//Brush-tip weight with a HARDNESS knob (0 = soft round, 1 = hard disc). The tip
//selected in the editor's Brush Tip picker resolves to a hardness here. hardness
//0 falls through to the original soft smoothstep (so every tool that doesn't pick
//a tip is byte-for-byte unchanged); above 0 it adds a flat core of normalized
//radius `hardness` and a smoothstep shoulder from there to the rim. (Imported /
//image-alpha tips are a later, separate path — see the brush-tip discussion.)
ALand.runtime.tools.brushFalloff = function(d2, radiusSq, hardness){
  if(d2 >= radiusSq) return 0;
  if(!(hardness > 0)) return ALand.runtime.tools.smoothstepFalloff(d2, radiusSq);
  var nd = Math.sqrt(d2 / radiusSq);     //normalized distance 0(centre)→1(rim)
  if(nd <= hardness) return 1;           //flat core
  var t = 1 - (nd - hardness) / (1 - hardness);
  return t * t * (3 - 2 * t);            //smoothstep shoulder → 0 at rim
};

//Unified per-pixel brush weight. If the stroke carries an IMPORTED tip (stroke.tip,
//a BrushTip), the weight is sampled from its image at this brush-local offset;
//otherwise it falls through to the procedural soft/hard falloff. One call site for
//both, so every tool kernel and the journal pass get imported tips for free.
ALand.runtime.tools.tipWeight = function(stroke, dx, dz, d2, radiusSq){
  if(stroke.tip) return stroke.tip.weight(dx, dz, stroke.radius);
  return ALand.runtime.tools.brushFalloff(d2, radiusSq, stroke.hardness);
};

ALand.runtime.tools.BrushEngine = function(director){
  this.director = director;
};

//Apply one brush stroke (one pointer-down / drag-step).
//  opts = { tool, field, worldX, worldZ, radius, strength, invert, params }
//    tool     : registered kernel object
//    field    : a Field adapter (HeightField / SplatField)
//    strength : NORMALIZED base strength [0,1] (NOT byte units)
//    invert   : truthy → sign = -1 (lower / subtract)
//    params   : tool-specific UI params, merged over tool.params defaults
//Returns a composite command { undo, redo, tilesTouched } or null if nothing
//changed / not ready / off-terrain.
ALand.runtime.tools.BrushEngine.prototype.applyStroke = function(opts){
  var director = this.director;
  if(!director._ready) return null;
  var tool = opts.tool, field = opts.field;
  if(!tool || !field) return null;
  var radius = opts.radius;
  if(!(radius > 0)) return null;

  var src = director.heightSource;
  var tileSize = src.tileSize;
  var tileMath = ALand.core.tileMath;
  var radiusSq = radius * radius;
  var worldX = opts.worldX, worldZ = opts.worldZ;

  var vRange = director.mapJson.bounds.verticalRange || [0, 1];

  //Merge tool defaults with caller-supplied params (caller wins).
  var params = {};
  if(tool.params) for(var dk in tool.params){ if(tool.params.hasOwnProperty(dk)) params[dk] = tool.params[dk]; }
  if(opts.params) for(var pk in opts.params){ if(opts.params.hasOwnProperty(pk)) params[pk] = opts.params[pk]; }

  //--- Pre-stroke LOD-0 snapshot window over the brush bbox -------------------
  var snapshot = this._buildSnapshot(field, worldX, worldZ, radius, tileSize, vRange);

  var stroke = {
    worldX: worldX, worldZ: worldZ,
    radius: radius, radiusSq: radiusSq,
    strength: opts.strength,
    sign: opts.invert ? -1 : 1,
    verticalOffset: vRange[0],
    verticalScale: vRange[1] - vRange[0],
    params: params,
    snapshot: snapshot,
    field: field.name
  };
  //Clone tool: a FROZEN, full-resolution copy of the source region (built once
  //per drag by the editor via buildCloneSource and passed in here), plus the
  //source anchor point. The kernel maps its footprint onto this snapshot, so
  //Clone copies real relief and never reads the live heightmap it's editing.
  stroke.cloneSource    = opts.cloneSource || null;
  stroke.sourceSnapshot = opts.cloneSourceSnapshot || null;
  //Brush-tip hardness (0 soft → 1 hard) from the selected tip; shapes the falloff.
  stroke.hardness = opts.hardness || 0;
  //Imported tip (BrushTip) for this stroke, if one is selected; overrides hardness.
  stroke.tip = opts.tip || null;
  if(typeof tool.prepare === 'function') tool.prepare(stroke);

  //--- Authoritative LOD-0 journal pass --------------------------------------
  //Record this stroke into the director's edit journal at LOD-0 granularity,
  //BEFORE the live paint loop runs (so any cached LOD-0 tile is still pristine
  //here and the journalled value matches what the loop will paint). The journal
  //is what makes edits survive streaming: tiles that aren't cached yet still get
  //the edit re-applied the moment they decode (TerrainDirector._applyHeightJournal-
  //ToTile). Height only — splat coherence is a separate field/seam. Returns a
  //_HeightJournalPatch (or null) added to the composite command for undo/redo.
  var journalPatch = (field.name === 'height')
    ? this._recordJournalLod0(field, tool, stroke, params, worldX, worldZ, radius, radiusSq, tileSize)
    : null;

  //--- Footprint traversal: every cached LOD tile under the brush -------------
  //Paint LOD 0 (the saved source) AND every coarser cached LOD that overlaps,
  //so the live render stays correct at every distance without a mip-regen step.
  //Each touched tile contributes one before/after patch to the composite command.
  var subPatches = [];
  var tilesTouched = 0;

  for(var lod = 0; lod <= src.maxLod; lod++){
    var lodWorldSize = tileSize * (1 << lod);
    var worldPerPixel = lodWorldSize / (tileSize - 1);

    var minTx = Math.floor((worldX - radius) / lodWorldSize);
    var maxTx = Math.floor((worldX + radius) / lodWorldSize);
    var minTy = Math.floor((worldZ - radius) / lodWorldSize);
    var maxTy = Math.floor((worldZ + radius) / lodWorldSize);

    for(var ty = minTy; ty <= maxTy; ty++){
      for(var tx = minTx; tx <= maxTx; tx++){
        var id = tileMath.tileId(lod, tx, ty);
        var tile = field.cache.get(id);
        if(!tile) continue;

        var originX = tx * lodWorldSize;
        var originZ = ty * lodWorldSize;

        var pxMin = Math.max(0, Math.floor((worldX - radius - originX) / worldPerPixel));
        var pxMax = Math.min(tileSize - 1, Math.ceil((worldX + radius - originX) / worldPerPixel));
        var pyMin = Math.max(0, Math.floor((worldZ - radius - originZ) / worldPerPixel));
        var pyMax = Math.min(tileSize - 1, Math.ceil((worldZ + radius - originZ) / worldPerPixel));
        if(pxMax < pxMin || pyMax < pyMin) continue;

        var bbox = {x: pxMin, y: pyMin, w: pxMax - pxMin + 1, h: pyMax - pyMin + 1};
        var before = field.copyRegion(tile, bbox);
        var dirty = false;

        for(var py = pyMin; py <= pyMax; py++){
          var pwz = originZ + py * worldPerPixel;
          var dz = pwz - worldZ;
          var dz2 = dz * dz;
          if(dz2 > radiusSq) continue;
          var rowBase = py * tileSize;
          for(var px = pxMin; px <= pxMax; px++){
            var pwx = originX + px * worldPerPixel;
            var dx = pwx - worldX;
            var d2 = dx * dx + dz2;
            if(d2 > radiusSq) continue;

            var i = rowBase + px;
            var falloff = ALand.runtime.tools.tipWeight(stroke, dx, dz, d2, radiusSq);
            var newVal = tool.value({
              current: field.read(tile, i),
              worldX: pwx, worldZ: pwz,
              falloff: falloff,
              strength: stroke.strength,
              sign: stroke.sign,
              params: params,
              stroke: stroke
            });
            if(newVal < 0) newVal = 0; else if(newVal > 1) newVal = 1;
            field.write(tile, i, newVal);
            dirty = true;
          }
        }

        if(!dirty) continue;
        var after = field.copyRegion(tile, bbox);
        tile.texture.needsUpdate = true;
        field.markModified(id, lod);
        director.worldAuthority.invalidateTile(lod, tx, ty, 'paint');
        subPatches.push(new ALand.runtime.tools._FieldTilePatch(field, director, tile, id, lod, tx, ty, bbox, before, after));
        tilesTouched++;
      }
    }
  }

  //The journal patch rides in the same composite so Ctrl-Z reverts both the
  //live tiles AND the journal (otherwise an undone hill would re-appear the next
  //time its tile streamed back in). It's pushed even if tilesTouched is 0 — the
  //journal can hold edits to LOD-0 tiles that aren't cached yet, which is exactly
  //the from-afar case this whole mechanism exists for.
  if(journalPatch) subPatches.push(journalPatch);
  if(subPatches.length === 0) return null;
  return new ALand.runtime.tools._CompositeCommand(subPatches, tilesTouched);
};

//Record the stroke into the director's LOD-0 edit journal. Mirrors the lod===0
//iteration of the footprint loop, but reads `current` from the pristine cached
//tile when present (this runs before the live loop writes) and falls back to the
//pre-stroke snapshot when the LOD-0 tile isn't streamed yet — so the journalled
//value is correct regardless of what's cached. Returns a _HeightJournalPatch
//capturing before/after for every touched LOD-0 texel, or null if none.
ALand.runtime.tools.BrushEngine.prototype._recordJournalLod0 = function(field, tool, stroke, params, worldX, worldZ, radius, radiusSq, tileSize){
  var director = this.director;
  var tileMath = ALand.core.tileMath;
  var snapshot = stroke.snapshot;
  var lodWorldSize = tileSize;                       //LOD 0
  var worldPerPixel = lodWorldSize / (tileSize - 1);

  var minTx = Math.floor((worldX - radius) / lodWorldSize);
  var maxTx = Math.floor((worldX + radius) / lodWorldSize);
  var minTy = Math.floor((worldZ - radius) / lodWorldSize);
  var maxTy = Math.floor((worldZ + radius) / lodWorldSize);

  var entries = [];
  for(var ty = minTy; ty <= maxTy; ty++){
    for(var tx = minTx; tx <= maxTx; tx++){
      var id = tileMath.tileId(0, tx, ty);
      var tile = field.cache.get(id);
      var originX = tx * lodWorldSize, originZ = ty * lodWorldSize;

      var pxMin = Math.max(0, Math.floor((worldX - radius - originX) / worldPerPixel));
      var pxMax = Math.min(tileSize - 1, Math.ceil((worldX + radius - originX) / worldPerPixel));
      var pyMin = Math.max(0, Math.floor((worldZ - radius - originZ) / worldPerPixel));
      var pyMax = Math.min(tileSize - 1, Math.ceil((worldZ + radius - originZ) / worldPerPixel));
      if(pxMax < pxMin || pyMax < pyMin) continue;

      for(var py = pyMin; py <= pyMax; py++){
        var pwz = originZ + py * worldPerPixel;
        var dz = pwz - worldZ, dz2 = dz * dz;
        if(dz2 > radiusSq) continue;
        for(var px = pxMin; px <= pxMax; px++){
          var pwx = originX + px * worldPerPixel;
          var dx = pwx - worldX, d2 = dx * dx + dz2;
          if(d2 > radiusSq) continue;

          var i = py * tileSize + px;
          var current = tile ? field.read(tile, i) : snapshot.sample(pwx, pwz);
          var falloff = ALand.runtime.tools.tipWeight(stroke, dx, dz, d2, radiusSq);
          var newVal = tool.value({
            current: current, worldX: pwx, worldZ: pwz,
            falloff: falloff, strength: stroke.strength, sign: stroke.sign,
            params: params, stroke: stroke
          });
          if(newVal < 0) newVal = 0; else if(newVal > 1) newVal = 1;

          //Store the DELTA this stroke applied. Additive sculpts (raise/lower/
          //noise/stamp/ridge) yield a base-independent delta, so it lands
          //correctly on the real LOD-0 tile whenever it streams in — even though
          //`current` here is only a coarse estimate when LOD 0 isn't cached yet.
          var delta = newVal - current;
          if(delta > -1e-7 && delta < 1e-7) continue;
          entries.push({id: id, x: tx, y: ty, texel: i, delta: delta});
          director.addHeightJournalDelta(id, tx, ty, i, tileSize, tileSize, delta);
          field.markModified(id, 0);
        }
      }
    }
  }

  if(entries.length === 0) return null;
  return new ALand.runtime.tools._HeightJournalPatch(director, tileSize, entries);
};

//Build a pre-stroke read window at LOD-0 resolution covering the brush bbox.
//Exposes sample(wx,wz) (nearest, edge-clamped) plus mean/min/max over the cells
//actually inside the brush circle. Cells with no cached LOD-0 tile are skipped
//for the aggregates and read back the nearest valid value via sample().
ALand.runtime.tools.BrushEngine.prototype._buildSnapshot = function(field, worldX, worldZ, radius, tileSize, vRange){
  var tileMath = ALand.core.tileMath;
  var step = tileSize / (tileSize - 1);           //LOD-0 world units per texel
  var originX = worldX - radius;
  var originZ = worldZ - radius;
  var gridW = Math.max(1, Math.ceil((2 * radius) / step) + 1);
  var grid = new Float32Array(gridW * gridW);
  var valid = new Uint8Array(gridW * gridW);

  var sum = 0, count = 0, mn = Infinity, mx = -Infinity;
  var radiusSq = radius * radius;
  for(var gz = 0; gz < gridW; gz++){
    var wz = originZ + gz * step;
    for(var gx = 0; gx < gridW; gx++){
      var wx = originX + gx * step;
      var tp = tileMath.worldToTile(wx, wz, 0, tileSize);
      var tile = field.cache.get(tileMath.tileId(0, tp.x, tp.y));
      var gi = gz * gridW + gx;
      if(!tile){ continue; }
      var b = tileMath.tileBounds(tp.x, tp.y, 0, tileSize);
      var u = (wx - b.minX) / (b.maxX - b.minX);
      var v = (wz - b.minZ) / (b.maxZ - b.minZ);
      var px = Math.min(tile.width - 1, Math.max(0, Math.round(u * (tile.width - 1))));
      var py = Math.min(tile.height - 1, Math.max(0, Math.round(v * (tile.height - 1))));
      var val = field.read(tile, py * tile.width + px);
      grid[gi] = val; valid[gi] = 1;
      var ddx = wx - worldX, ddz = wz - worldZ;
      if(ddx * ddx + ddz * ddz <= radiusSq){
        sum += val; count++;
        if(val < mn) mn = val;
        if(val > mx) mx = val;
      }
    }
  }

  var mean = count > 0 ? sum / count : 0;
  if(count === 0){ mn = 0; mx = 0; }

  return {
    worldPerPixel: step,
    mean: mean, min: mn, max: mx,
    //Nearest valid sample, edge-clamped. Falls back to mean for cells that had
    //no cached tile so neighbourhood maths never reads a spurious 0.
    sample: function(wx, wz){
      var gx = Math.round((wx - originX) / step);
      var gz = Math.round((wz - originZ) / step);
      if(gx < 0) gx = 0; else if(gx >= gridW) gx = gridW - 1;
      if(gz < 0) gz = 0; else if(gz >= gridW) gz = gridW - 1;
      var gi = gz * gridW + gx;
      return valid[gi] ? grid[gi] : mean;
    }
  };
};

//Build a FROZEN, bilinear, best-resolution sampler over a square region centred
//on (cx,cz) spanning ±(radius+pad). Reads the director's decoded heightfield ONCE
//(now, at call time) into a private grid, so the Clone tool copies a stable source
//even as the stroke edits live tiles — and bilinear interpolation gives smooth
//relief instead of the blocky near-constant that nearest-at-coarse-LOD produced.
//Grid dimension is capped (MAX_DIM) so a huge brush doesn't explode the sample
//count: the step grows instead, which is fine because a big brush copies big
//features. Returns { sample(wx,wz) → normalized [0,1] }. Editor calls this once
//per clone drag and hands the result back through opts.cloneSourceSnapshot.
ALand.runtime.tools.BrushEngine.prototype.buildCloneSource = function(cx, cz, radius){
  var director = this.director;
  var vRange = (director.mapJson && director.mapJson.bounds.verticalRange) || [0, 1];
  var span = (vRange[1] - vRange[0]) || 1;
  var pad = radius + 2;
  var MAX_DIM = 128;
  var step = Math.max(1, (2 * pad) / MAX_DIM);
  var n = Math.max(2, Math.ceil((2 * pad) / step) + 1);
  var originX = cx - pad, originZ = cz - pad;
  var grid = new Float32Array(n * n);
  for(var gz = 0; gz < n; gz++){
    var wz = originZ + gz * step;
    for(var gx = 0; gx < n; gx++){
      var wx = originX + gx * step;
      grid[gz * n + gx] = (director.getHeightAt(wx, wz) - vRange[0]) / span;
    }
  }
  return {
    sample: function(wx, wz){
      var fx = (wx - originX) / step, fz = (wz - originZ) / step;
      if(fx < 0) fx = 0; else if(fx > n - 1) fx = n - 1;
      if(fz < 0) fz = 0; else if(fz > n - 1) fz = n - 1;
      var x0 = Math.floor(fx), z0 = Math.floor(fz);
      var x1 = x0 < n - 1 ? x0 + 1 : x0, z1 = z0 < n - 1 ? z0 + 1 : z0;
      var tx = fx - x0, tz = fz - z0;
      var a = grid[z0 * n + x0], b = grid[z0 * n + x1];
      var c = grid[z1 * n + x0], d = grid[z1 * n + x1];
      return a * (1 - tx) * (1 - tz) + b * tx * (1 - tz) +
             c * (1 - tx) * tz       + d * tx * tz;
    }
  };
};

//--- internal command types ---------------------------------------------------

//One tile's before/after patch. Acts as the PaintCommand "image" (writeRegion)
//and re-fires the live-update side effects on undo/redo so save state and
//subscribers stay consistent with what's on screen.
ALand.runtime.tools._FieldTilePatch = function(field, director, tile, id, lod, x, y, bbox, before, after){
  this.field = field; this.director = director; this.tile = tile;
  this.id = id; this.lod = lod; this.x = x; this.y = y;
  this.bbox = bbox; this.before = before; this.after = after;
};
ALand.runtime.tools._FieldTilePatch.prototype._apply = function(pixels){
  this.field.writeRegion(this.tile, this.bbox, pixels);   //sets needsUpdate
  this.field.markModified(this.id, this.lod);
  this.director.worldAuthority.invalidateTile(this.lod, this.x, this.y, 'paint');
};
ALand.runtime.tools._FieldTilePatch.prototype.undo = function(){ this._apply(this.before); };
ALand.runtime.tools._FieldTilePatch.prototype.redo = function(){ this._apply(this.after); };

//One stroke's contribution to the LOD-0 edit journal. Undo/redo only mutate the
//journal Map (the source of truth for tiles that stream in LATER); the live,
//currently-cached tiles are reverted exactly by the sibling _FieldTilePatches in
//the same composite. So after Ctrl-Z a hill vanishes from the visible mesh (tile
//patches) AND won't resurrect when its tile re-streams (this patch).
ALand.runtime.tools._HeightJournalPatch = function(director, tileSize, entries){
  this.director = director; this.tileSize = tileSize; this.entries = entries;
};
ALand.runtime.tools._HeightJournalPatch.prototype._apply = function(sign){
  var d = this.director, ts = this.tileSize, e = this.entries;
  for(var k = 0; k < e.length; k++){
    var en = e[k];
    d.addHeightJournalDelta(en.id, en.x, en.y, en.texel, ts, ts, en.delta * sign);
  }
};
//Undo subtracts this stroke's deltas back out of the journal; redo adds them in.
ALand.runtime.tools._HeightJournalPatch.prototype.undo = function(){ this._apply(-1); };
ALand.runtime.tools._HeightJournalPatch.prototype.redo = function(){ this._apply(1); };

//A stroke can touch several tiles across LODs; the editor's history sees them as
//one undoable unit.
ALand.runtime.tools._CompositeCommand = function(patches, tilesTouched){
  this.patches = patches;
  this.tilesTouched = tilesTouched;
};
ALand.runtime.tools._CompositeCommand.prototype.undo = function(){
  for(var i = 0; i < this.patches.length; i++) this.patches[i].undo();
};
ALand.runtime.tools._CompositeCommand.prototype.redo = function(){
  for(var i = 0; i < this.patches.length; i++) this.patches[i].redo();
};

//BrushTip — an IMPORTED brush tip as a per-pixel weight field.
//
//A procedural tip is just a falloff curve (see BrushEngine.brushFalloff). An
//imported tip is an image: a Float32 grid in [0,1] where the value IS the brush
//weight at that spot (1 = full deposit, 0 = no touch). This factory wraps a decoded
//grid in a sampler the engine can ask "what's the weight at this brush-local point?"
//exactly where it would otherwise call brushFalloff — so any tool gets shaped tips
//for free, with zero kernel changes.
//
//The editor decodes the tip PNG (24-bit RGB-packed OR 8-bit grey — the same unpack
//handles both, since R=G=B packs to V/16777215 == R/255) into `data` and calls this
//once, then hands the result to the engine via opts.tip. The runtime never touches
//the DOM; decoding lives on the editor side, like the clone snapshot.
//
//  spec = { data:Float32Array, width, height, rotation? }   rotation in radians (def 0)
//
//Brush-local coords arrive as (dx,dz) world offsets from the brush centre; we
//normalize by radius to the tip's [-1,1] square, rotate, then bilinear-sample.
//Anything outside the square reads 0 (the engine's circular footprint already clips
//the corners, so authored tips just fade before the rim).

ALand.runtime.tools = ALand.runtime.tools || {};

ALand.runtime.tools.BrushTip = function(spec){
  var data = spec.data, W = spec.width, H = spec.height;
  var rot = spec.rotation || 0;
  var cosR = Math.cos(rot), sinR = Math.sin(rot);

  return {
    width: W, height: H, rotation: rot,
    //Weight [0,1] at a point (dx,dz) world-offset from the brush centre, for a brush
    //of the given radius. 0 outside the tip square.
    weight: function(dx, dz, radius){
      if(!(radius > 0)) return 0;
      //Normalize to the tip's [-1,1] square, then rotate about centre.
      var nx = dx / radius, nz = dz / radius;
      var rx = nx * cosR - nz * sinR;
      var rz = nx * sinR + nz * cosR;
      if(rx < -1 || rx > 1 || rz < -1 || rz > 1) return 0;
      //[-1,1] → texel space [0,W-1]/[0,H-1]. +z maps downward in image rows.
      var fx = (rx * 0.5 + 0.5) * (W - 1);
      var fz = (rz * 0.5 + 0.5) * (H - 1);
      var x0 = Math.floor(fx), z0 = Math.floor(fz);
      var x1 = x0 < W - 1 ? x0 + 1 : x0, z1 = z0 < H - 1 ? z0 + 1 : z0;
      var tx = fx - x0, tz = fz - z0;
      var a = data[z0 * W + x0], b = data[z0 * W + x1];
      var c = data[z1 * W + x0], d = data[z1 * W + x1];
      return a * (1 - tx) * (1 - tz) + b * tx * (1 - tz) +
             c * (1 - tx) * tz       + d * tx * tz;
    }
  };
};

//Decode an RGBA byte buffer (canvas getImageData order) into a Float32 weight grid.
//The SAME 24-bit unpack serves 8-bit grey tips too (R=G=B → V/16777215 == R/255),
//so callers never branch on bit depth. Pure: no DOM, so it's unit-testable.
ALand.runtime.tools.decodeTipRGBA = function(rgba, width, height){
  var n = width * height;
  var out = new Float32Array(n);
  for(var i = 0; i < n; i++){
    var j = i * 4;
    var V = rgba[j] * 65536 + rgba[j + 1] * 256 + rgba[j + 2];
    out[i] = V / 16777215;
  }
  return out;
};

//HeightField — the BrushEngine's adapter for editing the heightmap.
//
//A "field" is the thing a brush edits. It hides the data-type specifics (scalar
//float vs RGBA splat channel) behind a small read/write/copy surface so the
//engine's footprint traversal, snapshot, falloff, and undo capture are written
//once and shared by every tool. HeightField edits the per-tile Float32 height
//array (normalized [0,1]); SplatField (separate file) edits one channel of an
//RGBA splat tile through the same interface.
//
//Pixel index convention matches the rest of the runtime: i = py * tile.width + px,
//edge-aligned bake (pixel 0 on the tile's min edge, pixel N-1 on the max edge).

ALand.runtime = ALand.runtime || {};
ALand.runtime.tools = ALand.runtime.tools || {};

ALand.runtime.tools.HeightField = function(director){
  this.director = director;
  this.name = 'height';
  this.cache = director.heightCache;
  //Components per pixel in the raw data buffer (1 float for height). The engine
  //uses this to size before/after undo patches.
  this.components = 1;
};

//Scalar [0,1] at pixel i. Heights are already stored normalized.
ALand.runtime.tools.HeightField.prototype.read = function(tile, i){
  return tile.data[i];
};

//Write a normalized [0,1] scalar at pixel i. The engine has already clamped.
ALand.runtime.tools.HeightField.prototype.write = function(tile, i, value){
  tile.data[i] = value;
};

//Copy the raw data for a pixel-space bbox into a fresh typed array (for the
//PaintCommand before/after snapshots). Row-major, `components` values per pixel.
ALand.runtime.tools.HeightField.prototype.copyRegion = function(tile, bbox){
  var out = new Float32Array(bbox.w * bbox.h);
  var data = tile.data, W = tile.width, k = 0;
  for(var py = bbox.y; py < bbox.y + bbox.h; py++){
    var row = py * W;
    for(var px = bbox.x; px < bbox.x + bbox.w; px++) out[k++] = data[row + px];
  }
  return out;
};

//Restore a bbox from a snapshot (undo/redo). Inverse of copyRegion.
ALand.runtime.tools.HeightField.prototype.writeRegion = function(tile, bbox, pixels){
  var data = tile.data, W = tile.width, k = 0;
  for(var py = bbox.y; py < bbox.y + bbox.h; py++){
    var row = py * W;
    for(var px = bbox.x; px < bbox.x + bbox.w; px++) data[row + px] = pixels[k++];
  }
  tile.texture.needsUpdate = true;
};

//Track a LOD-0 tile as modified-since-save. Higher LODs are painted live for
//immediate visual feedback but are derived — only LOD 0 is the saved source.
ALand.runtime.tools.HeightField.prototype.markModified = function(tileId, lod){
  if(lod === 0) this.director._modifiedHeightTiles.add(tileId);
};

//SplatField — the BrushEngine's adapter for painting material weights.
//
//Same read/write/copy interface as HeightField, but the datum is one channel of
//an RGBA splat tile (each channel = one material layer's weight). A SplatField is
//constructed for a specific channel (0=R … 3=A); the bridge picks the channel
//from the active material before each stroke. Writing renormalizes the other
//three channels so the four sum to 255 — painting a material "up" pushes the
//others "down", which is the intuitive bucket/brush behaviour.
//
//OPEN SEAM (the genuinely hard part the BrushEngine can't paper over):
//SplatmapDecoder uploads the PNG straight to the GPU as an ImageBitmap and keeps
//NO CPU copy (tile.data === null), because a 2D-canvas readback would premultiply
//and destroy RGB wherever alpha === 0 — exactly the case splatmaps hit. To edit
//splat on the CPU we need the raw bytes back. The correct route is a one-time GPU
//readback per tile on first edit (copy the texture into a RenderTarget and
//gl.readPixels through the live renderer), cached onto tile.data. That needs the
//renderer handle threaded in from land-terrain.js. Until that lands, ensureData()
//throws a clear error instead of silently corrupting a map. HeightField is fully
//wired; this file makes the field abstraction real and ready for that pass.

ALand.runtime = ALand.runtime || {};
ALand.runtime.tools = ALand.runtime.tools || {};

ALand.runtime.tools.SplatField = function(director, channel){
  this.director = director;
  this.name = 'splat';
  this.cache = director.splatCache;
  this.components = 4;
  this.channel = channel | 0;        //0=R 1=G 2=B 3=A
};

//Ensure tile.data (Uint8 RGBA) exists. See the OPEN SEAM note above.
ALand.runtime.tools.SplatField.prototype.ensureData = function(tile){
  if(tile.data) return tile.data;
  throw new Error('a-land: SplatField needs CPU splat pixels (tile.data); ' +
    'GPU readback on first edit is not wired yet — see SplatField.js OPEN SEAM.');
};

ALand.runtime.tools.SplatField.prototype.read = function(tile, i){
  var data = this.ensureData(tile);
  return data[i * 4 + this.channel] / 255;
};

ALand.runtime.tools.SplatField.prototype.write = function(tile, i, value){
  var data = this.ensureData(tile);
  var o = i * 4, ch = this.channel;
  var v = Math.round(value * 255);
  if(v < 0) v = 0; else if(v > 255) v = 255;
  //Renormalize the other three channels to fill the remaining (255 - v).
  var others = 0;
  for(var c = 0; c < 4; c++) if(c !== ch) others += data[o + c];
  data[o + ch] = v;
  var remain = 255 - v;
  if(others > 0){
    var scale = remain / others;
    for(var c2 = 0; c2 < 4; c2++) if(c2 !== ch) data[o + c2] = Math.round(data[o + c2] * scale);
  }
};

ALand.runtime.tools.SplatField.prototype.copyRegion = function(tile, bbox){
  var data = this.ensureData(tile), W = tile.width;
  var out = new Uint8Array(bbox.w * bbox.h * 4), k = 0;
  for(var py = bbox.y; py < bbox.y + bbox.h; py++){
    var row = py * W * 4;
    for(var px = bbox.x; px < bbox.x + bbox.w; px++){
      var o = row + px * 4;
      out[k++] = data[o]; out[k++] = data[o + 1]; out[k++] = data[o + 2]; out[k++] = data[o + 3];
    }
  }
  return out;
};

ALand.runtime.tools.SplatField.prototype.writeRegion = function(tile, bbox, pixels){
  var data = this.ensureData(tile), W = tile.width, k = 0;
  for(var py = bbox.y; py < bbox.y + bbox.h; py++){
    var row = py * W * 4;
    for(var px = bbox.x; px < bbox.x + bbox.w; px++){
      var o = row + px * 4;
      data[o] = pixels[k++]; data[o + 1] = pixels[k++]; data[o + 2] = pixels[k++]; data[o + 3] = pixels[k++];
    }
  }
  tile.texture.needsUpdate = true;
};

ALand.runtime.tools.SplatField.prototype.markModified = function(tileId, lod){
  if(lod === 0){
    if(!this.director._modifiedSplatTiles) this.director._modifiedSplatTiles = new Set();
    this.director._modifiedSplatTiles.add(tileId);
  }
};

//Erode — a single-pass thermal-erosion approximation.
//
//Thermal erosion models the talus (rest-angle) process: material sitting on a
//slope steeper than the talus angle is unstable and migrates downhill until the
//slope reaches the rest angle. This kernel approximates one application of that
//process per brush stamp.
//
//Per-pixel algorithm:
//  1. Sample the 4 cardinal neighbours from the pre-stroke snapshot.
//  2. Find the lowest neighbour value `lo`.
//  3. Compute slope = current - lo.  If slope <= talus, the pixel is within the
//     rest angle — leave it untouched.
//  4. Otherwise: excess = slope - talus;
//               move    = excess * params.sediment * strength * falloff * sign
//     Positive sign (normal): erode the high side → newHeight = current - move.
//     Negative sign (Shift):  deposit / raise     → newHeight = current + move.
//  5. Clamp result to [lo, 1] so no single step undershoots the lowest neighbour.
//
//Contract reminders (see BrushEngine.js + registry.js):
//  * value() must return an ABSOLUTE normalized height in [0,1]; engine clamps.
//  * All neighbour reads via ctx.stroke.snapshot.sample(wx, wz) — NEVER live tiles.
//  * prepare(stroke) runs ONCE per stroke; cache anything stroke-global here.
//  * No I/O, no texture.needsUpdate, no history — the engine owns all that.

ALand.runtime.tools = ALand.runtime.tools || {};
(function(){
  ALand.runtime.tools.registry.register({
    id: 'erode',
    label: 'Erode',

    //talus    — minimum slope (normalized-height delta to lowest neighbour over
    //           the sampling distance) below which no material moves; the
    //           dead-band / rest-angle threshold.
    //sediment — fraction of the excess slope moved per application [0..1].
    params: { talus: 0.0025, sediment: 0.5 },

    //Sampling distance. Reading neighbours one LOD-0 texel (~1 m) apart makes the
    //slope vanish on anything but a near-cliff, so erode did nothing. Sample at a
    //fraction of the brush radius instead (feature scale, floored at one texel) so
    //the kernel sees the real grade under the brush.
    prepare: function(stroke){
      stroke.step = Math.max(stroke.snapshot.worldPerPixel, stroke.radius * 0.12);
    },

    value: function(ctx){
      var s   = ctx.stroke.snapshot;
      var st  = ctx.stroke.step;
      var x   = ctx.worldX,  z   = ctx.worldZ;
      var cur = ctx.current;

      //Sample the 4 cardinal neighbours from the frozen pre-stroke snapshot.
      var n0 = s.sample(x - st, z);
      var n1 = s.sample(x + st, z);
      var n2 = s.sample(x, z - st);
      var n3 = s.sample(x, z + st);

      //Lowest neighbour value — the downhill reference for slope computation.
      var lo = n0;
      if(n1 < lo) lo = n1;
      if(n2 < lo) lo = n2;
      if(n3 < lo) lo = n3;

      var slope  = cur - lo;
      var talus  = ctx.params.talus;

      //Within rest angle — nothing erodes.
      if(slope <= talus) return cur;

      //Excess slope above the talus threshold, scaled by sediment + brush weight.
      var excess = slope - talus;
      var move   = excess * ctx.params.sediment * ctx.strength * ctx.falloff;

      //sign: +1 → erode (lower peak), -1 → deposit (raise toward current from lo).
      var newHeight = cur - move * ctx.sign;

      //Never overshoot below the lowest neighbour in one step (stability guard).
      if(newHeight < lo) newHeight = lo;

      return newHeight;
    }
  });
})();

//Flatten — the canonical AGGREGATE tool. Copy this shape for any tool that needs
//a value computed once over the whole brush footprint before per-pixel work
//(level/plateau tools, stamp anchoring, …).
//
//The plateau target is decided ONCE in prepare(stroke) and stashed on the stroke,
//so every pixel eases toward the same level (computing it per-pixel from live data
//would drift as the stroke writes). Two modes:
//  'mean'   — flatten toward the average height under the brush (snapshot.mean);
//  'center' — flatten toward the height at the brush centre (snapshot.sample).
//The editor may also pass an explicit params.level in [0,1] to target an absolute
//height; that wins when provided.

ALand.runtime.tools = ALand.runtime.tools || {};
(function(){
  ALand.runtime.tools.registry.register({
    id: 'flatten',
    label: 'Flatten',
    params: { mode: 'mean' },
    prepare: function(stroke){
      if(typeof stroke.params.level === 'number'){
        stroke.target = stroke.params.level;
      } else if(stroke.params.mode === 'center'){
        stroke.target = stroke.snapshot.sample(stroke.worldX, stroke.worldZ);
      } else {
        stroke.target = stroke.snapshot.mean;
      }
    },
    value: function(ctx){
      var w = ctx.strength * ctx.falloff;
      return ctx.current + (ctx.stroke.target - ctx.current) * w;
    }
  });
})();

//Lower — pointwise, the exact mirror of raise. Kept as its own tool so the
//palette has an explicit Lower button (and so Shift on Lower raises, etc.). The
//only difference from raise is the built-in negative sign.

ALand.runtime.tools = ALand.runtime.tools || {};
(function(){
  ALand.runtime.tools.registry.register({
    id: 'lower',
    label: 'Lower',
    params: { rate: 0.02 },
    value: function(ctx){
      return ctx.current - ctx.sign * ctx.strength * ctx.params.rate * ctx.falloff;
    }
  });
})();

//Noise — POINTWISE fBm terrain roughening brush.
//
//Adds fractal Brownian motion (fBm) value-noise relief under the brush. The
//noise is sampled in world space so painting the same spot twice always reads
//the same value (deterministic; no Math.random). Use it to roughen flat areas,
//break up artificial-looking slopes, or lay in fine highland texture.
//
//KERNEL CONTRACT (see registry.js / BrushEngine.js):
//  value(ctx) returns the ABSOLUTE new normalized height in [0,1]; the engine
//  clamps. ctx = { current, worldX, worldZ, falloff, strength, sign, params,
//  stroke }. strength and falloff are both in [0,1]. sign is +1 normally, -1
//  when the user inverts (Shift) — inverted noise smooths by subtracting the
//  same bumps it would add, which is a useful anti-noise direction.
//
//PARAMS:
//  frequency  — noise cells per 256 world units at the base octave. Higher
//               values produce finer, tighter grain. Default 12.
//  octaves    — fBm layers to sum (1..8). Each layer doubles frequency and
//               halves amplitude. Default 4.
//  seed       — integer seed that shifts the hash domain so different seeds
//               produce different noise fields over the same terrain. Default
//               1024.
//
//AMPLITUDE:
//  AMP = 0.05 (normalized). At full strength + full falloff, the centre of a
//  dab moves by up to ±0.05 of the vertical range. For a 220 m range that is
//  ±11 m — enough to roughen without blowing out elevations.

ALand.runtime.tools = ALand.runtime.tools || {};
(function(){

  //Smoothstep fade — identical polynomial used by the brush engine for falloff,
  //applied here to the fractional noise coordinates so the value-noise has no
  //visible lattice seams.
  function fade(t){
    return t * t * (3 - 2 * t);
  }

  //Deterministic integer hash for one 2-D lattice corner.
  //  ix, iz : integer lattice coordinates (may be negative)
  //  seed   : integer seed from params
  //Returns a float in [0, 1].
  //
  //Mixing strategy: combine the three integers with multiply-xor-shift steps
  //that avalanche bits well at low cost. All arithmetic is done in 32-bit
  //unsigned space via |0 truncation + >>>0 (unsigned right-shift) to keep
  //JavaScript from promoting to float64 and breaking the integer pattern.
  function hash2(ix, iz, seed){
    //Fold inputs into a single 32-bit unsigned accumulator.
    var h = (Math.imul(ix, 73856093) ^ Math.imul(iz, 19349663) ^ Math.imul(seed, 83492791)) >>> 0;
    //Two rounds of xor-shift mixing to spread the bits.
    h = (h ^ (h >>> 16)) >>> 0;
    h = Math.imul(h, 0x45d9f3b) >>> 0;
    h = (h ^ (h >>> 16)) >>> 0;
    //Normalize to [0, 1].
    return h / 0xFFFFFFFF;
  }

  //Single-octave 2-D value noise at fractional coordinates (fx, fz).
  //  ix0/iz0 : integer lattice base (floor of fx/fz)
  //  ux/uz   : fractional parts in [0,1]
  //Bilinearly interpolates the four surrounding lattice corner hashes with a
  //smoothstep fade so the field is C1 continuous (no kinks at cell edges).
  function valueNoise(ix0, iz0, ux, uz, seed){
    var ix1 = ix0 + 1;
    var iz1 = iz0 + 1;
    var sx = fade(ux);
    var sz = fade(uz);
    var v00 = hash2(ix0, iz0, seed);
    var v10 = hash2(ix1, iz0, seed);
    var v01 = hash2(ix0, iz1, seed);
    var v11 = hash2(ix1, iz1, seed);
    //Bilinear interpolation: mix along X at each Z row, then mix along Z.
    var vz0 = v00 + sx * (v10 - v00);
    var vz1 = v01 + sx * (v11 - v01);
    return vz0 + sz * (vz1 - vz0);
  }

  //Full-amplitude normalization factor for fBm with `octaves` layers each at
  //half the previous amplitude: sum of 1 + 0.5 + 0.25 + … = 2*(1 - 0.5^n).
  //Dividing by this keeps the raw fBm output in [0, 1] regardless of octave
  //count, then we re-centre to [-1, 1] in value().
  function maxAmplitude(octaves){
    var s = 0, a = 1;
    for(var i = 0; i < octaves; i++){ s += a; a *= 0.5; }
    return s;
  }

  //Maximum amplitude scalar applied before adding to current height.
  //0.05 of the normalized range is enough for pleasant roughening without
  //extreme cliffs at full strength. The UI strength param scales this further.
  var AMP = 0.05;

  ALand.runtime.tools.registry.register({
    id: 'noise',
    label: 'Noise',

    params: {
      frequency: 12,    //noise cells per 256 world units (higher = finer grain)
      octaves:   4,     //fBm layers 1..8
      seed:      1024   //integer hash domain seed
    },

    value: function(ctx){
      var p          = ctx.params;
      var octaves    = Math.max(1, Math.min(8, p.octaves | 0));
      var seed       = p.seed | 0;
      //cellsPerUnit: how many lattice cells span one world unit.
      //frequency=12 + scale=256 means 12 cells per 256 units = 0.046875 c/wu.
      var cellsPerUnit = p.frequency / 256.0;

      //fBm summation: accumulate octaves at doubling frequency, halving amplitude.
      var wx = ctx.worldX * cellsPerUnit;
      var wz = ctx.worldZ * cellsPerUnit;
      var value = 0;
      var amplitude = 1;
      var freq = 1;
      for(var o = 0; o < octaves; o++){
        var fx = wx * freq;
        var fz = wz * freq;
        //Integer lattice base and fractional offsets.
        var ix0 = Math.floor(fx);
        var iz0 = Math.floor(fz);
        var ux  = fx - ix0;
        var uz  = fz - iz0;
        value += valueNoise(ix0, iz0, ux, uz, seed + o * 127) * amplitude;
        freq      *= 2;
        amplitude *= 0.5;
      }

      //Normalize to [0,1] then re-centre to [-1, 1] so noise raises AND lowers.
      var normalized = value / maxAmplitude(octaves);  //[0,1]
      var centred    = normalized * 2 - 1;             //[-1,1]

      //Apply: additive delta weighted by strength, falloff, and AMP.
      //sign flips to -1 on Shift so the same noise subtracts bumps (smoothing).
      return ctx.current + ctx.sign * centred * ctx.strength * ctx.falloff * AMP;
    }
  });

})();

//Raise — the canonical POINTWISE tool. Copy this file's shape for any tool whose
//new value depends only on the current pixel (lower, noise, …).
//
//KERNEL CONTRACT (see registry.js / BrushEngine.js):
//  value(ctx) returns the ABSOLUTE new normalized height in [0,1]; the engine
//  clamps. ctx = { current, worldX, worldZ, falloff, strength, sign, params,
//  stroke }. Multiply your effect by ctx.falloff (soft brush edge) and by
//  ctx.strength (the UI strength, already normalized). ctx.sign is +1, or -1 when
//  the user inverts (Shift) — so the very same kernel lowers when inverted.
//
//`rate` is the height added at full strength + full falloff for one application,
//in normalized units (1.0 = the whole vertical range). 0.02 of a 220m range ≈
//4.4m at the brush centre.

ALand.runtime.tools = ALand.runtime.tools || {};
(function(){
  ALand.runtime.tools.registry.register({
    id: 'raise',
    label: 'Raise',
    params: { rate: 0.02 },
    value: function(ctx){
      return ctx.current + ctx.sign * ctx.strength * ctx.params.rate * ctx.falloff;
    }
  });
})();

//Ridge — a NEIGHBOURHOOD tool that sharpens ridgelines and creases.
//
//Intent: the opposite of Smooth. Where Smooth eases each pixel toward its
//neighbours, Ridge accentuates the medium-scale crests and gullies under the
//brush — peaks get peakier, valleys deeper, crease lines crisper.
//
//Algorithm (per pixel) — a band-pass, NOT a raw unsharp mask:
//  meanNarrow = averaged ring at ~0.10·radius   (keeps medium ridge structure)
//  meanWide   = averaged ring at ~0.32·radius   (removes it)
//  ridge      = meanNarrow - meanWide           (the crest/gully signal)
//  newHeight  = current + sign * ridge * sharpness * strength * falloff
//
//Why two AVERAGED rings instead of the textbook `current - 4neighbourMean`:
//that classic form amplifies the highest frequency hardest, so a single noisy
//texel diverges from its neighbours, gets amplified, diverges more — and across
//a drag's repeated dabs it explodes into 1-texel needles (the spikes we saw).
//Here both terms are means, so the ridge signal carries NO texel-frequency
//content; we add a smooth medium-scale bump onto `current` and never feed
//single-texel noise back into itself. A per-dab cap is a final safety belt.
//
//KERNEL CONTRACT REMINDERS (see registry.js / BrushEngine.js):
//  - value(ctx) returns an ABSOLUTE normalized height in [0,1]; engine clamps.
//  - Neighbour reads come from ctx.stroke.snapshot.sample(), NOT live tiles.
//  - snapshot.worldPerPixel is one LOD-0 texel in world units.
//  - prepare(stroke) caches stroke-global values; value() must stay cheap.
//  - ctx.sign is +1 normally, -1 when user holds Shift (inverts ridge → soften crease).
//  - Multiply effect by ctx.falloff and ctx.strength.
//  - NEVER touch tiles, textures, history, director, or other files.

ALand.runtime.tools = ALand.runtime.tools || {};
(function(){

  //Max height a single dab may move one pixel, normalized [0,1]. ~2.2 m over a
  //220 m range — enough to feel, small enough that no plausible drag can run away.
  var DAB_CAP = 0.01;

  ALand.runtime.tools.registry.register({
    id: 'ridge',
    label: 'Ridge',
    params: { sharpness: 0.7 },

    //Two sampling radii (world units) define the band-pass. Both are floored at
    //a texel so a tiny brush still has a valid stencil; otherwise they scale with
    //the brush, so Ridge sharpens at the FEATURE scale you're painting at rather
    //than the 1-texel scale (which is what produced noise).
    prepare: function(stroke){
      var wpp = stroke.snapshot.worldPerPixel;
      stroke.stepNarrow = Math.max(wpp,     stroke.radius * 0.10);
      stroke.stepWide   = Math.max(wpp * 2, stroke.radius * 0.32);
    },

    value: function(ctx){
      var s  = ctx.stroke.snapshot;
      var x  = ctx.worldX, z = ctx.worldZ;
      var sn = ctx.stroke.stepNarrow, sw = ctx.stroke.stepWide;

      //Averaged 4-sample rings at the two scales. Averaging filters out the
      //texel-frequency noise that the old form amplified.
      var meanNarrow = (
        s.sample(x - sn, z) + s.sample(x + sn, z) +
        s.sample(x, z - sn) + s.sample(x, z + sn)
      ) * 0.25;
      var meanWide = (
        s.sample(x - sw, z) + s.sample(x + sw, z) +
        s.sample(x, z - sw) + s.sample(x, z + sw)
      ) * 0.25;

      //Band-pass ridge signal: positive on crestlines, negative in gullies.
      var ridge = meanNarrow - meanWide;

      var delta = ctx.sign * ridge * ctx.params.sharpness * ctx.strength * ctx.falloff;
      if(delta >  DAB_CAP) delta =  DAB_CAP;
      else if(delta < -DAB_CAP) delta = -DAB_CAP;

      return ctx.current + delta;
    }
  });
})();

//Smooth — the canonical NEIGHBOURHOOD tool. Copy this shape for any tool that
//reads nearby terrain (erode, sharpen, …).
//
//Neighbours MUST be read from ctx.stroke.snapshot (the pre-stroke, LOD-0-res copy
//of the brush area), never from the live tile — otherwise pixels painted earlier
//in the same stroke bias the ones painted later. snapshot.sample(worldX, worldZ)
//returns the pre-stroke normalized height at any world point; snapshot.worldPerPixel
//is one LOD-0 texel in world units, the natural neighbour spacing.
//
//"Iterations" (params.passes, 1..32) are REAL diffusion passes: prepare() bakes a
//private grid over the brush bbox from the snapshot, then runs `passes` 3x3 box
//blurs (ping-pong buffers). One pass = a 1-texel blur; N passes spread the
//smoothing ~N texels wide, the iterative-relaxation way (each pass feeds the next),
//which a single wider kernel can't match. value() just bilinear-samples that baked
//field and eases `current` toward it by strength*falloff — so strength controls how
//FAR toward smooth, passes controls how WIDE the smoothing reaches.

ALand.runtime.tools = ALand.runtime.tools || {};
(function(){
  var MAX_DIM = 96;   //cap the baked grid so a huge brush can't explode the blur cost

  ALand.runtime.tools.registry.register({
    id: 'smooth',
    label: 'Smooth',
    params: { passes: 4 },

    //Bake the multi-pass blurred field once per stroke. The grid spans the brush
    //bbox at (capped) LOD-0 resolution; cells come from the pre-stroke snapshot so
    //the result is stable regardless of paint order.
    prepare: function(stroke){
      var radius = stroke.radius;
      var snap = stroke.snapshot;
      var step = snap.worldPerPixel;
      //Grid covers [-radius,+radius] on each axis; clamp the dimension to MAX_DIM
      //(step grows to compensate — a big brush smooths big features, so that's fine).
      var span = 2 * radius;
      var n = Math.ceil(span / step) + 1;
      if(n < 2) n = 2;
      if(n > MAX_DIM){ n = MAX_DIM; step = span / (n - 1); }
      var originX = stroke.worldX - radius;
      var originZ = stroke.worldZ - radius;

      var a = new Float32Array(n * n);
      var b = new Float32Array(n * n);
      for(var gz = 0; gz < n; gz++){
        var wz = originZ + gz * step;
        for(var gx = 0; gx < n; gx++){
          a[gz * n + gx] = snap.sample(originX + gx * step, wz);
        }
      }

      //`passes` 3x3 box blurs, edge-clamped, ping-ponging a→b→a…
      var passes = Math.max(1, Math.min(32, Math.round((stroke.params && stroke.params.passes) || 4)));
      var srcG = a, dstG = b;
      for(var p = 0; p < passes; p++){
        for(var z = 0; z < n; z++){
          var z0 = z > 0 ? z - 1 : 0, z1 = z < n - 1 ? z + 1 : n - 1;
          for(var x = 0; x < n; x++){
            var x0 = x > 0 ? x - 1 : 0, x1 = x < n - 1 ? x + 1 : n - 1;
            dstG[z * n + x] = (
              srcG[z0 * n + x0] + srcG[z0 * n + x] + srcG[z0 * n + x1] +
              srcG[z  * n + x0] + srcG[z  * n + x] + srcG[z  * n + x1] +
              srcG[z1 * n + x0] + srcG[z1 * n + x] + srcG[z1 * n + x1]
            ) / 9;
          }
        }
        var t = srcG; srcG = dstG; dstG = t;
      }

      //Stash a bilinear sampler over the baked field for value().
      stroke.smoothGrid = srcG;
      stroke.smoothN = n;
      stroke.smoothStep = step;
      stroke.smoothOriginX = originX;
      stroke.smoothOriginZ = originZ;
    },

    value: function(ctx){
      var stroke = ctx.stroke;
      var g = stroke.smoothGrid, n = stroke.smoothN, st = stroke.smoothStep;
      var fx = (ctx.worldX - stroke.smoothOriginX) / st;
      var fz = (ctx.worldZ - stroke.smoothOriginZ) / st;
      if(fx < 0) fx = 0; else if(fx > n - 1) fx = n - 1;
      if(fz < 0) fz = 0; else if(fz > n - 1) fz = n - 1;
      var x0 = Math.floor(fx), z0 = Math.floor(fz);
      var x1 = x0 < n - 1 ? x0 + 1 : x0, z1 = z0 < n - 1 ? z0 + 1 : z0;
      var tx = fx - x0, tz = fz - z0;
      var s0 = g[z0 * n + x0], s1 = g[z0 * n + x1];
      var s2 = g[z1 * n + x0], s3 = g[z1 * n + x1];
      var smoothed = s0 * (1 - tx) * (1 - tz) + s1 * tx * (1 - tz) +
                     s2 * (1 - tx) * tz       + s3 * tx * tz;

      var w = ctx.strength * ctx.falloff;
      return ctx.current + (smoothed - ctx.current) * w;   //ease toward the smoothed field
    }
  });
})();

//Stamp (Clone) — POINTWISE tool that copies terrain from one place to another,
//like a clone-stamp. You Shift-click to set a SOURCE point, then drag to lay down
//a copy of the terrain AROUND that point — its relief, bumps and detail, not just
//its average height.
//
//Model (non-aligned): the source is the fixed neighbourhood around the Shift-
//clicked point S. Each dab maps the brush footprint 1:1 onto S's neighbourhood —
//the pixel under the brush CENTRE takes S's height, pixels toward the rim take
//S±offset — so every dab stamps a copy of S's surroundings wherever you paint.
//Shift-click again to move S; switching tools clears it.
//
//Source data comes from a FROZEN, full-resolution snapshot the editor builds once
//per drag (BrushEngine.buildCloneSource) and hands in on the stroke:
//  stroke.cloneSource    = { x, z }          the anchor point S
//  stroke.sourceSnapshot = { sample(wx,wz) } bilinear normalized height around S
//Reading that frozen copy (instead of the live heightfield) means Clone copies
//real relief and can't smear its own in-progress edits.
//
//KERNEL CONTRACT (see registry.js / BrushEngine.js):
//  value(ctx) — returns ABSOLUTE new normalized height [0,1]; engine clamps.
//  ctx = { current, worldX, worldZ, falloff, strength, sign, params, stroke }
//  NEVER touch tiles, textures, history, director, or other files.

ALand.runtime.tools = ALand.runtime.tools || {};
(function(){
  ALand.runtime.tools.registry.register({
    id: 'stamp',
    label: 'Clone',
    params: {},

    value: function(ctx){
      var stroke = ctx.stroke;
      var ss = stroke.sourceSnapshot, src = stroke.cloneSource;
      //No source set / snapshot built yet → nothing to clone. (The bridge also
      //blocks the stroke, but guard so a stray call can't disturb the terrain.)
      if(!ss || !src) return ctx.current;

      //Map this pixel's offset-from-brush-centre onto the source neighbourhood.
      var srcX = src.x + (ctx.worldX - stroke.worldX);
      var srcZ = src.z + (ctx.worldZ - stroke.worldZ);
      var srcH = ss.sample(srcX, srcZ);            //frozen, bilinear, normalized

      //Blend the target toward the cloned height by brush weight, so overlapping
      //dabs feather at the rim and repeated passes converge onto the source.
      var w = ctx.strength * ctx.falloff;
      return ctx.current + (srcH - ctx.current) * w;
    }
  });
})();

//<a-land-terrain> wrapper component.
//Phase C: instantiates the TerrainDirector and forwards tick + api.

AFRAME.registerComponent('land-terrain', {
  schema: {
    src: {type: 'string', default: ''}
  },

  init: function(){
    var sceneEl = this.el.sceneEl;
    var self = this;

    //Defer director construction until the scene has a camera.
    var setup = function(){
      var camera = sceneEl.camera;
      if(!camera){
        sceneEl.addEventListener('camera-set-active', setup, {once: true});
        return;
      }

      //Heightmaps upload as R32F float textures (24-bit precision, no terracing)
      //and are sampled with LinearFilter. In WebGL2, linear filtering of a float
      //texture requires OES_texture_float_linear; enabling it here makes Three.js
      //honour the LinearFilter instead of reading the texture back as black.
      var renderer = sceneEl.renderer;
      if(renderer && renderer.getContext){
        var ext = renderer.getContext().getExtension('OES_texture_float_linear');
        if(!ext){
          console.warn('[a-land] OES_texture_float_linear unavailable; ' +
            'float heightmaps may not linear-filter on this device');
        }
      }

      self.director = new ALand.runtime.director.TerrainDirector({
        sceneEl: sceneEl,
        parentObject3D: self.el.object3D,
        camera: camera,
        mapUrl: self.data.src
      });

      //Public api surface for sibling a-* components (and the editor, which is
      //a sibling that happens to be the same project). All lookups are optional
      //and null-safe; a-land works standalone if no siblings are present.
      self.api = {
        isReady: function(){ return self.director.isReady(); },
        getHeightAt: function(x, z){ return self.director.getHeightAt(x, z); },
        getNormalAt: function(x, z){ return {x: 0, y: 1, z: 0}; }, //Phase C.2: real Sobel sample
        getMaterialMaskAt: function(){ return null; }, //Phase D
        worldAuthority: self.director.worldAuthority,
        materialExtensions: self.director.materialExtensions,
        //Editor hook (Phase E). Returns the director so the editor can raycast,
        //apply brushes, and pull modified tiles back out for save.
        getDirector: function(){ return self.director; }
      };

      console.info('[a-land] land-terrain Phase C director initialized; src=' + self.data.src);
    };

    if(sceneEl.hasLoaded) setup();
    else sceneEl.addEventListener('loaded', setup, {once: true});
  },

  tick: function(time, timeDelta){
    if(this.director) this.director.tick(time, timeDelta);
  }
});

//<a-land-terrain> primitive wraps the land-terrain component.
//Follows the A-Frame primitive + component idiom used in a-starry-sky.
AFRAME.registerPrimitive('a-land-terrain', AFRAME.utils.extendDeep({}, AFRAME.primitives.getMeshMixin(), {
  defaultComponents: {
    'land-terrain': {}
  },
  mappings: {
    src: 'land-terrain.src'
  }
}));
