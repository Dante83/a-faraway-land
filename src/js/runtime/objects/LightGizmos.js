//LightGizmos — editor-viewport markers for placed lights (the lighting chunk's
//EmitterGizmos). The LIGHT ITSELF renders through LightInstancer (a real THREE
//light lighting the terrain); these gizmos are the authoring handles layered on
//top: where it sits, how far it reaches, where a spot points. Same contract as
//EmitterGizmos so the SEL.lighting provider is a straight transcription:
//  recompute(director, plan, opts)  plan = [{layerId, instances}] (normalized
//                                   light records — see core/lights.js)
//  redrop(director)                 re-seat on the sculpted surface
//  setSelection(director, ids)      selection tint (white)
//  pick(director, raycaster)        → {lightId, layerId, handle|null, distance}
//opts = { selectedIds:{id:1} }, sticky across redrops.
//
//Per kind:
//  point  — icon sphere TINTED THE LIGHT'S RESOLVED COLOUR (temperature × tint,
//           so a candle marker reads warm) + ground stem + ground-following
//           range ring at `range`.
//  spot   — icon sphere + wireframe aim cone (authored angle, length capped) +
//           an AIM HANDLE sphere at the cone tip: userData.handle='aim', dragged
//           by the editor to re-aim (writes rotationY/aimPitch).
//  area   — icon sphere + rect/disc outline in the emitting plane.
//  gi     — lightKind 'gi': small green octahedron (bake-only source, visually
//           distinct from live lights) + shape outline; no range ring — GI
//           sources have no runtime reach, they exist for the round-2 bake.
//
//Classic ES5; deps: THREE (A-Frame global) + ALand.core.lights. Editor-only,
//kept out of the dist bundle like EmitterGizmos.

ALand.runtime = ALand.runtime || {};

(function(){
  var R = ALand.runtime;

  var SEL_COLOR = 0xffffff;
  var GI_COLOR = 0x7de87d;   //bake-only sources read green, never light-coloured
  var SPHERE_R = 0.6;
  var HANDLE_R = 0.45;
  var RING_LIFT = 0.4;
  var RING_SEGS = 64;
  var CONE_MAX_LEN = 20;     //draw length cap so wide-range spots stay legible
  var CONE_EDGES = 6;
  var AREA_AIM_LEN = 3;      //area-light aim-handle stem length (metres along the normal)

  function _L(){ return ALand.core && ALand.core.lights; }

  function _ensure(director){
    var st = director._lightGizmos;
    if(st) return st;
    st = { group: new THREE.Group(), lights: [], opts: {}, _geoms: [], _mats: [] };
    st.group.name = 'aland-light-gizmos';
    if(director.parentObject3D) director.parentObject3D.add(st.group);
    director._lightGizmos = st;
    return st;
  }

  function _clear(st){
    for(var i = st.group.children.length - 1; i >= 0; i--) st.group.remove(st.group.children[i]);
    for(var g = 0; g < st._geoms.length; g++){ try { st._geoms[g].dispose(); } catch(e){} }
    for(var m = 0; m < st._mats.length; m++){ try { st._mats[m].dispose(); } catch(e){} }
    st._geoms.length = 0; st._mats.length = 0;
  }

  function _mat(st, color){ var mat = new THREE.MeshBasicMaterial({ color: color }); st._mats.push(mat); return mat; }
  function _lineMat(st, color, faint){
    var mat = new THREE.LineBasicMaterial({ color: color });
    if(faint){ mat.transparent = true; mat.opacity = 0.55; }
    st._mats.push(mat); return mat;
  }
  function _groundY(director, x, z){ return director.getHeightAt ? director.getHeightAt(x, z) : 0; }
  function _isSel(st, inst){ return !!(st.opts.selectedIds && st.opts.selectedIds[inst.id]); }

  //The light's world Y: ground + lift, or the frozen absolute (same semantics the
  //instancer uses, so the marker sits ON its light).
  function _lightY(director, inst){
    if(inst.yMode === 'absolute') return inst.yAbs || 0;
    return _groundY(director, inst.x, inst.z) + (inst.yOffset || 0);
  }

  //Marker colour: selection white beats everything; GI sources are always green;
  //live lights wear their own resolved colour so the viewport reads the palette.
  function _colorFor(st, inst){
    if(_isSel(st, inst)) return SEL_COLOR;
    if(inst.lightKind === 'gi') return GI_COLOR;
    var L = _L();
    if(L && L.resolveColor){
      var c = L.resolveColor(inst);
      return new THREE.Color(c[0], c[1], c[2]).getHex();
    }
    return 0xffe9b0;
  }

  //Ground-following range circle (transcribed from EmitterGizmos._addRing).
  function _addRing(director, st, cx, cz, r, color){
    if(!(r > 0.5)) return;
    var arr = [];
    for(var i = 0; i <= RING_SEGS; i++){
      var a = (i % RING_SEGS) / RING_SEGS * Math.PI * 2;
      var x = cx + Math.cos(a) * r, z = cz + Math.sin(a) * r;
      arr.push(x, _groundY(director, x, z) + RING_LIFT, z);
    }
    var geo = new THREE.BufferGeometry(); st._geoms.push(geo);
    geo.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
    st.group.add(new THREE.Line(geo, _lineMat(st, color, true)));
  }

  //Three great-circle wireframe sphere (GI sphere sources — shows the emitter's radius).
  function _addWireSphere(st, cx, cy, cz, r, color){
    if(!(r > 0.05)) return;
    var planes = [[0, 1], [0, 2], [1, 2]];   //XY, XZ, YZ great circles
    for(var pI = 0; pI < planes.length; pI++){
      var a0 = planes[pI][0], a1 = planes[pI][1], arr = [], i, a, v;
      for(i = 0; i <= RING_SEGS; i++){
        a = (i % RING_SEGS) / RING_SEGS * Math.PI * 2;
        v = [cx, cy, cz]; v[a0] += Math.cos(a) * r; v[a1] += Math.sin(a) * r;
        arr.push(v[0], v[1], v[2]);
      }
      _addPolyline(st, arr, color, true);
    }
  }

  function _addPolyline(st, arr, color, faint){
    var geo = new THREE.BufferGeometry(); st._geoms.push(geo);
    geo.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
    st.group.add(new THREE.Line(geo, _lineMat(st, color, faint)));
  }

  //Orthonormal right/up basis perpendicular to a forward vector (for cone base
  //circles and area outlines). Delegates to lights.panelBasis so the OUTLINE WE DRAW
  //and the real RectAreaLight's orientation come from the same maths — if these ever
  //drifted apart, the panel would emit somewhere other than where it's drawn.
  //`roll` (radians) spins right/up about fwd: the third orientation axis for panel
  //lights, so an area/GI quad can sit at ANY angle (yaw+pitch aim the normal, roll
  //turns the plane). Callers pass a bare fwd, so we wrap it in the shape panelBasis
  //reads (it re-derives fwd from the light's aim fields).
  function _basis(fwd, roll){
    var L = _L();
    if(!L) return { right: [1, 0, 0], up: [0, 1, 0], fwd: fwd };   //core not loaded: draw something, don't throw
    var yaw = Math.atan2(fwd[0], fwd[2]);
    var pitch = Math.asin(Math.max(-1, Math.min(1, fwd[1])));
    return L.panelBasis({ rotationY: yaw, aimPitch: pitch, roll: roll || 0 });
  }

  //Icon sphere + ground stem shared by every kind. The sphere is the pick surface:
  //userData {lightId, layerId, handle:null}.
  function _addMarker(director, st, inst, layerId, color){
    var sel = _isSel(st, inst);
    var y = _lightY(director, inst);
    var geoKind = inst.lightKind === 'gi'
      ? new THREE.OctahedronGeometry(sel ? SPHERE_R * 1.15 : SPHERE_R * 0.9)
      : new THREE.SphereGeometry(sel ? SPHERE_R * 1.25 : SPHERE_R, 10, 8);
    st._geoms.push(geoKind);
    var s = new THREE.Mesh(geoKind, _mat(st, color));
    s.position.set(inst.x, y, inst.z);
    s.userData = { lightId: inst.id, layerId: layerId, handle: null };
    st.group.add(s);
    var gy = _groundY(director, inst.x, inst.z);
    if(y > gy + 0.1){
      var lgeo = new THREE.BufferGeometry(); st._geoms.push(lgeo);
      lgeo.setAttribute('position', new THREE.Float32BufferAttribute([inst.x, gy, inst.z, inst.x, y, inst.z], 3));
      st.group.add(new THREE.Line(lgeo, _lineMat(st, color)));
    }
    return y;
  }

  //Wireframe aim cone: base circle + edge lines from the apex, plus the aim-handle
  //sphere at the base centre (the thing the editor drags to re-aim).
  function _addSpotCone(director, st, inst, layerId, apexY, color){
    var L = _L();
    var fwd = L ? L.aimDir(inst) : [0, -1, 0];
    var len = Math.min(inst.range > 0 ? inst.range : CONE_MAX_LEN, CONE_MAX_LEN);
    var half = (inst.spot.angleDeg * Math.PI / 180) / 2;
    var r = Math.tan(half) * len;
    var ax = inst.x, ay = apexY, az = inst.z;
    var cx = ax + fwd[0] * len, cy = ay + fwd[1] * len, cz = az + fwd[2] * len;
    var b = _basis(fwd), circ = [], i, a, px, py, pz;
    for(i = 0; i <= RING_SEGS; i++){
      a = (i % RING_SEGS) / RING_SEGS * Math.PI * 2;
      px = cx + (b.right[0] * Math.cos(a) + b.up[0] * Math.sin(a)) * r;
      py = cy + (b.right[1] * Math.cos(a) + b.up[1] * Math.sin(a)) * r;
      pz = cz + (b.right[2] * Math.cos(a) + b.up[2] * Math.sin(a)) * r;
      circ.push(px, py, pz);
    }
    _addPolyline(st, circ, color, true);
    for(i = 0; i < CONE_EDGES; i++){
      a = i / CONE_EDGES * Math.PI * 2;
      px = cx + (b.right[0] * Math.cos(a) + b.up[0] * Math.sin(a)) * r;
      py = cy + (b.right[1] * Math.cos(a) + b.up[1] * Math.sin(a)) * r;
      pz = cz + (b.right[2] * Math.cos(a) + b.up[2] * Math.sin(a)) * r;
      _addPolyline(st, [ax, ay, az, px, py, pz], color, true);
    }
    //The cone is drawn full-length (it IS the beam, and a beam is meant to hit the
    //ground), but the grab handle rides the axis at a length that clears the terrain.
    _addAimHandle(director, st, inst, layerId, ax, ay, az, fwd, len, color);
  }

  //Longest distance along the aim ray whose endpoint still clears the terrain. A light
  //may aim STEEPLY DOWN (or sit in a pit), which would bury its aim handle inside the
  //hill — an unclickable, invisible handle. The light itself is free to go underground;
  //its handle is not, so we walk the ray and stop short. Pulling the handle IN along
  //the axis (rather than lifting it off) keeps it on the exact direction it controls.
  function _clampAimLen(director, ox, oy, oz, fwd, len){
    if(!director || !director.getHeightAt) return len;
    var STEPS = 10, MIN_LEN = 1.2, CLEAR = 0.6;   //metres of daylight under the handle
    for(var i = STEPS; i >= 1; i--){
      var t = len * (i / STEPS);
      var y = oy + fwd[1] * t;
      var g = director.getHeightAt(ox + fwd[0] * t, oz + fwd[2] * t);
      if(!isFinite(g) || y >= g + CLEAR) return t;
    }
    return Math.min(MIN_LEN, len);   //nowhere on the ray clears: keep it close and visible
  }

  //Aim handle (+short stem) at `center + fwd*len`: the draggable sphere the editor
  //grabs to re-aim. Shared by spots (cone tip) and area lights (panel normal).
  function _addAimHandle(director, st, inst, layerId, ox, oy, oz, fwd, len, color){
    len = _clampAimLen(director, ox, oy, oz, fwd, len);
    var hx = ox + fwd[0] * len, hy = oy + fwd[1] * len, hz = oz + fwd[2] * len;
    _addPolyline(st, [ox, oy, oz, hx, hy, hz], color, true);
    var hgeo = new THREE.SphereGeometry(HANDLE_R, 8, 6); st._geoms.push(hgeo);
    var h = new THREE.Mesh(hgeo, _mat(st, color));
    h.position.set(hx, hy, hz);
    h.userData = { lightId: inst.id, layerId: layerId, handle: 'aim' };
    st.group.add(h);
  }

  //Rect/disc outline in the emitting plane (area lights + rect/disc GI sources). `roll`
  //spins the plane about its normal (the panel's third orientation axis).
  function _addPlaneOutline(st, inst, y, w, h, disc, color){
    var L = _L();
    var fwd = L ? L.aimDir(inst) : [0, -1, 0];
    var b = _basis(fwd, inst.roll || 0), arr = [], i;
    if(disc){
      var r = Math.max(w, h) / 2;
      for(i = 0; i <= RING_SEGS; i++){
        var a = (i % RING_SEGS) / RING_SEGS * Math.PI * 2;
        arr.push(
          inst.x + (b.right[0] * Math.cos(a) + b.up[0] * Math.sin(a)) * r,
          y + (b.right[1] * Math.cos(a) + b.up[1] * Math.sin(a)) * r,
          inst.z + (b.right[2] * Math.cos(a) + b.up[2] * Math.sin(a)) * r
        );
      }
    } else {
      var hw = w / 2, hh = h / 2;
      var corners = [[hw, hh], [-hw, hh], [-hw, -hh], [hw, -hh], [hw, hh]];
      for(i = 0; i < corners.length; i++){
        arr.push(
          inst.x + b.right[0] * corners[i][0] + b.up[0] * corners[i][1],
          y + b.right[1] * corners[i][0] + b.up[1] * corners[i][1],
          inst.z + b.right[2] * corners[i][0] + b.up[2] * corners[i][1]
        );
      }
    }
    _addPolyline(st, arr, color, true);
  }

  function _addLight(director, st, inst, layerId){
    //A non-finite position would poison a BufferGeometry's bounding sphere and silently cull
    //the mesh — skip rather than draw garbage (paired with _rebuild's per-light try/catch).
    if(!inst || !isFinite(inst.x) || !isFinite(inst.z)) return;
    var color = _colorFor(st, inst);
    var y = _addMarker(director, st, inst, layerId, color);
    if(inst.lightKind === 'gi'){
      var g = inst.gi || {};
      if(g.shape === 'rect' || g.shape === 'disc'){
        _addPlaneOutline(st, inst, y, inst.area.width, inst.area.height, g.shape === 'disc', color);
        var gfwd = _L() ? _L().aimDir(inst) : [0, -1, 0];
        _addAimHandle(director, st, inst, layerId, inst.x, y, inst.z, gfwd, AREA_AIM_LEN, color);
      } else if(g.shape === 'sphere'){
        _addWireSphere(st, inst.x, y, inst.z, g.radius || 1, color);
      }
      //mesh: the octahedron marker + the tagged asset's own placed instances tell the story.
      return;
    }
    if(inst.kind === 'spot') _addSpotCone(director, st, inst, layerId, y, color);
    else if(inst.kind === 'area'){
      _addPlaneOutline(st, inst, y, inst.area.width, inst.area.height, inst.area.shape === 'disc', color);
      //Area lights aim too (the panel emits along its normal) — give them the SAME
      //draggable aim handle as spots, just shorter, so the direction is grabbable.
      var afwd = _L() ? _L().aimDir(inst) : [0, -1, 0];
      _addAimHandle(director, st, inst, layerId, inst.x, y, inst.z, afwd, AREA_AIM_LEN, color);
    }
    if(inst.kind !== 'spot') _addRing(director, st, inst.x, inst.z, inst.range, color);
  }

  //Rebuild is PER-LIGHT resilient: a single malformed record (bad aim, NaN) must never
  //blank the whole overlay ("the light disappears" — one throw used to clear everything).
  function _rebuild(director, st){
    _clear(st);
    for(var i = 0; i < st.lights.length; i++){
      var e = st.lights[i];
      if(!(e && e.inst)) continue;
      try { _addLight(director, st, e.inst, e.layerId); }
      catch(err){ if(typeof console !== 'undefined') console.warn('[LightGizmos] skipped light', e.inst && e.inst.id, err); }
    }
  }

  R.LightGizmos = {
    recompute: function(director, plan, opts){
      if(!director) return;
      var st = _ensure(director), flat = [];
      if(opts) st.opts = opts;
      plan = plan || [];
      for(var i = 0; i < plan.length; i++){
        var insts = plan[i].instances || [];
        for(var j = 0; j < insts.length; j++) flat.push({ inst: insts[j], layerId: plan[i].layerId });
      }
      st.lights = flat;
      _rebuild(director, st);
    },
    redrop: function(director){
      if(!director || !director._lightGizmos) return;
      _rebuild(director, director._lightGizmos);
    },
    setSelection: function(director, selectedIds){
      var st = director && director._lightGizmos;
      if(!st) return;
      st.opts.selectedIds = selectedIds || null;
      _rebuild(director, st);
    },
    //Raycast-pick. Handle spheres (aim) and marker spheres are both Meshes; nearest
    //hit wins, so grabbing the aim handle near the marker works when it's in front.
    pick: function(director, raycaster){
      var st = director && director._lightGizmos;
      if(!st || !raycaster) return null;
      var hits = raycaster.intersectObjects(st.group.children, false);
      for(var i = 0; i < hits.length; i++){
        var o = hits[i].object, ud = o && o.userData;
        if(!ud || ud.lightId == null) continue;
        if(o.isMesh) return { lightId: ud.lightId, layerId: ud.layerId, handle: ud.handle || null, distance: hits[i].distance };
      }
      return null;
    },
    dispose: function(director){
      var st = director && director._lightGizmos;
      if(!st) return;
      _clear(st);
      if(director.parentObject3D) director.parentObject3D.remove(st.group);
      director._lightGizmos = null;
    }
  };
})();
