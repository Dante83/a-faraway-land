//bridge/cursor.js — Pointer → stroke plumbing and the 3D brush cursor / markers / overlays.
//
//One of the editor/src/bridge/*.js parts (load order: editor/index.html). Names shared between
//parts go through the private namespace P (= ALandEditor._bridge); see bridge/core.js.

window.ALandEditor = window.ALandEditor || {};

(function(){
  var B = window.ALandEditor;
  var P = B._bridge = B._bridge || {};

  //Used by other bridge parts, which reach them as P.<name> (see bridge/core.js).
  P._hideCursor = _hideCursor;
  P._ndc = _ndc;
  P._pivotIsCursor = _pivotIsCursor;
  P._selUsesCursor = _selUsesCursor;
  P._strokeOpts = _strokeOpts;
  P._updateCloneMarker = _updateCloneMarker;
  P._updateCursor = _updateCursor;
  P._updatePivotMarker = _updatePivotMarker;
  P._updateRouteOverlay = _updateRouteOverlay;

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
        var desc = P._activeTipDesc() || {};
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
      field: P._fieldForStroke(),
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
    //A terrain layer that folds with an absolute blend: level tools (flatten to a height) set
    //the level instead of pulling toward it — see flatten.js. 'pull' = the live preview form.
    var al = B.layers && B.layers.getActiveLayer ? B.layers.getActiveLayer() : null;
    if(al && al.kind === 'terrain' && al.blend && al.blend !== 'add') opts.absolute = 'pull';
    //Paint Bucket: the fill's own record (TextureCompositor._bucketFill). Its presence is what
    //tells the replay this op's amount + erase are meant — legacy bucket ops lack it and
    //always flood to full. Shift-click empties instead of filling.
    if(B.ui.mode === 'paint' && B.ui.toolId === 'bucket') opts.fill = _fillRecord(tv, e);
    //Procedural hardness: the live Hardness slider (tv.hardness %, 0 soft → 1 hard)
    //when present, else the selected tip's preset. Ignored when an imported tip
    //overrides the falloff below.
    var desc = P._activeTipDesc();
    opts.hardness = (typeof tv.hardness === 'number') ? (tv.hardness / 100) : (desc.hardness || 0);
    //Procedural squareness (round→square); live "square" slider %, else 0. Ignored
    //when an imported tip is selected (its image defines the shape).
    opts.squareness = (typeof tv.square === 'number') ? (tv.square / 100) : 0;
    //Imported tip selected and decoded → shape the stroke by its image (overrides
    //hardness). Not yet decoded → silently stays procedural for this dab.
    var tip = P._selectedTip();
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
    //Canvas row 0 is brush z = -1 and the grid's first row of vertices is z = -r, so the texture
    //must NOT be flipped (CanvasTexture defaults flipY = true, which mirrored every imported tip
    //top-to-bottom in the preview while the stamp itself was right).
    B._cursorFillTex.flipY = false;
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
    var tv = B.ui.toolValues || {}, desc = P._activeTipDesc(), tip = P._selectedTip();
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
    B._cursorFill.visible = P._strokeActive() || (B.ui.mode === 'objects' && (B.ui.toolId === 'erase' || B.ui.toolId === 'scatter'));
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
    var sq = (!P._selectedTip() && typeof tv.square === 'number') ? tv.square / 100 : 0;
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
    var isBedBrush = P._isBedTool() && B.ui.toolId !== 'bedFill';
    var picking = _pickArmed();
    _setPickCursor(picking);
    B._cursor.visible = (P._strokeActive() || P._isObjectTool() || isWaterBrush || isNavBrush || isBedBrush) && !isPointTool && !picking;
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
  B.setPivotCursor = function(x, z, y){
    B._pivotCursor = { x: x, z: z, y: (y != null && isFinite(y)) ? y : null };
    var tid = B.ui.toolId, tools = (tid === 'rotate' || tid === 'scale') ? [tid] : ['rotate', 'scale'];
    tools.forEach(function(t){ if(B.patchToolValues) B.patchToolValues(t, { pivot: 'Cursor' }); });
    //React's patch lands a frame later; the current tool's values must flip NOW for the gizmo.
    if(tools.indexOf(tid) >= 0) B.ui.toolValues = Object.assign({}, B.ui.toolValues, { pivot: 'Cursor' });
    _updatePivotMarker();
    if(B.updateSelectionGizmo) B.updateSelectionGizmo();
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
                                        : (!!(typeof P.SEL !== 'undefined' && P.SEL[B.ui.mode]) && _selUsesCursor()));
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
    s += ';sel:' + P._routeSelIds().join(',');
    s += ';nd:' + ((B.routeSelection && B.routeSelection.nodeIndex != null) ? B.routeSelection.nodeIndex : '');
    //The line is drawn FROM each route's solve and the node handles from the ground, so a new
    //solve or a ground change has to redraw it too. Keyed on the defs alone, a line drawn while
    //the terrain was still folding (or on a solve that later re-solved) floated where that
    //ground had been for the rest of the session — the "thin blue line" up in the air.
    var hc = B.director && B.director.heightCache;
    s += ';sv:' + (B._routeSolveSeq || 0) + ';g0:' + (B._ground0Gen ? B._ground0Gen() : 0) +
         ';hc:' + (hc ? (hc.contentVersion || 0) : 0);
    return s;
  }
  function _updateRouteOverlay(){
    _ensureRouteOverlay(); if(!B._routeOverlay) return;
    var show = B.ui.mode === 'paths';
    B._routeOverlay.visible = show;
    if(B._routeNodeGroup) B._routeNodeGroup.visible = show;
    if(B._routeSelLine) B._routeSelLine.visible = false;
    if(!show){ B._routeSigCache = null; return; }
    var defs = B.routeDefs ? B.routeDefs() : {};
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
        if(def.closed && live.length >= 3) groundLine(out, live[live.length - 1], live[0]);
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
        if(def.closed && pts.length >= 3) groundLine(out, pts[pts.length - 1], pts[0]);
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
})();
