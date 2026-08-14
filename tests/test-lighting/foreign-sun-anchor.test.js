//Foreign-sun anchoring: the rig arithmetic behind land-terrain._anchorForeignSun.
//(Node, no DOM/THREE — this is three's own direction formula, which is four subtractions.)
//
//A directional light says where it is exactly one way:
//    direction = normalize(light.worldPos − light.target.worldPos)
//a-land's own sun leans on that (target at the origin, position = direction × 10 km), and
//a-starry-sky breaks it: origin-centred position on a 5000 m sphere, target on the CAMERA.
//Subtracting a moving camera from an origin-centred sphere only returns the sun when the
//camera sits at the origin — which an a-land world, spanning 0..size, never does.
//
//  1. The bug, pinned: under a-starry-sky's rig the direction swings by tens of degrees
//     across camera positions inside one 4 km world, for a sun that never moved.
//  2. The fix: with a target pinned at the origin the direction is bit-identical at every
//     one of those camera positions, and equals normalize(position).
//  3. Why the TERRAIN shadow specifically: at the shipped greenfield camera the azimuth
//     error crosses several of the horizon atlas's 24 bins, so the skyline is read from a
//     compass direction the sky is visibly not lit from.
//
//Run: node tests/test-lighting/foreign-sun-anchor.test.js   (exit 0 = all pass)

let pass = 0, fail = 0;
function ok(cond, msg){ if(cond){ pass++; } else { fail++; console.error('FAIL: ' + msg); } }

const DEG = 180 / Math.PI;
const sub  = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const norm = v => { const n = Math.hypot(v[0], v[1], v[2]); return [v[0] / n, v[1] / n, v[2] / n]; };
const dot  = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const between = (a, b) => Math.acos(Math.max(-1, Math.min(1, dot(a, b)))) * DEG;
//terrain.frag's horizonShadow, verbatim: az = atan(L.x, L.z), alt = atan(L.y, length(L.xz)).
const azOf  = L => ((Math.atan2(L[0], L[2]) * DEG) % 360 + 360) % 360;
const altOf = L => Math.atan2(L[1], Math.hypot(L[0], L[2])) * DEG;

//three.js WebGLLights: direction = (light.matrixWorld pos) − (target.matrixWorld pos),
//then transformDirection, which normalizes.
const lightDir = (pos, target) => norm(sub(pos, target));

//a-starry-sky's LightingManager, transcribed from the minified lib: RADIUS_OF_SKY = 5000,
//position = (−R·p.z, R·p.y, −R·p.x), target = skyDirector.camera.
const R = 5000;
const skyLightPos = dir => [R * dir[0], R * dir[1], R * dir[2]];   //already in world terms

//A 4096² a-land world: the origin is a CORNER, so every camera is kilometres out.
const CAMERAS = [
  [3129, -4, 2791],    //green-field-test's shipped start position
  [512, 60, 512],
  [2048, 60, 2048],
  [4000, 60, 200]
];
//A sun that does not move for the whole test. Due south, 30° up, a-land convention
//(azimuth 0 = North = +z, clockwise through East = +x).
const SUN = norm([Math.sin(Math.PI) * Math.cos(Math.PI / 6),
                  Math.sin(Math.PI / 6),
                  Math.cos(Math.PI) * Math.cos(Math.PI / 6)]);
const POS = skyLightPos(SUN);

//--- 1 — the bug: one fixed sun, four cameras, four different "suns" ------------------
const broken = CAMERAS.map(c => lightDir(POS, c));
let worstSwing = 0, worstFromTruth = 0;
for(let i = 0; i < broken.length; i++){
  worstFromTruth = Math.max(worstFromTruth, between(broken[i], SUN));
  for(let j = i + 1; j < broken.length; j++) worstSwing = Math.max(worstSwing, between(broken[i], broken[j]));
}
ok(worstSwing > 20,
   `camera-targeted rig swings the sun across the world (worst pair ${worstSwing.toFixed(1)}°, want >20°)`);
ok(worstFromTruth > 20,
   `camera-targeted rig misreports the sun (worst ${worstFromTruth.toFixed(1)}° off, want >20°)`);

//--- 2 — the fix: target pinned at the world origin -----------------------------------
const ANCHOR = [0, 0, 0];
const fixed = CAMERAS.map(() => lightDir(POS, ANCHOR));
//Componentwise, not `between`: these vectors are meant to be BIT-identical, and acos is
//worth nothing at that scale (it returns ~sqrt(2ε) for two copies of the same unit vector).
const sameVec = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 1e-12);
ok(fixed.every(d => sameVec(d, fixed[0])),
   `anchored rig is camera-independent (${JSON.stringify(fixed[0])} at every camera)`);
ok(fixed.every(d => sameVec(d, SUN)), 'anchored rig returns the true sun exactly');
//...and the invariant _applySun's comment states outright: position IS the direction.
const straight = norm(POS);
ok(fixed.every(d => sameVec(d, straight)),
   'anchored direction == normalize(position), the invariant _applySun relies on');

//--- 3 — why this broke the horizon shadow and not just the shading -------------------
//The atlas is K=24 azimuth slices, so one bin is 15°. Anything past one bin is reading a
//different compass direction's skyline.
const K = 24, BIN = 360 / K;
const shipped = lightDir(POS, CAMERAS[0]);
let dAz = Math.abs(azOf(shipped) - azOf(SUN)); if(dAz > 180) dAz = 360 - dAz;
ok(dAz > BIN,
   `shipped camera reads the skyline ${(dAz / BIN).toFixed(1)} azimuth bins off the sun ` +
   `(${dAz.toFixed(1)}° vs ${BIN}°/bin)`);
//It skews the altitude too, which is the other half of horizonShadow's smoothstep.
ok(Math.abs(altOf(shipped) - altOf(SUN)) > 1,
   `shipped camera also skews the sun altitude (${altOf(SUN).toFixed(1)}° -> ${altOf(shipped).toFixed(1)}°)`);

//--- 4 — the gate: a light aimed at a static target is left alone ---------------------
//_anchorForeignSun only re-targets when the target is the camera (or an ancestor of it).
//A deliberately-aimed sibling light keeps its own direction, which is this assertion's
//whole point: the fix must not be a landmine for a scene that knew what it was doing.
const AIMED_AT = [100, 0, 100];
ok(between(lightDir(POS, AIMED_AT), lightDir(POS, ANCHOR)) > 0,
   'a static target genuinely means a different direction — worth not clobbering');

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
