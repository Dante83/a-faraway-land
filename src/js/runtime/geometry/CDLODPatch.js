//A single CDLOD terrain patch. Reusable mesh — a (PATCH_RESOLUTION+1)² grid
//of vertices in XZ over [0, 1] plus a perimeter ring of skirt vertices.
//Geometry is module-cached so all patch instances share one BufferGeometry;
//per-patch state lives in the ShaderMaterial uniforms only.

ALand.runtime = ALand.runtime || {};

//Vertex grid resolution per patch. Kept moderate on purpose: classic CDLOD
//spends its triangle budget by SHRINKING THE NODE near the camera (the
//quadtree recurses below tile level), not by inflating one patch's grid.
//The original value (256, matching the heightmap tile) made every patch
//cost ~131k tris regardless of LOD — a horizon patch burned as much
//geometry as the ground underfoot. 128² ≈ 33k tris per patch (was 64² ≈ 8k;
//raised for material-displacement detail — the grid, not the heightmap, is
//what resolves height-map relief up close). Overridable before first patch
//creation via the land-terrain component's patchResolution attribute.
//Vertex count (res+1)² + 4(res+1): 17,157 at 128 — fine for Uint16 indices;
//even 256 works (THREE's setIndex auto-promotes to Uint32 in WebGL2).
ALand.runtime.PATCH_RESOLUTION = 128;

ALand.runtime._patchGeometryCache = null;

ALand.runtime.getPatchGeometry = function(){
  if(ALand.runtime._patchGeometryCache) return ALand.runtime._patchGeometryCache;

  var res = ALand.runtime.PATCH_RESOLUTION;
  var perSide = res + 1;
  var nMain = perSide * perSide;
  var nSkirt = 4 * perSide;
  var nVerts = nMain + nSkirt;

  var positions = new Float32Array(nVerts * 3);
  var skirtAttr = new Float32Array(nVerts);

  var idx = 0;
  for(var y = 0; y <= res; y++){
    for(var x = 0; x <= res; x++){
      positions[idx * 3 + 0] = x / res;
      positions[idx * 3 + 1] = 0;
      positions[idx * 3 + 2] = y / res;
      skirtAttr[idx] = 0;
      idx++;
    }
  }

  var skirtTopStart = idx;
  for(var x1 = 0; x1 <= res; x1++){
    positions[idx * 3 + 0] = x1 / res;
    positions[idx * 3 + 1] = 0;
    positions[idx * 3 + 2] = 0;
    skirtAttr[idx] = 1;
    idx++;
  }
  var skirtBotStart = idx;
  for(var x2 = 0; x2 <= res; x2++){
    positions[idx * 3 + 0] = x2 / res;
    positions[idx * 3 + 1] = 0;
    positions[idx * 3 + 2] = 1;
    skirtAttr[idx] = 1;
    idx++;
  }
  var skirtLeftStart = idx;
  for(var z1 = 0; z1 <= res; z1++){
    positions[idx * 3 + 0] = 0;
    positions[idx * 3 + 1] = 0;
    positions[idx * 3 + 2] = z1 / res;
    skirtAttr[idx] = 1;
    idx++;
  }
  var skirtRightStart = idx;
  for(var z2 = 0; z2 <= res; z2++){
    positions[idx * 3 + 0] = 1;
    positions[idx * 3 + 1] = 0;
    positions[idx * 3 + 2] = z2 / res;
    skirtAttr[idx] = 1;
    idx++;
  }

  var indices = [];

  for(var y2 = 0; y2 < res; y2++){
    for(var x3 = 0; x3 < res; x3++){
      var a = y2 * perSide + x3;
      var b = a + 1;
      var c = a + perSide;
      var d = c + 1;
      indices.push(a, c, b, b, c, d);
    }
  }

  for(var sx1 = 0; sx1 < res; sx1++){
    var m1 = sx1;
    var m2 = sx1 + 1;
    var s1 = skirtTopStart + sx1;
    var s2 = skirtTopStart + sx1 + 1;
    indices.push(m1, m2, s1, m2, s2, s1);
  }
  for(var sx2 = 0; sx2 < res; sx2++){
    var m1b = res * perSide + sx2;
    var m2b = m1b + 1;
    var s1b = skirtBotStart + sx2;
    var s2b = skirtBotStart + sx2 + 1;
    indices.push(m2b, m1b, s1b, m2b, s1b, s2b);
  }
  for(var sz1 = 0; sz1 < res; sz1++){
    var m1l = sz1 * perSide;
    var m2l = m1l + perSide;
    var s1l = skirtLeftStart + sz1;
    var s2l = skirtLeftStart + sz1 + 1;
    indices.push(m2l, m1l, s1l, m2l, s1l, s2l);
  }
  for(var sz2 = 0; sz2 < res; sz2++){
    var m1r = sz2 * perSide + res;
    var m2r = m1r + perSide;
    var s1r = skirtRightStart + sz2;
    var s2r = skirtRightStart + sz2 + 1;
    indices.push(m1r, m2r, s1r, m2r, s2r, s1r);
  }

  var geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geom.setAttribute('skirt', new THREE.BufferAttribute(skirtAttr, 1));
  geom.setIndex(indices);

  ALand.runtime._patchGeometryCache = geom;
  return geom;
};

ALand.runtime.CDLODPatch = function(materialFactory){
  this.geometry = ALand.runtime.getPatchGeometry();
  this.material = materialFactory();
  this.mesh = new THREE.Mesh(this.geometry, this.material);
  this.mesh.frustumCulled = false;
  //Receive shadows from scene lights (sun, etc.). Cast is left off — a depth
  //pass over thousands of terrain patches is expensive and contact shadows
  //within the surface are handled by AO + normal-map self-shadowing instead.
  this.mesh.receiveShadow = true;
  this.lod = -1;
  this.tileX = 0;
  this.tileY = 0;
  //Spawn-collapse morph floor state: wall-clock spawn time while a floor is
  //decaying, -1 when inactive. See setTile / updateMorphFloor.
  this._morphFloorT0 = -1;
};

//A layer index, or the given fallback when there is none. The old code spelled this
//`a || b` over texture references; -1 (and undefined) mean "not resident", and 0 is a REAL
//layer -- the reserved constant -- so `||` would be a bug here.
function _layerOr(layer, fallback){
  return (layer >= 0) ? layer : fallback;
}

//The splat array's reserved constants, which is what a patch with no splat tile binds: layer 0 is
//zero weight, layer 1 all-255 ids (TerrainDirector's TILE_LAYER_EMPTY and TILE_LAYER_NO_IDS). Nothing may be left unset: patches are POOLED, so a reused one would otherwise
//inherit the previous tenant's layers and draw its materials.
function _setSplatLayers(u, w, w2, i, i2){
  u.u_splatLayers.value.set(_layerOr(w, 0), _layerOr(w2, 0), _layerOr(w, 0), _layerOr(w2, 0));
  u.u_splatIdxLayers.value.set(_layerOr(i, 1), _layerOr(i2, 1), _layerOr(i, 1), _layerOr(i2, 1));
}

//Per-node uniform update. Called when the director assigns this patch to a
//quadtree NODE (lod may be negative = sub-tile node) and the node's backing
//heightmap (+ splatmap) TILE is loaded. The geometry rect (node) and the
//texture rect (tile) are now independent: a sub-tile node renders a quarter/
//eighth/... of its tile's world area, so the shader needs both. All rects
//are computed by the director; the patch just forwards them to uniforms.
//morphStart/morphEnd are world distances chosen by the director per-LOD.
ALand.runtime.CDLODPatch.prototype.setTile = function(opts){
  this.lod = opts.lod;
  this.tileX = opts.x;
  this.tileY = opts.y;
  //Remember which splat tiles back this patch so the editor's TextureCompositor can
  //re-bind the splat uniforms in place after it re-authors a tile's texture (a stable
  //patch is never re-setTile'd, so without this it keeps a stale/disposed reference).
  this._splatTileId = (opts.splatTileId !== undefined) ? opts.splatTileId : null;
  this._parentSplatTileId = (opts.parentSplatTileId !== undefined) ? opts.parentSplatTileId : null;
  //The stage-2 tile, remembered for the same reason: the director re-resolves a live patch's
  //LAYERS whenever residency changes, and it cannot do that without knowing which tiles this
  //patch is standing on.
  this._grandTileId = (opts.grandTileId !== undefined) ? opts.grandTileId : null;
  var u = this.material.uniforms;
  u.u_patchOrigin.value.set(opts.nodeOrigin[0], opts.nodeOrigin[1]);
  u.u_patchSize.value = opts.nodeSize;
  u.u_tileOrigin.value.set(opts.tileOrigin[0], opts.tileOrigin[1]);
  u.u_tileSize.value = opts.tileWorldSize;
  //ONE ARRAY, THREE INTEGERS. u_heightLayers is (self, parent, grandparent) -- what used to
  //be three separate heightmap samplers. Both fallbacks below write into this same vector.
  var hL = _layerOr(opts.heightLayer, 0);
  u.u_heightLayers.value.set(hL, hL, hL);
  u.u_heightmapTexelSize.value = opts.texelSize;
  u.u_verticalOffset.value = opts.verticalOffset;
  u.u_verticalScale.value = opts.verticalScale;
  //Guarded: a pre-regen shaders.js has no such uniform, and this is the one value where
  //the vertex shader and the director MUST agree exactly or morph seams open — so the
  //director asks the compiled shader whether it knows the uniform before using it.
  if(u.u_reliefTop) u.u_reliefTop.value = (opts.reliefTop !== undefined)
    ? opts.reliefTop : (opts.verticalOffset + opts.verticalScale);
  //u_splatLayers / u_splatIdxLayers are (self, self2, parent, parent2). Layer 0 of each
  //array is the reserved constant -- zero weights, all-empty ids -- which is what a missing
  //tile binds to, and it reproduces the old null-sampler behaviour exactly.
  _setSplatLayers(u, opts.splatLayer, opts.splat2Layer, opts.splatIdxLayer, opts.splatIdx2Layer);
  u.u_morphStart.value = (opts.morphStart !== undefined) ? opts.morphStart : 1e9;
  u.u_morphEnd.value   = (opts.morphEnd   !== undefined) ? opts.morphEnd   : 1e9 + 1.0;
  u.u_morphStart2.value = (opts.morphStart2 !== undefined) ? opts.morphStart2 : 1e9;
  u.u_morphEnd2.value   = (opts.morphEnd2   !== undefined) ? opts.morphEnd2   : 1e9 + 1.0;

  //Spawn-collapse morph floor (late LOD splits — see director's reconcile
  //block). Patches are POOLED, so the floor must be reset unconditionally:
  //a reused patch would otherwise inherit a stale floor and render collapsed.
  u.u_morphFloor.value = opts.spawnCollapsed ? 1.0 : 0.0;
  this._morphFloorT0 = opts.spawnCollapsed ? opts.spawnTime : -1;

  //Parent-LOD heightmap binding for the morph zone. The director passes the
  //parent NODE's backing tile + rect (for sub-tile nodes that's the same
  //tile as ours, which correctly makes the height blend a no-op while the
  //vertex grid still collapses to the parent layout). Missing parent (max
  //LOD, not yet streamed) → fall back to self so the mix is a no-op.
  if(opts.parentHeightLayer >= 0){
    u.u_heightLayers.value.y = opts.parentHeightLayer;
    u.u_parentOrigin.value.set(opts.parentOrigin[0], opts.parentOrigin[1]);
    u.u_parentSize.value = opts.parentWorldSize;
  } else {
    u.u_heightLayers.value.y = hL;
    u.u_parentOrigin.value.set(opts.tileOrigin[0], opts.tileOrigin[1]);
    u.u_parentSize.value = opts.tileWorldSize;
  }

  //Grandparent heightmap for morph stage 2. Sub-tile nodes deep below tile
  //level morph within their own LOD-0 texture (grid snap does the
  //band-limiting), so falling back to the PARENT binding — itself falling
  //back to self — is correct, not just safe. When morphStart2 stays at 1e9
  //the stage is inert regardless of what's bound.
  if(opts.grandHeightLayer >= 0){
    u.u_heightLayers.value.z = opts.grandHeightLayer;
    u.u_grandOrigin.value.set(opts.grandOrigin[0], opts.grandOrigin[1]);
    u.u_grandSize.value = opts.grandWorldSize;
  } else {
    u.u_heightLayers.value.z = u.u_heightLayers.value.y;   //the parent binding, itself self-falling-back
    u.u_grandOrigin.value.copy(u.u_parentOrigin.value);
    u.u_grandSize.value = u.u_parentSize.value;
  }

  //Parent splat for the morph-zone material blend — heights and normals
  //already morph toward the parent, but without this the SPLAT WEIGHTS
  //jumped to the finer tile's resolution at the swap, visibly sharpening
  //every material boundary at a fixed distance. Same self-fallback rule.
  u.u_splatLayers.value.z = _layerOr(opts.parentSplatLayer, u.u_splatLayers.value.x);
  u.u_splatLayers.value.w = _layerOr(opts.parentSplat2Layer, u.u_splatLayers.value.y);
  u.u_splatIdxLayers.value.z = _layerOr(opts.parentSplatIdxLayer, u.u_splatIdxLayers.value.x);
  u.u_splatIdxLayers.value.w = _layerOr(opts.parentSplatIdx2Layer, u.u_splatIdxLayers.value.y);

  //Material vertex displacement, enabled by the director only on nodes whose
  //vertex spacing is fine enough to resolve it. The PARENT's scale rides
  //along so the morph zone can blend displacement toward what the parent
  //node will render (fading to zero only when the parent really has none).
  u.u_displacementScale.value = opts.displacementScale || 0.0;
  u.u_parentDisplacementScale.value = opts.parentDisplacementScale || 0.0;
  u.u_grandDisplacementScale.value = opts.grandDisplacementScale || 0.0;
};

//Per-director material assignment. Called once when the MaterialLibrary
//finishes loading; thereafter on each LOD reassignment in case a new patch
//is acquired from the pool, and again after any import/edit that rebuilds the
//array textures or the parameter table.
//
//There is no channel→material map any more: the splat INDEX tiles carry a material
//id per texel per slot, and every per-material scalar (tiling, height-blend strength,
//displacement amplitude) is looked up by that id in library.paramsTex.
ALand.runtime.CDLODPatch.prototype.setMaterials = function(library){
  if(!library || !library.ready) return;
  var u = this.material.uniforms;
  u.u_albedoArray.value = library.albedoArray;
  u.u_normalArray.value = library.normalArray;
  u.u_ormArray.value    = library.ormArray;
  u.u_heightArray.value = library.heightArray;
  if(ALand.runtime.FieldAtlas) ALand.runtime.FieldAtlas.F.put('MATPARAMS', library.paramsTex);
  u.u_materialCount.value = library.materials ? library.materials.length : 0;
};

//Re-point the HEIGHT layers without disturbing anything else — the height twin of
//refreshSplat. Used when residency changed under a patch that kept its node: its tile may
//have been evicted and its layer handed to somebody else, and a layer index, unlike a
//texture reference, has no way of noticing that on its own.
ALand.runtime.CDLODPatch.prototype.refreshHeightLayers = function(self, parent, grand){
  var u = this.material.uniforms;
  var hL = _layerOr(self, 0);
  u.u_heightLayers.value.x = hL;
  u.u_heightLayers.value.y = _layerOr(parent, hL);
  u.u_heightLayers.value.z = _layerOr(grand, u.u_heightLayers.value.y);
};

//The two streamed-tile arrays (TileTextureArray), bound once per patch. Deliberately
//separate from setTile: the ARRAYS are shared by every patch and never change for the life
//of a world, while the LAYERS change on every LOD reassignment. Splitting them is what makes
//a morph re-point cost three integers instead of eleven texture bindings.
ALand.runtime.CDLODPatch.prototype.setTileArrays = function(arrays){
  if(!arrays) return;
  var u = this.material.uniforms;
  u.u_tileHeightArray.value = arrays.height.texture;
  u.u_splatArray.value      = arrays.splat.texture;       //weights and ids both
};

//Editor (Phase E). Re-point just the splat uniforms at the given textures, keeping
//every other binding. Used by TextureCompositor after it swaps a tile's splatmap to a
//freshly composited DataTexture: stable patches aren't re-setTile'd, so they'd keep the
//old (disposed) reference and render the shader's no-splat fallback. Self-fallback for a
//missing parent mirrors setTile. `t` = { splat, splat2, idx, idx2, parentSplat,
//parentSplat2, parentIdx, parentIdx2 }.
ALand.runtime.CDLODPatch.prototype.refreshSplat = function(t){
  var u = this.material.uniforms;
  t = t || {};
  _setSplatLayers(u, t.splat, t.splat2, t.idx, t.idx2);
  u.u_splatLayers.value.z = _layerOr(t.parentSplat, u.u_splatLayers.value.x);
  u.u_splatLayers.value.w = _layerOr(t.parentSplat2, u.u_splatLayers.value.y);
  u.u_splatIdxLayers.value.z = _layerOr(t.parentIdx, u.u_splatIdxLayers.value.x);
  u.u_splatIdxLayers.value.w = _layerOr(t.parentIdx2, u.u_splatIdxLayers.value.y);
};

ALand.runtime.CDLODPatch.prototype.setCameraPos = function(camPos){
  this.material.uniforms.u_cameraPos.value.copy(camPos);
};

//Decay the spawn-collapse morph floor (1 → 0 linearly over decayMs). Called
//by the director every tick; no-op once the floor has fully decayed.
//
//RETURNS TRUE ON THE FRAMES IT ACTUALLY WROTE, which is what the director's shadow drift
//gate reads: a decaying floor moves this patch's morphT with nothing else in the world
//changing, so the sun cascades are stale for exactly these frames and no others. The last
//write (the one that pins f at 0 and clears T0) reports true too, so the final settled
//geometry gets a re-render rather than being the one state the map never sees.
ALand.runtime.CDLODPatch.prototype.updateMorphFloor = function(time, decayMs){
  if(this._morphFloorT0 < 0) return false;
  var f = 1 - (time - this._morphFloorT0) / decayMs;
  if(f <= 0){ f = 0; this._morphFloorT0 = -1; }
  this.material.uniforms.u_morphFloor.value = f;
  return true;
};

//--- THE MORPH IS PART OF THE SUN CASCADES' INPUT ----------------------------
//⚠⚠ Since the terrain became its own caster (TerrainSunCSM._beginTerrainCasters) the
//twin shares this material's uniforms BY IDENTITY, so the surface rasterized into a
//cascade is whatever terrain.vert draws AT THAT MOMENT — morph included. morphT is a
//function of u_cameraPos (through distToCam, and that includes the ALTITUDE term
//`max(camY - u_reliefTop, 0)`) and of u_morphFloor. Both of those move with NO change to
//the patch set and NO change to the cascade's snapped pivot, and neither of the two
//existing staleness signals can see it:
//
//  * the pivot key is (camX, groundY, camZ) — a camera flying straight up does not move
//    it at all, while every patch's morphT slides underneath;
//  * invalidateTerrainShadows fires on patch ASSIGNMENT, and the spawn-collapse floor
//    then decays from 1 to 0 over the following ~350 ms with nothing being assigned.
//
//A cascade that keeps a map rendered at the old morph is holding a surface the receiver
//no longer draws, and terrain-against-its-own-stale-self is exactly shadow acne — banded,
//because morphT only moves inside the morph bands, which are rings around the camera.
//At ground level it is invisible: cascade 0's texel is 0.39 cm, so ordinary walking
//re-renders everything every frame and the map is never more than a frame old. Up high
//you dolly vertically and orbit slowly, and a cascade can sit stale indefinitely.
//
//The gate reads two things: updateMorphFloor's return value (the floor is moving) and
//morphSensitivity below (how fast camera movement moves this patch). Neither allocates.

//⚠ STATICS, NOT FILE-LEVEL `var`s. This file is a classic script with no module wrapper —
//every bare declaration in it would be a window global.
ALand.runtime.CDLODPatch.MORPH_OFF = 1e8;   //the director's "stage does not run" sentinel is 1e9

ALand.runtime.CDLODPatch.bandSensitivity = function(start, end, dMin, dMax){
  //no parent to collapse into: never morphs
  if(!(end < ALand.runtime.CDLODPatch.MORPH_OFF)) return 0;
  var w = end - start;
  if(!(w > 0)) return 0;
  if(dMax <= start || dMin >= end) return 0;   //wholly outside the band: morphT is pinned
  return 1 / w;
};

//How much this patch's morphT moves PER METRE of camera movement — 0 when it cannot move
//at all, which is the common case and the reason this gate is nearly free.
//
//morphT = clamp((distToCam - start) / (end - start)), and distToCam is 1-Lipschitz in the
//camera's (x, z, dy) position, so the sensitivity is 1/(end - start) for a patch whose
//distance range OVERLAPS its morph band and exactly 0 for one saturated outside it. Both
//stages are tested; the wider (coarser) band is the gentler one, which is why a high
//camera — where every drawn patch is coarse — tolerates far more movement per re-render
//than a camera on the ground.
//
//⚠ The distance range is the patch's NODE RECT against the camera, near corner and far
//corner. Sampling the centre instead would report 0 for a patch that straddles the band
//edge — its centre saturated while half its vertices morph — which is precisely the patch
//whose drift shows.
ALand.runtime.CDLODPatch.prototype.morphSensitivity = function(camPos, dy){
  var u = this.material.uniforms;
  var ox = u.u_patchOrigin.value.x, oz = u.u_patchOrigin.value.y;
  var sz = u.u_patchSize.value;
  if(!(sz > 0)) return 0;
  //Nearest and farthest point of the rect, in XZ, then folded with the altitude term the
  //same way terrain.vert folds it.
  var nx = Math.max(ox - camPos.x, 0, camPos.x - (ox + sz));
  var nz = Math.max(oz - camPos.z, 0, camPos.z - (oz + sz));
  var fx = Math.max(Math.abs(camPos.x - ox), Math.abs(camPos.x - (ox + sz)));
  var fz = Math.max(Math.abs(camPos.z - oz), Math.abs(camPos.z - (oz + sz)));
  var dMin = Math.sqrt(nx * nx + nz * nz + dy * dy);
  var dMax = Math.sqrt(fx * fx + fz * fz + dy * dy);
  var bs = ALand.runtime.CDLODPatch.bandSensitivity;
  return Math.max(bs(u.u_morphStart.value,  u.u_morphEnd.value,  dMin, dMax),
                  bs(u.u_morphStart2.value, u.u_morphEnd2.value, dMin, dMax));
};

ALand.runtime.CDLODPatch.prototype.setVisible = function(visible){
  this.mesh.visible = visible;
};

ALand.runtime.CDLODPatch.prototype.dispose = function(){
  //The sun-cascade caster twin goes with it: same patch, second program. It hangs off userData
  //because the director's factory keeps only the ShaderMaterial (see TerrainMaterial).
  if(this.material.userData && this.material.userData.alandCasterMaterial){
    this.material.userData.alandCasterMaterial.dispose();
  }
  //...and so does the surface-capture twin, for the same reason. Patches are
  //pooled and churn as the camera moves, so a companion left undisposed here is
  //a program leak that grows for the whole session.
  if(this.material.userData && this.material.userData.alandSurfaceCaptureMaterial){
    this.material.userData.alandSurfaceCaptureMaterial.dispose();
  }
  this.material.dispose();
};
