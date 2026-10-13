//MaskRaster — the one rasterizer for painted 0..1 world grids.
//
//Two users, one math:
//  · the World workspace's flat map (editor/src/world-painter.js) replays a texture layer's
//    coverage strokes into an n×n whole-world grid;
//  · a library MASK (MaskLibrary) is nothing but such a grid built from its own op log:
//    generator steps ('mgen'), brush/eraser/bucket strokes, and World pushes ('covgrid' set).
//Keeping both on this file is what makes a mask painted in the 3D viewport, the same mask
//shown flat in World, and the same mask replayed after a reload agree to the bit.
//
//Grids: n×n over the world rect [0,size[0]]×[0,size[1]], cell centres at (i+0.5)/n — the
//lattice every grid asset in the editor uses — row-major, z down.
//
//MASK OPS (payload shapes):
//  stroke  — the texture-stroke payload (radius/hardness/squareness/tipId/strength/invert/
//            selection/dabs[], fill for bucket). toolId brush → COVER deposit g+(1−g)w,
//            eraser → g(1−w), bucket → g+(tgt−g)·w over the fill shape. blur/smudge skipped.
//  covgrid — mode 'set': srcId (values) + weightId (weights): g(1−m)+v·m. No weightId → max.
//  mgen    — a generator STEP: { genUid, gen:{type, params}, combine, amount, invert,
//            levels:[lo,hi], srcId?, removed? }. The raw 0..1 value comes from a grid
//            asset (srcId) or from ctx.resolveGen(op, n, size) — noise from its params, live
//            terrain steps from the ground (editor mask-store). Then levels → invert →
//            combine into the grid by amount.
//            Editing a step files a NEW mgen with the same genUid; effectiveMaskOps lets the
//            newest one replay IN THE SLOT OF THE FIRST, so paint laid over a generator
//            stays on top of it after the generator is tweaked. `removed: true` drops it.
//
//Pure + headless: reads ALand.runtime.tools (tipWeight, SelectionMask) and, for the bucket's
//fill shape, ALand.runtime.layers.TextureCompositor.fillShape — at call time, not load time.

ALand.runtime = ALand.runtime || {};
ALand.runtime.layers = ALand.runtime.layers || {};

(function(){
  var L = ALand.runtime.layers;

  function _T(){ return ALand.runtime.tools; }
  function _clamp01(v){ return v < 0 ? 0 : (v > 1 ? 1 : v); }

  var COMBINES = ['add', 'sub', 'mul', 'max', 'min', 'set'];

  //Bilinear sample of a grid asset {delta, w, h, originX/Z, spanX/Z} at a world point; 0
  //outside its rect.
  function assetAt(a, wx, wz){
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

  //Bilinear sample of an n×n whole-world grid (clamped at the edges).
  function gridAt(g, n, size, wx, wz){
    var fx = wx / size[0] * n - 0.5, fz = wz / size[1] * n - 0.5;
    if(fx < 0) fx = 0; else if(fx > n - 1) fx = n - 1;
    if(fz < 0) fz = 0; else if(fz > n - 1) fz = n - 1;
    var x0 = fx | 0, z0 = fz | 0, x1 = x0 < n - 1 ? x0 + 1 : x0, z1 = z0 < n - 1 ? z0 + 1 : z0;
    var tx = fx - x0, tz = fz - z0;
    return (g[z0 * n + x0] * (1 - tx) + g[z0 * n + x1] * tx) * (1 - tz) +
           (g[z1 * n + x0] * (1 - tx) + g[z1 * n + x1] * tx) * tz;
  }

  //The cell rect [x0, y0, x1, y1] a dab of `radius` at (wx, wz) can touch, or null.
  function dabRect(n, size, wx, wz, radius){
    var cx = size[0] / n, cz = size[1] / n;
    var x0 = Math.max(0, Math.floor((wx - radius) / cx - 0.5)), x1 = Math.min(n - 1, Math.ceil((wx + radius) / cx - 0.5));
    var y0 = Math.max(0, Math.floor((wz - radius) / cz - 0.5)), y1 = Math.min(n - 1, Math.ceil((wz + radius) / cz - 0.5));
    return (x0 > x1 || y0 > y1) ? null : [x0, y0, x1, y1];
  }

  //Visit every cell a dab's footprint touches with its brush weight (tools.tipWeight / the
  //procedural curve: THE brush shape, same as the 3D cursor ring) × the selection weight.
  //Returns the touched cell rect or null.
  function forDab(n, size, wx, wz, shape, sel, fn){
    var r = dabRect(n, size, wx, wz, shape.radius);
    if(!r) return null;
    var T = _T();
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

  //ctx = { resolveAsset(id) → grid asset, resolveTip(id) → tip, resolveGen(op, n, size) →
  //        Float32Array(n²) 0..1 | null }
  function _shapeOf(p, ctx){
    return { radius: p.radius || 10, hardness: p.hardness || 0, squareness: p.squareness || 0,
             tip: (p.tipId && ctx.resolveTip) ? ctx.resolveTip(p.tipId) : null };
  }

  function _applyCovgrid(g, n, size, p, ctx){
    var va = p.srcId && ctx.resolveAsset ? ctx.resolveAsset(p.srcId) : null;
    var wa = (p.mode === 'set' && p.weightId && ctx.resolveAsset) ? ctx.resolveAsset(p.weightId) : null;
    if(!va || (p.mode === 'set' && !wa)) return;
    var cx = size[0] / n, cz = size[1] / n;
    for(var j = 0; j < n; j++) for(var i = 0; i < n; i++){
      var wx = (i + 0.5) * cx, wz = (j + 0.5) * cz, v = assetAt(va, wx, wz), idx = j * n + i;
      if(wa){ var m = assetAt(wa, wx, wz); if(m > 0){ if(m > 1) m = 1; g[idx] = g[idx] * (1 - m) + v * m; } }
      else if(v > g[idx]) g[idx] = v;
    }
  }

  //Mirrors TextureCompositor._bucketFill: amount + erase only on ops carrying `fill`. The
  //shape (gradient / pattern / frozen region mask) comes from the compositor's own
  //TextureCompositor.fillShape, so the flat map and the 3D replay agree to the bit.
  function _applyBucket(g, n, size, p, sel, ctx){
    var T = _T(), SM = T.SelectionMask;
    var cx = size[0] / n, cz = size[1] / n;
    var bf = p.fill || null;
    var bAmt = bf ? Math.max(0, Math.min(1, bf.amount != null ? bf.amount : 1)) : 1;
    var bTgt = (bf && bf.erase) ? 0 : 1;
    var TCm = L.TextureCompositor;
    var bShape = (bf && TCm && TCm.fillShape) ? TCm.fillShape(bf, {
      resolveBake: function(id){ return ctx.resolveAsset ? ctx.resolveAsset(id) : null; },
      resolveTip: function(id){ return ctx.resolveTip ? ctx.resolveTip(id) : null; } }) : null;
    if(bShape === false) return;
    for(var b = 0; b < g.length; b++){
      var bx = ((b % n) + 0.5) * cx, bz = (Math.floor(b / n) + 0.5) * cz;
      var bw = bAmt * (sel ? SM.weightAt(sel, bx, bz) : 1) * (bShape ? bShape.at(bx, bz) : 1);
      g[b] = g[b] + (bTgt - g[b]) * bw;
    }
  }

  //Brush / eraser stroke: COVER deposit or erase per dab. `onRect` (optional) gets each
  //touched cell rect (the live-paint dirty region).
  function applyStroke(g, n, size, op, ctx, onRect){
    var T = _T(), SM = T.SelectionMask, p = op.payload || {};
    var sel = (p.selection && SM && SM.isActive(p.selection)) ? p.selection : null;
    if(op.toolId === 'bucket'){ _applyBucket(g, n, size, p, sel, ctx); if(onRect) onRect([0, 0, n - 1, n - 1]); return; }
    if(op.toolId === 'blur' || op.toolId === 'smudge') return;
    var erase = (op.toolId === 'eraser') ? !p.invert : !!p.invert;
    var st = (p.strength != null ? p.strength : 1);
    var shape = _shapeOf(p, ctx);
    var dabs = p.dabs || [];
    for(var d = 0; d < dabs.length; d++){
      var r = forDab(n, size, dabs[d].worldX, dabs[d].worldZ, shape, sel, function(idx, f){
        var w = st * f;
        g[idx] = erase ? g[idx] * (1 - w) : g[idx] + (1 - g[idx]) * w;
      });
      if(r && onRect) onRect(r);
    }
  }

  //Texture coverage of an op list (a texture layer's strokes / covgrids) over the whole
  //world at n×n — the World workspace's flat replay. Approximate vs the real BrushEngine
  //replay (blur and selection transforms are skipped). Unknown op kinds are skipped.
  function replayCoverage(ops, n, size, ctx, g){
    g = g || new Float32Array(n * n);
    for(var k = 0; k < ops.length; k++){
      var op = ops[k];
      if(op.kind === 'covgrid'){ _applyCovgrid(g, n, size, op.payload || {}, ctx); continue; }
      if(op.kind === 'stroke') applyStroke(g, n, size, op, ctx);
    }
    return g;
  }

  //--- generator steps ---------------------------------------------------------------------
  function normalizeGenPayload(p){
    p = p || {};
    var lv = Array.isArray(p.levels) ? p.levels : [0, 1];
    return {
      genUid:  p.genUid || null,
      gen:     { type: (p.gen && p.gen.type) || 'fill', params: (p.gen && p.gen.params) || {} },
      combine: COMBINES.indexOf(p.combine) >= 0 ? p.combine : 'add',
      amount:  p.amount != null ? _clamp01(+p.amount) : 1,
      invert:  !!p.invert,
      levels:  [lv[0] != null ? +lv[0] : 0, lv[1] != null ? +lv[1] : 1],
      srcId:   p.srcId || null,
      removed: !!p.removed
    };
  }

  //The raw 0..1 value grid of a generator step (before levels/invert/combine), or null.
  function genValues(op, n, size, ctx){
    var p = op.payload || {};
    var gen = p.gen || {};
    if(gen.type === 'fill'){
      var fv = gen.params && gen.params.value != null ? _clamp01(+gen.params.value) : 1;
      var f = new Float32Array(n * n); f.fill(fv); return f;
    }
    if(p.srcId){
      var a = ctx.resolveAsset ? ctx.resolveAsset(p.srcId) : null;
      if(!a) return null;
      var out = new Float32Array(n * n), cx = size[0] / n, cz = size[1] / n;
      for(var j = 0; j < n; j++) for(var i = 0; i < n; i++) out[j * n + i] = assetAt(a, (i + 0.5) * cx, (j + 0.5) * cz);
      return out;
    }
    return ctx.resolveGen ? ctx.resolveGen(op, n, size) : null;
  }

  function combineInto(g, v, q){
    var lo = q.levels[0], hi = q.levels[1], span = hi - lo;
    var a = q.amount, inv = q.invert, mode = q.combine;
    for(var i = 0; i < g.length; i++){
      var x = span !== 0 ? (v[i] - lo) / span : (v[i] >= lo ? 1 : 0);
      x = x < 0 ? 0 : (x > 1 ? 1 : x);
      if(inv) x = 1 - x;
      var c = g[i], r;
      switch(mode){
        case 'sub': r = c - x * a; break;
        case 'mul': r = c * (1 - a + a * x); break;
        case 'max': r = c + ((x > c ? x : c) - c) * a; break;
        case 'min': r = c + ((x < c ? x : c) - c) * a; break;
        case 'set': r = c + (x - c) * a; break;
        default:    r = c + x * a;
      }
      g[i] = r < 0 ? 0 : (r > 1 ? 1 : r);
    }
  }

  function applyGen(g, n, size, op, ctx){
    var q = normalizeGenPayload(op.payload);
    if(q.removed) return;
    var v = genValues(op, n, size, ctx);
    if(!v) return;
    combineInto(g, v, q);
  }

  //The ops of a mask log that actually replay, in replay order. Baked ops are not a thing
  //for masks (nothing is pre-folded into tiles). A generator edited N times keeps ONE slot —
  //the slot of its first op — holding its NEWEST payload; `removed` drops the slot.
  function effectiveMaskOps(ops){
    var last = {}, i, op, u;
    for(i = 0; i < ops.length; i++){
      op = ops[i];
      if(op.kind === 'mgen' && op.payload && op.payload.genUid) last[op.payload.genUid] = op;
    }
    var seen = {}, out = [];
    for(i = 0; i < ops.length; i++){
      op = ops[i];
      if(op.kind === 'mgen' && op.payload && (u = op.payload.genUid)){
        if(seen[u]) continue;
        seen[u] = 1;
        var nw = last[u];
        if(nw.payload.removed) continue;
        out.push(nw);
        continue;
      }
      out.push(op);
    }
    return out;
  }

  function applyOp(g, n, size, op, ctx){
    if(op.kind === 'mgen') applyGen(g, n, size, op, ctx);
    else if(op.kind === 'covgrid') _applyCovgrid(g, n, size, op.payload || {}, ctx);
    else if(op.kind === 'stroke') applyStroke(g, n, size, op, ctx);
    else if(op.kind === 'clear'){ g.fill(0); }
  }

  //Replay an effective op list onto `g` (fresh grid filled with `base` when omitted).
  function replay(ops, n, size, base, ctx, g){
    if(!g){ g = new Float32Array(n * n); if(base) g.fill(base); }
    for(var k = 0; k < ops.length; k++){
      try { applyOp(g, n, size, ops[k], ctx); }
      catch(err){
        if(typeof console !== 'undefined') console.warn('[a-faraway-land] mask: op #' + ops[k].action + ' (' + ops[k].kind + ') skipped', err);
      }
    }
    return g;
  }

  //Sample an n×n world grid into a w×h tile covering [x0,x0+sx]×[z0,z0+sz] with the
  //tile-texel lattice (texel i at x0 + i/(w−1)·sx — edge texels on the tile border, the
  //convention splat/height tiles use). Returns `out` (Float32Array(w·h)).
  function sampleTile(g, n, size, x0, z0, sx, sz, w, h, out){
    out = out || new Float32Array(w * h);
    var dx = w > 1 ? sx / (w - 1) : 0, dz = h > 1 ? sz / (h - 1) : 0;
    for(var j = 0; j < h; j++){
      var wz = z0 + j * dz;
      for(var i = 0; i < w; i++) out[j * w + i] = gridAt(g, n, size, x0 + i * dx, wz);
    }
    return out;
  }

  L.MaskRaster = {
    COMBINES: COMBINES,
    assetAt: assetAt,
    gridAt: gridAt,
    dabRect: dabRect,
    forDab: forDab,
    applyStroke: applyStroke,
    applyOp: applyOp,
    replayCoverage: replayCoverage,
    normalizeGenPayload: normalizeGenPayload,
    genValues: genValues,
    combineInto: combineInto,
    effectiveMaskOps: effectiveMaskOps,
    replay: replay,
    sampleTile: sampleTile
  };
})();

if(typeof module !== 'undefined' && module.exports){
  module.exports = ALand.runtime.layers.MaskRaster;
}
