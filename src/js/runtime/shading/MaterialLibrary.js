//Loads all materials referenced in map.json and packs them into four
//THREE.DataArrayTextures (albedo, normal, ORM, height) plus a small per-material
//parameter table (paramsTex). The terrain shader samples the arrays by MATERIAL ID,
//which the splat index tiles carry per texel — the array layer index IS the id, so a
//decoded id feeds the samplers directly with no mapping step in between.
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
  for(var j = 0; j < this.materials.length; j++){
    var mj = this.materials[j];
    if(mj.heightBlend !== undefined && mj.heightBlend !== null) mj._hbExplicit = true;
    this.hasHeight[j]   = mj.height ? 1 : 0;
    this.tiling[j]      = (mj.tiling !== undefined) ? mj.tiling : 4.0;
    this.heightBlend[j] = ALand.runtime.MaterialLibrary._resolveHeightBlend(mj, this.hasHeight[j]);
    this.dispScale[j]   = (mj.displacementScale !== undefined) ? mj.displacementScale : 0.15;
  }

  //Per-material parameter table, sampled by the terrain shader as texelFetch(u_matParams,
  //ivec2(id,0),0) — see _buildParamsTex. A texture rather than a uniform array because
  //addMaterial grows the library at runtime and a statically-sized uniform array would
  //force a shader recompile on every import.
  this.paramsTex = null;
  this._buildParamsTex();
};

//Height blending is ON by default for any material that shipped a height map — its
//transitions fade by material height instead of cross-fading — and impossible for one
//that didn't. An explicit heightBlend in map.json / the material editor overrides both
//(including 0, which forces a plain cross-fade on a material that has relief); that's
//tracked as mat._hbExplicit so that later ADDING a height map to a material still turns
//blending on, while a hand-tuned strength is never silently reset.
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

//(Re)build the N×1 RGBA32F parameter table. One texel per material:
//  r = 1/tiling (UV per world unit — the shader wants the inverse of map.json "tiling")
//  g = heightBlend strength   b = displacementScale (world metres)   a = hasHeight
//Nearest, no mips, no color space: this is data, and it is read by integer texel index.
ALand.runtime.MaterialLibrary.prototype._buildParamsTex = function(){
  var n = Math.max(this.materials.length, 1);   //a 0-material library still needs a bound sampler
  var data = new Float32Array(n * 4);
  for(var i = 0; i < this.materials.length; i++){
    var t = this.tiling[i];
    data[i*4]     = (t > 0) ? 1 / t : 1/16;     //fallback matches the old unbound-channel scale
    data[i*4 + 1] = this.heightBlend[i];
    data[i*4 + 2] = this.dispScale[i];
    data[i*4 + 3] = this.hasHeight[i];
  }
  if(this.paramsTex && this.paramsTex.image && this.paramsTex.image.width === n){
    this.paramsTex.image.data.set(data);
    this.paramsTex.needsUpdate = true;
    return this.paramsTex;
  }
  if(this.paramsTex) this.paramsTex.dispose();
  var tex = new THREE.DataTexture(data, n, 1, THREE.RGBAFormat, THREE.FloatType);
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  this.paramsTex = tex;
  return tex;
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
      //Retain the decoded source images so the editor can render preview balls (ensureThumb)
      //and re-edit these materials, matching what addMaterial keeps for imported ones.
      self.materials[k]._sources = {
        albedo: imageSets[k].albedo, normal: imageSets[k].normal,
        orm: imageSets[k].orm, height: imageSets[k].height || null, emissive: null
      };
      albedoData.set(extract(imageSets[k].albedo), k * bytesPerLayer);
      normalData.set(extract(imageSets[k].normal), k * bytesPerLayer);
      ormData.set(   extract(imageSets[k].orm),    k * bytesPerLayer);
      if(imageSets[k].height){
        heightData.set(extract(imageSets[k].height), k * bytesPerLayer);
        heightsUsed++;
        self.hasHeight[k] = 1;
      } else {
        heightData.set(flatHeight, k * bytesPerLayer);
        //Declared a height path but it failed to decode → flat layer, so it has no
        //relief to blend by. Correct the provisional flag the constructor set.
        self.hasHeight[k] = 0;
      }
      self.heightBlend[k] = ALand.runtime.MaterialLibrary._resolveHeightBlend(
        self.materials[k], self.hasHeight[k]);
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
    self.heightArray = ALand.runtime.MaterialLibrary._makeArrayTex(heightData, w, h, n);

    //Retain the packed byte buffers + resolution so addMaterial() can append a layer
    //in-browser without re-extracting every existing material (see addMaterial).
    self._w = w; self._h = h;
    self._albedoData = albedoData;
    self._normalData = normalData;
    self._ormData    = ormData;
    self._heightData = heightData;

    self.ready = true;
    console.info('[a-land] MaterialLibrary loaded ' + n + ' materials (' + w + 'x' + h + ' each)' +
                 ', heights: ' + heightsUsed + '/' + n);
  });
};

//Anisotropy cap for the material DataArrayTextures. Defaults to 16 (the real max on
//every modern desktop GPU); the director raises it to renderer.capabilities.
//getMaxAnisotropy() once a renderer exists. Higher = crisper grazing-angle ground.
ALand.runtime.MaterialLibrary._maxAnisotropy = 16;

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
  tex.anisotropy = ALand.runtime.MaterialLibrary._maxAnisotropy || 16;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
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
//aren't in canonical R=AO,G=Rough,B=Metal order. An emissive map (images.emissive) is
//captured on the descriptor for future use but not sampled yet (no emissive array).
//Returns the new material's layer index.
//Rasterize a single material's four map layers to RGBA byte buffers at (w,h), applying the
//neutral fallbacks, the DX→GL normal flip (opts.normalFlipY), and ORM channel routing
//(opts.ormRouting). Shared by addMaterial (append) and updateMaterial (in-place rewrite) so
//the two paths can never drift. Returns { aData, nData, oData, hData, hasHeight }.
ALand.runtime.MaterialLibrary.prototype._rasterizeLayer = function(images, opts, w, h){
  images = images || {}; opts = opts || {};
  var bytesPerLayer = w * h * 4;
  var canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  var ctx = canvas.getContext('2d');

  function solid(r, g, b, a){
    var arr = new Uint8Array(bytesPerLayer);
    for(var i = 0; i < bytesPerLayer; i += 4){ arr[i]=r; arr[i+1]=g; arr[i+2]=b; arr[i+3]=a; }
    return arr;
  }
  //drawImage with explicit w,h rescales any source to the library resolution.
  function rasterize(img, fallback){
    if(!img) return fallback;
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    return ctx.getImageData(0, 0, w, h).data;
  }

  //Neutral fills: grey albedo, +Z normal, ORM = AO 1 / rough 0.5 / metal 0, mid height.
  var aData = rasterize(images.albedo, solid(128, 128, 128, 255));
  var nData = rasterize(images.normal, solid(128, 128, 255, 255));
  var oData = rasterize(images.orm,    solid(255, 128, 0,   255));
  var hasHeight = !!images.height;
  var hData = hasHeight ? rasterize(images.height, solid(128, 128, 128, 255))
                        : solid(128, 128, 128, 255);

  //DX→GL normal: flip green. (No-op on the flat fallback, which is symmetric in G.)
  if(opts.normalFlipY && images.normal){
    for(var ni = 0; ni < nData.length; ni += 4) nData[ni+1] = 255 - nData[ni+1];
  }
  //Swizzle a combined ORM into canonical R=AO,G=Rough,B=Metal when the source order differs.
  if(images.orm && opts.ormRouting){
    var CH = { r:0, g:1, b:2 }, rt = opts.ormRouting;
    var ao = CH[rt.ao] != null ? CH[rt.ao] : 0,
        rg = CH[rt.rough] != null ? CH[rt.rough] : 1,
        mt = CH[rt.metal] != null ? CH[rt.metal] : 2;
    if(ao !== 0 || rg !== 1 || mt !== 2){
      var src = oData.slice();
      for(var oi = 0; oi < oData.length; oi += 4){
        oData[oi]   = src[oi + ao];
        oData[oi+1] = src[oi + rg];
        oData[oi+2] = src[oi + mt];
      }
    }
  }
  return { aData: aData, nData: nData, oData: oData, hData: hData, hasHeight: hasHeight };
};

ALand.runtime.MaterialLibrary.prototype.addMaterial = function(spec, images, opts){
  spec = spec || {};
  images = images || {};
  opts = opts || {};

  //Target resolution: existing library's, else the first provided image's.
  var w, h;
  if(this._w){ w = this._w; h = this._h; }
  else {
    var probe = images.albedo || images.normal || images.orm || images.height;
    if(!probe) throw new Error('a-land addMaterial: need at least one map image');
    w = probe.naturalWidth || probe.width; h = probe.naturalHeight || probe.height;
  }
  var bytesPerLayer = w * h * 4;

  var lay = this._rasterizeLayer(images, opts, w, h);
  var aData = lay.aData, nData = lay.nData, oData = lay.oData, hData = lay.hData;
  var hasHeight = lay.hasHeight;

  var n = this.materials.length;
  var newN = n + 1;
  var albedoData = new Uint8Array(bytesPerLayer * newN);
  var normalData = new Uint8Array(bytesPerLayer * newN);
  var ormData    = new Uint8Array(bytesPerLayer * newN);
  var heightData = new Uint8Array(bytesPerLayer * newN);
  if(n > 0 && this._albedoData){
    albedoData.set(this._albedoData.subarray(0, bytesPerLayer * n), 0);
    normalData.set(this._normalData.subarray(0, bytesPerLayer * n), 0);
    ormData.set(   this._ormData.subarray(   0, bytesPerLayer * n), 0);
    heightData.set(this._heightData.subarray(0, bytesPerLayer * n), 0);
  }
  albedoData.set(aData, n * bytesPerLayer);
  normalData.set(nData, n * bytesPerLayer);
  ormData.set(   oData, n * bytesPerLayer);
  heightData.set(hData, n * bytesPerLayer);

  //Swap the array textures (depth is immutable → rebuild + dispose old).
  if(this.albedoArray) this.albedoArray.dispose();
  if(this.normalArray) this.normalArray.dispose();
  if(this.ormArray)    this.ormArray.dispose();
  if(this.heightArray) this.heightArray.dispose();
  this.albedoArray = ALand.runtime.MaterialLibrary._makeArrayTex(albedoData, w, h, newN);
  this.albedoArray.colorSpace = THREE.SRGBColorSpace;
  this.normalArray = ALand.runtime.MaterialLibrary._makeArrayTex(normalData, w, h, newN);
  this.ormArray    = ALand.runtime.MaterialLibrary._makeArrayTex(ormData,    w, h, newN);
  this.heightArray = ALand.runtime.MaterialLibrary._makeArrayTex(heightData, w, h, newN);

  this._w = w; this._h = h;
  this._albedoData = albedoData;
  this._normalData = normalData;
  this._ormData    = ormData;
  this._heightData = heightData;

  //Uniquify the name so getIndex stays unambiguous.
  var name = spec.name || ('material_' + n);
  if(this.indexByName[name] !== undefined){
    var base = name, k = 2;
    while(this.indexByName[base + ' ' + k] !== undefined) k++;
    name = base + ' ' + k;
  }
  var tiling      = (spec.tiling      != null) ? spec.tiling      : 4.0;
  var heightBlend = (spec.heightBlend != null) ? spec.heightBlend
                    : ALand.runtime.MaterialLibrary._resolveHeightBlend(null, hasHeight ? 1 : 0);
  var dispScale   = (spec.displacementScale != null) ? spec.displacementScale : 0.15;
  var mat = { name: name, tiling: tiling, heightBlend: heightBlend,
              displacementScale: dispScale, height: hasHeight ? true : undefined };
  if(spec.heightBlend != null) mat._hbExplicit = true;
  //Future-proof metadata: emissive is captured but not yet lit (no emissive array in the
  //shader). _emissiveImage retains the source so a later shader pass can pack it without a
  //re-import. displacement is the authoring alias for the height map.
  if(images.emissive){ mat.emissive = true; mat._emissiveImage = images.emissive; }
  if(hasHeight) mat.displacement = true;
  //Acoustic profile (optional; see core/acoustics.js): surfaceType names a preset absorption
  //row, acoustic {low,mid,high} overrides it outright. Consumed by the sound probe bake +
  //soundscape export (acoustics.resolve falls back to 'default' when both are unset).
  if(spec.surfaceType) mat.surfaceType = spec.surfaceType;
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
  mat._normalFlipY = !!opts.normalFlipY;
  mat._ormRouting  = opts.ormRouting || null;
  this.materials.push(mat);
  this.indexByName[name] = n;

  var t = new Float32Array(newN); t.set(this.tiling); t[n] = tiling; this.tiling = t;
  var b = new Float32Array(newN); b.set(this.heightBlend); b[n] = heightBlend; this.heightBlend = b;
  var d = new Float32Array(newN); d.set(this.dispScale); d[n] = dispScale; this.dispScale = d;
  var hh = new Uint8Array(newN); hh.set(this.hasHeight); hh[n] = hasHeight ? 1 : 0; this.hasHeight = hh;
  this._buildParamsTex();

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
  var mat = this.materials[index];
  if(!mat || !this._w){ console.warn('[a-land] updateMaterial: no such material / library not loaded'); return index; }
  var w = this._w, h = this._h, bytesPerLayer = w * h * 4;
  var src = mat._sources || {};

  //Merge new picks over retained sources. normalFlipY/ormRouting default to the stored config
  //so a metadata-only edit doesn't silently undo a prior flip/route.
  var merged = {
    albedo:   images.albedo   || src.albedo   || null,
    normal:   images.normal   || src.normal   || null,
    orm:      images.orm      || src.orm      || null,
    height:   images.height   || src.height   || null,
    emissive: images.emissive || src.emissive || null
  };
  var flipY    = (opts.normalFlipY   !== undefined) ? !!opts.normalFlipY : !!mat._normalFlipY;
  var routing  = (opts.ormRouting    !== undefined) ? opts.ormRouting    : mat._ormRouting;

  var lay = this._rasterizeLayer(merged, { normalFlipY: flipY, ormRouting: routing }, w, h);
  var off = index * bytesPerLayer;
  this._albedoData.set(lay.aData, off);
  this._normalData.set(lay.nData, off);
  this._ormData.set(   lay.oData, off);
  this._heightData.set(lay.hData, off);
  //The arrays share these backing buffers (see _makeArrayTex) → flag for GPU re-upload.
  if(this.albedoArray) this.albedoArray.needsUpdate = true;
  if(this.normalArray) this.normalArray.needsUpdate = true;
  if(this.ormArray)    this.ormArray.needsUpdate = true;
  if(this.heightArray) this.heightArray.needsUpdate = true;

  //Update metadata + retained state. Name is deliberately left alone.
  if(spec.tiling != null){ mat.tiling = spec.tiling; if(this.tiling) this.tiling[index] = spec.tiling; }
  if(spec.heightBlend != null){ mat.heightBlend = spec.heightBlend; mat._hbExplicit = true; }
  if(spec.displacementScale != null){ mat.displacementScale = spec.displacementScale; if(this.dispScale) this.dispScale[index] = spec.displacementScale; }
  if(spec.folder !== undefined) mat.folder = spec.folder;
  //Acoustic profile: undefined = leave alone; null = clear back to the type default.
  if(spec.surfaceType !== undefined){ if(spec.surfaceType) mat.surfaceType = spec.surfaceType; else delete mat.surfaceType; }
  if(spec.acoustic !== undefined){ if(spec.acoustic) mat.acoustic = spec.acoustic; else delete mat.acoustic; }
  if(spec.movement !== undefined){ if(spec.movement) mat.movement = spec.movement; else delete mat.movement; }
  mat.height = lay.hasHeight ? true : undefined;
  mat.displacement = lay.hasHeight ? true : undefined;
  //Gaining or losing a height map flips the auto height-blend default (unless the strength
  //was set by hand). Republish the whole param row either way — tiling/dispScale above only
  //touched the Float32Arrays, and the shader reads paramsTex.
  if(this.hasHeight) this.hasHeight[index] = lay.hasHeight ? 1 : 0;
  if(this.heightBlend){
    this.heightBlend[index] = ALand.runtime.MaterialLibrary._resolveHeightBlend(
      mat, lay.hasHeight ? 1 : 0);
  }
  this._buildParamsTex();
  if(merged.emissive){ mat.emissive = true; mat._emissiveImage = merged.emissive; }
  mat._sources = merged;
  mat._normalFlipY = flipY;
  mat._ormRouting  = routing;
  mat.thumb = null;   //invalidate cached preview ball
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
//back the mapping; the caller (editor/src/bridge.js removeMaterial) does the tile sweep,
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
  var removed = this.materials[index];
  var EMPTY = 255;
  var map = new Uint8Array(256);
  for(var i = 0; i < 256; i++) map[i] = EMPTY;      //anything unaccounted for → empty slot
  for(var k = 0; k < n; k++){
    if(k === index) continue;                        //deleted → empty
    map[k] = (k < index) ? k : (k - 1);
  }

  //Atlas bytes: shift every layer above `index` down one, then rebuild the array textures
  //(DataArrayTexture depth is immutable, same as addMaterial).
  if(this._w && this._albedoData){
    var bpl = this._w * this._h * 4, newN = n - 1;
    var bufs = ['_albedoData', '_normalData', '_ormData', '_heightData'];
    for(var b = 0; b < bufs.length; b++){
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
    this.heightArray = ALand.runtime.MaterialLibrary._makeArrayTex(this._heightData, this._w, this._h, d);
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

  this.indexByName = {};
  for(var m = 0; m < this.materials.length; m++) this.indexByName[this.materials[m].name] = m;
  this._buildParamsTex();

  console.info('[a-land] MaterialLibrary.removeMaterial "' + removed.name + '" (was index ' +
               index + '); ' + this.materials.length + ' remain, ids above it shifted down 1');
  return { map: map, removed: removed };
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
//(mat.thumb). Uses the retained source images; returns null if they're unavailable (e.g. a
//material added before sources were retained) or THREE is missing. Cheap to call per card.
ALand.runtime.MaterialLibrary.prototype.ensureThumb = function(index){
  var mat = this.materials[index];
  if(!mat) return null;
  if(mat.thumb) return mat.thumb;
  var s = mat._sources;
  if(!s || (!s.albedo && !s.normal && !s.orm && !s.height)) return null;
  var png = ALand.runtime.MaterialLibrary.renderPreview(
    { albedo: s.albedo, normal: s.normal, orm: s.orm, height: s.height, emissive: s.emissive },
    { normalFlipY: !!mat._normalFlipY });
  if(png) mat.thumb = png;
  return mat.thumb || null;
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
  m.roughness    = orm ? 1 : 0.7;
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
//Any channel may be omitted (defaults: AO=255, Rough=128, Metal=0). Returns a canvas
//sized to the first provided image, suitable as images.orm for addMaterial.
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
    d[i+1] = rD ? rD[i] : 128;
    d[i+2] = mD ? mD[i] : 0;
    d[i+3] = 255;
  }
  og.putImageData(im, 0, 0);
  return out;
};
