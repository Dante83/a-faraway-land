//tools/PaintRaster — rasterize `kind:'paint'` dab ops into a world-space grid.
//
//The editor's cheapest painted-region idiom: a drag files ONE op carrying its dabs, and the
//region is whatever you get by stamping those dabs in order. Undo, history and save come free
//because it's just the op log. Water's dry zones and the navmesh's walk/block/sink grids have
//both used it for a while; ambient sound beds and (later) painted acoustic zones are the
//third and fourth consumers, which is why it stopped being a private helper in layer-bridge
//and became a tested module.
//
//TWO OUTPUTS, because the consumers genuinely differ:
//
//  rasterU8    — hard-edged 0/1, LAST OP WINS. Byte-identical to the original
//                _rasterPaintOps. Water and navmesh depend on the overwrite semantics: an
//                erase stroke must actually cut a hole, not blend into one.
//  rasterF32   — feathered 0..1, MAX-BLENDED. Sound beds want a soft edge (a bed that snaps
//                on at a circle boundary sounds like a bug) and want overlapping dabs to
//                reinforce rather than flicker as the stroke doubles back. Erase still wins
//                outright, since "remove this" is not a blend.
//
//Pure — no DOM, no THREE — so it runs in Node tests and, later, a worker.
//
//ONE DEPENDENCY, and it is deliberate: an op carrying its own brush (hardness / squareness /
//tipId) is shaped by `tools.proceduralWeightN` from BrushEngine, which is THE definition of a
//brush footprint in this codebase — the same function the 3D cursor ring draws itself from.
//Copying that curve here would let the ring and the paint drift apart, which is precisely the
//bug it would then hide. Load BrushEngine.js first (editor/index.html already does). Ops with
//NO brush fields never reach it, which is why water's dry zones and the navmesh can keep
//loading this module on its own.

ALand.runtime = ALand.runtime || {};
ALand.runtime.tools = ALand.runtime.tools || {};

ALand.runtime.tools.PaintRaster = {

  //ops        : [{ toolId, payload:{ radius, dabs:[{worldX, worldZ}], ...extra } }]
  //eraseId    : toolId that means "remove" (its dabs write 0)
  //wq, hq     : grid resolution
  //ox, oz     : world-space origin of the rect being rasterized (metres)
  //spanX/spanZ: world-space size of that rect (metres)
  //Returns Uint8Array(wq*hq), or null when there is nothing to draw.
  //opts (optional): { resolveGrid(id) } — only World grid ops need it.
  rasterU8: function(ops, eraseId, wq, hq, ox, oz, spanX, spanZ, opts){
    if(!ops || !ops.length) return null;
    var mask = new Uint8Array(wq * hq);
    _stamp(ops, eraseId, wq, hq, ox, oz, spanX, spanZ, 0, function(idx, w, isErase, setW){
      //A grid op SETS toward its value by its weight; hard edge = round the blend.
      if(setW !== undefined){ mask[idx] = (mask[idx] * (1 - setW) + w * setW) >= 0.5 ? 1 : 0; return; }
      //Hard edge, last op wins — `w` is ignored beyond the inside/outside test.
      mask[idx] = isErase ? 0 : 1;
    }, opts);
    return mask;
  },

  //featherM: LEGACY fallback only — metres of soft edge inside the dab radius, applied to
  //ops that carry no brush of their own. Softness is now a property of the STROKE (the op's
  //own hardness/squareness/tip), not of the layer: a layer-wide feather re-shaped every
  //stroke on that layer at once, so a hard cave mouth and a soft forest fringe could not
  //coexist. Ops written before that change have no brush fields, so they keep rendering
  //exactly as they did — which is why this parameter still exists.
  //
  //opts (optional): { resolveTip(tipId) → BrushTip|null }. PaintRaster is pure, so imported
  //tips must be handed in already decoded; without a resolver a tipped op falls back to its
  //procedural shape rather than vanishing.
  //Returns Float32Array(wq*hq), or null when there is nothing to draw.
  rasterF32: function(ops, eraseId, wq, hq, ox, oz, spanX, spanZ, featherM, opts){
    if(!ops || !ops.length) return null;
    var mask = new Float32Array(wq * hq);
    var cellM = spanX / wq;
    var feather = Math.max(0, (featherM == null ? 0 : featherM)) / cellM;   //→ cells
    _stamp(ops, eraseId, wq, hq, ox, oz, spanX, spanZ, feather, function(idx, w, isErase, setW){
      //A grid op (World workspace push) SETS toward its value by its painted weight — the
      //one write here that can LOWER a cell without being an erase.
      if(setW !== undefined){ mask[idx] = mask[idx] * (1 - setW) + w * setW; return; }
      if(isErase){ mask[idx] = 0; return; }   //an erase removes, it does not blend
      if(w > mask[idx]) mask[idx] = w;        //MAX: a doubled-back stroke reinforces
    }, opts);
    return mask;
  },

  //Pack N painted regions into the coverage atlas echo's Echo.core.masks reads: one Uint8
  //plane per region, plane-major.
  //
  //TILED, at a resolution measured in METRES — not in fractions of the world.
  //
  //The old shape was ONE 256² plane spanning the whole world per region. The byte count was
  //fine; the RESOLUTION was the bug. Pegging a 256² grid to world size means one texel is
  //32 m on an 8192 m world, so a bed could never follow a riverbank, and fidelity silently
  //degraded as a world grew. Now a texel is a fixed number of metres (1 by default) and the
  //grid is cut into 256 m tiles that stream in as the listener approaches, exactly like
  //terrain heightmaps and textures.
  //
  //THE THREE-STATE TILE INDEX IS WHAT MAKES THIS CHEAP. Per region each tile is classified:
  //  empty   — nothing painted. Not written, never fetched, samples 0.
  //  full    — saturated everywhere. Not written, never fetched, samples 1.
  //  partial — the only tiles that cost bytes.
  //A region's INTERIOR therefore costs a flag, not pixels; you pay for its boundary only.
  //Combined with PNG at the call site (flat interiors + a smoothstep edge band is close to
  //the best case for its filters) a 1 km² bed on an 8192 m world lands around 150 kB total,
  //of which only the handful of tiles near the listener is ever resident.
  //
  //THE APRON. Each tile carries a 1-texel border sampled from its neighbours, so the read
  //side's bilinear tap never needs a second tile and there is no seam at a tile edge. It
  //costs ~0.8% and removes a whole class of bug. It falls out for free: _alPaintStamp takes
  //an arbitrary world rect and clamps per-dab bounds, so we simply rasterize the tile's rect
  //grown by one texel — dabs centred outside the tile still stamp their overlapping part.
  //
  //STAYS PURE. This returns RAW tile pixels; PNG encoding needs a canvas and so lives at the
  //editor call site. That keeps this module headlessly testable and lets the live audition
  //reuse the exact same tiles without ever encoding them.
  //
  //If request COUNT ever bites (it would before bytes do), the escape hatch is packing four
  //regions into one PNG's RGBA — not done here because it forces the union of four regions'
  //resident sets, and the empty/full flags already remove most of the cost.
  //
  //regions: [{ maskId, hue?, color?, ops:[paint ops], eraseId, featherM, opacity?, weight?, fillEmpty? }]
  //  weight(ox, oz, spanX, spanZ, w, h) → Float32Array(w*h)|null — an optional gate multiplied
  //            into the coverage, sampled at the SAME cell centres rasterF32 uses (a linked mask).
  //  fillEmpty — a region with no paint covers everything (then gated by `weight`): a bed whose
  //            region is defined by its mask alone.
  //opts:    { worldX, worldZ, tileMetres?, texelsPerMetre?, apron?, url? }
  //Returns { header, tiles:[{ maskId, tx, tz, idx, n, pixels:Uint8Array }] } or null.
  packRegionTiles: function(regions, opts){
    if(!regions || !regions.length) return null;
    opts = opts || {};
    var worldX = opts.worldX, worldZ = opts.worldZ;
    if(!(worldX > 0) || !(worldZ > 0)) return null;
    var tileM = opts.tileMetres > 0 ? opts.tileMetres : 256;
    var tpm   = opts.texelsPerMetre > 0 ? opts.texelsPerMetre : 1;
    var apron = opts.apron != null ? (opts.apron | 0) : 1;
    //Interior texels per tile, then the padded edge the apron adds.
    var inner = Math.max(1, Math.round(tileM * tpm));
    var n = inner + apron * 2;
    var aM = apron / tpm;                        //apron width in metres
    //Partial tiles at the far edge are still whole tiles; a world that isn't a tile multiple
    //just has its last row/column reach past the border, where nothing is painted anyway.
    var gw = Math.max(1, Math.ceil(worldX / tileM)), gh = Math.max(1, Math.ceil(worldZ / tileM));

    var layers = [], tiles = [];
    for(var i = 0; i < regions.length; i++){
      var r = regions[i];
      if(r.maskId == null) continue;
      var op = (typeof r.opacity === 'number') ? r.opacity : 1;
      if(!(op > 0)) continue;                    //a hidden / fully transparent layer contributes nothing
      var painted = !!(r.ops && r.ops.length);
      if(!painted && !r.fillEmpty) continue;     //nothing painted for this region
      //Only visit tiles the strokes could possibly touch. Without this a 32×32-tile world
      //rasterizes every dab against all 1024 tiles just to throw the result away, and save
      //time grows with WORLD size rather than with how much was painted.
      //A fill has no box (it covers the world), so _dabBounds returns null and we sweep the
      //whole grid. That is the expensive case by construction — but a filled region is almost
      //all `full` tiles, which cost a flag and no bytes, so it is cheap where it counts.
      var bb = painted ? _dabBounds(r.ops, r.featherM) : null;
      var tx0 = 0, tx1 = gw - 1, tz0 = 0, tz1 = gh - 1;
      if(bb){
        tx0 = Math.max(0, Math.floor(bb.minX / tileM)); tx1 = Math.min(gw - 1, Math.floor(bb.maxX / tileM));
        tz0 = Math.max(0, Math.floor(bb.minZ / tileM)); tz1 = Math.min(gh - 1, Math.floor(bb.maxZ / tileM));
      }
      var full = [], partial = [];
      for(var tz = tz0; tz <= tz1; tz++){
        for(var tx = tx0; tx <= tx1; tx++){
          var ox = tx * tileM - aM, oz = tz * tileM - aM, span = tileM + aM * 2;
          var g = painted ? this.rasterF32(r.ops, r.eraseId, n, n, ox, oz, span, span, r.featherM, r.tipOpts)
                          : new Float32Array(n * n).fill(1);
          if(!g) continue;
          if(r.weight){
            var wt = r.weight(ox, oz, span, span, n, n);
            if(wt) for(var wi = 0; wi < g.length; wi++) g[wi] *= wt[wi];
          }
          //Classify off the INTERIOR only — an apron is a copy of a neighbour, so letting it
          //vote would mark an edge tile partial purely because the tile next door is painted.
          var lo = 1, hi = 0;
          for(var y = apron; y < n - apron; y++){
            var row = y * n;
            for(var x = apron; x < n - apron; x++){
              var v = g[row + x] * op;
              if(v < lo) lo = v;
              if(v > hi) hi = v;
            }
          }
          if(hi <= 0.002) continue;                                  //empty: absent from the index
          var idx = tz * gw + tx;
          if(lo >= 0.998){ full.push(idx); continue; }               //saturated: a flag, no bytes
          var px = new Uint8Array(n * n);
          for(var t = 0; t < g.length; t++){
            var q = g[t] * op * 255;
            px[t] = q < 0 ? 0 : (q > 255 ? 255 : q | 0);
          }
          partial.push(idx);
          tiles.push({ maskId: r.maskId, tx: tx, tz: tz, idx: idx, n: n, pixels: px });
        }
      }
      if(!full.length && !partial.length) continue;                  //region painted nothing
      var entry = { maskId: r.maskId, full: full, partial: partial };
      if(typeof r.hue === 'number') entry.hue = r.hue;
      //Authored colour, as '#rrggbb'. Metadata only — nothing samples it — but it is what a
      //tool reading the header should draw the region in, and unlike `hue` it can express the
      //desaturated half of the ambience palette.
      if(typeof r.color === 'string') entry.color = r.color;
      layers.push(entry);
    }
    if(!layers.length) return null;
    return {
      header: {
        url: opts.url || 'soundscape-masks/{maskId}/{x}_{y}.png',
        encoding: 'png-u8',
        tileMetres: tileM,
        texelsPerMetre: tpm,
        apron: apron,
        dims: [n, n],
        grid: [gw, gh],
        bounds: { min: { x: 0, z: 0 }, max: { x: worldX, z: worldZ } },
        layers: layers
      },
      tiles: tiles
    };
  },

  //Read side for ONE tile's pixels, apron-aware: `x`/`z` are world metres, the tile's own
  //origin is (tx*tileMetres, tz*tileMetres), and the apron means texel (apron, apron) is the
  //tile's first interior texel. Kept here so the editor preview and echo can't drift apart.
  sampleTileAt: function(px, n, apron, tx, tz, tileM, tpm, x, z){
    if(!px) return 0;
    var fx = (x - tx * tileM) * tpm + apron - 0.5;
    var fz = (z - tz * tileM) * tpm + apron - 0.5;
    var x0 = Math.floor(fx), z0 = Math.floor(fz), sx = fx - x0, sz = fz - z0;
    function at(xi, zi){
      if(xi < 0) xi = 0; else if(xi >= n) xi = n - 1;
      if(zi < 0) zi = 0; else if(zi >= n) zi = n - 1;
      return px[zi * n + xi] / 255;
    }
    var a = at(x0, z0), b = at(x0 + 1, z0), c = at(x0, z0 + 1), d = at(x0 + 1, z0 + 1);
    return (a * (1 - sx) + b * sx) * (1 - sz) + (c * (1 - sx) + d * sx) * sz;
  },

  //Bilinear sample of a rasterized grid at a world position — the read side, so a consumer
  //never has to re-derive the indexing. Out of bounds reads 0 (unpainted).
  sampleAt: function(grid, wq, hq, ox, oz, spanX, spanZ, x, z){
    if(!grid) return 0;
    var fx = (x - ox) / spanX * wq - 0.5, fz = (z - oz) / spanZ * hq - 0.5;
    if(fx < -1 || fz < -1 || fx > wq || fz > hq) return 0;
    var x0 = Math.floor(fx), z0 = Math.floor(fz), tx = fx - x0, tz = fz - z0;
    function at(xi, zi){
      if(xi < 0 || zi < 0 || xi >= wq || zi >= hq) return 0;
      return grid[zi * wq + xi];
    }
    var a = at(x0, z0), b = at(x0 + 1, z0), c = at(x0, z0 + 1), d = at(x0 + 1, z0 + 1);
    return (a * (1 - tx) + b * tx) * (1 - tz) + (c * (1 - tx) + d * tx) * tz;
  }
};

//World-space bounds of every dab in an op set, grown by each op's own radius (a dab is a
//disc, not a point) plus the feather band. Returns null when there is nothing to draw.
//Erase ops count: an erase outside the paint bbox still has to be rasterized where it
//overlaps, and dropping it would resurrect ground the author cut away.
function _dabBounds(ops, featherM){
  var minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
  var f = featherM > 0 ? featherM : 0;
  for(var o = 0; o < ops.length; o++){
    var p = ops[o].payload || {}, dabs = p.dabs || [];
    //A fill covers everything, so there is no box to cull against — return null and let the
    //caller visit every tile. Culling a fill to its (empty) dab list would erase it.
    if(p.fill) return null;
    if(p.srcId) return null;   //a World grid op spans the world, same as a fill
    var r = (p.radius || 10) + f;
    for(var d = 0; d < dabs.length; d++){
      var x = dabs[d].worldX, z = dabs[d].worldZ;
      if(x - r < minX) minX = x - r;
      if(x + r > maxX) maxX = x + r;
      if(z - r < minZ) minZ = z - r;
      if(z + r > maxZ) maxZ = z + r;
    }
  }
  return (minX === Infinity) ? null : { minX: minX, minZ: minZ, maxX: maxX, maxZ: maxZ };
}

//Shared dab walk. `write(idx, weight, isErase)` decides the blend policy, which is the only
//thing the two rasterizers disagree about — the geometry must not fork, or a bed and a
//dry-zone painted with the same stroke would cover different ground.
function _alPaintStamp(ops, eraseId, wq, hq, ox, oz, spanX, spanZ, featherCells, write, opts){
  var resolveTip = (opts && typeof opts.resolveTip === 'function') ? opts.resolveTip : null;
  var TOOLS = ALand.runtime.tools;
  for(var o = 0; o < ops.length; o++){
    var op = ops[o];
    var isErase = op.toolId === eraseId;
    var p = op.payload || {};

    //FILL — the bucket. No dabs, because it is not a shape: it covers the whole rect. Filed
    //as an ordinary op so it undoes, replays and ORDERS against the strokes around it (a
    //later erase still cuts a hole in it) instead of being a layer flag that outranks paint.
    if(p.fill){
      var fw = (typeof p.strength === 'number') ? p.strength : 1;
      var n = wq * hq;
      for(var fi = 0; fi < n; fi++) write(fi, fw, isErase);
      continue;
    }

    //GRID — the World workspace's push: a whole-world value grid (payload.srcId) plus the
    //weight it was painted with (payload.weightId), both frozen Float32 assets resolved by the
    //caller (opts.resolveGrid → { delta, w, h, originX?, originZ?, spanX?, spanZ? }). Each
    //cell is SET toward the value by the weight; write's 4th argument carries that weight so
    //each rasterizer applies it in its own idiom. Unresolvable → no-op (never a flood).
    if(p.srcId){
      var resolveGrid = (opts && typeof opts.resolveGrid === 'function') ? opts.resolveGrid : null;
      var gv = resolveGrid ? resolveGrid(p.srcId) : null;
      var gm = (resolveGrid && p.weightId) ? resolveGrid(p.weightId) : null;
      if(!gv || !gv.delta || !gm || !gm.delta) continue;
      for(var gy = 0; gy < hq; gy++){
        var gwz = oz + (gy + 0.5) / hq * spanZ;
        for(var gx = 0; gx < wq; gx++){
          var gwx = ox + (gx + 0.5) / wq * spanX;
          var m = _gridAt(gm, gwx, gwz);
          if(!(m > 0)) continue;
          write(gy * wq + gx, _gridAt(gv, gwx, gwz), false, m > 1 ? 1 : m);
        }
      }
      continue;
    }

    var dabs = p.dabs || [];
    var r = Math.max(0.5, (p.radius || 10) / (spanX / wq));    //radius in mask cells
    var r2 = r * r;
    var inner = Math.max(0, r - featherCells), inner2 = inner * inner;

    //A stroke either carries its OWN brush (hardness / squareness / tip — softness authored
    //per stroke) or predates that and falls back to the caller's feather band. Resolved once
    //per op, and load-bearing for compatibility: rasterU8's callers (water dry zones, navmesh)
    //never write these fields, so they always take the legacy path and their byte-identity
    //guarantee is untouched.
    var hasBrush = (typeof p.hardness === 'number') || (typeof p.squareness === 'number') || !!p.tipId;
    var hardness = (typeof p.hardness === 'number') ? p.hardness : 0;
    var squareness = (typeof p.squareness === 'number') ? p.squareness : 0;
    var amp = (typeof p.strength === 'number') ? p.strength : 1;
    var tip = (p.tipId && resolveTip) ? resolveTip(p.tipId) : null;

    for(var d = 0; d < dabs.length; d++){
      var cx = (dabs[d].worldX - ox) / spanX * wq - 0.5;
      var cy = (dabs[d].worldZ - oz) / spanZ * hq - 0.5;
      var x0 = Math.max(0, Math.round(cx - r)), x1 = Math.min(wq - 1, Math.round(cx + r));
      var y0 = Math.max(0, Math.round(cy - r)), y1 = Math.min(hq - 1, Math.round(cy + r));
      for(var y = y0; y <= y1; y++){
        for(var x = x0; x <= x1; x++){
          var ddx = x - cx, ddy = y - cy, dd = ddx * ddx + ddy * ddy;
          var w;
          if(hasBrush){
            //NO circular pre-clip on this path. The shape IS the brush: a square brush must
            //reach its corners (out to √2·r), which a circular clip would shave right back
            //off — and the 3D cursor ring already morphs round→square, so clipping here would
            //make the ring lie about the footprint. Both weight functions return 0 past their
            //own rim, so the bounding box is the only bound needed.
            //
            //ONE definition of that shape, shared with the cursor ring and every
            //terrain/texture kernel (tools.proceduralWeightN). A bed brush shaping its own
            //falloff would drift from the ring that claims to be showing it.
            w = tip ? tip.weight(ddx, ddy, r)
                    : TOOLS.proceduralWeightN(ddx / r, ddy / r, hardness, squareness);
            w *= amp;
            if(w <= 0) continue;
          } else {
            //LEGACY path: hard circular footprint. rasterU8's byte-identity with the
            //pre-extraction code lives here, so this test and this rounding must not move.
            if(dd > r2) continue;
            w = 1;
            if(featherCells > 0 && dd > inner2){
              //Smoothstep across the feather band — a linear ramp reads as a visible cone edge.
              var t = 1 - (Math.sqrt(dd) - inner) / (r - inner);
              if(t < 0) t = 0; else if(t > 1) t = 1;
              w = t * t * (3 - 2 * t);
            }
          }
          write(y * wq + x, w, isErase);
        }
      }
    }
  }
}
//Bilinear read of a grid asset at a world point (cell centres at (i+0.5)/w of its span —
//the same lattice every grid asset in the editor is written on). Outside the span reads 0.
function _gridAt(a, wx, wz){
  var w = a.w, h = a.h, ox = a.originX || 0, oz = a.originZ || 0;
  var sx = a.spanX || a.worldX || 1, sz = a.spanZ || a.worldZ || 1;
  if(wx < ox || wz < oz || wx > ox + sx || wz > oz + sz) return 0;
  var fx = (wx - ox) / sx * w - 0.5, fz = (wz - oz) / sz * h - 0.5;
  if(fx < 0) fx = 0; else if(fx > w - 1) fx = w - 1;
  if(fz < 0) fz = 0; else if(fz > h - 1) fz = h - 1;
  var x0 = Math.floor(fx), z0 = Math.floor(fz);
  var x1 = x0 < w - 1 ? x0 + 1 : x0, z1 = z0 < h - 1 ? z0 + 1 : z0;
  var tx = fx - x0, tz = fz - z0, g = a.delta;
  return (g[z0 * w + x0] * (1 - tx) + g[z0 * w + x1] * tx) * (1 - tz) +
         (g[z1 * w + x0] * (1 - tx) + g[z1 * w + x1] * tx) * tz;
}
function _stamp(ops, eraseId, wq, hq, ox, oz, spanX, spanZ, featherCells, write, opts){
  return _alPaintStamp(ops, eraseId, wq, hq, ox, oz, spanX, spanZ, featherCells, write, opts);
}
