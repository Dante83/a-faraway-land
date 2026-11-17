//check-impression — the footprint displacement field:
//  1. stamp depth = sinkFor(profile)·squish, scaled by body mass; rigid ground never
//     stamps; the print is deepest at centre, soft at the rim
//  2. kinds: land craters deeper by impact; sit is wide + shallow; slide streaks; a
//     heavier later press DEEPENS an existing print (max-combine)
//  3. relaxation: exp decay at the material's rebound, snow holds much longer than
//     grass, texels vanish under 2 mm
//  4. the window follows the avatar: overlapping prints survive a scroll at the same
//     world position, departed prints are gone, small moves don't scroll
//  5. the avatar's own sole (print.sole): a shallow print shows only where the sole bears
//     (heel and ball, no arch), a deep one sinks the whole outline; it lies along the foot's
//     heading at the anchor; 'footprint' contacts print, a 'step' with print: false defers
//  6. wet soles: water on rock (which never dents), none in water or on mud, it dries on
//     wetDryS (slower on porous ground), scrolls with the window; maxHoldS caps a trail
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

//--- 5: the avatar's own sole ----------------------------------------------------------
//A 10 × 26 cm sole at 1 cm: a heel (rows 0-7) and a ball + toes (rows 15-25) bear on the
//ground, the arch between them does not; the outline covers all of it. The anchor (under
//the ankle) is 5 cm in front of the heel, on the centre line.
const SOLE = (() => {
  const cols = 10, rows = 26, press = new Float32Array(cols * rows), cover = new Float32Array(cols * rows);
  for(let r = 0; r < rows; r++) for(let c = 0; c < cols; c++){
    cover[r * cols + c] = 1;
    if(r <= 7 || r >= 15) press[r * cols + c] = 1;
  }
  return { cols, rows, cellM: 0.01, originRightM: -0.05, originFwdM: -0.05, press, cover };
})();
const at = (f, x, z, arr) => {
  const gx = Math.floor((x - f.originX) / f.cellM), gz = Math.floor((z - f.originZ) / f.cellM);
  return (arr || f.depth)[gz * f.n + gx];
};
function fine(){ const f = new ImpressionField({ n: 512, cellM: 0.01 }); f.center(50, 50); return f; }
//yaw 0 faces −Z: forward is −z, the heel is at +z of the anchor
const foot = (mov, x, z, print, extra) => Object.assign(
  { kind: 'footprint', x, z, movement: mov, profile: man, foot: 'left',
    print: Object.assign({ x, z, yawRad: 0, sole: SOLE }, print) }, extra);
{
  const f = fine();
  assert(f.stamp(foot(grass, 50, 50)), 'a footprint contact presses the sole');
  const heel = at(f, 50, 50 + 0.02), arch = at(f, 50, 50 - 0.06), ball = at(f, 50, 50 - 0.15);
  assert(heel > 0 && ball > 0, 'shallow ground: the heel and the ball show');
  assert(arch < heel * 0.2, 'and the arch, which never touched, does not (' + arch.toFixed(4) + ')');
  assert(at(f, 50, 50 - 0.19) > 0 && at(f, 50, 50 - 0.23) === 0, 'the toes reach 21 cm in front of the anchor (forward is −z at yaw 0)');
  assert(at(f, 50, 50 + 0.08) === 0, 'and nothing behind the heel');
  assert(at(f, 50 + 0.07, 50 - 0.15) === 0, 'nor wider than the sole');

  const fd = fine();
  fd.stamp(foot(snow, 50, 50));
  assert(at(fd, 50, 50 - 0.06) > at(fd, 50, 50 + 0.02) * 0.9, 'deep snow sinks the whole outline, arch and all');

  //turned a quarter left (yaw +π/2: forward is −x): the toes are now at −x
  const ft = fine();
  ft.stamp(foot(mud, 50, 50, { yawRad: Math.PI / 2 }));
  assert(at(ft, 50 - 0.2, 50) > 0 && at(ft, 50, 50 - 0.2) === 0, 'the print lies along the foot\'s heading');

  //the anchor is the print's, not the body's
  const fa = fine();
  fa.stamp(foot(mud, 50, 50, { x: 50.3, z: 50 }));
  assert(at(fa, 50.3, 50 - 0.15) > 0 && at(fa, 50, 50 - 0.15) === 0, 'the sole is laid at print.{x,z}');

  const fs = fine();
  assert(!fs.stamp(step(mud, man, 50, 50, { print: false })), 'a step with print: false leaves it to the footprint contacts');
  assert(fs.stamp(step(mud, man, 50, 50, { print: { x: 50, z: 50, yawRad: 0, sole: SOLE } })), 'a step may carry the sole itself');
  assert(!fs.stamp({ kind: 'footprint', x: 50, z: 50, movement: mud, profile: man }), 'a footprint without a print is nothing');
}

//--- 6: wet soles ---------------------------------------------------------------------
{
  const f = fine();
  assert(!f.stamp(foot(rock, 50, 50)), 'a dry sole on rock leaves nothing');
  assert(f.stamp(foot(rock, 50, 50, { wet: 0.8 })), 'a wet sole on rock leaves water');
  assert(f.depth.every(d => d === 0), 'but never a dent');
  near(at(f, 50, 50 - 0.15, f.wet), 0.8, 1e-6, 'as wet as the sole, where it bears');
  assert(at(f, 50, 50 - 0.06, f.wet) === 0, 'and not under the arch');
  const fw = fine();
  assert(!fw.stamp(foot(rock, 50, 50, { wet: 1 }, { water: { depth: 0.1 } })), 'no wet print in water');
  assert(!fw.stamp(foot(mud, 50, 50, { wet: 1 })) || fw.wet.every(w => w === 0), 'nor on mud, which is wet already');

  //drying: stone in wetDryS, porous (dented) ground slower; gone under 1 %
  const fr = fine(), fg = fine();
  fr.stamp(foot(rock, 50, 50, { wet: 1 }));
  fg.stamp(foot(grass, 50, 50, { wet: 1 }));
  for(let t = 0; t < 25; t += 0.5){ fr.tick(0.5); fg.tick(0.5); }
  near(at(fr, 50, 50 - 0.15, fr.wet), Math.exp(-1), 0.03, 'a wet print on stone dries on wetDryS (25 s)');
  assert(at(fg, 50, 50 - 0.15, fg.wet) > at(fr, 50, 50 - 0.15, fr.wet), 'porous ground holds it longer');
  for(let t = 0; t < 200; t += 0.5) fr.tick(0.5);
  assert(fr.wet.every(w => w === 0), 'and then it is gone');

  //the window carries water like dents
  const fm = fine();
  fm.stamp(foot(rock, 50, 50, { wet: 1 }));
  fm.follow(52, 50);
  near(at(fm, 50, 50 - 0.15, fm.wet), 1, 1e-6, 'a wet print stays put when the window scrolls');

  //RG upload: R depth, G wetness, interleaved
  const rg = fm.packRG(), i = (Math.floor((50 - 0.15 - fm.originZ) / fm.cellM)) * fm.n + Math.floor((50 - fm.originX) / fm.cellM);
  near(rg[2 * i + 1], 1, 1e-6, 'packRG puts the water in G');

  //maxHoldS caps a trail: snow's hour becomes the cap
  const fc = new ImpressionField({ n: 256, cellM: 0.04, maxHoldS: 30 }); fc.center(50, 50);
  fc.stamp(step(snow, man, 50, 50));
  const c0 = depthAt(fc, 50, 50);
  for(let t = 0; t < 30; t += 0.5) fc.tick(0.5);
  near(depthAt(fc, 50, 50) / c0, Math.exp(-1), 0.03, 'a capped hold fades a snow print in maxHoldS');
}

finish('check-impression');
