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
        var p = this.el.object3D.position;
        var floor = d.getHeightAt(p.x, p.z) + this.data.margin;
        if(p.y < floor) p.y = floor;
      }
    });
  }

  //Shared, React-writable UI state the pointer loop reads each gesture.
  B.ui = {
    mode: 'geom',          //'geom' | 'paint' | 'objects'
    toolId: 'raise',
    toolValues: {}         //per-tool option map (leftrail state.toolValues)
  };

  B._debug = true;         //one console line per stroke (hit/miss + patch count)
  B.director = null;
  B.cameraEl = null;
  B.history = null;        //ALand.core.History
  B.onHover = null;        //React sets: fn(worldPoint|null)
  B.onChange = null;       //React sets: fn() — called after stroke/undo/save to refresh status

  //Clone-tool (Stamp) interaction state. _cloneSource is the Shift-clicked world
  //point to copy FROM (cleared on tool switch); _cloneSnapshot is a FROZEN,
  //full-res copy of the source neighbourhood, built once per drag so the copy is
  //stable and detailed (see BrushEngine.buildCloneSource).
  B._cloneSource = null;     //{x, z} | null
  B._cloneSnapshot = null;   //{ sample(wx,wz) } | null

  //--- Brush-tip registry -----------------------------------------------------
  //The bridge owns the canonical tip list so a brushIdx resolves the same way for
  //painting, the picker UI, and uploaded tips. Each descriptor is one of:
  //  procedural — { id, name, kind:'Procedural', hardness }   (round; Hardness + Squareness sliders shape it)
  //  imported   — { id, name, kind:'Imported', url }          (PNG under editor/tips)
  //  uploaded   — { id, name, kind:'Imported', tip, preview } (decoded in-browser)
  //Imported descriptors get their `.tip` (a BrushTip) + `.preview` (an 8-bit grey
  //data-URL for the thumbnail) filled in lazily on first decode. 24-bit-packed and
  //8-bit grey PNGs both decode through the one unpack (see BrushTip.decodeTipRGBA).
  //Order MUST mirror leftrail's base BRUSHES; uploaded tips append after.
  B.tips = [
    { id:'round',    name:'Round',      kind:'Procedural', hardness:0 },
    { id:'splatter', name:'Splatter',   kind:'Imported',   url:'/editor/tips/splatter.png' },
    { id:'cliff',    name:'Cliff',      kind:'Imported',   url:'/editor/tips/cliff.png' },
    { id:'crack',    name:'Crack',      kind:'Imported',   url:'/editor/tips/crack.png' }
  ];
  B.onTipsChanged = null;    //React sets: fn() — re-render the picker after decode/import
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
      catch(err){ desc._failed = true; console.warn('[a-land editor] tip decode failed', desc.url, err); }
      desc._loading = false; _tipsChanged();
    };
    img.onerror = function(){ desc._loading = false; desc._failed = true; };
    img.src = desc.url;
  }

  function _activeTipDesc(){
    var idx = (B.ui.toolValues && typeof B.ui.toolValues.brushIdx === 'number') ? B.ui.toolValues.brushIdx : 0;
    return B.tips[idx] || B.tips[0];
  }

  //The decoded BrushTip for the current selection, or null (procedural → falloff).
  function _selectedTip(){
    var desc = _activeTipDesc();
    if(desc.kind !== 'Imported') return null;
    _ensureTip(desc);
    return desc.tip || null;
  }

  //--- Brush-tip public API (React) -------------------------------------------
  //The picker renders from this list (so uploaded tips appear) and triggers decode.
  B.getBrushTips = function(){ B.tips.forEach(_ensureTip); return B.tips; };

  //Resolve a tip by id for op replay (the compositor needs the SAME tip a recorded
  //stroke used). Procedural tips → null (the stored hardness reproduces the falloff);
  //imported tips are ensured-decoded and returned (null until decode lands).
  B._resolveTip = function(tipId){
    for(var i = 0; i < B.tips.length; i++){
      if(B.tips[i].id === tipId){
        var d = B.tips[i];
        if(d.kind !== 'Imported') return null;
        _ensureTip(d); return d.tip || null;
      }
    }
    return null;
  };

  //Import one or more image files as brush tips. Each becomes an 'Imported'
  //descriptor decoded in-browser (no disk round-trip), appended to the registry.
  //Returns the count queued; fires onTipsChanged as each resolves.
  B.importBrushFiles = function(fileList){
    var files = Array.prototype.slice.call(fileList || []);
    var added = 0;
    files.forEach(function(file){
      if(!/^image\//.test(file.type)) return;
      added++;
      var desc = { id:'upload-' + (B._uploadSeq = (B._uploadSeq||0) + 1),
                   name: file.name.replace(/\.[^.]+$/, ''), kind:'Imported' };
      B.tips.push(desc); _tipsChanged();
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
  B.setMode = function(mode){ B.ui.mode = mode; _syncCameraControls(); };
  B.setTool = function(toolId){
    B.ui.toolId = toolId;
    //Switching tools clears the clone source (the next Clone session starts fresh).
    B._cloneSource = null; B._cloneSnapshot = null;
    _syncCameraControls(); _updateCloneMarker();
  };
  B.setToolValues = function(toolValues){
    B.ui.toolValues = toolValues || {};
    _selectedTip();   //warm the tip decode so it's ready by the time a stroke lands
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

  //--- scene mount + director hookup ------------------------------------------
  B.mountScene = function(stageEl){
    if(B._mounted) return; B._mounted = true;
    //vr-mode-ui disabled → no fullscreen/VR goggle button (this is a 2D editor).
    //No fps-counter / aland-stats / aland-debug-render here: those are runtime
    //diagnostics, not editor chrome. The camera is parked high and pitched well
    //down so it looks AT the terrain — with look-controls stripped for brush
    //tools a horizon-facing camera would make every raycast miss the ground.
    stageEl.insertAdjacentHTML('beforeend',
      '<a-scene embedded vr-mode-ui="enabled: false" background="color: #87ceeb" ' +
        'fog="type: exponential; color: #87ceeb; density: 0.0005">' +
        '<a-land-terrain src="/examples/test-world/map.json"></a-land-terrain>' +
        '<a-camera position="2048 480 2560" rotation="-44 0 0" ' +
          'wasd-controls="acceleration: 200" aland-fly-controls="speed: 120" ' +
          'aland-cam-clamp="margin: 8"></a-camera>' +
      '</a-scene>');
    B._scene = stageEl.querySelector('a-scene');
    //A-Frame sizes its canvas to the container at mount; if the pane wasn't laid
    //out yet the canvas comes up 0×0 (blank, and NDC math divides by zero → every
    //click misses). Nudge a resize once the scene has rendered.
    B._scene.addEventListener('loaded', _forceResize);
    _waitForDirector();
    _attachPointer(stageEl);
  };

  function _forceResize(){
    var fire = function(){
      try{ if(B._scene && B._scene.resize) B._scene.resize(); }catch(_){}
      window.dispatchEvent(new Event('resize'));
    };
    requestAnimationFrame(fire);
    setTimeout(fire, 250);
  }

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
  //material picker + Assets panel. Returns [{ name, index, tiling, hasHeight }].
  B.getMaterials = function(){
    var d = B.director, lib = d && d.materialLibrary;
    if(!lib || !lib.materials) return [];
    return lib.materials.map(function(m, i){
      return { name: m.name, index: i, tiling: (m.tiling != null ? m.tiling : 8), hasHeight: !!m.height };
    });
  };

  function _waitForDirector(){
    var land = B._scene && B._scene.querySelector('a-land-terrain');
    var cam = B._scene && B._scene.querySelector('a-camera');
    var comp = land && land.components && land.components['land-terrain'];
    if(!comp || !comp.api){ setTimeout(_waitForDirector, 50); return; }
    B.director = comp.api.getDirector();
    B.cameraEl = cam;
    B.history = new ALand.core.History(200);
    _syncCameraControls();
    console.info('[a-land editor] director + camera ready');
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
      invert: e.shiftKey,
      params: params
    };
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
    //Clone tool: hand the kernel the source anchor + the frozen source snapshot
    //for this drag (see stamp.js / buildCloneSource). Absent → kernel no-ops.
    if(B.ui.toolId === 'stamp' && B._cloneSource && B._cloneSnapshot){
      opts.cloneSource = B._cloneSource;
      opts.cloneSourceSnapshot = B._cloneSnapshot;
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
    var squareness = (typeof tv.square === 'number') ? tv.square / 100 : 0;
    var rotate = tip ? ((tv.rotate || 0) / 360) * Math.PI * 2 : 0;
    var key = desc.id + ':' + hardness + ':' + squareness + ':' + (tip ? 't' : 'p') + ':' + rotate;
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
    B._cursorFill.visible = _strokeActive();
  }
  function _updateCursor(worldX, worldZ){
    _ensureCursor(); if(!B._cursor) return;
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
    B._cursor.visible = _strokeActive();
    _updateCursorFill(worldX, worldZ, r);
  }
  function _hideCursor(){ if(B._cursor) B._cursor.visible = false; if(B._cursorFill) B._cursorFill.visible = false; }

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
    var cx = B._cloneSource.x, cz = B._cloneSource.z;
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

  function _attachPointer(stageEl){
    var session = null;   //{patches:[]} during a left-drag paint
    var look = null;      //{x,y} during a middle/right-drag camera look

    function canvas(){ return stageEl.querySelector('canvas'); }

    function dab(e){
      var c = canvas(); if(!c) return;
      var n = _ndc(c, e); if(!n.inside) return;
      var hit = B.director.raycastTerrain(n.x, n.y);
      if(B._debug && !session._logged){
        session._logged = true;
        console.info('[a-land editor] stroke: tool=' + B.ui.toolId +
          ' brush=' + _isBrushTool() + ' hit=' + (hit ? (hit.worldX.toFixed(0)+','+hit.worldZ.toFixed(0)) : 'MISS') +
          ' patches=' + (B.director.patches ? B.director.patches.length : 0));
      }
      if(!hit) return;
      _updateCursor(hit.worldX, hit.worldZ);
      //Clone tool needs a source. Freeze a full-res copy of the source
      //neighbourhood on the first dab of the drag; bail if no source is set yet.
      if(B.ui.toolId === 'stamp'){
        if(!B._cloneSource){
          if(B._debug && !session._warnedNoSrc){ session._warnedNoSrc = true;
            console.warn('[a-land editor] Clone: Shift-click terrain to set a source first.'); }
          return;
        }
        if(!B._cloneSnapshot){
          var rr = B.paramMap.radius(B.ui.toolValues || {});
          B._cloneSnapshot = B.director.getBrushEngine().buildCloneSource(
            B._cloneSource.x, B._cloneSource.z, rr);
        }
      }
      var opts = _strokeOpts(hit, e);
      //Texture-layer strokes paint COVERAGE, not the live height tiles. The committed
      //result is still produced by the op log + TextureCompositor on recompute, but for a
      //LIVE preview we fold the in-flight dabs into the splat on the GPU as they land
      //(B._previewTextureDab, wired by layer-bridge). The op log stays the authoring truth;
      //the preview is a transient, op-log-free fold that the release recompute supersedes.
      if(!(B._isTextureStroke && B._isTextureStroke())){
        var cmd = B.director.paintStroke(opts);
        if(cmd && cmd.patches){ for(var i = 0; i < cmd.patches.length; i++) session.patches.push(cmd.patches[i]); }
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
          radius: opts.radius, strength: opts.strength, invert: !!opts.invert,
          hardness: opts.hardness, squareness: opts.squareness, params: opts.params,
          tipId: _activeTipDesc().id,
          matIdx: (B.ui.toolValues && B.ui.toolValues.matIdx) || 0
        };
      }
      session.dabs.push({ worldX: hit.worldX, worldZ: hit.worldZ, rotation: opts.tipRotation || 0 });
    }

    //Middle- or right-drag = free-look (WASD/EQ move; left-drag paints). Brush
    //tools strip look-controls, so the camera is otherwise static — this gives
    //orbit-free flythrough look without fighting the paint gesture.
    function look_apply(e){
      var dx = e.clientX - look.x, dy = e.clientY - look.y;
      look.x = e.clientX; look.y = e.clientY;
      var rot = B.cameraEl.getAttribute('rotation');
      B.cameraEl.setAttribute('rotation', {
        x: Math.max(-89, Math.min(89, rot.x - dy * 0.18)),
        y: rot.y - dx * 0.18,
        z: 0
      });
    }
    stageEl.addEventListener('contextmenu', function(e){ e.preventDefault(); });

    //Left-drag paints; brush tools no longer stopPropagation so move events keep
    //flowing. We capture the pointer so a drag that leaves the canvas keeps going.
    stageEl.addEventListener('pointerdown', function(e){
      if((e.button === 1 || e.button === 2) && B.cameraEl){
        e.preventDefault();
        look = { x: e.clientX, y: e.clientY };
        try{ canvas().setPointerCapture(e.pointerId); }catch(_){}
        return;
      }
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
        if(sh){ B._cloneSource = {x: sh.worldX, z: sh.worldZ}; B._cloneSnapshot = null; _updateCloneMarker(); }
        return;
      }
      e.preventDefault();
      session = {patches: [], dabs: [], meta: null};
      try{ canvas().setPointerCapture(e.pointerId); }catch(_){}
      dab(e);
    }, {capture: true});

    stageEl.addEventListener('pointermove', function(e){
      if(look && B.cameraEl){ look_apply(e); return; }
      if(!B.director) return;
      var c = canvas(); if(!c) return;
      var n = _ndc(c, e);
      //Live hover read for the HUD + 3D cursor (only when not mid-stroke).
      if(!session){
        var h = n.inside ? B.director.raycastTerrain(n.x, n.y) : null;
        if(B.onHover) B.onHover(h ? h.point : null);
        if(h) _updateCursor(h.worldX, h.worldZ); else _hideCursor();
        _updateCloneMarker();   //keep the source ring hugging terrain as tiles load
      }
      if(session && _strokeActive()) dab(e);
    }, {capture: true});

    stageEl.addEventListener('pointerleave', _hideCursor);

    function endStroke(e){
      if(look && (e.button === 1 || e.button === 2)){ look = null; return; }
      if(!session) return;
      var patches = session.patches, meta = session.meta, dabs = session.dabs; session = null;
      B._cloneSnapshot = null;   //next clone drag re-freezes from the same source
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
  }

  //One drag = one undo step. Patches replay forward on redo, reverse on undo, so
  //overlapping dabs restore the true pre-drag state.
  function _sessionCommand(patches){
    return {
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
  B.doBake = function(){
    return ALandEditor.bake(B.director).then(function(n){ if(B.onChange) B.onChange(); return n; });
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
    var a = document.activeElement;
    if(!a || a === document.body) return;
    var t = a.tagName, ty = (a.type || '').toLowerCase();
    var isText = t === 'TEXTAREA' ||
      (t === 'INPUT' && /^(text|number|search|email|url|password|tel)$/.test(ty)) ||
      a.isContentEditable;
    if(!isText && a.blur) a.blur();
  }, true);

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
      B.doSave().then(function(){ console.info('[a-land editor] saved project (layers.json)'); })
        ['catch'](function(err){ console.error('[a-land editor] save failed:', err); });
    }
  });
})();
