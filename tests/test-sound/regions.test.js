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
new Function('ALand', fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/tools/PaintRaster.js'), 'utf8'))(ALand);
const PR = ALand.runtime.tools.PaintRaster;

let pass = 0, fail = 0;
function ok(cond, msg){ if(cond){ pass++; } else { fail++; console.error('  ✗ ' + msg); } }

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

//--- 7: CROSS-REPO — a painted region reaches echo and reads back as coverage --------------
//The whole point of the mask artifact, asserted through echo's REAL reader rather than a copy
//of it. If the packing and the parsing ever disagree, beds go silent for no visible reason.
{
  global.Echo = { core: {} };
  const MK = require('/home/david/Documents/webland/echo-engine/src/js/core/masks/CoverageMask.js');
  const WORLD = 4096;
  const ops = [{ toolId: 'bedPaint', payload: { radius: 120, dabs: [dab(1000, 1000)] } }];
  const packed = PR.packRegions([{ maskId: 7, ops, eraseId: 'bedPaintErase', featherM: 40 }],
                                256, WORLD, WORLD);

  ok(!!packed, 'packRegions produces an artifact');
  ok(JSON.stringify(packed.header.planes) === '[7]', 'the header names the region it packed');
  ok(packed.bytes.length === 256 * 256, 'one 256² plane for one region (66kB — see the header note)');
  ok(packed.header.encoding === 'u8' && packed.header.dims[0] === 256, 'header shape matches the contract');

  const set = MK.fromPacked(packed.header, packed.bytes);
  ok(!!set, "echo's REAL fromPacked accepts what a-land packs");
  const at = (x, z) => MK.sampleAt(set, 7, x, z);
  ok(at(1000, 1000) > 0.95, 'deep inside the painted region');
  ok(at(3000, 3000) === 0, 'outside it');
  const edge = at(1100, 1000);
  ok(edge > 0.05 && edge < 0.95, 'and a SOFT edge survives the round trip (got ' + edge.toFixed(2) + ')');
  ok(MK.sampleAt(set, 99, 1000, 1000) === 0, 'an unpainted region id reads 0');

  //Regions with nothing painted are dropped rather than shipping empty planes.
  const sparse = PR.packRegions([
    { maskId: 1, ops, eraseId: 'e', featherM: 10 },
    { maskId: 2, ops: [], eraseId: 'e', featherM: 10 }
  ], 128, WORLD, WORLD);
  ok(JSON.stringify(sparse.header.planes) === '[1]', 'an unpainted bed costs no bytes');
  ok(PR.packRegions([], 128, WORLD, WORLD) === null, 'no regions at all → no artifact');
}

console.log((fail ? '✗ ' : '✓ ') + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
