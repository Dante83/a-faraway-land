//check-fold — TextureCompositor.foldTile, the reference every other fold must reproduce.
//
//What this pins:
//  • the layer stack is UNBOUNDED; the ceiling is how many materials meet at ONE TEXEL
//  • weight accumulates into the MATERIAL, so two layers naming one material sum into one
//    slot instead of wasting two
//  • each texel keeps its SLOTS strongest materials, strongest first (the shader's cheap
//    "are slots 4..7 worth fetching" test depends on that ordering)
//  • unused slots carry the EMPTY sentinel, never material 0
//  • a stack that fits in the old eight global channels produces the old bytes

const C = require('./common.js');
const {ok, near, eqArr, SLOTS, EMPTY} = C;

const ALand = C.loadALand(['src/js/runtime/layers/TextureCompositor.js']);
const foldTile = ALand.runtime.layers.TextureCompositor.foldTile;

//One texel is enough for the selection logic; n>1 only exercises the loop.
const N = 1;
function cov(v){ const a = new Float32Array(N); a.fill(v); return a; }
function layer(materialIdx, coverage, extra){
  return Object.assign({isBase: false, fill: false, coverage: cov(coverage),
                        opacity: 1, mask: null, materialIdx: materialIdx}, extra || {});
}
function slotsOf(f){
  const out = [];
  for(let i = 0; i < 4; i++) out.push([f.idx[i], f.splat[i]]);
  for(let i = 0; i < 4; i++) out.push([f.idx2[i], f.splat2[i]]);
  return out;
}

//--- 1: a single base layer covers everything ---------------------------------
{
  const f = foldTile([layer(3, 1, {isBase: true})], N);
  eqArr([f.idx[0], f.splat[0]], [3, 255], 'base layer: slot 0 = its material at full weight');
  eqArr(Array.from(f.idx).slice(1), [EMPTY, EMPTY, EMPTY], 'base layer: unused slots are EMPTY, not material 0');
  eqArr(Array.from(f.idx2), [EMPTY, EMPTY, EMPTY, EMPTY], 'base layer: upper half all EMPTY');
  eqArr(Array.from(f.splat2), [0, 0, 0, 0], 'base layer: upper half carries no weight');
}

//--- 2: painter's-over, two materials ------------------------------------------
{
  //Bottom fully covers, top covers 25% → top takes 0.25, bottom keeps 0.75.
  const f = foldTile([layer(1, 1, {isBase: true}), layer(4, 0.25)], N);
  const s = slotsOf(f);
  ok(s[0][0] === 1 && s[1][0] === 4, 'over-composite: strongest material first (bottom 0.75 then top 0.25)');
  near(s[0][1], 191, 1.5, 'over-composite: bottom weight ≈ 0.75');
  near(s[1][1], 64, 1.5, 'over-composite: top weight ≈ 0.25');
  near(s[0][1] + s[1][1], 255, 1, 'over-composite: weights sum to 255');
}

//--- 3: two layers naming the SAME material merge into one slot ----------------
{
  const f = foldTile([layer(2, 1, {isBase: true}), layer(2, 0.5), layer(7, 0.25)], N);
  const s = slotsOf(f).filter(p => p[1] > 0);
  ok(s.length === 2, 'same-material layers collapse: 2 occupied slots, not 3 — got ' + s.length);
  const ids = s.map(p => p[0]).sort();
  eqArr(ids, [2, 7], 'same-material layers collapse: materials 2 and 7 present');
  const m2 = s.find(p => p[0] === 2);
  near(m2[1], 191, 1.5, 'same-material layers collapse: material 2 holds BOTH layers\' weight (0.75)');
}

//--- 4: more materials than SLOTS at one texel — strongest kept ----------------
{
  //12 layers, each a distinct material, each taking a decreasing share of what's left.
  //Bottom-to-top; the top layer gets the largest alpha so weights come out well separated.
  const layers = [layer(0, 1, {isBase: true})];
  for(let i = 1; i < 12; i++) layers.push(layer(i, 0.05 * i));
  const f = foldTile(layers, N);
  const s = slotsOf(f);
  const occupied = s.filter(p => p[0] !== EMPTY);
  ok(occupied.length === SLOTS, 'overflow: exactly SLOTS materials survive — got ' + occupied.length);

  //Independently recompute every layer's weight, then check we kept the top SLOTS of them.
  const want = [];
  let remaining = 1;
  for(let k = layers.length - 1; k >= 0; k--){
    const a = layers[k].isBase ? 1 : layers[k].coverage[0];
    const add = remaining * a;
    want.push([layers[k].materialIdx, add]);
    remaining -= add;
    if(remaining <= 0.0001) break;
  }
  want.sort((a, b) => b[1] - a[1]);
  const wantIds = want.slice(0, SLOTS).map(p => p[0]).sort((a, b) => a - b);
  const gotIds = occupied.map(p => p[0]).sort((a, b) => a - b);
  eqArr(gotIds, wantIds, 'overflow: the SLOTS strongest materials are the ones kept');

  //Descending order is load-bearing: terrain.frag decides whether to fetch the upper half
  //with one filtered tap on splat2, which only works if the small weights live up there.
  let descending = true;
  for(let i = 1; i < SLOTS; i++) if(s[i][1] > s[i - 1][1]) descending = false;
  ok(descending, 'overflow: slots are ordered strongest-first');

  const sum = s.reduce((a, p) => a + p[1], 0);
  near(sum, 255, 2, 'overflow: surviving weights renormalized to 255');
}

//--- 5: masks and opacity still gate the layer's alpha -------------------------
{
  const mask = new Float32Array(N); mask.fill(0.5);
  const f = foldTile([layer(1, 1, {isBase: true}), layer(5, 1, {opacity: 0.5, mask: mask})], N);
  const s = slotsOf(f).filter(p => p[1] > 0);
  const m5 = s.find(p => p[0] === 5);
  near(m5[1], 64, 1.5, 'mask x opacity: 1.0 coverage x 0.5 opacity x 0.5 mask = 0.25');
}

//--- 6: a layer with no material takes no weight ------------------------------
{
  const f = foldTile([layer(1, 1, {isBase: true}), layer(null, 1)], N);
  eqArr([f.idx[0], f.splat[0]], [1, 255], 'unassigned layer is transparent: the base still shows through');
  ok(f.idx[1] === EMPTY, 'unassigned layer claims no slot');
}

//--- 7: an out-of-range material id cannot be encoded -------------------------
{
  //255 is the empty sentinel, so it is not a paintable id. TextureCompositor.recompute drops
  //such layers upstream with a warning; foldTile refuses them too rather than writing a
  //weight whose id reads back as "empty".
  const f = foldTile([layer(1, 1, {isBase: true}), layer(255, 1)], N);
  eqArr([f.idx[0], f.splat[0]], [1, 255], 'id 255 rejected: the base still shows through');
  ok(f.idx[1] === EMPTY, 'id 255 rejected: no slot claimed');
}

//--- 8: an empty stack produces no weight at all ------------------------------
{
  const f = foldTile([], N);
  eqArr(Array.from(f.splat), [0, 0, 0, 0], 'empty stack: no weight (shader draws u_fallbackColor)');
  eqArr(Array.from(f.idx), [EMPTY, EMPTY, EMPTY, EMPTY], 'empty stack: all slots EMPTY');
}

//--- 9: legacy parity — a stack that fit the old 8 global channels -------------
{
  //Four distinct materials, none overlapping, is exactly what the old channelMap described.
  //The bytes must land in the same slots with the same weights; only the ids are new.
  const layers = [layer(0, 1, {isBase: true}), layer(1, 0.4), layer(2, 0.3), layer(3, 0.2)];
  const f = foldTile(layers, N);
  const byId = {};
  slotsOf(f).forEach(p => { if(p[1] > 0) byId[p[0]] = p[1]; });

  let remaining = 1;
  const want = {};
  for(let k = layers.length - 1; k >= 0; k--){
    const a = layers[k].isBase ? 1 : layers[k].coverage[0];
    const add = remaining * a;
    want[layers[k].materialIdx] = add;
    remaining -= add;
  }
  Object.keys(want).forEach(function(id){
    near(byId[id], Math.round(want[id] * 255), 1.5,
         'legacy parity: material ' + id + ' keeps its old painter\'s-over weight');
  });
}

C.done('check-fold');
