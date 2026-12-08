//ObjectPreview — a small LIVE, interactive viewport for browsing imported glTF objects.
//Mirrors shading/MaterialPreview.js: a persistent canvas the user can drag to orbit and
//scroll to zoom, re-rendering on demand. Unlike ObjectLibrary._renderThumbnail (a one-shot
//PNG snapshot), this owns its own renderer and render loop, and can PLAY the asset's
//animation clips via a THREE.AnimationMixer.
//
//setObject() *borrows* the asset's already-parsed scene (reparents it into the preview
//scene, then hands it back on unmount/swap) — the exact trick _renderThumbnail uses. That
//keeps skinned-mesh skeleton bindings intact (no SkeletonUtils needed) and is safe because
//only one preview is mounted at a time and placement/scatter is deferred. Classic ES5;
//THREE comes from the global (A-Frame).

ALand.runtime = ALand.runtime || {};

ALand.runtime.ObjectPreview = function(){
  this.size = 300;
  this._raf = null;
  this._dirty = true;
  this._drag = null;
  //Spherical camera state: theta (azimuth), phi (polar), radius (distance). Radius is
  //re-derived per-object from its bounds in setObject(); these are sane defaults.
  this.orbit = { theta: 0.7, phi: Math.PI * 0.42, radius: 3.2 };
  this.minR = 0.2; this.maxR = 50;

  this._borrowed = null;     //the asset whose .scene we currently hold
  this._pivot = null;        //group at origin that applies the up-axis rotation
  this._holder = null;       //group (child of pivot) that recenters the borrowed scene
  this._collider = null;     //optional wireframe overlay of the collision mesh
  this._up = 'y';            //current display up-axis ('y' | 'z')
  this._mixer = null;        //THREE.AnimationMixer for the borrowed scene
  this._action = null;       //currently playing AnimationAction
  this._clock = new THREE.Clock();
  this._playing = false;
  //What the camera orbits. The origin (the model's bbox centre) for browsing; the Buoyancy tab
  //moves it to the collider, which floats wherever its waterline puts it.
  this._target = new THREE.Vector3();
  //The user's PAN (middle-drag), added to _target: modes (BuoyancyPreview) re-aim _target every
  //frame, and a pan must ride on top of that rather than be overwritten by it.
  this._pan = new THREE.Vector3();
  this._aim = new THREE.Vector3();
  //Optional per-frame hook (returns true when it changed something that needs a redraw) and
  //pointer hook ({down, move, up, hover}; `down` returning true claims the drag from the orbit).
  //Both are how a mode layered on this viewport — BuoyancyPreview — drives it without forking it.
  this._frameHook = null;
  this._pointerHook = null;
  this._hookDrag = false;
  this._resizeObs = null;

  var scene = new THREE.Scene();
  scene.add(new THREE.AmbientLight(0xffffff, 0.55));
  scene.add(new THREE.HemisphereLight(0xdfe6ee, 0x2a2d33, 1.0));
  var key = new THREE.DirectionalLight(0xffffff, 2.0); key.position.set(2, 3, 2); scene.add(key);
  var rim = new THREE.DirectionalLight(0xaebfff, 0.7); rim.position.set(-3, 1, -2); scene.add(rim);
  this.scene = scene;
  this.camera = new THREE.PerspectiveCamera(38, 1, 0.01, 1e5);
  this._container = null;
  this._heldBytes = 0;       //≈ texture bytes uploaded into the current context (budget below)
  this._dropTimer = null;
  this._buildRenderer();
};

//How much texture this preview's OWN context may hold before it is rebuilt. Each asset you
//browse is uploaded into this context at full size and three.js has no per-renderer release,
//so without a cap the context grew to every asset ever previewed (2026-11-29 crash hunt).
ALand.runtime.ObjectPreview.CONTEXT_BUDGET = 768 * 1048576;

//(Re)create the renderer + its environment map. Called at construction and whenever the old
//context was released (budget exceeded, or the preview sat unmounted for a while).
ALand.runtime.ObjectPreview.prototype._buildRenderer = function(){
  var renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  if (typeof window !== 'undefined' && window.ALandMemWatch) window.ALandMemWatch.label(renderer, 'object preview');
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
  this._heldBytes = 0;
  this._drawn = new WeakSet();   //asset scenes already uploaded into THIS context
  try {
    var gc = document.createElement('canvas'); gc.width = 16; gc.height = 64;
    var gg = gc.getContext('2d'); var grd = gg.createLinearGradient(0, 0, 0, 64);
    grd.addColorStop(0, '#e6ecf3'); grd.addColorStop(0.5, '#8b93a0'); grd.addColorStop(1, '#23262c');
    gg.fillStyle = grd; gg.fillRect(0, 0, 16, 64);
    var eqt = new THREE.CanvasTexture(gc); eqt.mapping = THREE.EquirectangularReflectionMapping;
    var pmrem = new THREE.PMREMGenerator(renderer);
    this.scene.environment = pmrem.fromEquirectangular(eqt).texture;   //a render target of THIS context
    eqt.dispose(); pmrem.dispose();
  } catch(e){ this.scene.environment = null; /* lights still carry it */ }
  this._bindInput();
};

//Release the current context (frees every texture uploaded into it) and build a fresh one,
//swapping the canvas in place if mounted. The borrowed scene is untouched.
ALand.runtime.ObjectPreview.prototype._rebuildRenderer = function(){
  var old = this.renderer, parent = old && old.domElement && old.domElement.parentNode;
  var w = old ? old.domElement.width : 0, h = old ? old.domElement.height : 0;
  if(this.scene.environment && this.scene.environment.dispose) this.scene.environment.dispose();
  this.scene.environment = null;
  if(old) ALand.runtime.releaseRenderer ? ALand.runtime.releaseRenderer(old) : old.dispose();
  this._buildRenderer();
  if(parent){
    parent.appendChild(this.renderer.domElement);
    var cw = parent.clientWidth, ch = parent.clientHeight;
    if(cw > 0 && ch > 0) this.renderer.setSize(cw, ch, false); else if(w && h) this.renderer.setSize(w, h, false);
  }
  this._dirty = true;
};

ALand.runtime.ObjectPreview.prototype._bindInput = function(){
  var self = this, el = this.renderer.domElement;
  el.addEventListener('pointerdown', function(e){
    if(self._pointerHook && self._pointerHook.down && self._pointerHook.down(e)){
      self._hookDrag = true;
      el.setPointerCapture && el.setPointerCapture(e.pointerId);
      self._dirty = true;
      return;
    }
    //MIDDLE-DRAG PANS (slides the orbit centre in the view plane); any other button orbits.
    if(e.button === 1) e.preventDefault();   //no browser autoscroll
    self._drag = { x: e.clientX, y: e.clientY, pan: e.button === 1 };
    el.style.cursor = e.button === 1 ? 'move' : 'grabbing';
    el.setPointerCapture && el.setPointerCapture(e.pointerId);
  });
  el.addEventListener('pointermove', function(e){
    if(self._hookDrag){ if(self._pointerHook && self._pointerHook.move) self._pointerHook.move(e); self._dirty = true; return; }
    if(!self._drag){ if(self._pointerHook && self._pointerHook.hover) self._pointerHook.hover(e); return; }
    var dx = e.clientX - self._drag.x, dy = e.clientY - self._drag.y;
    self._drag.x = e.clientX; self._drag.y = e.clientY;
    if(self._drag.pan){ self.pan(dx, dy); return; }
    self.orbit.theta -= dx * 0.01;
    self.orbit.phi = Math.max(0.15, Math.min(Math.PI - 0.15, self.orbit.phi - dy * 0.01));
    self._dirty = true;
  });
  var end = function(e){
    if(self._hookDrag){
      self._hookDrag = false;
      if(self._pointerHook && self._pointerHook.up) self._pointerHook.up(e);
      self._dirty = true;
    }
    self._drag = null; el.style.cursor = 'grab'; el.releasePointerCapture && e && e.pointerId != null && el.releasePointerCapture(e.pointerId); };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
  //Middle-click on Linux pastes / autoscrolls — swallow it on the canvas.
  el.addEventListener('auxclick', function(e){ if(e.button === 1) e.preventDefault(); });
  //Double-click empty space re-centres on the model (escape hatch after panning away).
  el.addEventListener('dblclick', function(){
    self._pan.set(0, 0, 0); self._dirty = true;
  });
  el.addEventListener('wheel', function(e){
    e.preventDefault();
    self.orbit.radius = Math.max(self.minR, Math.min(self.maxR, self.orbit.radius * (1 + e.deltaY * 0.0012)));
    self._dirty = true;
  }, { passive: false });
};

ALand.runtime.ObjectPreview.prototype.mount = function(container){
  if(!container) return;
  clearTimeout(this._dropTimer); this._dropTimer = null;
  if(this._released) { this._released = false; this._buildRenderer(); }
  this._container = container;
  container.appendChild(this.renderer.domElement);
  //FOLLOW THE PANE'S SHAPE. The canvas used to be a fixed 300² stretched to 100% × 100%, which
  //was invisible while every pane hosting it was square — the Buoyancy tab's is wide, and a
  //square buffer in it draws everything squashed sideways.
  var self = this;
  var fit = function(){
    var w = container.clientWidth, h = container.clientHeight;
    if(!(w > 0 && h > 0)) return;
    self.renderer.setSize(w, h, false);
    self.camera.aspect = w / h;
    self.camera.updateProjectionMatrix();
    self._dirty = true;
  };
  fit();
  if(typeof ResizeObserver !== 'undefined'){
    this._resizeObs = new ResizeObserver(fit);
    this._resizeObs.observe(container);
  }
  this._dirty = true;
  this._start();
};

ALand.runtime.ObjectPreview.prototype.unmount = function(){
  if(this._resizeObs){ this._resizeObs.disconnect(); this._resizeObs = null; }
  this._stop();
  this._release();
  var el = this.renderer.domElement;
  if(el.parentNode) el.parentNode.removeChild(el);
  this._container = null;
  //Closed for a few seconds (not just a tab switch inside the dialog) → give back the whole
  //context and every asset texture uploaded into it; mount() builds a fresh one.
  var self = this;
  clearTimeout(this._dropTimer);
  this._dropTimer = setTimeout(function(){
    self._dropTimer = null;
    if(self._container || self._released) return;
    if(self.scene.environment && self.scene.environment.dispose) self.scene.environment.dispose();
    self.scene.environment = null;
    if(ALand.runtime.releaseRenderer) ALand.runtime.releaseRenderer(self.renderer); else self.renderer.dispose();
    self._released = true;
  }, 4000);
};

//Hand the currently-borrowed scene back to its asset, undamaged.
ALand.runtime.ObjectPreview.prototype._release = function(){
  if(this._mixer){ this._mixer.stopAllAction(); this._mixer = null; }
  this._action = null; this._playing = false;
  this.clearCollider();
  if(this._holder && this._borrowed && this._borrowed.scene) this._holder.remove(this._borrowed.scene);
  if(this._pivot){ this.scene.remove(this._pivot); this._pivot = null; }
  this._holder = null;
  this._borrowed = null;
};

//Borrow an asset's parsed scene, recenter + frame it, and prime an AnimationMixer. The
//scene nests pivot(rotation, at origin) → holder(recenter) → asset.scene, so the up-axis
//rotation spins the model about its own centre.
ALand.runtime.ObjectPreview.prototype.setObject = function(asset){
  this._release();
  if(!asset || !asset.scene){ this._dirty = true; return; }
  this._borrowed = asset;
  if(this._released){ this._released = false; this._buildRenderer(); }
  if(!this._drawn.has(asset.scene)){
    var bytes = ALand.runtime.sceneTextureBytes ? ALand.runtime.sceneTextureBytes(asset.scene) : 0;
    if(this._heldBytes > 0 && this._heldBytes + bytes > ALand.runtime.ObjectPreview.CONTEXT_BUDGET) this._rebuildRenderer();
    this._drawn.add(asset.scene);
    this._heldBytes += bytes;
  }

  var box = new THREE.Box3().setFromObject(asset.scene);
  var center = new THREE.Vector3(); box.getCenter(center);
  var size = new THREE.Vector3();   box.getSize(size);
  var maxDim = Math.max(size.x, size.y, size.z) || 1;

  var holder = new THREE.Group();
  holder.add(asset.scene);
  holder.position.set(-center.x, -center.y, -center.z);
  var pivot = new THREE.Group();
  pivot.add(holder);
  pivot.rotation.x = (this._up === 'z') ? -Math.PI / 2 : 0;
  this.scene.add(pivot);
  this._pivot = pivot;
  this._holder = holder;

  //Frame the object: distance scales with its largest dimension. Keep some headroom.
  this._pan.set(0, 0, 0);   //a pan on the previous object must not carry over
  this.orbit.radius = maxDim * 2.0;
  this.minR = maxDim * 0.4; this.maxR = maxDim * 8;
  this.camera.near = Math.max(maxDim * 0.005, 0.001);
  this.camera.far = maxDim * 80;
  this.camera.updateProjectionMatrix();

  //The cutout textures' hand-built mip chains must be uploaded twice on THIS renderer or the
  //preview samples them wrong until something re-uploads (ObjectMaterial.ensureCleanUpload).
  //Done now, before the first draw, so the user never sees the bad copy.
  var OM = ALand.runtime.ObjectMaterial, self = this;
  if(OM && OM.ensureCleanUpload){
    asset.scene.traverse(function(o){
      if(!o.isMesh || !o.material) return;
      (Array.isArray(o.material) ? o.material : [o.material]).forEach(function(m){
        if(!m) return;
        for(var k in m){ var t = m[k]; if(t && t.isTexture) OM.ensureCleanUpload(self.renderer, t); }
      });
    });
  }

  //Prime a mixer if the asset carries live clips (asset._clips, set by ObjectLibrary).
  var clips = asset._clips;
  if(clips && clips.length){
    this._mixer = new THREE.AnimationMixer(asset.scene);
  }
  this._dirty = true;
};

//Set the display up-axis. 'z' rotates the model -90° about X so a Z-up asset reads upright
//in this Y-up viewer; 'y' leaves it as authored. Lets the Configure inspector preview the
//orientation choice live.
ALand.runtime.ObjectPreview.prototype.setUpAxis = function(axis){
  this._up = (axis === 'z') ? 'z' : 'y';
  if(this._pivot) this._pivot.rotation.x = (this._up === 'z') ? -Math.PI / 2 : 0;
  this._dirty = true;
};

//Overlay a separate collision mesh as a translucent wireframe, so the Configure inspector
//can confirm the uploaded collider lines up with the visual model. The overlay is added to
//the SAME holder as the model (it shares the recenter + up-axis transform), so a collider
//authored against the model's origin registers correctly. We clone the source and swap in a
//depth-test-off basic material so the cage reads through the surface; the source scene is
//left untouched. Pass a falsy object to just clear.
ALand.runtime.ObjectPreview.prototype.setCollider = function(object3d){
  this.clearCollider();
  if(!object3d || !this._holder) return;
  var overlay = object3d.clone(true);
  overlay.traverse(function(o){
    if(o.isMesh){
      o.material = new THREE.MeshBasicMaterial({ color: 0x6fd0ff, wireframe: true,
        transparent: true, opacity: 0.9, depthTest: false });
      o.renderOrder = 999;
      o.castShadow = o.receiveShadow = false;
    }
  });
  this._collider = overlay;
  this._holder.add(overlay);
  this._dirty = true;
};

ALand.runtime.ObjectPreview.prototype.clearCollider = function(){
  if(this._collider && this._collider.parent) this._collider.parent.remove(this._collider);
  this._collider = null;
  this._dirty = true;
};

//Play clip i (looping). Switches the RAF loop into continuous (mixer-driven) mode.
ALand.runtime.ObjectPreview.prototype.playClip = function(i){
  if(!this._mixer || !this._borrowed || !this._borrowed._clips) return;
  var clips = this._borrowed._clips;
  var clip = clips[i || 0]; if(!clip) return;
  if(this._action) this._action.stop();
  this._action = this._mixer.clipAction(clip);
  this._action.reset(); this._action.play();
  this._playing = true;
  this._clock.getDelta();   //flush accumulated time so the first update is a small step
  this._dirty = true;
};

ALand.runtime.ObjectPreview.prototype.pause = function(){
  if(this._action) this._action.paused = true;
  this._playing = false;
};

ALand.runtime.ObjectPreview.prototype.resume = function(){
  if(this._action){ this._action.paused = false; this._playing = true; this._clock.getDelta(); this._dirty = true; }
};

//Force the next frame to actually render.
//
//THE PREVIEW IS ON-DEMAND, not a continuous loop: the tick below returns early unless `_dirty`
//is set, so it costs nothing while you sit and look at a static object. Every INPUT sets the
//flag (orbit, zoom, up-axis, setObject), which covers everything the preview can cause itself —
//but NOT a change made to the borrowed scene from outside. Assigning a texture mutates the
//asset's material in place, which the preview has no way to notice, so without this it keeps
//showing the last frame it drew and the new map looks like it did nothing at all.
ALand.runtime.ObjectPreview.prototype.invalidate = function(){ this._dirty = true; };

ALand.runtime.ObjectPreview.prototype._start = function(){
  if(this._raf) return;
  var self = this;
  var tick = function(){
    self._raf = requestAnimationFrame(tick);
    if(self._frameHook && self._frameHook()) self._dirty = true;
    if(self._playing && self._mixer){
      self._mixer.update(self._clock.getDelta());
      self._dirty = true;   //animation advanced — must re-render
    }
    if(!self._dirty) return;
    self._dirty = false;
    var o = self.orbit, sp = Math.sin(o.phi);
    var tg = self._aim.copy(self._target).add(self._pan);
    self.camera.position.set(
      tg.x + o.radius * sp * Math.sin(o.theta),
      tg.y + o.radius * Math.cos(o.phi),
      tg.z + o.radius * sp * Math.cos(o.theta)
    );
    self.camera.lookAt(tg);
    self.renderer.render(self.scene, self.camera);
  };
  tick();
};

ALand.runtime.ObjectPreview.prototype._stop = function(){
  if(this._raf){ cancelAnimationFrame(this._raf); this._raf = null; }
};

//Slide the orbit centre by a screen-space drag (px), along the camera's right/up, scaled by
//the orbit radius so the model tracks the cursor at any zoom.
ALand.runtime.ObjectPreview.prototype.pan = function(dx, dy){
  var e = this.camera.matrixWorld.elements;
  var k = this.orbit.radius * 0.0015;
  this._pan.x += (-dx * e[0] + dy * e[4]) * k;
  this._pan.y += (-dx * e[1] + dy * e[5]) * k;
  this._pan.z += (-dx * e[2] + dy * e[6]) * k;
  this._dirty = true;
};

//Point the orbit at an explicit view: theta/phi in radians (omit to keep). Used by the
//Collision tab's Side view.
ALand.runtime.ObjectPreview.prototype.setView = function(theta, phi){
  if(theta != null) this.orbit.theta = theta;
  if(phi != null) this.orbit.phi = phi;
  this._dirty = true;
};

ALand.runtime.ObjectPreview.prototype.resetView = function(){
  this.orbit.theta = 0.7; this.orbit.phi = Math.PI * 0.42;
  this._pan.set(0, 0, 0);
  if(this._borrowed && this._borrowed.size){
    var s = this._borrowed.size;
    this.orbit.radius = (Math.max(s.x, s.y, s.z) || 1.6) * 2.0;
  }
  this._dirty = true;
};
