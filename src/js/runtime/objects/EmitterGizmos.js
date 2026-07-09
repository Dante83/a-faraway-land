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
//Driven by the sound compositor seam in layer-bridge.js: recompute(director, plan) after any
//sound-layer change, redrop(director) after a terrain edit. plan = [{layerId, instances}].
//
//Classic ES5; the only dependency is THREE (A-Frame global). Kept out of the runtime dist
//bundle (editor-only, like the other objects/* tools).

ALand.runtime = ALand.runtime || {};

(function(){
  var R = ALand.runtime;

  //Marker colours by emitter kind (unlit, so they read in any lighting).
  var KIND_COLOR = { point: 0xffb454, listener: 0x5ad0ff, line: 0x7cd6c8 };
  var SPHERE_R = 0.6;   //world-unit marker radius
  var LIFT = 1.5;       //world-unit lift of the marker above the surface

  //Lazily build (once) the per-director gizmo state + its scene group.
  function _ensure(director){
    var st = director._emitterGizmos;
    if(st) return st;
    st = { group: new THREE.Group(), emitters: [], _geoms: [], _mats: [] };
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
  function _lineMat(st, color){ var mat = new THREE.LineBasicMaterial({ color: color }); st._mats.push(mat); return mat; }
  function _groundY(director, x, z){ return director.getHeightAt ? director.getHeightAt(x, z) : 0; }

  //Point/listener: a sphere lifted above the surface + a stem down to the ground.
  function _addPoint(director, st, inst){
    var color = KIND_COLOR[inst.emitterKind] || KIND_COLOR.point;
    var gy = _groundY(director, inst.x, inst.z) + (inst.yOffset || 0);
    var top = gy + LIFT;
    var sgeo = new THREE.SphereGeometry(SPHERE_R, 10, 8); st._geoms.push(sgeo);
    var s = new THREE.Mesh(sgeo, _mat(st, color));
    s.position.set(inst.x, top, inst.z);
    st.group.add(s);
    var lgeo = new THREE.BufferGeometry(); st._geoms.push(lgeo);
    lgeo.setAttribute('position', new THREE.Float32BufferAttribute([inst.x, gy, inst.z, inst.x, top, inst.z], 3));
    st.group.add(new THREE.Line(lgeo, _lineMat(st, color)));
  }

  //Line emitter: a polyline through its points (re-dropped onto the surface) + node spheres.
  function _addLine(director, st, inst){
    var pts = inst.points || [];
    if(pts.length < 2){ _addPoint(director, st, inst); return; }
    var color = KIND_COLOR.line, arr = [];
    for(var i = 0; i < pts.length; i++){
      var px = pts[i][0], pz = pts[i][2];
      var py = _groundY(director, px, pz) + (inst.yOffset || 0) + LIFT * 0.5;
      arr.push(px, py, pz);
    }
    var lgeo = new THREE.BufferGeometry(); st._geoms.push(lgeo);
    lgeo.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
    st.group.add(new THREE.Line(lgeo, _lineMat(st, color)));
    for(var e = 0; e < pts.length; e++){
      var ngeo = new THREE.SphereGeometry(SPHERE_R * 0.7, 8, 6); st._geoms.push(ngeo);
      var n = new THREE.Mesh(ngeo, _mat(st, color));
      n.position.set(arr[e * 3], arr[e * 3 + 1], arr[e * 3 + 2]);
      st.group.add(n);
    }
  }

  //Rebuild all markers from the cached emitter list (re-samples ground height each time, so
  //it doubles as the re-drop path). Emitter counts are small, so a full rebuild is fine.
  function _rebuild(director, st){
    _clear(st);
    for(var i = 0; i < st.emitters.length; i++){
      var inst = st.emitters[i];
      if(inst && inst.emitterKind === 'line' && inst.points) _addLine(director, st, inst);
      else if(inst) _addPoint(director, st, inst);
    }
  }

  R.EmitterGizmos = {
    //Sync markers to the union of all visible sound layers' emitters. plan = [{layerId, instances}].
    recompute: function(director, plan){
      if(!director) return;
      var st = _ensure(director), flat = [];
      plan = plan || [];
      for(var i = 0; i < plan.length; i++){
        var insts = plan[i].instances || [];
        for(var j = 0; j < insts.length; j++) flat.push(insts[j]);
      }
      st.emitters = flat;
      _rebuild(director, st);
    },
    //Re-drop existing markers onto the (sculpted) surface without a plan.
    redrop: function(director){
      if(!director || !director._emitterGizmos) return;
      _rebuild(director, director._emitterGizmos);
    },
    dispose: function(director){
      var st = director && director._emitterGizmos;
      if(!st) return;
      _clear(st);
      if(director.parentObject3D) director.parentObject3D.remove(st.group);
      director._emitterGizmos = null;
    }
  };
})();
