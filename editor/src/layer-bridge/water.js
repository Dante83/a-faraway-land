//layer-bridge/water.js — Water intents, Solve Water, preview, and Dry Zone paint.
//
//One of the editor/src/layer-bridge/*.js parts (load order: editor/index.html). Names shared
//between parts go through the private namespace LBP (= ALandEditor._layerBridge); see layer-bridge/core.js.


(function(){
  var B = window.ALandEditor;
  if(!B || !B.layers){ console.warn('[a-faraway-land editor] layer-bridge: store missing'); return; }
  var L = window.ALand && ALand.runtime && ALand.runtime.layers;
  if(!L){ console.warn('[a-faraway-land editor] layer-bridge: layer namespace missing'); return; }
  var LBP = B._layerBridge = B._layerBridge || {};

  //Used by other layer-bridge parts, which reach them as LBP.<name> (see layer-bridge/core.js).
  LBP._rasterPaintOps = _rasterPaintOps;
  LBP._scheduleWaterRecompute = _scheduleWaterRecompute;

  //--- water: intents, the Solve Water bake, preview -------------------------------------
  //Water authoring is INTENTS (a-water/a-land-water-contract.md §1): sea level, lakes as
  //height bits, sources/sinks — placed markers riding the SAME ObjectCompositor op log as
  //sound emitters (undo/redo/save for free). The Solve Water bake (WaterSolve engine, off
  //thread) derives the actual water: extent, surface height, velocity, Froude energy,
  //waterfalls. Results park on B._waterSolve (the erosion _analysisMaps pattern) for the
  //viewport preview and the bake-time tile export; they are DERIVED state — intents are
  //the durable authoring, the solve re-runs against the current terrain at every bake.

  function _foldWaterLayer(layer){
    var list = ALand.runtime.layers.ObjectCompositor.fold(layer);
    if(layer && layer.water) layer.water.instances = list;
    return list;
  }
  function _buildWaterPlan(){
    var stack = B.layers._stack, layers = stack.layers, plan = [];
    for(var i = 0; i < layers.length; i++){
      var l = layers[i];
      if(l.kind !== 'water' || !l.visible || !LBP._ancestorsVisible(stack, l)) continue;
      plan.push({ layerId: l.id, instances: _foldWaterLayer(l) });
    }
    return plan;
  }
  B._buildWaterPlan = _buildWaterPlan;

  //The water layer a placement should file under (mirrors _targetSoundLayerId).
  function _targetWaterLayerId(){
    var id = LBP._targetLayerId();
    var l = id ? B.layers._stack.find(id) : null;
    if(l && l.kind === 'water') return id;
    var ls = B.layers._stack.layers;
    for(var i = 0; i < ls.length; i++) if(ls[i].kind === 'water') return ls[i].id;
    return null;
  }

  B._placeWaterIntent = function(instance){
    if(!instance) return false;
    var layerId = _targetWaterLayerId();
    if(layerId == null) return false;
    if(instance.waterKind === 'lake'){ B._lastLakeIntent = instance.id; B._lakeLiveLevel = null; }
    var op = L.Operation({ layerId: layerId, kind: 'place', toolId: 'place', payload: { instances: [instance] } });
    B.layers.recordStroke(layerId, op);
    _foldWaterLayer(B.layers._stack.find(layerId));
    if(B.layers._bump) B.layers._bump();
    _scheduleWaterRecompute();
    if(B.onChange) B.onChange();
    return true;
  };

  //Nearest water intent to a world point within maxDist metres, across visible water
  //layers (mirrors _soundIdAt). Returns { layerId, id, inst } or null.
  B._waterIntentAt = function(wx, wz, maxDist){
    var plan = _buildWaterPlan(), md = maxDist || 6, best = null, bestD = md * md;
    for(var p = 0; p < plan.length; p++){
      var insts = plan[p].instances || [];
      for(var i = 0; i < insts.length; i++){
        var inst = insts[i];
        if(!inst || !inst.waterKind) continue;
        var dx = inst.x - wx, dz = inst.z - wz, d = dx * dx + dz * dz;
        if(d < bestD){ bestD = d; best = { layerId: plan[p].layerId, id: inst.id, inst: inst }; }
      }
    }
    return best;
  };
  //Every placed lake intent that has a COMMITTED level, across visible water layers —
  //the Shore bake modal's waterline choices (a lake without a level yet only previews
  //at ground+2 and isn't a bakeable waterline).
  B.listLakeIntents = function(){
    var plan = _buildWaterPlan(), out = [];
    for(var p = 0; p < plan.length; p++){
      var insts = plan[p].instances || [];
      for(var i = 0; i < insts.length; i++){
        var inst = insts[i];
        if(inst && inst.waterKind === 'lake' && inst.levelM != null){
          out.push({ id: inst.id, x: inst.x, z: inst.z, levelM: inst.levelM });
        }
      }
    }
    return out;
  };

  //Retune an existing intent: a 'place' op with the SAME id replaces it in the fold
  //(the ObjectCompositor convention sound editing rides), so undo pops back cleanly.
  B._updateWaterIntent = function(layerId, inst){
    if(layerId == null || !inst) return false;
    if(inst.waterKind === 'lake'){ B._lastLakeIntent = inst.id; B._lakeLiveLevel = null; }
    var op = L.Operation({ layerId: layerId, kind: 'place', toolId: 'retune', payload: { instances: [inst] } });
    B.layers.recordStroke(layerId, op);
    _foldWaterLayer(B.layers._stack.find(layerId));
    if(B.layers._bump) B.layers._bump();
    _scheduleWaterRecompute();
    if(B.onChange) B.onChange();
    return true;
  };
  B._eraseWaterIntent = function(layerId, id){
    if(layerId == null || !id) return false;
    var op = L.Operation({ layerId: layerId, kind: 'erase', toolId: 'delete', payload: { removedIds: [id] } });
    B.layers.recordStroke(layerId, op);
    _foldWaterLayer(B.layers._stack.find(layerId));
    if(B.layers._bump) B.layers._bump();
    _scheduleWaterRecompute();
    if(B.onChange) B.onChange();
    return true;
  };

  //--- water selection plumbing (the SEL.water provider; mirrors the sound family) ----------
  //Items are [{layerId,id}] across visible water layers; every edit files ONE op per layer.
  function _byLayer(items){
    var out = [], map = {}, i;
    for(i = 0; i < (items || []).length; i++){
      var k = String(items[i].layerId);
      if(!map[k]){ map[k] = { layerId: items[i].layerId, ids: [] }; out.push(map[k]); }
      map[k].ids.push(items[i].id);
    }
    return out;
  }
  B.waterItemsByLayer = _byLayer;
  B.waterInstancesByIds = function(layerId, ids){
    var l = B.layers._stack.find(layerId); if(!l) return [];
    var want = {}, out = [], i; for(i = 0; i < (ids || []).length; i++) want[ids[i]] = 1;
    var insts = (l.water && l.water.instances) || _foldWaterLayer(l) || [];
    for(i = 0; i < insts.length; i++) if(insts[i] && want[insts[i].id]) out.push(insts[i]);
    return out;
  };
  //Where a marker is DRAWN (its pick/gizmo height): a lake floats at its level.
  B.waterMarkerY = function(inst){
    var d = B.director; if(!d || !inst) return 0;
    if(inst.waterKind === 'lake') return (inst.levelM != null) ? inst.levelM : d.getHeightAt(inst.x, inst.z) + 2;
    return d.getHeightAt(inst.x, inst.z) + (inst.waterKind === 'source' ? 2.1 : 0.6);
  };
  B._waterItemsInSelection = function(desc){
    if(!desc) return [];
    var SM = ALand.runtime.tools.SelectionMask, plan = _buildWaterPlan(), out = [];
    for(var p = 0; p < plan.length; p++){
      var insts = plan[p].instances || [];
      for(var i = 0; i < insts.length; i++){
        var inst = insts[i];
        if(inst && inst.waterKind && SM.weightAt(desc, inst.x, inst.z) > 0.001) out.push({ layerId: plan[p].layerId, id: inst.id });
      }
    }
    return out;
  };
  //Ray pick against the drawn markers (a lake marker floats at its LEVEL, often far above the
  //ground the terrain ray hits). rc = THREE.Raycaster. → {layerId,id} | null.
  B._waterMarkerPick = function(rc){
    if(!rc || !_waterMarkerGroup) return null;
    var ms = [];
    _waterMarkerGroup.children.forEach(function(m){ if(m.userData && m.userData.water) ms.push(m); });
    var hits = ms.length ? rc.intersectObjects(ms, false) : [];
    return hits.length ? hits[0].object.userData.water : null;
  };
  //Live transform preview: markers draw provisionally moved; nothing is filed.
  B.previewWaterTransform = function(items, xform){
    var ids = {}; for(var i = 0; i < (items || []).length; i++) ids[items[i].id] = 1;
    B._waterXfPreview = { ids: ids, xform: xform };
    _scheduleWaterRecompute();
  };
  B.endWaterTransformPreview = function(){ B._waterXfPreview = null; _scheduleWaterRecompute(); };
  function _afterWaterEdit(layerIds){
    for(var i = 0; i < layerIds.length; i++) _foldWaterLayer(B.layers._stack.find(layerIds[i]));
    if(B.layers._bump) B.layers._bump();
    _scheduleWaterRecompute();
    if(B.onChange) B.onChange();
  }
  //One 'xform' op per layer (ObjectCompositor.applyXform, the sound/light convention).
  B.fileWaterTransformItems = function(items, payload){
    var groups = _byLayer(items), done = [];
    for(var i = 0; i < groups.length; i++){
      var pl = {}; for(var k in payload) if(payload.hasOwnProperty(k)) pl[k] = payload[k];
      pl.ids = groups[i].ids;
      B.layers.recordStroke(groups[i].layerId, L.Operation({ layerId: groups[i].layerId, kind: 'xform', toolId: 'transform', payload: pl }));
      done.push(groups[i].layerId);
    }
    _afterWaterEdit(done);
    return done.length;
  };
  //Per-instance edits (level, flow…): re-place patched clones under the SAME ids.
  B.patchWaterItems = function(items, fn){
    var groups = _byLayer(items), done = [];
    for(var i = 0; i < groups.length; i++){
      var src = B.waterInstancesByIds(groups[i].layerId, groups[i].ids), out = [];
      for(var j = 0; j < src.length; j++){
        var c = {}; for(var k in src[j]) if(src[j].hasOwnProperty(k)) c[k] = src[j][k];
        fn(c); out.push(c);
        if(c.waterKind === 'lake'){ B._lastLakeIntent = c.id; B._lakeLiveLevel = null; }
      }
      if(!out.length) continue;
      B.layers.recordStroke(groups[i].layerId, L.Operation({ layerId: groups[i].layerId, kind: 'place', toolId: 'retune', payload: { instances: out } }));
      done.push(groups[i].layerId);
    }
    _afterWaterEdit(done);
    return done.length;
  };
  B.deleteWaterItems = function(items){
    var groups = _byLayer(items), done = [];
    for(var i = 0; i < groups.length; i++){
      B.layers.recordStroke(groups[i].layerId, L.Operation({ layerId: groups[i].layerId, kind: 'erase', toolId: 'delete', payload: { removedIds: groups[i].ids } }));
      done.push(groups[i].layerId);
    }
    _afterWaterEdit(done);
    return done.length;
  };
  //Clones with fresh wtr- ids, offset by (dx,dz), one 'place' op per layer. → new items.
  B._duplicateWaterItems = function(items, dx, dz){
    var groups = _byLayer(items), done = [], fresh = [];
    for(var i = 0; i < groups.length; i++){
      var src = B.waterInstancesByIds(groups[i].layerId, groups[i].ids), out = [];
      for(var j = 0; j < src.length; j++){
        var c = {}; for(var k in src[j]) if(src[j].hasOwnProperty(k)) c[k] = src[j][k];
        c.id = 'wtr-' + (B._wtrSeq = (B._wtrSeq || 0) + 1) + '-' + ((Math.random() * 1e6) | 0);
        c.x = B.snapWorld(c.x + (dx || 0)); c.z = B.snapWorld(c.z + (dz || 0));
        out.push(c); fresh.push({ layerId: groups[i].layerId, id: c.id });
      }
      if(!out.length) continue;
      B.layers.recordStroke(groups[i].layerId, L.Operation({ layerId: groups[i].layerId, kind: 'place', toolId: 'duplicate', payload: { instances: out } }));
      done.push(groups[i].layerId);
    }
    _afterWaterEdit(done);
    return fresh;
  };

  //--- Dry Zone paint: "no ocean here, even below sea level" ------------------------------
  //Strokes file as 'paint' ops on the water layer (ObjectCompositor skips unknown op
  //kinds, so masks and markers share one op log — undo/history/save for free). The
  //rasterized mask feeds the solve as intents.dryMask ("no STANDING water" — ocean,
  //lakes and auto-lakes all refuse painted cells; flowing water still crosses, so a
  //cut lake pours through the cut as rivers): painted cells are unclaimable
  //AND dam the flood's spread, so a strip across a bay mouth dries the whole bay
  //behind it — dikes, polders, magically drained trenches.
  //Two paint families ride this: 'dryZone' (no standing water — ocean + lakes) and
  //'lakePaint' (round 12: an AUTHORED lake region — the region is the authority, so a
  //hand-painted lake can never escape; its layer's lake marker carries the level).
  B._fileWaterPaintStroke = function(baseId, dabs, radiusM, erase){
    if(!dabs || !dabs.length) return false;
    var layerId = _targetWaterLayerId();
    if(layerId == null) return false;
    var op = L.Operation({ layerId: layerId, kind: 'paint',
                           toolId: erase ? baseId + 'Erase' : baseId,
                           payload: { radius: radiusM, dabs: dabs } });
    B.layers.recordStroke(layerId, op);
    if(B.layers._bump) B.layers._bump();
    _scheduleWaterRecompute();
    if(B.onChange) B.onChange();
    return true;
  };

  //Visible water layers' dry-zone ops, stack + log order (a later erase re-wets).
  function _dryZoneOps(){
    var stack = B.layers._stack, layers = stack.layers, out = [];
    for(var i = 0; i < layers.length; i++){
      var l = layers[i];
      if(l.kind !== 'water' || !l.visible || !LBP._ancestorsVisible(stack, l) || !l.opLog) continue;
      var ops = l.opLog.ops;
      for(var j = 0; j < ops.length; j++){
        var op = ops[j];
        if(op.kind === 'paint' && (op.toolId === 'dryZone' || op.toolId === 'dryZoneErase')) out.push(op);
      }
    }
    return out;
  }
  //ONE layer's lake-paint ops (a lake region is per-layer: base = ocean, each other
  //water layer = one hand-painted lake).
  function _lakePaintOps(layer){
    var out = [];
    if(!layer || !layer.opLog) return out;
    var ops = layer.opLog.ops;
    for(var j = 0; j < ops.length; j++){
      var op = ops[j];
      if(op.kind === 'paint' && (op.toolId === 'lakePaint' || op.toolId === 'lakePaintErase')) out.push(op);
    }
    return out;
  }

  //Rasterize paint ops into a wq×hq bitmap over the rect [ox, oz, spanX, spanZ] in
  //world metres (1 = painted). Whole-world callers pass 0,0,worldX,worldZ; the lake
  //preview passes its 480 m window. Returns null when nothing is painted.
  //Delegates to runtime/tools/PaintRaster — same geometry, now shared with sound beds (and
  //later painted acoustic zones) and covered by a Node test that asserts this path stays
  //byte-identical, because water's dry zones and the navmesh grids ride it.
  function _rasterPaintOps(ops, eraseId, wq, hq, ox, oz, spanX, spanZ){
    return ALand.runtime.tools.PaintRaster.rasterU8(ops, eraseId, wq, hq, ox, oz, spanX, spanZ);
  }
  function _rasterDryMask(wq, hq, ox, oz, spanX, spanZ){
    return _rasterPaintOps(_dryZoneOps(), 'dryZoneErase', wq, hq, ox, oz, spanX, spanZ);
  }
  function _rasterLakeRegion(layer, wq, hq, ox, oz, spanX, spanZ){
    return _rasterPaintOps(_lakePaintOps(layer), 'lakePaintErase', wq, hq, ox, oz, spanX, spanZ);
  }

  //"This is what a lake looks like here at this level": a local flood-fill preview on
  //the LIVE heightfield, no solve needed. Samples a window around the marker with
  //getHeightAt (bilinear), runs a mini priority-flood to learn the basin's SPILL level
  //(the solve's clamp — round 3's escaped-basin fix: the raw BFS flooded everything in
  //the window below the slider), then BFS-fills to min(slider, spill) and meshes the wet
  //cells at the surface height. Returns { mesh, level, clipped, spill } or null when the
  //level is under the clicked ground: `spill` = world point where an over-asked lake
  //pours out ("overflow → river here" — the solve turns the excess into an outlet
  //river there). When the spill the window found is its own frame, the basin continues
  //outside — fill to the slider like before ("keeps going"; the solve is the authority).
  var _LAKE_PREV_N = 96, _LAKE_PREV_W = 480;   //96² samples over a 480 m window (5 m cells)

  //Mini priority-flood over the window (heights in METERS, 4-connected to match the
  //fill BFS). Border cells are open drains seeded at their own ground. Returns
  //{ F, gate }: F[i] = fill level (max(ground, lowest exit + eps)); gate[i] = the cell
  //that SET that level — the saddle the water pours over (a border gate = the frame
  //faked the spill). Same heap construction as WaterSolve's, window-sized.
  function _lakePrevFlood(hts, N){
    var n = N * N, EPS = 1e-4;
    var F = Float32Array.from(hts);
    var gate = new Int32Array(n);
    var visited = new Uint8Array(n);
    var hIdx = new Int32Array(n), hKey = new Float32Array(n), hs = 0;
    function hpush(i, k){
      var c = hs++; hIdx[c] = i; hKey[c] = k;
      while(c > 0){
        var p = (c - 1) >> 1;
        if(hKey[p] <= hKey[c]) break;
        var ti = hIdx[p], tk = hKey[p];
        hIdx[p] = hIdx[c]; hKey[p] = hKey[c]; hIdx[c] = ti; hKey[c] = tk; c = p;
      }
    }
    function hpop(){
      var top = hIdx[0]; hs--;
      if(hs > 0){
        hIdx[0] = hIdx[hs]; hKey[0] = hKey[hs];
        var c = 0;
        for(;;){
          var l = 2 * c + 1, r = l + 1, m = c;
          if(l < hs && hKey[l] < hKey[m]) m = l;
          if(r < hs && hKey[r] < hKey[m]) m = r;
          if(m === c) break;
          var ti = hIdx[m], tk = hKey[m];
          hIdx[m] = hIdx[c]; hKey[m] = hKey[c]; hIdx[c] = ti; hKey[c] = tk; c = m;
        }
      }
      return top;
    }
    var i;
    for(i = 0; i < N; i++){
      var seeds = [i, (N - 1) * N + i, i * N, i * N + N - 1];
      for(var s = 0; s < 4; s++){
        var b = seeds[s];
        if(!visited[b]){ visited[b] = 1; gate[b] = b; hpush(b, F[b]); }
      }
    }
    while(hs > 0){
      i = hpop();
      var cx = i % N, cy = (i - cx) / N, fi = F[i];
      for(var nb = 0; nb < 4; nb++){
        var nx = cx + (nb === 0 ? 1 : nb === 1 ? -1 : 0);
        var ny = cy + (nb === 2 ? 1 : nb === 3 ? -1 : 0);
        if(nx < 0 || nx >= N || ny < 0 || ny >= N) continue;
        var j = ny * N + nx;
        if(visited[j]) continue;
        visited[j] = 1;
        if(F[j] < fi + EPS){ F[j] = fi + EPS; gate[j] = gate[i]; }
        else gate[j] = j;    //own ground rules — this cell is the high point of its exit
        hpush(j, F[j]);
      }
    }
    return { F: F, gate: gate };
  }

  function _lakeFillMesh(x, z, levelM, mat, layer){
    var d = B.director;
    var N = _LAKE_PREV_N, W = _LAKE_PREV_W, cs = W / N;
    var x0 = x - W / 2, z0 = z - W / 2;
    var hts = new Float32Array(N * N);
    var i, j;
    for(j = 0; j < N; j++){
      for(i = 0; i < N; i++){
        hts[j * N + i] = d.getHeightAt(x0 + (i + 0.5) * cs, z0 + (j + 0.5) * cs);
      }
    }
    //PAINTED lake (the layer has Lake Paint ops): the region is the authority — fill
    //painted cells under the level, pour cones at paint-edge crossings below it, and
    //skip all the basin cleverness (no descend, no flood, no monotone rules).
    var region = layer ? _rasterLakeRegion(layer, N, N, x0, z0, W, W) : null;
    if(region){
      var rWet = new Uint8Array(N * N);
      var rQueue = new Int32Array(N * N), rHead = 0, rTail = 0;
      var rSeed = -1, rLow = Infinity;
      for(i = 0; i < N * N; i++){ if(region[i] && hts[i] < rLow){ rLow = hts[i]; rSeed = i; } }
      if(rSeed < 0 || hts[rSeed] >= levelM) return null;
      rWet[rSeed] = 1; rQueue[rTail++] = rSeed;
      var rPourLip = Infinity, rPourAt = -1;
      while(rHead < rTail){
        var rc = rQueue[rHead++], rx2 = rc % N, ry2 = (rc - rx2) / N;
        for(var rb = 0; rb < 4; rb++){
          var rnx = rx2 + (rb === 0 ? 1 : rb === 1 ? -1 : 0);
          var rny = ry2 + (rb === 2 ? 1 : rb === 3 ? -1 : 0);
          if(rnx < 0 || rnx >= N || rny < 0 || rny >= N) continue;
          var rnk = rny * N + rnx;
          if(rWet[rnk] || hts[rnk] >= levelM) continue;
          if(!region[rnk]){
            var rLip = hts[rnk] > hts[rc] ? hts[rnk] : hts[rc];
            if(rLip < rPourLip){ rPourLip = rLip; rPourAt = rnk; }
            continue;
          }
          rWet[rnk] = 1; rQueue[rTail++] = rnk;
        }
      }
      return _meshWetCells(rWet, N, x0, z0, cs, levelM, mat,
        rPourAt >= 0
          ? { x: x0 + ((rPourAt % N) + 0.5) * cs, z: z0 + (((rPourAt - rPourAt % N) / N) + 0.5) * cs, levelM: levelM }
          : null,
        rPourAt >= 0);
    }
    //Painted Dry Zones in this window: the fill refuses them like the solve does
    //("no standing water here" — a painted shoreline right through a lobe).
    var dry = _rasterDryMask(N, N, x0, z0, W, W);
    var ci = (N >> 1), c = ci * N + ci;
    //Slide the seed downhill to the pit below the marker (mirrors the solve's
    //_descendToPit): a lake bit on a crater rim fills the crater, instead of "its own
    //ground is its spill → nothing to see" (browser round 4).
    var NB8X = [-1, 0, 1, -1, 1, -1, 0, 1], NB8Y = [-1, -1, -1, 0, 0, 1, 1, 1];
    for(var dGuard = 4 * N; dGuard-- > 0;){
      var dx0 = c % N, dy0 = (c - dx0) / N, bestC = -1, bestH = hts[c];
      for(var nb0 = 0; nb0 < 8; nb0++){
        var nx0 = dx0 + NB8X[nb0], ny0 = dy0 + NB8Y[nb0];
        if(nx0 < 0 || nx0 >= N || ny0 < 0 || ny0 >= N) continue;
        var j0 = ny0 * N + nx0;
        if(dry && dry[j0]) continue;
        if(hts[j0] < bestH){ bestH = hts[j0]; bestC = j0; }
      }
      if(bestC < 0) break;
      c = bestC;
    }
    if(hts[c] >= levelM) return null;

    var flood = _lakePrevFlood(hts, N);
    var spillLvl = flood.F[c], gateC = flood.gate[c];
    var gx = gateC % N, gy = (gateC - gx) / N;
    var gateOnFrame = (gx === 0 || gx === N - 1 || gy === 0 || gy === N - 1);

    //PRESSURE-LAKE fill (matches the solve): the surface stands at the SLIDER, always.
    //The fill may cross submerged basin ground (Fw within slack of the spill — the eps
    //chains of the window flood) and may CLIMB (monotone-up along walls), but never
    //steps DOWNHILL past a crest — those blocked crossings are pour edges: amber patch
    //+ the cone at the lowest lip ("a river leaves here"). A basin bigger than the
    //window (gate on the frame) falls back to the plain sheet — the solve is the
    //authority out there.
    var effLevel = levelM;
    var overAsk = levelM > spillLvl + 0.05;
    var plainFill = gateOnFrame;
    var guard = spillLvl - 0.02;
    var wet = new Uint8Array(N * N);
    var queue = new Int32Array(N * N), head = 0, tail = 0;
    var pourLip = Infinity, pourAt = -1;
    wet[c] = 1; queue[tail++] = c;
    while(head < tail){
      var k = queue[head++], kx = k % N, ky = (k - kx) / N;
      for(var nb = 0; nb < 4; nb++){
        var nx = kx + (nb === 0 ? 1 : nb === 1 ? -1 : 0);
        var ny = ky + (nb === 2 ? 1 : nb === 3 ? -1 : 0);
        if(nx < 0 || nx >= N || ny < 0 || ny >= N) continue;
        var nk = ny * N + nx;
        if(wet[nk] || hts[nk] >= effLevel) continue;
        if(dry && dry[nk]) continue;         //painted shoreline: not lake, not a pour
        if(!plainFill && flood.F[nk] < guard && hts[nk] <= hts[k] + 1e-4){
          //Downhill OR flat past the crest: that water pours/drains, it doesn't stand
          //(matches the solve's labels — a flat bench outside the basin drains away;
          //only strictly-climbing ground holds a standing face).
          var lip = hts[nk] > hts[k] ? hts[nk] : hts[k];
          if(lip < pourLip){ pourLip = lip; pourAt = nk; }
          continue;
        }
        wet[nk] = 1; queue[tail++] = nk;
      }
    }
    var clipped = overAsk && pourAt >= 0;
    var spill = clipped
      ? { x: x0 + ((pourAt % N) + 0.5) * cs, z: z0 + (((pourAt - pourAt % N) / N) + 0.5) * cs, levelM: effLevel }
      : null;

    return _meshWetCells(wet, N, x0, z0, cs, effLevel, mat, spill, clipped);
  }

  //Mesh a wet-cell bitmap as flat quads at the surface level (shared by the basin fill
  //and the painted-region fill). Returns { mesh, level, clipped, spill } or null.
  function _meshWetCells(wet, N, x0, z0, cs, effLevel, mat, spill, clipped){
    var pos = [], idx = [], map = new Int32Array((N + 1) * (N + 1));
    var i, j;
    for(i = 0; i < map.length; i++) map[i] = -1;
    function corner(cx, cy){
      var mi = cy * (N + 1) + cx;
      if(map[mi] < 0){
        map[mi] = pos.length / 3;
        pos.push(x0 + cx * cs, effLevel + 0.12, z0 + cy * cs);
      }
      return map[mi];
    }
    for(j = 0; j < N; j++){
      for(i = 0; i < N; i++){
        if(!wet[j * N + i]) continue;
        var a = corner(i, j), b = corner(i + 1, j), cc = corner(i, j + 1), dd = corner(i + 1, j + 1);
        idx.push(a, cc, b, b, cc, dd);
      }
    }
    var mesh = null;
    if(idx.length){
      var geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
      geo.setIndex(idx);
      mesh = new THREE.Mesh(geo, mat);
    }
    if(!mesh && !spill) return null;
    return { mesh: mesh, level: effLevel, clipped: !!clipped, spill: spill };
  }

  //Intent markers: one THREE group, rebuilt on any water-layer change. Deliberately dumb
  //(no selection/gizmos yet — that's the sound SEL-provider treatment, later): a lake bit
  //is a blue sphere at ITS authored level plus the flood-fill patch above, a source is a
  //cyan up-cone, a sink a dark flattened sphere. Cheap enough to rebuild wholesale.
  //While the Lake tool's slider moves, the LAST-touched lake previews the live value
  //(B._lakeLiveLevel, set by the setToolValues wrap) — click the marker to commit it.
  var _waterMarkerGroup = null;
  function _syncWaterMarkers(){
    var d = B.director;
    if(!d || !d.parentObject3D || typeof THREE === 'undefined') return;
    if(_waterMarkerGroup){ d.parentObject3D.remove(_waterMarkerGroup); _disposeGroup(_waterMarkerGroup); }
    _waterMarkerGroup = new THREE.Group();
    _waterMarkerGroup.name = 'water-intents';
    var plan = _buildWaterPlan();
    var mats = {
      lake:   new THREE.MeshBasicMaterial({ color: 0x3f8fe8, transparent: true, opacity: 0.9 }),
      source: new THREE.MeshBasicMaterial({ color: 0x4fd8d0, transparent: true, opacity: 0.95 }),
      sink:   new THREE.MeshBasicMaterial({ color: 0x1c3550, transparent: true, opacity: 0.9 }),
      sel:    new THREE.MeshBasicMaterial({ color: 0xffd84a, transparent: true, opacity: 0.95, depthTest: false })
    };
    var selIds = (B.waterSelection && B.waterSelection.ids) || null;
    var xfp = B._waterXfPreview, OC = ALand.runtime.layers.ObjectCompositor;
    for(var p = 0; p < plan.length; p++){
      var insts = plan[p].instances || [];
      var planLayer = B.layers._stack.find(plan[p].layerId);
      for(var i = 0; i < insts.length; i++){
        var inst = insts[i];
        if(!inst || !inst.waterKind) continue;
        if(xfp && xfp.ids[inst.id]) inst = OC.applyXform(inst, xfp.xform);   //selection drag preview
        //Mid-drag ghost: the grabbed marker (and its lake fill) previews at the cursor;
        //the retune op files on release (bridge waterDragSession).
        var drag = (B._waterDragPreview && B._waterDragPreview.id === inst.id) ? B._waterDragPreview : null;
        var ix = drag ? drag.x : inst.x, iz = drag ? drag.z : inst.z;
        var m;
        if(inst.waterKind === 'lake'){
          m = new THREE.Mesh(new THREE.SphereGeometry(2.2, 14, 12), mats.lake);
          var live = (B._lakeLiveLevel != null && B._lastLakeIntent === inst.id);
          var lakeY = live ? B._lakeLiveLevel
                    : (inst.levelM != null) ? inst.levelM : (d.getHeightAt(ix, iz) + 2);
          m.position.set(ix, lakeY, iz);
          //Flood-fill patch at the authored (or live-slider) level: the lake this
          //intent would make, drawn from the real heightfield before any solve. The
          //fill clamps to the basin's spill; asking for more shows the pour point
          //(orange cone = "overflow → the solve starts a river here"). Shown only
          //while the LAKE TOOL is active — with other tools the solved preview is the
          //truth, and stacking both translucent surfaces read as "an ocean inside my
          //lake" (round 6). Once a solve exists the patch dims to a faint authoring
          //hint even on the Lake tool.
          if(B.ui && B.ui.toolId === 'lake'){
            var patchOp = B._waterSolve ? 0.16 : 0.38;
            var patchMat = new THREE.MeshBasicMaterial({ color: live ? 0x5fb4ff : 0x3f8fe8,
              transparent: true, opacity: live ? 0.38 : patchOp, depthWrite: false, side: THREE.DoubleSide,
              polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
            var fill = _lakeFillMesh(ix, iz, lakeY, patchMat, planLayer);
            //AMBER = pouring: the surface stands at the slider but tops some crest, so
            //rivers leave at the low edges (cone = lowest lip). Blue = fully contained.
            if(fill && fill.clipped) patchMat.color.setHex(0xd99a3f);
            if(fill && fill.mesh){ fill.mesh.renderOrder = 995; _waterMarkerGroup.add(fill.mesh); }
            if(fill && fill.spill){
              var pour = new THREE.Mesh(new THREE.ConeGeometry(1.4, 3.2, 10),
                new THREE.MeshBasicMaterial({ color: 0xff9a3d, transparent: true, opacity: 0.95 }));
              pour.rotation.x = Math.PI;                  //tip down: water pours out HERE
              pour.position.set(fill.spill.x, fill.spill.levelM + 1.8, fill.spill.z);
              pour.renderOrder = 996;
              _waterMarkerGroup.add(pour);
            }
          }
        } else if(inst.waterKind === 'source'){
          m = new THREE.Mesh(new THREE.ConeGeometry(1.6, 4.2, 12), mats.source);
          m.position.set(ix, d.getHeightAt(ix, iz) + 2.1, iz);
        } else {
          m = new THREE.Mesh(new THREE.SphereGeometry(1.8, 12, 10), mats.sink);
          m.scale.y = 0.35;
          m.position.set(ix, d.getHeightAt(ix, iz) + 0.6, iz);
        }
        m.renderOrder = 996;
        m.userData.water = { layerId: plan[p].layerId, id: inst.id };
        _waterMarkerGroup.add(m);
        if(selIds && selIds[inst.id]){
          //Selected: a halo drawn over everything, so a marker inside a hill still reads.
          var halo = new THREE.Mesh(new THREE.TorusGeometry(3.2, 0.28, 8, 28), mats.sel);
          halo.rotation.x = Math.PI / 2;
          halo.position.copy(m.position);
          halo.renderOrder = 999;
          _waterMarkerGroup.add(halo);
        }
      }
    }
    //Paint drapes (round 11: "I need a texture on the ground"): while a water brush is
    //active its mask drapes over the terrain — RED = Dry Zone (no standing water,
    //unpainted ground implicitly allowed), BLUE = the target layer's Lake Paint (the
    //authored lake region). 256² sample (~16 m quads on a 4 km world): coarse but
    //instantly readable, rebuilt on stroke commit / tool switch.
    function _drapeMask(dmask, wsz, colorHex, opacity){
      var M = 256;
      var cw = wsz[0] / M, ch = wsz[1] / M;
      var dpos = [], didx = [], dmap = new Int32Array((M + 1) * (M + 1));
      for(var mi = 0; mi < dmap.length; mi++) dmap[mi] = -1;
      var cornerD = function(cx3, cy3){
        var mi2 = cy3 * (M + 1) + cx3;
        if(dmap[mi2] < 0){
          dmap[mi2] = dpos.length / 3;
          var wx3 = cx3 * cw, wz3 = cy3 * ch;
          dpos.push(wx3, d.getHeightAt(wx3, wz3) + 0.4, wz3);
        }
        return dmap[mi2];
      };
      for(var my = 0; my < M; my++){
        for(var mx = 0; mx < M; mx++){
          if(!dmask[my * M + mx]) continue;
          var da = cornerD(mx, my), db = cornerD(mx + 1, my), dc = cornerD(mx, my + 1), dd2 = cornerD(mx + 1, my + 1);
          didx.push(da, dc, db, db, dc, dd2);
        }
      }
      if(!didx.length) return;
      var dgeo = new THREE.BufferGeometry();
      dgeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(dpos), 3));
      dgeo.setIndex(didx);
      var dmat = new THREE.MeshBasicMaterial({ color: colorHex, transparent: true, opacity: opacity,
        depthWrite: false, side: THREE.DoubleSide,
        polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
      var dmesh = new THREE.Mesh(dgeo, dmat);
      dmesh.renderOrder = 994;
      _waterMarkerGroup.add(dmesh);
    }
    var wsz0 = B.getWorldSize();
    if(wsz0 && B.ui && B.ui.toolId === 'dryZone'){
      var dryFull = _rasterDryMask(256, 256, 0, 0, wsz0[0], wsz0[1]);
      if(dryFull) _drapeMask(dryFull, wsz0, 0xd94545, 0.28);
    }
    if(wsz0 && B.ui && B.ui.toolId === 'lakePaint'){
      var tgtId = _targetWaterLayerId();
      var tgtLyr = tgtId != null ? B.layers._stack.find(tgtId) : null;
      var lakeFull = tgtLyr ? _rasterLakeRegion(tgtLyr, 256, 256, 0, 0, wsz0[0], wsz0[1]) : null;
      if(lakeFull) _drapeMask(lakeFull, wsz0, 0x3f8fe8, 0.25);
    }
    d.parentObject3D.add(_waterMarkerGroup);
  }
  function _disposeGroup(g){
    g.traverse(function(o){
      if(o.geometry) o.geometry.dispose();
      if(o.material && o.material.dispose) o.material.dispose();
    });
  }

  //WHO DECIDES WHETHER WATER IS DRAWN. In Water mode the Water panel's Preview checkbox
  //owns the solved surface and the sea sheet is always up (it is what you are authoring
  //against). Everywhere else it is the viewport's "Display water" toggle (View popover),
  //which shows both — so you can sculpt or place objects and see what ends up above or
  //below the waterline. Off by default: a world-sized sheet is noise when you don't want it.
  //Each project keeps its own (session.displayWater in the .aland, written by Save like the
  //camera). It used to be one localStorage key for every world; that key is now only read, as
  //the starting value for a project that has never stored one.
  var DISPLAY_WATER_KEY = 'aland.view.displayWater';
  B.ui.displayWater = false;
  function _showDisplayWater(on){
    B.ui.displayWater = !!on;
    if(B._syncWaterPreviewVisible) B._syncWaterPreviewVisible();
    B._updateSeaPreview();
    window.dispatchEvent(new CustomEvent('aland:display-water'));   //the View menu's tick
    if(B.onChange) B.onChange();
  }
  B.setDisplayWater = function(on){
    B.projectSession().displayWater = !!on;
    _showDisplayWater(on);
  };
  //Boot calls this once the project file is in, and again once the layers are. Nothing drew the
  //water on load before, so a restored tick sat over a dry world until it was clicked off and on.
  B.applyDisplayWater = function(){
    var on = B.projectSession('displayWater');
    if(typeof on !== 'boolean'){
      on = false;
      try { on = window.localStorage.getItem(DISPLAY_WATER_KEY) === '1'; } catch(e){}
    }
    _showDisplayWater(on);
  };
  function _inWaterMode(){ return !!(B.ui && B.ui.mode === 'water'); }

  //The project's sea level (settings.water.seaLevelM). null = this world has no sea.
  //Applies live — the plane moves and any shoreline/water-depth layer masks refold —
  //because unlike the height envelope nothing on disk has to be rewritten.
  B.getSeaLevel = function(){ return B._seaLevelM(); };
  B.setSeaLevel = function(m){
    var v = (m == null || m === '' || !isFinite(+m)) ? null : +m;
    var s = Object.assign({}, B.waterSettings() || {});
    if(s.seaLevelM === v || (s.seaLevelM == null && v == null)) return;
    if(v == null) delete s.seaLevelM; else s.seaLevelM = v;
    B.saveWaterSettings(s);
    LBP._syncSeaLevelN();
    B._updateSeaPreview();
    //Only refold what actually reads the waterline.
    var seaMask = function(ref){
      return LBP._gateSpecs(ref).some(function(m){ return m.type === 'water' || m.type === 'shoreline'; });
    };
    var ls = (B.layers && B.layers._stack && B.layers._stack.layers) || [];
    var terr = false, tex = false;
    for(var i = 0; i < ls.length; i++){
      if(ls[i].kind === 'texture'){ if(seaMask(ls[i].maskRef)) tex = true; }
      else if(seaMask(ls[i].maskRef)) terr = true;
    }
    if(terr) LBP._scheduleRecompute();
    if(tex || terr) LBP._scheduleTextureRecompute();
    if(B.onChange) B.onChange();
  };

  //Sea-level preview: one world-sized translucent plane at the project's sea level.
  //Lives BEFORE any solve so "where would the ocean sit" needs no bake.
  var _seaPreviewMesh = null;
  B._updateSeaPreview = function(){
    var d = B.director;
    if(!d || !d.parentObject3D || typeof THREE === 'undefined') return;
    var sea = B._seaLevelM();
    //The plane IS the ocean's preview (round 5: the mesh builder skips ocean cells —
    //the plane∩terrain depth intersection draws a pixel-exact coastline that
    //solve-cell quads never could, and the ocean no longer eats the river preview's
    //vertex budget). Gating: see WHO DECIDES above.
    var show = sea != null && (_inWaterMode() || !!B.ui.displayWater);
    if(!show){ if(_seaPreviewMesh) _seaPreviewMesh.visible = false; return; }
    if(!_seaPreviewMesh){
      var size = B.getWorldSize(); if(!size) return;
      var geo = new THREE.PlaneGeometry(size[0], size[1]);
      var mat = new THREE.MeshBasicMaterial({ color: 0x2e6fb8, transparent: true, opacity: 0.30,
                                              depthWrite: false, side: THREE.DoubleSide,
                                              polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
      _seaPreviewMesh = new THREE.Mesh(geo, mat);
      _seaPreviewMesh.rotation.x = -Math.PI / 2;
      _seaPreviewMesh.position.set(size[0] / 2, 0, size[1] / 2);
      _seaPreviewMesh.renderOrder = 994;
      _seaPreviewMesh.frustumCulled = false;
      d.parentObject3D.add(_seaPreviewMesh);
    }
    _seaPreviewMesh.position.y = +sea;
    _seaPreviewMesh.visible = true;
    _updateSeaPlaneAlpha();
  };

  //Alpha holes in the sea plane: the solved oceanDry field (exact — includes bays
  //dammed off by a painted strip) unioned with the raw painted Dry Zones (live
  //feedback the moment a stroke commits, before any solve). Everywhere else stays
  //alpha 1, so the depth-intersection coastline keeps its pixel-exact edge. 512²
  //RGBA DataTexture (alphaMap reads the green channel; we fill all four).
  var _seaAlphaSolve, _seaAlphaSig;
  function _updateSeaPlaneAlpha(){
    if(!_seaPreviewMesh) return;
    var S = B._waterSolve;
    var ops = _dryZoneOps();
    var dabTotal = 0;
    for(var oi = 0; oi < ops.length; oi++) dabTotal += ((ops[oi].payload || {}).dabs || []).length;
    var sig = ops.length + ':' + dabTotal;
    if(S === _seaAlphaSolve && sig === _seaAlphaSig) return;
    _seaAlphaSolve = S; _seaAlphaSig = sig;
    var mat = _seaPreviewMesh.material;
    var hasDry = !!(S && S.oceanDry) || ops.length > 0;
    if(!hasDry){
      if(mat.alphaMap){ mat.alphaMap.dispose(); mat.alphaMap = null; mat.needsUpdate = true; }
      return;
    }
    var size = B.getWorldSize(); if(!size) return;
    var T = 512;
    var painted = _rasterDryMask(T, T, 0, 0, size[0], size[1]);   //may be null
    var data = new Uint8Array(4 * T * T);
    for(var zi = 0; zi < T; zi++){
      //PlaneGeometry v=0 lands on world z = max after the -π/2 X rotation → flip rows.
      var row = T - 1 - zi;
      for(var tx = 0; tx < T; tx++){
        var a = 255;
        if(painted && painted[zi * T + tx]) a = 0;
        else if(S && S.oceanDry){
          //Box-max the solve's dry field over this texel: a thin dammed channel or
          //painted sliver must survive the downsample.
          var sx0 = Math.floor(tx / T * S.w), sx1 = Math.min(S.w - 1, Math.floor((tx + 1) / T * S.w));
          var sz0 = Math.floor(zi / T * S.h), sz1 = Math.min(S.h - 1, Math.floor((zi + 1) / T * S.h));
          for(var sz2 = sz0; sz2 <= sz1 && a; sz2++){
            for(var sx2 = sx0; sx2 <= sx1; sx2++){
              if(S.oceanDry[sz2 * S.w + sx2]){ a = 0; break; }
            }
          }
        }
        var o4 = 4 * (row * T + tx);
        data[o4] = a; data[o4 + 1] = a; data[o4 + 2] = a; data[o4 + 3] = 255;
      }
    }
    var tex = new THREE.DataTexture(data, T, T, THREE.RGBAFormat);
    tex.magFilter = THREE.LinearFilter; tex.minFilter = THREE.LinearFilter;
    tex.needsUpdate = true;
    if(mat.alphaMap) mat.alphaMap.dispose();
    mat.alphaMap = tex;
    mat.needsUpdate = true;                 //program change when alphaMap toggles on
  }
  //Mode changes gate the sea plane and the solved surface.
  B.afterSetMode(function(){
    if(B._syncWaterPreviewVisible) B._syncWaterPreviewVisible();
    if(B._updateSeaPreview) B._updateSeaPreview();
  });
  //Tool changes re-gate the lake fill patches (Lake tool only — see _syncWaterMarkers).
  B.afterSetTool(function(){
    if(B.ui && B.ui.mode === 'water') _scheduleWaterRecompute();
  });

  var _wtrPending = false;
  function _runWaterRecompute(){
    _wtrPending = false;
    if(!B.director || !B.director._ready) return;
    _syncWaterMarkers();
    B._updateSeaPreview();
    if(B.onChange) B.onChange();
  }
  function _scheduleWaterRecompute(){
    if(_wtrPending) return; _wtrPending = true;
    (window.requestAnimationFrame || window.setTimeout)(_runWaterRecompute, 0);
  }
  B._scheduleWaterRecompute = _scheduleWaterRecompute;

  //Lake tool's live level. (Sea level used to be captured here from a Sea Level tool
  //slider; it is a project setting now — B.setSeaLevel.)
  //Lake slider: preview the level live on the last-touched lake (rAF-coalesced marker
  //rebuild — no ops filed; clicking the marker commits via retune).
  B.afterSetToolValues(function(v){
    if(v && v.lakeLevel != null && B.ui && B.ui.mode === 'water' && B._lastLakeIntent){
      if(B._lakeLiveLevel !== v.lakeLevel){ B._lakeLiveLevel = v.lakeLevel; _scheduleWaterRecompute(); }
    }
  });
  //Water settings live in the .aland manifest, NOT localStorage. They used to be a
  //global key, which meant a sea level set in one world was inherited by every other
  //one opened afterwards — a regression that multi-project exposed rather than caused.
  //project-file.js seeds from the old key once, for projects that predate the manifest.
  B.waterSettings = function(){ return B.projectSettings('water'); };
  B.saveWaterSettings = function(s){ return B.setProjectSettings('water', s); };

  //BAKE SETTINGS — the panel values a bake reads (lighting/acoustic quality, horizon softness,
  //the sun row, the last insolation recipe), persisted in the .aland as settings.bakes.
  //They used to live only in memory (B.ui.lightingBakeQuality, B.acousticQuality, …), so the
  //panel was right for the session you set them in and Compile Land after a RELOAD quietly
  //baked the defaults instead. The in-memory fields stay the source every bake reads; this only
  //mirrors them to disk and restores them at boot (applyBakeSettings, after the manifest loads).
  //Writes are debounced: two of these are sliders, and a manifest POST per drag frame is silly.
  var _bakeSetPending = null, _bakeSetTimer = null;
  B.bakeSettings = function(){ return B.projectSettings('bakes'); };
  B.setBakeSetting = function(key, value){
    if(B._applyingBakeSettings) return;
    //Before the .aland has loaded, the in-memory manifest is an empty placeholder — writing
    //would save THAT over the real project file. The value still applies in memory.
    if(!B._manifestLoaded) return;
    _bakeSetPending = Object.assign({}, _bakeSetPending || B.bakeSettings());
    _bakeSetPending[key] = value;
    if(_bakeSetTimer) clearTimeout(_bakeSetTimer);
    _bakeSetTimer = setTimeout(function(){
      var v = _bakeSetPending; _bakeSetPending = null; _bakeSetTimer = null;
      B.setProjectSettings('bakes', v);
    }, 400);
  };
  B.applyBakeSettings = function(){
    var s = B.bakeSettings();
    B._applyingBakeSettings = true;
    try {
      if(s.lightingQuality) B.ui.lightingBakeQuality = s.lightingQuality;
      if(s.acousticQuality) B.acousticQuality = s.acousticQuality;
      if(s.insolation) B._lastInsolationParams = s.insolation;
      if(s.horizonSoft != null){
        if(B.setHorizonShadowSoft) B.setHorizonShadowSoft(s.horizonSoft);
        else B._horizonParams.soft = s.horizonSoft;
      }
      if(s.sun && B.setSun) B.setSun(s.sun);
    } finally { B._applyingBakeSettings = false; }
    if(B.onChange) B.onChange();
  };
  B.setLightingBakeQuality = function(q){
    B.ui.lightingBakeQuality = q;
    B.setBakeSetting('lightingQuality', q);
  };
  B.setAcousticQuality = function(q){
    B.acousticQuality = q;
    B.setBakeSetting('acousticQuality', q);
  };

  //The one switch the shallow-water pass hangs on (settings.water.params.lbm). It lives in the
  //project, so it survives a reload and travels with the world; `opts` may be an options object
  //(see WaterFVBake's header) instead of true. It says so out loud, because a pass that stays
  //quiet when it is off is impossible to tell apart from one that is broken.
  B.setShallowWater = function(on, opts){
    var cfg = B.waterSettings() || {};
    var params = Object.assign({}, cfg.params || {});
    if(on) params.lbm = opts || true; else delete params.lbm;
    B.saveWaterSettings(Object.assign({}, cfg, { params: params }));
    var FV = ALand.runtime.terrain && ALand.runtime.terrain.WaterFVBake;
    var d = B.director, renderer = d && d.sceneEl && d.sceneEl.renderer;
    var ready = !!(FV && FV.available(renderer));
    console.log('[a-faraway-land] shallow-water pass ' + (on ? 'ON' : 'off') + ' for this project' +
                (on ? (ready ? ' — Solve Water to use it' : ' — BUT this context has no WebGL2 float render targets, so it will decline') : ''));
    return params.lbm || false;
  };

  //Gather engine intents from the placed markers + the project's sea level. World →
  //solve-grid cells; world-Y meters → normalized heights. Discharge: the Water Source
  //tool's Flow Volume % maps linearly onto 0..10 m³/s (50% default = a healthy creek).
  //A source's discharge (m³/s) for its Flow Volume %. Cubic (round 5: "how do we get rivers of
  //different sizes"): 20% ≈ 0.8 m³/s brook, 50% ≈ 12.5 creek, 100% = 100 m³/s river, so width
  //4·√Q spans ~3.6 m to 40 m. On a world smaller than 1 km it scales by s² (WaterSolve.worldScale):
  //a 256 m world's 50% is 0.8 m³/s, a creek its 40 m islands can hold.
  B.sourceDischarge = function(pct){
    var fv = (pct != null ? +pct : 50) / 100;
    var Sv = ALand.runtime.terrain && ALand.runtime.terrain.WaterSolve;
    var size = B.getWorldSize ? B.getWorldSize() : null;
    var sc = (Sv && Sv.worldScale && size) ? Sv.worldScale(size[0], size[1]) : 1;
    return 100 * fv * fv * fv * sc * sc;
  };
  function _gatherWaterIntents(n, size, vr){
    var vScale = (vr[1] - vr[0]) || 1;
    var toCellX = function(x){ return x / size[0] * n - 0.5; };
    var toCellY = function(z){ return z / size[1] * n - 0.5; };
    var toNorm = function(m){ return (m - vr[0]) / vScale; };
    var intents = { seaLevel: null, lakes: [], sources: [], sinks: [], dryMask: null };
    var sea = B._seaLevelM();
    if(sea != null) intents.seaLevel = toNorm(+sea);
    intents.dryMask = _rasterDryMask(n, n, 0, 0, size[0], size[1]);
    var _lakeRegionCache = {};               //layerId → Uint8Array|null (one raster per layer)
    var plan = _buildWaterPlan();
    for(var p = 0; p < plan.length; p++){
      var insts = plan[p].instances || [];
      for(var i = 0; i < insts.length; i++){
        var it = insts[i];
        if(!it || !it.waterKind) continue;
        if(it.waterKind === 'lake'){
          //A layer with Lake Paint ops makes its lakes PAINTED (region = the paint,
          //rasterized once per layer at solve res — the region is the authority).
          var rlid = plan[p].layerId;
          if(!(rlid in _lakeRegionCache)){
            var rLyr = B.layers._stack.find(rlid);
            _lakeRegionCache[rlid] = rLyr ? _rasterLakeRegion(rLyr, n, n, 0, 0, size[0], size[1]) : null;
          }
          intents.lakes.push({ cx: toCellX(it.x), cy: toCellY(it.z),
                               level: toNorm(it.levelM != null ? it.levelM : 8),
                               region: _lakeRegionCache[rlid], pours: !!it.pours,
                               minWidthM: it.pours ? (+it.minWidthM || 0) : 0 });   //where the lake hands off to its creek: a quiet lake has none
        } else if(it.waterKind === 'source'){
          //Cubic Flow Volume curve (round 5: "how do we get rivers of different
          //sizes"): 20% ≈ 0.8 m³/s brook, 50% ≈ 12.5 creek, 100% = 100 m³/s river —
          //width 4·√Q then spans ~3.6 m to 40 m instead of everything being a creek.
          var fv = (it.flowVolume != null ? it.flowVolume : 50) / 100;
          intents.sources.push({ cx: toCellX(it.x), cy: toCellY(it.z), discharge: B.sourceDischarge(fv * 100) });
        } else if(it.waterKind === 'sink'){
          intents.sinks.push({ cx: toCellX(it.x), cy: toCellY(it.z),
                               radiusM: it.radiusM || 12, absorb: (it.absorbRate != null ? it.absorbRate : 50) / 100 });
        }
      }
    }
    return intents;
  }
  B._gatherWaterIntents = _gatherWaterIntents;
  B.waterIntentCount = function(){
    var plan = _buildWaterPlan(), c = 0;
    for(var p = 0; p < plan.length; p++) c += (plan[p].instances || []).length;
    return c;
  };

  //Solve Water — the global bake (design call: it's a WORLD bit, not a per-layer
  //recompute). Samples the live composited terrain at native/requested resolution,
  //runs WaterSolve off-thread, parks the fields + metadata on B._waterSolve, refreshes
  //the preview. Returns Promise<stats|null>.
  //FINEST SOLVE: 0.25 m A CELL. The solve's hydraulics were tuned at 0.25-0.5 m cells, and a
  //4096 solve over a 256 m world (6 cm cells) took six minutes, held ~1.7 GB of arrays and gave
  //noisier currents (neighbour heading spread p90 14.8 deg at 12.5 cm vs 8.5 deg at 0.5 m,
  //checkerboard-islands 2026-12-16), over terrain whose tiles hold one height per metre anyway.
  B.WATER_MIN_CELL_M = 0.25;
  B.waterSolveResolution = function(requested){
    var size = B.getWorldSize ? B.getWorldSize() : null;
    var n = requested | 0;
    if(!size) return n;
    var cap = 256;
    while(cap * B.WATER_MIN_CELL_M < Math.max(size[0], size[1])) cap *= 2;
    return Math.min(n, cap);
  };

  //Every terrain layer holding a Channels bake op: [{layer, op, asset}].
  B.channelLayers = function(){
    var out = [], ls = B.layers._stack.layers;
    for(var i = 0; i < ls.length; i++){
      var l = ls[i];
      if(l.kind !== 'terrain' || !l.opLog || !l.opLog.ops) continue;
      for(var j = 0; j < l.opLog.ops.length; j++){
        var op = l.opLog.ops[j];
        if(op && op.kind === 'bake' && op.toolId === 'channels' && op.payload){
          out.push({ layer: l, op: op, asset: B._bakeAssets ? B._bakeAssets[op.payload.bakeId] : null });
        }
      }
    }
    return out;
  };
  B.generateWaterSolve = function(params, onProgress){
    if(B._waterSolvePromise){
      console.warn('[a-faraway-land editor] water solve already running — ignoring re-entry');
      return B._waterSolvePromise;
    }
    var d = B.director;
    if(!d || !B.heightReady || !B.heightReady()) return Promise.resolve(null);
    var size = B.getWorldSize(); if(!size) return Promise.resolve(null);
    //Round 11 ("the solve doesn't respect my slider"): the Lake slider previews LIVE
    //on the last-touched lake, but only a marker CLICK committed it — so drag-then-
    //Solve quietly solved the stale level (amber patch at 158, water at the old
    //number). Commit the live level as a normal retune op right before gathering:
    //drag → Solve now just works, and the commit is undoable like any click.
    if(B._lakeLiveLevel != null && B._lastLakeIntent){
      var livePlan = _buildWaterPlan();
      for(var lp = 0; lp < livePlan.length; lp++){
        var lIn = livePlan[lp].instances || [];
        for(var li = 0; li < lIn.length; li++){
          var lInst = lIn[li];
          if(!lInst || lInst.id !== B._lastLakeIntent || lInst.waterKind !== 'lake') continue;
          if(lInst.levelM !== B._lakeLiveLevel){
            var lUpd = Object.assign({}, lInst);
            lUpd.levelM = B._lakeLiveLevel;
            B._updateWaterIntent(livePlan[lp].layerId, lUpd);
          }
          lp = livePlan.length; break;
        }
      }
    }
    params = params || {};
    var n = B.waterSolveResolution((params.resolution | 0) || B.nativeBakeResolution());
    //CHANNEL CARVING (WaterSolve.carveChannels). An interactive Solve carves: it solves on the
    //ground WITHOUT the current Channels layer, derives the bed those rivers cut, replaces the
    //Channels layer with it, and solves again on the carved ground (the carve is a fixed point
    //of that second solve). The Bake & Export refresh passes carve:false — its height tiles are
    //already written, so it must solve the terrain as exported, which already holds the carve.
    var carve = params.carve !== false;
    var channelLayers = _channelLayers();
    var vrOk = !!(d.mapJson && d.mapJson.bounds &&
                  (d.mapJson.bounds.heightEncoding || d.mapJson.bounds.verticalRange));
    if(!vrOk) console.warn('[a-faraway-land editor] water solve: map.json has no bounds.heightEncoding — ' +
                           'levels, depths and river physics will be WRONG (vertical scale defaults to 1 m).');
    var vr = ALand.core.heightEncoding(d.mapJson);
    var vScale = (vr[1] - vr[0]) || 1;
    var Sv = ALand.runtime.terrain && ALand.runtime.terrain.WaterSolve;
    var geom = { spacingWorld: size[0] / n, vScale: vScale,
                 worldScale: Sv && Sv.worldScale ? Sv.worldScale(size[0], size[1]) : 1 };
    var intents = _gatherWaterIntents(n, size, vr);
    var engineParams = Object.assign({}, B.waterSettings().params || {}, params.params || {});
    if(engineParams.carveChannels === false) carve = false;

    var simProgress = onProgress ? function(frac, phase){ onProgress(0.15 + 0.85 * frac, phase); } : null;
    //The ground generation this solve samples (ground.js bumps it on every terrain edit). A
    //solve takes minutes at high resolution, and the terrain can change under it: Dante's
    //flatten strokes on checkerboard-islands landed mid-solve, 2026-12-16. _park says so.
    var gen0 = null;
    var t0 = Date.now();
    //ONCE THE TERRAIN HAS STOPPED REFOLDING. A stroke, or the last solve's Channels commit, only
    //SCHEDULES the fold, and the sampler reads the live tiles: solving twice in a row took the new
    //carve out of ground that still held the old one, 1.56 m wrong along the creek
    //(checkerboard-islands, 2026-12-17).
    var p = (B.whenTerrainSettled ? B.whenTerrainSettled(60000) : Promise.resolve(true))
      .then(function(settled){
        if(!settled) console.warn('[a-faraway-land editor] water solve: the terrain was still recomputing after 60 s; its rivers may not fit the finished ground.');
        gen0 = B._ground0Gen ? B._ground0Gen() : null;
        channelLayers = _channelLayers();
        return B.sampleHeightGridUniform(n, onProgress ? function(frac){ onProgress(frac * 0.15, 'sampling'); } : null);
      })
      .then(function(grid){
        if(!grid){ console.warn('[a-faraway-land editor] water solve: no height sampled (terrain not streamed?)'); return null; }
        if(carve) _subtractChannels(grid, n, channelLayers);
        if(carve && engineParams.lbm && ALand.runtime.terrain && ALand.runtime.terrain.WaterCarveLoop) return _runCarveLoop(grid);
        return _runSolve(grid);
      });
    p = p.then(function(r){ B._waterSolvePromise = null; return r; },
               function(e){ B._waterSolvePromise = null; throw e; });
    B._waterSolvePromise = p;
    return p;

    //MILESTONE 3: the shallow-water pass (WaterFVBake). It sits between the D8 result and the
    //park, takes D8's fields as its initial state and hands back the same arrays in the same
    //units, so nothing downstream — preview, export, tiles, a-water — knows it ran. Behind
    //`settings.water.params.lbm`; without the flag, or without a GPU, this resolves untouched.
    //`bedGrid` is the grid the solve ACTUALLY ran on, which is the carved one when carving.
    //`inLoop`: a round of the carve loop, which reports its own progress and its own spill (an
    //early round spilling 5x is what the loop is there to fix, not something to warn about).
    function _refineFV(m, bedGrid, inLoop){
      var FV = ALand.runtime.terrain && ALand.runtime.terrain.WaterFVBake;
      var d2 = B.director, renderer = d2 && d2.sceneEl && d2.sceneEl.renderer;
      if(!engineParams.lbm) return Promise.resolve(m);        //off by default; stays quiet
      if(!FV){ console.warn('[a-faraway-land] settings.water.params.lbm is set but WaterFVBake is not loaded'); return Promise.resolve(m); }
      if(!bedGrid){ console.warn('[a-faraway-land] shallow-water pass skipped: the solve returned no bed grid'); return Promise.resolve(m); }
      console.log('[a-faraway-land] shallow water: solving (' + n + '\u00b2 grid)\u2026');
      var solve = { level: m.level, depth: m.depth, velX: m.velX, velZ: m.velZ,
                    energy: m.energy, type: m.waterType || m.type };
      var fvParams = engineParams;
      if(inLoop){
        fvParams = Object.assign({}, engineParams, {
          lbm: Object.assign({}, typeof engineParams.lbm === 'object' ? engineParams.lbm : {}, { spillWarn: Infinity }) });
      }
      return FV.refine({
        grid: bedGrid, w: n, h: n, geom: geom, solve: solve, intents: intents,
        waterfalls: m.waterfalls,        //FV appends the falls it finds on water D8 never routed
        params: fvParams, renderer: renderer,
        onProgress: (onProgress && !inLoop) ? function(f, phase){ onProgress(f, phase || 'shallow water'); } : null
      }).then(function(st){
        if(st){
          m.fvStats = st;
          if(m.stats){ m.stats.fv = st; m.stats.wetCells = st.wetAfter + (m.stats.wetCells - st.wetBefore); }
          console.log('[a-faraway-land] shallow water: ' + st.boxes.length + ' domain(s)' +
                      (st.grown ? ' (' + st.grown + ' grown to hold the spill)' : '') + ', ' +
                      st.wetBefore + ' -> ' + st.wetAfter + ' wet cells (spill ' + st.spillRatio + 'x), ' +
                      (st.fallsAdded ? st.fallsAdded + ' fall(s) added, ' : '') +
                      (st.ms / 1000).toFixed(1) + ' s, converged ' + st.converged);
        }
        return m;
      }, function(err){
        console.error('[a-faraway-land] shallow-water pass failed — keeping the D8 solve:', err);
        return m;
      });
    }
    function _park(m){
      var editedDuring = gen0 != null && B._ground0Gen && B._ground0Gen() !== gen0;
      if(carve && m.carveDelta) _commitChannels(m.carveDelta, m.carveStats, m.fallSites, m.spillForks);
      if(editedDuring){
        console.warn('[a-faraway-land editor] the terrain changed while the water solve ran: the water (and its ' +
                     'channel carve) fit the ground as it was when the solve started. Solve Water again.');
        if(window.ALandNotify && params.interactive) window.ALandNotify({ kind: 'err', tr: 'both', title: 'Terrain changed while solving water',
                                                     detail: 'Solve Water again so the rivers fit the new ground.' });
      } else if(window.ALandNotify && params.interactive && Date.now() - t0 > 10000){
        //Long solves run on while you work in another mode, where nothing on screen says so.
        window.ALandNotify({ tr: true, title: 'Water solved', detail: ((Date.now() - t0) / 1000).toFixed(0) + ' s' });
      }
      if(carve && m.spillForks && m.spillForks.length) console.log('[a-faraway-land] spill forks: ' + m.spillForks.length +
        ' pond outlet(s) split over a second notch (' + m.spillForks.map(function(f){ return Math.round(100 * f.share) + '%'; }).join(', ') + ')');
      //Dams cut through instead of filled (WaterSolve._breachDams): say how many, so a river that
      //changed its way after a solve can be traced to it.
      if(m.stats && m.stats.damsBreached) console.log('[a-faraway-land] dams breached: ' + m.stats.damsBreached +
        ' small hollow(s) cut through instead of filled (' + m.stats.breachCells + ' cells; settings.water.params.breachDams: false turns it off)');
      //FALL SITES (carveChannels 1c): each segment that drops over a carved site's lip carries
      //it to the export. A carving solve made them just now; the Bake & Export refresh
      //(carve:false) solves the ground as exported, so it reads them back from the Channels
      //layer that carved them (they live and die with it).
      var Ssv = ALand.runtime.terrain && ALand.runtime.terrain.WaterSolve;
      var sites = carve ? (m.fallSites || []) : _savedFallSites();
      if(Ssv && Ssv.attachFallSites){
        //(with the solve's discharge, so a site the river has moved off gets no fall)
        //(the solve's own threshold: a small world scales the default, see WaterSolve.worldScale)
        var Pmin = Ssv._mergeParams ? +Ssv._mergeParams(engineParams, geom).waterfallMinDischargeM3s
                                    : ((Ssv.DEFAULTS && Ssv.DEFAULTS.waterfallMinDischargeM3s) || 0);
        var hit = Ssv.attachFallSites(m.waterfalls, sites, geom.spacingWorld,
                                      m.discharge && m.w ? { discharge: m.discharge, w: m.w, h: m.h, minQ: Pmin } : null);
        var cs = (carve && m.carveStats) || null;
        if(sites.length) console.log('[a-faraway-land] fall sites: ' + sites.length + ' carved' +
                                     (cs && cs.fallSitesBasic ? ' (' + cs.fallSitesBasic + ' basic)' : '') + ', ' + hit + ' of ' +
                                     (m.waterfalls || []).length + ' waterfalls drop over one');
        //A fall without a site is drawn over the raw slope, so say which runs got none and why.
        var bare = cs && cs.fallSiteSkips ? cs.fallSiteSkips.filter(function(k){ return k.why !== 'drop'; }) : [];
        if(bare.length) console.warn('[a-faraway-land] fall sites: ' + bare.length + ' fall run(s) left without a site', bare);
      }
      B._waterSolve = {
        level: m.level, depth: m.depth, velX: m.velX, velZ: m.velZ,
        //worker messages carry the per-cell type as `waterType` (a `type` key would
        //collide with the message discriminator); the inline path keeps `type`.
        energy: m.energy, type: m.waterType || m.type, discharge: m.discharge,
        oceanDry: m.oceanDry || null,
        //Per-cell body id (-1 = none: rivers and creeks). The export writes it to
        //waterClass.B; FV leaves it alone (its extra wet cells read as no body).
        body: m.body || null,
        //The grid the solve ran on (the worker's; null inline): the tile export stands a creek
        //over the ground at each texel with it (WaterTileExport.buildTile).
        bed: m.bed || null,
        bodies: m.bodies, waterfalls: m.waterfalls, fallSites: sites, stats: m.stats,
        w: m.w, h: m.h, worldX: size[0], worldZ: size[1],
        //The ground this water stands on: the generation sampled, or the one the carve just made.
        //A solve on ground edited meanwhile is stamped stale (-1), so Compile never ships it.
        groundGen: editedDuring ? -1 : (B._ground0Gen ? B._ground0Gen() : null),
        vr: vr, vScale: vScale, seaLevel: intents.seaLevel,
        intentCounts: { lakes: intents.lakes.length, sources: intents.sources.length, sinks: intents.sinks.length }
      };
      B._updateWaterPreview();
      B._updateSeaPreview();     //solved ocean now stands in for the slider sheet
      if(B.onChange) B.onChange();
      return m.stats;
    }
    function _runSolve(grid){
      if(typeof Worker === 'undefined') return _runInline(grid);
      return _workerSolve(grid, carve, false, simProgress, carve ? null : _savedFallSites(), carve ? null : _savedSpillForks()).then(function(m){
        if(m === 'inline') return _runInline(grid);
        return m ? _refineFV(m, m.bed).then(_park) : null;
      });
    }
    //One D8 solve in the worker. Resolves to its done message, null on failure, or 'inline' when
    //no worker could be spawned. `grid` is transferred (the caller loses it).
    function _workerSolve(grid, carveIt, routing, progress, fallSites, spillForks, findForks){
      return new Promise(function(resolve){
        var worker;
        try { worker = new Worker('/editor/src/water-solve-worker.js'); }
        catch(err){ console.warn('[a-faraway-land editor] water worker spawn failed, running inline:', err); resolve('inline'); return; }
        worker.onmessage = function(ev){
          var m = ev.data || {};
          if(m.type === 'progress'){ if(progress) progress(m.frac, m.phase); return; }
          if(m.type === 'error'){ console.error('[a-faraway-land editor] water solve failed:', m.message); worker.terminate(); resolve(null); return; }
          if(m.type === 'done'){ worker.terminate(); resolve(m); }
        };
        worker.onerror = function(err){ console.error('[a-faraway-land editor] water worker error:', err.message); worker.terminate(); resolve(null); };
        //The loop solves several times, so the dry mask goes as a copy: transferring it would
        //leave the next round without one.
        var sendIntents = intents;
        if(intents.dryMask && routing) sendIntents = Object.assign({}, intents, { dryMask: intents.dryMask.slice() });
        var transfers = [grid.buffer];
        if(sendIntents.dryMask) transfers.push(sendIntents.dryMask.buffer);
        worker.postMessage({ cmd: 'solve', grid: grid, w: n, h: n, geom: geom, intents: sendIntents, params: engineParams,
                             carve: carveIt, routing: routing, fallSites: fallSites || null,
                             spillForks: spillForks || null, findForks: !!findForks }, transfers);
      });
    }
    //THE CARVE LOOP (WaterCarveLoop.js). With the shallow-water pass on, the carve has to hold
    //ITS water, not D8's: carve, solve the shallow water, wall off (or keep as a side channel)
    //whatever leaves the channel, and again, and ship the round that holds best. D8 runs in the
    //worker each round; the loop itself and the shallow water run here. One Channels layer lands
    //at the end, carrying the whole delta (carve, pools and walls).
    function _runCarveLoop(grid){
      var Loop = ALand.runtime.terrain.WaterCarveLoop;
      var Solve = ALand.runtime.terrain.WaterSolve;
      //spillForks undefined: the first round, on the ground about to be carved, finds its own.
      var solveD8 = function(g, fallSites, spillForks){
        var copy = g.slice();                     //the loop keeps its grids; the worker takes a copy
        if(typeof Worker === 'undefined') return Promise.resolve(Solve.run({ grid: copy, w: n, h: n, geom: geom, intents: intents, params: engineParams, fallSites: fallSites, spillForks: spillForks }));
        return _workerSolve(copy, false, true, null, fallSites, spillForks, spillForks === undefined).then(function(m){
          if(m === 'inline') return Solve.run({ grid: g.slice(), w: n, h: n, geom: geom, intents: intents, params: engineParams, fallSites: fallSites, spillForks: spillForks });
          if(!m) throw new Error('the D8 solve failed');
          return m;
        });
      };
      return Loop.run({
        grid: grid, w: n, h: n, geom: geom, intents: intents, params: engineParams,
        solveD8: solveD8,
        refineFV: function(bed, m){ return _refineFV(m, bed, true).then(function(mm){ return mm.fvStats || null; }); },
        onProgress: simProgress,
        log: function(line){ console.log(line); }
      }).then(function(out){
        var m = out.solve;
        m.carveDelta = out.carveDelta; m.carveStats = out.carveStats; m.fallSites = out.fallSites; m.spillForks = out.spillForks;
        if(isFinite(out.carveStats.loopSpill) && out.carveStats.loopSpill > 2.5)
          console.warn('[a-faraway-land] carve loop: the best round still wets ' + out.carveStats.loopSpill.toFixed(2) +
                       'x the ground D8 predicted. Lower the sources, or raise carveIterations.');
        return _park(m);
      }, function(err){
        console.error('[a-faraway-land] carve loop failed, falling back to a plain carve:', err);
        return _runSolve(grid);
      });
    }
    function _runInline(grid){
      var Solve = ALand.runtime.terrain && ALand.runtime.terrain.WaterSolve;
      if(!Solve){ console.warn('[a-faraway-land editor] WaterSolve not loaded'); return null; }
      var res = Solve.run({ grid: grid, w: n, h: n, geom: geom, intents: intents, params: engineParams, onProgress: simProgress,
                            fallSites: carve ? null : _savedFallSites(), spillForks: carve ? undefined : _savedSpillForks() });
      if(!carve) return _refineFV(res, grid).then(_park);
      var c = Solve.carveChannels({ grid: grid, w: n, h: n, geom: geom, params: engineParams, solve: res });
      var carved = new Float32Array(grid.length);
      for(var ci = 0; ci < carved.length; ci++){ var cv = grid[ci] + c.delta[ci]; carved[ci] = cv < 0 ? 0 : (cv > 1 ? 1 : cv); }
      var res2 = Solve.run({ grid: carved, w: n, h: n, geom: geom, intents: intents, params: engineParams, onProgress: simProgress,
                             fallSites: c.fallSites, spillForks: c.spillForks });
      res2.carveDelta = c.delta; res2.carveStats = c.stats; res2.fallSites = c.fallSites; res2.spillForks = c.spillForks;
      return _refineFV(res2, carved).then(_park);
    }
    //Every visible-or-not terrain layer holding a Channels bake op, with its asset.
    function _channelLayers(){ return B.channelLayers(); }
    //The sampled grid includes the current carve; take it back out so re-solving never deepens the
    //channels or sees what is left of them. It must come out as the TERRAIN holds it, resampled
    //onto the 1 m texels, not as the asset's own 0.25-0.5 m cells: see subtractAppliedDelta.
    function _subtractChannels(grid, gn, layers){
      for(var k = 0; k < layers.length; k++){
        var a = layers[k].asset, l = layers[k].layer;
        if(!a || !a.delta || l.visible === false) continue;
        L.LayerReplay.subtractAppliedDelta(d, a, l.opacity, grid, gn, size[0], size[1]);
      }
    }
    //The fall sites the visible Channels layer was carved with, at this solve's resolution.
    function _savedFallSites(){
      var Ssv = ALand.runtime.terrain.WaterSolve;
      for(var k = 0; k < channelLayers.length; k++){
        var cl = channelLayers[k], pl = cl.op && cl.op.payload;
        if(cl.layer.visible === false || !pl || !pl.fallSites) continue;
        return Ssv.rescaleFallSites(pl.fallSites, pl.resolution || n, n);
      }
      return [];
    }
    //The spill forks the visible Channels layer was carved with, at this solve's resolution. None
    //when no layer carries them (a carve from before forks, or no carve): forks come only from a
    //carving solve, which cuts their notches; replayed on ground never cut for them, the water
    //would climb over the notch.
    function _savedSpillForks(){
      var Ssv = ALand.runtime.terrain.WaterSolve;
      for(var k = 0; k < channelLayers.length; k++){
        var cl = channelLayers[k], pl = cl.op && cl.op.payload;
        if(cl.layer.visible === false || !pl) continue;
        return pl.spillForks ? Ssv.rescaleSpillForks(pl.spillForks, pl.resolution || n, n) : [];
      }
      return [];
    }
    //Replace the Channels carve with this solve's and re-fold the terrain. Only the old CARVE goes:
    //strokes painted on the Channels layer (or a layer it was merged into) are the user's work and
    //stay, in their own layer under the new carve. The whole layer used to be deleted, strokes and all.
    function _commitChannels(delta, stats, fallSites, spillForks){
      var isCarve = function(op){ return !!op && op.kind === 'bake' && op.toolId === 'channels'; };
      var wasActive = B.layers.activeId(), keptActive = false, seen = {};
      //(asked again: a stroke or an undo can land while the solve runs)
      B.channelLayers().forEach(function(cl){
        var id = cl.layer.id;
        if(seen[id]) return;
        seen[id] = true;
        if(!B.layers.dropOps(id, isCarve)) return;
        if(cl.layer.name === 'Channels') B.layers.rename(id, 'Channels (painted)');
        if(id === wasActive) keptActive = true;
      });
      var bakeId = LBP._storeBakeAsset(delta, n, size);
      //Creases, not a smooth field: the 1 m ground reads it at the texel (LayerReplay._gridRadius).
      if(B._bakeAssets[bakeId]) B._bakeAssets[bakeId].sharp = true;
      //At the TOP of the Terrain group, so the carve composes LAST. Filed in the active group (the
      //Water group, at the bottom of the stack) it composed first, under everything: a Replace
      //layer over a canyon wiped the river's bed while the water still stood at the carved level
      //(it sank out of sight there), and _subtractChannels took out a carve the ground never had,
      //so the next solve saw ridges where the old bed ran and rerouted (Dante's canyons,
      //2026-10-24). On top, the composite holds exactly +delta and the subtraction is exact.
      var terrainRoot = null, ls0 = B.layers._stack.layers;
      for(var r0 = 0; r0 < ls0.length; r0++){
        if(ls0[r0].root && ls0[r0].chunk === 'terrain'){ terrainRoot = ls0[r0].id; break; }
      }
      B.layers.addContentLayerWithOp('Channels', function(lid){
        return L.Operation({
          layerId: lid, kind: 'bake', toolId: 'channels', params: {},
          payload: { bakeId: bakeId, resolution: n, worldX: size[0], worldZ: size[1], fallSites: fallSites || [],
                     spillForks: spillForks || [] }
        });
      }, terrainRoot);
      if(keptActive) B.layers.select(wasActive);     //go on painting where you were
      if(stats) console.log('[a-faraway-land editor] channels carved: ' + stats.carvedCells + ' cut / ' + stats.raisedCells +
        ' raised cells, deepest cut ' + stats.maxCutM.toFixed(2) + ' m, highest fill ' + stats.maxFillM.toFixed(2) + ' m');
      LBP._afterDeltaCommit();
    }
  };

  //Water is a DERIVED field like insolation/acoustics: terrain sculpts stale it, so a
  //full Bake & Export re-solves before exporting (no-op for worlds with no water intents
  //and no sea level). Returns Promise<bool ran>.
  B.refreshWaterForBake = function(){
    var hasSea = B._seaLevelM() != null;
    if(!hasSea && !B.waterIntentCount() && !B._waterSolve) return Promise.resolve(false);
    //carve:false — the height tiles are already exported (see generateWaterSolve's note).
    //AT THE LAST SOLVE'S RESOLUTION. This used to re-solve at native (4096 on island-sholes)
    //while Solve Water ran at the panel's 2048: the carve loop's walls and pools, placed for a
    //2 m grid, then met a different routing and an unlooped shallow-water pass, and the tiles
    //shipped the spill the loop had removed (2026-09-22). One resolution end to end: raise
    //Solve Water's resolution to get a native bake, and the loop runs there too.
    var res = (B._waterSolve && B._waterSolve.w) || (B.waterSettings() || {}).resolution || 2048;
    //ITS OWN SOLVE, ALWAYS. An interactive Solve Water still running when Compile started used to
    //be handed back as this refresh's result (generateWaterSolve's re-entry guard): Compile
    //shipped that solve's water while the terrain it had already baked lacked the solve's carve,
    //and the rivers ran 1.5-2.5 m under the ground (checkerboard-islands, 2026-12-16). Compile
    //now waits for it up front (B.awaitWaterSolve); this waits again in case one started since.
    return B.awaitWaterSolve().then(function(){
      return B.generateWaterSolve({ carve: false, resolution: res }, null);
    }).then(function(r){
      //Null with water authored is a FAILED solve (worker out of memory, no ground), not "this
      //world has no water": say so in the compile report instead of quietly skipping the step.
      if(!r) throw new Error('the water solve did not complete (see the console); this build has no fresh water');
      return true;
    });
  };
  //Resolves once no water solve is running (its Channels carve committed). Compile and Bake call
  //it before they touch the terrain, so a running Solve Water can never land its carve after the
  //tiles were written. And once the terrain has refolded: the commit only schedules the fold.
  B.awaitWaterSolve = function(){
    var pending = B._waterSolvePromise;
    if(!pending) return B.whenTerrainSettled ? B.whenTerrainSettled(60000).then(function(){}) : Promise.resolve();
    console.log('[a-faraway-land editor] waiting for the running water solve to finish first\u2026');
    return pending.then(function(){}, function(){}).then(function(){ return B.awaitWaterSolve(); });
  };

  //Viewport preview: one translucent surface mesh built from the solved level field at
  //a decimated resolution (≤512 cells per side; vertices only where wet, so cost scales
  //with water area, not world area — and rivers a few cells wide survive decimation).
  //This is a preview; the shader-quality water is a-water's job. Wet cells become quads
  //at their surface height, tinted by energy (deep blue → white-water). Rebuilt on every
  //solve; toggleable.
  var _waterPreviewMesh = null;
  B.ui.waterPreview = (B.ui.waterPreview !== false);
  function _waterPreviewVisible(){ return _inWaterMode() ? !!B.ui.waterPreview : !!B.ui.displayWater; }
  B._syncWaterPreviewVisible = function(){
    var on = _waterPreviewVisible();
    if(_waterPreviewMesh) _waterPreviewMesh.visible = on;
    else if(on && B._waterSolve) B._updateWaterPreview();
  };
  B.setWaterPreview = function(on){
    B.ui.waterPreview = !!on;
    B._syncWaterPreviewVisible();
    B._updateSeaPreview();
  };
  B._updateWaterPreview = function(){
    var d = B.director, S = B._waterSolve;
    if(!d || !d.parentObject3D || typeof THREE === 'undefined') return;
    if(_waterPreviewMesh){
      d.parentObject3D.remove(_waterPreviewMesh);
      _waterPreviewMesh.geometry.dispose();
      [].concat(_waterPreviewMesh.material).forEach(function(m){ m.dispose(); });
      _waterPreviewMesh = null;
    }
    if(!S || !S.stats || !S.stats.wetCells) return;
    //OCEAN CELLS ARE NOT MESHED: the sea-level plane stands in for the ocean body
    //(see _updateSeaPreview) — its depth intersection with terrain IS the coastline,
    //exact at render precision. Everything else (rivers, lakes) meshes here, and the
    //vertex budget below counts only those cells, so a flooded world no longer drags
    //the rivers down to coarse steps (round 5's "chunky at 4096").
    var OCEAN_T = 0;                          //WaterSolve DEFAULTS.typeOcean
    var nonOcean = 0, nAll = S.w * S.h;
    for(var pi = 0; pi < nAll; pi++){ if(S.depth[pi] > 0 && S.type[pi] !== OCEAN_T) nonOcean++; }
    if(!nonOcean) return;                     //ocean-only world: the plane is the whole preview
    //Adaptive decimation: vertex cost scales with meshed wet cells (≈ cells/step²), so
    //a couple of small ponds render at FULL solve resolution (step 1 — a 3-cell pond
    //survives) while a river-laced world coarsens itself to stay ~≤250k verts.
    var step = Math.max(1, Math.ceil(Math.sqrt(nonOcean / 250000)));
    var gw = Math.floor(S.w / step), gh = Math.floor(S.h / step);
    var vr0 = S.vr[0], vScale = S.vScale;
    var sx = S.worldX / S.w, sz = S.worldZ / S.h;
    //Wet mask, then a 1-cell dilation ring: quads render when ANY corner is truly wet,
    //with the dry ring corners lifted to their wettest neighbour's level — so a
    //one-cell river still draws and every shoreline runs to the bank instead of
    //stopping a cell short (the "can't tell what the river width is" fix).
    var i, x, y, k;
    var wetM = new Uint8Array(gw * gh);
    var mov = new Uint8Array(gw * gh);    //moving water (rivers) — still water is EXACT zero vel
    var lvl = new Float32Array(gw * gh), eng = new Float32Array(gw * gh);
    for(y = 0; y < gh; y++){
      for(x = 0; x < gw; x++){
        var si = (y * step) * S.w + (x * step);
        k = y * gw + x;
        if(S.depth[si] > 0 && S.type[si] !== OCEAN_T){   //ocean = the sea plane's job
          wetM[k] = 1; lvl[k] = S.level[si]; eng[k] = S.energy[si];
          if(S.velX[si] !== 0 || S.velZ[si] !== 0) mov[k] = 1;
        }
      }
    }
    var vert = new Uint8Array(gw * gh);   //wet ∪ dilation ring gets a vertex
    var nbr = new Int32Array(gw * gh);    //ring vert → its wettest neighbour (shoreline snap target)
    var ringCount = 0;
    for(i = 0; i < nbr.length; i++) nbr[i] = -1;
    for(y = 0; y < gh; y++){
      for(x = 0; x < gw; x++){
        k = y * gw + x;
        if(wetM[k]){ vert[k] = 1; continue; }
        var bestL = -1, bestE = 0, bestN = -1, bestMov = 0;
        for(var dy = -1; dy <= 1; dy++){
          for(var dx = -1; dx <= 1; dx++){
            var nx = x + dx, ny = y + dy;
            if(nx < 0 || nx >= gw || ny < 0 || ny >= gh) continue;
            var nk = ny * gw + nx;
            if(wetM[nk] && lvl[nk] > bestL){ bestL = lvl[nk]; bestE = eng[nk]; bestN = nk; bestMov = mov[nk]; }
          }
        }
        if(bestL >= 0){ vert[k] = 1; lvl[k] = bestL; eng[k] = bestE; nbr[k] = bestN; mov[k] = bestMov; ringCount++; }
      }
    }
    //Round-3 shoreline fix: snap STILL-water ring verts to the true waterline (bisect
    //the live heightfield between the dry vert and its wet neighbour) so lake/ocean
    //shores stop stair-stepping at solve resolution. Skipped when the shore is huge —
    //the budget keeps a world-sized coast from stalling the rebuild.
    var snapShore = ringCount <= 40000;
    var lift = 0.15;
    var pos = [], col = [], idx = [], map = new Int32Array(gw * gh);
    for(i = 0; i < map.length; i++) map[i] = -1;
    for(y = 0; y < gh; y++){
      for(x = 0; x < gw; x++){
        k = y * gw + x;
        if(!vert[k]) continue;
        var e = eng[k];
        var wx = (x * step + 0.5) * sx, wz = (y * step + 0.5) * sz;
        var levelY = vr0 + lvl[k] * vScale;
        var yOut = levelY + lift;
        //Ring verts (shorelines AND river banks) snap laterally to the true waterline —
        //bisect the live heightfield toward the wet neighbour — so wet edges follow the
        //real contour instead of stair-stepping at solve cells.
        //STILL water skips all of this and sits exactly AT its level: its ring verts stay on the
        //dry cell centres and the terrain's depth test cuts the waterline, like the sea plane.
        //Snapped + lifted, the shore vert sat where ground == level but was drawn `lift` above
        //it, so every lake edge hovered 15 cm over the bank however deep the lake was, and on
        //flat ground that read as metres of sheet floating in the air (2026-09-17).
        if(!mov[k]) yOut = levelY;
        else if(nbr[k] >= 0 && snapShore){
          var g0 = d.getHeightAt(wx, wz);
          if(g0 > levelY){
            var nk2 = nbr[k];
            var wxN = ((nk2 % gw) * step + 0.5) * sx, wzN = (((nk2 - nk2 % gw) / gw) * step + 0.5) * sz;
            var lo = 0, hi = 1;   //0 = dry vert, 1 = wet neighbour's centre
            for(var it = 0; it < 4; it++){
              var mid = (lo + hi) * 0.5;
              if(d.getHeightAt(wx + (wxN - wx) * mid, wz + (wzN - wz) * mid) > levelY) lo = mid; else hi = mid;
            }
            var t = (lo + hi) * 0.5;
            wx += (wxN - wx) * t; wz += (wzN - wz) * t;
          }
        }
        if(mov[k]){
          //Rivers hug the ground until the carve pass lands: on steep reaches the
          //stamped surface (and a ring vert's UPSTREAM neighbour level) sits below the
          //local bed — clamp rather than draw the water underground. Still water is
          //exempt: lifting a lake's ring vert up a cliff bank would drape the surface
          //over the wall.
          var gY = d.getHeightAt(wx, wz);
          if(yOut < gY + lift) yOut = gY + lift;
          //A ring vert sits on a DRY cell. Where that ground is below the water beside it
          //(a bank the water is not held by), carrying the wet level out to it hung a sheet
          //in the air over the lower ground, metres of it on steep banks (2026-09-18). Put it
          //on its own ground, so the edge quad slopes down to the bank.
          if(nbr[k] >= 0) yOut = gY + lift;
        }
        map[k] = pos.length / 3;
        pos.push(wx, yOut, wz);
        //deep-water blue → aerated white by energy
        col.push(0.15 + 0.75 * e, 0.35 + 0.55 * e, 0.65 + 0.3 * e);
      }
    }
    //Quads split by kind: any moving corner → the river group (lifted, depth-offset), else the
    //still group, drawn at its true level with no offset so the terrain clips the shore.
    var idxStill = [];
    for(y = 0; y < gh - 1; y++){
      for(x = 0; x < gw - 1; x++){
        k = y * gw + x;
        var a = map[k], b = map[k + 1], c = map[k + gw], e2 = map[k + gw + 1];
        if(a < 0 || b < 0 || c < 0 || e2 < 0) continue;
        if(!(wetM[k] || wetM[k + 1] || wetM[k + gw] || wetM[k + gw + 1])) continue;   //ring-only quad = no water
        if(mov[k] || mov[k + 1] || mov[k + gw] || mov[k + gw + 1]) idx.push(a, c, b, b, c, e2);
        else idxStill.push(a, c, b, b, c, e2);
      }
    }
    //Waterfall cascades: the flat field can't show a fall (its cells are a cliff face),
    //so each solved segment gets a white ribbon from lip to plunge pool — round 5's
    //"I made sharp drops and can't tell if falls form" (they do; now they're visible).
    var falls = S.waterfalls || [];
    for(i = 0; i < falls.length; i++){
      var f = falls[i];
      var fx0 = (f.cx0 + 0.5) * sx, fz0 = (f.cy0 + 0.5) * sz;
      var fx1 = (f.cx1 + 0.5) * sx, fz1 = (f.cy1 + 0.5) * sz;
      var fy0 = vr0 + f.h0 * vScale + 0.3, fy1 = vr0 + f.h1 * vScale + 0.3;
      var fdx = fx1 - fx0, fdz = fz1 - fz0;
      var flen = Math.sqrt(fdx * fdx + fdz * fdz);
      var px = flen > 1e-6 ? -fdz / flen : 1, pz = flen > 1e-6 ? fdx / flen : 0;   //across the fall
      var hw = Math.max(1.5, (f.widthM || 2) * 0.5);
      if(f.site){
        //a carved site: the ribbon runs from its straight lip (full wet width, square to the
        //reach) to its pool, so the canonical shape can be checked by eye before any export
        var t = f.site;
        fx0 = (t.x + 0.5) * sx; fz0 = (t.y + 0.5) * sz; fy0 = vr0 + t.level * vScale + 0.3;
        fx1 = (t.pool.x + 0.5) * sx; fz1 = (t.pool.y + 0.5) * sz; fy1 = vr0 + t.pool.level * vScale + 0.3;
        px = -t.fy; pz = t.fx; hw = t.halfW;
      }
      var base = pos.length / 3;
      pos.push(fx0 + px * hw, fy0, fz0 + pz * hw,  fx0 - px * hw, fy0, fz0 - pz * hw,
               fx1 + px * hw, fy1, fz1 + pz * hw,  fx1 - px * hw, fy1, fz1 - pz * hw);
      for(var fc = 0; fc < 4; fc++){
        if(f.site) col.push(0.80, 1.0, 0.90);                                        //carved site: mint
        else col.push(0.94, 0.97, 1.0);                                              //aerated white
      }
      idx.push(base, base + 2, base + 1,  base + 1, base + 2, base + 3);
    }
    if(!idx.length && !idxStill.length) return;
    var geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
    geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(col), 3));
    geo.setIndex(idxStill.concat(idx));
    geo.addGroup(0, idxStill.length, 0);
    geo.addGroup(idxStill.length, idx.length, 1);
    //Rivers: polygonOffset pulls the surface toward the camera in DEPTH only — the geometric
    //lift can stay small without the far-distance shimmer against coplanar terrain. Still
    //water has no offset: at a grazing view the factor term pushed lake edges through the bank.
    var matStill = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.55,
                                                 depthWrite: false, side: THREE.DoubleSide });
    var mat = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.55,
                                            depthWrite: false, side: THREE.DoubleSide,
                                            polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
    _waterPreviewMesh = new THREE.Mesh(geo, [matStill, mat]);
    _waterPreviewMesh.name = 'water-solve-preview';
    _waterPreviewMesh.renderOrder = 995;
    _waterPreviewMesh.frustumCulled = false;
    _waterPreviewMesh.visible = _waterPreviewVisible();
    d.parentObject3D.add(_waterPreviewMesh);
  };

  //The sound layer a placement should file under: the active layer if it's a sound layer,
  //else the first sound layer in the stack (so an emitter always has a home).
  function _targetSoundLayerId(){
    var id = LBP._targetLayerId();
    var l = id ? B.layers._stack.find(id) : null;
    if(l && l.kind === 'sound') return id;
    var ls = B.layers._stack.layers;
    for(var i = 0; i < ls.length; i++) if(ls[i].kind === 'sound') return ls[i].id;
    return null;
  }

  //File emitter placements: append a 'place' op + recompute (mirrors B._placeObjects).
  B._placeEmitter = function(instance){ return instance ? B._placeEmitters([instance], 'place') : false; };
  B._placeEmitters = function(instances, toolId){
    var layerId = _targetSoundLayerId();
    if(layerId == null || !instances || !instances.length) return false;
    var op = L.Operation({ layerId: layerId, kind: 'place', toolId: toolId || 'place', payload: { instances: instances } });
    B.layers.recordStroke(layerId, op);
    LBP._foldSoundLayer(B.layers._stack.find(layerId));
    if(B.layers._bump) B.layers._bump();
    LBP._scheduleSoundRecompute();
    if(B.onChange) B.onChange();
    return true;
  };

  //--- public read-out for the UI --------------------------------------------------
  //The UI reads this part's state through these, never through B._fields directly.
  B.getWaterSolve = function(){ return B._waterSolve || null; };   //the last Solve Water result
})();
