//EmitterGizmos — editor-viewport markers for placed sound emitters.
//
//The sound analogue of ObjectInstancer, but emitters are NON-VISUAL (no mesh to render at
//runtime — echo-engine spatialises audio, not geometry). So here we draw lightweight editor
//GIZMOS: a small unlit sphere + a stem to the ground per point/listener emitter, and a
//polyline for line emitters. They live in a THREE.Group on the terrain's parentObject3D
//(origin space, same as ObjectInstancer), drop onto the live surface via getHeightAt, and
//re-drop when the terrain is sculpted. These gizmos are authoring aids only; they are never
//exported and don't participate in raycastTerrain (which targets patch meshes).
//
//Beyond the marker, each audible emitter gets a RANGE RING: a ground-following circle at the
//clip's audible radius (SoundLibrary.audibleRadius via opts.radiusFor), so authors see how
//far a sound carries without playing it. Lines get the ring as a corridor (offset polylines
//both sides). Listener emitters are head-locked ambience — no ring. Markers are also the
//SELECTION surface: every sphere carries userData {emitterId, layerId, nodeIndex} so the
//sound-mode pointer can raycast-pick them (see pick()); selected emitters render white.
//
//Driven by the sound compositor seam in layer-bridge.js: recompute(director, plan, opts)
//after any sound-layer change, redrop(director) after a terrain edit.
//plan = [{layerId, instances}]; opts = { radiusFor(inst)→m, selectedIds:{id:1} } (sticky —
//omitted opts reuse the last ones, so redrop keeps rings + selection).
//
//Classic ES5; the only dependency is THREE (A-Frame global). Kept out of the runtime dist
//bundle (editor-only, like the other objects/* tools).

ALand.runtime = ALand.runtime || {};

(function(){
  var R = ALand.runtime;

  //Marker colours by emitter kind (unlit, so they read in any lighting).
  var KIND_COLOR = { point: 0xffb454, listener: 0x5ad0ff, line: 0x7cd6c8 };
  var SEL_COLOR = 0xffffff; //selected marker/ring tint
  var SPHERE_R = 0.6;   //world-unit marker radius
  var LIFT = 1.5;       //world-unit lift of the marker above the surface
  var RING_LIFT = 0.4;  //ring hover above the surface (clears grass-height relief)
  var RING_SEGS = 64;

  //Lazily build (once) the per-director gizmo state + its scene group.
  function _ensure(director){
    var st = director._emitterGizmos;
    if(st) return st;
    st = { group: new THREE.Group(), emitters: [], opts: {}, _geoms: [], _mats: [] };
    st.group.name = 'aland-emitter-gizmos';
    if(director.parentObject3D) director.parentObject3D.add(st.group);
    director._emitterGizmos = st;
    return st;
  }

  //Drop every child + free the geometries/materials built last rebuild.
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
  function _radius(st, inst){
    var f = st.opts.radiusFor;
    var r = f ? f(inst) : 0;
    return (r && isFinite(r)) ? r : 0;
  }

  //Ground-following audible-range circle around (cx,cz). The static "how far does it carry"
  //preview — deliberately unanimated (an authoring readout, not an effect).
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

  //Point/listener: a sphere lifted above the surface + a stem down to the ground, plus the
  //range ring (points only — listener beds are head-locked, no spatial range).
  function _addPoint(director, st, inst, layerId){
    var sel = _isSel(st, inst);
    var color = sel ? SEL_COLOR : (KIND_COLOR[inst.emitterKind] || KIND_COLOR.point);
    var gy = _groundY(director, inst.x, inst.z) + (inst.yOffset || 0);
    var top = gy + LIFT;
    var sgeo = new THREE.SphereGeometry(sel ? SPHERE_R * 1.25 : SPHERE_R, 10, 8); st._geoms.push(sgeo);
    var s = new THREE.Mesh(sgeo, _mat(st, color));
    s.position.set(inst.x, top, inst.z);
    s.userData = { emitterId: inst.id, layerId: layerId, nodeIndex: null };
    st.group.add(s);
    var lgeo = new THREE.BufferGeometry(); st._geoms.push(lgeo);
    lgeo.setAttribute('position', new THREE.Float32BufferAttribute([inst.x, gy, inst.z, inst.x, top, inst.z], 3));
    st.group.add(new THREE.Line(lgeo, _lineMat(st, color)));
    if(inst.emitterKind !== 'listener') _addRing(director, st, inst.x, inst.z, _radius(st, inst), color);
  }

  //The polyline a line emitter renders with: densified Catmull-Rom when curve:'curve'
  //(core/curve — the SAME densifier the export uses, so what you see is what echo gets),
  //raw control points otherwise.
  function _lineShape(inst){
    var CU = (typeof ALand !== 'undefined') && ALand.core && ALand.core.curve;
    if(CU) return CU.emitterShape(inst);
    var out = [], pts = inst.points || [];
    for(var i = 0; i < pts.length; i++) out.push(pts[i].slice());
    return out;
  }

  //Line emitter: a polyline through its shape (re-dropped onto the surface) + node spheres at
  //the CONTROL points only (nodeIndex = control index, so node drags edit the stored points
  //even when the drawn body is a densified curve), plus the range corridor: offset polylines
  //both sides at the audible radius (echo plays a line from its closest point, so audibility
  //is a band around the whole spline).
  function _addLine(director, st, inst, layerId){
    var ctrl = inst.points || [];
    if(ctrl.length < 2){ _addPoint(director, st, inst, layerId); return; }
    var pts = _lineShape(inst);
    var sel = _isSel(st, inst);
    var color = sel ? SEL_COLOR : KIND_COLOR.line, arr = [];
    for(var i = 0; i < pts.length; i++){
      var px = pts[i][0], pz = pts[i][2];
      var py = _groundY(director, px, pz) + (inst.yOffset || 0) + LIFT * 0.5;
      arr.push(px, py, pz);
    }
    var lgeo = new THREE.BufferGeometry(); st._geoms.push(lgeo);
    lgeo.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
    var body = new THREE.Line(lgeo, _lineMat(st, color));
    //The body is grabbable too: nodeIndex null ⇒ whole-line select/move (nodes still win —
    //pick() prefers sphere hits over Line hits).
    body.userData = { emitterId: inst.id, layerId: layerId, nodeIndex: null };
    st.group.add(body);
    for(var e = 0; e < ctrl.length; e++){
      var ngeo = new THREE.SphereGeometry(SPHERE_R * 0.7, 8, 6); st._geoms.push(ngeo);
      var n = new THREE.Mesh(ngeo, _mat(st, color));
      var ny = _groundY(director, ctrl[e][0], ctrl[e][2]) + (inst.yOffset || 0) + LIFT * 0.5;
      n.position.set(ctrl[e][0], ny, ctrl[e][2]);
      n.userData = { emitterId: inst.id, layerId: layerId, nodeIndex: e };
      st.group.add(n);
    }
    var r = _radius(st, inst);
    if(r > 0.5){
      var sideA = [], sideB = [];
      for(var v = 0; v < pts.length; v++){
        //Perpendicular in XZ: average the directions of the segments meeting at this vertex.
        var pX = pts[Math.max(0, v - 1)], nX = pts[Math.min(pts.length - 1, v + 1)];
        var dx = nX[0] - pX[0], dz = nX[2] - pX[2];
        var len = Math.sqrt(dx * dx + dz * dz) || 1;
        var ox = -dz / len * r, oz = dx / len * r;
        var ax = pts[v][0] + ox, az = pts[v][2] + oz;
        var bx = pts[v][0] - ox, bz = pts[v][2] - oz;
        sideA.push(ax, _groundY(director, ax, az) + RING_LIFT, az);
        sideB.push(bx, _groundY(director, bx, bz) + RING_LIFT, bz);
      }
      [sideA, sideB].forEach(function(side){
        var g = new THREE.BufferGeometry(); st._geoms.push(g);
        g.setAttribute('position', new THREE.Float32BufferAttribute(side, 3));
        st.group.add(new THREE.Line(g, _lineMat(st, color, true)));
      });
      //Close the corridor with half-rings... a plain circle at each end reads well enough.
      _addRing(director, st, pts[0][0], pts[0][2], r, color);
      _addRing(director, st, pts[pts.length - 1][0], pts[pts.length - 1][2], r, color);
    }
  }

  //Rebuild all markers from the cached emitter list (re-samples ground height each time, so
  //it doubles as the re-drop path). Emitter counts are small, so a full rebuild is fine.
  //st.emitters = [{ inst, layerId }] — layerId rides ALONGSIDE the instance (never stamped
  //onto it: folded instances can be the op-payload objects, which serialize to disk).
  function _rebuild(director, st){
    _clear(st);
    for(var i = 0; i < st.emitters.length; i++){
      var e = st.emitters[i], inst = e && e.inst;
      if(!inst) continue;
      if(inst.emitterKind === 'line' && inst.points) _addLine(director, st, inst, e.layerId);
      else _addPoint(director, st, inst, e.layerId);
    }
  }

  R.EmitterGizmos = {
    //Sync markers to the union of all visible sound layers' emitters. plan = [{layerId,
    //instances}]; opts (optional, sticky across redrops) = { radiusFor(inst)→audible metres,
    //selectedIds:{emitterId:1} }.
    recompute: function(director, plan, opts){
      if(!director) return;
      var st = _ensure(director), flat = [];
      if(opts) st.opts = opts;
      plan = plan || [];
      for(var i = 0; i < plan.length; i++){
        var insts = plan[i].instances || [];
        for(var j = 0; j < insts.length; j++) flat.push({ inst: insts[j], layerId: plan[i].layerId });
      }
      st.emitters = flat;
      _rebuild(director, st);
    },
    //Re-drop existing markers onto the (sculpted) surface without a plan.
    redrop: function(director){
      if(!director || !director._emitterGizmos) return;
      _rebuild(director, director._emitterGizmos);
    },
    //Transient ghost polyline while a multi-point line emitter is being placed (click-to-drop).
    //Lives OUTSIDE st.group so plan recomputes can't wipe it mid-gesture. points = [[x,y,z],…]
    //CONTROL points (densified here when curve:'curve'); null clears the ghost.
    setPreviewLine: function(director, points, curve){
      if(!director) return;   //editor boot: mode/tool hooks fire before the terrain exists
      var st = _ensure(director);
      if(st.previewLine){
        if(st.previewLine.parent) st.previewLine.parent.remove(st.previewLine);
        try { st.previewLine.geometry.dispose(); st.previewLine.material.dispose(); } catch(e){}
        st.previewLine = null;
      }
      if(!points || points.length < 2 || !director.parentObject3D) return;
      var shape = _lineShape({ points: points, curve: curve });
      var arr = [];
      for(var i = 0; i < shape.length; i++){
        arr.push(shape[i][0], _groundY(director, shape[i][0], shape[i][2]) + LIFT * 0.5, shape[i][2]);
      }
      var geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
      var mat = new THREE.LineBasicMaterial({ color: KIND_COLOR.line, transparent: true, opacity: 0.7 });
      st.previewLine = new THREE.Line(geo, mat);
      director.parentObject3D.add(st.previewLine);
    },
    //Update just the selection tint (cheap full rebuild — emitter counts are tiny).
    setSelection: function(director, selectedIds){
      var st = director && director._emitterGizmos;
      if(!st) return;
      st.opts.selectedIds = selectedIds || null;
      _rebuild(director, st);
    },
    //Raycast-pick a marker. raycaster = a THREE.Raycaster already aimed through the pointer.
    //Returns { emitterId, layerId, nodeIndex|null, distance } or null. Sphere (Mesh) hits
    //always win over line-body hits — a node right on the polyline should grab the NODE,
    //not the whole line.
    pick: function(director, raycaster){
      var st = director && director._emitterGizmos;
      if(!st || !raycaster) return null;
      var hits = raycaster.intersectObjects(st.group.children, false);
      var line = null;
      for(var i = 0; i < hits.length; i++){
        var o = hits[i].object, ud = o && o.userData;
        if(!ud || ud.emitterId == null) continue;
        var rec = { emitterId: ud.emitterId, layerId: ud.layerId, nodeIndex: ud.nodeIndex, distance: hits[i].distance };
        if(o.isMesh) return rec;                        //nearest sphere: done
        if(!line) line = rec;                           //remember the nearest line body…
      }
      return line;                                      //…but only use it if no sphere hit
    },
    dispose: function(director){
      var st = director && director._emitterGizmos;
      if(!st) return;
      _clear(st);
      if(st.previewLine && st.previewLine.parent) st.previewLine.parent.remove(st.previewLine);
      if(director.parentObject3D) director.parentObject3D.remove(st.group);
      director._emitterGizmos = null;
    }
  };
})();
