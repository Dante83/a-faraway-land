//fill-mask — the Paint Bucket's click-time REGION mask (B.fillMask).
//
//Some of what a Fill can be told depends on the state of the world at the moment you click:
//  Region   Contiguous — the connected area around the click whose value is within Tolerance
//           Similar    — every texel in the world within Tolerance, connected or not
//  Sample   Layer — compare this layer's own coverage;  All — compare what you SEE (the
//           folded material mix of every visible texture layer)
//(Height/slope limits are NOT a Fill option — that's the layer mask's job, and it stays live.)
//None of that may be re-decided at replay time: coverage under the fill changes as you keep
//painting, other layers change, the ground gets sculpted — and a fill that re-flooded on every
//replay would wander. So the editor decides it ONCE, here, and files the answer as a frozen
//0..1 grid asset (payload.fill.maskId) which TextureCompositor._bucketFill multiplies in.
//Gradient/pattern/amount/selection are NOT in the grid — they're pure functions of position,
//evaluated per texel at full resolution on replay.
//
//WHY A VIRTUAL REPLAY for the coverage it compares: the compositor's caches only hold RESIDENT
//tiles, so a flood would stop dead at the edge of what the camera has streamed. Here every
//layer's real op log is replayed (TextureCompositor's own replay, through the real BrushEngine)
//into a private tile set covering the whole extent at a coarse lod — exact strokes, blur and
//transforms included, and independent of residency. The same trick the coverage tests use.
//
//Grid: cell centres at (i+0.5)/n of the span (the lattice every grid asset uses), ≤ MAX_N a side.
(function(){
  'use strict';
  var B = window.ALandEditor;
  if(!B) return;

  var MAX_N = 1024;            //cells a side — 1M cells, ~4 MB per stored mask

  function _TC(){ return ALand.runtime.layers.TextureCompositor; }

  //Does this fill need a mask at all? Region 'all' is pure analytic.
  function needed(o){ return !!o && !!o.region && o.region !== 'all'; }

  //Extent: the selection's bounds clipped to the world, else the world.
  function _extent(size, sel){
    var SM = ALand.runtime.tools.SelectionMask;
    var b = (sel && SM && SM.isActive(sel)) ? SM.bounds(sel) : null;
    var x0 = 0, z0 = 0, x1 = size[0], z1 = size[1];
    if(b){ x0 = Math.max(x0, b.minX); z0 = Math.max(z0, b.minZ); x1 = Math.min(x1, b.maxX); z1 = Math.min(z1, b.maxZ); }
    if(!(x1 > x0) || !(z1 > z0)) return null;
    return { x0: x0, z0: z0, x1: x1, z1: z1 };
  }

  //--- virtual coverage replay ---------------------------------------------------------------
  //A private director whose splat cache holds just the lod-L tiles covering the extent. The
  //real replay walks director.splatCache, so this is all it needs.
  function _virtualWorld(ext, cell){
    var d = B.director, src = d.heightSource, tm = ALand.core.tileMath;
    var S0 = src.tileSize, W = S0;                       //splat tiles mirror the height grid (CoverageField)
    var L = 0;
    while(L < src.maxLod && S0 * Math.pow(2, L + 1) / (W - 1) <= cell) L++;   //coarsest lod whose texel ≤ a cell
    var lws = S0 * Math.pow(2, L);
    var map = new Map();
    var tx0 = Math.floor(ext.x0 / lws), tx1 = Math.floor(ext.x1 / lws);
    var ty0 = Math.floor(ext.z0 / lws), ty1 = Math.floor(ext.z1 / lws);
    for(var ty = ty0; ty <= ty1; ty++) for(var tx = tx0; tx <= tx1; tx++){
      map.set(tm.tileId(L, tx, ty), { tile: { width: W, height: W, x: tx, y: ty, lod: L, data: null, texture: null }, lastUsed: 0 });
    }
    var vd = {
      _ready: true,
      heightSource: { tileSize: S0, maxLod: src.maxLod },
      splatCache: { map: map, get: function(id){ var e = map.get(id); return e ? e.tile : null; }, has: function(id){ return map.has(id); } },
      heightCache: { map: new Map(), get: function(){ return null; }, has: function(){ return false; } },
      mapJson: d.mapJson,
      worldAuthority: { invalidateTile: function(){} },
      paintStroke: function(o){ return vd.getBrushEngine().applyStroke(o); }
    };
    var eng = new ALand.runtime.tools.BrushEngine(vd);
    vd.getBrushEngine = function(){ return eng; };
    return { d: vd, lod: L, lws: lws, W: W };
  }
  //Bilinear read of a resolved coverage store at a world point.
  function _storeSampler(vw, tiles){
    var tm = ALand.core.tileMath, S0 = vw.d.heightSource.tileSize;
    return function(x, z){
      var tx = Math.floor(x / vw.lws), ty = Math.floor(z / vw.lws);
      var t = tiles[tm.tileId(vw.lod, tx, ty)];
      if(!t) return 0;
      var sp = vw.lws / (t.width - 1);
      var fx = (x - tx * vw.lws) / sp, fz = (z - ty * vw.lws) / sp;
      var x0 = Math.min(t.width - 1, Math.max(0, Math.floor(fx))), z0 = Math.min(t.height - 1, Math.max(0, Math.floor(fz)));
      var x1 = Math.min(t.width - 1, x0 + 1), z1 = Math.min(t.height - 1, z0 + 1);
      var u = fx - x0, v = fz - z0, g = t.data, w = t.width;
      return (g[z0 * w + x0] * (1 - u) + g[z0 * w + x1] * u) * (1 - v) + (g[z1 * w + x0] * (1 - u) + g[z1 * w + x1] * u) * v;
    };
  }
  //One plan entry's raw coverage (0..1) over the cell grid. Base = 1, auto-fill = 1 (its mask
  //gates it later), routes = MAX of the ribbon samplers, painted = virtual replay.
  function _coverageGrid(entry, vw, G, ctx){
    var out = new Float32Array(G.nx * G.nz);
    if(entry.isBase || entry.fill){ out.fill(1); return out; }
    if(entry.routes){
      _eachCell(G, function(i, x, z){
        var m = 0;
        for(var r = 0; r < entry.routes.length; r++){ var v = entry.routes[r](x, z); if(v > m) m = v; }
        out[i] = m > 1 ? 1 : m;
      });
      return out;
    }
    var tiles = _TC().replayLayerCoverage(vw.d, entry, ctx);
    var smp = _storeSampler(vw, tiles);
    _eachCell(G, function(i, x, z){ out[i] = smp(x, z); });
    return out;
  }
  function _eachCell(G, fn){
    for(var j = 0, i = 0; j < G.nz; j++){
      var z = G.z0 + (j + 0.5) * G.cz;
      for(var k = 0; k < G.nx; k++, i++) fn(i, G.x0 + (k + 0.5) * G.cx, z);
    }
  }

  //Ground height over the grid (the live composite, finest resident lod with the pinned
  //coarse pyramid behind it), and a bilinear reader over it — Sample All folds the layers'
  //own height/slope masks, which read the ground.
  function _heightGrid(G){
    var d = B.director, H = new Float32Array(G.nx * G.nz);
    _eachCell(G, function(i, x, z){ H[i] = d.getHeightAt(x, z); });
    return H;
  }
  function _gridReader(G, A){
    return function(x, z){
      var fx = (x - G.x0) / G.cx - 0.5, fz = (z - G.z0) / G.cz - 0.5;
      if(fx < 0) fx = 0; else if(fx > G.nx - 1) fx = G.nx - 1;
      if(fz < 0) fz = 0; else if(fz > G.nz - 1) fz = G.nz - 1;
      var x0 = Math.floor(fx), z0 = Math.floor(fz), x1 = Math.min(G.nx - 1, x0 + 1), z1 = Math.min(G.nz - 1, z0 + 1);
      var u = fx - x0, v = fz - z0;
      return (A[z0 * G.nx + x0] * (1 - u) + A[z0 * G.nx + x1] * u) * (1 - v) + (A[z1 * G.nx + x0] * (1 - u) + A[z1 * G.nx + x1] * u) * v;
    };
  }

  //--- what you see: the folded material mix ---------------------------------------------------
  //Mirrors TextureCompositor.foldTile in float: top → bottom painter's over, alpha =
  //coverage × opacity × mask, accumulated per MATERIAL. Returns { mats:[id…], w:[Float32…] }.
  function _foldedMix(plan, vw, G, ctx, getH){
    var LM = ALand.runtime.layers.LayerMask;
    var vr = ALand.core.heightEncoding(B.director.mapJson);
    var mOpts = { vr0: vr[0], vRange: (vr[1] - vr[0]) || 1, epsilon: Math.max(2, G.cx),
                  seaLevelM: B._seaLevelM ? B._seaLevelM() : null };
    var pt = { getHeight: getH, opts: mOpts };     //a linked mask's live steps read the ground here
    var N = G.nx * G.nz, matIx = {}, mats = [], w = [];
    var remaining = new Float32Array(N); remaining.fill(1);
    for(var k = plan.length - 1; k >= 0; k--){              //plan is bottom → top
      var e = plan[k];
      if(!e.materialId) continue;
      var mi = matIx[e.materialId];
      if(mi == null){ mi = matIx[e.materialId] = mats.length; mats.push(e.materialId); w.push(new Float32Array(N)); }
      var cov = _coverageGrid(e, vw, G, ctx), acc = w[mi], op = e.opacity != null ? e.opacity : 1;
      var masked = !e.isBase && LM && LM.maskActive && LM.maskActive(e.mask);
      _eachCell(G, function(i, x, z){
        if(remaining[i] <= 0.0001) return;
        var a = e.isBase ? op : cov[i] * op;
        if(masked && a > 0) a *= LM.weightAtPoint(e.mask, getH, x, z, mOpts);
        if(e.maskRef && !e.isBase && a > 0 && B.masks) a *= B.masks.refWeightAt(e.maskRef, x, z, pt);
        if(a <= 0) return;
        if(a > 1) a = 1;
        var add = remaining[i] * a;
        acc[i] += add; remaining[i] -= add;
      });
    }
    return { mats: mats, w: w };
  }

  //--- the mask --------------------------------------------------------------------------------
  //o = { layerId, plan (B fold plan, bottom→top), ctx, seedX, seedZ, region:'all'|'contig'|
  //      'similar', tol 0..1, sample:'layer'|'all', selection }
  //Returns { asset, filled } (filled = cells > 0), or null when no mask is needed / possible.
  function build(o){
    if(!needed(o) || !B.director || !B.director._ready) return null;
    var size = B.getWorldSize ? B.getWorldSize() : null;
    if(!size) return null;
    var ext = _extent(size, o.selection);
    if(!ext) return null;
    var ex = ext.x1 - ext.x0, ez = ext.z1 - ext.z0;
    var cell = Math.max(1, Math.max(ex, ez) / MAX_N);
    var G = { x0: ext.x0, z0: ext.z0, nx: Math.max(1, Math.ceil(ex / cell)), nz: Math.max(1, Math.ceil(ez / cell)) };
    G.cx = ex / G.nx; G.cz = ez / G.nz;
    var N = G.nx * G.nz, W = new Float32Array(N); W.fill(1);
    var getH = (o.sample === 'all') ? _gridReader(G, _heightGrid(G)) : null;

    if(o.region && o.region !== 'all'){
      var vw = _virtualWorld(ext, Math.min(G.cx, G.cz));
      var sim;
      var si = _cellOf(G, o.seedX, o.seedZ);
      if(si < 0) return null;
      if(o.sample === 'all'){
        var mix = _foldedMix(o.plan, vw, G, o.ctx, getH);
        var seedW = mix.w.map(function(a){ return a[si]; });
        sim = new Float32Array(N);
        for(var i = 0; i < N; i++){
          var dsum = 0;
          for(var m = 0; m < mix.w.length; m++) dsum += Math.abs(mix.w[m][i] - seedW[m]);
          sim[i] = 1 - 0.5 * dsum;
        }
      } else {
        var entry = null;
        for(var p = 0; p < o.plan.length; p++) if(o.plan[p].layerId === o.layerId) entry = o.plan[p];
        if(!entry) return null;
        var cov = _coverageGrid(entry, vw, G, o.ctx), sv = cov[si];
        sim = new Float32Array(N);
        for(var q = 0; q < N; q++) sim[q] = 1 - Math.abs(cov[q] - sv);
      }
      var lim = 1 - (o.tol != null ? o.tol : 0.1) - 1e-6;
      var SM = ALand.runtime.tools.SelectionMask;
      var sel = (o.selection && SM && SM.isActive(o.selection)) ? o.selection : null;
      //A cell can join if it's similar enough and (for the flood) the selection doesn't wall it off.
      var ok = new Uint8Array(N);
      _eachCell(G, function(i, x, z){
        ok[i] = (sim[i] >= lim && (!sel || SM.weightAt(sel, x, z) > 0)) ? 1 : 0;
      });
      var R;
      if(o.region === 'contig'){
        R = new Float32Array(N);
        if(ok[si]){
          var stack = [si]; R[si] = 1;
          while(stack.length){
            var c = stack.pop(), cx = c % G.nx, cz = (c - cx) / G.nx;
            if(cx > 0        && ok[c - 1]    && !R[c - 1])    { R[c - 1] = 1;    stack.push(c - 1); }
            if(cx < G.nx - 1 && ok[c + 1]    && !R[c + 1])    { R[c + 1] = 1;    stack.push(c + 1); }
            if(cz > 0        && ok[c - G.nx] && !R[c - G.nx]) { R[c - G.nx] = 1; stack.push(c - G.nx); }
            if(cz < G.nz - 1 && ok[c + G.nx] && !R[c + G.nx]) { R[c + G.nx] = 1; stack.push(c + G.nx); }
          }
        }
      } else {
        R = new Float32Array(N);
        for(var t = 0; t < N; t++) R[t] = ok[t];
      }
      //One 3×3 box pass: the cell lattice must not print as a staircase at the fill's edge.
      R = _box3(R, G.nx, G.nz);
      for(var u = 0; u < N; u++) W[u] *= R[u];
    }

    var filled = 0;
    for(var f = 0; f < N; f++) if(W[f] > 0) filled++;
    var asset = { delta: W, w: G.nx, h: G.nz, worldX: size[0], worldZ: size[1],
                  originX: G.x0, originZ: G.z0, spanX: ex, spanZ: ez };
    return { asset: asset, filled: filled, cells: N };
  }

  function _cellOf(G, x, z){
    var i = Math.floor((x - G.x0) / G.cx), j = Math.floor((z - G.z0) / G.cz);
    if(i < 0 || j < 0 || i >= G.nx || j >= G.nz) return -1;
    return j * G.nx + i;
  }
  function _box3(A, nx, nz){
    var out = new Float32Array(A.length);
    for(var j = 0; j < nz; j++) for(var i = 0; i < nx; i++){
      var s = 0, n = 0;
      for(var dj = -1; dj <= 1; dj++){ var jj = j + dj; if(jj < 0 || jj >= nz) continue;
        for(var di = -1; di <= 1; di++){ var ii = i + di; if(ii < 0 || ii >= nx) continue; s += A[jj * nx + ii]; n++; } }
      //Keep a filled cell filled (max with self): the blur only softens OUTWARD, so a
      //one-cell-wide region doesn't fade to a third of the fill.
      var b = s / n; out[j * nx + i] = A[j * nx + i] > b ? A[j * nx + i] : b;
    }
    return out;
  }

  B.fillMask = { needed: needed, build: build, MAX_N: MAX_N };
})();
