//ObjectLibrary — the project's importable 3D object assets (browse + import side).
//
//This owns the list of object assets the user can browse and (later) place/scatter. It
//imports glTF/GLB files in-browser via THREE.GLTFLoader (attached to the THREE global by
//A-Frame), records each asset's bounds, and renders a small offscreen thumbnail so the
//Asset Browser can show a real preview. Actual scatter/placement rendering is NOT here —
//that's ObjectScatter's job, deferred to a later pass.
//
//Classic ES5 module style (matches ObjectScatter.js): a constructor on ALand.runtime,
//no framework deps beyond THREE. Thumbnails use a tiny dedicated WebGLRenderer so they
//never disturb the main terrain renderer / render loop.

ALand.runtime = ALand.runtime || {};

ALand.runtime.ObjectLibrary = function(){
  this.assets = [];          //[{ id, name, kind:'Imported', url, file, size:{x,y,z}, thumbnail }]
  this.onAssetsChanged = null;
  this._seq = 0;
  this._thumb = null;        //lazily-created { renderer, scene, camera, key, hemi, dir }
  //Hand-assigned material textures awaiting a save: persistName -> { file, persisted }.
  //Not serialized; save.js drains it into <project>/objects/textures/ and the REFERENCES
  //(filenames) live in each asset's config.materialTextures, which rides objects.json.
  this._objTextures = {};
};

ALand.runtime.ObjectLibrary.prototype._changed = function(){
  if(this.onAssetsChanged) this.onAssetsChanged();
};

ALand.runtime.ObjectLibrary.prototype.getAssets = function(){ return this.assets; };

//What an asset is made of, as far as LIGHT is concerned: 'solid' (masonry — stops a ray),
//'foliage' (a medium — a ray passes through it, dimmed), or 'none' (invisible to light).
//The default reads `wind` (or `current`, for kelp), which foliage already sets: if it sways,
//it's leaves.
//
//ONE definition, because two consumers must agree or a tree lies about itself: the light
//BAKE traces foliage as a medium (LightBake._collect), and the real-time SHADOW MAP has to
//punch the same holes in the same canopy (ObjectInstancer's cutout). Split these and the
//baked forest floor is dappled while the live one sits under a solid black slab.
ALand.runtime.ObjectLibrary.occlusionOf = function(cfg){
  var c = cfg || {};
  if(c.occlusion === 'foliage' || c.occlusion === 'none' || c.occlusion === 'solid') return c.occlusion;
  return (c.wind || c.current) ? 'foliage' : 'solid';
};

//HOW THIS ASSET'S ALPHA CHANNEL SHOULD BE READ. Same one-definition rule as occlusionOf, and
//for the same reason: the import-time detector (ObjectMaterial.autoCutoutScene) and the
//placement-time one (ObjectInstancer's _foliageCutout) both consult it, and if they disagree an
//object changes appearance at the moment you put it down.
//
//The heuristic that fills in 'auto' reads pixels, and pixels can lie — a garbage 4th channel out
//of a TGA exporter looks like a mask, and a mask whose blades are thinner than the sample grid
//looks like nothing at all. Both failures DELETE GEOMETRY silently, so there has to be a knob:
//
//  auto    — decide from the alpha histogram (alphaIsCutout). The default.
//  cutout  — it IS a mask. Cut it at `alphaTest` whatever the pixels appear to say.
//  blend   — it is TRANSLUCENCY (glass, smoke, a fading decal). Never cut it.
//  opaque  — the alpha channel is junk. Ignore it entirely.
//
//`alphaTest` is where the cut falls, and it is also the coverage target the mip chain is built
//against (ObjectMaterial.prepareCutoutTexture), so the two cannot drift apart.
//
//`alphaEdge` is how the cut is RESOLVED, and it is a separate axis from where it falls:
//
//  coverage — alpha-to-coverage. The default, and it should stay the default. A cut is a
//             binary test, so on a near-binary mask (the grass atlases are 94% transparent
//             with a 0.2-0.9% author fringe) the silhouette is hard-aliased and crawls as
//             the camera moves. three turns `material.alphaToCoverage` into the
//             ALPHA_TO_COVERAGE define, which replaces the discard with
//             `a = smoothstep(alphaTest, alphaTest + fwidth(a), a)` and enables
//             SAMPLE_ALPHA_TO_COVERAGE, spending the MSAA samples the framebuffer already
//             has on the edge. The material stays OPAQUE, so unlike `blend` this costs
//             nothing in sort order.
//  hard     — the old binary discard. An escape hatch: with no MSAA the coverage path is
//             already identical to this, so `hard` is only for when the dithered edge
//             itself is unwanted.
ALand.runtime.ObjectLibrary.alphaOf = function(cfg){
  var c = cfg || {};
  var mode = (c.alphaMode === 'cutout' || c.alphaMode === 'blend' || c.alphaMode === 'opaque')
    ? c.alphaMode : 'auto';
  var at = +c.alphaTest;
  if(!(at > 0 && at < 1)) at = 0.5;
  //ABSENT MEANS COVERAGE, deliberately: every asset imported before this existed has no
  //`alphaEdge` key, and they are exactly the ones that want it. Only an explicit 'hard' opts out.
  var edge = (c.alphaEdge === 'hard') ? 'hard' : 'coverage';
  return { mode: mode, alphaTest: at, alphaEdge: edge };
};

//An instance's effective scale on each world axis, [sx, sy, sz]. Same one-definition rule as
//occlusionOf: an instance's SIZE is read by the renderer (ObjectInstancer), the acoustic boxes,
//the navmesh boxes, the light-bake occluders and the ground shaping, and if any of them
//disagrees the object collides with, occludes or sounds like something a different size than
//the one you can see.
//
//`scale` is the uniform scalar every one of those readers already understood; `scaleXYZ` is an
//OPTIONAL [sx, sy, sz] multiplier on top, absent unless someone actually stretched the object.
//Absent => the three factors are equal and behaviour is exactly what it was before per-axis
//scale existed, which is what keeps old op logs replaying byte-identically.
//THE ASSET'S SIZE AS DRAWN, in metres, before the instance's own scale: asset.size is the raw
//scene's bounding box in MODEL units, before the import scale (config.scale) and before the
//up-axis correction the instancer applies to a Z-up model. The navmesh, light and sound bakes
//multiplied it by the instance scale only, so an asset imported at 0.3 baked a box 3.3x the size
//of the drawn object - an invisible wall a few feet out from it (2026-11-09) - and a Z-up asset's
//height and depth were swapped. Multiply this by scaleAxesOf(inst) (no base) for an instance.
ALand.runtime.ObjectLibrary.metricSizeOf = function(asset){
  var s = asset && asset.size, c = (asset && asset.config) || {}, k = c.scale || 1;
  if(!s) return null;
  var zUp = c.upAxis === 'z';
  return { x: (s.x || 0) * k, y: (zUp ? s.z : s.y) * k, z: (zUp ? s.y : s.z) * k };
};
ALand.runtime.ObjectLibrary.scaleAxesOf = function(inst, baseScale){
  var s = ((inst && inst.scale != null) ? inst.scale : 1) * (baseScale != null ? baseScale : 1);
  var m = inst && inst.scaleXYZ;
  return m ? [s * m[0], s * m[1], s * m[2]] : [s, s, s];
};

//HOW THIS ASSET SOUNDS — its surface acoustics for the probe bake. Same one-definition rule
//as occlusionOf, and it closes a real hole: the bake has always READ cfg.surfaceType/
//cfg.acoustic (layer-bridge._gatherAcousticBoxes) and nothing ever WROTE them, so every
//placed object in every project baked as the neutral 'default' row — a stone wall and a
//hedge were acoustically identical.
//
//Three modes, because "solid box" is the wrong answer for half the object library:
//  surface — resolve from surfaceType (+ optional custom `acoustic` overrides), exactly as a
//            painted material does. THE DEFAULT: with surfaceType unset it resolves to the
//            same 'default' row the bake already used, so existing bakes are unchanged.
//  none    — acoustically TRANSPARENT. Returns null, and the caller must skip the object
//            entirely rather than voxelize it. This is what a fern, a flower or a hanging
//            vine should be: geometry you can see and walk through, that no more blocks
//            sound than the air does.
//  custom  — surfaceType is ignored; the `acoustic` struct is authoritative.
//
//Returns the ABRDF-lite struct ({absorption, scattering, transmission}) or null.
ALand.runtime.ObjectLibrary.acousticsOf = function(cfg){
  var c = cfg || {}, AC = ALand.core && ALand.core.acoustics;
  if(c.acousticMode === 'none') return null;
  if(!AC || !AC.resolveAcoustics) return null;
  if(c.acousticMode === 'custom') return AC.resolveAcoustics({ acoustic: c.acoustic });
  return AC.resolveAcoustics({ surfaceType: c.surfaceType, acoustic: c.acoustic });
};

//WHAT THIS ASSET SOUNDS LIKE IN WIND, as one of the shared surface-type rows. Same
//one-definition rule as occlusionOf and acousticsOf, and the reason is the same: the near
//voice on a single tree and the cluster voice on the copse behind it must resolve the same
//row, or a wood changes species as you walk into it.
//
//  config.windVoice   an explicit surface type: 'needleleaf' | 'broadleaf' | 'grass' | …
//  (absent)           derived — see below
//  'none'             this asset makes no wind sound at all
//
//THE DERIVATION, and why it is deliberately timid. Nothing in the world knows a pine from an
//oak: greenfield's trees are called "Stylized_Forest_Nature_Kit #1" and there is no species
//field anywhere. What there IS:
//
//  · `config.wind` — does it sway. Anything that does not sway makes no wind sound, which is
//    not quite true of a boulder but is true enough that guessing otherwise costs more than
//    it buys.
//  · `occlusionOf(cfg)` — 'foliage' means leaves (it already defaults from `wind`).
//  · the plant's world height, which decides everything else about it in this repo.
//
//So the default is 'foliage' — the un-split canopy row, which sits deliberately BETWEEN
//needleleaf and broadleaf — for anything vegetal, and the object's own `surfaceType` for
//anything solid that still sways (a sign, a rope bridge). It does NOT try to classify the
//species from the mesh. It could: plant-skeleton.js already measures per-branch radius and
//order and throws them away, and a needle canopy and a leaf canopy have genuinely different
//branch-radius distributions. But that is a CLASSIFIER, and a classifier that is wrong is
//worse than a default that is honest — it would confidently call a pine an oak with nothing
//anywhere to say why. Author it, or get the middle row.
ALand.runtime.ObjectLibrary.windVoiceOf = function(cfg){
  var c = cfg || {};
  if(c.windVoice === 'none') return null;
  if(typeof c.windVoice === 'string' && c.windVoice){
    var AC = ALand.core && ALand.core.acoustics;
    //An unknown name resolves to 'default' downstream rather than throwing, but say so here:
    //a typo'd surface type is otherwise a tree that quietly sounds like bare earth.
    if(AC && AC.TABLE && !AC.TABLE[c.windVoice])
      console.warn('[a-land] windVoice "' + c.windVoice + '" is not a surface type; it will resolve to default');
    return c.windVoice;
  }
  if(!c.wind) return null;                      //it does not move, so it does not sing
  return ALand.runtime.ObjectLibrary.occlusionOf(c) === 'foliage'
    ? 'foliage'                                 //the middle row, on purpose
    : (c.surfaceType || 'wood');                //a swaying solid: a sign, a mast, a bridge
};

//What the NAVMESH bake lets an avatar stand on — the same one-definition rule as
//occlusionOf. 'none' = obstacle only; 'top' = the bounding box's flat top (platforms,
//flat roofs); 'collider' = the uploaded collision hull's upward faces (pitched roofs).
//'collider' without an actual collision mesh degrades to 'top' at gather time.
//WHETHER AN ASSET COLLIDES — 'auto' | 'solid' | 'phantom'. One definition, read by both
//collision engines (ObjectColliders, ObjectPhysics) and the navmesh's object blockers.
//  config.collides       — the asset's own pick ('auto' | 'solid' | 'phantom'); unset or
//                          'folder' = follow its folder.
//  its folder's rule     — asset.folderCollides, else ObjectLibrary.folderRule(asset.folder),
//                          which the editor installs (B.objectFolders), so moving an asset or
//                          changing a folder applies on the very next query. A build has no
//                          folders: compile writes the resolved rule into config.collides.
//  config.collider 'none' — the older way to say phantom; still honoured.
//auto = the shape rules (hull / trunk / nothing for grass); solid = always collide, even grass
//or something under MIN_HEIGHT; phantom = never: no collider, no footing, no navmesh blocker.
ALand.runtime.ObjectLibrary.collidesOf = function(asset, cfgOverride){
  var c = cfgOverride || (asset && asset.config) || {};
  var own = c.collides;
  if(own === 'auto' || own === 'solid' || own === 'phantom') return own;
  if(c.collider === 'none') return 'phantom';
  var f = asset && asset.folderCollides;
  if(!f && asset && asset.folder && ALand.runtime.ObjectLibrary.folderRule) f = ALand.runtime.ObjectLibrary.folderRule(asset.folder);
  return (f === 'solid' || f === 'phantom') ? f : 'auto';
};
//folderId → that folder's Collision rule. The editor installs it (B.objectFolders); a build has
//no folders and resolves the rule into config.collides at compile time instead.
ALand.runtime.ObjectLibrary.folderRule = null;

ALand.runtime.ObjectLibrary.walkableOf = function(cfg){
  var c = cfg || {};
  if(c.walkOn === false) return 'none';   //Collision tab's Walkable switch: off beats the navmesh mode
  if(c.walkable === 'top' || c.walkable === 'collider') return c.walkable;
  return 'none';
};

//How an asset MEETS THE GROUND. Same one-definition rule as occlusionOf/walkableOf, and for
//the same reason: the displacement is computed in FOUR shader passes (the lit draw, the sun's
//EVSM caster, three's depth/distance shadow materials, the clay override) and they must agree
//to the last bit or an object's shadow detaches from the object.
//
//  on      — opt in. Off means one ground sample at the origin and a rigid mesh, as before.
//  blendM  — the BAND: vertices at the mesh's base follow the terrain exactly, and the follow
//            fades to nothing by blendM metres above it. So a grass tuft welds to a slope while
//            its tips keep their shape. Absolute world metres, NOT scaled by the instance —
//            "5 cm of base" means 5 cm on a tuft scattered at 0.8× and at 1.4× alike.
//  sinkM   — push the base this far INTO the ground (the 1-inch-of-grass trick). Folded into
//            the instance transform on the CPU, so every ground-Y consumer sees it, not just
//            the shader.
ALand.runtime.ObjectLibrary.conformOf = function(cfg){
  var c = cfg || {};
  var blend = +c.conformBlendM;
  var sink = +c.sinkM;
  return {
    on:     !!c.conform,
    blendM: (isFinite(blend) && blend > 0) ? blend : 0.3,
    sinkM:  isFinite(sink) ? sink : 0
  };
};

//How this asset DISTURBS THE GROUND it is placed on — a tree standing in the low mound of its own
//root plate, a house on a levelled pad. Same one-definition rule again; the editor rasterizes this
//into a real terrain op, so navmesh/water/erosion/collision all see it.
//
//'none' is the default and must stay that way: scatter-painting ten thousand grass tufts must not
//touch the terrain at all.
ALand.runtime.ObjectLibrary.shapeOf = function(cfg){
  var c = cfg || {};
  var D = (ALand.runtime.terrain && ALand.runtime.terrain.ObjectShaping)
    ? ALand.runtime.terrain.ObjectShaping.DEFAULTS
    : { radiusM: 3, heightM: 0.4, innerM: 0 };
  var kind = (c.shape === 'mound' || c.shape === 'pad') ? c.shape : 'none';
  var r = +c.shapeRadiusM, hM = +c.shapeHeightM, inM = +c.shapeInnerM;
  return {
    kind:    kind,
    radiusM: (isFinite(r) && r > 0) ? r : D.radiusM,
    heightM: isFinite(hM) ? hM : D.heightM,
    innerM:  (isFinite(inM) && inM > 0) ? inM : D.innerM
  };
};

//How far from its origin an asset's footprint reaches on the ground, in metres at instance scale 1:
//the half-DIAGONAL of its horizontal bounds (after the up-axis correction), so the circle covers
//the footprint at any yaw. A pad with no explicit Flat centre levels exactly this much — without
//it the pad is only level at the single point under the origin, and every corner of a house on a
//slope floats or buries by however far the ground still falls away there.
//Measured about the ORIGIN, not the bounds' centre: the circle has to reach the far corner of an
//asset whose pivot is not in the middle.
ALand.runtime.ObjectLibrary.footprintRadiusOf = function(asset){
  if(typeof THREE === 'undefined' || !asset || !asset.scene) return 0;
  asset.scene.updateMatrixWorld(true);
  var box = new THREE.Box3().setFromObject(asset.scene);
  if(box.isEmpty()) return 0;
  var zUp = asset.config && asset.config.upAxis === 'z';
  //Z-up: the ground plane is XY. The correction is a pure rotation about X, so ground-Z is -Y.
  var x0 = box.min.x, x1 = box.max.x;
  var z0 = zUp ? -box.max.y : box.min.z, z1 = zUp ? -box.min.y : box.max.z;
  var ex = Math.max(Math.abs(x0), Math.abs(x1)), ez = Math.max(Math.abs(z0), Math.abs(z1));
  var sc = (asset.config && +asset.config.scale > 0) ? +asset.config.scale : 1;
  return Math.sqrt(ex * ex + ez * ez) * sc;
};

//A geometry that SHARES its source's vertex buffers but owns its own attribute list, so a caller
//can hang extra attributes on it (the instancer's per-entry conform quads) or give it a different
//index (explodeMultiMaterial below) without touching the asset's geometry — which the ghost
//previews, the thumbnail renderer and the inspector preview all draw from.
//
//NEVER dispose() the result. Its attributes ARE the source's, so disposing it would free the
//asset's buffers out from under every other user of that mesh. Dropping the reference is the
//whole cleanup; the wrapper object itself is a few dozen bytes.
//
//`index` (optional) replaces the source index — pass null/undefined to inherit it.
ALand.runtime.ObjectLibrary.viewGeometry = function(src, index){
  if(typeof THREE === 'undefined' || !src) return src;
  var g = new THREE.BufferGeometry();
  for(var name in src.attributes){
    if(src.attributes.hasOwnProperty(name)) g.setAttribute(name, src.attributes[name]);
  }
  var idx = (index !== undefined && index !== null) ? index : src.index;
  if(idx) g.setIndex(idx);
  if(index === undefined && src.groups && src.groups.length) g.groups = src.groups.slice();
  if(src.morphAttributes) g.morphAttributes = src.morphAttributes;
  g.morphTargetsRelative = src.morphTargetsRelative;
  //Only inherit cached bounds when the geometry really is the same draw. A sliced index covers a
  //sub-range, so the parent's box would be too big — leave it null and let three compute.
  if(index === undefined){
    g.boundingBox = src.boundingBox;
    g.boundingSphere = src.boundingSphere;
  }
  return g;
};

//--- multi-material explosion -----------------------------------------------------------
//TURN EVERY ARRAY MATERIAL INTO A TREE OF SINGLE-MATERIAL MESHES. This runs once per imported
//scene and it is the single most load-bearing repair in the object pipeline, because FOUR
//separate defects all reduce to "somebody read a property off a material array":
//
//  · GLTFExporter drops a multi-material mesh whose geometry has NO groups outright
//    (vendor/gltf-exporter.js: `if (isMultiMaterial && geometry.groups.length === 0) return null`).
//    Every FBX/OBJ import, split child and LOD level round-trips through that exporter, so the
//    mesh is present all session and missing when the project is reopened.
//  · three itself draws NOTHING for an array material with no groups — it emits one render item
//    per group, and zero groups means zero items. RouteMeshBuilder hits this with bent kit pieces.
//  · ObjectInstancer._shadowMaterials read only material[0]'s cutout, so a multi-material tree
//    cast the shadow of whichever slot happened to be first.
//  · TerrainSunCSM._casterMaterial read `.map`/`.alphaMap` off the ARRAY (undefined), so
//    multi-material foliage cast a solid box into the sun cascades.
//
//Patching those four sites individually would leave the class of bug alive. Removing array
//materials from the pipeline entirely makes all four correct BY CONSTRUCTION.
//
//WHAT IT COSTS: nothing measurable. The group slices PARTITION the original index buffer, so the
//exploded total index count equals the original exactly; vertex attributes are shared by
//reference through viewGeometry, so not one vertex is copied. (Slicing the index rather than
//using drawRange is deliberate: GLTFExporter ignores drawRange, so a drawRange split would be
//undone by the very round trip this exists to survive.)
//
//Returns { exploded, collapsed, dropped } for the caller to report. Idempotent.
ALand.runtime.ObjectLibrary.explodeMultiMaterial = function(scene){
  var out = { exploded: 0, collapsed: 0, dropped: 0 };
  if(!scene || typeof THREE === 'undefined') return out;
  scene.userData = scene.userData || {};
  if(scene.userData._alandExploded) return out;
  scene.userData._alandExploded = true;

  //Collect first: we add children while walking, and traversing a tree you are mutating is a
  //good way to visit your own output.
  var targets = [];
  scene.traverse(function(o){
    if(o.isMesh && o.geometry && Array.isArray(o.material)) targets.push(o);
  });

  for(var t = 0; t < targets.length; t++){
    var mesh = targets[t], mats = mesh.material, geom = mesh.geometry;
    var groups = geom.groups || [];

    if(!groups.length){
      //No groups: three renders nothing for this mesh today, so nothing below is a regression.
      //One material is simply an array that never needed to be one. Several materials means the
      //extra slots are unreachable — there is no information anywhere saying which faces they
      //belong to — so slot 0 is the only honest answer, and it is genuinely lossy.
      mesh.material = mats[0] || null;
      out.collapsed++;
      if(mats.length > 1){
        out.dropped += mats.length - 1;
      }
      continue;
    }

    var srcIdx = geom.index;
    for(var gi = 0; gi < groups.length; gi++){
      var g = groups[gi];
      var count = (g.count === Infinity || g.count == null) ? _alGroupTail(geom, g.start) : g.count;
      if(!(count > 0)) continue;
      var slice = _alSliceIndex(srcIdx, g.start, count);
      var mi = g.materialIndex || 0;
      if(mi < 0) mi = 0; else if(mi > mats.length - 1) mi = mats.length - 1;
      var mat = mats[mi] || null;

      if(gi === 0){
        //The FIRST group stays on the original node. Node identity, name, transform and userData
        //all matter downstream — _meshItems groups by top-level ancestor, splitAsset clones these
        //nodes, and materialSlots stamps keys into userData — so the tree must keep its shape.
        mesh.geometry = ALand.runtime.ObjectLibrary.viewGeometry(geom, slice);
        mesh.material = mat;
      } else {
        //The rest become TRUE SIBLINGS — same parent, same local transform — not children of the
        //original. That distinction matters more than it looks: splitAsset clones member meshes
        //with the recursive Object3D.clone(), and _meshItems already collects every mesh in the
        //tree separately, so a mesh with mesh children gets its subtree cloned AND each child
        //cloned again on its own. Parenting the slices under the original would hand that
        //duplication bug to every multi-material asset anyone ever splits. As siblings they also
        //share the original's top-level ancestor, so node-split still groups them as one part.
        var sib = new THREE.Mesh(ALand.runtime.ObjectLibrary.viewGeometry(geom, slice), mat);
        sib.name = (mesh.name || 'mesh') + '_mat' + mi;
        sib.castShadow = mesh.castShadow;
        sib.receiveShadow = mesh.receiveShadow;
        sib.position.copy(mesh.position);
        sib.quaternion.copy(mesh.quaternion);
        sib.scale.copy(mesh.scale);
        sib.visible = mesh.visible;
        if(mesh.parent) mesh.parent.add(sib); else mesh.add(sib);
      }
      out.exploded++;
    }
  }
  return out;
};

//How many indices are left from `start` — for the open-ended group three writes when a loader
//does not know the count up front.
function _alGroupTail(geom, start){
  var n = geom.index ? geom.index.count
                     : (geom.attributes.position ? geom.attributes.position.count : 0);
  return Math.max(0, n - (start || 0));
}

//One group's slice of the index, as its own BufferAttribute. The VALUES are unchanged — they
//still address the shared vertex arrays — so this is a renumbering of nothing, just a window.
//A non-indexed source has no index to slice, so groups address vertices directly and we
//synthesize the range they name.
function _alSliceIndex(srcIdx, start, count){
  var i;
  if(srcIdx){
    var src = srcIdx.array;
    var arr = new src.constructor(count);
    for(i = 0; i < count; i++) arr[i] = src[start + i];
    return new THREE.BufferAttribute(arr, 1);
  }
  var big = (start + count) > 65535;
  var gen = big ? new Uint32Array(count) : new Uint16Array(count);
  for(i = 0; i < count; i++) gen[i] = start + i;
  return new THREE.BufferAttribute(gen, 1);
}

//Merge one-time import config (collider/pivot/upAxis/useLOD) onto an asset.
ALand.runtime.ObjectLibrary.prototype.setConfig = function(id, patch){
  for(var i = 0; i < this.assets.length; i++){
    if(this.assets[i].id === id){
      var asset = this.assets[i];
      var c = asset.config || (asset.config = {});
      //An alpha change has to REACH THE MATERIALS, not just sit in the config. The materials are
      //shared by reference with ObjectInstancer's prototypes, ObjectPreview and the thumbnail
      //renderer, so re-running the policy here is what makes the setting visible everywhere at
      //once — and clearing the latch is what lets a decision already made be un-made.
      var alphaTouched = patch && (patch.alphaMode !== undefined || patch.alphaTest !== undefined ||
                                   patch.alphaEdge !== undefined);
      for(var k in patch){ if(patch.hasOwnProperty(k)) c[k] = patch[k]; }
      if(alphaTouched){
        c._autoCutoutDone = false;
        var OM = ALand.runtime.ObjectMaterial;
        if(OM){
          var policy = ALand.runtime.ObjectLibrary.alphaOf(c);
          var scenes = [asset.scene].concat(asset._lodScenes || []);
          for(var s = 0; s < scenes.length; s++){
            if(scenes[s]) OM.autoCutoutScene(scenes[s], null, policy);
          }
        }
      }
      this._changed();
      return;
    }
  }
};

function _alAsset(self, id){
  for(var i = 0; i < self.assets.length; i++){ if(self.assets[i].id === id) return self.assets[i]; }
  return null;
}

//--- hand-assigned material textures ------------------------------------------
//An imported mesh routinely arrives with no usable maps: an FBX names its textures by the
//authoring machine's absolute path, and a map bound to a slot three.js has no equivalent for
//(the grass pack writes ROUGHNESS into FBX's glossiness slot) is dropped outright. These
//methods are the after-the-fact assignment path the Configure modal drives. Everything
//assigned here survives the conversion to GLB, so an FBX/OBJ ends up with a PBR set the
//format it came from could not have carried.
//
//Assignment is applied to the live material immediately (ObjectInstancer's protos and
//ObjectPreview both hold the scene's materials by reference, so the viewport, the preview and
//the thumbnail all follow) and RECORDED AS A FILENAME in config. The pixels persist as loose
//files under objects/textures/ rather than being re-baked into the asset's GLB, for two
//reasons: saveObjects skips an asset that already has a _persistFile, so a later edit would
//never reach disk; and GLTFExporter re-encodes every texture through a canvas, a premultiplied-
//alpha round trip that damages exactly the cutout alpha foliage needs.
//
//PER LEVEL. Level 0 is the base mesh; levels 1..N are the attached LOD meshes, each a scene of
//its own with its own materials. A level with nothing set INHERITS the level below it — LOD0
//and LOD1 are normally the same plant sharing one texture set, so assigning it twice would be
//busywork — while an impostor, which has its own billboard atlas, simply overrides. Inheritance
//is BY SLOT INDEX, not by key: a LOD mesh's materials are different objects with different
//names, so there is no key to match on, and "the nth material of the nth level" is the only
//correspondence the data actually supports.

function _alTexExt(name){
  var m = /\.(png|jpe?g|webp|bmp|gif)$/i.exec(name || '');
  return m ? m[0].toLowerCase() : '.png';
}

//Deterministic and collision-free, so a re-save overwrites in place instead of accumulating
//orphans (object assets have no GC pass).
function _alTexPersistName(assetId, level, matKey, channel, fileName){
  var slug = String(matKey || 'mat').replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '') || 'mat';
  return assetId + '_L' + (level | 0) + '_' + slug + '_' + channel + _alTexExt(fileName);
}

//The scene for one level: 0 = the base mesh, N = the Nth attached LOD.
function _alLevelScene(asset, level){
  if(!asset) return null;
  if(!level) return asset.scene || null;
  return (asset._lodScenes || [])[level - 1] || null;
}

ALand.runtime.ObjectLibrary.prototype.levelCount = function(id){
  var a = _alAsset(this, id);
  return a ? 1 + ((a._lodScenes || []).length) : 0;
};

//The stored record for one level, creating it on demand. Level 0 keeps the flat
//`materialTextures` key it has always had; the rest hang off `lodMaterialTextures`.
function _alLevelStore(cfg, level, create){
  if(!level){
    if(!cfg.materialTextures && !create) return null;
    return cfg.materialTextures || (cfg.materialTextures = {});
  }
  var all = cfg.lodMaterialTextures;
  if(!all){ if(!create) return null; all = cfg.lodMaterialTextures = {}; }
  if(!all[level] && !create) return null;
  return all[level] || (all[level] = {});
}

//The config to APPLY to a level: its own records where it has them, the nearest lower level's
//where it does not. Returned keyed by THIS level's material keys, which is what
//applyMaterialConfig matches against.
function _alResolvedMatCfg(asset, level){
  var OM = ALand.runtime.ObjectMaterial, out = {};
  var scene = _alLevelScene(asset, level);
  if(!OM || !scene) return out;
  var cfg = asset.config || {};
  var slots = OM.materialSlots(scene);
  //Every level's key list, so index i at this level can find index i further down.
  var keys = [];
  for(var L = 0; L <= level; L++){
    var sc = _alLevelScene(asset, L);
    keys[L] = sc ? OM.materialSlots(sc).map(function(s){ return s.key; }) : [];
  }
  for(var i = 0; i < slots.length; i++){
    for(var lv = level; lv >= 0; lv--){
      var store = _alLevelStore(cfg, lv, false);
      var k = keys[lv] && keys[lv][i];
      if(store && k && store[k]){ out[slots[i].key] = store[k]; break; }
    }
  }
  return out;
}

//The record to WRITE for one material on one level, forking an inherited one on first touch.
//
//A level that is borrowing its maps from the level below has no record of its own. Editing one
//field of it has to copy the whole borrowed set down first — create a bare record instead and
//changing a single slider silently strips every map that level was rendering with.
//
//RESOLVE BEFORE CREATING. Writing the empty record first makes this level its own nearest match,
//so the resolver hands back that empty object rather than what the level was actually using.
function _alForkRecord(asset, level, matKey){
  var cfg = asset.config || (asset.config = {});
  var slot = _alLevelStore(cfg, level | 0, true);
  var rec = slot[matKey];
  if(rec) return rec;
  var inherited = _alResolvedMatCfg(asset, level | 0)[matKey];
  rec = slot[matKey] = {};
  if(inherited) for(var k in inherited) if(inherited.hasOwnProperty(k)) rec[k] = inherited[k];
  return rec;
}

//Re-apply the whole material config across EVERY level, then redo the downstream decisions that
//depend on what the maps contain. Every level is done on every change because inheritance means
//an edit at level 0 can change what level 2 renders.
function _alApplyMatCfg(self, asset){
  if(!_alApplyMatCfgCore(self._objTexCache || (self._objTexCache = {}), asset)) return;
  //Trailing debounce on the thumbnail: a slider drag lands here every tick, and the card
  //thumbnail only needs the value you let go at.
  clearTimeout(asset._thumbTimer);
  asset._thumbTimer = setTimeout(function(){
    asset._thumbTimer = null;
    if(self.assets.indexOf(asset) < 0 || !asset.scene) return;
    _alRenderThumb(self, asset, null);
    self._changed();
  }, 250);
  self._changed();
}

//The part of applying an asset's Materials-tab record that needs no library: the editor's
//_alApplyMatCfg wraps it with a thumbnail and a change event, and a compiled world's ObjectScene
//calls it through applyMaterialConfigFrom below. One copy, so the build cannot render a
//material differently from the editor that authored it. `cache` maps persist name → Texture.
function _alApplyMatCfgCore(cache, asset){
  var OM = ALand.runtime.ObjectMaterial;
  if(!OM || !asset) return false;
  var cfg = asset.config || (asset.config = {});
  var resolve = function(name){ return cache[name] || null; };
  var levels = 1 + ((asset._lodScenes || []).length);
  for(var L = 0; L < levels; L++){
    var sc = _alLevelScene(asset, L);
    if(!sc) continue;
    OM.applyMaterialConfig(sc, _alResolvedMatCfg(asset, L), resolve);
    //LOD levels take the SAME alpha policy as the base mesh. An impostor billboard is nothing
    //but alpha, so a level that auto-detected differently from its base would be the one thing
    //most likely to be noticed — the leaves changing at the exact distance the level swaps.
    if(L) OM.autoCutoutScene(sc, null, ALand.runtime.ObjectLibrary.alphaOf(cfg));
  }
  //THE CUTOUT LATCH HAS TO BE RELEASED. autoCutout only ever runs once per asset
  //(config._autoCutoutDone), which is right at import time — but an albedo assigned by hand
  //afterwards is precisely the case where the alpha channel first becomes readable, and
  //without re-running it the asset keeps crate-shaped shadows forever.
  cfg._autoCutoutDone = false;
  OM.autoCutout(asset);
  return true;
}

//Every texture FILE an asset's Materials-tab record names, across all levels, deduped. Only the
//map channels are filenames: the same record holds the ORM routing flags, the normal Y-flip, the
//face-sidedness (a STRING, indistinguishable from a filename by type) and the numeric overrides.
//null is "the user cleared this channel" and names no file. Used by the editor's reload, by
//Compile Land (to ship the files) and by the compiled runtime (to fetch them).
ALand.runtime.ObjectLibrary.materialTextureNames = function(cfg){
  cfg = cfg || {};
  var OM = ALand.runtime.ObjectMaterial;
  var CH = (OM && OM.TEX_CHANNELS) || [];
  var lod = cfg.lodMaterialTextures || {};
  var stores = [cfg.materialTextures].concat(Object.keys(lod).map(function(k){ return lod[k]; }));
  var seen = {}, out = [];
  stores.forEach(function(mt){
    if(!mt) return;
    Object.keys(mt).forEach(function(matKey){
      var rec = mt[matKey] || {};
      CH.forEach(function(c){
        var n = rec[c.key];
        if(typeof n === 'string' && n && !seen[n]){ seen[n] = true; out.push(n); }
      });
    });
  });
  return out;
};

//The same walk, answering WHICH channels each file serves: { name: ['albedo', 'orm', ...] }.
//Compile Land's KTX2 pass needs it to pick a file's codec settings (a normal map is encoded as
//one, colour maps as sRGB, ORM as linear data).
ALand.runtime.ObjectLibrary.materialTextureChannels = function(cfg){
  cfg = cfg || {};
  var OM = ALand.runtime.ObjectMaterial;
  var CH = (OM && OM.TEX_CHANNELS) || [];
  var lod = cfg.lodMaterialTextures || {};
  var stores = [cfg.materialTextures].concat(Object.keys(lod).map(function(k){ return lod[k]; }));
  var out = {};
  stores.forEach(function(mt){
    if(!mt) return;
    Object.keys(mt).forEach(function(matKey){
      var rec = mt[matKey] || {};
      CH.forEach(function(c){
        var n = rec[c.key];
        if(typeof n !== 'string' || !n) return;
        var list = out[n] || (out[n] = []);
        if(list.indexOf(c.key) < 0) list.push(c.key);
      });
    });
  });
  return out;
};

//Does this config carry a Materials-tab record at all? Cleared channels and the scalar overrides
//need no file, so a record with zero filenames still has to be applied.
ALand.runtime.ObjectLibrary.hasMaterialConfig = function(cfg){
  cfg = cfg || {};
  return !!(cfg.materialTextures || (cfg.lodMaterialTextures && Object.keys(cfg.lodMaterialTextures).length));
};

//FOR A COMPILED WORLD: apply an asset's Materials-tab record to a freshly loaded GLB.
//
//⚠ WITHOUT THIS A BUILD SHOWED A DIFFERENT OBJECT FROM THE EDITOR. Hand-assigned maps live as
//loose files under objects/textures/ and the routing/overrides only in config — the GLB often
//carries neither (it is copied as imported, never re-exported). The editor re-applied them on
//every load; the runtime never did, and Compile Land never shipped the files. So in a build an
//albedo assigned in the tab was simply absent (the bare base colour: solid WHITE), and an ORM
//routed to "no metal" fell back to three reading blue as metalness (chrome with nothing to
//reflect: solid BLACK). `asset` is {scene, config}; `urlFor(name)` resolves a persist name to a
//URL. cb() always runs, after the textures have landed or failed.
//opts (optional, compiled worlds): { ktx2: { name: true }, ktx2Loader } — a map listed in `ktx2`
//has a <file>.ktx2 beside it (Compile Land's size pass, stored bottom row first because these maps
//load with flipY, which a compressed texture cannot do); it loads through the KTX2Loader as BC7 /
//ASTC, and any failure falls back to the original file.
ALand.runtime.ObjectLibrary.applyMaterialConfigFrom = function(asset, urlFor, cb, opts){
  opts = opts || {};
  var done = function(){ if(cb) cb(); };
  var OL = ALand.runtime.ObjectLibrary;
  if(!asset || !asset.scene || !OL.hasMaterialConfig(asset.config) ||
     typeof THREE === 'undefined' || !THREE.TextureLoader){ done(); return; }
  OL.loadMaterialTextures(OL.materialTextureNames(asset.config), urlFor, opts, function(cache){
    _alApplyMatCfgCore(cache, asset); done();
  });
};

//Fetch Materials-tab map files into { name: THREE.Texture }; cb(cache) once all have landed or
//failed. opts as applyMaterialConfigFrom's (a listed map's .ktx2 first, the original on failure),
//plus opts.ktx2Url(name) when the .ktx2's URL is not simply urlFor(name) + '.ktx2' (a versioned one).
ALand.runtime.ObjectLibrary.loadMaterialTextures = function(names, urlFor, opts, cb){
  opts = opts || {};
  var cache = {}, left = names.length;
  var finish = function(){ cb(cache); };
  if(!left || typeof THREE === 'undefined' || !THREE.TextureLoader){ finish(); return; }
  var loader = new THREE.TextureLoader();
  //Encrypted build: opts.keyFor(name) → the map's key (ObjectScene, from objects.json `crypto`).
  //Fetched and decrypted by AssetCrypto; a .ktx2 is then transcoded straight from the buffer.
  var AC = ALand.runtime.AssetCrypto;
  var keyOf = function(n){ return (opts.keyFor && AC) ? opts.keyFor(n) : null; };
  var missing = function(n){
    console.warn('[a-land] missing object texture ' + n + ' — the build will not match the editor');
    if(--left === 0) finish();
  };
  var got = function(n, t){ cache[n] = t; if(--left === 0) finish(); };
  var plain = function(n){
    var key = keyOf(n), url = urlFor(n);
    if(!key){ loader.load(url, function(t){ got(n, t); }, undefined, function(){ missing(n); }); return; }
    //An image decodes from a URL (TextureLoader → <img>, which keeps flipY and colour handling
    //exactly as an unencrypted build has them), so the decrypted bytes get a blob: URL for the
    //length of the decode and it is revoked the moment the image has loaded or failed.
    AC.fetchBytes(url, key).then(function(buf){
      var ext = (/\.([a-z0-9]+)(?:[?#]|$)/i.exec(url) || [])[1];
      var type = ({png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp'})[String(ext).toLowerCase()] || '';
      var blobUrl = URL.createObjectURL(new Blob([buf], type ? {type: type} : undefined));
      loader.load(blobUrl, function(t){ URL.revokeObjectURL(blobUrl); got(n, t); },
                  undefined, function(){ URL.revokeObjectURL(blobUrl); missing(n); });
    }, function(err){
      console.warn('[a-land] could not decrypt object texture ' + n + ': ' + ((err && err.message) || err));
      missing(n);
    });
  };
  var ktx2 = function(n){
    var K = opts.ktx2Loader, url = opts.ktx2Url ? opts.ktx2Url(n) : urlFor(n) + '.ktx2', key = keyOf(n);
    if(!key){ K.load(url, function(t){ got(n, t); }, undefined, function(){ plain(n); }); return; }
    AC.fetchBytes(url, key).then(function(buf){
      return new Promise(function(res, rej){
        if(K.parse) K.parse(buf, res, rej);
        else if(K._createTexture) K._createTexture(buf).then(res, rej);
        else rej(new Error('this KTX2Loader cannot parse a buffer'));
      });
    }).then(function(t){ got(n, t); }, function(){ plain(n); });
  };
  names.forEach(function(n){
    if(opts.ktx2Loader && opts.ktx2 && opts.ktx2[n]){ ktx2(n); return; }
    plain(n);
  });
};

//--- streamed levels (a compiled world's ObjectScene) --------------------------------------------
//A world whose models ship LOD levels loads them one file at a time, coarse first, so a level can
//arrive before level 0 — which the editor-side helpers above assume is there (prepareLoadedScene
//works on asset.scene; _alResolvedMatCfg inherits records BY SLOT POSITION from the levels below,
//which it reads off their scenes). These do the same job for one level's scene on its own.

//The Materials-tab config every level resolves to, keyed by material slot: what
//applyMaterialConfig takes. Compile Land calls it in the editor, where every level is loaded, and
//ships the answers (objects.json `levelMaterials`), so a streamed level never needs its neighbours.
ALand.runtime.ObjectLibrary.resolvedMaterialConfig = function(asset, level){
  return _alResolvedMatCfg(asset, level | 0);
};

//prepareLoadedScene's finishing, for any one level's scene: multi-material split, PBR coercion,
//slot keys, dead maps. Then the level's own Materials-tab record (`levelCfg`, resolved at compile;
//`cache` = loadMaterialTextures' result), and THEN the cutout decision, which must see the albedo
//the record assigned. Same order as a level loaded the editor's way.
ALand.runtime.ObjectLibrary.finishStreamedLevel = function(asset, scene, levelCfg, cache){
  if(!scene) return;
  var OL = ALand.runtime.ObjectLibrary, OM = ALand.runtime.ObjectMaterial;
  var ex = OL.explodeMultiMaterial(scene);
  if(ex.dropped && typeof console !== 'undefined' && console.warn){
    console.warn('[a-land] ' + ((asset && (asset.name || asset.id)) || 'model') + ': ' + ex.dropped +
                 ' material slot(s) could not be recovered (no face groups); only the first is kept.');
  }
  if(!OM) return;
  OM.normalizeScene(scene);
  OM.materialSlots(scene);
  OM.dropDeadTextures(scene);
  if(levelCfg && cache) OM.applyMaterialConfig(scene, levelCfg, function(n){ return cache[n] || null; });
  OM.autoCutoutScene(scene, null, OL.alphaOf(asset && asset.config));
};

//The material slots the inspector lists for one level, one row per slot. See
//ObjectMaterial.materialSlots for why the key is stamped into userData rather than re-derived.
//Each slot also reports the record in force (`cfg`) and whether that record is this level's own
//or inherited from below (`inherited`), so the UI can say which.
ALand.runtime.ObjectLibrary.prototype.materialSlots = function(id, level){
  var asset = _alAsset(this, id);
  var OM = ALand.runtime.ObjectMaterial;
  level = level | 0;
  var scene = _alLevelScene(asset, level);
  if(!asset || !scene || !OM) return [];
  var slots = OM.materialSlots(scene);
  var resolved = _alResolvedMatCfg(asset, level);
  var own = _alLevelStore(asset.config || {}, level, false) || {};
  for(var i = 0; i < slots.length; i++){
    slots[i].cfg = resolved[slots[i].key] || {};
    slots[i].inherited = !own[slots[i].key] && !!resolved[slots[i].key];
  }
  return slots;
};

//Assign one image File to one channel ('albedo'|'normal'|'orm'|'emissive') of one material slot
//on one level. cb(true|false).
ALand.runtime.ObjectLibrary.prototype.setMaterialTexture = function(id, level, matKey, channel, file, cb){
  var self = this, asset = _alAsset(this, id), OM = ALand.runtime.ObjectMaterial;
  level = level | 0;
  if(!asset || !file || !matKey || !OM || !window.THREE || !THREE.TextureLoader){ if(cb) cb(false); return; }
  var ok = false, CH = OM.TEX_CHANNELS || [];
  for(var i = 0; i < CH.length; i++) if(CH[i].key === channel) ok = true;
  if(!ok){ if(cb) cb(false); return; }

  var name = _alTexPersistName(id, level, matKey, channel, file.name);
  var url = URL.createObjectURL(file);
  new THREE.TextureLoader().load(url, function(tex){
    self._objTextures[name] = { file: file, persisted: false };
    var texCache = self._objTexCache || (self._objTexCache = {});
    //The persist name is deterministic per (asset, level, material, channel), so re-picking a
    //map REPLACES the texture under the same key. The old one is bound nowhere once the
    //config is re-applied below; free it (and its colour-space clone) or it stays on the GPU.
    var prev = texCache[name];
    texCache[name] = tex;
    if(prev && prev !== tex) setTimeout(function(){ ALand.runtime.disposeTextureAndClones(prev); }, 0);
    var rec = _alForkRecord(asset, level, matKey);
    rec[channel] = name;
    //A packed ORM and a lone greyscale roughness map look identical in a file picker, and
    //routing the second one into metalness would make every blade of grass chrome. Read the
    //pixels and pick the routing; the user can override either way afterwards.
    if(channel === 'orm'){
      var d = OM.defaultOrmChannels(tex);
      rec.ormAo = d.ormAo; rec.ormRough = d.ormRough; rec.ormMetal = d.ormMetal;
    }
    _alApplyMatCfg(self, asset);
    try { URL.revokeObjectURL(url); } catch(e){}   //the image is decoded by now
    if(cb) cb(true);
  }, undefined, function(){
    try { URL.revokeObjectURL(url); } catch(e){}
    console.warn('[a-land] could not decode texture ' + (file && file.name));
    if(cb) cb(false);
  });
};

//Clear one channel. The null is RECORDED, not deleted: "the user removed this map" has to
//outlive a reload — and on an inheriting level it is also what says "no, not the one below".
ALand.runtime.ObjectLibrary.prototype.clearMaterialTexture = function(id, level, matKey, channel){
  var asset = _alAsset(this, id);
  if(!asset) return;
  _alForkRecord(asset, level, matKey)[channel] = null;
  _alApplyMatCfg(this, asset);
};

ALand.runtime.ObjectLibrary.MAT_PARAMS = ['ormAo', 'ormRough', 'ormMetal',
                                          'roughnessValue', 'metalnessValue', 'normalFlipY', 'sides'];

//Flag/scalar overrides on a material slot: which channels the surface map supplies, the flat
//values standing in for the ones it does not, the normal Y-flip, and the face-sidedness.
ALand.runtime.ObjectLibrary.prototype.setMaterialParam = function(id, level, matKey, key, value){
  var asset = _alAsset(this, id);
  if(!asset) return;
  if(ALand.runtime.ObjectLibrary.MAT_PARAMS.indexOf(key) < 0) return;
  _alForkRecord(asset, level, matKey)[key] = value;
  _alApplyMatCfg(this, asset);
};

//Reload entry point: hand back every persisted texture this asset references, as
//{ persistName: url }, and the whole config is re-applied across every level in one pass. cb()
//on done.
ALand.runtime.ObjectLibrary.prototype.applyMaterialTextures = function(id, urlsByName, cb){
  var self = this, asset = _alAsset(this, id);
  var done = function(){ if(cb) cb(); };
  if(!asset || !asset.scene || !window.THREE || !THREE.TextureLoader){ done(); return; }
  var cache = self._objTexCache || (self._objTexCache = {});
  var names = Object.keys(urlsByName || {});
  if(!names.length){
    //Still worth a pass — sliders, channel routing and cleared channels need no pixels at all.
    _alApplyMatCfg(self, asset);
    done(); return;
  }
  var left = names.length, loader = new THREE.TextureLoader();
  names.forEach(function(n){
    loader.load(urlsByName[n], function(t){
      cache[n] = t;
      if(--left === 0){ _alApplyMatCfg(self, asset); done(); }
    }, undefined, function(){
      console.warn('[a-land] missing object texture ' + n);
      if(--left === 0){ _alApplyMatCfg(self, asset); done(); }
    });
  });
};

//Parse a separate collision-mesh file (glb/gltf) and stash its parsed scene on the asset as
//`_colliderScene` (non-serialized, like `scene`) plus a tri count + filename in `config`.
//save.js exports the scene to objects/<id>.collider.glb (config.colliderFile) and
//attachColliderScene puts it back on reload — it used to be session-only.
//The inspector overlays `_colliderScene` as a wireframe to confirm fit; the physics pipeline
//(a-water hulls, convex/mesh colliders) consumes it later. cb(true|false) on done.
ALand.runtime.ObjectLibrary.prototype.loadColliderMesh = function(id, file, cb){
  var self = this, asset = null;
  for(var i = 0; i < this.assets.length; i++){ if(this.assets[i].id === id){ asset = this.assets[i]; break; } }
  var fmt = file ? _alFormatOf(file.name) : null;
  if(!asset || !file || !window.THREE || (fmt !== 'glb' && fmt !== 'gltf' && fmt !== 'fbx')){ if(cb) cb(false); return; }
  var reader = new FileReader();
  reader.onload = function(){
    _alParseBuffer(fmt, reader.result, file.name, function(result){
      var sc = result.scene;
      asset._colliderScene = sc;
      var tris = 0;
      if(sc) sc.traverse(function(o){
        if(o.isMesh && o.geometry){ var g = o.geometry, pos = g.attributes && g.attributes.position;
          if(pos) tris += g.index ? (g.index.count / 3) : (pos.count / 3); }
      });
      var c = asset.config || (asset.config = {});
      c.collider = 'mesh'; c.colliderMesh = file.name; c.colliderTris = Math.round(tris);
      //New bytes: whatever colliderFile names on disk is now the OLD hull. save.js re-exports
      //when this is false (see saveObjects' collider pass).
      asset._colliderPersisted = false;
      self._changed();
      if(cb) cb(true);
    }, function(){ if(cb) cb(false); });
  };
  reader.onerror = function(){ if(cb) cb(false); };
  reader.readAsArrayBuffer(file);
};

//Screen coverage (% of viewport height) at or below which each custom level takes over. The
//base mesh is level 0 and is implicitly 100. Editable per level in the inspector; these are
//the starting points.
//
//WAS [45, 18, 7], and that swapped far too early: coverage ≈ 60·h/d at A-Frame's 80° fov, so a
//15 m tree left full detail at 20 m and was a billboard by ~220 m. [25, 10, 4] puts the same
//tree's swaps at ~36 / 89 / 223 m (and a 4th level, 2%, at ~450 m). Levels past the table halve.
//THE ONE TABLE: the instancer's fallback and the inspector read lodScreenDefault, not their own.
ALand.runtime.ObjectLibrary.LOD_SCREEN_DEFAULTS = [25, 10, 4];
ALand.runtime.ObjectLibrary.lodScreenDefault = function(k, table){
  var D = table || ALand.runtime.ObjectLibrary.LOD_SCREEN_DEFAULTS;
  k = k | 0;
  if(k < D.length) return D[k];
  return Math.max(1, Math.round(D[D.length - 1] / Math.pow(2, k - D.length + 1)));
};
//Re-seed thresholds that are still the OLD defaults for their rank (never edited by hand) to the
//new table. Idempotent; true if anything changed. Called on reload and when the instancer builds
//levels, so both the editor and an already-compiled world pick the new distances up.
var _alOldLodScreens = [45, 18, 7];
ALand.runtime.ObjectLibrary.migrateLodScreens = function(cfg){
  var L = cfg && cfg.customLods, OL = ALand.runtime.ObjectLibrary, hit = false;
  if(!L || !L.length || cfg._lodScreensV2) return false;
  for(var k = 0; k < L.length; k++){
    var e = L[k];
    if(!e || e._screenEdited) continue;
    if(e.screen === OL.lodScreenDefault(k, _alOldLodScreens)){ e.screen = OL.lodScreenDefault(k); hit = true; }
  }
  cfg._lodScreensV2 = true;
  return hit;
};

//Count the triangles in a parsed scene. Shared by every path that reports a mesh's cost.
function _alCountTris(scene){
  var tris = 0;
  if(scene) scene.traverse(function(o){
    if(o.isMesh && o.geometry){
      var g = o.geometry, pos = g.attributes && g.attributes.position;
      if(pos) tris += g.index ? (g.index.count / 3) : (pos.count / 3);
    }
  });
  return Math.round(tris);
}

//Attach hand-authored LOD meshes to an asset, KEEPING THEIR GEOMETRY.
//
//This is the pattern loadColliderMesh established: parse the file, stash the live scene on the
//asset under a non-serialized key, and record only descriptive metadata in `config`. The scenes
//are what ObjectInstancer renders at distance and what save.js exports as per-level GLBs.
//
//`fileList` is taken straight from the picker and bucketed here, so the user can select an
//impostor mesh together with its own billboard atlas in one go — the images become the texture
//pool for the meshes in the same pick, exactly as on the main import.
//
//Levels are ranked by triangle count descending, so the most detailed upload becomes level 1
//regardless of the order they were picked in. cb(count) once every file has settled.
ALand.runtime.ObjectLibrary.prototype.loadLodMesh = function(id, fileList, cb){
  var self = this, asset = null;
  for(var i = 0; i < this.assets.length; i++){ if(this.assets[i].id === id){ asset = this.assets[i]; break; } }
  var files = Array.prototype.slice.call(fileList || []);
  if(!asset || !files.length || !window.THREE){ if(cb) cb(0); return; }

  var meshes = [], imagesByName = {};
  files.forEach(function(f){
    var fmt = _alFormatOf(f.name);
    if(/\.(png|jpe?g|webp|bmp|tga|gif)$/i.test(f.name)){ imagesByName[f.name.toLowerCase()] = f; return; }
    if(fmt === 'glb' || fmt === 'gltf' || fmt === 'fbx') meshes.push(f);
  });
  if(!meshes.length){ if(cb) cb(0); return; }

  asset._lodScenes = asset._lodScenes || [];
  var cfg = asset.config || (asset.config = {});
  cfg.customLods = cfg.customLods || [];

  var pending = meshes.length, added = 0;
  function finish(){
    if(--pending > 0) return;
    //Rank by cost, keeping each level's scene beside its metadata through the sort.
    var pairs = cfg.customLods.map(function(entry, k){ return { entry: entry, scene: asset._lodScenes[k] }; });
    pairs.sort(function(a, b){ return (b.entry.tris || 0) - (a.entry.tris || 0); });
    cfg.customLods = pairs.map(function(p, k){
      //Re-seed the threshold from the level's new rank unless the user has edited it.
      if(!p.entry._screenEdited) p.entry.screen = ALand.runtime.ObjectLibrary.lodScreenDefault(k);
      p.entry.name = p.entry.name || ('LOD' + (k + 1));
      return p.entry;
    });
    asset._lodScenes = pairs.map(function(p){ return p.scene; });
    cfg.lodMode = 'custom';
    cfg.useLOD = true;
    self._changed();
    if(cb) cb(added);
  }

  meshes.forEach(function(file){
    var fmt = _alFormatOf(file.name);
    var reader = new FileReader();
    reader.onload = function(){
      var levelScene = null;   //this file's scene, for its own onTextures — see below
      _alParseBuffer(fmt, reader.result, file.name, function(result){
        var sc = levelScene = result.scene;
        if(!sc){ finish(); return; }
        //Same treatment the base mesh gets, and for the same reasons: no array materials past
        //here (the level is re-exported to its own GLB, which would drop them), and a LOD that
        //stayed MeshPhong would fall out of the whole shading pipeline (adopt()'s PBR gate) and
        //shade differently from level 0.
        ALand.runtime.ObjectLibrary.explodeMultiMaterial(sc);
        if(ALand.runtime.ObjectMaterial) ALand.runtime.ObjectMaterial.normalizeScene(sc);
        //A KTX2 level cannot be re-exported (GLTFExporter has no way to read a compressed
        //texture back), so save.js writes these original bytes instead — the same thing it does
        //for every base GLB. A plain property, NOT userData: userData is serialized.
        if(result.compressedTextures && fmt === 'glb') sc._alandSourceBytes = file;
        //glTF's textures are decoded by the time parse calls back (the FBX branch is the only
        //one with a later onTextures), so a GLB level gets its cutout pass HERE. It never did:
        //the only call sat in onTextures, which GLB never fires, so a level's leaves kept the
        //loader's BLEND — unsorted, no depth write, alpha averaging away with distance.
        if(fmt !== 'fbx') _alFinishLodMaterials(asset, sc);
        asset._lodScenes.push(sc);
        cfg.customLods.push({ name: file.name, source: 'custom', tris: _alCountTris(sc), screen: 0, file: null });
        added++;
        finish();
      }, function(err){
        console.warn('[a-land] ObjectLibrary: LOD parse failed for ' + file.name, err);
        finish();
      }, imagesByName, function(){
        //Textures settled for this level — a cutout LOD needs the same treatment as its base,
        //and so does the dead-map sweep (an impostor whose atlas never resolved is a black card).
        //THIS file's scene, not `_lodScenes.length - 1`: with several files in one pick the
        //last-pushed level is whichever parsed last, and the sweep landed on the wrong one.
        if(levelScene) _alFinishLodMaterials(asset, levelScene);
        self._changed();
      });
    };
    reader.onerror = function(){ finish(); };
    reader.readAsArrayBuffer(file);
  });
};

//One LOD level's post-parse material pass (editor paths): drop never-arrived maps, then the
//asset's alpha policy — the same pair finishStreamedLevel runs for a compiled world.
function _alFinishLodMaterials(asset, scene){
  var OM = ALand.runtime.ObjectMaterial;
  if(!OM || !scene) return;
  OM.dropDeadTextures(scene);
  OM.autoCutoutScene(scene, null, ALand.runtime.ObjectLibrary.alphaOf(asset && asset.config));
}

//The config a split child inherits from its parent.
//
//INHERIT EVERYTHING, THEN DROP WHAT IS GENUINELY PER-ASSET. This used to be an allow-list of
//named fields, which quietly loses every property added afterwards — "Blocks light", "Walk on
//it", surface type, albedo tint and alphaTest were all being dropped that way, and ground
//contact + ground shaping would have been too. An opt-out list fails safe: a new setting
//propagates unless someone says it shouldn't.
//
//`scale` is the important one and it is INHERITED: a child's geometry is carved out in the
//parent's unit space, so the parent's scale is exactly what gives it the same world size it had
//inside the whole.
ALand.runtime.ObjectLibrary.splitChildConfig = function(parentCfg){
  var c = {}, k;
  for(k in (parentCfg || {})) if(parentCfg.hasOwnProperty(k)) c[k] = parentCfg[k];

  //The collision hull was authored around the WHOLE object; one piece of it is not a hull for
  //the piece. Drop it and fall back to a box rather than leaving collider:'mesh' with no mesh,
  //which is a state nothing downstream expects.
  if(c.collider === 'mesh') c.collider = 'box';
  delete c.colliderMesh; delete c.colliderTris; delete c.colliderFile;

  //Same argument for LOD levels: the parent's reduced meshes are reductions of the whole, so a
  //child pointing at them would render every sibling whenever it dropped a level.
  delete c.customLods;
  //…and with the levels goes their per-level material config, which is keyed by level index and
  //would otherwise be orphaned records pointing at meshes the child does not have.
  delete c.lodMaterialTextures;
  if(c.lodMode === 'custom'){ c.lodMode = 'none'; c.useLOD = false; }

  //Let the child decide for itself — its materials are its own now, and re-running the check
  //costs one canvas read.
  delete c._autoCutoutDone;
  return c;
};

//Re-attach one saved LOD level at a known index, from already-fetched GLB bytes. The reload
//counterpart of loadLodMesh: the metadata is already back (it rode in the manifest's config),
//so this only restores the geometry, in place, without re-ranking anything.
ALand.runtime.ObjectLibrary.prototype.attachLodScene = function(id, index, buffer, fileName, cb){
  var self = this, asset = null;
  for(var i = 0; i < this.assets.length; i++){ if(this.assets[i].id === id){ asset = this.assets[i]; break; } }
  if(!asset || !buffer || !window.THREE){ if(cb) cb(false); return; }
  _alParseBuffer(_alFormatOf(fileName) || 'glb', buffer, fileName || '', function(result){
    if(!result.scene){ if(cb) cb(false); return; }
    asset._lodScenes = asset._lodScenes || [];
    asset._lodScenes[index] = result.scene;
    //See loadLodMesh: a KTX2 level is saved as its bytes, never re-exported.
    if(result.compressedTextures && /\.glb$/i.test(fileName || '')) result.scene._alandSourceBytes = new Blob([buffer]);
    //Same rule as the base mesh: no array materials past this line. A level is re-exported to
    //its own GLB by save.js, so an un-exploded multi-material level would be dropped by the
    //exporter and come back as a hole at that LOD distance.
    ALand.runtime.ObjectLibrary.explodeMultiMaterial(result.scene);
    //Persisted levels are already GLB with MeshStandardMaterial, but normalizing is a no-op
    //there and keeps this honest if the export ever changes.
    if(ALand.runtime.ObjectMaterial) ALand.runtime.ObjectMaterial.normalizeScene(result.scene);
    //…and the alpha policy, which a reloaded level otherwise only got if a Materials-tab record
    //happened to trigger _alApplyMatCfgCore.
    _alFinishLodMaterials(asset, result.scene);
    self._changed();
    if(cb) cb(true);
  }, function(){ if(cb) cb(false); });
};

//Re-attach a saved collision mesh from already-fetched GLB bytes. The reload counterpart of
//loadColliderMesh: `collider`, `colliderMesh` and `colliderTris` rode back in the config, so this
//only restores the geometry. Shared by the editor's reload (save.js) and dist (ObjectScene).
ALand.runtime.ObjectLibrary.prototype.attachColliderScene = function(id, buffer, fileName, cb){
  var asset = null;
  for(var i = 0; i < this.assets.length; i++){ if(this.assets[i].id === id){ asset = this.assets[i]; break; } }
  if(!asset || !buffer || !window.THREE){ if(cb) cb(false); return; }
  var self = this;
  _alParseBuffer(_alFormatOf(fileName) || 'glb', buffer, fileName || '', function(result){
    if(!result.scene){ if(cb) cb(false); return; }
    asset._colliderScene = result.scene;
    asset._colliderPersisted = true;
    self._changed();
    if(cb) cb(true);
  }, function(){ if(cb) cb(false); });
};

//Drop every attached LOD level (the inspector's Clear button).
ALand.runtime.ObjectLibrary.prototype.clearLodMeshes = function(id){
  for(var i = 0; i < this.assets.length; i++){
    if(this.assets[i].id !== id) continue;
    var a = this.assets[i];
    a._lodScenes = [];
    if(a.config) a.config.customLods = [];
    this._changed();
    return;
  }
};

//Parse a mesh file (glb/gltf/fbx) just to count its triangles — used to auto-rank uploaded
//custom LODs (most tris = LOD1). Doesn't mutate any asset or keep the scene. cb(tris|null).
ALand.runtime.ObjectLibrary.prototype.countMeshTris = function(file, cb){
  var fmt = file ? _alFormatOf(file.name) : null;
  if(!file || !window.THREE || (fmt !== 'glb' && fmt !== 'gltf' && fmt !== 'fbx')){ if(cb) cb(null); return; }
  var reader = new FileReader();
  reader.onload = function(){
    _alParseBuffer(fmt, reader.result, file.name, function(result){
      var sc = result.scene, tris = 0;
      if(sc) sc.traverse(function(o){
        if(o.isMesh && o.geometry){ var g = o.geometry, pos = g.attributes && g.attributes.position;
          if(pos) tris += g.index ? (g.index.count / 3) : (pos.count / 3); }
      });
      if(cb) cb(Math.round(tris));
    }, function(){ if(cb) cb(null); });
  };
  reader.onerror = function(){ if(cb) cb(null); };
  reader.readAsArrayBuffer(file);
};

//Remove an asset from the library (revokes its blob URL). Split children carry no URL/file.
//Fires onAssetsChanged. Returns true if something was removed.
ALand.runtime.ObjectLibrary.prototype.removeAsset = function(id){
  for(var i = 0; i < this.assets.length; i++){
    if(this.assets[i].id === id){
      var gone = this.assets[i];
      if(gone.url) URL.revokeObjectURL(gone.url);
      this.assets.splice(i, 1);
      this._changed();
      //FREE ITS GPU MEMORY. Removing the entry alone left every geometry and full-size texture
      //of a deleted import uploaded for the rest of the session. Deferred so the instancer's
      //scheduled refresh has stopped drawing it first; dispose() is never destructive in
      //three.js (anything still drawing it simply re-uploads), so the delay is about churn,
      //not safety.
      var scenes = [gone.scene, gone._colliderScene].concat(gone._lodScenes || []);
      setTimeout(function(){ scenes.forEach(ALand.runtime.disposeSceneGPU); }, 2000);
      return true;
    }
  }
  return false;
};

//Assign an asset to a folder (or null to unfile). Fires onAssetsChanged.
ALand.runtime.ObjectLibrary.prototype.setFolder = function(id, folderId){
  for(var i = 0; i < this.assets.length; i++){
    if(this.assets[i].id === id){ this.assets[i].folder = folderId || null; this._changed(); return; }
  }
};

//--- glTF splitting --------------------------------------------------------------------
//Many game assets pack multiple props (e.g. a row of trees) into one glTF. These helpers
//detect how the file decomposes and split it into separate library assets. Splitting is
//non-destructive: the original combined asset stays; children are appended.

//Collect every mesh in the asset with its world-space AABB. Returns [{ mesh, box, topId }]
//where topId identifies the top-level scene subtree the mesh lives in (used by node-split).
//
//Traverses the WHOLE scene (not just scene.children) so it's robust to any topology a
//glTF exporter produces — meshes on the scene root itself, a single wrapping "RootNode",
//meshes that also have children, deep nesting, etc. topId is derived by walking up to the
//mesh's top-level ancestor (the node whose parent is the scene root).
ALand.runtime.ObjectLibrary.prototype._meshItems = function(asset){
  var items = [];
  if(!asset || !asset.scene) return items;
  var root = asset.scene;
  root.updateMatrixWorld(true);
  //Index the top-level subtrees so node-split can group by them.
  var topIndex = {}; for(var k = 0; k < root.children.length; k++) topIndex[root.children[k].uuid] = k;
  var topOf = function(o){
    var cur = o;
    while(cur && cur.parent && cur.parent !== root) cur = cur.parent;
    return (cur && topIndex.hasOwnProperty(cur.uuid)) ? topIndex[cur.uuid] : 0;
  };
  var dropped = [];
  root.traverse(function(o){
    if(o.isMesh && o.geometry){
      var box = new THREE.Box3().setFromObject(o);
      //An empty box means a zero-count or NaN-positioned geometry (a flat decal gives min===max,
      //which isEmpty reports false for, so real geometry is not caught here). Such a mesh has to
      //stay out — it would poison the grid and connected-component grouping below — but it is
      //then in NO child, so the split quietly loses it unless we say so.
      if(!box.isEmpty()) items.push({ mesh: o, box: box, topId: topOf(o) });
      else dropped.push(o.name || 'unnamed mesh');
    }
  });
  if(dropped.length && typeof console !== 'undefined' && console.warn){
    console.warn('[a-land] ' + dropped.length + ' mesh(es) have no measurable bounds and are ' +
      'excluded from splitting (they will not appear in any split part): ' + dropped.join(', '));
  }
  return items;
};

//Estimate the number of distinct cluster positions along one axis from a list of values,
//by counting "large" gaps in the sorted sequence. Used to suggest grid rows/cols.
function _alClusterCount(vals){
  if(vals.length <= 1) return vals.length;
  vals = vals.slice().sort(function(a, b){ return a - b; });
  var span = vals[vals.length - 1] - vals[0];
  if(span <= 1e-6) return 1;
  var thresh = span * 0.18;     //a gap this wide marks a row/column break
  var n = 1;
  for(var i = 1; i < vals.length; i++){ if(vals[i] - vals[i - 1] > thresh) n++; }
  return n;
}

//Group items into a uniform rows×cols grid over their combined XZ bounds; returns an array
//of member-arrays for the occupied cells only.
function _alGridGroups(items, rows, cols){
  rows = Math.max(1, rows | 0); cols = Math.max(1, cols | 0);
  var min = { x: Infinity, z: Infinity }, max = { x: -Infinity, z: -Infinity };
  var centers = items.map(function(it){
    var c = new THREE.Vector3(); it.box.getCenter(c);
    min.x = Math.min(min.x, c.x); max.x = Math.max(max.x, c.x);
    min.z = Math.min(min.z, c.z); max.z = Math.max(max.z, c.z);
    return c;
  });
  var sx = (max.x - min.x) || 1, sz = (max.z - min.z) || 1;
  var cells = {};
  for(var i = 0; i < items.length; i++){
    var c = centers[i];
    var ci = Math.min(cols - 1, Math.max(0, Math.floor(((c.x - min.x) / sx) * cols)));
    var ri = Math.min(rows - 1, Math.max(0, Math.floor(((c.z - min.z) / sz) * rows)));
    var key = ri + '_' + ci;
    (cells[key] = cells[key] || []).push(items[i]);
  }
  return Object.keys(cells).map(function(k){ return cells[k]; });
}

//Group items by spatial proximity: union-find over items whose world AABBs intersect (or
//sit within a small gap of each other). This is the "objects that never intersect" idea —
//a tree's trunk + canopy + roots overlap, so they cluster into ONE object, while separate
//trees in a row stay apart. Returns an array of member-arrays, one per cluster.
//
//The merge tolerance is a small fraction of the MEDIAN mesh size (robust to one oversized
//part skewing a max-based epsilon) — big enough to bridge tiny authoring gaps inside one
//object, small enough not to swallow a neighbour.
function _alConnectedGroups(items){
  var n = items.length, parent = [];
  for(var i = 0; i < n; i++) parent[i] = i;
  function find(a){ while(parent[a] !== a){ parent[a] = parent[parent[a]]; a = parent[a]; } return a; }
  function uni(a, b){ var ra = find(a), rb = find(b); if(ra !== rb) parent[ra] = rb; }

  var dims = items.map(function(it){ var s = new THREE.Vector3(); it.box.getSize(s); return Math.max(s.x, s.y, s.z); });
  var sorted = dims.slice().sort(function(a, b){ return a - b; });
  var median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
  var eps = median * 0.12;   //half-gap tolerance: parts closer than ~0.24·median merge

  var grown = items.map(function(it){ var b = it.box.clone(); if(eps > 0) b.expandByScalar(eps); return b; });
  for(var a = 0; a < n; a++) for(var b2 = a + 1; b2 < n; b2++){ if(grown[a].intersectsBox(grown[b2])) uni(a, b2); }
  var comps = {};
  for(var m = 0; m < n; m++){ var r = find(m); (comps[r] = comps[r] || []).push(items[m]); }
  return Object.keys(comps).map(function(key){ return comps[key]; });
}

//--- format dispatch (glb/gltf/fbx/obj) --------------------------------------------------
//No shared "bytes → Object3D" abstraction existed before this; each import call site used
//to instantiate its own THREE.GLTFLoader and sniff only ".glb"/".gltf". These helpers are
//the one place that knows about every loader, so a future format is one branch, not four.

//--- the one configured GLTFLoader ------------------------------------------------------------
//EVERY glTF parse in the editor and the runtime goes through a loader from here, because a bare
//`new THREE.GLTFLoader()` cannot read the two extensions gltf-transform packers (and Compile
//Land's own KTX2 pass) write:
//  · KHR_texture_basisu      → needs setKTX2Loader, else "setKTX2Loader must be called before
//                              loading KTX2 textures" and the import is marked failed.
//  · EXT_meshopt_compression → needs setMeshoptDecoder (vendor/meshopt-decoder.js), else
//                              "setMeshoptDecoder must be called before loading compressed files".
//
//It lives HERE, not in ObjectScene, because this file is loaded by the editor AND shipped in every
//build, while ObjectScene/MaterialKTX2 only exist in builds.
//
//ONE KTX2Loader for the page: it owns a transcoder worker pool, and three warns about several.
//It needs a renderer (detectSupport picks BC7/ASTC/ETC2 for this GPU). A failed attempt is NOT
//cached — the editor can parse a saved asset before <a-scene> has its renderer, and a cached
//null would make every KTX2 asset fail for the rest of the session. The transcoder is found the
//way MaterialKTX2 finds it (its TRANSCODER_DIR override / its own folder) or, when that file is
//not loaded (the editor), relative to THIS script: /src/js/vendor/ or lib/vendor/.
//
//`opts.ktx2 === false` → a loader with no KTX2 (still meshopt): ObjectScene's -fallback.glb
//retry, so a transcoder that failed once is not asked again.
var _alScriptVendorDir = (function(){
  try {
    var s = typeof document !== 'undefined' && document.currentScript && document.currentScript.src;
    if(s && /runtime\/objects\/ObjectLibrary\.js(\?.*)?$/.test(s)) return s.replace(/runtime\/objects\/ObjectLibrary\.js(\?.*)?$/, 'vendor/');
  } catch(e){}
  return null;
})();
var _alGltf = { ktx2: null, full: null, plain: null };
function _alRendererFor(renderer){
  if(renderer) return renderer;
  var A = typeof AFRAME !== 'undefined' && AFRAME.scenes && AFRAME.scenes[0];
  return (A && A.renderer) || null;
}
ALand.runtime.ktx2Loader = function(renderer){
  if(_alGltf.ktx2) return _alGltf.ktx2;
  var K = typeof THREE !== 'undefined' && THREE.KTX2Loader;
  var MK = ALand.runtime.MaterialKTX2;
  var dir = (MK && (MK.TRANSCODER_DIR || MK._vendorDir)) || _alScriptVendorDir;
  var r = _alRendererFor(renderer);
  if(!K || !dir || !r) return null;   //not yet — asked again next time
  try { _alGltf.ktx2 = new K().setTranscoderPath(dir).detectSupport(r); }
  catch(e){ console.warn('[a-land] KTX2Loader setup failed; KTX2 textures cannot load', e); _alGltf.ktx2 = null; }
  return _alGltf.ktx2;
};
ALand.runtime.gltfLoader = function(renderer, opts){
  var L = typeof THREE !== 'undefined' && THREE.GLTFLoader;
  if(!L) return null;
  var plain = opts && opts.ktx2 === false;
  var slot = plain ? 'plain' : 'full';
  var loader = _alGltf[slot] || (_alGltf[slot] = new L());
  var M = typeof MeshoptDecoder !== 'undefined' ? MeshoptDecoder : null;
  if(M && loader.setMeshoptDecoder && !loader.meshoptDecoder) loader.setMeshoptDecoder(M);
  if(!plain && !loader.ktx2Loader && loader.setKTX2Loader){
    var k = ALand.runtime.ktx2Loader(renderer);
    if(k) loader.setKTX2Loader(k);
  }
  return loader;
};

//Lowercased file extension, or null. 'glb'/'gltf'/'fbx' are single-buffer formats parsed by
//_alParseBuffer; 'obj' additionally needs its sibling .mtl + textures (see importFiles'
//grouping pre-pass + _alParseObjWithMaterials) so it is NOT dispatched through here alone.
function _alFormatOf(filename){
  var m = /\.([a-z0-9]+)$/i.exec(filename || '');
  return m ? m[1].toLowerCase() : null;
}

//Parse one file's raw bytes into a normalized { scene, animations, format } shape,
//papering over each loader's own calling convention: GLTFLoader.parse is async with
//success/failure callbacks and animations on gltf.animations; FBXLoader.parse is
//SYNCHRONOUS, returns the Group directly (animations on group.animations), and throws
//instead of using an error callback; OBJLoader.parse (no materials) is synchronous too,
//over decoded text rather than a raw buffer. onLoad(result) / onError(err).
//A LoadingManager that resolves a loader's texture requests against an in-memory pool of
//picked Files, keyed by lowercased basename. This is three.js's own recipe for parsing from
//bytes rather than from a URL, and it is what lets a user multi-select a mesh together with
//its textures instead of needing them at some particular path on a server.
//
//SPLIT ON BOTH SEPARATORS. An FBX stores whatever the authoring machine wrote — the grass
//pack in for_claub asks for `C:\Users\...\Textures\Kentucky_BaseColor.png`. FBXLoader's own
//normalization (fbx-loader.js, parseImages) strips BACKSLASHES only, so a Windows path
//arrives here already reduced to a basename but a forward-slash relative path (`../Textures/
//foo.png` — what Blender writes on Linux/macOS) arrives intact and still has to match.
//
//`report` collects the basenames that never resolved, so the caller can say so out loud
//instead of leaving a black mesh and a silent 404 (which is exactly how the FBX-with-no-
//texture bug hid: the material has a real Texture whose image never arrives, and a texture
//with no image samples BLACK, not white).
function _alFilePoolManager(imagesByName, report){
  var manager = new THREE.LoadingManager();
  var pool = imagesByName || {};
  var urls = [];
  manager.setURLModifier(function(url){
    var base = decodeURIComponent(String(url).split(/[\\/]/).pop() || '').toLowerCase();
    var f = pool[base];
    if(f){ var u = URL.createObjectURL(f); urls.push(u); return u; }
    if(report && base) report.missing.push(base);
    return url;
  });
  manager.revokeAll = function(){
    for(var i = 0; i < urls.length; i++){ try { URL.revokeObjectURL(urls[i]); } catch(e){} }
    urls.length = 0;
  };
  return manager;
}

//Parse one file's raw bytes into a normalized { scene, animations, format } shape,
//papering over each loader's own calling convention. `imagesByName` (optional) is the
//basename→File texture pool from a multi-file pick; `onTextures` (optional) fires once the
//loader's asynchronous texture loads have settled, carrying { missing: [...] }.
function _alParseBuffer(format, buffer, filename, onLoad, onError, imagesByName, onTextures){
  if(format === 'glb' || format === 'gltf'){
    if(!window.THREE || !THREE.GLTFLoader){ onError(new Error('GLTFLoader unavailable')); return; }
    try {
      //The shared, configured loader (KTX2 + meshopt) — see ALand.runtime.gltfLoader.
      ALand.runtime.gltfLoader().parse(buffer, '', function(gltf){
        var sc = gltf.scene || (gltf.scenes && gltf.scenes[0]) || null;
        //glTF's `scene` is the DEFAULT scene and the others are alternatives, not more of the
        //same model — merging them would be wrong as often as it was right. Taking the default
        //is correct; taking it in silence is not, because from the outside it looks exactly like
        //an importer that lost half the file.
        if(gltf.scenes && gltf.scenes.length > 1 && typeof console !== 'undefined' && console.warn){
          console.warn('[a-land] this glTF contains ' + gltf.scenes.length + ' scenes; only the ' +
            'default one is imported. Export the parts you want as one scene if something is missing.');
        }
        var fmt = (format === 'glb' ? 'GLB' : 'glTF') + ((gltf.asset && gltf.asset.version) ? ' ' + gltf.asset.version : '');
        //KTX2 textures arrive as CompressedTextures, which GLTFExporter cannot write back out.
        //Callers that would re-export this scene (attached LOD levels) keep the source bytes
        //instead when this is set.
        var used = (gltf.parser && gltf.parser.json && gltf.parser.json.extensionsUsed) || [];
        var ktx2 = used.indexOf('KHR_texture_basisu') !== -1;
        var done = function(){ onLoad({ scene: sc, animations: gltf.animations || [], format: fmt, compressedTextures: ktx2 }); };
        //EDITOR PREVIEW TEXTURES: shrink the maps before the scene is handed on, so the full-size
        //copy never reaches the GPU (see editor/src/texture-budget.js). Absent cap = as before.
        var cap = ALand.runtime.previewTextureCap();
        if(cap && sc) ALand.runtime.downscaleGltfTextures(sc, gltf.parser, cap).then(done, function(err){
          console.warn('[a-land] preview downscale failed for ' + (filename || 'object') + '; using full size', err);
          done();
        });
        else done();
      }, onError);
    } catch(e){ onError(e); }
    return;
  }
  if(format === 'fbx'){
    if(!window.THREE || !THREE.FBXLoader){ onError(new Error('FBXLoader unavailable')); return; }
    try {
      //FBX references its textures as external files, so it needs the same file-pool manager
      //the OBJ+MTL path uses — without one every texture request resolves against the
      //editor's own URL and 404s.
      var report = { missing: [] };
      var mgr = _alFilePoolManager(imagesByName, report);
      //parse() is SYNCHRONOUS and returns the Group directly, but the texture loads it kicks
      //off are not: they land over the next few frames. So the scene is handed back
      //immediately (geometry is all there) and the caller is told separately when the images
      //have settled — otherwise the thumbnail, which renders in this same tick, would always
      //come out untextured.
      var group = new THREE.FBXLoader(mgr).parse(buffer, '');
      var settled = false;
      function settle(){
        if(settled) return; settled = true;
        mgr.revokeAll();
        if(onTextures) onTextures(report);
      }
      mgr.onLoad = settle;
      //onError fires per failed item; the manager still reaches onLoad afterwards, so just
      //record and keep waiting.
      mgr.onError = function(url){
        var base = String(url).split(/[\\/]/).pop();
        if(base) report.missing.push(base.toLowerCase());
        console.warn('[a-land] texture not found for ' + filename + ': ' + base);
      };
      onLoad({ scene: group, animations: group.animations || [], format: 'FBX' });
      //Nothing queued (no textures, or all embedded) → onLoad would never fire. Same trap the
      //MTL path guards against below, and the same cure.
      if(mgr.itemsTotal === 0) settle();
    } catch(e){ onError(e); }
    return;
  }
  if(format === 'obj'){
    if(!window.THREE || !THREE.OBJLoader){ onError(new Error('OBJLoader unavailable')); return; }
    try {
      var text = new TextDecoder('utf-8').decode(buffer);
      onLoad({ scene: new THREE.OBJLoader().parse(text), animations: [], format: 'OBJ' });
    } catch(e){ onError(e); }
    return;
  }
  onError(new Error('unsupported format: ' + filename));
}

//Read a File as text. cb(text|null).
function _alReadText(file, cb){
  var reader = new FileReader();
  reader.onload = function(){ cb(reader.result); };
  reader.onerror = function(){ cb(null); };
  reader.readAsText(file);
}

//Parse an OBJ (+ optional sibling MTL, + a shared basename→File texture pool) into the same
//normalized { scene, animations, format } shape as _alParseBuffer. `mtlFile` may be null —
//OBJ with no material is a valid degrade path (default material, converted like everything
//else by ObjectMaterial.normalizeScene downstream).
//
//Texture resolution follows three.js's own recipe for in-memory Files: a LoadingManager
//URL-modifier maps the basename MTLLoader/TextureLoader ask for back to a blob URL. The
//subtlety is LoadingManager.onLoad only fires once at least one item has STARTED loading
//(itemStart→itemEnd bookkeeping) — an MTL with zero texture references would hang forever
//waiting for an onLoad that never comes, so itemsTotal is checked right after preload()
//(which queues texture loads synchronously, even though the loads themselves are async) and
//the OBJ is parsed immediately if there was nothing to wait for.
function _alParseObjWithMaterials(objFile, mtlFile, imagesByName, onLoad, onError){
  if(!window.THREE || !THREE.OBJLoader){ onError(new Error('OBJLoader unavailable')); return; }
  _alReadText(objFile, function(objText){
    if(objText == null){ onError(new Error('failed to read ' + objFile.name)); return; }
    if(!mtlFile){
      try { onLoad({ scene: new THREE.OBJLoader().parse(objText), animations: [], format: 'OBJ' }); }
      catch(e){ onError(e); }
      return;
    }
    if(!THREE.MTLLoader){ onError(new Error('MTLLoader unavailable')); return; }
    _alReadText(mtlFile, function(mtlText){
      if(mtlText == null){ onError(new Error('failed to read ' + mtlFile.name)); return; }
      try {
        var manager = _alFilePoolManager(imagesByName, null);
        var done = false;
        function proceed(){
          if(done) return; done = true;
          //Every texture has landed (or failed), so the blob URLs minted for them can go.
          manager.revokeAll();
          try {
            var objLoader = new THREE.OBJLoader();
            objLoader.setMaterials(materials);
            onLoad({ scene: objLoader.parse(objText), animations: [], format: 'OBJ' });
          } catch(e){ onError(e); }
        }
        manager.onLoad = proceed;
        manager.onError = function(){ /* MTLLoader/TextureLoader already warned per-texture; keep waiting for onLoad */ };
        var mtlLoader = new THREE.MTLLoader(manager);
        var materials = mtlLoader.parse(mtlText, '');
        materials.preload();
        if(manager.itemsTotal === 0) proceed();   //no textures queued — onLoad would never fire
      } catch(e){ onError(e); }
    });
  });
}

//The shared "finish" routine every import path converges on, regardless of source format:
//bbox/size, tri/vert/material/skinned/bone walk, animation clips, thumbnail. Runs the
//material-normalization pass FIRST and unconditionally (a no-op for glTF, which already
//emits MeshStandardMaterial) so every format is equally eligible for ObjectMaterial.adopt()
//— see ObjectMaterial.js's normalizeScene for why this matters (FBX/OBJ default to Phong,
//which would otherwise silently skip the whole shading pipeline).
//THE MATERIAL HALF OF FINISHING A LOADED MODEL, shared by the editor's import/reload and a
//compiled world's ObjectScene. `settled` says the scene's texture loads are done (glTF: always,
//GLTFLoader resolves them first), which is when dead maps can be told from slow ones.
//
//⚠ A BUILD USED TO SKIP ALL OF THIS, and rendered objects the editor showed fine as SOLID BLACK:
//  · an unlit (KHR_materials_unlit → MeshBasicMaterial) or Phong/Lambert material was never
//    coerced to PBR, so ObjectMaterial.adopt() skipped it — no SI photometry under an exposure
//    set for ~100,000 lux sun, i.e. black;
//  · a map whose image never arrived stayed on the material, and a texture with no pixels
//    samples black (dropDeadTextures);
//  · plus array materials left unexploded and no cutout detection.
//One function, so the editor and the build cannot finish a model differently again.
ALand.runtime.ObjectLibrary.prepareLoadedScene = function(asset, settled){
  if(!asset || !asset.scene) return;
  //BEFORE anything else touches the materials: no mesh downstream of this line has an array
  //material. See explodeMultiMaterial for the four bugs that fact removes.
  var ex = ALand.runtime.ObjectLibrary.explodeMultiMaterial(asset.scene);
  if(ex.dropped && typeof console !== 'undefined' && console.warn){
    console.warn('[a-land] ' + (asset.name || asset.id) + ': ' + ex.dropped + ' material slot(s) ' +
      'could not be recovered — the mesh carries several materials but no face groups saying ' +
      'which faces use which, so only the first is kept. Re-export it with per-material groups ' +
      'if parts are missing.');
  }
  var OM = ALand.runtime.ObjectMaterial;
  if(!OM) return;
  OM.normalizeScene(asset.scene);
  //Stamp each material's stable slot key NOW, before save.js can re-export this scene to GLB.
  //The stamp lives in userData, which the exporter serializes — so a hand-assigned texture
  //still finds its material after a reload has replaced every material object.
  OM.materialSlots(asset.scene);
  if(settled){
    OM.dropDeadTextures(asset.scene);
    OM.autoCutout(asset);
  }
};

function _alFinishImportedAsset(self, asset, result){
  asset.scene = result.scene || null;
  if(!asset.scene){ self._changed(); return; }
  //Texture-dependent steps wait for the end of this function (they need asset.format).
  ALand.runtime.ObjectLibrary.prepareLoadedScene(asset, false);
  var box = new THREE.Box3().setFromObject(asset.scene);
  var size = new THREE.Vector3(); box.getSize(size);
  asset.size = { x: size.x, y: size.y, z: size.z };
  var tris = 0, verts = 0, mats = {}, bones = 0, skinned = false, compressed = false;
  asset.scene.traverse(function(o){
    if(o.isMesh && o.geometry){
      var g = o.geometry, pos = g.attributes && g.attributes.position;
      if(pos){ verts += pos.count; tris += g.index ? (g.index.count / 3) : (pos.count / 3); }
      var m = o.material;
      if(m){ (Array.isArray(m) ? m : [m]).forEach(function(mm){
        if(!mm) return;
        mats[mm.uuid] = 1;
        for(var k in mm){ var t = mm[k]; if(t && t.isCompressedTexture) compressed = true; }
      }); }
    }
    if(o.isSkinnedMesh){
      skinned = true;
      if(o.skeleton && o.skeleton.bones) bones = Math.max(bones, o.skeleton.bones.length);
    }
  });
  asset.tris = Math.round(tris); asset.verts = verts;
  asset.materials = Object.keys(mats).length;
  asset.skinned = skinned; asset.bones = bones;
  //GPU-compressed textures (KTX2 / Basis). Such an asset cannot be SPLIT: a split child has no
  //source file, so save.js re-exports it through GLTFExporter, which cannot read a compressed
  //texture back — the child would be listed in objects.json with no file behind it and be gone
  //on reopen. Split it in Blender (or before compressing) instead. See splitAsset.
  asset.compressedTextures = compressed;
  asset._clips = (result.animations && result.animations.length) ? result.animations : null;
  asset.animations = (result.animations || []).map(function(c){
    return { name: c.name || 'clip', duration: c.duration || 0 };
  });
  if(result.format) asset.format = result.format;
  //None of glb/gltf/fbx/obj embed usable multi-LOD data for our purposes; expose the base
  //mesh as LOD0 and let the inspector show auto-LOD placeholders (decimation is deferred).
  asset.lods = [{ name: 'LOD0', source: 'mesh', tris: asset.tris, screen: 100 }];
  //glTF and OBJ have their textures in hand by now (GLTFLoader resolves them before its
  //callback; the OBJ path gates on the manager), so the cutout decision can be made here —
  //and so can the dead-map sweep, which needs settled loads to tell "never arrived" from
  //"not decoded yet". FBX gets both from _alTexturesSettled once its async loads land.
  if(ALand.runtime.ObjectMaterial){
    if(asset.format !== 'FBX') ALand.runtime.ObjectMaterial.dropDeadTextures(asset.scene);
    ALand.runtime.ObjectMaterial.autoCutout(asset);
  }
  _alRenderThumb(self, asset, box);
  self._changed();
}

function _alRenderThumb(self, asset, box){
  try { asset.thumbnail = self._renderThumbnail(asset.scene, box || new THREE.Box3().setFromObject(asset.scene)); }
  catch(err){ console.warn('[a-land] ObjectLibrary: thumbnail failed for ' + asset.name, err); }
}

//Called once a format's asynchronous texture loads have settled. Two jobs, both invisible
//until they're missing: re-render the thumbnail (it was drawn in the same tick as the parse,
//before any image had decoded, so it is untextured), and decide whether this asset is an
//alpha-cut card — grass, leaves, a chain-link fence — which is something we can see from the
//pixels and the user would otherwise have to know to set by hand.
function _alTexturesSettled(self, asset, report){
  if(!asset || !asset.scene) return;
  if(report && report.missing && report.missing.length){
    //Dedupe — one basename can be requested by several materials.
    var seen = {}, miss = [];
    for(var i = 0; i < report.missing.length; i++){
      var b = report.missing[i];
      if(!seen[b]){ seen[b] = 1; miss.push(b); }
    }
    asset.missingTextures = miss;
  }
  if(ALand.runtime.ObjectMaterial){
    //Now, and only now, an image-less texture is provably dead rather than merely in flight.
    //Left in place it would sample BLACK — the whole reason an FBX with unresolvable maps looks
    //broken rather than untextured.
    ALand.runtime.ObjectMaterial.dropDeadTextures(asset.scene);
    ALand.runtime.ObjectMaterial.autoCutout(asset);
  }
  _alRenderThumb(self, asset, null);
  self._changed();
}

//Report how an asset would decompose under each mode (for the split UI).
ALand.runtime.ObjectLibrary.prototype.analyzeSplit = function(id){
  var asset = null;
  for(var i = 0; i < this.assets.length; i++){ if(this.assets[i].id === id){ asset = this.assets[i]; break; } }
  var out = { meshes: 0, node: { count: 0 }, grid: { rows: 1, cols: 1, cells: 0 }, connected: { count: 0 }, suggested: 'grid', skinned: false, compressedTextures: false, failed: false };
  if(!asset || !asset.scene){ out.failed = !!(asset && asset._failed); return out; }
  out.skinned = !!asset.skinned;
  out.compressedTextures = !!asset.compressedTextures;
  var items = this._meshItems(asset);
  out.meshes = items.length;
  if(!items.length){ out.failed = !!asset._failed; return out; }

  //node: distinct top-level subtrees that contain meshes.
  var tops = {}; items.forEach(function(it){ tops[it.topId] = 1; });
  out.node.count = Object.keys(tops).length;

  //grid: suggest rows (Z) × cols (X) from the center distribution.
  var cx = [], cz = [];
  items.forEach(function(it){ var c = new THREE.Vector3(); it.box.getCenter(c); cx.push(c.x); cz.push(c.z); });
  var cols = _alClusterCount(cx), rows = _alClusterCount(cz);
  if(rows * cols < 2){ var s = Math.ceil(Math.sqrt(items.length)); rows = s; cols = s; }
  out.grid.rows = rows; out.grid.cols = cols;
  out.grid.cells = _alGridGroups(items, rows, cols).length;

  //connected components (proximity clusters).
  out.connected.count = _alConnectedGroups(items).length;

  //Prefer proximity grouping — it keeps each multi-mesh object (trunk+canopy) whole, which
  //is what node/grid splitting tends to break. Fall back to grid, then node.
  out.suggested = out.connected.count > 1 ? 'connected'
                : (out.grid.cells > 1 ? 'grid' : 'node');
  return out;
};

//Split `id` into separate library assets per `spec = { mode, rows, cols }`. Non-destructive.
//Returns the number of child assets created (0 if nothing to split / skinned).
ALand.runtime.ObjectLibrary.prototype.splitAsset = function(id, spec){
  spec = spec || {};
  var asset = null;
  for(var i = 0; i < this.assets.length; i++){ if(this.assets[i].id === id){ asset = this.assets[i]; break; } }
  if(!asset || !asset.scene) return 0;
  if(asset.skinned){ console.warn('[a-land] ObjectLibrary: refusing to split a skinned/rigged asset (' + asset.name + ')'); return 0; }
  //KTX2 textures: the children could never be saved (see _alFinishImportedAsset).
  if(asset.compressedTextures){ console.warn('[a-land] ObjectLibrary: refusing to split an asset with KTX2 textures (' + asset.name + '); split it in Blender before compressing'); return 0; }

  var items = this._meshItems(asset);
  if(!items.length) return 0;

  var groups;
  if(spec.mode === 'node'){
    var byTop = {};
    items.forEach(function(it){ (byTop[it.topId] = byTop[it.topId] || []).push(it); });
    groups = Object.keys(byTop).map(function(k){ return byTop[k]; });
  } else if(spec.mode === 'connected'){
    groups = _alConnectedGroups(items);
  } else {
    groups = _alGridGroups(items, spec.rows || 1, spec.cols || 1);
  }
  if(groups.length < 2) return 0;   //nothing meaningful to split

  var self = this, made = 0;
  groups.forEach(function(members, gi){
    //Build a self-contained scene from world-baked clones of the member meshes.
    var grp = new THREE.Group();
    members.forEach(function(it){
      var m = it.mesh;
      m.updateWorldMatrix(true, false);
      //clone(false) — NOT the default recursive clone. _meshItems already collected every mesh
      //in the tree as its own item, so a mesh that has mesh children would be cloned once WITH
      //its subtree here and again on its own when its children come round as members — the same
      //geometry appearing twice in one child, or split across two. Each item contributes exactly
      //itself, and applyMatrix4(matrixWorld) places it correctly whatever its parentage was.
      var clone = m.clone(false);
      clone.position.set(0, 0, 0); clone.quaternion.identity(); clone.scale.set(1, 1, 1);
      clone.applyMatrix4(m.matrixWorld);   //bake world transform into the clone's local
      grp.add(clone);
    });
    //The parent was exploded at import, so its clones are already single-material and this is a
    //no-op — it is here so the invariant holds for the child scene too, whatever path made it.
    ALand.runtime.ObjectLibrary.explodeMultiMaterial(grp);
    var box = new THREE.Box3().setFromObject(grp);
    var size = new THREE.Vector3(); box.getSize(size);

    //Recenter the child on its own origin: XZ to the part's center and its base to y=0, so a
    //split part places under the cursor (not at its old position in the combined file) and
    //rests on the ground. The members are direct children of grp with their world translation
    //baked into .position, so shifting each position recenters the whole part.
    var center = new THREE.Vector3(); box.getCenter(center);
    grp.children.forEach(function(ch){ ch.position.x -= center.x; ch.position.z -= center.z; ch.position.y -= box.min.y; });
    box = new THREE.Box3().setFromObject(grp);   //refresh so the thumbnail frames the recentered part

    var tris = 0, verts = 0, mats = {};
    grp.traverse(function(o){
      if(o.isMesh && o.geometry){
        var g = o.geometry, pos = g.attributes && g.attributes.position;
        if(pos){ verts += pos.count; tris += g.index ? (g.index.count / 3) : (pos.count / 3); }
        var mm = o.material; if(mm){ (Array.isArray(mm) ? mm : [mm]).forEach(function(x){ if(x) mats[x.uuid] = 1; }); }
      }
    });

    var child = {
      id: 'obj-' + (++self._seq),
      name: asset.name + ' #' + (gi + 1),
      kind: 'Imported', parentId: asset.id,
      url: null, file: null,
      //THE SPLIT RECIPE. A split child has no source File — its geometry is carved out of
      //the parent's — so it cannot be written to disk the way an imported asset is, and it
      //used to be dropped from objects.json without a word. Recording how it was made lets
      //the save re-derive it on load from the parent (which DOES persist), for the cost of
      //four fields instead of a duplicate copy of the geometry. `index` is this child's
      //position in the group list, which is deterministic for a given parent + spec.
      _split: { mode: spec.mode || 'grid', rows: spec.rows || 1, cols: spec.cols || 1, index: gi },
      scene: grp,
      size: { x: size.x, y: size.y, z: size.z },
      tris: Math.round(tris), verts: verts, materials: Object.keys(mats).length,
      format: asset.format,
      animations: [], _clips: null, skinned: false, bones: 0,
      folder: asset.folder || null,
      //Everything the parent was configured as, minus what only made sense for the whole —
      //see splitChildConfig.
      config: ALand.runtime.ObjectLibrary.splitChildConfig(asset.config),
      lods: [{ name: 'LOD0', source: 'mesh', tris: Math.round(tris), screen: 100 }],
      thumbnail: null, _failed: false
    };
    try { child.thumbnail = self._renderThumbnail(child.scene, box); }
    catch(err){ console.warn('[a-land] ObjectLibrary: split thumbnail failed for ' + child.name, err); }
    self.assets.push(child);
    made++;
  });
  if(made) this._changed();
  return made;
};

//Import one or more picked files. Accepts .glb/.gltf (embedded/base64 resources only —
//external-resource .gltf with loose .bin/textures is out of scope), .fbx, and .obj (with
//an optional sibling .mtl + referenced textures, all picked together in the same multi-file
//dialog — OBJ text carries no textures of its own). Returns the count of ASSETS queued (an
//obj+mtl+texture group is one asset, not several); fires onAssetsChanged as each asset's
//scene parses + thumbnail renders.
//opts.folder (optional): file the new assets straight into that folder — the browser imports
//into whichever folder is open, so a folder's Collision rule applies from the first frame.
ALand.runtime.ObjectLibrary.prototype.importFiles = function(fileList, opts){
  var self = this;
  var intoFolder = (opts && opts.folder) || null;
  var files = Array.prototype.slice.call(fileList || []);
  if(!window.THREE || !THREE.GLTFLoader){
    console.warn('[a-land] ObjectLibrary: THREE.GLTFLoader unavailable; cannot import objects');
    return 0;
  }

  //Bucket the flat file-picker selection. A folder-less multi-select has no directory
  //structure, so images are pooled by basename and matched against whatever the .mtl (or
  //the resulting THREE materials) actually reference — see _alParseObjWithMaterials.
  var singleFiles = [], objFiles = [], mtlFiles = [], imagesByName = {};
  var IMAGE_RE = /\.(png|jpe?g|webp|bmp|tga|gif)$/i;
  files.forEach(function(file){
    var fmt = _alFormatOf(file.name);
    if(fmt === 'obj'){ objFiles.push(file); return; }
    if(fmt === 'mtl'){ mtlFiles.push(file); return; }
    if(IMAGE_RE.test(file.name)){ imagesByName[file.name.toLowerCase()] = file; return; }
    if(fmt === 'glb' || fmt === 'gltf' || fmt === 'fbx') singleFiles.push(file);
  });

  //Pair each .obj with an .mtl: same stem first, else the batch's lone .mtl if there's
  //exactly one of each. An unpaired .obj still imports (default material, per
  //_alParseObjWithMaterials's degrade path).
  var mtlByStem = {};
  mtlFiles.forEach(function(f){ mtlByStem[f.name.replace(/\.[^.]+$/, '').toLowerCase()] = f; });
  var objPairs = objFiles.map(function(objFile){
    var stem = objFile.name.replace(/\.[^.]+$/, '').toLowerCase();
    var mtl = mtlByStem[stem] || ((objFiles.length === 1 && mtlFiles.length === 1) ? mtlFiles[0] : null);
    if(!mtl && mtlFiles.length) console.warn('[a-land] ObjectLibrary: no matching .mtl found for ' + objFile.name);
    return { objFile: objFile, mtlFile: mtl };
  });

  var FORMAT_LABEL = { glb: 'GLB', gltf: 'glTF', fbx: 'FBX', obj: 'OBJ' };
  function makeAsset(file, fmt){
    var asset = {
      id: 'obj-' + (++self._seq),
      name: file.name.replace(/\.[^.]+$/, ''),
      kind: 'Imported',
      url: URL.createObjectURL(file),
      file: file,
      size: null, thumbnail: null,
      tris: null, verts: null, materials: null,
      format: FORMAT_LABEL[fmt] || fmt,
      //Rig/animation metadata (filled on parse). animations = lightweight descriptors for
      //the UI; _clips keeps the live THREE.AnimationClip objects for the preview's mixer.
      animations: [], _clips: null, skinned: false, bones: 0,
      folder: intoFolder,
      //One-time import config (the inspector edits these; defaults are sensible). `wind` is
      //the on/off for foliage sway, read by ObjectInstancer._windPlant and applied by
      //ObjectMaterial's vertex hook against the field WindBendField bakes.
      //
      //`windFlex` is deliberately NOT written here. Everything physical about a plant is
      //derived from its world height (WindField.plantForHeight), and flex is a single
      //multiplier on top whose absence means 1.0 — so leaving it unset is a real default
      //rather than a missing value, and every project authored before sway existed keeps
      //working with no migration.
      //upAxis defaults to 'z' for FBX (conventionally Z-up) — ObjectInstancer/RouteMeshBuilder
      //already apply the -90°-about-X correction whenever this is 'z'.
      config: { collider: 'box', pivot: 'center', upAxis: (fmt === 'fbx' ? 'z' : 'y'), useLOD: true, wind: false, current: false },
      _failed: false
    };
    self.assets.push(asset);
    self._changed();
    return asset;
  }
  function onParseError(asset){
    return function(err){
      asset._failed = true;
      console.warn('[a-land] ObjectLibrary: parse failed for ' + asset.name, err);
      self._changed();
    };
  }

  var queued = 0;

  singleFiles.forEach(function(file){
    var fmt = _alFormatOf(file.name);
    queued++;
    var asset = makeAsset(file, fmt);
    var reader = new FileReader();
    reader.onload = function(){
      _alParseBuffer(fmt, reader.result, file.name, function(result){
        _alFinishImportedAsset(self, asset, result);
      }, onParseError(asset), imagesByName, function(report){
        _alTexturesSettled(self, asset, report);
      });
    };
    reader.onerror = function(){ asset._failed = true; self._changed(); };
    //GLTFLoader.parse handles both ArrayBuffer (.glb) and JSON-string (.gltf); FBXLoader.parse
    //handles both binary and ASCII FBX from the same ArrayBuffer too.
    reader.readAsArrayBuffer(file);
  });

  objPairs.forEach(function(pair){
    queued++;
    var asset = makeAsset(pair.objFile, 'obj');
    _alParseObjWithMaterials(pair.objFile, pair.mtlFile, imagesByName, function(result){
      _alFinishImportedAsset(self, asset, result);
    }, onParseError(asset));
  });

  return queued;
};

//Re-import a previously-saved asset from raw bytes, KEEPING its original id + import config
//(so placed instances that reference the id still resolve on project reload). Mirrors
//importFiles' parse path but takes an ArrayBuffer + a manifest entry instead of a File.
//Marks the asset persisted (it already lives on disk) so a re-save doesn't rewrite it.
//cb(true|false) when the parse completes.
//
//Every persisted object asset is a GLB on disk regardless of its original import source
//(save.js re-exports FBX/OBJ-sourced scenes through GLTFExporter, same trick it already
//uses for split children) — so meta.file's extension is always 'glb' here in practice, and
//_alParseBuffer would relabel asset.format back to 'GLB' on every reload. That's overridden
//below to keep the saved provenance label ('FBX'/'OBJ') instead.
ALand.runtime.ObjectLibrary.prototype.importBuffer = function(buffer, meta, cb){
  var self = this; meta = meta || {};
  var fmt = _alFormatOf(meta.file || '');
  if(!buffer || !window.THREE || !fmt){ if(cb) cb(false); return; }
  if(meta.id){ var n = parseInt(String(meta.id).replace(/^obj-/, ''), 10); if(n > self._seq) self._seq = n; }
  var asset = {
    id: meta.id || ('obj-' + (++self._seq)),
    name: meta.name || 'object',
    kind: 'Imported', url: null, file: null,
    size: meta.size || null, thumbnail: null,
    tris: null, verts: null, materials: null,
    format: meta.format || 'GLB',
    animations: [], _clips: null, skinned: false, bones: 0,
    folder: meta.folder || null,
    config: meta.config || { collider: 'box', pivot: 'center', upAxis: 'y', useLOD: true, wind: false },
    _failed: false, _persisted: true, _persistFile: meta.file || null
  };
  ALand.runtime.ObjectLibrary.migrateLodScreens(asset.config);
  self.assets.push(asset);
  _alParseBuffer(fmt, buffer, meta.file || '', function(result){
    result.format = asset.format;   //keep the saved provenance label — see comment above
    _alFinishImportedAsset(self, asset, result);
    if(cb) cb(!!asset.scene);
  }, function(err){
    asset._failed = true; console.warn('[a-land] ObjectLibrary: reload parse failed for ' + asset.name, err);
    self._changed(); if(cb) cb(false);
  });
};

//Approximate GPU bytes of every texture an object's materials reference (RGBA8 + mips, or
//the compressed payload). An estimate for budgeting secondary renderers, not a ledger —
//editor/src/mem-watch.js measures the real allocations.
ALand.runtime.sceneTextureBytes = function(root){
  var seen = new Set(), total = 0;
  if(!root || !root.traverse) return 0;
  root.traverse(function(o){
    if(!o.material) return;
    (Array.isArray(o.material) ? o.material : [o.material]).forEach(function(m){
      if(!m) return;
      for(var k in m){
        var t = m[k];
        if(!t || !t.isTexture || seen.has(t)) continue;
        seen.add(t);
        var img = t.image || {}, w = img.width || 0, h = img.height || 0;
        if(t.isCompressedTexture && t.mipmaps && t.mipmaps.length){
          for(var i = 0; i < t.mipmaps.length; i++) total += (t.mipmaps[i].data && t.mipmaps[i].data.byteLength) || 0;
        } else total += w * h * 4 * (t.generateMipmaps !== false || (t.mipmaps && t.mipmaps.length) ? 4 / 3 : 1);
      }
    });
  });
  return total;
};

//---- Editor preview textures -------------------------------------------------------------
//The longest edge object textures may have on the GPU, or 0 for native size. Set only by the
//editor (window.ALandTextureBudget, editor/src/texture-budget.js); a compiled world has none.
ALand.runtime.previewTextureCap = function(){
  var b = (typeof window !== 'undefined') && window.ALandTextureBudget;
  return (b && b.objectCap > 0) ? b.objectCap : 0;
};

//Full-size originals of downscaled images, keyed by three's texture.SOURCE (shared by every
//clone of a texture): { blob, w, h }. The blob is the image's compressed bytes straight out of
//the GLB, so keeping it costs about the file size, not the decoded size.
ALand.runtime._fullTextureSources = (typeof WeakMap !== 'undefined') ? new WeakMap() : null;

//Shrink every texture of a freshly parsed glTF scene whose longest edge is over `cap`.
//Only images whose original bytes can be recovered from the file are touched (an embedded
//bufferView): those are the ones Save can swap back in (withFullTextures) before a re-export,
//so a preview-sized map can never be written over the real one. Resolves when done.
ALand.runtime.downscaleGltfTextures = function(scene, parser, cap){
  var FULL = ALand.runtime._fullTextureSources;
  if(!scene || !parser || !parser.json || !parser.associations || !FULL ||
     typeof createImageBitmap === 'undefined') return Promise.resolve(0);
  //Grouped by IMAGE, not by texture: GLTFLoader makes a separate Texture (and Source) per
  //texture definition, and two definitions can share one image. Every Source holding an image
  //gets the same small copy; the original is left to the GC rather than close()d, because a
  //Source we could not see (a clone outside any material) may still hold it.
  var json = parser.json, byImage = new Map();
  scene.traverse(function(o){
    if(!o.material) return;
    (Array.isArray(o.material) ? o.material : [o.material]).forEach(function(m){
      if(!m) return;
      for(var k in m){
        var t = m[k];
        if(!t || !t.isTexture || t.isCompressedTexture || !t.source) continue;
        var img = t.source.data, w = img && (img.width || img.naturalWidth), h = img && (img.height || img.naturalHeight);
        if(!(w > cap || h > cap)) continue;
        var e = byImage.get(img);
        if(!e){ e = { sources: new Set(), idef: null, w: w, h: h }; byImage.set(img, e); }
        e.sources.add(t.source);
        if(e.idef) continue;
        var assoc = parser.associations.get(t);
        var tdef = assoc && assoc.textures != null ? (json.textures || [])[assoc.textures] : null;
        var ex = tdef && tdef.extensions;
        var srcIdx = tdef ? (ex && ex.EXT_texture_webp ? ex.EXT_texture_webp.source :
                             ex && ex.EXT_texture_avif ? ex.EXT_texture_avif.source : tdef.source) : null;
        var idef = srcIdx != null ? (json.images || [])[srcIdx] : null;
        if(idef && idef.bufferView != null) e.idef = idef;
      }
    });
  });
  var jobs = [];
  byImage.forEach(function(e, img){
    if(!e.idef) return;   //no recoverable original → leave full size
    var sc = cap / Math.max(e.w, e.h);
    var nw = Math.max(1, Math.round(e.w * sc)), nh = Math.max(1, Math.round(e.h * sc));
    jobs.push(parser.getDependency('bufferView', e.idef.bufferView).then(function(ab){
      var full = { blob: new Blob([ab], { type: e.idef.mimeType || 'image/png' }), w: e.w, h: e.h };
      return createImageBitmap(img, { resizeWidth: nw, resizeHeight: nh, resizeQuality: 'medium',
                                      premultiplyAlpha: 'none', colorSpaceConversion: 'none' })
        .then(function(small){
          e.sources.forEach(function(source){
            FULL.set(source, full);
            source.data = small;
            source.needsUpdate = true;
          });
        });
    })['catch'](function(){ /* keep this one full size */ }));
  });
  return Promise.all(jobs).then(function(){ return jobs.length; });
};

//Put every downscaled image under `scene` back to full size for the duration of `fn` (an
//export). Resolves to fn's result; the preview images are restored afterwards whatever fn
//did. With no downscaled images this is just fn().
ALand.runtime.withFullTextures = function(scene, fn){
  var FULL = ALand.runtime._fullTextureSources, swaps = [];
  if(FULL && scene && scene.traverse){
    var seen = new Set();
    scene.traverse(function(o){
      if(!o.material) return;
      (Array.isArray(o.material) ? o.material : [o.material]).forEach(function(m){
        if(!m) return;
        for(var k in m){
          var t = m[k];
          if(!t || !t.isTexture || !t.source || seen.has(t.source)) continue;
          seen.add(t.source);
          var f = FULL.get(t.source);
          if(f) swaps.push({ source: t.source, full: f });
        }
      });
    });
  }
  if(!swaps.length) return Promise.resolve().then(fn);
  return Promise.all(swaps.map(function(sw){
    return createImageBitmap(sw.full.blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' })
      .then(function(big){ sw.small = sw.source.data; sw.big = big; sw.source.data = big; });
  })).then(function(){
    var restore = function(){
      swaps.forEach(function(sw){
        if(sw.big){ sw.source.data = sw.small; if(sw.big.close) sw.big.close(); }
      });
    };
    return Promise.resolve().then(fn).then(function(r){ restore(); return r; }, function(err){ restore(); throw err; });
  }, function(err){
    //Could not decode an original: restore what was swapped and refuse, rather than export a
    //preview-sized map as if it were the real one.
    swaps.forEach(function(sw){ if(sw.big){ sw.source.data = sw.small; if(sw.big.close) sw.big.close(); } });
    throw err;
  });
};

//Dispose a texture plus any colour-space clones ObjectMaterial.applyMaterialConfig made of it.
ALand.runtime.disposeTextureAndClones = function(t){
  if(!t || !t.dispose) return;
  var OM = ALand.runtime.ObjectMaterial, per = OM && OM._csClones && OM._csClones.get(t);
  if(per){ for(var k in per) if(per[k] && per[k].dispose) per[k].dispose(); OM._csClones.delete(t); }
  t.dispose();
};

//Dispose every geometry, material and texture under `root` (GPU side only: images and
//attribute arrays stay in JS, so a later draw would re-upload rather than break).
ALand.runtime.disposeSceneGPU = function(root){
  if(!root || !root.traverse) return;
  var seen = new Set();
  root.traverse(function(o){
    if(o.geometry && !seen.has(o.geometry)){ seen.add(o.geometry); o.geometry.dispose(); }
    if(!o.material) return;
    (Array.isArray(o.material) ? o.material : [o.material]).forEach(function(m){
      if(!m || seen.has(m)) return;
      seen.add(m);
      for(var k in m){ var t = m[k]; if(t && t.isTexture && !seen.has(t)){ seen.add(t); t.dispose(); } }
      m.dispose();
    });
  });
};

//Free a SECONDARY renderer's whole GPU context (thumbnails, previews). renderer.dispose()
//alone frees only render lists and programs: textures shared with the main view stay
//uploaded in this context until they are themselves disposed, which a shared texture never
//is. Losing the context is the one call that frees them without touching the textures.
ALand.runtime.releaseRenderer = function(renderer){
  if(!renderer) return;
  try { renderer.dispose(); } catch(e){ /* already gone */ }
  try { renderer.forceContextLoss(); } catch(e){ /* no WEBGL_lose_context */ }
  var el = renderer.domElement;
  if(el && el.parentNode) el.parentNode.removeChild(el);
};

//Lazily build (once) a tiny offscreen renderer + scene used to snapshot thumbnails.
ALand.runtime.ObjectLibrary.prototype._ensureThumb = function(){
  if(this._thumb) return this._thumb;
  var SIZE = 128;
  var renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
  if (typeof window !== 'undefined' && window.ALandMemWatch) window.ALandMemWatch.label(renderer, 'object thumbnails');
  renderer.setSize(SIZE, SIZE);
  renderer.setClearColor(0x000000, 0);
  if('outputColorSpace' in renderer) renderer.outputColorSpace = THREE.SRGBColorSpace;
  var scene = new THREE.Scene();
  var camera = new THREE.PerspectiveCamera(40, 1, 0.01, 1e6);
  var hemi = new THREE.HemisphereLight(0xffffff, 0x404048, 1.1);
  var dir = new THREE.DirectionalLight(0xffffff, 1.4);
  dir.position.set(1, 1.4, 0.8);
  scene.add(hemi); scene.add(dir);
  this._thumb = { renderer: renderer, scene: scene, camera: camera, size: SIZE, heldBytes: 0, idleTimer: null, drawn: new WeakSet() };
  return this._thumb;
};

//Render one object centered + framed in the thumbnail renderer; return a PNG data-URL.
ALand.runtime.ObjectLibrary.prototype._renderThumbnail = function(objScene, box){
  var t = this._ensureThumb();
  var center = new THREE.Vector3(); box.getCenter(center);
  var size = new THREE.Vector3();  box.getSize(size);
  var maxDim = Math.max(size.x, size.y, size.z) || 1;

  //A throwaway holder so the asset's scene graph isn't reparented permanently.
  var holder = new THREE.Group();
  holder.add(objScene);
  holder.position.set(-center.x, -center.y, -center.z);   //recenter on origin
  t.scene.add(holder);

  var cam = t.camera;
  var dist = maxDim * 1.9;
  cam.position.set(dist * 0.75, dist * 0.7, dist * 0.95);
  cam.near = Math.max(maxDim * 0.01, 0.001);
  cam.far = dist * 10;
  cam.lookAt(0, 0, 0);
  cam.updateProjectionMatrix();

  t.renderer.render(t.scene, cam);
  var url = t.renderer.domElement.toDataURL('image/png');

  t.scene.remove(holder);
  holder.remove(objScene);   //hand the scene back to the asset, undamaged

  //FREE THE THUMBNAIL CONTEXT'S COPIES. Every texture this renderer drew stays uploaded in
  //ITS context until the texture itself is disposed — and the asset still needs it in the
  //main view, so it never is. Measured 2026-11-29: 1.77 GB held here after loading
  //island-sholes-redux (the ship's 20 × 4096² maps, a second time). The only per-renderer
  //release three.js offers is losing the whole context, so: drop it once it holds more than
  //THUMB_CONTEXT_BUDGET, and in any case shortly after the last thumbnail of a batch.
  if(!t.drawn.has(objScene)){ t.drawn.add(objScene); t.heldBytes += ALand.runtime.sceneTextureBytes(objScene); }
  var self = this;
  if(t.heldBytes > ALand.runtime.ObjectLibrary.THUMB_CONTEXT_BUDGET) this._dropThumb();
  else {
    clearTimeout(t.idleTimer);
    t.idleTimer = setTimeout(function(){ if(self._thumb === t) self._dropThumb(); }, 1500);
  }
  return url;
};

ALand.runtime.ObjectLibrary.THUMB_CONTEXT_BUDGET = 384 * 1048576;

//Tear the thumbnail renderer down, freeing everything uploaded into its context; the next
//thumbnail lazily builds a fresh one (_ensureThumb).
ALand.runtime.ObjectLibrary.prototype._dropThumb = function(){
  var t = this._thumb;
  if(!t) return;
  clearTimeout(t.idleTimer);
  this._thumb = null;
  ALand.runtime.releaseRenderer(t.renderer);
};

//Free GPU/blob resources (e.g. on project close). Safe to call once.
ALand.runtime.ObjectLibrary.prototype.dispose = function(){
  for(var i = 0; i < this.assets.length; i++){
    if(this.assets[i].url) URL.revokeObjectURL(this.assets[i].url);
  }
  this._dropThumb();
};
