//A single CDLOD terrain patch. Reusable mesh — a (PATCH_RESOLUTION+1)² grid
//of vertices in XZ over [0, 1]. The patch's world placement and Y displacement
//are driven entirely by uniforms in TerrainMaterial. The same geometry is
//shared across all patches (cached in a module-level variable).
//
//Phase C MVP: no CDLOD morph (single LOD selection per patch). Vertex-shader
//morph between LOD levels lands in Phase C.2 / Phase D depending on need.

ALand.runtime = ALand.runtime || {};

ALand.runtime.PATCH_RESOLUTION = 32;

ALand.runtime._patchGeometryCache = null;

ALand.runtime.getPatchGeometry = function(){
  if(ALand.runtime._patchGeometryCache) return ALand.runtime._patchGeometryCache;

  var res = ALand.runtime.PATCH_RESOLUTION;
  var perSide = res + 1;
  var nMain = perSide * perSide;
  var nSkirt = 4 * perSide; //one ring per side, corner verts doubled (harmless)
  var nVerts = nMain + nSkirt;

  var positions = new Float32Array(nVerts * 3);
  //'skirt' attribute: 0 for main verts, 1 for skirt verts. Vertex shader
  //subtracts (skirt * u_skirtDepth) from worldY so skirt verts hang straight
  //down from their main-vert twins, filling the visual gap between adjacent
  //patches without affecting the top surface.
  var skirtAttr = new Float32Array(nVerts);

  var idx = 0;
  //Main grid (skirt=0)
  for(var y = 0; y <= res; y++){
    for(var x = 0; x <= res; x++){
      positions[idx * 3 + 0] = x / res;
      positions[idx * 3 + 1] = 0;
      positions[idx * 3 + 2] = y / res;
      skirtAttr[idx] = 0;
      idx++;
    }
  }

  //Skirt verts: 4 rings of (res+1) verts, same XZ as the corresponding edge
  //main vert. The shader pulls them down in Y at draw time.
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

  //Main grid triangles (CCW from +Y for FrontSide culling)
  for(var y2 = 0; y2 < res; y2++){
    for(var x3 = 0; x3 < res; x3++){
      var a = y2 * perSide + x3;
      var b = a + 1;
      var c = a + perSide;
      var d = c + 1;
      indices.push(a, c, b, b, c, d);
    }
  }

  //Skirt strips. Winding chosen so each skirt's outward face is visible
  //from outside the patch (so the skirt fills the gap from the camera's POV
  //in normal viewing angles).
  //Top edge (z=0), outward normal -Z
  for(var sx1 = 0; sx1 < res; sx1++){
    var m1 = sx1;
    var m2 = sx1 + 1;
    var s1 = skirtTopStart + sx1;
    var s2 = skirtTopStart + sx1 + 1;
    indices.push(m1, m2, s1, m2, s2, s1);
  }
  //Bottom edge (z=res), outward normal +Z
  for(var sx2 = 0; sx2 < res; sx2++){
    var m1b = res * perSide + sx2;
    var m2b = m1b + 1;
    var s1b = skirtBotStart + sx2;
    var s2b = skirtBotStart + sx2 + 1;
    indices.push(m2b, m1b, s1b, m2b, s1b, s2b);
  }
  //Left edge (x=0), outward normal -X
  for(var sz1 = 0; sz1 < res; sz1++){
    var m1l = sz1 * perSide;
    var m2l = m1l + perSide;
    var s1l = skirtLeftStart + sz1;
    var s2l = skirtLeftStart + sz1 + 1;
    indices.push(m2l, m1l, s1l, m2l, s1l, s2l);
  }
  //Right edge (x=res), outward normal +X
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
  this.mesh.frustumCulled = false; //patch covers a large area, AABB on local geo is wrong
  this.lod = -1;
  this.tileX = 0;
  this.tileY = 0;
};

ALand.runtime.CDLODPatch.prototype.setTile = function(lod, tileX, tileY, tileSize, heightmapTexture, verticalOffset, verticalScale){
  this.lod = lod;
  this.tileX = tileX;
  this.tileY = tileY;
  var u = this.material.uniforms;
  var worldSize = tileSize * (1 << lod);
  u.u_patchOrigin.value.set(tileX * worldSize, tileY * worldSize);
  u.u_patchSize.value = worldSize;
  u.u_heightmap.value = heightmapTexture;
  u.u_heightmapTexelSize.value = 1 / tileSize;
  u.u_verticalOffset.value = verticalOffset;
  u.u_verticalScale.value = verticalScale;
};

ALand.runtime.CDLODPatch.prototype.setVisible = function(visible){
  this.mesh.visible = visible;
};

ALand.runtime.CDLODPatch.prototype.dispose = function(){
  this.material.dispose();
};
