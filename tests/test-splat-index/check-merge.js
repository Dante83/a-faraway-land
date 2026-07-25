//check-merge — the shader's resolveSplat: 2x2 bilinear and the LOD morph, both merged BY
//MATERIAL ID.
//
//This is the load-bearing claim of the whole format change. Index bytes cannot be filtered
//(the mean of material 3 and material 7 is material 5, an unrelated texture), so the shader
//point-fetches them and reconstructs the interpolation in MATERIAL space instead. Two things
//have to be true for that to be safe:
//
//  1. NO REGRESSION. Where neighbouring texels name the same materials in the same slots —
//     which is the overwhelming majority of any real surface — merging by id must produce
//     bit-comparable results to the hardware bilinear the old shader got for free. If this
//     fails, every existing world changes appearance.
//  2. NO POPPING. The morph toward the parent LOD must still be a continuous crossfade, and
//     must vanish exactly at morphT = 0 (outside the morph band the parent is not even
//     fetched, so any contribution there would be a discontinuity at the band edge).

const C = require('./common.js');
const {ok, near, eqArr, SLOTS, EMPTY, resolveSplat, byMaterial} = C;

//Build a WxH tile whose every texel carries the given (id, weight-byte) pairs.
function uniformTile(w, h, pairs){
  const n = w * h;
  const t = {splat: new Uint8Array(n * 4), splat2: new Uint8Array(n * 4),
             idx: new Uint8Array(n * 4), idx2: new Uint8Array(n * 4)};
  t.idx.fill(EMPTY); t.idx2.fill(EMPTY);
  for(let i = 0; i < n; i++){
    for(let s = 0; s < Math.min(pairs.length, SLOTS); s++){
      const o = i * 4 + (s & 3);
      if(s < 4){ t.idx[o] = pairs[s][0]; t.splat[o] = pairs[s][1]; }
      else { t.idx2[o] = pairs[s][0]; t.splat2[o] = pairs[s][1]; }
    }
  }
  return t;
}
//Overwrite one texel's slots.
function setTexel(t, w, x, y, pairs){
  const i = y * w + x;
  for(let s = 0; s < SLOTS; s++){
    const o = i * 4 + (s & 3);
    const p = pairs[s] || [EMPTY, 0];
    if(s < 4){ t.idx[o] = p[0]; t.splat[o] = p[1]; }
    else { t.idx2[o] = p[0]; t.splat2[o] = p[1]; }
  }
}

const W = 4, H = 4;

//--- 1: agreeing neighbours reduce to plain bilinear ---------------------------
{
  //Every texel: material 2 at 0.6, material 5 at 0.4, in the SAME slots. Sampling anywhere
  //must give back exactly that, because bilinear of a constant field is the constant.
  const t = uniformTile(W, H, [[2, 153], [5, 102]]);
  for(const [u, v] of [[0.5, 0.5], [0.13, 0.87], [0.0, 0.0], [1.0, 1.0], [0.31, 0.62]]){
    const r = resolveSplat([{halves: t, w: W, h: H, u, v, lodW: 1}]);
    const m = byMaterial(r);
    near(m[2], 0.6, 1e-6, 'agreeing neighbours at (' + u + ',' + v + '): material 2 keeps 0.6');
    near(m[5], 0.4, 1e-6, 'agreeing neighbours at (' + u + ',' + v + '): material 5 keeps 0.4');
    ok(Object.keys(m).length === 2, 'agreeing neighbours: no phantom third material');
  }
}

//--- 2: a boundary interpolates in material space, not index space -------------
{
  //Left column pure material 1, right column pure material 9. Halfway between two texels the
  //answer must be 50/50 of ONE and NINE — never material 5, which is what lerping the index
  //bytes would produce.
  const t = uniformTile(W, H, [[1, 255]]);
  for(let y = 0; y < H; y++) for(let x = 2; x < W; x++) setTexel(t, W, x, y, [[9, 255]]);

  //Texel centres sit at (i+0.5)/W, so the midpoint of texels 1 and 2 is u = 2/W.
  const r = resolveSplat([{halves: t, w: W, h: H, u: 2 / W, v: 0.5, lodW: 1}]);
  const m = byMaterial(r);
  eqArr(Object.keys(m).map(Number).sort((a, b) => a - b), [1, 9],
        'boundary: only the two real materials appear (never their averaged index)');
  near(m[1], 0.5, 1e-6, 'boundary: material 1 at half weight');
  near(m[9], 0.5, 1e-6, 'boundary: material 9 at half weight');
}

//--- 3: the merge conserves weight ---------------------------------------------
{
  //Four texels naming four DIFFERENT materials. Whatever the sample point, the merged
  //weights must still sum to 1 — no energy created or lost by the id bookkeeping.
  const t = uniformTile(W, H, [[1, 255]]);
  setTexel(t, W, 1, 1, [[1, 255]]);
  setTexel(t, W, 2, 1, [[2, 255]]);
  setTexel(t, W, 1, 2, [[3, 255]]);
  setTexel(t, W, 2, 2, [[4, 255]]);
  for(const [u, v] of [[0.4, 0.4], [0.5, 0.5], [0.45, 0.55], [0.375, 0.5]]){
    const r = resolveSplat([{halves: t, w: W, h: H, u, v, lodW: 1}]);
    const sum = r.wts.reduce((a, b) => a + b, 0);
    near(sum, 1, 1e-6, 'four-way boundary at (' + u + ',' + v + '): weights sum to 1');
    Object.keys(byMaterial(r)).forEach(function(id){
      ok(+id >= 1 && +id <= 4, 'four-way boundary: material ' + id + ' is one of the four present');
    });
  }
}

//--- 4: more than SLOTS materials in one footprint — strongest kept -------------
{
  //Nine distinct materials meeting at one point is more than a texel can hold. The merge
  //must degrade by dropping the WEAKEST, and must still renormalize to 1 so the surface
  //never goes dim (which is what an un-renormalized drop would look like).
  const t = uniformTile(W, H, [[20, 255]]);
  let id = 20;
  for(let y = 1; y <= 2; y++) for(let x = 1; x <= 2; x++){
    setTexel(t, W, x, y, [[id, 100], [id + 1, 80], [id + 2, 75]]);
    id += 3;
  }
  const r = resolveSplat([{halves: t, w: W, h: H, u: 0.5, v: 0.5, lodW: 1}]);
  const sum = r.wts.reduce((a, b) => a + b, 0);
  near(sum, 1, 1e-6, 'overflow: still normalized to 1 after dropping the weakest');
  const m = byMaterial(r);
  ok(Object.keys(m).length <= SLOTS, 'overflow: at most SLOTS materials survive — got ' + Object.keys(m).length);
}

//--- 5: the LOD morph -----------------------------------------------------------
{
  const own = uniformTile(W, H, [[1, 255]]);
  const par = uniformTile(W, H, [[6, 255]]);
  const at = (mt) => byMaterial(resolveSplat([
    {halves: own, w: W, h: H, u: 0.5, v: 0.5, lodW: 1 - mt},
    {halves: par, w: W, h: H, u: 0.5, v: 0.5, lodW: mt}
  ]));

  //morphT 0: the parent must contribute NOTHING. terrain.frag skips the parent fetch
  //entirely below 0.001, so any contribution here would be a hard seam at the band edge.
  const m0 = at(0);
  eqArr(Object.keys(m0).map(Number), [1], 'morph t=0: only this LOD contributes');
  near(m0[1], 1, 1e-6, 'morph t=0: full weight to this LOD');

  //morphT 1: fully collapsed onto the parent — what a spawning child must render.
  const m1 = at(1);
  eqArr(Object.keys(m1).map(Number), [6], 'morph t=1: fully collapsed onto the parent');

  //And a continuous, monotone crossfade in between.
  let prevOwn = 1, monotone = true;
  for(let mt = 0; mt <= 1.0001; mt += 0.1){
    const m = at(mt);
    const o = m[1] || 0, p = m[6] || 0;
    near(o + p, 1, 1e-6, 'morph t=' + mt.toFixed(1) + ': weights sum to 1');
    if(o > prevOwn + 1e-9) monotone = false;
    prevOwn = o;
  }
  ok(monotone, 'morph: this LOD\'s share falls monotonically as morphT rises (no flicker)');
}

//--- 6: the morph merges by id too ---------------------------------------------
{
  //Parent and child SHARING a material must sum it into one slot, not spend two. Otherwise a
  //fragment in the morph band would run out of slots for no reason and drop real materials.
  const own = uniformTile(W, H, [[3, 128], [4, 127]]);
  const par = uniformTile(W, H, [[3, 128], [8, 127]]);
  const r = resolveSplat([
    {halves: own, w: W, h: H, u: 0.5, v: 0.5, lodW: 0.5},
    {halves: par, w: W, h: H, u: 0.5, v: 0.5, lodW: 0.5}
  ]);
  const m = byMaterial(r);
  eqArr(Object.keys(m).map(Number).sort((a, b) => a - b), [3, 4, 8],
        'morph merge: the shared material occupies ONE slot, not two');
  near(m[3], 0.502, 0.01, 'morph merge: shared material 3 holds both LODs\' weight');
  const occupied = r.ids.filter((v, i) => r.wts[i] > 0).length;
  ok(occupied === 3, 'morph merge: exactly 3 slots occupied — got ' + occupied);
}

//--- 7: an unresolvable material cannot drag the rest toward black ---------------
{
  //A stale/baked splat naming a material that no longer exists: EMPTY slots are dropped
  //BEFORE normalizing, so the surviving material still comes out at full strength. (This is
  //the per-texel equivalent of the old "only assigned channels count" guard.)
  const t = uniformTile(W, H, [[2, 128], [EMPTY, 127]]);
  const r = resolveSplat([{halves: t, w: W, h: H, u: 0.5, v: 0.5, lodW: 1}]);
  const m = byMaterial(r);
  eqArr(Object.keys(m).map(Number), [2], 'dead slot dropped, not blended');
  near(m[2], 1, 1e-6, 'dead slot: the surviving material renormalizes to full strength');
}

C.done('check-merge');
