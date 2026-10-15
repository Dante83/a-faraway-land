//ObjectFloat — placed objects marked "Is buoyant" ride a-water's sea.
//
//THE PHYSICS IS a-water's `buoyant` COMPONENT, UNCHANGED. a-land does not float anything
//itself: for each buoyant instance that is standing in water, it makes one invisible entity —
//a direct child of the scene, which is what buoyant assumes — at the centre of the asset's box
//collider, sized and weighted from the Buoyancy tab (core/buoyancy.buoyantAttr). a-water moves
//that entity: the swell, the righting torque, the current. Every frame this module reads the
//entity's pose back and writes it into the instance's cached transform, so the mesh drawn by
//ObjectInstancer is the body a-water is solving.
//
//WHY A PROXY AND NOT A MESH PER BOAT. Placed objects are instanced — one InstancedMesh per
//prototype, LOD-binned, shadow-cast, conform-attributed and material-adopted by machinery the
//editor exercises every day. Breaking a floating crate out into its own Object3D would mean a
//second renderer for exactly the objects that are hardest to see go wrong. So the instance stays
//an instance and only its MATRIX changes hands; buoyant only ever needed a transform to push.
//
//WHO FLOATS. An instance floats only if, when the ocean is up, a-water says the water under the
//box is wet (getWaterStateAt(...).status !== 'dry'). A buoyant boat parked on the beach stays
//parked on the beach, on the ground where it was placed — it is not lifted into the sky to find
//the waterline. It is checked once; a tide that later reaches it does not launch it.
//
//THE INSTANCER MUST NOT PUT IT BACK. Its cached transforms are recomputed from the record and
//the ground (on a residency change, a redrop sweep, an asset-parameter change), and every one of
//those paths would snap a floating boat back onto the seabed it was placed over. `entry._held`
//marks the instances this module owns; ObjectInstancer skips them in _refreshTransforms and
//_sweepRedrop. That is the whole contract.
//
//NOT IN THE EDITOR TODAY: the editor does not load a-water (its sea is a preview plane), so
//nothing floats there; ARestlessOcean is absent and this module idles. A build page that loads
//a-water — green-field-test does — gets floating objects with no extra wiring.
//
//Classic ES5; THREE + AFRAME from the globals.

ALand.runtime = ALand.runtime || {};

(function(){

  //A cap on simultaneous bodies. Each is one A-Frame entity whose tick samples the sea at four
  //probes; a few hundred is nothing, an accidental scatter of ten thousand buoyant barrels is
  //not. Past this, further instances simply stay where they were placed.
  var MAX_BODIES = 256;

  var _m = new THREE.Matrix4(), _w = new THREE.Matrix4(), _g = new THREE.Matrix4();
  var _gi = new THREE.Matrix4();
  var _p = new THREE.Vector3(), _q = new THREE.Quaternion(), _s = new THREE.Vector3();
  var _c = new THREE.Vector3(), _e = new THREE.Euler();
  var DEG = 180 / Math.PI;

  ALand.runtime.ObjectFloat = function(instancer){
    this.inst = instancer;
    this._byEntry = {};      //assetId -> {insts, bodies: [{i, el, local}], tried: []}
    this._count = 0;
    this._masked = 0;        //bodies carrying a water mask (ObjectWaterMask)
    this._warned = false;
  };

  var P = ALand.runtime.ObjectFloat.prototype;

  //Is a-water up and solving? `buoyant` must be registered and the wave field live (buoyant's own
  //tick no-ops until it is, and a body spawned before then would hang in the air un-solved).
  function _oceanReady(){
    var O = (typeof ARestlessOcean !== 'undefined') ? ARestlessOcean : null;
    return !!(O && O.waveField && O.getWaterStateAt &&
              typeof AFRAME !== 'undefined' && AFRAME.components && AFRAME.components.buoyant);
  }

  function _sceneEl(){
    return (typeof AFRAME !== 'undefined' && AFRAME.scenes && AFRAME.scenes[0]) || null;
  }

  //Bounds centre of the asset in its up-axis-corrected frame (native units) — the point the
  //Buoyancy tab's `offset` is measured from. Computed once per asset.
  function _boundsCentre(entry){
    if(entry._buoyCentre) return entry._buoyCentre;
    var a = entry.assetRef, c = new THREE.Vector3();
    if(a && a.scene){
      var box = new THREE.Box3().setFromObject(a.scene);
      if(!box.isEmpty()){
        box.getCenter(c);
        if(a.config && a.config.upAxis === 'z') c.set(c.x, c.z, -c.y);   //Rx(−90°)
      }
    }
    entry._buoyCentre = c;
    return c;
  }

  //Per frame, from ObjectInstancer.tickLod, BEFORE the rebin — so the pose a-water produced on
  //the previous tick is what gets packed this one.
  P.tick = function(){
    var BU = ALand.core && ALand.core.buoyancy;
    if(!BU) return;
    var ready = _oceanReady();
    //No sea and nothing floating — the editor, and every page without a-water — costs one check.
    if(!ready && !this._count) return;
    var byAsset = this.inst._byAsset;
    var group = this.inst.group;
    group.updateMatrixWorld();
    _gi.copy(group.matrixWorld).invert();

    for(var id in this._byEntry){
      if(!this._byEntry.hasOwnProperty(id)) continue;
      var rec = this._byEntry[id], e = byAsset[id];
      if(!e || e.insts !== rec.insts || !BU.isBuoyant(e.assetRef && e.assetRef.config)) this._drop(id);
    }
    if(!ready) return;

    for(var aid in byAsset){
      if(!byAsset.hasOwnProperty(aid)) continue;
      var entry = byAsset[aid];
      var cfg = entry.assetRef && entry.assetRef.config;
      if(!BU.isBuoyant(cfg) || !entry.insts.length || !entry.xf) continue;
      var r = this._byEntry[aid];
      if(!r) r = this._byEntry[aid] = {insts: entry.insts, bodies: [], tried: []};
      this._spawn(entry, r, BU);
      if(r.bodies.length) this._pull(entry, r);
    }
    //a-water re-captures its exclusion atlas only when the camera moves (or every 30 frames);
    //a bobbing boat's mask would trail it by up to half a second. Ask for a fresh capture.
    if(this._masked && ALand.runtime.ObjectWaterMask) ALand.runtime.ObjectWaterMask.refresh();
  };

  //Make bodies for instances whose static placement is known and which stand in water.
  P._spawn = function(entry, r, BU){
    var ready = Math.min(entry.insts.length, entry._xfSrc ? entry._xfSrc.length : 0);
    if(!ready) return;
    var scene = _sceneEl();
    if(!scene) return;
    var res = BU.resolve(entry.assetRef.config, entry.assetRef.size);
    var bs = entry.baseScale || 1;
    var cen = _boundsCentre(entry);
    var ung = entry._ungrounded;
    var O = ARestlessOcean;
    for(var i = 0; i < ready; i++){
      if(r.tried[i]) continue;
      if(!entry._xfSrc[i] || (ung && ung[i])) continue;   //not placed yet: try again later
      r.tried[i] = 1;
      if(this._count >= MAX_BODIES){
        if(!this._warned){
          this._warned = true;
          console.warn('[a-land float] more than ' + MAX_BODIES + ' buoyant instances in water; ' +
                       'the rest stay where they were placed');
        }
        continue;
      }
      var inst = entry.insts[i];
      //The instance's placed transform, in WORLD space (the cache is in the group's origin space).
      _m.fromArray(entry.xf, i * 16);
      _w.multiplyMatrices(this.inst.group.matrixWorld, _m);
      //Box centre in the asset frame (native units): bounds centre + offset / import scale.
      _c.set(cen.x + res.offset[0] / bs, cen.y + res.offset[1] / bs, cen.z + res.offset[2] / bs);
      _c.applyMatrix4(_w);
      var st = O.getWaterStateAt(_c.x, _c.z);
      if(!st || st.status === 'dry') continue;
      _w.decompose(_p, _q, _s);
      //Body frame: at the box centre, with the instance's rotation and NO scale (buoyant reads its
      //size from `size`, in the entity's local units, times the entity's scale — keep that 1).
      var body = new THREE.Matrix4().compose(_c, _q, new THREE.Vector3(1, 1, 1));
      //local = body⁻¹ · placed: the constant hop from the body to the instance matrix.
      var local = new THREE.Matrix4().copy(body).invert().multiply(_w);
      var instScale = [_s.x / bs, _s.y / bs, _s.z / bs];

      //Pose through the ATTRIBUTES, not object3D: A-Frame initialises every entity's position and
      //rotation components from their attributes before `buoyant`, which captures its base
      //heading in init — a quaternion poked onto object3D would be reset to zero under it.
      _e.setFromQuaternion(_q, 'YXZ');
      var el = document.createElement('a-entity');
      el.setAttribute('position', _c.x + ' ' + _c.y + ' ' + _c.z);
      el.setAttribute('rotation', (_e.x * DEG) + ' ' + (_e.y * DEG) + ' ' + (_e.z * DEG));
      el.setAttribute('buoyant', BU.buoyantAttr(res, instScale));
      el.setAttribute('data-aland-float', (inst && inst.id) || '');
      scene.appendChild(el);

      var rec = {i: i, el: el, local: local};
      r.bodies.push(rec);
      //No sea inside a boat: its water-mask cap (Buoyancy tab ▸ Water mask) rides the body.
      if(ALand.runtime.ObjectWaterMask && ALand.runtime.ObjectWaterMask.attach(entry.assetRef, rec)) this._masked++;
      (entry._held || (entry._held = []))[i] = 1;
      this._count++;
    }
  };

  //Copy each body's current pose into the instance cache and let the bin repack.
  P._pull = function(entry, r){
    var xf = entry.xf, sph = entry.sph;
    for(var k = 0; k < r.bodies.length; k++){
      var b = r.bodies[k], o = b.el.object3D;
      if(!o) continue;
      o.updateMatrix();
      _w.multiplyMatrices(o.matrix, b.local);          //world
      _m.multiplyMatrices(_gi, _w);                    //→ origin space
      var j = b.i * 16;
      //Keep the cull sphere riding with the body: shift it by however far the origin moved.
      var dx = _m.elements[12] - xf[j + 12], dy = _m.elements[13] - xf[j + 13], dz = _m.elements[14] - xf[j + 14];
      _m.toArray(xf, j);
      sph[b.i * 4] += dx; sph[b.i * 4 + 1] += dy; sph[b.i * 4 + 2] += dz;
    }
    entry._binPos = null;      //the instances moved: repack this tick
  };

  P._drop = function(id){
    var r = this._byEntry[id];
    if(!r) return;
    for(var k = 0; k < r.bodies.length; k++){
      var el = r.bodies[k].el;
      if(el && el.parentNode) el.parentNode.removeChild(el);   //takes its water mask with it
      if(r.bodies[k].mask) this._masked--;
      this._count--;
    }
    var e = this.inst._byAsset[id];
    if(e) e._held = null;
    delete this._byEntry[id];
  };

  P.dispose = function(){
    for(var id in this._byEntry) if(this._byEntry.hasOwnProperty(id)) this._drop(id);
  };

  //Console census: how many instances are floating, per asset.
  P.report = function(){
    var out = {};
    for(var id in this._byEntry) if(this._byEntry.hasOwnProperty(id)) out[id] = this._byEntry[id].bodies.length;
    return {ready: _oceanReady(), bodies: this._count, byAsset: out};
  };
})();
