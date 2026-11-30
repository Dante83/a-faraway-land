//layer-bridge/navmesh.js — Navmesh bake, overlays (traction / slide) and live paint preview.
//
//One of the editor/src/layer-bridge/*.js parts (load order: editor/index.html). Names shared
//between parts go through the private namespace LBP (= ALandEditor._layerBridge); see layer-bridge/core.js.


(function(){
  var B = window.ALandEditor;
  if(!B || !B.layers){ console.warn('[a-faraway-land editor] layer-bridge: store missing'); return; }
  var L = window.ALand && ALand.runtime && ALand.runtime.layers;
  if(!L){ console.warn('[a-faraway-land editor] layer-bridge: layer namespace missing'); return; }
  var LBP = B._layerBridge = B._layerBridge || {};

  //--- navmesh (the avatar↔world interface) ------------------------------------
  //Bake the traction field NavmeshBake derives (slope × material movement × water ×
  //painted overrides × path roadbeds × solid objects) — the terrain side of the
  //a-land-avatar-contract. Same rails as the acoustic bake: uniform LOD-0 heights,
  //thread-bound samplers pre-flattened for the worker, result parked on B._navmeshBake
  //with a staleness fingerprint, written at Bake & Export. Painting (walk/block/sink)
  //files 'paint' dab ops on navmesh layers exactly like the water masks — undo/history/
  //save for free; spawn markers ride the same op log as 'place' instances.

  function _targetNavmeshLayerId(){
    var id = LBP._targetLayerId();
    var l = id ? B.layers._stack.find(id) : null;
    if(l && l.kind === 'navmesh') return id;
    var ls = B.layers._stack.layers;
    for(var i = 0; i < ls.length; i++) if(ls[i].kind === 'navmesh') return ls[i].id;
    return null;
  }

  //File one navmesh paint stroke (walkPaint/blockPaint/sinkPaint) as ONE undoable op.
  //sinkPaint carries its authored depth (m) in the payload — the fold reads it back.
  B._fileNavPaintStroke = function(baseId, dabs, radiusM, erase, extra){
    if(!dabs || !dabs.length) return false;
    var layerId = _targetNavmeshLayerId();
    if(layerId == null) return false;
    var payload = { radius: radiusM, dabs: dabs };
    if(extra) for(var k in extra){ if(extra.hasOwnProperty(k)) payload[k] = extra[k]; }
    var op = L.Operation({ layerId: layerId, kind: 'paint',
                           toolId: erase ? baseId + 'Erase' : baseId,
                           payload: payload });
    B.layers.recordStroke(layerId, op);
    if(B.layers._bump) B.layers._bump();
    if(B.onChange) B.onChange();
    if(B._updateNavPaintOverlay) B._updateNavPaintOverlay();
    _scheduleNavAutoRebake();
    return true;
  };

  //All visible navmesh layers' paint ops for one tool family, stack + log order.
  function _navPaintOps(baseId){
    var stack = B.layers._stack, layers = stack.layers, out = [];
    for(var i = 0; i < layers.length; i++){
      var l = layers[i];
      if(l.kind !== 'navmesh' || !l.visible || !LBP._ancestorsVisible(stack, l) || !l.opLog) continue;
      var ops = l.opLog.ops;
      for(var j = 0; j < ops.length; j++){
        var op = ops[j];
        if(op.kind === 'paint' && (op.toolId === baseId || op.toolId === baseId + 'Erase')) out.push(op);
      }
    }
    return out;
  }

  //Fold the painted overrides into bake-resolution float grids { walk, block, sinkM }.
  //walk/block are 0/1 coverage (the _rasterPaintOps idiom); sinkM writes each op's
  //authored depth in metres (later ops overwrite — erase restores 0). Null when nothing
  //is painted at all.
  function _foldNavmeshPaint(nq, size){
    var walkOps = _navPaintOps('walkPaint'), blockOps = _navPaintOps('blockPaint');
    var sinkOps = _navPaintOps('sinkPaint');
    if(!walkOps.length && !blockOps.length && !sinkOps.length) return null;
    var N = nq * nq;
    var out = { walk: new Float32Array(N), block: new Float32Array(N), sinkM: new Float32Array(N) };
    var wMask = LBP._rasterPaintOps(walkOps, 'walkPaintErase', nq, nq, 0, 0, size[0], size[1]);
    var bMask = LBP._rasterPaintOps(blockOps, 'blockPaintErase', nq, nq, 0, 0, size[0], size[1]);
    var i;
    if(wMask) for(i = 0; i < N; i++) out.walk[i] = wMask[i];
    if(bMask) for(i = 0; i < N; i++) out.block[i] = bMask[i];
    for(var o = 0; o < sinkOps.length; o++){
      var op = sinkOps[o], p = op.payload || {};
      var v = op.toolId === 'sinkPaintErase' ? 0 : (p.sinkDepthM != null ? +p.sinkDepthM : 0.2);
      var dabs = p.dabs || [];
      var r = Math.max(0.5, (p.radius || 10) / (size[0] / nq)), r2 = r * r;
      for(var d = 0; d < dabs.length; d++){
        var cx = dabs[d].worldX / size[0] * nq - 0.5, cy = dabs[d].worldZ / size[1] * nq - 0.5;
        var x0 = Math.max(0, Math.round(cx - r)), x1 = Math.min(nq - 1, Math.round(cx + r));
        var y0 = Math.max(0, Math.round(cy - r)), y1 = Math.min(nq - 1, Math.round(cy + r));
        for(var y = y0; y <= y1; y++){
          for(var x = x0; x <= x1; x++){
            var ddx = x - cx, ddy = y - cy;
            if(ddx * ddx + ddy * ddy <= r2) out.sinkM[y * nq + x] = v;
          }
        }
      }
    }
    return out;
  }

  //Spawn markers: 'place' instances with navKind on navmesh layers.
  B._placeNavMarker = function(instance){
    var layerId = _targetNavmeshLayerId();
    if(layerId == null || !instance) return false;
    var op = L.Operation({ layerId: layerId, kind: 'place', toolId: 'spawn',
                           payload: { instances: [instance] } });
    B.layers.recordStroke(layerId, op);
    if(B.layers._bump) B.layers._bump();
    if(B.onChange) B.onChange();
    if(B._updateNavPaintOverlay) B._updateNavPaintOverlay();
    _scheduleNavAutoRebake();
    return true;
  };
  function _gatherNavSpawns(){
    var stack = B.layers._stack, layers = stack.layers, out = [];
    for(var i = 0; i < layers.length; i++){
      var l = layers[i];
      if(l.kind !== 'navmesh' || !l.visible || !LBP._ancestorsVisible(stack, l)) continue;
      var insts = ALand.runtime.layers.ObjectCompositor.fold(l);
      for(var j = 0; j < insts.length; j++){
        var it = insts[j];
        if(it && it.navKind) out.push({ id: it.id, x: it.x, z: it.z, kind: it.navKind, label: it.label || '' });
      }
    }
    return out;
  }
  B._navSpawns = _gatherNavSpawns;

  //Solid placed objects as navmesh blockers + walkable-top surfaces. Own gather (not
  //the light one) because navmesh needs the walkable/tag annotations, but the same
  //one-definition rules: occlusionOf says what blocks (solid walls yes, foliage no),
  //walkableOf says what carries ('top' = box top; 'collider' rides the soup gather
  //below and keeps the box itself walkable:'none').
  function _gatherNavmeshBoxes(){
    var d = B.director, out = [];
    var plan = LBP._buildObjectPlan();
    for(var p = 0; p < plan.length; p++){
      var insts = plan[p].instances || [];
      for(var i = 0; i < insts.length; i++){
        var inst = insts[i];
        var a = (B.objects && B.objects.getAsset) ? B.objects.getAsset(inst.assetId) : null;
        if(!a || !a.size) continue;
        var cfg = a.config || {};
        if(ALand.runtime.ObjectLibrary.occlusionOf(cfg) !== 'solid') continue;
        //Phantom (its own pick or its folder's): pass-through, so no blocker and no footing.
        if(ALand.runtime.ObjectLibrary.collidesOf(a) === 'phantom') continue;
        var sA = ALand.runtime.ObjectLibrary.scaleAxesOf(inst), ms = ALand.runtime.ObjectLibrary.metricSizeOf(a);
        var wk = ALand.runtime.ObjectLibrary.walkableOf(cfg);
        if(wk === 'collider' && !a._colliderScene) wk = 'top';   //degrade without a hull
        //THE SAME SHAPE THE AVATAR COLLIDES WITH (ObjectColliders): a tree blocks its trunk, not its
        //canopy's footprint; grass and see-through cards block nothing. Walkable tops keep the
        //whole box: that is footing, and the box is what the surface pass extracts.
        //Pieces from the Collision tab (an arch's pillars and lintel) block one by one, each at its own height.
        var OC = ALand.runtime.ObjectColliders, fps = null;
        if(wk !== 'top' && OC && OC.measureAsset && OC.footprints){
          var shape = OC.measureAsset(a);
          if(shape){
            fps = OC.footprints(shape, cfg.scale || 1, ALand.runtime.ObjectLibrary.scaleAxesOf(inst, 1), inst.rotationY || 0);
            if(!fps.length) continue;                             //collides as nothing: no blocker
          }
        }
        var gy = (d && d.getHeightAt) ? d.getHeightAt(inst.x, inst.z) + (inst.yOffset || 0) : null;
        (fps || [null]).forEach(function(fp, k){
          out.push({
            id: fps && fps.length > 1 ? inst.id + ':' + k : inst.id, x: inst.x + (fp ? fp.dx : 0), z: inst.z + (fp ? fp.dz : 0),
            y: gy != null && fp && fp.dy != null ? gy + fp.dy : gy,
            yaw: inst.rotationY || 0,
            sx: fp ? fp.sx : ms.x * sA[0], sy: fp && fp.sy != null ? fp.sy : ms.y * sA[1], sz: fp ? fp.sz : ms.z * sA[2],
            walkable: wk === 'top' ? 'top' : 'none',
            tag: cfg.surfaceType || 'default'
          });
        });
      }
    }
    return out;
  }

  //Collision-hull triangle soups for walkable:'collider' instances — EDITOR-ONLY input
  //(the parsed hull lives on asset._colliderScene for this session; the bake exports
  //derived patches, so the runtime never needs the hull itself). World-space Float32
  //triangles, pre-filtered to upward faces (n.y ≥ cos 50°), capped per instance.
  var SOUP_MAX_TRIS = 20000, SOUP_UP_COS = Math.cos(50 * Math.PI / 180);
  function _gatherSurfaceSoups(){
    var out = [];
    if(typeof THREE === 'undefined') return out;
    var d = B.director;
    var plan = LBP._buildObjectPlan();
    for(var p = 0; p < plan.length; p++){
      var insts = plan[p].instances || [];
      for(var i = 0; i < insts.length; i++){
        var inst = insts[i];
        var a = (B.objects && B.objects.getAsset) ? B.objects.getAsset(inst.assetId) : null;
        if(!a || !a._colliderScene) continue;
        var cfg = a.config || {};
        if(ALand.runtime.ObjectLibrary.walkableOf(cfg) !== 'collider') continue;
        //Per-axis scale is applied in the ASSET-LOCAL frame and then yawed, matching
        //ObjectInstancer's M = T · Ry(yaw) · S — scale first, spin second. (`sy` below is
        //sin(yaw), which is why the scale factors are sAx/sAy/sAz.)
        var sA = ALand.runtime.ObjectLibrary.scaleAxesOf(inst);
        var sAx = sA[0], sAy = sA[1], sAz = sA[2];
        var yaw = inst.rotationY || 0, cy = Math.cos(yaw), sy = Math.sin(yaw);
        //Ground the hull the way the instancer grounds the render mesh: lowest point
        //of the RENDER scene sits on the terrain (yRef − minY·s) — a VERTICAL measure,
        //so it follows the vertical factor.
        //Z-up assets are stood up by the instancer's Rx(−90°) correction, (x, y, z) → (x, z, −y);
        //the hull must be too, or it walks on a rock lying on its side (ObjectPhysics agrees).
        var zUp = cfg.upAxis === 'z';
        if(a._navMinY == null || a._navMinYUp !== zUp){
          try { var bb = new THREE.Box3().setFromObject(a.scene || a._colliderScene); a._navMinY = zUp ? bb.min.z : bb.min.y; }
          catch(e){ a._navMinY = 0; }
          a._navMinYUp = zUp;
        }
        var baseY = ((d && d.getHeightAt) ? d.getHeightAt(inst.x, inst.z) : 0)
                  + (inst.yOffset || 0) - a._navMinY * sAy;
        var tris = [];
        a._colliderScene.updateMatrixWorld(true);
        a._colliderScene.traverse(function(node){
          if(tris.length >= SOUP_MAX_TRIS * 9) return;
          if(!node.isMesh || !node.geometry || !node.geometry.attributes.position) return;
          var pos = node.geometry.attributes.position, idx = node.geometry.index;
          var mw = node.matrixWorld;
          var va = new THREE.Vector3(), vb = new THREE.Vector3(), vc = new THREE.Vector3();
          var count = idx ? idx.count : pos.count;
          for(var t = 0; t + 2 < count && tris.length < SOUP_MAX_TRIS * 9; t += 3){
            var ia = idx ? idx.getX(t) : t, ib = idx ? idx.getX(t + 1) : t + 1, ic = idx ? idx.getX(t + 2) : t + 2;
            va.fromBufferAttribute(pos, ia).applyMatrix4(mw);
            vb.fromBufferAttribute(pos, ib).applyMatrix4(mw);
            vc.fromBufferAttribute(pos, ic).applyMatrix4(mw);
            if(zUp){ va.set(va.x, va.z, -va.y); vb.set(vb.x, vb.z, -vb.y); vc.set(vc.x, vc.z, -vc.y); }
            //asset-local → world: scale, yaw about Y, translate to the instance.
            var axw = inst.x + (va.x * sAx * cy + va.z * sAz * sy), ayw = baseY + va.y * sAy, azw = inst.z + (-va.x * sAx * sy + va.z * sAz * cy);
            var bxw = inst.x + (vb.x * sAx * cy + vb.z * sAz * sy), byw = baseY + vb.y * sAy, bzw = inst.z + (-vb.x * sAx * sy + vb.z * sAz * cy);
            var cxw = inst.x + (vc.x * sAx * cy + vc.z * sAz * sy), cyw = baseY + vc.y * sAy, czw = inst.z + (-vc.x * sAx * sy + vc.z * sAz * cy);
            var ux = bxw - axw, uy = byw - ayw, uz = bzw - azw;
            var vx = cxw - axw, vyy = cyw - ayw, vz = czw - azw;
            var nx = uy * vz - uz * vyy, ny = uz * vx - ux * vz, nz = ux * vyy - uy * vx;
            var nl = Math.sqrt(nx * nx + ny * ny + nz * nz);
            if(!(nl > 0) || Math.abs(ny) / nl < SOUP_UP_COS) continue;   //keep walkable pitches
            tris.push(axw, ayw, azw, bxw, byw, bzw, cxw, cyw, czw);
          }
        });
        if(tris.length >= 9) out.push({ id: inst.id, tris: new Float32Array(tris),
                                        tag: cfg.surfaceType || 'default' });
      }
    }
    return out;
  }

  //What a route is made of underfoot (RouteMeshBuilder.footTagsFor — the same function a build
  //asks, so a deck sounds the same in both): its strip material's surfaceType, and its kit's.
  function _routeFootTags(def, e){
    var RMBt = ALand.runtime && ALand.runtime.RouteMeshBuilder;
    if(!RMBt || !RMBt.footTagsFor) return { tag: null, deckTag: null, movement: null };
    var p = def.params || {};
    var placements = (p.kitId && B._routePlacements) ? B._routePlacements(def, e) : null;
    var resolve = (B.objects && B.objects.getAsset) ? function(id){ return B.objects.getAsset(id); } : null;
    return RMBt.footTagsFor(B.director, { params: p, placements: placements }, resolve);
  }

  //Every solved route in the shape PathNav consumes. This is the editor's half of the
  //editor/build split: here the solves come from the live cache, and in a shipped world
  //NavmeshRuntime builds the same array from the packed solves in objects.json — so both
  //ends put the SAME geometry into the navmesh instead of the build putting none.
  function _navRoutes(){
    if(!B._allRouteDefs || !B._ensureRouteSolve) return [];
    var out = [], defs = B._allRouteDefs();
    for(var r = 0; r < defs.length; r++){
      var def = defs[r].def;
      var e = B._ensureRouteSolve(def);
      if(!e || !e.solve) continue;
      //How far this road's surface is DRAWN above its bed. The bake writes walk heights, so
      //without it a baked world puts the avatar under its own roads — the same identity the
      //runtime honours, read from the same function the mesh lays its vertices with.
      var RMBn = ALand.runtime && ALand.runtime.RouteMeshBuilder;
      var mat = (def.params && def.params.materialId && B._routeSurfaceMaterial)
              ? B._routeSurfaceMaterial(def.params.materialId) : null;
      //A KIT road's footing is its pieces' OWN COLLIDER (RouteMeshBuilder hands ObjectPhysics the bent
      //pieces as they are drawn; getGroundAt takes it where it is higher than the bed). The bake once
      //lifted the whole road by an estimate of the kit's deck height instead, and across the road's
      //full width - and as straight 16 m chords where it measured clear of the ground - that estimate
      //stood over the real ballast in places: an invisible road under the visitor's feet, with the
      //road's sound instead of the kit's (2026-11-09). The bed stays the bed.
      var ft = _routeFootTags(def, e);
      out.push({ pathId: def.pathId, solve: e.solve, params: def.params || {},
                 tag: ft.tag, deckTag: ft.deckTag, footing: ft.movement,
                 liftM: (RMBn && RMBn.surfaceLiftFor)
                          ? RMBn.surfaceLiftFor(mat, RMBn.worstReliefFor(B.director), def.params || {}) : 0,
                 //...and the end dive, so the footing runs out under the grass exactly where
                 //the ribbon does instead of standing half a metre over a buried road.
                 diveM: (RMBn && RMBn.endDiveFor) ? RMBn.endDiveFor(def.params || {}) : 0 });
    }
    return out;
  }

  //Elevated ribbons from the solved routes — the stretches that need a real multi-level
  //surface patch because they do NOT coincide with the ground. PathNav owns the rule; this
  //just hands it the live solves and a ground sampler to measure against.
  function _gatherNavDecks(){
    var PN = ALand.runtime.terrain && ALand.runtime.terrain.PathNav;
    var d = B.director;
    if(!PN) return [];
    //Give PathNav a real ground sampler so it can catch stretches that stand OFF the
    //terrain — not just bridge decks, but any roadbed the carve has not (or cannot) put
    //the ground under. Without one it emits bridges only, which is what this used to do.
    return PN.surfaceChords(_navRoutes(), {
      terrainAt: (d && d.getHeightAt) ? function(x, z){ return d.getHeightAt(x, z); } : null
    });
  }

  //The roadbed grids { cover, y, state } the bake reads slope and flags from. PathNav owns
  //the rasterization (see there for why y is the roadbed profile and not the heightfield).
  function _rasterizeNavPathGrids(nq, size){
    var PN = ALand.runtime.terrain && ALand.runtime.terrain.PathNav;
    if(!PN) return null;
    return PN.rasterizeGrids(_navRoutes(), { n: nq, worldX: size[0], worldZ: size[1],
                                            junctions: B._routeJunctions ? B._routeJunctions() : null });
  }

  //Fingerprint of every navmesh-RELEVANT input: all layer op logs + visibility (navmesh
  //layers INCLUDED — paint and markers stale the bake), material surfaceType/movement,
  //world size, and the water solve stamp (zones ride its depth field).
  function _navmeshFingerprint(){
    var parts = [], stack = B.layers && B.layers._stack;
    if(stack) for(var i = 0; i < stack.layers.length; i++){
      var l = stack.layers[i];
      parts.push(l.id + ':' + ((l.opLog && l.opLog.ops) ? l.opLog.ops.length : 0) + ':' + (l.visible ? 1 : 0));
    }
    var mats = (B.director && B.director.mapJson && B.director.mapJson.materials) || [];
    for(var m = 0; m < mats.length; m++){
      var mt = mats[m] || {};
      parts.push(mt.name + '|' + (mt.surfaceType || '') + '|' + JSON.stringify(mt.movement || null));
    }
    var size = B.getWorldSize && B.getWorldSize();
    if(size) parts.push('w' + size[0] + 'x' + size[1]);
    var S = B._waterSolve;
    parts.push('water:' + (S && S.stats ? (S.stats.wetCells || 0) + ',' + (S.bodies ? S.bodies.length : 0) : 'none'));
    //Routes by their SOLVED ROADBED, not by their layer's op count. The roadbed is a
    //function of the ground under it, so sculpting terrain beneath a road moves where the
    //road walks while the paths layer's op log — and _routeSig, which only sees points and
    //params — stay byte-identical. The bake went stale and nothing said so, and the heatmap
    //kept drawing the old roadbed until someone re-baked by hand.
    //
    //Digest the profile itself rather than the def: it is the one thing that changes in
    //every case that matters (edited route, retargeted params, re-sculpted ground). Strided
    //so a 4 km route costs a few dozen adds, and the solve is cached, so a fingerprint check
    //that finds nothing stale does no solving at all.
    if(B._allRouteDefs && B._ensureRouteSolve){
      var rdefs = B._allRouteDefs();
      for(var q = 0; q < rdefs.length; q++){
        var re = B._ensureRouteSolve(rdefs[q].def);
        if(!re || !re.solve){ parts.push('route:none'); continue; }
        var rsv = re.solve, acc = 0, stride = Math.max(1, rsv.n >> 5);
        for(var t = 0; t < rsv.n; t += stride) acc += Math.round(rsv.y[t] * 100);
        //The deck's footing tags too: re-tagging a kit asset's Surface Type changes what a
        //baked bridge sounds like, and touches neither the op logs nor the materials above.
        var rft = _routeFootTags(rdefs[q].def, re);
        parts.push('route:' + rdefs[q].def.pathId + ':' + rsv.n + ':' + acc +
                   ':' + LBP._spansSig(rsv) + ':' + (rft.tag || '') + '/' + (rft.deckTag || '') +
                   ':' + JSON.stringify(rft.movement || null));
      }
    }
    //OBJECTS' COLLIDERS (David, 2026-11-27: a bone kit's primitives fixed, the bake still walled the
    //area off and never said it was stale). An asset's import scale, collider and its primitives
    //decide the blockers and decks the bake reads (_gatherNavmeshBoxes), and touch no layer's op log.
    var OCf = ALand.runtime.ObjectColliders, assets = (B.objects && B.objects.getAssets) ? B.objects.getAssets() : [];
    for(var ai = 0; ai < assets.length; ai++){
      var as = assets[ai], c = (as && as.config) || {};
      parts.push('obj:' + as.id + ':' + [c.scale, c.upAxis, c.collider, c.colliderPartsScale, c.colliderRadiusM, c.walkSlopeDeg,
        c.walkOn, c.walkable, c.occlusion, c.collides, c.surfaceType, as._colliderScene ? 1 : 0,
        OCf && OCf.partsSig ? OCf.partsSig(c) : ''].join(','));
    }
    return parts.join(';');
  }
  B.navmeshBakeStale = function(){
    return !!(B._navmeshBake && B._navmeshBake.fingerprint !== _navmeshFingerprint());
  };

  //Auto re-bake: painting should not require pressing Re-bake to see the heatmap catch
  //up. Debounced so a flurry of strokes files ONE bake; only once a first bake exists
  //(baking at all stays an explicit choice) and only while working in navmesh mode.
  //If strokes landed DURING a bake, the chain re-checks staleness and goes again.
  var _navRebakeTimer = null;
  function _scheduleNavAutoRebake(){
    if(!B._navmeshBake || !B.ui || (B.ui.mode !== 'navmesh' && !B._avatarSeated)) return;
    if(_navRebakeTimer) clearTimeout(_navRebakeTimer);
    _navRebakeTimer = setTimeout(function(){
      _navRebakeTimer = null;
      if(!B.navmeshBakeStale || !B.navmeshBakeStale()) return;
      B.generateNavmeshBake({}).then(function(){
        if(B.navmeshBakeStale && B.navmeshBakeStale()) _scheduleNavAutoRebake();
      });
    }, 1200);
  }
  B._scheduleNavAutoRebake = _scheduleNavAutoRebake;

  //AN AVATAR IN THE WORLD BAKES ITS OWN GROUND (David, 2026-11-27: "That gets baked... FAST so it might be
  //something worth just doing when we import an avatar"). The bake is a few seconds on a worker, and a stale
  //one walls a visitor in with blockers from a collider since fixed. So when an avatar claims the seat
  //(aland-avatar-slot), a missing or stale bake is baked there and then; and while one is seated, any edit
  //that stales it is re-baked (debounced, the auto re-bake above) in every mode, not only Navmesh. A check
  //every NAV_SEATED_POLL_MS catches what no edit hook announces (an asset's Collision tab, its scale).
  var NAV_SEATED_POLL_MS = 3000, _navSeatPoll = null;
  function _onAvatarClaimed(){
    B._avatarSeated = true;
    if(!B._navmeshBake || (B.navmeshBakeStale && B.navmeshBakeStale())){
      B.generateNavmeshBake({}).then(function(){ if(B.navmeshBakeStale && B.navmeshBakeStale()) _scheduleNavAutoRebake(); });
    }
    if(!_navSeatPoll) _navSeatPoll = setInterval(function(){
      if(B._avatarSeated && !B._navmeshBakePromise && B.navmeshBakeStale && B.navmeshBakeStale()) _scheduleNavAutoRebake();
    }, NAV_SEATED_POLL_MS);
  }
  function _onAvatarReleased(){
    B._avatarSeated = false;
    if(_navSeatPoll){ clearInterval(_navSeatPoll); _navSeatPoll = null; }
  }
  (function hookSeat(){
    var sc = typeof document !== 'undefined' && document.querySelector('a-scene');
    if(!sc){ if(typeof setTimeout !== 'undefined') setTimeout(hookSeat, 500); return; }
    sc.addEventListener('aland-avatar-claimed', _onAvatarClaimed);
    sc.addEventListener('aland-avatar-released', _onAvatarReleased);
  })();

  //Run the navmesh bake against the LIVE world. params: { resolution } (default the
  //native bake res capped at 1024 — worker transfer stays ~50 MB). Returns Promise<
  //result|null>; parks the result on B._navmeshBake for Bake & Export + overlays.
  B.generateNavmeshBake = function(params, onProgress){
    if(B._navmeshBakePromise) return B._navmeshBakePromise;
    var d = B.director;
    if(!d || !B.heightReady || !B.heightReady()) return Promise.resolve(null);
    var size = B.getWorldSize(); if(!size) return Promise.resolve(null);
    var bakeFp = _navmeshFingerprint();
    params = params || {};
    var n = (params.resolution | 0) || Math.min(1024, B.nativeBakeResolution());
    var vr = ALand.core.heightEncoding(d.mapJson);
    var Bake = ALand.runtime.terrain && ALand.runtime.terrain.NavmeshBake;
    if(!Bake){ console.warn('[a-faraway-land editor] NavmeshBake not loaded'); return Promise.resolve(null); }

    var simProgress = onProgress ? function(frac, phase){ onProgress(0.2 + 0.8 * frac, phase); } : null;
    var p = B.sampleHeightGridUniform(n, onProgress ? function(frac){ onProgress(frac * 0.15, 'sampling'); } : null)
      .then(function(grid){
        if(!grid){ console.warn('[a-faraway-land editor] navmesh bake: no height sampled (terrain not streamed?)'); return null; }
        if(onProgress) onProgress(0.16, 'gathering');
        //Thread-bound inputs, sampled main-side.
        var mvGrid = Bake.sampleMovementGrid(function(wx, wz){ return d.getMovementAt(wx, wz); }, 256, size[0], size[1]);
        var paint = _foldNavmeshPaint(n, size);
        var pathGrids = _rasterizeNavPathGrids(n, size);
        var objects = _gatherNavmeshBoxes();
        var soups = _gatherSurfaceSoups();
        var decks = _gatherNavDecks();
        var spawns = _gatherNavSpawns();
        //Water: the parked solve's own fields (the tiles are its export — one producer).
        var S = B._waterSolve, water = null;
        if(S && S.depth) water = { w: S.w, h: S.h, level: S.level, depth: S.depth };
        return _runBake(grid, mvGrid, paint, water, pathGrids, objects, soups, decks, spawns);
      })
      .then(function(res){
        if(res){
          B._navmeshBake = { result: res, bakedAt: Date.now(), fingerprint: bakeFp };
          //The live field IS the freshest navmesh — the runtime queries (and the debug
          //capsule riding them) adopt it immediately, no export round-trip needed.
          var nr = d.getNavmesh && d.getNavmesh();
          if(nr && nr.setLiveField) nr.setLiveField(res);
          if(B._updateNavOverlays) B._updateNavOverlays();
          if(B.onChange) B.onChange();
        }
        return res;
      });
    p = p.then(function(r){ B._navmeshBakePromise = null; return r; },
               function(e){ B._navmeshBakePromise = null; throw e; });
    B._navmeshBakePromise = p;
    return p;

    function _runBake(grid, mvGrid, paint, water, pathGrids, objects, soups, decks, spawns){
      var msg = { cmd: 'bake', grid: grid, w: n, h: n, worldX: size[0], worldZ: size[1],
                  verticalRange: vr, movementGrid: mvGrid, paint: paint, water: water,
                  pathGrids: pathGrids, objects: objects, surfaceSoups: soups, decks: decks,
                  spawns: spawns, params: params };
      if(typeof Worker === 'undefined') return _runInline(msg);
      return new Promise(function(resolve){
        var worker;
        try { worker = new Worker('/editor/src/navmesh-worker.js'); }
        catch(err){ console.warn('[a-faraway-land editor] navmesh worker spawn failed, running inline:', err); resolve(_runInline(msg)); return; }
        worker.onmessage = function(ev){
          var m = ev.data || {};
          if(m.type === 'progress'){ if(simProgress) simProgress(m.frac, m.phase); return; }
          if(m.type === 'error'){ console.error('[a-faraway-land editor] navmesh bake failed:', m.message); worker.terminate(); resolve(null); return; }
          if(m.type === 'done'){ worker.terminate(); resolve(m.result || null); }
        };
        worker.onerror = function(err){ console.error('[a-faraway-land editor] navmesh worker error:', err.message); worker.terminate(); resolve(null); };
        var transfers = [msg.grid.buffer,
          mvGrid.muS.buffer, mvGrid.muK.buffer, mvGrid.sink.buffer, mvGrid.maxSink.buffer,
          mvGrid.drag.buffer, mvGrid.suction.buffer, mvGrid.rest.buffer, mvGrid.squish.buffer,
          mvGrid.rebound.buffer, mvGrid.wet.buffer, mvGrid.soil.buffer, mvGrid.tag.buffer];
        if(paint){ transfers.push(paint.walk.buffer, paint.block.buffer, paint.sinkM.buffer); }
        if(pathGrids){ transfers.push(pathGrids.cover.buffer, pathGrids.y.buffer, pathGrids.state.buffer); }
        for(var si = 0; si < soups.length; si++) transfers.push(soups[si].tris.buffer);
        //Water fields are NOT transferred — the live solve keeps them (structured clone copies).
        worker.postMessage(msg, transfers);
      });
    }
    function _runInline(msg){
      msg.onProgress = simProgress;
      try { return Promise.resolve(Bake.run(msg)); }
      catch(e){ console.error('[a-faraway-land editor] navmesh bake failed:', e); return Promise.resolve(null); }
    }
  };

  //Bake-time refresh (the water/acoustics pattern): the traction field is a function of
  //terrain + materials + water + paint, so ⌘B re-derives it whenever the project has any
  //navmesh authoring, any material movement override, or a previous bake to keep fresh.
  //Bare worlds skip it (resolves false) — the runtime derives live instead.
  window.ALandEditor.refreshNavmeshForBake = function(){
    var wants = !!B._navmeshBake;
    //...and a bake ALREADY ON DISK is a previous bake to keep fresh, whether or not this session
    //made one. B._navmeshBake lives in memory only, so after a reload a world with no navmesh
    //paint and no movement overrides skipped this step and Compile shipped the old tiles as they
    //were: sunken-shores went out on Nov 29 with a Nov 27 navmesh that held none of its roads.
    var mj = B.director && B.director.mapJson;
    if(mj && ((mj.sources && mj.sources.navmesh) || mj.physics)) wants = true;
    var stack = B.layers && B.layers._stack;
    if(!wants && stack) for(var i = 0; i < stack.layers.length; i++){
      var l = stack.layers[i];
      if(l.kind === 'navmesh' && l.opLog && l.opLog.ops && l.opLog.ops.length){ wants = true; break; }
    }
    if(!wants){
      var mats = (B.director && B.director.mapJson && B.director.mapJson.materials) || [];
      for(var m = 0; m < mats.length; m++) if(mats[m] && mats[m].movement){ wants = true; break; }
    }
    if(!wants) return Promise.resolve(false);
    //A bake whose fingerprint still matches the world is reused — nothing it reads has moved.
    if(B._navmeshBake && B._navmeshBake.result && !B.navmeshBakeStale()){
      console.info('[a-faraway-land editor] bake: navmesh REUSED — the last bake still matches this world');
      return Promise.resolve('reused');
    }
    return B.generateNavmeshBake().then(function(r){ return !!r; }, function(e){
      console.error('[a-faraway-land editor] navmesh bake at export failed:', e);
      return false;
    });
  };

  //--- navmesh overlays (traction heatmap + slide arrows) ----------------------
  //Editor-only debug view of the parked bake: a decimated quad sheet draped 0.15 m over
  //the terrain, vertex-colored green→amber→red by traction (blue tints wade/swim, near-
  //black = blocked, violet = deepsink), plus slide arrows (line segments with chevron
  //heads) where the field slides. Rebuilt on bake; toggled from the navmesh panel.
  var _navHeatMesh = null, _navArrowLines = null, _navSurfMesh = null, _navEdgeLines = null;
  B.ui.navHeatmap = !!B.ui.navHeatmap;
  B.ui.navArrows = !!B.ui.navArrows;
  B.ui.navSurfaces = !!B.ui.navSurfaces;
  B.setNavOverlay = function(which, on){
    if(which === 'heatmap') B.ui.navHeatmap = !!on;
    if(which === 'arrows') B.ui.navArrows = !!on;
    if(which === 'surfaces') B.ui.navSurfaces = !!on;
    B._updateNavOverlays();
  };
  //Drape helper: a linearly-interpolated sheet dips under convex terrain between its
  //vertices, and material vertex displacement rises above getHeightAt entirely — both
  //poked dashes through the first heatmap. Each vertex rides the HIGHEST ground in its
  //cell neighbourhood instead of the point sample.
  //Height for one vertex of a draped overlay sheet.
  //
  //THE GHOST-OUTLINE BUG THIS FIXES: a draped sheet is a COARSE proxy (192² across the whole
  //world — 43 m cells on an 8192 m world) for a surface with metre-scale detail. Place each
  //vertex at its own ground height and the sheet's triangles cut straight through every ridge
  //between vertices, so you see a thin scribble of overlay wherever it surfaces — an outline
  //traced over the terrain that looks like a low-res heightmap ghost. Two defences:
  //
  //  · MAX over a neighbourhood, not the point height, so the sheet is an upper ENVELOPE.
  //    The radius is a full `span` (not span/2) so adjacent vertices' samples OVERLAP — both
  //    ends of an edge see the peak between them, so the chord clears it too. Sampling only
  //    its own cell lets a peak be caught by one endpoint and missed by the other, and the
  //    interpolated edge still dives under the ridge.
  //  · A margin proportional to the cell's RELIEF, because the sheet interpolates linearly
  //    while the ground curves. Flat ground gets ~0 and keeps hugging the surface; broken
  //    ground gets enough clearance to stay above it. Capped so a cliff doesn't launch the
  //    overlay into the sky.
  function _drapeY(d, wx, wz, span){
    var s = span;
    var hi = -Infinity, lo = Infinity;
    for(var j = -1; j <= 1; j++){
      for(var i = -1; i <= 1; i++){
        var h = d.getHeightAt(wx + i * s, wz + j * s);
        if(h > hi) hi = h;
        if(h < lo) lo = h;
      }
    }
    if(hi === -Infinity) return 0;
    var relief = hi - lo;
    return hi + (relief < 12 ? relief * 0.5 : 6);
  }

  B._updateNavOverlays = function(){
    var d = B.director;
    if(!d || !d.parentObject3D || typeof THREE === 'undefined') return;
    if(_navHeatMesh){ d.parentObject3D.remove(_navHeatMesh); _navHeatMesh.geometry.dispose();
      if(_navHeatMesh.material.map) _navHeatMesh.material.map.dispose();
      _navHeatMesh.material.dispose(); _navHeatMesh = null; }
    if(_navArrowLines){ d.parentObject3D.remove(_navArrowLines); _navArrowLines.geometry.dispose(); _navArrowLines.material.dispose(); _navArrowLines = null; }
    if(_navSurfMesh){ d.parentObject3D.remove(_navSurfMesh); _navSurfMesh.geometry.dispose(); _navSurfMesh.material.dispose(); _navSurfMesh = null; }
    if(_navEdgeLines){ d.parentObject3D.remove(_navEdgeLines); _navEdgeLines.geometry.dispose(); _navEdgeLines.material.dispose(); _navEdgeLines = null; }
    var R = B._navmeshBake && B._navmeshBake.result;
    if(!R) return;
    var ZONE = ALand.runtime.terrain.NavmeshBake.ZONE;
    var n = R.n, lift = 0.5;
    var step = Math.max(1, Math.ceil(n / 512));
    var g = Math.floor(n / step);
    var sx = R.worldX / n, sz = R.worldZ / n;

    if(B.ui.navHeatmap){
      var FLG = ALand.runtime.terrain.NavmeshBake.FLAG;
      //FIELD COLORS RIDE A TEXTURE AT FULL BAKE RESOLUTION, not the mesh vertices.
      //With vertex colors the field was resampled at the sheet's ~8 m vertex grid — a
      //4 m red cliff band could fall BETWEEN vertices and the face interpolated green
      //flat-top to green flat-bottom (the "the cliff is the only walkable thing"
      //illusion). The geometry only has to follow the terrain's SHAPE; the texel grid
      //carries every field cell.
      var hcv = document.createElement('canvas');
      hcv.width = n; hcv.height = n;
      var hctx = hcv.getContext('2d');
      var himg = hctx.createImageData(n, n), hpx = himg.data;
      for(var i = 0; i < n * n; i++){
        var t = R.traction[i], z = R.zone[i], r, gg, b;
        if(z === ZONE.BLOCKED){ r = 0.05; gg = 0.05; b = 0.05; }
        //(a placed object stands here: flagged, not walled off - its own collider stops a body at its real edge)
        else if(R.flags && (R.flags[i] & 128)){ r = 0.35; gg = 0.3; b = 0.32; }
        else if(z === ZONE.SWIM){ r = 0.1; gg = 0.25; b = 0.9; }
        else if(z === ZONE.WADE){ r = 0.2; gg = 0.55; b = 0.85; }
        else if(z === ZONE.DEEPSINK){ r = 0.55; gg = 0.15; b = 0.6; }
        else { r = 1 - t; gg = 0.2 + 0.7 * t; b = 0.08; }   //green→amber→red by traction
        hpx[i * 4] = (r * 255) | 0; hpx[i * 4 + 1] = (gg * 255) | 0;
        hpx[i * 4 + 2] = (b * 255) | 0; hpx[i * 4 + 3] = 255;
      }
      hctx.putImageData(himg, 0, 0);
      var htex = new THREE.CanvasTexture(hcv);
      htex.flipY = false;                        //canvas row = field z row, v = wz/world
      var cellSpan = Math.max(step * sx, step * sz);
      var pos = new Float32Array(g * g * 3), huv = new Float32Array(g * g * 2);
      var k = 0;
      for(var gy = 0; gy < g; gy++){
        for(var gx = 0; gx < g; gx++){
          var fi = (gy * step) * n + (gx * step);
          var wx = (gx * step + 0.5) * sx, wz = (gy * step + 0.5) * sz;
          //Route strips render as their own meshes ABOVE getHeightAt — without the
          //extra lift the sheet hides under the road and "the heatmap skips the path".
          var pLift = (R.flags[fi] & FLG.PATH) ? 0.6 : 0;
          pos[k * 3] = wx; pos[k * 3 + 1] = _drapeY(d, wx, wz, cellSpan) + lift + pLift; pos[k * 3 + 2] = wz;
          huv[k * 2] = wx / R.worldX; huv[k * 2 + 1] = wz / R.worldZ;
          k++;
        }
      }
      var idx = [];
      for(gy = 0; gy < g - 1; gy++){
        for(gx = 0; gx < g - 1; gx++){
          var a = gy * g + gx;
          idx.push(a, a + g, a + 1, a + 1, a + g, a + g + 1);
        }
      }
      var geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      geo.setAttribute('uv', new THREE.BufferAttribute(huv, 2));
      geo.setIndex(idx);
      var mat = new THREE.MeshBasicMaterial({ map: htex, transparent: true, opacity: 0.55,
                                              depthWrite: false, side: THREE.DoubleSide });
      _navHeatMesh = new THREE.Mesh(geo, mat);
      _navHeatMesh.renderOrder = 900;
      _navHeatMesh.frustumCulled = false;
      d.parentObject3D.add(_navHeatMesh);
    }

    if(B.ui.navArrows){
      //One arrow per decimated cell with a real slide, pointing downhill, length 1–4 m
      //by magnitude, red-shifting as it grows. TRIANGLE meshes, not lines — GL ignores
      //line width, so the round-1 lines read hairline at any distance. Shaft quad +
      //head triangle per arrow; denser than round 1 (n/256 vs n/160).
      var astep = Math.max(step, Math.ceil(n / 256));
      var apos = [], acols = [];
      var pushV = function(x, y, z, cr, cg, cb){ apos.push(x, y, z); acols.push(cr, cg, cb); };
      for(var az = 0; az < n; az += astep){
        for(var ax = 0; ax < n; ax += astep){
          var ai = az * n + ax;
          var mag = R.slideMag[ai];
          if(mag < 0.05) continue;
          var dx = R.slideX[ai] / mag, dz = R.slideZ[ai] / mag;
          var wx2 = (ax + 0.5) * sx, wz2 = (az + 0.5) * sz;
          var len = 1 + 3 * mag;
          var px = -dz, pz = dx;                       //lateral unit
          var wS = Math.max(0.12, 0.06 * len);         //shaft half-width
          var wH = Math.max(0.3, 0.16 * len);          //head half-width
          var nkX = wx2 + dx * len * 0.62, nkZ = wz2 + dz * len * 0.62;   //shaft→head neck
          var tipX = wx2 + dx * len, tipZ = wz2 + dz * len;
          var y0 = d.getHeightAt(wx2, wz2) + lift + 0.1;
          var y1 = d.getHeightAt(nkX, nkZ) + lift + 0.1;
          var y2 = d.getHeightAt(tipX, tipZ) + lift + 0.1;
          var cr = 0.4 + 0.6 * mag, cg = 0.9 - 0.7 * mag, cb = 0.1;
          //shaft quad (two tris)
          pushV(wx2 + px * wS, y0, wz2 + pz * wS, cr, cg, cb);
          pushV(wx2 - px * wS, y0, wz2 - pz * wS, cr, cg, cb);
          pushV(nkX + px * wS, y1, nkZ + pz * wS, cr, cg, cb);
          pushV(nkX + px * wS, y1, nkZ + pz * wS, cr, cg, cb);
          pushV(wx2 - px * wS, y0, wz2 - pz * wS, cr, cg, cb);
          pushV(nkX - px * wS, y1, nkZ - pz * wS, cr, cg, cb);
          //head triangle
          pushV(nkX + px * wH, y1, nkZ + pz * wH, cr, cg, cb);
          pushV(nkX - px * wH, y1, nkZ - pz * wH, cr, cg, cb);
          pushV(tipX, y2, tipZ, cr, cg, cb);
        }
      }
      if(apos.length){
        var ageo = new THREE.BufferGeometry();
        ageo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(apos), 3));
        ageo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(acols), 3));
        var amat = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.9,
                                                 depthTest: false, side: THREE.DoubleSide });
        _navArrowLines = new THREE.Mesh(ageo, amat);
        _navArrowLines.renderOrder = 1000;
        _navArrowLines.frustumCulled = false;
        d.parentObject3D.add(_navArrowLines);
      }
    }

    if(B.ui.navSurfaces && R.surfaces && R.surfaces.length){
      //Walkable patches as translucent sheets (cyan tops, amber decks) + their EDGE
      //runs as lines: green = climbable drop, red = a real fall.
      var spos = [], sidx = [], scol = [];
      var epos = [], ecol = [];
      for(var so = 0; so < R.surfaces.length; so++){
        var sp = R.surfaces[so];
        var cw = sp.w, ch = sp.h;
        var csx = sp.spanX / (cw - 1), csz = sp.spanZ / (ch - 1);
        var tint = sp.kind === 'bridgeDeck' ? [0.95, 0.7, 0.2] : (sp.kind === 'colliderPatch' ? [0.3, 0.85, 0.95] : [0.35, 0.7, 0.95]);
        var vmap = new Int32Array(cw * ch);
        for(var vi = 0; vi < vmap.length; vi++) vmap[vi] = -1;
        for(var vz = 0; vz < ch; vz++){
          for(var vx = 0; vx < cw; vx++){
            var vy = sp.y[vz * cw + vx];
            if(vy !== vy) continue;
            vmap[vz * cw + vx] = spos.length / 3;
            spos.push(sp.originX + vx * csx, vy + 0.06, sp.originZ + vz * csz);
            scol.push(tint[0], tint[1], tint[2]);
          }
        }
        for(var qz = 0; qz < ch - 1; qz++){
          for(var qx = 0; qx < cw - 1; qx++){
            var a0 = vmap[qz * cw + qx], a1 = vmap[qz * cw + qx + 1];
            var a2 = vmap[(qz + 1) * cw + qx], a3 = vmap[(qz + 1) * cw + qx + 1];
            if(a0 < 0 || a1 < 0 || a2 < 0 || a3 < 0) continue;
            sidx.push(a0, a2, a1, a1, a2, a3);
          }
        }
        var eds = sp.edges || [];
        for(var ee = 0; ee < eds.length; ee++){
          var ed = eds[ee];
          var yE = ed.landingY + ed.dropM + 0.1;   //the lip the run annotates
          epos.push(ed.x0, yE, ed.z0, ed.x1, yE, ed.z1);
          var ec = ed.climbable ? [0.2, 0.9, 0.35] : [0.95, 0.25, 0.2];
          ecol.push(ec[0], ec[1], ec[2], ec[0], ec[1], ec[2]);
        }
      }
      if(sidx.length){
        var sgeo = new THREE.BufferGeometry();
        sgeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(spos), 3));
        sgeo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(scol), 3));
        sgeo.setIndex(sidx);
        var smat = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.45,
                                                 depthWrite: false, side: THREE.DoubleSide });
        _navSurfMesh = new THREE.Mesh(sgeo, smat);
        _navSurfMesh.renderOrder = 920;
        _navSurfMesh.frustumCulled = false;
        d.parentObject3D.add(_navSurfMesh);
      }
      if(epos.length){
        var egeo = new THREE.BufferGeometry();
        egeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(epos), 3));
        egeo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(ecol), 3));
        var emat = new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.95, depthTest: false });
        _navEdgeLines = new THREE.LineSegments(egeo, emat);
        _navEdgeLines.renderOrder = 1001;
        _navEdgeLines.frustumCulled = false;
        d.parentObject3D.add(_navEdgeLines);
      }
    }
  };

  //--- navmesh paint preview (live, pre-bake) ----------------------------------
  //What you painted, visible the moment you paint it — no bake needed. A canvas draped
  //over the terrain: green = walkPaint rescue, red = blockPaint, violet = sinkPaint
  //(block drawn on top — it wins at bake too). Shown whenever the editor is in navmesh
  //mode; mid-drag dabs stamp the canvas directly (B._navPaintDab) and the committed
  //fold rebuilds it authoritatively on release/undo. Spawn markers show as orange pins.
  //Layer eye toggles are honoured (the fold walks visible navmesh layers only).
  var _navPaintMesh = null, _navPaintTex = null, _navPaintCanvas = null, _navPaintPins = null;
  var NAVPAINT_N = 512;
  B._navPaintDab = function(baseId, worldX, worldZ, radiusM, erase){
    if(!_navPaintCanvas || !B.ui || B.ui.mode !== 'navmesh') return;
    var size = B.getWorldSize(); if(!size) return;
    var c2 = _navPaintCanvas.getContext('2d');
    var px = worldX / size[0] * NAVPAINT_N, pz = worldZ / size[1] * NAVPAINT_N;
    var pr = Math.max(1, radiusM / size[0] * NAVPAINT_N);
    c2.save();
    //Mid-drag erase clears every family under the brush; the commit rebuild corrects
    //it to family-scoped a half-second later. Fine for live feedback.
    if(erase) c2.globalCompositeOperation = 'destination-out';
    c2.fillStyle = erase ? 'rgba(0,0,0,1)'
                 : baseId === 'walkPaint' ? 'rgba(60,220,110,0.59)'
                 : baseId === 'blockPaint' ? 'rgba(230,50,40,0.63)'
                 : 'rgba(170,80,230,0.55)';
    c2.beginPath(); c2.arc(px, pz, pr, 0, Math.PI * 2); c2.fill();
    c2.restore();
    if(_navPaintTex) _navPaintTex.needsUpdate = true;
  };
  B._updateNavPaintOverlay = function(){
    var d = B.director;
    if(!d || !d.parentObject3D || typeof THREE === 'undefined') return;
    var show = !!(B.ui && B.ui.mode === 'navmesh');
    if(_navPaintPins){
      d.parentObject3D.remove(_navPaintPins);
      _navPaintPins.traverse(function(o){ if(o.geometry) o.geometry.dispose(); if(o.material) o.material.dispose(); });
      _navPaintPins = null;
    }
    if(!show){
      if(_navPaintMesh) _navPaintMesh.visible = false;
      return;
    }
    var size = B.getWorldSize(); if(!size) return;
    //Entering navmesh mode re-drapes the sheet (heights may have changed since last
    //time); while it stays visible, stroke commits only re-texture it.
    if(_navPaintMesh && !_navPaintMesh.visible){
      d.parentObject3D.remove(_navPaintMesh);
      _navPaintMesh.geometry.dispose(); _navPaintMesh.material.dispose();
      _navPaintMesh = null;
    }
    if(!_navPaintCanvas){
      _navPaintCanvas = document.createElement('canvas');
      _navPaintCanvas.width = NAVPAINT_N; _navPaintCanvas.height = NAVPAINT_N;
    }
    var c2 = _navPaintCanvas.getContext('2d');
    c2.clearRect(0, 0, NAVPAINT_N, NAVPAINT_N);
    var fold = _foldNavmeshPaint(NAVPAINT_N, size);
    if(fold){
      var img = c2.createImageData(NAVPAINT_N, NAVPAINT_N);
      var px = img.data;
      for(var i = 0; i < NAVPAINT_N * NAVPAINT_N; i++){
        var r = 0, gg = 0, bl = 0, a = 0;
        if(fold.sinkM[i] > 0){ r = 170; gg = 80; bl = 230; a = 140; }
        if(fold.walk[i] > 0){ r = 60; gg = 220; bl = 110; a = 150; }
        if(fold.block[i] > 0){ r = 230; gg = 50; bl = 40; a = 160; }   //block wins — as at bake
        px[i * 4] = r; px[i * 4 + 1] = gg; px[i * 4 + 2] = bl; px[i * 4 + 3] = a;
      }
      c2.putImageData(img, 0, 0);
    }
    //Same flipY story as the bed overlay (see _updateBedPaintOverlay): canvas row 0 is world
    //z 0 and uv.v is wz/size, so the default flipY:true mirrors this sheet about the world's
    //Z centre. Navmesh paint has had this since it was written — the walk/block/sink colours
    //have been drawing on the wrong side of the world, while the bake used the ops directly
    //and was right all along.
    if(!_navPaintTex){
      _navPaintTex = new THREE.CanvasTexture(_navPaintCanvas);
      _navPaintTex.flipY = false;
    }
    _navPaintTex.needsUpdate = true;
    if(!_navPaintMesh){
      var g = 192;
      var cs = size[0] / (g - 1), cz = size[1] / (g - 1), span = Math.max(cs, cz);
      var pos = new Float32Array(g * g * 3), uv = new Float32Array(g * g * 2);
      var k = 0;
      for(var gy = 0; gy < g; gy++){
        for(var gx = 0; gx < g; gx++){
          var wx = gx * cs, wz = gy * cz;
          pos[k * 3] = wx; pos[k * 3 + 1] = _drapeY(d, wx, wz, span) + 0.45; pos[k * 3 + 2] = wz;
          uv[k * 2] = wx / size[0]; uv[k * 2 + 1] = wz / size[1];
          k++;
        }
      }
      var idx = [];
      for(gy = 0; gy < g - 1; gy++){
        for(gx = 0; gx < g - 1; gx++){
          var a0 = gy * g + gx;
          idx.push(a0, a0 + g, a0 + 1, a0 + 1, a0 + g, a0 + g + 1);
        }
      }
      var geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
      geo.setIndex(idx);
      var mat = new THREE.MeshBasicMaterial({ map: _navPaintTex, transparent: true,
                                              depthWrite: false, side: THREE.DoubleSide });
      _navPaintMesh = new THREE.Mesh(geo, mat);
      _navPaintMesh.renderOrder = 890;
      _navPaintMesh.frustumCulled = false;
      d.parentObject3D.add(_navPaintMesh);
    }
    _navPaintMesh.visible = true;
    var spawns = _gatherNavSpawns();
    if(spawns.length){
      _navPaintPins = new THREE.Group();
      for(var s = 0; s < spawns.length; s++){
        var sp = spawns[s];
        var cone = new THREE.Mesh(new THREE.ConeGeometry(0.6, 2.2, 8),
          new THREE.MeshBasicMaterial({ color: 0xffaa33, transparent: true, opacity: 0.9, depthTest: false }));
        cone.position.set(sp.x, d.getHeightAt(sp.x, sp.z) + 1.6, sp.z);
        cone.rotation.x = Math.PI;
        cone.renderOrder = 1002;
        cone.frustumCulled = false;
        _navPaintPins.add(cone);
      }
      d.parentObject3D.add(_navPaintPins);
    }
  };

  //--- public read-out for the UI --------------------------------------------------
  //The UI reads this part's state through these, never through B._fields directly.
  B.getNavmeshBake = function(){ return B._navmeshBake || null; };
})();
