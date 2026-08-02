//check-instance-cull — deciding that a placed instance is not worth drawing.
//
//THE INVARIANT WITH TEETH: an object just off the edge of the screen must STILL BE DRAWN, because
//it may be casting a shadow into the picture. Placed objects are the sun's shadow casters and the
//camera pass and the cascade pass share one `count`, so a cull that is merely correct for the
//camera is wrong for the shadows — trees at the left edge would drop their shadows off the ground
//as you panned. The frustum is therefore widened per asset by that asset's own shadow reach, and
//everything below is about that padding behaving.
//
//The second invariant is plain monotonicity. A cull that could ever REMOVE an object when given a
//bigger safety margin, or a bigger object, is a cull that will eventually blink something out of
//a scene for no reason anyone can reproduce.
const C = require('./common.js');
const ALand = C.loadRuntime();
const OI = ALand.runtime.ObjectInstancer;
const vis = OI.instanceVisible;

//A frustum looking down −Z from the origin: six inward-pointing planes forming a box
//x∈[−10,10], y∈[−10,10], z∈[−100,0]. A box rather than a real perspective frustum on purpose —
//the arithmetic under test is "signed distance against six planes", and a box makes every
//expected answer something a reader can check in their head.
const P = new Float32Array([
  1, 0, 0, 10,    //left:   x + 10 >= 0
  -1, 0, 0, 10,   //right:  10 − x >= 0
  0, 1, 0, 10,    //bottom
  0, -1, 0, 10,   //top
  0, 0, -1, 0,    //near:   −z >= 0        (in front of the camera)
  0, 0, 1, 100    //far:    z + 100 >= 0
]);
const CAM = [0, 0, 0];
function v(x, y, z, r, pad, maxD2){
  return vis(P, x, y, z, r || 0, pad || 0, maxD2 || 0, CAM[0], CAM[1], CAM[2]);
}

//--- 1. the plain cases ---------------------------------------------------------------------
C.check(v(0, 0, -50, 1) === true, 'an instance in the middle of the view is drawn');
C.check(v(0, 0, -50, 1, 0, 0) === true, '…with no padding needed');
C.check(v(40, 0, -50, 1) === false, 'an instance well off to the side is culled');
C.check(v(0, 0, 50, 1) === false, 'an instance behind the camera is culled');
C.check(v(0, 0, -500, 1) === false, 'an instance beyond the far plane is culled');

//A sphere is not a point: something whose centre is outside but whose body reaches in must stay.
C.check(v(10.5, 0, -50, 0) === false, 'a point just outside the left edge is culled');
C.check(v(10.5, 0, -50, 2) === true, '…but a fat object straddling that edge still draws');

//--- 2. THE SHADOW PAD — the invariant that matters -------------------------------------------
//An instance 5 m outside the frustum. Without padding it is culled; with a pad wider than the
//gap it is kept, because at a low sun its shadow lands inside the view.
C.check(v(15, 0, -50, 0, 0) === false, 'no pad: an object 5 m off-screen is culled');
C.check(v(15, 0, -50, 0, 6) === true,
  'THE INVARIANT: an off-screen caster within its own shadow reach is still drawn, so its shadow does not vanish from the view');
C.check(v(15, 0, -50, 0, 4) === false, '…and beyond that reach it really is irrelevant');

//Grass vs a tree, which is the whole reason the pad is per asset and not a constant. The pad
//scales with the caster, so the small things — the ones there are a hundred thousand of — cull
//tightly, and the big rare things cull loosely.
const grassPad = OI.shadowPad({ spanY: 0.3, _maxScale: 1 });
const treePad = OI.shadowPad({ spanY: 20, _maxScale: 1 });
C.check(grassPad < 2, 'a 30 cm grass tuft pads by about a metre — culling stays tight where the counts are');
C.check(treePad > 30, 'a 20 m tree pads far enough that its shadow survives being off-screen');
C.check(OI.shadowPad({ spanY: 500, _maxScale: 10 }) <= 60,
  'and a huge asset is clamped, so one oversized prop cannot disable culling for the whole world');
C.check(OI.shadowPad({ spanY: 2, _maxScale: 4 }) > OI.shadowPad({ spanY: 2, _maxScale: 1 }),
  'a scaled-up instance widens the pad — the tallest copy is what has to keep casting');
C.check(OI.shadowPad({ spanY: 0, _maxScale: 1 }) === 0, 'a flat asset (a decal) needs no pad');

//--- 3. distance ------------------------------------------------------------------------------
//Past the farthest cascade a caster contributes to nothing at all, shadow included, so the
//distance test overrides the frustum rather than deferring to it.
C.check(v(0, 0, -50, 1, 0, 100 * 100) === true, 'inside the draw distance, the frustum decides');
C.check(v(0, 0, -50, 1, 1e6, 10 * 10) === false,
  'beyond the draw distance an instance is dropped no matter how generous the pad');

//--- 4. monotonicity — no surprise disappearances -----------------------------------------------
//These two loops are the guard against a sign error making the cull non-monotone, which is the
//failure mode that reads as "objects flicker for no reason" and is near-impossible to bisect.
let padMono = true, radMono = true;
for(let x = 0; x <= 40; x += 0.5){
  for(let pad = 0; pad < 30; pad += 1.5){
    if(v(x, 0, -50, 0, pad) && !v(x, 0, -50, 0, pad + 1.5)) padMono = false;
    if(v(x, 0, -50, 1, pad) && !v(x, 0, -50, 2, pad)) radMono = false;
  }
}
C.check(padMono, 'increasing the pad never culls something that was being drawn');
C.check(radMono, 'increasing the radius never culls something that was being drawn');

//--- 5. degenerate inputs fail toward DRAWING ---------------------------------------------------
//Same policy as _coverage: when we do not know, draw it. A wrongly drawn object costs a few
//triangles; a wrongly culled one is a missing tree the user cannot explain.
C.check(vis(null, 1e6, 1e6, 1e6, 0, 0, 0, 0, 0, 0) === true,
  'with no frustum yet (before the first tick) everything is drawn');

C.finish();
