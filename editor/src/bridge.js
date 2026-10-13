//bridge — the seam between the React sketch and the a-land runtime.
//
//React owns UI state (active tool, mode, per-tool option values) and pushes it
//here via setTool/setMode/setToolValues. The bridge owns the live terrain: it
//mounts the <a-scene>, grabs the TerrainDirector, turns pointer gestures into
//brush strokes (raycast → director.paintStroke), groups a drag into one undoable
//command, and exposes undo/redo + save. The sketch never imports the runtime; it
//only talks to window.ALandEditor.
//
//Classic ES5 script (no build step), loaded after the runtime <script>s and
//before the babel-transpiled sketch, which calls in on mount.

window.ALandEditor = window.ALandEditor || {};

(function(){
  var B = window.ALandEditor;

  //Keep the fly camera from sinking through the ground. Editor-side A-Frame
  //component (registered here, not in the runtime lib): each frame it lifts the
  //camera to at least `margin` metres above the real terrain height beneath it,
  //so WASD into a hillside or Q-descending past the surface stops at a hover
  //rather than burying you inside the mesh (where every raycast would miss).
  if(window.AFRAME && !AFRAME.components['aland-cam-clamp']){
    AFRAME.registerComponent('aland-cam-clamp', {
      schema: { margin: {type: 'number', default: 8} },
      tick: function(){
        var d = B.director;
        if(!d || !d.isReady || !d.isReady()) return;
        //Orthographic axis views (top/front/side) place the camera deliberately — a
        //front/side view sits AT terrain height and a bottom view sits below it. Clamping
        //then would shove the camera up and the framed terrain right off screen ("the
        //whole view vanishes"). The fly camera (perspective) is the only one we keep above
        //the ground.
        if(B._proj && B._proj.isOrtho) return;
        var p = this.el.object3D.position;
        var floor = d.getHeightAt(p.x, p.z) + this.data.margin;
        if(p.y < floor) p.y = floor;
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
  //  uploaded   — { id, name, kind:'Imported', tip, preview } (decoded in-browser)
  //Imported descriptors get their `.tip` (a BrushTip) + `.preview` (an 8-bit grey
  //data-URL for the thumbnail) filled in lazily on first decode. 24-bit-packed and
  //8-bit grey PNGs both decode through the one unpack (see BrushTip.decodeTipRGBA).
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
    var data = ALand.runtime.tools.decodeTipRGBA(rgba, c.width, c.height);
    desc.tip = ALand.runtime.tools.BrushTip({ data:data, width:c.width, height:c.height });
  }

  //Ensure an imported descriptor is decoded (async, once). Procedural/uploaded
  //descriptors are no-ops. Re-renders the picker when the decode resolves.
  function _ensureTip(desc){
    if(!desc || desc.tip || desc._loading || desc._failed || !desc.url) return;
    desc._loading = true;
    var img = new Image();
    img.onload = function(){
      try { _decodeInto(desc, img); }
      catch(err){ desc._failed = true; console.warn('[a-faraway-land editor] tip decode failed', desc.url, err); }
      desc._loading = false; _tipsChanged();
    };
    img.onerror = function(){ desc._loading = false; desc._failed = true; };
    img.src = desc.url;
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

  //Import one or more image files as brush tips. Each becomes an 'Imported'
  //descriptor decoded in-browser (no disk round-trip), appended to the registry
  //for the given kind ('terrain'|'texture', default = active mode's set).
  //Returns the count queued; fires onTipsChanged as each resolves.
  B.importBrushFiles = function(fileList, kind){
    var list = _tipList(kind || _tipKind());
    var files = Array.prototype.slice.call(fileList || []);
    var added = 0;
    files.forEach(function(file){
      if(!/^image\//.test(file.type)) return;
      added++;
      var desc = { id:'upload-' + (B._uploadSeq = (B._uploadSeq||0) + 1),
                   name: file.name.replace(/\.[^.]+$/, ''), kind:'Imported' };
      list.push(desc); _tipsChanged();
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function(){
        try { _decodeInto(desc, img); } catch(err){ desc._failed = true; }
        URL.revokeObjectURL(url); _tipsChanged();
      };
      img.onerror = function(){ desc._failed = true; URL.revokeObjectURL(url); };
      img.src = url;
    });
    return added;
  };

  //--- React → bridge ---------------------------------------------------------
  //Scale-marker reference gizmos persist across mode/layer changes (they're a global size
  //reference) — only the explicit "Clear markers" button removes them. The in-progress Path and
  //hover preview ARE mode-transient, so those still clear here.
  B.setMode = function(mode){ B.ui.mode = mode; if(B._cancelObjectPath) B._cancelObjectPath(); if(B._cancelSoundLine) B._cancelSoundLine(); if(B._cancelRoute) B._cancelRoute(); if(B._clearObjectPreview) B._clearObjectPreview(); if(B._updateSelectionOverlay) B._updateSelectionOverlay(); if(B._updateObjSelOverlay) B._updateObjSelOverlay(); if(B._updateObjGizmo) B._updateObjGizmo(); if(mode !== 'sound' && B._clearSoundSelection) B._clearSoundSelection(); if(mode !== 'lighting' && B._clearLightSelection) B._clearLightSelection(); if(mode !== 'paths' && B._clearRouteSelection) B._clearRouteSelection(); if(mode !== 'sound' && mode !== 'ambience' && B.audition && B.audition.active) B.audition.stop(); if(B._updateNavPaintOverlay) B._updateNavPaintOverlay(); if(B._updateBedPaintOverlay) B._updateBedPaintOverlay(); _syncCameraControls(); };
  B.setTool = function(toolId){
    B.ui.toolId = toolId;
    //Switching tools clears the clone source (the next Clone session starts fresh), any
    //in-progress Path, and the hover ghost. Scale-marker gizmos are LEFT in place (a persistent
    //size reference while you switch to Place/Line and build next to them) — cleared on mode exit.
    B._cloneSource = null; B._cloneLive = null;
    _stopScatterFill();   //a hold-to-fill timer must not outlive the tool that started it
    if(B._cancelObjectPath) B._cancelObjectPath();
    if(B._cancelSoundLine) B._cancelSoundLine();
    if(B._cancelRoute) B._cancelRoute();
    if(B._clearObjectPreview) B._clearObjectPreview();
    //The bed overlay only draws for the bed tools, so it has to be refreshed when you pick
    //one — otherwise the painted regions stay invisible until the first stroke commits.
    if(B._updateBedPaintOverlay) B._updateBedPaintOverlay();
    if(B._updateSelectionOverlay) B._updateSelectionOverlay();
    if(B._updateObjSelOverlay) B._updateObjSelOverlay();
    if(B._updateObjGizmo) B._updateObjGizmo();
    _syncCameraControls(); _updateCloneMarker(); _updatePivotMarker();
  };
  B.setToolValues = function(toolValues){
    B.ui.toolValues = toolValues || {};
    _selectedTip();   //warm the tip decode so it's ready by the time a stroke lands
    if(B._updateObjGizmo) B._updateObjGizmo();   //Move Axis change toggles the Free-mode Y arrow
    if(B._updatePivotMarker) B._updatePivotMarker();   //Pivot Center ↔ Cursor
  };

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
    u.u_bedTex.value = o.tex;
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
        '<a-land-terrain src="' + B.projectUrl('map.json') + '"></a-land-terrain>' +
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
          'aland-cam-clamp="margin: 8" aland-projection aland-gizmo-scale></a-camera>' +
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
    _waitForDirector();
    _attachPointer(stageEl);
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
        //Height-blend strength: what the library RESOLVED (auto-on at 0.3 when the material
        //has a height map, 0 when it doesn't), plus whether that was set by hand — the form
        //shows a blank "auto" field until someone overrides it.
        heightBlend: (lib.heightBlend && lib.heightBlend[i] != null) ? lib.heightBlend[i] : 0,
        heightBlendExplicit: !!m._hbExplicit,
        folder: (m.folder != null ? m.folder : null),
        maps: { albedo: !!s.albedo, normal: !!s.normal, orm: !!s.orm,
                height: ML.hasHeightImage(m), emissive: ML.hasEmissiveImage(m) },
        normalFlipY: !!m._normalFlipY, ormRouting: m._ormRouting || null,
        surfaceType: m.surfaceType || null, acoustic: m.acoustic || null,
        thumb: m.thumb || null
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
  B._heightReady = function(){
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
    if(!B._heightReady()) return null;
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
    if(!B._heightReady()) return null;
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
          surfaceType: spec.surfaceType, acoustic: spec.acoustic, movement: spec.movement },
        { albedo: albedo, normal: normal, orm: orm, height: height, emissive: emissive },
        { normalFlipY: !!spec.normalFlipY, ormRouting: orm ? spec.ormRouting : null }
      );
      d.refreshMaterials();
      var m = lib.materials[index];
      _syncMaterialAcoustics(m);
      if(B.onChange) B.onChange();
      return { name: m.name, index: index };
    });
  };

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
          surfaceType: spec.surfaceType, acoustic: spec.acoustic, movement: spec.movement },
        { albedo: albedo, normal: normal, orm: orm, height: height, emissive: emissive },
        { normalFlipY: !!spec.normalFlipY, ormRouting: orm ? spec.ormRouting : undefined }
      );
      d.refreshMaterials();
      var m = lib.materials[spec.index];
      _syncMaterialAcoustics(m);
      if(B.onChange) B.onChange();
      return { name: m.name, index: spec.index };
    });
  };

  //Delete a material and renumber every splat index that referenced one above it.
  //
  //A material index is written into every splat texel that paints with it, on disk and at
  //every LOD, so deleting one is a WHOLE-WORLD rewrite, not a list edit. The sequence:
  //  1. the library compacts itself and hands back an old→new id map (255 = gone);
  //  2. every splat index tile in the world is fetched, remapped, and written back — with
  //     the matching weight halves renormalized wherever a slot went empty;
  //  3. map.json's material list and any layer naming the dead material are updated.
  //
  //Step 2 sweeps the DENSE pyramid, not just resident tiles: an untouched tile still holds
  //ids that are about to mean something else. It must not be interrupted — a half-remapped
  //world repaints itself. `onProgress(done, total)` drives the caller's popover.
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
    var name = mat.name;
    var res = lib.removeMaterial(index);
    if(!res) return Promise.resolve(null);

    //Every tile of the dense index pyramid — same enumeration compile.js and save.js use.
    var coords = [], size = mapJson.bounds.size;
    for(var lod = 0; lod <= src.maxLod; lod++){
      var span = src.tileSize * Math.pow(2, lod);
      var nx = Math.max(1, Math.ceil(size[0] / span));
      var ny = Math.max(1, Math.ceil(size[1] / span));
      for(var y = 0; y < ny; y++) for(var x = 0; x < nx; x++) coords.push([lod, x, y]);
    }

    var ML = ALand.runtime.MaterialLibrary;
    var chain = Promise.resolve(), n = 0;
    coords.forEach(function(c){
      chain = chain.then(function(){
        return B.remapSplatIndexTile(c[0], c[1], c[2], res.map).then(function(){
          n++;
          if(onProgress) onProgress(n, coords.length);
        });
      });
    });

    return chain.then(function(){
      //map.json: drop the material, and drop any legacy channelMap entry naming it (a stale
      //name there would fail schema validation on the next load).
      if(mapJson.materials) mapJson.materials.splice(index, 1);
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
      console.info('[a-faraway-land editor] removed material "' + name + '"; remapped ' + n + ' index tiles');
      return { name: name, index: index, tiles: n };
    });
  };

  //Fetch one splat index tile pair from disk, apply an old→new id map, renormalize the
  //matching weight halves where slots went empty, and write all four back. Shared by
  //removeMaterial; broken out so the sweep is one testable step.
  B.remapSplatIndexTile = function(lod, x, y, map){
    var d = B.director, ML = ALand.runtime.MaterialLibrary;
    var url = function(name){ return d._urlForTile(name, lod, x, y); };
    var get = function(name){
      return fetch(url(name)).then(function(r){
        if(!r.ok) throw new Error(name + ' ' + lod + '/' + x + '_' + y + ': HTTP ' + r.status);
        return r.blob();
      }).then(_pngToRgba);
    };
    return Promise.all([get('splatIdx'), get('splatIdx2'), get('splat'), get('splat2')])
      .then(function(g){
        var idx = g[0], idx2 = g[1], w = g[2], w2 = g[3];
        ML.remapIndexBytes(idx.data, map);
        ML.remapIndexBytes(idx2.data, map);
        ML.renormalizeAfterRemap(w.data, w2.data, idx.data, idx2.data);
        return Promise.all([
          _putTilePng('tiles/splat-idx',  lod, x, y, idx),
          _putTilePng('tiles/splat-idx2', lod, x, y, idx2),
          _putTilePng('tiles/splat',      lod, x, y, w),
          _putTilePng('tiles/splat2',     lod, x, y, w2)
        ]);
      });
  };

  //PNG blob → { data:Uint8ClampedArray RGBA, width, height }. premultiplyAlpha:'none'
  //matters here for the same reason it does in SplatmapDecoder: splat alpha is a WEIGHT,
  //and the canvas premultiply round-trip destroys RGB wherever it is zero.
  function _pngToRgba(blob){
    return createImageBitmap(blob, {premultiplyAlpha: 'none', colorSpaceConversion: 'none'})
      .then(function(bmp){
        var cv = document.createElement('canvas');
        cv.width = bmp.width; cv.height = bmp.height;
        var cx = cv.getContext('2d', {willReadFrequently: true});
        cx.drawImage(bmp, 0, 0);
        var img = cx.getImageData(0, 0, bmp.width, bmp.height);
        bmp.close && bmp.close();
        return {data: img.data, width: bmp.width, height: bmp.height};
      });
  }

  function _putTilePng(base, lod, x, y, img){
    var cv = document.createElement('canvas');
    cv.width = img.width; cv.height = img.height;
    var cx = cv.getContext('2d');
    var out = cx.createImageData(img.width, img.height);
    out.data.set(img.data);
    cx.putImageData(out, 0, 0);
    return new Promise(function(resolve, reject){
      cv.toBlob(function(b){ b ? resolve(b) : reject(new Error('toBlob returned null')); }, 'image/png');
    }).then(function(blob){
      return new Promise(function(resolve, reject){
        var r = new FileReader();
        r.onerror = function(){ reject(r.error); };
        r.onload = function(){
          var s = r.result, comma = s.indexOf(',');
          resolve(comma >= 0 ? s.slice(comma + 1) : s);
        };
        r.readAsDataURL(blob);
      });
    }).then(function(b64){
      return fetch('/editor-api/write-file', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          path: B.projectPath(base + '/' + lod + '/' + x + '_' + y + '.png'),
          base64: b64, root: B.projectWriteRoot
        })
      }).then(function(r){
        if(!r.ok) return r.text().then(function(t){ throw new Error(base + ': HTTP ' + r.status + ' ' + t); });
      });
    });
  }

  //Lazily render + cache a material's preview "ball" → PNG data-URL (or null). Used by the
  //browse gallery cards + preview pane.
  B.getMaterialThumb = function(index){
    var d = B.director, lib = d && d.materialLibrary;
    if(!lib || !lib.ensureThumb) return null;
    try { return lib.ensureThumb(index); } catch(e){ return null; }
  };

  //Move a material into a folder (folderId, or null = unfiled). Refreshes listeners.
  B.setMaterialFolder = function(index, folderId){
    var d = B.director, lib = d && d.materialLibrary;
    if(!lib || !lib.materials[index]) return;
    lib.materials[index].folder = (folderId != null) ? folderId : null;
    if(B.onChange) B.onChange();
  };

  //--- Material folders (editor-side organization) ----------------------------
  //Folders are an editor concept (the runtime material only stores a `folder` id). The list
  //of folders lives here so empty folders persist for the session. Disk persistence (into
  //project.json) is a later pass. React subscribes for live nav updates.
  B.materialFolders = {
    list: [],
    _seq: 1,
    _subs: [],
    _emit: function(){ this._subs.slice().forEach(function(fn){ try { fn(); } catch(e){} }); },
    subscribe: function(fn){ this._subs.push(fn); var self = this; return function(){ var i = self._subs.indexOf(fn); if(i >= 0) self._subs.splice(i, 1); }; },
    getFolders: function(){ return this.list.slice(); },
    createFolder: function(name){
      var id = 'fld_' + (this._seq++);
      this.list.push({ id: id, name: name || ('Folder ' + this._seq) });
      this._emit();
      return id;
    },
    renameFolder: function(id, name){
      var f = this.list.find(function(x){ return x.id === id; });
      if(f){ f.name = name; this._emit(); }
    },
    //Deleting a folder unfiles its materials (folder → null) rather than deleting them.
    deleteFolder: function(id){
      var d = B.director, lib = d && d.materialLibrary;
      if(lib && lib.materials) lib.materials.forEach(function(m){ if(m.folder === id) m.folder = null; });
      this.list = this.list.filter(function(x){ return x.id !== id; });
      this._emit();
      if(B.onChange) B.onChange();
    }
  };

  //Live "material ball" preview + stats for the New Material editor. Decodes the picked
  //files, renders a lit PBR sphere, and estimates GPU memory (maps are stored uncompressed
  //RGBA in the DataArrayTextures, so bytes ≈ maps × W×H×4 at the library resolution).
  //Returns Promise<{ preview, maps, megabytes, width, height, channels }>.
  B.renderMaterialPreview = function(files, opts){
    files = files || {}; opts = opts || {};
    return Promise.all([
      _decodeImageFile(files.albedo), _decodeImageFile(files.normal),
      _decodeImageFile(files.orm),    _decodeImageFile(files.height || files.displacement),
      _decodeImageFile(files.emissive)
    ]).then(function(imgs){
      var images = { albedo: imgs[0], normal: imgs[1], orm: imgs[2], height: imgs[3], emissive: imgs[4] };
      var channels = { albedo: !!imgs[0], normal: !!imgs[1], orm: !!imgs[2], height: !!imgs[3], emissive: !!imgs[4] };
      var maps = 0; for(var k in channels) if(channels[k]) maps++;
      //VRAM estimate = sum over the ASSIGNED maps of their own W×H×4 (uncompressed RGBA, as
      //uploaded to the GPU). Varies with what you assign and at what resolution; max source
      //resolution is reported separately. (Unassigned channels get cheap neutral fills.)
      var bytes = 0, maxRes = 0;
      imgs.forEach(function(img){
        if(!img) return;
        var iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height;
        bytes += iw * ih * 4; if(iw > maxRes) maxRes = iw;
      });
      var megabytes = bytes / (1024 * 1024);
      var preview = null;
      try { preview = ALand.runtime.MaterialLibrary.renderPreview(images, { normalFlipY: !!opts.normalFlipY }); }
      catch(err){ console.warn('[a-faraway-land editor] material preview failed:', err); }
      return { preview: preview, maps: maps, megabytes: megabytes, width: maxRes, height: maxRes, channels: channels };
    });
  };

  //Live, INTERACTIVE material-ball viewport (drag to orbit, scroll to zoom) for the New
  //Material editor. Owns one persistent MaterialPreview instance (its own canvas); React
  //mounts it into a container while Configure is open and feeds it maps via update(). Unlike
  //renderMaterialPreview (a one-shot PNG), this stays live so the user can inspect the ball.
  B.materialPreview = {
    _inst: null,
    _get: function(){
      if(!this._inst && ALand.runtime && ALand.runtime.MaterialPreview){
        try { this._inst = new ALand.runtime.MaterialPreview(); }
        catch(e){ console.warn('[a-faraway-land editor] MaterialPreview init failed:', e); }
      }
      return this._inst;
    },
    mount:     function(el){ var p = this._get(); if(p) p.mount(el); },
    unmount:   function(){ if(this._inst) this._inst.unmount(); },
    resetView: function(){ if(this._inst) this._inst.resetView(); },
    //Decode the picked files, swap the sphere's maps, and return the same stats shape as
    //renderMaterialPreview (minus the PNG): { maps, megabytes, width, height, channels }. When
    //opts.baseIndex is set (Edit mode), the material's retained source maps fill any slot the
    //user hasn't re-picked, so the ball shows the real material — not a grey shell.
    update: function(files, opts){
      files = files || {}; opts = opts || {};
      var self = this;
      return Promise.all([
        _decodeImageFile(files.albedo), _decodeImageFile(files.normal),
        _decodeImageFile(files.orm),    _decodeImageFile(files.height || files.displacement),
        _decodeImageFile(files.emissive)
      ]).then(function(imgs){
        var base = {};
        if(opts.baseIndex != null){
          var d = B.director, lib = d && d.materialLibrary;
          var m = lib && lib.materials && lib.materials[opts.baseIndex];
          if(m && m._sources) base = m._sources;
        }
        var images = {
          albedo: imgs[0] || base.albedo || null, normal: imgs[1] || base.normal || null,
          orm: imgs[2] || base.orm || null, height: imgs[3] || base.height || null,
          emissive: imgs[4] || base.emissive || null
        };
        var channels = { albedo: !!images.albedo, normal: !!images.normal, orm: !!images.orm, height: !!images.height, emissive: !!images.emissive };
        var maps = 0; for(var k in channels) if(channels[k]) maps++;
        var bytes = 0, maxRes = 0;
        [images.albedo, images.normal, images.orm, images.height, images.emissive].forEach(function(img){
          if(!img) return;
          var iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height;
          bytes += iw * ih * 4; if(iw > maxRes) maxRes = iw;
        });
        var p = self._get(); if(p) p.setMaps(images, { normalFlipY: !!opts.normalFlipY });
        return { maps: maps, megabytes: bytes / (1024 * 1024), width: maxRes, height: maxRes, channels: channels };
      });
    }
  };

  //--- Object asset library (browse + import) ---------------------------------
  //Lazily constructs an ObjectLibrary on first use (it owns its own offscreen thumbnail
  //renderer, so it needs no director). React reads getAssets() + sets onAssetsChanged to
  //re-render the Asset Browser. Placement/scatter rendering is a later pass.
  //After any material edit: re-sync placed instances (assigning an albedo with alpha re-runs the
  //cutout check, which can flip `occlusion` to foliage) AND kick the Configure preview.
  //
  //THE PREVIEW IS ON-DEMAND — it only redraws when its own `_dirty` flag is set, which nothing
  //outside it can trip. Mutating the borrowed scene's materials is invisible to it, so without
  //this the preview keeps showing the frame it drew before the texture landed and assigning a
  //map looks like it did nothing at all.
  function _afterMaterialEdit(){
    if(B._refreshObjects) B._refreshObjects();
    var p = B.objectPreview;
    if(p && p.invalidate) p.invalidate();
  }

  B.objects = {
    _lib: null,
    _subs: [],
    _get: function(){
      if(!this._lib){
        this._lib = new ALand.runtime.ObjectLibrary();
        var slot = this;
        this._lib.onAssetsChanged = function(){
          slot._subs.slice().forEach(function(fn){ try { fn(); } catch(e){} });
        };
      }
      return this._lib;
    },
    //React: subscribe(force) → unsubscribe(). Multiple views (leftrail picker, Asset
    //panel) can listen at once, unlike a single callback slot.
    subscribe: function(fn){
      this._get(); this._subs.push(fn);
      var self = this;
      return function(){ var i = self._subs.indexOf(fn); if(i >= 0) self._subs.splice(i, 1); };
    },
    getAssets:   function(){ return this._get().getAssets(); },
    //Resolve one asset by id (placement/rendering looks assets up by the id stored on instances).
    getAsset:    function(id){ var a = this._get().getAssets(); for(var i = 0; i < a.length; i++) if(a[i].id === id) return a[i]; return null; },
    importFiles: function(fileList){ return this._get().importFiles(fileList); },
    //Goes through _afterMaterialEdit for the same reason the Materials tab does: setConfig can
    //REACH THE MATERIALS (an alpha change re-runs the cutout policy over the asset's scenes), and
    //the materials are shared by reference with the preview's borrowed scene. Without the
    //invalidate the preview keeps showing its last frame and the Transparency controls look dead
    //— which is exactly how they behaved before they applied live at all.
    setConfig:   function(id, patch){ var r = this._get().setConfig(id, patch); _afterMaterialEdit(); return r; },
    setFolder:   function(id, folderId){ return this._get().setFolder(id, folderId); },
    analyzeSplit:function(id){ return this._get().analyzeSplit(id); },
    splitAsset:  function(id, spec){ return this._get().splitAsset(id, spec); },
    loadColliderMesh: function(id, file, cb){ return this._get().loadColliderMesh(id, file, cb); },
    countMeshTris: function(file, cb){ return this._get().countMeshTris(file, cb); },
    //Attaching a LOD level changes what renders, so re-sync placed instances after it lands.
    loadLodMesh: function(id, files, cb){
      var self = this;
      return this._get().loadLodMesh(id, files, function(n){
        if(B._refreshObjects) B._refreshObjects();
        if(cb) cb(n);
      });
    },
    clearLodMeshes: function(id){ var r = this._get().clearLodMeshes(id); if(B._refreshObjects) B._refreshObjects(); return r; },
    //Hand-assigned PBR maps per material slot. The materials themselves are shared by reference
    //with ObjectInstancer's protos, so the assignment is already visible in the viewport by the
    //time these return — the re-sync is for the knock-on config changes (assigning an albedo with
    //alpha re-runs the cutout check, which can flip `occlusion` to foliage).
    materialSlots: function(id, level){ return this._get().materialSlots(id, level); },
    levelCount: function(id){ return this._get().levelCount(id); },
    setMaterialTexture: function(id, level, matKey, channel, file, cb){
      return this._get().setMaterialTexture(id, level, matKey, channel, file, function(ok){
        _afterMaterialEdit();
        if(cb) cb(ok);
      });
    },
    clearMaterialTexture: function(id, level, matKey, channel){
      var r = this._get().clearMaterialTexture(id, level, matKey, channel);
      _afterMaterialEdit();
      return r;
    },
    setMaterialParam: function(id, level, matKey, key, value){
      var r = this._get().setMaterialParam(id, level, matKey, key, value);
      _afterMaterialEdit();
      return r;
    },
    //Remove an asset AND clean up references: drop it from every group's members and from any
    //single-asset palette entries (group-resolution already skips dead ids at draw time, but the
    //UI shouldn't show ghosts). Then re-sync so placed instances of it disappear.
    remove:      function(id){
      var r = this._get().removeAsset(id);
      if(B.objectGroups) B.objectGroups.pruneAsset(id);
      if(B.layers && B.layers._stack && B.layers._stack.layers){
        var touched = false;
        B.layers._stack.layers.forEach(function(l){
          var pal = l && l.objects && l.objects.palette; if(!pal) return;
          for(var i = pal.length - 1; i >= 0; i--){ if(pal[i].assetId === id){ pal.splice(i, 1); touched = true; } }
        });
        if(touched && B.layers._bump) B.layers._bump();
      }
      if(B._refreshObjects) B._refreshObjects();
      return r;
    }
  };

  //--- Sound clip library (browse + import) -----------------------------------
  //Sibling of B.objects for audio clips (emitters reference clips by id). Lazily constructs
  //a SoundLibrary (owns its own decode/thumbnail path, no director). React reads getAssets()
  //+ subscribes for re-render, exactly like the object browser. The full import/browse UI is
  //Claude Design's; this is the store + bridge it binds to. Exposed on ASSET_KINDS.sound.
  B.sounds = {
    _lib: null,
    _subs: [],
    _get: function(){
      if(!this._lib){
        this._lib = new ALand.runtime.SoundLibrary();
        var slot = this;
        this._lib.onAssetsChanged = function(){
          slot._subs.slice().forEach(function(fn){ try { fn(); } catch(e){} });
        };
      }
      return this._lib;
    },
    subscribe: function(fn){
      this._get(); this._subs.push(fn);
      var self = this;
      return function(){ var i = self._subs.indexOf(fn); if(i >= 0) self._subs.splice(i, 1); };
    },
    getAssets:   function(){ return this._get().getAssets(); },
    getAsset:    function(id){ return this._get().getAsset(id); },
    importFiles: function(fileList){ return this._get().importFiles(fileList); },
    //Config edits (gain/range/loop) can change how already-placed emitters export/play, so
    //re-sync the emitter renderer if it's wired.
    setConfig:   function(id, patch){ var r = this._get().setConfig(id, patch); if(B._refreshSounds) B._refreshSounds(); return r; },
    setFolder:   function(id, folderId){ return this._get().setFolder(id, folderId); },
    //Audition: play a clip once through a plain <audio> element (stops any prior preview).
    preview:     function(id, onEnd){ return this._get().preview(id, onEnd); },
    stopPreview: function(){ return this._get().stopPreview(); },
    //Add a live stream (internet radio / any open-ended URL) as a clip. Point, line and
    //listener emitters can all reference it — the stream-ness lives on the ASSET.
    addStream: function(spec){
      var a = this._get().addStream(spec);
      if(a && B._refreshSounds) B._refreshSounds();
      return a;
    },
    //Range-ring calibration (pure; see SoundLibrary.audibleRadius).
    audibleRadius: function(id, volumeTrim){
      var a = this._get().getAsset(id);
      return a ? ALand.runtime.SoundLibrary.audibleRadius(a.config, volumeTrim) : 0;
    },
    //Remove a clip AND drop it from any emitter that references it, then re-sync.
    remove:      function(id){
      var r = this._get().removeAsset(id);
      if(B.layers && B.layers._stack && B.layers._stack.layers){
        var touched = false;
        B.layers._stack.layers.forEach(function(l){
          var inst = l && l.sound && l.sound.instances; if(!inst) return;
          for(var i = inst.length - 1; i >= 0; i--){ if(inst[i].assetId === id){ inst.splice(i, 1); touched = true; } }
        });
        if(touched && B.layers._bump) B.layers._bump();
      }
      //…and from any PLAYLIST that names it. A dangling assetId is not a loud failure: the
      //export just skips the track, so a playlist quietly gets shorter and the region it
      //plays over quietly changes character, with nothing anywhere saying a clip was deleted.
      if(B.ambience && B.ambience.dropAsset) B.ambience.dropAsset(id);
      if(B._refreshSounds) B._refreshSounds();
      return r;
    }
  };

  //Session-only sound-clip folders (parity with B.objectFolders).
  B.soundFolders = {
    list: [],
    _seq: 1,
    _subs: [],
    _emit: function(){ this._subs.slice().forEach(function(fn){ try { fn(); } catch(e){} }); },
    subscribe: function(fn){ this._subs.push(fn); var self = this; return function(){ var i = self._subs.indexOf(fn); if(i >= 0) self._subs.splice(i, 1); }; },
    getFolders: function(){ return this.list.slice(); },
    createFolder: function(name){
      var id = 'sfld_' + (this._seq++);
      this.list.push({ id: id, name: name || ('Folder ' + this._seq) });
      this._emit();
      return id;
    },
    renameFolder: function(id, name){
      var f = this.list.find(function(x){ return x.id === id; });
      if(f){ f.name = name; this._emit(); }
    },
    deleteFolder: function(id){
      var assets = B.sounds.getAssets();
      assets.forEach(function(a){ if(a.folder === id) B.sounds.setFolder(a.id, null); });
      this.list = this.list.filter(function(x){ return x.id !== id; });
      this._emit();
    }
  };

  //--- Spot-cookie library (projection textures for spot lights) ---------------
  //The image sibling of B.sounds — small enough to live inline (no runtime library class):
  //an asset is one decoded image; the thumbnail IS the image. Spot lights reference cookies
  //by id (spot.cookieId); LightInstancer resolves them to THREE textures via getTexture.
  //Exposed on ASSET_KINDS.cookie so the shared browse-first modal serves imports.
  B.cookies = {
    _assets: [],
    _seq: 1,
    _subs: [],
    _tex: {},
    _emit: function(){ this._subs.slice().forEach(function(fn){ try { fn(); } catch(e){} }); },
    subscribe: function(fn){
      this._subs.push(fn);
      var self = this;
      return function(){ var i = self._subs.indexOf(fn); if(i >= 0) self._subs.splice(i, 1); };
    },
    getAssets: function(){ return this._assets.slice(); },
    getAsset: function(id){ for(var i = 0; i < this._assets.length; i++) if(this._assets[i].id === id) return this._assets[i]; return null; },
    //Add one image blob under a FIXED id (reload path) or a fresh one (import path). The
    //object URL doubles as the thumbnail; decode fills width/height and re-syncs lights so
    //an already-placed spot picks its cookie up the moment the image lands.
    _add: function(id, name, blob, extra){
      var self = this;
      var a = { id: id, name: name, file: blob, thumbnail: null, width: 0, height: 0 };
      if(extra) for(var k in extra) if(extra.hasOwnProperty(k) && a[k] == null) a[k] = extra[k];
      this._assets.push(a);
      this._emit();
      var url = URL.createObjectURL(blob);
      var img = new Image();
      img.onload = function(){
        a.width = img.naturalWidth; a.height = img.naturalHeight;
        a.thumbnail = url; a._img = img;
        self._emit();
        if(B._refreshLights) B._refreshLights();
      };
      img.onerror = function(){ a._failed = true; URL.revokeObjectURL(url); self._emit(); };
      img.src = url;
      return a;
    },
    importFiles: function(fileList){
      var files = Array.prototype.slice.call(fileList || []);
      for(var i = 0; i < files.length; i++){
        var f = files[i];
        if(!/^image\//.test(f.type || '') && !/\.(png|jpe?g|webp|gif)$/i.test(f.name || '')) continue;
        var id = 'cookie-' + (this._seq++) + '-' + ((Math.random() * 1e6) | 0);
        this._add(id, (f.name || 'cookie').replace(/\.[^.]+$/, ''), f);
      }
      return Promise.resolve(files.length);
    },
    //THREE texture for a cookie id, cached. Null until the image decodes (the decode's
    //_refreshLights re-sync picks it up) or when THREE isn't up yet.
    getTexture: function(id){
      if(!id || !window.THREE) return null;
      if(this._tex[id]) return this._tex[id];
      var a = this.getAsset(id);
      if(!a || !a._img) return null;
      var t = new THREE.Texture(a._img);
      if(THREE.SRGBColorSpace) t.colorSpace = THREE.SRGBColorSpace;
      t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
      t.needsUpdate = true;
      this._tex[id] = t;
      return t;
    },
    //Remove a cookie AND clear it from any spot that projects it, then re-sync.
    remove: function(id){
      for(var i = this._assets.length - 1; i >= 0; i--) if(this._assets[i].id === id) this._assets.splice(i, 1);
      if(this._tex[id]){ try { this._tex[id].dispose(); } catch(e){} delete this._tex[id]; }
      if(B.layers && B.layers._stack && B.layers._stack.layers){
        var touched = false;
        B.layers._stack.layers.forEach(function(l){
          var inst = l && l.lighting && l.lighting.instances; if(!inst) return;
          for(var j = 0; j < inst.length; j++){
            if(inst[j].spot && inst[j].spot.cookieId === id){ inst[j].spot.cookieId = null; touched = true; }
          }
        });
        if(touched && B.layers._bump) B.layers._bump();
      }
      this._emit();
      if(B._refreshLights) B._refreshLights();
      return true;
    }
  };

  //Object folders (parity with B.materialFolders). Deleting a folder unfiles its objects
  //rather than deleting them. Persisted in objects.json alongside groups and pathKits —
  //see save.js — because each asset already stored its `folder` id, so a session-only list
  //left every foldered asset pointing at nothing after a reopen.
  B.objectFolders = {
    list: [],
    _seq: 1,
    _subs: [],
    _emit: function(){ this._subs.slice().forEach(function(fn){ try { fn(); } catch(e){} }); },
    subscribe: function(fn){ this._subs.push(fn); var self = this; return function(){ var i = self._subs.indexOf(fn); if(i >= 0) self._subs.splice(i, 1); }; },
    getFolders: function(){ return this.list.slice(); },
    createFolder: function(name){
      var id = 'ofld_' + (this._seq++);
      this.list.push({ id: id, name: name || ('Folder ' + this._seq) });
      this._emit();
      return id;
    },
    renameFolder: function(id, name){
      var f = this.list.find(function(x){ return x.id === id; });
      if(f){ f.name = name; this._emit(); }
    },
    deleteFolder: function(id){
      var assets = B.objects.getAssets();
      assets.forEach(function(a){ if(a.folder === id) B.objects.setFolder(a.id, null); });
      this.list = this.list.filter(function(x){ return x.id !== id; });
      this._emit();
    }
  };

  //Object GROUPS — reusable named asset-sets (a bag of assetIds). A group can be added to a
  //layer's scatter palette as a SINGLE entry; when drawn it resolves to a random member, so one
  //palette slot stands in for "any tree". Groups never render directly. Mirrors B.objectFolders;
  //persisted in objects.json (see save.js). list = [{ id, name, assetIds:[...] }].
  B.objectGroups = {
    list: [],
    _seq: 1,
    _subs: [],
    _emit: function(){ this._subs.slice().forEach(function(fn){ try { fn(); } catch(e){} }); },
    subscribe: function(fn){ this._subs.push(fn); var self = this; return function(){ var i = self._subs.indexOf(fn); if(i >= 0) self._subs.splice(i, 1); }; },
    getGroups: function(){ return this.list.slice(); },
    getGroup:  function(id){ return this.list.find(function(x){ return x.id === id; }) || null; },
    createGroup: function(name, assetIds){
      var id = 'ogrp_' + (this._seq++);
      this.list.push({ id: id, name: name || ('Group ' + this._seq), assetIds: (assetIds || []).slice() });
      this._emit();
      return id;
    },
    renameGroup: function(id, name){
      var g = this.getGroup(id);
      if(g){ g.name = name; this._emit(); }
    },
    setGroupMembers: function(id, assetIds){
      var g = this.getGroup(id);
      if(g){ g.assetIds = (assetIds || []).slice(); this._emit(); }
    },
    //Strip a now-deleted asset from every group's member list (called when an asset is removed
    //from the library, so groups don't reference dead ids).
    pruneAsset: function(assetId){
      var changed = false;
      this.list.forEach(function(g){
        var n = g.assetIds.length;
        g.assetIds = g.assetIds.filter(function(x){ return x !== assetId; });
        if(g.assetIds.length !== n) changed = true;
      });
      if(changed) this._emit();
    },
    deleteGroup: function(id){
      this.list = this.list.filter(function(x){ return x.id !== id; });
      //Strip the group from every layer palette so no entry dangles.
      if(B.layers && B.layers._stack && B.layers._stack.layers){
        B.layers._stack.layers.forEach(function(l){
          var pal = l && l.objects && l.objects.palette;
          if(!pal) return;
          for(var i = pal.length - 1; i >= 0; i--){ if(pal[i].groupId === id) pal.splice(i, 1); }
        });
        if(B.layers._bump) B.layers._bump();
      }
      this._emit();
    }
  };

  //PATH KITS — the Paths chunk's mesh sets. A kit differs from an object group in KIND, not
  //just shape: its pieces CHAIN — they lay end-to-end along a route's arc length (repeat
  //pieces tile the run; optional start/end pieces cap it), authored with their length along
  //local +Z so yaw-to-tangent lines them up. Per-state slots (surface today; stairs/bridge
  //pieces join in round 2 — `role` is already open-ended for it). Persisted in objects.json
  //next to groups. list = [{ id, name, pieces:[{assetId, role:'repeat'|'start'|'end', weight}], gapM }].
  B.pathKits = {
    list: [],
    _seq: 1,
    _subs: [],
    _emit: function(){ this._subs.slice().forEach(function(fn){ try { fn(); } catch(e){} }); },
    subscribe: function(fn){ this._subs.push(fn); var self = this; return function(){ var i = self._subs.indexOf(fn); if(i >= 0) self._subs.splice(i, 1); }; },
    getKits: function(){ return this.list.slice(); },
    getKit:  function(id){ return this.list.find(function(x){ return x.id === id; }) || null; },
    createKit: function(name, pieces, gapM){
      var id = 'kit_' + (this._seq++);
      this.list.push({ id: id, name: name || ('Kit ' + this._seq), pieces: (pieces || []).slice(), gapM: gapM || 0 });
      this._emit();
      return id;
    },
    renameKit: function(id, name){ var k = this.getKit(id); if(k){ k.name = name; this._emit(); } },
    setPieces: function(id, pieces){ var k = this.getKit(id); if(k){ k.pieces = (pieces || []).slice(); this._emit(); } },
    setGap: function(id, gapM){ var k = this.getKit(id); if(k){ k.gapM = gapM || 0; this._emit(); } },
    pruneAsset: function(assetId){
      var changed = false;
      this.list.forEach(function(k){
        var n = k.pieces.length;
        k.pieces = k.pieces.filter(function(p){ return p.assetId !== assetId; });
        if(k.pieces.length !== n) changed = true;
      });
      if(changed) this._emit();
    },
    deleteKit: function(id){
      this.list = this.list.filter(function(x){ return x.id !== id; });
      this._emit();
    }
  };

  //Live, INTERACTIVE object viewport (drag to orbit, scroll to zoom, play clips) for the
  //object browser's preview pane. Owns one persistent ObjectPreview instance; React mounts
  //it while the browser is open and points it at the selected asset via setObject(id).
  B.objectPreview = {
    _inst: null,
    _get: function(){
      if(!this._inst && ALand.runtime && ALand.runtime.ObjectPreview){
        try { this._inst = new ALand.runtime.ObjectPreview(); }
        catch(e){ console.warn('[a-faraway-land editor] ObjectPreview init failed:', e); }
      }
      return this._inst;
    },
    mount:     function(el){ var p = this._get(); if(p) p.mount(el); },
    unmount:   function(){ if(this._inst) this._inst.unmount(); },
    resetView: function(){ if(this._inst) this._inst.resetView(); },
    _asset:    function(id){ var a = B.objects.getAssets(); for(var i = 0; i < a.length; i++) if(a[i].id === id) return a[i]; return null; },
    setObject: function(id){ var p = this._get(); if(p) p.setObject(this._asset(id)); },
    setUpAxis: function(axis){ if(this._inst) this._inst.setUpAxis(axis); },
    setCollider: function(id){ var p = this._get(); var a = this._asset(id); if(p) p.setCollider(a && a._colliderScene); },
    clearCollider: function(){ if(this._inst) this._inst.clearCollider(); },
    clips:     function(id){ var a = this._asset(id); return (a && a.animations) || []; },
    playClip:  function(i){ if(this._inst) this._inst.playClip(i); },
    pause:     function(){ if(this._inst) this._inst.pause(); },
    resume:    function(){ if(this._inst) this._inst.resume(); },
    //Buoyancy tab (BuoyancyPreview): the box collider over a see-through model, at its waterline.
    //`onChange({size, offset})` fires while a corner/face handle is dragged.
    setBuoyancy:     function(st, onChange){ var p = this._get(); if(p && p.setBuoyancy) p.setBuoyancy(st, onChange); },
    clearBuoyancy:   function(){ if(this._inst && this._inst.clearBuoyancy) this._inst.clearBuoyancy(); },
    setBuoyancyWind: function(on, speed){ if(this._inst && this._inst.setBuoyancyWind) this._inst.setBuoyancyWind(on, speed); },
    //Redraw once. Needed by anything that changes the BORROWED scene from outside the preview
    //(hand-assigned material maps), which the preview's on-demand tick cannot notice by itself.
    //No-op before the preview is constructed — there is nothing showing a stale frame yet.
    invalidate: function(){ if(this._inst && this._inst.invalidate) this._inst.invalidate(); }
  };

  function _waitForDirector(){
    var land = B._scene && B._scene.querySelector('a-land-terrain');
    var cam = B._scene && B._scene.querySelector('a-camera');
    var comp = land && land.components && land.components['land-terrain'];
    if(!comp || !comp.api){ setTimeout(_waitForDirector, 50); return; }
    B.director = comp.api.getDirector();
    B.api = comp.api;   //the sibling contract surface (contacts bus, ground queries) —
                        //the nav debug capsule drives THROUGH it, proving the contract
    B.cameraEl = cam;
    B.history = new ALand.core.History(200);
    _syncCameraControls();
    //Leave the project's DEFAULT camera fov exactly as authored — only READ it back so
    //the Camera popover can label it. (Forcing 50mm here silently narrowed the loved
    //default view; the camera now changes ONLY when the user picks a focal/projection.)
    if(B._proj){
      B.cameraProj.type = 'persp';
      B.cameraProj.focal = Math.round(B._proj.currentFocal());
      if(B.onCameraChange) B.onCameraChange();
    }
    //Apply the active view mode to each patch the INSTANT it's acquired (pooled or newly
    //built), so streaming patches don't flash the default material for a frame as you move
    //("materials seem cached and take a frame to correct"). The slow timer below stays as a
    //safety net for the one-time material-library load, which rebuilds patch materials.
    if(B.director._acquirePatch && !B.director._alandViewHook){
      B.director._alandViewHook = true;
      var _origAcquire = B.director._acquirePatch.bind(B.director);
      B.director._acquirePatch = function(){
        var p = _origAcquire();
        //Unconditional: patches POOLED while a debug view was active keep that
        //material state (wireframe on, skirts collapsed); reusing one after
        //swapping back to preview rendered a stale wireframe square until the
        //next full applyViewMode. Preview must reset it just like wire sets it.
        _applyViewToPatch(p);
        return p;
      };
    }
    //Re-apply the view mode on a slow tick so patches whose materials get rebuilt later
    //(material-library load) inherit it too.
    if(!B._viewModeTimer){
      B._viewModeTimer = setInterval(function(){ if(B._viewMode !== 'preview') B.applyViewMode(); }, 400);
    }
    console.info('[a-faraway-land editor] director + camera ready');
    if(B.onDirectorReady) B.onDirectorReady();   //layer-bridge loads layers.json here
    if(B.onChange) B.onChange();
  }

  //--- pointer → stroke -------------------------------------------------------
  function _ndc(canvas, e){
    var r = canvas.getBoundingClientRect();
    return {
      x:  ((e.clientX - r.left) / r.width)  * 2 - 1,
      y: -((e.clientY - r.top)  / r.height) * 2 + 1,
      inside: e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom
    };
  }

  //The Paint Bucket's fill record from its tool values (see TextureCompositor._fillShape for
  //what each field means at replay). Strength defaults to 100% here (World's Fill does too),
  //not the brushes' 60%. Gradient endpoints are filled in by the drag (_bucketDab); maskId
  //when the stroke is filed. The click-time region options ride along under _mask —
  //they're consumed by B.fillMask.build and stripped before filing.
  function _fillRecord(tv, e){
    var pct = function(k, d){ return (typeof tv[k] === 'number') ? tv[k] / 100 : d; };
    var num = function(k, d){ return (typeof tv[k] === 'number') ? tv[k] : d; };
    var type = ({ Gradient: 'gradient', Pattern: 'pattern' })[tv.fillType] || 'solid';
    var f = { amount: pct('strength', 1), erase: !!e.shiftKey, type: type };
    if(type === 'gradient'){
      f.gradient = { shape: tv.gradShape === 'Radial' ? 'radial' : 'linear',
                     from: pct('gradFrom', 1), to: pct('gradTo', 0) };
    } else if(type === 'pattern'){
      if(tv.patKind === 'Image'){
        var desc = _activeTipDesc() || {};
        f.pattern = { kind: 'image', tipId: desc.id, scale: num('patScale', 8), rotation: num('rotate', 0),
                      hardness: (typeof tv.hardness === 'number') ? tv.hardness / 100 : (desc.hardness || 0) };
      } else {
        f.pattern = { kind: 'noise', scale: num('patScale', 8), seed: num('patSeed', 1),
                      cover: pct('patCover', 0.5), soft: pct('patSoft', 0.2) };
      }
    }
    var region = ({ Contiguous: 'contig', Similar: 'similar' })[tv.fillRegion] || 'all';
    if(region !== 'all'){
      f._mask = { region: region, tol: pct('tolPct', 0.05), sample: tv.sample === 'Layer' ? 'layer' : 'all' };
    }
    return f;
  }

  function _strokeOpts(hit, e){
    var tool = ALand.runtime.tools.registry.get(B.ui.toolId);
    var tv = B.ui.toolValues || {};
    var params = B.paramMap.params(B.ui.toolId, tv);
    var opts = {
      tool: tool,
      field: _fieldForStroke(),
      worldX: hit.worldX, worldZ: hit.worldZ,
      radius: B.paramMap.radius(tv),
      strength: B.paramMap.strength(tv),
      //Linear amplitude scale. The engine multiplies it in AFTER the log map, so
      //flow 50% deposits half as much rather than shifting the slider's position.
      opacity: B.paramMap.flow(tv),
      invert: e.shiftKey,
      params: params
    };
    //Active pixel-region selection (marquee/lasso) clips this stroke to its feathered
    //weight. Null when nothing is selected → BrushEngine treats it as fully open.
    if(ALand.runtime.tools.SelectionMask.isActive(B.selection)) opts.selection = B.selection;
    //Paint Bucket: the fill's own record (TextureCompositor._bucketFill). Its presence is what
    //tells the replay this op's amount + erase are meant — legacy bucket ops lack it and
    //always flood to full. Shift-click empties instead of filling.
    if(B.ui.mode === 'paint' && B.ui.toolId === 'bucket') opts.fill = _fillRecord(tv, e);
    //Procedural hardness: the live Hardness slider (tv.hardness %, 0 soft → 1 hard)
    //when present, else the selected tip's preset. Ignored when an imported tip
    //overrides the falloff below.
    var desc = _activeTipDesc();
    opts.hardness = (typeof tv.hardness === 'number') ? (tv.hardness / 100) : (desc.hardness || 0);
    //Procedural squareness (round→square); live "square" slider %, else 0. Ignored
    //when an imported tip is selected (its image defines the shape).
    opts.squareness = (typeof tv.square === 'number') ? (tv.square / 100) : 0;
    //Imported tip selected and decoded → shape the stroke by its image (overrides
    //hardness). Not yet decoded → silently stays procedural for this dab.
    var tip = _selectedTip();
    if(tip){
      opts.tip = tip;
      //Rotation jitter (tv.jitter %, 0 = aligned → 100 = ±180° random per dab), so
      //dragging an imported/scatter tip stamps at varied angles instead of a
      //repeated stencil. Fresh angle each dab (this runs per pointer-move).
      var baseRad = ((tv.rotate || 0) / 360) * Math.PI * 2;
      var jit = (typeof tv.jitter === 'number') ? tv.jitter / 100 : 0;
      opts.tipRotation = baseRad + (jit > 0 ? (Math.random() * 2 - 1) * jit * Math.PI : 0);
    }
    return opts;
  }

  //--- 3D brush cursor --------------------------------------------------------
  //A world-space ring that hugs the terrain (each segment sampled at the real
  //height), so it tracks the pointer accurately and reads the surface — unlike
  //a flat screen-space circle. Lives in the terrain group (origin space).
  var CURSOR_SEG = 64;
  //Brush-sample fill: a square grid that hugs terrain (like the ring) and shows the
  //brush's weight field as a subtle red tint inside the ring, so the user previews
  //the brush shape/falloff on the land. A square grid (not a disc) so square/imported
  //tips show their true corners; the texture alpha carves the round/soft shapes.
  var FILL_GRID = 16, FILL_TEX = 64;     //FILL_GRID cells per side → (GRID+1)² verts
  function _ensureCursor(){
    if(B._cursor || !B.director || !B.director.parentObject3D || !window.THREE) return;
    var geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(CURSOR_SEG * 3), 3));
    var mat = new THREE.LineBasicMaterial({ color: 0xff3b3b, transparent: true, opacity: 0.9, depthTest: false });
    B._cursor = new THREE.LineLoop(geo, mat);
    B._cursor.renderOrder = 999;        //draw over terrain
    B._cursor.frustumCulled = false;
    B._cursor.visible = false;
    B.director.parentObject3D.add(B._cursor);
    _ensureCursorFill();
  }
  function _ensureCursorFill(){
    if(B._cursorFill || !window.THREE) return;
    //Texture: the brush weight field, repainted only when the brush changes.
    var cv = document.createElement('canvas'); cv.width = cv.height = FILL_TEX;
    B._cursorFillCanvas = cv;
    B._cursorFillTex = new THREE.CanvasTexture(cv);
    B._cursorFillKey = null;
    //Geometry: a (GRID+1)² square grid spanning the brush's [-1,1] footprint. UVs are
    //static (vertex grid maps straight onto the weight texture); positions rebuilt each
    //move to hug terrain. Texture alpha carves the actual shape (round, square, image).
    var V = FILL_GRID + 1, nv = V * V;
    var geo = new THREE.BufferGeometry();
    var pos = new Float32Array(nv * 3), uv = new Float32Array(nv * 2);
    for(var iy = 0; iy < V; iy++) for(var ix = 0; ix < V; ix++){
      var vi = iy * V + ix;
      uv[vi*2] = ix / FILL_GRID; uv[vi*2+1] = iy / FILL_GRID;
    }
    var idx = [];
    for(var cy = 0; cy < FILL_GRID; cy++) for(var cx = 0; cx < FILL_GRID; cx++){
      var a = cy * V + cx, b = a + 1, c = a + V, d = c + 1;
      idx.push(a, c, b, b, c, d);
    }
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setIndex(idx);
    var mat = new THREE.MeshBasicMaterial({ map: B._cursorFillTex, color: 0xff3b3b,
      transparent: true, opacity: 0.22, depthTest: false, depthWrite: false,
      side: THREE.DoubleSide });
    B._cursorFill = new THREE.Mesh(geo, mat);
    B._cursorFill.renderOrder = 998;    //under the ring (999), over terrain
    B._cursorFill.frustumCulled = false;
    B._cursorFill.visible = false;
    B.director.parentObject3D.add(B._cursorFill);
  }
  //Repaint the fill texture from the active brush, but only when it actually changed
  //(hover fires constantly; size is handled by mesh scale, not the texture).
  function _refreshCursorFillTex(){
    if(!B._cursorFillTex) return;
    var tv = B.ui.toolValues || {}, desc = _activeTipDesc(), tip = _selectedTip();
    var hardness = (typeof tv.hardness === 'number') ? tv.hardness / 100 : (desc.hardness || 0);
    //Erase/Scatter are binary footprints — preview a hard-edged shape so the cursor reads its
    //true round/square/tip extent rather than a soft falloff.
    var isObjBrush = B.ui.mode === 'objects' && (B.ui.toolId === 'erase' || B.ui.toolId === 'scatter');
    if(isObjBrush) hardness = 1;
    var squareness = (typeof tv.square === 'number') ? tv.square / 100 : 0;
    var rotate = tip ? ((tv.rotate || 0) / 360) * Math.PI * 2 : 0;
    var key = desc.id + ':' + hardness + ':' + squareness + ':' + (tip ? 't' : 'p') + ':' + rotate + (isObjBrush ? ':e' : '');
    if(key === B._cursorFillKey) return;
    B._cursorFillKey = key;
    var g = B._cursorFillCanvas.getContext('2d');
    var im = g.createImageData(FILL_TEX, FILL_TEX);
    ALand.runtime.tools.rasterizeBrushField(im.data, { size: FILL_TEX, hardness: hardness, squareness: squareness, tip: tip, rotation: rotate, mode: 'alpha' });
    g.putImageData(im, 0, 0);
    B._cursorFillTex.needsUpdate = true;
  }
  function _updateCursorFill(worldX, worldZ, r){
    _ensureCursorFill(); if(!B._cursorFill) return;
    _refreshCursorFillTex();
    //Tie the tint strength to the brush strength (0 → 0.95), so a light brush previews
    //faint and a heavy one previews bold — a live read of how hard the dab will land.
    B._cursorFill.material.opacity = B.paramMap.strength(B.ui.toolValues || {}) * 0.95;
    var arr = B._cursorFill.geometry.attributes.position.array;
    var V = FILL_GRID + 1;
    for(var iy = 0; iy < V; iy++){
      var nz = (iy / FILL_GRID) * 2 - 1, z = worldZ + nz * r;
      for(var ix = 0; ix < V; ix++){
        var nx = (ix / FILL_GRID) * 2 - 1, x = worldX + nx * r;
        var vi = iy * V + ix;
        arr[vi*3] = x; arr[vi*3+1] = B.director.getHeightAt(x, z) + 0.4; arr[vi*3+2] = z;
      }
    }
    B._cursorFill.geometry.attributes.position.needsUpdate = true;
    //Show the footprint fill for brush strokes AND the objects Erase/Scatter brushes (so their
    //binary shape — round/square/tip — is visible under the cursor).
    B._cursorFill.visible = _strokeActive() || (B.ui.mode === 'objects' && (B.ui.toolId === 'erase' || B.ui.toolId === 'scatter'));
  }
  //PICK cursor: while Shift/Alt is held on Clone (sets the source) or Flatten (samples the
  //target height) — or Flatten's eyedropper pill is armed — the next click SAMPLES instead of
  //painting. Say so: swap the brush ring for an eyedropper pointer (.cursor-pick in
  //editor/ui/styles.css). B._pickMods tracks the held modifiers; key changes re-run _updateCursor at the
  //last hovered point so the swap happens without moving the mouse.
  B._pickMods = false;
  B._lastCursorW = null;
  function _pickArmed(){
    if(B.ui.mode !== 'geom') return false;
    var id = B.ui.toolId, tv = B.ui.toolValues || {};
    if(id === 'stamp') return B._pickMods;
    if(id === 'flatten') return B._pickMods || !!tv.flatPick;
    return false;
  }
  function _setPickCursor(on){
    var c = B._scene && (B._scene.canvas || B._scene.querySelector('canvas'));
    if(c && c.classList) c.classList.toggle('cursor-pick', !!on);
  }
  function _refreshPickCursor(){
    if(B._lastCursorW) _updateCursor(B._lastCursorW.x, B._lastCursorW.z);
    else _setPickCursor(_pickArmed());
  }
  B._refreshPickCursor = _refreshPickCursor;
  function _onPickMods(e){
    var t = e.target; if(t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return;
    //Shift only: Linux window managers take Alt-click for themselves, so an Alt pick never
    //reaches the canvas — showing the eyedropper on Alt promised a click that wouldn't land.
    var on = !!e.shiftKey;
    if(on !== B._pickMods){ B._pickMods = on; _refreshPickCursor(); }
  }
  window.addEventListener('keydown', _onPickMods);
  window.addEventListener('keyup', _onPickMods);
  window.addEventListener('blur', function(){ if(B._pickMods){ B._pickMods = false; _refreshPickCursor(); } });

  function _updateCursor(worldX, worldZ){
    _ensureCursor(); if(!B._cursor) return;
    B._lastCursorW = { x: worldX, z: worldZ };
    var tv = B.ui.toolValues || {};
    var r = B.paramMap.radius(tv);
    //Morph the outline round→square with the same squareness the brush paints, so the
    //ring tells the truth. Imported tips define their own shape → ring stays round.
    var sq = (!_selectedTip() && typeof tv.square === 'number') ? tv.square / 100 : 0;
    var arr = B._cursor.geometry.attributes.position.array;
    for(var i = 0; i < CURSOR_SEG; i++){
      var a = (i / CURSOR_SEG) * Math.PI * 2;
      var ca = Math.cos(a), sa = Math.sin(a);
      //Distance to the squareness-morphed rim along this angle (1 at sq=0 → square at sq=1).
      var maxc = Math.abs(ca) > Math.abs(sa) ? Math.abs(ca) : Math.abs(sa);
      var t = 1 / (1 + (maxc - 1) * sq);
      var x = worldX + ca * r * t, z = worldZ + sa * r * t;
      arr[i*3] = x; arr[i*3+1] = B.director.getHeightAt(x, z) + 0.5; arr[i*3+2] = z;
    }
    B._cursor.geometry.attributes.position.needsUpdate = true;
    //Object tools (place/erase) want the ring to show the placement point / erase radius. Line,
    //Path and the Scale Marker have no radius, so the big ring is meaningless → show a precise
    //crosshair at the exact point instead.
    var isPointTool = (B.ui.mode === 'objects' && (B.ui.toolId === 'line' || B.ui.toolId === 'path' || B.ui.toolId === 'scaleref'))
                   || (B.ui.mode === 'navmesh' && B.ui.toolId === 'spawn');
    //Dry Zone is a brush too — its footprint guide is the same truth-telling ring.
    var isWaterBrush = B.ui.mode === 'water' && (B.ui.toolId === 'dryZone' || B.ui.toolId === 'lakePaint');
    //…and so are the navmesh paints (spawn is a point drop — crosshair, no ring).
    var isNavBrush = B.ui.mode === 'navmesh' &&
      (B.ui.toolId === 'walkPaint' || B.ui.toolId === 'blockPaint' || B.ui.toolId === 'sinkPaint');
    //…and the Ambience bed paints, which are brushes in every sense but what they deposit.
    //Bucket is excluded: it has no radius, so a ring would be lying about its footprint.
    var isBedBrush = _isBedTool() && B.ui.toolId !== 'bedFill';
    var picking = _pickArmed();
    _setPickCursor(picking);
    B._cursor.visible = (_strokeActive() || _isObjectTool() || isWaterBrush || isNavBrush || isBedBrush) && !isPointTool && !picking;
    _updateCursorFill(worldX, worldZ, r);
    if(picking && B._cursorFill) B._cursorFill.visible = false;
    _updatePointMarker(worldX, worldZ, isPointTool);
    _updatePathOverlay();   //show stored vector paths while the Line/Path tool is active
    _updateRouteOverlay();  //…and the Paths chunk's routes while in paths mode
  }
  function _hideCursor(){ B._lastCursorW = null; if(B._cursor) B._cursor.visible = false; if(B._cursorFill) B._cursorFill.visible = false; if(B._pointMarker) B._pointMarker.visible = false; }

  //Clone-source marker — a small blue CROSSHAIR hugging the terrain at the
  //Shift-clicked source, marking the point Clone copies from. Two perpendicular
  //arms, each subdivided so it follows the surface. LineSegments draws each arm
  //as a run of point-pairs.
  var CROSS_SEG = 8;                              //points per arm
  var CROSS_VERTS = (CROSS_SEG - 1) * 2 * 2;      //pairs·2 verts · 2 arms
  function _ensureCloneMarker(){
    if(B._cloneMarker || !B.director || !B.director.parentObject3D || !window.THREE) return;
    var geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(CROSS_VERTS * 3), 3));
    var mat = new THREE.LineBasicMaterial({ color: 0x33aaff, transparent: true, opacity: 0.95, depthTest: false });
    B._cloneMarker = new THREE.LineSegments(geo, mat);
    B._cloneMarker.renderOrder = 1000;
    B._cloneMarker.frustumCulled = false;
    B._cloneMarker.visible = false;
    B.director.parentObject3D.add(B._cloneMarker);
  }
  function _updateCloneMarker(){
    _ensureCloneMarker(); if(!B._cloneMarker) return;
    var show = B.ui.toolId === 'stamp' && !!B._cloneSource;
    B._cloneMarker.visible = show;
    if(!show) return;
    var r = B.paramMap.radius(B.ui.toolValues || {});
    var L = Math.max(4, r * 0.5);                 //arm half-length
    var at = B._cloneLive || B._cloneSource;   //mid-drag the source travels with the brush
    var cx = at.x, cz = at.z;
    var arr = B._cloneMarker.geometry.attributes.position.array;
    var k = 0;
    function emitArm(alongX){
      var prevX, prevY, prevZ, first = true;
      for(var i = 0; i < CROSS_SEG; i++){
        var t = -L + (2 * L) * (i / (CROSS_SEG - 1));
        var x = alongX ? cx + t : cx;
        var z = alongX ? cz : cz + t;
        var y = B.director.getHeightAt(x, z) + 0.6;
        if(!first){
          arr[k++] = prevX; arr[k++] = prevY; arr[k++] = prevZ;
          arr[k++] = x;     arr[k++] = y;     arr[k++] = z;
        }
        prevX = x; prevY = y; prevZ = z; first = false;
      }
    }
    emitArm(true); emitArm(false);
    B._cloneMarker.geometry.attributes.position.needsUpdate = true;
  }

  //PIVOT CURSOR — where Rotate/Scale Selection turn and grow about when their Pivot option is
  //"Cursor" (else the selection's centre). Shift-click the ground with Rotate or Scale to drop
  //it there (that also switches Pivot to Cursor). Editor-session state: it outlives tool
  //switches so Rotate and Scale share it, and is never saved. Drawn as an amber ring + cross
  //(the gizmo's pivot colour) hugging the terrain.
  B._pivotCursor = null;      //{x, z} | null
  function _pivotIsCursor(){
    var pv = (B.ui.toolValues || {}).pivot;
    return pv === 'Cursor' || pv === '3D Cursor';   //'3D Cursor' = the old pill's stored value
  }
  //Place the shared pivot cursor and switch Pivot to Cursor. ONE cursor for every selection
  //world: terrain/paint selections and the instance ones (objects/sound/lights), which also
  //keep a height (`y`, optional — null rides the ground). Every way of setting a hotspot lands
  //here: Shift-click, dragging the gizmo's amber knob, the inspector's Pivot sliders and its
  //"Move hotspot" button. It used to be per-selection state that every commit re-centred, so a
  //hotspot lasted exactly one drag.
  B._setPivotCursor = function(x, z, y){
    B._pivotCursor = { x: x, z: z, y: (y != null && isFinite(y)) ? y : null };
    var tid = B.ui.toolId, tools = (tid === 'rotate' || tid === 'scale') ? [tid] : ['rotate', 'scale'];
    tools.forEach(function(t){ if(B.patchToolValues) B.patchToolValues(t, { pivot: 'Cursor' }); });
    //React's patch lands a frame later; the current tool's values must flip NOW for the gizmo.
    if(tools.indexOf(tid) >= 0) B.ui.toolValues = Object.assign({}, B.ui.toolValues, { pivot: 'Cursor' });
    _updatePivotMarker();
    if(B._updateObjGizmo) B._updateObjGizmo();
  };
  //Does the current instance-selection tool turn/grow about the cursor? Rotate does; Scale
  //only in Group mode (In place grows each object about its own centre — no pivot at all).
  function _selUsesCursor(){
    if(!B._pivotCursor || !_pivotIsCursor()) return false;
    var t = B.ui.toolId;
    return t === 'rotate' || (t === 'scale' && (B.ui.toolValues || {}).scaleMode === 'Group');
  }
  B._selUsesCursor = _selUsesCursor;
  var PIV_RING = 32, PIV_ARM = 4;
  function _ensurePivotMarker(){
    if(B._pivotMarker || !B.director || !B.director.parentObject3D || !window.THREE) return;
    var geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array((PIV_RING + 4 * PIV_ARM) * 2 * 3), 3));
    var mat = new THREE.LineBasicMaterial({ color: 0xffcc44, transparent: true, opacity: 0.95, depthTest: false });
    B._pivotMarker = new THREE.LineSegments(geo, mat);
    B._pivotMarker.renderOrder = 1000;
    B._pivotMarker.frustumCulled = false;
    B._pivotMarker.visible = false;
    B.director.parentObject3D.add(B._pivotMarker);
  }
  function _updatePivotMarker(){
    _ensurePivotMarker(); if(!B._pivotMarker) return;
    var t = B.ui.toolId;
    var pix = B.ui.mode === 'geom' || B.ui.mode === 'paint';
    var show = !!B._pivotCursor && (pix ? ((t === 'rotate' || t === 'scale') && _pivotIsCursor())
                                        : (!!(typeof SEL !== 'undefined' && SEL[B.ui.mode]) && _selUsesCursor()));
    B._pivotMarker.visible = show;
    if(!show) return;
    var cx = B._pivotCursor.x, cz = B._pivotCursor.z, R = 3, L = 6;
    var arr = B._pivotMarker.geometry.attributes.position.array, k = 0;
    function seg(x0, z0, x1, z1){
      arr[k++] = x0; arr[k++] = B.director.getHeightAt(x0, z0) + 0.6; arr[k++] = z0;
      arr[k++] = x1; arr[k++] = B.director.getHeightAt(x1, z1) + 0.6; arr[k++] = z1;
    }
    for(var i = 0; i < PIV_RING; i++){
      var a0 = i / PIV_RING * Math.PI * 2, a1 = (i + 1) / PIV_RING * Math.PI * 2;
      seg(cx + Math.cos(a0) * R, cz + Math.sin(a0) * R, cx + Math.cos(a1) * R, cz + Math.sin(a1) * R);
    }
    //Four arms from just outside the ring to L, each split so it follows the ground.
    for(var d = 0; d < 4; d++){
      var ux = [1, -1, 0, 0][d], uz = [0, 0, 1, -1][d];
      for(var j = 0; j < PIV_ARM; j++){
        var r0 = R * 0.5 + (L - R * 0.5) * j / PIV_ARM, r1 = R * 0.5 + (L - R * 0.5) * (j + 1) / PIV_ARM;
        seg(cx + ux * r0, cz + uz * r0, cx + ux * r1, cz + uz * r1);
      }
    }
    B._pivotMarker.geometry.attributes.position.needsUpdate = true;
  }
  B._updatePivotMarker = _updatePivotMarker;

  //Line/Path start marker — a small red diagonal X hugging the terrain at the cursor, so you see
  //the PRECISE point the run starts/continues from (the radius ring is meaningless for these
  //tools). Same subdivided-arm trick as the clone marker, rotated 45° so it reads as an "x".
  function _ensurePointMarker(){
    if(B._pointMarker || !B.director || !B.director.parentObject3D || !window.THREE) return;
    var geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(CROSS_VERTS * 3), 3));
    var mat = new THREE.LineBasicMaterial({ color: 0xff3b3b, transparent: true, opacity: 0.95, depthTest: false });
    B._pointMarker = new THREE.LineSegments(geo, mat);
    B._pointMarker.renderOrder = 1000;
    B._pointMarker.frustumCulled = false;
    B._pointMarker.visible = false;
    B.director.parentObject3D.add(B._pointMarker);
  }
  function _updatePointMarker(cx, cz, show){
    _ensurePointMarker(); if(!B._pointMarker) return;
    B._pointMarker.visible = !!show;
    if(!show) return;
    var L = 1.2;                                   //small fixed arm half-length (world m)
    var arr = B._pointMarker.geometry.attributes.position.array, k = 0;
    function emitArm(dx, dz){
      var prevX, prevY, prevZ, first = true;
      for(var i = 0; i < CROSS_SEG; i++){
        var t = -L + (2 * L) * (i / (CROSS_SEG - 1));
        var x = cx + dx * t, z = cz + dz * t;
        var y = B.director.getHeightAt(x, z) + 0.6;
        if(!first){ arr[k++] = prevX; arr[k++] = prevY; arr[k++] = prevZ; arr[k++] = x; arr[k++] = y; arr[k++] = z; }
        prevX = x; prevY = y; prevZ = z; first = false;
      }
    }
    var s = Math.SQRT1_2;
    emitArm(s, s); emitArm(s, -s);                 //two diagonals → X
    B._pointMarker.geometry.attributes.position.needsUpdate = true;
  }

  //Path overlay — draws the stored vector paths' control-point skeleton (straight connectors +
  //a small cross at each control point) hugging the terrain, shown while the Line/Path tool is
  //active so the editable vectors are visible. Read-only this session; the Selection toolset adds
  //drag hit-testing. Rebuilt only when the path set/shape changes (cheap signature compare).
  function _ensurePathOverlay(){
    if(B._pathOverlay || !B.director || !B.director.parentObject3D || !window.THREE) return;
    var mat = new THREE.LineBasicMaterial({ color: 0x33ddaa, transparent: true, opacity: 0.85, depthTest: false });
    B._pathOverlay = new THREE.LineSegments(new THREE.BufferGeometry(), mat);
    B._pathOverlay.renderOrder = 1000; B._pathOverlay.frustumCulled = false; B._pathOverlay.visible = false;
    B.director.parentObject3D.add(B._pathOverlay);
  }
  function _pathSig(paths){
    var s = '';
    for(var k in paths){ if(!paths.hasOwnProperty(k)) continue; var pts = paths[k].points || []; s += k + '#' + pts.length + ':';
      for(var i = 0; i < pts.length; i++) s += pts[i].x.toFixed(2) + ',' + (pts[i].y || 0).toFixed(2) + ',' + pts[i].z.toFixed(2) + '|'; }
    return s;
  }
  function _updatePathOverlay(){
    _ensurePathOverlay(); if(!B._pathOverlay) return;
    var show = B.ui.mode === 'objects' && (B.ui.toolId === 'line' || B.ui.toolId === 'path');
    B._pathOverlay.visible = show;
    if(!show){ B._pathSigCache = null; return; }
    var paths = B._objectPaths ? B._objectPaths() : {};
    var sig = _pathSig(paths);
    if(sig === B._pathSigCache) return;               //unchanged → keep current geometry
    B._pathSigCache = sig;
    var d = B.director, seg = [], SUB = 6, CX = 0.8;
    //A control point with an explicit (non-zero) y floats at that height; the default (y=0) hugs the
    //terrain, so a normal path reads on the surface. Connectors interpolate y when either end is lifted.
    function line(a, b){
      var lift = (a.y || b.y), ay = a.y || 0, by = b.y || 0, px, py, pz, first = true;
      for(var i = 0; i < SUB; i++){ var t = i / (SUB - 1), x = a.x + (b.x - a.x) * t, z = a.z + (b.z - a.z) * t;
        var y = lift ? (ay + (by - ay) * t) + 0.5 : d.getHeightAt(x, z) + 0.5;
        if(!first){ seg.push(px, py, pz, x, y, z); } px = x; py = y; pz = z; first = false; }
    }
    function cross(p){
      var cx = p.x, cz = p.z, fy = p.y ? (p.y + 0.6) : null;
      seg.push(cx - CX, fy != null ? fy : d.getHeightAt(cx - CX, cz) + 0.6, cz, cx + CX, fy != null ? fy : d.getHeightAt(cx + CX, cz) + 0.6, cz);
      seg.push(cx, fy != null ? fy : d.getHeightAt(cx, cz - CX) + 0.6, cz - CX, cx, fy != null ? fy : d.getHeightAt(cx, cz + CX) + 0.6, cz + CX);
    }
    for(var k in paths){ if(!paths.hasOwnProperty(k)) continue; var pts = paths[k].points || [];
      for(var i = 0; i < pts.length; i++){ cross(pts[i]); if(i < pts.length - 1) line(pts[i], pts[i + 1]); } }
    if(B._pathOverlay.geometry) B._pathOverlay.geometry.dispose();
    var geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(seg), 3));
    B._pathOverlay.geometry = geo;
  }

  //Route overlay (Paths mode) — each committed route's ROADBED centerline (the solved
  //grade-limited profile, so you see the surface the carve/meshes will actually follow)
  //plus a cross at every control point (the grabbable nodes). While drawing, the clicked
  //points ghost as straight ground-hugging connectors (B._routeGhostPoints[+cursor]); a
  //node drag previews the dragged route as connectors too (solve lands on release).
  function _ensureRouteOverlay(){
    if(B._routeOverlay || !B.director || !B.director.parentObject3D || !window.THREE) return;
    var mat = new THREE.LineBasicMaterial({ color: 0x66bbff, transparent: true, opacity: 0.9, depthTest: false });
    B._routeOverlay = new THREE.LineSegments(new THREE.BufferGeometry(), mat);
    B._routeOverlay.renderOrder = 1000; B._routeOverlay.frustumCulled = false; B._routeOverlay.visible = false;
    B.director.parentObject3D.add(B._routeOverlay);
    //Selected routes redraw their centerline through this second (amber) line set.
    var smat = new THREE.LineBasicMaterial({ color: 0xffcc44, transparent: true, opacity: 0.95, depthTest: false });
    B._routeSelLine = new THREE.LineSegments(new THREE.BufferGeometry(), smat);
    B._routeSelLine.renderOrder = 1001; B._routeSelLine.frustumCulled = false; B._routeSelLine.visible = false;
    B.director.parentObject3D.add(B._routeSelLine);
    //Node handles: one small sphere per control point (pickable — _pickRouteAt raycasts
    //this group). Shared geometry + two shared materials (normal / selected tint).
    B._routeNodeGeo = new THREE.SphereGeometry(0.9, 12, 10);
    B._routeNodeMatN = new THREE.MeshBasicMaterial({ color: 0x66bbff, transparent: true, opacity: 0.85, depthTest: false });
    B._routeNodeMatS = new THREE.MeshBasicMaterial({ color: 0xffcc44, transparent: true, opacity: 0.95, depthTest: false });
    //The ACTIVE node (single route selected + a node picked) pops white — it's the one
    //the inspector's Node section edits.
    B._routeNodeMatA = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 1, depthTest: false });
    var grp = new THREE.Group(); grp.renderOrder = 1002; grp.frustumCulled = false; grp.visible = false;
    B._routeNodeGroup = grp;
    B.director.parentObject3D.add(grp);
  }
  function _routeOverlaySig(defs){
    var s = _pathSig(defs);
    var gp = B._routeGhostPoints;
    if(gp){ for(var i = 0; i < gp.length; i++) s += 'g' + gp[i].x.toFixed(1) + ',' + gp[i].z.toFixed(1); }
    var gc = B._routeGhostCursor;
    if(gc) s += 'c' + gc.x.toFixed(1) + ',' + gc.z.toFixed(1);
    var dp = B._routeDragPreview;
    if(dp){ s += 'd' + dp.pathId; for(var j = 0; j < dp.points.length; j++) s += dp.points[j].x.toFixed(1) + ',' + dp.points[j].z.toFixed(1); }
    var xfp = B._routeXfPreview;
    if(xfp){ for(var k in xfp){ if(!xfp.hasOwnProperty(k)) continue; s += 'x' + k;
      for(var q = 0; q < xfp[k].length; q++) s += xfp[k][q].x.toFixed(1) + ',' + xfp[k][q].z.toFixed(1); } }
    s += ';sel:' + _routeSelIds().join(',');
    s += ';nd:' + ((B.routeSelection && B.routeSelection.nodeIndex != null) ? B.routeSelection.nodeIndex : '');
    return s;
  }
  function _updateRouteOverlay(){
    _ensureRouteOverlay(); if(!B._routeOverlay) return;
    var show = B.ui.mode === 'paths';
    B._routeOverlay.visible = show;
    if(B._routeNodeGroup) B._routeNodeGroup.visible = show;
    if(B._routeSelLine) B._routeSelLine.visible = false;
    if(!show){ B._routeSigCache = null; return; }
    var defs = B._routeDefs ? B._routeDefs() : {};
    var sig = _routeOverlaySig(defs);
    if(sig === B._routeSigCache){ if(B._routeSelLine) B._routeSelLine.visible = B._routeSelHasSegs || false; return; }
    B._routeSigCache = sig;
    var d = B.director, seg = [], selSeg = [];
    var selIds = (B.routeSelection && B.routeSelection.ids) || {};
    //Node spheres: rebuild the pickable handle set alongside the lines.
    var grp = B._routeNodeGroup;
    if(grp){ for(var c = grp.children.length - 1; c >= 0; c--) grp.remove(grp.children[c]); }
    var selNode = (B.routeSelection && B.routeSelection.nodeIndex != null && B.routeSelection.list.length === 1)
      ? { id: B.routeSelection.list[0], idx: B.routeSelection.nodeIndex } : null;
    function node(pathId, idx, x, z, selected, yOff){
      if(!grp) return;
      var act = selNode && selNode.id === pathId && selNode.idx === idx;
      var m = new THREE.Mesh(B._routeNodeGeo, act ? B._routeNodeMatA : selected ? B._routeNodeMatS : B._routeNodeMatN);
      //Offset nodes float their handle at the authored height so the rise/sink reads.
      m.position.set(x, d.getHeightAt(x, z) + 0.6 + (yOff || 0), z);
      m.renderOrder = 1002;
      m.userData = { pathId: pathId, nodeIndex: idx };
      grp.add(m);
    }
    function groundLine(out, a, b){
      var SUB = 6, px, py, pz, first = true;
      for(var i = 0; i < SUB; i++){ var t = i / (SUB - 1), x = a.x + (b.x - a.x) * t, z = a.z + (b.z - a.z) * t;
        var y = d.getHeightAt(x, z) + 0.5;
        if(!first){ out.push(px, py, pz, x, y, z); } px = x; py = y; pz = z; first = false; }
    }
    var dp = B._routeDragPreview, xfp = B._routeXfPreview;
    for(var k in defs){
      if(!defs.hasOwnProperty(k)) continue;
      var def = defs[k], pts = def.points || [], i;
      var selected = !!selIds[k];
      var out = selected ? selSeg : seg;
      //A route mid-gesture (node drag / selection transform) ghosts as straight ground
      //connectors through its LIVE points — the real solve lands on release.
      var live = (dp && dp.pathId === k) ? dp.points : (xfp && xfp[k]) ? xfp[k] : null;
      if(live){
        for(i = 0; i < live.length; i++){ node(k, i, live[i].x, live[i].z, selected, live[i].y); if(i < live.length - 1) groundLine(out, live[i], live[i + 1]); }
        continue;
      }
      for(i = 0; i < pts.length; i++) node(k, i, pts[i].x, pts[i].z, selected, pts[i].y);
      var e = B._ensureRouteSolve ? B._ensureRouteSolve(def) : null;
      if(e && e.solve){
        var sv = e.solve, step = Math.max(1, Math.ceil(sv.n / 400));
        for(i = step; i < sv.n; i += step){
          var i0 = i - step;
          out.push(sv.x[i0], sv.y[i0] + 0.4, sv.z[i0], sv.x[i], sv.y[i] + 0.4, sv.z[i]);
        }
        out.push(sv.x[sv.n - (sv.n - 1) % step - 1], sv.y[sv.n - (sv.n - 1) % step - 1] + 0.4, sv.z[sv.n - (sv.n - 1) % step - 1],
                 sv.x[sv.n - 1], sv.y[sv.n - 1] + 0.4, sv.z[sv.n - 1]);
      } else {
        for(i = 0; i < pts.length - 1; i++) groundLine(out, pts[i], pts[i + 1]);
      }
    }
    //In-progress drawing ghost: clicked points (+ live cursor) as ground connectors.
    var gp = B._routeGhostPoints;
    if(gp && gp.length){
      var run = gp.slice();
      if(B._routeGhostCursor) run.push(B._routeGhostCursor);
      for(var g = 0; g < run.length; g++){ node(null, g, run[g].x, run[g].z, false); if(g < run.length - 1) groundLine(seg, run[g], run[g + 1]); }
    }
    if(B._routeOverlay.geometry) B._routeOverlay.geometry.dispose();
    var geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(seg), 3));
    B._routeOverlay.geometry = geo;
    if(B._routeSelLine){
      if(B._routeSelLine.geometry) B._routeSelLine.geometry.dispose();
      var sgeo = new THREE.BufferGeometry();
      sgeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(selSeg), 3));
      B._routeSelLine.geometry = sgeo;
      B._routeSelHasSegs = selSeg.length > 0;
      B._routeSelLine.visible = B._routeSelHasSegs;
    }
  }
  B._updateRouteOverlay = _updateRouteOverlay;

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
  //drag can't express. Every transform files a non-destructive 'xform' op (B._fileObjectTransform).
  var OBJ_SELECT_TOOLS = { select: 1, marquee: 1, move: 1, rotate: 1, scale: 1, duplicate: 1 };
  function _isObjSelectTool(){ return B.ui.mode === 'objects' && !!OBJ_SELECT_TOOLS[B.ui.toolId]; }

  // { ids:[...], pivot:{x,z} } or null — editor-session state (not saved to layers.json).
  B.objSelection = B.objSelection || null;
  B._objSelectionIds = function(){ return (B.objSelection && B.objSelection.ids) || []; };
  B._clearObjSelection = function(){ B.objSelection = null; _updateObjSelOverlay(); _updateSelGizmo(); if(B.onChange) B.onChange(); };

  //Pivot defaults to the centroid of the current selection (the gizmo's pivot handle moves it).
  function _recenterObjPivot(){
    if(!B.objSelection || !B.objSelection.ids.length){ if(B.objSelection) B.objSelection.pivot = null; return; }
    var insts = B._objectInstancesByIds(B.objSelection.ids), sx = 0, sz = 0, sy = 0, n = 0;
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
  //path-owned instances — those are edited via their path, not selected individually.
  function _pickObjectId(n, hit){
    var rc = _objRay(n);
    var pick = (rc && B.director && B.director._objectInstancer && B.director._objectInstancer.pickInstance)
      ? B.director._objectInstancer.pickInstance(rc) : null;
    if(pick && pick.instance && !pick.instance.pathId){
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
    var ids = B._objSelectionIds(); if(!ids.length) return false;
    var insts = B._objectInstancesByIds ? B._objectInstancesByIds(ids) : [];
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
    _updateObjSelOverlay(); _updateSelGizmo();
    if(B.onChange) B.onChange();
  }
  B._setObjSelection = _setObjSelection;

  //"Move hotspot" mode: arm from the inspector button, then the next viewport click drops the
  //rotation/scale pivot there WITHOUT changing the selection or active tool. Auto-disarms.
  B._objPivotArmed = false;
  B._armObjPivotMove = function(){ B._objPivotArmed = !B._objPivotArmed; if(B.onChange) B.onChange(); };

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
  function _cloneSelection(sel){ return sel ? JSON.parse(JSON.stringify(sel)) : null; }
  function _cloneInst(src){ var c = {}; for(var k in src) if(src.hasOwnProperty(k)) c[k] = src[k]; delete c.pathId; return c; }

  B._copySelection = function(){
    //Objects.
    if(B.ui.mode === 'objects' && B.objSelection && B.objSelection.ids && B.objSelection.ids.length){
      var insts = B._objectInstancesByIds(B.objSelection.ids);
      if(!insts.length) return false;
      var cx = 0, cz = 0, i, copies = [];
      for(i = 0; i < insts.length; i++){ cx += insts[i].x; cz += insts[i].z; }
      cx /= insts.length; cz /= insts.length;
      for(i = 0; i < insts.length; i++) copies.push(_cloneInst(insts[i]));
      B._clipboard = { kind: 'objects', cx: cx, cz: cz, instances: copies };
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

  B._cutSelection = function(){
    if(!B._copySelection()) return false;
    var clip = B._clipboard;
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

  B._pasteClipboard = function(tx, tz){
    var clip = B._clipboard; if(!clip) return false;
    if((tx == null || tz == null) && B._hoverWorld){ tx = B._hoverWorld.x; tz = B._hoverWorld.z; }
    if(clip.kind === 'objects'){
      if(B.ui.mode !== 'objects') return false;
      var dx = (tx == null) ? 4 : (tx - clip.cx), dz = (tz == null) ? 4 : (tz - clip.cz);
      var clones = [], newIds = [], i;
      for(i = 0; i < clip.instances.length; i++){
        var c = _cloneInst(clip.instances[i]);
        c.id = 'inst-' + (B._instSeq = (B._instSeq || 0) + 1) + '-' + ((Math.random() * 1e6) | 0);
        c.x += dx; c.z += dz;
        clones.push(c); newIds.push(c.id);
      }
      if(B._placeObjects) B._placeObjects(clones, 'paste');
      if(B._setObjSelection) B._setObjSelection(newIds, null);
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
    if(c.kind === 'objects') return B.ui.mode === 'objects';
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
    var insts = B._objectInstancesByIds(ids), seg = [], d = B.director, R = 1.3, SEG = 22, LIFT = 0.35, i, s;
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

  //--- the transform gizmo (full handle set) -----------------------------------
  //Three translate arrows + three translate plane quads + three rotate arcs + a uniform
  //scale cage + the movable pivot knob. Which subset is live depends on the active tool and
  //what the current provider can actually express (see _updateSelGizmo).
  //
  //PROVENANCE: the drag maths (camera-facing axis plane, plane basis, signed angle in a
  //plane) and the screen-space sizing are ports of three-pivot-controls
  //(https://github.com/bbdaii/three-pivot-controls, MIT) src/utils/{drag,basis,screenScale}.ts.
  //
  //WHY A PORT AND NOT THE DEPENDENCY: that library drives Object3D.position/quaternion/scale
  //directly. Our instances are records in a layer op-log rendered through ObjectInstancer —
  //there is no per-instance Object3D to attach() to, selection is a SET of ids across four
  //provider worlds, and every gesture has to come out as an ObjectCompositor.applyXform delta
  //so it stays undoable and replayable. Snapping, ground-relative Y (yMode) and the draggable
  //pivot have no equivalent there either. The handles below emit SEL payloads instead.

  //X/Y/Z keep the axis colours the rest of the editor uses (the AxisGizmo widget, the
  //Transform inspector), so a red handle means the same thing everywhere.
  var GZ_COL = { x: 0xff5b5b, y: 0x57d860, z: 0x5b8cff, uni: 0xc9a6ff, pivot: 0xffcc44 };
  var GZ_HILITE = 0xffd400;
  //Handle dimensions are GIZMO-LOCAL. The group is rescaled every frame to hold a constant
  //apparent size (_tickGizmoScale), so these read as screen fractions, not metres.
  var GZ_LEN = 6, GZ_SHAFT = 0.12, GZ_GRAB = 0.95, GZ_PLANE = 1.7, GZ_PLANE_OFF = 2.2;
  var GZ_AXES = ['x', 'y', 'z'];
  //World basis vectors, built lazily (THREE isn't loaded when this file evaluates). Read
  //through _gzU so a drag that starts before the gizmo mesh exists still gets them.
  var GZ_UNIT = null;
  function _gzU(a){
    if(!GZ_UNIT) GZ_UNIT = { x: new THREE.Vector3(1, 0, 0), y: new THREE.Vector3(0, 1, 0), z: new THREE.Vector3(0, 0, 1) };
    return GZ_UNIT[a];
  }

  //Every handle is { id, kind, axis, root, mats[], base[] } — `root` is what the raycast
  //targets, `mats`/`base` drive the hover highlight and its restore.
  function _gzHandle(id, kind, axis, root, mats){
    var base = [];
    for(var i = 0; i < mats.length; i++) base.push({ color: mats[i].color.getHex(), opacity: mats[i].opacity });
    root.userData.gz = { id: id, kind: kind, axis: axis };
    //q0 is the handle's orientation in the GIZMO's own space (which axis it points down).
    //_gzOrientHandles re-applies the selection frame on top of it each frame, so a handle is
    //always drawn along the direction its drag actually acts in.
    return { id: id, kind: kind, axis: axis, root: root, mats: mats, base: base,
             q0: root.quaternion.clone() };
  }
  function _gzMat(color, opacity){
    return new THREE.MeshBasicMaterial({ color: color, depthTest: false, depthWrite: false,
      transparent: true, opacity: (opacity != null ? opacity : 0.95), side: THREE.DoubleSide });
  }
  //Invisible fat grab proxy. The thin shafts/arcs alone force a pixel-perfect click, which is
  //most of what "the gizmo is fiddly" ever means. colorWrite off = pickable but unrendered.
  function _gzHitMat(){
    return new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false, depthTest: false, side: THREE.DoubleSide });
  }
  //Point a handle group's local +Y down the named world axis.
  function _gzOrient(grp, axis){
    if(axis === 'x') grp.rotation.z = -Math.PI / 2;
    else if(axis === 'z') grp.rotation.x = Math.PI / 2;
  }

  function _ensureObjGizmo(){
    if(B._objGizmo || !B.director || !B.director.parentObject3D || !window.THREE) return;
    var grp = new THREE.Group(); grp.renderOrder = 1003; grp.frustumCulled = false; grp.visible = false;
    var handles = {}, a, i;

    //--- translate arrows: shaft + cone cap + fat grab cylinder over the outer half.
    for(i = 0; i < 3; i++){
      a = GZ_AXES[i];
      var tg = new THREE.Group(); _gzOrient(tg, a);
      var tm = _gzMat(GZ_COL[a]);
      var shaft = new THREE.Mesh(new THREE.CylinderGeometry(GZ_SHAFT, GZ_SHAFT, GZ_LEN, 8), tm);
      shaft.position.y = GZ_LEN / 2; shaft.renderOrder = 1004;
      var cap = new THREE.Mesh(new THREE.ConeGeometry(0.5, 1.2, 12), tm);
      cap.position.y = GZ_LEN + 0.4; cap.renderOrder = 1004;
      //Kept clear of the pivot knob at the base so it never steals the knob's grab.
      var tgrab = new THREE.Mesh(new THREE.CylinderGeometry(GZ_GRAB, GZ_GRAB, GZ_LEN * 0.77, 8), _gzHitMat());
      tgrab.position.y = GZ_LEN * 0.83;
      tg.add(shaft); tg.add(cap); tg.add(tgrab);
      grp.add(tg);
      handles['t' + a] = _gzHandle('t' + a, 'translate', a, tg, [tm]);
    }

    //--- translate plane quads. Named for the PAIR they move in; each sits in the positive
    //quadrant of its two axes and is tinted by the axis it is normal to.
    var PLANES = [{ id: 'pxz', axis: 'xz', normal: 'y' }, { id: 'pxy', axis: 'xy', normal: 'z' }, { id: 'pyz', axis: 'yz', normal: 'x' }];
    for(i = 0; i < PLANES.length; i++){
      var pd = PLANES[i];
      var pm = _gzMat(GZ_COL[pd.normal], 0.35);
      var quad = new THREE.Mesh(new THREE.PlaneGeometry(GZ_PLANE, GZ_PLANE), pm);
      quad.renderOrder = 1004;
      //PlaneGeometry lies in XY facing +Z; turn it to face its normal axis.
      if(pd.normal === 'y') quad.rotation.x = -Math.PI / 2;
      else if(pd.normal === 'x') quad.rotation.y = Math.PI / 2;
      var pg = new THREE.Group(); pg.add(quad);
      pg.position.set(pd.axis.indexOf('x') >= 0 ? GZ_PLANE_OFF : 0,
                      pd.axis.indexOf('y') >= 0 ? GZ_PLANE_OFF : 0,
                      pd.axis.indexOf('z') >= 0 ? GZ_PLANE_OFF : 0);
      grp.add(pg);
      handles[pd.id] = _gzHandle(pd.id, 'plane', pd.axis, pg, [pm]);
    }

    //--- rotate arcs. HALF rings, not full circles, and re-aimed at the camera every frame
    //(_gzOrientRings). Full circles were the first cut and they read as a tangle: with depth
    //testing off you see each ring's far half, three of them cross, and at a wide lens the
    //off-centre projective skew makes them look like they've slid off the pivot. A half arc
    //facing the viewer has none of those problems and is what TransformControls draws.
    //
    //The arc spans local u = 0..π in its own XY plane, so its MIDPOINT is local +Y and its
    //normal is local +Z. _gzOrientRings puts +Z on the world axis and +Y toward the eye.
    var ARC_R = GZ_LEN * 1.0;   //one radius for all three — the halves no longer fight
    for(i = 0; i < 3; i++){
      a = GZ_AXES[i];
      var rg = new THREE.Group();
      var rm = _gzMat(GZ_COL[a]);
      var ring = new THREE.Mesh(new THREE.TorusGeometry(ARC_R, GZ_SHAFT, 6, 48, Math.PI), rm);
      ring.renderOrder = 1004;
      var rgrab = new THREE.Mesh(new THREE.TorusGeometry(ARC_R, GZ_GRAB * 0.6, 4, 24, Math.PI), _gzHitMat());
      rg.add(ring); rg.add(rgrab);
      rg.userData.gzAxis = a;   //read by _gzOrientRings
      grp.add(rg);
      handles['r' + a] = _gzHandle('r' + a, 'rotate', a, rg, [rm]);
    }

    //--- scale: three PER-AXIS stalks + a uniform centre box.
    //This started as one uniform cage because an instance carried a single scalar `scale`.
    //It now carries an optional `scaleXYZ` multiplier too (ObjectCompositor.applyXform,
    //ObjectLibrary.scaleAxesOf), so each stalk drives its own axis for real and the centre
    //box drives all three together. Axis-coloured, because they ARE axes now.
    for(i = 0; i < 3; i++){
      a = GZ_AXES[i];
      var stalk = new THREE.Group(); _gzOrient(stalk, a);
      var sm = _gzMat(GZ_COL[a]);
      var sbar = new THREE.Mesh(new THREE.CylinderGeometry(GZ_SHAFT * 0.8, GZ_SHAFT * 0.8, GZ_LEN * 0.62, 6), sm);
      sbar.position.y = GZ_LEN * 0.31; sbar.renderOrder = 1004;
      var box = new THREE.Mesh(new THREE.BoxGeometry(0.8, 0.8, 0.8), sm);
      box.position.y = GZ_LEN * 0.62; box.renderOrder = 1004;
      var sgrab = new THREE.Mesh(new THREE.CylinderGeometry(GZ_GRAB * 0.8, GZ_GRAB * 0.8, GZ_LEN * 0.45, 6), _gzHitMat());
      sgrab.position.y = GZ_LEN * 0.46;
      stalk.add(sbar); stalk.add(box); stalk.add(sgrab);
      grp.add(stalk);
      handles['s' + a] = _gzHandle('s' + a, 'scale', a, stalk, [sm]);
    }
    //Uniform: the familiar "grab the middle and grow the whole thing" box. It normally sits at
    //the centre, but in Group mode the pivot knob is there too and its grab volume would sit
    //INSIDE this one — the box would win every ray and the knob would be unclickable. So the
    //box steps off onto the diagonal whenever the knob is showing (see _updateSelGizmo).
    var um = _gzMat(GZ_COL.uni);
    var ubox = new THREE.Mesh(new THREE.BoxGeometry(1.15, 1.15, 1.15), um); ubox.renderOrder = 1004;
    var ugrab = new THREE.Mesh(new THREE.BoxGeometry(1.9, 1.9, 1.9), _gzHitMat());
    var ug = new THREE.Group(); ug.add(ubox); ug.add(ugrab);
    grp.add(ug);
    handles.su = _gzHandle('su', 'scale', 'uniform', ug, [um]);

    //--- the movable pivot knob (unchanged behaviour: drag it to re-seat the rotate/scale centre).
    var pmat = _gzMat(GZ_COL.pivot);
    var knob = new THREE.Mesh(new THREE.SphereGeometry(0.6, 12, 10), pmat); knob.renderOrder = 1004;
    var kg = new THREE.Group(); kg.add(knob); grp.add(kg);
    handles.pivot = _gzHandle('pivot', 'pivot', null, kg, [pmat]);

    grp._handles = handles;
    B._objGizmo = grp;
    B.director.parentObject3D.add(grp);
  }

  //Hover highlight. Restores from the handle's own recorded base colour/opacity rather than a
  //constant, so the plane quads keep their 0.35 tint instead of snapping to opaque.
  var _gzHover = null;
  function _gzSetHover(h){
    if(_gzHover === h) return;
    var m, i;
    if(_gzHover){
      for(i = 0; i < _gzHover.mats.length; i++){
        m = _gzHover.mats[i]; m.color.setHex(_gzHover.base[i].color); m.opacity = _gzHover.base[i].opacity;
      }
    }
    _gzHover = h;
    if(h){ for(i = 0; i < h.mats.length; i++){ m = h.mats[i]; m.color.setHex(GZ_HILITE); m.opacity = 1; } }
    //NB: the pointer handlers' own canvas() helper is scoped to _attachPointer and isn't
    //reachable from here — go through the scene element, which is a B-level handle.
    var c = B._scene && (B._scene.canvas || B._scene.querySelector('canvas'));
    if(c) c.style.cursor = h ? 'pointer' : '';
  }
  B._gzClearHover = function(){ _gzSetHover(null); };

  //Which handles the current tool + provider can actually drive. Returns the id set to show.
  function _gzVisibleSet(prov){
    var tool = B.ui.toolId, tv = B.ui.toolValues || {}, out = {};
    var vert = prov.verticalOK();                       //can this selection move in Y at all?
    var ax = tv.axis || 'Free';                         //Move tool's axis lock
    if(tool === 'move' || tool === 'duplicate'){
      //An axis lock means the user has already committed to one direction — show that arrow
      //alone rather than offering handles the lock would silently override.
      if(ax === 'X'){ out.tx = 1; }
      else if(ax === 'Z'){ out.tz = 1; }
      else if(ax === 'Y'){ if(vert) out.ty = 1; }
      else {
        out.tx = 1; out.tz = 1; out.pxz = 1;
        //Y arrow and the two VERTICAL plane quads only where dy means something: objects need
        //an Absolute-Y instance in the selection (relative ones are ground-glued), routes never.
        if(vert){ out.ty = 1; out.pxy = 1; out.pyz = 1; }
      }
    } else if(tool === 'rotate'){
      out.ry = 1;                                       //yaw — every provider understands dAngle
      //X/Z arcs drive whichever fields this world uses for its other two axes (an object's
      //tiltX/tiltZ, a light's aimPitch/roll). Providers that name no rotKeys still get the
      //object default, which applyXform handles for emitters too.
      out.rx = 1; out.rz = 1;
      out.pivot = 1;
    } else if(tool === 'scale' && prov.hasScale){
      //Per-axis stalks + the uniform centre box. Per-axis needs a real scaleXYZ on the record,
      //which only objects have — sound/lighting scale means "resize the emitter/light's natural
      //size", a single number, so those providers get the uniform box alone.
      if(prov.kind === 'objects'){ out.sx = 1; out.sy = 1; out.sz = 1; }
      out.su = 1;
      //The pivot knob only earns its place in GROUP mode. In-place scale (the default) grows
      //each object about its own centre and ignores the pivot entirely, so a draggable hotspot
      //there is noise — and it would sit inside the uniform box and fight it for the click.
      if(tv.scaleMode === 'Group') out.pivot = 1;
    }
    return out;
  }

  //Provider-aware: the SAME gizmo group serves whichever selection world (objects/sound/
  //lighting/paths) the current mode maps to via SEL (see the provider table further down).
  //Point the selection's pivot at the cursor while Pivot = Cursor applies, and back at the
  //selection's centre the moment it stops applying (Center picked, tool switched, In place).
  function _selSyncPivot(prov){
    if(!prov || !prov.active()) return;
    if(_selUsesCursor()){
      var c = B._pivotCursor;
      prov.setPivot({ x: c.x, z: c.z, y: (c.y != null) ? c.y : B.director.getHeightAt(c.x, c.z) });
      prov._onCursor = true;
    } else if(prov._onCursor){ prov._onCursor = false; prov.recenter(); }
  }
  function _updateSelGizmo(){
    _ensureObjGizmo(); if(!B._objGizmo) return;
    var prov = SEL[B.ui.mode];
    _selSyncPivot(prov);
    var pivot = (prov && prov.active()) ? prov.pivot() : null;
    var live = !!(pivot && prov.tools[B.ui.toolId] && B.ui.toolId !== 'select' && B.ui.toolId !== 'marquee');
    if(!live){ B._objGizmo.visible = false; _gzSetHover(null); return; }
    var show = _gzVisibleSet(prov), any = false, hs = B._objGizmo._handles, id;
    for(id in hs){
      if(!hs.hasOwnProperty(id)) continue;
      var on = !!show[id];
      hs[id].root.visible = on;
      if(on) any = true;
    }
    B._objGizmo.visible = any;
    if(!any){ _gzSetHover(null); return; }
    if(_gzHover && !show[_gzHover.id]) _gzSetHover(null);   //hidden out from under the cursor
    //Step the uniform scale box off the centre when the pivot knob is sharing it (Group mode).
    if(hs.su && hs.su.root.visible){
      var uOff = show.pivot ? GZ_LEN * 0.26 : 0;
      hs.su.root.position.set(uOff, uOff, uOff);
    }
    var gy = (pivot.y != null) ? pivot.y : B.director.getHeightAt(pivot.x, pivot.z);
    B._objGizmo.position.set(pivot.x, gy, pivot.z);
    _tickGizmoScale(); _gzOrientHandles(); _gzOrientRings();
  }
  B._updateObjGizmo = _updateSelGizmo;   //legacy name (leftrail inspector, setMode/setTool hooks)

  //Constant apparent size. Port of three-pivot-controls' computeScreenSpaceScale. Without this
  //the handles are built at a fixed 6 metres: a speck when you pull back to look at a valley,
  //and swallowing the screen the moment you lean in to place something.
  //How long a translate arrow should look, as a fraction of the viewport's HALF-height. The
  //1.9 below is the library's constant, and it's what makes the perspective and ortho branches
  //land at roughly the same apparent size.
  //
  //SIZE: 0.15, not the 0.3 this shipped with. At the editor's default 14mm lens (≈81° vertical
  //FOV) a gizmo spanning a third of the frame goes visibly wrong the moment it sits off-centre:
  //a big circle projected off-axis through a wide lens becomes a skewed ellipse whose apparent
  //centre drifts away from the pivot, so the rotate rings read as "slid to the wrong position"
  //even though they are exactly on the world axes. Keeping the gizmo small keeps it near the
  //paraxial region where a circle still looks like a circle.
  var GZ_SCREEN = 0.15;
  var _gzCamV = null;
  function _tickGizmoScale(){
    var g = B._objGizmo; if(!g || !g.visible || !B.director) return;
    var cam = B.director.camera; if(!cam) return;
    var s;
    if(cam.isPerspectiveCamera){
      if(!_gzCamV) _gzCamV = new THREE.Vector3();
      cam.getWorldPosition(_gzCamV);
      //min(..., 7) caps the blow-up when the camera sits almost on top of the pivot.
      s = _gzCamV.distanceTo(g.position) * Math.min(1.9 * Math.tan((Math.PI * cam.fov) / 360) / (cam.zoom || 1), 7);
    } else if(cam.isOrthographicCamera){
      s = (cam.top - cam.bottom) / (cam.zoom || 1);
    } else {
      s = 1;
    }
    g.scale.setScalar(Math.max(1e-4, s * GZ_SCREEN / (1.9 * GZ_LEN)));
  }
  //Aim each rotate arc's visible half at the camera. The arc geometry spans local u = 0..π in
  //its own XY plane, so local +Z is its normal and local +Y is the midpoint of the half that
  //exists. Put +Z on the world axis (that's what makes the ring mean "rotation about A") and
  //+Y on the eye direction flattened into the ring's plane (that's what keeps the drawn half
  //facing the viewer). Returns the basis so it can be checked without a scene — see
  //tests/test-gizmo/check-drag-math.js.
  function _gzRingBasis(axis, eye, out){
    var n = _gzAxisDir(axis, 'rotate');
    //Eye direction with the axis component removed = the in-plane direction to face.
    var y = eye.clone().addScaledVector(n, -eye.dot(n));
    if(y.lengthSq() < _gzEPS){
      //Sighting straight down the axis: the ring is edge-on and any half will do, so fall back
      //to a stable perpendicular rather than normalizing a zero vector into NaN.
      y = _gzBasis(n)[0].clone();
    }
    y.normalize();
    var x = new THREE.Vector3().crossVectors(y, n);   //right-handed: x = y × z
    return (out || new THREE.Matrix4()).makeBasis(x, y, n);
  }
  var _gzRingM = null;
  function _gzOrientRings(){
    var g = B._objGizmo; if(!g || !g.visible || !B.director || !B.director.camera) return;
    var hs = g._handles, id, h;
    if(!_gzRingM) _gzRingM = new THREE.Matrix4();
    var eye = null;
    for(id in hs){
      if(!hs.hasOwnProperty(id)) continue;
      h = hs[id];
      if(h.kind !== 'rotate' || !h.root.visible) continue;
      if(!eye) eye = _gzEyeDir(g.position);
      h.root.quaternion.setFromRotationMatrix(_gzRingBasis(h.axis, eye, _gzRingM));
    }
  }
  //Re-seat the non-rotate handles into the frame their drag actually acts in — the whole point
  //of the fix: a scale stalk drawn on world X while the stretch happens on the object's local X
  //stretches a yawed object in a visibly different direction than the arrow points. (The rotate
  //arcs are exempt: _gzOrientRings already writes their full orientation, frame included.)
  var _gzHQ = null;
  function _gzOrientHandles(){
    var g = B._objGizmo; if(!g || !g.visible) return;
    var hs = g._handles, id, h;
    if(!_gzHQ) _gzHQ = new THREE.Quaternion();
    //Resolve each frame at most once per frame rather than per handle.
    var qScale, qMove, got = 0;
    for(id in hs){
      if(!hs.hasOwnProperty(id)) continue;
      h = hs[id];
      if(h.kind === 'rotate' || h.kind === 'pivot' || !h.root.visible) continue;
      var q = null;
      if(h.kind === 'scale'){
        if(!(got & 1)){ qScale = _gzFrameQuat(false); got |= 1; }
        q = qScale;
      } else if(_gzMoveIsLocal()){
        if(!(got & 2)){ qMove = _gzFrameQuat(false); got |= 2; }
        q = qMove;
      }
      h.root.quaternion.copy(h.q0);
      if(q) h.root.quaternion.premultiply(q);   //frame ∘ base
    }
  }
  //Rescale + re-aim every frame — the gizmo has to track the camera, and the camera moves
  //without any of the discrete events (_updateSelGizmo) that place it.
  if(window.AFRAME && !AFRAME.components['aland-gizmo-scale']){
    AFRAME.registerComponent('aland-gizmo-scale', { tick: function(){ _tickGizmoScale(); _gzOrientHandles(); _gzOrientRings(); } });
  }

  //Live value readout that follows the pointer through a drag ("X: 12.40", "45.0°", "1.35×").
  //Ported from three-pivot-controls' DragAnnotation. textContent only, never innerHTML.
  var _gzNote = null;
  function _gzNoteEl(){
    if(_gzNote) return _gzNote;
    _gzNote = document.createElement('div');
    _gzNote.className = 'aland-gizmo-note';
    document.body.appendChild(_gzNote);
    return _gzNote;
  }
  function _gzNoteShow(text, e){
    var el = _gzNoteEl();
    el.textContent = text;
    el.style.left = e.clientX + 'px'; el.style.top = e.clientY + 'px';
    el.style.display = 'block';
  }
  function _gzNoteHide(){ if(_gzNote) _gzNote.style.display = 'none'; }
  B._gzNoteHide = _gzNoteHide;

  //Camera ray from NDC (reused for gizmo handle picking + the axis/plane drags).
  var _objRC = null, _objNDCv = null;
  function _objRay(n){
    if(!window.THREE || !B.director || !B.director.camera) return null;
    if(!_objRC){ _objRC = new THREE.Raycaster(); _objNDCv = new THREE.Vector2(); }
    _objNDCv.set(n.x, n.y); _objRC.setFromCamera(_objNDCv, B.director.camera);
    return _objRC;
  }
  //The handle descriptor under the pointer, or null. Only VISIBLE handles are grabbable.
  function _objGizmoPick(n){
    if(!B._objGizmo || !B._objGizmo.visible) return null;
    var rc = _objRay(n); if(!rc) return null;
    var hs = B._objGizmo._handles, targets = [], id;
    for(id in hs){ if(hs.hasOwnProperty(id) && hs[id].root.visible) targets.push(hs[id].root); }
    if(!targets.length) return null;
    var hits = rc.intersectObjects(targets, true);
    if(!hits.length) return null;
    //Walk up to the group that carries the descriptor (the hit is a shaft/cap/grab child).
    var o = hits[0].object;
    while(o && !(o.userData && o.userData.gz)) o = o.parent;
    return (o && hs[o.userData.gz.id]) ? hs[o.userData.gz.id] : null;
  }
  B._gzHoverAt = function(n){ _gzSetHover(_objGizmoPick(n)); };

  //--- handle frames: which axes a handle is actually drawn on ---------------------
  //A handle must point down the direction its field really acts in, or the drag does something
  //other than what the arrow promises. The three handle families do NOT share one answer,
  //because they sit at different points in the instance matrix M = T · R · S:
  //
  //  SCALE   applied BEFORE rotation, so it acts on the object's FULL local frame
  //          (align·yaw·tilt). Always local — a world-axis non-uniform scale of a rotated
  //          object is a SHEAR, which T·R·S simply cannot represent, so there is no honest
  //          "World" option to offer here. (Unity's scale tool is local-only for this reason.)
  //  ROTATE  each arc belongs on the axis its FIELD turns about:
  //            · Y is `rotationY`, a WORLD yaw — always world, whatever the Space setting.
  //            · X/Z are `tiltX`/`tiltZ`, which the instancer composes inside the align·yaw
  //              frame when tiltSpace is 'object' (the default) and in world axes when it is
  //              'world'. So the arcs follow the object's OWN declared tilt space — the
  //              Transform inspector's existing Space control — rather than a second toggle
  //              that could contradict it.
  //  MOVE    dx/dy/dz are world deltas, so either frame is expressible. This is the one that
  //          gets the Local/World tool option.
  //
  //A multi-selection has no single local frame, so every family falls back to world.
  function _gzMoveIsLocal(){ return ((B.ui.toolValues || {}).space === 'Local'); }
  //The selection's frame, or null for world. `withoutTilt` asks for align·yaw (see
  //ObjectInstancer.instanceQuat).
  function _gzFrameQuat(withoutTilt){
    var prov = SEL[B.ui.mode];
    return (prov && prov.frameQuat) ? prov.frameQuat(withoutTilt) : null;
  }
  //Frame for a rotate arc about `axis`, or null for world.
  function _gzRotFrame(axis){
    if(axis === 'y') return null;                     //rotationY is a world yaw, always
    var prov = SEL[B.ui.mode];
    if(!prov || !prov.tiltSpace || prov.tiltSpace() === 'world') return null;
    return _gzFrameQuat(true);                        //tilt lives in align·yaw
  }

  //--- drag-plane maths (ports of three-pivot-controls src/utils/{drag,basis}.ts) ------------
  var _gzEPS = 1e-6;
  //Unit WORLD direction of a gizmo axis, resolved in whichever frame that handle belongs to.
  //`kind` selects the rule above ('scale' | 'rotate' | anything else = move).
  function _gzAxisDir(axis, kind){
    var v = _gzU(axis).clone(), q = null;
    if(kind === 'scale') q = _gzFrameQuat(false);
    else if(kind === 'rotate') q = _gzRotFrame(axis);
    else if(_gzMoveIsLocal()) q = _gzFrameQuat(false);
    if(q) v.applyQuaternion(q);
    return v;
  }
  //Direction from the pivot toward the eye (ortho cameras have no position worth using).
  function _gzEyeDir(at){
    var cam = B.director.camera, v = new THREE.Vector3();
    if(cam.isPerspectiveCamera){ cam.getWorldPosition(v); return v.sub(at).normalize(); }
    cam.getWorldDirection(v); return v.negate();
  }
  //The plane that CONTAINS `axisDir` and faces the camera as squarely as it can — the standard
  //trick for turning a one-axis drag into a ray/plane hit. Degenerates when you sight straight
  //down the axis; falls back to a plane perpendicular to the eye so the drag never locks up.
  function _gzAxisPlane(axisDir, at){
    var eye = _gzEyeDir(at);
    var nrm = new THREE.Vector3().crossVectors(axisDir, eye);
    if(nrm.lengthSq() < _gzEPS){
      nrm.crossVectors(axisDir, _gzU('y'));
      if(nrm.lengthSq() < _gzEPS) nrm.crossVectors(axisDir, _gzU('x'));
    }
    nrm.crossVectors(nrm, axisDir).normalize();
    return new THREE.Plane().setFromNormalAndCoplanarPoint(nrm, at);
  }
  function _gzPlaneThrough(normal, at){
    return new THREE.Plane().setFromNormalAndCoplanarPoint(normal.clone().normalize(), at);
  }
  //Ray/plane hit in world space, or null when the ray runs away from the plane.
  function _gzRayPlane(n, plane){
    var rc = _objRay(n); if(!rc) return null;
    var out = new THREE.Vector3();
    return rc.ray.intersectPlane(plane, out) ? out : null;
  }
  //An orthonormal (tangent, bitangent) pair perpendicular to `normal`, so an angle about that
  //normal can be read with a single atan2.
  function _gzBasis(normal){
    var helper = (Math.abs(normal.y) < 0.999) ? _gzU('y') : _gzU('x');
    var t = new THREE.Vector3().crossVectors(helper, normal).normalize();
    var b = new THREE.Vector3().crossVectors(normal, t).normalize();
    return [t, b];
  }
  function _gzAngleIn(point, center, t, b){
    var v = new THREE.Vector3().subVectors(point, center);
    return Math.atan2(v.dot(b), v.dot(t));
  }
  //Signed distance of `point` along `dir` from `origin`.
  function _gzProject(point, origin, dir){ return new THREE.Vector3().subVectors(point, origin).dot(dir); }

  //World Y where the pointer ray meets a vertical plane through the pivot facing the camera.
  //(The Y case of _gzAxisPlane — kept as a named helper because the Move tool's Axis=Y path and
  //the legacy vertical session both ask for exactly this.)
  function _objVerticalAt(n, pivot){
    var at = new THREE.Vector3(pivot.x, (pivot.y != null ? pivot.y : 0), pivot.z);
    var p = _gzRayPlane(n, _gzAxisPlane(_gzU('y'), at));
    return p ? p.y : null;
  }

  //Where the pointer ray crosses the HORIZONTAL plane through the pivot. This — not a
  //terrain raycast — is the drag reference for move/rotate/scale.
  //
  //WHY: re-raycasting the terrain every frame means the drag anchor is whatever hill the
  //cursor happens to be over, so crossing a ridge (or grazing one at a shallow angle)
  //teleports the anchor and the selection ZIPS. Worse for lights, which float above the
  //ground and so are usually looked at across a slope. A flat plane at the pivot's height
  //tracks the pointer 1:1 and can't jump. Instances that are ground-relative still re-seat
  //onto the terrain when the move lands — the plane is only how we measure the delta.
  //
  //Returns null when the ray is near-parallel to the plane (looking at the horizon) or the
  //crossing is behind the camera; callers hold the last good payload rather than snapping.
  var SEL_PLANE_MIN_DY = 1e-4;
  function _selPlaneAt(n, pivot){
    var rc = _objRay(n); if(!rc) return null;
    var py = (pivot && pivot.y != null) ? pivot.y : 0;
    var o = rc.ray.origin, d = rc.ray.direction;
    if(Math.abs(d.y) < SEL_PLANE_MIN_DY) return null;
    var t = (py - o.y) / d.y;
    if(t < 0) return null;
    return { worldX: o.x + d.x * t, worldZ: o.z + d.z * t };
  }

  //Rotate/scale go unstable as the cursor approaches the pivot (atan2 spins; distance ratios
  //blow up). Below this radius we simply stop updating rather than emit a wild delta.
  var SEL_XF_MIN_R = 1.5;

  //Which rotation axis the Rotate tool drives. Y = yaw (the default, and the only one the
  //old tool had). Lights carry their aim in aimPitch/roll rather than an object's Euler
  //tilt, so each provider names the two off-axis delta fields it understands
  //(prov.rotKeys) — one gesture, the right field per world.
  function _rotAxisOf(tv){
    var a = (tv && tv.rotAxis) || 'Y';
    if(a === 'X' || a === 'Pitch') return 'X';
    if(a === 'Z' || a === 'Roll') return 'Z';
    return 'Y';
  }

  //Is everything the pointer just picked ALREADY selected? Decides whether a transform-tool
  //click re-selects (grab a new thing) or drags what's there. Objects' pick items are plain
  //ids; sound/lighting items are {layerId, id} — normalise to the id either way.
  function _selHasItems(prov, items){
    if(!items || !items.length || !prov.active()) return false;
    var have = prov.selIds() || {}, map = {}, i;
    for(i = 0; i < have.length; i++) map[have[i]] = 1;
    for(i = 0; i < items.length; i++){
      var it = items[i], id = (it && typeof it === 'object') ? it.id : it;
      if(!map[id]) return false;
    }
    return true;
  }

  //Keep the gizmo glued to the selection DURING a drag (it used to sit at the stale pivot
  //until commit, so the vertical arrow visibly lagged behind the thing it was moving).
  function _gizmoFollow(session){
    var g = B._objGizmo; if(!g || !g.visible || !session.payload) return;
    var p = session.payload, pv = session.pivot;
    var gy = (pv.y != null) ? pv.y : B.director.getHeightAt(pv.x, pv.z);
    g.position.set(pv.x + (p.dx || 0), gy + (p.dy || 0), pv.z + (p.dz || 0));
  }

  //Grid snap config: the per-tool Grid option wins when explicitly set, else the global
  //center-strip Snap. Factored out of the ground-drag branch so the new axis/plane HANDLES
  //snap identically — a handle drag that ignored the grid would be a nasty surprise.
  //`session.noSnap` is the held-Ctrl bypass (set per pointermove, so it can be pressed or
  //released mid-drag): one free drag without having to go turn the grid off and back on.
  //Ctrl rather than Alt — Alt+drag is claimed by the window manager on Linux. A DELIBERATE
  //exception to the Shift-first modifier rule (Dante, 2026-10-11): Ctrl-to-skip-snap is the
  //cross-app convention, and Shift on the World rotate means ADD snapping.
  function _gzSnapCfg(session){
    if(session && session.noSnap) return null;
    var tv = B.ui.toolValues || {};
    var perTool = (tv.snap === 'Grid'), gSnap = !!(B.snap && B.snap.step > 0);
    if(!perTool && !gSnap) return null;
    return {
      g: perTool ? ((typeof tv.gridSize === 'number' && tv.gridSize > 0) ? tv.gridSize : 4) : B.snap.step,
      off: perTool ? ((typeof tv.gridOffset === 'number') ? tv.gridOffset : 0) : B.snap.offset
    };
  }
  //Snap a DELTA so the anchor lands on the absolute world grid (off + n·g), preserving the
  //selection's internal arrangement — a Grid Offset therefore shifts exactly where things land.
  function _gzSnapDelta(base, d, cfg){
    if(!cfg) return d;
    return (cfg.off + Math.round((base + d - cfg.off) / cfg.g) * cfg.g) - base;
  }
  //INCREMENTAL snap: round a distance to a whole number of grid steps. This is the rule for
  //LOCAL-space handles, where landing on the absolute world lattice is meaningless (the axis is
  //at an angle to it) but moving in whole grid steps still is.
  function _gzSnapStep(d, cfg){ return cfg ? Math.round(d / cfg.g) * cfg.g : d; }
  //Quantize a rotation delta to the Angle Step, anchored at the Angle Start offset.
  function _gzSnapAngle(da){
    var tv = B.ui.toolValues || {};
    if(tv.angleSnap !== 'On') return da;
    var step = (typeof tv.angle === 'number' && tv.angle > 0) ? tv.angle : 15;
    var sr = step * Math.PI / 180, st = ((typeof tv.angleStart === 'number') ? tv.angleStart : 0) * Math.PI / 180;
    return st + Math.round((da - st) / sr) * sr;
  }
  //Route a rotation delta to the field this world uses for that axis: Y is always the yaw
  //(dAngle), X/Z are the provider's other two (an object's tilt, a light's pitch/roll).
  function _gzApplyRot(p, session, axis, da){
    if(axis === 'y'){
      p.dAngle = da;
      //Multi-select = orbit the group around the hotspot without self-spinning each object
      //(turntable); a single object spins in place.
      if(session.ids.length > 1) p.keepFacing = true;
    } else {
      var rk = session.prov.rotKeys || { X: 'dTiltX', Z: 'dTiltZ' };
      p[rk[axis === 'x' ? 'X' : 'Z']] = da;
    }
  }
  //A zeroed payload for the current session (every consumer reads all the delta fields).
  function _gzPayload(session){
    return { ids: session.ids, dx: 0, dz: 0, dy: 0, dAngle: 0, dScale: 1,
             pivotX: session.pivot.x, pivotZ: session.pivot.z, pivotY: session.pivot.y };
  }

  //Compute the in-progress transform payload for the current pointer + drive the live preview.
  //Provider-agnostic: session.prov supplies preview/commit/pivot plumbing (objects or sound).
  function _selXfMove(session, n){
    //--- gizmo HANDLE drags. Each constrains the motion to its handle's axis or plane and
    //writes the same applyXform deltas the bare ground drag produces, so commit/undo/replay
    //are unchanged — a handle is a different way to author the payload, not a different payload.
    if(session.kind === 'axisT'){
      var ap = _gzRayPlane(n, session.plane); if(!ap) return;
      var d = _gzProject(ap, session.startPoint, session.axisDir);
      var pA = _gzPayload(session), cfgA = _gzSnapCfg(session);
      var axA = session.axis;
      if(session.local){
        //A LOCAL axis sits at an angle to the world grid, so "land on the absolute lattice" is
        //meaningless for it — but "move in whole grid steps" still is. Snap the DISTANCE, then
        //spread it back over the world deltas the payload actually carries.
        d = _gzSnapStep(d, cfgA);
        pA.dx = session.axisDir.x * d; pA.dy = session.axisDir.y * d; pA.dz = session.axisDir.z * d;
      } else {
        var baseA = (axA === 'x') ? session.pivot.x : (axA === 'z') ? session.pivot.z : (session.pivot.y || 0);
        d = _gzSnapDelta(baseA, d, cfgA);
        pA[axA === 'x' ? 'dx' : (axA === 'z' ? 'dz' : 'dy')] = d;
      }
      session.payload = pA;
      session.note = axA.toUpperCase() + ': ' + d.toFixed(2) + ' m';
    }
    else if(session.kind === 'planeT'){
      var pp = _gzRayPlane(n, session.plane); if(!pp) return;
      var off = pp.clone().sub(session.startPoint);
      var pP = _gzPayload(session), cfgP = _gzSnapCfg(session), ax2 = session.axis;
      if(session.local){
        //Same rule as the local axis drag, once per in-plane direction.
        var du = _gzSnapStep(off.dot(session.uDir), cfgP), dv = _gzSnapStep(off.dot(session.vDir), cfgP);
        pP.dx = session.uDir.x * du + session.vDir.x * dv;
        pP.dy = session.uDir.y * du + session.vDir.y * dv;
        pP.dz = session.uDir.z * du + session.vDir.z * dv;
      } else {
        if(ax2.indexOf('x') >= 0) pP.dx = _gzSnapDelta(session.pivot.x, off.x, cfgP);
        if(ax2.indexOf('z') >= 0) pP.dz = _gzSnapDelta(session.pivot.z, off.z, cfgP);
        if(ax2.indexOf('y') >= 0) pP.dy = _gzSnapDelta(session.pivot.y || 0, off.y, cfgP);
      }
      session.payload = pP;
      session.note = ax2.toUpperCase() + ': ' + Math.sqrt(pP.dx * pP.dx + pP.dy * pP.dy + pP.dz * pP.dz).toFixed(2) + ' m';
    }
    else if(session.kind === 'arcR'){
      var rp = _gzRayPlane(n, session.plane); if(!rp) return;
      //Same dead zone as the ground rotate: atan2 is meaningless at the centre, so a cursor
      //that wanders over the pivot holds the last angle instead of spinning the selection.
      if(rp.distanceTo(session.center) < SEL_XF_MIN_R * 0.5) return;
      var daR = _gzSnapAngle(_gzAngleIn(rp, session.center, session.tangent, session.bitangent) - session.startAngle);
      var pR = _gzPayload(session);
      _gzApplyRot(pR, session, session.axis, daR);
      session.payload = pR;
      session.note = session.axis.toUpperCase() + ': ' + (daR * 180 / Math.PI).toFixed(1) + '°';
    }
    else if(session.kind === 'axisS'){
      //Per-axis stretch: the ratio of how far along the axis you are NOW to where you grabbed,
      //both measured from the pivot. Same shape as the translate drag, read as a ratio.
      var sp = _gzRayPlane(n, session.plane); if(!sp) return;
      var proj = _gzProject(sp, session.center, session.axisDir);
      var f = Math.max(0.05, Math.min(20, proj / session.startProj));
      var pX = _gzPayload(session);
      pX[session.axis === 'x' ? 'dScaleX' : (session.axis === 'y' ? 'dScaleY' : 'dScaleZ')] = f;
      //A per-axis stretch is ALWAYS in place. Spreading positions about the pivot by an
      //anisotropic factor would need the offsets rotated into the scale frame first, and
      //"Group" has never meant that — it means the uniform spread the cage below does.
      session.payload = pX;
      session.note = session.axis.toUpperCase() + ': ' + f.toFixed(2) + '×';
    }
    else if(session.kind === 'cageS'){
      //Screen-space radius ratio, not a world distance: the cage is a uniform scale, and a
      //world-plane measure would swing wildly as the camera tilts toward the ground.
      var dsx = n.x - session.originNDC.x, dsy = n.y - session.originNDC.y;
      var dist = Math.sqrt(dsx * dsx + dsy * dsy);
      if(dist < 1e-3) return;
      var pS = _gzPayload(session);
      pS.dScale = Math.max(0.05, Math.min(20, dist / session.startDist));
      if((B.ui.toolValues || {}).scaleMode !== 'Group') pS.scaleInPlace = true;
      session.payload = pS;
      session.note = pS.dScale.toFixed(2) + '×';
    }
    else if(session.kind === 'vertical'){
      var y = _objVerticalAt(n, session.pivot);
      if(y == null || session.startY == null) return;
      session.payload = { ids: session.ids, dx: 0, dz: 0, dy: y - session.startY, dAngle: 0, dScale: 1, pivotX: session.pivot.x, pivotZ: session.pivot.z };
    } else if(session.kind === 'pivot'){
      var ph = n.inside ? B.director.raycastTerrain(n.x, n.y) : null;
      if(ph){ session.pivot = { x: ph.worldX, z: ph.worldZ, y: B.director.getHeightAt(ph.worldX, ph.worldZ) }; B._setPivotCursor(ph.worldX, ph.worldZ); }
      return;   //moving the pivot doesn't transform instances → no preview
    } else {
      //Ground drag on the pivot plane (see _selPlaneAt) — NOT a terrain raycast.
      var hit = n.inside ? _selPlaneAt(n, session.pivot) : null; if(!hit) return;
      var tv = B.ui.toolValues || {};
      var p = _gzPayload(session);
      if(session.kind === 'move'){
        p.dx = hit.worldX - session.start.x; p.dz = hit.worldZ - session.start.z;
        //Axis lock from the Move tool's Axis option: X/Z constrain to that ground axis; Free (and
        //a stray Y on a relative selection, which can't move vertically) leave it unconstrained.
        //Y on an absolute selection never reaches here — it's routed to a vertical drag above.
        var ax = tv.axis || 'Free';
        if(ax === 'X') p.dz = 0; else if(ax === 'Z') p.dx = 0;
        //Only the unlocked axis is snapped, so an X/Z axis lock still holds.
        var cfg = _gzSnapCfg(session);
        if(ax !== 'Z') p.dx = _gzSnapDelta(session.pivot.x, p.dx, cfg);
        if(ax !== 'X') p.dz = _gzSnapDelta(session.pivot.z, p.dz, cfg);
        session.note = 'Δ ' + Math.sqrt(p.dx * p.dx + p.dz * p.dz).toFixed(2) + ' m';
      }
      else if(session.kind === 'rotate'){
        //Dead zone: atan2 is meaningless at the pivot, so a cursor that wanders over the
        //hotspot used to make the selection spin. Hold the last angle instead.
        var rdx = hit.worldX - session.pivot.x, rdz = hit.worldZ - session.pivot.z;
        if(Math.sqrt(rdx * rdx + rdz * rdz) < SEL_XF_MIN_R) return;
        var da = _gzSnapAngle(Math.atan2(rdz, rdx) - session.startAng);
        //Axis: Y spins the yaw (the historical behaviour). X/Z drive whichever delta fields
        //this world uses for its other two axes — an object's Euler tilt, a light's aim pitch
        //and panel roll — so one drag can put a panel at any angle.
        var rax = _rotAxisOf(tv);
        _gzApplyRot(p, session, rax.toLowerCase(), da);
        session.note = rax + ': ' + (da * 180 / Math.PI).toFixed(1) + '°';
      }
      else if(session.kind === 'scale'){
        var sdx = hit.worldX - session.pivot.x, sdz = hit.worldZ - session.pivot.z;
        var sdist = Math.sqrt(sdx * sdx + sdz * sdz);
        if(sdist < SEL_XF_MIN_R * 0.25) return;   //no meaningful ratio this close in
        //startDist has a real floor (see selDown), so a click near the pivot can no longer
        //turn the first pixel of drag into a 10x scale.
        p.dScale = Math.max(0.05, Math.min(20, sdist / session.startDist));
        //In place (default) = each object scales about its own centre; Group spreads about pivot.
        if(tv.scaleMode !== 'Group') p.scaleInPlace = true;
        session.note = p.dScale.toFixed(2) + '×';
      }
      session.payload = p;
    }
    if(session.payload){ session.prov.preview(session); _gizmoFollow(session); }
  }
  //Commit (or discard) the drag: revert the live preview, then file one undoable op.
  function _selXfCommit(session){
    var prov = session.prov;
    prov.endPreview();
    if(session.kind === 'pivot'){ _updateSelGizmo(); return; }   //pivot already moved on the selection
    var pl = session.payload; if(!pl){ _updateSelGizmo(); return; }
    //Every delta the gesture can produce has to be listed here — an off-axis rotate carries
    //NO dAngle (it's a tilt/pitch/roll), and would be thrown away as "nothing happened".
    var spin = Math.abs(pl.dAngle || 0) + Math.abs(pl.dTiltX || 0) + Math.abs(pl.dTiltZ || 0)
             + Math.abs(pl.dPitch || 0) + Math.abs(pl.dRoll || 0);
    //Per-axis stretch carries NO dScale (it's dScaleX/Y/Z), so it has to be listed here for the
    //same reason the off-axis rotates do — otherwise a squash-only drag is thrown away.
    var stretch = Math.abs((pl.dScaleX != null ? pl.dScaleX : 1) - 1)
                + Math.abs((pl.dScaleY != null ? pl.dScaleY : 1) - 1)
                + Math.abs((pl.dScaleZ != null ? pl.dScaleZ : 1) - 1);
    var changed = (Math.abs(pl.dx || 0) + Math.abs(pl.dz || 0) + Math.abs(pl.dy || 0) > 0.02)
               || spin > 1e-3
               || Math.abs((pl.dScale != null ? pl.dScale : 1) - 1) > 1e-3
               || stretch > 1e-3;
    if(!changed){ _updateSelGizmo(); return; }   //snap the gizmo back off the abandoned drag
    if(session.isDup){
      prov.duplicate(session);
    } else {
      prov.commit(session);
      prov.recenter(); prov.refresh();
    }
    _updateSelGizmo();
  }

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
  var SND_SELECT_TOOLS = { select: 1, marquee: 1, move: 1, rotate: 1, duplicate: 1 };
  //Lighting-mode placement tools: rtLight drops a real THREE light, giSource a bake-only
  //emitter tag. Same selection set as sound (a light has no scale; spots re-aim by handle).
  var LIGHT_TOOLS = { rtLight: 1, giSource: 1 };
  var LGT_SELECT_TOOLS = { select: 1, marquee: 1, move: 1, rotate: 1, scale: 1, duplicate: 1, attach: 1 };
  //Paths-mode route tools. road draws a route (click points → Enter/double-click commits:
  //solve + carve + ribbon + kit meshes, one undo group). stairs/autoBridge are round 2 —
  //the classifier already spans the route; their shaping/kits aren't built yet.
  var PATHS_TOOLS = { road: 1 };
  //Paths-mode selection/transform tools — routes are ground vectors, so the set is the
  //sound one (no scale; a route "scales" by dragging its nodes or the marquee+rotate).
  var PATH_SELECT_TOOLS = { select: 1, marquee: 1, move: 1, rotate: 1, duplicate: 1 };
  function _isSoundSelectTool(){ return B.ui.mode === 'sound' && !!SND_SELECT_TOOLS[B.ui.toolId]; }
  function _isPathSelectTool(){ return B.ui.mode === 'paths' && !!PATH_SELECT_TOOLS[B.ui.toolId]; }
  function _isObjectTool(){ return B.ui.mode === 'objects' && !!OBJECT_TOOLS[B.ui.toolId]; }
  function _isSoundTool(){ return B.ui.mode === 'sound' && !!SOUND_TOOLS[B.ui.toolId]; }
  function _isBedTool(){ return B.ui.mode === 'ambience' && !!BED_TOOLS[B.ui.toolId]; }
  function _isPathsTool(){ return B.ui.mode === 'paths' && !!PATHS_TOOLS[B.ui.toolId]; }
  function _isWaterTool(){ return B.ui.mode === 'water' && !!WATER_TOOLS[B.ui.toolId]; }
  var NAV_TOOLS = { walkPaint: 1, blockPaint: 1, sinkPaint: 1, spawn: 1 };
  function _isNavTool(){ return B.ui.mode === 'navmesh' && !!NAV_TOOLS[B.ui.toolId]; }
  function _isLightTool(){ return B.ui.mode === 'lighting' && !!LIGHT_TOOLS[B.ui.toolId]; }
  function _isLightSelectTool(){ return B.ui.mode === 'lighting' && !!LGT_SELECT_TOOLS[B.ui.toolId]; }

  //The asset id to place: the tool's picked asset, else the first in the library (so a click
  //always does something). Null only when nothing is imported.
  function _activeAssetId(){
    var tv = B.ui.toolValues || {};
    if(tv.asset) return tv.asset;
    var first = B.objects.getAssets()[0];
    return first ? first.id : null;
  }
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

  //Build one placement instance from a terrain hit + the Place tool's options (asset, scale,
  //scale var, tilt, align-to-normal). Files it through layer-bridge (B._placeObject).
  function _placeObjectAt(hit){
    var tv = B.ui.toolValues || {}, assetId = _activeAssetId();
    if(!assetId){ B.hint('Import an object first (Object Library).'); return; }
    var ti = _sampleTilt(tv);
    if(B._placeObject) B._placeObject(_newInstance(assetId, hit.worldX, hit.worldZ, _sampleScale(tv), Math.random() * Math.PI * 2, tv.alignNorm === 'Normal', ti[0], ti[1]));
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
    var desc = _activeTipDesc();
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
    if(B._bedPaintDab) B._bedPaintDab(_bedPaint.bed, wx, wz, _bedPaint.radius, _bedPaint.erase);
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
  B._terrainNormal = _terrainNormal;
  //Yaw + clamped pitch that aim a light ALONG a world direction (e.g. a surface normal).
  function _aimFromDir(nrm){
    var ny = Math.max(-1, Math.min(1, nrm[1]));
    var maxP = Math.PI / 2 - 0.01;
    return { rotationY: Math.atan2(nrm[0], nrm[2]),
             aimPitch: Math.max(-maxP, Math.min(maxP, Math.asin(ny))) };
  }
  B._aimFromDir = _aimFromDir;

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
      var insts = B._soundInstancesByIds ? B._soundInstancesByIds(groups[g].layerId, groups[g].ids) : [];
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
    _updateSelGizmo();
    if(B.onChange) B.onChange();
  }
  B._setSoundSelection = _setSoundSelection;
  B._clearSoundSelection = function(){ if(B.soundSelection) _setSoundSelection([], null); };
  //File one 'xform' op per layer touched by the selection (same delta, ids scoped to the
  //layer — B._fileSoundTransformItems). A cross-layer gesture therefore costs one undo press
  //per layer — accepted; worlds rarely have more than one sound layer.
  function _commitSoundTransform(payload){
    if(B._fileSoundTransformItems) B._fileSoundTransformItems(_soundItems(), payload);
  }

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
      var insts = B._lightInstancesByIds ? B._lightInstancesByIds(groups[g].layerId, groups[g].ids) : [];
      for(var i = 0; i < insts.length; i++){
        sx += insts[i].x; sz += insts[i].z;
        sy += (insts[i].yMode === 'absolute') ? (insts[i].yAbs || 0)
            : B.director.getHeightAt(insts[i].x, insts[i].z) + (insts[i].yOffset || 0);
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
    _updateSelGizmo();
    if(B.onChange) B.onChange();
  }
  B._setLightSelection = _setLightSelection;
  B._clearLightSelection = function(){ if(B.lightSelection) _setLightSelection([], null); };
  //Arm a one-shot attach pick (LightInspector button): the NEXT viewport click in Light mode
  //anchors the selected lights to the object under the cursor (see selDown).
  B._armLightAttach = function(){ B._lightAttachArmed = true; if(B.onChange) B.onChange(); };
  //One 'xform' op per layer touched (B._fileLightTransformItems) — same trade as sound.
  function _commitLightTransform(payload){
    if(B._fileLightTransformItems) B._fileLightTransformItems(_lightItems(), payload);
  }

  //--- routes: selection state (the Paths chunk's SEL provider backing) -----------
  //A route selection is a list of whole VECTORS (pathIds) — nodeIndex rides the pick for
  //the direct node-grab. Pivot = centroid of the selected routes' control points at
  //ground height (routes are ground-glued; no vertical drags).
  B.routeSelection = B.routeSelection || null;
  function _routeSelIds(){ return (B.routeSelection && B.routeSelection.list) || []; }
  function _recenterRoutePivot(){
    if(!B.routeSelection) return;
    var defs = B._routeDefs ? B._routeDefs() : {}, list = B.routeSelection.list;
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
    _updateRouteOverlay();
    _updateSelGizmo();
    if(B.onChange) B.onChange();
  }
  B._setRouteSelection = _setRouteSelection;
  B._clearRouteSelection = function(){ if(B.routeSelection) _setRouteSelection([], null); };

  //Endpoint snapping: a drawn/dragged node within range of ANOTHER route's control point
  //snaps onto it, and the def records the join — the data seed the intersections pass
  //will build junctions from. Interior nodes don't join (yet).
  var ROUTE_SNAP_M = 3;
  //Node snap first (exact junctions), else CENTERLINE snap — an endpoint dropped mid-span
  //on another route lands exactly on its solved roadbed and records {toPath, atS}. That's
  //a BRANCH: roads diverge, and the joins are what the junction/rut passes will read.
  function _snapRouteNode(x, z, excludePathId){
    var defs = B._routeDefs ? B._routeDefs() : {}, best = null, k;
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
      var rc = _objRay(n);
      if(rc){
        var hits = rc.intersectObjects(B._routeNodeGroup.children, false);
        if(hits.length){
          var ud = hits[0].object.userData;
          return { pathId: ud.pathId, nodeIndex: ud.nodeIndex };
        }
      }
    }
    if(!hit) return null;
    var defs = B._routeDefs ? B._routeDefs() : {}, best = null;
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
  B._patchRouteNode = function(pathId, nodeIndex, patch){
    var defs = B._routeDefs ? B._routeDefs() : {};
    var def = defs[pathId];
    if(!def || !def.points || nodeIndex == null || !def.points[nodeIndex] || !B._editRoute) return;
    var pts = def.points.map(function(p){ return { x: p.x, y: p.y || 0, z: p.z }; });
    if(patch.x != null) pts[nodeIndex].x = patch.x;
    if(patch.z != null) pts[nodeIndex].z = patch.z;
    if(patch.y != null) pts[nodeIndex].y = patch.y;
    B._editRoute(pathId, pts, _computeRouteJoins(pts, pathId));
  };

  //Live transform ghost: transformed control polylines per selected route (the overlay
  //draws these as connectors; the real re-solve + re-carve land on commit).
  function _previewRouteTransform(ids, xp){
    var defs = B._routeDefs ? B._routeDefs() : {}, out = {};
    var ca = Math.cos(xp.dAngle || 0), sa = Math.sin(xp.dAngle || 0);
    var sc = (xp.dScale != null ? xp.dScale : 1), pvx = xp.pivotX || 0, pvz = xp.pivotZ || 0;
    for(var i = 0; i < (ids || []).length; i++){
      var def = defs[ids[i]]; if(!def) continue;
      out[ids[i]] = def.points.map(function(p){
        var ox = p.x - pvx, oz = p.z - pvz;
        return { x: pvx + sc * (ca * ox - sa * oz) + (xp.dx || 0), y: p.y || 0,
                 z: pvz + sc * (sa * ox + ca * oz) + (xp.dz || 0) };
      });
    }
    B._routeXfPreview = out;
    _updateRouteOverlay();
  }

  //--- selection providers: ONE gesture engine (selDown/_selXfMove/_selXfCommit + the shared
  //gizmo/marquee), TWO selection worlds. A provider supplies the state + filing plumbing; the
  //gesture code stays payload-shaped (ObjectCompositor.applyXform deltas) for both.
  var SEL = {
    objects: {
      kind: 'objects',
      tools: OBJ_SELECT_TOOLS,
      hasScale: true,
      active: function(){ var s = B.objSelection; return !!(s && s.ids && s.ids.length); },
      selIds: function(){ return B._objSelectionIds(); },
      setSel: function(items, op){ _setObjSelection(items || [], op); },   //items = plain ids
      clear: function(){ B._clearObjSelection(); },
      pivot: function(){ return B.objSelection && B.objSelection.pivot; },
      setPivot: function(p){ if(B.objSelection) B.objSelection.pivot = p; },
      recenter: function(){ _recenterObjPivot(); },
      verticalOK: function(){ return _objSelectionAbsolute(); },
      //The selection's own frame, for handles that must be drawn in object axes (see the
      //handle-frames note above). A MULTI-selection has no single frame, so it stays world —
      //drawing one object's axes over a group would be a lie about what the drag does.
      frameQuat: function(withoutTilt){
        var ids = B._objSelectionIds();
        if(ids.length !== 1 || !B.director) return null;
        var insts = B._objectInstancesByIds ? B._objectInstancesByIds(ids) : [];
        var OI = ALand.runtime.ObjectInstancer;
        if(!insts.length || !OI || !OI.instanceQuat) return null;
        return OI.instanceQuat(insts[0], B.director, withoutTilt);
      },
      //Which space this selection's tiltX/tiltZ compose in — drives the X/Z rotate arcs. Mixed
      //selections fall back to world rather than picking a winner.
      tiltSpace: function(){
        var ids = B._objSelectionIds();
        var insts = (ids.length && B._objectInstancesByIds) ? B._objectInstancesByIds(ids) : [];
        if(!insts.length) return 'world';
        for(var i = 0; i < insts.length; i++) if((insts[i].tiltSpace || 'object') !== 'object') return 'world';
        return 'object';
      },
      pick: function(n, hit){ var id = _pickObjectId(n, hit); return id ? { items: [id] } : null; },
      marquee: function(desc){ return B._objectIdsInSelection(desc); },
      preview: function(session){ B._previewObjectTransform(session.ids, session.payload); _updateObjSelOverlay(); },
      endPreview: function(){ if(B._endObjectTransformPreview) B._endObjectTransformPreview(); },
      commit: function(session){ B._fileObjectTransform(session.payload); },
      duplicate: function(session){
        var nid = B._duplicateObjects(session.ids, session.payload.dx, session.payload.dz);
        if(nid && nid.length) _setObjSelection(nid, null);
      },
      refresh: function(){ _updateObjSelOverlay(); _updateSelGizmo(); }
    },
    sound: {
      kind: 'sound',
      tools: SND_SELECT_TOOLS,
      hasScale: false,
      active: function(){ return _soundItems().length > 0; },
      selIds: _soundSelectionIds,
      setSel: function(items, op){ _setSoundSelection(items, op); },       //items = {layerId,id}
      clear: function(){ B._clearSoundSelection(); },
      pivot: function(){ return B.soundSelection && B.soundSelection.pivot; },
      setPivot: function(p){ if(B.soundSelection) B.soundSelection.pivot = p; },
      recenter: _recenterSoundPivot,
      verticalOK: function(){ return true; },        //dy → yOffset lift on any emitter
      pick: function(n, hit){
        var EG = ALand.runtime.EmitterGizmos;
        var p = (EG && EG.pick) ? EG.pick(B.director, _objRay(n)) : null;
        if(!p && hit && B._soundIdAt){
          var near = B._soundIdAt(hit.worldX, hit.worldZ, 2.5);
          if(near) p = { emitterId: near.id, layerId: near.layerId, nodeIndex: near.nodeIndex };
        }
        return p ? { items: [{ layerId: p.layerId, id: p.emitterId }],
                     nodeIndex: (p.nodeIndex != null ? p.nodeIndex : null) } : null;
      },
      marquee: function(desc){ return B._soundItemsInSelection ? B._soundItemsInSelection(desc) : []; },
      preview: function(session){ if(B._previewSoundTransform) B._previewSoundTransform(_soundItems(), { xform: session.payload }); },
      endPreview: function(){ if(B._endSoundTransformPreview) B._endSoundTransformPreview(); },
      commit: function(session){ _commitSoundTransform(session.payload); },
      duplicate: function(session){
        if(!B._duplicateSounds) return;
        var nit = B._duplicateSounds(_soundItems(), session.payload.dx, session.payload.dz);
        if(nit && nit.length) _setSoundSelection(nit, null);
      },
      refresh: function(){ _updateSelGizmo(); }
    },
    lighting: {
      kind: 'lighting',
      tools: LGT_SELECT_TOOLS,
      hasScale: true,   //Scale resizes each light's natural size (cone / panel / radius / range)
      //A light has no Euler tilt — its orientation IS aim (yaw+pitch) plus panel roll. So the
      //Rotate tool's X/Z axes drive those fields instead of an object's tiltX/tiltZ, and a
      //panel light can be turned to any angle with the same gesture that spins an object.
      rotKeys: { X: 'dPitch', Z: 'dRoll' },
      active: function(){ return _lightItems().length > 0; },
      selIds: _lightSelectionIds,
      setSel: function(items, op){ _setLightSelection(items, op); },       //items = {layerId,id}
      clear: function(){ B._clearLightSelection(); },
      pivot: function(){ return B.lightSelection && B.lightSelection.pivot; },
      setPivot: function(p){ if(B.lightSelection) B.lightSelection.pivot = p; },
      recenter: _recenterLightPivot,
      verticalOK: function(){ return true; },        //dy → yOffset/yAbs lift on any light
      pick: function(n, hit){
        var LG = ALand.runtime.LightGizmos;
        var p = (LG && LG.pick) ? LG.pick(B.director, _objRay(n)) : null;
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
          if(B._previewLightScale) B._previewLightScale(_lightItems(), (session.payload && session.payload.dScale) || 1);
          return;
        }
        if(B._previewLightTransform) B._previewLightTransform(_lightItems(), { xform: session.payload });
      },
      endPreview: function(){ if(B._endLightTransformPreview) B._endLightTransformPreview(); },
      commit: function(session){
        if(session.kind === 'scale'){
          if(B._commitLightScale) B._commitLightScale(_lightItems(), (session.payload && session.payload.dScale) || 1);
          return;
        }
        _commitLightTransform(session.payload);
      },
      duplicate: function(session){
        if(!B._duplicateLights) return;
        var nit = B._duplicateLights(_lightItems(), session.payload.dx, session.payload.dz);
        if(nit && nit.length) _setLightSelection(nit, null);
      },
      refresh: function(){ _updateSelGizmo(); }
    },
    paths: {
      kind: 'paths',
      tools: PATH_SELECT_TOOLS,
      hasScale: false,
      active: function(){ return _routeSelIds().length > 0; },
      selIds: function(){ return _routeSelIds(); },
      setSel: function(items, op){ _setRouteSelection(items || [], op); },   //items = plain pathIds
      clear: function(){ B._clearRouteSelection(); },
      pivot: function(){ return B.routeSelection && B.routeSelection.pivot; },
      setPivot: function(p){ if(B.routeSelection) B.routeSelection.pivot = p; },
      recenter: _recenterRoutePivot,
      verticalOK: function(){ return false; },        //routes are ground-glued vectors
      pick: function(n, hit){
        var p = _pickRouteAt(n, hit);
        return p ? { items: [p.pathId], nodeIndex: p.nodeIndex } : null;
      },
      marquee: function(desc){ return B._routeIdsInSelection ? B._routeIdsInSelection(desc) : []; },
      preview: function(session){ _previewRouteTransform(session.ids, session.payload); },
      endPreview: function(){ B._routeXfPreview = null; _updateRouteOverlay(); },
      //Commit re-solves + re-carves each moved route against its new ground (a route is a
      //terrain FUNCTION, not just placed geometry — so the whole spine re-files per route).
      commit: function(session){ if(B._transformRoutes) B._transformRoutes(session.ids, session.payload); },
      duplicate: function(session){
        if(!B._duplicateRoutes) return;
        var nid = B._duplicateRoutes(session.ids, session.payload.dx, session.payload.dz);
        if(nid && nid.length) _setRouteSelection(nid, null);
      },
      refresh: function(){ _updateRouteOverlay(); _updateSelGizmo(); }
    }
  };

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
    var ids = (e.assetIds || (e.assetId ? [e.assetId] : [])).filter(function(id){ return B.objects.getAsset(id); });
    if(!ids.length) return null;
    return { assetId: ids[(rng() * ids.length) | 0], scaleMin: e.scaleMin, scaleMax: e.scaleMax };
  }
  //rng versions of the scale/tilt jitter (deterministic re-bake). Mirror _scatterScale/_sampleTilt.
  function _entryScaleRng(entry, tv, rng){
    var base = (typeof tv.objScale === 'number') ? tv.objScale / 100 : 1;
    var g = (typeof tv.groupScale === 'number') ? tv.groupScale / 100 : 1;
    if(entry && entry.scaleMin != null && entry.scaleMax != null) return base * g * (entry.scaleMin + rng() * (entry.scaleMax - entry.scaleMin));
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
  function _lineInstances(points, opts){
    opts = opts || {};
    var tv = opts.params || B.ui.toolValues || {};
    var rng = opts.rng || Math.random;
    var snap = opts.palette || null;                 //snapshot palette → deterministic species pick
    var fallback = _activeAssetId(), out = [];
    if(!points || points.length < 2) return out;
    if(!snap && !fallback) return out;
    var spacing = Math.max(0.25, (typeof tv.spacing === 'number') ? tv.spacing : 8);   //world m
    var jit = (typeof tv.jitter === 'number') ? tv.jitter / 100 : 0;
    var alignPath = (tv.alignPath || 'Path') === 'Path';
    //Yaw spread about the base orientation (path direction when aligned, else 0). When rotVar
    //is unset keep the old feel: aligned = exact, free = fully random.
    var rvDeg = (typeof tv.rotVar === 'number') ? tv.rotVar : (alignPath ? 0 : 180);
    var rv = rvDeg * Math.PI / 180;
    var mask = _objectMaskSampler();                 //gate placement by the surface mask, if any
    var prefix = opts.idPrefix || null, seq = 0;
    var carry = 0, CAP = 4000;
    for(var i = 0; i < points.length - 1 && out.length < CAP; i++){
      var a = points[i], b = points[i + 1];
      var dx = b.x - a.x, dz = b.z - a.z, segLen = Math.sqrt(dx * dx + dz * dz);
      if(segLen < 1e-3) continue;
      var ux = dx / segLen, uz = dz / segLen;          //along
      var px2 = -uz, pz2 = ux;                          //perpendicular
      var pathYaw = Math.atan2(ux, uz);                 //face along the path
      for(var t = carry; t <= segLen + 1e-6 && out.length < CAP; t += spacing){
        var x = a.x + ux * t, z = a.z + uz * t;
        if(jit > 0){
          var off = (rng() * 2 - 1) * jit * spacing * 0.5;
          var alo = (rng() * 2 - 1) * jit * spacing * 0.3;
          x += px2 * off + ux * alo; z += pz2 * off + uz * alo;
        }
        if(mask){ var mw = mask(x, z); if(mw <= 0 || rng() >= mw) continue; }   //surface mask gate
        //Groups: a non-empty palette mixes species (group entries resolve to a random member per
        //instance); otherwise the single picked asset. Snapshot palette → deterministic.
        var entry = snap ? _pickSnapshotEntry(snap, rng) : (_resolveEntryAsset(_pickScatterEntry()) || { assetId: fallback });
        if(!entry || !entry.assetId) continue;
        var base = alignPath ? pathYaw : 0;
        var yaw = base + (rv > 0 ? (rng() * 2 - 1) * rv : 0);
        var ti = snap ? _tiltRng(tv, rng) : _sampleTilt(tv);
        var sc = snap ? _entryScaleRng(entry, tv, rng) : _scatterScale(entry, tv);
        var inst = prefix
          ? { id: prefix + (seq++), assetId: entry.assetId, x: x, z: z, scale: sc, rotationY: yaw, alignNormal: false, tiltX: ti[0], tiltZ: ti[1], pathId: opts.pathId }
          : _newInstance(entry.assetId, x, z, sc, yaw, false, ti[0], ti[1]);
        out.push(inst);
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
    }
    if(!out.length){ var aid = _activeAssetId(); if(aid) out.push({ assetIds: [aid] }); }
    return out;
  }
  //Snapshot the distribution-relevant tool values (so re-bake is independent of live tool state).
  function _snapshotPathParams(){
    var tv = B.ui.toolValues || {};
    return { spacing: tv.spacing, jitter: tv.jitter, alignPath: tv.alignPath, rotVar: tv.rotVar,
             tilt: tv.tilt, objScale: tv.objScale, scaleVar: tv.scaleVar, groupScale: tv.groupScale };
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
      points: points.map(function(p){ return { x: p.x, y: p.y || 0, z: p.z }; }),   //y default 0 — not surface-locked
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
    //Surface mode gates WHICH pickers apply: a Texture route carries no kit, a Mesh route
    //no ribbon material (the fromRoutes texture-layer sync prunes accordingly), Both keeps
    //both — dirt blend under bricks.
    var mode = tv.surfaceMode || 'Texture';
    return {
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
      uvRot:       tv.texRot === '90°' ? 90 : 0,
      sinkM:       (typeof tv.pathSink === 'number') ? tv.pathSink / 100 : 0.04,
      stepRiseM:   (typeof tv.stepRise === 'number') ? tv.stepRise / 100 : 0.17,
      maxDeckM:    (typeof tv.maxDeck === 'number') ? tv.maxDeck : 120,
      //Auto-states are opt-in per state; the solver's own defaults match (bridges off,
      //stairs on). A route with bridges ON still only bridges if it has deck geometry —
      //that gate lives in _ensureRouteSolve, where the kit is resolvable.
      autoBridge:  tv.autoBridge === 'Auto',
      autoStairs:  tv.autoStairs !== 'Off',
      gapM:        (typeof tv.gap === 'number') ? tv.gap : 0
    };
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
      var lenM = (asset.size && asset.size.z > 0.05) ? asset.size.z
               : (asset.size ? Math.max(0.5, asset.size.x || 0.5) : 1);
      var entry = { key: p.assetId, lenM: lenM, weight: (p.weight != null ? p.weight : 1) };
      var slot = out[st] || (out[st] = { repeat: [] });
      if(p.role === 'start' && !slot.start) slot.start = entry;
      else if(p.role === 'end' && !slot.end) slot.end = entry;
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
  B._kitHasState = function(kitId, state){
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
    for(var i = 0; i < places.length; i++) out.push({ assetId: places[i].key, s: places[i].s, scaleZ: places[i].scaleZ });
    return out.length ? out : null;
  };
  //Commit a freshly drawn route: def + solve + spans + kit instances, then layer-bridge
  //files the whole thing (path op + grouped carve op + ribbon texture layer).
  function _commitRoute(points, closed){
    if(!points || points.length < 2 || !B._commitRouteAll || !B._ensureRouteSolve) return;
    var def = {
      pathId: 'route-' + (B._routeSeq = (B._routeSeq || 0) + 1) + '-' + ((Math.random() * 1e6) | 0),
      points: points.map(function(p){ return { x: p.x, y: p.y || 0, z: p.z }; }),
      curve: 'curve', seed: (Math.random() * 2147483647) | 0,
      //A ring, not a line: closed by clicking back on its own first point — or simply by
      //ending where it started, which is the same thing drawn less precisely.
      closed: (!!closed || _shouldClose(points, _routeParams())) && points.length >= 3,
      params: _routeParams()
    };
    //A loop has no free ends to join to anything, so it records no joins.
    def.joins = def.closed ? null : _computeRouteJoins(def.points, null);
    var e = B._ensureRouteSolve(def);
    if(!e){ console.warn('[a-faraway-land editor] route: solve failed (terrain not ready / degenerate line?)'); return; }
    def.spans = e.solve.spans;
    def.instances = [];   //surfaces render via RouteMeshBuilder (bent), never as rigid instances
    B._commitRouteAll(def, e, B.ui.toolId || 'road');
  }
  //Nearest route control point within grab range of a world hit (the node-drag pick).
  function _pickRouteNode(wx, wz){
    var defs = B._routeDefs ? B._routeDefs() : {}, best = null;
    for(var k in defs){
      if(!defs.hasOwnProperty(k)) continue;
      var def = defs[k], pts = def.points || [];
      var reach = Math.max(3, ((def.params && def.params.widthM) || 3) * 0.75);
      for(var i = 0; i < pts.length; i++){
        var dx = pts[i].x - wx, dz = pts[i].z - wz;
        var d2 = dx * dx + dz * dz;
        if(d2 < reach * reach && (!best || d2 < best.d2)){
          best = { pathId: k, nodeIndex: i, d2: d2,
                   points: pts.map(function(p){ return { x: p.x, y: p.y || 0, z: p.z }; }) };
        }
      }
    }
    return best;
  }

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
    if(!ids.length){ var aid = _activeAssetId(); if(aid) ids.push(aid); }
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
  function _pickScatterEntry(){
    var pal = B._activeObjectPalette ? B._activeObjectPalette() : [];
    if(pal && pal.length){
      var total = 0, i; for(i = 0; i < pal.length; i++) total += (pal[i].weight || 0);
      if(total <= 0) return pal[0];
      var r = Math.random() * total, acc = 0;
      for(i = 0; i < pal.length; i++){ acc += (pal[i].weight || 0); if(r <= acc) return pal[i]; }
      return pal[pal.length - 1];
    }
    var aid = _activeAssetId();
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
    if(entry && entry.scaleMin != null && entry.scaleMax != null) return base * g * (entry.scaleMin + Math.random() * (entry.scaleMax - entry.scaleMin));
    return g * _sampleScale(tv);   //_sampleScale already folds in objScale ± scaleVar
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
      var ti = _sampleTilt(tv);
      var yaw = (rotVar > 0) ? (Math.random() * 2 - 1) * (rotVar * Math.PI / 180) : 0;
      var made1 = _newInstance(entry.assetId, pts[i].x, pts[i].z, _scatterScale(entry, tv), yaw, false, ti[0], ti[1]);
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
    var assetId = _activeAssetId();
    if(B.ui.toolId === 'line' || B.ui.toolId === 'path'){
      var pal = B._activeObjectPalette ? B._activeObjectPalette() : [];
      if(pal && pal.length) assetId = pal[0].assetId;
    }
    if(!assetId){ if(B._clearObjectPreview) B._clearObjectPreview(); return; }
    var tv = B.ui.toolValues || {};
    //Place/Line/Path all carry an objScale — preview at that size, not full size.
    var scale = (typeof tv.objScale === 'number') ? tv.objScale / 100 : 1;
    if(scale < 0.01) scale = 0.01;
    var inst = _newInstance(assetId, hit.worldX, hit.worldZ, scale, 0, B.ui.toolId === 'place' && tv.alignNorm === 'Normal');
    if(B._previewObjects) B._previewObjects([inst]);
  }
  //Object placement tools that want a hover ghost (Erase/Scale Marker don't).
  function _wantsHoverGhost(){ return B.ui.mode === 'objects' && (B.ui.toolId === 'place' || B.ui.toolId === 'line' || B.ui.toolId === 'path'); }

  //The Erase brush's SHAPE (binary): an imported tip, or the procedural round↔square metric.
  //Constant for a drag — captured once at pointer-down. Mirrors the brush picker the cursor draws.
  function _eraseShape(){
    var tv = B.ui.toolValues || {};
    return { squareness: (typeof tv.square === 'number') ? tv.square / 100 : 0, tip: _selectedTip() };
  }

  //Transient scale-reference gizmo: a translucent box of real-world dimensions (the Scale
  //Marker tool's height/width/depth, in cm) resting on the terrain, to judge object size
  //against. Editor overlay only — never an instance, never in the op log. Each click LEAVES a
  //marker (they accumulate so you can drop a human + tree + box to compare); they persist across
  //tool, mode AND layer changes, and are removed only by the "Clear markers" button.
  function _clearScaleRef(){
    if(B._scaleRefs){ for(var i = 0; i < B._scaleRefs.length; i++){ var g = B._scaleRefs[i]; if(g.parent) g.parent.remove(g); } }
    B._scaleRefs = [];
  }
  B._clearScaleRef = _clearScaleRef;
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
      if(pts && pts.length >= 2) _commitPath(pts, 'curve', 'path');   //store the curve as an editable vector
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
      if(pts && pts.length >= 2) _commitRoute(pts, wasClosed);
      _updateRouteOverlay();
      if(B.onChange) B.onChange();
    }
    function cancelRoute(){
      routeSession = null; routeDragSession = null;
      B._routeGhostPoints = null; B._routeGhostCursor = null; B._routeDragPreview = null;
      _updateRouteOverlay();
    }
    B._cancelRoute = cancelRoute;

    //Paths mode: click drops route points (double-click / Enter commits, Escape cancels);
    //clicking an existing control point GRABS it instead (drag reshapes, release re-solves
    //+ re-carves); Alt-clicking a control point deletes its whole route.
    function pathsDown(e){
      var c = canvas(); if(!c) return;
      var n = _ndc(c, e); if(!n.inside) return;
      var hit = B.director.raycastTerrain(n.x, n.y);
      if(!hit) return;
      _updateCursor(hit.worldX, hit.worldZ);
      if(!routeSession){
        var grab = _pickRouteNode(hit.worldX, hit.worldZ);
        if(grab){
          if(e.shiftKey || e.altKey){ if(B._deleteRoute) B._deleteRoute(grab.pathId); _updateRouteOverlay(); return; }   //Shift = alternate action (Alt alias)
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
         Math.abs(hit.worldX - first.x) + Math.abs(hit.worldZ - first.z) <= ROUTE_SNAP_M){
        routeSession.closed = true;
        finishRoute();
        return;
      }
      //Endpoint snapping: a click near another route's node lands EXACTLY on it (the
      //commit records the join — the intersections pass builds junctions from these).
      var snap = _snapRouteNode(hit.worldX, hit.worldZ, null);
      var px2 = snap ? snap.x : hit.worldX, pz2 = snap ? snap.z : hit.worldZ;
      var last = pts[pts.length - 1];
      if(!last || Math.abs(px2 - last.x) + Math.abs(pz2 - last.z) > 2) pts.push({ x: px2, z: pz2 });
      B._routeGhostPoints = pts;
      B._routeGhostCursor = null;
      _updateRouteOverlay();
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
        var said = _activeSoundId();
        if(said && B._placeEmitter){
          var mx = 0, mz = 0;
          for(var i = 0; i < pts.length; i++){ mx += pts[i][0]; mz += pts[i][2]; }
          B._placeEmitter(_newEmitter(said, 'line', mx / pts.length, mz / pts.length, pts));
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
      var n = _ndc(c, e); if(!n.inside) return;
      var hit = B.director.raycastTerrain(n.x, n.y);
      if(B._debug && !session._logged){
        session._logged = true;
        console.info('[a-faraway-land editor] stroke: tool=' + B.ui.toolId +
          ' brush=' + _isBrushTool() + ' hit=' + (hit ? (hit.worldX.toFixed(0)+','+hit.worldZ.toFixed(0)) : 'MISS') +
          ' patches=' + (B.director.patches ? B.director.patches.length : 0));
      }
      if(!hit) return;
      _snapBrushHit(hit);
      _updateCursor(hit.worldX, hit.worldZ);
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
        var opts = _strokeOpts(hit, e), f = opts.fill;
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
          invert: !!opts.invert, tipId: _activeTipDesc().id, matIdx: (B.ui.toolValues && B.ui.toolValues.matIdx) || 0,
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
        var mo = _strokeOpts(hit, e);
        if(mo.fill) delete mo.fill._mask;          //region fills (contiguous/similar) are layer-only
        if(B.ui.toolId !== 'bucket') B._maskDab(hit, mo, session);
        if(!session.meta){
          session.meta = { toolId: B.ui.toolId, mode: 'mask', radius: mo.radius, strength: mo.strength, flow: mo.opacity,
                           invert: !!mo.invert, hardness: mo.hardness, squareness: mo.squareness,
                           tipId: _activeTipDesc().id, selection: mo.selection || null, fill: mo.fill || undefined };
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
        _updateCloneMarker();
      }
      var opts = _strokeOpts(hit, e);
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
          tipId: _activeTipDesc().id,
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
      var n = _ndc(c, e); if(!n.inside) return;
      var hit = B.director.raycastTerrain(n.x, n.y);
      if(!hit) return;
      _updateCursor(hit.worldX, hit.worldZ);
      if(B.ui.toolId === 'place'){ hit.worldX = B.snapWorld(hit.worldX); hit.worldZ = B.snapWorld(hit.worldZ); _placeObjectAt(hit); }
      else if(B.ui.toolId === 'scaleref') _placeScaleRef(hit);
      else if(B.ui.toolId === 'erase'){
        objSession = { dabs: [{ worldX: hit.worldX, worldZ: hit.worldZ }], radius: B.paramMap.radius(B.ui.toolValues || {}), shape: _eraseShape() };
        if(B._previewEraseHide) B._previewEraseHide(objSession.dabs, objSession.radius, objSession.shape);
        try{ canvas().setPointerCapture(e.pointerId); }catch(_){}
      }
      else if(B.ui.toolId === 'line'){
        //Click-drag a straight run: anchor here, the drag previews instances along it.
        lineSession = { start: { x: hit.worldX, z: hit.worldZ }, end: { x: hit.worldX, z: hit.worldZ } };
        try{ canvas().setPointerCapture(e.pointerId); }catch(_){}
      }
      else if(B.ui.toolId === 'scatter'){
        scatterSession = _newScatterSession(hit);
        //Clear first, then append: this is the start of a stroke, so whatever ghost the hover
        //left behind is not part of it.
        if(B._clearObjectPreview) B._clearObjectPreview();
        if(B._previewObjectsAppend) B._previewObjectsAppend(_scatterDab(scatterSession, hit));
        _startScatterFill(scatterSession, hit);
        try{ canvas().setPointerCapture(e.pointerId); }catch(_){}
      }
      else if(B.ui.toolId === 'path'){
        //Each click drops a polyline point; double-click / Enter commits, Escape cancels. Skip
        //a point that's essentially on top of the previous one (also absorbs the dblclick's pair).
        if(!pathSession) pathSession = { points: [] };
        var pts = pathSession.points, last = pts[pts.length - 1];
        if(!last || Math.abs(hit.worldX - last.x) + Math.abs(hit.worldZ - last.z) > 2) pts.push({ x: hit.worldX, z: hit.worldZ });
        if(B._previewObjects) B._previewObjects(_lineInstances(_curvePoints(pts.concat([{ x: hit.worldX, z: hit.worldZ }]))));
      }
    }

    //Start a direct drag-move of ONE just-picked emitter (or one line node). Shared by the
    //Select tool and the placement tools' grab-beats-place path. pick = {items:[{layerId,id}],
    //nodeIndex} (the sound provider's shape).
    function _startSoundDrag(pick, hit, e){
      var it = pick.items[0];
      var inst = B._soundInstancesByIds ? B._soundInstancesByIds(it.layerId, [it.id])[0] : null;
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
      var n = _ndc(c, e); if(!n.inside) return;
      //Bucket is a CLICK, not a drag — it needs no terrain hit at all, so it fires before the
      //raycast (clicking past the horizon should still fill).
      if(B.ui.toolId === 'bedFill'){
        var bed = _activeBedLayer();
        if(!bed){ B.hint('Select a bed layer first.'); return; }
        var tv = B.ui.toolValues || {};
        if(B._fileSoundFill) B._fileSoundFill(bed.id, !!(e && (e.shiftKey || e.altKey)), B.paramMap.strength(tv));
        return;
      }
      var hit = B.director.raycastTerrain(n.x, n.y);
      if(!hit) return;
      _updateCursor(hit.worldX, hit.worldZ);
      _startBedPaint(hit, e);
    }

    //Sound mode: emitters are placed objects. point/listener drop on click; lineEmit
    //click-drags a straight source (committed on release). Selection/transform tools route
    //through the shared SEL gesture engine (selDown) — this handles PLACEMENT clicks only,
    //with a grab-beats-place pick so clicking a marker never stacks a new emitter on it.
    function soundDown(e){
      var c = canvas(); if(!c) return;
      var n = _ndc(c, e); if(!n.inside) return;
      var hit = B.director.raycastTerrain(n.x, n.y);
      var pick = SEL.sound.pick(n, hit);
      if(pick){
        _setSoundSelection(pick.items, null, pick.nodeIndex);
        _startSoundDrag(pick, hit, e);
        return;
      }
      if(!hit) return;
      _updateCursor(hit.worldX, hit.worldZ);
      var t = B.ui.toolId;
      if(t === 'point'){ hit.worldX = B.snapWorld(hit.worldX); hit.worldZ = B.snapWorld(hit.worldZ); _placeEmitterAt(hit, 'point'); }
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
      var inst = B._lightInstancesByIds ? B._lightInstancesByIds(it.layerId, [it.id])[0] : null;
      if(!inst) return;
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
      var n = _ndc(c, e); if(!n.inside) return;
      var hit = B.director.raycastTerrain(n.x, n.y);
      var pick = SEL.lighting.pick(n, hit);
      if(pick){
        _setLightSelection(pick.items, null);
        _startLightDrag(pick, hit, e);
        return;
      }
      if(!hit) return;
      _updateCursor(hit.worldX, hit.worldZ);
      if(B._placeLight) B._placeLight(_newLight(B.snapWorld(hit.worldX), B.snapWorld(hit.worldZ)));
    }

    //Apply the in-flight light drag to a clone of the ORIGINAL instance (deltas measure from
    //the grab point — the preview can't accumulate). Aim drags rewrite yaw/pitch instead.
    function _applyLightDrag(c, s){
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
      var n = _ndc(c, e); if(!n.inside) return;
      var hit = B.director.raycastTerrain(n.x, n.y);
      if(!hit) return;
      _updateCursor(hit.worldX, hit.worldZ);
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
      var n = _ndc(c, e); if(!n.inside) return;
      var hit = B.director.raycastTerrain(n.x, n.y);
      if(!hit) return;
      _updateCursor(hit.worldX, hit.worldZ);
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
      var n = _ndc(c, e); if(!n.inside) return;
      var hit = B.director.raycastTerrain(n.x, n.y);
      if(!hit) return;
      //Shift adds to / Ctrl removes from the current mask for this draw (overrides the mode Seg).
      var forceOp = e.shiftKey ? 'add' : (e.ctrlKey ? 'sub' : null);
      if(B.ui.toolId === 'marquee'){
        var a = { x: _selSnap(hit.worldX), z: _selSnap(hit.worldZ) };
        selSession = { kind: 'rect', a: a, b: a, forceOp: forceOp };
        _updateSelectionOverlay(_rectShape(a, a));
        try{ canvas().setPointerCapture(e.pointerId); }catch(_){}
      } else if(B.ui.toolId === 'lasso'){
        selSession = { kind: 'lasso', pts: [ { x: hit.worldX, z: hit.worldZ } ], forceOp: forceOp };
        _updateSelectionOverlay(_lassoShape(selSession.pts));
        try{ canvas().setPointerCapture(e.pointerId); }catch(_){}
      } else if(_isTransformTool()){
        //Shift-click with Rotate/Scale drops the PIVOT CURSOR instead of starting a drag, and
        //switches Pivot to Cursor so the next drag uses it.
        var tid = B.ui.toolId;
        if((tid === 'rotate' || tid === 'scale') && (e.shiftKey || e.altKey)){
          B._setPivotCursor(hit.worldX, hit.worldZ);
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
      var n = _ndc(c, e); if(!n.inside) return;
      var hit = B.director.raycastTerrain(n.x, n.y);
      //"Attach to object" armed (LightInspector): this click picks the nearest object and
      //anchors every selected light to it (one undoable patch per layer). A miss cancels.
      //Attach tool (or the legacy armed one-shot): anchor the selected light(s) to an object.
      //Workflow — pick the light (a click with no object under it selects it), then click its
      //host object to attach. Clicking empty ground clears. Detach lives in the Light inspector.
      if(prov.kind === 'lighting' && (B._lightAttachArmed || B.ui.toolId === 'attach')){
        var att = (hit && B._objectItemAt) ? B._objectItemAt(hit.worldX, hit.worldZ, 4) : null;
        if(_lightItems().length && att && B._patchLightInstances){
          B._lightAttachArmed = false;
          var lgroups = _lightItemsByLayer(_lightItems());
          for(var lg = 0; lg < lgroups.length; lg++){
            (function(a){ B._patchLightInstances(lgroups[lg].layerId, lgroups[lg].ids,
              function(c){ c.attach = { layerId: a.layerId, instanceId: a.id }; }); })(att);
          }
          if(B.onChange) B.onChange();
          return;
        }
        //No object to attach to yet: treat the click as a light pick so the user can grab the
        //light first, then click its host object. Empty click (no light, no object) clears.
        var lpk = prov.pick(n, hit);
        if(lpk) prov.setSel(lpk.items, null);
        else if(!att) prov.clear();
        if(B.onChange) B.onChange();
        return;
      }
      //"Move hotspot" armed: this click only relocates the pivot (keeps the selection + tool).
      if(B._objPivotArmed){
        B._objPivotArmed = false;
        if(hit) B._setPivotCursor(hit.worldX, hit.worldZ);
        if(B.onChange) B.onChange();
        return;
      }
      var forceOp = e.shiftKey ? 'add' : (e.ctrlKey ? 'sub' : null);
      var combine = _objCombineOp(forceOp);   //modifier wins, else the Mode button
      var tool = B.ui.toolId;
      if(tool === 'select'){
        var picked = prov.pick(n, hit);
        //Sound keeps its direct-manipulation grab: an unmodified click on a marker selects it
        //AND starts a drag-move (incl. single line-node grabs). Modifier clicks only combine.
        if(picked && prov.kind === 'sound' && !combine){
          _setSoundSelection(picked.items, null, picked.nodeIndex);
          _startSoundDrag(picked, hit, e);
          return;
        }
        //Lights too (incl. the spot aim-handle grab, which starts an aim drag instead).
        if(picked && prov.kind === 'lighting' && !combine){
          _setLightSelection(picked.items, null);
          _startLightDrag(picked, hit, e);
          return;
        }
        //Routes: an unmodified click on a node SPHERE selects the route AND grabs that
        //node (same drag the road tool gives — release re-solves + re-carves). A body
        //click just selects the route.
        if(picked && prov.kind === 'paths' && !combine && picked.nodeIndex != null){
          _setRouteSelection(picked.items, null, picked.nodeIndex);
          var rdefs = B._routeDefs ? B._routeDefs() : {};
          var rpid = (typeof picked.items[0] === 'object') ? picked.items[0].id : picked.items[0];
          var rdef = rdefs[rpid];
          if(rdef){
            routeDragSession = { pathId: rpid, nodeIndex: picked.nodeIndex,
              points: rdef.points.map(function(p){ return { x: p.x, y: p.y || 0, z: p.z }; }), moved: false };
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
        _updateSelectionOverlay(_rectShape(a, a));
        try{ canvas().setPointerCapture(e.pointerId); }catch(_){}
        return;
      }
      //Transform tools. The GIZMO HANDLES win the click outright — they're drawn on top of the
      //scene, so picking first would let whatever instance sits behind the pivot knob steal the
      //grab and re-select itself.
      var handle = _objGizmoPick(n);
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
          B._setPivotCursor(hit.worldX, hit.worldZ);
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
          _setLightSelection(pk.items, null);
          _startLightDrag(pk, hit, e);
          return;
        }
        if(pk && !_selHasItems(prov, pk.items)){
          prov.setSel(pk.items, null);
          prov.recenter();            //pivot follows the newly grabbed instance
          if(B.onChange) B.onChange();
        }
      }
      if(!prov.active()) return;      //empty ground, nothing selected: nothing to transform
      _selSyncPivot(prov);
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
        var tdir = _gzAxisDir(handle.axis, 'move'), tpl = _gzAxisPlane(tdir, pv3);
        var tsp = _gzRayPlane(n, tpl); if(!tsp) return;
        //`local` is resolved ONCE at grab time, not read per move: flipping the Space option
        //mid-drag would otherwise reinterpret the gesture underneath the user.
        objXfSession = { prov: prov, kind: 'axisT', isDup: (tool === 'duplicate'), ids: ids, pivot: pivot,
                         axis: handle.axis, axisDir: tdir, plane: tpl, startPoint: tsp,
                         local: _gzMoveIsLocal() && !!_gzFrameQuat(false), payload: null };
      } else if(handle && handle.kind === 'plane'){
        var pax = handle.axis;
        var pnrm = _gzAxisDir(pax.indexOf('x') < 0 ? 'x' : (pax.indexOf('y') < 0 ? 'y' : 'z'), 'move');
        var ppl = _gzPlaneThrough(pnrm, pv3);
        var psp = _gzRayPlane(n, ppl); if(!psp) return;
        objXfSession = { prov: prov, kind: 'planeT', isDup: (tool === 'duplicate'), ids: ids, pivot: pivot,
                         axis: pax, plane: ppl, startPoint: psp,
                         //The plane's two in-plane axes, needed to snap a local drag along them.
                         uDir: _gzAxisDir(pax.charAt(0), 'move'), vDir: _gzAxisDir(pax.charAt(1), 'move'),
                         local: _gzMoveIsLocal() && !!_gzFrameQuat(false), payload: null };
      } else if(handle && handle.kind === 'rotate'){
        var rdir = _gzAxisDir(handle.axis, 'rotate'), rpl = _gzPlaneThrough(rdir, pv3);
        var rsp = _gzRayPlane(n, rpl); if(!rsp) return;
        var rb = _gzBasis(rdir);
        objXfSession = { prov: prov, kind: 'arcR', ids: ids, pivot: pivot, axis: handle.axis,
                         plane: rpl, center: pv3, tangent: rb[0], bitangent: rb[1],
                         startAngle: _gzAngleIn(rsp, pv3, rb[0], rb[1]), payload: null };
      } else if(handle && handle.kind === 'scale' && handle.axis !== 'uniform'){
        var sdir = _gzAxisDir(handle.axis, 'scale'), spl = _gzAxisPlane(sdir, pv3);
        var ssp = _gzRayPlane(n, spl); if(!ssp) return;
        //Grabbing exactly at the pivot would make the ratio's denominator zero and turn the
        //first pixel of drag into a huge factor — floor it, keeping the sign.
        var raw = _gzProject(ssp, pv3, sdir);
        var sgn = (raw < 0) ? -1 : 1;
        objXfSession = { prov: prov, kind: 'axisS', ids: ids, pivot: pivot, axis: handle.axis,
                         axisDir: sdir, plane: spl, center: pv3,
                         startProj: sgn * Math.max(Math.abs(raw), SEL_XF_MIN_R), payload: null };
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
        objXfSession = { prov: prov, kind: 'vertical', ids: ids, pivot: pivot, startY: _objVerticalAt(n, pivot) };
      } else {
        //Anchor the drag on the PIVOT PLANE, the same surface _selXfMove measures against —
        //mixing a terrain-hit anchor with plane-tracked motion would offset every drag by the
        //slope under the cursor.
        var anchor = _selPlaneAt(n, pivot) || hit; if(!anchor) return;
        var adx = anchor.worldX - pivot.x, adz = anchor.worldZ - pivot.z;
        objXfSession = {
          prov: prov, kind: (tool === 'duplicate') ? 'move' : tool, isDup: (tool === 'duplicate'),
          ids: ids, pivot: pivot, start: { x: anchor.worldX, z: anchor.worldZ },
          startAng: Math.atan2(adz, adx),
          //A real floor, not 0.5: grabbing near the pivot used to make the very first pixel of
          //a Scale drag a huge factor (dist/0.5), which is most of what "it zips around" was.
          startDist: Math.max(SEL_XF_MIN_R, Math.sqrt(adx * adx + adz * adz)),
          payload: null
        };
      }
      try{ canvas().setPointerCapture(e.pointerId); }catch(_){}
    }

    //Begin a transform drag. No handle grab — the active tool decides the affine
    //(Move/Duplicate=translate, Rotate=spin, Scale=grow) and the down-point is the drag
    //anchor. Freezes the source region (height only) so the live preview resamples a stable
    //copy, and records the pivot (the selection centre) for the drag maths.
    function transformDown(e){
      var c = canvas(); if(!c) return;
      var n = _ndc(c, e); if(!n.inside) return;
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
      var handle = _toolHandle();
      var hit = B.director.raycastTerrain(n.x, n.y);
      if(!hit) return;
      var b = SM.bounds(sel);
      var pivotX = (b.minX + b.maxX) / 2, pivotZ = (b.minZ + b.maxZ) / 2;
      //Pivot "Cursor": rotate/scale about the placed pivot cursor (unplaced ⇒ the centre).
      if(_toolHandle() !== 'move' && _pivotIsCursor() && B._pivotCursor){ pivotX = B._pivotCursor.x; pivotZ = B._pivotCursor.z; }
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
        p.angle = _gzSnapAngle(Math.atan2(hit.worldZ - s.pivotZ, hit.worldX - s.pivotX) - s.startAng);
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
      var fl = B.director ? B.director.getHeightAt(o.position.x, o.position.z) + 12 : 12;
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
        //Scale pan/dolly by altitude so the motion feels the same up close and high up.
        var cc = canvas();
        var alt = Math.max(10, B.cameraEl.object3D.position.y);
        look.panScale = alt * 0.0016; look.dollyScale = alt * 0.0025;
        try{ cc && cc.setPointerCapture(e.pointerId); }catch(_){}
        return;
      }
      //Objects-mode placement tools: handle the gesture here (no brush kernel involved).
      if(e.button === 0 && B.director && _isObjectTool()){ e.preventDefault(); objectDown(e); return; }
      //Sound-mode emitter placement (emitter = object with a position).
      if(e.button === 0 && B.director && _isSoundTool()){ e.preventDefault(); soundDown(e); return; }
      //Ambience-mode bed painting (paint tools that paint sound instead of texture).
      if(e.button === 0 && B.director && _isBedTool()){ e.preventDefault(); bedDown(e); return; }
      //Light-mode placement (light = object with a position; grab-beats-place).
      if(e.button === 0 && B.director && _isLightTool()){ e.preventDefault(); lightDown(e); return; }
      if(e.button === 0 && B.director && _isWaterTool()){ e.preventDefault(); waterDown(e); return; }
      //Navmesh-mode paint + spawn markers (paint = the water-mask dab idiom).
      if(e.button === 0 && B.director && _isNavTool()){ e.preventDefault(); navDown(e); return; }
      //Paths-mode route drawing / node grab (grab-beats-draw; Alt-click a node deletes the route).
      if(e.button === 0 && B.director && _isPathsTool()){ e.preventDefault(); pathsDown(e); return; }
      //Paths-mode selection + transform tools: shared gesture engine, paths provider.
      if(e.button === 0 && B.director && _isPathSelectTool()){ e.preventDefault(); selDown(SEL.paths, e); return; }
      //Sound-mode selection + transform tools: shared gesture engine, sound provider.
      if(e.button === 0 && B.director && _isSoundSelectTool()){ e.preventDefault(); selDown(SEL.sound, e); return; }
      //Light-mode selection + transform tools: shared gesture engine, lighting provider.
      if(e.button === 0 && B.director && _isLightSelectTool()){ e.preventDefault(); selDown(SEL.lighting, e); return; }
      //Objects-mode selection + transform tools: pick / marquee / gizmo-drag.
      if(e.button === 0 && B.director && _isObjSelectTool()){ e.preventDefault(); selDown(SEL.objects, e); return; }
      //Geom/Paint selection tools: marquee/lasso draw, transforms gizmo (no brush kernel).
      if(e.button === 0 && B.director && _isSelectionTool()){ e.preventDefault(); selectionDown(e); return; }
      if(e.button !== 0 || !B.director || !_strokeActive()) return;
      //Shift- (or Alt-) click with the Clone tool sets the source point (no paint).
      //Shift is the default because Linux window managers grab Alt+drag to move the
      //window, so an Alt-click never reaches the canvas. Clone ignores the invert
      //modifier, so borrowing Shift here is conflict-free.
      if((e.shiftKey || e.altKey) && B.ui.toolId === 'stamp'){
        e.preventDefault();
        var cc = canvas(); if(!cc) return;
        var nn = _ndc(cc, e);
        var sh = nn.inside ? B.director.raycastTerrain(nn.x, nn.y) : null;
        if(sh){ B._cloneSource = {x: sh.worldX, z: sh.worldZ}; B._cloneLive = null; _updateCloneMarker(); }
        return;
      }
      //Shift- (or Alt-) click with Flatten — or any click while its EYEDROPPER pill is armed —
      //picks the target HEIGHT from the ground under the cursor (no paint) and switches
      //Flatten to it. Same modifier Clone uses for its source;
      //Flatten has no invert, so Shift is free.
      if(B.ui.toolId === 'flatten' && (e.shiftKey || e.altKey || (B.ui.toolValues && B.ui.toolValues.flatPick))){
        e.preventDefault();
        var fc = canvas(); if(!fc) return;
        var fn = _ndc(fc, e);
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
      var n = _ndc(c, e);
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
          _updateCursor(oh.worldX, oh.worldZ);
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
          var sMade = _scatterDab(scatterSession, sh);
          _updateCursor(sh.worldX, sh.worldZ);
          if(sMade.length && B._previewObjectsAppend) B._previewObjectsAppend(sMade);
          _startScatterFill(scatterSession, sh);
        }
        return;
      }
      //Line drag: rubber-band a straight run from the anchor to the cursor, previewing instances.
      if(lineSession){
        var lh = n.inside ? B.director.raycastTerrain(n.x, n.y) : null;
        if(lh){
          lineSession.end = { x: lh.worldX, z: lh.worldZ };
          _updateCursor(lh.worldX, lh.worldZ);
          if(B._previewObjects) B._previewObjects(_lineInstances([lineSession.start, lineSession.end]));
        }
        return;
      }
      //Line/Spline emitter in progress: rubber-band the ghost from the last point to the cursor.
      if(soundLineSession){
        var slh = n.inside ? B.director.raycastTerrain(n.x, n.y) : null;
        if(slh){ _updateCursor(slh.worldX, slh.worldZ); _soundLineGhost([slh.worldX, 0, slh.worldZ]); }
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
          var dsn = _snapRouteNode(rdh.worldX, rdh.worldZ, rds.pathId);
          np.x = dsn ? dsn.x : rdh.worldX; np.z = dsn ? dsn.z : rdh.worldZ;
          _updateCursor(rdh.worldX, rdh.worldZ);
          B._routeDragPreview = { pathId: rds.pathId, points: rds.points };
          _updateRouteOverlay();
        }
        return;
      }
      //Route draw in progress: rubber-band the ghost from the last point to the cursor.
      if(routeSession && _isPathsTool()){
        var rgh = n.inside ? B.director.raycastTerrain(n.x, n.y) : null;
        if(rgh){
          _updateCursor(rgh.worldX, rgh.worldZ);
          B._routeGhostCursor = { x: rgh.worldX, z: rgh.worldZ };
          _updateRouteOverlay();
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
          _updateCursor(sdh.worldX, sdh.worldZ);
          if(B._previewSoundTransform) B._previewSoundTransform([{ layerId: sds.layerId, id: sds.id }], { patch: function(c){ _applySoundDrag(c, sds); } });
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
          _updateCursor(ldh.worldX, ldh.worldZ);
          if(lds.moved && B._previewLightTransform) B._previewLightTransform([{ layerId: lds.layerId, id: lds.id }], { patch: function(c){ _applyLightDrag(c, lds); } });
        }
        return;
      }
      //Bed paint drag: same dab accumulation, live-stamped onto the bed overlay so the
      //region grows under the cursor instead of appearing on release.
      if(B._bedPaintActive && B._bedPaintActive()){
        var bph = n.inside ? B.director.raycastTerrain(n.x, n.y) : null;
        if(bph){ B._bedPaintMove(bph.worldX, bph.worldZ); _updateCursor(bph.worldX, bph.worldZ); }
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
          _updateCursor(nph.worldX, nph.worldZ);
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
          _updateCursor(dzh.worldX, dzh.worldZ);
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
          _updateCursor(wdh.worldX, wdh.worldZ);
        }
        return;
      }
      //Path in progress: rubber-band the next segment from the last point to the cursor.
      if(pathSession){
        var ph = n.inside ? B.director.raycastTerrain(n.x, n.y) : null;
        if(ph){
          _updateCursor(ph.worldX, ph.worldZ);
          if(B._previewObjects) B._previewObjects(_lineInstances(_curvePoints(pathSession.points.concat([{ x: ph.worldX, z: ph.worldZ }]))));
        }
        return;
      }
      //Selection draw in progress: extend the rectangle / accumulate lasso points and
      //repaint the live outline. No terrain edit happens until release (commit).
      if(selSession){
        var seh = n.inside ? B.director.raycastTerrain(n.x, n.y) : null;
        if(seh){
          if(selSession.kind === 'rect'){
            selSession.b = { x: _selSnap(seh.worldX), z: _selSnap(seh.worldZ) };
            _updateSelectionOverlay(_rectShape(selSession.a, selSession.b));
          } else {
            var slast = selSession.pts[selSession.pts.length - 1];
            if(!slast || Math.abs(seh.worldX - slast.x) + Math.abs(seh.worldZ - slast.z) > 1.5){
              selSession.pts.push({ x: seh.worldX, z: seh.worldZ });
              _updateSelectionOverlay(_lassoShape(selSession.pts));
            }
          }
        }
        return;
      }
      //Objects marquee draw: extend the rectangle outline (instances picked on release).
      if(objSelSession){
        var meh = n.inside ? B.director.raycastTerrain(n.x, n.y) : null;
        if(meh){ objSelSession.b = { x: meh.worldX, z: meh.worldZ }; _updateSelectionOverlay(_rectShape(objSelSession.a, objSelSession.b)); }
        return;
      }
      //Objects/sound transform drag: recompute the delta + drive the live preview, and float
      //the value readout by the cursor (the snapped number is otherwise invisible mid-drag).
      if(objXfSession){
        //Held Ctrl bypasses the grid for this drag — read every move so it can be pressed or
        //released mid-drag and the motion responds immediately.
        objXfSession.noSnap = !!(e && (e.ctrlKey || e.metaKey));
        _selXfMove(objXfSession, n);
        if(objXfSession.note) _gzNoteShow(objXfSession.note, e);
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
          _updateSelectionOverlay(_transformSelection(xfSession.origSelection, xfSession.pivotX, xfSession.pivotZ, pr).shapes);
        }
        return;
      }
      //Live hover read for the HUD + 3D cursor (only when not mid-stroke).
      if(!session){
        var h = n.inside ? B.director.raycastTerrain(n.x, n.y) : null;
        _snapBrushHit(h);                                     //bounce the brush ghost point-to-point on the snap grid
        if(B.onHover) B.onHover(h ? h.point : null);
        if(h) B._hoverWorld = { x: h.worldX, z: h.worldZ };   //last ground point under the cursor (paste target)
        if(h){
          _updateCursor(h.worldX, h.worldZ);
          //Ghost the mesh under the cursor for placement tools (Path before its first point).
          if(_wantsHoverGhost()) _objectHoverGhost(h);
          else if(_isObjectTool() && B._clearObjectPreview) B._clearObjectPreview();
        } else {
          _hideCursor();
          if(_isObjectTool() && B._clearObjectPreview) B._clearObjectPreview();
        }
        _updateCloneMarker();   //keep the source ring hugging terrain as tiles load
        _updatePivotMarker();   //…and the pivot cursor
      }
      if(session && _strokeActive()){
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
      _hideCursor();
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
          if(dxz > 3) _commitSelectionShape(_rectShape(ss.a, ss.b), ss.forceOp);
          else { B.selection = null; _updateSelectionOverlay(); if(B.onChange) B.onChange(); }
        } else {
          if(ss.pts.length >= 3) _commitSelectionShape(_lassoShape(ss.pts), ss.forceOp);
          else { _updateSelectionOverlay(); }
        }
        return;
      }
      //Finish an instance marquee (objects or sound): pick everything inside the rect (per
      //Shift/Ctrl). A near-stationary tap clears the selection (mirrors the pixel marquee).
      if(objSelSession){
        var ms = objSelSession; objSelSession = null;
        _updateSelectionOverlay(null);
        var mdxz = Math.abs(ms.b.x - ms.a.x) + Math.abs(ms.b.z - ms.a.z);
        if(mdxz > 3){
          var shape = _rectShape(ms.a, ms.b); shape.op = 'add'; shape.feather = 0;   //instances = hard rect (no feather)
          var mit = ms.prov.marquee({ shapes: [ shape ] });
          ms.prov.setSel(mit, ms.forceOp);
        } else if(!ms.forceOp){ ms.prov.clear(); }
        return;
      }
      //Finish an instance transform/gizmo drag: revert the live preview + file one undoable op.
      if(objXfSession){ var oxs = objXfSession; objXfSession = null; _gzNoteHide(); _selXfCommit(oxs); if(B.onChange) B.onChange(); return; }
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
          _updateSelectionOverlay();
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
          xtra = _deltaPayload(xcmd);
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
        if(xs.mode !== 'duplicate' && !xs.implicitAll) B.selection = _transformSelection(xs.origSelection, xs.pivotX, xs.pivotZ, p);
        _updateSelectionOverlay();
        if(B.onChange) B.onChange();
        return;
      }
      //Finish a route node drag: re-solve + re-file the reshaped route (path op + grouped
      //carve op → one undo). A no-move click leaves everything as it was.
      if(routeDragSession){
        var rds2 = routeDragSession; routeDragSession = null;
        B._routeDragPreview = null;
        if(rds2.moved && B._editRoute) B._editRoute(rds2.pathId, rds2.points, _computeRouteJoins(rds2.points, rds2.pathId));
        _updateRouteOverlay();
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
        _stopScatterFill();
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
        if(dxz > 1) _commitPath([ls.start, ls.end], 'line', 'line');   //store the run as an editable vector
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
            if(B._patchSoundInstances) B._patchSoundInstances(sds2.layerId, [sds2.id], function(c){ _applySoundDrag(c, sds2); });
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
            if(B._patchLightInstances) B._patchLightInstances(lds2.layerId, [lds2.id], function(c){ _applyLightDrag(c, lds2); });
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
      if(B._cloneLive){ B._cloneLive = null; _updateCloneMarker(); }   //next drag re-anchors at the source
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
        e.preventDefault(); B._clearSoundSelection(); return;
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
        if(B._deleteSoundItems) B._deleteSoundItems(B.soundSelection.items);
        B._clearSoundSelection();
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

  //--- undo / redo / save -----------------------------------------------------
  //File a completed stroke into history. DEFAULT (no layer system): one global
  //stack, mode-agnostic. layer-bridge.js overrides this to record the Operation in
  //the active layer's op log + push the command to that layer's per-layer history.
  B._fileStroke = function(command /*, meta, dabs */){ if(B.history) B.history.push(command); };

  B.undo = function(){ if(B.history && B.history.undo() && B.onChange) B.onChange(); };
  B.redo = function(){ if(B.history && B.history.redo() && B.onChange) B.onChange(); };
  //Save = write the layer project file (non-destructive; no tile bake).
  B.doSave = function(){
    return ALandEditor.save(B.director).then(function(n){ if(B.onChange) B.onChange(); return n; });
  };
  //Bake = flatten the composite to tiles for the runtime (explicit ⌘B step).
  //`opts` passes straight through, so BakePopover can hand in an onProgress and get the
  //bake's real (done, total, phase) instead of animating a guess.
  B.doBake = function(opts){
    return ALandEditor.bake(B.director, opts).then(function(n){ if(B.onChange) B.onChange(); return n; });
  };

  //Keep camera nav alive after clicking editor chrome. A-Frame's wasd-controls
  //only captures keys while document.activeElement === <body> (its
  //shouldCaptureKeyEvent rule); clicking a tool button or dragging a slider makes
  //THAT element active, so WASD/QE go dead until focus returns to the body — the
  //"lose wasd when I change tools" bug. This capture-phase handler runs before
  //A-Frame's own keydown: the moment a movement key is pressed while a non-text
  //control holds focus, blur it so activeElement falls back to <body> and A-Frame
  //picks the key up the same frame. Text fields (rename, numeric inputs) are left
  //alone so typing still works.
  var NAV_KEYS = { KeyW:1, KeyA:1, KeyS:1, KeyD:1, KeyQ:1, KeyE:1, Space:1 };
  window.addEventListener('keydown', function(e){
    if(!NAV_KEYS[e.code]) return;
    //Camera projection persists across interaction now (user: "keep whatever camera we
    //end up choosing") — flying with WASD/QE no longer kicks an orthographic view back
    //to perspective. The ortho camera mirrors the persp transform each tick, so flying
    //pans the ortho view just fine. Switch projection explicitly via the Camera popover
    //or Numpad 5.
    var a = document.activeElement;
    if(!a || a === document.body) return;
    var t = a.tagName, ty = (a.type || '').toLowerCase();
    var isText = t === 'TEXTAREA' ||
      (t === 'INPUT' && /^(text|number|search|email|url|password|tel)$/.test(ty)) ||
      a.isContentEditable;
    if(!isText && a.blur) a.blur();
  }, true);

  //(Numpad axis-view shortcuts removed.) The Blender-style numpad top/front/side ortho
  //jumps weren't useful for a heightfield — horizontal views are edge-on / sky-heavy — so
  //the keybindings are gone. Ortho is still reachable from the Camera popover and aimed by
  //hand with the nav tools. setAxisView/frameAll stay on B for the axis gizmo + future use.

  //Global undo/redo keys (ignored while typing in a field).
  window.addEventListener('keydown', function(e){
    var t = e.target;
    if(t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return;
    var z = (e.key === 'z' || e.key === 'Z');
    if((e.ctrlKey || e.metaKey) && z){
      e.preventDefault();
      if(e.shiftKey) B.redo(); else B.undo();
    } else if((e.ctrlKey || e.metaKey) && (e.key === 'y' || e.key === 'Y')){
      e.preventDefault(); B.redo();
    } else if((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')){
      e.preventDefault();
      B.doSave().then(function(n){
        //Say WHERE, and only claim success for a save that actually wrote something.
        if(n) console.info('[a-faraway-land editor] saved project → ' + B.projectPath() + '/ (layers, assets, objects, sounds, cookies, .aland)');
        else console.warn('[a-faraway-land editor] save wrote NOTHING — the project on disk is unchanged');
      })['catch'](function(err){
        console.error('[a-faraway-land editor] SAVE FAILED — nothing was written:', err);
        if(B.onSaveError) B.onSaveError(err);
      });
    } else if((e.ctrlKey || e.metaKey) && (e.key === 'c' || e.key === 'C')){
      if(B._copySelection && B._copySelection()) e.preventDefault();
    } else if((e.ctrlKey || e.metaKey) && (e.key === 'x' || e.key === 'X')){
      if(B._cutSelection && B._cutSelection()) e.preventDefault();
    } else if((e.ctrlKey || e.metaKey) && (e.key === 'v' || e.key === 'V')){
      if(B._pasteClipboard && B._pasteClipboard()) e.preventDefault();
    }
  });
})();
