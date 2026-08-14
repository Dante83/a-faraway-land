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
//TWO CALLERS, ONE RENDERER. In the editor the defs + solves come from the bridge, live, and
//re-sync on every edit. In a compiled build they come from objects.json's `routes` block via
//RouteScene — the compiler ships the SOLVE (see PathSolve.packSolve for why a build must
//never re-solve) and the resolved kit placements, and this file draws them. There is no
//second road renderer, which is the point: a build cannot disagree with the editor about
//what a road looks like.
//
//Rebuild-all per sync — routes are few and small (tens of thousands of verts), and a clean
//rebuild dodges all diff bookkeeping.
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
  //
  //`groundAt` is optional — see the branch below for what a build does without one.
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
    //NO LIVE GROUND SAMPLER → RECONSTRUCT THE CARVED BED FROM THE SOLVE. This is the
    //compiled-build path, and it is not a degraded one: rasterizeCarve writes the terrain to
    //`y − carveDepthM` at full weight everywhere inside the road width and skips bridge
    //spans entirely, so off a deck the carved ground IS that expression exactly, and on one
    //the base is the chord `y` — which is precisely what the branch below computes from live
    //heights. Reconstructing it beats sampling for real in a build, because getHeightAt
    //answers from the FINEST RESIDENT lod: routes get built once at load, when the fine
    //tiles under them have not streamed yet, and a road built off lod −3 sits visibly wrong
    //and never rebuilds. This answer is exact from the first frame and never moves.
    if(!groundAt){
      var depth = (solve.params && solve.params.carveDepthM) || 0;
      return function(at){
        var fr = PS.frameAt(solve, at);
        var wb = bridges.length ? bridgeW(at) : 0;
        return fr.y - depth * (1 - wb);
      };
    }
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
  //Every attribute this builder knows how to carry across the bend, beyond position/normal/uv,
  //which are transformed by hand above. These are copied VERBATIM per placement — they are
  //per-vertex data that a change of shape does not invalidate.
  //
  //`tangent` is deliberately absent: bending invalidates it, and three's derivative-based
  //fallback is correct where a stale tangent is not. `skinIndex`/`skinWeight` are absent because
  //a bent skinned mesh is not a thing — both are reported once per asset instead of dropped in
  //silence.
  var COPY_ATTRS = ['uv1', 'uv2', 'uv3', 'color', 'aAlandMatSlot'];
  var SKIP_ATTRS = { position: 1, normal: 1, uv: 1, tangent: 1, skinIndex: 1, skinWeight: 1 };

  //Pack the index buffer MATERIAL-MAJOR: all of material 0's triangles across every placement,
  //then all of material 1's, and so on, with one group per material.
  //
  //Two bugs die here. The builder used to emit no groups at ALL while still handing an ARRAY
  //material to THREE.Mesh — and three renders an array material by walking geometry.groups, so
  //zero groups means zero draw calls and the kit piece was simply invisible, with nothing in the
  //console. And grouping per placement rather than per material would give a thirty-piece route
  //sixty draws where two will do.
  //
  //Pure (plain arrays in, plain arrays out) so it can be pinned from Node.
  function _packIndicesByMaterial(srcIdx, srcGroups, nPlace, vertsPer){
    var i, p, k, n = srcIdx ? srcIdx.length : vertsPer;
    //A non-indexed source: groups address vertices directly, so the identity index is the
    //faithful stand-in and everything below is unchanged.
    var idx = srcIdx;
    if(!idx){ idx = new Array(vertsPer); for(i = 0; i < vertsPer; i++) idx[i] = i; }

    var groups = (srcGroups && srcGroups.length) ? srcGroups : [{ start: 0, count: n, materialIndex: 0 }];
    //Distinct material indices, in first-seen order — the order the material array is in.
    var mats = [], seen = {};
    for(i = 0; i < groups.length; i++){
      var mi = groups[i].materialIndex || 0;
      if(!seen[mi]){ seen[mi] = 1; mats.push(mi); }
    }

    var total = n * nPlace;
    var out = (vertsPer * nPlace > 65535) ? new Uint32Array(total) : new Uint16Array(total);
    var outGroups = [], o = 0;
    for(var m = 0; m < mats.length; m++){
      var start = o;
      for(p = 0; p < nPlace; p++){
        var base = p * vertsPer;
        for(i = 0; i < groups.length; i++){
          var g = groups[i];
          if((g.materialIndex || 0) !== mats[m]) continue;
          var gs = g.start || 0, gc = (g.count == null || g.count === Infinity) ? (n - gs) : g.count;
          for(k = 0; k < gc; k++) out[o++] = idx[gs + k] + base;
        }
      }
      if(o > start) outGroups.push({ start: start, count: o - start, materialIndex: mats[m] });
    }
    return { index: out, groups: outGroups, count: o };
  }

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

    //Everything else the source carries — a lightmap UV set, vertex colours, our own material
    //slot stamp. Dropping these used to be silent, and "the road lost its vertex-colour grime"
    //is not something anyone traces back to a geometry builder.
    var extras = [];
    for(var ai = 0; ai < COPY_ATTRS.length; ai++){
      var a = src.getAttribute(COPY_ATTRS[ai]);
      if(a) extras.push({ name: COPY_ATTRS[ai], src: a, itemSize: a.itemSize,
                          out: new Float32Array(a.itemSize * vertsPer * nPlace), o: 0 });
    }

    var v = new THREE.Vector3();
    var o3 = 0, o2 = 0;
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
        for(var e = 0; e < extras.length; e++){
          var ex = extras[e];
          for(var c = 0; c < ex.itemSize; c++) ex.out[ex.o++] = ex.src.array[i * ex.itemSize + c];
        }
      }
    }

    var geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(outPos, 3));
    if(outNrm) geo.setAttribute('normal', new THREE.BufferAttribute(outNrm, 3));
    if(outUV) geo.setAttribute('uv', new THREE.BufferAttribute(outUV, 2));
    for(var e2 = 0; e2 < extras.length; e2++){
      geo.setAttribute(extras[e2].name, new THREE.BufferAttribute(extras[e2].out, extras[e2].itemSize));
    }

    var packed = _packIndicesByMaterial(idx ? idx.array : null, src.groups, nPlace, vertsPer);
    geo.setIndex(new THREE.BufferAttribute(packed.index, 1));
    //Only claim groups when there is more than one material to distinguish — a single-group
    //geometry with a scalar material is the common case and wants no group table at all.
    if(packed.groups.length > 1){
      for(var gi = 0; gi < packed.groups.length; gi++){
        geo.addGroup(packed.groups[gi].start, packed.groups[gi].count, packed.groups[gi].materialIndex);
      }
    }
    if(!outNrm) geo.computeVertexNormals();
    _warnDroppedAttrs(src, proto);
    return geo;
  }

  //Say once per source geometry what the bend could not carry.
  function _warnDroppedAttrs(src, proto){
    if(src.userData && src.userData._alandBendWarned) return;
    var lost = [];
    for(var name in src.attributes){
      if(!src.attributes.hasOwnProperty(name)) continue;
      if(SKIP_ATTRS[name] || COPY_ATTRS.indexOf(name) >= 0) continue;
      lost.push(name);
    }
    if(src.attributes.tangent) lost.push('tangent (bending invalidates it; normal-map detail falls back to derivatives)');
    if(src.attributes.skinWeight) lost.push('skinning (a bent skinned mesh is not meaningful)');
    if(!lost.length) return;
    src.userData = src.userData || {};
    src.userData._alandBendWarned = true;
    if(typeof console !== 'undefined' && console.warn){
      console.warn('[a-land] route kit piece: these vertex attributes are not carried through the ' +
        'path bend and will be missing on the placed mesh — ' + lost.join(', ') + '.');
    }
    void proto;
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

    //Curve-following surface material for a route's texture STRIP: a MeshStandardMaterial
    //assembled from the library material's retained source images (albedo sRGB; ORM feeds
    //roughnessMap and — only when the map really is packed — metalnessMap). Cached per
    //material on the director; rebuilt if the material is re-imported. Carries ._tilingM
    //(world metres per repeat) for the strip's (across, along) UVs.
    //
    //IT LIVES HERE, not in the editor bridge where it was written, because a compiled build
    //draws the same strips: MaterialLibrary retains `_sources` on its load-from-map path too
    //(not just on import), so this needs nothing the editor has and a build lacks — and one
    //definition is the only way the road in a build cannot end up a different colour from the
    //road in the editor.
    //
    //WHY THE metalnessMap IS CONDITIONAL. This used to bind the same ORM texture to BOTH
    //slots with `metalness: 1`, which is correct only for a genuine packed ORM. Most terrain
    //materials ship a standalone GREYSCALE roughness map instead — R=G=B — so three read
    //roughness out of the blue channel as metalness and the road ribbon rendered as metal
    //(≈0.8 on a typical asphalt map). With no environment map in the scene a metal surface
    //has nothing to reflect, so it went dark and hard-edged rather than obviously wrong.
    //ObjectMaterial already solved this for imported objects; defaultOrmChannels() is that
    //same inference, reused rather than re-derived.
    surfaceMaterialFor: function(director, materialId){
      var lib = director && director.materialLibrary;
      if(!materialId || !lib || !lib.materials || !window.THREE) return null;
      var idx = lib.getIndex(materialId);
      if(idx === undefined) return null;
      var m = lib.materials[idx];
      var cache = director._routeSurfaceMats || (director._routeSurfaceMats = {});
      var cached = cache[materialId];
      if(cached && cached._srcRef === m) return cached;
      var s = m._sources || {};
      function tex(img, srgb){
        if(!img) return null;
        var t = new THREE.Texture(img);
        t.wrapS = t.wrapT = THREE.RepeatWrapping;
        if(srgb) t.colorSpace = THREE.SRGBColorSpace;
        t.anisotropy = 4;
        t.needsUpdate = true;
        return t;
      }
      //ONE texture, read twice — that is what "packed" means, and it also stops us allocating
      //two identical GPU uploads of the same image.
      var ormTex = tex(s.orm, false);
      //`s.orm` is a source image the library already decoded and rasterized, so the canvas
      //read inside defaultOrmChannels() is reliable here — no OM means no inference, and a
      //road that misses out on metalness is a road, which is the harmless direction.
      var OM = ALand.runtime && ALand.runtime.ObjectMaterial;
      var packed = !!ormTex && !!OM && OM.defaultOrmChannels(ormTex).ormMetal;
      var mat = new THREE.MeshStandardMaterial({
        map: tex(s.albedo, true),
        normalMap: tex(s.normal, false),
        roughnessMap: ormTex,
        metalnessMap: packed ? ormTex : null,
        //THE FACTOR MULTIPLIES THE MAP, so a bound map pins its factor to 1 and an unbound one
        //falls back to a literal value. Roads are not metal: 0 is the right answer whenever the
        //source map cannot actually tell us otherwise.
        roughness: ormTex ? 1 : 0.9,
        metalness: packed ? 1 : 0,
        //The strip hugs the carved bed; offset keeps it winning the depth fight there.
        polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2
      });
      if(!mat.map) mat.color.setHex(0x8a8078);
      mat._srcRef = m;
      mat._tilingM = (m.tiling != null && m.tiling > 0) ? m.tiling : 8;
      //The material's Relief (vertex-displacement amplitude): the strip lifts by half of it
      //so the GPU-displaced terrain (zero-mean, invisible to getHeightAt) can't poke through.
      mat._dispM = (m.displacementScale != null) ? m.displacementScale : 0.15;
      cache[materialId] = mat;
      return mat;
    },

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
          //ADOPT THE STRIP TOO, for the same reason the kit pieces below are adopted — and
          //because `receiveShadow` alone does NOT get a mesh the sun's shadow in this engine.
          //The sun is two custom terms (TerrainSunCSM's EVSM cascades + the baked horizon map),
          //both injected by ObjectMaterial.adopt; three's own shadow map only ever carries the
          //PLACED point/spot lights. So an unadopted road ribbon is lit as if no tree above it
          //existed, and the canopy shadow crossing it stops dead at its edge — which is exactly
          //how the bug was reported. (receiveShadow stays: it is what the placed lights use.)
          if(ALand.runtime.ObjectMaterial){
            ALand.runtime.ObjectMaterial.adopt(route.surface, director && director.materialExtensions);
          }
          var dispLift = (route.surface._dispM != null ? route.surface._dispM : 0.15) * 0.5;
          var sgeo = _buildStrip(route.solve, route.params || {}, route.surface._tilingM || 8, groundAtS, dispLift);
          var smesh = new THREE.Mesh(sgeo, route.surface);
          smesh.receiveShadow = true;
          //Deliberately NOT a caster (no castShadow): the strip rides 2 cm over the bed it is
          //carved into, so rasterizing it into the cascades buys nothing and only invites acne
          //against the terrain directly under it. `castShadow` is also exactly what `casters()`
          //below filters this group on — leaving it off is how the strip opts out.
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
              //ADOPT, exactly as ObjectInstancer._build does. Without this a kit piece is lit by
              //three's stock standard material — no baked probe irradiance, no sun EVSM, no
              //horizon term — so the same asset laid along a road and placed by hand next to it
              //visibly disagree. Idempotent, and the cutout gives a foliage kit piece leaf-shaped
              //shadows instead of crate-shaped ones.
              if(ALand.runtime.ObjectMaterial){
                ALand.runtime.ObjectMaterial.adopt(entry.protos[q].material,
                  director && director.materialExtensions);
              }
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

    //THE ROUTES' CONTRIBUTION TO THE SUN'S CASCADES — the meshes TerrainSunCSM should rasterize
    //(TerrainDirector's casterProvider folds this in beside the object instancer's).
    //
    //Routes lay real geometry into the world — a bridge deck, a railing, a fence run — and it was
    //casting NOTHING: the builder sets `castShadow`, which is inert for a-land's sun (that is
    //TerrainSunCSM's EVSM cascades, not three's shadow map), and nothing ever offered these
    //meshes to the cascades. TerrainSunCSM was already written expecting them — its caster-height
    //fallback and its array-material guard both name RouteMeshBuilder by hand — so this is the
    //end of the wire that was missing, not a new capability.
    //
    //It lives here, not in the director, because the group and the cast/no-cast split are both
    //ours: `castShadow` IS the kit-vs-strip distinction sync() encodes above (kit pieces set it,
    //the ground-hugging texture strip deliberately does not). Children only — the group is flat
    //by construction, so a deep traverse would just be a slower way to reach the same meshes.
    casters: function(director){
      var out = [], grp = director && director._routeMeshGroup;
      if(!grp) return out;
      for(var i = 0; i < grp.children.length; i++){
        var c = grp.children[i];
        if(c && c.isMesh && c.castShadow) out.push(c);
      }
      return out;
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
    },

    //Pure, so the index packing can be pinned from Node. This IS the function _bendProto calls.
    packIndicesByMaterial: _packIndicesByMaterial
  };
})();
