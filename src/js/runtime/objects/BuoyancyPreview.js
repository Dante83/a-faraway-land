//BuoyancyPreview — the Buoyancy tab's viewport: the object SEE-THROUGH inside its box collider,
//sitting at its waterline, with the box resized by dragging any corner or face.
//
//A MODE OF ObjectPreview, NOT A SECOND VIEWER. It borrows the one live preview's renderer,
//camera and orbit (drag empty space to rotate, scroll to zoom — unchanged), and drives it
//through the two hooks ObjectPreview exposes: a per-frame hook for the wind preview and a
//pointer hook that claims a drag when it starts on a handle. Nothing here ships in a build.
//
//WHAT IS DRAWN, in the box's frame (origin = box centre, metres):
//  · a GHOST of the model — a clone sharing the asset's geometry, with its own translucent
//    materials. The asset's materials are shared by reference with ObjectInstancer, so making
//    THEM see-through would turn every placed copy in the world into glass.
//  · the box: faint faces, solid edges, ▢ corner and ● face handles that stay a constant size
//    on screen.
//  · water filling the box up to its waterline, and a sea plane at that line.
//  · the WATER MASK, when one is set (ObjectWaterMask): the cap itself in pink at its true height
//    (the keel), and an invisible copy at the waterline that hides this pane's sea inside the hull
//    — the effect a-water's exclusion atlas has in the world.
//The box's place on the model is `offset` (box centre minus the model's bounds centre), so the
//ghost sits at −offset in this frame.
//
//SEA VIEW (setSeaView) is the way to CHECK the mask: the hull goes opaque, the sea becomes an opaque
//gridded surface, and the box, its handles and the pink cap are hidden — so what is left is the
//thing the world will show: sea outside the hull, and (with a mask) none inside it.
//
//THE WAVES ARE NOT a-water's. There is no ocean in this pane; "Preview with wind" runs
//core/buoyancy's reduced copy of buoyant.js's rigid solver over a small wind sea built from
//a-water's own peak-frequency formula. It is a preview of the RIDE, honestly labelled as one.
//
//Classic ES5; THREE from the A-Frame global.

ALand.runtime = ALand.runtime || {};

(function(){
  var BU = function(){ return ALand.core.buoyancy; };

  var C_EDGE = 0xb9cfe3, C_FACE = 0x6f8aa6, C_HANDLE = 0xe8e9ec, C_BALL = 0xb9cfe3, C_MOVE = 0x8fd3ff;
  var C_WATER = 0x2f5878, C_FILL = 0x3d6a8f;

  var _ray = new THREE.Raycaster(), _ndc = new THREE.Vector2();
  var _inv = new THREE.Matrix4(), _o = new THREE.Vector3(), _d = new THREE.Vector3();
  var _q = new THREE.Quaternion(), _p = new THREE.Vector3(), _s = new THREE.Vector3(1, 1, 1);
  var _m1 = new THREE.Matrix4(), _m2 = new THREE.Matrix4();

  ALand.runtime.BuoyancyPreview = function(preview){
    this.p = preview;
    this.state = null;          //{size, offset, density, scale}
    this.onChange = null;       //called with {size, offset} while a handle is dragged
    this._drag = null;
    this._hot = null;
    this._sim = null;           //{sea, body, t, last}

    var root = this.root = new THREE.Group();
    root.name = 'buoyancy-preview';

    //Model frame: origin = the model's bounds centre. Composed by hand each layout/step as
    //T(box centre) · R(tilt) · T(−offset).
    var frame = this.frame = new THREE.Group();
    frame.matrixAutoUpdate = false;
    root.add(frame);

    this.box = new THREE.Group();           //at `offset` inside the frame
    frame.add(this.box);
    var unit = new THREE.BoxGeometry(1, 1, 1);
    this._unit = unit;
    this.faces = new THREE.Mesh(unit, new THREE.MeshBasicMaterial({color: C_FACE, transparent: true,
      opacity: 0.08, depthWrite: false, side: THREE.DoubleSide}));
    this.faces.renderOrder = 5;
    this.box.add(this.faces);
    this.edges = new THREE.LineSegments(new THREE.EdgesGeometry(unit),
      new THREE.LineBasicMaterial({color: C_EDGE, transparent: true, opacity: 0.95, depthTest: false}));
    this.edges.renderOrder = 20;
    this.box.add(this.edges);
    this.fill = new THREE.Mesh(unit, new THREE.MeshBasicMaterial({color: C_FILL, transparent: true,
      opacity: 0.4, depthWrite: false, side: THREE.DoubleSide}));
    this.fill.renderOrder = 4;
    this.box.add(this.fill);

    //Handles. Corners are cubes, faces spheres (the ▢ / ● of the mockup). Drawn over everything:
    //a handle behind the hull is still a handle.
    this.handles = [];
    var cubeG = new THREE.BoxGeometry(1, 1, 1), ballG = new THREE.SphereGeometry(0.6, 16, 12),
        diaG = new THREE.OctahedronGeometry(0.9);
    this._handleGeos = [cubeG, ballG, diaG];
    var sx, sy, sz, a;
    for(sx = -1; sx <= 1; sx += 2) for(sy = -1; sy <= 1; sy += 2) for(sz = -1; sz <= 1; sz += 2)
      this._addHandle('corner', [sx, sy, sz], cubeG);
    for(a = 0; a < 3; a++) for(sx = -1; sx <= 1; sx += 2){
      var sg = [0, 0, 0]; sg[a] = sx;
      this._addHandle('face', sg, ballG);
    }
    //◆ at the box centre MOVES it (offset) without resizing: raise the box on a low-riding hull
    //(an alligator) and the model sits deeper in the water. Shift = up/down only.
    this._addHandle('move', [0, 0, 0], diaG);

    //The sea: one grid, flat at rest, displaced while the wind preview runs.
    this.waterGeo = new THREE.PlaneGeometry(1, 1, 128, 128);
    this.waterGeo.rotateX(-Math.PI / 2);
    this._flat = Float32Array.from(this.waterGeo.attributes.position.array);
    this.water = new THREE.Mesh(this.waterGeo, new THREE.MeshStandardMaterial({color: C_WATER,
      transparent: true, opacity: 0.55, roughness: 0.6, metalness: 0.0, envMapIntensity: 0.25,
      depthWrite: false, side: THREE.DoubleSide}));
    this.water.renderOrder = 3;
    root.add(this.water);

    this.ghost = null;
    this._ghostSrc = null;
    this._ghostMats = [];
    this._mask = null;          //{vis, hider} under the ghost
    this._maskCache = null;     //ObjectWaterMask's cache slot for the borrowed scene
    this._maskMats = [
      new THREE.MeshBasicMaterial({color: 0xff6fb5, transparent: true, opacity: 0.4, depthWrite: false, side: THREE.DoubleSide}),
      new THREE.MeshBasicMaterial({colorWrite: false, side: THREE.DoubleSide})
    ];
  };

  var P = ALand.runtime.BuoyancyPreview.prototype;

  P._addHandle = function(kind, signs, geo){
    var m = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({color: kind === 'corner' ? C_HANDLE : kind === 'move' ? C_MOVE : C_BALL,
      depthTest: false, transparent: true}));
    m.renderOrder = 30;
    m.userData.handle = {kind: kind, signs: signs};
    this.box.add(m);
    this.handles.push(m);
  };

  //--- attach / detach ---------------------------------------------------------------------------
  P.attach = function(){
    var p = this.p;
    if(!this.root.parent) p.scene.add(this.root);
    var self = this;
    p._frameHook = function(){ return self._tick(); };
    p._pointerHook = {
      down: function(e){ return self._down(e); },
      move: function(e){ self._move(e); },
      up: function(){ self._up(); },
      hover: function(e){ self._hover(e); }
    };
  };

  P.detach = function(){
    var p = this.p;
    this.stopWind();
    if(this._seaView) this.setSeaView(false);
    if(this.root.parent) this.root.parent.remove(this.root);
    this._dropGhost();
    if(p._frameHook) p._frameHook = null;
    p._pointerHook = null;
    p._target.set(0, 0, 0);
    this.state = null;
    this.onChange = null;
    this._drag = null;
    p._dirty = true;
  };

  P.dispose = function(){
    this.detach();
    this._unit.dispose();
    this.edges.geometry.dispose();
    this._handleGeos.forEach(function(g){ g.dispose(); });
    this.waterGeo.dispose();
    if(this._grid) this._grid.dispose();
    [this.faces, this.edges, this.fill, this.water].concat(this.handles)
      .forEach(function(o){ o.material.dispose(); });
    this._maskMats.forEach(function(m){ m.dispose(); });
  };

  //The see-through copy. Rebuilt whenever the preview has borrowed a different scene.
  P._ensureGhost = function(){
    var src = this.p._pivot;
    if(this._ghostSrc === src && this.ghost) return;
    this._dropGhost();
    if(!src) return;
    var mats = this._ghostMats;
    var copy = src.clone(true);
    copy.visible = true;
    copy.traverse(function(o){
      if(!o.isMesh) return;
      var one = function(m){
        var g = new THREE.MeshStandardMaterial({
          color: (m && m.color) ? m.color.clone() : new THREE.Color(0xc4a27a),
          map: (m && m.map) || null, transparent: true, opacity: 0.35, depthWrite: false,
          side: THREE.DoubleSide, roughness: 0.8, metalness: 0.0
        });
        mats.push(g);
        return g;
      };
      o.material = Array.isArray(o.material) ? o.material.map(one) : one(o.material);
      o.renderOrder = 2;
    });
    var holder = new THREE.Group();
    holder.add(copy);
    this.ghost = holder;
    this._ghostSrc = src;
    this.frame.add(holder);
    src.visible = false;
    if(this._seaView) this._applySeaView();                    //the real model is hidden, not modified
  };

  //Show the water mask a draft config asks for (or none). The cap is built by the SAME code the
  //world uses, off the borrowed scene, with the draft config.
  P._applyMask = function(cfg){
    var OWM = ALand.runtime.ObjectWaterMask, b = this.p._borrowed;
    if(this._mask){
      if(this._mask.vis.parent) this._mask.vis.parent.remove(this._mask.vis);
      if(this._mask.hider.parent) this._mask.hider.parent.remove(this._mask.hider);
      this._mask = null;
    }
    if(!OWM || !b || !b.scene || !this.ghost || !cfg) return;
    var proxy = {scene: b.scene, config: cfg, size: b.size, _waterMask: this._maskCache};
    var cap = OWM.capFor(proxy);
    this._maskCache = proxy._waterMask;
    if(!cap) return;
    var c = cap.centre;
    var vis = new THREE.Mesh(cap.geometry, this._maskMats[0]);
    vis.position.set(-c.x, -c.y, -c.z);
    vis.renderOrder = 6;
    //Drawn before the sea (3) and writing depth: from above, the sea inside the outline is hidden.
    var hider = new THREE.Mesh(cap.geometry, this._maskMats[1]);
    hider.position.set(-c.x, -c.y + (cap.waterY - cap.capY) + 0.02 * (this._maxDim || 1) / (this.state.scale || 1), -c.z);
    //After the hull (2), so an OPAQUE hull is already drawn and keeps its floor, and before the sea
    //(3), which is what it exists to hide. (Sea view draws the hull opaque.)
    hider.renderOrder = 2.5;
    this.ghost.add(vis); this.ghost.add(hider);
    this._mask = {vis: vis, hider: hider};
    vis.visible = !this._seaView;
  };

  P._dropGhost = function(){
    if(this.ghost && this.ghost.parent) this.ghost.parent.remove(this.ghost);
    this._ghostMats.forEach(function(m){ m.dispose(); });
    this._ghostMats.length = 0;
    if(this._ghostSrc) this._ghostSrc.visible = true;
    this.ghost = null;
    this._ghostSrc = null;
  };

  //--- state ---------------------------------------------------------------------------------------
  //{size:[w,h,d], offset:[x,y,z], density, scale}. Idempotent: React re-sends what a drag just
  //reported, and that must not move anything.
  P.set = function(st, onChange){
    this.onChange = onChange || null;
    var prev = this.state;
    this.state = {size: st.size.slice(), offset: st.offset.slice(), density: +st.density,
                  scale: +st.scale || 1};
    this.attach();
    this._ensureGhost();
    if(this.ghost) this.ghost.scale.setScalar(this.state.scale);
    this._applyMask(st.cfg || null);
    var first = !prev;
    if(this._sim){
      var b = this._sim.body;
      var nb = BU().createBody(this.state.size, this.state.density, b.y);
      nb.vy = b.vy; nb.q = b.q; nb.wx = b.wx; nb.wz = b.wz;
      this._sim.body = nb;
    }
    this._layout();
    if(first) this._frame();
    this.p._dirty = true;
  };

  //Where the box centre rests: its bottom sunk by the submerged fraction of its height, or the
  //whole box just under when it sinks.
  P._restY = function(){
    var h = this.state.size[1], f = Math.min(1, BU().submergedFraction(this.state.density));
    return h * 0.5 - f * h;
  };

  //Frame the camera on the box and the model, whichever is bigger.
  P._frame = function(){
    var s = this.state.size, p = this.p;
    var md = 1;
    if(this.p._borrowed && this.p._borrowed.size){
      var z = this.p._borrowed.size;
      md = Math.max(z.x, z.y, z.z) * this.state.scale;
    }
    var maxDim = Math.max(s[0], s[1], s[2], md, 0.1);
    p.orbit.radius = maxDim * 2.2;
    p.minR = maxDim * 0.4; p.maxR = maxDim * 12;
    p.camera.near = Math.max(maxDim * 0.005, 0.001);
    p.camera.far = Math.max(maxDim * 200, 400);
    p.camera.updateProjectionMatrix();
    this._maxDim = maxDim;
    var L = Math.max(120, maxDim * 20);
    this.water.scale.set(L, 1, L);
    if(this._seaView) this._applySeaView();
  };

  P._layout = function(){
    var st = this.state, s = st.size, o = st.offset;
    this.box.position.set(o[0], o[1], o[2]);
    this.faces.scale.set(s[0], s[1], s[2]);
    this.edges.scale.set(s[0], s[1], s[2]);
    var f = Math.min(1, BU().submergedFraction(st.density));
    var fh = Math.max(1e-4, s[1] * f);
    this.fill.scale.set(s[0] * 0.999, fh, s[2] * 0.999);
    this.fill.position.set(0, -s[1] * 0.5 + fh * 0.5, 0);
    this.fill.visible = !this._sim && !this._seaView;
    for(var i = 0; i < this.handles.length; i++){
      var sg = this.handles[i].userData.handle.signs;
      this.handles[i].position.set(sg[0] * s[0] * 0.5, sg[1] * s[1] * 0.5, sg[2] * s[2] * 0.5);
    }
    this._composeFrame(this._sim ? this._sim.body : null);
  };

  //EDITING: THE MODEL NEVER MOVES. The frame is the model's own (its bounds centre at the origin),
  //the box sits at `offset` in it and goes wherever it is dragged, like a collision part, and the
  //SEA is drawn where that box would float (box centre less its rest height), so the waterline on
  //the hull is the answer. An earlier frame kept the box centred and re-seated the model under it
  //after every edit, which read as the box being tied to the model's centre (Dante, 2026-12-07).
  //WIND PREVIEW hooks them together: T(body) · R(tilt) · T(−offset), the sea at 0.
  P._composeFrame = function(body){
    var o = this.state.offset;
    if(body){
      _q.set(body.q[0], body.q[1], body.q[2], body.q[3]); _p.set(0, body.y, 0);
      _m1.compose(_p, _q, _s);
      _m2.makeTranslation(-o[0], -o[1], -o[2]);
      this.frame.matrix.multiplyMatrices(_m1, _m2);
      this.water.position.y = 0;
      this.p._target.set(0, body.y, 0);
    } else {
      this.frame.matrix.identity();
      this.water.position.y = this._seaY();
      this.p._target.set(0, 0, 0);
    }
    this.frame.matrixWorldNeedsUpdate = true;
  };
  //Where the sea stands in the model's frame while editing: the box centre less its rest height.
  P._seaY = function(){ return this.state.offset[1] - this._restY(); };

  //--- sea view ------------------------------------------------------------------------------------
  P.setSeaView = function(on){
    on = !!on;
    if(on === !!this._seaView) return;
    this._seaView = on;
    this._applySeaView();
    if(this.state) this._layout();
    this.p._dirty = true;
  };

  P._gridTexture = function(cells){
    if(!this._grid){
      var c = document.createElement('canvas'); c.width = c.height = 64;
      var g = c.getContext('2d');
      g.fillStyle = '#ffffff'; g.fillRect(0, 0, 64, 64);
      g.strokeStyle = '#9fb4c8'; g.lineWidth = 3; g.strokeRect(0, 0, 64, 64);
      var t = new THREE.CanvasTexture(c);
      t.wrapS = t.wrapT = THREE.RepeatWrapping;
      t.anisotropy = 4;
      this._grid = t;
    }
    this._grid.repeat.set(cells, cells);
    return this._grid;
  };

  P._applySeaView = function(){
    var on = !!this._seaView, wm = this.water.material, i;
    this.faces.visible = this.edges.visible = !on;
    for(i = 0; i < this.handles.length; i++) this.handles[i].visible = !on;
    if(this._mask) this._mask.vis.visible = !on;
    //Opaque hull and sea: the hider can then only matter to the sea, and a hull with no mask
    //shows its flooded floor, one with a mask shows it dry.
    this._ghostMats.forEach(function(m){
      m.transparent = !on; m.opacity = on ? 1 : 0.35; m.depthWrite = on; m.needsUpdate = true;
    });
    wm.transparent = !on; wm.opacity = on ? 1 : 0.55; wm.depthWrite = on;
    var cell = Math.max(0.25, (this._maxDim || 1) / 4);
    wm.map = on ? this._gridTexture(this.water.scale.x / cell) : null;
    wm.color.setHex(on ? 0x5b8fb8 : C_WATER);
    wm.needsUpdate = true;
  };

  //--- per frame -----------------------------------------------------------------------------------
  P._tick = function(){
    var p = this.p, changed = false;
    //Handles hold their size on screen.
    var hs = p.orbit.radius * 0.016;
    for(var i = 0; i < this.handles.length; i++){
      var h = this.handles[i], kd = h.userData.handle.kind, k = (kd === 'corner' ? hs : kd === 'move' ? hs * 1.3 : hs * 0.9) * (h === this._hot ? 1.4 : 1);
      if(h.scale.x !== k){ h.scale.setScalar(k); changed = true; }
    }
    var sim = this._sim;
    if(sim){
      var now = performance.now();
      var dt = Math.min(0.05, (now - sim.last) / 1000);
      sim.last = now;
      //Sub-step: the solver is buoyant's, which runs once per frame at ≤ 50 ms; two halves
      //keep a light hull stable on a slow frame without changing what it does on a fast one.
      var sea = sim.sea, t;
      for(var k2 = 0; k2 < 2; k2++){
        sim.t += dt * 0.5;
        t = sim.t;
        BU().step(sim.body, function(x, z){ return BU().seaHeight(sea, x, z, t); }, dt * 0.5);
      }
      var floor = -this._maxDim * 3;
      if(sim.body.y < floor){ sim.body.y = floor; sim.body.vy = 0; }
      this._displaceWater(sim.t);
      this._composeFrame(sim.body);
      changed = true;
    }
    return changed;
  };

  P._displaceWater = function(t){
    var pos = this.waterGeo.attributes.position, a = pos.array, f = this._flat;
    var L = this.water.scale.x, sea = this._sim ? this._sim.sea : null;
    for(var i = 0; i < a.length; i += 3){
      a[i + 1] = sea ? BU().seaHeight(sea, f[i] * L, f[i + 2] * L, t) : 0;
    }
    pos.needsUpdate = true;
    this.waterGeo.computeVertexNormals();
  };

  //--- wind preview --------------------------------------------------------------------------------
  P.setWind = function(on, speed){
    if(!on){ this.stopWind(); return; }
    if(!this.state) return;
    var sea = BU().windSea(speed);
    if(this._sim){ this._sim.sea = sea; return; }
    this._sim = {sea: sea, t: 0, last: performance.now(),
                 body: BU().createBody(this.state.size, this.state.density, this._restY())};
    this.fill.visible = false;
    this.p._dirty = true;
  };

  P.stopWind = function(){
    if(!this._sim) return;
    this._sim = null;
    this._displaceWater(0);
    if(this.state) this._layout();
    this.p._dirty = true;
  };

  //--- handles -------------------------------------------------------------------------------------
  P._rayFrom = function(e){
    var el = this.p.renderer.domElement, r = el.getBoundingClientRect();
    _ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    _ray.setFromCamera(_ndc, this.p.camera);
    return _ray;
  };

  P._pick = function(e){
    if(this._sim || !this.state) return null;
    this.root.updateMatrixWorld(true);
    var hits = this._rayFrom(e).intersectObjects(this.handles, false);
    if(!hits.length) return null;
    //◆ first: a face handle seen head-on sits right on it.
    for(var i = 0; i < hits.length; i++) if(hits[i].object.userData.handle.kind === 'move') return hits[i].object;
    return hits[0].object;
  };

  P._hover = function(e){
    var h = this._seaView ? null : this._pick(e);
    if(h === this._hot) return;
    this._hot = h;                          //_tick grows it; colour stays the handle's own
    this.p.renderer.domElement.style.cursor = h ? 'move' : 'grab';
    this.p._dirty = true;
  };

  P._down = function(e){
    if(e.button) return false;                    //middle-drag pans (ObjectPreview)
    var h = this._seaView ? null : this._pick(e);
    if(!h) return false;
    var st = this.state, hd = h.userData.handle;
    //Everything the drag needs, frozen at its start: the OPPOSITE face on each moving axis stays
    //put, and the handle's own start point anchors the line/plane the pointer is projected onto.
    var opp = [0, 0, 0];
    for(var a = 0; a < 3; a++) opp[a] = st.offset[a] - hd.signs[a] * st.size[a] * 0.5;
    var start = new THREE.Vector3(st.offset[0] + hd.signs[0] * st.size[0] * 0.5,
                                  st.offset[1] + hd.signs[1] * st.size[1] * 0.5,
                                  st.offset[2] + hd.signs[2] * st.size[2] * 0.5);
    var dr = this._drag = {h: h, signs: hd.signs, kind: hd.kind, opp: opp, start: start, o0: st.offset.slice()};
    if(hd.kind === 'move'){
      //the plane through the box centre facing the camera, in the model frame
      var lr0 = this._localRay(e), n0 = new THREE.Vector3();
      this.p.camera.getWorldDirection(n0); n0.transformDirection(_inv);
      var dn0 = n0.dot(lr0.d);
      if(Math.abs(dn0) < 1e-6){ this._drag = null; return false; }
      var t0 = n0.dot(new THREE.Vector3().subVectors(start, lr0.o)) / dn0;
      dr.n = n0; dr.hit0 = lr0.o.clone().addScaledVector(lr0.d, t0);
    }
    this.p.renderer.domElement.style.cursor = 'move';
    return true;
  };

  //Pointer ray in the MODEL frame (the frame `offset` and `size` live in).
  P._localRay = function(e){
    var r = this._rayFrom(e);
    this.frame.updateMatrixWorld(true);
    _inv.copy(this.frame.matrixWorld).invert();
    _o.copy(r.ray.origin).applyMatrix4(_inv);
    _d.copy(r.ray.direction).transformDirection(_inv);
    return {o: _o, d: _d};
  };

  P._move = function(e){
    var dr = this._drag;
    if(!dr) return;
    var lr = this._localRay(e), st = this.state, target = [null, null, null], a;
    if(dr.kind === 'move'){
      var dm = dr.n.dot(lr.d);
      if(Math.abs(dm) < 1e-6) return;
      var tm = dr.n.dot(new THREE.Vector3().subVectors(dr.start, lr.o)) / dm;
      var hm = lr.o.clone().addScaledVector(lr.d, tm), mo = dr.o0.slice();
      for(a = 0; a < 3; a++){
        if(e.shiftKey && a !== 1) continue;      //Shift: up / down only
        mo[a] = +(dr.o0[a] + hm.getComponent(a) - dr.hit0.getComponent(a)).toFixed(3);
      }
      st.offset = mo;
      this._layout();
      if(this.onChange) this.onChange({size: st.size.slice(), offset: mo});
      return;
    }
    if(dr.kind === 'face'){
      //Closest point on the line through the handle along its axis.
      for(a = 0; a < 3; a++) if(dr.signs[a]) break;
      var u = new THREE.Vector3(); u.setComponent(a, 1);
      var w0 = new THREE.Vector3().subVectors(dr.start, lr.o);
      var b = u.dot(lr.d), c = lr.d.dot(lr.d), dd = u.dot(w0), ee = lr.d.dot(w0);
      var den = c - b * b;
      if(Math.abs(den) < 1e-6) return;          //looking straight down the axis
      var t = (b * ee - c * dd) / den;
      target[a] = dr.start.getComponent(a) + t;
    } else {
      //Corner: the plane through the corner facing the camera.
      var n = new THREE.Vector3();
      this.p.camera.getWorldDirection(n);
      n.transformDirection(_inv);
      var dn = n.dot(lr.d);
      if(Math.abs(dn) < 1e-6) return;
      var tt = n.dot(new THREE.Vector3().subVectors(dr.start, lr.o)) / dn;
      var q = lr.o.clone().addScaledVector(lr.d, tt);
      for(a = 0; a < 3; a++) target[a] = q.getComponent(a);
    }
    var size = st.size.slice(), off = st.offset.slice(), MIN = BU().MIN_SIZE_M;
    for(a = 0; a < 3; a++){
      if(target[a] == null || !dr.signs[a]) continue;
      var s = dr.signs[a];
      var sz = Math.max(MIN, s * (target[a] - dr.opp[a]));
      sz = Math.min(sz, 500);
      size[a] = +sz.toFixed(3);
      off[a] = +(dr.opp[a] + s * sz * 0.5).toFixed(3);
    }
    st.size = size; st.offset = off;
    this._layout();
    if(this.onChange) this.onChange({size: size, offset: off});
  };

  P._up = function(){
    if(!this._drag) return;
    this._drag = null;
    this._layout();
    this.p.renderer.domElement.style.cursor = 'grab';
  };

  //--- ObjectPreview entry points --------------------------------------------------------------
  var OP = ALand.runtime.ObjectPreview && ALand.runtime.ObjectPreview.prototype;
  if(OP){
    OP.setBuoyancy = function(st, onChange){
      if(!this._buoy) this._buoy = new ALand.runtime.BuoyancyPreview(this);
      this._buoy.set(st, onChange);
    };
    OP.clearBuoyancy = function(){ if(this._buoy) this._buoy.detach(); };
    OP.setBuoyancySeaView = function(on){ if(this._buoy && this._buoy.state) this._buoy.setSeaView(on); };
    OP.setBuoyancyWind = function(on, speed){ if(this._buoy && this._buoy.state) this._buoy.setWind(on, speed); };
    //A swapped or released model takes the ghost with it — the next setBuoyancy rebuilds it.
    var release = OP._release;
    OP._release = function(){
      if(this._buoy && this._buoy.state) this._buoy.detach();
      return release.apply(this, arguments);
    };
  }
})();
