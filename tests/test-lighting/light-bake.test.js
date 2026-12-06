//LightBake checks (Node, no DOM/THREE — the solver is pure compute).
//
//The bake makes physical claims, so the tests are physical: build a world whose right
//answer we know by hand, bake it, and check the numbers — not just "it ran".
//
//  1. SH round-trip: a known directional lobe projects and reconstructs (shIrradiance),
//     and a probe under an unoccluded emitter reads the inverse-square irradiance.
//  2. The bake/runtime split: static point/spot are BOUNCE-only (they must NOT deposit
//     direct light into a probe — the runtime already lights it), while area/GI sources
//     bake FULL. This is the double-counting guard, and it is the whole contract.
//  3. Shadows: a wall between an area light and the ground kills the direct term on the
//     far side. The thing three.js cannot do; the reason this bake exists.
//  4. Bounce carries COLOUR: a red-albedo floor under a white light tints the probe red.
//  5. AO / skyVis: open ground is open, a deep pit is occluded, and AO is contact-scoped
//     (a far ridge dims sky visibility but not AO).
//  6. Determinism: two runs of the same scene are byte-identical.
//  7. Falloff mirrors THREE (getDistanceAttenuation with the range window).
//
//Run: node tests/test-lighting/light-bake.test.js   (exit 0 = all pass)

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');

const ALand = {};
['src/js/core/lights.js', 'src/js/runtime/terrain/LightBake.js', 'src/js/runtime/terrain/LightTileExport.js']
  .forEach(f => new Function('ALand', 'module', fs.readFileSync(path.resolve(ROOT, f), 'utf8'))(ALand, {}));

const LIGHTS = ALand.core.lights;
const BAKE = ALand.runtime.terrain.LightBake;

let pass = 0, fail = 0;
function ok(cond, msg){ if(cond){ pass++; } else { fail++; console.error('  ✗ ' + msg); } }
function near(a, b, tol, msg){ ok(Math.abs(a - b) <= tol, msg + ' (got ' + a + ', want ' + b + '±' + tol + ')'); }

//Flat world helper: a WxW metre plane at height 0, verticalRange [0,100].
function flatWorld(worldM, gridN){
  return {
    grid: new Float32Array((gridN || 33) * (gridN || 33)),   //all zeros → height 0
    w: gridN || 33, h: gridN || 33,
    worldX: worldM, worldZ: worldM,
    verticalRange: [0, 100]
  };
}
function light(over){
  return LIGHTS.normalizeLight(Object.assign({id: 'L'}, over));
}
//Probe irradiance on an up-facing normal at a world point.
function probeUp(res, x, y, z){
  return LIGHTS.sampleProbes(res, x, y, z, 0, 1, 0);
}
//Surface texel index nearest a world (x,z).
function surfAt(res, x, z){
  const S = res.surface, n = S.n;
  const ix = Math.min(n - 1, Math.max(0, Math.floor(x / S.worldX * n)));
  const iz = Math.min(n - 1, Math.max(0, Math.floor(z / S.worldZ * n)));
  return iz * n + ix;
}

//--- 1: SH round-trip + inverse square -----------------------------------------
{
  //Project a single white lobe of irradiance 10 arriving straight down (dir = +Y from the
  //surface's point of view), reconstruct with shIrradiance on an up normal.
  const sh = new Float32Array(27);
  const Y = [0.282095, 0.488603 * 1, 0, 0, 0, 0, 0.315392 * (3 * 0 * 0 - 1), 0, 0.546274 * (0 - 1)];
  for(let c = 0; c < 9; c++){ sh[c * 3] = 10 * Y[c]; sh[c * 3 + 1] = 10 * Y[c]; sh[c * 3 + 2] = 10 * Y[c]; }
  const e = LIGHTS.shIrradiance(sh, 0, 0, 1, 0);
  ok(e[0] > 0, 'SH lobe reconstructs positive irradiance on the facing normal');
  const away = LIGHTS.shIrradiance(sh, 0, 0, -1, 0);
  ok(away[0] < e[0], 'SH: the back side reads darker than the facing side');

  //A GI sphere directly over a probe: E = L·π·(r/d)²·cosθ, unoccluded.
  const W = flatWorld(64);
  const res = BAKE.run(Object.assign({}, W, {
    lights: [light({lightKind: 'gi', x: 32, z: 32, yMode: 'absolute', yAbs: 20, y: 20,
                    gi: {shape: 'sphere', radius: 1, emissive: '#ffffff', emissiveIntensity: 100}})],
    params: {probeLayout: 'box', probeSpacing: 8, probeSpacingY: 5, surfaceTexelM: 8, surfaceRays: 8, bounces: 1}
  }));
  ok(res, 'bake returns a result');
  //Check the probe ON its grid point, not between: inverse-square is convex, so trilerping
  //between two probes legitimately overshoots the midpoint's true value. Read the stored
  //probe directly and compare against E = L·π·(r/d)² for that probe's own distance.
  //
  //Expect a ~6% overshoot: an SH-L2 basis cannot represent a delta lobe exactly, and
  //reconstructing one on-axis gives Σ_l A_l·(2l+1)/4π = 1.0625×. That is the known cost of
  //9 coefficients (Ramamoorthi & Hanrahan), not an error in the bake.
  const d = res.dims, bmin = res.bounds.min, bmax = res.bounds.max;
  const psy = (bmax.y - bmin.y) / (d.ny - 1), psx = bmax.x / (d.nx - 1);
  const pix = Math.round(32 / psx), piy = 2, piz = Math.round(32 / psx);
  const py = bmin.y + piy * psy, dist = 20 - py;
  const e2 = LIGHTS.shIrradiance(res.probes, (pix + d.nx * (piy + d.ny * piz)) * 27, 0, 1, 0);
  const analytic = Math.PI * 100 * (1 / (dist * dist)) * 1.0625;
  near(e2[0], analytic, analytic * 0.12, 'GI sphere probe reads the analytic inverse-square irradiance');
}

//--- 1b: the ground albedo objects bounce off -----------------------------------
//Objects can't read the albedo grid (it never ships), so the bake hands them its mean.
{
  const W = flatWorld(64);
  const red = BAKE.run(Object.assign({}, W, {lights: [], albedoAt: () => [0.6, 0.2, 0.1],
    params: {probeSpacing: 32, probeSpacingY: 16, surfaceTexelM: 8, surfaceRays: 8, bounces: 0}}));
  ok(red.groundAlbedo && Math.abs(red.groundAlbedo[0] - 0.6) < 1e-6 && Math.abs(red.groundAlbedo[2] - 0.1) < 1e-6,
     'the bake reports the mean ground albedo it traced (a red world reads red)');
  const bare = BAKE.run(Object.assign({}, W, {lights: [],
    params: {probeSpacing: 32, probeSpacingY: 16, surfaceTexelM: 8, surfaceRays: 8, bounces: 0}}));
  ok(Math.abs(bare.groundAlbedo[1] - BAKE.DEFAULT_ALBEDO[1]) < 1e-6, 'an unpainted world reports the default grey');
}

//--- 2: the bake/runtime split (double-counting guard) --------------------------
{
  const W = flatWorld(64);
  const common = {params: {probeSpacing: 8, probeSpacingY: 5, surfaceTexelM: 8, surfaceRays: 8, bounces: 0}};
  //bounces:0 → NO bounce paths at all, so a probe can only hold DIRECT light.
  const spot = BAKE.run(Object.assign({}, W, common, {
    lights: [light({kind: 'point', x: 32, z: 32, yMode: 'absolute', yAbs: 20, y: 20, intensity: 5000, static: true})]
  }));
  const pSpot = probeUp(spot, 32, 10, 32);
  near(pSpot[0], 0, 1e-4, 'static POINT light deposits NO direct light in a probe (runtime lights it — no double count)');
  ok(spot.stats.statics === 1 && spot.stats.gi === 0, 'point light counts as a bounce-only emitter');

  const area = BAKE.run(Object.assign({}, W, common, {
    lights: [light({kind: 'area', x: 32, z: 32, yMode: 'absolute', yAbs: 20, y: 20, intensity: 200,
                    aimPitch: -Math.PI / 2, area: {shape: 'rect', width: 4, height: 4}, static: true})]
  }));
  const pArea = probeUp(area, 32, 10, 32);
  ok(pArea[0] > 0.5, 'static AREA light DOES deposit direct light in a probe (three.js cannot light it — we must)');
  ok(area.stats.gi === 1 && area.stats.statics === 0, 'area light counts as a full (baked-direct) emitter');

  //keepLive opts an area light back into the live LTC path: it must vanish from the bake.
  const kept = BAKE.run(Object.assign({}, W, common, {
    lights: [light({kind: 'area', x: 32, z: 32, yMode: 'absolute', yAbs: 20, y: 20, intensity: 200,
                    aimPitch: -Math.PI / 2, area: {shape: 'rect', width: 4, height: 4}, static: true, keepLive: true})]
  }));
  ok(kept.emitters.length === 0, 'keepLive area light is excluded from the bake (author kept the LTC specular)');

  //A DYNAMIC light is real-time only — never baked, not even its bounce.
  const dyn = BAKE.run(Object.assign({}, W, common, {
    lights: [light({kind: 'point', x: 32, z: 32, yMode: 'absolute', yAbs: 20, y: 20, intensity: 5000, static: false})]
  }));
  ok(dyn.emitters.length === 0, 'dynamic light is not baked at all');
}

//--- 3: shadows — the thing RectAreaLight cannot do -----------------------------
{
  //A 20m-tall wall at x=32 splits the world. An area light on the left (x=16, high up,
  //aimed down) must light the left ground and leave the right ground dark.
  const W = flatWorld(64);
  const res = BAKE.run(Object.assign({}, W, {
    objects: [{x: 32, z: 32, y: 0, sx: 2, sy: 24, sz: 64}],
    lights: [light({kind: 'area', x: 16, z: 32, yMode: 'absolute', yAbs: 12, y: 12, intensity: 400,
                    aimPitch: -Math.PI / 2, area: {shape: 'rect', width: 6, height: 6}, static: true})],
    params: {probeSpacing: 16, probeSpacingY: 8, surfaceTexelM: 2, surfaceRays: 8, bounces: 1, voxelSize: 1}
  }));
  const S = res.surface;
  const lit = surfAt(res, 16, 32);      //directly under the light
  const shadowed = surfAt(res, 44, 32); //behind the wall
  ok(S.irrR[lit] > 1, 'ground under the area light is lit (' + S.irrR[lit].toFixed(2) + ' lx)');
  ok(S.irrR[shadowed] < S.irrR[lit] * 0.2, 'ground BEHIND the wall is shadowed — the area light casts a real shadow');
  ok(res.stats.peakIrradiance > 1, 'peak irradiance reported for the tile encoder');
}

//--- 4: bounce carries colour ---------------------------------------------------
{
  //Red floor, white light: the bounce a probe sees must be red-dominant.
  const W = flatWorld(64);
  const red = () => [0.8, 0.05, 0.05];
  const res = BAKE.run(Object.assign({}, W, {
    albedoAt: red,
    lights: [light({kind: 'point', x: 32, z: 32, yMode: 'absolute', yAbs: 6, y: 6, intensity: 4000,
                    static: true, tint: '#ffffff', temperature: null})],
    params: {probeSpacing: 16, probeSpacingY: 6, surfaceTexelM: 8, surfaceRays: 8, bounces: 1}
  }));
  const p = probeUp(res, 32, 6, 32);
  ok(p[0] > 0, 'the point light bounces off the floor into the probe (indirect only)');
  ok(p[0] > p[1] * 3, 'the bounce is RED — a red floor tints the light it throws (got rgb ' +
     p.map(v => v.toFixed(3)).join(', ') + ')');
}

//--- 5: AO / skyVis — contact vs distance ---------------------------------------
{
  const W = flatWorld(64);
  //Open ground, no geometry: fully open sky, no occlusion.
  const open = BAKE.run(Object.assign({}, W, {
    params: {probeSpacing: 32, probeSpacingY: 16, surfaceTexelM: 4, surfaceRays: 32, bounces: 0}
  }));
  const oi = surfAt(open, 32, 32);
  near(open.surface.skyVis[oi], 1, 0.02, 'flat open ground sees the whole sky');
  near(open.surface.ao[oi], 1, 0.02, 'flat open ground has no ambient occlusion');
  near(open.surface.bentX[oi], 0, 0.05, 'open ground bent normal points straight up (x≈0)');

  //A box sitting ON the ground next to the sample point occludes contact.
  const boxed = BAKE.run(Object.assign({}, W, {
    objects: [{x: 32, z: 32, y: 0, sx: 8, sy: 8, sz: 8}],
    params: {probeSpacing: 32, probeSpacingY: 16, surfaceTexelM: 2, surfaceRays: 32, bounces: 0,
             voxelSize: 1, aoRadius: 16, giRadius: 32}
  }));
  //The box spans x∈[28,36]; sample at x=37.5, i.e. just off its +x wall. The open air is
  //toward +x, so the bent normal must lean that way.
  const near_ = surfAt(boxed, 37.5, 32);
  ok(boxed.surface.ao[near_] < 0.85, 'ground beside a box is contact-occluded (ao ' + boxed.surface.ao[near_].toFixed(2) + ')');
  ok(boxed.surface.skyVis[near_] < 0.9, 'ground beside a box sees less sky');
  ok(boxed.surface.bentX[near_] > 0.05, 'bent normal leans AWAY from the box, into the open (+x): ' +
     boxed.surface.bentX[near_].toFixed(3));
}

//--- 6: determinism -------------------------------------------------------------
{
  const W = flatWorld(64);
  const opts = () => Object.assign({}, W, {
    objects: [{x: 20, z: 20, y: 0, sx: 6, sy: 10, sz: 6, yaw: 0.4}],
    lights: [light({kind: 'area', x: 32, z: 32, yMode: 'absolute', yAbs: 10, y: 10, intensity: 300,
                    aimPitch: -1.2, area: {shape: 'rect', width: 3, height: 2}, static: true})],
    params: {probeSpacing: 16, probeSpacingY: 8, surfaceTexelM: 8, surfaceRays: 12, bounces: 2}
  });
  const a = BAKE.run(opts()), b = BAKE.run(opts());
  let same = a.probes.length === b.probes.length;
  for(let i = 0; same && i < a.probes.length; i++) if(a.probes[i] !== b.probes[i]) same = false;
  for(let i = 0; same && i < a.surface.irrR.length; i++) if(a.surface.irrR[i] !== b.surface.irrR[i]) same = false;
  ok(same, 'two bakes of the same scene are byte-identical (seeded RNG)');
}

//--- 7: falloff mirrors THREE ---------------------------------------------------
{
  //Same geometry, two ranges: a light whose range cuts off before the probe must go dark
  //there, and the un-ranged one must not. (The window is THREE's getDistanceAttenuation,
  //so baked bounce and live direct agree about reach.)
  const W = flatWorld(64);
  const mk = (range) => BAKE.run(Object.assign({}, W, {
    lights: [light({kind: 'point', x: 32, z: 32, yMode: 'absolute', yAbs: 4, y: 4, intensity: 3000,
                    range: range, static: true})],
    params: {probeSpacing: 8, probeSpacingY: 4, surfaceTexelM: 4, surfaceRays: 8, bounces: 1}
  }));
  const short = mk(6), long = mk(0);
  const iFar = surfAt(short, 56, 32);   //24m from the light
  ok(short.surface.irrR[iFar] < 1e-3, 'a 6m-range light throws nothing 24m away (range window)');
  ok(long.surface.irrR[iFar] >= short.surface.irrR[iFar], 'an unbounded light reaches farther than a ranged one');
}

//--- 8: LightTileExport — encode round-trip, empty-tile omission, LOD coherence ---
{
  const TE = ALand.runtime.terrain.LightTileExport;

  //Encoders survive the byte trip. The sqrt curve must keep the DIM tail alive — that
  //tail is the whole falloff gradient of a lamp, and a linear byte would crush it.
  near(TE.encode.irrFromByte(TE.encode.irrByte(30, 64), 64), 30, 0.6, 'irradiance byte round-trips at 30 lx');
  near(TE.encode.irrFromByte(TE.encode.irrByte(0.05, 64), 64), 0.05, 0.02, 'irradiance byte keeps the dim tail (0.05 lx)');
  ok(TE.encode.irrByte(0, 64) === 0, 'zero irradiance encodes to exactly 0 (unlit stays unlit)');
  ok(TE.encode.irrByte(0.004, 64) >= 1, 'any real light survives the encoding (never rounds to unlit)');
  near(TE.encode.snFromByte(TE.encode.sn8(-0.5)), -0.5, 0.01, 'bent-normal byte round-trips signed');

  //An open, unlit world writes NO tiles at all — the common case on a big map.
  const empty = BAKE.run(Object.assign({}, flatWorld(64), {
    params: {probeSpacing: 32, probeSpacingY: 16, surfaceTexelM: 4, surfaceRays: 8, bounces: 0}
  }));
  const emptyTile = TE.buildTile(empty.surface, {texels: 33, tileMinX: 0, tileMinZ: 0, tileSpan: 64});
  ok(emptyTile === null, 'a fully open, unlit tile is omitted (missing tile = open and unlit)');

  //A lit world writes tiles, and the coarse lod agrees with the fine one: same world
  //point, same value (LOD-coherence v2 — one box-filtered derivation per producer).
  const litW = BAKE.run(Object.assign({}, flatWorld(64), {
    lights: [light({kind: 'area', x: 32, z: 32, yMode: 'absolute', yAbs: 10, y: 10, intensity: 400,
                    aimPitch: -Math.PI / 2, area: {shape: 'rect', width: 6, height: 6}, static: true})],
    params: {probeSpacing: 32, probeSpacingY: 16, surfaceTexelM: 1, surfaceRays: 8, bounces: 1}
  }));
  const fine = TE.buildTile(litW.surface, {texels: 65, tileMinX: 0, tileMinZ: 0, tileSpan: 32});
  const coarse = TE.buildTile(litW.surface, {texels: 65, tileMinX: 0, tileMinZ: 0, tileSpan: 64});
  ok(fine && coarse, 'a lit tile is written at both lods');
  //World point (32,32) — the lit centre — is texel 64 of the fine tile (span 32, 65 texels,
  //edge-aligned) and texel 32 of the coarse tile (span 64).
  const fIdx = 4 * (64 * 65 + 64), cIdx = 4 * (32 * 65 + 32);
  const fLx = TE.encode.irrFromByte(fine.gi[fIdx], fine.irradianceRange);
  const cLx = TE.encode.irrFromByte(coarse.gi[cIdx], coarse.irradianceRange);
  ok(fLx > 1, 'the lit centre carries real irradiance in the tile (' + fLx.toFixed(1) + ' lx)');
  ok(Math.abs(fLx - cLx) / Math.max(fLx, 1e-6) < 0.25,
     'coarse lod agrees with fine at the same world point (' + fLx.toFixed(1) + ' vs ' + cLx.toFixed(1) + ' lx)');
}

//--- 9: SH-L1 packing for the GPU probe volume (what OBJECTS sample) --------------
{
  //Bake a scene with a strong overhead GI source, then check that the L1 packing objects
  //sample agrees with the full L2 evaluation. If the coefficient ORDER is off by one this
  //silently produces plausible-but-wrong lighting (bright on the wrong side), so pin it.
  const W = flatWorld(64);
  const res = BAKE.run(Object.assign({}, W, {
    lights: [light({lightKind: 'gi', x: 32, z: 32, yMode: 'absolute', yAbs: 20, y: 20,
                    gi: {shape: 'sphere', radius: 2, emissive: '#ffffff', emissiveIntensity: 200}})],
    params: {probeLayout: 'box', probeSpacing: 8, probeSpacingY: 5, surfaceTexelM: 8, surfaceRays: 8, bounces: 1}
  }));
  const d = res.dims;
  const pix = Math.round(d.nx / 2), piy = 2, piz = Math.round(d.nz / 2);
  const off = (pix + d.nx * (piy + d.ny * piz)) * 27;

  const packed = new Float32Array(12);
  LIGHTS.shPackL1(res.probes, off, packed);

  //Facing the source (up) must be brighter than facing away (down) — the L1 lobe has to
  //point at the light, which is the whole reason objects get directional indirect.
  const up = LIGHTS.evalL1(packed, 0, 1, 0);
  const down = LIGHTS.evalL1(packed, 0, -1, 0);
  ok(up[0] > down[0], 'L1 probe: a normal facing the overhead source is brighter than one facing away');

  //And it must track the full L2 evaluation, not merely "be positive". L1 drops the sharp
  //lobes, so allow a real tolerance — but the two must agree on magnitude, or the packing
  //(or its cosine convolution) is wrong.
  const l2up = LIGHTS.shIrradiance(res.probes, off, 0, 1, 0);
  ok(Math.abs(up[0] - l2up[0]) / Math.max(l2up[0], 1e-6) < 0.35,
     'L1 packing tracks the L2 evaluation (' + up[0].toFixed(2) + ' vs ' + l2up[0].toFixed(2) + ' lx)');

  //Each channel is independent: a coloured source must not bleed across R/G/B.
  const red = BAKE.run(Object.assign({}, W, {
    lights: [light({lightKind: 'gi', x: 32, z: 32, yMode: 'absolute', yAbs: 20, y: 20,
                    gi: {shape: 'sphere', radius: 2, emissive: '#ff0000', emissiveIntensity: 200}})],
    params: {probeLayout: 'box', probeSpacing: 8, probeSpacingY: 5, surfaceTexelM: 8, surfaceRays: 8, bounces: 0}
  }));
  const rp = new Float32Array(12);
  LIGHTS.shPackL1(red.probes, off, rp);
  const e = LIGHTS.evalL1(rp, 0, 1, 0);
  ok(e[0] > 0.5 && e[1] < 0.01 && e[2] < 0.01,
     'L1 packing keeps channels independent (a red source stays red: ' + e.map(v => v.toFixed(2)).join(', ') + ')');
}

//--- 9b: probes FOLLOW THE GROUND (the 'terrain' layout, 2026-10-06) -------------
//The box layout spread ten flat layers over the whole relief, so on a hilly map most were
//buried or floating and an object at the ground interpolated across tens of metres. The
//terrain layout stacks a geometric ladder on each column's own ground.
{
  //The ladder and its closed-form inverse are one contract (the GPU computes the inverse).
  const Ld = LIGHTS.probeLadder(9, 1, 96, 1.6);
  for(let i = 0; i < 9; i++)
    near(LIGHTS.probeLayerF(LIGHTS.probeLayerHeight(i, Ld), Ld, 9), i, 1e-9, 'ladder inverse lands on layer ' + i);
  near(LIGHTS.probeLayerHeight(0, Ld), 1, 1e-9, 'ladder starts probeFirstM above the ground');
  near(LIGHTS.probeLayerHeight(8, Ld), 96, 1e-9, 'ladder tops out at probeTopM');
  ok(LIGHTS.probeLayerF(-5, Ld, 9) === 0 && LIGHTS.probeLayerF(1e4, Ld, 9) === 8, 'ladder inverse clamps both ends');

  //A ramp world: ground rises 0 → 200 m across x. Box layout would put most of its layers
  //underground on the high side; the terrain layout puts layer 0 1 m over the ground EVERYWHERE.
  const n = 33, grid = new Float32Array(n * n);
  for(let iz = 0; iz < n; iz++) for(let ix = 0; ix < n; ix++) grid[iz * n + ix] = ix / (n - 1);   //× vr 200
  const ramp = {grid, w: n, h: n, worldX: 256, worldZ: 256, verticalRange: [0, 200]};
  const res = BAKE.run(Object.assign({}, ramp, {lights: [],
    params: {probeSpacing: 32, surfaceTexelM: 16, surfaceRays: 8, bounces: 0}}));
  ok(res.layout === 'terrain' && res.base && res.base.length === res.dims.nx * res.dims.nz,
     'the default probe layout is terrain-following and ships its column bases');
  let worst = 0;
  for(let iz = 0; iz < res.dims.nz; iz++) for(let ix = 0; ix < res.dims.nx; ix++){
    const gx = ix * 256 / (res.dims.nx - 1);
    worst = Math.max(worst, Math.abs(res.base[ix + res.dims.nx * iz] - gx / 256 * 200));
  }
  ok(worst < 1e-3, 'each column base IS the ground under it (worst ' + worst.toExponential(2) + ' m)');

  //A lamp low on the ramp's high side. The probe it should light is the one hanging just
  //above the ground there — which the box layout never had.
  const lamp = light({kind: 'area', x: 224, z: 128, yMode: 'absolute', yAbs: 175 + 6, y: 175 + 6, intensity: 400,
                      aimPitch: -Math.PI / 2, area: {shape: 'rect', width: 4, height: 4}, static: true});
  const P = {probeSpacing: 32, surfaceTexelM: 16, surfaceRays: 8, bounces: 0};
  const terr = BAKE.run(Object.assign({}, ramp, {lights: [lamp], params: P}));
  const box  = BAKE.run(Object.assign({}, ramp, {lights: [lamp], params: Object.assign({probeLayout: 'box', probeSpacingY: 16}, P)}));
  const gY = 224 / 256 * 200, at = (r) => LIGHTS.sampleProbes(r, 224, gY + 1.5, 128, 0, 1, 0)[0];
  ok(at(terr) > 0.5, 'terrain layout: an object 1.5 m off the ground under a lamp is lit (' + at(terr).toFixed(2) + ' lx)');
  ok(at(terr) > at(box) * 1.5, 'terrain layout beats the flat box there (' + at(terr).toFixed(2) + ' vs ' + at(box).toFixed(2) + ' lx)');

  //Same height above ground → same layer, on the low side and the high side alike.
  const fLow  = LIGHTS.probeLayerF(2, res.layers, res.dims.ny);
  const fHigh = LIGHTS.probeLayerF((200 + 2) - res.base[(res.dims.nx - 1)], res.layers, res.dims.ny);
  near(fLow, fHigh, 1e-6, '2 m above a valley and 2 m above a ridge read the same layer');

  //The editor's count readout and the bake share ONE sizing rule.
  const D = BAKE.probeDims(256, 256, BAKE.resolveQuality(Object.assign({quality: 'medium'}, P)), 0);
  ok(D.nx === res.dims.nx && D.ny === res.dims.ny && D.nz === res.dims.nz, 'probeDims matches the grid the bake builds');
}

//--- 10: the TERRAIN is traced as a heightfield, not a voxel staircase -----------
//The bake used to voxelize the terrain into per-column solid blocks and DDA through them.
//On a real world the voxel budget forced ~4 m cells, and every shadow ray then had to clear
//a 4 m staircase — so the lightmap came out in hard binary splotches, and each texel had to
//be lifted a whole voxel off the ground to stop it shadowing itself.
//
//These tests hold that fixed. D comes FIRST and on purpose: a marcher that simply never hit
//anything would sail through every other test here with flying colours.

//A terrain whose height at (x,z) is f(x,z) metres, over verticalRange [0,100].
function terrainWorld(worldM, gridN, f){
  const g = new Float32Array(gridN * gridN);
  for(let j = 0; j < gridN; j++) for(let i = 0; i < gridN; i++){
    const x = i / (gridN - 1) * worldM, z = j / (gridN - 1) * worldM;
    g[j * gridN + i] = Math.max(0, Math.min(1, f(x, z) / 100));   //normalized into the range
  }
  return { grid: g, w: gridN, h: gridN, worldX: worldM, worldZ: worldM, verticalRange: [0, 100] };
}

//--- D: terrain still OCCLUDES ---------------------------------------------------
{
  //A 20 m ridge wall down the middle of the map (x = 32), no objects at all. An area light
  //on the left, aimed down. The valley on the far side must be in its shadow — cast by the
  //TERRAIN, which is the only geometry in the scene.
  const W = terrainWorld(64, 65, (x) => (Math.abs(x - 32) < 3 ? 20 : 0));
  const res = BAKE.run(Object.assign({}, W, {
    lights: [light({kind: 'area', x: 16, z: 32, yMode: 'absolute', yAbs: 10, y: 10, intensity: 400,
                    aimPitch: -Math.PI / 2, area: {shape: 'rect', width: 6, height: 6}, static: true})],
    params: {probeSpacing: 32, probeSpacingY: 16, surfaceTexelM: 1, surfaceRays: 8, bounces: 1}
  }));
  const S = res.surface;
  const lit = S.irrR[surfAt(res, 16, 32)];
  const dark = S.irrR[surfAt(res, 48, 32)];
  ok(lit > 1, 'D: ground under the light is lit (' + lit.toFixed(2) + ' lx)');
  ok(dark < lit * 0.2, 'D: a TERRAIN ridge casts a real shadow — ' + dark.toFixed(2) + ' vs ' + lit.toFixed(2) + ' lx');
  ok(res.stats.objectCount === 0, 'D: a world with no objects builds no object structure at all');
}

//--- A: a smooth slope does not self-occlude -------------------------------------
{
  //A plane cannot shadow its own hemisphere — every ray off a tilted plane leaves it. No
  //lights, no objects: pure geometry, immune to sampling noise. An invariant guard rather
  //than a proof of the fix (the old bake bought this the expensive way, by floating every
  //texel a whole voxel off the ground — see B2); what it protects is the new marcher's
  //below-latch, which is what lets the lift drop to 2 cm without acne coming back.
  const W = terrainWorld(64, 65, (x) => x * Math.tan(15 * Math.PI / 180));   //a 15° ramp
  const res = BAKE.run(Object.assign({}, W, {
    params: {probeSpacing: 32, probeSpacingY: 16, surfaceTexelM: 2, surfaceRays: 64, bounces: 0,
             voxelSize: 4}
  }));
  const i = surfAt(res, 32, 32);
  near(res.surface.skyVis[i], 1, 0.02, 'A: a smooth 15° slope sees the whole sky (no staircase above it)');
  near(res.surface.ao[i], 1, 0.02, 'A: a smooth 15° slope has no self-occlusion');
}

//--- B: the terrain's lighting has NO voxel resolution any more -------------------
{
  //THE regression guard for the splotches, and the sharpest statement of what was wrong.
  //
  //The old bake traced a voxelized copy of the terrain, so its answer depended on a tuning
  //knob: `voxelSize`. And that knob was not the author's to set — it auto-GREW to fit a
  //voxel budget, landing at ~4 m on a 4 km world. Measured on this scene, the old bake's
  //irradiance moved by 84% OF PEAK between voxelSize 1 and 8 — the light was a function of
  //the allocator, which is exactly why it came out splotchy and resolution-dependent.
  //
  //There is nothing to converge now: the terrain IS the heightfield. So bake this rough,
  //steep canyon wall twice with wildly different voxel sizes, and demand the terrain's
  //lighting come out bit-for-bit identical. (voxelSize still means something — but only to
  //placed objects, of which this scene has none.)
  const W = terrainWorld(96, 97, (x, z) => {
    const wall = Math.max(0, Math.min(60, (x - 40) * 3));               //a ~72° canyon wall
    const rough = 2.5 * Math.sin(x * 0.7) * Math.cos(z * 0.55) + 1.5 * Math.sin(z * 1.1 + 2);
    return Math.max(0, Math.min(99, wall + (wall > 1 ? rough : 0)));    //…eroded, like a real one
  });
  const mk = (voxelSize) => BAKE.run(Object.assign({}, W, {
    lights: [light({kind: 'area', x: 34, z: 48, yMode: 'absolute', yAbs: 24, y: 24, intensity: 400,
                    range: 40, aimPitch: 0.05, rotationY: Math.PI / 2,   //raking across the wall
                    area: {shape: 'rect', width: 16, height: 13}, static: true, castShadow: true})],
    params: {probeSpacing: 32, probeSpacingY: 16, surfaceTexelM: 1, surfaceRays: 8,
             bounces: 0, voxelSize: voxelSize}
  }));
  const fine = mk(1), coarse = mk(8);
  let peak = 0, maxDiff = 0;
  for(let i = 0; i < fine.surface.irrR.length; i++){
    peak = Math.max(peak, fine.surface.irrR[i]);
    maxDiff = Math.max(maxDiff, Math.abs(fine.surface.irrR[i] - coarse.surface.irrR[i]));
  }
  ok(peak > 10, 'B: the raking light reaches the canyon wall (' + peak.toFixed(0) + ' lx)');
  ok(maxDiff === 0, 'B: the terrain lightmap is IDENTICAL at voxelSize 1 and 8 — the ground the ' +
     'rays hit has no voxel resolution left to depend on (max diff ' + maxDiff.toFixed(3) + ' lx)');
}

//--- B2: the lightmap shades the GROUND, not a point floating above it ------------
{
  //The old texel origin was lifted `eps + voxelSize/2` — metres — off the true surface,
  //because the staircase would otherwise self-shadow. So the bake measured the light
  //arriving somewhere the ground is not, and the error grows as the light gets close: it
  //shortens d, and irradiance goes as 1/d².
  //
  //Flat ground, a small panel 20 m straight up, nothing to occlude anything — so the answer
  //is analytic. E = L·A·cosθ_surface·cosθ_emitter / d². A 2 m lift alone reads (20/18)² =
  //+23% here, so the tolerance below is well inside what the old bake got wrong.
  const W = flatWorld(64, 65);
  const L = 300, A = 1 * 1, d = 20;
  const res = BAKE.run(Object.assign({}, W, {
    lights: [light({kind: 'area', x: 32, z: 32, yMode: 'absolute', yAbs: d, y: d, intensity: L,
                    aimPitch: -Math.PI / 2, area: {shape: 'rect', width: 1, height: 1},
                    static: true, temperature: null, tint: '#ffffff'})],
    params: {probeSpacing: 32, probeSpacingY: 16, surfaceTexelM: 1, surfaceRays: 4,
             bounces: 0, areaSamples: 64}
  }));
  const got = res.surface.irrR[surfAt(res, 32.5, 32.5)];
  const analytic = L * A / (d * d);              //both cosines are 1 straight underneath
  near(got, analytic, analytic * 0.03, 'B2: irradiance under a panel matches the analytic 1/d² ' +
       'value — the lightmap is shaded ON the ground, not metres above it');
}

//--- C: a convex hill under an overhead light has no black texels ----------------
{
  //Every point on a dome can see a light above it. The staircase blacked out the slopes.
  const W = terrainWorld(64, 65, (x, z) => {
    const dx = x - 32, dz = z - 32;
    return 18 * Math.exp(-(dx * dx + dz * dz) / (2 * 12 * 12));
  });
  const res = BAKE.run(Object.assign({}, W, {
    lights: [light({kind: 'area', x: 32, z: 32, yMode: 'absolute', yAbs: 40, y: 40, intensity: 500,
                    aimPitch: -Math.PI / 2, area: {shape: 'rect', width: 8, height: 8}, static: true})],
    params: {probeSpacing: 32, probeSpacingY: 16, surfaceTexelM: 1, surfaceRays: 8, bounces: 0,
             voxelSize: 4}
  }));
  const S = res.surface;
  let minOnHill = Infinity;
  for(let x = 22; x <= 42; x += 1) for(let z = 22; z <= 42; z += 1)
    minOnHill = Math.min(minOnHill, S.irrR[surfAt(res, x, z)]);
  ok(minOnHill > 0, 'C: no black texels on a hill lit from directly above (min ' + minOnHill.toFixed(2) + ' lx)');
}

//--- E: nearest-hit ordering across BOTH worlds ----------------------------------
{
  //A box standing on a SLOPE, lit from above. The box's shadow must land on the terrain —
  //i.e. _march has to return the nearer of (terrain hit, object hit), and the terrain hit
  //must bound the object march rather than the two shadowing each other away.
  const W = terrainWorld(64, 65, (x) => 4 + x * 0.1);
  const res = BAKE.run(Object.assign({}, W, {
    objects: [{x: 32, z: 26, y: 4 + 32 * 0.1, sx: 6, sy: 10, sz: 6}],
    lights: [light({kind: 'area', x: 32, z: 20, yMode: 'absolute', yAbs: 30, y: 30, intensity: 500,
                    aimPitch: -1.1, area: {shape: 'rect', width: 6, height: 6}, static: true})],
    params: {probeSpacing: 32, probeSpacingY: 16, surfaceTexelM: 1, surfaceRays: 8, bounces: 0,
             voxelSize: 0.5}
  }));
  const S = res.surface;
  const behind = S.irrR[surfAt(res, 32, 33)];    //on the slope, directly behind the box
  const beside = S.irrR[surfAt(res, 48, 33)];    //same slope, clear of the box
  ok(beside > 0.5, 'E: the open slope beside the box is lit (' + beside.toFixed(2) + ' lx)');
  ok(behind < beside * 0.5, 'E: the box still shadows the terrain behind it — objects and ' +
     'heightfield share one nearest-hit march (' + behind.toFixed(2) + ' vs ' + beside.toFixed(2) + ' lx)');
  ok(res.stats.objectCount === 1 && res.stats.terrainCellM > 0,
     'E: stats report both worlds (object count + terrain cell size)');
}

//--- 11: castShadow is a real control on a panel ---------------------------------
{
  //three cannot shadow a RectAreaLight, so on a panel this flag means exactly one thing:
  //trace shadow rays in the bake. Same scene as D, shadows off → the ridge stops shadowing.
  const W = terrainWorld(64, 65, (x) => (Math.abs(x - 32) < 3 ? 20 : 0));
  const mk = (castShadow) => BAKE.run(Object.assign({}, W, {
    lights: [light({kind: 'area', x: 16, z: 32, yMode: 'absolute', yAbs: 10, y: 10, intensity: 400,
                    aimPitch: -Math.PI / 2, area: {shape: 'rect', width: 6, height: 6}, static: true,
                    castShadow: castShadow})],
    params: {probeSpacing: 32, probeSpacingY: 16, surfaceTexelM: 1, surfaceRays: 8, bounces: 0}
  }));
  const on = mk(true), off = mk(false);
  const i = surfAt(on, 48, 32);            //behind the ridge
  ok(on.surface.irrR[i] < 0.2 * off.surface.irrR[i],
     'castShadow ON traces the ridge shadow; OFF lets the pool through unoccluded (' +
     on.surface.irrR[i].toFixed(2) + ' vs ' + off.surface.irrR[i].toFixed(2) + ' lx)');
  //…and a panel defaults to shadows ON, because a traced penumbra is the whole point of
  //baking one. (A point light defaults OFF: there the flag buys a real-time shadow map.)
  ok(LIGHTS.normalizeLight({kind: 'area'}).castShadow === true, 'an area light defaults to castShadow');
  ok(LIGHTS.normalizeLight({kind: 'point'}).castShadow === false, 'a point light does not');
}

//--- 12: the quality dial ---------------------------------------------------------
{
  //A preset only names the knobs it TRADES, so resolveQuality has to fill the rest from
  //DEFAULTS — a caller reading params.probeSpacing off a preset must not get undefined
  //(layer-bridge's probe-count estimate does exactly that).
  //…EXCEPT the keys run() fits to the bake itself. A filled-in irradianceRange reads as
  //"pinned", and then the auto-exposure never runs.
  const AUTO_FIT = ['irradianceRange'];
  const med = BAKE.resolveQuality({quality: 'medium'});
  for(const k of Object.keys(BAKE.DEFAULTS)){
    if(AUTO_FIT.includes(k)) ok(med[k] == null, 'resolveQuality leaves the auto-fit key ' + k + ' unset');
    else ok(med[k] != null, 'resolveQuality fills every DEFAULTS key (' + k + ')');
  }
  ok(BAKE.resolveQuality({quality: 'medium', irradianceRange: 250}).irradianceRange === 250,
     'an explicitly pinned irradianceRange still survives resolveQuality');

  //The path the editor actually takes (layer-bridge: resolveQuality → run). Until 2026-10-06
  //this pinned every editor bake at the 64 lx default, so a bright panel clipped flat and its
  //hue skewed under ACES — the bug the auto-exposure was written to kill, back by the side door.
  {
    const W = flatWorld(64);
    const params = BAKE.resolveQuality({quality: 'draft', probeSpacing: 32, probeSpacingY: 16,
                                        surfaceTexelM: 4, surfaceRays: 8, bounces: 0});
    const hot = BAKE.run(Object.assign({}, W, {
      lights: [light({kind: 'area', x: 32, z: 32, yMode: 'absolute', yAbs: 6, y: 6, intensity: 4000,
                      aimPitch: -Math.PI / 2, area: {shape: 'rect', width: 6, height: 6}, static: true})],
      params: params
    }));
    ok(hot.stats.peakIrradiance > 64, 'fixture: the panel really is brighter than the old 64 lx ceiling (' +
       hot.stats.peakIrradiance.toFixed(0) + ' lx)');
    ok(hot.surface.irradianceRange >= hot.stats.peakIrradiance,
       'a quality-dial bake auto-fits its encode range to the peak (range ' + hot.surface.irradianceRange +
       ' lx vs peak ' + hot.stats.peakIrradiance.toFixed(0) + ' lx) — nothing clips');
  }
  ok(med.resolution > 0, 'resolveQuality carries `resolution` (the INPUT grid — not a DEFAULTS key)');

  //Explicit params beat the preset; an unknown name falls back to medium rather than
  //handing back a hole.
  const pinned = BAKE.resolveQuality({quality: 'draft', surfaceRays: 999});
  ok(pinned.surfaceRays === 999, 'an explicit param overrides the preset');
  ok(pinned.vplCount === BAKE.QUALITY.draft.vplCount, '…without disturbing the rest of the preset');
  ok(BAKE.resolveQuality({quality: 'nonsense'}).quality === 'medium', 'an unknown quality name → medium');
  ok(BAKE.resolveQuality().quality === 'medium', 'no quality at all → medium');

  //The dial has to be monotonic, or "higher" is a lie.
  const order = ['draft', 'medium', 'high', 'ultra'].map(q => BAKE.QUALITY[q]);
  for(let i = 1; i < order.length; i++){
    ok(order[i].surfaceRays >= order[i - 1].surfaceRays &&
       order[i].areaSamples >= order[i - 1].areaSamples &&
       order[i].vplCount >= order[i - 1].vplCount &&
       order[i].vplProbeSamples >= order[i - 1].vplProbeSamples &&
       order[i].probeSpacing <= order[i - 1].probeSpacing &&
       order[i].resolution >= order[i - 1].resolution,
       'quality is monotonic: every knob rises from ' + ['draft', 'medium', 'high', 'ultra'][i - 1] +
       ' to ' + ['draft', 'medium', 'high', 'ultra'][i]);
  }
  //Lightmap resolution is deliberately NOT the dial's lever — see the QUALITY header. If a
  //future edit starts spending the budget there, this is the tripwire that says so out loud.
  ok(BAKE.QUALITY.ultra.maxSurfaceN === BAKE.QUALITY.medium.maxSurfaceN,
     'the dial does not chase lightmap resolution (the XZ projection, not the texel count, is the ceiling)');
}

//--- foliage: a canopy DAPPLES the light, it does not seal the sky ----------------
//The bake only ever sees an object's bounding BOX, and a tree's box is mostly air. Baked as
//opaque bricks, a scattered wood collapses the ground's ao/skyVis to nothing — and since
//those two occlude the AMBIENT term, the forest floor goes black while the canopy stays lit.
//(Found in the browser, 2026-07-13, on a 1,986-tree scatter.) This is the tripwire.
{
  const W = flatWorld(64);
  //A grove: 4×4 crowns, 8 m thick, floating clear of the ground (crowns, not trunks).
  const grove = [];
  for(let gx = 0; gx < 4; gx++) for(let gz = 0; gz < 4; gz++)
    grove.push({x: 16 + gx * 8, z: 16 + gz * 8, y: 4, sx: 7, sy: 8, sz: 7});
  const common = {lights: [], params: {probeSpacing: 32, probeSpacingY: 16, surfaceTexelM: 2,
                                       surfaceRays: 32, bounces: 1, voxelSize: 1}};
  const bakeAs = (occlusion, extra) => BAKE.run(Object.assign({}, W, common, {
    objects: grove.map(o => Object.assign({}, o, {occlusion: occlusion})),
    params: Object.assign({}, common.params, extra || {})
  }));
  const solid = bakeAs('solid'), leafy = bakeAs('foliage'), none = bakeAs('none');
  const dense = bakeAs('foliage', {foliageDensity: 1.0});
  const mid = surfAt(solid, 28, 28);    //deep in the grove, under a crown
  const out = surfAt(solid, 59, 59);    //open ground, clear of it

  ok(solid.surface.skyVis[mid] < 0.2,
     'a SOLID grove seals the sky over the ground below it — skyVis ' + solid.surface.skyVis[mid].toFixed(3));
  ok(leafy.surface.skyVis[mid] > solid.surface.skyVis[mid] * 2.5,
     'FOLIAGE lets far more sky through than a solid box (' + leafy.surface.skyVis[mid].toFixed(3) +
     ' vs ' + solid.surface.skyVis[mid].toFixed(3) + ')');
  ok(leafy.surface.skyVis[mid] < 0.85 * leafy.surface.skyVis[out],
     'but it is still SHADE — under the canopy is darker than open ground (' +
     leafy.surface.skyVis[mid].toFixed(3) + ' vs ' + leafy.surface.skyVis[out].toFixed(3) + ')');
  ok(none.surface.skyVis[mid] > 0.9,
     "occlusion 'none' makes an asset invisible to light entirely (" + none.surface.skyVis[mid].toFixed(3) + ')');
  //Beer–Lambert, not a coin flip: denser leaves must cast deeper shade, monotonically.
  ok(dense.surface.skyVis[mid] < leafy.surface.skyVis[mid],
     'denser foliage casts deeper shade (' + dense.surface.skyVis[mid].toFixed(3) +
     ' < ' + leafy.surface.skyVis[mid].toFixed(3) + ')');
  ok(Math.abs(leafy.surface.skyVis[out] - none.surface.skyVis[out]) < 0.05,
     'open ground away from the grove is untouched by any of it');
}

//--- the bounce is a POOL, not a scatter of dots -----------------------------------
//The bounce used to be gathered by firing a hemisphere fan and hoping it found the lit ground.
//On a big world it mostly missed, so the indirect came out as isolated ~10x-overbright spikes
//with black between them — "it spawned a bunch of little point lights" (Dante, in the browser).
//It is now gathered from VPLs drawn out of the lit surface itself. Two things must hold, and
//BOTH matter: it has to be smooth (that is the bug), and it has to carry the right energy (a
//fix that quietly lost half the bounce would also be smooth).
{
  //A BOWL, not a plane. On a perfectly flat world the ground cannot see itself — coplanar
  //surfaces exchange no light, so the bounce is exactly zero and there is nothing to test.
  //Real terrain has relief, and relief is what lets a lit slope throw light on the slope
  //facing it. (This caught me: my first version of this test asserted against a flat world
  //and "failed" for the one reason that was physically right.)
  const GN = 65, WM = 96;
  const bowl = new Float32Array(GN * GN);
  for(let z = 0; z < GN; z++) for(let x = 0; x < GN; x++){
    const dx = (x / (GN - 1) - 0.5) * 2, dz = (z / (GN - 1) - 0.5) * 2;
    bowl[z * GN + x] = 0.12 * (dx * dx + dz * dz);          //a shallow basin, ~12 m of relief
  }
  const W = {grid: bowl, w: GN, h: GN, worldX: WM, worldZ: WM, verticalRange: [0, 100]};
  const common = {
    lights: [light({kind: 'area', x: 48, z: 48, yMode: 'absolute', yAbs: 10, y: 10, intensity: 2000,
                    aimPitch: -Math.PI / 2, area: {shape: 'rect', width: 4, height: 4}, static: true})],
    params: {probeSpacing: 32, probeSpacingY: 16, surfaceTexelM: 1, surfaceRays: 16,
             probeRays: 8, bounces: 1, areaSamples: 16}
  };
  const lit  = BAKE.run(Object.assign({}, W, common));
  const none = BAKE.run(Object.assign({}, W, common, {
    params: Object.assign({}, common.params, {bounces: 0})     //bounces:0 → direct only
  }));
  const S = lit.surface, n = S.n, N = n * n;
  const ind = new Float32Array(N), dir = none.surface.irrG;
  for(let i = 0; i < N; i++) ind[i] = Math.max(0, S.irrG[i] - dir[i]);

  let peakInd = 0, peakDir = 0;
  for(let i = 0; i < N; i++){ if(ind[i] > peakInd) peakInd = ind[i]; if(dir[i] > peakDir) peakDir = dir[i]; }
  ok(peakInd > 0, 'the bounce carries light at all (peak ' + peakInd.toFixed(3) + ' lx)');

  //SMOOTHNESS — the actual bug. Every texel is compared with the mean of its four neighbours,
  //over the region that has bounce light in it. The lottery scored ~100% here; a pool scores ~0.
  const devs = [];
  for(let z = 1; z < n - 1; z++) for(let x = 1; x < n - 1; x++){
    const i = z * n + x;
    const nb = (ind[i - 1] + ind[i + 1] + ind[i - n] + ind[i + n]) / 4;
    if(nb < 0.05 * peakInd) continue;
    devs.push(Math.abs(ind[i] - nb) / nb);
  }
  devs.sort((a, b) => a - b);
  const med = devs[Math.floor(0.5 * (devs.length - 1))];
  const p90 = devs[Math.floor(0.9 * (devs.length - 1))];
  ok(devs.length > 200, 'the bounce covers a real AREA, not a handful of texels (' + devs.length + ' texels)');
  ok(med < 0.10, 'bounce is SMOOTH: median texel is within 10% of its neighbours (' + (100 * med).toFixed(1) + '%)');
  ok(p90 < 0.35, 'bounce has no spikes: p90 within 35% of neighbours (' + (100 * p90).toFixed(1) + '%)');

  //ENERGY — a lit floor of albedo a under a light of irradiance E re-radiates E·a/π, and a
  //point just beside it sees a decent fraction of that hemisphere. So the bounce must land in
  //the right ORDER OF MAGNITUDE relative to the direct pool: percent, not per-mille, not equal.
  const ratio = peakInd / peakDir;
  ok(ratio > 0.0005 && ratio < 0.2,
     'bounce is a sane fraction of the direct pool (' + (100 * ratio).toFixed(2) + '% of ' + peakDir.toFixed(0) + ' lx)');

  //The bounce reaches BEYOND the direct pool — that is the whole point of indirect light.
  let indOnly = 0;
  for(let i = 0; i < N; i++) if(dir[i] < 1e-4 && ind[i] > 0.02 * peakInd) indOnly++;
  ok(indOnly > 100, 'bounce light reaches ground the light cannot see directly (' + indOnly + ' texels)');

  //Determinism: same scene, same bake, byte for byte (every stochastic choice is seeded).
  const again = BAKE.run(Object.assign({}, W, common));
  let same = true;
  for(let i = 0; i < N && same; i++) if(again.surface.irrG[i] !== S.irrG[i]) same = false;
  ok(same, 'the VPL bake is deterministic — two runs agree exactly');
}

//--- OBJECT SKY: every object's sky, from everything but itself (2026-12-06) ------------------
//ONE rule, whatever the object is — tree, shrub, rock, house, bridge: its sky is occluded by the
//terrain and by every OTHER object, never by its own box. (A first cut read a ground-level field
//and special-cased foliage; David: "it should generalize".) Three samples up its centre column.
{
  const W = flatWorld(96);
  const common = {lights: [], params: {probeSpacing: 48, probeSpacingY: 24, surfaceTexelM: 4,
                                       surfaceRays: 16, bounces: 0, objectSkyRays: 64}};
  const bake = (objs) => BAKE.run(Object.assign({}, W, common, {objects: objs}));
  const sky = (res, k) => Array.from(res.objectSky.vis.slice(k * 3, k * 3 + 3));
  const lone = bake([
    {id: 'tree',  x: 20, z: 20, y: 0, sx: 7, sy: 12, sz: 7, occlusion: 'foliage'},
    {id: 'house', x: 70, z: 20, y: 0, sx: 8, sy: 6,  sz: 8, occlusion: 'solid'},
    {id: 'bush',  x: 45, z: 75, y: 0, sx: 2, sy: 1,  sz: 2, occlusion: 'none'}
  ]);
  const OS = lone.objectSky;
  ok(OS && OS.vis.length === 9 && OS.heights.join() === BAKE.OBJ_SKY_HEIGHTS.join(), 'objectSky: three samples per object, at the exported heights');
  ok(OS.ids.join() === 'tree,house,bush', 'ids ride through in input order (a none-occluder included)');
  near(OS.bottom[0], 0, 1e-6, 'bottom = the box bottom'); near(OS.height[0], 12, 1e-6, 'height = the box height');
  for(const [k, name] of [[0, 'a lone TREE'], [1, 'a lone HOUSE'], [2, "a lone 'none' bush"]]){
    const v = sky(lone, k);
    ok(Math.min(...v) > 0.97, name + ' sees open sky at every height — never darkened by itself (' + v.map(x => x.toFixed(2)) + ')');
  }

  //Under a big crown: the shrub is shaded by its NEIGHBOUR, as a bridge or a rock would be.
  const under = bake([
    {id: 'big',   x: 48, z: 48, y: 4, sx: 14, sy: 10, sz: 14, occlusion: 'foliage'},
    {id: 'shrub', x: 48, z: 48, y: 0, sx: 2,  sy: 1.5, sz: 2,  occlusion: 'foliage'},
    {id: 'rock',  x: 50, z: 46, y: 0, sx: 2,  sy: 1,  sz: 2,  occlusion: 'solid'}
  ]);
  const sh = sky(under, 1), rk = sky(under, 2), bg = sky(under, 0);
  ok(sh[1] < 0.6, 'a shrub under a big crown is shaded by it (' + sh[1].toFixed(2) + ')');
  ok(Math.abs(rk[1] - sh[1]) < 0.15, 'a ROCK in the same spot gets the same shade as the shrub — one model (' + rk[1].toFixed(2) + ' vs ' + sh[1].toFixed(2) + ')');
  ok(bg[2] > 0.95, 'the big crown itself is not shaded by itself at its top (' + bg[2].toFixed(2) + ')');

  //Leaves are not black: what a canopy intercepts comes partly back (foliageScatter). Solids do not.
  const bakeS = (objs, sc) => BAKE.run(Object.assign({}, W, common, {objects: objs,
    params: Object.assign({}, common.params, {foliageScatter: sc})}));
  const crown = [{id: 'big', x: 48, z: 48, y: 4, sx: 14, sy: 10, sz: 14, occlusion: 'foliage'},
                 {id: 'shrub', x: 48, z: 48, y: 0, sx: 2, sy: 1.5, sz: 2, occlusion: 'foliage'}];
  const s0 = sky(bakeS(crown, 0), 1)[1], s4 = sky(bakeS(crown, 0.4), 1)[1];
  ok(s4 > s0 + 0.1, 'a scattering canopy returns light to what is under it (' + s0.toFixed(2) + ' -> ' + s4.toFixed(2) + ')');
  const wallS = [{id: 'wall', x: 40, z: 48, y: 0, sx: 2, sy: 30, sz: 40, occlusion: 'solid'},
                 {id: 'rock', x: 43, z: 48, y: 0, sx: 2, sy: 1, sz: 2, occlusion: 'solid'}];
  near(sky(bakeS(wallS, 0.4), 1)[1], sky(bakeS(wallS, 0), 1)[1], 1e-9, 'a SOLID neighbour scatters nothing back (the shader\'s multi-bounce covers it)');

  //Beside a tall wall: low on the house sees less sky than high on it (the height samples matter).
  const wall = bake([
    {id: 'wall',  x: 40, z: 48, y: 0, sx: 2, sy: 30, sz: 40, occlusion: 'solid'},
    {id: 'house', x: 45, z: 48, y: 0, sx: 4, sy: 8,  sz: 4,  occlusion: 'solid'}
  ]);
  const hv = sky(wall, 1);
  ok(hv[0] < hv[2], 'beside a tall wall the bottom of the house sees less sky than its top (' + hv.map(x => x.toFixed(2)) + ')');
  ok(hv[2] < 0.97, '...and even its top is partly walled in');

  //'none' blocks nothing for anyone (it was dropped before; now it receives but still never occludes).
  const grass = bake([
    {id: 'g', x: 48, z: 48, y: 0, sx: 30, sy: 3, sz: 30, occlusion: 'none'},
    {id: 'r', x: 48, z: 48, y: 0, sx: 1,  sy: 1, sz: 1,  occlusion: 'solid'}
  ]);
  ok(sky(grass, 1)[1] > 0.97, "an object inside a 'none' patch is not shaded by it");
  ok(grass.surface.skyVis[surfAt(grass, 40, 40)] > 0.97, "...nor is the ground under it");
}

//--- SKY VOLUME: the same sky for things that move (a character) ---------------------------------
{
  const W = flatWorld(96);
  const res = BAKE.run(Object.assign({}, W, {lights: [], objects: [
      {id: 'grove', x: 24, z: 24, y: 4, sx: 16, sy: 8, sz: 16, occlusion: 'foliage'},
      {id: 'deck',  x: 72, z: 72, y: 4, sx: 12, sy: 1, sz: 12, occlusion: 'solid'},
      {id: 'slab',  x: 72, z: 24, y: 2, sx: 12, sy: 2, sz: 12, occlusion: 'solid'}],
    params: {probeSpacing: 48, probeSpacingY: 24, surfaceTexelM: 8, surfaceRays: 8, bounces: 0, objectSkyRays: 8,
             skyVolCellM: 4, skyVolHeights: [0.5, 1.5, 3, 6, 12, 24], skyVolRays: 64}}));
  const SV = res.skyVolume;
  ok(SV && SV.nx === 24 && SV.nz === 24 && SV.vis.length === 24 * 24 * 6, 'the sky volume is a 4 m grid x 6 layers');
  const at = (x, z, layer) => SV.vis[(layer * SV.nz + Math.floor(z / 4)) * SV.nx + Math.floor(x / 4)];
  ok(Math.min(...[0, 1, 2, 3, 4, 5].map(l => at(46, 46, l))) > 0.97, 'open ground: open sky at every height');
  ok(at(24, 24, 1) < 0.8, 'at walking height under the grove: shaded (' + at(24, 24, 1).toFixed(2) + ')');
  ok(at(24, 24, 5) > 0.95, 'at 24 m, over the crowns: open (' + at(24, 24, 5).toFixed(2) + ')');
  ok(at(72, 72, 2) < 0.3, 'under a solid deck: dark (' + at(72, 72, 2).toFixed(2) + ')');
  ok(at(72, 72, 3) > 0.95, 'standing on the deck: open sky (' + at(72, 72, 3).toFixed(2) + ')');
  ok(at(72, 24, 2) > 0.95, 'a sample INSIDE a solid box escapes it — standing on a slab is not under it (' + at(72, 24, 2).toFixed(2) + ')');
  const enc = BAKE.encodeSkyVolume(SV);
  ok(enc && enc.bytes.length === 24 * 24 * 8 && enc.manifest.heights.length === 6, 'encodeSkyVolume: 6 visibility layers + ground hi/lo');
  const per = 24 * 24, g = enc.manifest.groundRange, k = 5 * 24 + 7;
  const gd = g[0] + (enc.bytes[per * 6 + k] * 256 + enc.bytes[per * 7 + k]) / 65535 * (g[1] - g[0]);
  near(gd, SV.base[k], (g[1] - g[0]) / 65535 + 1e-6, 'the ground decodes from its two bytes');
}

console.log((fail ? '✗' : '✓') + ' LightBake: ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
