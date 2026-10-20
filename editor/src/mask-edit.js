//mask-edit — the SELECTED mask (B.maskEdit), painted directly on the terrain.
//
//Masks are their own chunk in the Layers panel: picking a mask row there ENTERS mask edit (the
//left rail switches to the Masks tools) and every brush stroke in the 3D viewport then paints
//that mask instead of a layer (brush deposits white, eraser — or Shift — paints black, the
//bucket fills the selection). Picking any layer row leaves it.
//
//RED = PAINTED. The overlay tints the ground red wherever the mask is white (where a layer
//using it comes through), clear where it is black. It shows while you work ON masks (a mask
//selected in the Masks chunk) and in the Masks view mode (over the clay map, shader channel
//mode 2, like Ambience). Working on anything else the ground stays clean — unless the viewer
//turns on View ▸ Display masks: then selecting a LAYER that links a mask shows a faint version
//(the mask as that layer applies it: invert + amount).
//
//The live dab and the replay are the SAME rasterizer (MaskRaster.applyStroke), so the grid
//painted during the drag IS the replayed result: on release the op is filed into the mask's
//own log and that grid is promoted straight into the evaluation cache (no second replay).
//Texture users re-fold the dab footprint while you drag; terrain users re-fold on release
//(a mid-drag terrain fold is too heavy). Ctrl+Z while editing undoes the MASK's last stroke.
//
//The overlay reuses the terrain shader's bed-overlay channel, so no shader regen is needed.
//It and the ambience beds share that channel: layer-bridge's _updateBedPaintOverlay asks
//B.maskEdit.wantsOverlay() first and hands the channel over when a mask has it.
//
//Classic ES5. After mask-store.js (B.masks) and the bridge parts (B.addUndoRoute).

window.ALandEditor = window.ALandEditor || {};

(function(){
  var B = window.ALandEditor;
  var L = (window.ALand && ALand.runtime && ALand.runtime.layers) ? ALand.runtime.layers : null;
  if(!L || !L.MaskRaster || !B.masks) return;
  var MR = L.MaskRaster;

  var cur = null;            //{ maskId, layerAtEnter } — the selected mask; maskId null = the
                             //Masks ROOT row is selected (the toolbar's + / folder act on masks)
  var live = null;           //the in-flight stroke's grid: { maskId, grid, n, size, rect }
  var overlay = null;        //{ canvas, ctx, img, tex, n }
  var refreshT = 0;

  function _emit(){ if(B.masks && B.masks._emit) B.masks._emit(); if(B.onChange) B.onChange(); }

  //--- overlay ---------------------------------------------------------------------------------
  var EDIT_ALPHA = 150, PREVIEW_ALPHA = 70;
  var shown = null;          //what the overlay currently shows: { maskId, ref|null } or null

  function _mapView(){ return !!(B.ui && B.ui.viewMode === 'masks'); }

  //Red where the mask is white (painted), clear where it is black. `ref` (preview only) applies
  //a layer's invert/amount so the faint overlay shows the mask AS THAT LAYER USES IT.
  function _drawOverlay(grid, n, rect, ref){
    if(typeof THREE === 'undefined' || !B._pushBedOverlay) return;
    var size = B.getWorldSize(); if(!size) return;
    if(!overlay || overlay.n !== n){
      if(overlay && overlay.tex) overlay.tex.dispose();
      var c = document.createElement('canvas'); c.width = n; c.height = n;
      var ctx = c.getContext('2d');
      overlay = { n: n, canvas: c, ctx: ctx, img: ctx.createImageData(n, n), tex: null };
      rect = null;
    }
    var r = rect || [0, 0, n - 1, n - 1], px = overlay.img.data;
    var inv = !!(ref && ref.invert), amt = ref ? ref.amount : 1;
    var A = ref ? PREVIEW_ALPHA : EDIT_ALPHA;
    //The map view replaces the terrain look, so it can afford a fully opaque red.
    if(_mapView()) A = ref ? 150 : 230;
    for(var y = r[1]; y <= r[3]; y++) for(var x = r[0]; x <= r[2]; x++){
      var i = y * n + x, m = grid ? grid[i] : 0, o = i * 4;
      m = m < 0 ? 0 : (m > 1 ? 1 : m);
      if(ref){ if(inv) m = 1 - m; m = 1 - amt * (1 - m); }
      px[o] = 230; px[o + 1] = 40; px[o + 2] = 50;
      px[o + 3] = Math.round(m * A);
    }
    overlay.ctx.putImageData(overlay.img, 0, 0, r[0], r[1], r[2] - r[0] + 1, r[3] - r[1] + 1);
    if(!overlay.tex){
      overlay.tex = new THREE.CanvasTexture(overlay.canvas);
      overlay.tex.flipY = false;               //field order (row 0 = z 0), like the bed overlay
    }
    overlay.tex.needsUpdate = true;
    B._pushBedOverlay(overlay.tex, [0, 0], [size[0], size[1]], _mapView() ? 2 : 1);
  }

  //The mask a LAYER selection previews: the active layer's linked mask, for the chunks whose
  //layers can link one (terrain / texture / objects / ambience, layers and folders).
  function _previewRef(){
    if(!(B.ui && B.ui.displayMasks)) return null;
    if(!B.layers || !B.layers._stack || !B.layers.getActiveLayer) return null;
    var l = B.layers.getActiveLayer();
    if(!l || l.root || !L.maskRefActive(l.maskRef) || !B.masks.get(l.maskRef.id)) return null;
    var c = B.layers._stack.chunkOf(l);
    return (c === 'terrain' || c === 'texture' || c === 'objects' || c === 'bed') ? l.maskRef : null;
  }

  //Does a mask own the overlay channel right now? (layer-bridge's bed overlay yields to it.)
  //In the Masks view the answer is always yes — an empty map is still the masks' map.
  //EXCEPT while painting beds: the Ambience tools draw on the same channel, and a Masks view
  //left on from earlier would swallow every bed stroke (recorded, never shown). An explicitly
  //selected mask still wins — that is an edit in progress, not a leftover view.
  function _wants(){
    if(cur && cur.maskId) return true;
    if(B.ui && B.ui.mode === 'ambience') return false;
    return !!_previewRef() || _mapView();
  }

  //`force` redraws even when nothing it depends on changed (a live stroke drew over the canvas).
  function _show(maskId, e, ref, force){
    var key = (maskId || '') + '|' + (e ? e.sig : '') + '|' + (ref ? (ref.invert ? 1 : 0) + ':' + ref.amount : 'edit') + '|' + _mapView();
    if(!force && shown && shown.key === key) return;
    shown = { maskId: maskId, ref: ref, key: key };
    _drawOverlay(e ? e.grid : null, e ? e.n : 64, null, ref);
  }
  function _refreshOverlay(force){
    if(cur && cur.maskId){
      var e = B.masks.evaluate(cur.maskId);
      if(e) _show(cur.maskId, e, null, force);
      return;
    }
    var ref = cur ? null : _previewRef();
    if(ref){
      var pe = B.masks.evaluate(ref.id);
      if(pe){ _show(ref.id, pe, ref, force); return; }
    }
    if(_mapView()){ _show(null, null, null, force); return; }
    _clearOverlay();
  }
  function _clearOverlay(){
    if(!shown) return;
    shown = null;
    if(B._pushBedOverlay) B._pushBedOverlay(null, [0, 0], [1, 1], 0);
    if(B._updateBedPaintOverlay) B._updateBedPaintOverlay();   //hand the channel back to the beds
  }
  //Coalesce the bursts of layer/mask notifications (a slider drag) into one redraw per frame.
  var _refreshRaf = 0;
  function _scheduleRefresh(){
    if(_refreshRaf) return;
    _refreshRaf = requestAnimationFrame(function(){ _refreshRaf = 0; if(!live) _refreshOverlay(); });
  }

  //Texture tiles whose world rect meets a cell rect of the mask grid (the live re-fold scope).
  function _tilesInRect(r, n, size){
    var d = B.director, out = [];
    if(!d || !d.splatCache || !d.splatCache.map) return out;
    var cx = size[0] / n, cz = size[1] / n;
    var x0 = r[0] * cx, z0 = r[1] * cz, x1 = (r[2] + 1) * cx, z1 = (r[3] + 1) * cz;
    var ts = d.heightSource ? d.heightSource.tileSize : 256;
    d.splatCache.map.forEach(function(e, id){
      var t = e.tile; if(!t) return;
      var ext = ts * Math.pow(2, t.lod), bx = t.x * ext, bz = t.y * ext;
      if(bx <= x1 && bx + ext >= x0 && bz <= z1 && bz + ext >= z0) out.push(id);
    });
    return out;
  }
  //While dragging: point the mask's evaluation at the live grid and re-fold the texture
  //users' tiles under the touched rect, at most every ~120 ms.
  function _liveRefresh(){
    if(!live || refreshT) return;
    refreshT = setTimeout(function(){
      refreshT = 0;
      if(!live || !live.rect) return;
      B.masks._live(live.maskId, live.grid);
      //A mask with live terrain steps folds through its per-tile program, which follows the
      //committed log — refolding mid-drag would redo the same tiles for nothing. The red
      //overlay already shows the stroke; the release refolds the footprint.
      if(B.masks.isLive(live.maskId)){ live.rect = null; return; }
      var users = B.masks.users(live.maskId), tex = false, i;
      for(i = 0; i < users.length; i++){
        if(B.layers._stack.chunkOf(users[i]) === 'texture') tex = true;
      }
      if(tex && B._scheduleTextureTiles) B._scheduleTextureTiles(_tilesInRect(live.rect, live.n, live.size));
      live.rect = null;
    }, 120);
  }

  //View ▸ Display masks: a viewer preference (localStorage, never project data), off by default.
  var DISPLAY_MASKS_KEY = 'aland.view.displayMasks';
  if(B.ui){
    try { B.ui.displayMasks = window.localStorage.getItem(DISPLAY_MASKS_KEY) === '1'; }
    catch(e){ B.ui.displayMasks = false; }
  }
  B.setDisplayMasks = function(on){
    if(B.ui) B.ui.displayMasks = !!on;
    try { window.localStorage.setItem(DISPLAY_MASKS_KEY, on ? '1' : '0'); } catch(e){}
    _refreshOverlay(true);
    if(B.onChange) B.onChange();
  };

  //--- the public face -------------------------------------------------------------------------
  B.maskEdit = {
    current: function(){ return cur; },
    //Select a mask (enter mask edit). Remembers the active layer, so picking ANY other layer
    //leaves it again.
    enter: function(maskId){
      if(!B.masks.get(maskId)) return false;
      if(cur && cur.maskId === maskId) return true;
      var was = cur;
      if(live){ B.masks._unlive(live.maskId); live = null; }
      cur = { maskId: maskId, layerAtEnter: was ? was.layerAtEnter : (B.layers && B.layers.activeId ? B.layers.activeId() : null) };
      _refreshOverlay();
      _emit();
      window.dispatchEvent(new CustomEvent('aland:mask-edit', { detail: { on: true, maskId: maskId } }));
      return true;
    },
    exit: function(){
      if(!cur) return;
      if(live) B.masks._unlive(live.maskId);
      clearTimeout(refreshT); refreshT = 0;
      cur = null; live = null;
      _refreshOverlay();                       //back to the layer preview, or off
      _emit();
      window.dispatchEvent(new CustomEvent('aland:mask-edit', { detail: { on: false } }));
    },
    //Select the Masks root row: no mask, but the Masks chunk is the active one.
    enterRoot: function(){
      if(cur && !cur.maskId) return true;
      if(live){ B.masks._unlive(live.maskId); live = null; }
      cur = { maskId: null, layerAtEnter: B.layers && B.layers.activeId ? B.layers.activeId() : null };
      _refreshOverlay();
      _emit();
      window.dispatchEvent(new CustomEvent('aland:mask-edit', { detail: { on: true, maskId: null } }));
      return true;
    },
    refresh: function(){ _refreshOverlay(true); },
    wantsOverlay: _wants
  };

  //With the Masks root selected (no mask) a stroke is still swallowed — it must never fall
  //through to the active layer behind the Masks tab.
  B._isMaskStroke = function(){ return !!cur; };

  //One dab of the in-flight mask stroke. `opts` = bridge's _strokeOpts (radius, strength,
  //opacity = flow, hardness, squareness, tip, invert, selection, fill).
  B._maskDab = function(hit, opts, session){
    if(!cur || !cur.maskId) return;
    if(!live || live.session !== session){
      var e = B.masks.evaluate(cur.maskId);
      if(!e) return;
      live = { session: session, maskId: cur.maskId, grid: e.grid.slice(), n: e.n, size: e.worldSize, rect: null,
               toolId: B.ui.toolId };
    }
    if(!opts.toolId) opts.toolId = live.toolId;
    var op = B._maskStrokeOp(opts, [{ worldX: hit.worldX, worldZ: hit.worldZ }]);
    var ctx = { resolveAsset: function(id){ return B._bakeAssets ? B._bakeAssets[id] : null; },
                resolveTip: function(){ return opts.tip || null; } };
    var grow = function(r){
      var a = live.rect, u = live.strokeRect;
      live.rect = a ? [Math.min(a[0], r[0]), Math.min(a[1], r[1]), Math.max(a[2], r[2]), Math.max(a[3], r[3])] : r.slice();
      live.strokeRect = u ? [Math.min(u[0], r[0]), Math.min(u[1], r[1]), Math.max(u[2], r[2]), Math.max(u[3], r[3])] : r.slice();
      _drawOverlay(live.grid, live.n, r);
    };
    MR.applyStroke(live.grid, live.n, live.size, op, ctx, grow);
    _liveRefresh();
  };

  //The mask op a stroke files — the texture-stroke payload MaskRaster replays. Brush deposits,
  //eraser (or Shift) erases; the bucket fills (its `fill` record carries amount / erase).
  B._maskStrokeOp = function(o, dabs){
    //The tool the stroke STARTED with (meta.toolId), never whatever is selected at release.
    var tid = o.toolId || B.ui.toolId;
    var tool = tid === 'eraser' ? 'eraser' : (tid === 'bucket' ? 'bucket' : 'brush');
    var strength = (o.strength != null ? o.strength : 1) * (o.opacity != null ? o.opacity : (o.flow != null ? o.flow : 1));
    return { kind: 'stroke', toolId: tool, payload: {
      radius: o.radius, strength: Math.max(0, Math.min(1, strength)), invert: !!o.invert,
      hardness: o.hardness || 0, squareness: o.squareness || 0, tipId: o.tipId || null,
      selection: o.selection || null, fill: tool === 'bucket' ? (o.fill || { amount: 1, erase: !!o.invert }) : undefined,
      dabs: dabs } };
  };

  //Release: file the stroke into the mask's log and promote the live grid as its result.
  B._fileMaskStroke = function(meta, dabs){
    if(!cur || !cur.maskId || !dabs || !dabs.length){ live = null; return; }
    clearTimeout(refreshT); refreshT = 0;
    var spec = B._maskStrokeOp({
      toolId: meta.toolId, radius: meta.radius, strength: meta.strength, opacity: meta.flow, invert: meta.invert,
      hardness: meta.hardness, squareness: meta.squareness, tipId: meta.tipId,
      selection: meta.selection, fill: meta.fill
    }, dabs);
    var grid = (live && live.maskId === cur.maskId) ? live.grid : null;
    //The whole stroke's footprint → the splat tiles texture users must refold (not all of them).
    //A bucket fill has no footprint (it fills the selection / the whole mask): full refold.
    var tiles = (grid && live.strokeRect && meta.toolId !== 'bucket') ? _tilesInRect(live.strokeRect, live.n, live.size) : null;
    live = null;
    B.masks.appendOp(cur.maskId, spec, grid, tiles);
    _refreshOverlay();
  };

  //Ctrl+Z / ⇧Ctrl+Z undo the MASK while editing it (the layer's own history is untouched).
  B.addUndoRoute({
    name: 'mask', priority: 20,   //below the World workspace, above the active layer
    active: function(){ return !!(cur && cur.maskId); },
    undo: function(){ if(B.masks.undo(cur.maskId)) _refreshOverlay(); if(B.onChange) B.onChange(); },
    redo: function(){ if(B.masks.redo(cur.maskId)) _refreshOverlay(); if(B.onChange) B.onChange(); }
  });

  //Leave on Esc (unless Esc is clearing a selection first), on picking another layer, and when
  //the mask is deleted. World keeps the selection: there the same mask is World's paint target.
  window.addEventListener('keydown', function(e){
    if(!cur || e.key !== 'Escape') return;
    var t = e.target; if(t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return;
    if(ALand.runtime.tools.SelectionMask.isActive(B.selection)) return;
    B.maskEdit.exit();
  });
  if(B.layers && B.layers.subscribe){
    B.layers.subscribe(function(){
      if(cur){
        var a = B.layers.activeId ? B.layers.activeId() : null;
        if(a !== cur.layerAtEnter){ B.maskEdit.exit(); return; }
      }
      _scheduleRefresh();                      //the previewed layer, or its maskRef, may have changed
    });
  }
  B.masks.subscribe(function(){
    if(cur && cur.maskId && !B.masks.get(cur.maskId)){ B.maskEdit.exit(); return; }
    if(!live && (cur || shown)) _scheduleRefresh();
  });
})();
