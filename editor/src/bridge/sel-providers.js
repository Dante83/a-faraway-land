//bridge/sel-providers.js — Selection providers (one gesture engine for every selectable kind), vector paths, routes.
//
//One of the editor/src/bridge/*.js parts (load order: editor/index.html). Names shared between
//parts go through the private namespace P (= ALandEditor._bridge); see bridge/core.js.

window.ALandEditor = window.ALandEditor || {};

(function(){
  var B = window.ALandEditor;
  var P = B._bridge = B._bridge || {};

  //Used by other bridge parts, which reach them as P.<name> (see bridge/core.js).
  P._commitPath = _commitPath;
  P._commitRoute = _commitRoute;
  P._curvePoints = _curvePoints;
  P._lineInstances = _lineInstances;
  P._pickRouteNode = _pickRouteNode;

  //--- selection providers: ONE gesture engine (selDown/_selXfMove/_selXfCommit + the shared
  //gizmo/marquee), TWO selection worlds. A provider supplies the state + filing plumbing; the
  //gesture code stays payload-shaped (ObjectCompositor.applyXform deltas) for both.
  var SEL = {
    objects: {
      kind: 'objects',
      tools: P.OBJ_SELECT_TOOLS,
      hasScale: true,
      active: function(){ var s = B.objSelection; return !!(s && s.ids && s.ids.length); },
      selIds: function(){ return B.objSelectionIds(); },
      setSel: function(items, op){ P._setObjSelection(items || [], op); },   //items = plain ids
      clear: function(){ B._clearObjSelection(); },
      pivot: function(){ return B.objSelection && B.objSelection.pivot; },
      setPivot: function(p){ if(B.objSelection) B.objSelection.pivot = p; },
      recenter: function(){ P._recenterObjPivot(); },
      verticalOK: function(){ return P._objSelectionAbsolute(); },
      //The selection's own frame, for handles that must be drawn in object axes (see the
      //handle-frames note above). A MULTI-selection has no single frame, so it stays world —
      //drawing one object's axes over a group would be a lie about what the drag does.
      frameQuat: function(withoutTilt){
        var ids = B.objSelectionIds();
        if(ids.length !== 1 || !B.director) return null;
        var insts = B.objectInstancesByIds ? B.objectInstancesByIds(ids) : [];
        var OI = ALand.runtime.ObjectInstancer;
        if(!insts.length || !OI || !OI.instanceQuat) return null;
        return OI.instanceQuat(insts[0], B.director, withoutTilt);
      },
      //Which space this selection's tiltX/tiltZ compose in — drives the X/Z rotate arcs. Mixed
      //selections fall back to world rather than picking a winner.
      tiltSpace: function(){
        var ids = B.objSelectionIds();
        var insts = (ids.length && B.objectInstancesByIds) ? B.objectInstancesByIds(ids) : [];
        if(!insts.length) return 'world';
        for(var i = 0; i < insts.length; i++) if((insts[i].tiltSpace || 'object') !== 'object') return 'world';
        return 'object';
      },
      //A piece of a Line/Path run selects the whole run (Detach, in the Transform panel, frees them).
      pick: function(n, hit){
        var id = P._pickObjectId(n, hit); if(!id) return null;
        //Instances live on one objects layer and selection acts on the TARGET layer only, so a
        //click on an object from another layer makes that layer the active one first —
        //otherwise the pick succeeds and the selection quietly resolves to nothing.
        var home = B._objectLayerOf ? B._objectLayerOf(id) : null;
        if(home != null && home !== (B._targetObjectLayer ? B._targetObjectLayer() : home) && B.layers.select) B.layers.select(home);
        //A part of a LINKED object selects the whole linked object.
        var run = B._pathRunIds ? B._pathRunIds(id) : null;
        var link = B._linkGroupIds ? B._linkGroupIds(id) : null;
        return { items: run || link || [id] }; },
      marquee: function(desc){ return B._objectIdsInSelection(desc); },
      preview: function(session){ B.previewObjectTransform(session.ids, session.payload); P._updateObjSelOverlay(); },
      endPreview: function(){ if(B._endObjectTransformPreview) B._endObjectTransformPreview(); },
      commit: function(session){ B.fileObjectTransform(session.payload); },
      duplicate: function(session){
        var nid = B._duplicateObjects(session.ids, session.payload.dx, session.payload.dz);
        if(nid && nid.length) P._setObjSelection(nid, null);
      },
      refresh: function(){ P._updateObjSelOverlay(); P._updateSelGizmo(); }
    },
    sound: {
      kind: 'sound',
      tools: P.SND_SELECT_TOOLS,
      hasScale: false,
      active: function(){ return P._soundItems().length > 0; },
      selIds: P._soundSelectionIds,
      setSel: function(items, op){ P._setSoundSelection(items, op); },       //items = {layerId,id}
      clear: function(){ B.clearSoundSelection(); },
      pivot: function(){ return B.soundSelection && B.soundSelection.pivot; },
      setPivot: function(p){ if(B.soundSelection) B.soundSelection.pivot = p; },
      recenter: P._recenterSoundPivot,
      verticalOK: function(){ return true; },        //dy → yOffset lift on any emitter
      pick: function(n, hit){
        var EG = ALand.runtime.EmitterGizmos;
        var p = (EG && EG.pick) ? EG.pick(B.director, P._objRay(n)) : null;
        if(!p && hit && B._soundIdAt){
          var near = B._soundIdAt(hit.worldX, hit.worldZ, 2.5);
          if(near) p = { emitterId: near.id, layerId: near.layerId, nodeIndex: near.nodeIndex };
        }
        return p ? { items: [{ layerId: p.layerId, id: p.emitterId }],
                     nodeIndex: (p.nodeIndex != null ? p.nodeIndex : null) } : null;
      },
      marquee: function(desc){ return B._soundItemsInSelection ? B._soundItemsInSelection(desc) : []; },
      preview: function(session){ if(B.previewSoundTransform) B.previewSoundTransform(P._soundItems(), { xform: session.payload }); },
      endPreview: function(){ if(B._endSoundTransformPreview) B._endSoundTransformPreview(); },
      commit: function(session){ P._commitSoundTransform(session.payload); },
      duplicate: function(session){
        if(!B._duplicateSounds) return;
        var nit = B._duplicateSounds(P._soundItems(), session.payload.dx, session.payload.dz);
        if(nit && nit.length) P._setSoundSelection(nit, null);
      },
      refresh: function(){ P._updateSelGizmo(); }
    },
    lighting: {
      kind: 'lighting',
      tools: P.LGT_SELECT_TOOLS,
      hasScale: true,   //Scale resizes each light's natural size (cone / panel / radius / range)
      //A light has no Euler tilt — its orientation IS aim (yaw+pitch) plus panel roll. So the
      //Rotate tool's X/Z axes drive those fields instead of an object's tiltX/tiltZ, and a
      //panel light can be turned to any angle with the same gesture that spins an object.
      rotKeys: { X: 'dPitch', Z: 'dRoll' },
      active: function(){ return P._lightItems().length > 0; },
      selIds: P._lightSelectionIds,
      setSel: function(items, op){ P._setLightSelection(items, op); },       //items = {layerId,id}
      clear: function(){ B._clearLightSelection(); },
      pivot: function(){ return B.lightSelection && B.lightSelection.pivot; },
      setPivot: function(p){ if(B.lightSelection) B.lightSelection.pivot = p; },
      recenter: P._recenterLightPivot,
      verticalOK: function(){ return true; },        //dy → yOffset/yAbs lift on any light
      pick: function(n, hit){
        var LG = ALand.runtime.LightGizmos;
        var p = (LG && LG.pick) ? LG.pick(B.director, P._objRay(n)) : null;
        if(!p && hit && B._lightIdAt){
          var near = B._lightIdAt(hit.worldX, hit.worldZ, 2.5);
          if(near) p = { lightId: near.id, layerId: near.layerId };
        }
        return p ? { items: [{ layerId: p.layerId, id: p.lightId }], handle: p.handle || null } : null;
      },
      marquee: function(desc){ return B._lightItemsInSelection ? B._lightItemsInSelection(desc) : []; },
      preview: function(session){
        //Scale means "resize the light's natural size", not move positions — route it to the
        //per-type size preview instead of a generic affine xform.
        if(session.kind === 'scale'){
          if(B._previewLightScale) B._previewLightScale(P._lightItems(), (session.payload && session.payload.dScale) || 1);
          return;
        }
        if(B.previewLightTransform) B.previewLightTransform(P._lightItems(), { xform: session.payload });
      },
      endPreview: function(){ if(B._endLightTransformPreview) B._endLightTransformPreview(); },
      commit: function(session){
        if(session.kind === 'scale'){
          if(B._commitLightScale) B._commitLightScale(P._lightItems(), (session.payload && session.payload.dScale) || 1);
          return;
        }
        P._commitLightTransform(session.payload);
      },
      duplicate: function(session){
        if(!B._duplicateLights) return;
        var nit = B._duplicateLights(P._lightItems(), session.payload.dx, session.payload.dz);
        if(nit && nit.length) P._setLightSelection(nit, null);
      },
      refresh: function(){ P._updateSelGizmo(); }
    },
    water: {
      kind: 'water',
      tools: P.WTR_SELECT_TOOLS,
      hasScale: false,
      active: function(){ return P._waterItems().length > 0; },
      selIds: function(){ return P._waterSelectionIds(); },
      setSel: function(items, op){ P._setWaterSelection(items, op); },        //items = {layerId,id}
      clear: function(){ B.clearWaterSelection(); },
      pivot: function(){ return B.waterSelection && B.waterSelection.pivot; },
      setPivot: function(p){ if(B.waterSelection) B.waterSelection.pivot = p; },
      recenter: function(){ P._recenterWaterPivot(); },
      verticalOK: function(){ return false; },       //a lake's height IS its level — the inspector sets it
      //The drawn markers first (a lake floats at its level, away from the ground the terrain ray
      //hits), then the nearest intent to the ground point.
      pick: function(n, hit){
        var w = B._waterMarkerPick ? B._waterMarkerPick(P._objRay(n)) : null;
        if(!w && hit && B._waterIntentAt){
          var near = B._waterIntentAt(hit.worldX, hit.worldZ, 6);
          if(near) w = { layerId: near.layerId, id: near.id };
        }
        return w ? { items: [w] } : null;
      },
      marquee: function(desc){ return B._waterItemsInSelection ? B._waterItemsInSelection(desc) : []; },
      preview: function(session){ if(B.previewWaterTransform) B.previewWaterTransform(P._waterItems(), session.payload); },
      endPreview: function(){ if(B.endWaterTransformPreview) B.endWaterTransformPreview(); },
      commit: function(session){ if(B.fileWaterTransformItems) B.fileWaterTransformItems(P._waterItems(), session.payload); },
      duplicate: function(session){
        if(!B._duplicateWaterItems) return;
        var nit = B._duplicateWaterItems(P._waterItems(), session.payload.dx, session.payload.dz);
        if(nit && nit.length) P._setWaterSelection(nit, null);
      },
      refresh: function(){ P._updateSelGizmo(); }
    },
    paths: {
      kind: 'paths',
      tools: P.PATH_SELECT_TOOLS,
      hasScale: false,
      active: function(){ return P._routeSelIds().length > 0; },
      selIds: function(){ return P._routeSelIds(); },
      setSel: function(items, op){ P._setRouteSelection(items || [], op); },   //items = plain pathIds
      clear: function(){ B._clearRouteSelection(); },
      pivot: function(){ return B.routeSelection && B.routeSelection.pivot; },
      setPivot: function(p){ if(B.routeSelection) B.routeSelection.pivot = p; },
      recenter: P._recenterRoutePivot,
      verticalOK: function(){ return false; },        //routes are ground-glued vectors
      pick: function(n, hit){
        var p = P._pickRouteAt(n, hit);
        return p ? { items: [p.pathId], nodeIndex: p.nodeIndex } : null;
      },
      marquee: function(desc){ return B._routeIdsInSelection ? B._routeIdsInSelection(desc) : []; },
      preview: function(session){ P._previewRouteTransform(session.ids, session.payload); },
      endPreview: function(){ B._routeXfPreview = null; P._updateRouteOverlay(); },
      //Commit re-solves + re-carves each moved route against its new ground (a route is a
      //terrain FUNCTION, not just placed geometry — so the whole spine re-files per route).
      commit: function(session){ if(B._transformRoutes) B._transformRoutes(session.ids, session.payload); },
      duplicate: function(session){
        if(!B._duplicateRoutes) return;
        var nid = B._duplicateRoutes(session.ids, session.payload.dx, session.payload.dz);
        if(nid && nid.length) P._setRouteSelection(nid, null);
      },
      refresh: function(){ P._updateRouteOverlay(); P._updateSelGizmo(); }
    }
  }; P.SEL = SEL;

  //Seeded PRNG (mulberry32) → 0..1. Used to re-bake a saved path deterministically: the same seed
  //reproduces the same jitter/scale/yaw per index, so moving a control point only shifts positions.
  function _mulberry32(seed){
    var a = (seed >>> 0) || 1;
    return function(){
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  //Weighted pick from a SNAPSHOT palette ([{assetIds,weight,scaleMin,scaleMax}]) using rng; a group
  //entry (assetIds.length>1) resolves to a random member. Returns {assetId,scaleMin?,scaleMax?}|null.
  function _pickSnapshotEntry(pal, rng){
    if(!pal || !pal.length) return null;
    var total = 0, i, e = null;
    for(i = 0; i < pal.length; i++) total += (pal[i].weight || 0);
    if(total <= 0) e = pal[0];
    else { var r = rng() * total, acc = 0; for(i = 0; i < pal.length; i++){ acc += (pal[i].weight || 0); if(r <= acc){ e = pal[i]; break; } } if(!e) e = pal[pal.length - 1]; }
    //A saved linked object (its parts copied into the snapshot): stamped whole. One rng draw,
    //standing in for the member pick an asset entry makes, so the sequence shape matches.
    if(e.set){ rng(); return (e.set.parts && e.set.parts.length) ? { set: e.set, scaleMin: e.scaleMin, scaleMax: e.scaleMax } : null; }
    var ids = (e.assetIds || (e.assetId ? [e.assetId] : [])).filter(function(id){ return B.objects.getAsset(id); });
    if(!ids.length) return null;
    return { assetId: ids[(rng() * ids.length) | 0], scaleMin: e.scaleMin, scaleMax: e.scaleMax };
  }
  //LIVE (drawing / preview) pick for Line/Path: like Scatter's, but a saved-linked-object entry
  //resolves to its parts instead of being skipped.
  function _liveLineEntry(fallback){
    var pick = P._pickScatterEntry ? P._pickScatterEntry(true) : null;
    if(pick && pick.setId){
      var set = B.linkedSets && B.linkedSets.getSet(pick.setId);
      return (set && set.parts && set.parts.length) ? { set: { id: set.id, parts: set.parts }, scaleMin: pick.scaleMin, scaleMax: pick.scaleMax } : null;
    }
    return P._resolveEntryAsset(pick) || (fallback ? { assetId: fallback } : null);
  }
  //Emit ONE placement along a run: a plain instance for an asset entry, or every part of a saved
  //linked object stamped at (x, z) turned by `yaw`. In a saved run (o.prefix) a stamp's parts get
  //stable ids `<prefix><seq>.<k>` and a linkId tied to the placement, so a re-bake reproduces
  //them exactly; live drawing gets fresh ones. `ti` (Tilt jitter, or Ground: Follow's slope pitch)
  //tips a linked object as ONE rigid body about its base — see B._stampParts.
  function _emitRunPiece(out, entry, x, z, sc, yaw, ti, o, seq){
    if(entry.set){
      var parts = B._stampParts ? B._stampParts(entry.set.parts, x, z, yaw, sc, o.prefix ? {
        idFor: function(k){ return o.prefix + seq + '.' + k; },
        linkId: o.pathId + ':L' + seq, pathId: o.pathId } : null, ti) : [];
      for(var k = 0; k < parts.length; k++) out.push(parts[k]);
      return;
    }
    out.push(o.prefix
      ? { id: o.prefix + seq, assetId: entry.assetId, x: x, z: z, scale: sc, rotationY: yaw, alignNormal: false, tiltX: ti[0], tiltZ: ti[1], pathId: o.pathId }
      : P._newInstance(entry.assetId, x, z, sc, yaw, false, ti[0], ti[1]));
  }
  //End to end for a saved linked object: its footprint's longer side is the length, laid along
  //the run like a wall piece's long side, and `off` recentres the stamp on its footprint (its
  //saved centre is the mean of its parts, not the middle of its outline).
  function _setWallFit(set, scale){
    var f = B._partsFootprint ? B._partsFootprint(set.parts, scale) : { minX: -0.5, maxX: 0.5, minZ: -0.5, maxZ: 0.5 };
    var lx = f.maxX - f.minX, lz = f.maxZ - f.minZ;
    return { length: Math.max(lx, lz), turn: lx > lz ? -Math.PI / 2 : 0,
             off: { x: (f.minX + f.maxX) / 2, z: (f.minZ + f.maxZ) / 2 } };
  }
  //rng versions of the scale/tilt jitter (deterministic re-bake). Mirror _scatterScale/_sampleTilt.
  function _entryScaleRng(entry, tv, rng){
    var base = (typeof tv.objScale === 'number') ? tv.objScale / 100 : 1;
    var g = (typeof tv.groupScale === 'number') ? tv.groupScale / 100 : 1;
    if(entry && entry.scaleMin != null && entry.scaleMax != null && typeof tv.scaleVar !== 'number') return base * g * (entry.scaleMin + rng() * (entry.scaleMax - entry.scaleMin));
    var sv = (typeof tv.scaleVar === 'number') ? tv.scaleVar / 100 : 0;
    var s = base * (1 + (rng() * 2 - 1) * sv * 0.5) * g;
    return s < 0.01 ? 0.01 : s;
  }
  function _tiltRng(tv, rng){
    var deg = (typeof tv.tilt === 'number') ? tv.tilt : 0;
    if(deg <= 0) return [0, 0];
    var r = deg * Math.PI / 180;
    return [(rng() * 2 - 1) * r, (rng() * 2 - 1) * r];
  }

  //Shared core for Line + Path: distribute instances along a polyline (array of {x,z}) at the
  //tool's `spacing` (world metres), with `jitter` nudging each off the line, per-instance scale
  //(objScale ± scaleVar) + tilt jitter, and — when alignPath is on — yawing each to face along
  //the path. Line passes a 2-point straight path; Path passes a densified curve (see _curvePoints).
  //Spacing carries across vertices so joints stay even.
  //
  //`opts` switches between LIVE drawing (default: Math.random, live palette, live tool values, random
  //instance ids) and DETERMINISTIC re-bake of a saved path (opts.rng seeded, opts.palette snapshot,
  //opts.params snapshot, opts.idPrefix → stable `pathId:i` ids tagged with opts.pathId).
  //A wall piece's LENGTH is its longer horizontal side (times its import scale and the
  //instance scale), and `turn` is the yaw that lays that side along the run: 0 when the long
  //side is the model's Z, a quarter turn when it is X. Rotation then only trims from there.
  function _wallFit(assetId, scale){
    var a = B.objects.getAsset(assetId);
    if(!a || !a.size) return { length: scale, turn: 0 };
    var s = ((a.config && a.config.scale) || 1) * scale, sx = a.size.x || 0, sz = a.size.z || 0;
    return sx > sz ? { length: sx * s, turn: -Math.PI / 2 } : { length: sz * s, turn: 0 };
  }
  //End to end (walls, fences). Pieces are laid by ARC LENGTH along the whole polyline, each one
  //spanning two points of the path whose straight distance is exactly its own length, so the
  //next piece starts where this one ends and a bend turns the wall instead of kinking it. A
  //piece faces along its chord. One size for the run: the Scale slider (× group scale), never
  //Scale Var or a palette entry's range. Pivot is taken as the piece's centre.
  function _wallRun(points, o){
    var tv = o.tv, rng = o.rng, snap = o.snap, out = [], seq = 0, CAP = 4000, i;
    var cum = [0];
    for(i = 1; i < points.length; i++) cum.push(cum[i - 1] + Math.hypot(points[i].x - points[i - 1].x, points[i].z - points[i - 1].z));
    var total = cum[cum.length - 1];
    function at(d){
      if(d <= 0) return points[0];
      if(d >= total) return points[points.length - 1];
      var k = 1; while(cum[k] < d) k++;
      var f = (d - cum[k - 1]) / ((cum[k] - cum[k - 1]) || 1);
      return { x: points[k - 1].x + (points[k].x - points[k - 1].x) * f, z: points[k - 1].z + (points[k].z - points[k - 1].z) * f };
    }
    var sc = ((typeof tv.objScale === 'number') ? tv.objScale / 100 : 1) * ((typeof tv.groupScale === 'number') ? tv.groupScale / 100 : 1);
    if(sc < 0.01) sc = 0.01;
    var d = 0;
    while(d < total - 1e-3 && out.length < CAP){
      var entry = snap ? _pickSnapshotEntry(snap, rng) : _liveLineEntry(o.fallback);
      if(!entry || !(entry.assetId || entry.set)) break;
      var fit = entry.set ? _setWallFit(entry.set, sc) : _wallFit(entry.assetId, sc), len = Math.max(0.05, fit.length), p0 = at(d), d2;
      if(Math.hypot(at(total).x - p0.x, at(total).z - p0.z) < len){
        //What is left is shorter than a piece: place it only if at least half fits.
        if(Math.hypot(at(total).x - p0.x, at(total).z - p0.z) < len * 0.5) break;
        d2 = total;
      } else {
        var lo = d, hi = Math.min(total, d + len * 2);
        for(i = 0; i < 16; i++){
          var mid = (lo + hi) / 2, pm = at(mid);
          if(Math.hypot(pm.x - p0.x, pm.z - p0.z) < len) lo = mid; else hi = mid;
        }
        d2 = (lo + hi) / 2;
      }
      var p1 = at(d2), cx = (p0.x + p1.x) / 2, cz = (p0.z + p1.z) / 2;
      d = d2 > d ? d2 : d + len;
      if(o.mask){ var mw = o.mask(cx, cz); if(mw <= 0 || rng() >= mw) continue; }
      var yaw = (o.alignPath ? Math.atan2(p1.x - p0.x, p1.z - p0.z) + fit.turn : 0) + o.rot0 + (o.rv > 0 ? (rng() * 2 - 1) * o.rv : 0);
      var ti = snap ? _tiltRng(tv, rng) : P._sampleTilt(tv);
      //Ground: Follow. Pitch each piece to the slope of the chord it spans. The piece's own axes are
      //turned by psi from the path, so the run direction in ITS frame is (-sin psi, cos psi); a
      //tilt about X lifts the +Z end (negative angle), about Z lifts the +X end (positive).
      if(o.follow && o.alignPath && !(o.rv > 0) && B.director && B.director.getHeightAt){
        var h0 = B.director.getHeightAt(p0.x, p0.z, NaN), h1 = B.director.getHeightAt(p1.x, p1.z, NaN);
        var run = Math.hypot(p1.x - p0.x, p1.z - p0.z);
        if(h0 === h0 && h1 === h1 && run > 1e-3){
          var alpha = Math.atan2(h1 - h0, run), psi = fit.turn + o.rot0;
          ti = [ti[0] - alpha * Math.cos(psi), ti[1] - alpha * Math.sin(psi)];
        }
      }
      if(entry.set && fit.off){
        //Put the footprint's middle (not the parts' mean) on the chord's midpoint.
        var fc = Math.cos(yaw), fs = Math.sin(yaw);
        cx -= fit.off.x * fc + fit.off.z * fs; cz -= -fit.off.x * fs + fit.off.z * fc;
      }
      _emitRunPiece(out, entry, cx, cz, sc, yaw, ti, o, seq++);
    }
    return out;
  }
  function _lineInstances(points, opts){
    opts = opts || {};
    var tv = opts.params || B.ui.toolValues || {};
    var rng = opts.rng || Math.random;
    var snap = opts.palette || null;                 //snapshot palette → deterministic species pick
    var fallback = P._activeAssetId(), out = [];
    if(!points || points.length < 2) return out;
    if(!snap && !fallback) return out;
    var spacing = Math.max(0.25, (typeof tv.spacing === 'number') ? tv.spacing : 8);   //world m
    var jit = (typeof tv.jitter === 'number') ? tv.jitter / 100 : 0;
    var alignPath = (tv.alignPath || 'Path') === 'Path';
    //Yaw spread about the base orientation (path direction when aligned, else 0). When rotVar
    //is unset keep the old feel: aligned = exact, free = fully random.
    var rvDeg = (typeof tv.rotVar === 'number') ? tv.rotVar : (alignPath ? 0 : 180);
    var rv = rvDeg * Math.PI / 180;
    //Fixed yaw added to every instance (the tool's Rotation slider): turns a model whose long
    //side is not its +Z onto the path, or sets a standing orientation for free placement.
    var rot0 = ((typeof tv.rotation === 'number') ? tv.rotation : 0) * Math.PI / 180;
    var mask = P._objectMaskSampler();                 //gate placement by the surface mask, if any
    if(tv.endToEnd) return _wallRun(points, { tv: tv, rng: rng, snap: snap, fallback: fallback, rot0: rot0, rv: rv,
      alignPath: alignPath, follow: !!tv.wallFollow, mask: mask, prefix: opts.idPrefix || null, pathId: opts.pathId });
    var prefix = opts.idPrefix || null, seq = 0;
    var carry = 0, CAP = 4000;
    for(var i = 0; i < points.length - 1 && out.length < CAP; i++){
      var a = points[i], b = points[i + 1];
      var dx = b.x - a.x, dz = b.z - a.z, segLen = Math.sqrt(dx * dx + dz * dz);
      if(segLen < 1e-3) continue;
      var ux = dx / segLen, uz = dz / segLen;          //along
      var px2 = -uz, pz2 = ux;                          //perpendicular
      var pathYaw = Math.atan2(ux, uz);                 //face along the path
      var t = carry;
      while(t <= segLen + 1e-6 && out.length < CAP){
        //Draw ORDER matters: a saved path re-bakes from its seed, so the
        //jitter → mask → entry → yaw → tilt → scale sequence must stay exactly as it was.
        var step = spacing, tAt = t, entry = null, sc = 0;
        var x = a.x + ux * tAt, z = a.z + uz * tAt;
        if(jit > 0){
          var off = (rng() * 2 - 1) * jit * spacing * 0.5;
          var alo = (rng() * 2 - 1) * jit * spacing * 0.3;
          x += px2 * off + ux * alo; z += pz2 * off + uz * alo;
        }
        if(mask){ var mw = mask(x, z); if(mw <= 0 || rng() >= mw){ t += step; continue; } }   //surface mask gate
        //Groups: a non-empty palette mixes species (group entries resolve to a random member per
        //instance); otherwise the single picked asset. Snapshot palette → deterministic.
        entry = snap ? _pickSnapshotEntry(snap, rng) : _liveLineEntry(fallback);
        if(!entry || !(entry.assetId || entry.set)){ t += step; continue; }
        var base = (alignPath ? pathYaw : 0) + rot0;
        var yaw = base + (rv > 0 ? (rng() * 2 - 1) * rv : 0);
        var ti = snap ? _tiltRng(tv, rng) : P._sampleTilt(tv);
        sc = snap ? _entryScaleRng(entry, tv, rng) : P._scatterScale(entry, tv);
        _emitRunPiece(out, entry, x, z, sc, yaw, ti, { prefix: prefix, pathId: opts.pathId }, seq++);
        t += step;
      }
      carry = t - segLen;                              //leftover distance into the next segment
    }
    return out;
  }

  //Densify a clicked Path into a smooth polyline via a Catmull-Rom spline through the points,
  //so Path lays objects along a CURVE rather than straight segments. Needs ≥3 points (else the
  //raw points are returned — a 2-point path is just a straight line). Resolution ≈ 2 m, capped.
  function _curvePoints(pts){
    if(!pts || pts.length < 3 || !window.THREE || !THREE.CatmullRomCurve3) return pts || [];
    //Interpolate in 3D so control-point y (default 0) is carried through — a path is a real vector,
    //not glued to the surface. Object placement still drops to the ground; y is the editable seam.
    var v = pts.map(function(p){ return new THREE.Vector3(p.x, p.y || 0, p.z); });
    var curve = new THREE.CatmullRomCurve3(v, false, 'catmullrom', 0.5);
    var len = curve.getLength();
    var steps = Math.max(2, Math.min(800, Math.ceil(len / 2)));
    return curve.getPoints(steps).map(function(q){ return { x: q.x, y: q.y, z: q.z }; });
  }

  //--- editable vector paths --------------------------------------------------
  //Line/Path are stored as re-editable VECTORS: a `path` op carries the control points + a snapshot
  //of the distribution params/palette + a seed, plus the baked instances. Editing a control point
  //re-bakes deterministically (same seed) so only positions shift. The Selection toolset will drive
  //the editing later (B._editPath); for now paths commit on draw and the seam is console-callable.

  //Snapshot the active layer palette into a self-contained, group-expanded form so re-baking a path
  //doesn't drift if the live palette changes. Empty palette → the single active asset.
  function _snapshotObjectPalette(){
    var pal = (B._activeObjectPalette ? B._activeObjectPalette() : []) || [], out = [];
    for(var i = 0; i < pal.length; i++){
      var e = pal[i], w = (e.weight != null) ? e.weight : 1;
      if(e.assetId) out.push({ assetIds: [e.assetId], weight: w, scaleMin: e.scaleMin, scaleMax: e.scaleMax });
      else if(e.groupId && B.objectGroups){
        var g = B.objectGroups.getGroup(e.groupId), ids = (g && g.assetIds) ? g.assetIds.slice() : [];
        if(ids.length) out.push({ assetIds: ids, weight: w, scaleMin: e.scaleMin, scaleMax: e.scaleMax });
      }
      //A saved linked object: COPY its parts in, so this run re-bakes the same stamps even after
      //the library entry is edited or deleted (stamps, not live references).
      else if(e.setId && B.linkedSets){
        var ls = B.linkedSets.getSet(e.setId);
        if(ls && ls.parts && ls.parts.length){
          out.push({ set: { id: ls.id, name: ls.name, parts: JSON.parse(JSON.stringify(ls.parts)) },
                     weight: w, scaleMin: e.scaleMin, scaleMax: e.scaleMax });
        }
      }
    }
    if(!out.length){ var aid = P._activeAssetId(); if(aid) out.push({ assetIds: [aid] }); }
    return out;
  }
  //Snapshot the distribution-relevant tool values (so re-bake is independent of live tool state).
  function _snapshotPathParams(){
    var tv = B.ui.toolValues || {};
    return { spacing: tv.spacing, jitter: tv.jitter, alignPath: tv.alignPath, rotVar: tv.rotVar,
             rotation: tv.rotation, endToEnd: tv.endToEnd, wallFollow: tv.wallFollow, tilt: tv.tilt, objScale: tv.objScale, scaleVar: tv.scaleVar, groupScale: tv.groupScale };
  }
  //Deterministically (re)bake a path's instances from its def. `curve:'curve'` densifies via
  //Catmull-Rom; `'line'` keeps the raw (straight) control points. Instances are tagged + stable-id'd.
  function _buildPathInstances(def){
    var pts = (def.curve === 'curve') ? _curvePoints(def.points) : def.points;
    return _lineInstances(pts, { rng: _mulberry32(def.seed || 1), palette: def.palette || [],
      params: def.params || {}, idPrefix: def.pathId + ':', pathId: def.pathId });
  }
  B._rebakePath = _buildPathInstances;   //layer-bridge B._editPath re-bakes through this
  //Commit a freshly drawn Line/Path: snapshot params+palette+seed, bake, and file a `path` op.
  function _commitPath(points, curve, toolId){
    if(!points || points.length < 2 || !B._placePath) return;
    var def = {
      pathId: 'path-' + (B._pathSeq = (B._pathSeq || 0) + 1) + '-' + ((Math.random() * 1e6) | 0),
      points: points.map(function(p){ return { x: p.x, y: p.y || 0, z: p.z, sink: p.sink }; }),   //y default 0 — not surface-locked
      curve: curve, seed: (Math.random() * 2147483647) | 0,
      params: _snapshotPathParams(), palette: _snapshotObjectPalette()
    };
    def.instances = _buildPathInstances(def);
    if(def.instances.length) B._placePath(def, toolId);
  }

  //--- routes (Paths chunk) -----------------------------------------------------
  //The road tool's params, snapshotted onto the route def (re-solve/re-carve on a node
  //edit reuses these, independent of live tool state). Height sliders are cm → metres.
  function _routeParams(){
    var tv = B.ui.toolValues || {};
    var tool = B.ui.toolId;
    //Surface mode gates WHICH pickers apply: a Texture route carries no kit, a Mesh route
    //no ribbon material (the fromRoutes texture-layer sync prunes accordingly), Both keeps
    //both — dirt blend under bricks.
    var mode = tv.surfaceMode || (tool === 'autoBridge' ? 'Mesh' : 'Texture');
    var out = {
      widthM:      (typeof tv.pathWidth === 'number') ? tv.pathWidth : 3,
      maxGradePct: (typeof tv.pathGrade === 'number') ? tv.pathGrade : 8,
      //SIGNED, in cm on the slider: negative sinks the finished surface into its bed (a
      //dirt path worn into a hollow), positive crowns it above grade (a road or sidewalk,
      //which also gets a kerb face on the strip). Routes drawn before this was signed carry
      //carveDepthM instead; PathSolve._params migrates those to -carveDepthM, so nothing
      //here needs to know about them.
      surfaceOffsetM: (typeof tv.surfaceOffset === 'number') ? tv.surfaceOffset / 100 : -0.08,
      cutBias:     (typeof tv.cutBias === 'number') ? tv.cutBias / 100 : 0.75,
      featherM:    (typeof tv.pathBlend === 'number') ? tv.pathBlend : 2,
      blendM:      (typeof tv.pathBlend === 'number') ? tv.pathBlend : 2,
      //The earthworks bank, separate from the paint blend above: a wide embankment should
      //not drag the painted ribbon out with it. Null = fall back to featherM (old routes).
      shoulderM:   (typeof tv.pathShoulder === 'number' && tv.pathShoulder > 0) ? tv.pathShoulder : null,
      //How far the road peters out into the terrain at each end instead of stopping dead.
      endFadeM:    (typeof tv.endFade === 'number') ? tv.endFade : 3,
      surface:     mode.toLowerCase(),
      materialId:  mode === 'Mesh' ? null : (tv.pathMaterial || null),
      kitId:       mode === 'Texture' ? null : (tv.kit || null),
      uvRot:       ({ '90°': 90, '180°': 180, '270°': 270 })[tv.texRot] || 0,
      //Texture as a raised strip mesh or as paint only (RouteMeshBuilder.stripFor). Unset =
      //the mode's default: Both paints, Texture strips.
      textureAs:   tv.texAs === 'Paint' ? 'paint' : (tv.texAs === 'Strip' ? 'strip' : null),
      sinkM:       (typeof tv.pathSink === 'number') ? tv.pathSink / 100 : 0.04,
      stepRiseM:   (typeof tv.stepRise === 'number') ? tv.stepRise / 100 : 0.17,
      maxDeckM:    (typeof tv.maxDeck === 'number') ? tv.maxDeck : 120,
      //Auto-states are opt-in per state; the solver's own defaults match (bridges off,
      //stairs on). A route with bridges ON still only bridges if it has deck geometry —
      //that gate lives in _ensureRouteSolve, where the kit is resolvable.
      autoBridge:  tv.autoBridge === 'Auto',
      autoStairs:  tv.autoStairs !== 'Off',
      gapM:        (typeof tv.gap === 'number') ? tv.gap : 0,
      pierSpacingM: (typeof tv.pierSpacing === 'number') ? tv.pierSpacing : 12,
      //The Stairs and Bridge tools draw the same route as Road / Trail, made into ONE span of
      //that state end to end (PathSolve forceState). The grade limit is off for both: stairs
      //take the slope as it is, and a deck chords from bank to bank whatever lies between.
      forceState:  tool === 'stairs' ? 'stairs' : (tool === 'autoBridge' ? 'bridge' : null)
    };
    if(out.forceState){
      out.maxGradePct = 0;
      out.autoStairs = false;
      out.autoBridge = false;
    }
    return out;
  }
  //Resolve a kit id into PathSolve.layoutKit's per-STATE shape ({surface, stairs, bridge},
  //each {repeat, start?, end?}): concrete piece lengths from each asset's bounds (kit
  //convention: length along local +Z — yaw-to-tangent lines pieces up). Stair bits lay
  //one per tread (stretched); bridge bits stretch to their span, start/end = abutments.
  function _kitForBake(kitId){
    var kit = (kitId && B.pathKits) ? B.pathKits.getKit(kitId) : null;
    if(!kit) return null;
    var out = {}, any = false;
    for(var i = 0; i < kit.pieces.length; i++){
      var p = kit.pieces[i], asset = B.objects.getAsset(p.assetId);
      if(!asset) continue;
      var st = p.state || 'surface';
      //× the asset's own scale: RouteMeshBuilder draws each piece scaled, so a piece laid at
      //its UNSCALED length overlapped (scale > 1) or left gaps (scale < 1) along the route.
      var sc = (asset.config && asset.config.scale) || 1;
      var lenM = ((asset.size && asset.size.z > 0.05) ? asset.size.z
               : (asset.size ? Math.max(0.5, asset.size.x || 0.5) : 1)) * sc;
      var entry = { key: p.assetId, lenM: lenM, weight: (p.weight != null ? p.weight : 1) };
      var slot = out[st] || (out[st] = { repeat: [] });
      if(p.role === 'start' && !slot.start) slot.start = entry;
      else if(p.role === 'end' && !slot.end) slot.end = entry;
      else if(p.role === 'pier'){ if(!slot.pier) slot.pier = entry; }
      else slot.repeat.push(entry);
      any = true;
    }
    if(any) out.gapM = kit.gapM || 0;
    return any ? out : null;
  }
  //Does this kit carry pieces for a given state? The bridge gate uses it: a route with no
  //deck bits must never classify a bridge span, because the "deck" would be nothing but
  //the texture strip riding the chord — a painted ribbon hanging in the air with its
  //skirt showing, which is what greenfield's road looked like. The UI reads it too, to
  //explain why Bridges: Auto isn't doing anything.
  B.kitHasState = function(kitId, state){
    var kit = _kitForBake(kitId);
    if(!kit) return false;
    var slot = kit[state || 'surface'];
    return !!(slot && ((slot.repeat && slot.repeat.length) || slot.start || slot.end));
  };
  //Deterministic kit walk for one route → [{assetId, s}] placements. RouteMeshBuilder
  //BENDS each piece's geometry along the roadbed from these (rigid instances chorded
  //every curve and gapped every joint — see the builder header), so routes no longer
  //bake instance lists into their ops at all; the builder re-derives placements from
  //the def + solve, deterministic via the stored seed.
  B._routePlacements = function(def, solveEntry){
    if(!solveEntry || !solveEntry.solve) return null;
    var kit = _kitForBake(def.params && def.params.kitId);
    if(!kit) return null;
    var PS = ALand.runtime.terrain && ALand.runtime.terrain.PathSolve;
    if(!PS) return null;
    var gap = (def.params && typeof def.params.gapM === 'number') ? def.params.gapM : kit.gapM;
    var places = PS.layoutKit(solveEntry.solve, kit, { gapM: gap, rand: _mulberry32(def.seed || 1) });
    var out = [];
    for(var i = 0; i < places.length; i++){
      var pl = places[i], rec = { assetId: pl.key, s: pl.s, scaleZ: pl.scaleZ };
      if(pl.pier){ rec.pier = true; rec.topY = pl.topY; rec.baseY = pl.baseY; }
      out.push(rec);
    }
    return out.length ? out : null;
  };
  //Commit a freshly drawn route: def + solve + spans + kit instances, then layer-bridge
  //files the whole thing (path op + grouped carve op + ribbon texture layer).
  function _commitRoute(points, closed){
    if(!points || points.length < 2 || !B._commitRouteAll || !B._ensureRouteSolve) return;
    var params = _routeParams();
    //A flight of stairs or a bridge runs from one end to another: it is never a loop.
    if(params.forceState) closed = false;
    var def = {
      pathId: 'route-' + (B._routeSeq = (B._routeSeq || 0) + 1) + '-' + ((Math.random() * 1e6) | 0),
      points: points.map(function(p){ return { x: p.x, y: p.y || 0, z: p.z, sink: p.sink }; }),
      curve: 'curve', seed: (Math.random() * 2147483647) | 0,
      //A ring, not a line: closed by clicking back on its own first point — or simply by
      //ending where it started, which is the same thing drawn less precisely.
      closed: !params.forceState && (!!closed || P._shouldClose(points, params)) && points.length >= 3,
      params: params
    };
    //A loop has no free ends to join to anything, so it records no joins.
    def.joins = def.closed ? null : P._computeRouteJoins(def.points, null);
    var e = B._ensureRouteSolve(def);
    if(!e){ console.warn('[a-faraway-land editor] route: solve failed (terrain not ready / degenerate line?)'); return; }
    def.spans = e.solve.spans;
    def.instances = [];   //surfaces render via RouteMeshBuilder (bent), never as rigid instances
    B._commitRouteAll(def, e, B.ui.toolId || 'road');
  }
  //Nearest route control point within grab range of a world hit (the node-drag pick).
  function _pickRouteNode(wx, wz){
    var defs = B.routeDefs ? B.routeDefs() : {}, best = null;
    for(var k in defs){
      if(!defs.hasOwnProperty(k)) continue;
      var def = defs[k], pts = def.points || [];
      var reach = Math.max(3, ((def.params && def.params.widthM) || 3) * 0.75);
      for(var i = 0; i < pts.length; i++){
        var dx = pts[i].x - wx, dz = pts[i].z - wz;
        var d2 = dx * dx + dz * dz;
        if(d2 < reach * reach && (!best || d2 < best.d2)){
          best = { pathId: k, nodeIndex: i, d2: d2,
                   points: pts.map(function(p){ return { x: p.x, y: p.y || 0, z: p.z, sink: p.sink }; }) };
        }
      }
    }
    return best;
  }
})();
