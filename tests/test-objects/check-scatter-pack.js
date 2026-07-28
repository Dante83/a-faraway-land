//check-scatter-pack — the Scatter brush's packing.
//
//THE INVARIANT: no two instances land closer than minSpacing, and a brush held over a spot
//SATURATES — it keeps finding room until there is none, then reports none, which is the signal
//that stops the hold-to-fill timer. Both halves matter: without the first you get clumps, and
//without the second the timer never stops and the stroke grows without bound.
//
//The third property is the one this feature was built for: a session seeded with the instances
//already on the ground fills the GAPS instead of stacking a second layer on top.
const C = require('./common.js');
const ALand = C.loadRuntime();
const OS = ALand.runtime.layers.ObjectScatter;

//--- 1. the spacing invariant ---------------------------------------------------------------
const sess = OS.newSession({ minSpacing: 1.0, rng: C.rng(12345) });
for(let i = 0; i < 40; i++) OS.dab(sess, 0, 0, { radius: 8 });

const pts = [];
for(const k in sess.grid) for(const p of sess.grid[k]) pts.push(p);
C.check(pts.length > 20, `a saturating stroke placed a useful number of points (${pts.length})`);

let closest = Infinity;
for(let i = 0; i < pts.length; i++){
  for(let j = i + 1; j < pts.length; j++){
    const dx = pts[i][0] - pts[j][0], dz = pts[i][1] - pts[j][1];
    closest = Math.min(closest, Math.hypot(dx, dz));
  }
}
C.check(closest >= 1.0 - 1e-9, `no pair is closer than minSpacing (closest ${closest.toFixed(4)} m)`);

//--- 2. it saturates -------------------------------------------------------------------------
//Keep dabbing at one spot: the yield must fall to zero and STAY there. An empty dab is what the
//editor reads as "this patch is full", so a kernel that keeps trickling one point out forever
//would leave the fill timer running until the user moved.
let lastYield = -1, hitZero = false;
for(let i = 0; i < 200 && !hitZero; i++){
  lastYield = OS.dab(sess, 0, 0, { radius: 8 }).length;
  if(lastYield === 0) hitZero = true;
}
C.check(hitZero, 'repeated dabs at one spot eventually yield nothing (the patch is full)');
C.check(OS.dab(sess, 0, 0, { radius: 8 }).length === 0, '…and stay at nothing once saturated');

//--- 3. seeding with what is already there ---------------------------------------------------
//This is the difference between "paint fills the gaps" and "paint stacks a second layer".
const packed = [];
for(let x = -8; x <= 8; x += 0.9) for(let z = -8; z <= 8; z += 0.9) packed.push([x, z]);

const seeded = OS.newSession({ minSpacing: 1.0, rng: C.rng(999) });
OS.seed(seeded, packed);
let placed = 0;
for(let i = 0; i < 20; i++) placed += OS.dab(seeded, 0, 0, { radius: 6 }).length;
C.check(placed === 0, 'painting over ground that is already full places nothing');

//A gap in the same field, though, must fill.
const holed = packed.filter(([x, z]) => Math.hypot(x, z) > 3);
const gap = OS.newSession({ minSpacing: 1.0, rng: C.rng(999) });
OS.seed(gap, holed);
let inGap = 0;
const fresh = [];
for(let i = 0; i < 40; i++){
  for(const p of OS.dab(gap, 0, 0, { radius: 6 })){
    fresh.push(p);
    if(Math.hypot(p.x, p.z) <= 3) inGap++;
  }
}
C.check(inGap > 0, `painting over a clearing fills it (${inGap} placed inside the gap)`);

//And it must respect the seeded points while doing so — the whole point of seeding. Only the
//NEWLY placed points are under test here: the seed lattice is denser than minSpacing on purpose
//(a real world's instances were placed under other settings), and the kernel's job is to avoid
//them, not to police them.
let seedViolation = 0;
for(const p of fresh){
  for(const q of holed){
    if(Math.hypot(p.x - q[0], p.z - q[1]) < 1.0 - 1e-9) seedViolation++;
  }
}
C.check(seedViolation === 0, 'gap-filled points still clear the pre-existing instances');

//--- 4. the accept() gate ---------------------------------------------------------------------
//The brush footprint and the layer's procedural mask ride in through accept(); a point it refuses
//must never reach the grid (or the mask would thin density without actually excluding anything).
const halfPlane = OS.newSession({ minSpacing: 0.5, rng: C.rng(7), accept: (x) => x >= 0 });
for(let i = 0; i < 30; i++) OS.dab(halfPlane, 0, 0, { radius: 5 });
let outside = 0;
for(const k in halfPlane.grid) for(const p of halfPlane.grid[k]) if(p[0] < 0) outside++;
C.check(outside === 0, 'points rejected by accept() never enter the grid');

//--- 5. spacing follows the ASSET, not the brush -----------------------------------------------
//The old formula derived spacing from the brush radius, so a wider brush spread the same grass
//further apart. Spacing must depend only on the footprint and the density.
const wide = OS.spacingFor(2.0, 45), narrow = OS.spacingFor(0.5, 45);
C.check(wide > narrow, 'a bigger asset asks for more room');
C.check(OS.spacingFor(1, 0) > OS.spacingFor(1, 100), 'higher density packs tighter');
let mono = true, last = Infinity;
for(let d = 0; d <= 100; d += 5){
  const v = OS.spacingFor(1, d);
  if(v > last + 1e-9) mono = false;
  last = v;
}
C.check(mono, 'spacing falls monotonically as density rises');
C.check(OS.spacingFor(0, 50) > 0, 'an unmeasured asset still gets a usable spacing (no divide by zero)');

//--- 6. the cap holds ---------------------------------------------------------------------------
const capped = OS.newSession({ minSpacing: 0.01, cap: 50, rng: C.rng(3) });
for(let i = 0; i < 50; i++) OS.dab(capped, 0, 0, { radius: 10 });
C.check(capped.count === 50, `the instance cap stops the stroke exactly at its limit (${capped.count})`);

C.finish();
