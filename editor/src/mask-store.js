//mask-store — B.masks, the editor's library of saved, reusable masks.
//
//The thin bridge over ALand.runtime.layers.MaskLibrary (pure data + op logs), the way
//B.ambience wraps AmbienceLibrary. What lives HERE is everything a pure module can't do:
//  · EVALUATE — replay a mask's op log into its whole-world grid (MaskRaster), cached by op
//    signature, with a tail-append fast path (a new stroke replays only itself);
//  · GENERATORS — noise archetypes (NoiseField, re-evaluated from params, cached by content)
//    and LIVE terrain steps (height/slope/… — LayerMask specs that re-read the ground);
//  · SAMPLING for the compositors — per-tile weight buffers (invert/amount applied), cached;
//
//LIVE TERRAIN STEPS. A height/slope/… step is not a picture, it is a RULE: it reads the ground
//under whichever layer uses the mask, per tile, at full resolution. So a mask has two faces:
//  · evaluate() — ONE whole-world grid for everything 2D (thumbnail, overlay, World, minimap):
//    live steps read the coarse composite height there (approximate, refreshed when the
//    terrain signature moves);
//  · the per-tile PROGRAM (_program) the compositors run: the static prefix as one grid, then
//    each later step pointwise — a live step through LayerMask.compute over the tile's own
//    surface, a static generator by its value grid, and a run of paint strokes as ONE affine
//    map per cell (every stroke is g → a + b·g, so a run composes to two grids, read off by
//    replaying it over 0 and over 1).
//  · resolveRef() — a mask that is just ONE live step ("rock on steep slopes") hands its
//    LayerMask spec straight back to the caller, so the fold runs it as a procedural gate: the
//    GPU splat path, not the CPU program.
//  · TELLING USERS — any change to a mask re-folds every layer/folder that links it.
//
//A layer links a mask with layer.maskRef = {id, invert, amount, enabled} (layer-store
//setMaskRef). Persisted to masks.json (save.js).
//
//Classic ES5, loaded after layer-bridge.js (grid-asset store, layer store) and before
//world-painter.js.

window.ALandEditor = window.ALandEditor || {};

(function(){
  var B = window.ALandEditor;
  var L = (window.ALand && ALand.runtime && ALand.runtime.layers) ? ALand.runtime.layers : null;
  if(!L || !L.MaskLibrary || !L.MaskRaster) return;
  var ML = L.MaskLibrary, MR = L.MaskRaster;

  var CELL_M = 4, MAX_N = 2048, MIN_N = 64;
  var TILE_CACHE_BYTES = 64 * 1024 * 1024;

  //Generator kinds. Terrain-reading ones are LIVE: each user evaluates them over its own ground
  //(see the header). Noise is a pure function of its params and re-evaluates from them.
  var TERRAIN_GENS = ['height', 'slope', 'aspect', 'curvature', 'insolation', 'wind', 'shoreline', 'water'];

  var _assetCtx = {
    resolveAsset: function(id){ return B._bakeAssets ? B._bakeAssets[id] : null; },
    resolveTip: function(id){ return B._resolveTip ? B._resolveTip(id) : null; },
    resolveGen: function(op, n, size){ return _isLiveOp(op) ? _liveWorldGrid(op, n, size) : _noiseGrid(op, n, size); }
  };

  //A LIVE terrain step: a terrain-reading generator (height/slope/…).
  function _isLiveOp(op){
    var p = op && op.payload;
    return !!(op && op.kind === 'mgen' && p && p.gen && TERRAIN_GENS.indexOf(p.gen.type) >= 0 && !p.removed);
  }
  function _liveSpec(op){
    var g = op.payload.gen;
    return L.normalizeMask(Object.assign({}, g.params || {}, { type: g.type }));
  }

  function _size(){ return B.getWorldSize ? B.getWorldSize() : null; }
  function _enc(){ return ALand.core.heightEncoding(B.director.mapJson); }
  function _gridN(size){
    var n = Math.ceil(Math.max(size[0], size[1]) / CELL_M);
    return Math.max(MIN_N, Math.min(MAX_N, n));
  }
  function _uid(){ return 'g' + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36); }

  //--- noise generator (pure; cached by content) ---------------------------------------------
  //NoiseField makes a signed height field in metres; a mask wants 0..1, so the grid is
  //auto-ranged (min→0, max→1). Deterministic: same params + n + world → same bytes.
  var _noiseCache = {}, _noiseOrder = [], NOISE_MAX = 6;
  function _noiseGrid(op, n, size){
    var g = op.payload && op.payload.gen;
    if(!g || g.type !== 'noise') return null;
    var NF = ALand.runtime.terrain && ALand.runtime.terrain.NoiseField;
    if(!NF) return null;
    var pr = g.params || {}, type = NF.TYPES.indexOf(pr.type) >= 0 ? pr.type : 'hills';
    var spec = { type: type, seed: (pr.seed | 0) || 1, params: NF.normalize(type, pr.params), n: n,
                 worldX: size[0], worldZ: size[1], vScale: 1, resolution: n };
    var key = NF.fieldId(spec, 1);
    if(_noiseCache[key]) return _noiseCache[key];
    var raw = null;
    var gpu = B._ensureNoiseGPU ? B._ensureNoiseGPU() : null;
    if(gpu){ try { raw = gpu.generate(spec); } catch(e){ raw = null; } }
    if(!raw){ try { raw = NF.generate(spec); } catch(err){ console.warn('[a-faraway-land] mask noise failed:', err); return null; } }
    var lo = Infinity, hi = -Infinity, i;
    for(i = 0; i < raw.length; i++){ var v = raw[i]; if(v < lo) lo = v; if(v > hi) hi = v; }
    var out = new Float32Array(raw.length), span = hi - lo;
    for(i = 0; i < raw.length; i++) out[i] = span > 0 ? (raw[i] - lo) / span : 0.5;
    _noiseCache[key] = out; _noiseOrder.push(key);
    while(_noiseOrder.length > NOISE_MAX) delete _noiseCache[_noiseOrder.shift()];
    return out;
  }

  //--- a live step over the whole world (its 2D face) ----------------------------------------
  //The coarse composite height at n×n (pinned pyramid, metres → stored 0..1 units) run through
  //LayerMask.compute with the fold's geometry. Cached by spec + terrain signature, so a redraw
  //doesn't re-read the pyramid until the ground moves.
  var _liveCache = {}, _liveOrder = [], LIVE_MAX = 6;
  function _liveWorldGrid(op, n, size){
    var spec = _liveSpec(op);
    var key = JSON.stringify(spec) + '|' + n + '|' + size[0] + 'x' + size[1] + '|' + _terrainSig();
    if(_liveCache[key]) return _liveCache[key];
    var WP = B.worldPainter;
    var hs = (WP && WP.heightGridMetres) ? WP.heightGridMetres(n, false) : null;
    if(!hs || !hs.H) return null;
    var enc = _enc(), span = (enc[1] - enc[0]) || 1, H = hs.H;
    var surf = new Float32Array(H.length);
    for(var i = 0; i < H.length; i++) surf[i] = (H[i] - enc[0]) / span;
    var out = L.LayerMask.compute(spec, surf,
      { width: n, height: n, spacingWorld: size[0] / n, vScale: span, seaLevelN: B.director._seaLevelN });
    if(!out) return null;
    _liveCache[key] = out; _liveOrder.push(key);
    while(_liveOrder.length > LIVE_MAX) delete _liveCache[_liveOrder.shift()];
    return out;
  }

  //A signature of the visible terrain (layer op signatures): when it moves, the 2D face of a
  //live step is stale.
  function _terrainSig(){
    if(!B.layers || !B.layers._stack) return '';
    var s = '';
    B.layers._stack.layers.forEach(function(l){
      if(l.kind !== 'terrain' || !l.visible) return;
      var ops = l.opLog ? l.opLog.ops : [];
      s += l.id + ':' + ops.length + ':' + (ops.length ? ops[ops.length - 1].action : 0) + ':' + l.opacity + ':' + l.blend + ':' + l.aboveWater + ':' + l.belowWater + '|';
    });
    return s;
  }

  //--- evaluation cache ------------------------------------------------------------------------
  //id → { sig, actions[], grid, n }. `actions` is the effective op list as action numbers, so a
  //new sig whose list EXTENDS the cached one replays only the tail onto the cached grid.
  var _eval = {}, _liveSeq = 0;
  var _progs = {};          //id → { sig, prog, acts, n, size } — the per-tile live program (see _program)
  var _progSeq = 0, _progTiles = new Map(), _progTileBytes = 0;   //sampled program inputs (_tileInputs)

  //Bilinear sample of an n×n world grid onto a tile lattice — MaskRaster.sampleTile's exact
  //math (gridAt per texel), with the column indices/weights computed once per tile instead of
  //once per texel.
  function _sampleTile(g, n, size, x0, z0, sx, sz, w, h){
    var out = new Float32Array(w * h);
    var dx = w > 1 ? sx / (w - 1) : 0, dz = h > 1 ? sz / (h - 1) : 0;
    var ia = new Int32Array(w), ib = new Int32Array(w), tx = new Float32Array(w), i, j;
    for(i = 0; i < w; i++){
      var fx = (x0 + i * dx) / size[0] * n - 0.5;
      if(fx < 0) fx = 0; else if(fx > n - 1) fx = n - 1;
      var a = fx | 0; ia[i] = a; ib[i] = a < n - 1 ? a + 1 : a; tx[i] = fx - a;
    }
    for(j = 0; j < h; j++){
      var fz = (z0 + j * dz) / size[1] * n - 0.5;
      if(fz < 0) fz = 0; else if(fz > n - 1) fz = n - 1;
      var za = fz | 0, zb = za < n - 1 ? za + 1 : za, tz = fz - za, r0 = za * n, r1 = zb * n, o = j * w;
      for(i = 0; i < w; i++){
        var t = tx[i], A = ia[i], Bx = ib[i];
        out[o + i] = (g[r0 + A] * (1 - t) + g[r0 + Bx] * t) * (1 - tz) + (g[r1 + A] * (1 - t) + g[r1 + Bx] * t) * tz;
      }
    }
    return out;
  }
  var _tiles = new Map(), _tileBytes = 0;

  function _effOps(m){ return MR.effectiveMaskOps(m.opLog.ops); }
  function _sigOf(m, eff){
    var s = m.base + ':' + m.n + ':';
    for(var i = 0; i < eff.length; i++){
      var p = eff[i].payload;
      s += eff[i].action + (eff[i].kind === 'mgen' && p && p.genUid ? '@' + p.genUid : '') + '.';
    }
    return s;
  }

  function _dropTilesFor(id){
    var pre = id + '@';
    _tiles.forEach(function(v, k){ if(k.indexOf(pre) === 0){ _tileBytes -= v.byteLength; _tiles['delete'](k); } });
  }

  //--- the store -------------------------------------------------------------------------------
  B.masks = {
    _lib: null,
    _subs: [],
    _rev: 0,

    _get: function(){
      if(!this._lib){
        this._lib = new ML();
        var self = this;
        this._lib.onChanged = function(id, why){ self._onLibChanged(id, why); };
      }
      return this._lib;
    },
    _emit: function(){ this._rev++; this._subs.slice().forEach(function(fn){ try { fn(); } catch(e){} }); },
    subscribe: function(fn){
      this._get(); this._subs.push(fn);
      var self = this;
      return function(){ var i = self._subs.indexOf(fn); if(i >= 0) self._subs.splice(i, 1); };
    },
    rev: function(){ return this._rev; },

    //A mask's content changed (or it was removed) → every user re-folds. Meta edits (name,
    //colour, folder) and library-only changes just re-render the UI.
    _onLibChanged: function(id, why){
      //A live-painted grid handed in with the op (appendOp's 3rd arg) becomes the cached
      //result BEFORE anyone is told — so nobody replays the stroke that was just painted.
      var pp = this._promoteNext;
      if(pp && why === 'append' && pp.id === id){ this._promoteNext = null; this._promote(id, pp.grid); }
      if(id && why !== 'meta' && why !== 'create'){
        _dropTilesFor(id);
        if(why === 'remove'){ delete _eval[id]; delete _progs[id]; }
        var sc = this._scopeNext; this._scopeNext = null;
        this._notifyUsers(id, (sc && why === 'append' && sc.id === id) ? sc : null);
      }
      this._emit();
    },
    //`scope` = { tiles, pure } from a 3D stroke (appendOp): the stroke only changed the mask
    //inside its footprint, so texture users refold just those splat tiles — unless the mask
    //just left the one-live-step fast path (`pure` flipped), which changes the fold PLAN.
    _notifyUsers: function(id, scope){
      if(!B.layers || !B.layers._stack) return;
      var users = B.layers.maskUsers(id), m = this.get(id);
      var stay = !!(scope && scope.tiles && m && B._scheduleTextureTiles);
      if(stay){ var pr = this._program(m); stay = !!(pr && pr.pure) === scope.pure; }
      for(var i = 0; i < users.length; i++){
        if(stay && B.layers._stack.chunkOf(users[i]) === 'texture'){ B._scheduleTextureTiles(scope.tiles); continue; }
        B.layers._recompose(users[i]);
      }
      if(B.onChange) B.onChange();
    },

    //--- reads --------------------------------------------------------------------------------
    list: function(){ return this._get().list(); },
    get: function(id){ return this._get().get(id); },
    folders: function(){ return this._get().folders; },
    users: function(id){ return B.layers && B.layers.maskUsers ? B.layers.maskUsers(id) : []; },
    gridN: function(){ var s = _size(); return s ? _gridN(s) : 512; },
    isTerrainGen: function(type){ return TERRAIN_GENS.indexOf(type) >= 0; },
    TERRAIN_GENS: TERRAIN_GENS,

    //--- library edits ------------------------------------------------------------------------
    create: function(spec){
      spec = spec || {};
      var m = this._get().create({ name: spec.name, base: spec.base, folder: spec.folder, n: spec.n || this.gridN() });
      return m;
    },
    rename: function(id, name){ return this._get().update(id, { name: name }); },
    update: function(id, patch){ return this._get().update(id, patch); },
    duplicate: function(id, name){ return this._get().duplicate(id, name); },
    //Deleting a mask unlinks it from every user first (they fall back to unmasked).
    remove: function(id){
      var users = this.users(id);
      for(var i = 0; i < users.length; i++) B.layers.setMaskRef(users[i].id, null);
      return this._get().remove(id);
    },
    createFolder: function(name){ return this._get().createFolder(name); },
    renameFolder: function(id, name){ return this._get().renameFolder(id, name); },
    deleteFolder: function(id){ return this._get().deleteFolder(id); },

    //Link a mask to a layer/folder (keeps its invert/amount if it already had a link).
    assign: function(layerId, maskId){
      if(!B.layers) return;
      if(maskId == null){ B.layers.setMaskRef(layerId, null); return; }
      B.layers.setMaskRef(layerId, { id: maskId, enabled: true });
    },
    //A fresh mask for this layer, linked to it. Returns the mask.
    createFor: function(layerId, spec){
      var m = this.create(spec);
      if(layerId) this.assign(layerId, m.id);
      return m;
    },
    //Fork the mask this layer links into a private copy and relink just this layer.
    makeUnique: function(layerId){
      var l = B.layers && B.layers._stack ? B.layers._stack.find(layerId) : null;
      if(!l || !l.maskRef) return null;
      var m = this.duplicate(l.maskRef.id);
      if(m) B.layers.setMaskRef(layerId, { id: m.id });
      return m;
    },

    //--- op log -------------------------------------------------------------------------------
    //`liveGrid` (optional): the grid already painted with this op applied (3D mask brush) —
    //promoted into the cache instead of replaying the op.
    //`tiles` (optional): the splat tile ids the op can touch (a 3D stroke's footprint) — texture
    //users then refold only those.
    appendOp: function(id, spec, liveGrid, tiles){
      this._promoteNext = liveGrid ? { id: id, grid: liveGrid } : null;
      var m = this.get(id), pr = (tiles && m) ? this._program(m) : null;
      this._scopeNext = tiles ? { id: id, tiles: tiles, pure: !!(pr && pr.pure) } : null;
      try { return this._get().appendOp(id, spec); }
      finally { this._promoteNext = null; this._scopeNext = null; }
    },
    undo: function(id){ return this._get().undo(id); },
    redo: function(id){ return this._get().redo(id); },
    canUndo: function(id){ var m = this.get(id); return !!(m && m.opLog.ops.length); },
    canRedo: function(id){ var m = this.get(id); return !!(m && m.redo.length); },
    deleteOp: function(action){ return this._get().deleteOp(action); },
    ownerOfAction: function(action){ return this._get().ownerOfAction(action); },
    //History rows for every mask op (merged into the layer timeline).
    timeline: function(){
      var rows = [];
      this.list().forEach(function(m){
        m.opLog.ops.forEach(function(op){
          rows.push({ action: op.action, layerId: ML.layerIdOf(m.id), layerName: 'Mask · ' + m.name,
                      kind: 'mask', label: L.opLabel(op) });
        });
      });
      return rows;
    },

    //--- generator steps ----------------------------------------------------------------------
    //Add a generator step. gen = {type, params}; opts = {combine, amount, invert, levels}.
    //Terrain kinds are LIVE (a LayerMask spec, re-read from the ground wherever it is used).
    addGenerator: function(id, gen, opts){
      var m = this.get(id);
      if(!m || !gen) return null;
      var payload = this._genPayload(_uid(), gen, opts || {});
      return this.appendOp(id, { kind: 'mgen', toolId: gen.type, payload: payload });
    },
    //Edit a step: files a superseding op with the same genUid (replays in the original slot).
    updateGenerator: function(id, genUid, patch){
      var cur = this.stepOf(id, genUid);
      if(!cur) return null;
      var p = cur.payload, gen = p.gen;
      if(patch.gen) gen = { type: patch.gen.type || gen.type, params: patch.gen.params || gen.params };
      var payload = this._genPayload(genUid, gen, {
        combine: patch.combine != null ? patch.combine : p.combine,
        amount: patch.amount != null ? patch.amount : p.amount,
        invert: patch.invert != null ? patch.invert : p.invert,
        levels: patch.levels || p.levels
      });
      return this.appendOp(id, { kind: 'mgen', toolId: gen.type, payload: payload });
    },
    removeGenerator: function(id, genUid){
      var cur = this.stepOf(id, genUid);
      if(!cur) return null;
      return this.appendOp(id, { kind: 'mgen', toolId: cur.payload.gen.type,
                                 payload: { genUid: genUid, gen: cur.payload.gen, removed: true } });
    },
    _genPayload: function(genUid, gen, opts){
      var q = MR.normalizeGenPayload({ genUid: genUid, gen: gen, combine: opts.combine, amount: opts.amount,
                                      invert: opts.invert, levels: opts.levels });
      var params = gen.params || {};
      if(TERRAIN_GENS.indexOf(gen.type) >= 0){
        params = L.normalizeMask(Object.assign({}, params, { type: gen.type }));
        delete params.type;
      }
      return { genUid: genUid, gen: { type: gen.type, params: params }, combine: q.combine,
               amount: q.amount, invert: q.invert, levels: q.levels };
    },
    //The live (newest) op of one generator step, or null.
    stepOf: function(id, genUid){
      var m = this.get(id);
      if(!m) return null;
      for(var i = m.opLog.ops.length - 1; i >= 0; i--){
        var op = m.opLog.ops[i];
        if(op.kind === 'mgen' && op.payload && op.payload.genUid === genUid) return op.payload.removed ? null : op;
      }
      return null;
    },
    //The mask's steps for the UI, in replay order: generators one row each, runs of paint
    //collapsed into one row. [{kind:'gen', op, stale} | {kind:'paint', count, first, last}]
    steps: function(id){
      var m = this.get(id);
      if(!m) return [];
      var eff = _effOps(m), out = [], run = null;
      for(var i = 0; i < eff.length; i++){
        var op = eff[i];
        if(op.kind === 'mgen'){
          run = null;
          out.push({ kind: 'gen', op: op });
        } else {
          if(!run){ run = { kind: 'paint', count: 0, ops: [] }; out.push(run); }
          run.count++; run.ops.push(op);
        }
      }
      return out;
    },

    //--- evaluation ---------------------------------------------------------------------------
    //{ grid: Float32Array(n²) 0..1, n, size, sig } — the mask over the whole world.
    evaluate: function(id){
      var m = this.get(id), size = _size();
      if(!m || !size) return null;
      var n = m.n || _gridN(size);
      var eff = _effOps(m), sig = _sigOf(m, eff) + '|' + size[0] + 'x' + size[1];
      var tsig = eff.some(_isLiveOp) ? _terrainSig() : '';
      if(tsig) sig += '|t:' + tsig;                             //live steps follow the ground
      var c = _eval[id];
      if(c && c.sig === sig) return c;
      //A 3D stroke is in flight: its live grid IS the mask until the stroke files (promote)
      //or is abandoned (_unlive). Replaying the committed log here would erase it mid-drag.
      if(c && c.live) return c;
      var acts = eff.map(function(o){ return o.action; });
      var grid = null, start = 0;
      if(c && !c.live && c.actions && c.n === n && c.size === size[0] + 'x' + size[1] && c.tsig === tsig && c.actions.length <= acts.length){
        var prefix = true;
        for(var i = 0; i < c.actions.length; i++) if(c.actions[i] !== acts[i]){ prefix = false; break; }
        //Only extend when the tail holds no superseded generator (that would move a slot).
        if(prefix){ grid = c.grid; start = c.actions.length; }
      }
      grid = MR.replay(eff.slice(start), n, size, start ? 0 : m.base, _assetCtx, grid);
      c = _eval[id] = { sig: sig, tsig: tsig, actions: acts, grid: grid, n: n, size: size[0] + 'x' + size[1], worldSize: size };
      return c;
    },
    //Hand a grid painted live (3D mask brush / World) to the cache as the result of the op
    //just appended, so the release doesn't replay it again.
    _promote: function(id, grid){
      var m = this.get(id), size = _size();
      if(!m || !size) return;
      var eff = _effOps(m);
      var tsig = eff.some(_isLiveOp) ? _terrainSig() : '';
      _eval[id] = { sig: _sigOf(m, eff) + '|' + size[0] + 'x' + size[1] + (tsig ? '|t:' + tsig : ''), tsig: tsig,
                    actions: eff.map(function(o){ return o.action; }),
                    grid: grid, n: m.n || _gridN(size), size: size[0] + 'x' + size[1], worldSize: size };
    },

    //While a 3D stroke is in flight: let the compositors read the LIVE grid (a throwaway sig,
    //so the tile cache can't confuse it with a committed state, and never tail-extended).
    _live: function(id, grid){
      var c = _eval[id];
      if(!c) return;
      _liveSeq++;
      _eval[id] = { sig: 'live#' + _liveSeq, actions: null, live: true, grid: grid, n: c.n, size: c.size, worldSize: c.worldSize };
    },

    //Drop a live entry (stroke abandoned / mask edit left mid-drag): back to the committed log.
    _unlive: function(id){ var c = _eval[id]; if(c && c.live){ delete _eval[id]; _dropTilesFor(id); } },

    //One mask value at a world point (bilinear). 1 when the mask doesn't resolve.
    sampleAt: function(id, wx, wz){
      var e = this.evaluate(id);
      return e ? MR.gridAt(e.grid, e.n, e.worldSize, wx, wz) : 1;
    },

    //--- live programs ------------------------------------------------------------------------
    //Does this mask hold a live terrain step? (Its value depends on the ground it is used over.)
    isLive: function(id){ var m = this.get(id); return !!(m && _effOps(m).some(_isLiveOp)); },
    //The LayerMask specs of a mask's live steps — "does this read the ground / the waterline /
    //the insolation field?" questions ask these.
    liveSpecs: function(id){ var m = this.get(id); return m ? _effOps(m).filter(_isLiveOp).map(_liveSpec) : []; },

    //A layer/folder's link, resolved for a fold plan: { spec, ref }. A mask that is just ONE
    //full-strength live step ("rock on steep slopes") comes back as its procedural `spec`
    //(ref null) — the fold then runs it exactly as it ran the old rule, GPU path included.
    //Anything else comes back as `ref` (the static tile path, or the per-tile live program).
    resolveRef: function(ref){
      if(!L.maskRefActive(ref)) return { spec: null, ref: null };
      var m = this.get(ref.id);
      if(!m) return { spec: null, ref: null };
      var prog = this._program(m);
      if(prog && prog.pure && ref.amount >= 1){
        var spec = Object.assign({}, prog.pure);
        if(ref.invert) spec.invert = !spec.invert;
        return { spec: spec, ref: null };
      }
      return { spec: null, ref: ref };
    },

    //The per-tile program of a mask with live steps (null when it has none), cached by op sig.
    //A paint run is kept as its two endpoint grids P0 = run(0) and P1 = run(1): every stroke is
    //affine per cell, so the run maps g → P0 + (P1 − P0)·g. That makes a new stroke CHEAP to
    //fold in: when the log only grew by paint at the tail, the stroke is applied to P0 and P1
    //in place (two single-stroke rasterizations) instead of recompiling — re-replaying every
    //stroke ever painted, twice, on every release.
    _program: function(m){
      var size = _size();
      if(!size) return null;
      var eff = _effOps(m), sig = _sigOf(m, eff) + '|' + size[0] + 'x' + size[1];
      var c = _progs[m.id];
      if(c && c.sig === sig) return c.prog;
      var acts = eff.map(function(o){ return o.action; }), k;
      //Tail-extend: same lattice, the old effective list is a prefix, and the tail is paint only.
      if(c && c.prog && c.n === (m.n || _gridN(size)) && c.size === size[0] + 'x' + size[1] && c.acts.length < acts.length){
        var ok = true;
        for(k = 0; k < c.acts.length; k++) if(c.acts[k] !== acts[k]){ ok = false; break; }
        for(k = c.acts.length; ok && k < eff.length; k++) if(eff[k].kind === 'mgen') ok = false;
        if(ok){
          var pr = c.prog, last = pr.steps[pr.steps.length - 1];
          if(!last || last.k !== 'aff'){
            var z = new Float32Array(pr.n * pr.n), o1 = new Float32Array(pr.n * pr.n); o1.fill(1);
            last = { k: 'aff', P0: z, P1: o1 }; pr.steps.push(last);
          }
          for(k = c.acts.length; k < eff.length; k++){
            MR.applyOp(last.P0, pr.n, pr.size, eff[k], _assetCtx);
            MR.applyOp(last.P1, pr.n, pr.size, eff[k], _assetCtx);
          }
          pr.pure = null; pr.uid = ++_progSeq;
          _progs[m.id] = { sig: sig, prog: pr, acts: acts, n: c.n, size: c.size };
          return pr;
        }
      }
      var prog = null, f = -1;
      for(k = 0; k < eff.length; k++) if(_isLiveOp(eff[k])){ f = k; break; }
      var n = m.n || _gridN(size);
      if(f >= 0){
        prog = { uid: ++_progSeq, n: n, size: size, base: m.base, prefix: null, steps: [], pure: null };
        //Just one full-strength live step over a constant base → its spec IS the mask.
        if(eff.length === 1){
          var q0 = MR.normalizeGenPayload(eff[0].payload);
          var passes = q0.amount >= 1 && q0.levels[0] === 0 && q0.levels[1] === 1 &&
            (m.base ? (q0.combine === 'set' || q0.combine === 'min' || q0.combine === 'mul')
                    : (q0.combine === 'set' || q0.combine === 'add' || q0.combine === 'max'));
          if(passes){ var sp = _liveSpec(eff[0]); if(q0.invert) sp.invert = !sp.invert; prog.pure = sp; }
        }
        if(f > 0) prog.prefix = MR.replay(eff.slice(0, f), n, size, m.base, _assetCtx);
        var run = [];
        var flush = function(){
          if(!run.length) return;
          prog.steps.push({ k: 'aff', P0: MR.replay(run, n, size, 0, _assetCtx), P1: MR.replay(run, n, size, 1, _assetCtx) });
          run = [];
        };
        for(k = f; k < eff.length; k++){
          var op = eff[k];
          if(op.kind !== 'mgen'){ run.push(op); continue; }
          flush();
          var q = MR.normalizeGenPayload(op.payload);
          if(_isLiveOp(op)) prog.steps.push({ k: 'live', spec: _liveSpec(op), q: q });
          else { var v = MR.genValues(op, n, size, _assetCtx); if(v) prog.steps.push({ k: 'gen', v: v, q: q }); }
        }
        flush();
      }
      _progs[m.id] = { sig: sig, prog: prog, acts: acts, n: n, size: size[0] + 'x' + size[1] };
      return prog;
    },

    //The program's terrain-INDEPENDENT inputs sampled onto one tile lattice (prefix, generator
    //values, paint-run endpoints) — cached by program uid + tile, since a sculpt dab or a
    //texture refold re-runs the same tiles over and over while only the ground changes. Only
    //the live steps are recomputed per run.
    _tileInputs: function(prog, x0, z0, sx, sz, w, h){
      var key = prog.uid + '|' + x0 + ',' + z0 + ',' + sx + ',' + sz + ',' + w + 'x' + h;
      var hit = _progTiles.get(key);
      if(hit){ _progTiles['delete'](key); _progTiles.set(key, hit); return hit; }
      var S = function(g){ return _sampleTile(g, prog.n, prog.size, x0, z0, sx, sz, w, h); };
      var bytes = 0, inp = { prefix: prog.prefix ? S(prog.prefix) : null, steps: [] };
      if(inp.prefix) bytes += inp.prefix.byteLength;
      for(var s = 0; s < prog.steps.length; s++){
        var st = prog.steps[s], e = null;
        if(st.k === 'gen'){ e = S(st.v); bytes += e.byteLength; }
        else if(st.k === 'aff'){ e = [S(st.P0), S(st.P1)]; bytes += e[0].byteLength * 2; }
        inp.steps.push(e);
      }
      inp.bytes = bytes;
      _progTiles.set(key, inp); _progTileBytes += bytes;
      while(_progTileBytes > TILE_CACHE_BYTES && _progTiles.size > 1){
        var k0 = _progTiles.keys().next().value;
        _progTileBytes -= _progTiles.get(k0).bytes; _progTiles['delete'](k0);
      }
      return inp;
    },

    //Run a live program over one tile's lattice. `surf` = the tile's normalized height surface
    //(the ground below the user), `geom` = LayerMask geometry. null when it can't resolve.
    _runTile: function(prog, x0, z0, sx, sz, w, h, surf, geom){
      var inp = this._tileInputs(prog, x0, z0, sx, sz, w, h), n = w * h, i;
      //Mid-SCULPT-stroke: the per-dab texture refold (layer-bridge _onSculptDab) is the GPU
      //path's luxury — the shader re-reads the moving ground for free. On the CPU it is a
      //LayerMask.compute per touched tile per dab, which is what made sculpting judder over a
      //painted live mask. So while a sculpt drag is in flight, hold this tile's last result;
      //the release refold (B._fileStroke clears the flag) brings it up to date.
      if(inp.last && B._sculptLive && (performance.now() - (B._sculptDabAt || 0)) < 1000) return inp.last.slice();
      var g = new Float32Array(n);
      if(inp.prefix) g.set(inp.prefix); else if(prog.base) g.fill(1);
      for(var s = 0; s < prog.steps.length; s++){
        var st = prog.steps[s];
        if(st.k === 'live'){
          if(!surf || surf.length !== n) return null;
          var v = L.LayerMask.compute(st.spec, surf, geom);
          if(v) MR.combineInto(g, v, st.q);
        } else if(st.k === 'gen'){
          MR.combineInto(g, inp.steps[s], st.q);
        } else {
          var P0 = inp.steps[s][0], P1 = inp.steps[s][1];
          for(i = 0; i < n; i++){ var r = P0[i] + (P1[i] - P0[i]) * g[i]; g[i] = r < 0 ? 0 : (r > 1 ? 1 : r); }
        }
      }
      inp.last = g.slice();
      return g;
    },
    //Same, at one world point (object placement). pt = { getHeight(x,z), opts } for
    //LayerMask.weightAtPoint.
    _runPoint: function(prog, wx, wz, pt){
      var LM = L.LayerMask, at = function(grid){ return MR.gridAt(grid, prog.n, prog.size, wx, wz); };
      var g = new Float32Array([prog.prefix ? at(prog.prefix) : (prog.base ? 1 : 0)]);
      for(var s = 0; s < prog.steps.length; s++){
        var st = prog.steps[s];
        if(st.k === 'live'){
          if(!pt || !pt.getHeight || !LM.weightAtPoint) continue;
          MR.combineInto(g, new Float32Array([LM.weightAtPoint(st.spec, pt.getHeight, wx, wz, pt.opts || {})]), st.q);
        } else if(st.k === 'gen') MR.combineInto(g, new Float32Array([at(st.v)]), st.q);
        else {
          var p0 = at(st.P0), r = p0 + (at(st.P1) - p0) * g[0];
          g[0] = r < 0 ? 0 : (r > 1 ? 1 : r);
        }
      }
      return g[0];
    },

    //The gate weight a maskRef applies at a point: invert + amount folded in, 1 when off.
    //`pt` (optional) lets a live mask read the ground there: { getHeight(x,z), opts }.
    refWeightAt: function(ref, wx, wz, pt){
      if(!L.maskRefActive(ref)) return 1;
      var m = this.get(ref.id);
      if(!m) return 1;
      var prog = this._program(m), v;
      if(prog) v = this._runPoint(prog, wx, wz, pt);
      else {
        var e = this.evaluate(ref.id);
        if(!e) return 1;
        v = MR.gridAt(e.grid, e.n, e.worldSize, wx, wz);
      }
      if(ref.invert) v = 1 - v;
      return 1 - ref.amount * (1 - v);
    },

    //Per-tile gate weights for a maskRef over the tile [x0,x0+sx]×[z0,z0+sz] at w×h texels
    //(edge texels on the border — the height/splat tile lattice). Static masks are cached by
    //mask sig + ref + tile; a live one runs its program over `surf` (never cached — the
    //surface is the caller's). null = inactive / unresolvable (caller treats as all-ones).
    refTile: function(ref, x0, z0, sx, sz, w, h, surf, geom){
      if(!L.maskRefActive(ref)) return null;
      var m = this.get(ref.id);
      var prog = m ? this._program(m) : null;
      var inv = ref.invert, a = ref.amount, i, t;
      if(prog){
        t = this._runTile(prog, x0, z0, sx, sz, w, h, surf, geom);
        if(!t) return null;
        for(i = 0; i < t.length; i++){ var lv = inv ? 1 - t[i] : t[i]; t[i] = 1 - a * (1 - lv); }
        return t;
      }
      return this._staticTile(ref, x0, z0, sx, sz, w, h);
    },
    //Gate weights from the mask's WHOLE-WORLD evaluation, live steps included (evaluate()
    //resolves them against the whole terrain at the mask's own grid resolution). For readers
    //with no streamed tile surface to hand — the ambience beds, whose regions are painted and
    //shipped whole-world — where refTile's per-tile live program would have nothing to run on.
    refTileWorld: function(ref, x0, z0, sx, sz, w, h){
      if(!L.maskRefActive(ref) || !this.get(ref.id)) return null;
      return this._staticTile(ref, x0, z0, sx, sz, w, h);
    },
    _staticTile: function(ref, x0, z0, sx, sz, w, h){
      var inv = ref.invert, a = ref.amount, i, t;
      var e = this.evaluate(ref.id);
      if(!e) return null;
      var key = ref.id + '@' + e.sig + '|' + (ref.invert ? 1 : 0) + ':' + ref.amount + '|' + x0 + ',' + z0 + ',' + sx + ',' + sz + ',' + w + 'x' + h;
      var hit = _tiles.get(key);
      if(hit){ _tiles['delete'](key); _tiles.set(key, hit); return hit; }
      t = MR.sampleTile(e.grid, e.n, e.worldSize, x0, z0, sx, sz, w, h);
      for(i = 0; i < t.length; i++){ var v = inv ? 1 - t[i] : t[i]; t[i] = 1 - a * (1 - v); }
      _tiles.set(key, t); _tileBytes += t.byteLength;
      while(_tileBytes > TILE_CACHE_BYTES && _tiles.size > 1){
        var k0 = _tiles.keys().next().value;
        _tileBytes -= _tiles.get(k0).byteLength; _tiles['delete'](k0);
      }
      return t;
    },
    //Same, for a streamed tile record {lod, x, y, width, height}. `surf` = that tile's
    //normalized height surface (the ground below the user) for live masks.
    refTileFor: function(ref, tile, surf){
      if(!L.maskRefActive(ref) || !tile) return null;
      var ts = (B.director && B.director.heightSource) ? B.director.heightSource.tileSize : 256;
      var ext = ts * Math.pow(2, tile.lod);
      var geom = null;
      if(surf && B.director){
        var enc = _enc();
        geom = { width: tile.width, height: tile.height, spacingWorld: ext / (tile.width > 1 ? tile.width - 1 : 1),
                 vScale: (enc[1] - enc[0]) || 1, seaLevelN: B.director._seaLevelN };
        //The four edge-adjacent tiles' surfaces, so slope/curvature at a border texel is the same
        //central difference the neighbour takes (see LayerMask.compute). Each is optional: one
        //that is not resident leaves that side one-sided, as before.
        var hc = B.director.heightCache, tid = ALand.core.tileMath.tileId, nbr = {}, any = false;
        [['l', -1, 0], ['r', 1, 0], ['u', 0, -1], ['d', 0, 1]].forEach(function(d){
          var gx = tile.x + d[1], gy = tile.y + d[2];
          if(!hc || gx < 0 || gy < 0) return;
          var nt = hc.get(tid(tile.lod, gx, gy));
          if(nt && nt.data && nt.data.length === surf.length){ nbr[d[0]] = nt.data; any = true; }
        });
        if(any) geom.nbr = nbr;
      }
      return this.refTile(ref, tile.x * ext, tile.y * ext, ext, ext, tile.width, tile.height, surf, geom);
    },

    //Greyscale RGBA thumbnail (size×size) of a mask, for lists and the slot.
    thumbnail: function(id, size){
      var e = this.evaluate(id);
      size = size || 64;
      var out = new Uint8ClampedArray(size * size * 4);
      if(!e) return out;
      for(var j = 0; j < size; j++) for(var i = 0; i < size; i++){
        var v = MR.gridAt(e.grid, e.n, e.worldSize, (i + 0.5) / size * e.worldSize[0], (j + 0.5) / size * e.worldSize[1]);
        var o = (j * size + i) * 4, c = Math.round(v * 255);
        out[o] = out[o + 1] = out[o + 2] = c; out[o + 3] = 255;
      }
      return out;
    },

    //--- a new project's starter masks ------------------------------------------------------
    //The default stack auto-textures rock on the steep slopes and dirt on the low ground. Those
    //gates are masks like any other: made here (the stack itself knows nothing of the library)
    //and linked to the stack's Rock / Dirt layers. Only for a project with no saved stack.
    seedDefaults: function(){
      if(!B.layers || !B.layers._stack || this.list().length) return 0;
      var self = this, made = 0;
      var DEFAULTS = [
        { layer: 'Rock', name: 'Steep slopes', gen: { type: 'slope',  params: { min: 30, max: 90, feather: 10 } } },
        { layer: 'Dirt', name: 'Low ground',   gen: { type: 'height', params: { min: 0, max: 0.35, feather: 0.08 } } }
      ];
      DEFAULTS.forEach(function(d){
        var l = B.layers._stack.layers.find(function(x){ return x.kind === 'texture' && x.name === d.layer; });
        if(!l || l.maskRef) return;
        var m = self._get().create({ name: d.name, base: 0, n: self.gridN() });
        self._get().appendOp(m.id, { kind: 'mgen', toolId: d.gen.type, payload: self._genPayload(_uid(), d.gen, { combine: 'set' }) });
        m.redo.length = 0;
        l.maskRef = L.normalizeMaskRef({ id: m.id, enabled: true });
        made++;
      });
      if(made && B.layers._bump) B.layers._bump();
      return made;
    },

    //--- persistence --------------------------------------------------------------------------
    serialize: function(){ return this._get().serialize(); },
    load: function(doc){
      for(var k in _eval) delete _eval[k];
      for(var k2 in _progs) delete _progs[k2];
      _progTiles.clear(); _progTileBytes = 0;
      _tiles.clear(); _tileBytes = 0;
      this._get().load(doc);
    },
    //Every grid asset any mask op references, INCLUDING redo stacks (save.js GC scan).
    assetOps: function(){
      var out = [];
      this.list().forEach(function(m){ out.push(m.opLog.ops, m.redo); });
      return out;
    }
  };
})();
