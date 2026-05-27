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
