//bridge/selection.js — Pixel-region selection, selection transform tools, object selection, copy / cut / paste.
//
//One of the editor/src/bridge/*.js parts (load order: editor/index.html). Names shared between
//parts go through the private namespace P (= ALandEditor._bridge); see bridge/core.js.

window.ALandEditor = window.ALandEditor || {};

(function(){
  var B = window.ALandEditor;
  var P = B._bridge = B._bridge || {};

  //Used by other bridge parts, which reach them as P.<name> (see bridge/core.js).
  P._commitSelectionShape = _commitSelectionShape;
  P._deltaPayload = _deltaPayload;
  P._isObjSelectTool = _isObjSelectTool;
  P._isSelectionTool = _isSelectionTool;
  P._isTransformTool = _isTransformTool;
  P._lassoShape = _lassoShape;
  P._objCombineOp = _objCombineOp;
  P._objSelectionAbsolute = _objSelectionAbsolute;
  P._pickObjectId = _pickObjectId;
  P._recenterObjPivot = _recenterObjPivot;
  P._rectShape = _rectShape;
  P._selSnap = _selSnap;
  P._setObjSelection = _setObjSelection;
  P._toolHandle = _toolHandle;
  P._transformSelection = _transformSelection;
  P._updateObjSelOverlay = _updateObjSelOverlay;
  P._updateSelectionOverlay = _updateSelectionOverlay;

  //--- selection (geom/paint pixel-region) ------------------------------------
  //Marquee/Lasso author a SELECTION: a stack of world-space shapes (SelectionMask)
  //that gates where subsequent brushes may touch — and later drives the floating
  //transform. Selection is editor-session state (not saved to layers.json); painting
  //THROUGH it embeds the descriptor in the coverage op so the clip survives recompute.
  var SELECTION_TOOLS = { marquee: 1, lasso: 1, move: 1, rotate: 1, scale: 1, duplicate: 1 };
  function _isSelectionTool(){ return (B.ui.mode === 'geom' || B.ui.mode === 'paint') && !!SELECTION_TOOLS[B.ui.toolId]; }

  //Active selection descriptor (consumed by SelectionMask.weightAt): { shapes:[...] } or null.
  B.selection = B.selection || null;
  B._selectionDesc = function(){ return B.selection; };
  B._clearSelection = function(){ B.selection = null; _updateSelectionOverlay(); if(B.onChange) B.onChange(); };

  //"New" replaces the stack; Add/Sub/Intersect push another shape combined with the prior result.
  function _selModeOp(){
    var m = (B.ui.toolValues && B.ui.toolValues.mode) || 'New';
    if(m === 'Add') return 'add';
    if(m === 'Sub') return 'sub';
    if(m === 'Int' || m === 'Intersect') return 'int';
    return 'new';
  }
  //Effective combine op for an Objects selection action: a held modifier wins (Shift=add,
  //Ctrl=sub), else the Mode button (New→null replace / Add / Sub / Intersect). Mirrors the
  //pixel-selection forceOp-over-mode rule so the Mode button actually drives object picking.
  function _objCombineOp(forceOp){
    if(forceOp) return forceOp;
    var op = _selModeOp();
    return op === 'new' ? null : op;
  }
  function _selFeather(){ var f = B.ui.toolValues && B.ui.toolValues.feather; return (typeof f === 'number') ? f : 12; }
  //Snap rect corners to a world grid only when the user has explicitly chosen Grid
  //(toolValues.snap is undefined until touched, so the default is free placement).
  //Selection marquee corners snap to the global viewport grid (center-strip Snap).
  function _selSnap(v){ return B.snapWorld(v); }

  function _rectShape(a, b){
    return { kind: 'rect', feather: _selFeather(),
      minX: Math.min(a.x, b.x), minZ: Math.min(a.z, b.z),
      maxX: Math.max(a.x, b.x), maxZ: Math.max(a.z, b.z) };
  }
  function _lassoShape(pts){
    var flat = []; for(var i = 0; i < pts.length; i++){ flat.push(pts[i].x, pts[i].z); }
    return { kind: 'lasso', feather: _selFeather(), pts: flat };
  }

  //Fold a freshly-drawn shape into B.selection per the active combine mode. A held
  //modifier (forceOp: Shift→'add', Ctrl→'sub') overrides the mode Seg for that draw.
  function _commitSelectionShape(shape, forceOp){
    var op = forceOp || _selModeOp();
    if(op === 'new' || !ALand.runtime.tools.SelectionMask.isActive(B.selection)){
      shape.op = 'add';                       //first shape always replaces (acc starts 0)
      B.selection = { shapes: [ shape ] };
    } else {
      shape.op = op;
      B.selection.shapes.push(shape);
      B.selection._bounds = null;             //invalidate cached AABB
    }
    _updateSelectionOverlay();
    if(B.onChange) B.onChange();
  }

  //Selection outline — an amber line that hugs the terrain (each edge subdivided and
  //sampled at the real height, like the cursor ring / path overlay). Drawn whenever a
  //selection exists in geom/paint, plus the in-progress drag shape (liveShape).
  function _ensureSelectionOverlay(){
    if(B._selOverlay || !B.director || !B.director.parentObject3D || !window.THREE) return;
    //Dashed "marching-ants"-style edge so the selection reads as a marquee, not a path.
    //LineDashedMaterial needs per-vertex line distances (computeLineDistances) on each rebuild.
    var mat = new THREE.LineDashedMaterial({ color: 0xffcc44, transparent: true, opacity: 0.95, depthTest: false, dashSize: 1.4, gapSize: 0.9 });
    B._selOverlay = new THREE.LineSegments(new THREE.BufferGeometry(), mat);
    B._selOverlay.renderOrder = 1001; B._selOverlay.frustumCulled = false; B._selOverlay.visible = false;
    B.director.parentObject3D.add(B._selOverlay);
  }
  function _selShapeOutline(shape, seg){
    var d = B.director, LIFT = 0.6;
    function edge(ax, az, bx, bz){
      var SUB = Math.max(2, Math.round(Math.sqrt((bx - ax) * (bx - ax) + (bz - az) * (bz - az)) / 4));
      var px, py, pz, first = true;
      for(var i = 0; i <= SUB; i++){ var t = i / SUB, x = ax + (bx - ax) * t, z = az + (bz - az) * t, y = d.getHeightAt(x, z) + LIFT;
        if(!first) seg.push(px, py, pz, x, y, z); px = x; py = y; pz = z; first = false; }
    }
    if(shape.kind === 'rect'){
      edge(shape.minX, shape.minZ, shape.maxX, shape.minZ);
      edge(shape.maxX, shape.minZ, shape.maxX, shape.maxZ);
      edge(shape.maxX, shape.maxZ, shape.minX, shape.maxZ);
      edge(shape.minX, shape.maxZ, shape.minX, shape.minZ);
    } else if(shape.kind === 'lasso'){
      var p = shape.pts, n = p.length >> 1;
      for(var i = 0; i < n; i++){ var j = (i + 1) % n; edge(p[i * 2], p[i * 2 + 1], p[j * 2], p[j * 2 + 1]); }
    }
  }
  function _updateSelectionOverlay(liveShape){
    _ensureSelectionOverlay(); if(!B._selOverlay) return;
    var inSelMode = (B.ui.mode === 'geom' || B.ui.mode === 'paint');
    //Committed pixel selection only paints in geom/paint; the live marquee rect also paints in
    //objects mode (the object marquee borrows this dashed overlay before folding to instances).
    var hasSel = inSelMode && ALand.runtime.tools.SelectionMask.isActive(B.selection);
    var show = hasSel || (!!liveShape && (inSelMode || B.ui.mode === 'objects'));
    B._selOverlay.visible = show;
    if(!show) return;
    var seg = [];
    if(hasSel){ for(var i = 0; i < B.selection.shapes.length; i++) _selShapeOutline(B.selection.shapes[i], seg); }
    if(liveShape){
      if(liveShape.length){ for(var li = 0; li < liveShape.length; li++) _selShapeOutline(liveShape[li], seg); }
      else _selShapeOutline(liveShape, seg);
    }
    if(B._selOverlay.geometry) B._selOverlay.geometry.dispose();
    var g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(seg), 3));
    B._selOverlay.geometry = g;
    if(g.computeLineDistances) g.computeLineDistances();   //required for the dashed marquee edge
  }
  B._updateSelectionOverlay = _updateSelectionOverlay;

  //--- selection transform tools (move/rotate/scale/duplicate) -----------------
  //No gizmo widget: the active tool IS the transform. With a selection live, dragging
  //in the viewport drives the affine directly — Move/Duplicate translate, Rotate spins
  //about the selection centre, Scale grows/shrinks from it. Height re-runs the
  //SelectionTransform live; paint just moves the outline. Release files a replayable
  //'transform' op (see layer-bridge B._fileTransform).
  var TRANSFORM_TOOLS = { move: 1, rotate: 1, scale: 1, duplicate: 1 };
  function _isTransformTool(){ return (B.ui.mode === 'geom' || B.ui.mode === 'paint') && !!TRANSFORM_TOOLS[B.ui.toolId]; }
  //The affine "handle" the active transform tool drives (Move/Duplicate→translate).
  function _toolHandle(){ var t = B.ui.toolId; return (t === 'rotate') ? 'rotate' : (t === 'scale') ? 'scale' : 'move'; }

  //Forward-map a selection descriptor by the affine (pivot, dx/dz, angle, scale). A
  //rotated rect can't stay axis-aligned, so it converts to a 4-point lasso.
  function _transformSelection(sel, px, pz, p){
    var ca = Math.cos(p.angle), sa = Math.sin(p.angle);
    var sX = (p.scaleX != null ? p.scaleX : p.scale), sZ = (p.scaleZ != null ? p.scaleZ : p.scale);
    var s = Math.sqrt(sX * sZ);   //feather follows the mean footprint factor
    function fwd(x, z){ var ox = sX * (x - px), oz = sZ * (z - pz); return { x: px + (ca * ox - sa * oz) + p.dx, z: pz + (sa * ox + ca * oz) + p.dz }; }
    var out = { shapes: [] };
    for(var i = 0; i < sel.shapes.length; i++){
      var sh = sel.shapes[i];
      if(sh.kind === 'rect' && Math.abs(p.angle) < 1e-6){
        var a = fwd(sh.minX, sh.minZ), c = fwd(sh.maxX, sh.maxZ);
        out.shapes.push({ kind: 'rect', op: sh.op, feather: sh.feather * s,
          minX: Math.min(a.x, c.x), minZ: Math.min(a.z, c.z), maxX: Math.max(a.x, c.x), maxZ: Math.max(a.z, c.z) });
      } else if(sh.kind === 'rect'){
        var q0 = fwd(sh.minX, sh.minZ), q1 = fwd(sh.maxX, sh.minZ), q2 = fwd(sh.maxX, sh.maxZ), q3 = fwd(sh.minX, sh.maxZ);
        out.shapes.push({ kind: 'lasso', op: sh.op, feather: sh.feather * s, pts: [q0.x, q0.z, q1.x, q1.z, q2.x, q2.z, q3.x, q3.z] });
      } else {
        var pts = []; for(var k = 0; k < sh.pts.length; k += 2){ var q = fwd(sh.pts[k], sh.pts[k + 1]); pts.push(q.x, q.z); }
        out.shapes.push({ kind: 'lasso', op: sh.op, feather: sh.feather * s, pts: pts });
      }
    }
    return out;
  }

  //--- objects: selection + transform -----------------------------------------
  //Objects mode gets its OWN selection (a set of instance ids) plus a 3D gizmo. This
  //intentionally differs from the pixel tools (drag the bare tool, no gizmo): discrete
  //instances want precise handles — a green VERTICAL axis to float/sink (yOffset) and a
  //MOVABLE amber pivot to choose what rotation/scale orbits. move/rotate/scale still drag on
  //the ground (reusing the pixel affine maths); the gizmo adds only the two handles a ground
  //drag can't express. Every transform files a non-destructive 'xform' op (B.fileObjectTransform).
  var OBJ_SELECT_TOOLS = { select: 1, marquee: 1, move: 1, rotate: 1, scale: 1, duplicate: 1, link: 1 }; P.OBJ_SELECT_TOOLS = OBJ_SELECT_TOOLS;
  function _isObjSelectTool(){ return B.ui.mode === 'objects' && !!OBJ_SELECT_TOOLS[B.ui.toolId]; }

  // { ids:[...], pivot:{x,z} } or null — editor-session state (not saved to layers.json).
  B.objSelection = B.objSelection || null;
  B.objSelectionIds = function(){ return (B.objSelection && B.objSelection.ids) || []; };
  B._clearObjSelection = function(){ B.objSelection = null; _updateObjSelOverlay(); P._updateSelGizmo(); if(B.onChange) B.onChange(); };

  //Pivot defaults to the centroid of the current selection (the gizmo's pivot handle moves it).
  function _recenterObjPivot(){
    if(!B.objSelection || !B.objSelection.ids.length){ if(B.objSelection) B.objSelection.pivot = null; return; }
    var insts = B.objectInstancesByIds(B.objSelection.ids), sx = 0, sz = 0, sy = 0, n = 0;
    for(var i = 0; i < insts.length; i++){
      sx += insts[i].x; sz += insts[i].z;
      //Mean WORLD height (absolute = yAbs; relative = ground + lift) so the 3D pivot/orbit + the
      //gizmo sit at the selection's centre height.
      sy += (insts[i].yMode === 'absolute' && insts[i].yAbs != null) ? insts[i].yAbs : (B.director.getHeightAt(insts[i].x, insts[i].z) + (insts[i].yOffset || 0));
      n++;
    }
    if(n) B.objSelection.pivot = { x: sx / n, z: sz / n, y: sy / n };
  }
  B._recenterObjPivot = _recenterObjPivot;

  //Pick the object id under the pointer. Prefers a true RAYCAST against the rendered mesh
  //geometry (click anywhere on the model, not just its ground root); falls back to the nearest
  //instance root near the terrain hit (so clicking the base on bare ground still works). Skips
  //nothing here skips path-owned pieces any more: the provider turns a hit on one into its whole run.
  function _pickObjectId(n, hit){
    var rc = P._objRay(n);
    var pick = (rc && B.director && B.director._objectInstancer && B.director._objectInstancer.pickInstance)
      ? B.director._objectInstancer.pickInstance(rc) : null;
    if(pick && pick.instance){
      //Reject a mesh hit that the terrain occludes (you clicked a hill with the object behind it):
      //a real hit sits at or in front of where the same ray meets the ground (+slop for an object
      //resting on it). No terrain hit (clicked the sky past an object) ⇒ always accept.
      if(hit && hit.point && B.director.camera){
        var cam = new THREE.Vector3(); B.director.camera.getWorldPosition(cam);
        if(pick.distance <= cam.distanceTo(hit.point) + 0.5) return pick.instance.id;
      } else {
        return pick.instance.id;
      }
    }
    if(hit) return B._objectIdAt(hit.worldX, hit.worldZ, 5);
    return null;
  }

  //True when any selected instance is in Absolute Y mode — vertical movement (the gizmo arrow,
  //or the Move tool's Y axis) only applies to absolute objects; relative ones are ground-glued.
  function _objSelectionAbsolute(){
    var ids = B.objSelectionIds(); if(!ids.length) return false;
    var insts = B.objectInstancesByIds ? B.objectInstancesByIds(ids) : [];
    for(var i = 0; i < insts.length; i++) if(insts[i].yMode === 'absolute') return true;
    return false;
  }

  //Fold a freshly-picked id set into B.objSelection per op ('add'/'sub'/'int', else replace).
  function _setObjSelection(ids, op){
    var cur = (B.objSelection && B.objSelection.ids) || [], set = {}, i, k;
    if(op === 'add'){ for(i = 0; i < cur.length; i++) set[cur[i]] = 1; for(i = 0; i < ids.length; i++) set[ids[i]] = 1; }
    else if(op === 'sub'){ for(i = 0; i < cur.length; i++) set[cur[i]] = 1; for(i = 0; i < ids.length; i++) delete set[ids[i]]; }
    else if(op === 'int'){ var nw = {}; for(i = 0; i < ids.length; i++) nw[ids[i]] = 1; for(i = 0; i < cur.length; i++) if(nw[cur[i]]) set[cur[i]] = 1; }
    else { for(i = 0; i < ids.length; i++) set[ids[i]] = 1; }
    var out = []; for(k in set) if(set.hasOwnProperty(k)) out.push(k);
    B.objSelection = out.length ? { ids: out, pivot: null } : null;
    _recenterObjPivot();
    _updateObjSelOverlay(); P._updateSelGizmo();
    if(B.onChange) B.onChange();
  }
  B._setObjSelection = _setObjSelection;

  //"Move hotspot" mode: arm from the inspector button, then the next viewport click drops the
  //rotation/scale pivot there WITHOUT changing the selection or active tool. Auto-disarms.
  B._objPivotArmed = false;
  B.armObjPivotMove = function(){ B._objPivotArmed = !B._objPivotArmed; if(B.onChange) B.onChange(); };

  //--- copy / cut / paste (objects + pixel selection) -------------------------
  //One editor-session clipboard for both worlds. Objects clip carries cloned instance records
  //(normalized to their centroid) → paste re-places fresh-id clones at the cursor. Pixel clip
  //carries the selection shapes + pivot (+ a frozen height source for the live paste apply);
  //paste is a 'duplicate' transform at the cursor (the same replayable op the old Duplicate tool
  //filed), so it's undoable + persists. Cut = copy then clear the source (delete objects / a
  //cut-only transform that eases the region to the layer base).
  B._clipboard = null;
  B._hoverWorld = null;
  //Park a committed height transform's frozen delta (cmd.deltaAsset) as a grid asset and
  //return the op-payload extras: { deltaId, region }. The replay then re-applies the
  //captured grid ("cut/move what you see") instead of re-deriving the transform, and
  //region lets the compositor scope caches/footprints. null when nothing was captured.
  function _deltaPayload(cmd){
    var da = cmd && cmd.deltaAsset;
    if(!da || !B._storeTransformDelta) return null;
    var id = B._storeTransformDelta(da);
    if(!id) return null;
    return { deltaId: id,
             region: { minX: da.originX, minZ: da.originZ,
                       maxX: da.originX + da.spanX, maxZ: da.originZ + da.spanZ } };
  }
  //Light-mode clipboard: every selected ATTACHED light brings its parent's whole linked object and
  //every light on it; free lights ride along as `freeLights`. Same 'objects' clip shape as an
  //Objects-mode copy, so the one paste path serves both modes.
  function _lightClip(items){
    var LC = ALand.runtime.layers.ObjectCompositor, parents = {}, objLayerId = null, free = [], i, j;
    for(i = 0; i < items.length; i++){
      var li = B.lightInstancesByIds(items[i].layerId, [items[i].id])[0];
      if(!li) continue;
      var a = li.attach, play = a && a.layerId != null ? B.layers._stack.find(a.layerId) : null;
      var alive = false;
      if(play){
        var pin = LC.fold(play);
        for(j = 0; j < pin.length; j++) if(pin[j].id === a.instanceId){ alive = true; break; }
      }
      if(alive && (objLayerId == null || objLayerId === a.layerId)){ objLayerId = a.layerId; parents[a.instanceId] = 1; }
      else free.push({ layerId: items[i].layerId, inst: li });
    }
    var insts = [];
    if(objLayerId != null){
      //Grow to whole linked objects on that layer.
      var all = LC.fold(B.layers._stack.find(objLayerId)), keys = {};
      for(j = 0; j < all.length; j++) if(parents[all[j].id] && all[j].linkId != null) keys[all[j].linkId] = 1;
      for(j = 0; j < all.length; j++) if(parents[all[j].id] || (all[j].linkId != null && keys[all[j].linkId])) insts.push(all[j]);
    }
    if(!insts.length && !free.length) return null;
    var cx = 0, cz = 0, n = 0;
    (insts.length ? insts : free.map(function(f){ return f.inst; })).forEach(function(it){ cx += it.x; cz += it.z; n++; });
    var copies = insts.map(function(it){ var c = _cloneInst(it); return c; });
    var ids = insts.map(function(it){ return it.id; });
    return { kind: 'objects', cx: cx / n, cz: cz / n, instances: copies, paths: {}, fromLights: true, objLayerId: objLayerId,
             lights: (ids.length && B._snapshotAttachedLights) ? B._snapshotAttachedLights(ids, objLayerId) : [],
             freeLights: free };
  }
  function _cloneSelection(sel){ return sel ? JSON.parse(JSON.stringify(sel)) : null; }
  function _cloneInst(src){ var c = {}; for(var k in src) if(src.hasOwnProperty(k)) c[k] = src[k]; delete c.pathId; return c; }

  //Some workspaces hide the 3D selection the clipboard acts on (World) — they register a
  //predicate here and copy / cut / paste become inert while it holds.
  var _clipboardBlocks = [];
  B.blockClipboardWhen = function(fn){ _clipboardBlocks.push(fn); };
  function _clipboardBlocked(){
    for(var i = 0; i < _clipboardBlocks.length; i++) if(_clipboardBlocks[i]()) return true;
    return false;
  }

  B.copySelection = function(){
    if(_clipboardBlocked()) return false;
    //Objects.
    if(B.ui.mode === 'objects' && B.objSelection && B.objSelection.ids && B.objSelection.ids.length){
      var insts = B.objectInstancesByIds(B.objSelection.ids);
      if(!insts.length) return false;
      var cx = 0, cz = 0, i, copies = [];
      for(i = 0; i < insts.length; i++){ cx += insts[i].x; cz += insts[i].z; }
      cx /= insts.length; cz /= insts.length;
      //Pieces of a run copied IN FULL keep their pathId (and the run's def rides along in `paths`),
      //so pasting files a run again; anything else is stripped to a loose object.
      var runDefs = B._runDefsFor ? B._runDefsFor(insts) : {};
      for(i = 0; i < insts.length; i++){
        var cp = _cloneInst(insts[i]);
        if(insts[i].pathId && runDefs[insts[i].pathId]) cp.pathId = insts[i].pathId;
        copies.push(cp);
      }
      //Lights attached to the copied objects are part of them (see layer-bridge _lightsAttachedTo).
      var hung = B._snapshotAttachedLights ? B._snapshotAttachedLights(B.objSelection.ids) : [];
      B._clipboard = { kind: 'objects', cx: cx, cz: cz, instances: copies, paths: runDefs, lights: hung };
      return true;
    }
    //Lights. An ATTACHED light is part of its object, so copying it copies the whole object (its
    //linked parts and every light hung on them); a free light copies on its own.
    if(B.ui.mode === 'lighting' && P._lightItems && P._lightItems().length){
      var lclip = _lightClip(P._lightItems());
      if(!lclip) return false;
      B._clipboard = lclip;
      return true;
    }
    //Pixels (geom = height, paint = coverage).
    var SM = ALand.runtime.tools.SelectionMask;
    if((B.ui.mode === 'geom' || B.ui.mode === 'paint') && SM.isActive(B.selection)){
      var isPaint = (B.ui.mode === 'paint');
      var b = SM.bounds(B.selection);
      var clip = { kind: 'pixels', field: isPaint ? 'coverage' : 'height',
                   selection: _cloneSelection(B.selection),
                   pivot: { x: (b.minX + b.maxX) / 2, z: (b.minZ + b.maxZ) / 2 } };
      //Height freezes a source snapshot so the live paste apply is stable even after edits;
      //coverage re-samples on recompute (no live apply), so it needs no frozen source.
      if(!isPaint){
        var engine = B.director.getBrushEngine();
        clip.source = engine._buildRegionSource(new ALand.runtime.tools.HeightField(B.director), b.minX, b.minZ, b.maxX, b.maxZ);
        //Geometry cut/paste carries the painted splat along: freeze each intersecting
        //texture layer's coverage over the region (paste replays against these snapshots).
        clip.coverage = B._captureCoverageSources ? B._captureCoverageSources(b) : [];
      } else if(B._captureCoverageSources){
        //Paint-mode copy: freeze the copied layer's coverage too, so paste-after-cut
        //(or paste with a different layer active) deposits what was actually copied
        //instead of re-sampling the by-then-cleared live region.
        var covEntries = B._captureCoverageSources(b, B._targetLayer ? B._targetLayer() : null);
        if(covEntries.length) clip.srcId = covEntries[0].srcId;
      }
      B._clipboard = clip;
      return true;
    }
    return false;
  };

  B.cutSelection = function(){
    if(!B.copySelection()) return false;   //blocked → copy refuses, so cut does too
    var clip = B._clipboard;
    if(clip.kind === 'objects' && clip.fromLights){
      //Light-mode cut: the parent objects go (their attached lights go with them, grouped), and
      //any free lights that were copied too.
      if(clip.objLayerId != null && clip.instances.length && B._deleteObjectsByIds){
        B._deleteObjectsByIds(clip.instances.map(function(i){ return i.id; }), clip.objLayerId);
      }
      if(clip.freeLights && clip.freeLights.length && B._deleteLightGroups){
        B._deleteLightGroups(clip.freeLights.map(function(f){ return { layerId: f.layerId, inst: f.inst }; }), null);
      }
      if(B._clearLightSelection) B._clearLightSelection();
      return true;
    }
    if(clip.kind === 'objects'){
      if(B._deleteObjectsByIds && B.objSelection) B._deleteObjectsByIds(B.objSelection.ids);
      if(B._clearObjSelection) B._clearObjSelection();
      return true;
    }
    //Clear the region to the layer base (cut-only transform), recorded so it persists/undoes.
    //Height cuts capture the effect as a frozen delta: the live clear removes the WHOLE
    //composite (every layer + base) and only a captured grid replays that faithfully — the
    //parametric op could only re-cut the active layer's own contribution (the old residue).
    var xtra = null;
    if(clip.field !== 'coverage'){
      var cutCmd = B.director.getBrushEngine().applySelectionTransform({
        field: new ALand.runtime.tools.HeightField(B.director), selection: clip.selection, source: clip.source,
        pivotX: clip.pivot.x, pivotZ: clip.pivot.z, dx: 0, dz: 0, mode: 'move', cutOnly: true, captureDelta: true });
      if(!cutCmd){ if(B._clearSelection) B._clearSelection(); return true; }   //nothing changed → nothing to record
      xtra = _deltaPayload(cutCmd);
    }
    if(B._fileTransform){
      var cutOp = B._fileTransform({ field: clip.field, selection: clip.selection,
        pivotX: clip.pivot.x, pivotZ: clip.pivot.z, dx: 0, dz: 0, angle: 0, scale: 1, mode: 'move', cutOnly: true,
        deltaId: xtra && xtra.deltaId, region: xtra && xtra.region });
      //Geometry cut carries the splat: clear each intersecting texture layer's coverage
      //too, group-tagged so one Ctrl-Z / history-delete reverts heights + texture together.
      if(cutOp && clip.field !== 'coverage' && clip.coverage){
        for(var ci = 0; ci < clip.coverage.length; ci++){
          B._fileTransform({ field: 'coverage', selection: clip.selection,
            pivotX: clip.pivot.x, pivotZ: clip.pivot.z, dx: 0, dz: 0, angle: 0, scale: 1,
            mode: 'move', cutOnly: true, region: xtra && xtra.region },
            { layerId: clip.coverage[ci].layerId, group: cutOp.action });
        }
      }
    }
    if(B._clearSelection) B._clearSelection();
    return true;
  };

  B.pasteClipboard = function(tx, tz){
    if(_clipboardBlocked()) return false;
    var clip = B._clipboard; if(!clip) return false;
    if((tx == null || tz == null) && B._hoverWorld){ tx = B._hoverWorld.x; tz = B._hoverWorld.z; }
    if(clip.kind === 'objects'){
      if(B.ui.mode !== 'objects' && B.ui.mode !== 'lighting') return false;
      var dx = (tx == null) ? 4 : (tx - clip.cx), dz = (tz == null) ? 4 : (tz - clip.cz);
      var newIds = (clip.instances.length && B._placeCopies) ? B._placeCopies(clip.instances, clip.paths, dx, dz, 'paste') : [];
      var group = (newIds.length && B._lastObjectOp) ? B._lastObjectOp.action : null;
      //Attached lights re-hang on the pasted copies, in the same undo step.
      var newLights = (clip.lights && clip.lights.length && B._cloneAttachedLights)
        ? B._cloneAttachedLights(clip.lights, B._lastCopyMap || {}, dx, dz, B._targetObjectLayer ? B._targetObjectLayer() : null, group) : [];
      //Free lights copied from Light mode land at the same offset.
      if(clip.freeLights && clip.freeLights.length && B._placeLightsOn){
        var byL = {};
        clip.freeLights.forEach(function(f){
          var c = {}; for(var k in f.inst) if(f.inst.hasOwnProperty(k)) c[k] = f.inst[k];
          c.id = 'light-' + (B._lightSeq = (B._lightSeq || 0) + 1) + '-' + ((Math.random() * 1e6) | 0);
          c.x += dx; c.z += dz; c.attach = null;
          (byL[f.layerId] = byL[f.layerId] || []).push(c);
        });
        for(var lk in byL){
          var lid = B._placeLightsOn(lk, byL[lk], 'paste', group);
          if(lid != null) byL[lk].forEach(function(c){ newLights.push({ layerId: lid, id: c.id }); });
        }
      }
      if(B.ui.mode === 'objects'){ if(B._setObjSelection) B._setObjSelection(newIds, null); }
      else if(P._setLightSelection && newLights.length) P._setLightSelection(newLights, null);
      if(B.onChange) B.onChange();
      return true;
    }
    //Pixels: only paste into the matching mode (height→geom, coverage→paint).
    if(clip.field === 'coverage' ? (B.ui.mode !== 'paint') : (B.ui.mode !== 'geom')) return false;
    if(tx == null){ tx = clip.pivot.x + 8; tz = clip.pivot.z + 8; }
    var pdx = tx - clip.pivot.x, pdz = tz - clip.pivot.z;
    var pxtra = null;
    if(clip.field !== 'coverage'){
      var pasteCmd = B.director.getBrushEngine().applySelectionTransform({
        field: new ALand.runtime.tools.HeightField(B.director), selection: clip.selection, source: clip.source,
        pivotX: clip.pivot.x, pivotZ: clip.pivot.z, dx: pdx, dz: pdz, mode: 'duplicate', captureDelta: true });
      if(!pasteCmd) return false;               //destination not streamed / no visible change
      pxtra = _deltaPayload(pasteCmd);
    }
    if(B._fileTransform){
      var pasteOp = B._fileTransform({ field: clip.field, selection: clip.selection,
        pivotX: clip.pivot.x, pivotZ: clip.pivot.z, dx: pdx, dz: pdz, angle: 0, scale: 1, mode: 'duplicate',
        deltaId: pxtra && pxtra.deltaId, region: pxtra && pxtra.region,
        srcId: clip.srcId || null });   //paint-mode paste replays the copy-time coverage snapshot
      //Geometry paste re-deposits the carried splat: one grouped duplicate op per captured
      //texture layer, replaying against the copy-time frozen coverage (srcId) so pasting
      //after the cut doesn't sample the already-cleared region.
      if(pasteOp && clip.field !== 'coverage' && clip.coverage){
        for(var ci = 0; ci < clip.coverage.length; ci++){
          B._fileTransform({ field: 'coverage', selection: clip.selection,
            pivotX: clip.pivot.x, pivotZ: clip.pivot.z, dx: pdx, dz: pdz, angle: 0, scale: 1,
            mode: 'duplicate', srcId: clip.coverage[ci].srcId, region: pxtra && pxtra.region },
            { layerId: clip.coverage[ci].layerId, group: pasteOp.action });
        }
      }
    }
    //Select the pasted copy (move the outline to the new location).
    B.selection = _transformSelection(clip.selection, clip.pivot.x, clip.pivot.z, { dx: pdx, dz: pdz, angle: 0, scale: 1 });
    if(B._updateSelectionOverlay) B._updateSelectionOverlay();
    if(B.onChange) B.onChange();
    return true;
  };
  B._canPaste = function(){
    var c = B._clipboard; if(!c) return false;
    if(c.kind === 'objects') return B.ui.mode === 'objects' || B.ui.mode === 'lighting';
    return c.field === 'coverage' ? B.ui.mode === 'paint' : B.ui.mode === 'geom';
  };

  //Selection feedback: a cyan ring hugging the ground (plus yOffset) around each selected
  //instance. Rebuilt on every selection / transform change; hidden outside objects mode.
  function _ensureObjSelOverlay(){
    if(B._objSelOverlay || !B.director || !B.director.parentObject3D || !window.THREE) return;
    var mat = new THREE.LineBasicMaterial({ color: 0x59c2ff, transparent: true, opacity: 0.95, depthTest: false });
    B._objSelOverlay = new THREE.LineSegments(new THREE.BufferGeometry(), mat);
    B._objSelOverlay.renderOrder = 1002; B._objSelOverlay.frustumCulled = false; B._objSelOverlay.visible = false;
    B.director.parentObject3D.add(B._objSelOverlay);
  }
  function _updateObjSelOverlay(){
    _ensureObjSelOverlay(); if(!B._objSelOverlay) return;
    var ids = (B.objSelection && B.objSelection.ids) || [];
    if(!ids.length || B.ui.mode !== 'objects'){ B._objSelOverlay.visible = false; return; }
    var insts = B.objectInstancesByIds(ids), seg = [], d = B.director, R = 1.3, SEG = 22, LIFT = 0.35, i, s;
    for(i = 0; i < insts.length; i++){
      var cx = insts[i].x, cz = insts[i].z, yo = insts[i].yOffset || 0, px, py, pz, first = true;
      for(s = 0; s <= SEG; s++){
        var a = s / SEG * Math.PI * 2, x = cx + Math.cos(a) * R, z = cz + Math.sin(a) * R, y = d.getHeightAt(x, z) + yo + LIFT;
        if(!first) seg.push(px, py, pz, x, y, z); px = x; py = y; pz = z; first = false;
      }
    }
    if(B._objSelOverlay.geometry) B._objSelOverlay.geometry.dispose();
    var g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(seg), 3));
    B._objSelOverlay.geometry = g; B._objSelOverlay.visible = true;
  }
  B._updateObjSelOverlay = _updateObjSelOverlay;

  //--- public selection helpers for the UI inspectors ----------------------------------
  //Is the next ground click going to place the pivot (the inspector's "Pick" button)?
  B.isPivotArmed = function(){ return !!B._objPivotArmed; };
  //Set a sound / light selection's rotate-scale pivot from the inspector's fields. (Objects use
  //B.setPivotCursor, which also flips the tools to Pivot: Cursor.)
  B.setSelectionPivot = function(kind, x, y, z){
    var sel = kind === 'sound' ? B.soundSelection : kind === 'light' ? B.lightSelection : null;
    if(!sel) return;
    sel.pivot = { x: x, y: y, z: z };
    B.updateSelectionGizmo();
  };
})();
