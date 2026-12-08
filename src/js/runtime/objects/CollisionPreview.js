//CollisionPreview — the Collision tab's viewport: the object SEE-THROUGH with the shape that
//ObjectPhysics will build for it drawn over it, each face tinted by whether it carries you.
//
//A MODE OF ObjectPreview, like BuoyancyPreview: it borrows the one live preview's renderer,
//camera and orbit, and drives it through `_frameHook` (handles hold their size on screen) and
//`_pointerHook` (a drag that starts on a handle is ours, anywhere else orbits). Nothing here
//ships in a build.
//
//IT DRAWS ObjectPhysics.describeAsset(asset, draftCfg) — never its own idea of the shape:
//  · hulls (Auto on something solid, or an uploaded Mesh) — each part's CONVEX HULL, built by
//    three's ConvexHull from the same points Rapier hulls. A concave part shows filled in, which
//    is exactly how it collides.
//  · compound (PRIMITIVES: box, plane, cylinder, sphere, capsule, hull, deck) — every part; the
//    SELECTED one carries a gizmo in one of two MODES (setMode; R over the preview flips it):
//    SIZE — ▢ corner / ● face handles; ROTATE — X / Y / Z rings (Shift snaps to 15°). The centre ◆
//    moves it in both. A DECK instead shows a ● per control point: drag = up/down, Shift = free,
//    Shift-click its body = add a point (Alt alias), Delete over a point = remove it. Clicking a part selects it.
//OCCLUSION: by default a depth-only copy of the model hides what is behind or inside it, and every
//edge is drawn twice — solid where seen, faint where hidden — so "is the collision above the deck"
//reads at a glance. setXray(true) brings back the see-through-everything view.
//  · trunk — a cylinder, with a ● handle on a ring that sets the radius.
//  · nothing (Phantom, too small, grass with no trunk) — just the ghost.
//GREEN faces carry (n.y ≥ cos walkSlope), RED ones block. It is the slope law ObjectPhysics
//applies, read off the upright asset; a placed copy tilted on a hillside tilts its faces too.
//
//FRAMES. describe() answers in the instancer's local frame (up-axis correction × the scene's own
//node matrices — ObjectColliders.protosOf). The preview shows the scene inside pivot(up) →
//holder(recentre), so that frame maps into the viewer by holder.matrixWorld × R(up)⁻¹. Units are
//the model's own; config values are metres at import scale, so × / ÷ config.scale at the edges.
//A part's offset is its centre minus the bounds centre (ObjectColliders.boundsCentre).
//
//Classic ES5; THREE from the A-Frame global; THREE.ConvexHull from vendor/convex-hull.js.

ALand.runtime = ALand.runtime || {};

(function(){
  var C_CARRY = 0x5fbf7a, C_BLOCK = 0xd9625b, C_EDGE = 0xe8e9ec, C_SEL = 0x8fd3ff, C_HANDLE = 0xe8e9ec, C_BALL = 0xb9cfe3, C_POINT = 0xffd36b;
  var C_AXES = [0xe0605a, 0x7fcf6a, 0x5b8fe8];
  var MIN_M = 0.05, SNAP_DEG = 15;
  var ROUND = { cylinder: 1, capsule: 1, sphere: 1 };

  var _ray = new THREE.Raycaster(), _ndc = new THREE.Vector2();
  var _inv = new THREE.Matrix4(), _o = new THREE.Vector3(), _d = new THREE.Vector3();

  ALand.runtime.CollisionPreview = function(preview){
    this.p = preview;
    this.state = null;          //{asset, cfg, scale, sel}
    this.desc = null;           //what ObjectPhysics.describeAsset returned for it
    this.onChange = null;       //called with a config patch while a handle is dragged
    this.onSelect = null;       //called with a part index when a part is clicked
    this._drag = null;
    this._hot = null;
    this._sig = '';
    this._mode = 'size';        //'size' | 'rotate': which handles the selected part shows
    this._xray = false;         //true: nothing hides anything (the old view)
    this._over = false;         //pointer over the preview (R / Delete only act then)

    var root = this.root = new THREE.Group();
    root.name = 'collision-preview';
    //describe frame → viewer (composed by hand in _place).
    var frame = this.frame = new THREE.Group();
    frame.matrixAutoUpdate = false;
    root.add(frame);

    this._mats = {
      carry: new THREE.MeshBasicMaterial({color: C_CARRY, transparent: true, opacity: 0.38, depthWrite: false, side: THREE.DoubleSide}),
      block: new THREE.MeshBasicMaterial({color: C_BLOCK, transparent: true, opacity: 0.38, depthWrite: false, side: THREE.DoubleSide}),
      //pulled toward the camera a hair: a deck's top lies ON the model's deck, and would z-fight it
      tint:  new THREE.MeshBasicMaterial({vertexColors: true, transparent: true, opacity: 0.38, depthWrite: false, side: THREE.DoubleSide,
                                          polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -4}),
      edge:  new THREE.LineBasicMaterial({color: C_EDGE, transparent: true, opacity: 0.85}),
      sel:   new THREE.LineBasicMaterial({color: C_SEL, transparent: true, opacity: 1}),
      //the same edges where something is in front of them: faint, never hidden
      edgeHid: new THREE.LineBasicMaterial({color: C_EDGE, transparent: true, opacity: 0.2, depthTest: false}),
      selHid:  new THREE.LineBasicMaterial({color: C_SEL, transparent: true, opacity: 0.4, depthTest: false}),
      curve:   new THREE.LineBasicMaterial({color: C_POINT, transparent: true, opacity: 0.9, depthTest: false}),
      depth:   new THREE.MeshBasicMaterial({colorWrite: false, side: THREE.DoubleSide})
    };

    //TRUNK rig: a cylinder (side · top · bottom groups), a ring at mid-height and its handle.
    this._cyl = new THREE.CylinderGeometry(1, 1, 1, 32, 1, false);
    this._cylEdges = new THREE.EdgesGeometry(this._cyl, 30);
    this.trunkRig = new THREE.Group();
    this.trunkFaces = new THREE.Mesh(this._cyl, [this._mats.block, this._mats.carry, this._mats.block]);
    this.trunkFaces.renderOrder = 5;
    this.trunkEdges = new THREE.LineSegments(this._cylEdges, this._mats.edge);
    this.trunkEdges.renderOrder = 20;
    this.trunkHid = new THREE.LineSegments(this._cylEdges, this._mats.edgeHid);
    this.trunkHid.renderOrder = 19;
    this.trunkRig.add(this.trunkHid);
    var ringPts = [], k, a;
    for(k = 0; k <= 64; k++){ a = k / 64 * Math.PI * 2; ringPts.push(new THREE.Vector3(Math.cos(a), 0, Math.sin(a))); }
    this._ringGeo = new THREE.BufferGeometry().setFromPoints(ringPts);
    this.ring = new THREE.Line(this._ringGeo, new THREE.LineBasicMaterial({color: C_BALL, depthTest: false, transparent: true}));
    this.ring.renderOrder = 25;
    this.trunkRig.add(this.trunkFaces); this.trunkRig.add(this.trunkEdges); this.trunkRig.add(this.ring);
    frame.add(this.trunkRig);

    //SHAPES: hulls or primitives, rebuilt when the shape changes.
    this.shapeRig = new THREE.Group();
    frame.add(this.shapeRig);
    this._partMeshes = [];      //pickable primitive bodies, userData.part = index

    //GIZMO for the selected primitive, in its own frame (centre + rotation).
    this.gizmo = new THREE.Group();
    frame.add(this.gizmo);
    this.handles = [];
    var cubeG = new THREE.BoxGeometry(1, 1, 1), ballG = new THREE.SphereGeometry(0.6, 16, 12),
        diaG = new THREE.OctahedronGeometry(0.9);
    this._torus = new THREE.TorusGeometry(1, 0.03, 6, 96);
    this._handleGeos = [cubeG, ballG, diaG];
    var sx, sy, sz;
    for(sx = -1; sx <= 1; sx += 2) for(sy = -1; sy <= 1; sy += 2) for(sz = -1; sz <= 1; sz += 2)
      this._addHandle(this.gizmo, 'corner', [sx, sy, sz], cubeG, C_HANDLE);
    for(a = 0; a < 3; a++) for(sx = -1; sx <= 1; sx += 2){
      var sg = [0, 0, 0]; sg[a] = sx;
      this._addHandle(this.gizmo, 'face', sg, ballG, C_BALL);
    }
    this.moveHandle = this._addHandle(this.gizmo, 'move', [0, 0, 0], diaG, C_SEL);
    this.rings = [];
    for(a = 0; a < 3; a++){
      var rm = new THREE.Mesh(this._torus, new THREE.MeshBasicMaterial({color: C_AXES[a], depthTest: false, transparent: true, opacity: 0.85}));
      rm.renderOrder = 28;
      if(a === 0) rm.rotation.y = Math.PI / 2;          //torus lies in XY; turn it to face its axis
      if(a === 1) rm.rotation.x = Math.PI / 2;
      rm.userData.handle = {kind: 'rotate', axis: a};
      this.gizmo.add(rm);
      this.rings.push(rm);
    }
    this.radiusHandle = this._addHandle(this.trunkRig, 'radius', [1, 0, 0], ballG, C_BALL);
    this._ballG = ballG;
    this.pointHandles = [];     //a deck's control points, made as needed (kind 'point', idx)

    this.ghost = null;
    this._ghostSrc = null;
    this._ghostKey = '';
    this._ghostMats = [];
  };

  var P = ALand.runtime.CollisionPreview.prototype;

  P._addHandle = function(parent, kind, signs, geo, color){
    var m = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({color: color, depthTest: false, transparent: true}));
    m.renderOrder = 30;
    m.userData.handle = {kind: kind, signs: signs};
    parent.add(m);
    this.handles.push(m);
    return m;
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
      hover: function(e){ self._over = true; self._hover(e); }
    };
    if(!this._keyFn && typeof window !== 'undefined' && window.addEventListener){
      this._leaveFn = function(){ self._over = false; };
      //CAPTURE phase, and only while the pointer is over the preview: Delete there must not reach
      //the editor (which would delete the selected world objects), nor R anything else.
      this._keyFn = function(e){ self._key(e); };
      window.addEventListener('keydown', this._keyFn, true);
    }
    var el = p.renderer && p.renderer.domElement;
    if(this._leaveFn && el && el.addEventListener && this._leaveEl !== el){
      if(this._leaveEl) this._leaveEl.removeEventListener('pointerleave', this._leaveFn);
      this._leaveEl = el;
      el.addEventListener('pointerleave', this._leaveFn);
    }
  };

  P._key = function(e){
    if(!this.state || !this._over || e.ctrlKey || e.metaKey || e.altKey) return;
    var t = e.target, tag = t && t.tagName;
    if(tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (t && t.isContentEditable)) return;
    if(e.code === 'KeyR' && !e.repeat){
      this.setMode(this._mode === 'size' ? 'rotate' : 'size');
      if(this.onMode) this.onMode(this._mode);
      e.preventDefault(); e.stopPropagation();
    } else if((e.code === 'Delete' || e.code === 'Backspace') && this._hot && this._hot.userData.handle.kind === 'point'){
      this._removePoint(this._hot.userData.handle.idx);
      e.preventDefault(); e.stopPropagation();
    }
  };

  //'size' | 'rotate'.
  P.setMode = function(m){
    this._mode = m === 'rotate' ? 'rotate' : 'size';
    this._layoutGizmo();
    this.p._dirty = true;
  };

  P.setXray = function(on){
    this._xray = !!on;
    if(this.depthCopy) this.depthCopy.visible = !this._xray;
    this.p._dirty = true;
  };

  P.detach = function(){
    var p = this.p;
    if(this.root.parent) this.root.parent.remove(this.root);
    this._dropGhost();
    this._clearShapes();
    p._frameHook = null;
    p._pointerHook = null;
    if(this._keyFn){ window.removeEventListener('keydown', this._keyFn, true); this._keyFn = null; }
    if(this._leaveEl){ this._leaveEl.removeEventListener('pointerleave', this._leaveFn); this._leaveEl = null; }
    this._over = false;
    this.onMode = null;
    this.state = null;
    this.desc = null;
    this._sig = '';
    this.onChange = this.onSelect = null;
    this._drag = null;
    p._dirty = true;
  };

  //The see-through copy (the real materials are shared with the instancer — never fade those).
  P._ensureGhost = function(){
    var src = this.p._pivot, key = this.p._up || 'y';
    if(this._ghostSrc === src && this.ghost && this._ghostKey === key) return;
    this._dropGhost();
    if(!src) return;
    var mats = this._ghostMats;
    src.visible = true;
    var copy = src.clone(true);
    copy.traverse(function(o){
      if(!o.isMesh) return;
      var one = function(m){
        var g = new THREE.MeshStandardMaterial({
          color: (m && m.color) ? m.color.clone() : new THREE.Color(0xc4a27a),
          map: (m && m.map) || null, transparent: true, opacity: 0.3, depthWrite: false,
          side: THREE.DoubleSide, roughness: 0.8, metalness: 0.0
        });
        mats.push(g);
        return g;
      };
      o.material = Array.isArray(o.material) ? o.material.map(one) : one(o.material);
      o.renderOrder = 2;
    });
    this.ghost = copy;
    this._ghostSrc = src;
    this._ghostKey = key;
    this.root.add(copy);
    //THE DEPTH PRE-PASS: the model's shape in the depth buffer only, before anything else, so the
    //collision faces and solid edges behind or inside it are hidden (setXray turns it off).
    var dm = this._mats.depth, dc = src.clone(true);
    dc.visible = !this._xray;
    dc.traverse(function(o){ if(o.isMesh){ o.material = dm; o.renderOrder = 1; } });
    this.depthCopy = dc;
    this.root.add(dc);
    src.visible = false;
  };

  P._dropGhost = function(){
    if(this.ghost && this.ghost.parent) this.ghost.parent.remove(this.ghost);
    if(this.depthCopy && this.depthCopy.parent) this.depthCopy.parent.remove(this.depthCopy);
    this.depthCopy = null;
    this._ghostMats.forEach(function(m){ m.dispose(); });
    this._ghostMats.length = 0;
    if(this._ghostSrc) this._ghostSrc.visible = true;
    this.ghost = null;
    this._ghostSrc = null;
  };

  P._clearShapes = function(){
    var r = this.shapeRig;
    r.traverse(function(o){ if(o.geometry) o.geometry.dispose(); });
    while(r.children.length) r.remove(r.children[0]);
    this._partMeshes = [];
    this._sig = '';
  };

  //--- state ---------------------------------------------------------------------------------------
  //{asset, cfg, scale, sel, onSelect}. Idempotent: React re-sends what a drag just reported.
  P.set = function(st, onChange){
    this.onChange = onChange || null;
    this.onSelect = st.onSelect || null;
    if(st.onMode) this.onMode = st.onMode;
    this.state = {asset: st.asset, cfg: st.cfg || {}, scale: +st.scale || 1, sel: st.sel != null ? st.sel : -1};
    this.attach();
    this._ensureGhost();
    this._place();
    var PH = ALand.runtime.ObjectPhysics;
    this.desc = (PH && PH.describeAsset) ? PH.describeAsset(st.asset, this.state.cfg) : null;
    this._bounds = this._boundsCentre();
    this._layout();
    this.p._dirty = true;
    return this.desc;
  };

  //describe frame → viewer: holder.matrixWorld × R(up)⁻¹.
  P._place = function(){
    var p = this.p;
    if(!p._holder){ this.frame.visible = false; return; }
    this.frame.visible = true;
    p.scene.updateMatrixWorld(true);
    var rInv = new THREE.Matrix4();
    if((this.state.cfg.upAxis || 'y') === 'z') rInv.makeRotationX(Math.PI / 2);
    this.frame.matrix.multiplyMatrices(p._holder.matrixWorld, rInv);
    this.frame.matrixWorldNeedsUpdate = true;
  };

  //The bounds centre every part's offset is measured from (ObjectColliders.boundsCentre).
  P._boundsCentre = function(){
    var OC = ALand.runtime.ObjectColliders, a = this.state.asset;
    if(!OC || !a || !a.scene) return [0, 0, 0];
    var key = a.id + '|' + (this.state.cfg.upAxis || 'y');
    if(this._bKey === key && this._bVal) return this._bVal;
    this._bKey = key;
    this._bVal = OC.boundsCentre(OC.protosOf(a, this.state.cfg));
    return this._bVal;
  };

  P._cosWalk = function(){ return this.desc ? this.desc.cosWalk : Math.cos(50 * Math.PI / 180); };

  //The selected primitive, resolved (describe frame), or null.
  P._selPart = function(){
    var d = this.desc, i = this.state && this.state.sel;
    return (d && d.kind === 'compound' && i >= 0 && i < d.parts.length) ? d.parts[i] : null;
  };

  P._layout = function(){
    var d = this.desc, cw = this._cosWalk(), m = this._mats;
    this.trunkRig.visible = !!d && d.kind === 'trunk';
    this.shapeRig.visible = !!d && (d.kind === 'hulls' || d.kind === 'compound' || d.kind === 'box' || d.kind === 'mesh');
    if(d && d.kind === 'trunk'){
      this.trunkRig.position.set(d.c[0], d.c[1], d.c[2]);
      this.trunkFaces.scale.set(d.r, d.hh * 2, d.r); this.trunkEdges.scale.copy(this.trunkFaces.scale);
      this.trunkFaces.material = [cw <= 0 ? m.carry : m.block, m.carry, m.block];
      this.ring.scale.set(d.r, 1, d.r);
      this.radiusHandle.position.set(d.r, 0, 0);
    }
    if(d && this.shapeRig.visible){
      var sig = JSON.stringify([d.kind, d.kind === 'mesh' ? [d.idx.length, d.verts.length] : d.kind === 'hulls' ? d.parts.map(function(p){ return [p.length, p[0], p[p.length - 1]]; })
                                : d.kind === 'compound' ? d.parts.map(function(p){ return [p.type, p.c, p.q, p.h, p.ctrl || 0, p.segs ? p.segs.length : 0]; }) : [d.c, d.h],
                                cw.toFixed(4), this.state.sel]);
      if(sig !== this._sig){
        this._clearShapes();
        this._sig = sig;
        if(d.kind === 'mesh') this._buildMesh(d, cw);
        else if(d.kind === 'hulls') this._buildHulls(d.parts, cw);
        else if(d.kind === 'compound') this._buildParts(d.parts, cw);
        else this._buildParts([{type: 'box', c: d.c, q: [0, 0, 0, 1], h: d.h}], cw, true);
      }
    } else if(this._sig) this._clearShapes();
    if(!d || d.kind === 'trunk') this._hullStats = null;
    this._layoutGizmo();
  };

  //Tint a geometry (in part-local space, turned by q) per face, by walk slope. Returns
  //{geo, carry, faces}.
  var _n = new THREE.Vector3(), _qq = new THREE.Quaternion();
  //`hollow`: a surface with no inside (a trimesh), whose faces carry from whichever side is up,
  //as groundAt treats them: winding is not to be trusted in an asset mesh.
  function tinted(geo, q, cw, hollow){
    var g = geo.index ? geo.toNonIndexed() : geo;
    g.deleteAttribute('normal'); g.deleteAttribute('uv');
    g.computeVertexNormals();
    _qq.set(q[0], q[1], q[2], q[3]);
    var nrm = g.attributes.normal, col = new Float32Array(nrm.count * 3), carry = 0;
    var cC = new THREE.Color(C_CARRY), cB = new THREE.Color(C_BLOCK);
    for(var i = 0; i < nrm.count; i += 3){
      _n.fromBufferAttribute(nrm, i).applyQuaternion(_qq);
      var ny = hollow ? Math.abs(_n.y) : _n.y, c = ny >= cw ? cC : cB;
      if(ny >= cw) carry++;
      for(var k = 0; k < 3; k++){ col[(i + k) * 3] = c.r; col[(i + k) * 3 + 1] = c.g; col[(i + k) * 3 + 2] = c.b; }
    }
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    if(g !== geo) geo.dispose();
    return {geo: g, carry: carry, faces: nrm.count / 3};
  }

  function hullGeometry(points){
    if(!THREE.ConvexHull) return null;
    var pts = [];
    for(var i = 0; i + 2 < points.length; i += 3) pts.push(new THREE.Vector3(points[i], points[i + 1], points[i + 2]));
    var hull;
    try { hull = new THREE.ConvexHull().setFromPoints(pts); } catch(e){ return null; }
    var pos = [];
    for(var f = 0; f < hull.faces.length; f++){
      var e0 = hull.faces[f].edge, edge = e0.next;
      do {
        var a = e0.head().point, b = edge.head().point, c = edge.next.head().point;
        pos.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
        edge = edge.next;
      } while(edge.next !== e0);
    }
    if(!pos.length) return null;
    var g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    return g;
  }

  P._addBody = function(geo, q, cw, edgeMat, parent, hollow){
    var t = tinted(geo, q, cw, hollow);
    var mesh = new THREE.Mesh(t.geo, this._mats.tint);
    mesh.renderOrder = 5;
    parent.add(mesh);
    var eg = new THREE.EdgesGeometry(t.geo, 20);
    var lines = new THREE.LineSegments(eg, edgeMat);
    lines.renderOrder = 20;
    parent.add(lines);
    var hid = new THREE.LineSegments(eg, edgeMat === this._mats.sel ? this._mats.selHid : this._mats.edgeHid);
    hid.renderOrder = 19;
    parent.add(hid);
    this._hullStats.faces += t.faces; this._hullStats.carry += t.carry; this._hullStats.parts++;
    return mesh;
  };

  //The exact mesh (ObjectPhysics' 'mesh' kind: an asset too big to shell): its solid triangles as they collide.
  P._buildMesh = function(d, cw){
    this._hullStats = {parts: 0, faces: 0, carry: 0};
    var g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(d.verts), 3));
    g.setIndex(new THREE.BufferAttribute(new Uint32Array(d.idx), 1));
    g = g.toNonIndexed();
    g.computeVertexNormals();
    this._addBody(g, [0, 0, 0, 1], cw, this._mats.edge, this.shapeRig, true);
    this.p._dirty = true;
  };

  //Each hull part (describe frame) as flat-shaded tinted triangles plus edges.
  P._buildHulls = function(parts, cw){
    this._hullStats = {parts: 0, faces: 0, carry: 0};
    for(var p = 0; p < parts.length; p++){
      var g = hullGeometry(parts[p]);
      if(g) this._addBody(g, [0, 0, 0, 1], cw, this._mats.edge, this.shapeRig);
    }
    this.p._dirty = true;
  };

  //Primitives, each in its own group at its centre and rotation.
  P._buildParts = function(parts, cw, fixed){
    this._hullStats = {parts: 0, faces: 0, carry: 0};
    var sel = fixed ? -1 : this.state.sel;
    for(var i = 0; i < parts.length; i++){
      var pt = parts[i], geo;
      if(pt.type === 'deck'){
        //its boxes, each in its own frame, all picking as this part; and the curve they follow
        for(var s2 = 0; s2 < pt.segs.length; s2++){
          var sg = pt.segs[s2], sgrp = new THREE.Group();
          sgrp.position.set(sg.c[0], sg.c[1], sg.c[2]);
          sgrp.quaternion.set(sg.q[0], sg.q[1], sg.q[2], sg.q[3]);
          var sb = this._addBody(new THREE.BoxGeometry(sg.h[0] * 2, sg.h[1] * 2, sg.h[2] * 2), sg.q, cw, i === sel ? this._mats.sel : this._mats.edge, sgrp);
          sb.userData.part = i;
          if(!fixed) this._partMeshes.push(sb);
          this.shapeRig.add(sgrp);
        }
        if(i === sel && pt.curve){
          var cg = new THREE.Group(), cpts = pt.curve.map(function(v){ return new THREE.Vector3(v[0], v[1], v[2]); });
          cg.position.set(pt.c[0], pt.c[1], pt.c[2]);
          cg.quaternion.set(pt.q[0], pt.q[1], pt.q[2], pt.q[3]);
          var cl = new THREE.Line(new THREE.BufferGeometry().setFromPoints(cpts), this._mats.curve);
          cl.renderOrder = 26;
          cg.add(cl);
          this.shapeRig.add(cg);
        }
        continue;
      }
      if(pt.type === 'hull' || pt.type === 'mesh'){
        //Back into the part's own frame: q⁻¹ · (p − c).
        var inv = new THREE.Quaternion(pt.q[0], pt.q[1], pt.q[2], pt.q[3]).invert(), v = new THREE.Vector3(), loc = [];
        for(var j = 0; j < pt.pts.length; j += 3){
          v.set(pt.pts[j] - pt.c[0], pt.pts[j + 1] - pt.c[1], pt.pts[j + 2] - pt.c[2]).applyQuaternion(inv);
          loc.push(v.x, v.y, v.z);
        }
        if(pt.type === 'mesh'){                       //its own triangles, flat-shaded as it collides
          geo = new THREE.BufferGeometry();
          geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(loc), 3));
          geo.setIndex(new THREE.BufferAttribute(new Uint32Array(pt.tris), 1));
          geo = geo.toNonIndexed();
          geo.computeVertexNormals();
        }
        else geo = hullGeometry(loc);
      }
      else if(pt.type === 'sphere') geo = new THREE.SphereGeometry(pt.r, 20, 14);
      else if(pt.type === 'cylinder') geo = new THREE.CylinderGeometry(pt.r, pt.r, pt.hh * 2, 28);
      else if(pt.type === 'capsule') geo = new THREE.CapsuleGeometry(pt.r, pt.hh * 2, 6, 20);
      else geo = new THREE.BoxGeometry(pt.h[0] * 2, pt.h[1] * 2, pt.h[2] * 2);
      if(!geo) continue;
      var grp = new THREE.Group();
      grp.position.set(pt.c[0], pt.c[1], pt.c[2]);
      grp.quaternion.set(pt.q[0], pt.q[1], pt.q[2], pt.q[3]);
      var body = this._addBody(geo, pt.q, cw, i === sel ? this._mats.sel : this._mats.edge, grp, pt.type === 'mesh');
      body.userData.part = i;
      if(!fixed) this._partMeshes.push(body);
      this.shapeRig.add(grp);
    }
    this.p._dirty = true;
  };

  //Gizmo on the selected primitive: which handles exist depends on its type.
  P._layoutGizmo = function(){
    var pt = this._selPart();
    this.gizmo.visible = !!pt;
    if(!pt) return;
    this.gizmo.position.set(pt.c[0], pt.c[1], pt.c[2]);
    this.gizmo.quaternion.set(pt.q[0], pt.q[1], pt.q[2], pt.q[3]);
    var sizing = this._mode !== 'rotate';
    var h = pt.h, round = ROUND[pt.type], sizeable = sizing && pt.type !== 'hull' && pt.type !== 'deck' && pt.type !== 'mesh';
    for(var r = 0; r < 3; r++) this.rings[r].visible = !sizing;
    //a deck's control points (size mode)
    var ctrl = pt.type === 'deck' && sizing ? pt.ctrl : [];
    while(this.pointHandles.length < ctrl.length){
      var ph = this._addHandle(this.gizmo, 'point', [0, 0, 0], this._ballG, C_POINT);
      ph.userData.handle.idx = this.pointHandles.length;
      this.pointHandles.push(ph);
    }
    for(var pi = 0; pi < this.pointHandles.length; pi++){
      var on = pi < ctrl.length;
      this.pointHandles[pi].visible = on;
      if(on) this.pointHandles[pi].position.set(ctrl[pi][0], ctrl[pi][1], ctrl[pi][2]);
    }
    for(var i = 0; i < this.handles.length; i++){
      var hm = this.handles[i], hd = hm.userData.handle;
      if(hd.kind === 'corner' || hd.kind === 'face'){
        var s = hd.signs;
        hm.position.set(s[0] * h[0], s[1] * h[1], s[2] * h[2]);
        hm.visible = sizeable && (hd.kind === 'face' ? !(pt.type === 'plane' && s[1]) && !(pt.type === 'sphere' && !s[0])
                                                     : (pt.type === 'box' || pt.type === 'plane'));
        if(pt.type === 'plane' && hd.kind === 'corner') hm.position.y = 0;
      }
    }
    var R = Math.max(h[0], h[1], h[2]) * 1.35;
    this._ringR = R;
    for(var a = 0; a < 3; a++) this.rings[a].scale.setScalar(R);
  };

  //--- per frame -----------------------------------------------------------------------------------
  P._tick = function(){
    var p = this.p, changed = false;
    var hs = p.orbit.radius * 0.016;
    for(var i = 0; i < this.handles.length; i++){
      var h = this.handles[i], kd = h.userData.handle.kind;
      var k = (kd === 'corner' ? hs : kd === 'move' ? hs * 1.3 : kd === 'point' ? hs * 1.1 : hs * 0.9) * (h === this._hot ? 1.4 : 1);
      if(h.scale.x !== k){ h.scale.setScalar(k); changed = true; }
    }
    //Rings: never smaller than a fixed share of the view, so a small part can still be turned.
    var rr = Math.max(this._ringR || 0, p.orbit.radius * 0.12);
    for(var a = 0; a < 3; a++){
      var want = rr * (this.rings[a] === this._hot ? 1.04 : 1);
      if(this.rings[a].scale.x !== want){ this.rings[a].scale.setScalar(want); changed = true; }
    }
    return changed;
  };

  //--- handles -------------------------------------------------------------------------------------
  P._rayFrom = function(e){
    var el = this.p.renderer.domElement, r = el.getBoundingClientRect();
    _ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    _ray.setFromCamera(_ndc, this.p.camera);
    return _ray;
  };

  P._live = function(){
    var d = this.desc;
    if(!d) return [];
    if(d.kind === 'trunk') return [this.radiusHandle];
    if(!this._selPart()) return [];
    return this.handles.filter(function(h){ return h.visible && h.parent && h.userData.handle.kind !== 'radius'; })
      .concat(this.rings.filter(function(r){ return r.visible; }));
  };

  P._pick = function(e){
    if(!this.state) return null;
    var live = this._live();
    if(!live.length) return null;
    this.root.updateMatrixWorld(true);
    var hits = this._rayFrom(e).intersectObjects(live, false);
    if(!hits.length) return null;
    //Overlaps, in order: ◆ (a face handle seen head-on sits right on it), then the size handles
    //(a ring seen edge-on lies across them), then the ring that faces the camera most (two rings
    //cross at four points, and an edge-on one cannot be turned).
    var i, kind = function(k){ return hits[k].object.userData.handle.kind; };
    for(i = 0; i < hits.length; i++) if(kind(i) === 'point') return hits[i].object;
    for(i = 0; i < hits.length; i++) if(kind(i) === 'move') return hits[i].object;
    for(i = 0; i < hits.length; i++) if(kind(i) !== 'rotate') return hits[i].object;
    var view = this._viewIn(this.gizmo), best = null, bd = -1;
    for(i = 0; i < hits.length; i++){
      var dd = Math.abs(view.getComponent(hits[i].object.userData.handle.axis));
      if(dd > bd){ bd = dd; best = hits[i].object; }
    }
    return best;
  };

  P._hover = function(e){
    var h = this._pick(e);
    if(h === this._hot) return;
    this._hot = h;
    this.p.renderer.domElement.style.cursor = h ? (h.userData.handle.kind === 'rotate' ? 'crosshair' : h.userData.handle.kind === 'point' ? 'ns-resize' : 'move') : 'grab';
    this.p._dirty = true;
  };

  //Pointer ray in an object's local frame — or in a frame frozen as a world→local matrix (a drag
  //measures in the pose the part had when it began: React re-sends every step, and the gizmo
  //following it would make each step measure against the last one).
  P._rayIn = function(e, obj){
    var r = this._rayFrom(e), inv;
    if(obj.isMatrix4) inv = obj;
    else { obj.updateMatrixWorld(true); inv = _inv.copy(obj.matrixWorld).invert(); }
    return {o: r.ray.origin.clone().applyMatrix4(inv), d: r.ray.direction.clone().transformDirection(inv)};
  };
  //Where a local ray meets the plane through `pt` with normal `n` (both local), or null.
  function hitPlane(lr, pt, n){
    var dn = n.dot(lr.d);
    if(Math.abs(dn) < 1e-6) return null;
    var t = n.dot(new THREE.Vector3().subVectors(pt, lr.o)) / dn;
    return t < 0 ? null : lr.o.clone().addScaledVector(lr.d, t);
  }
  //The camera's view direction in an object's local frame.
  P._viewIn = function(obj){
    var n = new THREE.Vector3();
    this.p.camera.getWorldDirection(n);
    obj.updateMatrixWorld(true);
    return n.transformDirection(_inv.copy(obj.matrixWorld).invert());
  };

  P._down = function(e){
    if(e.button) return false;                    //middle-drag pans (ObjectPreview)
    var h = this._pick(e);
    //Shift-click (Alt alias) the selected deck's body: a new control point there. A handle under the
    //pointer wins (Shift on a point = free drag).
    if((e.shiftKey || e.altKey) && !h){ var ins = this._insertPoint(e); if(ins) return false; }
    if(!h){
      //Not a handle: clicking a primitive selects it (and the drag still orbits).
      if(this._partMeshes.length && this.onSelect){
        this.root.updateMatrixWorld(true);
        var hit = this._rayFrom(e).intersectObjects(this._partMeshes, false);
        if(hit.length && hit[0].object.userData.part !== this.state.sel) this.onSelect(hit[0].object.userData.part);
      }
      return false;
    }
    var d = this.desc, hd = h.userData.handle;
    if(hd.kind === 'radius'){
      this._drag = {kind: 'radius', y: d.c[1], c: d.c.slice()};
    } else {
      var pt = this._selPart();
      this.gizmo.updateMatrixWorld(true);
      var gInv = this.gizmo.matrixWorld.clone().invert(), lr0 = this._rayIn(e, gInv);
      var dr = this._drag = {kind: hd.kind, signs: hd.signs, axis: hd.axis, h: pt.h.slice(), c: pt.c.slice(), gInv: gInv,
                             view: this._viewIn(this.gizmo),
                             q: new THREE.Quaternion(pt.q[0], pt.q[1], pt.q[2], pt.q[3]), type: pt.type};
      if(hd.kind === 'point'){
        dr.idx = hd.idx;
        dr.p0 = new THREE.Vector3().copy(h.position).applyQuaternion(dr.q).add(new THREE.Vector3(pt.c[0], pt.c[1], pt.c[2]));
        dr.n = this._viewIn(this.frame);
        dr.start = hitPlane(this._rayIn(e, this.frame), dr.p0, dr.n);
        dr.ctrl = pt.ctrl.map(function(v){ return v.slice(); });
      } else if(hd.kind === 'move'){
        dr.n = this._viewIn(this.frame);
        var lrF = this._rayIn(e, this.frame);
        dr.start = hitPlane(lrF, new THREE.Vector3(pt.c[0], pt.c[1], pt.c[2]), dr.n);
      } else if(hd.kind === 'rotate'){
        dr.n = new THREE.Vector3(); dr.n.setComponent(hd.axis, 1);
        dr.start = hitPlane(lr0, new THREE.Vector3(), dr.n);
      }
      if((hd.kind === 'move' || hd.kind === 'rotate' || hd.kind === 'point') && !dr.start){ this._drag = null; return false; }
    }
    this.p.renderer.domElement.style.cursor = hd.kind === 'rotate' ? 'crosshair' : 'move';
    return true;
  };

  P._move = function(e){
    var dr = this._drag;
    if(!dr) return;
    var sc = this.state.scale;
    if(dr.kind === 'radius'){
      //Where the pointer meets the horizontal plane through the ring; radius = distance to the axis.
      var lr = this._rayIn(e, this.frame);
      if(Math.abs(lr.d.y) < 1e-6) return;
      var t0 = (dr.y - lr.o.y) / lr.d.y;
      if(t0 < 0) return;
      var qx = lr.o.x + lr.d.x * t0 - dr.c[0], qz = lr.o.z + lr.d.z * t0 - dr.c[2];
      var r = Math.max(MIN_M / sc, Math.sqrt(qx * qx + qz * qz));
      if(this.onChange) this.onChange({colliderRadiusM: +(r * sc).toFixed(3)});
      return;
    }
    var c = dr.c.slice(), h = dr.h.slice(), q = dr.q.clone(), a;
    if(dr.kind === 'point'){
      //describe frame: up/down only (Shift: free in the view plane), then back into the part's own frame
      var ph = hitPlane(this._rayIn(e, this.frame), dr.p0, dr.n);
      if(!ph) return;
      var np = dr.p0.clone();
      if(e.shiftKey) np.add(ph.clone().sub(dr.start));
      else np.y += ph.y - dr.start.y;
      np.sub(new THREE.Vector3(dr.c[0], dr.c[1], dr.c[2])).applyQuaternion(dr.q.clone().invert());
      var ctrl = dr.ctrl.map(function(v){ return v.slice(); });
      ctrl[dr.idx] = [np.x, np.y, np.z];
      this._emitPoints(ctrl);
      return;
    }
    if(dr.kind === 'move'){
      var hit = hitPlane(this._rayIn(e, this.frame), new THREE.Vector3(dr.c[0], dr.c[1], dr.c[2]), dr.n);
      if(!hit) return;
      for(a = 0; a < 3; a++) c[a] = dr.c[a] + hit.getComponent(a) - dr.start.getComponent(a);
    } else if(dr.kind === 'rotate'){
      //Measured in the drag-start frame, about the ring's own axis.
      var hr = hitPlane(this._rayIn(e, dr.gInv), new THREE.Vector3(), dr.n);
      if(!hr) return;
      var u = dr.axis, i1 = (u + 1) % 3, i2 = (u + 2) % 3;
      var ang = Math.atan2(hr.getComponent(i2), hr.getComponent(i1)) - Math.atan2(dr.start.getComponent(i2), dr.start.getComponent(i1));
      if(e.shiftKey) ang = Math.round(ang / (SNAP_DEG * Math.PI / 180)) * SNAP_DEG * Math.PI / 180;
      q.multiply(new THREE.Quaternion().setFromAxisAngle(dr.n, ang));
    } else {
      //SIZE, in the part's own frame. Round shapes keep their radius axes tied and centred.
      var lr2 = this._rayIn(e, dr.gInv), target = [null, null, null], round = ROUND[dr.type];
      if(dr.kind === 'face'){
        for(a = 0; a < 3; a++) if(dr.signs[a]) break;
        var start = new THREE.Vector3(dr.signs[0] * h[0], dr.signs[1] * h[1], dr.signs[2] * h[2]);
        var uu = new THREE.Vector3(); uu.setComponent(a, 1);
        var w0 = new THREE.Vector3().subVectors(start, lr2.o);
        var b = uu.dot(lr2.d), cc = lr2.d.dot(lr2.d), dd = uu.dot(w0), ee = lr2.d.dot(w0), den = cc - b * b;
        if(Math.abs(den) < 1e-6) return;
        target[a] = start.getComponent(a) + (b * ee - cc * dd) / den;
      } else {
        var cs = new THREE.Vector3(dr.signs[0] * h[0], dr.type === 'plane' ? 0 : dr.signs[1] * h[1], dr.signs[2] * h[2]);
        var qh = hitPlane(lr2, cs, dr.view);
        if(!qh) return;
        for(a = 0; a < 3; a++) target[a] = qh.getComponent(a);
      }
      var MIN = MIN_M / sc / 2, shift = [0, 0, 0];
      for(a = 0; a < 3; a++){
        if(target[a] == null || !dr.signs[a]) continue;
        if(dr.type === 'plane' && a === 1) continue;
        var s = dr.signs[a];
        if(round && (a !== 1 || dr.type === 'sphere')){
          var rr = Math.max(MIN, Math.abs(target[a]));
          if(dr.type === 'sphere') h = [rr, rr, rr]; else { h[0] = rr; h[2] = rr; }
        } else {
          var opp = -s * dr.h[a];
          var half = Math.max(MIN, s * (target[a] - opp) / 2);
          h[a] = half;
          shift[a] = opp + s * half;                    //the new centre, in the part's frame
        }
      }
      var ws = new THREE.Vector3(shift[0], shift[1], shift[2]).applyQuaternion(dr.q);
      for(a = 0; a < 3; a++) c[a] = dr.c[a] + ws.getComponent(a);
    }
    this._emitPart(c, h, q);
  };

  //Report the selected part's new pose/size as a whole colliderParts list (config units).
  P._emitPart = function(c, h, q){
    if(!this.onChange) return;
    var list = (this.state.cfg.colliderParts || []).slice(), i = this.state.sel;
    if(!list[i]) return;
    //parts authored at another import scale: the whole list rewritten at this one first (ObjectColliders.partsCarry),
    //and the scale recorded with it, so the part dragged and the parts beside it agree
    var OCp = ALand.runtime.ObjectColliders, carry = this.desc && this.desc.partsCarry;
    if(OCp && OCp.carryParts && carry > 0 && carry !== 1) list = OCp.carryParts(list, carry);
    var sc = this.state.scale, bc = this._bounds, r3 = function(v){ return +(+v).toFixed(3); };
    var eu = new THREE.Euler().setFromQuaternion(q, 'XYZ');
    var part = Object.assign({}, list[i], {
      offset: [0, 1, 2].map(function(k){ return r3((c[k] - bc[k]) * sc); }),
      rot: [eu.x, eu.y, eu.z].map(function(v){ return +(v * 180 / Math.PI).toFixed(2); })
    });
    if(part.type !== 'hull' && part.type !== 'mesh'){
      var size = [0, 1, 2].map(function(k){ return r3(Math.max(MIN_M, h[k] * 2 * sc)); });
      if(part.type === 'plane') size[1] = (list[i].size && list[i].size[1]) || 0;
      part.size = size;
    }
    list[i] = part;
    this.onChange({colliderParts: list, colliderPartsScale: sc});
  };

  //A deck's control points (part frame, model units) → its stored points, metres.
  P._emitPoints = function(ctrl){
    if(!this.onChange) return;
    var list = (this.state.cfg.colliderParts || []).slice(), i = this.state.sel;
    if(!list[i]) return;
    var OCp = ALand.runtime.ObjectColliders, carry = this.desc && this.desc.partsCarry;
    if(OCp && OCp.carryParts && carry > 0 && carry !== 1) list = OCp.carryParts(list, carry);
    var sc = this.state.scale, flat = [];
    ctrl.forEach(function(v){ for(var k = 0; k < 3; k++) flat.push(+(v[k] * sc).toFixed(3)); });
    list[i] = Object.assign({}, list[i], {points: flat});
    this.onChange({colliderParts: list, colliderPartsScale: sc});
  };

  P._insertPoint = function(e){
    var pt = this._selPart();
    if(!pt || pt.type !== 'deck' || !this.onChange) return false;
    this.root.updateMatrixWorld(true);
    var mine = this._partMeshes.filter(function(m){ return m.userData.part === this.state.sel; }, this);
    var hit = this._rayFrom(e).intersectObjects(mine, false);
    if(!hit.length) return false;
    var f = hit[0].point.clone().applyMatrix4(_inv.copy(this.frame.matrixWorld).invert());
    var inv = new THREE.Quaternion(pt.q[0], pt.q[1], pt.q[2], pt.q[3]).invert();
    var l = f.sub(new THREE.Vector3(pt.c[0], pt.c[1], pt.c[2])).applyQuaternion(inv);
    //onto the curve's top, between the two control points it falls between
    var C = pt.ctrl, best = 0, bd = Infinity;
    for(var j = 0; j + 1 < C.length; j++){
      var a = new THREE.Vector3().fromArray(C[j]), b = new THREE.Vector3().fromArray(C[j + 1]);
      var ab = b.clone().sub(a), t = Math.max(0, Math.min(1, l.clone().sub(a).dot(ab) / Math.max(1e-12, ab.lengthSq())));
      var dd = a.clone().addScaledVector(ab, t).distanceToSquared(l);
      if(dd < bd){ bd = dd; best = j; }
    }
    var ctrl = C.map(function(v){ return v.slice(); });
    //its height from the curve as it stands (a click on a slab's side lands below the top)
    var cy = l.y, cd = Infinity;
    (pt.curve || []).forEach(function(v){ var q = (v[0] - l.x) * (v[0] - l.x) + (v[2] - l.z) * (v[2] - l.z); if(q < cd){ cd = q; cy = v[1]; } });
    ctrl.splice(best + 1, 0, [l.x, cy, l.z]);
    this._emitPoints(ctrl);
    return true;
  };

  P._removePoint = function(idx){
    var pt = this._selPart();
    if(!pt || pt.type !== 'deck' || pt.ctrl.length <= 2) return;
    var ctrl = pt.ctrl.map(function(v){ return v.slice(); });
    ctrl.splice(idx, 1);
    this._hot = null;
    this._emitPoints(ctrl);
  };

  //Look square-on at the span: the selected deck's (first → last point), else the model's longer plan axis.
  P.sideView = function(){
    var pt = this._selPart(), sx = 1, sz = 0;
    if(pt && pt.type === 'deck' && pt.ctrl.length >= 2){
      var q = new THREE.Quaternion(pt.q[0], pt.q[1], pt.q[2], pt.q[3]);
      var d = new THREE.Vector3().fromArray(pt.ctrl[pt.ctrl.length - 1]).sub(new THREE.Vector3().fromArray(pt.ctrl[0])).applyQuaternion(q);
      sx = d.x; sz = d.z;
    } else if(this.p._borrowed && this.p._borrowed.size){
      var s = this.p._borrowed.size, flip = (this.state.cfg.upAxis || 'y') === 'z';
      if((flip ? s.x < s.y : s.x < s.z)){ sx = 0; sz = 1; }
    }
    if(!(Math.hypot(sx, sz) > 1e-9)){ sx = 1; sz = 0; }
    //camera offset square to the span, horizontal
    this.p.setView(Math.atan2(-sz, sx), Math.PI / 2);
  };

  P._up = function(){
    if(!this._drag) return;
    this._drag = null;
    this.p.renderer.domElement.style.cursor = 'grab';
  };

  //--- ObjectPreview entry points --------------------------------------------------------------
  var OP = ALand.runtime.ObjectPreview && ALand.runtime.ObjectPreview.prototype;
  if(OP){
    //Returns what was drawn (describe's answer), so the tab can read it out.
    OP.setCollision = function(st, onChange){
      if(!this._coll) this._coll = new ALand.runtime.CollisionPreview(this);
      return this._coll.set(st, onChange);
    };
    OP.clearCollision = function(){ if(this._coll && this._coll.state) this._coll.detach(); };
    OP.setCollisionMode = function(m){ if(this._coll) this._coll.setMode(m); };
    OP.setCollisionXray = function(on){ if(this._coll) this._coll.setXray(on); };
    OP.collisionSideView = function(){ if(this._coll && this._coll.state) this._coll.sideView(); };
    OP.collisionStats = function(){ return this._coll ? this._coll._hullStats || null : null; };
    var release = OP._release;
    OP._release = function(){
      if(this._coll && this._coll.state) this._coll.detach();
      return release.apply(this, arguments);
    };
  }
})();
