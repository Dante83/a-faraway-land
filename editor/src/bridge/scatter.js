//bridge/scatter.js — Scatter brush, fills, hover ghosts and scale-reference markers.
//
//One of the editor/src/bridge/*.js parts (load order: editor/index.html). Names shared between
//parts go through the private namespace P (= ALandEditor._bridge); see bridge/core.js.

window.ALandEditor = window.ALandEditor || {};

(function(){
  var B = window.ALandEditor;
  var P = B._bridge = B._bridge || {};

  //Used by other bridge parts, which reach them as P.<name> (see bridge/core.js).
  P._eraseShape = _eraseShape;
  P._newScatterSession = _newScatterSession;
  P._objectHoverGhost = _objectHoverGhost;
  P._objectMaskSampler = _objectMaskSampler;
  P._pickScatterEntry = _pickScatterEntry;
  P._placeScaleRef = _placeScaleRef;
  P._resolveEntryAsset = _resolveEntryAsset;
  P._scatterDab = _scatterDab;
  P._scatterScale = _scatterScale;
  P._startScatterFill = _startScatterFill;
  P._stopScatterFill = _stopScatterFill;
  P._wantsHoverGhost = _wantsHoverGhost;

  //--- scatter brush ----------------------------------------------------------
  //Scatter paints a blue-noise field of instances under the brush: each drag dab darts random
  //points in its disk, keeping any that clear a density-derived min-spacing from already-placed
  //points (a spatial-grid lookup keeps that O(1)). Each kept point draws a weighted asset from
  //the layer palette (or the single active asset), with per-instance scale/yaw/tilt jitter. The
  //whole stroke accumulates, previews as red ghosts, and commits as ONE 'scatter' place op.
  //Spacing comes from the ASSET's footprint, not the brush radius: a wider brush should cover
  //more ground per dab, not spread the same grass further apart. An explicit Spacing slider
  //overrides the derived value when the user has touched it.
  //
  //The footprint is the widest horizontal extent of the palette's assets at their import scale,
  //so a mixed palette spaces for its biggest member rather than interleaving oaks with moss.
  function _scatterFootprintM(){
    var pal = B._activeObjectPalette ? B._activeObjectPalette() : [];
    var ids = [], i;
    for(i = 0; i < (pal || []).length; i++){
      var en = pal[i];
      if(en && en.assetId) ids.push(en.assetId);
      else if(en && en.groupId && B.objectGroups){
        var g = B.objectGroups.getGroup(en.groupId);
        if(g && g.assetIds) ids = ids.concat(g.assetIds);
      }
    }
    if(!ids.length){ var aid = P._activeAssetId(); if(aid) ids.push(aid); }
    var widest = 0;
    for(i = 0; i < ids.length; i++){
      var a = B.objects.getAsset(ids[i]);
      if(!a || !a.size) continue;
      var s = (a.config && a.config.scale) || 1;
      var w = Math.max(a.size.x || 0, a.size.z || 0) * s;
      if(w > widest) widest = w;
    }
    return widest > 0 ? widest : 1;
  }

  function _scatterParams(){
    var tv = B.ui.toolValues || {};
    var OS = ALand.runtime.layers.ObjectScatter;
    var radius = B.paramMap.radius(tv);
    var density = (typeof tv.density === 'number') ? tv.density : 45;   //0..100
    //spacingCm is the explicit override (centimetres — the slider is integer-only and grass wants
    //sub-metre spacing); 0 means "derive it from the asset footprint and Density".
    var minSpacing = (typeof tv.spacingCm === 'number' && tv.spacingCm > 0)
      ? tv.spacingCm / 100
      : OS.spacingFor(_scatterFootprintM(), density);
    return { radius: radius, minSpacing: minSpacing };
  }

  //Every instance already on the ground near the stroke, as bare {x,z} — the seed that makes
  //scatter SATURATE instead of stacking a second layer over the first. Read from the folded
  //instance lists of the visible objects layers (the same source the renderer draws).
  function _existingScatterPoints(cx, cz, reach){
    var out = [];
    var stack = B.layers && B.layers._stack;
    if(!stack || !stack.layers) return out;
    var r2 = reach * reach;
    for(var i = 0; i < stack.layers.length; i++){
      var l = stack.layers[i];
      if(l.kind !== 'objects' || l.visible === false || !l.objects) continue;
      var insts = l.objects.instances || [];
      for(var j = 0; j < insts.length; j++){
        var it = insts[j];
        if(!it) continue;
        var dx = it.x - cx, dz = it.z - cz;
        if(dx * dx + dz * dz <= r2) out.push([it.x, it.z]);
      }
    }
    return out;
  }
  //Weighted pick from the active layer palette, else the single active asset. Returns an entry
  //{assetId, scaleMin?, scaleMax?} or null.
  //`allowSets`: only Line/Path stamp saved linked objects ({setId}); Scatter's packing reasons
  //about one footprint per instance, so for it those entries are simply not in the palette.
  function _pickScatterEntry(allowSets){
    var pal = B._activeObjectPalette ? B._activeObjectPalette() : [];
    if(!allowSets && pal) pal = pal.filter(function(e){ return !e.setId; });
    if(pal && pal.length){
      var total = 0, i; for(i = 0; i < pal.length; i++) total += (pal[i].weight || 0);
      if(total <= 0) return pal[0];
      var r = Math.random() * total, acc = 0;
      for(i = 0; i < pal.length; i++){ acc += (pal[i].weight || 0); if(r <= acc) return pal[i]; }
      return pal[pal.length - 1];
    }
    var aid = P._activeAssetId();
    return aid ? { assetId: aid } : null;
  }
  //Resolve a palette entry to a concrete asset for ONE drawn instance. A group entry
  //({groupId,...}) picks a uniform-random member (skipping ids that no longer resolve), carrying
  //the entry's scale range; an asset entry passes through. Per-instance resolution means a single
  //group entry mixes species across a stroke. Returns null when nothing resolvable.
  function _resolveEntryAsset(entry){
    if(!entry) return null;
    if(entry.assetId) return entry;
    if(entry.groupId && B.objectGroups){
      var g = B.objectGroups.getGroup(entry.groupId);
      var ids = (g && g.assetIds) ? g.assetIds.filter(function(id){ return B.objects.getAsset(id); }) : [];
      if(!ids.length) return null;
      var aid = ids[(Math.random() * ids.length) | 0];
      return { assetId: aid, scaleMin: entry.scaleMin, scaleMax: entry.scaleMax };
    }
    return null;
  }
  function _scatterScale(entry, tv){
    var g = (typeof tv.groupScale === 'number') ? tv.groupScale / 100 : 1;   //whole-mix multiplier
    //Line/Path carry a Scale slider (objScale); treat it as a master multiplier over a palette
    //entry's own variance range. Scatter has no objScale field → base 1 (palette scale is absolute).
    var base = (typeof tv.objScale === 'number') ? tv.objScale / 100 : 1;
    //A palette entry's own range (the 0.85–1.15 it is born with, not editable anywhere) only
    //applies while the tool has no Scale Var of its own; once the slider has been set it rules.
    if(entry && entry.scaleMin != null && entry.scaleMax != null && typeof tv.scaleVar !== 'number') return base * g * (entry.scaleMin + Math.random() * (entry.scaleMax - entry.scaleMin));
    return g * P._sampleScale(tv);   //_sampleScale already folds in objScale ± scaleVar
  }
  //Build a per-point mask gate for the active objects layer, or null when no mask is set. The
  //returned fn(x,z) → 0..1 reads the surface under (x,z) (height/slope/aspect/curvature/insolation/wind); callers
  //gate placement by `random() < weight`, so a feathered mask thins density at its edges.
  //Linked library masks (layer + folder maskRefs) and folders' procedural masks multiply in.
  function _objectMaskSampler(){
    var spec = B._activeObjectMask ? B._activeObjectMask() : null;
    var gates = B._activeObjectGates ? B._activeObjectGates() : { refs: [], procs: [] };
    var LM = ALand.runtime.layers && ALand.runtime.layers.LayerMask;
    var procs = (spec ? [spec] : []).concat(gates.procs), refs = gates.refs;
    if((!procs.length && !refs.length) || !LM || !LM.weightAtPoint || !B.director) return null;
    var d = B.director, vr = ALand.core.heightEncoding(d.mapJson);
    var opts = { vr0: vr[0], vRange: (vr[1] - vr[0]) || 1, epsilon: 2.0,
                 seaLevelM: (B._seaLevelM ? B._seaLevelM() : null) };   //shoreline/water masks
    var gh = function(px, pz){ return d.getHeightAt(px, pz); };
    var pt = { getHeight: gh, opts: opts };   //live mask steps read the ground at the point
    return function(x, z){
      var w = 1, i;
      for(i = 0; i < refs.length && w > 0; i++) w *= B.masks ? B.masks.refWeightAt(refs[i], x, z, pt) : 1;
      for(i = 0; i < procs.length && w > 0; i++) w *= LM.weightAtPoint(procs[i], gh, x, z, opts);
      return w;
    };
  }

  //Binary brush-shape test (imported tip or round↔square metric) relative to a dab centre — so
  //Scatter respects the chosen brush footprint instead of always darting a plain disk.
  function _shapeContains(shape, dx, dz, radius){
    if(!shape) return true;
    if(shape.tip && shape.tip.weight) return shape.tip.weight(dx, dz, radius) > 0.15;
    return ALand.runtime.tools.shapeNd(dx / radius, dz / radius, shape.squareness || 0) < 1;
  }
  //Open a scatter stroke. The packing itself is ObjectScatter's (pure, tested); this wires the
  //brush footprint and the layer's procedural mask in as its accept() test, and seeds it with the
  //instances already on the ground so the stroke fills gaps rather than stacking on them.
  function _newScatterSession(hit){
    var OS = ALand.runtime.layers.ObjectScatter;
    var tv = B.ui.toolValues || {};
    var sp = _scatterParams();
    var shape = _eraseShape(), mask = _objectMaskSampler();
    var center = null;   //the dab centre the accept() test is relative to, set per dab
    var sess = OS.newSession({
      minSpacing: sp.minSpacing,
      accept: function(x, z){
        if(shape && center && !_shapeContains(shape, x - center.x, z - center.z, sp.radius)) return false;
        //A feathered mask thins density at its edge rather than cutting it off square.
        if(mask){ var mw = mask(x, z); if(mw <= 0 || Math.random() >= mw) return false; }
        return true;
      }
    });
    sess.instances = [];
    sess.radius = sp.radius;
    sess._setCenter = function(x, z){ center = { x: x, z: z }; };
    //"Stroke only" is the old behaviour, kept for deliberately interleaving two species.
    if(tv.avoid !== 'Stroke only'){
      //Reach covers the whole stroke's likely span, so the seed survives a long drag without
      //re-querying: brush radius plus a generous margin, clamped so a huge brush stays sane.
      OS.seed(sess, _existingScatterPoints(hit.worldX, hit.worldZ, Math.min(500, sp.radius * 6 + 50)));
    }
    return sess;
  }

  //One dab: ask the kernel for points, dress each one as an instance (weighted asset draw,
  //scale/yaw/tilt jitter). Returns how many landed — zero means saturated, which is what stops
  //the hold-to-fill timer.
  //Returns the instances THIS dab created (empty = saturated, which is what stops the fill timer).
  //The caller previews only these, never the whole accumulated stroke — see
  //ObjectInstancer.appendPreviewInstances for why that difference is the whole cost of the brush.
  function _scatterDab(sess, hit){
    var OS = ALand.runtime.layers.ObjectScatter;
    var tv = B.ui.toolValues || {};
    var rotVar = (typeof tv.rotVar === 'number') ? tv.rotVar : 360;   //degrees of yaw spread
    sess._setCenter(hit.worldX, hit.worldZ);
    var pts = OS.dab(sess, hit.worldX, hit.worldZ, { radius: sess.radius });
    var made = [];
    for(var i = 0; i < pts.length; i++){
      var entry = _resolveEntryAsset(_pickScatterEntry());
      if(!entry || !entry.assetId) continue;
      var ti = P._sampleTilt(tv);
      var yaw = (rotVar > 0) ? (Math.random() * 2 - 1) * (rotVar * Math.PI / 180) : 0;
      var made1 = P._newInstance(entry.assetId, pts[i].x, pts[i].z, _scatterScale(entry, tv), yaw, false, ti[0], ti[1]);
      sess.instances.push(made1);
      made.push(made1);
    }
    return made;
  }

  //HOLD TO FILL. A pointer that stops moving stops emitting events, so without a timer the brush
  //goes dead the moment you hold it over a clearing you wanted to thicken. The timer re-dabs at
  //the last hit until a whole dab comes back empty — i.e. until that spot is saturated — so
  //"paint a long stretch of grass" is a slow drag rather than a scrubbing motion.
  var _fillTimer = null, _fillHit = null;
  function _stopScatterFill(){
    if(_fillTimer){ clearInterval(_fillTimer); _fillTimer = null; }
    _fillHit = null;
  }
  function _startScatterFill(sess, hit){
    _stopScatterFill();
    var tv = B.ui.toolValues || {};
    if(tv.fillMode === 'Sprinkle') return;
    _fillHit = hit;
    _fillTimer = setInterval(function(){
      if(!sess || !_fillHit){ _stopScatterFill(); return; }
      var made = _scatterDab(sess, _fillHit);
      if(!made.length){ _stopScatterFill(); return; }
      if(B._previewObjectsAppend) B._previewObjectsAppend(made);
    }, 60);
  }

  //Single translucent-red ghost of the active asset at the hover point, so you see WHAT you're
  //about to place before clicking. Deterministic (no random jitter) — base scale, fixed yaw.
  function _objectHoverGhost(hit){
    //Line/Path are palette-driven (no asset picker) — ghost the first palette member so the
    //preview matches what drops; Place uses its own picked asset. Empty palette → fall back.
    var tv0 = B.ui.toolValues || {};
    var lset = P._activeLinkedSet && P._activeLinkedSet();
    if(lset && B._stampLinkedSet){
      //A saved linked object ghosts as ALL its parts, at the base Rotation and Scale.
      var ghost = B._stampLinkedSet(lset.id, hit.worldX, hit.worldZ, P._placeYaw(tv0, false), P._stampScale(tv0, false));
      if(ghost.length && B._previewObjects) B._previewObjects(ghost);
      else if(B._clearObjectPreview) B._clearObjectPreview();
      return;
    }
    var assetId = P._activeAssetId();
    if(B.ui.toolId === 'line' || B.ui.toolId === 'path'){
      var pal = B._activeObjectPalette ? B._activeObjectPalette() : [];
      if(pal && pal.length && pal[0].setId && B.linkedSets && B._stampParts){
        //A saved linked object first in the palette ghosts whole, as one piece of the run.
        var ls = B.linkedSets.getSet(pal[0].setId);
        var sg = ls ? B._stampParts(ls.parts, hit.worldX, hit.worldZ, P._placeYaw(tv0, false), P._stampScale(tv0, false), null) : [];
        if(sg.length && B._previewObjects) B._previewObjects(sg);
        else if(B._clearObjectPreview) B._clearObjectPreview();
        return;
      }
      if(pal && pal.length) assetId = pal[0].assetId;
    }
    if(!assetId){ if(B._clearObjectPreview) B._clearObjectPreview(); return; }
    var tv = B.ui.toolValues || {};
    //Place/Line/Path all carry an objScale — preview at that size, not full size.
    var scale = (typeof tv.objScale === 'number') ? tv.objScale / 100 : 1;
    if(scale < 0.01) scale = 0.01;
    //Place shows its Rotation; Line/Path show it too (their per-run path yaw is added on drop).
    var inst = P._newInstance(assetId, hit.worldX, hit.worldZ, scale, P._placeYaw(tv, false), B.ui.toolId === 'place' && tv.alignNorm === 'Normal');
    if(B._previewObjects) B._previewObjects([inst]);
  }
  //Object placement tools that want a hover ghost (Erase/Scale Marker don't).
  function _wantsHoverGhost(){ return B.ui.mode === 'objects' && (B.ui.toolId === 'place' || B.ui.toolId === 'line' || B.ui.toolId === 'path'); }

  //The Erase brush's SHAPE (binary): an imported tip, or the procedural round↔square metric.
  //Constant for a drag — captured once at pointer-down. Mirrors the brush picker the cursor draws.
  function _eraseShape(){
    var tv = B.ui.toolValues || {};
    return { squareness: (typeof tv.square === 'number') ? tv.square / 100 : 0, tip: P._selectedTip() };
  }

  //Transient scale-reference gizmo: a translucent box of real-world dimensions (the Scale
  //Marker tool's height/width/depth, in cm) resting on the terrain, to judge object size
  //against. Editor overlay only — never an instance, never in the op log. Each click LEAVES a
  //marker (they accumulate so you can drop a human + tree + box to compare); they persist across
  //tool, mode AND layer changes, and are removed only by the "Clear markers" button.
  function _clearScaleRef(){
    if(B._scaleRefs){ for(var i = 0; i < B._scaleRefs.length; i++){ var g = B._scaleRefs[i]; if(g.parent) g.parent.remove(g); if(ALand.runtime.disposeSceneGPU) ALand.runtime.disposeSceneGPU(g); } }
    B._scaleRefs = [];
  }
  B.clearScaleRef = _clearScaleRef;
  function _labelSprite(text){
    var cv = document.createElement('canvas'); cv.width = 256; cv.height = 64;
    var g = cv.getContext('2d');
    g.fillStyle = 'rgba(10,14,18,0.78)'; g.fillRect(0, 0, 256, 64);
    g.fillStyle = '#33ddaa'; g.font = 'bold 34px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText(text, 128, 34);
    var tex = new THREE.CanvasTexture(cv);
    var spr = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false }));
    spr.renderOrder = 1001;
    return spr;
  }
  //Add a geometry to the gizmo group as a translucent fill + bright wireframe (shared look).
  function _addRefShapeGeo(grp, geo){
    var fill = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: 0x33ddaa, transparent: true, opacity: 0.16, depthTest: false, depthWrite: false }));
    fill.renderOrder = 996; fill.frustumCulled = false;
    var edges = new THREE.LineSegments(new THREE.EdgesGeometry(geo), new THREE.LineBasicMaterial({ color: 0x33ddaa, transparent: true, opacity: 0.95, depthTest: false }));
    edges.renderOrder = 997; edges.frustumCulled = false;
    grp.add(fill); grp.add(edges);
  }
  function _placeScaleRef(hit){
    if(!B.director || !B.director.parentObject3D || !window.THREE) return;
    var tv = B.ui.toolValues || {};
    var shape = tv.refShape || 'Human';
    var w = ((typeof tv.width  === 'number') ? tv.width  : (shape === 'Tree' ? 500 : shape === 'Box' ? 100 : 50)) / 100;   //cm → m
    var h = ((typeof tv.height === 'number') ? tv.height : (shape === 'Tree' ? 800 : shape === 'Box' ? 100 : 180)) / 100;
    var d = ((typeof tv.depth  === 'number') ? tv.depth  : (shape === 'Tree' ? 500 : shape === 'Box' ? 100 : 30)) / 100;
    var grp = new THREE.Group();
    grp.frustumCulled = false;
    if(shape === 'Human'){
      //A capsule that totals h tall and w wide (radius w/2, cylinder length h−w).
      var r = Math.max(0.05, w / 2), len = Math.max(0.01, h - 2 * r);
      var cap = new THREE.CapsuleGeometry(r, len, 6, 12); cap.translate(0, h / 2, 0);
      _addRefShapeGeo(grp, cap);
    } else if(shape === 'Tree'){
      //Trunk (lower ~30%) + conical canopy (upper ~70%).
      var trunkH = h * 0.3, canopyH = h - trunkH, tr = Math.max(0.05, w * 0.12);
      var trunk = new THREE.CylinderGeometry(tr, tr, trunkH, 10); trunk.translate(0, trunkH / 2, 0);
      var canopy = new THREE.ConeGeometry(w / 2, canopyH, 12); canopy.translate(0, trunkH + canopyH / 2, 0);
      _addRefShapeGeo(grp, trunk); _addRefShapeGeo(grp, canopy);
    } else {
      var box = new THREE.BoxGeometry(w, h, d); box.translate(0, h / 2, 0);   //base at y=0
      _addRefShapeGeo(grp, box);
    }
    if((tv.showLabel || 'Floating') !== 'Off'){
      var spr = _labelSprite(shape + ' · ' + Math.round(h * 100) + ' cm');
      spr.scale.set(Math.max(1.5, w * 2.2), Math.max(0.4, w * 0.55), 1);
      spr.position.set(0, h + Math.max(0.6, h * 0.1), 0);
      grp.add(spr);
    }
    grp.position.set(hit.worldX, B.director.getHeightAt(hit.worldX, hit.worldZ), hit.worldZ);
    B.director.parentObject3D.add(grp);
    (B._scaleRefs = B._scaleRefs || []).push(grp);   //leave it — markers accumulate
  }
})();
