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
  //
  //`dropped` (optional) counts what this scene contained that will NOT be drawn, so the caller
  //can say so once. Two kinds, and neither is a bug to fix here:
  //  · Line / LineSegments / Points / Sprite — there is no instanced line primitive, and drawing
  //    them one-per-instance would put back exactly the per-object draw call explosion this
  //    class exists to avoid. FBXLoader emits Line for NURBS curves; OBJLoader emits Line and
  //    Points for `l` and `p` records. They show up in the inspector preview (which draws the
  //    scene directly) and then vanish on placement, which is baffling unless it is stated.
  //  · Geometry with no vertices — costs a bind and a draw and contributes nothing.
  function _protosOf(scene, cMat, dropped){
    var protos = [];
    if(!scene) return protos;
    scene.updateMatrixWorld(true);
    scene.traverse(function(o){
      if(o.isMesh && o.geometry){
        var pos = o.geometry.attributes && o.geometry.attributes.position;
        if(!pos || !pos.count){ if(dropped) dropped.empty++; return; }
        o.updateWorldMatrix(true, false);
        protos.push({
          geometry: o.geometry,
          //The geometry the committed InstancedMesh actually draws — a view over the same
          //buffers that can carry this level's conform attributes. Previews keep `geometry`.
          geo: _viewGeometry(o.geometry),
          material: o.material,
          cl: cMat.clone().multiply(o.matrixWorld)
        });
      } else if(dropped && (o.isLine || o.isPoints || o.isSprite)){
        dropped.curves++;
      }
    });
    return protos;
  }

  //Say once, per asset, what the instancer is not going to draw. Latched on the asset's config
  //so a scatter stroke of 20 000 tufts does not file 20 000 identical lines.
  function _warnDropped(asset, dropped){
    if(!asset || typeof console === 'undefined' || !console.warn) return;
    var cfg = asset.config || (asset.config = {});
    var name = asset.name || asset.id || 'asset';
    if(dropped.curves && !cfg._warnedCurves){
      cfg._warnedCurves = true;
      console.warn('[a-land] ' + name + ': ' + dropped.curves + ' Line/Points object(s) are not ' +
        'rendered by the object instancer (there is no instanced line primitive). They appear in ' +
        'the inspector preview but not in the scene — convert them to meshes in your DCC tool if ' +
        'they are meant to be visible.');
    }
    if(dropped.empty && !cfg._warnedEmpty){
      cfg._warnedEmpty = true;
      console.warn('[a-land] ' + name + ': ' + dropped.empty + ' mesh(es) have no vertices and ' +
        'were skipped.');
    }
    //A SkinnedMesh is drawn through an InstancedMesh, so three never defines USE_SKINNING and
    //the instance renders at BIND POSE. That is the right call for static scenery — a rigged
    //tree placed 500 times must not run 500 skinning passes — but it has to be said, or the
    //model simply looks wrong (collapsed, or splayed at the origin) with nothing pointing at why.
    if(asset.skinned && !cfg._warnedSkinned){
      cfg._warnedSkinned = true;
      console.warn('[a-land] ' + name + ' is a skinned mesh; placed instances draw at BIND POSE ' +
        '(instanced meshes are not skinned). Export it posed if the bind pose is not what you want.');
    }
  }

  //A geometry that SHARES its source's vertex buffers but owns its own attribute list, so we can
  //hang per-entry instanced attributes on it without touching the asset's geometry (which the
  //ghost previews and the thumbnail renderer also draw). No vertex data is copied.
  //
  //ONE definition, in ObjectLibrary, because explodeMultiMaterial needs exactly the same wrapper
  //(with a sliced index) and two copies of "share the buffers but not the attribute list" would
  //be two places to forget morphTargetsRelative. See ObjectLibrary.viewGeometry for the
  //never-dispose warning that goes with it.
  function _viewGeometry(src){
    var OL = ALand.runtime.ObjectLibrary;
    return (OL && OL.viewGeometry) ? OL.viewGeometry(src) : src;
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
  //
  //The state itself is ObjectMaterial.applyCutout's, NOT this function's. This path and the
  //import-time autoCutout used to write slightly different states — this one set `shadowSide`
  //but left `side` alone, so a foliage asset that only reached cutout here kept single-sided
  //cards and lost half its blades the moment it was placed. One definition, so they cannot
  //drift apart again.
  function _foliageCutout(material, cfg){
    if(Array.isArray(material)){
      for(var i = 0; i < material.length; i++) _foliageCutout(material[i], cfg);
      return;
    }
    var m = material;
    if(!m) return;
    var OM = ALand.runtime.ObjectMaterial;
    if(m.userData && m.userData._alandCutout){
      //ALREADY A CUTOUT — but the EDGE has to be re-read. A material can reach cutout state at
      //import (or at an earlier placement) and only afterwards have the asset's Antialiased/Hard
      //setting changed; without this the two entry points disagree again, which is the one thing
      //this function exists to prevent.
      //
      //THIS RUNS FIRST, BEFORE THE MIPS. The edge selects which coverage the chain conserves, and
      //the chain is latched on the texture — build it against the stale edge and the latch keeps
      //it, so a hard→coverage flip would leave the mask aiming at a target the shader no longer
      //reads and the foliage would still thin out at distance.
      var want = ALand.runtime.ObjectLibrary.alphaOf(cfg).alphaEdge !== 'hard';
      if(!!m.alphaToCoverage !== want){ m.alphaToCoverage = want; m.needsUpdate = true; }
      //The coverage-preserving mip chain may still be missing. An FBX's images land after parse()
      //returns, and a map assigned by hand in the Materials tab lands later still, so the texture
      //can decode long after the material reached cutout state. Without this, the leaves cut
      //correctly up close and dissolve at distance and at any oblique angle, which is the "the
      //leaves pop in when I turn the camera" report.
      if(OM && OM.ensureCutoutMips) OM.ensureCutoutMips(m);
      return;
    }
    var policy = ALand.runtime.ObjectLibrary.alphaOf(cfg);
    //The user's explicit "this alpha is translucency / is junk" wins over everything below.
    if(policy.mode === 'blend' || policy.mode === 'opaque') return;
    //'cutout' is the override for a mask the import-time histogram could not see; 'auto' still
    //requires the asset to have declared itself foliage, which is what it has always required.
    if(policy.mode !== 'cutout' && ALand.runtime.ObjectLibrary.occlusionOf(cfg) !== 'foliage') return;
    //Auto needs a POSITIVE SIGN that the alpha is meant to be read (a dedicated alphaMap, or a
    //diffuse map on a material the exporter already flagged transparent). Forced cutout needs
    //only a texture to read it from — that is the whole point of the override.
    if(policy.mode === 'cutout'){
      if(!m.alphaMap && !m.map) return;
    } else if(!m.alphaMap && !(m.map && m.transparent) && !(m.alphaTest > 0)) return;
    var at = (m.alphaTest > 0) ? m.alphaTest : policy.alphaTest;
    if(OM && OM.applyCutout) OM.applyCutout(m, at, policy.alphaEdge !== 'hard');
  }

  //Upload only the slice of a buffer that actually changed. `needsUpdate` alone re-uploads the
  //WHOLE attribute — and these buffers are allocated at capacity, not at the count being drawn,
  //so an append of twenty grass tufts would otherwise push the entire stroke to the GPU again.
  //
  //addUpdateRange arrived in three r159; A-Frame 1.7.0 ships r173, but dist/ can be pinned to
  //whatever a consumer already had, so both spellings are here and the last resort is simply the
  //old full upload — correct, just not cheap.
  function _markRange(attr, offset, count){
    if(!attr) return;
    if(attr.clearUpdateRanges && attr.addUpdateRange){
      attr.clearUpdateRanges();
      attr.addUpdateRange(offset, count);
    } else if(attr.updateRange){
      attr.updateRange.offset = offset;
      attr.updateRange.count = count;
    }
    attr.needsUpdate = true;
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
    var dropped = { curves: 0, empty: 0 };
    var levels = [{ protos: _protosOf(asset && asset.scene, cMat, dropped), screen: 100,
                    meshes: [], attrH: null, attrP: null, count: 0, slotInst: [] }];
    var lodScenes = (asset && asset._lodScenes) || [];
    var lodCfg = (asset && asset.config && asset.config.customLods) || [];
    for(var li = 0; li < lodScenes.length; li++){
      if(!lodScenes[li]) continue;
      var e = lodCfg[li] || {};
      levels.push({ protos: _protosOf(lodScenes[li], cMat, dropped),
                    screen: (typeof e.screen === 'number' && e.screen > 0) ? e.screen : Math.max(1, 45 >> li),
                    meshes: [], attrH: null, attrP: null, count: 0, slotInst: [] });
    }
    _warnDropped(asset, dropped);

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
    entry.meshCap = 0;   //no buffers left to reuse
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
  //
  //REUSE WHEN THE SHAPE HAS NOT CHANGED. Placing one tree in a wood of five thousand used to
  //dispose every InstancedMesh in the asset, reallocate every buffer at the new count, re-adopt
  //every material, and then tell the sun its entire caster list was stale — which costs a
  //ShaderMaterial per caster mesh and a full cascade re-render. Editing is a stream of
  //single-instance ops, so that ran on essentially every frame of a placement drag.
  //
  //Capacity therefore grows with HEADROOM and in power-of-two steps, so a stroke of individual
  //placements reallocates a handful of times rather than once per op. When the buffers already
  //fit and the prototype set is unchanged, this degrades to "point at the new list, refresh the
  //transforms that moved, repack" — and the caster SET is untouched, so the sun only needs the
  //lighter of its two signals.
  P._build = function(entry, insts){
    var n = insts.length;
    var reuse = this._canReuse(entry, n);
    if(!reuse) this._disposeMeshes(entry);
    entry.insts = insts;
    if(!n || !entry.levels[0].protos.length) return;

    if(reuse){
      entry._binPos = null;
      this._refreshTransforms(entry);
      _stampCasterHeight(entry);
      this._rebin(entry);
      //Same meshes, same list of casters — only where they are and how many of them draw.
      if(this.director && this.director.invalidateSunShadowMaps) this.director.invalidateSunShadowMaps();
      return;
    }

    var cap = _meshCapacity(n);
    for(var L = 0; L < entry.levels.length; L++){
      var lv = entry.levels[L];
      if(!lv.protos.length) continue;
      this._ensureConformAttrs(entry, lv, cap);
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
        var im = new THREE.InstancedMesh(lv.attrH ? p.geo : p.geometry, p.material, cap);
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
        //How tall this asset stands, so TerrainSunCSM can size its depth slab without running
        //Box3.setFromObject over us — which decomposes every instance matrix in the buffer.
        im.userData._alandCasterHeight = entry.spanY * (entry._maxScale || 1);
        this.group.add(im);
        lv.meshes.push(im);
      }
    }
    entry.meshCap = cap;
    entry._binPos = null;
    this._refreshTransforms(entry);
    //The pad is only known after the transforms are refreshed, and the caster height above was
    //stamped before it. Restate it now that the tallest instance is actually known.
    _stampCasterHeight(entry);
    this._rebin(entry);
    //These meshes ARE the sun's shadow casters (TerrainSunCSM rasterizes them into its
    //cascades). New meshes = a stale caster list and stale cascades; say so, or a tree you
    //just planted casts nothing until the camera happens to move a cascade's worth.
    if(this.director && this.director.invalidateSunShadows) this.director.invalidateSunShadows();
  };

  //Can this entry's existing meshes take `n` instances as they stand? Everything about the DRAW
  //has to be unchanged — one mesh per prototype at every level, and enough room — because the
  //cheap path skips material adoption and attribute binding entirely.
  P._canReuse = function(entry, n){
    if(!n || !entry.meshCap || entry.meshCap < n) return false;
    if(!entry.levels[0].meshes.length) return false;
    for(var L = 0; L < entry.levels.length; L++){
      var lv = entry.levels[L];
      if(lv.meshes.length !== lv.protos.length) return false;
      //Ground contact is an inspector toggle, and _entryFor refreshes `conform` on a cache hit
      //without rebuilding anything. Turning it ON needs the instanced attributes created and
      //bound to the geometry; turning it OFF needs the meshes rebuilt against the plain geometry,
      //or they keep drawing through the conform attribute set with whatever was last in it.
      //Neither is something the cheap path does, so hand those back to the full build.
      if(!lv.protos.length) continue;
      var wantsConform = entry.conform.on && entry.spanXZ > 0;
      if(!!lv.attrH !== !!wantsConform) return false;
    }
    return true;
  };

  //The entry-level numbers that feed every instance's transform. They live on the ASSET, not on
  //the instance records, so a change to any of them moves every object without touching a single
  //record — and _xformEqual, which only ever looks at records, would report the whole cache clean.
  //Import scale and sink are both inspector sliders, so this is not a theoretical case.
  function _paramSig(entry){
    var c = entry.conform;
    return entry.baseScale + '|' + entry.minY + '|' + entry.spanXZ + '|' + entry.spanY + '|' +
           (c.on ? 1 : 0) + '|' + c.blendM + '|' + c.sinkM;
  }

  //Buffer size for `n` instances, with headroom. Power-of-two steps above a floor, so a stroke
  //of single placements crosses a boundary a handful of times instead of reallocating per op.
  function _meshCapacity(n){
    var cap = 64;
    while(cap < n) cap *= 2;
    return cap;
  }
  ALand.runtime.ObjectInstancer.meshCapacity = _meshCapacity;

  function _stampCasterHeight(entry){
    var h = entry.spanY * (entry._maxScale || 1);
    for(var L = 0; L < entry.levels.length; L++){
      var ms = entry.levels[L].meshes;
      for(var i = 0; i < ms.length; i++) ms[i].userData._alandCasterHeight = h;
    }
  }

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

  //--- culling ------------------------------------------------------------------------------
  //IS THIS INSTANCE WORTH DRAWING? Placed objects had no culling of any kind: `frustumCulled` is
  //deliberately false on every InstancedMesh (an InstancedMesh's own bounds cover the whole
  //scattered field, so three's test would answer "yes" for all of them anyway and cost a bounds
  //recompute to do it). LOD binning only ever swapped WHICH mesh drew, never dropped an instance.
  //So a hillside of grass rasterized in full, every frame, whichever way the camera faced — and
  //again into each of the sun's three shadow cascades.
  //
  //THE PAD IS THE WHOLE DESIGN. These meshes are also the sun's shadow casters, and `count` is
  //shared between the camera pass and the cascade pass — so culling to the camera frustum alone
  //would make off-screen trees stop casting shadows INTO the view, which is far more obvious than
  //the cost it saves. Widening the frustum by the caster's own shadow reach fixes it with the
  //right shape: grass a third of a metre tall pads by about a metre and gets essentially full
  //culling — which is exactly where the instance counts are — while a twenty-metre tree pads by
  //the clamp and barely culls, which is fine, because scenes have few of those.
  //
  //`planes` is a flat [nx,ny,nz,d]×6 array so this stays free of THREE and Node-testable; the
  //convention is three's own, where a point is inside when nx·x + ny·y + nz·z + d >= 0.
  function _instanceVisible(planes, cx, cy, cz, r, pad, maxDist2, camX, camY, camZ){
    var dx = cx - camX, dy = cy - camY, dz = cz - camZ;
    var d2 = dx * dx + dy * dy + dz * dz;
    //Distance first: it is two multiplies and it is the test that fires most often on a big field.
    //A caster past the farthest cascade contributes to nothing, shadow or otherwise.
    if(maxDist2 > 0 && d2 > maxDist2) return false;
    if(!planes) return true;
    var reach = r + pad;
    for(var i = 0; i < 6; i++){
      var o = i * 4;
      if(planes[o] * cx + planes[o + 1] * cy + planes[o + 2] * cz + planes[o + 3] < -reach) return false;
    }
    return true;
  }

  //How far this asset's shadow can reach past its own footprint, in metres — the amount the
  //frustum is widened by before culling its instances (see _instanceVisible). Derived from the
  //TALLEST instance in the entry, because one oversized scaled-up copy has to stay a caster too.
  //
  //Factor 3 is a sun about 18° above the horizon: lower than that and a-land's own horizon map
  //has already put the whole area in terrain shadow, so a missing object shadow is invisible.
  //The clamp stops a genuinely huge asset from disabling culling for the entire world.
  var SHADOW_REACH_FACTOR = 3;
  var SHADOW_REACH_CLAMP = 60;
  function _shadowPad(entry){
    var h = entry.spanY * (entry._maxScale || 1);
    if(!(h > 0)) return 0;
    var p = h * SHADOW_REACH_FACTOR;
    return p > SHADOW_REACH_CLAMP ? SHADOW_REACH_CLAMP : p;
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

  //--- the transform cache -----------------------------------------------------------------
  //THE SPLIT THAT MAKES EVERYTHING ELSE AFFORDABLE. `_rebin` used to do two unrelated jobs in one
  //pass: WORK OUT where each instance is (which samples the terrain — one getHeightAt for the
  //ground drop, four more if the instance aligns to the surface normal, five more for the conform
  //quad, so six to ten per instance) and PACK those answers into the level buffers.
  //
  //Only the first depends on the ground. The second depends on the camera. They were run together
  //because they used to be triggered together, but they are not: hiding an instance under the
  //erase brush, swapping LOD levels as you walk, and (below) culling as you turn all need a repack
  //and none of them move anything. Sampling the terrain 150 000 times because the camera rotated
  //two degrees is the whole reason this got slow.
  //
  //So the positions live here, in flat typed arrays indexed by position in `entry.insts`, and are
  //recomputed only for instances that actually changed. A repack is then a memcpy.
  function _ensureXformCache(entry, n){
    if(entry.xfCap >= n && entry.xf) return;
    var cap = Math.max(n, 64);
    var xf = new Float32Array(cap * 16), sph = new Float32Array(cap * 4), hgt = new Float32Array(cap);
    var cq = new Float32Array(cap * 8);
    if(entry.xf){
      xf.set(entry.xf); sph.set(entry.sph); hgt.set(entry.hgt); cq.set(entry.cq);
    }
    entry.xf = xf; entry.sph = sph; entry.hgt = hgt; entry.cq = cq;
    entry.xfCap = cap;
    if(!entry._xfSrc) entry._xfSrc = [];
  }

  //Do these two records place their object in the same spot, at the same size, facing the same
  //way? FIELD comparison, never object identity — ObjectCompositor.applyXform returns a FRESH
  //CLONE of every affected instance on every fold, so identity would mark an entire layer dirty
  //the moment it carried one xform op, which is exactly the case (a gizmo drag) that most needs
  //to stay cheap.
  function _xformEqual(a, b){
    if(!a || !b) return false;
    if(a === b) return true;
    if(a.x !== b.x || a.z !== b.z) return false;
    if((a.scale != null ? a.scale : 1) !== (b.scale != null ? b.scale : 1)) return false;
    if((a.rotationY || 0) !== (b.rotationY || 0)) return false;
    if((a.tiltX || 0) !== (b.tiltX || 0) || (a.tiltZ || 0) !== (b.tiltZ || 0)) return false;
    if(a.tiltSpace !== b.tiltSpace) return false;
    if(!a.alignNormal !== !b.alignNormal) return false;
    if(a.yMode !== b.yMode) return false;
    if((a.yOffset || 0) !== (b.yOffset || 0)) return false;
    if((a.yAbs || 0) !== (b.yAbs || 0)) return false;
    var ma = a.scaleXYZ, mb = b.scaleXYZ;
    if(!ma !== !mb) return false;
    if(ma && (ma[0] !== mb[0] || ma[1] !== mb[1] || ma[2] !== mb[2])) return false;
    return true;
  }

  //Recompute the cached world transform of every instance whose record has changed. This is the
  //ONLY place that touches the terrain. `force` throws the whole cache away first, which is what
  //a re-drop wants: the records did not change, the GROUND did.
  P._refreshTransforms = function(entry, force){
    var insts = entry.insts, n = insts.length;
    _ensureXformCache(entry, n);
    //An asset-level change (import scale, sink, conform band) moves every instance without
    //altering any record, so the per-record comparison below would find nothing to do.
    var sig = _paramSig(entry);
    if(entry._paramSig !== sig){ entry._paramSig = sig; force = true; }
    if(force) entry._xfSrc.length = 0;
    var src = entry._xfSrc, xf = entry.xf, sph = entry.sph, hgt = entry.hgt;
    //Recomputed from scratch, not accumulated: an instance that WAS the tallest can be scaled
    //back down or deleted, and a shadow pad that only ever grows would quietly stop culling.
    var maxS = 0;
    for(var i = 0; i < n; i++){
      var inst = insts[i];
      var vs = (inst.scale != null ? inst.scale : 1) * (entry.baseScale || 1) *
               ((inst.scaleXYZ && inst.scaleXYZ[1]) || 1);
      if(vs > maxS) maxS = vs;
      if(_xformEqual(src[i], inst)) continue;
      src[i] = inst;

      var s = (inst.scale != null ? inst.scale : 1) * (entry.baseScale || 1);
      //Per-axis stretch (inst.scaleXYZ) makes "how big is this" ambiguous, and the readers below
      //want different answers. LOD binning is about apparent HEIGHT (spanY), so it takes the
      //vertical factor; the conform footprint is a ground QUAD (spanXZ), so it takes the larger
      //horizontal one. Using the uniform scalar for both would under-LOD a stretched object and
      //under-cover a widened one.
      var sY = s, sXZ = s;
      if(inst.scaleXYZ){
        sY = s * inst.scaleXYZ[1];
        sXZ = s * Math.max(inst.scaleXYZ[0], inst.scaleXYZ[2]);
      }
      _instanceXform(inst, this.director, entry.minY, entry.baseScale, entry.conform.sinkM, _wx);
      _wx.toArray(xf, i * 16);

      //A world bounding sphere, for LOD distance and for culling. The footprint is a spanXZ-sided
      //square in world space (spanXZ is already the WIDER horizontal extent, so it covers the mesh
      //at any yaw), hence the half-diagonal rather than the half-width.
      var hY = entry.spanY * sY;
      var baseY = _wx.elements[13] + entry.minY * sY;
      var halfXZ = entry.spanXZ * sXZ * 0.70710678;   //(span/2)·√2
      sph[i * 4]     = _wx.elements[12];
      sph[i * 4 + 1] = baseY + hY * 0.5;
      sph[i * 4 + 2] = _wx.elements[14];
      sph[i * 4 + 3] = Math.sqrt(halfXZ * halfXZ + hY * hY * 0.25);
      hgt[i] = hY;

      if(entry.conform.on) this._writeConformCache(entry, i, inst, sXZ);
    }
    if(src.length > n) src.length = n;
    entry._maxScale = maxS || 1;
  };

  //--- LOD binning + packing ---------------------------------------------------------------
  //Sort every instance into the level it should draw at and copy its cached matrix (and conform
  //quad) into that level's next free slot. NO terrain sampling and no matrix composition happens
  //here any more — see _refreshTransforms. What is left is one 4×4 multiply per prototype and a
  //pair of memcpys, so a repack of 20 000 instances is well under a millisecond, which is what
  //makes it reasonable to do on camera rotation.
  //
  //Screen coverage is the metric, not raw distance: a sequoia and a grass tuft at the same
  //distance are not the same amount of pixels, and the inspector's thresholds are in % of
  //viewport height, so this is the number the user is actually setting.
  //
  //SLOT ASSIGNMENT IS A FULL DETERMINISTIC LINEAR PASS, and must stay one. pickInstance maps a
  //raycast's instanceId straight through lv.slotInst, so any clever partial or reordered packing
  //turns "click a tree, select a different tree" into a heisenbug. The incrementality belongs in
  //the cache above, not here.
  P._rebin = function(entry, camPos, covK){
    var levels = entry.levels, insts = entry.insts, L, lv;
    for(L = 0; L < levels.length; L++){ levels[L].count = 0; levels[L].slotInst.length = 0; }
    if(!insts.length) { this._applyCounts(entry); return; }
    if(!entry.xf || entry._xfSrc.length < insts.length) this._refreshTransforms(entry);

    var multi = levels.length > 1 && camPos;
    var k = (typeof covK === 'number' && covK > 0) ? covK : 1;
    var xf = entry.xf, sph = entry.sph, hgt = entry.hgt, cq = entry.cq;
    //Cull only when we actually know where the camera is looking. Without a frustum (the initial
    //build, a re-drop before the first tick) every instance is kept, which is the safe answer.
    var planes = camPos ? this._planes : null;
    var pad = planes ? _shadowPad(entry) : 0;
    var maxD = planes ? this._maxDrawM : 0;
    var maxD2 = maxD > 0 ? maxD * maxD : 0;
    for(var i = 0; i < insts.length; i++){
      var inst = insts[i];
      //A hidden instance (the live erase preview) simply takes no slot — cheaper than the old
      //zero-scale matrix, and it keeps the slot→instance map honest for picking.
      if(this._hidden && this._hidden[inst.id]) continue;
      if(planes && !_instanceVisible(planes, sph[i * 4], sph[i * 4 + 1], sph[i * 4 + 2],
                                     sph[i * 4 + 3], pad, maxD2, camPos.x, camPos.y, camPos.z)) continue;

      var lvl = 0;
      if(multi){
        var dx = sph[i * 4] - camPos.x, dy = sph[i * 4 + 1] - camPos.y, dz = sph[i * 4 + 2] - camPos.z;
        lvl = _pickLevel(levels, _coverage(hgt[i], Math.sqrt(dx * dx + dy * dy + dz * dz), k));
      }
      lv = levels[lvl];
      if(!lv.meshes.length) lv = levels[0];
      var slot = lv.count++;
      lv.slotInst.push(inst);
      _wx.fromArray(xf, i * 16);
      for(var pi = 0; pi < lv.meshes.length; pi++){
        _m.multiplyMatrices(_wx, lv.protos[pi].cl);
        lv.meshes[pi].setMatrixAt(slot, _m);
      }
      if(lv.attrH){
        var so = slot * 4, co = i * 8;
        lv.attrH.array[so]     = cq[co];
        lv.attrH.array[so + 1] = cq[co + 1];
        lv.attrH.array[so + 2] = cq[co + 2];
        lv.attrH.array[so + 3] = cq[co + 3];
        lv.attrP.array[so]     = cq[co + 4];
        lv.attrP.array[so + 1] = cq[co + 5];
        lv.attrP.array[so + 2] = cq[co + 6];
        lv.attrP.array[so + 3] = cq[co + 7];
      }
    }
    this._applyCounts(entry);
    entry._binPos = camPos ? { x: camPos.x, y: camPos.y, z: camPos.z } : null;
    entry._binK = k;
  };

  //Publish the bin: each level draws exactly the slots it filled, and uploads only those.
  //
  //Two things here are about cost, not correctness. A level whose bin came out empty is made
  //INVISIBLE rather than left at count 0 — three still binds the program and its uniforms for a
  //zero-instance draw, and with several LOD levels per asset most of them are empty most of the
  //time. And the upload is bounded to the slots actually written: these buffers are allocated at
  //full instance capacity, so a bare `needsUpdate` re-uploads every matrix in the asset (megabytes
  //per repack) rather than the handful the camera just moved between levels.
  P._applyCounts = function(entry){
    for(var L = 0; L < entry.levels.length; L++){
      var lv = entry.levels[L];
      for(var i = 0; i < lv.meshes.length; i++){
        var im = lv.meshes[i];
        im.count = lv.count;
        im.visible = lv.count > 0;
        if(lv.count) _markRange(im.instanceMatrix, 0, lv.count * 16);
      }
      if(lv.attrH && lv.count){
        _markRange(lv.attrH, 0, lv.count * 4);
        _markRange(lv.attrP, 0, lv.count * 4);
      }
    }
  };

  //Per-frame entry point (TerrainDirector.tick). Re-sorts instances into LOD levels AND applies
  //the frustum/distance cull, both of which are now the same linear repack.
  //
  //THE GATE CHANGED WHEN CULLING ARRIVED, and it is worth saying why. It used to skip everything
  //unless an asset had two or more levels and the camera had TRANSLATED 1.5 m — sound, because
  //LOD depends only on distance, so turning on the spot could not restratify anything. Culling
  //depends on where the camera is POINTED, and applies to single-level assets too. So the gate is
  //now translation OR rotation, over every entry with instances.
  //
  //That is affordable only because _rebin no longer samples the terrain (see _refreshTransforms).
  //On the old code path this gate would have been catastrophic — six to ten getHeightAt per
  //instance every time you nudged the mouse.
  P.tickLod = function(camPos, camera){
    if(!camPos) return;
    var k = 1;
    if(camera && camera.isPerspectiveCamera && camera.fov) k = 1 / (2 * Math.tan(camera.fov * Math.PI / 360));
    this._updateFrustum(camera);
    var q = camera && camera.quaternion;
    for(var id in this._byAsset){
      if(!this._byAsset.hasOwnProperty(id)) continue;
      var entry = this._byAsset[id];
      if(!entry.insts.length || !entry.levels[0].meshes.length) continue;
      var prev = entry._binPos;
      if(prev){
        var dx = camPos.x - prev.x, dy = camPos.y - prev.y, dz = camPos.z - prev.z;
        var moved = (dx * dx + dy * dy + dz * dz) >= LOD_REBIN_M * LOD_REBIN_M;
        //|dot| of two unit quaternions is cos(half-angle); 1 − |dot| > 3e-4 is about 2°, which is
        //well inside the margin the shadow pad already buys us at the frustum edge.
        var turned = false;
        if(q && entry._binQ){
          var d = q.x * entry._binQ.x + q.y * entry._binQ.y + q.z * entry._binQ.z + q.w * entry._binQ.w;
          if(d < 0) d = -d;
          turned = (1 - d) > 3e-4;
        } else if(q){
          turned = true;
        }
        if(!moved && !turned) continue;
      }
      //Which levels drew last time, so a shadow re-render is only asked for when it changed.
      var before = _levelCounts(entry);
      this._rebin(entry, camPos, k);
      if(q) entry._binQ = { x: q.x, y: q.y, z: q.z, w: q.w };
      //The caster SET is the same objects, but which mesh each draws — or whether it draws at
      //all — may have changed. Only then: with rotation in the gate, an unconditional signal
      //would restage a 4096²/8192² EVSM cascade every time the mouse moved.
      if(_countsDiffer(before, entry) && this.director && this.director.invalidateSunShadowMaps){
        this.director.invalidateSunShadowMaps();
      }
    }
  };

  function _levelCounts(entry){
    var out = [];
    for(var L = 0; L < entry.levels.length; L++) out.push(entry.levels[L].count);
    return out;
  }
  function _countsDiffer(before, entry){
    for(var L = 0; L < entry.levels.length; L++) if(before[L] !== entry.levels[L].count) return true;
    return false;
  }

  //Extract the camera frustum into the flat plane array _instanceVisible wants, ONCE per tick
  //rather than once per entry.
  //
  //THE TRAP: the instancer's group hangs off the director's parentObject3D, which is ORIGIN
  //SPACE — it can be translated relative to the world. The cached sphere centres are in that
  //space, so the frustum has to be pulled into it too, or culling silently mis-registers by the
  //origin offset and objects vanish in a band. Subtracting the group's world translation from
  //each plane's distance is the whole correction (the group is never rotated or scaled).
  P._updateFrustum = function(camera){
    if(!camera || typeof THREE === 'undefined' || !THREE.Frustum){ this._planes = null; return; }
    if(!this._frustum){
      this._frustum = new THREE.Frustum();
      this._pm = new THREE.Matrix4();
      this._planes = new Float32Array(24);
      this._groupPos = new THREE.Vector3();
    }
    camera.updateMatrixWorld();
    this._pm.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this._frustum.setFromProjectionMatrix(this._pm);
    this.group.getWorldPosition(this._groupPos);
    var gx = this._groupPos.x, gy = this._groupPos.y, gz = this._groupPos.z;
    var pl = this._frustum.planes, out = this._planes;
    for(var i = 0; i < 6; i++){
      var p = pl[i], n = p.normal, o = i * 4;
      out[o] = n.x; out[o + 1] = n.y; out[o + 2] = n.z;
      //plane(worldPoint) == plane(localPoint + groupPos), so shift the constant by n·groupPos.
      out[o + 3] = p.constant + (n.x * gx + n.y * gy + n.z * gz);
    }
    //Nothing past the farthest sun cascade can contribute to the picture or to a shadow in it.
    if(this._maxDrawM == null){
      var C = ALand.core && ALand.core.csm;
      var cc = C && C.DEFAULTS && C.DEFAULTS.cascades;
      var far = 1024;
      if(cc && cc.length) far = cc[cc.length - 1].extent;
      this._maxDrawM = far;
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

  //Sample one instance's conform quad into the entry's CACHE at instance index `i`. `s` is the
  //already resolved horizontal scale (instance scale × the asset's import scale).
  //
  //Cached per instance rather than written straight into a level buffer, because an instance sits
  //at a different slot in every level and the slots are reassigned whenever the camera moves —
  //but the five terrain samples below do not change when the camera moves. The bin copies these
  //eight numbers into whichever slot the instance landed in.
  //
  //Layout: [0..3] the four corner heights, [4..7] the (on, spanM, blendM, baseOffsetM) params.
  P._writeConformCache = function(entry, i, inst, s){
    var d = this.director, cq = entry.cq, o = i * 8;
    var blendM = entry.conform.blendM;
    //An absolute-Y instance deliberately ignores the ground (it was parked mid-air off a
    //cliff), so bending it toward terrain it isn't standing on would be wrong.
    var on = (inst && inst.yMode !== 'absolute') ? 1 : 0;
    var span = entry.spanXZ * s;
    if(!on || !(span > 0)){
      cq[o] = cq[o + 1] = cq[o + 2] = cq[o + 3] = 0;
      cq[o + 4] = 0; cq[o + 5] = 1; cq[o + 6] = blendM; cq[o + 7] = 0;
      return;
    }
    var h = span * 0.5, x = inst.x, z = inst.z;
    var gy = d.getHeightAt(x, z);
    //Corner order matches the shader's bilinear: (-x,-z) (+x,-z) (-x,+z) (+x,+z).
    cq[o]     = d.getHeightAt(x - h, z - h) - gy;
    cq[o + 1] = d.getHeightAt(x + h, z - h) - gy;
    cq[o + 2] = d.getHeightAt(x - h, z + h) - gy;
    cq[o + 3] = d.getHeightAt(x + h, z + h) - gy;
    cq[o + 4] = 1;                    //on
    cq[o + 5] = span;                 //world metres the quad spans
    cq[o + 6] = blendM;               //metres above the base over which conform fades out
    cq[o + 7] = entry.minY * s;       //base offset: baseY = instanceMatrix[3].y + this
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
  //REPACK ONLY. Hiding an instance does not move anything, so there is nothing for the transform
  //cache to recompute — and this runs on every pointermove of an erase drag, which used to mean a
  //full re-drop (six to ten terrain samples per instance in the layer) per mouse event.
  P.setHiddenIds = function(idMap){
    this._hidden = idMap || null;
    for(var id in this._byAsset){
      if(!this._byAsset.hasOwnProperty(id)) continue;
      var entry = this._byAsset[id];
      if(!entry.levels[0].meshes.length) continue;
      this._rebin(entry, entry._binPos, entry._binK);
    }
    //Instances appearing/disappearing changes what the sun's cascades see, but not where
    //anything is — the lighter of the two signals.
    if(this.director && this.director.invalidateSunShadowMaps) this.director.invalidateSunShadowMaps();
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
  //
  //This is the REPLACE form, which is what Place hover and Line/Path want — they recompute their
  //whole run from two endpoints every time the pointer moves, so there is nothing to keep. Scatter
  //is the opposite (it only ever ADDS) and must use appendPreviewInstances; see there for why the
  //difference is worth a second method.
  P.setPreviewInstances = function(list, resolveAsset){
    this.clearPreview();
    this.appendPreviewInstances(list, resolveAsset);
  };

  //How big to make a preview buffer that has to hold `need` instances, given it currently holds
  //`cur`. GEOMETRIC, because the caller appends: a scatter stroke lays down a few instances per
  //pointermove and the old code rebuilt the entire accumulated stroke each time, which is
  //quadratic in the stroke length and is why painting a hillside of grass ground to a halt long
  //before the op was even filed. Doubling means the buffer is rebuilt O(log n) times over a
  //stroke and the total copying is O(n) — amortised O(1) per append.
  //
  //Pure and exported so the growth policy can be pinned from Node without a GL context.
  function _previewCapacity(need, cur){
    var cap = (cur > 0) ? cur : 256;
    while(cap < need) cap *= 2;
    return cap;
  }
  ALand.runtime.ObjectInstancer.previewCapacity = _previewCapacity;

  //ADD instances to the ghost preview without touching the ones already drawn. The scatter brush
  //calls this once per dab (and once per hold-to-fill tick) with only the points that just landed,
  //so the cost is proportional to what arrived, not to what has accumulated.
  P.appendPreviewInstances = function(list, resolveAsset){
    if(!list || !list.length) return;
    this._previewByAsset = this._previewByAsset || {};
    var ghost = this._ghostMaterial();
    var byAsset = {}, i;
    for(i = 0; i < list.length; i++){
      var inst = list[i];
      if(inst && inst.assetId) (byAsset[inst.assetId] = byAsset[inst.assetId] || []).push(inst);
    }
    for(var aid in byAsset){
      if(!byAsset.hasOwnProperty(aid)) continue;
      var asset = resolveAsset ? resolveAsset(aid) : null;
      if(!asset || !asset.scene) continue;
      var entry = this._entryFor(aid, asset), insts = byAsset[aid];
      var st = this._previewByAsset[aid];
      if(!st) st = this._previewByAsset[aid] = { meshes: [], cap: 0, count: 0 };

      var need = st.count + insts.length;
      if(need > st.cap || st.meshes.length !== entry.protos.length) this._growPreview(st, entry, need, ghost);

      //The per-instance transform is computed ONCE and reused across the asset's prototypes —
      //it samples the terrain, which is the expensive part.
      var base = st.count;
      for(var k = 0; k < insts.length; k++){
        _instanceXform(insts[k], this.director, entry.minY, entry.baseScale, entry.conform.sinkM, _wx);
        for(var pi = 0; pi < st.meshes.length; pi++){
          _m.multiplyMatrices(_wx, entry.protos[pi].cl);
          st.meshes[pi].setMatrixAt(base + k, _m);
        }
      }
      st.count = need;
      for(var mi = 0; mi < st.meshes.length; mi++){
        var im = st.meshes[mi];
        im.count = st.count;
        _markRange(im.instanceMatrix, base * 16, insts.length * 16);
      }
    }
  };

  //(Re)allocate one asset's preview meshes at `need` capacity, carrying the matrices already
  //written across. Rare by construction — see _previewCapacity.
  P._growPreview = function(st, entry, need, ghost){
    var cap = _previewCapacity(need, st.cap);
    var old = st.meshes, i;
    st.meshes = [];
    for(var pi = 0; pi < entry.protos.length; pi++){
      var p = entry.protos[pi];
      var im = new THREE.InstancedMesh(p.geometry, ghost, cap);
      im.renderOrder = 995;
      im.frustumCulled = false;
      im.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      //Carry the stroke so far. Same proto index, same slot, so nothing shifts under the user.
      if(old[pi] && st.count) im.instanceMatrix.array.set(old[pi].instanceMatrix.array.subarray(0, st.count * 16));
      im.count = st.count;
      im.instanceMatrix.needsUpdate = true;
      this.previewGroup.add(im);
      st.meshes.push(im);
    }
    for(i = 0; i < old.length; i++){
      if(old[i].parent) old[i].parent.remove(old[i]);
      if(old[i].dispose) old[i].dispose();
      var pm = this._previewMeshes.indexOf(old[i]);
      if(pm >= 0) this._previewMeshes.splice(pm, 1);
    }
    for(i = 0; i < st.meshes.length; i++) this._previewMeshes.push(st.meshes[i]);
    st.cap = cap;
  };

  P.clearPreview = function(){
    for(var i = 0; i < this._previewMeshes.length; i++){
      var im = this._previewMeshes[i];
      if(im.parent) im.parent.remove(im);
      if(im.dispose) im.dispose();
    }
    this._previewMeshes.length = 0;
    this._previewByAsset = {};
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
      //The records did not change — the GROUND did — so identity/field comparison would find
      //nothing dirty. Force the whole cache instead: this is the one caller that has to
      //re-sample the terrain for every instance whether or not anything about them moved.
      this._refreshTransforms(entry, true);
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
  ALand.runtime.ObjectInstancer.instanceVisible = _instanceVisible;
  ALand.runtime.ObjectInstancer.shadowPad = _shadowPad;
})();
