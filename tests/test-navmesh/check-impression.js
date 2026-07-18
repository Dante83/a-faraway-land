//check-impression — the footprint displacement field:
//  1. stamp depth = sinkFor(profile)·squish, scaled by body mass; rigid ground never
//     stamps; the print is deepest at centre, soft at the rim
//  2. kinds: land craters deeper by impact; sit is wide + shallow; slide streaks; a
//     heavier later press DEEPENS an existing print (max-combine)
//  3. relaxation: exp decay at the material's rebound, snow holds much longer than
//     grass, texels vanish under 2 mm
//  4. the window follows the avatar: overlapping prints survive a scroll at the same
//     world position, departed prints are gone, small moves don't scroll
const { loadALand, assert, near, finish } = require('./common');

const ALand = loadALand([
  'src/js/core/movement.js',
  'src/js/runtime/terrain/ImpressionField.js'
]);
const MV = ALand.core.movement;
const ImpressionField = ALand.runtime.terrain.ImpressionField;

const kid = { massKg: 32, heightM: 1.30, footAreaM2: 0.013, footLenM: 0.20, footWidthM: 0.08, capsuleRadiusM: 0.22 };
const man = { massKg: 136, heightM: 1.90, footAreaM2: 0.026, footLenM: 0.29, footWidthM: 0.11, capsuleRadiusM: 0.34 };
const mud = MV.resolveMovement({ surfaceType: 'mud' });
const snow = MV.resolveMovement({ surfaceType: 'snow' });
const grass = MV.resolveMovement({ surfaceType: 'grass' });
const rock = MV.resolveMovement({ surfaceType: 'rock' });

function mkField(){ const f = new ImpressionField({ n: 256, cellM: 0.04 }); f.center(50, 50); return f; }
function depthAt(f, x, z){
  const gx = Math.floor((x - f.originX) / f.cellM), gz = Math.floor((z - f.originZ) / f.cellM);
  if(gx < 0 || gz < 0 || gx >= f.n || gz >= f.n) return 0;
  return f.depth[gz * f.n + gx];
}
const step = (mov, prof, x, z, extra) => Object.assign(
  { kind: 'step', x, z, yawRad: 0, movement: mov, profile: prof, velocity: { x: 0, y: 0, z: 1 } }, extra);

//--- 1: stamp law ----------------------------------------------------------------------
{
  const f = mkField();
  assert(f.stamp(step(mud, man, 50, 50)), 'a step in mud stamps');
  //Cell centres sit up to half a texel off the stamp centre, so compare the print's
  //MAX against the law (soft-bottom kernel ≈ full depth at centre).
  const expect = MV.sinkFor(mud, man) * mud.squish;
  let maxD = 0; for(const d of f.depth) if(d > maxD) maxD = d;
  near(maxD, expect, expect * 0.08, 'peak depth = sink·squish');
  assert(depthAt(f, 50, 50 + 0.10) > 0, 'the print is foot-long along the stride');
  assert(depthAt(f, 50 + 0.09, 50) === 0, 'and foot-narrow across it');

  const fk = mkField();
  fk.stamp(step(mud, kid, 50, 50));
  assert(depthAt(fk, 50, 50) < depthAt(f, 50, 50), 'the kid presses a shallower print');

  const fr = mkField();
  assert(!fr.stamp(step(rock, man, 50, 50)), 'rock never stamps (rigid)');
  assert(!fr.stamp({ kind: 'rise', x: 50, z: 50, movement: mud, profile: man }), 'rise has no print');
}

//--- 2: kinds + max-combine ------------------------------------------------------------
{
  const f = mkField();
  f.stamp(step(snow, man, 50, 50));
  const stepD = depthAt(f, 50, 50);
  const f2 = mkField();
  f2.stamp(step(snow, man, 50, 50, { kind: 'land', impactMS: 9 }));
  assert(depthAt(f2, 50, 50) > stepD * 1.5, 'a hard landing craters deeper than a step');

  const f3 = mkField();
  f3.stamp(step(snow, man, 50, 50, { kind: 'sit' }));
  assert(depthAt(f3, 50, 50) < stepD, 'a seat is shallower than a footprint');
  assert(depthAt(f3, 50 + 0.15, 50) > 0, 'and much wider');

  //Max-combine: kid then man at the same spot — the man deepens it.
  const f4 = mkField();
  f4.stamp(step(snow, kid, 50, 50));
  const kd = depthAt(f4, 50, 50);
  f4.stamp(step(snow, man, 50, 50));
  assert(depthAt(f4, 50, 50) > kd, 'a heavier later press deepens the print');
  f4.stamp(step(snow, kid, 50, 50));
  assert(depthAt(f4, 50, 50) > kd, 'a lighter press never UN-presses it');

  const f5 = mkField();
  f5.stamp(step(mud, man, 50, 50, { kind: 'slide', velocity: { x: 0, y: 0, z: 4 } }));
  assert(depthAt(f5, 50, 50 + 0.6) > 0, 'a slide streaks long');
}

//--- 3: relaxation ---------------------------------------------------------------------
{
  const fm = mkField(), fs = mkField(), fg = mkField();
  fm.stamp(step(mud, man, 50, 50));
  fs.stamp(step(snow, man, 50, 50));
  fg.stamp(step(grass, man, 50, 50));
  const m0 = depthAt(fm, 50, 50), s0 = depthAt(fs, 50, 50);
  //60 s of wall time (ticked in chunks so the 4 Hz batcher runs).
  for(let t = 0; t < 60; t += 0.5){ fm.tick(0.5); fs.tick(0.5); fg.tick(0.5); }
  near(depthAt(fm, 50, 50) / m0, Math.exp(-60 / mud.reboundTimeS), 0.03, 'mud relaxes on its rebound curve');
  assert(depthAt(fs, 50, 50) / s0 > 0.95, 'snow after a minute has barely moved (rebound 3600 s)');
  //Grass is shallow AND springy — its print zeroes fast (the 2 mm cleanup).
  assert(depthAt(fg, 50, 50) === 0, 'a grass print is already gone (shallow + fast rebound)');
}

//--- 4: the moving window --------------------------------------------------------------
{
  const f = mkField();                          //256 × 4 cm = 10.24 m window at (50,50)
  f.stamp(step(snow, man, 50, 50));
  const d0 = depthAt(f, 50, 50);
  assert(!f.follow(50.5, 50), 'small moves do not scroll');
  assert(f.follow(53.5, 50), 'leaving the middle half scrolls');
  near(depthAt(f, 50, 50), d0, 1e-6, 'the print is still at the SAME WORLD SPOT after the scroll');
  //March far enough that the original print exits the window entirely.
  f.follow(70, 50); f.follow(90, 50);
  assert(depthAt(f, 50, 50) === 0, 'prints left far behind are gone (documented v1 scope)');
}

finish('check-impression');
