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
    //`y + surfaceOffsetM` at full weight everywhere inside the road width and skips bridge
    //spans entirely, so off a deck the carved ground IS that expression exactly, and on one
    //the base is the chord `y` — which is precisely what the branch below computes from live
    //heights. Reconstructing it beats sampling for real in a build, because getHeightAt
    //answers from the FINEST RESIDENT lod: routes get built once at load, when the fine
    //tiles under them have not streamed yet, and a road built off lod −3 sits visibly wrong
    //and never rebuilds. This answer is exact from the first frame and never moves.
    //
    //⚠ THIS EXPRESSION AND rasterizeCarve ARE ONE DECISION. They are the same identity read
    //from two ends — the carve writes the bed, this reads it back with no terrain to sample.
    //Change either alone and every road in every compiled build floats or sinks by the
    //difference. tests/test-paths/check-route-export.js pins them together.
    if(!groundAt){
      //_params has already migrated a legacy carveDepthM-only def to a signed offset, so
      //reading surfaceOffsetM here covers old saves too. The `|| 0` is for a hand-built
      //solve whose params never went through _params at all.
      var off = (solve.params && solve.params.surfaceOffsetM) || 0;
      //The end fade is part of the identity too. rasterizeCarve multiplies its whole delta by
      //endFade, so within endFadeM of an open route's ends the ground is progressively LESS
      //carved and finally untouched — while the roadbed is anchored to that same ground there.
      //Reconstructing `y + off` regardless would put the bed a full offset out at exactly the
      //ends, which is the one place the road is trying to disappear gracefully.
      var fadeAt = PS.endFade(solve);
      return function(at){
        var fr = PS.frameAt(solve, at);
        var wb = bridges.length ? bridgeW(at) : 0;
        var fw = fadeAt ? fadeAt(at) : 1;
        return fr.y + off * (1 - wb) * fw;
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

  //The strip's lateral profile: matched pairs of (offset from centerline, drop below the
  //road top). Two shapes, chosen by which way the surface sits relative to the ground.
  //
  //RECESSED (surfaceOffsetM <= 0, every route before the offset was signed): the historical
  //7-column lattice, unchanged byte for byte — road top across the width, skirt columns
  //0.4 m outboard buried STRIP_SKIRT + sink below it.
  //
  //RAISED (a road or sidewalk crowned above grade): the terrain's shoulder is a smoothstep
  //over shoulderM, which is a soft ramp — it cannot read as a kerb. So the MESH supplies the
  //kerb: two extra columns a few centimetres outboard of the road edge, dropped by the full
  //offset, make a near-vertical face from the road top down to the surrounding grade. The
  //skirt then buries below THAT (edge includes the offset), or it would float in the kerb.
  var KERB_FACE_M = 0.06;   //width of the vertical kerb face — small enough to read as sharp
  var KERB_MIN_M = 0.02;    //below this a "kerb" is degenerate; use the flat profile
  function _crossSection(solve, params, lift){
    var half = (params.widthM || 3) / 2;
    var sink = params.sinkM || 0;
    //solve.params has been through PathSolve._params, so a legacy carveDepthM-only route
    //arrives here already migrated to a signed offset.
    var off = (solve.params && solve.params.surfaceOffsetM) || 0;
    if(off <= KERB_MIN_M){
      var edge = STRIP_SKIRT + sink + lift;  //skirts reach the same burial depth regardless of lift
      return { lat:  [-half - 0.4, -half, -half / 2, 0, half / 2, half, half + 0.4],
               drop: [edge, 0, 0, 0, 0, 0, edge] };
    }
    var k = Math.min(KERB_FACE_M, half * 0.25);
    var edgeR = off + STRIP_SKIRT + sink + lift;
    return { lat:  [-half - 0.4, -half - k, -half, -half / 2, 0, half / 2, half, half + k, half + 0.4],
             drop: [edgeR, off, 0, 0, 0, 0, 0, off, edgeR] };
  }

  //The texture surface: a strip of quads down the route, riding the REAL ground (see
  //_groundSampler). The outermost columns drop STRIP_SKIRT + sink below it, burying the
  //edge — the Sink slider deepens the tuck on a strip (a zero-thickness surface sunk
  //bodily would just vanish; kit meshes have thickness and DO settle bodily).
  //UVs are (lateral/tiling, s/tiling): square texels that FOLLOW the curve.
  //`lift` rides above STRIP_LIFT by half the material's vertex-displacement amplitude —
  //the terrain's GPU relief is zero-mean around the macro surface getHeightAt reports,
  //so without the allowance it pokes through the strip in elliptical patches.
  //params.uvRot (0|90) swaps the UV axes for materials authored across instead of along.
  //`trims` are the arc-length intervals junctions swallow on this route ({s0, s1}, from
  //PathJunction.trims). The strip has to STOP at each one: the junction lays a cap over that
  //ground, and a ribbon that keeps running underneath it is the old two-roads-overlapping
  //problem with a lid on top — two coplanar surfaces carrying the same polygonOffset,
  //z-fighting, with each skirt slicing through the other road. Masking the paint and the carve
  //is not enough on its own; the GEOMETRY has to be trimmed too.
  //⚠ INTERVALS, not a centre and a radius: a junction reaches a different distance along each
  //way a road leaves it, and a symmetric trim either leaves ribbon under the cap on one side
  //or cuts a gap out of the road on the other.
  //`groundAtXZ` is the live world sampler (null in a build). It is used for ONE thing: the rows
  //that sit on a junction's edge, which are sampled per COLUMN instead of flat.
  //
  //Everywhere else a row is laid flat at its centreline height, and rightly so — rasterizeCarve
  //shapes the ground under a road the same way, so a road is a flat band by construction. A
  //JUNCTION is not: its surface is a plane warped to meet each arm, so it generally has some
  //slope across any given arm. Laid flat, the edge row's corners float or bury by (cross-slope
  //x half-width), and the cap — which meets the ribbon on those very vertices — inherits it.
  //Sampling the edge row per column makes ribbon, cap and ground agree at the same points.
  function _buildStrip(solve, params, tilingM, groundAtS, lift, trims, groundAtXZ){
    var PS = ALand.runtime.terrain.PathSolve;
    var half = (params.widthM || 3) / 2;
    var sink = params.sinkM || 0;
    //On a LOOP the repeat length is quantized so the pattern divides the perimeter exactly
    //and meets itself at the seam (PathSolve.tilingFor); on an open route this is the
    //material's own tiling, unchanged.
    var til = PS.tilingFor(solve, tilingM);
    var rot = params.uvRot === 90;
    var fadeAt = PS.endFade(solve);
    var xs = _crossSection(solve, params, lift);
    var lat = xs.lat, drop = xs.drop;
    var cols = lat.length;
    //Row count: on a loop, a whole number of rows PER REPEAT, so the final row lands exactly
    //on s = length (= a whole number of repeats) rather than a fraction of a step past the
    //last one — the geometry has to close where the UVs do.
    var nRows;
    if(solve.closed && solve.length > 0){
      var reps = Math.max(1, Math.round(solve.length / til));
      var perRep = Math.max(1, Math.ceil((solve.length / reps) / STRIP_STEP));
      nRows = reps * perRep + 1;
    } else {
      nRows = Math.max(2, Math.ceil(solve.length / STRIP_STEP) + 1);
    }
    //Even spacing on a loop (the seam has to land exactly on the last row); the historical
    //fixed STRIP_STEP with a clamped final row on an open one, so existing roads rebuild
    //vertex-for-vertex identically.
    var rowStep = (solve.closed && nRows > 1) ? solve.length / (nRows - 1) : STRIP_STEP;

    //Row positions. Normally just the even walk, but each junction inserts its two
    //BOUNDARY positions as exact rows — so the strip ends precisely where the cap's rim
    //begins instead of at whichever row happened to fall nearest, which would leave a gap of
    //up to a whole step between road and cap.
    var ats = [], r;
    for(r = 0; r < nRows; r++) ats.push(Math.min(solve.length, r * rowStep));
    var dl = trims || [], edgeAt = [];
    for(var d = 0; d < dl.length; d++){
      var lo = dl[d].s0, hi = dl[d].s1;
      if(lo > 0 && lo < solve.length){ ats.push(lo); edgeAt.push(lo); }
      if(hi > 0 && hi < solve.length){ ats.push(hi); edgeAt.push(hi); }
    }
    function _isEdge(at){
      for(var e = 0; e < edgeAt.length; e++) if(Math.abs(at - edgeAt[e]) < 1e-4) return true;
      return false;
    }
    if(dl.length){
      ats.sort(function(p, q){ return p - q; });
      var dedup = [ats[0]];
      for(r = 1; r < ats.length; r++) if(ats[r] - dedup[dedup.length - 1] > 1e-4) dedup.push(ats[r]);
      ats = dedup;
    }
    nRows = ats.length;

    var posA = new Float32Array(nRows * cols * 3);
    var uvA = new Float32Array(nRows * cols * 2);
    var o3 = 0, o2 = 0;
    for(r = 0; r < nRows; r++){
      var at = ats[r];
      var f = PS.frameAt(solve, at);
      var y = groundAtS(at) + STRIP_LIFT + lift;
      //END FADE. Near an open route's ends the surface DIVES under the terrain, so the road
      //runs out beneath the grass instead of stopping on a blunt full-width cross-section.
      //Geometry, not alpha: the strip has none by design (its edges are buried, which is the
      //same trick one axis over), and the terrain occluding it is free. The paint and the
      //carve fade over exactly the same distance through PathSolve.endFade, so the cobbles
      //thin out as the surface sinks rather than sliding under a rectangle of paint.
      if(fadeAt){
        var fw = fadeAt(at);
        if(fw < 1) y -= (1 - fw) * (STRIP_SKIRT + sink);
      }
      //A junction's edge row follows the junction's own surface across the road (see above);
      //every other row is flat at its centreline, byte for byte as before.
      var perCol = groundAtXZ && dl.length && _isEdge(at);
      for(var c = 0; c < cols; c++){
        var vx = f.x + f.rightX * lat[c], vz = f.z + f.rightZ * lat[c];
        posA[o3]     = vx;
        posA[o3 + 1] = (perCol ? groundAtXZ(vx, vz) + STRIP_LIFT + lift : y) - drop[c];
        posA[o3 + 2] = vz;
        o3 += 3;
        if(rot){ uvA[o2] = at / til; uvA[o2 + 1] = lat[c] / til; }
        else   { uvA[o2] = lat[c] / til; uvA[o2 + 1] = at / til; }
        o2 += 2;
      }
    }
    //Which row-to-row spans survive: a span is dropped when its MIDPOINT falls inside a
    //junction's interval. Testing the midpoint rather than either end is what makes the boundary
    //rows above belong to the road on their own side — the span from the boundary outward is
    //kept, the span from the boundary inward is dropped, and the two meet exactly at the rim.
    var live = [], liveCount = 0;
    for(r = 0; r < nRows - 1; r++){
      var mid = (ats[r] + ats[r + 1]) / 2, ok = 1;
      for(d = 0; d < dl.length; d++) if(mid > dl[d].s0 && mid < dl[d].s1) { ok = 0; break; }
      live.push(ok); liveCount += ok;
    }
    if(!liveCount) return null;                 //entirely swallowed by a junction

    var quads = liveCount * (cols - 1);
    var idxA = new (nRows * cols > 65535 ? Uint32Array : Uint16Array)(quads * 6);
    var oi = 0;
    for(var rr = 0; rr < nRows - 1; rr++){
      if(!live[rr]) continue;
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

  //THE JUNCTION CAP: the piece of road where two or more of them meet.
  //
  //Its boundary vertices ARE the arms' trimmed cross-section corners (PathJunction.capOutline
  //returns exactly those), so the cap meets each ribbon on that ribbon's own vertices. That is
  //what makes it watertight — no alpha to feather, and no coplanar overlap to z-fight, which
  //is precisely what two crossing ribbons used to do to each other (both carrying the same
  //polygonOffset, neither yielding).
  //
  //A triangle fan from the centre. The outline is already sorted by bearing about that centre,
  //so the fan is well-formed for any junction whose arms leave in distinct directions — which
  //is every junction that is not degenerate.
  //
  //UVs are PLANAR WORLD XZ over the tiling, not arc length. An arm's UVs run along its own
  //centerline and there is no single arc length through a confluence — three arms arrive with
  //three different ideas of "along". Projecting flat means the cap's pattern is continuous
  //with the ground it sits on and every arm keeps unbroken tiling right up to the boundary,
  //which is the whole reason a junction gets its own patch instead of bending someone's UVs
  //through the turn. Real junctions are a patch of differently-worn surface anyway.
  //Split out from _buildCap so the arrays — and in particular the TRIANGLE WINDING — can be
  //driven from Node without THREE. Winding is not a detail here: the fan lies flat in the XZ
  //plane, so getting it backwards does not look subtly wrong, it makes every junction an
  //invisible hole (back faces are culled, and you would be looking at the underside of a
  //horizontal disc from above). That is a browser-only symptom with a one-line cause, which
  //is exactly the kind worth pinning in a test instead of finding by eye.
  //THE JUNCTION CAP's arrays. Pure and THREE-free so the winding, the UVs and the skirt can
  //all be driven from Node.
  //
  //Three things it has to get right, each of which was wrong on its own first:
  //
  //1. IT RIDES THE REAL GROUND, exactly as the ribbons do. A strip sits at
  //   `groundAt(x,z) + lift`, where groundAt is the live carved terrain; the cap was built
  //   from the SOLVE instead (`junction.y + offset + lift`). Those two agree only when the
  //   carve has landed perfectly, and when they disagree the cap sinks under the roads it is
  //   supposed to join — you get three ribbon ends around a hole. Same sampler, same answer,
  //   no divergence possible. With no sampler (a compiled build) it falls back to the solve,
  //   which is the identity _baseSampler uses for exactly the same reason.
  //
  //2. IT HAS A SKIRT. Every ribbon buries its edge by bending its outer columns down; the cap
  //   had no such ring, so its outer boundary between the arms was a raw open edge you could
  //   see under and through. The skirt is a second ring pushed radially outward and dropped,
  //   which is the strip's trick one axis around.
  //
  //3. ITS UVs CONTINUE THE DOMINANT ARM. World-planar UVs kept every arm's own tiling intact
  //   but left the cap's pattern in a different orientation from all of them, so the texture
  //   visibly stopped mixing at the boundary. Taking the widest arm's frame instead — lateral
  //   across, arc length along, the strip's own convention — runs THAT road's courses straight
  //   through the junction unbroken, and the side roads butt into them at an angle. Which is
  //   what a real cobbled junction does.
  //
  //  opts = { groundAt(x,z)|null, lift, surfaceOffsetM, sinkM, tilingM, uvRot, frame }
  function _capArrays(junction, outline, opts){
    var nOut = outline.length;
    if(nOut < 3) return null;
    opts = opts || {};
    var til = opts.tilingM > 0 ? opts.tilingM : 8;
    var lift = opts.lift || 0;
    var sink = opts.sinkM || 0;
    var off = opts.surfaceOffsetM || 0;
    var groundAt = opts.groundAt || null;
    var fr = opts.frame || null;
    var rot = opts.uvRot === 90;
    var skirt = STRIP_SKIRT + sink + lift;

    //Surface height at a world point: the live carved ground where we have it, else the
    //solve's own reconstruction of it.
    function surfaceY(x, z, solveY){
      return (groundAt ? groundAt(x, z) : (solveY + off)) + STRIP_LIFT + lift;
    }
    //UVs in the dominant arm's frame, so its pattern runs unbroken through the cap. Falls back
    //to a world-planar projection when there is no frame to borrow.
    function uvAt(x, z, o2, uvA){
      var u, v;
      if(fr){
        var dx = x - fr.x, dz = z - fr.z;
        u = (dx * fr.rightX + dz * fr.rightZ) / til;
        v = (fr.s + dx * fr.tanX + dz * fr.tanZ) / til;
      } else { u = x / til; v = z / til; }
      if(rot){ uvA[o2] = v; uvA[o2 + 1] = u; } else { uvA[o2] = u; uvA[o2 + 1] = v; }
    }

    //RINGS, not a bare fan. A hub joined straight to the rim is a set of long flat triangles,
    //and a junction is rarely flat: the ground between the centre and the arms rises or falls,
    //and a chord across it puts the cap UNDER the terrain in the middle — the ground pokes
    //through and the crossing reads as a hole. It only became obvious once miter radii made
    //junctions large. Intermediate rings each sample the ground for themselves, so the cap
    //follows the terrain the way the ribbons do. Scaled to the junction: a small crossing
    //needs almost none, a long shallow merge needs several.
    //Rings scale with how far the cap reaches, and are what let the cap FOLLOW the terrain
    //instead of chording across it. Spaced to match the RIM's own vertex spacing (the mouths
    //carry a column every half-width/2), so the ring bands come out as roughly square quads
    //rather than as slivers stretched one way or the other.
    //── RINGS THAT KEEP THEIR SPACING ──
    //
    //The rim carries a vertex for every column of every arm's mouth plus the gap fill — twenty
    //of them on an ordinary crossroads. Running all twenty inward to a single hub, as
    //concentric copies of the rim, crowds them: at a third of the radius they are a third as
    //far apart, so the innermost band is a fan of 5 cm slivers around one point while the
    //radial step is still 60 cm. Sliver triangles each sample the warped junction surface for
    //themselves, and the shading breaks up into facets — a junction that reads as a crumpled
    //mess even though every vertex is exactly on the ground.
    //
    //So each ring carries vertices in proportion to its OWN radius, which keeps the arc spacing
    //roughly equal to the radial spacing all the way in, and consecutive rings are stitched by
    //walking both around together. The rim keeps every boundary vertex exactly — that is what
    //makes the cap watertight against the ribbons — and only the interior thins out.
    var rings = Math.max(2, Math.min(8, Math.ceil((junction.footprintM || junction.radiusM || 4) / 1.0)));
    var i, rg, j2;

    //Vertex count per ring: proportional to the radius, never below a triangle's worth, and
    //exactly the boundary at the rim.
    //⚠ DECIMATE ONLY WELL INSIDE. Thinning a ring smooths the boundary it is a copy of, and a
    //junction's boundary can have a sharp radial NOTCH — one arm reaching much further than its
    //neighbours leaves a dip of 3.4 m between spikes of 4.4 and 5.8. A ring at five-sixths of
    //the radius that has smoothed that notch away sits FURTHER OUT than the rim vertex in the
    //dip, and the band between them folds. Deep inside there is no such risk (half of even the
    //longest spike clears the shortest dip) and it is exactly where the crowding is, so that is
    //where the thinning is spent.
    var DECIMATE_BELOW = 0.5;
    var counts = [], starts = [], bears = [], nV = 1;
    for(rg = 1; rg <= rings; rg++){
      //⚠ NOT `fr` — `var` is function-scoped, and `fr` is the UV FRAME twenty lines up. Naming
      //the ring fraction that overwrote it with a number before a single vertex was placed, and
      //every UV on the cap came out NaN. (Caught by the hub-UV assertion, which is the whole
      //reason that check names an exact value instead of merely checking the tiling.)
      var ringFrac = rg / rings;
      var cnt = (ringFrac > DECIMATE_BELOW) ? nOut
              : Math.max(3, Math.min(nOut, Math.round(nOut * ringFrac)));
      counts.push(cnt); starts.push(nV); nV += cnt;
    }
    var skirtBase = nV; nV += nOut;

    var posA = new Float32Array(nV * 3);
    var uvA = new Float32Array(nV * 2);

    posA[0] = junction.x; posA[1] = surfaceY(junction.x, junction.z, junction.y); posA[2] = junction.z;
    uvAt(junction.x, junction.z, 0, uvA);

    //A point on the boundary at fractional index `t`, so a thinned ring can carry a different
    //number of vertices from the rim.
    //
    //⚠ INTERPOLATED, NOT A SUBSET OF THE BOUNDARY'S VERTICES. Taking every k-th vertex is
    //tempting — the bearings would then line up exactly with the ring outside and the band
    //would stitch into clean fans, which is worth about 20:1 of aspect ratio on one junction in
    //twenty. But a subset SKIPS vertices, and the ones it skips are exactly where a notch is:
    //the ring then cuts the corner and, where the smoothing error beats the radial gap to the
    //ring outside it, ends up on the wrong side and folds. Following the chord cannot do that.
    //A splinter is a blemish; a fold is a hole.
    function bAt(t){
      var n0 = Math.floor(t) % nOut, n1 = (n0 + 1) % nOut, ft = t - Math.floor(t);
      var A = outline[n0], B = outline[n1];
      return { x: A.x + (B.x - A.x) * ft, z: A.z + (B.z - A.z) * ft,
               y: (A.y != null ? A.y : junction.y) +
                  ((B.y != null ? B.y : junction.y) - (A.y != null ? A.y : junction.y)) * ft };
    }

    for(rg = 1; rg <= rings; rg++){
      var f = rg / rings, m = counts[rg - 1], base = starts[rg - 1], rb = [];
      for(i = 0; i < m; i++){
        var px, pz, y;
        if(rg === rings){
          var p = outline[i];
          px = p.x; pz = p.z;
          //THE RIM SAMPLES WHERE THE RIBBON SAMPLES. With a live ground that is this vertex's
          //own position: the junction's surface is warped, not flat across an arm, and
          //_buildStrip samples its junction-edge rows per column for exactly this reason. Both
          //therefore ask the same question at the same point and share an edge.
          //
          //With NO sampler (a compiled build, which reconstructs the bed from the solve rather
          //than sampling a heightfield that has not streamed in yet) there is no warp to
          //follow: the reconstruction is flat across, so the arm's CENTRELINE height at the
          //trim is the right answer and the ribbon's own reconstruction gives the same one.
          y = groundAt ? surfaceY(p.x, p.z, p.y != null ? p.y : junction.y)
                       : surfaceY(p.cx != null ? p.cx : p.x, p.cz != null ? p.cz : p.z,
                                  p.y != null ? p.y : junction.y);
        } else {
          var b = bAt(i * nOut / m);
          px = junction.x + (b.x - junction.x) * f;
          pz = junction.z + (b.z - junction.z) * f;
          y = surfaceY(px, pz, junction.y + (b.y - junction.y) * f);
        }
        var vi = base + i;
        posA[vi * 3] = px; posA[vi * 3 + 1] = y; posA[vi * 3 + 2] = pz;
        uvAt(px, pz, vi * 2, uvA);
        rb.push(Math.atan2(pz - junction.z, px - junction.x));
      }
      bears.push(rb);
    }

    //Skirt ring, hung off the rim.
    var rimBase = starts[rings - 1];
    for(i = 0; i < nOut; i++){
      var rp = rimBase + i;
      var rx = posA[rp * 3], ry = posA[rp * 3 + 1], rz = posA[rp * 3 + 2];
      var ox = rx - junction.x, oz = rz - junction.z;
      var ol = Math.sqrt(ox * ox + oz * oz) || 1;
      var sx = rx + (ox / ol) * 0.4, sz = rz + (oz / ol) * 0.4;
      var si = skirtBase + i;
      posA[si * 3] = sx; posA[si * 3 + 1] = ry - skirt; posA[si * 3 + 2] = sz;
      uvAt(sx, sz, si * 2, uvA);
    }

    //Which boundary segments get a skirt: the OPEN sides only. A segment whose two ends belong
    //to the same arm is that arm's MOUTH — the road carries on through there, and hanging a
    //buried lip across it would wall off the very opening the cap exists to serve (and fight
    //the ribbon's own skirt for the same pixels). The gaps BETWEEN arms are the sides that face
    //bare terrain, and those are the ones that need burying.
    var band = [], nBand = 0;
    for(i = 0; i < nOut; i++){
      j2 = (i + 1) % nOut;
      //capOutline says so directly (`edgeOpen`), because it is the only place that knows: a
      //corner FUSED between two overlapping arms belongs to both mouths at once, and no
      //per-vertex key can express that — keyed on armKey alone, both of those mouths read as
      //open and got skirted shut. The key rule stays as the fallback for an outline built by an
      //older caller: keyed on the ARM, not the route, since a road passing through contributes
      //two arms with the same pathId and the side between them is open ground.
      var open;
      if(outline[i].edgeOpen != null) open = !!outline[i].edgeOpen;
      else {
        var ka = outline[i].armKey || outline[i].pathId;
        var kb = outline[j2].armKey || outline[j2].pathId;
        open = !(ka && ka === kb);
      }
      band.push(open); if(open) nBand++;
    }

    var nTri = counts[0];                          //the hub fan
    for(rg = 1; rg < rings; rg++) nTri += counts[rg - 1] + counts[rg];
    nTri += nBand * 2;
    var idxA = new (nV > 65535 ? Uint32Array : Uint16Array)(nTri * 3);
    var oi = 0;

    //Centre fan: hub to the innermost ring. (hub, next, current) — the outline is sorted by
    //increasing bearing, and (hub, P_a, P_b) for a < b has normal (0, sin(a-b), 0), which
    //points DOWN.
    var m0 = counts[0], b0i = starts[0];
    for(i = 0; i < m0; i++){
      j2 = (i + 1) % m0;
      idxA[oi++] = 0; idxA[oi++] = b0i + j2; idxA[oi++] = b0i + i;
    }

    //Bands between successive rings. The two rings may carry different vertex counts, so walk
    //them together and advance whichever is behind — the general form of the quad band, and it
    //degenerates to exactly that when the counts match.
    //⚠ WINDING, for the fourth time on this mesh: every triangle is wound outward-from-the-hub,
    //next-vertex-first. Backface culling makes the wrong winding invisible in the buffers and
    //an obvious hole on screen.
    //⚠ WALKED BY BEARING, NOT BY INDEX. Pairing the two rings by their position in the list
    //assumes both are sampled evenly, and they are not: the rim carries the boundary's own
    //vertices, whose radii can double from one to the next (a road that stops short leaves the
    //region much longer down its own arm than across it). Pair those by index and an inner
    //vertex can end up further out than the rim vertex it is joined to — a triangle folded
    //back through the cap. Both rings are monotone in bearing about the same centre and the
    //inner one is a radial shrink of the outer, so pairing by bearing cannot invert.
    for(rg = 1; rg < rings; rg++){
      var mA = counts[rg - 1], aB = starts[rg - 1], bA = bears[rg - 1];
      var mB = counts[rg], bB = starts[rg], bBr = bears[rg];
      var nextA = function(k){ return k + 1 < mA ? bA[k + 1] : bA[0] + 2 * Math.PI; };
      var nextB = function(k){ return k + 1 < mB ? bBr[k + 1] : bBr[0] + 2 * Math.PI; };
      //Does this triple come out facing the sky? Two monotone rings, one strictly inside the
      //other, always admit a valid strip — so where the bearing rule would fold a triangle
      //(which it can, exactly where the boundary radius jumps between neighbours: a road that
      //stops short leaves the region nearly twice as long down its own arm as across it), the
      //OTHER advance is the right one. Cheaper to ask than to reason about, and it cannot be
      //wrong: a fold here is a triangle of cap facing the ground.
      var upXZ = function(i0, i1, i2){
        var ax = posA[i0 * 3], az = posA[i0 * 3 + 2];
        return (posA[i1 * 3 + 2] - az) * (posA[i2 * 3] - ax) -
               (posA[i1 * 3] - ax) * (posA[i2 * 3 + 2] - az) > 0;
      };
      var ia = 0, ib = 0;
      while(ia < mA || ib < mB){
        var na = ia < mA ? nextA(ia) : Infinity, nb = ib < mB ? nextB(ib) : Infinity;
        var takeA = (ib >= mB) || (ia < mA && na <= nb);
        if(ia < mA && ib < mB){
          var okA = upXZ(aB + (ia % mA), aB + ((ia + 1) % mA), bB + (ib % mB));
          var okB = upXZ(aB + (ia % mA), bB + ((ib + 1) % mB), bB + (ib % mB));
          if(takeA && !okA && okB) takeA = false;
          else if(!takeA && !okB && okA) takeA = true;
        }
        if(takeA){
          idxA[oi++] = aB + (ia % mA); idxA[oi++] = aB + ((ia + 1) % mA); idxA[oi++] = bB + (ib % mB);
          ia++;
        } else {
          idxA[oi++] = aB + (ia % mA); idxA[oi++] = bB + ((ib + 1) % mB); idxA[oi++] = bB + (ib % mB);
          ib++;
        }
      }
    }

    for(i = 0; i < nOut; i++){
      if(!band[i]) continue;
      j2 = (i + 1) % nOut;
      var r0 = rimBase + i, r1 = rimBase + j2, k0 = skirtBase + i, k1 = skirtBase + j2;
      //(rim, rim, skirt) — NOT (rim, skirt, rim). With the outline in increasing-bearing order
      //the latter faces INWARD and is culled from outside, which is why the skirt was there in
      //the buffers and invisible on screen. Same trap the cap fan fell into.
      idxA[oi++] = r0; idxA[oi++] = r1; idxA[oi++] = k0;
      idxA[oi++] = r1; idxA[oi++] = k1; idxA[oi++] = k0;
    }
    return { pos: posA, uv: uvA, idx: idxA };
  }

  function _buildCap(junction, outline, opts){
    var A = _capArrays(junction, outline, opts);
    if(!A) return null;
    var posA = A.pos, uvA = A.uv, idxA = A.idx;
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
      //Junctions, and the solves to trim against. Resolved by the caller (which knows the
      //whole world) and handed in, so this stays a builder rather than a second place that
      //decides where roads meet.
      var junctions = (ctx && ctx.junctions) || null;
      var PJ0 = ALand.runtime.terrain && ALand.runtime.terrain.PathJunction;
      var PS0 = ALand.runtime.terrain.PathSolve;
      var solveById = {};
      for(var q = 0; q < (routes || []).length; q++){
        if(routes[q] && routes[q].solve) solveById[routes[q].pathId] = routes[q].solve;
      }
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
          var sgeo = _buildStrip(route.solve, route.params || {}, route.surface._tilingM || 8,
                                 groundAtS, dispLift,
                                 PJ0 ? PJ0.trims(route.pathId, junctions || []) : null,
                                 groundAt);
          if(!sgeo) continue;                   //the whole run is swallowed by a junction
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

      //── junction caps ── one per junction, after every ribbon, because a cap is built from
      //the arms' trimmed edges and needs them all resolved first. Material comes from the
      //WIDEST arm: where a lane meets a highway the junction is part of the highway, and
      //taking the biggest road's surface is both the right look and a stable choice that does
      //not flicker as arms are edited.
      //PathJunction is optional, like everything else here: an embedder loading a partial
      //runtime, or a build made before junctions existed, gets its ribbons and no caps rather
      //than a throw.
      var PJ = ALand.runtime.terrain && ALand.runtime.terrain.PathJunction;
      for(var jc = 0; PJ && jc < (junctions || []).length; jc++){
        var jn = junctions[jc];
        if(!jn || !jn.arms) continue;
        var outline = PJ.capOutline(jn, solveById);
        if(!outline) continue;
        var widest = null;
        for(var wa = 0; wa < jn.arms.length; wa++){
          if(!widest || jn.arms[wa].halfW > widest.halfW) widest = jn.arms[wa];
        }
        var owner = null;
        for(var ro = 0; ro < routes.length; ro++){
          if(widest && routes[ro].pathId === widest.pathId){ owner = routes[ro]; break; }
        }
        if(!owner || !owner.surface) continue;      //a mesh-only or unmaterialled junction lays no cap
        //The dominant arm's frame AT the junction: the cap borrows its UV axes so that road's
        //courses run unbroken through the middle instead of the cap sitting in its own
        //unrelated orientation.
        var oSolve = owner.solve;
        var oFrame = PS0.frameAt(oSolve, widest.s);
        var cgeo = _buildCap(jn, outline, {
          groundAt: groundAt,                    //the SAME sampler the ribbons ride
          lift: (owner.surface._dispM != null ? owner.surface._dispM : 0.15) * 0.5,
          surfaceOffsetM: (oSolve.params && oSolve.params.surfaceOffsetM) || 0,
          sinkM: (owner.params && owner.params.sinkM) || 0,
          tilingM: PS0.tilingFor(oSolve, owner.surface._tilingM || 8),
          uvRot: (owner.params && owner.params.uvRot) === 90 ? 90 : 0,
          frame: { x: oFrame.x, z: oFrame.z, s: widest.s,
                   rightX: oFrame.rightX, rightZ: oFrame.rightZ,
                   tanX: oFrame.tanX, tanZ: oFrame.tanZ }
        });
        if(!cgeo) continue;
        var cmesh = new THREE.Mesh(cgeo, owner.surface);
        cmesh.receiveShadow = true;      //not a caster, for the same reason the strip is not
        cmesh.userData = { junctionId: jn.id, routeSurface: 'cap' };
        grp.add(cmesh);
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

    //HOW FAR A ROAD'S SURFACE IS DRAWN ABOVE ITS ROADBED. ⚠ ONE DEFINITION, TWO READERS: the
    //strip and cap lay their vertices at `bed + this`, and the navmesh reports `bed + this` as
    //the height you stand at. They were not one definition, and the difference was the bug:
    //a 0.45 relief material lifts the road 0.245 m, the avatar walked the macro heightfield
    //underneath it, and stood buried to the knee in a road that looked perfectly solid.
    //
    //The lift is not decoration. The terrain's GPU relief is zero-mean about the macro surface
    //getHeightAt reports, so a strip laid exactly on that surface has the ground's own bumps
    //coming through it in elliptical patches. Half the amplitude clears them.
    surfaceLiftFor: function(material){
      var disp = (material && material._dispM != null) ? material._dispM : 0.15;
      return STRIP_LIFT + disp * 0.5;
    },

    //Pure, so the index packing can be pinned from Node. This IS the function _bendProto calls.
    packIndicesByMaterial: _packIndicesByMaterial,

    //Also pure (no THREE), and exported for the same reason: with groundAt null this is the
    //compiled-build bed reconstruction, one half of an identity whose other half lives in
    //PathSolve.rasterizeCarve. check-route-export drives BOTH from Node and asserts they
    //agree — the only test that fails when just one of them changes.
    baseSamplerForTest: _baseSampler,

    //Pure too (no THREE): the strip's lateral profile. Exported so the kerb a raised route
    //grows — and the byte-for-byte preservation of the sunken profile — can be pinned.
    crossSectionForTest: _crossSection,

    //The junction cap's raw arrays (positions, UVs, indices), pure and THREE-free — so the
    //fan's winding and its planar UVs can be pinned from Node.
    capArraysForTest: _capArrays,
    buildCapForTest: _buildCap,

    //The texture strip itself, so the junction TRIM can be pinned on real geometry rather
    //than on a restatement of the rule.
    buildStripForTest: _buildStrip
  };
})();
