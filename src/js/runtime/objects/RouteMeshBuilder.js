//RouteMeshBuilder — bends route surfaces along the solved roadbed. The rigid-instance
//pass laid kit pieces as straight slabs (corners chorded every bend, joints gapped, decks
//floated over dips); this builder DEFORMS geometry through PathSolve.frameAt instead:
//every vertex's local +Z maps to an arc position on the route, local +X to the lateral
//offset from the centerline, local +Y to height above the roadbed profile. Consequences:
//  • pieces curve with the curve — a 34 m strip bends through a switchback,
//  • adjacent pieces CONNECT: both ends of a joint map to the same arc position, so
//    matching edge loops land on identical world positions,
//  • the deck conforms to the profile along its length (the carved terrain IS the
//    profile, so mesh and ground agree), and params.sinkM drops the whole surface so
//    its edges read as buried under dirt that rolled in from the sides.
//
//It also builds the TEXTURE surface as a curve-following STRIP: a ribbon of quads with
//(across, along)/tiling UVs — ruts and brick courses follow the road instead of tiling
//in world space — whose outermost columns bend DOWN into the ground (a skirt, like the
//CDLOD patches use, so the edge blend is real dirt, not an alpha fade).
//
//Editor-side renderer: the route defs + solves come from the bridge; export/runtime
//baking is a later pass. Rebuild-all per sync — routes are few and small (tens of
//thousands of verts), and a clean rebuild dodges all diff bookkeeping.
//
//Classic ES5. Requires THREE + ALand.runtime.terrain.PathSolve.

ALand.runtime = ALand.runtime || {};

(function(){

  var STRIP_LIFT = 0.02;     //strip floats a hair over the carved bed (kills z-fight with ground)
  var STRIP_SKIRT = 0.45;    //how far the strip's edge columns bend down into the dirt
  var STRIP_STEP = 2;        //metres between strip cross-section rows (bend resolution)

  function _group(director){
    if(director._routeMeshGroup) return director._routeMeshGroup;
    var g = new THREE.Group();
    g.name = 'route-meshes';
    director.parentObject3D.add(g);
    director._routeMeshGroup = g;
    return g;
  }

  //Flatten an asset's scene into deformable prototypes (mirrors ObjectInstancer._entryFor:
  //same up-axis correction, same baked world matrices) + the rest offset (min local Y).
  function _protosFor(asset){
    if(asset._routeProtos && asset._routeProtos.assetRef === asset) return asset._routeProtos;
    var correction = new THREE.Quaternion();
    if(asset.config && asset.config.upAxis === 'z')
      correction.setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2);
    var cMat = new THREE.Matrix4().makeRotationFromQuaternion(correction);
    var protos = [], minY = 0;
    if(asset.scene){
      asset.scene.updateMatrixWorld(true);
      var box = new THREE.Box3().setFromObject(asset.scene);
      if(!box.isEmpty()){
        //Corrected min-Y: transform the box corners by the up-axis correction.
        var pts = [
          new THREE.Vector3(box.min.x, box.min.y, box.min.z), new THREE.Vector3(box.max.x, box.min.y, box.min.z),
          new THREE.Vector3(box.min.x, box.max.y, box.min.z), new THREE.Vector3(box.min.x, box.min.y, box.max.z),
          new THREE.Vector3(box.max.x, box.max.y, box.min.z), new THREE.Vector3(box.max.x, box.min.y, box.max.z),
          new THREE.Vector3(box.min.x, box.max.y, box.max.z), new THREE.Vector3(box.max.x, box.max.y, box.max.z)
        ];
        minY = Infinity;
        for(var c = 0; c < 8; c++){ pts[c].applyQuaternion(correction); if(pts[c].y < minY) minY = pts[c].y; }
      }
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
    var entry = { assetRef: asset, protos: protos, minY: (minY === Infinity ? 0 : minY) };
    asset._routeProtos = entry;
    return entry;
  }

  //Base-height sampler along a route's centerline, cached per quarter-metre of arc.
  //SURFACE/STAIRS spans conform to the ACTUAL terrain (director.getHeightAt — whatever
  //the fold has really produced, carve landed or not; the carve digs the stair terraces
  //into the slope, so conforming inherits the steps). BRIDGE spans instead follow the
  //solved CHORD (the deck line — the carve deliberately leaves the gully alone, so the
  //ground down there is NOT where the deck goes), mixed over a few metres at the span
  //boundaries so abutments meet the dirt smoothly. Ground truth wins where ground is
  //the truth; the chord wins where it flies.
  function _baseSampler(solve, groundAt){
    var PS = ALand.runtime.terrain.PathSolve;
    var BRIDGE_MIX = 3;
    var bridges = [];
    for(var i = 0; i < (solve.spans || []).length; i++){
      if(solve.spans[i].state === 'bridge') bridges.push(solve.spans[i]);
    }
    function bridgeW(at){
      var w = 0;
      for(var b = 0; b < bridges.length; b++){
        var edge = Math.min(at - bridges[b].s0, bridges[b].s1 - at);   //− outside, + inside
        var t = Math.max(0, Math.min(1, (edge + BRIDGE_MIX) / (2 * BRIDGE_MIX)));
        if(t > w) w = t;
      }
      return w;
    }
    if(!groundAt) return function(at){ return PS.frameAt(solve, at).y; };   //headless fallback
    var cache = {};
    return function(at){
      var key = Math.round(at * 4);
      var got = cache[key];
      if(got !== undefined) return got;
      var f = PS.frameAt(solve, at);
      var w = bridges.length ? bridgeW(at) : 0;
      got = (w >= 1) ? f.y : (w <= 0) ? groundAt(f.x, f.z)
          : groundAt(f.x, f.z) * (1 - w) + f.y * w;
      cache[key] = got;
      return got;
    };
  }

  //Deform one prototype geometry across every placement of its asset on a route, into
  //one merged BufferGeometry. localToWorld per vertex:
  //  s   = placement.s + local.z · scaleZ   (kit convention: length along +Z; scaleZ
  //                                          stretches stair treads / bridge decks to fit)
  //  xz  = frame(s) + right(s) · local.x
  //  y   = base(s) + (local.y − minY) − sink   (base = real ground, or the chord on bridges)
  //Normals rotate by the frame yaw (pitch shear is small at road grades and ignored).
  function _bendProto(solve, proto, placements, scale, minY, sink, groundAtS){
    var PS = ALand.runtime.terrain.PathSolve;
    var src = proto.geometry;
    var pos = src.getAttribute('position');
    var nrm = src.getAttribute('normal');
    var uv = src.getAttribute('uv');
    var idx = src.getIndex();
    if(!pos) return null;
    var vertsPer = pos.count, nPlace = placements.length;
    var outPos = new Float32Array(vertsPer * nPlace * 3);
    var outNrm = nrm ? new Float32Array(vertsPer * nPlace * 3) : null;
    var outUV = uv ? new Float32Array(vertsPer * nPlace * 2) : null;
    var outIdx = idx ? new (vertsPer * nPlace > 65535 ? Uint32Array : Uint16Array)(idx.count * nPlace) : null;
    var v = new THREE.Vector3();
    var o3 = 0, o2 = 0, oi = 0;
    for(var p = 0; p < nPlace; p++){
      var s0 = placements[p].s;
      var zScale = placements[p].scaleZ || 1;
      for(var i = 0; i < vertsPer; i++){
        v.fromBufferAttribute(pos, i).applyMatrix4(proto.cl).multiplyScalar(scale);
        var sv2 = s0 + v.z * zScale;
        var f = PS.frameAt(solve, sv2);
        outPos[o3]     = f.x + f.rightX * v.x;
        outPos[o3 + 1] = groundAtS(sv2) + (v.y - minY * scale) - sink;
        outPos[o3 + 2] = f.z + f.rightZ * v.x;
        if(outNrm){
          v.fromBufferAttribute(nrm, i).applyMatrix4(_nrmMat(proto.cl));
          //Rotate the normal by the frame yaw (cos = tanZ, sin = tanX).
          outNrm[o3]     = v.x * f.tanZ + v.z * f.tanX;
          outNrm[o3 + 1] = v.y;
          outNrm[o3 + 2] = -v.x * f.tanX + v.z * f.tanZ;
        }
        o3 += 3;
        if(outUV){ outUV[o2] = uv.getX(i); outUV[o2 + 1] = uv.getY(i); o2 += 2; }
      }
      if(outIdx){
        var base = p * vertsPer;
        for(var k = 0; k < idx.count; k++) outIdx[oi++] = idx.getX(k) + base;
      }
    }
    var geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(outPos, 3));
    if(outNrm) geo.setAttribute('normal', new THREE.BufferAttribute(outNrm, 3));
    if(outUV) geo.setAttribute('uv', new THREE.BufferAttribute(outUV, 2));
    if(outIdx) geo.setIndex(new THREE.BufferAttribute(outIdx, 1));
    if(!outNrm) geo.computeVertexNormals();
    return geo;
  }
  //Normal matrix of the proto's baked transform (rotation part; our transforms carry no
  //non-uniform scale worth correcting for).
  var _nrmMatCache = new THREE.Matrix4();
  function _nrmMat(m){ _nrmMatCache.copy(m); _nrmMatCache.setPosition(0, 0, 0); return _nrmMatCache; }

  //The texture surface: a strip of quads down the route, riding the REAL ground (see
  //_groundSampler). The outermost columns drop STRIP_SKIRT + sink below it, burying the
  //edge — the Sink slider deepens the tuck on a strip (a zero-thickness surface sunk
  //bodily would just vanish; kit meshes have thickness and DO settle bodily).
  //UVs are (lateral/tiling, s/tiling): square texels that FOLLOW the curve.
  //`lift` rides above STRIP_LIFT by half the material's vertex-displacement amplitude —
  //the terrain's GPU relief is zero-mean around the macro surface getHeightAt reports,
  //so without the allowance it pokes through the strip in elliptical patches.
  //params.uvRot (0|90) swaps the UV axes for materials authored across instead of along.
  function _buildStrip(solve, params, tilingM, groundAtS, lift){
    var PS = ALand.runtime.terrain.PathSolve;
    var half = (params.widthM || 3) / 2;
    var sink = params.sinkM || 0;
    var til = tilingM > 0 ? tilingM : 8;
    var rot = params.uvRot === 90;
    var lat = [-half - 0.4, -half, -half / 2, 0, half / 2, half, half + 0.4];
    var edge = STRIP_SKIRT + sink + lift;    //skirts reach the same burial depth regardless of lift
    var drop = [edge, 0, 0, 0, 0, 0, edge];
    var cols = lat.length;
    var nRows = Math.max(2, Math.ceil(solve.length / STRIP_STEP) + 1);
    var posA = new Float32Array(nRows * cols * 3);
    var uvA = new Float32Array(nRows * cols * 2);
    var o3 = 0, o2 = 0;
    for(var r = 0; r < nRows; r++){
      var at = Math.min(solve.length, r * STRIP_STEP);
      var f = PS.frameAt(solve, at);
      var y = groundAtS(at) + STRIP_LIFT + lift;
      for(var c = 0; c < cols; c++){
        posA[o3]     = f.x + f.rightX * lat[c];
        posA[o3 + 1] = y - drop[c];
        posA[o3 + 2] = f.z + f.rightZ * lat[c];
        o3 += 3;
        if(rot){ uvA[o2] = at / til; uvA[o2 + 1] = lat[c] / til; }
        else   { uvA[o2] = lat[c] / til; uvA[o2 + 1] = at / til; }
        o2 += 2;
      }
    }
    var quads = (nRows - 1) * (cols - 1);
    var idxA = new (nRows * cols > 65535 ? Uint32Array : Uint16Array)(quads * 6);
    var oi = 0;
    for(var rr = 0; rr < nRows - 1; rr++){
      for(var cc = 0; cc < cols - 1; cc++){
        var a = rr * cols + cc, b = a + 1, cIdx = a + cols, d = cIdx + 1;
        idxA[oi++] = a; idxA[oi++] = cIdx; idxA[oi++] = b;
        idxA[oi++] = b; idxA[oi++] = cIdx; idxA[oi++] = d;
      }
    }
    var geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(posA, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uvA, 2));
    geo.setIndex(new THREE.BufferAttribute(idxA, 1));
    geo.computeVertexNormals();
    return geo;
  }

  ALand.runtime.RouteMeshBuilder = {
    //Rebuild every route's surface meshes.
    //  routes: [{ pathId, solve, params, placements:[{assetId, s}]|null,
    //             surface: THREE.Material|null (curve-following strip material; carries
    //             ._tilingM — world metres per texture repeat) }]
    //  ctx: { resolveAsset(id) → ObjectLibrary asset,
    //         groundAt(x, z) → world height (usually director.getHeightAt) }
    sync: function(director, routes, ctx){
      if(!director || !director.parentObject3D || !window.THREE) return;
      var grp = _group(director);
      this.clear(director);
      var groundAt = (ctx && ctx.groundAt) || null;
      for(var r = 0; r < (routes || []).length; r++){
        var route = routes[r];
        if(!route || !route.solve) continue;
        var sink = (route.params && route.params.sinkM) || 0;
        var groundAtS = _baseSampler(route.solve, groundAt);
        //Texture strip.
        if(route.surface){
          var dispLift = (route.surface._dispM != null ? route.surface._dispM : 0.15) * 0.5;
          var sgeo = _buildStrip(route.solve, route.params || {}, route.surface._tilingM || 8, groundAtS, dispLift);
          var smesh = new THREE.Mesh(sgeo, route.surface);
          smesh.receiveShadow = true;
          smesh.userData = { pathId: route.pathId, routeSurface: 'strip' };
          grp.add(smesh);
        }
        //Kit pieces, merged per (asset, proto).
        if(route.placements && route.placements.length && ctx && ctx.resolveAsset){
          var byAsset = {};
          for(var p = 0; p < route.placements.length; p++){
            var pl = route.placements[p];
            (byAsset[pl.assetId] = byAsset[pl.assetId] || []).push(pl);
          }
          for(var aid in byAsset){
            if(!byAsset.hasOwnProperty(aid)) continue;
            var asset = ctx.resolveAsset(aid);
            if(!asset || !asset.scene) continue;
            var entry = _protosFor(asset);
            var scale = (asset.config && asset.config.scale) || 1;
            for(var q = 0; q < entry.protos.length; q++){
              var geo = _bendProto(route.solve, entry.protos[q], byAsset[aid], scale, entry.minY, sink, groundAtS);
              if(!geo) continue;
              var mesh = new THREE.Mesh(geo, entry.protos[q].material);
              mesh.castShadow = true;
              mesh.receiveShadow = true;
              mesh.userData = { pathId: route.pathId, routeSurface: 'kit' };
              grp.add(mesh);
            }
          }
        }
      }
      if(director.invalidateSunShadows) director.invalidateSunShadows();
    },

    //Drop every built mesh (geometries are ours to free; materials are shared — the
    //assets' own, or the bridge's cached strip materials).
    clear: function(director){
      var grp = director && director._routeMeshGroup;
      if(!grp) return;
      for(var i = grp.children.length - 1; i >= 0; i--){
        var m = grp.children[i];
        grp.remove(m);
        if(m.geometry) m.geometry.dispose();
      }
    }
  };
})();
