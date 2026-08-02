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

  //How far the camera must move before instances are re-sorted into LOD levels. Coverage falls
  //off as 1/distance, so a metre matters up close and is invisible far away — this is a floor on
  //how often the work happens, not a precision knob. Rotating on the spot never re-bins.
  var LOD_REBIN_M = 1.5;

  //An AABB's lowest Y and its widest horizontal extent AFTER the up-axis correction, so a Z-up
  //asset both rests on the ground correctly (minY) and reports the footprint it actually covers
  //(spanXZ). spanXZ is the square the conform quad samples: taking the WIDER of the two axes
  //means the sample square still covers the mesh at any yaw, which matters because instances are
  //rotated but the quad is sampled axis-aligned in world space.
  function _correctedBounds(box, quat){
    var min = box.min, max = box.max, lo = Infinity;
    var xlo = Infinity, xhi = -Infinity, zlo = Infinity, zhi = -Infinity;
    for(var i = 0; i < 8; i++){
      _corner.set(i & 1 ? max.x : min.x, i & 2 ? max.y : min.y, i & 4 ? max.z : min.z);
      _corner.applyQuaternion(quat);
      if(_corner.y < lo) lo = _corner.y;
      if(_corner.x < xlo) xlo = _corner.x;
      if(_corner.x > xhi) xhi = _corner.x;
      if(_corner.z < zlo) zlo = _corner.z;
      if(_corner.z > zhi) zhi = _corner.z;
    }
    var span = Math.max(xhi - xlo, zhi - zlo);
    var hi = -Infinity;
    for(i = 0; i < 8; i++){
      _corner.set(i & 1 ? max.x : min.x, i & 2 ? max.y : min.y, i & 4 ? max.z : min.z);
      _corner.applyQuaternion(quat);
      if(_corner.y > hi) hi = _corner.y;
    }
    var spanY = hi - lo;
    return { minY: isFinite(lo) ? lo : 0,
             spanXZ: isFinite(span) ? span : 0,
             spanY: isFinite(spanY) ? spanY : 0 };
  }

  //Pull the renderable prototypes out of one scene: geometry (plus a view over it that can
  //carry instanced attributes), material, and the mesh's own world matrix pre-multiplied by
  //the up-axis correction so an instance matrix is a single mul.
  function _protosOf(scene, cMat){
    var protos = [];
    if(!scene) return protos;
    scene.updateMatrixWorld(true);
    scene.traverse(function(o){
      if(o.isMesh && o.geometry){
        o.updateWorldMatrix(true, false);
        protos.push({
          geometry: o.geometry,
          //The geometry the committed InstancedMesh actually draws — a view over the same
          //buffers that can carry this level's conform attributes. Previews keep `geometry`.
          geo: _viewGeometry(o.geometry),
          material: o.material,
          cl: cMat.clone().multiply(o.matrixWorld)
        });
      }
    });
    return protos;
  }

  //A geometry that SHARES its source's vertex buffers but owns its own attribute list, so we can
  //hang per-entry instanced attributes on it without touching the asset's geometry (which the
  //ghost previews and the thumbnail renderer also draw). No vertex data is copied — the same
  //BufferAttribute objects go in, so it is the same GPU buffer.
  //
  //NEVER dispose() the result. Its attributes ARE the asset's, so disposing it would free the
  //asset's buffers out from under every other user of that mesh. Dropping the reference is the
  //whole cleanup; the wrapper object itself is a few dozen bytes.
  function _viewGeometry(src){
    if(typeof THREE === 'undefined' || !src) return src;
    var g = new THREE.BufferGeometry();
    for(var name in src.attributes){
      if(src.attributes.hasOwnProperty(name)) g.setAttribute(name, src.attributes[name]);
    }
    if(src.index) g.setIndex(src.index);
    if(src.groups && src.groups.length) g.groups = src.groups.slice();
    if(src.morphAttributes) g.morphAttributes = src.morphAttributes;
    g.morphTargetsRelative = src.morphTargetsRelative;
    g.boundingBox = src.boundingBox;
    g.boundingSphere = src.boundingSphere;
    return g;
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
  //
  //`sinkM` (the asset's ground-contact setting) buries the base that far into the ground, and it
  //is applied HERE rather than in the conform shader on purpose: the transform is what every CPU
  //consumer of an object's height reads (picking, nav boxes, light boxes, the bake), so a sunk
  //object has to be sunk for all of them, not just for the pixels.
  //The instance's ORIENTATION alone (align-to-normal · yaw · tilt), written into `out`.
  //
  //Split out of _instanceXform so the editor's transform gizmo can draw its handles in exactly
  //the frame the renderer uses. That matters because the matrix below is composed T · R · S:
  //scale is applied BEFORE rotation, i.e. in the object's LOCAL axes. A scale handle drawn on
  //the world axes would stretch a yawed object along a visibly different direction than the one
  //the arrow points down. One definition, so the two cannot disagree.
  function _instanceQuat(inst, director, out, withoutTilt){
    out.identity();
    if(inst.alignNormal && director){
      _surfaceNormal(director, inst.x, inst.z, _nrm);
      out.setFromUnitVectors(_UP, _nrm);
    }
    _yaw.setFromAxisAngle(_UP, inst.rotationY || 0);
    if(withoutTilt){ out.multiply(_yaw); return out; }
    if(inst.tiltX || inst.tiltZ){
      _eul.set(inst.tiltX || 0, 0, inst.tiltZ || 0, 'XYZ');
      _tilt.setFromEuler(_eul);
      //World space: tilt the upright object in world axes (tilt · yaw); object space: tilt in the
      //object's own frame after it has yawed (yaw · tilt).
      if(inst.tiltSpace === 'world'){ out.multiply(_tilt); out.multiply(_yaw); }
      else { out.multiply(_yaw); out.multiply(_tilt); }
    } else {
      out.multiply(_yaw);
    }
    return out;
  }
  //Static accessor for consumers outside the instancer (the editor gizmo). Allocates, so it is
  //for one-off queries — the render path keeps using the scratch-quaternion form above.
  //
  //`withoutTilt` returns align·yaw, stopping short of the tilt. The gizmo needs both, because
  //different handles live at different points in the composition:
  //  · SCALE is applied before all rotation (T·R·S), so its axes are the FULL frame align·yaw·tilt.
  //  · tiltX/tiltZ rotate within the align·yaw frame (see the object-space branch below), so a
  //    tilt ARC belongs on align·yaw — putting it on the full frame would tilt the tilt.
  ALand.runtime.ObjectInstancer.instanceQuat = function(inst, director, withoutTilt){
    return inst ? _instanceQuat(inst, director, new THREE.Quaternion(), !!withoutTilt)
                : new THREE.Quaternion();
  };

  function _instanceXform(inst, director, minY, baseScale, sinkM, out){
    var s = (inst.scale != null ? inst.scale : 1) * (baseScale || 1);
    var x = inst.x, z = inst.z;
    var gy = director.getHeightAt(x, z);
    _instanceQuat(inst, director, _q);
    //Optional per-axis stretch on top of the uniform scalar (see ObjectCompositor.applyXform).
    //Absent on almost every instance, so the common path stays a plain uniform scale.
    var sx = s, sy = s, sz = s;
    if(inst.scaleXYZ){ sx = s * inst.scaleXYZ[0]; sy = s * inst.scaleXYZ[1]; sz = s * inst.scaleXYZ[2]; }
    var yRef = (inst.yMode === 'absolute' && inst.yAbs != null) ? inst.yAbs : gy + (inst.yOffset || 0);
    //The ground drop is a VERTICAL measurement, so it follows the vertical scale — using the
    //uniform `s` here would float or bury a squashed object by however much it was squashed.
    _pos.set(x, yRef - minY * sy - (sinkM || 0), z);
    _scl.set(sx, sy, sz);
    return out.compose(_pos, _q, _scl);
  }

  //(Re)extract renderable prototypes from an asset's scene. Cached on the entry; rebuilt
  //only when the asset object identity changes (re-import). Each proto carries the mesh's
  //world matrix pre-multiplied by the up-axis correction so the instance matrix is one mul.
  P._entryFor = function(assetId, asset){
    var entry = this._byAsset[assetId];
    //Cache hit: keep the cached protos, but refresh the import scale live (config.scale can change
    //in the inspector without the asset identity changing) so the next sync/redrop picks it up.
    if(entry && entry.assetRef === asset && entry.levels.length === 1 + _liveLodCount(asset)){
      entry.baseScale = (asset && asset.config && asset.config.scale) || 1;
      entry.conform = _conformFor(asset);   //ground contact is inspector-editable too
      //Switch thresholds are edited in the inspector without the asset identity changing, so
      //refresh them here rather than forcing a full rebuild for a number.
      var cfgL = (asset && asset.config && asset.config.customLods) || [];
      for(var lx = 1; lx < entry.levels.length; lx++){
        var ce = cfgL[lx - 1];
        if(ce && typeof ce.screen === 'number' && ce.screen > 0) entry.levels[lx].screen = ce.screen;
      }
      entry._binPos = null;   //re-bin on the next tick: a threshold change moves instances
      return entry;
    }
    if(entry) this._disposeMeshes(entry);

    var correction = new THREE.Quaternion();
    if(asset && asset.config && asset.config.upAxis === 'z')
      correction.setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2);
    var cMat = new THREE.Matrix4().makeRotationFromQuaternion(correction);

    var minY = 0, spanXZ = 0, spanY = 0;
    if(asset && asset.scene){
      var box = new THREE.Box3().setFromObject(asset.scene);
      if(!box.isEmpty()){
        var b = _correctedBounds(box, correction);
        minY = b.minY; spanXZ = b.spanXZ; spanY = b.spanY;
      }
    }

    //LEVELS. Level 0 is the imported mesh; the rest are the meshes attached in the inspector,
    //already ranked most-detailed-first by the library. `screen` is the screen height (as a %
    //of the viewport) at or below which that level takes over — level 0's 100 is a fact, not a
    //setting, since it is the near field by definition.
    //
    //minY / spanXZ / spanY come from LEVEL 0 for every level, deliberately. A reduced mesh has
    //slightly different bounds, and re-deriving them per level would make an instance hop and
    //re-conform at the moment it swapped — the one thing a LOD system must never do.
    var levels = [{ protos: _protosOf(asset && asset.scene, cMat), screen: 100,
                    meshes: [], attrH: null, attrP: null, count: 0, slotInst: [] }];
    var lodScenes = (asset && asset._lodScenes) || [];
    var lodCfg = (asset && asset.config && asset.config.customLods) || [];
    for(var li = 0; li < lodScenes.length; li++){
      if(!lodScenes[li]) continue;
      var e = lodCfg[li] || {};
      levels.push({ protos: _protosOf(lodScenes[li], cMat),
                    screen: (typeof e.screen === 'number' && e.screen > 0) ? e.screen : Math.max(1, 45 >> li),
                    meshes: [], attrH: null, attrP: null, count: 0, slotInst: [] });
    }

    entry = this._byAsset[assetId] = { assetRef: asset, levels: levels,
                                       minY: minY, spanXZ: spanXZ, spanY: spanY,
                                       insts: [],
                                       baseScale: (asset && asset.config && asset.config.scale) || 1,
                                       conform: _conformFor(asset) };
    //`protos` keeps its old meaning — the base mesh — for the ghost-preview path, which never
    //wants a reduced level.
    entry.protos = levels[0].protos;
    return entry;
  };

  //How many LOD levels this asset actually has GEOMETRY for. The config can list levels whose
  //scene failed to load (a missing file on reopen), and a level with no mesh must not become a
  //level with nothing in it.
  function _liveLodCount(asset){
    var sc = (asset && asset._lodScenes) || [];
    var n = 0;
    for(var i = 0; i < sc.length; i++) if(sc[i]) n++;
    return n;
  }

  //The asset's ground-contact settings, resolved once per entry. ObjectLibrary owns the defaults
  //(one definition — four shader passes read this).
  function _conformFor(asset){
    var OL = ALand.runtime.ObjectLibrary;
    if(OL && OL.conformOf) return OL.conformOf(asset && asset.config);
    return { on: false, blendM: 0.3, sinkM: 0 };
  }

  //Remove + free this entry's InstancedMeshes (NOT the shared geometry/material).
  P._disposeMeshes = function(entry){
    for(var L = 0; L < entry.levels.length; L++){
      var lv = entry.levels[L];
      for(var i = 0; i < lv.meshes.length; i++){
        var im = lv.meshes[i];
        if(im.parent) im.parent.remove(im);
        //InstancedMesh.dispose() frees the per-instance buffers only — the conform shadow
        //materials are ours and nothing else would ever collect them.
        if(im.customDepthMaterial) im.customDepthMaterial.dispose();
        if(im.customDistanceMaterial) im.customDistanceMaterial.dispose();
        im.customDepthMaterial = im.customDistanceMaterial = undefined;
        if(im.dispose) im.dispose();
      }
      lv.meshes.length = 0;
      lv.count = 0;
      lv.slotInst.length = 0;
    }
    //Deleting objects invalidates the sun cascades exactly as placing them does — otherwise
    //the shadow of a deleted tree stays on the ground until something else re-renders it.
    if(this.director && this.director.invalidateSunShadows) this.director.invalidateSunShadows();
  };

  //(Re)build the InstancedMeshes for an entry from its instance list, one set per LOD level.
  //
  //Every level is allocated for the FULL instance count and then draws only the slots the
  //current binning filled (`InstancedMesh.count`). That trades a few MB of matrix buffer for
  //never reallocating as the camera moves — the alternative is a GPU buffer resize on every
  //re-bin, which is exactly the kind of hitch a LOD system is supposed to remove.
  P._build = function(entry, insts){
    this._disposeMeshes(entry);
    entry.insts = insts;
    var n = insts.length;
    if(!n || !entry.levels[0].protos.length) return;
    for(var L = 0; L < entry.levels.length; L++){
      var lv = entry.levels[L];
      if(!lv.protos.length) continue;
      this._ensureConformAttrs(entry, lv, n);
      for(var pi = 0; pi < lv.protos.length; pi++){
        var p = lv.protos[pi];
        //Adopt the imported material into a-land's object pipeline: baked probe irradiance
        //now, and whatever a-water/a-starry-sky register later (caustics, underwater
        //absorption, aerial perspective) — all of which MUST live in the material, because
        //A-Frame has no post-processing pass to put them in. Idempotent, so re-syncing is
        //free; the material stays a real MeshStandardMaterial, keeping shadows + instancing.
        if(ALand.runtime.ObjectMaterial){
          ALand.runtime.ObjectMaterial.adopt(p.material, this.director && this.director.materialExtensions);
        }
        _foliageCutout(p.material, entry.assetRef && entry.assetRef.config);
        if(lv.attrH){
          p.geo.setAttribute('aAlandConformH', lv.attrH);
          p.geo.setAttribute('aAlandConformP', lv.attrP);
        }
        var im = new THREE.InstancedMesh(lv.attrH ? p.geo : p.geometry, p.material, n);
        im.frustumCulled = false;
        //Placed objects are the shadow CASTERS for placed lights (terrain can't cast:
        //its heights are vertex-shader displacement the depth pass doesn't run).
        //Free while no light casts — the shadow pass only renders for shadow lights.
        im.castShadow = true;
        im.receiveShadow = true;
        //three builds its own depth material for the shadow pass and knows nothing about our
        //conform displacement, so a conformed object would cast the shadow of its unconformed
        //self. Give it ours instead (see _shadowMaterials).
        if(entry.conform.on) this._shadowMaterials(im, p.material);
        im.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        im.count = 0;                //filled by the bin below
        this.group.add(im);
        lv.meshes.push(im);
      }
    }
    entry._binPos = null;
    this._rebin(entry);
    //These meshes ARE the sun's shadow casters (TerrainSunCSM rasterizes them into its
    //cascades). New meshes = a stale caster list and stale cascades; say so, or a tree you
    //just planted casts nothing until the camera happens to move a cascade's worth.
    if(this.director && this.director.invalidateSunShadows) this.director.invalidateSunShadows();
  };

  //--- LOD binning -------------------------------------------------------------------------
  //How much of the viewport's HEIGHT this instance covers, as a percentage. `k` folds in the
  //camera's field of view (1 / (2·tan(fov/2))), so the same threshold means the same apparent
  //size whether you are looking through a 50 mm lens or a wide angle.
  //
  //Screen coverage rather than raw distance because that is the thing the user is actually
  //setting: a sequoia and a grass tuft 40 m away are not the same number of pixels, and a
  //single distance would either keep the tuft at full detail or drop the tree to a billboard.
  //Both degenerate cases answer "big", and deliberately so: an unmeasured or flat asset (a
  //decal, a ground patch, an asset whose bounds never resolved) has no honest coverage, and the
  //safe way to be wrong is at FULL detail. Answering 0 would demote every such object to its
  //impostor at every distance — visibly broken, and hard to trace back to a missing bbox.
  function _coverage(worldHeightM, dist, k){
    if(!(worldHeightM > 0)) return 1e9;
    if(!(dist > 0.01)) return 1e9;                 //standing inside it is the near field, by definition
    return (worldHeightM / dist) * k * 100;
  }

  //Which level draws at this coverage. Levels are ordered most-detailed-first with DESCENDING
  //thresholds, so the answer is the last one whose threshold still covers it — and the walk
  //stops at the first that doesn't, since nothing further down can qualify either.
  //A level with no geometry (a file that failed to reload) is not a candidate, and it also ends
  //the walk: promoting past a hole would silently skip a level the user configured.
  function _pickLevel(levels, cov){
    var lvl = 0;
    for(var t = 1; t < levels.length; t++){
      if(levels[t].protos && levels[t].protos.length && cov <= levels[t].screen) lvl = t; else break;
    }
    return lvl;
  }

  //Sort every instance into the level it should draw at, and write its matrix (and conform
  //quad) into that level's next free slot. One pass over the instances, and the per-instance
  //transform — the expensive part, since it samples the terrain — is computed ONCE and reused
  //across the level's prototypes rather than recomputed per mesh.
  //
  //Screen coverage is the metric, not raw distance: a sequoia and a grass tuft at the same
  //distance are not the same amount of pixels, and the inspector's thresholds are in % of
  //viewport height, so this is the number the user is actually setting.
  P._rebin = function(entry, camPos, covK){
    var levels = entry.levels, insts = entry.insts, L, lv;
    for(L = 0; L < levels.length; L++){ levels[L].count = 0; levels[L].slotInst.length = 0; }
    if(!insts.length) { this._applyCounts(entry); return; }

    var multi = levels.length > 1 && camPos;
    var k = (typeof covK === 'number' && covK > 0) ? covK : 1;
    for(var i = 0; i < insts.length; i++){
      var inst = insts[i];
      //A hidden instance (the live erase preview) simply takes no slot — cheaper than the old
      //zero-scale matrix, and it keeps the slot→instance map honest for picking.
      if(this._hidden && this._hidden[inst.id]) continue;
      var s = (inst.scale != null ? inst.scale : 1) * (entry.baseScale || 1);
      //Per-axis stretch (inst.scaleXYZ) makes "how big is this" ambiguous, and the two callers
      //below want different answers. LOD binning is about apparent HEIGHT (spanY), so it takes
      //the vertical factor; the conform footprint is a ground QUAD (spanXZ), so it takes the
      //larger horizontal one. Using the uniform scalar for both would under-LOD a stretched
      //object and under-cover a widened one.
      var sY = s, sXZ = s;
      if(inst.scaleXYZ){
        sY = s * inst.scaleXYZ[1];
        sXZ = s * Math.max(inst.scaleXYZ[0], inst.scaleXYZ[2]);
      }
      _instanceXform(inst, this.director, entry.minY, entry.baseScale, entry.conform.sinkM, _wx);

      var lvl = 0;
      if(multi){
        var dx = _wx.elements[12] - camPos.x, dy = _wx.elements[13] - camPos.y, dz = _wx.elements[14] - camPos.z;
        lvl = _pickLevel(levels, _coverage(entry.spanY * sY, Math.sqrt(dx * dx + dy * dy + dz * dz), k));
      }
      lv = levels[lvl];
      if(!lv.meshes.length) lv = levels[0];
      var slot = lv.count++;
      lv.slotInst.push(inst);
      for(var pi = 0; pi < lv.meshes.length; pi++){
        _m.multiplyMatrices(_wx, lv.protos[pi].cl);
        lv.meshes[pi].setMatrixAt(slot, _m);
      }
      if(lv.attrH) this._writeConformAt(entry, lv, slot, inst, sXZ);
    }
    this._applyCounts(entry);
    entry._binPos = camPos ? { x: camPos.x, y: camPos.y, z: camPos.z } : null;
    entry._binK = k;
  };

  //Publish the bin: each level draws exactly the slots it filled.
  P._applyCounts = function(entry){
    for(var L = 0; L < entry.levels.length; L++){
      var lv = entry.levels[L];
      for(var i = 0; i < lv.meshes.length; i++){
        var im = lv.meshes[i];
        im.count = lv.count;
        im.instanceMatrix.needsUpdate = true;
      }
      if(lv.attrH){ lv.attrH.needsUpdate = true; lv.attrP.needsUpdate = true; }
    }
  };

  //Per-frame entry point (TerrainDirector.tick). Cheap to call always: it returns immediately
  //unless something actually has levels to swap between, and then only re-bins once the camera
  //has moved far enough to change anyone's answer — coverage depends on DISTANCE, so turning
  //on the spot cannot restratify anything.
  P.tickLod = function(camPos, camera){
    if(!camPos) return;
    var k = 1;
    if(camera && camera.isPerspectiveCamera && camera.fov) k = 1 / (2 * Math.tan(camera.fov * Math.PI / 360));
    for(var id in this._byAsset){
      if(!this._byAsset.hasOwnProperty(id)) continue;
      var entry = this._byAsset[id];
      if(entry.levels.length < 2 || !entry.insts.length) continue;
      var prev = entry._binPos;
      if(prev){
        var dx = camPos.x - prev.x, dy = camPos.y - prev.y, dz = camPos.z - prev.z;
        if(dx * dx + dy * dy + dz * dz < LOD_REBIN_M * LOD_REBIN_M) continue;
      }
      this._rebin(entry, camPos, k);
      //The caster SET is the same objects, but which mesh each draws with just changed.
      if(this.director && this.director.invalidateSunShadowMaps) this.director.invalidateSunShadowMaps();
    }
  };

  //--- terrain conform ---------------------------------------------------------------------
  //An object that conforms carries, per instance, the terrain height at the four corners of the
  //square its footprint covers — relative to the ground under its own origin, which is the height
  //its transform already dropped it to. The vertex shader bilinearly interpolates those four
  //numbers at each vertex's world XZ and fades the result out over `blendM` metres above the mesh
  //base, so the bottom of a grass tuft welds to a slope while its tips keep their silhouette.
  //
  //Four numbers rather than a height texture because there is no global terrain height texture to
  //sample — height lives in per-patch CDLOD tiles bound one patch at a time — and because a plane
  //through four corners is already more than a 30 cm tuft can tell apart.
  //
  //PER LEVEL, not per entry: an instance occupies a different slot in each level's buffer, so the
  //attributes are packed alongside the matrices during the bin. The attribute pair IS shared by
  //every prototype mesh within a level — the data is per instance, not per mesh.
  P._ensureConformAttrs = function(entry, lv, n){
    if(!entry.conform.on || !(entry.spanXZ > 0) || typeof THREE === 'undefined'){
      lv.attrH = lv.attrP = null;
      return;
    }
    if(!lv.attrH || lv.attrH.count < n){
      lv.attrH = new THREE.InstancedBufferAttribute(new Float32Array(n * 4), 4);
      lv.attrP = new THREE.InstancedBufferAttribute(new Float32Array(n * 4), 4);
      lv.attrH.setUsage(THREE.DynamicDrawUsage);
      lv.attrP.setUsage(THREE.DynamicDrawUsage);
    }
  };

  //Sample one instance's conform quad into a level's buffers at `slot`. `s` is the already
  //resolved instance scale (instance scale x the asset's import scale).
  P._writeConformAt = function(entry, lv, slot, inst, s){
    var d = this.director, H = lv.attrH.array, Pa = lv.attrP.array, o = slot * 4;
    var blendM = entry.conform.blendM;
    //An absolute-Y instance deliberately ignores the ground (it was parked mid-air off a
    //cliff), so bending it toward terrain it isn't standing on would be wrong.
    var on = (inst && inst.yMode !== 'absolute') ? 1 : 0;
    var span = entry.spanXZ * s;
    if(!on || !(span > 0)){
      H[o] = H[o + 1] = H[o + 2] = H[o + 3] = 0;
      Pa[o] = 0; Pa[o + 1] = 1; Pa[o + 2] = blendM; Pa[o + 3] = 0;
      return;
    }
    var h = span * 0.5, x = inst.x, z = inst.z;
    var gy = d.getHeightAt(x, z);
    //Corner order matches the shader's bilinear: (-x,-z) (+x,-z) (-x,+z) (+x,+z).
    H[o]     = d.getHeightAt(x - h, z - h) - gy;
    H[o + 1] = d.getHeightAt(x + h, z - h) - gy;
    H[o + 2] = d.getHeightAt(x - h, z + h) - gy;
    H[o + 3] = d.getHeightAt(x + h, z + h) - gy;
    Pa[o]     = 1;                    //on
    Pa[o + 1] = span;                 //world metres the quad spans
    Pa[o + 2] = blendM;               //metres above the base over which conform fades out
    Pa[o + 3] = entry.minY * s;       //base offset: baseY = instanceMatrix[3].y + this
  };

  //The shadow-pass twins of a conformed object's material. three would otherwise build its own
  //depth material, which knows nothing about our vertex displacement — the object would move and
  //its shadow would not. Its internal builder also copies map/alphaMap/alphaTest across for us,
  //and a custom material bypasses that entirely: forget it and every foliage asset goes back to
  //casting a solid crate, which is the exact bug _foliageCutout exists to fix.
  P._shadowMaterials = function(im, src){
    var m = Array.isArray(src) ? src[0] : src;
    if(!m) return;
    var OM = ALand.runtime.ObjectMaterial;
    var cut = {
      alphaMap: m.alphaMap || null,
      map: m.alphaMap ? null : (m.map || null),   //three reads alphaMap's GREEN, map's ALPHA
      alphaTest: m.alphaTest || 0,
      side: m.side
    };
    var depth = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
    var dist = new THREE.MeshDistanceMaterial();
    var mats = [depth, dist];
    for(var i = 0; i < mats.length; i++){
      var dm = mats[i];
      dm.alphaMap = cut.alphaMap; dm.map = cut.map; dm.alphaTest = cut.alphaTest;
      dm.side = cut.side;
      if(OM && OM.attachConform) OM.attachConform(dm);
    }
    im.customDepthMaterial = depth;
    im.customDistanceMaterial = dist;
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
        for(var k = 0; k < insts.length; k++){ _instanceXform(insts[k], this.director, entry.minY, entry.baseScale, entry.conform.sinkM, _wx); _m.multiplyMatrices(_wx, p.cl); im.setMatrixAt(k, _m); }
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
  //null. Committed meshes only — preview ghosts are skipped.
  //
  //THREE's InstancedMesh.raycast fills `instanceId`, which indexes THAT LEVEL'S buffer — not the
  //entry's instance list, since binning packs each level's slots independently and skips hidden
  //instances entirely. `slotInst` is the map back, maintained by the bin.
  P.pickInstance = function(raycaster){
    var best = null, bestDist = Infinity;
    for(var id in this._byAsset){
      if(!this._byAsset.hasOwnProperty(id)) continue;
      var entry = this._byAsset[id];
      if(!entry.insts.length) continue;
      for(var L = 0; L < entry.levels.length; L++){
        var lv = entry.levels[L];
        if(!lv.meshes.length || !lv.count) continue;
        var hits = raycaster.intersectObjects(lv.meshes, false);
        for(var i = 0; i < hits.length; i++){
          var h = hits[i];
          if(h.instanceId == null) continue;
          var inst = lv.slotInst[h.instanceId];
          if(inst && h.distance < bestDist){ bestDist = h.distance; best = inst; }
        }
      }
    }
    return best ? { instance: best, distance: bestDist } : null;
  };

  //Recompute every instance's matrix in place (the terrain under them changed). Cheaper than
  //a full sync — no mesh rebuild, just a re-bin, which rewrites the matrices and the conform
  //quads sampled from the ground that just moved.
  P.redrop = function(){
    for(var id in this._byAsset){
      if(!this._byAsset.hasOwnProperty(id)) continue;
      var entry = this._byAsset[id];
      if(!entry.levels[0].meshes.length) continue;
      //Keep the camera the last bin used: a re-drop is about the GROUND changing, not the
      //viewer, so instances must not jump levels underneath a sculpt.
      this._rebin(entry, entry._binPos, entry._binK);
    }
    //A re-drop moves every caster — sculpt a hill under a wood and each tree rides up with it.
    //The sun cascades only re-render when something says they are stale (TerrainSunCSM tracks
    //sun movement, camera texel crossings, and caster-set changes — none of which this is), so
    //without this the trees move and their shadows stay behind on the old ground. The caster
    //LIST is untouched, hence the lighter signal.
    if(this.director && this.director.invalidateSunShadowMaps) this.director.invalidateSunShadowMaps();
  };
  //Pure, so the level policy can be driven from Node without a GL context. These ARE the
  //functions the binner calls — not a reimplementation of them.
  ALand.runtime.ObjectInstancer.coverage = _coverage;
  ALand.runtime.ObjectInstancer.pickLevel = _pickLevel;
})();
