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

  //Materials: array of {name, albedo, normal, orm, [tiling], [heightBlend], [color]}.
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

  //Pack (lod, x, y) into a single 32-bit integer for hash storage.
  //Layout: 8 bits lod | 12 bits x | 12 bits y. Supports 256 LODs and tile
  //coords up to 4095 per LOD — far beyond v0.1 needs.
  tileId: function(lod, x, y){
    return ((lod & 0xff) << 24) | ((x & 0xfff) << 12) | (y & 0xfff);
  },

  //World XZ → tile coord at a given LOD.
  worldToTile: function(worldX, worldZ, lod, tileSize){
    var lodSize = tileSize * (1 << lod);
    return {
      x: Math.floor(worldX / lodSize),
      y: Math.floor(worldZ / lodSize)
    };
  },

  //Tile coord → world-space bounds of that tile.
  tileBounds: function(tileX, tileY, lod, tileSize){
    var lodSize = tileSize * (1 << lod);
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

//Phase D terrain shaders, inlined as JS template strings.
//Written for GLSL ES 3.00 (THREE.GLSL3) so we can use sampler2DArray for the
//per-material PBR DataArrayTextures.
//
//Phase D.2 / E switches to src/python/create-shader.py pipeline when shaders
//gain triplanar mapping, full PBR BRDF, height-blend, and atmospheric
//scattering chunks. For now (Phase D MVP) the inline form is fine.
//
//Three.js auto-prepends: precision, in vec3 position, in vec3 normal, in vec2
//uv, modelViewMatrix, projectionMatrix, etc. We declare our extra attributes
//(skirt) and uniforms below.

ALand.runtime = ALand.runtime || {};
ALand.runtime.shaders = ALand.runtime.shaders || {};

ALand.runtime.shaders.terrainVert = [
  'in float skirt;',
  '',
  'uniform vec2 u_patchOrigin;',
  'uniform float u_patchSize;',
  'uniform sampler2D u_heightmap;',
  'uniform float u_heightmapTexelSize;',
  'uniform float u_verticalOffset;',
  'uniform float u_verticalScale;',
  'uniform float u_skirtDepth;',
  '',
  '// CDLOD morph between current LOD and its parent LOD. Snaps odd verts',
  '// to the nearest even vert as morphT approaches 1, so the patch geometry',
  '// collapses to match the parent vertex layout right before the LOD swap.',
  '// MVP limit: morphs XZ only; sampled height comes from this LOD heightmap.',
  '// Height popping at the actual transition stays small for low-frequency',
  '// terrain (Phase D.2 can add parent-heightmap blending).',
  'uniform float u_morphStart;',
  'uniform float u_morphEnd;',
  'uniform float u_patchResolution;',
  'uniform vec3 u_cameraPos;',
  '',
  'out vec3 v_worldPos;',
  'out vec3 v_normal;',
  'out vec2 v_worldXZ;',
  '',
  'void main() {',
  '  vec2 localXZ = position.xz;',
  '  vec2 preWorldXZ = u_patchOrigin + localXZ * u_patchSize;',
  '',
  '  // Morph factor (0 = full detail, 1 = collapsed to parent grid).',
  '  float distToCam = distance(u_cameraPos.xz, preWorldXZ);',
  '  float morphT = clamp((distToCam - u_morphStart) / max(0.001, u_morphEnd - u_morphStart), 0.0, 1.0);',
  '  float parentRes = u_patchResolution * 0.5;',
  '  vec2 parentXZ = floor(localXZ * parentRes + 0.5) / parentRes;',
  '  vec2 morphedXZ = mix(localXZ, parentXZ, morphT);',
  '',
  '  vec2 worldXZ = u_patchOrigin + morphedXZ * u_patchSize;',
  '',
  '  float h = texture(u_heightmap, morphedXZ).r;',
  '  float worldY = u_verticalOffset + h * u_verticalScale;',
  '  worldY -= skirt * u_skirtDepth;',
  '',
  '  // Sobel normal from heightmap neighbours.',
  '  vec2 e = vec2(u_heightmapTexelSize, 0.0);',
  '  float hL = texture(u_heightmap, clamp(morphedXZ - e.xy, 0.0, 1.0)).r;',
  '  float hR = texture(u_heightmap, clamp(morphedXZ + e.xy, 0.0, 1.0)).r;',
  '  float hD = texture(u_heightmap, clamp(morphedXZ - e.yx, 0.0, 1.0)).r;',
  '  float hU = texture(u_heightmap, clamp(morphedXZ + e.yx, 0.0, 1.0)).r;',
  '  vec3 n = vec3(',
  '    (hL - hR) * u_verticalScale,',
  '    2.0 * u_heightmapTexelSize * u_patchSize,',
  '    (hD - hU) * u_verticalScale',
  '  );',
  '  v_normal = normalize(n);',
  '  v_worldPos = vec3(worldXZ.x, worldY, worldXZ.y);',
  '  v_worldXZ = worldXZ;',
  '',
  '  gl_Position = projectionMatrix * modelViewMatrix * vec4(v_worldPos, 1.0);',
  '}'
].join('\n');

ALand.runtime.shaders.terrainFrag = [
  'precision highp float;',
  'precision highp sampler2DArray;',
  '',
  'in vec3 v_worldPos;',
  'in vec3 v_normal;',
  'in vec2 v_worldXZ;',
  '',
  'uniform vec2 u_patchOrigin;',
  'uniform float u_patchSize;',
  '',
  'uniform sampler2D u_splatmap;',
  'uniform sampler2DArray u_albedoArray;',
  'uniform sampler2DArray u_normalArray;',
  'uniform sampler2DArray u_ormArray;',
  '',
  '// Splatmap channel → array layer index. -1 = channel unused.',
  'uniform int u_layerR;',
  'uniform int u_layerG;',
  'uniform int u_layerB;',
  'uniform int u_layerA;',
  '',
  '// World-space UV scale for material tiling. e.g., 1/16 = repeats every',
  '// 16 world units. Phase D.2 can promote to per-layer tiling array.',
  'uniform float u_materialUVScale;',
  '',
  'uniform vec3 u_lightDir;',
  'uniform vec3 u_lightColor;',
  'uniform vec3 u_ambient;',
  'uniform vec3 u_fallbackColor;',
  '',
  'out vec4 fragColor;',
  '',
  'vec3 sampleAlbedo(int layer, vec2 uv) {',
  '  return texture(u_albedoArray, vec3(uv, float(layer))).rgb;',
  '}',
  '',
  'void main() {',
  '  vec2 localUV = (v_worldXZ - u_patchOrigin) / u_patchSize;',
  '  vec4 weights = texture(u_splatmap, localUV);',
  '  float wsum = weights.r + weights.g + weights.b + weights.a;',
  '  if (wsum > 0.001) weights /= wsum;',
  '',
  '  vec2 matUV = v_worldXZ * u_materialUVScale;',
  '',
  '  vec3 col = vec3(0.0);',
  '  bool any = false;',
  '  if (u_layerR >= 0 && weights.r > 0.001) { col += sampleAlbedo(u_layerR, matUV) * weights.r; any = true; }',
  '  if (u_layerG >= 0 && weights.g > 0.001) { col += sampleAlbedo(u_layerG, matUV) * weights.g; any = true; }',
  '  if (u_layerB >= 0 && weights.b > 0.001) { col += sampleAlbedo(u_layerB, matUV) * weights.b; any = true; }',
  '  if (u_layerA >= 0 && weights.a > 0.001) { col += sampleAlbedo(u_layerA, matUV) * weights.a; any = true; }',
  '  if (!any) col = u_fallbackColor;',
  '',
  '  // Lambert lighting (full PBR BRDF deferred to Phase D.2).',
  '  vec3 n = normalize(v_normal);',
  '  float ndotl = max(0.0, dot(n, -u_lightDir));',
  '  vec3 lit = col * (u_ambient + u_lightColor * ndotl);',
  '',
  '  // @inject:atmosphericFog',
  '',
  '  fragColor = vec4(lit, 1.0);',
  '}'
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

  this.uniforms = {
    //Per-patch heightmap + bounds.
    u_patchOrigin:        {value: new THREE.Vector2(0, 0)},
    u_patchSize:          {value: 256},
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

    //Splatmap + per-material DataArrayTextures (set by director once loaded).
    u_splatmap:           {value: null},
    u_albedoArray:        {value: null},
    u_normalArray:        {value: null},
    u_ormArray:           {value: null},

    //Splatmap channel → array layer index. -1 = unused channel.
    u_layerR: {value: -1},
    u_layerG: {value: -1},
    u_layerB: {value: -1},
    u_layerA: {value: -1},

    //World-space material UV scale. 1/16 = texture repeats every 16 units.
    //Phase D.2 promotes to a per-layer array.
    u_materialUVScale:    {value: 1.0 / 16.0},

    //Lighting (full PBR BRDF deferred to D.2).
    u_lightDir:           {value: new THREE.Vector3(0.3, -1.0, 0.2).normalize()},
    u_lightColor:         {value: new THREE.Color(1.0, 0.97, 0.9)},
    u_ambient:            {value: new THREE.Color(0.3, 0.32, 0.38)},

    //Used when no splatmap or no materials are bound yet (initial frames).
    u_fallbackColor:      {value: new THREE.Color(0.45, 0.55, 0.4)}
  };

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
    glslVersion: THREE.GLSL3   //needed for sampler2DArray + in/out keywords
  });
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

  //Load all PBR maps in parallel.
  var sets = this.materials.map(function(m){
    return Promise.all([
      self._loadImage(self.baseUrl + m.albedo),
      self._loadImage(self.baseUrl + m.normal),
      self._loadImage(self.baseUrl + m.orm)
    ]).then(function(imgs){ return {albedo: imgs[0], normal: imgs[1], orm: imgs[2]}; });
  });

  return Promise.all(sets).then(function(imageSets){
    var w = imageSets[0].albedo.width;
    var h = imageSets[0].albedo.height;

    //v0.1: enforce uniform resolution.
    for(var i = 0; i < imageSets.length; i++){
      var s = imageSets[i];
      if(s.albedo.width !== w || s.albedo.height !== h ||
         s.normal.width !== w || s.normal.height !== h ||
         s.orm.width    !== w || s.orm.height    !== h){
        throw new Error('a-land MaterialLibrary: all material textures must share resolution; ' +
          self.materials[i].name + ' differs from material 0 (' + w + 'x' + h + ')');
      }
    }

    var bytesPerLayer = w * h * 4;
    var albedoData = new Uint8Array(bytesPerLayer * n);
    var normalData = new Uint8Array(bytesPerLayer * n);
    var ormData    = new Uint8Array(bytesPerLayer * n);

    var canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    var ctx = canvas.getContext('2d');

    var extract = function(img){
      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0);
      return ctx.getImageData(0, 0, w, h).data;
    };

    for(var k = 0; k < imageSets.length; k++){
      albedoData.set(extract(imageSets[k].albedo), k * bytesPerLayer);
      normalData.set(extract(imageSets[k].normal), k * bytesPerLayer);
      ormData.set(   extract(imageSets[k].orm),    k * bytesPerLayer);
    }

    self.albedoArray = ALand.runtime.MaterialLibrary._makeArrayTex(albedoData, w, h, n);
    self.normalArray = ALand.runtime.MaterialLibrary._makeArrayTex(normalData, w, h, n);
    self.ormArray    = ALand.runtime.MaterialLibrary._makeArrayTex(ormData,    w, h, n);

    self.ready = true;
    console.info('[a-land] MaterialLibrary loaded ' + n + ' materials (' + w + 'x' + h + ' each)');
  });
};

ALand.runtime.MaterialLibrary._makeArrayTex = function(data, w, h, depth){
  var tex = new THREE.DataArrayTexture(data, w, h, depth);
  tex.format = THREE.RGBAFormat;
  tex.type = THREE.UnsignedByteType;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.generateMipmaps = false; //Phase D MVP — add mipmaps later for distance views.
  tex.needsUpdate = true;
  return tex;
};

//A single CDLOD terrain patch. Reusable mesh — a (PATCH_RESOLUTION+1)² grid
//of vertices in XZ over [0, 1] plus a perimeter ring of skirt vertices.
//Geometry is module-cached so all patch instances share one BufferGeometry;
//per-patch state lives in the ShaderMaterial uniforms only.

ALand.runtime = ALand.runtime || {};

ALand.runtime.PATCH_RESOLUTION = 32;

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
  this.lod = -1;
  this.tileX = 0;
  this.tileY = 0;
};

//Per-tile uniform update. Called when the director assigns this patch to a
//(lod, tileX, tileY) and the corresponding heightmap (+ splatmap) tiles are
//loaded in the caches. morphStart/morphEnd are world distances chosen by the
//director per-LOD (e.g., last 30% of the LOD's distance band).
ALand.runtime.CDLODPatch.prototype.setTile = function(opts){
  this.lod = opts.lod;
  this.tileX = opts.tileX;
  this.tileY = opts.tileY;
  var u = this.material.uniforms;
  var worldSize = opts.tileSize * (1 << opts.lod);
  u.u_patchOrigin.value.set(opts.tileX * worldSize, opts.tileY * worldSize);
  u.u_patchSize.value = worldSize;
  u.u_heightmap.value = opts.heightmap;
  u.u_heightmapTexelSize.value = 1 / opts.tileSize;
  u.u_verticalOffset.value = opts.verticalOffset;
  u.u_verticalScale.value = opts.verticalScale;
  u.u_splatmap.value = opts.splatmap || null;
  u.u_morphStart.value = (opts.morphStart !== undefined) ? opts.morphStart : 1e9;
  u.u_morphEnd.value   = (opts.morphEnd   !== undefined) ? opts.morphEnd   : 1e9 + 1.0;
};

//Per-director material assignment. Called once when the MaterialLibrary
//finishes loading; thereafter on each LOD reassignment in case a new patch
//is acquired from the pool.
ALand.runtime.CDLODPatch.prototype.setMaterials = function(library, channelLayers){
  if(!library || !library.ready) return;
  var u = this.material.uniforms;
  u.u_albedoArray.value = library.albedoArray;
  u.u_normalArray.value = library.normalArray;
  u.u_ormArray.value    = library.ormArray;
  u.u_layerR.value = (channelLayers && channelLayers.r !== undefined) ? channelLayers.r : -1;
  u.u_layerG.value = (channelLayers && channelLayers.g !== undefined) ? channelLayers.g : -1;
  u.u_layerB.value = (channelLayers && channelLayers.b !== undefined) ? channelLayers.b : -1;
  u.u_layerA.value = (channelLayers && channelLayers.a !== undefined) ? channelLayers.a : -1;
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

//Decode a heightmap PNG URL into a single-channel typed array + THREE.DataTexture.
//Phase C handles 8-bit grayscale PNGs (one byte per pixel = height 0..255).
//Phase D adds PNG16 + RGB-packed-elevation (Terrarium) variants for real precision.

ALand.runtime = ALand.runtime || {};
ALand.runtime.streaming = ALand.runtime.streaming || {};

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
      var n = img.width * img.height;
      var single = new Uint8Array(n);
      for(var i = 0; i < n; i++){
        single[i] = imageData.data[i * 4]; //R channel only
      }
      var tex = new THREE.DataTexture(
        single, img.width, img.height,
        THREE.RedFormat, THREE.UnsignedByteType
      );
      tex.minFilter = THREE.LinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.wrapS = THREE.ClampToEdgeWrapping;
      tex.wrapT = THREE.ClampToEdgeWrapping;
      tex.needsUpdate = true;
      resolve({texture: tex, width: img.width, height: img.height, data: single});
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

      self.director = new ALand.runtime.director.TerrainDirector({
        sceneEl: sceneEl,
        parentObject3D: self.el.object3D,
        camera: camera,
        mapUrl: self.data.src
      });

      //Public api surface for sibling a-* components.
      //All lookups are optional + null-safe; a-land works standalone if no
      //siblings are present (and vice versa).
      self.api = {
        isReady: function(){ return self.director.isReady(); },
        getHeightAt: function(x, z){ return self.director.getHeightAt(x, z); },
        getNormalAt: function(x, z){ return {x: 0, y: 1, z: 0}; }, //Phase C.2: real Sobel sample
        getMaterialMaskAt: function(){ return null; }, //Phase D
        worldAuthority: self.director.worldAuthority,
        materialExtensions: self.director.materialExtensions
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
