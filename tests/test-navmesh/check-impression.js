//check-impression — the footprint field (a list of prints, drawn on the GPU; valuesAt() is
//the CPU twin of the shader, and what these checks read):
//  1. stamp depth = sinkFor(profile)·squish, scaled by body mass; rigid ground never dents;
//     the ellipse print is deepest at centre, soft at the rim
//  2. kinds: land craters deeper by impact; sit is wide + shallow; slide streaks; a
//     heavier later press DEEPENS an existing print (max-combine)
//  3. relaxation: exp decay at the material's rebound times a LIFETIME envelope (5 rebounds,
//     or maxHoldS when shorter) that eases every print to exactly nothing: no pop at the end;
//     snow holds much longer than grass; faded prints are pruned from the list
//  4. the windows follow the visitor by whole texels; prints are KEPT when a window moves
//     on and are there again when it comes back
//  5. the avatar's own sole: with relief, the underside's shape pressed in (heel and ball
//     deep, arch shallow, nothing outside); without, press + the outline in deep ground;
//     the WALL slumps out from the floor's edge at the ground's slope (dry sand flares, soil
//     stands), the rim heaped just past it; it
//     lies along the foot's heading at the anchor; 'footprint' contacts print, a 'step' with
//     print: false defers; the displaced ground heaps into a RIM round it
//  6. wet soles: water on rock (which never dents), none in water or on mud, it dries on
//     wetDryS (slower on porous ground)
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
const sand = MV.resolveMovement({ surfaceType: 'sand' });
const soil = MV.resolveMovement({ surfaceType: 'soil' });   //shallow enough that no wall binds: the pure laws
const grass = MV.resolveMovement({ surfaceType: 'grass' });
const rock = MV.resolveMovement({ surfaceType: 'rock' });

function mkField(o){ const f = new ImpressionField(Object.assign({ n: 256, cellM: 0.04, farN: 0 }, o)); f.center(50, 50); return f; }
const depthAt = (f, x, z) => f.valuesAt(x, z).dent;
const wetAt = (f, x, z) => f.valuesAt(x, z).wet;
const rimAt = (f, x, z) => f.valuesAt(x, z).rim;
const step = (mov, prof, x, z, extra) => Object.assign(
  { kind: 'step', x, z, yawRad: 0, movement: mov, profile: prof, velocity: { x: 0, y: 0, z: 1 } }, extra);
const tickFor = (f, s) => { for(let t = 0; t < s; t += 0.5) f.tick(0.5); };
//the lifetime envelope: 1 when made, easing to exactly 0 at the end of the print's life
const smooth = t => { t = Math.max(0, Math.min(1, t)); return t * t * (3 - 2 * t); };
const env = (age, life) => 1 - smooth(age / life);

//--- 1: stamp law ----------------------------------------------------------------------
{
  const f = mkField();
  assert(f.stamp(step(soil, man, 50, 50)), 'a step in soil stamps');
  near(depthAt(f, 50, 50), MV.sinkFor(soil, man) * soil.squish, 1e-9, 'peak depth = sink·squish');
  assert(depthAt(f, 50, 50 + 0.10) > 0, 'the print is foot-long along the stride');
  assert(depthAt(f, 50 + 0.06, 50) === 0, 'and foot-narrow across it');

  const fk = mkField();
  fk.stamp(step(soil, kid, 50, 50));
  assert(depthAt(fk, 50, 50) < depthAt(f, 50, 50), 'the kid presses a shallower print');

  const fr = mkField();
  assert(!fr.stamp(step(rock, man, 50, 50)), 'rock never stamps (rigid)');
  assert(!fr.stamp({ kind: 'rise', x: 50, z: 50, movement: mud, profile: man }), 'rise has no print');
  assert(fr.prints.length === 0, 'and nothing went in the list');
}

//--- 2: kinds + max-combine ------------------------------------------------------------
{
  const f = mkField();
  f.stamp(step(soil, man, 50, 50));
  const stepD = depthAt(f, 50, 50);
  const f2 = mkField();
  f2.stamp(step(soil, man, 50, 50, { kind: 'land', impactMS: 9 }));
  assert(depthAt(f2, 50, 50) > stepD * 1.5, 'a hard landing craters deeper than a step');

  const f3 = mkField();
  f3.stamp(step(soil, man, 50, 50, { kind: 'sit' }));
  assert(depthAt(f3, 50, 50) < stepD, 'a seat is shallower than a footprint');
  assert(depthAt(f3, 50 + 0.15, 50) > 0, 'and much wider');

  const f4 = mkField();
  f4.stamp(step(snow, kid, 50, 50));
  const kd = depthAt(f4, 50, 50);
  f4.stamp(step(snow, man, 50, 50));
  assert(depthAt(f4, 50, 50) > kd, 'a heavier later press deepens the print');
  f4.stamp(step(snow, kid, 50, 50));
  assert(depthAt(f4, 50, 50) > kd, 'a lighter press never UN-presses it');

  //a landing is both feet side by side, at most twice a step's depth: not a body-wide crater
  const fl = mkField();
  fl.stamp(step(soil, man, 50, 50, { kind: 'land', impactMS: 20 }));
  near(depthAt(fl, 50, 50), stepD * 2, 1e-9, 'even a hard landing is no more than twice a step deep');
  assert(depthAt(fl, 50 + 0.25, 50) === 0, 'and two feet wide, not the body\'s width');
  const fn = mkField();
  assert(!fn.stamp(step(soil, man, 50, 50, { kind: 'land', impactMS: 3, print: false })), 'an avatar whose feet print themselves sends land with print: false: no crater');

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
  tickFor(fm, 60); tickFor(fs, 60); tickFor(fg, 60);
  near(depthAt(fm, 50, 50) / m0, Math.exp(-60 / mud.reboundTimeS) * env(60, 5 * mud.reboundTimeS), 1e-6, 'mud relaxes on its rebound curve, under its lifetime');
  assert(depthAt(fs, 50, 50) / s0 > 0.95, 'snow after a minute has barely moved (rebound 3600 s)');
  assert(depthAt(fg, 50, 50) === 0, 'a grass print is already gone (shallow + fast rebound)');
  assert(fg.prints.length === 0, 'and pruned from the list');
  assert(fs.prints.length === 1, 'the snow print is kept');

  //a snow print under a 30 s hold: snow's own rebound is an hour, so the envelope does the
  //fading, smoothly, to exactly nothing at 30 s
  const fc = mkField({ maxHoldS: 30 });
  fc.stamp(step(snow, man, 50, 50));
  const c0 = depthAt(fc, 50, 50);
  tickFor(fc, 15);
  near(depthAt(fc, 50, 50) / c0, Math.exp(-15 / snow.reboundTimeS) * 0.5, 1e-6, 'half way through its hold a snow print is half gone (a fade, not a hold then a drop)');
  let last = depthAt(fc, 50, 50), biggestStep = 0;
  for(let t = 15; t < 30; t += 0.5){ fc.tick(0.5); const d = depthAt(fc, 50, 50); biggestStep = Math.max(biggestStep, last - d); last = d; }
  assert(last === 0, 'gone at the end of its hold');
  assert(biggestStep < c0 * 0.06, 'and never a jump on the way: the biggest half-second step is ' + (biggestStep * 1000).toFixed(2) + ' mm of ' + (c0 * 1000).toFixed(0));
  fc.tick(1);
  assert(fc.prints.length === 0, 'then pruned');

  const fx = mkField({ maxPrints: 10 });
  for(let i = 0; i < 25; i++) fx.stamp(step(snow, man, 50 + i, 50));
  assert(fx.prints.length === 10 && depthAt(fx, 50, 50) === 0 && depthAt(fx, 74, 50) > 0, 'over maxPrints the oldest go first');
}

//--- 4: the moving windows -------------------------------------------------------------
{
  const f = mkField({ farN: 128, farCellM: 0.16 });   //near 10.24 m, far 20.48 m, at (50,50)
  f.stamp(step(snow, man, 50, 50));
  const d0 = depthAt(f, 50, 50);
  assert(!f.follow(50.5, 50), 'small moves do not move the window');
  assert(f.follow(53.5, 50), 'leaving the middle half moves it');
  near(f.originX / f.cellM, Math.round(f.originX / f.cellM), 1e-9, 'by whole texels');
  near(f.farOriginX / f.farCellM, Math.round(f.farOriginX / f.farCellM), 1e-9, 'the far window too');
  f.follow(70, 50); f.follow(90, 50);
  assert(f.originX > 80, 'the window has gone on');
  near(depthAt(f, 50, 50), d0, 1e-9, 'the print walked away from is still in the list (drawn again when you come back)');
}

//--- 5: the avatar's own sole ----------------------------------------------------------
//A 10 × 26 cm sole at 1 cm. Underside: the heel (rows 0-7) and the ball + toes (rows 15-25)
//on the floor, the arch between them 1.5 cm up; the outline covers all of it. The anchor
//(under the ankle) is 5 cm in front of the heel, on the centre line.
function mkSole(withRelief){
  const cols = 10, rows = 26, n = cols * rows;
  const press = new Float32Array(n), cover = new Float32Array(n), relief = new Float32Array(n);
  for(let r = 0; r < rows; r++) for(let c = 0; c < cols; c++){
    const bears = r <= 7 || r >= 15;
    cover[r * cols + c] = 1;
    press[r * cols + c] = bears ? 1 : 0;
    relief[r * cols + c] = bears ? 0 : 0.015;
  }
  const s = { cols, rows, cellM: 0.01, originRightM: -0.05, originFwdM: -0.05, press, cover };
  if(withRelief) s.relief = relief;
  return s;
}
const SOLE = mkSole(true), FLAT = mkSole(false);
function fine(){ const f = new ImpressionField({ n: 512, cellM: 0.01, farN: 0 }); f.center(50, 50); return f; }
//yaw 0 faces −Z: forward is −z, the heel is at +z of the anchor
const foot = (mov, x, z, print, extra) => Object.assign(
  { kind: 'footprint', x, z, movement: mov, profile: man, foot: 'left',
    print: Object.assign({ x, z, yawRad: 0, sole: SOLE }, print) }, extra);
{
  //relief: sunk d, the ground under each cell is pressed d − relief
  const f = fine();
  assert(f.stamp(foot(soil, 50, 50)), 'a footprint contact presses the sole');
  const d = MV.sinkFor(soil, man) * soil.squish;
  near(depthAt(f, 50, 50 + 0.02), d, 1e-6, 'the heel goes the whole sink deep');
  near(depthAt(f, 50, 50 - 0.15), d, 1e-6, 'the ball too');
  near(depthAt(f, 50, 50 - 0.06), d - 0.015, 1e-6, 'the arch 1.5 cm shallower: the underside\'s shape');
  assert(depthAt(f, 50, 50 - 0.19) > 0 && depthAt(f, 50, 50 - 0.23) === 0, 'the toes reach 21 cm in front of the anchor (forward is −z at yaw 0)');
  assert(depthAt(f, 50, 50 + 0.08) === 0, 'nothing behind the heel');
  assert(depthAt(f, 50 + 0.07, 50 - 0.15) === 0, 'nor wider than the sole');

  //walls: the floor keeps the sole's shape out to its edge; the wall slumps OUT from there to
  //the surface over reach = depth / wallK (at most REACH_MAX): dry sand flares like a soft
  //crater, a shallow soil print stands within a couple of centimetres
  const RIM = ImpressionField.RIM_M, WK = ImpressionField.WALL_K;
  const fsd = fine(), fsl = fine();
  fsd.stamp(foot(sand, 50, 50)); fsl.stamp(foot(soil, 50, 50));
  const dSand = MV.sinkFor(sand, man) * sand.squish, dSoil = MV.sinkFor(soil, man) * soil.squish;
  const reachSand = Math.min(0.035, dSand / WK.sand), reachSoil = Math.min(0.035, dSoil / WK.soil);
  near(depthAt(fsd, 50, 50 - 0.15), dSand, 1e-6, 'deep sand: the middle of the ball is the whole sink');
  near(depthAt(fsd, 50, 50 - 0.06), dSand - 0.015, 1e-6, 'and the arch is still 1.5 cm shallower');
  near(depthAt(fsd, 50 + 0.045, 50 - 0.15), dSand, 1e-6, 'the floor runs to the edge');
  near(depthAt(fsd, 50 + 0.05 + reachSand / 2, 50 - 0.15), dSand / 2, 1e-6, 'and the wall slumps out: half way down at half its reach');
  assert(depthAt(fsd, 50 + 0.05 + reachSand + 0.001, 50 - 0.15) === 0, 'meeting the surface reach out (' + (reachSand * 100).toFixed(1) + ' cm in sand)');
  assert(depthAt(fsl, 50 + 0.05 + 0.015, 50 - 0.15) === 0 && reachSoil < reachSand, 'a shallow soil print\'s wall stands within ' + (reachSoil * 100).toFixed(1) + ' cm');

  //the rim: heaped just past where the wall meets the surface, cresting 0.35 RIM_M on
  const rimPeak = rimAt(fsd, 50 + 0.05 + reachSand + 0.35 * RIM, 50 - 0.15);
  near(rimPeak, 0.3 * sand.squish * dSand, 1e-6, 'the rim crests just past the wall\'s top, rimK·depth high');
  assert(rimAt(fsd, 50 + 0.05 + reachSand + 0.001, 50 - 0.15) < rimPeak * 0.1, 'it rises from the wall\'s top (no cliff)');
  assert(rimAt(fsd, 50, 50 - 0.15) === 0 && rimAt(fsd, 50 + 0.05 + reachSand / 2, 50 - 0.15) === 0, 'there is none inside or on the wall');
  assert(rimAt(fsd, 50 + 0.05 + reachSand + RIM + 0.002, 50 - 0.15) === 0, 'and it ends RIM_M on');
  near(fsd.valuesAt(50 + 0.05 + reachSand + 0.35 * RIM, 50 - 0.15).height, -rimPeak, 1e-9, 'an undented rim RAISES the ground');
  const fg = fine();
  fg.stamp(foot(grass, 50, 50));
  const dGrass = MV.sinkFor(grass, man) * grass.squish, reachGrass = Math.min(0.035, dGrass / WK.grass);
  assert(rimAt(fg, 50 + 0.05 + reachGrass + 0.35 * RIM, 50 - 0.15) < rimPeak, 'springy grass heaps less than sand');
  //relaxing, the whole shape fades together
  const at = 50 + 0.05 + reachSand / 3, before = depthAt(fsd, at, 50 - 0.15);
  tickFor(fsd, 60);
  near(depthAt(fsd, at, 50 - 0.15) / before, Math.exp(-60 / sand.reboundTimeS) * env(60, 5 * sand.reboundTimeS), 1e-6, 'a print relaxes as a whole, walls and all');

  //without relief: press on shallow ground, the outline sinks in deep ground
  const fp = fine();
  fp.stamp(foot(grass, 50, 50, { sole: FLAT }));
  const heel = depthAt(fp, 50, 50 + 0.02), arch = depthAt(fp, 50, 50 - 0.06);
  assert(heel > 0 && arch < heel * 0.2, 'shallow ground: the heel shows, the arch does not (' + arch.toFixed(4) + ')');
  const fd = fine();
  fd.stamp(foot(snow, 50, 50, { sole: FLAT }));
  assert(depthAt(fd, 50, 50 - 0.06) > depthAt(fd, 50, 50 + 0.02) * 0.5, 'deep snow sinks the whole outline, arch and all');

  //turned a quarter left (yaw +π/2: forward is −x): the toes are now at −x
  const ft = fine();
  ft.stamp(foot(mud, 50, 50, { yawRad: Math.PI / 2 }));
  assert(depthAt(ft, 50 - 0.2, 50) > 0 && depthAt(ft, 50, 50 - 0.2) === 0, 'the print lies along the foot\'s heading');

  const fa = fine();
  fa.stamp(foot(mud, 50, 50, { x: 50.3, z: 50 }));
  assert(depthAt(fa, 50.3, 50 - 0.15) > 0 && depthAt(fa, 50, 50 - 0.15) === 0, 'the sole is laid at print.{x,z}');

  const fs = fine();
  assert(!fs.stamp(step(mud, man, 50, 50, { print: false })), 'a step with print: false leaves it to the footprint contacts');
  assert(fs.stamp(step(mud, man, 50, 50, { print: { x: 50, z: 50, yawRad: 0, sole: SOLE } })), 'a step may carry the sole itself');
  assert(!fs.stamp({ kind: 'footprint', x: 50, z: 50, movement: mud, profile: man }), 'a footprint without a print is nothing');
}

//--- 6: wet soles ---------------------------------------------------------------------
{
  const f = fine();
  assert(!f.stamp(foot(rock, 50, 50)), 'a dry sole on rock leaves nothing');
  assert(!f.stamp(foot(rock, 50, 50, { wet: 0.08 })), 'nor does a barely damp one (under 10 %)');
  assert(f.stamp(foot(rock, 50, 50, { wet: 0.8 })), 'a wet sole on rock leaves water');
  assert(depthAt(f, 50, 50 - 0.15) === 0 && rimAt(f, 50 + 0.06, 50 - 0.15) === 0, 'but never a dent or a rim');
  near(wetAt(f, 50, 50 - 0.15), 1, 1e-6, 'a full print where it bears (a sole past 0.35 wet prints at full strength)');
  assert(wetAt(f, 50, 50 - 0.06) === 0, 'and not under the arch');
  const fw = fine();
  assert(!fw.stamp(foot(rock, 50, 50, { wet: 1 }, { water: { depth: 0.1 } })), 'no wet print in water');
  fw.stamp(foot(mud, 50, 50, { wet: 1 }));
  assert(wetAt(fw, 50, 50 - 0.15) === 0, 'nor on mud, which is wet already');

  const fr = fine(), fg = fine();
  fr.stamp(foot(rock, 50, 50, { wet: 1 }));
  fg.stamp(foot(grass, 50, 50, { wet: 1 }));
  tickFor(fr, 60); tickFor(fg, 60);
  near(wetAt(fr, 50, 50 - 0.15), Math.exp(-1) * env(60, 240), 1e-6, 'a wet print on stone dries on wetDryS (60 s), easing out over 4 of them');
  assert(wetAt(fg, 50, 50 - 0.15) > wetAt(fr, 50, 50 - 0.15), 'porous ground holds it longer');
  const fd = fine(); fd.stamp(foot(rock, 50, 50, { wet: 0.175 }));
  near(wetAt(fd, 50, 50 - 0.15), 0.5, 1e-6, 'below 0.35 the print fades with the sole: half as wet, half a print');
  tickFor(fr, 400);
  assert(fr.prints.length === 0, 'and then it is gone');
}

//--- 6b: the visitor's own Footprint depth (profile.printScale), prints only -------------
{
  const f1 = mkField(), fh = mkField(), f0 = mkField();
  f1.stamp(step(soil, man, 50, 50));
  fh.stamp(step(soil, Object.assign({}, man, { printScale: 0.5 }), 50, 50));
  near(depthAt(fh, 50, 50), depthAt(f1, 50, 50) * 0.5, 1e-9, 'printScale 0.5: half as deep');
  assert(!f0.stamp(step(soil, Object.assign({}, man, { printScale: 0 }), 50, 50)), 'printScale 0: no dent at all');
  const fw = fine();
  assert(fw.stamp(foot(rock, 50, 50, { wet: 0.8 }, { profile: Object.assign({}, man, { printScale: 0 }) })), 'but a wet sole still leaves water');
  const fx = mkField();
  fx.stamp(step(soil, Object.assign({}, man, { printScale: 9 }), 50, 50));
  near(depthAt(fx, 50, 50), depthAt(f1, 50, 50) * 2, 1e-9, 'clamped at 2');
}

//--- 6c: how hard the foot came down (forceN) and where on it (print.lean) ------------------
{
  const g = 9.81, W = man.massKg * g;
  const load = (k, extra) => Object.assign({ forceN: W * k }, extra);
  const fw = fine(), fs = fine(), fr = fine(), fn = fine();
  fw.stamp(foot(soil, 50, 50, {}, load(1.25)));                 //a walking step: the reference
  fn.stamp(foot(soil, 50, 50));                                  //no forceN: presses as a walking step
  fs.stamp(foot(soil, 50, 50, {}, load(1.0)));                   //settling the weight, standing still
  fr.stamp(foot(soil, 50, 50, {}, load(2.4)));                   //pushing off from a run
  const at = (f) => depthAt(f, 50, 50 + 0.02);
  near(at(fw), at(fn), 1e-12, 'a walking step presses exactly as a step without a force did (the depth worlds are tuned at)');
  near(at(fs), at(fw) * 0.8, 1e-9, 'settling the weight presses 0.8 of a walking step');
  near(at(fr), at(fw) * 2.4 / 1.25, 1e-9, 'a run\'s push-off presses ~1.9 of one');
  const fx = fine(); fx.stamp(foot(soil, 50, 50, {}, load(9)));
  near(at(fx), at(fw) * 2.2, 1e-9, 'clamped at 2.2');
  //lean: a runner's weight on the ball tips the floor toward the toe
  const fl = fine(); fl.stamp(foot(soil, 50, 50, { lean: 1 }, load(1.25)));
  assert(depthAt(fl, 50, 50 - 0.15) > depthAt(fw, 50, 50 - 0.15) && depthAt(fl, 50, 50 + 0.02) < depthAt(fw, 50, 50 + 0.02), 'lean +1: the ball deeper, the heel shallower');
}

//--- 6b: wet soles on objects (David, 2026-11-27: dark prints on rock and wood) --------
{
  const wood = MV.resolveMovement({ surfaceType: 'wood' });
  const f = fine();
  assert(f.stamp(foot(wood, 50, 50, { wet: 0.8 }, { surfaceId: 'object:bridge' })), 'a wet sole on a deck leaves water');
  const v = f.valuesAt(50, 50 - 0.15);
  near(v.objWet, 1, 1e-6, 'on the object\'s top (A)');
  assert(v.wet === 0 && v.dent === 0, 'and none on the ground under it, nor a dent: ' + JSON.stringify(v));
  assert(f.recent(1)[0].onObject === true, 'the readout says so');
  const fs2 = fine();
  fs2.stamp(foot(sand, 50, 50, { wet: 0.8 }, { surfaceId: 'object:dune-prop' }));
  assert(fs2.valuesAt(50, 50 - 0.15).dent === 0, 'an object never dents, whatever its tag');
  const ft = fine(); ft.stamp(foot(rock, 50, 50, { wet: 0.8 }, { surfaceId: 'terrain' }));
  near(ft.valuesAt(50, 50 - 0.15).wet, 1, 1e-6, 'terrain rock keeps it on the ground (G)');
  assert(ft.valuesAt(50, 50 - 0.15).objWet === 0, 'not on objects');
}

//--- 7: the readout -------------------------------------------------------------------
{
  const f = fine();
  f.stamp(foot(sand, 50, 50));
  f.stamp(step(soil, kid, 51, 50));
  tickFor(f, 10);
  const r = f.recent(5);
  assert(r.length === 2 && r[0].kind === 'step' && r[0].ground === 'soil' && r[0].massKg === kid.massKg && !r[0].sole, 'recent(): newest first, kind, ground, mass');
  assert(r[1].kind === 'footprint' && r[1].sole && r[1].ground === 'sand' && r[1].nowCm < r[1].depthCm && r[1].ageS === 10, 'depth then and now, age: ' + JSON.stringify(r[1]));
}

finish('check-impression');
