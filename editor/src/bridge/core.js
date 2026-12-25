//bridge — the seam between the React UI (editor/ui) and the a-land runtime.
//
//React owns UI state (active tool, mode, per-tool option values) and pushes it
//here via setTool/setMode/setToolValues. The bridge owns the live terrain: it
//mounts the <a-scene>, grabs the TerrainDirector, turns pointer gestures into
//brush strokes (raycast → director.paintStroke), groups a drag into one undoable
//command, and exposes undo/redo + save. The UI never imports the runtime; it
//only talks to window.ALandEditor.
//
//Classic ES5 scripts (no build step), loaded after the runtime <script>s and before
//the UI module (editor/ui), which calls in on mount. The bridge is split across
//editor/src/bridge/*.js, loaded in this order (editor/index.html):
//
//  core          scene mount, React → bridge setters, brush tips, viewport, sun, minimap, camera
//  libraries     material folders + object / sound / cookie asset libraries
//  cursor        pointer → stroke plumbing, the 3D brush cursor and overlays
//  selection     pixel selection, transform tools, object selection, copy / cut / paste
//  gizmo         the transform gizmo and its drag-plane maths (tests/test-gizmo)
//  placement     placing objects / emitters / bed paint / lights; their selection state
//  sel-providers one selection gesture engine for every selectable kind; vector paths; routes
//  scatter       scatter brush, fills, hover ghosts, scale-reference markers
//  pointer       _attachPointer, the per-mode pointer dispatcher
//  shortcuts     undo / redo / save and keyboard shortcuts
//
//PRIVATE NAMES SHARED BETWEEN PARTS go through one namespace object, P (=
//ALandEditor._bridge). A part that DEFINES such a function lists it as `P.f = f;` at its
//top (function declarations hoist); a part that USES it calls `P.f(...)`. Shared
//constants are exported right after their declaration. Everything else stays private to
//its part. P is internal: the UI and layer-bridge talk to the public B.* API, never P.
//Part ORDER matters only for code that runs at load time: such code may use P names from
//EARLIER parts only. Everything inside functions runs after all parts have loaded.

window.ALandEditor = window.ALandEditor || {};

(function(){
  var B = window.ALandEditor;
  var P = B._bridge = B._bridge || {};

  //Used by other bridge parts, which reach them as P.<name> (see bridge/core.js).
  P._activeTipDesc = _activeTipDesc;
  P._applyViewToPatch = _applyViewToPatch;
  P._decodeImageFile = _decodeImageFile;
  P._fieldForStroke = _fieldForStroke;
  P._isBrushTool = _isBrushTool;
  P._selectedTip = _selectedTip;
  P._snapBrushHit = _snapBrushHit;
  P._strokeActive = _strokeActive;
  P._syncCameraControls = _syncCameraControls;


  //Keep the fly camera from sinking through the ground. Editor-side A-Frame
  //component (registered here, not in the runtime lib): each frame it lifts the
  //camera to at least `margin` metres above the real terrain height beneath it,
  //so WASD into a hillside or Q-descending past the surface stops at a hover
  //rather than burying you inside the mesh (where every raycast would miss).
  if(window.AFRAME && !AFRAME.components['aland-cam-clamp']){
    AFRAME.registerComponent('aland-cam-clamp', {
      //margin: the lowest the fly camera may sit over the ground, in metres. Was 8 m,
      //which kept you too far off the ground to work on single objects.
      //fullSpeedAt: height over the ground at and above which WASD / Q-E run at full
      //speed. Below it they slow down in proportion (never below minSpeedFrac), so a
      //camera 1 m off the grass doesn't shoot past the object it's working on.
      schema: { margin:       {type: 'number', default: 1},
                fullSpeedAt:  {type: 'number', default: 60},
                minSpeedFrac: {type: 'number', default: 0.03} },
      tick: function(){
        var d = B.director;
        if(!d || !d.isReady || !d.isReady()) return;
        this._scaleSpeed(d);
        //Orthographic axis views (top/front/side) place the camera deliberately — a
        //front/side view sits AT terrain height and a bottom view sits below it. Clamping
        //then would shove the camera up and the framed terrain right off screen ("the
        //whole view vanishes"). The fly camera (perspective) is the only one we keep above
        //the ground.
        if(B._proj && B._proj.isOrtho) return;
        var p = this.el.object3D.position;
        var floor = d.getHeightAt(p.x, p.z) + this.data.margin;
        if(p.y < floor) p.y = floor;
      },
      //Scale wasd-controls' acceleration and aland-fly-controls' speed by the
      //camera's height over the ground. Writes the components' data directly (both
      //read it every tick); the base values are taken once, from the markup.
      _scaleSpeed: function(d){
        var el = this.el, wasd = el.components['wasd-controls'], fly = el.components['aland-fly-controls'];
        if(!this._base){
          if(!wasd && !fly) return;
          this._base = { acc: wasd ? wasd.data.acceleration : 0, fly: fly ? fly.data.speed : 0 };
        }
        var p = el.object3D.position;
        var clear = p.y - d.getHeightAt(p.x, p.z);
        var f = Math.max(this.data.minSpeedFrac, Math.min(1, clear / this.data.fullSpeedAt));
        if(this._f != null && Math.abs(f - this._f) < 0.01) return;
        this._f = f;
        if(wasd) wasd.data.acceleration = this._base.acc * f;
        if(fly)  fly.data.speed = this._base.fly * f;
      }
    });
  }

  //Camera projection controller (editor-side A-Frame component). The runtime ships
  //a single PerspectiveCamera (A-Frame's <a-camera>); the editor adds focal-length
  //control + an Orthographic mode for top/front/side blueprint views. Ortho is a
  //SEPARATE THREE.OrthographicCamera that mirrors the perspective camera's world
  //transform each tick; toggling it just swaps which camera the scene + director
  //render/raycast through (sceneEl.camera + director.camera). WASD/fly + look still
  //drive the perspective entity, so the ortho view tracks it for free.
  if(window.AFRAME && !AFRAME.components['aland-projection']){
    AFRAME.registerComponent('aland-projection', {
      init: function(){
        var self = this;
        this.persp = this.el.getObject3D('camera') || null;
        this.ortho = new THREE.OrthographicCamera(-100, 100, 100, -100, 0.1, 30000);
        this.isOrtho = false;
        this.orthoSize = 300;          //vertical half-extent in metres (ortho "zoom")
        this._v = new THREE.Vector3();
        this._q = new THREE.Quaternion();
        //The camera object3D can attach a frame after init; grab it when it lands.
        this.el.addEventListener('object3dset', function(e){
          if(e.detail.type === 'camera'){ self.persp = self.el.getObject3D('camera'); }
        });
        window.addEventListener('resize', function(){ if(self.isOrtho) self.updateFrustum(); });
        B._proj = this;
      },
      //Vertical FOV (deg) <-> focal length on a 36×24mm full-frame sensor.
      focalToFov: function(mm){ return 2 * Math.atan(24 / (2 * Math.max(1, mm))) * 180 / Math.PI; },
      fovToFocal: function(fov){ return 12 / Math.tan((fov || 80) * Math.PI / 360); },
      //The project's current/default focal length, read from the live camera fov so the
      //UI can label it without ever CHANGING it.
      currentFocal: function(){
        var c = this.persp || this.el.getObject3D('camera');
        return this.fovToFocal(c && c.fov ? c.fov : 80);
      },
      setFocal: function(mm){
        this._focal = mm;
        //Drive it through the camera component so A-Frame's own resize handler keeps it.
        this.el.setAttribute('camera', 'fov', this.focalToFov(mm));
      },
      _aspect: function(){
        var c = this.el.sceneEl && this.el.sceneEl.canvas;
        return (c && c.height) ? c.width / c.height : 1.6;
      },
      updateFrustum: function(){
        var a = this._aspect(), h = this.orthoSize, w = h * a;
        this.ortho.left = -w; this.ortho.right = w; this.ortho.top = h; this.ortho.bottom = -h;
        this.ortho.near = (this.persp && this.persp.near) || 0.1;
        this.ortho.far  = (this.persp && this.persp.far)  || 30000;
        this.ortho.updateProjectionMatrix();
      },
      //Match the ortho frustum height to what the perspective camera frames at the point
      //it's actually looking at, so toggling persp<->ortho keeps the SAME view (no zoom /
      //reframe jump). The old version used altitude as the distance, which is only right
      //for a straight-down camera — on a pitched cam the true look-distance is much longer,
      //so ortho came out zoomed in and the view "changed significantly". Now we use the
      //real distance: raycast the screen centre, falling back to the forward/ground-plane
      //intersection when aimed at the sky.
      matchPerspScale: function(){
        if(!this.persp) return;
        var pos = this.persp.getWorldPosition(this._v);
        var dist;
        var hit = B.director && B.director.raycastTerrain(0, 0);
        if(hit && hit.point){
          dist = pos.distanceTo(new THREE.Vector3(hit.point.x, hit.point.y, hit.point.z));
        } else {
          var fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(this.persp.getWorldQuaternion(this._q));
          var gy = B.director ? B.director.getHeightAt(pos.x, pos.z) : 0;
          dist = (fwd.y < -1e-4) ? (pos.y - gy) / -fwd.y : (pos.y - gy);
        }
        dist = Math.max(20, Math.min(dist, 8000));
        var vfov = (this.persp.fov || 50) * Math.PI / 180;
        this.orthoSize = dist * Math.tan(vfov / 2);
      },
      zoom: function(mult){ this.orthoSize = Math.max(2, this.orthoSize * mult); this.updateFrustum(); },
      enableOrtho: function(on){
        var s = this.el.sceneEl;
        if(!this.persp) this.persp = this.el.getObject3D('camera');
        this.isOrtho = !!on;
        if(on){ this.matchPerspScale(); this.updateFrustum(); this._sync();
                s.camera = this.ortho; if(B.director) B.director.camera = this.ortho; }
        else  { s.camera = this.persp; if(B.director) B.director.camera = this.persp; }
      },
      _sync: function(){
        if(!this.persp) return;
        this.persp.getWorldPosition(this._v); this.persp.getWorldQuaternion(this._q);
        this.ortho.position.copy(this._v); this.ortho.quaternion.copy(this._q);
        this.ortho.updateMatrixWorld(true);
      },
      tick: function(){ if(this.isOrtho) this._sync(); }
    });
  }

  //Shared, React-writable UI state the pointer loop reads each gesture.
  B.ui = {
    mode: 'geom',          //'geom' | 'paint' | 'objects'
    toolId: 'raise',
    toolValues: {}         //per-tool option map (leftrail state.toolValues)
  };

  //Verbose console tracing (one line per stroke, fold timings). Off by default; opt in
  //with ?debug in the URL or localStorage['aland.debug'] = '1'.
  B._debug = (function(){
    try { if(/[?&]debug\b/.test(location.search)) return true; } catch(e){}
    try { return localStorage.getItem('aland.debug') === '1'; } catch(e){ return false; }
  })();
  B.director = null;
  B.cameraEl = null;
  B.history = null;        //ALand.core.History
  B.onHover = null;        //React sets: fn(worldPoint|null)
  B.onChange = null;       //React sets: fn() — called after stroke/undo/save to refresh status

  //Clone-tool (Stamp) interaction state. _cloneSource is the Shift-clicked world
  //point to copy FROM (cleared on tool switch). Each DRAG fixes offset = source − first dab
  //and clones outward with the brush (see stamp.js); the per-drag state — offset, the
  //frozen layer source, the pre-stroke composite rows — lives on the stroke session.
  //_cloneLive is where the source crosshair sits mid-drag (it travels with the brush).
  B._cloneSource = null;     //{x, z} | null
  B._cloneLive = null;       //{x, z} | null

  //--- Brush-tip registry -----------------------------------------------------
  //The bridge owns the canonical tip list so a brushIdx resolves the same way for
  //painting, the picker UI, and uploaded tips. Each descriptor is one of:
  //  procedural — { id, name, kind:'Procedural', hardness }   (round; Hardness + Squareness sliders shape it)
  //  imported   — { id, name, kind:'Imported', url }          (PNG under editor/tips)
  //  uploaded   — { id, name, kind:'Imported', file, decode:'luma', user:true }
  //Imported descriptors get their `.tip` (a BrushTip) filled in lazily on first decode.
  //The seed PNGs are 24-bit PACKED (a smooth ramp hidden in R,G,B); a tip you import is
  //read as brightness × alpha instead (decode:'luma', see BrushTip.decodeTipRGBA).
  //Uploaded tips are named by a hash of their bytes ('tip-…'), so a stroke's tipId means the
  //same picture after a reload, and they persist with the project (save.js saveBrushTips).
  //Tips are SCOPED BY KIND: terrain-sculpt brushes and texture-paint brushes are
  //independent sets, each with its own import button (a PNG imported while painting
  //terrain doesn't pollute the texture palette, and vice-versa). The procedural Round
  //is shared by both. Seed PNGs (splatter/cliff/crack) default to terrain. Object
  //tools reuse the terrain set (their brush is a coverage-mask brush). Uploaded tips
  //append after the seeds within their kind. brushIdx indexes into the active kind's list.
  var _round = { id:'round', name:'Round', kind:'Procedural', hardness:0 };
  B._tips = {
    terrain: [
      _round,
      { id:'splatter', name:'Splatter', kind:'Imported', url:'/editor/tips/splatter.png' },
      { id:'cliff',    name:'Cliff',    kind:'Imported', url:'/editor/tips/cliff.png' },
      { id:'crack',    name:'Crack',    kind:'Imported', url:'/editor/tips/crack.png' }
    ],
    texture: [ _round ]
  };
  //Which tip set is active right now: Paint mode → texture, everything else → terrain.
  function _tipKind(){ return (B.ui && B.ui.mode === 'paint') ? 'texture' : 'terrain'; }
  function _tipList(kind){ return B._tips[kind] || B._tips.terrain; }
  B.onTipsChanged = null;    //React sets: fn() — re-render the picker after decode/import
  //A short tool hint ("Nothing to fill there…") for the tool panel to show for a moment.
  //React subscribes via onHint; B._hint keeps the latest so a panel mounting late still sees it.
  B.onHint = null;
  B.hint = function(msg){ B._hint = { msg: msg, t: Date.now() }; if(B.onHint) B.onHint(B._hint); };
  function _tipsChanged(){ if(B.onTipsChanged) B.onTipsChanged(); }

  //Decode an <img>/canvas-able image element into a descriptor's .tip (a BrushTip).
  //Cross-browser canvas readback → decodeTipRGBA (the one unpack that serves both
  //24-bit-packed and 8-bit grey, R=G=B). The picker renders thumbnails by sampling
  //this .tip directly, so no data-URL preview is needed here.
  function _decodeInto(desc, img){
    var c = document.createElement('canvas');
    c.width = img.naturalWidth || img.width; c.height = img.naturalHeight || img.height;
    var g = c.getContext('2d');
    g.drawImage(img, 0, 0);
    var rgba = g.getImageData(0, 0, c.width, c.height).data;
    var data = ALand.runtime.tools.decodeTipRGBA(rgba, c.width, c.height, desc.decode || 'packed');
    desc.tip = ALand.runtime.tools.BrushTip({ data:data, width:c.width, height:c.height });
  }

  //Ensure an imported descriptor is decoded (async, once). Returns a Promise that settles
  //when the decode has landed (or failed); procedural descriptors resolve at once.
  //Re-renders the picker when the decode resolves.
  function _ensureTip(desc){
    if(!desc || desc.kind !== 'Imported' || desc.tip || desc._failed) return Promise.resolve();
    if(desc._promise) return desc._promise;
    var src = desc.url || (desc.file ? URL.createObjectURL(desc.file) : null);
    if(!src) return Promise.resolve();
    desc._promise = new Promise(function(resolve){
      var img = new Image();
      img.onload = function(){
        try { _decodeInto(desc, img); }
        catch(err){ desc._failed = true; console.warn('[a-faraway-land editor] tip decode failed', desc.name, err); }
        if(!desc.url) URL.revokeObjectURL(src);
        _tipsChanged(); resolve();
      };
      img.onerror = function(){
        desc._failed = true;
        console.warn('[a-faraway-land editor] tip image would not load', desc.name);
        if(!desc.url) URL.revokeObjectURL(src);
        resolve();
      };
      img.src = src;
    });
    return desc._promise;
  }

  //Every imported tip decoded. Boot waits on this before layers.json replays: a stroke
  //whose tip has not decoded yet replays as a plain Round, and the first fold would
  //bake that wrong shape into the composed tiles.
  B._whenTipsDecoded = function(){
    var all = B._tips.terrain.concat(B._tips.texture);
    return Promise.all(all.map(_ensureTip));
  };

  //Add a tip descriptor to a kind's list (persisted ones on load, fresh imports). Ids are
  //content hashes, so the same picture twice is one tip. Returns the descriptor in the list.
  B._addTip = function(kind, desc){
    var list = _tipList(kind);
    for(var i = 0; i < list.length; i++) if(list[i].id === desc.id) return list[i];
    list.push(desc); _tipsChanged();
    return desc;
  };

  //Remove an imported tip (user-imported only; the seeds stay). Strokes that used it replay
  //as Round from the next recompute on, the same as a tip whose file has gone missing.
  B.removeBrushTip = function(kind, id){
    var list = _tipList(kind);
    for(var i = 0; i < list.length; i++){
      if(list[i].id === id && list[i].user){ list.splice(i, 1); _tipsChanged(); return true; }
    }
    return false;
  };

  //FNV-1a over the file's bytes, plus its length: a stable name for an imported tip.
  function _tipHashId(bytes){
    var h = 0x811c9dc5;
    for(var i = 0; i < bytes.length; i++){ h ^= bytes[i]; h = Math.imul(h, 0x01000193) >>> 0; }
    return 'tip-' + bytes.length.toString(36) + '-' + ('0000000' + h.toString(16)).slice(-8);
  }

  function _activeTipDesc(){
    var list = _tipList(_tipKind());
    var idx = (B.ui.toolValues && typeof B.ui.toolValues.brushIdx === 'number') ? B.ui.toolValues.brushIdx : 0;
    return list[idx] || list[0];
  }

  //The decoded BrushTip for the current selection, or null (procedural → falloff).
  function _selectedTip(){
    var desc = _activeTipDesc();
    if(desc.kind !== 'Imported') return null;
    _ensureTip(desc);
    return desc.tip || null;
  }

  //The current brush SHAPE (hardness, squareness, imported tip), resolved exactly as
  //_strokeOpts resolves it for a 3D stroke, so the World workspace's 2D brush paints the
  //same footprint the tool panel's swatch shows.
  B._strokeShape = function(){
    var tv = B.ui.toolValues || {}, desc = _activeTipDesc() || {};
    return {
      hardness: (typeof tv.hardness === 'number') ? (tv.hardness / 100) : (desc.hardness || 0),
      squareness: (typeof tv.square === 'number') ? (tv.square / 100) : 0,
      tip: _selectedTip()
    };
  };

  //--- Brush-tip public API (React) -------------------------------------------
  //The picker renders the kind's list (so uploaded tips appear) and triggers decode.
  //kind defaults to the active mode's set; React passes it explicitly per panel.
  B.getBrushTips = function(kind){ var list = _tipList(kind || _tipKind()); list.forEach(_ensureTip); return list; };

  //Resolve a tip by id for op replay (the compositor needs the SAME tip a recorded
  //stroke used). Searches BOTH kinds since a recorded stroke's tipId may come from
  //either set. Procedural tips → null (the stored hardness reproduces the falloff);
  //imported tips are ensured-decoded and returned (null until decode lands).
  B._resolveTip = function(tipId){
    var kinds = ['terrain', 'texture'];
    for(var k = 0; k < kinds.length; k++){
      var list = B._tips[kinds[k]];
      for(var i = 0; i < list.length; i++){
        if(list[i].id === tipId){
          var d = list[i];
          if(d.kind !== 'Imported') return null;
          _ensureTip(d); return d.tip || null;
        }
      }
    }
    return null;
  };

  //Import one or more image files as brush tips. Each becomes an 'Imported' descriptor
  //(read as brightness × alpha), named by a hash of its bytes, decoded in-browser and
  //appended to the registry for the given kind ('terrain'|'texture', default = active
  //mode's set). The File is kept so the next save writes it into the project.
  //Returns the count queued; fires onTipsChanged as each resolves.
  B.importBrushFiles = function(fileList, kind){
    var k = kind || _tipKind();
    var files = Array.prototype.slice.call(fileList || []);
    var added = 0;
    files.forEach(function(file){
      if(!/^image\//.test(file.type)) return;
      added++;
      file.arrayBuffer().then(function(buf){
        var desc = B._addTip(k, { id: _tipHashId(new Uint8Array(buf)), name: file.name.replace(/\.[^.]+$/, ''),
                                  kind:'Imported', decode:'luma', user:true, file: file });
        return _ensureTip(desc);
      })['catch'](function(err){ console.warn('[a-faraway-land editor] could not import tip', file.name, err); });
    });
    return added;
  };

  //--- React → bridge ---------------------------------------------------------
  //Scale-marker reference gizmos persist across mode/layer changes (they're a global size
  //reference) — only the explicit "Clear markers" button removes them. The in-progress Path and
  //hover preview ARE mode-transient, so those still clear here.
  B.setMode = function(mode){ B.ui.mode = mode; if(B._cancelObjectPath) B._cancelObjectPath(); if(B._cancelSoundLine) B._cancelSoundLine(); if(B._cancelRoute) B._cancelRoute(); if(B._clearObjectPreview) B._clearObjectPreview(); if(B._updateSelectionOverlay) B._updateSelectionOverlay(); if(B._updateObjSelOverlay) B._updateObjSelOverlay(); if(B.updateSelectionGizmo) B.updateSelectionGizmo(); if(mode !== 'sound' && B.clearSoundSelection) B.clearSoundSelection(); if(mode !== 'lighting' && B._clearLightSelection) B._clearLightSelection(); if(mode !== 'paths' && B._clearRouteSelection) B._clearRouteSelection(); if(mode !== 'water' && B.clearWaterSelection) B.clearWaterSelection(); if(mode !== 'sound' && mode !== 'ambience' && B.audition && B.audition.active) B.audition.stop(); if(B._updateNavPaintOverlay) B._updateNavPaintOverlay(); if(B._updateBedPaintOverlay) B._updateBedPaintOverlay(); _syncCameraControls(); _runAfter('mode', mode); };
  B.setTool = function(toolId){
    B.ui.toolId = toolId;
    //Switching tools clears the clone source (the next Clone session starts fresh), any
    //in-progress Path, and the hover ghost. Scale-marker gizmos are LEFT in place (a persistent
    //size reference while you switch to Place/Line and build next to them) — cleared on mode exit.
    B._cloneSource = null; B._cloneLive = null;
    P._stopScatterFill();   //a hold-to-fill timer must not outlive the tool that started it
    if(B._cancelObjectPath) B._cancelObjectPath();
    if(B._cancelSoundLine) B._cancelSoundLine();
    if(B._cancelRoute) B._cancelRoute();
    if(B._clearObjectPreview) B._clearObjectPreview();
    //The bed overlay only draws for the bed tools, so it has to be refreshed when you pick
    //one — otherwise the painted regions stay invisible until the first stroke commits.
    if(B._updateBedPaintOverlay) B._updateBedPaintOverlay();
    if(B._updateSelectionOverlay) B._updateSelectionOverlay();
    if(B._updateObjSelOverlay) B._updateObjSelOverlay();
    if(B.updateSelectionGizmo) B.updateSelectionGizmo();
    _syncCameraControls(); P._updateCloneMarker(); P._updatePivotMarker();
    _runAfter('tool', toolId);
  };
  B.setToolValues = function(toolValues){
    B.ui.toolValues = toolValues || {};
    _selectedTip();   //warm the tip decode so it's ready by the time a stroke lands
    if(B.updateSelectionGizmo) B.updateSelectionGizmo();   //Move Axis change toggles the Free-mode Y arrow
    if(B._updatePivotMarker) B._updatePivotMarker();   //Pivot Center ↔ Cursor
    _runAfter('toolValues', B.ui.toolValues);
  };

  //--- extension points -----------------------------------------------------------
  //Other editor files EXTEND the setters above by registering a follow-up here — never by
  //saving B.setMode and assigning a wrapper. Wrapping made the outcome depend on the order of
  //<script> tags and on whether a file happened to load; a list says plainly who reacts.
  //Follow-ups run after the bridge's own work, in registration order, with the new value.
  //(Undo/redo and stroke filing have their own extension points: bridge/shortcuts.js.)
  var _after = { mode: [], tool: [], toolValues: [] };
  function _runAfter(kind, arg){
    var list = _after[kind];
    for(var i = 0; i < list.length; i++) list[i](arg);
  }
  B.afterSetMode = function(fn){ _after.mode.push(fn); };
  B.afterSetTool = function(fn){ _after.tool.push(fn); };
  B.afterSetToolValues = function(fn){ _after.toolValues.push(fn); };

  //A tool is "paintable" iff a kernel registered under its id. Selection / object
  //tools have no kernel, so the pointer loop leaves the camera alone for them.
  function _isBrushTool(){
    return !!(window.ALand && ALand.runtime.tools.registry.get(B.ui.toolId));
  }

  //The Paint-mode tools that author texture-layer COVERAGE. They have no registered
  //height kernel (coverage is folded from the op log by TextureCompositor, which picks
  //its kernel from op.toolId), so _isBrushTool can't see them — this set does.
  var COVERAGE_TOOLS = { brush: 1, eraser: 1, bucket: 1, smudge: 1, blur: 1 };

  //Should a left-drag author the active layer right now? For a TEXTURE layer, only a
  //Paint-mode coverage tool counts — so a stray Sculpt drag on a texture layer does
  //nothing (no accidental height edit, no coverage). For terrain/objects it's the
  //usual registered-kernel test.
  function _strokeActive(){
    //Painting a saved mask (B.maskEdit): the Paint tools paint the mask, whatever layer owns it.
    if(B._isMaskStroke && B._isMaskStroke()) return !!COVERAGE_TOOLS[B.ui.toolId] && B.ui.toolId !== 'smudge' && B.ui.toolId !== 'blur';
    if(B._isTextureStroke && B._isTextureStroke())
      return B.ui.mode === 'paint' && !!COVERAGE_TOOLS[B.ui.toolId];
    return _isBrushTool();
  }

  //Pick the field for the current mode. geom → height; paint → splat channel.
  function _fieldForStroke(){
    if(B.ui.mode === 'paint'){
      var ch = B.paramMap.splatChannel(B.ui.toolValues && B.ui.toolValues.matIdx);
      return new ALand.runtime.tools.SplatField(B.director, ch);
    }
    return new ALand.runtime.tools.HeightField(B.director);
  }

  //The editor uses ONE nav scheme for every tool: WASD/EQ to move + middle/right
  //drag to look (see _attachPointer). A-Frame's look-controls would steal the
  //left button (which we need for painting and, later, selection) and — toggled
  //on/off per tool — was dropping the camera orientation on tool switches. So we
  //never attach it; this just guarantees it's gone.
  function _syncCameraControls(){
    if(B.cameraEl) B.cameraEl.removeAttribute('look-controls');
  }

  //--- viewport controls (center-strip + nav widget + axis gizmo) -------------
  //All React-writable. The pointer/wheel loop reads B._navMode each gesture; the
  //projection component reads focal/ortho; the patch + object passes read B._viewMode.

  //Navigation gesture for a right/middle-drag: orbit (rotate about the point under
  //the cursor), pan (slide along the view plane), or zoom (dolly along the view ray).
  B._navMode = 'orbit';
  B.setNavMode = function(m){ B._navMode = m || 'orbit'; };

  //Global snap: discrete placements/transforms land on a world grid of `step` metres
  //(0 = free), phase-shifted by `offset`. Brush strokes snap too — see _snapBrushHit, which
  //makes the circle/preview "bounce from point to point".
  //DEFAULT IS FREE. This used to default to 1 m, which quantized every object drag to a metre
  //with no obvious way out (the Snap popover's Free chip silently failed to commit). Snapping
  //of any kind — objects, placements, brush bounce — is now something you opt into via the
  //viewport Snap control. Hold Ctrl while dragging the gizmo to bypass it for one drag.
  B.snap = { step: 0, offset: 0 };
  B.setSnap = function(s){
    if(!s) return;
    if(s.step != null)   B.snap.step   = Math.max(0, +s.step || 0);
    if(s.offset != null) B.snap.offset = +s.offset || 0;
  };
  B.snapWorld = function(v){
    var st = B.snap && B.snap.step;
    if(!st || st <= 0) return v;
    var off = B.snap.offset || 0;
    return Math.round((v - off) / st) * st + off;
  };
  //Snap a raycast hit's world position to the grid for brush strokes/previews, so the
  //paint/geometry circle bounces point-to-point instead of gliding. Only active for
  //actual brush strokes (geom kernels + paint coverage tools) and only when a grid step
  //is set — selection/object tools snap through their own paths. Mutates and returns the
  //hit (callers already treat it as scratch). hit.point is kept in sync for the preview.
  function _snapBrushHit(hit){
    if(!hit || !(B.snap && B.snap.step > 0) || !_strokeActive()) return hit;
    hit.worldX = B.snapWorld(hit.worldX);
    hit.worldZ = B.snapWorld(hit.worldZ);
    if(hit.point){ hit.point.x = hit.worldX; hit.point.z = hit.worldZ; }
    return hit;
  }

  //View mode: 'preview' (full lit+sky+fog), 'texture' (albedo, flat neutral light),
  //'solid' (clay), 'wire' (wireframe). Terrain rides the shader's u_debugView channel
  //(0 normal, 6 neutral-lit albedo, 9 clay) + per-material wireframe; objects get a
  //wireframe toggle + a swapped clay material we cache so we can restore it.
  B._viewMode = 'preview';
  //Terrain diagnostic channel per view mode: 0 = full shaded (preview/wire),
  //10 = fullbright sRGB albedo (texture), 9 = dull-red clay off the base normal.
  //'ambience' is a DATA view rather than a shading one: it borrows Texture's flat-lit albedo
  //and pins the painted bed overlay on (see setViewMode), so you can see every soundscape
  //region while doing something else entirely.
  //'masks' is the same kind of data view for the saved masks: the selected (or previewed)
  //mask in red over a clay map (mask-edit.js draws it through the same overlay channel).
  var VIEW_DEBUG = { preview: 0, texture: 10, solid: 9, wire: 0, ambience: 10, masks: 10 };
  //Apply the current view mode to ONE terrain patch's material. Pulled out so a patch can
  //inherit the mode the instant it streams in (see the _acquirePatch hook) instead of
  //flashing the default look until the slow re-apply catches it.
  function _applyViewToPatch(p){
    var m = p && p.mesh && p.mesh.material; if(!m) return;
    var dv = VIEW_DEBUG[B._viewMode] != null ? VIEW_DEBUG[B._viewMode] : 0;
    var wire = (B._viewMode === 'wire');
    if(m.uniforms && m.uniforms.u_debugView) m.uniforms.u_debugView.value = dv;
    if(m.wireframe !== wire) m.wireframe = wire;
    //Collapse the LOD-crack skirts onto the surface in wireframe so the chunk borders
    //don't draw as a fringe of vertical lines dropping into the ground.
    if(m.uniforms && m.uniforms.u_skirtDepth) m.uniforms.u_skirtDepth.value = wire ? 0 : 1.5;
    //A patch that streams in mid-session must inherit the bed overlay too, or the regions
    //stop at the edge of whatever was already resident.
    _applyBedToPatch(p);
  }
  B._applyViewToPatch = _applyViewToPatch;

  //--- ambience bed overlay (terrain-material path) ---------------------------------------
  //Set by layer-bridge's _updateBedPaintOverlay: the whole-world canvas texture, the world
  //rect it covers, and the mode. Kept here rather than there because this is the file that
  //owns "reach every terrain patch material", including patches that arrive later.
  B._bedOverlay = { tex: null, origin: [0, 0], extent: [1, 1], mode: 0 };

  //Opt this build's terrain materials into compiling the overlay at all. It is a #define,
  //read when a patch material is constructed, and it is off by default so a shipped world
  //does not spend a texture unit on an editor-only surface (terrain.frag's
  //ALAND_BED_OVERLAY banner). Done here, at module scope, to be ahead of the first patch.
  if(window.ALand && ALand.runtime && ALand.runtime.TerrainMaterial
     && ALand.runtime.TerrainMaterial.setBedOverlayEnabled){
    ALand.runtime.TerrainMaterial.setBedOverlayEnabled(true);
  }

  function _applyBedToPatch(p){
    var m = p && p.mesh && p.mesh.material, u = m && m.uniforms;
    if(!u || !u.u_bedOn) return false;          //pre-regen shader: no bed uniforms yet
    var o = B._bedOverlay;
    if(ALand.runtime.FieldAtlas) ALand.runtime.FieldAtlas.H.put('BED', o.tex);   //where the shader reads it
    u.u_bedOrigin.value.set(o.origin[0], o.origin[1]);
    u.u_bedExtent.value.set(o.extent[0], o.extent[1]);
    u.u_bedOn.value = o.tex ? o.mode : 0;
    return true;
  }

  //Push the current overlay to every resident patch. Returns false when the terrain shader
  //predates the regen that carries the sampling code — that is the signal for layer-bridge
  //to keep drawing its draped fallback sheet instead, so the overlay never simply vanishes.
  B._pushBedOverlay = function(tex, origin, extent, mode){
    B._bedOverlay = { tex: tex || null, origin: origin || [0, 0], extent: extent || [1, 1], mode: mode || 0 };
    var d = B.director;
    if(!d || !d.patches) return false;
    var any = false;
    for(var i = 0; i < d.patches.length; i++) if(_applyBedToPatch(d.patches[i])) any = true;
    //No patches resident yet ⇒ unknowable from the materials, so ask the shader SOURCE. The
    //generated bundle is the authority on whether the regen carrying this block has landed.
    if(!d.patches.length){
      var src = ALand.runtime.shaders && ALand.runtime.shaders.terrainFrag;
      return !!(src && src.indexOf('u_bedOn') >= 0);
    }
    return any;
  };
  B.setViewMode = function(m){
    B._viewMode = m || 'preview';
    //The bed overlay reads B.ui.viewMode, and the React shell owns B.ui — mirror it here so
    //the overlay can't disagree with the dropdown that set it.
    if(B.ui) B.ui.viewMode = B._viewMode;
    B.applyViewMode();
    if(B._updateBedPaintOverlay) B._updateBedPaintOverlay();
  };
  B.applyViewMode = function(){
    var d = B.director; if(!d) return;
    var wire = (B._viewMode === 'wire');
    //Terrain patches: drive the diagnostic channel + wireframe on every patch material.
    if(d.patches){
      for(var i = 0; i < d.patches.length; i++) _applyViewToPatch(d.patches[i]);
    }
    //Objects: wireframe + a clay override (cached originals so Preview/Texture restore).
    var setWire = function(mat, on){
      if(Array.isArray(mat)){ for(var k = 0; k < mat.length; k++) if(mat[k]) mat[k].wireframe = on; }
      else if(mat) mat.wireframe = on;
    };
    var inst = d._objectInstancer;
    if(inst && inst.group){
      inst.group.traverse(function(o){
        if(!o.isMesh && !o.isInstancedMesh) return;
        if(!o.userData._origMat) o.userData._origMat = o.material;
        //Clay only swaps single-material meshes (multi-material glTF keeps its maps,
        //just unlit-flagged off); wireframe applies to every sub-material.
        if(B._viewMode === 'solid' && !Array.isArray(o.userData._origMat)){
          if(!o.userData._clayMat){
            o.userData._clayMat = new THREE.MeshStandardMaterial({ color: 0x8a4a3c, roughness: 0.95, metalness: 0.0 });
            //Clay is a whole different material, so it displaces nothing unless we say so — a
            //conformed object would jump back to its flat-bottomed self the moment you switch
            //to Solid, which reads as a bug in the conform rather than in the view mode.
            if(ALand.runtime.ObjectMaterial) ALand.runtime.ObjectMaterial.attachConform(o.userData._clayMat);
          }
          o.material = o.userData._clayMat; o.material.wireframe = false;
          //Clay is deliberately unlit-looking, but it must not LIE ABOUT THE OBJECT'S SHAPE to
          //anything else. TerrainSunCSM reads each caster's cutout (alphaMap/map + alphaTest)
          //off whatever material the mesh is wearing, and clay carries no maps — so a cascade
          //rebuild while Solid is up gave every tree a crate-shaped shadow, which then survived
          //the switch back to Preview. Point the CSM at the real material instead. (Other half
          //of this pair: TerrainSunCSM._rebuildCasters.)
          o.userData._alandShadowSourceMat = o.userData._origMat;
        } else {
          o.material = o.userData._origMat;     //shared materials are fine — view state is global
          o.userData._alandShadowSourceMat = null;
          setWire(o.material, wire);
        }
      });
    }
  };

  //Camera projection. Focal length (mm) maps to vertical FOV; ortho swaps the active
  //camera. Defaults match the UI label (Persp · 50mm).
  B.cameraProj = { type: 'persp', focal: 50 };
  B.setCameraProjection = function(p){
    if(!p || !B._proj) return;
    if(p.reset && B.cameraProj.defaultFocal) p = Object.assign({}, p, { focal: B.cameraProj.defaultFocal });
    if(p.focal != null){ B.cameraProj.focal = +p.focal; B._proj.setFocal(B.cameraProj.focal); }
    if(p.type != null && p.type !== B.cameraProj.type){
      B.cameraProj.type = p.type;
      //Just swap projection IN PLACE — no re-aim, no move. The ortho camera mirrors the
      //perspective camera's exact position + orientation each tick (_sync), so it's already
      //aligned with whatever you're looking at right now; switching only changes persp<->
      //parallel. (matchPerspScale inside enableOrtho sets the ortho zoom to match, but never
      //touches orientation.)
      B._proj.enableOrtho(p.type === 'ortho');
    }
    if(B.onCameraChange) B.onCameraChange();   //keep the UI label in sync
  };

  //After moving the camera object3D directly (lookAt/position), mirror the transform
  //back onto the A-Frame attributes in the rotation component's YXZ Euler order. Without
  //this the next look-drag reads the STALE getAttribute('rotation') and snaps the view
  //back — so a framed/axis view would jump the instant you nudge the mouse.
  function _commitCamXform(){
    var o = B.cameraEl.object3D, R = 180 / Math.PI;
    var e = new THREE.Euler().setFromQuaternion(o.quaternion, 'YXZ');
    B.cameraEl.setAttribute('rotation', { x: e.x * R, y: e.y * R, z: e.z * R });
    B.cameraEl.setAttribute('position', { x: o.position.x, y: o.position.y, z: o.position.z });
  }

  //Aim the camera ENTITY at a world point. We can't use object3D.lookAt here: that helper
  //REVERSES its convention for non-cameras (it points +Z, not -Z, at the target when the
  //object isn't itself a THREE.Camera). B.cameraEl.object3D is the <a-camera> ENTITY (a
  //plain Object3D, the camera is a child), so object3D.lookAt aimed us 180° wrong — straight
  //at the sky, with the gizmo's Y/Z flipped. Build the camera-basis look matrix by hand
  //(−Z toward target) instead, with a non-+Y up when looking near-vertical to dodge the
  //degenerate-up flip, then commit so fly/look continue smoothly.
  function _aimCamAt(target){
    var o = B.cameraEl.object3D;
    var pos = o.getWorldPosition(new THREE.Vector3());
    var dir = new THREE.Vector3().subVectors(target, pos);
    if(dir.lengthSq() < 1e-6) return;
    //Near-vertical (straight down/up) → world +Y up is degenerate, so use +Z as the screen
    //"up" so the +Z (front) axis reads at the TOP of a top-down view, not the bottom.
    var up = (Math.abs(dir.normalize().y) > 0.999) ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(0, 1, 0);
    var m = new THREE.Matrix4().lookAt(pos, target, up);   //camera basis: −Z faces target
    o.quaternion.setFromRotationMatrix(m);
    _commitCamXform();
  }
  B.aimCameraAt = _aimCamAt;   //public: the nav-debug follow camera aims with this

  //Where is the camera currently looking, and how far away? This is the pivot the framing
  //+ axis views rotate around. It must ALWAYS be a point ON the terrain — if we pivoted
  //around a sky point (which happens whenever you're aimed at the horizon), the axis views
  //would frame empty sky. So: raycast the screen centre first; if that misses (looking up/
  //at the horizon), fall back to the ground directly under the camera. Never a sky point.
  function _viewFocus(){
    var o = B.cameraEl.object3D;
    var pos = o.getWorldPosition(new THREE.Vector3());
    var hit = B.director && B.director.raycastTerrain(0, 0);
    if(hit && hit.point){
      var target = new THREE.Vector3(hit.point.x, hit.point.y, hit.point.z);
      return { target: target, dist: Math.max(20, pos.distanceTo(target)) };
    }
    var gy = B.director ? B.director.getHeightAt(pos.x, pos.z) : 0;
    return { target: new THREE.Vector3(pos.x, gy, pos.z), dist: Math.max(60, pos.y - gy) };
  }

  //Frame the whole world: park the camera high + south, pitched down, looking at center.
  B.frameAll = function(){
    var size = B.getWorldSize(); if(!size || !B.cameraEl) return;
    var cx = size[0] / 2, cz = size[1] / 2, span = Math.max(size[0], size[1]);
    var o = B.cameraEl.object3D;
    o.position.set(cx, span * 0.6, cz + span * 0.55);
    _aimCamAt(new THREE.Vector3(cx, 0, cz));
    if(B._proj && B._proj.isOrtho){ B._proj.matchPerspScale(); B._proj.updateFrustum(); }
  };

  //Snap to an orthographic axis view (Blender numpad: 7 top, 1 front, 3 right; the
  //`back` set are the Ctrl-modified opposites). Unlike a "frame world" jump, this pivots
  //around what you're CURRENTLY looking at, keeps the same distance/scale, and just
  //rotates the camera onto the chosen axis — so the terrain stays put on screen and you
  //drop into ortho right where you were. Camera projection now persists (no auto-exit).
  B.setAxisView = function(which){
    if(!B.cameraEl || !B.director) return;
    var f = _viewFocus(), o = B.cameraEl.object3D;
    var DIR = {
      top:[0,1,0], bottom:[0,-1,0], front:[0,0,1], back:[0,0,-1], right:[1,0,0], left:[-1,0,0]
    }[which] || [0,1,0];
    o.position.set(
      f.target.x + DIR[0] * f.dist,
      f.target.y + DIR[1] * f.dist,
      f.target.z + DIR[2] * f.dist
    );
    _aimCamAt(f.target);   //camera-correct aim (handles the degenerate straight-down/up up-vector)
    if(B._proj){
      B.cameraProj.type = 'ortho';
      B._proj.enableOrtho(true);                 //sets a scale from altitude — override next
      //Match the ortho frustum to what the perspective camera framed at the focus point,
      //so flipping axes keeps the same on-screen size (no vanish / zoom jump).
      var vfov = ((B._proj.persp && B._proj.persp.fov) || 80) * Math.PI / 180;
      B._proj.orthoSize = Math.max(2, f.dist * Math.tan(vfov / 2));
      B._proj.updateFrustum();
    }
    if(B.onCameraChange) B.onCameraChange();   //React: reflect ortho in the camera popover
  };

  //Save a PNG of the current view to disk (dev-server write endpoint, same as save.js).
  //A-Frame's canvas isn't preserveDrawingBuffer, so render once on demand then read it
  //back in the same frame before the browser clears the buffer.
  B.saveSnapshot = function(){
    var s = B._scene; if(!s || !s.renderer || !s.canvas) return Promise.reject(new Error('scene not ready'));
    s.renderer.render(s.object3D, s.camera);
    var dataUrl = s.canvas.toDataURL('image/png');
    var base64 = dataUrl.split(',')[1];
    var name = 'snapshots/snapshot-' + new Date().toISOString().replace(/[:.]/g, '-') + '.png';
    return fetch('/editor-api/write-file', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: name, base64: base64, root: 'repo' })   //repo root accepts snapshots/ only
    }).then(function(r){ if(!r.ok) throw new Error('write failed'); return r.json(); })
      .then(function(j){ console.info('[a-faraway-land editor] snapshot →', j.path); return j.path; });
  };

  //--- scene mount + director hookup ------------------------------------------
  B.mountScene = function(stageEl){
    if(B._mounted) return; B._mounted = true;
    //vr-mode-ui disabled → no fullscreen/VR goggle button (this is a 2D editor).
    //No fps-counter / aland-stats / aland-debug-render here: those are runtime
    //diagnostics, not editor chrome. The camera is parked high and pitched well
    //down so it looks AT the terrain — with look-controls stripped for brush
    //tools a horizon-facing camera would make every raycast miss the ground.
    //shadow="type: pcfsoft" enables the renderer's shadow maps at mount (before the
    //terrain materials compile — no needsUpdate sweep later). Costs ~nothing until a
    //placed light actually casts (LightInstancer flips castShadow per its budget).
    stageEl.insertAdjacentHTML('beforeend',
      '<a-scene embedded vr-mode-ui="enabled: false" background="color: #87ceeb" ' +
        //antialias EXPLICITLY, not A-Frame's default of 'auto' (which resolves to !isMobile).
        //Foliage cutouts ask for alpha-to-coverage (ObjectMaterial.applyCutout), and that spends
        //MSAA samples on the mask's edge — with a single-sample framebuffer the shader falls back
        //to the old binary discard and the setting silently does nothing. The compiled runtime
        //already pins it the same way (compile.js).
        //
        //TONE MAPPING MUST MATCH compile.js. A-Frame's renderer default is `toneMapping: no`
        //(NoToneMapping), so the editor used to clip HDR straight to white while the compiled
        //export rolled it off through ACES — the viewport was lying about what ships. It also
        //made every specular highlight read as a flat white blob, since the sun sits at
        //intensity 3.0 (core/sun-cycle.js) and anything over 1.0 simply clamped. terrain.frag
        //already calls toneMapping() gated on the define Three.js injects only when the
        //renderer HAS a tone mapper, so terrain and objects both pick this up with no shader
        //change.
        'renderer="antialias: true; toneMapping: ACESFilmic; exposure: 1" ' +
        'shadow="type: pcfsoft" ' +
        'fog="type: exponential; color: #87ceeb; density: 0.0005">' +
        '<a-land-terrain src="' + B.projectUrl('map.json') + '" wind-shadow-rate="0"></a-land-terrain>' +
        //The sun is OURS now. A-Frame injects a default directional+ambient pair into any
        //scene that declares no light, and drops them the instant one IS declared — so
        //these two take the sun off autopilot and put it on the Lighting panel's slider
        //(core/sun-cycle.js: arc, colour, airmass). castShadow stays off: the terrain
        //shadows itself analytically from the horizon map, and object casters get their
        //own cascades later. Positioned by B.setSun, which the scene's `loaded` fires.
        '<a-entity id="aland-sun" light="type: directional; castShadow: false"></a-entity>' +
        '<a-entity id="aland-sky" light="type: ambient"></a-entity>' +
        //near: 0.3 (A-Frame's default is 0.005 m!) — depth precision goes with the
        //near plane, and at 5 mm the far field quantizes into metres-thick bands: the
        //sea sheet z-striped against the seabed from any high viewpoint. 30 cm is
        //still closer than the orbit camera ever gets to terrain, and buys ~60×.
        '<a-camera position="2048 480 2560" rotation="-44 0 0" camera="near: 0.3" ' +
          'wasd-controls="acceleration: 200" aland-fly-controls="speed: 120" ' +
          'aland-cam-clamp="margin: 1" aland-projection aland-gizmo-scale></a-camera>' +
      '</a-scene>');
    B._scene = stageEl.querySelector('a-scene');
    B._sunEl = B._scene.querySelector('#aland-sun');
    B._skyEl = B._scene.querySelector('#aland-sky');
    //A-Frame sizes its canvas to the container at mount; if the pane wasn't laid
    //out yet the canvas comes up 0×0 (blank, and NDC math divides by zero → every
    //click misses). Nudge a resize once the scene has rendered.
    B._scene.addEventListener('loaded', _forceResize);
    //The light object3Ds don't exist until the entities initialize, so the sun can't be
    //placed at mount — place it the moment it can be.
    B._scene.addEventListener('loaded', function(){ B.setSun(); _enableShadowMaps(); });
    B._scene.addEventListener('renderstart', _enableShadowMaps);
    P._waitForDirector();
    P._attachPointer(stageEl);
  };

  //TURN THE SHADOW MAP ON. Nothing else does.
  //
  //A-Frame's shadow SYSTEM only calls setShadowMapEnabled(true) when one of ITS light or
  //shadow COMPONENTS registers a caster. Every caster in a-land is a raw three.js object —
  //LightInstancer builds THREE.PointLight/SpotLight directly, ObjectInstancer builds
  //InstancedMeshes directly — so A-Frame never learns a caster exists and
  //renderer.shadowMap.enabled stays false. The `shadow="type: pcfsoft"` on the scene only
  //configures the type; it does not switch the map on.
  //
  //The symptom was maddeningly specific: LightInstancer sets castShadow, sets the map size,
  //sets the bias, sizes shadow.camera.far to the light's range, terrain.frag calls
  //getPointShadow — every part of the chain correct, rendering into a shadow map that was
  //never allocated. Placed lights simply cast nothing, and no error is raised anywhere.
  //AND LEAVE IT ON DEMAND. autoUpdate re-rasterizes every caster into every shadow-map face on
  //EVERY FRAME, forever — and a-land's casters are placed objects, so that is every InstancedMesh
  //at every LOD level, with frustum culling deliberately off, into up to two shadow lights (a
  //PointLight being six cube faces). Scatter a hillside of grass and that alone is the frame
  //budget, whether or not anything moved.
  //
  //Nothing in an a-land scene animates. The shadow map is stale only when an object moves, a
  //light moves, or the ground under either changes — all of which already have a signal, because
  //TerrainSunCSM needed exactly the same thing. TerrainDirector.invalidateLightShadows() rides
  //alongside its two sun invalidators and is consumed once, in tick.
  function _enableShadowMaps(){
    var r = B._scene && B._scene.renderer;
    if(!r || B._shadowsOn) return;
    B._shadowsOn = true;
    r.shadowMap.enabled = true;
    r.shadowMap.type = THREE.PCFSoftShadowMap;
    r.shadowMap.autoUpdate = false;
    //Whatever is already in the scene has never been rendered into the map — ask for one pass.
    r.shadowMap.needsUpdate = true;
    if(B.director && B.director.invalidateLightShadows) B.director.invalidateLightShadows();
    //Materials compiled before the map existed carry a program built without USE_SHADOWMAP.
    //Three rebuilds on a lights-state change but not on this one, so ask explicitly — a
    //one-off recompile of everything currently in the scene.
    B._scene.object3D.traverse(function(o){
      if(!o.material) return;
      var m = Array.isArray(o.material) ? o.material : [o.material];
      for(var i = 0; i < m.length; i++) if(m[i]) m[i].needsUpdate = true;
    });
  }

  function _forceResize(){
    var fire = function(){
      try{ if(B._scene && B._scene.resize) B._scene.resize(); }catch(_){}
      window.dispatchEvent(new Event('resize'));
    };
    requestAnimationFrame(fire);
    setTimeout(fire, 250);
  }

  //--- the sun ----------------------------------------------------------------
  //One slider drags the sun from horizon to horizon; core/sun-cycle.js turns that into a
  //direction, a colour and a brightness (airmass → Rayleigh extinction — sunsets are
  //derived, not painted). Everything downstream follows for free: the terrain's horizon
  //shadow reads `directionalLights[0].direction`, so the shadows swing with it, and no
  //re-bake is needed at any hour — that is the whole point of the horizon map.
  //
  //Colours go to three as LINEAR rgb (setRGB), never as the hex — the hex is sRGB, for the
  //panel's swatch. Confusing the two is a two-stop brightness error you can't see coming.

  B.getSun = function(){
    if(!B._sun){
      var d = ALand.core.SunCycle.DEFAULTS;
      B._sun = {};
      for(var k in d) if(d.hasOwnProperty(k)) B._sun[k] = d[k];
    }
    return B._sun;
  };

  //Partial patch ({time}, {arc}, …). Returns the evaluated state (the panel reads it back).
  B.setSun = function(patch){
    var s = B.getSun(), k;
    if(patch) for(k in patch) if(patch.hasOwnProperty(k)) s[k] = patch[k];
    //Persist to the .aland (settings.bakes.sun; debounced there) so the sun survives a reload.
    if(patch && B.setBakeSetting) B.setBakeSetting('sun', Object.assign({}, s));
    var e = ALand.core.SunCycle.evaluate(s);
    B.sunState = e;

    if(B._sunEl){
      //A directional light's direction is (position − target) and its target sits at the
      //world origin, so position = direction × 10 km IS the direction — independent of
      //where the terrain happens to live in world space.
      B._sunEl.object3D.position.set(e.direction.x * 1e4, e.direction.y * 1e4, e.direction.z * 1e4);
      var sun = B._sunEl.getObject3D('light');
      if(sun){ sun.color.setRGB(e.color.r, e.color.g, e.color.b); sun.intensity = e.intensity; }
    }
    if(B._skyEl){
      var sky = B._skyEl.getObject3D('light');
      if(sky){ sky.color.setRGB(e.ambient.r, e.ambient.g, e.ambient.b); sky.intensity = e.ambientIntensity; }
    }
    //Sky + fog: poke the three objects directly rather than setAttribute — this runs on
    //every frame of a slider drag, and re-initing the fog component 60×/s would rebuild
    //every material in the scene.
    var so = B._scene && B._scene.object3D;
    if(so){
      if(so.background && so.background.isColor) so.background.setRGB(e.bg.r, e.bg.g, e.bg.b);
      if(so.fog && so.fog.color) so.fog.color.setRGB(e.bg.r, e.bg.g, e.bg.b);
    }

    //Rebuild the reflected sky from the same state that just set the sun, the ambient and
    //the background — so a surface's reflection can never disagree with the light falling
    //on it. Called unconditionally, including on every frame of a slider drag: SkyEnvironment
    //throttles on how far the sun has actually moved, and a PMREM pass is far too expensive
    //to issue at drag rate. Cheap no-op until the module is loaded.
    var SE = ALand.runtime && ALand.runtime.SkyEnvironment;
    if(SE && so && B._scene.renderer) SE.update(B._scene.renderer, so, e);

    return e;
  };

  //Live viewport stats for the HUD: triangle count over currently-visible patches
  //and the world footprint. Cheap enough to poll on an interval. Returns null
  //until the director is up.
  B.getStats = function(){
    var d = B.director;
    if(!d || !d.patches) return null;
    var visible = 0, idxCount = 0;
    for(var i = 0; i < d.patches.length; i++){
      var m = d.patches[i].mesh;
      if(m && m.visible){
        visible++;
        if(m.geometry && m.geometry.index) idxCount = m.geometry.index.count;
      }
    }
    var size = (d.mapJson && d.mapJson.bounds && d.mapJson.bounds.size) || null;
    return { tris: visible * (idxCount / 3), patches: visible, worldSize: size };
  };

  //The project's materials (from the loaded MaterialLibrary / map.json), for the
  //material picker + Assets panel. Returns [{ name, index, tiling, hasHeight, folder, maps,
  //normalFlipY, ormRouting, thumb }]. `maps` flags which source maps the material has (for
  //the Edit form's slot prefill); `thumb` is the cached preview ball if already rendered
  //(else null — call getMaterialThumb(index) to render lazily).
  B.getMaterials = function(){
    var d = B.director, lib = d && d.materialLibrary;
    if(!lib || !lib.materials) return [];
    var ML = ALand.runtime.MaterialLibrary;
    return lib.materials.map(function(m, i){
      var s = m._sources || {};
      //hasHeight/maps.height go through ML.hasHeightImage, not `m.height`: a material
      //imported this session has its bytes in the atlas but no path on disk yet, so the
      //path alone would report "no height map" and the Edit form would drop the slot.
      return {
        name: m.name, index: i,
        tiling: (m.tiling != null ? m.tiling : ML._TILING_DEFAULT),
        hasHeight: ML.hasHeightImage(m),
        displacementScale: (m.displacementScale != null ? m.displacementScale : 0.15),
        stochasticTiling: ML.stochasticOf(m),
        //Height-blend strength: what the library RESOLVED (auto-on at 0.3 when the material
        //has a height map, 0 when it doesn't), plus whether that was set by hand — the form
        //shows a blank "auto" field until someone overrides it.
        heightBlend: (lib.heightBlend && lib.heightBlend[i] != null) ? lib.heightBlend[i] : 0,
        heightBlendExplicit: !!m._hbExplicit,
        emissiveIntensity: (m.emissiveIntensity != null ? m.emissiveIntensity : null),
        folder: (m.folder != null ? m.folder : null),
        maps: { albedo: !!s.albedo, normal: !!s.normal, orm: !!s.orm,
                height: ML.hasHeightImage(m), emissive: ML.hasEmissiveImage(m) },
        normalFlipY: !!m._normalFlipY, ormRouting: m._ormRouting || null,
        surfaceType: m.surfaceType || null, acoustic: m.acoustic || null,
        credit: m.credit || null,
        thumb: m._thumb || null
      };
    });
  };

  //Curve-following surface material for a route's texture STRIP. The BUILDER owns this now
  //(RouteMeshBuilder.surfaceMaterialFor) — a compiled build renders the same strips from the
  //same library and would otherwise need a second, drifting copy of it. This is the editor's
  //name for it, kept because a dozen call sites and the tests use it.
  B._routeSurfaceMaterial = function(materialId){
    var RMB = ALand.runtime && ALand.runtime.RouteMeshBuilder;
    if(!RMB || !RMB.surfaceMaterialFor) return null;
    return RMB.surfaceMaterialFor(B.director, materialId);
  };

  //--- Minimap preview data --------------------------------------------------
  //Read-only samplers the right-panel PREVIEW canvas uses to draw a top-down
  //relief of the world, tint a texture layer's paint, and dot-plot object
  //instances. Everything reads the live director caches; nothing is mutated.

  //World footprint [w, h] in metres (origin 0,0), or null until the map loads.
  //VALIDATES THE SHAPE, doesn't just pass it through. Callers universally treat a truthy
  //return as "safe to index" — `if(!size) return;` then `size[0]`/`size[1]` — so a malformed
  //bounds.size (an empty array, an object, a scalar) sailed past every guard and became
  //`undefined` metres downstream: a HUD reading "undefined × undefined m", and an acoustic
  //bake quietly sampling a degenerate grid. Anything that isn't [finite, finite] is null.
  B.getWorldSize = function(){
    var d = B.director;
    var s = d && d.mapJson && d.mapJson.bounds && d.mapJson.bounds.size;
    if(!Array.isArray(s) || s.length !== 2) return null;
    if(!isFinite(s[0]) || !isFinite(s[1]) || !(s[0] > 0) || !(s[1] > 0)) return null;
    return s;
  };

  //Has any height data streamed in yet? isReady() flips true the instant map.json parses —
  //long before any tile loads — so on its own it lets a preview bake in an all-zero (flat)
  //grid that then never refreshes. We can't wait for "complete" coverage: the CDLOD renderer
  //only streams tiles inside the view frustum (and subdivides the maxLod root away near the
  //camera, so that whole-world coarse tile usually never lands), so a strict gate would wait
  //forever. Instead draw as soon as ANY tile is cached and let the callers' steady redraw
  //(thumbnail interval + minimap poll) converge the picture as more tiles stream in.
  B.heightReady = function(){
    var d = B.director;
    return !!(d && d._ready && d.heightCache && d.heightCache.size() > 0);
  };

  //Sample the live terrain into an n×n grid of NORMALISED heights [0,1], row-major
  //(z outer, x inner). Walks the world footprint and reads director.getHeightAt, which
  //LOD-cascades over whatever height tiles are cached (uncovered points read 0 until their
  //tile streams). getHeightAt reflects the LIVE composited heightfield, so painted/sculpted
  //edits show immediately. Null until at least one tile is cached.
  B.sampleHeightGrid = function(n){
    var d = B.director;
    if(!B.heightReady()) return null;
    var size = B.getWorldSize(); if(!size) return null;
    n = n | 0; if(n < 8) n = 128;
    var vr = ALand.core.heightEncoding(d.mapJson);
    var span = (vr[1] - vr[0]) || 1;
    var out = new Float32Array(n * n), sx = size[0], sz = size[1];
    for(var j = 0; j < n; j++){
      var wz = (j + 0.5) / n * sz;
      for(var i = 0; i < n; i++){
        var wx = (i + 0.5) / n * sx;
        out[j * n + i] = (d.getHeightAt(wx, wz) - vr[0]) / span;   //world metres → [0,1]
      }
    }
    return out;
  };

  //Sample a texture layer's painted COVERAGE into an n×n grid [0,1], read from the
  //compositor's per-layer coverage cache (director._texLayerCache[layerId].tiles —
  //coverage tiles mirror the splat grid). Texels over tiles the layer hasn't folded
  //(or that aren't streamed) read 0. Null when the layer has no cached coverage yet.
  //
  //MAX-POOLED over each cell's footprint, not one nearest texel: at minimap sizes a cell
  //spans tens of metres, and a point read let every stroke narrower than that fall between
  //samples (the "my paint doesn't show in the preview" bug). Route-generated texture layers
  //keep their coverage in a SEPARATE cache (_texRoutesCache) — read that too, or a road's
  //paint reads black. Per cell the finest lod that has a tile wins.
  B.sampleCoverageGrid = function(layerId, n){
    var d = B.director;
    if(!d || !layerId || !window.ALand || !ALand.core) return null;
    var entry = (d._texLayerCache && d._texLayerCache[layerId]) || (d._texRoutesCache && d._texRoutesCache[layerId]);
    if(!entry || !entry.tiles) return null;
    var size = B.getWorldSize(); if(!size) return null;
    var tileMath = ALand.core.tileMath, tiles = entry.tiles;
    var ssrc = d.splatSource || d.heightSource;
    var tileSize = ssrc.tileSize, maxLod = ssrc.maxLod;
    n = n | 0; if(n < 8) n = 128;
    var out = new Float32Array(n * n), sx = size[0], sz = size[1];
    var cx = sx / n, cz = sz / n;
    for(var j = 0; j < n; j++){
      for(var i = 0; i < n; i++){
        var wx0 = i * cx, wz0 = j * cz, wcx = wx0 + cx * 0.5, wcz = wz0 + cz * 0.5, v = 0;
        for(var lod = 0; lod <= maxLod; lod++){
          var tp = tileMath.worldToTile(wcx, wcz, lod, tileSize);
          var t = tiles[tileMath.tileId(lod, tp.x, tp.y)];
          if(!t) continue;
          var b = tileMath.tileBounds(tp.x, tp.y, lod, tileSize);
          var spx = (b.maxX - b.minX) / (t.width - 1), spz = (b.maxZ - b.minZ) / (t.height - 1);
          //Texel range under the cell (clamped to this tile; a cell straddling a tile edge
          //reads the part in the tile that holds its centre — plenty for a preview).
          var px0 = Math.max(0, Math.floor((wx0 - b.minX) / spx)), px1 = Math.min(t.width - 1, Math.ceil((wx0 + cx - b.minX) / spx));
          var py0 = Math.max(0, Math.floor((wz0 - b.minZ) / spz)), py1 = Math.min(t.height - 1, Math.ceil((wz0 + cz - b.minZ) / spz));
          //Cap the work per cell: stride so at most ~8×8 texels are read.
          var stx = Math.max(1, Math.floor((px1 - px0 + 1) / 8)), sty = Math.max(1, Math.floor((py1 - py0 + 1) / 8));
          for(var py = py0; py <= py1; py += sty){
            var row = py * t.width;
            for(var px = px0; px <= px1; px += stx){ var c = t.data[row + px]; if(c > v) v = c; }
          }
          break;
        }
        out[j * n + i] = v;
      }
    }
    return out;
  };

  //A texture layer's EFFECTIVE visibility into an n×n grid [0,1] — what the compositor
  //actually shows for it, not just the raw paint. Mirrors TextureCompositor.foldTile:
  //alpha = (fill ? 1 : paintedCoverage) × mask. So a procedural-fill layer shows wherever
  //its mask says (no paint needed), and a painted layer is further gated by its mask
  //(paint where the mask allows). The mask is evaluated over the world height grid via
  //the real LayerMask — coarse vs the per-tile fold, so it's an approximate preview.
  B.sampleTextureVisible = function(layerId, n){
    var d = B.director;
    if(!d || !window.ALand || !ALand.runtime || !ALand.runtime.layers) return null;
    var L = ALand.runtime.layers;
    var l = B.layers && B.layers._stack ? B.layers._stack.find(layerId) : null;
    if(!l || l.kind !== 'texture') return null;
    var tex = l.texture || {};
    n = n | 0; if(n < 8) n = 128;
    //fill → coverage is 1 everywhere; so is the BASE layer (it is the floor every other
    //texture layer paints over — reading its empty paint buffer showed it as black).
    var full = !!(tex.fill || l.isBase);
    var cov = full ? null : B.sampleCoverageGrid(layerId, n);
    //The compositor cache only holds RESIDENT tiles of layers it actually folds (a hidden
    //layer, or one with no material, has no entry at all) — so paint away from the camera
    //read black. Max it with the op-log replay, which knows every stroke wherever it is.
    if(!full && B.worldPainter && B.worldPainter.layerMaskGrid){
      var rep = B.worldPainter.layerMaskGrid(layerId, n);
      if(rep){
        if(!cov) cov = rep.slice();
        else for(var r = 0; r < cov.length; r++) if(rep[r] > cov[r]) cov[r] = rep[r];
      }
    }
    //The layer's gate: a one-step live mask comes back as a spec (evaluated below over the
    //world height grid); any other linked mask multiplies in from its whole-world grid.
    var gate = B._gateOf ? B._gateOf(l.maskRef) : { mask: null, maskRef: null };
    var mask = null, mspec = L.normalizeMask(gate.mask);
    var refG = null;
    if(gate.maskRef && B.masks){
      var ev = B.masks.evaluate(gate.maskRef.id), sz = B.getWorldSize();
      if(ev && sz){
        refG = new Float32Array(n * n);
        for(var rj = 0; rj < n; rj++) for(var ri = 0; ri < n; ri++){
          var rv = ALand.runtime.layers.MaskRaster.gridAt(ev.grid, ev.n, ev.worldSize, (ri + 0.5) / n * sz[0], (rj + 0.5) / n * sz[1]);
          if(gate.maskRef.invert) rv = 1 - rv;
          refG[rj * n + ri] = 1 - gate.maskRef.amount * (1 - rv);
        }
      }
    }
    if(L.maskActive(mspec)){
      var heights = B.sampleHeightGrid(n), size = B.getWorldSize();
      if(heights && size){
        var vr = ALand.core.heightEncoding(d.mapJson);
        mask = L.LayerMask.compute(mspec, heights,
          { width: n, height: n, spacingWorld: size[0] / n, vScale: (vr[1] - vr[0]) || 1, seaLevelN: d._seaLevelN });
      }
    }
    var out = new Float32Array(n * n);
    for(var k = 0; k < out.length; k++){
      var a = full ? 1 : (cov ? (cov[k] || 0) : 0);
      out[k] = a * (mask ? mask[k] : 1) * (refG ? refG[k] : 1);
    }
    return out;
  };

  //A placement layer's folded instances ([{x, z, scale, rotationY, ...}, ...]) — objects,
  //and the other placement kinds (sound emitters, water bits, path nodes, lights), which
  //ObjectCompositor.fold caches on the layer's OWN payload (layer[layer.kind]), not on
  //layer.objects. Reading only .objects is why their dots never showed in the minimap.
  B.getLayerInstances = function(layerId){
    var l = B.layers && B.layers._stack ? B.layers._stack.find(layerId) : null;
    if(!l) return [];
    var own = l[l.kind];
    return (own && own.instances) || (l.objects && l.objects.instances) || [];
  };

  //Content layer ids of `kind` ('terrain'|'texture'|'objects') under a node: the node
  //itself if it's a matching content layer, else every matching descendant of the
  //group. Lets the minimap isolate a whole folder's contents, not just one layer.
  B.contentLayerIds = function(nodeId, kind){
    var st = B.layers && B.layers._stack; if(!st || !nodeId) return [];
    var layers = st.layers, out = [];
    function under(l){
      var p = l, g = 0;
      while(p && g++ < 64){ if(p.id === nodeId) return true; p = p.parentId ? st.find(p.parentId) : null; }
      return false;
    }
    for(var i = 0; i < layers.length; i++){
      var l = layers[i];
      if(l.kind === kind && under(l)) out.push(l.id);
    }
    return out;
  };

  //Sample a terrain heightfield into an n×n grid, row-major, in one of three LIVE modes:
  //  'absolute' → the live composited height [0,1] (everything you see in-world).
  //  'base'     → the PRISTINE base heightmap (director._compBase snapshot, captured
  //               per-tile before its first edit) — the terrain before any sculpt.
  //  'delta'    → live − base, the SIGNED total sculpt contribution on top of the base
  //               (NOT clamped; reliefImage() contrast-stretches it for display).
  //'base' vs 'delta' is what tells a sculpt layer apart from the base layer: an unsculpted
  //world reads flat in 'delta' and full in 'base', instead of both showing the same relief.
  //(Per-layer isolation now comes from the op-log replay at the top; the global read below is
  //the fallback when that can't answer.)
  //NOTE: this is GLOBAL, not per-layer. Plain sculpts take the compositor's fast path and
  //never populate the per-layer cache, so there's no reliable LIVE per-layer breakdown —
  //'delta' therefore reflects ALL terrain edits, not just one layer's. We read the live
  //heightCache + _compBase only, so edits appear the instant they're painted. `layerIds` is
  //kept for signature stability (and future per-layer isolation) but unused here.
  B.sampleTerrainIsolation = function(layerIds, n, mode){
    var d = B.director;
    if(!B.heightReady()) return null;
    //PER-LAYER when the world painter's replay can answer: each layer's own op log replayed
    //over the pristine base (B.worldPainter.layerHeightGrid). The global read below can't
    //tell layers apart — a sculpt layer showed EVERY layer's edits (= All) and the base
    //layer showed the pristine map without its own strokes (flat on a new world).
    //'base' → pristine + that layer's ops (absolute); 'delta' → Σ (own − base) over layerIds.
    var WP = B.worldPainter;
    if((mode === 'base' || mode === 'delta') && WP && WP.layerHeightGrid && layerIds && layerIds.length){
      var vr = ALand.core.heightEncoding(d.mapJson), span = (vr[1] - vr[0]) || 1;
      var nn = n | 0; if(nn < 8) nn = 128;
      var acc = null, ok = true;
      for(var li = 0; li < layerIds.length && ok; li++){
        var r = WP.layerHeightGrid(layerIds[li], nn);
        if(!r){ ok = false; break; }
        if(!acc) acc = new Float32Array(nn * nn);
        for(var q = 0; q < acc.length; q++){
          if(mode === 'base'){ var v = (r.own[q] - vr[0]) / span; acc[q] = v < 0 ? 0 : (v > 1 ? 1 : v); }
          else acc[q] += (r.own[q] - r.base[q]) / span;
        }
        if(mode === 'base') break;      //one base layer
      }
      if(ok && acc) return acc;
    }
    var size = B.getWorldSize(); if(!size) return null;
    var tileMath = ALand.core.tileMath, src = d.heightSource;
    var tileSize = src.tileSize, maxLod = src.maxLod;
    var compBase = d._compBase || {};
    mode = mode || 'absolute';
    n = n | 0; if(n < 8) n = 128;
    var out = new Float32Array(n * n), sx = size[0], sz = size[1];
    for(var j = 0; j < n; j++){
      var wz = (j + 0.5) / n * sz;
      for(var i = 0; i < n; i++){
        var wx = (i + 0.5) / n * sx, val = 0;
        for(var lod = 0; lod <= maxLod; lod++){
          var tp = tileMath.worldToTile(wx, wz, lod, tileSize);
          var id = tileMath.tileId(lod, tp.x, tp.y);
          var tile = d.heightCache.get(id);
          if(!tile) continue;
          var b = tileMath.tileBounds(tp.x, tp.y, lod, tileSize);
          var u = (wx - b.minX) / (b.maxX - b.minX), w = (wz - b.minZ) / (b.maxZ - b.minZ);
          var px = Math.min(tile.width - 1,  Math.max(0, Math.round(u * (tile.width - 1))));
          var py = Math.min(tile.height - 1, Math.max(0, Math.round(w * (tile.height - 1))));
          var ti = py * tile.width + px;
          var live = tile.data[ti];
          var cb = compBase[id];
          var base = cb ? cb[ti] : live;                //pristine where captured, else live (untouched ⇒ equal)
          if(mode === 'base')       val = base;
          else if(mode === 'delta') val = live - base;  //signed; left unclamped for the relief stretch
          else                      val = live;         //absolute composited
          if(mode !== 'delta') val = val < 0 ? 0 : (val > 1 ? 1 : val);
          break;
        }
        out[j * n + i] = val;
      }
    }
    return out;
  };

  //--- starting camera --------------------------------------------------------
  //The scene is mounted with a hard-coded pose (2048, 480, 2560) — the middle of a 4096 m
  //world — so any other world size opened off the map. Once the manifest is in, replace it:
  //the pose saved in the .aland session if it is intact and still INSIDE this world, else
  //a pose looking at the middle of the world.
  B.captureCamera = function(){
    if(!B.cameraEl) return null;
    var o = B.cameraEl.object3D, e = o.rotation;
    return { position: [o.position.x, o.position.y, o.position.z], rotation: [e.x, e.y, e.z] };
  };

  B.applyStartCamera = function(){
    var size = B.getWorldSize();
    if(!B.cameraEl || !B.cameraEl.object3D || !size){
      //Boot order isn't guaranteed (manifest can resolve before the scene/camera exists).
      B._startCamTries = (B._startCamTries || 0) + 1;
      if(B._startCamTries < 200) setTimeout(B.applyStartCamera, 100);
      return false;
    }
    var fin = function(a, n){
      return Array.isArray(a) && a.length === n && a.every(function(v){ return typeof v === 'number' && isFinite(v); });
    };
    var saved = B.projectSession ? B.projectSession('camera') : null;
    var R = 180 / Math.PI, pos, rot, used = false;
    if(saved && fin(saved.position, 3) && fin(saved.rotation, 3) &&
       saved.position[0] >= 0 && saved.position[0] <= size[0] &&
       saved.position[2] >= 0 && saved.position[2] <= size[1]){
      pos = saved.position; rot = saved.rotation; used = true;
    } else {
      //Directly over the middle of the world (x/z at half the footprint), pitched down as before.
      //Altitude shrinks on small worlds so the camera isn't half a kilometre over a 1 km map.
      var alt = Math.min(480, 0.3 * Math.min(size[0], size[1]));
      pos = [size[0] / 2, alt, size[1] / 2];
      rot = [-44 * Math.PI / 180, 0, 0];
    }
    //Through the A-Frame attributes (object3D alone is overwritten by the next attribute
    //update, and the look/fly code reads the attributes), degrees for rotation.
    B.cameraEl.setAttribute('position', { x: pos[0], y: pos[1], z: pos[2] });
    B.cameraEl.setAttribute('rotation', { x: rot[0] * R, y: rot[1] * R, z: rot[2] * R });
    var o = B.cameraEl.object3D;
    o.position.set(pos[0], pos[1], pos[2]);
    o.rotation.set(rot[0], rot[1], rot[2]);
    console.info('[a-faraway-land editor] start camera (' + (used ? 'saved' : 'world centre') + '): ' +
                 pos.map(function(v){ return Math.round(v); }).join(', ') +
                 ' in a ' + size[0] + '×' + size[1] + ' world');
    return used;
  };

  //Move the fly camera to a world X/Z (minimap click → teleport). Keeps the camera's
  //current altitude AND orientation; aland-cam-clamp lifts it next tick if the new
  //spot's ground is above the held altitude, so we never bury the camera.
  B.flyTo = function(worldX, worldZ){
    if(!B.cameraEl) return;
    var p = B.cameraEl.object3D.position;
    p.x = worldX; p.z = worldZ;
    B.cameraEl.setAttribute('position', { x: p.x, y: p.y, z: p.z });
  };

  //Decode one File (image) → HTMLImageElement, resolving null for empty slots so the
  //caller can pass a uniform { albedo, normal, ... } shape. Mirrors importBrushFiles.
  function _decodeImageFile(file){
    return new Promise(function(resolve){
      if(!file || !/^image\//.test(file.type)){ resolve(null); return; }
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload  = function(){ URL.revokeObjectURL(url); resolve(img); };
      img.onerror = function(){ URL.revokeObjectURL(url); resolve(null); };
      img.src = url;
    });
  }

  //Import a PBR material from picked files and inject it LIVE so it paints immediately.
  //spec = { name, tiling, heightBlend, files:{ albedo, normal, orm, height, ao, rough, metal } }.
  //If orm is absent but ao/rough/metal are given, they're packed (R=AO,G=Rough,B=Metal).
  //Returns a Promise<{ name, index } | null> (null if no director/library or no maps).
  //spec = { name, tiling, heightBlend, normalFlipY, ormRouting:{ao,rough,metal},
  //         files:{ albedo, normal, orm, height|displacement, emissive, ao, rough, metal } }.
  B.importMaterial = function(spec){
    spec = spec || {}; var files = spec.files || {};
    var d = B.director, lib = d && d.materialLibrary;
    if(!lib){ console.warn('[a-faraway-land editor] importMaterial: no material library yet'); return Promise.resolve(null); }
    return Promise.all([
      _decodeImageFile(files.albedo), _decodeImageFile(files.normal),
      _decodeImageFile(files.orm),    _decodeImageFile(files.height || files.displacement),
      _decodeImageFile(files.ao),     _decodeImageFile(files.rough),
      _decodeImageFile(files.metal),  _decodeImageFile(files.emissive)
    ]).then(function(imgs){
      var albedo = imgs[0], normal = imgs[1], orm = imgs[2], height = imgs[3],
          ao = imgs[4], rough = imgs[5], metal = imgs[6], emissive = imgs[7];
      //Separate AO/Rough/Metal → packed ORM (canonical order). A combined ORM with a
      //non-canonical channel order is handled by addMaterial's ormRouting instead.
      if(!orm && (ao || rough || metal)) orm = ALand.runtime.MaterialLibrary.packORM(ao, rough, metal);
      if(!albedo && !normal && !orm && !height && !emissive){
        console.warn('[a-faraway-land editor] importMaterial: no usable maps'); return null;
      }
      var index = lib.addMaterial(
        { name: spec.name, tiling: spec.tiling, heightBlend: spec.heightBlend,
          displacementScale: spec.displacementScale, folder: spec.folder != null ? spec.folder : null,
          emissiveIntensity: spec.emissiveIntensity, stochasticTiling: spec.stochasticTiling,
          surfaceType: spec.surfaceType, acoustic: spec.acoustic, movement: spec.movement },
        { albedo: albedo, normal: normal, orm: orm, height: height, emissive: emissive },
        { normalFlipY: !!spec.normalFlipY, ormRouting: orm ? spec.ormRouting : null }
      );
      d.refreshMaterials();
      var m = lib.materials[index];
      _setMaterialCredit(m, spec.credit);
      _syncMaterialAcoustics(m);
      if(B.onChange) B.onChange();
      return { name: m.name, index: index };
    });
  };

  //Who made a material and where it came from ({author, url, license}; the loading screen's
  //credits). Lives on the material and is written to its map.json entry by saveMaterials.
  function _setMaterialCredit(mat, credit){
    if(!mat) return;
    if(credit && (credit.author || credit.url || credit.license)) mat.credit = credit;
    else delete mat.credit;
  }

  //Mirror a material's acoustic + movement profile onto mapJson.materials (matched by
  //name, created if missing) — that's the list the sound probe bake (_surfaceAbsorptionAt),
  //soundscape export, and the navmesh bake / avatar movement queries read, so painted
  //surfaces sound AND feel right without re-plumbing those consumers.
  function _syncMaterialAcoustics(mat){
    var d = B.director, mj = d && d.mapJson;
    if(!mj || !mat || !mat.name) return;
    var list = mj.materials || (mj.materials = []), entry = null;
    for(var i = 0; i < list.length; i++){ if(list[i] && list[i].name === mat.name){ entry = list[i]; break; } }
    if(!entry){ entry = { name: mat.name }; list.push(entry); }
    if(mat.surfaceType) entry.surfaceType = mat.surfaceType; else delete entry.surfaceType;
    if(mat.acoustic) entry.acoustic = mat.acoustic; else delete entry.acoustic;
    if(mat.movement) entry.movement = mat.movement; else delete entry.movement;
  }

  //Derive a material's acoustic SCATTERING from its displacement map (the ABRDF roughness:
  //sub-voxel relief the probe bake's grid can't see). opts: { file } = a freshly-picked
  //displacement File (Configure pane, pre-save) OR { index } = existing material (retained
  //height source). displacementScale (m) / tiling override the material's stored values
  //when given. Resolves to a scattering value in [0.05, 0.9], or null (no image / decode
  //failed). Pure math in ALand.core.acoustics.
  //
  //`tiling` is WORLD UNITS PER REPEAT — metres of ground covered by one tile — exactly as
  //map.json stores it and as MaterialLibrary documents it ("the shader wants the inverse
  //of map.json tiling", so the shader is the one that inverts, not us). This comment used
  //to say "repeats per metre" and the code below duly passed 1/tiling, which handed
  //deriveScattering a 0.25 m tile where the material declared 4 m: cells 16× too small,
  //RMS slope 16× too large, and the estimate pinned at the 0.90 ceiling for almost any
  //input. The same confusion is on record one file over — MaterialLibrary._TILING_DEFAULT
  //carries a note about 4.0-vs-8.0 drift across this exact field.
  B.deriveMaterialScattering = function(opts){
    opts = opts || {};
    var AC = ALand.core && ALand.core.acoustics;
    if(!AC || !AC.deriveScattering) return Promise.resolve(null);
    var d = B.director, lib = d && d.materialLibrary;
    var mat = (opts.index != null && lib) ? lib.materials[opts.index] : null;
    var imgP = opts.file ? _decodeImageFile(opts.file)
             : Promise.resolve((mat && mat._sources && mat._sources.height) || null);
    var disp = (opts.displacementScale != null) ? opts.displacementScale
             : (mat && mat.displacementScale != null) ? mat.displacementScale : 0.15;
    var tiling = (opts.tiling != null) ? opts.tiling
               : (mat && mat.tiling != null) ? mat.tiling : 4.0;
    return imgP.then(function(img){
      if(!img) return null;
      var tileM = Math.max(tiling, 1e-6);
      //Sample at FULL resolution and hand ACOUSTIC_CELL_M alongside. The pre-filter is
      //deriveScattering's own business now: slope is measured on the acoustic grid, σ is
      //NOT, and only that function knows which is which. Downsampling here — as this used
      //to — filtered the relief before the Rayleigh gate could see it, throwing away most
      //of σ and making it vary with `tiling`. See acoustics.js, THE TWO GRIDS.
      var sourceN = Math.min(img.width || 0, img.height || 0);
      if(!(sourceN >= 2)) return null;
      var grid = _heightGridFromImage(img, sourceN);
      if(!grid) return null;
      return AC.deriveScattering(grid, sourceN, disp, tileM, ACOUSTIC_CELL_M);
    })['catch'](function(){ return null; });
  };
  //One acoustic sampling cell, in metres. MIRRORS TextureBuilder's `acoustic_cell_meters`
  //(config.py), duplicated rather than shared because the two tools ship independently and
  //a-land cannot read TextureBuilder's config. Safe to duplicate in a way the absorption
  //TABLE is not: this is a SAMPLING choice, not a physical coefficient, so drift here
  //nudges a derived estimate instead of making two engines disagree about what grass
  //sounds like.
  var ACOUSTIC_CELL_M = 0.125;
  //Downsample a displacement image to an n×n [0,1] luminance grid (height maps are
  //grayscale, so the R channel suffices).
  function _heightGridFromImage(img, n){
    try {
      var c = document.createElement('canvas'); c.width = n; c.height = n;
      var ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, n, n);
      var px = ctx.getImageData(0, 0, n, n).data, out = new Float32Array(n * n);
      for(var i = 0; i < n * n; i++) out[i] = px[i * 4] / 255;
      return out;
    } catch(e){ return null; }
  }

  //Re-author an existing material (the editor's "Update"). Decodes any newly-picked files
  //(unchanged slots stay null → the runtime reuses the material's retained source) and
  //rewrites that layer in place, keeping its index so painted splat refs stay valid. spec =
  //{ index, tiling, folder, normalFlipY, ormRouting, files:{ albedo, normal, orm, height,
  //ao, rough, metal, emissive } }. Returns Promise<{ name, index } | null>.
  B.updateMaterial = function(spec){
    spec = spec || {}; var files = spec.files || {};
    var d = B.director, lib = d && d.materialLibrary;
    if(!lib || !lib.updateMaterial){ console.warn('[a-faraway-land editor] updateMaterial: no library'); return Promise.resolve(null); }
    if(spec.index == null || !lib.materials[spec.index]){ console.warn('[a-faraway-land editor] updateMaterial: bad index'); return Promise.resolve(null); }
    return Promise.all([
      _decodeImageFile(files.albedo), _decodeImageFile(files.normal),
      _decodeImageFile(files.orm),    _decodeImageFile(files.height || files.displacement),
      _decodeImageFile(files.ao),     _decodeImageFile(files.rough),
      _decodeImageFile(files.metal),  _decodeImageFile(files.emissive)
    ]).then(function(imgs){
      var albedo = imgs[0], normal = imgs[1], orm = imgs[2], height = imgs[3],
          ao = imgs[4], rough = imgs[5], metal = imgs[6], emissive = imgs[7];
      if(!orm && (ao || rough || metal)) orm = ALand.runtime.MaterialLibrary.packORM(ao, rough, metal);
      lib.updateMaterial(
        spec.index,
        { tiling: spec.tiling, heightBlend: spec.heightBlend,
          displacementScale: spec.displacementScale, folder: spec.folder,
          emissiveIntensity: spec.emissiveIntensity, clearEmissive: !!spec.clearEmissive,
          stochasticTiling: spec.stochasticTiling,
          surfaceType: spec.surfaceType, acoustic: spec.acoustic, movement: spec.movement },
        { albedo: albedo, normal: normal, orm: orm, height: height, emissive: emissive },
        { normalFlipY: !!spec.normalFlipY, ormRouting: orm ? spec.ormRouting : undefined }
      );
      d.refreshMaterials();
      var m = lib.materials[spec.index];
      _setMaterialCredit(m, spec.credit);
      _syncMaterialAcoustics(m);
      if(B.onChange) B.onChange();
      return { name: m.name, index: spec.index };
    });
  };

  //Delete a material and renumber every splat index that referenced one above it.
  //
  //A material index is written into every splat texel that paints with it, on disk and at
  //every LOD, so deleting one is a WHOLE-WORLD rewrite, not a list edit. The sequence:
  //  1. compute the old→new id map (255 = gone) WITHOUT touching the library;
  //  2. every splat index tile in the world is fetched, remapped, and written back — with
  //     the matching weight halves renormalized wherever a slot went empty;
  //  3. only then: the library compacts, map.json's material list and any layer naming the
  //     dead material are updated, the caches are dropped and the patches re-bound — all in
  //     one synchronous step.
  //
  //Step 2 sweeps the DENSE pyramid, not just resident tiles: an untouched tile still holds
  //ids that are about to mean something else. It must not be interrupted — a half-remapped
  //world repaints itself. `onProgress(done, total)` drives the caller's popover.
  //
  //THREE THINGS THIS USED TO GET WRONG, which together blacked out every texture in the world
  //on deleting one that was never painted anywhere:
  //  * The sweep round-tripped every tile through a 2D canvas. A canvas premultiplies, and a
  //    splat WEIGHT tile keeps its 4th weight in alpha — 0 almost everywhere — so R/G/B were
  //    written back as 0: every texel lost all of its weight and drew the fallback colour.
  //    Damaged on disk, for every tile, whatever was deleted. Tiles now go through the same
  //    byte-exact PNG reader/writer as save.js (decodePngRGBA / _encodePngRGBA).
  //  * lib.materials IS mapJson.materials (the director hands the array straight to the
  //    library), so splicing both removed TWO materials from the list.
  //  * The library was compacted (old arrays disposed, new ones built) BEFORE the sweep, and
  //    the patches were only re-bound after it — minutes of the old textures being re-uploaded
  //    beside the new ones, on a world whose atlas may already be near the GPU's limit.
  //
  //Returns { name, index, tiles } or null.
  B.removeMaterial = function(index, onProgress){
    var d = B.director, lib = d && d.materialLibrary;
    if(!lib || !lib.removeMaterial){ console.warn('[a-faraway-land editor] removeMaterial: no library'); return Promise.resolve(null); }
    var mat = lib.materials[index];
    if(!mat){ console.warn('[a-faraway-land editor] removeMaterial: bad index ' + index); return Promise.resolve(null); }
    var mapJson = d.mapJson, src = mapJson && mapJson.sources && mapJson.sources.splatIdx;
    if(!src){
      //No index tiles on disk yet: the world is still on the legacy whole-world mapping, so
      //there is nothing to renumber — but there is also nothing safe to delete, because the
      //next save will write ids derived from the CURRENT library. Save first.
      console.warn('[a-faraway-land editor] removeMaterial: save the project once before deleting a material ' +
                   '(the world has no per-texel material ids yet)');
      return Promise.resolve(null);
    }
    var ML = ALand.runtime.MaterialLibrary;
    var name = mat.name, count = lib.materials.length;
    var map = ML.removalMap(count, index);

    //Every tile of the dense index pyramid — same enumeration compile.js and save.js use.
    var coords = [], size = mapJson.bounds.size;
    for(var lod = 0; lod <= src.maxLod; lod++){
      var span = src.tileSize * Math.pow(2, lod);
      var nx = Math.max(1, Math.ceil(size[0] / span));
      var ny = Math.max(1, Math.ceil(size[1] / span));
      for(var y = 0; y < ny; y++) for(var x = 0; x < nx; x++) coords.push([lod, x, y]);
    }

    //TWO PASSES. The first only reads: every tile must decode as byte-exact RGBA with all four
    //halves before ANY is rewritten, so a tile the sweep can't handle (re-saved by another tool
    //as palette/RGB, half missing) stops the delete with the world untouched rather than half
    //renumbered. The second pass writes. Progress spans both.
    var chain = Promise.resolve(), n = 0, skipped = 0, total = coords.length * 2, step = 0;
    var pass = function(dryRun){
      coords.forEach(function(c){
        chain = chain.then(function(){
          return B.remapSplatIndexTile(c[0], c[1], c[2], map, { dryRun: dryRun }).then(function(found){
            step++;
            if(!dryRun){ n++; if(!found) skipped++; }
            if(onProgress) onProgress(step, total);
          });
        });
      });
    };
    pass(true);
    pass(false);

    return chain.then(function(){
      //The map was built for THIS list. If it moved under the sweep (an import mid-delete), the
      //tiles are renumbered for a library that no longer exists — say so loudly, don't guess.
      if(lib.materials[index] !== mat || lib.materials.length !== count){
        throw new Error('material list changed during the delete of "' + name + '"');
      }
      lib.removeMaterial(index);
      //Usually the SAME array as lib.materials, already compacted by the line above. Only a
      //distinct list (a mapJson replaced after load) still needs the entry dropped, by name.
      var list = mapJson.materials;
      if(list && list !== lib.materials){
        for(var i = 0; i < list.length; i++){ if(list[i] && list[i].name === name){ list.splice(i, 1); break; } }
      }
      //Drop any legacy channelMap entry naming it (a stale name there would fail schema
      //validation on the next load).
      (mapJson.layers || []).forEach(function(l){
        if(!l.channelMap) return;
        Object.keys(l.channelMap).forEach(function(k){ if(l.channelMap[k] === name) delete l.channelMap[k]; });
      });
      //Evict every splat tile so the remapped bytes are re-streamed rather than the stale
      //resident ones being trusted, then re-fold and re-bind.
      [d.splatCache, d.splat2Cache, d.splatIdxCache, d.splatIdx2Cache].forEach(function(c){ if(c) c.clear(); });
      //Same reasoning one level up: the resolved-coverage caches are keyed by tile id and
      //outlive individual tiles now, so drop them too rather than relying on the prune-then-
      //repair path to reach the same place implicitly.
      var _TC = ALand.runtime.layers.TextureCompositor;
      if(_TC && _TC.dropCoverageCaches) _TC.dropCoverageCaches(d);
      d.refreshMaterials();
      if(B.onChange) B.onChange();
      console.info('[a-faraway-land editor] removed material "' + name + '"; remapped ' + (n - skipped) +
                   ' index tiles' + (skipped ? ' (' + skipped + ' not on disk)' : ''));
      return { name: name, index: index, tiles: n - skipped };
    });
  };

  //Fetch one splat index tile pair from disk, apply an old→new id map, renormalize the
  //matching weight halves where slots went empty, and write all four back. Shared by
  //removeMaterial; broken out so the sweep is one testable step. Resolves true when written,
  //false when the tile is not on disk (nothing to renumber; a sparse pyramid is not an error).
  //
  //BYTE-EXACT BOTH WAYS — decodePngRGBA in, _encodePngRGBA out, never a canvas. Weight tiles
  //carry a WEIGHT in alpha, mostly 0, and a canvas premultiplies: R/G/B came back as 0 and the
  //whole world lost its textures. See removeMaterial.
  //
  //opts.dryRun: fetch and decode only, write nothing — removeMaterial's validation pass.
  B.remapSplatIndexTile = function(lod, x, y, map, opts){
    var dryRun = !!(opts && opts.dryRun);
    var d = B.director, ML = ALand.runtime.MaterialLibrary;
    var dec = ALand.runtime.streaming && ALand.runtime.streaming.decodePngRGBA;
    if(!dec || !B._encodePngRGBA){
      return Promise.reject(new Error('remapSplatIndexTile: byte-exact PNG codec unavailable'));
    }
    var get = function(name){
      return fetch(d._urlForTile(name, lod, x, y)).then(function(r){
        if(r.status === 404) return null;
        if(!r.ok) throw new Error(name + ' ' + lod + '/' + x + '_' + y + ': HTTP ' + r.status);
        return r.arrayBuffer().then(function(buf){ return dec(new Uint8Array(buf)); });
      });
    };
    return Promise.all([get('splatIdx'), get('splatIdx2'), get('splat'), get('splat2')])
      .then(function(g){
        if(!g[0] && !g[1] && !g[2] && !g[3]) return false;
        //Half a tile on disk is a broken world, not a sparse one — refuse rather than invent
        //the missing halves.
        if(!g[0] || !g[1] || !g[2] || !g[3]) throw new Error('splat tile ' + lod + '/' + x + '_' + y + ' is missing a half');
        if(dryRun) return true;
        var idx = g[0], idx2 = g[1], w = g[2], w2 = g[3];
        ML.remapIndexBytes(idx.data, map);
        ML.remapIndexBytes(idx2.data, map);
        ML.renormalizeAfterRemap(w.data, w2.data, idx.data, idx2.data);
        return Promise.all([
          _putTilePng('tiles/splat-idx',  lod, x, y, idx),
          _putTilePng('tiles/splat-idx2', lod, x, y, idx2),
          _putTilePng('tiles/splat',      lod, x, y, w),
          _putTilePng('tiles/splat2',     lod, x, y, w2)
        ]).then(function(){ return true; });
      });
  };

  //{ data: RGBA bytes, w, h } → PNG on disk, through save.js's byte-exact writer.
  function _putTilePng(base, lod, x, y, img){
    return B._encodePngRGBA(img.data, img.w, img.h).then(function(png){
      return B._postFile(B.projectPath(base + '/' + lod + '/' + x + '_' + y + '.png'), B._bytesToBase64(png));
    });
  }

  //Lazily render + cache a material's preview "ball" → PNG data-URL (or null). Used by the
  //browse gallery cards + preview pane.
  B.getMaterialThumb = function(index){
    var d = B.director, lib = d && d.materialLibrary;
    if(!lib || !lib.ensureThumb) return null;
    try { return lib.ensureThumb(index); } catch(e){ return null; }
  };

  //Small data-URL thumbnails of a material's retained SOURCE maps, for the Edit form's slot
  //tiles: { albedo, normal, orm, height, emissive } (absent = no map / undrawable). A reopened
  //material's slots carry no File, so without these they could only show a ✓ on black.
  //Cached per source image, so reopening the form doesn't redraw five canvases.
  var _mapThumbCache = new WeakMap();
  function _mapThumb(img){
    if(!img || !(img.naturalWidth || img.width)) return null;
    if(_mapThumbCache.has(img)) return _mapThumbCache.get(img);
    var out = null;
    try {
      var cv = document.createElement('canvas');
      cv.width = 48; cv.height = 48;
      cv.getContext('2d').drawImage(img, 0, 0, 48, 48);
      out = cv.toDataURL();
    } catch(e){ out = null; }
    _mapThumbCache.set(img, out);
    return out;
  }
  B.getMaterialMapThumbs = function(index){
    var d = B.director, lib = d && d.materialLibrary;
    var m = lib && lib.materials && lib.materials[index];
    if(!m) return {};
    var s = m._sources || {}, out = {};
    var src = { albedo: s.albedo, normal: s.normal, orm: s.orm, height: s.height,
                emissive: s.emissive || m._emissiveImage };
    for(var k in src){ var t = _mapThumb(src[k]); if(t) out[k] = t; }
    return out;
  };

  //Move a material into a folder (folderId, or null = unfiled). Refreshes listeners.
  B.setMaterialFolder = function(index, folderId){
    var d = B.director, lib = d && d.materialLibrary;
    if(!lib || !lib.materials[index]) return;
    lib.materials[index].folder = (folderId != null) ? folderId : null;
    if(B.onChange) B.onChange();
  };
})();
