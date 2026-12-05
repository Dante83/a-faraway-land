//bridge/pointer.js — _attachPointer: the per-mode pointer dispatcher, plus the session stroke command.
//
//One of the editor/src/bridge/*.js parts (load order: editor/index.html). Names shared between
//parts go through the private namespace P (= ALandEditor._bridge); see bridge/core.js.

window.ALandEditor = window.ALandEditor || {};

(function(){
  var B = window.ALandEditor;
  var P = B._bridge = B._bridge || {};

  //Used by other bridge parts, which reach them as P.<name> (see bridge/core.js).
  P._attachPointer = _attachPointer;

  function _attachPointer(stageEl){
    var session = null;   //{patches:[]} during a left-drag paint
    var objSession = null;//{dabs:[], radius} during an objects Erase drag
    var lineSession = null;//{start, end} during a Line click-drag
    var soundLineSession = null;//{points:[[x,y,z]…]} during a multi-click Line/Spline emitter draw
    var soundDragSession = null;//{layerId, id, nodeIndex, orig, origPoints, startX/Z, dx/dz, moved} — emitter drag-move
    var lightDragSession = null;//{mode:'move'|'aim', layerId, id, orig, startX/Z, dx/dz, moved} — light drag-move / aim-handle drag
    var waterDragSession = null;//{layerId, inst, retune, startX/Z, dx/dz, moved} — water intent drag-move
    var dryZoneSession = null;  //{dabs:[], radius, erase} — Dry Zone (ocean mask) paint drag
    var navPaintSession = null; //{baseId, dabs:[], radius, erase, sinkDepthM} — navmesh paint drag
    var pathSession = null;//{points:[]} during a multi-click Path (persists across clicks)
    var routeSession = null;//{points:[]} during a multi-click Paths-mode route draw
    var routeDragSession = null;//{pathId, nodeIndex, points, moved} during a route node drag
    var scatterSession = null;//{instances:[], grid:{}, radius, minSpacing} during a Scatter drag
    var selSession = null;//{kind:'rect'|'lasso', ...} during a Marquee/Lasso draw
    var xfSession = null; //{handle, field, source, ...} during a transform-gizmo drag
    var objSelSession = null;//{a, b, forceOp} during an Objects-mode Marquee draw
    var objXfSession = null; //{kind, ids, pivot, ...} during an Objects transform/gizmo drag
    var look = null;      //{x,y} during a middle/right-drag camera look

    function canvas(){ return stageEl.querySelector('canvas'); }

    //Finish the in-progress Path: commit its instances (needs ≥2 points) and reset. Cancel
    //just drops it. Both clear the ghost preview. Exposed so tool/mode switches can cancel it.
    function finishPath(){
      var pts = pathSession ? pathSession.points : null; pathSession = null;
      if(B._clearObjectPreview) B._clearObjectPreview();
      if(pts && pts.length >= 2) P._commitPath(pts, 'curve', 'path');   //store the curve as an editable vector
      if(B.onChange) B.onChange();
    }
    function cancelPath(){ pathSession = null; if(B._clearObjectPreview) B._clearObjectPreview(); }
    B._cancelObjectPath = cancelPath;

    //Finish the in-progress ROUTE draw: solve + file (carve, ribbon, kit meshes) as one
    //undo group. Cancel just drops the clicked points. Both clear the ghost.
    function finishRoute(){
      var pts = routeSession ? routeSession.points : null;
      var wasClosed = !!(routeSession && routeSession.closed);
      routeSession = null;
      B._routeGhostPoints = null; B._routeGhostCursor = null;
      if(pts && pts.length >= 2) P._commitRoute(pts, wasClosed);
      P._updateRouteOverlay();
      if(B.onChange) B.onChange();
    }
    function cancelRoute(){
      routeSession = null; routeDragSession = null;
      B._routeGhostPoints = null; B._routeGhostCursor = null; B._routeDragPreview = null;
      P._updateRouteOverlay();
    }
    B._cancelRoute = cancelRoute;

    //Paths mode: click drops route points (double-click / Enter commits, Escape cancels);
    //clicking an existing control point GRABS it instead (drag reshapes, release re-solves
    //+ re-carves); Alt-clicking a control point deletes its whole route.
    function pathsDown(e){
      var c = canvas(); if(!c) return;
      var n = P._ndc(c, e); if(!n.inside) return;
      var hit = B.director.raycastTerrain(n.x, n.y);
      if(!hit) return;
      P._updateCursor(hit.worldX, hit.worldZ);
      if(!routeSession){
        var grab = P._pickRouteNode(hit.worldX, hit.worldZ);
        if(grab){
          if(e.shiftKey || e.altKey){ if(B._deleteRoute) B._deleteRoute(grab.pathId); P._updateRouteOverlay(); return; }   //Shift = alternate action (Alt alias)
          routeDragSession = { pathId: grab.pathId, nodeIndex: grab.nodeIndex, points: grab.points, moved: false };
          try{ canvas().setPointerCapture(e.pointerId); }catch(_){}
          return;
        }
      }
      if(!routeSession) routeSession = { points: [] };
      //CLOSE THE LOOP: clicking back on the route's own FIRST point finishes it as a ring
      //rather than adding a point on top of it. Three points minimum, because two points and
      //a closure is a line drawn twice. The solver then wraps its grade envelopes and skips
      //endpoint anchoring, and the surface tiling quantizes so the pattern meets itself —
      //see PathSolve.tilingFor.
      var pts = routeSession.points, first = pts[0];
      if(first && pts.length >= 3 &&
         Math.abs(hit.worldX - first.x) + Math.abs(hit.worldZ - first.z) <= P.ROUTE_SNAP_M){
        routeSession.closed = true;
        finishRoute();
        return;
      }
      //Endpoint snapping: a click near another route's node lands EXACTLY on it (the
      //commit records the join — the intersections pass builds junctions from these).
      var snap = P._snapRouteNode(hit.worldX, hit.worldZ, null);
      var px2 = snap ? snap.x : hit.worldX, pz2 = snap ? snap.z : hit.worldZ;
      var last = pts[pts.length - 1];
      if(!last || Math.abs(px2 - last.x) + Math.abs(pz2 - last.z) > 2) pts.push({ x: px2, z: pz2 });
      B._routeGhostPoints = pts;
      B._routeGhostCursor = null;
      P._updateRouteOverlay();
    }

    //Finish / cancel the in-progress Line/Spline emitter draw (click-to-drop, mirrors Path).
    //Finish needs ≥2 points: commits ONE line emitter whose anchor is the points' midpoint,
    //curve mode from the tool's Seg (see _newEmitter). Both clear the ghost polyline.
    function _soundLineGhost(cursorPt){
      if(!B.director || !ALand.runtime.EmitterGizmos || !ALand.runtime.EmitterGizmos.setPreviewLine) return;
      var pts = soundLineSession ? soundLineSession.points.slice() : null;
      if(pts && cursorPt) pts.push(cursorPt);
      var curved = ((B.ui.toolValues || {}).lineKind === 'Curve') ? 'curve' : 'line';
      ALand.runtime.EmitterGizmos.setPreviewLine(B.director, pts, curved);
    }
    function finishSoundLine(){
      var pts = soundLineSession ? soundLineSession.points : null; soundLineSession = null;
      _soundLineGhost(null);
      if(pts && pts.length >= 2){
        var said = P._activeSoundId();
        if(said && B._placeEmitter){
          var mx = 0, mz = 0;
          for(var i = 0; i < pts.length; i++){ mx += pts[i][0]; mz += pts[i][2]; }
          B._placeEmitter(P._newEmitter(said, 'line', mx / pts.length, mz / pts.length, pts));
        }
      }
      if(B.onChange) B.onChange();
    }
    function cancelSoundLine(){ soundLineSession = null; _soundLineGhost(null); }
    B._cancelSoundLine = cancelSoundLine;

    //Clone drag setup (first dab): the ACTIVE LAYER's own surface — the compositor's isolated
    //cache, synced first, exactly what Move/Rotate/Scale read (B._transformLayerField) — is
    //the frozen source, so Clone never copies another layer's relief. Null (logged) when the
    //layer can't be read right now (hidden, a fold in flight, not a terrain layer).
    function _cloneBegin(hit){
      var lf = B._transformLayerField ? B._transformLayerField() : { error: 'no layer bridge' };
      if(lf.error){ console.info('[a-faraway-land] clone: ' + lf.error); return null; }
      var d = B.director, field = lf.field, lt = field.layerTiles || {};
      var st = { offset: { x: B._cloneSource.x - hit.worldX, z: B._cloneSource.z - hit.worldZ }, pre: {}, field: field };
      //Layer row: the cached isolated tile; else (layer never touched it) the pre-layer base;
      //else the composite as it was before this drag (no layer ever touched it ⇒ it IS base).
      function layerRow(id, tile){
        var r = lt[id];
        if(r && r.length === tile.data.length) return r;
        return (d._compBase && d._compBase[id]) || st.pre[id] || tile.data;
      }
      function liveRow(id, tile){ return st.pre[id] || tile.data; }
      st.source = d.getBrushEngine().buildLayerCloneSource(field, layerRow, liveRow);
      return st;
    }
    //Freeze the composite of every cached tile (all lods) under a dab before it writes, so the
    //kernel's "what the other layers add here" reads the pre-drag value, not this drag's paint.
    function _cloneFreezeLive(st, wx, wz, r){
      var d = B.director, tm = ALand.core.tileMath, hs = d.heightSource;
      for(var lod = 0; lod <= hs.maxLod; lod++){
        var lws = hs.tileSize * (1 << lod);
        var x0 = Math.floor((wx - r - 2) / lws), x1 = Math.floor((wx + r + 2) / lws);
        var y0 = Math.floor((wz - r - 2) / lws), y1 = Math.floor((wz + r + 2) / lws);
        for(var ty = y0; ty <= y1; ty++) for(var tx = x0; tx <= x1; tx++){
          if(tx < 0 || ty < 0) continue;
          var id = tm.tileId(lod, tx, ty);
          if(st.pre[id]) continue;
          var t = st.field.cache.get(id);
          if(t && t.data) st.pre[id] = t.data.slice();
        }
      }
    }

    function dab(e){
      var c = canvas(); if(!c) return;
      var n = P._ndc(c, e); if(!n.inside) return;
      var hit = B.director.raycastTerrain(n.x, n.y);
      if(B._debug && !session._logged){
        session._logged = true;
        console.info('[a-faraway-land editor] stroke: tool=' + B.ui.toolId +
          ' brush=' + P._isBrushTool() + ' hit=' + (hit ? (hit.worldX.toFixed(0)+','+hit.worldZ.toFixed(0)) : 'MISS') +
          ' patches=' + (B.director.patches ? B.director.patches.length : 0));
      }
      if(!hit) return;
      P._snapBrushHit(hit);
      P._updateCursor(hit.worldX, hit.worldZ);
      //DAB SPACING. A dab used to fire on every pointermove: framerate-dependent, and from
      //afar one twitch of the mouse dropped dozens of near-identical 200k-texel dabs on top
      //of each other. Now a dab lands every DAB_SPACING × diameter of brush TRAVEL (first
      //one on pointer-down), interpolated along the drag — which also fills the gaps when a
      //single move from afar jumps hundreds of metres. Capped per event so a wild jump can't
      //freeze the tab. Sculpt amplitude is boosted by DAB_GAIN (frozen into the op) so a
      //normal drag still builds about as fast as before.
      var T = ALand.runtime.tools;
      var spacing = Math.max(0.5, T.DAB_SPACING * 2 * B.paramMap.radius(B.ui.toolValues || {}));
      var last = session.lastDab;
      if(!last){ session.lastDab = { x: hit.worldX, z: hit.worldZ }; session.carry = 0; _dabAt(hit, e); return; }
      var ddx = hit.worldX - last.x, ddz = hit.worldZ - last.z, dist = Math.sqrt(ddx * ddx + ddz * ddz);
      if(dist <= 0) return;
      var t = spacing - session.carry, n2 = 0;
      while(t <= dist && n2 < 64){
        var f = t / dist;
        _dabAt({ worldX: last.x + ddx * f, worldZ: last.z + ddz * f, worldY: hit.worldY }, e);
        t += spacing; n2++;
      }
      if(n2 >= 64) t = dist + spacing;   //gave up on the rest of a wild jump: restart at the hit
      session.carry = spacing - (t - dist);
      session.lastDab = { x: hit.worldX, z: hit.worldZ };
    }

    //Paint Bucket on a texture layer. NOT a brush: one fill per click. The first dab decides
    //everything (mask, record, preview); later dabs only matter to a Gradient, whose END is
    //wherever the pointer is now. The preview re-applies from the pre-fill seed each time
    //(layer-bridge), coalesced to one per frame; endStroke flushes it so the store it
    //promotes is exactly the record it files.
    function _bucketDab(hit, e){
      if(!session.meta){
        var opts = P._strokeOpts(hit, e), f = opts.fill;
        if(f._mask && B.fillMask){
          var t0 = performance.now();
          var lid = (B.layers && B.layers.getActiveLayer && B.layers.getActiveLayer()) || null;
          var res = B.fillMask.build({
            layerId: lid && lid.id, plan: B._texFoldPlan ? B._texFoldPlan() : [], ctx: B._texReplayCtxPublic ? B._texReplayCtxPublic() : null,
            seedX: hit.worldX, seedZ: hit.worldZ, selection: opts.selection || null,
            region: f._mask.region, tol: f._mask.tol, sample: f._mask.sample });
          if(B._debug) console.info('[a-faraway-land fill] mask ' + (res ? res.asset.w + '×' + res.asset.h + ', ' + res.filled + ' cells' : 'none') +
                                    ' in ' + (performance.now() - t0).toFixed(0) + ' ms');
          if(res && res.filled === 0){
            B.hint('Nothing to fill there. Try a looser Tolerance.');
            session.cancelled = true; return;
          }
          if(res) session.fillMask = res.asset;
        }
        delete f._mask;
        opts.fillMask = session.fillMask || null;
        session.meta = {
          toolId: 'bucket', mode: B.ui.mode, radius: opts.radius, strength: opts.strength, flow: opts.opacity,
          invert: !!opts.invert, tipId: P._activeTipDesc().id, matIdx: (B.ui.toolValues && B.ui.toolValues.matIdx) || 0,
          selection: opts.selection || null, fill: f
        };
        session.dabs.push({ worldX: hit.worldX, worldZ: hit.worldZ, rotation: 0 });
        session.bucketOpts = opts;
        if(f.type === 'gradient'){
          f.gradient.x0 = f.gradient.x1 = hit.worldX; f.gradient.z0 = f.gradient.z1 = hit.worldZ;
          return;                                       //nothing to show until the drag has a length
        }
        if(B._previewTextureDab) B._previewTextureDab(hit, opts, session);
        return;
      }
      if(session.cancelled) return;
      var g = session.meta.fill.gradient;
      if(!g) return;
      g.x1 = hit.worldX; g.z1 = hit.worldZ;
      session.dabs[1] = { worldX: hit.worldX, worldZ: hit.worldZ, rotation: 0 };
      session.bucketHit = hit;
      if(!session.bucketRaf){
        session.bucketRaf = requestAnimationFrame(function(){ _bucketFlush(session); });
      }
    }
    function _bucketFlush(sess){
      if(!sess || !sess.bucketRaf) return;
      cancelAnimationFrame(sess.bucketRaf); sess.bucketRaf = 0;
      var g = sess.meta && sess.meta.fill && sess.meta.fill.gradient;
      if(!g || sess.cancelled) return;
      var dx = g.x1 - g.x0, dz = g.z1 - g.z0;
      if(dx * dx + dz * dz < 0.25 && !sess.bucketShown) return;   //< 0.5 m: still a click
      sess.bucketShown = true;
      if(B._previewTextureDab) B._previewTextureDab(sess.bucketHit, sess.bucketOpts, sess);
    }

    //One spaced dab at `hit` (worldX/worldZ). Everything a dab does lives here.
    function _dabAt(hit, e){
      //Mask edit: the dab paints the saved mask's grid (B._maskDab), never a layer. The bucket
      //paints nothing live — it fills on release (a drag sets a gradient's two ends).
      if(B._isMaskStroke && B._isMaskStroke()){
        var mo = P._strokeOpts(hit, e);
        if(mo.fill) delete mo.fill._mask;          //region fills (contiguous/similar) are layer-only
        if(B.ui.toolId !== 'bucket') B._maskDab(hit, mo, session);
        if(!session.meta){
          session.meta = { toolId: B.ui.toolId, mode: 'mask', radius: mo.radius, strength: mo.strength, flow: mo.opacity,
                           invert: !!mo.invert, hardness: mo.hardness, squareness: mo.squareness,
                           tipId: P._activeTipDesc().id, selection: mo.selection || null, fill: mo.fill || undefined };
        }
        session.dabs.push({ worldX: hit.worldX, worldZ: hit.worldZ, rotation: mo.tipRotation || 0 });
        return;
      }
      if(B.ui.mode === 'paint' && B.ui.toolId === 'bucket' && B._isTextureStroke && B._isTextureStroke()){
        _bucketDab(hit, e); return;
      }
      //Clone needs a source. The FIRST dab of the drag sets it up (_cloneBegin): the offset
      //source − here, and the active layer's frozen surface to copy from. Every dab first
      //freezes the composite under its footprint (the kernel works in layer space and needs
      //the other layers' share there — see stamp.js).
      if(B.ui.toolId === 'stamp'){
        if(!B._cloneSource){
          if(B._debug && !session._warnedNoSrc){ session._warnedNoSrc = true;
            console.warn('[a-faraway-land editor] Clone: Shift-click terrain to set a source first.'); }
          return;
        }
        if(!session.clone){
          session.clone = _cloneBegin(hit);
          if(!session.clone){ session.cloneFailed = true; }
        }
        if(session.cloneFailed) return;
        _cloneFreezeLive(session.clone, hit.worldX, hit.worldZ, B.paramMap.radius(B.ui.toolValues || {}));
        B._cloneLive = { x: hit.worldX + session.clone.offset.x, z: hit.worldZ + session.clone.offset.z };
        P._updateCloneMarker();
      }
      var opts = P._strokeOpts(hit, e);
      opts.dabGain = ALand.runtime.tools.DAB_GAIN;
      if(session.clone){ opts.cloneOffset = session.clone.offset; opts.cloneSourceSnapshot = session.clone.source; }
      //The lod neighbourhood tools read, frozen at the stroke's first dab (BrushEngine.
      //chooseSnapLod) and filed in the op so every replay reads the same surface.
      if(session.snapLod == null) session.snapLod = B.director.getBrushEngine().chooseSnapLod(opts.radius, hit.worldX, hit.worldZ);
      opts.snapLod = session.snapLod;
      //Texture-layer strokes paint COVERAGE, not the live height tiles. The committed
      //result is still produced by the op log + TextureCompositor on recompute, but for a
      //LIVE preview we fold the in-flight dabs into the splat on the GPU as they land
      //(B._previewTextureDab, wired by layer-bridge). The op log stays the authoring truth;
      //the preview is a transient, op-log-free fold that the release recompute supersedes.
      if(!(B._isTextureStroke && B._isTextureStroke())){
        var cmd = B.director.paintStroke(opts);
        if(cmd && cmd.patches) session.agg.add(cmd);
        //Live auto-texture: a height edit changes height-dependent material masks, so re-fold
        //this dab's footprint each frame (the GPU mask reads the just-updated height texture).
        if(B._onSculptDab) B._onSculptDab(hit, opts);
      } else if(B._previewTextureDab){
        B._previewTextureDab(hit, opts, session);
      }
      //Record the authoring-truth side of the stroke: capture the brush settings
      //once (first dab) + every dab's world position & rotation, so the op log can
      //replay this stroke deterministically later (see layer-bridge / LayerReplay).
      if(!session.meta){
        session.meta = {
          toolId: B.ui.toolId, mode: B.ui.mode,
          radius: opts.radius, strength: opts.strength, flow: opts.opacity, invert: !!opts.invert,
          hardness: opts.hardness, squareness: opts.squareness, params: opts.params,
          tipId: P._activeTipDesc().id,
          matIdx: (B.ui.toolValues && B.ui.toolValues.matIdx) || 0,
          //Frozen at the first dab so this stroke's op replays with the SAME clip it
          //was painted through (survives recompute / reload). Null when nothing selected.
          selection: opts.selection || null,
          dabGain: opts.dabGain,
          snapLod: opts.snapLod,
          cloneOffset: session.clone ? { x: session.clone.offset.x, z: session.clone.offset.z } : undefined,
          fill: opts.fill || undefined
        };
      }
      session.dabs.push({ worldX: hit.worldX, worldZ: hit.worldZ, rotation: opts.tipRotation || 0 });
    }

    //Objects mode: a left-down is a placement gesture, not a brush stroke. Place drops one
    //instance per click; Erase starts a brushed drag that deletes instances on release; Scale
    //Marker drops the reference gizmo.
    function objectDown(e){
      var c = canvas(); if(!c) return;
      var n = P._ndc(c, e); if(!n.inside) return;
      var hit = B.director.raycastTerrain(n.x, n.y);
      if(!hit) return;
      P._updateCursor(hit.worldX, hit.worldZ);
      if(B.ui.toolId === 'place'){ hit.worldX = B.snapWorld(hit.worldX); hit.worldZ = B.snapWorld(hit.worldZ); P._placeObjectAt(hit); }
      else if(B.ui.toolId === 'scaleref') P._placeScaleRef(hit);
      else if(B.ui.toolId === 'erase'){
        objSession = { dabs: [{ worldX: hit.worldX, worldZ: hit.worldZ }], radius: B.paramMap.radius(B.ui.toolValues || {}), shape: P._eraseShape() };
        if(B._previewEraseHide) B._previewEraseHide(objSession.dabs, objSession.radius, objSession.shape);
        try{ canvas().setPointerCapture(e.pointerId); }catch(_){}
      }
      else if(B.ui.toolId === 'line'){
        //Click-drag a straight run: anchor here, the drag previews instances along it.
        lineSession = { start: { x: hit.worldX, z: hit.worldZ }, end: { x: hit.worldX, z: hit.worldZ } };
        try{ canvas().setPointerCapture(e.pointerId); }catch(_){}
      }
      else if(B.ui.toolId === 'scatter'){
        scatterSession = P._newScatterSession(hit);
        //Clear first, then append: this is the start of a stroke, so whatever ghost the hover
        //left behind is not part of it.
        if(B._clearObjectPreview) B._clearObjectPreview();
        if(B._previewObjectsAppend) B._previewObjectsAppend(P._scatterDab(scatterSession, hit));
        P._startScatterFill(scatterSession, hit);
        try{ canvas().setPointerCapture(e.pointerId); }catch(_){}
      }
      else if(B.ui.toolId === 'path'){
        //Each click drops a polyline point; double-click / Enter commits, Escape cancels. Skip
        //a point that's essentially on top of the previous one (also absorbs the dblclick's pair).
        if(!pathSession) pathSession = { points: [] };
        var pts = pathSession.points, last = pts[pts.length - 1];
        if(!last || Math.abs(hit.worldX - last.x) + Math.abs(hit.worldZ - last.z) > 2) pts.push({ x: hit.worldX, z: hit.worldZ });
        if(B._previewObjects) B._previewObjects(P._lineInstances(P._curvePoints(pts.concat([{ x: hit.worldX, z: hit.worldZ }]))));
      }
    }

    //Start a direct drag-move of ONE just-picked emitter (or one line node). Shared by the
    //Select tool and the placement tools' grab-beats-place path. pick = {items:[{layerId,id}],
    //nodeIndex} (the sound provider's shape).
    function _startSoundDrag(pick, hit, e){
      var it = pick.items[0];
      var inst = B.soundInstancesByIds ? B.soundInstancesByIds(it.layerId, [it.id])[0] : null;
      if(!inst) return;
      soundDragSession = {
        layerId: it.layerId, id: it.id,
        nodeIndex: (pick.nodeIndex != null ? pick.nodeIndex : null),
        orig: inst, origPoints: inst.points ? inst.points.map(function(p){ return p.slice(); }) : null,
        startX: hit ? hit.worldX : null, startZ: hit ? hit.worldZ : null,
        dx: 0, dz: 0, moved: false
      };
      var c = canvas();
      try{ c && c.setPointerCapture(e.pointerId); }catch(_){}
    }

    //Ambience mode: pure brush, no selection and nothing to place — the bed is the active
    //layer, so a drag is unambiguously "paint this layer's region".
    function bedDown(e){
      var c = canvas(); if(!c) return;
      var n = P._ndc(c, e); if(!n.inside) return;
      //Bucket is a CLICK, not a drag — it needs no terrain hit at all, so it fires before the
      //raycast (clicking past the horizon should still fill).
      if(B.ui.toolId === 'bedFill'){
        var bed = P._activeBedLayer();
        if(!bed){ B.hint('Select a bed layer first.'); return; }
        var tv = B.ui.toolValues || {};
        if(B._fileSoundFill) B._fileSoundFill(bed.id, !!(e && (e.shiftKey || e.altKey)), B.paramMap.strength(tv));
        return;
      }
      var hit = B.director.raycastTerrain(n.x, n.y);
      if(!hit) return;
      P._updateCursor(hit.worldX, hit.worldZ);
      P._startBedPaint(hit, e);
    }

    //Sound mode: emitters are placed objects. point/listener drop on click; lineEmit
    //click-drags a straight source (committed on release). Selection/transform tools route
    //through the shared SEL gesture engine (selDown) — this handles PLACEMENT clicks only,
    //with a grab-beats-place pick so clicking a marker never stacks a new emitter on it.
    function soundDown(e){
      var c = canvas(); if(!c) return;
      var n = P._ndc(c, e); if(!n.inside) return;
      var hit = B.director.raycastTerrain(n.x, n.y);
      var pick = P.SEL.sound.pick(n, hit);
      if(pick){
        P._setSoundSelection(pick.items, null, pick.nodeIndex);
        _startSoundDrag(pick, hit, e);
        return;
      }
      if(!hit) return;
      P._updateCursor(hit.worldX, hit.worldZ);
      var t = B.ui.toolId;
      if(t === 'point'){ hit.worldX = B.snapWorld(hit.worldX); hit.worldZ = B.snapWorld(hit.worldZ); P._placeEmitterAt(hit, 'point'); }
      else if(t === 'lineEmit'){
        //Click-to-drop (mirrors the objects Path tool): each click appends a control point;
        //double-click / Enter commits, Escape cancels. Skip a point on top of the previous
        //one (also absorbs the dblclick's pair). Node y = terrain height (node drags re-sample).
        if(!soundLineSession) soundLineSession = { points: [] };
        var pts = soundLineSession.points, last = pts[pts.length - 1];
        if(!last || Math.abs(hit.worldX - last[0]) + Math.abs(hit.worldZ - last[2]) > 2){
          pts.push([hit.worldX, B.director.getHeightAt(hit.worldX, hit.worldZ), hit.worldZ]);
        }
        _soundLineGhost([hit.worldX, 0, hit.worldZ]);
      }
    }

    //Apply the in-flight drag to a clone of the ORIGINAL instance (never the live fold —
    //deltas always measure from the grab point, so the preview can't accumulate). Line node
    //drags move one control point; whole-line drags shift anchor + every point; the anchor
    //(x,z) tracks the points' midpoint so export/pick stay coherent.
    function _applySoundDrag(c, s){
      if(s.origPoints){
        var pts = s.origPoints.map(function(p){ return p.slice(); });
        if(s.nodeIndex != null && pts[s.nodeIndex]){
          pts[s.nodeIndex][0] += s.dx; pts[s.nodeIndex][2] += s.dz;
          if(B.director && B.director.getHeightAt) pts[s.nodeIndex][1] = B.director.getHeightAt(pts[s.nodeIndex][0], pts[s.nodeIndex][2]);
        } else {
          for(var i = 0; i < pts.length; i++){ pts[i][0] += s.dx; pts[i][2] += s.dz; }
        }
        c.points = pts;
        var mx = 0, mz = 0;
        for(var j = 0; j < pts.length; j++){ mx += pts[j][0]; mz += pts[j][2]; }
        c.x = mx / pts.length; c.z = mz / pts.length;
      } else {
        c.x = s.orig.x + s.dx; c.z = s.orig.z + s.dz;
      }
    }

    //Start a direct drag-move of ONE just-picked light — or, when the pick landed on a spot's
    //aim handle, an aim drag (yaw + pitch follow the cursor's terrain hit). Shared by the
    //Select tool path (via SEL.lighting) and the placement tools' grab-beats-place path.
    function _startLightDrag(pick, hit, e){
      var it = pick.items[0];
      var inst = B.lightInstancesByIds ? B.lightInstancesByIds(it.layerId, [it.id])[0] : null;
      if(!inst) return;
      //An attached light drags in WORLD coordinates: re-based onto its parent's current pose
      //(same place, own fields world again) — see B._rebaseLight.
      if(inst.attach && B._rebaseLight) inst = B._rebaseLight(inst);
      var mode = (pick.handle === 'aim') ? 'aim' : 'move';
      var ly = (inst.yMode === 'absolute') ? (inst.yAbs || 0)
             : B.director.getHeightAt(inst.x, inst.z) + (inst.yOffset || 0);
      lightDragSession = {
        mode: mode, layerId: it.layerId, id: it.id, orig: inst,
        lx: inst.x, ly: ly, lz: inst.z,
        startX: hit ? hit.worldX : null, startZ: hit ? hit.worldZ : null,
        dx: 0, dz: 0, rotationY: inst.rotationY || 0, aimPitch: inst.aimPitch, moved: false
      };
      var c = canvas();
      try{ c && c.setPointerCapture(e.pointerId); }catch(_){}
    }

    //Light mode: lights are placed objects. rtLight/giSource drop on click; clicking an
    //existing gizmo grabs it instead (grab-beats-place, mirrors soundDown); grabbing a spot's
    //aim handle starts an aim drag. Selection/transform tools route through selDown.
    function lightDown(e){
      var c = canvas(); if(!c) return;
      var n = P._ndc(c, e); if(!n.inside) return;
      var hit = B.director.raycastTerrain(n.x, n.y);
      var pick = P.SEL.lighting.pick(n, hit);
      if(pick){
        P._setLightSelection(pick.items, null);
        _startLightDrag(pick, hit, e);
        return;
      }
      if(!hit) return;
      P._updateCursor(hit.worldX, hit.worldZ);
      if(B._placeLight) B._placeLight(P._newLight(B.snapWorld(hit.worldX), B.snapWorld(hit.worldZ)));
    }

    //Apply the in-flight light drag to a clone of the ORIGINAL instance (deltas measure from
    //the grab point — the preview can't accumulate). Aim drags rewrite yaw/pitch instead.
    function _applyLightDrag(c, s){
      //A re-based (attached) original carries world x/z/yaw and a fresh attach frame: take
      //them all, or the patch would mix the stored frame with world deltas.
      if(s.orig.attach){ c.x = s.orig.x; c.z = s.orig.z; c.rotationY = s.orig.rotationY; c.attach = s.orig.attach; }
      if(s.mode === 'aim'){
        c.rotationY = s.rotationY;
        c.aimPitch = s.aimPitch;
      } else {
        c.x = s.orig.x + s.dx; c.z = s.orig.z + s.dz;
      }
    }

    //Water mode: intent placements for the Solve Water bake. Each click drops one marker
    //carrying its tool's authored values (level in world-Y meters, discharge as the Flow
    //Volume %, absorb %) — the solve converts to engine units at gather time, so editing
    //a marker later (future SEL pass) needs no re-baking of stored payloads.
    //Navmesh mode: walk/block/sink paint = brush drags filing ONE 'paint' op on release
    //(the water-mask idiom — dabs on the navmesh layer's op log, undo/save free);
    //spawn = click-to-drop a marker instance. Alt/Ctrl flips paint to erase.
    function navDown(e){
      var c = canvas(); if(!c) return;
      var n = P._ndc(c, e); if(!n.inside) return;
      var hit = B.director.raycastTerrain(n.x, n.y);
      if(!hit) return;
      P._updateCursor(hit.worldX, hit.worldZ);
      var tv = B.ui.toolValues || {};
      var t = B.ui.toolId;
      if(t === 'walkPaint' || t === 'blockPaint' || t === 'sinkPaint'){
        navPaintSession = { baseId: t,
                            dabs: [{ worldX: hit.worldX, worldZ: hit.worldZ }],
                            radius: B.paramMap.radius(tv),
                            erase: !!(e.shiftKey || e.altKey),
                            sinkDepthM: (t === 'sinkPaint') ? ((tv.sinkDepth != null ? tv.sinkDepth : 20) / 100) : null };
        if(B._navPaintDab) B._navPaintDab(t, hit.worldX, hit.worldZ, navPaintSession.radius, navPaintSession.erase);
        try{ c.setPointerCapture(e.pointerId); }catch(_){}
        return;
      }
      if(t === 'spawn'){
        var id = 'nav-' + Date.now().toString(36) + '-' + ((Math.random() * 1e6) | 0);
        if(B._placeNavMarker) B._placeNavMarker({
          id: id, navKind: 'spawn',
          label: (tv.mlabel !== 'Off') ? ('spawn ' + ((B._navSpawns ? B._navSpawns().length : 0) + 1)) : '',
          x: B.snapWorld ? B.snapWorld(hit.worldX) : hit.worldX,
          z: B.snapWorld ? B.snapWorld(hit.worldZ) : hit.worldZ
        });
        return;
      }
    }

    function waterDown(e){
      var c = canvas(); if(!c) return;
      var n = P._ndc(c, e); if(!n.inside) return;
      var hit = B.director.raycastTerrain(n.x, n.y);
      if(!hit) return;
      P._updateCursor(hit.worldX, hit.worldZ);
      var tv = B.ui.toolValues || {};
      var t = B.ui.toolId;
      //Dry Zone / Lake Paint: brush drags, not markers — accumulate dabs, file ONE
      //'paint' op on release. The Mode seg picks paint/erase; Alt/Ctrl flips to erase.
      if(t === 'dryZone' || t === 'lakePaint'){
        var modeErase = t === 'lakePaint' ? tv.lakeMode === 'Erase' : tv.dryMode === 'Restore';
        dryZoneSession = { baseId: t,
                           dabs: [{ worldX: hit.worldX, worldZ: hit.worldZ }],
                           radius: B.paramMap.radius(tv),
                           erase: modeErase || !!(e.shiftKey || e.altKey) };
        try{ c.setPointerCapture(e.pointerId); }catch(_){}
        return;
      }
      //Edit-in-place before the SEL-provider pass lands: Alt+click near a marker deletes
      //it; a grab on a SAME-KIND marker starts a drag-move (browser round 4: "the lake
      //is hard to move along x/z") — release without moving = the old retune-to-sliders
      //click. Either way one undoable place-with-same-id op, never a stacked twin.
      var near = B._waterIntentAt ? B._waterIntentAt(hit.worldX, hit.worldZ, 8) : null;
      if(near && (e.shiftKey || e.altKey)){ B._eraseWaterIntent(near.layerId, near.id); return; }   //Shift = alternate action (Alt alias)
      var kindOf = { lake: 'lake', waterSource: 'source', waterSink: 'sink' };
      if(near && near.inst.waterKind === kindOf[t]){
        var upd = Object.assign({}, near.inst);
        if(t === 'lake' && tv.lakeLevel != null) upd.levelM = tv.lakeLevel;
        else if(t === 'waterSource' && tv.flowVolume != null) upd.flowVolume = tv.flowVolume;
        else if(t === 'waterSink'){
          if(tv.absorbRate != null) upd.absorbRate = tv.absorbRate;
          if(tv.mWidth != null) upd.radiusM = tv.mWidth / 2;
        }
        waterDragSession = { layerId: near.layerId, inst: near.inst, retune: upd,
                             startX: hit.worldX, startZ: hit.worldZ, dx: 0, dz: 0, moved: false };
        try{ c.setPointerCapture(e.pointerId); }catch(_){}
        return;
      }
      var inst = {
        id: 'wtr-' + (B._wtrSeq = (B._wtrSeq || 0) + 1) + '-' + ((Math.random() * 1e6) | 0),
        x: B.snapWorld(hit.worldX), z: B.snapWorld(hit.worldZ)
      };
      if(t === 'lake'){
        inst.waterKind = 'lake';
        //Default the level a couple of meters above the clicked ground so a bare click
        //always makes water; the slider (world-Y meters) overrides.
        inst.levelM = (tv.lakeLevel != null) ? tv.lakeLevel
                    : Math.round(B.director.getHeightAt(inst.x, inst.z) + 3);
      } else if(t === 'waterSource'){
        inst.waterKind = 'source';
        if(tv.flowVolume != null) inst.flowVolume = tv.flowVolume;
      } else if(t === 'waterSink'){
        inst.waterKind = 'sink';
        if(tv.absorbRate != null) inst.absorbRate = tv.absorbRate;
        if(tv.mWidth != null) inst.radiusM = tv.mWidth / 2;
      } else return;
      if(B._placeWaterIntent) B._placeWaterIntent(inst);
    }

    //Geom/Paint Selection draw tools: a left-down starts a Marquee rectangle or a Lasso
    //polyline (no brush kernel). The drag previews the shape; release folds it into
    //B.selection. Transform tools (move/rotate/scale/duplicate) capture here too but are
    //wired by the floating-transform pass.
    function selectionDown(e){
      var c = canvas(); if(!c) return;
      var n = P._ndc(c, e); if(!n.inside) return;
      var hit = B.director.raycastTerrain(n.x, n.y);
      if(!hit) return;
      //Shift adds to / Ctrl removes from the current mask for this draw (overrides the mode Seg).
      var forceOp = e.shiftKey ? 'add' : (e.ctrlKey ? 'sub' : null);
      if(B.ui.toolId === 'marquee'){
        var a = { x: P._selSnap(hit.worldX), z: P._selSnap(hit.worldZ) };
        selSession = { kind: 'rect', a: a, b: a, forceOp: forceOp };
        P._updateSelectionOverlay(P._rectShape(a, a));
        try{ canvas().setPointerCapture(e.pointerId); }catch(_){}
      } else if(B.ui.toolId === 'lasso'){
        selSession = { kind: 'lasso', pts: [ { x: hit.worldX, z: hit.worldZ } ], forceOp: forceOp };
        P._updateSelectionOverlay(P._lassoShape(selSession.pts));
        try{ canvas().setPointerCapture(e.pointerId); }catch(_){}
      } else if(P._isTransformTool()){
        //Shift-click with Rotate/Scale drops the PIVOT CURSOR instead of starting a drag, and
        //switches Pivot to Cursor so the next drag uses it.
        var tid = B.ui.toolId;
        if((tid === 'rotate' || tid === 'scale') && (e.shiftKey || e.altKey)){
          B.setPivotCursor(hit.worldX, hit.worldZ);
          return;
        }
        transformDown(e);
      }
    }

    //Selection + transform gestures for DISCRETE instances (the analogue of selectionDown),
    //shared by objects and sound via the SEL provider table. Select / Marquee build the
    //provider's selection; the transform tools drag it about its pivot — with the green
    //vertical axis (→ yOffset) and amber knob (→ move the pivot) grabbable as gizmo handles.
    function selDown(prov, e){
      var c = canvas(); if(!c) return;
      var n = P._ndc(c, e); if(!n.inside) return;
      var hit = B.director.raycastTerrain(n.x, n.y);
      //"Attach to object" armed (LightInspector): this click picks the nearest object and
      //anchors every selected light to it (one undoable patch per layer). A miss cancels.
      //Attach tool (or the legacy armed one-shot): anchor the selected light(s) to an object.
      //Workflow — pick the light (a click with no object under it selects it), then click its
      //host object to attach. Clicking empty ground clears. Detach lives in the Light inspector.
      if(prov.kind === 'lighting' && (B._lightAttachArmed || B.ui.toolId === 'attach')){
        //A click ON a light marker always (re)picks the light — otherwise a light standing
        //next to its host could never be selected, the click would attach it instead.
        //Marker ray ONLY: prov.pick's ground fallback (nearest light within 2.5 m) would steal
        //a click on an object standing next to the light.
        var LGz = ALand.runtime.LightGizmos;
        var lpk = (LGz && LGz.pick) ? LGz.pick(B.director, P._objRay(n)) : null;
        if(lpk && !lpk.handle){
          prov.setSel([{ layerId: lpk.layerId, id: lpk.lightId }], null);
          if(B.onChange) B.onChange();
          return;
        }
        //The object actually under the cursor (mesh ray, terrain-occlusion checked; nearest
        //origin within 5 m as the fallback) — not merely the nearest origin, which missed any
        //click on a big object's body.
        var oid = P._pickObjectId ? P._pickObjectId(n, hit) : null;
        var olayer = (oid != null && B._objectLayerOf) ? B._objectLayerOf(oid) : null;
        var parent = (olayer != null && B._resolveLightAttach) ? B._resolveLightAttach(olayer, oid) : null;
        if(P._lightItems().length && parent && B.patchLightInstances){
          B._lightAttachArmed = false;
          var LT = ALand.core.lights;
          var lgroups = P._lightItemsByLayer(P._lightItems());
          for(var lg = 0; lg < lgroups.length; lg++){
            B.patchLightInstances(lgroups[lg].layerId, lgroups[lg].ids, function(c){
              //Where the light IS right now (riding its old parent, if any) — attaching
              //records the offset from the new parent, so the light does not jump.
              var cur = B._lightWorldPos(c);
              if(c.attach){
                c.x = cur.x; c.z = cur.z; c.rotationY = (c.rotationY || 0) + (cur.dYaw || 0);
              }
              c.attach = LT.attachRecord(olayer, oid, parent, c, cur.y);
            });
          }
          B.hint('Attached: the light now rides that object. Detach from the Light panel.');
          if(B.onChange) B.onChange();
          return;
        }
        if(!P._lightItems().length) B.hint('Pick a light first, then click the object to attach it to.');
        else if(!parent) prov.clear();
        if(B.onChange) B.onChange();
        return;
      }
      //"Move hotspot" armed: this click only relocates the pivot (keeps the selection + tool).
      if(B._objPivotArmed){
        B._objPivotArmed = false;
        if(hit) B.setPivotCursor(hit.worldX, hit.worldZ);
        if(B.onChange) B.onChange();
        return;
      }
      var forceOp = e.shiftKey ? 'add' : (e.ctrlKey ? 'sub' : null);
      var combine = P._objCombineOp(forceOp);   //modifier wins, else the Mode button
      var tool = B.ui.toolId;
      //Objects ▸ Link picks like Pick (Shift adds, Ctrl removes); the Link / Unlink button in
      //its panel does the deed.
      if(tool === 'select' || tool === 'link'){
        var picked = prov.pick(n, hit);
        //Sound keeps its direct-manipulation grab: an unmodified click on a marker selects it
        //AND starts a drag-move (incl. single line-node grabs). Modifier clicks only combine.
        if(picked && prov.kind === 'sound' && !combine){
          P._setSoundSelection(picked.items, null, picked.nodeIndex);
          _startSoundDrag(picked, hit, e);
          return;
        }
        //Lights too (incl. the spot aim-handle grab, which starts an aim drag instead).
        if(picked && prov.kind === 'lighting' && !combine){
          P._setLightSelection(picked.items, null);
          _startLightDrag(picked, hit, e);
          return;
        }
        //Routes: an unmodified click on a node SPHERE selects the route AND grabs that
        //node (same drag the road tool gives — release re-solves + re-carves). A body
        //click just selects the route.
        if(picked && prov.kind === 'paths' && !combine && picked.nodeIndex != null){
          P._setRouteSelection(picked.items, null, picked.nodeIndex);
          var rdefs = B.routeDefs ? B.routeDefs() : {};
          var rpid = (typeof picked.items[0] === 'object') ? picked.items[0].id : picked.items[0];
          var rdef = rdefs[rpid];
          if(rdef){
            routeDragSession = { pathId: rpid, nodeIndex: picked.nodeIndex,
              points: rdef.points.map(function(p){ return { x: p.x, y: p.y || 0, z: p.z, sink: p.sink }; }), moved: false };
            try{ canvas().setPointerCapture(e.pointerId); }catch(_){}
          }
          return;
        }
        if(picked) prov.setSel(picked.items, combine);
        else if(!combine) prov.clear();
        return;
      }
      if(tool === 'marquee'){
        if(!hit) return;
        var a = { x: hit.worldX, z: hit.worldZ };
        objSelSession = { prov: prov, a: a, b: a, forceOp: combine };   //effective combine op (modifier or Mode)
        P._updateSelectionOverlay(P._rectShape(a, a));
        try{ canvas().setPointerCapture(e.pointerId); }catch(_){}
        return;
      }
      //Transform tools. The GIZMO HANDLES win the click outright — they're drawn on top of the
      //scene, so picking first would let whatever instance sits behind the pivot knob steal the
      //grab and re-select itself.
      var handle = P._objGizmoPick(n);
      if(!handle){
        //DIRECT MANIPULATION: clicking an instance that isn't in the current selection selects
        //it AND starts the drag in the same gesture — no round trip through the Pick tool just
        //to grab a different object. Clicking something already selected (or empty ground, which
        //is how you grab a lever arm for rotate/scale) drags what's selected. A modifier click
        //still means "combine the selection", so it never starts a drag.
        var pk = prov.pick(n, hit);
        //Shift-click EMPTY ground with Rotate/Scale drops the pivot cursor, as it does on terrain.
        //(Shift-click on an object still adds it to the selection.)
        if(!pk && hit && e.shiftKey && (tool === 'rotate' || tool === 'scale')){
          B.setPivotCursor(hit.worldX, hit.worldZ);
          return;
        }
        if(pk && combine){
          prov.setSel(pk.items, combine);
          if(B.onChange) B.onChange();
          return;
        }
        //A light's AIM sphere is a handle, not a body: grabbing it under Move/Rotate re-aims the
        //light (the same drag the Pick tool gives) instead of dragging the light itself. Without
        //this, the handle would translate the very light it's supposed to point.
        if(pk && pk.handle === 'aim' && prov.kind === 'lighting' && (tool === 'move' || tool === 'rotate')){
          P._setLightSelection(pk.items, null);
          _startLightDrag(pk, hit, e);
          return;
        }
        if(pk && !P._selHasItems(prov, pk.items)){
          prov.setSel(pk.items, null);
          prov.recenter();            //pivot follows the newly grabbed instance
          if(B.onChange) B.onChange();
        }
      }
      if(!prov.active()) return;      //empty ground, nothing selected: nothing to transform
      P._selSyncPivot(prov);
      if(!prov.pivot()) prov.recenter();
      var pivot = prov.pivot(); if(!pivot) return;
      var ids = prov.selIds();
      //Move tool with Axis=Y IS a vertical drag when the selection can move vertically (no
      //arrow needed — the arrow only earns its place in Free, where the ground-drag is X/Z).
      var axisY = (tool === 'move' && (B.ui.toolValues && B.ui.toolValues.axis) === 'Y' && prov.verticalOK());
      //World-space centre of the gizmo — the origin every handle's drag plane is built through.
      var pv3 = new THREE.Vector3(pivot.x, (pivot.y != null ? pivot.y : B.director.getHeightAt(pivot.x, pivot.z)), pivot.z);
      if(handle && handle.kind === 'translate'){
        //Constrain to one world axis: intersect the pointer ray with the plane that contains the
        //axis and faces the camera, and measure how far along the axis the hit slid.
        var tdir = P._gzAxisDir(handle.axis, 'move'), tpl = P._gzAxisPlane(tdir, pv3);
        var tsp = P._gzRayPlane(n, tpl); if(!tsp) return;
        //`local` is resolved ONCE at grab time, not read per move: flipping the Space option
        //mid-drag would otherwise reinterpret the gesture underneath the user.
        objXfSession = { prov: prov, kind: 'axisT', isDup: (tool === 'duplicate'), ids: ids, pivot: pivot,
                         axis: handle.axis, axisDir: tdir, plane: tpl, startPoint: tsp,
                         local: P._gzMoveIsLocal() && !!P._gzFrameQuat(false), payload: null };
      } else if(handle && handle.kind === 'plane'){
        var pax = handle.axis;
        var pnrm = P._gzAxisDir(pax.indexOf('x') < 0 ? 'x' : (pax.indexOf('y') < 0 ? 'y' : 'z'), 'move');
        var ppl = P._gzPlaneThrough(pnrm, pv3);
        var psp = P._gzRayPlane(n, ppl); if(!psp) return;
        objXfSession = { prov: prov, kind: 'planeT', isDup: (tool === 'duplicate'), ids: ids, pivot: pivot,
                         axis: pax, plane: ppl, startPoint: psp,
                         //The plane's two in-plane axes, needed to snap a local drag along them.
                         uDir: P._gzAxisDir(pax.charAt(0), 'move'), vDir: P._gzAxisDir(pax.charAt(1), 'move'),
                         local: P._gzMoveIsLocal() && !!P._gzFrameQuat(false), payload: null };
      } else if(handle && handle.kind === 'rotate'){
        var rdir = P._gzAxisDir(handle.axis, 'rotate'), rpl = P._gzPlaneThrough(rdir, pv3);
        var rb = P._gzBasis(rdir);
        var reDot = rdir.dot(P._gzEyeDir(pv3));
        var rsp = P._gzRayPlane(n, rpl);
        objXfSession = { prov: prov, kind: 'arcR', ids: ids, pivot: pivot, axis: handle.axis,
                         plane: rpl, center: pv3, tangent: rb[0], bitangent: rb[1], payload: null };
        //Ring seen nearly edge-on (or the ray misses its plane): measure the turn on SCREEN for the
        //whole drag, so it can neither freeze nor jump mid-gesture. Plane angles are CCW seen from
        //+axis, screen angles CCW seen from the eye — the sign is which side of the ring we're on.
        var rso = (Math.abs(reDot) < 0.2 || !rsp) ? pv3.clone().project(B.director.camera) : null;
        var rsa = rso ? P._gzScreenAngle(n, rso) : null;
        if(rso && rsa != null){
          objXfSession.screen = true; objXfSession.originNDC = { x: rso.x, y: rso.y };
          objXfSession.screenSign = (reDot >= 0) ? 1 : -1; objXfSession.startAngle = rsa;
        } else if(rsp){
          objXfSession.startAngle = P._gzAngleIn(rsp, pv3, rb[0], rb[1]);
        } else { objXfSession = null; return; }
      } else if(handle && handle.kind === 'scale' && handle.axis !== 'uniform'){
        var sdir = P._gzAxisDir(handle.axis, 'scale'), spl = P._gzAxisPlane(sdir, pv3);
        var ssp = P._gzRayPlane(n, spl); if(!ssp) return;
        //Grabbing exactly at the pivot would make the ratio's denominator zero and turn the
        //first pixel of drag into a huge factor — floor it, keeping the sign.
        var raw = P._gzProject(ssp, pv3, sdir);
        var sgn = (raw < 0) ? -1 : 1;
        objXfSession = { prov: prov, kind: 'axisS', ids: ids, pivot: pivot, axis: handle.axis,
                         axisDir: sdir, plane: spl, center: pv3,
                         startProj: sgn * Math.max(Math.abs(raw), P._selMinR()), payload: null };
      } else if(handle && handle.kind === 'scale'){
        //Uniform scale is measured in SCREEN space (see _selXfMove) — project the gizmo origin
        //to NDC once and take radius ratios against it.
        var sp = pv3.clone().project(B.director.camera);
        var sd = Math.sqrt((n.x - sp.x) * (n.x - sp.x) + (n.y - sp.y) * (n.y - sp.y));
        objXfSession = { prov: prov, kind: 'cageS', ids: ids, pivot: pivot,
                         originNDC: { x: sp.x, y: sp.y }, startDist: Math.max(0.04, sd), payload: null };
      } else if((handle && handle.kind === 'pivot')){
        objXfSession = { prov: prov, kind: 'pivot', ids: ids, pivot: pivot };
      } else if(axisY){
        objXfSession = { prov: prov, kind: 'vertical', ids: ids, pivot: pivot, startY: P._objVerticalAt(n, pivot) };
      } else {
        //Anchor the drag on the PIVOT PLANE, the same surface _selXfMove measures against —
        //mixing a terrain-hit anchor with plane-tracked motion would offset every drag by the
        //slope under the cursor.
        var anchor = P._selPlaneAt(n, pivot) || hit; if(!anchor) return;
        var adx = anchor.worldX - pivot.x, adz = anchor.worldZ - pivot.z;
        objXfSession = {
          prov: prov, kind: (tool === 'duplicate') ? 'move' : tool, isDup: (tool === 'duplicate'),
          ids: ids, pivot: pivot, start: { x: anchor.worldX, z: anchor.worldZ },
          startAng: Math.atan2(adz, adx),
          //A real floor, not 0.5: grabbing near the pivot used to make the very first pixel of
          //a Scale drag a huge factor (dist/0.5), which is most of what "it zips around" was.
          startDist: Math.max(P._selMinR(), Math.sqrt(adx * adx + adz * adz)),
          payload: null
        };
        //Camera low and level over a ground ROTATE: the pivot plane is seen edge-on, so its hit
        //runs to the horizon (or misses) and the turn froze. Measure on screen instead. The ground
        //angle atan2(dz, dx) runs CLOCKWISE seen from above, hence the sign flip when the eye is up.
        if(objXfSession.kind === 'rotate'){
          var gEye = P._gzEyeDir(pv3);
          if(Math.abs(gEye.y) < 0.2 || !P._selPlaneAt(n, pivot)){
            var gso = pv3.clone().project(B.director.camera), gsa = P._gzScreenAngle(n, gso);
            if(gsa != null){
              objXfSession.screen = true; objXfSession.originNDC = { x: gso.x, y: gso.y };
              objXfSession.screenSign = (gEye.y >= 0) ? -1 : 1; objXfSession.startAngle = gsa;
            }
          }
        }
      }
      try{ canvas().setPointerCapture(e.pointerId); }catch(_){}
    }

    //Begin a transform drag. No handle grab — the active tool decides the affine
    //(Move/Duplicate=translate, Rotate=spin, Scale=grow) and the down-point is the drag
    //anchor. Freezes the source region (height only) so the live preview resamples a stable
    //copy, and records the pivot (the selection centre) for the drag maths.
    function transformDown(e){
      var c = canvas(); if(!c) return;
      var n = P._ndc(c, e); if(!n.inside) return;
      var SM = ALand.runtime.tools.SelectionMask;
      //Nothing selected ⇒ act on EVERYTHING: an implicit hard-edged rect over the whole
      //world. It is NOT written to B.selection, so no marquee appears and the next drag
      //is again "all" (see endStroke).
      var sel = B.selection, implicitAll = false;
      if(!SM.isActive(sel)){
        var ws = B.getWorldSize(); if(!ws) return;
        sel = { shapes: [ { kind: 'rect', op: 'add', feather: 0, minX: 0, minZ: 0, maxX: ws[0], maxZ: ws[1] } ] };
        implicitAll = true;
      }
      var handle = P._toolHandle();
      var hit = B.director.raycastTerrain(n.x, n.y);
      if(!hit) return;
      var b = SM.bounds(sel);
      var pivotX = (b.minX + b.maxX) / 2, pivotZ = (b.minZ + b.maxZ) / 2;
      //Pivot "Cursor": rotate/scale about the placed pivot cursor (unplaced ⇒ the centre).
      if(P._toolHandle() !== 'move' && P._pivotIsCursor() && B._pivotCursor){ pivotX = B._pivotCursor.x; pivotZ = B._pivotCursor.z; }
      var isPaint = (B.ui.mode === 'paint');
      var engine = B.director.getBrushEngine();
      //Height: edit the ACTIVE LAYER's own relief (its isolated surface), never the
      //composite — otherwise every other visible layer gets moved too and its negative
      //image is filed into this layer (see B._transformLayerField).
      var field = null;
      if(!isPaint){
        var lf = B._transformLayerField ? B._transformLayerField() : { error: 'no layer bridge' };
        if(lf.error){ console.info('[a-faraway-land] transform: ' + lf.error); return; }
        field = lf.field;
      }
      var source = (!isPaint && engine._buildRegionSource) ? engine._buildRegionSource(field, b.minX, b.minZ, b.maxX, b.maxZ) : null;
      xfSession = {
        handle: handle, isPaint: isPaint, engine: engine, field: field, source: source,
        origSelection: sel, implicitAll: implicitAll, pivotX: pivotX, pivotZ: pivotZ,
        start: { x: hit.worldX, z: hit.worldZ },
        startAng: Math.atan2(hit.worldZ - pivotZ, hit.worldX - pivotX),
        startDist: Math.max(0.5, Math.sqrt((hit.worldX - pivotX) * (hit.worldX - pivotX) + (hit.worldZ - pivotZ) * (hit.worldZ - pivotZ))),
        mode: (B.ui.toolId === 'duplicate') ? 'duplicate' : 'move',
        scaleAxes: (B.ui.toolValues && B.ui.toolValues.scaleAxes) || (isPaint ? 'XZ' : 'XYZ'),
        prevCmd: null, lastParams: null
      };
      try{ canvas().setPointerCapture(e.pointerId); }catch(_){}
    }

    //Affine params for the current pointer position, per grabbed handle.
    function _xfParams(hit){
      var s = xfSession, p = { dx: 0, dz: 0, angle: 0, scale: 1, scaleX: 1, scaleZ: 1, scaleY: 1 };
      if(s.handle === 'move'){
        //Land the dragged point on the global snap grid (no-op when Snap is Free).
        p.dx = B.snapWorld(hit.worldX) - s.start.x; p.dz = B.snapWorld(hit.worldZ) - s.start.z;
      }
      else if(s.handle === 'rotate'){
        //Snap to Angle / Angle Step / Angle Start — the same rule the object gizmo uses.
        p.angle = P._gzSnapAngle(Math.atan2(hit.worldZ - s.pivotZ, hit.worldX - s.pivotX) - s.startAng);
      }
      else if(s.handle === 'scale'){
        //Scale Axes (tool option): which of X / Z (footprint) and Y (relief height) the drag
        //grows. A single footprint axis measures the drag ALONG that axis; the rest use the
        //radial distance from the pivot. Paint has no height, so Y is dropped there.
        var ax = s.scaleAxes, r;
        if(ax === 'X' || ax === 'Z'){
          var k = (ax === 'X') ? 'worldX' : 'worldZ', c = (ax === 'X') ? s.pivotX : s.pivotZ;
          r = Math.abs(hit[k] - c) / Math.max(0.5, Math.abs(s.start[ax === 'X' ? 'x' : 'z'] - c));
        } else {
          r = Math.sqrt((hit.worldX - s.pivotX) * (hit.worldX - s.pivotX) + (hit.worldZ - s.pivotZ) * (hit.worldZ - s.pivotZ)) / s.startDist;
        }
        r = Math.max(0.05, r);
        if(ax === 'XYZ' || ax === 'XZ' || ax === 'X') p.scaleX = r;
        if(ax === 'XYZ' || ax === 'XZ' || ax === 'Z') p.scaleZ = r;
        if((ax === 'XYZ' || ax === 'Y') && !s.isPaint) p.scaleY = r;
        p.scale = Math.sqrt(p.scaleX * p.scaleZ);   //legacy uniform field (UI/notes only; X/Z win on replay)
      }
      return p;
    }

    //Middle- or right-drag navigates the camera; the active gesture is the nav-widget
    //mode (orbit / pan / zoom). WASD/EQ fly still works alongside. Brush tools strip
    //look-controls so the camera is otherwise static — this drives it by hand.
    var _tv = new THREE.Vector3(), _tv2 = new THREE.Vector3();
    function _camFwd(out){ return out.set(0, 0, -1).applyQuaternion(B.cameraEl.object3D.quaternion); }
    function _camRight(out){ return out.set(1, 0, 0).applyQuaternion(B.cameraEl.object3D.quaternion); }
    function _camUp(out){ return out.set(0, 1, 0).applyQuaternion(B.cameraEl.object3D.quaternion); }

    //"Orbit"/look = rotate the camera IN PLACE (pitch/yaw), FPS-style. This is the loved
    //default and the only rotation that composes with WASD/QE fly: rotating never touches
    //position, so flying-while-looking can't feed back into a runaway translate. (A true
    //orbit-around-a-fixed-point fights the fly camera — WASD moves you, orbit yanks you
    //back onto a sphere around the old point, radius grows, and you yeet off the map.)
    function _freeLook(dx, dy){
      //Persist the chosen camera (user: "keep whatever camera we end up choosing"). We
      //rotate the persp entity; the ortho camera mirrors that transform each tick, so
      //free-look works in ortho too without silently swapping projection out from under
      //the user.
      var rot = B.cameraEl.getAttribute('rotation');
      B.cameraEl.setAttribute('rotation', {
        x: Math.max(-89, Math.min(89, rot.x - dy * 0.18)),
        y: rot.y - dx * 0.18, z: 0
      });
    }
    //Keep the camera comfortably above the terrain after a hand-driven move, so the
    //per-frame cam-clamp never has to hard-snap it back (which reads as a bounce).
    function _clampAbove(){
      var o = B.cameraEl.object3D;
      var cc = B.cameraEl.components['aland-cam-clamp'];
      var m = cc ? cc.data.margin : 1;
      var fl = B.director ? B.director.getHeightAt(o.position.x, o.position.z) + m : m;
      if(o.position.y < fl) o.position.y = fl;
    }
    //Pan along the plane orthogonal to the view axis (camera right/up).
    function _pan(dx, dy){
      var o = B.cameraEl.object3D, s = look.panScale || 0.5;
      o.position.addScaledVector(_camRight(_tv), -dx * s);
      o.position.addScaledVector(_camUp(_tv2),    dy * s);
      _clampAbove();
    }
    //Dolly along the view ray (or scale the ortho frustum when in ortho).
    function _dolly(dy){
      if(B._proj && B._proj.isOrtho){ B._proj.zoom(1 + dy * 0.004); return; }
      B.cameraEl.object3D.position.addScaledVector(_camFwd(_tv), -dy * (look.dollyScale || 1));
      _clampAbove();
    }
    function look_apply(e){
      var dx = e.clientX - look.x, dy = e.clientY - look.y;
      look.x = e.clientX; look.y = e.clientY;
      var mode = B._navMode || 'orbit';
      if(mode === 'pan')      _pan(dx, dy);
      else if(mode === 'zoom') _dolly(dy);
      else                     _freeLook(dx, dy);   //orbit = rotate in place (FPS look)
    }
    stageEl.addEventListener('contextmenu', function(e){ e.preventDefault(); });

    //(Wheel-to-zoom intentionally removed.) The scroll wheel used to zoom-toward-cursor
    //on every tool/nav-mode, but it fought the middle-mouse nav gestures (pan / airplane
    //look / zoom-dolly) and was far too sensitive while painting. Zoom now lives only on
    //the middle-drag "zoom" nav mode (_dolly). If we ever want a hotspot zoom-around mode
    //back, gate it to a dedicated marker mode rather than the global wheel.

    //Left-drag paints; brush tools no longer stopPropagation so move events keep
    //flowing. We capture the pointer so a drag that leaves the canvas keeps going.
    stageEl.addEventListener('pointerdown', function(e){
      if((e.button === 1 || e.button === 2) && B.cameraEl){
        e.preventDefault();
        look = { x: e.clientX, y: e.clientY };
        //Scale pan/dolly by height OVER THE GROUND (not world Y) so the motion feels the
        //same up close and high up — 2 m over a 300 m hilltop must move like 2 m.
        var cc = canvas();
        var cp = B.cameraEl.object3D.position;
        var gy = B.director && B.director.isReady && B.director.isReady() ? B.director.getHeightAt(cp.x, cp.z) : 0;
        var alt = Math.max(1, cp.y - gy);
        look.panScale = alt * 0.0016; look.dollyScale = alt * 0.0025;
        try{ cc && cc.setPointerCapture(e.pointerId); }catch(_){}
        return;
      }
      //Objects-mode placement tools: handle the gesture here (no brush kernel involved).
      if(e.button === 0 && B.director && P._isObjectTool()){ e.preventDefault(); objectDown(e); return; }
      //Sound-mode emitter placement (emitter = object with a position).
      if(e.button === 0 && B.director && P._isSoundTool()){ e.preventDefault(); soundDown(e); return; }
      //Ambience-mode bed painting (paint tools that paint sound instead of texture).
      if(e.button === 0 && B.director && P._isBedTool()){ e.preventDefault(); bedDown(e); return; }
      //Light-mode placement (light = object with a position; grab-beats-place).
      if(e.button === 0 && B.director && P._isLightTool()){ e.preventDefault(); lightDown(e); return; }
      if(e.button === 0 && B.director && P._isWaterTool()){ e.preventDefault(); waterDown(e); return; }
      //Navmesh-mode paint + spawn markers (paint = the water-mask dab idiom).
      if(e.button === 0 && B.director && P._isNavTool()){ e.preventDefault(); navDown(e); return; }
      //Paths-mode route drawing / node grab (grab-beats-draw; Alt-click a node deletes the route).
      if(e.button === 0 && B.director && P._isPathsTool()){ e.preventDefault(); pathsDown(e); return; }
      //Paths-mode selection + transform tools: shared gesture engine, paths provider.
      if(e.button === 0 && B.director && P._isPathSelectTool()){ e.preventDefault(); selDown(P.SEL.paths, e); return; }
      //Water-mode selection + transform tools: shared gesture engine, water provider.
      if(e.button === 0 && B.director && P._isWaterSelectTool()){ e.preventDefault(); selDown(P.SEL.water, e); return; }
      //Sound-mode selection + transform tools: shared gesture engine, sound provider.
      if(e.button === 0 && B.director && P._isSoundSelectTool()){ e.preventDefault(); selDown(P.SEL.sound, e); return; }
      //Light-mode selection + transform tools: shared gesture engine, lighting provider.
      if(e.button === 0 && B.director && P._isLightSelectTool()){ e.preventDefault(); selDown(P.SEL.lighting, e); return; }
      //Objects-mode selection + transform tools: pick / marquee / gizmo-drag.
      if(e.button === 0 && B.director && P._isObjSelectTool()){ e.preventDefault(); selDown(P.SEL.objects, e); return; }
      //Geom/Paint selection tools: marquee/lasso draw, transforms gizmo (no brush kernel).
      if(e.button === 0 && B.director && P._isSelectionTool()){ e.preventDefault(); selectionDown(e); return; }
      if(e.button !== 0 || !B.director || !P._strokeActive()) return;
      //Shift- (or Alt-) click with the Clone tool sets the source point (no paint).
      //Shift is the default because Linux window managers grab Alt+drag to move the
      //window, so an Alt-click never reaches the canvas. Clone ignores the invert
      //modifier, so borrowing Shift here is conflict-free.
      if((e.shiftKey || e.altKey) && B.ui.toolId === 'stamp'){
        e.preventDefault();
        var cc = canvas(); if(!cc) return;
        var nn = P._ndc(cc, e);
        var sh = nn.inside ? B.director.raycastTerrain(nn.x, nn.y) : null;
        if(sh){ B._cloneSource = {x: sh.worldX, z: sh.worldZ}; B._cloneLive = null; P._updateCloneMarker(); }
        return;
      }
      //Shift- (or Alt-) click with Flatten — or any click while its EYEDROPPER pill is armed —
      //picks the target HEIGHT from the ground under the cursor (no paint) and switches
      //Flatten to it. Same modifier Clone uses for its source;
      //Flatten has no invert, so Shift is free.
      if(B.ui.toolId === 'flatten' && (e.shiftKey || e.altKey || (B.ui.toolValues && B.ui.toolValues.flatPick))){
        e.preventDefault();
        var fc = canvas(); if(!fc) return;
        var fn = P._ndc(fc, e);
        var fh = fn.inside ? B.director.raycastTerrain(fn.x, fn.y) : null;
        if(fh && B.patchToolValues){
          var hm = B.director.getHeightAt(fh.worldX, fh.worldZ, NaN);
          //Disarm the eyedropper pill too: one pick per arm, the next click paints.
          if(isFinite(hm)) B.patchToolValues('flatten', { flatTarget: 'Height', levelM: Math.round(hm * 2) / 2, flatPick: false });
        }
        return;
      }
      e.preventDefault();
      session = {agg: _strokeAgg(), dabs: [], meta: null};
      try{ canvas().setPointerCapture(e.pointerId); }catch(_){}
      dab(e);
    }, {capture: true});

    stageEl.addEventListener('pointermove', function(e){
      if(look && B.cameraEl){ look_apply(e); return; }
      if(!B.director) return;
      var c = canvas(); if(!c) return;
      var n = P._ndc(c, e);
      //Gizmo hover: light up the handle under the cursor (and switch to a pointer) BEFORE any
      //drag branch, so you can see what you're about to grab. No-ops cheaply when the gizmo is
      //hidden; skipped mid-drag, where the grabbed handle stays lit.
      if(!objXfSession) B._gzHoverAt(n);
      //Objects Erase drag: accumulate brushed dabs, keep the ring on the cursor, and hide the
      //instances under the brush live (committed to a delete op on release).
      if(objSession){
        var oh = n.inside ? B.director.raycastTerrain(n.x, n.y) : null;
        if(oh){
          objSession.dabs.push({ worldX: oh.worldX, worldZ: oh.worldZ });
          P._updateCursor(oh.worldX, oh.worldZ);
          if(B._previewEraseHide) B._previewEraseHide(objSession.dabs, objSession.radius, objSession.shape);
        }
        return;
      }
      //Scatter drag: keep darting points under the brush, previewing the growing field. Moving
      //re-arms the hold-to-fill timer at the new spot (and cancels a timer that had given up on
      //the old one), so a drag that pauses keeps thickening where it stopped.
      if(scatterSession){
        var sh = n.inside ? B.director.raycastTerrain(n.x, n.y) : null;
        if(sh){
          var sMade = P._scatterDab(scatterSession, sh);
          P._updateCursor(sh.worldX, sh.worldZ);
          if(sMade.length && B._previewObjectsAppend) B._previewObjectsAppend(sMade);
          P._startScatterFill(scatterSession, sh);
        }
        return;
      }
      //Line drag: rubber-band a straight run from the anchor to the cursor, previewing instances.
      if(lineSession){
        var lh = n.inside ? B.director.raycastTerrain(n.x, n.y) : null;
        if(lh){
          lineSession.end = { x: lh.worldX, z: lh.worldZ };
          P._updateCursor(lh.worldX, lh.worldZ);
          if(B._previewObjects) B._previewObjects(P._lineInstances([lineSession.start, lineSession.end]));
        }
        return;
      }
      //Line/Spline emitter in progress: rubber-band the ghost from the last point to the cursor.
      if(soundLineSession){
        var slh = n.inside ? B.director.raycastTerrain(n.x, n.y) : null;
        if(slh){ P._updateCursor(slh.worldX, slh.worldZ); _soundLineGhost([slh.worldX, 0, slh.worldZ]); }
        return;
      }
      //Route node drag: the grabbed control point rides the cursor; the overlay previews the
      //reshaped polyline (the real re-solve + re-carve land on release).
      if(routeDragSession){
        var rdh = n.inside ? B.director.raycastTerrain(n.x, n.y) : null;
        if(rdh){
          var rds = routeDragSession, np = rds.points[rds.nodeIndex];
          if(Math.abs(rdh.worldX - np.x) + Math.abs(rdh.worldZ - np.z) > 0.5) rds.moved = true;
          //Snap the dragged node onto another route's node when in range (live, so the
          //ghost shows exactly where it will land).
          var dsn = P._snapRouteNode(rdh.worldX, rdh.worldZ, rds.pathId);
          np.x = dsn ? dsn.x : rdh.worldX; np.z = dsn ? dsn.z : rdh.worldZ;
          P._updateCursor(rdh.worldX, rdh.worldZ);
          B._routeDragPreview = { pathId: rds.pathId, points: rds.points };
          P._updateRouteOverlay();
        }
        return;
      }
      //Route draw in progress: rubber-band the ghost from the last point to the cursor.
      if(routeSession && P._isPathsTool()){
        var rgh = n.inside ? B.director.raycastTerrain(n.x, n.y) : null;
        if(rgh){
          P._updateCursor(rgh.worldX, rgh.worldZ);
          B._routeGhostCursor = { x: rgh.worldX, z: rgh.worldZ };
          P._updateRouteOverlay();
        }
        return;
      }
      //Sound emitter drag-move: live-preview the grabbed emitter (or line node) under the
      //cursor; the op files on release. Deltas measure from the grab point (see soundDown).
      if(soundDragSession){
        var sdh = n.inside ? B.director.raycastTerrain(n.x, n.y) : null;
        if(sdh){
          var sds = soundDragSession;
          if(sds.startX == null){ sds.startX = sdh.worldX; sds.startZ = sdh.worldZ; }   //grabbed via sky ray
          sds.dx = sdh.worldX - sds.startX; sds.dz = sdh.worldZ - sds.startZ;
          if(sds.dx || sds.dz) sds.moved = true;
          P._updateCursor(sdh.worldX, sdh.worldZ);
          if(B.previewSoundTransform) B.previewSoundTransform([{ layerId: sds.layerId, id: sds.id }], { patch: function(c){ _applySoundDrag(c, sds); } });
        }
        return;
      }
      //Light drag-move / aim drag: live-preview the grabbed light under the cursor; the op
      //files on release. Aim drags point the spot at the cursor's terrain hit (yaw 0 → +Z,
      //pitch measured from horizontal, clamped shy of straight up/down so aimDir never
      //degenerates). Deltas measure from the grab point (see _startLightDrag).
      if(lightDragSession){
        var ldh = n.inside ? B.director.raycastTerrain(n.x, n.y) : null;
        if(ldh){
          var lds = lightDragSession;
          if(lds.mode === 'aim'){
            var ax = ldh.worldX - lds.lx, az = ldh.worldZ - lds.lz;
            var ah = Math.sqrt(ax * ax + az * az);
            if(ah > 0.25){
              var ay = B.director.getHeightAt(ldh.worldX, ldh.worldZ) - lds.ly;
              lds.rotationY = Math.atan2(ax, az);
              var maxP = Math.PI / 2 - 0.01;
              lds.aimPitch = Math.max(-maxP, Math.min(maxP, Math.atan2(ay, ah)));
              lds.moved = true;
            }
          } else {
            if(lds.startX == null){ lds.startX = ldh.worldX; lds.startZ = ldh.worldZ; }   //grabbed via sky ray
            lds.dx = ldh.worldX - lds.startX; lds.dz = ldh.worldZ - lds.startZ;
            if(lds.dx || lds.dz) lds.moved = true;
          }
          P._updateCursor(ldh.worldX, ldh.worldZ);
          if(lds.moved && B.previewLightTransform) B.previewLightTransform([{ layerId: lds.layerId, id: lds.id }], { patch: function(c){ _applyLightDrag(c, lds); } });
        }
        return;
      }
      //Bed paint drag: same dab accumulation, live-stamped onto the bed overlay so the
      //region grows under the cursor instead of appearing on release.
      if(B._bedPaintActive && B._bedPaintActive()){
        var bph = n.inside ? B.director.raycastTerrain(n.x, n.y) : null;
        if(bph){ B._bedPaintMove(bph.worldX, bph.worldZ); P._updateCursor(bph.worldX, bph.worldZ); }
        return;
      }
      //Navmesh paint drag: same dab accumulation as Dry Zone below, plus a live stamp
      //on the paint-preview canvas so the stroke is visible as it happens.
      if(navPaintSession){
        var nph = n.inside ? B.director.raycastTerrain(n.x, n.y) : null;
        if(nph){
          var npd = navPaintSession.dabs, npl = npd[npd.length - 1];
          if(Math.abs(nph.worldX - npl.worldX) + Math.abs(nph.worldZ - npl.worldZ) > Math.max(1, navPaintSession.radius * 0.35)){
            npd.push({ worldX: nph.worldX, worldZ: nph.worldZ });
            if(B._navPaintDab) B._navPaintDab(navPaintSession.baseId, nph.worldX, nph.worldZ,
                                              navPaintSession.radius, navPaintSession.erase);
          }
          P._updateCursor(nph.worldX, nph.worldZ);
        }
        return;
      }
      //Dry Zone paint drag: accumulate dabs along the stroke (spaced ~⅓ radius so an op
      //stays small); the single op files on release.
      if(dryZoneSession){
        var dzh = n.inside ? B.director.raycastTerrain(n.x, n.y) : null;
        if(dzh){
          var dzd = dryZoneSession.dabs, dzl = dzd[dzd.length - 1];
          if(Math.abs(dzh.worldX - dzl.worldX) + Math.abs(dzh.worldZ - dzl.worldZ) > Math.max(1, dryZoneSession.radius * 0.35)){
            dzd.push({ worldX: dzh.worldX, worldZ: dzh.worldZ });
          }
          P._updateCursor(dzh.worldX, dzh.worldZ);
        }
        return;
      }
      //Water intent drag-move: ghost the marker (and its lake fill preview) under the
      //cursor via the layer-bridge override; the retune op files on release.
      if(waterDragSession){
        var wdh = n.inside ? B.director.raycastTerrain(n.x, n.y) : null;
        if(wdh){
          var wds = waterDragSession;
          wds.dx = wdh.worldX - wds.startX; wds.dz = wdh.worldZ - wds.startZ;
          if(Math.abs(wds.dx) + Math.abs(wds.dz) > 0.5) wds.moved = true;
          if(wds.moved){
            B._waterDragPreview = { id: wds.inst.id, x: wds.inst.x + wds.dx, z: wds.inst.z + wds.dz };
            if(B._scheduleWaterRecompute) B._scheduleWaterRecompute();
          }
          P._updateCursor(wdh.worldX, wdh.worldZ);
        }
        return;
      }
      //Path in progress: rubber-band the next segment from the last point to the cursor.
      if(pathSession){
        var ph = n.inside ? B.director.raycastTerrain(n.x, n.y) : null;
        if(ph){
          P._updateCursor(ph.worldX, ph.worldZ);
          if(B._previewObjects) B._previewObjects(P._lineInstances(P._curvePoints(pathSession.points.concat([{ x: ph.worldX, z: ph.worldZ }]))));
        }
        return;
      }
      //Selection draw in progress: extend the rectangle / accumulate lasso points and
      //repaint the live outline. No terrain edit happens until release (commit).
      if(selSession){
        var seh = n.inside ? B.director.raycastTerrain(n.x, n.y) : null;
        if(seh){
          if(selSession.kind === 'rect'){
            selSession.b = { x: P._selSnap(seh.worldX), z: P._selSnap(seh.worldZ) };
            P._updateSelectionOverlay(P._rectShape(selSession.a, selSession.b));
          } else {
            var slast = selSession.pts[selSession.pts.length - 1];
            if(!slast || Math.abs(seh.worldX - slast.x) + Math.abs(seh.worldZ - slast.z) > 1.5){
              selSession.pts.push({ x: seh.worldX, z: seh.worldZ });
              P._updateSelectionOverlay(P._lassoShape(selSession.pts));
            }
          }
        }
        return;
      }
      //Objects marquee draw: extend the rectangle outline (instances picked on release).
      if(objSelSession){
        var meh = n.inside ? B.director.raycastTerrain(n.x, n.y) : null;
        if(meh){ objSelSession.b = { x: meh.worldX, z: meh.worldZ }; P._updateSelectionOverlay(P._rectShape(objSelSession.a, objSelSession.b)); }
        return;
      }
      //Objects/sound transform drag: recompute the delta + drive the live preview, and float
      //the value readout by the cursor (the snapped number is otherwise invisible mid-drag).
      if(objXfSession){
        //Held Ctrl bypasses the grid for this drag — read every move so it can be pressed or
        //released mid-drag and the motion responds immediately.
        objXfSession.noSnap = !!(e && (e.ctrlKey || e.metaKey));
        P._selXfMove(objXfSession, n);
        if(objXfSession.note) P._gzNoteShow(objXfSession.note, e);
        return;
      }
      //Transform drag: recompute the affine, re-run the live preview (height: apply→undo→
      //reapply the SelectionTransform; paint: just move the outline), and draw the
      //transformed selection outline.
      if(xfSession){
        var xh = n.inside ? B.director.raycastTerrain(n.x, n.y) : null;
        if(xh){
          var pr = _xfParams(xh); xfSession.lastParams = pr;
          if(!xfSession.isPaint){
            if(xfSession.prevCmd) xfSession.prevCmd.undo();
            xfSession.prevCmd = xfSession.engine.applySelectionTransform({
              field: xfSession.field, selection: xfSession.origSelection, source: xfSession.source,
              pivotX: xfSession.pivotX, pivotZ: xfSession.pivotZ,
              dx: pr.dx, dz: pr.dz, angle: pr.angle, scale: pr.scale, scaleX: pr.scaleX, scaleZ: pr.scaleZ, scaleY: pr.scaleY, mode: xfSession.mode,
              preview: true                       //visible tiles only — no per-move journal/snapshot stall
            });
          }
          P._updateSelectionOverlay(P._transformSelection(xfSession.origSelection, xfSession.pivotX, xfSession.pivotZ, pr).shapes);
        }
        return;
      }
      //Live hover read for the HUD + 3D cursor (only when not mid-stroke).
      if(!session){
        var h = n.inside ? B.director.raycastTerrain(n.x, n.y) : null;
        P._snapBrushHit(h);                                     //bounce the brush ghost point-to-point on the snap grid
        if(B.onHover) B.onHover(h ? h.point : null);
        if(h) B._hoverWorld = { x: h.worldX, z: h.worldZ };   //last ground point under the cursor (paste target)
        if(h){
          P._updateCursor(h.worldX, h.worldZ);
          //Ghost the mesh under the cursor for placement tools (Path before its first point).
          if(P._wantsHoverGhost()) P._objectHoverGhost(h);
          else if(P._isObjectTool() && B._clearObjectPreview) B._clearObjectPreview();
        } else {
          P._hideCursor();
          if(P._isObjectTool() && B._clearObjectPreview) B._clearObjectPreview();
        }
        P._updateCloneMarker();   //keep the source ring hugging terrain as tiles load
        P._updatePivotMarker();   //…and the pivot cursor
      }
      if(session && P._strokeActive()){
        //EVERY pointer sample, not one per frame. The browser coalesces pointermove to one
        //event per frame, so a quick curve reached dab() as a few far-apart points that the
        //spacing interpolation then joined with STRAIGHT lines — the stroke looked like the
        //mouse skipped, worse whenever a frame ran long. getCoalescedEvents() hands back the
        //samples the OS actually reported in between (Chrome + Firefox); dab spacing still
        //decides how many dabs land, so this changes the path, not the cost. Samples under
        //3 px apart are skipped (a raycast each buys nothing there); the last always runs.
        var evs = e.getCoalescedEvents ? e.getCoalescedEvents() : null;
        if(evs && evs.length > 1){
          var lx = null, ly = null;
          for(var ci = 0; ci < evs.length; ci++){
            var ce = evs[ci];
            if(ci < evs.length - 1 && lx !== null && Math.abs(ce.clientX - lx) + Math.abs(ce.clientY - ly) < 3) continue;
            lx = ce.clientX; ly = ce.clientY;
            dab(ce);
          }
        } else dab(e);
      }
    }, {capture: true});

    stageEl.addEventListener('pointerleave', function(){
      P._hideCursor();
      //Drop the hover ghost when the pointer leaves the canvas (but keep an in-progress
      //Line drag / Path / Erase preview alive — those own their own lifecycle).
      if(!session && !objSession && !lineSession && !pathSession && !selSession && !xfSession && !objSelSession && !objXfSession && B._clearObjectPreview) B._clearObjectPreview();
    });

    function endStroke(e){
      if(look && (e.button === 1 || e.button === 2)){ look = null; return; }
      //Finish a Selection draw: fold the shape into B.selection (per New/Add/Sub/Int). A
      //tiny marquee tap (no real drag) clears the current selection instead.
      if(selSession){
        var ss = selSession; selSession = null;
        if(ss.kind === 'rect'){
          var dxz = Math.abs(ss.b.x - ss.a.x) + Math.abs(ss.b.z - ss.a.z);
          //A near-stationary click = "deselect", not a microscopic selection that would
          //then clip every edit to a few square metres. 3 m of slop absorbs click jitter.
          if(dxz > 3) P._commitSelectionShape(P._rectShape(ss.a, ss.b), ss.forceOp);
          else { B.selection = null; P._updateSelectionOverlay(); if(B.onChange) B.onChange(); }
        } else {
          if(ss.pts.length >= 3) P._commitSelectionShape(P._lassoShape(ss.pts), ss.forceOp);
          else { P._updateSelectionOverlay(); }
        }
        return;
      }
      //Finish an instance marquee (objects or sound): pick everything inside the rect (per
      //Shift/Ctrl). A near-stationary tap clears the selection (mirrors the pixel marquee).
      if(objSelSession){
        var ms = objSelSession; objSelSession = null;
        P._updateSelectionOverlay(null);
        var mdxz = Math.abs(ms.b.x - ms.a.x) + Math.abs(ms.b.z - ms.a.z);
        if(mdxz > 3){
          var shape = P._rectShape(ms.a, ms.b); shape.op = 'add'; shape.feather = 0;   //instances = hard rect (no feather)
          var mit = ms.prov.marquee({ shapes: [ shape ] });
          ms.prov.setSel(mit, ms.forceOp);
        } else if(!ms.forceOp){ ms.prov.clear(); }
        return;
      }
      //Finish an instance transform/gizmo drag: revert the live preview + file one undoable op.
      if(objXfSession){ var oxs = objXfSession; objXfSession = null; P._gzNoteHide(); P._selXfCommit(oxs); if(B.onChange) B.onChange(); return; }
      //Finish a transform drag: file the replayable 'transform' op (or discard a no-op
      //nudge), then move the selection with the result (move/rotate/scale) — Duplicate
      //leaves the original in place so you can stamp again.
      if(xfSession){
        var xs = xfSession; xfSession = null;
        var p = xs.lastParams;
        var moved = p && (Math.abs(p.dx) + Math.abs(p.dz) > 0.5 || Math.abs(p.angle) > 1e-3 ||
                          Math.abs(p.scaleX - 1) > 1e-3 || Math.abs(p.scaleZ - 1) > 1e-3 || Math.abs(p.scaleY - 1) > 1e-3);
        if(!moved){
          if(xs.prevCmd) xs.prevCmd.undo();
          P._updateSelectionOverlay();
          return;
        }
        //Commit: replace the journal-free preview with ONE real apply so the edit survives
        //tile streaming — captured as a frozen delta grid (captureDelta), which is also
        //what the filed op replays, so recompute/reload reproduce exactly what's on screen
        //(the parametric replay re-derived the transform from the replayed field and could
        //diverge — and its cut only removed the active layer's own contribution).
        var xtra = null;
        if(!xs.isPaint){
          if(xs.prevCmd) xs.prevCmd.undo();
          var xcmd = xs.engine.applySelectionTransform({
            field: xs.field, selection: xs.origSelection, source: xs.source,
            pivotX: xs.pivotX, pivotZ: xs.pivotZ,
            dx: p.dx, dz: p.dz, angle: p.angle, scale: p.scale, scaleX: p.scaleX, scaleZ: p.scaleZ, scaleY: p.scaleY, mode: xs.mode,
            captureDelta: true
          });
          xtra = P._deltaPayload(xcmd);
        }
        if(B._fileTransform){
          var xfOp = B._fileTransform({
            field: xs.isPaint ? 'coverage' : 'height',
            selection: xs.origSelection, pivotX: xs.pivotX, pivotZ: xs.pivotZ,
            dx: p.dx, dz: p.dz, angle: p.angle, scale: p.scale, scaleX: p.scaleX, scaleZ: p.scaleZ, scaleY: p.scaleY, mode: xs.mode,
            deltaId: xtra && xtra.deltaId, region: xtra && xtra.region
          });
          //A geometry transform carries the painted splat: file one grouped parametric
          //coverage op per texture layer painted under the selection (a single move/
          //rotate/scale replays correctly against each layer's own log — no snapshot
          //needed). Coverage shows once the debounced texture fold lands.
          if(xfOp && !xs.isPaint && B._texLayersIntersecting){
            var SMb = ALand.runtime.tools.SelectionMask.bounds(xs.origSelection);
            var covIds = SMb ? B._texLayersIntersecting(SMb) : [];
            for(var cvi = 0; cvi < covIds.length; cvi++){
              B._fileTransform({ field: 'coverage', selection: xs.origSelection,
                pivotX: xs.pivotX, pivotZ: xs.pivotZ,
                dx: p.dx, dz: p.dz, angle: p.angle, scale: p.scale, scaleX: p.scaleX, scaleZ: p.scaleZ, mode: xs.mode,
                region: xtra && xtra.region },
                { layerId: covIds[cvi], group: xfOp.action });
            }
          }
        }
        if(xs.mode !== 'duplicate' && !xs.implicitAll) B.selection = P._transformSelection(xs.origSelection, xs.pivotX, xs.pivotZ, p);
        P._updateSelectionOverlay();
        if(B.onChange) B.onChange();
        return;
      }
      //Finish a route node drag: re-solve + re-file the reshaped route (path op + grouped
      //carve op → one undo). A no-move click leaves everything as it was.
      if(routeDragSession){
        var rds2 = routeDragSession; routeDragSession = null;
        B._routeDragPreview = null;
        if(rds2.moved && B._editRoute) B._editRoute(rds2.pathId, rds2.points, P._computeRouteJoins(rds2.points, rds2.pathId));
        P._updateRouteOverlay();
        if(B.onChange) B.onChange();
        return;
      }
      //Finish an objects Erase drag: delete the brushed instances in one undoable op.
      if(objSession){
        var od = objSession.dabs, orad = objSession.radius, oshape = objSession.shape; objSession = null;
        if(B._eraseObjects && od.length) B._eraseObjects(od, orad, oshape);
        if(B.onChange) B.onChange();
        return;
      }
      //Finish a Scatter drag: commit the whole scattered field as one op.
      if(scatterSession){
        P._stopScatterFill();
        var si = scatterSession.instances; scatterSession = null;
        if(B._clearObjectPreview) B._clearObjectPreview();
        if(si.length && B._placeObjects) B._placeObjects(si, 'scatter');
        if(B.onChange) B.onChange();
        return;
      }
      //Finish a Line drag: commit the straight run of instances in one op (skip a zero-length tap).
      if(lineSession){
        var ls = lineSession; lineSession = null;
        if(B._clearObjectPreview) B._clearObjectPreview();
        var dxz = Math.abs(ls.end.x - ls.start.x) + Math.abs(ls.end.z - ls.start.z);
        if(dxz > 1) P._commitPath([ls.start, ls.end], 'line', 'line');   //store the run as an editable vector
        if(B.onChange) B.onChange();
        return;
      }
      //Finish a sound emitter drag-move: one undoable op. Points/listeners file an 'xform'
      //(the objects idiom); lines re-place patched clones (same ids) because an affine xform
      //can't move their control points. A no-move click was just the select — nothing files.
      if(soundDragSession){
        var sds2 = soundDragSession; soundDragSession = null;
        if(sds2.moved){
          if(sds2.origPoints){
            if(B.patchSoundInstances) B.patchSoundInstances(sds2.layerId, [sds2.id], function(c){ _applySoundDrag(c, sds2); });
          } else {
            if(B._fileSoundTransform) B._fileSoundTransform(sds2.layerId, { ids: [sds2.id], dx: sds2.dx, dz: sds2.dz });
          }
        } else if(B._endSoundTransformPreview){
          B._endSoundTransformPreview();   //restore the committed view (clears any stray preview)
        }
        if(B.onChange) B.onChange();
        return;
      }
      //Finish a light drag: moves file an 'xform' (the objects idiom); aim drags re-place a
      //patched clone (same id — yaw/pitch aren't affine deltas). A no-move click was just
      //the select — nothing files.
      if(lightDragSession){
        var lds2 = lightDragSession; lightDragSession = null;
        if(lds2.moved){
          if(lds2.mode === 'aim'){
            if(B.patchLightInstances) B.patchLightInstances(lds2.layerId, [lds2.id], function(c){ _applyLightDrag(c, lds2); });
          } else {
            if(B._fileLightTransform) B._fileLightTransform(lds2.layerId, { ids: [lds2.id], dx: lds2.dx, dz: lds2.dz });
          }
        } else if(B._endLightTransformPreview){
          B._endLightTransformPreview();   //restore the committed view (clears any stray preview)
        }
        if(B.onChange) B.onChange();
        return;
      }
      //Finish a Dry Zone paint stroke: file the dabs as ONE undoable op on the water layer.
      if(dryZoneSession){
        var dz2 = dryZoneSession; dryZoneSession = null;
        if(B._fileWaterPaintStroke) B._fileWaterPaintStroke(dz2.baseId, dz2.dabs, dz2.radius, dz2.erase);
        return;
      }
      //Finish a bed paint stroke: ONE undoable 'paint' op on the sound layer, tagged with
      //the bed's id.
      if(B._bedPaintActive && B._bedPaintActive()){ B._bedPaintEnd(); return; }
      //Finish a navmesh paint stroke: ONE undoable op on the navmesh layer.
      if(navPaintSession){
        var np2 = navPaintSession; navPaintSession = null;
        if(B._fileNavPaintStroke) B._fileNavPaintStroke(np2.baseId, np2.dabs, np2.radius, np2.erase,
          np2.sinkDepthM != null ? { sinkDepthM: np2.sinkDepthM } : null);
        return;
      }
      //Finish a water intent drag-move (one undoable retune op at the new spot) — or,
      //when the pointer never really moved, apply the original click-retune-to-sliders.
      if(waterDragSession){
        var wds2 = waterDragSession; waterDragSession = null;
        B._waterDragPreview = null;
        if(wds2.moved){
          var movedInst = Object.assign({}, wds2.inst);
          movedInst.x = B.snapWorld(wds2.inst.x + wds2.dx);
          movedInst.z = B.snapWorld(wds2.inst.z + wds2.dz);
          B._updateWaterIntent(wds2.layerId, movedInst);
        } else {
          B._updateWaterIntent(wds2.layerId, wds2.retune);
        }
        return;
      }
      //A Line/Spline emitter draw is click-to-drop: pointerup does nothing (points land on
      //down; double-click / Enter commits, Escape cancels — see finishSoundLine).
      if(!session) return;
      //Mask edit: file into the mask's own log (B._fileMaskStroke), not a layer.
      if(session.meta && session.meta.mode === 'mask'){
        var mm = session.meta, md = session.dabs; session = null;
        if(mm.toolId === 'bucket' && mm.fill){
          var g0 = md[0], g1 = md[md.length - 1];
          if(mm.fill.gradient && g0 && g1) Object.assign(mm.fill.gradient, { x0: g0.worldX, z0: g0.worldZ, x1: g1.worldX, z1: g1.worldZ });
          md = md.slice(0, 1);
        }
        if(B._fileMaskStroke) B._fileMaskStroke(mm, md);
        if(B.onChange) B.onChange();
        return;
      }
      //Paint Bucket: settle the gradient preview at the final end point, drop a cancelled
      //fill (nothing matched / a gradient that never got a length), and park its region mask.
      if(session.meta && session.meta.toolId === 'bucket'){
        _bucketFlush(session);
        var bf = session.meta.fill, bg = bf && bf.gradient;
        if(session.cancelled || (bg && !session.bucketShown)){ session = null; return; }
        if(session.fillMask && bf) bf.maskId = B._storeGridAsset(session.fillMask, 'fill');
      }
      var patches = session.agg.patches(), meta = session.meta, dabs = session.dabs; session = null;
      if(B._cloneLive){ B._cloneLive = null; P._updateCloneMarker(); }   //next drag re-anchors at the source
      //Texture strokes carry no live patches (coverage is folded on recompute), so
      //file them on the strength of their recorded dabs instead.
      var isTex = !!(B._isTextureStroke && B._isTextureStroke());
      if(patches.length === 0 && !(isTex && dabs && dabs.length)) return;
      //File the stroke. Default = global undo stack; layer-bridge overrides this to
      //tag the op with the active layer and push to that layer's per-layer history.
      B._fileStroke(_sessionCommand(patches), meta, dabs);
      if(B.onChange) B.onChange();
    }
    stageEl.addEventListener('pointerup', endStroke, {capture: true});
    stageEl.addEventListener('pointercancel', endStroke, {capture: true});

    //Path: double-click commits the polyline (the second click's point is absorbed by the
    //on-top dedupe in objectDown). Enter commits, Escape cancels — handled in keydown below.
    stageEl.addEventListener('dblclick', function(e){
      if(pathSession){ e.preventDefault(); finishPath(); }
      else if(routeSession){ e.preventDefault(); finishRoute(); }
      else if(soundLineSession){ e.preventDefault(); finishSoundLine(); }
    }, {capture: true});
    window.addEventListener('keydown', function(e){
      var t = e.target; if(t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return;
      //Escape always clears an active pixel selection (the reliable deselect — the marquee
      //tap-to-clear is easy to miss). Path Enter/Escape only applies while a path is open.
      if(e.key === 'Escape' && B._clearSelection && ALand.runtime.tools.SelectionMask.isActive(B.selection)){
        e.preventDefault(); B._clearSelection(); return;
      }
      //Escape also clears a live Objects selection.
      if(e.key === 'Escape' && B.objSelection && B.objSelection.ids && B.objSelection.ids.length){
        e.preventDefault(); B._clearObjSelection(); return;
      }
      //…and a sound emitter selection.
      if(e.key === 'Escape' && B.soundSelection){
        e.preventDefault(); B.clearSoundSelection(); return;
      }
      //Delete / Backspace removes the selected Objects from the world — one undoable 'erase'
      //op (undo/redo/save/reload via the op log, same as the brush eraser). Typing in a field
      //is excluded by the INPUT/TEXTAREA guard above.
      if((e.key === 'Delete' || e.key === 'Backspace') && B.objSelection && B.objSelection.ids && B.objSelection.ids.length){
        e.preventDefault();
        if(B._deleteObjectsByIds) B._deleteObjectsByIds(B.objSelection.ids);
        B._clearObjSelection();
        return;
      }
      //Same for the selected sound emitters (one undoable 'erase' op per layer touched).
      if((e.key === 'Delete' || e.key === 'Backspace') && B.soundSelection){
        e.preventDefault();
        if(B.deleteSoundItems) B.deleteSoundItems(B.soundSelection.items);
        B.clearSoundSelection();
        return;
      }
      //…and the selected lights (Escape clears; Delete files one 'erase' op per layer).
      if(e.key === 'Escape' && B.lightSelection){
        e.preventDefault(); B._clearLightSelection(); return;
      }
      if((e.key === 'Delete' || e.key === 'Backspace') && B.lightSelection){
        e.preventDefault();
        if(B._deleteLightItems) B._deleteLightItems(B.lightSelection.items);
        B._clearLightSelection();
        return;
      }
      //…and the selected water intents (one undoable 'erase' op per layer).
      if(e.key === 'Escape' && B.waterSelection){
        e.preventDefault(); B.clearWaterSelection(); return;
      }
      if((e.key === 'Delete' || e.key === 'Backspace') && B.waterSelection){
        e.preventDefault();
        if(B.deleteWaterItems) B.deleteWaterItems(B.waterSelection.items);
        B.clearWaterSelection();
        return;
      }
      //…and the selected routes (Delete removes vector + carve + ribbon per route,
      //each its own grouped undo step).
      if(e.key === 'Escape' && B.routeSelection && !routeSession){
        e.preventDefault(); B._clearRouteSelection(); return;
      }
      if((e.key === 'Delete' || e.key === 'Backspace') && B.routeSelection){
        e.preventDefault();
        var rlist = (B.routeSelection.list || []).slice();
        for(var rd = 0; rd < rlist.length; rd++){ if(B._deleteRoute) B._deleteRoute(rlist[rd]); }
        B._clearRouteSelection();
        return;
      }
      if(soundLineSession){
        if(e.key === 'Enter'){ e.preventDefault(); finishSoundLine(); }
        else if(e.key === 'Escape'){ e.preventDefault(); cancelSoundLine(); }
        return;
      }
      if(routeSession){
        if(e.key === 'Enter'){ e.preventDefault(); finishRoute(); }
        else if(e.key === 'Escape'){ e.preventDefault(); cancelRoute(); }
        return;
      }
      if(!pathSession) return;
      if(e.key === 'Enter'){ e.preventDefault(); finishPath(); }
      else if(e.key === 'Escape'){ e.preventDefault(); cancelPath(); }
    });
  }

  //One drag = one undo step. Patches replay forward on redo, reverse on undo, so
  //overlapping dabs restore the true pre-drag state. The raw patch list is exposed for
  //layer-bridge's fast tail-undo, which must check each patched tile is still resident.
  //One stroke's undo data, coalesced AS THE DABS LAND. A drag is hundreds of dabs, and each
  //returned before/after copies of every tile it touched plus its own journal deltas; held
  //until pointer-up that was the bulk of a macro-scale stroke's memory (and then 50 such
  //strokes sat in the fast-undo tail). Instead, per tile OBJECT: one full copy of the tile as
  //it was before the stroke's first touch + the union bbox, and per LOD-0 tile one summed
  //journal region. patches() turns that into one _FieldTilePatch per tile + one journal patch:
  //the same undo/redo, a fraction of the bytes. Keyed by tile object, not id, so a tile that
  //was evicted and re-streamed mid-stroke stays two separate patches.
  function _strokeAgg(){
    var tiles = new Map(), order = [], jr = new Map(), jOrder = [], other = [], jDirector = null;
    function grow(t, x0, y0, x1, y1){
      if(x0 < t.x0) t.x0 = x0; if(y0 < t.y0) t.y0 = y0;
      if(x1 > t.x1) t.x1 = x1; if(y1 > t.y1) t.y1 = y1;
    }
    return {
      add: function(cmd){
        var ps = cmd.patches || [];
        for(var i = 0; i < ps.length; i++){
          var p = ps[i];
          if(p.regions){                                   //_HeightJournalPatch
            jDirector = p.director;
            for(var r = 0; r < p.regions.length; r++){
              var rg = p.regions[r], S = rg.S, acc = jr.get(rg.id);
              if(!acc){
                acc = { id: rg.id, x: rg.x, y: rg.y, S: S, data: new Float64Array(S * S), x0: S, y0: S, x1: -1, y1: -1 };
                jr.set(rg.id, acc); jOrder.push(acc);
              }
              for(var ry = 0, k = 0; ry < rg.h; ry++){
                var row = (rg.py0 + ry) * S + rg.px0;
                for(var rx = 0; rx < rg.w; rx++, k++) acc.data[row + rx] += rg.deltas[k];
              }
              grow(acc, rg.px0, rg.py0, rg.px0 + rg.w - 1, rg.py0 + rg.h - 1);
            }
            continue;
          }
          if(!p.tile || !p.bbox || !p.before){ other.push(p); continue; }
          var b = p.bbox, t = tiles.get(p.tile);
          if(!t){
            //The tile as it is now (just after this dab) with this dab's region put back =
            //the tile before the stroke touched it.
            var W = p.tile.width, orig = p.tile.data.slice(), kk = 0;
            for(var y = b.y; y < b.y + b.h; y++) for(var x = b.x; x < b.x + b.w; x++) orig[y * W + x] = p.before[kk++];
            t = { p: p, orig: orig, x0: b.x, y0: b.y, x1: b.x + b.w - 1, y1: b.y + b.h - 1 };
            tiles.set(p.tile, t); order.push(t);
          } else grow(t, b.x, b.y, b.x + b.w - 1, b.y + b.h - 1);
        }
      },
      patches: function(){
        var out = [], T = ALand.runtime.tools;
        for(var i = 0; i < order.length; i++){
          var t = order[i], p = t.p, W = p.tile.width;
          var bb = { x: t.x0, y: t.y0, w: t.x1 - t.x0 + 1, h: t.y1 - t.y0 + 1 };
          var before = new Float32Array(bb.w * bb.h), k = 0;
          for(var y = bb.y; y < bb.y + bb.h; y++) for(var x = bb.x; x < bb.x + bb.w; x++) before[k++] = t.orig[y * W + x];
          out.push(new T._FieldTilePatch(p.field, p.director, p.tile, p.id, p.lod, p.x, p.y, bb, before, p.field.copyRegion(p.tile, bb)));
        }
        if(jOrder.length){
          var regions = [];
          for(var j = 0; j < jOrder.length; j++){
            var a = jOrder[j], w = a.x1 - a.x0 + 1, h = a.y1 - a.y0 + 1, d = new Float64Array(w * h);
            for(var yy = 0, q = 0; yy < h; yy++){ var src = (a.y0 + yy) * a.S + a.x0; for(var xx = 0; xx < w; xx++, q++) d[q] = a.data[src + xx]; }
            regions.push({ id: a.id, x: a.x, y: a.y, S: a.S, px0: a.x0, py0: a.y0, w: w, h: h, deltas: d });
          }
          out.push(new T._HeightJournalPatch(jDirector, regions));
        }
        for(var o = 0; o < other.length; o++) out.push(other[o]);
        return out;
      }
    };
  }

  function _sessionCommand(patches){
    return {
      patches: patches,
      //Bytes held, for the fast-undo tail's budget (layer-bridge).
      bytes: function(){ var n = 0; for(var i = 0; i < patches.length; i++) n += patches[i].bytes ? patches[i].bytes() : 0; return n; },
      undo: function(){ for(var i = patches.length - 1; i >= 0; i--) patches[i].undo(); },
      redo: function(){ for(var i = 0; i < patches.length; i++) patches[i].redo(); }
    };
  }
})();
