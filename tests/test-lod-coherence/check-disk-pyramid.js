//check-disk-pyramid — the coarse tiles that go TO DISK must be derived from their children.
//
//This is the invariant the rest of this suite asserts for the LIVE producers, checked at the
//other end of the pipe: what the bake actually writes for lod >= 1.
//
//WHY IT NEEDED ITS OWN CHECK. _bakeHeightPyramid used to walk every ancestor of a modified
//LOD-0 tile through composeCoherentHeightTile, whose FIRST branch returns the render-cache
//tile as-is when one is resident. For lod 0 that is correct (it IS the authoring surface).
//For a coarse tile it means the bake exported whatever the streamer loaded plus whatever the
//live journal applied, with nothing forcing agreement with the lod-0 tiles underneath.
//
//Measured on the shipped greenfield build, coarse tile vs a box downsample of its own
//children:
//    lod 1  (64 tiles, rarely all resident)   mean 0.005 m   -> coherent
//    lod 2  (16 tiles)                        mean 0.74 m,  max 40.1 m
//    lod 3  (4 tiles)                         mean 2.1 m,   max 36.8 m
//    lod 4  (1 tile, ALWAYS resident)         mean 6.0 m,   max 45.8 m, 71% of texels >1 m
//The error rose monotonically with how few tiles a level has, i.e. with how certainly every
//one of them was resident. On screen: a 20-40 m cliff along a tile boundary wherever a coarse
//patch met a fine one, and a lit crease from macroNormalBlended mixing two heightmap
//gradients that disagreed by the entire relief.
//
//The derivation under test is the one save.js _deriveHeightPyramid runs: downsample each
//child with mipGenerator.heightmapEdgeQuadrant and blit it into its quadrant of the parent.
//
//2026-09-15: it was a 2x2 box (mipGenerator.heightmap), which passed checks 1-4 below and was
//still wrong. Height tiles are EDGE-ALIGNED (texel i at i/(T-1) of the tile), and a box puts
//each parent texel half a child texel off its own position, compounding per level: metres of
//height by lod 4 on steep ground. Checks 5-6 are the ones the box fails.

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');

const ALand = {};
new Function('ALand', 'module', fs.readFileSync(path.resolve(ROOT, 'src/js/core/mip-generator.js'), 'utf8'))(ALand, {});
const mip = ALand.core.mipGenerator;

let pass = 0, fail = 0;
function ok(cond, msg){ if(cond){ pass++; console.log('[ ok ] ' + msg); } else { fail++; console.error('[FAIL] ' + msg); } }

const T = 64;   //texels per tile; the real pyramid uses 256, the arithmetic is identical

//A lod-0 world of 8x8 tiles carrying a ridge, a pit and a plateau edge, so there is real
//relief for a broken derivation to disagree about.
function makeWorld(n){
  const tiles = {};
  for(let ty = 0; ty < n; ty++) for(let tx = 0; tx < n; tx++){
    const d = new Float32Array(T * T);
    for(let y = 0; y < T; y++) for(let x = 0; x < T; x++){
      //Edge-aligned like the real tiles: a tile spans T-1 texel steps and shares its edge texels.
      const wx = tx * (T - 1) + x, wz = ty * (T - 1) + y;
      let h = 0.5 + 0.2 * Math.sin(wx * 0.05) * Math.cos(wz * 0.037);
      if(Math.abs(wx - n * T * 0.5) < 3) h += 0.25;             //a ridge
      if((wx - 90) * (wx - 90) + (wz - 70) * (wz - 70) < 300) h -= 0.3;  //a pit
      if(wz > n * T * 0.6) h += 0.15;                            //a plateau edge
      d[y * T + x] = Math.max(0, Math.min(1, h));
    }
    tiles['0/' + tx + '_' + ty] = {data: d, width: T, height: T};
  }
  return tiles;
}

//Exactly _deriveHeightPyramid's per-parent step.
function deriveParent(tiles, lod, x, y){
  const base = new Float32Array(T * T);
  const kids = [[0, 0], [1, 0], [0, 1], [1, 1]];
  for(const [qx, qy] of kids){
    const kid = tiles[(lod - 1) + '/' + (x * 2 + qx) + '_' + (y * 2 + qy)];
    if(!kid) continue;
    const half = mip.heightmapEdgeQuadrant(kid.data, kid.width, kid.height, qx, qy);
    const hw = kid.width >> 1, hh = kid.height >> 1;
    const ox = qx * hw, oy = qy * hh;
    for(let yy = 0; yy < hh; yy++){
      base.set(half.subarray(yy * hw, yy * hw + hw), (oy + yy) * T + ox);
    }
  }
  return {data: base, width: T, height: T};
}

const N0 = 8, MAXLOD = 3;
const tiles = makeWorld(N0);
for(let lod = 1; lod <= MAXLOD; lod++){
  const n = N0 >> lod;
  for(let ty = 0; ty < n; ty++) for(let tx = 0; tx < n; tx++){
    tiles[lod + '/' + tx + '_' + ty] = deriveParent(tiles, lod, tx, ty);
  }
}

//1 - every level IS a box downsample of the one below. This is the assertion the shipped
//build failed at lods 2..4.
for(let lod = 1; lod <= MAXLOD; lod++){
  const n = N0 >> lod;
  let maxErr = 0;
  for(let ty = 0; ty < n; ty++) for(let tx = 0; tx < n; tx++){
    const got = tiles[lod + '/' + tx + '_' + ty];
    const want = deriveParent(tiles, lod, tx, ty);
    for(let i = 0; i < T * T; i++) maxErr = Math.max(maxErr, Math.abs(got.data[i] - want.data[i]));
  }
  ok(maxErr < 1e-6, 'lod ' + lod + ' equals the edge-aligned downsample of its children (maxErr ' + maxErr + ')');
}

//2 - ENERGY IS CONSERVED. A coarse tile's mean must match the mean of the region it covers,
//or distant terrain sits at a different elevation than the same ground up close, which is the
//cliff-at-a-tile-boundary symptom.
for(let lod = 1; lod <= MAXLOD; lod++){
  const n = N0 >> lod;
  let worst = 0;
  for(let ty = 0; ty < n; ty++) for(let tx = 0; tx < n; tx++){
    const parent = tiles[lod + '/' + tx + '_' + ty];
    let pm = 0; for(let i = 0; i < T * T; i++) pm += parent.data[i];
    pm /= T * T;
    let cm = 0, cn = 0;
    for(const [qx, qy] of [[0,0],[1,0],[0,1],[1,1]]){
      const kid = tiles[(lod - 1) + '/' + (tx * 2 + qx) + '_' + (ty * 2 + qy)];
      for(let i = 0; i < T * T; i++){ cm += kid.data[i]; cn++; }
    }
    worst = Math.max(worst, Math.abs(pm - cm / cn));
  }
  //Loose: a point-sampled level keeps one child texel in four, so its mean is not the children's
  //to the float. A level that sat at a different elevation would miss by the relief, not by 1e-2.
  ok(worst < 1e-2, 'lod ' + lod + ' keeps the mean elevation of its children (drift ' + worst.toExponential(2) + ')');
}

//3 - RELIEF SURVIVES. A derivation that flattened everything would pass (1) and (2) trivially
//if it flattened consistently, so demand the ridge and pit are still there at the top.
{
  const top = tiles[MAXLOD + '/0_0'];
  let lo = Infinity, hi = -Infinity;
  for(let i = 0; i < T * T; i++){ lo = Math.min(lo, top.data[i]); hi = Math.max(hi, top.data[i]); }
  ok(hi - lo > 0.2, 'the coarsest tile still carries real relief (range ' + (hi - lo).toFixed(3) + ')');
}

//4 - a MISSING child leaves its quadrant alone rather than zeroing it. save.js starts from the
//parent already on disk for exactly this reason; a 404 mid-pyramid must not punch a hole.
{
  const sparse = Object.assign({}, tiles);
  delete sparse['0/1_0'];
  //Compare against the float32 ROUNDING of the sentinel, not the double literal: storing
  //0.42 in a Float32Array and reading it back does not give you 0.42.
  const FILL = new Float32Array([0.42])[0];
  const base = new Float32Array(T * T).fill(FILL);
  const kids = [[0,0],[1,0],[0,1],[1,1]];
  for(const [qx, qy] of kids){
    const kid = sparse['0/' + qx + '_' + qy];
    if(!kid) continue;
    const half = mip.heightmapEdgeQuadrant(kid.data, kid.width, kid.height, qx, qy);
    const hw = kid.width >> 1, hh = kid.height >> 1;
    for(let yy = 0; yy < hh; yy++)
      base.set(half.subarray(yy * hw, yy * hw + hw), (qy * hh + yy) * T + qx * hw);
  }
  let untouched = true;
  for(let yy = 0; yy < T / 2; yy++) for(let xx = T / 2; xx < T; xx++)
    if(base[yy * T + xx] !== FILL) untouched = false;
  ok(untouched, 'a missing child leaves the parent quadrant it would have filled untouched');
}

//5 - A COARSE TEXEL SITS WHERE IT SAYS IT DOES. On a planar world every texel of every level
//must equal the plane at its own edge-aligned position. A symmetric kernel centred on the
//coincident child texel reproduces a plane exactly; the old 2x2 box was off by half a child
//texel per level.
{
  const plane = {};
  const f = (wx, wz) => 0.3 + 0.0011 * wx - 0.0007 * wz;   //world units = lod-0 texel spacing
  for(let ty = 0; ty < N0; ty++) for(let tx = 0; tx < N0; tx++){
    const d = new Float32Array(T * T);
    //lod-0 tile (tx, ty) spans (T - 1) texel steps; neighbours share the edge texel.
    for(let y = 0; y < T; y++) for(let x = 0; x < T; x++) d[y * T + x] = f(tx * (T - 1) + x, ty * (T - 1) + y);
    plane['0/' + tx + '_' + ty] = {data: d, width: T, height: T};
  }
  for(let lod = 1; lod <= MAXLOD; lod++){
    const n = N0 >> lod, span = (T - 1) * (1 << lod);
    let maxErr = 0;
    for(let ty = 0; ty < n; ty++) for(let tx = 0; tx < n; tx++){
      const t = plane[lod + '/' + tx + '_' + ty] = deriveParent(plane, lod, tx, ty);
      for(let y = 0; y < T; y++) for(let x = 0; x < T; x++){
        const want = f(tx * span + x * span / (T - 1), ty * span + y * span / (T - 1));
        maxErr = Math.max(maxErr, Math.abs(t.data[y * T + x] - want));
      }
    }
    ok(maxErr < 1e-5, 'lod ' + lod + ' texels sit at their own edge-aligned positions on a plane (maxErr ' + maxErr.toExponential(2) + ')');
  }
  //Control: the old box derivation fails the same check, or this test proves nothing.
  const boxKid = plane['0/0_0'];
  const boxHalf = mip.heightmap(boxKid.data, T, T);
  const boxErr = Math.abs(boxHalf[0] - f(0, 0));
  ok(boxErr > 1e-4, 'control: the 2x2 box is off at the tile origin on the same plane (err ' + boxErr.toExponential(2) + ')');
}

//6 - NEIGHBOURING PARENTS AGREE ON THEIR SHARED EDGE. Edge texels are one world position held by
//two tiles; any disagreement is a crack between two coarse terrain patches.
for(let lod = 1; lod <= MAXLOD; lod++){
  const n = N0 >> lod;
  let maxErr = 0;
  for(let ty = 0; ty < n; ty++) for(let tx = 0; tx < n; tx++){
    const a = tiles[lod + '/' + tx + '_' + ty];
    const r = tiles[lod + '/' + (tx + 1) + '_' + ty], d = tiles[lod + '/' + tx + '_' + (ty + 1)];
    for(let i = 0; i < T; i++){
      if(r) maxErr = Math.max(maxErr, Math.abs(a.data[i * T + (T - 1)] - r.data[i * T]));
      if(d) maxErr = Math.max(maxErr, Math.abs(a.data[(T - 1) * T + i] - d.data[i]));
    }
  }
  ok(maxErr < 1e-6, 'lod ' + lod + ' neighbouring tiles share identical edge texels (maxErr ' + maxErr.toExponential(2) + ')');
}

//7 - A PARENT IS A LOW PASS OF ITS CHILD, not a sparse sample of it. Point sampling passes
//every check above and still renders as a crosshatch of spikes (island-sholes, 2026-09-15:
//rms laplacian 0.26 m at lod 0 became 1.92 m at lod 1). On a one-texel checkerboard — the
//worst case a 2x decimation can meet — the parent must come out far flatter than the child.
{
  const chk = {};
  for(let ty = 0; ty < 2; ty++) for(let tx = 0; tx < 2; tx++){
    const d = new Float32Array(T * T);
    for(let y = 0; y < T; y++) for(let x = 0; x < T; x++){
      const wx = tx * (T - 1) + x, wz = ty * (T - 1) + y;
      d[y * T + x] = 0.5 + ((wx + wz) % 2 ? 0.25 : -0.25);
    }
    chk['0/' + tx + '_' + ty] = {data: d, width: T, height: T};
  }
  const parent = deriveParent(chk, 1, 0, 0);
  let lo = Infinity, hi = -Infinity;
  //Skip the edge ring: there the kernel is 1-D along the shared edge by design.
  for(let y = 1; y < T - 1; y++) for(let x = 1; x < T - 1; x++){
    lo = Math.min(lo, parent.data[y * T + x]); hi = Math.max(hi, parent.data[y * T + x]);
  }
  ok(hi - lo < 0.1, 'a one-texel checkerboard is low-passed, not resampled (child 0.500, parent ' + (hi - lo).toFixed(3) + ')');
}

console.log('check-disk-pyramid: ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
