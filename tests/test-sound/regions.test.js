//PaintRaster — the shared rasterizer behind every painted region in the editor.
//
//Water dry zones, navmesh walk/block/sink and (now) ambient sound beds all stamp the same
//dab ops into a grid. The hard-edged Uint8 path was lifted verbatim out of layer-bridge, so
//the load-bearing test here is BYTE-IDENTITY: if it drifts, water and navmesh break silently
//and nothing else would notice.
//
//Run: node tests/test-sound/regions.test.js   (exit 0 = all pass)

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');

const ALand = {};
//BrushEngine FIRST: PaintRaster's per-stroke brush path calls tools.proceduralWeightN, the
//one definition of the brush footprint (shared with the 3D cursor ring). Legacy ops never
//reach it, which is why water/navmesh can still load PaintRaster alone.
new Function('ALand', fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/tools/BrushEngine.js'), 'utf8'))(ALand);
new Function('ALand', fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/tools/PaintRaster.js'), 'utf8'))(ALand);
const PR = ALand.runtime.tools.PaintRaster;

let pass = 0, fail = 0;
function ok(cond, msg){ if(cond){ pass++; } else { fail++; console.error('  ✗ ' + msg); } }
function eq(a, b, msg){ ok(a === b, msg + ' (got ' + JSON.stringify(a) + ', want ' + JSON.stringify(b) + ')'); }

//The ORIGINAL implementation, copied verbatim from layer-bridge.js before extraction. This
//is the reference the shared module must still match exactly.
function referenceRaster(ops, eraseId, wq, hq, ox, oz, spanX, spanZ){
  if(!ops.length) return null;
  var mask = new Uint8Array(wq * hq);
  for(var o = 0; o < ops.length; o++){
    var op = ops[o];
    var v = op.toolId === eraseId ? 0 : 1;
    var p = op.payload || {};
    var dabs = p.dabs || [];
    var r = Math.max(0.5, (p.radius || 10) / (spanX / wq));
    var r2 = r * r;
    for(var d = 0; d < dabs.length; d++){
      var cx = (dabs[d].worldX - ox) / spanX * wq - 0.5, cy = (dabs[d].worldZ - oz) / spanZ * hq - 0.5;
      var x0 = Math.max(0, Math.round(cx - r)), x1 = Math.min(wq - 1, Math.round(cx + r));
      var y0 = Math.max(0, Math.round(cy - r)), y1 = Math.min(hq - 1, Math.round(cy + r));
      for(var y = y0; y <= y1; y++){
        for(var x = x0; x <= x1; x++){
          var ddx = x - cx, ddy = y - cy;
          if(ddx * ddx + ddy * ddy <= r2) mask[y * wq + x] = v;
        }
      }
    }
  }
  return mask;
}

const N = 64, SPAN = 256;
const dab = (x, z) => ({ worldX: x, worldZ: z });
const strokeA = { toolId: 'paint', payload: { radius: 20, dabs: [dab(80, 80), dab(100, 90), dab(120, 100)] } };
const strokeB = { toolId: 'paint', payload: { radius: 35, dabs: [dab(180, 180)] } };
const eraseA  = { toolId: 'paintErase', payload: { radius: 15, dabs: [dab(100, 90)] } };

//--- 1: BYTE-IDENTITY with the pre-extraction implementation -----------------------------
{
  const cases = [
    [strokeA],
    [strokeA, strokeB],
    [strokeA, eraseA],
    [strokeA, strokeB, eraseA],
    [{ toolId: 'paint', payload: { dabs: [dab(0, 0)] } }],             //default radius
    [{ toolId: 'paint', payload: { radius: 1, dabs: [dab(128, 128)] } }] //sub-cell radius
  ];
  let allSame = true;
  for(const ops of cases){
    const a = referenceRaster(ops, 'paintErase', N, N, 0, 0, SPAN, SPAN);
    const b = PR.rasterU8(ops, 'paintErase', N, N, 0, 0, SPAN, SPAN);
    if(a.length !== b.length){ allSame = false; break; }
    for(let i = 0; i < a.length; i++) if(a[i] !== b[i]){ allSame = false; break; }
    if(!allSame) break;
  }
  ok(allSame, 'rasterU8 is BYTE-IDENTICAL to the pre-extraction code (water + navmesh depend on it)');
  ok(PR.rasterU8([], 'x', N, N, 0, 0, SPAN, SPAN) === null, 'no ops → null, as before');
  ok(PR.rasterU8(null, 'x', N, N, 0, 0, SPAN, SPAN) === null, 'null ops → null');
}

//--- 2: erase still cuts a hole (the overwrite semantic water relies on) ------------------
{
  const painted = PR.rasterU8([strokeA], 'paintErase', N, N, 0, 0, SPAN, SPAN);
  const erased  = PR.rasterU8([strokeA, eraseA], 'paintErase', N, N, 0, 0, SPAN, SPAN);
  const idx = Math.round(90 / SPAN * N) * N + Math.round(100 / SPAN * N);
  ok(painted[idx] === 1, 'the stroke covers the test point');
  ok(erased[idx] === 0, 'and a later erase removes it — last op wins, no blending');
}

//--- 3: the feathered float path ----------------------------------------------------------
{
  const g = PR.rasterF32([strokeB], 'paintErase', N, N, 0, 0, SPAN, SPAN, 20);
  const at = (x, z) => PR.sampleAt(g, N, N, 0, 0, SPAN, SPAN, x, z);

  ok(at(180, 180) > 0.95, 'feather: full coverage at the dab centre');
  ok(at(300, 300) === 0, 'feather: zero well outside');

  //Monotone falloff from centre to edge — the whole point of a soft edge.
  const ring = [0, 8, 16, 24, 30, 34].map(d => at(180 + d, 180));
  let mono = true;
  for(let i = 1; i < ring.length; i++) if(ring[i] > ring[i - 1] + 1e-6) mono = false;
  ok(mono, 'feather: coverage falls monotonically outward (' + ring.map(v => v.toFixed(2)).join(' → ') + ')');
  ok(ring.some(v => v > 0.05 && v < 0.95), 'feather: there IS a soft band, not a cliff');
}

//--- 4: MAX-blending — a doubled-back stroke reinforces, it does not flicker ---------------
{
  const one = PR.rasterF32([{ toolId: 'p', payload: { radius: 30, dabs: [dab(128, 128)] } }],
                           'e', N, N, 0, 0, SPAN, SPAN, 20);
  const two = PR.rasterF32([{ toolId: 'p', payload: { radius: 30, dabs: [dab(128, 128), dab(140, 128)] } }],
                           'e', N, N, 0, 0, SPAN, SPAN, 20);
  const a1 = PR.sampleAt(one, N, N, 0, 0, SPAN, SPAN, 145, 128);
  const a2 = PR.sampleAt(two, N, N, 0, 0, SPAN, SPAN, 145, 128);
  ok(a2 >= a1, 'a second overlapping dab never REDUCES coverage');
  ok(a2 > a1, '…and here it increases it (the second dab is nearer)');
  //Never exceeds 1 — a bed at 3× gain because the author scrubbed would be a bug.
  let over = false;
  for(let i = 0; i < two.length; i++) if(two[i] > 1.0000001) over = true;
  ok(!over, 'max-blending is a MAX, not a sum — coverage stays within [0,1]');
}

//--- 5: erase beats feather ---------------------------------------------------------------
{
  const g = PR.rasterF32([{ toolId: 'p', payload: { radius: 40, dabs: [dab(128, 128)] } },
                          { toolId: 'e', payload: { radius: 20, dabs: [dab(128, 128)] } }],
                         'e', N, N, 0, 0, SPAN, SPAN, 15);
  ok(PR.sampleAt(g, N, N, 0, 0, SPAN, SPAN, 128, 128) === 0,
     'erase removes outright — "take this away" is not a blend');
}

//--- 6: sampleAt bounds -------------------------------------------------------------------
{
  const g = PR.rasterF32([strokeB], 'e', N, N, 0, 0, SPAN, SPAN, 10);
  ok(PR.sampleAt(g, N, N, 0, 0, SPAN, SPAN, -500, -500) === 0, 'far out of bounds → 0');
  ok(PR.sampleAt(null, N, N, 0, 0, SPAN, SPAN, 128, 128) === 0, 'null grid → 0, not a throw');
}

//--- 6b: GRID ORIENTATION — row is Z, column is X -----------------------------------------
//Everything that DISPLAYS a painted region (the draped viewport overlay, the minimap, the
//layer thumbnails) writes this grid into a canvas row-by-row, so the convention here decides
//which way up those end up. It is pinned because getting it wrong is nearly invisible in code
//review and glaring in the world: the bed overlay shipped mirrored about the world's Z centre
//line, because a THREE.CanvasTexture defaults to flipY:true and re-mirrors v. If this test
//ever flips, `flipY = false` on those textures has to flip with it.
{
  const N = 32, SPAN = 320;
  const one = [{ toolId: 'bedPaint', payload: { radius: 20, dabs: [dab(40, 280)] } }];  //low X, HIGH Z
  const g = PR.rasterF32(one, 'e', N, N, 0, 0, SPAN, SPAN, 0);
  let bestRow = -1, bestCol = -1, best = 0;
  for(let r = 0; r < N; r++) for(let c = 0; c < N; c++){
    if(g[r * N + c] > best){ best = g[r * N + c]; bestRow = r; bestCol = c; }
  }
  ok(best > 0.5, 'the dab rasterized');
  ok(bestRow > N * 0.75, 'high world Z lands in a HIGH row index (row = z), got row ' + bestRow);
  ok(bestCol < N * 0.25, 'low world X lands in a LOW column index (col = x), got col ' + bestCol);
  //And the read-back agrees with the write, so a consumer sampling by world position can't
  //disagree with a consumer walking the grid.
  ok(PR.sampleAt(g, N, N, 0, 0, SPAN, SPAN, 40, 280) > 0.5, 'sampleAt agrees at the same point');
  ok(PR.sampleAt(g, N, N, 0, 0, SPAN, SPAN, 280, 40) === 0, 'and the MIRRORED point is empty');
}

//--- 6c: PER-STROKE BRUSH — softness belongs to the stroke, not the layer ------------------
//Edge softness used to be a LAYER setting, so re-feathering it re-shaped every stroke on that
//layer at once and a hard cave mouth could not coexist with a soft forest fringe. Strokes now
//carry their own hardness/squareness/tip. The load-bearing part is that ops WITHOUT those
//fields must render exactly as before — water dry-zones and navmesh ride the same rasterizer.
{
  const N = 64, SPAN = 640, C = 320;
  const stroke = (extra) => [{ toolId: 'bedPaint', payload: Object.assign({ radius: 120, dabs: [dab(C, C)] }, extra) }];
  const at = (g, x, z) => PR.sampleAt(g, N, N, 0, 0, SPAN, SPAN, x, z);

  //Two strokes, two softnesses, ONE raster — the thing the layer-wide setting made impossible.
  const soft = PR.rasterF32(stroke({ hardness: 0 }), 'e', N, N, 0, 0, SPAN, SPAN, 0);
  const hard = PR.rasterF32(stroke({ hardness: 0.95 }), 'e', N, N, 0, 0, SPAN, SPAN, 0);
  ok(at(soft, C, C) > 0.95 && at(hard, C, C) > 0.95, 'both are solid at the centre');
  const edgeX = C + 90;   //3/4 of the way out
  ok(at(hard, edgeX, C) > at(soft, edgeX, C),
     'a hard brush is still opaque where a soft one has faded (hard ' + at(hard, edgeX, C).toFixed(2) +
     ' vs soft ' + at(soft, edgeX, C).toFixed(2) + ')');
  ok(at(soft, edgeX, C) > 0 && at(soft, edgeX, C) < 1, 'and the soft one is genuinely mid-fade');

  //Neither brush may reach past its own radius — the circular clip runs first in both paths.
  ok(at(hard, C + 130, C) === 0, 'a hard brush stops at its radius');

  //Squareness reaches the corners a circle cannot.
  const round = PR.rasterF32(stroke({ hardness: 0.9, squareness: 0 }), 'e', N, N, 0, 0, SPAN, SPAN, 0);
  const square = PR.rasterF32(stroke({ hardness: 0.9, squareness: 1 }), 'e', N, N, 0, 0, SPAN, SPAN, 0);
  const dgn = 120 * 0.72;   //along the diagonal, inside the square but outside the circle
  ok(at(square, C + dgn, C + dgn) > at(round, C + dgn, C + dgn), 'squareness fills the corners');

  //Strength paints PARTIAL coverage — for a bed that means "quieter here", not "smaller".
  const half = PR.rasterF32(stroke({ hardness: 1, strength: 0.5 }), 'e', N, N, 0, 0, SPAN, SPAN, 0);
  ok(Math.abs(at(half, C, C) - 0.5) < 0.02, 'strength 0.5 → half coverage (got ' + at(half, C, C).toFixed(2) + ')');

  //LEGACY: an op with no brush fields still uses the caller's feather band, unchanged.
  const legacy = PR.rasterF32(stroke({}), 'e', N, N, 0, 0, SPAN, SPAN, 60);
  ok(at(legacy, C, C) > 0.95 && at(legacy, C + 110, C) < 0.6,
     'a brushless op still takes the layer feather path');

  //An imported TIP overrides the procedural shape. PaintRaster is pure, so the tip is injected.
  const flatTip = { weight: () => 0.25 };
  const tipped = PR.rasterF32(stroke({ tipId: 't1' }), 'e', N, N, 0, 0, SPAN, SPAN, 0,
                              { resolveTip: (id) => (id === 't1' ? flatTip : null) });
  ok(Math.abs(at(tipped, C, C) - 0.25) < 0.02, 'the tip decides the weight (got ' + at(tipped, C, C).toFixed(2) + ')');
  //…and with no resolver it degrades to its procedural shape rather than vanishing.
  const noResolver = PR.rasterF32(stroke({ tipId: 't1' }), 'e', N, N, 0, 0, SPAN, SPAN, 0);
  ok(at(noResolver, C, C) > 0.5, 'an unresolvable tip falls back to procedural, never to silence');
}

//--- 6d: FILL (the bucket) ------------------------------------------------------------------
//"Audible everywhere" — a title theme, or a global bed. Filed as an OP rather than a layer
//flag precisely so it orders against the strokes around it.
{
  const N = 32, SPAN = 320;
  const fill = { toolId: 'bedPaint', payload: { fill: true } };
  const g = PR.rasterF32([fill], 'e', N, N, 0, 0, SPAN, SPAN, 0);
  let min = 1; for(let i = 0; i < g.length; i++) if(g[i] < min) min = g[i];
  ok(min === 1, 'a fill covers every texel');

  //A later erase still cuts a hole in it — the whole reason it is an op.
  const holed = PR.rasterF32([fill, { toolId: 'e', payload: { radius: 60, dabs: [dab(160, 160)], hardness: 1 } }],
                             'e', N, N, 0, 0, SPAN, SPAN, 0);
  ok(PR.sampleAt(holed, N, N, 0, 0, SPAN, SPAN, 160, 160) === 0, 'an erase after a fill cuts through');
  ok(PR.sampleAt(holed, N, N, 0, 0, SPAN, SPAN, 20, 20) === 1, '…and leaves the rest covered');

  //Order matters the other way too: a fill AFTER an erase wins.
  const refilled = PR.rasterF32([{ toolId: 'e', payload: { radius: 60, dabs: [dab(160, 160)] } }, fill],
                                'e', N, N, 0, 0, SPAN, SPAN, 0);
  ok(PR.sampleAt(refilled, N, N, 0, 0, SPAN, SPAN, 160, 160) === 1, 'a fill after an erase covers it again');

  //Partial fill = a quieter bed everywhere.
  const halfFill = PR.rasterF32([{ toolId: 'bedPaint', payload: { fill: true, strength: 0.4 } }],
                                'e', N, N, 0, 0, SPAN, SPAN, 0);
  ok(Math.abs(halfFill[0] - 0.4) < 0.01, 'fill honours strength');

  //And through the tiler: a filled world is almost all FULL tiles, which cost no bytes.
  const packed = PR.packRegionTiles([{ maskId: 1, ops: [fill], eraseId: 'e', featherM: 0 }],
                                    { worldX: 1024, worldZ: 1024 });
  const L = packed.header.layers[0];
  eq(L.full.length, 16, 'every tile of a 1024 m world classifies FULL');
  eq(packed.tiles.length, 0, '…so a world-covering bed ships ZERO tile bytes');
}

//--- 7: CROSS-REPO — a painted region reaches echo and reads back as coverage --------------
//The whole point of the mask artifact, asserted through echo's REAL reader rather than a copy
//of it. If the packing and the parsing ever disagree, beds go silent for no visible reason.
{
  global.Echo = { core: {} };
  const MK = require('/home/david/Documents/webland/echo-engine/src/js/core/masks/CoverageMask.js');
  const WORLD = 4096;
  const ops = [{ toolId: 'bedPaint', payload: { radius: 120, dabs: [dab(1000, 1000)] } }];
  const packed = PR.packRegionTiles([{ maskId: 7, ops, eraseId: 'bedPaintErase', featherM: 40 }],
                                    { worldX: WORLD, worldZ: WORLD });

  ok(!!packed, 'packRegionTiles produces an artifact');
  ok(packed.header.layers.length === 1 && packed.header.layers[0].maskId === 7,
     'the header names the region it packed');
  ok(packed.header.encoding === 'png-u8' && packed.header.dims[0] === 258,
     'header shape matches the contract (256 m at 1 texel/m + a 1-texel apron)');
  ok(packed.header.texelsPerMetre === 1,
     'resolution is METRIC, not a fraction of world size');

  //RESOLUTION IS THE POINT. The old whole-world 256² plane made one texel worldSize/256 —
  //16 m here, 32 m on an 8192 m world — so a bed could never follow a riverbank.
  ok(WORLD / 256 === 16 && 1 / packed.header.texelsPerMetre === 1,
     'a texel is 1 m where the old plane would have made it 16 m');

  //Only the region's BOUNDARY costs bytes: its interior is a `full` flag, its exterior absent.
  const L0 = packed.header.layers[0];
  ok(packed.tiles.length === L0.partial.length, 'exactly the partial tiles are written');
  ok(L0.partial.length + L0.full.length < (WORLD / 256) * (WORLD / 256),
     'most of the world costs nothing at all');

  const set = MK.fromTiles(packed.header, packed.tiles);
  ok(!!set, "echo's REAL reader accepts what a-land packs");
  const at = (x, z) => MK.sampleAt(set, 7, x, z);
  ok(at(1000, 1000) > 0.95, 'deep inside the painted region');
  ok(at(3000, 3000) === 0, 'outside it');
  const edge = at(1100, 1000);
  ok(edge > 0.05 && edge < 0.95, 'and a SOFT edge survives the round trip (got ' + edge.toFixed(2) + ')');
  ok(MK.sampleAt(set, 99, 1000, 1000) === 0, 'an unpainted region id reads 0');

  //TILE SEAMS. A dab straddling a tile boundary must read continuously across it — the apron
  //is what makes that true, and without it coverage would depend on which tile loaded.
  {
    const seamOps = [{ toolId: 'bedPaint', payload: { radius: 200, dabs: [dab(1024, 1024)] } }];
    const p2 = PR.packRegionTiles([{ maskId: 1, ops: seamOps, eraseId: 'e', featherM: 40 }],
                                  { worldX: WORLD, worldZ: WORLD });
    const s2 = MK.fromTiles(p2.header, p2.tiles);
    let prev = -1, maxJump = 0;
    for(let x = 1000; x <= 1048; x += 1){
      const v = MK.sampleAt(s2, 1, x, 1024);
      if(prev >= 0) maxJump = Math.max(maxJump, Math.abs(v - prev));
      prev = v;
    }
    //x = 1024 is exactly a tile boundary (1024 / 256 = 4).
    ok(maxJump < 0.05, 'no step at the tile seam (max ' + maxJump.toFixed(4) + ')');
  }

  //A saturated tile classifies `full` and ships NO bytes.
  {
    const wide = [{ toolId: 'bedPaint', payload: { radius: 1200, dabs: [dab(2048, 2048)] } }];
    const p3 = PR.packRegionTiles([{ maskId: 2, ops: wide, eraseId: 'e', featherM: 4 }],
                                  { worldX: WORLD, worldZ: WORLD });
    const L = p3.header.layers[0];
    ok(L.full.length > 0, 'the middle of a big region is a flag, not pixels');
    ok(p3.tiles.every(t => L.full.indexOf(t.idx) < 0), 'and no full tile is written');
    const s3 = MK.fromTiles(p3.header, p3.tiles);
    ok(MK.sampleAt(s3, 2, 2048, 2048) === 1, 'a full tile samples 1 with nothing resident');
  }

  //Regions with nothing painted are dropped rather than shipping empty tiles.
  const sparse = PR.packRegionTiles([
    { maskId: 1, ops, eraseId: 'e', featherM: 10 },
    { maskId: 2, ops: [], eraseId: 'e', featherM: 10 }
  ], { worldX: WORLD, worldZ: WORLD });
  ok(sparse.header.layers.length === 1 && sparse.header.layers[0].maskId === 1,
     'an unpainted bed costs no bytes');
  ok(PR.packRegionTiles([], { worldX: WORLD, worldZ: WORLD }) === null, 'no regions at all → no artifact');

  //Layer OPACITY multiplies coverage — the free win that falls out of beds being layers.
  const faded = PR.packRegionTiles([{ maskId: 7, ops, eraseId: 'e', featherM: 40, opacity: 0.5 }],
                                   { worldX: WORLD, worldZ: WORLD });
  const fset = MK.fromTiles(faded.header, faded.tiles);
  const full = MK.sampleAt(set, 7, 1000, 1000), half = MK.sampleAt(fset, 7, 1000, 1000);
  ok(Math.abs(half - full * 0.5) < 0.02, 'opacity 0.5 halves coverage (got ' + half.toFixed(2) + ')');
  ok(PR.packRegionTiles([{ maskId: 7, ops, eraseId: 'e', featherM: 40, opacity: 0 }],
                        { worldX: WORLD, worldZ: WORLD }) === null, 'a hidden layer ships nothing');
}

//--- World-workspace grid ops: a value grid SET by its painted weight ----------------------
//payload.srcId / weightId resolve through opts.resolveGrid. Fill, then set the left half to 0:
//the left half empties (a set can lower coverage without being an erase), the right half
//keeps the fill, and an unresolvable grid is a no-op rather than a flood.
{
  const W = 1000, N = 50;
  const grids = {
    v: { delta: new Float32Array(4).fill(0), w: 2, h: 2, worldX: W, worldZ: W },
    m: { delta: new Float32Array([1, 0, 1, 0]), w: 2, h: 2, worldX: W, worldZ: W },
  };
  const opts = { resolveGrid: (id) => grids[id] || null };
  const ops = [{ toolId: 'p', payload: { fill: true } }, { toolId: 'p', payload: { srcId: 'v', weightId: 'm' } }];
  const g = PR.rasterF32(ops, 'e', N, N, 0, 0, W, W, 0, opts);
  ok(g[25 * N + 2] < 0.01, 'grid set empties where its weight is 1 (got ' + g[25 * N + 2].toFixed(3) + ')');
  ok(g[25 * N + 47] > 0.99, 'grid set leaves the fill where its weight is 0');
  const u = PR.rasterU8(ops, 'e', N, N, 0, 0, W, W, opts);
  ok(u[25 * N + 2] === 0 && u[25 * N + 47] === 1, 'rasterU8 applies the same set, hard-edged');
  const orphan = PR.rasterF32([ops[0], { toolId: 'p', payload: { srcId: 'nope', weightId: 'm' } }], 'e', N, N, 0, 0, W, W, 0, opts);
  ok(orphan[25 * N + 2] > 0.99, 'an unresolvable grid op is a no-op');
}

//--- 9: a linked MASK limits a bed ---------------------------------------------------------
//"Mask limits paint": the mask multiplies the painted coverage, and a bed with no paint but a
//mask plays wherever the mask is white. The packer takes the gate as a `weight(ox, oz, spanX,
//spanZ, w, h)` callback sampled at rasterF32's own cell centres, so these pin the tiler's half.
{
  //Gate: the west half of a 1024 m world (x < 512) white, the east half black.
  const westHalf = (ox, oz, sx, sz, w, h) => {
    const g = new Float32Array(w * h);
    for(let j = 0; j < h; j++) for(let i = 0; i < w; i++) g[j * w + i] = (ox + (i + 0.5) / w * sx) < 512 ? 1 : 0;
    return g;
  };
  const opts = { worldX: 1024, worldZ: 1024 };
  const fill = { toolId: 'bedPaint', payload: { fill: true } };
  const tileIds = (L) => L.full.concat(L.partial).sort((a, b) => a - b);
  const westTiles = [0, 1, 4, 5, 8, 9, 12, 13];          //4×4 grid of 256 m tiles, x index 0..1

  //Mask only: no paint, the region IS the mask.
  const maskOnly = PR.packRegionTiles([{ maskId: 3, ops: [], eraseId: 'e', featherM: 0, weight: westHalf, fillEmpty: true }], opts);
  ok(!!maskOnly, 'a bed with no paint but a linked mask still ships a region');
  eq(JSON.stringify(tileIds(maskOnly.header.layers[0])), JSON.stringify(westTiles), 'mask-only coverage is exactly the mask');
  //…and without the mask, no paint means nothing at all (unchanged behaviour).
  eq(PR.packRegionTiles([{ maskId: 3, ops: [], eraseId: 'e', featherM: 0 }], opts), null, 'no paint and no mask ships nothing');

  //Paint × mask: a world fill gated by the west-half mask covers only the west.
  const gated = PR.packRegionTiles([{ maskId: 4, ops: [fill], eraseId: 'e', featherM: 0, weight: westHalf }], opts);
  eq(JSON.stringify(tileIds(gated.header.layers[0])), JSON.stringify(westTiles), 'the mask multiplies the painted coverage');

  //A dab entirely in the black half is silenced by the mask.
  const eastDab = [{ toolId: 'bedPaint', payload: { radius: 40, dabs: [dab(800, 500)] } }];
  eq(PR.packRegionTiles([{ maskId: 5, ops: eastDab, eraseId: 'e', featherM: 0, weight: westHalf }], opts), null,
     'paint where the mask is black plays nowhere');

  //Partial gate values scale the shipped bytes (amount < 1 / a soft mask).
  const half = () => (ox, oz, sx, sz, w, h) => new Float32Array(w * h).fill(0.5);
  const soft = PR.packRegionTiles([{ maskId: 6, ops: [fill], eraseId: 'e', featherM: 0, weight: half() }], opts);
  ok(soft.tiles.length === 16 && Math.abs(soft.tiles[0].pixels[300] - 127) <= 1, 'a half-strength gate halves the coverage bytes');
}

console.log((fail ? '✗ ' : '✓ ') + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
