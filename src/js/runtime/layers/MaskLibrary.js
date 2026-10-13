//MaskLibrary — the project's saved, reusable MASKS.
//
//A mask is a named whole-world 0..1 grid, built (like a layer) from its own op log: generator
//steps ('mgen' — noise, or a frozen height/slope/… snapshot), brush/eraser/bucket strokes,
//and World pushes ('covgrid' set). MaskRaster turns the log into the grid. Layers and folders
//do not own masks; they REFERENCE one by id (layer.maskRef = {id, invert, amount, enabled}),
//so repainting a mask updates every layer using it — and "Make unique" is just duplicate +
//repoint one layer.
//
//Undo is scoped to the mask, the way layer undo is scoped to its layer: pop the newest op
//onto the mask's redo stack. Action numbers come from the same global counter as layer ops
//(L.nextActionNumber), so the History panel can interleave both and delete either by number.
//
//  entry = { id:'mask-7', name, folder|null, color, base: 0|1, n, opLog: L.OpLog, redo: [] }
//
//Pure + headless (no DOM, no editor globals). The editor's B.masks wraps it
//(editor/src/mask-store.js), the same way B.ambience wraps AmbienceLibrary.

ALand.runtime = ALand.runtime || {};
ALand.runtime.layers = ALand.runtime.layers || {};

(function(){
  var L = ALand.runtime.layers;

  var ML = function(){
    this.masks = [];
    this.folders = [];
    this.onChanged = null;      //(maskId|null, reason) — null id = library structure only
    this._seq = 0;
  };

  //A dozen swatches for telling masks apart in lists and thumbnails.
  ML.PALETTE = ['#d0504a', '#d08a3a', '#c9b23a', '#6fa84f', '#3fa38f', '#3f86b8',
                '#5a6fc9', '#8a5ac9', '#c95aa8', '#a0a0a0', '#7d6a55', '#4f7a52'];

  ML.layerIdOf = function(maskId){ return 'mask:' + maskId; };
  ML.maskIdOf = function(layerId){
    return (typeof layerId === 'string' && layerId.indexOf('mask:') === 0) ? layerId.slice(5) : null;
  };

  function _revive(op, layerId){
    var o = L.Operation(op);
    o.layerId = layerId;
    o.baked = false;
    return o;
  }

  ML.normalize = function(m){
    m = m || {};
    var id = String(m.id);
    var ops = m.opLog && m.opLog.ops ? m.opLog.ops : (Array.isArray(m.ops) ? m.ops : []);
    var lid = ML.layerIdOf(id);
    return {
      id: id,
      name: m.name != null ? String(m.name) : 'Mask',
      folder: m.folder != null ? String(m.folder) : null,
      color: typeof m.color === 'string' ? m.color : ML.PALETTE[0],
      base: m.base ? 1 : 0,
      n: (m.n | 0) > 0 ? (m.n | 0) : 0,          //0 = the store picks (world-size based)
      opLog: new L.OpLog(ops.map(function(o){ return _revive(o, lid); })),
      redo: (Array.isArray(m.redo) ? m.redo : []).map(function(o){ return _revive(o, lid); })
    };
  };

  ML.prototype._changed = function(id, why){ if(this.onChanged) this.onChanged(id || null, why || 'edit'); };
  ML.prototype._nextId = function(prefix){ return prefix + '-' + (++this._seq); };

  ML.prototype.list = function(){ return this.masks; };
  ML.prototype.get = function(id){
    for(var i = 0; i < this.masks.length; i++) if(this.masks[i].id === id) return this.masks[i];
    return null;
  };

  ML.prototype.create = function(spec){
    spec = spec || {};
    var id = spec.id || this._nextId('mask');
    var m = ML.normalize({ id: id, name: spec.name || ('Mask ' + this._seq), folder: spec.folder,
                           color: spec.color || ML.PALETTE[(this.masks.length) % ML.PALETTE.length],
                           base: spec.base, n: spec.n });
    this.masks.push(m);
    this._changed(null, 'create');
    return m;
  };

  //Name / folder / colour only. base + n are fixed at creation (changing them would silently
  //rewrite what every user sees; duplicate instead).
  ML.prototype.update = function(id, patch){
    var m = this.get(id);
    if(!m || !patch) return null;
    if(patch.name != null) m.name = String(patch.name);
    if(patch.hasOwnProperty('folder')) m.folder = patch.folder != null ? String(patch.folder) : null;
    if(typeof patch.color === 'string') m.color = patch.color;
    this._changed(null, 'meta');
    return m;
  };

  ML.prototype.remove = function(id){
    var i = this.masks.indexOf(this.get(id));
    if(i < 0) return false;
    this.masks.splice(i, 1);
    this._changed(id, 'remove');
    return true;
  };

  //A deep copy with FRESH action numbers (two masks must never share an action, or History's
  //delete-by-number would hit both). Grid assets are immutable, so ids are shared, not copied.
  ML.prototype.duplicate = function(id, name){
    var src = this.get(id);
    if(!src) return null;
    var m = this.create({ name: name || (src.name + ' copy'), folder: src.folder, color: src.color,
                          base: src.base, n: src.n });
    var lid = ML.layerIdOf(m.id);
    src.opLog.ops.forEach(function(o){
      var c = JSON.parse(JSON.stringify({ kind: o.kind, toolId: o.toolId, params: o.params, payload: o.payload, ts: o.ts }));
      c.layerId = lid;
      m.opLog.append(L.Operation(c));
    });
    this._changed(m.id, 'edit');
    return m;
  };

  //--- op log ------------------------------------------------------------------------------
  ML.prototype.appendOp = function(id, spec){
    var m = this.get(id);
    if(!m) return null;
    spec = spec || {};
    spec.layerId = ML.layerIdOf(id);
    var op = (spec.action != null && spec.ts) ? spec : L.Operation(spec);
    op.layerId = spec.layerId;
    m.opLog.append(op);
    m.redo.length = 0;
    this._changed(id, 'append');
    return op;
  };

  ML.prototype.undo = function(id){
    var m = this.get(id);
    if(!m) return null;
    var op = m.opLog.pop();
    if(!op) return null;
    m.redo.push(op);
    this._changed(id, 'undo');
    return op;
  };

  ML.prototype.redo = function(id){
    var m = this.get(id);
    if(!m || !m.redo.length) return null;
    var op = m.redo.pop();
    m.opLog.append(op);
    this._changed(id, 'redo');
    return op;
  };

  //Delete one op by its global action number, wherever it lives. Returns {maskId, op} or null.
  ML.prototype.deleteOp = function(action){
    for(var i = 0; i < this.masks.length; i++){
      var op = this.masks[i].opLog.deleteByAction(action);
      if(op){ this._changed(this.masks[i].id, 'delete'); return { maskId: this.masks[i].id, op: op }; }
    }
    return null;
  };

  ML.prototype.ownerOfAction = function(action){
    for(var i = 0; i < this.masks.length; i++){
      if(this.masks[i].opLog.indexOfAction(action) >= 0) return this.masks[i].id;
    }
    return null;
  };

  //Every action number in the library (to seed the global counter past them on load).
  ML.prototype.maxAction = function(){
    var mx = 0;
    this.masks.forEach(function(m){
      m.opLog.ops.concat(m.redo).forEach(function(o){ if(o.action > mx) mx = o.action; });
    });
    return mx;
  };

  //--- folders -----------------------------------------------------------------------------
  ML.prototype.createFolder = function(name){
    var f = { id: this._nextId('mfld'), name: name != null ? String(name) : 'New Folder' };
    this.folders.push(f);
    this._changed(null, 'meta');
    return f;
  };
  ML.prototype.renameFolder = function(id, name){
    for(var i = 0; i < this.folders.length; i++){
      if(this.folders[i].id === id){ this.folders[i].name = String(name); this._changed(null, 'meta'); return true; }
    }
    return false;
  };
  //Deleting a folder never deletes its masks — they fall back to unfiled.
  ML.prototype.deleteFolder = function(id){
    var n = this.folders.length;
    this.folders = this.folders.filter(function(f){ return f.id !== id; });
    if(this.folders.length === n) return false;
    this.masks.forEach(function(m){ if(m.folder === id) m.folder = null; });
    this._changed(null, 'meta');
    return true;
  };

  //--- persistence -------------------------------------------------------------------------
  ML.prototype.serialize = function(){
    return {
      version: '1', seq: this._seq, folders: this.folders,
      masks: this.masks.map(function(m){
        return { id: m.id, name: m.name, folder: m.folder, color: m.color, base: m.base, n: m.n,
                 ops: m.opLog.ops.slice(), redo: m.redo.slice() };
      })
    };
  };

  //Replace the whole library. `_seq` is floored past every id present, and the global action
  //counter past every op, so neither can mint a duplicate.
  ML.prototype.load = function(doc){
    doc = doc || {};
    var self = this;
    this.masks = (doc.masks || []).filter(function(m){ return m && m.id != null; }).map(ML.normalize);
    this.folders = (doc.folders || []).filter(function(f){ return f && f.id != null; })
                      .map(function(f){ return { id: String(f.id), name: f.name != null ? String(f.name) : 'Folder' }; });
    this._seq = (doc.seq | 0) || 0;
    var bump = function(id){
      var m = /-(\d+)$/.exec(String(id));
      if(m && +m[1] > self._seq) self._seq = +m[1];
    };
    this.masks.forEach(function(m){ bump(m.id); });
    this.folders.forEach(function(f){ bump(f.id); });
    if(L.seedActionNumber) L.seedActionNumber(this.maxAction());
    this._changed(null, 'load');
    return this;
  };

  L.MaskLibrary = ML;
})();

if(typeof module !== 'undefined' && module.exports){
  module.exports = ALand.runtime.layers.MaskLibrary;
}
