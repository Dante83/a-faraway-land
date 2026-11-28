//ObjectPhysics — placed objects as REAL collision shapes, behind the same resolveBody query.
//
//ObjectColliders (2026-10-14) pushes a 2D circle out of upright boxes and trunk cylinders. It
//cannot climb (a rock is a wall or nothing), it ignores tilt, and an uploaded collision mesh
//collides as its bounding box. This file answers the same question — "push this body out of
//anything solid" — with a 3D capsule against 3D shapes, so a rock's STEEP faces block and its
//GENTLE faces carry (walkSlopeDeg, the navmesh's own 50°).
//
//THE ENGINE IS AN IMPLEMENTATION DETAIL. Rapier (vendor/rapier3d-compat.mjs, wasm inlined,
//~1.65 MB gzipped) is reached ONLY from this file, through five verbs a different engine could
//provide just as well: create a shape, place it, remove it, contact a capsule, cast a capsule.
//Box3D (box3d.js) was the other candidate (2026-10-15); swapping means rewriting this file.
//
//QUERIES ONLY. There is no simulation and nothing here steps the world. The walking LAWS stay
//the controllers' (step-up, traction, slide — a-land answers, the avatar moves); Rapier's own
//KinematicCharacterController is deliberately not used, or swapping engines would change how
//walking feels. Dynamic bodies (dropped, rolling things) would add addBody/step here later.
//
//THE BROAD PHASE IS OURS. Every query has to walk the instances near the body anyway — an
//instance can be re-grounded by a terrain edit (its entry.xf matrix changes in place), placed
//late (_xfSrc), or start floating (_held; those are solid too, tested at their live pose) — so that walk IS the candidate filter, the same 8 m
//hash ObjectColliders uses, and Rapier only does the narrow phase (collider.contactShape /
//castShape, which need no world.step()). Colliders are created LAZILY for the cells a body
//visits and evicted when unused, so a 5 000-tree forest costs only the trees near someone.
//
//THE SHAPE, per asset (one rule, colliderKindOf, shared with ObjectColliders and the inspector):
//  auto, solid  — the CONVEX HULL OF EACH PART OF THE RENDER MESH (its support points:
//          supportPoints), of its solid faces only: see-through ones (grass cards, leaves) are air.
//          A rock collides as the rock; its gentle shoulders are footing (groundAt). Falls back to
//          the measured box only for a mesh too thin to hull.
//  trunk — a cylinder from the measured trunk radius, the full height of the asset. Auto picks
//          it for things that sway AND have a distinct trunk (ObjectColliders' TRUNK_MAX_RATIO);
//          grass and bushes get none — you brush through them.
//  mesh  — the uploaded collision mesh (asset._colliderScene), ONE CONVEX HULL PER MESH PART.
//          A concave rock must be uploaded as several parts; the Collision tab will say so.
//  none  — nothing.
//
//FOOTING: groundAt answers "the highest walkable object surface within Step Up" off the same
//shapes; NavmeshQueryCore.groundAt takes it like a surface patch. So the shape that blocks is
//the shape that carries, with nothing baked.
//Every shape lives in the instancer's local frame (up-axis correction × node matrix — exactly
//what ObjectInstancer gives protos[].cl) and is placed with the instance's own entry.xf.
//
//Not loaded or not ready → TerrainDirector.resolveBody falls back to ObjectColliders, so a page
//without this file (or before the wasm lands) keeps the old push-out.

ALand.runtime.ObjectPhysics = (function(){
  var CELL_M = 8;                 //spatial hash cell (same as ObjectColliders)
  var ITER = 4;                   //push-out passes
  var WALK_SLOPE_DEG = 50;        //default: a face this flat or flatter carries (navmesh's cos 50°)
  var OVERHEAD_NY = -0.7;         //a contact facing this far DOWN is a ceiling: not a wall either
  var CARRY_SLACK_M = 0.05;       //a walkable face carries if it rises ≤ Step Up + this under the body
  var DEEP_M = 50;                //how far down the sideways-only fallback probe reaches
  var MAX_LIVE = 6000;            //colliders alive before the least recently used are evicted
  var EVICT_AGE = 240;            //…queries since a collider was last near anything
  var HULL_MAX_PTS = 256;         //per part: decimate denser collision meshes before hulling
  var MAX_AUTO_PARTS = 24;        //Auto: hull each mesh part on its own, up to this many parts
  //THE EXACT MESH, for what the shell cannot carve (David, 2026-11-27: an invisible wall in a canyon,
  //ALoveableAvatar.debug.wall() naming a rock's instance where nothing stood). Two ways the shell failed:
  //  * TOO BIG TO SHELL: past SHELL_MAX_PIECES the tiles grow, and after five tries shellParts gives up
  //    and the asset fell back to ONE HULL OF THE WHOLE MODEL: a canyon piece became a solid block
  //    across its own passage, an arch a slab across its opening.
  //  * PLACED LARGER: the shell's tiles are sized at the asset's own scale; an instance at 10x stretches
  //    every piece 10x, and a 2.5 m piece became 25 m of hull bridging every opening under it.
  //Either way the asset now collides as its SOLID TRIANGLES (a Rapier trimesh: the route kits' shape,
  //walked on and pushed out of the same way), exact in every concavity. Hollow, like the shell: a
  //body cannot get inside a closed mesh it is pushed out of. Capped: a mesh over this many solid
  //triangles keeps the hulls (a trimesh is built per nearby instance).
  var MESH_MAX_TRIS = 200000;
  var MESH_SCALE_SLACK = 1.5;     //an instance's shell piece may stretch to this x SHELL_MAX_M before the mesh takes over

  var R = null, world = null, loading = null, failed = false;
  var byHandle = {};              //collider handle -> { entry, i }
  var entries = [];               //every entry holding colliders (for eviction + orphan sweep)
  var live = 0, tick = 0;
  var cosWalkDefault = Math.cos(WALK_SLOPE_DEG * Math.PI / 180);

  //Where the vendored engine lives, relative to this script (editor: /src/js/…; dist: ./lib/…; a bundle: vendor/ beside it).
  var ENGINE_URL = (function(){
    try {
      var s = typeof document !== 'undefined' && document.currentScript && document.currentScript.src;
      if(s && /runtime\/objects\/ObjectPhysics\.js(\?.*)?$/.test(s)) return s.replace(/runtime\/objects\/ObjectPhysics\.js(\?.*)?$/, 'vendor/rapier3d-compat.mjs');
      //A single-file bundle (dist/a-land.vX.min.js): the engine sits in vendor/ beside it.
      if(s) return new URL('vendor/rapier3d-compat.mjs', s).href;
    } catch(e){}
    return null;
  })();

  //Load + init the engine once. `src` = a URL, or an already-imported module (Node tests).
  //Resolves true when queries will use it; false (and stays false) when it could not load.
  var dynImport = function(u){ return (new Function('u', 'return import(u)'))(u); };

  function ready(src){
    if(R) return Promise.resolve(true);
    if(failed) return Promise.resolve(false);
    if(loading) return loading;
    var mod;
    if(src && typeof src === 'object') mod = Promise.resolve(src);
    else {
      var url = src || ENGINE_URL;
      if(!url){ failed = true; return Promise.resolve(false); }
      //A classic script may still import() a module. The URL is only known at runtime (it is
      //relative to this script, which differs between the editor and a build).
      //⚠ The import() is built from a STRING on purpose. Vite's dev server rewrites any import()
      //it can see in a served file (`/* @vite-ignore */` only silences the warning) and adds a
      //static `import … from "/@vite/client"` at the top, so this CLASSIC script failed to parse
      //and ObjectPhysics never existed in the editor (2026-10-15). Hidden in a string, Vite
      //leaves the file alone.
      mod = dynImport(url);
    }
    loading = mod.then(function(m){
      m = (m && m.init) ? m : (m && m['default']) || m;
      return Promise.resolve(m.init()).then(function(){
        R = m;
        world = new R.World({ x: 0, y: -9.81, z: 0 });
        return true;
      });
    })['catch'](function(err){
      failed = true;
      if(typeof console !== 'undefined') console.warn('[a-land] physics engine failed to load; objects use the simple push-out', err);
      return false;
    });
    return loading;
  }

  //--- shapes ---------------------------------------------------------------------------------

  //Convex parts of an uploaded collision mesh, in the instancer's local frame. Reads only
  //traverse / matrixWorld.elements / position arrays, so Node fixtures can stand in for THREE.
  function hullPartsOf(colliderScene, upAxis){
    var parts = [];
    if(!colliderScene) return parts;
    if(colliderScene.updateMatrixWorld) colliderScene.updateMatrixWorld(true);
    colliderScene.traverse(function(o){
      if(!o.isMesh || !o.geometry || !o.geometry.attributes || !o.geometry.attributes.position) return;
      var pos = o.geometry.attributes.position, n = pos.count;
      if(!n) return;
      var el = o.matrixWorld && o.matrixWorld.elements;
      var stride = Math.max(1, Math.ceil(n / HULL_MAX_PTS));
      var out = [];
      for(var i = 0; i < n; i += stride){
        var vx = pos.getX ? pos.getX(i) : pos.array[i * 3];
        var vy = pos.getY ? pos.getY(i) : pos.array[i * 3 + 1];
        var vz = pos.getZ ? pos.getZ(i) : pos.array[i * 3 + 2];
        var x = vx, y = vy, z = vz;
        if(el){
          x = el[0] * vx + el[4] * vy + el[8] * vz + el[12];
          y = el[1] * vx + el[5] * vy + el[9] * vz + el[13];
          z = el[2] * vx + el[6] * vy + el[10] * vz + el[14];
        }
        //ObjectInstancer's up-axis correction: Rx(−90°) for Z-up assets, (x, y, z) → (x, z, −y).
        if(upAxis === 'z'){ var t = y; y = z; z = -t; }
        out.push(x, y, z);
      }
      if(out.length >= 12) parts.push(Float32Array.from(out));   //a hull needs 4 points
    });
    return parts;
  }

  //SUPPORT POINTS: the farthest vertex in each of SUPPORT_DIRS directions. Every one is a true
  //vertex of the convex hull, so their hull hugs the mesh's (a rock loses nothing you could
  //walk into), and an instance then hulls ≤ 128 points instead of the whole mesh — measured
  //0.5 ms for 300 points, 7 ms for 5 000, per instance. Computed once per asset, in JS, so it
  //does not care which engine builds the hull.
  var SUPPORT_DIRS = (function(){
    var d = [], n = 128, ga = Math.PI * (3 - Math.sqrt(5));
    for(var i = 0; i < n; i++){
      var y = 1 - (i + 0.5) * 2 / n, r = Math.sqrt(1 - y * y), a = i * ga;
      d.push(Math.cos(a) * r, y, Math.sin(a) * r);
    }
    return d;
  })();
  function supportPoints(pts){
    var keep = {}, out = [];
    for(var k = 0; k < SUPPORT_DIRS.length; k += 3){
      var dx = SUPPORT_DIRS[k], dy = SUPPORT_DIRS[k + 1], dz = SUPPORT_DIRS[k + 2];
      var best = -Infinity, bi = -1;
      for(var i = 0; i < pts.length; i += 3){
        var v = pts[i] * dx + pts[i + 1] * dy + pts[i + 2] * dz;
        if(v > best){ best = v; bi = i; }
      }
      if(bi >= 0 && !keep[bi]){ keep[bi] = 1; out.push(pts[bi], pts[bi + 1], pts[bi + 2]); }
    }
    return Float32Array.from(out);
  }

  //Every render vertex in the instancer's local frame (through each proto's .cl, as drawn).
  function protoPoints(protos){
    var out = [];
    for(var k = 0; k < (protos || []).length; k++){
      var g = protos[k].geometry, pos = g && g.attributes && g.attributes.position;
      if(!pos) continue;
      var el = protos[k].cl && protos[k].cl.elements;
      for(var i = 0; i < pos.count; i++){
        var vx = pos.getX ? pos.getX(i) : pos.array[i * 3];
        var vy = pos.getY ? pos.getY(i) : pos.array[i * 3 + 1];
        var vz = pos.getZ ? pos.getZ(i) : pos.array[i * 3 + 2];
        if(el) out.push(el[0] * vx + el[4] * vy + el[8] * vz + el[12],
                        el[1] * vx + el[5] * vy + el[9] * vz + el[13],
                        el[2] * vx + el[6] * vy + el[10] * vz + el[14]);
        else out.push(vx, vy, vz);
      }
    }
    return out;
  }

  //The SOLID triangles of an asset (see-through faces left out unless `everything`), in the
  //instancer's local frame (through each proto's .cl, as drawn): { verts: Float32Array, idx:
  //Uint32Array, tris, plan (m, larger plan extent in model units) }, or null (no triangles / too many).
  function solidTriMesh(protos, everything){
    var OC = ALand.runtime.ObjectColliders, verts = [], idx = [], base = 0;
    var lo = [Infinity, Infinity], hi = [-Infinity, -Infinity];
    for(var k = 0; k < (protos || []).length; k++){
      var g = protos[k].geometry, pos = g && g.attributes && g.attributes.position;
      if(!pos) continue;
      var ix = g.index, n = ix ? ix.count : pos.count;
      if(!ix && pos.count % 3) continue;                       //a point cloud
      var keep = everything || !OC || !OC.solidMask ? null : OC.solidMask(protos[k]), el = protos[k].cl && protos[k].cl.elements;
      for(var i = 0; i < pos.count; i++){
        var vx = pos.getX ? pos.getX(i) : pos.array[i * 3], vy = pos.getY ? pos.getY(i) : pos.array[i * 3 + 1], vz = pos.getZ ? pos.getZ(i) : pos.array[i * 3 + 2];
        var x = el ? el[0] * vx + el[4] * vy + el[8] * vz + el[12] : vx;
        var y = el ? el[1] * vx + el[5] * vy + el[9] * vz + el[13] : vy;
        var z = el ? el[2] * vx + el[6] * vy + el[10] * vz + el[14] : vz;
        verts.push(x, y, z);
        if(x < lo[0]) lo[0] = x; if(x > hi[0]) hi[0] = x; if(z < lo[1]) lo[1] = z; if(z > hi[1]) hi[1] = z;
      }
      for(var t = 0; t + 2 < n; t += 3){
        var a = ix ? (ix.getX ? ix.getX(t) : ix.array[t]) : t, b = ix ? (ix.getX ? ix.getX(t + 1) : ix.array[t + 1]) : t + 1, c = ix ? (ix.getX ? ix.getX(t + 2) : ix.array[t + 2]) : t + 2;
        if(keep && !(keep[a] && keep[b] && keep[c])) continue;
        idx.push(base + a, base + b, base + c);
        if(idx.length / 3 > MESH_MAX_TRIS) return null;
      }
      base += pos.count;
    }
    if(!idx.length) return null;
    return { verts: Float32Array.from(verts), idx: Uint32Array.from(idx), tris: idx.length / 3, plan: Math.max(hi[0] - lo[0], hi[1] - lo[1]) };
  }

  function _planBound(parts){
    var b = 0;
    for(var p = 0; p < parts.length; p++){
      var a = parts[p];
      for(var i = 0; i < a.length; i += 3){ var d = a[i] * a[i] + a[i + 2] * a[i + 2]; if(d > b) b = d; }
    }
    return Math.sqrt(b);
  }

  //The asset's shape in the instancer's local frame, or null for none.
  //  { kind:'box', c:[x,y,z], h:[x,y,z] } | { kind:'trunk', c, r, hh } | { kind:'hulls', parts:[Float32Array] }
  //plus `bound` (plan radius from the local origin, for the cell reach) and `cosWalk`.
  //`cfgOverride` = a draft config (the Collision tab previews before it saves).
  function describe(entry, cfgOverride){
    var OC = ALand.runtime.ObjectColliders;
    var asset = entry.assetRef, cfg = cfgOverride || (asset && asset.config) || {};
    //walkOn:false is the Collision tab's Walkable switch off: no face carries (n.y never reaches 2).
    var cosWalk = cfg.walkOn === false ? 2
                : cfg.walkSlopeDeg > 0 ? Math.cos(cfg.walkSlopeDeg * Math.PI / 180) : cosWalkDefault;
    var rule = OC ? OC.ruleOf(asset, cfg) : 'auto';
    if(rule === 'phantom') return null;
    if(cfg.collider === 'mesh' && asset && asset._colliderScene){
      var parts = hullPartsOf(asset._colliderScene, cfg.upAxis);
      if(parts.length) return { kind: 'hulls', parts: parts, bound: _planBound(parts), cosWalk: cosWalk, source: 'mesh' };
    }
    var m = OC && OC.measure(entry.protos, cfg, entry.baseScale, rule);
    if(!m || m.kind === 'none') return null;
    var cy = (m.minY + m.maxY) / 2, hy = (m.maxY - m.minY) / 2;
    if(m.kind === 'trunk') return { kind: 'trunk', c: [m.cx, cy, m.cz], r: m.r, hh: hy, bound: m.bound, cosWalk: cosWalk };
    //PRIMITIVES placed on the Collision tab (collider 'parts', ObjectColliders.partsOf).
    if(m.parts) return { kind: 'compound', parts: m.parts, bound: m.bound, cosWalk: cosWalk, source: 'parts', partsCarry: m.partsCarry || 1 };
    //AUTO on something solid: the convex hull of the mesh you SEE, not its bounding box — a rock
    //collides as the rock, and its gentle shoulders carry you (groundAt). Auto is stored as
    //collider 'box' (the name predates the hull).
    //ONE HULL PER MESH PART, of its SOLID faces only (ObjectColliders.solidPointsOf). One hull
    //round a whole model filled the air between its parts — the gap between a ruin's walls, the
    //space under a bench's seat between its legs — and see-through faces (grass cards, leaves)
    //turned a clump of grass into a dome you walked into and sat on, a tree into a cone round its
    //canopy (2026-11-08). A model of very many parts is hulled whole, as before.
    //THE SHELL first (ObjectColliders.shellParts): the solid surface as many small pieces, so air in a
    //concavity - a doorway, under a canopy, an arch's opening - does not collide. Where there is nothing
    //to shell (a point cloud, a small simple asset), one hull per mesh part, as before.
    var shell = OC && OC.shellParts ? OC.shellParts(entry.protos, entry.baseScale, rule === 'solid') : null;
    var sets = shell || (OC && OC.solidPointsOf ? OC.solidPointsOf(entry.protos, 1, rule === 'solid') : [protoPoints(entry.protos)]);
    if(!sets.length && rule === 'solid') sets = [protoPoints(entry.protos)];
    if(!shell && sets.length > MAX_AUTO_PARTS) sets = [[].concat.apply([], sets)];
    //THE EXACT MESH (MESH_MAX_TRIS above): an asset too big to shell collides as its solid triangles
    //outright; a shelled one keeps them beside its pieces, for an instance placed large (_create).
    var bsc = entry.baseScale || 1, OCs = OC && OC.SHELL_MAX_M ? OC.SHELL_MAX_M : 2.5;
    var tm = solidTriMesh(entry.protos, rule === 'solid');
    //(gave up on the shell, or settled on pieces bigger than a shell piece is for: its tiles grow on
    //every retry, and a 13 m piece bridges a 6 m canyon as surely as one hull does)
    if(tm && (shell ? shell.tileM > MESH_SCALE_SLACK * OCs : tm.plan * bsc > 2 * OCs)){
      return { kind: 'mesh', verts: tm.verts, idx: tm.idx, bound: _planBound([tm.verts]), cosWalk: cosWalk,
               source: shell ? 'mesh (shell too coarse)' : 'mesh (too big to shell)' };
    }
    var hulls = [];
    for(var si = 0; si < sets.length; si++){
      var sp = supportPoints(sets[si]);
      if(sp.length >= 12) hulls.push(sp);
    }
    if(hulls.length){
      var hd = { kind: 'hulls', parts: hulls, bound: _planBound(hulls), cosWalk: cosWalk, source: shell ? 'shell' : 'auto' };
      //the scale past which a piece stretches beyond what the shell is for: the mesh takes over there
      if(tm && shell && shell.tileM > 0){ hd.mesh = tm; hd.meshAtScale = MESH_SCALE_SLACK * OCs / shell.tileM; }
      return hd;
    }
    if(!sets.length) return null;                     //nothing solid at all
    return { kind: 'box', c: [m.cx, cy, m.cz], h: [m.hx, hy, m.hz], bound: m.bound, cosWalk: cosWalk };
  }

  //GENERATE (the Collision tab's Generate button): primitives for an asset, in config form
  //(ObjectColliders.partsOf), measured off its render mesh under `cfg`.
  //  'box'    — one box round the model's bounds.
  //  'hull'   — one hull: the model's support points (what Auto collides as, made editable).
  //  'pieces' — V-HACD, from the engine (Rapier's convexDecomposition), one hull per piece.
  //             `detail` is the piece count it aims for; V-HACD treats it as a hint, not a cap.
  //Resolves to the list, or null. 'pieces' needs the engine, and blocks while it runs (~0.2 s
  //for a simple concave shape; a dense mesh is first thinned to MAX_GEN_TRIS triangles).
  var MAX_GEN_TRIS = 20000;
  function generate(asset, cfg, method, detail){
    var OC = ALand.runtime.ObjectColliders;
    if(!asset || !asset.scene || !OC) return Promise.resolve(null);
    var c = cfg || asset.config || {}, bs = c.scale || 1, protos = OC.protosOf(asset, c), bc = OC.boundsCentre(protos);
    var r3 = function(v){ return Math.round(v * 1000) / 1000; };
    var hullPart = function(pts){                   //describe-frame points → a hull part, metres
      var lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity], i, k;
      for(i = 0; i < pts.length; i += 3) for(k = 0; k < 3; k++){ lo[k] = Math.min(lo[k], pts[i + k]); hi[k] = Math.max(hi[k], pts[i + k]); }
      var mid = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2], out = [];
      for(i = 0; i < pts.length; i += 3) for(k = 0; k < 3; k++) out.push(r3((pts[i + k] - mid[k]) * bs));
      return { type: 'hull', offset: [0, 1, 2].map(function(k2){ return r3((mid[k2] - bc[k2]) * bs); }), rot: [0, 0, 0], points: out };
    };
    if(method === 'box' || method === 'hull'){
      var all = protoPoints(protos);
      if(all.length < 12) return Promise.resolve(null);
      if(method === 'hull') return Promise.resolve([hullPart(supportPoints(all))]);
      var lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
      for(var i = 0; i < all.length; i += 3) for(var k = 0; k < 3; k++){ lo[k] = Math.min(lo[k], all[i + k]); hi[k] = Math.max(hi[k], all[i + k]); }
      return Promise.resolve([{ type: 'box', rot: [0, 0, 0],
        offset: [0, 1, 2].map(function(k2){ return r3(((lo[k2] + hi[k2]) / 2 - bc[k2]) * bs); }),
        size: [0, 1, 2].map(function(k2){ return r3(Math.max(0.05, (hi[k2] - lo[k2]) * bs)); }) }]);
    }
    return ready().then(function(ok){
      if(!ok) return null;
      //One indexed soup of every mesh, in the describe frame.
      var verts = [], idx = [], base = 0;
      protos.forEach(function(pr){
        var g = pr.geometry, pos = g && g.attributes && g.attributes.position;
        if(!pos) return;
        var el = pr.cl && pr.cl.elements;
        for(var i = 0; i < pos.count; i++){
          var vx = pos.getX(i), vy = pos.getY(i), vz = pos.getZ(i);
          if(el) verts.push(el[0] * vx + el[4] * vy + el[8] * vz + el[12], el[1] * vx + el[5] * vy + el[9] * vz + el[13], el[2] * vx + el[6] * vy + el[10] * vz + el[14]);
          else verts.push(vx, vy, vz);
        }
        var ix = g.index, n = ix ? ix.count : pos.count;
        for(var j = 0; j < n; j++) idx.push(base + (ix ? ix.getX(j) : j));
        base += pos.count;
      });
      var tris = idx.length / 3;
      if(tris > MAX_GEN_TRIS){                      //thin it: every n-th triangle (V-HACD voxelises anyway)
        var step = Math.ceil(tris / MAX_GEN_TRIS), thin = [];
        for(var t = 0; t < tris; t += step) thin.push(idx[t * 3], idx[t * 3 + 1], idx[t * 3 + 2]);
        idx = thin;
      }
      var cd = R.ColliderDesc.convexDecomposition(Float32Array.from(verts), Uint32Array.from(idx),
        { maxConvexHulls: Math.max(1, Math.round(detail || 8)), resolution: 64 });
      var sh = cd && cd.shape;
      if(!sh || !sh.shapes) return null;
      var parts = [];
      for(var p = 0; p < sh.shapes.length; p++){
        var sub = sh.shapes[p], v = sub.vertices;
        if(!v || v.length < 12) continue;
        var pos3 = sh.positions[p] || { x: 0, y: 0, z: 0 }, rq = sh.rotations[p] || { x: 0, y: 0, z: 0, w: 1 };
        var q = [rq.x, rq.y, rq.z, rq.w], pts = new Float32Array(v.length);
        for(var a = 0; a < v.length; a += 3){
          var w = OC.qRotate(q, [v[a], v[a + 1], v[a + 2]]);
          pts[a] = w[0] + pos3.x; pts[a + 1] = w[1] + pos3.y; pts[a + 2] = w[2] + pos3.z;
        }
        parts.push(hullPart(pts));
      }
      return parts.length ? parts : null;
    });
  }

  //Instance matrix (column-major T·R·S) → translation, unit quaternion, per-axis scale.
  function decompose(m){
    var sx = Math.sqrt(m[0] * m[0] + m[1] * m[1] + m[2] * m[2]) || 1;
    var sy = Math.sqrt(m[4] * m[4] + m[5] * m[5] + m[6] * m[6]) || 1;
    var sz = Math.sqrt(m[8] * m[8] + m[9] * m[9] + m[10] * m[10]) || 1;
    var m00 = m[0] / sx, m10 = m[1] / sx, m20 = m[2] / sx;
    var m01 = m[4] / sy, m11 = m[5] / sy, m21 = m[6] / sy;
    var m02 = m[8] / sz, m12 = m[9] / sz, m22 = m[10] / sz;
    var tr = m00 + m11 + m22, qx, qy, qz, qw, s;
    if(tr > 0){ s = 0.5 / Math.sqrt(tr + 1); qw = 0.25 / s; qx = (m21 - m12) * s; qy = (m02 - m20) * s; qz = (m10 - m01) * s; }
    else if(m00 > m11 && m00 > m22){ s = 2 * Math.sqrt(1 + m00 - m11 - m22); qw = (m21 - m12) / s; qx = 0.25 * s; qy = (m01 + m10) / s; qz = (m02 + m20) / s; }
    else if(m11 > m22){ s = 2 * Math.sqrt(1 + m11 - m00 - m22); qw = (m02 - m20) / s; qx = (m01 + m10) / s; qy = 0.25 * s; qz = (m12 + m21) / s; }
    else { s = 2 * Math.sqrt(1 + m22 - m00 - m11); qw = (m10 - m01) / s; qx = (m02 + m20) / s; qy = (m12 + m21) / s; qz = 0.25 * s; }
    return { t: { x: m[12], y: m[13], z: m[14] }, q: { x: qx, y: qy, z: qz, w: qw }, s: [sx, sy, sz] };
  }

  //Hamilton product a·b of [x, y, z, w] quaternions.
  function _qmul(a, b){
    return [a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1], a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
            a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3], a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]];
  }

  //Engine colliders for one placed instance. Scale is baked into the shape (engines place
  //shapes rigidly); the instance matrix supplies position and rotation.
  function _create(desc, m){
    var D = decompose(m), out = [], sx = D.s[0], sy = D.s[1], sz = D.s[2], cd;
    if(desc.kind === 'compound'){
      //One collider per primitive. A part's own rotation rides on the instance's; its extents
      //take the instance scale along the part's own axes (exact for uniform scale, the usual case).
      var OC = ALand.runtime.ObjectColliders, iq = [D.q.x, D.q.y, D.q.z, D.q.w];
      for(var k = 0; k < desc.parts.length; k++){
        var pt = desc.parts[k], c0 = pt.c;
        if(pt.type === 'hull'){
          var hp = new Float32Array(pt.pts.length);
          for(var j = 0; j < hp.length; j += 3){ hp[j] = pt.pts[j] * sx; hp[j + 1] = pt.pts[j + 1] * sy; hp[j + 2] = pt.pts[j + 2] * sz; }
          cd = R.ColliderDesc.convexHull(hp);
          if(cd) out.push(world.createCollider(cd.setTranslation(D.t.x, D.t.y, D.t.z).setRotation(D.q)));
          continue;
        }
        var ax = function(i){ var e = [0, 0, 0]; e[i] = 1; var v = OC.qRotate(pt.q, e);
          return Math.sqrt(Math.pow(v[0] * sx, 2) + Math.pow(v[1] * sy, 2) + Math.pow(v[2] * sz, 2)); };
        var k0 = ax(0), k1 = ax(1), k2 = ax(2), kr = Math.sqrt(k0 * k2);
        if(pt.type === 'sphere') cd = R.ColliderDesc.ball(Math.max(1e-3, pt.r * Math.cbrt(k0 * k1 * k2)));
        else if(pt.type === 'cylinder') cd = R.ColliderDesc.cylinder(Math.max(1e-3, pt.hh * k1), Math.max(1e-3, pt.r * kr));
        else if(pt.type === 'capsule') cd = R.ColliderDesc.capsule(Math.max(1e-3, pt.hh * k1), Math.max(1e-3, pt.r * kr));
        else cd = R.ColliderDesc.cuboid(Math.max(1e-3, pt.h[0] * k0), Math.max(1e-3, pt.h[1] * k1), Math.max(1e-3, pt.h[2] * k2));
        var q = _qmul(iq, pt.q);
        out.push(world.createCollider(cd
          .setTranslation(m[0] * c0[0] + m[4] * c0[1] + m[8] * c0[2] + m[12],
                          m[1] * c0[0] + m[5] * c0[1] + m[9] * c0[2] + m[13],
                          m[2] * c0[0] + m[6] * c0[1] + m[10] * c0[2] + m[14])
          .setRotation({ x: q[0], y: q[1], z: q[2], w: q[3] })));
      }
      return out;
    }
    //THE EXACT MESH: an asset too big to shell, or a shelled one placed large enough to stretch its pieces
    //across its own openings (describe's meshAtScale). Scale baked into the vertices, as for a hull.
    var meshOf = desc.kind === 'mesh' ? desc : (desc.mesh && Math.max(sx, sy, sz) > desc.meshAtScale ? desc.mesh : null);
    if(meshOf){
      var mv = meshOf.verts, sv = new Float32Array(mv.length);
      for(var vi = 0; vi < mv.length; vi += 3){ sv[vi] = mv[vi] * sx; sv[vi + 1] = mv[vi + 1] * sy; sv[vi + 2] = mv[vi + 2] * sz; }
      cd = R.ColliderDesc.trimesh(sv, meshOf.idx);
      if(cd){
        var mc = world.createCollider(cd.setTranslation(D.t.x, D.t.y, D.t.z).setRotation(D.q));
        mc._alandHollow = true;                         //a surface, not a solid: see _insideHollow
        out.push(mc); return out;
      }
      if(desc.kind === 'mesh') return out;
    }
    if(desc.kind === 'hulls'){
      for(var p = 0; p < desc.parts.length; p++){
        var src = desc.parts[p], pts = new Float32Array(src.length);
        for(var i = 0; i < src.length; i += 3){ pts[i] = src[i] * sx; pts[i + 1] = src[i + 1] * sy; pts[i + 2] = src[i + 2] * sz; }
        cd = R.ColliderDesc.convexHull(pts);
        if(!cd){
          //Flat (a shell piece of a single wall face, a deck): a thin box round it instead of nothing,
          //so a wall seen edge-on in one tile still stops a body.
          var lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
          for(var j = 0; j < pts.length; j += 3) for(var a3 = 0; a3 < 3; a3++){ if(pts[j + a3] < lo[a3]) lo[a3] = pts[j + a3]; if(pts[j + a3] > hi[a3]) hi[a3] = pts[j + a3]; }
          if(!(lo[0] <= hi[0])) continue;
          var hx = Math.max(0.02, (hi[0] - lo[0]) / 2), hy = Math.max(0.02, (hi[1] - lo[1]) / 2), hz = Math.max(0.02, (hi[2] - lo[2]) / 2);
          var cx = (lo[0] + hi[0]) / 2, cy = (lo[1] + hi[1]) / 2, cz = (lo[2] + hi[2]) / 2;
          var qv = [D.q.x, D.q.y, D.q.z, D.q.w], ALo = ALand.runtime.ObjectColliders, rc = ALo ? ALo.qRotate(qv, [cx, cy, cz]) : [cx, cy, cz];
          cd = R.ColliderDesc.cuboid(hx, hy, hz);
          out.push(world.createCollider(cd.setTranslation(D.t.x + rc[0], D.t.y + rc[1], D.t.z + rc[2]).setRotation(D.q)));
          continue;
        }
        out.push(world.createCollider(cd.setTranslation(D.t.x, D.t.y, D.t.z).setRotation(D.q)));
      }
      return out;
    }
    //Box / trunk: the shape's centre is offset in the local frame, so place it through the full matrix.
    var c = desc.c;
    var wx = m[0] * c[0] + m[4] * c[1] + m[8] * c[2] + m[12];
    var wy = m[1] * c[0] + m[5] * c[1] + m[9] * c[2] + m[13];
    var wz = m[2] * c[0] + m[6] * c[1] + m[10] * c[2] + m[14];
    if(desc.kind === 'trunk') cd = R.ColliderDesc.cylinder(Math.max(1e-3, desc.hh * sy), Math.max(1e-3, desc.r * Math.sqrt(sx * sz)));
    else cd = R.ColliderDesc.cuboid(Math.max(1e-3, desc.h[0] * sx), Math.max(1e-3, desc.h[1] * sy), Math.max(1e-3, desc.h[2] * sz));
    out.push(world.createCollider(cd.setTranslation(wx, wy, wz).setRotation(D.q)));
    return out;
  }

  function _drop(P, i){
    var L = P.live[i];
    if(!L) return;
    for(var k = 0; k < L.cols.length; k++){
      delete byHandle[L.cols[k].handle];
      world.removeCollider(L.cols[k], false);
    }
    live -= L.cols.length;
    delete P.live[i];
  }
  function _dropAll(P){ for(var i in P.live) if(P.live.hasOwnProperty(i)) _drop(P, +i); }

  //The entry's physics state, rebuilt when the asset, its collider settings, its collider
  //mesh or the instance list change (the instance matrices are checked per query instead).
  function _prepare(entry){
    var asset = entry.assetRef, cfg = (asset && asset.config) || {};
    var sig = [cfg.collider || '', cfg.colliderRadiusM || 0, cfg.wind ? 1 : 0, cfg.current ? 1 : 0, cfg.occlusion || '',
               cfg.upAxis || 'y', cfg.walkSlopeDeg || 0, cfg.walkOn === false ? 0 : 1, entry.baseScale || 1,
               ALand.runtime.ObjectColliders ? ALand.runtime.ObjectColliders.ruleOf(asset, cfg) : '',
               ALand.runtime.ObjectColliders ? ALand.runtime.ObjectColliders.partsSig(cfg) : '',
               ALand.runtime.ObjectColliders && ALand.runtime.ObjectColliders.seeThroughSig ? ALand.runtime.ObjectColliders.seeThroughSig(entry.protos) : ''].join('|');
    var P = entry._phys;
    var scene = asset && asset._colliderScene;
    if(!P || P.asset !== asset || P.sig !== sig || P.scene !== scene || P.protos !== entry.protos){
      if(P) _dropAll(P);
      P = entry._phys = { asset: asset, sig: sig, scene: scene, protos: entry.protos, desc: describe(entry),
                          insts: null, cells: null, maxBound: 0, live: {} };
      if(entries.indexOf(entry) < 0) entries.push(entry);
    }
    if(!P.desc) return P;
    if(P.insts !== entry.insts){
      _dropAll(P);
      var cells = {}, insts = entry.insts, maxB = 0;
      for(var i = 0; i < insts.length; i++){
        var inst = insts[i];
        var s = (inst.scale != null ? inst.scale : 1) * (entry.baseScale || 1);
        if(inst.scaleXYZ) s *= Math.max(inst.scaleXYZ[0], inst.scaleXYZ[2]);
        var b = P.desc.bound * s;
        if(b > maxB) maxB = b;
        var key = Math.floor(inst.x / CELL_M) + ',' + Math.floor(inst.z / CELL_M);
        (cells[key] = cells[key] || []).push(i);
      }
      P.cells = cells; P.insts = insts; P.maxBound = maxB;
    }
    return P;
  }

  function _same(a, m){ for(var k = 0; k < 16; k++) if(a[k] !== m[k]) return false; return true; }

  //Visit every live collider whose instance can reach the box [x0,x1]×[z0,z1] (+pad), creating,
  //re-placing or dropping colliders as the instancer's state demands. cb(collider, entry, i, P).
  //ROUTE KITS (RouteMeshBuilder.setRouteMeshes): each route's kit pieces as one static triangle mesh in
  //world space, bent as drawn. Walked on like any walkable face (groundAt), pushed out of like any
  //wall (resolve). Rebuilt whenever the route meshes are.
  var routeMeshes = { list: [], dirty: false, built: [] };
  function setRouteMeshes(list){ routeMeshes.list = list || []; routeMeshes.dirty = true; }
  function _ensureRoutes(){
    if(!R || !routeMeshes.dirty) return;
    routeMeshes.built.forEach(function(b){ world.removeCollider(b.col, false); });
    routeMeshes.built = [];
    routeMeshes.list.forEach(function(m){
      var P = m.positions, I = m.indices;
      if(!P || !I || I.length < 3) return;
      var lo = [Infinity, Infinity], hi = [-Infinity, -Infinity];
      for(var i = 0; i < P.length; i += 3){ if(P[i] < lo[0]) lo[0] = P[i]; if(P[i] > hi[0]) hi[0] = P[i]; if(P[i + 2] < lo[1]) lo[1] = P[i + 2]; if(P[i + 2] > hi[1]) hi[1] = P[i + 2]; }
      var cd = R.ColliderDesc.trimesh(Float32Array.from(P), Uint32Array.from(I));
      if(!cd) return;
      routeMeshes.built.push({ col: world.createCollider(cd), lo: lo, hi: hi,
        entry: { assetId: 'route:' + m.pathId, insts: [{ id: m.pathId }], assetRef: { config: { surfaceType: m.tag || 'default' } } },
        P: { desc: { cosWalk: cosWalkDefault } } });
    });
    routeMeshes.dirty = false;
  }
  function _eachRoute(x0, z0, x1, z1, pad, cb){
    _ensureRoutes();
    for(var k = 0; k < routeMeshes.built.length; k++){
      var b = routeMeshes.built[k];
      if(x1 + pad < b.lo[0] || x0 - pad > b.hi[0] || z1 + pad < b.lo[1] || z0 - pad > b.hi[1]) continue;
      cb(b.col, b.entry, 0, b.P);
    }
  }

  function _each(instancer, x0, z0, x1, z1, pad, cb){
    if(R && (routeMeshes.built.length || routeMeshes.dirty)) _eachRoute(x0, z0, x1, z1, pad, cb);
    var by = instancer && instancer._byAsset;
    if(!by) return;
    tick++;
    for(var aid in by){
      if(!by.hasOwnProperty(aid)) continue;
      var entry = by[aid];
      if(!entry.insts || !entry.insts.length || !entry.xf) continue;
      var P = _prepare(entry);
      if(!P.desc || !P.cells) continue;
      var reach = pad + P.maxBound;
      var gx0 = Math.floor((x0 - reach) / CELL_M), gx1 = Math.floor((x1 + reach) / CELL_M);
      var gz0 = Math.floor((z0 - reach) / CELL_M), gz1 = Math.floor((z1 + reach) / CELL_M);
      var src = entry._xfSrc, ung = entry._ungrounded, held = entry._held;
      //One instance's colliders: created on first sight, rebuilt when its matrix moved.
      var visit = function(i){
        var m = entry.xf.subarray(i * 16, i * 16 + 16);
        var L = P.live[i];
        if(L && !_same(L.m, m)){ _drop(P, i); L = null; }   //re-grounded / moved / bobbed: rebuild
        if(!L){
          var cols = _create(P.desc, m);
          L = P.live[i] = { cols: cols, m: Float32Array.from(m), t: tick };
          for(var k = 0; k < cols.length; k++) byHandle[cols[k].handle] = { entry: entry, i: i };
          live += cols.length;
        }
        L.t = tick;
        for(var c = 0; c < L.cols.length; c++) cb(L.cols[c], entry, i, P);
      };
      for(var gx = gx0; gx <= gx1; gx++){
        for(var gz = gz0; gz <= gz1; gz++){
          var list = P.cells[gx + ',' + gz];
          if(!list) continue;
          for(var li = 0; li < list.length; li++){
            var i = list[li];
            //Not placed yet = not there. A floating one is handled below, by where it IS now.
            if(!src || !src[i] || (ung && ung[i])){ _drop(P, i); continue; }
            if(held && held[i]) continue;
            visit(i);
          }
        }
      }
      //FLOATING instances (a boat riding the sea, ObjectFloat) are solid too, at the pose the
      //float solver last wrote into entry.xf. They are NOT looked up by the cell their placement
      //point fell in: a boat drifts and sways away from it, so they are tested by their live
      //position. There are only ever a handful, so no hash is needed.
      if(held && src){
        for(var hk in held){
          if(!held.hasOwnProperty(hk) || !held[hk]) continue;
          var hi = +hk;
          if(!src[hi] || (ung && ung[hi])){ _drop(P, hi); continue; }
          var hx = entry.xf[hi * 16 + 12], hz = entry.xf[hi * 16 + 14];
          if(hx < x0 - reach || hx > x1 + reach || hz < z0 - reach || hz > z1 + reach){ _drop(P, hi); continue; }
          visit(hi);
        }
      }
    }
    if(live > MAX_LIVE) _evict(instancer);
  }

  //Drop colliders nothing has been near for a while, and everything of entries the instancer
  //no longer holds (an asset deleted or rebuilt).
  function _evict(instancer){
    var by = (instancer && instancer._byAsset) || {};
    for(var e = entries.length - 1; e >= 0; e--){
      var entry = entries[e], P = entry._phys;
      if(!P || by[entry.assetId] !== entry){ if(P) _dropAll(P); entries.splice(e, 1); continue; }
      for(var i in P.live) if(P.live.hasOwnProperty(i) && tick - P.live[i].t > EVICT_AGE) _drop(P, +i);
    }
  }

  //--- capsule cache --------------------------------------------------------------------------
  var _caps = {};
  function _capsule(r, halfH){
    var key = r.toFixed(4) + ':' + halfH.toFixed(4);
    return _caps[key] || (_caps[key] = halfH > 1e-4 ? new R.Capsule(halfH, r) : new R.Ball(r));
  }
  var ROT0 = { x: 0, y: 0, z: 0, w: 1 };
  var _tgt = null;

  //--- queries ----------------------------------------------------------------------------------

  //Everything overlapping a vertical capsule (centre p, radius r, half-height of the segment
  //halfH). [{ nx, ny, nz, depth, assetId, instanceId }] — normal OUT of the object, toward p.
  function overlapCapsule(instancer, p, r, halfH){
    var out = [];
    if(!R) return out;
    var cap = _capsule(r, halfH);
    _tgt = _tgt || new R.ShapeContact(0, { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 });
    _each(instancer, p.x, p.z, p.x, p.z, r, function(col, entry, i){
      var k = col.contactShape(cap, p, ROT0, 0, _tgt);
      if(!k || !(k.distance < 0)) return;
      var inst = entry.insts[i];
      out.push({ nx: k.normal1.x, ny: k.normal1.y, nz: k.normal1.z, depth: -k.distance,
                 assetId: entry.assetId, instanceId: inst && inst.id != null ? inst.id : null });
    });
    return out;
  }

  //First thing a vertical capsule hits moving from `from` to `to` ({x,y,z} centres).
  //{ toi (0..1 of the move), nx, ny, nz, assetId, instanceId } or null.
  function sweepCapsule(instancer, from, to, r, halfH){
    if(!R) return null;
    var cap = _capsule(r, halfH), best = null;
    var vel = { x: to.x - from.x, y: to.y - from.y, z: to.z - from.z };
    var V0 = { x: 0, y: 0, z: 0 };
    _each(instancer, Math.min(from.x, to.x), Math.min(from.z, to.z), Math.max(from.x, to.x), Math.max(from.z, to.z), r,
      function(col, entry, i){
        var h = col.castShape(V0, cap, from, ROT0, vel, 0, 1, true);
        if(!h || (best && h.time_of_impact >= best.toi)) return;
        var inst = entry.insts[i];
        best = { toi: h.time_of_impact, nx: h.normal1.x, ny: h.normal1.y, nz: h.normal1.z,
                 assetId: entry.assetId, instanceId: inst && inst.id != null ? inst.id : null };
      });
    return best;
  }

  //The highest WALKABLE object surface under (x,z) that is no higher than `limit` (feet + Step
  //Up): what getGroundAt stands a body on when a rock's shoulder is above the terrain. A ray
  //straight down from `limit`; a face steeper than the asset's walk slope is not footing (the
  //body is pushed off it by resolve instead), and a ray that STARTS inside a shape means its top
  //is out of reach. { y, normal:{x,y,z}, assetId, instanceId, tag } or null.
  //IS A POINT INSIDE A HOLLOW MESH (the exact-mesh colliders: a surface with no inside). A ray that starts
  //inside a hull hits at 0 and is refused as footing ("its top is out of reach"); a trimesh has no inside,
  //so the same ray went straight through and stood the body on the UNDERSIDE of a deck slab: a bridge lip a
  //little over Step Up was a wall until the body came close enough for the ray to start inside the slab,
  //then it stepped up onto the slab's bottom face, knee-deep in the deck (David, 2026-11-27). Parity: the
  //mesh's surfaces straight above the point, counted down from high over it; odd = inside. Indifferent to
  //winding (asset meshes are not reliably oriented, which Rapier's ORIENTED flag would need).
  var _rayUp = null, HOLLOW_PROBE_M = 500, HOLLOW_MAX_HITS = 64;
  function _insideHollow(col, x, y, z){
    _rayUp = _rayUp || new R.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });
    var oy = y + HOLLOW_PROBE_M, n = 0;
    for(var k = 0; k < HOLLOW_MAX_HITS; k++){
      _rayUp.origin.x = x; _rayUp.origin.y = oy; _rayUp.origin.z = z;
      var h = col.castRayAndGetNormal(_rayUp, oy - y, false);
      if(!h) break;
      var t = h.timeOfImpact != null ? h.timeOfImpact : h.toi;
      if(!(t >= 0) || oy - t <= y) break;
      n++; oy = oy - t - 1e-4;
    }
    return (n & 1) === 1;
  }

  var _ray = null;
  function groundAt(instancer, x, z, limit){
    if(!R || !(limit > -Infinity) || !isFinite(limit)) return null;
    _ray = _ray || new R.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });
    _ray.origin.x = x; _ray.origin.y = limit; _ray.origin.z = z;
    var best = null;
    _each(instancer, x, z, x, z, 0, function(col, entry, i, P){
      var h = col.castRayAndGetNormal(_ray, 1e4, true);
      if(!h || !(h.timeOfImpact > 0)) return;
      if(col._alandHollow){
        if(_insideHollow(col, x, limit, z)) return;     //starts inside the mesh: its top is out of reach
        if(h.normal.y < 0) h = { timeOfImpact: h.timeOfImpact, normal: { x: -h.normal.x, y: -h.normal.y, z: -h.normal.z } };   //a face hit from above faces up, whatever its winding
      }
      if(h.normal.y < P.desc.cosWalk) return;
      var y = limit - h.timeOfImpact;
      if(best && y <= best.y) return;
      var inst = entry.insts[i], cfg = (entry.assetRef && entry.assetRef.config) || {};
      best = { y: y, normal: { x: h.normal.x, y: h.normal.y, z: h.normal.z }, assetId: entry.assetId,
               instanceId: inst && inst.id != null ? inst.id : null, tag: cfg.surfaceType || 'default' };
    });
    return best;
  }

  //The first placed object a ray meets: from `o` along the UNIT direction `d`, no further than maxDist (m).
  //{ distance, normal: {x, y, z}, assetId, instanceId } or null. What a visitor's torch is pointed at (a trunk, a
  //rock, a wall): only what COLLIDES is seen, so a canopy of leaves is not.
  //The ray is walked in RAY_STEP_M pieces, nearest first, so a long ray over a forest only wakes the colliders
  //along the part of it that is travelled before something is hit.
  var RAY_STEP_M = 12, _ray3 = null;
  function raycast(instancer, o, d, maxDist){
    if(!R || !(maxDist > 0)) return null;
    _ray3 = _ray3 || new R.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: -1 });
    _ray3.origin.x = o.x; _ray3.origin.y = o.y; _ray3.origin.z = o.z;
    _ray3.dir.x = d.x; _ray3.dir.y = d.y; _ray3.dir.z = d.z;
    for(var t0 = 0; t0 < maxDist; t0 += RAY_STEP_M){
      var t1 = Math.min(maxDist, t0 + RAY_STEP_M), best = null;
      var ax = o.x + d.x * t0, az = o.z + d.z * t0, bx = o.x + d.x * t1, bz = o.z + d.z * t1;
      _each(instancer, Math.min(ax, bx), Math.min(az, bz), Math.max(ax, bx), Math.max(az, bz), 0, function(col, entry, i){
        var h = col.castRayAndGetNormal(_ray3, t1, true);
        if(!h || (best && h.timeOfImpact >= best.distance)) return;
        var inst = entry.insts[i];
        best = { distance: h.timeOfImpact, normal: { x: h.normal.x, y: h.normal.y, z: h.normal.z },
                 assetId: entry.assetId, instanceId: inst && inst.id != null ? inst.id : null };
      });
      if(best) return best;
    }
    return null;
  }

  //ObjectColliders.resolve's contract, answered in 3D. The body is a capsule from
  //feet + stepUpM (anything lower is stepped onto — getGroundAt's business) to the head.
  //A contact whose face is walkable (n.y ≥ cos walkSlope) CARRIES and is ignored here, as is
  //a ceiling; everything else pushes the body out horizontally — the controller owns height.
  //  opts = { radius (0.3), fromY (feet; REQUIRED — without it there is no vertical extent), height (1.7), stepUpM (0.35) }
  //Returns { x, z, hit, nx, nz, assetId, instanceId }, or null when it cannot answer (no
  //engine yet, or no fromY) so the caller falls back to ObjectColliders.
  function resolve(instancer, x, z, opts){
    opts = opts || {};
    if(!R || opts.fromY == null) return null;
    var r = opts.radius > 0 ? opts.radius : 0.3;
    var height = opts.height > 0 ? opts.height : 1.7;
    var stepUp = (opts.stepUpM != null) ? opts.stepUpM : 0.35;
    var y0 = opts.fromY + stepUp, y1 = opts.fromY + Math.max(height, stepUp + 2 * r);
    var halfH = Math.max(0, (y1 - y0) / 2 - r);
    var cap = _capsule(r, halfH);
    var p = { x: x, y: (y0 + y1) / 2, z: z };
    var feetLimit = opts.fromY + stepUp + CARRY_SLACK_M;
    //The fallback probe for a contact that must block but whose shortest way out is UP (a body
    //sunk into a slab taller than Step Up): the same capsule run DEEP_M further down, so the
    //only cheap way out is sideways. Asked of that one collider only.
    var deepHalfH = halfH + DEEP_M / 2, deepCap = _capsule(r, deepHalfH);
    var pd = { x: 0, y: p.y - DEEP_M / 2, z: 0 };
    var out = { x: x, z: z, hit: false, nx: 0, nz: 0, assetId: null, instanceId: null };
    _tgt = _tgt || new R.ShapeContact(0, { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 });
    for(var pass = 0; pass < ITER; pass++){
      var best = null;
      _each(instancer, p.x, p.z, p.x, p.z, r, function(col, entry, i, P){
        var k = col.contactShape(cap, p, ROT0, 0, _tgt);
        if(!k || !(k.distance < 0)) return;
        var n = k.normal1;
        if(n.y <= OVERHEAD_NY) return;                       //a ceiling: walk under it
        var depth = -k.distance;
        if(n.y >= P.desc.cosWalk){
          //A walkable face CARRIES only if it is within Step Up of the feet where the body
          //stands — the face's plane, extended under the body. That is the rise the ground
          //query will lift the controller onto. Higher than that (the top of a slab you are
          //sunk into) it is a wall like any other.
          var c1 = k.point1;
          var under = c1.y - (n.x * (p.x - c1.x) + n.z * (p.z - c1.z)) / n.y;
          if(under <= feetLimit) return;
        }
        var nx = n.x, nz = n.z, nh = Math.sqrt(nx * nx + nz * nz), deep = false, ny0 = n.y, py0 = k.point1.y;
        if(nh < 0.3){
          deep = true;
          pd.x = p.x; pd.z = p.z;
          var kd = col.contactShape(deepCap, pd, ROT0, 0, _tgt);
          if(!kd || !(kd.distance < 0)) return;
          nx = kd.normal1.x; nz = kd.normal1.z; nh = Math.sqrt(nx * nx + nz * nz);
          if(nh < 1e-4) return;
          depth = -kd.distance;
        }
        //Horizontal distance that clears a penetration of `depth` along a tilted normal,
        //capped so a near-horizontal-normal sliver cannot fling the body.
        var push = Math.min(depth / nh, depth * 4);
        if(!best || push > best.push){
          var inst = entry.insts[i], Lc = P.live && P.live[i];
          best = { push: push, nx: nx / nh, nz: nz / nh, assetId: entry.assetId,
                   instanceId: inst && inst.id != null ? inst.id : null,
                   //WHAT IT MET, for an invisible wall (ALoveableAvatar.debug.wall()): which of the instance's
                   //colliders, the face's normal, where the contact is against the feet, and whether the
                   //sideways-only deep probe (DEEP_M down) decided it
                   contact: { piece: Lc ? Lc.cols.indexOf(col) : -1, pieces: Lc ? Lc.cols.length : 0, kind: P.desc.kind,
                              normal: [+n.x.toFixed(3), +ny0.toFixed(3), +n.z.toFixed(3)], contactY: +py0.toFixed(3),
                              feetY: +opts.fromY.toFixed(3), carriesUpTo: +feetLimit.toFixed(3), depthM: +depth.toFixed(4),
                              walkableFace: ny0 >= P.desc.cosWalk, deepProbe: deep } };
        }
      });
      if(!best) break;
      p.x += best.nx * (best.push + 1e-4);
      p.z += best.nz * (best.push + 1e-4);
      out.hit = true; out.assetId = best.assetId; out.instanceId = best.instanceId; out.contact = best.contact;
    }
    out.x = p.x; out.z = p.z;
    if(out.hit){
      var ex = out.x - x, ez = out.z - z, el = Math.sqrt(ex * ex + ez * ez);
      if(el > 1e-9){ out.nx = ex / el; out.nz = ez / el; }
    }
    return out;
  }

  //AHEAD OF NEED, a little a frame (the director calls it every tick). Without it the first query paid for
  //everything at once: a visitor's first step (resolveBody) started the engine, and the next one described every
  //placed asset's collision shapes (convex hulls) and built every route's triangle mesh, in one frame: the page
  //froze on the first move (David). Now the engine starts as soon as there are objects, and each asset type is
  //described in its own frame, within budgetMs. true once nothing is left to do.
  var _now = function(){ return typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now(); };
  function warm(instancer, budgetMs){
    if(!R){
      if(!loading && !failed && ENGINE_URL && typeof document !== 'undefined') ready();
      return false;
    }
    var t0 = _now(), budget = budgetMs > 0 ? budgetMs : 4;
    if(routeMeshes.dirty){ _ensureRoutes(); if(_now() - t0 > budget) return false; }
    var by = instancer && instancer._byAsset;
    if(!by) return true;
    for(var aid in by){
      if(!by.hasOwnProperty(aid)) continue;
      var e = by[aid], P = e._phys, asset = e.assetRef;
      if(!e.insts || !e.insts.length || !e.xf) continue;
      if(P && P.asset === asset && P.insts === e.insts && P.protos === e.protos && P.scene === (asset && asset._colliderScene)) continue;
      _prepare(e);
      if(_now() - t0 > budget) return false;
    }
    return true;
  }

  return {
    WALK_SLOPE_DEG: WALK_SLOPE_DEG,
    ready: ready,
    warm: warm,
    isReady: function(){ return !!R; },
    //false = never try (an embedder opting out of the download); ObjectColliders answers instead.
    enabled: true,
    resolve: resolve,
    setRouteMeshes: setRouteMeshes,
    routeMeshCount: function(){ _ensureRoutes(); return routeMeshes.built.length; },
    overlapCapsule: overlapCapsule,
    sweepCapsule: sweepCapsule,
    groundAt: groundAt,
    raycast: raycast,
    describe: describe,
    //Where instance i's collision shape stands, as a world box { min:[x,y,z], max, kind, source }
    //(ALand.debug.instance): its asset's shape through the instance's own matrix. null: no shape.
    colliderBox: function(entry, i){
      var P = entry && (entry._phys || null), d = P && P.desc ? P.desc : (entry ? describe(entry) : null);
      if(!d || !entry.xf) return null;
      var pts = [], k, j;
      var corners = function(c, h){ for(var a = -1; a <= 1; a += 2) for(var b = -1; b <= 1; b += 2) for(var e = -1; e <= 1; e += 2) pts.push(c[0] + a * h[0], c[1] + b * h[1], c[2] + e * h[2]); };
      if(d.kind === 'mesh') pts = Array.prototype.slice.call(d.verts);
      else if(d.kind === 'hulls') for(k = 0; k < d.parts.length; k++) for(j = 0; j < d.parts[k].length; j++) pts.push(d.parts[k][j]);
      else if(d.kind === 'compound') for(k = 0; k < d.parts.length; k++){
        var pt = d.parts[k];
        if(pt.type === 'hull') for(j = 0; j < pt.pts.length; j++) pts.push(pt.pts[j]);
        else { var rr = pt.h ? Math.max(pt.h[0], pt.h[1], pt.h[2]) : Math.max(pt.r || 0, pt.hh || 0) + (pt.r || 0); corners(pt.c, [rr, rr, rr]); }
      }
      else if(d.kind === 'trunk') corners(d.c, [d.r, d.hh, d.r]);
      else if(d.c && d.h) corners(d.c, d.h);
      var m = entry.xf.subarray(i * 16, i * 16 + 16), lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
      for(j = 0; j < pts.length; j += 3){
        var x = pts[j], y = pts[j + 1], z = pts[j + 2];
        var w = [m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]];
        for(k = 0; k < 3; k++){ if(w[k] < lo[k]) lo[k] = w[k]; if(w[k] > hi[k]) hi[k] = w[k]; }
      }
      return pts.length ? { min: lo, max: hi, kind: d.kind, source: d.source || null } : null;
    },
    //The shape an asset WOULD get under a (draft) config, in the instancer's local frame — what
    //the Collision tab draws. Same describe(), fed protos measured off the asset's scene.
    describeAsset: function(asset, cfg){
      var OC = ALand.runtime.ObjectColliders;
      if(!asset || !asset.scene || !OC || !OC.protosOf) return null;
      var c = cfg || asset.config || {};
      return describe({ assetRef: asset, protos: OC.protosOf(asset, c), baseScale: c.scale || 1 }, c);
    },
    generate: generate,
    supportPoints: supportPoints,
    hullPartsOf: hullPartsOf,
    decompose: decompose,
    //For tests and diagnostics: how many engine colliders are alive.
    liveCount: function(){ return live; },
    //Reserved, not built: addBody(desc, matrix, mass) / step(dt) for dynamic objects.
    _reset: function(){
      for(var e = 0; e < entries.length; e++) if(entries[e]._phys) _dropAll(entries[e]._phys);
      entries.length = 0;
    }
  };
})();
