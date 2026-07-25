//check-remap — deleting a material renumbers the world.
//
//A material index is not an array position any more; it is written into every splat texel
//that paints with it, on disk, at every LOD. So compacting the library out from under those
//bytes silently repaints the world: everything above the deleted index shifts down one, and
//grass becomes dirt becomes rock. This pins the two halves of the fix — the library's
//old→new map, and the tile rewrite that consumes it.

const C = require('./common.js');
const {ok, near, eqArr, EMPTY} = C;

const ALand = C.loadALand(['src/js/runtime/shading/MaterialLibrary.js']);
const ML = ALand.runtime.MaterialLibrary;

function makeLib(names){
  return new ML(names.map(function(n){ return {name: n, albedo: 'a', normal: 'n', orm: 'o'}; }), '');
}

//--- 1: the old → new id map ----------------------------------------------------
{
  const lib = makeLib(['grass', 'dirt', 'rock', 'sand', 'snow']);
  const res = lib.removeMaterial(2);   //drop 'rock'
  ok(!!res, 'removeMaterial returns a mapping');
  eqArr([res.map[0], res.map[1], res.map[3], res.map[4]], [0, 1, 2, 3],
        'ids below the deletion keep their value; ids above shift down one');
  ok(res.map[2] === EMPTY, 'the deleted material maps to EMPTY, not to its neighbour');
  ok(res.map[5] === EMPTY && res.map[254] === EMPTY, 'ids that were never in use map to EMPTY');
  ok(res.map[EMPTY] === EMPTY, 'EMPTY maps to EMPTY (already-unused slots stay unused)');
}

//--- 2: the library compacts consistently ---------------------------------------
{
  const lib = makeLib(['grass', 'dirt', 'rock', 'sand', 'snow']);
  lib.tiling[0] = 1; lib.tiling[1] = 2; lib.tiling[2] = 3; lib.tiling[3] = 4; lib.tiling[4] = 5;
  lib.dispScale[4] = 0.9;
  lib.removeMaterial(2);
  eqArr(lib.materials.map(m => m.name), ['grass', 'dirt', 'sand', 'snow'], 'descriptor list compacts');
  eqArr(Array.from(lib.tiling), [1, 2, 4, 5], 'the parallel tiling array compacts in step');
  //1e-7, not 1e-9: these are Float32Arrays, so 0.9 does not survive as a double.
  near(lib.dispScale[3], 0.9, 1e-7, 'snow keeps ITS displacement scale at its new index');
  ok(lib.getIndex('sand') === 2 && lib.getIndex('snow') === 3, 'name → index is rebuilt');
  ok(lib.getIndex('rock') === undefined, 'the deleted name no longer resolves');
  ok(lib.paramsTex.image.width === 4, 'the shader parameter table shrinks to match');
}

//--- 3: an invalid index is refused, not guessed --------------------------------
{
  const lib = makeLib(['grass', 'dirt']);
  ok(lib.removeMaterial(7) === null, 'out-of-range index is refused');
  ok(lib.removeMaterial(-1) === null, 'negative index is refused');
  ok(lib.materials.length === 2, 'a refused delete changes nothing');
}

//--- 4: remapping an index tile's bytes ------------------------------------------
{
  const lib = makeLib(['grass', 'dirt', 'rock', 'sand', 'snow']);
  const map = lib.removeMaterial(2).map;
  //Two texels: one painted grass+snow, one painted rock (about to vanish) + sand.
  const idx = new Uint8Array([0, 4, EMPTY, EMPTY,   2, 3, EMPTY, EMPTY]);
  ML.remapIndexBytes(idx, map);
  eqArr(Array.from(idx).slice(0, 4), [0, 3, EMPTY, EMPTY],
        'texel 1: grass stays 0, snow renumbers 4 → 3');
  eqArr(Array.from(idx).slice(4, 8), [EMPTY, 2, EMPTY, EMPTY],
        'texel 2: rock becomes EMPTY, sand renumbers 3 → 2');
}

//--- 5: weights renormalize where a slot went empty ------------------------------
{
  //One texel, 50/50 between a survivor and the deleted material. After the delete the
  //survivor must be back at FULL strength — leaving it at 128 would darken that ground
  //(the shader normalizes over surviving slots, so half the surface would go to fallback).
  const w  = new Uint8Array([128, 127, 0, 0]);
  const w2 = new Uint8Array([0, 0, 0, 0]);
  const idx  = new Uint8Array([1, EMPTY, EMPTY, EMPTY]);
  const idx2 = new Uint8Array([EMPTY, EMPTY, EMPTY, EMPTY]);
  ML.renormalizeAfterRemap(w, w2, idx, idx2);
  eqArr(Array.from(w), [255, 0, 0, 0], 'the survivor renormalizes to full weight');
  eqArr(Array.from(w2), [0, 0, 0, 0], 'the empty upper half stays empty');
}

//--- 6: a texel that loses EVERYTHING is left blank, not invented ----------------
{
  const w  = new Uint8Array([200, 55, 0, 0]);
  const w2 = new Uint8Array([0, 0, 0, 0]);
  const idx  = new Uint8Array([EMPTY, EMPTY, EMPTY, EMPTY]);
  const idx2 = new Uint8Array([EMPTY, EMPTY, EMPTY, EMPTY]);
  ML.renormalizeAfterRemap(w, w2, idx, idx2);
  eqArr(Array.from(w), [0, 0, 0, 0],
        'a fully-orphaned texel goes to zero weight (shader draws fallback, not material 0)');
}

//--- 7: an untouched texel is left byte-identical ---------------------------------
{
  //Most of the world does not reference the deleted material at all. Those texels must come
  //back bit-for-bit — a rounding pass over the whole world would be a slow way to smear it.
  const w  = new Uint8Array([153, 102, 0, 0]);
  const w2 = new Uint8Array([0, 0, 0, 0]);
  const before = Array.from(w);
  ML.renormalizeAfterRemap(w, w2, new Uint8Array([1, 2, EMPTY, EMPTY]),
                                  new Uint8Array([EMPTY, EMPTY, EMPTY, EMPTY]));
  eqArr(Array.from(w), before, 'a texel that sums to 255 already is left untouched');
}

//--- 8: end-to-end — delete, remap, renormalize -----------------------------------
{
  const lib = makeLib(['grass', 'dirt', 'rock', 'sand']);
  const map = lib.removeMaterial(1).map;      //drop 'dirt'
  //Texel A: grass 0.6 / dirt 0.4   Texel B: rock 0.5 / sand 0.5
  const w   = new Uint8Array([153, 102, 0, 0,   128, 127, 0, 0]);
  const w2  = new Uint8Array([0, 0, 0, 0,       0, 0, 0, 0]);
  const idx = new Uint8Array([0, 1, EMPTY, EMPTY,   2, 3, EMPTY, EMPTY]);
  const idx2 = new Uint8Array(8); idx2.fill(EMPTY);
  ML.remapIndexBytes(idx, map);
  ML.remapIndexBytes(idx2, map);
  ML.renormalizeAfterRemap(w, w2, idx, idx2);

  eqArr(Array.from(idx).slice(0, 2), [0, EMPTY], 'A: grass survives at 0, dirt is gone');
  near(w[0], 255, 1, 'A: grass takes over the whole texel');
  eqArr(Array.from(idx).slice(4, 6), [1, 2], 'B: rock 2→1 and sand 3→2, both survive');
  near(w[4] + w[5], 255, 1, 'B: an untouched pair still sums to 255');
  //And those new ids still name the right materials.
  ok(lib.materials[idx[4]].name === 'rock', 'B: the remapped id still resolves to rock');
  ok(lib.materials[idx[5]].name === 'sand', 'B: the remapped id still resolves to sand');
}

C.done('check-remap');
