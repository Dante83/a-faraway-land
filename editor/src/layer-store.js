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
      if(!NS){ console.warn('[a-faraway-land editor] layer namespace missing; store idle'); return; }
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
    //The UI asks these rather than reaching into _stack.
    ready: function(){ return !!this._stack; },
    find: function(id){ return this._stack ? this._stack.find(id) : null; },
    list: function(){ return this._stack ? this._stack.layers : []; },
    getActiveLayer: function(){ return this._stack ? this._stack.find(this._activeId) : null; },
    activeId: function(){ return this._activeId; },

    //--- presentation actions ----------------------------------------------
    select: function(id){ this._activeId = id; this._bump(); },
    setVisible: function(id, v){ var l = this._stack.find(id); if(l){ l.visible = !!v; this._bump(); this._recompose(l); } },
    toggleVisible: function(id){ var l = this._stack.find(id); if(l) this.setVisible(id, !l.visible); },
    setOpacity: function(id, o){ var l = this._stack.find(id); if(l){ l.opacity = Math.max(0, Math.min(1, o)); this._bump(); this._recompose(l); } },
    //Terrain layer waterline strengths (0..1): `side` 'above' | 'below' sea level.
    setWaterStrength: function(id, side, v){
      var l = this._stack.find(id); if(!l || l.kind !== 'terrain') return;
      l[side === 'below' ? 'belowWater' : 'aboveWater'] = NS.normalizeWaterStrength(v);
      this._bump(); this._recompose(l);
    },
    setBlend: function(id, op){ var l = this._stack.find(id); if(l){ l.blend = op; this._bump(); this._recompose(l); } },
    //Link (or patch, or with null unlink) a saved library mask on a layer or folder. A
    //presentation property like opacity — not op-logged. `patch` = {id?, invert?, amount?,
    //enabled?}; passing an id with no current link creates one.
    setMaskRef: function(id, patch){
      var l = this._stack.find(id); if(!l || l.root) return;
      if(patch === null){ l.maskRef = null; }
      else {
        var next = {}, cur = l.maskRef || {}, k;
        for(k in cur) if(cur.hasOwnProperty(k)) next[k] = cur[k];
        for(k in patch) if(patch.hasOwnProperty(k)) next[k] = patch[k];
        l.maskRef = NS.normalizeMaskRef(next);
      }
      this._bump(); this._recompose(l);
    },
    //Folder compositing: 'pass' | 'isolate' (see Layer.js L.COMPOSE_OPS).
    setCompose: function(id, mode){
      var l = this._stack.find(id); if(!l || l.kind !== 'group' || l.root) return;
      l.compose = NS.normalizeCompose(mode);
      this._bump(); this._recompose(l);
    },
    //Every layer/folder linking a mask (the "linked ×N" badge, and who to refold).
    maskUsers: function(maskId){
      if(!this._stack) return [];
      return this._stack.layers.filter(function(l){ return l.maskRef && l.maskRef.id === maskId; });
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
    //Add/remove a SAVED LINKED OBJECT entry ({setId,...}). Line and Path stamp it whole at each
    //spot along the run (Scatter skips it). Its parts are copied into a run's palette snapshot
    //when the run is drawn, so the run never depends on the library entry afterwards.
    togglePaletteSet: function(id, setId){
      var pal = this._palette(id); if(!pal || !setId) return;
      var i = pal.findIndex(function(e){ return e.setId === setId; });
      if(i >= 0) pal.splice(i, 1);
      else pal.push({ setId: setId, weight: 1, scaleMin: 0.85, scaleMax: 1.15 });
      this._bump();
    },
    //Drop a deleted saved linked object from every objects layer's palette.
    prunePaletteSet: function(setId){
      var changed = false;
      this._stack.layers.forEach(function(l){
        var pal = l && l.objects && l.objects.palette; if(!pal) return;
        for(var i = pal.length - 1; i >= 0; i--) if(pal[i].setId === setId){ pal.splice(i, 1); changed = true; }
      });
      if(changed) this._bump();
    },
    //key matches an asset entry (assetId), a group entry (groupId) OR a saved linked object (setId).
    setPaletteWeight: function(id, key, w){
      var pal = this._palette(id); if(!pal) return;
      var e = pal.find(function(x){ return x.assetId === key || x.groupId === key || x.setId === key; });
      if(e){ e.weight = Math.max(0, +w || 0); this._bump(); }
    },
    setPaletteScale: function(id, key, lo, hi){
      var pal = this._palette(id); if(!pal) return;
      var e = pal.find(function(x){ return x.assetId === key || x.groupId === key || x.setId === key; });
      if(e){ if(lo != null) e.scaleMin = Math.max(0.01, +lo); if(hi != null) e.scaleMax = Math.max(e.scaleMin, +hi); this._bump(); }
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
      //Ambience: a bed needs a mask id from birth, since that id names its tiles on disk.
      if(kind === 'bed') spec.bed = { params: { maskId: this.nextMaskId() } };
      if(kind === 'texture') spec.texture = { materialId: null, tiling: 8 };
      if(kind === 'objects') spec.objects = { scatter: null, instances: [] };
      //Next-wave chunks seed an empty placement payload (factory normalizes it anyway).
      if(NS.PLACEMENT_KINDS && NS.PLACEMENT_KINDS.indexOf(kind) >= 0) spec[kind] = { instances: [] };
      var l = NS.Layer(spec);
      this._stack.add(l); this._healBedMaskIds(); this._activeId = l.id; this._bump();
      return l.id;
    },
    //Patch a bed layer's params (tracks, playback mode, acoustics, colour…). Re-normalised
    //through the factory so a partial patch can't leave a half-shaped payload, and bumped +
    //recomposed so the paint overlay, minimap and thumbnail all repaint.
    //
    //Deliberately NOT an op-log entry: like a texture layer's materialId or tiling, this is
    //layer CONFIGURATION, not a stroke. Undo scoping stays about painting.
    setBedParams: function(id, patch){
      var l = this._stack.find(id || this._activeId);
      if(!l || l.kind !== 'bed') return false;
      var next = {}, k;
      for(k in l.bed.params) if(l.bed.params.hasOwnProperty(k)) next[k] = l.bed.params[k];
      for(k in patch) if(patch.hasOwnProperty(k)) next[k] = patch[k];
      l.bed.params = NS.normalizeBedParams(next);
      this._bump(); this._recompose(l);
      return true;
    },

    //Mask ids name a plane in the soundscape mask tile set and must never be reused — a
    //recycled id would inherit the deleted bed's shipped tiles. Always one past the highest
    //id the stack has ever held, so deleting the newest bed still doesn't hand its id on.
    nextMaskId: function(){
      var ls = this._stack.layers, max = 0;
      for(var i = 0; i < ls.length; i++){
        var p = ls[i].kind === 'bed' && ls[i].bed && ls[i].bed.params;
        if(p && p.maskId != null && p.maskId >= max) max = p.maskId + 1;
      }
      return max;
    },

    //Every bed must own a DISTINCT, non-null mask id — the id names its tiles on disk, and
    //a bed without one is skipped by the overlay and the export alike: its strokes land in
    //the op log and nothing ever draws or ships them (a desert world's second bed carried 16
    //invisible strokes this way). Two beds sharing an id would overwrite each other's tiles.
    //Heals both cases: the first bed keeps a contested id, the rest get fresh ones. Cheap,
    //idempotent, and called wherever beds are created, loaded or read.
    _healBedMaskIds: function(){
      if(!this._stack) return 0;
      var ls = this._stack.layers, seen = {}, healed = 0, i, p;
      //Bottom-up (layers[0] is topmost), so the OLDEST bed keeps a shared id.
      for(i = ls.length - 1; i >= 0; i--){
        p = ls[i].kind === 'bed' && ls[i].bed && ls[i].bed.params;
        if(!p) continue;
        if(p.maskId != null && !seen[p.maskId]){ seen[p.maskId] = 1; continue; }
        p.maskId = this.nextMaskId();
        seen[p.maskId] = 1; healed++;
      }
      return healed;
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
      //Tell the bridge what is about to go (the layer and everything under it) while it can still
      //be read: lights attached to objects on a doomed objects layer get set down in place.
      if(this.onLayersRemoving){
        var doomed = [id], all = this._stack.layers, grew = true;
        while(grew){
          grew = false;
          for(var di = 0; di < all.length; di++){
            if(all[di].parentId != null && doomed.indexOf(all[di].parentId) >= 0 && doomed.indexOf(all[di].id) < 0){ doomed.push(all[di].id); grew = true; }
          }
        }
        try { this.onLayersRemoving(doomed); } catch(e){ console.warn('[layers] onLayersRemoving', e); }
      }
      var removed = this._stack.remove(id);
      for(var i = 0; i < removed.length; i++) delete this._redo[removed[i]];
      if(removed.indexOf(this._activeId) >= 0){ var f = this._firstContent(); this._activeId = f ? f.id : null; }
      this._bump(); this._recompose();
    },
    //Take the ops `drop(op)` names out of a layer for good (its redo stack too), keeping the layer
    //and everything else in it. A layer left with nothing worth keeping (no ops, or only 'clear's)
    //is deleted. Returns true when the layer stayed. The caller schedules the re-fold.
    dropOps: function(id, drop){
      var l = this._stack.find(id); if(!l || !l.opLog) return false;
      l.opLog.ops.filter(drop).forEach(function(op){ l.opLog.deleteByAction(op.action); });
      if(this._redo[id]) this._redo[id] = this._redo[id].filter(function(op){ return !drop(op); });
      if(!l.opLog.ops.some(function(op){ return op.kind !== 'clear'; })){ this.deleteLayer(id); return false; }
      this._bump();
      return true;
    },
    duplicate: function(id){
      id = id || this._activeId;
      var copy = this._stack.duplicate(id);
      //A duplicated bed copies its params, maskId included — give the copy its own.
      if(copy){ this._healBedMaskIds(); this._activeId = copy.id; this._bump(); this._recompose(copy); }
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
    //`parentId` (optional) files it at the top of that group instead of the active one.
    addContentLayerWithOp: function(name, makeOp, parentId){
      parentId = parentId || this._activeGroupId();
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
    //The group id an op belongs to. A cross-layer action is named by its PRIMARY op's
    //action number: the primary carries no `group` of its own (it IS the group), the
    //derived halves carry `group = primary.action`. Reading the id off `action` when
    //`group` is null is what makes undo work from the primary end — without it a place
    //op looked standalone and the ground it shaped stayed behind on Ctrl+Z.
    _groupIdOf: function(op){ return op ? (op.group != null ? op.group : op.action) : null; },

    //Remove every op sharing `group` from all OTHER layers' logs (into their redo stacks
    //when `toRedo`), recomposing each. Group members are cross-layer halves of one user
    //action (a geometry cut/paste files the coverage ops it carried on their texture
    //layers; a tree placement files the mound it pushed into the terrain) — undo, redo
    //and history-delete treat them as a unit.
    //Returns the number of members popped, so the caller can tell a standalone op (which
    //may take the fast byte-revert path) from one that just moved another layer.
    _popGroup: function(group, exceptLayerId, toRedo){
      var n = 0;
      if(group == null || !this._stack) return n;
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
          n++;
        }
      }
      return n;
    },
    //Layer-scoped Ctrl+Z: move the active layer's last op to its redo stack + recompute.
    undoActive: function(){
      var l = this.getActiveLayer(); if(!l || !l.opLog) return false;
      var op = l.opLog.pop(); if(!op) return false;
      (this._redo[l.id] = this._redo[l.id] || []).push(op);
      var members = this._popGroup(this._groupIdOf(op), l.id, true);
      //Fast byte-revert (layer-bridge hook): when the popped op is the freshest live
      //stroke, its recorded patches revert tiles + journal exactly and the recompute is
      //skipped entirely (the Ctrl+Z full-replay freeze). Groups always recompose.
      var fast = (!members && this.onFastRevert) ? this.onFastRevert('undo', l, op) : false;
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
      var gid = this._groupIdOf(op), restored = 0;
      if(gid != null){
        var layers = this._stack.layers;
        for(var i = 0; i < layers.length; i++){
          var ol = layers[i];
          if(ol.id === l.id || !ol.opLog) continue;
          var rs = this._redo[ol.id]; if(!rs || !rs.length) continue;
          for(var j = rs.length - 1; j >= 0; j--){
            if(!rs[j] || rs[j].group !== gid) continue;
            var g = rs.splice(j, 1)[0];
            ol.opLog.append(g);
            this._recompose(ol, g);
            restored++;
          }
        }
      }
      var fast = (!restored && this.onFastRevert) ? this.onFastRevert('redo', l, op) : false;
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
      if(!target){
        //Not a layer op — maybe a saved mask's (they share the action counter). B.masks
        //tells its users to re-fold.
        if(B.masks && B.masks.deleteOp && B.masks.deleteOp(action)) this._bump();
        return;
      }
      var _idx = target.opLog.indexOfAction(action);
      var op = _idx >= 0 ? target.opLog.ops[_idx] : null;
      target.opLog.deleteByAction(action);
      this._popGroup(this._groupIdOf(op), target.id, false);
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
      if(B.masks && B.masks.timeline) rows = rows.concat(B.masks.timeline());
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
      this._migrateBedInstances();
      var healed = this._healBedMaskIds();
      if(healed) console.info('[a-faraway-land editor] gave ' + healed + ' ambient bed(s) a missing or shared mask id');
      //NOT _migrateBedPlaylists — that one runs LATER, from save.js's loadAmbience(), once
      //ambience.json has had its chance to restore the library. Running it here would mint
      //playlists into an empty B.ambience that the subsequent ambience.json load then
      //replaced wholesale, leaving every bed pointing at an id that no longer exists.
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

    //Beds used to be INSTANCES on a sound layer: a dropped marker owning a `maskId`, with
    //its paint strokes tagged `payload.regionId`. One bed is now one LAYER, so on load each
    //legacy bed becomes a `bed` layer beside its old host and takes its paint ops with it.
    //
    //Idempotent: worlds saved after this change hold no bed instances, so the scan finds
    //nothing and returns. Old `regionId` payloads are left ON the moved ops rather than
    //stripped — the op log is authoring truth, and rewriting a payload we don't have to
    //rewrite would break any undo entry already holding that op by reference. The reader
    //(_bedPaintOps) simply stops consulting the field.
    _migrateBedInstances: function(){
      var ls = this._stack.layers, i, j, found = false;
      for(i = 0; i < ls.length && !found; i++){
        var pl = ls[i].kind === 'sound' && ls[i].sound;
        var insts = (pl && pl.instances) || [];
        for(j = 0; j < insts.length; j++) if(insts[j] && insts[j].emitterKind === 'bed'){ found = true; break; }
      }
      if(!found) return false;

      //Beds are their own CHUNK now, so a migrated bed belongs under the Ambience root, not
      //beside the sound layer it came from. An older project has no such root (it predates
      //the chunk), so create one — otherwise the layers would exist with no chunk, no
      //left-rail mode, and no way to reach them.
      var ambienceId = null, ls0 = this._stack.layers, q;
      for(q = 0; q < ls0.length; q++) if(ls0[q].chunk === 'bed' && ls0[q].root){ ambienceId = ls0[q].id; break; }
      if(ambienceId == null){
        var root = NS.Layer({ kind: 'group', name: 'Ambience', root: true, chunk: 'bed' });
        this._stack.add(root);
        ambienceId = root.id;
      }

      var nextMask = this.nextMaskId();
      for(i = 0; i < ls.length; i++){
        var host = ls[i];
        if(host.kind !== 'sound' || !host.sound) continue;
        var keep = [], beds = [], all = host.sound.instances || [];
        for(j = 0; j < all.length; j++){
          if(all[j] && all[j].emitterKind === 'bed') beds.push(all[j]); else keep.push(all[j]);
        }
        if(!beds.length) continue;
        host.sound.instances = keep;

        for(var b = 0; b < beds.length; b++){
          var bed = beds[b];
          var tracks = [], src = bed.layers || [];
          for(var t = 0; t < src.length; t++){
            if(src[t] && src[t].assetId != null) tracks.push({ assetId: src[t].assetId, volume: src[t].volume });
          }
          var maskId = (bed.maskId != null) ? (bed.maskId | 0) : nextMask++;
          var layer = NS.Layer({
            kind: 'bed', parentId: ambienceId, name: bed.name || 'Ambient Bed',
            bed: { params: {
              maskId:    maskId,
              //`dry` inverted: the old flag meant "ignore the room", the new one means "use it".
              acoustics: bed.dry === false,
              playback:  'mix',            //a legacy bed layered its clips; that IS mix.
              tracks:    tracks,
              bedRadius: bed.bedRadius,
              featherM:  bed.featherM,
              condition: bed.condition || null,
              pool:      bed.pool || null
            } }
          });
          //Move this bed's paint ops across, re-stamping layerId so per-layer undo, the
          //History panel and visibility gating all follow the ops to their new home.
          var stay = [], ops = (host.opLog && host.opLog.ops) || [];
          for(var o = 0; o < ops.length; o++){
            var op = ops[o], p = op.payload;
            var isBedPaint = op.kind === 'paint' && (op.toolId === 'bedPaint' || op.toolId === 'bedPaintErase');
            if(isBedPaint && p && p.regionId === bed.id){ op.layerId = layer.id; layer.opLog.ops.push(op); }
            else stay.push(op);
          }
          host.opLog.ops = stay;
          this._stack.add(layer);
        }
      }
      this._bump();
      return true;
    },

    //A bed used to own its track list inline. A PLAYLIST is a first-class reusable asset now,
    //so on load each bed's inline list becomes a real playlist named after the layer and the
    //bed keeps only a reference to it.
    //
    //Run from loadAmbience(), NOT from load() — see the note there. Idempotent twice over: a
    //bed that already carries a playlistId is skipped, and a bed with no tracks at all is
    //left unassigned rather than given an empty playlist nobody asked for.
    //
    //The legacy `hue` is converted to the playlist's colour so a migrated world's map looks
    //exactly as it did, and the hue itself is LEFT ON THE LAYER — it costs nothing, and it
    //is still the fallback if the playlist is later deleted.
    _migrateBedPlaylists: function(){
      var B2 = window.ALandEditor;
      if(!B2 || !B2.ambience || !this._stack) return false;
      var LNS = NS, ls = this._stack.layers, made = 0;
      for(var i = 0; i < ls.length; i++){
        var l = ls[i];
        if(l.kind !== 'bed' || !l.bed) continue;
        var p = l.bed.params;
        if(!p || p.playlistId || p.streamId) continue;      //already assigned
        var tracks = p.tracks || [];
        if(!tracks.length) continue;                        //nothing to lift
        var pl = B2.ambience.createPlaylist({
          name:  l.name || 'Ambient Bed',
          color: LNS.hslHex(LNS.bedHue(p), 0.68, 0.55),
          //The one field that changes vocabulary: a LAYER said mix/sequence, a PLAYLIST says
          //together/through. Same two behaviours, named for what the author hears.
          mode:  p.playback === 'sequence' ? 'through' : 'together',
          order: p.order,
          crossfadeSec: p.crossfadeSec,
          gapSec: p.gapSec,
          acoustics: p.acoustics,
          condition: p.condition,
          //A legacy track's `pitch` was a PLAYBACK RATE (the frozen manifest unit); the
          //panel authors semitones. Converting here rather than storing the rate is what
          //keeps the two units from ever being confused again.
          tracks: tracks.map(function(t){
            var A2 = ALand.runtime.AmbienceLibrary;
            return { assetId: t.assetId, volume: t.volume,
                     semitones: t.pitch != null ? A2.semitonesFromRate(t.pitch) : 0,
                     advanceAfterSec: t.advanceAfterSec, synth: 'none' };
          })
        });
        if(!pl) continue;
        //Clear the inline fields in the same write that assigns the reference, so the two can
        //never disagree about what this bed plays.
        this.setBedParams(l.id, { playlistId: pl.id, tracks: [], condition: null });
        made++;
      }
      if(made) this._bump();
      return made > 0;
    },

    //Compositor hook — set by layer-bridge.js. No-op until the runtime is wired. `op` (when
    //given: undo/redo/delete of a single stroke) lets the bridge scope the recompute to that
    //op's footprint tiles instead of re-folding every loaded tile.
    _recompose: function(layer, op){ if(B.layers.onRecompose) B.layers.onRecompose(layer || null, op || null); }
  };

  B.layers = store;
  store.init();
})();
