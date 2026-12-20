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
  //A page can set the draw distance before a single GLB has arrived — the director holds it until
  //there is an instancer to hand it to. Without this, setting it during scene setup (the only
  //place a page reasonably would) silently did nothing.
  var dd = director && director._objectDrawDistance;
  if(dd) this.setDrawDistance(dd.start, dd.end);
};

(function(){
  var P = ALand.runtime.ObjectInstancer.prototype;
  var _m = new THREE.Matrix4(), _wx = new THREE.Matrix4();
  var _UP = new THREE.Vector3(0, 1, 0);
  var _q = new THREE.Quaternion(), _yaw = new THREE.Quaternion(), _nrm = new THREE.Vector3();
  var _tilt = new THREE.Quaternion(), _eul = new THREE.Euler();
  var _pos = new THREE.Vector3(), _scl = new THREE.Vector3(), _corner = new THREE.Vector3();
  var _camQ = new THREE.Quaternion(), _camLocal = new THREE.Vector3();

  //How far the camera must move before instances are re-sorted into LOD levels. Coverage falls
  //off as 1/distance, so a metre matters up close and is invisible far away — this is a floor on
  //how often the work happens, not a precision knob.
  //
  //It is no longer the only gate: since the bin also CULLS, which depends on where the camera is
  //POINTED, rotation re-bins too (see tickLod). The line that used to sit here — "rotating on the
  //spot never re-bins" — outlived the code by a whole feature and read as license for the gate
  //bug fixed there.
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
    //The quad is CENTRED ON THE ORIGIN (see _writeConformCache), so its width is twice the reach
    //of the farthest vertex from the origin, not the width of the bounds. They are the same for
    //a mesh whose pivot is in the middle and very different for one whose pivot is at a corner or
    //the foot of one side — there the far half of the mesh used to fall outside the quad, clamp
    //to its edge, and stop following the ground.
    var span = 2 * Math.max(Math.abs(xlo), Math.abs(xhi), Math.abs(zlo), Math.abs(zhi));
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
  function _protosOf(scene, cMat, dropped, skipName){
    var protos = [];
    if(!scene) return protos;
    scene.updateMatrixWorld(true);
    //A water-mask node (Buoyancy ▸ Water mask ▸ Mesh) is part of the model but must never be
    //drawn: ObjectWaterMask turns it into an invisible layer-30 cap instead.
    var skip = skipName ? scene.getObjectByName(skipName) : null;
    scene.traverse(function(o){
      if(skip){ for(var a = o; a; a = a.parent) if(a === skip) return; }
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
        '(instanced meshes are not skinned) unless they are given an Animation clip, which draws them ' +
        'as their own animated copy. Export it posed if the bind pose is not what you want.');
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

  //EVERY InstancedMesh this file builds goes through here. THREE overrides
  //InstancedMesh.updateMorphTargets() as a NO-OP, so one built on a geometry with blend shapes
  //(most rigged GLB characters) has no morphTargetInfluences — and WebGLMorphtargets.update
  //reads `.length` off undefined on every draw: "l is undefined", thrown each frame, editor
  //frozen (2026-12-01, placing an animated GLB). Run Mesh's own version on it: zero influences
  //= the base shape, which is what an instanced copy draws anyway (bind pose, no mixer).
  //morphTexture stays null, so three takes the plain-influences branch.
  function _instancedMesh(geo, mat, cap){
    var im = new THREE.InstancedMesh(geo, mat, cap);
    if(im.morphTargetInfluences === undefined) THREE.Mesh.prototype.updateMorphTargets.call(im);
    return im;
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
  //WHETHER THIS ASSET SWAYS, AND HOW MUCH, handed to its material as (minY, spanY, flex, on).
  //
  //Everything physical — the turbulence scale the plant resonates with, its natural frequency,
  //its damping, how far its tip travels — is derived from its WORLD HEIGHT by
  //WindField.plantForHeight(), which is why the authoring surface is a checkbox and one
  //multiplier rather than three sliders nobody can reason about. `spanY` is the mesh's own
  //height and the instance's scale is recovered in the shader, so a tuft the scatter dropped at
  //2.2x is correctly a taller plant that rings more slowly.
  //
  //`minY` is the mesh's base, not its origin — greenfield has foliage authored with
  //pivot 'bottom' AND foliage authored with pivot 'center', so local Y is not reliably the
  //stem. Both numbers come off a Box3 taken after the upAxis correction, from LEVEL 0 for every
  //level, which is also what stops a plant hopping when it swaps LOD.
  function _wantsWater(entry){
    var c = entry && entry.assetRef && entry.assetRef.config;
    return !!(c && c.current);
  }

  //The world's sea level in metres, or null. The editor publishes it NORMALIZED on the director
  //(layer-bridge/terrain _syncSeaLevelN, live with the Project Properties slider); a compiled world
  //has only map.json, whose ocean body carries it in metres (ShoreVoices.seaLevelOf).
  function _seaLevelM(d){
    var C = ALand.core || {};
    if(d._seaLevelN != null && d.mapJson && C.heightEncoding){
      var vr = C.heightEncoding(d.mapJson);
      return d._seaLevelN * (vr[1] - vr[0]) + vr[0];
    }
    var SV = C.ShoreVoices;
    var s = (SV && SV.seaLevelOf && d.mapJson) ? SV.seaLevelOf(d.mapJson) : null;
    return (s === null || !isFinite(s)) ? null : s;
  }

  function _windPlant(material, entry, cfg){
    if(Array.isArray(material)){
      for(var i = 0; i < material.length; i++) _windPlant(material[i], entry, cfg);
      return;
    }
    var OM = ALand.runtime.ObjectMaterial;
    if(!material || !OM || !OM.setWindPlant) return;
    var c = cfg || {};
    //`windFlex` absent means 1.0, so every project authored before this existed keeps working
    //and there is no migration. The checkbox alone is enough to make an asset sway.
    var flex = (c.windFlex == null) ? 1 : +c.windFlex;
    if(!(flex >= 0)) flex = 1;
    //spanXZ rides along so the vertex shader can tell a trunk from a branch tip — see
    //windSwayHierarchical. Same number the ground-conform quad uses, so the two make the same
    //assumption about where the plant's axis is, and are wrong together or right together.
    OM.setWindPlant(material, entry.minY, entry.spanY, flex, !!c.wind, entry.spanXZ);
    //UNDERWATER: the same base and height, a different driver (glsl/wind/wind.glsl
    //currentBendW). `currentFlex` absent means 1.0, exactly like windFlex.
    if(OM.setCurrentPlant){
      var cflex = (c.currentFlex == null) ? 1 : +c.currentFlex;
      if(!(cflex >= 0)) cflex = 1;
      OM.setCurrentPlant(material, !!c.current && entry.spanY > 0, cflex);
    }
  }

  //THE SKELETON, for assets whose branches should move separately. Extracted from the geometry
  //itself by core/plant-skeleton.js — no authored vertex data, because no asset has any — and
  //attached as two per-GEOMETRY vertex attributes. Per geometry, not per instance: a thousand
  //copies of a tree share one skeleton, so this costs 32 bytes per vertex of the ASSET.
  //
  //⚠ ONCE PER ASSET, ACROSS ALL ITS SUB-MESHES, NOT ONCE PER SUB-MESH. A tree is typically two
  //meshes — the woody part and a few hundred leaf cards — and the cards' branches are in the
  //OTHER mesh. Run per sub-mesh, the card mesh reported 432 "branches" at one level, which is a
  //precise description of 432 disconnected quads and no tree at all. Combined, the cards stitch
  //onto the branch they hang from and inherit its pivot, which is exactly right.
  //
  //Extraction runs in the POST-`cl` space — the one _protosOf's `cl` maps each sub-mesh into,
  //and the one minY/spanY were measured in. Two things follow: up really is +Y there (the
  //upAxis correction is already applied), and the pivots have to come BACK through cl before
  //they are stored, because the shader multiplies them by modelMatrix * instanceMatrix and
  //instanceMatrix already contains cl.
  //
  //Latched on the level: sync() runs whenever the camera moves and this must not.
  function _windSkeleton(entry, lv, cfg){
    var want = !!(cfg && cfg.wind && cfg.windSkeleton);
    var protos = lv.protos, i, p;

    if(!want){
      if(lv._windSkel){
        for(i = 0; i < protos.length; i++){
          protos[i].geometry.deleteAttribute('aAlandWindSeg0');
          protos[i].geometry.deleteAttribute('aAlandWindSeg1');
        }
        lv._windSkel = null;
      }
      return;
    }
    if(lv._windSkel) return;
    var SK = ALand.core && ALand.core.PlantSkeleton;
    if(!SK || typeof THREE === 'undefined') return;

    //Combine every sub-mesh into one position/index pair, in post-cl space.
    var total = 0, tri = 0;
    for(i = 0; i < protos.length; i++){
      var pa = protos[i].geometry.attributes.position;
      if(!pa) continue;
      total += pa.count;
      tri += protos[i].geometry.index ? protos[i].geometry.index.count : pa.count;
    }
    if(!total){ lv._windSkel = 'empty'; return; }

    var pos = new Float32Array(total * 3), idx = new Uint32Array(tri);
    var vOff = 0, iOff = 0, ranges = [];
    var v3 = new THREE.Vector3();
    for(i = 0; i < protos.length; i++){
      p = protos[i];
      var attr = p.geometry.attributes.position;
      if(!attr) { ranges.push(null); continue; }
      var src = attr.array, n = attr.count, k;
      for(k = 0; k < n; k++){
        v3.set(src[k * 3], src[k * 3 + 1], src[k * 3 + 2]).applyMatrix4(p.cl);
        pos[(vOff + k) * 3] = v3.x; pos[(vOff + k) * 3 + 1] = v3.y; pos[(vOff + k) * 3 + 2] = v3.z;
      }
      var gi = p.geometry.index;
      if(gi){ for(k = 0; k < gi.count; k++) idx[iOff + k] = gi.array[k] + vOff; iOff += gi.count; }
      else  { for(k = 0; k < n; k++) idx[iOff + k] = vOff + k; iOff += n; }
      ranges.push({ start: vOff, count: n });
      vOff += n;
    }

    var r;
    try { r = SK.extract(pos, idx.subarray(0, iOff), { up: [0, 1, 0] }); }
    catch(e){ console.warn('[a-land] wind skeleton failed:', e); lv._windSkel = 'failed'; return; }

    //Back into each sub-mesh's own space, because the shader will re-apply cl through the
    //instance matrix. Lengths are unchanged: cl is a rotation and (for these) a uniform scale,
    //and the extractor measured them in the same space the shader will.
    var inv = new THREE.Matrix4();
    for(i = 0; i < protos.length; i++){
      var rg = ranges[i];
      if(!rg) continue;
      p = protos[i];
      inv.copy(p.cl).invert();
      var s0 = new Float32Array(rg.count * 4), s1 = new Float32Array(rg.count * 4), q;
      for(q = 0; q < rg.count; q++){
        var so = (rg.start + q) * 4, dq = q * 4;
        s0[dq] = r.seg0[so];
        v3.set(r.seg0[so + 1], r.seg0[so + 2], r.seg0[so + 3]).applyMatrix4(inv);
        s0[dq + 1] = v3.x; s0[dq + 2] = v3.y; s0[dq + 3] = v3.z;
        s1[dq] = r.seg1[so];
        v3.set(r.seg1[so + 1], r.seg1[so + 2], r.seg1[so + 3]).applyMatrix4(inv);
        s1[dq + 1] = v3.x; s1[dq + 2] = v3.y; s1[dq + 3] = v3.z;
      }
      p.geometry.setAttribute('aAlandWindSeg0', new THREE.BufferAttribute(s0, 4));
      p.geometry.setAttribute('aAlandWindSeg1', new THREE.BufferAttribute(s1, 4));
    }
    lv._windSkel = r;
  }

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
    //A COMPRESSED (KTX2) alpha source is read on the GPU, and at import there may have been no
    //renderer to ask — a project reload builds its library before the scene is up. Here there is
    //one for certain, so give auto its read now, once per material, whatever the occlusion
    //setting: this is the same decision import makes, not the foliage-only fallback below.
    var src = m.alphaMap || m.map;
    if(policy.mode === 'auto' && src && src.isCompressedTexture && m.transparent &&
       OM && OM.autoCutoutMaterial && !(m.userData && m.userData._alandGpuAutoTried)){
      m.userData = m.userData || {};
      m.userData._alandGpuAutoTried = true;
      if(OM.autoCutoutMaterial(m, policy)) return;
    }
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
    //The four taps fall back to the CENTRE, not to zero: a neighbour a metre away that happens to
    //be on an unloaded tile would otherwise read sea level and tip the object to face a cliff that
    //is not there. Flat is the honest answer when the slope is unknown.
    var hC = d.getHeightAt(x, z, NaN);
    if(hC !== hC) hC = 0;
    var hL = d.getHeightAt(x - e, z, hC), hR = d.getHeightAt(x + e, z, hC);
    var hD = d.getHeightAt(x, z - e, hC), hU = d.getHeightAt(x, z + e, hC);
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

  //⚠⚠ SET BY _instanceXform WHEN THE GROUND UNDER THE INSTANCE WAS NOT RESIDENT. Read it
  //immediately after the call; the next call overwrites it.
  //
  //THIS IS THE FLOATING-TREE BUG. getHeightAt's `miss` default is 0 — "a finite, plausible height"
  //in its own words — so an instance whose terrain tile has not streamed in yet drops to SEA
  //LEVEL, and greenfield's road sits at −27 m. That is a tree hanging twenty-seven metres in the
  //air. Worse, the answer is CACHED: _xformEqual finds the record unchanged for ever after, so the
  //tile arriving a second later never moves it. Walking into an area placed it wrong; spawning
  //there placed it right, which is exactly the shape Dante saw.
  //
  //So ask for NaN instead and treat "no ground" as NOT PLACED YET rather than as placed at zero.
  //An instance in that state takes no slot (see _rebin) and is retried when residency changes.
  var _dropUngrounded = false;

  function _instanceXform(inst, director, minY, baseScale, sinkM, out){
    var s = (inst.scale != null ? inst.scale : 1) * (baseScale || 1);
    var x = inst.x, z = inst.z;
    var gy = director.getHeightAt(x, z, NaN);
    //An absolute-Y instance never asked the ground anything, so a missing tile does not hold it up.
    _dropUngrounded = (gy !== gy) && !(inst.yMode === 'absolute' && inst.yAbs != null);
    if(gy !== gy) gy = 0;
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
    var maskNode = (ALand.runtime.ObjectWaterMask && asset) ? ALand.runtime.ObjectWaterMask.maskNodeOf(asset.config) : null;
    if(entry && entry.assetRef === asset && entry._maskNode === maskNode &&
       (entry._stream ? entry.levels.length === asset._levelScenes.length
                      : entry.levels.length === 1 + _liveLodCount(asset))){
      entry.baseScale = (asset && asset.config && asset.config.scale) || 1;
      entry.conform = _conformFor(asset);   //ground contact is inspector-editable too
      //…and so is wind. Sway rides a uniform that is MUTATED IN PLACE, so refreshing it here
      //reaches an already-compiled material with no rebuild and no recompile — which is what
      //makes "Sways in wind" and the Flexibility slider apply while you drag them. Without
      //this the cache hit returns early and the toggle appears to do nothing until something
      //else happens to invalidate the asset, which is the most confusing kind of broken.
      for(var lw = 0; lw < entry.levels.length; lw++){
        var pw = entry.levels[lw].protos;
        for(var pj = 0; pj < pw.length; pj++)
          _windPlant(pw[pj].material, entry, asset && asset.config);
        //The skeleton checkbox is inspector-editable too. Latched on the level, so ticking it
        //costs one pass and unticking it drops the attributes — no rebuild either way.
        _windSkeleton(entry, entry.levels[lw], asset && asset.config);
        //…and the underwater toggle, whose per-instance water attribute is bound the same way.
        //Instances it has no water for yet are filled on their next placement (_place).
        var lvw = entry.levels[lw];
        this._syncWaterAttr(entry, lvw, lvw.attrF ? lvw.attrF.count : 0);
      }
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

    var correction = _upCorrection(asset && asset.config);
    var cMat = new THREE.Matrix4().makeRotationFromQuaternion(correction);

    //A STREAMED asset (ObjectScene: a compiled world whose models ship LOD levels) may not have
    //its full-detail level yet — it loads coarse first — so its bounds come from the compile,
    //measured off level 0 in the editor (`asset._bounds`). Measuring whatever level arrived first
    //would make every instance hop when level 0 lands, which is what a LOD system must never do.
    var stream = !!(asset && asset._streaming && asset._levelScenes);
    var bnd = (stream && asset._bounds) ? asset._bounds
            : ALand.runtime.ObjectInstancer.sceneBounds(stream ? _finestScene(asset) : (asset && asset.scene), asset && asset.config);
    var minY = bnd.minY, spanXZ = bnd.spanXZ, spanY = bnd.spanY;

    //LEVELS. Level 0 is the imported mesh; the rest are the meshes attached in the inspector,
    //already ranked most-detailed-first by the library. `screen` is the screen height (as a %
    //of the viewport) at or below which that level takes over — level 0's 100 is a fact, not a
    //setting, since it is the near field by definition.
    //
    //minY / spanXZ / spanY come from LEVEL 0 for every level, deliberately. A reduced mesh has
    //slightly different bounds, and re-deriving them per level would make an instance hop and
    //re-conform at the moment it swapped — the one thing a LOD system must never do.
    var dropped = { curves: 0, empty: 0 };
    var OLib = ALand.runtime.ObjectLibrary;
    if(asset && asset.config && OLib && OLib.migrateLodScreens) OLib.migrateLodScreens(asset.config);
    var lodCfg = (asset && asset.config && asset.config.customLods) || [];
    var screenOf = function(li){
      var e = lodCfg[li] || {};
      if(typeof e.screen === 'number' && e.screen > 0) return e.screen;
      return (OLib && OLib.lodScreenDefault) ? OLib.lodScreenDefault(li) : Math.max(1, 25 >> li);
    };
    var levels;
    if(stream){
      //EVERY level the build shipped gets a slot, loaded or not, so level k is always levels[k]
      //and its threshold never moves. Slots fill in as files arrive (setLevelScene) and empty again
      //when the streamer evicts them (dropLevel); _rebin draws the nearest level that has meshes.
      levels = asset._levelScenes.map(function(sc, k){
        return { protos: sc ? _protosOf(sc, cMat, dropped, maskNode) : [], screen: k ? screenOf(k - 1) : 100,
                 meshes: [], attrH: null, attrP: null, attrF: null, attrW: null, count: 0, slotInst: [] };
      });
    } else {
      levels = [{ protos: _protosOf(asset && asset.scene, cMat, dropped, maskNode), screen: 100,
                  meshes: [], attrH: null, attrP: null, attrF: null, attrW: null, count: 0, slotInst: [] }];
      var lodScenes = (asset && asset._lodScenes) || [];
      for(var li = 0; li < lodScenes.length; li++){
        if(!lodScenes[li]) continue;
        levels.push({ protos: _protosOf(lodScenes[li], cMat, dropped, maskNode), screen: screenOf(li),
                      meshes: [], attrH: null, attrP: null, attrF: null, attrW: null, count: 0, slotInst: [] });
      }
    }
    _warnDropped(asset, dropped);

    entry = this._byAsset[assetId] = { assetId: assetId, assetRef: asset, levels: levels, _maskNode: maskNode,
                                       minY: minY, spanXZ: spanXZ, spanY: spanY,
                                       insts: [],
                                       baseScale: (asset && asset.config && asset.config.scale) || 1,
                                       conform: _conformFor(asset),
                                       _cMat: cMat, _stream: stream };
    //`protos` keeps its old meaning — the base mesh — for the ghost-preview path, which never
    //wants a reduced level. A streamed entry may not have level 0 yet: then the finest level it
    //has (physics measures colliders off these, and re-measures when they change).
    entry.protos = _finestProtos(entry);
    if(stream) entry._want = new Float64Array(levels.length);
    return entry;
  };

  //The up-axis correction an asset's config asks for.
  function _upCorrection(cfg){
    var q = new THREE.Quaternion();
    if(cfg && cfg.upAxis === 'z') q.setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2);
    return q;
  }
  //{minY, spanXZ, spanY} of a scene in the instancer's up-axis-corrected frame. Static so Compile
  //Land can measure level 0 in the editor and ship it (objects.json `bounds`) for streamed assets.
  ALand.runtime.ObjectInstancer.sceneBounds = function(scene, cfg){
    var out = { minY: 0, spanXZ: 0, spanY: 0 };
    if(!scene) return out;
    scene.updateMatrixWorld(true);   //bounds are WORLD bounds: never read them off stale matrices
    var box = new THREE.Box3().setFromObject(scene);
    if(box.isEmpty()) return out;
    var b = _correctedBounds(box, _upCorrection(cfg));
    out.minY = b.minY; out.spanXZ = b.spanXZ; out.spanY = b.spanY;
    return out;
  };
  //The most detailed scene a streamed asset has loaded.
  function _finestScene(asset){
    var sc = asset._levelScenes || [];
    for(var i = 0; i < sc.length; i++) if(sc[i]) return sc[i];
    return null;
  }
  function _finestProtos(entry){
    for(var i = 0; i < entry.levels.length; i++) if(entry.levels[i].protos.length) return entry.levels[i].protos;
    return entry.levels[0].protos;
  }
  //Has any level of this entry got meshes / protos? (A streamed entry's level 0 may be empty.)
  function _hasMeshes(entry){
    for(var i = 0; i < entry.levels.length; i++) if(entry.levels[i].meshes.length) return true;
    return false;
  }
  function _hasProtos(entry){
    for(var i = 0; i < entry.levels.length; i++) if(entry.levels[i].protos.length) return true;
    return false;
  }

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
    this._animSweep(entry, null);   //animated clones go with their asset's meshes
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
    if(!n || !_hasProtos(entry)) return;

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
      if(entry.levels[L].protos.length) this._buildLevel(entry, entry.levels[L], cap);
    }
    entry.meshCap = cap;
    entry._binPos = null;
    this._prewarm(entry);
    this._refreshTransforms(entry, false, XFORM_BUDGET_MS);
    //The pad is only known after the transforms are refreshed, and the caster height above was
    //stamped before it. Restate it now that the tallest instance is actually known.
    _stampCasterHeight(entry);
    this._rebin(entry);
    //These meshes ARE the sun's shadow casters (TerrainSunCSM rasterizes them into its
    //cascades). New meshes = a stale caster list and stale cascades; say so, or a tree you
    //just planted casts nothing until the camera happens to move a cascade's worth.
    if(this.director && this.director.invalidateSunShadows) this.director.invalidateSunShadows();
  };

  //One level's meshes: material adoption, conform/fade/water attributes, wind, one InstancedMesh
  //per prototype at capacity `cap`. Shared by _build and setLevelScene (a streamed level that
  //arrives after the entry was built), so the two cannot drift.
  P._buildLevel = function(entry, lv, cap){
    this._ensureConformAttrs(entry, lv, cap);
    this._ensureFadeAttr(lv, cap);
    this._syncWaterAttr(entry, lv, cap, true);
    //Once for the whole level, before the per-proto loop binds it — a tree's branches live in
    //one sub-mesh and its leaf cards in another, so the skeleton has to see both.
    _windSkeleton(entry, lv, entry.assetRef && entry.assetRef.config);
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
      _windPlant(p.material, entry, entry.assetRef && entry.assetRef.config);
      if(lv.attrH){
        p.geo.setAttribute('aAlandConformH', lv.attrH);
        p.geo.setAttribute('aAlandConformP', lv.attrP);
      }
      //The skeleton is a per-VERTEX attribute on the source geometry, but the InstancedMesh
      //draws `geo`, a view over the same buffers — so it has to be bound there too, exactly
      //like the conform pair above.
      if(p.geometry.attributes.aAlandWindSeg0){
        p.geo.setAttribute('aAlandWindSeg0', p.geometry.attributes.aAlandWindSeg0);
        p.geo.setAttribute('aAlandWindSeg1', p.geometry.attributes.aAlandWindSeg1);
      } else if(p.geo.attributes.aAlandWindSeg0){
        p.geo.deleteAttribute('aAlandWindSeg0');
        p.geo.deleteAttribute('aAlandWindSeg1');
      }
      //PER LEVEL, like the conform pair and for the same reason: an instance sits in a
      //different slot in each level's buffer, and during a crossfade it sits in two of them at
      //once with opposite cuts. Binding this to the shared `p.geometry` would have every level
      //overwrite the last one's fades.
      p.geo.setAttribute('aAlandFadeCut', lv.attrF);
      if(lv.attrW) p.geo.setAttribute('aAlandWater', lv.attrW);
      //Always the view geometry now — it is where the fade attribute lives, and it is a view
      //over the same buffers, so this is the same draw the plain geometry gave.
      var im = _instancedMesh(p.geo, p.material, cap);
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
  };

  //STREAMED LEVELS (ObjectScene): a level file that lands after the entry was built is slotted
  //into the LIVE entry — its own meshes, built exactly as _build builds a level — and the next
  //tick re-bins. Nothing else is touched: rebuilding the entry would drop every instance's cached
  //transform and refill it from the terrain, which reads as the whole forest blinking out and
  //back in every time a finer level arrives.
  P.setLevelScene = function(assetId, k){
    var entry = this._byAsset[assetId], asset = entry && entry.assetRef;
    if(!entry || !entry._stream || !asset || !asset._levelScenes) return false;
    var lv = entry.levels[k], sc = asset._levelScenes[k];
    if(!lv || !sc) return false;
    if(lv.meshes.length) this._disposeLevel(lv);
    var dropped = { curves: 0, empty: 0 };
    lv.protos = _protosOf(sc, entry._cMat, dropped, entry._maskNode);
    _warnDropped(asset, dropped);
    if(entry.meshCap && lv.protos.length){
      this._buildLevel(entry, lv, entry.meshCap);
      this._prewarm(entry);
    }
    entry.protos = _finestProtos(entry);
    entry._binPos = null;
    if(this.director && this.director.invalidateSunShadows) this.director.invalidateSunShadows();
    return true;
  };
  //...and out again, when the streamer evicts it. The level keeps its slot (and its threshold);
  //_rebin draws the nearest level that still has meshes. The scene's GPU resources are the
  //streamer's to free — it owns the file.
  P.dropLevel = function(assetId, k){
    var entry = this._byAsset[assetId];
    if(!entry || !entry._stream || !entry.levels[k]) return false;
    this._disposeLevel(entry.levels[k]);
    entry.levels[k].protos = [];
    entry.protos = _finestProtos(entry);
    entry._binPos = null;
    if(this.director && this.director.invalidateSunShadows) this.director.invalidateSunShadows();
    return true;
  };
  P._disposeLevel = function(lv){
    if(lv.proxies) for(var q = 0; q < lv.proxies.length; q++) if(lv.proxies[q].dispose) lv.proxies[q].dispose();
    lv.proxies = null;
    for(var i = 0; i < lv.meshes.length; i++){
      var im = lv.meshes[i];
      if(im.parent) im.parent.remove(im);
      if(im.customDepthMaterial) im.customDepthMaterial.dispose();
      if(im.customDistanceMaterial) im.customDistanceMaterial.dispose();
      im.customDepthMaterial = im.customDistanceMaterial = undefined;
      if(im.dispose) im.dispose();
    }
    for(var j = 0; j < lv.protos.length; j++){
      var g = lv.protos[j].geo;
      if(g && g !== lv.protos[j].geometry && g.dispose) g.dispose();   //the per-level view, not the shared buffers
    }
    lv.meshes.length = 0;
    lv.count = 0;
    lv.slotInst.length = 0;
  };

  //Can this entry's existing meshes take `n` instances as they stand? Everything about the DRAW
  //has to be unchanged — one mesh per prototype at every level, and enough room — because the
  //cheap path skips material adoption and attribute binding entirely.
  //PRE-WARM A NEW ASSET'S GPU STATE NOW, NOT ON ITS FIRST DRAW. WebGL uploads a texture (and
  //builds its mips) and links a program the first time something draws with it -- so an asset
  //loaded out of view costs nothing until the camera turns to it, and then all of it lands in
  //one frame. Measured on peaceful-island at 4K: the first turn after load took a 68 ms main
  //pass (36 textures, 4 programs at once), every later one 8.5 ms. initTexture uploads now;
  //compileAsync links in the background where KHR_parallel_shader_compile exists.
  //
  //⚠ ONE TEXTURE A FRAME (_drainWarm, from tickLod), NOT ALL OF THEM HERE. Uploading a whole
  //asset's textures in the build was the same work in one lump: +6 s of long tasks in the
  //first 40 s after load, one of them 1.5 s. Trickled, each frame pays for one upload. Later
  //material patches (a sibling sky's lighting sweep, say) can still add a program, but the
  //textures -- the heavy part -- are resident.
  P._prewarm = function(entry){
    var sceneEl = this.director && this.director.sceneEl;
    var renderer = sceneEl && sceneEl.renderer;
    if(!renderer || !renderer.initTexture) return;
    var seen = [];
    for(var L = 0; L < entry.levels.length; L++){
      var meshes = entry.levels[L].meshes;
      for(var mi = 0; mi < meshes.length; mi++){
        var mats = Array.isArray(meshes[mi].material) ? meshes[mi].material : [meshes[mi].material];
        for(var j = 0; j < mats.length; j++){
          var mat = mats[j];
          if(!mat) continue;
          for(var key in mat){
            var tex = mat[key];
            if(tex && tex.isTexture && seen.indexOf(tex) < 0){
              seen.push(tex);
              (this._warmQueue || (this._warmQueue = [])).push(tex);
            }
          }
        }
      }
    }
    var cam = this.director.camera || sceneEl.camera;
    if(renderer.compileAsync && cam && _hasMeshes(entry)){
      try {
        renderer.compileAsync(this.group, cam, sceneEl.object3D).catch(function(){});
      } catch(e){ /* first draw compiles it, as before */ }
    }
  };

  P._drainWarm = function(){
    var q = this._warmQueue;
    if(!q || !q.length) return;
    var renderer = this.director && this.director.sceneEl && this.director.sceneEl.renderer;
    if(!renderer || !renderer.initTexture) return;
    //Behind a loading screen (director._curtain) the hitch is invisible, so clear the backlog
    //faster; the screen is waiting on this queue being empty.
    var n = this.director._curtain ? 6 : 1;
    while(n-- > 0 && q.length){
      var tex = q.shift();
      try {
        renderer.initTexture(tex);
        //A cutout's hand-built mip chain must be uploaded twice on a renderer or it samples wrong
        //(see ObjectMaterial.ensureCleanUpload). Costs nothing for any other texture.
        if(ALand.runtime.ObjectMaterial) ALand.runtime.ObjectMaterial.ensureCleanUpload(renderer, tex);
      } catch(e){ /* it uploads on first draw instead */ }
    }
  };

  P._canReuse = function(entry, n){
    if(!n || !entry.meshCap || entry.meshCap < n) return false;
    if(!_hasMeshes(entry)) return false;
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

  //Names the FIRST test _instanceVisible would have failed on, for objectCull()'s census. Kept
  //beside the test it mirrors so the two cannot drift apart; it is only ever called on instances
  //that have already been rejected, and only while a census is armed.
  function _tallyReject(cen, planes, sph, i, pad, maxD2, camPos){
    var o = i * 4, cx = sph[o], cy = sph[o + 1], cz = sph[o + 2], r = sph[o + 3];
    var dx = cx - camPos.x, dy = cy - camPos.y, dz = cz - camPos.z;
    if(maxD2 > 0 && (dx * dx + dy * dy + dz * dz) > maxD2){ cen.distance++; return; }
    var reach = r + pad;
    for(var pi = 0; pi < 6; pi++){
      var po = pi * 4;
      if(planes[po] * cx + planes[po + 1] * cy + planes[po + 2] * cz + planes[po + 3] < -reach){
        cen.plane[pi]++; return;
      }
    }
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

  //A STREAMED entry's level choice: the level the thresholds ask for whether or not it is loaded
  //(no "hole ends the walk" — a level not downloaded yet is not a level the user left out), and
  //then the nearest one that HAS meshes, COARSER ONLY: while the fine file is on its way, the
  //coarse one stands in. -1 means "nothing cheap enough is loaded yet": the instance is NOT
  //drawn until its level arrives.
  //
  //NEVER A FINER STAND-IN. It used to fall back to a finer loaded level, which at load is LOD0:
  //an asset starts at the level its NEAREST instance wants (ObjectScene.startLevel), so every far
  //instance of it drew full detail until the streamer caught up. On sunken-shores that was 900
  //Kapok trees at 21–66 k triangles each, 22.5 M triangles in the main pass and as many again in
  //the sun cascades (perf-report-2026-12-05.md §2). An empty spot for a few seconds is cheaper
  //than a slide-show for minutes.
  function _desiredLevel(levels, cov){
    var lvl = 0;
    for(var t = 1; t < levels.length; t++){ if(cov <= levels[t].screen) lvl = t; else break; }
    return lvl;
  }
  function _nearestDrawn(levels, want){
    if(levels[want] && levels[want].meshes.length) return want;
    for(var c = want + 1; c < levels.length; c++) if(levels[c].meshes.length) return c;
    return -1;
  }
  //PREFETCH. Demand is measured as if the camera were nearer than it is — a level is asked for
  //once an instance is within its switch distance × PREFETCH_REACH, and always at least
  //PREFETCH_MIN_M early — so the file is usually in hand before the swap, even on a quick walk.
  var PREFETCH_REACH = 1.6, PREFETCH_MIN_M = 25;
  //...and AHEAD: demand is also measured from where the camera will be LOOKAHEAD_S from now at
  //its current (smoothed) velocity, capped at LOOKAHEAD_MAX_M — so flying toward something fetches
  //it sooner than walking past it would, and standing still costs nothing extra.
  var LOOKAHEAD_S = 2.5, LOOKAHEAD_MAX_M = 150;

  //How wide the LOD crossfade band is, as a fraction of the threshold it straddles. 0.15 means a
  //level swap dissolves over coverage s·0.85 … s·1.15 — a couple of metres of walking at the
  //distances these thresholds actually fall at, which is long enough not to read as a pop and
  //short enough that few instances are ever paying for two draws at once.
  var LOD_FADE_BAND = 0.15;

  //Is this instance mid-swap between two levels, and how far through? Returns {fine, coarse, p}
  //with p the progress toward `coarse` (0 = all fine, 1 = all coarse), or null when it is not in
  //a band. BOTH levels then draw it, on complementary halves of the dither — the one thing a
  //single slot cannot express, and the reason this returns a pair rather than a weight.
  //
  //Placing one instance in two levels does NOT break the packing invariant above: the pass is
  //still one deterministic linear walk and slotInst still names exactly who is in each slot, so
  //a raycast resolves correctly from either level. It can hit the same instance twice, which
  //pickInstance already handles — it keeps the nearest hit, and both are the same object.
  //
  //The band is symmetric around the threshold so the two sides meet at p = 0.5 with the level
  //swap itself: without that, the picked level's share would jump at the moment _pickLevel
  //changed its mind, which is the pop the fade exists to remove, moved rather than fixed.
  //
  //The ends return null rather than a pair with a zero share, and that is not tidiness. A cut of
  //-0.0 encodes "draw where the dither is below zero" but reads as plain 0.0 in GLSL, which means
  //DRAW EVERYTHING — so a partner at p = 0 would appear at full strength instead of not at all.
  function _lodFade(levels, lvl, cov, band){
    var fine = -1, s = 0, up = levels[lvl + 1];
    if(up && up.meshes.length && up.protos.length && cov < up.screen * (1 + band)){
      fine = lvl; s = up.screen;                       //on the way out of `lvl`
    } else if(lvl > 0 && cov > levels[lvl].screen * (1 - band)){
      fine = lvl - 1; s = levels[lvl].screen;          //just arrived in `lvl`; the last one lingers
    }
    if(fine < 0) return null;
    var lo = s * (1 - band), hi = s * (1 + band);
    var p = (hi - cov) / (hi - lo);
    if(!(p > 0.002) || p >= 0.998) return null;
    var coarse = fine + 1;
    if(!levels[fine].meshes.length || !levels[coarse] || !levels[coarse].meshes.length) return null;
    return {fine: fine, coarse: coarse, p: p};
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
    var wq = new Float32Array(cap * 4);   //(known, depthM, vx, vz) — see _writeWaterCache
    if(entry.xf){
      xf.set(entry.xf); sph.set(entry.sph); hgt.set(entry.hgt); cq.set(entry.cq);
      if(entry.wq) wq.set(entry.wq);
    }
    entry.xf = xf; entry.sph = sph; entry.hgt = hgt; entry.cq = cq; entry.wq = wq;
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
  P._refreshTransforms = function(entry, force, budgetMs){
    var insts = entry.insts, n = insts.length;
    _ensureXformCache(entry, n);
    //An asset-level change (import scale, sink, conform band) moves every instance without
    //altering any record, so the per-record comparison below would find nothing to do.
    var sig = _paramSig(entry);
    if(entry._paramSig !== sig){ entry._paramSig = sig; force = true; }
    var ung = entry._ungrounded || (entry._ungrounded = []);
    if(force){ entry._xfSrc.length = 0; ung.length = 0; entry._ungroundedN = 0; }
    var src = entry._xfSrc, xf = entry.xf, sph = entry.sph, hgt = entry.hgt;
    //Recomputed from scratch, not accumulated: an instance that WAS the tallest can be scaled
    //back down or deleted, and a shadow pad that only ever grows would quietly stop culling.
    //
    //ITS OWN PASS, so that it is always COMPLETE even when the loop below stops early. It costs
    //two multiplies per instance and touches no terrain, and it decides the shadow pad — sizing
    //that off however far a time-sliced fill happened to get would shrink the pad mid-load and
    //cull casters that should be drawing.
    var maxS = 0, i;
    for(i = 0; i < n; i++){
      var mi = insts[i];
      var ms = (mi.scale != null ? mi.scale : 1) * (entry.baseScale || 1) *
               ((mi.scaleXYZ && mi.scaleXYZ[1]) || 1);
      if(ms > maxS) maxS = ms;
    }
    entry._maxScale = maxS || 1;

    //THE FILL IS THE FREEZE. Six to ten getHeightAt per instance is nothing for one tree and a
    //locked-up tab for twenty thousand tufts, and it all used to land in the single frame the
    //asset finished downloading in. With a budget the pass stops when it runs out of time and
    //leaves `_xfSrc` short; _rebin's existing "is the cache shorter than the instance list"
    //check is what brings it back next frame, and tickLod forces that frame to happen.
    //No budget (the default) = the old behaviour, which is what an interactive edit wants.
    var deadline = budgetMs > 0 ? _now() + budgetMs : 0;
    for(i = 0; i < n; i++){
      //Every 256, because Date.now() in the inner loop of the thing we are trying to make fast
      //is its own tax. 256 instances is well under a millisecond of the work below.
      if(deadline && (i & 255) === 0 && i && _now() > deadline) break;
      var inst = insts[i];
      //`&& !ung[i]`: an ungrounded instance's record is unchanged BY DEFINITION — what changed is
      //the terrain under it — so the record comparison alone would never retry it.
      if(_xformEqual(src[i], inst) && !ung[i]) continue;
      //A FLOATING instance's matrix belongs to a-water's buoyant body (ObjectFloat), not to the
      //ground under its record. Recomputing it here would drop the boat onto the seabed it was
      //placed over for a frame every time residency changed.
      if(entry._held && entry._held[i] && src[i]) continue;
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
      if(_dropUngrounded !== !!ung[i]){
        ung[i] = _dropUngrounded ? 1 : 0;
        entry._ungroundedN = (entry._ungroundedN || 0) + (_dropUngrounded ? 1 : -1);
      }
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
      //The instance moved (or is new): whatever water we knew about is stale.
      if(_wantsWater(entry)) this._writeWaterCache(entry, i, inst);
      else entry.wq[i * 4] = 0;
    }
    //Only when the pass actually reached the end — truncating a short cache to `n` would claim
    //the fill was finished and strand every instance the budget cut off at a zero matrix.
    if(i >= n){
      if(src.length > n) src.length = n;
      if(ung.length > n){
        ung.length = n;
        var un = 0;
        for(i = 0; i < n; i++) if(ung[i]) un++;
        entry._ungroundedN = un;
      }
      //Stamp the residency this answer was computed against — ONLY on a complete pass, so a
      //budget-truncated one is retried next frame instead of being taken for the final word.
      entry._groundKey = this._groundKey();
    }
    return src.length >= n;
  };

  //Has the terrain under this entry's ungrounded instances had a chance to change since the last
  //complete pass? Residency, not time: retrying a miss against the same set of resident tiles
  //returns the same miss, and doing that every frame for the instances that fall outside the map
  //would be a per-frame scan of the whole world for nothing.
  P._groundChanged = function(entry){
    if(!entry._ungroundedN) return false;
    return entry._groundKey !== this._groundKey();
  };

  //A key that changes whenever getHeightAt could answer differently: the director becoming ready,
  //and the height cache's residency version. A cache that does not report a version (a test
  //double, an embedder's own) gets a key that changes every call — retried every rebin, which is
  //budgeted and slow rather than silently wrong.
  P._groundKey = function(){
    var d = this.director;
    if(!d) return 'no-director';
    var hc = d.heightCache, v = hc && typeof hc.version === 'number' ? hc.version
                                : (this._noVerTick = (this._noVerTick || 0) + 1);
    //...and in-place rewrites of resident tiles (an editor fold composing sculpt layers, a stale
    //coarse tile re-composed): same residency, different ground. See TileCache.tileTouched.
    var cv = hc && typeof hc.contentVersion === 'number' ? hc.contentVersion : 0;
    return (d._ready ? 'r' : 'x') + ':' + v + ':' + cv;
  };

  //How long a single frame may spend dropping instances onto the terrain during a fill. Small
  //enough to stay inside a 60 Hz frame alongside everything else, large enough that a big scatter
  //layer lands in a second or two rather than trickling in for a minute.
  var XFORM_BUDGET_MS = 4;
  var _now = (typeof performance !== 'undefined' && performance.now)
    ? function(){ return performance.now(); } : function(){ return Date.now(); };

  //--- keeping the drop honest as the terrain sharpens --------------------------------------
  //⚠⚠ THE FLOATING TREES WERE NOT A MISSING TILE, THEY WERE A COARSE ONE. Measured on greenfield:
  //ZERO instances ever landed on `miss`, because the top of the height pyramid covers the whole
  //world and is resident from the first frame. What they landed on was lod 4 or 5 — a box-filtered
  //decimation whose texels are tens of metres across — and that drop was then CACHED for the life
  //of the page (_xformEqual compares the RECORD, and the record never changes; what changed is the
  //ground). Walk into an area and the terrain under them refines to lod 0 while they stay where the
  //coarse answer put them: 5345 instances more than half a metre out, worst 3.41 m. SPAWN in the
  //same place instead and the fine tiles are resident before anything is placed, so it looks
  //perfect. That is exactly the difference Dante reported, and exactly why it read as a one-off.
  //
  //⚠ THE RADIUS NOW ONLY GATES CAMERA-STEP SWEEPS. A residency change sweeps every instance (see
  //_sweepRedrop): the paragraph below was true of the lod 4/5 drop vs a lod 4/5 patch, but the
  //distant rings are drawn from lod 1–3 tiles that are resident well outside 320 m, so far objects
  //sat metres above the drawn ground until you walked up to them. Kept for the history.
  //
  //WHY A RADIUS AROUND THE CAMERA IS THE RIGHT RULE AND NOT MERELY A CHEAP ONE. The terrain you see
  //at distance IS the coarse lod — out there, an object dropped on the coarse height is standing on
  //the surface that is actually being drawn, and re-dropping it would move it OFF the visible
  //ground. The error only becomes a float when the ground beneath it refines, and refinement only
  //happens near the camera. So the near set is not an approximation of the whole set. It is the
  //correct set, and everything outside it is already right.
  //
  //320 m because that is where the correction stops being visible: 1.5 m of lift at 320 m is about
  //three pixels at 720p, so an instance entering the radius is nudged, not popped.
  var REDROP_RADIUS_M = 320;
  //How far the camera must move to earn a sweep on its own. Residency changing is the OTHER
  //trigger and the one that matters while standing still through a load; this one catches walking
  //into ground that was already resident and simply outside the last sweep's circle.
  var REDROP_STEP_M = 24;
  //Below this, re-dropping would move an instance by less than the terrain's own morph.
  var REDROP_EPS_M = 0.05;
  //How many instances one sweep may probe. It has to be capped: arriving somewhere put 29 026
  //instances inside the radius at once, and residency changes on nearly every frame while walking,
  //so an unbounded sweep would be a 29 000-sample terrain scan per frame — the exact cost the
  //transform cache was split out of the bin to abolish. A cursor carries the scan across frames.
  var REDROP_SWEEP_CAP = 4096;

  //The ground height an instance's cached matrix was composed against — the drop, read back. ONE
  //definition, because the sweep below and the objectDrop audit both have to undo exactly what
  //_instanceXform did, and two hand-copies of that arithmetic would drift the day sink or yOffset
  //changed and leave the audit quietly reporting a constant.
  function _placedGroundY(entry, i, inst){
    var sc = (inst.scale != null ? inst.scale : 1) * (entry.baseScale || 1);
    var sY = sc * ((inst.scaleXYZ && inst.scaleXYZ[1]) || 1);
    return entry.xf[i * 16 + 13] + entry.minY * sY + (entry.conform.sinkM || 0) - (inst.yOffset || 0);
  }

  //Is a chunked sweep half finished? It has to beat the rebin throttle the same way a half-finished
  //FILL does, and for the same reason: stop walking mid-sweep and the throttle stops calling _rebin,
  //which is the only thing that advances the cursor — so the tail of the scan would sit there,
  //unswept, until you happened to move again. Measured: the audit caught 0.71 m still floating for
  //exactly this reason, on instances the sweep had simply not reached yet.
  P._sweepPending = function(entry){
    if(entry._sweepAt == null) return false;
    return entry._sweepAt < Math.min(entry.insts.length, entry._xfSrc ? entry._xfSrc.length : 0);
  };

  //Invalidate the cached transform of every nearby instance whose ground has moved under it, so
  //the ordinary budgeted refresh re-drops it. Returns true if anything was marked.
  //
  //One getHeightAt per near instance, and only the ones that actually moved pay the full six-to-ten
  //sample recompute — so this is self-limiting: once an instance has been re-dropped it matches and
  //costs a single memoised sample per sweep thereafter.
  P._sweepRedrop = function(entry, camPos){
    if(!camPos || !entry.xf || !this.director) return false;
    var insts = entry.insts, src = entry._xfSrc, sph = entry.sph, d = this.director;
    var n = Math.min(insts.length, src.length);
    if(!n) return false;
    //A scan already under way keeps going regardless of the triggers — abandoning it half done
    //would leave the far half of an entry permanently unswept whenever the camera kept moving.
    var at = entry._sweepAt == null ? n : entry._sweepAt;
    if(at >= n){
      var key = this._groundKey();
      var p = entry._redropPos;
      if(p && key === entry._redropKey){
        var mx = camPos.x - p.x, mz = camPos.z - p.z;
        if(mx * mx + mz * mz < REDROP_STEP_M * REDROP_STEP_M) return false;
      }
      //RESIDENCY CHANGED → sweep EVERYTHING, not just the near circle. The radius rule below
      //assumed far terrain is drawn from the coarse tile an instance first landed on, but the
      //renderer draws distant rings from mid lods (1–3) that stream in long before you get within
      //320 m — while the instance still sits on the lod 4/5 drop it got at load. That is the
      //"objects float, then snap down as I approach" report: the snap was the instance entering
      //the radius. getHeightAt answers from the finest RESIDENT tile, which is the tile backing
      //the patch being drawn there, so re-dropping on it puts a far object on the visible ground.
      //A camera step alone (same residency) can only have changed what is NEAR, so it stays local.
      entry._sweepAll = key !== entry._redropKey;
      entry._redropKey = key;
      if(p) { p.x = camPos.x; p.z = camPos.z; } else entry._redropPos = {x: camPos.x, z: camPos.z};
      at = 0;
    }
    var end = Math.min(n, at + REDROP_SWEEP_CAP);
    entry._sweepAt = end;

    var r2 = entry._sweepAll ? Infinity : REDROP_RADIUS_M * REDROP_RADIUS_M, hit = 0;
    for(var i = at; i < end; i++){
      var dx = sph[i * 4] - camPos.x, dz = sph[i * 4 + 2] - camPos.z;
      if(dx * dx + dz * dz > r2) continue;
      var inst = insts[i];
      if(!inst || (inst.yMode === 'absolute' && inst.yAbs != null)) continue;
      if(entry._held && entry._held[i]) continue;      //floating: its height is the sea's, not the ground's
      var live = d.getHeightAt(inst.x, inst.z, NaN);
      if(live !== live) continue;                       //still no ground: that is the other fix
      var placed = _placedGroundY(entry, i, inst);
      var stale = Math.abs(live - placed) > REDROP_EPS_M;
      //A CONFORMING instance also cached four corner heights, and a finer tile arriving sharpens
      //the corners without necessarily moving the centre — a tuft on a ridge keeps its origin
      //height and gains a slope. Two opposite corners are enough to notice (a plane through the
      //other pair differs only if the surface is twisted, which a tuft cannot show).
      if(!stale && entry.conform.on && entry.cq && entry.cq[i * 8 + 4] === 1){
        var cq = entry.cq, co = i * 8, hh = cq[co + 5] * 0.5;
        var a = d.getHeightAt(inst.x - hh, inst.z - hh, NaN), b = d.getHeightAt(inst.x + hh, inst.z + hh, NaN);
        if(a === a && Math.abs((a - placed) - cq[co]) > REDROP_EPS_M) stale = true;
        else if(b === b && Math.abs((b - placed) - cq[co + 3]) > REDROP_EPS_M) stale = true;
      }
      if(!stale) continue;
      src[i] = null;                                    //"the record changed" — the refresh re-drops it
      hit++;
    }
    return hit > 0;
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
    for(L = 0; L < levels.length; L++){ levels[L].count = 0; levels[L].castCount = 0; levels[L].slotInst.length = 0; }
    //MOVERS PACK LAST. A floating object (or a plant with its own shadow tile) shares its
    //InstancedMesh with copies that stand still, and the sun's cascades must hold only those:
    //they draw the first `castCount` slots and TerrainSunCSM's tiles draw the rest.
    var held = entry._held, tiled = entry._tiled, late = null;
    entry._mvLv = (held || tiled) ? [] : null;
    if(!insts.length) { this._animSweep(entry, null); this._applyCounts(entry); return; }
    //BEFORE the refresh, so anything the sweep invalidates is re-dropped in this same pass rather
    //than a frame later — a re-drop that lags the bin puts the instance in the level its OLD height
    //chose.
    var swept = this._sweepRedrop(entry, camPos);
    if(!entry.xf || entry._xfSrc.length < insts.length || swept || this._groundChanged(entry))
      this._refreshTransforms(entry, false, XFORM_BUDGET_MS);
    //An instance the fill has not reached yet has an all-zero matrix and a zero-radius sphere.
    //Packing it would draw a degenerate mesh at the origin and, worse, hand it a slot that
    //pickInstance can return. It simply is not there yet, so stop at the end of what is ready —
    //the next frame's rebin picks up where this one left off.
    var ready = Math.min(insts.length, entry._xfSrc.length);

    var multi = levels.length > 1 && camPos;
    var k = (typeof covK === 'number' && covK > 0) ? covK : 1;
    var sph = entry.sph, hgt = entry.hgt;
    var ung = entry._ungroundedN ? entry._ungrounded : null;
    //Cull only when we actually know where the camera is looking. Without a frustum (the initial
    //build, a re-drop before the first tick) every instance is kept, which is the safe answer.
    var planes = camPos ? this._planes : null;
    var pad = planes ? _shadowPad(entry) : 0;
    if(this._maxDrawM == null) this._resolveDrawDistance();
    var maxD = planes ? this._maxDrawM : 0;
    var maxD2 = maxD > 0 ? maxD * maxD : 0;
    //AFTER `planes`, and that is not cosmetic: `var` hoists, so reading it above its assignment
    //silently gave undefined, which took the else branch and disabled the distance fade entirely
    //while every test still passed.
    //
    //No band (start == end, the derived default) means fadeSpan 0, which short-circuits every
    //fade test below — so a world that never sets a draw distance pays nothing for this.
    var fadeStart = this._fadeStartM, fadeSpan = planes ? (this._maxDrawM - fadeStart) : 0;
    if(!(fadeSpan > 0)) fadeSpan = 0;
    var needDist = multi || fadeSpan > 0;
    //Streamed entries report which levels their instances want (nearest distance per level), for
    //ObjectScene's streamer. Measured BEFORE the frustum test: what is behind you is one turn away.
    var want = entry._stream ? entry._want : null;
    var ahead = want ? this._ahead : null;
    if(want){ for(L = 0; L < want.length; L++) want[L] = Infinity; }
    var cen = this._census ? (this._census[entry.assetId] = {hidden: 0, distance: 0, drawn: 0,
      noGround: 0, insts: insts.length, plane: [0, 0, 0, 0, 0, 0], pad: pad}) : null;
    if(cen) cen.filling = insts.length - Math.min(insts.length, entry._xfSrc.length);
    //ANIMATED instances (inst.anim, or its asset's default, names a clip the asset has) take no instanced slot at all:
    //they are drawn as their own skinned clone (see "animated instances" below). They still go
    //through every gate here — hidden, ungrounded, culled — so they appear and vanish exactly
    //when an instanced copy would. `animAlive` is every animated instance that still exists,
    //drawn or not, so a culled one keeps its clone (and its place in the clip) for when it returns.
    var hasClips = !!(entry.assetRef && entry.assetRef._clips);
    var animAlive = hasClips ? {} : null, an;
    if(entry._anim) for(var ak in entry._anim.byId) entry._anim.byId[ak].shown = false;
    for(var i = 0; i < ready; i++){
      var inst = insts[i];
      an = hasClips ? _animClip(entry, inst) : null;
      if(an) animAlive[inst.id] = 1;
      //A hidden instance (the live erase preview) simply takes no slot — cheaper than the old
      //zero-scale matrix, and it keeps the slot→instance map honest for picking.
      if(this._hidden && this._hidden[inst.id]) { if(cen) cen.hidden++; continue; }
      //No ground under it yet. NOT the same as culled: it is a real instance whose position is not
      //known, and drawing it would put it at sea level (see _dropUngrounded). It takes no slot,
      //exactly like an instance the fill has not reached, and appears when its tile arrives.
      if(ung && ung[i]) { if(cen) cen.noGround++; continue; }
      if(want && camPos){
        var wx = sph[i * 4] - camPos.x, wy = sph[i * 4 + 1] - camPos.y, wz = sph[i * 4 + 2] - camPos.z;
        var wd = Math.sqrt(wx * wx + wy * wy + wz * wz);
        if(ahead){
          var ax2 = sph[i * 4] - ahead.x, ay2 = sph[i * 4 + 1] - ahead.y, az2 = sph[i * 4 + 2] - ahead.z;
          var ad = Math.sqrt(ax2 * ax2 + ay2 * ay2 + az2 * az2);
          if(ad < wd) wd = ad;
        }
        if(!(maxD2 > 0) || wd * wd <= maxD2 * PREFETCH_REACH * PREFETCH_REACH){
          var near = Math.max(0, Math.min(wd / PREFETCH_REACH, wd - PREFETCH_MIN_M));
          var wl = multi ? _desiredLevel(levels, _coverage(hgt[i], near, k)) : 0;
          if(wd < want[wl]) want[wl] = wd;
        }
      }
      if(planes && !_instanceVisible(planes, sph[i * 4], sph[i * 4 + 1], sph[i * 4 + 2],
                                     sph[i * 4 + 3], pad, maxD2, camPos.x, camPos.y, camPos.z)) {
        //Only when armed by objectCull(): re-run the tests to name WHICH one rejected it. A
        //report that says "3000 culled" and not "3000 culled BY THE NEAR PLANE" is a number, not
        //an answer — and this bug hid for a whole feature behind exactly that kind of number.
        if(cen) _tallyReject(cen, planes, sph, i, pad, maxD2, camPos);
        continue;
      }

      if(an){ this._animShow(entry, i, inst, an); if(cen) cen.drawn++; continue; }

      var lvl = 0, cov = 1e9, dist = 0;
      if(needDist){
        var dx = sph[i * 4] - camPos.x, dy = sph[i * 4 + 1] - camPos.y, dz = sph[i * 4 + 2] - camPos.z;
        dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
      }
      if(multi){
        cov = _coverage(hgt[i], dist, k);
        lvl = entry._stream ? _nearestDrawn(levels, _desiredLevel(levels, cov)) : _pickLevel(levels, cov);
      }
      if(lvl >= 0 && !levels[lvl].meshes.length) lvl = entry._stream ? _nearestDrawn(levels, lvl) : 0;
      //A streamed instance whose level (or anything coarser) has not arrived yet: not drawn. Its
      //demand was already recorded above, so the streamer is fetching it.
      if(lvl < 0){ if(cen) cen.waiting = (cen.waiting || 0) + 1; continue; }
      lv = levels[lvl];
      //Counted once per INSTANCE, not per placement: a crossfading instance fills a slot in two
      //levels, and a census that said 12 000 drawn out of 10 000 placed would be reporting the
      //implementation rather than the picture.
      if(cen) cen.drawn++;

      //How much of this instance the draw-distance band throws away. Zero — draw it whole — is
      //what every instance gets when no band is set, which is the default.
      var cut = 0;
      if(fadeSpan > 0 && dist > fadeStart) cut = Math.min(1, (dist - fadeStart) / fadeSpan);

      //THE TWO FADES DO NOT COMPOSE, so the distance one wins outright. A crossfading pair is
      //complementary by construction — it has to be, or the object holes — and dimming both
      //halves by a third quantity destroys exactly that property. An instance far enough out to
      //be dissolving is at its coarsest level anyway, where a level swap is the least visible
      //thing about it.
      if(entry._mvLv && ((held && held[i]) || (tiled && tiled[i]))){
        entry._mvLv[i] = lv;
        var mp = (cut > 0 || !multi) ? null : _lodFade(levels, lvl, cov, LOD_FADE_BAND);
        (late || (late = [])).push(mp ? {lv: levels[mp.fine], i: i, cut: mp.p} : {lv: lv, i: i, cut: cut});
        if(mp) late.push({lv: levels[mp.coarse], i: i, cut: -mp.p});
      } else if(cut > 0 || !multi){
        this._place(entry, lv, i, inst, cut);
      } else {
        var pair = _lodFade(levels, lvl, cov, LOD_FADE_BAND);
        if(!pair){
          this._place(entry, lv, i, inst, 0);
        } else {
          //Positive cut discards the low half of the dither, negative the high half: between
          //them they cover every pixel exactly once.
          this._place(entry, levels[pair.fine], i, inst, pair.p);
          this._place(entry, levels[pair.coarse], i, inst, -pair.p);
        }
      }
    }
    for(L = 0; L < levels.length; L++) levels[L].castCount = levels[L].count;
    if(late) for(var li = 0; li < late.length; li++) this._place(entry, late[li].lv, late[li].i, insts[late[li].i], late[li].cut);
    this._animSweep(entry, animAlive);
    this._applyCounts(entry);
    entry._binPos = camPos ? { x: camPos.x, y: camPos.y, z: camPos.z } : null;
    entry._binK = k;
    entry._binCount = (entry._binCount || 0) + 1;
  };

  //Copy one instance into `lv`'s next free slot, at a given fade cut. Split out of the bin
  //because a crossfading instance is placed TWICE — once into each side of the swap — and the
  //two placements must be identical in every respect but the cut, or the halves of a dissolve
  //sit at different heights or conform to different ground.
  P._place = function(entry, lv, i, inst, cut){
    var slot = lv.count++;
    lv.slotInst.push(inst);
    _wx.fromArray(entry.xf, i * 16);
    for(var pi = 0; pi < lv.meshes.length; pi++){
      _m.multiplyMatrices(_wx, lv.protos[pi].cl);
      lv.meshes[pi].setMatrixAt(slot, _m);
    }
    if(lv.attrF){
      var fa = lv.attrF.array, fo = slot * 4, sk = this._skyCache(entry), so3 = i * 3;
      fa[fo] = cut;
      if(sk){ fa[fo + 1] = sk[so3]; fa[fo + 2] = sk[so3 + 1]; fa[fo + 3] = sk[so3 + 2]; }
      else { fa[fo + 1] = 0; fa[fo + 2] = 0; fa[fo + 3] = 0; }
    }
    if(lv.attrW){
      var wq = entry.wq, wo = i * 4, ws = slot * 4;
      //Not known yet (water tiles still streaming, or the toggle was ticked after the transforms
      //were cached): ask again now. A lookup in a warm cache, and only ever for current assets.
      if(wq[wo] === 0) this._writeWaterCache(entry, i, inst);
      lv.attrW.array[ws]     = wq[wo];
      lv.attrW.array[ws + 1] = wq[wo + 1];
      lv.attrW.array[ws + 2] = wq[wo + 2];
      lv.attrW.array[ws + 3] = wq[wo + 3];
    }
    if(lv.attrH){
      var cq = entry.cq, so = slot * 4, co = i * 8;
      lv.attrH.array[so]     = cq[co];
      lv.attrH.array[so + 1] = cq[co + 1];
      lv.attrH.array[so + 2] = cq[co + 2];
      lv.attrH.array[so + 3] = cq[co + 3];
      lv.attrP.array[so]     = cq[co + 4];
      lv.attrP.array[so + 1] = cq[co + 5];
      lv.attrP.array[so + 2] = cq[co + 6];
      lv.attrP.array[so + 3] = cq[co + 7];
    }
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
        (im.userData || (im.userData = {}))._alandCastCount = lv.castCount;
        im.visible = lv.count > 0;
        if(lv.count) _markRange(im.instanceMatrix, 0, lv.count * 16);
      }
      if(lv.attrF && lv.count) _markRange(lv.attrF, 0, lv.count * 4);
      if(lv.attrW && lv.count) _markRange(lv.attrW, 0, lv.count * 4);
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
  //THE GATE READ THE WRONG QUATERNION, and that is the whole "objects vanish when I turn" bug.
  //`camera.quaternion` is the camera's LOCAL rotation. A-Frame nests the three camera UNDER the
  //entity's object3D and look-controls rotates the ENTITY (land-terrain.js says so where it hunts
  //for a-starry-sky's light target), so the nested camera's own quaternion is identity for ever.
  //`turned` was therefore always false and the cull was only ever re-evaluated on TRANSLATION:
  //turn on the spot and every instance stayed binned for the facing you had already left — what
  //was now in front of you had been culled and stayed culled until you walked 1.5 m. The shadow
  //maps went with it, because `count` is shared with the cascade pass. World quaternion, not local.
  P.tickLod = function(camPos, camera){
    this._drainWarm();
    this._animTick();
    if(!camPos) return;
    //Buoyant objects first: the pose a-water solved last tick is written into the cache here, and
    //each moved entry has its bin throttle cleared so the loop below repacks it.
    if(ALand.runtime.ObjectFloat){
      if(!this._float) this._float = new ALand.runtime.ObjectFloat(this);
      this._float.tick();
    }
    var k = 1;
    if(camera && camera.isPerspectiveCamera && camera.fov) k = 1 / (2 * Math.tan(camera.fov * Math.PI / 360));
    this._updateFrustum(camera);
    var q = camera ? camera.getWorldQuaternion(_camQ) : null;
    //Into the same ORIGIN space the sphere centres and the frustum planes live in. The planes were
    //already corrected (_updateFrustum); the camera POSITION never was, so the distance cull and
    //the LOD distance were measuring from the wrong point by the group's offset. Harmless while
    //a-land-terrain sits at the world origin — which is what it is documented to be, and exactly
    //why this would have waited to bite someone.
    camPos = this._toOriginSpace(camPos);
    this._trackVelocity(camPos);
    for(var id in this._byAsset){
      if(!this._byAsset.hasOwnProperty(id)) continue;
      var entry = this._byAsset[id];
      if(!entry.insts.length || !_hasMeshes(entry)) continue;
      //A fill in progress must not be gated: the throttle exists to skip work that would produce
      //the same answer, and this one would not — there are instances that are not on the ground
      //yet. Standing still while a scatter layer loads must still make it appear.
      //Residency moving under a STILL camera counts too: tiles stream in for seconds after a load
      //with nobody touching the mouse, and gating the re-drop sweep on camera motion left every
      //object on its first, coarse drop — floating — until you started walking toward it.
      var filling = (entry._xfSrc && entry._xfSrc.length < entry.insts.length) ||
                    this._groundChanged(entry) || this._sweepPending(entry) ||
                    (entry.xf && entry._redropKey !== this._groundKey());
      var prev = filling ? null : entry._binPos;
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
      var before = _levelCounts(entry), beforeAll = _drawnCount(entry);
      this._rebin(entry, camPos, k);
      if(q) entry._binQ = { x: q.x, y: q.y, z: q.z, w: q.w };
      //The caster SET is the same objects, but which mesh each draws — or whether it draws at
      //all — may have changed. Only then: with rotation in the gate, an unconditional signal
      //would restage a 4096²/8192² EVSM cascade every time the mouse moved.
      //Round-robin, not all-at-once: a re-cull is content staleness, and borrowing the sun's
      //escalation re-rendered every cascade on every frame the camera swung.
      if(entry._tileSwap){
        //A plant moved between the cascades and its own tile: swap it in every cascade at once.
        entry._tileSwap = false;
        if(this.director && this.director.invalidateSunShadowMaps) this.director.invalidateSunShadowMaps();
      } else if(_countsDiffer(before, entry) && this.director){
        if(this.director.invalidateSunShadowObjects) this.director.invalidateSunShadowObjects();
        else if(this.director.invalidateSunShadowMaps) this.director.invalidateSunShadowMaps();
      } else if(beforeAll !== _drawnCount(entry) && this.director && this.director.invalidateLightShadows){
        this.director.invalidateLightShadows();   //only a mover came or went: no cascade holds it
      }
    }
    //ObjectScene's streamer reads the demand the re-bins just measured (see _rebin `want`).
    if(this._afterTick) this._afterTick(camPos);
  };

  //Smoothed camera velocity (origin space, m/s) and the look-ahead point it implies, both on the
  //instancer for _rebin's demand and ObjectScene's wake-up check. A gap of over a second (a tab in
  //the background, a teleport) is not a velocity: it resets instead.
  P._trackVelocity = function(camPos){
    var t = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    var last = this._camLast, v = this._camVel || (this._camVel = {x: 0, y: 0, z: 0});
    if(last){
      var dt = (t - last.t) / 1000;
      var jx = camPos.x - last.x, jy = camPos.y - last.y, jz = camPos.z - last.z;
      //Over 300 m/s is a teleport (a spawn point, a jump to a pin), not flight.
      if(dt > 1 || dt <= 0 || (jx * jx + jy * jy + jz * jz) > (300 * dt) * (300 * dt)){ v.x = v.y = v.z = 0; }
      else if(dt > 0.004){
        var a = Math.min(1, dt / 0.35);              //~0.35 s of smoothing
        v.x += ((camPos.x - last.x) / dt - v.x) * a;
        v.y += ((camPos.y - last.y) / dt - v.y) * a;
        v.z += ((camPos.z - last.z) / dt - v.z) * a;
      } else return;
    }
    this._camLast = {x: camPos.x, y: camPos.y, z: camPos.z, t: t};
    var ax = v.x * LOOKAHEAD_S, ay = v.y * LOOKAHEAD_S, az = v.z * LOOKAHEAD_S;
    var len = Math.sqrt(ax * ax + ay * ay + az * az);
    if(len > LOOKAHEAD_MAX_M){ var f = LOOKAHEAD_MAX_M / len; ax *= f; ay *= f; az *= f; }
    this._ahead = len > 1 ? {x: camPos.x + ax, y: camPos.y + ay, z: camPos.z + az} : null;
  };

  //What the sun's CASCADES draw of each level — movers are not in them (see _rebin).
  function _levelCounts(entry){
    var out = [];
    for(var L = 0; L < entry.levels.length; L++) out.push(entry.levels[L].castCount || 0);
    return out;
  }
  function _countsDiffer(before, entry){
    for(var L = 0; L < entry.levels.length; L++) if(before[L] !== (entry.levels[L].castCount || 0)) return true;
    return false;
  }
  function _drawnCount(entry){
    var n = 0;
    for(var L = 0; L < entry.levels.length; L++) n += entry.levels[L].count;
    return n;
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
    //updateWorldMatrix(true, …) rather than updateMatrixWorld(): the camera's own matrix is not
    //the stale one under A-Frame, its PARENT's is — the entity that holds the look rotation. But
    //updateWorldMatrix is Object3D's, and only THREE.Camera's updateMatrixWorld maintains the
    //inverse, so refreshing ancestors means doing the inverse by hand.
    camera.updateWorldMatrix(true, false);
    camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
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
    if(this._maxDrawM == null) this._resolveDrawDistance();
  };

  //--- draw distance -------------------------------------------------------------------------
  //HOW FAR OBJECTS DRAW, as a fade BAND rather than a number: full size at `start`, dithered out
  //to nothing by `end`, gone past it. Two numbers because one is a popping ring — the cull has to
  //happen somewhere, and the only way for that somewhere not to be visible is to arrive at it
  //already transparent.
  //
  //Authored wins outright and is never rescaled (the rule _refreshFades follows for the terrain's
  //fades). The derived default is the farthest sun cascade, since nothing past it can contribute
  //to the picture OR to a shadow in it — and it derives `start` EQUAL to `end`, i.e. no fade at
  //all, so a world that never calls the setter renders exactly as it did before this existed.
  P._resolveDrawDistance = function(){
    var a = this._drawAuthored;
    if(a){ this._fadeStartM = a.start; this._maxDrawM = a.end; return; }
    var C = ALand.core && ALand.core.csm;
    var cc = C && C.DEFAULTS && C.DEFAULTS.cascades;
    var far = 1024;
    if(cc && cc.length) far = cc[cc.length - 1].extent;
    this._maxDrawM = far;
    this._fadeStartM = far;
  };

  //Set the whole world's object draw distance, in metres. `endM` alone gives a sensible fade band
  //(the last tenth); pass both to place the band yourself. null/undefined restores the derived
  //default. Returns the resolved pair.
  //
  //Every entry's bin cache is dropped, not just marked: the gate is a 1.5 m throttle, so without
  //this the new distance would take effect whenever the player next happened to walk far enough,
  //which reads as "the setting does nothing" for as long as they stand still.
  P.setDrawDistance = function(startM, endM){
    if(startM == null && endM == null){
      this._drawAuthored = null;
    } else {
      if(endM == null){ endM = startM; startM = endM * 0.9; }
      startM = +startM; endM = +endM;
      if(!(endM > 0) || !isFinite(endM) || !(startM >= 0) || !isFinite(startM)){
        console.warn('[a-land] setDrawDistance: need positive metres, got ' + startM + ',' + endM);
        return this.drawDistance();
      }
      //A band that runs backwards would make `fade` climb with distance. Collapse rather than
      //swap: the caller meant a cut at `end`, and silently reordering their arguments would hide
      //the typo instead of showing it.
      if(startM > endM) startM = endM;
      this._drawAuthored = {start: startM, end: endM};
    }
    this._resolveDrawDistance();
    for(var id in this._byAsset){
      if(!this._byAsset.hasOwnProperty(id)) continue;
      this._byAsset[id]._binPos = null;
      this._byAsset[id]._binQ = null;
    }
    return this.drawDistance();
  };

  //The resolved pair, and whether it was authored or derived — so the knob is falsifiable from
  //its own readout rather than from the caller's memory of what they set.
  P.drawDistance = function(){
    if(this._maxDrawM == null) this._resolveDrawDistance();
    return {startM: this._fadeStartM, endM: this._maxDrawM,
            source: this._drawAuthored ? 'authored' : 'derived from the farthest sun cascade'};
  };

  //World space -> the group's origin space, which is what every cached sphere centre and every
  //corrected frustum plane is in. Returns a scratch vector, so callers must not retain it.
  //A no-op (and returns the input) before the first _updateFrustum, when the offset is unknown.
  P._toOriginSpace = function(worldPos){
    var g = this._groupPos;
    if(!g) return worldPos;
    return _camLocal.set(worldPos.x - g.x, worldPos.y - g.y, worldPos.z - g.z);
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

  //One float per slot: how much of this instance to throw away (see ObjectMaterial's FADE_DECL
  //for why it is "cut" and not "keep"). Unconditional, unlike the conform pair — every asset can
  //reach the draw distance, and four bytes per instance is not a thing to make conditional.
  //THE WATER OVER EACH INSTANCE, for the underwater current (glsl/wind/wind.glsl currentBendW).
  //Only for assets with config.current: everything else carries no attribute and pays nothing.
  //Per level, like the fade cut, because an instance sits in a different slot in each level.
  //`build` is true while the level's meshes are being made (they bind it themselves); otherwise
  //the live inspector path binds or drops it on the existing view geometries.
  P._syncWaterAttr = function(entry, lv, n, build){
    var want = _wantsWater(entry) && typeof THREE !== 'undefined' && n > 0;
    var pi;
    if(!want){
      if(lv.attrW){
        lv.attrW = null;
        for(pi = 0; pi < lv.protos.length; pi++)
          if(lv.protos[pi].geo && lv.protos[pi].geo.attributes.aAlandWater) lv.protos[pi].geo.deleteAttribute('aAlandWater');
      }
      return;
    }
    if(!lv.attrW || lv.attrW.count < n){
      lv.attrW = new THREE.InstancedBufferAttribute(new Float32Array(n * 4), 4);
      lv.attrW.setUsage(THREE.DynamicDrawUsage);
      if(!build) for(pi = 0; pi < lv.protos.length; pi++)
        if(lv.protos[pi].geo) lv.protos[pi].geo.setAttribute('aAlandWater', lv.attrW);
      //A fresh buffer is all zeros = "unknown", which _place refills as instances are placed.
      if(!build && entry.wq) for(var k = 0; k < entry.wq.length; k += 4) entry.wq[k] = 0;
    }
  };

  //Sample the water over instance `i` into entry.wq: (known, depthM, vx, vz).
  //  1  known wet: depthM = the surface's height above the plant's BASE, in metres
  // -1  known dry: no water here, so the current has nothing to move
  //  0  not known: no water data has reached this point yet — retried on the next placement
  //
  //DEPTH RELATIVE TO THE BASE, not a world Y: the base and the surface are both read in the
  //terrain's frame here (the cached transform was dropped onto getHeightAt), so the difference is
  //right whatever offset the terrain entity sits at, and the shader adds it to its own base.
  //
  //Sources, best first: the exported water solve (director.getWaterAt — sea, lakes and rivers,
  //with the solved flow, and the same water a-restless-ocean draws), then the world's sea level.
  P._writeWaterCache = function(entry, i, inst){
    var wq = entry.wq, o = i * 4, d = this.director;
    wq[o] = 0; wq[o + 1] = 0; wq[o + 2] = 0; wq[o + 3] = 0;
    if(!d || !inst || !(entry.spanY > 0)) return;
    var sY = entry.hgt[i] / entry.spanY;
    var baseY = entry.xf[i * 16 + 13] + entry.minY * (sY > 0 ? sY : 1);
    var w = d.getWaterAt ? d.getWaterAt(inst.x, inst.z) : null;
    if(w && isFinite(w.level)){
      var dep = w.level - baseY;
      wq[o] = dep > 0 ? 1 : -1; wq[o + 1] = dep;
      wq[o + 2] = isFinite(w.vx) ? w.vx : 0; wq[o + 3] = isFinite(w.vz) ? w.vz : 0;
      return;
    }
    //Known dry to the solve. Only trusted when the solve exists AND has streamed this point —
    //waterKnownAt is false for "not loaded yet", which must not read as dry.
    if(d.waterKnownAt && d.waterKnownAt(inst.x, inst.z)){ wq[o] = -1; return; }
    var sea = _seaLevelM(d);
    if(sea !== null){
      var ds = sea - baseY;
      wq[o] = ds > 0 ? 1 : -1; wq[o + 1] = ds;
    }
  };

  //THE INSTANCE'S OWN SKY, per instance index, packed for the fade attribute's yzw: (1 + bottom·
  //65536 + mid·256 + top) with each sample a byte (0 = no data), the box's bottom Y, its height.
  //From the director's table (lighting-objects.json / a live bake: {byId: {id: [bottom, mid, top,
  //bottomY, height]}}), keyed by instance id — so a re-bake, a new table or a grown instance list
  //rebuilds it, and the bin only ever copies three floats. null when there is no table.
  P._skyCache = function(entry){
    var d = this.director, T = d && d._objectSkyTable;
    if(!T || !T.byId) return null;
    var insts = entry.insts, n = insts.length;
    if(entry._sky && entry._skyGen === d._objectSkyGen && entry._skyN === n) return entry._sky;
    var out = new Float32Array(n * 3), by = T.byId;
    for(var i = 0; i < n; i++){
      var r = insts[i] && by[insts[i].id];
      if(!r) continue;                                  //0 = no data: the shader's fallback
      var b = Math.round(Math.max(0, Math.min(1, r[0])) * 255);
      var m = Math.round(Math.max(0, Math.min(1, r[1])) * 255);
      var t = Math.round(Math.max(0, Math.min(1, r[2])) * 255);
      out[i * 3] = 1 + b * 65536 + m * 256 + t;
      out[i * 3 + 1] = +r[3] || 0;
      out[i * 3 + 2] = +r[4] || 0;
    }
    entry._sky = out; entry._skyGen = d._objectSkyGen; entry._skyN = n;
    return out;
  };

  //The director has a new object-sky table (or none): re-pack every entry on the next tick.
  P.objectSkyChanged = function(){
    for(var id in this._byAsset){
      if(!this._byAsset.hasOwnProperty(id)) continue;
      this._byAsset[id]._sky = null;
      this._byAsset[id]._binPos = null;
      this._byAsset[id]._binQ = null;
    }
  };

  P._ensureFadeAttr = function(lv, n){
    if(typeof THREE === 'undefined') { lv.attrF = null; return; }
    if(!lv.attrF || lv.attrF.count < n){
      //4 wide: x = the fade cut, yzw = the instance's OWN SKY (packed samples, bottom Y,
      //height — see _skyCache and ObjectMaterial SKYVIS_GLSL). One attribute, not two: adopted
      //programs already use 13–15 of the 16 vertex attributes WebGL guarantees.
      lv.attrF = new THREE.InstancedBufferAttribute(new Float32Array(n * 4), 4);
      lv.attrF.setUsage(THREE.DynamicDrawUsage);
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
    //Same miss-is-not-a-height rule as the drop (see _dropUngrounded), and it matters MORE here:
    //these four numbers are stored as DIFFERENCES from the centre, so one corner landing on an
    //unloaded tile would read `0 − gy` — the full depth of the ground below sea level — and the
    //conform shader would rip that corner of the object down to meet it. Fall back to the centre
    //height, which flattens the quad instead: an object that does not bend, rather than one torn
    //apart, for the frames before its neighbour tile lands.
    var gy = d.getHeightAt(x, z, NaN);
    if(gy !== gy) gy = 0;
    //Corner order matches the shader's bilinear: (-x,-z) (+x,-z) (-x,+z) (+x,+z).
    cq[o]     = d.getHeightAt(x - h, z - h, gy) - gy;
    cq[o + 1] = d.getHeightAt(x + h, z - h, gy) - gy;
    cq[o + 2] = d.getHeightAt(x - h, z + h, gy) - gy;
    cq[o + 3] = d.getHeightAt(x + h, z + h, gy) - gy;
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
      //…and sway with us, for exactly the reason stated above about conform: an object that
      //moves while its shadow stays put is worse than one that does not move at all, because
      //the shadow is what tells you the motion is fake. attachWind takes the source material so
      //the twin shares its plant vector BY REFERENCE — one setWindPlant reaches both, and the
      //inspector cannot leave them disagreeing.
      if(OM && OM.attachWind) OM.attachWind(dm, m);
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
      if(!_hasMeshes(entry)) continue;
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
      var im = _instancedMesh(p.geometry, ghost, cap);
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
    return this.syncGroups(ALand.runtime.ObjectInstancer.groupByAsset(plan), resolveAsset);
  };

  //Group a plan ([{layerId, instances}]) into assetId -> [instances]. Separate from sync so a
  //caller that syncs REPEATEDLY over the same plan — the streaming loader, which re-syncs each
  //time a GLB lands — can group once and hand back the SAME arrays every call. That array
  //identity is what lets syncGroups below tell "already built" from "changed".
  ALand.runtime.ObjectInstancer.groupByAsset = function(plan){
    var byAsset = {};
    for(var i = 0; i < plan.length; i++){
      var insts = plan[i].instances || [];
      for(var j = 0; j < insts.length; j++){
        var inst = insts[j];
        if(!inst || !inst.assetId) continue;
        (byAsset[inst.assetId] = byAsset[inst.assetId] || []).push(inst);
      }
    }
    return byAsset;
  };

  //Reconcile against an already-grouped plan. Returns how many assets it actually (re)built.
  P.syncGroups = function(byAsset, resolveAsset){
    this._hidden = null;   //an authoritative recompute supersedes any live erase preview
    this.clearPreview();   //…and any in-progress Line/Path ghost
    //Drop assets no longer placed.
    for(var id in this._byAsset){
      if(!this._byAsset.hasOwnProperty(id)) continue;
      if(!byAsset[id]){ this._disposeMeshes(this._byAsset[id]); delete this._byAsset[id]; }
    }
    //Build/refresh each placed asset.
    var built = 0;
    for(var aid in byAsset){
      if(!byAsset.hasOwnProperty(aid)) continue;
      var asset = resolveAsset ? resolveAsset(aid) : null;
      if(!asset || !asset.scene){
        //Not resolvable YET is the ordinary case while assets are still downloading, and it is
        //indistinguishable here from "deleted" — both mean nothing to draw. Neither builds.
        if(this._byAsset[aid]){ this._disposeMeshes(this._byAsset[aid]); delete this._byAsset[aid]; }
        continue;
      }
      //ALREADY BUILT, UNCHANGED. Without this the streaming loader is quadratic: re-syncing on
      //each of forty arrivals would rebuild all thirty-nine assets that were already standing,
      //re-adopting materials and re-dropping every instance onto the terrain each time.
      //Identity, not contents — see groupByAsset for why that is safe here.
      var have = this._byAsset[aid];
      if(have && have.assetRef === asset && have.insts === byAsset[aid] && have.meshCap) continue;
      this._build(this._entryFor(aid, asset), byAsset[aid]);
      built++;
    }
    return built;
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
    //Animated instances are their own (skinned) meshes, not instanced slots.
    var ah = this._animPick(raycaster);
    if(ah && ah.distance < bestDist){ bestDist = ah.distance; best = ah.instance; }
    return best ? { instance: best, distance: bestDist } : null;
  };

  //Recompute every instance's matrix in place (the terrain under them changed). Cheaper than
  //a full sync — no mesh rebuild, just a re-bin, which rewrites the matrices and the conform
  //quads sampled from the ground that just moved.
  P.redrop = function(){
    for(var id in this._byAsset){
      if(!this._byAsset.hasOwnProperty(id)) continue;
      var entry = this._byAsset[id];
      if(!_hasMeshes(entry)) continue;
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
  //--- the readout ---------------------------------------------------------------------
  //WHICH TEST REJECTED THESE INSTANCES? Everything above can drop an instance for six different
  //reasons and, until this existed, all six looked the same from outside: fewer trees. The gate
  //bug in tickLod survived a whole feature behind that — the counts were plausible, the cull was
  //correct, and the only wrong thing was HOW OFTEN it ran, which no count could show.
  //
  //So this arms a census, forces one bin at the CURRENT camera, and reports the census — plus
  //`rebins`, because an entry that has binned once since it was built is the signature of a gate
  //that never fires, and that is the fact that would have named the bug on day one.
  //--- animated instances ----------------------------------------------------------------
  //
  //AN InstancedMesh CANNOT PLAY A CLIP. Every copy shares one skeleton-less draw, so a rigged
  //model placed through the path above stands in its bind pose (see _warnDropped's note) and a
  //node-animated one (a windmill's sails) never turns. An instance whose record says
  //`anim: {clip, speed, sync}` therefore leaves the instanced path entirely and is drawn as its
  //OWN clone of the asset's scene, with its own AnimationMixer.
  //
  //That costs a draw call per mesh per animated instance, so it is for the tens (windmills, flags,
  //a few animals), not a forest — a crowd wants baked vertex-animation textures, a different
  //feature. To keep the tens cheap:
  //  · the bin above decides visibility exactly as for an instanced copy (hidden / ungrounded /
  //    frustum / draw distance), and a clone that is not shown is not ticked;
  //  · the transform is the instancer's own cached one (entry.xf), so ground drop, scale, tilt,
  //    sink and buoyancy are the same answer the instanced copy would have had;
  //  · geometry and materials are SHARED with the asset (a clone copies only nodes and the
  //    skeleton), so adopted materials, wind, cutout and fog come along for free.
  //GROUND CONFORM is baked, not shaded. The shader path reads per-INSTANCE attributes
  //(USE_INSTANCING-guarded in ObjectMaterial, so the shared material is safe on a plain mesh and
  //simply skips it). A clone instead gets its OWN position buffer with the bend written in on the
  //CPU — see _animConform — measured on the clip's FIRST FRAME, so the skeleton animates from a
  //base that is already welded to the slope. Being geometry, every pass (lit, sun caster, light
  //depth, clay) sees the same bend, which is the rule the shader version exists to keep.
  //What a clone still does NOT get: the distance-fade dither (a per-instance attribute too), so it
  //pops at the draw distance instead of dissolving.
  //
  //SHADOWS. A clone is NOT a cascade caster: it is a mover, and gets a shadow tile of its own
  //redrawn every frame (collectMovers below, TerrainSunCSM._renderMovers). It used to ask for a
  //cascade refresh at 12 Hz, which was both a 4096² pass several times a second for ever and
  //still too slow: anything quick was drawn against an older pose and wore its own old shadow.
  var ANIM_MAX_DT = 0.1;    //a background tab must not fast-forward every clip by minutes

  function _hashId(str){
    var h = 2166136261;
    for(var i = 0; i < str.length; i++){ h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0) / 4294967296;
  }

  //The animation an instance plays: its own `anim` when it has one (`{clip: null}` = this one
  //stands still), else its ASSET's default (config.anim, set in Configure), else — an asset that
  //carries clips and was never told otherwise — its FIRST clip. An animated asset is imported to
  //move (a flag, a windmill); making each placed copy opt in left them all frozen. Asset
  //`config.anim = {clip: null}` turns the default off.
  //`?anim=off` on the page URL draws every object still (instanced): a way back into a world
  //whose animated objects are suspected of stalling the GPU, without editing the project.
  var _ANIM_OFF = (function(){
    try { return /[?&]anim=off\b/.test(window.location.search); } catch(e){ return false; }
  })();
  function _animOf(entry, inst){
    if(_ANIM_OFF) return null;
    if(inst.anim) return inst.anim;
    var cfg = entry.assetRef && entry.assetRef.config, d = cfg && cfg.anim;
    if(d) return d;
    var clips = entry.assetRef && entry.assetRef._clips;
    return (clips && clips.length) ? { clip: clips[0].name, speed: 1, sync: false } : null;
  }

  //The clip an instance plays, or null (none, or a name this asset does not have — a re-import
  //that renamed its clips falls back to drawing instanced, never to drawing nothing).
  function _animClip(entry, inst){
    var a = _animOf(entry, inst);
    if(!a || !a.clip) return null;
    var clips = entry.assetRef._clips;
    for(var i = 0; i < clips.length; i++) if(clips[i].name === a.clip) return clips[i];
    return null;
  }

  //SkeletonUtils.clone, transcribed (three's examples aren't in the A-Frame build): Object3D.clone
  //copies the hierarchy but leaves every SkinnedMesh bound to the SOURCE's bones, so all clones
  //would dance one skeleton. Walk source and clone in parallel and rebind each skeleton to the
  //clone's own bones.
  function _parallel(a, b, cb){
    cb(a, b);
    for(var i = 0; i < a.children.length && i < b.children.length; i++) _parallel(a.children[i], b.children[i], cb);
  }
  function _cloneRig(source){
    var clone = source.clone();
    var toSrc = new Map(), toClone = new Map();
    _parallel(source, clone, function(s, c){ toSrc.set(c, s); toClone.set(s, c); });
    clone.traverse(function(node){
      if(!node.isSkinnedMesh) return;
      var src = toSrc.get(node);
      if(!src || !src.skeleton) return;
      var sk = src.skeleton.clone();
      sk.bones = src.skeleton.bones.map(function(b){ return toClone.get(b) || b; });
      node.bind(sk, src.bindMatrix);
    });
    return clone;
  }

  P._animState = function(entry){
    return entry._anim || (entry._anim = { byId: {} });
  };

  //Build (or re-aim) one instance's clone and place it at the cached transform.
  P._animShow = function(entry, i, inst, clip){
    var st = this._animState(entry), rec = st.byId[inst.id];
    var asset = entry.assetRef;
    if(!rec){
      var src = asset.scene;
      var rig = _cloneRig(src);
      //The water-mask node is part of the model but never drawn (same rule as _protosOf).
      if(entry._maskNode){ var mk = rig.getObjectByName(entry._maskNode); if(mk) mk.visible = false; }
      var root = new THREE.Group();
      root.name = 'aland-anim:' + inst.id;
      root.matrixAutoUpdate = false;
      root.add(rig);
      var meshes = [], OM = ALand.runtime.ObjectMaterial, ext = this.director && this.director.materialExtensions;
      var h = entry.spanY * (entry._maxScale || 1);
      rig.traverse(function(o){
        if(!o.isMesh) return;
        //Skinned bounds are bind-pose bounds; the bin has already culled by the instance sphere.
        o.frustumCulled = false;
        o.castShadow = true; o.receiveShadow = true;
        o.userData._alandCasterHeight = h;
        if(OM && o.material) OM.adopt(o.material, ext);   //idempotent; normally already adopted
        meshes.push(o);
      });
      root.userData._alandAnimInst = inst.id;
      this.group.add(root);
      rec = st.byId[inst.id] = { root: root, rig: rig, meshes: meshes, mixer: new THREE.AnimationMixer(rig),
                                 action: null, clip: null, inst: inst, shown: false };
    }
    rec.inst = inst;
    var a = _animOf(entry, inst) || {}, speed = (a.speed != null) ? +a.speed : 1;
    if(rec.clip !== clip){
      if(rec.action) rec.action.stop();
      rec.action = rec.mixer.clipAction(clip);
      rec.action.reset();
      rec.action.play();
      //Staggered by default: a field of windmills turning in lock-step reads as a machine.
      //`sync: true` starts every copy at 0 instead (a row of marching soldiers).
      if(!a.sync && clip.duration > 0) rec.action.time = _hashId(inst.id) * clip.duration;
      rec.clip = clip;
      rec.mixer.update(0);
    }
    rec.action.timeScale = isFinite(speed) ? speed : 1;
    //World transform = the instance's cached matrix × the up-axis correction (protos carry the
    //same product; their own node matrices live inside the clone).
    rec.root.matrix.fromArray(entry.xf, i * 16).multiply(entry._cMat);
    rec.root.matrixWorldNeedsUpdate = true;
    this._animConform(entry, i, rec);
    if(!rec.root.visible) this._animVisChanged = true;
    rec.root.visible = true;
    rec.shown = true;
  };

  //After a bin: hide the clones it did not draw, dispose the ones whose instance is gone (or no
  //longer animated). `alive` null = dispose everything (the entry is being torn down).
  P._animSweep = function(entry, alive){
    var st = entry._anim;
    if(!st) return;
    for(var id in st.byId){
      var rec = st.byId[id];
      if(!alive || !alive[id]){
        if(rec.root.parent) rec.root.parent.remove(rec.root);
        rec.mixer.stopAllAction();
        rec.mixer.uncacheRoot(rec.rig);
        rec.rig.traverse(function(o){ if(o.isSkinnedMesh && o.skeleton) o.skeleton.dispose(); });
        _animUnbend(rec);
        delete st.byId[id];
        this._animVisChanged = true;
        continue;
      }
      if(!rec.shown && rec.root.visible){ rec.root.visible = false; this._animVisChanged = true; }
    }
  };

  //Per frame: advance the visible clones.
  P._animTick = function(){
    var t = _now(), dt = this._animT ? Math.min(ANIM_MAX_DT, (t - this._animT) / 1000) : 0;
    this._animT = t;
    for(var aid in this._byAsset){
      var st = this._byAsset[aid]._anim;
      if(!st) continue;
      for(var id in st.byId){
        var rec = st.byId[id];
        if(!rec.root.visible) continue;
        if(dt > 0) rec.mixer.update(dt);
      }
    }
    var d = this.director;
    if(!d) return;
    if(this._animVisChanged){
      this._animVisChanged = false;
      //Lamps only, and only when a clone appears or vanishes: a point light is six faces of the
      //whole object scene, so re-rendering them while one merely PLAYS hung Firefox (2026-12-01).
      if(d.invalidateLightShadows) d.invalidateLightShadows();
    }
  };

  //--- conform, baked into a clone's rest geometry -------------------------------------
  //
  //THE CPU TWIN OF ObjectMaterial's CONFORM_FN — keep the two in step (tests/test-objects/common.js
  //holds a third copy that pins the shader's behaviour). `q` is the instance's 8-float conform
  //cache (entry.cq: four corner heights, then on/spanM/blendM/baseOffsetM); (ox, oy, oz) is the
  //instance origin, all in the instancer group's space.
  function _conformDY(q, o, vx, vy, vz, ox, oy, oz){
    if(q[o + 4] < 0.5) return 0;
    var e = Math.max(q[o + 6], 1e-4);
    var a = (vy - (oy + q[o + 7])) / e;
    a = a < 0 ? 0 : (a > 1 ? 1 : a);
    var blend = 1 - a * a * (3 - 2 * a);
    if(blend <= 0) return 0;
    var tx = (vx - ox) / q[o + 5] + 0.5, tz = (vz - oz) / q[o + 5] + 0.5;
    tx = tx < 0 ? 0 : (tx > 1 ? 1 : tx); tz = tz < 0 ? 0 : (tz > 1 ? 1 : tz);
    var h0 = q[o] + (q[o + 1] - q[o]) * tx, h1 = q[o + 2] + (q[o + 3] - q[o + 2]) * tx;
    return (h0 + (h1 - h0) * tz) * blend;
  }

  //Put a clone's meshes back on the asset's shared geometry and free what was ours.
  function _animUnbend(rec){
    if(!rec.bent) return;
    for(var k = 0; k < rec.meshes.length; k++){
      var m = rec.meshes[k], src = rec.bent.src[k];
      if(src && m.geometry === rec.bent.geo[k]){
        //Only the position attribute is ours; every other attribute is the asset's, so this frees
        //exactly one buffer (three re-creates any shared one it dropped on the next draw).
        m.geometry.dispose();
        m.geometry = src;
      }
    }
    rec.bent = null;
  }

  //A geometry that shares every attribute with `src` except a private copy of `position`.
  function _ownPositions(src){
    var g = new THREE.BufferGeometry();
    if(src.index) g.setIndex(src.index);
    for(var name in src.attributes) if(name !== 'position') g.setAttribute(name, src.attributes[name]);
    g.morphAttributes = src.morphAttributes;
    g.morphTargetsRelative = src.morphTargetsRelative;
    for(var gi = 0; gi < src.groups.length; gi++) g.addGroup(src.groups[gi].start, src.groups[gi].count, src.groups[gi].materialIndex);
    var sp = src.attributes.position, n = sp.count, arr = new Float32Array(n * 3);
    for(var i = 0; i < n; i++){ arr[i * 3] = sp.getX(i); arr[i * 3 + 1] = sp.getY(i); arr[i * 3 + 2] = sp.getZ(i); }
    g.setAttribute('position', new THREE.BufferAttribute(arr, 3));
    if(src.boundingBox) g.boundingBox = src.boundingBox.clone();
    if(src.boundingSphere) g.boundingSphere = src.boundingSphere.clone();
    g.userData = src.userData;
    return g;
  }

  //Scratch, built on first use: module scope would make every file that loads the instancer
  //against a partial THREE (the Node harnesses' stubs) need a Matrix3 it never uses.
  var _cv, _cd, _cInv, _cM, _cN;

  //Bend this clone's rest pose onto the ground, measured at the clip's FIRST FRAME. Re-run only
  //when the instance's transform or conform quad actually changed (a camera re-bin calls
  //_animShow every time; the signature makes that free).
  P._animConform = function(entry, i, rec){
    var q = entry.cq, o = i * 8, xf = entry.xf, x0 = i * 16;
    if(!entry.conform.on || !q || q[o + 4] < 0.5){ _animUnbend(rec); rec.confSig = null; return; }
    var sig = rec.clip ? rec.clip.uuid : '';
    for(var k = 0; k < 8; k++) sig += ',' + q[o + k];
    sig += '|' + xf[x0 + 12] + ',' + xf[x0 + 13] + ',' + xf[x0 + 14] + ',' + xf[x0] + ',' + xf[x0 + 5] + ',' + xf[x0 + 2];
    if(rec.confSig === sig) return;
    rec.confSig = sig;
    if(!_cN){ _cv = new THREE.Vector3(); _cd = new THREE.Vector3(); _cInv = new THREE.Matrix4();
              _cM = new THREE.Matrix4(); _cN = new THREE.Matrix3(); }

    if(!rec.bent){
      rec.bent = { src: [], geo: [] };
      for(k = 0; k < rec.meshes.length; k++){
        var mk = rec.meshes[k];
        rec.bent.src[k] = mk.geometry;
        mk.geometry = rec.bent.geo[k] = _ownPositions(mk.geometry);
      }
    }
    //Pose the clone at frame 0, measure, then put the clip back where it was.
    var keep = rec.action ? rec.action.time : 0;
    if(rec.action){ rec.action.time = 0; rec.mixer.update(0); }
    rec.root.updateMatrixWorld(true);
    //Measure in the INSTANCER GROUP's space — the space entry.xf and the conform quad live in.
    _cInv.copy(this.group.matrixWorld).invert();
    var ox = xf[x0 + 12], oy = xf[x0 + 13], oz = xf[x0 + 14];
    for(k = 0; k < rec.meshes.length; k++){
      var m = rec.meshes[k], src = rec.bent.src[k], own = rec.bent.geo[k];
      var sp = src.attributes.position, dp = own.attributes.position, arr = dp.array;
      _cM.multiplyMatrices(_cInv, m.matrixWorld);
      //World up → this mesh's own (bind) space: the bend is a world-vertical metre count.
      _cN.setFromMatrix4(_cM.clone().invert());
      //getVertexPosition reads the SHARED geometry's rest data, so measure through the source.
      m.geometry = src;
      for(var v = 0; v < sp.count; v++){
        if(m.getVertexPosition) m.getVertexPosition(v, _cv); else _cv.fromBufferAttribute(sp, v);
        _cv.applyMatrix4(_cM);
        var dy = _conformDY(q, o, _cv.x, _cv.y, _cv.z, ox, oy, oz);
        if(dy !== 0){ _cd.set(0, dy, 0).applyMatrix3(_cN); }
        else _cd.set(0, 0, 0);
        arr[v * 3]     = sp.getX(v) + _cd.x;
        arr[v * 3 + 1] = sp.getY(v) + _cd.y;
        arr[v * 3 + 2] = sp.getZ(v) + _cd.z;
      }
      m.geometry = own;   //back onto the bent copy (the loop borrowed the source to measure)
      dp.needsUpdate = true;
    }
    if(rec.action){ rec.action.time = keep; rec.mixer.update(0); }
    if(this.director && this.director.invalidateLightShadows) this.director.invalidateLightShadows();
  };

  //--- movers: the objects that get a sun-shadow tile of their own -----------------------
  //
  //Everything within cfg.rangeM that moves by itself: animated clones, floating instances, and
  //plants the wind bends (`wind`, only worth listing when there are few — see
  //core/csm.pickMoverClasses, which serves whole classes or none). Counted whether or not the
  //camera can see them, so turning round cannot hand a class back its shadows; `visible` says
  //which are worth drawing. `camPos` is WORLD space. Returns
  //  {counts: {anim, float, wind}, list: [{key, cls, x, y, z, r, dist, visible, draw()}], setWindTiled(on)}
  var WIND_SCAN_TICKS = 15;
  var _mp = null;
  P.collectMovers = function(camPos, cfg, windTiled){
    var self = this, list = [], counts = {anim: 0, float: 0, wind: 0}, id, i, entry;
    if(!_mp) _mp = new THREE.Vector3();
    this.group.updateWorldMatrix(true, false);
    var c = this._toOriginSpace(camPos), gm = this.group.matrixWorld;
    function reach(e, k){
      var s = e.sph, o = k * 4;
      var dx = s[o] - c.x, dy = s[o + 1] - c.y, dz = s[o + 2] - c.z;
      return Math.max(0, Math.sqrt(dx * dx + dy * dy + dz * dz) - s[o + 3]);
    }
    function add(e, k, cls, dist){
      var inst = e.insts[k], s = e.sph, o = k * 4, rec = null, visible;
      if(cls === 'anim'){ rec = e._anim && e._anim.byId[inst.id]; visible = !!(rec && rec.root.visible); }
      else visible = !!(e._mvLv && e._mvLv[k]);
      _mp.set(s[o], s[o + 1], s[o + 2]).applyMatrix4(gm);
      counts[cls]++;
      list.push({key: e.assetId + '|' + (inst.id || k), cls: cls, x: _mp.x, y: _mp.y, z: _mp.z,
                 r: s[o + 3], dist: dist, visible: visible,
                 draw: function(){ return rec ? self._rigDraw(rec) : self._proxyDraw(e, k); }});
    }
    function skip(e, k){
      return (self._hidden && self._hidden[e.insts[k].id]) || (e._ungrounded && e._ungrounded[k]);
    }

    for(id in this._byAsset){
      entry = this._byAsset[id];
      if(!entry.insts || !entry.insts.length || !entry.sph || !entry._xfSrc) continue;
      var clips = !!(entry.assetRef && entry.assetRef._clips), held = entry._held;
      if(!clips && !held) continue;
      var n = Math.min(entry.insts.length, entry._xfSrc.length), d;
      for(i = 0; i < n; i++){
        var an = clips && _animClip(entry, entry.insts[i]);
        if(!an && !(held && held[i])) continue;
        if(skip(entry, i) || (d = reach(entry, i)) >= cfg.rangeM) continue;
        add(entry, i, an ? 'anim' : 'float', d);
      }
    }

    //WIND. A scatter layer is tens of thousands of instances and the answer is nearly always
    //"too many", so look a few times a second and stop at the first one past the limit.
    this._windScanN = (this._windScanN || 0) + 1;
    if(!this._windNear || this._windScanN % WIND_SCAN_TICKS === 0) this._windNear = this._scanWind(c, cfg, reach, skip);
    var wn = this._windNear;
    for(i = 0; i < wn.length; i++){
      entry = wn[i].entry;
      //The list is a few frames old: the instance may have gone, or started floating.
      if(this._byAsset[entry.assetId] !== entry || entry.insts[wn[i].i] !== wn[i].inst) continue;
      if(entry._held && entry._held[wn[i].i]) continue;
      add(entry, wn[i].i, 'wind', reach(entry, wn[i].i));
    }
    return {list: list, counts: counts, setWindTiled: function(on){ self._setWindTiled(on ? wn : []); }};
  };

  P._scanWind = function(c, cfg, reach, skip){
    var out = [], OM = ALand.runtime.ObjectMaterial;
    var on = OM && OM.uniforms && OM.uniforms.u_alandWindOn && OM.uniforms.u_alandWindOn.value > 0.5;
    if(!on || !OM.windPlantOf) return out;
    for(var id in this._byAsset){
      var e = this._byAsset[id], windy = false, i;
      if(!e.insts || !e.insts.length || !e.sph || !e._xfSrc || !e.protos) continue;
      for(i = 0; i < e.protos.length && !windy; i++) windy = OM.windPlantOf(e.protos[i].material).w > 0.5;
      if(!windy) continue;
      var n = Math.min(e.insts.length, e._xfSrc.length), clips = !!(e.assetRef && e.assetRef._clips);
      for(i = 0; i < n; i++){
        if((e._held && e._held[i]) || skip(e, i) || reach(e, i) >= cfg.rangeM) continue;
        if(clips && _animClip(e, e.insts[i])) continue;
        out.push({entry: e, i: i, inst: e.insts[i]});
        if(out.length > cfg.tiles) return out;
      }
    }
    return out;
  };

  //Which plants draw from a tile rather than the cascades. Re-bins only the entries that changed.
  P._setWindTiled = function(near){
    var next = {}, i, id;
    for(i = 0; i < near.length; i++){
      id = near[i].entry.assetId;
      (next[id] || (next[id] = {}))[near[i].i] = 1;
    }
    for(id in this._byAsset){
      var e = this._byAsset[id], a = e._tiled || null, b = next[id] || null;
      if(!a && !b) continue;
      if(a && b && Object.keys(a).join() === Object.keys(b).join()) continue;
      e._tiled = b;
      e._tileSwap = true;
      e._binPos = null;
    }
  };

  //An animated clone, posed. Its skeleton needs SkinnedMesh's own updateMatrixWorld.
  P._rigDraw = function(rec){
    rec.root.updateMatrixWorld(true);
    return {roots: [rec.root], meshes: rec.meshes, sources: null};
  };

  //ONE instance out of an InstancedMesh, which WebGL2 cannot draw by itself (there is no base
  //instance): a one-slot copy per prototype that shares the level's vertex buffers and carries
  //this instance's matrix and per-instance attributes.
  P._proxyDraw = function(entry, i){
    var lv = entry._mvLv && entry._mvLv[i], pi, p;
    if(!lv || !lv.protos.length) return null;
    if(!lv.proxies){
      lv.proxies = [];
      lv.proxySrc = [];
      var one = {f: new THREE.InstancedBufferAttribute(new Float32Array(4), 4),
                 h: new THREE.InstancedBufferAttribute(new Float32Array(4), 4),
                 p: new THREE.InstancedBufferAttribute(new Float32Array(4), 4),
                 w: new THREE.InstancedBufferAttribute(new Float32Array(4), 4)};
      for(pi = 0; pi < lv.protos.length; pi++){
        p = lv.protos[pi];
        var g = new THREE.BufferGeometry(), name;
        if(p.geo.index) g.setIndex(p.geo.index);
        for(name in p.geo.attributes) g.setAttribute(name, p.geo.attributes[name]);
        g.setAttribute('aAlandFadeCut', one.f);
        if(lv.attrH){ g.setAttribute('aAlandConformH', one.h); g.setAttribute('aAlandConformP', one.p); }
        if(lv.attrW) g.setAttribute('aAlandWater', one.w);
        var im = _instancedMesh(g, p.material, 1);
        im.frustumCulled = false;
        im.matrixAutoUpdate = false;
        lv.proxies.push(im);
        lv.proxySrc.push(p.material);
      }
      lv.proxyAttr = one;
    }
    var at = lv.proxyAttr, k;
    for(k = 0; k < 4; k++){
      if(entry.cq){ at.h.array[k] = entry.cq[i * 8 + k]; at.p.array[k] = entry.cq[i * 8 + 4 + k]; }
      if(entry.wq) at.w.array[k] = entry.wq[i * 4 + k];
    }
    at.h.needsUpdate = at.p.needsUpdate = at.w.needsUpdate = true;
    _wx.fromArray(entry.xf, i * 16);
    for(pi = 0; pi < lv.proxies.length; pi++){
      lv.proxies[pi].setMatrixAt(0, _m.multiplyMatrices(_wx, lv.protos[pi].cl));
      lv.proxies[pi].instanceMatrix.needsUpdate = true;
      lv.proxies[pi].matrixWorld.copy(this.group.matrixWorld);
    }
    return {roots: lv.proxies, meshes: lv.proxies, sources: lv.proxySrc};
  };

  P._animPick = function(raycaster){
    var roots = [], recs = [];
    for(var aid in this._byAsset){
      var st = this._byAsset[aid]._anim;
      if(!st) continue;
      for(var id in st.byId){ var r = st.byId[id]; if(r.root.visible){ roots.push(r.root); recs.push(r); } }
    }
    if(!roots.length) return null;
    var hits = raycaster.intersectObjects(roots, true);
    for(var i = 0; i < hits.length; i++){
      for(var o = hits[i].object; o; o = o.parent){
        if(o.userData && o.userData._alandAnimInst){
          for(var k = 0; k < recs.length; k++) if(recs[k].root === o) return { instance: recs[k].inst, distance: hits[i].distance };
        }
      }
    }
    return null;
  };

  ALand.debug = ALand.debug || {};

  //The director every one of these reports wants, found the way a user in a console would: off the
  //page's own <a-land-terrain>. Shared so the three cannot drift on which element they look at.
  function _debugDirector(){
    if(typeof document === 'undefined') return null;
    var el = document.querySelector('a-land-terrain') || document.querySelector('[land-terrain]');
    var c = el && el.components && el.components['land-terrain'];
    return (c && c.director) || null;
  }

  ALand.debug.objectCull = function(director){
    if(!director) director = _debugDirector();
    if(!director){ console.warn('[a-land] objectCull: no director'); return null; }
    var inst = director._objectInstancer;
    if(!inst){ console.warn('[a-land] objectCull: no objects on this world'); return null; }
    var camera = director.camera;
    if(!camera){ console.warn('[a-land] objectCull: no camera'); return null; }

    var before = {};
    for(var id0 in inst._byAsset){
      if(inst._byAsset.hasOwnProperty(id0)) before[id0] = inst._byAsset[id0]._binCount || 0;
    }

    //Force the bin the gate would have skipped: this must report what the camera sees NOW, not
    //what it saw at whatever position last cleared the throttle.
    inst._census = {};
    for(var id1 in inst._byAsset){
      if(inst._byAsset.hasOwnProperty(id1)){ inst._byAsset[id1]._binPos = null; inst._byAsset[id1]._binQ = null; }
    }
    var camPos = new THREE.Vector3();
    camera.getWorldPosition(camPos);
    try { inst.tickLod(camPos, camera); }
    finally { var census = inst._census; inst._census = null; }

    var assets = [], totals = {insts: 0, drawn: 0, hidden: 0, distance: 0, noGround: 0,
                               plane: [0, 0, 0, 0, 0, 0]};
    var PLANE = ['right', 'left', 'bottom', 'top', 'near', 'far'];   //THREE.Frustum's own order
    var neverRebinned = [];
    for(var id in census){
      if(!census.hasOwnProperty(id)) continue;
      var c = census[id], row = {asset: id, insts: c.insts, drawn: c.drawn,
                                 hidden: c.hidden, distance: c.distance,
                                 noGround: c.noGround || 0,
                                 shadowPadM: +c.pad.toFixed(2),
                                 rebins: before[id] == null ? 0 : before[id]};
      var by = {};
      for(var pi = 0; pi < 6; pi++) if(c.plane[pi]) by[PLANE[pi]] = c.plane[pi];
      row.byPlane = by;
      totals.insts += c.insts; totals.drawn += c.drawn;
      totals.hidden += c.hidden; totals.distance += c.distance;
      totals.noGround += c.noGround || 0;
      for(pi = 0; pi < 6; pi++) totals.plane[pi] += c.plane[pi];
      //One bin since the entry was built means the gate has never fired for it — the camera has
      //neither translated 1.5 m nor turned, or the test that decides "turned" is broken.
      if(row.rebins <= 1 && c.insts) neverRebinned.push(id);
      assets.push(row);
    }
    assets.sort(function(a, b){ return b.insts - a.insts; });

    var g = inst._groupPos;
    var out = {
      assets: assets,
      total: totals.insts + ' placed, ' + totals.drawn + ' drawn (' +
             (totals.insts ? Math.round(100 * totals.drawn / totals.insts) : 0) + '%)',
      culledBy: {hidden: totals.hidden, distance: totals.distance, noGround: totals.noGround,
                 right: totals.plane[0], left: totals.plane[1], bottom: totals.plane[2],
                 top: totals.plane[3], near: totals.plane[4], far: totals.plane[5]},
      drawDistance: inst.drawDistance(),
      //The two spaces that have to agree. They differ the moment <a-land-terrain> is moved off
      //the world origin, and the failure is silent: objects vanish in a band, nothing errors.
      originOffset: g ? [+g.x.toFixed(2), +g.y.toFixed(2), +g.z.toFixed(2)] : 'not measured yet'
    };
    if(neverRebinned.length){
      out.WARN_NEVER_REBINNED = neverRebinned.length + ' asset(s) have binned once since build (' +
        neverRebinned.slice(0, 4).join(', ') + '): the tickLod gate is not firing. Turning the ' +
        'camera on the spot must re-bin — if it does not, `turned` is reading a rotation that ' +
        'never changes (see tickLod: A-Frame rotates the camera ENTITY, not the camera).';
    }
    return out;
  };

  //--- is anything hanging in the air? --------------------------------------------------
  //THE REPORT THE FLOATING TREES NEEDED. A tree at sea level over a road at −27 m is obvious from
  //the driving seat and invisible from every count in objectCull: it is drawn, it is inside the
  //frustum, it passes every test. The only way to see it in numbers is to ask the terrain again
  //and compare, which is what this does — the cached drop height each instance was placed at,
  //against the ground that is under it NOW.
  //
  //`worstM` is therefore both a bug detector and the measurement for the OPEN question behind it:
  //an instance placed off a COARSE tile is right to within the sub-texel detail that lod cannot
  //represent, and nobody has measured what that is worth on a hillside. If this reports metres
  //once the world is fully resident, coarse placement needs the same retry the misses now get.
  ALand.debug.objectDrop = function(director, limit){
    director = director || _debugDirector();
    if(!director){ console.warn('[a-land] objectDrop: no director'); return null; }
    var inst = director._objectInstancer;
    if(!inst){ console.warn('[a-land] objectDrop: no objects on this world'); return null; }
    //Split by the sweep's own radius, because a coarse drop OUTSIDE it is the correct answer and
    //counting it as a defect would make the report unfalsifiable — a number that can never reach
    //zero tells you nothing about whether the fix works. `nearWorstM` is the one that must.
    var cam = null;
    if(director.camera && director.camera.getWorldPosition && typeof THREE !== 'undefined'){
      cam = director.camera.getWorldPosition(new THREE.Vector3());
    }
    var R2 = REDROP_RADIUS_M * REDROP_RADIUS_M;
    var rows = [], worst = [], totalUng = 0, totalChecked = 0, nearWorst = 0, nearChecked = 0;
    for(var id in inst._byAsset){
      if(!inst._byAsset.hasOwnProperty(id)) continue;
      var entry = inst._byAsset[id], insts = entry.insts;
      if(!insts.length || !entry.xf) continue;
      var n = Math.min(insts.length, entry._xfSrc ? entry._xfSrc.length : 0);
      var ung = entry._ungrounded || [], mx = 0, sum = 0, cnt = 0, unk = 0;
      for(var i = 0; i < n; i++){
        var it = insts[i];
        if(ung[i]){ unk++; continue; }
        if(it.yMode === 'absolute' && it.yAbs != null) continue;
        var live = director.getHeightAt(it.x, it.z, NaN);
        if(live !== live){ unk++; continue; }
        var placed = _placedGroundY(entry, i, it);
        var d = Math.abs(placed - live);
        sum += d; cnt++;
        if(d > mx){ mx = d; }
        var near = false;
        if(cam){
          var dx = it.x - cam.x, dz = it.z - cam.z;
          near = (dx * dx + dz * dz) <= R2;
          if(near){ nearChecked++; if(d > nearWorst) nearWorst = d; }
        }
        if(d > 0.5) worst.push({asset: id, x: Math.round(it.x), z: Math.round(it.z),
                                placedGroundY: +placed.toFixed(2), liveGroundY: +live.toFixed(2),
                                offByM: +d.toFixed(2), withinRedropRadius: near});
      }
      totalUng += unk; totalChecked += cnt;
      rows.push({asset: id, insts: insts.length, checked: cnt, ungrounded: unk,
                 worstM: +mx.toFixed(2), meanM: cnt ? +(sum / cnt).toFixed(3) : 0});
    }
    rows.sort(function(a, b){ return b.worstM - a.worstM; });
    worst.sort(function(a, b){ return b.offByM - a.offByM; });
    var out = {assets: rows, checked: totalChecked, ungrounded: totalUng,
               worstOffenders: worst.slice(0, limit || 12),
               //Outside this radius a coarse drop is CORRECT — it matches the coarse ground being
               //drawn out there — so offenders beyond it are expected and are not a bug.
               redropRadiusM: REDROP_RADIUS_M,
               nearChecked: nearChecked, nearWorstM: +nearWorst.toFixed(2),
               groundKey: inst._groundKey()};
    if(totalUng){
      out.NOTE_UNGROUNDED = totalUng + ' instance(s) have no resident terrain tile under them and ' +
        'are deliberately NOT DRAWN. They appear as their tiles stream in. If this never reaches ' +
        '0 while standing on them, the retry is not firing — check _groundChanged/_groundKey.';
    }
    if(nearWorst > 0.5){
      out.WARN_FLOATING = 'the worst instance WITHIN ' + REDROP_RADIUS_M + ' m of the camera is ' +
        nearWorst.toFixed(2) + ' m off the ground under it. Inside that radius the terrain is drawn ' +
        'at lod 0, so this is a visible float and the re-drop sweep is not reaching it — check ' +
        '_sweepRedrop\'s triggers (camera step and residency key).';
    } else if(worst.length){
      out.WARN_FAR_FLOATING = worst.length + ' instance(s) beyond the near radius are more than ' +
        '0.5 m off the ground under them. A residency or content change (groundKey) sweeps every ' +
        'instance now, so these should settle within a few frames of the last tile write — if they ' +
        'persist, the ground was rewritten without tileTouched (no contentVersion bump).';
    }
    return out;
  };

  //Read or set the whole-world object draw distance from the console in one line, because a knob
  //you cannot reach without typing out the component lookup is a knob nobody turns.
  //  ALand.debug.objectDrawDistance()            -> {startM, endM, source}
  //  ALand.debug.objectDrawDistance(120, 200)    -> fade from 120 m, gone by 200 m
  //  ALand.debug.objectDrawDistance(null, null)  -> back to the derived default (no fade)
  ALand.debug.objectDrawDistance = function(startM, endM, director){
    director = director || _debugDirector();
    if(!director){ console.warn('[a-land] objectDrawDistance: no director'); return null; }
    if(arguments.length === 0) return director.objectDrawDistance();
    return director.setObjectDrawDistance(startM, endM);
  };

  //Pure, so the level policy can be driven from Node without a GL context. These ARE the
  //functions the binner calls — not a reimplementation of them.
  ALand.runtime.ObjectInstancer.coverage = _coverage;
  ALand.runtime.ObjectInstancer.pickLevel = _pickLevel;
  ALand.runtime.ObjectInstancer.instanceVisible = _instanceVisible;
  ALand.runtime.ObjectInstancer.shadowPad = _shadowPad;
  ALand.runtime.ObjectInstancer.lodFade = _lodFade;
  ALand.runtime.ObjectInstancer.LOD_FADE_BAND = LOD_FADE_BAND;
  //The re-drop sweep's own knobs, exported so its cost is falsifiable from a test rather than
  //from reading the constant back out of the source.
  ALand.runtime.ObjectInstancer.REDROP_RADIUS_M = REDROP_RADIUS_M;
  ALand.runtime.ObjectInstancer.REDROP_SWEEP_CAP = REDROP_SWEEP_CAP;
})();
