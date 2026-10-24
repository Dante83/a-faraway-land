//layer-bridge/terrain-tools.js — Layer Raise / Lower, shore bake, live noise layers.
//
//One of the editor/src/layer-bridge/*.js parts (load order: editor/index.html). Names shared
//between parts go through the private namespace LBP (= ALandEditor._layerBridge); see layer-bridge/core.js.


(function(){
  var B = window.ALandEditor;
  if(!B || !B.layers){ console.warn('[a-faraway-land editor] layer-bridge: store missing'); return; }
  var L = window.ALand && ALand.runtime && ALand.runtime.layers;
  if(!L){ console.warn('[a-faraway-land editor] layer-bridge: layer namespace missing'); return; }
  var LBP = B._layerBridge = B._layerBridge || {};

  //--- raise / lower a layer (the layer ⋯ menu's "Raise / Lower…" popover) ------------
  //Shift ONE terrain layer up or down by a number of metres — but only where that layer has
  //drawn something. "Too high" imported heightmap: sink just that import, nothing around it.
  //
  //Filed as an ordinary frozen grid op (kind 'bake', toolId 'offset'): delta = metres × weight,
  //where weight is "this layer drew here" (0..1). So replay, stream-in coherence, the replay
  //worker, save and compile all handle it with no new code — a new op KIND would have to be
  //taught to every one of those, and the ones it was not taught to would silently drop it on
  //far tiles.
  //
  //"Drew here" must be RESIDENCY-INDEPENDENT (an import far from the camera is still drawing),
  //so it is not read off the layer's cached tiles. It is built from the same two sources
  //stream-in composes a tile from: the layer's stroke journal snapshot (LOD-0 deltas over its
  //full footprint) and its grid ops' delta assets (after its last 'clear'). What is kept per
  //cell is HOW FAR the layer moved the ground there (|net delta|, metres), so the popover's
  //Tolerance can say what counts as nothing — a soft brush's falloff tail moves the ground by
  //fractions of a millimetre over metres of extra footprint. An import's whole region counts
  //regardless (`whole`): imported − pristine is not a measure of drawing, and under 'replace'
  //any texel left out would be a pinhole at the old height.
  //
  //Feather ramps the weight INWARD from the edge of what is left (chamfer distance). Never
  //outward: a texel outside the drawing that received a delta would gain coverage, and under
  //'replace' that band would wipe the layers below. The world's border is not an edge.
  //
  //The grid is TEXEL-ALIGNED: one cell per LOD-0 texel, cell centres on the global texel
  //lattice (k·wpp, see LayerReplay.appliedDeltaAt), so at LOD 0 every texel reads exactly its
  //cell — no bilinear ramp at the edge spilling past the drawing. Footprints wider than
  //OFFSET_MAX_CELLS texels fall back to coarser cells (each the MEAN of its texels); those
  //layers are whole-world add-style ops where a 1-cell ramp is moot.
  //
  //One popover session = ONE op: dragging re-files the same op with a fresh asset and a fresh
  //action number (the noise gesture's trick — a new layer signature makes the compositor
  //re-replay), so the history gets one "Raise / Lower" entry and one Ctrl+Z removes it.
  var OFFSET_MAX_CELLS = 4096;
  var _offsetSess = null;

  //What a layer drew, per cell. → { amp:Float32Array (|net delta| m), whole:Uint8Array, nx, ny,
  //s, k0, j0, wpp, edge:{l,r,t,b} (true = that side is a real edge, not the world border) } |
  //{ error } | { empty:true }.
  function _layerDrawnField(layerId){
    var r = LBP._freshLayerEntry(layerId);
    if(r.error) return r;
    var d = B.director, T = d.heightSource ? d.heightSource.tileSize : 256, T1 = T - 1;
    var wpp = T / T1, size = B.getWorldSize() || [T, T];
    var enc = ALand.core.heightEncoding(d.mapJson), span = (enc[1] - enc[0]) || 1;
    //Grid ops that still contribute: those after the layer's last 'clear' (journal already
    //starts over at a clear — LayerReplay wipes it there).
    var ops = r.item ? r.item.ops : [], from = 0, i;
    for(i = 0; i < ops.length; i++) if(ops[i].op && ops[i].op.kind === 'clear') from = i + 1;
    var grids = [];
    for(i = from; i < ops.length; i++){
      var op = ops[i].op, p = op && op.payload, a = null;
      if(!op || !p) continue;
      if(op.kind === 'noise') a = B._resolveNoiseField ? B._resolveNoiseField(op) : null;
      else if(op.kind === 'bake' || op.kind === 'smooth') a = B._bakeAssets ? B._bakeAssets[p.bakeId] : null;
      else if(op.kind === 'transform' && p.deltaId && (!p.field || p.field === 'height')) a = B._bakeAssets ? B._bakeAssets[p.deltaId] : null;
      else continue;   //strokes + legacy parametric transforms: the journal has them
      if(!(a && a.delta)) return { error: 'this layer\'s data is still loading — try again in a moment' };
      var rox = a.originX || 0, roz = a.originZ || 0;
      var rsx = a.spanX || a.worldX || size[0], rsz = a.spanZ || a.worldZ || size[1];
      grids.push({ a: a, whole: !!(op.kind === 'bake' && p.region), rox: rox, roz: roz, rsx: rsx, rsz: rsz,
                   k0: Math.max(0, Math.ceil(rox / wpp)), k1: Math.floor((rox + rsx) / wpp),
                   j0: Math.max(0, Math.ceil(roz / wpp)), j1: Math.floor((roz + rsz) / wpp) });
    }
    var J = r.entry && r.entry.journal;
    //Footprint bounds in global texel indices.
    var K0 = Infinity, K1 = -Infinity, J0 = Infinity, J1 = -Infinity;
    if(J) J.forEach(function(e){
      if(!e || !e.nz) return;
      var kx = e.x * T1, jy = e.y * T1;
      if(kx < K0) K0 = kx; if(kx + e.w - 1 > K1) K1 = kx + e.w - 1;
      if(jy < J0) J0 = jy; if(jy + e.h - 1 > J1) J1 = jy + e.h - 1;
    });
    grids.forEach(function(g){
      if(g.k0 < K0) K0 = g.k0; if(g.k1 > K1) K1 = g.k1;
      if(g.j0 < J0) J0 = g.j0; if(g.j1 > J1) J1 = g.j1;
    });
    if(K1 < K0 || J1 < J0) return { empty: true };
    var s = Math.max(1, Math.ceil(Math.max(K1 - K0 + 1, J1 - J0 + 1) / OFFSET_MAX_CELLS));
    var nx = Math.floor((K1 - K0) / s) + 1, ny = Math.floor((J1 - J0) / s) + 1;
    var net = new Float32Array(nx * ny), whole = new Uint8Array(nx * ny);
    var inv = span / (s * s);   //normalized → metres, averaged over the cell's texels
    //Strokes: the journal's net LOD-0 delta per texel. ⚠ Neighbouring tiles SHARE their edge
    //row/column (tile x's px = T−1 is tile x+1's px = 0 — the same global texel k), and the
    //journal keeps a copy in each. Count a shared texel ONCE: an entry's last column/row is
    //skipped whenever the neighbour holding the other copy is journalled too. Summing both
    //doubled every stroke along the 256 m tile seams — harmless alone, but a layer whose moves
    //(transform grids, counted once) cancel its strokes then read as "drawn" exactly along the
    //seams, and a 65 m offset stood them up as walls.
    var TM = ALand.core.tileMath;
    if(J) J.forEach(function(e){
      if(!e || !e.nz) return;
      var dd = e.data, w = e.w, h = e.h, kx = e.x * T1 - K0, jy = e.y * T1 - J0;
      var skipR = J.has(TM.tileId(0, e.x + 1, e.y)), skipB = J.has(TM.tileId(0, e.x, e.y + 1));
      var skipC = skipR || skipB || J.has(TM.tileId(0, e.x + 1, e.y + 1));
      for(var t = 0; t < dd.length; t++){
        if(dd[t] === 0) continue;
        var px = t % w, py = (t / w) | 0;
        if(px === w - 1 && py === h - 1){ if(skipC) continue; }
        else if((px === w - 1 && skipR) || (py === h - 1 && skipB)) continue;
        net[(((jy + py) / s) | 0) * nx + (((kx + px) / s) | 0)] += dd[t] * inv;
      }
    });
    //Grids: sampled at each texel's world point — bilinear at the cell centres, exactly what
    //applyBakeAssetToTile writes at LOD 0. Region ops (imports) also flag their whole region.
    grids.forEach(function(g){
      var a = g.a, dg = a.delta, gw = a.w, gh = a.h;
      for(var j = g.j0; j <= g.j1; j++){
        var row = (((j - J0) / s) | 0) * nx;
        var fy = (j * wpp - g.roz) / g.rsz * gh - 0.5;
        if(fy < 0) fy = 0; else if(fy > gh - 1) fy = gh - 1;
        var y0 = fy | 0, y1 = y0 < gh - 1 ? y0 + 1 : y0, ty = fy - y0;
        for(var k = g.k0; k <= g.k1; k++){
          var c = row + (((k - K0) / s) | 0);
          if(g.whole) whole[c] = 1;
          var fx = (k * wpp - g.rox) / g.rsx * gw - 0.5;
          if(fx < 0) fx = 0; else if(fx > gw - 1) fx = gw - 1;
          var x0 = fx | 0, x1 = x0 < gw - 1 ? x0 + 1 : x0, tx = fx - x0;
          net[c] += ((dg[y0 * gw + x0] * (1 - tx) + dg[y0 * gw + x1] * tx) * (1 - ty) +
                     (dg[y1 * gw + x0] * (1 - tx) + dg[y1 * gw + x1] * tx) * ty) * inv;
        }
      }
    });
    var any = false;
    for(i = 0; i < net.length; i++){ net[i] = Math.abs(net[i]); if(whole[i] || net[i] > 1e-6) any = true; }
    if(!any) return { empty: true };
    var kMax = Math.round(size[0] / wpp), jMax = Math.round(size[1] / wpp);
    return { amp: net, whole: whole, nx: nx, ny: ny, s: s, k0: K0, j0: J0, wpp: wpp,
             edge: { l: K0 > 0, r: K0 + (nx - 1) * s < kMax, t: J0 > 0, b: J0 + (ny - 1) * s < jMax } };
  }

  //Weights 0..1 from a drawn field: in = whole or |delta| > tolM; then an inward smoothstep ramp
  //over featherM metres of chamfer distance from the nearest outside cell. → { w, cells }.
  function _offsetWeights(F, tolM, featherM){
    var nx = F.nx, ny = F.ny, n = nx * ny, w = new Float32Array(n), cells = 0, i;
    var tol = Math.max(1e-6, +tolM || 0);
    for(i = 0; i < n; i++) if(F.whole[i] || F.amp[i] > tol){ w[i] = 1; cells++; }
    var cellM = F.s * F.wpp, fc = (+featherM || 0) / cellM;   //feather in cells
    if(fc < 0.5 || !cells) return { w: w, cells: cells };
    //Two-pass chamfer (1, √2) distance, in cells, to the nearest OUTSIDE cell. Off-grid counts as
    //outside on a real edge and as inside on the world border. Capped at the feather: nothing
    //farther in is ramped, so the passes never have to carry larger values.
    var D2 = Math.SQRT2, big = fc + 2, dist = new Float32Array(n);
    for(i = 0; i < n; i++) dist[i] = w[i] ? big : 0;
    var E = F.edge;
    function at(x, y){
      if(x < 0) return E.l ? 0 : big; if(x >= nx) return E.r ? 0 : big;
      if(y < 0) return E.t ? 0 : big; if(y >= ny) return E.b ? 0 : big;
      return dist[y * nx + x];
    }
    var x, y, c, v;
    for(y = 0; y < ny; y++) for(x = 0; x < nx; x++){
      c = y * nx + x; if(!dist[c]) continue;
      v = dist[c];
      v = Math.min(v, at(x - 1, y) + 1, at(x, y - 1) + 1, at(x - 1, y - 1) + D2, at(x + 1, y - 1) + D2);
      dist[c] = v;
    }
    for(y = ny - 1; y >= 0; y--) for(x = nx - 1; x >= 0; x--){
      c = y * nx + x; if(!dist[c]) continue;
      v = dist[c];
      v = Math.min(v, at(x + 1, y) + 1, at(x, y + 1) + 1, at(x + 1, y + 1) + D2, at(x - 1, y + 1) + D2);
      dist[c] = v;
    }
    //Distance is to the outside cell's CENTRE, so the first inside cell sits at 1: shift by ½ so
    //the ramp starts at the drawing's edge, not half a cell in.
    for(i = 0; i < n; i++){
      if(!w[i]) continue;
      var t = (dist[i] - 0.5) / fc; if(t >= 1) continue;
      if(t < 0) t = 0;
      w[i] = t * t * (3 - 2 * t);
    }
    return { w: w, cells: cells };
  }

  //Re-file the session's op from its current metres + weights (drag = live coalesced re-fold;
  //commit = also re-drop objects/sounds/lights onto the moved ground). 0 m with no op files nothing.
  function _fileOffset(S, phase){
    var l = B.layers._stack.find(S.layerId);
    if(!l){ _offsetSess = null; return; }
    var gi = S.action != null ? l.opLog.indexOfAction(S.action) : -1;
    var op = gi >= 0 ? l.opLog.ops[gi] : null;
    if(!op && !S.metres) return;
    var F = S.F, W = S.W.w, n = W.length, dv = S.metres / S.span, delta = new Float32Array(n);
    for(var i = 0; i < n; i++) if(W[i]) delta[i] = dv * W[i];
    var size = B.getWorldSize();
    var asset = { delta: delta, w: F.nx, h: F.ny, worldX: size[0], worldZ: size[1],
                  originX: (F.k0 - 0.5) * F.wpp, originZ: (F.j0 - 0.5) * F.wpp,
                  spanX: F.nx * F.s * F.wpp, spanZ: F.ny * F.s * F.wpp };
    var bakeId = B._storeGridAsset(asset, 'offset');
    asset._uid = bakeId;   //_bakeSig tells successive drag frames apart (same w×h otherwise)
    if(S.bakeId && B._bakeAssets) delete B._bakeAssets[S.bakeId];   //nothing else names it
    S.bakeId = bakeId;
    var params = { metres: S.metres, toleranceM: S.tol, featherM: S.feather };
    var payload = { bakeId: bakeId, resolution: Math.max(F.nx, F.ny), worldX: size[0], worldZ: size[1] };
    if(!op){
      op = L.Operation({ layerId: S.layerId, kind: 'bake', toolId: 'offset', params: params, payload: payload });
      B.layers.recordStroke(S.layerId, op);
    } else {
      op.params = params;
      op.payload = payload;
      op.action = L.nextActionNumber();      //fresh layer signature → the compositor re-replays
    }
    S.action = op.action;
    if(phase === 'drag') LBP._scheduleRecompute();
    else LBP._afterDeltaCommit();
    B.layers._bump();
  }

  function _offsetArea(S){ var c = S.F.s * S.F.wpp; return S.W.cells * c * c; }

  //Open a session on a layer: read what it drew once (every drag re-uses it).
  //opts { toleranceM, featherM }. → { ok, areaM2, spanM } | { error } | { empty:true }.
  B.beginLayerOffset = function(layerId, opts){
    if(_offsetSess) B.endLayerOffset(true);
    var target = layerId != null ? B.layers._stack.find(layerId) : null;
    if(!target || target.kind !== 'terrain' || target.root) return { error: 'select a terrain layer' };
    var F = _layerDrawnField(layerId);
    if(F.error || F.empty) return F;
    opts = opts || {};
    var enc = ALand.core.heightEncoding(B.director.mapJson);
    var S = _offsetSess = { layerId: layerId, F: F, span: (enc[1] - enc[0]) || 1, action: null, bakeId: null, metres: 0,
                            tol: opts.toleranceM != null ? +opts.toleranceM : 0.01, feather: +opts.featherM || 0 };
    S.W = _offsetWeights(F, S.tol, S.feather);
    return { ok: true, areaM2: _offsetArea(S), spanM: S.span };
  };

  //Set the offset in metres. phase 'drag' | 'commit'.
  B.setLayerOffset = function(metres, phase){
    var S = _offsetSess; if(!S) return;
    S.metres = +metres || 0;
    _fileOffset(S, phase);
  };

  //Change what counts as drawn: { toleranceM, featherM } (either). Re-files the op if one is
  //live. → the new drawn area in m² (0 = the tolerance excludes everything).
  B.setLayerOffsetShape = function(shape, phase){
    var S = _offsetSess; if(!S) return 0;
    shape = shape || {};
    if(shape.toleranceM != null) S.tol = Math.max(0, +shape.toleranceM);
    if(shape.featherM != null) S.feather = Math.max(0, +shape.featherM);
    S.W = _offsetWeights(S.F, S.tol, S.feather);
    if(S.action != null || S.metres) _fileOffset(S, phase);
    return _offsetArea(S);
  };

  //Close the session. keep=false (Escape) or a final 0 m removes the op it filed.
  B.endLayerOffset = function(keep){
    var S = _offsetSess; _offsetSess = null;
    if(!S || S.action == null) return;
    if(keep && S.metres) return;
    B.layers.deleteOp(S.action);
    if(S.bakeId && B._bakeAssets) delete B._bakeAssets[S.bakeId];
    LBP._afterDeltaCommit();
  };

  //--- height curve (the layer ⋯ menu's "Height Curve…" popover) ----------------------------
  //Remap the WHOLE visible terrain's heights through a curve pinned at sea level: the cleanup
  //for a world painted too tall. Above water: scale every height, then a soft ceiling that
  //leaves everything below the knee alone and eases the tallest ground down so the highest
  //point lands on the ceiling. Below water: scale depths. Sea level itself never moves, so
  //neither does any coastline.
  //
  //Filed like Raise / Lower — an ordinary frozen 'bake' grid op (toolId 'curve'), so replay,
  //stream-in, save and compile need nothing new — but on a NEW 'add' layer of its own
  //("Height curve"), the way Shore bake files: the delta is curve(h) − h of the composite at
  //the moment the popover opened, sampled once (sampleHeightGridUniform), and every drag
  //re-files the same op from that sample. So it is a bake: what you paint afterwards is not
  //curved (open it again for that), and hiding or deleting the layer takes it back.
  var _curveSess = null;

  //The curve over height ABOVE sea level x (metres; negative = depth) → new height above sea.
  //p = { scaleAbove, scaleBelow, ceilingM, kneeM }; peakM = the sample's highest point above
  //sea. The ceiling squeezes [knee, peak·scaleAbove] onto [knee, ceiling] with an exponential
  //ease-out: slope 1 at the knee (no crease), monotone, and it hits the ceiling exactly at the
  //peak. A ceiling at or above the scaled peak is no squeeze at all, so the default is identity.
  B.heightCurveFn = function(p, peakM){
    var sA = p.scaleAbove != null ? +p.scaleAbove : 1, sB = p.scaleBelow != null ? +p.scaleBelow : 1;
    var P = Math.max(0, peakM) * sA, C = p.ceilingM != null ? +p.ceilingM : Infinity;
    var Ke = Math.min(p.kneeM != null ? +p.kneeM : 0, C), mode = 'none', k = 0;
    if(C < P - 1e-6 && P > Ke){
      var r = (C - Ke) / (P - Ke);
      if(r < 1e-4) mode = 'clip';
      else {
        //(1 − e^−k)/k = r, decreasing in k: bisect.
        var lo = 0, hi = 1e4;
        for(var it = 0; it < 64; it++){ var mid = (lo + hi) / 2; if((1 - Math.exp(-mid)) / mid > r) lo = mid; else hi = mid; }
        k = (lo + hi) / 2; mode = 'ease';
      }
    }
    var span = P - Ke;
    return function(x){
      if(x < 0) return x * sB;
      var y = x * sA;
      if(mode === 'none' || y <= Ke) return y;
      if(mode === 'clip') return Ke;
      return Ke + span * (1 - Math.exp(-k * (y - Ke) / span)) / k;
    };
  };

  function _curveIdentity(S){
    var p = S.params;
    return (p.scaleAbove == null || +p.scaleAbove === 1) && (p.scaleBelow == null || +p.scaleBelow === 1) &&
           !(p.ceilingM != null && +p.ceilingM < S.peakM * (p.scaleAbove != null ? +p.scaleAbove : 1) - 1e-6);
  }

  function _fileCurve(S, phase){
    var p = S.params, f = B.heightCurveFn(p, S.peakM);
    var l = S.layerId ? B.layers._stack.find(S.layerId) : null;
    var gi = (l && S.action != null) ? l.opLog.indexOfAction(S.action) : -1;
    var op = gi >= 0 ? l.opLog.ops[gi] : null;
    if(!op && _curveIdentity(S)) return;
    var g = S.grid, n = S.n, delta = new Float32Array(n * n), inv = 1 / S.span, maxOut = -Infinity;
    for(var i = 0; i < g.length; i++){
      var hM = S.vr0 + g[i] * S.span, x = hM - S.seaM, y = f(x);
      delta[i] = (y - x) * inv;
      if(y > maxOut) maxOut = y;
    }
    S.peakOutM = maxOut;
    var size = B.getWorldSize();
    var bakeId = LBP._storeBakeAsset(delta, n, size);
    if(B._bakeAssets && B._bakeAssets[bakeId]) B._bakeAssets[bakeId]._uid = bakeId;   //tell drag frames apart (_bakeSig)
    if(S.bakeId && B._bakeAssets) delete B._bakeAssets[S.bakeId];
    S.bakeId = bakeId;
    var params = { scaleAbove: p.scaleAbove, scaleBelow: p.scaleBelow, ceilingM: p.ceilingM, kneeM: p.kneeM,
                   seaLevelM: S.seaM, peakM: S.peakM };
    var payload = { bakeId: bakeId, resolution: n, worldX: size[0], worldZ: size[1] };
    if(!op){
      S.layerId = B.layers.addContentLayerWithOp('Height curve', function(lid){
        return L.Operation({ layerId: lid, kind: 'bake', toolId: 'curve', params: params, payload: payload });
      });
      l = B.layers._stack.find(S.layerId);
      op = l.opLog.ops[l.opLog.ops.length - 1];
    } else {
      op.params = params;
      op.payload = payload;
      op.action = L.nextActionNumber();      //fresh layer signature → the compositor re-replays
    }
    S.action = op.action;
    if(phase === 'drag') LBP._scheduleRecompute();
    else LBP._afterDeltaCommit();
    B.layers._bump();
  }

  //Open a session: sample the visible terrain once. → Promise<{ ok, seaM, seaSet, peakM, deepM,
  //n } | { error }>.
  B.beginHeightCurve = function(onProgress){
    if(_curveSess) B.endHeightCurve(true);
    var d = B.director, size = B.getWorldSize();
    if(!d || !size || !B.heightReady || !B.heightReady()) return Promise.resolve({ error: 'the terrain is still loading' });
    var enc = ALand.core.heightEncoding(d.mapJson), span = (enc[1] - enc[0]) || 1;
    var seaSet = B._seaLevelM() != null, seaM = seaSet ? B._seaLevelM() : 0;
    var n = Math.min(2048, B.nativeBakeResolution());
    var token = {};
    _curveSess = token;
    return B.sampleHeightGridUniform(n, onProgress).then(function(grid){
      if(_curveSess !== token) return { error: 'closed' };
      if(!grid){ _curveSess = null; return { error: 'could not read the terrain' }; }
      var hi = -Infinity, lo = Infinity;
      for(var i = 0; i < grid.length; i++){ var v = grid[i]; if(v > hi) hi = v; if(v < lo) lo = v; }
      var peakM = enc[0] + hi * span - seaM, deepM = seaM - (enc[0] + lo * span);
      _curveSess = { grid: grid, n: n, span: span, vr0: enc[0], seaM: seaM, peakM: Math.max(0, peakM),
                     params: {}, layerId: null, action: null, bakeId: null, peakOutM: Math.max(0, peakM) };
      return { ok: true, seaM: seaM, seaSet: seaSet, peakM: Math.max(0, peakM), deepM: Math.max(0, deepM), n: n };
    });
  };

  //p = { scaleAbove, scaleBelow, ceilingM, kneeM }, phase 'drag' | 'commit'. → the highest
  //point above sea after the curve (metres, over the sample).
  B.setHeightCurve = function(p, phase){
    var S = _curveSess; if(!S || !S.grid) return null;
    S.params = Object.assign({}, p);
    _fileCurve(S, phase);
    return S.peakOutM;
  };

  //Close. keep=false (Escape / Cancel), or a curve left at identity, removes the layer it made.
  B.endHeightCurve = function(keep){
    var S = _curveSess; _curveSess = null;
    if(!S || !S.grid || !S.layerId) return;
    if(keep && !_curveIdentity(S)) return;
    B.layers.deleteLayer(S.layerId);
    if(S.bakeId && B._bakeAssets) delete B._bakeAssets[S.bakeId];
    LBP._afterDeltaCommit();
  };

  //--- shore bake: sculpt beaches + offshore shelf from the ACTUAL waterline ---
  //Erosion-pattern one-shot (shores depend on the current terrain, so this can't
  //be a live noise op): uniform LOD-0 sample → ShoreBake (signed chamfer distance
  //to the sea-level contour → beach plane onshore, shallow shelf offshore) → new
  //'add' "Shore" layer carrying a frozen bake delta. Sea level is the project's
  //(B._seaLevelM) — the same one the ocean-plane preview draws. Returns a
  //Promise<layerId|null> (null = no sea level set, or no shoreline to sculpt).
  //params.waterline picks WHICH water gets shored:
  //  { kind:'ocean' } (default)               — global sea level, whole-world coast.
  //  { kind:'lake', x, z, levelM }            — one placed lake intent: only its
  //    connected basin is sculpted (ShoreBake floods from the marker), so a lake
  //    above sea level shores its own banks and nothing else. Lakes typically get
  //    steeper/narrower params than the ocean — the modal presets differ per kind.
  B.generateShoreBake = function(params, onProgress){
    var d = B.director;
    if(!d || !B.heightReady || !B.heightReady()) return Promise.resolve(null);
    var size = B.getWorldSize(); if(!size) return Promise.resolve(null);
    var SB = ALand.runtime.terrain && ALand.runtime.terrain.ShoreBake;
    if(!SB){ console.warn('[a-faraway-land editor] ShoreBake not loaded'); return Promise.resolve(null); }
    params = params || {};
    var wl = params.waterline || { kind: 'ocean' };
    var seaM, layerName;
    if(wl.kind === 'lake'){
      if(wl.levelM == null){ console.warn('[a-faraway-land editor] shore bake: lake has no level'); return Promise.resolve(null); }
      seaM = +wl.levelM;
      layerName = 'Lake shore';
    } else {
      seaM = (params.seaLevelM != null) ? +params.seaLevelM : B._seaLevelM();
      layerName = 'Shore';
    }
    if(seaM == null){ console.warn('[a-faraway-land editor] shore bake: no sea level set'); return Promise.resolve(null); }
    var vr = ALand.core.heightEncoding(d.mapJson);
    var vScale = (vr[1] - vr[0]) || 1;
    var n = (params.resolution | 0) || Math.min(2048, B.nativeBakeResolution());
    return B.sampleHeightGridUniform(n, onProgress ? function(f){ onProgress(f * 0.4, 'sampling'); } : null)
      .then(function(grid){
        if(!grid){ console.warn('[a-faraway-land editor] shore bake: no height sampled'); return null; }
        var seed = (wl.kind === 'lake')
          ? { x: Math.floor(wl.x / size[0] * n), y: Math.floor(wl.z / size[1] * n) }
          : null;
        var res = SB.run({
          heights: grid, n: n, worldX: size[0], worldZ: size[1],
          vScale: vScale, seaN: (seaM - vr[0]) / vScale, seed: seed, params: params,
          onProgress: onProgress ? function(f){ onProgress(0.4 + f * 0.55, 'shoring'); } : null
        });
        if(!res || !res.shoreline){
          console.warn('[a-faraway-land editor] shore bake: no shoreline at ' + seaM + 'm' +
            (seed ? ' (is the lake marker under its level?)' : ' (all land or all water)'));
          return null;
        }
        var bakeId = LBP._storeBakeAsset(res.delta, n, size);
        var layerId = B.layers.addContentLayerWithOp(layerName, function(lid){
          return L.Operation({
            layerId: lid, kind: 'bake', toolId: 'shore', params: params,
            payload: { bakeId: bakeId, resolution: n, worldX: size[0], worldZ: size[1] }
          });
        });
        //Beach material: the terrain reshapes but the dressing must follow — grass
        //running into the water reads wrong. When a material is chosen, the band's
        //sand-weight grid (computed in the same pass, pinned to the same shoreline)
        //becomes a texture layer with one whole-world 'covgrid' coverage op. The
        //grid asset persists via save.js's payload.srcId scan, and the compositor
        //re-authors fresh tiles on stream-in (covgrid rides the transform/bucket
        //re-replay rule).
        if(params.materialId && res.cov){
          var covId = B._storeGridAsset({
            delta: res.cov, w: n, h: n,
            originX: 0, originZ: 0, spanX: size[0], spanZ: size[1]
          }, 'shorecov');
          var stack = B.layers._stack, ls = stack.layers, rootId = null;
          for(var li = 0; li < ls.length; li++){
            if(ls[li].kind === 'group' && ls[li].root && ls[li].chunk === 'texture'){ rootId = ls[li].id; break; }
          }
          var tl = L.Layer({
            kind: 'texture', name: layerName + ' — ' + params.materialId, parentId: rootId,
            texture: { materialId: params.materialId, tiling: 8 }
          });
          stack.add(tl);
          tl.opLog.append(L.Operation({
            layerId: tl.id, kind: 'covgrid', toolId: 'shore',
            payload: { srcId: covId, resolution: n, worldX: size[0], worldZ: size[1] }
          }));
          B.layers._bump();
          LBP._scheduleTextureRecompute();
        }
        LBP._afterDeltaCommit();
        if(onProgress) onProgress(1, 'done');
        return layerId;
      });
  };

  //--- noise layers: live procedural terrain (the "Noise…" generator) ----------
  //A noise layer is an ordinary terrain layer whose op log carries ONE live
  //kind:'noise' op — payload is just the generator spec ({noiseUid, type, seed,
  //params, resolution, worldX, worldZ}). Replay resolves it here to a whole-world
  //delta grid (GPU fast path via NoiseGenGPU, CPU NoiseField fallback), cached by
  //content hash; from there it is bake machinery verbatim (fold, LOD box-filter,
  //stream-in via _visibleBakeEntries, worker shipment in _replayAsync). Param
  //edits supersede the previous op per noiseUid (L.effectiveOps); Flatten swaps
  //the live op for a kind:'bake' op over the frozen grid, which persists like any
  //erosion bake. The LIVE op persists as params only — a reload regenerates the
  //identical grid from the payload.

  var _noiseCacheOrder = [];                 //fieldId LRU, newest last
  //Spare slots ON TOP of the pinned fields (see _noisePinned): undo neighbour + previews.
  var NOISE_CACHE_MAX = 3;
  B._noiseFieldCache = {};

  //fieldIds the visible stack folds RIGHT NOW — never evicted. A flat LRU of 3 thrashed:
  //every fold walk resolves every visible noise layer in order, so 4 live layers missed
  //on EVERY lookup (cyclic access over 3 slots) and regenerated each whole-world field on
  //every walk; with just 2, each preview tick of a slider drag pushed the OTHER layer's
  //native field out and it regenerated at native res on the next tick.
  function _noisePinned(vScale){
    var NF = ALand.runtime.terrain && ALand.runtime.terrain.NoiseField, pinned = {};
    if(!NF || !B.layers || !B.layers._stack) return pinned;
    var plan = LBP._buildFoldPlan();
    for(var i = 0; i < plan.length; i++){
      var ops = plan[i].ops;
      for(var j = 0; j < ops.length; j++){
        var op = ops[j].op;
        if(op && op.kind === 'noise' && op.payload && op.payload.type) pinned[NF.fieldId(op.payload, vScale)] = true;
      }
    }
    return pinned;
  }

  function _ensureNoiseGPU(){
    if(B._noiseGPU) return B._noiseGPU;
    if(B._noiseGPUFailed) return null;
    var d = B.director, renderer = d && d.sceneEl && d.sceneEl.renderer;
    var NG = ALand.runtime.terrain && ALand.runtime.terrain.NoiseGenGPU;
    if(!renderer || !NG) return null;
    try { B._noiseGPU = new NG(renderer); }
    catch(err){ B._noiseGPUFailed = true; console.warn('[a-faraway-land editor] NoiseGenGPU unavailable — CPU generation:', err); return null; }
    return B._noiseGPU;
  }
  B._ensureNoiseGPU = _ensureNoiseGPU;     //mask-store's noise generator shares the one GPU path

  //fieldId → { delta, w, h, worldX, worldZ }, generating on miss. The cached grid is
  //the SINGLE producer for every consumer of this spec (sync fold, worker shipment,
  //stream-in, flatten), so GPU/CPU float drift can never split live vs re-streamed.
  B._resolveNoiseField = function(op){
    var p = op && op.payload;
    var NF = ALand.runtime.terrain && ALand.runtime.terrain.NoiseField;
    var d = B.director;
    if(!p || !p.type || !NF || !d) return null;
    var vr = ALand.core.heightEncoding(d.mapJson);
    var vScale = (vr[1] - vr[0]) || 1;
    var fid = NF.fieldId(p, vScale);
    var hit = B._noiseFieldCache[fid];
    if(hit){
      var oi = _noiseCacheOrder.indexOf(fid);
      if(oi >= 0) _noiseCacheOrder.splice(oi, 1);
      _noiseCacheOrder.push(fid);
      return hit;
    }
    var size = B.getWorldSize();
    var n = (p.resolution | 0) || B.nativeNoiseResolution();
    var spec = {
      type: p.type, seed: p.seed, params: p.params, n: n,
      worldX: p.worldX || (size ? size[0] : 1), worldZ: p.worldZ || (size ? size[1] : 1),
      vScale: vScale
    };
    var t0 = window.performance ? performance.now() : 0;
    var gpu = _ensureNoiseGPU();
    var delta = gpu ? gpu.generate(spec) : null;
    var how = delta ? 'gpu' : 'cpu';
    if(!delta){
      try { delta = NF.generate(spec); }
      catch(err){ console.warn('[a-faraway-land editor] noise generate failed:', err); return null; }
    }
    if(t0) console.info('[a-faraway-land editor] noise field ' + p.type + ' ' + n + '² (' + how + ') ' + (performance.now() - t0).toFixed(0) + 'ms');
    var asset = { delta: delta, w: n, h: n, worldX: spec.worldX, worldZ: spec.worldZ, _uid: p.noiseUid || null };
    B._noiseFieldCache[fid] = asset;
    _noiseCacheOrder.push(fid);
    if(_noiseCacheOrder.length > NOISE_CACHE_MAX){
      //Oldest UNPINNED first; the field just made is kept even if nothing folds it yet.
      var pinned = _noisePinned(vScale), nPinned = 0, k;
      for(k = 0; k < _noiseCacheOrder.length; k++) if(pinned[_noiseCacheOrder[k]]) nPinned++;
      for(k = 0; k < _noiseCacheOrder.length - 1 && _noiseCacheOrder.length > NOISE_CACHE_MAX + nPinned; ){
        var old = _noiseCacheOrder[k];
        if(pinned[old]){ k++; continue; }
        _noiseCacheOrder.splice(k, 1);
        delete B._noiseFieldCache[old];
      }
    }
    return asset;
  };

  //Drop every cached field belonging to one noise spec (flatten filed the frozen copy in
  //the asset store — keeping the preview/native generator grids alive would double the
  //memory for a layer that no longer generates).
  function _evictNoiseFields(uid){
    if(!uid) return;
    for(var i = _noiseCacheOrder.length - 1; i >= 0; i--){
      var fid = _noiseCacheOrder[i], a = B._noiseFieldCache[fid];
      if(a && a._uid === uid){
        _noiseCacheOrder.splice(i, 1);
        delete B._noiseFieldCache[fid];
      }
    }
  }

  //Create a new noise terrain layer with defaults and fold it in. Returns the layer id.
  B.addNoiseLayer = function(type){
    var NF = ALand.runtime.terrain && ALand.runtime.terrain.NoiseField;
    if(!NF || !B.director || !B.layers) return null;
    var size = B.getWorldSize(); if(!size) return null;
    if(NF.TYPES.indexOf(type) < 0) type = 'hills';
    var uid = 'n' + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36);
    var layerId = B.layers.addContentLayerWithOp('Noise — ' + type, function(lid){
      return L.Operation({
        layerId: lid, kind: 'noise', toolId: 'noise-gen',
        payload: {
          noiseUid: uid, type: type,
          seed: ((Math.random() * 0x7fffffff) | 0) || 1,   //rolled once, then deterministic forever
          params: NF.defaults(type),
          resolution: B.nativeNoiseResolution(),
          worldX: size[0], worldZ: size[1]
        }
      });
    });
    LBP._afterDeltaCommit();
    return layerId;
  };

  //The ACTIVE (last effective) live noise spec on a layer, or null (not a noise layer /
  //flattened). Returns plain data for the UI plus the op reference for the bridge.
  B.getNoiseSpec = function(layerId){
    if(!B.layers || !B.layers._stack) return null;
    var l = B.layers._stack.find(layerId);
    if(!l || l.kind !== 'terrain' || !l.opLog) return null;
    var eff = L.effectiveOps(l.opLog.ops);
    for(var i = eff.length - 1; i >= 0; i--){
      var op = eff[i];
      if(op.kind === 'noise' && op.payload) {
        //Normalized, so a key the saved payload predates shows its default (what the
        //generator actually uses) instead of the UI's 0 fallback.
        var p = op.payload, NF = ALand.runtime.terrain && ALand.runtime.terrain.NoiseField;
        var params = NF ? NF.normalize(p.type, p.params) : {};
        return { op: op, noiseUid: p.noiseUid, type: p.type, seed: p.seed, params: params, resolution: p.resolution };
      }
      if(op.kind === 'bake' && op.payload && op.payload.noiseUid) return null;   //flattened
    }
    return null;
  };

  //Edit a live noise spec. patch = { type } | { seed } | { params: {k: v} } (a type
  //switch resets params to the new type's defaults). Gesture phases:
  //  'begin'  — pointer-down: file ONE superseding op (a clone of the current spec) so
  //             the whole drag is a single undo step. No recompute yet.
  //  'drag'   — mutate that op in place at PREVIEW resolution (≤2048 — one GPU pass,
  //             bilinearly upsampled by the apply, so the silhouette is live) and bump
  //             its action number (fresh compositor sig) + debounced recompute.
  //  'commit' — final values at native resolution + the full after-delta fold (object
  //             re-drop etc). Called alone (no begin) for one-shot edits like a type
  //             switch or seed reroll — it files the superseding op itself then.
  var _noiseGesture = null;   //{ layerId, action } while a slider drag is open
  B.setNoiseParams = function(layerId, patch, phase){
    var NF = ALand.runtime.terrain && ALand.runtime.terrain.NoiseField;
    var spec = B.getNoiseSpec(layerId);
    if(!NF || !spec) return;
    phase = phase || 'commit';

    function clonePayload(p){
      var params = {};
      for(var k in p.params){ if(p.params.hasOwnProperty(k)) params[k] = p.params[k]; }
      return { noiseUid: p.noiseUid, type: p.type, seed: p.seed, params: params,
               resolution: p.resolution, worldX: p.worldX, worldZ: p.worldZ };
    }
    function applyPatch(p){
      if(!patch) return;
      if(patch.type && NF.TYPES.indexOf(patch.type) >= 0 && patch.type !== p.type){
        p.type = patch.type;
        p.params = NF.defaults(patch.type);   //params are per-type — switching resets
      }
      if(patch.seed != null) p.seed = (patch.seed | 0) || 1;
      if(patch.params){
        for(var k in patch.params){ if(patch.params.hasOwnProperty(k)) p.params[k] = patch.params[k]; }
      }
    }

    if(phase === 'begin'){
      var gop = L.Operation({ layerId: layerId, kind: 'noise', toolId: 'noise-gen', payload: clonePayload(spec.op.payload) });
      B.layers.recordStroke(layerId, gop);   //silent append — recompute comes with the first drag
      _noiseGesture = { layerId: layerId, action: gop.action };
      return;
    }

    //Target op: the open gesture's op, else a fresh superseding op (one-shot commit).
    var l = B.layers._stack.find(layerId), op = null;
    if(_noiseGesture && _noiseGesture.layerId === layerId && l){
      var gi = l.opLog.indexOfAction(_noiseGesture.action);
      if(gi >= 0) op = l.opLog.ops[gi];
    }
    if(!op){
      op = L.Operation({ layerId: layerId, kind: 'noise', toolId: 'noise-gen', payload: clonePayload(spec.op.payload) });
      B.layers.recordStroke(layerId, op);
    }

    applyPatch(op.payload);
    if(phase === 'drag'){
      op.payload.resolution = Math.min(2048, B.nativeNoiseResolution());
      op.action = L.nextActionNumber();      //fresh _layerSig → the compositor regenerates
      LBP._scheduleRecompute();
      B.layers._bump();
      return;
    }
    //commit
    op.payload.resolution = B.nativeNoiseResolution();
    op.action = L.nextActionNumber();
    _noiseGesture = null;
    LBP._afterDeltaCommit();
    B.layers._bump();
  };

  //Freeze the live spec into an ordinary bake-grid layer: generate at native res, park
  //the grid in the asset store (persists via saveGridAssets), and file a superseding
  //'bake' op carrying the noiseUid. Undo (pop) restores the live spec. Returns the
  //bake op's action number, or null.
  B.flattenNoiseLayer = function(layerId){
    var spec = B.getNoiseSpec(layerId);
    if(!spec) return null;
    var p = spec.op.payload;
    //Resolve at NATIVE resolution regardless of any preview state on the live op.
    var native = B.nativeNoiseResolution();
    var full = { payload: {
      noiseUid: p.noiseUid, type: p.type, seed: p.seed, params: p.params,
      resolution: native, worldX: p.worldX, worldZ: p.worldZ
    } };
    var asset = B._resolveNoiseField(full);
    if(!asset || !asset.delta) return null;
    var bakeId = B._storeGridAsset({ delta: asset.delta, w: asset.w, h: asset.h, worldX: asset.worldX, worldZ: asset.worldZ }, 'bake');
    var op = L.Operation({
      layerId: layerId, kind: 'bake', toolId: 'noise-gen',
      params: { type: p.type, seed: p.seed },
      payload: { bakeId: bakeId, noiseUid: p.noiseUid, resolution: asset.w, worldX: p.worldX, worldZ: p.worldZ }
    });
    B.layers.appendLayerOp(layerId, op);     //recomposes; supersedes the live op via noiseUid
    _evictNoiseFields(p.noiseUid);           //the frozen asset is the field now
    if(B.onChange) B.onChange();
    return op.action;
  };
})();
