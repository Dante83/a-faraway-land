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
  B.setMode = function(mode){ B.ui.mode = mode; if(B._cancelObjectPath) B._cancelObjectPath(); if(B._clearObjectPreview) B._clearObjectPreview(); _syncCameraControls(); };
  B.setTool = function(toolId){
    B.ui.toolId = toolId;
    //Switching tools clears the clone source (the next Clone session starts fresh), any
    //in-progress Path, and the hover ghost. Scale-marker gizmos are LEFT in place (a persistent
    //size reference while you switch to Place/Line and build next to them) — cleared on mode exit.
    B._cloneSource = null; B._cloneSnapshot = null;
    if(B._cancelObjectPath) B._cancelObjectPath();
    if(B._clearObjectPreview) B._clearObjectPreview();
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
  //material picker + Assets panel. Returns [{ name, index, tiling, hasHeight, folder, maps,
  //normalFlipY, ormRouting, thumb }]. `maps` flags which source maps the material has (for
  //the Edit form's slot prefill); `thumb` is the cached preview ball if already rendered
  //(else null — call getMaterialThumb(index) to render lazily).
  B.getMaterials = function(){
    var d = B.director, lib = d && d.materialLibrary;
    if(!lib || !lib.materials) return [];
    return lib.materials.map(function(m, i){
      var s = m._sources || {};
      return {
        name: m.name, index: i, tiling: (m.tiling != null ? m.tiling : 8), hasHeight: !!m.height,
        folder: (m.folder != null ? m.folder : null),
        maps: { albedo: !!s.albedo, normal: !!s.normal, orm: !!s.orm, height: !!m.height, emissive: !!m.emissive },
        normalFlipY: !!m._normalFlipY, ormRouting: m._ormRouting || null,
        thumb: m.thumb || null
      };
    });
  };

  //--- Minimap preview data --------------------------------------------------
  //Read-only samplers the right-panel PREVIEW canvas uses to draw a top-down
  //relief of the world, tint a texture layer's paint, and dot-plot object
  //instances. Everything reads the live director caches; nothing is mutated.

  //World footprint [w, h] in metres (origin 0,0), or null until the map loads.
  B.getWorldSize = function(){
    var d = B.director;
    return (d && d.mapJson && d.mapJson.bounds && d.mapJson.bounds.size) || null;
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
    var vr = (d.mapJson.bounds.verticalRange) || [0, 1];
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
  B.sampleCoverageGrid = function(layerId, n){
    var d = B.director;
    if(!d || !layerId || !window.ALand || !ALand.core) return null;
    var lc = d._texLayerCache, entry = lc && lc[layerId];
    if(!entry || !entry.tiles) return null;
    var size = B.getWorldSize(); if(!size) return null;
    var tileMath = ALand.core.tileMath, tiles = entry.tiles;
    var ssrc = d.splatSource || d.heightSource;
    var tileSize = ssrc.tileSize, maxLod = ssrc.maxLod;
    n = n | 0; if(n < 8) n = 128;
    var out = new Float32Array(n * n), sx = size[0], sz = size[1];
    for(var j = 0; j < n; j++){
      var wz = (j + 0.5) / n * sz;
      for(var i = 0; i < n; i++){
        var wx = (i + 0.5) / n * sx, v = 0;
        for(var lod = 0; lod <= maxLod; lod++){
          var tp = tileMath.worldToTile(wx, wz, lod, tileSize);
          var t = tiles[tileMath.tileId(lod, tp.x, tp.y)];
          if(t){
            var b = tileMath.tileBounds(tp.x, tp.y, lod, tileSize);
            var u = (wx - b.minX) / (b.maxX - b.minX), w = (wz - b.minZ) / (b.maxZ - b.minZ);
            var px = Math.min(t.width - 1,  Math.max(0, Math.round(u * (t.width - 1))));
            var py = Math.min(t.height - 1, Math.max(0, Math.round(w * (t.height - 1))));
            v = t.data[py * t.width + px];
            break;
          }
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
    var cov = tex.fill ? null : B.sampleCoverageGrid(layerId, n);   //fill → coverage is 1 everywhere
    if(!tex.fill && !cov) cov = null;                                //nothing painted yet
    var mask = null, mspec = L.normalizeMask(tex.mask);
    if(L.maskActive(mspec)){
      var heights = B.sampleHeightGrid(n), size = B.getWorldSize();
      if(heights && size){
        var vr = d.mapJson.bounds.verticalRange || [0, 1];
        mask = L.LayerMask.compute(mspec, heights,
          { width: n, height: n, spacingWorld: size[0] / n, vScale: (vr[1] - vr[0]) || 1 });
      }
    }
    var out = new Float32Array(n * n);
    for(var k = 0; k < out.length; k++){
      var a = tex.fill ? 1 : (cov ? (cov[k] || 0) : 0);
      out[k] = a * (mask ? mask[k] : 1);
    }
    return out;
  };

  //An objects layer's placed instances ([{x, z, scale, rotation}, ...]). Empty
  //array today — ObjectScatter is a stub — but the minimap dot-plots whatever lands here.
  B.getLayerInstances = function(layerId){
    var l = B.layers && B.layers._stack ? B.layers._stack.find(layerId) : null;
    return (l && l.objects && l.objects.instances) || [];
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
  //NOTE: this is GLOBAL, not per-layer. Plain sculpts take the compositor's fast path and
  //never populate the per-layer cache, so there's no reliable LIVE per-layer breakdown —
  //'delta' therefore reflects ALL terrain edits, not just one layer's. We read the live
  //heightCache + _compBase only, so edits appear the instant they're painted. `layerIds` is
  //kept for signature stability (and future per-layer isolation) but unused here.
  B.sampleTerrainIsolation = function(layerIds, n, mode){
    var d = B.director;
    if(!B._heightReady()) return null;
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
    if(!lib){ console.warn('[a-land editor] importMaterial: no material library yet'); return Promise.resolve(null); }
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
        console.warn('[a-land editor] importMaterial: no usable maps'); return null;
      }
      var index = lib.addMaterial(
        { name: spec.name, tiling: spec.tiling, heightBlend: spec.heightBlend, folder: spec.folder != null ? spec.folder : null },
        { albedo: albedo, normal: normal, orm: orm, height: height, emissive: emissive },
        { normalFlipY: !!spec.normalFlipY, ormRouting: orm ? spec.ormRouting : null }
      );
      d.refreshMaterials();
      var m = lib.materials[index];
      if(B.onChange) B.onChange();
      return { name: m.name, index: index };
    });
  };

  //Re-author an existing material (the editor's "Update"). Decodes any newly-picked files
  //(unchanged slots stay null → the runtime reuses the material's retained source) and
  //rewrites that layer in place, keeping its index so painted splat refs stay valid. spec =
  //{ index, tiling, folder, normalFlipY, ormRouting, files:{ albedo, normal, orm, height,
  //ao, rough, metal, emissive } }. Returns Promise<{ name, index } | null>.
  B.updateMaterial = function(spec){
    spec = spec || {}; var files = spec.files || {};
    var d = B.director, lib = d && d.materialLibrary;
    if(!lib || !lib.updateMaterial){ console.warn('[a-land editor] updateMaterial: no library'); return Promise.resolve(null); }
    if(spec.index == null || !lib.materials[spec.index]){ console.warn('[a-land editor] updateMaterial: bad index'); return Promise.resolve(null); }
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
        { tiling: spec.tiling, heightBlend: spec.heightBlend, folder: spec.folder },
        { albedo: albedo, normal: normal, orm: orm, height: height, emissive: emissive },
        { normalFlipY: !!spec.normalFlipY, ormRouting: orm ? spec.ormRouting : undefined }
      );
      d.refreshMaterials();
      var m = lib.materials[spec.index];
      if(B.onChange) B.onChange();
      return { name: m.name, index: spec.index };
    });
  };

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
      catch(err){ console.warn('[a-land editor] material preview failed:', err); }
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
        catch(e){ console.warn('[a-land editor] MaterialPreview init failed:', e); }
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
    setConfig:   function(id, patch){ var r = this._get().setConfig(id, patch); if(B._refreshObjects) B._refreshObjects(); return r; },
    setFolder:   function(id, folderId){ return this._get().setFolder(id, folderId); },
    analyzeSplit:function(id){ return this._get().analyzeSplit(id); },
    splitAsset:  function(id, spec){ return this._get().splitAsset(id, spec); },
    loadColliderMesh: function(id, file, cb){ return this._get().loadColliderMesh(id, file, cb); },
    countMeshTris: function(file, cb){ return this._get().countMeshTris(file, cb); },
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

  //Session-only object folders (parity with B.materialFolders). Deleting a folder unfiles
  //its objects rather than deleting them. Persistence to project.json is a later pass.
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

  //Live, INTERACTIVE object viewport (drag to orbit, scroll to zoom, play clips) for the
  //object browser's preview pane. Owns one persistent ObjectPreview instance; React mounts
  //it while the browser is open and points it at the selected asset via setObject(id).
  B.objectPreview = {
    _inst: null,
    _get: function(){
      if(!this._inst && ALand.runtime && ALand.runtime.ObjectPreview){
        try { this._inst = new ALand.runtime.ObjectPreview(); }
        catch(e){ console.warn('[a-land editor] ObjectPreview init failed:', e); }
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
    resume:    function(){ if(this._inst) this._inst.resume(); }
  };

  //--- Heightmap asset library (browse + import) ------------------------------
  //Heightmaps are 24-bit/grey PNGs. This is a light in-bridge library (no runtime class
  //needed — no GL): it decodes each image for a preview + reads its dimensions. Applying a
  //heightmap to the live terrain is deferred (terrain base loads from map.json).
  B.heightmaps = {
    assets: [],
    _subs: [],
    _seq: 0,
    _emit: function(){ this._subs.slice().forEach(function(fn){ try { fn(); } catch(e){} }); },
    subscribe: function(fn){ this._subs.push(fn); var self = this; return function(){ var i = self._subs.indexOf(fn); if(i >= 0) self._subs.splice(i, 1); }; },
    getAssets: function(){ return this.assets; },
    importFiles: function(fileList){
      var self = this;
      var files = Array.prototype.slice.call(fileList || []);
      var n = 0;
      files.forEach(function(file){
        if(!/^image\//.test(file.type) && !/\.(png|tif|tiff|raw|exr)$/i.test(file.name)) return;
        n++;
        var asset = { id: 'hm-' + (++self._seq), name: file.name.replace(/\.[^.]+$/, ''),
                      kind: 'Imported', url: URL.createObjectURL(file), file: file,
                      width: 0, height: 0, preview: null, _failed: false };
        self.assets.push(asset); self._emit();
        var img = new Image();
        img.onload = function(){
          asset.width = img.naturalWidth; asset.height = img.naturalHeight;
          //Downscaled grayscale-ish preview for the gallery card.
          try {
            var s = 96, c = document.createElement('canvas'); c.width = c.height = s;
            c.getContext('2d').drawImage(img, 0, 0, s, s);
            asset.preview = c.toDataURL('image/png');
          } catch(e){ /* tainted/oversized — leave preview null */ }
          URL.revokeObjectURL(asset.url); self._emit();
        };
        img.onerror = function(){ asset._failed = true; URL.revokeObjectURL(asset.url); self._emit(); };
        img.src = asset.url;
      });
      return n;
    }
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
    //Object tools (place/erase) want the ring to show the placement point / erase radius. Line,
    //Path and the Scale Marker have no radius, so the big ring is meaningless → show a precise
    //crosshair at the exact point instead.
    var isPointTool = B.ui.mode === 'objects' && (B.ui.toolId === 'line' || B.ui.toolId === 'path' || B.ui.toolId === 'scaleref');
    B._cursor.visible = (_strokeActive() || _isObjectTool()) && !isPointTool;
    _updateCursorFill(worldX, worldZ, r);
    _updatePointMarker(worldX, worldZ, isPointTool);
    _updatePathOverlay();   //show stored vector paths while the Line/Path tool is active
  }
  function _hideCursor(){ if(B._cursor) B._cursor.visible = false; if(B._cursorFill) B._cursorFill.visible = false; if(B._pointMarker) B._pointMarker.visible = false; }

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

  //--- objects: tools + scale-marker gizmo ------------------------------------
  //The Objects-mode placement tools (Single / Erase / Scale Marker). They don't author the
  //height/coverage fields, so they bypass the brush kernel path: a pointer gesture turns
  //into an instance op (place/erase, filed by layer-bridge) or a transient reference gizmo.
  var OBJECT_TOOLS = { place: 1, erase: 1, scaleref: 1, line: 1, path: 1, scatter: 1 };
  function _isObjectTool(){ return B.ui.mode === 'objects' && !!OBJECT_TOOLS[B.ui.toolId]; }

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
      tiltX: tiltX || 0, tiltZ: tiltZ || 0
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
    if(!assetId){ if(B._debug) console.warn('[a-land editor] Place: import an object first (Object Library).'); return; }
    var ti = _sampleTilt(tv);
    if(B._placeObject) B._placeObject(_newInstance(assetId, hit.worldX, hit.worldZ, _sampleScale(tv), Math.random() * Math.PI * 2, tv.alignNorm === 'Normal', ti[0], ti[1]));
  }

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

  //--- scatter brush ----------------------------------------------------------
  //Scatter paints a blue-noise field of instances under the brush: each drag dab darts random
  //points in its disk, keeping any that clear a density-derived min-spacing from already-placed
  //points (a spatial-grid lookup keeps that O(1)). Each kept point draws a weighted asset from
  //the layer palette (or the single active asset), with per-instance scale/yaw/tilt jitter. The
  //whole stroke accumulates, previews as red ghosts, and commits as ONE 'scatter' place op.
  function _scatterParams(){
    var tv = B.ui.toolValues || {};
    var radius = B.paramMap.radius(tv);
    var density = (typeof tv.density === 'number') ? tv.density : 45;   //0..100
    var minSpacing = Math.max(0.4, radius * (0.6 - 0.5 * (density / 100)));
    return { radius: radius, minSpacing: minSpacing };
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
  //returned fn(x,z) → 0..1 reads the surface under (x,z) (height/slope/aspect/curvature); callers
  //gate placement by `random() < weight`, so a feathered mask thins density at its edges.
  function _objectMaskSampler(){
    var spec = B._activeObjectMask ? B._activeObjectMask() : null;
    var LM = ALand.runtime.layers && ALand.runtime.layers.LayerMask;
    if(!spec || !LM || !LM.weightAtPoint || !B.director) return null;
    var d = B.director, vr = (d.mapJson && d.mapJson.bounds && d.mapJson.bounds.verticalRange) || [0, 1];
    var opts = { vr0: vr[0], vRange: (vr[1] - vr[0]) || 1, epsilon: 2.0 };
    var gh = function(px, pz){ return d.getHeightAt(px, pz); };
    return function(x, z){ return LM.weightAtPoint(spec, gh, x, z, opts); };
  }

  //Binary brush-shape test (imported tip or round↔square metric) relative to a dab centre — so
  //Scatter respects the chosen brush footprint instead of always darting a plain disk.
  function _shapeContains(shape, dx, dz, radius){
    if(!shape) return true;
    if(shape.tip && shape.tip.weight) return shape.tip.weight(dx, dz, radius) > 0.15;
    return ALand.runtime.tools.shapeNd(dx / radius, dz / radius, shape.squareness || 0) < 1;
  }
  function _scatterTooClose(sess, x, z){
    var ms = sess.minSpacing, ms2 = ms * ms, cx = Math.floor(x / ms), cz = Math.floor(z / ms);
    for(var gx = cx - 1; gx <= cx + 1; gx++) for(var gz = cz - 1; gz <= cz + 1; gz++){
      var cell = sess.grid[gx + ',' + gz]; if(!cell) continue;
      for(var i = 0; i < cell.length; i++){ var dx = cell[i][0] - x, dz = cell[i][1] - z; if(dx * dx + dz * dz < ms2) return true; }
    }
    return false;
  }
  //Throw darts for one dab; append accepted instances to the stroke session.
  function _scatterDab(sess, hit){
    var tv = B.ui.toolValues || {}, radius = sess.radius, ms = sess.minSpacing;
    var rotVar = (typeof tv.rotVar === 'number') ? tv.rotVar : 360;   //degrees of yaw spread
    var darts = Math.min(48, Math.max(4, Math.round((radius * radius) / (ms * ms))));
    for(var d = 0; d < darts && sess.instances.length < 8000; d++){
      var a = Math.random() * Math.PI * 2, rr = Math.sqrt(Math.random()) * radius;
      var x = hit.worldX + Math.cos(a) * rr, z = hit.worldZ + Math.sin(a) * rr;
      if(sess.shape && !_shapeContains(sess.shape, x - hit.worldX, z - hit.worldZ, radius)) continue;
      if(sess.mask){ var mw = sess.mask(x, z); if(mw <= 0 || Math.random() >= mw) continue; }   //surface mask gate
      if(_scatterTooClose(sess, x, z)) continue;
      var entry = _resolveEntryAsset(_pickScatterEntry()); if(!entry || !entry.assetId) continue;
      var ti = _sampleTilt(tv);
      var yaw = (rotVar > 0) ? (Math.random() * 2 - 1) * (rotVar * Math.PI / 180) : 0;
      sess.instances.push(_newInstance(entry.assetId, x, z, _scatterScale(entry, tv), yaw, false, ti[0], ti[1]));
      var key = Math.floor(x / ms) + ',' + Math.floor(z / ms);
      (sess.grid[key] = sess.grid[key] || []).push([x, z]);
    }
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
    var pathSession = null;//{points:[]} during a multi-click Path (persists across clicks)
    var scatterSession = null;//{instances:[], grid:{}, radius, minSpacing} during a Scatter drag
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

    //Objects mode: a left-down is a placement gesture, not a brush stroke. Place drops one
    //instance per click; Erase starts a brushed drag that deletes instances on release; Scale
    //Marker drops the reference gizmo.
    function objectDown(e){
      var c = canvas(); if(!c) return;
      var n = _ndc(c, e); if(!n.inside) return;
      var hit = B.director.raycastTerrain(n.x, n.y);
      if(!hit) return;
      _updateCursor(hit.worldX, hit.worldZ);
      if(B.ui.toolId === 'place')        _placeObjectAt(hit);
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
        var sp = _scatterParams();
        scatterSession = { instances: [], grid: {}, radius: sp.radius, minSpacing: sp.minSpacing, shape: _eraseShape(), mask: _objectMaskSampler() };
        _scatterDab(scatterSession, hit);
        if(B._previewObjects) B._previewObjects(scatterSession.instances);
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
      //Objects-mode placement tools: handle the gesture here (no brush kernel involved).
      if(e.button === 0 && B.director && _isObjectTool()){ e.preventDefault(); objectDown(e); return; }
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
      //Scatter drag: keep darting points under the brush, previewing the growing field.
      if(scatterSession){
        var sh = n.inside ? B.director.raycastTerrain(n.x, n.y) : null;
        if(sh){
          _scatterDab(scatterSession, sh);
          _updateCursor(sh.worldX, sh.worldZ);
          if(B._previewObjects) B._previewObjects(scatterSession.instances);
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
      //Path in progress: rubber-band the next segment from the last point to the cursor.
      if(pathSession){
        var ph = n.inside ? B.director.raycastTerrain(n.x, n.y) : null;
        if(ph){
          _updateCursor(ph.worldX, ph.worldZ);
          if(B._previewObjects) B._previewObjects(_lineInstances(_curvePoints(pathSession.points.concat([{ x: ph.worldX, z: ph.worldZ }]))));
        }
        return;
      }
      //Live hover read for the HUD + 3D cursor (only when not mid-stroke).
      if(!session){
        var h = n.inside ? B.director.raycastTerrain(n.x, n.y) : null;
        if(B.onHover) B.onHover(h ? h.point : null);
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
      }
      if(session && _strokeActive()) dab(e);
    }, {capture: true});

    stageEl.addEventListener('pointerleave', function(){
      _hideCursor();
      //Drop the hover ghost when the pointer leaves the canvas (but keep an in-progress
      //Line drag / Path / Erase preview alive — those own their own lifecycle).
      if(!session && !objSession && !lineSession && !pathSession && B._clearObjectPreview) B._clearObjectPreview();
    });

    function endStroke(e){
      if(look && (e.button === 1 || e.button === 2)){ look = null; return; }
      //Finish an objects Erase drag: delete the brushed instances in one undoable op.
      if(objSession){
        var od = objSession.dabs, orad = objSession.radius, oshape = objSession.shape; objSession = null;
        if(B._eraseObjects && od.length) B._eraseObjects(od, orad, oshape);
        if(B.onChange) B.onChange();
        return;
      }
      //Finish a Scatter drag: commit the whole scattered field as one op.
      if(scatterSession){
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

    //Path: double-click commits the polyline (the second click's point is absorbed by the
    //on-top dedupe in objectDown). Enter commits, Escape cancels — handled in keydown below.
    stageEl.addEventListener('dblclick', function(e){
      if(pathSession){ e.preventDefault(); finishPath(); }
    }, {capture: true});
    window.addEventListener('keydown', function(e){
      if(!pathSession) return;
      var t = e.target; if(t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return;
      if(e.key === 'Enter'){ e.preventDefault(); finishPath(); }
      else if(e.key === 'Escape'){ e.preventDefault(); cancelPath(); }
    });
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
