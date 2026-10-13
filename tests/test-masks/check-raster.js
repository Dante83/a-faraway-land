//check-raster — MaskRaster is the World workspace's flat replay, moved, plus generator steps.
//
//§1 pins the move: MaskRaster.replayCoverage must be BYTE-identical to the replay that used
//   to live inside world-painter.js (copied below verbatim as the reference), over brush,
//   eraser, invert, selection, bucket (gradient fill + erase) and covgrid set/max ops.
//§2 pins the mask-only parts: combine modes, levels/invert, the supersede-in-first-slot rule,
//   `removed`, and that a tail-append replay over a cached grid equals the full replay.
//
//Run: node tests/test-masks/check-raster.js

const H = require('./common.js');
const ALand = H.loadALand();
const L = ALand.runtime.layers, T = ALand.runtime.tools;
const MR = L.MaskRaster;

const N = 48, SIZE = [192, 192];
const assets = {};
const ctx = { resolveAsset: id => assets[id] || null, resolveTip: () => null };

//--- the pre-move reference (world-painter.js _replayCoverage + _forDab, verbatim math) ----
function refAssetAt(a, wx, wz){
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
function refForDab(n, size, wx, wz, shape, sel, fn){
  var cx = size[0] / n, cz = size[1] / n, radius = shape.radius;
  var x0 = Math.max(0, Math.floor((wx - radius) / cx - 0.5)), x1 = Math.min(n - 1, Math.ceil((wx + radius) / cx - 0.5));
  var y0 = Math.max(0, Math.floor((wz - radius) / cz - 0.5)), y1 = Math.min(n - 1, Math.ceil((wz + radius) / cz - 0.5));
  if(x0 > x1 || y0 > y1) return;
  var stroke = { radius: radius, hardness: shape.hardness, squareness: shape.squareness, tip: shape.tip, _tipCos: 1, _tipSin: 0 };
  for(var y = y0; y <= y1; y++){
    var pz = (y + 0.5) * cz, dz = pz - wz;
    for(var x = x0; x <= x1; x++){
      var px = (x + 0.5) * cx, dx = px - wx;
      var f = T.tipWeight(stroke, dx, dz, dx * dx + dz * dz, radius * radius);
      if(!(f > 0)) continue;
      if(sel){ f *= T.SelectionMask.weightAt(sel, px, pz); if(!(f > 0)) continue; }
      fn(y * n + x, f, px, pz);
    }
  }
}
function refReplay(ops, n, size){
  var g = new Float32Array(n * n), SM = T.SelectionMask;
  var cx = size[0] / n, cz = size[1] / n;
  for(var k = 0; k < ops.length; k++){
    var op = ops[k], p = op.payload || {};
    if(op.kind === 'covgrid'){
      var va = p.srcId ? assets[p.srcId] : null;
      var wa = (p.mode === 'set' && p.weightId) ? assets[p.weightId] : null;
      if(!va || (p.mode === 'set' && !wa)) continue;
      for(var j = 0; j < n; j++) for(var i = 0; i < n; i++){
        var wx = (i + 0.5) * cx, wz = (j + 0.5) * cz, v = refAssetAt(va, wx, wz), idx = j * n + i;
        if(wa){ var m = refAssetAt(wa, wx, wz); if(m > 0){ if(m > 1) m = 1; g[idx] = g[idx] * (1 - m) + v * m; } }
        else if(v > g[idx]) g[idx] = v;
      }
      continue;
    }
    if(op.kind !== 'stroke') continue;
    var sel = (p.selection && SM.isActive(p.selection)) ? p.selection : null;
    if(op.toolId === 'bucket'){
      var bf = p.fill || null;
      var bAmt = bf ? Math.max(0, Math.min(1, bf.amount != null ? bf.amount : 1)) : 1;
      var bTgt = (bf && bf.erase) ? 0 : 1;
      var bShape = bf ? L.TextureCompositor.fillShape(bf, { resolveBake: id => assets[id], resolveTip: () => null }) : null;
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
    var shape = { radius: p.radius || 10, hardness: p.hardness || 0, squareness: p.squareness || 0, tip: null };
    var dabs = p.dabs || [];
    for(var d = 0; d < dabs.length; d++){
      refForDab(n, size, dabs[d].worldX, dabs[d].worldZ, shape, sel, function(idx, f){
        var w = st * f;
        g[idx] = erase ? g[idx] * (1 - w) : g[idx] + (1 - g[idx]) * w;
      });
    }
  }
  return g;
}

//--- fixture ----------------------------------------------------------------------------
let act = 0;
function op(kind, toolId, payload){ return { action: ++act, kind, toolId, payload, params: {} }; }
function line(x0, z0, x1, z1, k){ const d = []; for(let i = 0; i <= k; i++) d.push({ worldX: x0 + (x1 - x0) * i / k, worldZ: z0 + (z1 - z0) * i / k }); return d; }

assets.v = H.gridAsset(32, 32, 192, 192, (i, j) => (i + j) / 62);
assets.w = H.gridAsset(32, 32, 192, 192, (i, j) => (i > 10 && i < 20) ? 1 : 0);
assets.mx = H.gridAsset(16, 16, 96, 96, (i, j) => (i * j) / 225);
const sel = { shapes: [{ kind: 'rect', op: 'add', feather: 8, minX: 40, minZ: 40, maxX: 150, maxZ: 120 }] };

const OPS = [
  op('stroke', 'brush', { radius: 22, hardness: 0.3, strength: 0.8, dabs: line(20, 30, 170, 90, 12) }),
  op('stroke', 'brush', { radius: 15, hardness: 0.8, squareness: 0.5, strength: 1, selection: sel, dabs: line(30, 160, 160, 20, 9) }),
  op('stroke', 'eraser', { radius: 18, hardness: 0.5, strength: 0.6, dabs: line(60, 60, 120, 140, 6) }),
  op('stroke', 'brush', { radius: 12, invert: true, strength: 0.5, dabs: line(100, 20, 100, 180, 8) }),
  op('covgrid', null, { mode: 'set', srcId: 'v', weightId: 'w' }),
  op('covgrid', null, { srcId: 'mx' }),
  op('stroke', 'bucket', { fill: { amount: 0.4, type: 'gradient', gradient: { x0: 0, z0: 0, x1: 192, z1: 0, from: 1, to: 0 } } }),
  op('stroke', 'bucket', { selection: sel, fill: { amount: 0.5, erase: true } }),
  op('stroke', 'blur', { radius: 30, dabs: line(0, 0, 192, 192, 5) })
];

//§1 parity with the old World replay
{
  const ref = refReplay(OPS, N, SIZE);
  const got = MR.replayCoverage(OPS, N, SIZE, ctx);
  H.sameBytes(got, ref, '§1 replayCoverage is byte-identical to the pre-move World replay');
  let mass = 0; for(const v of got) mass += v;
  H.ok(mass > 10, '§1 the fixture actually paints something (mass ' + mass.toFixed(1) + ')');
}

//§2 generator steps
function gen(uid, type, combine, extra){
  return op('mgen', null, Object.assign({ genUid: uid, gen: { type, params: {} }, combine }, extra || {}));
}
assets.ramp = H.gridAsset(N, N, 192, 192, (i) => i / (N - 1));
{
  const g = MR.replay([gen('a', 'fill', 'set', { gen: { type: 'fill', params: { value: 0.25 } } })], N, SIZE, 0, ctx);
  H.near(g[0], 0.25, 1e-6, '§2 fill/set lands its value');
  const g2 = MR.replay([gen('a', 'snap', 'add', { srcId: 'ramp' })], N, SIZE, 0, ctx);
  H.near(g2[N - 1], 1, 1e-5, '§2 snapshot add: right edge = 1');
  H.near(g2[0], 0, 1e-5, '§2 snapshot add: left edge = 0');
  const g3 = MR.replay([gen('a', 'snap', 'sub', { srcId: 'ramp' })], N, SIZE, 1, ctx);
  H.near(g3[N - 1], 0, 1e-5, '§2 sub from white base: right edge = 0');
  const g4 = MR.replay([gen('a', 'snap', 'add', { srcId: 'ramp', levels: [0.25, 0.75], invert: true })], N, SIZE, 0, ctx);
  H.near(g4[0], 1, 1e-6, '§2 levels+invert: left (below lo) → 1');
  H.near(g4[N - 1], 0, 1e-6, '§2 levels+invert: right (above hi) → 0');
  const g5 = MR.replay([gen('a', 'fill', 'set', { gen: { type: 'fill', params: { value: 0.8 } } }),
                         gen('b', 'snap', 'mul', { srcId: 'ramp', amount: 0.5 })], N, SIZE, 0, ctx);
  H.near(g5[0], 0.8 * 0.5, 1e-6, '§2 mul amount 0.5 at v=0 halves');
  H.near(g5[N - 1], 0.8, 1e-5, '§2 mul at v=1 keeps');
  const g6 = MR.replay([gen('a', 'fill', 'set', { gen: { type: 'fill', params: { value: 0.5 } } }),
                         gen('b', 'snap', 'max', { srcId: 'ramp' }), gen('c', 'fill', 'min', { gen: { type: 'fill', params: { value: 0.9 } } })], N, SIZE, 0, ctx);
  H.near(g6[0], 0.5, 1e-6, '§2 max keeps the higher (left)');
  H.near(g6[N - 1], 0.9, 1e-5, '§2 then min clamps (right)');
}

//Supersede: the edited generator replays in its FIRST slot, under the paint laid after it.
{
  act = 100;
  const g0 = gen('s', 'fill', 'set', { gen: { type: 'fill', params: { value: 1 } } });
  const paint = op('stroke', 'eraser', { radius: 30, hardness: 1, strength: 1, dabs: [{ worldX: 96, worldZ: 96 }] });
  const g1 = gen('s', 'fill', 'set', { gen: { type: 'fill', params: { value: 0.5 } } });
  const eff = MR.effectiveMaskOps([g0, paint, g1]);
  H.ok(eff.length === 2 && eff[0] === g1 && eff[1] === paint, '§2 supersede: newest payload, first slot');
  const g = MR.replay(eff, N, SIZE, 0, ctx);
  const c = (N / 2 | 0) * N + (N / 2 | 0);
  H.near(g[c], 0, 1e-6, '§2 paint over a generator survives the generator being edited');
  H.near(g[0], 0.5, 1e-6, '§2 the edit took effect off the paint');
  const rm = gen('s', 'fill', 'set', { removed: true });
  const eff2 = MR.effectiveMaskOps([g0, paint, g1, rm]);
  H.ok(eff2.length === 1 && eff2[0] === paint, '§2 removed drops the step');
}

//Tail append over a cached grid ≡ full replay (masks are sequential, so this is exact).
{
  const ops = MR.effectiveMaskOps([gen('t', 'snap', 'add', { srcId: 'ramp' })].concat(OPS));
  const full = MR.replay(ops, N, SIZE, 0, ctx);
  const head = MR.replay(ops.slice(0, 4), N, SIZE, 0, ctx);
  const tail = MR.replay(ops.slice(4), N, SIZE, 0, ctx, head);
  H.sameBytes(tail, full, '§2 tail-append over cached grid ≡ full replay');
}

//sampleTile: edge texels on the tile border.
{
  const g = MR.replay([gen('r', 'snap', 'set', { srcId: 'ramp' })], N, SIZE, 0, ctx);
  const t = MR.sampleTile(g, N, SIZE, 0, 0, 192, 192, 9, 9);
  H.near(t[0], 0, 1e-5, '§3 sampleTile left border');
  H.near(t[8], 1, 1e-5, '§3 sampleTile right border');
  H.near(t[4], 0.5, 0.02, '§3 sampleTile centre');
}

H.done('check-raster');
