//world-painter — the World workspace's model (B.worldPainter).
//
//The World workspace paints the WHOLE MAP flat, in 2D, at a coarse fixed resolution (4 m a
//cell, capped at 2048²): terrain height as greys, texture coverage and ambience beds as
//black→white masks. Painting here never touches the 3D terrain. Every dab lands in a plain
//Float32 grid, so a mountain-range-sized brush is instant instead of ~1 s a dab through the
//tile journal (memory: region-painter-idea). The 3D world only changes ONCE, when you leave
//the workspace: push() files ONE grid op per layer you painted, all in one undo group.
//
//WHAT GETS FILED, per chunk:
//  terrain — a whole-world 'bake' op (the same op erosion / import / route carve file), whose
//            grid is the DELTA you painted (cur − orig, metres → stored units), smoothed and
//            2× upsampled on the way out so 4 m cells never print as creases. A delta, not an
//            absolute: fine detail you didn't paint over survives untouched.
//  texture — a 'covgrid' op in mode 'set': the painted values (srcId) + the weight you painted
//            them with (weightId). TextureCompositor sets data·(1−m) + v·m, so an eraser can
//            LOWER coverage, which the shore bake's MAX-fold covgrid never could.
//  bed     — a 'bedPaint' op carrying the same two grids; PaintRaster sets the same way.
//Every op carries payload.world = true, which the history panel labels "World paint".
//
//WHY THE TEXTURE/BED READS ARE OP REPLAYS, not the compositor caches: those caches only hold
//RESIDENT tiles, so anything off-screen reads 0 — and a push that 'set' those zeros would
//wipe paint you couldn't see. The replays here are residency-independent (pure op-log math).
//The texture one is an APPROXIMATION of the real BrushEngine replay (COVER deposit + bucket +
//covgrid; blur and selection transforms are skipped); it only shows the mask and seeds the
//values you paint over, and a push only writes where you actually painted (m > 0).
//
//Grids: n×n over the world, cell centres at (i+0.5)/n (the lattice every grid asset in the
//editor uses), row-major z-down. Terrain values are METRES.
(function(){
  'use strict';
  var B = window.ALandEditor;
  if(!B) return;
  var L = window.ALand && ALand.runtime && ALand.runtime.layers;
  var T = window.ALand && ALand.runtime && ALand.runtime.tools;

  var CELL_M = 4, MAX_N = 2048, MIN_N = 64;
  var BLOCK = 64;                 //undo copy-on-write block edge, in cells
  var UNDO_MAX = 40;

  var S = null;                   //the live session; null outside the workspace
  //Terrain tools the World workspace runs, all through their registered 3D kernels.
  var WORLD_KERNELS = { raise: 1, lower: 1, smooth: 1, flatten: 1, ridge: 1, erode: 1, noise: 1, stamp: 1, heightBrush: 1 };

  function _size(){ return B.getWorldSize ? B.getWorldSize() : null; }
  function _enc(){ return ALand.core.heightEncoding(B.director.mapJson); }
  function _layer(id){ return (B.layers && B.layers._stack) ? B.layers._stack.find(id) : null; }
  function _chunk(l){ return (l && B.layers && B.layers._stack) ? B.layers._stack.chunkOf(l) : null; }

  //--- which layers you can paint into ------------------------------------------------------
  //Only layers whose contribution IS a painted 2D map: hand-sculpted terrain, painted
  //texture, ambience beds. Excluded: group nodes, the Base Heightmap / base texture (floors,
  //not paint), route-generated texture (re-derived from the road), and terrain layers driven
  //by a generator (a live noise op, a route carve) — painting those would be overwritten the
  //next time the generator re-runs.
  function isPaintable(l){
    if(!l || l.kind === 'group' || l.root) return false;
    var c = _chunk(l);
    if(c === 'terrain'){
      if(l.kind !== 'terrain' || l.isBase) return false;
      var ops = (l.opLog && l.opLog.ops) || [];
      for(var i = 0; i < ops.length; i++){
        if(ops[i].kind === 'noise' || ops[i].toolId === 'route') return false;
      }
      return true;
    }
    if(c === 'texture') return l.kind === 'texture' && !l.isBase && !(l.texture && l.texture.fromRoutes);
    if(c === 'bed') return l.kind === 'bed';
    return false;
  }
  function kindOf(l){
    var c = _chunk(l);
    return c === 'terrain' ? 'terrain' : (c === 'texture' ? 'texture' : (c === 'bed' ? 'bed' : null));
  }

  //--- residency-independent mask replays ---------------------------------------------------
  //Texture coverage of ONE layer over the whole world at n×n (see the header: approximate).
  function _replayCoverage(l, n, size){
    var g = new Float32Array(n * n);
    var ops = (l.opLog && l.opLog.ops) || [];
    var SM = T.SelectionMask;
    var cx = size[0] / n, cz = size[1] / n;
    for(var k = 0; k < ops.length; k++){
      var op = ops[k], p = op.payload || {};
      if(op.kind === 'covgrid'){
        var va = p.srcId ? B._bakeAssets[p.srcId] : null;
        var wa = (p.mode === 'set' && p.weightId) ? B._bakeAssets[p.weightId] : null;
        if(!va || (p.mode === 'set' && !wa)) continue;
        for(var j = 0; j < n; j++) for(var i = 0; i < n; i++){
          var wx = (i + 0.5) * cx, wz = (j + 0.5) * cz, v = _assetAt(va, wx, wz), idx = j * n + i;
          if(wa){ var m = _assetAt(wa, wx, wz); if(m > 0){ if(m > 1) m = 1; g[idx] = g[idx] * (1 - m) + v * m; } }
          else if(v > g[idx]) g[idx] = v;
        }
        continue;
      }
      if(op.kind !== 'stroke') continue;
      var sel = (p.selection && SM && SM.isActive(p.selection)) ? p.selection : null;
      if(op.toolId === 'bucket'){
        //Mirrors TextureCompositor._bucketFill: amount + erase only on ops carrying `fill`.
        //Shape (gradient / pattern / frozen region mask) comes from the compositor's own
        //TextureCompositor.fillShape, so the flat map and the 3D replay agree to the bit.
        var bf = p.fill || null;
        var bAmt = bf ? Math.max(0, Math.min(1, bf.amount != null ? bf.amount : 1)) : 1;
        var bTgt = (bf && bf.erase) ? 0 : 1;
        var TCm = ALand.runtime.layers && ALand.runtime.layers.TextureCompositor;
        var bShape = (bf && TCm && TCm.fillShape) ? TCm.fillShape(bf, {
          resolveBake: function(id){ return B._bakeAssets ? B._bakeAssets[id] : null; },
          resolveTip: function(id){ return B._resolveTip ? B._resolveTip(id) : null; } }) : null;
        if(bShape === false) continue;
        for(var b = 0; b < g.length; b++){
          var bx = ((b % n) + 0.5) * cx, bz = (Math.floor(b / n) + 0.5) * cz;
          var bw = bAmt * (sel ? SM.weightAt(sel, bx, bz) : 1) * (bShape ? bShape.at(bx, bz) : 1);
          g[b] = g[b] + (bTgt - g[b]) * bw;
        }
        continue;
      }
      if(op.toolId === 'blur' || op.toolId === 'smudge') continue;
      var erase = (op.toolId === 'eraser') ? !p.invert : !!p.invert;
      var st = (p.strength != null ? p.strength : 1);
      var shape = { radius: p.radius || 10, hardness: p.hardness || 0, squareness: p.squareness || 0,
                    tip: (p.tipId && B._resolveTip) ? B._resolveTip(p.tipId) : null };
      var dabs = p.dabs || [];
      for(var d = 0; d < dabs.length; d++){
        _forDab(n, size, dabs[d].worldX, dabs[d].worldZ, shape, sel, function(idx, f){
          var w = st * f;
          g[idx] = erase ? g[idx] * (1 - w) : g[idx] + (1 - g[idx]) * w;
        });
      }
    }
    return g;
  }

  function _replayBed(l, n, size){
    var PR = T.PaintRaster;
    var p = (l.bed && l.bed.params) || {};
    var g = PR.rasterF32(B._bedPaintOps(l.id), 'bedPaintErase', n, n, 0, 0, size[0], size[1],
                         p.featherM, B._bedTipOpts ? B._bedTipOpts() : null);
    return g || new Float32Array(n * n);
  }

  //ONE terrain layer's own height, residency-independent, at n×n over the whole world, in
  //METRES: the layer's op log replayed over the PRISTINE coarse base, exactly as the
  //compositor isolates a layer (LayerReplay: base-reset tiles + this layer's ops; the fold
  //then adds result − base). Returns { base, own } — own − base is the layer's contribution.
  //Strokes run the REAL kernels over this grid, as World painting does (see _dab); grid ops
  //(bake / smooth / noise / captured transform) re-apply their delta asset; clear resets.
  //Approximate where the 3D replay reads finer data (snapshot lod, LOD-0 journal), and
  //blind to the layer's mask/opacity/blend (the fold's business) — it shows CONTENT.
  function _replayTerrain(l, n, size){
    var bs = _sampleCoarse(n, size, true), base = bs.H, G = base.slice();
    var enc = _enc(), span = (enc[1] - enc[0]) || 1;
    var auth = ALand.core.authoringRange ? ALand.core.authoringRange(B.director.mapJson) : enc;
    var lo = auth[0], hi = auth[1], SM = T.SelectionMask;
    var ops = L.effectiveOps ? L.effectiveOps((l.opLog && l.opLog.ops) || []) : ((l.opLog && l.opLog.ops) || []);
    function at(wx, wz){
      var fx = wx / size[0] * n - 0.5, fz = wz / size[1] * n - 0.5;
      if(fx < 0) fx = 0; else if(fx > n - 1) fx = n - 1;
      if(fz < 0) fz = 0; else if(fz > n - 1) fz = n - 1;
      var x0 = fx | 0, z0 = fz | 0, x1 = x0 < n - 1 ? x0 + 1 : x0, z1 = z0 < n - 1 ? z0 + 1 : z0;
      var tx = fx - x0, tz = fz - z0;
      return (G[z0 * n + x0] * (1 - tx) + G[z0 * n + x1] * tx) * (1 - tz) +
             (G[z1 * n + x0] * (1 - tx) + G[z1 * n + x1] * tx) * tz;
    }
    function addAsset(a){
      if(!a || !a.delta) return;
      for(var j = 0; j < n; j++) for(var i = 0; i < n; i++){
        var idx = j * n + i, v = G[idx] + _assetAt(a, (i + 0.5) / n * size[0], (j + 0.5) / n * size[1]) * span;
        G[idx] = v < lo ? lo : (v > hi ? hi : v);
      }
    }
    for(var k = 0; k < ops.length; k++){
      var op = ops[k], p = op.payload || {};
      try {
        if(op.kind === 'clear'){ G.set(base); continue; }
        if(op.kind === 'bake' || op.kind === 'smooth'){ addAsset(p.bakeId ? B._bakeAssets[p.bakeId] : null); continue; }
        if(op.kind === 'noise'){ addAsset(B._resolveNoiseField ? B._resolveNoiseField(op) : null); continue; }
        if(op.kind === 'transform'){
          if((!p.field || p.field === 'height') && p.deltaId) addAsset(B._bakeAssets[p.deltaId]);
          continue;
        }
        if(op.kind !== 'stroke' || (p.mode && p.mode !== 'geom')) continue;
        var kernel = T.registry.get(op.toolId);
        if(!kernel || !kernel.value) continue;
        var params = {};
        if(kernel.params) for(var pk in kernel.params) params[pk] = kernel.params[pk];
        if(op.params) for(var pk2 in op.params) params[pk2] = op.params[pk2];
        var flow = p.flow != null ? p.flow : 1, strength = p.strength != null ? p.strength : 1;
        var radius = p.radius || 10, amp = T.dabMetres(strength, p.dabGain || 1, radius) * flow;
        var tip = (p.tipId && B._resolveTip) ? B._resolveTip(p.tipId) : null;
        var sel = (p.selection && SM && SM.isActive(p.selection)) ? p.selection : null;
        var shape = { radius: radius, hardness: p.hardness || 0, squareness: p.squareness || 0, tip: tip };
        var stroke = {
          worldX: 0, worldZ: 0, radius: radius, radiusSq: radius * radius,
          strength: strength * flow, amplitude: amp, encSpan: 1, sign: p.invert ? -1 : 1,
          verticalOffset: 0, verticalScale: 1, params: params, snapshot: null, snapLod: 0, field: 'height',
          hardness: shape.hardness, squareness: shape.squareness, tip: tip,
          tipRotation: 0, _tipCos: 1, _tipSin: 0, selection: sel, cloneOffset: null, sourceSnapshot: null
        };
        var ctx = { current: 0, worldX: 0, worldZ: 0, falloff: 0, strength: stroke.strength, sign: stroke.sign,
                    amplitude: amp, encSpan: 1, params: params, stroke: stroke };
        var snapSample = { worldPerPixel: size[0] / n, lattice: null, mean: 0, sample: at };
        var dabs = p.dabs || [];
        for(var d = 0; d < dabs.length; d++){
          var wx = dabs[d].worldX, wz = dabs[d].worldZ, rot = dabs[d].rotation || 0;
          stroke.worldX = wx; stroke.worldZ = wz;
          stroke.tipRotation = rot; stroke._tipCos = Math.cos(rot); stroke._tipSin = Math.sin(rot);
          var acc = 0, wsum = 0;
          _forDab(n, size, wx, wz, shape, sel, function(idx, f){ acc += G[idx] * f; wsum += f; });
          snapSample.mean = wsum > 0 ? acc / wsum : at(wx, wz);
          stroke.snapshot = snapSample;
          if(kernel.prepare) kernel.prepare(stroke);
          _forDab(n, size, wx, wz, shape, sel, function(idx, f, px, pz){
            ctx.current = G[idx]; ctx.worldX = px; ctx.worldZ = pz; ctx.falloff = f;
            var nv = kernel.value(ctx);
            if(!(nv === nv)) return;
            G[idx] = nv < lo ? lo : (nv > hi ? hi : nv);
          });
        }
      } catch(err){
        console.warn('[a-faraway-land] layer preview: op #' + op.action + ' (' + op.kind + '/' + op.toolId + ') skipped', err);
      }
    }
    return { base: base, own: G, missing: bs.missing };
  }

  function _assetAt(a, wx, wz){
    var w = a.w, h = a.h, ox = a.originX || 0, oz = a.originZ || 0;
    var sx = a.spanX || a.worldX || 1, sz = a.spanZ || a.worldZ || 1;
    if(wx < ox || wz < oz || wx > ox + sx || wz > oz + sz) return 0;
    var fx = (wx - ox) / sx * w - 0.5, fz = (wz - oz) / sz * h - 0.5;
    if(fx < 0) fx = 0; else if(fx > w - 1) fx = w - 1;
    if(fz < 0) fz = 0; else if(fz > h - 1) fz = h - 1;
    var x0 = Math.floor(fx), z0 = Math.floor(fz);
    var x1 = x0 < w - 1 ? x0 + 1 : x0, z1 = z0 < h - 1 ? z0 + 1 : z0;
    var tx = fx - x0, tz = fz - z0, d = a.delta;
    return (d[z0 * w + x0] * (1 - tx) + d[z0 * w + x1] * tx) * (1 - tz) +
           (d[z1 * w + x0] * (1 - tx) + d[z1 * w + x1] * tx) * tz;
  }

  //Visit every cell a dab's footprint touches with its brush weight (tools.tipWeight / the
  //procedural curve: THE brush shape, same as the 3D cursor ring) × the selection weight.
  //Returns the touched cell rect [x0, y0, x1, y1] or null.
  function _dabRect(n, size, wx, wz, radius){
    var cx = size[0] / n, cz = size[1] / n;
    var x0 = Math.max(0, Math.floor((wx - radius) / cx - 0.5)), x1 = Math.min(n - 1, Math.ceil((wx + radius) / cx - 0.5));
    var y0 = Math.max(0, Math.floor((wz - radius) / cz - 0.5)), y1 = Math.min(n - 1, Math.ceil((wz + radius) / cz - 0.5));
    return (x0 > x1 || y0 > y1) ? null : [x0, y0, x1, y1];
  }
  function _forDab(n, size, wx, wz, shape, sel, fn){
    var r = _dabRect(n, size, wx, wz, shape.radius);
    if(!r) return null;
    var cx = size[0] / n, cz = size[1] / n, rad = shape.radius;
    var stroke = { radius: rad, hardness: shape.hardness, squareness: shape.squareness, tip: shape.tip,
                   _tipCos: 1, _tipSin: 0 };
    var SM = T.SelectionMask;
    for(var y = r[1]; y <= r[3]; y++){
      var pz = (y + 0.5) * cz, dz = pz - wz;
      for(var x = r[0]; x <= r[2]; x++){
        var px = (x + 0.5) * cx, dx = px - wx;
        var f = T.tipWeight(stroke, dx, dz, dx * dx + dz * dz, rad * rad);
        if(!(f > 0)) continue;
        if(sel){ f *= SM.weightAt(sel, px, pz); if(!(f > 0)) continue; }
        fn(y * n + x, f, px, pz);
      }
    }
    return r;
  }

  //--- session ------------------------------------------------------------------------------
  function _gridN(size){
    var n = Math.ceil(Math.max(size[0], size[1]) / CELL_M);
    return Math.max(MIN_N, Math.min(MAX_N, n));
  }

  function _newSession(){
    var size = _size();
    return {
      size: size, n: _gridN(size),
      H: null, H0: null,          //terrain composite, metres (cur / as loaded)
      relief: null,               //hillshade 0..1 of H (cached; rebuilt lazily)
      reliefDirty: true,
      layers: {},                 //layerId → { kind, cur, changed, delta? }
      selection: null,            //SelectionMask descriptor, world-local to the workspace
      undo: [], redo: [],
      stroke: null,
      version: 0,
      dirtyRect: null
    };
  }

  function _touch(r){
    if(!r) return;
    S.version++;
    var d = S.dirtyRect;
    S.dirtyRect = d ? [Math.min(d[0], r[0]), Math.min(d[1], r[1]), Math.max(d[2], r[2]), Math.max(d[3], r[3])] : r.slice();
  }

  //The composite height over the whole world, from the PINNED coarse pyramid
  //(TerrainDirector.pinCoarseHeight keeps every tile from heightPinLod up resident for good;
  //on a 4 km world that is lod 2 = 4 m a texel, the same as this grid). Instant — no fetch.
  //(The LOD-0 uniform sampler the bakes use took ~5 min headless for one 4 km map.)
  //
  //Reading a coarse tile is safe HERE, unlike for a route carve (see layer-bridge's LOD-0
  //AUTHORING GROUND note): what gets filed is cur − orig, both read off this same grid, so
  //the coarse surface cancels out of the delta and LOD-0 detail you didn't paint over
  //survives untouched. The one place it shows: a Height Brush lands at its target ± the
  //fine detail under it, which is what "paint the broad shape" should do anyway.
  //Bilinear on the finest pinned lod that has the tile; coarser lods are the fallback.
  //`pristine` reads each tile's pre-edit snapshot (director._compBase) where one was captured
  //— the base every layer's isolated replay starts from (layerHeightGrid).
  function _sampleCoarse(n, size, pristine){
    var d = B.director, src = d.heightSource, tm = ALand.core.tileMath;
    var S0 = src.tileSize, enc = _enc(), span = (enc[1] - enc[0]) || 1;
    var compBase = pristine ? (d._compBase || {}) : null;
    var lod0 = (d.heightPinLod != null && d.heightPinLod <= src.maxLod) ? d.heightPinLod : 0;
    var H = new Float32Array(n * n), missing = 0;
    for(var j = 0; j < n; j++){
      var wz = (j + 0.5) / n * size[1];
      for(var i = 0; i < n; i++){
        var wx = (i + 0.5) / n * size[0], v = null;
        for(var lod = lod0; lod <= src.maxLod && v === null; lod++){
          var tp = tm.worldToTile(wx, wz, lod, S0);
          var tid = tm.tileId(lod, tp.x, tp.y), t = d.heightCache.get(tid);
          if(!t || !t.data) continue;
          var g = (compBase && compBase[tid] && compBase[tid].length === t.data.length) ? compBase[tid] : t.data;
          var b = tm.tileBounds(tp.x, tp.y, lod, S0);
          var fx = (wx - b.minX) / (b.maxX - b.minX) * (t.width - 1);
          var fy = (wz - b.minZ) / (b.maxZ - b.minZ) * (t.height - 1);
          if(fx < 0) fx = 0; else if(fx > t.width - 1) fx = t.width - 1;
          if(fy < 0) fy = 0; else if(fy > t.height - 1) fy = t.height - 1;
          var x0 = fx | 0, y0 = fy | 0, x1 = x0 < t.width - 1 ? x0 + 1 : x0, y1 = y0 < t.height - 1 ? y0 + 1 : y0;
          var u = fx - x0, w = fy - y0, tw = t.width;
          v = (g[y0 * tw + x0] * (1 - u) + g[y0 * tw + x1] * u) * (1 - w) +
              (g[y1 * tw + x0] * (1 - u) + g[y1 * tw + x1] * u) * w;
        }
        if(v === null){ v = 0; missing++; }
        H[j * n + i] = enc[0] + v * span;
      }
    }
    return { H: H, missing: missing };
  }

  function _ensureTerrain(onProgress){
    if(S.H) return Promise.resolve(S.H);
    if(!B._heightReady || !B._heightReady()) return Promise.reject(new Error('terrain height is not loaded yet'));
    var r = _sampleCoarse(S.n, S.size);
    if(r.missing) console.warn('[a-faraway-land] World workspace: ' + r.missing + ' cell(s) had no resident height tile and read as the encoding floor');
    S.H = r.H; S.H0 = r.H.slice(); S.reliefDirty = true; S.version++;
    if(onProgress) onProgress(1);
    return Promise.resolve(S.H);
  }

  //One layer's working grid, created on first pick. Terrain layers share the composite H
  //(you paint what you see) and each keeps its OWN delta, so painting layer A, switching to
  //B and painting again files two honest ops.
  function _entry(layerId){
    var e = S.layers[layerId];
    if(e) return e;
    var l = _layer(layerId);
    if(!isPaintable(l)) return null;
    var k = kindOf(l), n = S.n;
    e = { kind: k, changed: new Float32Array(n * n), cur: null, delta: null };
    if(k === 'terrain') e.delta = new Float32Array(n * n);
    else if(k === 'texture') e.cur = _replayCoverage(l, n, S.size);
    else e.cur = _replayBed(l, n, S.size);
    S.layers[layerId] = e;
    return e;
  }

  //--- undo (copy-on-write blocks per stroke) -----------------------------------------------
  function _arraysOf(e){ return e.kind === 'terrain' ? [S.H, e.delta, e.changed] : [e.cur, e.changed]; }
  function _saveBlocks(rec, r){
    var n = S.n, nb = Math.ceil(n / BLOCK);
    for(var by = Math.floor(r[1] / BLOCK); by <= Math.floor(r[3] / BLOCK); by++){
      for(var bx = Math.floor(r[0] / BLOCK); bx <= Math.floor(r[2] / BLOCK); bx++){
        var key = by * nb + bx;
        if(rec.blocks[key]) continue;
        rec.blocks[key] = { bx: bx, by: by, before: rec.arrays.map(function(a){ return _copyBlock(a, n, bx, by); }), after: null };
      }
    }
  }
  function _copyBlock(a, n, bx, by){
    var x0 = bx * BLOCK, y0 = by * BLOCK, w = Math.min(BLOCK, n - x0), h = Math.min(BLOCK, n - y0);
    var out = new Float32Array(w * h);
    for(var y = 0; y < h; y++) out.set(a.subarray((y0 + y) * n + x0, (y0 + y) * n + x0 + w), y * w);
    return out;
  }
  function _pasteBlock(a, n, bx, by, src){
    var x0 = bx * BLOCK, y0 = by * BLOCK, w = Math.min(BLOCK, n - x0), h = Math.min(BLOCK, n - y0);
    for(var y = 0; y < h; y++) a.set(src.subarray(y * w, y * w + w), (y0 + y) * n + x0);
  }
  function _applyRec(rec, which){
    var n = S.n, r = null;
    for(var k in rec.blocks){
      var b = rec.blocks[k];
      for(var i = 0; i < rec.arrays.length; i++) _pasteBlock(rec.arrays[i], n, b.bx, b.by, b[which][i]);
      var br = [b.bx * BLOCK, b.by * BLOCK, Math.min(n - 1, b.bx * BLOCK + BLOCK - 1), Math.min(n - 1, b.by * BLOCK + BLOCK - 1)];
      r = r ? [Math.min(r[0], br[0]), Math.min(r[1], br[1]), Math.max(r[2], br[2]), Math.max(r[3], br[3])] : br;
    }
    if(rec.kind === 'terrain') S.reliefDirty = true;
    _touch(r);
  }

  //--- painting -----------------------------------------------------------------------------
  //opts = { tool, values (the tool panel's toolValues), invert, heightM (height brush target) }
  function _dab(wx, wz){
    var st = S.stroke, e = st.e, n = S.n, size = S.size, v = st.values, tool = st.tool;
    var shape = st.shape;
    var r = _dabRect(n, size, wx, wz, shape.radius);
    if(!r) return;
    _saveBlocks(st.rec, r);
    var changed = e.changed;
    var mixS = st.mix;                       //blend fraction for mix tools (× flow)
    if(e.kind === 'terrain'){
      //The REAL sculpt kernels (tools/*.js), the same objects a 3D stroke runs, fed a stroke
      //whose snapshot reads this grid. The grid is metres, so encSpan / verticalScale are 1
      //and amplitude is metres: every kernel's maths holds unchanged (ridge's slope brake,
      //erode's talus, flatten's levelM, clone's source offset all read in metres).
      var H = S.H, delta = e.delta, lo = st.lo, hi = st.hi, kernel = st.kernel;
      var stroke = st.stroke0;
      stroke.worldX = wx; stroke.worldZ = wz;
      stroke.selection = (S.selection && T.SelectionMask.isActive(S.selection)) ? S.selection : null;
      stroke.snapshot = _snapshot(H, wx, wz, shape, stroke.selection);
      if(kernel.prepare) kernel.prepare(stroke);
      var ctx = st.ctx;
      _forDab(n, size, wx, wz, shape, stroke.selection, function(idx, f, px, pz){
        var cur = H[idx];
        ctx.current = cur; ctx.worldX = px; ctx.worldZ = pz; ctx.falloff = f;
        var nv = kernel.value(ctx);
        if(!(nv === nv)) return;                //NaN guard: a kernel reading off its own grid
        if(nv < lo) nv = lo; else if(nv > hi) nv = hi;
        if(nv === cur) return;
        H[idx] = nv; delta[idx] += nv - cur;
        if(f > changed[idx]) changed[idx] = f;
      });
      S.reliefDirty = true;
    } else {
      var cur = e.cur, erase = st.erase;
      var blur = (tool === 'smudge') ? _boxBlurWindowOf(cur, r, 4) : null;
      _forDab(n, size, wx, wz, shape, S.selection, function(idx, f){
        var w = mixS * f, c = cur[idx], nv;
        if(blur){ var x = idx % n, y = (idx - x) / n; nv = c + (blur.g[(y - blur.y0) * blur.w + (x - blur.x0)] - c) * w; }
        else nv = erase ? c * (1 - w) : c + (1 - c) * w;
        if(nv === c) return;
        cur[idx] = nv;
        if(f > changed[idx]) changed[idx] = f;
      });
    }
    _touch(r);
  }

  //Box-blurred copy of a window of H (or any grid) around rect r, padded by the blur reach.
  function _boxBlurWindowOf(src, r, passes){
    var n = S.n, pad = passes + 1;
    var x0 = Math.max(0, r[0] - pad), y0 = Math.max(0, r[1] - pad);
    var x1 = Math.min(n - 1, r[2] + pad), y1 = Math.min(n - 1, r[3] + pad);
    var w = x1 - x0 + 1, h = y1 - y0 + 1;
    var a = new Float32Array(w * h), b = new Float32Array(w * h);
    for(var y = 0; y < h; y++) a.set(src.subarray((y0 + y) * n + x0, (y0 + y) * n + x0 + w), y * w);
    for(var p = 0; p < passes; p++){
      for(var yy = 0; yy < h; yy++){
        var ya = yy > 0 ? yy - 1 : 0, yb = yy < h - 1 ? yy + 1 : h - 1;
        for(var xx = 0; xx < w; xx++){
          var xa = xx > 0 ? xx - 1 : 0, xb = xx < w - 1 ? xx + 1 : w - 1;
          b[yy * w + xx] = (a[ya * w + xa] + a[ya * w + xx] + a[ya * w + xb] +
                            a[yy * w + xa] + a[yy * w + xx] + a[yy * w + xb] +
                            a[yb * w + xa] + a[yb * w + xx] + a[yb * w + xb]) / 9;
        }
      }
      var t = a; a = b; b = t;
    }
    return { g: a, x0: x0, y0: y0, w: w };
  }

  //Bilinear read of an n×n world grid (cell centres at (i+0.5)/n) at a world point.
  function _sampleGrid(G, wx, wz){
    var n = S.n, fx = wx / S.size[0] * n - 0.5, fz = wz / S.size[1] * n - 0.5;
    if(fx < 0) fx = 0; else if(fx > n - 1) fx = n - 1;
    if(fz < 0) fz = 0; else if(fz > n - 1) fz = n - 1;
    var x0 = fx | 0, z0 = fz | 0, x1 = x0 < n - 1 ? x0 + 1 : x0, z1 = z0 < n - 1 ? z0 + 1 : z0;
    var tx = fx - x0, tz = fz - z0;
    return (G[z0 * n + x0] * (1 - tx) + G[z0 * n + x1] * tx) * (1 - tz) +
           (G[z1 * n + x0] * (1 - tx) + G[z1 * n + x1] * tx) * tz;
  }
  //The kernel snapshot BrushEngine._buildSnapshot would build, over this grid: sample() is
  //read live (every kernel reads its neighbourhood in prepare(), before any write), mean is
  //the brush-weighted mean under the footprint (Flatten's "Average").
  function _snapshot(G, wx, wz, shape, sel){
    var acc = 0, wsum = 0;
    _forDab(S.n, S.size, wx, wz, shape, sel, function(idx, f){ acc += G[idx] * f; wsum += f; });
    return {
      worldPerPixel: S.size[0] / S.n,
      lattice: null,
      mean: wsum > 0 ? acc / wsum : _sampleGrid(G, wx, wz),
      sample: function(x, z){ return _sampleGrid(G, x, z); }
    };
  }

  function beginStroke(layerId, opts, wx, wz){
    if(!S) return false;
    var e = _entry(layerId);
    if(!e || (e.kind === 'terrain' && !S.H)) return false;
    var v = opts.values || {}, tool = opts.tool;
    var shape = B._strokeShape ? B._strokeShape() : { hardness: 0, squareness: 0, tip: null };
    shape.radius = B.paramMap.radius(v);
    var strength = B.paramMap.strength(v), flow = B.paramMap.flow(v);
    var st = {
      layerId: layerId, e: e, tool: tool, values: v, shape: shape,
      mix: Math.max(0, Math.min(1, strength * flow)),
      rec: { layerId: layerId, kind: e.kind, arrays: _arraysOf(e), blocks: {} },
      last: null, spacing: Math.max(S.size[0] / S.n * 0.5, T.DAB_SPACING * 2 * shape.radius)
    };
    if(e.kind === 'terrain'){
      var auth = ALand.core.authoringRange ? ALand.core.authoringRange(B.director.mapJson) : _enc();
      st.lo = auth[0]; st.hi = auth[1];
      //Height Brush IS Flatten toward the Height slider; in World, Flatten's "Height" target
      //reads that same slider (one height to pick, not two).
      var kid = tool === 'heightBrush' ? 'flatten' : tool;
      var kernel = T.registry.get(kid);
      if(!kernel || !WORLD_KERNELS[tool]) return false;
      var params = {};
      if(kernel.params) for(var k in kernel.params) params[k] = kernel.params[k];
      var pm = B.paramMap.params(kid, v); for(var k2 in pm) params[k2] = pm[k2];
      if(tool === 'noise'){
        if(typeof v.frequency === 'number') params.frequency = v.frequency;
        if(typeof v.octaves === 'number') params.octaves = v.octaves;
        if(typeof v.seed === 'number') params.seed = v.seed;
      }
      if(tool === 'heightBrush'){ params.mode = 'height'; params.direction = 'both'; }
      if(params.mode === 'height') params.levelM = (typeof opts.heightM === 'number') ? opts.heightM : 0;
      if(tool === 'stamp'){
        //Clone: Shift-click set the source; the offset source − first dab rides the drag, and
        //the source reads a copy frozen at stroke start (never the grid it's writing).
        var src = WP.getCloneSource();
        if(!src) return false;
        st.cloneOffset = { x: src.x - wx, z: src.z - wz };
        //The grid IS this layer's surface (no composite, no base under it in grid space), so
        //relief = the frozen value, base 0, offset 0 — stamp.js's layer contract trivially.
        var frozen = S.H.slice();
        st.cloneSnap = { relief: function(x, z){ return _sampleGrid(frozen, x, z); },
                         base: function(){ return 0; }, offset: function(){ return 0; } };
      }
      //Amplitude in METRES: the same log map + dab gain + slope cap a 3D stroke uses, × flow.
      var amp = T.dabMetres(strength, T.DAB_GAIN, shape.radius) * flow;
      st.kernel = kernel;
      st.stroke0 = {
        worldX: wx, worldZ: wz, radius: shape.radius, radiusSq: shape.radius * shape.radius,
        strength: st.mix, amplitude: amp, encSpan: 1, sign: opts.invert ? -1 : 1,
        verticalOffset: 0, verticalScale: 1, params: params, snapshot: null, snapLod: 0, field: 'height',
        hardness: shape.hardness, squareness: shape.squareness, tip: shape.tip,
        tipRotation: 0, _tipCos: 1, _tipSin: 0, selection: null,
        cloneOffset: st.cloneOffset || null, sourceSnapshot: st.cloneSnap || null
      };
      st.ctx = { current: 0, worldX: 0, worldZ: 0, falloff: 0, strength: st.mix, sign: st.stroke0.sign,
                 amplitude: amp, encSpan: 1, params: params, stroke: st.stroke0 };
    } else {
      if(tool === 'brush' || tool === 'bedPaint') st.erase = !!opts.invert;
      else if(tool === 'eraser' || tool === 'bedErase') st.erase = !opts.invert;
      else if(tool !== 'smudge') return false;
    }
    S.stroke = st;
    S.redo.length = 0;
    _dab(wx, wz); st.last = [wx, wz];
    return true;
  }

  function strokeTo(wx, wz){
    var st = S && S.stroke; if(!st) return;
    var dx = wx - st.last[0], dz = wz - st.last[1], d = Math.sqrt(dx * dx + dz * dz);
    if(d < st.spacing) return;
    var steps = Math.floor(d / st.spacing);
    for(var i = 1; i <= steps; i++){
      var t = i * st.spacing / d;
      _dab(st.last[0] + dx * t, st.last[1] + dz * t);
    }
    st.last = [st.last[0] + dx * steps * st.spacing / d, st.last[1] + dz * steps * st.spacing / d];
  }

  function endStroke(){
    var st = S && S.stroke; if(!st) return;
    S.stroke = null;
    _closeRec(st.rec);
  }
  function _closeRec(rec){
    var n = S.n, any = false;
    for(var k in rec.blocks){
      var b = rec.blocks[k]; any = true;
      b.after = rec.arrays.map(function(a){ return _copyBlock(a, n, b.bx, b.by); });
    }
    if(!any) return;
    S.undo.push(rec);
    if(S.undo.length > UNDO_MAX) S.undo.shift();
  }

  //Fill: with a selection, set every selected cell (by its feathered weight); without one,
  //flood-fill the 4-connected region whose value is within `tolerance` of the clicked cell.
  //Terrain fills to `heightM`; masks fill to 1 (or 0 with invert / an erase tool).
  function fill(layerId, wx, wz, opts){
    if(!S) return false;
    var e = _entry(layerId); if(!e || (e.kind === 'terrain' && !S.H)) return false;
    var n = S.n, size = S.size, cx = size[0] / n, cz = size[1] / n;
    var grid = e.kind === 'terrain' ? S.H : e.cur;
    var target = e.kind === 'terrain' ? (+opts.heightM || 0) : ((opts.invert || opts.erase) ? 0 : 1);
    var strength = (opts.strength != null) ? opts.strength : 1;
    var weight = new Float32Array(n * n), r = null;
    var SM = T.SelectionMask;
    if(S.selection && SM.isActive(S.selection)){
      for(var y = 0; y < n; y++) for(var x = 0; x < n; x++){
        var w = SM.weightAt(S.selection, (x + 0.5) * cx, (y + 0.5) * cz);
        if(w > 0){ weight[y * n + x] = w; r = _grow(r, x, y); }
      }
    } else {
      var i0 = Math.floor(wx / cx), j0 = Math.floor(wz / cz);
      if(i0 < 0 || j0 < 0 || i0 >= n || j0 >= n) return false;
      var seed = grid[j0 * n + i0];
      var tol = (opts.tolerance != null) ? opts.tolerance : (e.kind === 'terrain' ? 2 : 0.05);
      var stack = [j0 * n + i0];
      weight[stack[0]] = 1;
      while(stack.length){
        var idx = stack.pop(), xx = idx % n, yy = (idx - xx) / n;
        r = _grow(r, xx, yy);
        var nb = [xx > 0 ? idx - 1 : -1, xx < n - 1 ? idx + 1 : -1, yy > 0 ? idx - n : -1, yy < n - 1 ? idx + n : -1];
        for(var q = 0; q < 4; q++){
          var m = nb[q];
          if(m < 0 || weight[m]) continue;
          if(Math.abs(grid[m] - seed) > tol) continue;
          weight[m] = 1; stack.push(m);
        }
      }
    }
    if(!r) return false;
    var rec = { layerId: layerId, kind: e.kind, arrays: _arraysOf(e), blocks: {} };
    _saveBlocks(rec, r);
    for(var yy2 = r[1]; yy2 <= r[3]; yy2++) for(var xx2 = r[0]; xx2 <= r[2]; xx2++){
      var id2 = yy2 * n + xx2, f = weight[id2] * strength;
      if(!(f > 0)) continue;
      var c = grid[id2], nv = c + (target - c) * f;
      if(nv === c) continue;
      grid[id2] = nv;
      if(e.delta) e.delta[id2] += nv - c;
      if(f > e.changed[id2]) e.changed[id2] = f;
    }
    if(e.kind === 'terrain') S.reliefDirty = true;
    S.redo.length = 0;
    _closeRec(rec);
    _touch(r);
    return true;
  }
  function _grow(r, x, y){
    if(!r) return [x, y, x, y];
    if(x < r[0]) r[0] = x; if(y < r[1]) r[1] = y; if(x > r[2]) r[2] = x; if(y > r[3]) r[3] = y;
    return r;
  }

  //--- selection transforms (Move / Rotate / Scale) -----------------------------------------
  //The 2D twin of the 3D "cut what you see" transform: whatever the selection covers is lifted
  //off the active layer's grid, moved/rotated/scaled about the selection's centre, and set
  //back down by its feathered weight. The ground it leaves behind becomes the mean height of
  //the selection's rim (terrain) or empty (a mask). Every preview recomputes from copies frozen
  //at the start of the drag, so dragging back and forth never accumulates resampling blur;
  //the commit is ONE undo step, and the selection outline moves with the content.
  function beginTransform(layerId){
    var SM = T.SelectionMask;
    if(!S || !S.selection || !SM.isActive(S.selection)) return false;
    var e = _entry(layerId); if(!e || (e.kind === 'terrain' && !S.H)) return false;
    var n = S.n, cx = S.size[0] / n, cz = S.size[1] / n;
    var W = new Float32Array(n * n), r = null;
    var b = SM.bounds ? SM.bounds(S.selection) : null;
    var x0 = 0, y0 = 0, x1 = n - 1, y1 = n - 1;
    if(b){
      x0 = Math.max(0, Math.floor(b.minX / cx) - 1); x1 = Math.min(n - 1, Math.ceil(b.maxX / cx) + 1);
      y0 = Math.max(0, Math.floor(b.minZ / cz) - 1); y1 = Math.min(n - 1, Math.ceil(b.maxZ / cz) + 1);
    }
    for(var y = y0; y <= y1; y++) for(var x = x0; x <= x1; x++){
      var w = SM.weightAt(S.selection, (x + 0.5) * cx, (y + 0.5) * cz);
      if(w > 0.001){ W[y * n + x] = w; r = _grow(r, x, y); }
    }
    if(!r) return false;
    var arrays = _arraysOf(e), grid = arrays[0];
    var fillV = 0;
    if(e.kind === 'terrain'){
      //Rim mean: unselected cells within two cells of a selected one.
      var acc = 0, cnt = 0;
      for(var yy = Math.max(0, r[1] - 2); yy <= Math.min(n - 1, r[3] + 2); yy++){
        for(var xx = Math.max(0, r[0] - 2); xx <= Math.min(n - 1, r[2] + 2); xx++){
          if(W[yy * n + xx] > 0.01) continue;
          var near = false;
          for(var oy = -2; oy <= 2 && !near; oy++) for(var ox = -2; ox <= 2 && !near; ox++){
            var qx = xx + ox, qy = yy + oy;
            if(qx >= 0 && qy >= 0 && qx < n && qy < n && W[qy * n + qx] > 0.01) near = true;
          }
          if(near){ acc += grid[yy * n + xx]; cnt++; }
        }
      }
      fillV = cnt ? acc / cnt : grid[((r[1] + r[3]) >> 1) * n + ((r[0] + r[2]) >> 1)];
    }
    S.redo.length = 0;
    S.xform = {
      e: e, layerId: layerId, arrays: arrays, frozen: arrays.map(function(a){ return a.slice(); }),
      W: W, r: r, fill: fillV, sel0: S.selection,
      pivot: [((r[0] + r[2]) / 2 + 0.5) * cx, ((r[1] + r[3]) / 2 + 0.5) * cz],
      last: null
    };
    return true;
  }
  function transformPivot(){ return (S && S.xform) ? S.xform.pivot.slice() : null; }
  //Forward map of a world point under (dx, dz, angle, scale) about the pivot.
  function _fwd(X, t, x, z){
    var c = Math.cos(t.angle), s = Math.sin(t.angle), px = X.pivot[0], pz = X.pivot[1];
    var ux = (x - px) * t.scale, uz = (z - pz) * t.scale;
    return [px + t.dx + ux * c - uz * s, pz + t.dz + ux * s + uz * c];
  }
  function updateTransform(t){
    var X = S && S.xform; if(!X) return;
    t = { dx: +t.dx || 0, dz: +t.dz || 0, angle: +t.angle || 0, scale: (t.scale > 0.01) ? +t.scale : 1 };
    var n = S.n, cx = S.size[0] / n, cz = S.size[1] / n, k;
    for(k = 0; k < X.arrays.length; k++) X.arrays[k].set(X.frozen[k]);
    //Destination box = the source box's corners pushed forward, unioned with the source box.
    var r = X.r, bx0 = Infinity, bz0 = Infinity, bx1 = -Infinity, bz1 = -Infinity;
    [[r[0], r[1]], [r[2] + 1, r[1]], [r[0], r[3] + 1], [r[2] + 1, r[3] + 1]].forEach(function(c){
      var q = _fwd(X, t, c[0] * cx, c[1] * cz);
      bx0 = Math.min(bx0, q[0]); bx1 = Math.max(bx1, q[0]); bz0 = Math.min(bz0, q[1]); bz1 = Math.max(bz1, q[1]);
    });
    var u = [Math.max(0, Math.min(r[0], Math.floor(bx0 / cx) - 1)), Math.max(0, Math.min(r[1], Math.floor(bz0 / cz) - 1)),
             Math.min(n - 1, Math.max(r[2], Math.ceil(bx1 / cx) + 1)), Math.min(n - 1, Math.max(r[3], Math.ceil(bz1 / cz) + 1))];
    var c = Math.cos(-t.angle), s = Math.sin(-t.angle), px = X.pivot[0], pz = X.pivot[1];
    var G0 = X.frozen[0], grid = X.arrays[0], W = X.W, terrain = X.e.kind === 'terrain';
    var D = terrain ? X.arrays[1] : null, D0 = terrain ? X.frozen[1] : null;
    var C = X.arrays[X.arrays.length - 1], C0 = X.frozen[X.frozen.length - 1];
    var sx = S.size[0], sz = S.size[1];
    for(var y = u[1]; y <= u[3]; y++){
      var wz = (y + 0.5) * cz;
      for(var x = u[0]; x <= u[2]; x++){
        var i = y * n + x, wx = (x + 0.5) * cx;
        var vac = W[i];
        var base = G0[i] * (1 - vac) + X.fill * vac;
        //Inverse map: where in the source does this cell come from?
        var ux = (wx - px - t.dx) / t.scale, uz = (wz - pz - t.dz) / t.scale;
        var qx = px + ux * c - uz * s, qz = pz + ux * s + uz * c;
        var ws = (qx >= 0 && qz >= 0 && qx <= sx && qz <= sz) ? _sampleGrid(W, qx, qz) : 0;
        var val = ws > 0.0005 ? base * (1 - ws) + _sampleGrid(G0, qx, qz) * ws : base;
        if(val === G0[i] && !vac && !(ws > 0.0005)) continue;
        grid[i] = val;
        if(D) D[i] = D0[i] + (val - G0[i]);
        var m = Math.max(vac, ws);
        if(m > C0[i]) C[i] = m;
      }
    }
    //The outline travels with the content.
    var sel = { shapes: X.sel0.shapes.map(function(sh){
      var pts = sh.kind === 'rect' ? [sh.minX, sh.minZ, sh.maxX, sh.minZ, sh.maxX, sh.maxZ, sh.minX, sh.maxZ] : sh.pts;
      var out = [];
      for(var j = 0; j < pts.length; j += 2){ var q = _fwd(X, t, pts[j], pts[j + 1]); out.push(q[0], q[1]); }
      return { kind: 'lasso', op: sh.op, feather: (sh.feather || 0) * t.scale, pts: out };
    }) };
    S.selection = sel;
    X.last = { t: t, rect: X.last ? _union(X.last.rect, u) : u };
    if(terrain) S.reliefDirty = true;
    _touch(X.last.rect);
  }
  function _union(a, b){ return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])]; }
  function endTransform(commit){
    var X = S && S.xform; if(!X) return;
    S.xform = null;
    if(!commit || !X.last){
      for(var k = 0; k < X.arrays.length; k++) X.arrays[k].set(X.frozen[k]);
      S.selection = X.sel0;
      if(X.last) _touch(X.last.rect);
      return;
    }
    //One undo step: 'before' blocks come from the frozen copies, 'after' from the result.
    var rec = { layerId: X.layerId, kind: X.e.kind, arrays: X.arrays, blocks: {} };
    var n = S.n, nb = Math.ceil(n / BLOCK), r = X.last.rect;
    for(var by = Math.floor(r[1] / BLOCK); by <= Math.floor(r[3] / BLOCK); by++){
      for(var bx = Math.floor(r[0] / BLOCK); bx <= Math.floor(r[2] / BLOCK); bx++){
        rec.blocks[by * nb + bx] = { bx: bx, by: by, before: X.frozen.map(function(a){ return _copyBlock(a, n, bx, by); }), after: null };
      }
    }
    rec.sel = [X.sel0, S.selection];
    _closeRec(rec);
  }

  //--- reading ------------------------------------------------------------------------------
  //The value under a world point: metres for a terrain layer, 0..1 coverage for a mask.
  function sample(layerId, wx, wz){
    if(!S) return null;
    var l = _layer(layerId), k = l ? kindOf(l) : null;
    var g = (k === 'terrain') ? S.H : (S.layers[layerId] ? S.layers[layerId].cur : null);
    if(!g) return null;
    var n = S.n, i = Math.floor(wx / S.size[0] * n), j = Math.floor(wz / S.size[1] * n);
    if(i < 0 || j < 0 || i >= n || j >= n) return null;
    return g[j * n + i];
  }

  //Lambert hillshade of the composite, 0..1, light from the north-west. Shared by every mask
  //view (the faint relief under a texture/bed mask).
  function relief(){
    if(!S || !S.H) return null;
    if(!S.reliefDirty && S.relief) return S.relief;
    var n = S.n, H = S.H, out = S.relief || new Float32Array(n * n);
    var cx = S.size[0] / n, cz = S.size[1] / n;
    var lx = -0.5, ly = 0.7, lz = -0.5, ll = Math.sqrt(lx * lx + ly * ly + lz * lz);
    lx /= ll; ly /= ll; lz /= ll;
    for(var y = 0; y < n; y++){
      var ya = y > 0 ? y - 1 : 0, yb = y < n - 1 ? y + 1 : n - 1;
      for(var x = 0; x < n; x++){
        var xa = x > 0 ? x - 1 : 0, xb = x < n - 1 ? x + 1 : n - 1;
        var gx = (H[y * n + xb] - H[y * n + xa]) / ((xb - xa) * cx);
        var gz = (H[yb * n + x] - H[ya * n + x]) / ((yb - ya) * cz);
        var nl = 1 / Math.sqrt(gx * gx + gz * gz + 1);
        var d = (-gx * lx + ly - gz * lz) * nl;
        out[y * n + x] = d < 0 ? 0 : (d > 1 ? 1 : d);
      }
    }
    S.relief = out; S.reliefDirty = false;
    return out;
  }

  //--- push ---------------------------------------------------------------------------------
  //Separable Gaussian (σ in cells), in place on a copy.
  function _gauss(src, n, sigma){
    var rad = Math.max(1, Math.ceil(sigma * 2.5)), k = new Float32Array(rad * 2 + 1), ks = 0;
    for(var i = -rad; i <= rad; i++){ k[i + rad] = Math.exp(-(i * i) / (2 * sigma * sigma)); ks += k[i + rad]; }
    for(var i2 = 0; i2 < k.length; i2++) k[i2] /= ks;
    var tmp = new Float32Array(src.length), out = new Float32Array(src.length);
    for(var y = 0; y < n; y++) for(var x = 0; x < n; x++){
      var a = 0;
      for(var q = -rad; q <= rad; q++){ var xq = x + q; xq = xq < 0 ? 0 : (xq > n - 1 ? n - 1 : xq); a += src[y * n + xq] * k[q + rad]; }
      tmp[y * n + x] = a;
    }
    for(var x2 = 0; x2 < n; x2++) for(var y2 = 0; y2 < n; y2++){
      var b = 0;
      for(var q2 = -rad; q2 <= rad; q2++){ var yq = y2 + q2; yq = yq < 0 ? 0 : (yq > n - 1 ? n - 1 : yq); b += tmp[yq * n + x2] * k[q2 + rad]; }
      out[y2 * n + x2] = b;
    }
    return out;
  }

  //2× Catmull-Rom upsample on the cell-centre lattice: out cell (I+0.5)/2n ↔ in (I+0.5)/2 − 0.5.
  function _upsample2(src, n){
    var m = n * 2, out = new Float32Array(m * m);
    function at(x, y){ x = x < 0 ? 0 : (x > n - 1 ? n - 1 : x); y = y < 0 ? 0 : (y > n - 1 ? n - 1 : y); return src[y * n + x]; }
    function cr(p0, p1, p2, p3, t){ return p1 + 0.5 * t * (p2 - p0 + t * (2 * p0 - 5 * p1 + 4 * p2 - p3 + t * (3 * (p1 - p2) + p3 - p0))); }
    for(var J = 0; J < m; J++){
      var fy = (J + 0.5) / 2 - 0.5, y1 = Math.floor(fy), ty = fy - y1;
      for(var I = 0; I < m; I++){
        var fx = (I + 0.5) / 2 - 0.5, x1 = Math.floor(fx), tx = fx - x1;
        var r0 = cr(at(x1 - 1, y1 - 1), at(x1, y1 - 1), at(x1 + 1, y1 - 1), at(x1 + 2, y1 - 1), tx);
        var r1 = cr(at(x1 - 1, y1),     at(x1, y1),     at(x1 + 1, y1),     at(x1 + 2, y1),     tx);
        var r2 = cr(at(x1 - 1, y1 + 1), at(x1, y1 + 1), at(x1 + 1, y1 + 1), at(x1 + 2, y1 + 1), tx);
        var r3 = cr(at(x1 - 1, y1 + 2), at(x1, y1 + 2), at(x1 + 1, y1 + 2), at(x1 + 2, y1 + 2), tx);
        out[J * m + I] = cr(r0, r1, r2, r3, ty);
      }
    }
    return out;
  }

  function _anyChanged(e){ var c = e.changed; for(var i = 0; i < c.length; i++) if(c[i] > 0) return true; return false; }

  //File the session's paint as grid ops: one per layer painted, ONE undo group whose primary
  //is the layer active when you left (Ctrl+Z right after starts there; groups only unwind
  //from their primary's end — see layer-store _groupIdOf). Resolves the layer ids filed.
  function push(){
    if(!S) return [];
    var size = S.size, n = S.n, enc = _enc(), span = (enc[1] - enc[0]) || 1;
    var jobs = [];
    for(var id in S.layers){
      var e = S.layers[id];
      if(!_layer(id) || !_anyChanged(e)) continue;
      jobs.push({ id: id, e: e });
    }
    if(!jobs.length) return [];
    var activeId = B.layers.activeId ? B.layers.activeId() : B.layers._activeId;
    jobs.sort(function(a, b){ return (a.id === activeId) - (b.id === activeId); });   //primary last
    var primaryAction = L.nextActionNumber();
    var filed = [], terrain = false, texture = false, bed = false;
    jobs.forEach(function(j, ji){
      var e = j.e, l = _layer(j.id), top = ji === jobs.length - 1, op;
      var common = { layerId: j.id, action: top ? primaryAction : undefined, group: top ? null : primaryAction };
      if(e.kind === 'terrain'){
        //Metres → stored units; undo the layer's opacity (the fold scales a bake by it) so
        //what lands is what you painted. A mask on the layer still gates it — that's honest.
        var op_ = (l.opacity != null && l.opacity > 0.01) ? l.opacity : 1;
        var d = new Float32Array(n * n);
        for(var i = 0; i < d.length; i++) d[i] = e.delta[i] / span / op_;
        //Light smoothing (σ ≈ ¾ cell) then 2× bicubic: the 4 m lattice must not print.
        var up = _upsample2(_gauss(d, n, 0.75), n);
        var bakeId = B._storeGridAsset({ delta: up, w: n * 2, h: n * 2, worldX: size[0], worldZ: size[1] }, 'world');
        op = L.Operation(Object.assign(common, { kind: 'bake', toolId: 'world',
          payload: { bakeId: bakeId, resolution: n * 2, worldX: size[0], worldZ: size[1], world: true } }));
        terrain = true;
      } else {
        var srcId = B._storeGridAsset({ delta: e.cur.slice(), w: n, h: n, worldX: size[0], worldZ: size[1],
                                        originX: 0, originZ: 0, spanX: size[0], spanZ: size[1] }, 'world');
        var wId = B._storeGridAsset({ delta: e.changed.slice(), w: n, h: n, worldX: size[0], worldZ: size[1],
                                      originX: 0, originZ: 0, spanX: size[0], spanZ: size[1] }, 'world');
        var payload = { srcId: srcId, weightId: wId, mode: 'set', resolution: n, worldX: size[0], worldZ: size[1], world: true };
        if(e.kind === 'texture'){
          op = L.Operation(Object.assign(common, { kind: 'covgrid', toolId: 'world', payload: payload }));
          texture = true;
        } else {
          op = L.Operation(Object.assign(common, { kind: 'paint', toolId: 'bedPaint', payload: payload }));
          bed = true;
        }
      }
      B.layers.appendLayerOp(j.id, op);
      filed.push(j.id);
    });
    if(terrain && B._afterDeltaCommit) B._afterDeltaCommit();
    if(texture && B._scheduleTextureRecompute) B._scheduleTextureRecompute();
    if(bed){
      if(B._updateBedPaintOverlay) B._updateBedPaintOverlay();
      if(B._scheduleSoundRecompute) B._scheduleSoundRecompute();
    }
    if(B.onChange) B.onChange();
    return filed;
  }

  //--- the public face ----------------------------------------------------------------------
  var WP = B.worldPainter = {
    CELL_M: CELL_M,
    isPaintable: isPaintable,
    kindOf: function(id){ var l = _layer(id); return l ? kindOf(l) : null; },
    get active(){ return !!S; },
    get n(){ return S ? S.n : 0; },
    get size(){ return S ? S.size : _size(); },
    get version(){ return S ? S.version : 0; },

    //Black/White defaults: the world's authoring range (what a brush may reach).
    defaultRange: function(){
      var d = B.director;
      if(!d || !d.mapJson) return [0, 500];
      var r = ALand.core.authoringRange ? ALand.core.authoringRange(d.mapJson) : ALand.core.heightEncoding(d.mapJson);
      return [r[0], r[1]];
    },

    //Enter: start a session and load the composite. onProgress(frac) while sampling.
    enter: function(onProgress){
      if(!S) S = _newSession();
      B.ui.workspace = 'world';
      return _ensureTerrain(onProgress);
    },
    //Leave: push what was painted, then drop the session. Resolves the layer ids filed.
    leave: function(){
      if(!S) return Promise.resolve([]);
      if(S.stroke) endStroke();
      if(S.xform) endTransform(true);
      var filed = [];
      try { filed = push(); }
      catch(err){ console.error('[a-faraway-land] World workspace: push failed — nothing was filed', err); }
      S = null;
      B.ui.workspace = 'terrain';
      if(filed.length) console.info('[a-faraway-land] World workspace: pushed ' + filed.length + ' layer(s)');
      return Promise.resolve(filed);
    },
    ready: function(){ return !!(S && S.H); },
    ensureLayer: function(id){ return S ? !!_entry(id) : false; },
    dirty: function(){ for(var id in (S ? S.layers : {})) if(_anyChanged(S.layers[id])) return true; return false; },

    //The grid a layer DISPLAYS: the composite metres for terrain, its mask for the others.
    grid: function(id){
      if(!S) return null;
      var e = _entry(id); if(!e) return null;
      return e.kind === 'terrain' ? S.H : e.cur;
    },
    relief: relief,
    takeDirtyRect: function(){ var r = S ? S.dirtyRect : null; if(S) S.dirtyRect = null; return r; },

    sample: sample,
    //Composite height (metres) under a world point — the Eyedropper / Alt-click pick.
    heightAt: function(wx, wz){
      if(!S || !S.H) return null;
      var n = S.n, i = Math.floor(wx / S.size[0] * n), j = Math.floor(wz / S.size[1] * n);
      return (i < 0 || j < 0 || i >= n || j >= n) ? null : S.H[j * n + i];
    },
    beginStroke: beginStroke,
    strokeTo: strokeTo,
    endStroke: endStroke,
    fill: fill,

    beginTransform: beginTransform,
    updateTransform: updateTransform,
    endTransform: endTransform,
    transformPivot: transformPivot,

    //Clone's source point (Shift-click with Clone), world metres. Lives with the session.
    getCloneSource: function(){ return S ? S.cloneSource || null : null; },
    setCloneSource: function(x, z){ if(S){ S.cloneSource = { x: x, z: z }; S.version++; } },

    //Selection (marquee/lasso) — a SelectionMask descriptor local to the workspace.
    getSelection: function(){ return S ? S.selection : null; },
    addSelectionShape: function(shape, mode){
      if(!S) return;
      var op = mode === 'Add' ? 'add' : (mode === 'Sub' ? 'sub' : (mode === 'Intersect' ? 'int' : 'new'));
      shape.op = op === 'new' ? 'add' : op;
      if(op === 'new' || !S.selection) S.selection = { shapes: [shape] };
      else S.selection = { shapes: S.selection.shapes.concat([shape]) };
      S.version++;
    },
    clearSelection: function(){ if(S && S.selection){ S.selection = null; S.version++; } },

    undo: function(){
      if(!S || !S.undo.length) return false;
      var rec = S.undo.pop(); _applyRec(rec, 'before'); if(rec.sel) S.selection = rec.sel[0]; S.redo.push(rec); return true;
    },
    redo: function(){
      if(!S || !S.redo.length) return false;
      var rec = S.redo.pop(); _applyRec(rec, 'after'); if(rec.sel) S.selection = rec.sel[1]; S.undo.push(rec); return true;
    },

    //Residency-independent whole-world mask of a texture/bed layer at n×n — the minimap's
    //fallback when the compositor cache can't answer (off-screen, unmaterialed, hidden).
    //Cached per layer until its op log changes.
    layerMaskGrid: function(id, n){
      var l = _layer(id), size = _size();
      if(!l || !size) return null;
      var k = kindOf(l);
      if(k !== 'texture' && k !== 'bed') return null;
      var ops = (l.opLog && l.opLog.ops) || [];
      //Keyed by layer AND size: the minimap and the layer thumbnails ask at different n.
      var key = id + '@' + n, sig = ops.length + ':' + (ops.length ? ops[ops.length - 1].action : '');
      var c = WP._maskCache[key];
      if(c && c.sig === sig) return c.g;
      var g = k === 'texture' ? _replayCoverage(l, n, size) : _replayBed(l, n, size);
      WP._maskCache[key] = { sig: sig, g: g };
      return g;
    },
    _maskCache: {},

    //One terrain layer's isolated height at n×n, metres: { base, own } (see _replayTerrain)
    //— what the minimap's Layer view and the layer thumbnails show for a terrain layer.
    //Cached per layer until its op log changes. Needs the coarse height pyramid resident.
    layerHeightGrid: function(id, n){
      var l = _layer(id), size = _size();
      if(!l || !size || l.kind !== 'terrain' || !B._heightReady || !B._heightReady()) return null;
      var ops = (l.opLog && l.opLog.ops) || [], sig = ops.length + ':';
      for(var i = 0; i < ops.length; i++) sig += ops[i].action + (ops[i].baked ? 'b' : '') + '.';
      var key = id + '@' + n, c = WP._heightCache[key];
      if(c && c.sig === sig) return c.r;
      var r = _replayTerrain(l, n, size);
      if(!r.missing) WP._heightCache[key] = { sig: sig, r: r };   //tiles still streaming: retry next ask
      return r;
    },
    _heightCache: {}
  };

  //Ctrl+Z / ⇧Ctrl+Z inside the workspace undo the workspace's own strokes; the layer op logs
  //aren't touched until the push. Wrapped here (loaded after layer-bridge) so the keyboard
  //handler and the Edit menu, which both call B.undo/B.redo, route the same way.
  var _undo = B.undo, _redo = B.redo;
  B.undo = function(){ if(S){ if(WP.undo() && B.onChange) B.onChange(); return; } return _undo.apply(B, arguments); };
  B.redo = function(){ if(S){ if(WP.redo() && B.onChange) B.onChange(); return; } return _redo.apply(B, arguments); };
  //Copy/cut/paste act on the 3D selection, which the workspace hides: make them inert here.
  ['_copySelection', '_cutSelection', '_pasteClipboard'].forEach(function(k){
    var f = B[k];
    if(typeof f === 'function') B[k] = function(){ return S ? false : f.apply(B, arguments); };
  });
})();
