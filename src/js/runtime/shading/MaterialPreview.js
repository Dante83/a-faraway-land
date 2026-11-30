//MaterialPreview — a small LIVE, interactive PBR "material ball" viewport for the New
//Material editor. Unlike MaterialLibrary.renderPreview (a one-shot snapshot), this owns a
//persistent canvas the user can drag to orbit and scroll to zoom, re-rendering on demand.
//
//A single instance is mounted into the modal; setMaps() swaps the sphere's textures.
//Lighting = ambient + hemisphere + key/rim directionals + a gradient PMREM environment so
//PBR roughness/metalness read correctly. Classic ES5; THREE comes from the global (A-Frame).

ALand.runtime = ALand.runtime || {};

ALand.runtime.MaterialPreview = function(){
  this.size = 300;
  this.texes = [];
  this._raf = null;
  this._dirty = true;
  this._drag = null;
  //Spherical camera state: theta (azimuth), phi (polar), radius (distance).
  this.orbit = { theta: 0.6, phi: Math.PI * 0.46, radius: 3.9 };
  this.minR = 2.6; this.maxR = 7.0;

  var renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  if (typeof window !== 'undefined' && window.ALandMemWatch) window.ALandMemWatch.label(renderer, 'material preview');
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
  renderer.setSize(this.size, this.size);
  renderer.setClearColor(0x000000, 0);
  if('outputColorSpace' in renderer) renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.domElement.style.width = '100%';
  renderer.domElement.style.height = '100%';
  renderer.domElement.style.display = 'block';
  renderer.domElement.style.cursor = 'grab';
  renderer.domElement.style.touchAction = 'none';
  this.renderer = renderer;

  var scene = new THREE.Scene();
  //Base radius < 1 leaves headroom so displacement never overflows the frame.
  var geo = new THREE.SphereGeometry(0.82, 128, 96);
  geo.setAttribute('uv2', geo.attributes.uv);
  var mat = new THREE.MeshStandardMaterial({ color: 0x9a9a9a, roughness: 0.8, metalness: 0.0 });
  mat.normalScale = new THREE.Vector2(1, 1);
  this.mesh = new THREE.Mesh(geo, mat);
  scene.add(this.mesh);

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
  } catch(e){ /* lights still carry it */ }
  this.scene = scene;
  this.camera = new THREE.PerspectiveCamera(34, 1, 0.05, 100);

  this._bindInput();
};

ALand.runtime.MaterialPreview.prototype._bindInput = function(){
  var self = this, el = this.renderer.domElement;
  el.addEventListener('pointerdown', function(e){
    self._drag = { x: e.clientX, y: e.clientY };
    el.style.cursor = 'grabbing';
    el.setPointerCapture && el.setPointerCapture(e.pointerId);
  });
  el.addEventListener('pointermove', function(e){
    if(!self._drag) return;
    var dx = e.clientX - self._drag.x, dy = e.clientY - self._drag.y;
    self._drag.x = e.clientX; self._drag.y = e.clientY;
    self.orbit.theta -= dx * 0.01;
    self.orbit.phi = Math.max(0.15, Math.min(Math.PI - 0.15, self.orbit.phi - dy * 0.01));
    self._dirty = true;
  });
  var end = function(e){ self._drag = null; el.style.cursor = 'grab'; el.releasePointerCapture && e && e.pointerId != null && el.releasePointerCapture(e.pointerId); };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
  el.addEventListener('wheel', function(e){
    e.preventDefault();
    self.orbit.radius = Math.max(self.minR, Math.min(self.maxR, self.orbit.radius * (1 + e.deltaY * 0.0012)));
    self._dirty = true;
  }, { passive: false });
};

ALand.runtime.MaterialPreview.prototype.mount = function(container){
  if(!container) return;
  container.appendChild(this.renderer.domElement);
  this._dirty = true;
  this._start();
};

ALand.runtime.MaterialPreview.prototype.unmount = function(){
  this._stop();
  var el = this.renderer.domElement;
  if(el.parentNode) el.parentNode.removeChild(el);
};

ALand.runtime.MaterialPreview.prototype._start = function(){
  if(this._raf) return;
  var self = this;
  var tick = function(){
    self._raf = requestAnimationFrame(tick);
    if(!self._dirty) return;
    self._dirty = false;
    var o = self.orbit, sp = Math.sin(o.phi);
    self.camera.position.set(
      o.radius * sp * Math.sin(o.theta),
      o.radius * Math.cos(o.phi),
      o.radius * sp * Math.cos(o.theta)
    );
    self.camera.lookAt(0, 0, 0);
    self.renderer.render(self.scene, self.camera);
  };
  tick();
};

ALand.runtime.MaterialPreview.prototype._stop = function(){
  if(this._raf){ cancelAnimationFrame(this._raf); this._raf = null; }
};

//Swap the sphere's maps. images = { albedo, normal, orm, height, emissive }; opts.normalFlipY
//flips the green channel (GL↔DX) via normalScale.y.
ALand.runtime.MaterialPreview.prototype.setMaps = function(images, opts){
  images = images || {}; opts = opts || {};
  this.texes.forEach(function(t){ t.dispose(); }); this.texes = [];
  var self = this;
  var mk = function(img, srgb){
    if(!img) return null;
    var t = new THREE.Texture(img);
    if(srgb && 'colorSpace' in t) t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 4; t.needsUpdate = true; self.texes.push(t); return t;
  };
  var m = this.mesh.material;
  m.map = mk(images.albedo, true);
  m.normalMap = mk(images.normal, false);
  m.normalScale.set(1, opts.normalFlipY ? -1 : 1);
  var orm = mk(images.orm, false);
  m.aoMap = orm; m.roughnessMap = orm; m.metalnessMap = orm;
  //0.9 with no ORM: the thumbnail has to agree with what the terrain shader renders for a
  //material that ships no ORM map (MaterialLibrary's neutral fill), or the swatch lies.
  m.roughness = orm ? 1 : 0.9;
  m.metalness = orm ? 1 : 0.0;
  //Modest displacement that stays within the (0.82-radius) sphere's headroom.
  m.displacementMap = mk(images.height, false);
  m.displacementScale = images.height ? 0.1 : 0;
  m.displacementBias = images.height ? -0.05 : 0;
  m.emissiveMap = mk(images.emissive, true);
  if(m.emissiveMap){ m.emissive = new THREE.Color(0xffffff); m.emissiveIntensity = 1; }
  else { m.emissive = new THREE.Color(0x000000); }
  m.color = new THREE.Color(images.albedo ? 0xffffff : 0x9a9a9a);
  m.needsUpdate = true;
  this._dirty = true;
};

ALand.runtime.MaterialPreview.prototype.resetView = function(){
  this.orbit = { theta: 0.6, phi: Math.PI * 0.46, radius: 3.9 };
  this._dirty = true;
};
