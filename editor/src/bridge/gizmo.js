//bridge/gizmo.js — The transform gizmo: handle set, handle frames, drag-plane maths (tests/test-gizmo pins this).
//
//One of the editor/src/bridge/*.js parts (load order: editor/index.html). Names shared between
//parts go through the private namespace P (= ALandEditor._bridge); see bridge/core.js.

window.ALandEditor = window.ALandEditor || {};

(function(){
  var B = window.ALandEditor;
  var P = B._bridge = B._bridge || {};

  //Used by other bridge parts, which reach them as P.<name> (see bridge/core.js).
  P._gzAngleIn = _gzAngleIn;
  P._gzAxisDir = _gzAxisDir;
  P._gzAxisPlane = _gzAxisPlane;
  P._gzBasis = _gzBasis;
  P._gzFrameQuat = _gzFrameQuat;
  P._gzMoveIsLocal = _gzMoveIsLocal;
  P._gzNoteHide = _gzNoteHide;
  P._gzNoteShow = _gzNoteShow;
  P._gzPlaneThrough = _gzPlaneThrough;
  P._gzProject = _gzProject;
  P._gzRayPlane = _gzRayPlane;
  P._gzSnapAngle = _gzSnapAngle;
  P._objGizmoPick = _objGizmoPick;
  P._objRay = _objRay;
  P._objVerticalAt = _objVerticalAt;
  P._selHasItems = _selHasItems;
  P._selMinR = _selMinR;
  P._gzScreenAngle = _gzScreenAngle;
  P._gzEyeDir = _gzEyeDir;
  P._selPlaneAt = _selPlaneAt;
  P._selSyncPivot = _selSyncPivot;
  P._selXfCommit = _selXfCommit;
  P._selXfMove = _selXfMove;
  P._updateSelGizmo = _updateSelGizmo;

  //--- the transform gizmo (full handle set) -----------------------------------
  //Three translate arrows + three translate plane quads + three rotate arcs + a uniform
  //scale cage + the movable pivot knob. Which subset is live depends on the active tool and
  //what the current provider can actually express (see _updateSelGizmo).
  //
  //PROVENANCE: the drag maths (camera-facing axis plane, plane basis, signed angle in a
  //plane) and the screen-space sizing are ports of three-pivot-controls
  //(https://github.com/bbdaii/three-pivot-controls, MIT) src/utils/{drag,basis,screenScale}.ts.
  //
  //WHY A PORT AND NOT THE DEPENDENCY: that library drives Object3D.position/quaternion/scale
  //directly. Our instances are records in a layer op-log rendered through ObjectInstancer —
  //there is no per-instance Object3D to attach() to, selection is a SET of ids across four
  //provider worlds, and every gesture has to come out as an ObjectCompositor.applyXform delta
  //so it stays undoable and replayable. Snapping, ground-relative Y (yMode) and the draggable
  //pivot have no equivalent there either. The handles below emit SEL payloads instead.

  //X/Y/Z keep the axis colours the rest of the editor uses (the AxisGizmo widget, the
  //Transform inspector), so a red handle means the same thing everywhere.
  var GZ_COL = { x: 0xff5b5b, y: 0x57d860, z: 0x5b8cff, uni: 0xc9a6ff, pivot: 0xffcc44 };
  var GZ_HILITE = 0xffd400;
  //Handle dimensions are GIZMO-LOCAL. The group is rescaled every frame to hold a constant
  //apparent size (_tickGizmoScale), so these read as screen fractions, not metres.
  var GZ_LEN = 6, GZ_SHAFT = 0.12, GZ_GRAB = 0.95, GZ_PLANE = 1.7, GZ_PLANE_OFF = 2.2;
  var GZ_AXES = ['x', 'y', 'z'];
  //World basis vectors, built lazily (THREE isn't loaded when this file evaluates). Read
  //through _gzU so a drag that starts before the gizmo mesh exists still gets them.
  var GZ_UNIT = null;
  function _gzU(a){
    if(!GZ_UNIT) GZ_UNIT = { x: new THREE.Vector3(1, 0, 0), y: new THREE.Vector3(0, 1, 0), z: new THREE.Vector3(0, 0, 1) };
    return GZ_UNIT[a];
  }

  //Every handle is { id, kind, axis, root, mats[], base[] } — `root` is what the raycast
  //targets, `mats`/`base` drive the hover highlight and its restore.
  function _gzHandle(id, kind, axis, root, mats){
    var base = [];
    for(var i = 0; i < mats.length; i++) base.push({ color: mats[i].color.getHex(), opacity: mats[i].opacity });
    root.userData.gz = { id: id, kind: kind, axis: axis };
    //q0 is the handle's orientation in the GIZMO's own space (which axis it points down).
    //_gzOrientHandles re-applies the selection frame on top of it each frame, so a handle is
    //always drawn along the direction its drag actually acts in.
    return { id: id, kind: kind, axis: axis, root: root, mats: mats, base: base,
             q0: root.quaternion.clone() };
  }
  function _gzMat(color, opacity){
    return new THREE.MeshBasicMaterial({ color: color, depthTest: false, depthWrite: false,
      transparent: true, opacity: (opacity != null ? opacity : 0.95), side: THREE.DoubleSide });
  }
  //Invisible fat grab proxy. The thin shafts/arcs alone force a pixel-perfect click, which is
  //most of what "the gizmo is fiddly" ever means. colorWrite off = pickable but unrendered.
  function _gzHitMat(){
    return new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false, depthTest: false, side: THREE.DoubleSide });
  }
  //Point a handle group's local +Y down the named world axis.
  function _gzOrient(grp, axis){
    if(axis === 'x') grp.rotation.z = -Math.PI / 2;
    else if(axis === 'z') grp.rotation.x = Math.PI / 2;
  }

  function _ensureObjGizmo(){
    if(B._objGizmo || !B.director || !B.director.parentObject3D || !window.THREE) return;
    var grp = new THREE.Group(); grp.renderOrder = 1003; grp.frustumCulled = false; grp.visible = false;
    var handles = {}, a, i;

    //--- translate arrows: shaft + cone cap + fat grab cylinder over the outer half.
    for(i = 0; i < 3; i++){
      a = GZ_AXES[i];
      var tg = new THREE.Group(); _gzOrient(tg, a);
      var tm = _gzMat(GZ_COL[a]);
      var shaft = new THREE.Mesh(new THREE.CylinderGeometry(GZ_SHAFT, GZ_SHAFT, GZ_LEN, 8), tm);
      shaft.position.y = GZ_LEN / 2; shaft.renderOrder = 1004;
      var cap = new THREE.Mesh(new THREE.ConeGeometry(0.5, 1.2, 12), tm);
      cap.position.y = GZ_LEN + 0.4; cap.renderOrder = 1004;
      //Kept clear of the pivot knob at the base so it never steals the knob's grab.
      var tgrab = new THREE.Mesh(new THREE.CylinderGeometry(GZ_GRAB, GZ_GRAB, GZ_LEN * 0.77, 8), _gzHitMat());
      tgrab.position.y = GZ_LEN * 0.83;
      tg.add(shaft); tg.add(cap); tg.add(tgrab);
      grp.add(tg);
      handles['t' + a] = _gzHandle('t' + a, 'translate', a, tg, [tm]);
    }

    //--- translate plane quads. Named for the PAIR they move in; each sits in the positive
    //quadrant of its two axes and is tinted by the axis it is normal to.
    var PLANES = [{ id: 'pxz', axis: 'xz', normal: 'y' }, { id: 'pxy', axis: 'xy', normal: 'z' }, { id: 'pyz', axis: 'yz', normal: 'x' }];
    for(i = 0; i < PLANES.length; i++){
      var pd = PLANES[i];
      var pm = _gzMat(GZ_COL[pd.normal], 0.35);
      var quad = new THREE.Mesh(new THREE.PlaneGeometry(GZ_PLANE, GZ_PLANE), pm);
      quad.renderOrder = 1004;
      //PlaneGeometry lies in XY facing +Z; turn it to face its normal axis.
      if(pd.normal === 'y') quad.rotation.x = -Math.PI / 2;
      else if(pd.normal === 'x') quad.rotation.y = Math.PI / 2;
      var pg = new THREE.Group(); pg.add(quad);
      pg.position.set(pd.axis.indexOf('x') >= 0 ? GZ_PLANE_OFF : 0,
                      pd.axis.indexOf('y') >= 0 ? GZ_PLANE_OFF : 0,
                      pd.axis.indexOf('z') >= 0 ? GZ_PLANE_OFF : 0);
      grp.add(pg);
      handles[pd.id] = _gzHandle(pd.id, 'plane', pd.axis, pg, [pm]);
    }

    //--- rotate arcs. HALF rings, not full circles, and re-aimed at the camera every frame
    //(_gzOrientRings). Full circles were the first cut and they read as a tangle: with depth
    //testing off you see each ring's far half, three of them cross, and at a wide lens the
    //off-centre projective skew makes them look like they've slid off the pivot. A half arc
    //facing the viewer has none of those problems and is what TransformControls draws.
    //
    //The arc spans local u = 0..π in its own XY plane, so its MIDPOINT is local +Y and its
    //normal is local +Z. _gzOrientRings puts +Z on the world axis and +Y toward the eye.
    var ARC_R = GZ_LEN * 1.0;   //one radius for all three — the halves no longer fight
    for(i = 0; i < 3; i++){
      a = GZ_AXES[i];
      var rg = new THREE.Group();
      var rm = _gzMat(GZ_COL[a]);
      var ring = new THREE.Mesh(new THREE.TorusGeometry(ARC_R, GZ_SHAFT, 6, 48, Math.PI), rm);
      ring.renderOrder = 1004;
      var rgrab = new THREE.Mesh(new THREE.TorusGeometry(ARC_R, GZ_GRAB * 0.6, 4, 24, Math.PI), _gzHitMat());
      rg.add(ring); rg.add(rgrab);
      rg.userData.gzAxis = a;   //read by _gzOrientRings
      grp.add(rg);
      handles['r' + a] = _gzHandle('r' + a, 'rotate', a, rg, [rm]);
    }

    //--- scale: three PER-AXIS stalks + a uniform centre box.
    //This started as one uniform cage because an instance carried a single scalar `scale`.
    //It now carries an optional `scaleXYZ` multiplier too (ObjectCompositor.applyXform,
    //ObjectLibrary.scaleAxesOf), so each stalk drives its own axis for real and the centre
    //box drives all three together. Axis-coloured, because they ARE axes now.
    for(i = 0; i < 3; i++){
      a = GZ_AXES[i];
      var stalk = new THREE.Group(); _gzOrient(stalk, a);
      var sm = _gzMat(GZ_COL[a]);
      var sbar = new THREE.Mesh(new THREE.CylinderGeometry(GZ_SHAFT * 0.8, GZ_SHAFT * 0.8, GZ_LEN * 0.62, 6), sm);
      sbar.position.y = GZ_LEN * 0.31; sbar.renderOrder = 1004;
      var box = new THREE.Mesh(new THREE.BoxGeometry(0.8, 0.8, 0.8), sm);
      box.position.y = GZ_LEN * 0.62; box.renderOrder = 1004;
      var sgrab = new THREE.Mesh(new THREE.CylinderGeometry(GZ_GRAB * 0.8, GZ_GRAB * 0.8, GZ_LEN * 0.45, 6), _gzHitMat());
      sgrab.position.y = GZ_LEN * 0.46;
      stalk.add(sbar); stalk.add(box); stalk.add(sgrab);
      grp.add(stalk);
      handles['s' + a] = _gzHandle('s' + a, 'scale', a, stalk, [sm]);
    }
    //Uniform: the familiar "grab the middle and grow the whole thing" box. It normally sits at
    //the centre, but in Group mode the pivot knob is there too and its grab volume would sit
    //INSIDE this one — the box would win every ray and the knob would be unclickable. So the
    //box steps off onto the diagonal whenever the knob is showing (see _updateSelGizmo).
    var um = _gzMat(GZ_COL.uni);
    var ubox = new THREE.Mesh(new THREE.BoxGeometry(1.15, 1.15, 1.15), um); ubox.renderOrder = 1004;
    var ugrab = new THREE.Mesh(new THREE.BoxGeometry(1.9, 1.9, 1.9), _gzHitMat());
    var ug = new THREE.Group(); ug.add(ubox); ug.add(ugrab);
    grp.add(ug);
    handles.su = _gzHandle('su', 'scale', 'uniform', ug, [um]);

    //--- the movable pivot knob (unchanged behaviour: drag it to re-seat the rotate/scale centre).
    var pmat = _gzMat(GZ_COL.pivot);
    var knob = new THREE.Mesh(new THREE.SphereGeometry(0.6, 12, 10), pmat); knob.renderOrder = 1004;
    var kg = new THREE.Group(); kg.add(knob); grp.add(kg);
    handles.pivot = _gzHandle('pivot', 'pivot', null, kg, [pmat]);

    grp._handles = handles;
    B._objGizmo = grp;
    B.director.parentObject3D.add(grp);
  }

  //Hover highlight. Restores from the handle's own recorded base colour/opacity rather than a
  //constant, so the plane quads keep their 0.35 tint instead of snapping to opaque.
  var _gzHover = null;
  function _gzSetHover(h){
    if(_gzHover === h) return;
    var m, i;
    if(_gzHover){
      for(i = 0; i < _gzHover.mats.length; i++){
        m = _gzHover.mats[i]; m.color.setHex(_gzHover.base[i].color); m.opacity = _gzHover.base[i].opacity;
      }
    }
    _gzHover = h;
    if(h){ for(i = 0; i < h.mats.length; i++){ m = h.mats[i]; m.color.setHex(GZ_HILITE); m.opacity = 1; } }
    //NB: the pointer handlers' own canvas() helper is scoped to _attachPointer and isn't
    //reachable from here — go through the scene element, which is a B-level handle.
    var c = B._scene && (B._scene.canvas || B._scene.querySelector('canvas'));
    if(c) c.style.cursor = h ? 'pointer' : '';
  }
  B._gzClearHover = function(){ _gzSetHover(null); };

  //Which handles the current tool + provider can actually drive. Returns the id set to show.
  function _gzVisibleSet(prov){
    var tool = B.ui.toolId, tv = B.ui.toolValues || {}, out = {};
    var vert = prov.verticalOK();                       //can this selection move in Y at all?
    var ax = tv.axis || 'Free';                         //Move tool's axis lock
    if(tool === 'move' || tool === 'duplicate'){
      //An axis lock means the user has already committed to one direction — show that arrow
      //alone rather than offering handles the lock would silently override.
      if(ax === 'X'){ out.tx = 1; }
      else if(ax === 'Z'){ out.tz = 1; }
      else if(ax === 'Y'){ if(vert) out.ty = 1; }
      else {
        out.tx = 1; out.tz = 1; out.pxz = 1;
        //Y arrow and the two VERTICAL plane quads only where dy means something: objects need
        //an Absolute-Y instance in the selection (relative ones are ground-glued), routes never.
        if(vert){ out.ty = 1; out.pxy = 1; out.pyz = 1; }
      }
    } else if(tool === 'rotate'){
      out.ry = 1;                                       //yaw — every provider understands dAngle
      //X/Z arcs drive whichever fields this world uses for its other two axes (an object's
      //tiltX/tiltZ, a light's aimPitch/roll). Providers that name no rotKeys still get the
      //object default, which applyXform handles for emitters too.
      out.rx = 1; out.rz = 1;
      out.pivot = 1;
    } else if(tool === 'scale' && prov.hasScale){
      //Per-axis stalks + the uniform centre box. Per-axis needs a real scaleXYZ on the record,
      //which only objects have — sound/lighting scale means "resize the emitter/light's natural
      //size", a single number, so those providers get the uniform box alone.
      if(prov.kind === 'objects'){ out.sx = 1; out.sy = 1; out.sz = 1; }
      out.su = 1;
      //The pivot knob only earns its place in GROUP mode. In-place scale (the default) grows
      //each object about its own centre and ignores the pivot entirely, so a draggable hotspot
      //there is noise — and it would sit inside the uniform box and fight it for the click.
      if(tv.scaleMode === 'Group') out.pivot = 1;
    }
    return out;
  }

  //Provider-aware: the SAME gizmo group serves whichever selection world (objects/sound/
  //lighting/paths) the current mode maps to via SEL (see the provider table further down).
  //Point the selection's pivot at the cursor while Pivot = Cursor applies, and back at the
  //selection's centre the moment it stops applying (Center picked, tool switched, In place).
  function _selSyncPivot(prov){
    if(!prov || !prov.active()) return;
    if(P._selUsesCursor()){
      var c = B._pivotCursor;
      prov.setPivot({ x: c.x, z: c.z, y: (c.y != null) ? c.y : B.director.getHeightAt(c.x, c.z) });
      prov._onCursor = true;
    } else if(prov._onCursor){ prov._onCursor = false; prov.recenter(); }
  }
  function _updateSelGizmo(){
    _ensureObjGizmo(); if(!B._objGizmo) return;
    var prov = P.SEL[B.ui.mode];
    _selSyncPivot(prov);
    var pivot = (prov && prov.active()) ? prov.pivot() : null;
    var live = !!(pivot && prov.tools[B.ui.toolId] && B.ui.toolId !== 'select' && B.ui.toolId !== 'marquee' && B.ui.toolId !== 'link');
    if(!live){ B._objGizmo.visible = false; _gzSetHover(null); return; }
    var show = _gzVisibleSet(prov), any = false, hs = B._objGizmo._handles, id;
    for(id in hs){
      if(!hs.hasOwnProperty(id)) continue;
      var on = !!show[id];
      hs[id].root.visible = on;
      if(on) any = true;
    }
    B._objGizmo.visible = any;
    if(!any){ _gzSetHover(null); return; }
    if(_gzHover && !show[_gzHover.id]) _gzSetHover(null);   //hidden out from under the cursor
    //Step the uniform scale box off the centre when the pivot knob is sharing it (Group mode).
    if(hs.su && hs.su.root.visible){
      var uOff = show.pivot ? GZ_LEN * 0.26 : 0;
      hs.su.root.position.set(uOff, uOff, uOff);
    }
    var gy = (pivot.y != null) ? pivot.y : B.director.getHeightAt(pivot.x, pivot.z);
    B._objGizmo.position.set(pivot.x, gy, pivot.z);
    _tickGizmoScale(); _gzOrientHandles(); _gzOrientRings();
  }
  B.updateSelectionGizmo = _updateSelGizmo;   //public: the inspectors refresh the gizmo after editing a selection

  //Constant apparent size. Port of three-pivot-controls' computeScreenSpaceScale. Without this
  //the handles are built at a fixed 6 metres: a speck when you pull back to look at a valley,
  //and swallowing the screen the moment you lean in to place something.
  //How long a translate arrow should look, as a fraction of the viewport's HALF-height. The
  //1.9 below is the library's constant, and it's what makes the perspective and ortho branches
  //land at roughly the same apparent size.
  //
  //SIZE: 0.15, not the 0.3 this shipped with. At the editor's default 14mm lens (≈81° vertical
  //FOV) a gizmo spanning a third of the frame goes visibly wrong the moment it sits off-centre:
  //a big circle projected off-axis through a wide lens becomes a skewed ellipse whose apparent
  //centre drifts away from the pivot, so the rotate rings read as "slid to the wrong position"
  //even though they are exactly on the world axes. Keeping the gizmo small keeps it near the
  //paraxial region where a circle still looks like a circle.
  var GZ_SCREEN = 0.15;
  var _gzCamV = null;
  function _tickGizmoScale(){
    var g = B._objGizmo; if(!g || !g.visible || !B.director) return;
    var cam = B.director.camera; if(!cam) return;
    var s;
    if(cam.isPerspectiveCamera){
      if(!_gzCamV) _gzCamV = new THREE.Vector3();
      cam.getWorldPosition(_gzCamV);
      //min(..., 7) caps the blow-up when the camera sits almost on top of the pivot.
      s = _gzCamV.distanceTo(g.position) * Math.min(1.9 * Math.tan((Math.PI * cam.fov) / 360) / (cam.zoom || 1), 7);
    } else if(cam.isOrthographicCamera){
      s = (cam.top - cam.bottom) / (cam.zoom || 1);
    } else {
      s = 1;
    }
    g.scale.setScalar(Math.max(1e-4, s * GZ_SCREEN / (1.9 * GZ_LEN)));
  }
  //Aim each rotate arc's visible half at the camera. The arc geometry spans local u = 0..π in
  //its own XY plane, so local +Z is its normal and local +Y is the midpoint of the half that
  //exists. Put +Z on the world axis (that's what makes the ring mean "rotation about A") and
  //+Y on the eye direction flattened into the ring's plane (that's what keeps the drawn half
  //facing the viewer). Returns the basis so it can be checked without a scene — see
  //tests/test-gizmo/check-drag-math.js.
  function _gzRingBasis(axis, eye, out){
    var n = _gzAxisDir(axis, 'rotate');
    //Eye direction with the axis component removed = the in-plane direction to face.
    var y = eye.clone().addScaledVector(n, -eye.dot(n));
    if(y.lengthSq() < _gzEPS){
      //Sighting straight down the axis: the ring is edge-on and any half will do, so fall back
      //to a stable perpendicular rather than normalizing a zero vector into NaN.
      y = _gzBasis(n)[0].clone();
    }
    y.normalize();
    var x = new THREE.Vector3().crossVectors(y, n);   //right-handed: x = y × z
    return (out || new THREE.Matrix4()).makeBasis(x, y, n);
  }
  var _gzRingM = null;
  function _gzOrientRings(){
    var g = B._objGizmo; if(!g || !g.visible || !B.director || !B.director.camera) return;
    var hs = g._handles, id, h;
    if(!_gzRingM) _gzRingM = new THREE.Matrix4();
    var eye = null;
    for(id in hs){
      if(!hs.hasOwnProperty(id)) continue;
      h = hs[id];
      if(h.kind !== 'rotate' || !h.root.visible) continue;
      if(!eye) eye = _gzEyeDir(g.position);
      h.root.quaternion.setFromRotationMatrix(_gzRingBasis(h.axis, eye, _gzRingM));
    }
  }
  //Re-seat the non-rotate handles into the frame their drag actually acts in — the whole point
  //of the fix: a scale stalk drawn on world X while the stretch happens on the object's local X
  //stretches a yawed object in a visibly different direction than the arrow points. (The rotate
  //arcs are exempt: _gzOrientRings already writes their full orientation, frame included.)
  var _gzHQ = null;
  function _gzOrientHandles(){
    var g = B._objGizmo; if(!g || !g.visible) return;
    var hs = g._handles, id, h;
    if(!_gzHQ) _gzHQ = new THREE.Quaternion();
    //Resolve each frame at most once per frame rather than per handle.
    var qScale, qMove, got = 0;
    for(id in hs){
      if(!hs.hasOwnProperty(id)) continue;
      h = hs[id];
      if(h.kind === 'rotate' || h.kind === 'pivot' || !h.root.visible) continue;
      var q = null;
      if(h.kind === 'scale'){
        if(!(got & 1)){ qScale = _gzFrameQuat(false); got |= 1; }
        q = qScale;
      } else if(_gzMoveIsLocal()){
        if(!(got & 2)){ qMove = _gzFrameQuat(false); got |= 2; }
        q = qMove;
      }
      h.root.quaternion.copy(h.q0);
      if(q) h.root.quaternion.premultiply(q);   //frame ∘ base
    }
  }
  //Rescale + re-aim every frame — the gizmo has to track the camera, and the camera moves
  //without any of the discrete events (_updateSelGizmo) that place it.
  if(window.AFRAME && !AFRAME.components['aland-gizmo-scale']){
    AFRAME.registerComponent('aland-gizmo-scale', { tick: function(){ _tickGizmoScale(); _gzOrientHandles(); _gzOrientRings(); } });
  }

  //Live value readout that follows the pointer through a drag ("X: 12.40", "45.0°", "1.35×").
  //Ported from three-pivot-controls' DragAnnotation. textContent only, never innerHTML.
  var _gzNote = null;
  function _gzNoteEl(){
    if(_gzNote) return _gzNote;
    _gzNote = document.createElement('div');
    _gzNote.className = 'aland-gizmo-note';
    document.body.appendChild(_gzNote);
    return _gzNote;
  }
  function _gzNoteShow(text, e){
    var el = _gzNoteEl();
    el.textContent = text;
    el.style.left = e.clientX + 'px'; el.style.top = e.clientY + 'px';
    el.style.display = 'block';
  }
  function _gzNoteHide(){ if(_gzNote) _gzNote.style.display = 'none'; }
  B._gzNoteHide = _gzNoteHide;

  //Camera ray from NDC (reused for gizmo handle picking + the axis/plane drags).
  var _objRC = null, _objNDCv = null;
  function _objRay(n){
    if(!window.THREE || !B.director || !B.director.camera) return null;
    if(!_objRC){ _objRC = new THREE.Raycaster(); _objNDCv = new THREE.Vector2(); }
    _objNDCv.set(n.x, n.y); _objRC.setFromCamera(_objNDCv, B.director.camera);
    return _objRC;
  }
  //The handle descriptor under the pointer, or null. Only VISIBLE handles are grabbable.
  function _objGizmoPick(n){
    if(!B._objGizmo || !B._objGizmo.visible) return null;
    var rc = _objRay(n); if(!rc) return null;
    var hs = B._objGizmo._handles, targets = [], id;
    for(id in hs){ if(hs.hasOwnProperty(id) && hs[id].root.visible) targets.push(hs[id].root); }
    if(!targets.length) return null;
    var hits = rc.intersectObjects(targets, true);
    if(!hits.length) return null;
    //Walk up to the group that carries the descriptor (the hit is a shaft/cap/grab child).
    var o = hits[0].object;
    while(o && !(o.userData && o.userData.gz)) o = o.parent;
    return (o && hs[o.userData.gz.id]) ? hs[o.userData.gz.id] : null;
  }
  B._gzHoverAt = function(n){ _gzSetHover(_objGizmoPick(n)); };

  //--- handle frames: which axes a handle is actually drawn on ---------------------
  //A handle must point down the direction its field really acts in, or the drag does something
  //other than what the arrow promises. The three handle families do NOT share one answer,
  //because they sit at different points in the instance matrix M = T · R · S:
  //
  //  SCALE   applied BEFORE rotation, so it acts on the object's FULL local frame
  //          (align·yaw·tilt). Always local — a world-axis non-uniform scale of a rotated
  //          object is a SHEAR, which T·R·S simply cannot represent, so there is no honest
  //          "World" option to offer here. (Unity's scale tool is local-only for this reason.)
  //  ROTATE  each arc belongs on the axis its FIELD turns about:
  //            · Y is `rotationY`, a WORLD yaw — always world, whatever the Space setting.
  //            · X/Z are `tiltX`/`tiltZ`, which the instancer composes inside the align·yaw
  //              frame when tiltSpace is 'object' (the default) and in world axes when it is
  //              'world'. So the arcs follow the object's OWN declared tilt space — the
  //              Transform inspector's existing Space control — rather than a second toggle
  //              that could contradict it.
  //  MOVE    dx/dy/dz are world deltas, so either frame is expressible. This is the one that
  //          gets the Local/World tool option.
  //
  //A multi-selection has no single local frame, so every family falls back to world.
  function _gzMoveIsLocal(){ return ((B.ui.toolValues || {}).space === 'Local'); }
  //The selection's frame, or null for world. `withoutTilt` asks for align·yaw (see
  //ObjectInstancer.instanceQuat).
  function _gzFrameQuat(withoutTilt){
    var prov = P.SEL[B.ui.mode];
    return (prov && prov.frameQuat) ? prov.frameQuat(withoutTilt) : null;
  }
  //Frame for a rotate arc about `axis`, or null for world.
  function _gzRotFrame(axis){
    if(axis === 'y') return null;                     //rotationY is a world yaw, always
    var prov = P.SEL[B.ui.mode];
    if(!prov || !prov.tiltSpace || prov.tiltSpace() === 'world') return null;
    return _gzFrameQuat(true);                        //tilt lives in align·yaw
  }

  //--- drag-plane maths (ports of three-pivot-controls src/utils/{drag,basis}.ts) ------------
  var _gzEPS = 1e-6;
  //Unit WORLD direction of a gizmo axis, resolved in whichever frame that handle belongs to.
  //`kind` selects the rule above ('scale' | 'rotate' | anything else = move).
  function _gzAxisDir(axis, kind){
    var v = _gzU(axis).clone(), q = null;
    if(kind === 'scale') q = _gzFrameQuat(false);
    else if(kind === 'rotate') q = _gzRotFrame(axis);
    else if(_gzMoveIsLocal()) q = _gzFrameQuat(false);
    if(q) v.applyQuaternion(q);
    return v;
  }
  //Direction from the pivot toward the eye (ortho cameras have no position worth using).
  function _gzEyeDir(at){
    var cam = B.director.camera, v = new THREE.Vector3();
    if(cam.isPerspectiveCamera){ cam.getWorldPosition(v); return v.sub(at).normalize(); }
    cam.getWorldDirection(v); return v.negate();
  }
  //The plane that CONTAINS `axisDir` and faces the camera as squarely as it can — the standard
  //trick for turning a one-axis drag into a ray/plane hit. Degenerates when you sight straight
  //down the axis; falls back to a plane perpendicular to the eye so the drag never locks up.
  function _gzAxisPlane(axisDir, at){
    var eye = _gzEyeDir(at);
    var nrm = new THREE.Vector3().crossVectors(axisDir, eye);
    if(nrm.lengthSq() < _gzEPS){
      nrm.crossVectors(axisDir, _gzU('y'));
      if(nrm.lengthSq() < _gzEPS) nrm.crossVectors(axisDir, _gzU('x'));
    }
    nrm.crossVectors(nrm, axisDir).normalize();
    return new THREE.Plane().setFromNormalAndCoplanarPoint(nrm, at);
  }
  function _gzPlaneThrough(normal, at){
    return new THREE.Plane().setFromNormalAndCoplanarPoint(normal.clone().normalize(), at);
  }
  //Ray/plane hit in world space, or null when the ray runs away from the plane.
  function _gzRayPlane(n, plane){
    var rc = _objRay(n); if(!rc) return null;
    var out = new THREE.Vector3();
    return rc.ray.intersectPlane(plane, out) ? out : null;
  }
  //An orthonormal (tangent, bitangent) pair perpendicular to `normal`, so an angle about that
  //normal can be read with a single atan2.
  function _gzBasis(normal){
    var helper = (Math.abs(normal.y) < 0.999) ? _gzU('y') : _gzU('x');
    var t = new THREE.Vector3().crossVectors(helper, normal).normalize();
    var b = new THREE.Vector3().crossVectors(normal, t).normalize();
    return [t, b];
  }
  function _gzAngleIn(point, center, t, b){
    var v = new THREE.Vector3().subVectors(point, center);
    return Math.atan2(v.dot(b), v.dot(t));
  }
  //Signed distance of `point` along `dir` from `origin`.
  function _gzProject(point, origin, dir){ return new THREE.Vector3().subVectors(point, origin).dot(dir); }

  //World Y where the pointer ray meets a vertical plane through the pivot facing the camera.
  //(The Y case of _gzAxisPlane — kept as a named helper because the Move tool's Axis=Y path and
  //the legacy vertical session both ask for exactly this.)
  function _objVerticalAt(n, pivot){
    var at = new THREE.Vector3(pivot.x, (pivot.y != null ? pivot.y : 0), pivot.z);
    var p = _gzRayPlane(n, _gzAxisPlane(_gzU('y'), at));
    return p ? p.y : null;
  }

  //Where the pointer ray crosses the HORIZONTAL plane through the pivot. This — not a
  //terrain raycast — is the drag reference for move/rotate/scale.
  //
  //WHY: re-raycasting the terrain every frame means the drag anchor is whatever hill the
  //cursor happens to be over, so crossing a ridge (or grazing one at a shallow angle)
  //teleports the anchor and the selection ZIPS. Worse for lights, which float above the
  //ground and so are usually looked at across a slope. A flat plane at the pivot's height
  //tracks the pointer 1:1 and can't jump. Instances that are ground-relative still re-seat
  //onto the terrain when the move lands — the plane is only how we measure the delta.
  //
  //Returns null when the ray is near-parallel to the plane (looking at the horizon) or the
  //crossing is behind the camera; callers hold the last good payload rather than snapping.
  var SEL_PLANE_MIN_DY = 1e-4;
  function _selPlaneAt(n, pivot){
    var rc = _objRay(n); if(!rc) return null;
    var py = (pivot && pivot.y != null) ? pivot.y : 0;
    var o = rc.ray.origin, d = rc.ray.direction;
    if(Math.abs(d.y) < SEL_PLANE_MIN_DY) return null;
    var t = (py - o.y) / d.y;
    if(t < 0) return null;
    return { worldX: o.x + d.x * t, worldZ: o.z + d.z * t };
  }

  //Rotate/scale go unstable as the cursor approaches the pivot (atan2 spins; distance ratios
  //blow up). Below this radius we simply stop updating rather than emit a wild delta.
  var SEL_XF_MIN_R = 1.5; P.SEL_XF_MIN_R = SEL_XF_MIN_R;
  //…but in metres it is a SCREEN-SIZE bug: the gizmo holds a constant apparent size, so leaning
  //in shrinks the rotate ring in the world (≈0.13 × camera distance at the 14 mm lens). Under
  //~6 m the WHOLE ring sat inside the 0.75 m arc dead zone, and under ~12 m the ground drag's
  //1.5 m one swallowed most of the screen — the "zoomed in, it stops rotating and freezes".
  //So the dead zone is a fraction of the ring's own world radius, capped at the old metres.
  function _selMinR(){
    var g = B._objGizmo, r = (g && g.scale) ? g.scale.x * GZ_LEN : 0;
    return (r > 0) ? Math.min(SEL_XF_MIN_R, 0.2 * r) : SEL_XF_MIN_R;
  }
  //Angle of the pointer about a screen point (NDC, aspect-corrected), counter-clockwise. The
  //fallback rotate measure when the rotation plane is seen nearly EDGE-ON: a ray/plane hit there
  //runs off toward the horizon (or behind the camera, which returned null and froze the drag).
  function _gzScreenAngle(n, o){
    var cam = B.director && B.director.camera, asp = (cam && cam.aspect) || 1;
    var dx = (n.x - o.x) * asp, dy = n.y - o.y;
    if(dx * dx + dy * dy < 4e-4) return null;   //~1% of the half-height: the pivot's own dead zone
    return Math.atan2(dy, dx);
  }

  //Which rotation axis the Rotate tool drives. Y = yaw (the default, and the only one the
  //old tool had). Lights carry their aim in aimPitch/roll rather than an object's Euler
  //tilt, so each provider names the two off-axis delta fields it understands
  //(prov.rotKeys) — one gesture, the right field per world.
  function _rotAxisOf(tv){
    var a = (tv && tv.rotAxis) || 'Y';
    if(a === 'X' || a === 'Pitch') return 'X';
    if(a === 'Z' || a === 'Roll') return 'Z';
    return 'Y';
  }

  //Is everything the pointer just picked ALREADY selected? Decides whether a transform-tool
  //click re-selects (grab a new thing) or drags what's there. Objects' pick items are plain
  //ids; sound/lighting items are {layerId, id} — normalise to the id either way.
  function _selHasItems(prov, items){
    if(!items || !items.length || !prov.active()) return false;
    var have = prov.selIds() || {}, map = {}, i;
    for(i = 0; i < have.length; i++) map[have[i]] = 1;
    for(i = 0; i < items.length; i++){
      var it = items[i], id = (it && typeof it === 'object') ? it.id : it;
      if(!map[id]) return false;
    }
    return true;
  }

  //Keep the gizmo glued to the selection DURING a drag (it used to sit at the stale pivot
  //until commit, so the vertical arrow visibly lagged behind the thing it was moving).
  function _gizmoFollow(session){
    var g = B._objGizmo; if(!g || !g.visible || !session.payload) return;
    var p = session.payload, pv = session.pivot;
    var gy = (pv.y != null) ? pv.y : B.director.getHeightAt(pv.x, pv.z);
    g.position.set(pv.x + (p.dx || 0), gy + (p.dy || 0), pv.z + (p.dz || 0));
  }

  //Grid snap config: the per-tool Grid option wins when explicitly set, else the global
  //center-strip Snap. Factored out of the ground-drag branch so the new axis/plane HANDLES
  //snap identically — a handle drag that ignored the grid would be a nasty surprise.
  //`session.noSnap` is the held-Ctrl bypass (set per pointermove, so it can be pressed or
  //released mid-drag): one free drag without having to go turn the grid off and back on.
  //Ctrl rather than Alt — Alt+drag is claimed by the window manager on Linux. A DELIBERATE
  //exception to the Shift-first modifier rule (Dante, 2026-10-11): Ctrl-to-skip-snap is the
  //cross-app convention, and Shift on the World rotate means ADD snapping.
  function _gzSnapCfg(session){
    if(session && session.noSnap) return null;
    var tv = B.ui.toolValues || {};
    var perTool = (tv.snap === 'Grid'), gSnap = !!(B.snap && B.snap.step > 0);
    if(!perTool && !gSnap) return null;
    return {
      g: perTool ? ((typeof tv.gridSize === 'number' && tv.gridSize > 0) ? tv.gridSize : 4) : B.snap.step,
      off: perTool ? ((typeof tv.gridOffset === 'number') ? tv.gridOffset : 0) : B.snap.offset
    };
  }
  //Snap a DELTA so the anchor lands on the absolute world grid (off + n·g), preserving the
  //selection's internal arrangement — a Grid Offset therefore shifts exactly where things land.
  function _gzSnapDelta(base, d, cfg){
    if(!cfg) return d;
    return (cfg.off + Math.round((base + d - cfg.off) / cfg.g) * cfg.g) - base;
  }
  //INCREMENTAL snap: round a distance to a whole number of grid steps. This is the rule for
  //LOCAL-space handles, where landing on the absolute world lattice is meaningless (the axis is
  //at an angle to it) but moving in whole grid steps still is.
  function _gzSnapStep(d, cfg){ return cfg ? Math.round(d / cfg.g) * cfg.g : d; }
  //Quantize a rotation delta to the Angle Step, anchored at the Angle Start offset.
  function _gzSnapAngle(da){
    var tv = B.ui.toolValues || {};
    if(tv.angleSnap !== 'On') return da;
    var step = (typeof tv.angle === 'number' && tv.angle > 0) ? tv.angle : 15;
    var sr = step * Math.PI / 180, st = ((typeof tv.angleStart === 'number') ? tv.angleStart : 0) * Math.PI / 180;
    return st + Math.round((da - st) / sr) * sr;
  }
  //Route a rotation delta to the field this world uses for that axis: Y is always the yaw
  //(dAngle), X/Z are the provider's other two (an object's tilt, a light's pitch/roll).
  //A linked object always scales as ONE body (positions spread about the pivot) — growing each
  //part in place would pull it apart or push its parts into each other.
  function _linkedSel(session){
    return !!(session && session.prov && session.prov.kind === 'objects' && B._allLinked && B._allLinked(session.ids));
  }
  function _gzApplyRot(p, session, axis, da){
    if(axis === 'y'){
      p.dAngle = da;
      //Multi-select = orbit the group around the hotspot without self-spinning each object
      //(turntable); a single object spins in place. Pieces of a Line/Path run are the exception:
      //a wall turns AS ONE RIGID LINE, each piece swinging round the hotspot and turning with it,
      //or the pieces would stay parallel and lose their end-to-end joints.
      if(session.ids.length > 1){
        if(session.prov.kind === 'objects' && B._rigidSelection && B._rigidSelection(session.ids)) p.rigid = true;
        else p.keepFacing = true;
      }
    } else {
      var rk = session.prov.rotKeys || { X: 'dTiltX', Z: 'dTiltZ' };
      p[rk[axis === 'x' ? 'X' : 'Z']] = da;
      //A linked object (or a run) tilts as ONE BODY about the pivot: every part swings with it,
      //ground-relative ones included. Their world heights are measured once per drag and ride
      //in the op, so the fold can replay the turn without asking the ground.
      if(session.ids.length > 1 && session.prov.kind === 'objects' && B._rigidSelection && B._rigidSelection(session.ids)){
        if(!session._partY && B.objectWorldYs) session._partY = B.objectWorldYs(session.ids);
        if(session._partY){ p.rigid = true; p.partY = session._partY; }
      }
    }
  }
  //A zeroed payload for the current session (every consumer reads all the delta fields).
  function _gzPayload(session){
    return { ids: session.ids, dx: 0, dz: 0, dy: 0, dAngle: 0, dScale: 1,
             pivotX: session.pivot.x, pivotZ: session.pivot.z, pivotY: session.pivot.y };
  }

  //Compute the in-progress transform payload for the current pointer + drive the live preview.
  //Provider-agnostic: session.prov supplies preview/commit/pivot plumbing (objects or sound).
  function _selXfMove(session, n){
    //--- gizmo HANDLE drags. Each constrains the motion to its handle's axis or plane and
    //writes the same applyXform deltas the bare ground drag produces, so commit/undo/replay
    //are unchanged — a handle is a different way to author the payload, not a different payload.
    if(session.kind === 'axisT'){
      var ap = _gzRayPlane(n, session.plane); if(!ap) return;
      var d = _gzProject(ap, session.startPoint, session.axisDir);
      var pA = _gzPayload(session), cfgA = _gzSnapCfg(session);
      var axA = session.axis;
      if(session.local){
        //A LOCAL axis sits at an angle to the world grid, so "land on the absolute lattice" is
        //meaningless for it — but "move in whole grid steps" still is. Snap the DISTANCE, then
        //spread it back over the world deltas the payload actually carries.
        d = _gzSnapStep(d, cfgA);
        pA.dx = session.axisDir.x * d; pA.dy = session.axisDir.y * d; pA.dz = session.axisDir.z * d;
      } else {
        var baseA = (axA === 'x') ? session.pivot.x : (axA === 'z') ? session.pivot.z : (session.pivot.y || 0);
        d = _gzSnapDelta(baseA, d, cfgA);
        pA[axA === 'x' ? 'dx' : (axA === 'z' ? 'dz' : 'dy')] = d;
      }
      session.payload = pA;
      session.note = axA.toUpperCase() + ': ' + d.toFixed(2) + ' m';
    }
    else if(session.kind === 'planeT'){
      var pp = _gzRayPlane(n, session.plane); if(!pp) return;
      var off = pp.clone().sub(session.startPoint);
      var pP = _gzPayload(session), cfgP = _gzSnapCfg(session), ax2 = session.axis;
      if(session.local){
        //Same rule as the local axis drag, once per in-plane direction.
        var du = _gzSnapStep(off.dot(session.uDir), cfgP), dv = _gzSnapStep(off.dot(session.vDir), cfgP);
        pP.dx = session.uDir.x * du + session.vDir.x * dv;
        pP.dy = session.uDir.y * du + session.vDir.y * dv;
        pP.dz = session.uDir.z * du + session.vDir.z * dv;
      } else {
        if(ax2.indexOf('x') >= 0) pP.dx = _gzSnapDelta(session.pivot.x, off.x, cfgP);
        if(ax2.indexOf('z') >= 0) pP.dz = _gzSnapDelta(session.pivot.z, off.z, cfgP);
        if(ax2.indexOf('y') >= 0) pP.dy = _gzSnapDelta(session.pivot.y || 0, off.y, cfgP);
      }
      session.payload = pP;
      session.note = ax2.toUpperCase() + ': ' + Math.sqrt(pP.dx * pP.dx + pP.dy * pP.dy + pP.dz * pP.dz).toFixed(2) + ' m';
    }
    else if(session.kind === 'arcR'){
      var rawR;
      if(session.screen){
        var sa = _gzScreenAngle(n, session.originNDC); if(sa == null) return;
        rawR = session.screenSign * (sa - session.startAngle);
      } else {
        var rp = _gzRayPlane(n, session.plane); if(!rp) return;
        //Same dead zone as the ground rotate: atan2 is meaningless at the centre, so a cursor
        //that wanders over the pivot holds the last angle instead of spinning the selection.
        if(rp.distanceTo(session.center) < _selMinR() * 0.5) return;
        rawR = _gzAngleIn(rp, session.center, session.tangent, session.bitangent) - session.startAngle;
      }
      var daR = _gzSnapAngle(rawR);
      var pR = _gzPayload(session);
      _gzApplyRot(pR, session, session.axis, daR);
      session.payload = pR;
      session.note = session.axis.toUpperCase() + ': ' + (daR * 180 / Math.PI).toFixed(1) + '°';
    }
    else if(session.kind === 'axisS'){
      //Per-axis stretch: the ratio of how far along the axis you are NOW to where you grabbed,
      //both measured from the pivot. Same shape as the translate drag, read as a ratio.
      var sp = _gzRayPlane(n, session.plane); if(!sp) return;
      var proj = _gzProject(sp, session.center, session.axisDir);
      var f = Math.max(0.05, Math.min(20, proj / session.startProj));
      var pX = _gzPayload(session);
      pX[session.axis === 'x' ? 'dScaleX' : (session.axis === 'y' ? 'dScaleY' : 'dScaleZ')] = f;
      //A per-axis stretch is ALWAYS in place. Spreading positions about the pivot by an
      //anisotropic factor would need the offsets rotated into the scale frame first, and
      //"Group" has never meant that — it means the uniform spread the cage below does.
      session.payload = pX;
      session.note = session.axis.toUpperCase() + ': ' + f.toFixed(2) + '×';
    }
    else if(session.kind === 'cageS'){
      //Screen-space radius ratio, not a world distance: the cage is a uniform scale, and a
      //world-plane measure would swing wildly as the camera tilts toward the ground.
      var dsx = n.x - session.originNDC.x, dsy = n.y - session.originNDC.y;
      var dist = Math.sqrt(dsx * dsx + dsy * dsy);
      if(dist < 1e-3) return;
      var pS = _gzPayload(session);
      pS.dScale = Math.max(0.05, Math.min(20, dist / session.startDist));
      if((B.ui.toolValues || {}).scaleMode !== 'Group' && !_linkedSel(session)) pS.scaleInPlace = true;
      session.payload = pS;
      session.note = pS.dScale.toFixed(2) + '×';
    }
    else if(session.kind === 'vertical'){
      var y = _objVerticalAt(n, session.pivot);
      if(y == null || session.startY == null) return;
      session.payload = { ids: session.ids, dx: 0, dz: 0, dy: y - session.startY, dAngle: 0, dScale: 1, pivotX: session.pivot.x, pivotZ: session.pivot.z };
    } else if(session.kind === 'pivot'){
      var ph = n.inside ? B.director.raycastTerrain(n.x, n.y) : null;
      if(ph){ session.pivot = { x: ph.worldX, z: ph.worldZ, y: B.director.getHeightAt(ph.worldX, ph.worldZ) }; B.setPivotCursor(ph.worldX, ph.worldZ); }
      return;   //moving the pivot doesn't transform instances → no preview
    } else if(session.kind === 'rotate' && session.screen){
      //Edge-on ground rotate (camera low and level): measured on screen, see _gzScreenAngle.
      var gsa = n.inside ? _gzScreenAngle(n, session.originNDC) : null; if(gsa == null) return;
      var tvS = B.ui.toolValues || {}, pG = _gzPayload(session);
      var daG = _gzSnapAngle(session.screenSign * (gsa - session.startAngle));
      var raxS = _rotAxisOf(tvS);
      _gzApplyRot(pG, session, raxS.toLowerCase(), daG);
      session.note = raxS + ': ' + (daG * 180 / Math.PI).toFixed(1) + '°';
      session.payload = pG;
    } else {
      //Ground drag on the pivot plane (see _selPlaneAt) — NOT a terrain raycast.
      var hit = n.inside ? _selPlaneAt(n, session.pivot) : null; if(!hit) return;
      var tv = B.ui.toolValues || {};
      var p = _gzPayload(session);
      if(session.kind === 'move'){
        p.dx = hit.worldX - session.start.x; p.dz = hit.worldZ - session.start.z;
        //Axis lock from the Move tool's Axis option: X/Z constrain to that ground axis; Free (and
        //a stray Y on a relative selection, which can't move vertically) leave it unconstrained.
        //Y on an absolute selection never reaches here — it's routed to a vertical drag above.
        var ax = tv.axis || 'Free';
        if(ax === 'X') p.dz = 0; else if(ax === 'Z') p.dx = 0;
        //Only the unlocked axis is snapped, so an X/Z axis lock still holds.
        var cfg = _gzSnapCfg(session);
        if(ax !== 'Z') p.dx = _gzSnapDelta(session.pivot.x, p.dx, cfg);
        if(ax !== 'X') p.dz = _gzSnapDelta(session.pivot.z, p.dz, cfg);
        session.note = 'Δ ' + Math.sqrt(p.dx * p.dx + p.dz * p.dz).toFixed(2) + ' m';
      }
      else if(session.kind === 'rotate'){
        //Dead zone: atan2 is meaningless at the pivot, so a cursor that wanders over the
        //hotspot used to make the selection spin. Hold the last angle instead.
        var rdx = hit.worldX - session.pivot.x, rdz = hit.worldZ - session.pivot.z;
        if(Math.sqrt(rdx * rdx + rdz * rdz) < _selMinR()) return;
        var da = _gzSnapAngle(Math.atan2(rdz, rdx) - session.startAng);
        //Axis: Y spins the yaw (the historical behaviour). X/Z drive whichever delta fields
        //this world uses for its other two axes — an object's Euler tilt, a light's aim pitch
        //and panel roll — so one drag can put a panel at any angle.
        var rax = _rotAxisOf(tv);
        _gzApplyRot(p, session, rax.toLowerCase(), da);
        session.note = rax + ': ' + (da * 180 / Math.PI).toFixed(1) + '°';
      }
      else if(session.kind === 'scale'){
        var sdx = hit.worldX - session.pivot.x, sdz = hit.worldZ - session.pivot.z;
        var sdist = Math.sqrt(sdx * sdx + sdz * sdz);
        if(sdist < _selMinR() * 0.25) return;   //no meaningful ratio this close in
        //startDist has a real floor (see selDown), so a click near the pivot can no longer
        //turn the first pixel of drag into a 10x scale.
        p.dScale = Math.max(0.05, Math.min(20, sdist / session.startDist));
        //In place (default) = each object scales about its own centre; Group spreads about pivot.
        if(tv.scaleMode !== 'Group' && !_linkedSel(session)) p.scaleInPlace = true;
        session.note = p.dScale.toFixed(2) + '×';
      }
      session.payload = p;
    }
    if(session.payload){ session.prov.preview(session); _gizmoFollow(session); }
  }
  //Commit (or discard) the drag: revert the live preview, then file one undoable op.
  function _selXfCommit(session){
    var prov = session.prov;
    prov.endPreview();
    if(session.kind === 'pivot'){ _updateSelGizmo(); return; }   //pivot already moved on the selection
    var pl = session.payload; if(!pl){ _updateSelGizmo(); return; }
    //Every delta the gesture can produce has to be listed here — an off-axis rotate carries
    //NO dAngle (it's a tilt/pitch/roll), and would be thrown away as "nothing happened".
    var spin = Math.abs(pl.dAngle || 0) + Math.abs(pl.dTiltX || 0) + Math.abs(pl.dTiltZ || 0)
             + Math.abs(pl.dPitch || 0) + Math.abs(pl.dRoll || 0);
    //Per-axis stretch carries NO dScale (it's dScaleX/Y/Z), so it has to be listed here for the
    //same reason the off-axis rotates do — otherwise a squash-only drag is thrown away.
    var stretch = Math.abs((pl.dScaleX != null ? pl.dScaleX : 1) - 1)
                + Math.abs((pl.dScaleY != null ? pl.dScaleY : 1) - 1)
                + Math.abs((pl.dScaleZ != null ? pl.dScaleZ : 1) - 1);
    var changed = (Math.abs(pl.dx || 0) + Math.abs(pl.dz || 0) + Math.abs(pl.dy || 0) > 0.02)
               || spin > 1e-3
               || Math.abs((pl.dScale != null ? pl.dScale : 1) - 1) > 1e-3
               || stretch > 1e-3;
    if(!changed){ _updateSelGizmo(); return; }   //snap the gizmo back off the abandoned drag
    if(session.isDup){
      prov.duplicate(session);
    } else {
      prov.commit(session);
      prov.recenter(); prov.refresh();
    }
    _updateSelGizmo();
  }
})();
