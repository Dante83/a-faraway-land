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
  var KIT_SINK_MAX_FRAC = 0.4; //a kit piece sinks at most this share of its own thickness

  //How far the ribbon buries itself: its outer columns drop this far into the dirt, and at an
  //open route's END the whole surface tucks to the same depth so the road runs out under the
  //grass. Module-level because _buildStrip needs it before the public object below exists;
  //exported as RouteMeshBuilder.endDiveFor so the navmesh can dive with the mesh.
  function _endDiveFor(params){ return STRIP_SKIRT + ((params && params.sinkM) || 0); }
  //How far past the ground a lip may reach when the ground has fallen away under it. A skirt is
  //there to be BURIED, and a fixed drop only buries it where the ground is roughly level with the
  //surface it hangs from — on an embankment, a raised road, or a junction on a crest, the ground
  //drops faster than 0.45 m and the lip ends in mid-air with daylight under the road. So the
  //skirt reaches for the real ground as well as dropping its fixed amount, and takes whichever is
  //lower. Capped, because beyond a few metres the road is on a structure and no lip is going to
  //hide that — it wants an embankment or a bridge, and a 40 m curtain of road texture hanging off
  //a clifftop is not an improvement on a visible edge.
  var SKIRT_REACH_M = 3.0;

  //The Y a buried lip should sit at, given the surface it hangs from and (where we can sample it)
  //the ground beneath it. `burial` is how far under the ground it has to get to stay hidden —
  //the same draw-lift the surface rides ABOVE the ground, because that is exactly the terrain
  //relief excursion that could otherwise expose it.
  function _skirtY(surfaceY, fixedDrop, groundY, burial){
    var y = surfaceY - fixedDrop;
    if(groundY != null){
      var under = groundY - burial;
      if(under < y) y = under;
    }
    var floor = surfaceY - fixedDrop - SKIRT_REACH_M;
    return y < floor ? floor : y;
  }

  //EDGE BLEND defaults and the ground a BUILD blends toward. A build has no live ground at load
  //(see RouteScene: a coarse lod must never decide a road's geometry), so compile samples the
  //lod-0 ground across each blended route's EDGE BANDS only — the falloff either side of the
  //kit's flanks, not the whole hillside — every EDGE_PROFILE_DS metres of arc, and ships it in
  //centimetres relative to the bed (`frameAt(s).y`): small integers, a few thousand per route.
  var EDGE_BLEND_DEFAULT_M = 0.6, EDGE_PROFILE_DS = 2;
  var EDGE_PROFILE_GAP_M = 0.45;   //wider than compile's 0.2 m lateral step = a gap between bands
  //prof = { ds, offs:[lateral m, ascending], h:[cm, row-major by station then offset; null =
  //no ground], n:stations }. Returns fn(at, lat) → world ground, or NaN outside the bands.
  function _edgeProfileSampler(prof, solve){
    var PS = ALand.runtime.terrain.PathSolve;
    var offs = prof.offs, m = offs.length, ds = prof.ds || EDGE_PROFILE_DS, n = prof.n | 0, h = prof.h;
    var L = solve.length;
    function cell(k, j){ var v = h[k * m + j]; return (v == null) ? NaN : v / 100; }
    return function(at, lat){
      if(!(m > 1) || !(n > 1) || lat < offs[0] || lat > offs[m - 1]) return NaN;
      var j = 0; while(j < m - 2 && offs[j + 1] < lat) j++;
      //The two flank bands are shipped, not the road between them: never bridge the gap.
      if(offs[j + 1] - offs[j] > EDGE_PROFILE_GAP_M) return NaN;
      var tj = (lat - offs[j]) / ((offs[j + 1] - offs[j]) || 1);
      if(solve.closed && L > 0){ at = at % L; if(at < 0) at += L; }
      var fk = at / ds, k = Math.floor(fk);
      if(k < 0){ k = 0; fk = 0; } if(k > n - 2){ k = n - 2; fk = n - 1; }
      var tk = fk - k;
      var a = cell(k, j) * (1 - tj) + cell(k, j + 1) * tj;
      var b = cell(k + 1, j) * (1 - tj) + cell(k + 1, j + 1) * tj;
      var rel = a * (1 - tk) + b * tk;
      return rel === rel ? PS.frameAt(solve, at).y + rel : NaN;
    };
  }

  //An asset's uploaded COLLISION mesh as bendable prototypes: the same up-axis correction and baked
  //world matrices as _protosFor gives the render mesh, so the two share one frame (and one minY).
  //FITTED TO THE DRAWN PIECE. A collision mesh made at another scale than the model (other units, a
  //separate export) was bent at its own size: a visitor stood a metre over the rails. Its bounds are
  //compared with the drawn piece's in the same frame: the median of the three extent ratios is the
  //scale it is off by; within 10% it is taken as authored (a collider for the deck alone - the same
  //width and length, just thinner - is NOT rescaled), else it is scaled to the piece about the
  //model's origin, and if it then still misses the piece entirely it is moved onto it (bottoms and
  //plan centres together). asset._routeColliderFit says what was done (and the console, once).
  function _colliderFit(asset, protos){
    var e = _protosFor(asset), lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity], v = new THREE.Vector3();
    for(var q = 0; q < protos.length; q++){
      var pos = protos[q].geometry.getAttribute('position');
      for(var i = 0; i < pos.count; i++){
        v.fromBufferAttribute(pos, i).applyMatrix4(protos[q].cl);
        if(v.x < lo[0]) lo[0] = v.x; if(v.y < lo[1]) lo[1] = v.y; if(v.z < lo[2]) lo[2] = v.z;
        if(v.x > hi[0]) hi[0] = v.x; if(v.y > hi[1]) hi[1] = v.y; if(v.z > hi[2]) hi[2] = v.z;
      }
    }
    if(!(lo[0] <= hi[0])) return null;
    var ext = [e.maxX - e.minX, e.maxY - e.minY, e.maxZ - e.minZ], cext = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
    var ratios = [];
    for(var k = 0; k < 3; k++){ if(ext[k] > 1e-6 && cext[k] > 1e-6) ratios.push(ext[k] / cext[k]); }
    if(!ratios.length) return null;
    ratios.sort(function(a, b){ return a - b; });
    var sc = ratios[Math.floor(ratios.length / 2)];
    if(Math.abs(sc - 1) < 0.1) sc = 1;
    var F = new THREE.Matrix4().makeScale(sc, sc, sc), moved = false;
    var slo = [lo[0] * sc, lo[1] * sc, lo[2] * sc], shi = [hi[0] * sc, hi[1] * sc, hi[2] * sc];
    var overlaps = shi[0] > e.minX && slo[0] < e.maxX && shi[1] > e.minY && slo[1] < e.maxY && shi[2] > e.minZ && slo[2] < e.maxZ;
    if(!overlaps){
      F.premultiply(new THREE.Matrix4().makeTranslation((e.minX + e.maxX) / 2 - (slo[0] + shi[0]) / 2, e.minY - slo[1], (e.minZ + e.maxZ) / 2 - (slo[2] + shi[2]) / 2));
      moved = true;
    }
    return { scale: sc, moved: moved, matrix: (sc !== 1 || moved) ? F : null };
  }
  function _colliderProtosFor(asset){
    var cs = asset._colliderScene;
    if(!cs) return null;
    if(asset._routeColliderProtos && asset._routeColliderProtos.scene === cs && asset._routeColliderProtos.cfgScale === ((asset.config && asset.config.scale) || 1)) return asset._routeColliderProtos.protos;
    var correction = new THREE.Quaternion();
    if(asset.config && asset.config.upAxis === 'z') correction.setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2);
    var cMat = new THREE.Matrix4().makeRotationFromQuaternion(correction), protos = [];
    if(cs.updateMatrixWorld) cs.updateMatrixWorld(true);
    cs.traverse(function(o){
      if(o.isMesh && o.geometry && o.geometry.getAttribute && o.geometry.getAttribute('position')){
        protos.push({ geometry: o.geometry, material: o.material, cl: cMat.clone().multiply(o.matrixWorld) });
      }
    });
    var fit = _colliderFit(asset, protos);
    if(fit && fit.matrix){
      protos.forEach(function(p){ p.cl = fit.matrix.clone().multiply(p.cl); });
      if(typeof console !== 'undefined'){
        console.info('[a-land] ' + (asset.name || asset.id) + ': its collision mesh is ' + (1 / fit.scale).toFixed(2) + 'x the drawn model' +
          (fit.moved ? ' and does not overlap it' : '') + '; on routes it is fitted to the drawn piece (scale ' + fit.scale.toFixed(3) + (fit.moved ? ', moved onto it' : '') + ').');
      }
    }
    asset._routeColliderFit = fit;
    asset._routeColliderProtos = { scene: cs, protos: protos, cfgScale: (asset.config && asset.config.scale) || 1 };
    return protos;
  }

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
    var protos = [], minY = 0, maxY = 0, minX = 0, maxX = 0, minZ = 0, maxZ = 0;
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
        minY = Infinity; maxY = -Infinity; minX = Infinity; maxX = -Infinity; minZ = Infinity; maxZ = -Infinity;
        for(var c = 0; c < 8; c++){
          pts[c].applyQuaternion(correction);
          if(pts[c].y < minY) minY = pts[c].y;
          if(pts[c].y > maxY) maxY = pts[c].y;
          if(pts[c].x < minX) minX = pts[c].x;
          if(pts[c].x > maxX) maxX = pts[c].x;
          if(pts[c].z < minZ) minZ = pts[c].z;
          if(pts[c].z > maxZ) maxZ = pts[c].z;
        }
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
    var entry = { assetRef: asset, protos: protos, minY: (minY === Infinity ? 0 : minY),
                  maxY: (maxY === -Infinity ? 0 : maxY),
                  //The piece's lateral extent (local X, across the route) — where its EDGES are,
                  //for the edge blend.
                  minX: (minX === Infinity ? 0 : minX), maxX: (maxX === -Infinity ? 0 : maxX),
                  minZ: (minZ === Infinity ? 0 : minZ), maxZ: (maxZ === -Infinity ? 0 : maxZ) };
    asset._routeProtos = entry;
    return entry;
  }

  //Plan-view coverage of a prototype set (see topCoverageFor): rasterize every triangle, as
  //placed by its `cl` (Matrix4, column-major `elements`), onto a G×G grid of cell centres over
  //the entry's X/Z extent, and report the filled fraction. Vertical faces project to slivers and
  //fill nothing, so a box reads as its top. Pure arithmetic — no THREE objects needed.
  var TOP_COVER_GRID = 48;
  function _topCoverage(entry, G){
    var m = _topMask(entry, G);
    return m ? m.coverage : null;
  }
  //The plan-view occupancy grid itself → { grid: Uint8Array G×G (row = local Z), G, minX, maxX,
  //minZ, maxZ (unscaled local units, as _protosFor measures them), coverage }, or null.
  function _topMask(entry, G){
    var x0 = entry.minX, x1 = entry.maxX, z0 = entry.minZ, z1 = entry.maxZ;
    if(!(x1 > x0) || !(z1 > z0) || !entry.protos || !entry.protos.length) return null;
    var cw = (x1 - x0) / G, ch = (z1 - z0) / G, grid = new Uint8Array(G * G), filled = 0;
    for(var p = 0; p < entry.protos.length; p++){
      var pr = entry.protos[p], geo = pr.geometry, pos = geo && geo.getAttribute && geo.getAttribute('position');
      if(!pos) continue;
      var e = pr.cl.elements, arr = pos.array, st = pos.itemSize || 3, nv = pos.count;
      var X = new Float32Array(nv), Z = new Float32Array(nv);
      for(var v = 0; v < nv; v++){
        var px = arr[v * st], py = arr[v * st + 1], pz = arr[v * st + 2];
        X[v] = e[0] * px + e[4] * py + e[8] * pz + e[12];
        Z[v] = e[2] * px + e[6] * py + e[10] * pz + e[14];
      }
      var idx = geo.getIndex ? geo.getIndex() : null, ia = idx ? idx.array : null;
      var nt = ia ? (ia.length / 3) | 0 : (nv / 3) | 0;
      for(var t = 0; t < nt; t++){
        var a = ia ? ia[3 * t] : 3 * t, b = ia ? ia[3 * t + 1] : 3 * t + 1, c = ia ? ia[3 * t + 2] : 3 * t + 2;
        var ax = X[a], az = Z[a], bx = X[b], bz = Z[b], cx = X[c], cz = Z[c];
        var area = (bx - ax) * (cz - az) - (cx - ax) * (bz - az);
        if(area > -1e-12 && area < 1e-12) continue;            //edge-on: a wall, not a top
        var i0 = Math.max(0, Math.floor((Math.min(ax, bx, cx) - x0) / cw - 0.5));
        var i1 = Math.min(G - 1, Math.ceil((Math.max(ax, bx, cx) - x0) / cw - 0.5));
        var j0 = Math.max(0, Math.floor((Math.min(az, bz, cz) - z0) / ch - 0.5));
        var j1 = Math.min(G - 1, Math.ceil((Math.max(az, bz, cz) - z0) / ch - 0.5));
        for(var j = j0; j <= j1; j++){
          var qz = z0 + (j + 0.5) * ch;
          for(var i = i0; i <= i1; i++){
            var k = j * G + i;
            if(grid[k]) continue;
            var qx = x0 + (i + 0.5) * cw;
            var w0 = (bx - ax) * (qz - az) - (qx - ax) * (bz - az);
            var w1 = (cx - bx) * (qz - bz) - (qx - bx) * (cz - bz);
            var w2 = (ax - cx) * (qz - cz) - (qx - cx) * (az - cz);
            if((w0 >= 0 && w1 >= 0 && w2 >= 0) || (w0 <= 0 && w1 <= 0 && w2 <= 0)){ grid[k] = 1; filled++; }
          }
        }
      }
    }
    return { grid: grid, G: G, minX: x0, maxX: x1, minZ: z0, maxZ: z1, coverage: filled / (G * G) };
  }

  //--- ROAD RELIEF FIELD: no material displacement under kit pieces --------------------------
  //THE GROUND UNDER A KIT ROAD IS DRAWN FLAT. terrain.vert displaces every drawn vertex by its
  //painted materials' height maps — zero-mean, up to half the relief depth up or down — and
  //nothing on this side ever sees it: the pieces sit on the smooth carved bed, which matches the
  //heightfield to the centimetre, and then the GPU moves the ground by tens of centimetres round
  //2-3 cm paving stones. Some stones drowned in bumps, the next stood proud over a dip (Dante:
  //"ready to trip me, or sinking beneath the ground completely").
  //
  //So, as flowing creeks already do (alandWaterDispKeep): a camera-centred R8 field marks where
  //kit pieces lie, feathered at the sides, and the vertex stage multiplies the relief by
  //1 − field (alandRoadDispKeep). Displacement only exists near the camera (the lod-0 morph
  //ring), so a window is all it needs. TerrainDirector.getDisplacementAt reads the same bytes,
  //so feet plant on what is drawn here too.
  //
  //A route opts out with params.flattenRelief === false (the inspector's Ground Relief: Keep).
  var RELIEF_N = 1536, RELIEF_HALF = 384, RELIEF_RECENTER = 128;
  var RELIEF_MARGIN = 0.15, RELIEF_FEATHER = 0.6;
  function _reliefState(director){
    return director._roadRelief || (director._roadRelief = { bands: [], data: null, tex: null,
                                                              cx: NaN, cz: NaN, dirty: true, bound: false });
  }
  //The kit's lateral half-extent as drawn (the widest non-pier piece), metres, or 0.
  function _kitHalfWidth(route, resolveAsset){
    var pl = route.placements || [], seen = {}, half = 0;
    for(var i = 0; i < pl.length; i++){
      var aid = pl[i] && pl[i].assetId;
      if(!aid || seen[aid] || pl[i].pier) continue;
      seen[aid] = 1;
      var a = resolveAsset ? resolveAsset(aid) : null;
      if(!a || !a.scene) continue;
      var e = _protosFor(a), sc = (a.config && a.config.scale) || 1;
      half = Math.max(half, Math.abs(e.minX) * sc, Math.abs(e.maxX) * sc);
    }
    return half;
  }
  function _reliefRasterize(st){
    var N = RELIEF_N, cell = 2 * RELIEF_HALF / N, data = st.data;
    data.fill(0);
    var x0w = st.cx - RELIEF_HALF, z0w = st.cz - RELIEF_HALF, any = false;
    for(var b = 0; b < st.bands.length; b++){
      //Full weight one TEXEL past the pieces (the carve's plateau rule): the GPU filters this field
      //bilinearly, and holding 1 only to the edge leaves the last half-texel under the piece blended
      //with the feather — the outermost stones would keep a few percent of the relief.
      var B = st.bands[b], sv = B.solve, full = B.halfW + RELIEF_MARGIN + cell, reach = full + RELIEF_FEATHER;
      for(var k = 0; k < sv.n - 1; k++){
        var ax = sv.x[k], az = sv.z[k], bx = sv.x[k + 1], bz = sv.z[k + 1];
        //PathSolve.bridgeWeight is the CARVE's mask: 1 on the ground, 0 under a deck. A deck flies,
        //and the ground far below it keeps its relief.
        if(B.carve && B.carve((sv.s[k] + sv.s[k + 1]) / 2) < 0.5) continue;
        var i0 = Math.max(0, Math.floor((Math.min(ax, bx) - reach - x0w) / cell));
        var i1 = Math.min(N - 1, Math.ceil((Math.max(ax, bx) + reach - x0w) / cell));
        var j0 = Math.max(0, Math.floor((Math.min(az, bz) - reach - z0w) / cell));
        var j1 = Math.min(N - 1, Math.ceil((Math.max(az, bz) + reach - z0w) / cell));
        if(i1 < i0 || j1 < j0) continue;
        var dx = bx - ax, dz = bz - az, L2 = dx * dx + dz * dz;
        for(var j = j0; j <= j1; j++){
          var pz = z0w + (j + 0.5) * cell;
          for(var i = i0; i <= i1; i++){
            var px = x0w + (i + 0.5) * cell;
            var t = L2 > 1e-12 ? ((px - ax) * dx + (pz - az) * dz) / L2 : 0;
            if(t < 0) t = 0; else if(t > 1) t = 1;
            var qx = ax + dx * t - px, qz = az + dz * t - pz, d = Math.sqrt(qx * qx + qz * qz);
            if(d >= reach) continue;
            var w = d <= full ? 1 : 1 - (d - full) / RELIEF_FEATHER;
            w = w * w * (3 - 2 * w);
            var v = Math.round(w * 255), o = j * N + i;
            if(v > data[o]){ data[o] = v; any = true; }
          }
        }
      }
    }
    return any;
  }
  //Per frame, from TerrainDirector.tick: re-centre (and re-rasterize) when the camera has
  //wandered RELIEF_RECENTER from the window's centre or the roads changed, and keep the terrain
  //materials bound to it. Free when nothing is dirty and the camera is near the centre.
  function _reliefTick(director, camX, camZ){
    var st = director._roadRelief, TM = ALand.runtime.TerrainMaterial;
    if(!st || !TM || !TM.setRoadReliefField) return;
    //Two fields, one window: the relief field and the paint UV field (_paintUVTick) re-centre
    //together, so a camera move costs one decision and both stay on the same centre.
    if(st.paintMiss){
      var libN = (director.materialLibrary && director.materialLibrary.materials) ? director.materialLibrary.materials.length : 0;
      if(libN !== st.paintLibN && _paintResolve(st, director) < (st.paintSrc || []).length) st.dirty = true;
    }
    var hasRelief = st.bands.length > 0, hasPaint = !!(st.paint && st.paint.length);
    if(!hasRelief && st.bound){ TM.setRoadReliefField(null); st.bound = false; }
    if(!hasPaint && st.uvBound && TM.setRoadUVField){ TM.setRoadUVField(null); st.uvBound = false; }
    if(!hasRelief && !hasPaint){ st.dirty = false; return; }
    var moved = !(Math.abs(camX - st.cx) < RELIEF_RECENTER && Math.abs(camZ - st.cz) < RELIEF_RECENTER);
    if(!st.dirty && !moved) return;
    var cell = 2 * RELIEF_HALF / RELIEF_N;
    if(moved || st.cx !== st.cx){ st.cx = Math.round(camX / cell) * cell; st.cz = Math.round(camZ / cell) * cell; }
    if(hasPaint) _paintUVTick(st, director);
    if(!hasRelief){ st.dirty = false; return; }
    if(!st.data) st.data = new Uint8Array(RELIEF_N * RELIEF_N);
    var any = _reliefRasterize(st);
    st.dirty = false;
    if(!st.tex && typeof THREE !== "undefined" && THREE.DataTexture){
      st.tex = new THREE.DataTexture(st.data, RELIEF_N, RELIEF_N, THREE.RedFormat, THREE.UnsignedByteType);
      st.tex.magFilter = THREE.LinearFilter; st.tex.minFilter = THREE.LinearFilter;
      st.tex.wrapS = st.tex.wrapT = THREE.ClampToEdgeWrapping;
      st.tex.generateMipmaps = false;
    }
    if(st.tex) st.tex.needsUpdate = true;
    st.any = any;
    TM.setRoadReliefField(any && st.tex ? { texture: st.tex, center: { x: st.cx, z: st.cz }, halfWidth: RELIEF_HALF } : null);
    st.bound = !!(any && st.tex);
  }
  //The field's weight at a world point, bilinear over the same texel centres the GPU filters —
  //0 off every kit road or outside the window. TerrainDirector.getDisplacementAt multiplies by
  //1 − this, so the CPU's "drawn ground" stays the drawn ground.
  function _reliefWeightAt(director, x, z){
    var st = director && director._roadRelief;
    if(!st || !st.bound || !st.data) return 0;
    var N = RELIEF_N, cell = 2 * RELIEF_HALF / N;
    var fx = (x - (st.cx - RELIEF_HALF)) / cell - 0.5, fz = (z - (st.cz - RELIEF_HALF)) / cell - 0.5;
    if(fx < 0 || fz < 0 || fx > N - 1 || fz > N - 1) return 0;
    var i = Math.floor(fx), j = Math.floor(fz), tx = fx - i, tz = fz - j;
    var i1 = Math.min(N - 1, i + 1), j1 = Math.min(N - 1, j + 1), d = st.data;
    return ((d[j * N + i] * (1 - tx) + d[j * N + i1] * tx) * (1 - tz) +
            (d[j1 * N + i] * (1 - tx) + d[j1 * N + i1] * tx) * tz) / 255;
  }

  //--- ROAD PAINT UV FIELD: painted trail textures that follow the path --------------------
  //A route's paint goes into the terrain's splat as a plain material weight, and the terrain
  //samples every material in WORLD X/Z (hex-tiled), so a painted trail's texture ran north-south
  //whichever way the trail went, and Tex Rotate did nothing to it. This field gives the trail's
  //own material PATH coordinates instead: per texel (u, v) = (across, along) the nearest route,
  //turned by the route's uvRot, plus the frame's angle (for the normal map's tangents) and the
  //material it applies to. terrain.frag samples that one material at these coordinates
  //(alandMatUV / alandMatD) and every other material as before.
  //
  //RGBA32F at 1 m texels: u and v are SMOOTH fields (linear across, arc length along), so the
  //shader's own bilinear over four texelFetches reconstructs them to well under a millimetre,
  //and float32 keeps arc length exact at any route length (a half float would be centimetres
  //out by a hundred metres). Texel = (u, v, angle of the u axis, ±(material index + 1)), the sign
  //marking a mirrored frame (uvRot 90/270 swap the axes, as the strip does); 0 = no paint here.
  //Opt-out per route: params.paintFollows === false (the inspector's Paint Direction: World).
  var PAINTUV_N = 768, PAINTUV_HALF = 384, PAINTUV_MARGIN = 1.5;
  //Stretch (as |ln f|, f = texture metres per ground metre) where a painted trail starts fading
  //back to world tiling, and where it has fully: ~12% and ~42% squeeze or stretch.
  var PAINTUV_FADE0 = 0.12, PAINTUV_FADE1 = 0.35;
  //Signed curvature per centreline sample (1/m, + = turning toward `right`): the turn between
  //the segments either side of the sample over their mean length. Ends copy their neighbour.
  function _curvatures(sv){
    var n = sv.n, kap = new Float32Array(n);
    for(var k = 1; k < n - 1; k++){
      var px = sv.x[k] - sv.x[k - 1], pz = sv.z[k] - sv.z[k - 1];
      var qx = sv.x[k + 1] - sv.x[k], qz = sv.z[k + 1] - sv.z[k];
      var lp = Math.sqrt(px * px + pz * pz), lq = Math.sqrt(qx * qx + qz * qz);
      if(lp < 1e-6 || lq < 1e-6) continue;
      //toward `right` (= (tz, −tx)) is positive: dot(q, right_p) = qx·pz − qz·px.
      var turn = Math.atan2(qx * pz - qz * px, px * qx + pz * qz);
      kap[k] = turn / ((lp + lq) / 2);
    }
    if(n > 1){ kap[0] = kap[1 < n ? 1 : 0]; kap[n - 1] = kap[n > 2 ? n - 2 : 0]; }
    return kap;
  }
  function _paintUVRasterize(st){
    var N = PAINTUV_N, cell = 2 * PAINTUV_HALF / N, data = st.uvData, dist = st.uvDist;
    data.fill(0); dist.fill(1e9);
    var x0w = st.cx - PAINTUV_HALF, z0w = st.cz - PAINTUV_HALF, any = false;
    for(var b = 0; b < st.paint.length; b++){
      var B = st.paint[b], sv = B.solve, reach = B.halfW;
      var kap = _curvatures(sv);
      for(var k = 0; k < sv.n - 1; k++){
        var ax = sv.x[k], az = sv.z[k], bx = sv.x[k + 1], bz = sv.z[k + 1];
        var i0 = Math.max(0, Math.floor((Math.min(ax, bx) - reach - x0w) / cell));
        var i1 = Math.min(N - 1, Math.ceil((Math.max(ax, bx) + reach - x0w) / cell));
        var j0 = Math.max(0, Math.floor((Math.min(az, bz) - reach - z0w) / cell));
        var j1 = Math.min(N - 1, Math.ceil((Math.max(az, bz) + reach - z0w) / cell));
        if(i1 < i0 || j1 < j0) continue;
        var dx = bx - ax, dz = bz - az, L2 = dx * dx + dz * dz;
        if(L2 < 1e-12) continue;
        var L = Math.sqrt(L2), tx = dx / L, tz = dz / L, rx = tz, rz = -tx;
        for(var j = j0; j <= j1; j++){
          var pz = z0w + (j + 0.5) * cell;
          for(var i = i0; i <= i1; i++){
            var px = x0w + (i + 0.5) * cell;
            var t = ((px - ax) * dx + (pz - az) * dz) / L2;
            if(t < 0) t = 0; else if(t > 1) t = 1;
            var cx = ax + dx * t, cz = az + dz * t;
            var qx = px - cx, qz = pz - cz, d = Math.sqrt(qx * qx + qz * qz);
            var o = j * N + i;
            if(d >= reach || d >= dist[o]) continue;
            dist[o] = d;
            //Path coordinates of this texel: across = signed offset along `right`, along = arc
            //length at the foot point plus the remainder along the tangent (exact on a straight
            //segment, and what keeps texels past a segment's end continuous with the next one).
            var lat = qx * rx + qz * rz;
            var s = sv.s[k] + t * L + (qx * tx + qz * tz);
            var u, v, ux, uz, mirror;
            switch(B.rot){
              case 90:  u = s;    v = lat;  ux = tx;  uz = tz;  mirror = true;  break;
              case 180: u = -lat; v = -s;   ux = -rx; uz = -rz; mirror = false; break;
              case 270: u = -s;   v = -lat; ux = -tx; uz = -tz; mirror = true;  break;
              default:  u = lat;  v = s;    ux = rx;  uz = rz;  mirror = false;
            }
            //HOW FAR THE PATH FRAME STRETCHES HERE. Along-coordinates are arc length on the
            //centreline, so at `lat` across a bend of curvature κ (+ = turning toward `right`)
            //a metre of ground carries (1 − lat·κ) metres of texture: squeezed on the inside,
            //stretched on the outside, and folded past the bend's centre. Where that passes
            //PAINTUV_FADE0 the trail's material fades back to world tiling (terrain.frag mixes
            //the two samples by this weight), fully by PAINTUV_FADE1.
            var kHere = kap[k] + (kap[k + 1] - kap[k]) * t;
            var f = 1 - lat * kHere;
            var dist2 = f > 0.05 ? Math.abs(Math.log(f)) : Infinity;
            var wf = dist2 <= PAINTUV_FADE0 ? 1 : (dist2 >= PAINTUV_FADE1 ? 0 : 1 - (dist2 - PAINTUV_FADE0) / (PAINTUV_FADE1 - PAINTUV_FADE0));
            wf = wf * wf * (3 - 2 * wf);
            //Packed beside the angle: B = angle + 8·round(100·w). The angle stays in [−π, π], so
            //terrain.frag splits them with one floor(); and the four-texel "same trail" test
            //(the A channel) is untouched by a weight that varies texel to texel.
            data[o * 4] = u; data[o * 4 + 1] = v; data[o * 4 + 2] = Math.atan2(uz, ux) + 8 * Math.round(wf * 100);
            data[o * 4 + 3] = (B.mat + 1) * (mirror ? -1 : 1);
            any = true;
          }
        }
      }
    }
    return any;
  }
  //paintSrc → paint bands with material indices. Returns how many names did not resolve yet;
  //reliefTick re-runs this (and re-rasterizes) when the library grows while any are pending.
  function _paintResolve(st, director){
    var lib = director && director.materialLibrary, out = [], miss = 0;
    var src = st.paintSrc || [];
    for(var i = 0; i < src.length; i++){
      var pq = src[i].params;
      var mi = (lib && lib.getIndex) ? lib.getIndex(pq.materialId) : undefined;
      if(mi === undefined || mi === null || mi < 0){ miss++; continue; }
      var blendP = Math.max(pq.blendM || 0, pq.featherM || 0);
      out.push({ solve: src[i].solve, mat: mi, rot: +pq.uvRot || 0,
                 halfW: (pq.widthM || 3) / 2 + blendP + PAINTUV_MARGIN });
    }
    st.paint = out;
    st.paintMiss = miss;
    st.paintLibN = (lib && lib.materials) ? lib.materials.length : 0;
    return miss;
  }
  function _paintUVTick(st, director){
    var TM = ALand.runtime.TerrainMaterial;
    if(!TM || !TM.setRoadUVField) return;
    if(!st.paint || !st.paint.length){
      if(st.uvBound){ TM.setRoadUVField(null); st.uvBound = false; }
      return;
    }
    if(!st.uvData){ st.uvData = new Float32Array(PAINTUV_N * PAINTUV_N * 4); st.uvDist = new Float32Array(PAINTUV_N * PAINTUV_N); }
    var any = _paintUVRasterize(st);
    if(!st.uvTex && typeof THREE !== 'undefined' && THREE.DataTexture){
      st.uvTex = new THREE.DataTexture(st.uvData, PAINTUV_N, PAINTUV_N, THREE.RGBAFormat, THREE.FloatType);
      st.uvTex.magFilter = THREE.NearestFilter; st.uvTex.minFilter = THREE.NearestFilter;
      st.uvTex.wrapS = st.uvTex.wrapT = THREE.ClampToEdgeWrapping;
      st.uvTex.generateMipmaps = false;
    }
    if(st.uvTex) st.uvTex.needsUpdate = true;
    TM.setRoadUVField(any && st.uvTex ? { texture: st.uvTex, center: { x: st.cx, z: st.cz }, halfWidth: PAINTUV_HALF } : null);
    st.uvBound = !!(any && st.uvTex);
  }

  //WHAT IS UNDERFOOT ON A KIT ROAD: a stone, or the gap between stones? (footPiecesFor)
  //Built from the route's placements; each piece's plan mask is measured the first time a foot
  //lands near it and kept on the asset (`_routeFootMask`), so a model that loads after the road
  //was set up — the normal case in a build — simply starts answering once it is there.
  function _footPieces(route, resolveAsset){
    var pl = (route && route.placements) || [];
    if(!pl.length || !resolveAsset) return null;
    var list = [];
    for(var i = 0; i < pl.length; i++){
      if(pl[i] && !pl[i].pier && pl[i].assetId) list.push(pl[i]);
    }
    if(!list.length) return null;
    list.sort(function(a, b){ return a.s - b.s; });
    var MV = ALand.core && ALand.core.movement;
    function info(aid){
      var a = resolveAsset(aid);
      if(!a || !a.scene) return null;
      if(a._routeFootMask && a._routeFootMask.assetRef === a) return a._routeFootMask;
      var ent = _protosFor(a), m = _topMask(ent, TOP_COVER_GRID);
      var tag = (a.config && a.config.surfaceType) || null;
      var rec = { assetRef: a, mask: m, scale: (a.config && a.config.scale) || 1, tag: tag,
                  mov: (tag && MV && MV.resolveMovement) ? MV.resolveMovement({ surfaceType: tag }) : null };
      a._routeFootMask = rec;
      return rec;
    }
    //Longest reach of any piece from its own `s`, for the candidate window (a piece's local Z
    //can start anywhere relative to its origin). Grows as masks are measured.
    var reach = 4;
    return {
      //(at, lat) → { tag, mov } on a piece, false in a gap, null when it cannot tell (a model
      //not loaded yet) — the caller keeps the road's own answer then.
      at: function(at, lat){
        var lo = 0, hi = list.length - 1;
        while(lo < hi){ var mid = (lo + hi) >> 1; if(list[mid].s < at - reach) lo = mid + 1; else hi = mid; }
        var unknown = false;
        for(var k = lo; k < list.length && list[k].s <= at + reach; k++){
          var p = list[k], r = info(p.assetId);
          if(!r){ unknown = true; continue; }
          var M = r.mask;
          if(!M) continue;
          var zs = (p.scaleZ || 1) * r.scale;
          var span = Math.max(Math.abs(M.minZ), Math.abs(M.maxZ)) * zs;
          if(span > reach) reach = span;
          var lz = (at - p.s) / zs, lx = lat / r.scale;
          if(lz < M.minZ || lz > M.maxZ || lx < M.minX || lx > M.maxX) continue;
          var gi = Math.min(M.G - 1, Math.floor((lx - M.minX) / (M.maxX - M.minX) * M.G));
          var gj = Math.min(M.G - 1, Math.floor((lz - M.minZ) / (M.maxZ - M.minZ) * M.G));
          if(M.grid[gj * M.G + gi]) return { tag: r.tag, mov: r.mov };
        }
        return unknown ? null : false;
      }
    };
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
    //⚠ ONE BRIDGE MASK, AND IT IS THE CARVE'S. This used to be a private copy with its own
    //feather constant (3 m against PathSolve's 2 m), so the mesh crossfaded onto a deck over a
    //different distance than the ground it abuts was shaped over. `carveWeight` → 0 under a
    //deck is the definition of "airborne here" and both ends now read it.
    var deckW = PS.bridgeWeight(solve);
    function bridgeW(at){ return 1 - deckW(at); }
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
      //⚠ THE OFFSET TERM IS PathSolve.surfaceOffsetAt AND NOTHING ELSE. It carries the end
      //fade and the deck mask, both of which are part of the identity: rasterizeCarve multiplies
      //its whole delta by endFade, so within endFadeM of an open route's ends the ground is
      //progressively LESS carved and finally untouched — while the roadbed is anchored to that
      //same ground there — and under a deck it writes nothing at all. Reconstructing `y + off`
      //regardless would put the bed a full offset out at exactly the ends, which is the one
      //place the road is trying to disappear gracefully.
      var offAt = PS.surfaceOffsetAt(solve);
      return function(at){
        return PS.frameAt(solve, at).y + offAt(at);
      };
    }
    var cache = {};
    return function(at){
      var key = Math.round(at * 4);
      var got = cache[key];
      if(got !== undefined) return got;
      var f = PS.frameAt(solve, at);
      var w = bridgeW(at);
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

  //PIERS are the one placement that does NOT bend. A pier stands upright under a bridge deck:
  //its plan footprint is laid rigidly on the frame at its `s` (yawed to the route), and its
  //height is STRETCHED so the piece's top meets the underside of the deck (`topY − sink`, the
  //same drop the deck pieces take) and its foot goes PIER_BURY below the ground (`baseY`).
  //Both heights were measured by PathSolve.layoutKit off the live solve, so a build, which
  //has no live ground, draws the same pier the editor did.
  var PIER_BURY = 0.3;
  //`edge` (optional) — THE EDGE BLEND: { falloff, minX, maxX (scaled local X of the piece's
  //sides), groundAt(at, lat, x, z) → world ground or NaN, trough(at, |lat|) }. Within `falloff`
  //of either side, a vertex eases from the solved bed toward the ground under it — keeping its
  //height above the piece's bottom — fully on the side itself, smoothstepped to none inward. So
  //the middle of a track stays on its smooth bed and only its flanks settle into the land.
  function _bendProto(solve, proto, placements, scale, minY, sink, groundAtS, maxY, edge, sinkAtS){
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
      var pier = placements[p].pier ? placements[p] : null;
      var pf = pier ? PS.frameAt(solve, s0) : null;
      //Per-node sink (PathSolve.nodeSinkAt) lowers the deck where it lowers it, so a pier
      //follows the same number to the underside it holds up.
      var pTop = pier ? pier.topY - sink - (sinkAtS ? sinkAtS(s0) : 0) : 0, pBot = pier ? pier.baseY - PIER_BURY : 0;
      var pH = Math.max(1e-3, ((maxY || 0) - minY) * scale);
      for(var i = 0; i < vertsPer; i++){
        v.fromBufferAttribute(pos, i).applyMatrix4(proto.cl).multiplyScalar(scale);
        var f;
        if(pier){
          f = pf;
          outPos[o3]     = f.x + f.rightX * v.x + f.tanX * v.z;
          outPos[o3 + 1] = pBot + (v.y - minY * scale) / pH * (pTop - pBot);
          outPos[o3 + 2] = f.z + f.rightZ * v.x + f.tanZ * v.z;
        } else {
          var sv2 = s0 + v.z * zScale;
          f = PS.frameAt(solve, sv2);
          outPos[o3]     = f.x + f.rightX * v.x;
          var sinkHere = sink + (sinkAtS ? sinkAtS(sv2) : 0);
          outPos[o3 + 1] = groundAtS(sv2) + (v.y - minY * scale) - sinkHere;
          outPos[o3 + 2] = f.z + f.rightZ * v.x;
          if(edge){
            var dEdge = Math.min(v.x - edge.minX, edge.maxX - v.x);
            if(dEdge < edge.falloff){
              var we = 1 - (dEdge > 0 ? dEdge : 0) / edge.falloff;
              we = we * we * (3 - 2 * we);
              var gE = edge.groundAt(sv2, v.x, outPos[o3], outPos[o3 + 2]);
              if(gE === gE){
                //The ground as it would be without our own trough: an edge settles onto the
                //LAND, not into the clearance cut for the ballast.
                gE += edge.trough(sv2, v.x < 0 ? -v.x : v.x);
                var yE = gE + (v.y - minY * scale) - sinkHere;
                outPos[o3 + 1] += (yE - outPos[o3 + 1]) * we;
              }
            }
          }
        }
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
  //7-column lattice — road top across the width, skirt columns 0.4 m outboard buried
  //STRIP_SKIRT + sink below the BED (the row sits `lift` above it, and the drop takes `lift`
  //back off, so the burial depth is the same whatever the lift grows to).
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
               drop: [edge, 0, 0, 0, 0, 0, edge],
               //Which columns are the BURIED SKIRT rather than the road surface. Named rather
               //than inferred from the drop, because a raised road's kerb columns also have a
               //nonzero drop and are emphatically not skirt: they are a visible vertical face.
               buried: [1, 0, 0, 0, 0, 0, 1] };
    }
    var k = Math.min(KERB_FACE_M, half * 0.25);
    var edgeR = off + STRIP_SKIRT + sink + lift;
    return { lat:  [-half - 0.4, -half - k, -half, -half / 2, 0, half / 2, half, half + k, half + 0.4],
             drop: [edgeR, off, 0, 0, 0, 0, 0, off, edgeR],
             buried: [1, 0, 0, 0, 0, 0, 0, 0, 1] };
  }

  //The texture surface: a strip of quads down the route, riding the REAL ground (see
  //_groundSampler). The outermost columns drop STRIP_SKIRT + sink below it, burying the
  //edge — the Sink slider deepens the tuck on a strip (a zero-thickness surface sunk
  //bodily would just vanish; kit meshes have thickness and DO settle bodily).
  //UVs are (lateral/tiling, s/tiling): square texels that FOLLOW the curve.
  //`lift` is the WHOLE draw-lift from RouteMeshBuilder.surfaceLiftFor — STRIP_LIFT plus half
  //the worst relief the terrain can displace by. It is not added to here: one definition, and a
  //caller that forgets STRIP_LIFT is a road 2 cm into its own bed.
  //params.uvRot: 0 | 90 | 180 | 270. 90 swaps the UV axes for materials authored across instead of
  //along (as it always has); 180 turns the pattern round; 270 is 90 turned round.
  function _uvRotate(u, v, deg, uvA, o2){
    if(deg === 90){ uvA[o2] = v; uvA[o2 + 1] = u; }
    else if(deg === 180){ uvA[o2] = -u; uvA[o2 + 1] = -v; }
    else if(deg === 270){ uvA[o2] = -v; uvA[o2 + 1] = -u; }
    else { uvA[o2] = u; uvA[o2 + 1] = v; }
  }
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
    //On a LOOP the repeat length is quantized so the pattern divides the perimeter exactly
    //and meets itself at the seam (PathSolve.tilingFor); on an open route this is the
    //material's own tiling, unchanged.
    var til = PS.tilingFor(solve, tilingM);
    var rot = +params.uvRot || 0;
    var diveAt = PS.endDiveAt(solve, _endDiveFor(params));
    var xs = _crossSection(solve, params, lift);
    var lat = xs.lat, drop = xs.drop, buried = xs.buried || [];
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
      //END FADE. Near an open route's ends the surface DIVES under the terrain, so the road
      //runs out beneath the grass instead of stopping on a blunt full-width cross-section.
      //Geometry, not alpha: the strip has none by design (its edges are buried, which is the
      //same trick one axis over), and the terrain occluding it is free. The paint and the
      //carve fade over exactly the same distance through PathSolve.endFade, so the cobbles
      //thin out as the surface sinks rather than sliding under a rectangle of paint.
      //⚠ ONE DEFINITION, because the navmesh has to dive with it — see PathSolve.endDiveAt.
      var y = groundAtS(at) + lift - diveAt(at);
      //A junction's edge row follows the junction's own surface across the road (see above);
      //every other row is flat at its centreline, byte for byte as before.
      var perCol = groundAtXZ && dl.length && _isEdge(at);
      for(var c = 0; c < cols; c++){
        var vx = f.x + f.rightX * lat[c], vz = f.z + f.rightZ * lat[c];
        var top = perCol ? groundAtXZ(vx, vz) + lift : y;
        posA[o3]     = vx;
        //A BURIED COLUMN REACHES FOR THE GROUND, it does not merely drop a fixed distance. Where
        //a road runs along an embankment the ground falls away faster than the lip does, and the
        //edge ends in mid-air with daylight under the road. See _skirtY.
        posA[o3 + 1] = buried[c]
          ? _skirtY(top, drop[c], groundAtXZ ? groundAtXZ(vx, vz) : null, lift)
          : top - drop[c];
        posA[o3 + 2] = vz;
        o3 += 3;
        _uvRotate(lat[c] / til, at / til, rot, uvA, o2);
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

  //══ A PLANAR TRIANGULATOR, so a junction cap stops being a radial fan ═══════════════════════
  //
  //The cap used to be parameterized RADIALLY: a hub, concentric rings copied inward from the
  //boundary, stitched by walking bearings. Every defect it had was a consequence of that one
  //choice, and each got its own fix on top of the last —
  //  • rings copied from a 20-vertex rim crowd to 5 cm slivers near the hub, so they had to be
  //    decimated by radius; but decimating smooths a radial notch, and a smoothed ring can end
  //    up OUTSIDE the rim vertex it is stitched to and fold, so decimation had to be gated to
  //    the inner half;
  //  • two rings with different vertex counts cannot be stitched by index, so the band walk
  //    became a bearing merge with a runtime "did this triangle come out facing the sky" test;
  //  • and ALL of it is valid only for a boundary that is monotone in bearing about the centre,
  //    which forced capOutline to DELETE boundary vertices that did not advance — silently
  //    unsealing the cap against the very ribbons it exists to meet.
  //
  //None of those are tuning problems. They are the price of parameterizing a general polygon by
  //angle. So: triangulate it properly instead. Ear-clip the boundary, drop interior points in on
  //a uniform lattice, then Delaunay-flip. What that buys is guarantees rather than tunings —
  //every boundary vertex survives (watertight by construction), no slivers (uniform spacing plus
  //the Delaunay criterion), no folds (a Delaunay triangulation of a planar point set cannot
  //invert), and the boundary need not be star-shaped at all.
  //
  //Pure — no THREE, no ALand — so tests/test-paths/check-junction.js drives it from Node.
  //
  //⚠ ORIENTATION, ONCE AND ONLY HERE. a-land is y-up, and a cap lies in the XZ plane, so
  //"faces the sky" is NOT standard 2D counter-clockwise in (x, z) — it is clockwise. Rather than
  //carry that inversion through every predicate (which is how the winding got fixed four separate
  //times on the old fan), map to v = -z once on the way in: standard CCW in (x, -z) IS
  //faces-up in (x, y, z), and every triangle this returns is wound that way.
  var TRI_EPS = 1e-9;

  //Twice the signed area of (a, b, c) in the (x, -z) plane. Positive = CCW there = faces up.
  function _area2(pts, a, b, c){
    return (pts[b].x - pts[a].x) * (-(pts[c].z) - -(pts[a].z)) -
           (pts[c].x - pts[a].x) * (-(pts[b].z) - -(pts[a].z));
  }
  function _inTri(pts, a, b, c, p){
    var d1 = _area2(pts, a, b, p), d2 = _area2(pts, b, c, p), d3 = _area2(pts, c, a, p);
    return (d1 >= -TRI_EPS && d2 >= -TRI_EPS && d3 >= -TRI_EPS) ||
           (d1 <= TRI_EPS && d2 <= TRI_EPS && d3 <= TRI_EPS);
  }
  //Is d strictly inside the circumcircle of (a, b, c)? (a, b, c) must be CCW. The standard
  //determinant, which is what makes the result Delaunay and therefore sliver-averse.
  function _inCircle(pts, a, b, c, d){
    var ax = pts[a].x - pts[d].x, ay = -(pts[a].z) - -(pts[d].z);
    var bx = pts[b].x - pts[d].x, by = -(pts[b].z) - -(pts[d].z);
    var cx = pts[c].x - pts[d].x, cy = -(pts[c].z) - -(pts[d].z);
    return (ax * ax + ay * ay) * (bx * cy - by * cx) -
           (bx * bx + by * by) * (ax * cy - ay * cx) +
           (cx * cx + cy * cy) * (ax * by - ay * bx) > TRI_EPS;
  }

  //Longest edge over the height dropped onto it — 1 is equilateral, large is a splinter. Used to
  //pick ears, so the triangulation is chosen for shape and not merely for validity.
  function _aspect(pts, a, b, c){
    var e = [Math.hypot(pts[a].x - pts[b].x, pts[a].z - pts[b].z),
             Math.hypot(pts[b].x - pts[c].x, pts[b].z - pts[c].z),
             Math.hypot(pts[c].x - pts[a].x, pts[c].z - pts[a].z)];
    var longest = Math.max(e[0], e[1], e[2]);
    var area = Math.abs(_area2(pts, a, b, c)) / 2;
    if(area < 1e-12) return Infinity;
    return longest * longest / (2 * area);
  }

  //Ear clipping of a simple polygon given as indices into `pts`, in CCW order in (x, -z).
  //O(n²), and n is a junction boundary — tens of points.
  function _earClip(pts, poly){
    var out = [], v = poly.slice(), guard = 0;
    while(v.length > 3 && guard++ < 4000){
      //⚠ THE BEST EAR, NOT THE FIRST ONE. Taking the first valid ear is the textbook version and
      //it triangulates correctly — but a junction boundary is a ring of ~25 points around a
      //roughly convex region, and clipping it in ring order shaves a spiral of long thin
      //triangles off one side. Correct, and a crumpled mess to look at. Scoring each candidate
      //by its worst aspect and taking the best is O(n) more work on a polygon of tens of points,
      //and it is the difference between 90:1 splinters and something you would call a mesh.
      var bestI = -1, bestScore = Infinity;
      for(var i = 0; i < v.length; i++){
        var a = v[(i + v.length - 1) % v.length], b = v[i], c = v[(i + 1) % v.length];
        if(_area2(pts, a, b, c) <= TRI_EPS) continue;          //reflex or degenerate: not an ear
        var ok = true;
        for(var j = 0; j < v.length; j++){
          var p = v[j];
          if(p === a || p === b || p === c) continue;
          if(_inTri(pts, a, b, c, p)){ ok = false; break; }
        }
        if(!ok) continue;
        var score = _aspect(pts, a, b, c);
        if(score < bestScore){ bestScore = score; bestI = i; }
      }
      //A polygon that admits no ear is self-intersecting or degenerate. Take what we have
      //rather than spin: the caller checks the triangle count and can fall back.
      if(bestI < 0) break;
      out.push(v[(bestI + v.length - 1) % v.length], v[bestI], v[(bestI + 1) % v.length]);
      v.splice(bestI, 1);
    }
    if(v.length === 3 && _area2(pts, v[0], v[1], v[2]) > TRI_EPS) out.push(v[0], v[1], v[2]);
    return out;
  }

  //Insert one point by splitting the triangle that contains it into three.
  function _insertPoint(pts, tris, p){
    for(var t = 0; t < tris.length; t += 3){
      var a = tris[t], b = tris[t + 1], c = tris[t + 2];
      if(!_inTri(pts, a, b, c, p)) continue;
      //Degenerate splits (the point sits on an edge of this triangle) would make a zero-area
      //sliver; the flip pass cannot remove one, so skip the point rather than plant it.
      if(_area2(pts, a, b, p) <= TRI_EPS || _area2(pts, b, c, p) <= TRI_EPS ||
         _area2(pts, c, a, p) <= TRI_EPS) return false;
      tris[t] = a; tris[t + 1] = b; tris[t + 2] = p;
      tris.push(b, c, p, c, a, p);
      return true;
    }
    return false;
  }

  //Delaunay edge flips. Only edges INTERIOR to the mesh are candidates — a boundary edge is a
  //constraint (it is where the cap meets a ribbon or hangs its skirt) and flipping one would
  //cut the corner off the polygon.
  //⚠ RUN TO THE FIXPOINT, NOT FOR A FIXED NUMBER OF PASSES. A cap of a hundred-odd triangles
  //routinely needs several dozen flips to converge, and stopping early leaves exactly the
  //slivers the flips existed to remove — 140:1 splinters that read as a crumpled junction, from
  //a triangulation that was merely unfinished rather than wrong. The budget is a runaway guard
  //only; `moved` is what actually ends it.
  function _flipToDelaunay(pts, tris, constrained){
    var pass, moved = true;
    for(pass = 0; pass < 2000 && moved; pass++){
      moved = false;
      //Edge → the (triangle, opposite vertex) pairs that share it.
      var map = {};
      for(var t = 0; t < tris.length; t += 3){
        for(var e = 0; e < 3; e++){
          var u = tris[t + e], w = tris[t + (e + 1) % 3], o = tris[t + (e + 2) % 3];
          var key = u < w ? u + ':' + w : w + ':' + u;
          (map[key] || (map[key] = [])).push({ t: t, u: u, w: w, o: o });
        }
      }
      //Flip everything the map says to flip, skipping any edge whose triangles an earlier flip
      //in this pass already rewrote — those entries are stale, and re-reading one would corrupt
      //the mesh. Flipping ONE edge and rebuilding the map is the obviously-correct version and
      //it costs a full O(triangles) rebuild per flip; a cap needs dozens of flips, so the pass
      //loop was most of the cap's build time. Batching per pass is the same fixpoint, reached in
      //a handful of rebuilds instead of one per flip.
      var dirty = {};
      for(var key in map){
        if(!map.hasOwnProperty(key)) continue;
        var pair = map[key];
        if(pair.length !== 2) continue;                       //boundary edge, or non-manifold
        if(constrained[key]) continue;
        var A = pair[0], B = pair[1];
        if(dirty[A.t] || dirty[B.t]) continue;                //rewritten already this pass
        //A is (u, w, o) CCW; B shares (w, u) with opposite p. The quad is (o, u, p, w).
        var o1 = A.o, o2 = B.o, u2 = A.u, w2 = A.w;
        if(!_inCircle(pts, u2, w2, o1, o2)) continue;
        //Only flip if the quad is convex, or the flip makes an inverted triangle.
        if(_area2(pts, o1, u2, o2) <= TRI_EPS || _area2(pts, o1, o2, w2) <= TRI_EPS) continue;
        tris[A.t] = o1; tris[A.t + 1] = u2; tris[A.t + 2] = o2;
        tris[B.t] = o1; tris[B.t + 1] = o2; tris[B.t + 2] = w2;
        dirty[A.t] = 1; dirty[B.t] = 1;
        moved = true;
      }
    }
  }

  //THE ENTRY POINT. `boundary` is the cap's rim in order (either winding); `interior` are the
  //lattice points to plant inside it. Returns { tris } — index triples into
  //boundary.concat(interior), every one wound to face the sky.
  function _triangulate(boundary, interior){
    var n = boundary.length;
    if(n < 3) return null;
    var pts = boundary.concat(interior || []);
    //Normalize the boundary to CCW in (x, -z) so ear clipping and every predicate agree. The
    //RETURNED indices still address the caller's own order — only the ring walked here is
    //reversed — because the boundary's order is what carries `edgeOpen` and the skirt.
    var poly = [], i;
    for(i = 0; i < n; i++) poly.push(i);
    var area = 0;
    for(i = 0; i < n; i++){
      var j = (i + 1) % n;
      area += boundary[i].x * -(boundary[j].z) - boundary[j].x * -(boundary[i].z);
    }
    if(area < 0) poly.reverse();
    var tris = _earClip(pts, poly);
    if(tris.length < 3) return null;
    //Boundary edges are constraints and never flip.
    var constrained = {};
    for(i = 0; i < n; i++){
      var a = i, b = (i + 1) % n;
      constrained[a < b ? a + ':' + b : b + ':' + a] = 1;
    }
    for(i = n; i < pts.length; i++) _insertPoint(pts, tris, i);
    _flipToDelaunay(pts, tris, constrained);
    return { tris: tris, points: pts };
  }

  //THE JUNCTION CAP: the piece of road where two or more of them meet.
  //
  //Its boundary vertices ARE the arms' trimmed cross-sections (PathJunction.capOutline returns
  //exactly those columns), so the cap meets each ribbon on that ribbon's own vertices. That is
  //what makes it watertight — no alpha to feather, and no coplanar overlap to z-fight, which is
  //precisely what two crossing ribbons used to do to each other (both carrying the same
  //polygonOffset, neither yielding).
  //
  //THE SURFACE IS A TRIANGULATED POLYGON, not a fan and not rings. See _triangulate above for
  //why the radial parameterization had to go: everything it needed — decimation, gated
  //decimation, a bearing-walked band stitch, a runtime fold test, and a boundary filter that
  //DELETED cap vertices to keep the ring monotone — was a consequence of parameterizing a
  //general polygon by angle. Ear-clip + lattice + Delaunay gives all of it back as guarantees.
  //
  //Four things it has to get right, each of which was wrong on its own first:
  //
  //1. IT RIDES THE REAL GROUND, exactly as the ribbons do. A strip sits at
  //   `groundAt(x,z) + lift`, where groundAt is the live carved terrain; the cap was built
  //   from the SOLVE instead (`junction.y + offset + lift`). Those two agree only when the
  //   carve has landed perfectly, and when they disagree the cap sinks under the roads it is
  //   supposed to join — you get three ribbon ends around a hole. Same sampler, same answer,
  //   no divergence possible. With no sampler (a compiled build) it falls back to the solve —
  //   the identity _baseSampler uses, for exactly the same reason.
  //
  //2. IT FOLLOWS THE TERRAIN INSIDE, NOT JUST AT ITS RIM. A cap joined straight across is a
  //   chord, and a junction is rarely flat: the ground between the arms rises or falls and pokes
  //   through the middle, which reads as a hole. The interior lattice samples the ground for
  //   itself on an EVEN grid — the old concentric rings sampled it on radii, which is what
  //   crowded them into slivers near the middle in the first place.
  //
  //3. IT HAS A SKIRT, on its open sides only. Every ribbon buries its edge by bending its outer
  //   columns down; the cap's outer boundary between the arms needs the same or you can see
  //   under and through it. A side that is an arm's MOUTH must NOT be skirted — the road carries
  //   on through there, and a buried lip across it walls off the very opening the cap serves.
  //
  //4. ITS UVs CONTINUE THE DOMINANT ARM. World-planar UVs kept every arm's own tiling intact
  //   but left the cap's pattern in a different orientation from all of them, so the texture
  //   visibly stopped mixing at the boundary. Taking the widest arm's frame instead — lateral
  //   across, arc length along, the strip's own convention — runs THAT road's courses straight
  //   through the junction unbroken, and the side roads butt into them at an angle. Which is
  //   what a real cobbled junction does.
  //
  //Pure and THREE-free, so the winding, the UVs, the lattice and the skirt can all be driven
  //from Node. It also RETURNS ITS OWN LAYOUT (`nSurface`, `rimCount`, `skirtStart`) — the editor's
  //junctionReport used to recompute the vertex layout by hand from a copy of the ring formula,
  //the copy drifted (`/2` against `/1.0`), and the `under` column it prints has therefore never
  //once sampled the rim: the single place the cap meets the ribbons and the only place the
  //complaint has ever been. A report that can disagree with the thing it measures is not a report.
  //
  //  opts = { groundAt(x,z)|null, solveY(x,z)|null, lift, surfaceOffsetM, sinkM,
  //           tilingM, uvRot, frame, latticeM }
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
    var rot = +opts.uvRot || 0;
    var skirt = STRIP_SKIRT + sink + lift;
    var i, j2;

    //The junction's own surface where no arm speaks for it: the caller's warped surface if it
    //has one (PathJunction.heightAt — what the carve actually wrote), else the fitted plane,
    //which every shipped junction record carries. Never a level: a level junction deletes a
    //road's descent across the crossing and leaves a plateau with a ramp at each end.
    var solveY = opts.solveY || function(x, z){
      return junction.y + (junction.gradeX || 0) * (x - junction.x) +
                          (junction.gradeZ || 0) * (z - junction.z);
    };
    function surfaceY(x, z, sy){
      return (groundAt ? groundAt(x, z) : ((sy != null ? sy : solveY(x, z)) + off)) + lift;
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
      _uvRotate(u, v, rot, uvA, o2);
    }

    //── the rim, in the caller's own order (it is what carries edgeOpen and the skirt) ──
    var rim = [];
    for(i = 0; i < nOut; i++){
      var p = outline[i];
      //THE RIM SAMPLES WHERE THE RIBBON SAMPLES. With a live ground that is this vertex's own
      //position: the junction's surface is warped, not flat across an arm, and _buildStrip
      //samples its junction-edge rows per column for exactly this reason. Both therefore ask the
      //same question at the same point and share an edge.
      //
      //With NO sampler (a compiled build, which reconstructs the bed from the solve rather than
      //sampling a heightfield that has not streamed in yet) there is no warp to follow: the
      //reconstruction is flat across, so the arm's CENTRELINE height at the trim is the right
      //answer and the ribbon's own reconstruction gives the same one.
      var y = groundAt ? surfaceY(p.x, p.z, p.y)
                       : surfaceY(p.cx != null ? p.cx : p.x, p.cz != null ? p.cz : p.z, p.y);
      //A RAISED road's profile hangs two kerb columns below its top, and the mouth carries them
      //(see PathJunction._mouthColumns). Drop them here so the cap's rim reproduces the kerb face
      //the ribbon draws, instead of meeting it on five vertices out of seven.
      rim.push({ x: p.x, z: p.z, y: y - (p.dropM || 0) });
    }

    //── interior lattice ──
    //An EVEN grid at the rim's own vertex spacing, clipped to the polygon and held back from its
    //edge. Even, because the whole sliver problem was rings whose arc spacing shrank with their
    //radius while the radial step stayed put; a lattice has one spacing everywhere. Held back,
    //because a lattice point that lands a centimetre inside an edge makes a triangle the flip
    //pass cannot repair — the Delaunay criterion is about circumcircles, not about aspect ratio,
    //and a point on an edge is degenerate whatever its neighbours do.
    //⚠ THE LATTICE MATCHES THE RIM'S SPACING, not the junction's size. Sizing it from the
    //footprint (reach/4) gave a 2.2 m lattice against a 1.0 m boundary on a wide junction: six
    //interior points inside a 28-vertex ring, so the triangulation had nothing to work with in
    //the middle and ear-clipping spanned it with 66:1 splinters. The rim's own edge length is
    //the right scale by definition — it is what the arms' cross-sections and the fillets were
    //both sampled at — and the median is robust against the one short edge a dedupe leaves.
    var elen = [];
    for(i = 0; i < nOut; i++){
      var nb = (i + 1) % nOut;
      elen.push(Math.hypot(rim[nb].x - rim[i].x, rim[nb].z - rim[i].z));
    }
    elen.sort(function(a, b){ return a - b; });
    var step = opts.latticeM > 0 ? opts.latticeM
             : Math.max(0.4, Math.min(3, elen[elen.length >> 1] || 1));
    var x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for(i = 0; i < nOut; i++){
      if(rim[i].x < x0) x0 = rim[i].x; if(rim[i].x > x1) x1 = rim[i].x;
      if(rim[i].z < z0) z0 = rim[i].z; if(rim[i].z > z1) z1 = rim[i].z;
    }
    //Point-in-polygon (ray crossing) and distance-to-boundary, both over the rim as it stands —
    //no star-shape assumption anywhere, which is the point of the rewrite.
    function inside(px, pz){
      var hit = false;
      for(var a = 0, b = nOut - 1; a < nOut; b = a++){
        if(((rim[a].z > pz) !== (rim[b].z > pz)) &&
           (px < (rim[b].x - rim[a].x) * (pz - rim[a].z) / (rim[b].z - rim[a].z) + rim[a].x)) hit = !hit;
      }
      return hit;
    }
    function edgeDist(px, pz){
      var best = Infinity;
      for(var a = 0; a < nOut; a++){
        var b = (a + 1) % nOut;
        var ex = rim[b].x - rim[a].x, ez = rim[b].z - rim[a].z;
        var l2 = ex * ex + ez * ez;
        var t = l2 > 0 ? ((px - rim[a].x) * ex + (pz - rim[a].z) * ez) / l2 : 0;
        t = t < 0 ? 0 : (t > 1 ? 1 : t);
        var dx = px - (rim[a].x + ex * t), dz = pz - (rim[a].z + ez * t);
        var d = dx * dx + dz * dz;
        if(d < best) best = d;
      }
      return Math.sqrt(best);
    }
    var interior = [], keepOut = step * 0.5;
    //Anchored on the junction centre rather than on the AABB, so the lattice does not shift
    //under a junction when an arm is edited and its bounding box moves.
    var gi0 = Math.floor((x0 - junction.x) / step), gi1 = Math.ceil((x1 - junction.x) / step);
    var gj0 = Math.floor((z0 - junction.z) / step), gj1 = Math.ceil((z1 - junction.z) / step);
    for(var gi = gi0; gi <= gi1; gi++){
      for(var gj = gj0; gj <= gj1; gj++){
        var px = junction.x + gi * step, pz = junction.z + gj * step;
        if(!inside(px, pz) || edgeDist(px, pz) < keepOut) continue;
        interior.push({ x: px, z: pz, y: surfaceY(px, pz, null) });
      }
    }

    var T = _triangulate(rim, interior);
    if(!T) return null;

    var nSurface = nOut + interior.length;
    var skirtBase = nSurface;
    var nV = nSurface + nOut;
    var posA = new Float32Array(nV * 3);
    var uvA = new Float32Array(nV * 2);
    for(i = 0; i < nSurface; i++){
      var q = T.points[i];
      posA[i * 3] = q.x; posA[i * 3 + 1] = q.y; posA[i * 3 + 2] = q.z;
      uvAt(q.x, q.z, i * 2, uvA);
    }

    //Skirt ring, hung off the rim: pushed radially outward and dropped, which is the strip's
    //buried-edge trick one axis around. The drop is from the RIM VERTEX'S OWN height, so it
    //follows the warped cap rather than a global plane.
    for(i = 0; i < nOut; i++){
      var rx = posA[i * 3], ry = posA[i * 3 + 1], rz = posA[i * 3 + 2];
      var ox = rx - junction.x, oz = rz - junction.z;
      var ol = Math.sqrt(ox * ox + oz * oz) || 1;
      var sx = rx + (ox / ol) * 0.4, sz = rz + (oz / ol) * 0.4;
      var si = skirtBase + i;
      posA[si * 3] = sx;
      //Reaches for the ground where the ground has fallen away — the same rule the ribbon's own
      //buried columns follow, and the reason a junction on a crest no longer has a lip hanging in
      //mid-air with daylight under it.
      posA[si * 3 + 1] = _skirtY(ry, skirt, groundAt ? groundAt(sx, sz) : null, lift);
      posA[si * 3 + 2] = sz;
      uvAt(sx, sz, si * 2, uvA);
    }

    //Which boundary segments get a skirt: the OPEN sides only. A segment whose two ends belong
    //to the same arm is that arm's MOUTH — the road carries on through there, and hanging a
    //buried lip across it would wall off the very opening the cap exists to serve (and fight the
    //ribbon's own skirt for the same pixels). The gaps BETWEEN arms face bare terrain, and those
    //are the ones that need burying.
    var band = [], nBand = 0;
    for(i = 0; i < nOut; i++){
      j2 = (i + 1) % nOut;
      //capOutline says so directly (`edgeOpen`), because it is the only place that knows: a
      //corner FUSED between two overlapping arms belongs to both mouths at once, and no
      //per-vertex key can express that. The key rule stays as the fallback for an outline built
      //by an older caller: keyed on the ARM, not the route, since a road passing through
      //contributes two arms with the same pathId and the side between them is open ground.
      var open;
      if(outline[i].edgeOpen != null) open = !!outline[i].edgeOpen;
      else {
        var ka = outline[i].armKey || outline[i].pathId;
        var kb = outline[j2].armKey || outline[j2].pathId;
        open = !(ka && ka === kb);
      }
      band.push(open); if(open) nBand++;
    }

    var nTri = T.tris.length / 3 + nBand * 2;
    var idxA = new (nV > 65535 ? Uint32Array : Uint16Array)(nTri * 3);
    var oi = 0;
    //⚠ WINDING. _triangulate emits every triangle facing the sky (see its orientation note), so
    //there is now ONE place that decides this instead of the four the fan needed. Backface
    //culling makes the wrong winding invisible in the buffers and an obvious hole on screen.
    for(i = 0; i < T.tris.length; i++) idxA[oi++] = T.tris[i];

    for(i = 0; i < nOut; i++){
      if(!band[i]) continue;
      j2 = (i + 1) % nOut;
      var r0 = i, r1 = j2, k0 = skirtBase + i, k1 = skirtBase + j2;
      //(rim, rim, skirt) — NOT (rim, skirt, rim). With the outline in increasing-bearing order
      //the latter faces INWARD and is culled from outside, which is why the skirt was there in
      //the buffers and invisible on screen.
      idxA[oi++] = r0; idxA[oi++] = r1; idxA[oi++] = k0;
      idxA[oi++] = r1; idxA[oi++] = k1; idxA[oi++] = k0;
    }
    return { pos: posA, uv: uvA, idx: idxA,
             //The layout, so no caller has to reconstruct it. `nSurface` is what a "does the
             //terrain stand over the cap" measurement must walk; the skirt is meant to be buried
             //and reads as buried.
             nSurface: nSurface, rimStart: 0, rimCount: nOut,
             interiorStart: nOut, interiorCount: interior.length,
             skirtStart: skirtBase, latticeM: step,
             //Triangles are surface-first, then the skirt bands — so `surfaceTris` also names
             //where in `idx` one ends and the other begins.
             surfaceTris: T.tris.length / 3, skirtTris: nBand * 2 };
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
      //A stale entry (the terrain material was edited/replaced) held three full-size copies of
      //its maps on the GPU for the rest of the session. Free them once the rebuild that asked
      //for this replacement has swapped the strips over (dispose is never destructive: a strip
      //still drawing the old material would just re-upload).
      if(cached){
        var stale = cached;
        setTimeout(function(){
          [stale.map, stale.normalMap, stale.roughnessMap, stale.metalnessMap].forEach(function(t){ if(t) t.dispose(); });
          stale.dispose();
        }, 2000);
      }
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
      //KIT PIECES ARE SOLID, BENT AS THEY ARE DRAWN. A kit piece is not a placed instance, so the
      //physics engine never saw it: a railway's ballast and sleepers were walked through, and a
      //collision mesh set on the kit asset did nothing (nor followed the bend). Each route's pieces
      //now hand ObjectPhysics a triangle mesh in world space, bent with the same placements, scale
      //and bed: the asset's collision mesh where it has one (collider 'mesh'), else its drawn solid
      //faces. Phantom assets give none.
      var routeColliders = [];
      this.clear(director);
      var groundAt = (ctx && ctx.groundAt) || null;
      //Kit roads flatten the terrain's material relief under their pieces (road relief field).
      var rst = _reliefState(director), PSr = ALand.runtime.terrain.PathSolve;
      rst.bands = [];
      for(var rb = 0; rb < (routes || []).length; rb++){
        var rr = routes[rb];
        if(!rr || !rr.solve || !this.flattensRelief(rr.params)) continue;
        //The band: the kit's drawn width, or the road's own width under a strip or paint.
        var hw = (rr.placements && rr.placements.length) ? _kitHalfWidth(rr, ctx && ctx.resolveAsset) : 0;
        if(rr.params && rr.params.materialId) hw = Math.max(hw, (rr.params.widthM || 3) / 2);
        if(!(hw > 0)) continue;
        rst.bands.push({ solve: rr.solve, halfW: hw, carve: PSr.bridgeWeight ? PSr.bridgeWeight(rr.solve) : null });
      }
      //…and painted trails whose texture follows the path (road paint UV field). The band reaches
      //the paint's whole extent (half-width + its blend) plus a margin, so the material never
      //switches back to world coordinates where it still shows.
      //Material names resolve to library indices at RASTERIZE time (_paintResolve): the library
      //can finish loading after the roads sync, and a trail must not stay world-aligned for ever
      //because it was drawn first.
      rst.paintSrc = [];
      for(var rp2 = 0; rp2 < (routes || []).length; rp2++){
        var rq = routes[rp2], pq = (rq && rq.params) || {};
        if(!rq || !rq.solve || !pq.materialId || pq.paintFollows === false) continue;
        rst.paintSrc.push({ solve: rq.solve, params: pq });
      }
      _paintResolve(rst, director);
      rst.dirty = true;
      //Junctions, and the solves to trim against. Resolved by the caller (which knows the
      //whole world) and handed in, so this stays a builder rather than a second place that
      //decides where roads meet.
      var junctions = (ctx && ctx.junctions) || null;
      var PJ0 = ALand.runtime.terrain && ALand.runtime.terrain.PathJunction;
      var PS0 = ALand.runtime.terrain.PathSolve;
      //ONE lift for every surface this call lays — strips and caps alike — sized for the worst
      //relief the terrain can displace by anywhere in this world (see surfaceLiftFor).
      var worstRelief = this.worstReliefFor(director);
      var solveById = {};
      for(var q = 0; q < (routes || []).length; q++){
        if(routes[q] && routes[q].solve) solveById[routes[q].pathId] = routes[q].solve;
      }
      for(var r = 0; r < (routes || []).length; r++){
        var route = routes[r];
        if(!route || !route.solve) continue;
        var sink = (route.params && route.params.sinkM) || 0;
        var groundAtS = _baseSampler(route.solve, groundAt);
        //KIT PIECES SIT ON THE SOLVED BED, NOT ON THE LIVE GROUND — in the editor as in a build.
        //A kit route carves a ballast trough under itself (PathSolve troughM), so the ground
        //there is deliberately BELOW the surface; conforming to it would drop the track into
        //its own trough and undo the clearance. The bed is also the smooth, grade-limited
        //profile, so rails run as clean lines instead of tracing every texel of the terrain.
        //The texture strip keeps `groundAtS`: paint belongs ON the ground.
        var kitAtS = groundAt ? _baseSampler(route.solve, null) : groundAtS;
        //EDGE BLEND (params.edgeBlend): where the flanks look for the ground. The editor has the
        //real ground (`groundAt`, the lod-0 authoring surface); a build has none at load, so it
        //reads the strip of ground heights compile shipped beside the solve (route.edgeGround —
        //see edgeProfile). Neither → no blend, and the piece sits exactly as before.
        var rp = route.params || {}, edgeGroundAt = null, edgeFalloff = 0, edgeTrough = null;
        if(rp.edgeBlend && route.placements && route.placements.length){
          edgeFalloff = rp.edgeBlendM > 0 ? rp.edgeBlendM : EDGE_BLEND_DEFAULT_M;
          if(groundAt){
            edgeGroundAt = function(at, lat, x, z){ return groundAt(x, z); };
          } else if(route.edgeGround){
            edgeGroundAt = _edgeProfileSampler(route.edgeGround, route.solve);
          }
          edgeTrough = ALand.runtime.terrain.PathSolve.troughAt(route.solve);
        }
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
          var stripLift = this.surfaceLiftFor(route.surface, worstRelief, route.params);
          var sgeo = _buildStrip(route.solve, route.params || {}, route.surface._tilingM || 8,
                                 groundAtS, stripLift,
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
          //⚠ SINK NEVER BURIES A PIECE. Sink (default 4 cm) was sized for a ballast slab: push it
          //into its bed so no daylight shows under it. A 2-3 cm paving stone sunk 4 cm is simply
          //underground, and the terrain's material relief covers what is left in spots. So the
          //route sinks at most KIT_SINK_MAX_FRAC of its THINNEST piece — one number for the whole
          //route, so mixed pieces keep their bases level and a pier still meets the deck underside.
          var pieceSink = sink;
          //Per-node sink on top (the node panel's Sink): an explicit override, so the thin-piece
          //cap below does not apply to it — a negative node sink lifts a stretch proud.
          var nodeSinkAt = ALand.runtime.terrain.PathSolve.nodeSinkAt(route.solve);
          for(var sa in byAsset){
            if(!byAsset.hasOwnProperty(sa) || byAsset[sa][0].pier) continue;
            var sAsset = ctx.resolveAsset(sa);
            if(!sAsset || !sAsset.scene) continue;
            var sEnt = _protosFor(sAsset), sSc = (sAsset.config && sAsset.config.scale) || 1;
            var thick = (sEnt.maxY - sEnt.minY) * sSc;
            if(thick > 0) pieceSink = Math.min(pieceSink, KIT_SINK_MAX_FRAC * thick);
          }
          for(var aid in byAsset){
            if(!byAsset.hasOwnProperty(aid)) continue;
            var asset = ctx.resolveAsset(aid);
            if(!asset || !asset.scene) continue;
            var entry = _protosFor(asset);
            var scale = (asset.config && asset.config.scale) || 1;
            var edge = null;
            if(edgeGroundAt){
              edge = { falloff: edgeFalloff, minX: entry.minX * scale, maxX: entry.maxX * scale,
                       groundAt: edgeGroundAt, trough: edgeTrough };
            }
            var OCk = ALand.runtime.ObjectColliders, acfg = asset.config || {};
            var solidKit = !OCk || OCk.ruleOf(asset, acfg) !== 'phantom';
            var ownCollider = solidKit && acfg.collider === 'mesh' && asset._colliderScene ? _colliderProtosFor(asset) : null;
            if(ownCollider){
              for(var cq = 0; cq < ownCollider.length; cq++){
                var cgeo2 = _bendProto(route.solve, ownCollider[cq], byAsset[aid], scale, entry.minY, pieceSink, kitAtS, entry.maxY, null, nodeSinkAt);
                if(cgeo2 && cgeo2.index) routeColliders.push({ pathId: route.pathId, positions: cgeo2.attributes.position.array, indices: cgeo2.index.array, tag: acfg.surfaceType || 'default' });
              }
            }
            for(var q = 0; q < entry.protos.length; q++){
              var geo = _bendProto(route.solve, entry.protos[q], byAsset[aid], scale, entry.minY, pieceSink, kitAtS, entry.maxY, edge, nodeSinkAt);
              if(!geo) continue;
              if(solidKit && !ownCollider && geo.index && !(OCk && OCk.seeThrough && [].concat(entry.protos[q].material).every(OCk.seeThrough))){
                routeColliders.push({ pathId: route.pathId, positions: geo.attributes.position.array, indices: geo.index.array, tag: acfg.surfaceType || 'default' });
              }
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

      if(ALand.runtime.ObjectPhysics && ALand.runtime.ObjectPhysics.setRouteMeshes){
        ALand.runtime.ObjectPhysics.setRouteMeshes(routeColliders);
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
          //With no live ground (a compiled build) the interior lattice still has to know the
          //junction's own graded surface — the plane WARPED back to each arm, which is what the
          //carve wrote. Without it the cap would reconstruct off the bare plane and step at every
          //mouth by (cross-slope x half-width).
          solveY: function(x, z){ return PJ.heightAt(jn, x, z); },
          lift: this.surfaceLiftFor(owner.surface, worstRelief, owner.params),
          surfaceOffsetM: (oSolve.params && oSolve.params.surfaceOffsetM) || 0,
          sinkM: (owner.params && owner.params.sinkM) || 0,
          tilingM: PS0.tilingFor(oSolve, owner.surface._tilingM || 8),
          uvRot: +(owner.params && owner.params.uvRot) || 0,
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

    //HOW FAR A ROAD'S SURFACE IS DRAWN ABOVE ITS ROADBED. ⚠ ONE DEFINITION, FOUR READERS: the
    //strip, the cap, the navmesh (`bed + this` is the height you stand at) and junctionReport
    //all call THIS. They were not one definition, and the difference was the bug: a 0.45 relief
    //material lifts the road 0.245 m, the avatar walked the macro heightfield underneath it, and
    //stood buried to the knee in a road that looked perfectly solid. It had drifted back into
    //four inline copies of `_dispM * 0.5` since; there is one again, and it returns the WHOLE
    //lift (STRIP_LIFT included) so a caller cannot forget half of it.
    //
    //The lift is not decoration. terrain.vert displaces the ground by Σ wᵢ·(hᵢ−0.5)·reliefᵢ —
    //zero-mean about the macro surface getHeightAt reports — so a strip laid exactly on that
    //surface has the ground's own bumps coming through it in elliptical patches. Clearing them
    //needs HALF THE RELIEF OF WHATEVER IS PAINTED THERE.
    //
    //⚠ AND THAT IS NOT THE ROAD'S OWN MATERIAL. This used to allow `0.5 · reliefRoad`, which is
    //exact only where the splat is 100% road — true down the middle of a ribbon and false at its
    //edge, where the paint feathers out and a neighbour's relief blends in. A 0.45-relief dirt
    //beside a 0.15-relief cobble pokes 0.225 m up through a 0.075 m allowance, and the terrain
    //visibly laps over the outer metre of the road on any cross-slope. `worstReliefM` is the
    //largest relief the terrain can displace by anywhere (the director's material library max),
    //and the lift is sized for it. Omitted, it falls back to the material's own — the old
    //behaviour, for a caller that has no library to ask.
    surfaceLiftFor: function(material, worstReliefM, params){
      //A route that flattens the relief under itself (flattensRelief) has the plain heightfield
      //under its strip — nothing to clear but z-fighting. Lifting it by half the worst relief
      //anyway stood every "worn-in" trail ABOVE the grass beside it: −8 cm of carve under
      //+9.5 cm or more of lift is a ridge, not a rut.
      if(params && this.flattensRelief(params)) return STRIP_LIFT;
      var disp = (material && material._dispM != null) ? material._dispM : 0.15;
      if(worstReliefM > disp) disp = worstReliefM;
      return STRIP_LIFT + disp * 0.5;
    },

    //HOW FAR THE RIBBON'S SURFACE DIVES AT AN OPEN ROUTE'S ENDS, so the road runs out under the
    //grass instead of stopping on a blunt cross-section. Companion to surfaceLiftFor and here for
    //the same reason: the navmesh has to know the shape the ribbon is actually drawn in, and
    //STRIP_SKIRT is this module's constant. PathSolve.endDiveAt applies the fade to it.
    //⚠ The whole burial depth, sink included — the outer columns and the ends tuck to the same
    //place, which is what makes the end of a road look like its edge seen end-on.
    endDiveFor: function(params){ return _endDiveFor(params); },

    //WHAT A ROAD IS MADE OF UNDERFOOT — the surfaceType tags its navmesh patches carry, so a
    //footstep on a deck sounds like the deck. Companion to surfaceLiftFor/endDiveFor, and for the
    //same reason: the editor bake and a compiled build must hand PathNav the same answer.
    //  tag     — the road's own strip material (params.materialId → its surfaceType), or null
    //  deckTag — the kit's pieces (the most-laid non-pier asset with a surfaceType), else `tag`
    //THE BUG THIS CLOSES (David, 2026-11-26): surfaceChords stamped every bridge deck 'wood' and
    //every raised approach 'default', whatever the road was built of. Those patches sit at the
    //drawn surface, level with or above the kit's own collider, so groundAt took THEM — and a
    //visitor running a stone bridge heard bare earth wherever the ray slipped between planks.
    //  movement — the strip material's resolved movement (core/movement.resolveMovement, its own
    //            `movement` overrides honoured), or null when the material names no surface. A
    //            road is FOOTING as well as a sound: a cobbled street over a bog must not take a
    //            bog's sink, and the bake, the live derivation and the footprints all read this.
    //`resolveAsset(id)` → asset | null (optional; without it there is no kit to read).
    footTagsFor: function(director, route, resolveAsset){
      var p = (route && route.params) || {}, tag = null, src = null;
      var mid = p.materialId;
      if(mid){
        var lib = director && director.materialLibrary;
        var idx = (lib && lib.getIndex) ? lib.getIndex(mid) : undefined;
        var lm = (idx !== undefined && lib.materials) ? lib.materials[idx] : null;
        if(lm && (lm.surfaceType || lm.movement)) src = lm;
        if(!src){
          var mats = (director && director.mapJson && director.mapJson.materials) || [];
          for(var i = 0; i < mats.length; i++){
            if(mats[i] && mats[i].name === mid && (mats[i].surfaceType || mats[i].movement)){ src = mats[i]; break; }
          }
        }
        if(src && src.surfaceType) tag = src.surfaceType;
      }
      var MVf = ALand.core && ALand.core.movement;
      var movement = (src && MVf && MVf.resolveMovement)
        ? MVf.resolveMovement({ surfaceType: src.surfaceType, movement: src.movement }) : null;
      var deckTag = null, pl = (route && route.placements) || [];
      if(pl.length && resolveAsset){
        var count = {}, best = 0;
        for(var k = 0; k < pl.length; k++){
          if(!pl[k] || pl[k].pier || !pl[k].assetId) continue;   //a pier is under the deck, not on it
          count[pl[k].assetId] = (count[pl[k].assetId] || 0) + 1;
        }
        for(var aid in count){
          if(!count.hasOwnProperty(aid) || count[aid] <= best) continue;
          var a = resolveAsset(aid), st = a && a.config && a.config.surfaceType;
          if(st){ deckTag = st; best = count[aid]; }
        }
      }
      return { tag: tag, deckTag: deckTag || tag, movement: movement };
    },

    //The edge-blend ground strip a BUILD ships for one route (see _edgeProfileSampler). `offs`
    //are the lateral offsets to sample (metres, ascending — compile picks the flanks' bands);
    //`groundAt(x, z)` the authoring ground. Values are cm above the bed, null where no ground.
    edgeProfile: function(solve, offs, groundAt, ds){
      var PS = ALand.runtime.terrain.PathSolve;
      ds = ds > 0 ? ds : EDGE_PROFILE_DS;
      var n = Math.max(2, Math.floor(solve.length / ds) + 1), h = new Array(n * offs.length);
      for(var k = 0; k < n; k++){
        var f = PS.frameAt(solve, Math.min(solve.length, k * ds));
        for(var j = 0; j < offs.length; j++){
          var g = groundAt(f.x + f.rightX * offs[j], f.z + f.rightZ * offs[j]);
          h[k * offs.length + j] = (g === g) ? Math.round((g - f.y) * 100) : null;
        }
      }
      return { ds: ds, offs: offs.slice(), n: n, h: h };
    },
    EDGE_BLEND_DEFAULT_M: EDGE_BLEND_DEFAULT_M,
    _edgeProfileSampler: _edgeProfileSampler,      //exported for the Node checks

    //The largest vertex-displacement amplitude any terrain material in this world can apply,
    //which is the excursion a road surface has to clear. Cached on the director and invalidated
    //by the library's material count — relief only changes on import or in the material editor,
    //both of which go through addMaterial/updateMaterial.
    worstReliefFor: function(director){
      var lib = director && director.materialLibrary;
      if(!lib || !lib.dispScale) return 0;
      var n = lib.materials ? lib.materials.length : lib.dispScale.length;
      var c = director._routeWorstRelief;
      if(c && c.n === n && c.ref === lib) return c.v;
      var worst = 0;
      for(var i = 0; i < n; i++){
        //A material with no height map displaces nothing, whatever its stored amplitude says.
        if(lib.hasHeight && !lib.hasHeight[i]) continue;
        var d = lib.dispScale[i];
        if(d > worst) worst = d;
      }
      director._routeWorstRelief = { n: n, ref: lib, v: worst };
      return worst;
    },

    //How much of a kit piece's plan rectangle its mesh actually COVERS seen from above, 0..1, or
    //null when the model is not loaded. A ballast slab is ~1; paving stones, cobbles or
    //stepping slabs laid with gaps are well under. The editor decides from this whether a kit
    //earns a ballast trough (layer-bridge/routes.js _routeTrough): a trough is the right call
    //under a slab that hides it and the wrong one under stones whose gaps show the pit — they
    //look like they hover over it.
    //Does this route draw its texture as a raised STRIP MESH (true), or only as paint in the
    //terrain under it (false)? params.textureAs: 'strip' | 'paint'; unset → a Both route
    //(kit pieces over a texture) paints only — the texture is the ground under the pieces, and
    //a strip there is a second surface with a skirt diving into the dirt round every stone —
    //while a Texture route keeps its strip, as it always has. The editor and RouteScene both
    //ask this, so a build draws exactly what the editor did.
    //Does this route flatten the terrain's material relief under itself (the road relief field)?
    //Every route with a surface — kit pieces, a strip, or paint — unless it says Keep
    //(params.flattenRelief === false). A worn trail is compacted ground, and a strip or a stone
    //can only sit right on ground that is drawn where the heightfield says it is.
    flattensRelief: function(params){
      var p = params || {};
      if(p.flattenRelief === false) return false;
      return !!((p.kitId && p.surface !== 'texture') || p.materialId);
    },

    stripFor: function(params){
      var p = params || {};
      if(!p.materialId) return false;
      if(p.textureAs === 'paint') return false;
      if(p.textureAs === 'strip') return true;
      return p.surface !== 'both';
    },

    topCoverageFor: function(asset){
      if(!asset || !asset.scene) return null;
      return _topCoverage(_protosFor(asset), TOP_COVER_GRID);
    },
    _topCoverage: _topCoverage,                    //exported for the Node checks
    _topMask: _topMask,
    //A kit road's per-point "stone or gap" answer for the footing (PathNav.pointSampler reads it
    //as route.pieces). Null for a route with no kit pieces.
    footPiecesFor: _footPieces,
    //The road relief field (see its banner): per-frame tick, CPU weight, and the pure rasterizer
    //for the Node checks.
    reliefTick: _reliefTick,
    reliefWeightAt: _reliefWeightAt,
    _reliefRasterize: _reliefRasterize,
    _paintUVRasterize: _paintUVRasterize,
    _paintResolve: _paintResolve,
    PAINTUV_N: PAINTUV_N, PAINTUV_HALF: PAINTUV_HALF, _curvatures: _curvatures,
    _reliefState: _reliefState,
    RELIEF_HALF: RELIEF_HALF, RELIEF_N: RELIEF_N,

    //Pure, so the index packing can be pinned from Node. This IS the function _bendProto calls.
    packIndicesByMaterial: _packIndicesByMaterial,

    //The bend itself, so a Node check can stand a pier up and measure it (needs only a
    //Vector3 with fromBufferAttribute/applyMatrix4/multiplyScalar from the caller's THREE).
    bendProtoForTest: _bendProto,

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

    //The buried-lip depth rule, pure, so "the skirt stops in mid-air" can be pinned.
    skirtYForTest: _skirtY,

    //The cap's planar triangulator, pure, so its winding and its shape quality can be driven
    //from Node without a junction to wrap around it.
    triangulateForTest: _triangulate,
    buildCapForTest: _buildCap,

    //The texture strip itself, so the junction TRIM can be pinned on real geometry rather
    //than on a restatement of the rule.
    buildStripForTest: _buildStrip
  };
})();
