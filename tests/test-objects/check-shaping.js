//check-shaping — the ground a placed object disturbs.
//
//THE INVARIANT THAT MATTERS MOST IS IDEMPOTENCE. Shaping is recomputed every time a layer's
//instances change, and it is filed as a height delta over the ground. If it ever measures the
//ground it already raised, every recompute adds another mound on top of the last one and a wood
//grows into a mountain range. The cure is that the caller samples the PRE-shape surface (the
//live composite minus this layer's own stored delta) — the same anti-creep the route carve
//needs — and the last check here is what pins it.
//
//The rest: a mound peaks where the object stands and reaches exactly zero at its rim, overlapping
//mounds MERGE rather than sum, and a pad levels its floor flat.
const C = require('./common.js');
const ALand = C.loadRuntime();
const OS = ALand.runtime.terrain.ObjectShaping;

//Read the rasterized grid at a world point (nearest cell — good enough at 0.25 m spacing).
function at(grid, x, z){
  const px = Math.floor((x - grid.originX) / grid.spanX * grid.w);
  const pz = Math.floor((z - grid.originZ) / grid.spanZ * grid.h);
  if(px < 0 || pz < 0 || px >= grid.w || pz >= grid.h) return 0;
  return grid.delta[pz * grid.w + px];
}

const flat = () => 0;

//--- 1. a mound ------------------------------------------------------------------------------
const mound = OS.rasterize(
  [{ x: 0, z: 0, kind: 'mound', radiusM: 4, heightM: 0.5 }],
  { sampleHeight: flat, gridSpacing: 0.25 });

C.check(!!mound, 'a mound rasterizes to a grid');
C.check(C.near(at(mound, 0, 0), 0.5, 0.02), `peaks at the object's own position (${at(mound, 0, 0).toFixed(3)} m)`);
C.check(at(mound, 3.99, 0) > 0, 'still rising just inside the rim');
C.check(at(mound, 4.5, 0) === 0, 'exactly zero outside the reach — no skirt beyond the radius');
C.check(at(mound, 0, 0) > at(mound, 2, 0) && at(mound, 2, 0) > at(mound, 3.5, 0),
        'falls off monotonically from centre to rim');
//Zero slope at the rim is what stops a visible crease where the mound meets untouched ground.
C.check(Math.abs(at(mound, 3.9, 0) - at(mound, 3.7, 0)) < Math.abs(at(mound, 2.1, 0) - at(mound, 1.9, 0)),
        'the rim flattens out (smoothstep, so it meets the ground without a crease)');

//--- 2. overlapping mounds MERGE, they do not stack -------------------------------------------
//Two saplings a metre apart share one mound. Summing would build a spike twice as tall, which is
//the tell-tale of a scatter-painted wood done wrong.
const pair = OS.rasterize([
  { x: -0.5, z: 0, kind: 'mound', radiusM: 4, heightM: 0.5 },
  { x:  0.5, z: 0, kind: 'mound', radiusM: 4, heightM: 0.5 }
], { sampleHeight: flat, gridSpacing: 0.25 });
let peak = 0;
for(let i = 0; i < pair.delta.length; i++) peak = Math.max(peak, pair.delta[i]);
C.check(peak <= 0.5 + 1e-6, `two overlapping mounds max-combine, never sum (peak ${peak.toFixed(3)} m)`);
C.check(peak > 0.45, '…and the merged mound still reaches nearly full height');

//--- 3. a pad levels ---------------------------------------------------------------------------
//Ground sloping 0.1 m per metre in x. A pad levels to the height under its own centre.
const slope = (x) => x * 0.1;
const pad = OS.rasterize(
  [{ x: 0, z: 0, kind: 'pad', radiusM: 6, heightM: 2, innerM: 3 }],
  { sampleHeight: slope, gridSpacing: 0.25 });

//Inside innerM, ground + delta must be the same height everywhere — that IS "flat". Sample the
//DISC, not its bounding square: innerM is a radius, so the square's corners are already out in
//the falloff band and would read as a sloped floor.
let lo = Infinity, hi = -Infinity;
for(let x = -2.5; x <= 2.5; x += 0.5){
  for(let z = -2.5; z <= 2.5; z += 0.5){
    if(Math.hypot(x, z) > 2.5) continue;
    const finalY = slope(x) + at(pad, x, z);
    lo = Math.min(lo, finalY); hi = Math.max(hi, finalY);
  }
}
//Tolerance is the rasterizer's own cell: at() reads the nearest 0.25 m cell while slope() is
//exact, so a 0.1/m grade contributes up to 0.025 m of sampling error on its own.
C.check(hi - lo < 0.03, `the pad's floor is flat (spread ${(hi - lo).toFixed(4)} m across the 5 m disc)`);
C.check(C.near(lo, slope(0), 0.03), 'and it levels to the ground under the object, not to sea level');
C.check(at(pad, 6.5, 0) === 0, 'the pad leaves the ground beyond its reach untouched');

//A pad on steep ground must not build a mesa — the cut/fill is capped by heightM.
const cliff = (x) => x * 3;
const terrace = OS.rasterize(
  [{ x: 0, z: 0, kind: 'pad', radiusM: 6, heightM: 1, innerM: 3 }],
  { sampleHeight: cliff, gridSpacing: 0.25 });
let worst = 0;
for(let i = 0; i < terrace.delta.length; i++) worst = Math.max(worst, Math.abs(terrace.delta[i]));
C.check(worst <= 1 + 1e-6, `a pad on a cliff cuts a terrace, capped at heightM (max |Δ| ${worst.toFixed(3)} m)`);

//--- 4. nothing to shape --------------------------------------------------------------------
C.check(OS.rasterize([], { sampleHeight: flat }) === null, 'no items → no grid');
C.check(OS.rasterize([{ x: 0, z: 0, kind: 'none', radiusM: 4, heightM: 1 }], { sampleHeight: flat }) === null,
        "a layer of 'none' assets (grass) never touches the terrain");
C.check(OS.rasterize([{ x: 0, z: 0, kind: 'mound', radiusM: 4, heightM: 0 }], { sampleHeight: flat }) === null,
        'a zero-height mound is not an edit');

//--- 5. IDEMPOTENCE — the anti-creep contract -------------------------------------------------
//Recompute against the PRE-shape ground (live surface minus our own stored delta) and the grid
//must come out bit-identical. This is the whole reason the editor keeps a delta-subtracting
//sampler instead of just reading getHeightAt.
const items = [
  { x: -3, z: 1, kind: 'mound', radiusM: 5, heightM: 0.6 },
  { x: 4, z: -2, kind: 'pad', radiusM: 5, heightM: 1.5, innerM: 2 }
];
const first = OS.rasterize(items, { sampleHeight: slope, gridSpacing: 0.25 });
//What the world looks like AFTER the first grid folded in…
const shaped = (x, z) => slope(x) + at(first, x, z);
//…and what the editor's sampler hands back: that surface minus our own delta = the original.
const preShape = (x, z) => shaped(x, z) - at(first, x, z);
const second = OS.rasterize(items, { sampleHeight: preShape, gridSpacing: 0.25 });

C.check(second.w === first.w && second.h === first.h, 'a recompute produces the same grid geometry');
let maxDrift = 0;
for(let i = 0; i < first.delta.length; i++){
  maxDrift = Math.max(maxDrift, Math.abs(first.delta[i] - second.delta[i]));
}
C.check(maxDrift === 0, `re-rasterizing through the pre-shape sampler is byte-identical (drift ${maxDrift})`);

//And the negative control: sampling the ALREADY-shaped ground creeps, which is exactly the bug
//the sampler exists to prevent. If this ever stops creeping the guard above has gone slack.
const naive = OS.rasterize(items, { sampleHeight: shaped, gridSpacing: 0.25 });
let creep = 0;
for(let i = 0; i < first.delta.length; i++) creep = Math.max(creep, Math.abs(first.delta[i] - naive.delta[i]));
C.check(creep > 0.01, `sampling the shaped ground DOES creep (${creep.toFixed(3)} m) — the sampler is load-bearing`);

C.finish();
