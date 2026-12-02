//bridge/placement.js — Placing objects, sound emitters, bed paint and lights; sound / light / route selection state.
//
//One of the editor/src/bridge/*.js parts (load order: editor/index.html). Names shared between
//parts go through the private namespace P (= ALandEditor._bridge); see bridge/core.js.

window.ALandEditor = window.ALandEditor || {};

(function(){
  var B = window.ALandEditor;
  var P = B._bridge = B._bridge || {};

  //Used by other bridge parts, which reach them as P.<name> (see bridge/core.js).
  P._activeAssetId = _activeAssetId;
  P._activeBedLayer = _activeBedLayer;
  P._activeSoundId = _activeSoundId;
  P._commitLightTransform = _commitLightTransform;
  P._commitSoundTransform = _commitSoundTransform;
  P._computeRouteJoins = _computeRouteJoins;
  P._isBedTool = _isBedTool;
  P._isLightSelectTool = _isLightSelectTool;
  P._isLightTool = _isLightTool;
  P._isNavTool = _isNavTool;
  P._isObjectTool = _isObjectTool;
  P._isPathSelectTool = _isPathSelectTool;
  P._isPathsTool = _isPathsTool;
  P._isSoundSelectTool = _isSoundSelectTool;
  P._isSoundTool = _isSoundTool;
  P._isWaterTool = _isWaterTool;
  P._isWaterSelectTool = _isWaterSelectTool;
  P._waterItems = _waterItems;
  P._waterSelectionIds = _waterSelectionIds;
  P._recenterWaterPivot = _recenterWaterPivot;
  P._setWaterSelection = _setWaterSelection;
  P._lightItems = _lightItems;
  P._lightItemsByLayer = _lightItemsByLayer;
  P._lightSelectionIds = _lightSelectionIds;
  P._newEmitter = _newEmitter;
  P._newInstance = _newInstance;
  P._newLight = _newLight;
  P._pickRouteAt = _pickRouteAt;
  P._placeEmitterAt = _placeEmitterAt;
  P._placeObjectAt = _placeObjectAt;
  P._previewRouteTransform = _previewRouteTransform;
  P._recenterLightPivot = _recenterLightPivot;
  P._recenterRoutePivot = _recenterRoutePivot;
  P._recenterSoundPivot = _recenterSoundPivot;
  P._routeSelIds = _routeSelIds;
  P._sampleScale = _sampleScale;
  P._sampleTilt = _sampleTilt;
  P._setLightSelection = _setLightSelection;
  P._setRouteSelection = _setRouteSelection;
  P._setSoundSelection = _setSoundSelection;
  P._shouldClose = _shouldClose;
  P._snapRouteNode = _snapRouteNode;
  P._soundItems = _soundItems;
  P._soundSelectionIds = _soundSelectionIds;
  P._startBedPaint = _startBedPaint;

  //--- objects: tools + scale-marker gizmo ------------------------------------
  //The Objects-mode placement tools (Single / Erase / Scale Marker). They don't author the
  //height/coverage fields, so they bypass the brush kernel path: a pointer gesture turns
  //into an instance op (place/erase, filed by layer-bridge) or a transient reference gizmo.
  var OBJECT_TOOLS = { place: 1, erase: 1, scaleref: 1, line: 1, path: 1, scatter: 1 };
  //Sound-mode placement tools handled here (emitter = object with a position). point/listener
  //drop one emitter per click; lineEmit click-drags a straight source (thunder/shore/river).
  //area/biomeBrush/autoEco are deferred (see the sound plan), so they're intentionally absent.
  var SOUND_TOOLS = { point: 1, lineEmit: 1 };
  //Ambience is its own chunk/mode: paint tools that paint SOUND instead of texture.
  var BED_TOOLS = { bedPaint: 1, bedErase: 1, bedFill: 1 };
  //Water intent placements (Solve Water inputs). seaLevel is panel-only (a global, not a
  //marker); river spline hints and the look/flow paints are later passes.
  var WATER_TOOLS = { lake: 1, waterSource: 1, waterSink: 1, dryZone: 1, lakePaint: 1 };
  //Sound-mode selection/transform tools — the objects set minus Scale (a point emitter has no
  //size; a line "scales" better by dragging its nodes). Routed through the shared SEL gesture
  //engine (selDown/_selXfMove/_selXfCommit) with the sound provider.
  var SND_SELECT_TOOLS = { select: 1, marquee: 1, move: 1, rotate: 1, duplicate: 1 }; P.SND_SELECT_TOOLS = SND_SELECT_TOOLS;
  //Lighting-mode placement tools: rtLight drops a real THREE light, giSource a bake-only
  //emitter tag. Same selection set as sound (a light has no scale; spots re-aim by handle).
  var LIGHT_TOOLS = { rtLight: 1, giSource: 1 };
  var LGT_SELECT_TOOLS = { select: 1, marquee: 1, move: 1, rotate: 1, scale: 1, duplicate: 1, attach: 1 }; P.LGT_SELECT_TOOLS = LGT_SELECT_TOOLS;
  //Paths-mode route tools. road draws a route (click points → Enter/double-click commits:
  //solve + carve + ribbon + kit meshes, one undo group). stairs/autoBridge draw the SAME
  //route, forced into one stairs or bridge span end to end (sel-providers _routeParams).
  var PATHS_TOOLS = { road: 1, stairs: 1, autoBridge: 1 };
  //Paths-mode selection/transform tools — routes are ground vectors, so the set is the
  //sound one (no scale; a route "scales" by dragging its nodes or the marquee+rotate).
  var PATH_SELECT_TOOLS = { select: 1, marquee: 1, move: 1, rotate: 1, duplicate: 1 }; P.PATH_SELECT_TOOLS = PATH_SELECT_TOOLS;
  function _isSoundSelectTool(){ return B.ui.mode === 'sound' && !!SND_SELECT_TOOLS[B.ui.toolId]; }
  function _isPathSelectTool(){ return B.ui.mode === 'paths' && !!PATH_SELECT_TOOLS[B.ui.toolId]; }
  function _isObjectTool(){ return B.ui.mode === 'objects' && !!OBJECT_TOOLS[B.ui.toolId]; }
  function _isSoundTool(){ return B.ui.mode === 'sound' && !!SOUND_TOOLS[B.ui.toolId]; }
  function _isBedTool(){ return B.ui.mode === 'ambience' && !!BED_TOOLS[B.ui.toolId]; }
  function _isPathsTool(){ return B.ui.mode === 'paths' && !!PATHS_TOOLS[B.ui.toolId]; }
  function _isWaterTool(){ return B.ui.mode === 'water' && !!WATER_TOOLS[B.ui.toolId]; }
  //Water-mode selection tools: pick / marquee / move / duplicate. Markers are points with no
  //facing or size, so no Rotate/Scale (a group "rotates" by moving it).
  var WTR_SELECT_TOOLS = { select: 1, marquee: 1, move: 1, duplicate: 1 }; P.WTR_SELECT_TOOLS = WTR_SELECT_TOOLS;
  function _isWaterSelectTool(){ return B.ui.mode === 'water' && !!WTR_SELECT_TOOLS[B.ui.toolId]; }
  var NAV_TOOLS = { walkPaint: 1, blockPaint: 1, sinkPaint: 1, spawn: 1 };
  function _isNavTool(){ return B.ui.mode === 'navmesh' && !!NAV_TOOLS[B.ui.toolId]; }
  function _isLightTool(){ return B.ui.mode === 'lighting' && !!LIGHT_TOOLS[B.ui.toolId]; }
  function _isLightSelectTool(){ return B.ui.mode === 'lighting' && !!LGT_SELECT_TOOLS[B.ui.toolId]; }

  //The asset id to place: the tool's picked asset, else the first in the library (so a click
  //always does something). Null only when nothing is imported.
  //A picked SAVED LINKED OBJECT ('lset_…') is not an asset: only Single places it (see
  //_activeLinkedSet), so every other caller (Scatter, Line, Path, ghosts) falls back to the
  //first real asset rather than filing instances of an id nothing can draw.
  function _activeAssetId(){
    var tv = B.ui.toolValues || {};
    if(tv.asset && !(B.linkedSets && B.linkedSets.isSetId(tv.asset))) return tv.asset;
    var first = B.objects.getAssets()[0];
    return first ? first.id : null;
  }
  //The saved linked object Single will stamp, or null (an ordinary asset is picked).
  function _activeLinkedSet(){
    var tv = B.ui.toolValues || {};
    if(B.ui.toolId !== 'place' || !B.linkedSets || !B.linkedSets.isSetId(tv.asset)) return null;
    return B.linkedSets.getSet(tv.asset);
  }
  P._activeLinkedSet = _activeLinkedSet;
  //Scale for a stamp: the tool's Scale (± Scale Var when jittered).
  function _stampScale(tv, jitter){
    if(jitter) return _sampleScale(tv);
    var s = (typeof tv.objScale === 'number') ? tv.objScale / 100 : 1;
    return s < 0.01 ? 0.01 : s;
  }
  P._stampScale = _stampScale;
  function _newInstance(assetId, x, z, scale, rotationY, alignNormal, tiltX, tiltZ){
    return {
      id: 'inst-' + (B._instSeq = (B._instSeq || 0) + 1) + '-' + ((Math.random() * 1e6) | 0),
      assetId: assetId, x: x, z: z, scale: scale, rotationY: rotationY, alignNormal: !!alignNormal,
      tiltX: tiltX || 0, tiltZ: tiltZ || 0, yOffset: 0
    };
  }
  //Per-instance scale from base scale (objScale %) ± scaleVar (%). Never below a floor.
  function _sampleScale(tv){
    var base = (typeof tv.objScale === 'number') ? tv.objScale / 100 : 1;
    var sv = (typeof tv.scaleVar === 'number') ? tv.scaleVar / 100 : 0;
    var s = base * (1 + (Math.random() * 2 - 1) * sv * 0.5);
    return s < 0.01 ? 0.01 : s;
  }
  //Per-instance off-vertical tilt (radians about X & Z) from the tilt-jitter angle (degrees).
  function _sampleTilt(tv){
    var deg = (typeof tv.tilt === 'number') ? tv.tilt : 0;
    if(deg <= 0) return [0, 0];
    var r = deg * Math.PI / 180;
    return [(Math.random() * 2 - 1) * r, (Math.random() * 2 - 1) * r];
  }

  //Place's yaw: the Rotation slider (a standing default, degrees) ± Rotation Var. Var defaults to
  //a full turn, which is what Place always did; drag it to 0 and every drop faces `rotation`.
  //The hover ghost passes jitter=false so it shows the base orientation.
  function _placeYaw(tv, jitter){
    var base = ((typeof tv.rotation === 'number') ? tv.rotation : 0) * Math.PI / 180;
    var rv = ((typeof tv.rotVar === 'number') ? tv.rotVar : 360) * Math.PI / 180;
    return base + (jitter && rv > 0 ? (Math.random() * 2 - 1) * rv : 0);
  }
  P._placeYaw = _placeYaw;

  //Build one placement instance from a terrain hit + the Place tool's options (asset, scale,
  //scale var, tilt, align-to-normal). Files it through layer-bridge (B._placeObject).
  function _placeObjectAt(hit){
    var tv = B.ui.toolValues || {};
    //A saved linked object: stamp all its parts as ONE new linked object (one place op, one undo).
    var lset = _activeLinkedSet();
    if(lset){
      var placed = B._placeLinkedSet ? B._placeLinkedSet(lset.id, hit.worldX, hit.worldZ, _placeYaw(tv, true), _stampScale(tv, true), _sampleTilt(tv)) : 0;
      if(!placed) B.hint('That saved linked object has no parts left in the library.');
      return;
    }
    var assetId = _activeAssetId();
    if(!assetId){ B.hint('Import an object first (Object Library).'); return; }
    var ti = _sampleTilt(tv);
    if(B._placeObject) B._placeObject(_newInstance(assetId, hit.worldX, hit.worldZ, _sampleScale(tv), _placeYaw(tv, true), tv.alignNorm === 'Normal', ti[0], ti[1]));
  }

  //--- sound emitters (emitter = object with a position) ----------------------
  //The clip id to attach: the tool's picked clip (leftrail 'clip'/'asset' field), else the
  //first imported clip so a click always does something. Null only when nothing is imported.
  function _activeSoundId(){
    var tv = B.ui.toolValues || {};
    if(tv.clip) return tv.clip;
    if(tv.asset) return tv.asset;
    var first = B.sounds && B.sounds.getAssets()[0];
    return first ? first.id : null;
  }
  //Build one emitter instance. Rides the SAME placement/fold/save path as objects (an open
  //payload on a sound-kind layer); loudness/range come from the clip at export, so the emitter
  //carries position + clip + kind (+ line points) plus the tool's per-emitter trims: `volume`
  //(linear; leftrail % slider, omitted at 100%) and `condition` (rides verbatim — bake-time
  //consumption is future work). yOffset lifts it off the surface at render time (like objects).
  function _newEmitter(assetId, kind, x, z, points){
    var tv = B.ui.toolValues || {};
    var e = {
      id: 'emit-' + (B._emitSeq = (B._emitSeq || 0) + 1) + '-' + ((Math.random() * 1e6) | 0),
      assetId: assetId, emitterKind: kind, x: x, z: z, yOffset: 0
    };
    //(A bed is no longer an emitter instance at all — one bed is one `bed` LAYER, with its
    //tracks and extent on the layer. See layer-store._migrateBedInstances for the old shape.)
    if(kind === 'line' && points){
      e.points = points;
      //Seg toggle on the lineEmit tool: Curve stores curve:'curve' (Catmull-Rom densified at
      //render/export via core/curve); Straight omits the field ('line' is the absent-default).
      if(tv.lineKind === 'Curve') e.curve = 'curve';
    }
    if(tv.volume != null && tv.volume !== 100) e.volume = tv.volume / 100;
    if(tv.condition) e.condition = tv.condition;
    //Periodicity/jitter. Only stored when it actually differs from a continuous loop, so an
    //untouched tool writes exactly the instance it always did and old op logs replay
    //byte-identically. On export an interval emitter becomes an ecotope pool, not an
    //emitters[] entry — see SoundscapeExport's header.
    if(tv.trigger && tv.trigger.mode === 'interval') e.trigger = tv.trigger;
    return e;
  }
  function _placeEmitterAt(hit, kind){
    var assetId = _activeSoundId();
    if(!assetId){ B.hint('Import a sound clip first (Sound Library).'); return; }
    if(B._placeEmitter) B._placeEmitter(_newEmitter(assetId, kind, hit.worldX, hit.worldZ));
  }

  //--- bed painting -------------------------------------------------------------------------
  //A drag collects dabs and files ONE 'paint' op on release — the water/navmesh idiom.
  //Which bed you're painting is THE ACTIVE LAYER, the same answer every other brush in the
  //editor gives. (Beds used to be instances sharing a layer, which forced this tool to
  //invent its own answer and then refuse when it couldn't guess. One bed = one layer.)
  var _bedPaint = null;

  function _activeBedLayer(){
    var l = B.layers && B.layers.getActiveLayer && B.layers.getActiveLayer();
    return (l && l.kind === 'bed') ? l : null;
  }

  function _startBedPaint(hit, e){
    var bed = _activeBedLayer();
    if(!bed){
      B.hint('Select a bed layer first.');
      return;
    }
    var tv = B.ui.toolValues || {};
    var desc = P._activeTipDesc();
    _bedPaint = {
      bed: bed,
      //B.paramMap.radius, NOT tv.size — `size` is a DIAMETER and the shared radius helper
      //halves it. Reading it raw painted a region twice the size of the cursor ring, which
      //went unnoticed while the ring was hidden in this mode. (Old op logs carry their own
      //radius in the payload, so nothing already painted moves.)
      radius: B.paramMap.radius(tv),
      //The stroke's own brush. Resolved the SAME way the terrain/texture brushes resolve it,
      //so the tip picker, the hardness slider and the cursor ring all agree with what lands.
      brush: {
        hardness:   (typeof tv.hardness === 'number') ? (tv.hardness / 100) : (desc.hardness || 0),
        squareness: (typeof tv.square === 'number') ? (tv.square / 100) : 0,
        tipId:      (desc.kind === 'Imported') ? desc.id : null,
        strength:   B.paramMap.strength(tv)
      },
      //Erase either by holding the modifier on the Paint tool or by picking Erase outright —
      //the same two ways every other brush in the editor offers.
      //Shift is the editor's alternate-action key (Alt = alias; Linux WMs eat Alt-click).
      erase: B.ui.toolId === 'bedErase' || !!(e && (e.shiftKey || e.altKey)),
      dabs: []
    };
    _bedPaintTo(hit.worldX, hit.worldZ);
  }

  function _bedPaintTo(wx, wz){
    if(!_bedPaint) return;
    var d = _bedPaint.dabs, last = d[d.length - 1];
    //Space dabs at ~1/3 radius so a fast drag doesn't leave a dotted line.
    if(last){
      var dx = wx - last.worldX, dz = wz - last.worldZ;
      if(Math.sqrt(dx * dx + dz * dz) < _bedPaint.radius / 3) return;
    }
    d.push({ worldX: wx, worldZ: wz });
    if(B._bedPaintDab) B._bedPaintDab(_bedPaint.bed, wx, wz, _bedPaint.radius, _bedPaint.erase, _bedPaint.brush.strength);
  }

  function _endBedPaint(){
    if(!_bedPaint) return;
    var s = _bedPaint; _bedPaint = null;
    if(!s.dabs.length) return;
    if(B._fileSoundPaintStroke) B._fileSoundPaintStroke(s.bed.id, s.dabs, s.radius, s.erase, s.brush);
  }
  B._bedPaintActive = function(){ return !!_bedPaint; };
  B._bedPaintMove = _bedPaintTo;
  B._bedPaintEnd = _endBedPaint;

  //--- lights (light = object with a position; rides the placement/fold/save path) ------------
  //Build one light instance from the active tool's options. All physical fields are stored in
  //their THREE-native units (candela / kelvin / metres — see core/lights.js); normalizeLight
  //fills every default so downstream consumers never null-check.
  //Terrain surface normal at (x,z) by central differences on the height field. Returns a
  //unit [x,y,z] pointing UP out of the ground. Used to seat area lights facing away from
  //the surface (their default aim) and for the Move tool's "orient to surface" option.
  function _terrainNormal(x, z){
    var d = B.director; if(!d || !d.getHeightAt) return [0, 1, 0];
    var e = 1.0;
    var hL = d.getHeightAt(x - e, z), hR = d.getHeightAt(x + e, z);
    var hD = d.getHeightAt(x, z - e), hU = d.getHeightAt(x, z + e);
    var nx = (hL - hR), nz = (hD - hU), ny = 2 * e;
    var l = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
    return [nx / l, ny / l, nz / l];
  }
  B.terrainNormal = _terrainNormal;
  //Yaw + clamped pitch that aim a light ALONG a world direction (e.g. a surface normal).
  function _aimFromDir(nrm){
    var ny = Math.max(-1, Math.min(1, nrm[1]));
    var maxP = Math.PI / 2 - 0.01;
    return { rotationY: Math.atan2(nrm[0], nrm[2]),
             aimPitch: Math.max(-maxP, Math.min(maxP, Math.asin(ny))) };
  }
  B.aimFromDir = _aimFromDir;

  function _newLight(x, z){
    var tv = B.ui.toolValues || {}, L = ALand.core.lights;
    var inst = {
      id: 'light-' + (B._lightSeq = (B._lightSeq || 0) + 1) + '-' + ((Math.random() * 1e6) | 0),
      x: x, z: z
    };
    if(B.ui.toolId === 'giSource'){
      inst.lightKind = 'gi';
      inst.gi = {
        shape: ({ 'Sphere': 'sphere', 'Rect': 'rect', 'Disc': 'disc', 'Custom mesh': 'mesh' })[tv.shape] || 'sphere',
        assetId: (tv.shape === 'Custom mesh' && tv.asset) ? tv.asset : null,
        emissive: tv.lcolor || '#ffffff'
      };
      if(typeof tv.giIntensity === 'number') inst.gi.emissiveIntensity = tv.giIntensity;
      if(typeof tv.bounce === 'number') inst.bounce = tv.bounce / 100;
    } else {
      inst.lightKind = 'rt';
      inst.kind = ({ 'Point': 'point', 'Spot': 'spot', 'Area': 'area' })[tv.lightType] || 'point';
      if(typeof tv.intensityCd === 'number') inst.intensity = tv.intensityCd;
      if(typeof tv.temperature === 'number') inst.temperature = tv.temperature;
      if(tv.tint) inst.tint = tv.tint;
      if(typeof tv.range === 'number') inst.range = tv.range;
      if(inst.kind === 'spot'){
        inst.spot = {
          angleDeg: (typeof tv.spotAngle === 'number') ? tv.spotAngle : 45,
          penumbra: (typeof tv.penumbra === 'number') ? tv.penumbra / 100 : 0.3,
          cookieId: tv.cookie || null
        };
      }
      if(inst.kind === 'area'){
        inst.area = {
          shape: (tv.areaShape === 'Disc') ? 'disc' : 'rect',
          width: (typeof tv.areaW === 'number') ? tv.areaW : 1,
          height: (typeof tv.areaH === 'number') ? tv.areaH : 1
        };
        //An area light emits along its normal — seat a fresh one facing away from the
        //terrain (the intuitive default: paint a glowing panel on the ground, it shines up).
        var aim = _aimFromDir(_terrainNormal(x, z));
        inst.rotationY = aim.rotationY; inst.aimPitch = aim.aimPitch;
      }
      //Flicker: the dropdown speaks style LABELS (core/lights.FLICKER_STYLES[k].label).
      if(inst.kind !== 'area' && tv.flicker && tv.flicker !== 'Off' && L){
        var FS = L.FLICKER_STYLES, fk = null;
        for(var sk in FS){ if(FS[sk].label === tv.flicker){ fk = sk; break; } }
        if(fk) inst.flicker = {
          style: fk,
          amount: (typeof tv.flickerAmount === 'number') ? tv.flickerAmount / 100 : 1,
          speed: (typeof tv.flickerSpeed === 'number') ? tv.flickerSpeed / 100 : 1
        };
      }
      inst.castShadow = tv.castShadow === 'On';
      inst.shadowPreset = ({ 'Low': 'low', 'Medium': 'med', 'High': 'high' })[tv.shadowQ] || 'med';
      inst.static = tv.staticLight !== 'Dynamic';
    }
    if(tv.condition) inst.condition = tv.condition;
    return L ? L.normalizeLight(inst) : inst;
  }

  //--- sound selection (a SET of emitters, possibly spanning sound layers) ----
  //{ items:[{layerId,id}], ids:{id:1}, layerId/id/nodeIndex (first item — single-pick node
  //drags read these), pivot:{x,z,y} } or null. Editor-session state, like B.objSelection.
  //Emitter ids are globally unique ('emit-N-rand'), so set folds key on id alone; layerId
  //rides along so ops file to each emitter's OWN layer (picking spans all visible layers).
  B.soundSelection = B.soundSelection || null;
  function _soundItems(){ return (B.soundSelection && B.soundSelection.items) || []; }
  function _soundSelectionIds(){ var it = _soundItems(), out = [], i; for(i = 0; i < it.length; i++) out.push(it[i].id); return out; }
  //Group selection items per layer (preserving each layerId's original value — object keys
  //stringify, so the id itself is carried in the group record, never read back off the key).
  function _soundItemsByLayer(items){
    var out = [], map = {}, i;
    for(i = 0; i < (items || []).length; i++){
      var k = String(items[i].layerId);
      if(!map[k]){ map[k] = { layerId: items[i].layerId, ids: [] }; out.push(map[k]); }
      map[k].ids.push(items[i].id);
    }
    return out;
  }
  //Pivot = centroid of the selected emitters at their lifted height (mirrors _recenterObjPivot).
  function _recenterSoundPivot(){
    var it = _soundItems();
    if(!B.soundSelection) return;
    if(!it.length){ B.soundSelection.pivot = null; return; }
    var groups = _soundItemsByLayer(it), sx = 0, sz = 0, sy = 0, n = 0;
    for(var g = 0; g < groups.length; g++){
      var insts = B.soundInstancesByIds ? B.soundInstancesByIds(groups[g].layerId, groups[g].ids) : [];
      for(var i = 0; i < insts.length; i++){
        sx += insts[i].x; sz += insts[i].z;
        sy += B.director.getHeightAt(insts[i].x, insts[i].z) + (insts[i].yOffset || 0);
        n++;
      }
    }
    if(n) B.soundSelection.pivot = { x: sx / n, z: sz / n, y: sy / n };
  }
  //Fold freshly-picked items into B.soundSelection per op ('add'/'sub'/'int', else replace) —
  //mirrors _setObjSelection. nodeIndex survives only a single-item replace (a line-node grab).
  function _setSoundSelection(items, op, nodeIndex){
    var cur = _soundItems(), map = {}, order = [], i, k;
    function put(it){ if(!map[it.id]){ map[it.id] = it; order.push(it.id); } else map[it.id] = it; }
    items = items || [];
    if(op === 'add'){ for(i = 0; i < cur.length; i++) put(cur[i]); for(i = 0; i < items.length; i++) put(items[i]); }
    else if(op === 'sub'){
      for(i = 0; i < cur.length; i++) put(cur[i]);
      for(i = 0; i < items.length; i++){ if(map[items[i].id]){ delete map[items[i].id]; order.splice(order.indexOf(items[i].id), 1); } }
    }
    else if(op === 'int'){
      var nw = {}; for(i = 0; i < items.length; i++) nw[items[i].id] = 1;
      for(i = 0; i < cur.length; i++) if(nw[cur[i].id]) put(cur[i]);
    }
    else { for(i = 0; i < items.length; i++) put(items[i]); }
    var out = [], ids = {};
    for(i = 0; i < order.length; i++){ k = order[i]; if(map[k]){ out.push(map[k]); ids[k] = 1; } }
    B.soundSelection = out.length ? {
      items: out, ids: ids,
      layerId: out[0].layerId, id: out[0].id,
      nodeIndex: (out.length === 1 && nodeIndex != null) ? nodeIndex : null,
      pivot: null
    } : null;
    if(B.soundSelection) _recenterSoundPivot();
    if(ALand.runtime.EmitterGizmos && B.director){
      ALand.runtime.EmitterGizmos.setSelection(B.director, B.soundSelection && B.soundSelection.ids);
    }
    P._updateSelGizmo();
    if(B.onChange) B.onChange();
  }
  B._setSoundSelection = _setSoundSelection;
  B.clearSoundSelection = function(){ if(B.soundSelection) _setSoundSelection([], null); };
  //File one 'xform' op per layer touched by the selection (same delta, ids scoped to the
  //layer — B.fileSoundTransformItems). A cross-layer gesture therefore costs one undo press
  //per layer — accepted; worlds rarely have more than one sound layer.
  function _commitSoundTransform(payload){
    if(B.fileSoundTransformItems) B.fileSoundTransformItems(_soundItems(), payload);
  }

  //--- water selection (a SET of water intents — lakes, sources, sinks — across water layers) --
  //Same shape + folds as B.soundSelection; intent ids are globally unique ('wtr-N-rand').
  B.waterSelection = B.waterSelection || null;
  function _waterItems(){ return (B.waterSelection && B.waterSelection.items) || []; }
  function _waterSelectionIds(){ var it = _waterItems(), out = [], i; for(i = 0; i < it.length; i++) out.push(it[i].id); return out; }
  //Pivot = centroid of the markers where they are DRAWN (a lake at its level).
  function _recenterWaterPivot(){
    if(!B.waterSelection) return;
    var groups = B.waterItemsByLayer ? B.waterItemsByLayer(_waterItems()) : [], sx = 0, sz = 0, sy = 0, n = 0;
    for(var g = 0; g < groups.length; g++){
      var insts = B.waterInstancesByIds(groups[g].layerId, groups[g].ids);
      for(var i = 0; i < insts.length; i++){ sx += insts[i].x; sz += insts[i].z; sy += B.waterMarkerY(insts[i]); n++; }
    }
    B.waterSelection.pivot = n ? { x: sx / n, z: sz / n, y: sy / n } : null;
  }
  function _setWaterSelection(items, op){
    var cur = _waterItems(), map = {}, order = [], i, k;
    function put(it){ if(!map[it.id]){ map[it.id] = it; order.push(it.id); } else map[it.id] = it; }
    items = items || [];
    if(op === 'add'){ for(i = 0; i < cur.length; i++) put(cur[i]); for(i = 0; i < items.length; i++) put(items[i]); }
    else if(op === 'sub'){
      for(i = 0; i < cur.length; i++) put(cur[i]);
      for(i = 0; i < items.length; i++){ if(map[items[i].id]){ delete map[items[i].id]; order.splice(order.indexOf(items[i].id), 1); } }
    }
    else if(op === 'int'){
      var nw = {}; for(i = 0; i < items.length; i++) nw[items[i].id] = 1;
      for(i = 0; i < cur.length; i++) if(nw[cur[i].id]) put(cur[i]);
    }
    else { for(i = 0; i < items.length; i++) put(items[i]); }
    var out = [], ids = {};
    for(i = 0; i < order.length; i++){ k = order[i]; if(map[k]){ out.push(map[k]); ids[k] = 1; } }
    B.waterSelection = out.length ? { items: out, ids: ids, pivot: null } : null;
    if(B.waterSelection) _recenterWaterPivot();
    if(B._scheduleWaterRecompute) B._scheduleWaterRecompute();   //redraw the selection halos
    P._updateSelGizmo();
    if(B.onChange) B.onChange();
  }
  B._setWaterSelection = _setWaterSelection;
  B.clearWaterSelection = function(){ if(B.waterSelection) _setWaterSelection([], null); };

  //--- light selection (a SET of lights, possibly spanning lighting layers) ----
  //Same shape + folds as B.soundSelection; light ids are globally unique ('light-N-rand').
  B.lightSelection = B.lightSelection || null;
  function _lightItems(){ return (B.lightSelection && B.lightSelection.items) || []; }
  function _lightSelectionIds(){ var it = _lightItems(), out = [], i; for(i = 0; i < it.length; i++) out.push(it[i].id); return out; }
  function _lightItemsByLayer(items){
    var out = [], map = {}, i;
    for(i = 0; i < (items || []).length; i++){
      var k = String(items[i].layerId);
      if(!map[k]){ map[k] = { layerId: items[i].layerId, ids: [] }; out.push(map[k]); }
      map[k].ids.push(items[i].id);
    }
    return out;
  }
  //Pivot = centroid at each light's resolved height (yAbs when absolute, else ground + yOffset).
  function _recenterLightPivot(){
    var it = _lightItems();
    if(!B.lightSelection) return;
    if(!it.length){ B.lightSelection.pivot = null; return; }
    var groups = _lightItemsByLayer(it), sx = 0, sz = 0, sy = 0, n = 0;
    for(var g = 0; g < groups.length; g++){
      var insts = B.lightInstancesByIds ? B.lightInstancesByIds(groups[g].layerId, groups[g].ids) : [];
      for(var i = 0; i < insts.length; i++){
        var wp = B._lightWorldPos(insts[i]);   //attached lights pivot where they really are
        sx += wp.x; sz += wp.z; sy += wp.y;
        n++;
      }
    }
    if(n) B.lightSelection.pivot = { x: sx / n, z: sz / n, y: sy / n };
  }
  //Fold freshly-picked items into B.lightSelection per op ('add'/'sub'/'int', else replace).
  function _setLightSelection(items, op){
    var cur = _lightItems(), map = {}, order = [], i, k;
    function put(it){ if(!map[it.id]){ map[it.id] = it; order.push(it.id); } else map[it.id] = it; }
    items = items || [];
    if(op === 'add'){ for(i = 0; i < cur.length; i++) put(cur[i]); for(i = 0; i < items.length; i++) put(items[i]); }
    else if(op === 'sub'){
      for(i = 0; i < cur.length; i++) put(cur[i]);
      for(i = 0; i < items.length; i++){ if(map[items[i].id]){ delete map[items[i].id]; order.splice(order.indexOf(items[i].id), 1); } }
    }
    else if(op === 'int'){
      var nw = {}; for(i = 0; i < items.length; i++) nw[items[i].id] = 1;
      for(i = 0; i < cur.length; i++) if(nw[cur[i].id]) put(cur[i]);
    }
    else { for(i = 0; i < items.length; i++) put(items[i]); }
    var out = [], ids = {};
    for(i = 0; i < order.length; i++){ k = order[i]; if(map[k]){ out.push(map[k]); ids[k] = 1; } }
    B.lightSelection = out.length ? {
      items: out, ids: ids,
      layerId: out[0].layerId, id: out[0].id,
      pivot: null
    } : null;
    if(B.lightSelection) _recenterLightPivot();
    if(ALand.runtime.LightGizmos && B.director){
      ALand.runtime.LightGizmos.setSelection(B.director, B.lightSelection && B.lightSelection.ids);
    }
    P._updateSelGizmo();
    if(B.onChange) B.onChange();
  }
  B._setLightSelection = _setLightSelection;
  B._clearLightSelection = function(){ if(B.lightSelection) _setLightSelection([], null); };
  //Arm a one-shot attach pick (LightInspector button): the NEXT viewport click in Light mode
  //anchors the selected lights to the object under the cursor (see selDown).
  B._armLightAttach = function(){ B._lightAttachArmed = true; if(B.onChange) B.onChange(); };
  //One 'xform' op per layer touched (B.fileLightTransformItems) — same trade as sound.
  function _commitLightTransform(payload){
    if(B.fileLightTransformItems) B.fileLightTransformItems(_lightItems(), payload);
  }

  //--- routes: selection state (the Paths chunk's SEL provider backing) -----------
  //A route selection is a list of whole VECTORS (pathIds) — nodeIndex rides the pick for
  //the direct node-grab. Pivot = centroid of the selected routes' control points at
  //ground height (routes are ground-glued; no vertical drags).
  B.routeSelection = B.routeSelection || null;
  function _routeSelIds(){ return (B.routeSelection && B.routeSelection.list) || []; }
  function _recenterRoutePivot(){
    if(!B.routeSelection) return;
    var defs = B.routeDefs ? B.routeDefs() : {}, list = B.routeSelection.list;
    var sx = 0, sz = 0, n = 0;
    for(var i = 0; i < list.length; i++){
      var def = defs[list[i]]; if(!def) continue;
      for(var j = 0; j < def.points.length; j++){ sx += def.points[j].x; sz += def.points[j].z; n++; }
    }
    if(n){
      var x = sx / n, z = sz / n;
      B.routeSelection.pivot = { x: x, z: z, y: B.director ? B.director.getHeightAt(x, z) : 0 };
    } else B.routeSelection.pivot = null;
  }
  //Fold freshly-picked pathIds into B.routeSelection per op ('add'/'sub'/'int', else replace).
  function _setRouteSelection(ids, op, nodeIndex){
    var cur = _routeSelIds(), map = {}, order = [], i;
    function put(id){ if(!map[id]){ map[id] = 1; order.push(id); } }
    var norm = [];
    for(i = 0; i < (ids || []).length; i++) norm.push((ids[i] && typeof ids[i] === 'object') ? ids[i].id : ids[i]);
    if(op === 'add'){ for(i = 0; i < cur.length; i++) put(cur[i]); for(i = 0; i < norm.length; i++) put(norm[i]); }
    else if(op === 'sub'){
      for(i = 0; i < cur.length; i++) put(cur[i]);
      for(i = 0; i < norm.length; i++){ if(map[norm[i]]){ delete map[norm[i]]; order.splice(order.indexOf(norm[i]), 1); } }
    }
    else if(op === 'int'){
      var nw = {}; for(i = 0; i < norm.length; i++) nw[norm[i]] = 1;
      for(i = 0; i < cur.length; i++) if(nw[cur[i]]) put(cur[i]);
    }
    else { for(i = 0; i < norm.length; i++) put(norm[i]); }
    if(order.length){
      var idMap = {}; for(i = 0; i < order.length; i++) idMap[order[i]] = 1;
      B.routeSelection = { list: order, ids: idMap, nodeIndex: (nodeIndex != null ? nodeIndex : null), pivot: null };
      _recenterRoutePivot();
    } else B.routeSelection = null;
    P._updateRouteOverlay();
    P._updateSelGizmo();
    if(B.onChange) B.onChange();
  }
  B._setRouteSelection = _setRouteSelection;
  B._clearRouteSelection = function(){ if(B.routeSelection) _setRouteSelection([], null); };

  //Endpoint snapping: a drawn/dragged node within range of ANOTHER route's control point
  //snaps onto it, and the def records the join — the data seed the intersections pass
  //will build junctions from. Interior nodes don't join (yet).
  var ROUTE_SNAP_M = 3; P.ROUTE_SNAP_M = ROUTE_SNAP_M;
  //Node snap first (exact junctions), else CENTERLINE snap — an endpoint dropped mid-span
  //on another route lands exactly on its solved roadbed and records {toPath, atS}. That's
  //a BRANCH: roads diverge, and the joins are what the junction/rut passes will read.
  function _snapRouteNode(x, z, excludePathId){
    var defs = B.routeDefs ? B.routeDefs() : {}, best = null, k;
    for(k in defs){
      if(!defs.hasOwnProperty(k) || k === excludePathId) continue;
      var pts = defs[k].points || [];
      for(var i = 0; i < pts.length; i++){
        var dx = pts[i].x - x, dz = pts[i].z - z, d2 = dx * dx + dz * dz;
        if(d2 < ROUTE_SNAP_M * ROUTE_SNAP_M && (!best || d2 < best.d2)){
          best = { x: pts[i].x, z: pts[i].z, toPath: k, toNode: i, d2: d2 };
        }
      }
    }
    if(best) return best;
    for(k in defs){
      if(!defs.hasOwnProperty(k) || k === excludePathId) continue;
      var e = B._ensureRouteSolve ? B._ensureRouteSolve(defs[k]) : null;
      if(!e || !e.solve) continue;
      var sv = e.solve;
      //⚠ THE REACH IS THE ROAD, not a fixed 3 m. The snap is measured to the CENTERLINE, so a
      //flat radius means a wide road can only be joined by clicking down its middle: on an
      //8 m road, every click on the outer 2.5 m of visible cobbles recorded no join, built no
      //junction, and left two ribbons silently overlapping — which looks exactly like the
      //feature not working. Reaching half a width (plus a little) makes "click on the road"
      //mean what it looks like it means.
      var owW = ((defs[k].params && defs[k].params.widthM) || 3) / 2 + 1;
      var reach = Math.max(ROUTE_SNAP_M, owW);
      for(var q = 0; q < sv.n; q++){
        var qx = sv.x[q] - x, qz = sv.z[q] - z, qd2 = qx * qx + qz * qz;
        if(qd2 < reach * reach && (!best || qd2 < best.d2)){
          best = { x: sv.x[q], z: sv.z[q], toPath: k, atS: sv.s[q], d2: qd2 };
        }
      }
    }
    return best;
  }
  //EVERY node, not just the ends. Endpoints were the only ones that could join while joins
  //were an inert annotation; now that PathJunction builds real geometry from them, a node
  //dropped mid-route onto another road is as much a junction as one at the end — that is
  //what a crossroads IS, and restricting it to endpoints meant a road could only ever meet
  //another by terminating at it.
  function _computeRouteJoins(points, excludePathId){
    var joins = [];
    for(var i = 0; i < points.length; i++){
      var p = points[i], s = _snapRouteNode(p.x, p.z, excludePathId);
      if(!s) continue;
      var j = { node: i, toPath: s.toPath };
      if(s.toNode != null) j.toNode = s.toNode;
      if(s.atS != null) j.atS = s.atS;
      joins.push(j);
    }
    return joins.length ? joins : null;
  }
  //A route whose own two ends land on each other IS a loop, whatever the draw gesture did.
  //Closing it is not cosmetic: an open route anchors BOTH ends to the ground independently,
  //fades both out over endFadeM, and never quantizes its tiling — so a ring drawn by clicking
  //back round to the start shows a seam with a height step, a pair of faded ends and a
  //half-brick jump in the pattern. Closed, the profile is periodic, there are no ends to fade,
  //and PathSolve.tilingFor stretches the repeat by up to half a tile so the texture meets
  //itself exactly.
  //
  //Reach is the road's own width plus a stride, the same rule junctions use — ending "on" the
  //start is what it looks like. The Line/Loop toggle in the inspector overrides it either way.
  function _shouldClose(points, params){
    if(!points || points.length < 3) return false;
    var w = (params && params.widthM) || 3;
    var reach = Math.max(ROUTE_SNAP_M, w / 2 + 2.5);
    var a = points[0], b = points[points.length - 1];
    var dx = b.x - a.x, dz = b.z - a.z;
    return (dx * dx + dz * dz) <= reach * reach;
  }
  B._shouldCloseRoute = _shouldClose;

  //Recompute a route's joins against every OTHER route — the shape transform/duplicate need,
  //where the points have moved and the old records name places the route no longer touches.
  B._recomputeRouteJoins = function(points, selfPathId){
    return _computeRouteJoins(points, selfPathId);
  };

  //Pick a route at the pointer: node SPHERES first (screen-precise grab, nodeIndex set),
  //else the nearest solved centerline within grab range of the terrain hit (whole route).
  function _pickRouteAt(n, hit){
    if(B._routeNodeGroup && B._routeNodeGroup.visible && B._routeNodeGroup.children.length){
      var rc = P._objRay(n);
      if(rc){
        var hits = rc.intersectObjects(B._routeNodeGroup.children, false);
        if(hits.length){
          var ud = hits[0].object.userData;
          return { pathId: ud.pathId, nodeIndex: ud.nodeIndex };
        }
      }
    }
    if(!hit) return null;
    var defs = B.routeDefs ? B.routeDefs() : {}, best = null;
    for(var k in defs){
      if(!defs.hasOwnProperty(k)) continue;
      var def = defs[k];
      var reach = Math.max(3, ((def.params && def.params.widthM) || 3) * 0.75);
      var e = B._ensureRouteSolve ? B._ensureRouteSolve(def) : null;
      if(!e || !e.solve) continue;
      var sv = e.solve;
      for(var i = 0; i < sv.n; i++){
        var dx = sv.x[i] - hit.worldX, dz = sv.z[i] - hit.worldZ, d2 = dx * dx + dz * dz;
        if(d2 < reach * reach && (!best || d2 < best.d2)) best = { pathId: k, d2: d2 };
      }
    }
    return best ? { pathId: best.pathId, nodeIndex: null } : null;
  }

  //Edit ONE control point of a committed route (the inspector's Node section). patch =
  //{y} today (authored height offset, metres); x/z pass through for future nudges.
  //Reuses the node-drag commit spine: new points → joins → _editRoute re-solve+re-carve.
  B.patchRouteNode = function(pathId, nodeIndex, patch){
    var defs = B.routeDefs ? B.routeDefs() : {};
    var def = defs[pathId];
    if(!def || !def.points || nodeIndex == null || !def.points[nodeIndex] || !B._editRoute) return;
    var pts = def.points.map(function(p){ return { x: p.x, y: p.y || 0, z: p.z, sink: p.sink }; });
    if(patch.x != null) pts[nodeIndex].x = patch.x;
    if(patch.z != null) pts[nodeIndex].z = patch.z;
    if(patch.y != null) pts[nodeIndex].y = patch.y;
    //Per-node SINK (metres, + deeper, − proud): how far this stretch's kit pieces sit into the
    //ground, on top of the route's Sink. 0 clears it rather than storing a zero.
    if(patch.sink !== undefined) pts[nodeIndex].sink = patch.sink ? patch.sink : undefined;
    B._editRoute(pathId, pts, _computeRouteJoins(pts, pathId));
  };

  //Live transform ghost: transformed control polylines per selected route (the overlay
  //draws these as connectors; the real re-solve + re-carve land on commit).
  function _previewRouteTransform(ids, xp){
    var defs = B.routeDefs ? B.routeDefs() : {}, out = {};
    var ca = Math.cos(xp.dAngle || 0), sa = Math.sin(xp.dAngle || 0);
    var sc = (xp.dScale != null ? xp.dScale : 1), pvx = xp.pivotX || 0, pvz = xp.pivotZ || 0;
    for(var i = 0; i < (ids || []).length; i++){
      var def = defs[ids[i]]; if(!def) continue;
      out[ids[i]] = def.points.map(function(p){
        var ox = p.x - pvx, oz = p.z - pvz;
        return { x: pvx + sc * (ca * ox - sa * oz) + (xp.dx || 0), y: p.y || 0,
                 z: pvz + sc * (sa * ox + ca * oz) + (xp.dz || 0), sink: p.sink };
      });
    }
    B._routeXfPreview = out;
    P._updateRouteOverlay();
  }
})();
