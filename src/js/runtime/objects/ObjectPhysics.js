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
  //Generate's Deck curve and Branches only SAMPLE the model (rays, a skeleton), so they take far more.
  var GEN_MAX_TRIS = 3000000;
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
  function supportPoints(pts, dirs){
    var keep = {}, out = [], D = dirs || SUPPORT_DIRS;
    for(var k = 0; k < D.length; k += 3){
      var dx = D[k], dy = D[k + 1], dz = D[k + 2];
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
  function solidTriMesh(protos, everything, maxTris){
    var cap = maxTris || MESH_MAX_TRIS;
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
        if(idx.length / 3 > cap) return null;
      }
      base += pos.count;
    }
    if(!idx.length) return null;
    //ONLY THE VERTICES A KEPT FACE USES: a see-through sub-mesh's faces are dropped but its vertices
    //were pushed with the rest, and loose points read as hundreds of one-point "branches" to the
    //plant skeleton (agarwood: 359 instead of 8), and can be taken for its root.
    var remap = new Int32Array(verts.length / 3).fill(-1), vk = [], nv = 0;
    for(var q = 0; q < idx.length; q++){
      var vi = idx[q];
      if(remap[vi] < 0){ remap[vi] = nv++; vk.push(verts[vi * 3], verts[vi * 3 + 1], verts[vi * 3 + 2]); }
      idx[q] = remap[vi];
    }
    if(vk.length !== verts.length){
      lo = [Infinity, Infinity]; hi = [-Infinity, -Infinity];
      for(q = 0; q < vk.length; q += 3){ if(vk[q] < lo[0]) lo[0] = vk[q]; if(vk[q] > hi[0]) hi[0] = vk[q]; if(vk[q + 2] < lo[1]) lo[1] = vk[q + 2]; if(vk[q + 2] > hi[1]) hi[1] = vk[q + 2]; }
    }
    return { verts: Float32Array.from(vk), idx: Uint32Array.from(idx), tris: idx.length / 3, plan: Math.max(hi[0] - lo[0], hi[1] - lo[1]) };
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
  //  'deck'   — a bridge's walking surface: ONE deck part (ObjectColliders' curve of boxes) through
  //             points found on the top of the model, `detail` stations along its span. opts:
  //             { axis: 'x' | 'z' (default the longer plan axis), thickness: m }.
  //  'branches' — a tree's trunk and limbs: off a rig, capsules along its bones; off a mesh, ONE
  //             'mesh' part, its own bark simplified (barkMesh), the branches told apart by the
  //             skeleton the wind uses (core/plant-skeleton). `detail` = deepest branch order kept
  //             (0 trunk only, 1 + main limbs, …); opts { minRadius: m (leaves twigs out),
  //             maxTris (the mesh's triangle budget) }.
  //Resolves to the list, or null. 'pieces' needs the engine, and blocks while it runs (~0.2 s
  //for a simple concave shape; a dense mesh is first thinned to MAX_GEN_TRIS triangles).
  //The answer may carry `.info` (a short note for the tab: where branches came from).
  var MAX_GEN_TRIS = 20000;
  function generate(asset, cfg, method, detail, opts){
    var OC = ALand.runtime.ObjectColliders;
    if(!asset || !asset.scene || !OC) return Promise.resolve(null);
    var c = cfg || asset.config || {}, bs = c.scale || 1, protos = OC.protosOf(asset, c), bc = OC.boundsCentre(protos);
    var r3 = function(v){ return Math.round(v * 1000) / 1000; };
    if(method === 'deck') return Promise.resolve(genDeck(protos, bc, bs, detail, opts || {}, c));
    if(method === 'branches') return Promise.resolve(genBranches(asset, c, protos, bc, bs, detail, opts || {}));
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

  //DECK: walk the span in `n` stations (between opts.from and opts.to, fractions of the model's
  //length); at each, drop rays straight down across the WHOLE width and split the highest hits into
  //LEVEL RUNS (neighbours within a step of each other). A railing's top is a narrow run, the road a
  //wide one. The deck is SEEDED on the widest run near mid-span and FOLLOWED outward: each next
  //station must have a run that overlaps the last one sideways and is no steeper than the walk slope
  //away. Two stations in a row with no such run end the deck there, which is how its start and end
  //are found (abutments, stairs down, the ground). Bridges are straight in plan, so the centre-line's
  //sideways position is a straight-line fit through the runs' middles: one odd station (a lamp post,
  //a step in the kerb) cannot pull it to the side. Describe frame, model units, until the part is
  //written in metres.
  var DECK_ACROSS = 41, DECK_STEP_M = 0.3, DECK_GAP_M = 0.35, DECK_FINE_M = 0.1, DECK_JUMP_M = 0.12;
  function genDeck(protos, bc, bs, n, opts, cfg){
    var tm = solidTriMesh(protos, false, GEN_MAX_TRIS) || solidTriMesh(protos, true, GEN_MAX_TRIS);
    if(!tm) return null;
    var V = tm.verts, I = tm.idx, lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity], i, k;
    for(i = 0; i < V.length; i += 3) for(k = 0; k < 3; k++){ if(V[i + k] < lo[k]) lo[k] = V[i + k]; if(V[i + k] > hi[k]) hi[k] = V[i + k]; }
    var a = opts.axis === 'x' ? 0 : opts.axis === 'z' ? 2 : (hi[0] - lo[0] >= hi[2] - lo[2] ? 0 : 2), b = 2 - a;
    var slopeDeg = cfg.walkSlopeDeg > 0 ? cfg.walkSlopeDeg : Math.acos(cosWalkDefault) * 180 / Math.PI;
    var cw = Math.cos(slopeDeg * Math.PI / 180), tw = Math.tan(Math.min(80, slopeDeg) * Math.PI / 180);
    //walkable (upward) triangles only
    var tris = [];
    for(i = 0; i < I.length; i += 3){
      var p0 = I[i] * 3, p1 = I[i + 1] * 3, p2 = I[i + 2] * 3;
      var ux = V[p1] - V[p0], uy = V[p1 + 1] - V[p0 + 1], uz = V[p1 + 2] - V[p0 + 2];
      var vx = V[p2] - V[p0], vy = V[p2 + 1] - V[p0 + 1], vz = V[p2 + 2] - V[p0 + 2];
      var nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx, nl = Math.hypot(nx, ny, nz);
      if(!(nl > 0) || Math.abs(ny) / nl < cw) continue;          //either winding: a deck's top may face either way in the file
      tris.push(p0, p1, p2);
    }
    if(!tris.length) return null;
    //highest hit of a vertical ray at (x, z) on the given triangle list, or -Infinity
    var downHit = function(list, x, z){
      var best = -Infinity;
      for(var t = 0; t < list.length; t += 3){
        var A = list[t], B = list[t + 1], C = list[t + 2];
        var x0 = V[A], z0 = V[A + 2], x1 = V[B], z1 = V[B + 2], x2 = V[C], z2 = V[C + 2];
        var d = (z1 - z2) * (x0 - x2) + (x2 - x1) * (z0 - z2);
        if(Math.abs(d) < 1e-12) continue;
        var w0 = ((z1 - z2) * (x - x2) + (x2 - x1) * (z - z2)) / d, w1 = ((z2 - z0) * (x - x2) + (x0 - x2) * (z - z2)) / d, w2 = 1 - w0 - w1;
        if(w0 < -1e-6 || w1 < -1e-6 || w2 < -1e-6) continue;
        var y = w0 * V[A + 1] + w1 * V[B + 1] + w2 * V[C + 1];
        if(y > best) best = y;
      }
      return best;
    };
    var clamp01 = function(v, d){ v = +v; return isFinite(v) ? Math.max(0, Math.min(1, v)) : d; };
    var f0 = clamp01(opts.from, 0), f1 = clamp01(opts.to, 1);
    if(f1 - f0 < 0.02){ var fm = (f0 + f1) / 2; f0 = Math.max(0, fm - 0.01); f1 = Math.min(1, fm + 0.01); }
    var N = Math.max(2, Math.min(32, Math.round(n || 8))), spanA = hi[a] - lo[a], spanB = hi[b] - lo[b];
    var step = DECK_STEP_M / bs, gapMax = DECK_GAP_M / bs, cell = spanB / DECK_ACROSS, med = function(l){ l = l.slice().sort(function(x, y){ return x - y; }); return l[l.length >> 1]; };
    //every station's level runs: {l, r, y, w}
    var st = [];
    for(var si = 0; si < N; si++){
      var sa = lo[a] + spanA * (f0 + (f1 - f0) * (0.02 + 0.96 * si / (N - 1)));
      var slab = [];
      for(i = 0; i < tris.length; i += 3){
        var m0 = V[tris[i] + a], m1 = V[tris[i + 1] + a], m2 = V[tris[i + 2] + a];
        if(Math.min(m0, m1, m2) <= sa && Math.max(m0, m1, m2) >= sa) slab.push(tris[i], tris[i + 1], tris[i + 2]);
      }
      //A run may jump a GAP of up to DECK_GAP_M with no walkable hit under it (between planks, the
      //valley between two logs, a drain): a deck of logs is still one deck.
      var runs = [], cur = null, gap = 0;
      for(k = 0; k < DECK_ACROSS; k++){
        var sb = lo[b] + cell * (k + 0.5), y = -Infinity;
        if(slab.length) y = a === 0 ? downHit(slab, sa, sb) : downHit(slab, sb, sa);
        if(!isFinite(y)){ if(cur && ++gap * cell > gapMax) cur = null; continue; }
        if(cur && Math.abs(y - cur.last) <= step){ cur.ys.push(y); cur.r = sb + cell / 2; cur.last = y; }
        else { cur = { l: sb - cell / 2, r: sb + cell / 2, ys: [y], last: y }; runs.push(cur); }
        gap = 0;
      }
      runs.forEach(function(rn){ rn.y = med(rn.ys); rn.w = rn.r - rn.l; });
      st.push({ sa: sa, runs: runs });
    }
    //seed: the widest run among the middle stations (nearest the middle wins a tie)
    var seed = -1, seedRun = null, mid = (N - 1) / 2;
    for(si = 0; si < N; si++){
      if(Math.abs(si - mid) > Math.max(1, N / 4)) continue;
      st[si].runs.forEach(function(rn){
        if(!seedRun || rn.w > seedRun.w + cell * 0.5 || (rn.w > seedRun.w - cell * 0.5 && Math.abs(si - mid) < Math.abs(seed - mid))){ seed = si; seedRun = rn; }
      });
    }
    if(!seedRun) for(si = 0; si < N; si++) st[si].runs.forEach(function(rn){ if(!seedRun || rn.w > seedRun.w){ seed = si; seedRun = rn; } });
    if(!seedRun) return null;
    var pick = new Array(N); pick[seed] = seedRun;
    //BETWEEN two stations the centre-line must be smooth: walked in DECK_FINE_M steps, no jump bigger
    //than DECK_JUMP_M (a stair's edge, the drop off an abutment). Gaps between planks are skipped.
    var fine = DECK_FINE_M / bs, jump = DECK_JUMP_M / bs;
    var smooth = function(s0, c0, s1, c1){
      var lo2 = Math.min(s0, s1), hi2 = Math.max(s0, s1), band = [];
      for(var t = 0; t < tris.length; t += 3){
        var q0 = V[tris[t] + a], q1 = V[tris[t + 1] + a], q2 = V[tris[t + 2] + a];
        if(Math.max(q0, q1, q2) >= lo2 && Math.min(q0, q1, q2) <= hi2) band.push(tris[t], tris[t + 1], tris[t + 2]);
      }
      var steps = Math.max(1, Math.ceil(Math.abs(s1 - s0) / fine)), last = null;
      for(var u = 0; u <= steps; u++){
        var f = u / steps, sa2 = s0 + (s1 - s0) * f, sb2 = c0 + (c1 - c0) * f;
        var y2 = a === 0 ? downHit(band, sa2, sb2) : downHit(band, sb2, sa2);
        if(!isFinite(y2)) continue;
        if(last != null && Math.abs(y2 - last) > jump) return false;
        last = y2;
      }
      return true;
    };
    var follow = function(dir){
      var prev = seedRun, pi = seed, miss = 0;
      for(var j = seed + dir; j >= 0 && j < N; j += dir){
        var rise = Math.abs(st[j].sa - st[pi].sa) * tw + step, best = null, bestO = 0;
        st[j].runs.forEach(function(rn){
          var o = Math.min(rn.r, prev.r) - Math.max(rn.l, prev.l);
          if(o < 0.3 * Math.min(rn.w, prev.w) || Math.abs(rn.y - prev.y) > rise) return;
          if(o > bestO){ bestO = o; best = rn; }
        });
        if(best && !smooth(st[pi].sa, (prev.l + prev.r) / 2, st[j].sa, (best.l + best.r) / 2)) best = null;
        if(!best){ if(++miss >= 2) break; continue; }
        miss = 0; pick[j] = best; prev = best; pi = j;
      }
    };
    follow(1); follow(-1);
    var used = [];
    for(si = 0; si < N; si++) if(pick[si]) used.push({ sa: st[si].sa, y: pick[si].y, c: (pick[si].l + pick[si].r) / 2, w: pick[si].w });
    if(used.length < 2) return null;
    //sideways: a straight line through the middles (least squares on the span coordinate)
    //weighted by run width: a narrow run at an end (a newel post's top) says little about the line
    var mA = 0, mC = 0, sw = 0;
    used.forEach(function(u){ mA += u.w * u.sa; mC += u.w * u.c; sw += u.w; }); mA /= sw; mC /= sw;
    var sxx = 0, sxy = 0;
    used.forEach(function(u){ sxx += u.w * (u.sa - mA) * (u.sa - mA); sxy += u.w * (u.sa - mA) * (u.c - mC); });
    var slope = sxx > 1e-12 ? sxy / sxx : 0;
    var lineB = function(sa){ return mC + slope * (sa - mA); };
    //THE ENDS: from the first and last stations, walk on outward along the line in DECK_FINE_M steps
    //until the deck stops (no walkable hit for more than a gap, or a jump), so the curve reaches
    //where the deck really starts and finishes instead of the station before it.
    var reach = function(u0, dir){
      var sa0 = u0.sa, last = u0.y, end = null, missed = 0, limit = lo[a] + spanA * (dir > 0 ? f1 : f0);   //never past Span start / end
      var band = [], lo3 = Math.min(sa0, limit), hi3 = Math.max(sa0, limit);
      for(var t = 0; t < tris.length; t += 3){
        var q0 = V[tris[t] + a], q1 = V[tris[t + 1] + a], q2 = V[tris[t + 2] + a];
        if(Math.max(q0, q1, q2) >= lo3 && Math.min(q0, q1, q2) <= hi3) band.push(tris[t], tris[t + 1], tris[t + 2]);
      }
      for(var sa3 = sa0 + dir * fine; dir > 0 ? sa3 <= limit : sa3 >= limit; sa3 += dir * fine){
        var y3 = a === 0 ? downHit(band, sa3, lineB(sa3)) : downHit(band, lineB(sa3), sa3);
        if(!isFinite(y3)){ if(++missed * fine > gapMax) break; continue; }
        if(Math.abs(y3 - last) > jump * (missed + 1)) break;
        missed = 0; last = y3; end = { sa: sa3, y: y3, w: u0.w, c: lineB(sa3) };
      }
      return end && Math.abs(end.sa - sa0) > 2 * fine ? end : null;
    };
    var e0 = reach(used[0], -1), e1 = reach(used[used.length - 1], 1);
    if(e0) used.unshift(e0);
    if(e1) used.push(e1);
    var pts = used.map(function(u){ var P3 = [0, u.y, 0]; P3[a] = u.sa; P3[b] = lineB(u.sa); return P3; });
    //a run measured straight across a diagonal deck is 1/cos too wide
    var width = med(used.map(function(u){ return u.w; })) / Math.sqrt(1 + slope * slope), thick = Math.max(0.05, +opts.thickness || 0.25);
    //the part centre: middle of its points; points around it, metres
    var pc = [0, 1, 2].map(function(kk){ var s0 = 0; pts.forEach(function(p){ s0 += p[kk]; }); return s0 / pts.length; });
    var r3 = function(v){ return Math.round(v * 1000) / 1000; }, flat = [];
    pts.forEach(function(p){ for(var kk = 0; kk < 3; kk++) flat.push(r3((p[kk] - pc[kk]) * bs)); });
    var out = [{ type: 'deck', offset: [0, 1, 2].map(function(kk){ return r3((pc[kk] - bc[kk]) * bs); }), rot: [0, 0, 0],
                 size: [r3(width * bs), r3(thick), r3(width * bs)], points: flat, segments: ALand.runtime.ObjectColliders.DECK_SEGS }];
    out.info = (used.length - (e0 ? 1 : 0) - (e1 ? 1 : 0)) + ' of ' + N + ' stations on the deck';
    return out;
  }

  //+Y turned onto the unit vector d, as Euler XYZ degrees (three's convention, as part.rot is read).
  function eulerYTo(d){
    var q;
    if(d[1] < -0.999999) q = [1, 0, 0, 0];
    else { q = [d[2], 0, -d[0], 1 + d[1]]; var l = Math.hypot(q[0], q[1], q[2], q[3]); q = q.map(function(v){ return v / l; }); }
    var x = q[0], y = q[1], z = q[2], w = q[3];
    var m11 = 1 - 2 * (y * y + z * z), m12 = 2 * (x * y - z * w), m13 = 2 * (x * z + y * w);
    var m22 = 1 - 2 * (x * x + z * z), m23 = 2 * (y * z - x * w), m32 = 2 * (y * z + x * w), m33 = 1 - 2 * (x * x + y * y);
    var ey = Math.asin(Math.max(-1, Math.min(1, m13))), ex, ez;
    if(Math.abs(m13) < 0.9999999){ ex = Math.atan2(-m23, m33); ez = Math.atan2(-m12, m11); }
    else { ex = Math.atan2(m32, m22); ez = 0; }
    return [ex, ey, ez].map(function(v){ return Math.round(v * 180 / Math.PI * 100) / 100; });
  }

  //BRANCHES: chains of centreline points (bones, or the mesh skeleton) → capsules. Each chain of order
  //≤ depth is cut into runs at least 2 radii (and 1/16 of the plant) long; a run thinner than minRadius
  //is a twig and stops its chain there. More than MAX_BRANCH_CAPS capsules: runs grow until it fits.
  var MAX_BRANCH_CAPS = 64, FORK_RING_K = 1.25;
  function genBranches(asset, c, protos, bc, bs, depth, opts, meshOnly){
    var OC = ALand.runtime.ObjectColliders, chains = !meshOnly && OC.boneBranches ? OC.boneBranches(asset, c) : null, src;
    if(chains && chains.length) src = 'from ' + (asset.bones || chains.length) + ' bones';
    else {
      var PS = ALand.core && ALand.core.PlantSkeleton, tm = solidTriMesh(protos, false, GEN_MAX_TRIS) || solidTriMesh(protos, true, GEN_MAX_TRIS);
      if(!PS || !tm) return null;
      var sk;
      try { sk = PS.extract(tm.verts, tm.idx, { up: [0, 1, 0], withBranches: true }); }
      catch(e){ console.warn('[a-land] branch skeleton failed', e); return null; }
      chains = (sk && sk.branchList) || [];
      src = 'from the mesh skeleton (' + chains.length + ' branches)';
      //THE BARK ITSELF, off a mesh (Dante, 2026-12-07: capsules sat off the limbs, and hulls "don't
      //have the vertices to shrinkwrap"): the skeleton only says WHICH triangles are trunk and which
      //limbs (depth, thickness); those triangles, simplified, are the part. Exact on every bend and
      //fork, where one hull per run took in a nub of each limb leaving it.
      if(sk && sk.vBranch && chains.length){
        var mp = barkMesh(tm.verts, tm.idx, sk, chains, bc, bs, depth, opts);
        if(mp){ var ml = [mp]; ml.info = src + ', ' + mp.tris.length / 3 + ' triangles'; return ml; }
      }
    }
    if(!chains.length) return null;
    //A FORK'S RING is both limbs at once: fatter than the branch and centred between them, so it
    //kinks the centreline sideways. Rings much fatter than their branch's median are dropped.
    //Against its NEIGHBOURS (two rings each way), not the whole chain: a trunk tapers, so its base is
    //always fatter than the chain's median and was dropped, leaving the bottom of the tree bare.
    chains = chains.map(function(ch){
      var P = [], R = [], n = ch.pts.length;
      for(var i = 0; i < n; i++){
        var nb = [];
        for(var j = Math.max(0, i - 4); j <= Math.min(n - 1, i + 4); j++) if(j !== i) nb.push(ch.r[j]);
        nb.sort(function(x, y){ return x - y; });
        var loc = nb.length ? nb[nb.length >> 1] : ch.r[i];
        if(!(ch.r[i] > FORK_RING_K * loc) || n <= 2 || i === 0){ P.push(ch.pts[i]); R.push(i === 0 ? Math.min(ch.r[i], FORK_RING_K * loc || ch.r[i]) : ch.r[i]); }
      }
      //A fork ring's CENTRE is pulled toward the limb leaving there even when it is no fatter: a
      //5-point running median across the run (each axis) takes out a one- or two-ring kink and
      //leaves a real bend alone.
      if(P.length >= 5){
        var Q = P.map(function(p){ return p.slice(); });
        for(var m = 1; m < P.length - 1; m++){
          var w0 = Math.max(0, m - 2), w1 = Math.min(P.length - 1, m + 2);
          for(var ax = 0; ax < 3; ax++){
            var win = [];
            for(var q = w0; q <= w1; q++) win.push(P[q][ax]);
            win.sort(function(x, y){ return x - y; });
            Q[m][ax] = win[win.length >> 1];
          }
        }
        P = Q;
      }
      return { order: ch.order, pts: P, r: R };
    }).filter(function(ch){ return ch.pts.length >= 2; });
    var D = Math.max(0, Math.round(depth == null ? 1 : depth)), minR = Math.max(0, +opts.minRadius >= 0 ? +opts.minRadius : 0) / bs;
    var lo = Infinity, hi = -Infinity;
    chains.forEach(function(ch){ ch.pts.forEach(function(p){ lo = Math.min(lo, p[1]); hi = Math.max(hi, p[1]); }); });
    var span = Math.max(1e-6, hi - lo), r3 = function(v){ return Math.round(v * 1000) / 1000; };
    var build = function(k){
      var out = [];
      chains.forEach(function(ch){
        if(ch.order > D) return;
        var P = ch.pts, R = ch.r, i0 = 0;
        while(i0 < P.length - 1){
          var rs = [R[i0]], i1 = i0 + 1, len = 0;
          for(; i1 < P.length; i1++){
            rs.push(R[i1]);
            len = Math.hypot(P[i1][0] - P[i0][0], P[i1][1] - P[i0][1], P[i1][2] - P[i0][2]);
            var rm = rs.slice().sort(function(x, y){ return x - y; })[rs.length >> 1];
            if(len >= Math.max(2 * rm, span / 16) * k) break;
          }
          if(i1 >= P.length) i1 = P.length - 1;
          len = Math.hypot(P[i1][0] - P[i0][0], P[i1][1] - P[i0][1], P[i1][2] - P[i0][2]);
          var r = rs.sort(function(x, y){ return x - y; })[rs.length >> 1];
          if(!(len > 1e-6)) break;
          //a twig from here out. NOT the trunk: a sapling's trunk is thinner than a big tree's twigs
          //(agarwood: 6 cm), and Min thickness is there to trim limbs, not to leave nothing at all.
          if(!(r >= minR) && ch.order > 0) break;
          var dir = [(P[i1][0] - P[i0][0]) / len, (P[i1][1] - P[i0][1]) / len, (P[i1][2] - P[i0][2]) / len];
          var mid = [(P[i0][0] + P[i1][0]) / 2, (P[i0][1] + P[i1][1]) / 2, (P[i0][2] + P[i1][2]) / 2];
          out.push({ type: 'capsule', offset: [0, 1, 2].map(function(a){ return r3((mid[a] - bc[a]) * bs); }), rot: eulerYTo(dir),
                     size: [r3(2 * r * bs), r3((len + 2 * r) * bs), r3(2 * r * bs)] });
          i0 = i1;
        }
      });
      return out;
    };
    var parts = build(1);
    for(var kk = 1.5; parts.length > MAX_BRANCH_CAPS && kk < 40; kk *= 1.5) parts = build(kk);
    //a rig whose bones skin nothing (helper bones, a rig for a different mesh) gives no girth: try the mesh
    if(!parts.length) return meshOnly || !(chains && src.indexOf('bones') > 0) ? null : genBranches(asset, c, protos, bc, bs, depth, opts, true);
    parts.info = src;
    return parts;
  }

  //BRANCHES OFF A MESH → ONE 'mesh' PART: the solid triangles (bark; leaf cards are not solid) of the
  //branches kept, simplified to opts.maxTris (BARK_TRIS). A branch is kept to `depth` (its order: 0 the
  //trunk, 1 its limbs, …); along a limb (not the trunk) the first ring thinner than minRadius ends it:
  //a twig from there out. A triangle stays when all three of its corners do.
  var BARK_TRIS = 2500, BARK_MAX_TRIS = 20000;
  function barkMesh(V, I, sk, chains, bc, bs, depth, opts){
    var D = Math.max(0, Math.round(depth == null ? 1 : depth)), minR = Math.max(0, +opts.minRadius >= 0 ? +opts.minRadius : 0) / bs;
    var nb = chains.length, vb = sk.vBranch, vn = sk.vBin, nv = vb.length, i, b;
    //each kept branch's bins in order, with the ring radius there (mean distance from the bin's centre)
    var perB = [];
    for(b = 0; b < nb; b++) perB.push({});
    for(i = 0; i < nv; i++){
      b = vb[i];
      if(b < 0 || b >= nb || chains[b].order > D) continue;
      (perB[b][vn[i]] = perB[b][vn[i]] || []).push(i);
    }
    var keepV = new Uint8Array(nv);
    for(b = 0; b < nb; b++){
      var keys = Object.keys(perB[b]).map(Number).sort(function(x, y){ return x - y; });
      var rr = keys.map(function(k){
        var L = perB[b][k], c = [0, 0, 0], r = 0;
        L.forEach(function(v){ c[0] += V[v * 3]; c[1] += V[v * 3 + 1]; c[2] += V[v * 3 + 2]; });
        c = c.map(function(x){ return x / L.length; });
        L.forEach(function(v){ r += Math.hypot(V[v * 3] - c[0], V[v * 3 + 1] - c[1], V[v * 3 + 2] - c[2]); });
        return r / L.length;
      });
      //A limb's FIRST ring is the fork, both branches at once and far fatter than the limb: it never
      //counts. A limb thinner than minRadius overall (the median of its other rings) is a twig and goes
      //whole; a thicker one goes as far as it stays thick (each ring judged with its neighbours, a
      //median of three, the rings being noisy).
      var thin = function(x){ return chains[b].order > 0 && minR > 0 && !(x >= minR); };
      var body = rr.slice(1).sort(function(x, y){ return x - y; });
      if(body.length && thin(body[body.length >> 1])) continue;
      for(var q = 0; q < keys.length; q++){
        var q0 = Math.max(1, q - 1), q1 = Math.min(keys.length - 1, q + 1);
        var w = q0 <= q1 ? rr.slice(q0, q1 + 1).sort(function(x, y){ return x - y; })[(q1 - q0) >> 1] : rr[q];
        if(q > 0 && thin(w)) break;
        perB[b][keys[q]].forEach(function(v){ keepV[v] = 1; });
      }
    }
    var T = [];
    for(i = 0; i + 2 < I.length; i += 3) if(keepV[I[i]] && keepV[I[i + 1]] && keepV[I[i + 2]]) T.push(I[i], I[i + 1], I[i + 2]);
    if(!T.length) return null;
    var target = Math.max(100, Math.min(BARK_MAX_TRIS, Math.round(+opts.maxTris || BARK_TRIS)));
    var sm = simplifyMesh(V, T, target);
    if(!sm || !sm.tris.length) return null;
    var P = sm.verts, lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity], k;
    for(i = 0; i < P.length; i += 3) for(k = 0; k < 3; k++){ lo[k] = Math.min(lo[k], P[i + k]); hi[k] = Math.max(hi[k], P[i + k]); }
    var mid = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2], r3 = function(v){ return Math.round(v * 1000) / 1000; };
    var pts = new Array(P.length);                 //millimetres: the stored config stays small
    for(i = 0; i < P.length; i += 3) for(k = 0; k < 3; k++) pts[i + k] = r3((P[i + k] - mid[k]) * bs);
    return { type: 'mesh', offset: [0, 1, 2].map(function(a){ return r3((mid[a] - bc[a]) * bs); }), rot: [0, 0, 0],
             points: pts, tris: Array.prototype.slice.call(sm.tris) };
  }

  //A TRIANGLE MESH SIMPLIFIED to about `target` triangles (Garland-Heckbert quadric error, edge
  //collapse to whichever of the two ends or their middle costs least). Corners at the same place are
  //welded first (UV seams split a model's vertices). Open edges (where a twig was cut off, a limb's
  //end) carry a stiff plane square to the face, so an opening keeps its shape instead of shrinking.
  //A collapse that would turn a face over, or join two sheets at a point (the link condition), is
  //refused. `V` flat xyz, `T` flat indexes → { verts: Float32Array, tris: Uint32Array }.
  function simplifyMesh(V, T, target){
    //weld
    var lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity], i, j, k;
    for(i = 0; i < T.length; i++) for(k = 0; k < 3; k++){ var x0 = V[T[i] * 3 + k]; if(x0 < lo[k]) lo[k] = x0; if(x0 > hi[k]) hi[k] = x0; }
    var eps = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) * 1e-5 || 1e-6;
    var key = {}, remap = {}, P = [];
    for(i = 0; i < T.length; i++){
      var s = T[i];
      if(remap[s] != null) continue;
      var kk = Math.round(V[s * 3] / eps) + ',' + Math.round(V[s * 3 + 1] / eps) + ',' + Math.round(V[s * 3 + 2] / eps);
      if(key[kk] == null){ key[kk] = P.length / 3; P.push(V[s * 3], V[s * 3 + 1], V[s * 3 + 2]); }
      remap[s] = key[kk];
    }
    var n = P.length / 3, F = [], seen = {};
    for(i = 0; i + 2 < T.length; i += 3){
      var a = remap[T[i]], b = remap[T[i + 1]], c = remap[T[i + 2]];
      if(a === b || b === c || a === c) continue;
      var fk = [a, b, c].sort(function(x, y){ return x - y; }).join(',');
      if(seen[fk]) continue;
      seen[fk] = 1; F.push(a, b, c);
    }
    var m = F.length / 3;
    if(m <= target) return { verts: Float32Array.from(P), tris: Uint32Array.from(F) };
    //quadrics: [a², ab, ac, ad, b², bc, bd, c², cd, d²] per vertex
    var Q = new Float64Array(n * 10);
    var addPlane = function(v, nx, ny, nz, d, w){
      var o = v * 10;
      Q[o] += w * nx * nx; Q[o + 1] += w * nx * ny; Q[o + 2] += w * nx * nz; Q[o + 3] += w * nx * d;
      Q[o + 4] += w * ny * ny; Q[o + 5] += w * ny * nz; Q[o + 6] += w * ny * d;
      Q[o + 7] += w * nz * nz; Q[o + 8] += w * nz * d; Q[o + 9] += w * d * d;
    };
    var faceN = function(a, b, c, pa){          //unnormalised normal of a,b,c (pa: a's position override)
      var ax = pa ? pa[0] : P[a * 3], ay = pa ? pa[1] : P[a * 3 + 1], az = pa ? pa[2] : P[a * 3 + 2];
      var ux = P[b * 3] - ax, uy = P[b * 3 + 1] - ay, uz = P[b * 3 + 2] - az, vx = P[c * 3] - ax, vy = P[c * 3 + 1] - ay, vz = P[c * 3 + 2] - az;
      return [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
    };
    var edgeUse = {}, vt = [];
    for(i = 0; i < n; i++) vt.push([]);
    for(var f = 0; f < m; f++){
      var A = F[f * 3], B = F[f * 3 + 1], C = F[f * 3 + 2], N = faceN(A, B, C), L = Math.hypot(N[0], N[1], N[2]);
      vt[A].push(f); vt[B].push(f); vt[C].push(f);
      if(!(L > 0)) continue;
      var nx = N[0] / L, ny = N[1] / L, nz = N[2] / L, d = -(nx * P[A * 3] + ny * P[A * 3 + 1] + nz * P[A * 3 + 2]), area = L / 2;
      addPlane(A, nx, ny, nz, d, area); addPlane(B, nx, ny, nz, d, area); addPlane(C, nx, ny, nz, d, area);
      [[A, B], [B, C], [C, A]].forEach(function(e){
        var ek = e[0] < e[1] ? e[0] * n + e[1] : e[1] * n + e[0];
        var u = edgeUse[ek] || (edgeUse[ek] = { n: 0, f: f, a: e[0], b: e[1] });
        u.n++;
      });
    }
    //open edges: a stiff plane through the edge, square to its face
    Object.keys(edgeUse).forEach(function(ek){
      var u = edgeUse[ek];
      if(u.n !== 1) return;
      var f0 = u.f, N = faceN(F[f0 * 3], F[f0 * 3 + 1], F[f0 * 3 + 2]), L = Math.hypot(N[0], N[1], N[2]);
      var ex = P[u.b * 3] - P[u.a * 3], ey = P[u.b * 3 + 1] - P[u.a * 3 + 1], ez = P[u.b * 3 + 2] - P[u.a * 3 + 2], el = Math.hypot(ex, ey, ez);
      if(!(L > 0) || !(el > 0)) return;
      var px = (ey * N[2] - ez * N[1]) / (el * L), py = (ez * N[0] - ex * N[2]) / (el * L), pz = (ex * N[1] - ey * N[0]) / (el * L);
      var d = -(px * P[u.a * 3] + py * P[u.a * 3 + 1] + pz * P[u.a * 3 + 2]), w = 100 * el * el;
      addPlane(u.a, px, py, pz, d, w); addPlane(u.b, px, py, pz, d, w);
    });
    var err = function(qa, qb, x, y, z){
      var o = qa * 10, p = qb * 10, q = function(t){ return Q[o + t] + Q[p + t]; };
      return q(0) * x * x + 2 * q(1) * x * y + 2 * q(2) * x * z + 2 * q(3) * x + q(4) * y * y + 2 * q(5) * y * z + 2 * q(6) * y
           + q(7) * z * z + 2 * q(8) * z + q(9);
    };
    var ver = new Int32Array(n), dead = new Uint8Array(n), fdead = new Uint8Array(m);
    //binary heap of [cost, a, b, verA, verB, x, y, z]
    var H = [];
    var push = function(e){ H.push(e); var c = H.length - 1; while(c > 0){ var p = (c - 1) >> 1; if(H[p][0] <= H[c][0]) break; var t = H[p]; H[p] = H[c]; H[c] = t; c = p; } };
    var pop = function(){
      var top = H[0], last = H.pop();
      if(H.length){ H[0] = last; var c = 0; for(;;){ var l = 2 * c + 1, r = l + 1, s2 = c;
        if(l < H.length && H[l][0] < H[s2][0]) s2 = l; if(r < H.length && H[r][0] < H[s2][0]) s2 = r;
        if(s2 === c) break; var t = H[s2]; H[s2] = H[c]; H[c] = t; c = s2; } }
      return top;
    };
    var cand = function(a, b){
      var best = null, cs = [[P[a * 3], P[a * 3 + 1], P[a * 3 + 2]], [P[b * 3], P[b * 3 + 1], P[b * 3 + 2]],
                             [(P[a * 3] + P[b * 3]) / 2, (P[a * 3 + 1] + P[b * 3 + 1]) / 2, (P[a * 3 + 2] + P[b * 3 + 2]) / 2]];
      for(var t = 0; t < 3; t++){ var e = err(a, b, cs[t][0], cs[t][1], cs[t][2]); if(!best || e < best[0]) best = [e, cs[t]]; }
      push([Math.max(0, best[0]), a, b, ver[a], ver[b], best[1][0], best[1][1], best[1][2]]);
    };
    Object.keys(edgeUse).forEach(function(ek){ var u = edgeUse[ek]; cand(u.a, u.b); });
    var live = m;
    var ring = function(v){                     //neighbour vertices of v over its live faces
      var out = {};
      vt[v].forEach(function(f){ if(fdead[f]) return; for(var t = 0; t < 3; t++){ var w = F[f * 3 + t]; if(w !== v) out[w] = 1; } });
      return out;
    };
    while(live > target && H.length){
      var e = pop(), a = e[1], b = e[2];
      if(dead[a] || dead[b] || ver[a] !== e[3] || ver[b] !== e[4]) continue;
      //link condition: the shared neighbours are exactly the faces' third corners
      var ra = ring(a), rb = ring(b), shared = 0, edgeFaces = 0;
      if(!ra[b]) continue;
      for(var w in ra) if(rb[w]) shared++;
      vt[a].forEach(function(f){ if(!fdead[f] && (F[f * 3] === b || F[f * 3 + 1] === b || F[f * 3 + 2] === b)) edgeFaces++; });
      if(shared !== edgeFaces) continue;
      //no face turns over (or collapses to a sliver)
      var np = [e[5], e[6], e[7]], ok = true;
      [a, b].forEach(function(v){
        if(!ok) return;
        vt[v].forEach(function(f){
          if(!ok || fdead[f]) return;
          var c0 = F[f * 3], c1 = F[f * 3 + 1], c2 = F[f * 3 + 2];
          if((c0 === a || c1 === a || c2 === a) && (c0 === b || c1 === b || c2 === b)) return;
          var N0 = faceN(c0, c1, c2), o = [c0, c1, c2].indexOf(v), tri = [c0, c1, c2];
          //the moved corner first, so faceN can take its new position
          var N1 = faceN(tri[o], tri[(o + 1) % 3], tri[(o + 2) % 3], np);
          var l0 = Math.hypot(N0[0], N0[1], N0[2]), l1 = Math.hypot(N1[0], N1[1], N1[2]);
          if(!(l1 > 1e-12) || (l0 > 0 && (N0[0] * N1[0] + N0[1] * N1[1] + N0[2] * N1[2]) / (l0 * l1) < 0.2)) ok = false;
        });
      });
      if(!ok) continue;
      //collapse b into a
      P[a * 3] = np[0]; P[a * 3 + 1] = np[1]; P[a * 3 + 2] = np[2];
      for(k = 0; k < 10; k++) Q[a * 10 + k] += Q[b * 10 + k];
      vt[b].forEach(function(f){
        if(fdead[f]) return;
        var hasA = F[f * 3] === a || F[f * 3 + 1] === a || F[f * 3 + 2] === a;
        if(hasA){ fdead[f] = 1; live--; return; }
        for(var t = 0; t < 3; t++) if(F[f * 3 + t] === b) F[f * 3 + t] = a;
        vt[a].push(f);
      });
      dead[b] = 1; vt[b] = [];
      vt[a] = vt[a].filter(function(f){ return !fdead[f]; });
      ver[a]++;                                 //a's old edges go stale; its new ones are queued
      var nbs = ring(a);
      for(var w2 in nbs) cand(a, +w2);
    }
    //compact
    var idx = new Int32Array(n).fill(-1), outV = [], outT = [];
    for(var g = 0; g < m; g++){
      if(fdead[g]) continue;
      for(var t2 = 0; t2 < 3; t2++){
        var v2 = F[g * 3 + t2];
        if(idx[v2] < 0){ idx[v2] = outV.length / 3; outV.push(P[v2 * 3], P[v2 * 3 + 1], P[v2 * 3 + 2]); }
        outT.push(idx[v2]);
      }
    }
    return { verts: Float32Array.from(outV), tris: Uint32Array.from(outT) };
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
      var flat = OC.flatParts ? OC.flatParts(desc.parts) : desc.parts;   //a deck collides as its boxes
      for(var k = 0; k < flat.length; k++){
        var pt = flat[k], c0 = pt.c;
        if(pt.type === 'mesh'){                       //a trimesh: hollow, like the exact mesh below
          var mp = new Float32Array(pt.pts.length);
          for(var mj = 0; mj < mp.length; mj += 3){ mp[mj] = pt.pts[mj] * sx; mp[mj + 1] = pt.pts[mj + 1] * sy; mp[mj + 2] = pt.pts[mj + 2] * sz; }
          cd = R.ColliderDesc.trimesh(mp, pt.tris);
          if(cd){ var mcol = world.createCollider(cd.setTranslation(D.t.x, D.t.y, D.t.z).setRotation(D.q)); mcol._alandHollow = true; out.push(mcol); }
          continue;
        }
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
      var col = world.createCollider(cd);
      col._alandHollow = true;                    //a surface, not a solid...
      col._alandShells = _shellsOf(P, I, lo, hi); //...and which parts of it close over themselves
      routeMeshes.built.push({ col: col, lo: lo, hi: hi,
        entry: { assetId: 'route:' + m.pathId, insts: [{ id: m.pathId }], assetRef: { config: { surfaceType: m.tag || 'default' } } },
        P: { desc: { cosWalk: cosWalkDefault } } });
    });
    routeMeshes.dirty = false;
  }
  //WHICH PARTS OF A ROUTE'S MESH HAVE AN INSIDE. A kit deck a little over Step Up stood the body on its
  //UNDERSIDE, as placed decks did before _insideHollow (found 2026-12-24). Counting every face overhead
  //does not work here: one mesh holds many pieces, which overlap, and some are one-sided (a plank with no
  //bottom), under which everything would read as inside. So the mesh is split into connected parts
  //(triangles sharing a corner position), and a part counts only when a vertical line meets it an even
  //number of times (sampled through its own triangles): it has a bottom for every top. Missing END faces
  //do not matter, and neither does the winding. A part that fails behaves as it did: footing from above
  //and from below.
  var SHELL_SAMPLES = 16, SHELL_CELL_M = 2, SHELL_CELLS_MAX = 512;
  function _shellsOf(P, I, lo, hi){
    var nT = (I.length / 3) | 0, nV = (P.length / 3) | 0, up = new Int32Array(nV), at = new Map(), i, t;
    var find = function(v){ while(up[v] !== v){ up[v] = up[up[v]]; v = up[v]; } return v; };
    for(i = 0; i < nV; i++){
      var key = Math.round(P[i * 3] * 1000) + ',' + Math.round(P[i * 3 + 1] * 1000) + ',' + Math.round(P[i * 3 + 2] * 1000);
      var same = at.get(key);
      if(same === undefined){ at.set(key, i); up[i] = i; } else up[i] = same;
    }
    for(t = 0; t < nT; t++){
      var ra = find(I[t * 3]);
      up[find(I[t * 3 + 1])] = ra; up[find(I[t * 3 + 2])] = ra;
    }
    var S = { P: P, I: I, part: new Int32Array(nT), closed: [], cells: new Map(), x0: lo[0], z0: lo[1],
              cell: Math.max(SHELL_CELL_M, (hi[0] - lo[0]) / SHELL_CELLS_MAX, (hi[1] - lo[1]) / SHELL_CELLS_MAX) };
    var ids = new Map(), flat = [];                //flat[part]: its triangles with a plan area
    for(t = 0; t < nT; t++){
      var root = find(I[t * 3]), id = ids.get(root);
      if(id === undefined){ id = flat.length; ids.set(root, id); flat.push([]); }
      S.part[t] = id;
      var a = I[t * 3] * 3, b = I[t * 3 + 1] * 3, c = I[t * 3 + 2] * 3;
      if(Math.abs((P[b] - P[a]) * (P[c + 2] - P[a + 2]) - (P[c] - P[a]) * (P[b + 2] - P[a + 2])) < 1e-7) continue;   //upright
      flat[id].push(t);
      var cx1 = Math.floor((Math.max(P[a], P[b], P[c]) - S.x0) / S.cell), cz1 = Math.floor((Math.max(P[a + 2], P[b + 2], P[c + 2]) - S.z0) / S.cell);
      for(var cx = Math.floor((Math.min(P[a], P[b], P[c]) - S.x0) / S.cell); cx <= cx1; cx++)
        for(var cz = Math.floor((Math.min(P[a + 2], P[b + 2], P[c + 2]) - S.z0) / S.cell); cz <= cz1; cz++){
          var k = cx * 65536 + cz, list = S.cells.get(k);
          if(list) list.push(t); else S.cells.set(k, [t]);
        }
    }
    for(var p = 0; p < flat.length; p++){
      var f = flat[p], step = Math.max(1, f.length / SHELL_SAMPLES), n = 0, odd = 0;
      for(var q = 0; q < f.length; q += step){
        t = f[Math.floor(q)] * 3; n++;
        var va = I[t] * 3, vb = I[t + 1] * 3, vc = I[t + 2] * 3;
        //(off-centre weights: a centroid can fall on another triangle's edge)
        if(_overhead(S, P[va] * 0.41 + P[vb] * 0.33 + P[vc] * 0.26, -Infinity, P[va + 2] * 0.41 + P[vb + 2] * 0.33 + P[vc + 2] * 0.26, p)) odd++;
      }
      S.closed[p] = n > 0 && odd <= n * 0.1;
    }
    return S;
  }
  //Is the number of a part's faces above (x, y, z) odd? `only`: that part; omitted, any CLOSED part
  //(= the point is inside one). Even-odd edge crossings, so an edge two triangles share counts once.
  function _overhead(S, x, y, z, only){
    var list = S.cells.get(Math.floor((x - S.x0) / S.cell) * 65536 + Math.floor((z - S.z0) / S.cell));
    if(!list) return false;
    var P = S.P, I = S.I, odd = {};
    for(var i = 0; i < list.length; i++){
      var t = list[i], part = S.part[t];
      if(only !== undefined ? part !== only : !S.closed[part]) continue;
      var a = I[t * 3] * 3, b = I[t * 3 + 1] * 3, c = I[t * 3 + 2] * 3;
      var ax = P[a], az = P[a + 2], bx = P[b], bz = P[b + 2], cx = P[c], cz = P[c + 2], hit = false;
      if((az > z) !== (bz > z) && x < _edgeX(ax, az, bx, bz, z)) hit = !hit;
      if((bz > z) !== (cz > z) && x < _edgeX(bx, bz, cx, cz, z)) hit = !hit;
      if((cz > z) !== (az > z) && x < _edgeX(cx, cz, ax, az, z)) hit = !hit;
      if(!hit) continue;
      var det = (bx - ax) * (cz - az) - (cx - ax) * (bz - az);
      var u = ((x - ax) * (cz - az) - (cx - ax) * (z - az)) / det, v = ((bx - ax) * (z - az) - (x - ax) * (bz - az)) / det;
      if(P[a + 1] + u * (P[b + 1] - P[a + 1]) + v * (P[c + 1] - P[a + 1]) > y) odd[part] = !odd[part];
    }
    for(var k in odd) if(odd[k]) return true;
    return false;
  }
  //Where the edge crosses z: the same number whichever way round the two triangles sharing it name it.
  function _edgeX(ax, az, bx, bz, z){
    return az < bz ? ax + (z - az) * (bx - ax) / (bz - az) : bx + (z - bz) * (ax - bx) / (az - bz);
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
    if(col._alandShells) return _overhead(col._alandShells, x, y, z);   //a route's merged pieces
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

  //WITH A SUPPORT RADIUS (opts.supportM: a BODY asking, not a foot) the footing must be broad enough
  //to carry it. A rail head is 7 cm wide, flat and within Step Up, so a visitor walking the track
  //popped up onto it wherever the body's centre passed over a rail (2026-11-09). The centre still
  //decides which surfaces there are (a body is not hung on something beside it); a ring of rays at
  //that radius decides whether one is broad: a ray agrees when it finds object ground no more than
  //SUPPORT_DROP_M below the surface's own PLANE there (so a slope, a step up or a rock's shoulder is
  //as broad as it looks), or starts inside something. Fewer than SUPPORT_NEED of the nine: too narrow,
  //and the next surface down is tried. A straight edge passing just outside the centre keeps five.
  //SUPPORT_MIN_M: a small child's ring would fit along a rail head.
  var SUPPORT_RING = 8, SUPPORT_NEED = 5, SUPPORT_DROP_M = 0.06, SUPPORT_MIN_M = 0.12, SUPPORT_HITS = 8;
  //Every walkable face of one collider below `top` at (x,z), into ray.hits; ray.inside when it starts in it.
  function _facesBelow(col, entry, i, P, x, z, top, ray){
    var y0 = top, solid = true, hollow = !!col._alandHollow;
    _ray.origin.x = x; _ray.origin.z = z;
    for(var k = 0; k < SUPPORT_HITS; k++){
      _ray.origin.y = y0;
      var h = col.castRayAndGetNormal(_ray, 1e4, solid);
      if(!h) return;
      if(k === 0 && (!(h.timeOfImpact > 0) || (hollow && _insideHollow(col, x, top, z)))){ ray.inside = true; return; }
      var y = y0 - h.timeOfImpact, s = hollow && h.normal.y < 0 ? -1 : 1;   //(a hollow mesh's winding says nothing)
      if(h.normal.y * s >= P.desc.cosWalk)
        ray.hits.push({ y: y, nx: h.normal.x * s, ny: h.normal.y * s, nz: h.normal.z * s, entry: entry, i: i });
      y0 = y - 0.003; solid = false;          //on below it: a rail does not hide the sleeper under it
    }
  }
  function _broadGroundAt(instancer, x, z, limit, sup){
    var r = Math.max(sup, SUPPORT_MIN_M), rays = [{ dx: 0, dz: 0, hits: [], inside: false }];
    for(var a = 0; a < SUPPORT_RING; a++){
      var th = a / SUPPORT_RING * Math.PI * 2;
      rays.push({ dx: Math.cos(th) * r, dz: Math.sin(th) * r, hits: [], inside: false });
    }
    _each(instancer, x - r, z - r, x + r, z + r, 0, function(col, entry, i, P){
      for(var q = 0; q < rays.length; q++) _facesBelow(col, entry, i, P, x + rays[q].dx, z + rays[q].dz, limit, rays[q]);
    });
    var own = rays[0].hits.sort(function(p, q){ return q.y - p.y; });
    for(var c = 0; c < own.length; c++){
      var f = own[c], n = 1;
      for(var k = 1; k < rays.length; k++){
        var ray = rays[k], floor = f.y - (f.nx * ray.dx + f.nz * ray.dz) / f.ny - SUPPORT_DROP_M;
        if(ray.inside || ray.hits.some(function(h){ return h.y >= floor; })) n++;
      }
      if(n >= SUPPORT_NEED) return _footing(f.y, { x: f.nx, y: f.ny, z: f.nz }, f.entry, f.i);
    }
    return null;
  }
  function _footing(y, normal, entry, i){
    var inst = entry.insts[i], cfg = (entry.assetRef && entry.assetRef.config) || {};
    return { y: y, normal: normal, assetId: entry.assetId,
             instanceId: inst && inst.id != null ? inst.id : null, tag: cfg.surfaceType || 'default' };
  }

  var _ray = null;
  function groundAt(instancer, x, z, limit, opts){
    if(!R || !(limit > -Infinity) || !isFinite(limit)) return null;
    _ray = _ray || new R.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });
    if(opts && opts.supportM > 0) return _broadGroundAt(instancer, x, z, limit, opts.supportM);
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
      best = _footing(y, { x: h.normal.x, y: h.normal.y, z: h.normal.z }, entry, i);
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
        if(pt.pts) for(j = 0; j < pt.pts.length; j++) pts.push(pt.pts[j]);   //hull, mesh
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
    _solidTriMesh: function(p, e, m){ return solidTriMesh(p, e, m); },   //tests + diagnostics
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
