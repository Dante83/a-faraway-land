//check-downsample — deriving a coarse splat texel from its four finer children.
//
//The old derivation was a per-channel box average, which is now meaningless twice over: slot
//2 of one texel and slot 2 of its neighbour are routinely different materials, and averaging
//the INDEX bytes yields an unrelated third material. The replacement merges the 2x2 BY ID.
//
//Two properties matter. It must be ENERGY-CONSERVING, or distant terrain drifts lighter or
//darker than the same ground up close — the exact artifact _sharpenFromChildren exists to
//prevent. And on a uniform region it must be an IDENTITY, or every LOD boundary shows a seam.
//
//mip-generator.splatSlots is the CPU reference for SplatGPU's DOWN_FRAG.

const C = require('./common.js');
const {ok, near, eqArr, SLOTS, EMPTY} = C;

const ALand = C.loadALand(['src/js/core/mip-generator.js']);
const splatSlots = ALand.core.mipGenerator.splatSlots;

const W = 4, H = 4;   //downsamples to 2x2

function blank(w, h){
  const n = w * h;
  const t = {splat: new Uint8Array(n * 4), splat2: new Uint8Array(n * 4),
             idx: new Uint8Array(n * 4), idx2: new Uint8Array(n * 4)};
  t.idx.fill(EMPTY); t.idx2.fill(EMPTY);
  return t;
}
function setTexel(t, w, x, y, pairs){
  const i = y * w + x;
  for(let s = 0; s < SLOTS; s++){
    const o = i * 4 + (s & 3);
    const p = pairs[s] || [EMPTY, 0];
    if(s < 4){ t.idx[o] = p[0]; t.splat[o] = p[1]; }
    else { t.idx2[o] = p[0]; t.splat2[o] = p[1]; }
  }
}
function texel(t, w, x, y){
  const i = y * w + x, out = [];
  for(let c = 0; c < 4; c++) out.push([t.idx[i * 4 + c], t.splat[i * 4 + c]]);
  for(let c = 0; c < 4; c++) out.push([t.idx2[i * 4 + c], t.splat2[i * 4 + c]]);
  return out;
}
function byMat(pairs){
  const m = {};
  pairs.forEach(p => { if(p[1] > 0 && p[0] !== EMPTY) m[p[0]] = (m[p[0]] || 0) + p[1]; });
  return m;
}

//--- 1: a uniform region downsamples to itself ---------------------------------
{
  const src = blank(W, H);
  for(let y = 0; y < H; y++) for(let x = 0; x < W; x++) setTexel(src, W, x, y, [[3, 153], [7, 102]]);
  const dst = splatSlots(src, W, H);
  for(let y = 0; y < 2; y++) for(let x = 0; x < 2; x++){
    const m = byMat(texel(dst, 2, x, y));
    eqArr(Object.keys(m).map(Number).sort((a, b) => a - b), [3, 7],
          'uniform region (' + x + ',' + y + '): same two materials survive');
    near(m[3], 153, 1, 'uniform region (' + x + ',' + y + '): material 3 keeps its weight');
    near(m[7], 102, 1, 'uniform region (' + x + ',' + y + '): material 7 keeps its weight');
  }
}

//--- 2: four children, four different materials — weight conserved --------------
{
  const src = blank(W, H);
  //Top-left 2x2 quad: one material each, all at full weight.
  setTexel(src, W, 0, 0, [[1, 255]]);
  setTexel(src, W, 1, 0, [[2, 255]]);
  setTexel(src, W, 0, 1, [[3, 255]]);
  setTexel(src, W, 1, 1, [[4, 255]]);
  //Fill the rest so the other output texels are well-formed.
  for(let y = 0; y < H; y++) for(let x = 0; x < W; x++){
    if(x < 2 && y < 2) continue;
    setTexel(src, W, x, y, [[9, 255]]);
  }
  const dst = splatSlots(src, W, H);
  const m = byMat(texel(dst, 2, 0, 0));
  eqArr(Object.keys(m).map(Number).sort((a, b) => a - b), [1, 2, 3, 4],
        'four-material quad: all four survive into the coarse texel');
  [1, 2, 3, 4].forEach(function(id){
    near(m[id], 64, 1.5, 'four-material quad: material ' + id + ' gets its quarter share');
  });
  const total = Object.keys(m).reduce((a, k) => a + m[k], 0);
  near(total, 255, 2, 'four-material quad: total weight preserved (nothing dimmed)');
}

//--- 3: a shared material sums instead of spending two slots --------------------
{
  const src = blank(W, H);
  //Three children agree on material 5, one is material 6.
  setTexel(src, W, 0, 0, [[5, 255]]);
  setTexel(src, W, 1, 0, [[5, 255]]);
  setTexel(src, W, 0, 1, [[5, 255]]);
  setTexel(src, W, 1, 1, [[6, 255]]);
  for(let y = 0; y < H; y++) for(let x = 0; x < W; x++){
    if(x < 2 && y < 2) continue;
    setTexel(src, W, x, y, [[5, 255]]);
  }
  const dst = splatSlots(src, W, H);
  const pairs = texel(dst, 2, 0, 0);
  const m = byMat(pairs);
  eqArr(Object.keys(m).map(Number).sort((a, b) => a - b), [5, 6],
        'shared material: two slots occupied, not four');
  near(m[5], 191, 1.5, 'shared material: 5 holds three quarters');
  near(m[6], 64, 1.5, 'shared material: 6 holds one quarter');
  //Strongest-first, same as the fold — the shader relies on it to skip the upper half.
  let descending = true;
  for(let i = 1; i < SLOTS; i++) if(pairs[i][1] > pairs[i - 1][1]) descending = false;
  ok(descending, 'shared material: coarse slots come out strongest-first');
}

//--- 4: more than SLOTS materials in one footprint -------------------------------
{
  const src = blank(W, H);
  let id = 10;
  for(let y = 0; y < 2; y++) for(let x = 0; x < 2; x++){
    setTexel(src, W, x, y, [[id, 100], [id + 1, 90], [id + 2, 65]]);
    id += 3;
  }
  for(let y = 0; y < H; y++) for(let x = 0; x < W; x++){
    if(x < 2 && y < 2) continue;
    setTexel(src, W, x, y, [[1, 255]]);
  }
  const dst = splatSlots(src, W, H);
  const pairs = texel(dst, 2, 0, 0);
  const m = byMat(pairs);
  ok(Object.keys(m).length <= SLOTS,
     'overflow: at most SLOTS materials survive — got ' + Object.keys(m).length);
  const total = pairs.reduce((a, p) => a + p[1], 0);
  near(total, 255, 2, 'overflow: renormalized to 255 after dropping the weakest');
}

//--- 5: empty slots never become material 0 --------------------------------------
{
  const src = blank(W, H);
  for(let y = 0; y < H; y++) for(let x = 0; x < W; x++) setTexel(src, W, x, y, [[2, 255]]);
  const dst = splatSlots(src, W, H);
  const pairs = texel(dst, 2, 0, 0);
  ok(pairs[0][0] === 2 && pairs[0][1] === 255, 'single material: slot 0 is it, at full weight');
  for(let i = 1; i < SLOTS; i++){
    ok(pairs[i][0] === EMPTY && pairs[i][1] === 0,
       'single material: slot ' + i + ' is EMPTY (never material 0 at weight 0)');
  }
}

C.done('check-downsample');
