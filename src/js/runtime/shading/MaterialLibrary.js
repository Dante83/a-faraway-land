//Loads all materials referenced in map.json and packs them into four
//THREE.DataArrayTextures (albedo, normal, ORM, height) plus a small per-material
//parameter table (paramsTex). The terrain shader samples the arrays by MATERIAL ID,
//which the splat index tiles carry per texel — the array layer index IS the id, so a
//decoded id feeds the samplers directly with no mapping step in between.
//
//WHAT THE ARRAYS COST. Albedo, normal and ORM are RGBA8 (4 B/texel) on the PNG path, which the
//editor always takes because it rebuilds them live. The height array is R8 (1 B/texel: height is
//.r and nothing else) unless some material carries an emissive map, whose colour rides in its
//G/B/A — then RGBA8 (see _wantStride). A compiled world whose map.json carries `materialArrays`
//loads albedo/normal/ORM from baked KTX2 instead (_loadPrecompiled, MaterialKTX2.js: BC7/ASTC,
//1 B/texel), with the PNG path as its fallback. vramEstimateMB / _fitAtlas take the layout.

ALand.runtime = ALand.runtime || {};

//opts (optional): { arrays } = map.json's `materialArrays` block, written by Compile Land when it
//baked the colour maps to KTX2 (see _precompiledPlan). Absent in the editor and in any world
//compiled without the KTX tool: then everything loads from the PNGs as it always has.
ALand.runtime.MaterialLibrary = function(materials, baseUrl, opts){
  this.materials = materials || [];
  this.baseUrl = baseUrl;
  this.arraysSpec = (opts && opts.arrays) || null;
  //Set by _loadPrecompiled: { width, height, gpuFormat } of the KTX2 colour arrays. Null = the
  //PNG path (RGBA8 DataArrayTextures the editor can rebuild).
  this.precompiled = null;
  this._colorBytes = 4;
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

  //Per-material parameters as Float32Arrays, mirrored into paramsTex for the shader.
  //displacementScale = world METERS of geometric relief this material's height map
  //spans (vertex displacement amplitude). Default 0.15m suits soil/sand/grass;
  //chunky materials (rock, scree) want 0.3-0.5 set per material in map.json.
  this.tiling      = new Float32Array(this.materials.length);
  this.heightBlend = new Float32Array(this.materials.length);
  this.dispScale   = new Float32Array(this.materials.length);
  //1 = this material shipped a height map. Drives the DEFAULT heightBlend (a material
  //with no relief has nothing to blend by) and is published to the shader so it can
  //skip the height-blend term entirely. Provisional here (map.json declares a path);
  //load() corrects it from what actually decoded.
  this.hasHeight   = new Uint8Array(this.materials.length);
  //Measured 2%/98% span of this material's decoded height map (see _heightRange), used by
  //the shader to normalize it to a full 0..1 before the height blend compares materials.
  //Neutral (0..1 = no change) until load() measures the real thing.
  this.heightLo    = new Float32Array(this.materials.length);
  this.heightHi    = new Float32Array(this.materials.length);
  for(var hi0 = 0; hi0 < this.materials.length; hi0++) this.heightHi[hi0] = 1;
  for(var j = 0; j < this.materials.length; j++){
    var mj = this.materials[j];
    //What disk holds for this entry, taken before anything here or in the editor touches it.
    //The material object IS its map.json entry, so without this the editor's save has nothing
    //to compare an edit against and cannot tell a credit/tiling edit from no edit at all
    //(save.js _syncMaterialEntry).
    if(mj._diskSnap === undefined) mj._diskSnap = ALand.runtime.MaterialLibrary.entrySnapshot(mj);
    if(mj.heightBlend !== undefined && mj.heightBlend !== null) mj._hbExplicit = true;
    //Authoring state that used to live ONLY on underscore fields, which cleanMapJson strips
    //on the way out — so a DX→GL flip or an ORM channel routing set in the material editor
    //was lost on reload, and the next Update re-rasterized the already-flipped source with
    //flipY=false, silently undoing it. These are now persisted as plain fields; hydrate the
    //internal ones from them. persistDir keeps a re-saved material overwriting its own
    //folder instead of slugging a fresh one every session.
    mj._normalFlipY = !!mj.normalFlipY;
    mj._ormRouting  = mj.ormRouting || null;
    if(mj.persistDir) mj._persistDir = mj.persistDir;
    this.hasHeight[j]   = mj.height ? 1 : 0;
    this.tiling[j]      = (mj.tiling !== undefined) ? mj.tiling : ALand.runtime.MaterialLibrary._TILING_DEFAULT;
    this.heightBlend[j] = ALand.runtime.MaterialLibrary._resolveHeightBlend(mj, this.hasHeight[j]);
    this.dispScale[j]   = (mj.displacementScale !== undefined) ? mj.displacementScale : 0.15;
  }

  //Per-material parameter table, sampled by the terrain shader as alandFieldFTexel(FF_MATPARAMS,
  //ivec2(id,0),0) — see _buildParamsTex. A texture rather than a uniform array because
  //addMaterial grows the library at runtime and a statically-sized uniform array would
  //force a shader recompile on every import.
  this.paramsTex = null;
  this._buildParamsTex();
};

//A material entry as map.json would hold it: JSON with every underscore (runtime) key dropped,
//the same rule as the editor's cleanMapJson. Compared, never parsed.
ALand.runtime.MaterialLibrary.entrySnapshot = function(entry){
  return JSON.stringify(entry, function(k, v){ return (k && k.charAt(0) === '_') ? undefined : v; });
};

//Height blending is ON by default for any material that shipped a height map — its
//transitions fade by material height instead of cross-fading — and impossible for one
//that didn't. An explicit heightBlend in map.json / the material editor overrides both
//(including 0, which forces a plain cross-fade on a material that has relief); that's
//tracked as mat._hbExplicit so that later ADDING a height map to a material still turns
//blending on, while a hand-tuned strength is never silently reset.
//World-units-per-repeat default for a material that declares no tiling. ONE constant, because
//this used to be 4.0 here and in addMaterial while bridge.getMaterials, Layer.js and every
//scaffold map.json said 8 — so an untagged material rendered at 4, displayed as 8 in the
//editor, and saving that form silently changed the material.
ALand.runtime.MaterialLibrary._TILING_DEFAULT = 8.0;

//Stochastic tiling (terrain.frag/.vert sampleHex*): every hex cell shows the texture at its own
//random offset, so a repeat never lines up. Right for grass, dirt, rock: nearly every material,
//hence ON unless map.json says `"stochasticTiling": false`. Wrong for a pattern MEANT to line up
//(floor tiles, bricks, paving, a prototype grid), which it chops into offset fragments. Off, the
//material also skips the 3-tap blend (one fetch per projection instead of up to three) and the
//distance fade toward its average colour. The ONE reader of the flag: paramsTex row 3 and
//TerrainDirector.getDisplacementAt (the CPU twin of the displaced ground) both ask here.
ALand.runtime.MaterialLibrary.stochasticOf = function(mat){
  return !(mat && mat.stochasticTiling === false);
};

ALand.runtime.MaterialLibrary._HB_DEFAULT = 0.3;
ALand.runtime.MaterialLibrary._resolveHeightBlend = function(mat, hasHeight){
  //No height map, no height blending — the shader would sample the flat 128 fill and get a
  //constant, which is the neutral term anyway, so this just saves three texture taps per
  //fragment. Applies even to an explicit value: every map.json the scaffold ever wrote
  //carries heightBlend 0.3 whether or not the material has relief.
  if(!hasHeight) return 0;
  if(mat && mat._hbExplicit && mat.heightBlend != null) return mat.heightBlend;
  return ALand.runtime.MaterialLibrary._HB_DEFAULT;
};

//How a material takes WATER (terrain.frag alandWetState). Porosity 0..1 says how much wetting
//darkens it and how little it glosses (a porous surface drinks the water); capillary rise is
//how far up a bank the water table wets it, in metres. Keyed by the same surfaceType the
//movement and acoustics tables use, and overridable per material in map.json with `porosity`
//and `capillaryRiseM`. Ballpark numbers (soil physics: fine sand ~0.1-0.3 m of capillary
//rise, silty soil 0.5 m and more, gravel centimetres); tune them on a real bank, not here.
//A material with no surfaceType takes 'default'.
ALand.runtime.MaterialLibrary.WETNESS_BY_SURFACE = {
  //          porosity  capillary m
  rock:    { porosity: 0.15, capillaryRiseM: 0.03 },
  stone:   { porosity: 0.10, capillaryRiseM: 0.02 },
  sand:    { porosity: 1.00, capillaryRiseM: 0.25 },
  soil:    { porosity: 0.90, capillaryRiseM: 0.50 },
  grass:   { porosity: 0.45, capillaryRiseM: 0.40 },
  moss:    { porosity: 0.80, capillaryRiseM: 0.40 },
  snow:    { porosity: 0.50, capillaryRiseM: 0.10 },
  wood:    { porosity: 0.60, capillaryRiseM: 0.10 },
  foliage: { porosity: 0.30, capillaryRiseM: 0.10 },
  water:   { porosity: 0.00, capillaryRiseM: 0.00 },
  mud:     { porosity: 0.60, capillaryRiseM: 0.60 },
  ice:     { porosity: 0.00, capillaryRiseM: 0.00 },
  gravel:  { porosity: 0.50, capillaryRiseM: 0.05 },
  'default': { porosity: 0.60, capillaryRiseM: 0.30 }
};
ALand.runtime.MaterialLibrary._resolveWetness = function(mat){
  var T = ALand.runtime.MaterialLibrary.WETNESS_BY_SURFACE;
  var base = (mat && T[mat.surfaceType]) || T['default'];
  var por = (mat && mat.porosity != null) ? +mat.porosity : base.porosity;
  var cap = (mat && mat.capillaryRiseM != null) ? +mat.capillaryRiseM : base.capillaryRiseM;
  return { porosity: Math.min(Math.max(por, 0), 1), capillaryRiseM: Math.max(cap, 0) };
};

//(Re)build the N×2 RGBA32F parameter table, read by integer texel index.
//  ROW 0 (y=0), one texel per material:
//    r = 1/tiling (UV per world unit — the shader wants the inverse of map.json "tiling")
//    g = heightBlend strength   b = displacementScale (world metres)   a = hasHeight
//  ROW 1 (y=1):
//    r = heightLo   g = height GAIN (1/(hi−lo))
//    b = porosity 0..1   a = capillary rise (m)   — the wet band (terrain.frag alandWetState),
//        see _resolveWetness
//  ROW 2 (y=2):
//    rgb = emissive tint (white for now)   a = emissive strength in NITS, 0 = no emissive map.
//        The emissive colour itself rides in the height array's G/B/A (see _rasterizeLayer).
//  ROW 3 (y=3):
//    r = stochastic tiling, 1 = on (the default), 0 = plain periodic tiling. See stochasticOf.
//    gba = reserved (0).
//Row 1 is what lets the shader normalize each material's height map to a full 0..1 before
//comparing materials (see _heightRange). It is a second ROW rather than more channels
//because row 0's channel order is pinned by the shader and by tests/test-splat-index.
//Nearest, no mips, no color space: this is data.
ALand.runtime.MaterialLibrary.prototype._buildParamsTex = function(){
  var n = Math.max(this.materials.length, 1);   //a 0-material library still needs a bound sampler
  var data = new Float32Array(n * 4 * 4);
  for(var i = 0; i < this.materials.length; i++){
    var t = this.tiling[i];
    data[i*4]     = (t > 0) ? 1 / t : 1/16;     //fallback matches the old unbound-channel scale
    data[i*4 + 1] = this.heightBlend[i];
    data[i*4 + 2] = this.dispScale[i];
    data[i*4 + 3] = this.hasHeight[i];
    //Row 1 starts at texel n. A material with no measured range normalizes to itself
    //(lo 0, gain 1), which is exactly the old behaviour.
    var lo = this.heightLo ? this.heightLo[i] : 0;
    var hi = this.heightHi ? this.heightHi[i] : 1;
    var span = hi - lo;
    data[(n + i)*4]     = lo;
    data[(n + i)*4 + 1] = (span > 1e-4) ? 1 / span : 1;
    var wet = ALand.runtime.MaterialLibrary._resolveWetness(this.materials[i]);
    data[(n + i)*4 + 2] = wet.porosity;
    data[(n + i)*4 + 3] = wet.capillaryRiseM;
    //Row 2 starts at texel 2n.
    data[(2*n + i)*4]     = 1;
    data[(2*n + i)*4 + 1] = 1;
    data[(2*n + i)*4 + 2] = 1;
    data[(2*n + i)*4 + 3] = ALand.runtime.MaterialLibrary.emissiveNitsOf(this.materials[i]);
    //Row 3 starts at texel 3n.
    data[(3*n + i)*4]     = ALand.runtime.MaterialLibrary.stochasticOf(this.materials[i]) ? 1 : 0;
  }
  if(this.paramsTex && this.paramsTex.image && this.paramsTex.image.width === n &&
     this.paramsTex.image.height === 4){
    this.paramsTex.image.data.set(data);
    this.paramsTex.needsUpdate = true;
    return this.paramsTex;
  }
  if(this.paramsTex) this.paramsTex.dispose();
  var tex = new THREE.DataTexture(data, n, 4, THREE.RGBAFormat, THREE.FloatType);
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  this.paramsTex = tex;
  return tex;
};

//How bright a material glows, in nits (cd/m²): its emissiveIntensity, or DEFAULT_EMISSIVE_NITS
//when it has an emissive map but no strength set. 0 when nothing reached the atlas — the flag
//_hasEmissive is written from the bytes by every path that rasterizes a layer.
ALand.runtime.MaterialLibrary.DEFAULT_EMISSIVE_NITS = 100;
ALand.runtime.MaterialLibrary.emissiveNitsOf = function(mat){
  if(!mat || !mat._hasEmissive) return 0;
  var v = (mat.emissiveIntensity != null) ? +mat.emissiveIntensity : ALand.runtime.MaterialLibrary.DEFAULT_EMISSIVE_NITS;
  return (v > 0 && isFinite(v)) ? v : 0;
};

//Record the measured height span for material `index` from a _rasterizeLayer result. Every
//path that (re)rasterizes a layer must call this alongside its hasHeight write, or the
//shader keeps normalizing by whatever the previous map's range was.
ALand.runtime.MaterialLibrary.prototype._setHeightRange = function(index, lay){
  if(!this.heightLo || !this.heightHi) return;
  this.heightLo[index] = (lay && lay.heightLo != null) ? lay.heightLo : 0;
  this.heightHi[index] = (lay && lay.heightHi != null) ? lay.heightHi : 1;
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

//Load the library. A compiled world whose map.json carries `materialArrays` takes the KTX2 colour
//arrays (and only the height/emissive PNGs); anything wrong with them — a missing transcoder, a
//404, a file that disagrees with map.json, a device that refuses the texture — falls back to the
//PNGs, which every build still ships. So the KTX2 path can only ever make a world lighter, never
//take its textures away.
ALand.runtime.MaterialLibrary.DISABLE_KTX2 = false;   //true: always use the PNGs (A/B comparisons)
ALand.runtime.MaterialLibrary.prototype.load = function(){
  var self = this, ML = ALand.runtime.MaterialLibrary;
  if(this.materials.length === 0){
    this.ready = true;
    return Promise.resolve();
  }
  var plan = ML.DISABLE_KTX2 ? null : ML._precompiledPlan(this.arraysSpec, this.materials);
  if(!plan) return this._loadImages();
  return this._loadPrecompiled(plan)['catch'](function(err){
    console.warn('[a-land] MaterialLibrary: compiled KTX2 textures could not be used (' +
                 (err && err.message || err) + '); loading the PNG maps instead');
    self.precompiled = null;
    self._colorBytes = 4;
    return self._loadImages();
  });
};

//One map, or null: a missing or undecodable one resolves to null and _rasterizeLayer fills its
//neutral default (see _loadImages for why no single bad path may reject).
ALand.runtime.MaterialLibrary.prototype._optionalImage = function(path, label, m){
  if(!path || typeof path !== 'string') return Promise.resolve(null);
  return this._loadImage(this.baseUrl + path)['catch'](function(err){
    console.warn('[a-land] MaterialLibrary: ' + label + ' load failed for "' + m.name +
                 '", using neutral fill (' + err.message + ')');
    return null;
  });
};

//map.json's `materialArrays`, checked against the material list it must describe, or null (and
//the PNG path) when it does not. Written by editor/src/compile.js bakeMaterialArrays:
//  { version: 1, codec: 'uastc', width, height, layers, names: [material names, in id order],
//    albedo, normal, orm: 'materials/arrays/<map>.ktx2',
//    sources: [names of materials whose PNGs must still load whole: a road strip draws them] }
ALand.runtime.MaterialLibrary._precompiledPlan = function(spec, materials){
  if(!spec) return null;
  var why = null, n = materials.length;
  if(spec.version !== 1) why = 'unknown version ' + spec.version;
  else if(!(spec.width > 0 && spec.height > 0)) why = 'no size';
  else if(spec.layers !== n || !Array.isArray(spec.names) || spec.names.length !== n) why = 'it describes ' + spec.layers + ' materials, map.json has ' + n;
  else if(!spec.albedo || !spec.normal || !spec.orm) why = 'a map is missing';
  else {
    for(var i = 0; i < n; i++){
      if(!materials[i] || spec.names[i] !== materials[i].name){ why = 'material ' + i + ' is "' + (materials[i] && materials[i].name) + '", the arrays were baked for "' + spec.names[i] + '"'; break; }
    }
  }
  if(why){
    console.warn('[a-land] MaterialLibrary: ignoring materialArrays (' + why + '); loading the PNG maps');
    return null;
  }
  return spec;
};

//THE PRECOMPILED PATH. Albedo, normal and ORM come from the baked KTX2 arrays (MaterialKTX2:
//BC7 / ASTC / ETC2, 1 byte per texel or less, instead of 4). Height and emissive still load from
//their PNGs and are rasterized exactly as _loadImages rasterizes them, at the baked size, into the
//same R8 (or RGBA8) array: getDisplacementAt's CPU twin reads those bytes, so they must be the
//same bytes, and a codec would not give it that. Every per-material parameter (tiling,
//dispScale, the height range and blend, wetness, emissive nits) is computed as before.
ALand.runtime.MaterialLibrary.prototype._loadPrecompiled = function(plan){
  var self = this, ML = ALand.runtime.MaterialLibrary, K = ALand.runtime.MaterialKTX2;
  if(!K || typeof THREE.CompressedArrayTexture !== 'function'){
    return Promise.reject(new Error('this build of THREE or a-land has no KTX2 support'));
  }
  var n = this.materials.length;
  var renderer = ML._renderer ||
    (typeof AFRAME !== 'undefined' && AFRAME.scenes && AFRAME.scenes[0] && AFRAME.scenes[0].renderer) || null;
  var keep = {};
  (plan.sources || []).forEach(function(name){ keep[name] = true; });
  var maps = ['albedo', 'normal', 'orm'];
  var arrays = Promise.all(maps.map(function(k){
    return K.loadArray(self.baseUrl + plan[k], renderer,
                       { srgb: k === 'albedo', layers: n, width: plan.width, height: plan.height });
  }));
  var sets = Promise.all(this.materials.map(function(m){
    var whole = !!keep[m.name];
    return Promise.all([
      self._optionalImage(m.height,   'height',   m),
      self._optionalImage(m.emissive, 'emissive', m),
      whole ? self._optionalImage(m.albedo, 'albedo', m) : null,
      whole ? self._optionalImage(m.normal, 'normal', m) : null,
      whole ? self._optionalImage(m.orm,    'orm',    m) : null
    ]).then(function(imgs){
      return { height: imgs[0], emissive: imgs[1], albedo: imgs[2], normal: imgs[3], orm: imgs[4] };
    });
  }));
  return Promise.all([arrays, sets]).then(function(res){
    var arr = res[0], imageSets = res[1];
    var w = plan.width, h = plan.height;
    var stride = imageSets.some(function(s){ return !!s.emissive; }) ? 4 : 1;
    var heightPerLayer = w * h * stride;
    var heightData = new Uint8Array(heightPerLayer * n);
    var heightsUsed = 0;
    for(var k = 0; k < n; k++){
      var mat = self.materials[k], set = imageSets[k];
      //Only what this path loaded. A road strip (RouteMeshBuilder.surfaceMaterialFor) reads
      //albedo/normal/orm from here, which is why the compile lists its materials in `sources`.
      mat._sources = set;
      var lay = self._rasterizeLayer({ height: set.height, emissive: set.emissive }, { heightOnly: true }, w, h);
      heightData.set(ML._packHeight(lay.hData, stride), k * heightPerLayer);
      self.hasHeight[k] = lay.hasHeight ? 1 : 0;
      self._setHeightRange(k, lay);
      mat._hasEmissive = lay.hasEmissive;
      if(lay.hasHeight) heightsUsed++;
      self.heightBlend[k] = ML._resolveHeightBlend(mat, self.hasHeight[k]);
    }
    self._buildParamsTex();
    self.albedoArray = arr[0].texture;
    self.normalArray = arr[1].texture;
    self.ormArray    = arr[2].texture;
    self.heightArray = ML._makeArrayTex(heightData, w, h, n, stride);
    self.precompiled = { width: arr[0].width, height: arr[0].height, gpuFormat: arr[0].format.name };
    self._colorBytes = arr[0].format.bytes;
    self._w = w; self._h = h;
    self._heightStride = stride;
    self._heightData = heightData;
    //No RGBA colour buffers on the CPU: nothing re-rasterizes a compiled library (see
    //_refuseIfPrecompiled), and holding them would put back the memory this path exists to save.
    self._albedoData = self._normalData = self._ormData = null;
    self.ready = true;
    self._logLoaded(heightsUsed);
  });
};

//THE PNG PATH: every map decoded and rasterized into RGBA8 DataArrayTextures. The editor always
//takes it (it rebuilds the arrays live), and so does any world compiled without the KTX tool.
ALand.runtime.MaterialLibrary.prototype._loadImages = function(){
  var self = this;
  var n = this.materials.length;

  //Load all PBR maps in parallel. EVERY map is individually optional here — a missing or
  //undecodable one resolves to null and _rasterizeLayer fills its neutral default below.
  //
  //Albedo/normal/ORM used to reject, which meant one bad path took down Promise.all and with
  //it the WHOLE library: every texture in the world vanished at once, from one typo. That is
  //not hypothetical — a map.json written by any code path other than saveMaterials can carry
  //`"height": true` and no albedo/normal/orm at all (the in-memory material object IS the
  //map.json entry; see TerrainDirector), producing a fetch of baseUrl + "undefined". One bad
  //path must degrade one material to placeholder colours, never the map.
  var optional = function(path, label, m){ return self._optionalImage(path, label, m); };
  var sets = this.materials.map(function(m){
    return Promise.all([
      optional(m.albedo,   'albedo',   m),
      optional(m.normal,   'normal',   m),
      optional(m.orm,      'orm',      m),
      optional(m.height,   'height',   m),
      optional(m.emissive, 'emissive', m)
    ]).then(function(imgs){
      return {albedo: imgs[0], normal: imgs[1], orm: imgs[2], height: imgs[3], emissive: imgs[4]};
    });
  });

  return Promise.all(sets).then(function(imageSets){
    //Atlas resolution = the LARGEST map on the largest material, not material 0's.
    //
    //The four DataArrayTextures force one resolution on every layer, so SOMETHING has to
    //give. Taking material 0's size meant the 64x64 flat-colour placeholders every
    //scaffolded world ships (src/python/new-world.py MATERIAL_RESOLUTION) permanently
    //capped the whole world at 64x64 — a 2048² import was silently drawImage'd down to it
    //and, because the editor's save re-encoded the ATLAS LAYER, written back to disk at 64²
    //as well. Maxing instead upscales the placeholders (they are solid colours; upscaling
    //costs nothing but VRAM) and leaves real material detail intact.
    //
    //Mixed resolutions are now legal — _rasterizeLayer rescales — so the old "all materials
    //must share resolution" throw is gone.
    var ML = ALand.runtime.MaterialLibrary;
    var w = 0, h = 0;
    for(var i = 0; i < imageSets.length; i++){
      var best = ML._maxSize(imageSets[i]);
      if(!best) continue;
      if(best.w > w) w = best.w;
      if(best.h > h) h = best.h;
    }
    //Every map of every material failed to decode → nothing to size from. Fall back to a
    //1x1 atlas of neutral fills rather than throwing: the world still renders, in flat
    //placeholder colours, and the console warnings say which paths were bad.
    if(!w || !h){ w = 1; h = 1; }
    var cap = ML.MAX_ATLAS_RESOLUTION;
    if(w > cap || h > cap){
      console.warn('[a-land] MaterialLibrary: clamping atlas ' + w + 'x' + h + ' to the ' +
                   cap + ' ceiling (MAX_ATLAS_RESOLUTION)');
    }
    //Fitted to the material count — see ATLAS_BUDGET_MB. A world saved with more materials than
    //its maps' size allows would otherwise fail to open at all.
    //R8 height unless some material glows (its colour needs the height array's G/B/A).
    var stride = imageSets.some(function(s){ return !!s.emissive; }) ? 4 : 1;
    var fit = ML._fitAtlas(w, h, n, self._layout(stride));
    fit.naturalW = Math.min(w, cap); fit.naturalH = Math.min(h, cap); fit.n = n;
    ML._reportFit(fit);
    w = fit.w; h = fit.h;

    var bytesPerLayer = w * h * 4;
    var heightPerLayer = w * h * stride;
    var albedoData = new Uint8Array(bytesPerLayer * n);
    var normalData = new Uint8Array(bytesPerLayer * n);
    var ormData    = new Uint8Array(bytesPerLayer * n);
    var heightData = new Uint8Array(heightPerLayer * n);

    var heightsUsed = 0;
    for(var k = 0; k < imageSets.length; k++){
      var mat = self.materials[k];
      //Retain the decoded source images so the editor can render preview balls (ensureThumb)
      //and re-edit these materials, matching what addMaterial keeps for imported ones. These
      //are the ORIGINALS at their native resolution — the editor's save re-encodes from here,
      //so a save/reload round trip can't downsample the project.
      mat._sources = {
        albedo: imageSets[k].albedo, normal: imageSets[k].normal,
        orm: imageSets[k].orm, height: imageSets[k].height || null,
        emissive: imageSets[k].emissive || null
      };
      //Rasterize through the same helper addMaterial/updateMaterial use, so the three paths
      //cannot drift: it rescales to (w,h), fills neutral for any map that failed to decode,
      //applies the persisted DX→GL flip / ORM routing, and reports whether the height map
      //carries real relief (a constant one does not — see _heightRange).
      var lay = self._rasterizeLayer(mat._sources,
                                     { normalFlipY: !!mat._normalFlipY, ormRouting: mat._ormRouting },
                                     w, h);
      var off = k * bytesPerLayer;
      albedoData.set(lay.aData, off);
      normalData.set(lay.nData, off);
      ormData.set(   lay.oData, off);
      heightData.set(ML._packHeight(lay.hData, stride), k * heightPerLayer);
      //Declared a height path that failed to decode, or one that decoded flat → no relief to
      //blend by. Correct the provisional flag the constructor set from map.json alone.
      self.hasHeight[k] = lay.hasHeight ? 1 : 0;
      self._setHeightRange(k, lay);
      mat._hasEmissive = lay.hasEmissive;
      if(lay.hasHeight) heightsUsed++;
      self.heightBlend[k] = ALand.runtime.MaterialLibrary._resolveHeightBlend(
        mat, self.hasHeight[k]);
    }
    self._buildParamsTex();

    self.albedoArray = ALand.runtime.MaterialLibrary._makeArrayTex(albedoData, w, h, n);
    //Albedo PNGs are sRGB-encoded; tag the array so the GPU decodes to linear
    //on sample (SRGB8_ALPHA8). Without this the shader lights inflated sRGB
    //values as if they were linear — too bright, and it was silently masking
    //the missing linear→sRGB encode on the shader's output. Normal/ORM/height
    //are non-color data and stay NoColorSpace.
    self.albedoArray.colorSpace = THREE.SRGBColorSpace;
    self.normalArray = ALand.runtime.MaterialLibrary._makeArrayTex(normalData, w, h, n);
    self.ormArray    = ALand.runtime.MaterialLibrary._makeArrayTex(ormData,    w, h, n);
    self.heightArray = ALand.runtime.MaterialLibrary._makeArrayTex(heightData, w, h, n, stride);

    //Retain the packed byte buffers + resolution so addMaterial() can append a layer
    //in-browser without re-extracting every existing material (see addMaterial).
    self._w = w; self._h = h;
    self._heightStride = stride;
    self._albedoData = albedoData;
    self._normalData = normalData;
    self._ormData    = ormData;
    self._heightData = heightData;

    self.ready = true;
    self._logLoaded(heightsUsed);
  });
};

//The one load line, shared by the PNG and the precompiled (KTX2) paths.
ALand.runtime.MaterialLibrary.prototype._logLoaded = function(heightsUsed){
  var n = this.materials.length, p = this.precompiled;
  var size = p ? p.width + 'x' + p.height : this._w + 'x' + this._h;
  var fmt = p ? p.gpuFormat + ' (KTX2)' : 'RGBA8';
  console.info('[a-land] MaterialLibrary loaded ' + n + ' materials (' + size + ' each, ' + fmt +
               (this._heightStride === 1 ? ', height R8' : ', height RGBA8 (emissive)') +
               (p && (this._w !== p.width || this._h !== p.height) ? ' ' + this._w + 'x' + this._h : '') +
               '), heights: ' + heightsUsed + '/' + n + ', ~' + this.vramMB().toFixed(0) + 'MB VRAM');
};

//Anisotropy cap for the material DataArrayTextures. Defaults to 16 (the real max on
//every modern desktop GPU); the director raises it to renderer.capabilities.
//getMaxAnisotropy() once a renderer exists. Higher = crisper grazing-angle ground.
ALand.runtime.MaterialLibrary._maxAnisotropy = 16;

//Hard ceiling on the atlas edge. The atlas sizes itself to the largest material in the
//project, which is what keeps imports sharp — but it also means ONE oversized import
//dictates the budget for every layer, so an 8K map would ask for 16x the VRAM of a 2K one
//across all four arrays. 4096 is a deliberate "you almost certainly did not mean this"
//backstop, not a quality target; raise it if a project genuinely needs 8K ground.
ALand.runtime.MaterialLibrary.MAX_ATLAS_RESOLUTION = 4096;

//THE ATLAS HAS A BYTE BUDGET, NOT JUST AN EDGE CEILING.
//
//Each of the four arrays is ONE GPU texture of w*h*4 bytes per layer, one layer per material,
//and a browser will not create a single texture past a fixed size. Measured on Chromium/ANGLE:
//"Texture total allocation size is too large" at exactly 1 GiB of level 0 — 16 layers at 4096²,
//64 at 2048². On Windows/D3D11 the cap is a function of the card's VRAM, up to 2 GiB. Past it
//texImage3D fails, the array is incomplete and samples BLACK, or the context is lost outright.
//
//That is the "the 32nd texture broke the page" report: one 4K map made every layer 4K (the atlas
//takes the largest map), and 4096² x 4 B x 32 layers is exactly 2 GiB — per array, x4 arrays,
//+1/3 for mips, ~11 GB of VRAM in total. Nothing about 32 was special except where it sat.
//
//So the atlas edge is now FITTED to the material count: as long as w*h*4*n fits the per-array
//allowance the atlas takes the largest map as before; past it every layer is scaled down
//together, by the smallest factor that fits. Only the GPU copy shrinks — the editor saves each
//material from its retained native source (save.js saveMaterials), never from the atlas, and
//deleting materials gives the resolution back.
//
//ATLAS_BUDGET_MB is all four arrays INCLUDING mips (3 GB: 36 materials at 2048², 9 at 4096²).
//MAX_ARRAY_BYTES is the per-array level-0 ceiling, set so that one array with its mip tail stays
//inside the smallest browser cap measured (768 MiB x 4/3 = 1 GiB). Raise the budget for a big
//card; the ceiling is not the card's to raise.
ALand.runtime.MaterialLibrary.ATLAS_BUDGET_MB = 3072;
ALand.runtime.MaterialLibrary.MAX_ARRAY_BYTES = 768 * 1024 * 1024;

//Level-0 bytes ONE RGBA8 array may hold, from the two limits above, when all four arrays are
//RGBA8 (the LEGACY_LAYOUT below). Kept for that case; _fitAtlas does the general arithmetic.
ALand.runtime.MaterialLibrary._arrayAllowance = function(){
  var ML = ALand.runtime.MaterialLibrary;
  var fromBudget = ML.ATLAS_BUDGET_MB * 1024 * 1024 / 4 * 3 / 4;   //four arrays, mips +1/3
  return Math.min(fromBudget, ML.MAX_ARRAY_BYTES);
};

//WHAT A TEXEL COSTS. The four arrays no longer all hold 4 bytes per texel:
//  color   albedo, normal and ORM, each: 4 (RGBA8, the editor and the PNG path) or 1 (a shipped
//          world's KTX2 arrays transcoded to BC7 / ASTC 4x4 / ETC2; 4 again if the device can
//          take none of them and the transcoder falls back to RGBA32)
//  height  1 (R8: height is .r and nothing else) or 4 (RGBA8: only when some material carries an
//          emissive map, whose sRGB colour rides in G/B/A — see _rasterizeLayer)
//A layout is { color, height } in bytes per texel. LEGACY_LAYOUT is "everything RGBA8", what the
//library was before the height array went single-channel; _fitAtlas and vramEstimateMB take it
//when no layout is given, so a caller that predates layouts gets the old arithmetic exactly.
ALand.runtime.MaterialLibrary.LEGACY_LAYOUT = { color: 4, height: 4 };
ALand.runtime.MaterialLibrary._bytesPerTexel = function(layout){
  layout = layout || ALand.runtime.MaterialLibrary.LEGACY_LAYOUT;
  var c = layout.color || 4, hb = layout.height || 4;
  return { total: 3 * c + hb, widest: Math.max(c, hb) };
};

//The atlas size for `n` materials whose largest map is w x h: { w, h, limited }. Aspect is kept;
//a scaled edge is rounded DOWN to a multiple of 64 (a clean mip chain), never up past the fit.
//`layout` (optional, see LEGACY_LAYOUT) is what each array costs per texel: the budget is over the
//sum of all four (with mips), the per-array ceiling over the widest one.
ALand.runtime.MaterialLibrary._fitAtlas = function(w, h, n, layout){
  var ML = ALand.runtime.MaterialLibrary;
  var cap = ML.MAX_ATLAS_RESOLUTION;
  w = Math.max(1, Math.min(w | 0, cap));
  h = Math.max(1, Math.min(h | 0, cap));
  n = Math.max(1, n | 0);
  var bpt = ML._bytesPerTexel(layout);
  //Texel-layers (w*h*n) the two limits allow: the whole budget at level 0 (mips are +1/3), and
  //one array's level 0 under MAX_ARRAY_BYTES.
  var allowTexels = Math.min(ML.ATLAS_BUDGET_MB * 1024 * 1024 * 3 / 4 / bpt.total,
                             ML.MAX_ARRAY_BYTES / bpt.widest);
  if(w * h * n <= allowTexels) return { w: w, h: h, limited: false };
  var s = Math.sqrt(allowTexels / (w * h * n));
  var snap = function(v){ v = Math.floor(v); return v >= 128 ? v - (v % 64) : Math.max(1, v); };
  return { w: snap(w * s), h: snap(h * s), limited: true };
};

//Height array bytes per texel for a library: 4 if any material's set (as `_wantStride` is told
//to see it) has an emissive map, else 1.
ALand.runtime.MaterialLibrary.prototype._wantStride = function(opts){
  opts = opts || {};
  var set = function(s){ return !!(s && s.emissive); };
  if(opts.extra && set(opts.extra)) return 4;
  for(var i = 0; i < this.materials.length; i++){
    var m = this.materials[i];
    if(!m) continue;
    if(opts.index === i && opts.set){ if(set(opts.set)) return 4; continue; }
    if(m._sources ? set(m._sources) : m._hasEmissive) return 4;
  }
  return 1;
};

//This library's layout right now (see LEGACY_LAYOUT).
ALand.runtime.MaterialLibrary.prototype._layout = function(heightStride){
  return { color: this._colorBytes || 4, height: heightStride || this._heightStride || 4 };
};

//One rasterized layer's height bytes (always RGBA from _rasterizeLayer) in the array's own
//stride: the R channel alone for R8. Same bytes, so the GPU and the CPU twin read identical values.
ALand.runtime.MaterialLibrary._packHeight = function(rgba, stride){
  if(stride === 4) return rgba;
  var out = new Uint8Array(rgba.length >> 2);
  for(var i = 0, j = 0; j < out.length; i += 4, j++) out[j] = rgba[i];
  return out;
};

//The size the atlas WANTS: the largest retained source across every material (optionally with
//material `index` seen as `set` instead, and/or one more `extra` set about to be appended),
//fitted to the count. Null when no material has a decodable source.
ALand.runtime.MaterialLibrary.prototype._targetAtlas = function(opts){
  opts = opts || {};
  var ML = ALand.runtime.MaterialLibrary;
  var w = 0, h = 0, n = this.materials.length;
  var take = function(set){
    var s = ML._maxSize(set);
    if(!s) return;
    if(s.w > w) w = s.w;
    if(s.h > h) h = s.h;
  };
  for(var i = 0; i < n; i++){
    take((opts.index === i && opts.set) ? opts.set : (this.materials[i] && this.materials[i]._sources));
  }
  if(opts.extra){ take(opts.extra); n++; }
  if(!w || !h) return null;
  var stride = this._wantStride(opts);
  var fit = ML._fitAtlas(w, h, n, this._layout(stride));
  fit.heightStride = stride;
  fit.naturalW = Math.min(w, ML.MAX_ATLAS_RESOLUTION);
  fit.naturalH = Math.min(h, ML.MAX_ATLAS_RESOLUTION);
  fit.n = n;
  return fit;
};

//Say so when the budget, not the maps, decided the atlas size — otherwise "my textures got
//blurry when I added one more" has no explanation anywhere.
ALand.runtime.MaterialLibrary._reportFit = function(fit){
  if(!fit || !fit.limited) return;
  var ML = ALand.runtime.MaterialLibrary;
  console.warn('[a-land] MaterialLibrary: ' + fit.n + ' materials at ' + fit.naturalW + 'x' + fit.naturalH +
               ' would not fit the GPU texture budget; the atlas is held to ' + fit.w + 'x' + fit.h +
               ' (files on disk keep full resolution). Raise MaterialLibrary.ATLAS_BUDGET_MB (now ' +
               ML.ATLAS_BUDGET_MB + ') on a card with VRAM to spare, or use fewer/smaller maps.');
};

//Approximate GPU cost of the four arrays at (w,h,depth), including the ~1.33x mip tail.
//Reported on load/append so a project that quietly asks for a gigabyte says so. `layout`
//(see LEGACY_LAYOUT) defaults to four RGBA8 arrays. `heightW/heightH` (optional) are the height
//array's own size when it differs from the colour arrays' (a shipped world's KTX2 arrays).
ALand.runtime.MaterialLibrary.vramEstimateMB = function(w, h, depth, layout, heightW, heightH){
  layout = layout || ALand.runtime.MaterialLibrary.LEGACY_LAYOUT;
  var hw = heightW || w, hh = heightH || h;
  var bytes = (w * h * 3 * (layout.color || 4) + hw * hh * (layout.height || 4)) * depth;
  return (bytes * 4 / 3) / (1024 * 1024);
};

//What this library holds right now, by the same arithmetic.
ALand.runtime.MaterialLibrary.prototype.vramMB = function(){
  var n = Math.max(this.materials.length, 1);
  if(this.precompiled){
    var p = this.precompiled;
    return ALand.runtime.MaterialLibrary.vramEstimateMB(p.width, p.height, n, this._layout(), this._w, this._h);
  }
  return ALand.runtime.MaterialLibrary.vramEstimateMB(this._w || 1, this._h || 1, n, this._layout());
};

//`channels` 1 = R8 (the height array when nothing is emissive), else RGBA8.
ALand.runtime.MaterialLibrary._makeArrayTex = function(data, w, h, depth, channels){
  var tex = new THREE.DataArrayTexture(data, w, h, depth);
  if(channels === 1){
    tex.format = THREE.RedFormat;
    //Rows of an R8 layer are w bytes, not a multiple of 4 for every w (the 1x1 all-failed
    //fallback, an odd import): the default UNPACK_ALIGNMENT of 4 would skew every row.
    tex.unpackAlignment = 1;
  } else {
    tex.format = THREE.RGBAFormat;
  }
  tex.type = THREE.UnsignedByteType;
  //Trilinear sampling between mip levels. Mipmaps cut shimmer at distance
  //and let the GPU pick a sane LOD per fragment based on UV derivatives.
  //Anisotropy keeps grazing-angle texels (cliff faces, distant ground)
  //from blurring more than they need to.
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = ALand.runtime.MaterialLibrary._maxAnisotropy || 16;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  //Marks the first real GPU upload, after which updateMaterial may re-upload one layer.
  tex.onUpdate = function(){ tex._alandUploaded = true; };
  return tex;
};

//Append a material to a LIVE library, in-browser, so an imported PBR set paints
//immediately. `images` = { albedo, normal, orm, height } as HTMLImageElement /
//ImageBitmap / HTMLCanvasElement (any drawImage-able source); every map is optional
//and falls back to a neutral fill. Each map is rescaled to the library's resolution
//(the first material's, or the imported albedo's if the library is empty). The four
//DataArrayTextures have an immutable depth, so this rebuilds them at depth n+1 and
//disposes the old ones; the director must re-bind the new arrays via refreshMaterials().
//opts (optional): { normalFlipY:bool, ormRouting:{ ao:'r'|'g'|'b', rough, metal } }.
//normalFlipY converts a DirectX (-Y) normal map to the OpenGL (+Y) convention the shader
//expects by flipping the green channel. ormRouting swizzles a combined ORM whose channels
//aren't in canonical R=AO,G=Rough,B=Metal order. An emissive map (images.emissive) is packed
//into the height layer's G/B/A and glows at spec.emissiveIntensity nits.
//Returns the new material's layer index.
//Rasterize a single material's four map layers to RGBA byte buffers at (w,h), applying the
//neutral fallbacks, the DX→GL normal flip (opts.normalFlipY), and ORM channel routing
//(opts.ormRouting). Shared by addMaterial (append) and updateMaterial (in-place rewrite) so
//the two paths can never drift. Returns { aData, nData, oData, hData, hasHeight, hasEmissive }.
//The one way to ask "does this material carry a height map?". A material imported this
//session has only the in-memory flag (its bytes aren't on disk yet); one loaded from
//map.json has only the path. Neither alone is the answer.
ALand.runtime.MaterialLibrary.hasHeightImage = function(mat){
  return !!(mat && (mat._hasHeightImage || typeof mat.height === 'string'));
};

//Same question for the emissive map (packed into the height array's G/B/A; see _rasterizeLayer).
ALand.runtime.MaterialLibrary.hasEmissiveImage = function(mat){
  return !!(mat && (mat._emissiveImage || typeof mat.emissive === 'string'));
};

//How much of the 0..1 range a height map actually uses, as { lo, hi } in 0..1.
//
//Replaces the old _isConstantMap: "the map holds no information" is just the degenerate end
//of "how much range does the map use", and folding the two into one pass means the constant
//check and the normalization can never disagree about what counts as relief.
//
//WHY THIS EXISTS. The shader's height blend decides which material wins a texel from
//`weight + HB_S * height`, so the height term can only ever outvote a coverage difference
//if it spans a comparable range. Real height maps do not: rock, sand and gravel all cluster
//around mid-grey, using maybe 0.3 of the byte range, so the height signal was worth ~0.3
//weight units against a weight axis that spans 1.0. At 90/10 coverage the minority material
//was arithmetically unreachable — it went to exactly zero, and every transition read as a
//plain cross-fade no matter what heightBlend said. Normalizing each map to its own range
//makes the blend behave the same for every material regardless of how its author exposed it.
//
//PERCENTILES, not min/max: one stray black texel (a seam, a compression artifact, a baked-in
//cavity) would otherwise stretch the range and flatten everything else back out. 2%/98% over
//a 256-bin histogram of the R channel — one pass over a layer we are already walking.
//
//Returns null when the map carries no usable relief at all (constant, or a range so narrow
//that normalizing it would just amplify quantization noise into a hard argmax — which is the
//"binary transitions" bug in a new costume). The caller treats that as "no height map".
ALand.runtime.MaterialLibrary._HEIGHT_PCT = 0.02;     //tail trimmed at each end
ALand.runtime.MaterialLibrary._HEIGHT_MIN_RANGE = 8;  //bytes: below this there is no relief
ALand.runtime.MaterialLibrary._heightRange = function(data){
  if(!data || data.length < 8) return null;
  var hist = new Uint32Array(256), n = 0, i;
  for(i = 0; i < data.length; i += 4){ hist[data[i]]++; n++; }
  if(!n) return null;
  var trim = Math.floor(n * ALand.runtime.MaterialLibrary._HEIGHT_PCT);
  var lo = 0, hi = 255, acc = 0;
  for(i = 0; i < 256; i++){ acc += hist[i]; if(acc > trim){ lo = i; break; } }
  acc = 0;
  for(i = 255; i >= 0; i--){ acc += hist[i]; if(acc > trim){ hi = i; break; } }
  if(hi - lo < ALand.runtime.MaterialLibrary._HEIGHT_MIN_RANGE) return null;
  return { lo: lo / 255, hi: hi / 255 };
};

//Pixel dimensions of any drawImage-able source, or null.
ALand.runtime.MaterialLibrary._imageSize = function(img){
  if(!img) return null;
  var w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
  return (w && h) ? { w: w, h: h } : null;
};

//Largest width/height across a { albedo, normal, orm, height, emissive } set. Null when the
//set is empty. Width and height are maxed INDEPENDENTLY: a set whose albedo is 2048x2048 and
//whose ORM is 1024x2048 wants a 2048x2048 layer, and rescaling the odd one out is free.
ALand.runtime.MaterialLibrary._maxSize = function(images){
  var best = null;
  ['albedo', 'normal', 'orm', 'height', 'emissive'].forEach(function(k){
    var s = ALand.runtime.MaterialLibrary._imageSize(images && images[k]);
    if(!s) return;
    if(!best) best = { w: s.w, h: s.h };
    else { if(s.w > best.w) best.w = s.w; if(s.h > best.h) best.h = s.h; }
  });
  return best;
};

ALand.runtime.MaterialLibrary.prototype._rasterizeLayer = function(images, opts, w, h){
  images = images || {}; opts = opts || {};
  var bytesPerLayer = w * h * 4;
  var canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  //⚠ A SOFTWARE CANVAS, AND IT IS FREED BEFORE THIS RETURNS. Every caller reads the pixels
  //straight back (getImageData), which is exactly what willReadFrequently is for: without it a
  //browser may put the canvas on the GPU, read each layer back across the bus, and keep a
  //layer-sized GPU surface alive per call until the garbage collector gets to it. Compile Land
  //calls this once per material at the array size (4096² is 64 MB a surface), one material after
  //another — Firefox's GPU process ran out and took the browser down with it (2026-11-29).
  var ctx = canvas.getContext('2d', { willReadFrequently: true });

  function solid(r, g, b, a){
    var arr = new Uint8Array(bytesPerLayer);
    for(var i = 0; i < bytesPerLayer; i += 4){ arr[i]=r; arr[i+1]=g; arr[i+2]=b; arr[i+3]=a; }
    return arr;
  }
  //drawImage with explicit w,h rescales any source to the library resolution.
  //`fallback` is a THUNK, not a value: this runs once per material on the load path now, and
  //eagerly building a full-size neutral fill for a map that turned out to be present would
  //allocate (and immediately discard) four layer-sized buffers per material — 64MB of
  //garbage per material at 2048².
  function rasterize(img, fallback){
    if(!img) return fallback();
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    return ctx.getImageData(0, 0, w, h).data;
  }

  //Neutral fills: grey albedo, +Z normal, ORM = AO 1 / rough 0.9 / metal 0, mid height.
  //ROUGHNESS 230, NOT 128. A material with no ORM map is ground — dirt, grass, rock, sand —
  //and ground sits at 0.85-1.0. The old 0.5 fill is polished-stone territory, and since it
  //applies to every un-authored material at once, the whole world picked up a broad specular
  //sheet under a low sun. This is the DEFAULT for missing data, not a clamp: an authored ORM
  //map still says whatever it says, and terrain.frag's max(orm.g, 0.05) floor is a separate
  //guard against the D-term singularity at perfect smoothness.
  //opts.heightOnly: the precompiled path, whose colour maps come baked. Skip them (and their
  //layer-sized neutral fills) entirely.
  var aData = opts.heightOnly ? null : rasterize(images.albedo, function(){ return solid(128, 128, 128, 255); });
  var nData = opts.heightOnly ? null : rasterize(images.normal, function(){ return solid(128, 128, 255, 255); });
  var oData = opts.heightOnly ? null : rasterize(images.orm,    function(){ return solid(255, 230, 0,   255); });
  //opts.colorOnly: the compile's KTX2 pass, which ships albedo/normal/ORM only. Skip the height
  //and emissive layers it would throw away (one or two more layer-sized buffers per material).
  if(opts.colorOnly){
    _alFreeCanvas(canvas);
    return _alSwizzle({ aData: aData, nData: nData, oData: oData }, images, opts);
  }
  var hasHeight = !!images.height;
  //Mid-grey 128 = "neutral surface" in the POM convention (1.0 = at the surface, 0.0 =
  //deepest valley), so a material with no height map costs a constant offset you can't see.
  var hData = rasterize(images.height, function(){ return solid(128, 128, 128, 255); });
  //A height map that decodes to ONE constant value is not relief — it is a placeholder.
  //Every scaffolded world ships materials/<name>/height.png as flat mid-grey 128, and users
  //import flat maps too. Treating those as "has height" switched height BLENDING on for
  //them (heightBlend 0.3), and since every such material scores the same constant height,
  //the blend degenerated to a hard argmax on coverage — the "binary transitions" bug. Cost
  //is one linear scan of a layer at author time, on a path that already touched every byte.
  //
  //The same scan now also measures how much of the range the map uses (_heightRange), which
  //the shader needs to normalize it — and "no usable range" subsumes "constant", so this one
  //test replaces the old _isConstantMap call.
  var hRange = hasHeight ? ALand.runtime.MaterialLibrary._heightRange(hData) : null;
  if(hasHeight && !hRange) hasHeight = false;

  //EMISSIVE RIDES IN THE HEIGHT ARRAY'S SPARE CHANNELS. Every reader of the height array takes
  //.r only (terrain.vert's displacement, triplanarHeight, _heightRange above), so G/B/A carry
  //the emissive map's sRGB colour and the terrain needs no fifth array and no new sampler (the
  //frag has none to spare). Zero when there is no emissive map: black emits nothing. Written
  //AFTER _heightRange, which reads R alone anyway.
  var hasEmissive = !!images.emissive;
  var eData = hasEmissive ? rasterize(images.emissive, function(){ return null; }) : null;
  for(var ei = 0; ei < hData.length; ei += 4){
    hData[ei + 1] = eData ? eData[ei]     : 0;
    hData[ei + 2] = eData ? eData[ei + 1] : 0;
    hData[ei + 3] = eData ? eData[ei + 2] : 0;
  }

  _alFreeCanvas(canvas);
  var out = _alSwizzle({ aData: aData, nData: nData, oData: oData }, images, opts);
  out.hData = hData; out.hasHeight = hasHeight; out.hasEmissive = hasEmissive;
  out.heightLo = hRange ? hRange.lo : 0; out.heightHi = hRange ? hRange.hi : 1;
  return out;
};
//Release a canvas's backing store NOW rather than whenever the collector runs (a 0×0 canvas holds
//nothing). The layer bytes already read out of it are plain arrays and stay valid.
function _alFreeCanvas(canvas){ try { canvas.width = 0; canvas.height = 0; } catch(e){} }
//The colour layers' fix-ups, shared by the full and the colour-only rasterization:
//DX→GL normal (flip green; a no-op on the flat fallback, which is symmetric in G), and a combined
//ORM swizzled into canonical R=AO, G=Rough, B=Metal when the source order differs — in place, one
//texel at a time (the old copy of the whole layer to swizzle from was one more layer-sized buffer).
function _alSwizzle(out, images, opts){
  var nData = out.nData, oData = out.oData;
  if(opts.normalFlipY && images.normal && nData){
    for(var ni = 0; ni < nData.length; ni += 4) nData[ni+1] = 255 - nData[ni+1];
  }
  if(images.orm && opts.ormRouting && oData){
    var CH = { r:0, g:1, b:2 }, rt = opts.ormRouting;
    var ao = CH[rt.ao] != null ? CH[rt.ao] : 0,
        rg = CH[rt.rough] != null ? CH[rt.rough] : 1,
        mt = CH[rt.metal] != null ? CH[rt.metal] : 2;
    if(ao !== 0 || rg !== 1 || mt !== 2){
      for(var oi = 0; oi < oData.length; oi += 4){
        var c0 = oData[oi], c1 = oData[oi + 1], c2 = oData[oi + 2];
        oData[oi]     = ao === 0 ? c0 : (ao === 1 ? c1 : c2);
        oData[oi + 1] = rg === 0 ? c0 : (rg === 1 ? c1 : c2);
        oData[oi + 2] = mt === 0 ? c0 : (mt === 1 ? c1 : c2);
      }
    }
  }
  return out;
}

//Grow (or shrink) the atlas to (newW,newH), re-rasterizing EVERY existing layer from its
//retained `_sources` at the new size. The four DataArrayTextures have an immutable size, so
//this rebuilds and disposes them; the caller must re-bind via director.refreshMaterials(),
//exactly as addMaterial already requires.
//
//This is what lets a 2048² import into a world whose placeholders are 64² keep its detail:
//without it, addMaterial would have to rescale the newcomer DOWN to the incumbent's size,
//and there was no path that ever grew _w. Re-rasterizing from _sources (rather than
//upscaling the packed bytes) means every material that HAS a high-res original gets its
//real pixels back, not an interpolation of what fitted in the old atlas.
//
//No-op when the size already matches and the height stride (R8 vs RGBA8, see _wantStride) is
//still right; `force` rebuilds anyway. Returns true if the atlas actually changed.
ALand.runtime.MaterialLibrary.prototype._resizeAtlas = function(newW, newH, force){
  var ML = ALand.runtime.MaterialLibrary;
  var cap = ML.MAX_ATLAS_RESOLUTION;
  newW = Math.max(1, Math.min(newW | 0, cap));
  newH = Math.max(1, Math.min(newH | 0, cap));
  var stride = this._wantStride();
  if(!force && newW === this._w && newH === this._h && stride === this._heightStride) return false;

  var n = this.materials.length;
  var bytesPerLayer = newW * newH * 4;
  var heightPerLayer = newW * newH * stride;
  var albedoData = new Uint8Array(bytesPerLayer * n);
  var normalData = new Uint8Array(bytesPerLayer * n);
  var ormData    = new Uint8Array(bytesPerLayer * n);
  var heightData = new Uint8Array(heightPerLayer * n);

  for(var k = 0; k < n; k++){
    var mat = this.materials[k];
    var lay = this._rasterizeLayer(mat._sources || {},
                                   { normalFlipY: !!mat._normalFlipY, ormRouting: mat._ormRouting },
                                   newW, newH);
    var off = k * bytesPerLayer;
    albedoData.set(lay.aData, off);
    normalData.set(lay.nData, off);
    ormData.set(   lay.oData, off);
    heightData.set(ML._packHeight(lay.hData, stride), k * heightPerLayer);
    //A material re-rasterized at a new size can change its verdict on relief only if its
    //source was already flat, so this is stable — but keep the flags derived from the bytes
    //that actually reached the atlas rather than from a stale earlier pass.
    if(this.hasHeight) this.hasHeight[k] = lay.hasHeight ? 1 : 0;
    this._setHeightRange(k, lay);
    mat._hasEmissive = lay.hasEmissive;
    if(this.heightBlend){
      this.heightBlend[k] = ALand.runtime.MaterialLibrary._resolveHeightBlend(
        mat, lay.hasHeight ? 1 : 0);
    }
  }

  if(this.albedoArray) this.albedoArray.dispose();
  if(this.normalArray) this.normalArray.dispose();
  if(this.ormArray)    this.ormArray.dispose();
  if(this.heightArray) this.heightArray.dispose();
  this.albedoArray = ALand.runtime.MaterialLibrary._makeArrayTex(albedoData, newW, newH, n);
  this.albedoArray.colorSpace = THREE.SRGBColorSpace;
  this.normalArray = ALand.runtime.MaterialLibrary._makeArrayTex(normalData, newW, newH, n);
  this.ormArray    = ALand.runtime.MaterialLibrary._makeArrayTex(ormData,    newW, newH, n);
  this.heightArray = ALand.runtime.MaterialLibrary._makeArrayTex(heightData, newW, newH, n, stride);

  var oldW = this._w, oldH = this._h;
  this._w = newW; this._h = newH;
  this._heightStride = stride;
  this._albedoData = albedoData;
  this._normalData = normalData;
  this._ormData    = ormData;
  this._heightData = heightData;
  this._buildParamsTex();

  console.info('[a-land] MaterialLibrary atlas ' + (oldW ? oldW + 'x' + oldH : 'none') +
               ' → ' + newW + 'x' + newH + ' (' + n + ' materials, height ' + (stride === 1 ? 'R8' : 'RGBA8') +
               ', ~' + this.vramMB().toFixed(0) + 'MB VRAM)');
  return true;
};

//Precompiled (KTX2) libraries are read-only: their colour arrays are compressed on disk and
//cannot be re-rasterized. Shipped worlds never author; this is the guard if something tries.
ALand.runtime.MaterialLibrary.prototype._refuseIfPrecompiled = function(what){
  if(!this.precompiled) return false;
  console.warn('[a-land] MaterialLibrary.' + what + ': this library was loaded from compiled KTX2 ' +
               'arrays and cannot be edited (the editor loads the project, never a build)');
  return true;
};

ALand.runtime.MaterialLibrary.prototype.addMaterial = function(spec, images, opts){
  spec = spec || {};
  images = images || {};
  opts = opts || {};

  //Target resolution: the larger of the library's current atlas and this import, so a
  //high-res material keeps its pixels instead of being crushed to whatever the incumbent
  //placeholders happened to be. Growing re-rasterizes the existing layers first (from their
  //own sources, so they gain back any detail the old atlas was clipping).
  //...fitted to the GPU budget for the NEW count (see ATLAS_BUDGET_MB): the one import that
  //tips the library over it shrinks every layer a little rather than failing all of them.
  var ML = ALand.runtime.MaterialLibrary;
  if(this._refuseIfPrecompiled('addMaterial')) return -1;
  var target = this._targetAtlas({ extra: images });
  if(!this._w && !target) throw new Error('a-land addMaterial: need at least one map image');
  var w = target ? target.w : this._w, h = target ? target.h : this._h;
  //The first emissive material turns the height array from R8 into RGBA8 (its colour rides in
  //G/B/A), which needs every layer's emissive bytes: re-rasterize, exactly like a resize.
  var stride = this._wantStride({ extra: images });
  //Size changed → every layer is re-rasterized from its source once the new material is in
  //the list (below). Copying the old layers into an n+1 buffer first would be wasted work and,
  //right at the budget, a second full-size allocation.
  var resize = !!this._w && (w !== this._w || h !== this._h || stride !== this._heightStride);
  var bytesPerLayer = w * h * 4;
  var heightPerLayer = w * h * stride;

  var lay = this._rasterizeLayer(images, opts, w, h);
  var aData = lay.aData, nData = lay.nData, oData = lay.oData, hData = lay.hData;
  var hasHeight = lay.hasHeight;

  var n = this.materials.length;
  var newN = n + 1;
  if(!resize){
    var albedoData = new Uint8Array(bytesPerLayer * newN);
    var normalData = new Uint8Array(bytesPerLayer * newN);
    var ormData    = new Uint8Array(bytesPerLayer * newN);
    var heightData = new Uint8Array(heightPerLayer * newN);
    if(n > 0 && this._albedoData){
      albedoData.set(this._albedoData.subarray(0, bytesPerLayer * n), 0);
      normalData.set(this._normalData.subarray(0, bytesPerLayer * n), 0);
      ormData.set(   this._ormData.subarray(   0, bytesPerLayer * n), 0);
      heightData.set(this._heightData.subarray(0, heightPerLayer * n), 0);
    }
    albedoData.set(aData, n * bytesPerLayer);
    normalData.set(nData, n * bytesPerLayer);
    ormData.set(   oData, n * bytesPerLayer);
    heightData.set(ML._packHeight(hData, stride), n * heightPerLayer);

    //Swap the array textures (depth is immutable → rebuild + dispose old).
    if(this.albedoArray) this.albedoArray.dispose();
    if(this.normalArray) this.normalArray.dispose();
    if(this.ormArray)    this.ormArray.dispose();
    if(this.heightArray) this.heightArray.dispose();
    this.albedoArray = ML._makeArrayTex(albedoData, w, h, newN);
    this.albedoArray.colorSpace = THREE.SRGBColorSpace;
    this.normalArray = ML._makeArrayTex(normalData, w, h, newN);
    this.ormArray    = ML._makeArrayTex(ormData,    w, h, newN);
    this.heightArray = ML._makeArrayTex(heightData, w, h, newN, stride);

    this._w = w; this._h = h;
    this._heightStride = stride;
    this._albedoData = albedoData;
    this._normalData = normalData;
    this._ormData    = ormData;
    this._heightData = heightData;
  }

  //Uniquify the name so getIndex stays unambiguous.
  var name = spec.name || ('material_' + n);
  if(this.indexByName[name] !== undefined){
    var base = name, k = 2;
    while(this.indexByName[base + ' ' + k] !== undefined) k++;
    name = base + ' ' + k;
  }
  var tiling      = (spec.tiling      != null) ? spec.tiling      : ALand.runtime.MaterialLibrary._TILING_DEFAULT;
  var heightBlend = (spec.heightBlend != null) ? spec.heightBlend
                    : ALand.runtime.MaterialLibrary._resolveHeightBlend(null, hasHeight ? 1 : 0);
  var dispScale   = (spec.displacementScale != null) ? spec.displacementScale : 0.15;
  //`height` is a PATH STRING in the map.json contract, and this object IS the map.json entry
  //(TerrainDirector hands mapJson.materials straight to the constructor). Setting it to
  //boolean true — as this used to — meant any writer of the live mapJson that isn't
  //saveMaterials persisted `"height": true` for a freshly imported material, alongside no
  //albedo/normal/orm at all, and the next open tried to fetch baseUrl + "undefined".
  //"This material has a height image" lives on _hasHeightImage; saveMaterials fills in the
  //real path once the bytes are on disk.
  var mat = { name: name, tiling: tiling, heightBlend: heightBlend,
              displacementScale: dispScale };
  mat._hasHeightImage = !!hasHeight;
  if(spec.heightBlend != null) mat._hbExplicit = true;
  //Emissive: the colour is packed into the height array's G/B/A (_rasterizeLayer) and the
  //strength in nits rides in paramsTex row 2. _emissiveImage retains the source for saving.
  //displacement is the authoring alias for the height map.
  if(images.emissive) mat._emissiveImage = images.emissive;
  mat._hasEmissive = !!lay.hasEmissive;
  if(spec.emissiveIntensity != null) mat.emissiveIntensity = +spec.emissiveIntensity;
  if(hasHeight) mat.displacement = true;
  //Acoustic profile (optional; see core/acoustics.js): surfaceType names a preset absorption
  //row, acoustic {low,mid,high} overrides it outright. Consumed by the sound probe bake +
  //soundscape export (acoustics.resolve falls back to 'default' when both are unset).
  if(spec.surfaceType) mat.surfaceType = spec.surfaceType;
  //Written only when OFF, the same way map.json carries it (see stochasticOf).
  if(spec.stochasticTiling === false) mat.stochasticTiling = false;
  if(spec.porosity != null) mat.porosity = spec.porosity;
  if(spec.capillaryRiseM != null) mat.capillaryRiseM = spec.capillaryRiseM;
  if(spec.acoustic) mat.acoustic = spec.acoustic;
  //Movement profile (optional; see core/movement.js): same surfaceType tag names the
  //preset row, movement {…} partially overrides it. Consumed by the navmesh bake +
  //runtime avatar queries (resolveMovement falls back to 'default' when unset).
  if(spec.movement) mat.movement = spec.movement;
  //Folder is an editor-side organizational tag (null = unfiled). Retain the decoded source
  //images + the flip/routing opts so the New Material editor can Edit this material later
  //(re-rasterize a layer) and so ensureThumb() can render its preview ball on demand.
  mat.folder = (spec.folder != null) ? spec.folder : null;
  mat._sources = { albedo: images.albedo || null, normal: images.normal || null,
                   orm: images.orm || null, height: images.height || null,
                   emissive: images.emissive || null };
  //Mirrored onto plain fields as well as the internal ones so they survive cleanMapJson.
  mat._normalFlipY = !!opts.normalFlipY;
  mat._ormRouting  = opts.ormRouting || null;
  mat.normalFlipY  = mat._normalFlipY;
  if(mat._ormRouting) mat.ormRouting = mat._ormRouting;
  this.materials.push(mat);
  this.indexByName[name] = n;

  var t = new Float32Array(newN); t.set(this.tiling); t[n] = tiling; this.tiling = t;
  var b = new Float32Array(newN); b.set(this.heightBlend); b[n] = heightBlend; this.heightBlend = b;
  var d = new Float32Array(newN); d.set(this.dispScale); d[n] = dispScale; this.dispScale = d;
  var hh = new Uint8Array(newN); hh.set(this.hasHeight); hh[n] = hasHeight ? 1 : 0; this.hasHeight = hh;
  var hl = new Float32Array(newN); hl.set(this.heightLo); this.heightLo = hl;
  var hg = new Float32Array(newN); hg.set(this.heightHi); this.heightHi = hg;
  this._setHeightRange(n, lay);
  //_resizeAtlas re-rasterizes all newN layers (this one included, from mat._sources) and
  //republishes the param table itself.
  if(resize) this._resizeAtlas(w, h, true);
  else this._buildParamsTex();
  ML._reportFit(target);

  this.ready = true;
  console.info('[a-land] MaterialLibrary.addMaterial "' + name + '" → index ' + n +
               ' (' + w + 'x' + h + ', ' + newN + ' total)');
  return n;
};

//Re-author an EXISTING material in place (the New Material editor's "Update" path). Unlike
//addMaterial this keeps the layer index — so painted splat references stay valid — and
//overwrites that one layer's bytes in the packed buffers, then flags the four
//DataArrayTextures for re-upload (no depth change → no rebuild/dispose). Any map omitted
//from `images` falls back to the material's retained source, so editing just the tiling or
//swapping a single map leaves the rest untouched. spec may carry name/tiling/folder; opts
//may carry normalFlipY/ormRouting (defaulting to the material's stored values). Renaming is
//intentionally NOT handled here (it would dangle name-keyed splat refs) — name is fixed.
//Returns the (unchanged) index.
ALand.runtime.MaterialLibrary.prototype.updateMaterial = function(index, spec, images, opts){
  spec = spec || {}; images = images || {}; opts = opts || {};
  if(this._refuseIfPrecompiled('updateMaterial')) return index;
  var mat = this.materials[index];
  if(!mat || !this._w){ console.warn('[a-land] updateMaterial: no such material / library not loaded'); return index; }
  var w = this._w, h = this._h;
  var bytesPerLayer = w * h * 4;
  var src = mat._sources || {};

  //Merge new picks over retained sources. normalFlipY/ormRouting default to the stored config
  //so a metadata-only edit doesn't silently undo a prior flip/route.
  var merged = {
    albedo:   images.albedo   || src.albedo   || null,
    normal:   images.normal   || src.normal   || null,
    orm:      images.orm      || src.orm      || null,
    height:   images.height   || src.height   || null,
    //spec.clearEmissive drops the map (the only way to take one away again: a missing pick
    //means "keep what it had", like every other slot).
    emissive: spec.clearEmissive ? null : (images.emissive || src.emissive || null)
  };
  var flipY    = (opts.normalFlipY   !== undefined) ? !!opts.normalFlipY : !!mat._normalFlipY;
  var routing  = (opts.ormRouting    !== undefined) ? opts.ormRouting    : mat._ormRouting;

  //Re-picking a map bigger than the current atlas grows it, same as addMaterial — otherwise
  //"Update" would be a second way to silently downsample an import. _resizeAtlas re-rasterizes
  //from _sources, so this must run BEFORE _sources is replaced with `merged` below, and w/h
  //must be re-read from the (possibly new) atlas afterwards.
  //The target is fitted to the budget like everywhere else, and may also SHRINK: replacing the
  //library's only 4K map with a 1K one hands the other layers their memory back.
  var target = this._targetAtlas({ index: index, set: merged });
  var resized = false;
  if(target && (target.w !== w || target.h !== h)){
    resized = true;
    this._resizeAtlas(target.w, target.h);
    w = this._w; h = this._h; bytesPerLayer = w * h * 4;
    ALand.runtime.MaterialLibrary._reportFit(target);
  }

  var lay = this._rasterizeLayer(merged, { normalFlipY: flipY, ormRouting: routing }, w, h);
  var off = index * bytesPerLayer;
  var hs = this._heightStride || 4;
  this._albedoData.set(lay.aData, off);
  this._normalData.set(lay.nData, off);
  this._ormData.set(   lay.oData, off);
  this._heightData.set(ALand.runtime.MaterialLibrary._packHeight(lay.hData, hs), index * w * h * hs);
  //The arrays share these backing buffers (see _makeArrayTex) → flag for GPU re-upload.
  //ONLY THIS LAYER when the atlas kept its size: a whole-array upload of four multi-GB
  //arrays for one material edit was a crash-hunt suspect (2026-11-29). addLayerUpdate is
  //safe only on an array that has already been uploaded once — on a fresh one three.js
  //would upload just the listed layers and leave the rest undefined — so a resized atlas
  //(new arrays) and a never-uploaded array take the full path.
  [this.albedoArray, this.normalArray, this.ormArray, this.heightArray].forEach(function(arr){
    if(!arr) return;
    //`_alandUploaded` is stamped by onUpdate (see _makeArrayTex) after the first real upload.
    if(!resized && arr._alandUploaded && typeof arr.addLayerUpdate === 'function') arr.addLayerUpdate(index);
    arr.needsUpdate = true;
  });

  //Update metadata + retained state. Name is deliberately left alone.
  if(spec.tiling != null){ mat.tiling = spec.tiling; if(this.tiling) this.tiling[index] = spec.tiling; }
  //undefined = leave alone (the field wasn't part of this edit); null = clear back to AUTO,
  //which the modal's blank height-blend field means. Without the null case _hbExplicit could
  //be set but never unset, so a material could never be handed back to the automatic default.
  if(spec.heightBlend !== undefined){
    if(spec.heightBlend === null){ delete mat.heightBlend; delete mat._hbExplicit; }
    else { mat.heightBlend = spec.heightBlend; mat._hbExplicit = true; }
  }
  if(spec.displacementScale != null){ mat.displacementScale = spec.displacementScale; if(this.dispScale) this.dispScale[index] = spec.displacementScale; }
  //undefined = leave alone; false = plain tiling; anything else = back to the default (on),
  //which map.json spells by leaving the field out. paramsTex row 3 is republished below.
  if(spec.stochasticTiling !== undefined){
    if(spec.stochasticTiling === false) mat.stochasticTiling = false; else delete mat.stochasticTiling;
  }
  if(spec.folder !== undefined) mat.folder = spec.folder;
  //Acoustic profile: undefined = leave alone; null = clear back to the type default.
  if(spec.surfaceType !== undefined){ if(spec.surfaceType) mat.surfaceType = spec.surfaceType; else delete mat.surfaceType; }
  //Wetness overrides: undefined = leave alone; null = back to the surfaceType's value.
  if(spec.porosity !== undefined){ if(spec.porosity != null) mat.porosity = spec.porosity; else delete mat.porosity; }
  if(spec.capillaryRiseM !== undefined){ if(spec.capillaryRiseM != null) mat.capillaryRiseM = spec.capillaryRiseM; else delete mat.capillaryRiseM; }
  if(spec.acoustic !== undefined){ if(spec.acoustic) mat.acoustic = spec.acoustic; else delete mat.acoustic; }
  if(spec.movement !== undefined){ if(spec.movement) mat.movement = spec.movement; else delete mat.movement; }
  //NOT mat.height — that is the on-disk path string, written by saveMaterials. See addMaterial.
  mat._hasHeightImage = !!lay.hasHeight;
  if(!lay.hasHeight) delete mat.height;
  mat.displacement = lay.hasHeight ? true : undefined;
  //Gaining or losing a height map flips the auto height-blend default (unless the strength
  //was set by hand). Republish the whole param row either way — tiling/dispScale above only
  //touched the Float32Arrays, and the shader reads paramsTex.
  if(this.hasHeight) this.hasHeight[index] = lay.hasHeight ? 1 : 0;
  this._setHeightRange(index, lay);
  if(this.heightBlend){
    this.heightBlend[index] = ALand.runtime.MaterialLibrary._resolveHeightBlend(
      mat, lay.hasHeight ? 1 : 0);
  }
  mat._hasEmissive = !!lay.hasEmissive;
  //undefined = leave alone; null = back to the default strength.
  if(spec.emissiveIntensity !== undefined){
    if(spec.emissiveIntensity != null) mat.emissiveIntensity = +spec.emissiveIntensity; else delete mat.emissiveIntensity;
  }
  this._buildParamsTex();
  if(merged.emissive) mat._emissiveImage = merged.emissive;
  else { delete mat._emissiveImage; delete mat.emissive; }
  mat._sources = merged;
  mat._normalFlipY = flipY;
  mat._ormRouting  = routing;
  //Gaining the library's first emissive map, or dropping its last, changes the height array's
  //stride (R8 ⇄ RGBA8). The layer written above went in at the OLD stride; rebuild every layer
  //from its source (now including `merged`, flip and routing) at the new one.
  if(this._wantStride() !== this._heightStride) this._resizeAtlas(this._w, this._h, true);
  //Mirror onto plain fields so cleanMapJson doesn't strip them on the way to disk.
  mat.normalFlipY = flipY;
  if(routing) mat.ormRouting = routing; else delete mat.ormRouting;
  mat._thumb = null;   //invalidate cached preview ball (underscore: never persisted to map.json)
  //The atlas layer changed, so whatever is on disk for this material is now stale. The
  //editor's save re-encodes only materials flagged here (see save.js saveMaterials), so
  //without this an Edit would keep painting the new texture while the project on disk
  //still held the old one — and the next open would silently revert it.
  mat._texDirty = true;

  console.info('[a-land] MaterialLibrary.updateMaterial "' + mat.name + '" (index ' + index + ')');
  return index;
};

//Remove a material and COMPACT the library, so ids stay a dense 0..n-1 range.
//
//This is the destructive one. A material index is not just an array position any more —
//it is written into every splat texel that paints with it, on disk and at every LOD. So
//removing index k renumbers every material above it, and every one of those ids in every
//index tile has to be rewritten to match. This function does the library half and hands
//back the mapping; the caller (editor/src/bridge/core.js removeMaterial) does the tile sweep,
//which must not be interrupted.
//
//Returns { map, removed } where map is a Uint8Array of 256 entries: old id → new id, with
//the deleted material and every unused id mapping to 255 (empty). Feed it straight through
//an index tile's bytes. Returns null if the index isn't valid.
ALand.runtime.MaterialLibrary.prototype.removeMaterial = function(index){
  var n = this.materials.length;
  if(!(index >= 0 && index < n)){
    console.warn('[a-land] removeMaterial: no material at index ' + index);
    return null;
  }
  if(this._refuseIfPrecompiled('removeMaterial')) return null;
  var removed = this.materials[index];
  var map = ALand.runtime.MaterialLibrary.removalMap(n, index);

  //Atlas bytes: shift every layer above `index` down one, then rebuild the array textures
  //(DataArrayTexture depth is immutable, same as addMaterial).
  if(this._w && this._albedoData){
    var newN = n - 1, hs = this._heightStride || 4;
    var bufs = ['_albedoData', '_normalData', '_ormData', '_heightData'];
    for(var b = 0; b < bufs.length; b++){
      var bpl = this._w * this._h * (bufs[b] === '_heightData' ? hs : 4);
      var src = this[bufs[b]];
      var dst = new Uint8Array(bpl * Math.max(newN, 1));
      if(index > 0) dst.set(src.subarray(0, bpl * index), 0);
      if(index < n - 1) dst.set(src.subarray(bpl * (index + 1), bpl * n), bpl * index);
      this[bufs[b]] = dst;
    }
    if(this.albedoArray) this.albedoArray.dispose();
    if(this.normalArray) this.normalArray.dispose();
    if(this.ormArray)    this.ormArray.dispose();
    if(this.heightArray) this.heightArray.dispose();
    var d = Math.max(newN, 1);
    this.albedoArray = ALand.runtime.MaterialLibrary._makeArrayTex(this._albedoData, this._w, this._h, d);
    this.albedoArray.colorSpace = THREE.SRGBColorSpace;
    this.normalArray = ALand.runtime.MaterialLibrary._makeArrayTex(this._normalData, this._w, this._h, d);
    this.ormArray    = ALand.runtime.MaterialLibrary._makeArrayTex(this._ormData,    this._w, this._h, d);
    this.heightArray = ALand.runtime.MaterialLibrary._makeArrayTex(this._heightData, this._w, this._h, d, hs);
  }

  //Descriptor list + the parallel parameter arrays.
  this.materials.splice(index, 1);
  var compact = function(arr, Ctor){
    if(!arr) return arr;
    var out = new Ctor(n - 1);
    for(var j = 0, w = 0; j < n; j++){ if(j !== index) out[w++] = arr[j]; }
    return out;
  };
  this.tiling      = compact(this.tiling, Float32Array);
  this.heightBlend = compact(this.heightBlend, Float32Array);
  this.dispScale   = compact(this.dispScale, Float32Array);
  this.hasHeight   = compact(this.hasHeight, Uint8Array);
  this.heightLo    = compact(this.heightLo, Float32Array);
  this.heightHi    = compact(this.heightHi, Float32Array);

  this.indexByName = {};
  for(var m = 0; m < this.materials.length; m++) this.indexByName[this.materials[m].name] = m;
  this._buildParamsTex();

  //One material fewer may be the one the budget was squeezing for (or the only big map):
  //re-fit, which hands the survivors their resolution back.
  //So may the last emissive one, which hands the height array back its R8 stride.
  if(this._w && this.materials.length){
    var target = this._targetAtlas();
    if(target && (target.w !== this._w || target.h !== this._h || target.heightStride !== this._heightStride)){
      this._resizeAtlas(target.w, target.h, true);
    }
  }

  console.info('[a-land] MaterialLibrary.removeMaterial "' + removed.name + '" (was index ' +
               index + '); ' + this.materials.length + ' remain, ids above it shifted down 1');
  return { map: map, removed: removed };
};

//The old→new id map removeMaterial(index) WILL return for a library of n materials, without
//touching the library. The editor rewrites the tiles on disk with this FIRST and only then
//compacts the live library, so the GPU arrays never change under patches still drawing the old
//ids (and a sweep that fails part-way leaves the library as it was).
ALand.runtime.MaterialLibrary.removalMap = function(n, index){
  var EMPTY = 255;
  var map = new Uint8Array(256);
  for(var i = 0; i < 256; i++) map[i] = EMPTY;      //anything unaccounted for → empty slot
  for(var k = 0; k < n; k++){
    if(k === index) continue;                        //deleted → empty
    map[k] = (k < index) ? k : (k - 1);
  }
  return map;
};

//Apply an old→new id map to one index tile's RGBA bytes, in place. Slots whose material was
//deleted become EMPTY; the caller renormalizes the matching weight half.
//Static so the editor's disk sweep can use it without a live library.
ALand.runtime.MaterialLibrary.remapIndexBytes = function(bytes, map){
  for(var i = 0; i < bytes.length; i++) bytes[i] = map[bytes[i]];
  return bytes;
};

//Zero the weight of any slot whose id went EMPTY, then renormalize the texel back to 255.
//`idx`/`idx2` are the ALREADY-REMAPPED index halves. A texel that loses everything is left
//at zero, which the shader draws as u_fallbackColor rather than inventing a material.
ALand.runtime.MaterialLibrary.renormalizeAfterRemap = function(w, w2, idx, idx2){
  var EMPTY = 255, n = w.length >> 2;
  for(var t = 0; t < n; t++){
    var o = t * 4, sum = 0, i;
    for(i = 0; i < 4; i++){
      if(idx[o + i] === EMPTY) w[o + i] = 0;
      if(idx2[o + i] === EMPTY) w2[o + i] = 0;
      sum += w[o + i] + w2[o + i];
    }
    if(sum === 0 || sum === 255) continue;
    var k = 255 / sum;
    for(i = 0; i < 4; i++){
      w[o + i]  = Math.min(255, Math.round(w[o + i] * k));
      w2[o + i] = Math.min(255, Math.round(w2[o + i] * k));
    }
  }
};

//Lazily render this material's preview "ball" to a PNG data-URL and cache it on the record
//(mat._thumb — underscored because the material IS its map.json entry, and a data-URL PNG
//does not belong in map.json). Uses the retained source images; returns null if they're unavailable (e.g. a
//material added before sources were retained) or THREE is missing. Cheap to call per card.
ALand.runtime.MaterialLibrary.prototype.ensureThumb = function(index){
  var mat = this.materials[index];
  if(!mat) return null;
  if(mat._thumb) return mat._thumb;
  var s = mat._sources;
  if(!s || (!s.albedo && !s.normal && !s.orm && !s.height)) return null;
  var png = ALand.runtime.MaterialLibrary.renderPreview(
    { albedo: s.albedo, normal: s.normal, orm: s.orm, height: s.height, emissive: s.emissive },
    { normalFlipY: !!mat._normalFlipY });
  if(png) mat._thumb = png;
  return mat._thumb || null;
};

//Render a lit PBR sphere from a set of map images → PNG data-URL, for the New Material
//preview ("material ball"). images = { albedo, normal, orm, height, emissive } as
//drawImage-able sources (any may be omitted). Uses one cached offscreen renderer/scene so
//repeated calls (as the user assigns maps) are cheap. Returns null if THREE is missing.
ALand.runtime.MaterialLibrary.renderPreview = function(images, opts){
  if(!window.THREE) return null;
  images = images || {}; opts = opts || {};
  var P = ALand.runtime.MaterialLibrary._preview;
  if(!P){
    var SIZE = 256;
    var renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
    if (typeof window !== 'undefined' && window.ALandMemWatch) window.ALandMemWatch.label(renderer, 'material thumbnails');
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));   //sharper readback
    renderer.setSize(SIZE, SIZE);
    renderer.setClearColor(0x000000, 0);
    if('outputColorSpace' in renderer) renderer.outputColorSpace = THREE.SRGBColorSpace;
    var scene = new THREE.Scene();
    //Enough segments that a displacement map visibly perturbs the silhouette. Base radius
    //< 1 (matching the live MaterialPreview) leaves headroom so displacement can't push the
    //silhouette past the frame edge.
    var geo = new THREE.SphereGeometry(0.82, 128, 96);
    geo.setAttribute('uv2', geo.attributes.uv);   //aoMap samples uv2
    var mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1, metalness: 0 });
    mat.normalScale = new THREE.Vector2(1, 1);
    var mesh = new THREE.Mesh(geo, mat);
    scene.add(mesh);
    //Soft studio lighting: ambient fill + hemisphere + key/rim directionals, and a
    //gradient image-based environment so PBR roughness/metalness read correctly.
    scene.add(new THREE.AmbientLight(0xffffff, 0.55));
    scene.add(new THREE.HemisphereLight(0xdfe6ee, 0x2a2d33, 0.9));
    var key = new THREE.DirectionalLight(0xffffff, 2.0); key.position.set(2, 3, 2); scene.add(key);
    var rim = new THREE.DirectionalLight(0xaebfff, 0.7); rim.position.set(-3, 1, -2); scene.add(rim);
    try {
      var gc = document.createElement('canvas'); gc.width = 16; gc.height = 64;
      var gg = gc.getContext('2d'); var grd = gg.createLinearGradient(0, 0, 0, 64);
      grd.addColorStop(0, '#e6ecf3'); grd.addColorStop(0.5, '#8b93a0'); grd.addColorStop(1, '#23262c');
      gg.fillStyle = grd; gg.fillRect(0, 0, 16, 64);
      var eqt = new THREE.CanvasTexture(gc); eqt.mapping = THREE.EquirectangularReflectionMapping;
      var pmrem = new THREE.PMREMGenerator(renderer);
      scene.environment = pmrem.fromEquirectangular(eqt).texture;
      eqt.dispose(); pmrem.dispose();
    } catch(e){ /* PMREM unavailable → lights still carry the preview */ }
    var cam = new THREE.PerspectiveCamera(34, 1, 0.1, 100); cam.position.set(0, 0, 3.9);
    P = ALand.runtime.MaterialLibrary._preview = { renderer: renderer, scene: scene, mesh: mesh, cam: cam, texes: [] };
  }
  //Dispose textures from the previous render.
  P.texes.forEach(function(t){ t.dispose(); }); P.texes = [];
  var mk = function(img, srgb){
    if(!img) return null;
    var t = new THREE.Texture(img);
    if(srgb && 'colorSpace' in t) t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 4; t.needsUpdate = true; P.texes.push(t); return t;
  };
  var m = P.mesh.material;
  m.map          = mk(images.albedo, true);
  m.normalMap    = mk(images.normal, false);
  //GL(+Y) vs DX(-Y): flip the green of the normal in tangent space via normalScale.y.
  m.normalScale.set(1, opts.normalFlipY ? -1 : 1);
  var orm        = mk(images.orm, false);
  m.aoMap        = orm; m.roughnessMap = orm; m.metalnessMap = orm;
  //0.9 with no ORM, matching the neutral fill addMaterial rasterizes — a thumbnail glossier
  //than the terrain it stands for is worse than no thumbnail.
  m.roughness    = orm ? 1 : 0.9;
  m.metalness    = orm ? 1 : 0.0;
  //Displacement (height): perturb the sphere so the map is visible — but gently, within the
  //0.82-radius headroom, so the displaced silhouette stays inside the frame.
  m.displacementMap   = mk(images.height, false);
  m.displacementScale = images.height ? 0.1 : 0;
  m.displacementBias  = images.height ? -0.05 : 0;
  m.emissiveMap  = mk(images.emissive, true);
  if(m.emissiveMap){ m.emissive = new THREE.Color(0xffffff); m.emissiveIntensity = 1; }
  else { m.emissive = new THREE.Color(0x000000); }
  if(!m.map) m.color = new THREE.Color(0x9a9a9a);
  m.needsUpdate = true;
  P.renderer.render(P.scene, P.cam);
  return P.renderer.domElement.toDataURL('image/png');
};

//Compose three grayscale maps into one RGBA ORM canvas (R=AO, G=Roughness, B=Metalness).
//Any channel may be omitted (defaults: AO=255, Rough=230, Metal=0). Returns a canvas
//sized to the first provided image, suitable as images.orm for addMaterial.
//Rough 230 (0.9) matches the neutral fill in addMaterial — a missing roughness channel means
//"ground", and the two paths must not disagree about what that looks like.
ALand.runtime.MaterialLibrary.packORM = function(ao, rough, metal){
  var probe = ao || rough || metal;
  if(!probe) return null;
  var w = probe.naturalWidth || probe.width, h = probe.naturalHeight || probe.height;
  var read = function(img, dfl){
    if(!img) return null;
    var c = document.createElement('canvas'); c.width = w; c.height = h;
    var g = c.getContext('2d'); g.drawImage(img, 0, 0, w, h);
    return g.getImageData(0, 0, w, h).data;
  };
  var aD = read(ao), rD = read(rough), mD = read(metal);
  var out = document.createElement('canvas'); out.width = w; out.height = h;
  var og = out.getContext('2d'); var im = og.createImageData(w, h); var d = im.data;
  for(var i = 0; i < d.length; i += 4){
    d[i]   = aD ? aD[i] : 255;
    d[i+1] = rD ? rD[i] : 230;
    d[i+2] = mD ? mD[i] : 0;
    d[i+3] = 255;
  }
  og.putImageData(im, 0, 0);
  return out;
};
