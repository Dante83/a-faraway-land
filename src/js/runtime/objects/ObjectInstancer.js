//ObjectInstancer — renders placed object instances on the terrain via InstancedMesh.
//
//Owns a THREE.Group attached to the terrain's parentObject3D (origin space — the same
//group the brush cursors live in), and for each asset builds one InstancedMesh per source
//mesh in the asset. Each instance's matrix drops the object onto the LIVE terrain surface
//(director.getHeightAt) so it sits on the ground and re-drops when the terrain is sculpted.
//
//Manual-placement milestone: explicit instances only (no procedural scatter). The instance
//list is folded from the op log by ObjectCompositor; this class is purely the render side.
//It SHARES the asset's geometry/material (read-only) — it never disposes them, only the
//per-instance buffers it creates.
//
//Classic ES5 (matches ObjectLibrary/ObjectScatter). THREE is the A-Frame global.

ALand.runtime = ALand.runtime || {};

ALand.runtime.ObjectInstancer = function(director){
  this.director = director;
  this.group = new THREE.Group();
  this.group.name = 'aland-objects';
  this.group.frustumCulled = false;
  if(director && director.parentObject3D) director.parentObject3D.add(this.group);
  //assetId -> { assetRef, protos:[{geometry, material, cl:Matrix4}], minY, meshes:[InstancedMesh], insts:[] }
  this._byAsset = {};
  //Transient ghost placements (Line/Path preview), rendered in their own subgroup so they
  //never touch the committed instance buffers and are trivial to clear.
  this.previewGroup = new THREE.Group();
  this.previewGroup.name = 'aland-objects-preview';
  this.previewGroup.frustumCulled = false;
  this.group.add(this.previewGroup);
  this._previewMeshes = [];
};

(function(){
  var P = ALand.runtime.ObjectInstancer.prototype;
  var _m = new THREE.Matrix4(), _wx = new THREE.Matrix4();
  var _UP = new THREE.Vector3(0, 1, 0);
  var _q = new THREE.Quaternion(), _yaw = new THREE.Quaternion(), _nrm = new THREE.Vector3();
  var _tilt = new THREE.Quaternion(), _eul = new THREE.Euler();
  var _pos = new THREE.Vector3(), _scl = new THREE.Vector3(), _corner = new THREE.Vector3();

  //Lowest Y of an AABB after a rotation (so a Z-up asset rests on the ground correctly).
  function _correctedMinY(box, quat){
    var min = box.min, max = box.max, lo = Infinity;
    for(var i = 0; i < 8; i++){
      _corner.set(i & 1 ? max.x : min.x, i & 2 ? max.y : min.y, i & 4 ? max.z : min.z);
      _corner.applyQuaternion(quat);
      if(_corner.y < lo) lo = _corner.y;
    }
    return isFinite(lo) ? lo : 0;
  }

  //Make a foliage material cast the shadow of its LEAVES rather than of its quads.
  //
  //Three's shadow pass swaps in a depth material and copies `map`/`alphaMap`/`alphaTest`
  //across — but glTF foliage almost always arrives as `transparent: true, alphaTest: 0`,
  //and with an alphaTest of zero the depth shader discards nothing. Every leaf card is a
  //solid rectangle in the shadow map, so a tree casts a crate. (The BAKE already gets this
  //right — it traces foliage as a medium — which is why the two disagreed so visibly.)
  //
  //The cure is a cutout: alphaTest punches the alpha map's holes into the depth pass, and
  //dropping `transparent` also buys back correct sorting (blended foliage self-sorts badly
  //at any angle). Leaves are cards seen from both faces, so the shadow is DoubleSide too —
  //otherwise three's default (BackSide for a FrontSide material) drops half the canopy.
  //
  //Only assets that DECLARE themselves foliage are touched, and only if they carry an alpha
  //source: a genuinely translucent thing (glass, a water decal) must keep its blending.
  //Idempotent — the instancer re-adopts on every rebuild.
  function _foliageCutout(material, cfg){
    if(Array.isArray(material)){
      for(var i = 0; i < material.length; i++) _foliageCutout(material[i], cfg);
      return;
    }
    var m = material;
    if(!m || m.userData._alandCutout) return;
    if(ALand.runtime.ObjectLibrary.occlusionOf(cfg) !== 'foliage') return;
    if(!m.alphaMap && !(m.map && m.transparent) && !(m.alphaTest > 0)) return;
    m.userData._alandCutout = true;
    if(!(m.alphaTest > 0)) m.alphaTest = (cfg && +cfg.alphaTest) || 0.5;
    m.transparent = false;
    m.shadowSide = THREE.DoubleSide;
    m.needsUpdate = true;   //alphaTest/transparent are program keys, not just uniforms
  }

  //Terrain surface normal at (x,z) via central differences on getHeightAt.
  function _surfaceNormal(d, x, z, out){
    var e = 1.0;
    var hL = d.getHeightAt(x - e, z), hR = d.getHeightAt(x + e, z);
    var hD = d.getHeightAt(x, z - e), hU = d.getHeightAt(x, z + e);
    return out.set(hL - hR, 2 * e, hD - hU).normalize();
  }

  //World transform for one instance: drop to the ground, optional align-to-normal, yaw, off-
  //vertical tilt, scale.  M = T(x, yRef − minY·s, z) · alignQ · Ry(yaw) · tilt · S(s)
  //Vertical reference yRef: RELATIVE (default) = groundY + yOffset, so the object floats/sinks a
  //fixed lift above the surface and re-seats when the terrain (or its x,z) changes; ABSOLUTE
  //(`yMode==='absolute'`) = a frozen world Y (`yAbs`) that ignores the ground, so the object holds
  //its height when moved off a cliff. `tiltSpace==='world'` applies the X/Z tilt in the world frame
  //(pre-yaw) instead of the object's local frame (post-yaw). `baseScale` is the asset's import scale.
  function _instanceXform(inst, director, minY, baseScale, out){
    var s = (inst.scale != null ? inst.scale : 1) * (baseScale || 1);
    var x = inst.x, z = inst.z;
    var gy = director.getHeightAt(x, z);
    _q.identity();
    if(inst.alignNormal){
      _surfaceNormal(director, x, z, _nrm);
      _q.setFromUnitVectors(_UP, _nrm);
    }
    _yaw.setFromAxisAngle(_UP, inst.rotationY || 0);
    if(inst.tiltX || inst.tiltZ){
      _eul.set(inst.tiltX || 0, 0, inst.tiltZ || 0, 'XYZ');
      _tilt.setFromEuler(_eul);
      //World space: tilt the upright object in world axes (tilt · yaw); object space: tilt in the
      //object's own frame after it has yawed (yaw · tilt).
      if(inst.tiltSpace === 'world'){ _q.multiply(_tilt); _q.multiply(_yaw); }
      else { _q.multiply(_yaw); _q.multiply(_tilt); }
    } else {
      _q.multiply(_yaw);
    }
    var yRef = (inst.yMode === 'absolute' && inst.yAbs != null) ? inst.yAbs : gy + (inst.yOffset || 0);
    _pos.set(x, yRef - minY * s, z);
    _scl.set(s, s, s);
    return out.compose(_pos, _q, _scl);
  }

  //(Re)extract renderable prototypes from an asset's scene. Cached on the entry; rebuilt
  //only when the asset object identity changes (re-import). Each proto carries the mesh's
  //world matrix pre-multiplied by the up-axis correction so the instance matrix is one mul.
  P._entryFor = function(assetId, asset){
    var entry = this._byAsset[assetId];
    //Cache hit: keep the cached protos, but refresh the import scale live (config.scale can change
    //in the inspector without the asset identity changing) so the next sync/redrop picks it up.
    if(entry && entry.assetRef === asset){ entry.baseScale = (asset && asset.config && asset.config.scale) || 1; return entry; }
    if(entry) this._disposeMeshes(entry);

    var correction = new THREE.Quaternion();
    if(asset && asset.config && asset.config.upAxis === 'z')
      correction.setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2);
    var cMat = new THREE.Matrix4().makeRotationFromQuaternion(correction);

    var protos = [], minY = 0;
    if(asset && asset.scene){
      asset.scene.updateMatrixWorld(true);
      var box = new THREE.Box3().setFromObject(asset.scene);
      if(!box.isEmpty()) minY = _correctedMinY(box, correction);
      asset.scene.traverse(function(o){
        if(o.isMesh && o.geometry){
          o.updateWorldMatrix(true, false);
          protos.push({
            geometry: o.geometry,
            material: o.material,
            cl: cMat.clone().multiply(o.matrixWorld)
          });
        }
      });
    }
    entry = this._byAsset[assetId] = { assetRef: asset, protos: protos, minY: minY, meshes: [], insts: [],
                                       baseScale: (asset && asset.config && asset.config.scale) || 1 };
    return entry;
  };

  //Remove + free this entry's InstancedMeshes (NOT the shared geometry/material).
  P._disposeMeshes = function(entry){
    for(var i = 0; i < entry.meshes.length; i++){
      var im = entry.meshes[i];
      if(im.parent) im.parent.remove(im);
      if(im.dispose) im.dispose();   //frees the per-instance buffers only
    }
    entry.meshes.length = 0;
    //Deleting objects invalidates the sun cascades exactly as placing them does — otherwise
    //the shadow of a deleted tree stays on the ground until something else re-renders it.
    if(this.director && this.director.invalidateSunShadows) this.director.invalidateSunShadows();
  };

  //(Re)build the InstancedMeshes for an entry from its instance list and write their matrices.
  //Instance counts are modest here, so a clean rebuild per change keeps the bookkeeping simple.
  P._build = function(entry, insts){
    this._disposeMeshes(entry);
    entry.insts = insts;
    var n = insts.length;
    if(!n || !entry.protos.length) return;
    for(var pi = 0; pi < entry.protos.length; pi++){
      var p = entry.protos[pi];
      //Adopt the imported material into a-land's object pipeline: baked probe irradiance
      //now, and whatever a-water/a-starry-sky register later (caustics, underwater
      //absorption, aerial perspective) — all of which MUST live in the material, because
      //A-Frame has no post-processing pass to put them in. Idempotent, so re-syncing is
      //free; the material stays a real MeshStandardMaterial, keeping shadows + instancing.
      if(ALand.runtime.ObjectMaterial){
        ALand.runtime.ObjectMaterial.adopt(p.material, this.director && this.director.materialExtensions);
      }
      _foliageCutout(p.material, entry.assetRef && entry.assetRef.config);
      var im = new THREE.InstancedMesh(p.geometry, p.material, n);
      im.frustumCulled = false;
      //Placed objects are the shadow CASTERS for placed lights (terrain can't cast:
      //its heights are vertex-shader displacement the depth pass doesn't run).
      //Free while no light casts — the shadow pass only renders for shadow lights.
      im.castShadow = true;
      im.receiveShadow = true;
      im.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      for(var k = 0; k < n; k++){
        this._writeMatrix(im, k, insts[k], entry, p);
      }
      im.instanceMatrix.needsUpdate = true;
      this.group.add(im);
      entry.meshes.push(im);
    }
    //These meshes ARE the sun's shadow casters (TerrainSunCSM rasterizes them into its
    //cascades). New meshes = a stale caster list and stale cascades; say so, or a tree you
    //just planted casts nothing until the camera happens to move a cascade's worth.
    if(this.director && this.director.invalidateSunShadows) this.director.invalidateSunShadows();
  };

  //Write one instance's matrix into an InstancedMesh, honoring the transient hidden-set
  //(used by the live erase preview): hidden instances collapse to a zero matrix → invisible.
  P._writeMatrix = function(im, k, inst, entry, proto){
    if(this._hidden && this._hidden[inst.id]){ _m.makeScale(0, 0, 0); }
    else { _instanceXform(inst, this.director, entry.minY, entry.baseScale, _wx); _m.multiplyMatrices(_wx, proto.cl); }
    im.setMatrixAt(k, _m);
  };

  //Transient preview: hide a set of instance ids (map {id:1}) without rebuilding meshes, so an
  //in-progress Erase drag shows instances vanishing live. The next authoritative sync clears it.
  P.setHiddenIds = function(idMap){
    this._hidden = idMap || null;
    this.redrop();
  };

  //Shared ghost material for previews: the mesh you're about to place, drawn translucent red so
  //it reads as "not committed yet". One material for every preview mesh; built lazily.
  P._ghostMaterial = function(){
    if(!this._ghostMat){
      this._ghostMat = new THREE.MeshBasicMaterial({
        color: 0xff3b3b, transparent: true, opacity: 0.42,
        depthWrite: false, side: THREE.DoubleSide
      });
    }
    return this._ghostMat;
  };

  //Ghost-preview a flat list of instances (Place hover / Line / Path before commit), in the
  //preview subgroup so committed instances are untouched. Drawn with the translucent-red ghost
  //material (the asset's real materials are only used once placed). Replaces any prior preview.
  P.setPreviewInstances = function(list, resolveAsset){
    this.clearPreview();
    var ghost = this._ghostMaterial();
    var byAsset = {}, i;
    for(i = 0; i < list.length; i++){ var inst = list[i]; if(inst && inst.assetId) (byAsset[inst.assetId] = byAsset[inst.assetId] || []).push(inst); }
    for(var aid in byAsset){
      if(!byAsset.hasOwnProperty(aid)) continue;
      var asset = resolveAsset ? resolveAsset(aid) : null;
      if(!asset || !asset.scene) continue;
      var entry = this._entryFor(aid, asset), insts = byAsset[aid];
      for(var pi = 0; pi < entry.protos.length; pi++){
        var p = entry.protos[pi];
        var im = new THREE.InstancedMesh(p.geometry, ghost, insts.length);
        im.renderOrder = 995;
        im.frustumCulled = false; im.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        for(var k = 0; k < insts.length; k++){ _instanceXform(insts[k], this.director, entry.minY, entry.baseScale, _wx); _m.multiplyMatrices(_wx, p.cl); im.setMatrixAt(k, _m); }
        im.instanceMatrix.needsUpdate = true;
        this.previewGroup.add(im); this._previewMeshes.push(im);
      }
    }
  };
  P.clearPreview = function(){
    for(var i = 0; i < this._previewMeshes.length; i++){
      var im = this._previewMeshes[i];
      if(im.parent) im.parent.remove(im);
      if(im.dispose) im.dispose();
    }
    this._previewMeshes.length = 0;
  };

  //Reconcile the rendered instances with `plan` ([{layerId, instances}]). resolveAsset(id)
  //maps an instance's assetId to a library asset (with a parsed .scene). Instances whose
  //asset can't be resolved (e.g. not re-imported yet) are skipped.
  P.sync = function(plan, resolveAsset){
    this._hidden = null;   //an authoritative recompute supersedes any live erase preview
    this.clearPreview();   //…and any in-progress Line/Path ghost
    var byAsset = {}, i, j;
    for(i = 0; i < plan.length; i++){
      var insts = plan[i].instances || [];
      for(j = 0; j < insts.length; j++){
        var inst = insts[j];
        if(!inst || !inst.assetId) continue;
        (byAsset[inst.assetId] = byAsset[inst.assetId] || []).push(inst);
      }
    }
    //Drop assets no longer placed.
    for(var id in this._byAsset){
      if(!this._byAsset.hasOwnProperty(id)) continue;
      if(!byAsset[id]){ this._disposeMeshes(this._byAsset[id]); delete this._byAsset[id]; }
    }
    //Build/refresh each placed asset.
    for(var aid in byAsset){
      if(!byAsset.hasOwnProperty(aid)) continue;
      var asset = resolveAsset ? resolveAsset(aid) : null;
      if(!asset || !asset.scene){
        if(this._byAsset[aid]){ this._disposeMeshes(this._byAsset[aid]); delete this._byAsset[aid]; }
        continue;
      }
      this._build(this._entryFor(aid, asset), byAsset[aid]);
    }
  };

  //Pick the instance under a ray against the actual rendered MESH geometry (so a click anywhere
  //on the model hits it, not just its ground root). Returns { instance, distance } for the nearest
  //hit (distance = ray param from the camera, so the caller can reject terrain-occluded picks), or
  //null. THREE's InstancedMesh.raycast fills `instanceId`, which indexes the entry's insts list
  //(meshes are built in insts order). Committed meshes only — preview ghosts are skipped.
  P.pickInstance = function(raycaster){
    var best = null, bestDist = Infinity;
    for(var id in this._byAsset){
      if(!this._byAsset.hasOwnProperty(id)) continue;
      var entry = this._byAsset[id];
      if(!entry.meshes.length || !entry.insts.length) continue;
      var hits = raycaster.intersectObjects(entry.meshes, false);
      for(var i = 0; i < hits.length; i++){
        var h = hits[i];
        if(h.instanceId == null) continue;
        var inst = entry.insts[h.instanceId];
        if(inst && h.distance < bestDist){ bestDist = h.distance; best = inst; }
      }
    }
    return best ? { instance: best, distance: bestDist } : null;
  };

  //Recompute every instance's matrix in place (the terrain under them changed). Cheaper than
  //a full sync — no mesh rebuild, just rewrites instanceMatrix.
  P.redrop = function(){
    for(var id in this._byAsset){
      if(!this._byAsset.hasOwnProperty(id)) continue;
      var entry = this._byAsset[id], insts = entry.insts;
      for(var pi = 0; pi < entry.meshes.length; pi++){
        var im = entry.meshes[pi], p = entry.protos[pi];
        for(var k = 0; k < insts.length; k++) this._writeMatrix(im, k, insts[k], entry, p);
        im.instanceMatrix.needsUpdate = true;
      }
    }
  };
})();
