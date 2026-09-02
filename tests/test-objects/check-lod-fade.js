//check-lod-fade — the screen-door fade that replaces the LOD pop and the draw-distance ring.
//
//THE INVARIANT THAT MATTERS IS COMPLEMENTARITY. A crossfading instance is drawn TWICE, once by
//each level, and the two draws split the pixels between them by a dither threshold. If the split
//is not exact the object either holes (neither level takes a pixel) or double-draws (both do,
//and a cutout leaf darkens). Nothing about that is visible in a screenshot until it is wrong on
//a whole hillside, so it is pinned here as arithmetic.
//
//These are the real exported functions the binner calls, and the dither test below is a literal
//transcription of the GLSL in ObjectMaterial.FADE_FRAGMENT — if that line changes, this fails.
const C = require('./common.js');
const ALand = C.loadRuntime();
const OI = ALand.runtime.ObjectInstancer;
const BAND = OI.LOD_FADE_BAND;

//Four levels with the library's default thresholds. `meshes` non-empty = this level is built.
function levels(){
  return [
    { screen: 100, protos: [1], meshes: [1] },
    { screen: 45,  protos: [1], meshes: [1] },
    { screen: 18,  protos: [1], meshes: [1] },
    { screen: 7,   protos: [1], meshes: [1] }
  ];
}
const L = levels();

//--- 1. the fade only happens near a threshold -------------------------------------------------
C.check(OI.lodFade(L, 0, 90, BAND) === null, 'nowhere near a switch, nothing crossfades');
C.check(OI.lodFade(L, 1, 30, BAND) === null, '…and that holds in the middle of any level');
C.check(OI.lodFade(L, 0, 45 * (1 + BAND) * 1.01, BAND) === null,
        'just outside the band is still a single level');
C.check(OI.lodFade(L, 0, 45 * (1 + BAND) * 0.99, BAND) !== null,
        'just inside it, the pair starts');

//--- 2. the pair is always the two levels either side of the threshold --------------------------
const above = OI.lodFade(L, 0, 46, BAND);          //_pickLevel still says 0
const below = OI.lodFade(L, 1, 44, BAND);          //_pickLevel has flipped to 1
C.check(above && above.fine === 0 && above.coarse === 1, 'approaching the switch, the pair is 0/1');
C.check(below && below.fine === 0 && below.coarse === 1, '…and it is STILL 0/1 just after it');

//--- 3. progress is continuous ACROSS the switch -------------------------------------------------
//The whole point. _pickLevel changes its mind at cov == screen; if the blend weight jumped there,
//the pop would simply have moved to a new place rather than been removed.
const justAbove = OI.lodFade(L, 0, 45 * (1 + 1e-9), BAND);
const justBelow = OI.lodFade(L, 1, 45 * (1 - 1e-9), BAND);
C.check(C.near(justAbove.p, 0.5, 1e-6), 'at the threshold the blend is exactly half');
C.check(C.near(justAbove.p, justBelow.p, 1e-6),
        'and it does not jump as _pickLevel switches — the two sides meet');

//--- 4. it runs the right way, and all the way -----------------------------------------------
let mono = true, prev = -1;
for(let cov = 45 * (1 + BAND); cov > 45 * (1 - BAND); cov -= 0.01){
  const lvl = cov > 45 ? 0 : 1;
  const f = OI.lodFade(L, lvl, cov, BAND);
  if(!f) continue;
  if(f.p < prev - 1e-9) mono = false;
  prev = f.p;
}
C.check(mono, 'blend progress only ever increases toward the coarser level as the object recedes');
C.check(prev > 0.99, '…and reaches the coarse level completely before the band ends');

//--- 5. THE COMPLEMENTARITY. -------------------------------------------------------------------
//A transcription of FADE_FRAGMENT: cut > 0 discards where the dither is BELOW it, cut < 0 where
//the dither is at or above its magnitude. Every pixel must be taken by exactly one of the pair.
function drawn(cut, dither){
  if(cut === 0) return true;                       //nothing to cut — the unbound-attribute default
  return cut > 0 ? !(dither < cut) : !(dither >= -cut);
}
let holes = 0, doubles = 0, samples = 0;
for(let cov = 45 * (1 + BAND); cov > 45 * (1 - BAND); cov -= 0.05){
  const f = OI.lodFade(L, cov > 45 ? 0 : 1, cov, BAND);
  if(!f) continue;
  for(let d = 0; d < 1; d += 0.01){
    const a = drawn(f.p, d), b = drawn(-f.p, d);
    samples++;
    if(!a && !b) holes++;
    if(a && b) doubles++;
  }
}
C.check(samples > 1000, 'the sweep actually covered the band (a vacuous pass is a wrong control)');
C.check(holes === 0, 'no pixel is dropped by BOTH levels — a crossfade never holes');
C.check(doubles === 0, 'no pixel is drawn by both — a crossfade never double-darkens');

//--- 5b. …and the transcription above is actually the shipped GLSL ------------------------------
//A CPU mirror of a shader is only worth what its agreement with the shader is worth. Pin the two
//operators the split depends on, so editing the GLSL without editing `drawn` above fails here
//rather than on a hillside.
const FRAG = ALand.runtime.ObjectMaterial.FADE_FRAGMENT.replace(/\s+/g, ' ');
C.check(FRAG.indexOf('vAlandFadeCut > 0.0 ? alandIGN < vAlandFadeCut : alandIGN >= -vAlandFadeCut') >= 0,
        'the shipped GLSL splits the dither exactly the way `drawn` above says it does');
C.check(FRAG.indexOf('if (vAlandFadeCut != 0.0)') >= 0,
        '…and it short-circuits on cut 0, so an unfaded object pays no dither at all');

//--- 6. a cut of zero draws everything ----------------------------------------------------------
//THE ENCODING IS LOAD-BEARING. An instanced attribute nobody binds reads as 0, so 0 has to mean
//"draw it all" — with a "keep" encoding the same default would discard every fragment of any mesh
//that missed the attribute, and the object would simply be gone.
let allDrawn = true;
for(let d = 0; d < 1; d += 0.01) if(!drawn(0, d)) allDrawn = false;
C.check(allDrawn, 'cut 0 — the default of an unbound attribute — draws the whole object');

//--- 7. a level with no geometry is not a crossfade partner ------------------------------------
const gap = levels();
gap[1].meshes = [];
C.check(OI.lodFade(gap, 0, 46, BAND) === null,
        'a level that failed to load is never blended INTO (it would dissolve into nothing)');

console.log('\nall checks passed');
