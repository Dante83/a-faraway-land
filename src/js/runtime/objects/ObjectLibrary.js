//ObjectLibrary — the project's importable 3D object assets (browse + import side).
//
//This owns the list of object assets the user can browse and (later) place/scatter. It
//imports glTF/GLB files in-browser via THREE.GLTFLoader (attached to the THREE global by
//A-Frame), records each asset's bounds, and renders a small offscreen thumbnail so the
//Asset Browser can show a real preview. Actual scatter/placement rendering is NOT here —
//that's ObjectScatter's job, deferred to a later pass.
//
//Classic ES5 module style (matches ObjectScatter.js): a constructor on ALand.runtime,
//no framework deps beyond THREE. Thumbnails use a tiny dedicated WebGLRenderer so they
//never disturb the main terrain renderer / render loop.

ALand.runtime = ALand.runtime || {};

ALand.runtime.ObjectLibrary = function(){
  this.assets = [];          //[{ id, name, kind:'Imported', url, file, size:{x,y,z}, thumbnail }]
  this.onAssetsChanged = null;
  this._seq = 0;
  this._thumb = null;        //lazily-created { renderer, scene, camera, key, hemi, dir }
};

ALand.runtime.ObjectLibrary.prototype._changed = function(){
  if(this.onAssetsChanged) this.onAssetsChanged();
};

ALand.runtime.ObjectLibrary.prototype.getAssets = function(){ return this.assets; };

//Merge one-time import config (collider/pivot/upAxis/useLOD) onto an asset.
ALand.runtime.ObjectLibrary.prototype.setConfig = function(id, patch){
  for(var i = 0; i < this.assets.length; i++){
    if(this.assets[i].id === id){
      var c = this.assets[i].config || (this.assets[i].config = {});
      for(var k in patch){ if(patch.hasOwnProperty(k)) c[k] = patch[k]; }
      this._changed();
      return;
    }
  }
};

//Import one or more picked files. Accepts .glb (binary, self-contained) and .gltf
//(JSON; embedded/base64 resources). Returns the count queued; fires onAssetsChanged as
//each asset's scene parses + thumbnail renders. External-resource .gltf (.bin/textures
//as separate files) is out of scope for this pass.
ALand.runtime.ObjectLibrary.prototype.importFiles = function(fileList){
  var self = this;
  var files = Array.prototype.slice.call(fileList || []);
  var queued = 0;
  if(!window.THREE || !THREE.GLTFLoader){
    console.warn('[a-land] ObjectLibrary: THREE.GLTFLoader unavailable; cannot import objects');
    return 0;
  }
  files.forEach(function(file){
    if(!/\.(glb|gltf)$/i.test(file.name)) return;
    queued++;
    var asset = {
      id: 'obj-' + (++self._seq),
      name: file.name.replace(/\.[^.]+$/, ''),
      kind: 'Imported',
      url: URL.createObjectURL(file),
      file: file,
      size: null,
      thumbnail: null,
      tris: null, verts: null, materials: null,
      format: /\.glb$/i.test(file.name) ? 'GLB' : 'glTF',
      //One-time import config (the inspector edits these; defaults are sensible).
      config: { collider: 'box', pivot: 'center', upAxis: 'y', useLOD: true },
      _failed: false
    };
    self.assets.push(asset);
    self._changed();

    var reader = new FileReader();
    reader.onload = function(){
      try {
        var loader = new THREE.GLTFLoader();
        loader.parse(reader.result, '', function(gltf){
          asset.scene = gltf.scene || (gltf.scenes && gltf.scenes[0]) || null;
          if(asset.scene){
            var box = new THREE.Box3().setFromObject(asset.scene);
            var size = new THREE.Vector3(); box.getSize(size);
            asset.size = { x: size.x, y: size.y, z: size.z };
            //Mesh stats for the browse preview / configure inspector.
            var tris = 0, verts = 0, mats = {};
            asset.scene.traverse(function(o){
              if(o.isMesh && o.geometry){
                var g = o.geometry, pos = g.attributes && g.attributes.position;
                if(pos){ verts += pos.count; tris += g.index ? (g.index.count / 3) : (pos.count / 3); }
                var m = o.material;
                if(m){ (Array.isArray(m) ? m : [m]).forEach(function(mm){ if(mm) mats[mm.uuid] = 1; }); }
              }
            });
            asset.tris = Math.round(tris); asset.verts = verts;
            asset.materials = Object.keys(mats).length;
            if(gltf.asset && gltf.asset.version) asset.format = (asset.format === 'GLB' ? 'GLB' : 'glTF') + ' ' + gltf.asset.version;
            //glTF embeds its own LODs rarely; expose the base mesh as LOD0 and let the
            //inspector show auto-LOD placeholders (decimation itself is deferred).
            asset.lods = [{ name: 'LOD0', source: 'mesh', tris: asset.tris, screen: 100 }];
            try { asset.thumbnail = self._renderThumbnail(asset.scene, box); }
            catch(err){ console.warn('[a-land] ObjectLibrary: thumbnail failed for ' + asset.name, err); }
          }
          self._changed();
        }, function(err){
          asset._failed = true;
          console.warn('[a-land] ObjectLibrary: parse failed for ' + asset.name, err);
          self._changed();
        });
      } catch(err){
        asset._failed = true;
        console.warn('[a-land] ObjectLibrary: import error for ' + asset.name, err);
        self._changed();
      }
    };
    reader.onerror = function(){ asset._failed = true; self._changed(); };
    //GLTFLoader.parse handles both ArrayBuffer (.glb) and JSON-string (.gltf). Reading
    //as ArrayBuffer works for both: the loader sniffs the binary magic and falls back to
    //decoding the buffer as text for JSON glTF.
    reader.readAsArrayBuffer(file);
  });
  return queued;
};

//Lazily build (once) a tiny offscreen renderer + scene used to snapshot thumbnails.
ALand.runtime.ObjectLibrary.prototype._ensureThumb = function(){
  if(this._thumb) return this._thumb;
  var SIZE = 128;
  var renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
  renderer.setSize(SIZE, SIZE);
  renderer.setClearColor(0x000000, 0);
  if('outputColorSpace' in renderer) renderer.outputColorSpace = THREE.SRGBColorSpace;
  var scene = new THREE.Scene();
  var camera = new THREE.PerspectiveCamera(40, 1, 0.01, 1e6);
  var hemi = new THREE.HemisphereLight(0xffffff, 0x404048, 1.1);
  var dir = new THREE.DirectionalLight(0xffffff, 1.4);
  dir.position.set(1, 1.4, 0.8);
  scene.add(hemi); scene.add(dir);
  this._thumb = { renderer: renderer, scene: scene, camera: camera, size: SIZE };
  return this._thumb;
};

//Render one object centered + framed in the thumbnail renderer; return a PNG data-URL.
ALand.runtime.ObjectLibrary.prototype._renderThumbnail = function(objScene, box){
  var t = this._ensureThumb();
  var center = new THREE.Vector3(); box.getCenter(center);
  var size = new THREE.Vector3();  box.getSize(size);
  var maxDim = Math.max(size.x, size.y, size.z) || 1;

  //A throwaway holder so the asset's scene graph isn't reparented permanently.
  var holder = new THREE.Group();
  holder.add(objScene);
  holder.position.set(-center.x, -center.y, -center.z);   //recenter on origin
  t.scene.add(holder);

  var cam = t.camera;
  var dist = maxDim * 1.9;
  cam.position.set(dist * 0.75, dist * 0.7, dist * 0.95);
  cam.near = Math.max(maxDim * 0.01, 0.001);
  cam.far = dist * 10;
  cam.lookAt(0, 0, 0);
  cam.updateProjectionMatrix();

  t.renderer.render(t.scene, cam);
  var url = t.renderer.domElement.toDataURL('image/png');

  t.scene.remove(holder);
  holder.remove(objScene);   //hand the scene back to the asset, undamaged
  return url;
};

//Free GPU/blob resources (e.g. on project close). Safe to call once.
ALand.runtime.ObjectLibrary.prototype.dispose = function(){
  for(var i = 0; i < this.assets.length; i++){
    if(this.assets[i].url) URL.revokeObjectURL(this.assets[i].url);
  }
  if(this._thumb && this._thumb.renderer) this._thumb.renderer.dispose();
  this._thumb = null;
};
