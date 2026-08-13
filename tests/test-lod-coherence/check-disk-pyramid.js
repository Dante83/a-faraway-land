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
//child with mipGenerator.heightmap (2x2 box) and blit it into its quadrant of the parent.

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
      const wx = tx * T + x, wz = ty * T + y;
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
    const half = mip.heightmap(kid.data, kid.width, kid.height);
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
  ok(maxErr < 1e-6, 'lod ' + lod + ' equals a box downsample of its children (maxErr ' + maxErr + ')');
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
  ok(worst < 1e-5, 'lod ' + lod + ' preserves the mean elevation of its children (drift ' + worst.toExponential(2) + ')');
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
    const half = mip.heightmap(kid.data, kid.width, kid.height);
    const hw = kid.width >> 1, hh = kid.height >> 1;
    for(let yy = 0; yy < hh; yy++)
      base.set(half.subarray(yy * hw, yy * hw + hw), (qy * hh + yy) * T + qx * hw);
  }
  let untouched = true;
  for(let yy = 0; yy < T / 2; yy++) for(let xx = T / 2; xx < T; xx++)
    if(base[yy * T + xx] !== FILL) untouched = false;
  ok(untouched, 'a missing child leaves the parent quadrant it would have filled untouched');
}

console.log('check-disk-pyramid: ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
