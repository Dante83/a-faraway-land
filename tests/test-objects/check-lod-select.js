//check-lod-select — which LOD level an instance draws at.
//
//THE INVARIANT: an object only ever gets SIMPLER as it recedes, never more complex, and the
//thresholds the inspector shows are the thresholds that actually fire. Break the monotonicity and
//instances flicker between levels while you fly; break the thresholds and the numbers in the UI
//are decoration.
//
//These are the real exported functions the binner calls, not a copy of them — the binning loop
//itself needs a GL context and a terrain, but the policy it applies is this arithmetic.
const C = require('./common.js');
const ALand = C.loadRuntime();
const OI = ALand.runtime.ObjectInstancer;

//Three levels, thresholds descending, matching the library's defaults (45 / 18 / 7 % of the
//viewport height). `protos` non-empty = this level has geometry.
const L3 = [
  { screen: 100, protos: [1] },
  { screen: 45, protos: [1] },
  { screen: 18, protos: [1] },
  { screen: 7, protos: [1] }
];
const K = 1;   //fov factor; 1 keeps the arithmetic readable

//--- 1. coverage falls off as 1/distance -----------------------------------------------------
C.check(C.near(OI.coverage(2, 10, 1), 20), 'a 2 m object at 10 m covers 20% of the viewport height');
C.check(C.near(OI.coverage(2, 20, 1), 10), '…and half that at twice the distance');
C.check(OI.coverage(2, 10, 0.5) < OI.coverage(2, 10, 1), 'a wider field of view shrinks apparent coverage');

let last = Infinity, mono = true;
for(let d = 1; d < 400; d += 3){
  const c = OI.coverage(1.5, d, K);
  if(c > last + 1e-12) mono = false;
  last = c;
}
C.check(mono, 'coverage decreases monotonically with distance');

//--- 2. degenerate inputs fail toward FULL DETAIL ----------------------------------------------
//Both degenerate cases have to answer "big". An asset whose bounds never resolved has no honest
//coverage, and if that read as 0 every such object would draw as its impostor at every distance —
//a flat decal or ground patch would silently become a billboard, with nothing pointing at the
//missing bbox as the cause.
C.check(OI.coverage(0, 50, K) > 1e6, 'a zero-height asset reports huge coverage, not zero and not NaN');
C.check(OI.pickLevel(L3, OI.coverage(0, 50, K)) === 0, '…so an unmeasured asset stays at full detail');
C.check(OI.coverage(2, 0, K) > 1e6, 'zero distance is the near field, not a divide by zero');
C.check(OI.pickLevel(L3, OI.coverage(2, 0, K)) === 0, 'standing inside an object draws it at full detail');

//--- 3. thresholds fire exactly where the UI says ----------------------------------------------
C.check(OI.pickLevel(L3, 100) === 0, 'filling the screen → level 0');
C.check(OI.pickLevel(L3, 46) === 0, 'just above the first threshold → level 0');
C.check(OI.pickLevel(L3, 45) === 1, 'AT the threshold → the coarser level takes over (≤, as labelled)');
C.check(OI.pickLevel(L3, 19) === 1, 'just above the second threshold → level 1');
C.check(OI.pickLevel(L3, 18) === 2, 'at the second threshold → level 2');
C.check(OI.pickLevel(L3, 7.01) === 2, 'just above the third threshold → level 2');
C.check(OI.pickLevel(L3, 7) === 3, 'at the third threshold → the impostor');
C.check(OI.pickLevel(L3, 0.001) === 3, 'a speck on the horizon → the impostor');

//--- 4. the level only ever coarsens as you retreat ---------------------------------------------
let prevLvl = -1, coarsens = true;
for(let d = 0.5; d < 2000; d *= 1.05){
  const lvl = OI.pickLevel(L3, OI.coverage(1.5, d, K));
  if(lvl < prevLvl) coarsens = false;
  prevLvl = lvl;
}
C.check(coarsens, 'walking away never picks a MORE detailed level (no flicker band)');
C.check(prevLvl === 3, '…and the far end really does reach the coarsest level');

//--- 5. a single-level asset always draws itself ------------------------------------------------
const L1 = [{ screen: 100, protos: [1] }];
let alwaysZero = true;
for(let d = 0.1; d < 5000; d *= 1.7){
  if(OI.pickLevel(L1, OI.coverage(1, d, K)) !== 0) alwaysZero = false;
}
C.check(alwaysZero, 'an asset with no attached levels renders its base mesh at every distance');

//--- 6. a level whose geometry failed to load is not a candidate --------------------------------
//A project can reopen with a LOD file missing; the level is still listed in config. Promoting an
//instance into it would draw nothing at all — an object that vanishes at distance.
const HOLE = [
  { screen: 100, protos: [1] },
  { screen: 45, protos: [] },     //file gone
  { screen: 18, protos: [1] }
];
C.check(OI.pickLevel(HOLE, 30) === 0, 'a missing level is skipped rather than drawn empty');
C.check(OI.pickLevel(HOLE, 5) === 0,
        '…and the walk stops there, so nothing jumps past a hole to a level it was never sized for');

//--- 7. thresholds are read from the levels, not hardcoded ---------------------------------------
//The inspector lets each level's switch point be edited, so the policy has to follow the data.
const CUSTOM = [{ screen: 100, protos: [1] }, { screen: 80, protos: [1] }];
C.check(OI.pickLevel(CUSTOM, 85) === 0 && OI.pickLevel(CUSTOM, 80) === 1,
        'an edited threshold is where the switch happens');

C.finish();
