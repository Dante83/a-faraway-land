//layer-bridge/instances.js — Compositors for placed objects, sound emitters and lights.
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
  LBP._buildLightingPlan = _buildLightingPlan;
  LBP._buildObjectPlan = _buildObjectPlan;
  LBP._buildSoundPlan = _buildSoundPlan;
  LBP._foldLightingLayer = _foldLightingLayer;
  LBP._foldSoundLayer = _foldSoundLayer;
  LBP._lightGizmoOpts = _lightGizmoOpts;
  LBP._lightInstancerOpts = _lightInstancerOpts;
  LBP._objectReplayCtx = _objectReplayCtx;
  LBP._resolveLightAttach = _resolveLightAttach;
  LBP._runLightingRecompute = _runLightingRecompute;
  LBP._runObjectRecompute = _runObjectRecompute;
  LBP._runSoundRecompute = _runSoundRecompute;
  LBP._scheduleLightingRecompute = _scheduleLightingRecompute;
  LBP._scheduleLightingRedrop = _scheduleLightingRedrop;
  LBP._scheduleObjectRecompute = _scheduleObjectRecompute;
  LBP._scheduleObjectRedrop = _scheduleObjectRedrop;
  LBP._scheduleRouteMeshes = _scheduleRouteMeshes;
  LBP._scheduleSoundRecompute = _scheduleSoundRecompute;
  LBP._scheduleSoundRedrop = _scheduleSoundRedrop;
  LBP._soundGizmoOpts = _soundGizmoOpts;
  LBP._targetObjectLayerId = _targetObjectLayerId;

  //--- compositor: objects (placed instances) --------------------------------
  //An objects layer's render is the replay of its place/erase ops into a concrete instance
  //list (ObjectCompositor.fold), drawn as InstancedMeshes by the ObjectInstancer. Unlike the
  //terrain/texture fields there's no incremental fast path: any objects change recomputes.
  //Instances drop onto the LIVE surface, so a terrain sculpt schedules a (cheap) re-drop.
  function _objectReplayCtx(){
    return { resolveAsset: function(id){ return (B.objects && B.objects.getAsset) ? B.objects.getAsset(id) : null; } };
  }
  //Visible objects layers (ancestor groups visible too) with their folded instance lists.
  //Paths layers are NOT in this plan: route surfaces render via RouteMeshBuilder (bent
  //along the roadbed), never as rigid instances — including any instances baked into old
  //saves' path ops, which fold but deliberately don't reach a renderer.
  function _buildObjectPlan(){
    var stack = B.layers._stack, layers = stack.layers, plan = [];
    for(var i = 0; i < layers.length; i++){
      var l = layers[i];
      if(l.kind !== 'objects' || !l.visible || !LBP._ancestorsVisible(stack, l)) continue;
      plan.push({ layerId: l.id, instances: ALand.runtime.layers.ObjectCompositor.fold(l) });
    }
    return plan;
  }
  //Rebuild every route's bent surface meshes (kit pieces + texture strips) from the live
  //defs + solves. Coalesced like the other recomputes; triggered by route changes, ground
  //changes (the solve/profile moved), and the object recompute (kits reference assets).
  var _routeMeshPending = false;
  function _runRouteMeshSync(){
    _routeMeshPending = false;
    var RMB = ALand.runtime.RouteMeshBuilder;
    if(!RMB || !B.director || !B.director._ready) return;
    var defs = B._allRouteDefs ? B._allRouteDefs() : [];
    var routes = [];
    for(var i = 0; i < defs.length; i++){
      var def = defs[i].def, p = def.params || {};
      var e = B._ensureRouteSolve ? B._ensureRouteSolve(def) : null;
      if(!e || !e.solve) continue;
      routes.push({
        pathId: def.pathId, solve: e.solve, params: p,
        placements: (p.kitId && B._routePlacements) ? B._routePlacements(def, e) : null,
        //Paint-only texture (RouteMeshBuilder.stripFor) draws no strip: the texture layer the
        //route paints into the terrain is the whole of it.
        surface: (p.materialId && B._routeSurfaceMaterial && (!RMB.stripFor || RMB.stripFor(p)))
          ? B._routeSurfaceMaterial(p.materialId) : null
      });
    }
    var ctx = _objectReplayCtx();
    //⚠⚠ THE RIBBON RIDES LOD-0 GROUND, NOT THE RENDER CACHE. This was `getHeightAt`, which
    //answers from the FINEST RESIDENT lod — and route meshes are rebuilt on a route change, a
    //fold, or an asset load, NEVER on tile stream-in. So a road whose corridor was resident at
    //lod 2 when it was last synced keeps a box-filtered surface for ever: it is DRAWN at
    //`H_coarse + lift` while the carve, the navmesh, the paint and every compiled build ride
    //`H0 + lift`. The gap is the avatar floating over (or sunk into) a road that looks solid,
    //and on this world H0 − H_lod2 was measured at rms 0.59 m, worst 3.76 m — which is a great
    //deal more than the 0.245 m lift the whole footing argument is about.
    //Same read the carve was moved onto in `2b58783`, and RouteScene's own comment already
    //names this exact hole ("the hole that lets a coarse lod decide a road's geometry").
    //⚠ A MESH MUST ALWAYS HAVE A NUMBER: ground0At is asked with NaN so an unwarmed tile is
    //visible rather than silently plausible, but a vertex cannot be NaN, so the last resort is
    //the old answer. The warm below re-runs this sync once the pristine tiles land.
    var fallbacks = 0;
    ctx.groundAt = function(x, z){
      var h = B.ground0At ? B.ground0At(x, z, NaN) : NaN;
      if(h === h) return h;
      fallbacks++;
      return B.director.getHeightAt(x, z);
    };
    //Where the roads meet, so the builder can cap the discs its ribbons were trimmed out of.
    ctx.junctions = B._routeJunctions ? B._routeJunctions() : null;
    RMB.sync(B.director, routes, ctx);
    //What this draw stood on, for the settle watch below.
    _routeMeshDrawn = { gen: B._ground0Gen ? B._ground0Gen() : 0, fallbacks: fallbacks,
                        hkey: _heightKey(), any: routes.length > 0, t: Date.now() };
    _warmRouteMeshGround(routes, ctx.junctions);
    //And tell the navmesh what each road is made of, so a step on one plays the road's sound
    //rather than the paint under it (NavmeshRuntime.setRoadFooting — tags only; the editor's
    //footing itself rides its bake). Same function, same answer, as a build's RouteScene.
    var nr = B.director.getNavmesh && B.director.getNavmesh();
    if(nr && nr.setRoadFooting && RMB.footTagsFor){
      var resolve = (B.objects && B.objects.getAsset) ? function(id){ return B.objects.getAsset(id); } : null;
      var tagged = routes.map(function(r){
        var ft = RMB.footTagsFor(B.director, r, resolve);
        return { pathId: r.pathId, solve: r.solve, params: r.params, tag: ft.tag, deckTag: ft.deckTag,
                 footing: ft.movement,
                 //Stone or gap underfoot (RouteMeshBuilder.footPiecesFor): a cobble sounds like a
                 //cobble, the dirt between them like the dirt.
                 pieces: RMB.footPiecesFor ? RMB.footPiecesFor(r, resolve) : null };
      });
      nr.setRoadFooting(tagged, ctx.junctions);
    }
  }

  //Compose the lod-0 tiles every route (and every junction cap) needs, then rebuild once they
  //land. Fire-and-forget: the sync above has already drawn with whatever was warm, so this is
  //the settle, not the draw. Same shape as `_ensureRouteSolve`'s warm — one flight at a time,
  //and a rebuild only when tiles were ACTUALLY newly composed, which is what terminates it.
  var _routeMeshWarming = false;
  function _warmRouteMeshGround(routes, junctions){
    if(_routeMeshWarming || !B.ensureGround0Along) return;
    var xs = [], zs = [], reach = 0, i;
    for(i = 0; i < routes.length; i++){
      var sv = routes[i].solve, p = routes[i].params || {};
      if(!sv || !sv.n) continue;
      //The ribbon's own reach: half-width, the shoulder its buried columns sample across, and
      //a metre of slack. The cap needs more, which the junctions below ask for.
      var r = ((p.widthM || 3) / 2) + Math.max(p.blendM || 0, p.featherM || 0, 2) + 1;
      if(r > reach) reach = r;
      for(var k = 0; k < sv.n; k++){ xs.push(sv.x[k]); zs.push(sv.z[k]); }
    }
    for(i = 0; i < (junctions || []).length; i++){
      var jn = junctions[i];
      if(!jn) continue;
      xs.push(jn.x); zs.push(jn.z);
      var jr = (jn.footprintM || jn.radiusM || 0) + 1;
      if(jr > reach) reach = jr;
    }
    if(!xs.length) return;
    _routeMeshWarming = true;
    B.ensureGround0Along(xs, zs, reach).then(function(n){
      _routeMeshWarming = false;
      if(n > 0) _scheduleRouteMeshes();
    }, function(){ _routeMeshWarming = false; });
  }
  function _scheduleRouteMeshes(){
    if(_routeMeshPending) return; _routeMeshPending = true;
    (window.requestAnimationFrame || window.setTimeout)(_runRouteMeshSync, 0);
  }
  B._scheduleRouteMeshes = _scheduleRouteMeshes;

  //--- road settle watch (roads floating after a load) -----------------------------------
  //Route meshes were redrawn on a route change, a fold, an asset load or a terrain EDIT — and
  //on nothing else. But the ground they stand on changes on its own at load: the boot fold
  //seeds the height journal seconds after the first draw (ground.js _syncJournal notices, and
  //drops the composed lod-0 ground + every solve, but only when someone next SAMPLES it — and
  //nobody did), and any vertex drawn on the getHeightAt fallback rode a coarse resident lod.
  //So a road drawn early kept that surface — up in the air over a carve — however far you
  //flew. Every half-second: sync the journal stamp, and redraw when the ground generation the
  //meshes were drawn on is gone, or when they used the fallback and residency has moved since.
  var _routeMeshDrawn = null;
  function _heightKey(){
    var d = B.director, hc = d && d.heightCache;
    return hc ? (hc.version || 0) + ':' + (hc.contentVersion || 0) : '';
  }
  setInterval(function(){
    var dw = _routeMeshDrawn;
    if(!dw || !dw.any || _routeMeshPending || !B.director || !B.director._ready) return;
    if(B._syncGround0Journal) B._syncGround0Journal();
    var gen = B._ground0Gen ? B._ground0Gen() : 0;
    //The fallback case is held to one redraw per 2 s: residency moves on nearly every frame
    //while flying, and a road that keeps falling back (no pristine tile there) must not be
    //rebuilt twice a second for it.
    if(gen !== dw.gen || (dw.fallbacks > 0 && _heightKey() !== dw.hkey && Date.now() - dw.t > 2000)) _scheduleRouteMeshes();
  }, 500);

  //Which library assets are loaded, as one cheap key. Route kits resolve their pieces through
  //the same library, so a route-mesh rebuild after an object recompute is only owed when this
  //moved (an asset landed, was removed or re-imported).
  function _assetReadyKey(){
    var lib = B.objects && B.objects._lib;
    var a = lib && lib.getAssets ? lib.getAssets() : null;
    if(!a) return '';
    var n = 0, h = 0;
    for(var i = 0; i < a.length; i++){
      if(!a[i] || !a[i].scene) continue;
      n++;
      var id = String(a[i].id);
      for(var k = 0; k < id.length; k++) h = (Math.imul(h, 31) + id.charCodeAt(k)) | 0;
    }
    return a.length + ':' + n + ':' + h;
  }
  var _routeAssetKey = null;
  //Asset config/material edits reach kit pieces too, without changing which assets are loaded.
  B._routeMeshesOwed = function(){ _routeAssetKey = null; };

  var _objPending = false;
  function _runObjectRecompute(){
    _objPending = false;
    if(!B.director || !B.director._ready) return;
    ALand.runtime.layers.ObjectCompositor.recompute(B.director, _buildObjectPlan(), _objectReplayCtx());
    //Kit assets may have (re)loaded with the objects — but a move/rotate/place of an ordinary
    //object loads nothing, and rebuilding EVERY road's meshes, junction caps and footing tags
    //on each one was a large slice of the commit lag on road-heavy worlds.
    var ak = _assetReadyKey();
    if(ak !== _routeAssetKey){ _routeAssetKey = ak; _scheduleRouteMeshes(); }
    //A light attached to an object rides it: moving/turning/deleting the object has to move
    //the light (and its marker) too. Only when some light is actually attached.
    if(_anyLightAttached()) _scheduleLightingRecompute();
    //Objects are line-of-sight blockers, so a live audition needs the new box list. Unlike
    //the probe field this costs no bake — move a wall, hear it move.
    if(B.audition && B.audition.active && B.audition._worldChanged) B.audition._worldChanged();
    if(B.onChange) B.onChange();
  }
  function _scheduleObjectRecompute(){
    if(_objPending) return; _objPending = true;
    (window.requestAnimationFrame || window.setTimeout)(_runObjectRecompute, 0);
  }
  B._scheduleObjectRecompute = _scheduleObjectRecompute;

  //Coalesced re-drop: rewrite existing instance matrices for the new surface (no rebuild).
  var _objRedropPending = false;
  function _scheduleObjectRedrop(){
    if(_objRedropPending) return; _objRedropPending = true;
    (window.requestAnimationFrame || window.setTimeout)(function(){
      _objRedropPending = false;
      ALand.runtime.layers.ObjectCompositor.redrop(B.director);
      _scheduleRouteMeshes();   //ground moved under the routes → re-solve + re-bend
    }, 0);
  }
  B._scheduleObjectRedrop = _scheduleObjectRedrop;

  //The objects layer a placement should file under: the active layer if it's an objects
  //layer, else the first objects layer in the stack (so the Objects→Scatter layer is the
  //default target even when some other chunk is active).
  function _targetObjectLayerId(){
    var id = LBP._targetLayerId();
    var l = id ? B.layers._stack.find(id) : null;
    if(l && l.kind === 'objects') return id;
    var ls = B.layers._stack.layers;
    for(var i = 0; i < ls.length; i++) if(ls[i].kind === 'objects') return ls[i].id;
    return null;
  }

  //File a single placement: append a 'place' op + recompute. bridge.js builds the instance
  //(asset/scale/rotation from the tool); we own the op log + render seam.
  B._placeObject = function(instance){ return instance ? B._placeObjects([instance], 'place') : false; };

  //Batch place: file ONE place op carrying many instances (Line/Path lay a whole run at once).
  //toolId tags the op for the history label. Returns true if anything was filed.
  B._placeObjects = function(instances, toolId){
    var layerId = _targetObjectLayerId();
    if(layerId == null || !instances || !instances.length) return false;
    LBP._flushObjectShaping();       //the previous action's mound, filed under the previous action
    var op = L.Operation({ layerId: layerId, kind: 'place', toolId: toolId || 'place', payload: { instances: instances } });
    B.layers.recordStroke(layerId, op);
    B._lastObjectOp = op;   //its action names the undo group an attached light's copy joins
    L.ObjectCompositor.fold(B.layers._stack.find(layerId));   //refresh the cached instance list now
    if(B.layers._bump) B.layers._bump();                       //re-render the layers panel with the new count
    _scheduleObjectRecompute();
    //Anything that declares a ground shape has just changed the terrain. Grouping on this op's
    //action means one Ctrl+Z takes the tree and its mound away together.
    LBP._scheduleObjectShaping(layerId, op.action);
    if(B.onChange) B.onChange();
    return true;
  };

  //--- compositor: sound emitters (placed instances, rendered as gizmos) -------
  //A sound layer's render is the replay of its place/erase ops into an emitter list
  //(ObjectCompositor.fold is kind-agnostic over the op log), drawn as marker gizmos by
  //EmitterGizmos — NOT ObjectInstancer meshes (emitters are non-visual). fold() caches its
  //result on layer.objects only, so we mirror it to layer.sound.instances for the right-panel
  //count. Emitters drop onto the LIVE surface, so a terrain sculpt schedules a re-drop.
  function _foldSoundLayer(layer){
    var list = ALand.runtime.layers.ObjectCompositor.fold(layer);
    if(layer && layer.sound) layer.sound.instances = list;
    return list;
  }
  function _buildSoundPlan(){
    var stack = B.layers._stack, layers = stack.layers, plan = [];
    for(var i = 0; i < layers.length; i++){
      var l = layers[i];
      if(l.kind !== 'sound' || !l.visible || !LBP._ancestorsVisible(stack, l)) continue;
      plan.push({ layerId: l.id, instances: _foldSoundLayer(l) });
    }
    return plan;
  }
  B._buildSoundPlan = _buildSoundPlan;   //audition.js builds its in-memory manifest from this
  //Gizmo options: the audible-range ring radius comes from the CLIP's config × the emitter's
  //volume trim (mirrors echo's distance-gain math — see SoundLibrary.audibleRadius); the
  //selection tint mirrors B.soundSelection (sound-mode click-pick, bridge.js).
  function _soundGizmoOpts(){
    return {
      radiusFor: function(inst){
        return (B.sounds && B.sounds.audibleRadius) ? B.sounds.audibleRadius(inst.assetId, inst.volume) : 0;
      },
      selectedIds: (B.soundSelection && B.soundSelection.ids) ? B.soundSelection.ids : null
    };
  }
  B._soundGizmoOpts = _soundGizmoOpts;
  var _sndPending = false;
  function _runSoundRecompute(){
    _sndPending = false;
    if(!B.director || !B.director._ready) return;
    if(ALand.runtime.EmitterGizmos) ALand.runtime.EmitterGizmos.recompute(B.director, _buildSoundPlan(), _soundGizmoOpts());
    //Live audition hot-reload: a committed emitter change re-syncs the playing engine
    //(emitters don't touch the probe field, so no re-bake and no stale flag).
    if(B.audition && B.audition.active && B.audition._soundsChanged) B.audition._soundsChanged();
    if(B.onChange) B.onChange();
  }
  function _scheduleSoundRecompute(){
    if(_sndPending) return; _sndPending = true;
    (window.requestAnimationFrame || window.setTimeout)(_runSoundRecompute, 0);
  }
  B._scheduleSoundRecompute = _scheduleSoundRecompute;
  B._refreshSounds = function(){ _scheduleSoundRecompute(); };

  //A bed's APPEARANCE changed without a stroke: a playlist was assigned, recoloured, or
  //deleted out from under a layer. The draped overlay bakes the colour into its canvas, so
  //nothing short of re-rasterizing it moves — and until this existed, ambience-store called a
  //hook that was never defined, which is why a region kept the colour it had when you last
  //painted it and a newly-assigned bed stayed in the fallback hue.
  B._refreshAmbience = function(){
    if(B._updateBedPaintOverlay) B._updateBedPaintOverlay();
    if(B.onChange) B.onChange();               //minimap + layer thumbnails read the same colour
  };

  var _sndRedropPending = false;
  function _scheduleSoundRedrop(){
    if(_sndRedropPending) return; _sndRedropPending = true;
    (window.requestAnimationFrame || window.setTimeout)(function(){
      _sndRedropPending = false;
      if(ALand.runtime.EmitterGizmos) ALand.runtime.EmitterGizmos.redrop(B.director);
    }, 0);
  }
  B._scheduleSoundRedrop = _scheduleSoundRedrop;

  //--- compositor: lights (placed instances → gizmos + LIVE THREE lights) -------
  //A lighting layer's render is the replay of its place/erase ops into a light list
  //(the same kind-agnostic ObjectCompositor.fold sound rides), drawn twice: LightGizmos
  //for the authoring handles (marker/ring/aim cone) and LightInstancer for the actual
  //THREE.PointLight/SpotLight objects lighting the viewport. Records normalize through
  //core/lights.normalizeLight at fold time so old saves revive with current defaults.
  function _foldLightingLayer(layer){
    var list = ALand.runtime.layers.ObjectCompositor.fold(layer);
    var LT = ALand.core.lights;
    for(var i = 0; i < list.length; i++) LT.normalizeLight(list[i]);
    if(layer && layer.lighting) layer.lighting.instances = list;
    return list;
  }
  function _buildLightingPlan(){
    var stack = B.layers._stack, layers = stack.layers, plan = [];
    //A light attached to an object is part of it: hiding the object's layer hides its lights too
    //(viewport, gizmos, pick, bake and compile all read this plan).
    var hiddenObj = {};
    for(var h = 0; h < layers.length; h++){
      var hl = layers[h];
      if(hl.kind === 'objects' && (!hl.visible || !LBP._ancestorsVisible(stack, hl))) hiddenObj[hl.id] = 1;
    }
    for(var i = 0; i < layers.length; i++){
      var l = layers[i];
      if(l.kind !== 'lighting' || !l.visible || !LBP._ancestorsVisible(stack, l)) continue;
      var insts = _foldLightingLayer(l);
      var shown = insts.filter(function(li){ return !(li.attach && hiddenObj[li.attach.layerId]); });
      plan.push({ layerId: l.id, instances: shown });
    }
    return plan;
  }
  //Deleting an objects layer can't be undone, and would leave every light attached to its objects
  //resolving to a parent that no longer exists (falling back to a stale spot). So before it goes,
  //each such light is SET DOWN where it is right now: world position and facing, attach cleared.
  if(B.layers) B.layers.onLayersRemoving = function(ids){
    var stack = B.layers._stack, doomed = {}, any = false, i;
    for(i = 0; i < ids.length; i++){ var dl = stack.find(ids[i]); if(dl && dl.kind === 'objects'){ doomed[dl.id] = 1; any = true; } }
    if(!any) return;
    var ls = stack.layers;
    for(i = 0; i < ls.length; i++){
      if(ls[i].kind !== 'lighting' || doomed[ls[i].id]) continue;
      var hung = ALand.runtime.layers.ObjectCompositor.fold(ls[i]).filter(function(li){ return li.attach && doomed[li.attach.layerId]; });
      if(!hung.length) continue;
      B.patchLightInstances(ls[i].id, hung.map(function(li){ return li.id; }), function(c){
        var p = _lightWorldPos(c);
        c.x = p.x; c.z = p.z; c.rotationY = (c.rotationY || 0) + (p.dYaw || 0);
        if(c.yMode === 'absolute') c.yAbs = p.y;
        else c.yOffset = p.y - ((B.director && B.director.getHeightAt) ? B.director.getHeightAt(p.x, p.z) : 0);
        c.attach = null;
      });
    }
  };
  B._buildLightingPlan = _buildLightingPlan;
  function _lightGizmoOpts(){
    return { selectedIds: (B.lightSelection && B.lightSelection.ids) ? B.lightSelection.ids : null,
             markerPx: B.ui ? B.ui.lightMarkerPx : undefined,
             resolveAttach: _resolveLightAttach };
  }
  B._lightGizmoOpts = _lightGizmoOpts;
  //View ▸ Light marker: the editor marker's on-screen RADIUS IN PIXELS (constant at any
  //distance). A viewer preference (localStorage, never project data); it only redraws the
  //markers, never the lights. (The old metres key 'aland.view.lightMarkerSize' is ignored.)
  var LIGHT_MARKER_KEY = 'aland.view.lightMarkerPx';
  if(B.ui){
    var _lms = NaN;
    try { _lms = parseFloat(window.localStorage.getItem(LIGHT_MARKER_KEY)); } catch(e){}
    B.ui.lightMarkerPx = (_lms > 0 && isFinite(_lms)) ? _lms : 10;
  }
  B.setLightMarkerPx = function(r){
    r = +r;
    if(!(r > 0 && isFinite(r))) return;
    if(B.ui) B.ui.lightMarkerPx = r;
    try { window.localStorage.setItem(LIGHT_MARKER_KEY, String(r)); } catch(e){}
    var LG = ALand.runtime.LightGizmos, st = B.director && B.director._lightGizmos;
    if(LG && st){ st.opts.markerPx = r; LG.redrop(B.director); }
  };
  //A light parented to a placed object rides that instance's LIVE pose — position (the same
  //ground-drop math ObjectInstancer applies) and yaw; core/lights.resolveAttached turns it
  //into the light's world position. Null when the parent is gone — the light falls back to
  //its own stored transform.
  function _resolveLightAttach(layerId, instanceId){
    var layer = layerId != null ? B.layers._stack.find(layerId) : null;
    if(!layer) return null;
    var insts = ALand.runtime.layers.ObjectCompositor.fold(layer);
    for(var i = 0; i < insts.length; i++){
      if(insts[i].id !== instanceId) continue;
      var o = insts[i];
      var y = o.yMode === 'absolute' ? (o.yAbs || 0)
            : (B.director && B.director.getHeightAt ? B.director.getHeightAt(o.x, o.z) : 0) + (o.yOffset || 0);
      return { x: o.x, y: y, z: o.z, rotY: o.rotationY || 0, assetId: o.assetId };
    }
    return null;
  }
  B._resolveLightAttach = _resolveLightAttach;
  B.resolveLightAttach = _resolveLightAttach;   //public name for the Light panel (UI boundary)
  //The objects layer placements land on (public, for the UI: picking a saved linked object in the
  //Object Library jumps to it).
  B.targetObjectLayerId = function(){ return _targetObjectLayerId(); };
  //Where a light record really is right now: riding its parent when attached, else its own
  //spot. {x, y, z, dYaw}. The pick, marquee, bake and Attach all ask this one function.
  function _lightWorldPos(inst){
    var LT = ALand.core.lights;
    if(inst.attach){
      var p = LT.resolveAttached(inst, _resolveLightAttach(inst.attach.layerId, inst.attach.instanceId));
      if(p) return p;
    }
    var y = inst.yMode === 'absolute' ? (inst.yAbs || 0)
          : (B.director && B.director.getHeightAt ? B.director.getHeightAt(inst.x, inst.z) : 0) + (inst.yOffset || 0);
    return { x: inst.x, y: y, z: inst.z, dYaw: 0 };
  }
  B._lightWorldPos = _lightWorldPos;
  LBP._lightWorldPos = _lightWorldPos;
  //RE-BASE an attached light onto its parent's CURRENT pose: a clone whose own x/z/rotationY
  //are where it is right now and whose attach frame is the parent as it stands now — so it
  //resolves to exactly the same place, but its own fields are WORLD coordinates again. Every
  //transform of an attached light (drag, xform, duplicate) works on this, because a world-space
  //delta or a world pivot applied to the attach-time frame lands wrong once the parent has
  //moved or turned. Unattached lights (or a vanished parent) come back unchanged.
  function _rebaseLight(inst){
    if(!inst || !inst.attach) return inst;
    var a = inst.attach, LT = ALand.core.lights;
    var parent = _resolveLightAttach(a.layerId, a.instanceId);
    var p = LT.resolveAttached(inst, parent);
    if(!p) return inst;
    var c = {}; for(var k in inst) if(inst.hasOwnProperty(k)) c[k] = inst[k];
    c.x = p.x; c.z = p.z; c.rotationY = (inst.rotationY || 0) + (p.dYaw || 0);
    c.attach = LT.attachRecord(a.layerId, a.instanceId, parent, c, p.y);
    return c;
  }
  B._rebaseLight = _rebaseLight;
  function _anyLightAttached(){
    var ls = B.layers._stack.layers;
    for(var i = 0; i < ls.length; i++){
      if(ls[i].kind !== 'lighting') continue;
      var list = (ls[i].lighting && ls[i].lighting.instances) || [];
      for(var j = 0; j < list.length; j++) if(list[j] && list[j].attach) return true;
    }
    return false;
  }
  function _lightInstancerOpts(){
    return {
      //A live bake has ABSORBED every static area light (shadowed direct + bounce), so
      //they must leave the real-time scene or their unshadowed LTC direct lands on top of
      //the shadowed direct we just baked — the same light, twice, one of them leaking
      //through hills. keepLive is the per-light opt-out (LightInstancer honours it).
      bakeActive: !!(B._lightingBake && B.ui && B.ui.lightingBakePreview !== false),
      resolveAttach: _resolveLightAttach,
      resolveCookie: function(cookieId){ return (B.cookies && B.cookies.getTexture) ? B.cookies.getTexture(cookieId) : null; },
      getCamera: function(){
        if(!B.director || !B.director.camera || !window.THREE) return null;
        var v = new THREE.Vector3(); B.director.camera.getWorldPosition(v);
        return { x: v.x, y: v.y, z: v.z };
      }
    };
  }
  var _lgtPending = false;
  function _runLightingRecompute(){
    _lgtPending = false;
    if(!B.director || !B.director._ready) return;
    var plan = _buildLightingPlan();
    if(ALand.runtime.LightGizmos) ALand.runtime.LightGizmos.recompute(B.director, plan, _lightGizmoOpts());
    if(ALand.runtime.LightInstancer) ALand.runtime.LightInstancer.sync(B.director, plan, _lightInstancerOpts());
    if(B.onChange) B.onChange();
  }
  function _scheduleLightingRecompute(){
    if(_lgtPending) return; _lgtPending = true;
    (window.requestAnimationFrame || window.setTimeout)(_runLightingRecompute, 0);
  }
  B._scheduleLightingRecompute = _scheduleLightingRecompute;
  B._refreshLights = function(){ _scheduleLightingRecompute(); };

  var _lgtRedropPending = false;
  function _scheduleLightingRedrop(){
    if(_lgtRedropPending) return; _lgtRedropPending = true;
    (window.requestAnimationFrame || window.setTimeout)(function(){
      _lgtRedropPending = false;
      if(ALand.runtime.LightGizmos) ALand.runtime.LightGizmos.redrop(B.director);
      if(ALand.runtime.LightInstancer) ALand.runtime.LightInstancer.redrop(B.director);
    }, 0);
  }
  B._scheduleLightingRedrop = _scheduleLightingRedrop;
})();
