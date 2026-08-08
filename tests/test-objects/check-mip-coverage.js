//check-mip-coverage — keeping an alpha mask alive down the mip chain.
//
//THE BUG THIS PINS: a bush drew its branches but not its leaves, and turning the camera made the
//leaves pop back in. A leaf card is a quad wearing a mostly-empty texture; averaging that texture
//down a mip level averages its ALPHA, so a block that was 30% leaf becomes one texel at alpha 0.3
//and `alphaTest = 0.5` throws the whole card away. The mip level is picked from the UV
//derivatives, which depend on the ANGLE you view the surface at — hence "they pop as I rotate",
//with the solid-textured branches never affected.
//
//The cure is to rescale each level's alpha until the same FRACTION OF TEXELS survives the cut as
//at level 0. Everything under test here is that arithmetic, which is pure and therefore pinnable
//from Node — the canvas I/O around it (prepareCutoutTexture) is not, and is not tested here.
const C = require('./common.js');
const ALand = C.loadRuntime();
const OM = ALand.runtime.ObjectMaterial;

//An RGBA image whose alpha comes from fn(x, y) in 0..255. RGB is a flat mid-grey unless given.
function img(w, h, fn, rgb){
  const d = new Uint8ClampedArray(w * h * 4);
  for(let y = 0; y < h; y++){
    for(let x = 0; x < w; x++){
      const o = (y * w + x) * 4;
      const c = rgb ? rgb(x, y) : [128, 128, 128];
      d[o] = c[0]; d[o + 1] = c[1]; d[o + 2] = c[2];
      d[o + 3] = fn(x, y);
    }
  }
  return d;
}

const CUT = 128;   //alphaTest 0.5, in 0..255

//--- 1. coverage, the quantity being conserved ---------------------------------------------------
{
  const solid = img(8, 8, () => 255);
  const empty = img(8, 8, () => 0);
  const half  = img(8, 8, (x) => x < 4 ? 255 : 0);
  C.check(OM.alphaCoverage(solid, CUT) === 1, 'a fully opaque image covers everything');
  C.check(OM.alphaCoverage(empty, CUT) === 0, 'a fully transparent image covers nothing');
  C.check(C.near(OM.alphaCoverage(half, CUT), 0.5), 'a half-and-half mask covers half');
  //The `scale` argument is what the search below turns; it must genuinely move the answer.
  const faint = img(8, 8, () => 100);           //just under the cut
  C.check(OM.alphaCoverage(faint, CUT, 1) === 0, 'alpha just under the cut covers nothing…');
  C.check(OM.alphaCoverage(faint, CUT, 2) === 1, '…and doubling it covers everything');
}

//--- 2. the search finds a scale that restores coverage ------------------------------------------
{
  //A level that has faded to a uniform 0.25 alpha, which the cut would erase completely.
  const faded = img(16, 16, () => 64);
  const k = OM.coverageScale(faded, CUT, 1.0);
  C.check(C.near(OM.alphaCoverage(faded, CUT, k), 1.0, 0.02),
    'the search restores full coverage on a level that had none left (scale ' + k.toFixed(2) + ')');

  //A gradient — the realistic case, where only part of the level should come back.
  const grad = img(32, 32, (x) => Math.round(x / 31 * 255));
  const k2 = OM.coverageScale(grad, CUT, 0.75);
  C.check(C.near(OM.alphaCoverage(grad, CUT, k2), 0.75, 0.03),
    'and it hits an intermediate target, not just "all" or "nothing"');

  //A target already met must not be inflated — the mask has to THIN OUT honestly as it shrinks,
  //not be pumped up into a solid blob.
  const opaque = img(8, 8, () => 255);
  C.check(OM.coverageScale(opaque, CUT, 1.0) <= 1.01,
    'an already-covering level is not scaled up further');
  C.check(OM.coverageScale(img(8, 8, () => 0), CUT, 0) === 1,
    'a level 0 that covered nothing asks for no correction at all (no divide by zero)');
}

//--- 3. THE INVARIANT: coverage survives the whole chain ------------------------------------------
//This is the test the bug would have failed. Without the rescale the sparse mask below loses
//coverage at every level and is gone within three; with it, every level draws about as much as
//the original did.
{
  //A sparse foliage mask: a 64² card about a fifth opaque, made of scattered soft-edged blades.
  //Two properties of the fixture are load-bearing and both come from real leaf atlases:
  //
  //  · it is IRREGULAR. A strictly periodic mask filters down to a UNIFORM level, where coverage
  //    is all-or-nothing by construction and no rescale can land part-way.
  //  · its edges are ANTIALIASED, so alpha takes a continuous range of values. A hard 1-pixel
  //    binary mask filters to a handful of discrete alpha levels, and the correction can then
  //    only jump between them — it would overshoot here for reasons that have nothing to do
  //    with the code under test.
  const W = 64;
  const rnd = C.rng(20260802);
  const blades = (function(){
    const centres = [];
    for(let i = 0; i < 110; i++) centres.push([rnd() * W, rnd() * W]);
    return img(W, W, (x, y) => {
      let a = 0;
      for(let i = 0; i < centres.length; i++){
        const dx = x - centres[i][0], dy = y - centres[i][1];
        const v = 1 - Math.sqrt(dx * dx + dy * dy) / 2.2;
        if(v > a) a = v;
      }
      return Math.round(Math.max(0, Math.min(1, a * 1.6)) * 255);
    });
  })();
  const target = OM.alphaCoverage(blades, CUT);
  C.check(target > 0.15 && target < 0.25, 'the fixture is a sparse mask (' +
    Math.round(target * 100) + '% covered)');

  const chain = OM.mipChain(blades, W, W, CUT);
  C.check(chain.length === 6, 'the chain runs 64² down to 1×1 (6 levels below the base)');
  C.check(chain[0].width === 32 && chain[0].height === 32, 'level 1 is half size');
  C.check(chain[5].width === 1 && chain[5].height === 1, 'the last level is 1×1');

  //Levels 1–2 are where a bush in the mid-field actually samples, and they are held to the
  //target. Deeper than that a texel covers an 8×8 block of the source and the level goes very
  //nearly UNIFORM — at which point coverage cannot be part-way by construction, only all or
  //nothing, and no amount of rescaling changes that. See the next check for what it must do
  //instead.
  let worst = 0, worstLv = -1;
  for(let i = 0; i < 2; i++){
    const cov = OM.alphaCoverage(chain[i].data, CUT);
    const err = Math.abs(cov - target);
    if(err > worst){ worst = err; worstLv = i + 1; }
  }
  C.check(worst < 0.06, 'THE INVARIANT: the sampled mip levels still cover ~' +
    Math.round(target * 100) + '% (worst drift ' + Math.round(worst * 100) +
    '% at level ' + worstLv + ')');

  //WHICH WAY TO BE WRONG. Once a level is too small to hold the pattern the choice is a smudge
  //or a hole, and it must be the smudge: a distant bush reading as a soft mass is barely
  //noticeable, whereas a distant bush with no leaves is the bug being fixed here.
  let anyEmpty = false;
  for(const lv of chain) if(OM.alphaCoverage(lv.data, CUT) === 0) anyEmpty = true;
  C.check(!anyEmpty, 'no level anywhere in the chain erases the mask — a card fades to a ' +
    'smudge, never to a hole');

  //And the correction must not run away. Boosting level 1, then filtering level 2 from the
  //BOOSTED alpha and boosting that too, compounds into a solid blob within a few levels — which
  //is a different way to be wrong, and the reason each level is filtered from unmodified data.
  C.check(OM.alphaCoverage(chain[1].data, CUT) < 0.5,
    'the correction does not compound — level 2 is still mostly gap, not an inflated blob');

  //And the control: this is what the GPU would have produced, and why the leaves vanished.
  let plain = blades, w = W;
  const naive = [];
  while(w > 1){
    const next = new Uint8ClampedArray((w >> 1) * (w >> 1) * 4);
    for(let y = 0; y < (w >> 1); y++){
      for(let x = 0; x < (w >> 1); x++){
        const o = (y * (w >> 1) + x) * 4;
        const a = (plain[((y * 2) * w + x * 2) * 4 + 3] + plain[((y * 2) * w + x * 2 + 1) * 4 + 3] +
                   plain[((y * 2 + 1) * w + x * 2) * 4 + 3] + plain[((y * 2 + 1) * w + x * 2 + 1) * 4 + 3]) / 4;
        next[o + 3] = a;
      }
    }
    plain = next; w >>= 1;
    naive.push(OM.alphaCoverage(plain, CUT));
  }
  //Ours holds ~18% at every level; the driver's chain bleeds away at each one until the card is
  //gone. That collapse IS the reported bug — the leaves are discarded wholesale the moment the
  //GPU picks a coarse enough mip, which an oblique viewing angle does on its own.
  C.check(naive[1] < target * 0.5 && naive[3] < 0.01,
    'CONTROL: a plain box filter bleeds the mask away — ' +
    naive.slice(0, 4).map(v => Math.round(v * 100) + '%').join(' → ') +
    ' against a steady ' + Math.round(target * 100) + '% above');
}

//--- 4. an opaque texture is left exactly alone ----------------------------------------------------
//Trunks, bark, masonry: the rescale must be a no-op, or every solid texture in the library gets
//its mip chain rebuilt for nothing and any rounding shows up as a shimmer.
{
  const solid = img(16, 16, () => 255);
  const chain = OM.mipChain(solid, 16, 16, CUT);
  let allOpaque = true;
  for(const lv of chain){
    for(let i = 3; i < lv.data.length; i += 4) if(lv.data[i] !== 255) allOpaque = false;
  }
  C.check(allOpaque, 'an opaque texture stays opaque at every level');
}

//--- 5. RGB is averaged WEIGHTED BY ALPHA ----------------------------------------------------------
//Foliage atlases store black in their transparent texels. A plain average drags every edge texel
//toward black — and then the coverage rescale RAISES those texels above the cut, so the dark
//fringe becomes visible as a halo round every leaf. Weighting by alpha means a texel's colour
//comes only from the parts of it that were actually leaf.
{
  //One green opaque texel beside three black transparent ones.
  const px = new Uint8ClampedArray(2 * 2 * 4);
  px[0] = 0; px[1] = 200; px[2] = 0; px[3] = 255;      //green, opaque
  //the other three stay [0,0,0,0]
  const down = OM.downsampleRGBA(px, 2, 2);
  C.check(down.width === 1 && down.height === 1, 'a 2×2 downsamples to 1×1');
  C.check(down.data[1] === 200,
    'the surviving texel keeps the LEAF colour, not a quarter of it — no dark halo');
  C.check(C.near(down.data[3], 64, 1), '…while its alpha is the honest average (255/4)');

  //Nothing opaque at all: fall back to the plain average rather than dividing by zero.
  const allClear = new Uint8ClampedArray([10, 20, 30, 0, 10, 20, 30, 0, 10, 20, 30, 0, 10, 20, 30, 0]);
  const d2 = OM.downsampleRGBA(allClear, 2, 2);
  C.check(d2.data[0] === 10 && d2.data[1] === 20 && d2.data[3] === 0,
    'an entirely transparent block averages plainly instead of dividing by zero');
}

//--- 6. non-square and odd sizes -------------------------------------------------------------------
//Imported textures are not all 2^n squares, and a chain that stalls or overruns on one would hang
//the import rather than merely look wrong.
{
  const chain = OM.mipChain(img(8, 2, () => 255), 8, 2, CUT);
  C.check(chain.length === 3, 'an 8×2 texture chains 4×1, 2×1, 1×1');
  C.check(chain[0].width === 4 && chain[0].height === 1, '…the short axis clamps at 1 and stays there');
  C.check(chain[2].width === 1 && chain[2].height === 1, '…and it terminates');

  const odd = OM.mipChain(img(5, 3, () => 255), 5, 3, CUT);
  C.check(odd[odd.length - 1].width === 1 && odd[odd.length - 1].height === 1,
    'an odd 5×3 still terminates at 1×1');
}

//--- 7. the asset-level policy the user can set ------------------------------------------------------
//The heuristic reads pixels and pixels can lie in both directions, and BOTH failures delete
//geometry silently. ObjectLibrary.alphaOf is the one definition of the override, consulted by the
//import-time detector and the placement-time one alike — if they disagreed, an object would change
//appearance at the moment you put it down, which is the original bug report.
{
  const A = ALand.runtime.ObjectLibrary.alphaOf;
  C.check(A(null).mode === 'auto', 'no config → auto-detect');
  C.check(A({}).mode === 'auto', 'an empty config → auto-detect');
  C.check(A({ alphaMode: 'cutout' }).mode === 'cutout', 'an explicit mask setting is honoured');
  C.check(A({ alphaMode: 'blend' }).mode === 'blend', 'so is translucency');
  C.check(A({ alphaMode: 'nonsense' }).mode === 'auto', 'a junk value falls back to auto, not to nothing');
  C.check(A({}).alphaTest === 0.5, 'the default cutoff is 0.5');
  C.check(A({ alphaTest: 0.25 }).alphaTest === 0.25, 'a chosen cutoff is honoured');
  C.check(A({ alphaTest: 0 }).alphaTest === 0.5, 'a cutoff of 0 would discard nothing — rejected');
  C.check(A({ alphaTest: 1 }).alphaTest === 0.5, 'a cutoff of 1 would discard everything — rejected');
  C.check(A({ alphaTest: 'x' }).alphaTest === 0.5, 'an unparseable cutoff falls back to the default');
}

//--- 8. THE ALPHA-TO-COVERAGE CHAIN ------------------------------------------------------------------
//THE SECOND BUG, and the mirror image of the first: with `alphaEdge: 'coverage'` — the default —
//trees and grass STILL went thin with distance, even though section 3's invariant held perfectly.
//The reason is that section 3 conserves the wrong quantity for this edge. A2C does not discard;
//three swaps in `a = smoothstep(alphaTest, alphaTest + fwidth(a), a)`, so what reaches the
//framebuffer is the smoothstepped alpha — and a texel the boost parks at `cutoff + ε` scores a
//full 1 for the count section 3 conserves and very nearly 0 for the ink actually drawn.
//Measured on the real grass atlases, the shipped chain held its texel count at every level while
//the ink fell to 64% by mip 4, 42% by mip 5 and ~0 past mip 7 — which is exactly the band a card
//is sampled at from across a field.
{
  //Same fixture as section 3, and for the same two reasons: irregular, and antialiased.
  const W = 64;
  const rnd = C.rng(20260802);
  const blades = (function(){
    const centres = [];
    for(let i = 0; i < 110; i++) centres.push([rnd() * W, rnd() * W]);
    return img(W, W, (x, y) => {
      let a = 0;
      for(let i = 0; i < centres.length; i++){
        const dx = x - centres[i][0], dy = y - centres[i][1];
        const v = 1 - Math.sqrt(dx * dx + dy * dy) / 2.2;
        if(v > a) a = v;
      }
      return Math.round(Math.max(0, Math.min(1, a * 1.6)) * 255);
    });
  })();
  const ink = (d, w, h) => OM.alphaCoverageAA(d, OM.alphaEdgeSamples(d, w, h), CUT, 1);
  const binTarget = OM.alphaCoverage(blades, CUT);
  const inkTarget = ink(blades, W, W);

  //The two measures agree where there is no fringe to disagree about: a hard-edged mask draws
  //exactly the texels that survive the cut. They only part company on blurred alpha, which is
  //what a mip level is.
  const hard = img(16, 16, (x) => x < 8 ? 255 : 0);
  C.check(C.near(ink(hard, 16, 16), OM.alphaCoverage(hard, CUT), 0.08),
    'on a hard-edged mask the A2C measure agrees with the plain count — they differ only on ' +
    'blurred alpha');
  C.check(inkTarget > 0 && inkTarget < binTarget,
    'and on the soft fixture the ink is already below the count at level 0 (' +
    Math.round(inkTarget * 100) + '% vs ' + Math.round(binTarget * 100) + '%)');

  //THE HARD PATH IS UNTOUCHED. This is the safety net under everything else here: an asset set to
  //'hard' — and every non-foliage texture in the library, which never reaches this code with an
  //edge at all — must come out byte-for-byte as before.
  const omitted = OM.mipChain(blades, W, W, CUT);
  const asHard  = OM.mipChain(blades, W, W, CUT, 'hard');
  let identical = omitted.length === asHard.length;
  for(let i = 0; identical && i < omitted.length; i++){
    if(omitted[i].data.length !== asHard[i].data.length){ identical = false; break; }
    for(let j = 0; j < omitted[i].data.length; j++){
      if(omitted[i].data[j] !== asHard[i].data[j]){ identical = false; break; }
    }
  }
  C.check(identical, "'hard' is byte-identical to omitting the argument — the shipped chain is " +
    'not disturbed by any of this');

  const chain = OM.mipChain(blades, W, W, CUT, 'coverage');
  C.check(chain.length === omitted.length, 'the coverage chain runs to the same depth');

  //THE INVARIANT, and the one this section exists for. Levels 1–2 for the same reason section 3
  //stops there: below 16² a texel covers an 8×8 block of the source, the level goes very nearly
  //uniform, and no rescale can land part-way.
  let worstInk = 1, worstLv = -1;
  for(let i = 0; i < 2; i++){
    const frac = ink(chain[i].data, chain[i].width, chain[i].height) / inkTarget;
    if(frac < worstInk){ worstInk = frac; worstLv = i + 1; }
  }
  C.check(worstInk >= 0.9, 'THE INVARIANT: the sampled mip levels still DRAW what level 0 drew ' +
    '(worst ' + Math.round(worstInk * 100) + '% at level ' + worstLv + ')');

  //The control, and the measurement that named the bug: the same levels off the shipped chain.
  const hardInk = [];
  for(let i = 0; i < 2; i++){
    hardInk.push(ink(asHard[i].data, asHard[i].width, asHard[i].height) / inkTarget);
  }
  C.check(hardInk[0] < 0.75 && hardInk[1] < 0.4,
    'CONTROL: conserving the texel COUNT instead lets the ink bleed away — ' +
    hardInk.map(v => Math.round(v * 100) + '%').join(' → ') + ' against ' +
    Math.round(worstInk * 100) + '%+ above. That gap is the thin-at-distance report');

  //THE CAP, the other half of the bargain. Restoring ink means multiplying the fringe up, which
  //fattens the blade as well as darkening it; unbounded, a distant tuft reaches 3× its close-up
  //footprint and reads as a lozenge.
  const ceiling = OM.MAX_SILHOUETTE_INFLATE * binTarget;
  let overCap = [];
  for(let i = 0; i < chain.length; i++){
    const lv = chain[i], cov = OM.alphaCoverage(lv.data, CUT);
    //Against the HARD chain's own coverage, not against the ceiling alone: on a 2×2 or a 1×1,
    //coverage is quantised so coarsely that the only option under the ceiling can be zero, and
    //the floor rule deliberately lets the cap lose there rather than punch a hole. Nothing the
    //coverage chain does may be thinner OR fatter than what shipped at such a level.
    const hardCov = OM.alphaCoverage(asHard[i].data, CUT);
    if(cov > ceiling && cov > hardCov) overCap.push('L' + (i + 1));
  }
  C.check(overCap.length === 0, 'the silhouette never grows past ' + OM.MAX_SILHOUETTE_INFLATE +
    '× level 0 — except where the hard chain already did' +
    (overCap.length ? ' (broken at ' + overCap.join(', ') + ')' : ''));

  //THE FLOOR. "A card fades to a smudge, never to a hole" is section 3's rule and the cap must
  //not be allowed to overturn it.
  let thinner = [];
  for(let i = 0; i < chain.length; i++){
    if(OM.alphaCoverage(chain[i].data, CUT) < OM.alphaCoverage(asHard[i].data, CUT) - 1e-9){
      thinner.push('L' + (i + 1));
    }
  }
  C.check(thinner.length === 0, 'and no level is ever THINNER than the hard chain — the cap ' +
    'yields to the no-holes rule, so this can only add ink, never remove it' +
    (thinner.length ? ' (broken at ' + thinner.join(', ') + ')' : ''));

  //The floor holds on the EARLY-OUT path too, which is the one a dense atlas and every solid
  //texture take. An ink target already met returns immediately, and if it returned a flat 1 there
  //a level whose ink was fine while its texel count had thinned would come back thinner than the
  //shipped chain. Provoked with a target the level trivially meets against a count it does not.
  {
    const faded = img(16, 16, () => 100);          //just under the cut, as a filtered level is
    const e = OM.alphaEdgeSamples(faded, 16, 16);
    const kFloor = OM.coverageScaleAA(faded, e, CUT, 1e-6, 1.0, OM.MAX_SILHOUETTE_INFLATE);
    C.check(C.near(kFloor, OM.coverageScale(faded, CUT, 1.0), 0.01),
      'an ink target that is already met still returns the hard cut\'s scale, not 1 (' +
      kFloor.toFixed(2) + ')');
  }

  //Solid textures are still left alone. Bark and masonry go through the identical code path.
  const solid = img(16, 16, () => 255);
  const solidChain = OM.mipChain(solid, 16, 16, CUT, 'coverage');
  let allOpaque = true;
  for(const lv of solidChain){
    for(let i = 3; i < lv.data.length; i += 4) if(lv.data[i] !== 255) allOpaque = false;
  }
  C.check(allOpaque, 'an opaque texture is untouched by the coverage chain too');
  C.check(OM.coverageScaleAA(solid, OM.alphaEdgeSamples(solid, 16, 16), CUT,
                             ink(solid, 16, 16), 1, OM.MAX_SILHOUETTE_INFLATE) === 1,
    '…and asks for a scale of exactly 1, never below (only ever thicken)');

  //THE CACHED-NEIGHBOUR SHORTCUT. The search evaluates ~20 scales against ONE pass of
  //alphaEdgeSamples rather than re-gathering neighbours each time, which is only legitimate if it
  //gives the same answer as measuring the boosted level directly. It is exact — the neighbours
  //are scaled and CLAMPED alongside the texel, so saturation flattens the width the way it really
  //does. Caching `fwidth` as a single pre-scaled difference instead drifts 0.05 by k=4.
  const lvl1 = OM.downsampleRGBA(blades, W, W);
  const cached = OM.alphaEdgeSamples(lvl1.data, lvl1.width, lvl1.height);
  let worstDrift = 0;
  for(const k of [1.5, 2.5, 4, 8]){
    const boosted = new Uint8ClampedArray(lvl1.data);
    for(let i = 3; i < boosted.length; i += 4) boosted[i] = boosted[i] * k;
    const direct = ink(boosted, lvl1.width, lvl1.height);
    const fast = OM.alphaCoverageAA(lvl1.data, cached, CUT, k);
    worstDrift = Math.max(worstDrift, Math.abs(direct - fast));
  }
  C.check(worstDrift < 0.005, 'the cached neighbours answer what a direct remeasure of the ' +
    'boosted level would (worst drift ' + worstDrift.toFixed(4) + ')');

  //AND THE SAMPLED SEARCH. Above SEARCH_SAMPLE_BUDGET texels the search stops visiting all of
  //them, because a pass of this evaluator costs eight times a pass of the plain count. What it is
  //estimating is a MEAN, so this is sampling error and nothing else, falling off as 1/√samples:
  //on the real 2048² grass atlas (250k samples of a 1M-texel level) the sampled scale lands within
  //0.25% of the exhaustive one. Forced here by dropping the budget instead of building a texture
  //big enough to trip it — a couple of thousand samples is the fewest that still behaves like the
  //shipped case, and the fixture is run against a target it does not already meet so that the
  //search actually has to bisect rather than early-out at 1.
  const budget = OM.SEARCH_SAMPLE_BUDGET;
  const edges0 = OM.alphaEdgeSamples(blades, W, W);
  const stretched = inkTarget * 1.35;
  try {
    const exhaustive = OM.coverageScaleAA(blades, edges0, CUT, stretched, binTarget,
                                          OM.MAX_SILHOUETTE_INFLATE);
    OM.SEARCH_SAMPLE_BUDGET = 2048;   //4096 texels in the fixture → a stride of 3
    const sampled = OM.coverageScaleAA(blades, edges0, CUT, stretched, binTarget,
                                       OM.MAX_SILHOUETTE_INFLATE);
    C.check(exhaustive > 1.05, 'the sampling check is measuring a search that really ran (k ' +
      exhaustive.toFixed(3) + ')');
    C.check(Math.abs(sampled - exhaustive) / exhaustive < 0.02,
      'a sampled search finds the same scale as an exhaustive one (' + sampled.toFixed(3) +
      ' vs ' + exhaustive.toFixed(3) + ')');
  } finally {
    OM.SEARCH_SAMPLE_BUDGET = budget;
  }
}

C.finish();
