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

C.finish();
