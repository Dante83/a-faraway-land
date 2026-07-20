//layer-store — the editor's single source of truth for the layer stack.
//
//A tiny vanilla pub/sub store (no redux, no bundler). React subscribes via
//useSyncExternalStore (see app.jsx useStore); the bridge drives it on stroke-complete
//and undo. getState() returns a cached snapshot whose identity changes only on mutation,
//so React re-renders exactly when layers change and never tears.
//
//Authoring truth = per-layer op logs on the LayerStack (the ONLY source of truth).
//Undo/redo just move ops between a layer's log and its redo stack, then recompute;
//the terrain compositor re-derives the heightfield from the logs (see layer-bridge).
//
//Classic ES5, loaded after bridge.js. Depends on ALand.runtime.layers.

window.ALandEditor = window.ALandEditor || {};

(function(){
  var B = window.ALandEditor;
  var NS = (window.ALand && ALand.runtime && ALand.runtime.layers) ? ALand.runtime.layers : null;

  var store = {
    _stack: null,
    _activeId: null,
    _redo: {},        //layerId → [ops] popped by undo, awaiting redo
    _subs: [],
    _snap: null,

    //--- lifecycle ----------------------------------------------------------
    init: function(){
      if(!NS){ console.warn('[a-land editor] layer namespace missing; store idle'); return; }
      this._stack = NS.defaultStack();
      var first = this._firstContent();
      this._activeId = first ? first.id : null;
      this._bump();
    },

    _firstContent: function(){
      var ls = this._stack.layers;
      for(var i = 0; i < ls.length; i++) if(NS.isContent(ls[i])) return ls[i];
      return null;
    },

    //--- subscription -------------------------------------------------------
    subscribe: function(fn){
      this._subs.push(fn);
      var self = this;
      return function(){ var i = self._subs.indexOf(fn); if(i >= 0) self._subs.splice(i, 1); };
    },
    getState: function(){ return this._snap; },
    _bump: function(){
      var s = this._stack;
      this._snap = {
        layers: s ? s.layers.slice() : [],
        activeId: this._activeId,
        stack: s,
        rev: (this._snap ? this._snap.rev + 1 : 1)
      };
      for(var i = 0; i < this._subs.length; i++) this._subs[i]();
    },

    //--- queries ------------------------------------------------------------
    getActiveLayer: function(){ return this._stack ? this._stack.find(this._activeId) : null; },
    activeId: function(){ return this._activeId; },

    //--- presentation actions ----------------------------------------------
    select: function(id){ this._activeId = id; this._bump(); },
    setVisible: function(id, v){ var l = this._stack.find(id); if(l){ l.visible = !!v; this._bump(); this._recompose(l); } },
    toggleVisible: function(id){ var l = this._stack.find(id); if(l) this.setVisible(id, !l.visible); },
    setOpacity: function(id, o){ var l = this._stack.find(id); if(l){ l.opacity = Math.max(0, Math.min(1, o)); this._bump(); this._recompose(l); } },
    setBlend: function(id, op){ var l = this._stack.find(id); if(l){ l.blend = op; this._bump(); this._recompose(l); } },
    //Update a terrain layer's procedural mask. Switching type resets to that type's
    //sensible defaults; otherwise the patch merges into the current mask.
    setMask: function(id, patch){
      var l = this._stack.find(id); if(!l) return;
      var cur = NS.normalizeMask(l.mask);
      if(patch.type && patch.type !== cur.type){ l.mask = NS.maskDefaults(patch.type); }
      else {
        var next = {}; for(var ck in cur){ if(cur.hasOwnProperty(ck)) next[ck] = cur[ck]; }
        for(var key in patch){ if(patch.hasOwnProperty(key)) next[key] = patch[key]; }
        l.mask = NS.normalizeMask(next);
      }
      this._bump(); this._recompose(l);
    },
    //--- texture-layer actions ---------------------------------------------
    //The material a texture layer paints (name of a map.json material).
    setTextureMaterial: function(id, materialId){
      var l = this._stack.find(id);
      if(l && l.kind === 'texture'){ l.texture.materialId = materialId; this._bump(); this._recompose(l); }
    },
    //World units per texture repeat for this layer's material.
    setTextureTiling: function(id, n){
      var l = this._stack.find(id);
      if(l && l.kind === 'texture'){ l.texture.tiling = Math.max(0.1, +n || 8); this._bump(); this._recompose(l); }
    },
    //Texture blend mode ('normal'|'height').
    setTextureBlend: function(id, op){
      var l = this._stack.find(id);
      if(l && l.kind === 'texture'){ l.blend = NS.normalizeTexBlend(op); this._bump(); this._recompose(l); }
    },
    //Coverage source: false = painted, true = procedural fill (auto-texture via the mask).
    setTextureFill: function(id, on){
      var l = this._stack.find(id);
      if(l && l.kind === 'texture'){ l.texture.fill = !!on; this._bump(); this._recompose(l); }
    },
    //Texture-layer procedural mask (same controls as terrain, stored on texture.mask).
    setTextureMask: function(id, patch){
      var l = this._stack.find(id); if(!l || l.kind !== 'texture') return;
      var cur = NS.normalizeMask(l.texture.mask);
      if(patch.type && patch.type !== cur.type){ l.texture.mask = NS.maskDefaults(patch.type); }
      else {
        var next = {}; for(var ck in cur){ if(cur.hasOwnProperty(ck)) next[ck] = cur[ck]; }
        for(var key in patch){ if(patch.hasOwnProperty(key)) next[key] = patch[key]; }
        l.texture.mask = NS.normalizeMask(next);
      }
      this._bump(); this._recompose(l);
    },

    //--- objects-layer palette (scatter set) -------------------------------
    //The palette is the layer's set of scatterable assets, each weighted with a per-instance
    //scale range. Scatter (and Place/Line when the palette is non-empty) draw from it.
    _palette: function(id){ var l = this._stack.find(id); return (l && l.kind === 'objects' && l.objects) ? (l.objects.palette || (l.objects.palette = [])) : null; },
    togglePalette: function(id, assetId){
      var pal = this._palette(id); if(!pal || !assetId) return;
      var i = pal.findIndex(function(e){ return e.assetId === assetId; });
      if(i >= 0) pal.splice(i, 1);
      else pal.push({ assetId: assetId, weight: 1, scaleMin: 0.85, scaleMax: 1.15 });
      this._bump();
    },
    //Add/remove a GROUP entry ({groupId,...}) — same scatter palette, but resolves to a random
    //group member per drawn instance (see bridge _resolveEntryAsset).
    togglePaletteGroup: function(id, groupId){
      var pal = this._palette(id); if(!pal || !groupId) return;
      var i = pal.findIndex(function(e){ return e.groupId === groupId; });
      if(i >= 0) pal.splice(i, 1);
      else pal.push({ groupId: groupId, weight: 1, scaleMin: 0.85, scaleMax: 1.15 });
      this._bump();
    },
    //key matches an asset entry (assetId) OR a group entry (groupId).
    setPaletteWeight: function(id, key, w){
      var pal = this._palette(id); if(!pal) return;
      var e = pal.find(function(x){ return x.assetId === key || x.groupId === key; });
      if(e){ e.weight = Math.max(0, +w || 0); this._bump(); }
    },
    setPaletteScale: function(id, key, lo, hi){
      var pal = this._palette(id); if(!pal) return;
      var e = pal.find(function(x){ return x.assetId === key || x.groupId === key; });
      if(e){ if(lo != null) e.scaleMin = Math.max(0.01, +lo); if(hi != null) e.scaleMax = Math.max(e.scaleMin, +hi); this._bump(); }
    },

    //Objects-layer procedural mask (same controls as terrain) — gates WHERE Scatter/Line/Path
    //may drop. Doesn't alter already-placed instances; just re-folds (cheap) + marks dirty.
    setObjectMask: function(id, patch){
      var l = this._stack.find(id); if(!l || l.kind !== 'objects') return;
      if(!l.objects.mask) l.objects.mask = NS.normalizeMask(null);
      var cur = NS.normalizeMask(l.objects.mask);
      if(patch.type && patch.type !== cur.type){ l.objects.mask = NS.maskDefaults(patch.type); }
      else {
        var next = {}; for(var ck in cur){ if(cur.hasOwnProperty(ck)) next[ck] = cur[ck]; }
        for(var key in patch){ if(patch.hasOwnProperty(key)) next[key] = patch[key]; }
        l.objects.mask = NS.normalizeMask(next);
      }
      this._bump(); this._recompose(l);
    },

    rename: function(id, name){ var l = this._stack.find(id); if(l && !l.root){ l.name = name; this._bump(); } },
    toggleCollapsed: function(id){ var l = this._stack.find(id); if(l){ l.collapsed = !l.collapsed; this._bump(); } },

    //--- structural actions -------------------------------------------------
    //The root chunk ('terrain'|'texture'|'objects'|'sound'|'water'|'paths'|'lighting') the active node lives in.
    activeChunk: function(){ return this._stack.chunkOf(this.getActiveLayer()) || 'terrain'; },

    //New content layer in the active (sub)group, of the active chunk's kind.
    addLayer: function(){
      var parentId = this._activeGroupId();
      var kind = this.activeChunk();           // content kind == chunk name
      var spec = { kind: kind, parentId: parentId };
      if(kind === 'texture') spec.texture = { materialId: null, tiling: 8 };
      if(kind === 'objects') spec.objects = { scatter: null, instances: [] };
      //Next-wave chunks seed an empty placement payload (factory normalizes it anyway).
      if(NS.PLACEMENT_KINDS && NS.PLACEMENT_KINDS.indexOf(kind) >= 0) spec[kind] = { instances: [] };
      var l = NS.Layer(spec);
      this._stack.add(l); this._activeId = l.id; this._bump();
      return l.id;
    },
    //New SUBGROUP under the active chunk/group (inherits the chunk; never a new root).
    addGroup: function(){
      var parentId = this._activeGroupId();
      var g = NS.Layer({ kind: 'group', name: 'Group', chunk: this.activeChunk(), parentId: parentId });
      this._stack.add(g); this._activeId = g.id; this._bump();
      return g.id;
    },
    deleteLayer: function(id){
      id = id || this._activeId;
      var layer = this._stack.find(id);
      if(!layer || layer.root) return;          //root chunk groups are undeletable
      var removed = this._stack.remove(id);
      for(var i = 0; i < removed.length; i++) delete this._redo[removed[i]];
      if(removed.indexOf(this._activeId) >= 0){ var f = this._firstContent(); this._activeId = f ? f.id : null; }
      this._bump(); this._recompose();
    },
    duplicate: function(id){
      id = id || this._activeId;
      var copy = this._stack.duplicate(id);
      if(copy){ this._activeId = copy.id; this._bump(); this._recompose(copy); }
      return copy ? copy.id : null;
    },
    move: function(id, dir){ if(this._stack.move(id || this._activeId, dir)){ this._bump(); this._recompose(); } },
    moveBefore: function(id, targetId){ if(this._stack.moveBefore(id, targetId)){ this._bump(); this._recompose(); } },

    _activeGroupId: function(){
      var a = this.getActiveLayer();
      if(a && NS.isGroup(a)) return a.id;
      if(a && a.parentId) return a.parentId;
      return null;
    },

    //Create a new terrain layer (in the active group) carrying one whole-field op, e.g.
    //an erosion bake. `makeOp(layerId)` returns the Operation to seed it with. The layer
    //is 'add' blend so its delta composites as offset relief over the surface below. The
    //caller triggers the recompute (the bridge owns fold scheduling). Returns the layer id.
    addContentLayerWithOp: function(name, makeOp){
      var parentId = this._activeGroupId();
      var l = NS.Layer({ kind: 'terrain', name: name || 'Layer', parentId: parentId, blend: 'add' });
      this._stack.add(l);
      var op = makeOp(l.id);
      if(op){ l.opLog.append(op); if(this.onOpFiled) this.onOpFiled(l, op); }
      this._activeId = l.id;
      this._bump();
      return l.id;
    },

    //Append a whole-field PROGRAM op (clear / smooth / bake) to an EXISTING layer and
    //re-fold. Unlike recordStroke — where the live tiles were already painted incrementally
    //so no fold is needed — these change the layer's contribution from nothing, so they must
    //recompose. Undoable like any op (it lands on the layer's log + clears its redo stack).
    appendLayerOp: function(layerId, op){
      var l = this._stack.find(layerId); if(!l || !l.opLog || !op) return;
      l.opLog.append(op);
      if(this._redo[layerId]) this._redo[layerId].length = 0;
      if(this.onOpFiled) this.onOpFiled(l, op);
      this._recompose(l, op); this._bump();
    },

    //Clear a terrain layer: drop a 'clear' op so its replay resets to base before everything
    //prior in the layer (= wipe the layer's sculpt). No-op on a layer with nothing to clear.
    //Texture/object clears are a later seam (the replay handler is height-only today).
    clearLayer: function(id){
      id = id || this._activeId;
      var l = this._stack.find(id);
      if(!l || l.root || l.kind !== 'terrain' || !l.opLog || !l.opLog.ops.length) return;
      this.appendLayerOp(id, NS.Operation({ layerId: id, kind: 'clear' }));
    },

    //--- op log + replay-based undo (op log is the only truth) --------------
    //Record one completed action: append the Operation to the layer's op log. A new
    //action invalidates that layer's redo stack. The live tiles were already painted
    //incrementally; the compositor only re-folds when blend/visibility/etc demand it.
    recordStroke: function(layerId, op){
      var l = this._stack.find(layerId);
      if(l) l.opLog.append(op);
      if(this._redo[layerId]) this._redo[layerId].length = 0;
      if(l && this.onOpFiled) this.onOpFiled(l, op);   //bridge keeps its fast-undo stack honest
      this._bump();
    },
    //Remove every op sharing `group` from all OTHER layers' logs (into their redo stacks
    //when `toRedo`), recomposing each. Group members are cross-layer halves of one user
    //action (a geometry cut/paste files the coverage ops it carried on their texture
    //layers, tagged with the primary op's action) — undo/redo/delete treat them as a unit.
    _popGroup: function(group, exceptLayerId, toRedo){
      if(group == null || !this._stack) return;
      var layers = this._stack.layers;
      for(var i = 0; i < layers.length; i++){
        var l = layers[i];
        if(l.id === exceptLayerId || !l.opLog) continue;
        for(var j = l.opLog.ops.length - 1; j >= 0; j--){
          var op = l.opLog.ops[j];
          if(!op || op.group !== group) continue;
          l.opLog.deleteByAction(op.action);
          if(toRedo) (this._redo[l.id] = this._redo[l.id] || []).push(op);
          this._recompose(l, op);
        }
      }
    },
    //Layer-scoped Ctrl+Z: move the active layer's last op to its redo stack + recompute.
    undoActive: function(){
      var l = this.getActiveLayer(); if(!l || !l.opLog) return false;
      var op = l.opLog.pop(); if(!op) return false;
      (this._redo[l.id] = this._redo[l.id] || []).push(op);
      if(op.group != null) this._popGroup(op.group, l.id, true);
      //Fast byte-revert (layer-bridge hook): when the popped op is the freshest live
      //stroke, its recorded patches revert tiles + journal exactly and the recompute is
      //skipped entirely (the Ctrl+Z full-replay freeze). Groups always recompose.
      var fast = (op.group == null && this.onFastRevert) ? this.onFastRevert('undo', l, op) : false;
      if(!fast) this._recompose(l, op);       //op → bridge scopes the recompute to its footprint
      this._bump();
      return true;
    },
    redoActive: function(){
      var l = this.getActiveLayer(); if(!l) return false;
      var st = this._redo[l.id]; if(!st || !st.length) return false;
      var op = st.pop();
      l.opLog.append(op);
      //Re-append the group's members from their own layers' redo stacks (re-appending at
      //the tail — ordering drift vs interleaved later ops is accepted).
      if(op.group != null){
        var layers = this._stack.layers;
        for(var i = 0; i < layers.length; i++){
          var ol = layers[i];
          if(ol.id === l.id || !ol.opLog) continue;
          var rs = this._redo[ol.id]; if(!rs || !rs.length) continue;
          for(var j = rs.length - 1; j >= 0; j--){
            if(!rs[j] || rs[j].group !== op.group) continue;
            var g = rs.splice(j, 1)[0];
            ol.opLog.append(g);
            this._recompose(ol, g);
          }
        }
      }
      var fast = (op.group == null && this.onFastRevert) ? this.onFastRevert('redo', l, op) : false;
      if(!fast) this._recompose(l, op);
      this._bump();
      return true;
    },

    //Delete an op anywhere in the timeline, then recompute (replays the surviving ops).
    //Deleting any member of a cross-layer group deletes the whole group.
    deleteOp: function(action){
      if(!this._stack) return;
      var layers = this._stack.layers, target = null;
      for(var i = 0; i < layers.length; i++){
        if(layers[i].opLog && layers[i].opLog.indexOfAction(action) >= 0){ target = layers[i]; break; }
      }
      if(!target) return;
      var _idx = target.opLog.indexOfAction(action);
      var op = _idx >= 0 ? target.opLog.ops[_idx] : null;
      target.opLog.deleteByAction(action);
      if(op && op.group != null) this._popGroup(op.group, target.id, false);
      this._recompose(target, op);   //op → bridge scopes the recompute to its footprint
      this._bump();
    },

    //All ops across all layers, newest first, for the history panel.
    timeline: function(){
      var rows = [];
      if(!this._stack) return rows;
      var ls = this._stack.layers;
      for(var i = 0; i < ls.length; i++){
        var l = ls[i]; if(!l.opLog) continue;
        for(var j = 0; j < l.opLog.ops.length; j++){
          var op = l.opLog.ops[j];
          rows.push({ action: op.action, layerId: l.id, layerName: l.name, kind: l.kind, label: NS.opLabel(op) });
        }
      }
      rows.sort(function(a, b){ return b.action - a.action; });
      return rows;
    },

    //--- serialization ------------------------------------------------------
    //The redo stacks ship WITH the op logs, not in the .aland manifest, so the two can
    //never desync: a redo entry is an op that was popped off a log, and it is only
    //meaningful against the exact log it came from. Ops are plain data (OpLog.toJSON is
    //`ops.slice()`), so they need no special encoding.
    //
    //Without this, undo was quietly lossy across a reload: the History panel survived
    //(it reads the op log) but every redo you had banked was dropped on save.
    serialize: function(){
      return {
        version: '1',
        actionCounter: NS.peekActionNumber(),
        layers: this._stack.toJSON(),
        redo: this._redo
      };
    },
    load: function(doc){
      if(!doc || !doc.layers) return;
      if(typeof doc.actionCounter === 'number') NS.seedActionNumber(doc.actionCounter);
      //Project save keeps the height tiles pristine (it does NOT bake), so the loaded
      //ops are replayed onto the streamed terrain to reconstruct the working state
      //(see layer-bridge.onDirectorReady). Nothing is marked baked.
      this._stack = NS.LayerStack.fromJSON(doc.layers);
      //Drop redo entries for layers that no longer exist (a layer deleted after the
      //undo would otherwise leave an unreachable stack that _referencedAssetIds still
      //pins assets for).
      this._redo = {};
      var live = {}, ls = this._stack.layers, k;
      for(var i = 0; i < ls.length; i++) live[ls[i].id] = 1;
      var saved = doc.redo || {};
      for(k in saved){
        if(!saved.hasOwnProperty(k) || !live[k]) continue;
        if(saved[k] && saved[k].length) this._redo[k] = saved[k].slice();
      }
      //Restore the layer that was active, when the project file remembers one and it
      //still exists; otherwise fall back to the first content layer as before.
      var want = null;
      try {
        var B = window.ALandEditor;
        if(B && B.projectSession) want = B.projectSession('activeLayerId');
      } catch(e){}
      if(want && live[want]){
        this._activeId = want;
      } else {
        var f = this._firstContent(); this._activeId = f ? f.id : null;
      }
      this._bump();
    },

    //Compositor hook — set by layer-bridge.js. No-op until the runtime is wired. `op` (when
    //given: undo/redo/delete of a single stroke) lets the bridge scope the recompute to that
    //op's footprint tiles instead of re-folding every loaded tile.
    _recompose: function(layer, op){ if(B.layers.onRecompose) B.layers.onRecompose(layer || null, op || null); }
  };

  B.layers = store;
  store.init();
})();
